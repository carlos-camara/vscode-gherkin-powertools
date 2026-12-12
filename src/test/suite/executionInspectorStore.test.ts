import * as assert from 'assert';
import {
    computeCumulativeStepCosts,
    computeExecutionCounts,
    computeFailureClusters,
    computeFeatureBreakdown,
    computePerformanceSummary,
    computeRunComparisonDelta,
    computeTagBreakdown,
    createDefaultCapabilities,
    extractErrorHeadline,
    extractExceptionType,
    extractStackTraceLocations,
    extractStructuredAssertionDiff,
    formatDurationMs,
    formatExecutionSummaryMarkdown,
    normalizeStatus,
    stripAnsi
} from '../../executionInspector/models';
import { ExecutionResultStore } from '../../executionInspector/store';
import { BEHAVE_CAPABILITIES, BehaveEventNormalizer } from '../../executionInspector/behaveAdapter';

suite('Execution Inspector Store & Models Test Suite', () => {
    let store: ExecutionResultStore;

    setup(() => {
        store = new ExecutionResultStore({ maxCompletedRuns: 5 });
    });

    teardown(() => {
        store.dispose();
    });

    test('Normalizes framework statuses accurately across variants', () => {
        assert.strictEqual(normalizeStatus('passed'), 'passed');
        assert.strictEqual(normalizeStatus('FAIL'), 'failed');
        assert.strictEqual(normalizeStatus('hook_error'), 'errored');
        assert.strictEqual(normalizeStatus('untested'), 'skipped');
        assert.strictEqual(normalizeStatus('canceled'), 'cancelled');
        assert.strictEqual(normalizeStatus('undefined'), 'undefined');
        assert.strictEqual(normalizeStatus('ambiguous'), 'ambiguous');
        assert.strictEqual(normalizeStatus('queued'), 'pending');
    });

    test('Formats duration and distinguishes unavailable timing from zero', () => {
        assert.strictEqual(formatDurationMs(undefined), '—');
        assert.strictEqual(formatDurationMs(Number.NaN), '—');
        assert.strictEqual(formatDurationMs(0), '0ms');
        assert.strictEqual(formatDurationMs(42), '42ms');
        assert.strictEqual(formatDurationMs(1850), '1.85s');
        assert.strictEqual(formatDurationMs(168000), '2m 48s');
    });

    test('Extracts structured assertion diffs conservatively without fabricating values', () => {
        const diff1 = extractStructuredAssertionDiff('AssertionError: 500 != 201');
        assert.deepStrictEqual(diff1, { actual: '500', expected: '201' });

        const diff2 = extractStructuredAssertionDiff('Expected: "active"\nActual: "suspended"');
        assert.deepStrictEqual(diff2, { expected: '"active"', actual: '"suspended"' });

        const ambiguous = extractStructuredAssertionDiff('Something went wrong during checkout');
        assert.strictEqual(ambiguous, undefined);

        assert.strictEqual(extractExceptionType('Traceback...\nValueError: invalid token'), 'ValueError');
    });

    test('Parses Python and JS stack trace file locations', () => {
        const trace = [
            'Traceback (most recent call last):',
            '  File "features/steps/auth_steps.py", line 42, in step_impl',
            '    assert status == 201',
            'AssertionError: 500 != 201'
        ].join('\n');
        const locs = extractStackTraceLocations(trace);
        assert.strictEqual(locs.length, 1);
        assert.strictEqual(locs[0].filePath, 'features/steps/auth_steps.py');
        assert.strictEqual(locs[0].line, 42);
    });

    test('Tracks framework-independent synthetic lifecycle (pytest-bdd) with accurate counters', () => {
        const caps = createDefaultCapabilities({
            scenarioStatus: true,
            stepStatus: true,
            stepDurations: true,
            stepTimestamps: false,
            debugging: false,
            outlineExampleGranularity: true
        });

        store.applyEvent({
            type: 'run_started',
            runId: 'pytest-run-1',
            name: 'Checkout Suite',
            framework: 'pytest-bdd',
            mode: 'run',
            workspaceId: 'ws://payments',
            workspaceName: 'payments',
            capabilities: caps,
            totalSelected: 3,
            timestamp: 1000
        });

        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'pytest-run-1',
            scenario: {
                id: 'sc-1',
                featureId: 'f-checkout',
                featureName: 'Checkout',
                scenarioId: 'sc-1',
                scenarioName: 'Pay with card',
                isOutlineExample: false,
                line: 4
            }
        });
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'pytest-run-1',
            scenario: {
                id: 'sc-2-row-1',
                featureId: 'f-checkout',
                featureName: 'Checkout',
                scenarioId: 'sc-2',
                scenarioName: 'Apply coupon',
                exampleId: 'sc-2-row-1',
                exampleLabel: 'code=SAVE10',
                isOutlineExample: true,
                line: 15
            }
        });
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'pytest-run-1',
            scenario: {
                id: 'sc-2-row-2',
                featureId: 'f-checkout',
                featureName: 'Checkout',
                scenarioId: 'sc-2',
                scenarioName: 'Apply coupon',
                exampleId: 'sc-2-row-2',
                exampleLabel: 'code=EXPIRED',
                isOutlineExample: true,
                line: 16
            }
        });

        // Complete scenario 1 (passed)
        store.applyEvent({ type: 'scenario_started', runId: 'pytest-run-1', scenarioId: 'sc-1', timestamp: 1010 });
        store.applyEvent({
            type: 'step_finished',
            runId: 'pytest-run-1',
            scenarioId: 'sc-1',
            stepId: 's1',
            keyword: 'Given',
            text: 'a cart with 1 item',
            status: 'passed',
            durationMs: 120
        });
        store.applyEvent({ type: 'scenario_finished', runId: 'pytest-run-1', scenarioId: 'sc-1', status: 'passed', durationMs: 150, endTime: 1160 });

        // Complete scenario 2 row 1 (failed)
        store.applyEvent({ type: 'scenario_started', runId: 'pytest-run-1', scenarioId: 'sc-2-row-1', timestamp: 1170 });
        store.applyEvent({
            type: 'step_finished',
            runId: 'pytest-run-1',
            scenarioId: 'sc-2-row-1',
            stepId: 's2',
            keyword: 'Then',
            text: 'discount is applied',
            status: 'failed',
            durationMs: 340,
            error: { message: 'AssertionError: 0 != 10', expected: '10', actual: '0' }
        });
        store.applyEvent({ type: 'scenario_finished', runId: 'pytest-run-1', scenarioId: 'sc-2-row-1', status: 'failed', durationMs: 360, endTime: 1530 });

        // Complete scenario 2 row 2 (skipped)
        store.applyEvent({ type: 'scenario_finished', runId: 'pytest-run-1', scenarioId: 'sc-2-row-2', status: 'skipped', endTime: 1540 });
        store.applyEvent({ type: 'run_finished', runId: 'pytest-run-1', timestamp: 1600 });

        const run = store.getRun('pytest-run-1')!;
        assert.strictEqual(run.status, 'failed');
        assert.strictEqual(run.durationMs, 600);

        const counts = computeExecutionCounts(run);
        assert.strictEqual(counts.totalSelected, 3);
        assert.strictEqual(counts.passed, 1);
        assert.strictEqual(counts.failed, 1);
        assert.strictEqual(counts.skipped, 1);
        assert.strictEqual(counts.completed, 3);
        assert.strictEqual(counts.progressPercent, 100);

        const perf = computePerformanceSummary(run);
        assert.strictEqual(perf.hasTimingData, true);
        assert.strictEqual(perf.wallClockDurationMs, 600);
        assert.strictEqual(perf.measuredScenarios, 2);
        assert.strictEqual(perf.slowestScenarios[0].scenarioId, 'sc-2-row-1');
        assert.strictEqual(perf.slowestSteps[0].stepId, 's2');
    });

    test('Handles cancellation, process errors, duplicate events, and out-of-order events', () => {
        store.applyEvent({
            type: 'run_started',
            runId: 'cancel-run',
            name: 'Regression',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'ws://a',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 2,
            timestamp: 2000
        });
        // Duplicate run_started must be ignored
        store.applyEvent({
            type: 'run_started',
            runId: 'cancel-run',
            name: 'Duplicate',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'ws://a',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 99,
            timestamp: 2001
        });
        assert.strictEqual(store.getRun('cancel-run')!.name, 'Regression');

        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'cancel-run',
            scenario: { id: 'a', featureId: 'f', featureName: 'F', scenarioId: 'a', scenarioName: 'A', isOutlineExample: false }
        });
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'cancel-run',
            scenario: { id: 'b', featureId: 'f', featureName: 'F', scenarioId: 'b', scenarioName: 'B', isOutlineExample: false }
        });
        store.applyEvent({ type: 'scenario_started', runId: 'cancel-run', scenarioId: 'a', timestamp: 2010 });
        store.applyEvent({ type: 'scenario_finished', runId: 'cancel-run', scenarioId: 'a', status: 'passed', durationMs: 50, endTime: 2060 });
        // Out-of-order late scenario_started for finished scenario must be ignored
        store.applyEvent({ type: 'scenario_started', runId: 'cancel-run', scenarioId: 'a', timestamp: 2070 });
        assert.strictEqual(store.getRun('cancel-run')!.scenarios[0].status, 'passed');

        store.applyEvent({ type: 'scenario_started', runId: 'cancel-run', scenarioId: 'b', timestamp: 2080 });
        store.applyEvent({ type: 'run_cancelled', runId: 'cancel-run', timestamp: 2200 });

        const run = store.getRun('cancel-run')!;
        assert.strictEqual(run.status, 'cancelled');
        assert.strictEqual(run.scenarios[1].status, 'cancelled');
        const counts = computeExecutionCounts(run);
        assert.strictEqual(counts.passed, 1);
        assert.strictEqual(counts.cancelled, 1);
        assert.strictEqual(counts.completed, 2);

        // Process failure test
        store.applyEvent({
            type: 'run_started',
            runId: 'err-run',
            name: 'Broken env',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'ws://a',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 1,
            timestamp: 3000
        });
        store.applyEvent({
            type: 'run_errored',
            runId: 'err-run',
            error: { message: 'ModuleNotFoundError: No module named behave', isHookOrProcessError: true },
            timestamp: 3100
        });
        assert.strictEqual(store.getRun('err-run')!.status, 'errored');
        assert.ok(store.getRun('err-run')!.processError?.message.includes('ModuleNotFoundError'));
    });

    test('Isolates concurrent runs across multi-root workspaces and enforces bounded history', () => {
        // Start 2 concurrent runs in different workspaces
        store.applyEvent({
            type: 'run_started',
            runId: 'ws-a-active',
            name: 'WS A',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws-a',
            workspaceName: 'Workspace A',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 1,
            timestamp: 100
        });
        store.applyEvent({
            type: 'run_started',
            runId: 'ws-b-active',
            name: 'WS B',
            framework: 'Cucumber.js',
            mode: 'run',
            workspaceId: 'file:///ws-b',
            workspaceName: 'Workspace B',
            capabilities: createDefaultCapabilities(),
            totalSelected: 1,
            timestamp: 110
        });

        store.applyEvent({
            type: 'scenario_started',
            runId: 'ws-a-active',
            scenarioId: 's-a',
            featureName: 'Feature A',
            scenarioName: 'Scenario A',
            timestamp: 120
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'ws-b-active',
            scenarioId: 's-b',
            featureName: 'Feature B',
            scenarioName: 'Scenario B',
            timestamp: 125
        });

        assert.strictEqual(store.getRun('ws-a-active')!.scenarios.length, 1);
        assert.strictEqual(store.getRun('ws-b-active')!.scenarios.length, 1);
        assert.strictEqual(store.getRun('ws-a-active')!.scenarios[0].workspaceName, 'Workspace A');
        assert.strictEqual(store.getRun('ws-b-active')!.scenarios[0].workspaceName, 'Workspace B');

        // Add 7 completed runs — bounded store keeps max 5 completed PLUS both active runs
        for (let i = 1; i <= 7; i++) {
            const id = `done-${i}`;
            store.applyEvent({
                type: 'run_started',
                runId: id,
                name: `Run ${i}`,
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws-a',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 200 + i * 10
            });
            store.applyEvent({ type: 'run_finished', runId: id, status: 'passed', timestamp: 205 + i * 10 });
        }

        assert.strictEqual(store.getActiveRuns().length, 2, 'Active runs must never be evicted by history pruning');
        assert.strictEqual(store.getCompletedRuns().length, 5, 'Completed runs must be bounded to maxCompletedRuns');
        assert.strictEqual(store.getRun('done-1'), undefined);
        assert.ok(store.getRun('done-7'));

        // Clearing completed history must preserve active runs
        const removed = store.clearCompletedHistory();
        assert.strictEqual(removed, 5);
        assert.strictEqual(store.getActiveRuns().length, 2);
        assert.strictEqual(store.getCompletedRuns().length, 0);
    });

    test('Normalizes Behave VSCodeFormatter events cleanly and bounds large outputs', () => {
        const boundedStore = new ExecutionResultStore({ maxRunOutputChars: 1200, maxScenarioOutputChars: 600 });
        try {
            boundedStore.applyEvent({
                type: 'run_started',
                runId: 'behave-1',
                name: 'Auth feature',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });

            const normalizer = new BehaveEventNormalizer('behave-1');
            const resolve = () => ({
                id: 'file:///ws/auth.feature#scenario:5',
                testItemId: 'file:///ws/auth.feature#scenario:5',
                featureId: 'file:///ws/auth.feature#feature',
                featureName: 'Authentication',
                featureUri: 'file:///ws/auth.feature',
                scenarioId: 'file:///ws/auth.feature#scenario:5',
                scenarioName: 'Login fails on bad password',
                isOutlineExample: false,
                line: 5
            });

            const rawEvents = [
                { event: 'feature', data: { name: 'Authentication', filename: 'features/auth.feature', line: 1 } },
                { event: 'scenario', data: { name: 'Login fails on bad password', filename: 'features/auth.feature', line: 5 } },
                { event: 'step_start', data: { keyword: 'Given', name: 'a registered user', line: 6, impl_file: '/ws/steps/auth.py', impl_line: 14 } },
                { event: 'step', data: { keyword: 'Given', name: 'a registered user', line: 6, status: 'passed', duration: 0.12, impl_file: '/ws/steps/auth.py', impl_line: 14 } },
                { event: 'step_start', data: { keyword: 'Then', name: 'status is 401', line: 7 } },
                {
                    event: 'step',
                    data: {
                        keyword: 'Then',
                        name: 'status is 401',
                        line: 7,
                        status: 'failed',
                        duration: 0.25,
                        error_file: '/ws/steps/auth.py',
                        error_line: 33,
                        exception_type: 'AssertionError',
                        error_message: 'Step: status is 401\nTraceback (most recent call last):\n  File "/ws/steps/auth.py", line 33\nAssertionError: 500 != 401'
                    }
                },
                { event: 'scenario_result', data: { line: 5, status: 'failed' } }
            ];

            let clock = 1010;
            for (const raw of rawEvents) {
                clock += 20;
                for (const ev of normalizer.normalize(raw, resolve, clock)) {
                    boundedStore.applyEvent(ev);
                }
            }

            // Append large ANSI output beyond cap
            boundedStore.applyEvent({
                type: 'output_appended',
                runId: 'behave-1',
                scenarioId: 'file:///ws/auth.feature#scenario:5',
                text: '\x1b[31m' + 'x'.repeat(2000) + '\x1b[0m'
            });
            boundedStore.applyEvent({ type: 'run_finished', runId: 'behave-1', timestamp: 2000 });

            const run = boundedStore.getRun('behave-1')!;
            assert.strictEqual(run.status, 'failed');
            assert.strictEqual(run.outputTruncated, true);
            assert.ok(run.output.length <= 1200);
            assert.ok(!stripAnsi('\x1b[31mhi\x1b[0m').includes('\x1b'));

            const sc = run.scenarios[0];
            assert.strictEqual(sc.steps.length, 2);
            assert.strictEqual(sc.steps[0].keyword, 'Given');
            assert.strictEqual(sc.steps[0].durationMs, 120);
            assert.strictEqual(sc.steps[0].location?.uri, 'file:///ws/auth.feature');
            assert.strictEqual(sc.steps[0].implementationLocation?.line, 14);
            assert.strictEqual(sc.steps[0].implementationLocation?.displayPath, 'auth.py');
            assert.strictEqual(sc.steps[1].location?.uri, 'file:///ws/auth.feature');
            assert.strictEqual(sc.steps[1].status, 'failed');
            assert.strictEqual(sc.steps[1].error?.exceptionType, 'AssertionError');
            assert.strictEqual(sc.steps[1].error?.expected, '401');
            assert.strictEqual(sc.steps[1].error?.actual, '500');
            assert.strictEqual(sc.steps[1].error?.location?.line, 33);
        } finally {
            boundedStore.dispose();
        }
    });

    test('Handles missing timing gracefully without fabricating metrics', () => {
        store.applyEvent({
            type: 'run_started',
            runId: 'no-timing',
            name: 'Minimal Runner',
            framework: 'CustomBDD',
            mode: 'run',
            workspaceId: 'ws://1',
            capabilities: createDefaultCapabilities({ scenarioStatus: true, stepDurations: false }),
            totalSelected: 1,
            timestamp: 100
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'no-timing',
            scenarioId: 's1',
            featureName: 'F',
            scenarioName: 'S1'
        });
        store.applyEvent({
            type: 'step_finished',
            runId: 'no-timing',
            scenarioId: 's1',
            stepId: 'st1',
            text: 'step without timing',
            status: 'passed'
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'no-timing',
            scenarioId: 's1',
            status: 'passed'
        });

        const run = store.getRun('no-timing')!;
        const perf = computePerformanceSummary(run);
        assert.strictEqual(perf.hasTimingData, false);
        assert.strictEqual(perf.averageScenarioDurationMs, undefined);
        assert.strictEqual(run.scenarios[0].durationMs, undefined);
    });

    test('Scales efficiently across 10, 100, and 1,000 synthetic test cases', () => {
        for (const size of [10, 100, 1000]) {
            const perfStore = new ExecutionResultStore();
            const start = Date.now();
            const runId = `scale-${size}`;
            perfStore.applyEvent({
                type: 'run_started',
                runId,
                name: `Scale ${size}`,
                framework: 'SyntheticBDD',
                mode: 'run',
                workspaceId: 'ws://scale',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: size,
                timestamp: start
            });

            for (let i = 0; i < size; i++) {
                const scId = `sc-${i}`;
                const failed = i % 25 === 0 && i > 0;
                perfStore.applyEvent({
                    type: 'scenario_enqueued',
                    runId,
                    scenario: {
                        id: scId,
                        featureId: `feat-${i % 10}`,
                        featureName: `Feature ${i % 10}`,
                        scenarioId: `outline-${Math.floor(i / 5)}`,
                        scenarioName: `Scenario ${Math.floor(i / 5)}`,
                        exampleId: scId,
                        exampleLabel: `row=${i}`,
                        isOutlineExample: true,
                        line: i + 5
                    }
                });
                perfStore.applyEvent({ type: 'scenario_started', runId, scenarioId: scId, timestamp: start + i });
                perfStore.applyEvent({
                    type: 'step_finished',
                    runId,
                    scenarioId: scId,
                    stepId: `${scId}-st1`,
                    keyword: 'Given',
                    text: 'precondition holds',
                    status: 'passed',
                    durationMs: (i % 50) + 1
                });
                perfStore.applyEvent({
                    type: 'step_finished',
                    runId,
                    scenarioId: scId,
                    stepId: `${scId}-st2`,
                    keyword: 'Then',
                    text: 'result is verified',
                    status: failed ? 'failed' : 'passed',
                    durationMs: (i % 80) + 5,
                    error: failed ? { message: `Failure in case ${i}` } : undefined
                });
                perfStore.applyEvent({
                    type: 'scenario_finished',
                    runId,
                    scenarioId: scId,
                    status: failed ? 'failed' : 'passed',
                    durationMs: (i % 130) + 6,
                    endTime: start + i + 10
                });
            }
            perfStore.applyEvent({ type: 'run_finished', runId, timestamp: Date.now() });

            const run = perfStore.getRun(runId)!;
            const counts = computeExecutionCounts(run);
            const perf = computePerformanceSummary(run);
            const elapsed = Date.now() - start;

            assert.strictEqual(counts.totalSelected, size);
            assert.strictEqual(counts.completed, size);
            assert.strictEqual(counts.progressPercent, 100);
            assert.strictEqual(perf.measuredScenarios, size);
            assert.ok(elapsed < 2500, `Expected ${size} test cases to ingest in <2500ms, took ${elapsed}ms`);
            perfStore.dispose();
        }
    });

    test('Computes P50/P95 percentiles, feature breakdown, failure clusters, in-session deltas, and Markdown summary', () => {
        // Run 1 (baseline): A passes, B fails, C passes
        store.applyEvent({
            type: 'run_started',
            runId: 'delta-r1',
            name: 'Suite',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'ws://delta',
            workspaceName: 'delta',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 3,
            timestamp: 1000
        });
        for (const [id, feat, name, status, dur] of [
            ['s-a', 'Auth', 'Login', 'passed', 100],
            ['s-b', 'Checkout', 'Pay card', 'failed', 400],
            ['s-c', 'Checkout', 'Apply promo', 'passed', 200]
        ] as const) {
            store.applyEvent({ type: 'scenario_started', runId: 'delta-r1', scenarioId: id, featureId: feat, featureName: feat, scenarioName: name, timestamp: 1010 });
            store.applyEvent({ type: 'scenario_finished', runId: 'delta-r1', scenarioId: id, status, durationMs: dur, endTime: 1010 + dur });
        }
        store.applyEvent({ type: 'run_finished', runId: 'delta-r1', timestamp: 2200 });

        // Run 2: A regresses (fails with 500), B is fixed (passes), C regresses with same 500 root cause
        store.applyEvent({
            type: 'run_started',
            runId: 'delta-r2',
            name: 'Suite',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'ws://delta',
            workspaceName: 'delta',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 3,
            timestamp: 3000
        });
        store.applyEvent({ type: 'scenario_started', runId: 'delta-r2', scenarioId: 's-a2', featureId: 'Auth', featureName: 'Auth', scenarioName: 'Login', timestamp: 3010 });
        store.applyEvent({
            type: 'step_finished',
            runId: 'delta-r2',
            scenarioId: 's-a2',
            stepId: 'st-a',
            keyword: 'Then',
            text: 'status is 200',
            status: 'failed',
            durationMs: 120,
            error: { message: 'AssertionError: 500 != 200', exceptionType: 'AssertionError' }
        });
        store.applyEvent({ type: 'scenario_finished', runId: 'delta-r2', scenarioId: 's-a2', status: 'failed', durationMs: 120, endTime: 3130 });

        store.applyEvent({ type: 'scenario_started', runId: 'delta-r2', scenarioId: 's-b2', featureId: 'Checkout', featureName: 'Checkout', scenarioName: 'Pay card', timestamp: 3140 });
        store.applyEvent({ type: 'step_finished', runId: 'delta-r2', scenarioId: 's-b2', stepId: 'st-b', keyword: 'When', text: 'I pay', status: 'passed', durationMs: 500 });
        store.applyEvent({ type: 'scenario_finished', runId: 'delta-r2', scenarioId: 's-b2', status: 'passed', durationMs: 500, endTime: 3640 });

        store.applyEvent({ type: 'scenario_started', runId: 'delta-r2', scenarioId: 's-c2', featureId: 'Checkout', featureName: 'Checkout', scenarioName: 'Apply promo', timestamp: 3650 });
        store.applyEvent({
            type: 'step_finished',
            runId: 'delta-r2',
            scenarioId: 's-c2',
            stepId: 'st-c',
            keyword: 'Then',
            text: 'status is 200',
            status: 'failed',
            durationMs: 80,
            error: { message: 'AssertionError: 500 != 200', exceptionType: 'AssertionError' }
        });
        store.applyEvent({ type: 'scenario_finished', runId: 'delta-r2', scenarioId: 's-c2', status: 'failed', durationMs: 80, endTime: 3730 });
        store.applyEvent({ type: 'run_finished', runId: 'delta-r2', timestamp: 3800 });

        const r2 = store.getRun('delta-r2')!;
        const prev = store.getPreviousCompletedRun('delta-r2');
        assert.strictEqual(prev?.id, 'delta-r1');

        const perf = computePerformanceSummary(r2);
        assert.strictEqual(perf.minScenarioDurationMs, 80);
        assert.strictEqual(perf.medianScenarioDurationMs, 120);
        assert.strictEqual(perf.p95ScenarioDurationMs, 500);
        assert.strictEqual(perf.maxScenarioDurationMs, 500);
        assert.ok(perf.slowestStepSharePercent && perf.slowestStepSharePercent > 70);

        const features = computeFeatureBreakdown(r2);
        assert.strictEqual(features.length, 2);
        assert.strictEqual(features[0].failed, 1);

        const clusters = computeFailureClusters(r2);
        assert.strictEqual(clusters.length, 1, 'Both identical 500 failures should cluster into 1 root-cause group');
        assert.strictEqual(clusters[0].count, 2);

        const delta = computeRunComparisonDelta(r2, prev)!;
        assert.strictEqual(delta.regressionScenarioIds.length, 2);
        assert.strictEqual(delta.fixedScenarioIds.length, 1);
        assert.strictEqual(delta.durationDeltaMs, 800 - 1200);

        const md = formatExecutionSummaryMarkdown(r2, delta);
        assert.ok(md.includes('Gherkin Execution Summary'));
        assert.ok(md.includes('2 new regression(s)'));
        assert.ok(md.includes('1 fixed'));
        assert.ok(md.includes('(2×)'));
    });

    test('Computes cumulative step costs and per-tag health breakdown accurately', () => {
        store.applyEvent({
            type: 'run_started',
            runId: 'tag-cum-run',
            name: 'Tagged Suite',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'ws://tags',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 2,
            timestamp: 1000
        });
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'tag-cum-run',
            scenario: {
                id: 't1',
                featureId: 'f1',
                featureName: 'Payments',
                scenarioId: 't1',
                scenarioName: 'Card charge',
                isOutlineExample: false,
                tags: ['@smoke', '@payments']
            }
        });
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'tag-cum-run',
            scenario: {
                id: 't2',
                featureId: 'f1',
                featureName: 'Payments',
                scenarioId: 't2',
                scenarioName: 'Refund',
                isOutlineExample: false,
                tags: ['@payments']
            }
        });

        // Shared expensive step called twice
        store.applyEvent({ type: 'step_finished', runId: 'tag-cum-run', scenarioId: 't1', stepId: 'a1', keyword: 'Given', text: 'I am authenticated', status: 'passed', durationMs: 300 });
        store.applyEvent({ type: 'step_finished', runId: 'tag-cum-run', scenarioId: 't1', stepId: 'a2', keyword: 'Then', text: 'charge succeeds', status: 'passed', durationMs: 100 });
        store.applyEvent({ type: 'scenario_finished', runId: 'tag-cum-run', scenarioId: 't1', status: 'passed', durationMs: 400, endTime: 1400 });

        store.applyEvent({ type: 'step_finished', runId: 'tag-cum-run', scenarioId: 't2', stepId: 'b1', keyword: 'Given', text: 'I am authenticated', status: 'passed', durationMs: 400 });
        store.applyEvent({ type: 'step_finished', runId: 'tag-cum-run', scenarioId: 't2', stepId: 'b2', keyword: 'Then', text: 'refund succeeds', status: 'failed', durationMs: 200 });
        store.applyEvent({ type: 'scenario_finished', runId: 'tag-cum-run', scenarioId: 't2', status: 'failed', durationMs: 600, endTime: 2000 });
        store.applyEvent({ type: 'run_finished', runId: 'tag-cum-run', timestamp: 2050 });

        const run = store.getRun('tag-cum-run')!;
        const cum = computeCumulativeStepCosts(run);
        assert.strictEqual(cum[0].stepText, 'Given I am authenticated');
        assert.strictEqual(cum[0].callCount, 2);
        assert.strictEqual(cum[0].totalDurationMs, 700);
        assert.strictEqual(cum[0].averageDurationMs, 350);
        assert.strictEqual(cum[0].sharePercent, 70);

        const tags = computeTagBreakdown(run);
        assert.strictEqual(tags.length, 2);
        assert.strictEqual(tags[0].tag, '@payments');
        assert.strictEqual(tags[0].failed, 1);
        assert.strictEqual(tags[0].passed, 1);
        assert.strictEqual(tags[0].passRatePercent, 50);
        assert.strictEqual(tags[1].tag, '@smoke');
        assert.strictEqual(tags[1].passRatePercent, 100);
    });

    test('extractErrorHeadline skips Step: prefixes and Python tracebacks to surface real exceptions', () => {
        const pyTrace = [
            'Step: the user triggers a simulated checkout failure',
            'Traceback (most recent call last):',
            '  File "features/steps/checkout.py", line 42, in step_impl',
            '    raise RuntimeError("Gateway timeout 504")',
            'RuntimeError: Gateway timeout 504'
        ].join('\n');
        assert.strictEqual(
            extractErrorHeadline({ message: pyTrace, exceptionType: 'RuntimeError' }),
            'RuntimeError: Gateway timeout 504'
        );

        assert.strictEqual(
            extractErrorHeadline({ message: 'Step: payment settles\nASSERT FAILED: Expected 201, got 500' }),
            'ASSERT FAILED: Expected 201, got 500'
        );

        assert.strictEqual(
            extractErrorHeadline({ message: 'Step: only step prefix', exceptionType: 'AssertionError' }),
            'AssertionError'
        );
    });

    test('Multi-feature run with a single errored feature finishes as failed with zero pending scenarios', () => {
        store.applyEvent({
            type: 'run_started',
            runId: 'multi-feat',
            name: '3 test cases',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'ws://multi',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 3,
            timestamp: 1000
        });
        for (const [id, feat, name] of [
            ['s1', 'Good Feature', 'Passes'],
            ['s2', 'Broken Feature', 'Syntax error target'],
            ['s3', 'Skipped Feature', 'Unreached']
        ]) {
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'multi-feat',
                scenario: { id, featureId: feat, featureName: feat, scenarioId: id, scenarioName: name, isOutlineExample: false }
            });
        }

        store.applyEvent({ type: 'scenario_finished', runId: 'multi-feat', scenarioId: 's1', status: 'passed', durationMs: 25, endTime: 1050 });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'multi-feat',
            scenarioId: 's2',
            status: 'errored',
            endTime: 1090,
            error: { message: 'ParserError: malformed feature', isHookOrProcessError: true }
        });
        store.applyEvent({ type: 'run_finished', runId: 'multi-feat', timestamp: 1120 });

        const run = store.getRun('multi-feat')!;
        assert.strictEqual(run.status, 'failed');
        const counts = computeExecutionCounts(run);
        assert.strictEqual(counts.passed, 1);
        assert.strictEqual(counts.errored, 1);
        assert.strictEqual(counts.skipped, 1);
        assert.strictEqual(counts.pending, 0);
    });

    test('Preserves runner-reported skipReason on skipped scenarios', () => {
        store.applyEvent({
            type: 'run_started',
            runId: 'skip-reason-run',
            name: 'Skip test',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'ws://skip',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 1,
            timestamp: 1000
        });
        const normalizer = new BehaveEventNormalizer('skip-reason-run');
        const resolve = () => ({
            id: 'sc-skip',
            featureId: 'f1',
            featureName: 'Payments',
            featureUri: 'file:///ws/payments.feature',
            scenarioId: 'sc-skip',
            scenarioName: 'Card gateway sandbox',
            isOutlineExample: false,
            line: 10
        });
        for (const raw of [
            { event: 'scenario', data: { name: 'Card gateway sandbox', line: 10 } },
            { event: 'scenario_result', data: { line: 10, status: 'skipped', skip_reason: 'Disabled in CI without sandbox token' } }
        ]) {
            for (const ev of normalizer.normalize(raw, resolve, 1050)) {
                store.applyEvent(ev);
            }
        }
        store.applyEvent({ type: 'run_finished', runId: 'skip-reason-run', timestamp: 1100 });
        const sc = store.getRun('skip-reason-run')!.scenarios[0];
        assert.strictEqual(sc.status, 'skipped');
        assert.strictEqual(sc.skipReason, 'Disabled in CI without sandbox token');
    });
});
