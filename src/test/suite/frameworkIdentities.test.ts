import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { parseGherkin } from '../../parser';
import {
    CollectionIdentityMap,
    createCollectionNodeIdentity,
    createExampleRowIdentity,
    createExecutionAttemptIdentity,
    createFeatureScenarioIdentity,
    createFrameworkBindingIdentity,
    createHistoricalIdentitySnapshot,
    createLogicalCaseIdentity,
    extractFeatureIdentitiesFromGherkinDocument
} from '../../frameworks/identities';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    buildScenarioOutlineResults,
    computeRunComparisonDelta,
    createDefaultCapabilities,
    getScenarioComparisonKey
} from '../../executionInspector/models';
import { ResourceIdentity } from '../../utils/resourceIdentity';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const BEHAVE_CORE_FEATURE = path.join(
    REPO_ROOT,
    'src',
    'test',
    'fixtures',
    'python-bdd',
    'behave_project',
    'features',
    'core_parity.feature'
);
const BEHAVE_OUTLINES_FEATURE = path.join(
    REPO_ROOT,
    'src',
    'test',
    'fixtures',
    'python-bdd',
    'behave_project',
    'features',
    'outlines_and_duplicates.feature'
);
const PYTEST_BDD_CORE_FEATURE = path.join(
    REPO_ROOT,
    'src',
    'test',
    'fixtures',
    'python-bdd',
    'pytest_bdd_project',
    'features',
    'core_parity.feature'
);
const PYTEST_BDD_OUTLINES_FEATURE = path.join(
    REPO_ROOT,
    'src',
    'test',
    'fixtures',
    'python-bdd',
    'pytest_bdd_project',
    'features',
    'outlines_and_duplicates.feature'
);

suite('Normalized Scenario and Binding Identity Test Suite', () => {
    test('identities module stays pure with zero vscode or Python/framework-specific imports', () => {
        const src = fs.readFileSync(
            path.join(REPO_ROOT, 'src', 'frameworks', 'identities.ts'),
            'utf8'
        );
        assert.strictEqual(
            /import\s+.*from\s+['"]vscode['"]/.test(src),
            false,
            'src/frameworks/identities.ts must remain vscode-free'
        );
        assert.strictEqual(
            /from\s+['"][^'"]*(?:behave|pytest|python|tokenizer|stepMatcher|environmentIndex)[^'"]*['"]/i.test(src),
            false,
            'src/frameworks/identities.ts must not import Python or framework-specific modules'
        );
    });

    test('real committed Behave and pytest-bdd fixtures produce distinct identities for duplicate scenario names and duplicate Examples rows', async () => {
        const fixturePairs = [
            { core: BEHAVE_CORE_FEATURE, outlines: BEHAVE_OUTLINES_FEATURE },
            { core: PYTEST_BDD_CORE_FEATURE, outlines: PYTEST_BDD_OUTLINES_FEATURE }
        ];

        for (const pair of fixturePairs) {
            const coreParsed = await parseGherkin(fs.readFileSync(pair.core, 'utf8'));
            const outlinesParsed = await parseGherkin(fs.readFileSync(pair.outlines, 'utf8'));
            assert.ok(coreParsed.document, `Expected valid Gherkin AST for ${pair.core}`);
            assert.ok(outlinesParsed.document, `Expected valid Gherkin AST for ${pair.outlines}`);

            const coreUri = ResourceIdentity.getCanonicalUriString(vscode.Uri.file(pair.core));
            const outlinesUri = ResourceIdentity.getCanonicalUriString(vscode.Uri.file(pair.outlines));
            const coreExtracted = extractFeatureIdentitiesFromGherkinDocument(coreUri, coreParsed.document);
            const outlinesExtracted = extractFeatureIdentitiesFromGherkinDocument(outlinesUri, outlinesParsed.document);

            assert.strictEqual(outlinesExtracted.length, 2, 'Expected Shared name scenario plus Multi-block outline');

            // Cross-file duplicate scenario name ("Shared name") must produce distinct identities
            const sharedInCore = coreExtracted.find(e => e.scenario.scenarioName === 'Shared name');
            const sharedInOutlines = outlinesExtracted.find(e => e.scenario.scenarioName === 'Shared name');
            assert.ok(sharedInCore && sharedInOutlines, 'Real fixtures must contain cross-file Shared name scenarios');
            assert.notStrictEqual(sharedInCore!.scenario.id, sharedInOutlines!.scenario.id);

            // Multi-block Scenario Outline with duplicate rows in both blocks preserves all 5 rows distinctly
            const outlineEntry = outlinesExtracted.find(e => e.scenario.isOutline);
            assert.ok(outlineEntry, `Real fixture ${path.basename(pair.outlines)} must include a Scenario Outline`);
            assert.strictEqual(outlineEntry!.exampleRows.length, 5);

            const rowIds = new Set(outlineEntry!.exampleRows.map(r => r.id));
            assert.strictEqual(
                rowIds.size,
                5,
                'Every Examples row must have a unique block/row identity regardless of duplicate cell values'
            );

            // Confirm duplicate row values ("alice|10|20" and "corp|50|100") stay distinct via blockIndex/rowIndex
            const [b0r0, b0r1, b0r2, b1r0, b1r1] = outlineEntry!.exampleRows;
            assert.deepStrictEqual(b0r0.values, b0r1.values);
            assert.notStrictEqual(b0r0.id, b0r1.id);
            assert.strictEqual(b0r0.blockIndex, 0);
            assert.strictEqual(b0r0.rowIndex, 0);
            assert.strictEqual(b0r1.rowIndex, 1);
            assert.strictEqual(b0r2.rowIndex, 2);
            assert.deepStrictEqual(b1r0.values, b1r1.values);
            assert.notStrictEqual(b1r0.id, b1r1.id);
            assert.strictEqual(b1r0.blockIndex, 1);
            assert.strictEqual(b1r1.blockIndex, 1);
        }

        // Same-file duplicate Scenario names and duplicate Rule names receive deterministic 0-based ordinals
        const dupFeature = [
            'Feature: Duplicate Titles',
            '  Scenario: Duplicate flow',
            '    Given first flow',
            '  Scenario: Duplicate flow',
            '    Given second flow',
            '  Rule: Checkout',
            '    Scenario: Apply discount',
            '      Given rule 0 discount',
            '  Rule: Checkout',
            '    Scenario: Apply discount',
            '      Given rule 1 discount'
        ].join('\n');
        const parsedDup = await parseGherkin(dupFeature);
        assert.ok(parsedDup.document);
        const dupEntries = extractFeatureIdentitiesFromGherkinDocument(
            'file:///workspace/dup_titles.feature',
            parsedDup.document,
            { platform: 'linux' }
        );
        assert.strictEqual(dupEntries.length, 4);
        assert.strictEqual(new Set(dupEntries.map(e => e.scenario.id)).size, 4);
        assert.strictEqual(dupEntries[0].scenario.scenarioOrdinal, 0);
        assert.strictEqual(dupEntries[1].scenario.scenarioOrdinal, 1);
        assert.strictEqual(dupEntries[2].scenario.ruleOrdinal, 0);
        assert.strictEqual(dupEntries[3].scenario.ruleOrdinal, 1);
    });

    test('separates scenario, Examples block/row, binding, collection-local nodeid, logical case, and attempt across multi-root and custom parameter IDs', () => {
        const linuxOpts = { platform: 'linux' as NodeJS.Platform };
        const rootA = 'file:///workspace/project-a';
        const rootB = 'file:///workspace/project-b';
        const featA = 'file:///workspace/project-a/features/checkout.feature';
        const featB = 'file:///workspace/project-b/features/checkout.feature';

        const scA = createFeatureScenarioIdentity(
            { featureUri: featA, scenarioName: 'Apply coupon', isOutline: true, sourceLine: 5 },
            linuxOpts
        );
        const scB = createFeatureScenarioIdentity(
            { featureUri: featB, scenarioName: 'Apply coupon', isOutline: true, sourceLine: 5 },
            linuxOpts
        );

        // Two duplicate rows (identical cell values) in block 0, plus identical row in block 1
        const row00 = createExampleRowIdentity({
            scenario: scA,
            blockIndex: 0,
            rowIndex: 0,
            blockName: 'Domestic',
            columns: ['code', 'discount'],
            values: ['SAVE10', '10'],
            rowLine: 11
        });
        const row01 = createExampleRowIdentity({
            scenario: scA,
            blockIndex: 0,
            rowIndex: 1,
            blockName: 'Domestic',
            columns: ['code', 'discount'],
            values: ['SAVE10', '10'],
            rowLine: 12
        });
        const row10 = createExampleRowIdentity({
            scenario: scA,
            blockIndex: 1,
            rowIndex: 0,
            blockName: 'International',
            columns: ['code', 'discount'],
            values: ['SAVE10', '10'],
            rowLine: 18
        });

        assert.notStrictEqual(row00.id, row01.id, 'Duplicate values in same Examples block must stay distinct');
        assert.notStrictEqual(row00.id, row10.id, 'Duplicate values across Examples blocks must stay distinct');
        assert.strictEqual(row00.blockId, row01.blockId);
        assert.notStrictEqual(row00.blockId, row10.blockId);

        // Two Python bindings referencing the exact same feature/scenario/row
        const bindingAlpha = createFrameworkBindingIdentity(
            {
                frameworkId: 'pytest-bdd',
                bindingKind: 'scenario_decorator',
                bindingSourceUri: 'file:///workspace/project-a/tests/test_alpha.py',
                symbolName: 'test_apply_coupon'
            },
            linuxOpts
        );
        const bindingBeta = createFrameworkBindingIdentity(
            {
                frameworkId: 'pytest-bdd',
                bindingKind: 'scenarios_bulk',
                bindingSourceUri: 'file:///workspace/project-a/tests/test_beta.py',
                symbolName: 'test_apply_coupon'
            },
            linuxOpts
        );

        const caseAlphaRow0 = createLogicalCaseIdentity(
            { projectRootUri: rootA, frameworkId: 'pytest-bdd', scenario: scA, example: row00, binding: bindingAlpha },
            linuxOpts
        );
        const caseBetaRow0 = createLogicalCaseIdentity(
            { projectRootUri: rootA, frameworkId: 'pytest-bdd', scenario: scA, example: row00, binding: bindingBeta },
            linuxOpts
        );
        const caseAlphaRow1 = createLogicalCaseIdentity(
            { projectRootUri: rootA, frameworkId: 'pytest-bdd', scenario: scA, example: row01, binding: bindingAlpha },
            linuxOpts
        );
        // Custom parameter IDs (e.g. fixture parametrization on same binding & row)
        const caseParamFast = createLogicalCaseIdentity(
            {
                projectRootUri: rootA,
                frameworkId: 'pytest-bdd',
                scenario: scA,
                example: row00,
                binding: bindingAlpha,
                customParameterId: 'fast-backend',
                parameterVariantIndex: 0
            },
            linuxOpts
        );
        const caseParamSlow = createLogicalCaseIdentity(
            {
                projectRootUri: rootA,
                frameworkId: 'pytest-bdd',
                scenario: scA,
                example: row00,
                binding: bindingAlpha,
                customParameterId: 'slow-backend',
                parameterVariantIndex: 1
            },
            linuxOpts
        );
        // Same scenario in a second workspace root
        const caseRootB = createLogicalCaseIdentity(
            {
                projectRootUri: rootB,
                frameworkId: 'pytest-bdd',
                scenario: scB
            },
            linuxOpts
        );

        const logicalIds = new Set([
            caseAlphaRow0.id,
            caseBetaRow0.id,
            caseAlphaRow1.id,
            caseParamFast.id,
            caseParamSlow.id,
            caseRootB.id
        ]);
        assert.strictEqual(logicalIds.size, 6, 'Every binding, duplicate row, custom parameter ID, and workspace root must produce a distinct logical case ID');

        // Collection-local nodeid differs across collections even for the same logical case
        const nodeCol1 = createCollectionNodeIdentity(
            {
                collectionId: 'col-1',
                projectRootUri: rootA,
                frameworkId: 'pytest-bdd',
                runtimeNodeId: 'tests/test_alpha.py::test_apply_coupon[SAVE10-10-fast-backend]',
                customParameterId: 'fast-backend',
                parameterVariantIndex: 0
            },
            linuxOpts
        );
        const nodeCol2 = createCollectionNodeIdentity(
            {
                collectionId: 'col-2',
                projectRootUri: rootA,
                frameworkId: 'pytest-bdd',
                runtimeNodeId: 'tests/test_alpha.py::test_apply_coupon[SAVE10-10-fast-backend]',
                customParameterId: 'fast-backend',
                parameterVariantIndex: 0
            },
            linuxOpts
        );
        assert.notStrictEqual(nodeCol1.id, nodeCol2.id, 'Nodeid identity must be strictly collection-local');

        // Separate execution attempts share logicalCaseId while maintaining distinct attempt IDs
        const attempt1 = createExecutionAttemptIdentity({
            runId: 'run-1',
            logicalCaseId: caseParamFast.id,
            attemptNumber: 1,
            collectionNode: nodeCol1,
            startedAt: 1000
        });
        const attempt2 = createExecutionAttemptIdentity({
            runId: 'run-1',
            logicalCaseId: caseParamFast.id,
            attemptNumber: 2,
            collectionNode: nodeCol1,
            startedAt: 2000
        });
        assert.notStrictEqual(attempt1.id, attempt2.id);
        assert.strictEqual(attempt1.logicalCaseId, attempt2.logicalCaseId);

        // Negative validation: mismatched scenario/binding/framework inputs are rejected explicitly
        assert.throws(() =>
            createLogicalCaseIdentity(
                { projectRootUri: rootA, frameworkId: 'behave', scenario: scA, binding: bindingAlpha },
                linuxOpts
            )
        );
        assert.throws(() =>
            createExecutionAttemptIdentity({ runId: 'run-1', logicalCaseId: caseAlphaRow0.id, attemptNumber: 0 })
        );
    });

    test('CollectionIdentityMap maps exact runtime nodeids without display-name guessing and surfaces mismatches/collisions explicitly', () => {
        const linuxOpts = { platform: 'linux' as NodeJS.Platform };
        const root = 'file:///workspace/pytest-app';
        const feature = 'file:///workspace/pytest-app/features/login.feature';

        const sc0 = createFeatureScenarioIdentity(
            { featureUri: feature, scenarioName: 'Login check', scenarioOrdinal: 0 },
            linuxOpts
        );
        const sc1 = createFeatureScenarioIdentity(
            { featureUri: feature, scenarioName: 'Login check', scenarioOrdinal: 1 },
            linuxOpts
        );
        const case0 = createLogicalCaseIdentity(
            { projectRootUri: root, frameworkId: 'pytest-bdd', scenario: sc0 },
            linuxOpts
        );
        const case1 = createLogicalCaseIdentity(
            { projectRootUri: root, frameworkId: 'pytest-bdd', scenario: sc1 },
            linuxOpts
        );

        const node0 = createCollectionNodeIdentity(
            {
                collectionId: 'col-100',
                projectRootUri: root,
                frameworkId: 'pytest-bdd',
                runtimeNodeId: 'tests/test_login.py::test_login_check_0[custom-id]'
            },
            linuxOpts
        );
        const collidingNode = createCollectionNodeIdentity(
            {
                collectionId: 'col-100',
                projectRootUri: root,
                frameworkId: 'pytest-bdd',
                runtimeNodeId: 'tests/test_login.py::test_colliding'
            },
            linuxOpts
        );

        const map = new CollectionIdentityMap('col-100', root, 'pytest-bdd', linuxOpts);
        map.register(node0, case0);
        map.register(collidingNode, case0);
        map.register(collidingNode, case1);

        // Exact match inside matching collection
        const exact = map.resolveRuntimeNodeId('tests/test_login.py::test_login_check_0[custom-id]', 'col-100');
        assert.strictEqual(exact.status, 'resolved');
        if (exact.status === 'resolved') {
            assert.strictEqual(exact.logicalCase.id, case0.id);
            assert.strictEqual(exact.collectionNode.runtimeNodeId, node0.runtimeNodeId);
        }
        assert.deepStrictEqual(
            map.getRuntimeNodeIdsForLogicalCase(case0.id),
            ['tests/test_login.py::test_login_check_0[custom-id]', 'tests/test_login.py::test_colliding']
        );

        // Same nodeid against a stale/different collectionId -> explicit COLLECTION_MISMATCH
        const stale = map.resolveRuntimeNodeId('tests/test_login.py::test_login_check_0[custom-id]', 'col-099');
        assert.strictEqual(stale.status, 'unresolved');
        if (stale.status === 'unresolved') {
            assert.strictEqual(stale.code, 'COLLECTION_MISMATCH');
        }

        // Display name or unrecognized runtime ID -> explicit UNKNOWN_RUNTIME_ID (no display-name guessing!)
        const byDisplayName = map.resolveRuntimeNodeId('Login check', 'col-100');
        assert.strictEqual(byDisplayName.status, 'unresolved');
        if (byDisplayName.status === 'unresolved') {
            assert.strictEqual(byDisplayName.code, 'UNKNOWN_RUNTIME_ID');
        }

        // Missing runtime ID -> explicit MISSING_RUNTIME_ID
        const missing = map.resolveRuntimeNodeId('   ', 'col-100');
        assert.strictEqual(missing.status, 'unresolved');
        if (missing.status === 'unresolved') {
            assert.strictEqual(missing.code, 'MISSING_RUNTIME_ID');
        }

        // Colliding runtime nodeid across two logical cases -> explicit ambiguous result
        const collision = map.resolveRuntimeNodeId('tests/test_login.py::test_colliding', 'col-100');
        assert.strictEqual(collision.status, 'ambiguous');
        if (collision.status === 'ambiguous') {
            assert.strictEqual(collision.code, 'COLLIDING_RUNTIME_ID');
            assert.deepStrictEqual(collision.candidateLogicalCaseIds, [case0.id, case1.id]);
        }
    });

    test('cross-run comparison matches duplicate rows, duplicate scenario names, multiple bindings, and custom parameter IDs cleanly across source edits while keeping historical metadata immutable', () => {
        const store = new ExecutionResultStore();
        const linuxOpts = { platform: 'linux' as NodeJS.Platform };
        const root = 'file:///workspace/hybrid';
        const featureUri = 'file:///workspace/hybrid/features/orders.feature';
        const caps = createDefaultCapabilities({
            scenarioStatus: true,
            stepStatus: true,
            outlineExampleGranularity: true
        });

        try {
            const buildRun = (
                runId: string,
                collectionId: string,
                lineShift: number,
                outcomes: {
                    dupRow0: 'passed' | 'failed';
                    dupRow1: 'passed' | 'failed';
                    bindingBeta: 'passed' | 'failed';
                    customParam: 'passed' | 'failed';
                },
                ts: number
            ) => {
                const outlineScenario = createFeatureScenarioIdentity(
                    { featureUri, scenarioName: 'Discount', isOutline: true, sourceLine: 5 + lineShift },
                    linuxOpts
                );
                const row0 = createExampleRowIdentity({
                    scenario: outlineScenario,
                    blockIndex: 0,
                    rowIndex: 0,
                    blockName: 'Examples 1',
                    columns: ['tier'],
                    values: ['gold'],
                    blockLine: 8 + lineShift,
                    rowLine: 10 + lineShift
                });
                const row1 = createExampleRowIdentity({
                    scenario: outlineScenario,
                    blockIndex: 0,
                    rowIndex: 1,
                    blockName: 'Examples 1',
                    columns: ['tier'],
                    values: ['gold'],
                    blockLine: 8 + lineShift,
                    rowLine: 11 + lineShift
                });

                const bindAlpha = createFrameworkBindingIdentity(
                    {
                        frameworkId: 'pytest-bdd',
                        bindingKind: 'scenario_decorator',
                        bindingSourceUri: 'file:///workspace/hybrid/tests/test_alpha.py',
                        symbolName: 'test_discount'
                    },
                    linuxOpts
                );
                const bindBeta = createFrameworkBindingIdentity(
                    {
                        frameworkId: 'pytest-bdd',
                        bindingKind: 'scenarios_bulk',
                        bindingSourceUri: 'file:///workspace/hybrid/tests/test_beta.py',
                        symbolName: 'test_discount'
                    },
                    linuxOpts
                );

                const entries = [
                    {
                        runLocalId: `${runId}::row0`,
                        logicalCase: createLogicalCaseIdentity(
                            { projectRootUri: root, frameworkId: 'pytest-bdd', scenario: outlineScenario, example: row0, binding: bindAlpha },
                            linuxOpts
                        ),
                        runtimeNodeId: `tests/test_alpha.py::test_discount[gold-0-${collectionId}]`,
                        row: row0,
                        status: outcomes.dupRow0
                    },
                    {
                        runLocalId: `${runId}::row1`,
                        logicalCase: createLogicalCaseIdentity(
                            { projectRootUri: root, frameworkId: 'pytest-bdd', scenario: outlineScenario, example: row1, binding: bindAlpha },
                            linuxOpts
                        ),
                        runtimeNodeId: `tests/test_alpha.py::test_discount[gold-1-${collectionId}]`,
                        row: row1,
                        status: outcomes.dupRow1
                    },
                    {
                        runLocalId: `${runId}::beta`,
                        logicalCase: createLogicalCaseIdentity(
                            { projectRootUri: root, frameworkId: 'pytest-bdd', scenario: outlineScenario, example: row0, binding: bindBeta },
                            linuxOpts
                        ),
                        runtimeNodeId: `tests/test_beta.py::test_discount[gold-0-${collectionId}]`,
                        row: row0,
                        status: outcomes.bindingBeta
                    },
                    {
                        runLocalId: `${runId}::custom`,
                        logicalCase: createLogicalCaseIdentity(
                            {
                                projectRootUri: root,
                                frameworkId: 'pytest-bdd',
                                scenario: outlineScenario,
                                example: row0,
                                binding: bindAlpha,
                                customParameterId: 'vip-override',
                                parameterVariantIndex: 1
                            },
                            linuxOpts
                        ),
                        runtimeNodeId: `tests/test_alpha.py::test_discount[vip-override-${collectionId}]`,
                        row: row0,
                        status: outcomes.customParam
                    }
                ];

                store.applyEvent({
                    type: 'run_started',
                    runId,
                    name: runId,
                    framework: 'pytest-bdd',
                    mode: 'run',
                    workspaceId: root,
                    capabilities: caps,
                    totalSelected: entries.length,
                    timestamp: ts
                });

                for (const item of entries) {
                    const colNode = createCollectionNodeIdentity(
                        {
                            collectionId,
                            projectRootUri: root,
                            frameworkId: 'pytest-bdd',
                            runtimeNodeId: item.runtimeNodeId,
                            customParameterId: item.logicalCase.customParameterId,
                            parameterVariantIndex: item.logicalCase.parameterVariantIndex
                        },
                        linuxOpts
                    );
                    const attempt = createExecutionAttemptIdentity({
                        runId,
                        logicalCaseId: item.logicalCase.id,
                        attemptNumber: 1,
                        collectionNode: colNode,
                        startedAt: ts + 10
                    });
                    const snapshot = createHistoricalIdentitySnapshot({
                        logicalCase: item.logicalCase,
                        attempt,
                        collectionNode: colNode,
                        displayTitle: `Discount [${item.row.rowIndex}]`,
                        sourceContentHash: `sha256:rev-${lineShift}`,
                        capturedAt: ts + 10
                    });

                    store.applyEvent({
                        type: 'scenario_enqueued',
                        runId,
                        scenario: {
                            id: item.runLocalId,
                            featureId: `${featureUri}#feature`,
                            featureName: 'Orders',
                            featureUri,
                            scenarioId: `${featureUri}#scenario:${outlineScenario.sourceLine}`,
                            scenarioName: 'Discount',
                            exampleId: item.runLocalId,
                            exampleGroup: item.row.blockName,
                            exampleGroupIndex: item.row.blockIndex,
                            exampleGroupLine: item.row.blockLine,
                            exampleRowIndex: item.row.rowIndex,
                            exampleLabel: 'tier=gold',
                            exampleRowValues: 'tier=gold',
                            exampleColumns: [...(item.row.columns ?? [])],
                            exampleValues: [...(item.row.values ?? [])],
                            isOutlineExample: true,
                            line: item.row.rowLine,
                            executionIdentity: snapshot
                        }
                    });
                    store.applyEvent({
                        type: 'scenario_started',
                        runId,
                        scenarioId: item.runLocalId,
                        timestamp: ts + 15
                    });
                    store.applyEvent({
                        type: 'scenario_finished',
                        runId,
                        scenarioId: item.runLocalId,
                        status: item.status,
                        durationMs: 12,
                        endTime: ts + 27
                    });
                }

                store.applyEvent({ type: 'run_finished', runId, timestamp: ts + 50 });
            };

            // Run 1 at original line numbers, collection col-1
            buildRun(
                'run-1',
                'col-1',
                0,
                { dupRow0: 'passed', dupRow1: 'passed', bindingBeta: 'failed', customParam: 'passed' },
                1000
            );
            // Run 2 after inserting 15 lines above the outline & recollecting in col-2:
            // duplicate row 1 regressed, second Python binding (test_beta.py) fixed
            buildRun(
                'run-2',
                'col-2',
                15,
                { dupRow0: 'passed', dupRow1: 'failed', bindingBeta: 'passed', customParam: 'passed' },
                2000
            );

            const r1 = store.getRun('run-1')!;
            const r2 = store.getRun('run-2')!;

            // Every single entry has a unique cross-run comparison key despite identical tier=gold values
            const r2Keys = new Set(r2.scenarios.map(s => getScenarioComparisonKey(s, r2)));
            assert.strictEqual(r2Keys.size, 4);

            // Cross-run comparison matches all 4 cleanly 1-to-1 across source line shifts & collection changes
            const delta = computeRunComparisonDelta(r2, r1)!;
            assert.strictEqual(delta.matchedCount, 4);
            assert.strictEqual(delta.ambiguousMatches.length, 0);
            assert.strictEqual(delta.unmatchedScenarioIds.length, 0);
            assert.deepStrictEqual(delta.regressionScenarioIds, ['run-2::row1']);
            assert.deepStrictEqual(delta.fixedScenarioIds, ['run-2::beta']);

            // Scenario Outline Results preserves all rows in Run 2 without losing duplicate values
            const outlineView = buildScenarioOutlineResults(r2, r2.scenarios[0]);
            assert.ok(outlineView);
            assert.strictEqual(outlineView!.blocks.length, 1);
            assert.strictEqual(outlineView!.blocks[0].rows.length, 4);

            // Historical metadata captured in Run 1 is deeply frozen and preserved independently of Run 2
            const histSnap = r1.scenarios[0].executionIdentity!;
            assert.ok(histSnap);
            assert.strictEqual(Object.isFrozen(histSnap), true);
            assert.strictEqual(Object.isFrozen(histSnap.scenario), true);
            assert.strictEqual(Object.isFrozen(histSnap.example), true);
            assert.strictEqual(Object.isFrozen(histSnap.example?.columns), true);
            assert.strictEqual(Object.isFrozen(histSnap.example?.values), true);
            assert.strictEqual(Object.isFrozen(histSnap.binding), true);
            assert.strictEqual(Object.isFrozen(histSnap.collectionNode), true);
            assert.strictEqual(Object.isFrozen(histSnap.attempt), true);
            assert.strictEqual(histSnap.scenario.sourceLine, 5);
            assert.strictEqual(histSnap.sourceContentHash, 'sha256:rev-0');
            assert.strictEqual(r2.scenarios[0].executionIdentity!.scenario.sourceLine, 20);
            assert.strictEqual(r2.scenarios[0].executionIdentity!.sourceContentHash, 'sha256:rev-15');

            assert.throws(() => {
                (histSnap as { logicalCaseId: string }).logicalCaseId = 'tampered';
            }, TypeError);
            assert.throws(() => {
                (histSnap.example!.values as string[]).push('tampered');
            }, TypeError);
        } finally {
            store.dispose();
        }
    });
});
