import * as assert from 'assert';
import * as cp from 'child_process';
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
    PytestBddEventNormalizer,
    PytestBddRawEventEnvelope
} from '../../executionInspector/pytestBddReporter';
import { createPytestBddExecutionAdapter } from '../../executionInspector/pytestBddAdapter';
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

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function probeLocalPytest(): { readonly pythonExe?: string; readonly hasPytest: boolean } {
    for (const candidate of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
        const res = cp.spawnSync(candidate, ['-m', 'pytest', '--version'], {
            encoding: 'utf8',
            timeout: 8000,
            windowsHide: true,
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
        });
        if (res.status === 0) {
            return { pythonExe: candidate, hasPytest: true };
        }
    }
    return { hasPytest: false };
}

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
        if (!localPytest.pythonExe || !localPytest.hasPytest) {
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
});
