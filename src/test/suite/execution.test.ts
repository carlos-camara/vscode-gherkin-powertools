import * as assert from 'assert';
import * as vscode from 'vscode';
import {
    runBehave,
    runBehaveWithPrompt,
    parseArgsStringToVector,
    debugBehave,
    clearMemoryArgs,
    clearAllExecutionReservations,
    resolveBehaveExecutionDetails,
    runBehaveForTestRun,
    activeExecutions
} from '../../execution';
import { ConfigurationService } from '../../configuration';

suite('Execution Test Suite', () => {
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
                            getExecutionDetails: () => ({ execCommand: ['/custom/python'] })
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
        (vscode.workspace as any).getWorkspaceFolder = () => ({ uri: vscode.Uri.file('/workspace'), name: 'workspace', index: 0 });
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
    });

    test('resolveBehaveExecutionDetails uses Python extension active interpreter', async () => {
        const uri = vscode.Uri.file('/workspace/features/test.feature');
        const details = await resolveBehaveExecutionDetails(uri, undefined, mockConfigService);
        assert.ok(details);
        assert.strictEqual(details.executable, '/custom/python');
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

    test('resolveBehaveExecutionDetails overrides executable if localExecutable is present', async () => {
        const localExecutableConfigService = {
            getConfiguration: () => ({
                behave: {
                    execution: {
                        executable: 'behave',
                        arguments: []
                    },
                    localExecutable: '/home/user/.venv/bin/behave',
                    additionalArguments: ['--no-capture']
                }
            })
        } as unknown as ConfigurationService;
        
        const uri = vscode.Uri.file('/workspace/features/test.feature');
        const details = await resolveBehaveExecutionDetails(uri, 42, localExecutableConfigService);
        assert.ok(details);
        assert.strictEqual(details.executable, '/home/user/.venv/bin/behave');
        assert.deepStrictEqual(details.args, ['-m', 'behave', '--no-capture', './features/test.feature:42']);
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
        assert.strictEqual(execution.process, '/custom/python');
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
        (vscode.window as any).showErrorMessage = async (_msg: string, _action: string) => {
            errorMessageShown = true;
            return 'Install Python Extension';
        };
        (vscode.commands as any).executeCommand = async (cmd: string, arg: string) => {
            commandExecuted = `${cmd}:${arg}`;
        };
        
        const uri = vscode.Uri.file('/workspace/features/test.feature');
        await debugBehave(uri, undefined, mockConfigService);
        
        assert.strictEqual(startDebuggingCalledWith, undefined, 'startDebugging should NOT have been called');
        assert.strictEqual(errorMessageShown, true, 'Error message should be shown prompting installation');
        assert.strictEqual(commandExecuted, 'extension.open:ms-python.python');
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

        cp.spawn = (_exe: string, args: string[]) => {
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
                            getExecutionDetails: () => ({ execCommand: ['/custom/python'] })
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
                            getExecutionDetails: () => ({ execCommand: ['/custom/python'] })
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
        cp.spawn = () => {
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
                            getExecutionDetails: () => ({ execCommand: ['/custom/python'] })
                        }
                    }
                };
            }
            return undefined;
        };

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        let spawnCount = 0;
        cp.spawn = () => {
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
        cp.spawn = () => {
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
});
