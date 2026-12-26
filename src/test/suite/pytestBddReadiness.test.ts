import * as assert from 'assert';
import * as cp from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import { DiagnosticEngine } from '../../diagnostics';
import {
    PYTEST_BDD_READINESS_MARKER,
    buildPytestBddReadinessProbeScript,
    evaluatePytestBddReadinessFromPayload,
    formatPytestBddReadinessSummary,
    parsePytestBddProbeOutput,
    probePytestBddRuntimeReadiness
} from '../../frameworks/pytestBddReadiness';
import { resolveVsCodeProjectConfig } from '../../projectConfigResolution';
import { parsePinnedRequirements } from '../../utils/toolchainMatrix';
import { ResourceIdentity } from '../../utils/resourceIdentity';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const PYTEST_BDD_FIXTURE_DIR = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'pytest_bdd_project');
const MATRIX_FIXTURE_DIR = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'toolchain-matrix');
const PYTHON_CMD = process.platform === 'win32' ? 'python' : 'python3';

function createFakeChildProcess(behavior: {
    stdout?: string;
    stderr?: string;
    exitCode?: number | null;
    error?: NodeJS.ErrnoException;
}): cp.ChildProcess {
    const child = new EventEmitter() as cp.ChildProcess;
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    (child as unknown as { stdout: EventEmitter }).stdout = stdout;
    (child as unknown as { stderr: EventEmitter }).stderr = stderr;
    (child as unknown as { pid: number }).pid = 99999;
    (child as unknown as { kill: () => boolean }).kill = () => true;

    setImmediate(() => {
        if (behavior.error) {
            child.emit('error', behavior.error);
            return;
        }
        if (behavior.stdout) {
            stdout.emit('data', Buffer.from(behavior.stdout, 'utf8'));
        }
        if (behavior.stderr) {
            stderr.emit('data', Buffer.from(behavior.stderr, 'utf8'));
        }
        child.emit('close', behavior.exitCode ?? 0, null);
    });
    return child;
}

function readMatrixPins(fixtureName: string): ReadonlyMap<string, string> {
    const reqPath = path.join(MATRIX_FIXTURE_DIR, fixtureName, 'requirements.txt');
    assert.ok(fs.existsSync(reqPath), `Missing matrix fixture: ${reqPath}`);
    return parsePinnedRequirements(fs.readFileSync(reqPath, 'utf8'));
}

function createNoopDiagnostics(): vscode.DiagnosticCollection {
    return {
        name: 'readiness-test',
        set: () => undefined,
        delete: () => undefined,
        clear: () => undefined,
        forEach: () => undefined,
        get: () => [],
        has: () => false,
        dispose: () => undefined
    } as unknown as vscode.DiagnosticCollection;
}

suite('pytest-bdd Runtime Readiness & Version Validation Test Suite', () => {
    let sandbox: sinon.SinonSandbox;
    let tempRoot: string;

    setup(() => {
        sandbox = sinon.createSandbox();
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-pytest-ready-'));
    });

    teardown(() => {
        sandbox.restore();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('enforces Workspace Trust (SEC-001), virtual host boundaries, zero auto-install, and zero activation probing', async () => {
        // 1. Static source policy: readiness module never invokes pip/network and extension activation never probes Python
        const probeScript = buildPytestBddReadinessProbeScript();
        assert.strictEqual(/\b(?:pip|subprocess|urllib|http|socket)\b/i.test(probeScript), false, 'Probe script must remain offline metadata-only');
        const readinessSrc = fs.readFileSync(
            path.join(REPO_ROOT, 'src', 'frameworks', 'pytestBddReadiness.ts'),
            'utf8'
        );
        assert.strictEqual(
            /(?:['"`]-m['"`]\s*,\s*['"`]pip['"`]|spawn\w*\(\s*['"`]pip3?['"`]|exec\w*\(\s*['"`]pip3?)/i.test(readinessSrc),
            false,
            'Readiness validator must never invoke pip install'
        );
        const extensionSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'extension.ts'), 'utf8');
        assert.strictEqual(
            extensionSrc.includes('probePytestBddRuntimeReadiness'),
            false,
            'Runtime readiness probe must never execute automatically during extension activation'
        );

        // 2. Untrusted workspace spawns ZERO processes and returns actionable untrusted status
        sandbox.stub(vscode.workspace, 'isTrusted').get(() => false);
        const spawnSpy = sandbox.spy();
        const rootUri = vscode.Uri.file(tempRoot);
        const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'untrusted-proj', index: 0 };

        const untrustedReport = await probePytestBddRuntimeReadiness(rootUri, {
            workspaceFolder: folder,
            spawnFn: spawnSpy as unknown as typeof cp.spawn
        });

        assert.strictEqual(untrustedReport.status, 'untrusted');
        assert.strictEqual(untrustedReport.ready, false);
        assert.strictEqual(untrustedReport.reasonCode, 'workspace_untrusted');
        assert.strictEqual(untrustedReport.spawnedProcess, false);
        assert.strictEqual(spawnSpy.called, false, 'Untrusted readiness check must spawn zero processes');
        assert.match(untrustedReport.guidance, /Restricted Mode/i);

        // 3. Virtual workspace (`vscode-vfs://`) spawns ZERO processes
        sandbox.stub(vscode.workspace, 'isTrusted').get(() => true);
        const virtualUri = vscode.Uri.parse('vscode-vfs://github/owner/repo/features/login.feature');
        const virtualReport = await probePytestBddRuntimeReadiness(virtualUri, {
            spawnFn: spawnSpy as unknown as typeof cp.spawn
        });
        assert.strictEqual(virtualReport.status, 'unavailable_host');
        assert.strictEqual(virtualReport.ready, false);
        assert.strictEqual(virtualReport.reasonCode, 'virtual_workspace');
        assert.strictEqual(virtualReport.spawnedProcess, false);
        assert.strictEqual(spawnSpy.called, false);
    });

    test('distinguishes supported matrix pairs, missing pytest, missing pytest-bdd, unsupported versions, incompatible pairs, and offline mode', async () => {
        const rootUri = vscode.Uri.file(tempRoot);
        const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'matrix-check', index: 0 };
        const minPins = readMatrixPins('pytest-bdd-minimum');
        const curPins = readMatrixPins('pytest-bdd-current');

        const runWithPayload = async (
            payload: Parameters<typeof evaluatePytestBddReadinessFromPayload>[0],
            offline = false
        ) => {
            return probePytestBddRuntimeReadiness(rootUri, {
                workspaceFolder: folder,
                explicitInterpreter: PYTHON_CMD,
                offline,
                probeOverride: async () => payload
            });
        };

        // 1. Current pinned compatible pair -> ready
        const currentReady = await runWithPayload({
            pythonVersion: '3.13.17',
            pytestVersion: curPins.get('pytest'),
            pytestBddVersion: curPins.get('pytest-bdd'),
            installedPlugins: []
        });
        assert.strictEqual(currentReady.status, 'ready');
        assert.strictEqual(currentReady.ready, true);
        assert.strictEqual(currentReady.reasonCode, 'matched_current_pair');
        assert.strictEqual(currentReady.matchedPairId, 'pytest-bdd-current');
        assert.strictEqual(currentReady.tier, 'current');
        assert.strictEqual(currentReady.detectedVersions.python, '3.13.17');
        assert.strictEqual(currentReady.detectedVersions.pytest, curPins.get('pytest'));
        assert.strictEqual(currentReady.detectedVersions.pytestBdd, curPins.get('pytest-bdd'));

        // 2. Minimum pinned compatible pair -> ready
        const minReady = await runWithPayload({
            pythonVersion: '3.10.14',
            pytestVersion: minPins.get('pytest'),
            pytestBddVersion: minPins.get('pytest-bdd'),
            installedPlugins: []
        });
        assert.strictEqual(minReady.status, 'ready');
        assert.strictEqual(minReady.ready, true);
        assert.strictEqual(minReady.reasonCode, 'matched_minimum_pair');
        assert.strictEqual(minReady.matchedPairId, 'pytest-bdd-min');
        assert.strictEqual(minReady.tier, 'minimum');

        // 3. Missing pytest (empty environment) — online and offline guidance
        const missingPytestOffline = await runWithPayload(
            { pythonVersion: '3.13.17', pytestVersion: null, pytestBddVersion: null, installedPlugins: [] },
            true
        );
        assert.strictEqual(missingPytestOffline.status, 'missing_tool');
        assert.strictEqual(missingPytestOffline.ready, false);
        assert.strictEqual(missingPytestOffline.reasonCode, 'missing_pytest');
        assert.deepStrictEqual(missingPytestOffline.missingTools, ['pytest', 'pytest-bdd']);
        assert.strictEqual(missingPytestOffline.offline, true);
        assert.match(missingPytestOffline.guidance, /--no-index --find-links/);
        assert.match(missingPytestOffline.guidance, /never auto-installs/i);

        // 4. Plain pytest installed, pytest-bdd missing -> strictly distinct from missing pytest
        const missingBddOnly = await runWithPayload({
            pythonVersion: '3.13.17',
            pytestVersion: '9.2.0',
            pytestBddVersion: null,
            installedPlugins: []
        });
        assert.strictEqual(missingBddOnly.status, 'missing_tool');
        assert.strictEqual(missingBddOnly.ready, false);
        assert.strictEqual(missingBddOnly.reasonCode, 'missing_pytest_bdd');
        assert.deepStrictEqual(missingBddOnly.missingTools, ['pytest-bdd']);
        assert.match(missingBddOnly.message, /Plain pytest 9\.2\.0 is installed, but pytest-bdd was not found/);

        // 5. Unsupported Python / pytest / pytest-bdd versions
        const eolPython = await runWithPayload({
            pythonVersion: '3.9.20',
            pytestVersion: '9.2.0',
            pytestBddVersion: '9.0.1'
        });
        assert.strictEqual(eolPython.status, 'unsupported_version');
        assert.strictEqual(eolPython.reasonCode, 'unsupported_python_version');

        const oldPytest = await runWithPayload({
            pythonVersion: '3.12.4',
            pytestVersion: '7.4.4',
            pytestBddVersion: '8.1.0'
        });
        assert.strictEqual(oldPytest.status, 'unsupported_version');
        assert.strictEqual(oldPytest.reasonCode, 'unsupported_pytest_version');

        const oldBdd = await runWithPayload({
            pythonVersion: '3.12.4',
            pytestVersion: '8.3.5',
            pytestBddVersion: '7.3.0'
        });
        assert.strictEqual(oldBdd.status, 'unsupported_version');
        assert.strictEqual(oldBdd.reasonCode, 'unsupported_pytest_bdd_version');

        // 6. Incompatible major pair (pytest 9.x + pytest-bdd 8.1.0) & conflicting plugin
        const mismatchedPair = await runWithPayload({
            pythonVersion: '3.13.17',
            pytestVersion: '9.2.0',
            pytestBddVersion: '8.1.0'
        });
        assert.strictEqual(mismatchedPair.status, 'incompatible_pair');
        assert.strictEqual(mismatchedPair.reasonCode, 'incompatible_pytest_pair');

        const conflictingPlugin = await runWithPayload({
            pythonVersion: '3.13.17',
            pytestVersion: '9.2.0',
            pytestBddVersion: '9.0.1',
            installedPlugins: [{ name: 'pytest-gherkin', version: '1.0.0' }]
        });
        assert.strictEqual(conflictingPlugin.status, 'incompatible_pair');
        assert.strictEqual(conflictingPlugin.reasonCode, 'incompatible_pytest_plugin');

        // Summary formatter includes status, detected versions, guidance, and documented tested matrix pairs
        const summary = formatPytestBddReadinessSummary(missingBddOnly);
        assert.match(summary, /missing_pytest_bdd/);
        assert.match(summary, /Python 3\.13\.17, pytest 9\.2\.0/);
        assert.match(summary, /Tested Pairs:/);
        assert.match(summary, /pytest 9\.2\.0 \+ pytest-bdd 9\.0\.1/);
    });

    test('probes real Python runtime on committed pytest_bdd_project without importing cwd trap files, and validates a real empty venv', async function () {
        this.timeout(20_000);

        const pyCheck = cp.spawnSync(PYTHON_CMD, ['--version'], { encoding: 'utf8', shell: false });
        const hasRealPython = pyCheck.status === 0;

        // 1. Copy real committed pytest_bdd_project fixture and plant a trap `pytest.py` in cwd
        const fixtureCopy = path.join(tempRoot, 'pytest_bdd_fixture_live');
        fs.cpSync(PYTEST_BDD_FIXTURE_DIR, fixtureCopy, { recursive: true });
        fs.writeFileSync(
            path.join(fixtureCopy, 'pytest.py'),
            'raise RuntimeError("TRAP: readiness probe must NEVER import workspace files!")\n',
            'utf8'
        );

        const fixtureUri = vscode.Uri.file(fixtureCopy);
        const fixtureFolder: vscode.WorkspaceFolder = { uri: fixtureUri, name: 'pytest_bdd_fixture_live', index: 0 };

        if (hasRealPython) {
            const liveReport = await probePytestBddRuntimeReadiness(fixtureUri, {
                workspaceFolder: fixtureFolder,
                explicitInterpreter: PYTHON_CMD
            });

            assert.strictEqual(liveReport.spawnedProcess, true);
            assert.ok(liveReport.detectedVersions.python, 'Live Python probe must report Python version');
            assert.notStrictEqual(
                liveReport.status,
                'probe_error',
                `Probe must not import trap pytest.py or fail: ${liveReport.message}`
            );
            assert.ok(
                liveReport.status === 'ready' ||
                liveReport.reasonCode === 'missing_pytest' ||
                liveReport.reasonCode === 'missing_pytest_bdd' ||
                liveReport.status === 'unsupported_version' ||
                liveReport.status === 'incompatible_pair',
                `Unexpected live readiness outcome: ${liveReport.status} (${liveReport.reasonCode})`
            );

            // 2. Real isolated empty venv check (manual validation scenario: switch to empty venv)
            const emptyVenvDir = path.join(tempRoot, 'empty-venv');
            const venvCreate = cp.spawnSync(
                PYTHON_CMD,
                ['-m', 'venv', '--without-pip', emptyVenvDir],
                { encoding: 'utf8', shell: false, timeout: 15_000 }
            );
            const venvPython = process.platform === 'win32'
                ? path.join(emptyVenvDir, 'Scripts', 'python.exe')
                : path.join(emptyVenvDir, 'bin', 'python');

            if (venvCreate.status === 0 && fs.existsSync(venvPython)) {
                const emptyVenvReport = await probePytestBddRuntimeReadiness(fixtureUri, {
                    workspaceFolder: fixtureFolder,
                    explicitInterpreter: venvPython
                });
                assert.strictEqual(emptyVenvReport.spawnedProcess, true);
                assert.strictEqual(emptyVenvReport.interpreterSource, 'explicitInterpreter');
                assert.strictEqual(emptyVenvReport.status, 'missing_tool');
                assert.strictEqual(emptyVenvReport.ready, false);
                assert.strictEqual(emptyVenvReport.reasonCode, 'missing_pytest');
                assert.deepStrictEqual(emptyVenvReport.missingTools, ['pytest', 'pytest-bdd']);
                assert.match(emptyVenvReport.guidance, /pytest==9\.2\.0/);
                assert.match(emptyVenvReport.guidance, /never auto-installs/i);
            }
        } else {
            // Honest negative verification when Python is absent on the host
            const noPyReport = await probePytestBddRuntimeReadiness(fixtureUri, {
                workspaceFolder: fixtureFolder,
                allowPathFallback: false
            });
            assert.strictEqual(noPyReport.status, 'missing_tool');
            assert.strictEqual(noPyReport.reasonCode, 'missing_python');
        }
    });

    test('validates interpreter errors, cancellation, spawn failures, secret redaction, and malformed probe output', async () => {
        const rootUri = vscode.Uri.file(tempRoot);
        const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'errors-proj', index: 0 };

        // 1. Nonexistent explicit interpreter -> invalid_interpreter with zero process spawns
        const missingExePath = path.join(tempRoot, 'does-not-exist', 'python.exe');
        const invalidExeReport = await probePytestBddRuntimeReadiness(rootUri, {
            workspaceFolder: folder,
            explicitInterpreter: missingExePath
        });
        assert.strictEqual(invalidExeReport.status, 'invalid_interpreter');
        assert.strictEqual(invalidExeReport.reasonCode, 'invalid_interpreter');
        assert.strictEqual(invalidExeReport.spawnedProcess, false);
        assert.match(invalidExeReport.guidance, /gherkinPowerTools\.pytest\.pythonInterpreter/);

        // 2. Shell metacharacters in explicit interpreter -> rejected safely
        const shellInjectReport = await probePytestBddRuntimeReadiness(rootUri, {
            workspaceFolder: folder,
            explicitInterpreter: 'python3; rm -rf /'
        });
        assert.strictEqual(shellInjectReport.status, 'invalid_interpreter');
        assert.strictEqual(shellInjectReport.spawnedProcess, false);

        // 3. Pre-cancelled token -> probe_cancelled with zero spawns
        const cts = new vscode.CancellationTokenSource();
        cts.cancel();
        const spawnSpy = sandbox.spy();
        const cancelledReport = await probePytestBddRuntimeReadiness(rootUri, {
            workspaceFolder: folder,
            explicitInterpreter: PYTHON_CMD,
            token: cts.token,
            spawnFn: spawnSpy as unknown as typeof cp.spawn
        });
        cts.dispose();
        assert.strictEqual(cancelledReport.status, 'probe_error');
        assert.strictEqual(cancelledReport.reasonCode, 'probe_cancelled');
        assert.strictEqual(cancelledReport.spawnedProcess, false);
        assert.strictEqual(spawnSpy.called, false);

        // 4. Spawn ENOENT -> interpreter_not_found
        const enoentErr = Object.assign(new Error('spawn python ENOENT'), { code: 'ENOENT' });
        const enoentReport = await probePytestBddRuntimeReadiness(rootUri, {
            workspaceFolder: folder,
            explicitInterpreter: 'python3',
            spawnFn: (() => createFakeChildProcess({ error: enoentErr })) as unknown as typeof cp.spawn
        });
        assert.strictEqual(enoentReport.status, 'invalid_interpreter');
        assert.strictEqual(enoentReport.reasonCode, 'interpreter_not_found');

        // 5. Spawn EACCES -> permission_denied
        const eaccesErr = Object.assign(new Error('spawn python EACCES'), { code: 'EACCES' });
        const eaccesReport = await probePytestBddRuntimeReadiness(rootUri, {
            workspaceFolder: folder,
            explicitInterpreter: 'python3',
            spawnFn: (() => createFakeChildProcess({ error: eaccesErr })) as unknown as typeof cp.spawn
        });
        assert.strictEqual(eaccesReport.status, 'invalid_interpreter');
        assert.strictEqual(eaccesReport.reasonCode, 'permission_denied');

        // 6. Non-zero exit with secret token in stderr -> probe_failed with redacted message
        const nonZeroReport = await probePytestBddRuntimeReadiness(rootUri, {
            workspaceFolder: folder,
            explicitInterpreter: 'python3',
            spawnFn: (() => createFakeChildProcess({
                stderr: 'Fatal error: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.superSecretPayload.sig123456\n',
                exitCode: 1
            })) as unknown as typeof cp.spawn
        });
        assert.strictEqual(nonZeroReport.status, 'probe_error');
        assert.strictEqual(nonZeroReport.reasonCode, 'probe_failed');
        assert.strictEqual(nonZeroReport.message.includes('superSecretPayload'), false, 'Stderr secrets must be redacted');
        assert.match(nonZeroReport.message, /<redacted>/);

        // 7. Malformed probe output -> unparseable_probe_output
        const malformedReport = await probePytestBddRuntimeReadiness(rootUri, {
            workspaceFolder: folder,
            explicitInterpreter: 'python3',
            spawnFn: (() => createFakeChildProcess({
                stdout: `${PYTEST_BDD_READINESS_MARKER}{not-valid-json\n`,
                exitCode: 0
            })) as unknown as typeof cp.spawn
        });
        assert.strictEqual(malformedReport.status, 'probe_error');
        assert.strictEqual(malformedReport.reasonCode, 'unparseable_probe_output');

        // Pure parser checks: handles stray startup stdout before marker and rejects invalid shapes
        const parsedOk = parsePytestBddProbeOutput(
            `sitecustomize banner\n${PYTEST_BDD_READINESS_MARKER}{"pythonVersion":"3.13.17","pytestVersion":"9.2.0","pytestBddVersion":"9.0.1","installedPlugins":[]}\n`
        );
        assert.ok(parsedOk);
        assert.strictEqual(parsedOk!.pythonVersion, '3.13.17');
        assert.strictEqual(parsedOk!.pytestBddVersion, '9.0.1');
        assert.strictEqual(parsePytestBddProbeOutput('no marker here'), undefined);
        assert.ok(buildPytestBddReadinessProbeScript().includes('importlib'));
    });

    test('integrates trusted readiness diagnostics into DiagnosticEngine for pytest-bdd workspaces without affecting Behave workspaces', async () => {
        const wsDir = path.join(tempRoot, 'diag-pytest-ws');
        fs.mkdirSync(wsDir, { recursive: true });
        fs.writeFileSync(
            path.join(wsDir, '.gherkin-powertoolsrc.json'),
            JSON.stringify({
                framework: 'pytest-bdd',
                pytest: {
                    pythonInterpreter: path.join(wsDir, 'missing-venv', 'python')
                }
            }),
            'utf8'
        );

        const rootUri = vscode.Uri.file(wsDir);
        const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'diag-pytest-ws', index: 0 };

        sandbox.stub(vscode.workspace, 'workspaceFolders').value([folder]);
        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').callsFake(u =>
            ResourceIdentity.isUriUnderRoot(u, rootUri) ? folder : undefined
        );
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: () => undefined,
            inspect: () => undefined
        } as unknown as vscode.WorkspaceConfiguration);

        const configService = new ConfigurationService(createNoopDiagnostics(), {
            load: async wf => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
        });
        await configService.initialize();

        const engine = new DiagnosticEngine();
        const report = await engine.collectDiagnostics(undefined, undefined, configService);
        assert.ok(report.pytestBddReadiness, 'DiagnosticEngine should report pytest-bdd readiness for pytest-bdd projects');
        assert.strictEqual(report.pytestBddReadiness!.status, 'invalid_interpreter');
        assert.ok(report.warnings.some(w => w.includes('pytest-bdd runtime readiness')));

        const md = engine.generateReportMarkdown(report);
        assert.match(md, /--- PYTEST-BDD RUNTIME READINESS ---/);
        assert.match(md, /Tested Pairs:/);
    });
});
