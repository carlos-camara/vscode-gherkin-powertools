import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import {
    InvalidExecutionExecutableError,
    buildPythonModuleInvocation,
    clearLocalVenvProbeCache,
    createManagedTempFile,
    resolvePythonInterpreter,
    runManagedPythonProcess
} from '../../pythonRuntime';
import {
    activeExecutions,
    classifyRunnerOutputFailure,
    clearAllExecutionReservations,
    clearSessionExecutionArgs,
    resolveBehaveExecutionDetails,
    runBehaveForTestRun,
    setSessionExecutionArgs,
    snapshotExecutionAdditionalArgs,
    tryReserveExecution
} from '../../execution';
import { ResourceIdentity } from '../../utils/resourceIdentity';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const BEHAVE_FIXTURE_DIR = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'behave_project');
const PYTHON_CMD = process.platform === 'win32' ? 'python' : 'python3';

function createNoopDiagnostics(): vscode.DiagnosticCollection {
    return {
        name: 'python-runtime-orch-test',
        set: () => undefined,
        delete: () => undefined,
        clear: () => undefined,
        forEach: () => undefined,
        get: () => [],
        has: () => false,
        dispose: () => undefined
    } as unknown as vscode.DiagnosticCollection;
}

suite('Shared Python Runtime & Process Orchestration Test Suite', () => {
    let tempRoot: string;

    setup(() => {
        clearAllExecutionReservations();
        clearLocalVenvProbeCache();
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-py-runtime-'));
    });

    teardown(() => {
        clearAllExecutionReservations();
        clearLocalVenvProbeCache();
        try {
            fs.rmSync(tempRoot, { recursive: true, force: true });
        } catch {
            // Best-effort temp cleanup
        }
    });

    test('separates pytest-bdd arguments from Behave arguments with zero cross-framework leakage', () => {
        const wsDir = path.join(tempRoot, 'proj-args');
        fs.mkdirSync(wsDir, { recursive: true });
        const folder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(wsDir), name: 'proj-args', index: 0 };
        const featureUri = vscode.Uri.file(path.join(wsDir, 'features', 'sample.feature'));

        const fakeConfigService = {
            getConfiguration: () => ({
                behave: {
                    additionalArguments: ['--tags=@behave-only', '--no-capture'],
                    execution: { executable: 'behave', arguments: [] }
                }
            })
        } as unknown as ConfigurationService;

        try {
            // Behave reads behave.additionalArguments; pytest-bdd NEVER inherits Behave's arguments
            assert.deepStrictEqual(
                snapshotExecutionAdditionalArgs(featureUri, fakeConfigService, 'behave', folder),
                ['--tags=@behave-only', '--no-capture']
            );
            assert.deepStrictEqual(
                snapshotExecutionAdditionalArgs(featureUri, fakeConfigService, 'pytest-bdd', folder),
                [],
                'Behave additionalArguments must never leak into pytest-bdd'
            );

            // Framework-specific configured args are honored strictly for pytest-bdd
            assert.deepStrictEqual(
                snapshotExecutionAdditionalArgs(featureUri, fakeConfigService, 'pytest-bdd', folder, ['-k', 'checkout']),
                ['-k', 'checkout']
            );

            // Scoped session overrides remain isolated per framework
            setSessionExecutionArgs(featureUri, ['--tags=@session-behave'], 'behave', folder);
            setSessionExecutionArgs(featureUri, ['-m', 'smoke', '-v'], 'pytest-bdd', folder);
            assert.deepStrictEqual(
                snapshotExecutionAdditionalArgs(featureUri, fakeConfigService, 'behave', folder),
                ['--tags=@session-behave']
            );
            assert.deepStrictEqual(
                snapshotExecutionAdditionalArgs(featureUri, fakeConfigService, 'pytest-bdd', folder),
                ['-m', 'smoke', '-v']
            );

            // buildPythonModuleInvocation produces clean argv array and rejects invalid module names / NUL bytes
            const inv = buildPythonModuleInvocation({
                interpreter: {
                    executable: PYTHON_CMD,
                    prefixArgs: ['-u'],
                    source: 'explicitInterpreter'
                },
                framework: 'pytest-bdd',
                moduleName: 'pytest',
                projectCwd: wsDir,
                moduleArgs: ['--collect-only', '-q'],
                additionalArgs: snapshotExecutionAdditionalArgs(featureUri, fakeConfigService, 'pytest-bdd', folder)
            });
            assert.strictEqual(inv.executable, PYTHON_CMD);
            assert.deepStrictEqual(inv.args, ['-u', '-m', 'pytest', '--collect-only', '-q', '-m', 'smoke', '-v']);
            assert.strictEqual(inv.cwd, wsDir);

            assert.throws(
                () =>
                    buildPythonModuleInvocation({
                        interpreter: { executable: PYTHON_CMD, prefixArgs: [], source: 'explicitInterpreter' },
                        framework: 'pytest-bdd',
                        moduleName: 'pytest; rm -rf /',
                        projectCwd: wsDir
                    }),
                InvalidExecutionExecutableError
            );
            assert.throws(
                () =>
                    buildPythonModuleInvocation({
                        interpreter: { executable: PYTHON_CMD, prefixArgs: [], source: 'explicitInterpreter' },
                        framework: 'pytest-bdd',
                        moduleName: 'pytest',
                        projectCwd: wsDir,
                        additionalArgs: ['ok', 'bad\0arg']
                    }),
                InvalidExecutionExecutableError
            );
        } finally {
            clearSessionExecutionArgs(featureUri, 'behave', folder);
            clearSessionExecutionArgs(featureUri, 'pytest-bdd', folder);
        }
    });

    test('resolves local venv with spaces and Unicode paths, rejects missing explicit interpreter, and preserves Behave precedence', async () => {
        const unicodeWs = path.join(tempRoot, 'proyecto café spaces');
        const venvBinDir = process.platform === 'win32'
            ? path.join(unicodeWs, '.venv', 'Scripts')
            : path.join(unicodeWs, '.venv', 'bin');
        const venvPython = path.join(venvBinDir, process.platform === 'win32' ? 'python.exe' : 'python');
        fs.mkdirSync(venvBinDir, { recursive: true });
        fs.writeFileSync(venvPython, 'placeholder-exe', 'utf8');

        const folder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(unicodeWs), name: 'unicode-ws', index: 0 };
        const featureUri = vscode.Uri.file(path.join(unicodeWs, 'features', 'café.feature'));

        const origGetExtension = vscode.extensions.getExtension;
        const origGetFolder = vscode.workspace.getWorkspaceFolder;
        try {
            // Stub out ms-python.python so local venv resolution is exercised deterministically
            (vscode.extensions as unknown as { getExtension: typeof vscode.extensions.getExtension }).getExtension = () => undefined;
            (vscode.workspace as unknown as { getWorkspaceFolder: typeof vscode.workspace.getWorkspaceFolder }).getWorkspaceFolder = () => folder;

            // 1. Local venv with spaces + Unicode resolves cleanly
            const resolvedVenv = await resolvePythonInterpreter(featureUri, { workspaceFolder: folder });
            assert.ok(resolvedVenv);
            assert.strictEqual(resolvedVenv!.source, 'localVenv');
            assert.strictEqual(
                ResourceIdentity.areEqual(vscode.Uri.file(resolvedVenv!.executable), vscode.Uri.file(venvPython)),
                true,
                `Expected ${resolvedVenv!.executable} to match ${venvPython}`
            );

            // 2. Missing explicit interpreter and shell metacharacter injection throw InvalidExecutionExecutableError
            const missingExe = path.join(unicodeWs, 'does-not-exist', 'python.exe');
            await assert.rejects(
                () =>
                    resolvePythonInterpreter(featureUri, {
                        workspaceFolder: folder,
                        explicitExecutable: missingExe
                    }),
                InvalidExecutionExecutableError
            );
            await assert.rejects(
                () =>
                    resolvePythonInterpreter(featureUri, {
                        workspaceFolder: folder,
                        explicitExecutable: 'python; echo injected'
                    }),
                InvalidExecutionExecutableError
            );

            // 3. Empty workspace with allowPathFallback=false returns undefined (no global auto-install or fallback)
            const emptyWs = path.join(tempRoot, 'empty-ws');
            fs.mkdirSync(emptyWs, { recursive: true });
            const emptyFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(emptyWs), name: 'empty-ws', index: 1 };
            const noInterp = await resolvePythonInterpreter(vscode.Uri.file(path.join(emptyWs, 'a.feature')), {
                workspaceFolder: emptyFolder,
                allowPathFallback: false
            });
            assert.strictEqual(noInterp, undefined);

            // 4. Behave precedence still prefers localExecutable over localVenv
            const fakeConfigService = {
                getConfiguration: () => ({
                    behave: {
                        localExecutable: venvPython,
                        additionalArguments: [],
                        execution: { executable: 'behave', arguments: [] }
                    }
                })
            } as unknown as ConfigurationService;
            const behaveDetails = await resolveBehaveExecutionDetails(featureUri, 4, fakeConfigService);
            assert.ok(behaveDetails);
            assert.strictEqual(behaveDetails!.source, 'localExecutable');
            assert.strictEqual(behaveDetails!.executable, venvPython);
            assert.deepStrictEqual(behaveDetails!.args.slice(0, 2), ['-m', 'behave']);
        } finally {
            (vscode.extensions as unknown as { getExtension: typeof vscode.extensions.getExtension }).getExtension = origGetExtension;
            (vscode.workspace as unknown as { getWorkspaceFolder: typeof vscode.workspace.getWorkspaceFolder }).getWorkspaceFolder = origGetFolder;
        }
    });

    test('launches real Python process with spaces/Unicode cwd, literal argv without shell injection, and cleans up temp files', async () => {
        const unicodeCwd = path.join(tempRoot, 'espacio café suite');
        fs.mkdirSync(unicodeCwd, { recursive: true });

        const tempFile = await createManagedTempFile('gherkin-orch-test', '.txt', 'temp-data');
        assert.strictEqual(fs.existsSync(tempFile.filePath), true, 'Managed temp file must exist prior to execution');

        const injectionPayload = 'safe; echo INJECTED & $(whoami) | cat';
        const stdoutLines: string[] = [];
        const stderrLines: string[] = [];
        const cts = new vscode.CancellationTokenSource();

        try {
            const res = await runManagedPythonProcess({
                executable: PYTHON_CMD,
                args: [
                    '-c',
                    'import os, sys, json; print(json.dumps({"cwd": os.getcwd(), "arg": sys.argv[1]})); sys.stderr.write("stderr-ok\\n")',
                    injectionPayload
                ],
                cwd: unicodeCwd,
                env: { PYTHONDONTWRITEBYTECODE: '1' },
                frameworkLabel: 'pytest-bdd',
                token: cts.token,
                tempResources: [tempFile],
                onStdoutLine: line => stdoutLines.push(line.trim()),
                onStderrLine: line => stderrLines.push(line.trim())
            });

            assert.strictEqual(res.spawned, true);
            assert.strictEqual(res.cancelled, false);
            assert.strictEqual(res.timedOut, false);
            assert.strictEqual(res.exitCode, 0);

            const parsed = JSON.parse(stdoutLines.join('')) as { cwd: string; arg: string };
            assert.strictEqual(fs.realpathSync(parsed.cwd), fs.realpathSync(unicodeCwd));
            assert.strictEqual(
                parsed.arg,
                injectionPayload,
                'Shell metacharacters in argv must be delivered verbatim without shell interpolation'
            );
            assert.deepStrictEqual(stderrLines, ['stderr-ok']);
            assert.strictEqual(
                fs.existsSync(tempFile.filePath),
                false,
                'Managed temp file must be removed automatically after process exit'
            );
        } finally {
            cts.dispose();
            await tempFile.cleanup();
        }
    });

    test('cancellation during startup spawns zero processes and mid-flight cancellation terminates child process, releases reservation, and cleans temp files', async () => {
        const wsDir = path.join(tempRoot, 'cancel-ws');
        fs.mkdirSync(wsDir, { recursive: true });
        const folder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(wsDir), name: 'cancel-ws', index: 0 };
        const featureUri = vscode.Uri.file(path.join(wsDir, 'slow.feature'));

        // 1. Cancellation during startup (before spawn): zero spawn calls, reservation released, temp file deleted
        const startupTemp = await createManagedTempFile('gherkin-startup-cancel', '.ndjson', '');
        const startupReservation = tryReserveExecution(featureUri, 5, 'testrun', folder);
        assert.ok(startupReservation);
        const startupCts = new vscode.CancellationTokenSource();
        startupCts.cancel();

        let spawnCalled = false;
        try {
            const startupRes = await runManagedPythonProcess({
                executable: PYTHON_CMD,
                args: ['-c', 'print("should-not-run")'],
                cwd: wsDir,
                frameworkLabel: 'pytest-bdd',
                token: startupCts.token,
                reservation: startupReservation!,
                ownsReservation: true,
                tempResources: [startupTemp],
                spawnFn: (() => {
                    spawnCalled = true;
                    throw new Error('spawnFn must not be called when already cancelled');
                }) as unknown as typeof import('child_process').spawn
            });
            assert.strictEqual(spawnCalled, false);
            assert.strictEqual(startupRes.spawned, false);
            assert.strictEqual(startupRes.cancelled, true);
            assert.strictEqual(startupRes.exitCode, null);
            assert.strictEqual(activeExecutions.size, 0, 'Startup-cancelled reservation must be released');
            assert.strictEqual(fs.existsSync(startupTemp.filePath), false, 'Temp file must be cleaned up on startup cancel');
        } finally {
            startupCts.dispose();
            await startupTemp.cleanup();
        }

        // 2. Mid-flight cancellation of a real slow Python process
        const liveTemp = await createManagedTempFile('gherkin-live-cancel', '.ndjson', '');
        const liveReservation = tryReserveExecution(featureUri, 10, 'testrun', folder);
        assert.ok(liveReservation);
        // Synchronous duplicate reservation while slow run is reserved must fail immediately
        assert.strictEqual(tryReserveExecution(featureUri, 10, 'testrun', folder), undefined);

        const liveCts = new vscode.CancellationTokenSource();
        const startedAt = Date.now();
        try {
            const liveRes = await runManagedPythonProcess({
                executable: PYTHON_CMD,
                args: ['-u', '-c', 'import time; print("READY", flush=True); time.sleep(30)'],
                cwd: wsDir,
                env: { PYTHONDONTWRITEBYTECODE: '1' },
                frameworkLabel: 'Behave',
                token: liveCts.token,
                reservation: liveReservation!,
                ownsReservation: true,
                tempResources: [liveTemp],
                onStdoutLine: line => {
                    if (line.includes('READY')) {
                        liveCts.cancel();
                    }
                }
            });
            const elapsedMs = Date.now() - startedAt;
            assert.strictEqual(liveRes.spawned, true);
            assert.strictEqual(liveRes.cancelled, true);
            assert.strictEqual(liveRes.exitCode, null);
            assert.ok(elapsedMs < 15_000, `Expected cancelled slow process to stop quickly, took ${elapsedMs}ms`);
            assert.strictEqual(activeExecutions.size, 0, 'Reservation must be released after cancellation');
            assert.strictEqual(fs.existsSync(liveTemp.filePath), false, 'Temp file must be deleted after cancellation');
        } finally {
            liveCts.dispose();
            await liveTemp.cleanup();
        }
    });

    test('concurrent Python runs across distinct targets stay isolated and real Behave fixture runs cleanly through shared orchestration', async () => {
        const wsA = path.join(tempRoot, 'root-a');
        const wsB = path.join(tempRoot, 'root-b');
        fs.mkdirSync(wsA, { recursive: true });
        fs.mkdirSync(wsB, { recursive: true });

        const folderA: vscode.WorkspaceFolder = { uri: vscode.Uri.file(wsA), name: 'root-a', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(wsB), name: 'root-b', index: 1 };
        const featA = vscode.Uri.file(path.join(wsA, 'features', 'same.feature'));
        const featB = vscode.Uri.file(path.join(wsB, 'features', 'same.feature'));

        const resA = tryReserveExecution(featA, 3, 'testrun', folderA);
        const resB = tryReserveExecution(featB, 3, 'testrun', folderB);
        assert.ok(resA && resB, 'Identical relative targets in separate workspace roots must run concurrently');

        const ctsA = new vscode.CancellationTokenSource();
        const ctsB = new vscode.CancellationTokenSource();
        const outA: string[] = [];
        const outB: string[] = [];

        try {
            const [runA, runB] = await Promise.all([
                runManagedPythonProcess({
                    executable: PYTHON_CMD,
                    args: ['-c', 'import time; time.sleep(0.05); print("FROM_A")'],
                    cwd: wsA,
                    env: { PYTHONDONTWRITEBYTECODE: '1' },
                    token: ctsA.token,
                    reservation: resA!,
                    ownsReservation: true,
                    onStdoutLine: line => outA.push(line.trim())
                }),
                runManagedPythonProcess({
                    executable: PYTHON_CMD,
                    args: ['-c', 'import time; time.sleep(0.05); print("FROM_B")'],
                    cwd: wsB,
                    env: { PYTHONDONTWRITEBYTECODE: '1' },
                    token: ctsB.token,
                    reservation: resB!,
                    ownsReservation: true,
                    onStdoutLine: line => outB.push(line.trim())
                })
            ]);

            assert.strictEqual(runA.exitCode, 0);
            assert.strictEqual(runB.exitCode, 0);
            assert.deepStrictEqual(outA, ['FROM_A']);
            assert.deepStrictEqual(outB, ['FROM_B']);
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            ctsA.dispose();
            ctsB.dispose();
        }

        // Verify Behave parity end-to-end through the refactored runBehaveForTestRun -> runManagedPythonProcess
        const behaveCopyDir = path.join(tempRoot, 'behave_fixture_copy');
        fs.cpSync(BEHAVE_FIXTURE_DIR, behaveCopyDir, { recursive: true });
        const behaveFolder: vscode.WorkspaceFolder = {
            uri: vscode.Uri.file(behaveCopyDir),
            name: 'behave_project',
            index: 0
        };
        const behaveFeature = vscode.Uri.file(path.join(behaveCopyDir, 'features', 'core_parity.feature'));
        const origGetFolder = vscode.workspace.getWorkspaceFolder;
        const configService = new ConfigurationService(createNoopDiagnostics(), { async load() { return null; } });
        const origGetConfig = configService.getConfiguration.bind(configService);
        const ctsBehave = new vscode.CancellationTokenSource();
        const receivedEvents: Array<{ event: string }> = [];
        let combinedOutput = '';

        try {
            (vscode.workspace as unknown as { getWorkspaceFolder: typeof vscode.workspace.getWorkspaceFolder }).getWorkspaceFolder = () => behaveFolder;
            configService.getConfiguration = (uri?: vscode.Uri) => {
                const base = origGetConfig(uri);
                return {
                    ...base,
                    behave: {
                        ...base.behave,
                        localExecutable: '',
                        execution: { executable: PYTHON_CMD, arguments: ['-m', 'behave'] },
                        additionalArguments: []
                    }
                };
            };

            const behaveInstalled =
                cp.spawnSync(PYTHON_CMD, ['-m', 'behave', '--version'], {
                    shell: false,
                    encoding: 'utf8',
                    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
                }).status === 0;

            const exitCode = await runBehaveForTestRun(
                behaveFeature,
                undefined,
                configService,
                text => { combinedOutput += text; },
                ctsBehave.token,
                ev => {
                    if (ev && typeof ev.event === 'string') {
                        receivedEvents.push(ev);
                    }
                },
                undefined,
                undefined,
                ['--tags=@passing']
            );

            if (behaveInstalled) {
                assert.strictEqual(
                    exitCode,
                    0,
                    `Expected real Behave fixture run to succeed via shared orchestration. Output:\n${combinedOutput}`
                );
                assert.ok(
                    receivedEvents.some(e => e.event === 'scenario_result'),
                    'Refactored runBehaveForTestRun must continue streaming structured Behave events'
                );
            } else {
                assert.notStrictEqual(exitCode, 0, 'Missing behave runtime must exit non-zero');
                const diag = classifyRunnerOutputFailure(combinedOutput, exitCode, PYTHON_CMD);
                assert.strictEqual(diag?.kind, 'missing_behave', `Expected missing_behave diagnostic, got:\n${combinedOutput}`);
            }
            assert.strictEqual(activeExecutions.size, 0, 'Behave reservation must be cleanly released');
        } finally {
            ctsBehave.dispose();
            (vscode.workspace as unknown as { getWorkspaceFolder: typeof vscode.workspace.getWorkspaceFolder }).getWorkspaceFolder = origGetFolder;
        }
    });
});
