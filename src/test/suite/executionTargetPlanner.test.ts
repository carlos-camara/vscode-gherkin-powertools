import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { GherkinTestController } from '../../testController';
import { ConfigurationService } from '../../configuration';
import {
    ExecutionAdapter,
    ExecutionAdapterRegistry,
    ExecutionRunContext,
    ExecutionTargetResult
} from '../../executionInspector/adapter';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { PYTEST_BDD_EXECUTION_CAPABILITIES } from '../../executionInspector/pytestOutcomes';
import { createBehaveItemMetadata, TestItemFrameworkMetadata } from '../../frameworks/testExplorerMetadata';
import { tryReserveExecution } from '../../execution';
import {
    TestTargetNode,
    collectExecutableLeafTargets,
    isExecutableLeafTestTarget,
    isTestTargetKind,
    planExecutionTargets
} from '../../executionTargetPlanner';

interface PureTestNode extends TestTargetNode<PureTestNode> {
    readonly id: string;
    readonly description?: string;
    parent?: PureTestNode;
    readonly children: PureTestNode[];
}

function makePureNode(id: string, description?: string, children: PureTestNode[] = []): PureTestNode {
    const node: PureTestNode = { id, description, children };
    for (const child of children) {
        child.parent = node;
    }
    return node;
}

interface RecordedExecution {
    adapterId: string;
    uri: string;
    line?: number;
    nodeIds?: readonly string[];
}

function createStubAdapter(
    id: string,
    frameworkKey: 'behave' | 'pytest-bdd',
    displayName: string,
    recorded: RecordedExecution[],
    options?: {
        onRun?: (ctx: ExecutionRunContext) => Promise<ExecutionTargetResult>;
    }
): ExecutionAdapter {
    const capabilities = frameworkKey === 'pytest-bdd'
        ? PYTEST_BDD_EXECUTION_CAPABILITIES
        : BEHAVE_CAPABILITIES;
    return {
        id,
        frameworkKey,
        displayName,
        capabilities,
        runTarget: async (ctx: ExecutionRunContext): Promise<ExecutionTargetResult> => {
            recorded.push({
                adapterId: id,
                uri: ctx.targetUri.toString(),
                line: ctx.targetLine,
                nodeIds: ctx.targetNodeIds
            });
            if (options?.onRun) {
                return options.onRun(ctx);
            }
            return {
                exitCode: 0,
                executionEventsEmitted: 1
            };
        }
    };
}

function buildMixedFixtureTree(
    ctrl: vscode.TestController,
    metaMap: Map<string, TestItemFrameworkMetadata>,
    tmpDir: string
) {
    const behaveFilePath = path.join(tmpDir, 'behave_checkout.feature');
    const pytestFilePath = path.join(tmpDir, 'pytest_billing.feature');
    fs.writeFileSync(behaveFilePath, 'Feature: Behave Checkout\n  Scenario: Pay\n    Given x\n', 'utf8');
    fs.writeFileSync(pytestFilePath, 'Feature: Pytest Billing\n  Scenario: Invoice\n    Given y\n', 'utf8');

    const behaveUri = vscode.Uri.file(behaveFilePath);
    const pytestUri = vscode.Uri.file(pytestFilePath);
    const bBase = behaveUri.toString();
    const pBase = pytestUri.toString();
    const rootCanon = vscode.Uri.file(tmpDir).toString().toLowerCase();

    const makePytestMeta = (nodeIds: string[]): TestItemFrameworkMetadata => ({
        frameworkId: 'pytest-bdd',
        projectRootCanonicalUri: rootCanon,
        state: 'collected',
        runnable: nodeIds.length > 0,
        bindingModuleRelativePaths: ['tests/test_billing.py'],
        bindingModuleCanonicalUris: [`${rootCanon}/tests/test_billing.py`],
        bindingSymbolNames: ['test_billing'],
        collectedNodeIds: nodeIds,
        customParameterIds: [],
        dynamicBindingPossible: false,
        hasUnresolvedDynamicMetadata: false,
        stale: false
    });

    const behaveFile = ctrl.createTestItem(bBase, 'behave_checkout.feature', behaveUri);
    behaveFile.description = 'behave_checkout.feature';
    metaMap.set(behaveFile.id, createBehaveItemMetadata());

    const behaveFeature = ctrl.createTestItem(`${bBase}#feature:1`, 'Behave Checkout', behaveUri);
    behaveFeature.description = 'Feature';
    metaMap.set(behaveFeature.id, createBehaveItemMetadata());
    behaveFile.children.add(behaveFeature);

    const bSc1 = ctrl.createTestItem(`${bBase}#scenario:3`, 'Pay card', behaveUri);
    bSc1.description = 'Scenario';
    metaMap.set(bSc1.id, createBehaveItemMetadata());
    behaveFeature.children.add(bSc1);

    const bErrorChild = ctrl.createTestItem(`${bSc1.id}#error:1`, 'Previous failure', behaveUri);
    bErrorChild.description = 'Exception';
    bSc1.children.add(bErrorChild);

    const bOutline = ctrl.createTestItem(`${bBase}#scenario:8`, 'Pay tiers', behaveUri);
    bOutline.description = 'Scenario Outline';
    metaMap.set(bOutline.id, createBehaveItemMetadata());
    behaveFeature.children.add(bOutline);

    const bExamples = ctrl.createTestItem(`${bBase}#examples:11`, 'Examples: Tiers', behaveUri);
    bExamples.description = 'Examples';
    metaMap.set(bExamples.id, createBehaveItemMetadata());
    bOutline.children.add(bExamples);

    const bRow1 = ctrl.createTestItem(`${bBase}#scenario:13`, 'gold | 10', behaveUri);
    bRow1.description = 'Example';
    metaMap.set(bRow1.id, createBehaveItemMetadata());
    bExamples.children.add(bRow1);

    const bRow2 = ctrl.createTestItem(`${bBase}#scenario:14`, 'vip | 20', behaveUri);
    bRow2.description = 'Example';
    metaMap.set(bRow2.id, createBehaveItemMetadata());
    bExamples.children.add(bRow2);

    const bEmptyOutline = ctrl.createTestItem(`${bBase}#scenario:20`, 'Empty Outline', behaveUri);
    bEmptyOutline.description = 'Scenario Outline';
    metaMap.set(bEmptyOutline.id, createBehaveItemMetadata());
    behaveFeature.children.add(bEmptyOutline);

    const bEmptyExamples = ctrl.createTestItem(`${bBase}#examples:22`, 'Examples: Empty', behaveUri);
    bEmptyExamples.description = 'Examples';
    metaMap.set(bEmptyExamples.id, createBehaveItemMetadata());
    bEmptyOutline.children.add(bEmptyExamples);

    const pNodeSc1 = 'tests/test_billing.py::test_invoice';
    const pNodeRow1 = 'tests/test_billing.py::test_tax[us]';
    const pNodeRow2 = 'tests/test_billing.py::test_tax[eu]';

    const pytestFile = ctrl.createTestItem(pBase, 'pytest_billing.feature', pytestUri);
    pytestFile.description = 'pytest_billing.feature · pytest-bdd';
    metaMap.set(pytestFile.id, makePytestMeta([pNodeSc1, pNodeRow1, pNodeRow2]));

    const pytestFeature = ctrl.createTestItem(`${pBase}#feature:1`, 'Pytest Billing', pytestUri);
    pytestFeature.description = 'Feature · pytest-bdd';
    metaMap.set(pytestFeature.id, makePytestMeta([pNodeSc1, pNodeRow1, pNodeRow2]));
    pytestFile.children.add(pytestFeature);

    const pSc1 = ctrl.createTestItem(`${pBase}#scenario:3`, 'Create invoice', pytestUri);
    pSc1.description = 'Scenario · pytest-bdd';
    metaMap.set(pSc1.id, makePytestMeta([pNodeSc1]));
    pytestFeature.children.add(pSc1);

    const pOutline = ctrl.createTestItem(`${pBase}#scenario:8`, 'Compute tax', pytestUri);
    pOutline.description = 'Scenario Outline · pytest-bdd';
    metaMap.set(pOutline.id, makePytestMeta([pNodeRow1, pNodeRow2]));
    pytestFeature.children.add(pOutline);

    const pExamples = ctrl.createTestItem(`${pBase}#examples:11`, 'Examples: Regions', pytestUri);
    pExamples.description = 'Examples';
    metaMap.set(pExamples.id, makePytestMeta([pNodeRow1, pNodeRow2]));
    pOutline.children.add(pExamples);

    const pRow1 = ctrl.createTestItem(`${pBase}#scenario:13`, 'us | 5', pytestUri);
    pRow1.description = 'Example · pytest-bdd';
    metaMap.set(pRow1.id, makePytestMeta([pNodeRow1]));
    pExamples.children.add(pRow1);

    const pRow2 = ctrl.createTestItem(`${pBase}#scenario:14`, 'eu | 20', pytestUri);
    pRow2.description = 'Example · pytest-bdd';
    metaMap.set(pRow2.id, makePytestMeta([pNodeRow2]));
    pExamples.children.add(pRow2);

    ctrl.items.add(behaveFile);
    ctrl.items.add(pytestFile);

    return {
        behaveUri,
        pytestUri,
        behaveFile,
        behaveFeature,
        bSc1,
        bErrorChild,
        bOutline,
        bExamples,
        bRow1,
        bRow2,
        bEmptyOutline,
        bEmptyExamples,
        pytestFile,
        pytestFeature,
        pSc1,
        pOutline,
        pExamples,
        pRow1,
        pRow2,
        pNodeSc1,
        pNodeRow1,
        pNodeRow2
    };
}

suite('Execution Target Planner Characterization & Lifecycle Regression Suite', () => {
    let tmpDir: string;

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-target-plan-'));
    });

    teardown(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('Characterization: GherkinTestController.runHandler resolves exact target order across mixed Behave/pytest-bdd exclusions, duplicates, error nodes, empty outlines, and empty requests', async () => {
        const recorded: RecordedExecution[] = [];
        const behaveAdapter = createStubAdapter('stub-behave', 'behave', 'Behave', recorded);
        const pytestAdapter = createStubAdapter('stub-pytest', 'pytest-bdd', 'pytest-bdd', recorded);
        const registry = new ExecutionAdapterRegistry(behaveAdapter, [pytestAdapter]);

        const fakeContext = { extensionPath: tmpDir, subscriptions: [] } as unknown as vscode.ExtensionContext;
        const configDiag = vscode.languages.createDiagnosticCollection(`planner-char-cfg-${Date.now()}`);
        const configService = new ConfigurationService(configDiag, { async load() { return null; } } as any);
        const gtc = new GherkinTestController(
            fakeContext,
            configService,
            `gherkin-planner-char-${Date.now()}`,
            undefined,
            registry
        );
        const priv = gtc as any;
        const ctrl: vscode.TestController = priv.controller;
        const metaMap: Map<string, TestItemFrameworkMetadata> = priv.testItemFrameworkMetaById;

        let createdRuns = 0;
        let endedRuns = 0;
        const origCreateTestRun = ctrl.createTestRun.bind(ctrl);
        ctrl.createTestRun = (req: vscode.TestRunRequest, name?: string, persist?: boolean) => {
            createdRuns++;
            const realRun = origCreateTestRun(req, name, persist);
            const origEnd = realRun.end.bind(realRun);
            realRun.end = () => {
                endedRuns++;
                origEnd();
            };
            return realRun;
        };

        const runAndCollect = async (include?: readonly vscode.TestItem[], exclude?: readonly vscode.TestItem[]) => {
            recorded.length = 0;
            const cts = new vscode.CancellationTokenSource();
            try {
                const ok = await priv.runHandler(new vscode.TestRunRequest(include, exclude), cts.token, 'run');
                return { ok, calls: recorded.map(r => ({ ...r })) };
            } finally {
                cts.dispose();
            }
        };

        try {
            const tree = buildMixedFixtureTree(ctrl, metaMap, tmpDir);

            // 1. File + Feature + leaf included simultaneously without exclusions:
            // note that tryReserveExecution scopes file-level reservations, so reserving file
            // first blocks overlapping feature/leaf in the same run; characterize both orders!
            const r1 = await runAndCollect([tree.behaveFile, tree.behaveFeature, tree.bRow1]);
            assert.strictEqual(r1.ok, true);
            assert.deepStrictEqual(
                r1.calls.map(c => `${c.adapterId}:${c.line ?? 'file'}`),
                ['stub-behave:file'],
                'File-level reservation deduplicates overlapping feature/leaf in the same file during execution'
            );

            // 2. Partial exclusion of one Examples row in a mixed Behave + pytest-bdd run
            const r2 = await runAndCollect(undefined, [tree.bRow2, tree.pRow2]);
            assert.strictEqual(r2.ok, true);
            assert.deepStrictEqual(
                r2.calls.map(c => ({ adapterId: c.adapterId, line: c.line, nodeIds: c.nodeIds })),
                [
                    { adapterId: 'stub-behave', line: 3, nodeIds: undefined },
                    { adapterId: 'stub-behave', line: 13, nodeIds: undefined },
                    { adapterId: 'stub-pytest', line: 3, nodeIds: [tree.pNodeSc1] },
                    { adapterId: 'stub-pytest', line: 13, nodeIds: [tree.pNodeRow1] }
                ],
                'Partial row exclusion must decompose both Behave and pytest-bdd containers in deterministic order without running excluded rows or empty outlines'
            );

            // 3. Duplicate selection (#examples: + its own row + repeated scenario)
            const r3 = await runAndCollect([tree.bExamples, tree.bRow1, tree.bSc1, tree.bSc1]);
            assert.strictEqual(r3.ok, true);
            assert.deepStrictEqual(
                r3.calls.map(c => c.line),
                [13, 14, 3],
                'Duplicate selection must deduplicate expanded rows and repeated scenarios while preserving first-seen order'
            );

            // 4. Error child node (#error:) as root resolves to its parent scenario
            const r4 = await runAndCollect([tree.bErrorChild]);
            assert.strictEqual(r4.ok, true);
            assert.deepStrictEqual(r4.calls.map(c => c.line), [3]);

            // 5. Empty Scenario Outline (0 example rows) produces no execution
            const r5 = await runAndCollect([tree.bEmptyOutline]);
            assert.strictEqual(r5.ok, false);
            assert.strictEqual(r5.calls.length, 0);

            // 6. Total exclusion and empty include request produce no execution
            const r6 = await runAndCollect([tree.behaveFile, tree.pytestFile], [tree.behaveFile, tree.pytestFile]);
            assert.strictEqual(r6.ok, false);
            assert.strictEqual(r6.calls.length, 0);

            const r7 = await runAndCollect([]);
            assert.strictEqual(r7.ok, false);
            assert.strictEqual(r7.calls.length, 0);

            // 7. Every created TestRun was ended exactly once and all reservations were released
            assert.strictEqual(createdRuns, endedRuns, 'Every created TestRun must end exactly once');
            const resBehave = tryReserveExecution(tree.behaveUri, undefined, 'testrun');
            assert.ok(resBehave, 'Behave file reservation must be released after runHandler completes');
            resBehave?.release();
            const resPytest = tryReserveExecution(tree.pytestUri, undefined, 'testrun');
            assert.ok(resPytest, 'pytest-bdd file reservation must be released after runHandler completes');
            resPytest?.release();
        } finally {
            gtc.dispose();
            configDiag.dispose();
        }
    });

    test('Pure planner (zero vscode dependency): folder + feature + leaf, mixed Behave/pytest-bdd exclusions, duplicates, error nodes, empty outlines, and empty requests', () => {
        // Behave tree: folder -> feature -> [sc1 (+ #error: child), rule -> [outline(examples -> [row1, row2]), emptyOutline]]
        const bErrChild = makePureNode('file:///ws/behave/a.feature#scenario:3#error:1', 'Exception');
        const bSc1 = makePureNode('file:///ws/behave/a.feature#scenario:3', 'Scenario', [bErrChild]);
        const bRow1 = makePureNode('file:///ws/behave/a.feature#scenario:13', 'Example');
        const bRow2 = makePureNode('file:///ws/behave/a.feature#scenario:14', 'Example');
        const bExamples = makePureNode('file:///ws/behave/a.feature#examples:11', 'Examples', [bRow1, bRow2]);
        const bOutline = makePureNode('file:///ws/behave/a.feature#scenario:8', 'Scenario Outline', [bExamples]);
        const bEmptyExamples = makePureNode('file:///ws/behave/a.feature#examples:22', 'Examples', []);
        const bEmptyOutline = makePureNode('file:///ws/behave/a.feature#scenario:20', 'Scenario Outline', [bEmptyExamples]);
        const bRule = makePureNode('file:///ws/behave/a.feature#rule:7', 'Rule', [bOutline, bEmptyOutline]);
        const bFeature = makePureNode('file:///ws/behave/a.feature#feature:1', 'Feature', [bSc1, bRule]);
        const bFile = makePureNode('file:///ws/behave/a.feature', 'a.feature', [bFeature]);
        const bFolder = makePureNode('file:///ws/behave', 'behave', [bFile]);

        // pytest-bdd tree: file -> feature -> [pSc1, pOutline(pExamples -> [pRow1, pRow2]), discoveryError]
        const pSc1 = makePureNode('file:///ws/pytest/b.feature#scenario:3', 'Scenario · pytest-bdd');
        const pRow1 = makePureNode('file:///ws/pytest/b.feature#scenario:13', 'Example · pytest-bdd');
        const pRow2 = makePureNode('file:///ws/pytest/b.feature#scenario:14', 'Example · pytest-bdd');
        const pExamples = makePureNode('file:///ws/pytest/b.feature#examples:11', 'Examples', [pRow1, pRow2]);
        const pOutline = makePureNode('file:///ws/pytest/b.feature#scenario:8', 'Scenario Outline · pytest-bdd', [pExamples]);
        const pDiscoveryErr = makePureNode('file:///ws/pytest/b.feature#error:parse', 'Exception');
        const pFeature = makePureNode('file:///ws/pytest/b.feature#feature:1', 'Feature · pytest-bdd', [pSc1, pOutline, pDiscoveryErr]);
        const pFile = makePureNode('file:///ws/pytest/b.feature', 'b.feature · pytest-bdd', [pFeature]);
        const allRoots = [bFolder, pFile];

        assert.strictEqual(isTestTargetKind(pFeature, 'Feature'), true);
        assert.strictEqual(isTestTargetKind(pRow1, 'Example'), true);
        assert.strictEqual(isExecutableLeafTestTarget(bRow1), true);
        assert.strictEqual(isExecutableLeafTestTarget(bOutline), false);
        assert.strictEqual(isExecutableLeafTestTarget(bErrChild), false);
        assert.deepStrictEqual(
            collectExecutableLeafTargets(allRoots).map(n => n.id),
            [bSc1.id, bRow1.id, bRow2.id, pSc1.id, pRow1.id, pRow2.id]
        );

        // 1. Include folder + feature + leaf together without exclusions
        const combinedNoExclude = planExecutionTargets({
            include: [bFolder, bFeature, bRow1],
            allRootItems: allRoots
        });
        assert.deepStrictEqual(
            combinedNoExclude.executionItems.map(n => n.id),
            [bFolder.id, bFeature.id, bRow1.id]
        );

        // 2. Include folder + feature + leaf while excluding bRow2 -> decomposes and deduplicates bRow1 & bSc1
        const combinedPartialExclude = planExecutionTargets({
            include: [bFolder, bFeature, bRow1],
            allRootItems: allRoots,
            exclude: [bRow2]
        });
        assert.deepStrictEqual(
            combinedPartialExclude.executionItems.map(n => n.id),
            [bSc1.id, bRow1.id]
        );

        // 3. Mixed Behave + pytest-bdd run with partial exclusion on one row in each project
        const mixedPartial = planExecutionTargets({
            include: undefined,
            allRootItems: allRoots,
            exclude: [bRow2, pRow2]
        });
        assert.deepStrictEqual(
            mixedPartial.executionItems.map(n => n.id),
            [bSc1.id, bRow1.id, pSc1.id, pRow1.id]
        );

        // 4. Total exclusion by container and by all leaves
        const totalByRoot = planExecutionTargets({
            include: [bFolder, pFile],
            allRootItems: allRoots,
            exclude: [bFolder, pFile]
        });
        assert.deepStrictEqual(totalByRoot.executionItems, []);

        const totalByLeaves = planExecutionTargets({
            include: [pFile],
            allRootItems: allRoots,
            exclude: [pSc1, pRow1, pRow2]
        });
        assert.deepStrictEqual(totalByLeaves.executionItems, []);

        // 5. Duplicate selection (#examples: + its own leaf + repeated scenario)
        const duplicated = planExecutionTargets({
            include: [bExamples, bRow1, bSc1, bSc1, pExamples, pRow2],
            allRootItems: allRoots
        });
        assert.deepStrictEqual(
            duplicated.executionItems.map(n => n.id),
            [bRow1.id, bRow2.id, bSc1.id, pRow1.id, pRow2.id]
        );

        // 6. Discovery/runtime #error: nodes: included with parent -> runs parent; excluded or detached -> skipped
        const errorRootWithParent = planExecutionTargets({
            include: [bErrChild, pDiscoveryErr],
            allRootItems: allRoots
        });
        assert.deepStrictEqual(
            errorRootWithParent.executionItems.map(n => n.id),
            [bSc1.id, pFeature.id]
        );

        const excludedErrorRoot = planExecutionTargets({
            include: [bErrChild],
            allRootItems: allRoots,
            exclude: [bErrChild]
        });
        assert.deepStrictEqual(excludedErrorRoot.executionItems, []);

        const detachedErrorRoot = makePureNode('file:///ws/orphan.feature#error:1', 'Exception');
        const detachedPlan = planExecutionTargets({
            include: [detachedErrorRoot],
            allRootItems: []
        });
        assert.deepStrictEqual(detachedPlan.executionItems, []);

        // 7. Empty Scenario Outline and empty requests
        assert.deepStrictEqual(
            planExecutionTargets({ include: [bEmptyOutline], allRootItems: allRoots }).executionItems,
            []
        );
        assert.deepStrictEqual(
            planExecutionTargets({ include: [], allRootItems: allRoots }).executionItems,
            []
        );
        assert.deepStrictEqual(
            planExecutionTargets({ include: undefined, allRootItems: [] }).executionItems,
            []
        );
    });

    test('Lifecycle invariants: concurrency blocking, disjoint parallel runs, cancellation, adapter error, reservation release, and single TestRun.end() on every exit path', async () => {
        const recorded: RecordedExecution[] = [];
        let releaseGateA: (() => void) | undefined;
        let startedA: (() => void) | undefined;
        const gateAPromise = new Promise<void>(resolve => { releaseGateA = resolve; });
        const startedAPromise = new Promise<void>(resolve => { startedA = resolve; });
        let throwOnNext = false;

        const behaveAdapter = createStubAdapter('stub-behave', 'behave', 'Behave', recorded, {
            onRun: async (ctx) => {
                if (throwOnNext) {
                    throwOnNext = false;
                    throw new Error('Simulated adapter failure');
                }
                if (ctx.targetLine === 3) {
                    startedA?.();
                    await gateAPromise;
                }
                return { exitCode: 0, executionEventsEmitted: 1 };
            }
        });
        const pytestAdapter = createStubAdapter('stub-pytest', 'pytest-bdd', 'pytest-bdd', recorded);
        const registry = new ExecutionAdapterRegistry(behaveAdapter, [pytestAdapter]);

        const fakeContext = { extensionPath: tmpDir, subscriptions: [] } as unknown as vscode.ExtensionContext;
        const configDiag = vscode.languages.createDiagnosticCollection(`planner-life-cfg-${Date.now()}`);
        const configService = new ConfigurationService(configDiag, { async load() { return null; } } as any);
        const gtc = new GherkinTestController(
            fakeContext,
            configService,
            `gherkin-planner-life-${Date.now()}`,
            undefined,
            registry
        );
        const priv = gtc as any;
        const ctrl: vscode.TestController = priv.controller;
        const metaMap: Map<string, TestItemFrameworkMetadata> = priv.testItemFrameworkMetaById;

        const runEndCounts: number[] = [];
        const failedMessages: string[] = [];
        const origCreateTestRun = ctrl.createTestRun.bind(ctrl);
        ctrl.createTestRun = (req: vscode.TestRunRequest, name?: string, persist?: boolean) => {
            const idx = runEndCounts.length;
            runEndCounts.push(0);
            const realRun = origCreateTestRun(req, name, persist);
            const origFailed = realRun.failed.bind(realRun);
            realRun.failed = (test, message, duration) => {
                const msgList = Array.isArray(message) ? message : [message];
                for (const m of msgList) {
                    failedMessages.push(typeof m.message === 'string' ? m.message : m.message.value);
                }
                origFailed(test, message, duration);
            };
            const origEnd = realRun.end.bind(realRun);
            realRun.end = () => {
                runEndCounts[idx]++;
                origEnd();
            };
            return realRun;
        };

        try {
            const tree = buildMixedFixtureTree(ctrl, metaMap, tmpDir);

            // 1. Pre-cancelled token ends its created TestRun exactly once without launching adapters or leaking reservations
            const preCancelledCts = new vscode.CancellationTokenSource();
            preCancelledCts.cancel();
            const preCancelledOk = await priv.runHandler(new vscode.TestRunRequest([tree.bRow1]), preCancelledCts.token, 'run');
            preCancelledCts.dispose();
            assert.strictEqual(preCancelledOk, false);
            assert.strictEqual(recorded.length, 0);
            assert.deepStrictEqual(runEndCounts, [1], 'Pre-cancelled run must end its TestRun exactly once');

            // 2. Concurrent overlapping request is rejected while disjoint pytest-bdd run executes concurrently
            const ctsA = new vscode.CancellationTokenSource();
            const runAPromise = priv.runHandler(new vscode.TestRunRequest([tree.bSc1]), ctsA.token, 'run');
            await startedAPromise;

            const ctsOverlap = new vscode.CancellationTokenSource();
            const overlapOk = await priv.runHandler(new vscode.TestRunRequest([tree.bSc1]), ctsOverlap.token, 'run');
            ctsOverlap.dispose();
            assert.strictEqual(overlapOk, false, 'Overlapping concurrent run on same scenario must be rejected');

            const ctsDisjoint = new vscode.CancellationTokenSource();
            const disjointOk = await priv.runHandler(new vscode.TestRunRequest([tree.pSc1]), ctsDisjoint.token, 'run');
            ctsDisjoint.dispose();
            assert.strictEqual(disjointOk, true, 'Disjoint concurrent run on another file must proceed');

            releaseGateA?.();
            const runAOk = await runAPromise;
            ctsA.dispose();
            assert.strictEqual(runAOk, true);

            // 3. Adapter exception is contained cleanly, reports failure on TestRun, releases reservations, and ends TestRun exactly once
            throwOnNext = true;
            const ctsErr = new vscode.CancellationTokenSource();
            try {
                await priv.runHandler(new vscode.TestRunRequest([tree.bRow1]), ctsErr.token, 'run');
            } finally {
                ctsErr.dispose();
            }
            assert.ok(
                failedMessages.some(m => m.includes('Simulated adapter failure')),
                'Adapter exception must be surfaced as a TestRun failure message'
            );

            // Verify every created TestRun was ended exactly once (never 0, never >1)
            assert.ok(runEndCounts.length >= 4, `Expected >=4 TestRuns across scenarios, got ${runEndCounts.length}`);
            assert.ok(
                runEndCounts.every(c => c === 1),
                `Every created TestRun must call end() exactly once, got counts=${JSON.stringify(runEndCounts)}`
            );

            // Verify all reservations were cleanly released across all exit paths
            for (const [uri, line] of [
                [tree.behaveUri, 3],
                [tree.behaveUri, 13],
                [tree.pytestUri, 3]
            ] as const) {
                const probe = tryReserveExecution(uri, line, 'testrun');
                assert.ok(probe, `Reservation for ${uri.toString()}:${line} must be released`);
                probe?.release();
            }
        } finally {
            gtc.dispose();
            configDiag.dispose();
        }
    });
});
