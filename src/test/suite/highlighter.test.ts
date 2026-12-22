import * as assert from 'assert';
import * as vscode from 'vscode';
import { GherkinHighlighter } from '../../highlighter';
import { WorkspaceEventBus } from '../../eventBus';

suite('Highlighter Test Suite', () => {
    test('Highlights structural, action, and tag keywords correctly', async () => {
        const highlighter = new GherkinHighlighter();
        
        const doc = await vscode.workspace.openTextDocument({
            language: 'feature',
            content: `
            @ui @regression
            Feature: Test Feature
            
            Background:
                Given I log in
                
            Scenario: Test Scenario
                When I do an action
                Then I see results
                And it works
            `
        });

        // We can't easily mock the active text editor in an end-to-end test without opening a real window,
        // but we can open one!
        await vscode.window.showTextDocument(doc);
        
        // Create a duck-typed mock TextEditor
        const decorationsMap = new Map<vscode.TextEditorDecorationType, vscode.Range[]>();
        const mockEditor = {
            document: doc,
            setDecorations: (decorationType: vscode.TextEditorDecorationType, rangesOrOptions: readonly vscode.Range[] | readonly vscode.DecorationOptions[]) => {
                decorationsMap.set(decorationType, rangesOrOptions as vscode.Range[]);
            }
        } as any as vscode.TextEditor;

        highlighter.highlight(mockEditor);

        // We have 3 decoration types internally, we just know that 3 types were set
        assert.strictEqual(decorationsMap.size, 3);
        
        let totalTags = 0;
        let totalStructures = 0;
        let totalActions = 0;
        
        decorationsMap.forEach((ranges) => {
            // Depending on the length of ranges, we can infer which decoration it is
            // tags: @ui, @regression -> 2
            // structures: Feature, Background, Scenario -> 3
            // actions: Given, When, Then, And -> 4
            if (ranges.length === 2) totalTags = 2;
            if (ranges.length === 3) totalStructures = 3;
            if (ranges.length === 4) totalActions = 4;
        });

        assert.strictEqual(totalTags, 2, 'Should find 2 tags');
        assert.strictEqual(totalStructures, 3, 'Should find 3 structural keywords');
        assert.strictEqual(totalActions, 4, 'Should find 4 action keywords');

        highlighter.dispose();
    });

    test('Does not highlight non-feature files', async () => {
        const highlighter = new GherkinHighlighter();
        const doc = await vscode.workspace.openTextDocument({
            language: 'plaintext',
            content: 'Feature: Not a feature'
        });
        let called = false;
        const mockEditor = {
            document: doc,
            setDecorations: () => { called = true; }
        } as any as vscode.TextEditor;
        
        highlighter.highlight(mockEditor);
        assert.strictEqual(called, false);
        
        highlighter.dispose();
    });

    test('Uses ClosedClosed rangeBehavior and refreshes unfocused visible split editors on textDocumentChanged', async () => {
        const capturedOptions: vscode.DecorationRenderOptions[] = [];
        const origCreate = vscode.window.createTextEditorDecorationType;
        let highlighter: GherkinHighlighter | undefined;
        const eventBus = new WorkspaceEventBus();

        try {
            (vscode.window as unknown as {
                createTextEditorDecorationType: typeof vscode.window.createTextEditorDecorationType;
            }).createTextEditorDecorationType = (options: vscode.DecorationRenderOptions) => {
                capturedOptions.push(options);
                return origCreate.call(vscode.window, options);
            };

            highlighter = new GherkinHighlighter();
            assert.strictEqual(capturedOptions.length, 3, 'Expected 3 decoration types');
            for (const opt of capturedOptions) {
                assert.strictEqual(
                    opt.rangeBehavior,
                    vscode.DecorationRangeBehavior.ClosedClosed,
                    'Keyword decorations must use ClosedClosed to avoid bleeding into renamed step text'
                );
            }

            const docA = await vscode.workspace.openTextDocument({
                language: 'feature',
                content: 'Feature: Primary\n  Scenario: S1\n    When standard shipping is calculated\n'
            });
            const docB = await vscode.workspace.openTextDocument({
                language: 'feature',
                content: 'Feature: Secondary\n  Scenario: S2\n    When flat-rate shipping is calculated\n'
            });

            // Show docB in a second column, then focus docA so docB is visible but NOT activeTextEditor
            const editorA = await vscode.window.showTextDocument(docA, { viewColumn: vscode.ViewColumn.One, preserveFocus: false });
            const editorB = await vscode.window.showTextDocument(docB, { viewColumn: vscode.ViewColumn.Two, preserveFocus: true });
            assert.strictEqual(vscode.window.activeTextEditor?.document, editorA.document);
            assert.ok(
                vscode.window.visibleTextEditors.some(e => e.document === editorB.document),
                'Secondary editor should be visible in split view'
            );

            const highlightedDocs: vscode.TextDocument[] = [];
            const origHighlight = highlighter.highlight.bind(highlighter);
            highlighter.highlight = (editor: vscode.TextEditor | undefined) => {
                if (editor) {
                    highlightedDocs.push(editor.document);
                }
                origHighlight(editor);
            };

            highlighter.setEventBus(eventBus);

            // Simulate cross-file WorkspaceEdit changing the unfocused visible editor (docB)
            eventBus.publish({
                type: 'textDocumentChanged',
                event: {
                    document: docB,
                    contentChanges: [],
                    reason: undefined
                }
            });

            assert.ok(
                highlightedDocs.includes(docB),
                'Unfocused visible split editor must be re-highlighted when its document changes'
            );
        } finally {
            (vscode.window as unknown as {
                createTextEditorDecorationType: typeof vscode.window.createTextEditorDecorationType;
            }).createTextEditorDecorationType = origCreate;
            highlighter?.dispose();
            eventBus.dispose();
        }
    });
});
