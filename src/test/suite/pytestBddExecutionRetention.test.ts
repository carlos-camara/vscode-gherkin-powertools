import * as assert from 'assert';
import * as cp from 'child_process';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
import * as vscode from 'vscode';
import { performance } from 'perf_hooks';
import { ExecutionResultStore } from '../../executionInspector/store';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { PYTEST_BDD_EXECUTION_CAPABILITIES } from '../../executionInspector/pytestOutcomes';
import {
    PYTEST_EVENTS_CHANNEL_ENV,
    PytestBddEventNormalizer,
    PytestBddRawEventEnvelope
} from '../../executionInspector/pytestBddReporter';
import {
    PytestDebugSessionHarness,
    cleanupChannelSegments,
    createBoundedNdjsonChannelReader,
    createPytestBddExecutionAdapter
} from '../../executionInspector/pytestBddAdapter';
import { PYTEST_CHANNEL_NONCE_ENV } from '../../pythonRuntime';
import {
    ExecutionInspectorController,
    InspectorHostMessage,
    InspectorSnapshot,
    buildInspectorSnapshot,
    getExecutionInspectorScript
} from '../../executionInspector/inspectorPanel';
import { GherkinExecutionSidebar } from '../../executionInspector/sidebarProvider';
import { computeExecutionCounts } from '../../executionInspector/models';
import { ConfigurationService } from '../../configuration';

import { ensureLocalPytestAvailable, probeLocalPytest } from './helpers/pytestProbe';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function makeTempDir(prefix: string, createdDirs: string[]): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    createdDirs.push(dir);
    return dir;
}

function writeFixtureFile(root: string, relPath: string, content: string): string {
    const full = path.join(root, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
    return full;
}

function makeEnvelope(
    seq: number,
    event: PytestBddRawEventEnvelope['event'],
    data: Record<string, unknown>,
    ts: number = 1_700_000_000_000 + seq
): PytestBddRawEventEnvelope {
    return {
        schemaVersion: 1,
        seq,
        ts,
        event,
        data
    };
}

function seedPytestBddOutlineRun(
    store: ExecutionResultStore,
    options: {
        runId: string;
        workspaceId?: string;
        rowCount: number;
        failEvery?: number;
        logChunkSize?: number;
        includeSourceSnapshots?: boolean;
        finish?: boolean;
        useBatch?: boolean;
    }
): { elapsedMs: number; changeCount: number } {
    const workspaceId = options.workspaceId ?? 'file:///ws/pytest-retention';
    const featureUri = `${workspaceId}/features/pricing_matrix.feature`;
    const failEvery = options.failEvery ?? 25;
    const logChunk = options.logChunkSize ? 'P'.repeat(options.logChunkSize) + '\n' : '';
    const startTs = 1_700_000_000_000;

    let changeCount = 0;
    const sub = store.onDidChange(() => {
        changeCount++;
    });

    const t0 = performance.now();
    try {
        store.applyEvent({
            type: 'run_started',
            runId: options.runId,
            name: `pytest-bdd Outline (${options.rowCount} rows)`,
            framework: 'pytest-bdd',
            mode: 'run',
            workspaceId,
            workspaceName: 'pytest-retention',
            capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
            selection: { kind: 'full' },
            sourceSnapshots: options.includeSourceSnapshots
                ? {
                      [featureUri]: {
                          uri: featureUri,
                          canonicalUri: featureUri,
                          contentHash: 'a'.repeat(64),
                          capturedAt: startTs
                      }
                  }
                : undefined,
            totalSelected: options.rowCount,
            timestamp: startTs
        });

        const half = Math.max(1, Math.floor(options.rowCount / 2));
        const batch: Parameters<ExecutionResultStore['applyEvent']>[0][] = [];
        const emit = (ev: Parameters<ExecutionResultStore['applyEvent']>[0]) => {
            if (options.useBatch !== false) {
                batch.push(ev);
            } else {
                store.applyEvent(ev);
            }
        };

        for (let i = 0; i < options.rowCount; i++) {
            const blockIdx = i < half ? 0 : 1;
            const rowInBlock = i < half ? i : i - half;
            const line = 10 + blockIdx * (half + 4) + rowInBlock;
            const scId = `${featureUri}#scenario:${line}`;
            const runtimeNodeId = `tests/test_pricing.py::test_pricing_matrix[tier_${i % 4}-region_${i % 3}-row_${i}]`;
            const isFail = failEvery > 0 && i % failEvery === 0;
            const isSkip = !isFail && i % 40 === 1;
            const status = isFail ? 'failed' : isSkip ? 'skipped' : 'passed';

            emit({
                type: 'scenario_enqueued',
                runId: options.runId,
                scenario: {
                    id: scId,
                    testItemId: scId,
                    featureId: `${featureUri}#feature`,
                    featureName: 'Pricing Matrix',
                    featureUri,
                    scenarioId: `${featureUri}#scenario:3`,
                    scenarioName: 'Calculate tiered checkout total',
                    exampleId: scId,
                    exampleGroup: blockIdx === 0 ? 'Examples: Domestic' : 'Examples: International',
                    exampleGroupIndex: blockIdx,
                    exampleGroupLine: blockIdx === 0 ? 8 : 12 + half,
                    exampleRowIndex: rowInBlock,
                    exampleLabel: `tier_${i % 4} | region_${i % 3} | ${10 + (i % 90)}`,
                    exampleRowValues: `tier=tier_${i % 4} | region=region_${i % 3} | amount=${10 + (i % 90)}`,
                    exampleColumns: ['tier', 'region', 'amount'],
                    exampleValues: [`tier_${i % 4}`, `region_${i % 3}`, String(10 + (i % 90))],
                    isOutlineExample: true,
                    runtimeNodeId,
                    customParameterId: `tier_${i % 4}-region_${i % 3}-row_${i}`,
                    bindingName: 'test_pricing_matrix',
                    tags: ['@pricing', blockIdx === 0 ? '@domestic' : '@intl'],
                    line
                }
            });
            emit({
                type: 'scenario_started',
                runId: options.runId,
                scenarioId: scId,
                runtimeNodeId,
                timestamp: startTs + i * 3
            });
            emit({
                type: 'step_finished',
                runId: options.runId,
                scenarioId: scId,
                stepId: `${scId}#step:0`,
                index: 0,
                keyword: 'Given',
                text: `a tier_${i % 4} cart in region_${i % 3}`,
                status,
                durationMs: 2 + (i % 6),
                timingSource: 'framework',
                endTime: startTs + i * 3 + 2,
                error: isFail
                    ? {
                          message: `AssertionError: mismatched total for row_${i}`,
                          exceptionType: 'AssertionError',
                          phase: 'call',
                          failureOrigin: 'step'
                      }
                    : undefined
            });
            if (logChunk) {
                emit({
                    type: 'output_appended',
                    runId: options.runId,
                    scenarioId: scId,
                    text: logChunk
                });
            }
            emit({
                type: 'scenario_finished',
                runId: options.runId,
                scenarioId: scId,
                status,
                durationMs: 2 + (i % 6),
                timingSource: 'framework',
                endTime: startTs + i * 3 + 2,
                error: isFail
                    ? {
                          message: `AssertionError: mismatched total for row_${i}`,
                          exceptionType: 'AssertionError',
                          phase: 'call',
                          failureOrigin: 'step'
                      }
                    : undefined
            });
        }

        if (batch.length > 0) {
            store.applyEventBatch(batch);
        }

        if (options.finish !== false) {
            store.applyEvent({
                type: 'run_finished',
                runId: options.runId,
                timestamp: startTs + options.rowCount * 3 + 20
            });
        }
    } finally {
        sub.dispose();
    }

    return { elapsedMs: performance.now() - t0, changeCount };
}

function mountOutlineWebviewSandbox(initialSnapshot: InspectorSnapshot): {
    getMainHtml(): string;
    postSnapshot(next: InspectorSnapshot, version: number): void;
} {
    const clientScript = getExecutionInspectorScript(initialSnapshot);
    const winListeners = new Map<string, Array<(e: unknown) => void>>();
    let toolbarHtml = '';
    let mainHtml = '';
    let outputHtml = '';
    let slotsReady = false;

    const makeSlot = (id: string) => ({
        id,
        scrollTop: 0,
        get innerHTML() {
            if (id === 'ei-toolbar-slot') { return toolbarHtml; }
            if (id === 'ei-main-content') { return mainHtml; }
            if (id === 'ei-output-slot') { return outputHtml; }
            return '';
        },
        set innerHTML(v: string) {
            if (id === 'ei-toolbar-slot') { toolbarHtml = v; }
            else if (id === 'ei-main-content') { mainHtml = v; }
            else if (id === 'ei-output-slot') { outputHtml = v; }
        },
        contains: () => false,
        querySelector: () => null,
        querySelectorAll: () => []
    });

    const toolbarSlot = makeSlot('ei-toolbar-slot');
    const mainSlot = makeSlot('ei-main-slot');
    const mainContent = makeSlot('ei-main-content');
    const outputSlot = makeSlot('ei-output-slot');

    const appEl = {
        id: 'app',
        classList: { add: () => {}, remove: () => {} },
        get innerHTML() { return ''; },
        set innerHTML(v: string) { slotsReady = v.includes('ei-toolbar-slot'); },
        querySelector: () => null,
        querySelectorAll: () => []
    };

    const documentMock = {
        activeElement: null,
        getElementById: (id: string) => {
            if (id === 'app') { return appEl; }
            if (!slotsReady) { return null; }
            if (id === 'ei-toolbar-slot') { return toolbarSlot; }
            if (id === 'ei-main-slot') { return mainSlot; }
            if (id === 'ei-main-content') { return mainContent; }
            if (id === 'ei-output-slot') { return outputSlot; }
            return null;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {}
    };

    const windowMock = {
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener: (type: string, fn: (e: unknown) => void) => {
            const list = winListeners.get(type) ?? [];
            list.push(fn);
            winListeners.set(type, list);
        }
    };

    vm.runInNewContext(clientScript, {
        acquireVsCodeApi: () => ({ postMessage: () => {} }),
        document: documentMock,
        window: windowMock,
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: () => 1,
        clearTimeout: () => {},
        Date,
        Math,
        Number,
        String,
        Boolean,
        Array,
        Object,
        Set,
        Map,
        JSON,
        RegExp,
        parseInt
    });

    return {
        getMainHtml: () => mainHtml,
        postSnapshot(next: InspectorSnapshot, version: number) {
            for (const fn of winListeners.get('message') ?? []) {
                fn({
                    data: {
                        protocolVersion: 1,
                        type: 'snapshot',
                        version,
                        payload: next
                    }
                });
            }
        }
    };
}

suite('pytest-bdd Execution Retention, Backpressure & Memory Recovery Test Suite', () => {
    const tempDirs: string[] = [];
    const disposables: vscode.Disposable[] = [];
    const localPytest = probeLocalPytest();

    teardown(() => {
        while (disposables.length > 0) {
            try {
                disposables.pop()!.dispose();
            } catch {
                // Ignore cleanup errors
            }
        }
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            try {
                fs.rmSync(dir, { recursive: true, force: true });
            } catch {
                // Ignore best-effort temp cleanup
            }
        }
    });

    test('Global retention budget accounts for indexes, sourceSnapshots, outline metadata, and live active-event overhead', () => {
        const store = new ExecutionResultStore({
            maxCompletedRuns: 5,
            maxTotalRetainedBytes: 512 * 1024,
            maxTotalRetainedRecords: 5000
        });
        disposables.push(store);

        seedPytestBddOutlineRun(store, {
            runId: 'pytest-acct-1',
            rowCount: 40,
            includeSourceSnapshots: true,
            finish: false,
            useBatch: true
        });

        // Report active adapter event-queue overhead while the run is in flight
        store.updateActiveEventOverhead('pytest-acct-1', 16_384);

        const activeBudget = store.getMemoryBudgetSnapshot();
        assert.strictEqual(activeBudget.activeRuns, 1);
        assert.ok((activeBudget.retainedIndexBytes ?? 0) > 0, 'Per-run lookup indexes must be accounted for');
        assert.ok((activeBudget.retainedSnapshotBytes ?? 0) > 0, 'sourceSnapshots must be accounted for');
        assert.strictEqual(
            activeBudget.retainedActiveEventBytes,
            16_384,
            'Active streaming event overhead must be reflected in global budget snapshot'
        );
        assert.ok(
            activeBudget.retainedBytes >=
                (activeBudget.retainedIndexBytes ?? 0) +
                    (activeBudget.retainedSnapshotBytes ?? 0) +
                    (activeBudget.retainedActiveEventBytes ?? 0),
            'Total retained bytes must include indexes, snapshots, and active event overhead'
        );

        const activeCounts = store.getInternalResourceCounts();
        assert.strictEqual(activeCounts.activeEventOverheadEntries, 1);
        assert.strictEqual(activeCounts.activeEventOverheadBytes, 16_384);

        // Finalizing the run must automatically release active event overhead to 0
        store.applyEvent({ type: 'run_finished', runId: 'pytest-acct-1', timestamp: 1_700_000_050_000 });
        const finishedBudget = store.getMemoryBudgetSnapshot();
        assert.strictEqual(finishedBudget.activeRuns, 0);
        assert.strictEqual(finishedBudget.completedRuns, 1);
        assert.strictEqual(finishedBudget.retainedActiveEventBytes, 0, 'Terminal run must retain zero active event overhead');
        assert.strictEqual(store.getInternalResourceCounts().activeEventOverheadEntries, 0);
    });

    test('PytestBddEventNormalizer compacts finalized trackers, applies bounded step backpressure, caps ordinary nodeids, and preserves all failures and terminal outcomes', () => {
        const normalizer = new PytestBddEventNormalizer({
            runId: 'pytest-bp-1',
            expectedCaseCount: 2,
            maxStepEventsPerScenario: 12,
            maxOrdinaryTrackedIds: 20
        });

        let seq = 1;
        normalizer.processEnvelope(
            makeEnvelope(seq++, 'session_start', { pytestVersion: '9.2.0', pytestBddVersion: '9.0.1' })
        );

        // Feed 150 ordinary pytest items (exceeding maxOrdinaryTrackedIds=20)
        for (let i = 0; i < 150; i++) {
            const evs = normalizer.processEnvelope(
                makeEnvelope(seq++, 'phase_report', {
                    nodeid: `tests/test_plain.py::test_unit_${i}`,
                    when: 'call',
                    outcome: 'passed',
                    isBdd: false,
                    isOrdinary: true,
                    durationSec: 0.001
                })
            );
            assert.strictEqual(evs.length, 0, 'Ordinary pytest items must never emit BDD scenario events');
        }

        // Scenario 1: 80 passing steps followed by 1 failing step + teardown error
        const nodeFail = 'tests/test_flow.py::test_heavy_failing_flow';
        normalizer.processEnvelope(
            makeEnvelope(seq++, 'bdd_scenario_start', {
                nodeid: nodeFail,
                featureName: 'Heavy Flow',
                scenarioName: 'Heavy Failing Scenario',
                scenarioLine: 3
            })
        );

        let emittedStepFinishedCount = 0;
        let sawFailedStepEvent = false;
        let sawTeardownHookEvent = false;
        let sawScenarioFinished = false;

        for (let s = 0; s < 80; s++) {
            normalizer.processEnvelope(
                makeEnvelope(seq++, 'bdd_step_start', {
                    nodeid: nodeFail,
                    stepIndex: s,
                    keyword: 'Given',
                    stepText: `passing step ${s}`
                })
            );
            const endEvs = normalizer.processEnvelope(
                makeEnvelope(seq++, 'bdd_step_end', {
                    nodeid: nodeFail,
                    stepIndex: s,
                    keyword: 'Given',
                    stepText: `passing step ${s}`,
                    status: 'passed',
                    durationSec: 0.001
                })
            );
            emittedStepFinishedCount += endEvs.filter(e => e.type === 'step_finished').length;
        }

        // Critical failing step AFTER backpressure threshold MUST still be preserved!
        const failStepEvs = normalizer.processEnvelope(
            makeEnvelope(seq++, 'bdd_step_end', {
                nodeid: nodeFail,
                stepIndex: 80,
                keyword: 'Then',
                stepText: 'final critical assertion fails',
                status: 'failed',
                durationSec: 0.005,
                error: { exceptionType: 'AssertionError', message: 'AssertionError: critical failure preserved' }
            })
        );
        if (failStepEvs.some(e => e.type === 'step_finished' && e.status === 'failed')) {
            sawFailedStepEvent = true;
        }

        normalizer.processEnvelope(
            makeEnvelope(seq++, 'phase_report', {
                nodeid: nodeFail,
                when: 'setup',
                outcome: 'passed',
                isBdd: true,
                durationSec: 0.002
            })
        );
        normalizer.processEnvelope(
            makeEnvelope(seq++, 'phase_report', {
                nodeid: nodeFail,
                when: 'call',
                outcome: 'failed',
                isBdd: true,
                durationSec: 0.09,
                error: { exceptionType: 'AssertionError', message: 'AssertionError: critical failure preserved' }
            })
        );
        const teardownEvs = normalizer.processEnvelope(
            makeEnvelope(seq++, 'phase_report', {
                nodeid: nodeFail,
                when: 'teardown',
                outcome: 'failed',
                isBdd: true,
                durationSec: 0.003,
                error: { exceptionType: 'RuntimeError', message: 'RuntimeError: cleanup failed' }
            })
        );
        if (teardownEvs.some(e => e.type === 'step_finished' && e.isHook && e.hookKind === 'teardown')) {
            sawTeardownHookEvent = true;
        }
        const terminalEv = teardownEvs.find(e => e.type === 'scenario_finished');
        if (terminalEv && terminalEv.type === 'scenario_finished') {
            sawScenarioFinished = true;
            assert.strictEqual(terminalEv.status, 'failed');
        }

        assert.ok(emittedStepFinishedCount <= 12, `Passing step events should be bounded by cap (got ${emittedStepFinishedCount})`);
        assert.strictEqual(sawFailedStepEvent, true, 'Failing step MUST never be dropped by backpressure');
        assert.strictEqual(sawTeardownHookEvent, true, 'Teardown hook error MUST never be dropped by backpressure');
        assert.strictEqual(sawScenarioFinished, true, 'Terminal scenario_finished MUST always be emitted');

        const midMetrics = normalizer.getRetentionMetrics();
        assert.strictEqual(midMetrics.activeTrackers, 0, 'Finalized tracker must be compacted out of active count');
        assert.strictEqual(midMetrics.finalizedTrackers, 1);
        assert.strictEqual(midMetrics.ordinaryTrackedIds, 20, 'Ordinary nodeid set must stay capped at maxOrdinaryTrackedIds');
        assert.strictEqual(midMetrics.ordinaryItemCount, 150, 'Exact ordinary item count must remain accurate despite cap');
        assert.ok(midMetrics.backpressureDroppedEvents > 100, 'Excess non-failing step events must be accounted as backpressure drops');

        normalizer.processEnvelope(makeEnvelope(seq++, 'session_finish', { exitStatus: 1 }));
        const finalized = normalizer.finalizeSession({ exitCode: 1 });
        assert.strictEqual(finalized.summary.sessionFinishedSeen, true);
        assert.strictEqual(finalized.summary.ordinaryItemCount, 150);
        assert.ok(finalized.summary.backpressureDroppedEvents > 100);
        assert.ok(
            finalized.summary.streamDiagnostics.some(d => d.code === 'backpressure_applied'),
            'Backpressure diagnostic must be recorded explicitly'
        );

        normalizer.dispose();
        const postDispose = normalizer.getRetentionMetrics();
        assert.strictEqual(postDispose.disposed, true);
        assert.strictEqual(postDispose.activeTrackers, 0);
        assert.strictEqual(postDispose.finalizedTrackers, 0);
        assert.strictEqual(postDispose.ordinaryTrackedIds, 0);
    });

    test('1,200-row pytest-bdd Scenario Outline: batched ingestion, sub-quadratic snapshot & DOM-bounded UI rendering', () => {
        const smallStore = new ExecutionResultStore({
            maxCompletedRuns: 2,
            maxTotalRetainedBytes: 32 * 1024 * 1024,
            maxTotalRetainedRecords: 40_000
        });
        const largeStore = new ExecutionResultStore({
            maxCompletedRuns: 2,
            maxTotalRetainedBytes: 32 * 1024 * 1024,
            maxTotalRetainedRecords: 40_000
        });
        disposables.push(smallStore, largeStore);

        // 300 rows baseline vs 1,200 rows (4x scale)
        seedPytestBddOutlineRun(smallStore, { runId: 'outline-300', rowCount: 300, useBatch: true });
        const largeIngest = seedPytestBddOutlineRun(largeStore, { runId: 'outline-1200', rowCount: 1200, useBatch: true });

        // Batched ingestion must coalesce 4,800+ events into a tiny handful of store notifications (<= 5)
        assert.ok(
            largeIngest.changeCount <= 5,
            `Batched 1,200-row ingestion emitted too many notifications (${largeIngest.changeCount})`
        );

        smallStore.selectTab('timeline');
        largeStore.selectTab('timeline');

        const tSmall0 = performance.now();
        const smallSnap = buildInspectorSnapshot(smallStore);
        const smallSnapJson = JSON.stringify(smallSnap);
        const smallSnapMs = performance.now() - tSmall0;

        const tLarge0 = performance.now();
        const largeSnap = buildInspectorSnapshot(largeStore);
        const largeSnapJson = JSON.stringify(largeSnap);
        const largeSnapMs = performance.now() - tLarge0;

        // O(R) serialization check: 4x rows MUST stay well below 8x JSON bytes (quadratic would be ~16x)
        const jsonRatio = Buffer.byteLength(largeSnapJson, 'utf8') / Math.max(1, Buffer.byteLength(smallSnapJson, 'utf8'));
        assert.ok(
            jsonRatio < 6.5,
            `1,200-row snapshot JSON ratio vs 300-row should stay linear (<6.5x), got ${jsonRatio.toFixed(2)}x`
        );
        assert.ok(
            largeSnapMs < 2000,
            `1,200-row snapshot build + serialize took ${largeSnapMs.toFixed(1)}ms (small=${smallSnapMs.toFixed(1)}ms)`
        );
        assert.strictEqual(largeSnap.selectedRun?.counts.total, 1200);
        assert.ok(largeSnap.selectedRun?.outlineResultsByKey, 'Deduplicated outlineResultsByKey must be populated');
        assert.strictEqual(
            Object.keys(largeSnap.selectedRun?.outlineKeyByScenarioId ?? {}).length,
            1200,
            'All 1,200 outline rows must map cleanly via compact pointer map'
        );

        // Render in webview sandbox and verify DOM pagination stays strictly bounded (<=50 rows rendered at once)
        const tRender0 = performance.now();
        const sandbox = mountOutlineWebviewSandbox(largeSnap);
        const renderMs = performance.now() - tRender0;
        const html = sandbox.getMainHtml();
        const renderedRows = (html.match(/data-outline-nav-row="1"/g) ?? []).length;

        assert.strictEqual(renderedRows, 50, `Expected bounded first page of 50 outline rows in DOM, got ${renderedRows}`);
        assert.ok(html.includes('1200 rows'), 'Outline card header should display exact total row count');
        assert.ok(renderMs < 1500, `Webview render of 1,200-row outline took ${renderMs.toFixed(1)}ms`);

        // Switching to a second run inside the same mounted webview sandbox updates cleanly
        sandbox.postSnapshot(smallSnap, 2);
        const switchedHtml = sandbox.getMainHtml();
        assert.ok(switchedHtml.includes('300 rows'), 'Mounted webview must switch cleanly between runs');
    });

    test('Concurrent Behave + pytest-bdd runs under tight global budget preserve both active runs and evict oldest completed runs first', () => {
        const store = new ExecutionResultStore({
            maxCompletedRuns: 5,
            maxRunOutputChars: 4000,
            maxScenarioOutputChars: 2000,
            maxTotalRetainedBytes: 24_000,
            maxTotalRetainedRecords: 500
        });
        disposables.push(store);

        // Seed an old completed pytest-bdd run that should be evicted under concurrent pressure
        seedPytestBddOutlineRun(store, {
            runId: 'completed-old-pytest',
            workspaceId: 'file:///ws/pytest-root',
            rowCount: 8,
            logChunkSize: 800,
            finish: true
        });
        assert.ok(store.getRun('completed-old-pytest'));

        // Start concurrent Behave run + pytest-bdd run simultaneously
        store.applyEvent({
            type: 'run_started',
            runId: 'active-behave',
            name: 'Concurrent Behave',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws/behave-root',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 1,
            timestamp: 2_000_000
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'active-behave',
            scenarioId: 'behave#sc:1',
            featureId: 'file:///ws/behave-root/a.feature',
            featureName: 'Behave Auth',
            featureUri: 'file:///ws/behave-root/a.feature',
            scenarioName: 'Behave login',
            isOutlineExample: false,
            line: 4,
            timestamp: 2_000_010
        });

        seedPytestBddOutlineRun(store, {
            runId: 'active-pytest',
            workspaceId: 'file:///ws/pytest-root',
            rowCount: 10,
            logChunkSize: 1200,
            finish: false
        });
        store.applyEvent({
            type: 'output_appended',
            runId: 'active-behave',
            scenarioId: 'behave#sc:1',
            text: 'B'.repeat(3500)
        });
        store.updateActiveEventOverhead('active-pytest', 4096);

        // Completed historical run is evicted first; BOTH concurrent active runs survive
        assert.strictEqual(store.getRun('completed-old-pytest'), undefined, 'Oldest completed run must be evicted first');
        assert.ok(store.getRun('active-behave'), 'Active Behave run must never be evicted');
        assert.ok(store.getRun('active-pytest'), 'Active pytest-bdd run must never be evicted');

        const midBudget = store.getMemoryBudgetSnapshot();
        assert.strictEqual(midBudget.activeRuns, 2);
        assert.ok(
            midBudget.retainedBytes <= midBudget.maxTotalRetainedBytes,
            `Concurrent active runs exceeded global budget (${midBudget.retainedBytes} > ${midBudget.maxTotalRetainedBytes})`
        );

        // Both runs finish independently with exact counts and 0 residual active overhead
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'active-behave',
            scenarioId: 'behave#sc:1',
            status: 'passed',
            durationMs: 20,
            endTime: 2_000_030
        });
        store.applyEvent({ type: 'run_finished', runId: 'active-behave', timestamp: 2_000_040 });
        store.applyEvent({ type: 'run_finished', runId: 'active-pytest', timestamp: 2_000_050 });

        assert.strictEqual(computeExecutionCounts(store.getRun('active-behave')!).passed, 1);
        assert.strictEqual(computeExecutionCounts(store.getRun('active-pytest')!).total, 10);
        assert.strictEqual(store.getMemoryBudgetSnapshot().retainedActiveEventBytes, 0);
    });

    test('Repeated runs, close/reopen Inspector cycles, hidden sidebar badge throttling, and workspace removal recover all retained state', async () => {
        const store = new ExecutionResultStore({
            maxCompletedRuns: 5,
            maxTotalRetainedBytes: 4 * 1024 * 1024,
            maxTotalRetainedRecords: 20_000
        });
        const sidebar = new GherkinExecutionSidebar(store, 25);

        let activePanelListeners = 0;
        let panelsCreated = 0;
        let panelsDisposed = 0;
        let lastPanel: { dispose: () => void } | undefined;
        const postedMessages: InspectorHostMessage[] = [];
        const origCreateWebviewPanel = vscode.window.createWebviewPanel;

        (vscode.window as unknown as Record<string, unknown>).createWebviewPanel = () => {
            panelsCreated++;
            const onDidDisposeEmitter = new vscode.EventEmitter<void>();
            const onDidViewStateEmitter = new vscode.EventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>();
            const onDidReceiveEmitter = new vscode.EventEmitter<unknown>();
            let panelDisposed = false;
            const wrap = <T>(emitter: vscode.EventEmitter<T>): vscode.Event<T> => {
                return (listener: (e: T) => unknown) => {
                    activePanelListeners++;
                    const sub = emitter.event(listener);
                    let removed = false;
                    return {
                        dispose: () => {
                            if (!removed) {
                                removed = true;
                                activePanelListeners--;
                                sub.dispose();
                            }
                        }
                    };
                };
            };
            const panel = {
                visible: true,
                active: true,
                viewColumn: vscode.ViewColumn.One,
                webview: {
                    html: '',
                    cspSource: 'vscode-webview://test',
                    postMessage: async (msg: unknown) => {
                        postedMessages.push(msg as InspectorHostMessage);
                        return !panelDisposed;
                    },
                    onDidReceiveMessage: wrap(onDidReceiveEmitter)
                },
                onDidDispose: wrap(onDidDisposeEmitter),
                onDidChangeViewState: wrap(onDidViewStateEmitter),
                reveal: () => {},
                dispose: () => {
                    if (panelDisposed) { return; }
                    panelDisposed = true;
                    panelsDisposed++;
                    onDidDisposeEmitter.fire();
                    onDidDisposeEmitter.dispose();
                    onDidViewStateEmitter.dispose();
                    onDidReceiveEmitter.dispose();
                }
            };
            lastPanel = panel;
            return panel;
        };

        const controller = new ExecutionInspectorController(
            store,
            { getStepDefinitions: async () => [] } as unknown as any,
            {
                rerunTarget: async () => ({ executed: true }),
                debugTarget: async () => ({ executed: true })
            },
            25,
            sidebar
        );

        try {
            const wsA = 'file:///ws/pytest-cycle-a';
            const wsB = 'file:///ws/pytest-cycle-b';

            // 12 repeated pytest-bdd outline runs + panel close/reopen cycles
            for (let cycle = 0; cycle < 12; cycle++) {
                const ws = cycle < 9 ? wsA : wsB;
                seedPytestBddOutlineRun(store, {
                    runId: `pytest-cycle-${cycle}`,
                    workspaceId: ws,
                    rowCount: 100,
                    logChunkSize: 512,
                    includeSourceSnapshots: true,
                    finish: true
                });
                controller.open({ tab: cycle % 2 === 0 ? 'timeline' : 'overview' });
                assert.strictEqual(controller.isOpen(), true);
                lastPanel!.dispose();
                lastPanel = undefined;
                assert.strictEqual(controller.isOpen(), false);
                assert.strictEqual(controller.getLifecycleResourceCounts().cachedSourceProbes, 0);
            }

            // Reopen after repeated cycles and verify live consistency
            controller.open({ tab: 'timeline' });
            assert.strictEqual(controller.isOpen(), true);
            lastPanel!.dispose();
            lastPanel = undefined;

            const postCyclesStore = store.getInternalResourceCounts();
            const postCyclesBudget = store.getMemoryBudgetSnapshot();
            assert.strictEqual(postCyclesStore.runsById, 5, 'Completed run history must stay capped at maxCompletedRuns=5');
            assert.strictEqual(postCyclesStore.scenarioIndexByRun, 5);
            assert.strictEqual(postCyclesStore.scenarioByTestItemId, 5);
            assert.strictEqual(postCyclesStore.activeEventOverheadEntries, 0);
            assert.strictEqual(postCyclesBudget.evictedCompletedRuns, 7);
            assert.strictEqual(panelsCreated, panelsDisposed);
            assert.strictEqual(activePanelListeners, 0, 'Close/reopen cycles must leak zero webview listeners');

            // Remove both workspace folders and confirm 100% map and byte counter recovery
            const removedA = store.removeWorkspaceFolder(wsA);
            const removedB = store.removeWorkspaceFolder(wsB);
            assert.strictEqual(removedA + removedB, 5);

            const afterRemoval = store.getInternalResourceCounts();
            assert.strictEqual(afterRemoval.runsById, 0);
            assert.strictEqual(afterRemoval.runOrder, 0);
            assert.strictEqual(afterRemoval.scenarioIndexByRun, 0);
            assert.strictEqual(afterRemoval.scenarioByTestItemId, 0);
            assert.strictEqual(afterRemoval.lastSelectionByRun, 0);
            assert.strictEqual(afterRemoval.approxRetainedBytes, 0);
            assert.strictEqual(afterRemoval.approxRetainedRecords, 0);
        } finally {
            (vscode.window as unknown as Record<string, unknown>).createWebviewPanel = origCreateWebviewPanel;
            controller.dispose();
            sidebar.dispose();
            store.dispose();
        }

        assert.strictEqual(sidebar.getLifecycleResourceCounts().disposed, true);
        assert.strictEqual(sidebar.getLifecycleResourceCounts().hasBadgeTimer, false);
        assert.strictEqual(controller.getLifecycleResourceCounts().disposed, true);
        assert.strictEqual(controller.getLifecycleResourceCounts().cachedSourceProbes, 0);
    });

    test('Real pytest execution fixture: repeated parametrized outline runs with large stdout stay bounded and clean up resources', async function () {
        this.timeout(30000);
        if (!ensureLocalPytestAvailable(localPytest, { context: 'pytestBddExecutionRetention' })) {
            return;
        }

        const root = makeTempDir('gherkin-pytest-retention-real-', tempDirs);
        const featPath = writeFixtureFile(
            root,
            'features/bulk.feature',
            [
                'Feature: Bulk Outline Retention',
                '  Scenario Outline: Process bulk item',
                '    Given item <idx>',
                '    Examples:',
                '      | idx |',
                '      | 0 |',
                ''
            ].join('\n')
        );
        writeFixtureFile(
            root,
            'tests/test_bulk_outline.py',
            [
                'from types import SimpleNamespace',
                'import pytest',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", name="Bulk Outline Retention")`,
                '@pytest.mark.parametrize("idx", list(range(40)), ids=[f"row_{i}" for i in range(40)])',
                'def test_bulk_row(idx):',
                '    print(("VERBOSE_ROW_OUTPUT_" + str(idx) + " ") * 40)',
                '    if idx == 13 or idx == 27:',
                '        assert False, f"expected even check for row_{idx}"',
                '    assert idx >= 0',
                'test_bulk_row.__scenario__ = SimpleNamespace(feature=FEATURE, name="Process bulk item", line_number=2)',
                ''
            ].join('\n')
        );

        const nodeIds = Array.from(
            { length: 40 },
            (_, i) => `tests/test_bulk_outline.py::test_bulk_row[row_${i}]`
        );

        const adapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: localPytest.pythonExe,
            isWorkspaceTrustedOverride: true
        });
        const configService = {
            getEffectivePytestConfig: () => undefined
        } as unknown as ConfigurationService;

        const store = new ExecutionResultStore({
            maxCompletedRuns: 2,
            maxRunOutputChars: 8 * 1024,
            maxScenarioOutputChars: 2 * 1024,
            maxTotalRetainedBytes: 256 * 1024,
            maxTotalRetainedRecords: 2000
        });
        disposables.push(store);

        const featureUriStr = vscode.Uri.file(featPath).toString();
        const workspaceUri = vscode.Uri.file(root);
        let observedPeakActiveOverhead = 0;

        // Execute 3 repeated real pytest runs against maxCompletedRuns=2 to verify eviction + cleanup
        for (let iteration = 0; iteration < 3; iteration++) {
            const runId = `real-pytest-retention-${iteration}`;
            let batchCalls = 0;
            const cts = new vscode.CancellationTokenSource();
            disposables.push(cts);

            store.applyEvent({
                type: 'run_started',
                runId,
                name: `Real pytest outline #${iteration + 1}`,
                framework: 'pytest-bdd',
                mode: 'run',
                workspaceId: workspaceUri.toString(),
                capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
                totalSelected: nodeIds.length,
                timestamp: Date.now()
            });

            const result = await adapter.runTarget({
                runId,
                targetUri: vscode.Uri.file(featPath),
                projectRootUri: workspaceUri,
                targetNodeIds: nodeIds,
                additionalArgs: ['-s'],
                configService,
                token: cts.token,
                resolveScenario: () => undefined,
                resolveNodeId: nid => {
                    const m = /\[row_(\d+)\]$/.exec(nid);
                    const idx = m ? Number(m[1]) : 0;
                    const id = `${featureUriStr}#scenario:${10 + idx}`;
                    return {
                        id,
                        testItemId: id,
                        featureId: `${featureUriStr}#feature`,
                        featureName: 'Bulk Outline Retention',
                        featureUri: featureUriStr,
                        scenarioId: `${featureUriStr}#scenario:2`,
                        scenarioName: 'Process bulk item',
                        exampleId: id,
                        exampleGroup: 'Examples',
                        exampleGroupIndex: 0,
                        exampleGroupLine: 4,
                        exampleRowIndex: idx,
                        exampleLabel: String(idx),
                        exampleRowValues: `idx=${idx}`,
                        exampleColumns: ['idx'],
                        exampleValues: [String(idx)],
                        isOutlineExample: true,
                        runtimeNodeId: nid,
                        customParameterId: `row_${idx}`,
                        bindingName: 'test_bulk_row',
                        line: 10 + idx
                    };
                },
                onActiveOverheadBytes: bytes => {
                    if (bytes > observedPeakActiveOverhead) {
                        observedPeakActiveOverhead = bytes;
                    }
                    store.updateActiveEventOverhead(runId, bytes);
                },
                onOutput: text => {
                    store.applyEvent({ type: 'output_appended', runId, text });
                },
                onEventBatch: events => {
                    batchCalls++;
                    store.applyEventBatch(events);
                },
                onEvent: ev => {
                    store.applyEvent(ev);
                }
            });

            store.applyEvent({ type: 'run_finished', runId, timestamp: Date.now() });

            assert.strictEqual(result.exitCode, 1, 'Expected pytest exit code 1 because rows 13 and 27 fail');
            assert.ok(batchCalls >= 1, 'Adapter must forward structured events via batched hook');

            const completedRun = store.getRun(runId)!;
            assert.ok(completedRun, 'Latest completed run must be retained');
            const counts = computeExecutionCounts(completedRun);
            assert.strictEqual(counts.total, 40);
            assert.strictEqual(counts.passed, 38);
            assert.strictEqual(counts.failed, 2);
            assert.strictEqual(completedRun.outputTruncated, true, 'Verbose stdout across 40 rows must be bounded visibly');
            assert.ok(completedRun.output.length <= 8 * 1024, 'Run output must strictly obey maxRunOutputChars');
        }

        // After 3 runs with maxCompletedRuns=2: run 0 must be evicted, runs 1 and 2 retained, active overhead 0
        assert.strictEqual(store.getRun('real-pytest-retention-0'), undefined, 'Oldest completed real run must be evicted');
        assert.ok(store.getRun('real-pytest-retention-1'));
        assert.ok(store.getRun('real-pytest-retention-2'));
        assert.ok(observedPeakActiveOverhead > 0, 'Active overhead telemetry must be reported while streaming');

        const finalBudget = store.getMemoryBudgetSnapshot();
        assert.strictEqual(finalBudget.completedRuns, 2);
        assert.strictEqual(finalBudget.activeRuns, 0);
        assert.strictEqual(finalBudget.retainedActiveEventBytes, 0);
        assert.ok(finalBudget.evictedCompletedRuns >= 1);
        assert.ok(finalBudget.retainedBytes <= finalBudget.maxTotalRetainedBytes);
    });

    test('Large >16 MiB NDJSON channel preserves all 9,000 terminal case outcomes and session_finish (passing and last-case-failing)', async function () {
        this.timeout(30000);

        const generateLargeNdjson = (
            filePath: string,
            rowCount: number,
            failLastCase: boolean
        ): { byteSize: number; lastNodeId: string } => {
            const fd = fs.openSync(filePath, 'w');
            let seq = 1;
            let byteSize = 0;
            const tsBase = 1_700_000_000_000;
            const writeLine = (obj: PytestBddRawEventEnvelope) => {
                const line = JSON.stringify(obj) + '\n';
                byteSize += Buffer.byteLength(line, 'utf8');
                fs.writeSync(fd, line, null, 'utf8');
            };
            let lastNodeId = '';
            try {
                writeLine(makeEnvelope(seq++, 'session_start', {
                    pytestVersion: '9.2.0',
                    pytestBddVersion: '9.0.1'
                }, tsBase));

                for (let i = 0; i < rowCount; i++) {
                    const item = `parcela-${String(i).padStart(5, '0')}-muestra`;
                    const nodeid = `tests/test_scale.py::test_scale[${item}]`;
                    lastNodeId = nodeid;
                    const isLastFail = failLastCase && i === rowCount - 1;

                    writeLine(makeEnvelope(seq++, 'bdd_scenario_start', {
                        nodeid,
                        featurePath: '/workspace/features/scale.feature',
                        featureName: 'Scale Channel',
                        scenarioName: 'Process parcel',
                        scenarioLine: 2,
                        tags: ['scale', 'batch']
                    }, tsBase + seq));
                    writeLine(makeEnvelope(seq++, 'bdd_step_start', {
                        nodeid,
                        stepIndex: 0,
                        keyword: 'Given',
                        stepText: `item ${item}`,
                        stepLine: 3,
                        isBackground: false,
                        implFile: '/workspace/tests/test_scale.py',
                        implLine: 10,
                        implName: 'step_item'
                    }, tsBase + seq));
                    if (isLastFail) {
                        writeLine(makeEnvelope(seq++, 'bdd_step_end', {
                            nodeid,
                            stepIndex: 0,
                            keyword: 'Given',
                            stepText: `item ${item}`,
                            stepLine: 3,
                            status: 'failed',
                            durationSec: 0.002,
                            timingSource: 'framework',
                            implFile: '/workspace/tests/test_scale.py',
                            implLine: 10,
                            implName: 'step_item',
                            error: {
                                exceptionType: 'AssertionError',
                                message: `AssertionError: final parcel ${item} rejected`,
                                traceback: `AssertionError: final parcel ${item} rejected`
                            }
                        }, tsBase + seq));
                    } else {
                        writeLine(makeEnvelope(seq++, 'bdd_step_end', {
                            nodeid,
                            stepIndex: 0,
                            keyword: 'Given',
                            stepText: `item ${item}`,
                            stepLine: 3,
                            status: 'passed',
                            durationSec: 0.001,
                            timingSource: 'framework',
                            implFile: '/workspace/tests/test_scale.py',
                            implLine: 10,
                            implName: 'step_item'
                        }, tsBase + seq));
                    }
                    writeLine(makeEnvelope(seq++, 'bdd_scenario_end', {
                        nodeid,
                        scenarioName: 'Process parcel',
                        durationSec: 0.002,
                        timingSource: 'framework'
                    }, tsBase + seq));
                    writeLine(makeEnvelope(seq++, 'phase_report', {
                        nodeid,
                        when: 'setup',
                        outcome: 'passed',
                        durationSec: 0.0005,
                        isBdd: true,
                        isOrdinary: false
                    }, tsBase + seq));
                    writeLine(makeEnvelope(seq++, 'phase_report', {
                        nodeid,
                        when: 'call',
                        outcome: isLastFail ? 'failed' : 'passed',
                        durationSec: 0.002,
                        isBdd: true,
                        isOrdinary: false,
                        ...(isLastFail
                            ? {
                                  error: {
                                      exceptionType: 'AssertionError',
                                      message: `AssertionError: final parcel ${item} rejected`
                                  }
                              }
                            : {})
                    }, tsBase + seq));
                    writeLine(makeEnvelope(seq++, 'phase_report', {
                        nodeid,
                        when: 'teardown',
                        outcome: 'passed',
                        durationSec: 0.0005,
                        isBdd: true,
                        isOrdinary: false
                    }, tsBase + seq));
                }

                writeLine(makeEnvelope(seq++, 'session_finish', {
                    exitStatus: failLastCase ? 1 : 0,
                    bddItemCount: rowCount,
                    ordinaryItemCount: 0,
                    collectionErrorCount: 0,
                    emittedEventCount: seq
                }, tsBase + seq));
            } finally {
                fs.closeSync(fd);
            }
            return { byteSize, lastNodeId };
        };

        const tmpDir = makeTempDir('gpt-large-channel-', tempDirs);
        for (const variant of [
            { label: 'all-passing', failLastCase: false, expectedExit: 0, expectedStatus: 'passed' as const },
            { label: 'last-case-failed', failLastCase: true, expectedExit: 1, expectedStatus: 'failed' as const }
        ]) {
            const ndjsonPath = path.join(tmpDir, `events-${variant.label}.ndjson`);
            const { byteSize, lastNodeId } = generateLargeNdjson(ndjsonPath, 9000, variant.failLastCase);
            assert.ok(
                byteSize > 16 * 1024 * 1024,
                `Expected >16 MiB NDJSON fixture for ${variant.label}, got ${byteSize} bytes`
            );

            // Replay 1: intact full-stream feed
            const intactNormalizer = new PytestBddEventNormalizer({
                runId: `intact-${variant.label}`,
                expectedCaseCount: 9000
            });
            const rawContent = fs.readFileSync(ndjsonPath, 'utf8');
            intactNormalizer.feedChunk(rawContent);
            const intactFinal = intactNormalizer.finalizeSession({ exitCode: variant.expectedExit });

            // Replay 2: batched incremental channel reader (multiple poll ticks + final drain)
            const batchedNormalizer = new PytestBddEventNormalizer({
                runId: `batched-${variant.label}`,
                expectedCaseCount: 9000
            });
            const batchedDiagnostics: Array<{ kind: string; message: string }> = [];
            let lastFailedStepErrorSeen = false;
            const reader = createBoundedNdjsonChannelReader({
                filePath: ndjsonPath,
                normalizer: batchedNormalizer,
                forwardEvents: events => {
                    for (const ev of events) {
                        if (
                            ev.type === 'step_finished' &&
                            ev.scenarioId === lastNodeId &&
                            ev.status === 'failed' &&
                            ev.error?.message.includes('final parcel')
                        ) {
                            lastFailedStepErrorSeen = true;
                        }
                    }
                },
                overflowLabel: `pytest-bdd large channel (${variant.label})`,
                onDiagnostic: diag => {
                    batchedDiagnostics.push({ kind: diag.kind, message: diag.message });
                }
            });

            // Simulate incremental polling ticks before final drain
            for (let tick = 0; tick < 10; tick++) {
                await reader.drain(false);
            }
            await reader.drain(true);

            const batchedMetrics = batchedNormalizer.getRetentionMetrics();
            const batchedFinal = batchedNormalizer.finalizeSession({ exitCode: variant.expectedExit });

            const intactIds = Object.keys(intactFinal.summary.caseOutcomesByNodeId).sort();
            const batchedIds = Object.keys(batchedFinal.summary.caseOutcomesByNodeId).sort();

            assert.strictEqual(intactIds.length, 9000, `${variant.label}: intact replay must see 9,000 cases`);
            assert.strictEqual(batchedFinal.summary.bddCaseCount, 9000, `${variant.label}: batched reader must preserve all 9,000 cases past 16 MiB`);
            assert.deepStrictEqual(batchedIds, intactIds, `${variant.label}: batched case IDs must exactly match intact replay`);
            assert.strictEqual(batchedFinal.summary.sessionFinishedSeen, true, `${variant.label}: session_finish must be preserved`);
            assert.strictEqual(batchedFinal.summary.runOutcome.runStatus, variant.expectedStatus);
            assert.strictEqual(batchedFinal.summary.runOutcome.runStatus, intactFinal.summary.runOutcome.runStatus);
            assert.strictEqual(batchedFinal.summary.runOutcome.missingEvents, false);
            assert.strictEqual(batchedFinal.summary.malformedEventCount, 0);
            assert.ok(
                !batchedDiagnostics.some(d => d.kind === 'truncated_stream'),
                `${variant.label}: valid >16 MiB stream must not emit truncated_stream`
            );
            assert.ok(
                batchedFinal.summary.backpressureDroppedEvents > 0 &&
                    batchedFinal.summary.streamDiagnostics.some(d => d.code === 'backpressure_applied'),
                `${variant.label}: detail shedding past 16 MiB must be explicitly recorded`
            );
            assert.strictEqual(batchedMetrics.activeTrackers, 0, 'All finalized trackers must be compacted');
            assert.ok(
                batchedMetrics.estimatedActiveBytes < 12 * 1024 * 1024,
                `Expected bounded normalizer memory (<12 MiB), got ${batchedMetrics.estimatedActiveBytes} bytes`
            );

            if (variant.failLastCase) {
                assert.strictEqual(
                    batchedFinal.summary.caseOutcomesByNodeId[lastNodeId]?.status,
                    'failed',
                    'Last case (#9,000) failure must be preserved'
                );
                assert.strictEqual(
                    lastFailedStepErrorSeen,
                    true,
                    'Failing step details on last case (#9,000) must survive detail shedding'
                );
            }

            intactNormalizer.dispose();
            batchedNormalizer.dispose();
        }
    });

    test('Detail budget boundaries: below, exact at, and above threshold behave deterministically without dropping terminal outcomes', async () => {
        const tmpDir = makeTempDir('gpt-channel-bounds-', tempDirs);

        const buildStreamLines = (rowCount: number, padLength: number): string => {
            let seq = 1;
            const tsBase = 1_700_000_100_000;
            const lines: string[] = [];
            lines.push(JSON.stringify(makeEnvelope(seq++, 'session_start', {
                pytestVersion: '9.2.0',
                pytestBddVersion: '9.0.1'
            }, tsBase)));
            for (let i = 0; i < rowCount; i++) {
                const nodeid = `tests/test_bounds.py::test_row[${i}]`;
                const suffix = i === 0 && padLength > 0 ? 'x'.repeat(padLength) : '';
                lines.push(JSON.stringify(makeEnvelope(seq++, 'bdd_scenario_start', {
                    nodeid,
                    featurePath: '/ws/features/bounds.feature',
                    featureName: 'Bounds',
                    scenarioName: `Row ${i}`,
                    scenarioLine: 2,
                    tags: []
                }, tsBase + seq)));
                lines.push(JSON.stringify(makeEnvelope(seq++, 'bdd_step_start', {
                    nodeid,
                    stepIndex: 0,
                    keyword: 'Given',
                    stepText: `step ${i} ${suffix}`.trim(),
                    stepLine: 3,
                    isBackground: false
                }, tsBase + seq)));
                lines.push(JSON.stringify(makeEnvelope(seq++, 'bdd_step_end', {
                    nodeid,
                    stepIndex: 0,
                    keyword: 'Given',
                    stepText: `step ${i}`,
                    stepLine: 3,
                    status: 'passed',
                    durationSec: 0.001
                }, tsBase + seq)));
                lines.push(JSON.stringify(makeEnvelope(seq++, 'phase_report', {
                    nodeid,
                    when: 'setup',
                    outcome: 'passed',
                    durationSec: 0.001,
                    isBdd: true,
                    isOrdinary: false
                }, tsBase + seq)));
                lines.push(JSON.stringify(makeEnvelope(seq++, 'phase_report', {
                    nodeid,
                    when: 'call',
                    outcome: 'passed',
                    durationSec: 0.001,
                    isBdd: true,
                    isOrdinary: false
                }, tsBase + seq)));
                lines.push(JSON.stringify(makeEnvelope(seq++, 'phase_report', {
                    nodeid,
                    when: 'teardown',
                    outcome: 'passed',
                    durationSec: 0.001,
                    isBdd: true,
                    isOrdinary: false
                }, tsBase + seq)));
            }
            lines.push(JSON.stringify(makeEnvelope(seq++, 'session_finish', {
                exitStatus: 0,
                bddItemCount: rowCount,
                ordinaryItemCount: 0,
                collectionErrorCount: 0,
                emittedEventCount: seq
            }, tsBase + seq)));
            return lines.join('\n') + '\n';
        };

        const basePayload = buildStreamLines(8, 0);
        const exactBudget = Buffer.byteLength(basePayload, 'utf8');

        const belowPayload = buildStreamLines(7, 0);
        assert.ok(Buffer.byteLength(belowPayload, 'utf8') < exactBudget, 'Below fixture must be strictly under budget');

        const abovePayload = buildStreamLines(12, 0);
        assert.ok(Buffer.byteLength(abovePayload, 'utf8') > exactBudget, 'Above fixture must be strictly over budget');

        for (const tc of [
            { name: 'below', payload: belowPayload, expectedCases: 7, expectShedding: false },
            { name: 'exact', payload: basePayload, expectedCases: 8, expectShedding: false },
            { name: 'above', payload: abovePayload, expectedCases: 12, expectShedding: true }
        ]) {
            const p = path.join(tmpDir, `bounds-${tc.name}.ndjson`);
            fs.writeFileSync(p, tc.payload, 'utf8');
            const normalizer = new PytestBddEventNormalizer({
                runId: `bounds-${tc.name}`,
                expectedCaseCount: tc.expectedCases
            });
            let stepEventsSeen = 0;
            const reader = createBoundedNdjsonChannelReader({
                filePath: p,
                normalizer,
                forwardEvents: evs => {
                    stepEventsSeen += evs.filter(e => e.type === 'step_started' || e.type === 'step_finished').length;
                },
                overflowLabel: `bounds-${tc.name}`,
                detailBudgetBytes: exactBudget,
                maxReadChunkBytes: 2048,
                maxPollBytesPerTick: 2048
            });
            await reader.drain(false);
            await reader.drain(true);
            const stats = reader.getStats();
            const final = normalizer.finalizeSession({ exitCode: 0 });

            assert.strictEqual(final.summary.bddCaseCount, tc.expectedCases, `${tc.name}: all cases must complete`);
            assert.strictEqual(final.summary.sessionFinishedSeen, true, `${tc.name}: session_finish must be preserved`);
            assert.strictEqual(final.summary.runOutcome.runStatus, 'passed', `${tc.name}: run must pass`);
            assert.strictEqual(final.summary.runOutcome.missingEvents, false, `${tc.name}: no missing events`);
            assert.strictEqual(stats.detailCompactionTriggered, tc.expectShedding, `${tc.name}: compaction trigger mismatch`);
            assert.strictEqual(final.summary.detailSheddingActive, tc.expectShedding, `${tc.name}: normalizer shedding state mismatch`);
            if (!tc.expectShedding) {
                assert.strictEqual(final.summary.backpressureDroppedEvents, 0, `${tc.name}: zero step drops at or below budget`);
                assert.strictEqual(stepEventsSeen, tc.expectedCases * 2, `${tc.name}: all step events preserved`);
            } else {
                assert.ok(final.summary.backpressureDroppedEvents > 0, 'above: passing step events past budget must be shed');
                assert.ok(stepEventsSeen < tc.expectedCases * 2, 'above: fewer passing step events emitted after budget');
            }
            normalizer.dispose();
        }
    });

    test('Incomplete channel, truncated trailing line, missing rotated segment, and runaway cap never fabricate passed from exitCode 0', async () => {
        const tmpDir = makeTempDir('gpt-channel-incomplete-', tempDirs);
        const tsBase = 1_700_000_200_000;

        // 1. Cleanly cut right after case 1 teardown (missing session_finish) with exitCode 0
        const missingFinishPath = path.join(tmpDir, 'missing-finish.ndjson');
        fs.writeFileSync(
            missingFinishPath,
            [
                makeEnvelope(1, 'session_start', { pytestVersion: '9.2.0', pytestBddVersion: '9.0.1' }, tsBase),
                makeEnvelope(2, 'phase_report', { nodeid: 'tests/test_a.py::test_1', when: 'setup', outcome: 'passed', durationSec: 0.001, isBdd: true }, tsBase + 1),
                makeEnvelope(3, 'phase_report', { nodeid: 'tests/test_a.py::test_1', when: 'call', outcome: 'passed', durationSec: 0.002, isBdd: true }, tsBase + 2),
                makeEnvelope(4, 'phase_report', { nodeid: 'tests/test_a.py::test_1', when: 'teardown', outcome: 'passed', durationSec: 0.001, isBdd: true }, tsBase + 3)
            ]
                .map(e => JSON.stringify(e))
                .join('\n') + '\n',
            'utf8'
        );
        {
            const normalizer = new PytestBddEventNormalizer({ runId: 'incomplete-no-finish', expectedCaseCount: 0 });
            const reader = createBoundedNdjsonChannelReader({
                filePath: missingFinishPath,
                normalizer,
                forwardEvents: () => {},
                overflowLabel: 'incomplete-no-finish'
            });
            await reader.drain(true);
            const final = normalizer.finalizeSession({ exitCode: 0 });
            assert.strictEqual(final.summary.sessionFinishedSeen, false);
            assert.strictEqual(final.summary.runOutcome.missingEvents, true, 'Missing session_finish with exit 0 must flag missingEvents');
            assert.strictEqual(final.summary.runOutcome.runStatus, 'errored', 'Missing session_finish with exit 0 must NEVER be passed');
            normalizer.dispose();
        }

        // 2. Partial mid-JSON trailing line at EOF with exitCode 0
        const partialLinePath = path.join(tmpDir, 'partial-line.ndjson');
        fs.writeFileSync(
            partialLinePath,
            JSON.stringify(makeEnvelope(1, 'session_start', {}, tsBase)) + '\n' +
            JSON.stringify(makeEnvelope(2, 'phase_report', { nodeid: 'tests/test_a.py::test_1', when: 'call', outcome: 'passed', durationSec: 0.001, isBdd: true }, tsBase + 1)) + '\n' +
            '{"schemaVersion":1,"seq":3,"ts":1700000200002,"event":"phase_report","data":{"nodeid":"tests/test_a.py::test_1","when":"teard',
            'utf8'
        );
        {
            const normalizer = new PytestBddEventNormalizer({ runId: 'incomplete-partial-line', expectedCaseCount: 1 });
            const reader = createBoundedNdjsonChannelReader({
                filePath: partialLinePath,
                normalizer,
                forwardEvents: () => {},
                overflowLabel: 'incomplete-partial-line'
            });
            await reader.drain(true);
            const final = normalizer.finalizeSession({ exitCode: 0 });
            assert.strictEqual(final.summary.sessionFinishedSeen, false);
            assert.ok(final.summary.streamDiagnostics.some(d => d.code === 'truncated_trailing_line'));
            assert.strictEqual(final.summary.runOutcome.missingEvents, true);
            assert.strictEqual(final.summary.runOutcome.runStatus, 'errored');
            normalizer.dispose();
        }

        // 3. Announced rotated segment (.seg1) missing at final drain with exitCode 0
        const missingSegPath = path.join(tmpDir, 'missing-seg.ndjson');
        fs.writeFileSync(
            missingSegPath,
            [
                makeEnvelope(1, 'session_start', {}, tsBase),
                makeEnvelope(2, 'phase_report', { nodeid: 'tests/test_a.py::test_1', when: 'setup', outcome: 'passed', durationSec: 0.001, isBdd: true }, tsBase + 1),
                makeEnvelope(3, 'phase_report', { nodeid: 'tests/test_a.py::test_1', when: 'call', outcome: 'passed', durationSec: 0.001, isBdd: true }, tsBase + 2),
                makeEnvelope(4, 'phase_report', { nodeid: 'tests/test_a.py::test_1', when: 'teardown', outcome: 'passed', durationSec: 0.001, isBdd: true }, tsBase + 3),
                makeEnvelope(5, 'channel_rotate', { segment: 0, nextSegment: 1, segmentBytes: 512 }, tsBase + 4)
            ]
                .map(e => JSON.stringify(e))
                .join('\n') + '\n',
            'utf8'
        );
        {
            const normalizer = new PytestBddEventNormalizer({ runId: 'missing-seg', expectedCaseCount: 2 });
            const diags: Array<{ kind: string; message: string }> = [];
            const reader = createBoundedNdjsonChannelReader({
                filePath: missingSegPath,
                normalizer,
                forwardEvents: () => {},
                overflowLabel: 'missing-seg',
                onDiagnostic: d => diags.push({ kind: d.kind, message: d.message })
            });
            await reader.drain(true);
            const final = normalizer.finalizeSession({ exitCode: 0 });
            assert.strictEqual(reader.getStats().channelHardTruncated, true);
            assert.ok(diags.some(d => d.kind === 'truncated_stream'));
            assert.strictEqual(final.summary.runOutcome.missingEvents, true);
            assert.strictEqual(final.summary.runOutcome.runStatus, 'errored');
            normalizer.dispose();
        }

        // 4. Hard runaway cap exceeded (simulated via small maxTotalChannelBytes) with exitCode 0
        const runawayPath = path.join(tmpDir, 'runaway.ndjson');
        const runawayLines: string[] = [
            JSON.stringify(makeEnvelope(1, 'session_start', {}, tsBase))
        ];
        for (let i = 0; i < 30; i++) {
            const nid = `tests/test_r.py::test_${i}`;
            runawayLines.push(JSON.stringify(makeEnvelope(2 + i * 3, 'phase_report', { nodeid: nid, when: 'setup', outcome: 'passed', durationSec: 0.001, isBdd: true }, tsBase + i)));
            runawayLines.push(JSON.stringify(makeEnvelope(3 + i * 3, 'phase_report', { nodeid: nid, when: 'call', outcome: 'passed', durationSec: 0.001, isBdd: true }, tsBase + i)));
            runawayLines.push(JSON.stringify(makeEnvelope(4 + i * 3, 'phase_report', { nodeid: nid, when: 'teardown', outcome: 'passed', durationSec: 0.001, isBdd: true }, tsBase + i)));
        }
        runawayLines.push(JSON.stringify(makeEnvelope(999, 'session_finish', { exitStatus: 0 }, tsBase + 1000)));
        fs.writeFileSync(runawayPath, runawayLines.join('\n') + '\n', 'utf8');
        {
            const normalizer = new PytestBddEventNormalizer({ runId: 'runaway-cap', expectedCaseCount: 30 });
            const diags: Array<{ kind: string; message: string }> = [];
            const reader = createBoundedNdjsonChannelReader({
                filePath: runawayPath,
                normalizer,
                forwardEvents: () => {},
                overflowLabel: 'runaway-cap',
                detailBudgetBytes: 1024,
                maxTotalChannelBytes: 2048,
                maxReadChunkBytes: 1024,
                onDiagnostic: d => diags.push({ kind: d.kind, message: d.message })
            });
            await reader.drain(true);
            const final = normalizer.finalizeSession({ exitCode: 0 });
            assert.strictEqual(reader.getStats().channelHardTruncated, true);
            assert.ok(diags.some(d => d.kind === 'truncated_stream'));
            assert.strictEqual(final.summary.runOutcome.missingEvents, true);
            assert.strictEqual(final.summary.runOutcome.runStatus, 'errored', 'Runaway cap cutoff with exit 0 must NEVER fabricate passed');
            normalizer.dispose();
        }
    });

    test('Real Python reporter coordinated segment rotation bounds disk usage, preserves terminal outcomes, and cleans up all segments', async function () {
        this.timeout(30000);
        if (!ensureLocalPytestAvailable(localPytest, { context: 'pytestBddExecutionRetention.rotation', requirePytestBdd: true })) {
            return;
        }

        const root = makeTempDir('gpt-real-rotate-', tempDirs);
        writeFixtureFile(root, 'pytest.ini', '[pytest]\n');

        const rowCount = 45;
        const rows = Array.from({ length: rowCount }, (_, i) => `      | item-${String(i).padStart(3, '0')} |`).join('\n');
        writeFixtureFile(
            root,
            'features/rotate.feature',
            [
                'Feature: Rotated Channel',
                '  Scenario Outline: Stream rotated items',
                '    Given rotated payload "<item>"',
                '',
                '    Examples:',
                '      | item |',
                rows,
                ''
            ].join('\n')
        );
        const testFile = writeFixtureFile(
            root,
            'tests/test_rotate.py',
            [
                'from pytest_bdd import given, parsers, scenarios',
                "scenarios('../features/rotate.feature')",
                "@given(parsers.parse('rotated payload \"{item}\"'))",
                'def step_payload(item):',
                "    assert item != 'item-044', 'intentional failure on last row'",
                ''
            ].join('\n')
        );

        const eventsDir = makeTempDir('gpt-real-rotate-events-', tempDirs);
        const eventsPath = path.join(eventsDir, 'channel.ndjson');
        const assetsDir = path.join(REPO_ROOT, 'assets');
        const existingPyPath = process.env.PYTHONPATH || '';
        const pythonPath = existingPyPath ? `${assetsDir}${path.delimiter}${existingPyPath}` : assetsDir;

        const runRes = cp.spawnSync(
            localPytest.pythonExe!,
            ['-m', 'pytest', '-q', '-p', 'vscode_pytest_bdd_reporter', testFile],
            {
                cwd: root,
                encoding: 'utf8',
                env: {
                    ...process.env,
                    PYTHONDONTWRITEBYTECODE: '1',
                    PYTHONPATH: pythonPath,
                    [PYTEST_EVENTS_CHANNEL_ENV]: eventsPath,
                    GHERKIN_POWERTOOLS_PYTEST_DETAIL_BYTES: '4096',
                    GHERKIN_POWERTOOLS_PYTEST_SEGMENT_BYTES: '8192'
                }
            }
        );
        assert.strictEqual(runRes.status, 1, `Expected pytest exit 1 (last row fails), stderr=${runRes.stderr}`);

        const createdFiles = fs.readdirSync(eventsDir).filter(f => f.startsWith('channel.ndjson')).sort();
        const segFiles = createdFiles.filter(f => /\.seg\d+$/.test(f));
        assert.ok(segFiles.length >= 2, `Expected >=2 rotated segment files from reporter, found: ${JSON.stringify(createdFiles)}`);

        // Measure peak active disk footprint during incremental replay with consumed segment deletion
        const normalizer = new PytestBddEventNormalizer({
            runId: 'real-rotated-run',
            expectedCaseCount: rowCount
        });
        let lastRowFailedStepSeen = false;
        const reader = createBoundedNdjsonChannelReader({
            filePath: eventsPath,
            normalizer,
            forwardEvents: evs => {
                for (const ev of evs) {
                    if (ev.type === 'step_finished' && ev.status === 'failed' && ev.error?.message.includes('intentional failure on last row')) {
                        lastRowFailedStepSeen = true;
                    }
                }
            },
            overflowLabel: 'real-rotated-channel',
            maxReadChunkBytes: 4096,
            maxPollBytesPerTick: 4096,
            deleteConsumedSegments: true
        });

        let peakDiskBytes = 0;
        const measureDiskBytes = () => {
            let total = 0;
            for (const f of fs.readdirSync(eventsDir)) {
                if (f.startsWith('channel.ndjson')) {
                    total += fs.statSync(path.join(eventsDir, f)).size;
                }
            }
            if (total > peakDiskBytes) {
                peakDiskBytes = total;
            }
        };

        for (let tick = 0; tick < 20; tick++) {
            await reader.drain(false);
            measureDiskBytes();
        }
        await reader.drain(true);

        const stats = reader.getStats();
        const final = normalizer.finalizeSession({ exitCode: runRes.status });

        assert.ok(stats.segmentsRead >= 3, `Expected reader to traverse >=3 segments, read=${stats.segmentsRead}`);
        assert.ok(stats.deletedSegmentCount >= 2, `Expected consumed segments to be deleted incrementally, deleted=${stats.deletedSegmentCount}`);
        assert.ok(peakDiskBytes > 0, 'Measured peak disk bytes must be positive');
        assert.strictEqual(final.summary.bddCaseCount, rowCount, 'All 45 rows across rotated segments must be reconciled');
        assert.strictEqual(final.summary.sessionFinishedSeen, true, 'session_finish in final rotated segment must be seen');
        assert.strictEqual(final.summary.detailSheddingActive, true, 'Reporter channel_compacted must activate detail shedding');
        assert.strictEqual(final.summary.runOutcome.runStatus, 'failed');
        assert.strictEqual(final.summary.runOutcome.missingEvents, false);
        assert.strictEqual(lastRowFailedStepSeen, true, 'Failing step on last row must survive writer compaction and rotation');

        const lastKey = Object.keys(final.summary.caseOutcomesByNodeId).find(k => k.includes('item-044'));
        assert.ok(lastKey, 'Expected item-044 nodeid in finalized outcomes');
        assert.strictEqual(final.summary.caseOutcomesByNodeId[lastKey!].status, 'failed');

        // Cleanup remaining segments and base file; assert zero residual files
        await reader.cleanupSegments();
        if (fs.existsSync(eventsPath)) {
            fs.unlinkSync(eventsPath);
        }
        const remaining = fs.readdirSync(eventsDir).filter(f => f.startsWith('channel.ndjson'));
        assert.deepStrictEqual(remaining, [], 'Zero channel or rotated segment files may remain after cleanup');
        normalizer.dispose();
    });

    test('runTarget cancellation and debugTarget >16 MiB / rotated sessions preserve outcomes and clean up all segments', async function () {
        this.timeout(30000);
        const root = makeTempDir('gpt-cancel-and-debug-', tempDirs);
        const featPath = writeFixtureFile(root, 'features/demo.feature', 'Feature: Demo\n  Scenario: S\n    Given ok\n');
        const configService = {
            getEffectivePytestConfig: () => undefined
        } as unknown as ConfigurationService;

        // Part A: runTarget cancellation mid-stream cleans up base file AND rotated .seg* files
        let capturedCancelChannelPath = '';
        const cancelSpawn = ((_cmd: string, _args: readonly string[], opts: cp.SpawnOptions) => {
            const child = new EventEmitter() as cp.ChildProcess;
            const stdout = new EventEmitter() as NodeJS.ReadableStream;
            const stderr = new EventEmitter() as NodeJS.ReadableStream;
            (child as unknown as { stdout: NodeJS.ReadableStream }).stdout = stdout;
            (child as unknown as { stderr: NodeJS.ReadableStream }).stderr = stderr;
            (child as unknown as { pid: number }).pid = 999999;
            (child as unknown as { killed: boolean }).killed = false;
            child.kill = () => {
                (child as unknown as { killed: boolean }).killed = true;
                setTimeout(() => child.emit('close', null, 'SIGTERM'), 10);
                return true;
            };
            const chPath = String(opts?.env?.[PYTEST_EVENTS_CHANNEL_ENV] ?? '');
            capturedCancelChannelPath = chPath;
            if (chPath) {
                fs.writeFileSync(
                    chPath,
                    JSON.stringify(makeEnvelope(1, 'session_start', {})) + '\n' +
                    JSON.stringify(makeEnvelope(2, 'channel_rotate', { segment: 0, nextSegment: 1, segmentBytes: 256 })) + '\n',
                    'utf8'
                );
                fs.writeFileSync(
                    `${chPath}.seg1`,
                    JSON.stringify(makeEnvelope(3, 'phase_report', { nodeid: 'tests/test_a.py::test_1', when: 'setup', outcome: 'passed', durationSec: 0.001, isBdd: true })) + '\n',
                    'utf8'
                );
            }
            return child;
        }) as unknown as typeof cp.spawn;

        const cancelAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: process.execPath,
            isWorkspaceTrustedOverride: true,
            spawnFn: cancelSpawn
        });
        disposables.push(cancelAdapter);

        const cancelCts = new vscode.CancellationTokenSource();
        disposables.push(cancelCts);
        setTimeout(() => cancelCts.cancel(), 40);

        const cancelResult = await cancelAdapter.runTarget({
            runId: 'cancel-rotated-cleanup',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_a.py::test_1'],
            configService,
            token: cancelCts.token,
            resolveScenario: () => undefined,
            onOutput: () => {},
            onEvent: () => {}
        });
        assert.strictEqual(cancelResult.exitCode, null, 'Cancelled run must settle with null exitCode');
        assert.ok(capturedCancelChannelPath, 'Expected temp channel path to be provisioned');
        assert.strictEqual(fs.existsSync(capturedCancelChannelPath), false, 'Base temp channel must be cleaned up after cancellation');
        assert.strictEqual(fs.existsSync(`${capturedCancelChannelPath}.seg1`), false, 'Rotated .seg1 file must be cleaned up after cancellation');

        // Part B: debugTarget with >16 MiB rotated channel reconciles all cases and cleans up all segments
        let debugChannelPath = '';
        const startListeners: Array<(s: vscode.DebugSession) => void> = [];
        const termListeners: Array<(s: vscode.DebugSession) => void> = [];
        const debugHarness: PytestDebugSessionHarness = {
            debuggerType: 'debugpy',
            startDebugging: async (_folder, cfg) => {
                const env = (cfg.env ?? {}) as Record<string, string>;
                debugChannelPath = env[PYTEST_EVENTS_CHANNEL_ENV] ?? '';
                const nonce = env[PYTEST_CHANNEL_NONCE_ENV] ?? '';
                const session = {
                    id: 'dbg-large-1',
                    type: cfg.type,
                    name: cfg.name,
                    workspaceFolder: undefined,
                    configuration: cfg,
                    customRequest: async () => undefined,
                    getDebugProtocolBreakpoint: async () => undefined
                } as unknown as vscode.DebugSession;

                setTimeout(() => {
                    for (const fn of startListeners) {
                        fn(session);
                    }
                    // Write >16 MiB across base segment + .seg1 with last case failing
                    const fd0 = fs.openSync(debugChannelPath, 'w');
                    let seq = 1;
                    let writtenBytes = 0;
                    const ts = 1_700_000_500_000;
                    const writeFd = (fd: number, envObj: PytestBddRawEventEnvelope) => {
                        const line = JSON.stringify(envObj) + '\n';
                        writtenBytes += Buffer.byteLength(line, 'utf8');
                        fs.writeSync(fd, line, null, 'utf8');
                    };
                    try {
                        writeFd(fd0, makeEnvelope(seq++, 'session_start', {
                            ...(nonce ? { channelNonce: nonce } : {}),
                            pytestVersion: '9.2.0',
                            pytestBddVersion: '9.0.1'
                        }, ts));
                        // 8,600 passing rows in segment 0 (>16 MiB)
                        for (let i = 0; i < 8600; i++) {
                            const item = `dbg-parcela-${String(i).padStart(5, '0')}-muestra`;
                            const nid = `tests/test_dbg.py::test_dbg[${item}]`;
                            writeFd(fd0, makeEnvelope(seq++, 'bdd_scenario_start', {
                                nodeid: nid,
                                featurePath: featPath,
                                featureName: 'Scale Channel Debug',
                                scenarioName: 'Process debug parcel',
                                scenarioLine: 2,
                                tags: ['scale', 'debug']
                            }, ts + seq));
                            writeFd(fd0, makeEnvelope(seq++, 'bdd_step_start', {
                                nodeid: nid,
                                stepIndex: 0,
                                keyword: 'Given',
                                stepText: `item ${item}`,
                                stepLine: 3,
                                isBackground: false,
                                implFile: '/workspace/tests/test_dbg.py',
                                implLine: 10,
                                implName: 'step_debug_item'
                            }, ts + seq));
                            writeFd(fd0, makeEnvelope(seq++, 'bdd_step_end', {
                                nodeid: nid,
                                stepIndex: 0,
                                keyword: 'Given',
                                stepText: `item ${item}`,
                                stepLine: 3,
                                status: 'passed',
                                durationSec: 0.001,
                                timingSource: 'framework',
                                implFile: '/workspace/tests/test_dbg.py',
                                implLine: 10,
                                implName: 'step_debug_item'
                            }, ts + seq));
                            writeFd(fd0, makeEnvelope(seq++, 'bdd_scenario_end', {
                                nodeid: nid,
                                scenarioName: 'Process debug parcel',
                                durationSec: 0.002,
                                timingSource: 'framework'
                            }, ts + seq));
                            writeFd(fd0, makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'setup', outcome: 'passed', durationSec: 0.001, isBdd: true, isOrdinary: false }, ts + seq));
                            writeFd(fd0, makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'call', outcome: 'passed', durationSec: 0.001, isBdd: true, isOrdinary: false }, ts + seq));
                            writeFd(fd0, makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'teardown', outcome: 'passed', durationSec: 0.001, isBdd: true, isOrdinary: false }, ts + seq));
                        }
                        writeFd(fd0, makeEnvelope(seq++, 'channel_rotate', { segment: 0, nextSegment: 1, segmentBytes: writtenBytes }, ts + seq));
                    } finally {
                        fs.closeSync(fd0);
                    }

                    // Write remaining 400 rows (with last row #9,000 failing) + session_finish into .seg1
                    const fd1 = fs.openSync(`${debugChannelPath}.seg1`, 'w');
                    try {
                        for (let i = 8600; i < 9000; i++) {
                            const item = `dbg-parcela-${String(i).padStart(5, '0')}-muestra`;
                            const nid = `tests/test_dbg.py::test_dbg[${item}]`;
                            const isLast = i === 8999;
                            writeFd(fd1, makeEnvelope(seq++, 'bdd_scenario_start', { nodeid: nid, featurePath: featPath, featureName: 'Scale Channel Debug', scenarioName: 'Process debug parcel', scenarioLine: 2, tags: [] }, ts + seq));
                            writeFd(fd1, makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'setup', outcome: 'passed', durationSec: 0.001, isBdd: true }, ts + seq));
                            writeFd(fd1, makeEnvelope(seq++, 'phase_report', {
                                nodeid: nid,
                                when: 'call',
                                outcome: isLast ? 'failed' : 'passed',
                                durationSec: 0.001,
                                isBdd: true,
                                ...(isLast ? { error: { exceptionType: 'AssertionError', message: 'debug last row failed' } } : {})
                            }, ts + seq));
                            writeFd(fd1, makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'teardown', outcome: 'passed', durationSec: 0.001, isBdd: true }, ts + seq));
                        }
                        writeFd(fd1, makeEnvelope(seq++, 'session_finish', { exitStatus: 1, bddItemCount: 9000 }, ts + seq));
                    } finally {
                        fs.closeSync(fd1);
                    }
                    assert.ok(writtenBytes > 16 * 1024 * 1024, `Expected >16 MiB debug stream, got ${writtenBytes}`);

                    for (const fn of termListeners) {
                        fn(session);
                    }
                }, 20);
                return true;
            },
            stopDebugging: async () => {},
            onDidStartDebugSession: listener => {
                startListeners.push(listener);
                return { dispose: () => {} };
            },
            onDidTerminateDebugSession: listener => {
                termListeners.push(listener);
                return { dispose: () => {} };
            }
        };

        const debugAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: process.execPath,
            isWorkspaceTrustedOverride: true,
            debugHarness
        });
        disposables.push(debugAdapter);

        const debugCts = new vscode.CancellationTokenSource();
        disposables.push(debugCts);
        let debugScenarioFinishedCount = 0;
        let debugLastRowFailed = false;
        const debugDiags: Array<{ kind: string; message: string }> = [];

        const debugRes = await debugAdapter.debugTarget!({
            runId: 'debug-large-rotated',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_dbg.py::test_dbg[dbg-parcela-00000-muestra]'],
            configService,
            token: debugCts.token,
            resolveScenario: () => undefined,
            onOutput: () => {},
            onDiagnostic: d => debugDiags.push({ kind: d.kind, message: d.message }),
            onEventBatch: evs => {
                for (const ev of evs) {
                    if (ev.type === 'scenario_finished') {
                        debugScenarioFinishedCount++;
                        if (ev.scenarioId.includes('dbg-parcela-08999-muestra') && ev.status === 'failed') {
                            debugLastRowFailed = true;
                        }
                    }
                }
            },
            onEvent: () => {}
        });

        assert.strictEqual(debugRes.exitCode, 0, 'Debug target settles cleanly for normal pytest exit 1 (tests_failed)');
        assert.strictEqual(debugScenarioFinishedCount, 9000, 'Debug target must reconcile all 9,000 scenarios past 16 MiB and across rotated segments');
        assert.strictEqual(debugLastRowFailed, true, 'Debug target must preserve last row (#9,000) failure');
        assert.ok(!debugDiags.some(d => d.kind === 'truncated_stream'), 'Debug target must not truncate >16 MiB channel');
        assert.ok(debugDiags.some(d => d.kind === 'detail_compacted'), 'Debug target must record detail_compacted diagnostic');
        assert.ok(debugChannelPath, 'Expected debug channel path');
        assert.strictEqual(fs.existsSync(debugChannelPath), false, 'Debug base channel must be cleaned up');
        assert.strictEqual(fs.existsSync(`${debugChannelPath}.seg1`), false, 'Debug rotated .seg1 must be cleaned up');
        assert.strictEqual(await cleanupChannelSegments(debugChannelPath), 0, 'Zero leftover debug segments');
    });

    test('Ordinary pytest tests beyond maxOrdinaryTrackedIds (15, 16, 17, >5,000, setup error, skip, teardown, cancel) are counted once each', async function () {
        this.timeout(30000);
        if (!ensureLocalPytestAvailable(localPytest, { context: 'pytestBddExecutionRetention.ordinaryOverflow', requirePytestBdd: true })) {
            return;
        }

        const root = makeTempDir('gpt-ordinary-overflow-', tempDirs);
        writeFixtureFile(root, 'pytest.ini', '[pytest]\n');

        // 17 ordinary tests covering pass (3 phases), setup error (2 phases), skip (2 phases), and teardown error (3 phases)
        const testPy = writeFixtureFile(
            root,
            'tests/test_ordinary_counts.py',
            [
                'import pytest',
                '',
                '@pytest.fixture',
                'def broken_setup():',
                '    raise RuntimeError("setup boom")',
                '',
                '@pytest.fixture',
                'def broken_teardown():',
                '    yield',
                '    raise RuntimeError("teardown boom")',
                '',
                '@pytest.mark.parametrize("idx", list(range(14)))',
                'def test_plain_pass(idx):',
                '    assert idx >= 0',
                '',
                'def test_plain_setup_error(broken_setup):',
                '    assert True',
                '',
                '@pytest.mark.skip(reason="intentional skip")',
                'def test_plain_skipped():',
                '    assert True',
                '',
                'def test_plain_teardown_error(broken_teardown):',
                '    assert True',
                ''
            ].join('\n')
        );

        const assetsDir = path.join(REPO_ROOT, 'assets');
        const pyPath = process.env.PYTHONPATH
            ? `${assetsDir}${path.delimiter}${process.env.PYTHONPATH}`
            : assetsDir;

        // 1. Real pytest runs for 15, 16, and 17 ordinary cases with maxOrdinaryTrackedIds=16
        const filterCases: Array<{ label: string; extraArgs: string[]; expectedCount: number; expectedExit: number }> = [
            { label: '15-cases', extraArgs: ['-k', 'test_plain_pass or test_plain_skipped'], expectedCount: 15, expectedExit: 0 },
            { label: '16-cases', extraArgs: ['-k', 'test_plain_pass or test_plain_skipped or test_plain_setup_error'], expectedCount: 16, expectedExit: 1 },
            { label: '17-cases', extraArgs: [], expectedCount: 17, expectedExit: 1 }
        ];

        for (const fc of filterCases) {
            const evFile = path.join(root, `events-${fc.label}.ndjson`);
            const runRes: cp.SpawnSyncReturns<string> = cp.spawnSync(
                localPytest.pythonExe!,
                ['-m', 'pytest', '-q', '-p', 'vscode_pytest_bdd_reporter', ...fc.extraArgs, testPy],
                {
                    cwd: root,
                    encoding: 'utf8',
                    shell: false,
                    env: {
                        ...process.env,
                        PYTHONDONTWRITEBYTECODE: '1',
                        PYTHONPATH: pyPath,
                        [PYTEST_EVENTS_CHANNEL_ENV]: evFile
                    }
                }
            );
            assert.strictEqual(runRes.status, fc.expectedExit, `${fc.label}: unexpected exit ${runRes.status}\n${runRes.stdout}\n${runRes.stderr}`);

            const norm = new PytestBddEventNormalizer({
                runId: `ord-${fc.label}`,
                expectedCaseCount: 0,
                maxOrdinaryTrackedIds: 16
            });
            norm.feedChunk(fs.readFileSync(evFile, 'utf8'));
            const metrics = norm.getRetentionMetrics();
            const { summary } = norm.finalizeSession({ exitCode: runRes.status });

            assert.ok(metrics.ordinaryTrackedIds <= 16, `${fc.label}: ordinaryTrackedIds must remain <= 16`);
            assert.strictEqual(
                summary.ordinaryItemCount,
                fc.expectedCount,
                `${fc.label}: ordinaryItemCount must equal exact ${fc.expectedCount} distinct tests, not phase count`
            );
            assert.strictEqual(summary.ordinaryCollectedCount, fc.expectedCount);
            assert.strictEqual(summary.ordinaryItemCountPartial, false);
            assert.strictEqual(summary.bddCaseCount, 0);
            norm.dispose();
        }

        // 2. Real pytest with -x (stops early after setup error): collected (17) != executed (15)!
        {
            const evFile = path.join(root, 'events-stop-early.ndjson');
            const runRes: cp.SpawnSyncReturns<string> = cp.spawnSync(
                localPytest.pythonExe!,
                ['-m', 'pytest', '-q', '-x', '-p', 'vscode_pytest_bdd_reporter', testPy],
                {
                    cwd: root,
                    encoding: 'utf8',
                    shell: false,
                    env: {
                        ...process.env,
                        PYTHONDONTWRITEBYTECODE: '1',
                        PYTHONPATH: pyPath,
                        [PYTEST_EVENTS_CHANNEL_ENV]: evFile
                    }
                }
            );
            assert.strictEqual(runRes.status, 1);
            // 14 passing + 1 setup error = 15 executed out of 17 collected (stopped before skipped & teardown_error)
            const norm = new PytestBddEventNormalizer({
                runId: 'ord-stop-early',
                expectedCaseCount: 0
            });
            norm.feedChunk(fs.readFileSync(evFile, 'utf8'));
            const { summary } = norm.finalizeSession({ exitCode: runRes.status });
            assert.strictEqual(summary.ordinaryItemCount, 15, 'Executed ordinary count must reflect 15 executed tests, not 17 collected');
            assert.strictEqual(summary.ordinaryCollectedCount, 17, 'Collected ordinary count must remain distinct from executed count');
            assert.strictEqual(summary.ordinaryItemCountPartial, false);
            norm.dispose();
        }

        // 3. Default budget (>5,000 ordinary tests with 3 phases each, setup error, skip, teardown error) stays bounded at 5,000 IDs
        {
            const totalOrdinary = 5050;
            const norm = new PytestBddEventNormalizer({
                runId: 'ord-5050-default',
                expectedCaseCount: 0
            });
            let seq = 1;
            norm.processEnvelope(makeEnvelope(seq++, 'session_start', {}));
            for (let i = 0; i < totalOrdinary; i++) {
                const nid = `tests/test_scale_ord.py::test_ord_${i}`;
                if (i === 5010) {
                    // setup error -> setup + teardown
                    norm.processEnvelope(makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'setup', outcome: 'failed', isBdd: false, isOrdinary: true, isFirstOrdinaryReport: true }));
                    norm.processEnvelope(makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'teardown', outcome: 'passed', isBdd: false, isOrdinary: true, isFirstOrdinaryReport: false }));
                } else if (i === 5020) {
                    // skip -> setup + teardown
                    norm.processEnvelope(makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'setup', outcome: 'skipped', isBdd: false, isOrdinary: true, isFirstOrdinaryReport: true }));
                    norm.processEnvelope(makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'teardown', outcome: 'passed', isBdd: false, isOrdinary: true, isFirstOrdinaryReport: false }));
                } else if (i === 5030) {
                    // teardown error -> setup + call + teardown
                    norm.processEnvelope(makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'setup', outcome: 'passed', isBdd: false, isOrdinary: true, isFirstOrdinaryReport: true }));
                    norm.processEnvelope(makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'call', outcome: 'passed', isBdd: false, isOrdinary: true, isFirstOrdinaryReport: false }));
                    norm.processEnvelope(makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'teardown', outcome: 'failed', isBdd: false, isOrdinary: true, isFirstOrdinaryReport: false }));
                } else {
                    norm.processEnvelope(makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'setup', outcome: 'passed', isBdd: false, isOrdinary: true, isFirstOrdinaryReport: true }));
                    norm.processEnvelope(makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'call', outcome: 'passed', isBdd: false, isOrdinary: true, isFirstOrdinaryReport: false }));
                    norm.processEnvelope(makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'teardown', outcome: 'passed', isBdd: false, isOrdinary: true, isFirstOrdinaryReport: false }));
                }
            }
            norm.processEnvelope(makeEnvelope(seq++, 'session_finish', {
                exitStatus: 1,
                bddItemCount: 0,
                ordinaryItemCount: totalOrdinary,
                ordinaryCollectedCount: totalOrdinary,
                ordinaryExecutedCount: totalOrdinary
            }));
            const metrics = norm.getRetentionMetrics();
            const { summary } = norm.finalizeSession({ exitCode: 1 });
            assert.strictEqual(metrics.ordinaryTrackedIds, 5000, 'Default ordinary ID set must remain bounded at 5,000');
            assert.strictEqual(metrics.ordinaryItemCount, totalOrdinary, 'Live metric must count each overflow ordinary test once');
            assert.strictEqual(summary.ordinaryItemCount, totalOrdinary, 'Final summary must report exact 5,050 ordinary tests');
            assert.strictEqual(summary.ordinaryCollectedCount, totalOrdinary);
            assert.strictEqual(summary.ordinaryItemCountPartial, false);
            norm.dispose();
        }

        // 4. Cancellation / missing session_finish after overflow reports executed count (18) and flags partial
        {
            const norm = new PytestBddEventNormalizer({
                runId: 'ord-cancel-partial',
                expectedCaseCount: 0,
                maxOrdinaryTrackedIds: 16
            });
            let seq = 1;
            norm.processEnvelope(makeEnvelope(seq++, 'session_start', {}));
            for (let i = 0; i < 18; i++) {
                const nid = `tests/test_cancel_ord.py::test_c_${i}`;
                norm.processEnvelope(makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'setup', outcome: 'passed', isBdd: false, isOrdinary: true }));
                norm.processEnvelope(makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'call', outcome: 'passed', isBdd: false, isOrdinary: true }));
                norm.processEnvelope(makeEnvelope(seq++, 'phase_report', { nodeid: nid, when: 'teardown', outcome: 'passed', isBdd: false, isOrdinary: true }));
            }
            const { summary } = norm.finalizeSession({ exitCode: null, wasCancelled: true });
            assert.strictEqual(summary.sessionFinishedSeen, false);
            assert.strictEqual(summary.ordinaryItemCount, 18, 'Cancelled run with overflow must count 18 distinct executed ordinary tests');
            assert.strictEqual(summary.ordinaryItemCountPartial, true, 'Missing session_finish after overflow must flag ordinaryItemCountPartial=true');
            norm.dispose();
        }
    });
});
