import * as assert from 'assert';
import { ExecutionResultStore } from '../../executionInspector/store';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { PytestBddEventNormalizer } from '../../executionInspector/pytestBddReporter';
import { computeExecutionCounts } from '../../executionInspector/models';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { getExecutionInspectorHtml } from '../../executionInspector/webview/htmlTemplate';

suite('Global Execution Memory Budget Test Suite', () => {
    function startRun(store: ExecutionResultStore, runId: string, name: string, ts: number): void {
        store.applyEvent({
            type: 'run_started',
            runId,
            name,
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws/budget-test',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 2,
            timestamp: ts
        });
    }

    function addScenario(
        store: ExecutionResultStore,
        runId: string,
        scenarioId: string,
        scenarioName: string,
        ts: number
    ): void {
        store.applyEvent({
            type: 'scenario_started',
            runId,
            scenarioId,
            testItemId: scenarioId,
            featureId: 'file:///ws/budget-test/a.feature#feature',
            featureName: 'Budget Feature',
            featureUri: 'file:///ws/budget-test/a.feature',
            scenarioName,
            isOutlineExample: false,
            line: 5,
            timestamp: ts
        });
    }

    test('Normal success case: modest runs stay below budget with zero truncation or eviction', () => {
        const store = new ExecutionResultStore({
            maxCompletedRuns: 5,
            maxTotalRetainedBytes: 256 * 1024,
            maxTotalRetainedRecords: 500
        });
        try {
            startRun(store, 'norm-1', 'Normal Run', 1000);
            addScenario(store, 'norm-1', 'norm-1#sc:1', 'Healthy scenario', 1010);
            store.applyEvent({
                type: 'step_finished',
                runId: 'norm-1',
                scenarioId: 'norm-1#sc:1',
                stepId: 'norm-1#step:1',
                index: 0,
                keyword: 'Given',
                text: 'system is healthy',
                status: 'passed',
                durationMs: 12,
                timingSource: 'framework',
                output: 'step log ok'
            });
            store.applyEvent({
                type: 'output_appended',
                runId: 'norm-1',
                scenarioId: 'norm-1#sc:1',
                text: 'All checks passed cleanly.\n'
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'norm-1',
                scenarioId: 'norm-1#sc:1',
                status: 'passed',
                durationMs: 12,
                endTime: 1022
            });
            store.applyEvent({ type: 'run_finished', runId: 'norm-1', timestamp: 1030 });

            const budget = store.getMemoryBudgetSnapshot();
            assert.strictEqual(budget.retainedRuns, 1);
            assert.strictEqual(budget.completedRuns, 1);
            assert.strictEqual(budget.evictedCompletedRuns, 0);
            assert.strictEqual(budget.truncatedBuffers, 0);
            assert.strictEqual(budget.memoryPressureActive, false);
            assert.ok(budget.retainedBytes > 0 && budget.retainedBytes < budget.maxTotalRetainedBytes);

            const snap = buildInspectorSnapshot(store);
            assert.ok(snap.memoryBudget);
            assert.strictEqual(snap.selectedRun?.output, 'All checks passed cleanly.\n');
            assert.strictEqual(snap.selectedRun?.outputTruncated, undefined);
        } finally {
            store.dispose();
        }
    });

    test('Many large logs: global byte budget bounds aggregate memory, prioritizes errors, and truncates visibly', () => {
        const store = new ExecutionResultStore({
            maxCompletedRuns: 5,
            maxRunOutputChars: 4000,
            maxScenarioOutputChars: 2000,
            maxStepOutputChars: 1000,
            maxTotalRetainedBytes: 12_000,
            maxTotalRetainedRecords: 500
        });
        try {
            startRun(store, 'logs-1', 'Verbose Run', 2000);

            // Scenario 1: failing scenario with critical error + step output
            addScenario(store, 'logs-1', 'logs-1#sc:fail', 'Critical failure', 2010);
            store.applyEvent({
                type: 'step_finished',
                runId: 'logs-1',
                scenarioId: 'logs-1#sc:fail',
                stepId: 'logs-1#step:fail',
                index: 0,
                keyword: 'Then',
                text: 'payment succeeds',
                status: 'failed',
                durationMs: 40,
                timingSource: 'framework',
                error: {
                    message: 'AssertionError: payment gateway returned 502',
                    exceptionType: 'AssertionError',
                    stackTrace: 'File "/ws/steps/pay.py", line 42\nAssertionError: payment gateway returned 502'
                }
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'logs-1',
                scenarioId: 'logs-1#sc:fail',
                status: 'failed',
                durationMs: 40,
                endTime: 2050,
                error: {
                    message: 'AssertionError: payment gateway returned 502',
                    exceptionType: 'AssertionError'
                }
            });

            // 10 noisy passing scenarios emitting large logs
            for (let i = 0; i < 10; i++) {
                const scId = `logs-1#sc:pass:${i}`;
                addScenario(store, 'logs-1', scId, `Verbose pass ${i}`, 2100 + i * 10);
                store.applyEvent({
                    type: 'step_finished',
                    runId: 'logs-1',
                    scenarioId: scId,
                    stepId: `${scId}#step:0`,
                    index: 0,
                    keyword: 'Given',
                    text: `noisy step ${i}`,
                    status: 'passed',
                    durationMs: 5,
                    output: `STEP_NOISE_${i}_`.repeat(80)
                });
                store.applyEvent({
                    type: 'output_appended',
                    runId: 'logs-1',
                    scenarioId: scId,
                    text: `LOG_CHUNK_${i}_`.repeat(150) + '\n'
                });
                store.applyEvent({
                    type: 'scenario_finished',
                    runId: 'logs-1',
                    scenarioId: scId,
                    status: 'passed',
                    durationMs: 5,
                    endTime: 2105 + i * 10
                });
            }

            const budget = store.getMemoryBudgetSnapshot();
            assert.ok(
                budget.retainedBytes <= budget.maxTotalRetainedBytes,
                `Aggregate retained bytes (${budget.retainedBytes}) must remain <= global budget (${budget.maxTotalRetainedBytes})`
            );
            assert.ok(budget.truncatedBuffers > 0, 'Verbose logs must be marked truncated under budget pressure');
            assert.strictEqual(budget.memoryPressureActive, true);

            const run = store.getRun('logs-1')!;
            // Active run statuses, counts, and error details remain 100% intact
            const counts = computeExecutionCounts(run);
            assert.strictEqual(counts.total, 11);
            assert.strictEqual(counts.failed, 1);
            assert.strictEqual(counts.passed, 10);
            const failedSc = run.scenarios.find(s => s.id === 'logs-1#sc:fail')!;
            assert.strictEqual(failedSc.error?.message, 'AssertionError: payment gateway returned 502');
            assert.strictEqual(failedSc.steps[0].error?.exceptionType, 'AssertionError');
            assert.strictEqual(run.outputTruncated, true);
            assert.ok((run.outputOmittedChars ?? 0) > 0);
        } finally {
            store.dispose();
        }
    });

    test('Huge single message: multi-megabyte log and oversized error truncate visibly within caps', () => {
        const store = new ExecutionResultStore({
            maxRunOutputChars: 1024,
            maxScenarioOutputChars: 512,
            maxStepOutputChars: 256,
            maxErrorTextChars: 512,
            maxTotalRetainedBytes: 32 * 1024
        });
        try {
            startRun(store, 'huge-1', 'Huge Message Run', 3000);
            addScenario(store, 'huge-1', 'huge-1#sc:1', 'Huge payload scenario', 3010);

            // Huge 1 MB single output chunk
            const hugeChunk = 'A'.repeat(1_000_000);
            store.applyEvent({
                type: 'output_appended',
                runId: 'huge-1',
                scenarioId: 'huge-1#sc:1',
                text: hugeChunk
            });
            // Subsequent chunk after truncation must track omittedChars without growing buffer
            store.applyEvent({
                type: 'output_appended',
                runId: 'huge-1',
                scenarioId: 'huge-1#sc:1',
                text: 'B'.repeat(50_000)
            });

            // Huge step output and huge error payload
            store.applyEvent({
                type: 'step_finished',
                runId: 'huge-1',
                scenarioId: 'huge-1#sc:1',
                stepId: 'huge-1#step:1',
                index: 0,
                keyword: 'Then',
                text: 'payload matches',
                status: 'failed',
                durationMs: 15,
                output: 'S'.repeat(200_000),
                error: {
                    message: 'AssertionError: ' + 'M'.repeat(100_000),
                    stackTrace: 'Traceback:\n' + 'T'.repeat(100_000),
                    exceptionType: 'AssertionError'
                }
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'huge-1',
                scenarioId: 'huge-1#sc:1',
                status: 'failed',
                durationMs: 15,
                endTime: 3025
            });
            store.applyEvent({ type: 'run_finished', runId: 'huge-1', timestamp: 3030 });

            const run = store.getRun('huge-1')!;
            assert.strictEqual(run.outputTruncated, true);
            assert.ok(run.output.length <= 1024, `Run output exceeded cap: ${run.output.length}`);
            assert.ok(run.output.includes('truncated to fit execution memory budget'));
            assert.ok((run.outputOmittedChars ?? 0) > 1_000_000);

            const sc = run.scenarios[0];
            assert.strictEqual(sc.outputTruncated, true);
            assert.ok(sc.output.length <= 512, `Scenario output exceeded cap: ${sc.output.length}`);
            assert.ok(sc.output.includes('truncated to fit execution memory budget'));

            const step = sc.steps[0];
            assert.strictEqual(step.outputTruncated, true);
            assert.ok((step.output?.length ?? 0) <= 256);
            assert.strictEqual(step.error?.truncated, true);
            assert.ok((step.error?.message.length ?? 0) <= 512);
            assert.ok((step.error?.stackTrace?.length ?? 0) <= 512);
            assert.ok(step.error?.message.includes('error truncated to fit execution memory budget'));

            // Inspector HTML renders truncation notices cleanly
            store.setShowOutput(true);
            const snap = buildInspectorSnapshot(store);
            const html = getExecutionInspectorHtml({
                nonce: 'budget-nonce',
                cspSource: 'vscode-webview://test',
                initialSnapshot: snap
            });
            assert.ok(html.includes('Output truncated to preserve memory'));
            assert.ok(html.includes('Error truncated to fit memory budget'));
        } finally {
            store.dispose();
        }
    });

    test('Concurrent runs: active runs are never evicted under memory pressure and remain accurate', () => {
        const store = new ExecutionResultStore({
            maxCompletedRuns: 5,
            maxRunOutputChars: 3000,
            maxScenarioOutputChars: 1500,
            maxTotalRetainedBytes: 8_000,
            maxTotalRetainedRecords: 200
        });
        try {
            // Seed a completed historical run first
            startRun(store, 'hist-old', 'Completed Old Run', 1000);
            addScenario(store, 'hist-old', 'hist-old#sc:1', 'Old scenario', 1010);
            store.applyEvent({
                type: 'output_appended',
                runId: 'hist-old',
                scenarioId: 'hist-old#sc:1',
                text: 'H'.repeat(1500)
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'hist-old',
                scenarioId: 'hist-old#sc:1',
                status: 'passed',
                durationMs: 10,
                endTime: 1020
            });
            store.applyEvent({ type: 'run_finished', runId: 'hist-old', timestamp: 1030 });

            // Start two concurrent active runs that together push past the global byte budget
            startRun(store, 'active-A', 'Concurrent A', 2000);
            startRun(store, 'active-B', 'Concurrent B', 2005);
            addScenario(store, 'active-A', 'active-A#sc:1', 'Active A case', 2010);
            addScenario(store, 'active-B', 'active-B#sc:1', 'Active B case', 2015);

            store.applyEvent({
                type: 'output_appended',
                runId: 'active-A',
                scenarioId: 'active-A#sc:1',
                text: 'A'.repeat(2500)
            });
            store.applyEvent({
                type: 'output_appended',
                runId: 'active-B',
                scenarioId: 'active-B#sc:1',
                text: 'B'.repeat(2500)
            });

            // Completed run must be evicted first, while BOTH concurrent active runs survive!
            assert.strictEqual(store.getRun('hist-old'), undefined, 'Oldest completed run must be evicted under budget pressure');
            assert.ok(store.getRun('active-A'), 'Concurrent active run A must never be evicted');
            assert.ok(store.getRun('active-B'), 'Concurrent active run B must never be evicted');

            const midBudget = store.getMemoryBudgetSnapshot();
            assert.strictEqual(midBudget.activeRuns, 2);
            assert.ok(midBudget.evictedCompletedRuns >= 1);
            assert.ok(
                midBudget.retainedBytes <= midBudget.maxTotalRetainedBytes,
                `Concurrent runs exceeded global byte cap: ${midBudget.retainedBytes} > ${midBudget.maxTotalRetainedBytes}`
            );

            // Both active runs still finish cleanly with accurate terminal outcomes
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'active-A',
                scenarioId: 'active-A#sc:1',
                status: 'passed',
                durationMs: 50,
                endTime: 2060
            });
            store.applyEvent({ type: 'run_finished', runId: 'active-A', timestamp: 2070 });

            store.applyEvent({
                type: 'scenario_finished',
                runId: 'active-B',
                scenarioId: 'active-B#sc:1',
                status: 'failed',
                durationMs: 60,
                endTime: 2075,
                error: { message: 'Concurrent B assertion failed', exceptionType: 'AssertionError' }
            });
            store.applyEvent({ type: 'run_finished', runId: 'active-B', timestamp: 2080 });

            assert.strictEqual(store.getRun('active-B')?.status, 'failed');
            assert.strictEqual(store.getRun('active-B')?.scenarios[0].error?.message, 'Concurrent B assertion failed');
        } finally {
            store.dispose();
        }
    });

    test('History eviction: deterministic oldest-first eviction under byte and record caps updates selection cleanly', () => {
        const store = new ExecutionResultStore({
            maxCompletedRuns: 10, // Count limit intentionally higher than byte/record budget
            maxRunOutputChars: 1000,
            maxScenarioOutputChars: 500,
            maxTotalRetainedBytes: 9_000,
            maxTotalRetainedRecords: 14
        });
        try {
            // Create 5 completed runs (each with 2 scenarios + 2 steps = 4 records -> 5*4 = 20 > 14 record budget)
            for (let r = 1; r <= 5; r++) {
                const runId = `hist-${r}`;
                startRun(store, runId, `Run ${r}`, r * 1000);
                if (r === 1) {
                    store.selectRun(runId); // Select oldest run to verify safe selection recovery upon eviction
                }
                for (let s = 1; s <= 2; s++) {
                    const scId = `${runId}#sc:${s}`;
                    addScenario(store, runId, scId, `Scenario ${r}.${s}`, r * 1000 + s * 10);
                    store.applyEvent({
                        type: 'step_finished',
                        runId,
                        scenarioId: scId,
                        stepId: `${scId}#st:1`,
                        index: 0,
                        keyword: 'Given',
                        text: `step ${r}.${s}`,
                        status: 'passed',
                        durationMs: 5
                    });
                    store.applyEvent({
                        type: 'scenario_finished',
                        runId,
                        scenarioId: scId,
                        status: 'passed',
                        durationMs: 5,
                        endTime: r * 1000 + s * 10 + 5
                    });
                }
                store.applyEvent({
                    type: 'output_appended',
                    runId,
                    text: `RUN_${r}_`.repeat(120)
                });
                store.applyEvent({ type: 'run_finished', runId, timestamp: r * 1000 + 500 });
            }

            const budget = store.getMemoryBudgetSnapshot();
            assert.ok(budget.retainedBytes <= budget.maxTotalRetainedBytes);
            assert.ok(budget.retainedRecords <= budget.maxTotalRetainedRecords);
            assert.ok(budget.evictedCompletedRuns >= 2, `Expected deterministic oldest-run evictions, got ${budget.evictedCompletedRuns}`);

            // Oldest run (hist-1) must be evicted; newest run (hist-5) must remain retained
            assert.strictEqual(store.getRun('hist-1'), undefined);
            assert.ok(store.getRun('hist-5'));

            // Selection must never point to an evicted run
            const selection = store.getSelection();
            assert.ok(selection.runId && store.getRun(selection.runId), 'Selection must recover to a retained run after eviction');
            assert.notStrictEqual(selection.runId, 'hist-1');

            // Failure path: late events targeting an evicted run are ignored cleanly without corrupting budget or store state
            const beforeCount = store.getAllRuns().length;
            store.applyEvent({ type: 'output_appended', runId: 'hist-1', text: 'late output for evicted run' });
            store.applyEvent({ type: 'run_errored', runId: 'hist-1', timestamp: 99999, error: { message: 'late error' } });
            assert.strictEqual(store.getAllRuns().length, beforeCount);
            assert.strictEqual(store.getRun('hist-1'), undefined);
        } finally {
            store.dispose();
        }
    });

    test('Late diagnostic errors are redacted, bounded under maxErrorTextChars, and normalizer retention accounts for finalizedOutcomes', () => {
        const store = new ExecutionResultStore({
            maxCompletedRuns: 5,
            maxErrorTextChars: 512,
            maxTotalRetainedBytes: 16_000,
            maxTotalRetainedRecords: 200
        });
        const normalizer = new PytestBddEventNormalizer({ runId: 'norm-ret-1' });
        try {
            startRun(store, 'late-cap-1', 'Late Cap Run', 1000);
            addScenario(store, 'late-cap-1', 'late-cap-1#sc:1', 'Scenario 1', 1010);
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'late-cap-1',
                scenarioId: 'late-cap-1#sc:1',
                status: 'cancelled',
                endTime: 1020
            });
            store.applyEvent({ type: 'run_cancelled', runId: 'late-cap-1', timestamp: 1030 });

            // Send huge late error with secret sentinel after terminal run
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'late-cap-1',
                scenarioId: 'late-cap-1#sc:1',
                status: 'errored',
                endTime: 1040,
                error: {
                    message: 'Authorization: Bearer SuperSecretLateToken999 ' + 'X'.repeat(50_000),
                    stackTrace: 'T'.repeat(50_000)
                }
            });

            const run = store.getRun('late-cap-1')!;
            assert.ok(run.lateDiagnostics && run.lateDiagnostics.length === 1);
            const lateErr = run.lateDiagnostics[0].error!;
            assert.ok(lateErr, 'Expected late diagnostic error to be retained');
            assert.strictEqual(lateErr.truncated, true, 'Oversized late diagnostic error must be visibly truncated');
            assert.ok(lateErr.message.length <= 600, `Late error message exceeded cap: ${lateErr.message.length}`);
            assert.strictEqual(lateErr.message.includes('SuperSecretLateToken999'), false, 'Late error must be redacted');
            const budget = store.getMemoryBudgetSnapshot();
            assert.ok(budget.retainedBytes <= budget.maxTotalRetainedBytes, `Retained bytes (${budget.retainedBytes}) must stay within budget (${budget.maxTotalRetainedBytes})`);

            // PytestBddEventNormalizer.getRetentionMetrics must account for finalizedOutcomes error payload bytes
            const hugeFailStack = 'Traceback line\n'.repeat(400);
            normalizer.feedChunk(
                JSON.stringify({
                    schemaVersion: 1,
                    seq: 1,
                    ts: 1,
                    event: 'session_start',
                    data: {}
                }) + '\n' +
                JSON.stringify({
                    schemaVersion: 1,
                    seq: 2,
                    ts: 2,
                    event: 'phase_report',
                    data: {
                        nodeid: 'tests/test_big.py::test_fail',
                        when: 'call',
                        outcome: 'failed',
                        durationSec: 0.01,
                        isBdd: true,
                        error: {
                            message: 'AssertionError: failed',
                            traceback: hugeFailStack
                        }
                    }
                }) + '\n' +
                JSON.stringify({
                    schemaVersion: 1,
                    seq: 3,
                    ts: 3,
                    event: 'phase_report',
                    data: {
                        nodeid: 'tests/test_big.py::test_fail',
                        when: 'teardown',
                        outcome: 'passed',
                        durationSec: 0.001,
                        isBdd: true
                    }
                }) + '\n'
            );
            const metrics = normalizer.getRetentionMetrics();
            assert.strictEqual(metrics.finalizedTrackers, 1);
            assert.ok(
                metrics.estimatedActiveBytes > hugeFailStack.length,
                `Expected finalizedOutcomes bytes to be reflected in estimatedActiveBytes, got ${metrics.estimatedActiveBytes}`
            );
        } finally {
            normalizer.dispose();
            store.dispose();
        }
    });
});
