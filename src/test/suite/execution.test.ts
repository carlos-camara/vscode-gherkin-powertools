import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    runBehave,
    runBehaveWithPrompt,
    parseArgsStringToVector,
    formatArgsVectorForPrompt,
    debugBehave,
    promptExecutionArgs,
    clearMemoryArgs,
    setSessionExecutionArgs,
    getSessionExecutionArgs,
    clearSessionExecutionArgs,
    clearWorkspaceSessionArgs,
    getActiveSessionArgsCount,
    containsSensitiveExecutionArg,
    registerExecutionListeners,
    clearAllExecutionReservations,
    resolveBehaveExecutionDetails,
    runBehaveForTestRun,
    activeExecutions,
    tryReserveExecution,
    hasOverlappingExecution,
    terminateOwnedProcessTree,
    disposeAllActiveExecutions,
    classifySpawnError,
    classifyRunnerOutputFailure,
    ProcessFailureDiagnostic,
    InvalidExecutionExecutableError
} from '../../execution';
import { ConfigurationService } from '../../configuration';
import { resolveEditorScenarioLine } from '../../activation/commands';

suite('Execution Test Suite', () => {
    let tempRoot: string;
    let fakePythonPath: string;
    let fakeBehavePath: string;
    let originalShowInputBox: any;
    let originalExecuteTask: any;
    let executeTaskCalledWith: vscode.Task | undefined;
    let originalGetExtension: any;
    let originalStartDebugging: any;
    let originalAsRelativePath: any;
    let originalWorkspaceFolder: any;
    let getExtensionMock: (name: string) => any;
    let startDebuggingCalledWith: any;

    const mockConfigService = {
        getConfiguration: () => ({
            behave: {
                execution: {
                    executable: 'behave',
                    arguments: []
                },
                additionalArguments: ['--no-capture']
            }
        })
    } as unknown as ConfigurationService;

    setup(() => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-exec-test-'));
        const binDir = path.join(tempRoot, 'custom_env');
        fs.mkdirSync(binDir, { recursive: true });
        fakePythonPath = path.join(binDir, process.platform === 'win32' ? 'python.exe' : 'python');
        fakeBehavePath = path.join(binDir, process.platform === 'win32' ? 'behave.exe' : 'behave');
        fs.writeFileSync(fakePythonPath, '');
        fs.writeFileSync(fakeBehavePath, '');

        executeTaskCalledWith = undefined;

        originalShowInputBox = vscode.window.showInputBox;
        
        originalExecuteTask = vscode.tasks.executeTask;
        (vscode.tasks as any).executeTask = async (task: vscode.Task) => {
            executeTaskCalledWith = task;
            return { task } as vscode.TaskExecution;
        };

        originalGetExtension = vscode.extensions.getExtension;
        originalStartDebugging = vscode.debug.startDebugging;
        originalWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        originalAsRelativePath = vscode.workspace.asRelativePath;
        
        getExtensionMock = (name: string) => {
            if (name === 'ms-python.python') { 
                return { 
                    id: name, 
                    isActive: true, 
                    exports: {
                        settings: {
                            getExecutionDetails: () => ({ execCommand: [fakePythonPath] })
                        }
                    }
                }; 
            }
            return undefined;
        };
        (vscode.extensions as any).getExtension = (name: string) => getExtensionMock(name);
        
        startDebuggingCalledWith = undefined;
        (vscode.debug as any).startDebugging = async (folder: any, config: any) => {
            startDebuggingCalledWith = { folder, config };
            // Return false so that the promise in debugBehave resolves immediately 
            // instead of waiting for debug termination events that never fire in tests.
            return false;
        };
        (vscode.workspace as any).getWorkspaceFolder = () => ({ uri: vscode.Uri.file(tempRoot), name: 'workspace', index: 0 });
        (vscode.workspace as any).asRelativePath = () => 'features/test.feature';
        
        clearAllExecutionReservations();
    });

    teardown(() => {
        (vscode.window as any).showInputBox = originalShowInputBox;
        (vscode.tasks as any).executeTask = originalExecuteTask;
        (vscode.extensions as any).getExtension = originalGetExtension;
        (vscode.debug as any).startDebugging = originalStartDebugging;
        (vscode.workspace as any).getWorkspaceFolder = originalWorkspaceFolder;
        (vscode.workspace as any).asRelativePath = originalAsRelativePath;
        clearMemoryArgs();
        clearAllExecutionReservations();
        try {
            fs.rmSync(tempRoot, { recursive: true, force: true });
        } catch {
            // ignore
        }
    });

    test('resolveBehaveExecutionDetails uses Python extension active interpreter', async () => {
        const uri = vscode.Uri.file(path.join(tempRoot, 'features', 'test.feature'));
        const details = await resolveBehaveExecutionDetails(uri, undefined, mockConfigService);
        assert.ok(details);
        assert.strictEqual(details.executable, fakePythonPath);
        assert.strictEqual(details.source, 'pythonExtension');
        assert.deepStrictEqual(details.args, ['-m', 'behave', '--no-capture', './features/test.feature']);
    });


    test('resolveBehaveExecutionDetails uses structured execution object', async () => {
        const structuredConfigService = {
            getConfiguration: () => ({
                behave: {
                    execution: {
                        executable: 'uv',
                        arguments: ['run', 'behave']
                    },
                    additionalArguments: ['--no-capture']
                }
            })
        } as unknown as ConfigurationService;
        
        const uri = vscode.Uri.file('/workspace/features/test.feature');
        const details = await resolveBehaveExecutionDetails(uri, 42, structuredConfigService);
        assert.ok(details);
        assert.strictEqual(details.executable, 'uv');
        assert.deepStrictEqual(details.args, ['run', 'behave', '--no-capture', './features/test.feature:42']);
    });

    test('resolveBehaveExecutionDetails overrides executable if localExecutable is present (behave binary and python interpreter)', async () => {
        const localBehaveConfigService = {
            getConfiguration: () => ({
                behave: {
                    execution: {
                        executable: 'behave',
                        arguments: []
                    },
                    localExecutable: fakeBehavePath,
                    additionalArguments: ['--no-capture']
                }
            })
        } as unknown as ConfigurationService;

        const uri = vscode.Uri.file(path.join(tempRoot, 'features', 'test.feature'));
        const behaveDetails = await resolveBehaveExecutionDetails(uri, 42, localBehaveConfigService);
        assert.ok(behaveDetails);
        assert.strictEqual(behaveDetails.executable, fakeBehavePath);
        assert.strictEqual(behaveDetails.source, 'localExecutable');
        // Direct behave binary must NOT inherit spurious "-m behave" args
        assert.deepStrictEqual(behaveDetails.args, ['--no-capture', './features/test.feature:42']);

        const localPythonConfigService = {
            getConfiguration: () => ({
                behave: {
                    execution: {
                        executable: 'behave',
                        arguments: []
                    },
                    localExecutable: fakePythonPath,
                    additionalArguments: ['--no-capture']
                }
            })
        } as unknown as ConfigurationService;

        const pythonDetails = await resolveBehaveExecutionDetails(uri, 42, localPythonConfigService);
        assert.ok(pythonDetails);
        assert.strictEqual(pythonDetails.executable, fakePythonPath);
        assert.strictEqual(pythonDetails.source, 'localExecutable');
        assert.deepStrictEqual(pythonDetails.args, ['-m', 'behave', '--no-capture', './features/test.feature:42']);
    });

    test('resolveBehaveExecutionDetails handles shell injection characters securely as distinct arguments', async () => {
        const maliciousConfigService = {
            getConfiguration: () => ({
                behave: {
                    execution: {
                        executable: 'python',
                        arguments: ['-m', 'behave']
                    },
                    additionalArguments: ['--tags=@dev; rm -rf /']
                }
            })
        } as unknown as ConfigurationService;
        
        const uri = vscode.Uri.file('/workspace/features/test "$(echo inject)".feature');
        (vscode.workspace as any).asRelativePath = () => 'features/test "$(echo inject)".feature';
        
        const details = await resolveBehaveExecutionDetails(uri, undefined, maliciousConfigService);
        assert.ok(details);
        // The injection strings must remain intact as distinct arguments, not split or evaluated
        assert.deepStrictEqual(details.args, ['-m', 'behave', '--tags=@dev; rm -rf /', './features/test "$(echo inject)".feature']);
    });

    test('resolveBehaveExecutionDetails correctly appends Example row line number to arguments', async () => {
        const uri = vscode.Uri.file('/workspace/features/test.feature');
        // Example row line is just a line number to Behave
        const details = await resolveBehaveExecutionDetails(uri, 55, mockConfigService);
        assert.ok(details);
        assert.deepStrictEqual(details.args, ['-m', 'behave', '--no-capture', './features/test.feature:55']);
    });

    test('runBehave creates ProcessExecution task', async () => {
        const uri = vscode.Uri.file('/workspace/features/test.feature');
        await runBehave(uri, undefined, mockConfigService);
        
        assert.ok(executeTaskCalledWith, 'Task should be executed');
        assert.strictEqual(executeTaskCalledWith.name, 'Behave Feature');
        
        const execution = executeTaskCalledWith.execution as vscode.ProcessExecution;
        assert.strictEqual(execution.process, fakePythonPath);
        assert.deepStrictEqual(execution.args, ['-m', 'behave', '--no-capture', './features/test.feature']);
    });

    test('runBehave prevents duplicate executions', async () => {
        const uri = vscode.Uri.file('/workspace/features/test.feature');
        await runBehave(uri, undefined, mockConfigService);
        
        let warningShown = false;
        (vscode.window as any).showWarningMessage = async () => { warningShown = true; };
        
        executeTaskCalledWith = undefined;
        await runBehave(uri, undefined, mockConfigService); // Should block
        
        assert.strictEqual(executeTaskCalledWith, undefined, 'Second execution should be blocked');
        assert.strictEqual(warningShown, true);
    });

    test('runBehaveWithPrompt does nothing if user cancels prompt', async () => {
        (vscode.window as any).showInputBox = async () => undefined;
        
        const uri = vscode.Uri.file('/workspace/features/test.feature');
        await runBehaveWithPrompt(uri, undefined, mockConfigService);
        
        const details = await resolveBehaveExecutionDetails(uri, undefined, mockConfigService);
        assert.ok(details?.args.includes('--no-capture'));
    });

    test('runBehaveWithPrompt saves modified args in memory', async () => {
        const uri = vscode.Uri.file('/workspace/features/test.feature');
        
        (vscode.window as any).showInformationMessage = async () => 'Just for this session';
        (vscode.window as any).showInputBox = async (options: any) => {
            return options.value.replace('--no-capture', '--no-capture --tags=@wip');
        };
        
        await runBehaveWithPrompt(uri, undefined, mockConfigService);

        const details = await resolveBehaveExecutionDetails(uri, undefined, mockConfigService);
        assert.ok(details?.args.includes('--tags=@wip'));
    });

    test('clearMemoryArgs correctly resets additional arguments', async () => {
        const uri = vscode.Uri.file('/workspace/features/test.feature');
        
        (vscode.window as any).showInputBox = async (options: any) => {
            return options.value.replace('--no-capture', '--tags=@fast');
        };
        (vscode.window as any).showInformationMessage = async () => 'Just for this session';
        
        await runBehaveWithPrompt(uri, undefined, mockConfigService);
        
        let details = await resolveBehaveExecutionDetails(uri, undefined, mockConfigService);
        assert.ok(details?.args.includes('--tags=@fast'));
        
        clearMemoryArgs();
        
        details = await resolveBehaveExecutionDetails(uri, undefined, mockConfigService);
        assert.ok(details?.args.includes('--no-capture'));
    });

    test('parseArgsStringToVector correctly splits arguments and unquotes strings', () => {
        const args = parseArgsStringToVector('--no-capture --tags "@wip or @dev" -D env="test env"');
        assert.deepStrictEqual(args, ['--no-capture', '--tags', '@wip or @dev', '-D', 'env=test env']);

        // Round-trip escaping of backslashes, quotes, and Windows paths with spaces
        const complex = ['--tags=@wip', '-D', 'dir=C:\\My Folder\\', '-D', 'msg=say "hi"'];
        const formatted = formatArgsVectorForPrompt(complex);
        assert.strictEqual(formatted, '--tags=@wip -D "dir=C:\\\\My Folder\\\\" -D "msg=say \\"hi\\""');
        assert.deepStrictEqual(parseArgsStringToVector(formatted), complex);
    });

    test('debugBehave creates valid debug configuration bypassing shell injection', async () => {
        const uri = vscode.Uri.file('/workspace/features/test.feature');
        // Simulate a malicious path from workspace name
        (vscode.workspace as any).asRelativePath = () => 'features/malicious $(rm -rf /) path.feature';
        
        await debugBehave(uri, 42, mockConfigService);
        
        assert.ok(startDebuggingCalledWith, 'startDebugging should have been called');
        const config = startDebuggingCalledWith.config;
        assert.strictEqual(config.name, 'Debug Behave (PowerTools)');
        assert.strictEqual(config.type, 'python');
        assert.strictEqual(config.request, 'launch');
        assert.strictEqual(config.module, 'behave');
        // Arguments are passed as an array to Python extension, which spawns the process safely
        assert.deepStrictEqual(config.args, ['--no-capture', './features/malicious $(rm -rf /) path.feature:42']);
        assert.strictEqual(config.console, 'internalConsole');
    });

    test('debugBehave with onEvent streams step events via temp file and cleans it up', async () => {
        const fs = require('fs');
        const uri = vscode.Uri.file('/workspace/features/test.feature');
        const eventsReceived: any[] = [];
        let capturedEventsFile = '';

        (vscode.debug as any).startDebugging = async (folder: any, config: any) => {
            startDebuggingCalledWith = { folder, config };
            capturedEventsFile = config.env?.VSCODE_BEHAVE_EVENTS_FILE || '';
            if (capturedEventsFile) {
                fs.appendFileSync(
                    capturedEventsFile,
                    JSON.stringify({ event: 'step_start', data: { name: 'a step', line: 13 } }) + '\n',
                    'utf8'
                );
            }
            return false;
        };

        await debugBehave(uri, 11, mockConfigService, (event) => eventsReceived.push(event));

        const config = startDebuggingCalledWith.config;
        assert.ok(config.args.includes('--no-skipped'), 'Single-scenario debug should pass --no-skipped');
        assert.ok(config.args.includes('vscode_behave_formatter:VSCodeFormatter'), 'Debug with onEvent should inject VSCodeFormatter');
        assert.ok(capturedEventsFile.length > 0, 'VSCODE_BEHAVE_EVENTS_FILE should be configured');
        assert.strictEqual(fs.existsSync(capturedEventsFile), false, 'Temp events file must be deleted on cleanup');
        assert.strictEqual(eventsReceived.length, 1);
        assert.strictEqual(eventsReceived[0].event, 'step_start');
        assert.strictEqual(eventsReceived[0].data.line, 13);
    });

    test('debugBehave prompts for missing Python extension and handles install action', async () => {
        getExtensionMock = () => undefined; 
        
        let errorMessageShown = false;
        let commandExecuted = '';
        const originalShowErrorMessage = vscode.window.showErrorMessage;
        const originalExecuteCommand = vscode.commands.executeCommand;
        (vscode.window as any).showErrorMessage = async (_msg: string, _action: string) => {
            errorMessageShown = true;
            return 'Install Python Extension';
        };
        (vscode.commands as any).executeCommand = async (cmd: string, arg: string) => {
            commandExecuted = `${cmd}:${arg}`;
        };
        try {
            const uri = vscode.Uri.file('/workspace/features/test.feature');
            await debugBehave(uri, undefined, mockConfigService);

            assert.strictEqual(startDebuggingCalledWith, undefined, 'startDebugging should NOT have been called');
            assert.strictEqual(errorMessageShown, true, 'Error message should be shown prompting installation');
            assert.strictEqual(commandExecuted, 'extension.open:ms-python.python');
        } finally {
            (vscode.window as any).showErrorMessage = originalShowErrorMessage;
            (vscode.commands as any).executeCommand = originalExecuteCommand;
        }
    });
    test('runBehaveForTestRun parses NDJSON events and separates standard output', async () => {
        const { runBehaveForTestRun } = require('../../execution');
        const uri = vscode.Uri.file('/workspace/features/test.feature');

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        
        cp.spawn = () => {
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            
            setTimeout(() => {
                child.stdout.emit('data', Buffer.from('Standard output line 1\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT: {"event": "step_start", "data": {"line": 4}}\n'));
                child.stdout.emit('data', Buffer.from('Standard output line 2\n'));
                child.emit('close', 0);
            }, 10);
            
            return child;
        };

        const outputReceived: string[] = [];
        const eventsReceived: any[] = [];
        const tokenSource = new vscode.CancellationTokenSource();

        try {
            const exitCode = await runBehaveForTestRun(
                uri,
                undefined,
                mockConfigService,
                (text: string) => outputReceived.push(text),
                tokenSource.token,
                (event: any) => eventsReceived.push(event)
            );

            assert.strictEqual(exitCode, 0);
            
            // Standard output should be passed through with \r\n
            assert.strictEqual(outputReceived.length, 2);
            assert.strictEqual(outputReceived[0], 'Standard output line 1\r\n');
            assert.strictEqual(outputReceived[1], 'Standard output line 2\r\n');

            // JSON event should be parsed and delivered
            assert.strictEqual(eventsReceived.length, 1);
            assert.strictEqual(eventsReceived[0].event, 'step_start');
            assert.strictEqual(eventsReceived[0].data.line, 4);
        } finally {
            cp.spawn = originalSpawn;
        }
    });

    test('runBehaveForTestRun adds --no-skipped for single-scenario runs unless overridden', async () => {
        const { runBehaveForTestRun } = require('../../execution');
        const uri = vscode.Uri.file('/workspace/features/test.feature');

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const spawnedArgs: string[][] = [];

        cp.spawn = (exe: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(exe, args, opts);
            }
            spawnedArgs.push([...args]);
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setTimeout(() => child.emit('close', 0), 5);
            return child;
        };

        const tokenSource = new vscode.CancellationTokenSource();
        const showSkippedConfig = {
            getConfiguration: () => ({
                behave: {
                    execution: { executable: 'behave', arguments: [] },
                    additionalArguments: ['--show-skipped']
                }
            })
        } as unknown as ConfigurationService;

        try {
            // Single scenario (line provided) -> injects --no-skipped
            await runBehaveForTestRun(uri, 25, mockConfigService, () => {}, tokenSource.token);
            // Whole feature (line undefined) -> does NOT inject --no-skipped
            await runBehaveForTestRun(uri, undefined, mockConfigService, () => {}, tokenSource.token);
            // Explicit --show-skipped -> respects user preference
            await runBehaveForTestRun(uri, 25, showSkippedConfig, () => {}, tokenSource.token);

            assert.ok(spawnedArgs[0].includes('--no-skipped'), 'Single-scenario run should pass --no-skipped');
            assert.ok(!spawnedArgs[1].includes('--no-skipped'), 'Whole-feature run should not force --no-skipped');
            assert.ok(!spawnedArgs[2].includes('--no-skipped'), 'Explicit --show-skipped should not be overridden');
        } finally {
            cp.spawn = originalSpawn;
        }
    });

    test('runBehaveForTestRun respects cancellation token', async () => {
        const { runBehaveForTestRun } = require('../../execution');
        const uri = vscode.Uri.file('/workspace/features/test.feature');

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        let killCalled = false;
        const tokenSource = new vscode.CancellationTokenSource();

        cp.spawn = () => {
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => { killCalled = true; };
            // Cancel once the child process has spawned
            setTimeout(() => tokenSource.cancel(), 5);
            return child; // Hangs forever until killed
        };

        try {
            const exitCode = await runBehaveForTestRun(
                uri,
                undefined,
                mockConfigService,
                () => {},
                tokenSource.token,
                () => {}
            );
            assert.strictEqual(exitCode, null, 'Should return null on cancellation');
            assert.strictEqual(killCalled, true, 'Should invoke child.kill()');
            assert.strictEqual(activeExecutions.size, 0, 'Reservation must be released after cancellation');
        } finally {
            tokenSource.dispose();
            cp.spawn = originalSpawn;
        }
    });

    test('runBehaveForTestRun handles child process error event (ENOENT)', async () => {
        const { runBehaveForTestRun } = require('../../execution');
        const uri = vscode.Uri.file('/workspace/features/test.feature');

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        
        cp.spawn = () => {
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            
            setTimeout(() => {
                child.emit('error', new Error('spawn behave ENOENT'));
            }, 10);
            
            return child;
        };

        const tokenSource = new vscode.CancellationTokenSource();
        const outputs: string[] = [];
        
        try {
            const exitCode = await runBehaveForTestRun(
                uri,
                undefined,
                mockConfigService,
                (text: string) => outputs.push(text),
                tokenSource.token,
                () => {}
            );

            assert.strictEqual(exitCode, null);
            assert.ok(outputs.some(text => text.includes('Failed to start Behave')));
            assert.ok(outputs.some(text => text.includes('ENOENT')));
        } finally {
            cp.spawn = originalSpawn;
        }
    });

    test('runBehaveForTestRun triggers safety timeout', async () => {
        const { runBehaveForTestRun } = require('../../execution');
        const uri = vscode.Uri.file('/workspace/features/test.feature');
        
        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        let killCalled = false;
        
        cp.spawn = () => {
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => { killCalled = true; child.emit('close', null); };
            return child; // Hangs until killed
        };

        const tokenSource = new vscode.CancellationTokenSource();
        
        // Temporarily patch global setTimeout to trigger immediately for this test
        const originalSetTimeout = global.setTimeout;
        (global as any).setTimeout = (cb: any, ms: number) => {
            if (ms === 5 * 60 * 1000) {
                // If it's the safety timeout, call it immediately
                originalSetTimeout(cb, 10);
                return 1 as any;
            }
            return originalSetTimeout(cb, ms);
        };

        try {
            const exitCode = await runBehaveForTestRun(
                uri,
                undefined,
                mockConfigService,
                () => {},
                tokenSource.token,
                () => {}
            );
            assert.strictEqual(exitCode, null);
            assert.strictEqual(killCalled, true, 'Should invoke child.kill() on timeout');
        } finally {
            cp.spawn = originalSpawn;
            global.setTimeout = originalSetTimeout;
        }
    });

    test('runBehaveForTestRun isolates stdout event frames from interleaved stderr chunks', async () => {
        const { runBehaveForTestRun } = require('../../execution');
        const uri = vscode.Uri.file('/workspace/features/test.feature');

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const receivedEvents: any[] = [];
        const outputs: string[] = [];

        cp.spawn = () => {
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};

            setTimeout(() => {
                // Split a single JSON event across two stdout chunks with an interleaved stderr warning in between
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step",'));
                child.stderr.emit('data', Buffer.from('DeprecationWarning: sample stderr noise\n'));
                child.stdout.emit('data', Buffer.from('"data":{"line":4,"status":"passed","duration":0.05}}\n'));
                child.emit('close', 0);
            }, 10);

            return child;
        };

        const tokenSource = new vscode.CancellationTokenSource();
        try {
            const exitCode = await runBehaveForTestRun(
                uri,
                undefined,
                mockConfigService,
                (text: string) => outputs.push(text),
                tokenSource.token,
                (ev: any) => receivedEvents.push(ev)
            );
            assert.strictEqual(exitCode, 0);
            assert.strictEqual(receivedEvents.length, 1, 'Split stdout JSON event must survive interleaved stderr');
            assert.strictEqual(receivedEvents[0].event, 'step');
            assert.strictEqual(receivedEvents[0].data.line, 4);
            assert.ok(outputs.some(o => o.includes('DeprecationWarning')));
        } finally {
            cp.spawn = originalSpawn;
        }
    });

    test('Race protection: two simultaneous runBehave requests during async activation launch only one task', async () => {
        const uri = vscode.Uri.file('/workspace/features/race.feature');
        let activateCalls = 0;
        let resolveActivation!: () => void;
        getExtensionMock = (name: string) => {
            if (name === 'ms-python.python') {
                return {
                    id: name,
                    isActive: false,
                    activate: () => {
                        activateCalls++;
                        return new Promise<void>(r => { resolveActivation = r; });
                    },
                    exports: {
                        settings: {
                            getExecutionDetails: () => ({ execCommand: [fakePythonPath] })
                        }
                    }
                };
            }
            return undefined;
        };

        let executeTaskCount = 0;
        (vscode.tasks as any).executeTask = async (task: vscode.Task) => {
            executeTaskCount++;
            return { task } as vscode.TaskExecution;
        };

        const warnings: string[] = [];
        const originalWarn = vscode.window.showWarningMessage;
        (vscode.window as any).showWarningMessage = async (msg: string) => { warnings.push(msg); };

        try {
            // Fire two identical requests synchronously before async interpreter lookup finishes
            const p1 = runBehave(uri, 12, mockConfigService);
            const p2 = runBehave(uri, 12, mockConfigService);

            // Second request must immediately see the synchronous reservation and warn
            await p2;
            assert.strictEqual(warnings.length, 1);
            assert.strictEqual(activateCalls, 1, 'Duplicate request must not trigger a second activation');

            resolveActivation();
            await p1;

            assert.strictEqual(executeTaskCount, 1, 'Only one Behave task may be started for duplicate simultaneous requests');
            assert.strictEqual(activeExecutions.size, 1);
        } finally {
            (vscode.window as any).showWarningMessage = originalWarn;
        }
    });

    test('Race protection: failed interpreter lookup releases reservation so subsequent execution succeeds', async () => {
        const uri = vscode.Uri.file('/workspace/features/interp_fail.feature');
        let shouldFail = true;
        getExtensionMock = (name: string) => {
            if (name === 'ms-python.python') {
                return {
                    id: name,
                    isActive: false,
                    activate: async () => {
                        if (shouldFail) {
                            throw new Error('Python extension activation failed');
                        }
                    },
                    exports: {
                        settings: {
                            getExecutionDetails: () => ({ execCommand: [fakePythonPath] })
                        }
                    }
                };
            }
            return undefined;
        };

        // 1. runBehave rejects on interpreter lookup failure, leaving zero stranded reservations
        await assert.rejects(
            () => runBehave(uri, 8, mockConfigService),
            /Python extension activation failed/
        );
        assert.strictEqual(activeExecutions.size, 0, 'Failed runBehave interpreter lookup must not strand a reservation');

        // 2. runBehaveForTestRun handles failed interpreter lookup cleanly and releases reservation
        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        let spawnCount = 0;
        cp.spawn = (exe: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(exe, args, opts);
            }
            spawnCount++;
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setTimeout(() => child.emit('close', 0), 5);
            return child;
        };

        const outputs: string[] = [];
        const cts = new vscode.CancellationTokenSource();
        try {
            const failCode = await runBehaveForTestRun(uri, 8, mockConfigService, t => outputs.push(t), cts.token);
            assert.strictEqual(failCode, null);
            assert.strictEqual(spawnCount, 0);
            assert.strictEqual(activeExecutions.size, 0, 'Failed runBehaveForTestRun interpreter lookup must release reservation');
            assert.ok(outputs.some(t => t.includes('Failed to resolve Python/Behave execution details')));

            // 3. Subsequent retry once interpreter lookup recovers succeeds cleanly
            shouldFail = false;
            const okCode = await runBehaveForTestRun(uri, 8, mockConfigService, () => {}, cts.token);
            assert.strictEqual(okCode, 0);
            assert.strictEqual(spawnCount, 1);
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            cts.dispose();
            cp.spawn = originalSpawn;
        }
    });

    test('Race protection: cancellation during async setup skips spawning and leaves zero stranded reservations', async () => {
        const uri = vscode.Uri.file('/workspace/features/cancel_setup.feature');
        let resolveActivation!: () => void;
        getExtensionMock = (name: string) => {
            if (name === 'ms-python.python') {
                return {
                    id: name,
                    isActive: false,
                    activate: () => new Promise<void>(r => { resolveActivation = r; }),
                    exports: {
                        settings: {
                            getExecutionDetails: () => ({ execCommand: [fakePythonPath] })
                        }
                    }
                };
            }
            return undefined;
        };

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        let spawnCount = 0;
        cp.spawn = (exe: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(exe, args, opts);
            }
            spawnCount++;
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setTimeout(() => child.emit('close', 0), 5);
            return child;
        };

        const cts = new vscode.CancellationTokenSource();
        try {
            const runPromise = runBehaveForTestRun(uri, 15, mockConfigService, () => {}, cts.token);
            assert.strictEqual(activeExecutions.size, 1, 'Reservation must be held synchronously during async setup');

            // Cancel while pythonExt.activate() is still pending
            cts.cancel();
            resolveActivation();

            const exitCode = await runPromise;
            assert.strictEqual(exitCode, null);
            assert.strictEqual(spawnCount, 0, 'Must not spawn child process when cancelled during setup');
            assert.strictEqual(activeExecutions.size, 0, 'Reservation must be released after setup cancellation');
        } finally {
            cts.dispose();
            cp.spawn = originalSpawn;
        }
    });

    test('Race protection: independent runs across separate workspace roots run concurrently while duplicates in same root are blocked', async () => {
        const uriA = vscode.Uri.file('/workspace-a/features/login.feature');
        const uriB = vscode.Uri.file('/workspace-b/features/login.feature');
        (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) => {
            if (u.fsPath.includes('workspace-a')) {
                return { uri: vscode.Uri.file('/workspace-a'), name: 'workspace-a', index: 0 };
            }
            return { uri: vscode.Uri.file('/workspace-b'), name: 'workspace-b', index: 1 };
        };

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const spawnedChildren: any[] = [];
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            spawnedChildren.push(child);
            return child;
        };

        const cts = new vscode.CancellationTokenSource();
        const dupOutputs: string[] = [];
        try {
            // Start root A and root B concurrently, plus a duplicate for root A
            const pA = runBehaveForTestRun(uriA, undefined, mockConfigService, () => {}, cts.token);
            const pADup = runBehaveForTestRun(uriA, undefined, mockConfigService, t => dupOutputs.push(t), cts.token);
            const pB = runBehaveForTestRun(uriB, undefined, mockConfigService, () => {}, cts.token);

            // Duplicate for root A resolves immediately without spawning
            assert.strictEqual(await pADup, null);
            assert.ok(dupOutputs.some(t => t.includes('Skipping duplicate execution')));

            // Wait a tick for both independent roots to spawn
            await new Promise(r => setTimeout(r, 15));
            assert.strictEqual(spawnedChildren.length, 2, 'Separate workspace roots must be allowed to execute concurrently');
            assert.strictEqual(activeExecutions.size, 2);

            // Finish both independent processes cleanly
            spawnedChildren[0].emit('close', 0);
            spawnedChildren[1].emit('close', 0);

            const [codeA, codeB] = await Promise.all([pA, pB]);
            assert.strictEqual(codeA, 0);
            assert.strictEqual(codeB, 0);
            assert.strictEqual(activeExecutions.size, 0, 'All reservations must be released after completion');
        } finally {
            cts.dispose();
            cp.spawn = originalSpawn;
        }
    });

    test('Interpreter precedence: selected Conda interpreter outside workspace root is NOT overridden by local .venv', async () => {
        // Create a workspace with an existing local .venv AND a separate Conda env outside workspace root
        const wsDir = path.join(tempRoot, 'project_ws');
        const localVenvBin = path.join(wsDir, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
        const condaBin = path.join(tempRoot, 'miniconda3', 'envs', 'qa-behave', process.platform === 'win32' ? 'Scripts' : 'bin');
        fs.mkdirSync(localVenvBin, { recursive: true });
        fs.mkdirSync(condaBin, { recursive: true });
        const localVenvPython = path.join(localVenvBin, process.platform === 'win32' ? 'python.exe' : 'python');
        const condaPython = path.join(condaBin, process.platform === 'win32' ? 'python.exe' : 'python');
        fs.writeFileSync(localVenvPython, '');
        fs.writeFileSync(condaPython, '');

        (vscode.workspace as any).getWorkspaceFolder = () => ({ uri: vscode.Uri.file(wsDir), name: 'project_ws', index: 0 });

        // Case 1: legacy settings.getExecutionDetails returns external Conda interpreter
        getExtensionMock = (name: string) => name === 'ms-python.python' ? {
            id: name,
            isActive: true,
            exports: {
                settings: {
                    getExecutionDetails: () => ({ execCommand: [condaPython] })
                }
            }
        } : undefined;

        const uri = vscode.Uri.file(path.join(wsDir, 'features', 'login.feature'));
        const details1 = await resolveBehaveExecutionDetails(uri, 10, mockConfigService);
        assert.ok(details1);
        assert.strictEqual(details1.executable, condaPython, 'External Conda interpreter must win over local .venv');
        assert.strictEqual(details1.source, 'pythonExtension');
        assert.deepStrictEqual(details1.args, ['-m', 'behave', '--no-capture', './features/test.feature:10']);

        // Case 2: modern environments.getActiveEnvironmentPath API returns external Conda interpreter
        getExtensionMock = (name: string) => name === 'ms-python.python' ? {
            id: name,
            isActive: true,
            exports: {
                environments: {
                    getActiveEnvironmentPath: () => ({ id: condaPython, path: condaPython }),
                    resolveEnvironment: async () => ({ executable: { uri: vscode.Uri.file(condaPython) } })
                }
            }
        } : undefined;

        const details2 = await resolveBehaveExecutionDetails(uri, 10, mockConfigService);
        assert.ok(details2);
        assert.strictEqual(
            vscode.Uri.file(details2.executable).fsPath,
            vscode.Uri.file(condaPython).fsPath,
            'Modern environments API Conda interpreter must win over local .venv'
        );
        assert.strictEqual(details2.source, 'pythonExtension');
    });

    test('Interpreter precedence: Poetry command preserves executable and arguments separately and ignores local .venv', async () => {
        const wsDir = path.join(tempRoot, 'poetry_ws');
        const localVenvBin = path.join(wsDir, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
        fs.mkdirSync(localVenvBin, { recursive: true });
        fs.writeFileSync(path.join(localVenvBin, process.platform === 'win32' ? 'python.exe' : 'python'), '');
        (vscode.workspace as any).getWorkspaceFolder = () => ({ uri: vscode.Uri.file(wsDir), name: 'poetry_ws', index: 0 });

        // 1. Explicit behave.execution = poetry run behave
        const poetryConfigService = {
            getConfiguration: () => ({
                behave: {
                    execution: { executable: 'poetry', arguments: ['run', 'behave'] },
                    additionalArguments: ['--tags=@smoke']
                }
            })
        } as unknown as ConfigurationService;

        const uri = vscode.Uri.file(path.join(wsDir, 'features', 'checkout.feature'));
        const explicitDetails = await resolveBehaveExecutionDetails(uri, 24, poetryConfigService);
        assert.ok(explicitDetails);
        assert.strictEqual(explicitDetails.executable, 'poetry');
        assert.strictEqual(explicitDetails.source, 'behaveExecution');
        assert.deepStrictEqual(explicitDetails.args, ['run', 'behave', '--tags=@smoke', './features/test.feature:24']);

        // 2. Python extension returns multi-element Poetry execCommand (executable + args preserved separately)
        getExtensionMock = (name: string) => name === 'ms-python.python' ? {
            id: name,
            isActive: true,
            exports: {
                settings: {
                    getExecutionDetails: () => ({ execCommand: ['poetry', 'run', 'python'] })
                }
            }
        } : undefined;

        const pyExtPoetry = await resolveBehaveExecutionDetails(uri, 24, mockConfigService);
        assert.ok(pyExtPoetry);
        assert.strictEqual(pyExtPoetry.executable, 'poetry');
        assert.strictEqual(pyExtPoetry.source, 'pythonExtension');
        assert.deepStrictEqual(pyExtPoetry.args, ['run', 'python', '-m', 'behave', '--no-capture', './features/test.feature:24']);
    });

    test('Interpreter precedence: executable paths with spaces remain unsplit as a single executable token', async () => {
        const spacedDir = path.join(tempRoot, 'My Python 3.12 Env', 'bin');
        fs.mkdirSync(spacedDir, { recursive: true });
        const spacedPython = path.join(spacedDir, process.platform === 'win32' ? 'python.exe' : 'python');
        fs.writeFileSync(spacedPython, '');

        getExtensionMock = (name: string) => name === 'ms-python.python' ? {
            id: name,
            isActive: true,
            exports: {
                settings: {
                    getExecutionDetails: () => ({ execCommand: [spacedPython] })
                }
            }
        } : undefined;

        const uri = vscode.Uri.file(path.join(tempRoot, 'features', 'spaced.feature'));
        const details = await resolveBehaveExecutionDetails(uri, undefined, mockConfigService);
        assert.ok(details);
        assert.strictEqual(details.executable, spacedPython);
        assert.strictEqual(details.executable.includes('My Python 3.12 Env'), true);
        assert.deepStrictEqual(details.args, ['-m', 'behave', '--no-capture', './features/test.feature']);
    });

    test('Interpreter precedence: missing Python extension falls back to local .venv and then to PATH', async () => {
        getExtensionMock = () => undefined;

        const wsWithVenv = path.join(tempRoot, 'ws_with_venv');
        const venvBin = path.join(wsWithVenv, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
        fs.mkdirSync(venvBin, { recursive: true });
        const venvPython = path.join(venvBin, process.platform === 'win32' ? 'python.exe' : 'python');
        fs.writeFileSync(venvPython, '');

        (vscode.workspace as any).getWorkspaceFolder = () => ({ uri: vscode.Uri.file(wsWithVenv), name: 'ws_with_venv', index: 0 });
        const uri1 = vscode.Uri.file(path.join(wsWithVenv, 'features', 'a.feature'));
        const venvDetails = await resolveBehaveExecutionDetails(uri1, undefined, mockConfigService);
        assert.ok(venvDetails);
        assert.strictEqual(vscode.Uri.file(venvDetails.executable).fsPath, vscode.Uri.file(venvPython).fsPath);
        assert.strictEqual(venvDetails.source, 'localVenv');
        assert.deepStrictEqual(venvDetails.args, ['-m', 'behave', '--no-capture', './features/test.feature']);

        // Workspace without .venv falls back to PATH ("behave")
        const wsNoVenv = path.join(tempRoot, 'ws_no_venv');
        fs.mkdirSync(wsNoVenv, { recursive: true });
        (vscode.workspace as any).getWorkspaceFolder = () => ({ uri: vscode.Uri.file(wsNoVenv), name: 'ws_no_venv', index: 0 });
        const uri2 = vscode.Uri.file(path.join(wsNoVenv, 'features', 'b.feature'));
        const pathDetails = await resolveBehaveExecutionDetails(uri2, undefined, mockConfigService);
        assert.ok(pathDetails);
        assert.strictEqual(pathDetails.executable, 'behave');
        assert.strictEqual(pathDetails.source, 'pathFallback');
        assert.deepStrictEqual(pathDetails.args, ['--no-capture', './features/test.feature']);
    });

    test('Interpreter validation: invalid explicit executable reports clear error instead of silently falling back', async () => {
        // Create a real local .venv to prove invalid explicit selection NEVER silently falls back to it
        const wsDir = path.join(tempRoot, 'invalid_ws');
        const venvBin = path.join(wsDir, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
        fs.mkdirSync(venvBin, { recursive: true });
        fs.writeFileSync(path.join(venvBin, process.platform === 'win32' ? 'python.exe' : 'python'), '');
        (vscode.workspace as any).getWorkspaceFolder = () => ({ uri: vscode.Uri.file(wsDir), name: 'invalid_ws', index: 0 });

        const missingPath = path.join(tempRoot, 'does_not_exist', 'python');
        const invalidLocalConfig = {
            getConfiguration: () => ({
                behave: {
                    execution: { executable: 'behave', arguments: [] },
                    localExecutable: missingPath,
                    additionalArguments: []
                }
            })
        } as unknown as ConfigurationService;

        const uri = vscode.Uri.file(path.join(wsDir, 'features', 'invalid.feature'));

        // 1. Missing localExecutable throws InvalidExecutionExecutableError (never falls back to .venv or PATH)
        await assert.rejects(
            () => resolveBehaveExecutionDetails(uri, undefined, invalidLocalConfig),
            (err: unknown) => err instanceof InvalidExecutionExecutableError && err.source === 'localExecutable' && err.message.includes('does not exist')
        );

        // 2. Directory passed as behave.execution.executable throws InvalidExecutionExecutableError
        const dirExecConfig = {
            getConfiguration: () => ({
                behave: {
                    execution: { executable: wsDir, arguments: ['-m', 'behave'] },
                    additionalArguments: []
                }
            })
        } as unknown as ConfigurationService;
        await assert.rejects(
            () => resolveBehaveExecutionDetails(uri, undefined, dirExecConfig),
            (err: unknown) => err instanceof InvalidExecutionExecutableError && err.source === 'behaveExecution' && err.message.includes('directory')
        );

        // 3. runBehave surfaces the error via showErrorMessage, spawns nothing, and leaves zero stranded reservations
        const errorsShown: string[] = [];
        const origShowErr = vscode.window.showErrorMessage;
        (vscode.window as any).showErrorMessage = async (msg: string) => { errorsShown.push(msg); };
        try {
            executeTaskCalledWith = undefined;
            await runBehave(uri, undefined, invalidLocalConfig);
            assert.strictEqual(executeTaskCalledWith, undefined, 'Invalid executable must not launch a task');
            assert.strictEqual(errorsShown.length, 1);
            assert.ok(errorsShown[0].includes('localExecutable'));
            assert.strictEqual(activeExecutions.size, 0, 'Reservation must be released after invalid executable error');
        } finally {
            (vscode.window as any).showErrorMessage = origShowErr;
        }
    });

    test('Cancellation hardening: cancel before spawn skips process and debug launch with zero active executions', async () => {
        const uri = vscode.Uri.file('/workspace/features/cancel_before_spawn.feature');
        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        let spawnCount = 0;
        cp.spawn = (exe: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(exe, args, opts);
            }
            spawnCount++;
            throw new Error('cp.spawn must not be called when token is already cancelled');
        };

        const cts = new vscode.CancellationTokenSource();
        cts.cancel();

        try {
            const exitCode = await runBehaveForTestRun(uri, 5, mockConfigService, () => {}, cts.token);
            assert.strictEqual(exitCode, null);
            assert.strictEqual(spawnCount, 0);
            assert.strictEqual(activeExecutions.size, 0);

            startDebuggingCalledWith = undefined;
            await debugBehave(uri, 5, mockConfigService, undefined, cts.token);
            assert.strictEqual(startDebuggingCalledWith, undefined, 'debugBehave must not launch a debug session when pre-cancelled');
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            cts.dispose();
            cp.spawn = originalSpawn;
        }
    });

    test('Cancellation hardening: cancel during streaming output kills once, detaches listeners, and drops late chunks', async () => {
        const uri = vscode.Uri.file('/workspace/features/cancel_during_output.feature');
        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');

        let spawnedChild: any;
        let killCount = 0;
        let spawnOptions: any;
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            spawnOptions = opts;
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => { killCount++; };
            spawnedChild = child;
            return child;
        };

        const outputs: string[] = [];
        const events: any[] = [];
        const cts = new vscode.CancellationTokenSource();

        try {
            const runPromise = runBehaveForTestRun(
                uri,
                10,
                mockConfigService,
                (text: string) => outputs.push(text),
                cts.token,
                (ev: any) => events.push(ev)
            );

            await new Promise(r => setTimeout(r, 15));
            assert.ok(spawnedChild, 'Child process should have spawned');
            assert.strictEqual(spawnOptions.shell, false);
            assert.strictEqual(spawnOptions.detached, process.platform !== 'win32');

            // Emit first chunk before cancelling
            spawnedChild.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":10,"name":"Midstream"}}\n'));
            spawnedChild.stdout.emit('data', Buffer.from('Before cancel line\n'));
            assert.strictEqual(events.length, 1);
            assert.ok(outputs.some(o => o.includes('Before cancel line')));

            // Cancel mid-stream
            cts.cancel();
            const exitCode = await runPromise;
            assert.strictEqual(exitCode, null);
            assert.strictEqual(killCount, 1);
            assert.strictEqual(activeExecutions.size, 0);

            // Listeners must be detached so late chunks / late close never leak
            assert.strictEqual(spawnedChild.stdout.listenerCount('data'), 0);
            assert.strictEqual(spawnedChild.stderr.listenerCount('data'), 0);
            assert.strictEqual(spawnedChild.listenerCount('close'), 0);
            assert.strictEqual(spawnedChild.listenerCount('error'), 0);

            const outputCountAtCancel = outputs.length;
            spawnedChild.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":10,"status":"failed"}}\n'));
            spawnedChild.stderr.emit('data', Buffer.from('Late stderr after cancel\n'));
            spawnedChild.emit('close', 1);

            assert.strictEqual(events.length, 1, 'Late post-cancel events must not be delivered after listener detachment');
            assert.strictEqual(outputs.length, outputCountAtCancel, 'Late post-cancel output must not be delivered');
        } finally {
            cts.dispose();
            cp.spawn = originalSpawn;
        }
    });

    test('Cancellation hardening: cancel after normal process exit is a safe no-op and never kills exited child', async () => {
        const uri = vscode.Uri.file('/workspace/features/cancel_after_exit.feature');
        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');

        let killCount = 0;
        let spawnedChild: any;
        cp.spawn = (exe: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(exe, args, opts);
            }
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.exitCode = null;
            child.kill = () => { killCount++; };
            spawnedChild = child;
            setTimeout(() => {
                child.stdout.emit('data', Buffer.from('All scenarios passed\n'));
                child.exitCode = 0;
                child.emit('close', 0);
            }, 10);
            return child;
        };

        const cts = new vscode.CancellationTokenSource();
        try {
            const exitCode = await runBehaveForTestRun(uri, undefined, mockConfigService, () => {}, cts.token);
            assert.strictEqual(exitCode, 0);
            assert.strictEqual(activeExecutions.size, 0);

            // Trigger cancellation AFTER process has already exited and settled
            cts.cancel();
            assert.strictEqual(killCount, 0, 'Exited child must never be killed by a late cancel');
            assert.strictEqual(spawnedChild.listenerCount('close'), 0);
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            cts.dispose();
            cp.spawn = originalSpawn;
        }
    });

    test('Cancellation hardening: repeated cancel signals are idempotent in runBehaveForTestRun and debugBehave', async () => {
        const uri = vscode.Uri.file('/workspace/features/repeat_cancel.feature');
        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');

        let killCount = 0;
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => { killCount++; };
            return child;
        };

        // Custom token that allows firing cancellation listeners multiple times to test idempotency
        const listeners: Array<(e: any) => any> = [];
        let cancelled = false;
        const multiCancelToken: vscode.CancellationToken = {
            get isCancellationRequested() { return cancelled; },
            onCancellationRequested(cb: (e: any) => any) {
                listeners.push(cb);
                return { dispose: () => {} };
            }
        };

        try {
            const runPromise = runBehaveForTestRun(uri, 7, mockConfigService, () => {}, multiCancelToken);
            await new Promise(r => setTimeout(r, 15));

            cancelled = true;
            // Fire cancellation 3 times in a row
            for (let i = 0; i < 3; i++) {
                for (const fn of [...listeners]) { fn(undefined); }
            }

            const exitCode = await runPromise;
            assert.strictEqual(exitCode, null);
            assert.strictEqual(killCount, 1, 'Repeated cancellation must terminate the child at most once');
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            cp.spawn = originalSpawn;
        }

        // Now verify debugBehave cancellation stops active debug session, deletes temp events file, and releases reservation
        const origOnDidStart = vscode.debug.onDidStartDebugSession;
        const origOnDidTerminate = vscode.debug.onDidTerminateDebugSession;
        const origStopDebugging = vscode.debug.stopDebugging;

        let startSessionCb: ((session: vscode.DebugSession) => void) | undefined;
        let stopCalls = 0;
        let createdEventsFile: string | undefined;

        (vscode.debug as any).onDidStartDebugSession = (cb: (s: vscode.DebugSession) => void) => {
            startSessionCb = cb;
            return { dispose: () => {} };
        };
        (vscode.debug as any).onDidTerminateDebugSession = () => ({ dispose: () => {} });
        (vscode.debug as any).stopDebugging = async () => { stopCalls++; };
        (vscode.debug as any).startDebugging = async (_folder: any, config: vscode.DebugConfiguration) => {
            createdEventsFile = config.env?.VSCODE_BEHAVE_EVENTS_FILE;
            const fakeSession = { id: 'dbg-1', name: config.name, type: 'python', configuration: config } as unknown as vscode.DebugSession;
            startSessionCb?.(fakeSession);
            return true;
        };

        const dbgListeners: Array<(e: any) => any> = [];
        let dbgCancelled = false;
        const dbgMultiToken: vscode.CancellationToken = {
            get isCancellationRequested() { return dbgCancelled; },
            onCancellationRequested(cb: (e: any) => any) {
                dbgListeners.push(cb);
                return { dispose: () => {} };
            }
        };

        try {
            const dbgPromise = debugBehave(uri, 12, mockConfigService, () => {}, dbgMultiToken);
            await new Promise(r => setTimeout(r, 15));
            assert.ok(createdEventsFile && fs.existsSync(createdEventsFile), 'Temp events file should exist during debug session');
            assert.strictEqual(activeExecutions.size, 1);

            dbgCancelled = true;
            for (const fn of [...dbgListeners]) { fn(undefined); }
            for (const fn of [...dbgListeners]) { fn(undefined); }

            await dbgPromise;
            assert.strictEqual(stopCalls >= 1, true, 'debugBehave cancellation must request vscode.debug.stopDebugging');
            assert.strictEqual(fs.existsSync(createdEventsFile!), false, 'Temp events file must be removed on cancellation');
            assert.strictEqual(activeExecutions.size, 0, 'Debug reservation must be released after cancellation');
        } finally {
            (vscode.debug as any).onDidStartDebugSession = origOnDidStart;
            (vscode.debug as any).onDidTerminateDebugSession = origOnDidTerminate;
            (vscode.debug as any).stopDebugging = origStopDebugging;
        }
    });

    test('Process cleanup: terminateOwnedProcessTree uses platform-appropriate tree kill and skips exited processes', () => {
        // 1. Already exited child -> safe no-op
        let exitedKillCalled = false;
        const exitedResult = terminateOwnedProcessTree(
            { pid: 9999, killed: false, exitCode: 0, signalCode: null, kill: () => { exitedKillCalled = true; return true; } },
            { platform: 'win32', spawnFn: (() => { throw new Error('Should not spawn taskkill for exited child'); }) as any }
        );
        assert.strictEqual(exitedResult, false);
        assert.strictEqual(exitedKillCalled, false);

        // 2. Windows process-tree kill via taskkill /pid <pid> /T /F (shell: false)
        const spawnedKillers: Array<{ cmd: string; args: string[]; opts: any }> = [];
        let winChildKillCalled = false;
        const winResult = terminateOwnedProcessTree(
            { pid: 4242, killed: false, exitCode: null, signalCode: null, kill: () => { winChildKillCalled = true; return true; } },
            {
                platform: 'win32',
                spawnFn: ((cmd: string, args: string[], opts: any) => {
                    spawnedKillers.push({ cmd, args, opts });
                    return { on: () => {} };
                }) as any
            }
        );
        assert.strictEqual(winResult, true);
        assert.strictEqual(spawnedKillers.length, 1);
        assert.strictEqual(spawnedKillers[0].cmd, 'taskkill');
        assert.deepStrictEqual(spawnedKillers[0].args, ['/pid', '4242', '/T', '/F']);
        assert.strictEqual(spawnedKillers[0].opts.shell, false);
        assert.strictEqual(spawnedKillers[0].opts.windowsHide, true);
        assert.strictEqual(winChildKillCalled, true);

        // 3. POSIX process-group kill via negative PID (-pid, SIGKILL)
        const killedPids: Array<{ pid: number; sig: any }> = [];
        let posixFallbackCalled = false;
        const posixResult = terminateOwnedProcessTree(
            { pid: 5151, killed: false, exitCode: null, signalCode: null, kill: () => { posixFallbackCalled = true; return true; } },
            {
                platform: 'linux',
                killPidFn: (pid, sig) => { killedPids.push({ pid, sig }); }
            }
        );
        assert.strictEqual(posixResult, true);
        assert.deepStrictEqual(killedPids, [{ pid: -5151, sig: 'SIGKILL' }]);
        assert.strictEqual(posixFallbackCalled, false);

        // 4. POSIX fallback to child.kill('SIGKILL') if process-group kill throws ESRCH
        let fallbackSignal: any;
        const fallbackResult = terminateOwnedProcessTree(
            { pid: 6161, killed: false, exitCode: null, signalCode: null, kill: (sig?: any) => { fallbackSignal = sig; return true; } },
            {
                platform: 'darwin',
                killPidFn: () => { throw new Error('ESRCH'); }
            }
        );
        assert.strictEqual(fallbackResult, true);
        assert.strictEqual(fallbackSignal, 'SIGKILL');
    });

    test('Process cleanup: disposeAllActiveExecutions stops tracked processes, tasks, and debug sessions', () => {
        const origStopDebugging = vscode.debug.stopDebugging;
        let processKilled = false;
        let taskTerminated = false;
        let debugStopped = false;

        (vscode.debug as any).stopDebugging = async () => { debugStopped = true; };

        try {
            const resProc = tryReserveExecution(vscode.Uri.file('/workspace/features/p1.feature'), 1, 'testrun')!;
            resProc.bind({
                pid: undefined,
                killed: false,
                exitCode: null,
                signalCode: null,
                kill: () => { processKilled = true; return true; }
            } as any);

            const resTask = tryReserveExecution(vscode.Uri.file('/workspace/features/p2.feature'), 2, 'task')!;
            resTask.bind({
                task: {} as vscode.Task,
                terminate: () => { taskTerminated = true; }
            } as vscode.TaskExecution);

            const resDebug = tryReserveExecution(vscode.Uri.file('/workspace/features/p3.feature'), 3, 'debug')!;
            resDebug.bind({
                id: 'dbg-active',
                name: 'Debug Behave (PowerTools)',
                type: 'python',
                configuration: { type: 'python', name: 'Debug Behave (PowerTools)', request: 'launch' }
            } as unknown as vscode.DebugSession);

            assert.strictEqual(activeExecutions.size, 3);
            disposeAllActiveExecutions();

            assert.strictEqual(activeExecutions.size, 0, 'All active execution entries must be cleared on dispose');
            assert.strictEqual(processKilled, true, 'Owned child process must be terminated on dispose');
            assert.strictEqual(taskTerminated, true, 'Owned task execution must be terminated on dispose');
            assert.strictEqual(debugStopped, true, 'Owned debug session must be stopped on dispose');
        } finally {
            (vscode.debug as any).stopDebugging = origStopDebugging;
        }
    });

    test('Startup failure classification: maps ENOENT, EACCES/EPERM, formatter import failure, missing behave, and task launch errors', async () => {
        const enoent = classifySpawnError(Object.assign(new Error('spawn behave ENOENT'), { code: 'ENOENT' }), 'behave');
        assert.strictEqual(enoent.kind, 'missing_executable');
        assert.strictEqual(enoent.code, 'ENOENT');
        assert.ok(enoent.message.includes('behave') && enoent.message.includes('ENOENT'));

        const eacces = classifySpawnError(Object.assign(new Error('spawn /opt/python EACCES'), { code: 'EACCES' }), '/opt/python');
        assert.strictEqual(eacces.kind, 'permission_denied');
        assert.strictEqual(eacces.code, 'EACCES');
        assert.ok(eacces.message.includes('Permission denied') && eacces.message.includes('/opt/python'));

        const eperm = classifySpawnError(Object.assign(new Error('spawn /opt/python EPERM'), { code: 'EPERM' }), '/opt/python');
        assert.strictEqual(eperm.kind, 'permission_denied');
        assert.strictEqual(eperm.code, 'EPERM');

        const fmtErr = classifyRunnerOutputFailure(
            "Traceback (most recent call last):\nModuleNotFoundError: No module named 'vscode_behave_formatter'",
            1
        );
        assert.strictEqual(fmtErr?.kind, 'formatter_import_failure');
        assert.ok(fmtErr?.message.includes('vscode_behave_formatter') && fmtErr?.message.includes('PYTHONPATH'));

        const noBehave = classifyRunnerOutputFailure("python: No module named 'behave'", 1, '/venv/bin/python');
        assert.strictEqual(noBehave?.kind, 'missing_behave');
        assert.ok(noBehave?.message.includes('pip install behave'));

        const unexpected = classifyRunnerOutputFailure('', 2);
        assert.strictEqual(unexpected?.kind, 'unexpected_exit');
        assert.ok(unexpected?.message.includes('code 2'));

        assert.strictEqual(classifyRunnerOutputFailure('All good', 0), undefined);

        // Task launch error (runBehave) maps permission denial to actionable message and releases reservation
        const errorsShown: string[] = [];
        const origShowErr = vscode.window.showErrorMessage;
        (vscode.window as any).showErrorMessage = async (msg: string) => { errorsShown.push(msg); };
        (vscode.tasks as any).executeTask = async () => {
            throw Object.assign(new Error('spawn EACCES'), { code: 'EACCES' });
        };

        try {
            const uri = vscode.Uri.file('/workspace/features/task_eacces.feature');
            await runBehave(uri, 4, mockConfigService);
            assert.strictEqual(errorsShown.length, 1);
            assert.ok(errorsShown[0].includes('Permission denied') && errorsShown[0].includes('EACCES'));
            assert.strictEqual(activeExecutions.size, 0, 'Task spawn error must release reservation');
        } finally {
            (vscode.window as any).showErrorMessage = origShowErr;
        }
    });

    test('Runner stream hardening: surfaces EACCES, malformed mid-stream event, truncated EOF frame, and signal termination diagnostics', async () => {
        const uri = vscode.Uri.file('/workspace/features/stream_hardening.feature');
        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');

        // 1. EACCES spawn error surfaces permission_denied diagnostic and actionable output
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setTimeout(() => {
                child.emit('error', Object.assign(new Error('spawn python EACCES'), { code: 'EACCES' }));
            }, 10);
            return child;
        };

        const cts1 = new vscode.CancellationTokenSource();
        const eaccesDiags: ProcessFailureDiagnostic[] = [];
        const eaccesOutputs: string[] = [];
        try {
            const code = await runBehaveForTestRun(
                uri,
                undefined,
                mockConfigService,
                t => eaccesOutputs.push(t),
                cts1.token,
                undefined,
                undefined,
                d => eaccesDiags.push(d)
            );
            assert.strictEqual(code, null);
            assert.strictEqual(eaccesDiags.length, 1);
            assert.strictEqual(eaccesDiags[0].kind, 'permission_denied');
            assert.ok(eaccesOutputs.some(t => t.includes('Permission denied') && t.includes('EACCES')));
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            cts1.dispose();
            cp.spawn = originalSpawn;
        }

        // 2. Malformed mid-stream JSON, invalid schema event, truncated trailing EOF frame, and signal exit
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setTimeout(() => {
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Valid"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{not valid json}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"missing_event_key":true}\n'));
                // Truncated event without trailing newline before process killed by signal
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"pas'));
                child.emit('close', null, 'SIGKILL');
            }, 10);
            return child;
        };

        const cts2 = new vscode.CancellationTokenSource();
        const streamDiags: ProcessFailureDiagnostic[] = [];
        const validEvents: any[] = [];
        try {
            const code = await runBehaveForTestRun(
                uri,
                undefined,
                mockConfigService,
                () => {},
                cts2.token,
                ev => validEvents.push(ev),
                undefined,
                d => streamDiags.push(d)
            );
            assert.strictEqual(code, null);
            assert.strictEqual(validEvents.length, 1, 'Valid event before stream corruption must still be delivered');
            assert.strictEqual(validEvents[0].event, 'scenario');
            assert.ok(streamDiags.some(d => d.kind === 'malformed_event'), 'Malformed mid-stream JSON/schema must be reported');
            assert.ok(streamDiags.some(d => d.kind === 'truncated_stream'), 'Truncated trailing frame at EOF must be reported');
            assert.ok(streamDiags.some(d => d.kind === 'unexpected_exit' && d.message.includes('SIGKILL')), 'Signal termination must be reported');
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            cts2.dispose();
            cp.spawn = originalSpawn;
        }
    });

    test('Workspace argument isolation: two roots and frameworks maintain independent session arguments and precedence', async () => {
        const rootA = vscode.Uri.file(path.join(tempRoot, 'root-a')).fsPath;
        const rootB = vscode.Uri.file(path.join(tempRoot, 'root-b')).fsPath;
        const uriA = vscode.Uri.file(path.join(rootA, 'features', 'auth.feature'));
        const uriB = vscode.Uri.file(path.join(rootB, 'features', 'billing.feature'));

        (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) => {
            if (u.fsPath.toLowerCase().startsWith(rootA.toLowerCase())) {
                return { uri: vscode.Uri.file(rootA), name: 'root-a', index: 0 };
            }
            return { uri: vscode.Uri.file(rootB), name: 'root-b', index: 1 };
        };

        const perRootConfig = {
            getConfiguration: (u?: vscode.Uri) => ({
                behave: {
                    execution: { executable: 'behave', arguments: [] },
                    additionalArguments: u?.fsPath.toLowerCase().startsWith(rootA.toLowerCase()) ? ['--tags=@default-a'] : ['--tags=@default-b']
                }
            })
        } as unknown as ConfigurationService;

        // 1. Without session overrides, each root resolves its own configured tags
        const defaultA = await resolveBehaveExecutionDetails(uriA, undefined, perRootConfig);
        const defaultB = await resolveBehaveExecutionDetails(uriB, undefined, perRootConfig);
        assert.ok(defaultA?.args.includes('--tags=@default-a'));
        assert.strictEqual(defaultA?.args.includes('--tags=@default-b'), false);
        assert.ok(defaultB?.args.includes('--tags=@default-b'));
        assert.strictEqual(defaultB?.args.includes('--tags=@default-a'), false);

        // 2. Scoped session overrides isolate both workspace roots AND frameworks
        setSessionExecutionArgs(uriA, '--tags=@smoke', 'behave');
        setSessionExecutionArgs(uriB, '--tags=@billing', 'behave');
        setSessionExecutionArgs(uriA, '--tags=@other-fw', 'pytest-bdd');

        const scopedA = await resolveBehaveExecutionDetails(uriA, undefined, perRootConfig);
        const scopedB = await resolveBehaveExecutionDetails(uriB, undefined, perRootConfig);
        assert.ok(scopedA?.args.includes('--tags=@smoke'));
        assert.strictEqual(scopedA?.args.includes('--tags=@billing'), false);
        assert.strictEqual(scopedA?.args.includes('--tags=@other-fw'), false);
        assert.strictEqual(scopedA?.args.includes('--tags=@default-a'), false);
        assert.ok(scopedB?.args.includes('--tags=@billing'));
        assert.strictEqual(scopedB?.args.includes('--tags=@smoke'), false);
        assert.deepStrictEqual(getSessionExecutionArgs(uriA, 'pytest-bdd'), ['--tags=@other-fw']);

        // 3. Resetting Root A behave override restores Root A default without touching Root B or other frameworks
        assert.strictEqual(clearSessionExecutionArgs(uriA, 'behave'), true);
        const resetA = await resolveBehaveExecutionDetails(uriA, undefined, perRootConfig);
        const stillB = await resolveBehaveExecutionDetails(uriB, undefined, perRootConfig);
        assert.ok(resetA?.args.includes('--tags=@default-a'));
        assert.ok(stillB?.args.includes('--tags=@billing'));
        assert.deepStrictEqual(getSessionExecutionArgs(uriA, 'pytest-bdd'), ['--tags=@other-fw']);
    });

    test('Workspace argument isolation: removing a workspace folder evicts its session arguments without affecting other roots', () => {
        const rootA = vscode.Uri.file(path.join(tempRoot, 'evict-a')).fsPath;
        const rootB = vscode.Uri.file(path.join(tempRoot, 'evict-b')).fsPath;
        const folderA: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootA), name: 'evict-a', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootB), name: 'evict-b', index: 1 };
        const uriA = vscode.Uri.file(path.join(rootA, 'features', 'a.feature'));
        const uriB = vscode.Uri.file(path.join(rootB, 'features', 'b.feature'));

        (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
            u.fsPath.toLowerCase().startsWith(rootA.toLowerCase()) ? folderA : folderB;

        const origOnDidChangeFolders = vscode.workspace.onDidChangeWorkspaceFolders;
        const origOnDidEndTask = vscode.tasks.onDidEndTask;
        const origOnDidTerminateDebug = vscode.debug.onDidTerminateDebugSession;
        let folderChangeCb: ((e: vscode.WorkspaceFoldersChangeEvent) => void) | undefined;

        (vscode.workspace as any).onDidChangeWorkspaceFolders = (cb: (e: vscode.WorkspaceFoldersChangeEvent) => void) => {
            folderChangeCb = cb;
            return { dispose: () => {} };
        };
        (vscode.tasks as any).onDidEndTask = () => ({ dispose: () => {} });
        (vscode.debug as any).onDidTerminateDebugSession = () => ({ dispose: () => {} });

        try {
            const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
            registerExecutionListeners(mockCtx);

            setSessionExecutionArgs(uriA, '--tags=@a-behave', 'behave', folderA);
            setSessionExecutionArgs(uriA, '--tags=@a-other', 'cucumber', folderA);
            setSessionExecutionArgs(uriB, '--tags=@b-behave', 'behave', folderB);
            assert.strictEqual(getActiveSessionArgsCount(), 3);

            // Simulate user removing folderA from the multi-root workspace
            folderChangeCb?.({ added: [], removed: [folderA] });

            assert.strictEqual(getSessionExecutionArgs(uriA, 'behave', folderA), undefined);
            assert.strictEqual(getSessionExecutionArgs(uriA, 'cucumber', folderA), undefined);
            assert.deepStrictEqual(getSessionExecutionArgs(uriB, 'behave', folderB), ['--tags=@b-behave']);
            assert.strictEqual(getActiveSessionArgsCount(), 1);

            // Deactivation teardown scrubs all remaining volatile session arguments
            disposeAllActiveExecutions();
            assert.strictEqual(getActiveSessionArgsCount(), 0);
            assert.strictEqual(clearWorkspaceSessionArgs(folderB.uri), 0);
        } finally {
            (vscode.workspace as any).onDidChangeWorkspaceFolders = origOnDidChangeFolders;
            (vscode.tasks as any).onDidEndTask = origOnDidEndTask;
            (vscode.debug as any).onDidTerminateDebugSession = origOnDidTerminateDebug;
        }
    });

    test('Workspace argument isolation: launch-time snapshot isolates in-flight execution from mid-run session and settings changes', async () => {
        const uri = vscode.Uri.file('/workspace/features/snapshot_midrun.feature');
        let resolveActivation!: () => void;
        let activationPending = true;

        getExtensionMock = (name: string) => name === 'ms-python.python' ? {
            id: name,
            isActive: !activationPending,
            activate: () => new Promise<void>(r => { resolveActivation = r; }),
            exports: {
                settings: {
                    getExecutionDetails: () => ({ execCommand: [fakePythonPath] })
                }
            }
        } : undefined;

        let configuredTags = ['--tags=@config-v1'];
        const mutableConfigService = {
            getConfiguration: () => ({
                behave: {
                    execution: { executable: 'behave', arguments: [] },
                    additionalArguments: configuredTags
                }
            })
        } as unknown as ConfigurationService;

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');
        const capturedSpawnArgs: string[][] = [];
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            capturedSpawnArgs.push([...args]);
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setTimeout(() => child.emit('close', 0), 5);
            return child;
        };

        const cts = new vscode.CancellationTokenSource();
        try {
            setSessionExecutionArgs(uri, '--tags=@launch-v1', 'behave');

            // Launch first run (pauses on async pythonExt.activate())
            const run1 = runBehaveForTestRun(uri, undefined, mutableConfigService, () => {}, cts.token);

            // Mutate BOTH session arguments and workspace settings while launch setup is in flight
            setSessionExecutionArgs(uri, '--tags=@mutated-v2', 'behave');
            configuredTags = ['--tags=@config-v3'];

            activationPending = false;
            resolveActivation();
            assert.strictEqual(await run1, 0);

            assert.strictEqual(capturedSpawnArgs.length, 1);
            assert.ok(capturedSpawnArgs[0].includes('--tags=@launch-v1'), 'In-flight execution must keep its launch-time snapshot');
            assert.strictEqual(capturedSpawnArgs[0].includes('--tags=@mutated-v2'), false);
            assert.strictEqual(capturedSpawnArgs[0].includes('--tags=@config-v3'), false);

            // Subsequent run picks up the updated session override cleanly
            const run2 = runBehaveForTestRun(uri, undefined, mutableConfigService, () => {}, cts.token);
            assert.strictEqual(await run2, 0);
            assert.strictEqual(capturedSpawnArgs.length, 2);
            assert.ok(capturedSpawnArgs[1].includes('--tags=@mutated-v2'));
        } finally {
            cts.dispose();
            cp.spawn = originalSpawn;
        }
    });

    test('Workspace argument isolation: secrets are never persisted to Workspace Settings and prompt reset/error paths stay consistent', async () => {
        assert.strictEqual(containsSensitiveExecutionArg(['-D', 'api_key=sk-live-12345']), true);
        assert.strictEqual(containsSensitiveExecutionArg(['--token', 'ghp_secretValue']), true);
        assert.strictEqual(containsSensitiveExecutionArg(['--define', 'password=hunter2']), true);
        assert.strictEqual(containsSensitiveExecutionArg(['--tags=@smoke', '--no-capture']), false);

        const rootA = vscode.Uri.file(path.join(tempRoot, 'secret-a')).fsPath;
        const rootB = vscode.Uri.file(path.join(tempRoot, 'secret-b')).fsPath;
        const folderA: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootA), name: 'secret-a', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootB), name: 'secret-b', index: 1 };
        const uriA = vscode.Uri.file(path.join(rootA, 'features', 'a.feature'));
        const uriB = vscode.Uri.file(path.join(rootB, 'features', 'b.feature'));

        (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
            u.fsPath.toLowerCase().startsWith(rootA.toLowerCase()) ? folderA : folderB;

        setSessionExecutionArgs(uriB, '--tags=@keep-b', 'behave', folderB);

        let updateCalled = false;
        let shouldUpdateThrow = false;
        const warnings: string[] = [];
        const origGetConfiguration = vscode.workspace.getConfiguration;
        const origShowWarning = vscode.window.showWarningMessage;
        const origShowInfo = vscode.window.showInformationMessage;

        (vscode.workspace as any).getConfiguration = () => ({
            update: async () => {
                updateCalled = true;
                if (shouldUpdateThrow) {
                    throw new Error('Read-only settings.json');
                }
            }
        });
        (vscode.window as any).showWarningMessage = async (msg: string) => { warnings.push(msg); };

        try {
            // 1. Secret argument + Save to Workspace -> refuses to write to settings, keeps volatile session copy only
            (vscode.window as any).showInputBox = async () => '-D api_key=sk-secret-99 --tags=@smoke';
            (vscode.window as any).showInformationMessage = async () => 'Save to Workspace';
            await runBehaveWithPrompt(uriA, undefined, mockConfigService);

            assert.strictEqual(updateCalled, false, 'Secrets must NEVER be persisted to Workspace Settings');
            assert.strictEqual(warnings.length, 1);
            assert.ok(warnings[0].includes('secret'));
            assert.deepStrictEqual(getSessionExecutionArgs(uriA, 'behave', folderA), ['-D', 'api_key=sk-secret-99', '--tags=@smoke']);

            // 2. Failed settings.update leaves existing session override and other workspaces intact
            shouldUpdateThrow = true;
            (vscode.window as any).showInputBox = async () => '--tags=@safe-save';
            (vscode.window as any).showInformationMessage = async () => 'Save to Workspace';
            await assert.rejects(
                () => runBehaveWithPrompt(uriA, undefined, mockConfigService),
                /Read-only settings\.json/
            );
            assert.strictEqual(updateCalled, true);
            assert.deepStrictEqual(getSessionExecutionArgs(uriA, 'behave', folderA), ['-D', 'api_key=sk-secret-99', '--tags=@smoke']);
            assert.deepStrictEqual(getSessionExecutionArgs(uriB, 'behave', folderB), ['--tags=@keep-b']);

            // 3. Reset to Workspace Settings clears ONLY Root A's override
            (vscode.window as any).showInputBox = async () => '--tags=@ignored';
            (vscode.window as any).showInformationMessage = async () => 'Reset to Workspace Settings';
            await runBehaveWithPrompt(uriA, undefined, mockConfigService);

            assert.strictEqual(getSessionExecutionArgs(uriA, 'behave', folderA), undefined);
            assert.deepStrictEqual(getSessionExecutionArgs(uriB, 'behave', folderB), ['--tags=@keep-b']);
        } finally {
            (vscode.workspace as any).getConfiguration = origGetConfiguration;
            (vscode.window as any).showWarningMessage = origShowWarning;
            (vscode.window as any).showInformationMessage = origShowInfo;
        }
    });

    test('Command cursor line resolution: maps 0-based cursor to exact 1-based scenario or outline row and refuses outside scenarios', async () => {
        const featureText = [
            'Feature: Checkout',                // line 1 (0-based: 0)
            '  Background:',                    // line 2 (0-based: 1)
            '    Given a cart',                 // line 3 (0-based: 2)
            '  Scenario: Plain purchase',       // line 4 (0-based: 3)
            '    When user pays',               // line 5 (0-based: 4)
            '    Then receipt is shown',        // line 6 (0-based: 5)
            '  Scenario Outline: Tiered',       // line 7 (0-based: 6)
            '    Given tier <tier>',            // line 8 (0-based: 7)
            '    Examples:',                    // line 9 (0-based: 8)
            '      | tier |',                   // line 10 (0-based: 9)
            '      | gold |',                   // line 11 (0-based: 10)
            '      | silver |'                  // line 12 (0-based: 11)
        ].join('\n');

        // Outside any scenario (Feature / Background) -> undefined (never broaden to full feature)
        assert.strictEqual(await resolveEditorScenarioLine(featureText, 0), undefined);
        assert.strictEqual(await resolveEditorScenarioLine(featureText, 2), undefined);

        // Inside plain scenario (header or step) -> 1-based scenario header line 4
        assert.strictEqual(await resolveEditorScenarioLine(featureText, 3), 4);
        assert.strictEqual(await resolveEditorScenarioLine(featureText, 4), 4);
        assert.strictEqual(await resolveEditorScenarioLine(featureText, 5), 4);

        // Inside Scenario Outline header/step -> 1-based outline header line 7
        assert.strictEqual(await resolveEditorScenarioLine(featureText, 6), 7);
        assert.strictEqual(await resolveEditorScenarioLine(featureText, 7), 7);

        // Directly on Examples data rows -> exact 1-based row line (11 and 12)
        assert.strictEqual(await resolveEditorScenarioLine(featureText, 10), 11);
        assert.strictEqual(await resolveEditorScenarioLine(featureText, 11), 12);

        // Deleted source file inside an existing workspace folder blocks runBehave and debugBehave cleanly
        const liveWsDir = path.join(tempRoot, 'deleted_source_ws');
        fs.mkdirSync(liveWsDir, { recursive: true });
        const deletedFeatureUri = vscode.Uri.file(path.join(liveWsDir, 'gone.feature'));
        (vscode.workspace as any).getWorkspaceFolder = () => ({ uri: vscode.Uri.file(liveWsDir), name: 'deleted_source_ws', index: 0 });

        const warnings: string[] = [];
        const origWarn = vscode.window.showWarningMessage;
        (vscode.window as any).showWarningMessage = async (msg: string) => { warnings.push(msg); };
        try {
            executeTaskCalledWith = undefined;
            await runBehave(deletedFeatureUri, 4, mockConfigService);
            assert.strictEqual(executeTaskCalledWith, undefined, 'Deleted source must not launch a task');
            assert.ok(warnings.some(w => w.includes('no longer exists') && w.includes('gone.feature')));

            startDebuggingCalledWith = undefined;
            const dbgStarted = await debugBehave(deletedFeatureUri, 4, mockConfigService);
            assert.strictEqual(dbgStarted, false);
            assert.strictEqual(startDebuggingCalledWith, undefined, 'Deleted source must not launch a debug session');
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            (vscode.window as any).showWarningMessage = origWarn;
        }
    });

    test('Concurrent execution policy: blocks same-project file/line overlap while allowing disjoint targets and separate roots', () => {
        const rootA = vscode.Uri.file(path.join(tempRoot, 'policy-root-a')).fsPath;
        const rootB = vscode.Uri.file(path.join(tempRoot, 'policy-root-b')).fsPath;
        const folderA: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootA), name: 'policy-root-a', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootB), name: 'policy-root-b', index: 1 };

        const authA = vscode.Uri.file(path.join(rootA, 'features', 'login.feature'));
        const billingA = vscode.Uri.file(path.join(rootA, 'features', 'billing.feature'));
        const authB = vscode.Uri.file(path.join(rootB, 'features', 'login.feature'));

        // 1. File-level run in Root A blocks both exact duplicate AND overlapping scenario-level line in the same file
        const fileResA = tryReserveExecution(authA, undefined, 'testrun', folderA);
        assert.ok(fileResA, 'Initial file-level reservation should succeed');
        assert.strictEqual(hasOverlappingExecution(authA, undefined, folderA), true);
        assert.strictEqual(hasOverlappingExecution(authA, 10, folderA), true);
        assert.strictEqual(tryReserveExecution(authA, undefined, 'testrun', folderA), undefined, 'Exact duplicate must be blocked');
        assert.strictEqual(tryReserveExecution(authA, 10, 'testrun', folderA), undefined, 'Scenario line overlapping active file run in same root must be blocked');

        // 2. Disjoint feature in same root AND identical filename in separate root remain concurrent
        const billingResA = tryReserveExecution(billingA, undefined, 'testrun', folderA);
        const fileResB = tryReserveExecution(authB, undefined, 'testrun', folderB);
        assert.ok(billingResA, 'Disjoint feature file in the same root must be allowed concurrently');
        assert.ok(fileResB, 'Identical relative filename in a separate root must be allowed concurrently');

        fileResA.release();
        billingResA.release();
        fileResB.release();
        assert.strictEqual(activeExecutions.size, 0);

        // 3. Reverse direction: active scenario-level line blocks file-level run on the same file,
        //    while a disjoint scenario line on the same file is allowed concurrently
        const line2Res = tryReserveExecution(authA, 2, 'testrun', folderA);
        assert.ok(line2Res);
        assert.strictEqual(tryReserveExecution(authA, undefined, 'testrun', folderA), undefined, 'File-level run overlapping active scenario line must be blocked');
        const line10Res = tryReserveExecution(authA, 10, 'testrun', folderA);
        assert.ok(line10Res, 'Disjoint scenario lines within the same file must be allowed concurrently');
        const line2RootB = tryReserveExecution(authB, 2, 'testrun', folderB);
        assert.ok(line2RootB, 'Identical filename and line in a separate root must be allowed concurrently');

        line2Res.release();
        // File-level run is still blocked while line 10 remains active
        assert.strictEqual(tryReserveExecution(authA, undefined, 'testrun', folderA), undefined);
        line10Res.release();
        line2RootB.release();

        // Once all overlapping reservations release, file-level run succeeds again
        const freshFileRes = tryReserveExecution(authA, undefined, 'testrun', folderA);
        assert.ok(freshFileRes);
        freshFileRes.release();
        assert.strictEqual(activeExecutions.size, 0);
    });

    test('Concurrent debug session isolation: two roots with identical relative feature path never hijack or cross-cancel each other', async () => {
        const rootA = vscode.Uri.file(path.join(tempRoot, 'dbg-root-a')).fsPath;
        const rootB = vscode.Uri.file(path.join(tempRoot, 'dbg-root-b')).fsPath;
        fs.mkdirSync(path.join(rootA, 'features'), { recursive: true });
        fs.mkdirSync(path.join(rootB, 'features'), { recursive: true });
        const uriA = vscode.Uri.file(path.join(rootA, 'features', 'login.feature'));
        const uriB = vscode.Uri.file(path.join(rootB, 'features', 'login.feature'));
        fs.writeFileSync(uriA.fsPath, 'Feature: Auth\n  Scenario: Login\n    Given ok\n');
        fs.writeFileSync(uriB.fsPath, 'Feature: Auth\n  Scenario: Login\n    Given ok\n');

        const folderA: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootA), name: 'dbg-root-a', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootB), name: 'dbg-root-b', index: 1 };

        (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
            u.fsPath.toLowerCase().startsWith(rootA.toLowerCase()) ? folderA : folderB;
        (vscode.workspace as any).asRelativePath = () => 'features/login.feature';

        const origOnStart = vscode.debug.onDidStartDebugSession;
        const origOnTerminate = vscode.debug.onDidTerminateDebugSession;
        const origStopDebugging = vscode.debug.stopDebugging;

        const startListeners = new Set<(s: vscode.DebugSession) => void>();
        const terminateListeners = new Set<(s: vscode.DebugSession) => void>();
        const startedSessions: vscode.DebugSession[] = [];
        const stoppedSessionIds: string[] = [];

        (vscode.debug as any).onDidStartDebugSession = (cb: (s: vscode.DebugSession) => void) => {
            startListeners.add(cb);
            return { dispose: () => startListeners.delete(cb) };
        };
        (vscode.debug as any).onDidTerminateDebugSession = (cb: (s: vscode.DebugSession) => void) => {
            terminateListeners.add(cb);
            return { dispose: () => terminateListeners.delete(cb) };
        };
        (vscode.debug as any).stopDebugging = async (session: vscode.DebugSession) => {
            stoppedSessionIds.push(session.id);
        };
        (vscode.debug as any).startDebugging = async (folder: vscode.WorkspaceFolder | undefined, config: vscode.DebugConfiguration) => {
            const session = {
                id: `sess-${startedSessions.length + 1}`,
                type: config.type,
                name: config.name,
                workspaceFolder: folder,
                configuration: config,
                customRequest: async () => ({}),
                getDebugProtocolBreakpoint: async () => undefined
            } as unknown as vscode.DebugSession;
            startedSessions.push(session);
            for (const cb of Array.from(startListeners)) {
                cb(session);
            }
            return true;
        };

        const ctsA = new vscode.CancellationTokenSource();
        const ctsB = new vscode.CancellationTokenSource();
        let resolvedA = false;
        let resolvedB = false;

        try {
            const promiseA = debugBehave(uriA, 2, mockConfigService, undefined, ctsA.token).then(res => {
                resolvedA = true;
                return res;
            });
            const promiseB = debugBehave(uriB, 2, mockConfigService, undefined, ctsB.token).then(res => {
                resolvedB = true;
                return res;
            });

            // Wait for both concurrent startDebugging calls to register their correlated sessions
            const waitStart = Date.now();
            while (startedSessions.length < 2 && Date.now() - waitStart < 1000) {
                await new Promise(r => setTimeout(r, 10));
            }
            assert.strictEqual(startedSessions.length, 2, 'Both roots should start independent debug sessions concurrently');
            assert.strictEqual(activeExecutions.size, 2);

            // Async fs probes in concurrent debugBehave calls may finish in either order;
            // resolve sessions by their workspaceFolder rather than arrival index.
            const sessionA = startedSessions.find(s => s.workspaceFolder === folderA);
            const sessionB = startedSessions.find(s => s.workspaceFolder === folderB);
            assert.ok(sessionA && sessionB, 'Both roots must register their own debug session');
            assert.notStrictEqual(
                sessionA!.configuration.__gherkinPowerToolsSessionId,
                sessionB!.configuration.__gherkinPowerToolsSessionId,
                'Each debug launch must receive a unique correlation token'
            );

            // Cancel ONLY session A while session B stays alive
            ctsA.cancel();
            const outcomeA = await promiseA;
            assert.strictEqual(outcomeA, true);
            assert.strictEqual(resolvedA, true);
            assert.strictEqual(resolvedB, false, 'Cancelling Debug A must NOT resolve or stop Debug B');
            assert.deepStrictEqual(stoppedSessionIds, [sessionA!.id], 'Only Debug A session should be stopped');
            assert.strictEqual(activeExecutions.size, 1, 'Debug B reservation must remain intact');

            // Terminating session A (late event) must still leave session B untouched
            for (const cb of Array.from(terminateListeners)) {
                cb(sessionA!);
            }
            await new Promise(r => setTimeout(r, 20));
            assert.strictEqual(resolvedB, false, 'Late termination of Debug A must not affect Debug B');

            // Now terminate Debug B normally
            for (const cb of Array.from(terminateListeners)) {
                cb(sessionB!);
            }
            const outcomeB = await promiseB;
            assert.strictEqual(outcomeB, true);
            assert.strictEqual(resolvedB, true);
            assert.strictEqual(activeExecutions.size, 0, 'All debug reservations must be released cleanly');
        } finally {
            ctsA.dispose();
            ctsB.dispose();
            (vscode.debug as any).onDidStartDebugSession = origOnStart;
            (vscode.debug as any).onDidTerminateDebugSession = origOnTerminate;
            (vscode.debug as any).stopDebugging = origStopDebugging;
        }
    });

    test('debugBehave rejects invalid explicit executable and promptExecutionArgs isolates pytest-bdd session args', async () => {
        const featPath = path.join(tempRoot, 'features', 'interp.feature');
        fs.mkdirSync(path.dirname(featPath), { recursive: true });
        fs.writeFileSync(featPath, 'Feature: Interp\n  Scenario: Check\n    Given a step\n', 'utf8');
        const uri = vscode.Uri.file(featPath);
        const errors: string[] = [];
        const origErr = vscode.window.showErrorMessage;
        const origInput = vscode.window.showInputBox;
        const origInfo = vscode.window.showInformationMessage;
        (vscode.window as any).showErrorMessage = async (msg: string) => {
            errors.push(msg);
            return undefined;
        };
        try {
            // 1. Invalid explicit behave.localExecutable is rejected before launching debug session
            const badCfg = {
                getConfiguration: () => ({
                    behave: {
                        localExecutable: 'python; echo pwn',
                        execution: { executable: '', arguments: [] },
                        additionalArguments: []
                    },
                    pytest: { additionalArguments: [] }
                })
            } as any;
            startDebuggingCalledWith = undefined;
            const started = await debugBehave(uri, 2, badCfg);
            assert.strictEqual(started, false);
            assert.strictEqual(startDebuggingCalledWith, undefined, 'Invalid explicit executable must block debug launch');
            assert.ok(errors.some(e => e.includes('metacharacters')));
            assert.strictEqual(activeExecutions.size, 0, 'Reservation must be released after invalid executable rejection');

            // 2. promptExecutionArgs for pytest-bdd updates pytest-bdd session args without mutating Behave args
            setSessionExecutionArgs(uri, ['--tags=@behave-only'], 'behave');
            (vscode.window as any).showInputBox = async () => '-m smoke -v';
            (vscode.window as any).showInformationMessage = async () => 'Just for this session';
            await promptExecutionArgs(uri, mockConfigService, 'pytest-bdd');
            assert.deepStrictEqual(getSessionExecutionArgs(uri, 'pytest-bdd'), ['-m', 'smoke', '-v']);
            assert.deepStrictEqual(getSessionExecutionArgs(uri, 'behave'), ['--tags=@behave-only']);
        } finally {
            (vscode.window as any).showErrorMessage = origErr;
            (vscode.window as any).showInputBox = origInput;
            (vscode.window as any).showInformationMessage = origInfo;
        }
    });
});
