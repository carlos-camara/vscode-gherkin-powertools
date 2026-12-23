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

            let editorACalls = 0;
            const editorBRanges: vscode.Range[][] = [];
            const mockEditorA = {
                document: docA,
                setDecorations: () => {
                    editorACalls++;
                }
            } as unknown as vscode.TextEditor;
            const mockEditorB = {
                document: docB,
                setDecorations: (_type: vscode.TextEditorDecorationType, ranges: readonly vscode.Range[]) => {
                    editorBRanges.push([...ranges]);
                }
            } as unknown as vscode.TextEditor;

            // Simulate docB being visible in an unfocused split pane while mockEditorA is active
            highlighter.highlightVisibleEditorsForDocument(docB, [mockEditorA, mockEditorB], mockEditorA);
            assert.strictEqual(editorACalls, 0, 'Unchanged active editor must not be unnecessarily re-highlighted');
            assert.strictEqual(editorBRanges.length, 3, 'Unfocused visible split editor must receive all 3 decoration sets');
            const actionRanges = editorBRanges.find(r => r.length === 1 && r[0].start.line === 2);
            assert.ok(actionRanges, 'Action keyword range on line 2 of docB should be recalculated');
            assert.strictEqual(
                docB.getText(actionRanges[0]),
                'When',
                'Action decoration must cover only the When keyword, never bleeding into renamed step text'
            );

            // Also verify eventBus wiring dispatches textDocumentChanged to highlightVisibleEditorsForDocument
            const dispatchedUris: string[] = [];
            const origRefresh = highlighter.highlightVisibleEditorsForDocument.bind(highlighter);
            highlighter.highlightVisibleEditorsForDocument = (doc, visible, active) => {
                dispatchedUris.push(doc.uri.toString());
                origRefresh(doc, visible, active);
            };
            highlighter.setEventBus(eventBus);
            eventBus.publish({
                type: 'textDocumentChanged',
                event: {
                    document: docB,
                    contentChanges: [],
                    reason: undefined
                }
            });
            assert.ok(
                dispatchedUris.includes(docB.uri.toString()),
                'WorkspaceEventBus textDocumentChanged must trigger visible-editor re-highlighting'
            );

            // Verify active-editor fallback when visibleEditors is empty
            highlighter.highlightVisibleEditorsForDocument(docA, [], mockEditorA);
            assert.strictEqual(editorACalls, 3, 'Active editor fallback should refresh when visibleEditors is empty');
        } finally {
            (vscode.window as unknown as {
                createTextEditorDecorationType: typeof vscode.window.createTextEditorDecorationType;
            }).createTextEditorDecorationType = origCreate;
            highlighter?.dispose();
            eventBus.dispose();
        }
    });
});
