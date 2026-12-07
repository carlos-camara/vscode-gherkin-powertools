import * as assert from 'assert';
import * as vscode from 'vscode';
import { explainCompletionRanking } from '../../completionDiagnostics';
import { SymbolCache, StepDefinition } from '../../cache';
import { CompletionRankingService } from '../../completionRanking';
import { CompletionContextCache } from '../../completion';
import { WorkspaceGraph } from '../../graph';

function createMockEditor(content: string, line: number, character: number, uriStr = 'file:///diag-test.feature'): vscode.TextEditor {
    const lines = content.split(/\r?\n/);
    const uri = vscode.Uri.parse(uriStr);
    const document = {
        uri,
        version: 1,
        languageId: 'feature',
        lineCount: lines.length,
        getText: () => content,
        lineAt: (posOrLine: number | vscode.Position) => {
            const idx = typeof posOrLine === 'number' ? posOrLine : posOrLine.line;
            const text = lines[idx] || '';
            return {
                lineNumber: idx,
                text,
                range: new vscode.Range(idx, 0, idx, text.length),
                isEmptyOrWhitespace: text.trim().length === 0
            };
        }
    } as unknown as vscode.TextDocument;

    return {
        document,
        selection: new vscode.Selection(line, character, line, character)
    } as unknown as vscode.TextEditor;
}

suite('Completion Diagnostics Test Suite', () => {
    let originalActiveEditorDescriptor: PropertyDescriptor | undefined;
    let originalShowErrorMessage: typeof vscode.window.showErrorMessage;
    let originalShowInformationMessage: typeof vscode.window.showInformationMessage;
    let originalShowQuickPick: typeof vscode.window.showQuickPick;
    let originalCreateOutputChannel: typeof vscode.window.createOutputChannel;

    setup(() => {
        originalActiveEditorDescriptor = Object.getOwnPropertyDescriptor(vscode.window, 'activeTextEditor');
        originalShowErrorMessage = vscode.window.showErrorMessage;
        originalShowInformationMessage = vscode.window.showInformationMessage;
        originalShowQuickPick = vscode.window.showQuickPick;
        originalCreateOutputChannel = vscode.window.createOutputChannel;
    });

    teardown(() => {
        if (originalActiveEditorDescriptor) {
            Object.defineProperty(vscode.window, 'activeTextEditor', originalActiveEditorDescriptor);
        }
        (vscode.window as any).showErrorMessage = originalShowErrorMessage;
        (vscode.window as any).showInformationMessage = originalShowInformationMessage;
        (vscode.window as any).showQuickPick = originalShowQuickPick;
        (vscode.window as any).createOutputChannel = originalCreateOutputChannel;
    });

    const createDeps = (defs: StepDefinition[] = []) => {
        const mockCache = {
            getAllStepDefinitions: async () => defs
        } as unknown as SymbolCache;
        const graph = new WorkspaceGraph(mockCache);
        const rankingService = new CompletionRankingService(graph);
        const contextCache = new CompletionContextCache();
        return { mockCache, rankingService, contextCache };
    };

    test('shows error message when no active editor is open', async () => {
        Object.defineProperty(vscode.window, 'activeTextEditor', { get: () => undefined, configurable: true });
        let errorMsg = '';
        (vscode.window as any).showErrorMessage = async (msg: string) => { errorMsg = msg; };

        const { mockCache, rankingService, contextCache } = createDeps();
        await explainCompletionRanking(mockCache, rankingService, contextCache);

        assert.ok(errorMsg.includes('No active editor'));
    });

    test('shows info message when cursor is not on a step keyword line', async () => {
        const editor = createMockEditor('Feature: Login\n  Scenario: Basic', 1, 10);
        Object.defineProperty(vscode.window, 'activeTextEditor', { get: () => editor, configurable: true });
        let infoMsg = '';
        (vscode.window as any).showInformationMessage = async (msg: string) => { infoMsg = msg; };

        const { mockCache, rankingService, contextCache } = createDeps();
        await explainCompletionRanking(mockCache, rankingService, contextCache);

        assert.ok(infoMsg.includes('not currently on a valid Gherkin step keyword'));
    });

    test('shows info message when no step definitions are available to rank', async () => {
        const editor = createMockEditor('Feature: Login\n  Scenario: Basic\n    Given user ', 2, 15);
        Object.defineProperty(vscode.window, 'activeTextEditor', { get: () => editor, configurable: true });
        let infoMsg = '';
        (vscode.window as any).showInformationMessage = async (msg: string) => { infoMsg = msg; };

        const { mockCache, rankingService, contextCache } = createDeps([]);
        await explainCompletionRanking(mockCache, rankingService, contextCache);

        assert.ok(infoMsg.includes('No step definitions found'));
    });

    test('ranks step definitions and logs detailed JSON explanation when user picks an item', async () => {
        const editor = createMockEditor(
            '@smoke\nFeature: Login\n  Scenario: Basic\n    Given user logs',
            3,
            19
        );
        Object.defineProperty(vscode.window, 'activeTextEditor', { get: () => editor, configurable: true });

        const defs: StepDefinition[] = [
            {
                id: 'def-1',
                type: 'given',
                rawPattern: 'user logs in',
                matcherType: 'parse',
                regex: /^user logs in$/i,
                evaluable: true,
                decoratorRange: new vscode.Range(0, 0, 0, 20),
                uri: vscode.Uri.file('/workspace/features/steps/auth.py')
            },
            {
                id: 'def-2',
                type: 'step',
                rawPattern: 'something unrelated',
                matcherType: 'parse',
                regex: /^something unrelated$/i,
                evaluable: true,
                decoratorRange: new vscode.Range(5, 0, 5, 25),
                uri: vscode.Uri.file('/workspace/features/steps/other.py')
            }
        ];

        const loggedLines: string[] = [];
        let shownPreserveFocus: boolean | undefined;
        (vscode.window as any).createOutputChannel = () => ({
            appendLine: (line: string) => loggedLines.push(line),
            show: (preserveFocus?: boolean) => { shownPreserveFocus = preserveFocus; }
        });

        let receivedItems: any[] = [];
        (vscode.window as any).showQuickPick = async (items: any[]) => {
            receivedItems = items;
            return items[0];
        };

        const { mockCache, rankingService, contextCache } = createDeps(defs);
        await explainCompletionRanking(mockCache, rankingService, contextCache);

        assert.strictEqual(receivedItems.length, 2);
        assert.strictEqual(receivedItems[0].label, 'user logs in', 'Prefix-matching step should rank first');
        assert.ok(loggedLines.some(l => l.includes('Completion Ranking Diagnostics')));
        assert.ok(loggedLines.some(l => l.includes('"pattern": "user logs in"')));
        assert.strictEqual(shownPreserveFocus, true);
    });

    test('handles cancelled QuickPick gracefully', async () => {
        const editor = createMockEditor('Feature: Login\n  Scenario: Basic\n    Given user ', 2, 15);
        Object.defineProperty(vscode.window, 'activeTextEditor', { get: () => editor, configurable: true });

        const defs: StepDefinition[] = [
            {
                id: 'def-1',
                type: 'given',
                rawPattern: 'user exists',
                matcherType: 'parse',
                regex: /^user exists$/i,
                evaluable: true,
                decoratorRange: new vscode.Range(0, 0, 0, 18),
                uri: vscode.Uri.file('/workspace/features/steps/auth.py')
            }
        ];
        (vscode.window as any).showQuickPick = async () => undefined;

        const { mockCache, rankingService, contextCache } = createDeps(defs);
        await explainCompletionRanking(mockCache, rankingService, contextCache);
    });
});
