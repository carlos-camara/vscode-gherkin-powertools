import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { GherkinTestController, extractLineFromId, getCanonicalId } from '../../testController';
import { ConfigurationService } from '../../configuration';
import {
    activeExecutions,
    clearAllExecutionReservations,
    clearMemoryArgs,
    setSessionExecutionArgs
} from '../../execution';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    buildScenarioOutlineResults,
    computeExecutionCounts,
    computeRunComparisonDelta,
    getScenarioComparisonKey,
    isTerminalRunStatus,
    isTerminalScenarioStatus,
    isTerminalStepStatus
} from '../../executionInspector/models';
import { buildInspectorSnapshot } from '../../executionInspector/inspectorPanel';

suite('GherkinTestController Test Suite', () => {
    let originalGetWorkspaceFolder: any;
    let originalShowWarningMessage: any;
    let originalChildProcessSpawn: any;
    let tempDir: string;
    let configService: ConfigurationService;
    let controller: GherkinTestController;

    setup(() => {
        originalGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        originalShowWarningMessage = vscode.window.showWarningMessage;
        originalChildProcessSpawn = require('child_process').spawn;
        (vscode.workspace as any).getWorkspaceFolder = (_uri: vscode.Uri) => { return { uri: vscode.Uri.file(tempDir), name: 'temp', index: 0 }; };
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-test-controller-'));
        const configDiagnostics = vscode.languages.createDiagnosticCollection('gherkin-configuration-test');
        const dummyLoader = { async load() { return null; } };
        configService = new ConfigurationService(configDiagnostics, dummyLoader);
        const uniqueId = `gherkin-tests-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
        const mockContext = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        controller = new GherkinTestController(mockContext, configService, uniqueId);
    });


    teardown(() => {
        (vscode.workspace as any).getWorkspaceFolder = originalGetWorkspaceFolder;
        (vscode.window as any).showWarningMessage = originalShowWarningMessage;
        require('child_process').spawn = originalChildProcessSpawn;
        clearAllExecutionReservations();

        controller.dispose();
        try {
            fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
            // Ignore
        }
    });

    test('Initializes correctly and creates TestController', () => {
        assert.ok(controller);
        // We can't easily access the private controller property to check items,
        // but we can verify it doesn't throw on initialization.
    });

    test('extractLineFromId extracts correctly from regular and exception nodes', () => {
        // Regular scenario ID
        assert.strictEqual(extractLineFromId('file:///test.feature#scenario:10'), 10);
        // Exception node ID (suffix #error:X)
        assert.strictEqual(extractLineFromId('file:///test.feature#scenario:42#error:1'), 42);
        // Other structures
        assert.strictEqual(extractLineFromId('file:///test.feature#rule:10'), undefined);
        assert.strictEqual(extractLineFromId('file:///test.feature'), undefined);
        // Example ID
        assert.strictEqual(extractLineFromId('file:///test.feature#scenario:20#example:22'), 20);
    });

    test('Parses Gherkin features into TestItems', async () => {
        const featureUri = vscode.Uri.file(path.join(tempDir, 'sample.feature'));
        fs.writeFileSync(featureUri.fsPath, `
Feature: Sample Feature
  Scenario: First scenario
    Given a step
`);

        // We simulate the file watcher event by calling the private method through cast
        const testControllerPrivate = controller as any;
        const fileItem = testControllerPrivate.getOrCreateFile(featureUri);

        await testControllerPrivate.parseTestsInFileContents(fileItem);

        // Assertions on the generated TestItems
        assert.strictEqual(fileItem.children.size, 1);

        let featureItem: vscode.TestItem | undefined;
        fileItem.children.forEach((item: vscode.TestItem) => {
            featureItem = item;
        });

        assert.ok(featureItem);
        assert.strictEqual(featureItem!.label, 'Sample Feature');
        assert.strictEqual(featureItem!.children.size, 1);

        let scenarioItem: vscode.TestItem | undefined;
        featureItem!.children.forEach((item: vscode.TestItem) => {
            scenarioItem = item;
        });

        assert.ok(scenarioItem);
        assert.strictEqual(scenarioItem!.label, 'First scenario');
    });

    test('Parses Rules and nested Scenarios correctly', async () => {
        const featureUri = vscode.Uri.file(path.join(tempDir, 'rules.feature'));
        fs.writeFileSync(featureUri.fsPath, `
Feature: Rules Feature
  Rule: A business rule
    Scenario: Rule scenario
      Given a step
`);

        const testControllerPrivate = controller as any;
        const fileItem = testControllerPrivate.getOrCreateFile(featureUri);

        await testControllerPrivate.parseTestsInFileContents(fileItem);

        let featureItem: vscode.TestItem | undefined;
        fileItem.children.forEach((item: vscode.TestItem) => { featureItem = item; });

        assert.strictEqual(featureItem!.children.size, 1);
        let ruleItem: vscode.TestItem | undefined;
        featureItem!.children.forEach((item: vscode.TestItem) => { ruleItem = item; });

        assert.ok(ruleItem);
        assert.strictEqual(ruleItem!.label, 'A business rule');
        assert.strictEqual(ruleItem!.children.size, 1);

        let scenarioItem: vscode.TestItem | undefined;
        ruleItem!.children.forEach((item: vscode.TestItem) => { scenarioItem = item; });

        assert.strictEqual(scenarioItem!.label, 'Rule scenario');
    });

    test('Parses Scenario Outline and Examples rows into TestItems', async () => {
        const featureUri = vscode.Uri.file(path.join(tempDir, 'outline.feature'));
        fs.writeFileSync(featureUri.fsPath, `
Feature: Outline Feature
  Scenario Outline: Outline scenario
    Given a step with <arg>
    Examples:
      | arg |
      | 1   |
      | 2   |
`);

        const testControllerPrivate = controller as any;
        const fileItem = testControllerPrivate.getOrCreateFile(featureUri);

        await testControllerPrivate.parseTestsInFileContents(fileItem);

        let featureItem: vscode.TestItem | undefined;
        fileItem.children.forEach((item: vscode.TestItem) => { featureItem = item; });

        assert.ok(featureItem);
        assert.strictEqual(featureItem!.children.size, 1);

        let scenarioOutlineItem: vscode.TestItem | undefined;
        featureItem!.children.forEach((item: vscode.TestItem) => { scenarioOutlineItem = item; });

        assert.ok(scenarioOutlineItem);
        assert.strictEqual(scenarioOutlineItem!.label, 'Outline scenario');

        // Check that the two Example rows are parsed as children
        assert.strictEqual(scenarioOutlineItem!.children.size, 2);

        const exampleItems: vscode.TestItem[] = [];
        scenarioOutlineItem!.children.forEach((item: vscode.TestItem) => { exampleItems.push(item); });

        assert.strictEqual(exampleItems[0].label, 'arg=1');
        assert.strictEqual(exampleItems[0].id, `${getCanonicalId(featureUri)}#scenario:7`);

        assert.strictEqual(exampleItems[1].label, 'arg=2');
        assert.strictEqual(exampleItems[1].id, `${getCanonicalId(featureUri)}#scenario:8`);
    });

    test('Groups multiple or named Examples tables under intermediate Examples nodes with inherited tags', async () => {
        const featureUri = vscode.Uri.file(path.join(tempDir, 'grouped_outline.feature'));
        fs.writeFileSync(featureUri.fsPath, [
            '@suite',
            'Feature: Grouped Outline Feature',
            '  @outline',
            '  Scenario Outline: Multi dataset outline',
            '    Given value <arg>',
            '',
            '    @books',
            '    Examples: Books',
            '      | arg |',
            '      | 1   |',
            '      | 2   |',
            '',
            '    @merch',
            '    Examples: Merchandise',
            '      | arg |',
            '      | 3   |'
        ].join('\n'));

        const testControllerPrivate = controller as any;
        const fileItem = testControllerPrivate.getOrCreateFile(featureUri);
        await testControllerPrivate.parseTestsInFileContents(fileItem);

        let featureItem: vscode.TestItem | undefined;
        fileItem.children.forEach((item: vscode.TestItem) => { featureItem = item; });
        assert.ok(featureItem);

        let outlineItem: vscode.TestItem | undefined;
        featureItem!.children.forEach((item: vscode.TestItem) => { outlineItem = item; });
        assert.ok(outlineItem);
        assert.strictEqual(outlineItem!.children.size, 2, 'Should create 2 intermediate Examples group nodes');

        const groupItems: vscode.TestItem[] = [];
        outlineItem!.children.forEach((item: vscode.TestItem) => { groupItems.push(item); });

        assert.strictEqual(groupItems[0].label, 'Books');
        assert.strictEqual(groupItems[0].description, 'Examples');
        assert.ok(groupItems[0].id.includes('#examples:'));
        assert.deepStrictEqual(
            groupItems[0].tags.map(t => t.id),
            ['@suite', '@outline', '@books']
        );
        assert.strictEqual(groupItems[0].children.size, 2);

        assert.strictEqual(groupItems[1].label, 'Merchandise');
        assert.strictEqual(groupItems[1].description, 'Examples');
        assert.deepStrictEqual(
            groupItems[1].tags.map(t => t.id),
            ['@suite', '@outline', '@merch']
        );
        assert.strictEqual(groupItems[1].children.size, 1);
    });
    test('Binds to WorkspaceEventBus correctly', () => {
        const { WorkspaceEventBus } = require('../../eventBus');
        const eventBus = new WorkspaceEventBus();
        controller.setEventBus(eventBus);

        const testControllerPrivate = controller as any;
        const testUri = vscode.Uri.file(path.join(tempDir, 'event.feature'));
        eventBus.publish({ type: 'featureFileCreated', uri: testUri });

        const fileItem = testControllerPrivate.controller.items.get(getCanonicalId(testUri));
        assert.ok(fileItem, 'Item should be created on featureFileCreated event');

        eventBus.dispose();
    });

    test('Live Step Tracking and Context Snapshot processing', async () => {
        const featureUri = vscode.Uri.file(path.join(tempDir, 'run.feature'));
        fs.writeFileSync(featureUri.fsPath, `
Feature: Run Feature
  Scenario: Run scenario
    Given a step
`);

        const testControllerPrivate = controller as any;
        const fileItem = testControllerPrivate.getOrCreateFile(featureUri);
        await testControllerPrivate.parseTestsInFileContents(fileItem);

        // Mock vscode.window.visibleTextEditors
        const originalVisibleEditors = vscode.window.visibleTextEditors;
        let decorationsSet: vscode.Range[][] = [];
        Object.defineProperty(vscode.window, 'visibleTextEditors', {
            get: () => [{
                document: { uri: featureUri },
                setDecorations: (_decorationType: any, ranges: vscode.Range[]) => {
                    decorationsSet.push(ranges);
                }
            }]
        });

        // Mock child_process.spawn to simulate Behave events
        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};

            // Simulate Behave NDJSON stream
            setTimeout(() => {
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT: {"event": "scenario", "data": {"line": 3, "name": "Run scenario"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT: {"event": "step_start", "data": {"line": 4}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT: {"event": "step", "data": {"status": "passed", "duration": 0.1}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT: {"event": "scenario_result", "data": {"status": "passed", "line": 3, "context_snapshot": {"foo": "bar"}}}\n'));
                child.emit('close', 0);
            }, 10);

            return child;
        };

        try {
            // Trigger test run
            const request = new vscode.TestRunRequest([fileItem]);
            const tokenSource = new vscode.CancellationTokenSource();

            await testControllerPrivate.runHandler(request, tokenSource.token, 'run');

            // Verify Live Step Tracking called setDecorations with the correct line (line 4 is 0-indexed as 3)
            assert.ok(decorationsSet.length > 0, 'setDecorations should have been called');
            assert.strictEqual(decorationsSet[0].length, 1);
            assert.strictEqual(decorationsSet[0][0].start.line, 3);
        } finally {
            Object.defineProperty(vscode.window, 'visibleTextEditors', {
                get: () => originalVisibleEditors
            });
            cp.spawn = originalSpawn;
        }
    });

    test('Handles Step Failure and Error Location processing', async () => {
        const featureUri = vscode.Uri.file(path.join(tempDir, 'fail.feature'));
        fs.writeFileSync(featureUri.fsPath, `
Feature: Fail Feature
  Scenario: Fail scenario
    Given a failing step
`);

        const testControllerPrivate = controller as any;
        const fileItem = testControllerPrivate.getOrCreateFile(featureUri);
        await testControllerPrivate.parseTestsInFileContents(fileItem);

        // Mock child_process.spawn to simulate Behave events
        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};

            setTimeout(() => {
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT: {"event": "scenario", "data": {"line": 3, "name": "Fail scenario"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT: {"event": "step", "data": {"status": "failed", "error_message": "AssertionError", "error_file": "steps.py", "error_line": 10}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT: {"event": "scenario_result", "data": {"status": "failed", "line": 3}}\n'));
                child.emit('close', 1);
            }, 10);

            return child;
        };

        try {
            const request = new vscode.TestRunRequest([fileItem]);
            const tokenSource = new vscode.CancellationTokenSource();

            await testControllerPrivate.runHandler(request, tokenSource.token, 'run');

            let scenarioItem: vscode.TestItem | undefined;
            const findScenario = (node: vscode.TestItem) => {
                if (node.label.includes('Fail scenario')) {
                    scenarioItem = node;
                }
                node.children.forEach(findScenario);
            };
            findScenario(fileItem);
            assert.ok(scenarioItem, 'Should find Fail scenario');

            // Should have created an error child item without a duplicate gutter range
            let errorChild: vscode.TestItem | undefined;
            scenarioItem.children.forEach((child: vscode.TestItem) => {
                if (child.id.includes('#error:')) {
                    errorChild = child;
                }
            });
            assert.ok(errorChild, 'Should have created an error child item');
            assert.strictEqual(
                errorChild.range,
                undefined,
                'Synthetic #error: child should omit range so VS Code does not render a duplicate gutter icon'
            );

            // Re-running the synthetic #error: child directly must unwrap to its parent scenario
            let rerunSpawnCount = 0;
            cp.spawn = (cmd: string, args?: string[], opts?: any) => {
                if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                    return originalSpawn(cmd, args, opts);
                }
                rerunSpawnCount++;
                const EventEmitter = require('events');
                const child: any = new EventEmitter();
                child.stdout = new EventEmitter();
                child.stderr = new EventEmitter();
                child.kill = () => {};

                setTimeout(() => {
                    child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT: {"event": "scenario", "data": {"line": 3, "name": "Fail scenario"}}\n'));
                    child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT: {"event": "scenario_result", "data": {"status": "passed", "line": 3}}\n'));
                    child.emit('close', 0);
                }, 10);

                return child;
            };

            const rerunRequest = new vscode.TestRunRequest([errorChild]);
            const rerunTokenSource = new vscode.CancellationTokenSource();
            await testControllerPrivate.runHandler(rerunRequest, rerunTokenSource.token, 'run');

            assert.strictEqual(rerunSpawnCount, 1, 'Re-running #error: child should execute its parent scenario');
            let remainingErrorChild = false;
            scenarioItem.children.forEach((child: vscode.TestItem) => {
                if (child.id.includes('#error:')) {
                    remainingErrorChild = true;
                }
            });
            assert.strictEqual(remainingErrorChild, false, 'Stale #error: child should be cleared after passing re-run');
        } finally {
            cp.spawn = originalSpawn;
        }
    });

    test('Handles Behave error exit with no processed items', async () => {
        const featureUri = vscode.Uri.file(path.join(tempDir, 'error.feature'));
        fs.writeFileSync(featureUri.fsPath, `
Feature: Error Feature
  Scenario: Error scenario
    Given a step
`);

        const testControllerPrivate = controller as any;
        const fileItem = testControllerPrivate.getOrCreateFile(featureUri);
        await testControllerPrivate.parseTestsInFileContents(fileItem);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};

            setTimeout(() => {
                child.stdout.emit('data', Buffer.from('Some catastrophic failure\n'));
                child.emit('close', 1);
            }, 10);

            return child;
        };

        try {
            const request = new vscode.TestRunRequest([fileItem]);
            const tokenSource = new vscode.CancellationTokenSource();

            // Mock test run to capture failed() calls
            let failedCalled = false;
            let failedMessage = '';
            const originalCreateTestRun = testControllerPrivate.controller.createTestRun;
            testControllerPrivate.controller.createTestRun = (req: any) => {
                const run = originalCreateTestRun.call(testControllerPrivate.controller, req);
                run.failed = (_item: any, msg: any) => {
                    failedCalled = true;
                    if (msg instanceof vscode.TestMessage) {
                        failedMessage = (msg.message as vscode.MarkdownString).value;
                    }
                };
                return run;
            };

            await testControllerPrivate.runHandler(request, tokenSource.token, 'run');

            assert.strictEqual(failedCalled, true, 'run.failed should have been called');
            assert.ok(failedMessage.includes('Behave exited with code 1'), 'Message should indicate exit code');
            assert.ok(failedMessage.includes('Some catastrophic failure'), 'Message should include output');

            testControllerPrivate.controller.createTestRun = originalCreateTestRun;
        } finally {
            cp.spawn = originalSpawn;
        }
    });

    test('Marks unprocessed items as skipped', async () => {
        const featureUri = vscode.Uri.file(path.join(tempDir, 'skip.feature'));
        fs.writeFileSync(featureUri.fsPath, `
Feature: Skip Feature
  Scenario: Scenario 1
    Given step 1
  Scenario: Scenario 2
    Given step 2
`);

        const testControllerPrivate = controller as any;
        const fileItem = testControllerPrivate.getOrCreateFile(featureUri);
        await testControllerPrivate.parseTestsInFileContents(fileItem);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};

            setTimeout(() => {
                // Only process Scenario 1
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT: {"event": "scenario", "data": {"line": 3, "name": "Scenario 1"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT: {"event": "scenario_result", "data": {"status": "passed", "line": 3}}\n'));
                child.emit('close', 0);
            }, 10);

            return child;
        };

        try {
            const request = new vscode.TestRunRequest([fileItem]);
            const tokenSource = new vscode.CancellationTokenSource();

            let skippedCalled = false;
            let skippedItemLabel = '';
            const originalCreateTestRun = testControllerPrivate.controller.createTestRun;
            testControllerPrivate.controller.createTestRun = (req: any) => {
                const run = originalCreateTestRun.call(testControllerPrivate.controller, req);
                run.skipped = (item: any) => {
                    skippedCalled = true;
                    skippedItemLabel = item.label;
                };
                return run;
            };

            await testControllerPrivate.runHandler(request, tokenSource.token, 'run');

            assert.strictEqual(skippedCalled, true, 'run.skipped should have been called');
            assert.ok(skippedItemLabel.includes('Scenario 2'), 'Scenario 2 should be skipped because it was unprocessed');

            testControllerPrivate.controller.createTestRun = originalCreateTestRun;
        } finally {
            cp.spawn = originalSpawn;
        }
    });

    test('resolveHandler without item discovers workspace files', async () => {
        // Mock workspace findFiles
        const originalFindFiles = vscode.workspace.findFiles;
        const originalWorkspaceFolders = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders');
        let findFilesCalled = false;

        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            get: () => [{ uri: vscode.Uri.file('/tmp'), name: 'tmp', index: 0 }]
        });

        vscode.workspace.findFiles = async (pattern: any) => {
            const p = typeof pattern === 'string' ? pattern : pattern.pattern;
            if (p === '**/*.feature') {
                findFilesCalled = true;
                return [vscode.Uri.file(path.join(tempDir, 'resolve.feature'))];
            }
            return [];
        };

        const testControllerPrivate = controller as any;
        // Mock parseTestsInFileContents so it doesn't fail trying to read a non-existent file
        testControllerPrivate.parseTestsInFileContents = async () => {};

        try {
            await testControllerPrivate.controller.resolveHandler();
            assert.strictEqual(findFilesCalled, true, 'Should have searched for .feature files');

            // It should have created the file item
            const fileItem = testControllerPrivate.controller.items.get(getCanonicalId(vscode.Uri.file(path.join(tempDir, 'resolve.feature'))));
            assert.ok(fileItem, 'File item should have been created');
        } finally {
            vscode.workspace.findFiles = originalFindFiles;
            if (originalWorkspaceFolders) {
                Object.defineProperty(vscode.workspace, 'workspaceFolders', originalWorkspaceFolders);
            }
        }
    });

    test('resolveHandler with item parses the file', async () => {
        const testControllerPrivate = controller as any;
        let parseCalled = false;
        testControllerPrivate.parseTestsInFileContents = async (_item: vscode.TestItem) => {
            parseCalled = true;
        };

        const mockItem = { uri: vscode.Uri.file('mock.feature') } as vscode.TestItem;
        await testControllerPrivate.controller.resolveHandler(mockItem);

        assert.strictEqual(parseCalled, true, 'Should have called parseTestsInFileContents');
    });

    test('runHandler in debug mode starts debugger', async () => {
        const featureUri = vscode.Uri.file(path.join(tempDir, 'debug.feature'));
        fs.writeFileSync(featureUri.fsPath, `
Feature: Debug Feature
  Scenario: Debug scenario
    Given a step
`);

        const testControllerPrivate = controller as any;
        const fileItem = testControllerPrivate.getOrCreateFile(featureUri);
        await testControllerPrivate.parseTestsInFileContents(fileItem);

        // Mock vscode.commands.executeCommand to intercept debug commands
        const originalExecuteCommand = vscode.commands.executeCommand;
        let executeCommandCalled = false;
        let executeCommandArgs: any[] = [];
        vscode.commands.executeCommand = async <T = unknown>(command: string, ...args: any[]): Promise<T> => {
            if (command === 'gherkinPowerTools.debugFeature' || command === 'gherkinPowerTools.debugScenario') {
                executeCommandCalled = true;
                executeCommandArgs = args;
                return undefined as unknown as T;
            }
            return originalExecuteCommand<T>(command, ...args);
        };

        const originalCreateTestRun = testControllerPrivate.controller.createTestRun;
        let endCalled = false;
        testControllerPrivate.controller.createTestRun = (req: any) => {
            const run = originalCreateTestRun.call(testControllerPrivate.controller, req);
            run.end = () => { endCalled = true; };
            return run;
        };

        try {
            const request = new vscode.TestRunRequest([fileItem]);
            const tokenSource = new vscode.CancellationTokenSource();

            await testControllerPrivate.runHandler(request, tokenSource.token, 'debug');

            assert.strictEqual(executeCommandCalled, true, 'debug command should have been called');
            assert.ok(executeCommandArgs[0], 'Should have passed uri to debug command');
            assert.strictEqual(endCalled, false, 'Run should not have been created or ended in debug mode');

            testControllerPrivate.controller.createTestRun = originalCreateTestRun;
        } finally {
            vscode.commands.executeCommand = originalExecuteCommand;
        }
    });

    test('Collects only leaf executable test cases and refuses to broaden rerunTarget scope', async () => {
        const featureUri = vscode.Uri.file(path.join(tempDir, 'inspector_leaves.feature'));
        fs.writeFileSync(featureUri.fsPath, [
            'Feature: Inspector Leaves',
            '  Scenario: Plain scenario',
            '    Given step one',
            '  Scenario Outline: Outline case',
            '    Given value <x>',
            '    Examples:',
            '      | x |',
            '      | a |',
            '      | b |'
        ].join('\n'));

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-ei-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const inspectorController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        try {
            const priv = inspectorController as any;
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);

            const leaves: vscode.TestItem[] = priv.collectExecutableLeafItems([fileItem]);
            // 1 plain scenario + 2 outline example rows = 3 executable cases (containers excluded)
            assert.strictEqual(leaves.length, 3);
            const descriptors = leaves.map((item: vscode.TestItem) => priv.describeExecutableItem(item));
            assert.strictEqual(descriptors[0].isOutlineExample, false);
            assert.strictEqual(descriptors[0].scenarioName, 'Plain scenario');
            assert.strictEqual(descriptors[1].isOutlineExample, true);
            assert.strictEqual(descriptors[1].scenarioName, 'Outline case');
            assert.strictEqual(descriptors[1].exampleLabel, 'x=a');
            assert.strictEqual(descriptors[2].isOutlineExample, true);
            assert.strictEqual(descriptors[2].exampleLabel, 'x=b');

            // Refuses to broaden scope when an exact line target does not exist
            const res = await inspectorController.rerunTarget(featureUri, 999);
            assert.strictEqual(res.executed, false);
            assert.ok(res.reason && res.reason.includes('999'));
        } finally {
            inspectorController.dispose();
            store.dispose();
        }
    });

    test('Lifecycle integration: normal success reconciles native Testing and Execution Inspector identically', async () => {
        const featureUri = vscode.Uri.file(path.join(tempDir, 'lifecycle_success.feature'));
        fs.writeFileSync(featureUri.fsPath, [
            'Feature: Normal Success',
            '  Scenario: First passes',
            '    Given step one',
            '  Scenario: Second passes',
            '    Given step two'
        ].join('\n'));

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-lc-ok-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const lcController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setTimeout(() => {
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"First passes"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step_start","data":{"line":3,"keyword":"Given","name":"step one"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":3,"keyword":"Given","name":"step one","status":"passed","duration":0.02}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":4,"name":"Second passes"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step_start","data":{"line":5,"keyword":"Given","name":"step two"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":5,"keyword":"Given","name":"step two","status":"passed","duration":0.03}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":4,"status":"passed"}}\n'));
                child.emit('close', 0);
            }, 10);
            return child;
        };

        try {
            const priv = lcController as any;
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);

            const nativeOutcomes: Array<{ id: string; outcome: string }> = [];
            let endCount = 0;
            const origCreate = priv.controller.createTestRun;
            priv.controller.createTestRun = (req: any) => {
                const run = origCreate.call(priv.controller, req);
                run.passed = (it: vscode.TestItem) => { nativeOutcomes.push({ id: it.id, outcome: 'passed' }); };
                run.failed = (it: vscode.TestItem) => { nativeOutcomes.push({ id: it.id, outcome: 'failed' }); };
                run.errored = (it: vscode.TestItem) => { nativeOutcomes.push({ id: it.id, outcome: 'errored' }); };
                run.skipped = (it: vscode.TestItem) => { nativeOutcomes.push({ id: it.id, outcome: 'skipped' }); };
                run.end = () => { endCount++; };
                return run;
            };

            const cts = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts.token, 'run');
            cts.dispose();

            assert.strictEqual(endCount, 1, 'Native TestRun.end() must be called exactly once');
            assert.strictEqual(nativeOutcomes.filter(o => o.outcome === 'passed').length, 2);

            const run = store.getLatestRun()!;
            assert.ok(run);
            assert.strictEqual(run.status, 'passed');
            assert.strictEqual(isTerminalRunStatus(run.status), true);
            assert.strictEqual(run.lateDiagnostics, undefined);
            assert.strictEqual(run.scenarios.every(s => isTerminalScenarioStatus(s.status) && s.steps.every(st => isTerminalStepStatus(st.status))), true);

            const counts = computeExecutionCounts(run);
            assert.strictEqual(counts.passed, 2);
            assert.strictEqual(counts.failed, 0);
            assert.strictEqual(counts.running, 0);
            assert.strictEqual(counts.pending, 0);
            assert.strictEqual(counts.completed, 2);
        } finally {
            cp.spawn = originalSpawn;
            lcController.dispose();
            store.dispose();
        }
    });

    test('Lifecycle integration: cancel followed by late non-zero exit preserves cancelled in both native Testing and Inspector', async () => {
        const featureUri = vscode.Uri.file(path.join(tempDir, 'lifecycle_cancel_err.feature'));
        fs.writeFileSync(featureUri.fsPath, [
            'Feature: Cancel Race',
            '  Scenario: Running when cancelled',
            '    Given a slow step',
            '  Scenario: Pending when cancelled',
            '    Given another step'
        ].join('\n'));

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-lc-cancel-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const lcController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const cts = new vscode.CancellationTokenSource();

        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {
                // Simulate late error output + non-zero close event arriving right after kill
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"failed","error_message":"Killed"}}\n'));
                child.stderr.emit('data', Buffer.from('Terminated by signal\n'));
                child.emit('close', 1);
            };
            setTimeout(() => {
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Running when cancelled"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step_start","data":{"line":3,"keyword":"Given","name":"a slow step"}}\n'));
                cts.cancel();
            }, 10);
            return child;
        };

        try {
            const priv = lcController as any;
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);

            const nativeOutcomes: Array<{ id: string; outcome: string }> = [];
            let endCount = 0;
            const origCreate = priv.controller.createTestRun;
            priv.controller.createTestRun = (req: any) => {
                const run = origCreate.call(priv.controller, req);
                run.passed = (it: vscode.TestItem) => { nativeOutcomes.push({ id: it.id, outcome: 'passed' }); };
                run.failed = (it: vscode.TestItem) => { nativeOutcomes.push({ id: it.id, outcome: 'failed' }); };
                run.errored = (it: vscode.TestItem) => { nativeOutcomes.push({ id: it.id, outcome: 'errored' }); };
                run.skipped = (it: vscode.TestItem) => { nativeOutcomes.push({ id: it.id, outcome: 'skipped' }); };
                run.end = () => { endCount++; };
                return run;
            };

            await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts.token, 'run');

            assert.strictEqual(endCount, 1);
            assert.strictEqual(
                nativeOutcomes.some(o => o.outcome === 'failed' || o.outcome === 'errored'),
                false,
                'Native TestRun must never mark items failed/errored after cancellation'
            );

            const run = store.getLatestRun()!;
            assert.strictEqual(run.status, 'cancelled', 'Inspector must preserve cancelled status against late exit code 1');
            assert.strictEqual(run.processError, undefined);
            assert.strictEqual(run.scenarios.every(s => s.status === 'cancelled'), true);
            assert.strictEqual(run.scenarios[0].steps[0].status, 'cancelled');
            assert.ok(run.lateDiagnostics && run.lateDiagnostics.length >= 1, 'Late post-cancel event must be recorded separately');

            const counts = computeExecutionCounts(run);
            assert.strictEqual(counts.running, 0);
            assert.strictEqual(counts.pending, 0);
            assert.strictEqual(counts.cancelled, 2);
            assert.strictEqual(counts.completed, 2);
        } finally {
            cts.dispose();
            cp.spawn = originalSpawn;
            lcController.dispose();
            store.dispose();
        }
    });

    test('Lifecycle integration: process dies mid-step marks active scenario/step errored and remaining scenarios not_executed', async () => {
        const featureUri = vscode.Uri.file(path.join(tempDir, 'lifecycle_crash_midstep.feature'));
        fs.writeFileSync(featureUri.fsPath, [
            'Feature: Mid-Step Crash',
            '  Scenario: Passes first',
            '    Given ok step',
            '  Scenario: Crashes mid-step',
            '    Given first ok step',
            '    When process crashes here',
            '  Scenario: Never reached',
            '    Given unreached step'
        ].join('\n'));

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-lc-crash-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const lcController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setTimeout(() => {
                // Scenario 1 passes
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Passes first"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":3,"keyword":"Given","name":"ok step","status":"passed","duration":0.01}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
                // Scenario 2 starts step 1 (passes) and step 2 (in-flight), then process crashes with exit code 139
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":4,"name":"Crashes mid-step"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":5,"keyword":"Given","name":"first ok step","status":"passed","duration":0.01}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step_start","data":{"line":6,"keyword":"When","name":"process crashes here"}}\n'));
                child.stderr.emit('data', Buffer.from('Fatal Python error: Segmentation fault\n'));
                child.emit('close', 139);
            }, 10);
            return child;
        };

        try {
            const priv = lcController as any;
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);

            const nativeByLabel = new Map<string, string>();
            const origCreate = priv.controller.createTestRun;
            priv.controller.createTestRun = (req: any) => {
                const run = origCreate.call(priv.controller, req);
                run.passed = (it: vscode.TestItem) => { nativeByLabel.set(it.label, 'passed'); };
                run.failed = (it: vscode.TestItem) => { nativeByLabel.set(it.label, 'failed'); };
                run.errored = (it: vscode.TestItem) => { nativeByLabel.set(it.label, 'errored'); };
                run.skipped = (it: vscode.TestItem) => { nativeByLabel.set(it.label, 'skipped'); };
                run.end = () => {};
                return run;
            };

            const cts = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts.token, 'run');
            cts.dispose();

            // Native Testing agreement
            assert.strictEqual(nativeByLabel.get('Passes first'), 'passed');
            assert.strictEqual(nativeByLabel.get('Crashes mid-step'), 'errored');
            assert.strictEqual(nativeByLabel.get('Never reached'), 'skipped');

            // Inspector agreement & zero active children
            const run = store.getLatestRun()!;
            assert.strictEqual(run.status, 'failed');
            assert.strictEqual(run.scenarios[0].status, 'passed');
            assert.strictEqual(run.scenarios[1].status, 'errored');
            assert.strictEqual(run.scenarios[1].steps[0].status, 'passed');
            assert.strictEqual(run.scenarios[1].steps[1].status, 'errored');
            assert.strictEqual(run.scenarios[2].status, 'not_executed');

            const counts = computeExecutionCounts(run);
            assert.strictEqual(counts.passed, 1);
            assert.strictEqual(counts.errored, 1);
            assert.strictEqual(counts.notExecuted, 1);
            assert.strictEqual(counts.skipped, 0);
            assert.strictEqual(counts.running, 0);
            assert.strictEqual(counts.pending, 0);
            assert.strictEqual(counts.completed, 3);
        } finally {
            cp.spawn = originalSpawn;
            lcController.dispose();
            store.dispose();
        }
    });

    test('Lifecycle integration: pending Scenario Outline examples, duplicate finish, and out-of-order events reconcile cleanly', async () => {
        const featureUri = vscode.Uri.file(path.join(tempDir, 'lifecycle_outline_dup_ooo.feature'));
        fs.writeFileSync(featureUri.fsPath, [
            'Feature: Outline Edge Cases',
            '  Scenario Outline: Parameterized',
            '    Given value <v>',
            '    Examples:',
            '      | v |',
            '      | 1 |',
            '      | 2 |',
            '      | 3 |'
        ].join('\n'));

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-lc-ex-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const lcController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setTimeout(() => {
                // Row 1 (line 6): passes, then receives a duplicate conflicting failed result + late out-of-order step
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":6,"name":"Parameterized"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":3,"keyword":"Given","name":"value 1","status":"passed","duration":0.01}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":6,"status":"passed"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":6,"status":"failed","error_message":"Duplicate conflict"}}\n'));
                // Row 2 (line 7): explicitly skipped by runner
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":7,"name":"Parameterized"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":7,"status":"skipped","skip_reason":"@skip"}}\n'));
                // Row 3 (line 8): never reached (remains pending when Behave exits 0)
                child.emit('close', 0);
            }, 10);
            return child;
        };

        try {
            const priv = lcController as any;
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);

            const nativeCalls: Array<{ label: string; outcome: string }> = [];
            const origCreate = priv.controller.createTestRun;
            priv.controller.createTestRun = (req: any) => {
                const run = origCreate.call(priv.controller, req);
                run.passed = (it: vscode.TestItem) => { nativeCalls.push({ label: it.label, outcome: 'passed' }); };
                run.failed = (it: vscode.TestItem) => { nativeCalls.push({ label: it.label, outcome: 'failed' }); };
                run.errored = (it: vscode.TestItem) => { nativeCalls.push({ label: it.label, outcome: 'errored' }); };
                run.skipped = (it: vscode.TestItem) => { nativeCalls.push({ label: it.label, outcome: 'skipped' }); };
                run.end = () => {};
                return run;
            };

            const cts = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts.token, 'run');
            cts.dispose();

            // Row 1 must only be finalized once as 'passed' in native Testing (duplicate 'failed' ignored)
            const row1Native = nativeCalls.filter(c => c.label === 'v=1');
            assert.deepStrictEqual(row1Native, [{ label: 'v=1', outcome: 'passed' }]);
            assert.ok(nativeCalls.some(c => c.label === 'v=2' && c.outcome === 'skipped'));
            assert.ok(nativeCalls.some(c => c.label === 'v=3' && c.outcome === 'skipped'));

            const run = store.getLatestRun()!;
            assert.strictEqual(run.status, 'passed');
            assert.strictEqual(run.scenarios[0].status, 'passed');
            assert.strictEqual(run.scenarios[1].status, 'skipped');
            assert.strictEqual(run.scenarios[1].skipReason, '@skip');
            assert.strictEqual(run.scenarios[2].status, 'not_executed');

            const counts = computeExecutionCounts(run);
            assert.strictEqual(counts.passed, 1);
            assert.strictEqual(counts.skipped, 1);
            assert.strictEqual(counts.notExecuted, 1);
            assert.strictEqual(counts.pending, 0);
            assert.strictEqual(counts.running, 0);
            assert.strictEqual(counts.completed, 3);
            assert.strictEqual(counts.totalSelected, 3);
        } finally {
            cp.spawn = originalSpawn;
            lcController.dispose();
            store.dispose();
        }
    });

    test('Concurrency integration: simultaneous native TestRun requests for same target spawn one process, while separate roots run concurrently', async () => {
        clearAllExecutionReservations();
        const rootA = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-root-a-'));
        const rootB = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-root-b-'));
        const featA = vscode.Uri.file(path.join(rootA, 'auth.feature'));
        const featB = vscode.Uri.file(path.join(rootB, 'auth.feature'));
        fs.writeFileSync(featA.fsPath, 'Feature: Root A\n  Scenario: Login A\n    Given ok\n');
        fs.writeFileSync(featB.fsPath, 'Feature: Root B\n  Scenario: Login B\n    Given ok\n');

        const prevGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) => {
            if (u.fsPath.startsWith(rootA)) {
                return { uri: vscode.Uri.file(rootA), name: 'root-a', index: 0 };
            }
            return { uri: vscode.Uri.file(rootB), name: 'root-b', index: 1 };
        };

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-conc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const concController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const spawned: Array<{ cwd: string; child: any }> = [];
        cp.spawn = (exe: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(exe, args, opts);
            }
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            spawned.push({ cwd: opts?.cwd || '', child });
            return child;
        };

        const warnings: string[] = [];
        const originalWarn = vscode.window.showWarningMessage;
        (vscode.window as any).showWarningMessage = async (msg: string) => { warnings.push(msg); };

        try {
            const priv = concController as any;
            const fileItemA = priv.getOrCreateFile(featA);
            const fileItemB = priv.getOrCreateFile(featB);
            await priv.parseTestsInFileContents(fileItemA);
            await priv.parseTestsInFileContents(fileItemB);

            const ctsA1 = new vscode.CancellationTokenSource();
            const ctsA2 = new vscode.CancellationTokenSource();
            const ctsB = new vscode.CancellationTokenSource();

            // Launch two simultaneous runs for Root A and one concurrent run for Root B
            const runA1 = priv.runHandler(new vscode.TestRunRequest([fileItemA]), ctsA1.token, 'run');
            const runA2 = priv.runHandler(new vscode.TestRunRequest([fileItemA]), ctsA2.token, 'run');
            const runB = priv.runHandler(new vscode.TestRunRequest([fileItemB]), ctsB.token, 'run');

            // Whichever duplicate request for Root A loses the slot race resolves immediately with a warning
            await Promise.race([runA1, runA2]);
            assert.strictEqual(warnings.length, 1);

            for (let i = 0; i < 200 && spawned.length < 2; i++) {
                await new Promise(r => setTimeout(r, 15));
            }
            assert.strictEqual(spawned.length, 2, 'Only 2 processes should spawn (1 for Root A, 1 for Root B; duplicate Root A blocked)');
            assert.strictEqual(store.getAllRuns().length, 2, 'Store should track exactly 2 runs (one per root), never the blocked duplicate');

            // Complete both independent runs cleanly
            for (const entry of spawned) {
                const name = entry.cwd.startsWith(rootA) ? 'Login A' : 'Login B';
                entry.child.stdout.emit('data', Buffer.from(`##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"${name}"}}\n`));
                entry.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
                entry.child.emit('close', 0);
            }

            await Promise.all([runA1, runA2, runB]);
            ctsA1.dispose();
            ctsA2.dispose();
            ctsB.dispose();

            assert.strictEqual(activeExecutions.size, 0, 'No reservations may remain stranded after completion');
            assert.strictEqual(store.getAllRuns().every(r => r.status === 'passed'), true);
        } finally {
            (vscode.window as any).showWarningMessage = originalWarn;
            (vscode.workspace as any).getWorkspaceFolder = prevGetWorkspaceFolder;
            cp.spawn = originalSpawn;
            concController.dispose();
            store.dispose();
            clearAllExecutionReservations();
            try { fs.rmSync(rootA, { recursive: true, force: true }); } catch { /* ignore */ }
            try { fs.rmSync(rootB, { recursive: true, force: true }); } catch { /* ignore */ }
        }
    });

    test('Interpreter integration: native TestRun launches selected external Conda interpreter despite local .venv and reports invalid explicit executable cleanly', async () => {
        clearAllExecutionReservations();
        const wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-interp-ws-'));
        const externalCondaDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-conda-ext-'));
        const localVenvDir = path.join(wsRoot, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin');
        fs.mkdirSync(localVenvDir, { recursive: true });
        const localVenvPy = path.join(localVenvDir, process.platform === 'win32' ? 'python.exe' : 'python');
        const condaPy = path.join(externalCondaDir, process.platform === 'win32' ? 'python.exe' : 'python');
        fs.writeFileSync(localVenvPy, '');
        fs.writeFileSync(condaPy, '');

        const featUri = vscode.Uri.file(path.join(wsRoot, 'interp.feature'));
        fs.writeFileSync(featUri.fsPath, 'Feature: Interp\n  Scenario: Uses Conda\n    Given ok\n');

        const prevGetWs = vscode.workspace.getWorkspaceFolder;
        const prevGetExt = vscode.extensions.getExtension;
        (vscode.workspace as any).getWorkspaceFolder = () => ({ uri: vscode.Uri.file(wsRoot), name: 'interp-ws', index: 0 });
        (vscode.extensions as any).getExtension = (id: string) => id === 'ms-python.python' ? {
            id,
            isActive: true,
            exports: {
                settings: {
                    getExecutionDetails: () => ({ execCommand: [condaPy] })
                }
            }
        } : undefined;

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-interp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const interpController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const launchedExecutables: string[] = [];
        cp.spawn = (exe: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(exe, args, opts);
            }
            launchedExecutables.push(exe);
            const EventEmitter = require('events');
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setTimeout(() => {
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Uses Conda"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
                child.emit('close', 0);
            }, 10);
            return child;
        };

        try {
            const priv = interpController as any;
            const fileItem = priv.getOrCreateFile(featUri);
            await priv.parseTestsInFileContents(fileItem);

            const cts = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts.token, 'run');
            cts.dispose();

            assert.deepStrictEqual(launchedExecutables, [condaPy], 'Must spawn the selected external Conda interpreter rather than local .venv');
            assert.strictEqual(store.getLatestRun()?.status, 'passed');
            assert.strictEqual(activeExecutions.size, 0);

            // Now point selected interpreter to an invalid missing path -> must NOT spawn, must report error cleanly in Inspector
            (vscode.extensions as any).getExtension = (id: string) => id === 'ms-python.python' ? {
                id,
                isActive: true,
                exports: {
                    settings: {
                        getExecutionDetails: () => ({ execCommand: [path.join(externalCondaDir, 'missing_python')] })
                    }
                }
            } : undefined;

            const cts2 = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts2.token, 'run');
            cts2.dispose();

            assert.strictEqual(launchedExecutables.length, 1, 'Invalid interpreter must not trigger cp.spawn or fall back to local .venv');
            const errRun = store.getLatestRun()!;
            assert.strictEqual(errRun.status, 'errored');
            assert.ok(errRun.processError?.message.includes('does not exist'));
            assert.strictEqual(activeExecutions.size, 0, 'Reservation must be released after invalid interpreter failure');
        } finally {
            (vscode.workspace as any).getWorkspaceFolder = prevGetWs;
            (vscode.extensions as any).getExtension = prevGetExt;
            cp.spawn = originalSpawn;
            interpController.dispose();
            store.dispose();
            clearAllExecutionReservations();
            try { fs.rmSync(wsRoot, { recursive: true, force: true }); } catch { /* ignore */ }
            try { fs.rmSync(externalCondaDir, { recursive: true, force: true }); } catch { /* ignore */ }
        }
    });

    test('Cancellation hardening integration: cancel before spawn, cancel after exit, repeated cancel during output, and controller dispose', async () => {
        clearAllExecutionReservations();
        const featureUri = vscode.Uri.file(path.join(tempDir, 'cancel_hardening.feature'));
        fs.writeFileSync(featureUri.fsPath, [
            'Feature: Cancellation Hardening',
            '  Scenario: First scenario',
            '    Given a step',
            '  Scenario: Second scenario',
            '    Given another step'
        ].join('\n'));

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-cancel-hard-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const cancelController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');

        const priv = cancelController as any;
        const fileItem = priv.getOrCreateFile(featureUri);
        await priv.parseTestsInFileContents(fileItem);

        let endCount = 0;
        let nativeOutcomes: Array<{ id: string; outcome: string }> = [];
        const origCreate = priv.controller.createTestRun;
        priv.controller.createTestRun = (req: any) => {
            const run = origCreate.call(priv.controller, req);
            run.passed = (it: vscode.TestItem) => { nativeOutcomes.push({ id: it.id, outcome: 'passed' }); };
            run.failed = (it: vscode.TestItem) => { nativeOutcomes.push({ id: it.id, outcome: 'failed' }); };
            run.errored = (it: vscode.TestItem) => { nativeOutcomes.push({ id: it.id, outcome: 'errored' }); };
            run.skipped = (it: vscode.TestItem) => { nativeOutcomes.push({ id: it.id, outcome: 'skipped' }); };
            run.end = () => { endCount++; };
            return run;
        };

        try {
            // 1. Cancel BEFORE spawn: zero processes spawned, native TestRun ended exactly once, zero active executions
            let spawnCount = 0;
            cp.spawn = (exe: string, args?: string[], opts?: any) => {
                if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                    return originalSpawn(exe, args, opts);
                }
                spawnCount++;
                throw new Error('Must not spawn on pre-cancelled run');
            };
            const preCancelledCts = new vscode.CancellationTokenSource();
            preCancelledCts.cancel();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), preCancelledCts.token, 'run');
            preCancelledCts.dispose();

            assert.strictEqual(spawnCount, 0);
            assert.strictEqual(endCount, 1, 'Pre-cancelled TestRun must still end exactly once');
            assert.strictEqual(activeExecutions.size, 0);

            // 2. Normal success followed by cancel AFTER exit: passed status preserved, zero kills, ended once
            endCount = 0;
            nativeOutcomes = [];
            let afterExitKillCount = 0;
            cp.spawn = (cmd: string, args?: string[], opts?: any) => {
                if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                    return originalSpawn(cmd, args, opts);
                }
                const child: any = new EventEmitter();
                child.stdout = new EventEmitter();
                child.stderr = new EventEmitter();
                child.exitCode = null;
                child.kill = () => { afterExitKillCount++; };
                setTimeout(() => {
                    child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"First scenario"}}\n'));
                    child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
                    child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":4,"name":"Second scenario"}}\n'));
                    child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":4,"status":"passed"}}\n'));
                    child.exitCode = 0;
                    child.emit('close', 0);
                }, 10);
                return child;
            };
            const afterExitCts = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), afterExitCts.token, 'run');
            // Cancel AFTER run has completed
            afterExitCts.cancel();
            afterExitCts.dispose();

            assert.strictEqual(endCount, 1);
            assert.strictEqual(afterExitKillCount, 0);
            assert.strictEqual(store.getLatestRun()?.status, 'passed', 'Late cancel after exit must not overwrite passed status');
            assert.strictEqual(activeExecutions.size, 0);

            // 3. Cancel DURING output with repeated cancel signals: killed at most once, cancelled != failed, ended once
            endCount = 0;
            nativeOutcomes = [];
            let midKillCount = 0;
            let midChild: any;
            cp.spawn = (cmd: string, args?: string[], opts?: any) => {
                if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                    return originalSpawn(cmd, args, opts);
                }
                const child: any = new EventEmitter();
                child.stdout = new EventEmitter();
                child.stderr = new EventEmitter();
                child.exitCode = null;
                child.kill = () => { midKillCount++; };
                midChild = child;
                return child;
            };

            const repeatListeners: Array<(e: any) => any> = [];
            let repeatCancelled = false;
            const repeatToken: vscode.CancellationToken = {
                get isCancellationRequested() { return repeatCancelled; },
                onCancellationRequested(cb: (e: any) => any) {
                    repeatListeners.push(cb);
                    return { dispose: () => {} };
                }
            };

            const midRunPromise = priv.runHandler(new vscode.TestRunRequest([fileItem]), repeatToken, 'run');
            for (let i = 0; i < 60 && !midChild; i++) {
                await new Promise(r => setTimeout(r, 15));
            }
            assert.ok(midChild, 'Child should be running');

            midChild.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"First scenario"}}\n'));
            midChild.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step_start","data":{"line":3,"keyword":"Given","name":"a step"}}\n'));

            // Fire repeated cancellations while output is streaming
            repeatCancelled = true;
            for (let i = 0; i < 3; i++) {
                for (const fn of [...repeatListeners]) { fn(undefined); }
            }
            await midRunPromise;

            assert.strictEqual(midKillCount, 1, 'Repeated cancel must stop owned child process at most once');
            assert.strictEqual(endCount, 1, 'Native TestRun must end exactly once on repeated cancel');
            assert.strictEqual(nativeOutcomes.some(o => o.outcome === 'failed' || o.outcome === 'errored'), false);
            assert.strictEqual(activeExecutions.size, 0);

            const cancelledRun = store.getLatestRun()!;
            assert.strictEqual(cancelledRun.status, 'cancelled', 'Cancellation must remain distinguishable from failure');
            const counts = computeExecutionCounts(cancelledRun);
            assert.strictEqual(counts.running, 0);
            assert.strictEqual(counts.pending, 0);
            assert.strictEqual(counts.failed, 0);
            assert.strictEqual(counts.errored, 0);

            // 4. Controller dispose() cancels active internal CancellationTokenSource and stops owned process cleanly
            endCount = 0;
            let disposeKillCount = 0;
            let disposeChild: any;
            cp.spawn = (cmd: string, args?: string[], opts?: any) => {
                if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                    return originalSpawn(cmd, args, opts);
                }
                const child: any = new EventEmitter();
                child.stdout = new EventEmitter();
                child.stderr = new EventEmitter();
                child.exitCode = null;
                child.kill = () => { disposeKillCount++; };
                disposeChild = child;
                return child;
            };

            const rerunPromise = cancelController.rerunTarget(featureUri, 2);
            for (let i = 0; i < 60 && !disposeChild; i++) {
                await new Promise(r => setTimeout(r, 15));
            }
            assert.ok(disposeChild, 'rerunTarget should have spawned a child process');

            cancelController.dispose();
            await rerunPromise;

            assert.strictEqual(disposeKillCount, 1, 'Controller dispose must cancel active runs and stop owned child');
            assert.strictEqual(endCount, 1);
            assert.strictEqual(activeExecutions.size, 0);
            assert.strictEqual(store.getLatestRun()?.status, 'cancelled');
        } finally {
            cp.spawn = originalSpawn;
            try { cancelController.dispose(); } catch { /* already disposed in sub-case 4 */ }
            store.dispose();
            clearAllExecutionReservations();
        }
    });

    test('Runner failure integration: ENOENT, EACCES, non-zero exit without events, formatter import failure, and exit 0 without events never infer pass', async () => {
        clearAllExecutionReservations();
        const featureUri = vscode.Uri.file(path.join(tempDir, 'runner_startup_failures.feature'));
        fs.writeFileSync(featureUri.fsPath, [
            'Feature: Runner Failures',
            '  Scenario: Scenario Alpha',
            '    Given step alpha',
            '  Scenario: Scenario Beta',
            '    Given step beta'
        ].join('\n'));

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-fail-start-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const failController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');

        const priv = failController as any;
        const fileItem = priv.getOrCreateFile(featureUri);
        await priv.parseTestsInFileContents(fileItem);

        let endCount = 0;
        let nativeOutcomes: Array<{ label: string; outcome: string }> = [];
        const origCreate = priv.controller.createTestRun;
        priv.controller.createTestRun = (req: any) => {
            const run = origCreate.call(priv.controller, req);
            run.passed = (it: vscode.TestItem) => { nativeOutcomes.push({ label: it.label, outcome: 'passed' }); };
            run.failed = (it: vscode.TestItem) => { nativeOutcomes.push({ label: it.label, outcome: 'failed' }); };
            run.errored = (it: vscode.TestItem) => { nativeOutcomes.push({ label: it.label, outcome: 'errored' }); };
            run.skipped = (it: vscode.TestItem) => { nativeOutcomes.push({ label: it.label, outcome: 'skipped' }); };
            run.end = () => { endCount++; };
            return run;
        };

        const runOnceWithSpawn = async (setupChild: (child: any) => void) => {
            endCount = 0;
            nativeOutcomes = [];
            cp.spawn = (cmd: string, args?: string[], opts?: any) => {
                if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                    return originalSpawn(cmd, args, opts);
                }
                const child: any = new EventEmitter();
                child.stdout = new EventEmitter();
                child.stderr = new EventEmitter();
                child.kill = () => {};
                setTimeout(() => setupChild(child), 10);
                return child;
            };
            const cts = new vscode.CancellationTokenSource();
            try {
                await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts.token, 'run');
            } finally {
                cts.dispose();
            }
        };

        try {
            // 1. ENOENT (missing executable)
            await runOnceWithSpawn(child => {
                child.emit('error', Object.assign(new Error('spawn behave ENOENT'), { code: 'ENOENT' }));
            });
            assert.strictEqual(endCount, 1);
            assert.strictEqual(nativeOutcomes.some(o => o.outcome === 'passed'), false);
            let latest = store.getLatestRun()!;
            assert.strictEqual(latest.status, 'errored');
            assert.ok(latest.processError?.message.includes('ENOENT'), 'ENOENT must produce actionable missing-executable error');
            assert.strictEqual(latest.scenarios.every(s => s.status === 'errored'), true);
            assert.strictEqual(activeExecutions.size, 0);

            // 2. EACCES (permission denied)
            await runOnceWithSpawn(child => {
                child.emit('error', Object.assign(new Error('spawn /opt/py EACCES'), { code: 'EACCES' }));
            });
            assert.strictEqual(endCount, 1);
            latest = store.getLatestRun()!;
            assert.strictEqual(latest.status, 'errored');
            assert.ok(latest.processError?.message.includes('Permission denied') && latest.processError?.message.includes('EACCES'));
            assert.strictEqual(activeExecutions.size, 0);

            // 3. Non-zero exit without events
            await runOnceWithSpawn(child => {
                child.stderr.emit('data', Buffer.from('ConfigError: invalid behave.ini option\n'));
                child.emit('close', 2);
            });
            assert.strictEqual(endCount, 1);
            latest = store.getLatestRun()!;
            assert.strictEqual(latest.status, 'errored');
            assert.ok(latest.processError?.message.includes('code 2'));
            assert.ok(latest.processError?.message.includes('ConfigError'));
            assert.strictEqual(latest.scenarios.every(s => s.status === 'errored'), true);

            // 4. Formatter import failure
            await runOnceWithSpawn(child => {
                child.stderr.emit('data', Buffer.from("Traceback (most recent call last):\nModuleNotFoundError: No module named 'vscode_behave_formatter'\n"));
                child.emit('close', 1);
            });
            assert.strictEqual(endCount, 1);
            latest = store.getLatestRun()!;
            assert.strictEqual(latest.status, 'errored');
            assert.ok(
                latest.processError?.message.includes('vscode_behave_formatter') && latest.processError?.message.includes('PYTHONPATH'),
                'Formatter import failure must map to actionable formatter guidance'
            );
            assert.strictEqual(latest.scenarios.every(s => s.status === 'errored'), true);

            // 5. Exit 0 without ANY events -> NEVER infer pass!
            await runOnceWithSpawn(child => {
                child.stdout.emit('data', Buffer.from('Wrapper finished without invoking formatter\n'));
                child.emit('close', 0);
            });
            assert.strictEqual(endCount, 1);
            assert.strictEqual(nativeOutcomes.some(o => o.outcome === 'passed'), false, 'Native Testing must never infer pass from missing events');
            assert.strictEqual(nativeOutcomes.some(o => o.outcome === 'errored'), true);
            latest = store.getLatestRun()!;
            assert.strictEqual(latest.status, 'errored', 'Inspector must never infer pass when exit 0 emits zero events');
            assert.ok(latest.processError?.message.includes('without emitting any execution events'));
            assert.strictEqual(latest.scenarios.every(s => s.status === 'unknown'), true);
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            cp.spawn = originalSpawn;
            failController.dispose();
            store.dispose();
            clearAllExecutionReservations();
        }
    });

    test('Runner failure integration: truncated stream and unexpected exit after partial results preserve completed scenarios and leave clean state for subsequent success', async () => {
        clearAllExecutionReservations();
        const featureUri = vscode.Uri.file(path.join(tempDir, 'runner_partial_failures.feature'));
        fs.writeFileSync(featureUri.fsPath, [
            'Feature: Partial Evidence Preservation',
            '  Scenario: Passes before crash',
            '    Given ok step',
            '  Scenario: Never completes',
            '    Given unreached step'
        ].join('\n'));

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-partial-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const partialController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');

        const priv = partialController as any;
        const fileItem = priv.getOrCreateFile(featureUri);
        await priv.parseTestsInFileContents(fileItem);

        const nativeByLabel = new Map<string, string>();
        let endCount = 0;
        const origCreate = priv.controller.createTestRun;
        priv.controller.createTestRun = (req: any) => {
            const run = origCreate.call(priv.controller, req);
            run.passed = (it: vscode.TestItem) => { nativeByLabel.set(it.label, 'passed'); };
            run.failed = (it: vscode.TestItem) => { nativeByLabel.set(it.label, 'failed'); };
            run.errored = (it: vscode.TestItem) => { nativeByLabel.set(it.label, 'errored'); };
            run.skipped = (it: vscode.TestItem) => { nativeByLabel.set(it.label, 'skipped'); };
            run.end = () => { endCount++; };
            return run;
        };

        const runOnce = async (setupChild: (child: any) => void) => {
            nativeByLabel.clear();
            endCount = 0;
            cp.spawn = (cmd: string, args?: string[], opts?: any) => {
                if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                    return originalSpawn(cmd, args, opts);
                }
                const child: any = new EventEmitter();
                child.stdout = new EventEmitter();
                child.stderr = new EventEmitter();
                child.kill = () => {};
                setTimeout(() => setupChild(child), 10);
                return child;
            };
            const cts = new vscode.CancellationTokenSource();
            try {
                await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts.token, 'run');
            } finally {
                cts.dispose();
            }
        };

        try {
            // 1. Truncated stream after Scenario 1 passes -> preserve Scenario 1 as passed, mark Scenario 2 not_executed, run errored
            await runOnce(child => {
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Passes before crash"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":3,"keyword":"Given","name":"ok step","status":"passed","duration":0.01}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
                // Stream gets truncated mid-JSON frame without newline
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":4,"name":"Never'));
                child.emit('close', 0);
            });

            assert.strictEqual(endCount, 1);
            assert.strictEqual(nativeByLabel.get('Passes before crash'), 'passed', 'Partial passed scenario must be preserved in native Testing');
            assert.strictEqual(nativeByLabel.get('Never completes'), 'skipped');
            let run = store.getLatestRun()!;
            assert.strictEqual(run.status, 'errored', 'Truncated event stream must end coherently as errored, never passed');
            assert.ok(run.processError?.message.includes('truncated'));
            assert.strictEqual(run.scenarios[0].status, 'passed', 'Partial passed scenario must be preserved in Inspector');
            assert.strictEqual(run.scenarios[1].status, 'not_executed');
            let counts = computeExecutionCounts(run);
            assert.strictEqual(counts.running, 0);
            assert.strictEqual(counts.pending, 0);
            assert.strictEqual(counts.passed, 1);
            assert.strictEqual(counts.notExecuted, 1);
            assert.strictEqual(activeExecutions.size, 0);

            // 2. Unexpected non-zero exit after Scenario 1 passes (no scenario reported failure) -> preserve Scenario 1, run errored
            await runOnce(child => {
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Passes before crash"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
                child.stderr.emit('data', Buffer.from('RuntimeError: after_scenario hook crashed\n'));
                child.emit('close', 2);
            });

            assert.strictEqual(endCount, 1);
            assert.strictEqual(nativeByLabel.get('Passes before crash'), 'passed');
            assert.strictEqual(nativeByLabel.get('Never completes'), 'skipped');
            run = store.getLatestRun()!;
            assert.strictEqual(run.status, 'errored', 'Unexpected non-zero exit after partial passes must end as errored');
            assert.ok(run.processError?.message.includes('code 2'));
            assert.ok(run.processError?.message.includes('after_scenario'));
            assert.strictEqual(run.scenarios[0].status, 'passed');
            assert.strictEqual(run.scenarios[1].status, 'not_executed');
            assert.strictEqual(activeExecutions.size, 0);

            // 3. Normal success immediately afterwards confirms failure paths leave no inconsistent state
            await runOnce(child => {
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Passes before crash"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":4,"name":"Never completes"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":4,"status":"passed"}}\n'));
                child.emit('close', 0);
            });

            assert.strictEqual(endCount, 1);
            assert.strictEqual(nativeByLabel.get('Passes before crash'), 'passed');
            assert.strictEqual(nativeByLabel.get('Never completes'), 'passed');
            run = store.getLatestRun()!;
            assert.strictEqual(run.status, 'passed');
            assert.strictEqual(run.processError, undefined);
            counts = computeExecutionCounts(run);
            assert.strictEqual(counts.passed, 2);
            assert.strictEqual(counts.failed, 0);
            assert.strictEqual(counts.errored, 0);
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            cp.spawn = originalSpawn;
            partialController.dispose();
            store.dispose();
            clearAllExecutionReservations();
        }
    });

    test('Workspace argument isolation integration: multi-root TestRuns receive only their own tags and mid-run changes never mutate in-flight runs', async () => {
        clearAllExecutionReservations();
        clearMemoryArgs();

        const rootA = vscode.Uri.file(fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-args-a-'))).fsPath;
        const rootB = vscode.Uri.file(fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-args-b-'))).fsPath;
        const featA1 = vscode.Uri.file(path.join(rootA, 'auth.feature'));
        const featA2 = vscode.Uri.file(path.join(rootA, 'checkout.feature'));
        const featB = vscode.Uri.file(path.join(rootB, 'billing.feature'));

        fs.writeFileSync(featA1.fsPath, 'Feature: Auth\n  Scenario: Login\n    Given ok\n');
        fs.writeFileSync(featA2.fsPath, 'Feature: Checkout\n  Scenario: Pay\n    Given ok\n');
        fs.writeFileSync(featB.fsPath, 'Feature: Billing\n  Scenario: Invoice\n    Given ok\n');

        const folderA: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootA), name: 'root-a', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootB), name: 'root-b', index: 1 };

        const prevGetWs = vscode.workspace.getWorkspaceFolder;
        (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
            u.fsPath.toLowerCase().startsWith(rootA.toLowerCase()) ? folderA : folderB;

        let configRootATags = ['--tags=@cfg-a'];
        const scopedConfigService = {
            getConfiguration: (u?: vscode.Uri) => ({
                behave: {
                    stepGlobs: ['**/steps/**/*.py'],
                    ignoreGlobs: [],
                    execution: { executable: 'behave', arguments: [] },
                    additionalArguments: u?.fsPath.toLowerCase().startsWith(rootA.toLowerCase()) ? configRootATags : ['--tags=@cfg-b']
                },
                featureGlobs: ['**/*.feature'],
                rules: {}
            })
        } as unknown as ConfigurationService;

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-args-iso-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const isoController = new GherkinTestController(mockCtx, scopedConfigService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');

        const spawnedCalls: Array<{ cwd: string; args: string[]; child: any }> = [];
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            spawnedCalls.push({ cwd: opts?.cwd || '', args: [...args], child });
            return child;
        };

        try {
            const priv = isoController as any;
            const itemA1 = priv.getOrCreateFile(featA1);
            const itemA2 = priv.getOrCreateFile(featA2);
            const itemB = priv.getOrCreateFile(featB);
            await priv.parseTestsInFileContents(itemA1);
            await priv.parseTestsInFileContents(itemA2);
            await priv.parseTestsInFileContents(itemB);

            // 1. Two workspace roots with different tags run concurrently and receive ONLY their own arguments
            setSessionExecutionArgs(featA1, '--tags=@session-a', 'behave', folderA);

            const ctsA = new vscode.CancellationTokenSource();
            const ctsB = new vscode.CancellationTokenSource();
            const pA = priv.runHandler(new vscode.TestRunRequest([itemA1]), ctsA.token, 'run');
            const pB = priv.runHandler(new vscode.TestRunRequest([itemB]), ctsB.token, 'run');

            for (let i = 0; i < 60 && spawnedCalls.length < 2; i++) {
                await new Promise(r => setTimeout(r, 15));
            }
            assert.strictEqual(spawnedCalls.length, 2);

            const callA = spawnedCalls.find(c => c.cwd.toLowerCase() === rootA.toLowerCase())!;
            const callB = spawnedCalls.find(c => c.cwd.toLowerCase() === rootB.toLowerCase())!;
            assert.ok(callA && callA.args.includes('--tags=@session-a'), 'Root A must receive its scoped session tag');
            assert.strictEqual(callA.args.includes('--tags=@cfg-b'), false, 'Root A must never receive Root B tags');
            assert.ok(callB && callB.args.includes('--tags=@cfg-b'), 'Root B must receive its own configured tag');
            assert.strictEqual(callB.args.includes('--tags=@session-a'), false, 'Root B must never receive Root A session tag');

            for (const entry of spawnedCalls) {
                const scName = entry.cwd.toLowerCase() === rootA.toLowerCase() ? 'Login' : 'Invoice';
                entry.child.stdout.emit('data', Buffer.from(`##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"${scName}"}}\n`));
                entry.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
                entry.child.emit('close', 0);
            }
            await Promise.all([pA, pB]);
            ctsA.dispose();
            ctsB.dispose();

            // 2. Settings and session arguments changed mid-run do not affect remaining targets in the same TestRun
            spawnedCalls.length = 0;
            setSessionExecutionArgs(featA1, '--tags=@launch-v1', 'behave', folderA);

            const ctsMulti = new vscode.CancellationTokenSource();
            const pMulti = priv.runHandler(new vscode.TestRunRequest([itemA1, itemA2]), ctsMulti.token, 'run');

            for (let i = 0; i < 60 && spawnedCalls.length < 1; i++) {
                await new Promise(r => setTimeout(r, 15));
            }
            assert.strictEqual(spawnedCalls.length, 1, 'First feature should be running');
            assert.ok(spawnedCalls[0].args.includes('--tags=@launch-v1'));

            // Mutate BOTH session override and workspace config mid-run before featA2 launches!
            setSessionExecutionArgs(featA1, '--tags=@mutated-v2', 'behave', folderA);
            configRootATags = ['--tags=@cfg-v3'];

            // Finish featA1 so featA2 starts inside the same TestRun
            spawnedCalls[0].child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Login"}}\n'));
            spawnedCalls[0].child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
            spawnedCalls[0].child.emit('close', 0);

            for (let i = 0; i < 60 && spawnedCalls.length < 2; i++) {
                await new Promise(r => setTimeout(r, 15));
            }
            assert.strictEqual(spawnedCalls.length, 2, 'Second feature in same TestRun should now be running');
            assert.ok(spawnedCalls[1].args.includes('--tags=@launch-v1'), 'Second feature in same TestRun must keep launch-time snapshot');
            assert.strictEqual(spawnedCalls[1].args.includes('--tags=@mutated-v2'), false);
            assert.strictEqual(spawnedCalls[1].args.includes('--tags=@cfg-v3'), false);

            spawnedCalls[1].child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Pay"}}\n'));
            spawnedCalls[1].child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
            spawnedCalls[1].child.emit('close', 0);
            await pMulti;
            ctsMulti.dispose();

            // 3. New TestRun launched afterwards receives the updated arguments cleanly
            spawnedCalls.length = 0;
            const ctsNext = new vscode.CancellationTokenSource();
            const pNext = priv.runHandler(new vscode.TestRunRequest([itemA1]), ctsNext.token, 'run');
            for (let i = 0; i < 60 && spawnedCalls.length < 1; i++) {
                await new Promise(r => setTimeout(r, 15));
            }
            assert.strictEqual(spawnedCalls.length, 1);
            assert.ok(spawnedCalls[0].args.includes('--tags=@mutated-v2'));
            spawnedCalls[0].child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Login"}}\n'));
            spawnedCalls[0].child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
            spawnedCalls[0].child.emit('close', 0);
            await pNext;
            ctsNext.dispose();

            assert.strictEqual(store.getLatestRun()?.status, 'passed');
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            (vscode.workspace as any).getWorkspaceFolder = prevGetWs;
            cp.spawn = originalSpawn;
            isoController.dispose();
            store.dispose();
            clearMemoryArgs();
            clearAllExecutionReservations();
            try { fs.rmSync(rootA, { recursive: true, force: true }); } catch { /* ignore */ }
            try { fs.rmSync(rootB, { recursive: true, force: true }); } catch { /* ignore */ }
        }
    });

    test('Consistent Run/Debug/Rerun: feature, scenario, outline row, exclusions, and unsupported debug gating', async () => {
        clearAllExecutionReservations();
        clearMemoryArgs();

        const featureUri = vscode.Uri.file(path.join(tempDir, 'consistent_routing.feature'));
        fs.writeFileSync(featureUri.fsPath, [
            'Feature: Consistent Routing',      // 1
            '  Scenario: Alpha',                // 2
            '    Given alpha step',             // 3
            '  Scenario: Beta',                 // 4
            '    Given beta step',              // 5
            '  Scenario Outline: Matrix',       // 6
            '    Given size <sz>',              // 7
            '    Examples: Small',              // 8
            '      | sz |',                     // 9
            '      | s1 |',                     // 10
            '      | s2 |',                     // 11
            '    Examples: Large',              // 12
            '      | sz |',                     // 13
            '      | l1 |'                      // 14
        ].join('\n'));

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-routing-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const routeController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');
        const spawnedPathArgs: string[] = [];

        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const pathArg = args[args.length - 1] || '';
            spawnedPathArgs.push(pathArg);
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setTimeout(() => {
                const lineMatch = pathArg.match(/:(\d+)$/);
                if (lineMatch) {
                    const targetLine = parseInt(lineMatch[1], 10);
                    child.stdout.emit('data', Buffer.from(`##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":${targetLine},"name":"Case ${targetLine}"}}\n`));
                    child.stdout.emit('data', Buffer.from(`##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":${targetLine},"status":"passed"}}\n`));
                } else {
                    for (const l of [2, 4, 10, 11, 14]) {
                        child.stdout.emit('data', Buffer.from(`##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":${l},"name":"Case ${l}"}}\n`));
                        child.stdout.emit('data', Buffer.from(`##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":${l},"status":"passed"}}\n`));
                    }
                }
                child.emit('close', 0);
            }, 5);
            return child;
        };

        const origExecuteCommand = vscode.commands.executeCommand;
        const debugCalls: Array<{ cmd: string; line?: number }> = [];
        vscode.commands.executeCommand = async <T = unknown>(command: string, ...args: any[]): Promise<T> => {
            if (command === 'gherkinPowerTools.debugFeature' || command === 'gherkinPowerTools.debugScenario') {
                debugCalls.push({ cmd: command, line: args[1] });
                return true as unknown as T;
            }
            return origExecuteCommand<T>(command, ...args);
        };

        const warnings: string[] = [];
        const origWarn = vscode.window.showWarningMessage;
        (vscode.window as any).showWarningMessage = async (msg: string) => { warnings.push(msg); };

        try {
            const priv = routeController as any;
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);

            const alphaItem = priv.findItemByLineRecursive(fileItem, 2)!;
            const betaItem = priv.findItemByLineRecursive(fileItem, 4)!;
            const row11Item = priv.findItemByLineRecursive(fileItem, 11)!;
            const findExamplesGroup = (node: vscode.TestItem): vscode.TestItem | undefined => {
                if (node.id.includes('#examples:')) { return node; }
                for (const [, ch] of node.children) {
                    const f = findExamplesGroup(ch);
                    if (f) { return f; }
                }
                return undefined;
            };
            const smallExamplesGroup = findExamplesGroup(fileItem)!;
            assert.ok(alphaItem && betaItem && row11Item && smallExamplesGroup);

            // 1. Feature run targets whole feature in 1 process
            spawnedPathArgs.length = 0;
            const ctsFeat = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), ctsFeat.token, 'run');
            ctsFeat.dispose();
            assert.strictEqual(spawnedPathArgs.length, 1);
            assert.strictEqual(/:\d+$/.test(spawnedPathArgs[0]), false, 'Feature run should target the feature file without a line suffix');
            assert.strictEqual(store.getLatestRun()?.totalSelected, 5);

            // 2. Exact Scenario rerunTarget(uri, 2)
            spawnedPathArgs.length = 0;
            const scRes = await routeController.rerunTarget(featureUri, 2);
            assert.strictEqual(scRes.executed, true);
            assert.strictEqual(spawnedPathArgs.length, 1);
            assert.ok(spawnedPathArgs[0].endsWith(':2'));
            assert.strictEqual(store.getLatestRun()?.totalSelected, 1);

            // 3. Exact Outline Row rerunTarget(uri, 10) & debugTarget(uri, 11)
            spawnedPathArgs.length = 0;
            const rowRes = await routeController.rerunTarget(featureUri, 10);
            assert.strictEqual(rowRes.executed, true);
            assert.strictEqual(spawnedPathArgs.length, 1);
            assert.ok(spawnedPathArgs[0].endsWith(':10'));

            debugCalls.length = 0;
            const dbgRowRes = await routeController.debugTarget(featureUri, 11);
            assert.strictEqual(dbgRowRes.executed, true);
            assert.deepStrictEqual(debugCalls, [{ cmd: 'gherkinPowerTools.debugScenario', line: 11 }]);

            // 4. Exclusions in TestRunRequest: exclude Beta (4) and Row 11 -> ONLY lines 2, 10, 14 execute!
            spawnedPathArgs.length = 0;
            const ctsExcl = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem], [betaItem, row11Item]), ctsExcl.token, 'run');
            ctsExcl.dispose();

            const executedLines = spawnedPathArgs.map(p => Number(p.split(':').pop())).sort((a, b) => a - b);
            assert.deepStrictEqual(executedLines, [2, 10, 14], 'Excluded scenario and outline row must NEVER execute');
            const exclRun = store.getLatestRun()!;
            assert.strictEqual(exclRun.totalSelected, 3);
            assert.strictEqual(exclRun.status, 'passed');

            // 4b. rerunRun preserves original selection + exclusions
            spawnedPathArgs.length = 0;
            const rerunExclRes = await routeController.rerunRun(exclRun.id);
            assert.strictEqual(rerunExclRes.executed, true);
            const rerunLines = spawnedPathArgs.map(p => Number(p.split(':').pop())).sort((a, b) => a - b);
            assert.deepStrictEqual(rerunLines, [2, 10, 14], 'rerunRun must preserve original exclusions without broadening');

            // 4c. Excluding the entire included root spawns zero processes and creates no new Inspector run
            spawnedPathArgs.length = 0;
            const runsBeforeAllExcl = store.getAllRuns().length;
            const ctsAllExcl = new vscode.CancellationTokenSource();
            const ranAllExcl = await priv.runHandler(new vscode.TestRunRequest([fileItem], [fileItem]), ctsAllExcl.token, 'run');
            ctsAllExcl.dispose();
            assert.strictEqual(ranAllExcl, false);
            assert.strictEqual(spawnedPathArgs.length, 0);
            assert.strictEqual(store.getAllRuns().length, runsBeforeAllExcl);

            // 5. Unsupported debug gating: Examples table (2 rows) & multi-select refuse to silently expand
            debugCalls.length = 0;
            warnings.length = 0;
            const ctsDbgEx = new vscode.CancellationTokenSource();
            const dbgExRan = await priv.runHandler(new vscode.TestRunRequest([smallExamplesGroup]), ctsDbgEx.token, 'debug');
            ctsDbgEx.dispose();
            assert.strictEqual(dbgExRan, false);
            assert.strictEqual(debugCalls.length, 0, 'Debugging an Examples group must never silently broaden to parent Scenario Outline');
            assert.ok(warnings.some(w => w.includes('single feature, scenario, or Scenario Outline example row')));

            warnings.length = 0;
            const ctsDbgMulti = new vscode.CancellationTokenSource();
            const dbgMultiRan = await priv.runHandler(new vscode.TestRunRequest([alphaItem, betaItem]), ctsDbgMulti.token, 'debug');
            ctsDbgMulti.dispose();
            assert.strictEqual(dbgMultiRan, false);
            assert.strictEqual(debugCalls.length, 0);
            assert.strictEqual(warnings.length, 1);
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            (vscode.window as any).showWarningMessage = origWarn;
            vscode.commands.executeCommand = origExecuteCommand;
            cp.spawn = originalSpawn;
            routeController.dispose();
            store.dispose();
            clearAllExecutionReservations();
        }
    });

    test('Consistent Run/Debug/Rerun: deleted source file, stale edited history, and clean recovery', async () => {
        clearAllExecutionReservations();
        clearMemoryArgs();

        const featureUri = vscode.Uri.file(path.join(tempDir, 'stale_and_deleted.feature'));
        const recoveryUri = vscode.Uri.file(path.join(tempDir, 'recovery_ok.feature'));
        fs.writeFileSync(featureUri.fsPath, [
            'Feature: Mutable Suite',
            '  Scenario: Survivor',
            '    Given survivor step',
            '  Scenario: Removed Later',
            '    Given removed step'
        ].join('\n'));
        fs.writeFileSync(recoveryUri.fsPath, [
            'Feature: Recovery Suite',
            '  Scenario: Clean Run',
            '    Given ok'
        ].join('\n'));

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-stale-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const staleController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');
        const spawnedPathArgs: string[] = [];

        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const pathArg = args[args.length - 1] || '';
            spawnedPathArgs.push(pathArg);
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setTimeout(() => {
                const lineMatch = pathArg.match(/:(\d+)$/);
                const targetLine = lineMatch ? parseInt(lineMatch[1], 10) : 2;
                child.stdout.emit('data', Buffer.from(`##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":${targetLine},"name":"Case ${targetLine}"}}\n`));
                child.stdout.emit('data', Buffer.from(`##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":${targetLine},"status":"passed"}}\n`));
                child.emit('close', 0);
            }, 5);
            return child;
        };

        const warnings: string[] = [];
        const origWarn = vscode.window.showWarningMessage;
        (vscode.window as any).showWarningMessage = async (msg: string) => { warnings.push(msg); };

        try {
            const priv = staleController as any;

            // 1. Run scenario at line 4, then edit file on disk to remove line 4
            assert.strictEqual((await staleController.rerunTarget(featureUri, 4)).executed, true);
            const runLine4Id = store.getLatestRun()!.id;
            assert.strictEqual((await staleController.rerunTarget(featureUri, 2)).executed, true);
            const runLine2Id = store.getLatestRun()!.id;

            fs.writeFileSync(featureUri.fsPath, [
                'Feature: Mutable Suite',
                '  Scenario: Survivor',
                '    Given survivor step'
            ].join('\n'));

            // 1a. rerunTarget(uri, 4) detects stale edit on disk and refuses to broaden
            spawnedPathArgs.length = 0;
            const staleTargetRes = await staleController.rerunTarget(featureUri, 4);
            assert.strictEqual(staleTargetRes.executed, false);
            assert.ok(staleTargetRes.reason?.includes('line 4') && staleTargetRes.reason?.includes('Refusing to broaden'));
            assert.strictEqual(spawnedPathArgs.length, 0);

            // 1b. rerunRun(runLine4Id) detects removed scenario and refuses to broaden
            const staleRunRes = await staleController.rerunRun(runLine4Id);
            assert.strictEqual(staleRunRes.executed, false);
            assert.strictEqual(spawnedPathArgs.length, 0);

            // 1c. rerunTargets with 1 live + 1 stale target runs ONLY live target and reports skippedCount=1
            const partialBatchRes = await staleController.rerunTargets([
                { uri: featureUri, line: 2 },
                { uri: featureUri, line: 4 }
            ]);
            assert.strictEqual(partialBatchRes.executed, true);
            assert.strictEqual(partialBatchRes.resolvedCount, 1);
            assert.strictEqual(partialBatchRes.skippedCount, 1);
            assert.strictEqual(spawnedPathArgs.length, 1);
            assert.ok(spawnedPathArgs[0].endsWith(':2'));

            // 1d. Stale evicted runId explains clearly why unavailable
            const evictedRes = await staleController.rerunRun('evicted-old-run-id');
            assert.strictEqual(evictedRes.executed, false);
            assert.ok(evictedRes.reason?.includes('no longer retained'));

            // 2. Delete source feature file on disk -> ALL entry points reject cleanly without spawning
            const cachedFileItem = priv.getOrCreateFile(featureUri);
            fs.unlinkSync(featureUri.fsPath);
            spawnedPathArgs.length = 0;
            warnings.length = 0;

            const delRerunTarget = await staleController.rerunTarget(featureUri, 2);
            assert.strictEqual(delRerunTarget.executed, false);
            assert.ok(delRerunTarget.reason?.includes('no longer exists'));

            const delDebugTarget = await staleController.debugTarget(featureUri, 2);
            assert.strictEqual(delDebugTarget.executed, false);
            assert.ok(delDebugTarget.reason?.includes('no longer exists'));

            const delRerunRun = await staleController.rerunRun(runLine2Id);
            assert.strictEqual(delRerunRun.executed, false);
            assert.ok(delRerunRun.reason?.includes('no longer exists'));

            const ctsDel = new vscode.CancellationTokenSource();
            const delNativeRan = await priv.runHandler(new vscode.TestRunRequest([cachedFileItem]), ctsDel.token, 'run');
            ctsDel.dispose();
            assert.strictEqual(delNativeRan, false);
            assert.ok(warnings.some(w => w.includes('no longer exists')));
            assert.strictEqual(spawnedPathArgs.length, 0, 'Deleted source must never spawn Behave');
            assert.strictEqual(activeExecutions.size, 0);

            // 3. Normal success on another valid feature proves no inconsistent state remains
            const okRes = await staleController.rerunTarget(recoveryUri, 2);
            assert.strictEqual(okRes.executed, true);
            assert.strictEqual(store.getLatestRun()?.status, 'passed');
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            (vscode.window as any).showWarningMessage = origWarn;
            cp.spawn = originalSpawn;
            staleController.dispose();
            store.dispose();
            clearAllExecutionReservations();
        }
    });

    test('Concurrent execution isolation: interleaved events, same names in two roots, cancel A while B runs, failure isolation, and same-project overlap policy', async () => {
        clearAllExecutionReservations();
        const rootADir = vscode.Uri.file(path.join(tempDir, 'root-alpha')).fsPath;
        const rootBDir = vscode.Uri.file(path.join(tempDir, 'root-beta')).fsPath;
        fs.mkdirSync(path.join(rootADir, 'features'), { recursive: true });
        fs.mkdirSync(path.join(rootBDir, 'features'), { recursive: true });

        // Identical relative filename, Feature name, Scenario names, Step text, and line numbers in two separate roots
        const sharedFeatureContent = [
            'Feature: Authentication',
            '  Scenario: Sign in',
            '    Given user opens login page',
            '  Scenario: Sign out',
            '    Given user closes session'
        ].join('\n');

        const uriA = vscode.Uri.file(path.join(rootADir, 'features', 'login.feature'));
        const uriA2 = vscode.Uri.file(path.join(rootADir, 'features', 'billing.feature'));
        const uriB = vscode.Uri.file(path.join(rootBDir, 'features', 'login.feature'));
        fs.writeFileSync(uriA.fsPath, sharedFeatureContent);
        fs.writeFileSync(uriA2.fsPath, [
            'Feature: Billing',
            '  Scenario: Charge card',
            '    Given billing is ready'
        ].join('\n'));
        fs.writeFileSync(uriB.fsPath, sharedFeatureContent);

        const folderA: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootADir), name: 'root-alpha', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootBDir), name: 'root-beta', index: 1 };
        (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
            u.fsPath.toLowerCase().startsWith(rootADir.toLowerCase()) ? folderA : folderB;

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-concurrent-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const concurrentController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');

        const priv = concurrentController as any;
        const fileItemA = priv.getOrCreateFile(uriA);
        const fileItemA2 = priv.getOrCreateFile(uriA2);
        const fileItemB = priv.getOrCreateFile(uriB);
        await priv.parseTestsInFileContents(fileItemA);
        await priv.parseTestsInFileContents(fileItemA2);
        await priv.parseTestsInFileContents(fileItemB);

        const scenarioA1 = priv.findItemByLineRecursive(fileItemA, 2) as vscode.TestItem;
        assert.ok(scenarioA1, 'Scenario line 2 in Root A must resolve');

        const runLogs: Array<{
            id: number;
            targetPath: string;
            outputs: string[];
            outcomes: Map<string, string>;
            ended: number;
        }> = [];
        const origCreate = priv.controller.createTestRun;
        priv.controller.createTestRun = (req: any) => {
            const run = origCreate.call(priv.controller, req);
            const targetPath = String(req?.include?.[0]?.uri?.fsPath ?? '');
            const record = { id: runLogs.length + 1, targetPath, outputs: [] as string[], outcomes: new Map<string, string>(), ended: 0 };
            runLogs.push(record);
            run.appendOutput = (text: string) => { record.outputs.push(text); };
            run.passed = (it: vscode.TestItem) => { record.outcomes.set(it.id, 'passed'); };
            run.failed = (it: vscode.TestItem) => { record.outcomes.set(it.id, 'failed'); };
            run.errored = (it: vscode.TestItem) => { record.outcomes.set(it.id, 'errored'); };
            run.skipped = (it: vscode.TestItem) => { record.outcomes.set(it.id, 'skipped'); };
            run.end = () => { record.ended++; };
            return run;
        };

        interface ControlledChild {
            child: any;
            cwd: string;
            args: string[];
            killCalls: number;
        }
        const spawned: ControlledChild[] = [];
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.pid = 50000 + spawned.length;
            child.exitCode = null;
            child.signalCode = null;
            const entry: ControlledChild = {
                child,
                cwd: String(opts?.cwd ?? ''),
                args: [...args],
                killCalls: 0
            };
            child.kill = () => {
                entry.killCalls++;
                child.killed = true;
            };
            spawned.push(entry);
            return child;
        };

        const waitForSpawnCount = async (expected: number) => {
            for (let i = 0; i < 60 && spawned.length < expected; i++) {
                await new Promise(r => setTimeout(r, 15));
            }
            assert.strictEqual(spawned.length, expected, `Expected ${expected} spawned processes`);
        };

        const warnings: string[] = [];
        const origWarn = vscode.window.showWarningMessage;
        (vscode.window as any).showWarningMessage = async (msg: string) => { warnings.push(msg); };

        try {
            // --- Case 1: Interleaved events + identical names/paths in two separate roots (normal success + mixed pass/fail) ---
            const cts1A = new vscode.CancellationTokenSource();
            const cts1B = new vscode.CancellationTokenSource();
            const p1A = priv.runHandler(new vscode.TestRunRequest([fileItemA]), cts1A.token, 'run');
            const p1B = priv.runHandler(new vscode.TestRunRequest([fileItemB]), cts1B.token, 'run');
            await waitForSpawnCount(2);

            const procA = spawned.find(s => s.cwd.toLowerCase() === rootADir.toLowerCase())!;
            const procB = spawned.find(s => s.cwd.toLowerCase() === rootBDir.toLowerCase())!;
            const nativeRunA = runLogs.find(r => r.targetPath.toLowerCase().startsWith(rootADir.toLowerCase()))!;
            const nativeRunB = runLogs.find(r => r.targetPath.toLowerCase().startsWith(rootBDir.toLowerCase()))!;
            assert.ok(procA && procB && nativeRunA && nativeRunB, 'Both Root A and Root B processes and native TestRuns must be tracked');

            // Interleave scenario starts, step events, raw stdout logs, and results across Root A and Root B
            procA.child.stdout.emit('data', Buffer.from('ROOT_A_LOG_1\n'));
            procA.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Sign in"}}\n'));
            procB.child.stdout.emit('data', Buffer.from('ROOT_B_LOG_1\n'));
            procB.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Sign in"}}\n'));
            procA.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step_start","data":{"line":3,"keyword":"Given","name":"user opens login page"}}\n'));
            procB.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step_start","data":{"line":3,"keyword":"Given","name":"user opens login page"}}\n'));
            procB.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":3,"keyword":"Given","name":"user opens login page","status":"passed","duration":0.02}}\n'));
            procB.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
            procA.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":3,"keyword":"Given","name":"user opens login page","status":"passed","duration":0.01}}\n'));
            procA.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));

            // Second scenario: Root A fails while Root B passes
            procA.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":4,"name":"Sign out"}}\n'));
            procB.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":4,"name":"Sign out"}}\n'));
            procA.child.stdout.emit('data', Buffer.from('ROOT_A_FAIL_LOG\n'));
            procA.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":5,"keyword":"Given","name":"user closes session","status":"failed","duration":0.03,"error_message":"AssertionError: session still open"}}\n'));
            procA.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":4,"status":"failed","error_message":"AssertionError: session still open"}}\n'));
            procB.child.stdout.emit('data', Buffer.from('ROOT_B_PASS_LOG\n'));
            procB.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":5,"keyword":"Given","name":"user closes session","status":"passed","duration":0.01}}\n'));
            procB.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":4,"status":"passed"}}\n'));

            procB.child.exitCode = 0;
            procB.child.emit('close', 0);
            procA.child.exitCode = 1;
            procA.child.emit('close', 1);

            await Promise.all([p1A, p1B]);
            cts1A.dispose();
            cts1B.dispose();

            const runsAfterCase1 = store.getAllRuns();
            const inspectorRunA = runsAfterCase1.find(r => r.workspaceName === 'root-alpha')!;
            const inspectorRunB = runsAfterCase1.find(r => r.workspaceName === 'root-beta')!;
            assert.ok(inspectorRunA && inspectorRunB, 'Both roots must have independent runs in ExecutionResultStore');
            assert.notStrictEqual(inspectorRunA.id, inspectorRunB.id);
            assert.notStrictEqual(inspectorRunA.workspaceId, inspectorRunB.workspaceId);

            // Output isolation (both Inspector and native TestRun)
            assert.ok(inspectorRunA.output.includes('ROOT_A_LOG_1') && inspectorRunA.output.includes('ROOT_A_FAIL_LOG'));
            assert.strictEqual(inspectorRunA.output.includes('ROOT_B_LOG_1'), false, 'Run A output must never receive Run B logs');
            assert.ok(inspectorRunB.output.includes('ROOT_B_LOG_1') && inspectorRunB.output.includes('ROOT_B_PASS_LOG'));
            assert.strictEqual(inspectorRunB.output.includes('ROOT_A_LOG_1'), false, 'Run B output must never receive Run A logs');
            assert.strictEqual(nativeRunA.outputs.join('').includes('ROOT_B_LOG_1'), false);
            assert.strictEqual(nativeRunB.outputs.join('').includes('ROOT_A_LOG_1'), false);

            // Reconciled independent counters
            const countsA = computeExecutionCounts(inspectorRunA);
            const countsB = computeExecutionCounts(inspectorRunB);
            assert.strictEqual(inspectorRunA.status, 'failed');
            assert.strictEqual(countsA.passed, 1);
            assert.strictEqual(countsA.failed, 1);
            assert.strictEqual(countsA.running, 0);
            assert.strictEqual(inspectorRunB.status, 'passed');
            assert.strictEqual(countsB.passed, 2);
            assert.strictEqual(countsB.failed, 0);
            assert.strictEqual(countsB.running, 0);
            assert.strictEqual(nativeRunA.ended, 1);
            assert.strictEqual(nativeRunB.ended, 1);
            assert.strictEqual(activeExecutions.size, 0);

            // --- Case 2: Cancel Run A while Run B is mid-step (verifies zero cross-cancel & decoration isolation) ---
            const cts2A = new vscode.CancellationTokenSource();
            const cts2B = new vscode.CancellationTokenSource();
            const p2A = priv.runHandler(new vscode.TestRunRequest([fileItemA]), cts2A.token, 'run');
            const p2B = priv.runHandler(new vscode.TestRunRequest([fileItemB]), cts2B.token, 'run');
            await waitForSpawnCount(4);

            const case2Spawned = spawned.slice(2, 4);
            const proc2A = case2Spawned.find(s => s.cwd.toLowerCase() === rootADir.toLowerCase())!;
            const proc2B = case2Spawned.find(s => s.cwd.toLowerCase() === rootBDir.toLowerCase())!;
            assert.ok(proc2A && proc2B, 'Case 2 must spawn processes for both Root A and Root B');

            // Both runs advance into an active step so activeStepByUri holds both URIs
            proc2A.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Sign in"}}\n'));
            proc2A.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step_start","data":{"line":3,"keyword":"Given","name":"user opens login page"}}\n'));
            proc2B.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Sign in"}}\n'));
            proc2B.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step_start","data":{"line":3,"keyword":"Given","name":"user opens login page"}}\n'));

            const activeStepMap: Map<string, Map<string, number>> = priv.activeStepByUri;
            assert.strictEqual(activeStepMap.has(getCanonicalId(uriA)), true, 'Run A active step decoration must be tracked');
            assert.strictEqual(activeStepMap.has(getCanonicalId(uriB)), true, 'Run B active step decoration must be tracked');

            // Cancel ONLY Run A
            cts2A.cancel();
            await p2A;
            cts2A.dispose();

            assert.strictEqual(proc2A.killCalls, 1, 'Run A process must be terminated on cancellation');
            assert.strictEqual(proc2B.killCalls, 0, 'Cancelling Run A must NEVER terminate Run B process');
            assert.strictEqual(activeStepMap.has(getCanonicalId(uriA)), false, 'Run A active step decoration must be cleared on cancel');
            assert.strictEqual(activeStepMap.has(getCanonicalId(uriB)), true, 'Run A finishing must NOT wipe Run B active step decoration');

            // Complete Run B normally
            proc2B.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":3,"keyword":"Given","name":"user opens login page","status":"passed","duration":0.01}}\n'));
            proc2B.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
            proc2B.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":4,"name":"Sign out"}}\n'));
            proc2B.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":4,"status":"passed"}}\n'));
            proc2B.child.exitCode = 0;
            proc2B.child.emit('close', 0);
            await p2B;
            cts2B.dispose();

            const runsAfterCase2 = store.getAllRuns();
            const cancelledRunA = runsAfterCase2.find(r => r.workspaceName === 'root-alpha' && r.id !== inspectorRunA.id)!;
            const passedRunB = runsAfterCase2.find(r => r.workspaceName === 'root-beta' && r.id !== inspectorRunB.id)!;
            assert.strictEqual(cancelledRunA.status, 'cancelled');
            assert.strictEqual(passedRunB.status, 'passed');
            assert.strictEqual(computeExecutionCounts(passedRunB).passed, 2);
            assert.strictEqual(activeStepMap.size, 0, 'All active step decorations must be cleared after both runs settle');
            assert.strictEqual(activeExecutions.size, 0);

            // --- Case 3: Failure in Run A while Run B succeeds + same-project concurrency policy ---
            const cts3A = new vscode.CancellationTokenSource();
            const cts3AOverlap = new vscode.CancellationTokenSource();
            const cts3A2 = new vscode.CancellationTokenSource();
            warnings.length = 0;

            const p3A = priv.runHandler(new vscode.TestRunRequest([fileItemA]), cts3A.token, 'run');
            await waitForSpawnCount(5);

            // Overlapping scenario-level request in SAME project + SAME file must be blocked
            const overlapAccepted = await priv.runHandler(new vscode.TestRunRequest([scenarioA1]), cts3AOverlap.token, 'run');
            assert.strictEqual(overlapAccepted, false, 'Overlapping scenario run in same file while feature run is active must be rejected');
            assert.ok(warnings.some(w => w.includes('already running')));

            // Disjoint feature in SAME project must be allowed concurrently
            const p3A2 = priv.runHandler(new vscode.TestRunRequest([fileItemA2]), cts3A2.token, 'run');
            await waitForSpawnCount(6);

            // Crash feature A with exit code 2 while disjoint feature A2 passes cleanly
            const proc3A = spawned[4];
            const proc3A2 = spawned[5];
            proc3A.child.stderr.emit('data', Buffer.from('RuntimeError: root A crashed\n'));
            proc3A.child.exitCode = 2;
            proc3A.child.emit('close', 2);

            proc3A2.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Charge card"}}\n'));
            proc3A2.child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
            proc3A2.child.exitCode = 0;
            proc3A2.child.emit('close', 0);

            await Promise.all([p3A, p3A2]);
            cts3A.dispose();
            cts3AOverlap.dispose();
            cts3A2.dispose();

            const runsAfterCase3 = store.getAllRuns();
            const billingRun = runsAfterCase3.find(r => r.scenarios.some(s => s.scenarioName === 'Charge card'))!;
            const crashedRun = runsAfterCase3.find(r => r.status === 'errored' && r.processError?.message.includes('root A crashed'))!;
            assert.ok(crashedRun, 'Crashed Run A must settle coherently as errored');
            assert.ok(billingRun, 'Disjoint same-project feature run must succeed independently');
            assert.strictEqual(billingRun.status, 'passed');
            assert.strictEqual(computeExecutionCounts(billingRun).passed, 1);
            assert.strictEqual(activeExecutions.size, 0, 'Failure and concurrent paths must leave zero stranded reservations');
        } finally {
            (vscode.window as any).showWarningMessage = origWarn;
            cp.spawn = originalSpawn;
            concurrentController.dispose();
            store.dispose();
            clearAllExecutionReservations();
        }
    });

    test('Scenario comparison integration: same names in different files, multiple Examples blocks, duplicate rows, line-shift edits, and renames through GherkinTestController', async () => {
        clearAllExecutionReservations();
        const wsRoot = vscode.Uri.file(path.join(tempDir, 'compare-ws')).fsPath;
        fs.mkdirSync(path.join(wsRoot, 'v1'), { recursive: true });
        fs.mkdirSync(path.join(wsRoot, 'v2'), { recursive: true });

        const v1Uri = vscode.Uri.file(path.join(wsRoot, 'v1', 'auth.feature'));
        const v2Uri = vscode.Uri.file(path.join(wsRoot, 'v2', 'auth.feature'));
        const pricingUri = vscode.Uri.file(path.join(wsRoot, 'pricing.feature'));

        fs.writeFileSync(v1Uri.fsPath, [
            'Feature: Authentication',
            '  Scenario: Sign in',
            '    Given v1 login'
        ].join('\n'));
        fs.writeFileSync(v2Uri.fsPath, [
            'Feature: Authentication',
            '  Scenario: Sign in',
            '    Given v2 login'
        ].join('\n'));
        fs.writeFileSync(pricingUri.fsPath, [
            'Feature: Pricing',
            '  Scenario: Legacy quote',
            '    Given legacy pricing',
            '  Scenario Outline: Tier pricing',
            '    Given tier <tier> in <region> with <discount>',
            '    Examples: Domestic',
            '      | tier | region | discount |',
            '      | gold | eu     | 10       |',
            '      | gold | eu     | 20       |',
            '    Examples: International',
            '      | tier   | region | discount |',
            '      | gold   | eu     | 10       |',
            '      | silver | us     | 5        |',
            '      | silver | us     | 5        |'
        ].join('\n'));

        const wsFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(wsRoot), name: 'compare-ws', index: 0 };
        (vscode.workspace as any).getWorkspaceFolder = () => wsFolder;

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-compare-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const cmpController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');

        const priv = cmpController as any;
        const v1File = priv.getOrCreateFile(v1Uri);
        const v2File = priv.getOrCreateFile(v2Uri);
        const pricingFile = priv.getOrCreateFile(pricingUri);

        let scenarioStatusesByFile: Record<string, Array<{ line: number; name: string; status: 'passed' | 'failed' }>> = {};

        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const targetArg = args[args.length - 1] || '';
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setTimeout(() => {
                const normalizedTarget = `/${targetArg.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()}`;
                const matchedKey = normalizedTarget.endsWith('/v1/auth.feature')
                    ? 'v1'
                    : normalizedTarget.endsWith('/v2/auth.feature')
                        ? 'v2'
                        : normalizedTarget.endsWith('/pricing.feature')
                            ? 'pricing'
                            : undefined;
                const list = matchedKey ? scenarioStatusesByFile[matchedKey] : [];
                let hadFailure = false;
                for (const sc of list) {
                    if (sc.status === 'failed') {
                        hadFailure = true;
                    }
                    child.stdout.emit('data', Buffer.from(`##VSCODE_BEHAVE_EVENT:${JSON.stringify({ event: 'scenario', data: { line: sc.line, name: sc.name } })}\n`));
                    child.stdout.emit('data', Buffer.from(`##VSCODE_BEHAVE_EVENT:${JSON.stringify({ event: 'scenario_result', data: { line: sc.line, status: sc.status } })}\n`));
                }
                child.emit('close', hadFailure ? 1 : 0);
            }, 10);
            return child;
        };

        const runAll = async () => {
            await priv.parseTestsInFileContents(v1File);
            await priv.parseTestsInFileContents(v2File);
            await priv.parseTestsInFileContents(pricingFile);
            const cts = new vscode.CancellationTokenSource();
            try {
                await priv.runHandler(new vscode.TestRunRequest([v1File, v2File, pricingFile]), cts.token, 'run');
            } finally {
                cts.dispose();
            }
            return store.getLatestRun()!;
        };

        try {
            // Run 1: all unique scenarios pass, one duplicate silver row passes and one fails
            scenarioStatusesByFile = {
                'v1': [{ line: 2, name: 'Sign in', status: 'passed' }],
                'v2': [{ line: 2, name: 'Sign in', status: 'passed' }],
                'pricing': [
                    { line: 2, name: 'Legacy quote', status: 'passed' },
                    { line: 8, name: 'Tier pricing', status: 'passed' },
                    { line: 9, name: 'Tier pricing', status: 'failed' },
                    { line: 12, name: 'Tier pricing', status: 'passed' },
                    { line: 13, name: 'Tier pricing', status: 'passed' },
                    { line: 14, name: 'Tier pricing', status: 'failed' }
                ]
            };
            const run1 = await runAll();
            assert.strictEqual(run1.scenarios.length, 8);

            // Edit v1/auth.feature to shift line numbers (+3 comment lines) and rename "Legacy quote" -> "Modern quote" in pricing.feature
            fs.writeFileSync(v1Uri.fsPath, [
                '# shift line 1',
                '# shift line 2',
                '# shift line 3',
                'Feature: Authentication',
                '  Scenario: Sign in',
                '    Given v1 login'
            ].join('\n'));
            fs.writeFileSync(pricingUri.fsPath, [
                'Feature: Pricing',
                '  Scenario: Modern quote',
                '    Given modern pricing',
                '  Scenario Outline: Tier pricing',
                '    Given tier <tier> in <region> with <discount>',
                '    Examples: Domestic',
                '      | tier | region | discount |',
                '      | gold | eu     | 10       |',
                '      | gold | eu     | 20       |',
                '    Examples: International',
                '      | tier   | region | discount |',
                '      | gold   | eu     | 10       |',
                '      | silver | us     | 5        |',
                '      | silver | us     | 5        |'
            ].join('\n'));

            // Run 2: v1/auth.feature (now line 5!) regresses, v2/auth.feature stays passed,
            // Domestic discount=20 (line 9) is FIXED, International gold (line 12) REGRESSES,
            // both duplicate silver rows (lines 13 & 14) fail, Modern quote fails
            scenarioStatusesByFile = {
                'v1': [{ line: 5, name: 'Sign in', status: 'failed' }],
                'v2': [{ line: 2, name: 'Sign in', status: 'passed' }],
                'pricing': [
                    { line: 2, name: 'Modern quote', status: 'failed' },
                    { line: 8, name: 'Tier pricing', status: 'passed' },
                    { line: 9, name: 'Tier pricing', status: 'passed' },
                    { line: 12, name: 'Tier pricing', status: 'failed' },
                    { line: 13, name: 'Tier pricing', status: 'failed' },
                    { line: 14, name: 'Tier pricing', status: 'failed' }
                ]
            };
            const run2 = await runAll();
            const delta = computeRunComparisonDelta(run2, run1)!;

            // Verify Domestic vs International and 3-column rows produced distinct comparison keys
            const domesticRow1 = run2.scenarios.find(s => s.featureUri?.toLowerCase().includes('pricing.feature') && s.line === 8)!;
            const domesticRow2 = run2.scenarios.find(s => s.featureUri?.toLowerCase().includes('pricing.feature') && s.line === 9)!;
            const intlGoldRow = run2.scenarios.find(s => s.featureUri?.toLowerCase().includes('pricing.feature') && s.line === 12)!;
            assert.strictEqual(domesticRow1.exampleGroup, 'Domestic');
            assert.strictEqual(intlGoldRow.exampleGroup, 'International');
            assert.notStrictEqual(getScenarioComparisonKey(domesticRow1, run2), getScenarioComparisonKey(domesticRow2, run2));
            assert.notStrictEqual(getScenarioComparisonKey(domesticRow1, run2), getScenarioComparisonKey(intlGoldRow, run2));

            // 5 unambiguous matches: v1 Sign in (line shifted 2->5!), v2 Sign in, Domestic 10, Domestic 20, International gold
            assert.strictEqual(delta.matchedCount, 5);
            assert.strictEqual(delta.regressionScenarioIds.length, 2, 'Only v1 Sign in and International gold should be flagged as regressions');
            assert.ok(delta.regressionScenarioIds.some(id => id.includes('/v1/auth.feature') && id.endsWith('#scenario:5')));
            assert.ok(delta.regressionScenarioIds.some(id => id.includes('pricing.feature') && id.endsWith('#scenario:12')));
            assert.strictEqual(delta.fixedScenarioIds.length, 1);
            assert.ok(delta.fixedScenarioIds[0].endsWith('#scenario:9'));

            // Duplicate silver rows (lines 13 & 14) surfaced explicitly as ambiguous without guessing
            assert.strictEqual(delta.ambiguousScenarioIds.length, 2);
            assert.strictEqual(delta.ambiguousMatches.length, 1);
            assert.strictEqual(delta.ambiguousMatches[0].reason, 'duplicate_in_both');

            // Renamed scenario ("Legacy quote" -> "Modern quote" at identical line 2) NOT guessed as regression
            assert.strictEqual(delta.unmatchedScenarioIds.length, 1);
            assert.ok(delta.unmatchedScenarioIds[0].includes('pricing.feature#scenario:2'));
            assert.strictEqual(delta.removedPreviousScenarioIds.length, 1);
            assert.ok(delta.removedPreviousScenarioIds[0].includes('pricing.feature#scenario:2'));
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            cp.spawn = originalSpawn;
            cmpController.dispose();
            store.dispose();
            clearAllExecutionReservations();
        }
    });

    test('Comparison accuracy integration: GherkinTestController records full vs partial selection metadata and suppresses misleading wall-clock speedup on smoke subset', async () => {
        clearAllExecutionReservations();
        const wsRoot = vscode.Uri.file(path.join(tempDir, 'acc-ws')).fsPath;
        fs.mkdirSync(wsRoot, { recursive: true });
        const suiteUri = vscode.Uri.file(path.join(wsRoot, 'suite.feature'));
        fs.writeFileSync(suiteUri.fsPath, [
            'Feature: Core Suite',
            '  @smoke',
            '  Scenario: Fast Smoke',
            '    Given smoke check',
            '  Scenario: Heavy Batch',
            '    Given batch job',
            '  Scenario: Broken Report',
            '    Given failing report'
        ].join('\n'));

        const wsFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(wsRoot), name: 'acc-ws', index: 0 };
        (vscode.workspace as any).getWorkspaceFolder = () => wsFolder;

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-acc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const accController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');

        const priv = accController as any;
        const fileItem = priv.getOrCreateFile(suiteUri);
        await priv.parseTestsInFileContents(fileItem);
        const smokeScenarioItem = priv.findItemByLineRecursive(fileItem, 3) as vscode.TestItem;
        assert.ok(smokeScenarioItem);

        let nextRunResults: Array<{ line: number; name: string; status: 'passed' | 'failed'; stepDurationSec: number }> = [];
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setTimeout(() => {
                let hadFailure = false;
                for (const sc of nextRunResults) {
                    if (sc.status === 'failed') { hadFailure = true; }
                    child.stdout.emit('data', Buffer.from(`##VSCODE_BEHAVE_EVENT:${JSON.stringify({ event: 'scenario', data: { line: sc.line, name: sc.name } })}\n`));
                    child.stdout.emit('data', Buffer.from(`##VSCODE_BEHAVE_EVENT:${JSON.stringify({ event: 'step', data: { line: sc.line + 1, keyword: 'Given', name: 'step', status: sc.status, duration: sc.stepDurationSec } })}\n`));
                    child.stdout.emit('data', Buffer.from(`##VSCODE_BEHAVE_EVENT:${JSON.stringify({ event: 'scenario_result', data: { line: sc.line, status: sc.status } })}\n`));
                }
                child.emit('close', hadFailure ? 1 : 0);
            }, 10);
            return child;
        };

        try {
            // 1. Full workspace run (request.include omitted) -> selection.kind === 'full'
            nextRunResults = [
                { line: 3, name: 'Fast Smoke', status: 'passed', stepDurationSec: 0.05 },
                { line: 5, name: 'Heavy Batch', status: 'passed', stepDurationSec: 0.4 },
                { line: 7, name: 'Broken Report', status: 'failed', stepDurationSec: 0.3 }
            ];
            const ctsFull1 = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest(), ctsFull1.token, 'run');
            ctsFull1.dispose();
            const fullRun1 = store.getLatestRun()!;
            assert.strictEqual(fullRun1.selection?.kind, 'full');

            // 2. Partial smoke run (single scenario selected) -> selection.kind === 'partial'
            nextRunResults = [
                { line: 3, name: 'Fast Smoke', status: 'passed', stepDurationSec: 0.08 }
            ];
            const ctsPartial = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([smokeScenarioItem]), ctsPartial.token, 'run');
            ctsPartial.dispose();
            const partialRun = store.getLatestRun()!;
            assert.strictEqual(partialRun.selection?.kind, 'partial');

            const partialDelta = computeRunComparisonDelta(partialRun, fullRun1)!;
            assert.strictEqual(partialDelta.comparability, 'partial');
            assert.ok(partialDelta.comparabilityReasons.includes('partial_selection'));
            assert.strictEqual(partialDelta.wallClockDeltaMs, undefined, 'Smaller smoke selection must never report a misleading wall-clock speedup');
            assert.strictEqual(partialDelta.passRateDenominator, 1);
            assert.strictEqual(partialDelta.passRateDelta, 0, 'Common smoke test passed in both runs (0% delta, not fake +33.3%)');
            assert.strictEqual(partialDelta.notSelectedScenarioIds.length, 2);
            assert.strictEqual(partialDelta.removedScenarioIds.length, 0);

            // 3. Second full run -> full comparability with explicit wall-clock and common accumulated timing
            nextRunResults = [
                { line: 3, name: 'Fast Smoke', status: 'passed', stepDurationSec: 0.05 },
                { line: 5, name: 'Heavy Batch', status: 'passed', stepDurationSec: 0.35 },
                { line: 7, name: 'Broken Report', status: 'passed', stepDurationSec: 0.25 }
            ];
            const ctsFull2 = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest(), ctsFull2.token, 'run');
            ctsFull2.dispose();
            const fullRun2 = store.getLatestRun()!;
            assert.strictEqual(fullRun2.selection?.kind, 'full');

            const fullDelta = computeRunComparisonDelta(fullRun2, fullRun1)!;
            assert.strictEqual(fullDelta.comparability, 'full');
            assert.strictEqual(fullDelta.matchedCount, 3);
            assert.strictEqual(fullDelta.passRateDenominator, 3);
            assert.strictEqual(fullDelta.fixedScenarioIds.length, 1);
            assert.strictEqual(typeof fullDelta.wallClockDeltaMs, 'number');
            assert.strictEqual(fullDelta.commonMeasuredDurationCount, 3);
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            cp.spawn = originalSpawn;
            accController.dispose();
            store.dispose();
            clearAllExecutionReservations();
        }
    });

    test('Scenario Outline Results integration: AST metadata for multi-block, duplicate/escaped/long cells, empty table, skipped row, partial rerun, and Inspector/native agreement', async () => {
        clearAllExecutionReservations();
        const wsRoot = vscode.Uri.file(path.join(tempDir, 'outline-int-ws')).fsPath;
        fs.mkdirSync(wsRoot, { recursive: true });
        const longText = 'long-value-' + 'Z'.repeat(260);
        const outlineUri = vscode.Uri.file(path.join(wsRoot, 'matrix.feature'));
        fs.writeFileSync(outlineUri.fsPath, [
            'Feature: Outline Matrix',                                      // 1
            '  Scenario Outline: Empty Examples Outline',                   // 2
            '    Given empty <val>',                                        // 3
            '    Examples: No Rows Yet',                                    // 4
            '      | val |',                                                // 5
            '  Scenario Outline: Payment Matrix',                           // 6
            '    Given payment <tier> with <payload> in <region>',          // 7
            '    Examples: Standard',                                       // 8
            '      | tier   | payload             | region |',              // 9
            '      | gold   | a\\|b\\\\c          | eu     |',              // 10 (escaped pipe & backslash)
            '      | gold   | a\\|b\\\\c          | eu     |',              // 11 (duplicate values)
            '    Examples: Extended',                                       // 12
            '      | tier   | payload             | region |',              // 13
            `      | silver | ${longText}         | us     |`,              // 14 (long cell)
            '      | bronze | skipped-row         | apac   |'               // 15 (skipped row)
        ].join('\n'));

        const wsFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(wsRoot), name: 'outline-int-ws', index: 0 };
        (vscode.workspace as any).getWorkspaceFolder = () => wsFolder;

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-outline-int-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const outlineController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');

        const priv = outlineController as any;
        const fileItem = priv.getOrCreateFile(outlineUri);
        await priv.parseTestsInFileContents(fileItem);

        // Locate empty Examples block item and empty Scenario Outline item
        const emptyOutlineItem = priv.findItemByLineRecursive(fileItem, 2) as vscode.TestItem;
        let emptyExamplesItem: vscode.TestItem | undefined;
        emptyOutlineItem.children.forEach(c => {
            if (c.id.includes('#examples:4')) {
                emptyExamplesItem = c;
            }
        });
        assert.ok(emptyOutlineItem && emptyExamplesItem, 'Empty Examples block must parse cleanly into Test Explorer without crashing');

        const nativeByLine = new Map<number, string>();
        const origCreate = priv.controller.createTestRun;
        priv.controller.createTestRun = (req: any) => {
            const run = origCreate.call(priv.controller, req);
            const record = (it: vscode.TestItem, st: string) => {
                const ln = extractLineFromId(it.id);
                if (ln !== undefined) { nativeByLine.set(ln, st); }
            };
            run.passed = (it: vscode.TestItem) => record(it, 'passed');
            run.failed = (it: vscode.TestItem) => record(it, 'failed');
            run.errored = (it: vscode.TestItem) => record(it, 'errored');
            run.skipped = (it: vscode.TestItem) => record(it, 'skipped');
            return run;
        };

        const spawnedTargets: string[] = [];
        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const targetArg = args[args.length - 1] || '';
            spawnedTargets.push(targetArg);
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setTimeout(() => {
                if (targetArg.endsWith(':11')) {
                    // Single-row rerun of line 11 (now passes!)
                    child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":11,"name":"Payment Matrix"}}\n'));
                    child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":7,"keyword":"Given","name":"payment gold with a|b\\\\c in eu","status":"passed","duration":0.015}}\n'));
                    child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":11,"status":"passed"}}\n'));
                    child.emit('close', 0);
                    return;
                }
                // Full file run: line 10 passes, duplicate line 11 fails, long line 14 passes, line 15 skipped
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":10,"name":"Payment Matrix"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":7,"keyword":"Given","name":"payment gold with a|b\\\\c in eu","status":"passed","duration":0.02}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":10,"status":"passed"}}\n'));

                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":11,"name":"Payment Matrix"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":7,"keyword":"Given","name":"payment gold with a|b\\\\c in eu","status":"failed","duration":0.03,"error_message":"AssertionError: duplicate mismatch"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":11,"status":"failed","error_message":"AssertionError: duplicate mismatch"}}\n'));

                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":14,"name":"Payment Matrix"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":7,"keyword":"Given","name":"payment silver in us","status":"passed","duration":0.04}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":14,"status":"passed"}}\n'));

                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":15,"name":"Payment Matrix"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":15,"status":"skipped","skip_reason":"@wip tag excluded"}}\n'));

                child.emit('close', 1);
            }, 10);
            return child;
        };

        try {
            // 1. Running empty Examples block or empty Scenario Outline must NOT broaden scope or spawn Behave
            const ctsEmptyEx = new vscode.CancellationTokenSource();
            const ranEmptyEx = await priv.runHandler(new vscode.TestRunRequest([emptyExamplesItem!]), ctsEmptyEx.token, 'run');
            ctsEmptyEx.dispose();
            assert.strictEqual(ranEmptyEx, false, 'Empty Examples table must not run or broaden scope');

            const ctsEmptyOut = new vscode.CancellationTokenSource();
            const ranEmptyOut = await priv.runHandler(new vscode.TestRunRequest([emptyOutlineItem]), ctsEmptyOut.token, 'run');
            ctsEmptyOut.dispose();
            assert.strictEqual(ranEmptyOut, false, 'Scenario Outline with empty Examples table must not spawn Behave');
            assert.strictEqual(spawnedTargets.length, 0);

            // 2. Full file execution maps every row to exact original AST metadata and matches native Testing outcomes
            const ctsFull = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), ctsFull.token, 'run');
            ctsFull.dispose();

            const fullRun = store.getLatestRun()!;
            assert.strictEqual(fullRun.scenarios.length, 4, 'Only the 4 executable rows from Payment Matrix should be enqueued');
            assert.strictEqual(nativeByLine.get(10), 'passed');
            assert.strictEqual(nativeByLine.get(11), 'failed');
            assert.strictEqual(nativeByLine.get(14), 'passed');
            assert.strictEqual(nativeByLine.get(15), 'skipped');

            const row10 = fullRun.scenarios.find(s => s.line === 10)!;
            const outlineView = buildScenarioOutlineResults(fullRun, row10, { isWorkspaceTrusted: true })!;
            assert.strictEqual(outlineView.blocks.length, 2);
            assert.strictEqual(outlineView.blocks[0].groupName, 'Standard');
            assert.strictEqual(outlineView.blocks[0].groupLine, 8);
            assert.deepStrictEqual(outlineView.blocks[0].columns, ['tier', 'payload', 'region']);
            assert.strictEqual(outlineView.blocks[0].rows.length, 2);
            assert.strictEqual(outlineView.blocks[0].rows[0].values[1], 'a|b\\c', 'Escaped Gherkin pipe & backslash must unescape cleanly from AST');
            assert.strictEqual(outlineView.blocks[0].rows[0].status, 'passed');
            assert.strictEqual(outlineView.blocks[0].rows[1].values[1], 'a|b\\c', 'Duplicate row values preserved independently');
            assert.strictEqual(outlineView.blocks[0].rows[1].status, 'failed');

            assert.strictEqual(outlineView.blocks[1].groupName, 'Extended');
            assert.strictEqual(outlineView.blocks[1].groupLine, 12);
            assert.strictEqual(outlineView.blocks[1].rows[0].values[1], longText, 'Long cell value preserved verbatim from AST');
            assert.strictEqual(outlineView.blocks[1].rows[0].status, 'passed');
            assert.strictEqual(outlineView.blocks[1].rows[1].status, 'skipped');
            assert.strictEqual(outlineView.blocks[1].rows[1].durationMs, undefined);

            // Snapshot exposes precomputed outlineResultsByScenarioId for Inspector rendering
            const snap = buildInspectorSnapshot(store, fullRun.id);
            assert.ok(snap.selectedRun?.outlineResultsByScenarioId?.[row10.id]);
            assert.strictEqual(snap.selectedRun?.outlineResultsByScenarioId?.[row10.id].blocks.length, 2);

            // 3. Reusing existing rerunTarget on exact row line 11 executes ONLY line 11 (partial selection) and succeeds cleanly
            spawnedTargets.length = 0;
            nativeByLine.clear();
            const rerunRes = await outlineController.rerunTarget(outlineUri, 11);
            assert.strictEqual(rerunRes.executed, true);
            assert.strictEqual(spawnedTargets.length, 1);
            assert.ok(spawnedTargets[0].endsWith(':11'), 'Row rerun must reuse TestController and target exact line 11');
            assert.strictEqual(nativeByLine.get(11), 'passed');

            const partialRun = store.getLatestRun()!;
            assert.strictEqual(partialRun.status, 'passed');
            assert.strictEqual(partialRun.scenarios.length, 1);
            const partialView = buildScenarioOutlineResults(partialRun, partialRun.scenarios[0], { isWorkspaceTrusted: true })!;
            assert.strictEqual(partialView.isPartialSelection, true);
            assert.strictEqual(partialView.totalRows, 1);
            assert.strictEqual(partialView.blocks[0].groupName, 'Standard');
            assert.strictEqual(partialView.blocks[0].rows[0].line, 11);
            assert.strictEqual(partialView.blocks[0].rows[0].status, 'passed');
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            cp.spawn = originalSpawn;
            outlineController.dispose();
            store.dispose();
            clearAllExecutionReservations();
        }
    });

    test('Historical metadata integration: editing or deleting feature after run preserves original duplicate row values, marks stale/deleted navigation, and recovers cleanly on new run', async () => {
        clearAllExecutionReservations();
        const wsRoot = vscode.Uri.file(path.join(tempDir, 'hist-int-ws')).fsPath;
        fs.mkdirSync(wsRoot, { recursive: true });
        const historyUri = vscode.Uri.file(path.join(wsRoot, 'history.feature'));
        const freshUri = vscode.Uri.file(path.join(wsRoot, 'fresh.feature'));

        fs.writeFileSync(historyUri.fsPath, [
            'Feature: Order History',           // 1
            '  Scenario Outline: Order tiers',  // 2
            '    Given tier <tier> for <amt>',  // 3
            '    Examples: Original Block',     // 4
            '      | tier   | amt |',           // 5
            '      | gold   | 100 |',           // 6 (duplicate 1)
            '      | gold   | 100 |',           // 7 (duplicate 2)
            '      | silver | 50  |'            // 8
        ].join('\n'));
        fs.writeFileSync(freshUri.fsPath, [
            'Feature: Fresh Suite',
            '  Scenario: Healthy check',
            '    Given ok'
        ].join('\n'));

        const wsFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(wsRoot), name: 'hist-int-ws', index: 0 };
        (vscode.workspace as any).getWorkspaceFolder = () => wsFolder;

        const store = new ExecutionResultStore();
        const uniqueId = `gherkin-tests-hist-int-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const histController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');

        const priv = histController as any;
        const historyFileItem = priv.getOrCreateFile(historyUri);
        const freshFileItem = priv.getOrCreateFile(freshUri);
        await priv.parseTestsInFileContents(historyFileItem);
        await priv.parseTestsInFileContents(freshFileItem);

        cp.spawn = (cmd: string, args?: string[], opts?: any) => {
            if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                return originalSpawn(cmd, args, opts);
            }
            const targetArg = args[args.length - 1] || '';
            const child: any = new EventEmitter();
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.kill = () => {};
            setTimeout(() => {
                if (targetArg.toLowerCase().includes('fresh.feature')) {
                    child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Healthy check"}}\n'));
                    child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
                    child.emit('close', 0);
                    return;
                }
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":6,"name":"Order tiers"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":6,"status":"passed"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":7,"name":"Order tiers"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":7,"status":"failed","error_message":"AssertionError: row 7 failed"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":8,"name":"Order tiers"}}\n'));
                child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":8,"status":"passed"}}\n'));
                child.emit('close', 1);
            }, 10);
            return child;
        };

        try {
            // 1. Run 1 captures immutable source snapshot & exact duplicate row metadata
            const cts1 = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([historyFileItem]), cts1.token, 'run');
            cts1.dispose();

            const run1 = store.getLatestRun()!;
            assert.ok(run1.sourceSnapshots && Object.keys(run1.sourceSnapshots).length === 1, 'Run start must capture source snapshot');
            const snapCurrent = buildInspectorSnapshot(store, undefined);
            assert.strictEqual(snapCurrent.selectedRun?.hasStaleSources, false);
            assert.strictEqual(snapCurrent.selectedRun?.hasDeletedSources, false);
            assert.strictEqual(snapCurrent.selectedRun?.scenarios[0].sourceFreshness?.state, 'current');

            // 2. Edit feature heavily on disk & re-parse TestController (rename feature/outline, overwrite cell values, shift lines)
            fs.writeFileSync(historyUri.fsPath, [
                '# Added header comment',
                'Feature: Completely Renamed Feature',
                '  Scenario Outline: Renamed Outline',
                '    Given tier <tier> for <amt>',
                '    Examples: Replaced Block',
                '      | tier     | amt |',
                '      | platinum | 999 |'
            ].join('\n'));
            await priv.parseTestsInFileContents(historyFileItem);

            // Historical Run 1 MUST remain completely unchanged (never reconstructed from edited file!)
            const snapAfterEdit = buildInspectorSnapshot(store, undefined);
            assert.strictEqual(snapAfterEdit.selectedRun?.hasStaleSources, true, 'Edited feature must flag stale navigation');
            assert.strictEqual(snapAfterEdit.selectedRun?.hasDeletedSources, false);
            assert.strictEqual(snapAfterEdit.selectedRun?.scenarios.length, 3);
            assert.strictEqual(snapAfterEdit.selectedRun?.scenarios[0].featureName, 'Order History');
            assert.strictEqual(snapAfterEdit.selectedRun?.scenarios[0].scenarioName, 'Order tiers');
            assert.deepStrictEqual(snapAfterEdit.selectedRun?.scenarios[0].exampleValues, ['gold', '100']);
            assert.deepStrictEqual(snapAfterEdit.selectedRun?.scenarios[1].exampleValues, ['gold', '100']);
            assert.strictEqual(snapAfterEdit.selectedRun?.scenarios[0].status, 'passed');
            assert.strictEqual(snapAfterEdit.selectedRun?.scenarios[1].status, 'failed');
            assert.strictEqual(snapAfterEdit.selectedRun?.scenarios[0].sourceFreshness?.state, 'modified');

            const editedRowId = snapAfterEdit.selectedRun!.scenarios[0].id;
            const editedOutline = snapAfterEdit.selectedRun!.outlineResultsByScenarioId![editedRowId];
            assert.strictEqual(editedOutline.blocks[0].groupName, 'Original Block');
            assert.deepStrictEqual(editedOutline.blocks[0].rows[0].values, ['gold', '100']);
            assert.strictEqual(editedOutline.blocks[0].rows[0].isStaleNavigation, true);
            assert.strictEqual(editedOutline.blocks[0].rows[0].canNavigate, true);

            // 3. Delete feature from disk -> historical results STILL preserved, navigation/rerun disabled cleanly
            fs.unlinkSync(historyUri.fsPath);
            const snapAfterDelete = buildInspectorSnapshot(store, undefined);
            assert.strictEqual(snapAfterDelete.selectedRun?.hasDeletedSources, true, 'Deleted feature must be detected');
            assert.strictEqual(snapAfterDelete.selectedRun?.scenarios[0].sourceFreshness?.state, 'deleted');
            assert.deepStrictEqual(snapAfterDelete.selectedRun?.scenarios[0].exampleValues, ['gold', '100']);

            const deletedOutline = snapAfterDelete.selectedRun!.outlineResultsByScenarioId![editedRowId];
            assert.strictEqual(deletedOutline.blocks[0].rows[0].isStaleNavigation, true);
            assert.strictEqual(deletedOutline.blocks[0].rows[0].canNavigate, false, 'Deleted source must disable navigation');
            assert.strictEqual(deletedOutline.blocks[0].rows[0].canRerun, false, 'Deleted source must disable row rerun');

            // Failed rerun path on deleted file leaves no inconsistent state
            const failedRerun = await histController.rerunTarget(historyUri, 6);
            assert.strictEqual(failedRerun.executed, false);
            assert.ok(failedRerun.reason?.includes('no longer exists'));
            assert.strictEqual(activeExecutions.size, 0);

            // 4. Normal success case on fresh.feature immediately afterwards stays healthy and unaffected
            const ctsFresh = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([freshFileItem]), ctsFresh.token, 'run');
            ctsFresh.dispose();
            const freshSnap = buildInspectorSnapshot(store, undefined);
            assert.strictEqual(freshSnap.selectedRun?.status, 'passed');
            assert.strictEqual(freshSnap.selectedRun?.hasStaleSources, false);
            assert.strictEqual(freshSnap.selectedRun?.hasDeletedSources, false);
            assert.strictEqual(freshSnap.selectedRun?.scenarios[0].sourceFreshness?.state, 'current');
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            cp.spawn = originalSpawn;
            histController.dispose();
            store.dispose();
            clearAllExecutionReservations();
        }
    });

    test('Counter consistency integration: duplicate events, hook failure, partial run, outline rows counted once, unknown status never inferred as pass, and normal recovery', async () => {
        clearAllExecutionReservations();
        const wsRoot = path.join(tempDir, 'counters-integration-ws');
        fs.mkdirSync(wsRoot, { recursive: true });

        const mixedUri = vscode.Uri.file(path.join(wsRoot, 'mixed.feature'));
        const cleanUri = vscode.Uri.file(path.join(wsRoot, 'clean.feature'));

        fs.writeFileSync(mixedUri.fsPath, [
            'Feature: Counter Consistency',
            '  Scenario Outline: Payment tiers',
            '    Given tier <tier>',
            '    Examples: Standard',
            '      | tier   |',
            '      | silver |',
            '      | gold   |',
            '  Scenario: Unknown status scenario',
            '    Given ambiguous runner result',
            '  Scenario: Unreached scenario',
            '    Given never reached in partial run'
        ].join('\n'));

        fs.writeFileSync(cleanUri.fsPath, [
            'Feature: Clean Recovery',
            '  Scenario: Normal pass',
            '    Given healthy state'
        ].join('\n'));

        const wsFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(wsRoot), name: 'counters-integration-ws', index: 0 };
        (vscode.workspace as any).getWorkspaceFolder = () => wsFolder;

        const store = new ExecutionResultStore({ maxCompletedRuns: 10 });
        const uniqueId = `gherkin-tests-cnt-int-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const cntController = new GherkinTestController(mockCtx, configService, uniqueId, store);
        const priv = cntController as any;
        const origCreateTestRun = priv.controller.createTestRun.bind(priv.controller);
        const nativeEvents: Array<{ kind: string; id: string }> = [];
        priv.controller.createTestRun = (request: vscode.TestRunRequest) => {
            const realRun = origCreateTestRun(request);
            return {
                ...realRun,
                enqueued: (i: vscode.TestItem) => { realRun.enqueued(i); },
                started: (i: vscode.TestItem) => { realRun.started(i); },
                passed: (i: vscode.TestItem, d?: number) => {
                    nativeEvents.push({ kind: 'passed', id: i.id });
                    realRun.passed(i, d);
                },
                failed: (i: vscode.TestItem, m: any, d?: number) => {
                    nativeEvents.push({ kind: 'failed', id: i.id });
                    realRun.failed(i, m, d);
                },
                errored: (i: vscode.TestItem, m: any, d?: number) => {
                    nativeEvents.push({ kind: 'errored', id: i.id });
                    realRun.errored(i, m, d);
                },
                skipped: (i: vscode.TestItem) => {
                    nativeEvents.push({ kind: 'skipped', id: i.id });
                    realRun.skipped(i);
                },
                appendOutput: (o: string, l?: vscode.Location, i?: vscode.TestItem) => { realRun.appendOutput(o, l, i); },
                end: () => { realRun.end(); }
            };
        };

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');
        let spawnSeq = 0;

        try {
            const mixedFileItem = priv.getOrCreateFile(mixedUri);
            await priv.parseTestsInFileContents(mixedFileItem);

            const cleanFileItem = priv.getOrCreateFile(cleanUri);
            await priv.parseTestsInFileContents(cleanFileItem);

            cp.spawn = (cmd: string, args?: string[], opts?: any) => {
                if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                    return originalSpawn(cmd, args, opts);
                }
                spawnSeq++;
                const seq = spawnSeq;
                const child = new EventEmitter() as any;
                child.stdout = new EventEmitter();
                child.stderr = new EventEmitter();
                child.pid = 7900 + seq;
                child.killed = false;
                child.exitCode = null;
                child.kill = () => { child.killed = true; return true; };

                setTimeout(() => {
                    if (seq === 1) {
                        // Row 1 (line 6): passes, plus duplicate step and duplicate scenario_result
                        child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":6,"name":"Payment tiers -- @1.1 Standard"}}\n'));
                        child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step_start","data":{"line":3,"keyword":"Given","name":"tier silver"}}\n'));
                        child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":3,"keyword":"Given","name":"tier silver","status":"passed","duration":0.02}}\n'));
                        child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":3,"keyword":"Given","name":"tier silver","status":"passed","duration":0.02}}\n'));
                        child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":6,"status":"passed"}}\n'));
                        child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":6,"status":"failed","error_message":"duplicate"}}\n'));

                        // Row 2 (line 7): hook failure
                        child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":7,"name":"Payment tiers -- @1.2 Standard"}}\n'));
                        child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":7,"status":"hook_error","error_message":"RuntimeError: before_scenario failed"}}\n'));

                        // Scenario 3 (line 8): unknown/unrecognized status — MUST NOT be marked passed!
                        child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":8,"name":"Unknown status scenario"}}\n'));
                        child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":8,"status":"mystery_state"}}\n'));

                        // Scenario 4 (line 10): omitted (partial run -> not_executed)
                        child.exitCode = 1;
                        child.emit('close', 1);
                    } else {
                        // Clean recovery run
                        child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"Normal pass"}}\n'));
                        child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step_start","data":{"line":3,"keyword":"Given","name":"healthy state"}}\n'));
                        child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":3,"keyword":"Given","name":"healthy state","status":"passed","duration":0.01}}\n'));
                        child.stdout.emit('data', Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":2,"status":"passed"}}\n'));
                        child.exitCode = 0;
                        child.emit('close', 0);
                    }
                }, 10);

                return child;
            };

            // 1. Run mixed.feature (4 executable leaves: 2 outline rows + 2 regular scenarios)
            const cts1 = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([mixedFileItem]), cts1.token, 'run');
            cts1.dispose();

            const mixedRun = store.getLatestRun()!;
            const mixedCounts = computeExecutionCounts(mixedRun);
            assert.strictEqual(mixedCounts.selected, 4, 'Outline parent must not inflate selected leaf count');
            assert.strictEqual(mixedCounts.discovered, 4, 'Each outline row and scenario must be counted exactly once');
            assert.strictEqual(mixedCounts.total, 4);
            assert.strictEqual(mixedCounts.passed, 1);
            assert.strictEqual(mixedCounts.errored, 1);
            assert.strictEqual(mixedCounts.failedTotal, 1);
            assert.strictEqual(mixedCounts.executed, 2);
            assert.strictEqual(mixedCounts.unknown, 1);
            assert.strictEqual(mixedCounts.notExecuted, 1);
            assert.strictEqual(mixedCounts.passRatePercent, 50);

            const unknownNative = nativeEvents.filter(e => e.id.endsWith('#scenario:8'));
            assert.strictEqual(unknownNative.length, 1);
            assert.strictEqual(unknownNative[0].kind, 'errored', 'Native Testing must never infer pass for unknown status');

            const row1Native = nativeEvents.filter(e => e.id.endsWith('#scenario:6'));
            assert.strictEqual(row1Native.length, 1, 'Duplicate scenario_result must settle native leaf exactly once');
            assert.strictEqual(row1Native[0].kind, 'passed');

            // 2. Normal success run afterwards stays completely clean
            const cts2 = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([cleanFileItem]), cts2.token, 'run');
            cts2.dispose();

            const cleanRun = store.getLatestRun()!;
            const cleanCounts = computeExecutionCounts(cleanRun);
            assert.strictEqual(cleanRun.status, 'passed');
            assert.strictEqual(cleanCounts.selected, 1);
            assert.strictEqual(cleanCounts.discovered, 1);
            assert.strictEqual(cleanCounts.executed, 1);
            assert.strictEqual(cleanCounts.passed, 1);
            assert.strictEqual(cleanCounts.failedTotal, 0);
            assert.strictEqual(cleanCounts.passRatePercent, 100);
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            cp.spawn = originalSpawn;
            cntController.dispose();
            store.dispose();
            clearAllExecutionReservations();
        }
    });
});
