import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { GherkinPowerToolsCommands } from '../../commands';
import { ContextualFeatureDiscoveryService } from '../../contextualDiscovery';
import { WorkspaceGraph } from '../../graph';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

async function getRegisteredCommandsSet(): Promise<Set<string>> {
    const ext = vscode.extensions.all.find(e => e.packageJSON?.name === 'vscode-gherkin-powertools');
    if (ext && !ext.isActive) {
        await ext.activate();
    }
    const commands = await vscode.commands.getCommands(true);
    return new Set(commands);
}

suite('Contextual Feature Discovery Test Suite', () => {
    let mockContext: vscode.ExtensionContext;
    let mockGraph: WorkspaceGraph;
    let mockGlobalState: any;
    let service: ContextualFeatureDiscoveryService;
    let commandsExecuted: string[] = [];
    let informationMessagesShown: { message: string, items: string[] }[] = [];
    let warningMessagesShown: string[] = [];
    let mockDiagnostics: vscode.Diagnostic[] = [];

    setup(() => {
        commandsExecuted = [];
        informationMessagesShown = [];
        warningMessagesShown = [];
        mockDiagnostics = [];

        mockGlobalState = {
            state: {} as Record<string, any>,
            get: function(key: string, defaultValue?: any) {
                return this.state[key] !== undefined ? this.state[key] : defaultValue;
            },
            update: async function(key: string, value: any) {
                this.state[key] = value;
            }
        };

        mockContext = {
            subscriptions: [],
            globalState: mockGlobalState
        } as unknown as vscode.ExtensionContext;

        mockGraph = {
            currentGeneration: {
                getAllNodes: () => []
            }
        } as unknown as WorkspaceGraph;

        const originalGetDiagnostics = vscode.languages.getDiagnostics;
        (vscode.languages as any).getDiagnostics = (_uri: vscode.Uri) => {
            return mockDiagnostics;
        };

        const originalShowInformationMessage = vscode.window.showInformationMessage;
        (vscode.window as any).showInformationMessage = async (message: string, ...items: string[]) => {
            informationMessagesShown.push({ message, items });
            // Always click "Try it" for tests unless specified otherwise
            return items[0];
        };

        const originalShowWarningMessage = vscode.window.showWarningMessage;
        (vscode.window as any).showWarningMessage = async (message: string) => {
            warningMessagesShown.push(message);
            return undefined;
        };

        const originalExecuteCommand = vscode.commands.executeCommand;
        (vscode.commands as any).executeCommand = async (command: string, ..._rest: any[]) => {
            commandsExecuted.push(command);
        };

        service = new ContextualFeatureDiscoveryService(mockContext, mockGraph);

        // Store originals to restore later
        (service as any)._originals = {
            getDiagnostics: originalGetDiagnostics,
            showInformationMessage: originalShowInformationMessage,
            showWarningMessage: originalShowWarningMessage,
            executeCommand: originalExecuteCommand
        };
    });

    teardown(() => {
        service.dispose();
        const originals = (service as any)._originals;
        if (originals) {
            (vscode.languages as any).getDiagnostics = originals.getDiagnostics;
            (vscode.window as any).showInformationMessage = originals.showInformationMessage;
            (vscode.window as any).showWarningMessage = originals.showWarningMessage;
            (vscode.commands as any).executeCommand = originals.executeCommand;
        }
    });

    test('Formatter Rule triggers when there are many formatting diagnostics', async () => {
        mockDiagnostics = [
            { message: 'Trailing spaces not allowed' } as vscode.Diagnostic,
            { message: 'Wrong indentation' } as vscode.Diagnostic,
            { message: 'Multiple empty lines' } as vscode.Diagnostic,
        ];

        const mockDocument = { languageId: 'feature', uri: vscode.Uri.file('test.feature') } as vscode.TextDocument;
        (service as any).onDidSaveTextDocument(mockDocument);

        // Allow async message to process
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 1);
        assert.ok(informationMessagesShown[0].message.includes('format Gherkin files'));
        assert.strictEqual(commandsExecuted.length, 1);
        assert.strictEqual(commandsExecuted[0], 'editor.action.formatDocument');
    });

    test('Formatter Rule respects "Don\'t show again" state', async () => {
        mockGlobalState.state['discovery.formatterRule.dismissed'] = true;
        
        mockDiagnostics = [
            { message: 'Trailing spaces not allowed' } as vscode.Diagnostic,
            { message: 'Wrong indentation' } as vscode.Diagnostic,
            { message: 'Multiple empty lines' } as vscode.Diagnostic,
        ];

        const mockDocument = { languageId: 'feature', uri: vscode.Uri.file('test.feature') } as vscode.TextDocument;
        (service as any).onDidSaveTextDocument(mockDocument);

        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 0);
    });

    test('Generate Step Rule triggers when there are undefined steps', async () => {
        mockDiagnostics = [
            { message: 'Undefined step: Given something' } as vscode.Diagnostic,
            { message: 'Undefined step: When I do something' } as vscode.Diagnostic,
        ];

        const mockDocument = { languageId: 'feature', uri: vscode.Uri.file('test.feature') } as vscode.TextDocument;
        (service as any).onDidSaveTextDocument(mockDocument);

        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 1);
        assert.ok(informationMessagesShown[0].message.includes('generate Python step definitions'));
        assert.strictEqual(commandsExecuted[0], 'gherkinPowerTools.createStepDefinition');
    });

    test('Dashboard Rule stays silent for 4 features and opens the registered Show Gherkin Health command once for 5 features (matching Alt+Shift+H)', async () => {
        const registeredCommands = await getRegisteredCommandsSet();
        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
        const healthKeybinding = (pkg.contributes?.keybindings || []).find(
            (kb: { key?: string }) => kb.key?.toLowerCase() === 'alt+shift+h'
        );
        assert.ok(healthKeybinding, 'Expected Alt+Shift+H keybinding in package.json');
        assert.strictEqual(
            healthKeybinding.command,
            GherkinPowerToolsCommands.showGherkinHealth.id,
            'Alt+Shift+H must target the shared Show Gherkin Health command ID'
        );
        assert.strictEqual(
            registeredCommands.has('gherkinPowerTools.showDashboard'),
            false,
            'Obsolete gherkinPowerTools.showDashboard command must not be registered'
        );

        // Suppress unrelated Command Center recommendation so assertions isolate Dashboard behavior
        mockGlobalState.state['discovery.commandCenterRule.dismissed'] = true;

        // With 4 features, Dashboard recommendation must NOT trigger
        mockGraph.currentGeneration.getAllNodes = () => [
            { type: 'Feature' } as any,
            { type: 'Feature' } as any,
            { type: 'Feature' } as any,
            { type: 'Feature' } as any
        ];

        const mockEditor = {
            document: { languageId: 'feature', uri: vscode.Uri.file('a.feature') }
        } as vscode.TextEditor;
        (service as any).onDidChangeActiveTextEditor(mockEditor);
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 0, 'Dashboard recommendation must not fire with 4 features');
        assert.strictEqual(commandsExecuted.length, 0);

        // With 5 features, accepting "Try it (Open Dashboard)" executes the real registered Health command exactly once
        mockGraph.currentGeneration.getAllNodes = () => [
            { type: 'Feature' } as any,
            { type: 'Feature' } as any,
            { type: 'Feature' } as any,
            { type: 'Feature' } as any,
            { type: 'Feature' } as any
        ];

        (service as any).onDidChangeActiveTextEditor(mockEditor);
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 1);
        assert.ok(informationMessagesShown[0].message.includes('View metrics'));
        assert.strictEqual(informationMessagesShown[0].items[0], 'Try it (Open Dashboard)');
        assert.strictEqual(commandsExecuted.length, 1, 'Accepting Dashboard tip must execute command exactly once');
        const executedId = commandsExecuted[0];
        assert.strictEqual(executedId, healthKeybinding.command, 'Dashboard recommendation must open the same command as Alt+Shift+H');
        assert.ok(
            registeredCommands.has(executedId),
            `Recommended command "${executedId}" must exist in the live VS Code command registry`
        );
    });

    test('Dashboard Rule does not execute command when cancelled or dismissed, and persists "Don\'t show again"', async () => {
        mockGlobalState.state['discovery.commandCenterRule.dismissed'] = true;
        mockGraph.currentGeneration.getAllNodes = () => Array.from({ length: 5 }, () => ({ type: 'Feature' } as any));
        const mockEditor = {
            document: { languageId: 'feature', uri: vscode.Uri.file('a.feature') }
        } as vscode.TextEditor;

        // 1. User cancels/closes notification (returns undefined)
        (vscode.window as any).showInformationMessage = async (message: string, ...items: string[]) => {
            informationMessagesShown.push({ message, items });
            return undefined;
        };
        (service as any).onDidChangeActiveTextEditor(mockEditor);
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 1);
        assert.strictEqual(commandsExecuted.length, 0, 'Cancelling the tip must not execute any command');
        assert.strictEqual(mockGlobalState.state['discovery.dashboardRule.dismissed'], undefined);

        // 2. Reset session state and click "Don't show again"
        await service.reset();
        mockGlobalState.state['discovery.commandCenterRule.dismissed'] = true;
        informationMessagesShown = [];
        (vscode.window as any).showInformationMessage = async (message: string, ...items: string[]) => {
            informationMessagesShown.push({ message, items });
            return "Don't show again";
        };
        (service as any).onDidChangeActiveTextEditor(mockEditor);
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 1);
        assert.strictEqual(commandsExecuted.length, 0, 'Dismissing the tip must not execute any command');
        assert.strictEqual(mockGlobalState.state['discovery.dashboardRule.dismissed'], true);

        // Re-triggering after dismissal stays silent
        informationMessagesShown = [];
        (service as any).onDidChangeActiveTextEditor(mockEditor);
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.strictEqual(informationMessagesShown.length, 0);
    });

    test('All contextual recommendation commands exist in the live VS Code command registry and execution failures are handled gracefully', async () => {
        const registeredCommands = await getRegisteredCommandsSet();

        // Trigger all 4 contextual rules and verify every dispatched command is registered in VS Code
        mockGraph.currentGeneration.getAllNodes = () => Array.from({ length: 5 }, () => ({ type: 'Feature' } as any));
        mockDiagnostics = [
            { message: 'Trailing spaces not allowed' } as vscode.Diagnostic,
            { message: 'Wrong indentation' } as vscode.Diagnostic,
            { message: 'Multiple empty lines' } as vscode.Diagnostic,
            { message: 'Undefined step: Given something' } as vscode.Diagnostic,
            { message: 'Undefined step: When I act' } as vscode.Diagnostic
        ];
        const mockDoc = { languageId: 'feature', uri: vscode.Uri.file('a.feature') } as vscode.TextDocument;
        const mockEditor = { document: mockDoc } as vscode.TextEditor;

        (service as any).onDidSaveTextDocument(mockDoc);
        (service as any).onDidChangeActiveTextEditor(mockEditor);
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(commandsExecuted.length, 4, 'Expected all 4 contextual recommendation rules to dispatch');
        for (const cmdId of commandsExecuted) {
            assert.ok(
                registeredCommands.has(cmdId),
                `Contextual discovery dispatched unregistered command "${cmdId}"`
            );
        }

        // Verify rejected executeCommand promises are awaited and handled cleanly with a warning message
        await service.reset();
        mockGlobalState.state['discovery.commandCenterRule.dismissed'] = true;
        warningMessagesShown = [];
        (vscode.commands as any).executeCommand = async () => {
            throw new Error('Simulated dashboard open failure');
        };

        await (service as any).showRecommendation(
            'dashboardRule',
            'Tip: open dashboard',
            'Open Dashboard',
            GherkinPowerToolsCommands.showGherkinHealth.id
        );

        assert.strictEqual(warningMessagesShown.length, 1, 'Failed command execution must surface a warning without unhandled rejection');
        assert.ok(warningMessagesShown[0].includes('Open Dashboard'));
        assert.ok(warningMessagesShown[0].includes('Simulated dashboard open failure'));
    });

    test('Command Center Rule triggers on active editor change', async () => {
        const mockEditor = { document: { languageId: 'feature' } } as vscode.TextEditor;
        (service as any).onDidChangeActiveTextEditor(mockEditor);

        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 1);
        assert.ok(informationMessagesShown[0].message.includes('Command Center'));
        assert.strictEqual(commandsExecuted[0], 'gherkinPowerTools.commandCenter');
    });

    test('Does not trigger for non-gherkin files', async () => {
        mockDiagnostics = [
            { message: 'Undefined step: Given something' } as vscode.Diagnostic,
            { message: 'Undefined step: When I do something' } as vscode.Diagnostic,
        ];

        const mockDocument = { languageId: 'python', uri: vscode.Uri.file('test.py') } as vscode.TextDocument;
        (service as any).onDidSaveTextDocument(mockDocument);

        const mockEditor = { document: mockDocument } as vscode.TextEditor;
        (service as any).onDidChangeActiveTextEditor(mockEditor);

        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 0);
    });

    test('Reset clears all session and global state keys', async () => {
        // Setup state indicating dismissed
        mockGlobalState.state['discovery.formatterRule.dismissed'] = true;
        (service as any).sessionDismissed.add('formatterRule');
        
        await service.reset();

        assert.strictEqual(mockGlobalState.state['discovery.formatterRule.dismissed'], undefined);
        assert.strictEqual((service as any).sessionDismissed.has('formatterRule'), false);
    });

    test('Cancellation during dispose aborts asynchronous actions', async () => {
        let resolveMessage: (value: any) => void;
        const promiseMessage = new Promise(resolve => { resolveMessage = resolve; });
        
        (vscode.window as any).showInformationMessage = async (message: string, ...items: string[]) => {
            informationMessagesShown.push({ message, items });
            await promiseMessage; // Blocks the async operation
            return items[0]; // Resolves to 'Try it'
        };

        mockDiagnostics = [
            { message: 'Trailing spaces not allowed' } as vscode.Diagnostic,
            { message: 'Wrong indentation' } as vscode.Diagnostic,
            { message: 'Multiple empty lines' } as vscode.Diagnostic,
        ];
        const mockDocument = { languageId: 'feature', uri: vscode.Uri.file('test.feature') } as vscode.TextDocument;
        
        // Trigger it (does not await)
        (service as any).onDidSaveTextDocument(mockDocument);

        // Wait a tick to let it reach showInformationMessage
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 1);
        
        // Dispose the service (which cancels the token)
        service.dispose();

        // Now resolve the message prompt
        resolveMessage!('Try it');
        
        // Let promises flush
        await new Promise(resolve => setTimeout(resolve, 0));

        // It should NOT have executed the command because it was cancelled
        assert.strictEqual(commandsExecuted.length, 0);
    });
});
