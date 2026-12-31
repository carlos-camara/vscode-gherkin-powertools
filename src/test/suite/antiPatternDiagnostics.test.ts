import * as assert from 'assert';
import * as vscode from 'vscode';
import { AntiPatternDiagnosticsManager } from '../../antiPatternDiagnostics';
import { WorkspaceEventBus } from '../../eventBus';
import { WorkspaceGraph } from '../../graph';
import { SymbolCache } from '../../cache';

// Mock dependencies
class MockDiagnosticCollection implements vscode.DiagnosticCollection {
    name = 'mock';
    items = new Map<string, vscode.Diagnostic[]>();

    set(uri: vscode.Uri, diagnostics: readonly vscode.Diagnostic[] | undefined): void;
    set(entries: readonly [vscode.Uri, readonly vscode.Diagnostic[] | undefined][]): void;
    set(uriOrEntries: any, diagnostics?: readonly vscode.Diagnostic[] | undefined): void {
        if (uriOrEntries instanceof vscode.Uri) {
            if (diagnostics) {
                this.items.set(uriOrEntries.toString(), [...diagnostics]);
            } else {
                this.items.delete(uriOrEntries.toString());
            }
        }
    }
    delete(uri: vscode.Uri): void {
        this.items.delete(uri.toString());
    }
    clear(): void {
        this.items.clear();
    }
    *[Symbol.iterator](): Iterator<[vscode.Uri, readonly vscode.Diagnostic[]]> {
        for (const [uriStr, diags] of this.items.entries()) {
            yield [vscode.Uri.parse(uriStr), diags];
        }
    }
    forEach(_callback: (uri: vscode.Uri, diagnostics: readonly vscode.Diagnostic[], collection: vscode.DiagnosticCollection) => any, _thisArg?: any): void {
        throw new Error('Method not implemented.');
    }
    get(uri: vscode.Uri): readonly vscode.Diagnostic[] | undefined {
        return this.items.get(uri.toString());
    }
    has(uri: vscode.Uri): boolean {
        return this.items.has(uri.toString());
    }
    dispose(): void {}
}

suite('AntiPatternDiagnosticsManager Test Suite', function() {
    this.timeout(5000); // Allow time for debouncing

    let eventBus: WorkspaceEventBus;
    let symbolCache: SymbolCache;
    let graph: WorkspaceGraph;
    let manager: AntiPatternDiagnosticsManager;
    let mockCollection: MockDiagnosticCollection;
    let originalCreate: any;

    setup(() => {
        eventBus = new WorkspaceEventBus();
        symbolCache = new SymbolCache();
        graph = new WorkspaceGraph(symbolCache);

        // Override createDiagnosticCollection for testing
        originalCreate = vscode.languages.createDiagnosticCollection;
        mockCollection = new MockDiagnosticCollection();
        (vscode.languages as any).createDiagnosticCollection = () => mockCollection;

        manager = new AntiPatternDiagnosticsManager(graph, symbolCache, eventBus);
    });

    teardown(() => {
        manager.dispose();
        (vscode.languages as any).createDiagnosticCollection = originalCreate;
    });

    test('Initializes diagnostic collection', () => {
        assert.ok(manager);
    });

    test('Runs analysis on textDocumentOpened after debounce', async () => {
        let calls = 0;
        (manager as any).engine.generateAntiPatterns = () => {
            calls++;
            return [
                {
                    id: 'debounced-pattern',
                    title: 'Debounced Pattern',
                    explanation: 'Detected after debounce',
                    suggestedFix: 'Fix',
                    severity: 'warning',
                    affectedFiles: ['file:///test.feature']
                }
            ];
        };

        const targetUri = vscode.Uri.parse('file:///test.feature');
        const mockDoc = { uri: targetUri } as unknown as vscode.TextDocument;
        eventBus.publish({ type: 'textDocumentOpened', document: mockDoc });

        const deadline = Date.now() + 3000;
        while ((calls === 0 || (mockCollection.get(targetUri)?.length ?? 0) === 0) && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 25));
        }

        assert.strictEqual(calls, 1, 'Expected debounced analysis to invoke generateAntiPatterns once');
        const published = mockCollection.get(targetUri);
        assert.strictEqual(published?.length, 1, 'Expected debounced diagnostic to be published');
    });

    test('Handles errors from generateAntiPatterns gracefully and recovers on subsequent run', async () => {
        let attempts = 0;
        (manager as any).engine.generateAntiPatterns = () => {
            attempts++;
            throw new Error('Engine crash');
        };

        const mockDoc = { uri: vscode.Uri.parse('file:///test.feature') } as unknown as vscode.TextDocument;
        eventBus.publish({ type: 'textDocumentOpened', document: mockDoc });

        const deadline = Date.now() + 1200;
        while (attempts === 0 && Date.now() < deadline) {
            await new Promise(resolve => setTimeout(resolve, 25));
        }

        assert.strictEqual(attempts, 1, 'Expected crashing analysis attempt to run once');
        assert.strictEqual(mockCollection.items.size, 0, 'Crashing analysis must not publish corrupt diagnostics');

        // Verify recovery: subsequent valid run succeeds cleanly
        (manager as any).engine.generateAntiPatterns = () => [
            {
                id: 'recovered-pattern',
                title: 'Recovered Pattern',
                explanation: 'Recovered',
                suggestedFix: 'Fix',
                severity: 'info',
                affectedFiles: ['file:///recovered.feature']
            }
        ];
        await (manager as any).runAnalysis();
        assert.strictEqual(mockCollection.get(vscode.Uri.parse('file:///recovered.feature'))?.length, 1);
    });

    test('Maps severities correctly and handles affectedItems and affectedFiles', async () => {
        (manager as any).engine.generateAntiPatterns = () => [
            {
                id: 'item-error',
                title: 'Item Error',
                explanation: 'Err',
                suggestedFix: 'Fix',
                severity: 'error',
                affectedItems: [{ uri: 'file:///test1.feature', line: 10 }]
            },
            {
                id: 'item-warning',
                title: 'Item Warning No Line',
                explanation: 'Warn',
                suggestedFix: 'Fix',
                severity: 'warning',
                affectedItems: [{ uri: 'file:///test2.feature', type: 'scenario', id: 'sc1' }] // missing line
            },
            {
                id: 'file-info',
                title: 'File Info',
                explanation: 'Info',
                suggestedFix: 'Fix',
                severity: 'info',
                affectedFiles: ['file:///test3.feature']
            },
            {
                id: 'project-hint',
                title: 'Project Hint',
                explanation: 'Hint',
                suggestedFix: 'Fix',
                severity: 'hint'
                // no files or items
            },
            {
                id: 'off-pattern',
                title: 'Off Pattern',
                explanation: 'Off',
                suggestedFix: 'Fix',
                severity: 'off',
                affectedItems: [{ uri: 'file:///test4.feature', line: 1 }]
            },
            {
                id: 'default-severity',
                title: 'Default Severity',
                explanation: 'Default',
                suggestedFix: 'Fix',
                severity: 'unknown',
                affectedFiles: ['file:///test5.feature']
            }
        ];

        // Trigger analysis directly for synchronous testing
        await (manager as any).runAnalysis();

        // Error with item and line
        const diags1 = mockCollection.get(vscode.Uri.parse('file:///test1.feature'));
        assert.strictEqual(diags1?.length, 1);
        assert.strictEqual(diags1[0].severity, vscode.DiagnosticSeverity.Error);
        assert.strictEqual(diags1[0].range.start.line, 9); // 0-indexed line 10 directly
        assert.strictEqual(diags1[0].message, '\u00A0\n📊 Item Error (undefined)\n\nErr\n\n📖 Rationale:\nundefined\n\n💡 Fix:\nFix\n\u00A0');

        // Warning with item no line
        const diags2 = mockCollection.get(vscode.Uri.parse('file:///test2.feature'));
        console.log('DIAGS2:', diags2);
        console.log('DIAGNOSTICS MAP KEYS:', Array.from(mockCollection.items.keys()));
        assert.strictEqual(diags2?.length, 1);
        assert.strictEqual(diags2[0].severity, vscode.DiagnosticSeverity.Warning);
        assert.strictEqual(diags2[0].range.start.line, 0); // fallback to line 0
        assert.strictEqual(diags2[0].message, '\u00A0\n📊 Item Warning No Line (undefined)\n\nWarn\n\n📖 Rationale:\nundefined\n\n💡 Fix:\nFix\n\u00A0');

        // Info with affectedFiles
        const diags3 = mockCollection.get(vscode.Uri.parse('file:///test3.feature'));
        assert.strictEqual(diags3?.length, 1);
        assert.strictEqual(diags3[0].severity, vscode.DiagnosticSeverity.Information);
        assert.strictEqual(diags3[0].range.end.character, 100);
        assert.strictEqual(diags3[0].message, '\u00A0\n📊 File Info (undefined)\n\nInfo\n\n📖 Rationale:\nundefined\n\n💡 Fix:\nFix\n\u00A0');

        // Off (should not be mapped)
        const diags4 = mockCollection.get(vscode.Uri.parse('file:///test4.feature'));
        assert.strictEqual(diags4, undefined); // Or empty, but mockCollection returns undefined if not set

        // Unknown severity fallback defaults to Warning
        const diags5 = mockCollection.get(vscode.Uri.parse('file:///test5.feature'));
        assert.strictEqual(diags5?.length, 1);
        assert.strictEqual(diags5[0].severity, vscode.DiagnosticSeverity.Warning);
        assert.strictEqual(diags5[0].code, 'default-severity');
    });

    test('Dispose cancels pending timeout', async () => {
        let calledAfterDispose = 0;
        (manager as any).engine.generateAntiPatterns = () => {
            calledAfterDispose++;
            return [];
        };

        // featureFileChanged schedules a debounced timeout (unlike textDocumentOpened which runs immediately)
        eventBus.publish({ type: 'featureFileChanged', uri: vscode.Uri.parse('file:///test.feature') });
        assert.ok((manager as any).timeout !== undefined, 'Expected pending debounce timeout before dispose');

        // Timeout is set and dispose cancels it cleanly before it fires
        manager.dispose();

        assert.strictEqual((manager as any).timeout, undefined, 'Dispose must clear pending debounce timeout');
        assert.strictEqual((manager as any).disposed, true, 'Dispose must mark manager as disposed');
        assert.strictEqual(calledAfterDispose, 0, 'Disposed manager must not invoke generateAntiPatterns');
    });

    test('Uses injected ConfigurationService rules including flat maxSteps thresholds', async () => {
        const fakeConfigService = {
            getConfiguration: () => ({
                rules: {
                    'oversized-scenario': { severity: 'error', maxSteps: 20 }
                }
            })
        } as any;

        const steps = Array.from({ length: 18 }, (_, i) => ({
            id: `step-${i}`,
            type: 'Step',
            uri: 'file:///configured.feature',
            line: i + 3,
            keyword: 'Given',
            text: `step ${i}`,
            definitionId: 'def-1'
        }));
        const fakeGraph = {
            currentGeneration: {
                getAllNodes: () => [
                    { id: 'f1', type: 'Feature', uri: 'file:///configured.feature', line: 1, name: 'F1', tags: [] },
                    { id: 's1', type: 'Scenario', uri: 'file:///configured.feature', line: 2, name: 'Flow', tags: [], steps },
                    ...steps
                ],
                getAllStepDefNodes: () => [],
                getAllStepNodes: () => steps,
                parseErrors: new Map()
            }
        } as unknown as WorkspaceGraph;

        const configuredManager = new AntiPatternDiagnosticsManager(fakeGraph, symbolCache, eventBus, fakeConfigService);
        try {
            await (configuredManager as any).runAnalysis();
            const diags = mockCollection.get(vscode.Uri.parse('file:///configured.feature')) || [];
            const oversized = diags.filter(d => d.code === 'oversized-scenario');
            assert.strictEqual(oversized.length, 0, '18-step scenario should respect maxSteps: 20 from ConfigurationService');
        } finally {
            configuredManager.dispose();
        }
    });
});
