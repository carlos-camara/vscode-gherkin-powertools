import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    formatAntiPatternsAsSarif,
    toPositiveSarifLine,
    toSarifArtifactUri,
    validateSarif210Document
} from '../../cli/sarif';
import { toSafeReportArtifactPath } from '../../cli/security';
import type { AntiPattern } from '../../antiPatternEngine';

suite('CLI Commands, Exit Codes & SARIF 2.1.0 Validation Suite', () => {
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

    test('Normal success case: validates SARIF 2.1.0 schema, exact 1-based source locations, suppressions, clean exit 0, and stats/format', () => {
        const ws = createTempWorkspace('gherkin-cli-sarif-ok-');
        const featuresDir = path.join(ws, 'features');
        const stepsDir = path.join(featuresDir, 'steps');
        fs.mkdirSync(stepsDir, { recursive: true });

        // Line 1: Feature
        // Line 2: blank
        // Line 3: Scenario
        // Line 4: Given an implemented step
        // Line 5: When a missing step executes
        const featurePath = path.join(featuresDir, 'checkout.feature');
        const featureLines = [
            'Feature: Checkout',
            '',
            '  Scenario: Place order',
            '    Given an implemented step',
            '    When a missing step executes',
            ''
        ];
        fs.writeFileSync(featurePath, featureLines.join('\n'), 'utf8');

        // Line 1: import
        // Line 2: blank
        // Line 3: @given(...)
        // Line 4: def ...
        // Line 5: blank
        // Line 6: @then('an unused step definition')
        // Line 7: def ...
        const stepsPath = path.join(stepsDir, 'checkout_steps.py');
        fs.writeFileSync(
            stepsPath,
            [
                'from behave import given, then',
                '',
                "@given('an implemented step')",
                'def step_impl(context):',
                '    pass',
                '',
                "@then('an unused step definition')",
                'def step_unused(context):',
                '    pass',
                ''
            ].join('\n'),
            'utf8'
        );

        // 1. analyze --format sarif --fail-on none exits 0 with valid SARIF 2.1.0 and exact 1-based lines
        const sarifNoneRes = runCli(['analyze', '--format', 'sarif', '--fail-on', 'none'], ws);
        assert.strictEqual(sarifNoneRes.status, 0, `Expected exit 0, got ${sarifNoneRes.status}. stderr=${sarifNoneRes.stderr}`);
        const sarifDoc = JSON.parse(sarifNoneRes.stdout);
        const validation = validateSarif210Document(sarifDoc);
        assert.strictEqual(validation.valid, true, `SARIF 2.1.0 validation failed: ${validation.errors.join('; ')}`);

        const results = sarifDoc.runs[0].results as Array<any>;
        const undefResult = results.find(r => r.ruleId === 'undefined-steps');
        assert.ok(undefResult, 'Expected undefined-steps SARIF result');
        assert.strictEqual(undefResult.level, 'error');
        assert.strictEqual(
            undefResult.locations[0].physicalLocation.artifactLocation.uri,
            'features/checkout.feature'
        );
        assert.strictEqual(
            undefResult.locations[0].physicalLocation.region.startLine,
            5,
            'SARIF startLine must match exact 1-based line 5 of the undefined step'
        );

        const unusedResult = results.find(r => r.ruleId === 'unused-steps');
        assert.ok(unusedResult, 'Expected unused-steps SARIF result');
        assert.strictEqual(unusedResult.level, 'note');
        assert.strictEqual(
            unusedResult.locations[0].physicalLocation.artifactLocation.uri,
            'features/steps/checkout_steps.py'
        );
        assert.strictEqual(
            unusedResult.locations[0].physicalLocation.region.startLine,
            7,
            'SARIF startLine must match exact 1-based line 7 of the unused Python decorator'
        );

        // 2. analyze --format sarif --fail-on error exits 1 deterministically when error finding exists
        const sarifFailRes = runCli(['analyze', '--format', 'sarif', '--fail-on', 'error'], ws);
        assert.strictEqual(sarifFailRes.status, 1);
        assert.strictEqual(validateSarif210Document(JSON.parse(sarifFailRes.stdout)).valid, true);

        // 3. Markdown & text outputs also report exact 1-based line 5 (no off-by-one shift)
        const mdRes = runCli(['analyze', '--format', 'markdown', '--fail-on', 'none'], ws);
        assert.strictEqual(mdRes.status, 0);
        assert.ok(
            mdRes.stdout.includes('`features/checkout.feature:5`'),
            `Expected exact 1-based Markdown location features/checkout.feature:5, got:\n${mdRes.stdout}`
        );

        const textRes = runCli(['analyze', '--fail-on', 'none'], ws);
        assert.strictEqual(textRes.status, 0);
        assert.ok(
            textRes.stdout.includes('(features/checkout.feature:5)'),
            `Expected exact 1-based text location (features/checkout.feature:5), got:\n${textRes.stdout}`
        );

        // 4. Suppressions filter findings by default, and --no-suppressions restores them
        const suppressionLedger = [
            {
                ruleId: 'undefined-steps',
                uri: 'features/checkout.feature',
                scopeType: 'step',
                scopeValue: 'a missing step executes',
                reason: 'Intentional pending step',
                timestamp: '2026-12-21T00:00:00.000Z'
            }
        ];
        fs.writeFileSync(
            path.join(ws, '.gherkin-pt-suppressions.json'),
            JSON.stringify(suppressionLedger, null, 2),
            'utf8'
        );

        const suppressedRes = runCli(['analyze', '--format', 'sarif', '--fail-on', 'error'], ws);
        assert.strictEqual(suppressedRes.status, 0, 'Suppressed error must allow --fail-on error to exit 0');
        const suppressedSarif = JSON.parse(suppressedRes.stdout);
        assert.strictEqual(validateSarif210Document(suppressedSarif).valid, true);
        assert.strictEqual(
            suppressedSarif.runs[0].results.some((r: any) => r.ruleId === 'undefined-steps'),
            false
        );

        const unsuppressedRes = runCli(['analyze', '--format', 'sarif', '--no-suppressions', '--fail-on', 'error'], ws);
        assert.strictEqual(unsuppressedRes.status, 1, '--no-suppressions must report suppressed error and exit 1');
        const unsuppressedSarif = JSON.parse(unsuppressedRes.stdout);
        assert.strictEqual(
            unsuppressedSarif.runs[0].results.some((r: any) => r.ruleId === 'undefined-steps'),
            true
        );

        // 5. stats --json and format --check succeed deterministically
        const statsRes = runCli(['stats', '--json'], ws);
        assert.strictEqual(statsRes.status, 0);
        const statsJson = JSON.parse(statsRes.stdout);
        assert.strictEqual(statsJson.totalFiles, 1);
        assert.strictEqual(statsJson.totalFeatures, 1);
        assert.strictEqual(statsJson.totalScenarios, 1);
        assert.strictEqual(statsJson.totalSteps, 2);

        const fmtRunRes = runCli(['format'], ws);
        assert.strictEqual(fmtRunRes.status, 0, `Expected format to exit 0, stderr=${fmtRunRes.stderr}`);
        const fmtCheckRes = runCli(['format', '--check'], ws);
        assert.strictEqual(fmtCheckRes.status, 0, `Expected formatted file to pass --check, stdout=${fmtCheckRes.stdout}`);

        // 6. Clean workspace (all steps defined, no unused steps) exits 0 with empty valid SARIF
        fs.writeFileSync(
            stepsPath,
            [
                'from behave import given, when',
                '',
                "@given('an implemented step')",
                'def step_impl(context):',
                '    pass',
                '',
                "@when('a missing step executes')",
                'def step_missing(context):',
                '    pass',
                ''
            ].join('\n'),
            'utf8'
        );
        const cleanRes = runCli(['analyze', '--format', 'sarif', '--no-suppressions', '--fail-on', 'hint'], ws);
        assert.strictEqual(cleanRes.status, 0, `Clean workspace must exit 0 even with --fail-on hint. stderr=${cleanRes.stderr}`);
        const cleanSarif = JSON.parse(cleanRes.stdout);
        assert.strictEqual(validateSarif210Document(cleanSarif).valid, true);
        assert.strictEqual(cleanSarif.runs[0].results.length, 0);
        assert.strictEqual(cleanSarif.runs[0].tool.driver.rules.length, 0);
    });

    test('Empty workspace: all CLI commands exit 0, produce valid empty SARIF/JSON on clean stdout, and create zero files', () => {
        const emptyWs = createTempWorkspace('gherkin-cli-sarif-empty-');

        const sarifRes = runCli(['analyze', '--format', 'sarif', '--fail-on', 'hint'], emptyWs);
        assert.strictEqual(sarifRes.status, 0, `Empty workspace SARIF must exit 0. stderr=${sarifRes.stderr}`);
        const sarifDoc = JSON.parse(sarifRes.stdout);
        const validation = validateSarif210Document(sarifDoc);
        assert.strictEqual(validation.valid, true, `Empty SARIF validation failed: ${validation.errors.join('; ')}`);
        assert.strictEqual(sarifDoc.runs[0].results.length, 0);
        assert.strictEqual(sarifDoc.runs[0].tool.driver.rules.length, 0);

        const jsonRes = runCli(['analyze', '--json'], emptyWs);
        assert.strictEqual(jsonRes.status, 0);
        assert.deepStrictEqual(JSON.parse(jsonRes.stdout), []);

        const mdRes = runCli(['analyze', '--format', 'markdown'], emptyWs);
        assert.strictEqual(mdRes.status, 0);
        assert.ok(mdRes.stdout.includes('No BDD anti-patterns'));

        const statsRes = runCli(['stats', '--json'], emptyWs);
        assert.strictEqual(statsRes.status, 0);
        const stats = JSON.parse(statsRes.stdout);
        assert.strictEqual(stats.totalFiles, 0);
        assert.strictEqual(stats.totalFeatures, 0);
        assert.strictEqual(stats.totalScenarios, 0);
        assert.strictEqual(stats.totalSteps, 0);

        const fmtCheckRes = runCli(['format', '--check'], emptyWs);
        assert.strictEqual(fmtCheckRes.status, 0);
        assert.ok(fmtCheckRes.stdout.includes('Formatting 0 file(s)'));

        const fmtRes = runCli(['format'], emptyWs);
        assert.strictEqual(fmtRes.status, 0);

        // Verify empty workspace remains completely untouched
        assert.deepStrictEqual(fs.readdirSync(emptyWs), [], 'Empty workspace must have zero files written');
    });

    test('Invalid config: warns strictly on stderr, preserves pure JSON/SARIF stdout, falls back safely, and leaves config untouched', () => {
        const ws = createTempWorkspace('gherkin-cli-sarif-badcfg-');
        const featuresDir = path.join(ws, 'features');
        fs.mkdirSync(featuresDir, { recursive: true });
        fs.writeFileSync(
            path.join(featuresDir, 'sample.feature'),
            'Feature: Sample\nScenario: Unformatted\nGiven an undefined step\n',
            'utf8'
        );

        const configPath = path.join(ws, '.gherkin-powertoolsrc.json');

        // Case A: Malformed JSON syntax
        const brokenJson = '{ "indentation": { "steps": 2, } !!!';
        fs.writeFileSync(configPath, brokenJson, 'utf8');

        const sarifBrokenRes = runCli(['analyze', '--format', 'sarif', '--fail-on', 'none'], ws);
        assert.strictEqual(sarifBrokenRes.status, 0, `Malformed config should fall back cleanly with --fail-on none`);
        assert.ok(
            sarifBrokenRes.stderr.includes('[Warning] Project configuration (invalid_json)'),
            `Expected invalid_json warning on stderr, got: ${sarifBrokenRes.stderr}`
        );
        const brokenSarif = JSON.parse(sarifBrokenRes.stdout);
        assert.strictEqual(validateSarif210Document(brokenSarif).valid, true);
        assert.strictEqual(brokenSarif.runs[0].results.length, 1);
        assert.strictEqual(brokenSarif.runs[0].results[0].locations[0].physicalLocation.region.startLine, 3);
        assert.strictEqual(fs.readFileSync(configPath, 'utf8'), brokenJson, 'Malformed config file must not be modified');

        // Case B: Schema-invalid JSON values and unknown root section
        const invalidSchema = JSON.stringify({ indentation: { steps: -5 }, unknownSection: true }, null, 2);
        fs.writeFileSync(configPath, invalidSchema, 'utf8');

        const sarifSchemaRes = runCli(['analyze', '--format', 'sarif', '--fail-on', 'error'], ws);
        assert.strictEqual(sarifSchemaRes.status, 1, 'With fallback defaults, error finding must still trigger exit 1');
        assert.ok(
            sarifSchemaRes.stderr.includes('[Warning] Project configuration (schema_error)'),
            `Expected schema_error warning on stderr, got: ${sarifSchemaRes.stderr}`
        );
        const schemaSarif = JSON.parse(sarifSchemaRes.stdout);
        assert.strictEqual(validateSarif210Document(schemaSarif).valid, true);
        assert.strictEqual(fs.readFileSync(configPath, 'utf8'), invalidSchema, 'Schema-invalid config file must not be modified');

        // Case C: format --check falls back to default indentation and warns on stderr without modifying config
        const fmtCheckRes = runCli(['format', '--check'], ws);
        assert.strictEqual(fmtCheckRes.status, 1, 'Unformatted file must fail format --check even with invalid config');
        assert.ok(fmtCheckRes.stderr.includes('[Warning] Project configuration (schema_error)'));
        assert.strictEqual(fs.readFileSync(configPath, 'utf8'), invalidSchema);
    });

    test('Unicode path: encodes SARIF artifactLocation.uri per RFC 3986, preserves exact line numbers, and formats without corruption', () => {
        const ws = createTempWorkspace('gherkin-cli-sarif-unicode-');
        const unicodeDir = path.join(ws, 'features', 'módulo café 日本語');
        const stepsDir = path.join(unicodeDir, 'steps');
        fs.mkdirSync(stepsDir, { recursive: true });

        const unicodeFeature = path.join(unicodeDir, 'acceso usuario.feature');
        const rawUnformatted = [
            'Feature: Acceso café 日本語',
            'Scenario: Iniciar sesión rápida',
            'Given usuario autenticado en café',
            'When consulta pedido 日本語',
            ''
        ].join('\n');
        fs.writeFileSync(unicodeFeature, rawUnformatted, 'utf8');

        fs.writeFileSync(
            path.join(stepsDir, 'pasos_café.py'),
            [
                'from behave import given',
                '',
                "@given('usuario autenticado en café')",
                'def step_auth(context):',
                '    pass',
                ''
            ].join('\n'),
            'utf8'
        );

        // 1. SARIF output has valid RFC 3986 encoded URI and exact line 4 (within 4-line feature)
        const sarifRes = runCli(['analyze', '--format', 'sarif', '--fail-on', 'none'], ws);
        assert.strictEqual(sarifRes.status, 0, `Unicode SARIF failed: stderr=${sarifRes.stderr}`);
        const sarifDoc = JSON.parse(sarifRes.stdout);
        const validation = validateSarif210Document(sarifDoc);
        assert.strictEqual(validation.valid, true, `Unicode SARIF validation failed: ${validation.errors.join('; ')}`);

        const undefResult = sarifDoc.runs[0].results.find((r: any) => r.ruleId === 'undefined-steps');
        assert.ok(undefResult, 'Expected undefined-steps result for Unicode feature');
        const artifactUri: string = undefResult.locations[0].physicalLocation.artifactLocation.uri;
        assert.strictEqual(
            artifactUri,
            'features/m%C3%B3dulo%20caf%C3%A9%20%E6%97%A5%E6%9C%AC%E8%AA%9E/acceso%20usuario.feature'
        );
        assert.strictEqual(
            decodeURIComponent(artifactUri),
            'features/módulo café 日本語/acceso usuario.feature'
        );
        assert.strictEqual(undefResult.locations[0].physicalLocation.region.startLine, 4);

        // 2. JSON and stats outputs preserve readable Unicode relative paths and counts
        const statsRes = runCli(['stats', '--json'], ws);
        assert.strictEqual(statsRes.status, 0);
        const stats = JSON.parse(statsRes.stdout);
        assert.strictEqual(stats.totalFiles, 1);
        assert.strictEqual(stats.totalSteps, 2);
        assert.strictEqual(
            stats.undefinedSteps[0].uri,
            'features/módulo café 日本語/acceso usuario.feature'
        );

        // 3. format --check -> exit 1, format -> exit 0 preserving Unicode, format --check -> exit 0
        const relUnicodeArg = 'features/módulo café 日本語/acceso usuario.feature';
        const checkBefore = runCli(['format', '--check', relUnicodeArg], ws);
        assert.strictEqual(checkBefore.status, 1);

        const fmtRun = runCli(['format', relUnicodeArg], ws);
        assert.strictEqual(fmtRun.status, 0, `Unicode format failed: stderr=${fmtRun.stderr}`);
        const formattedText = fs.readFileSync(unicodeFeature, 'utf8');
        assert.ok(formattedText.includes('Feature: Acceso café 日本語'));
        assert.ok(formattedText.includes('  Scenario: Iniciar sesión rápida'));
        assert.ok(formattedText.includes('    When consulta pedido 日本語'));

        const checkAfter = runCli(['format', '--check', relUnicodeArg], ws);
        assert.strictEqual(checkAfter.status, 0);
    });

    test('Failure paths: deterministic exit codes (0/1/2), syntax-error SARIF line accuracy, and zero inconsistent file state', () => {
        const ws = createTempWorkspace('gherkin-cli-sarif-fail-');
        const featuresDir = path.join(ws, 'features');
        fs.mkdirSync(featuresDir, { recursive: true });

        // Broken Gherkin syntax on line 5 (inconsistent DataTable cell count)
        const brokenFeature = path.join(featuresDir, 'broken.feature');
        const brokenContent = [
            'Feature: Broken',
            '  Scenario: Bad table',
            '    Given a step with a malformed table',
            '      | col1 | col2 |',
            '      | only_one |',
            ''
        ].join('\n');
        fs.writeFileSync(brokenFeature, brokenContent, 'utf8');

        // 1. Help and version exit 0 cleanly
        assert.strictEqual(runCli(['--help'], ws).status, 0);
        assert.strictEqual(runCli(['--version'], ws).status, 0);

        // 2. Commander parser usage errors exit deterministically with code 2 (matching docs/cli.md)
        const unknownCmd = runCli(['not-a-real-command'], ws);
        assert.strictEqual(unknownCmd.status, 2, `Unknown command must exit 2, got ${unknownCmd.status}`);

        const unknownFlag = runCli(['analyze', '--not-a-flag'], ws);
        assert.strictEqual(unknownFlag.status, 2, `Unknown option must exit 2, got ${unknownFlag.status}`);

        const missingOptArg = runCli(['analyze', '--format'], ws);
        assert.strictEqual(missingOptArg.status, 2, `Missing option argument must exit 2, got ${missingOptArg.status}`);

        const badFormat = runCli(['analyze', '--format', 'yaml'], ws);
        assert.strictEqual(badFormat.status, 2);

        const badFailOn = runCli(['analyze', '--fail-on', 'fatal'], ws);
        assert.strictEqual(badFailOn.status, 2);

        const conflict = runCli(['analyze', '--json', '--format', 'sarif'], ws);
        assert.strictEqual(conflict.status, 2);

        // 3. Path traversal on --output exits 2 and writes zero files
        const traversalOut = path.resolve(ws, '../should-not-exist.sarif');
        const traversalRes = runCli(['analyze', '--format', 'sarif', '--fail-on', 'none', '--output', '../should-not-exist.sarif'], ws);
        assert.strictEqual(traversalRes.status, 2);
        assert.strictEqual(fs.existsSync(traversalOut), false);

        // 4. Syntax error in .feature emits valid SARIF with exact 1-based startLine and exit 1
        const syntaxSarifRes = runCli(['analyze', '--format', 'sarif', '--fail-on', 'error'], ws);
        assert.strictEqual(syntaxSarifRes.status, 1);
        const syntaxSarif = JSON.parse(syntaxSarifRes.stdout);
        assert.strictEqual(validateSarif210Document(syntaxSarif).valid, true);
        const syntaxFinding = syntaxSarif.runs[0].results.find((r: any) => r.ruleId === 'syntax-errors');
        assert.ok(syntaxFinding, 'Expected syntax-errors finding in SARIF');
        assert.strictEqual(syntaxFinding.locations[0].physicalLocation.region.startLine, 5);

        // 5. Formatting a broken-syntax .feature reports the parse error with exit 1 and leaves the original file intact (no partial corruption)
        const fmtBroken = runCli(['format', 'features/broken.feature'], ws);
        assert.strictEqual(fmtBroken.status, 1, `Expected exit 1 when formatting unparseable file, got ${fmtBroken.status}`);
        assert.ok(fmtBroken.stderr.includes('features/broken.feature'), `Expected relative path on stderr: ${fmtBroken.stderr}`);
        assert.strictEqual(fs.readFileSync(brokenFeature, 'utf8'), brokenContent);

        // 6. Missing format target exits 1 and creates zero files
        const missingFmt = runCli(['format', 'features/does_not_exist.feature'], ws);
        assert.strictEqual(missingFmt.status, 1);
        assert.strictEqual(fs.existsSync(path.join(featuresDir, 'does_not_exist.feature')), false);
    });

    test('SARIF 2.1.0 helpers & schema validator catch non-finite lines, unencoded URIs, and broken rule references', () => {
        const wsRoot = path.resolve(os.tmpdir(), 'sarif-unit-ws');

        // Line normalization guards NaN, Infinity, negative, 0, and floats
        assert.strictEqual(toPositiveSarifLine(undefined), 1);
        assert.strictEqual(toPositiveSarifLine(Number.NaN), 1);
        assert.strictEqual(toPositiveSarifLine(Number.POSITIVE_INFINITY), 1);
        assert.strictEqual(toPositiveSarifLine(0), 1);
        assert.strictEqual(toPositiveSarifLine(-10), 1);
        assert.strictEqual(toPositiveSarifLine(4.9), 4);

        // URI encoding handles spaces, Unicode, %, #, ? safely
        const specialFile = path.join(wsRoot, 'features', '100% pass #1', 'café?.feature');
        const encoded = toSarifArtifactUri(specialFile, wsRoot);
        assert.strictEqual(encoded, 'features/100%25%20pass%20%231/caf%C3%A9%3F.feature');
        assert.strictEqual(decodeURIComponent(encoded), 'features/100% pass #1/café?.feature');

        // macOS canonicalized lowercase URIs inside mixed-case temp roots (/T/cTDFHe vs /t/ctdfhe)
        const macRoot = '/private/var/folders/td/609dj/T/gherkin-cli-sarif-ok-cTDFHe';
        const macLowerTarget = '/private/var/folders/td/609dj/t/gherkin-cli-sarif-ok-ctdfhe/features/checkout.feature';
        const macUnicodeTarget = '/private/var/folders/td/609dj/t/gherkin-cli-sarif-ok-ctdfhe/features/módulo café 日本語/acceso usuario.feature';
        const macSiblingTarget = '/private/var/folders/td/609dj/t/gherkin-cli-sarif-ok-ctdfhe-other/features/checkout.feature';
        assert.strictEqual(toSafeReportArtifactPath(macLowerTarget, macRoot, true), 'features/checkout.feature');
        assert.strictEqual(
            toSafeReportArtifactPath(macUnicodeTarget, macRoot, true),
            'features/módulo café 日本語/acceso usuario.feature'
        );
        assert.strictEqual(
            toSafeReportArtifactPath(macSiblingTarget, macRoot, true),
            macSiblingTarget,
            'Prefix-like sibling directory outside root must not be stripped'
        );
        assert.strictEqual(
            toSafeReportArtifactPath(macLowerTarget, macRoot, false),
            macLowerTarget,
            'Case-sensitive platforms must not fold mismatched root casing'
        );

        // Formatter produces valid SARIF even when given NaN line and special characters in URI
        const trickyPatterns: AntiPattern[] = [
            {
                id: 'undefined-steps',
                title: 'Undefined Steps',
                category: 'Correctness',
                severity: 'error',
                explanation: 'Missing step',
                rationale: 'Steps must exist',
                suggestedFix: 'Add step',
                affectedFiles: [specialFile],
                affectedItems: [
                    {
                        label: 'Given edge case',
                        uri: specialFile,
                        line: Number.NaN
                    }
                ]
            }
        ];
        const generated = formatAntiPatternsAsSarif(trickyPatterns, '1.8.9', wsRoot) as any;
        assert.strictEqual(validateSarif210Document(generated).valid, true);
        assert.strictEqual(generated.runs[0].results[0].locations[0].physicalLocation.region.startLine, 1);
        assert.strictEqual(generated.runs[0].results[0].ruleIndex, 0);

        // Validator rejects malformed SARIF payloads deterministically
        assert.strictEqual(validateSarif210Document(null).valid, false);
        assert.strictEqual(validateSarif210Document({ version: '2.0.0', $schema: 'bad', runs: [] }).valid, false);

        const brokenSarif = JSON.parse(JSON.stringify(generated));
        brokenSarif.runs[0].results[0].ruleIndex = 99;
        brokenSarif.runs[0].results[0].locations[0].physicalLocation.artifactLocation.uri = 'features\\raw space.feature';
        brokenSarif.runs[0].results[0].locations[0].physicalLocation.region.startLine = 0;
        const invalidRes = validateSarif210Document(brokenSarif);
        assert.strictEqual(invalidRes.valid, false);
        assert.ok(invalidRes.errors.some(e => e.includes('ruleIndex')));
        assert.ok(invalidRes.errors.some(e => e.includes('backslashes')));
        assert.ok(invalidRes.errors.some(e => e.includes('startLine')));
    });
});
