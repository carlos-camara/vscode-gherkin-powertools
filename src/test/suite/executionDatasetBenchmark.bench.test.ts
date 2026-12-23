import * as assert from 'assert';
import { performance } from 'perf_hooks';
import { ExecutionResultStore } from '../../executionInspector/store';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import {
    NormalizedExecutionEvent,
    computeExecutionCounts,
    computeRunAnalytics
} from '../../executionInspector/models';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { getExecutionInspectorHtml } from '../../executionInspector/webview/htmlTemplate';

function createSeededPrng(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function buildDeterministicEvents(opts: {
    runId: string;
    scenarioCount: number;
    stepsPerScenario?: number;
    failureRatio?: number;
    outlineRatio?: number;
    logCharsPerScenario?: number;
    seed?: number;
}): NormalizedExecutionEvent[] {
    const {
        runId,
        scenarioCount,
        stepsPerScenario = 3,
        failureRatio = 0.08,
        outlineRatio = 0.25,
        logCharsPerScenario = 64,
        seed = 101
    } = opts;
    const rand = createSeededPrng(seed);
    const events: NormalizedExecutionEvent[] = [];
    const featureCount = Math.max(1, Math.min(25, Math.ceil(scenarioCount / 20)));
    let clock = 1700000000000;

    events.push({
        type: 'run_started',
        runId,
        name: `Dataset ${scenarioCount}`,
        framework: 'Behave',
        mode: 'run',
        workspaceId: 'file:///bench-ws',
        workspaceName: 'bench-ws',
        capabilities: BEHAVE_CAPABILITIES,
        selection: { kind: 'full' },
        totalSelected: scenarioCount,
        timestamp: clock
    });

    const logText = logCharsPerScenario > 0 ? 'X'.repeat(logCharsPerScenario) + '\n' : '';

    for (let i = 0; i < scenarioCount; i++) {
        const fIdx = i % featureCount;
        const featureUri = `file:///bench-ws/features/f_${fIdx}.feature`;
        const line = 5 + Math.floor(i / featureCount) * 6;
        const scId = `${featureUri}#scenario:${line}`;
        const isOutline = rand() < outlineRatio;
        const fail = rand() < failureRatio;

        clock += 2;
        events.push({
            type: 'scenario_started',
            runId,
            scenarioId: scId,
            testItemId: scId,
            featureId: `${featureUri}#feature`,
            featureName: `Feature ${fIdx}`,
            featureUri,
            scenarioName: isOutline ? `Outline ${fIdx}` : `Scenario ${i}`,
            exampleId: isOutline ? scId : undefined,
            exampleGroup: isOutline ? `Group ${i % 2}` : undefined,
            exampleGroupIndex: isOutline ? (i % 2) : undefined,
            exampleRowIndex: isOutline ? Math.floor(i / 2) : undefined,
            exampleColumns: isOutline ? ['tier', 'region'] : undefined,
            exampleValues: isOutline ? [['gold', 'silver'][i % 2], ['us', 'eu'][i % 2]] : undefined,
            isOutlineExample: isOutline,
            tags: [`@f_${fIdx}`],
            line,
            timestamp: clock
        });

        let scDur = 0;
        let scErr: { message: string; exceptionType: string; stackTrace: string } | undefined;

        for (let s = 0; s < stepsPerScenario; s++) {
            const dur = Math.max(1, Math.round(rand() * 30));
            const stepFail = fail && s === stepsPerScenario - 1;
            const stepId = `${scId}#step:${s}`;
            clock += 1;
            events.push({
                type: 'step_started',
                runId,
                scenarioId: scId,
                stepId,
                index: s,
                keyword: s === 0 ? 'Given' : (s === 1 ? 'When' : 'Then'),
                text: `step ${s} for case ${i}`,
                location: { uri: featureUri, line: line + s + 1 },
                timestamp: clock
            });
            clock += dur;
            scDur += dur;

            if (stepFail) {
                const errKind = i % 3 === 0 ? 'AssertionError' : (i % 3 === 1 ? 'TimeoutError' : 'ValueError');
                scErr = {
                    message: `${errKind}: mismatch for request id=req-${1000 + i}`,
                    exceptionType: errKind,
                    stackTrace: `Traceback (most recent call last):\n  File "/bench-ws/steps/s_${fIdx}.py", line ${10 + s}\n${errKind}: mismatch for request id=req-${1000 + i}`
                };
            }

            events.push({
                type: 'step_finished',
                runId,
                scenarioId: scId,
                stepId,
                index: s,
                keyword: s === 0 ? 'Given' : (s === 1 ? 'When' : 'Then'),
                text: `step ${s} for case ${i}`,
                status: stepFail ? 'failed' : 'passed',
                durationMs: dur,
                timingSource: 'framework',
                startTime: clock - dur,
                endTime: clock,
                location: { uri: featureUri, line: line + s + 1 },
                error: stepFail ? scErr : undefined
            });
        }

        if (logText) {
            events.push({
                type: 'output_appended',
                runId,
                scenarioId: scId,
                text: logText
            });
        }

        events.push({
            type: 'scenario_finished',
            runId,
            scenarioId: scId,
            status: fail ? 'failed' : 'passed',
            durationMs: scDur,
            timingSource: 'framework',
            endTime: clock,
            error: scErr
        });
    }

    events.push({
        type: 'run_finished',
        runId,
        timestamp: clock + 5
    });
    return events;
}

suite('Large Execution Datasets Benchmark & Edge-Case Test Suite', function () {
    this.timeout(20000);

    test('Normal success case: deterministic 100 and 1,000-case datasets meet latency, snapshot, and counter budgets', () => {
        for (const size of [100, 1000]) {
            const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
            try {
                const events = buildDeterministicEvents({
                    runId: `bench-std-${size}`,
                    scenarioCount: size,
                    stepsPerScenario: 3,
                    failureRatio: 0.08,
                    outlineRatio: 0.25
                });

                const tIngest = performance.now();
                for (const ev of events) {
                    store.applyEvent(ev);
                }
                const ingestMs = performance.now() - tIngest;

                const run = store.getRun(`bench-std-${size}`)!;
                const counts = computeExecutionCounts(run);
                assert.strictEqual(counts.total, size);
                assert.strictEqual(counts.passed + counts.failed, size);

                const tAnalytics = performance.now();
                const analytics = computeRunAnalytics(run, { allRuns: store.getAllRuns(), topN: 6 });
                const analyticsMs = performance.now() - tAnalytics;
                assert.strictEqual(analytics.counts.total, size);

                const tSnap = performance.now();
                const snapshot = buildInspectorSnapshot(store);
                const snapMs = performance.now() - tSnap;
                const snapJsonBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');

                const tHtml = performance.now();
                const html = getExecutionInspectorHtml({
                    nonce: 'bench-test-nonce',
                    cspSource: 'vscode-webview://test',
                    initialSnapshot: snapshot
                });
                const htmlMs = performance.now() - tHtml;

                // Generous CI-safe thresholds catching accidental O(N^2) regressions
                assert.ok(ingestMs < 3000, `Ingest for ${size} cases took ${ingestMs.toFixed(1)}ms`);
                assert.ok(analyticsMs < 2000, `Analytics for ${size} cases took ${analyticsMs.toFixed(1)}ms`);
                assert.ok(snapMs < 2000, `Snapshot for ${size} cases took ${snapMs.toFixed(1)}ms`);
                assert.ok(htmlMs < 2000, `HTML render for ${size} cases took ${htmlMs.toFixed(1)}ms`);
                assert.ok(snapJsonBytes < 12 * 1024 * 1024, `Snapshot JSON for ${size} cases unexpectedly large: ${snapJsonBytes} bytes`);
                assert.ok(html.includes('Gherkin Execution Inspector'));
            } finally {
                store.dispose();
            }
        }
    });

    test('Large outlines: 500-row Scenario Outline deduplicates snapshot JSON to O(R) without quadratic blowup', () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        try {
            const events = buildDeterministicEvents({
                runId: 'bench-outline-500',
                scenarioCount: 500,
                stepsPerScenario: 2,
                failureRatio: 0.05,
                outlineRatio: 1.0,
                logCharsPerScenario: 32
            });
            for (const ev of events) {
                store.applyEvent(ev);
            }

            const tSnap = performance.now();
            const snapshot = buildInspectorSnapshot(store);
            const snapMs = performance.now() - tSnap;
            const detail = snapshot.selectedRun!;

            assert.ok(detail.outlineResultsByKey, 'Deduplicated outlineResultsByKey must be populated');
            assert.ok(detail.outlineKeyByScenarioId, 'Compact outlineKeyByScenarioId pointer map must be populated');
            assert.strictEqual(Object.keys(detail.outlineKeyByScenarioId!).length, 500);
            assert.ok(Object.keys(detail.outlineResultsByKey!).length <= 25, 'Outline tables must be stored once per unique outline');
            assert.strictEqual(
                detail.outlineResultsByScenarioId,
                undefined,
                'Large outlines (> 50 rows) must not duplicate full tables per row in snapshot JSON'
            );

            const jsonBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
            assert.ok(jsonBytes < 5 * 1024 * 1024, `500-row outline snapshot must remain compact (< 5 MB), got ${(jsonBytes / (1024 * 1024)).toFixed(2)} MB`);
            assert.ok(snapMs < 2000, `500-row outline snapshot build took ${snapMs.toFixed(1)}ms`);
        } finally {
            store.dispose();
        }
    });

    test('Long logs: sustained multi-kilobyte log bursts remain bounded and visibly truncated', () => {
        const store = new ExecutionResultStore({
            maxCompletedRuns: 5,
            maxRunOutputChars: 64 * 1024,
            maxScenarioOutputChars: 4 * 1024
        });
        try {
            const events = buildDeterministicEvents({
                runId: 'bench-long-logs',
                scenarioCount: 250,
                stepsPerScenario: 2,
                failureRatio: 0.04,
                outlineRatio: 0.1,
                logCharsPerScenario: 3000
            });
            for (const ev of events) {
                store.applyEvent(ev);
            }

            const run = store.getRun('bench-long-logs')!;
            assert.strictEqual(run.outputTruncated, true);
            assert.ok(run.output.length <= 64 * 1024);
            assert.strictEqual(computeExecutionCounts(run).total, 250);

            const snapshot = buildInspectorSnapshot(store);
            assert.strictEqual(snapshot.selectedRun?.outputTruncated, true);
        } finally {
            store.dispose();
        }
    });

    test('Failures: high failure density clusters deterministically without losing any failed scenario', () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        try {
            const events = buildDeterministicEvents({
                runId: 'bench-failures',
                scenarioCount: 500,
                stepsPerScenario: 3,
                failureRatio: 0.5,
                outlineRatio: 0.2
            });
            for (const ev of events) {
                store.applyEvent(ev);
            }

            const run = store.getRun('bench-failures')!;
            const analytics = computeRunAnalytics(run, { allRuns: store.getAllRuns(), topN: 10 });
            const clusteredTotal = analytics.failureClusters.reduce((sum, c) => sum + c.count, 0);
            assert.strictEqual(
                clusteredTotal,
                analytics.counts.failedTotal,
                'Failure cluster totals must reconcile exactly with total failed scenarios'
            );
            assert.ok(analytics.failureClusters.every(c => c.id.startsWith('fp:v1:')));
        } finally {
            store.dispose();
        }
    });

    test('Burst events & failure paths: out-of-order and late post-terminal bursts leave consistent state and allow recovery', () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        try {
            const events = buildDeterministicEvents({
                runId: 'bench-burst',
                scenarioCount: 1000,
                stepsPerScenario: 4,
                failureRatio: 0.05,
                outlineRatio: 0.15
            });
            for (const ev of events) {
                store.applyEvent(ev);
            }

            // Inject burst of 200 late / out-of-order events after terminal run_finished
            const run = store.getRun('bench-burst')!;
            const originalStatus = run.status;
            const originalCounts = computeExecutionCounts(run);
            for (let i = 0; i < 200; i++) {
                store.applyEvent({
                    type: 'scenario_finished',
                    runId: 'bench-burst',
                    scenarioId: `file:///bench-ws/features/f_0.feature#scenario:${5 + i * 6}`,
                    status: 'errored',
                    endTime: 1700999999000 + i,
                    error: { message: `late burst error ${i}` }
                });
            }

            // Terminal outcome and counts remain immutable; lateDiagnostics stay bounded (<= 50)
            assert.strictEqual(run.status, originalStatus);
            assert.deepStrictEqual(computeExecutionCounts(run), originalCounts);
            assert.ok((run.lateDiagnostics?.length ?? 0) <= 50, 'lateDiagnostics must remain strictly bounded under burst floods');

            // Subsequent clean recovery run succeeds without stale state
            const recoveryEvents = buildDeterministicEvents({
                runId: 'bench-burst-recovery',
                scenarioCount: 25,
                stepsPerScenario: 2,
                failureRatio: 0,
                outlineRatio: 0
            });
            for (const ev of recoveryEvents) {
                store.applyEvent(ev);
            }
            const recovered = store.getRun('bench-burst-recovery')!;
            assert.strictEqual(recovered.status, 'passed');
            assert.strictEqual(computeExecutionCounts(recovered).passed, 25);
        } finally {
            store.dispose();
        }
    });
});
