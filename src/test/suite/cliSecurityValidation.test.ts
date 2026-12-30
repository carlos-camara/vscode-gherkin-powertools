import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    CliFsLike,
    CliValidationError,
    assertNoSymlinkEscape,
    formatCliError,
    redactSensitiveCliText,
    sanitizeCliText,
    validateAnalyzeFormat,
    validateFailOnLevel,
    validateFormatTargetPath,
    validateOutputFilePath,
    writeFileAtomically
} from '../../cli/security';
import {
    escapeMarkdownTableCell,
    formatAntiPatternsAsMarkdown,
    formatAntiPatternsAsSarif,
    formatSafeMarkdownTableCodeCell
} from '../../cli/sarif';
import type { AntiPattern } from '../../antiPatternEngine';
import type { ProjectHealthMetrics } from '../../healthMetricsTypes';

suite('CLI Security, Path Validation, Symlink & Report Sanitization Suite', () => {
    const cliPath = path.resolve(__dirname, '../../../dist/cli.js');
    const nodeExecutable = process.env.npm_node_execpath || process.execPath;
    const tempDirs: string[] = [];

    function createTempWorkspace(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    function runCli(args: string[], cwd: string): cp.SpawnSyncReturns<string> {
        return cp.spawnSync(nodeExecutable, [cliPath, ...args], {
            cwd,
            encoding: 'utf8',
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
        });
    }

    function createMinimalMetrics(): ProjectHealthMetrics {
        return {
            totalFiles: 1,
            totalFeatures: 1,
            totalScenarios: 1,
            totalBackgrounds: 0,
            totalSteps: 1,
            totalTags: 0,
            averageScenarioLength: 1,
            averageBackgroundLength: 0,
            largestFeatures: [],
            largestScenarios: [],
            undefinedSteps: [],
            tagFrequencies: [],
            stepAnalysis: {
                totalStepDefs: 0,
                unusedSteps: [],
                duplicatedSteps: [],
                ambiguousSteps: []
            },
            parseErrors: [],
            scores: {
                health: 95,
                maintainability: 95,
                complexity: 95,
                maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
                complexityPenalties: { scenarioLength: 0, largestScenario: 0, backgroundLength: 0, largestFeature: 0 }
            }
        };
    }

    teardown(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop();
            if (dir && fs.existsSync(dir)) {
                try {
                    fs.rmSync(dir, { recursive: true, force: true });
                } catch {
                    // Best-effort cleanup
                }
            }
        }
    });

    test('Normal success case: CLI writes SARIF/stats atomically, respects --force, and formats valid workspace feature', () => {
        const ws = createTempWorkspace('gherkin-cli-sec-ok-');
        const featuresDir = path.join(ws, 'features');
        fs.mkdirSync(featuresDir, { recursive: true });
        const featureFile = path.join(featuresDir, 'login.feature');
        fs.writeFileSync(
            featureFile,
            'Feature: Login\nScenario: Sign in\nGiven user opens login\n',
            'utf8'
        );

        // 1. analyze --format sarif --output reports/out.sarif
        const sarifRes = runCli(['analyze', '--format', 'sarif', '--fail-on', 'none', '--output', 'reports/out.sarif'], ws);
        assert.strictEqual(sarifRes.status, 0, `Expected exit 0, got ${sarifRes.status}. stderr=${sarifRes.stderr}`);
        const sarifPath = path.join(ws, 'reports', 'out.sarif');
        assert.ok(fs.existsSync(sarifPath), 'SARIF output file must be created');
        const sarifJson = JSON.parse(fs.readFileSync(sarifPath, 'utf8'));
        assert.strictEqual(sarifJson.version, '2.1.0');

        // 2. Re-writing existing output without --force is rejected (exit 2) and original content is preserved
        const sentinel = '{"sentinel":"do-not-overwrite"}\n';
        fs.writeFileSync(sarifPath, sentinel, 'utf8');
        const noForceRes = runCli(['analyze', '--format', 'sarif', '--fail-on', 'none', '--output', 'reports/out.sarif'], ws);
        assert.strictEqual(noForceRes.status, 2, 'Refusing overwrite without --force must exit 2');
        assert.ok(noForceRes.stderr.includes('--force'), `Expected --force guidance, got: ${noForceRes.stderr}`);
        assert.strictEqual(fs.readFileSync(sarifPath, 'utf8'), sentinel, 'Existing file must remain untouched');

        // 3. Re-writing with --force succeeds cleanly
        const forceRes = runCli(['analyze', '--format', 'sarif', '--fail-on', 'none', '--output', 'reports/out.sarif', '--force'], ws);
        assert.strictEqual(forceRes.status, 0);
        assert.strictEqual(JSON.parse(fs.readFileSync(sarifPath, 'utf8')).version, '2.1.0');

        // 4. stats --json --output reports/stats.json
        const statsRes = runCli(['stats', '--json', '--output', 'reports/stats.json'], ws);
        assert.strictEqual(statsRes.status, 0, `Expected exit 0, stderr=${statsRes.stderr}`);
        const statsJson = JSON.parse(fs.readFileSync(path.join(ws, 'reports', 'stats.json'), 'utf8'));
        assert.strictEqual(statsJson.totalFeatures, 1);

        // 5. format valid workspace .feature file in place
        const fmtRes = runCli(['format', 'features/login.feature'], ws);
        assert.strictEqual(fmtRes.status, 0, `Expected exit 0, stderr=${fmtRes.stderr}`);
        assert.ok(fs.readFileSync(featureFile, 'utf8').includes('  Scenario: Sign in'));

        // Verify zero leftover temporary files
        const reportEntries = fs.readdirSync(path.join(ws, 'reports'));
        assert.strictEqual(reportEntries.some(n => n.startsWith('.gherkin-pt-tmp-')), false);
    });

    test('Malformed args & path traversal: rejects invalid flags, conflicting options, traversal, non-feature targets, and prevents partial batch writes', () => {
        const ws = createTempWorkspace('gherkin-cli-sec-badargs-');
        const outsideDir = createTempWorkspace('gherkin-cli-sec-outside-');
        const featuresDir = path.join(ws, 'features');
        fs.mkdirSync(featuresDir, { recursive: true });

        const unformattedFeature = path.join(featuresDir, 'batch.feature');
        const originalUnformatted = 'Feature: Batch\nScenario: Untouched\nGiven a step\n';
        fs.writeFileSync(unformattedFeature, originalUnformatted, 'utf8');
        fs.writeFileSync(path.join(ws, 'package.json'), '{"name":"demo"}\n', 'utf8');

        const outsideFeature = path.join(outsideDir, 'escape.feature');
        fs.writeFileSync(outsideFeature, 'Feature: Outside\nScenario: S\nGiven x\n', 'utf8');

        // Unit validation checks
        assert.throws(() => validateAnalyzeFormat('xml'), (err: unknown) => err instanceof CliValidationError && err.exitCode === 2);
        assert.throws(() => validateAnalyzeFormat('sarif', true), (err: unknown) => err instanceof CliValidationError && err.code === 'CONFLICTING_OPTIONS' && err.exitCode === 2);
        assert.throws(() => validateAnalyzeFormat('text\x1b[31m'), (err: unknown) => err instanceof CliValidationError && err.exitCode === 2);
        assert.throws(() => validateFailOnLevel('critical'), (err: unknown) => err instanceof CliValidationError && err.exitCode === 2);
        assert.throws(() => validateOutputFilePath('bad\0path.json', ws), (err: unknown) => err instanceof CliValidationError && err.exitCode === 2);
        assert.throws(() => validateOutputFilePath('   ', ws), (err: unknown) => err instanceof CliValidationError && err.exitCode === 2);

        // Subprocess checks for malformed flags and traversal
        const badFormat = runCli(['analyze', '--format', 'xml'], ws);
        assert.strictEqual(badFormat.status, 2);

        const conflictingFlags = runCli(['analyze', '--json', '--format', 'sarif'], ws);
        assert.strictEqual(conflictingFlags.status, 2);
        assert.ok(conflictingFlags.stderr.includes('Conflicting options'));

        const badFailOn = runCli(['analyze', '--fail-on', 'bogus'], ws);
        assert.strictEqual(badFailOn.status, 2);

        const outputTraversal = runCli(['analyze', '--format', 'sarif', '--fail-on', 'none', '--output', '../outside-report.sarif'], ws);
        assert.strictEqual(outputTraversal.status, 2);
        assert.strictEqual(fs.existsSync(path.resolve(ws, '../outside-report.sarif')), false);

        const outputIsDir = runCli(['stats', '--json', '--output', 'features'], ws);
        assert.strictEqual(outputIsDir.status, 2);

        const formatNonFeature = runCli(['format', 'package.json'], ws);
        assert.strictEqual(formatNonFeature.status, 2);
        assert.strictEqual(fs.readFileSync(path.join(ws, 'package.json'), 'utf8'), '{"name":"demo"}\n');

        // Batch pre-validation: invalid second argument must abort BEFORE mutating the first valid file
        const relEscape = path.relative(ws, outsideFeature);
        const batchTraversal = runCli(['format', 'features/batch.feature', relEscape], ws);
        assert.strictEqual(batchTraversal.status, 2);
        assert.strictEqual(
            fs.readFileSync(unformattedFeature, 'utf8'),
            originalUnformatted,
            'First file in batch must remain unmodified when a later argument fails validation'
        );
    });

    test('Symlink protection: rejects symlinks in format targets, --output destinations, parent chains, and real symlink fixtures', () => {
        const ws = createTempWorkspace('gherkin-cli-sec-sym-');
        const outsideDir = createTempWorkspace('gherkin-cli-sec-sym-out-');
        const outsideSecret = path.join(outsideDir, 'secret.feature');
        const secretContent = 'Feature: External Secret\n  Scenario: Never touch\n    Given token=ghp_123456789012345678901234567890\n';
        fs.writeFileSync(outsideSecret, secretContent, 'utf8');

        // Deterministic symlink-stub tests (guaranteed on all platforms including unprivileged Windows)
        const fakeSymlinkPath = path.join(ws, 'features', 'link.feature');
        const fakeParentLink = path.join(ws, 'linked-dir', 'report.sarif');

        const symlinkFs: CliFsLike = {
            ...fs,
            lstatSync: ((p: fs.PathLike) => {
                const str = path.resolve(String(p));
                if (str === path.resolve(fakeSymlinkPath) || str === path.resolve(path.join(ws, 'linked-dir'))) {
                    return {
                        isSymbolicLink: () => true,
                        isFile: () => false,
                        isDirectory: () => false
                    } as unknown as fs.Stats;
                }
                return fs.lstatSync(p);
            }) as typeof fs.lstatSync
        };

        assert.throws(
            () => validateFormatTargetPath('features/link.feature', ws, false, symlinkFs),
            (err: unknown) => err instanceof CliValidationError && err.code === 'SYMLINK_NOT_ALLOWED' && err.exitCode === 2
        );
        assert.throws(
            () => validateOutputFilePath('linked-dir/report.sarif', ws, { force: true }, symlinkFs),
            (err: unknown) => err instanceof CliValidationError && err.code === 'SYMLINK_NOT_ALLOWED' && err.exitCode === 2
        );
        assert.throws(
            () => assertNoSymlinkEscape(fakeParentLink, ws, '--output path', symlinkFs),
            (err: unknown) => err instanceof CliValidationError && err.code === 'SYMLINK_NOT_ALLOWED' && err.exitCode === 2
        );

        // Real filesystem symlink integration check when OS permissions allow symlink creation
        const featuresDir = path.join(ws, 'features');
        fs.mkdirSync(featuresDir, { recursive: true });
        const realLink = path.join(featuresDir, 'real_link.feature');
        let createdRealSymlink = false;
        try {
            fs.symlinkSync(outsideSecret, realLink, 'file');
            createdRealSymlink = true;
        } catch {
            // Unprivileged Windows without Developer Mode may disallow fs.symlinkSync
        }

        if (createdRealSymlink) {
            const fmtLinkRes = runCli(['format', 'features/real_link.feature'], ws);
            assert.strictEqual(fmtLinkRes.status, 2, 'Formatting a real symlink must exit 2');
            assert.strictEqual(fs.readFileSync(outsideSecret, 'utf8'), secretContent, 'External symlink target must never be modified');

            const outLinkRes = runCli(['analyze', '--format', 'sarif', '--fail-on', 'none', '--output', 'features/real_link.feature', '--force'], ws);
            assert.strictEqual(outLinkRes.status, 2, 'Writing --output through a real symlink must exit 2 even with --force');
            assert.strictEqual(fs.readFileSync(outsideSecret, 'utf8'), secretContent);

            // Discovery must not follow symlinks into external files
            const analyzeRes = runCli(['analyze', '--json', '--fail-on', 'none'], ws);
            assert.strictEqual(analyzeRes.status, 0);
            assert.strictEqual(analyzeRes.stdout.includes('External Secret'), false, 'Discovery must not follow symlinked external feature files');
        }
    });

    test('Permission error & atomic failure paths: EACCES/EPERM fails cleanly without corrupting existing files or leaving temp artifacts', () => {
        const ws = createTempWorkspace('gherkin-cli-sec-perm-');
        const featuresDir = path.join(ws, 'features');
        fs.mkdirSync(featuresDir, { recursive: true });
        const existingTarget = path.join(featuresDir, 'protected.feature');
        const originalContent = 'Feature: Protected\n  Scenario: Intact\n    Given intact\n';
        fs.writeFileSync(existingTarget, originalContent, 'utf8');

        const eaccesError = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });

        // 1. Permission error during format validation fails with exit 1 and clear EACCES message
        const denyAccessFs: CliFsLike = {
            ...fs,
            accessSync: () => {
                throw eaccesError;
            }
        };
        assert.throws(
            () => validateFormatTargetPath('features/protected.feature', ws, false, denyAccessFs),
            (err: unknown) => err instanceof CliValidationError && err.code === 'EACCES' && err.exitCode === 1 && err.message.includes('permission denied')
        );
        assert.throws(
            () => validateOutputFilePath('features/protected.feature', ws, { force: true }, denyAccessFs),
            (err: unknown) => err instanceof CliValidationError && err.code === 'EACCES' && err.exitCode === 1
        );

        // 2. Rename failure during writeFileAtomically cleans up temp file and leaves target intact
        const failingRenameFs: CliFsLike = {
            ...fs,
            renameSync: () => {
                throw eaccesError;
            }
        };
        assert.throws(
            () => writeFileAtomically(existingTarget, 'CORRUPTED OVERWRITE', failingRenameFs),
            (err: unknown) => err instanceof CliValidationError && err.code === 'EACCES' && err.exitCode === 1
        );
        assert.strictEqual(fs.readFileSync(existingTarget, 'utf8'), originalContent, 'Target file must remain completely untouched after atomic write failure');
        const leftoverTmp = fs.readdirSync(featuresDir).filter(name => name.startsWith('.gherkin-pt-tmp-'));
        assert.strictEqual(leftoverTmp.length, 0, 'Temporary file must be deleted on write/rename failure');

        // 3. Error formatting redacts local home paths and secrets
        const formatted = formatCliError(
            'Format failed',
            Object.assign(new Error('EACCES opening C:\\Users\\alice\\secret.feature with token=ghp_123456789012345678901234567890'), { code: 'EACCES' })
        );
        assert.ok(formatted.includes('EACCES'));
        assert.strictEqual(formatted.includes('alice'), false, 'Local username must be redacted from error output');
        assert.strictEqual(formatted.includes('ghp_1234567890'), false, 'Token must be redacted from error output');
    });

    test('Sensitive output & report escaping: redacts tokens/credentials/home paths and neutralizes ANSI, HTML, and Markdown injection', () => {
        const ws = createTempWorkspace('gherkin-cli-sec-redact-');
        const rawSecretText = [
            'token=ghp_123456789012345678901234567890',
            'aws=AKIAIOSFODNN7EXAMPLE',
            'url=https://admin:SuperSecretPass!@db.internal/app',
            'password="MySecretPassword123"',
            'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig',
            'home=/home/alice/private/key.pem',
            'win=C:\\Users\\bob\\private\\key.pem',
            'ansi=\x1b[31mRED\x1b[0m',
            'html=<img src=x onerror=alert(1)>'
        ].join(' | ');

        const redacted = redactSensitiveCliText(rawSecretText);
        assert.strictEqual(redacted.includes('ghp_1234567890'), false);
        assert.strictEqual(redacted.includes('AKIAIOSFODNN7EXAMPLE'), false);
        assert.strictEqual(redacted.includes('SuperSecretPass'), false);
        assert.strictEqual(redacted.includes('MySecretPassword123'), false);
        assert.strictEqual(redacted.includes('eyJhbGciOiJIUzI1Ni'), false);
        assert.strictEqual(redacted.includes('/home/alice/'), false);
        assert.strictEqual(redacted.includes('C:\\Users\\bob\\'), false);

        const sanitized = sanitizeCliText(rawSecretText);
        assert.strictEqual(sanitized.includes('\x1b['), false, 'ANSI escape codes must be stripped');

        const mdCell = escapeMarkdownTableCell('`code` <script>alert(1)</script> | token=ghp_123456789012345678901234567890');
        assert.ok(mdCell.includes('\\`code\\`'));
        assert.ok(mdCell.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
        assert.strictEqual(mdCell.includes('<script>'), false);
        assert.strictEqual(mdCell.includes('ghp_1234567890'), false);

        const hostileFindings: AntiPattern[] = [
            {
                id: 'undefined-step',
                title: 'Undefined Step',
                category: 'Correctness',
                severity: 'error',
                explanation: 'Found step with https://ci:TopSecret99@git.example.com and \x1b[31mANSI\x1b[0m',
                rationale: 'Keep secrets out of reports',
                suggestedFix: 'Implement step',
                affectedFiles: ['/home/alice/external/leak.feature'],
                affectedItems: [
                    {
                        label: 'Given API key AKIAIOSFODNN7EXAMPLE and <img src=x onerror=alert(1)>',
                        description: 'Step uses password=HiddenValue99 and `backtick` | pipe',
                        uri: '/home/alice/external/leak.feature',
                        line: 4,
                        scopeType: 'step',
                        scopeValue: 'secret'
                    }
                ]
            }
        ];

        const sarifStr = JSON.stringify(formatAntiPatternsAsSarif(hostileFindings, '1.8.9', ws));
        assert.strictEqual(sarifStr.includes('TopSecret99'), false);
        assert.strictEqual(sarifStr.includes('AKIAIOSFODNN7EXAMPLE'), false);
        assert.strictEqual(sarifStr.includes('HiddenValue99'), false);
        assert.strictEqual(sarifStr.includes('/home/alice/'), false);
        assert.strictEqual(sarifStr.includes('\\u001b'), false);

        const mdReport = formatAntiPatternsAsMarkdown(hostileFindings, createMinimalMetrics(), ws);
        assert.strictEqual(mdReport.includes('HiddenValue99'), false);
        assert.strictEqual(mdReport.includes('AKIAIOSFODNN7EXAMPLE'), false);
        assert.strictEqual(mdReport.includes('/home/alice/'), false);
        assert.strictEqual(mdReport.includes('<img'), false);
        assert.ok(mdReport.includes('[REDACTED]'));
        assert.ok(mdReport.includes('[HOME]/'));

        // End-to-end CLI test with sensitive step text in a real .feature file
        const featuresDir = path.join(ws, 'features');
        fs.mkdirSync(featuresDir, { recursive: true });
        fs.writeFileSync(
            path.join(featuresDir, 'sensitive.feature'),
            'Feature: Sensitive\n  Scenario: Auth\n    Given user authenticates with token=ghp_123456789012345678901234567890 and <script>x</script>\n',
            'utf8'
        );

        const cliMdRes = runCli(['analyze', '--format', 'markdown', '--fail-on', 'none'], ws);
        assert.strictEqual(cliMdRes.status, 0, `stderr=${cliMdRes.stderr}`);
        assert.strictEqual(cliMdRes.stdout.includes('ghp_1234567890'), false, 'CLI markdown output must redact tokens');
        assert.strictEqual(cliMdRes.stdout.includes('<script>'), false, 'CLI markdown output must escape raw HTML');

        const cliJsonRes = runCli(['analyze', '--json', '--fail-on', 'none'], ws);
        assert.strictEqual(cliJsonRes.status, 0, `stderr=${cliJsonRes.stderr}`);
        assert.strictEqual(cliJsonRes.stdout.includes('ghp_1234567890'), false, 'CLI JSON output must redact tokens');

        // Additional redaction & CommonMark injection hardening checks
        const extraSecrets = redactSensitiveCliText(
            [
                'token=OpaqueTok999',
                'db_password=CompoundSecret888',
                'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhZG1pbiJ9.StandaloneJwtSig777',
                'Cookie: session_id=CookieVal666; csrf=CsrfVal555',
                'Authorization: ApiKey RawApiKey444',
                'bare=/home/alice'
            ].join(' | ')
        );
        assert.strictEqual(extraSecrets.includes('OpaqueTok999'), false, 'Plain token= must be redacted');
        assert.strictEqual(extraSecrets.includes('CompoundSecret888'), false, 'Compound db_password= must be redacted');
        assert.strictEqual(extraSecrets.includes('StandaloneJwtSig777'), false, 'Standalone JWT must be redacted');
        assert.strictEqual(extraSecrets.includes('CookieVal666'), false, 'Cookie header must be redacted');
        assert.strictEqual(extraSecrets.includes('RawApiKey444'), false, 'Non-Bearer Authorization header must be redacted');
        assert.strictEqual(extraSecrets.includes('/home/alice'), false, 'Bare home directory without trailing slash must be redacted');

        const linkInjectedCell = escapeMarkdownTableCell('![beacon](https://evil.example/p.png) [click](https://phish.example)');
        assert.ok(linkInjectedCell.includes('\\[beacon\\]'), 'Markdown image brackets must be escaped');
        assert.ok(linkInjectedCell.includes('\\[click\\]'), 'Markdown link brackets must be escaped');

        const backtickFindings: AntiPattern[] = [
            {
                id: 'undefined-step',
                title: 'Undefined Step',
                category: 'Correctness',
                severity: 'warning',
                explanation: 'See [click](https://evil.example)',
                rationale: 'Keep reports inert',
                suggestedFix: 'Fix',
                affectedFiles: ['features/a`b.feature'],
                affectedItems: [
                    {
                        label: 'Given step',
                        description: 'Contains ![img](https://evil.example/x.png)',
                        uri: path.join(ws, 'features', 'a`b.feature'),
                        line: 2,
                        scopeType: 'step',
                        scopeValue: 'x'
                    }
                ]
            }
        ];
        const backtickMd = formatAntiPatternsAsMarkdown(backtickFindings, createMinimalMetrics(), ws);
        assert.ok(backtickMd.includes('``features/a`b.feature:2``'), 'Backtick filename must use a multi-backtick CommonMark code span');
        assert.ok(backtickMd.includes('\\[img\\]'), 'Markdown image injection in findings details must be escaped');

        // Backslashes must be escaped before pipes so `\|` cannot unescape a table separator
        const backslashPipeCell = formatSafeMarkdownTableCodeCell('a\\|b');
        assert.strictEqual(backslashPipeCell, '`a\\\\\\|b`', 'Backslash before pipe must be escaped before escaping pipe');
    });
});
