import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { SymbolCache } from '../../cache';
import { WorkspaceEventBus } from '../../eventBus';
import { WorkspaceGraph, StepNode, TagNode, StepDefNode } from '../../graph';
import { AntiPatternDiagnosticsManager } from '../../antiPatternDiagnostics';
import { ConfigurationService } from '../../configuration';
import { ResourceIdentity } from '../../utils/resourceIdentity';
import { featureDiscoveryService } from '../../featureDiscovery';

suite('Multi-Root Isolation & WorkspaceGraph Consistency Regression Suite', () => {
    let tempBase: string;
    let rootA: string;
    let rootB: string;
    let rootAUri: vscode.Uri;
    let rootBUri: vscode.Uri;
    let originalWorkspaceFolders: readonly vscode.WorkspaceFolder[] | undefined;

    setup(() => {
        tempBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-mroot-graph-'));
        rootA = path.join(tempBase, 'root-a');
        rootB = path.join(tempBase, 'root-b');
        fs.mkdirSync(path.join(rootA, 'features', 'steps'), { recursive: true });
        fs.mkdirSync(path.join(rootB, 'features', 'steps'), { recursive: true });
        rootAUri = vscode.Uri.file(rootA);
        rootBUri = vscode.Uri.file(rootB);
        originalWorkspaceFolders = vscode.workspace.workspaceFolders;
    });

    teardown(() => {
        sinon.restore();
        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            configurable: true,
            get: () => originalWorkspaceFolders
        });
        fs.rmSync(tempBase, { recursive: true, force: true });
    });

    function stubTwoRoots(): [vscode.WorkspaceFolder, vscode.WorkspaceFolder] {
        const folderA: vscode.WorkspaceFolder = { uri: rootAUri, name: 'root-a', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: rootBUri, name: 'root-b', index: 1 };
        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            configurable: true,
            get: () => [folderA, folderB]
        });
        return [folderA, folderB];
    }

    test('Multi-root: WorkspaceGraph isolates unsupported dynamic step definitions per workspace root (#798)', async () => {
        stubTwoRoots();

        const stepA = path.join(rootA, 'features', 'steps', 'dynamic_steps.py');
        const featA = path.join(rootA, 'features', 'a.feature');
        const featB = path.join(rootB, 'features', 'b.feature');

        fs.writeFileSync(
            stepA,
            'from behave import given\nDYNAMIC_PATTERN = "dynamic"\n@given(DYNAMIC_PATTERN)\ndef step_dyn(context):\n    pass\n',
            'utf8'
        );
        fs.writeFileSync(featA, 'Feature: Root A\n  Scenario: S1\n    Given unmatched step in A\n', 'utf8');
        fs.writeFileSync(featB, 'Feature: Root B\n  Scenario: S2\n    Given unmatched step in B\n', 'utf8');

        const eventBus = new WorkspaceEventBus();
        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);
        graph.setEventBus(eventBus);

        try {
            symbolCache.state = 'ready';
            await symbolCache.indexFileImmediately(vscode.Uri.file(stepA));

            await (graph as any).indexPythonFile(vscode.Uri.file(stepA));
            await (graph as any).indexFeatureFile(vscode.Uri.file(featA));
            await (graph as any).indexFeatureFile(vscode.Uri.file(featB));

            const featACanon = ResourceIdentity.getCanonicalUriString(vscode.Uri.file(featA));
            const featBCanon = ResourceIdentity.getCanonicalUriString(vscode.Uri.file(featB));

            const stepNodeA = graph.currentGeneration.nodes.get(`${featACanon}:3`) as StepNode | undefined;
            const stepNodeB = graph.currentGeneration.nodes.get(`${featBCanon}:3`) as StepNode | undefined;

            assert.ok(stepNodeA, 'Expected StepNode in Root A');
            assert.ok(stepNodeB, 'Expected StepNode in Root B');

            assert.strictEqual(
                stepNodeA!.resolutionStatus,
                'unsupported',
                'Root A unmatched step should be marked unsupported because Root A has a dynamic @given'
            );
            assert.ok(
                stepNodeA!.unsupportedCandidates && stepNodeA!.unsupportedCandidates.length === 1,
                'Root A step should reference Root A unsupported definition'
            );

            assert.strictEqual(
                stepNodeB!.resolutionStatus,
                'undefined',
                'Root B unmatched step must stay undefined and never inherit Root A unsupported definitions'
            );
            assert.strictEqual(
                stepNodeB!.unsupportedCandidates,
                undefined,
                'Root B step must not carry unsupportedCandidates from Root A'
            );
        } finally {
            graph.dispose();
            symbolCache.dispose();
            eventBus.dispose();
        }
    });

    test('Multi-root: SymbolCache scopes register_type() custom types per workspace root (#798)', async () => {
        stubTwoRoots();

        const stepA = path.join(rootA, 'features', 'steps', 'orders_a.py');
        const stepB = path.join(rootB, 'features', 'steps', 'orders_b.py');

        fs.writeFileSync(
            stepA,
            [
                'import parse',
                'from behave import given, register_type',
                '@parse.with_pattern(r"\\d{4}")',
                'def parse_order_id(text):',
                '    return int(text)',
                'register_type(OrderId=parse_order_id)',
                '@given("order {oid:OrderId}")',
                'def step_order_a(context, oid):',
                '    pass'
            ].join('\n'),
            'utf8'
        );
        fs.writeFileSync(
            stepB,
            [
                'from behave import given',
                '@given("order {oid:OrderId}")',
                'def step_order_b(context, oid):',
                '    pass'
            ].join('\n'),
            'utf8'
        );

        const symbolCache = new SymbolCache();
        try {
            symbolCache.state = 'ready';
            await symbolCache.indexFileImmediately(vscode.Uri.file(stepA));
            await symbolCache.indexFileImmediately(vscode.Uri.file(stepB));

            assert.ok(symbolCache.getCustomTypes(rootAUri).has('OrderId'), 'Root A should own OrderId custom type');
            assert.strictEqual(
                symbolCache.getCustomTypes(rootBUri).has('OrderId'),
                false,
                'Root B must NOT inherit OrderId custom type from Root A'
            );

            // Root A enforces strict 4-digit regex from register_type(OrderId=...)
            const aMatchDigits = await symbolCache.getStepDefinitions('order 1234', 'given', rootAUri);
            const aMatchAlpha = await symbolCache.getStepDefinitions('order abcd', 'given', rootAUri);
            assert.strictEqual(aMatchDigits.length, 1, 'Root A should match 4-digit OrderId');
            assert.strictEqual(aMatchAlpha.length, 0, 'Root A should reject non-digit OrderId');

            // Root B has no register_type(OrderId=...), so its step treats OrderId as opaque (not Root A's \d{4})
            const bDefs = await symbolCache.getAllStepDefinitions('given', rootBUri);
            assert.strictEqual(bDefs.length, 1);
            assert.ok(
                bDefs[0].opaqueCustomTypes?.includes('OrderId'),
                'Root B step must treat OrderId as opaque rather than compiling with Root A custom type'
            );
            assert.strictEqual(
                bDefs[0].resolvedCustomTypes?.includes('OrderId') ?? false,
                false,
                'Root B step must not resolve OrderId from Root A'
            );
        } finally {
            symbolCache.dispose();
        }
    });

    test('Multi-root: AntiPatternDiagnosticsManager evaluates per-root rule thresholds without Root 0 leakage (#798)', async () => {
        stubTwoRoots();

        const featA = path.join(rootA, 'features', 'long_a.feature');
        const featB = path.join(rootB, 'features', 'long_b.feature');
        const fourStepFeature = [
            'Feature: Checkout',
            '  Scenario: Four steps',
            '    Given step one',
            '    And step two',
            '    When step three',
            '    Then step four'
        ].join('\n');
        fs.writeFileSync(featA, fourStepFeature, 'utf8');
        fs.writeFileSync(featB, fourStepFeature, 'utf8');

        const eventBus = new WorkspaceEventBus();
        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);
        graph.setEventBus(eventBus);

        const mockConfigService = {
            getConfiguration: (uri?: vscode.Uri) => {
                const isRootA = uri && ResourceIdentity.isUriUnderRoot(uri, rootAUri);
                const isRootB = uri && ResourceIdentity.isUriUnderRoot(uri, rootBUri);
                if (isRootA) {
                    return {
                        rules: {
                            'oversized-scenario': { severity: 'error', maxSteps: 2 },
                            'unused-steps': 'off',
                            'duplicated-steps': 'off',
                            'inconsistent-formatting': 'off'
                        }
                    };
                }
                if (isRootB) {
                    return {
                        rules: {
                            'oversized-scenario': 'off',
                            'unused-steps': 'off',
                            'duplicated-steps': 'off',
                            'inconsistent-formatting': 'off'
                        }
                    };
                }
                return { rules: {} };
            }
        } as unknown as ConfigurationService;

        const manager = new AntiPatternDiagnosticsManager(graph, symbolCache, eventBus, mockConfigService);

        try {
            symbolCache.state = 'ready';
            await (graph as any).indexFeatureFile(vscode.Uri.file(featA));
            await (graph as any).indexFeatureFile(vscode.Uri.file(featB));

            await (manager as any).runAnalysis();

            const collection = (manager as any).diagnosticCollection as vscode.DiagnosticCollection;
            const diagsA: vscode.Diagnostic[] = [];
            const diagsB: vscode.Diagnostic[] = [];
            collection.forEach((uri, list) => {
                if (ResourceIdentity.areEqual(uri, vscode.Uri.file(featA))) {
                    diagsA.push(...list);
                } else if (ResourceIdentity.areEqual(uri, vscode.Uri.file(featB))) {
                    diagsB.push(...list);
                }
            });

            const codeOf = (d: vscode.Diagnostic) =>
                typeof d.code === 'object' && d.code !== null ? String(d.code.value) : String(d.code ?? '');

            const oversizedA = diagsA.filter(d => codeOf(d) === 'oversized-scenario');
            const oversizedB = diagsB.filter(d => codeOf(d) === 'oversized-scenario');

            assert.strictEqual(oversizedA.length, 1, 'Root A should flag oversized-scenario with maxSteps: 2');
            assert.strictEqual(oversizedA[0].severity, vscode.DiagnosticSeverity.Error, 'Root A severity should be Error');
            assert.strictEqual(
                oversizedB.length,
                0,
                'Root B has oversized-scenario set to off and must not inherit Root A rule config'
            );
        } finally {
            manager.dispose();
            graph.dispose();
            symbolCache.dispose();
            eventBus.dispose();
        }
    });

    test('WorkspaceGraph indexes Examples block tags consistently and removes all orphan TagNodes on reindex/delete (#492)', async () => {
        const featOutline = path.join(rootA, 'features', 'tagged_outline.feature');
        const featEmpty = path.join(rootA, 'features', 'empty_tagged.feature');

        fs.writeFileSync(
            featOutline,
            [
                '@feat_tag',
                'Feature: Tagged Outline',
                '  @rule_tag',
                '  Rule: Billing',
                '    @sc_tag',
                '    Scenario Outline: Charge card',
                '      Given amount <amt>',
                '',
                '      @ex_tag',
                '      Examples: Primary',
                '        | amt |',
                '        | 10  |'
            ].join('\n'),
            'utf8'
        );
        fs.writeFileSync(featEmpty, '@empty_feat_tag\nFeature: Scenario-less feature\n', 'utf8');

        const eventBus = new WorkspaceEventBus();
        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);
        graph.setEventBus(eventBus);

        try {
            symbolCache.state = 'ready';
            await (graph as any).indexFeatureFile(vscode.Uri.file(featOutline));
            await (graph as any).indexFeatureFile(vscode.Uri.file(featEmpty));

            const featOutlineCanon = ResourceIdentity.getCanonicalUriString(vscode.Uri.file(featOutline));
            const expectedScId = `${featOutlineCanon}:6`;

            for (const tagName of ['@feat_tag', '@rule_tag', '@sc_tag', '@ex_tag']) {
                const impacted = graph.currentGeneration.getImpactedScenarios(`Tag:${tagName}`);
                assert.ok(
                    impacted.some(s => s.id === expectedScId),
                    `Expected Tag:${tagName} to impact Scenario Outline ${expectedScId}`
                );
            }

            // Re-index removing @ex_tag from Examples: Tag:@ex_tag must be cleaned up with zero orphans
            fs.writeFileSync(
                featOutline,
                [
                    '@feat_tag',
                    'Feature: Tagged Outline',
                    '  @rule_tag',
                    '  Rule: Billing',
                    '    @sc_tag',
                    '    Scenario Outline: Charge card',
                    '      Given amount <amt>',
                    '',
                    '      Examples: Primary',
                    '        | amt |',
                    '        | 10  |'
                ].join('\n'),
                'utf8'
            );
            await (graph as any).indexFeatureFile(vscode.Uri.file(featOutline));

            assert.strictEqual(
                graph.currentGeneration.nodes.get('Tag:@ex_tag'),
                undefined,
                'Removing @ex_tag from Examples must delete orphan Tag:@ex_tag node'
            );
            assert.strictEqual(
                graph.currentGeneration.getImpactedScenarios('Tag:@ex_tag').length,
                0
            );

            // Delete both feature files -> zero orphan TagNodes should remain
            await graph.removeSubtrees([vscode.Uri.file(featOutline), vscode.Uri.file(featEmpty)]);

            const remainingTags = Array.from(graph.currentGeneration.nodes.values()).filter(
                (n): n is TagNode => n.type === 'Tag'
            );
            assert.strictEqual(
                remainingTags.length,
                0,
                `Expected zero orphan TagNodes after deletion, found: ${remainingTags.map(t => t.id).join(', ')}`
            );
        } finally {
            graph.dispose();
            symbolCache.dispose();
            eventBus.dispose();
        }
    });

    test('WorkspaceGraph reconciles stale SymbolCache generation when Python steps mutate concurrently (#493)', async () => {
        const featPath = path.join(rootA, 'features', 'concurrent.feature');
        const pyPath = path.join(rootA, 'features', 'steps', 'concurrent_steps.py');

        fs.writeFileSync(
            featPath,
            'Feature: Concurrent\n  Scenario: Race\n    Given a concurrently indexed step\n',
            'utf8'
        );
        fs.writeFileSync(
            pyPath,
            'from behave import given\n@given("a concurrently indexed step")\ndef step_concurrent(context):\n    pass\n',
            'utf8'
        );

        const eventBus = new WorkspaceEventBus();
        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);
        graph.setEventBus(eventBus);

        try {
            symbolCache.state = 'ready';

            // Simulate concurrent Python step arrival during an in-flight rebuildGraph():
            // First getAllStepDefinitions() returns empty, then before commit SymbolCache indexes pyPath
            // (bumping SymbolCache.getGeneration()). WorkspaceGraph must detect the generation drift
            // and reconcile before committing currentGeneration.
            const origGetAll = symbolCache.getAllStepDefinitions.bind(symbolCache);
            let firstCall = true;
            sinon.stub(symbolCache, 'getAllStepDefinitions').callsFake(async (semanticType, scopeUri) => {
                if (firstCall) {
                    firstCall = false;
                    return [];
                }
                return origGetAll(semanticType, scopeUri);
            });

            sinon.stub(featureDiscoveryService, 'getFeatureFiles').callsFake(async () => {
                // Concurrent Python step file gets indexed right in the middle of rebuildGraph()!
                await symbolCache.indexFileImmediately(vscode.Uri.file(pyPath));
                return [vscode.Uri.file(featPath)];
            });

            await graph.rebuildGraph();

            const featCanon = ResourceIdentity.getCanonicalUriString(vscode.Uri.file(featPath));
            const pyCanon = ResourceIdentity.getCanonicalUriString(vscode.Uri.file(pyPath));
            const stepNode = graph.currentGeneration.nodes.get(`${featCanon}:3`) as StepNode | undefined;
            const defNode = graph.currentGeneration.nodes.get(`${pyCanon}:1`) as StepDefNode | undefined;

            assert.ok(stepNode, 'Expected Feature StepNode in committed generation');
            assert.ok(defNode, 'Expected reconciled Python StepDefNode in committed generation');
            assert.strictEqual(
                stepNode!.definitionId,
                defNode!.id,
                'Committed StepNode must be reconciled to the concurrently indexed StepDefNode'
            );
            assert.ok(
                defNode!.usages.includes(stepNode!.id),
                'StepDefNode.usages must include the reconciled StepNode'
            );
            assert.strictEqual(
                graph.currentGeneration.unresolvedSteps.has(stepNode!.id),
                false,
                'Reconciled StepNode must not remain in unresolvedSteps'
            );
        } finally {
            graph.dispose();
            symbolCache.dispose();
            eventBus.dispose();
        }
    });
});
