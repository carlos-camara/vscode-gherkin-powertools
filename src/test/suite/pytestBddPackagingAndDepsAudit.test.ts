import * as assert from 'assert';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    PYTEST_COLLECTION_REPORT_ENV,
    collectPytestBddScenarios,
    normalizePytestBddCollectionPayload,
    resolveBundledPytestCollectorPath
} from '../../frameworks/pytestBddCollection';
import {
    PYTEST_EVENTS_CHANNEL_ENV,
    PytestBddEventNormalizer,
    resolveBundledPytestReporterPath
} from '../../executionInspector/pytestBddReporter';
import { PytestBddExecutionAdapter } from '../../executionInspector/pytestBddAdapter';
import { PYTEST_CHANNEL_NONCE_ENV } from '../../pythonRuntime';
import { ExecutionDiagnostic } from '../../executionInspector/adapter';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const auditDepsMod = require('../../../scripts/audit-dependencies.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const verifyVsixMod = require('../../../scripts/verify-vsix.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const reproMod = require('../../../scripts/verify-reproducible-build.js');

const REPO_ROOT = path.resolve(__dirname, '../../..');
const PYTEST_BDD_FIXTURE_ROOT = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'pytest_bdd_project');

function findLocalVsCodeCli(): { executable: string; baseArgs: string[]; env: NodeJS.ProcessEnv } | undefined {
    const testRoot = path.join(REPO_ROOT, '.vscode-test');
    if (!fs.existsSync(testRoot)) {
        return undefined;
    }
    for (const entry of fs.readdirSync(testRoot)) {
        if (!entry.startsWith('vscode-')) {
            continue;
        }
        const root = path.join(testRoot, entry);
        if (process.platform === 'win32') {
            const exe = path.join(root, 'Code.exe');
            const cliJs = path.join(root, 'resources', 'app', 'out', 'cli.js');
            if (fs.existsSync(exe) && fs.existsSync(cliJs)) {
                return {
                    executable: exe,
                    baseArgs: [cliJs],
                    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', VSCODE_DEV: '' }
                };
            }
        } else if (process.platform === 'darwin') {
            const bin = path.join(root, 'Visual Studio Code.app', 'Contents', 'Resources', 'app', 'bin', 'code');
            if (fs.existsSync(bin)) {
                return { executable: bin, baseArgs: [], env: { ...process.env } };
            }
        } else {
            const bin = path.join(root, 'bin', 'code');
            if (fs.existsSync(bin)) {
                return { executable: bin, baseArgs: [], env: { ...process.env } };
            }
        }
    }
    return undefined;
}

function findPythonWithPytestBdd(): string | undefined {
    const candidates = process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'];
    for (const exe of candidates) {
        const prefixArgs = exe === 'py' ? ['-3'] : [];
        const probe = cp.spawnSync(
            exe,
            [...prefixArgs, '-c', 'import pytest, pytest_bdd; print("OK")'],
            { encoding: 'utf8', timeout: 10000, shell: false }
        );
        if (probe.status === 0 && (probe.stdout || '').includes('OK')) {
            return exe;
        }
    }
    return undefined;
}

function packageRealVsix(outVsixPath: string): void {
    const nodeExec = reproMod.resolveNodeExecutable();
    const vsceBin = path.join(REPO_ROOT, 'node_modules', '@vscode', 'vsce', 'vsce');
    const env = reproMod.buildFreshEnvironment();

    const buildRes = cp.spawnSync(nodeExec, [path.join(REPO_ROOT, 'esbuild.js'), '--production'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env
    });
    assert.strictEqual(buildRes.status, 0, `Production esbuild failed: ${buildRes.stderr || buildRes.stdout}`);

    const pkgRes = cp.spawnSync(
        nodeExec,
        [vsceBin, 'package', '--no-dependencies', '--skip-license', '--out', outVsixPath],
        {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            env
        }
    );
    assert.strictEqual(pkgRes.status, 0, `vsce package failed: ${pkgRes.stderr || pkgRes.stdout}`);
}

suite('pytest-bdd Dependencies, License Policy, VSIX Allowlist & Installed Bridge Audit', function () {
    this.timeout(90000);

    const tempDirs: string[] = [];

    function makeTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    teardown(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('SEC-007: runtime dependency licenses pass allowlist, disallow copyleft/unknown, and notices match lockfile', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
        const lock = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package-lock.json'), 'utf8'));
        const policy = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'security', 'dependency-audit-policy.json'), 'utf8'));

        // Live repository runtime dependency licenses must all be permissive (MIT / ISC / etc.)
        const graph = auditDepsMod.buildRuntimeDependencyGraph(pkg, lock);
        const liveLicenseIssues = auditDepsMod.verifyRuntimeLicenses(lock, graph, policy);
        assert.deepStrictEqual(
            liveLicenseIssues,
            [],
            `Expected zero runtime license violations, got: ${JSON.stringify(liveLicenseIssues)}`
        );

        // THIRD_PARTY_NOTICES.txt must accurately document MIT, ISC (fastq/glob-parent), commander, Chart.js, and first-party stdlib plugins
        const notices = fs.readFileSync(path.join(REPO_ROOT, 'THIRD_PARTY_NOTICES.txt'), 'utf8');
        for (const expectedText of [
            '@cucumber/gherkin',
            'fast-glob',
            'fastq & glob-parent',
            'License: ISC',
            'commander',
            'Chart.js',
            'vscode_pytest_bdd_collector.py',
            'vscode_pytest_bdd_reporter.py'
        ]) {
            assert.ok(notices.includes(expectedText), `THIRD_PARTY_NOTICES.txt must document "${expectedText}"`);
        }

        // Negative: copyleft or unknown runtime dependency license must fail dependency audit gate
        const badLock = {
            name: 'fixture-ext',
            lockfileVersion: 3,
            packages: {
                '': { dependencies: { 'gpl-pkg': '^1.0.0', 'unknown-pkg': '^1.0.0' } },
                'node_modules/gpl-pkg': { version: '1.0.0', license: 'GPL-3.0-only' },
                'node_modules/unknown-pkg': { version: '1.0.0' }
            }
        };
        const badEval = auditDepsMod.evaluateDependencyAudit({
            packageJson: { name: 'fixture-ext', version: '1.9.0', dependencies: { 'gpl-pkg': '^1.0.0', 'unknown-pkg': '^1.0.0' } },
            packageLock: badLock,
            auditResult: { available: true, report: { vulnerabilities: {} } },
            policy
        });
        assert.strictEqual(badEval.status, 'fail', 'Disallowed/unknown runtime licenses must fail audit');
        assert.strictEqual(badEval.runtimeLicenseIssues.length, 2);
        assert.ok(badEval.runtimeLicenseIssues.some((i: any) => i.package === 'gpl-pkg' && i.license === 'GPL-3.0-only'));
        assert.ok(badEval.runtimeLicenseIssues.some((i: any) => i.package === 'unknown-pkg' && i.license === 'UNKNOWN'));
    });

    test('SEC-008: VSIX audit validates pytest-bdd plugin protocol, rejects missing plugins, incompatible schema, and global registration', () => {
        const makeTree = () => {
            const root = makeTempDir('gpt-vsix-proto-');
            const write = (rel: string, content: string) => {
                const full = path.join(root, ...rel.split('/'));
                fs.mkdirSync(path.dirname(full), { recursive: true });
                fs.writeFileSync(full, content, 'utf8');
            };
            write('[Content_Types].xml', '<Types/>');
            write('extension.vsixmanifest', '<PackageManifest/>');
            write(
                'extension/package.json',
                JSON.stringify({
                    name: 'vscode-gherkin-powertools',
                    version: '1.9.0',
                    publisher: 'carloscamara',
                    license: 'MIT',
                    main: './dist/extension.js'
                })
            );
            write('extension/readme.md', '# Readme\n');
            write('extension/LICENSE', 'MIT License\nPermission is hereby granted, free of charge...');
            write('extension/THIRD_PARTY_NOTICES.txt', '@cucumber/gherkin\nfast-glob\nChart.js\n');
            write('extension/language-configuration.json', '{}');
            write('extension/syntaxes/gherkin.tmLanguage.json', '{}');
            write('extension/gherkin-powertools.schema.json', '{}');
            write('extension/schemas/suppressions.schema.json', '{}');
            write('extension/dist/extension.js', 'module.exports = {};\n');
            write('extension/assets/logo-transparent.png', 'PNG');
            write('extension/assets/execution-inspector.svg', '<svg/>');
            write('extension/assets/vendor/chart.umd.min.js', '/*! Chart.js v4.6.3 */\n');
            write('extension/assets/vscode_behave_formatter.py', '# behave\n');
            write(
                'extension/assets/vscode_pytest_bdd_collector.py',
                fs.readFileSync(path.join(REPO_ROOT, 'assets', 'vscode_pytest_bdd_collector.py'), 'utf8')
            );
            write(
                'extension/assets/vscode_pytest_bdd_reporter.py',
                fs.readFileSync(path.join(REPO_ROOT, 'assets', 'vscode_pytest_bdd_reporter.py'), 'utf8')
            );
            return { root, write };
        };

        // 1. Positive: real repo Python plugins pass VSIX protocol + zero-secret + anti-global-registration audit
        const valid = makeTree();
        const validRes = verifyVsixMod.auditExtractedDirectory(valid.root);
        assert.strictEqual(validRes.checksPassed, true, `Expected valid audit, violations: ${JSON.stringify(validRes.violations)}`);

        // 2. Negative: missing pytest-bdd reporter plugin fails required assets audit
        const missingReporter = makeTree();
        fs.unlinkSync(path.join(missingReporter.root, 'extension', 'assets', 'vscode_pytest_bdd_reporter.py'));
        const missingRes = verifyVsixMod.auditExtractedDirectory(missingReporter.root);
        assert.strictEqual(missingRes.checksPassed, false);
        assert.ok(
            missingRes.violations.some(
                (v: any) => v.type === 'Missing Required Asset' && v.file === 'extension/assets/vscode_pytest_bdd_reporter.py'
            )
        );

        // 3. Negative: incompatible SCHEMA_VERSION in packaged reporter fails protocol audit
        const badSchema = makeTree();
        badSchema.write(
            'extension/assets/vscode_pytest_bdd_reporter.py',
            'SCHEMA_VERSION = 99\nEVENTS_ENV_VAR = "GHERKIN_POWERTOOLS_PYTEST_EVENTS"\nCHANNEL_NONCE_ENV_VAR = "GHERKIN_POWERTOOLS_CHANNEL_NONCE"\n'
        );
        const badSchemaRes = verifyVsixMod.auditExtractedDirectory(badSchema.root);
        assert.strictEqual(badSchemaRes.checksPassed, false);
        assert.ok(
            badSchemaRes.violations.some((v: any) => v.type === 'Invalid Bundled Python Plugin Protocol')
        );

        // 4. Negative: global pytest11 entry-point or pip install in packaged plugin fails audit
        const globalReg = makeTree();
        globalReg.write(
            'extension/assets/vscode_pytest_bdd_collector.py',
            'SCHEMA_VERSION = 1\nREPORT_ENV_VAR = "GHERKIN_POWERTOOLS_COLLECTION_REPORT"\nCHANNEL_NONCE_ENV_VAR = "GHERKIN_POWERTOOLS_CHANNEL_NONCE"\n# entry_points = {"pytest11": ["x=y"]}\n# pip install pytest-bdd\n'
        );
        const globalRegRes = verifyVsixMod.auditExtractedDirectory(globalReg.root);
        assert.strictEqual(globalRegRes.checksPassed, false);
        const globalViolations = globalRegRes.violations.filter(
            (v: any) => v.type === 'Forbidden Global Plugin Registration'
        );
        assert.ok(globalViolations.length >= 2, `Expected pytest11/entry_points/pip violations, got: ${JSON.stringify(globalViolations)}`);
    });

    test('DEV-003: missing bundled resources and incompatible protocol versions fail safely without spawning or false passes', async () => {
        const emptyExtDir = makeTempDir('gpt-missing-plugins-');

        // 1. Explicit extensionPath with missing plugins must return undefined (never fall back to dev repo)
        assert.strictEqual(resolveBundledPytestCollectorPath(emptyExtDir), undefined);
        assert.strictEqual(resolveBundledPytestReporterPath(emptyExtDir), undefined);
        assert.strictEqual(resolveBundledPytestCollectorPath(''), undefined);
        assert.strictEqual(resolveBundledPytestReporterPath(''), undefined);

        // 2. Collector fails cleanly with missing_plugin and zero process spawns
        let collectorSpawned = false;
        const collectRes = await collectPytestBddScenarios({
            trusted: true,
            trigger: 'explicit_command',
            projectRootPath: PYTEST_BDD_FIXTURE_ROOT,
            extensionPath: emptyExtDir,
            isWorkspaceTrustedOverride: true,
            spawnFn: (() => {
                collectorSpawned = true;
                throw new Error('Should never spawn when collector plugin is missing');
            }) as unknown as typeof cp.spawn
        });
        assert.strictEqual(collectRes.ok, false);
        assert.strictEqual(collectRes.reasonCode, 'collector_plugin_missing');
        assert.strictEqual(collectRes.spawnedProcess, false);
        assert.strictEqual(collectorSpawned, false);

        // 3. Execution adapter runTarget & debugTarget abort before start with missing_plugin and zero spawns
        let adapterSpawned = false;
        const diagnostics: ExecutionDiagnostic[] = [];
        const adapter = new PytestBddExecutionAdapter({
            extensionPath: emptyExtDir,
            isWorkspaceTrustedOverride: true,
            spawnFn: (() => {
                adapterSpawned = true;
                throw new Error('Should never spawn when reporter plugin is missing');
            }) as unknown as typeof cp.spawn
        });
        const cts = new vscode.CancellationTokenSource();
        try {
            const runRes = await adapter.runTarget({
                runId: 'missing-plugin-run',
                targetUri: vscode.Uri.file(path.join(PYTEST_BDD_FIXTURE_ROOT, 'features', 'cart.feature')),
                projectRootUri: vscode.Uri.file(PYTEST_BDD_FIXTURE_ROOT),
                configService: undefined as any,
                resolveScenario: () => undefined,
                targetNodeIds: ['tests/test_cart.py::test_add_item'],
                token: cts.token,
                onEvent: () => {},
                onOutput: () => {},
                onDiagnostic: d => diagnostics.push(d)
            });
            assert.strictEqual(runRes.abortedBeforeStart, true);
            assert.strictEqual(adapterSpawned, false);
            assert.ok(diagnostics.some(d => d.kind === 'missing_plugin'));
        } finally {
            cts.dispose();
        }

        // 4. Incompatible collection report schemaVersion (99, 0, missing) rejected cleanly
        for (const badVersion of [99, 0, undefined, '1']) {
            const parsed = normalizePytestBddCollectionPayload(
                { schemaVersion: badVersion, bddItems: [] },
                {
                    projectRootPath: PYTEST_BDD_FIXTURE_ROOT,
                    projectRootCanonicalUri: vscode.Uri.file(PYTEST_BDD_FIXTURE_ROOT).toString()
                }
            );
            assert.strictEqual(parsed.ok, false, `schemaVersion=${String(badVersion)} must be rejected`);
            assert.match(parsed.error, /Unsupported collection report schemaVersion/);
        }

        // 5. Incompatible reporter event protocol schemaVersion (99 / 0) produces unsupported_schema diagnostic and no false pass
        const normalizer = new PytestBddEventNormalizer({
            runId: 'bad-proto-run',
            expectedCaseCount: 1
        });
        const emitted = normalizer.feedChunk(
            `${JSON.stringify({ schemaVersion: 99, seq: 1, ts: 1000, event: 'session_start', data: {} })}\n` +
            `${JSON.stringify({ schemaVersion: 0, seq: 2, ts: 1001, event: 'phase_report', data: { nodeid: 'tests/test_a.py::test_1', when: 'call', outcome: 'passed' } })}\n`
        );
        assert.strictEqual(emitted.length, 0, 'Incompatible protocol frames must not emit scenario events');
        const finalized = normalizer.finalizeSession({ exitCode: 0 });
        assert.strictEqual(
            finalized.summary.streamDiagnostics.filter(d => d.code === 'unsupported_schema').length,
            2,
            'Both incompatible protocol versions must record unsupported_schema diagnostics'
        );
        assert.strictEqual(finalized.summary.runOutcome.missingEvents, true, 'Exit 0 with only incompatible protocol frames must flag missingEvents rather than false pass');
    });

    test('Clean VSIX install: packages real VSIX, installs into isolated profile, and executes pytest-bdd collector & reporter from installed extension against real fixture', () => {
        const codeCli = findLocalVsCodeCli();
        assert.ok(codeCli, 'Expected downloaded VS Code CLI under .vscode-test/');

        const profileRoot = makeTempDir('gpt pytest vsix ');
        const userDataDir = path.join(profileRoot, 'User Data');
        const extensionsDir = path.join(profileRoot, 'My Extensions');
        const vsixPath = path.join(profileRoot, 'gherkin-powertools-1.9.0.vsix');

        // 1. Build and audit real VSIX (must pass strict allowlist, protocol, license, and secret checks)
        packageRealVsix(vsixPath);
        const vsixAudit = verifyVsixMod.verifyVsix(vsixPath);
        assert.strictEqual(
            vsixAudit.checksPassed,
            true,
            `Real VSIX failed audit: ${JSON.stringify(vsixAudit.violations)}`
        );

        // Ensure no fixture .feature files or __pycache__ leaked into the VSIX
        assert.ok(
            !vsixAudit.fileList.some((f: { path: string }) => f.path.endsWith('.feature') || f.path.includes('__pycache__')),
            'VSIX must never contain .feature fixtures or __pycache__'
        );

        // 2. Install real VSIX into clean isolated VS Code profile outside source tree
        const spawnOpts: cp.SpawnSyncOptionsWithStringEncoding = {
            cwd: profileRoot,
            encoding: 'utf8',
            shell: false,
            env: codeCli!.env,
            timeout: 60000
        };
        const installRes = cp.spawnSync(
            codeCli!.executable,
            [
                ...codeCli!.baseArgs,
                '--user-data-dir', userDataDir,
                '--extensions-dir', extensionsDir,
                '--install-extension', vsixPath,
                '--force'
            ],
            spawnOpts
        );
        assert.strictEqual(installRes.status, 0, `Clean VSIX install failed: ${installRes.stderr || installRes.stdout}`);

        const installedFolder = fs
            .readdirSync(extensionsDir)
            .find(name => name.toLowerCase().startsWith('carloscamara.vscode-gherkin-powertools-'));
        assert.ok(installedFolder, 'Expected unpacked extension folder in isolated extensions directory');
        const installedExtPath = path.join(extensionsDir, installedFolder!);

        // 3. Resolve all three bundled Python plugins strictly from the installed extension path
        const installedCollector = resolveBundledPytestCollectorPath(installedExtPath);
        const installedReporter = resolveBundledPytestReporterPath(installedExtPath);
        const installedBehaveFormatter = path.join(installedExtPath, 'assets', 'vscode_behave_formatter.py');
        assert.strictEqual(installedCollector, path.join(installedExtPath, 'assets', 'vscode_pytest_bdd_collector.py'));
        assert.strictEqual(installedReporter, path.join(installedExtPath, 'assets', 'vscode_pytest_bdd_reporter.py'));
        assert.ok(fs.existsSync(installedBehaveFormatter), 'Behave formatter must coexist in installed extension');

        // 4. Execute both installed pytest-bdd bridges against the real committed fixture (no global plugin registration)
        const pythonExe = findPythonWithPytestBdd();
        if (!pythonExe) {
            return;
        }
        const prefixArgs = pythonExe === 'py' ? ['-3'] : [];
        const installedAssetsDir = path.join(installedExtPath, 'assets');
        const collectOut = path.join(profileRoot, 'installed-collect.json');
        const collectNonce = crypto.randomBytes(12).toString('hex');

        const collectRun = cp.spawnSync(
            pythonExe,
            [...prefixArgs, '-m', 'pytest', '--collect-only', '-q', '-p', 'vscode_pytest_bdd_collector'],
            {
                cwd: PYTEST_BDD_FIXTURE_ROOT,
                encoding: 'utf8',
                timeout: 30000,
                shell: false,
                env: {
                    ...process.env,
                    PYTHONDONTWRITEBYTECODE: '1',
                    PYTHONPATH: installedAssetsDir,
                    [PYTEST_COLLECTION_REPORT_ENV]: collectOut,
                    [PYTEST_CHANNEL_NONCE_ENV]: collectNonce
                }
            }
        );
        assert.strictEqual(collectRun.status, 0, `Installed collector bridge failed: ${collectRun.stderr || collectRun.stdout}`);
        const collectedJson = JSON.parse(fs.readFileSync(collectOut, 'utf8'));
        assert.strictEqual(collectedJson.schemaVersion, 1);
        assert.strictEqual(collectedJson.channelNonce, collectNonce);
        assert.ok(Array.isArray(collectedJson.bddItems) && collectedJson.bddItems.length > 0);
        assert.ok(collectedJson.ordinaryPytestItemCount >= 1);

        // Execute one collected passing BDD nodeid through the installed reporter plugin
        const targetNodeId = collectedJson.bddItems.find((item: any) =>
            typeof item.nodeid === 'string' && item.nodeid.includes('test_parsers.py')
        )?.nodeid || collectedJson.bddItems[0].nodeid;
        assert.ok(targetNodeId, 'Expected a collected BDD nodeid to execute');

        const eventsOut = path.join(profileRoot, 'installed-events.ndjson');
        const runNonce = crypto.randomBytes(12).toString('hex');
        const execRun = cp.spawnSync(
            pythonExe,
            [...prefixArgs, '-m', 'pytest', '-p', 'vscode_pytest_bdd_reporter', '--', targetNodeId],
            {
                cwd: PYTEST_BDD_FIXTURE_ROOT,
                encoding: 'utf8',
                timeout: 30000,
                shell: false,
                env: {
                    ...process.env,
                    PYTHONDONTWRITEBYTECODE: '1',
                    PYTHONPATH: installedAssetsDir,
                    [PYTEST_EVENTS_CHANNEL_ENV]: eventsOut,
                    [PYTEST_CHANNEL_NONCE_ENV]: runNonce
                }
            }
        );
        assert.ok(
            execRun.status === 0 || execRun.status === 1,
            `Installed reporter bridge exited unexpectedly (${execRun.status}): ${execRun.stderr}`
        );
        const normalizer = new PytestBddEventNormalizer({
            runId: 'installed-vsix-bridge-run',
            expectedChannelNonce: runNonce,
            expectedCaseCount: 1
        });
        normalizer.feedChunk(fs.readFileSync(eventsOut, 'utf8'));
        const finalized = normalizer.finalizeSession({ exitCode: execRun.status });
        assert.strictEqual(finalized.summary.channelNonceValid, true, 'Installed reporter nonce handshake must verify');
        assert.strictEqual(finalized.summary.malformedEventCount, 0);
        assert.strictEqual(finalized.summary.bddCaseCount, 1);
        assert.strictEqual(finalized.summary.ordinaryItemCount, 0, 'Ordinary pytest sentinel must never execute');
    });
});
