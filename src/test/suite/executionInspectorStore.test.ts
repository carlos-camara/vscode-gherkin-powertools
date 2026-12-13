import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    EXECUTION_FINGERPRINT_VERSION,
    FAILURE_FINGERPRINT_VERSION,
    LEGAL_RUN_TRANSITIONS,
    LEGAL_SCENARIO_TRANSITIONS,
    LEGAL_STEP_TRANSITIONS,
    aggregateTimingProvenance,
    assessHistoricalSourceFreshness,
    buildAllScenarioOutlineResults,
    buildExecutionFingerprint,
    buildFailureSignature,
    buildScenarioOutlineResults,
    canTransitionRunStatus,
    canTransitionScenarioStatus,
    canTransitionStepStatus,
    classifyExecutionStatus,
    computeCumulativeStepCosts,
    computeExecutionAvailability,
    computeExecutionCounts,
    computeFailureClusters,
    computeFeatureBreakdown,
    computeObservedElapsedMs,
    computePassRatePercent,
    computePerformanceSummary,
    computeRunComparisonDelta,
    computeTagBreakdown,
    createDefaultCapabilities,
    extractErrorHeadline,
    extractExceptionType,
    extractSafeSelectionFilters,
    extractStackTraceLocations,
    extractStructuredAssertionDiff,
    formatDurationMs,
    formatExecutionFingerprintSummary,
    formatExecutionSummaryMarkdown,
    formatTimingProvenanceLabel,
    getExecutableLeafScenarios,
    getScenarioComparisonKey,
    isTerminalRunStatus,
    isTerminalScenarioStatus,
    isTerminalStepStatus,
    normalizeStatus,
    normalizeVolatileFailureTokens,
    redactSensitiveFailureText,
    resolveStepImplementationIdentity,
    sanitizeDurationMs,
    sanitizeExecutionError,
    sanitizeSafeProfileIdentifier,
    stripAnsi
} from '../../executionInspector/models';
import { captureExecutionFingerprint, captureWorkspaceGitState } from '../../executionInspector/fingerprint';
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

    test('Normalizes framework statuses accurately across variants and distinguishes skipped, not_executed, and unknown', () => {
        assert.strictEqual(normalizeStatus('passed'), 'passed');
        assert.strictEqual(normalizeStatus('FAIL'), 'failed');
        assert.strictEqual(normalizeStatus('hook_error'), 'errored');
        assert.strictEqual(normalizeStatus('skipped'), 'skipped');
        assert.strictEqual(normalizeStatus('untested'), 'not_executed');
        assert.strictEqual(normalizeStatus('not_executed'), 'not_executed');
        assert.strictEqual(normalizeStatus('unreached'), 'not_executed');
        assert.strictEqual(normalizeStatus('canceled'), 'cancelled');
        assert.strictEqual(normalizeStatus('undefined'), 'undefined');
        assert.strictEqual(normalizeStatus('ambiguous'), 'ambiguous');
        assert.strictEqual(normalizeStatus('queued'), 'pending');
        assert.strictEqual(normalizeStatus('unrecognized_custom_state'), 'unknown');
        assert.strictEqual(normalizeStatus(''), 'unknown');
        assert.strictEqual(normalizeStatus(undefined), 'unknown');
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
        assert.strictEqual(counts.notExecuted, 1);
        assert.strictEqual(counts.skipped, 0);
        assert.strictEqual(counts.pending, 0);
        assert.strictEqual(counts.running, 0);
        assert.strictEqual(counts.completed, 3);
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

    test('Enforces legal state transition tables with strictly immutable terminal states', () => {
        // Non-terminal run transitions
        assert.strictEqual(canTransitionRunStatus('starting', 'running'), true);
        assert.strictEqual(canTransitionRunStatus('running', 'passed'), true);
        assert.strictEqual(canTransitionRunStatus('running', 'cancelled'), true);
        assert.strictEqual(canTransitionRunStatus('running', 'errored'), true);
        // Terminal runs have zero legal outgoing transitions
        for (const terminal of ['passed', 'failed', 'cancelled', 'errored'] as const) {
            assert.strictEqual(LEGAL_RUN_TRANSITIONS[terminal].length, 0);
            assert.strictEqual(canTransitionRunStatus(terminal, 'errored'), false);
            assert.strictEqual(canTransitionRunStatus(terminal, 'passed'), false);
        }
        // Terminal scenarios and steps have zero legal outgoing transitions
        for (const terminal of ['passed', 'failed', 'errored', 'skipped', 'not_executed', 'unknown', 'cancelled', 'undefined', 'ambiguous'] as const) {
            assert.strictEqual(LEGAL_SCENARIO_TRANSITIONS[terminal].length, 0);
            assert.strictEqual(LEGAL_STEP_TRANSITIONS[terminal].length, 0);
            assert.strictEqual(canTransitionScenarioStatus(terminal, 'running'), false);
            assert.strictEqual(canTransitionStepStatus(terminal, 'failed'), false);
        }
        assert.strictEqual(canTransitionScenarioStatus('pending', 'running'), true);
        assert.strictEqual(canTransitionScenarioStatus('pending', 'not_executed'), true);
        assert.strictEqual(canTransitionStepStatus('running', 'unknown'), true);
    });

    test('Cancel then late error preserves cancelled status, leaves zero active children, and records late diagnostics', () => {
        store.applyEvent({
            type: 'run_started',
            runId: 'cancel-then-err',
            name: 'Cancel Race Suite',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'ws://race',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 2,
            timestamp: 1000
        });
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'cancel-then-err',
            scenario: { id: 'sc-1', featureId: 'f1', featureName: 'F1', scenarioId: 'sc-1', scenarioName: 'S1', isOutlineExample: false }
        });
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'cancel-then-err',
            scenario: { id: 'sc-2', featureId: 'f1', featureName: 'F1', scenarioId: 'sc-2', scenarioName: 'S2', isOutlineExample: false }
        });
        store.applyEvent({ type: 'scenario_started', runId: 'cancel-then-err', scenarioId: 'sc-1', timestamp: 1050 });
        store.applyEvent({
            type: 'step_started',
            runId: 'cancel-then-err',
            scenarioId: 'sc-1',
            stepId: 'st-1',
            keyword: 'When',
            text: 'long operation runs',
            timestamp: 1060
        });

        // Authoritative cancellation occurs first
        store.applyEvent({ type: 'run_cancelled', runId: 'cancel-then-err', timestamp: 1200 });

        // Late error and late step/scenario finishes arrive after cancellation
        store.applyEvent({
            type: 'run_errored',
            runId: 'cancel-then-err',
            error: { message: 'Process terminated with exit code 1 after SIGKILL', isHookOrProcessError: true },
            timestamp: 1250
        });
        store.applyEvent({
            type: 'step_finished',
            runId: 'cancel-then-err',
            scenarioId: 'sc-1',
            stepId: 'st-1',
            text: 'long operation runs',
            status: 'errored',
            endTime: 1255,
            error: { message: 'BrokenPipeError' }
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'cancel-then-err',
            scenarioId: 'sc-1',
            status: 'failed',
            endTime: 1260
        });

        const run = store.getRun('cancel-then-err')!;
        assert.strictEqual(run.status, 'cancelled', 'Late run_errored must never override authoritative cancelled status');
        assert.strictEqual(run.endTime, 1200, 'Authoritative cancellation endTime must be preserved');
        assert.strictEqual(run.durationMs, 200);
        assert.strictEqual(run.processError, undefined, 'Late error must not overwrite processError on a cancelled run');

        // Zero active children
        assert.strictEqual(run.scenarios.every(s => isTerminalScenarioStatus(s.status)), true);
        assert.strictEqual(run.scenarios[0].status, 'cancelled');
        assert.strictEqual(run.scenarios[0].steps[0].status, 'cancelled');
        assert.strictEqual(run.scenarios[1].status, 'cancelled');

        // Counts reconcile cleanly
        const counts = computeExecutionCounts(run);
        assert.strictEqual(counts.running, 0);
        assert.strictEqual(counts.pending, 0);
        assert.strictEqual(counts.cancelled, 2);
        assert.strictEqual(counts.completed, 2);
        assert.strictEqual(counts.totalSelected, 2);

        // Late diagnostics captured separately
        assert.ok(run.lateDiagnostics && run.lateDiagnostics.length === 3);
        assert.strictEqual(run.lateDiagnostics![0].eventType, 'run_errored');
        assert.strictEqual(run.lateDiagnostics![0].currentStatus, 'cancelled');
        assert.strictEqual(run.lateDiagnostics![0].attemptedStatus, 'errored');
        assert.ok(run.lateDiagnostics![0].error?.message.includes('exit code 1'));
    });

    test('Duplicate and conflicting finish events remain idempotent and preserve first authoritative outcome', () => {
        store.applyEvent({
            type: 'run_started',
            runId: 'dup-finish',
            name: 'Duplicate Finish Suite',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'ws://dup',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 1,
            timestamp: 2000
        });
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'dup-finish',
            scenario: { id: 'sc-dup', featureId: 'f1', featureName: 'F1', scenarioId: 'sc-dup', scenarioName: 'Dup', isOutlineExample: false }
        });
        store.applyEvent({ type: 'scenario_started', runId: 'dup-finish', scenarioId: 'sc-dup', timestamp: 2010 });
        store.applyEvent({
            type: 'step_started',
            runId: 'dup-finish',
            scenarioId: 'sc-dup',
            stepId: 'st-1',
            text: 'step one',
            timestamp: 2020
        });
        store.applyEvent({
            type: 'step_finished',
            runId: 'dup-finish',
            scenarioId: 'sc-dup',
            stepId: 'st-1',
            text: 'step one',
            status: 'passed',
            durationMs: 30,
            endTime: 2050
        });
        // Identical duplicate step_finished -> silent idempotent no-op
        store.applyEvent({
            type: 'step_finished',
            runId: 'dup-finish',
            scenarioId: 'sc-dup',
            stepId: 'st-1',
            text: 'step one',
            status: 'passed',
            durationMs: 30,
            endTime: 2055
        });
        // Conflicting duplicate step_finished -> rejected & recorded
        store.applyEvent({
            type: 'step_finished',
            runId: 'dup-finish',
            scenarioId: 'sc-dup',
            stepId: 'st-1',
            text: 'step one',
            status: 'failed',
            durationMs: 99,
            endTime: 2060,
            error: { message: 'Late spurious failure' }
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'dup-finish',
            scenarioId: 'sc-dup',
            status: 'passed',
            durationMs: 60,
            endTime: 2070
        });
        // Conflicting duplicate scenario_finished -> rejected & recorded
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'dup-finish',
            scenarioId: 'sc-dup',
            status: 'failed',
            endTime: 2080,
            error: { message: 'Duplicate conflict' }
        });
        store.applyEvent({ type: 'run_finished', runId: 'dup-finish', timestamp: 2100 });
        // Identical duplicate run_finished -> silent idempotent no-op
        store.applyEvent({ type: 'run_finished', runId: 'dup-finish', timestamp: 2200 });
        // Conflicting duplicate run_finished -> rejected & recorded
        store.applyEvent({ type: 'run_finished', runId: 'dup-finish', status: 'failed', timestamp: 2300 });

        const run = store.getRun('dup-finish')!;
        assert.strictEqual(run.status, 'passed');
        assert.strictEqual(run.endTime, 2100);
        assert.strictEqual(run.scenarios[0].status, 'passed');
        assert.strictEqual(run.scenarios[0].durationMs, 60);
        assert.strictEqual(run.scenarios[0].steps[0].status, 'passed');
        assert.strictEqual(run.scenarios[0].steps[0].durationMs, 30);
        assert.strictEqual(run.lateDiagnostics?.length, 3);
    });

    test('Process death mid-step finalizes active step/scenario as errored and pending siblings as not_executed', () => {
        store.applyEvent({
            type: 'run_started',
            runId: 'mid-step-crash',
            name: 'Crash Suite',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'ws://crash',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 3,
            timestamp: 3000
        });
        for (const id of ['sc-1', 'sc-2', 'sc-3']) {
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'mid-step-crash',
                scenario: { id, featureId: 'f1', featureName: 'F1', scenarioId: id, scenarioName: id, isOutlineExample: false }
            });
        }
        // Scenario 1 passes cleanly
        store.applyEvent({ type: 'scenario_started', runId: 'mid-step-crash', scenarioId: 'sc-1', timestamp: 3010 });
        store.applyEvent({ type: 'scenario_finished', runId: 'mid-step-crash', scenarioId: 'sc-1', status: 'passed', durationMs: 40, endTime: 3050 });

        // Scenario 2 starts step 1 (passes) and step 2 (in-flight when process crashes)
        store.applyEvent({ type: 'scenario_started', runId: 'mid-step-crash', scenarioId: 'sc-2', timestamp: 3060 });
        store.applyEvent({ type: 'step_finished', runId: 'mid-step-crash', scenarioId: 'sc-2', stepId: 'st-1', text: 'step 1', status: 'passed', durationMs: 20 });
        store.applyEvent({ type: 'step_started', runId: 'mid-step-crash', scenarioId: 'sc-2', stepId: 'st-2', text: 'crashing step', timestamp: 3080 });

        // Process crashes abruptly
        store.applyEvent({
            type: 'run_errored',
            runId: 'mid-step-crash',
            error: { message: 'Segmentation fault (exit code 139)', isHookOrProcessError: true },
            timestamp: 3200
        });

        const run = store.getRun('mid-step-crash')!;
        assert.strictEqual(isTerminalRunStatus(run.status), true);
        assert.strictEqual(run.status, 'errored');
        assert.strictEqual(run.scenarios[0].status, 'passed');
        assert.strictEqual(run.scenarios[1].status, 'errored');
        assert.strictEqual(run.scenarios[1].steps[0].status, 'passed');
        assert.strictEqual(run.scenarios[1].steps[1].status, 'errored');
        assert.strictEqual(isTerminalStepStatus(run.scenarios[1].steps[1].status), true);
        assert.strictEqual(run.scenarios[2].status, 'not_executed');

        const counts = computeExecutionCounts(run);
        assert.strictEqual(counts.running, 0);
        assert.strictEqual(counts.pending, 0);
        assert.strictEqual(counts.passed, 1);
        assert.strictEqual(counts.errored, 1);
        assert.strictEqual(counts.notExecuted, 1);
        assert.strictEqual(counts.skipped, 0);
        assert.strictEqual(counts.completed, 3);
        assert.strictEqual(counts.totalSelected, 3);
    });

    test('Distinguishes explicit skipped, unreached pending examples (not_executed), and unfinished running scenarios (unknown)', () => {
        store.applyEvent({
            type: 'run_started',
            runId: 'distinct-states',
            name: 'Outline & Skip Suite',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'ws://states',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 4,
            timestamp: 4000
        });
        for (const [id, label] of [['ex-1', 'v=1'], ['ex-2', 'v=2'], ['ex-3', 'v=3'], ['ex-4', 'v=4']]) {
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'distinct-states',
                scenario: {
                    id,
                    featureId: 'f1',
                    featureName: 'Outline',
                    scenarioId: 'outline-1',
                    scenarioName: 'Parameterized check',
                    exampleId: id,
                    exampleLabel: label,
                    isOutlineExample: true
                }
            });
        }
        // ex-1 passes
        store.applyEvent({ type: 'scenario_started', runId: 'distinct-states', scenarioId: 'ex-1', timestamp: 4010 });
        store.applyEvent({ type: 'scenario_finished', runId: 'distinct-states', scenarioId: 'ex-1', status: 'passed', durationMs: 25, endTime: 4035 });
        // ex-2 explicitly skipped
        store.applyEvent({ type: 'scenario_finished', runId: 'distinct-states', scenarioId: 'ex-2', status: 'skipped', skipReason: '@wip', endTime: 4040 });
        // ex-3 starts running with a step, never reports scenario_result before run_finished
        store.applyEvent({ type: 'scenario_started', runId: 'distinct-states', scenarioId: 'ex-3', timestamp: 4050 });
        store.applyEvent({ type: 'step_started', runId: 'distinct-states', scenarioId: 'ex-3', stepId: 'st-x', text: 'in-flight', timestamp: 4055 });
        // ex-4 remains pending (never reached)
        store.applyEvent({ type: 'run_finished', runId: 'distinct-states', timestamp: 4100 });

        const run = store.getRun('distinct-states')!;
        assert.strictEqual(run.scenarios[0].status, 'passed');
        assert.strictEqual(run.scenarios[1].status, 'skipped');
        assert.strictEqual(run.scenarios[2].status, 'unknown');
        assert.strictEqual(run.scenarios[2].steps[0].status, 'unknown');
        assert.strictEqual(run.scenarios[3].status, 'not_executed');

        const counts = computeExecutionCounts(run);
        assert.strictEqual(counts.passed, 1);
        assert.strictEqual(counts.skipped, 1);
        assert.strictEqual(counts.unknown, 1);
        assert.strictEqual(counts.notExecuted, 1);
        assert.strictEqual(counts.running, 0);
        assert.strictEqual(counts.pending, 0);
        assert.strictEqual(counts.completed, 4);
        assert.strictEqual(counts.totalSelected, 4);

        const md = formatExecutionSummaryMarkdown(run);
        assert.ok(md.includes('1 not executed'));
        assert.ok(md.includes('1 unknown'));
    });

    test('Handles out-of-order events and dangling normalizer scenarios without inconsistent state', () => {
        store.applyEvent({
            type: 'run_started',
            runId: 'ooo-run',
            name: 'Out of Order Suite',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'ws://ooo',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 2,
            timestamp: 5000
        });
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'ooo-run',
            scenario: { id: 's1', featureId: 'f', featureName: 'F', scenarioId: 's1', scenarioName: 'S1', isOutlineExample: false }
        });
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'ooo-run',
            scenario: { id: 's2', featureId: 'f', featureName: 'F', scenarioId: 's2', scenarioName: 'S2', isOutlineExample: false }
        });

        // Out-of-order step_finished arrives before scenario_started on enqueued pending scenario
        store.applyEvent({
            type: 'step_finished',
            runId: 'ooo-run',
            scenarioId: 's1',
            stepId: 'st-early',
            text: 'early step',
            status: 'passed',
            durationMs: 12,
            startTime: 5010,
            endTime: 5022
        });
        assert.strictEqual(store.getRun('ooo-run')!.scenarios[0].status, 'running');

        // Scenario finishes, then out-of-order step_started and scenario_started arrive late
        store.applyEvent({ type: 'scenario_finished', runId: 'ooo-run', scenarioId: 's1', status: 'passed', durationMs: 25, endTime: 5035 });
        store.applyEvent({ type: 'step_started', runId: 'ooo-run', scenarioId: 's1', stepId: 'st-late', text: 'late step', timestamp: 5040 });
        store.applyEvent({ type: 'scenario_started', runId: 'ooo-run', scenarioId: 's1', timestamp: 5045 });

        // Unknown scenario event recorded as diagnostic
        store.applyEvent({ type: 'scenario_finished', runId: 'ooo-run', scenarioId: 'ghost-scenario', status: 'failed', endTime: 5050 });

        // Normalizer closes dangling scenario as unknown when next scenario or eof arrives
        const normalizer = new BehaveEventNormalizer('ooo-run');
        const evsStart = normalizer.normalize(
            { event: 'scenario', data: { name: 'S2', line: 20 } },
            () => ({ id: 's2', featureId: 'f', featureName: 'F', scenarioId: 's2', scenarioName: 'S2', isOutlineExample: false, line: 20 }),
            5060
        );
        const evsEof = normalizer.normalize({ event: 'eof', data: {} }, () => undefined, 5090);
        for (const ev of [...evsStart, ...evsEof]) {
            store.applyEvent(ev);
        }

        store.applyEvent({ type: 'run_finished', runId: 'ooo-run', timestamp: 5100 });
        // Late scenario_enqueued after terminal run must be rejected
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'ooo-run',
            scenario: { id: 's-late', featureId: 'f', featureName: 'F', scenarioId: 's-late', scenarioName: 'Late', isOutlineExample: false }
        });

        const run = store.getRun('ooo-run')!;
        assert.strictEqual(run.scenarios.length, 2, 'Late enqueue after terminal run must not append a pending scenario');
        assert.strictEqual(run.scenarios[0].status, 'passed');
        assert.strictEqual(run.scenarios[0].steps.length, 1, 'Late step_started after terminal scenario must not add active step');
        assert.strictEqual(run.scenarios[1].status, 'unknown', 'Normalizer eof must close dangling scenario as unknown');
        assert.ok(run.lateDiagnostics && run.lateDiagnostics.length >= 4);

        const counts = computeExecutionCounts(run);
        assert.strictEqual(counts.running, 0);
        assert.strictEqual(counts.pending, 0);
        assert.strictEqual(counts.completed, 2);
    });

    test('Scenario comparison identity: separates same names in different files, multiple Examples blocks, 3+ column rows, and cross-framework runs', () => {
        const recordRun = (
            runId: string,
            framework: string,
            timestamp: number,
            items: Array<{
                id: string;
                featureUri: string;
                featureName: string;
                ruleName?: string;
                scenarioName: string;
                isOutlineExample?: boolean;
                exampleGroup?: string;
                exampleLabel?: string;
                exampleRowValues?: string;
                status: 'passed' | 'failed';
            }>
        ) => {
            store.applyEvent({
                type: 'run_started',
                runId,
                name: runId,
                framework,
                mode: 'run',
                workspaceId: 'file:///workspace/app',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: items.length,
                timestamp
            });
            for (const item of items) {
                store.applyEvent({
                    type: 'scenario_enqueued',
                    runId,
                    scenario: {
                        id: item.id,
                        featureId: `${item.featureUri}#feature`,
                        featureName: item.featureName,
                        featureUri: item.featureUri,
                        ruleName: item.ruleName,
                        scenarioId: item.id,
                        scenarioName: item.scenarioName,
                        exampleId: item.isOutlineExample ? item.id : undefined,
                        exampleGroup: item.exampleGroup,
                        exampleLabel: item.exampleLabel,
                        exampleRowValues: item.exampleRowValues,
                        isOutlineExample: Boolean(item.isOutlineExample)
                    }
                });
                store.applyEvent({ type: 'scenario_started', runId, scenarioId: item.id, timestamp: timestamp + 10 });
                store.applyEvent({
                    type: 'scenario_finished',
                    runId,
                    scenarioId: item.id,
                    status: item.status,
                    durationMs: 25,
                    endTime: timestamp + 35
                });
            }
            store.applyEvent({ type: 'run_finished', runId, timestamp: timestamp + 100 });
        };

        // Run 1 (Behave): two different files with IDENTICAL Feature/Scenario names + multi-Examples outline + 3-column preview collision
        recordRun('id-r1', 'Behave', 1000, [
            { id: 'file:///workspace/app/features/v1/auth.feature#scenario:2', featureUri: 'file:///workspace/app/features/v1/auth.feature', featureName: 'Auth', scenarioName: 'Login', status: 'passed' },
            { id: 'file:///workspace/app/features/v2/auth.feature#scenario:2', featureUri: 'file:///workspace/app/features/v2/auth.feature', featureName: 'Auth', scenarioName: 'Login', status: 'passed' },
            { id: 'file:///workspace/app/features/pricing.feature#scenario:8', featureUri: 'file:///workspace/app/features/pricing.feature', featureName: 'Pricing', scenarioName: 'Tier quote', isOutlineExample: true, exampleGroup: 'Domestic', exampleLabel: 'tier=gold, region=eu', exampleRowValues: 'tier=gold | region=eu | discount=10', status: 'passed' },
            { id: 'file:///workspace/app/features/pricing.feature#scenario:9', featureUri: 'file:///workspace/app/features/pricing.feature', featureName: 'Pricing', scenarioName: 'Tier quote', isOutlineExample: true, exampleGroup: 'Domestic', exampleLabel: 'tier=gold, region=eu', exampleRowValues: 'tier=gold | region=eu | discount=20', status: 'failed' },
            { id: 'file:///workspace/app/features/pricing.feature#scenario:14', featureUri: 'file:///workspace/app/features/pricing.feature', featureName: 'Pricing', scenarioName: 'Tier quote', isOutlineExample: true, exampleGroup: 'International', exampleLabel: 'tier=gold, region=eu', exampleRowValues: 'tier=gold | region=eu | discount=10', status: 'passed' }
        ]);

        // Intervening run from a DIFFERENT framework in the same workspace must NOT be picked as Behave baseline
        recordRun('id-other-fw', 'pytest-bdd', 1500, [
            { id: 'file:///workspace/app/features/v1/auth.feature#scenario:2', featureUri: 'file:///workspace/app/features/v1/auth.feature', featureName: 'Auth', scenarioName: 'Login', status: 'failed' }
        ]);

        // Run 2 (Behave): shifted line numbers (within-run IDs changed), v1/auth regressed, v2/auth still passed,
        // Domestic discount=20 fixed, International discount=10 regressed
        recordRun('id-r2', 'Behave', 2000, [
            { id: 'file:///workspace/app/features/v1/auth.feature#scenario:12', featureUri: 'file:///workspace/app/features/v1/auth.feature', featureName: 'Auth', scenarioName: 'Login', status: 'failed' },
            { id: 'file:///workspace/app/features/v2/auth.feature#scenario:15', featureUri: 'file:///workspace/app/features/v2/auth.feature', featureName: 'Auth', scenarioName: 'Login', status: 'passed' },
            { id: 'file:///workspace/app/features/pricing.feature#scenario:18', featureUri: 'file:///workspace/app/features/pricing.feature', featureName: 'Pricing', scenarioName: 'Tier quote', isOutlineExample: true, exampleGroup: 'Domestic', exampleLabel: 'tier=gold, region=eu', exampleRowValues: 'tier=gold | region=eu | discount=10', status: 'passed' },
            { id: 'file:///workspace/app/features/pricing.feature#scenario:19', featureUri: 'file:///workspace/app/features/pricing.feature', featureName: 'Pricing', scenarioName: 'Tier quote', isOutlineExample: true, exampleGroup: 'Domestic', exampleLabel: 'tier=gold, region=eu', exampleRowValues: 'tier=gold | region=eu | discount=20', status: 'passed' },
            { id: 'file:///workspace/app/features/pricing.feature#scenario:24', featureUri: 'file:///workspace/app/features/pricing.feature', featureName: 'Pricing', scenarioName: 'Tier quote', isOutlineExample: true, exampleGroup: 'International', exampleLabel: 'tier=gold, region=eu', exampleRowValues: 'tier=gold | region=eu | discount=10', status: 'failed' }
        ]);

        const r1 = store.getRun('id-r1')!;
        const rOtherFw = store.getRun('id-other-fw')!;
        const r2 = store.getRun('id-r2')!;

        // Cross-framework comparison is strictly rejected and getPreviousCompletedRun skips other frameworks
        assert.strictEqual(computeRunComparisonDelta(r2, rOtherFw), undefined);
        assert.strictEqual(store.getPreviousCompletedRun('id-r2')?.id, 'id-r1');

        // All 5 scenarios in r2 have distinct cross-run comparison keys despite identical names/previews
        const uniqueKeys = new Set(r2.scenarios.map(s => getScenarioComparisonKey(s, r2)));
        assert.strictEqual(uniqueKeys.size, 5, 'Every distinct resource, Examples block, and 3-column row must have a unique comparison key');

        // Feature breakdown keeps same-named features in different files separate
        const breakdown = computeFeatureBreakdown(r2);
        assert.strictEqual(breakdown.length, 3, 'v1/auth.feature, v2/auth.feature, and pricing.feature must remain 3 distinct feature entries');

        // Cross-run delta matches all 5 cleanly across line-number shifts with zero ambiguity
        const delta = computeRunComparisonDelta(r2, r1)!;
        assert.strictEqual(delta.matchedCount, 5);
        assert.strictEqual(delta.ambiguousScenarioIds.length, 0);
        assert.strictEqual(delta.ambiguousMatches.length, 0);
        assert.strictEqual(delta.unmatchedScenarioIds.length, 0);
        assert.strictEqual(delta.removedPreviousScenarioIds.length, 0);
        assert.deepStrictEqual(delta.regressionScenarioIds, [
            'file:///workspace/app/features/v1/auth.feature#scenario:12',
            'file:///workspace/app/features/pricing.feature#scenario:24'
        ]);
        assert.deepStrictEqual(delta.fixedScenarioIds, [
            'file:///workspace/app/features/pricing.feature#scenario:19'
        ]);
    });

    test('Scenario comparison identity: surfaces duplicate rows and renamed scenarios explicitly without overwriting or guessing', () => {
        const makeRun = (
            runId: string,
            timestamp: number,
            scenarios: Array<{
                id: string;
                scenarioName: string;
                isOutlineExample?: boolean;
                exampleGroup?: string;
                exampleLabel?: string;
                exampleRowValues?: string;
                status: 'passed' | 'failed';
            }>
        ) => {
            store.applyEvent({
                type: 'run_started',
                runId,
                name: runId,
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///workspace/dup',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: scenarios.length,
                timestamp
            });
            for (const sc of scenarios) {
                store.applyEvent({
                    type: 'scenario_enqueued',
                    runId,
                    scenario: {
                        id: sc.id,
                        featureId: 'file:///workspace/dup/features/orders.feature#feature',
                        featureName: 'Orders',
                        featureUri: 'file:///workspace/dup/features/orders.feature',
                        scenarioId: sc.id,
                        scenarioName: sc.scenarioName,
                        exampleId: sc.isOutlineExample ? sc.id : undefined,
                        exampleGroup: sc.exampleGroup,
                        exampleLabel: sc.exampleLabel,
                        exampleRowValues: sc.exampleRowValues,
                        isOutlineExample: Boolean(sc.isOutlineExample)
                    }
                });
                store.applyEvent({ type: 'scenario_started', runId, scenarioId: sc.id, timestamp: timestamp + 5 });
                store.applyEvent({
                    type: 'scenario_finished',
                    runId,
                    scenarioId: sc.id,
                    status: sc.status,
                    durationMs: 10,
                    endTime: timestamp + 15
                });
            }
            store.applyEvent({ type: 'run_finished', runId, timestamp: timestamp + 50 });
        };

        // Run 1: two IDENTICAL duplicate rows in Examples 1 (one passed, one failed) + scenario about to be renamed + stable scenario
        makeRun('dup-r1', 1000, [
            { id: 'orders#scenario:10', scenarioName: 'Discount', isOutlineExample: true, exampleGroup: 'Examples 1', exampleLabel: 'tier=gold', exampleRowValues: 'tier=gold', status: 'passed' },
            { id: 'orders#scenario:11', scenarioName: 'Discount', isOutlineExample: true, exampleGroup: 'Examples 1', exampleLabel: 'tier=gold', exampleRowValues: 'tier=gold', status: 'failed' },
            { id: 'orders#scenario:20', scenarioName: 'Legacy Checkout', status: 'passed' },
            { id: 'orders#scenario:30', scenarioName: 'Cancel Order', status: 'passed' }
        ]);

        // Run 2: still has both duplicate rows (both failed), Legacy Checkout was RENAMED at the exact same line 20, Cancel Order regressed
        makeRun('dup-r2', 2000, [
            { id: 'orders#scenario:10', scenarioName: 'Discount', isOutlineExample: true, exampleGroup: 'Examples 1', exampleLabel: 'tier=gold', exampleRowValues: 'tier=gold', status: 'failed' },
            { id: 'orders#scenario:11', scenarioName: 'Discount', isOutlineExample: true, exampleGroup: 'Examples 1', exampleLabel: 'tier=gold', exampleRowValues: 'tier=gold', status: 'failed' },
            { id: 'orders#scenario:20', scenarioName: 'Express Checkout', status: 'failed' },
            { id: 'orders#scenario:30', scenarioName: 'Cancel Order', status: 'failed' }
        ]);

        const r1 = store.getRun('dup-r1')!;
        const r2 = store.getRun('dup-r2')!;
        const delta = computeRunComparisonDelta(r2, r1)!;

        // Only Cancel Order is an unambiguous 1-to-1 match and regression
        assert.strictEqual(delta.matchedCount, 1);
        assert.deepStrictEqual(delta.regressionScenarioIds, ['orders#scenario:30']);
        assert.deepStrictEqual(delta.fixedScenarioIds, []);
        assert.deepStrictEqual(delta.stillFailingScenarioIds, []);

        // Duplicate rows are NOT overwritten and NOT guessed: both are surfaced explicitly as ambiguous
        assert.deepStrictEqual(delta.ambiguousScenarioIds, ['orders#scenario:10', 'orders#scenario:11']);
        assert.strictEqual(delta.ambiguousMatches.length, 1);
        assert.strictEqual(delta.ambiguousMatches[0].reason, 'duplicate_in_both');
        assert.deepStrictEqual(delta.ambiguousMatches[0].currentScenarioIds, ['orders#scenario:10', 'orders#scenario:11']);
        assert.deepStrictEqual(delta.ambiguousMatches[0].previousScenarioIds, ['orders#scenario:10', 'orders#scenario:11']);

        // Renamed scenario (even at identical line 20) is NOT guessed as a regression; surfaced as unmatched + removed
        assert.deepStrictEqual(delta.unmatchedScenarioIds, ['orders#scenario:20']);
        assert.deepStrictEqual(delta.removedPreviousScenarioIds, ['orders#scenario:20']);

        // Markdown summary surfaces ambiguous matches explicitly
        const md = formatExecutionSummaryMarkdown(r2, delta);
        assert.ok(md.includes('2 ambiguous (not guessed)'));

        // Run 3: deduplicated & fixed — verifies previous ambiguity leaves no lingering state and surfaces duplicate_in_previous cleanly
        makeRun('dup-r3', 3000, [
            { id: 'orders#scenario:10', scenarioName: 'Discount', isOutlineExample: true, exampleGroup: 'Examples 1', exampleLabel: 'tier=gold', exampleRowValues: 'tier=gold', status: 'passed' },
            { id: 'orders#scenario:20', scenarioName: 'Express Checkout', status: 'passed' },
            { id: 'orders#scenario:30', scenarioName: 'Cancel Order', status: 'passed' }
        ]);
        const r3 = store.getRun('dup-r3')!;
        const delta3vs2 = computeRunComparisonDelta(r3, r2)!;
        assert.strictEqual(delta3vs2.matchedCount, 2, 'Express Checkout and Cancel Order match cleanly 1-to-1');
        assert.deepStrictEqual(delta3vs2.fixedScenarioIds, ['orders#scenario:20', 'orders#scenario:30']);
        assert.deepStrictEqual(delta3vs2.ambiguousScenarioIds, ['orders#scenario:10']);
        assert.strictEqual(delta3vs2.ambiguousMatches[0].reason, 'duplicate_in_previous');

        // Run 4 vs Run 3 (normal clean success case): zero ambiguity, 100% matched
        makeRun('dup-r4', 4000, [
            { id: 'orders#scenario:10', scenarioName: 'Discount', isOutlineExample: true, exampleGroup: 'Examples 1', exampleLabel: 'tier=gold', exampleRowValues: 'tier=gold', status: 'passed' },
            { id: 'orders#scenario:20', scenarioName: 'Express Checkout', status: 'passed' },
            { id: 'orders#scenario:30', scenarioName: 'Cancel Order', status: 'passed' }
        ]);
        const r4 = store.getRun('dup-r4')!;
        const delta4vs3 = computeRunComparisonDelta(r4, r3)!;
        assert.strictEqual(delta4vs3.matchedCount, 3);
        assert.strictEqual(delta4vs3.ambiguousScenarioIds.length, 0);
        assert.strictEqual(delta4vs3.unmatchedScenarioIds.length, 0);
        assert.strictEqual(delta4vs3.removedPreviousScenarioIds.length, 0);
    });

    test('Comparison accuracy: smoke vs full suite suppresses false wall-clock gain, compares common cases with explicit denominators, and labels accumulated time', () => {
        const recordSuiteRun = (
            runId: string,
            startTime: number,
            wallDurationMs: number,
            selectionKind: 'full' | 'partial',
            items: Array<{ id: string; name: string; status: 'passed' | 'failed' | 'skipped' | 'unknown' | 'not_executed'; durationMs?: number }>,
            opts?: { mode?: 'run' | 'debug'; environmentId?: string; filterSummary?: string }
        ) => {
            store.applyEvent({
                type: 'run_started',
                runId,
                name: runId,
                framework: 'Behave',
                mode: opts?.mode ?? 'run',
                workspaceId: 'file:///workspace/acc',
                capabilities: BEHAVE_CAPABILITIES,
                selection: {
                    kind: selectionKind,
                    filterSummary: opts?.filterSummary,
                    environmentId: opts?.environmentId
                },
                totalSelected: items.length,
                timestamp: startTime
            });
            for (const item of items) {
                store.applyEvent({
                    type: 'scenario_enqueued',
                    runId,
                    scenario: {
                        id: item.id,
                        featureId: 'file:///workspace/acc/features/suite.feature#feature',
                        featureName: 'Suite',
                        featureUri: 'file:///workspace/acc/features/suite.feature',
                        scenarioId: item.id,
                        scenarioName: item.name,
                        isOutlineExample: false
                    }
                });
                store.applyEvent({ type: 'scenario_started', runId, scenarioId: item.id, timestamp: startTime + 10 });
                store.applyEvent({
                    type: 'scenario_finished',
                    runId,
                    scenarioId: item.id,
                    status: item.status,
                    durationMs: item.durationMs,
                    endTime: item.durationMs !== undefined ? startTime + 10 + item.durationMs : undefined
                });
            }
            store.applyEvent({ type: 'run_finished', runId, timestamp: startTime + wallDurationMs });
        };

        // Full suite baseline: 5 scenarios (2 smoke pass in 100ms each, 3 non-smoke: 2 fail + 1 pass), wall-clock 10,000ms (60% overall pass rate)
        recordSuiteRun('full-1', 1000, 10000, 'full', [
            { id: 'f#scenario:2', name: 'Smoke Login', status: 'passed', durationMs: 100 },
            { id: 'f#scenario:6', name: 'Smoke Checkout', status: 'passed', durationMs: 100 },
            { id: 'f#scenario:10', name: 'Slow Export', status: 'failed', durationMs: 3000 },
            { id: 'f#scenario:14', name: 'Bulk Import', status: 'failed', durationMs: 3000 },
            { id: 'f#scenario:18', name: 'Audit Trail', status: 'passed', durationMs: 2500 }
        ], { environmentId: '/venv/py311/bin/python' });

        // Smoke run: only the 2 smoke scenarios, BOTH actually SLOWER (160ms each), wall-clock 400ms (100% overall pass rate)
        recordSuiteRun('smoke-2', 20000, 400, 'partial', [
            { id: 'f#scenario:2', name: 'Smoke Login', status: 'passed', durationMs: 160 },
            { id: 'f#scenario:6', name: 'Smoke Checkout', status: 'passed', durationMs: 160 }
        ], { environmentId: '/venv/py311/bin/python', filterSummary: '--tags=@smoke' });

        const fullRun = store.getRun('full-1')!;
        const smokeRun = store.getRun('smoke-2')!;
        const delta = computeRunComparisonDelta(smokeRun, fullRun)!;

        // 1. Classified as partial — NEVER shows false wall-clock speedup (-9.6s) from smaller selection
        assert.strictEqual(delta.comparability, 'partial');
        assert.ok(delta.comparabilityReasons.includes('partial_selection'));
        assert.strictEqual(delta.wallClockDeltaMs, undefined, 'Wall-clock delta must be suppressed on partial selection');
        assert.strictEqual(delta.durationDeltaMs, undefined, 'Legacy durationDeltaMs alias must also be suppressed on partial selection');

        // 2. Common accumulated time surfaces the REAL +120ms slowdown across the 2 common smoke scenarios
        assert.strictEqual(delta.matchedCount, 2);
        assert.strictEqual(delta.commonMeasuredDurationCount, 2);
        assert.strictEqual(delta.commonTimingIncomplete, false);
        assert.strictEqual(delta.commonAccumulatedPreviousMs, 200);
        assert.strictEqual(delta.commonAccumulatedCurrentMs, 320);
        assert.strictEqual(delta.commonAccumulatedDurationDeltaMs, 120);

        // 3. Pass-rate delta uses common denominator (2), NOT 2/2 (100%) vs 3/5 (60%)
        assert.strictEqual(delta.passRateDenominator, 2);
        assert.strictEqual(delta.commonCurrentPassed, 2);
        assert.strictEqual(delta.commonPreviousPassed, 2);
        assert.strictEqual(delta.passRateDelta, 0, 'Skipping failing non-smoke tests must not produce a fake +40% pass-rate jump');

        // 4. Unselected baseline scenarios are separated into notSelected (NOT removed)
        assert.strictEqual(delta.notSelectedScenarioIds.length, 3);
        assert.strictEqual(delta.removedScenarioIds.length, 0);
        assert.strictEqual(delta.addedScenarioIds.length, 0);
        assert.strictEqual(delta.unknownScenarioIds.length, 0);

        // 5. Markdown labels partial comparability, not selected count, and common accumulated time explicitly
        const md = formatExecutionSummaryMarkdown(smokeRun, delta);
        assert.ok(md.includes('partial (2 common)'));
        assert.ok(md.includes('3 not selected'));
        assert.ok(md.includes('common accumulated +120ms (2/2 measured)'));
        assert.strictEqual(md.includes('wall-clock -'), false, 'Markdown must not claim wall-clock speedup on partial smoke run');
    });

    test('Comparison accuracy: handles different environment/mode, zero baseline, missing durations, added/removed/unknown separation, and clean full recovery', () => {
        const buildRun = (
            runId: string,
            startTime: number,
            wallDurationMs: number | undefined,
            selection: { kind: 'full' | 'partial'; environmentId?: string },
            items: Array<{ id: string; name: string; status: 'passed' | 'failed' | 'skipped' | 'unknown' | 'not_executed'; durationMs?: number }>,
            mode: 'run' | 'debug' = 'run'
        ) => {
            store.applyEvent({
                type: 'run_started',
                runId,
                name: runId,
                framework: 'Behave',
                mode,
                workspaceId: 'file:///workspace/edge',
                capabilities: BEHAVE_CAPABILITIES,
                selection,
                totalSelected: items.length,
                timestamp: startTime
            });
            for (const item of items) {
                store.applyEvent({
                    type: 'scenario_enqueued',
                    runId,
                    scenario: {
                        id: item.id,
                        featureId: 'file:///workspace/edge/features/core.feature#feature',
                        featureName: 'Core',
                        featureUri: 'file:///workspace/edge/features/core.feature',
                        scenarioId: item.id,
                        scenarioName: item.name,
                        isOutlineExample: false
                    }
                });
                store.applyEvent({ type: 'scenario_started', runId, scenarioId: item.id, timestamp: startTime + 5 });
                store.applyEvent({
                    type: 'scenario_finished',
                    runId,
                    scenarioId: item.id,
                    status: item.status,
                    durationMs: item.durationMs,
                    endTime: item.durationMs !== undefined ? startTime + 5 + item.durationMs : undefined
                });
            }
            store.applyEvent({ type: 'run_finished', runId, timestamp: startTime + (wallDurationMs ?? 0) });
            const created = store.getRun(runId)!;
            if (wallDurationMs === undefined) {
                created.durationMs = undefined;
            }
            return created;
        };

        // 1. Different environment & different mode -> non_comparable, suppresses misleading deltas
        const envA = buildRun('env-a', 1000, 500, { kind: 'full', environmentId: '/venv/py311/python' }, [
            { id: 'c#scenario:2', name: 'Alpha', status: 'passed', durationMs: 100 },
            { id: 'c#scenario:6', name: 'Beta', status: 'passed', durationMs: 150 }
        ]);
        const envB = buildRun('env-b', 2000, 250, { kind: 'full', environmentId: '/conda/py312/python' }, [
            { id: 'c#scenario:2', name: 'Alpha', status: 'failed', durationMs: 80 },
            { id: 'c#scenario:6', name: 'Beta', status: 'passed', durationMs: 90 }
        ]);
        const diffEnvDelta = computeRunComparisonDelta(envB, envA)!;
        assert.strictEqual(diffEnvDelta.comparability, 'non_comparable');
        assert.ok(diffEnvDelta.comparabilityReasons.includes('different_environment'));
        assert.strictEqual(diffEnvDelta.passRateDelta, undefined);
        assert.strictEqual(diffEnvDelta.wallClockDeltaMs, undefined);
        assert.strictEqual(diffEnvDelta.commonAccumulatedDurationDeltaMs, undefined);
        assert.strictEqual(diffEnvDelta.regressionScenarioIds.length, 0);
        assert.ok(formatExecutionSummaryMarkdown(envB, diffEnvDelta).includes('non-comparable'));

        const dbgRun = buildRun('dbg-a', 2500, 1200, { kind: 'full', environmentId: '/venv/py311/python' }, [
            { id: 'c#scenario:2', name: 'Alpha', status: 'passed', durationMs: 600 },
            { id: 'c#scenario:6', name: 'Beta', status: 'passed', durationMs: 500 }
        ], 'debug');
        const diffModeDelta = computeRunComparisonDelta(dbgRun, envA)!;
        assert.strictEqual(diffModeDelta.comparability, 'non_comparable');
        assert.ok(diffModeDelta.comparabilityReasons.includes('different_mode'));
        assert.strictEqual(diffModeDelta.wallClockDeltaMs, undefined);

        // 2. Zero baseline (all scenarios skipped/unknown in baseline -> 0 executed baseline cases)
        const zeroBase = buildRun('zero-base', 3000, 100, { kind: 'full', environmentId: '/venv/py311/python' }, [
            { id: 'c#scenario:2', name: 'Alpha', status: 'skipped' },
            { id: 'c#scenario:6', name: 'Beta', status: 'unknown' }
        ]);
        const afterZero = buildRun('after-zero', 4000, 300, { kind: 'full', environmentId: '/venv/py311/python' }, [
            { id: 'c#scenario:2', name: 'Alpha', status: 'passed', durationMs: 120 },
            { id: 'c#scenario:6', name: 'Beta', status: 'failed', durationMs: 110 }
        ]);
        const zeroDelta = computeRunComparisonDelta(afterZero, zeroBase)!;
        assert.strictEqual(zeroDelta.comparability, 'non_comparable');
        assert.ok(zeroDelta.comparabilityReasons.includes('zero_baseline'));
        assert.strictEqual(zeroDelta.passRateDelta, undefined);
        assert.strictEqual(zeroDelta.passRateDenominator, 0);
        assert.strictEqual(zeroDelta.wallClockDeltaMs, undefined);
        assert.strictEqual(zeroDelta.unknownScenarioIds.length, 2);

        // 3. Missing durations (no measured scenario durations + missing wall-clock) & added/removed/unknown/notSelected separation
        const missingDurBase = buildRun('miss-base', 5000, undefined, { kind: 'full', environmentId: '/venv/py311/python' }, [
            { id: 'c#scenario:2', name: 'Alpha', status: 'passed', durationMs: 100 },
            { id: 'c#scenario:6', name: 'Beta', status: 'passed' },
            { id: 'c#scenario:10', name: 'Gamma', status: 'passed' },
            { id: 'c#scenario:14', name: 'Delta', status: 'passed' },
            { id: 'c#scenario:18', name: 'Removed Case', status: 'passed' }
        ]);
        const missingDurCur = buildRun('miss-cur', 6000, undefined, { kind: 'full', environmentId: '/venv/py311/python' }, [
            { id: 'c#scenario:2', name: 'Alpha', status: 'passed', durationMs: 140 },
            { id: 'c#scenario:6', name: 'Beta', status: 'failed' },
            { id: 'c#scenario:10', name: 'Gamma', status: 'skipped' },
            { id: 'c#scenario:14', name: 'Delta', status: 'not_executed' },
            { id: 'c#scenario:22', name: 'Added Case', status: 'passed', durationMs: 50 }
        ]);
        const missDelta = computeRunComparisonDelta(missingDurCur, missingDurBase)!;
        assert.strictEqual(missDelta.comparability, 'partial');
        assert.strictEqual(missDelta.wallClockDeltaMs, undefined, 'Missing wall-clock duration must remain undefined');
        assert.strictEqual(missDelta.commonMeasuredDurationCount, 1, 'Only 1 of 4 common cases had measured durations in both runs');
        assert.strictEqual(missDelta.commonTimingIncomplete, true);
        assert.strictEqual(missDelta.commonAccumulatedDurationDeltaMs, 40, 'Accumulated delta reflects strictly the 1 measured common case');
        assert.strictEqual(missDelta.passRateDenominator, 2, 'Only Alpha and Beta had definitive pass/fail outcomes in both runs');
        assert.strictEqual(missDelta.passRateDelta, -50);
        assert.deepStrictEqual(missDelta.addedScenarioIds, ['c#scenario:22']);
        assert.deepStrictEqual(missDelta.removedScenarioIds, ['c#scenario:18']);
        assert.deepStrictEqual(missDelta.notSelectedScenarioIds, ['c#scenario:14']);
        assert.deepStrictEqual(missDelta.unknownScenarioIds, ['c#scenario:10']);

        // 4. Normal full comparable success case right afterwards confirms clean state & both wall-clock + accumulated timing
        const cleanBase = buildRun('clean-1', 7000, 600, { kind: 'full', environmentId: '/venv/py311/python' }, [
            { id: 'c#scenario:2', name: 'Alpha', status: 'failed', durationMs: 200 },
            { id: 'c#scenario:6', name: 'Beta', status: 'passed', durationMs: 250 }
        ]);
        const cleanCur = buildRun('clean-2', 8000, 480, { kind: 'full', environmentId: '/venv/py311/python' }, [
            { id: 'c#scenario:2', name: 'Alpha', status: 'passed', durationMs: 160 },
            { id: 'c#scenario:6', name: 'Beta', status: 'passed', durationMs: 210 }
        ]);
        const cleanDelta = computeRunComparisonDelta(cleanCur, cleanBase)!;
        assert.strictEqual(cleanDelta.comparability, 'full');
        assert.deepStrictEqual(cleanDelta.comparabilityReasons, []);
        assert.strictEqual(cleanDelta.matchedCount, 2);
        assert.strictEqual(cleanDelta.passRateDenominator, 2);
        assert.strictEqual(cleanDelta.passRateDelta, 50);
        assert.strictEqual(cleanDelta.wallClockDeltaMs, -120);
        assert.strictEqual(cleanDelta.durationDeltaMs, -120);
        assert.strictEqual(cleanDelta.commonAccumulatedDurationDeltaMs, -80);
        assert.strictEqual(cleanDelta.commonMeasuredDurationCount, 2);
        assert.strictEqual(cleanDelta.commonTimingIncomplete, false);
        assert.deepStrictEqual(cleanDelta.fixedScenarioIds, ['c#scenario:2']);
        const cleanMd = formatExecutionSummaryMarkdown(cleanCur, cleanDelta);
        assert.ok(cleanMd.includes('wall-clock -120ms'));
        assert.ok(cleanMd.includes('+50% over 2 common'));
    });

    test('Scenario Outline Results builder: groups multiple Examples blocks, preserves duplicate/escaped/long cells, skipped rows, partial selection, and capability gating', () => {
        const longCellValue = 'payload-' + 'x'.repeat(320);
        const escapedCellValue = 'a|b\\c\nline2 <script>';

        store.applyEvent({
            type: 'run_started',
            runId: 'outline-res-1',
            name: 'Outline Results Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///workspace/outlines',
            capabilities: BEHAVE_CAPABILITIES,
            selection: { kind: 'full' },
            totalSelected: 5,
            timestamp: 1000
        });

        // Out-of-order block insertion to verify builder restores exact original block & row ordering
        const rows = [
            {
                id: 'file:///workspace/outlines/pricing.feature#scenario:22',
                group: 'International',
                groupIndex: 1,
                groupLine: 19,
                rowIndex: 1,
                line: 22,
                cols: ['tier', 'note', 'currency'],
                vals: ['silver', longCellValue, 'USD'],
                status: 'skipped' as const,
                durationMs: undefined
            },
            {
                id: 'file:///workspace/outlines/pricing.feature#scenario:21',
                group: 'International',
                groupIndex: 1,
                groupLine: 19,
                rowIndex: 0,
                line: 21,
                cols: ['tier', 'note', 'currency'],
                vals: ['gold', escapedCellValue, 'EUR'],
                status: 'failed' as const,
                durationMs: 42
            },
            {
                id: 'file:///workspace/outlines/pricing.feature#scenario:11',
                group: 'Domestic',
                groupIndex: 0,
                groupLine: 8,
                rowIndex: 1,
                line: 11,
                cols: ['tier', 'note'],
                vals: ['gold', 'duplicate-row'],
                status: 'failed' as const,
                durationMs: 18
            },
            {
                id: 'file:///workspace/outlines/pricing.feature#scenario:10',
                group: 'Domestic',
                groupIndex: 0,
                groupLine: 8,
                rowIndex: 0,
                line: 10,
                cols: ['tier', 'note'],
                vals: ['gold', 'duplicate-row'],
                status: 'passed' as const,
                durationMs: 12
            }
        ];

        for (const r of rows) {
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'outline-res-1',
                scenario: {
                    id: r.id,
                    featureId: 'file:///workspace/outlines/pricing.feature#feature',
                    featureName: 'Pricing',
                    featureUri: 'file:///workspace/outlines/pricing.feature',
                    scenarioId: 'file:///workspace/outlines/pricing.feature#scenario:4',
                    scenarioName: 'Tier quote',
                    exampleId: r.id,
                    exampleGroup: r.group,
                    exampleGroupIndex: r.groupIndex,
                    exampleGroupLine: r.groupLine,
                    exampleRowIndex: r.rowIndex,
                    exampleLabel: `tier=${r.vals[0]}`,
                    exampleColumns: r.cols,
                    exampleValues: r.vals,
                    isOutlineExample: true,
                    line: r.line
                }
            });
            store.applyEvent({ type: 'scenario_started', runId: 'outline-res-1', scenarioId: r.id, timestamp: 1010 });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'outline-res-1',
                scenarioId: r.id,
                status: r.status,
                durationMs: r.durationMs,
                endTime: r.durationMs !== undefined ? 1010 + r.durationMs : undefined
            });
        }
        // Also enqueue a plain non-outline scenario in the same run
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'outline-res-1',
            scenario: {
                id: 'file:///workspace/outlines/pricing.feature#scenario:30',
                featureId: 'file:///workspace/outlines/pricing.feature#feature',
                featureName: 'Pricing',
                featureUri: 'file:///workspace/outlines/pricing.feature',
                scenarioId: 'file:///workspace/outlines/pricing.feature#scenario:30',
                scenarioName: 'Plain Scenario',
                isOutlineExample: false,
                line: 30
            }
        });
        store.applyEvent({ type: 'scenario_started', runId: 'outline-res-1', scenarioId: 'file:///workspace/outlines/pricing.feature#scenario:30', timestamp: 1050 });
        store.applyEvent({ type: 'scenario_finished', runId: 'outline-res-1', scenarioId: 'file:///workspace/outlines/pricing.feature#scenario:30', status: 'passed', durationMs: 5, endTime: 1055 });
        store.applyEvent({ type: 'run_finished', runId: 'outline-res-1', timestamp: 1100 });

        const run = store.getRun('outline-res-1')!;
        const plain = run.scenarios.find(s => !s.isOutlineExample)!;
        assert.strictEqual(buildScenarioOutlineResults(run, plain), undefined, 'Plain scenario must not produce an Outline Results view');

        const selectedRow = run.scenarios.find(s => s.line === 21)!;
        const view = buildScenarioOutlineResults(run, selectedRow, { isWorkspaceTrusted: true })!;
        assert.ok(view);
        assert.strictEqual(view.totalRows, 4);
        assert.strictEqual(view.isPartialSelection, false);
        assert.strictEqual(view.blocks.length, 2);

        // Block 0: Domestic (ordered columns, duplicate rows BOTH preserved in original rowIndex order!)
        const domestic = view.blocks[0];
        assert.strictEqual(domestic.groupName, 'Domestic');
        assert.strictEqual(domestic.groupLine, 8);
        assert.deepStrictEqual(domestic.columns, ['tier', 'note']);
        assert.strictEqual(domestic.rows.length, 2, 'Duplicate rows must both be preserved without overwriting');
        assert.strictEqual(domestic.rows[0].line, 10);
        assert.strictEqual(domestic.rows[0].status, 'passed');
        assert.strictEqual(domestic.rows[0].durationMs, 12);
        assert.strictEqual(domestic.rows[1].line, 11);
        assert.strictEqual(domestic.rows[1].status, 'failed');
        assert.strictEqual(domestic.rows[1].durationMs, 18);
        assert.strictEqual(domestic.passedCount, 1);
        assert.strictEqual(domestic.failedCount, 1);

        // Block 1: International (escaped cell, long cell, skipped row with undefined duration)
        const intl = view.blocks[1];
        assert.strictEqual(intl.groupName, 'International');
        assert.strictEqual(intl.groupLine, 19);
        assert.deepStrictEqual(intl.columns, ['tier', 'note', 'currency']);
        assert.strictEqual(intl.rows[0].line, 21);
        assert.strictEqual(intl.rows[0].isSelected, true);
        assert.strictEqual(intl.rows[0].values[1], escapedCellValue, 'Escaped pipe/backslash/newline/HTML cell must be preserved verbatim');
        assert.strictEqual(intl.rows[0].canNavigate, true);
        assert.strictEqual(intl.rows[0].canRerun, true);
        assert.strictEqual(intl.rows[0].canDebug, true);
        assert.strictEqual(intl.rows[1].line, 22);
        assert.strictEqual(intl.rows[1].status, 'skipped');
        assert.strictEqual(intl.rows[1].durationMs, undefined, 'Skipped row must not fabricate 0ms duration');
        assert.strictEqual(intl.rows[1].values[1], longCellValue, 'Long cell value must be preserved intact');
        assert.strictEqual(intl.skippedCount, 1);

        // Unsupported capabilities & untrusted workspace disable actions explicitly
        const restrictedRun = {
            ...run,
            selection: { kind: 'partial' as const },
            capabilities: createDefaultCapabilities({
                outlineExampleGranularity: false,
                debugging: false,
                sourceNavigation: false
            })
        };
        const restrictedView = buildScenarioOutlineResults(restrictedRun, selectedRow, { isWorkspaceTrusted: true })!;
        assert.strictEqual(restrictedView.isPartialSelection, true);
        assert.strictEqual(restrictedView.blocks[0].rows[0].canNavigate, false);
        assert.strictEqual(restrictedView.blocks[0].rows[0].canRerun, false);
        assert.strictEqual(restrictedView.blocks[0].rows[0].canDebug, false);

        const untrustedView = buildScenarioOutlineResults(run, selectedRow, { isWorkspaceTrusted: false })!;
        assert.strictEqual(untrustedView.blocks[0].rows[0].canRerun, false);
        assert.strictEqual(untrustedView.blocks[0].rows[0].canDebug, false);
        assert.strictEqual(untrustedView.blocks[0].rows[0].canNavigate, true);

        const allMap = buildAllScenarioOutlineResults(run, { isWorkspaceTrusted: true });
        assert.strictEqual(Object.keys(allMap).length, 4);
    });

    test('Historical metadata preservation: freezes snapshots/arrays, blocks terminal step mutation, evaluates source freshness, and labels missing metadata Unknown', () => {
        const externalCols = ['tier', 'amount'];
        const externalVals = ['gold', '100'];
        const externalTags = ['@smoke'];
        const externalSnapshots: Record<string, any> = {
            'file:///ws/orders.feature': {
                uri: 'file:///ws/orders.feature',
                canonicalUri: 'file:///ws/orders.feature',
                contentHash: 'hash-v1',
                byteLength: 120,
                capturedAt: 1000
            }
        };

        store.applyEvent({
            type: 'run_started',
            runId: 'hist-immut-1',
            name: 'Historical Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws',
            capabilities: BEHAVE_CAPABILITIES,
            sourceSnapshots: externalSnapshots,
            totalSelected: 3,
            timestamp: 1000
        });
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'hist-immut-1',
            scenario: {
                id: 'orders#scenario:6',
                featureId: 'file:///ws/orders.feature#feature',
                featureName: 'Orders',
                featureUri: 'file:///ws/orders.feature',
                scenarioId: 'orders#scenario:2',
                scenarioName: 'Tier Pricing',
                exampleGroup: 'Standard',
                exampleGroupIndex: 0,
                exampleRowIndex: 0,
                exampleColumns: externalCols,
                exampleValues: externalVals,
                isOutlineExample: true,
                tags: externalTags,
                line: 6
            }
        });
        // Scenario with completely missing metadata -> labeled Unknown cleanly
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'hist-immut-1',
            scenario: {
                id: 'missing#scenario:1',
                featureId: '',
                featureName: '   ',
                scenarioId: 'missing#outline',
                scenarioName: '',
                isOutlineExample: true
            }
        });

        store.applyEvent({ type: 'scenario_started', runId: 'hist-immut-1', scenarioId: 'orders#scenario:6', timestamp: 1010 });
        store.applyEvent({ type: 'step_finished', runId: 'hist-immut-1', scenarioId: 'orders#scenario:6', stepId: 'st-1', text: 'tier gold', status: 'passed', durationMs: 10 });

        // Active run permits caching resolved step implementation
        store.setStepImplementationLocation('hist-immut-1', 'orders#scenario:6', 'st-1', {
            uri: 'file:///ws/steps/orders.py',
            line: 12,
            displayPath: 'orders.py'
        });
        store.applyEvent({ type: 'scenario_finished', runId: 'hist-immut-1', scenarioId: 'orders#scenario:6', status: 'passed', durationMs: 15, endTime: 1025 });
        store.applyEvent({ type: 'scenario_started', runId: 'hist-immut-1', scenarioId: 'missing#scenario:1', timestamp: 1030 });
        store.applyEvent({ type: 'scenario_finished', runId: 'hist-immut-1', scenarioId: 'missing#scenario:1', status: 'passed', durationMs: 5, endTime: 1035 });
        store.applyEvent({ type: 'run_finished', runId: 'hist-immut-1', timestamp: 1050 });

        // Mutating caller inputs AFTER applyEvent must never affect stored historical metadata
        externalCols.push('injected');
        externalVals[0] = 'corrupted';
        externalTags.push('@mutated');
        externalSnapshots['file:///ws/orders.feature'].contentHash = 'corrupted';

        // Attempting to overwrite step implementation on a TERMINAL run must be ignored
        store.setStepImplementationLocation('hist-immut-1', 'orders#scenario:6', 'st-1', {
            uri: 'file:///ws/steps/edited_later.py',
            line: 99,
            displayPath: 'edited_later.py'
        });

        const run = store.getRun('hist-immut-1')!;
        const scRecorded = run.scenarios[0];
        const scMissing = run.scenarios[1];

        assert.deepStrictEqual(scRecorded.exampleColumns, ['tier', 'amount']);
        assert.deepStrictEqual(scRecorded.exampleValues, ['gold', '100']);
        assert.deepStrictEqual(scRecorded.tags, ['@smoke']);
        assert.strictEqual(Object.isFrozen(scRecorded.exampleValues), true);
        assert.strictEqual(Object.isFrozen(run.sourceSnapshots), true);
        assert.strictEqual(run.sourceSnapshots?.['file:///ws/orders.feature']?.contentHash, 'hash-v1');
        assert.strictEqual(scRecorded.steps[0].implementationLocation?.line, 12, 'Terminal historical run must ignore retroactive step location mutations');

        // Missing metadata labeled explicitly as Unknown
        assert.strictEqual(scMissing.featureName, 'Unknown Feature');
        assert.strictEqual(scMissing.scenarioName, 'Unknown Scenario');
        const missingOutline = buildScenarioOutlineResults(run, scMissing, { isWorkspaceTrusted: true })!;
        assert.strictEqual(missingOutline.blocks[0].groupName, 'Unknown Examples');
        assert.deepStrictEqual(missingOutline.blocks[0].rows[0].values, ['Unknown']);
        assert.strictEqual(missingOutline.blocks[0].rows[0].hasMissingMetadata, true);
        assert.strictEqual(missingOutline.blocks[0].rows[0].sourceFreshness?.state, 'unknown');

        // Source freshness states: current, modified, deleted, unknown
        const snap = run.sourceSnapshots!['file:///ws/orders.feature'];
        assert.strictEqual(assessHistoricalSourceFreshness('file:///ws/orders.feature', snap, { exists: true, contentHash: 'hash-v1' }).state, 'current');
        assert.strictEqual(assessHistoricalSourceFreshness('file:///ws/orders.feature', snap, { exists: true, contentHash: 'hash-v2' }).state, 'modified');
        assert.strictEqual(assessHistoricalSourceFreshness('file:///ws/orders.feature', snap, { exists: false }).state, 'deleted');
        assert.strictEqual(assessHistoricalSourceFreshness('file:///ws/orders.feature', undefined, { exists: true, contentHash: 'hash-v1' }).state, 'unknown');
        assert.strictEqual(assessHistoricalSourceFreshness(undefined, undefined, undefined).state, 'unknown');
    });

    test('Timing accuracy: distinguishes framework/observed/estimated provenance, preserves 0ms vs missing, handles delayed events, clock skew, parallel overlap, and clean recovery', () => {
        // 1. Strict finite non-negative validation: 0 is valid, negative/NaN/Infinity/undefined are rejected (never coerced to 0)
        assert.strictEqual(sanitizeDurationMs(0), 0);
        assert.strictEqual(sanitizeDurationMs(42.5), 42.5);
        assert.strictEqual(sanitizeDurationMs(-1), undefined);
        assert.strictEqual(sanitizeDurationMs(Number.NaN), undefined);
        assert.strictEqual(sanitizeDurationMs(Number.POSITIVE_INFINITY), undefined);
        assert.strictEqual(sanitizeDurationMs(undefined), undefined);

        assert.strictEqual(computeObservedElapsedMs(1000, 1000), 0);
        assert.strictEqual(computeObservedElapsedMs(1000, 1250), 250);
        assert.strictEqual(computeObservedElapsedMs(5000, 4800), undefined, 'Backward clock skew must return undefined, never 0');
        assert.strictEqual(aggregateTimingProvenance(['framework', 'framework']), 'framework');
        assert.strictEqual(aggregateTimingProvenance(['framework', 'observed']), 'mixed');
        assert.strictEqual(aggregateTimingProvenance(['unavailable', undefined]), 'unavailable');
        assert.strictEqual(formatTimingProvenanceLabel('framework'), 'Framework-measured');
        assert.strictEqual(formatTimingProvenanceLabel('observed'), 'Observed');
        assert.strictEqual(formatTimingProvenanceLabel('estimated'), 'Estimated');
        assert.strictEqual(formatTimingProvenanceLabel('unavailable'), 'Timing unavailable');

        // 2. Zero duration + delayed event receipt via BehaveEventNormalizer
        store.applyEvent({
            type: 'run_started',
            runId: 'timing-delayed',
            name: 'Delayed & Instant Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws/timing',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 1,
            timestamp: 1000
        });
        const normalizer = new BehaveEventNormalizer('timing-delayed');
        const desc = {
            id: 'f#scenario:2',
            featureId: 'f#feature',
            featureName: 'Timing',
            featureUri: 'file:///ws/timing/t.feature',
            scenarioId: 'f#scenario:2',
            scenarioName: 'Instant and delayed steps',
            isOutlineExample: false,
            line: 2
        };
        const evs = [
            ...normalizer.normalize({ event: 'scenario', data: { line: 2, name: 'Instant and delayed steps' } }, () => desc, 1000),
            // Step 1: genuine 0ms instant step measured by framework
            ...normalizer.normalize({ event: 'step_start', data: { line: 3, keyword: 'Given', name: 'instant step' } }, () => desc, 1000),
            ...normalizer.normalize({ event: 'step', data: { line: 3, keyword: 'Given', name: 'instant step', status: 'passed', duration: 0 } }, () => desc, 1000),
            // Step 2: delayed event receipt (5000ms receipt gap), framework reports exact 25ms (0.025s)
            ...normalizer.normalize({ event: 'step_start', data: { line: 4, keyword: 'When', name: 'delayed frame step' } }, () => desc, 1000),
            ...normalizer.normalize({ event: 'step', data: { line: 4, keyword: 'When', name: 'delayed frame step', status: 'passed', duration: 0.025 } }, () => desc, 6000),
            // Step 3: invalid negative duration from corrupt runner payload -> must stay undefined (NOT 0ms!)
            ...normalizer.normalize({ event: 'step_start', data: { line: 5, keyword: 'Then', name: 'corrupt duration step' } }, () => desc, 6000),
            ...normalizer.normalize({ event: 'step', data: { line: 5, keyword: 'Then', name: 'corrupt duration step', status: 'passed', duration: -0.5 } }, () => desc, 5900),
            ...normalizer.normalize({ event: 'scenario_result', data: { line: 2, status: 'passed' } }, () => desc, 6050)
        ];
        for (const ev of evs) {
            store.applyEvent(ev);
        }
        store.applyEvent({ type: 'run_finished', runId: 'timing-delayed', timestamp: 6100 });

        const delayedRun = store.getRun('timing-delayed')!;
        const scDelayed = delayedRun.scenarios[0];
        assert.strictEqual(scDelayed.steps[0].durationMs, 0, 'Genuine 0ms framework duration must be preserved as 0');
        assert.strictEqual(scDelayed.steps[0].timingSource, 'framework');
        assert.strictEqual(scDelayed.steps[1].durationMs, 25, 'Delayed event receipt must prefer framework 25ms over 5000ms receipt gap');
        assert.strictEqual(scDelayed.steps[1].timingSource, 'framework');
        assert.strictEqual(scDelayed.steps[2].durationMs, undefined, 'Negative duration + backward clock skew must stay undefined, never 0');
        assert.strictEqual(scDelayed.steps[2].timingSource, 'unavailable');
        assert.strictEqual(scDelayed.timingComplete, false, 'Missing executed step timing must mark scenario timingComplete=false');
        assert.strictEqual(scDelayed.timingSource, 'observed');

        // 3. Clock skew (endTime < startTime) at run, scenario, and step level + estimated step-sum fallback
        store.applyEvent({
            type: 'run_started',
            runId: 'timing-skew',
            name: 'Clock Skew Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws/timing',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 2,
            timestamp: 5000
        });
        // Scenario 1: skewed timestamps + unmeasured step -> durationMs must stay undefined (never 0)
        store.applyEvent({ type: 'scenario_started', runId: 'timing-skew', scenarioId: 'skew-s1', featureId: 'f', featureName: 'Skew', scenarioName: 'Unmeasured Skew', timestamp: 5000 });
        store.applyEvent({ type: 'step_started', runId: 'timing-skew', scenarioId: 'skew-s1', stepId: 'st-skew', text: 'skewed step', timestamp: 5000 });
        store.applyEvent({ type: 'step_finished', runId: 'timing-skew', scenarioId: 'skew-s1', stepId: 'st-skew', text: 'skewed step', status: 'passed', startTime: 5000, endTime: 4950 });
        store.applyEvent({ type: 'scenario_finished', runId: 'timing-skew', scenarioId: 'skew-s1', status: 'passed', endTime: 4900 });

        // Scenario 2: skewed scenario timestamps BUT all executed steps have valid framework durations -> falls back to 'estimated' sum (100ms)
        store.applyEvent({ type: 'scenario_started', runId: 'timing-skew', scenarioId: 'skew-s2', featureId: 'f', featureName: 'Skew', scenarioName: 'Estimated From Steps', timestamp: 5000 });
        store.applyEvent({ type: 'step_finished', runId: 'timing-skew', scenarioId: 'skew-s2', stepId: 'st-e1', text: 'step A', status: 'passed', durationMs: 30, timingSource: 'framework' });
        store.applyEvent({ type: 'step_finished', runId: 'timing-skew', scenarioId: 'skew-s2', stepId: 'st-e2', text: 'step B', status: 'passed', durationMs: 70, timingSource: 'framework' });
        store.applyEvent({ type: 'scenario_finished', runId: 'timing-skew', scenarioId: 'skew-s2', status: 'passed', endTime: 4800 });

        // Run finishes before startTime (backward clock step)
        store.applyEvent({ type: 'run_finished', runId: 'timing-skew', timestamp: 4500 });

        const skewRun = store.getRun('timing-skew')!;
        assert.strictEqual(skewRun.durationMs, undefined, 'Clock-skewed run wall-clock must be undefined, never 0');
        assert.strictEqual(skewRun.wallClockTimingSource, 'unavailable');
        assert.strictEqual(skewRun.scenarios[0].durationMs, undefined, 'Clock-skewed scenario without step timings must remain undefined');
        assert.strictEqual(skewRun.scenarios[0].timingSource, 'unavailable');
        assert.strictEqual(skewRun.scenarios[0].steps[0].durationMs, undefined);
        assert.strictEqual(skewRun.scenarios[0].steps[0].timingSource, 'unavailable');
        assert.strictEqual(skewRun.scenarios[1].durationMs, 100, 'Skewed scenario with measured steps falls back to estimated sum');
        assert.strictEqual(skewRun.scenarios[1].timingSource, 'estimated');

        const skewPerf = computePerformanceSummary(skewRun);
        assert.strictEqual(skewPerf.wallClockDurationMs, undefined);
        assert.strictEqual(skewPerf.wallClockTimingSource, 'unavailable');
        assert.strictEqual(skewPerf.scenarioTimingSource, 'estimated');
        assert.strictEqual(skewPerf.timingIncomplete, true);

        // 4. Parallel execution: overlapping scenarios MUST NOT sum into wall-clock duration
        store.applyEvent({
            type: 'run_started',
            runId: 'timing-parallel',
            name: 'Parallel Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws/timing',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 2,
            timestamp: 1000
        });
        store.applyEvent({ type: 'scenario_started', runId: 'timing-parallel', scenarioId: 'par-1', featureId: 'f', featureName: 'Parallel', scenarioName: 'Worker 1', timestamp: 1000 });
        store.applyEvent({ type: 'scenario_started', runId: 'timing-parallel', scenarioId: 'par-2', featureId: 'f', featureName: 'Parallel', scenarioName: 'Worker 2', timestamp: 1000 });
        store.applyEvent({ type: 'step_finished', runId: 'timing-parallel', scenarioId: 'par-1', stepId: 'p1-s', text: 'w1', status: 'passed', durationMs: 2000, timingSource: 'framework' });
        store.applyEvent({ type: 'step_finished', runId: 'timing-parallel', scenarioId: 'par-2', stepId: 'p2-s', text: 'w2', status: 'passed', durationMs: 2000, timingSource: 'framework' });
        store.applyEvent({ type: 'scenario_finished', runId: 'timing-parallel', scenarioId: 'par-1', status: 'passed', durationMs: 2000, timingSource: 'framework', endTime: 3000 });
        store.applyEvent({ type: 'scenario_finished', runId: 'timing-parallel', scenarioId: 'par-2', status: 'passed', durationMs: 2000, timingSource: 'framework', endTime: 3000 });
        store.applyEvent({ type: 'run_finished', runId: 'timing-parallel', timestamp: 3000 });

        const parRun = store.getRun('timing-parallel')!;
        const parPerf = computePerformanceSummary(parRun);
        assert.strictEqual(parPerf.wallClockDurationMs, 2000, 'Parallel run wall-clock must stay 2000ms, never summed to 4000ms');
        assert.strictEqual(parPerf.accumulatedScenarioDurationMs, 4000);
        assert.strictEqual(parPerf.hasParallelOverlap, true);
        assert.strictEqual(parPerf.wallClockTimingSource, 'observed');
        assert.strictEqual(parPerf.scenarioTimingSource, 'framework');
        assert.strictEqual(parPerf.stepTimingSource, 'framework');
        const parMd = formatExecutionSummaryMarkdown(parRun);
        assert.ok(parMd.includes('(Observed)'), 'Markdown wall-clock must label timing provenance');
        assert.ok(parMd.includes('**Accumulated Scenarios (Parallel):** 4.00s'));
        assert.ok(parMd.includes('(Framework-measured)'));

        // 5. Normal sequential success case afterwards confirms clean state & no false parallel flag
        store.applyEvent({
            type: 'run_started',
            runId: 'timing-normal',
            name: 'Normal Sequential Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws/timing',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 2,
            timestamp: 10000
        });
        store.applyEvent({ type: 'scenario_started', runId: 'timing-normal', scenarioId: 'n1', featureId: 'f', featureName: 'Normal', scenarioName: 'First', timestamp: 10000 });
        store.applyEvent({ type: 'step_finished', runId: 'timing-normal', scenarioId: 'n1', stepId: 'n1-s', text: 'first', status: 'passed', durationMs: 120, timingSource: 'framework' });
        store.applyEvent({ type: 'scenario_finished', runId: 'timing-normal', scenarioId: 'n1', status: 'passed', durationMs: 120, timingSource: 'framework', endTime: 10120 });
        store.applyEvent({ type: 'scenario_started', runId: 'timing-normal', scenarioId: 'n2', featureId: 'f', featureName: 'Normal', scenarioName: 'Second', timestamp: 10130 });
        store.applyEvent({ type: 'step_finished', runId: 'timing-normal', scenarioId: 'n2', stepId: 'n2-s', text: 'second', status: 'passed', durationMs: 180, timingSource: 'framework' });
        store.applyEvent({ type: 'scenario_finished', runId: 'timing-normal', scenarioId: 'n2', status: 'passed', durationMs: 180, timingSource: 'framework', endTime: 10310 });
        store.applyEvent({ type: 'run_finished', runId: 'timing-normal', timestamp: 10350 });

        const normPerf = computePerformanceSummary(store.getRun('timing-normal')!);
        assert.strictEqual(normPerf.wallClockDurationMs, 350);
        assert.strictEqual(normPerf.accumulatedScenarioDurationMs, 300);
        assert.strictEqual(normPerf.hasParallelOverlap, false);
        assert.strictEqual(normPerf.timingIncomplete, false);
        assert.strictEqual(normPerf.scenarioTimingSource, 'framework');
        assert.strictEqual(normPerf.stepTimingSource, 'framework');
    });

    test('Consistent execution counters & taxonomy: outline rows counted once, duplicate events, hook failures, partial/empty runs, unknown status, and clean recovery', () => {
        // 1. Canonical status taxonomy and pass-rate helpers
        assert.strictEqual(classifyExecutionStatus('passed'), 'passed');
        assert.strictEqual(classifyExecutionStatus('undefined'), 'failed');
        assert.strictEqual(classifyExecutionStatus('ambiguous'), 'failed');
        assert.strictEqual(classifyExecutionStatus('hook_error'), 'errored');
        assert.strictEqual(classifyExecutionStatus('skipped'), 'skipped');
        assert.strictEqual(classifyExecutionStatus('untested'), 'not_executed');
        assert.strictEqual(classifyExecutionStatus('aborted'), 'cancelled');
        assert.strictEqual(classifyExecutionStatus('mystery_status'), 'unknown');
        assert.strictEqual(computePassRatePercent(0, 0), undefined);
        assert.strictEqual(computePassRatePercent(2, 3), 66.7);

        // 2. Duplicate events + Scenario Outline rows counted once + hook failure + unknown status
        const normalizer = new BehaveEventNormalizer('cnt-mixed');
        store.applyEvent({
            type: 'run_started',
            runId: 'cnt-mixed',
            name: 'Mixed Counter Audit',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws/counters',
            capabilities: BEHAVE_CAPABILITIES,
            selection: { kind: 'partial' },
            totalSelected: 5,
            timestamp: 1000
        });

        // Enqueue 2 outline rows + duplicate enqueue (same id and same testItemId under alias id)
        const row1Desc = {
            id: 'file:///ws/counters/f.feature#scenario:10',
            testItemId: 'item-outline-row-1',
            featureId: 'file:///ws/counters/f.feature',
            featureName: 'Payments',
            featureUri: 'file:///ws/counters/f.feature',
            scenarioId: 'file:///ws/counters/f.feature#scenario:4',
            scenarioName: 'Charge cards',
            exampleId: 'file:///ws/counters/f.feature#scenario:10',
            exampleGroup: 'Valid',
            exampleGroupIndex: 0,
            exampleRowIndex: 0,
            exampleLabel: 'card=visa',
            exampleColumns: ['card'],
            exampleValues: ['visa'],
            isOutlineExample: true,
            tags: ['@payments', '@outline'],
            line: 10
        };
        const row2Desc = {
            ...row1Desc,
            id: 'file:///ws/counters/f.feature#scenario:11',
            testItemId: 'item-outline-row-2',
            exampleId: 'file:///ws/counters/f.feature#scenario:11',
            exampleRowIndex: 1,
            exampleLabel: 'card=mc',
            exampleValues: ['mc'],
            line: 11
        };
        store.applyEvent({ type: 'scenario_enqueued', runId: 'cnt-mixed', scenario: row1Desc });
        store.applyEvent({ type: 'scenario_enqueued', runId: 'cnt-mixed', scenario: row1Desc }); // exact duplicate
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'cnt-mixed',
            scenario: { ...row1Desc, id: 'alias-row-1' } // alias sharing same testItemId
        });
        store.applyEvent({ type: 'scenario_enqueued', runId: 'cnt-mixed', scenario: row2Desc });

        // Row 1 passes via normalizer, with a duplicate step event and duplicate scenario_result
        const emit = (raw: any, ts: number) => {
            const evs = normalizer.normalize(
                raw,
                (line) => (line === 10 ? row1Desc : line === 11 ? row2Desc : undefined),
                ts
            );
            for (const e of evs) {
                store.applyEvent(e);
            }
        };
        emit({ event: 'scenario', data: { line: 10, name: 'Charge cards -- @1.1' } }, 1010);
        emit({ event: 'step_start', data: { line: 5, keyword: 'Given', name: 'card visa' } }, 1020);
        emit({ event: 'step', data: { line: 5, keyword: 'Given', name: 'card visa', status: 'passed', duration: 0.05 } }, 1070);
        // Duplicate step emission without intervening step_start must not add a 2nd step
        emit({ event: 'step', data: { line: 5, keyword: 'Given', name: 'card visa', status: 'passed', duration: 0.05 } }, 1075);
        emit({ event: 'scenario_result', data: { line: 10, status: 'passed' } }, 1080);
        emit({ event: 'scenario_result', data: { line: 10, status: 'failed', error_message: 'late dup' } }, 1090);

        // Row 2 fails with a hook_error
        emit({ event: 'scenario', data: { line: 11, name: 'Charge cards -- @1.2' } }, 1100);
        emit({ event: 'scenario_result', data: { line: 11, status: 'hook_error', error_message: 'RuntimeError: before_scenario hook crashed' } }, 1150);

        // Scenario 3 reports an unknown/unrecognized status
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'cnt-mixed',
            scenario: {
                id: 'file:///ws/counters/f.feature#scenario:20',
                featureId: 'file:///ws/counters/f.feature',
                featureName: 'Payments',
                featureUri: 'file:///ws/counters/f.feature',
                scenarioId: 'file:///ws/counters/f.feature#scenario:20',
                scenarioName: 'Ambiguous outcome',
                isOutlineExample: false,
                tags: ['@payments'],
                line: 20
            }
        });
        store.applyEvent({ type: 'scenario_started', runId: 'cnt-mixed', scenarioId: 'file:///ws/counters/f.feature#scenario:20', timestamp: 1200 });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'cnt-mixed',
            scenarioId: 'file:///ws/counters/f.feature#scenario:20',
            status: 'mystery_status' as any,
            endTime: 1230
        });

        // Partial run: only 3 of 5 selected scenarios were ever discovered/reported (2 unreported selected)
        store.applyEvent({ type: 'run_finished', runId: 'cnt-mixed', timestamp: 1300 });

        const mixedRun = store.getRun('cnt-mixed')!;
        assert.strictEqual(mixedRun.scenarios[0].steps.length, 1, 'Duplicate step event must not inflate step count');
        const leaves = getExecutableLeafScenarios(mixedRun);
        assert.strictEqual(leaves.length, 3, 'Outline rows and scenarios must be counted once');

        const counts = computeExecutionCounts(mixedRun);
        assert.strictEqual(counts.selected, 5);
        assert.strictEqual(counts.discovered, 3);
        assert.strictEqual(counts.total, 5);
        assert.strictEqual(counts.totalSelected, 5);
        assert.strictEqual(counts.unreportedSelected, 2);
        assert.strictEqual(counts.passed, 1);
        assert.strictEqual(counts.failed, 0);
        assert.strictEqual(counts.errored, 1);
        assert.strictEqual(counts.failedTotal, 1);
        assert.strictEqual(counts.executed, 2, 'Only passed + failedTotal count as executed (unknown excluded)');
        assert.strictEqual(counts.unknown, 1);
        assert.strictEqual(counts.notExecuted, 2, 'Unreported selected cases reconcile as notExecuted on terminal run');
        assert.strictEqual(counts.skipped, 0);
        assert.strictEqual(counts.running, 0);
        assert.strictEqual(counts.pending, 0);
        assert.strictEqual(counts.completed, 5);
        assert.strictEqual(counts.progressPercent, 100);
        assert.strictEqual(counts.passRatePercent, 50);
        assert.strictEqual(
            counts.passed + counts.failed + counts.errored + counts.running + counts.pending + counts.skipped + counts.notExecuted + counts.unknown + counts.cancelled,
            counts.total,
            'Status taxonomy buckets must partition total denominator exactly'
        );

        // Feature breakdown, tag breakdown, failure clusters, and Markdown export must reconcile
        const features = computeFeatureBreakdown(mixedRun);
        assert.strictEqual(features.length, 1);
        assert.strictEqual(features[0].total, 3);
        assert.strictEqual(features[0].executed, 2);
        assert.strictEqual(features[0].passed, 1);
        assert.strictEqual(features[0].errored, 1);
        assert.strictEqual(features[0].failedTotal, 1);
        assert.strictEqual(features[0].unknown, 1);
        assert.strictEqual(features[0].passRatePercent, 50);

        const tags = computeTagBreakdown(mixedRun);
        const payTag = tags.find(t => t.tag === '@payments')!;
        assert.strictEqual(payTag.total, 3);
        assert.strictEqual(payTag.executed, 2);
        assert.strictEqual(payTag.errored, 1);
        assert.strictEqual(payTag.failedTotal, 1);
        assert.strictEqual(payTag.unknown, 1);
        assert.strictEqual(payTag.skipped, 0, 'Unknown must not be conflated with skipped in tag breakdown');
        assert.strictEqual(payTag.passRatePercent, 50);

        const clusters = computeFailureClusters(mixedRun);
        assert.strictEqual(clusters.reduce((s, c) => s + c.count, 0), counts.failedTotal);

        const md = formatExecutionSummaryMarkdown(mixedRun);
        assert.ok(md.includes('50.0%'));
        assert.ok(md.includes('1 errored'));
        assert.ok(md.includes('2 not executed'));
        assert.ok(md.includes('1 unknown'));
        assert.ok(md.includes('2 executed · 3 discovered · 5 selected'));

        // 3. Dynamic discovery (discovered > selected) preserves distinct selected vs discovered
        store.applyEvent({
            type: 'run_started',
            runId: 'cnt-dyn',
            name: 'Dynamic Discovery Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws/counters',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 1,
            timestamp: 2000
        });
        store.applyEvent({ type: 'scenario_started', runId: 'cnt-dyn', scenarioId: 'd1', featureId: 'f', featureName: 'Dyn', scenarioName: 'Row 1', isOutlineExample: true, timestamp: 2010 });
        store.applyEvent({ type: 'scenario_finished', runId: 'cnt-dyn', scenarioId: 'd1', status: 'passed', endTime: 2020 });
        store.applyEvent({ type: 'scenario_started', runId: 'cnt-dyn', scenarioId: 'd2', featureId: 'f', featureName: 'Dyn', scenarioName: 'Row 2', isOutlineExample: true, timestamp: 2030 });
        store.applyEvent({ type: 'scenario_finished', runId: 'cnt-dyn', scenarioId: 'd2', status: 'passed', endTime: 2040 });
        store.applyEvent({ type: 'run_finished', runId: 'cnt-dyn', timestamp: 2050 });

        const dynCounts = computeExecutionCounts(store.getRun('cnt-dyn')!);
        assert.strictEqual(dynCounts.selected, 1, 'Original launch selection must stay immutable');
        assert.strictEqual(dynCounts.discovered, 2);
        assert.strictEqual(dynCounts.total, 2);
        assert.strictEqual(dynCounts.executed, 2);
        assert.strictEqual(dynCounts.passRatePercent, 100);

        // 4. Empty / No-tests run (0 selected, 0 discovered)
        store.applyEvent({
            type: 'run_started',
            runId: 'cnt-empty',
            name: 'No Tests Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws/counters',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 0,
            timestamp: 3000
        });
        store.applyEvent({ type: 'run_finished', runId: 'cnt-empty', timestamp: 3010 });

        const emptyRun = store.getRun('cnt-empty')!;
        const emptyCounts = computeExecutionCounts(emptyRun);
        assert.strictEqual(emptyCounts.selected, 0);
        assert.strictEqual(emptyCounts.discovered, 0);
        assert.strictEqual(emptyCounts.total, 0);
        assert.strictEqual(emptyCounts.executed, 0);
        assert.strictEqual(emptyCounts.completed, 0);
        assert.strictEqual(emptyCounts.progressPercent, 0);
        assert.strictEqual(emptyCounts.passRatePercent, undefined);
        const emptyMd = formatExecutionSummaryMarkdown(emptyRun);
        assert.ok(emptyMd.includes('**Pass Rate:** —'));
        assert.ok(emptyMd.includes('0 executed · 0 selected'));

        // 5. Normal success run afterwards confirms zero state contamination
        store.applyEvent({
            type: 'run_started',
            runId: 'cnt-clean',
            name: 'Clean Success Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws/counters',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 2,
            timestamp: 4000
        });
        store.applyEvent({ type: 'scenario_started', runId: 'cnt-clean', scenarioId: 'c1', featureId: 'f', featureName: 'Clean', scenarioName: 'One', timestamp: 4010 });
        store.applyEvent({ type: 'scenario_finished', runId: 'cnt-clean', scenarioId: 'c1', status: 'passed', durationMs: 40, endTime: 4050 });
        store.applyEvent({ type: 'scenario_started', runId: 'cnt-clean', scenarioId: 'c2', featureId: 'f', featureName: 'Clean', scenarioName: 'Two', timestamp: 4060 });
        store.applyEvent({ type: 'scenario_finished', runId: 'cnt-clean', scenarioId: 'c2', status: 'passed', durationMs: 60, endTime: 4120 });
        store.applyEvent({ type: 'run_finished', runId: 'cnt-clean', timestamp: 4130 });

        const cleanCounts = computeExecutionCounts(store.getRun('cnt-clean')!);
        assert.strictEqual(cleanCounts.selected, 2);
        assert.strictEqual(cleanCounts.discovered, 2);
        assert.strictEqual(cleanCounts.executed, 2);
        assert.strictEqual(cleanCounts.passed, 2);
        assert.strictEqual(cleanCounts.failedTotal, 0);
        assert.strictEqual(cleanCounts.passRatePercent, 100);
        assert.strictEqual(cleanCounts.progressPercent, 100);
    });

    test('Failure grouping & fingerprints: deterministic versioned IDs, volatile tokens, different errors with same status, missing exceptions, multiline stacks, privacy redaction, reconciliation, and normal recovery', () => {
        // 1. Volatile token normalization preserves meaningful values while normalizing known volatile tokens
        const normA = normalizeVolatileFailureTokens(
            'GatewayError: HTTP 500 for request_id=req_aa11bb22 uuid 550e8400-e29b-41d4-a716-446655440000 at 2026-12-13T00:54:56.123Z obj 0x7f1a2b3c'
        );
        const normB = normalizeVolatileFailureTokens(
            'GatewayError: HTTP 500 for request_id=req_cc33dd44 uuid 11111111-2222-3333-4444-555555555555 at 2026-12-14T09:12:00Z obj 0x7f998877'
        );
        const norm404 = normalizeVolatileFailureTokens(
            'GatewayError: HTTP 404 for request_id=req_aa11bb22 uuid 550e8400-e29b-41d4-a716-446655440000 at 2026-12-13T00:54:56.123Z obj 0x7f1a2b3c'
        );
        assert.strictEqual(normA, normB, 'Known volatile tokens (UUID, ISO timestamp, request_id, hex addr) must normalize identically');
        assert.notStrictEqual(normA, norm404, 'Meaningful HTTP status codes (500 vs 404) must NEVER be collapsed');

        // 2. Privacy redaction removes secrets and home paths
        const rawSecretErr = 'RuntimeError: Auth failed at C:\\Users\\alice\\repo\\steps.py with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.sig123456 url https://bob:s3cr3t@api.example.com/pay api_key=sk-live1234567890abcdef';
        const redacted = redactSensitiveFailureText(rawSecretErr);
        assert.ok(!redacted.includes('alice'));
        assert.ok(!redacted.includes('s3cr3t'));
        assert.ok(!redacted.includes('eyJhbGciOiJIUzI1NiJ9'));
        assert.ok(!redacted.includes('sk-live1234567890abcdef'));
        assert.ok(redacted.includes('<home>'));
        assert.ok(redacted.includes('<redacted>'));

        // 3. Build a comprehensive failing run with all edge cases
        store.applyEvent({
            type: 'run_started',
            runId: 'fp-run-1',
            name: 'Fingerprint Audit Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws/fp',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 10,
            timestamp: 1000
        });

        const addFailed = (
            id: string,
            name: string,
            err?: { message: string; exceptionType?: string; stackTrace?: string; location?: { uri: string; line: number; displayPath?: string } },
            implLoc?: { uri: string; line: number; displayPath?: string }
        ) => {
            store.applyEvent({ type: 'scenario_started', runId: 'fp-run-1', scenarioId: id, featureId: 'f1', featureName: 'Checkout', scenarioName: name, timestamp: 1010 });
            if (err) {
                store.applyEvent({
                    type: 'step_finished',
                    runId: 'fp-run-1',
                    scenarioId: id,
                    stepId: `${id}-st`,
                    keyword: 'Then',
                    text: `verify ${name}`,
                    status: 'failed',
                    implementationLocation: implLoc,
                    error: err
                });
            }
            store.applyEvent({ type: 'scenario_finished', runId: 'fp-run-1', scenarioId: id, status: 'failed', error: err, endTime: 1050 });
        };

        // Pair A: Same failure with dynamic UUID/timestamp/request_id -> MUST group together (2x)
        const rawDyn1 = 'TimeoutError: Gateway timeout req_aa11bb22 uuid=550e8400-e29b-41d4-a716-446655440000 at 2026-12-13T00:54:56Z';
        const rawDyn2 = 'TimeoutError: Gateway timeout req_ff99ee88 uuid=99999999-8888-7777-6666-555555555555 at 2026-12-13T02:10:11.456Z';
        addFailed('dyn-1', 'Dynamic ID 1', { message: rawDyn1, exceptionType: 'TimeoutError' }, { uri: 'file:///ws/fp/steps/gw.py', line: 14, displayPath: 'gw.py' });
        addFailed('dyn-2', 'Dynamic ID 2', { message: rawDyn2, exceptionType: 'TimeoutError' }, { uri: 'file:///ws/fp/steps/gw.py', line: 28, displayPath: 'gw.py' });

        // Pair B: Multiline Python stack trace with framework frames -> skips behave/matchers.py, picks checkout_steps.py::verify_total and exception header
        const multiStack1 = [
            'Traceback (most recent call last):',
            '  File "/usr/lib/python3/site-packages/behave/matchers.py", line 98, in run',
            '    func(context, *args, **kwargs)',
            '  File "C:\\Users\\alice\\repo\\features\\steps\\checkout_steps.py", line 42, in verify_total',
            '    assert total == 200',
            'AssertionError: Checkout total mismatch:',
            '  expected: 200',
            '  actual: 500'
        ].join('\n');
        const multiStack2 = multiStack1.replace('line 42', 'line 49');
        addFailed('stack-1', 'Multiline stack 1', { message: multiStack1, stackTrace: multiStack1, exceptionType: 'AssertionError' });
        addFailed('stack-2', 'Multiline stack 2', { message: multiStack2, stackTrace: multiStack2, exceptionType: 'AssertionError' });

        // Pair C: Different errors with SAME status ('failed') and missing exceptionType -> MUST NOT merge
        addFailed('noexc-1', 'Missing exc A', { message: 'Connection refused on port 8443' });
        addFailed('noexc-2', 'Missing exc B', { message: 'Database pool exhausted' });

        // Pair D: Ambiguous failures (no error object / generic message, same 'failed' status) -> MUST NOT falsely merge
        addFailed('ambig-1', 'Unexplained failure 1', undefined);
        addFailed('ambig-2', 'Unexplained failure 2', undefined);

        // Single E: Bare generic AssertionError at two DIFFERENT source files -> MUST NOT falsely merge
        addFailed('src-1', 'Bare assert auth', { message: 'AssertionError', exceptionType: 'AssertionError' }, { uri: 'file:///ws/fp/steps/auth_steps.py', line: 10, displayPath: 'auth_steps.py' });
        // Single F: Secret-bearing error -> raw preserved, fingerprint/signature/Markdown redacted
        addFailed('secret-1', 'Secret leak check', { message: rawSecretErr, exceptionType: 'RuntimeError' });

        store.applyEvent({ type: 'run_finished', runId: 'fp-run-1', timestamp: 1100 });

        const fpRun = store.getRun('fp-run-1')!;
        const counts = computeExecutionCounts(fpRun);
        const clusters = computeFailureClusters(fpRun);

        // Exact reconciliation: zero lost members, cluster totals == counts.failedTotal (10)
        const totalClustered = clusters.reduce((acc, c) => acc + c.count, 0);
        const allMemberIds = new Set(clusters.flatMap(c => c.scenarioIds));
        assert.strictEqual(counts.failedTotal, 10);
        assert.strictEqual(totalClustered, counts.failedTotal, 'Group totals must reconcile exactly with failedTotal');
        assert.strictEqual(allMemberIds.size, 10, 'Every failed scenario must belong to exactly one group with zero lost members');
        assert.strictEqual(clusters.length, 8, 'Expected 2 paired groups + 6 distinct singleton groups = 8');

        // Verify deterministic versioned fingerprints
        for (const c of clusters) {
            assert.strictEqual(c.fingerprintVersion, FAILURE_FINGERPRINT_VERSION);
            assert.strictEqual(c.id, c.fingerprint);
            assert.ok(/^fp:v1:[0-9a-f]{16}$/.test(c.fingerprint), `Unexpected fingerprint format: ${c.fingerprint}`);
        }

        // Dynamic ID pair grouped together, raw errors preserved verbatim on ScenarioExecution
        const dynCluster = clusters.find(c => c.scenarioIds.includes('dyn-1'))!;
        assert.deepStrictEqual(dynCluster.scenarioIds.sort(), ['dyn-1', 'dyn-2']);
        assert.strictEqual(dynCluster.sourceFrame, 'gw.py');
        assert.strictEqual(dynCluster.isAmbiguous, false);
        assert.strictEqual(fpRun.scenarios.find(s => s.id === 'dyn-1')!.error?.message, rawDyn1, 'Raw error must remain intact in store');
        assert.strictEqual(fpRun.scenarios.find(s => s.id === 'dyn-2')!.error?.message, rawDyn2, 'Raw error must remain intact in store');

        // Determinism check: calling buildFailureSignature directly yields identical fingerprint regardless of run order
        const fpDirect1 = buildFailureSignature(fpRun.scenarios.find(s => s.id === 'dyn-1')!);
        const fpDirect2 = buildFailureSignature(fpRun.scenarios.find(s => s.id === 'dyn-2')!);
        assert.strictEqual(fpDirect1.fingerprint, fpDirect2.fingerprint);

        // Multiline stack pair grouped together with application source frame & real exception header
        const stackCluster = clusters.find(c => c.scenarioIds.includes('stack-1'))!;
        assert.deepStrictEqual(stackCluster.scenarioIds.sort(), ['stack-1', 'stack-2']);
        assert.strictEqual(stackCluster.sourceFrame, 'checkout_steps.py::verify_total');
        assert.ok(stackCluster.signature.includes('Checkout total mismatch'), `Expected exception header, got: ${stackCluster.signature}`);

        // Missing exception distinct messages stay separate
        const noExc1 = clusters.find(c => c.scenarioIds.includes('noexc-1'))!;
        const noExc2 = clusters.find(c => c.scenarioIds.includes('noexc-2'))!;
        assert.notStrictEqual(noExc1.fingerprint, noExc2.fingerprint);
        assert.strictEqual(noExc1.count, 1);
        assert.strictEqual(noExc2.count, 1);

        // Ambiguous no-error failures stay separate (NOT falsely merged)
        const ambig1 = clusters.find(c => c.scenarioIds.includes('ambig-1'))!;
        const ambig2 = clusters.find(c => c.scenarioIds.includes('ambig-2'))!;
        assert.strictEqual(ambig1.isAmbiguous, true);
        assert.strictEqual(ambig2.isAmbiguous, true);
        assert.notStrictEqual(ambig1.fingerprint, ambig2.fingerprint, 'Ambiguous no-error failures must never be falsely merged');

        // Secret-bearing error redacted in cluster & Markdown export while raw stays preserved locally
        const secretCluster = clusters.find(c => c.scenarioIds.includes('secret-1'))!;
        assert.ok(!secretCluster.signature.includes('s3cr3t'));
        assert.ok(!secretCluster.signature.includes('sk-live1234567890abcdef'));
        assert.ok(!secretCluster.sampleMessage.includes('alice'));
        assert.strictEqual(fpRun.scenarios.find(s => s.id === 'secret-1')!.error?.message, rawSecretErr);

        const md = formatExecutionSummaryMarkdown(fpRun);
        assert.ok(md.includes('similar failure groups'), 'Markdown summary must label groups as similar failures');
        assert.ok(!md.includes('root cause'), 'Markdown summary must not claim proven root causes');
        assert.ok(!md.includes('s3cr3t') && !md.includes('sk-live1234567890abcdef') && !md.includes('alice'), 'Markdown export must redact secrets and user home paths');

        // 4. Normal success case afterwards confirms zero inconsistent state
        store.applyEvent({
            type: 'run_started',
            runId: 'fp-run-clean',
            name: 'Clean Post-Failure Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws/fp',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 2,
            timestamp: 2000
        });
        store.applyEvent({ type: 'scenario_started', runId: 'fp-run-clean', scenarioId: 'ok-1', featureId: 'f', featureName: 'Clean', scenarioName: 'Pass 1', timestamp: 2010 });
        store.applyEvent({ type: 'scenario_finished', runId: 'fp-run-clean', scenarioId: 'ok-1', status: 'passed', durationMs: 25, endTime: 2035 });
        store.applyEvent({ type: 'scenario_started', runId: 'fp-run-clean', scenarioId: 'ok-2', featureId: 'f', featureName: 'Clean', scenarioName: 'Pass 2', timestamp: 2040 });
        store.applyEvent({ type: 'scenario_finished', runId: 'fp-run-clean', scenarioId: 'ok-2', status: 'passed', durationMs: 30, endTime: 2070 });
        store.applyEvent({ type: 'run_finished', runId: 'fp-run-clean', timestamp: 2080 });

        const cleanRun = store.getRun('fp-run-clean')!;
        assert.strictEqual(cleanRun.status, 'passed');
        assert.strictEqual(computeFailureClusters(cleanRun).length, 0);
        assert.strictEqual(computeExecutionCounts(cleanRun).passed, 2);
    });

    test('Step implementation performance aggregation: parameterized steps, ambiguous & unresolved separation, missing durations, single sample, parallel overlap, and normal recovery', () => {
        // 1. Parameterized steps hitting the same implementation + missing duration + ambiguous + unresolved + skipped
        const normalizer = new BehaveEventNormalizer('impl-perf-1');
        store.applyEvent({
            type: 'run_started',
            runId: 'impl-perf-1',
            name: 'Implementation Profiler Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///repo',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 3,
            timestamp: 1000
        });

        const emit = (raw: any, ts: number) => {
            const evs = normalizer.normalize(
                raw,
                (line, name) => ({
                    id: `file:///repo/features/auth.feature#scenario:${line ?? 1}`,
                    featureId: 'file:///repo/features/auth.feature',
                    featureName: 'Auth',
                    featureUri: 'file:///repo/features/auth.feature',
                    scenarioId: `file:///repo/features/auth.feature#scenario:${line ?? 1}`,
                    scenarioName: name || 'Scenario',
                    isOutlineExample: false,
                    line
                }),
                ts
            );
            for (const e of evs) {
                store.applyEvent(e);
            }
        };

        // Scenario 1: 4 parameterized calls with measured durations (100, 200, 300, 1000ms) + 1 call with invalid/missing duration + 1 skipped step
        emit({ event: 'scenario', data: { line: 3, name: 'Parameterized logins' } }, 1000);
        const paramCalls = [
            { line: 4, kw: 'Given', name: 'user "alice" logs in', dur: 0.1 },
            { line: 5, kw: 'Given', name: 'user "bob" logs in', dur: 0.2 },
            { line: 6, kw: 'And', name: 'user "charlie" logs in', dur: 0.3 },
            { line: 7, kw: 'Given', name: 'user "dave" logs in', dur: 1.0 },
            { line: 8, kw: 'Given', name: 'user "eve" logs in', dur: -1 } // invalid/missing duration -> preserved as missing, NOT dropped or 0ms
        ];
        let ts = 1010;
        for (const p of paramCalls) {
            emit({
                event: 'step',
                data: {
                    line: p.line,
                    keyword: p.kw,
                    name: p.name,
                    status: 'passed',
                    duration: p.dur,
                    impl_file: '/repo/features/steps/auth_steps.py',
                    impl_line: 14,
                    impl_name: 'step_user_login',
                    impl_pattern: 'user "{name}" logs in'
                }
            }, ts);
            ts += 50;
        }
        // Skipped step on same implementation must NOT inflate callCount or missingDurationCount
        emit({
            event: 'step',
            data: {
                line: 9,
                keyword: 'And',
                name: 'user "skipped" logs in',
                status: 'skipped',
                duration: 0,
                impl_file: '/repo/features/steps/auth_steps.py',
                impl_line: 14,
                impl_name: 'step_user_login',
                impl_pattern: 'user "{name}" logs in'
            }
        }, ts);
        emit({ event: 'scenario_result', data: { line: 3, status: 'passed' } }, ts + 20);

        // Scenario 2: One-sample resolved step + Ambiguous step + Unresolved step
        emit({ event: 'scenario', data: { line: 15, name: 'Edge definitions' } }, 2000);
        // Single sample resolved implementation (150ms)
        emit({
            event: 'step',
            data: {
                line: 16,
                keyword: 'When',
                name: 'the session refreshes',
                status: 'passed',
                duration: 0.15,
                impl_file: '/repo/features/steps/session_steps.py',
                impl_line: 42,
                impl_name: 'step_refresh_session'
            }
        }, 2150);
        // Ambiguous definition (even if text or impl_file overlaps, MUST stay separated as 'ambiguous')
        emit({
            event: 'step',
            data: {
                line: 17,
                keyword: 'Then',
                name: 'ambiguous check passes',
                status: 'ambiguous',
                duration: 0.05,
                impl_file: '/repo/features/steps/auth_steps.py',
                impl_line: 14
            }
        }, 2200);
        // Unresolved step (no impl_file) -> MUST stay separated as 'unresolved'
        emit({
            event: 'step',
            data: {
                line: 18,
                keyword: 'Then',
                name: 'unmapped step runs',
                status: 'passed',
                duration: 0.25
            }
        }, 2450);
        emit({ event: 'scenario_result', data: { line: 15, status: 'failed' } }, 2460);
        store.applyEvent({ type: 'run_finished', runId: 'impl-perf-1', timestamp: 2500 });

        const run1 = store.getRun('impl-perf-1')!;
        const costs = computeCumulativeStepCosts(run1, 10);
        assert.strictEqual(costs.length, 4, 'Expected 2 resolved implementations + 1 unresolved + 1 ambiguous');

        // Verify parameterized implementation aggregated strictly by stable implementation identity
        const loginCost = costs.find(c => c.implementationName === 'step_user_login')!;
        assert.ok(loginCost, 'Parameterized calls must aggregate under single step_user_login entry');
        assert.strictEqual(loginCost.resolutionState, 'resolved');
        assert.strictEqual(loginCost.displayLabel, 'user "{name}" logs in');
        assert.strictEqual(loginCost.callCount, 5, 'Must include executed call with missing duration, excluding skipped');
        assert.strictEqual(loginCost.measuredCount, 4);
        assert.strictEqual(loginCost.missingDurationCount, 1);
        assert.strictEqual(loginCost.distinctVariantCount, 5);
        assert.strictEqual(loginCost.totalDurationMs, 1600);
        assert.strictEqual(loginCost.averageDurationMs, 400, 'Mean must divide by measuredCount (4), not callCount (5)');
        assert.strictEqual(loginCost.medianDurationMs, 200);
        assert.strictEqual(loginCost.p95DurationMs, 1000);
        assert.strictEqual(loginCost.maxDurationMs, 1000);
        assert.strictEqual(loginCost.hasParallelOverlap, false);
        assert.strictEqual(loginCost.implementationLocation?.line, 14);

        // Verify one-sample implementation
        const singleCost = costs.find(c => c.implementationName === 'step_refresh_session')!;
        assert.strictEqual(singleCost.resolutionState, 'resolved');
        assert.strictEqual(singleCost.callCount, 1);
        assert.strictEqual(singleCost.measuredCount, 1);
        assert.strictEqual(singleCost.missingDurationCount, 0);
        assert.strictEqual(singleCost.totalDurationMs, 150);
        assert.strictEqual(singleCost.averageDurationMs, 150);
        assert.strictEqual(singleCost.medianDurationMs, 150);
        assert.strictEqual(singleCost.p95DurationMs, 150);
        assert.strictEqual(singleCost.maxDurationMs, 150);

        // Verify unresolved and ambiguous steps are strictly separated from resolved implementations
        const unresolvedCost = costs.find(c => c.resolutionState === 'unresolved')!;
        assert.ok(unresolvedCost);
        assert.ok(unresolvedCost.implementationId.startsWith('unresolved:'));
        assert.strictEqual(unresolvedCost.totalDurationMs, 250);
        assert.strictEqual(unresolvedCost.measuredCount, 1);

        const ambiguousCost = costs.find(c => c.resolutionState === 'ambiguous')!;
        assert.ok(ambiguousCost);
        assert.ok(ambiguousCost.implementationId.startsWith('ambiguous:'));
        assert.strictEqual(ambiguousCost.failedCount, 1);
        assert.strictEqual(ambiguousCost.totalDurationMs, 50);

        // Identity helper unit verification
        const ambigId = resolveStepImplementationIdentity({
            keyword: 'Given',
            text: 'clash',
            status: 'ambiguous',
            implementationLocation: { uri: 'file:///repo/a.py', line: 10 }
        });
        assert.strictEqual(ambigId.resolutionState, 'ambiguous');

        // 2. Parallel run: overlapping scenarios calling same implementation disclose hasParallelOverlap
        store.applyEvent({
            type: 'run_started',
            runId: 'impl-perf-parallel',
            name: 'Parallel Impl Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///repo',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 2,
            timestamp: 5000
        });
        store.applyEvent({ type: 'scenario_started', runId: 'impl-perf-parallel', scenarioId: 'p1', featureId: 'f', featureName: 'Par', scenarioName: 'W1', timestamp: 5000 });
        store.applyEvent({ type: 'scenario_started', runId: 'impl-perf-parallel', scenarioId: 'p2', featureId: 'f', featureName: 'Par', scenarioName: 'W2', timestamp: 5000 });
        store.applyEvent({
            type: 'step_finished',
            runId: 'impl-perf-parallel',
            scenarioId: 'p1',
            stepId: 'p1-s1',
            keyword: 'When',
            text: 'worker runs job "A"',
            status: 'passed',
            startTime: 5000,
            endTime: 6800,
            durationMs: 1800,
            implementationLocation: { uri: 'file:///repo/steps/worker.py', line: 5, displayPath: 'worker.py' },
            implementationPattern: 'worker runs job "{job}"'
        });
        store.applyEvent({
            type: 'step_finished',
            runId: 'impl-perf-parallel',
            scenarioId: 'p2',
            stepId: 'p2-s1',
            keyword: 'When',
            text: 'worker runs job "B"',
            status: 'passed',
            startTime: 5100,
            endTime: 6900,
            durationMs: 1800,
            implementationLocation: { uri: 'file:///repo/steps/worker.py', line: 5, displayPath: 'worker.py' },
            implementationPattern: 'worker runs job "{job}"'
        });
        store.applyEvent({ type: 'scenario_finished', runId: 'impl-perf-parallel', scenarioId: 'p1', status: 'passed', durationMs: 1800, endTime: 6800 });
        store.applyEvent({ type: 'scenario_finished', runId: 'impl-perf-parallel', scenarioId: 'p2', status: 'passed', durationMs: 1800, endTime: 6900 });
        store.applyEvent({ type: 'run_finished', runId: 'impl-perf-parallel', timestamp: 7000 });

        const parCosts = computeCumulativeStepCosts(store.getRun('impl-perf-parallel')!, 5);
        assert.strictEqual(parCosts.length, 1);
        assert.strictEqual(parCosts[0].callCount, 2);
        assert.strictEqual(parCosts[0].measuredCount, 2);
        assert.strictEqual(parCosts[0].totalDurationMs, 3600);
        assert.strictEqual(parCosts[0].hasParallelOverlap, true, 'Parallel overlapping invocations must be flagged');
        assert.strictEqual(parCosts[0].distinctVariantCount, 2);

        // 3. Normal sequential success run afterwards stays clean and accurate
        store.applyEvent({
            type: 'run_started',
            runId: 'impl-perf-clean',
            name: 'Normal Sequential Impl Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///repo',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 1,
            timestamp: 9000
        });
        store.applyEvent({ type: 'scenario_started', runId: 'impl-perf-clean', scenarioId: 'cl-1', featureId: 'f', featureName: 'Clean', scenarioName: 'Ok', timestamp: 9000 });
        store.applyEvent({
            type: 'step_finished',
            runId: 'impl-perf-clean',
            scenarioId: 'cl-1',
            stepId: 'cl-s1',
            keyword: 'Given',
            text: 'clean state',
            status: 'passed',
            startTime: 9000,
            endTime: 9080,
            durationMs: 80,
            implementationLocation: { uri: 'file:///repo/steps/clean.py', line: 3, displayPath: 'clean.py' }
        });
        store.applyEvent({ type: 'scenario_finished', runId: 'impl-perf-clean', scenarioId: 'cl-1', status: 'passed', durationMs: 80, endTime: 9080 });
        store.applyEvent({ type: 'run_finished', runId: 'impl-perf-clean', timestamp: 9100 });

        const cleanCosts = computeCumulativeStepCosts(store.getRun('impl-perf-clean')!, 5);
        assert.strictEqual(cleanCosts.length, 1);
        assert.strictEqual(cleanCosts[0].resolutionState, 'resolved');
        assert.strictEqual(cleanCosts[0].callCount, 1);
        assert.strictEqual(cleanCosts[0].measuredCount, 1);
        assert.strictEqual(cleanCosts[0].missingDurationCount, 0);
        assert.strictEqual(cleanCosts[0].hasParallelOverlap, false);
        assert.strictEqual(cleanCosts[0].medianDurationMs, 80);
    });

    test('Execution selection stability: stable run/scenario/example/step IDs across tab switches, run switches, eviction, and normal recovery', () => {
        const boundedStore = new ExecutionResultStore({ maxCompletedRuns: 2 });
        try {
            const createOutlineRun = (runId: string, ts: number) => {
                boundedStore.applyEvent({
                    type: 'run_started',
                    runId,
                    name: `Run ${runId}`,
                    framework: 'Behave',
                    mode: 'run',
                    workspaceId: 'file:///ws/sel',
                    capabilities: BEHAVE_CAPABILITIES,
                    totalSelected: 2,
                    timestamp: ts
                });
                for (const idx of [1, 2]) {
                    const rowId = `file:///ws/sel/o.feature#scenario:${10 + idx}`;
                    boundedStore.applyEvent({
                        type: 'scenario_enqueued',
                        runId,
                        scenario: {
                            id: rowId,
                            testItemId: rowId,
                            featureId: 'file:///ws/sel/o.feature',
                            featureName: 'Outline',
                            featureUri: 'file:///ws/sel/o.feature',
                            scenarioId: 'file:///ws/sel/o.feature#scenario:4',
                            scenarioName: 'Pricing',
                            exampleId: rowId,
                            exampleLabel: `row=${idx}`,
                            isOutlineExample: true,
                            line: 10 + idx
                        }
                    });
                    boundedStore.applyEvent({ type: 'scenario_started', runId, scenarioId: rowId, timestamp: ts + idx * 10 });
                    boundedStore.applyEvent({
                        type: 'step_finished',
                        runId,
                        scenarioId: rowId,
                        stepId: `${rowId}#step:0`,
                        keyword: 'Given',
                        text: `tier ${idx}`,
                        status: idx === 2 ? 'failed' : 'passed',
                        durationMs: 25
                    });
                    boundedStore.applyEvent({
                        type: 'scenario_finished',
                        runId,
                        scenarioId: rowId,
                        status: idx === 2 ? 'failed' : 'passed',
                        durationMs: 25,
                        endTime: ts + idx * 10 + 25
                    });
                }
                boundedStore.applyEvent({ type: 'run_finished', runId, timestamp: ts + 100 });
            };

            createOutlineRun('sel-r1', 1000);
            createOutlineRun('sel-r2', 2000);

            const row1Id = 'file:///ws/sel/o.feature#scenario:11';
            const row2Id = 'file:///ws/sel/o.feature#scenario:12';

            // 1. Select exact outline row + step in sel-r1, switch tabs -> selection preserved
            assert.strictEqual(boundedStore.selectRun('sel-r1', row2Id, `${row2Id}#step:0`), true);
            assert.strictEqual(boundedStore.getSelection().runId, 'sel-r1');
            assert.strictEqual(boundedStore.getSelection().scenarioId, row2Id);
            assert.strictEqual(boundedStore.getSelection().exampleId, row2Id);
            assert.strictEqual(boundedStore.getSelection().stepId, `${row2Id}#step:0`);

            boundedStore.selectTab('overview');
            boundedStore.selectTab('failures');
            boundedStore.selectTab('timeline');
            assert.strictEqual(boundedStore.getSelection().scenarioId, row2Id, 'Switching tabs must never reset selected outline row');
            assert.strictEqual(boundedStore.getSelection().stepId, `${row2Id}#step:0`, 'Switching tabs must preserve selected step');

            // 2. Reject stale/unknown scenario ID cleanly
            boundedStore.selectScenario('non-existent-scenario-id', 'timeline');
            assert.strictEqual(boundedStore.getSelection().scenarioId, row2Id, 'Unknown scenario ID must not overwrite valid selection');

            // 3. Switch runs (sel-r1 -> sel-r2 -> sel-r1) restores per-run remembered scenario/example/step
            assert.strictEqual(boundedStore.selectRun('sel-r2', row1Id, `${row1Id}#step:0`), true);
            assert.strictEqual(boundedStore.getSelection().scenarioId, row1Id);
            assert.strictEqual(boundedStore.findScenarioByTestItemId(row1Id)?.run.id, 'sel-r2', 'findScenarioByTestItemId must prefer active selected run');

            assert.strictEqual(boundedStore.selectRun('sel-r1'), true);
            assert.strictEqual(boundedStore.getSelection().scenarioId, row2Id, 'Returning to sel-r1 must restore its remembered outline row');
            assert.strictEqual(boundedStore.getSelection().stepId, `${row2Id}#step:0`);

            // 4. Eviction: adding sel-r3 evicts sel-r1 (maxCompletedRuns: 2) while sel-r1 is selected
            createOutlineRun('sel-r3', 3000);
            assert.strictEqual(boundedStore.getRun('sel-r1'), undefined, 'Oldest run sel-r1 must be evicted');
            assert.strictEqual(boundedStore.selectRun('sel-r1'), false, 'Selecting evicted run must return false');
            assert.strictEqual(boundedStore.getSelectedRun()?.id, 'sel-r3', 'Selection must fall back cleanly to latest retained run');

            // 5. Normal success selection on sel-r3 works cleanly after eviction
            boundedStore.selectScenario(row1Id, 'timeline', `${row1Id}#step:0`);
            assert.strictEqual(boundedStore.getSelection().scenarioId, row1Id);
            assert.strictEqual(boundedStore.getSelection().stepId, `${row1Id}#step:0`);
        } finally {
            boundedStore.dispose();
        }
    });

    test('Missing and unsupported metadata: synthetic minimal adapter, incomplete run, missing source, no fabricated hooks/timings/diffs, and normal full-capability case', () => {
        const localStore = new ExecutionResultStore({ maxCompletedRuns: 5 });
        try {
            // 1. Synthetic adapter with minimal events (only scenarioStatus: true; everything else unsupported)
            localStore.applyEvent({
                type: 'run_started',
                runId: 'min-1',
                name: '   ', // blank name must default safely
                framework: '', // blank framework must default safely
                mode: 'run',
                workspaceId: '   ',
                capabilities: createDefaultCapabilities(), // all optional capabilities false
                totalSelected: 2,
                timestamp: Number.NaN as any // invalid timestamp must default safely without NaN
            });
            localStore.applyEvent({
                type: 'scenario_started',
                runId: 'min-1',
                scenarioId: 'min-sc-pass'
            });
            localStore.applyEvent({
                type: 'scenario_finished',
                runId: 'min-1',
                scenarioId: 'min-sc-pass',
                status: 'passed'
            });
            localStore.applyEvent({
                type: 'scenario_started',
                runId: 'min-1',
                scenarioId: 'min-sc-fail'
            });
            localStore.applyEvent({
                type: 'scenario_finished',
                runId: 'min-1',
                scenarioId: 'min-sc-fail',
                status: 'failed',
                error: {
                    message: 'AssertionError: a != b and c != d',
                    expected: '   ', // whitespace-only diff must be stripped, never fabricated
                    actual: 'only-one-side'
                }
            });
            localStore.applyEvent({
                type: 'run_finished',
                runId: 'min-1',
                timestamp: Number.NaN as any // invalid timestamp -> no fabricated wall-clock
            });

            const minRun = localStore.getRun('min-1')!;
            assert.strictEqual(minRun.name, 'Unnamed Execution');
            assert.strictEqual(minRun.framework, 'Unknown');
            assert.strictEqual(minRun.workspaceId, 'unknown-workspace');
            assert.strictEqual(Number.isFinite(minRun.startTime), true);
            assert.strictEqual(minRun.durationMs, undefined, 'Invalid end timestamp must not fabricate wall-clock duration');
            assert.strictEqual(minRun.scenarios.length, 2);
            // No fabricated hooks, timings, or expected/actual
            for (const sc of minRun.scenarios) {
                assert.strictEqual(sc.steps.length, 0, 'Must never fabricate steps or hooks');
                assert.strictEqual(sc.durationMs, undefined, 'Must never fabricate scenario duration');
                assert.strictEqual(sc.featureName, 'Unknown Feature');
                assert.strictEqual(sc.scenarioName, 'Unknown Scenario');
            }
            const failSc = minRun.scenarios.find(s => s.id === 'min-sc-fail')!;
            assert.strictEqual(failSc.error?.expected, undefined, 'One-sided/whitespace expected must be stripped');
            assert.strictEqual(failSc.error?.actual, undefined, 'One-sided/whitespace actual must be stripped');
            assert.strictEqual(
                extractStructuredAssertionDiff('AssertionError: a != b and c != d'),
                undefined,
                'Compound boolean != expression must not fabricate expected/actual'
            );
            assert.strictEqual(
                sanitizeExecutionError({ message: 'err', expected: '10', actual: '' })?.expected,
                undefined,
                'Half-empty diff must strip both sides'
            );

            const minAvail = computeExecutionAvailability(minRun);
            assert.strictEqual(minAvail.steps, 'unsupported');
            assert.strictEqual(minAvail.stepDurations, 'unsupported');
            assert.strictEqual(minAvail.stepTimestamps, 'unsupported');
            assert.strictEqual(minAvail.hookDurations, 'unsupported');
            assert.strictEqual(minAvail.structuredAssertionDiff, 'unsupported');
            assert.strictEqual(minAvail.executionLogs, 'unsupported');
            assert.strictEqual(minAvail.stepOutput, 'unsupported');
            assert.strictEqual(minAvail.sourceNavigation, 'unsupported');
            assert.strictEqual(minAvail.debugging, 'unsupported');
            assert.strictEqual(minAvail.outlineExampleGranularity, 'unsupported');
            assert.strictEqual(minAvail.allSourcesMissing, true);
            assert.strictEqual(minAvail.hasRerunnableScenarios, false);
            assert.strictEqual(minAvail.hasRerunnableFailures, false);
            assert.strictEqual(computeCumulativeStepCosts(minRun).length, 0);

            const minMd = formatExecutionSummaryMarkdown(minRun);
            assert.ok(minMd.includes('Unnamed Execution'));
            assert.ok(minMd.includes('Source Locations:** Unavailable'));

            // 2. Incomplete run: 4 selected, 1 genuine 0ms pass, 1 started-but-unfinished -> unknown, 2 unreported
            localStore.applyEvent({
                type: 'run_started',
                runId: 'inc-1',
                name: 'Incomplete Suite',
                framework: 'CustomBDD',
                mode: 'run',
                workspaceId: 'ws://inc',
                capabilities: createDefaultCapabilities({
                    stepStatus: true,
                    stepDurations: true,
                    executionLogs: true,
                    sourceNavigation: true
                }),
                totalSelected: 4,
                timestamp: 1000
            });
            localStore.applyEvent({
                type: 'scenario_enqueued',
                runId: 'inc-1',
                scenario: {
                    id: 'inc-sc-1',
                    featureId: 'f1',
                    featureName: 'Fast',
                    scenarioId: 'inc-sc-1',
                    scenarioName: 'Instant Zero Case',
                    isOutlineExample: false
                    // Intentionally missing featureUri (missing source!)
                }
            });
            localStore.applyEvent({
                type: 'scenario_finished',
                runId: 'inc-1',
                scenarioId: 'inc-sc-1',
                status: 'passed',
                durationMs: 0, // genuine zero!
                timingSource: 'framework',
                endTime: 1000
            });
            localStore.applyEvent({
                type: 'scenario_started',
                runId: 'inc-1',
                scenarioId: 'inc-sc-2',
                featureName: 'Fast',
                scenarioName: 'Aborted Mid-Run'
            });
            localStore.applyEvent({
                type: 'run_finished',
                runId: 'inc-1',
                timestamp: 1100
            });

            const incRun = localStore.getRun('inc-1')!;
            const incCounts = computeExecutionCounts(incRun);
            const incAvail = computeExecutionAvailability(incRun);
            const incPerf = computePerformanceSummary(incRun);
            assert.strictEqual(incCounts.selected, 4);
            assert.strictEqual(incCounts.discovered, 2);
            assert.strictEqual(incCounts.unreportedSelected, 2);
            assert.strictEqual(incCounts.unknown, 1);
            assert.strictEqual(incRun.scenarios[0].durationMs, 0, 'Genuine 0ms duration must be preserved');
            assert.strictEqual(incRun.scenarios[1].durationMs, undefined, 'Aborted scenario must not fabricate 0ms');
            assert.strictEqual(incAvail.isIncompleteRun, true);
            assert.strictEqual(incAvail.executionLogs, 'empty', 'Supported but 0-line logs must be classified empty, not unsupported');
            assert.strictEqual(incAvail.sourceNavigation, 'unavailable', 'Supported sourceNavigation with missing URIs must be unavailable');
            assert.strictEqual(incAvail.allSourcesMissing, true);
            assert.strictEqual(incPerf.measuredScenarios, 1);
            const incMd = formatExecutionSummaryMarkdown(incRun);
            assert.ok(incMd.includes('Incomplete run'));
            assert.ok(incMd.includes('2 of 4 selected test case(s) unreported'));

            // 3. Empty run (0 selected tests) vs normal full-capability success run
            localStore.applyEvent({
                type: 'run_started',
                runId: 'empty-1',
                name: 'Empty Selection',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'ws://ok',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 0,
                timestamp: 2000
            });
            localStore.applyEvent({ type: 'run_finished', runId: 'empty-1', timestamp: 2010 });
            const emptyRun = localStore.getRun('empty-1')!;
            const emptyAvail = computeExecutionAvailability(emptyRun);
            assert.strictEqual(emptyAvail.steps, 'empty');
            assert.strictEqual(emptyAvail.executionLogs, 'empty');
            assert.strictEqual(emptyAvail.sourceNavigation, 'empty');
            assert.ok(formatExecutionSummaryMarkdown(emptyRun).includes('no test cases selected'));

            // 4. Normal full-capability success run (including structuredAssertionDiff: true and real hook)
            localStore.applyEvent({
                type: 'run_started',
                runId: 'full-1',
                name: 'Full Capability Run',
                framework: 'RichBDD',
                mode: 'run',
                workspaceId: 'ws://ok',
                capabilities: createDefaultCapabilities({
                    stepStatus: true,
                    stepDurations: true,
                    stepTimestamps: true,
                    hookDurations: true,
                    structuredAssertionDiff: true,
                    executionLogs: true,
                    stepOutput: true,
                    sourceNavigation: true,
                    debugging: true,
                    outlineExampleGranularity: true
                }),
                totalSelected: 1,
                timestamp: 3000
            });
            localStore.applyEvent({
                type: 'scenario_enqueued',
                runId: 'full-1',
                scenario: {
                    id: 'full-sc-1',
                    featureId: 'file:///ws/ok.feature',
                    featureName: 'Checkout',
                    featureUri: 'file:///ws/ok.feature',
                    scenarioId: 'full-sc-1',
                    scenarioName: 'Completes payment',
                    isOutlineExample: false,
                    line: 5
                }
            });
            localStore.applyEvent({
                type: 'step_finished',
                runId: 'full-1',
                scenarioId: 'full-sc-1',
                stepId: 'full-st-0',
                keyword: 'Given',
                text: 'an active cart',
                status: 'passed',
                durationMs: 12,
                startTime: 3005,
                endTime: 3017,
                output: 'cart initialized'
            });
            localStore.applyEvent({
                type: 'scenario_finished',
                runId: 'full-1',
                scenarioId: 'full-sc-1',
                status: 'passed',
                durationMs: 15,
                endTime: 3020
            });
            localStore.applyEvent({ type: 'output_appended', runId: 'full-1', text: '1 passed' });
            localStore.applyEvent({ type: 'run_finished', runId: 'full-1', timestamp: 3025 });

            const fullRun = localStore.getRun('full-1')!;
            const fullAvail = computeExecutionAvailability(fullRun);
            assert.strictEqual(fullAvail.steps, 'available');
            assert.strictEqual(fullAvail.stepDurations, 'available');
            assert.strictEqual(fullAvail.stepTimestamps, 'available');
            assert.strictEqual(fullAvail.executionLogs, 'available');
            assert.strictEqual(fullAvail.stepOutput, 'available');
            assert.strictEqual(fullAvail.sourceNavigation, 'available');
            assert.strictEqual(fullAvail.debugging, 'available');
            assert.strictEqual(fullAvail.isIncompleteRun, false);
            assert.strictEqual(fullAvail.hasRerunnableScenarios, true);
        } finally {
            localStore.dispose();
        }
    });

    test('Execution fingerprints: allowlist filtering, no Git, dirty tree, sensitive arguments, remote root, runner_meta version, and immutability', () => {
        const tmpNoGitDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-fp-nogit-'));
        const localStore = new ExecutionResultStore({ maxCompletedRuns: 5 });
        try {
            // 1. No Git: real non-Git directory AND explicit ENOENT failure path -> explicit unknown, no throw
            const noGitFp = captureExecutionFingerprint({
                framework: 'Behave',
                mode: 'run',
                workspaceUri: vscode.Uri.file(tmpNoGitDir),
                projectName: 'orders-service',
                selectionKind: 'full',
                selectedCount: 5,
                gitRunner: () => {
                    const err: any = new Error('spawnSync git ENOENT');
                    err.code = 'ENOENT';
                    throw err;
                }
            });
            assert.ok(noGitFp.id.startsWith(`${EXECUTION_FINGERPRINT_VERSION}:`));
            assert.strictEqual(noGitFp.gitCommit, undefined);
            assert.strictEqual(noGitFp.gitDirty, 'unknown');
            assert.strictEqual(noGitFp.isRemoteRoot, false);
            assert.strictEqual(noGitFp.workspaceScheme, 'file');
            assert.strictEqual(noGitFp.frameworkVersion, undefined);
            assert.ok(formatExecutionFingerprintSummary(noGitFp).includes('git unknown (unknown)'));
            assert.ok(formatExecutionFingerprintSummary(noGitFp).includes('(version unknown)'));

            // Partial Git failure path: rev-parse succeeds, status throws -> commit kept, dirty explicit 'unknown'
            const partialGit = captureWorkspaceGitState(tmpNoGitDir, (args) => {
                if (args[0] === 'rev-parse') { return 'AbCdEf1234567890\n'; }
                throw new Error('git status timed out');
            });
            assert.strictEqual(partialGit.gitCommit, 'abcdef123456');
            assert.strictEqual(partialGit.gitDirty, 'unknown');

            // 2. Dirty tree vs clean tree: deterministic distinct fingerprint IDs
            const cleanFp = captureExecutionFingerprint({
                framework: 'Behave',
                frameworkVersion: '1.2.6',
                mode: 'run',
                workspaceUri: vscode.Uri.file(tmpNoGitDir),
                projectName: 'orders-service',
                selectionKind: 'full',
                selectedCount: 10,
                gitRunner: (args) => (args[0] === 'rev-parse' ? 'a1b2c3d4e5f6\n' : '')
            });
            const dirtyFp = captureExecutionFingerprint({
                framework: 'Behave',
                frameworkVersion: '1.2.6',
                mode: 'run',
                workspaceUri: vscode.Uri.file(tmpNoGitDir),
                projectName: 'orders-service',
                selectionKind: 'full',
                selectedCount: 10,
                gitRunner: (args) => (args[0] === 'rev-parse' ? 'a1b2c3d4e5f6\n' : ' M features/checkout.feature\n')
            });
            assert.strictEqual(cleanFp.gitCommit, 'a1b2c3d4e5f6');
            assert.strictEqual(cleanFp.gitDirty, 'clean');
            assert.strictEqual(dirtyFp.gitCommit, 'a1b2c3d4e5f6');
            assert.strictEqual(dirtyFp.gitDirty, 'dirty');
            assert.notStrictEqual(cleanFp.id, dirtyFp.id, 'Dirty working tree must produce a distinct fingerprint ID');
            assert.strictEqual(Object.isFrozen(cleanFp), true);
            assert.strictEqual(Object.isFrozen(cleanFp.selection), true);

            // 3. Sensitive arguments, raw env, raw filesystem profile, and arbitrary args strictly excluded by allowlist
            const extracted = extractSafeSelectionFilters([
                '-t', '@smoke and not @wip',
                '--stage=staging',
                '--lang', 'es',
                '--wip',
                '-D', 'api_key=sk-live-supersecret999',
                '--token', 'ghp_SecretTokenValue123456',
                '--password=hunter2',
                '--define', 'db=https://alice:topsecret@db.internal/prod',
                '--junit-directory', 'C:\\Users\\alice\\private\\reports',
                '--tags', 'token=leaked_value'
            ]);
            assert.deepStrictEqual(extracted.safeFilters, [
                '--lang=es',
                '--stage=staging',
                '--tags=@smoke and not @wip',
                '--wip'
            ]);
            assert.strictEqual(extracted.omittedUnsafeArgs, true);
            assert.strictEqual(
                sanitizeSafeProfileIdentifier('C:\\Users\\alice\\.venv\\Scripts\\python.exe', 'behave:run'),
                'behave:run',
                'Raw executable path must never be accepted as safe profile identifier'
            );

            const sensitiveFp = buildExecutionFingerprint({
                framework: 'Behave',
                project: 'orders-service',
                profile: 'C:\\Users\\alice\\secret-token=123',
                mode: 'debug',
                selectionKind: 'partial',
                selectedCount: 2,
                additionalArgs: [
                    '--tags', '@smoke',
                    '-D', 'client_secret=super-secret-xyz',
                    '--api-key', 'AKIAIOSFODNN7EXAMPLE',
                    '--custom-flag', 'arbitrary-value'
                ],
                // Extra untrusted runtime fields must be completely ignored by allowlist
                ...( { env: { AWS_SECRET_ACCESS_KEY: 'must-never-appear' }, rawArgs: ['--password=nope'] } as any )
            });
            const serialized = JSON.stringify(sensitiveFp);
            assert.ok(!serialized.includes('super-secret-xyz'));
            assert.ok(!serialized.includes('AKIAIOSFODNN7EXAMPLE'));
            assert.ok(!serialized.includes('AWS_SECRET_ACCESS_KEY'));
            assert.ok(!serialized.includes('must-never-appear'));
            assert.ok(!serialized.includes('arbitrary-value'));
            assert.ok(!serialized.includes('alice'));
            assert.strictEqual(sensitiveFp.profile, 'behave:debug');
            assert.deepStrictEqual(sensitiveFp.selection.safeFilters, ['--tags=@smoke']);
            assert.strictEqual(sensitiveFp.selection.omittedUnsafeArgs, true);

            // 4. Remote root: must NEVER invoke local git binary; marks isRemoteRoot & git unknown explicitly
            let remoteGitCalls = 0;
            const remoteFp = captureExecutionFingerprint({
                framework: 'Behave',
                mode: 'run',
                workspaceUri: vscode.Uri.parse('vscode-remote://ssh-remote+prod-host/srv/app'),
                projectName: 'app',
                selectionKind: 'full',
                selectedCount: 4,
                gitRunner: () => {
                    remoteGitCalls++;
                    return 'deadbeef1234';
                }
            });
            assert.strictEqual(remoteGitCalls, 0, 'Remote root must never run local git probe');
            assert.strictEqual(remoteFp.isRemoteRoot, true);
            assert.strictEqual(remoteFp.workspaceScheme, 'vscode-remote');
            assert.strictEqual(remoteFp.gitCommit, undefined);
            assert.strictEqual(remoteFp.gitDirty, 'unknown');
            assert.ok(!JSON.stringify(remoteFp).includes('prod-host'), 'Remote hostname must not leak into fingerprint');
            assert.ok(formatExecutionFingerprintSummary(remoteFp).includes('remote root (vscode-remote, git unknown)'));

            // 5. Normal success case: BehaveEventNormalizer runner_meta enriches frameworkVersion while active, immutable after finish
            localStore.applyEvent({
                type: 'run_started',
                runId: 'fp-run-1',
                name: 'Smoke Suite',
                framework: 'Behave',
                mode: 'run',
                workspaceId: vscode.Uri.file(tmpNoGitDir).toString(),
                workspaceName: 'orders-service',
                projectName: 'orders-service',
                capabilities: BEHAVE_CAPABILITIES,
                fingerprint: captureExecutionFingerprint({
                    framework: 'Behave',
                    mode: 'run',
                    workspaceUri: vscode.Uri.file(tmpNoGitDir),
                    projectName: 'orders-service',
                    selectionKind: 'partial',
                    selectedCount: 1,
                    additionalArgs: ['-t', '@smoke', '-D', 'password=hidden'],
                    gitRunner: (args) => (args[0] === 'rev-parse' ? '1234567890ab\n' : '')
                }),
                totalSelected: 1,
                timestamp: 1000
            });
            const idBeforeVersion = localStore.getRun('fp-run-1')!.fingerprint!.id;
            const normalizer = new BehaveEventNormalizer('fp-run-1');
            const metaEvents = normalizer.normalize({ event: 'runner_meta', data: { framework_version: '1.2.6' } }, () => undefined, 1005);
            assert.strictEqual(metaEvents.length, 1);
            localStore.applyEvent(metaEvents[0]);
            const fpAfterVersion = localStore.getRun('fp-run-1')!.fingerprint!;
            assert.strictEqual(fpAfterVersion.frameworkVersion, '1.2.6');
            assert.notStrictEqual(fpAfterVersion.id, idBeforeVersion, 'Adding framework version must deterministically update fingerprint ID');

            localStore.applyEvent({ type: 'run_finished', runId: 'fp-run-1', timestamp: 1100 });
            // Late metadata update after terminal run must be ignored to preserve historical immutability
            localStore.applyEvent({ type: 'run_metadata_updated', runId: 'fp-run-1', frameworkVersion: '9.9.9' });
            assert.strictEqual(localStore.getRun('fp-run-1')!.fingerprint!.frameworkVersion, '1.2.6');

            const md = formatExecutionSummaryMarkdown(localStore.getRun('fp-run-1')!);
            assert.ok(md.includes('**Fingerprint:** `efp:v1:'));
            assert.ok(md.includes('Behave 1.2.6'));
            assert.ok(md.includes('commit 1234567890ab (clean)'));
            assert.ok(md.includes('unsafe/arbitrary args omitted'));
            assert.ok(!md.includes('hidden'), 'Secret argument value must never appear in Markdown export');
        } finally {
            localStore.dispose();
            fs.rmSync(tmpNoGitDir, { recursive: true, force: true });
        }
    });
});
