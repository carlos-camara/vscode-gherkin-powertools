import * as assert from 'assert';
import * as vscode from 'vscode';
import { runBehave, runBehaveWithPrompt, parseArgsStringToVector, debugBehave, clearMemoryArgs, resolveBehaveExecutionDetails, activeExecutions } from '../../execution';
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
        
        activeExecutions.clear();
    });

    teardown(() => {
        (vscode.window as any).showInputBox = originalShowInputBox;
        (vscode.tasks as any).executeTask = originalExecuteTask;
        (vscode.extensions as any).getExtension = originalGetExtension;
        (vscode.debug as any).startDebugging = originalStartDebugging;
        (vscode.workspace as any).getWorkspaceFolder = originalWorkspaceFolder;
        (vscode.workspace as any).asRelativePath = originalAsRelativePath;
        clearMemoryArgs();
        activeExecutions.clear();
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
        
        cp.spawn = () => {
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => { killCalled = true; };
            return child; // Hangs forever until killed
        };

        const tokenSource = new vscode.CancellationTokenSource();
        
        try {
            const runPromise = runBehaveForTestRun(
                uri,
                undefined,
                mockConfigService,
                () => {},
                tokenSource.token,
                () => {}
            );

            // Cancel immediately
            tokenSource.cancel();
            
            const exitCode = await runPromise;
            assert.strictEqual(exitCode, null, 'Should return null on cancellation');
            assert.strictEqual(killCalled, true, 'Should invoke child.kill()');
        } finally {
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
});
