import * as assert from 'assert';
import * as cp from 'child_process';
import { EventEmitter } from 'events';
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
    createBoundedNdjsonChannelReader
} from '../../executionInspector/pytestBddAdapter';
import { PytestBddEventNormalizer } from '../../executionInspector/pytestBddReporter';
import {
    activeExecutions,
    classifyRunnerOutputFailure,
    clearAllExecutionReservations,
    clearSessionExecutionArgs,
    createIncrementalJsonLineChannelReader,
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

    test('runManagedPythonProcess decodes split 2/3/4-byte UTF-8 and CRLF incrementally with decoupled stdout/stderr and clean cancellation', async () => {
        const sampleLine = 'Eñe €50 東京 🚀\r\n';
        const controlBytes = Buffer.from(sampleLine, 'utf8');

        // Identify exact byte offsets inside ñ (2B), € (3B), 東 (3B), 🚀 (4B), and before/inside CRLF
        const interestingSplits: number[] = [];
        for (let i = 1; i < controlBytes.length; i++) {
            interestingSplits.push(i);
        }

        const makeChunkedSpawn = (
            stdoutChunks: readonly Buffer[],
            stderrChunks: readonly Buffer[],
            exitCode: number = 0
        ): typeof cp.spawn =>
            (() => {
                const child = new EventEmitter() as cp.ChildProcess;
                const stdout = new EventEmitter() as NodeJS.ReadableStream;
                const stderr = new EventEmitter() as NodeJS.ReadableStream;
                (child as unknown as { stdout: NodeJS.ReadableStream }).stdout = stdout;
                (child as unknown as { stderr: NodeJS.ReadableStream }).stderr = stderr;
                (child as unknown as { pid: number }).pid = 777001;
                (child as unknown as { killed: boolean }).killed = false;
                child.kill = () => {
                    (child as unknown as { killed: boolean }).killed = true;
                    return true;
                };
                setImmediate(() => {
                    const maxLen = Math.max(stdoutChunks.length, stderrChunks.length);
                    for (let idx = 0; idx < maxLen; idx++) {
                        if (idx < stdoutChunks.length) {
                            stdout.emit('data', stdoutChunks[idx]);
                        }
                        if (idx < stderrChunks.length) {
                            stderr.emit('data', stderrChunks[idx]);
                        }
                    }
                    child.emit('close', exitCode, null);
                });
                return child;
            }) as unknown as typeof cp.spawn;

        // 1. Every single byte split point across ñ, €, 東, 🚀, and CRLF must reconstruct exact original UTF-8 bytes
        for (const splitAt of interestingSplits) {
            const c1 = controlBytes.subarray(0, splitAt);
            const c2 = controlBytes.subarray(splitAt);
            const stdoutLines: string[] = [];
            const stderrLines: string[] = [];
            const cts = new vscode.CancellationTokenSource();
            try {
                const res = await runManagedPythonProcess({
                    executable: process.execPath,
                    args: ['-e', '0'],
                    cwd: tempRoot,
                    frameworkLabel: 'UTF-8 Split Test',
                    source: 'explicitInterpreter',
                    token: cts.token,
                    onStdoutLine: line => stdoutLines.push(line),
                    onStderrLine: line => stderrLines.push(line),
                    spawnFn: makeChunkedSpawn([c1, c2], [c1, c2], 0)
                });
                assert.strictEqual(res.exitCode, 0);
                const reconstructedOut = stdoutLines.join('');
                const reconstructedErr = stderrLines.join('');
                assert.deepStrictEqual(
                    Buffer.from(reconstructedOut, 'utf8'),
                    controlBytes,
                    `stdout split at byte ${splitAt} corrupted UTF-8: ${JSON.stringify(reconstructedOut)}`
                );
                assert.deepStrictEqual(
                    Buffer.from(reconstructedErr, 'utf8'),
                    controlBytes,
                    `stderr split at byte ${splitAt} corrupted UTF-8: ${JSON.stringify(reconstructedErr)}`
                );
            } finally {
                cts.dispose();
            }
        }

        // 2. Decoupled interleaved multibyte splits between stdout (ñ + €) and stderr (東 + 🚀)
        {
            const outControl = Buffer.from('stdout: Eñe €99\r\n', 'utf8');
            const errControl = Buffer.from('stderr: 東京 🚀!\r\n', 'utf8');
            // Split both streams into 1-byte chunks to interleave every single continuation byte
            const outByteChunks = Array.from(outControl, b => Buffer.from([b]));
            const errByteChunks = Array.from(errControl, b => Buffer.from([b]));
            const outLines: string[] = [];
            const errLines: string[] = [];
            const cts = new vscode.CancellationTokenSource();
            try {
                await runManagedPythonProcess({
                    executable: process.execPath,
                    args: ['-e', '0'],
                    cwd: tempRoot,
                    frameworkLabel: 'UTF-8 Interleave Test',
                    source: 'explicitInterpreter',
                    token: cts.token,
                    onStdoutLine: line => outLines.push(line),
                    onStderrLine: line => errLines.push(line),
                    spawnFn: makeChunkedSpawn(outByteChunks, errByteChunks, 0)
                });
                assert.deepStrictEqual(Buffer.from(outLines.join(''), 'utf8'), outControl);
                assert.deepStrictEqual(Buffer.from(errLines.join(''), 'utf8'), errControl);
            } finally {
                cts.dispose();
            }
        }

        // 3. Genuinely incomplete UTF-8 sequence at EOF flushes cleanly as partial trailing data
        {
            const truncatedBytes = Buffer.concat([Buffer.from('partial-E', 'utf8'), Buffer.from([0xC3])]);
            const trailingObserved: Array<{ line: string; isTrailing: boolean }> = [];
            const cts = new vscode.CancellationTokenSource();
            try {
                await runManagedPythonProcess({
                    executable: process.execPath,
                    args: ['-e', '0'],
                    cwd: tempRoot,
                    frameworkLabel: 'UTF-8 Truncated EOF Test',
                    source: 'explicitInterpreter',
                    token: cts.token,
                    onStdoutLine: (line, isTrailing) => trailingObserved.push({ line, isTrailing }),
                    spawnFn: makeChunkedSpawn([truncatedBytes], [], 0)
                });
                assert.strictEqual(trailingObserved.length, 1);
                assert.strictEqual(trailingObserved[0].isTrailing, true);
                assert.ok(
                    trailingObserved[0].line.startsWith('partial-E') && trailingObserved[0].line.includes('\uFFFD'),
                    `Incomplete trailing UTF-8 byte at EOF must flush as partial replacement char, got: ${JSON.stringify(trailingObserved[0].line)}`
                );
            } finally {
                cts.dispose();
            }
        }

        // 4. Cancellation mid-4-byte emoji leaves ZERO residual decoder state for the next execution
        {
            const cts1 = new vscode.CancellationTokenSource();
            const cancelSpawn = (() => {
                const child = new EventEmitter() as cp.ChildProcess;
                const stdout = new EventEmitter() as NodeJS.ReadableStream;
                const stderr = new EventEmitter() as NodeJS.ReadableStream;
                (child as unknown as { stdout: NodeJS.ReadableStream }).stdout = stdout;
                (child as unknown as { stderr: NodeJS.ReadableStream }).stderr = stderr;
                (child as unknown as { pid: number }).pid = 777002;
                (child as unknown as { killed: boolean }).killed = false;
                child.kill = () => {
                    (child as unknown as { killed: boolean }).killed = true;
                    setImmediate(() => child.emit('close', null, 'SIGTERM'));
                    return true;
                };
                setImmediate(() => {
                    // Emit first 2 bytes of 🚀 (F0 9F) then cancel
                    stdout.emit('data', Buffer.from([0xF0, 0x9F]));
                    stderr.emit('data', Buffer.from([0xE2, 0x82]));
                    cts1.cancel();
                });
                return child;
            }) as unknown as typeof cp.spawn;

            try {
                const r1 = await runManagedPythonProcess({
                    executable: process.execPath,
                    args: ['-e', '0'],
                    cwd: tempRoot,
                    frameworkLabel: 'UTF-8 Cancel Run 1',
                    source: 'explicitInterpreter',
                    token: cts1.token,
                    onStdoutLine: () => {},
                    onStderrLine: () => {},
                    spawnFn: cancelSpawn
                });
                assert.strictEqual(r1.cancelled, true);
            } finally {
                cts1.dispose();
            }

            const cts2 = new vscode.CancellationTokenSource();
            const nextLines: string[] = [];
            try {
                const r2 = await runManagedPythonProcess({
                    executable: process.execPath,
                    args: ['-e', '0'],
                    cwd: tempRoot,
                    frameworkLabel: 'UTF-8 Run 2 After Cancel',
                    source: 'explicitInterpreter',
                    token: cts2.token,
                    onStdoutLine: line => nextLines.push(line),
                    spawnFn: makeChunkedSpawn([controlBytes], [], 0)
                });
                assert.strictEqual(r2.exitCode, 0);
                assert.deepStrictEqual(
                    Buffer.from(nextLines.join(''), 'utf8'),
                    controlBytes,
                    'Run following cancelled mid-UTF-8 run must have zero residual bytes'
                );
            } finally {
                cts2.dispose();
            }
        }
    });

    test('pytest-bdd NDJSON channel reader reconstructs split 2/3/4-byte UTF-8 and CRLF identically to control and flags truncated EOF', async () => {
        const label = 'Eñe €50 東京 🚀';
        const nodeid = `tests/test_utf8.py::test_unicode[${label}]`;
        const featurePath = path.join(tempRoot, 'Eñe_€_東京_🚀.feature');
        const makeSessionBytes = () =>
            Buffer.from(
                [
                    JSON.stringify({ schemaVersion: 1, seq: 1, ts: 1000, event: 'session_start', data: {} }),
                    JSON.stringify({
                        schemaVersion: 1,
                        seq: 2,
                        ts: 1001,
                        event: 'bdd_scenario_start',
                        data: { nodeid, featurePath, featureName: label, scenarioName: `Scenario ${label}`, scenarioLine: 2, tags: [`@${label}`] }
                    }),
                    JSON.stringify({
                        schemaVersion: 1,
                        seq: 3,
                        ts: 1002,
                        event: 'bdd_step_start',
                        data: { nodeid, stepIndex: 0, keyword: 'Given', stepText: `step ${label}`, stepLine: 3 }
                    }),
                    JSON.stringify({
                        schemaVersion: 1,
                        seq: 4,
                        ts: 1003,
                        event: 'bdd_step_end',
                        data: { nodeid, stepIndex: 0, keyword: 'Given', stepText: `step ${label}`, stepLine: 3, status: 'passed', durationSec: 0.001 }
                    }),
                    JSON.stringify({ schemaVersion: 1, seq: 5, ts: 1004, event: 'phase_report', data: { nodeid, when: 'setup', outcome: 'passed', durationSec: 0.001, isBdd: true } }),
                    JSON.stringify({ schemaVersion: 1, seq: 6, ts: 1005, event: 'phase_report', data: { nodeid, when: 'call', outcome: 'passed', durationSec: 0.001, isBdd: true } }),
                    JSON.stringify({ schemaVersion: 1, seq: 7, ts: 1006, event: 'phase_report', data: { nodeid, when: 'teardown', outcome: 'passed', durationSec: 0.001, isBdd: true } }),
                    JSON.stringify({ schemaVersion: 1, seq: 8, ts: 1007, event: 'session_finish', data: { exitStatus: 0, bddItemCount: 1 } })
                ].join('\r\n') + '\r\n',
                'utf8'
            );

        const fullBytes = makeSessionBytes();
        const labelBytes = Buffer.from(label, 'utf8');
        const firstLabelPos = fullBytes.indexOf(labelBytes);
        assert.ok(firstLabelPos > 0);
        const firstCrlfPos = fullBytes.indexOf(Buffer.from('\r\n', 'utf8'), firstLabelPos);
        assert.ok(firstCrlfPos > firstLabelPos);

        // Force drain splits at every interior byte of ñ, €, 東, 🚀 AND before/inside CRLF
        const splitOffsets: number[] = [];
        for (let b = firstLabelPos + 1; b < firstLabelPos + labelBytes.length; b++) {
            splitOffsets.push(b);
        }
        splitOffsets.push(firstCrlfPos, firstCrlfPos + 1);

        const expectedLabelBytes = Buffer.from(`Scenario ${label}`, 'utf8');
        const expectedStepBytes = Buffer.from(`step ${label}`, 'utf8');

        for (const splitAt of splitOffsets) {
            const evPath = path.join(tempRoot, `pytest-utf8-split-${splitAt}.ndjson`);
            const norm = new PytestBddEventNormalizer({ runId: `utf8-${splitAt}`, expectedCaseCount: 1 });
            let seenScenarioName = '';
            let seenStepText = '';
            const reader = createBoundedNdjsonChannelReader({
                filePath: evPath,
                normalizer: norm,
                forwardEvents: evs => {
                    for (const ev of evs) {
                        if (ev.type === 'scenario_started' && ev.scenarioName) {
                            seenScenarioName = ev.scenarioName;
                        }
                        if (ev.type === 'step_finished' && ev.text) {
                            seenStepText = ev.text;
                        }
                    }
                },
                overflowLabel: `utf8-${splitAt}`
            });

            // Write first half (mid-character!), drain while write is in progress, then append remainder
            fs.writeFileSync(evPath, fullBytes.subarray(0, splitAt));
            await reader.drain(false);
            fs.appendFileSync(evPath, fullBytes.subarray(splitAt));
            await reader.drain(true);

            const { summary } = norm.finalizeSession({ exitCode: 0 });
            assert.strictEqual(summary.malformedEventCount, 0, `split ${splitAt} must produce zero malformed events`);
            assert.strictEqual(summary.sessionFinishedSeen, true);
            assert.strictEqual(summary.runOutcome.runStatus, 'passed');
            assert.ok(summary.caseOutcomesByNodeId[nodeid], `split ${splitAt} must preserve exact UTF-8 nodeid`);
            assert.deepStrictEqual(Buffer.from(seenScenarioName, 'utf8'), expectedLabelBytes);
            assert.deepStrictEqual(Buffer.from(seenStepText, 'utf8'), expectedStepBytes);
            norm.dispose();
        }

        // Genuinely truncated file ending mid-UTF-8 byte -> flagged as truncated_trailing_line & missingEvents (never passed)
        {
            const truncPath = path.join(tempRoot, 'pytest-utf8-truncated.ndjson');
            const cutPoint = firstLabelPos + 2; // right after 0xC3 of ñ
            fs.writeFileSync(truncPath, fullBytes.subarray(0, cutPoint));
            const norm = new PytestBddEventNormalizer({ runId: 'utf8-trunc', expectedCaseCount: 1 });
            const reader = createBoundedNdjsonChannelReader({
                filePath: truncPath,
                normalizer: norm,
                forwardEvents: () => {},
                overflowLabel: 'utf8-trunc'
            });
            await reader.drain(false);
            await reader.drain(true);
            const { summary } = norm.finalizeSession({ exitCode: 0 });
            assert.ok(summary.streamDiagnostics.some(d => d.code === 'truncated_trailing_line'));
            assert.strictEqual(summary.runOutcome.missingEvents, true);
            assert.strictEqual(summary.runOutcome.runStatus, 'errored');
            norm.dispose();
        }
    });

    test('Behave debug NDJSON channel reader decodes split 2/3/4-byte UTF-8 and CRLF incrementally and treats incomplete EOF as partial', async () => {
        const label = 'Eñe €50 東京 🚀';
        const controlEvent = {
            event: 'scenario_result',
            name: `Escenario ${label}`,
            featurePath: `/workspace/features/${label}.feature`,
            status: 'passed',
            stepText: `Given pago ${label}`
        };
        const fullLineBytes = Buffer.from(JSON.stringify(controlEvent) + '\r\n', 'utf8');
        const labelBytes = Buffer.from(label, 'utf8');
        const firstLabelPos = fullLineBytes.indexOf(labelBytes);
        assert.ok(firstLabelPos > 0);
        const crlfPos = fullLineBytes.indexOf(Buffer.from('\r\n', 'utf8'));
        assert.ok(crlfPos > firstLabelPos);

        const splitOffsets: number[] = [];
        for (let b = firstLabelPos + 1; b < firstLabelPos + labelBytes.length; b++) {
            splitOffsets.push(b);
        }
        splitOffsets.push(crlfPos, crlfPos + 1);

        // 1. Every interior byte split of ñ, €, 東, 🚀 and CRLF must reconstruct exact original UTF-8 bytes
        for (const splitAt of splitOffsets) {
            const evPath = path.join(tempRoot, `behave-dbg-utf8-${splitAt}.ndjson`);
            const parsedEvents: Array<Record<string, unknown>> = [];
            const partialLines: string[] = [];
            const reader = createIncrementalJsonLineChannelReader({
                filePath: evPath,
                onEvent: ev => parsedEvents.push(ev),
                onPartialTrailingLine: raw => partialLines.push(raw)
            });

            fs.writeFileSync(evPath, fullLineBytes.subarray(0, splitAt));
            await reader.drain(false);
            assert.strictEqual(reader.getByteOffset(), splitAt, 'Offset must be tracked in exact bytes');
            fs.appendFileSync(evPath, fullLineBytes.subarray(splitAt));
            await reader.drain(true);

            assert.strictEqual(partialLines.length, 0, `split ${splitAt} must not leave partial trailing lines`);
            assert.strictEqual(parsedEvents.length, 1);
            assert.deepStrictEqual(
                Buffer.from(String(parsedEvents[0].name), 'utf8'),
                Buffer.from(controlEvent.name, 'utf8'),
                `Behave debug split at byte ${splitAt} corrupted name`
            );
            assert.deepStrictEqual(
                Buffer.from(String(parsedEvents[0].featurePath), 'utf8'),
                Buffer.from(controlEvent.featurePath, 'utf8')
            );
            assert.deepStrictEqual(
                Buffer.from(String(parsedEvents[0].stepText), 'utf8'),
                Buffer.from(controlEvent.stepText, 'utf8')
            );
        }

        // 2. Valid first event + genuinely incomplete trailing UTF-8 sequence at EOF
        {
            const evPath = path.join(tempRoot, 'behave-dbg-truncated-eof.ndjson');
            const partialTail = Buffer.concat([
                Buffer.from('{"event":"step","text":"E', 'utf8'),
                Buffer.from([0xC3]) // incomplete first byte of ñ at EOF
            ]);
            fs.writeFileSync(evPath, Buffer.concat([fullLineBytes, partialTail]));
            const parsedEvents: Array<Record<string, unknown>> = [];
            const partialLines: string[] = [];
            const reader = createIncrementalJsonLineChannelReader({
                filePath: evPath,
                onEvent: ev => parsedEvents.push(ev),
                onPartialTrailingLine: raw => partialLines.push(raw)
            });
            await reader.drain(false);
            await reader.drain(true);
            assert.strictEqual(parsedEvents.length, 1, 'First complete event must survive trailing partial UTF-8');
            assert.deepStrictEqual(Buffer.from(String(parsedEvents[0].name), 'utf8'), Buffer.from(controlEvent.name, 'utf8'));
            assert.strictEqual(partialLines.length, 1, 'Incomplete UTF-8 tail at EOF must be reported as partial');
            assert.ok(partialLines[0].includes('\uFFFD'));
        }

        // 3. Cancelled/aborted partial read leaves zero state for the subsequent execution
        {
            const path1 = path.join(tempRoot, 'behave-dbg-cancel-1.ndjson');
            const path2 = path.join(tempRoot, 'behave-dbg-cancel-2.ndjson');
            fs.writeFileSync(path1, Buffer.from([0xF0, 0x9F])); // partial 🚀
            const reader1 = createIncrementalJsonLineChannelReader({
                filePath: path1,
                onEvent: () => {}
            });
            await reader1.drain(false);
            await reader1.waitForPending();

            fs.writeFileSync(path2, fullLineBytes);
            const events2: Array<Record<string, unknown>> = [];
            const reader2 = createIncrementalJsonLineChannelReader({
                filePath: path2,
                onEvent: ev => events2.push(ev)
            });
            await reader2.drain(true);
            assert.strictEqual(events2.length, 1);
            assert.deepStrictEqual(Buffer.from(String(events2[0].name), 'utf8'), Buffer.from(controlEvent.name, 'utf8'));
        }
    });
});
