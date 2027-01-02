import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { GherkinCodeActionProvider } from '../../codeAction';
import { GherkinPowerToolsCommands } from '../../commands';
import {
    ContextualFeatureDiscoveryService,
    extractDiagnosticCode,
    isFormattingDiagnostic,
    isUndefinedStepDiagnostic,
    selectStepGenerationCodeAction
} from '../../contextualDiscovery';
import { WorkspaceGraph } from '../../graph';
import { diagnosticRegistry, RuleDiagnostic } from '../../rules';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

async function getRegisteredCommandsSet(filterInternal = true): Promise<Set<string>> {
    const ext = vscode.extensions.all.find(e => e.packageJSON?.name === 'vscode-gherkin-powertools');
    if (ext && !ext.isActive) {
        await ext.activate();
    }
    const commands = await vscode.commands.getCommands(filterInternal);
    return new Set(commands);
}

interface MockFeatureDoc {
    languageId: string;
    uri: vscode.Uri;
    version: number;
    isClosed: boolean;
    lineCount: number;
    lineAt: (line: number) => { text: string };
}

function createMockDocument(
    filePath: string,
    options?: { languageId?: string; version?: number; isClosed?: boolean; lines?: string[] }
): MockFeatureDoc {
    const lines = options?.lines ?? [
        'Feature: Sample',
        '  Scenario: Example',
        '    Given first missing step',
        '    When second missing step'
    ];
    return {
        languageId: options?.languageId ?? 'feature',
        uri: vscode.Uri.file(filePath),
        version: options?.version ?? 1,
        isClosed: options?.isClosed ?? false,
        lineCount: lines.length,
        lineAt: (line: number) => ({ text: lines[Math.min(Math.max(0, line), lines.length - 1)] ?? '' })
    };
}

function createDiagnostic(options: {
    source?: string;
    code?: vscode.Diagnostic['code'];
    message: string;
    severity?: vscode.DiagnosticSeverity;
    line?: number;
}): vscode.Diagnostic {
    const line = options.line ?? 2;
    const diag = new vscode.Diagnostic(
        new vscode.Range(line, 4, line, 24),
        options.message,
        options.severity ?? vscode.DiagnosticSeverity.Warning
    );
    diag.source = options.source;
    diag.code = options.code;
    return diag;
}

suite('Contextual Feature Discovery Test Suite', () => {
    let mockContext: vscode.ExtensionContext;
    let mockGraph: WorkspaceGraph;
    let mockGlobalState: any;
    let service: ContextualFeatureDiscoveryService;
    let commandsExecuted: Array<{ command: string; args: any[] }> = [];
    let informationMessagesShown: { message: string; items: string[] }[] = [];
    let warningMessagesShown: string[] = [];
    let appliedEdits: vscode.WorkspaceEdit[] = [];
    let shownDocuments: Array<{ uri: string; selection?: vscode.Range }> = [];
    let reopenedUris: string[] = [];
    let mockDiagnosticsByUri = new Map<string, vscode.Diagnostic[]>();
    let mockCodeActions: Array<vscode.CodeAction | vscode.Command> = [];
    let mockActiveEditor: vscode.TextEditor | undefined;
    let mockOpenDocuments: vscode.TextDocument[] = [];
    let mockWorkspaceTrusted = true;
    let origActiveEditorDesc: PropertyDescriptor | undefined;
    let origTextDocumentsDesc: PropertyDescriptor | undefined;
    let origIsTrustedDesc: PropertyDescriptor | undefined;

    setup(() => {
        commandsExecuted = [];
        informationMessagesShown = [];
        warningMessagesShown = [];
        appliedEdits = [];
        shownDocuments = [];
        reopenedUris = [];
        mockDiagnosticsByUri = new Map();
        mockCodeActions = [];
        mockActiveEditor = undefined;
        mockOpenDocuments = [];
        mockWorkspaceTrusted = true;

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

        origActiveEditorDesc = Object.getOwnPropertyDescriptor(vscode.window, 'activeTextEditor');
        origTextDocumentsDesc = Object.getOwnPropertyDescriptor(vscode.workspace, 'textDocuments');
        origIsTrustedDesc = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted');

        Object.defineProperty(vscode.window, 'activeTextEditor', {
            get: () => mockActiveEditor,
            configurable: true
        });
        Object.defineProperty(vscode.workspace, 'textDocuments', {
            get: () => mockOpenDocuments,
            configurable: true
        });
        Object.defineProperty(vscode.workspace, 'isTrusted', {
            get: () => mockWorkspaceTrusted,
            configurable: true
        });

        const originalGetDiagnostics = vscode.languages.getDiagnostics;
        (vscode.languages as any).getDiagnostics = (uri?: vscode.Uri) => {
            if (!uri) {
                return [];
            }
            return mockDiagnosticsByUri.get(uri.toString()) ?? [];
        };

        const originalShowInformationMessage = vscode.window.showInformationMessage;
        (vscode.window as any).showInformationMessage = async (message: string, ...items: string[]) => {
            informationMessagesShown.push({ message, items });
            // Always click first button by default unless overridden in a test
            return items[0];
        };

        const originalShowWarningMessage = vscode.window.showWarningMessage;
        (vscode.window as any).showWarningMessage = async (message: string) => {
            warningMessagesShown.push(message);
            return undefined;
        };

        const originalExecuteCommand = vscode.commands.executeCommand;
        (vscode.commands as any).executeCommand = async (command: string, ...args: any[]) => {
            commandsExecuted.push({ command, args });
            if (command === 'vscode.executeCodeActionProvider') {
                return mockCodeActions;
            }
            return undefined;
        };

        const originalApplyEdit = vscode.workspace.applyEdit;
        (vscode.workspace as any).applyEdit = async (edit: vscode.WorkspaceEdit) => {
            appliedEdits.push(edit);
            return true;
        };

        const originalShowTextDocument = vscode.window.showTextDocument;
        (vscode.window as any).showTextDocument = async (
            doc: vscode.TextDocument,
            options?: vscode.TextDocumentShowOptions
        ) => {
            shownDocuments.push({ uri: doc.uri.toString(), selection: options?.selection });
            return { document: doc } as vscode.TextEditor;
        };

        const originalOpenTextDocument = vscode.workspace.openTextDocument;
        (vscode.workspace as any).openTextDocument = async (uriOrOptions: any) => {
            if (uriOrOptions instanceof vscode.Uri) {
                reopenedUris.push(uriOrOptions.toString());
                return createMockDocument(uriOrOptions.fsPath) as unknown as vscode.TextDocument;
            }
            return originalOpenTextDocument.call(vscode.workspace, uriOrOptions);
        };

        service = new ContextualFeatureDiscoveryService(mockContext, mockGraph);

        // Store originals to restore later
        (service as any)._originals = {
            getDiagnostics: originalGetDiagnostics,
            showInformationMessage: originalShowInformationMessage,
            showWarningMessage: originalShowWarningMessage,
            executeCommand: originalExecuteCommand,
            applyEdit: originalApplyEdit,
            showTextDocument: originalShowTextDocument,
            openTextDocument: originalOpenTextDocument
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
            (vscode.workspace as any).applyEdit = originals.applyEdit;
            (vscode.window as any).showTextDocument = originals.showTextDocument;
            (vscode.workspace as any).openTextDocument = originals.openTextDocument;
        }
        if (origActiveEditorDesc) {
            Object.defineProperty(vscode.window, 'activeTextEditor', origActiveEditorDesc);
        }
        if (origTextDocumentsDesc) {
            Object.defineProperty(vscode.workspace, 'textDocuments', origTextDocumentsDesc);
        }
        if (origIsTrustedDesc) {
            Object.defineProperty(vscode.workspace, 'isTrusted', origIsTrustedDesc);
        }
    });

    test('Diagnostic identity helpers handle all Diagnostic.code shapes and reject unrelated sources or codes', () => {
        assert.strictEqual(extractDiagnosticCode('undefined-step'), 'undefined-step');
        assert.strictEqual(extractDiagnosticCode('  inconsistent-formatting  '), 'inconsistent-formatting');
        assert.strictEqual(extractDiagnosticCode(404), '404');
        assert.strictEqual(
            extractDiagnosticCode({ value: 'undefined-step', target: vscode.Uri.parse('https://example.com/docs') }),
            'undefined-step'
        );
        assert.strictEqual(
            extractDiagnosticCode({ value: 7, target: vscode.Uri.parse('https://example.com/docs') }),
            '7'
        );
        assert.strictEqual(extractDiagnosticCode(undefined), undefined);

        // Real extension diagnostics (string and object codes, independent of localized message text)
        assert.strictEqual(
            isUndefinedStepDiagnostic(createDiagnostic({
                source: 'Gherkin Definition',
                code: 'undefined-step',
                message: 'Paso no definido: Dado algo'
            })),
            true
        );
        assert.strictEqual(
            isUndefinedStepDiagnostic(createDiagnostic({
                source: 'Gherkin Definition',
                code: { value: 'undefined-step', target: vscode.Uri.parse('https://example.com/rules#undefined-step') },
                message: 'Nicht definierter Schritt'
            })),
            true
        );
        assert.strictEqual(
            isFormattingDiagnostic(createDiagnostic({
                source: 'Gherkin PowerTools',
                code: { value: 'inconsistent-formatting', target: vscode.Uri.parse('https://example.com/rules#inconsistent-formatting') },
                message: 'Formato inconsistente'
            })),
            true
        );

        // Unrelated extension rules and foreign extensions must be rejected
        assert.strictEqual(
            isUndefinedStepDiagnostic(createDiagnostic({
                source: 'Gherkin PowerTools',
                code: 'oversized-scenario',
                message: 'Undefined step mentioned in rationale text',
                severity: vscode.DiagnosticSeverity.Warning
            })),
            false
        );
        assert.strictEqual(
            isUndefinedStepDiagnostic(createDiagnostic({
                source: 'Other Extension',
                code: 'undefined-step',
                message: 'Undefined step: Given something'
            })),
            false
        );
        assert.strictEqual(
            isFormattingDiagnostic(createDiagnostic({
                source: 'Other Extension',
                code: 'inconsistent-formatting',
                message: 'Trailing spaces not allowed'
            })),
            false
        );
        assert.strictEqual(
            isFormattingDiagnostic(createDiagnostic({
                source: 'Gherkin PowerTools',
                code: 'oversized-scenario',
                message: 'Too many spaces and wrong indentation and empty line'
            })),
            false
        );
    });

    test('Formatter Rule triggers only on extension formatting rule codes when original document context stays intact', async () => {
        const docA = createMockDocument('/ws/features/a.feature', { version: 3 });
        mockOpenDocuments = [docA as unknown as vscode.TextDocument];
        mockActiveEditor = { document: docA } as unknown as vscode.TextEditor;
        mockDiagnosticsByUri.set(docA.uri.toString(), [
            createDiagnostic({
                source: 'Gherkin PowerTools',
                code: 'inconsistent-formatting',
                message: 'Espacios finales en paso 1',
                line: 2
            }),
            createDiagnostic({
                source: 'Gherkin PowerTools',
                code: { value: 'inconsistent-formatting', target: vscode.Uri.parse('https://example.com/fmt') },
                message: 'Espacios finales en paso 2',
                line: 3
            }),
            createDiagnostic({
                source: 'Gherkin PowerTools',
                code: 'inconsistent-formatting',
                message: 'Espacios finales en paso 3',
                line: 4
            })
        ]);

        (service as any).onDidSaveTextDocument(docA as unknown as vscode.TextDocument);
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 1);
        assert.ok(informationMessagesShown[0].message.includes('format Gherkin files'));
        assert.strictEqual(commandsExecuted.length, 1);
        assert.strictEqual(commandsExecuted[0].command, 'editor.action.formatDocument');
    });

    test('Formatter Rule ignores messages containing "space", "indent", or "empty line" from other extensions', async () => {
        const docA = createMockDocument('/ws/features/a.feature', { version: 1 });
        mockOpenDocuments = [docA as unknown as vscode.TextDocument];
        mockActiveEditor = { document: docA } as unknown as vscode.TextEditor;
        mockDiagnosticsByUri.set(docA.uri.toString(), [
            createDiagnostic({ source: 'markdownlint', code: 'MD009', message: 'Trailing spaces found' }),
            createDiagnostic({ source: 'other-linter', code: 'indent', message: 'Wrong indentation level' }),
            createDiagnostic({ source: undefined, code: undefined, message: 'Multiple empty line violations' })
        ]);

        (service as any).onDidSaveTextDocument(docA as unknown as vscode.TextDocument);
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 0, 'Foreign diagnostics must never trigger Formatter tip');
        assert.strictEqual(commandsExecuted.length, 0);
    });

    test('Formatter Rule respects "Don\'t show again" state', async () => {
        mockGlobalState.state['discovery.formatterRule.dismissed'] = true;

        const docA = createMockDocument('/ws/features/a.feature');
        mockOpenDocuments = [docA as unknown as vscode.TextDocument];
        mockActiveEditor = { document: docA } as unknown as vscode.TextEditor;
        mockDiagnosticsByUri.set(docA.uri.toString(), [
            createDiagnostic({ source: 'Gherkin PowerTools', code: 'inconsistent-formatting', message: 'Trailing space 1' }),
            createDiagnostic({ source: 'Gherkin PowerTools', code: 'inconsistent-formatting', message: 'Trailing space 2' }),
            createDiagnostic({ source: 'Gherkin PowerTools', code: 'inconsistent-formatting', message: 'Trailing space 3' })
        ]);

        (service as any).onDidSaveTextDocument(docA as unknown as vscode.TextDocument);
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 0);
    });

    test('Generate Step Rule produces zero tips for oversized-scenario warnings or translated unrelated warnings', async () => {
        const docA = createMockDocument('/ws/features/a.feature', { version: 1 });
        mockOpenDocuments = [docA as unknown as vscode.TextDocument];
        mockActiveEditor = { document: docA } as unknown as vscode.TextEditor;
        mockDiagnosticsByUri.set(docA.uri.toString(), [
            createDiagnostic({
                source: 'Gherkin PowerTools',
                code: 'oversized-scenario',
                message: 'Oversized Scenario: too many steps in scenario 1',
                severity: vscode.DiagnosticSeverity.Warning,
                line: 1
            }),
            createDiagnostic({
                source: 'Gherkin PowerTools',
                code: { value: 'oversized-scenario', target: vscode.Uri.parse('https://example.com/oversized') },
                message: 'Escenario demasiado grande: demasiados pasos',
                severity: vscode.DiagnosticSeverity.Warning,
                line: 10
            })
        ]);

        (service as any).onDidSaveTextDocument(docA as unknown as vscode.TextDocument);
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 0, 'Two oversized-scenario warnings must produce zero step-generation tips');
        assert.strictEqual(commandsExecuted.length, 0);
    });

    test('Generate Step Rule resolves Behave Quick Fix through Code Actions with explicit step arguments (never guessing)', async () => {
        const docA = createMockDocument('/ws/features/a.feature', { version: 4 });
        mockOpenDocuments = [docA as unknown as vscode.TextDocument];
        mockActiveEditor = { document: docA } as unknown as vscode.TextEditor;
        const firstStepDiag = createDiagnostic({
            source: 'Gherkin Definition',
            code: { value: 'undefined-step', target: vscode.Uri.parse('https://example.com/undefined-step') },
            message: 'Paso no definido: Given first missing step',
            line: 2
        });
        const secondStepDiag = createDiagnostic({
            source: 'Gherkin Definition',
            code: 'undefined-step',
            message: 'Paso no definido: When second missing step',
            line: 3
        });
        mockDiagnosticsByUri.set(docA.uri.toString(), [firstStepDiag, secondStepDiag]);

        // Provider returns suppression, keyword rewrite, and the real Behave Quick Fix
        const suppressAction = new vscode.CodeAction("Suppress 'undefined-step' for this Step", vscode.CodeActionKind.QuickFix);
        suppressAction.command = {
            command: 'gherkinPowerTools.suppressFinding',
            title: 'Suppress finding',
            arguments: ['undefined-step', docA.uri.toString(), 'step', 'first missing step']
        };
        const keywordAction = new vscode.CodeAction("Change keyword to 'When'", vscode.CodeActionKind.QuickFix);
        keywordAction.edit = new vscode.WorkspaceEdit();

        const behaveQuickFix = new vscode.CodeAction('Create empty step definition', vscode.CodeActionKind.QuickFix);
        behaveQuickFix.command = {
            command: GherkinPowerToolsCommands.createStepDefinition.id,
            title: 'Create empty step definition',
            arguments: ['first missing step', 'given', docA.uri]
        };
        mockCodeActions = [suppressAction, keywordAction, behaveQuickFix];

        (service as any).onDidSaveTextDocument(docA as unknown as vscode.TextDocument);
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 1);
        assert.ok(informationMessagesShown[0].message.includes('generate Python step definitions'));
        assert.strictEqual(commandsExecuted.length, 2);
        assert.strictEqual(commandsExecuted[0].command, 'vscode.executeCodeActionProvider');
        assert.strictEqual(commandsExecuted[0].args[0].toString(), docA.uri.toString());
        assert.strictEqual(commandsExecuted[0].args[1].start.line, 2);
        assert.strictEqual(commandsExecuted[0].args[2], vscode.CodeActionKind.QuickFix.value);

        assert.strictEqual(commandsExecuted[1].command, GherkinPowerToolsCommands.createStepDefinition.id);
        assert.deepStrictEqual(commandsExecuted[1].args, ['first missing step', 'given', docA.uri]);
    });

    test('Generate Step Rule resolves pytest-bdd Quick Fix WorkspaceEdit without calling Behave createStepDefinition', async () => {
        const docA = createMockDocument('/ws/features/checkout.feature', { version: 2 });
        mockOpenDocuments = [docA as unknown as vscode.TextDocument];
        mockActiveEditor = { document: docA } as unknown as vscode.TextEditor;
        mockDiagnosticsByUri.set(docA.uri.toString(), [
            createDiagnostic({
                source: 'Gherkin Definition',
                code: 'undefined-step',
                message: 'Undefined pytest-bdd step: "a cart with 2 items"',
                line: 2
            }),
            createDiagnostic({
                source: 'Gherkin Definition',
                code: 'undefined-step',
                message: 'Undefined pytest-bdd step: "I checkout"',
                line: 3
            })
        ]);

        const pytestEdit = new vscode.WorkspaceEdit();
        pytestEdit.insert(vscode.Uri.file('/ws/tests/test_checkout.py'), new vscode.Position(10, 0), '\n@given("a cart with 2 items")\ndef step_impl():\n    pass\n');
        const pytestQuickFix = new vscode.CodeAction(
            "Create pytest-bdd step definition in 'tests/test_checkout.py'",
            vscode.CodeActionKind.QuickFix
        );
        pytestQuickFix.edit = pytestEdit;
        mockCodeActions = [pytestQuickFix];

        (service as any).onDidSaveTextDocument(docA as unknown as vscode.TextDocument);
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(commandsExecuted.length, 1, 'Should only call executeCodeActionProvider and apply WorkspaceEdit');
        assert.strictEqual(commandsExecuted[0].command, 'vscode.executeCodeActionProvider');
        assert.strictEqual(appliedEdits.length, 1, 'pytest-bdd WorkspaceEdit must be applied');
        assert.strictEqual(appliedEdits[0], pytestEdit);
    });

    test('Generate Step Rule respects Workspace Trust and disabled Code Actions and never falls back to guessing', async () => {
        const docA = createMockDocument('/ws/features/untrusted.feature', { version: 1 });
        mockOpenDocuments = [docA as unknown as vscode.TextDocument];
        mockActiveEditor = { document: docA } as unknown as vscode.TextEditor;
        mockDiagnosticsByUri.set(docA.uri.toString(), [
            createDiagnostic({ source: 'Gherkin Definition', code: 'undefined-step', message: 'Undefined step 1', line: 2 }),
            createDiagnostic({ source: 'Gherkin Definition', code: 'undefined-step', message: 'Undefined step 2', line: 3 })
        ]);

        // 1. Untrusted at save time -> tip must not be offered
        mockWorkspaceTrusted = false;
        (service as any).onDidSaveTextDocument(docA as unknown as vscode.TextDocument);
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.strictEqual(informationMessagesShown.length, 0);
        assert.strictEqual(commandsExecuted.length, 0);

        // 2. Trusted at save time, becomes untrusted before user accepts delayed tip
        mockWorkspaceTrusted = true;
        let resolvePrompt!: (value: string | undefined) => void;
        (vscode.window as any).showInformationMessage = async (message: string, ...items: string[]) => {
            informationMessagesShown.push({ message, items });
            return new Promise<string | undefined>(resolve => {
                resolvePrompt = resolve;
            });
        };

        (service as any).onDidSaveTextDocument(docA as unknown as vscode.TextDocument);
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.strictEqual(informationMessagesShown.length, 1);

        mockWorkspaceTrusted = false;
        resolvePrompt('Try it (Generate Step)');
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(commandsExecuted.length, 0, 'Untrusted acceptance must not invoke code actions or step creation');
        assert.strictEqual(appliedEdits.length, 0);
        assert.ok(warningMessagesShown.some(m => m.includes('Workspace Trust')));

        // 3. Trusted workspace, but Code Action provider returns no valid step-generation action (e.g. unbound pytest-bdd or parameterless command)
        await service.reset();
        mockWorkspaceTrusted = true;
        informationMessagesShown = [];
        warningMessagesShown = [];
        commandsExecuted = [];
        (vscode.window as any).showInformationMessage = async (message: string, ...items: string[]) => {
            informationMessagesShown.push({ message, items });
            return items[0];
        };

        const parameterlessAction = new vscode.CodeAction('Create empty step definition', vscode.CodeActionKind.QuickFix);
        parameterlessAction.command = {
            command: GherkinPowerToolsCommands.createStepDefinition.id,
            title: 'Create empty step definition'
        };
        mockCodeActions = [parameterlessAction];

        (service as any).onDidSaveTextDocument(docA as unknown as vscode.TextDocument);
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(selectStepGenerationCodeAction([parameterlessAction]), undefined);
        assert.strictEqual(commandsExecuted.length, 1);
        assert.strictEqual(commandsExecuted[0].command, 'vscode.executeCodeActionProvider');
        assert.strictEqual(appliedEdits.length, 0);
        assert.ok(warningMessagesShown.some(m => m.includes('No step-generation Quick Fix')));
    });

    test('Switching from A to B, editing A, or closing A before accepting Generate Step leaves B untouched and offers return or cancel', async () => {
        const docA = createMockDocument('/ws/features/a.feature', { version: 1 });
        const docB = createMockDocument('/ws/features/b.feature', { version: 1 });
        mockOpenDocuments = [docA as unknown as vscode.TextDocument, docB as unknown as vscode.TextDocument];
        mockActiveEditor = { document: docA } as unknown as vscode.TextEditor;
        mockDiagnosticsByUri.set(docA.uri.toString(), [
            createDiagnostic({ source: 'Gherkin Definition', code: 'undefined-step', message: 'Step 1', line: 2 }),
            createDiagnostic({ source: 'Gherkin Definition', code: 'undefined-step', message: 'Step 2', line: 3 })
        ]);

        // Case 1: Switch active editor A -> B, accept delayed tip, then choose Cancel
        let resolveTip!: (value: string | undefined) => void;
        let promptCall = 0;
        (vscode.window as any).showInformationMessage = async (message: string, ...items: string[]) => {
            informationMessagesShown.push({ message, items });
            promptCall++;
            if (promptCall === 1) {
                return new Promise<string | undefined>(resolve => {
                    resolveTip = resolve;
                });
            }
            return 'Cancel';
        };

        (service as any).onDidSaveTextDocument(docA as unknown as vscode.TextDocument);
        await new Promise(resolve => setTimeout(resolve, 0));
        mockActiveEditor = { document: docB } as unknown as vscode.TextEditor;
        resolveTip('Try it (Generate Step)');
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 2, 'Must show context-changed recovery prompt');
        assert.ok(informationMessagesShown[1].message.includes('a.feature'));
        assert.ok(informationMessagesShown[1].items.includes('Return to a.feature'));
        assert.ok(informationMessagesShown[1].items.includes('Cancel'));
        assert.strictEqual(commandsExecuted.length, 0, 'B must remain completely untouched');
        assert.strictEqual(appliedEdits.length, 0);
        assert.strictEqual(shownDocuments.length, 0, 'Cancel must not change editor focus');

        // Case 2: Switch A -> B, accept delayed tip, then choose Return to a.feature
        await service.reset();
        informationMessagesShown = [];
        shownDocuments = [];
        promptCall = 0;
        mockActiveEditor = { document: docA } as unknown as vscode.TextEditor;
        (vscode.window as any).showInformationMessage = async (message: string, ...items: string[]) => {
            informationMessagesShown.push({ message, items });
            promptCall++;
            if (promptCall === 1) {
                return new Promise<string | undefined>(resolve => {
                    resolveTip = resolve;
                });
            }
            return items[0]; // Return to a.feature
        };

        (service as any).onDidSaveTextDocument(docA as unknown as vscode.TextDocument);
        await new Promise(resolve => setTimeout(resolve, 0));
        mockActiveEditor = { document: docB } as unknown as vscode.TextEditor;
        resolveTip('Try it (Generate Step)');
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(commandsExecuted.length, 0, 'Returning to A must not mutate B or auto-run generation');
        assert.strictEqual(shownDocuments.length, 1);
        assert.strictEqual(shownDocuments[0].uri, docA.uri.toString());
        assert.strictEqual(shownDocuments[0].selection?.start.line, 2);

        // Case 3: Edit A (version increments) before accepting from B
        await service.reset();
        informationMessagesShown = [];
        shownDocuments = [];
        promptCall = 0;
        docA.version = 5;
        mockActiveEditor = { document: docA } as unknown as vscode.TextEditor;
        (vscode.window as any).showInformationMessage = async (message: string, ...items: string[]) => {
            informationMessagesShown.push({ message, items });
            promptCall++;
            if (promptCall === 1) {
                return new Promise<string | undefined>(resolve => {
                    resolveTip = resolve;
                });
            }
            return 'Cancel';
        };

        (service as any).onDidSaveTextDocument(docA as unknown as vscode.TextDocument);
        await new Promise(resolve => setTimeout(resolve, 0));
        docA.version = 6; // A was edited
        mockActiveEditor = { document: docB } as unknown as vscode.TextEditor;
        resolveTip('Try it (Generate Step)');
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 2);
        assert.ok(informationMessagesShown[1].message.includes('edited'));
        assert.strictEqual(commandsExecuted.length, 0);
        assert.strictEqual(appliedEdits.length, 0);

        // Case 4: Close A before accepting from B
        await service.reset();
        informationMessagesShown = [];
        reopenedUris = [];
        shownDocuments = [];
        promptCall = 0;
        docA.isClosed = false;
        mockOpenDocuments = [docA as unknown as vscode.TextDocument, docB as unknown as vscode.TextDocument];
        mockActiveEditor = { document: docA } as unknown as vscode.TextEditor;
        (vscode.window as any).showInformationMessage = async (message: string, ...items: string[]) => {
            informationMessagesShown.push({ message, items });
            promptCall++;
            if (promptCall === 1) {
                return new Promise<string | undefined>(resolve => {
                    resolveTip = resolve;
                });
            }
            return 'Cancel';
        };

        (service as any).onDidSaveTextDocument(docA as unknown as vscode.TextDocument);
        await new Promise(resolve => setTimeout(resolve, 0));
        docA.isClosed = true;
        mockOpenDocuments = [docB as unknown as vscode.TextDocument];
        mockActiveEditor = { document: docB } as unknown as vscode.TextEditor;
        resolveTip('Try it (Generate Step)');
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 2);
        assert.ok(informationMessagesShown[1].message.includes('no longer open'));
        assert.ok(informationMessagesShown[1].items.includes('Reopen a.feature'));
        assert.strictEqual(commandsExecuted.length, 0, 'Closed A must leave B untouched');
        assert.strictEqual(reopenedUris.length, 0, 'Cancel must not reopen A');
    });

    test('Switching, editing, or closing A before accepting Format Document leaves B untouched and never formats B', async () => {
        const docA = createMockDocument('/ws/features/a.feature', { version: 1 });
        const docB = createMockDocument('/ws/features/b.feature', { version: 1 });
        mockOpenDocuments = [docA as unknown as vscode.TextDocument, docB as unknown as vscode.TextDocument];
        mockActiveEditor = { document: docA } as unknown as vscode.TextEditor;
        mockDiagnosticsByUri.set(docA.uri.toString(), [
            createDiagnostic({ source: 'Gherkin PowerTools', code: 'inconsistent-formatting', message: 'Style 1', line: 2 }),
            createDiagnostic({ source: 'Gherkin PowerTools', code: 'inconsistent-formatting', message: 'Style 2', line: 3 }),
            createDiagnostic({ source: 'Gherkin PowerTools', code: 'inconsistent-formatting', message: 'Style 3', line: 4 })
        ]);

        // 1. Switch A -> B before accepting Format
        let resolveTip!: (value: string | undefined) => void;
        let promptCall = 0;
        (vscode.window as any).showInformationMessage = async (message: string, ...items: string[]) => {
            informationMessagesShown.push({ message, items });
            promptCall++;
            if (promptCall === 1) {
                return new Promise<string | undefined>(resolve => {
                    resolveTip = resolve;
                });
            }
            return 'Cancel';
        };

        (service as any).onDidSaveTextDocument(docA as unknown as vscode.TextDocument);
        await new Promise(resolve => setTimeout(resolve, 0));
        mockActiveEditor = { document: docB } as unknown as vscode.TextEditor;
        resolveTip('Try it (Format Document)');
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 2);
        assert.ok(informationMessagesShown[1].message.includes('a.feature'));
        assert.strictEqual(commandsExecuted.length, 0, 'Format must never run against B');

        // 2. Edit A while A is still active
        await service.reset();
        informationMessagesShown = [];
        promptCall = 0;
        mockActiveEditor = { document: docA } as unknown as vscode.TextEditor;

        (service as any).onDidSaveTextDocument(docA as unknown as vscode.TextDocument);
        await new Promise(resolve => setTimeout(resolve, 0));
        docA.version = 2;
        resolveTip('Try it (Format Document)');
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 2);
        assert.ok(informationMessagesShown[1].message.includes('edited'));
        assert.strictEqual(commandsExecuted.length, 0, 'Format must not run on modified version');

        // 3. Close A and accept from B -> offers Reopen a.feature
        await service.reset();
        informationMessagesShown = [];
        promptCall = 0;
        docA.version = 2;
        docA.isClosed = false;
        mockOpenDocuments = [docA as unknown as vscode.TextDocument, docB as unknown as vscode.TextDocument];
        mockActiveEditor = { document: docA } as unknown as vscode.TextEditor;

        (service as any).onDidSaveTextDocument(docA as unknown as vscode.TextDocument);
        await new Promise(resolve => setTimeout(resolve, 0));
        docA.isClosed = true;
        mockOpenDocuments = [docB as unknown as vscode.TextDocument];
        mockActiveEditor = { document: docB } as unknown as vscode.TextEditor;
        resolveTip('Try it (Format Document)');
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 2);
        assert.ok(informationMessagesShown[1].items.includes('Reopen a.feature'));
        assert.strictEqual(commandsExecuted.length, 0);
    });

    test('End-to-end integration with real VS Code executeCodeActionProvider resolves Behave Quick Fix without guessing', async () => {
        const originals = (service as any)._originals;

        await getRegisteredCommandsSet(); // Ensure extension and VS Code CodeAction infrastructure are active

        const realDoc = await originals.openTextDocument.call(vscode.workspace, {
            language: 'feature',
            content: [
                'Feature: Real Code Action Integration',
                '  Scenario: Two missing steps',
                '    Given a real missing step one',
                '    When a real missing step two'
            ].join('\n')
        });

        // Keep test-owned document/editor/trust descriptors active so earlier suites in the
        // full Extension Host run cannot affect active editor or Workspace Trust state.
        mockWorkspaceTrusted = true;
        mockOpenDocuments = [realDoc];
        mockActiveEditor = { document: realDoc } as vscode.TextEditor;

        // Register a live GherkinCodeActionProvider bound to this test's diagnosticRegistry
        // so real vscode.executeCodeActionProvider exercises the actual provider pipeline.
        const providerRegistration = vscode.languages.registerCodeActionsProvider(
            { language: 'feature' },
            new GherkinCodeActionProvider(),
            { providedCodeActionKinds: GherkinCodeActionProvider.providedCodeActionKinds }
        );

        const diag1 = new RuleDiagnostic(
            new vscode.Range(2, 10, 2, 33),
            'Undefined step: "a real missing step one"',
            vscode.DiagnosticSeverity.Warning,
            'undefined-step',
            realDoc.version,
            { stepText: 'a real missing step one', stepKeyword: 'Given', effectiveKeyword: 'given' }
        );
        diag1.source = 'Gherkin Definition';

        const diag2 = new RuleDiagnostic(
            new vscode.Range(3, 9, 3, 32),
            'Undefined step: "a real missing step two"',
            vscode.DiagnosticSeverity.Warning,
            'undefined-step',
            realDoc.version,
            { stepText: 'a real missing step two', stepKeyword: 'When', effectiveKeyword: 'when' }
        );
        diag2.source = 'Gherkin Definition';

        const prevRegistry = diagnosticRegistry.get(realDoc.uri.toString());
        diagnosticRegistry.set(realDoc.uri.toString(), [diag1, diag2]);
        mockDiagnosticsByUri.set(realDoc.uri.toString(), [diag1, diag2]);

        let resolveCompleted!: () => void;
        const completed = new Promise<void>(resolve => {
            resolveCompleted = resolve;
        });

        const dispatchedCreateCalls: Array<{ command: string; args: any[] }> = [];
        (vscode.window as any).showWarningMessage = async (message: string) => {
            warningMessagesShown.push(message);
            resolveCompleted();
            return undefined;
        };
        (vscode.commands as any).executeCommand = async (command: string, ...args: any[]) => {
            if (command === 'vscode.executeCodeActionProvider') {
                // Re-seed right before invoking the live provider in case a background linter pass
                // from the Extension Host flushed diagnostics for this untitled document.
                diagnosticRegistry.set(realDoc.uri.toString(), [diag1, diag2]);
                return originals.executeCommand.call(vscode.commands, command, ...args);
            }
            dispatchedCreateCalls.push({ command, args });
            resolveCompleted();
            return undefined;
        };

        try {
            (service as any).onDidSaveTextDocument(realDoc);
            await completed;

            assert.deepStrictEqual(warningMessagesShown, [], 'Expected zero warnings during real CodeActionProvider flow');
            assert.strictEqual(dispatchedCreateCalls.length, 1, 'Expected real CodeActionProvider to resolve one explicit step-generation command');
            assert.strictEqual(dispatchedCreateCalls[0].command, GherkinPowerToolsCommands.createStepDefinition.id);
            assert.strictEqual(dispatchedCreateCalls[0].args[0], 'a real missing step one');
            assert.strictEqual(dispatchedCreateCalls[0].args[1], 'given');
            assert.strictEqual(dispatchedCreateCalls[0].args[2].toString(), realDoc.uri.toString());
        } finally {
            providerRegistration.dispose();
            if (prevRegistry) {
                diagnosticRegistry.set(realDoc.uri.toString(), prevRegistry);
            } else {
                diagnosticRegistry.delete(realDoc.uri.toString());
            }
        }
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
        const executedId = commandsExecuted[0].command;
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
        const publicCommands = await getRegisteredCommandsSet(true);
        const allCommands = await getRegisteredCommandsSet(false);

        // Trigger all 4 contextual rules and verify every dispatched command is registered in VS Code
        mockGraph.currentGeneration.getAllNodes = () => Array.from({ length: 5 }, () => ({ type: 'Feature' } as any));
        const mockDoc = createMockDocument('/ws/features/a.feature', { version: 1 });
        mockOpenDocuments = [mockDoc as unknown as vscode.TextDocument];
        mockActiveEditor = { document: mockDoc } as unknown as vscode.TextEditor;
        mockDiagnosticsByUri.set(mockDoc.uri.toString(), [
            createDiagnostic({ source: 'Gherkin PowerTools', code: 'inconsistent-formatting', message: 'Style 1', line: 1 }),
            createDiagnostic({ source: 'Gherkin PowerTools', code: 'inconsistent-formatting', message: 'Style 2', line: 2 }),
            createDiagnostic({ source: 'Gherkin PowerTools', code: 'inconsistent-formatting', message: 'Style 3', line: 3 }),
            createDiagnostic({ source: 'Gherkin Definition', code: 'undefined-step', message: 'Undefined step 1', line: 2 }),
            createDiagnostic({ source: 'Gherkin Definition', code: 'undefined-step', message: 'Undefined step 2', line: 3 })
        ]);
        const behaveQuickFix = new vscode.CodeAction('Create empty step definition', vscode.CodeActionKind.QuickFix);
        behaveQuickFix.command = {
            command: GherkinPowerToolsCommands.createStepDefinition.id,
            title: 'Create empty step definition',
            arguments: ['first missing step', 'given', mockDoc.uri]
        };
        mockCodeActions = [behaveQuickFix];

        (service as any).onDidSaveTextDocument(mockDoc as unknown as vscode.TextDocument);
        (service as any).onDidChangeActiveTextEditor(mockActiveEditor);
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(commandsExecuted.length, 5, 'Expected format, executeCodeActionProvider, createStepDefinition, health, and command center');
        for (const call of commandsExecuted) {
            if (call.command === 'vscode.executeCodeActionProvider') {
                // Built-in VS Code API provider command is validated end-to-end above against the live Extension Host
                continue;
            }
            assert.ok(
                publicCommands.has(call.command) || allCommands.has(call.command),
                `Contextual discovery dispatched unregistered command "${call.command}"`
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
        assert.strictEqual(commandsExecuted[0].command, 'gherkinPowerTools.commandCenter');
    });

    test('Does not trigger for non-gherkin files', async () => {
        const mockDocument = createMockDocument('/ws/test.py', { languageId: 'python' });
        mockOpenDocuments = [mockDocument as unknown as vscode.TextDocument];
        mockActiveEditor = { document: mockDocument } as unknown as vscode.TextEditor;
        mockDiagnosticsByUri.set(mockDocument.uri.toString(), [
            createDiagnostic({ source: 'Gherkin Definition', code: 'undefined-step', message: 'Undefined step 1' }),
            createDiagnostic({ source: 'Gherkin Definition', code: 'undefined-step', message: 'Undefined step 2' })
        ]);

        (service as any).onDidSaveTextDocument(mockDocument as unknown as vscode.TextDocument);
        (service as any).onDidChangeActiveTextEditor(mockActiveEditor);

        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 0);
    });

    test('Reset clears all session and global state keys', async () => {
        mockGlobalState.state['discovery.formatterRule.dismissed'] = true;
        (service as any).sessionDismissed.add('formatterRule');

        await service.reset();

        assert.strictEqual(mockGlobalState.state['discovery.formatterRule.dismissed'], undefined);
        assert.strictEqual((service as any).sessionDismissed.has('formatterRule'), false);
    });

    test('Cancellation during dispose aborts asynchronous actions', async () => {
        let resolveMessage!: (value: any) => void;
        const promiseMessage = new Promise(resolve => { resolveMessage = resolve; });

        (vscode.window as any).showInformationMessage = async (message: string, ...items: string[]) => {
            informationMessagesShown.push({ message, items });
            await promiseMessage; // Blocks the async operation
            return items[0]; // Resolves to 'Try it'
        };

        const mockDocument = createMockDocument('/ws/features/test.feature', { version: 1 });
        mockOpenDocuments = [mockDocument as unknown as vscode.TextDocument];
        mockActiveEditor = { document: mockDocument } as unknown as vscode.TextEditor;
        mockDiagnosticsByUri.set(mockDocument.uri.toString(), [
            createDiagnostic({ source: 'Gherkin PowerTools', code: 'inconsistent-formatting', message: 'Style 1' }),
            createDiagnostic({ source: 'Gherkin PowerTools', code: 'inconsistent-formatting', message: 'Style 2' }),
            createDiagnostic({ source: 'Gherkin PowerTools', code: 'inconsistent-formatting', message: 'Style 3' })
        ]);

        // Trigger it (does not await)
        (service as any).onDidSaveTextDocument(mockDocument as unknown as vscode.TextDocument);

        // Wait a tick to let it reach showInformationMessage
        await new Promise(resolve => setTimeout(resolve, 0));

        assert.strictEqual(informationMessagesShown.length, 1);

        // Dispose the service (which cancels the token)
        service.dispose();

        // Now resolve the message prompt
        resolveMessage('Try it (Format Document)');

        // Let promises flush
        await new Promise(resolve => setTimeout(resolve, 0));

        // It should NOT have executed the command because it was cancelled
        assert.strictEqual(commandsExecuted.length, 0);
    });
});
