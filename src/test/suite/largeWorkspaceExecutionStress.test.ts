import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { performance } from 'perf_hooks';
import { astRepository } from '../../ast';
import { SymbolCache } from '../../cache';
import { WorkspaceGraph } from '../../graph';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import {
    computeExecutionCounts,
    computeOutlineParameterInsights,
    computeRunAnalytics,
    isTerminalScenarioStatus,
    isTerminalStepStatus
} from '../../executionInspector/models';
import { ExecutionResultStore } from '../../executionInspector/store';
import { ExecutionInspectorController } from '../../executionInspector/webview/controller';
import { ExecutionTargetRunner, InspectorHostMessage } from '../../executionInspector/webview/types';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';

function createDeterministicPrng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function createNoopRunner(): ExecutionTargetRunner {
    return {
        rerunTarget: async () => ({ executed: true }),
        debugTarget: async () => ({ executed: true })
    };
}

function createTrackedMockWebviewPanel(options: { dropNextPosts?: number } = {}) {
    const onDisposeEmitter = new vscode.EventEmitter<void>();
    const onViewStateEmitter = new vscode.EventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>();
    const onMessageEmitter = new vscode.EventEmitter<unknown>();
    const postedMessages: InspectorHostMessage[] = [];
    let dropRemaining = options.dropNextPosts ?? 0;
    let isDisposed = false;

    const panel = {
        viewType: 'gherkinExecutionInspector',
        title: 'Gherkin Execution Inspector',
        visible: true,
        active: true,
        viewColumn: vscode.ViewColumn.One,
        options: {},
        webview: {
            html: '',
            cspSource: 'vscode-resource:',
            options: {},
            postMessage: async (msg: InspectorHostMessage) => {
                if (isDisposed) {
                    return false;
                }
                if (dropRemaining > 0) {
                    dropRemaining--;
                    return false;
                }
                postedMessages.push(msg);
                return true;
            },
            asWebviewUri: (u: vscode.Uri) => u,
            onDidReceiveMessage: onMessageEmitter.event
        },
        onDidDispose: onDisposeEmitter.event,
        onDidChangeViewState: onViewStateEmitter.event,
        reveal: () => {
            panel.visible = true;
        },
        dispose: () => {
            if (isDisposed) {
                return;
            }
            isDisposed = true;
            onDisposeEmitter.fire();
            onDisposeEmitter.dispose();
            onViewStateEmitter.dispose();
            onMessageEmitter.dispose();
        }
    };

    return {
        panel: panel as unknown as vscode.WebviewPanel,
        postedMessages,
        setDropNextPosts: (count: number) => {
            dropRemaining = count;
        },
        fireMessage: (msg: unknown) => onMessageEmitter.fire(msg)
    };
}

suite('Large Workspace & Execution Stress Regression Suite', () => {
    const origCreateWebviewPanel = vscode.window.createWebviewPanel;
    const origShowInfo = vscode.window.showInformationMessage;

    teardown(() => {
        (vscode.window as unknown as { createWebviewPanel: typeof origCreateWebviewPanel }).createWebviewPanel = origCreateWebviewPanel;
        (vscode.window as unknown as { showInformationMessage: typeof origShowInfo }).showInformationMessage = origShowInfo;
    });

    test('Normal success case: bounded workspace parse, execution ingestion, and Inspector snapshot stay fast and exact', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-stress-norm-'));
        const symCache = new SymbolCache();
        const graph = new WorkspaceGraph(symCache);
        const store = new ExecutionResultStore({
            maxCompletedRuns: 5,
            maxTotalRetainedBytes: 4 * 1024 * 1024,
            maxTotalRetainedRecords: 10_000
        });

        try {
            const featurePath = path.join(tmpDir, 'normal.feature');
            const lines = ['Feature: Normal Stress Baseline', ''];
            for (let i = 0; i < 40; i++) {
                lines.push(`  Scenario: Baseline case ${i}`);
                lines.push(`    Given baseline precondition ${i}`);
                lines.push(`    Then baseline outcome ${i} succeeds`);
                lines.push('');
            }
            fs.writeFileSync(featurePath, lines.join('\n'), 'utf8');
            const featureUri = vscode.Uri.file(featurePath);

            const t0 = performance.now();
            const parsedDoc = await astRepository.getAST({
                uri: featureUri,
                version: 1,
                getText: () => fs.readFileSync(featurePath, 'utf8')
            });
            const parsedStepsCount = (parsedDoc.document?.feature?.children ?? []).reduce(
                (acc, child) => acc + (child.scenario?.steps.length ?? 0),
                0
            );
            assert.strictEqual(parsedStepsCount, 80, 'AstRepository should parse all 80 baseline steps');

            const runId = 'norm-stress-run';
            const baseTs = 1700010000000;
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Normal Stress Baseline',
                framework: 'Behave',
                mode: 'run',
                workspaceId: vscode.Uri.file(tmpDir).toString(),
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 40,
                timestamp: baseTs
            });

            for (let i = 0; i < 40; i++) {
                const scId = `${featureUri.toString()}#sc:${i}`;
                store.applyEvent({
                    type: 'scenario_enqueued',
                    runId,
                    scenario: {
                        id: scId,
                        testItemId: scId,
                        featureId: `${featureUri.toString()}#feature`,
                        featureName: 'Normal Stress Baseline',
                        featureUri: featureUri.toString(),
                        scenarioId: scId,
                        scenarioName: `Baseline case ${i}`,
                        isOutlineExample: false,
                        line: 3 + i * 4
                    }
                });
                store.applyEvent({
                    type: 'scenario_started',
                    runId,
                    scenarioId: scId,
                    testItemId: scId,
                    featureId: `${featureUri.toString()}#feature`,
                    featureName: 'Normal Stress Baseline',
                    featureUri: featureUri.toString(),
                    scenarioName: `Baseline case ${i}`,
                    isOutlineExample: false,
                    timestamp: baseTs + i * 5
                });
                store.applyEvent({
                    type: 'step_finished',
                    runId,
                    scenarioId: scId,
                    stepId: `${scId}#st:0`,
                    index: 0,
                    keyword: 'Given',
                    text: `baseline precondition ${i}`,
                    status: 'passed',
                    durationMs: 2,
                    timingSource: 'framework'
                });
                store.applyEvent({
                    type: 'scenario_finished',
                    runId,
                    scenarioId: scId,
                    status: 'passed',
                    durationMs: 2,
                    endTime: baseTs + i * 5 + 2
                });
            }
            store.applyEvent({ type: 'run_finished', runId, timestamp: baseTs + 500 });

            const snapshot = buildInspectorSnapshot(store);
            const budget = store.getMemoryBudgetSnapshot();
            const elapsedMs = performance.now() - t0;

            assert.strictEqual(snapshot.selectedRun?.status, 'passed');
            assert.strictEqual(snapshot.selectedRun?.counts.total, 40);
            assert.strictEqual(snapshot.selectedRun?.counts.passed, 40);
            assert.strictEqual(budget.evictedCompletedRuns, 0);
            assert.strictEqual(budget.truncatedBuffers, 0);
            assert.strictEqual(budget.memoryPressureActive, false);
            assert.ok(elapsedMs < 3000, `Baseline stress check took unexpectedly long: ${elapsedMs.toFixed(1)}ms`);
        } finally {
            graph.dispose();
            symCache.dispose();
            store.dispose();
            astRepository.clear();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('Large outlines: 2,500 multi-block Examples rows keep exact accounting, O(R) deduplicated snapshots, and exact parameter insights', () => {
        const store = new ExecutionResultStore({
            maxCompletedRuns: 3,
            maxTotalRetainedBytes: 8 * 1024 * 1024,
            maxTotalRetainedRecords: 20_000
        });
        const rand = createDeterministicPrng(9911);
        const totalRows = 2_500;
        const blocks = 4;
        const rowsPerBlock = totalRows / blocks;
        const regions = ['us-east', 'eu-west', 'ap-south', 'sa-east'];
        const tiers = ['standard', 'gold', 'vip'];
        const featureUri = 'file:///ws/large_outline.feature';
        const outlineId = `${featureUri}#scenario:3`;
        const runId = 'large-outline-2500';

        try {
            const t0 = performance.now();
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Large Outline 2,500 Rows',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: totalRows,
                timestamp: 1700020000000
            });

            // Phase 1: Enqueue all 2,500 outline rows and verify immediate memory/record counter accounting
            for (let b = 0; b < blocks; b++) {
                for (let r = 0; r < rowsPerBlock; r++) {
                    const idx = b * rowsPerBlock + r;
                    const scId = `${featureUri}#ex:${b}:${r}`;
                    const region = regions[b];
                    const tier = tiers[idx % tiers.length];
                    store.applyEvent({
                        type: 'scenario_enqueued',
                        runId,
                        scenario: {
                            id: scId,
                            testItemId: scId,
                            featureId: `${featureUri}#feature`,
                            featureName: 'Large Outline Feature',
                            featureUri,
                            scenarioId: outlineId,
                            scenarioName: 'Massive Pricing Matrix',
                            exampleId: scId,
                            exampleGroup: `Region ${region}`,
                            exampleGroupIndex: b,
                            exampleGroupLine: 10 + b * (rowsPerBlock + 5),
                            exampleRowIndex: r,
                            exampleLabel: `${region} | ${tier}`,
                            exampleRowValues: `${region} | ${tier}`,
                            exampleColumns: ['region', 'tier'],
                            exampleValues: [region, tier],
                            isOutlineExample: true,
                            line: 12 + b * (rowsPerBlock + 5) + r
                        }
                    });
                }
            }

            const afterEnqueue = store.getInternalResourceCounts();
            assert.strictEqual(
                afterEnqueue.approxRetainedRecords,
                totalRows,
                'scenario_enqueued must immediately account for every enqueued scenario record'
            );
            assert.ok(
                afterEnqueue.approxRetainedBytes >= totalRows * 256,
                'scenario_enqueued must immediately account for scenario retained bytes'
            );

            // Phase 2: Execute all 2,500 rows with deterministic statuses
            let expectedPassed = 0;
            let expectedFailed = 0;
            let expectedSkipped = 0;
            for (let b = 0; b < blocks; b++) {
                for (let r = 0; r < rowsPerBlock; r++) {
                    const idx = b * rowsPerBlock + r;
                    const scId = `${featureUri}#ex:${b}:${r}`;
                    const roll = rand();
                    const status = roll < 0.06 ? 'failed' : (roll < 0.10 ? 'skipped' : 'passed');
                    if (status === 'passed') expectedPassed++;
                    else if (status === 'failed') expectedFailed++;
                    else expectedSkipped++;

                    store.applyEvent({
                        type: 'scenario_started',
                        runId,
                        scenarioId: scId,
                        testItemId: scId,
                        outlineScenarioId: outlineId,
                        featureId: `${featureUri}#feature`,
                        featureName: 'Large Outline Feature',
                        featureUri,
                        scenarioName: 'Massive Pricing Matrix',
                        isOutlineExample: true,
                        timestamp: 1700020000100 + idx
                    });
                    store.applyEvent({
                        type: 'step_finished',
                        runId,
                        scenarioId: scId,
                        stepId: `${scId}#st:0`,
                        index: 0,
                        keyword: 'Then',
                        text: 'price matches matrix',
                        status,
                        durationMs: status === 'skipped' ? undefined : 2,
                        error: status === 'failed' ? { message: `AssertionError: bad price row=${idx}` } : undefined
                    });
                    store.applyEvent({
                        type: 'scenario_finished',
                        runId,
                        scenarioId: scId,
                        status,
                        durationMs: status === 'skipped' ? undefined : 2,
                        endTime: 1700020000102 + idx
                    });
                }
            }
            store.applyEvent({ type: 'run_finished', runId, timestamp: 1700020010000 });

            const run = store.getRun(runId)!;
            const analytics = computeRunAnalytics(run);
            const outlineKeys = Object.keys(analytics.outlineResultsByKey);
            assert.strictEqual(outlineKeys.length, 1, 'All 2,500 rows must group into 1 deduplicated Scenario Outline');

            const outlineView = analytics.outlineResultsByKey[outlineKeys[0]];
            assert.strictEqual(outlineView.blocks.length, blocks);
            assert.strictEqual(outlineView.totalRows, totalRows);
            const sumPassed = outlineView.blocks.reduce((acc, blk) => acc + blk.passedCount, 0);
            const sumFailed = outlineView.blocks.reduce((acc, blk) => acc + blk.failedCount, 0);
            const sumSkipped = outlineView.blocks.reduce((acc, blk) => acc + blk.skippedCount, 0);
            assert.strictEqual(sumPassed, expectedPassed);
            assert.strictEqual(sumFailed, expectedFailed);
            assert.strictEqual(sumSkipped, expectedSkipped);

            const insights = computeOutlineParameterInsights(outlineView, { parameterName: 'region' });
            assert.strictEqual(insights.buckets.length, 4);
            const sumBuckets = insights.buckets.reduce((acc, b) => acc + b.total, 0);
            assert.strictEqual(sumBuckets + insights.missingRowCount, totalRows);

            const snapshot = buildInspectorSnapshot(store);
            assert.strictEqual(Object.keys(snapshot.selectedRun?.outlineResultsByKey ?? {}).length, 1);
            assert.strictEqual(snapshot.selectedRun?.outlineResultsByScenarioId, undefined, 'Large outlines must omit duplicated per-row maps');
            const elapsedMs = performance.now() - t0;
            assert.ok(elapsedMs < 3000, `2,500-row outline stress exceeded 3s: ${elapsedMs.toFixed(1)}ms`);
        } finally {
            store.dispose();
        }
    });

    test('Event bursts: active-floor scaling avoids O(N^2) cliff and controller coalesces without dropping final state', async () => {
        // Use a small maxTotalRetainedRecords (1,000) while ingesting 4,000 records in one active run
        // to prove the O(1) active-floor guard prevents O(N^2) rescans on every subsequent event.
        const store = new ExecutionResultStore({
            maxCompletedRuns: 3,
            maxTotalRetainedBytes: 4 * 1024 * 1024,
            maxTotalRetainedRecords: 1_000
        });
        const symCache = new SymbolCache();
        const mockPanel = createTrackedMockWebviewPanel();
        (vscode.window as unknown as { createWebviewPanel: typeof origCreateWebviewPanel }).createWebviewPanel = () => mockPanel.panel;

        const controller = new ExecutionInspectorController(store, symCache, createNoopRunner(), 35);
        const scenarioCount = 1_000; // 1,000 scenarios x (1 + 3 steps) = 4,000 records (4x over cap)
        const runId = 'burst-active-floor';

        try {
            controller.open({ tab: 'overview' });
            const t0 = performance.now();

            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Rapid Burst Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: scenarioCount,
                timestamp: 1700030000000
            });

            let expectedFailed = 0;
            for (let i = 0; i < scenarioCount; i++) {
                const scId = `${runId}#sc:${i}`;
                const willFail = i % 50 === 0;
                if (willFail) expectedFailed++;

                store.applyEvent({
                    type: 'scenario_started',
                    runId,
                    scenarioId: scId,
                    testItemId: scId,
                    featureId: 'file:///ws/burst.feature#feature',
                    featureName: 'Burst Feature',
                    featureUri: 'file:///ws/burst.feature',
                    scenarioName: `Burst Case ${i}`,
                    isOutlineExample: false,
                    timestamp: 1700030000010 + i
                });
                for (let st = 0; st < 3; st++) {
                    const failed = willFail && st === 2;
                    store.applyEvent({
                        type: 'step_finished',
                        runId,
                        scenarioId: scId,
                        stepId: `${scId}#st:${st}`,
                        index: st,
                        keyword: st === 0 ? 'Given' : (st === 1 ? 'When' : 'Then'),
                        text: `step ${st}`,
                        status: failed ? 'failed' : 'passed',
                        durationMs: 1,
                        error: failed ? { message: `AssertionError: burst fail ${i}` } : undefined
                    });
                }
                if (i % 5 === 0) {
                    store.applyEvent({
                        type: 'output_appended',
                        runId,
                        scenarioId: scId,
                        text: `burst line ${i}\n`
                    });
                }
                store.applyEvent({
                    type: 'scenario_finished',
                    runId,
                    scenarioId: scId,
                    status: willFail ? 'failed' : 'passed',
                    durationMs: 3,
                    endTime: 1700030000013 + i
                });
            }

            // Simulate a dropped postMessage on the terminal flush to verify recovery still delivers final state
            mockPanel.setDropNextPosts(1);
            store.applyEvent({ type: 'run_finished', runId, timestamp: 1700030010000 });
            const burstMs = performance.now() - t0;

            await new Promise((resolve) => setTimeout(resolve, 110));

            const metrics = controller.getUpdateMetrics();
            const snapshots = mockPanel.postedMessages.filter(
                (m): m is Extract<InspectorHostMessage, { type: 'snapshot' }> => m.type === 'snapshot'
            );
            assert.ok(snapshots.length >= 1, 'Recovery must deliver authoritative terminal snapshot after dropped postMessage');
            const finalSnap = snapshots[snapshots.length - 1];
            assert.strictEqual(finalSnap.payload.selectedRun?.id, runId);
            assert.strictEqual(finalSnap.payload.selectedRun?.status, 'failed');
            assert.strictEqual(finalSnap.payload.selectedRun?.counts.total, scenarioCount);
            assert.strictEqual(finalSnap.payload.selectedRun?.counts.failed, expectedFailed);
            assert.ok(metrics.coalescedEvents > 4_000, `Expected heavy coalescing (>4,000), got ${metrics.coalescedEvents}`);
            assert.ok(metrics.droppedDeliveries >= 1, 'Dropped terminal delivery must be detected and recovered');
            assert.ok(mockPanel.postedMessages.length < 15, `Coalescing must cap host messages (<15), sent ${mockPanel.postedMessages.length}`);
            assert.ok(burstMs < 2000, `4,000-record active-floor burst took too long (possible O(N^2)): ${burstMs.toFixed(1)}ms`);
        } finally {
            controller.dispose();
            symCache.dispose();
            store.dispose();
        }
    });

    test('Long logs: multi-megabyte log bursts stay within global byte budget, preserve failure diagnostics, and truncate visibly', () => {
        const maxBytes = 256 * 1024;
        const store = new ExecutionResultStore({
            maxCompletedRuns: 3,
            maxRunOutputChars: 32 * 1024,
            maxScenarioOutputChars: 8 * 1024,
            maxStepOutputChars: 4 * 1024,
            maxTotalRetainedBytes: maxBytes,
            maxTotalRetainedRecords: 5_000
        });

        try {
            const hugeChunk = 'X'.repeat(512 * 1024); // 512 KB chunk
            const mediumChunk = 'LOG_LINE_0123456789_'.repeat(500) + '\n';

            for (let r = 0; r < 8; r++) {
                const runId = `long-log-run-${r}`;
                const ts = 1700040000000 + r * 500;
                store.applyEvent({
                    type: 'run_started',
                    runId,
                    name: `Long Log Run ${r}`,
                    framework: 'Behave',
                    mode: 'run',
                    workspaceId: 'file:///ws',
                    capabilities: BEHAVE_CAPABILITIES,
                    totalSelected: 6,
                    timestamp: ts
                });

                const failId = `${runId}#sc:fail`;
                store.applyEvent({
                    type: 'scenario_started',
                    runId,
                    scenarioId: failId,
                    testItemId: failId,
                    featureId: 'file:///ws/logs.feature#feature',
                    featureName: 'Logs Feature',
                    featureUri: 'file:///ws/logs.feature',
                    scenarioName: `Critical Failure ${r}`,
                    isOutlineExample: false,
                    timestamp: ts + 1
                });
                store.applyEvent({
                    type: 'step_finished',
                    runId,
                    scenarioId: failId,
                    stepId: `${failId}#st:0`,
                    index: 0,
                    keyword: 'Then',
                    text: 'assert critical invariant',
                    status: 'failed',
                    durationMs: 5,
                    error: { message: `AssertionError: preserved failure diagnostic run=${r}`, exceptionType: 'AssertionError' }
                });
                store.applyEvent({
                    type: 'scenario_finished',
                    runId,
                    scenarioId: failId,
                    status: 'failed',
                    durationMs: 5,
                    endTime: ts + 6
                });

                store.applyEvent({ type: 'output_appended', runId, text: hugeChunk });

                for (let s = 0; s < 5; s++) {
                    const scId = `${runId}#sc:pass:${s}`;
                    store.applyEvent({
                        type: 'scenario_started',
                        runId,
                        scenarioId: scId,
                        testItemId: scId,
                        featureId: 'file:///ws/logs.feature#feature',
                        featureName: 'Logs Feature',
                        featureUri: 'file:///ws/logs.feature',
                        scenarioName: `Noisy Pass ${s}`,
                        isOutlineExample: false,
                        timestamp: ts + 10 + s
                    });
                    store.applyEvent({ type: 'output_appended', runId, scenarioId: scId, text: mediumChunk });
                    store.applyEvent({
                        type: 'step_finished',
                        runId,
                        scenarioId: scId,
                        stepId: `${scId}#st:0`,
                        index: 0,
                        keyword: 'Given',
                        text: `noisy step ${s}`,
                        status: 'passed',
                        durationMs: 1,
                        output: mediumChunk
                    });
                    store.applyEvent({
                        type: 'scenario_finished',
                        runId,
                        scenarioId: scId,
                        status: 'passed',
                        durationMs: 1,
                        endTime: ts + 11 + s
                    });
                }
                store.applyEvent({ type: 'run_finished', runId, timestamp: ts + 100 });
            }

            const budget = store.getMemoryBudgetSnapshot();
            assert.ok(
                budget.retainedBytes <= maxBytes,
                `Retained bytes (${budget.retainedBytes}) must remain <= global budget (${maxBytes})`
            );
            assert.ok(budget.completedRuns <= 3, `Completed runs must stay <= 3, got ${budget.completedRuns}`);
            assert.ok(budget.evictedCompletedRuns >= 5, `Old runs must evict cleanly, evicted=${budget.evictedCompletedRuns}`);
            assert.ok(budget.truncatedBuffers > 0, 'Long logs must report visible truncation');

            const latest = store.getLatestRun()!;
            const counts = computeExecutionCounts(latest);
            assert.strictEqual(latest.status, 'failed');
            assert.strictEqual(counts.total, 6);
            assert.strictEqual(counts.failed, 1);
            assert.strictEqual(counts.passed, 5);
            assert.strictEqual(latest.outputTruncated, true);
            assert.ok((latest.outputOmittedChars ?? 0) > 500_000);
            const failedSc = latest.scenarios.find(s => s.id === `${latest.id}#sc:fail`)!;
            assert.ok(
                failedSc.error?.message.includes('preserved failure diagnostic run=7'),
                'Failure diagnostic must remain intact even under heavy log truncation'
            );
        } finally {
            store.dispose();
        }
    });

    test('Failure paths: mid-burst crash, late out-of-order flood, eviction while inspected, and workspace purge leave consistent state', () => {
        const store = new ExecutionResultStore({
            maxCompletedRuns: 2,
            maxTotalRetainedBytes: 512 * 1024,
            maxTotalRetainedRecords: 2_000
        });
        const symCache = new SymbolCache();
        const mockPanel = createTrackedMockWebviewPanel();
        (vscode.window as unknown as { createWebviewPanel: typeof origCreateWebviewPanel }).createWebviewPanel = () => mockPanel.panel;
        (vscode.window as unknown as { showInformationMessage: typeof origShowInfo }).showInformationMessage = async () => undefined;

        const controller = new ExecutionInspectorController(store, symCache, createNoopRunner(), 25);

        try {
            controller.open({ tab: 'overview' });

            const crashId = 'stress-crash-run';
            store.applyEvent({
                type: 'run_started',
                runId: crashId,
                name: 'Crashed Stress Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws-crash',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 300,
                timestamp: 1700050000000
            });
            for (let i = 0; i < 300; i++) {
                const scId = `${crashId}#sc:${i}`;
                store.applyEvent({
                    type: 'scenario_enqueued',
                    runId: crashId,
                    scenario: {
                        id: scId,
                        testItemId: scId,
                        featureId: 'file:///ws-crash/f.feature#feature',
                        featureName: 'Crash Feature',
                        featureUri: 'file:///ws-crash/f.feature',
                        scenarioId: scId,
                        scenarioName: `Case ${i}`,
                        isOutlineExample: false
                    }
                });
                if (i < 50) {
                    store.applyEvent({
                        type: 'scenario_started',
                        runId: crashId,
                        scenarioId: scId,
                        testItemId: scId,
                        featureId: 'file:///ws-crash/f.feature#feature',
                        featureName: 'Crash Feature',
                        featureUri: 'file:///ws-crash/f.feature',
                        scenarioName: `Case ${i}`,
                        isOutlineExample: false,
                        timestamp: 1700050000010 + i
                    });
                    store.applyEvent({
                        type: 'step_started',
                        runId: crashId,
                        scenarioId: scId,
                        stepId: `${scId}#st:0`,
                        index: 0,
                        keyword: 'Given',
                        text: 'running step before crash',
                        timestamp: 1700050000010 + i
                    });
                }
            }

            // Abrupt runner crash mid-burst
            store.applyEvent({
                type: 'run_errored',
                runId: crashId,
                timestamp: 1700050002000,
                error: { message: 'Process terminated unexpectedly (exit 137)', isHookOrProcessError: true }
            });

            // Flood 120 late events after terminal crash
            for (let i = 0; i < 120; i++) {
                store.applyEvent({
                    type: 'scenario_finished',
                    runId: crashId,
                    scenarioId: `${crashId}#sc:${i}`,
                    status: 'passed',
                    durationMs: 1,
                    endTime: 1700050003000 + i
                });
            }
            store.applyEvent({ type: 'run_finished', runId: crashId, status: 'passed', timestamp: 1700050004000 });

            const crashed = store.getRun(crashId)!;
            assert.strictEqual(crashed.status, 'errored');
            assert.ok(
                crashed.scenarios.every(sc => isTerminalScenarioStatus(sc.status)),
                'Every scenario must finalize to a terminal status on mid-burst crash'
            );
            assert.ok(
                crashed.scenarios.every(sc => sc.steps.every(st => isTerminalStepStatus(st.status))),
                'Every step must finalize to a terminal status on mid-burst crash'
            );
            assert.strictEqual(crashed.lateDiagnostics?.length, 50, 'lateDiagnostics must be strictly capped at 50');

            // Inspect crashed run, then evict it via 3 subsequent runs in another workspace
            store.selectRun(crashId);
            for (let r = 0; r < 3; r++) {
                const nextId = `ws-survivor-${r}`;
                store.applyEvent({
                    type: 'run_started',
                    runId: nextId,
                    name: `Survivor ${r}`,
                    framework: 'Behave',
                    mode: 'run',
                    workspaceId: 'file:///ws-survivor',
                    capabilities: BEHAVE_CAPABILITIES,
                    totalSelected: 1,
                    timestamp: 1700050010000 + r * 100
                });
                store.applyEvent({ type: 'run_finished', runId: nextId, status: 'passed', timestamp: 1700050010050 + r * 100 });
            }

            assert.strictEqual(store.getRun(crashId), undefined, 'Old crashed run must be evicted');
            assert.strictEqual(store.getSelectedRun()?.id, 'ws-survivor-2', 'Selection must recover to latest surviving run');

            // Remove surviving workspace and confirm zero retained runs or bytes
            const removed = store.removeWorkspaceFolder('file:///ws-survivor');
            assert.strictEqual(removed, 2);
            const storeCounts = store.getInternalResourceCounts();
            assert.strictEqual(storeCounts.runsById, 0);
            assert.strictEqual(storeCounts.approxRetainedBytes, 0);
            assert.strictEqual(storeCounts.approxRetainedRecords, 0);

            controller.dispose();
            const ctrlCounts = controller.getLifecycleResourceCounts();
            assert.strictEqual(ctrlCounts.disposed, true);
            assert.strictEqual(ctrlCounts.hasUpdateTimer, false);
            assert.strictEqual(ctrlCounts.panelDisposables, 0);
            assert.strictEqual(ctrlCounts.controllerDisposables, 0);
        } finally {
            controller.dispose();
            symCache.dispose();
            store.dispose();
        }
    });
});
