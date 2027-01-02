import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    ExecutionRun,
    ExecutionRunStatus,
    ExecutionStatus,
    LEGAL_RUN_TRANSITIONS,
    LEGAL_SCENARIO_TRANSITIONS,
    LEGAL_STEP_TRANSITIONS,
    canTransitionRunStatus,
    canTransitionScenarioStatus,
    canTransitionStepStatus,
    computeExecutionAvailability,
    computeExecutionCounts,
    isFailureStatus,
    isTerminalRunStatus,
    isTerminalScenarioStatus,
    isTerminalStepStatus
} from '../../executionInspector/models';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { PytestBddExecutionAdapter } from '../../executionInspector/pytestBddAdapter';
import { normalizePytestBddCollectionPayload } from '../../frameworks/pytestBddCollection';
import { PytestBddEditorIntelligenceService } from '../../frameworks/pytestBddEditorService';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    ExecutionAdapter,
    ExecutionAdapterRegistry,
    ExecutionRunContext,
    ExecutionTargetResult
} from '../../executionInspector/adapter';
import { GherkinTestController } from '../../testController';
import { ConfigurationService } from '../../configuration';
import { canonicalizeResourceUri } from '../../utils/uriCanonicalizer';
import { classifyOverviewState } from '../../executionInspector/webview/emptyErrorStates';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';

function assertTerminalRunInvariants(run: ExecutionRun, label: string): void {
    assert.strictEqual(isTerminalRunStatus(run.status), true, `[${label}] run.status must be terminal, got '${run.status}'`);

    for (const sc of run.scenarios) {
        assert.strictEqual(
            isTerminalScenarioStatus(sc.status),
            true,
            `[${label}] scenario '${sc.id}' remained non-terminal ('${sc.status}') after run finalized`
        );
        for (const st of sc.steps) {
            assert.strictEqual(
                isTerminalStepStatus(st.status),
                true,
                `[${label}] step '${st.id}' inside '${sc.id}' remained non-terminal ('${st.status}') after run finalized`
            );
        }
    }

    const counts = computeExecutionCounts(run);
    assert.strictEqual(counts.running, 0, `[${label}] terminal run must have 0 running cases`);
    assert.strictEqual(counts.pending, 0, `[${label}] terminal run must have 0 pending cases`);
    assert.strictEqual(counts.completed, counts.total, `[${label}] completed (${counts.completed}) must equal total (${counts.total})`);
    assert.strictEqual(
        counts.passed + counts.failedTotal + counts.skipped + counts.notExecuted + counts.unknown + counts.cancelled,
        counts.total,
        `[${label}] exact status partition must reconcile with total`
    );
    assert.strictEqual(counts.executed, counts.passed + counts.failedTotal, `[${label}] executed must equal passed + failedTotal`);

    if (counts.failedTotal > 0) {
        assert.notStrictEqual(run.status, 'passed', `[${label}] run with failing scenarios must never finalize as 'passed'`);
    }
    if (run.status === 'errored') {
        assert.ok(
            run.processError && run.processError.message.trim().length > 0,
            `[${label}] errored run must carry a non-empty processError`
        );
    }
}

suite('Execution State Machine & Native Finalization Regression Suite', () => {
    const ALL_RUN_STATUSES: ExecutionRunStatus[] = ['starting', 'running', 'passed', 'failed', 'cancelled', 'errored'];
    const ALL_EXEC_STATUSES: ExecutionStatus[] = [
        'pending',
        'running',
        'passed',
        'failed',
        'errored',
        'skipped',
        'not_executed',
        'unknown',
        'cancelled',
        'undefined',
        'ambiguous'
    ];

    test('Transition tables: validates every (from, to) pair and guards unknown runtime inputs without throwing', () => {
        for (const from of ALL_RUN_STATUSES) {
            const expected = LEGAL_RUN_TRANSITIONS[from];
            if (isTerminalRunStatus(from)) {
                assert.strictEqual(expected.length, 0, `Terminal run status '${from}' must have zero outgoing transitions`);
            }
            for (const to of ALL_RUN_STATUSES) {
                assert.strictEqual(
                    canTransitionRunStatus(from, to),
                    expected.includes(to),
                    `Run transition ${from} -> ${to} mismatch`
                );
            }
        }

        for (const from of ALL_EXEC_STATUSES) {
            const expectedSc = LEGAL_SCENARIO_TRANSITIONS[from];
            const expectedSt = LEGAL_STEP_TRANSITIONS[from];
            if (isTerminalScenarioStatus(from)) {
                assert.strictEqual(expectedSc.length, 0, `Terminal scenario status '${from}' must have zero outgoing transitions`);
                assert.strictEqual(expectedSt.length, 0, `Terminal step status '${from}' must have zero outgoing transitions`);
            }
            for (const to of ALL_EXEC_STATUSES) {
                assert.strictEqual(canTransitionScenarioStatus(from, to), expectedSc.includes(to));
                assert.strictEqual(canTransitionStepStatus(from, to), expectedSt.includes(to));
            }
        }

        // Regression guard: unrecognized or prototype-key runtime inputs must return false without throwing TypeError
        const bogusInputs = ['corrupt_state', '', 'toString', 'constructor', null, undefined] as unknown as ExecutionRunStatus[];
        for (const bogus of bogusInputs) {
            assert.strictEqual(canTransitionRunStatus(bogus, 'passed'), false);
            assert.strictEqual(canTransitionScenarioStatus(bogus as unknown as ExecutionStatus, 'passed'), false);
            assert.strictEqual(canTransitionStepStatus(bogus as unknown as ExecutionStatus, 'passed'), false);
            assert.strictEqual(isTerminalRunStatus(bogus), false, `Bogus run status '${String(bogus)}' must not be classified as terminal`);
            assert.strictEqual(isTerminalScenarioStatus(bogus as unknown as ExecutionStatus), false);
            assert.strictEqual(isTerminalStepStatus(bogus as unknown as ExecutionStatus), false);
        }
    });

    test('Normal success case: deterministic lifecycle satisfies all run, scenario, step, and count invariants', () => {
        const store = new ExecutionResultStore();
        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'sm-normal-1',
                name: 'Deterministic Suite',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/sm',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 2,
                timestamp: 1000
            });
            for (let i = 1; i <= 2; i++) {
                store.applyEvent({
                    type: 'scenario_enqueued',
                    runId: 'sm-normal-1',
                    scenario: {
                        id: `sc-${i}`,
                        scenarioId: `sc-${i}`,
                        testItemId: `item-${i}`,
                        featureId: 'feat-1',
                        featureName: 'Auth',
                        scenarioName: `Scenario ${i}`,
                        isOutlineExample: false
                    }
                });
            }
            // Mid-run invariant: 2 pending, 0 completed
            assert.strictEqual(computeExecutionCounts(store.getRun('sm-normal-1')!).pending, 2);

            store.applyEvent({ type: 'scenario_started', runId: 'sm-normal-1', scenarioId: 'sc-1', timestamp: 1010 });
            store.applyEvent({ type: 'step_started', runId: 'sm-normal-1', scenarioId: 'sc-1', stepId: 'st-1', keyword: 'Given', text: 'user exists', timestamp: 1015 });
            store.applyEvent({ type: 'step_finished', runId: 'sm-normal-1', scenarioId: 'sc-1', stepId: 'st-1', keyword: 'Given', text: 'user exists', status: 'passed', durationMs: 25, startTime: 1015, endTime: 1040 });
            store.applyEvent({ type: 'scenario_finished', runId: 'sm-normal-1', scenarioId: 'sc-1', status: 'passed', durationMs: 40, endTime: 1050 });

            store.applyEvent({ type: 'scenario_started', runId: 'sm-normal-1', scenarioId: 'sc-2', timestamp: 1060 });
            store.applyEvent({ type: 'scenario_finished', runId: 'sm-normal-1', scenarioId: 'sc-2', status: 'skipped', skipReason: '@wip', endTime: 1065 });

            store.applyEvent({ type: 'run_finished', runId: 'sm-normal-1', timestamp: 1100 });

            const run = store.getRun('sm-normal-1')!;
            assert.strictEqual(run.status, 'passed');
            assert.strictEqual(run.durationMs, 100);
            assert.strictEqual(run.lateDiagnostics, undefined);
            assertTerminalRunInvariants(run, 'normal-success');

            const counts = computeExecutionCounts(run);
            assert.strictEqual(counts.passed, 1);
            assert.strictEqual(counts.skipped, 1);
            assert.strictEqual(counts.executed, 1);
            assert.strictEqual(counts.passRatePercent, 100);
        } finally {
            store.dispose();
        }
    });

    test('Duplicate and out-of-order events preserve authoritative outcomes and record late diagnostics cleanly', () => {
        const store = new ExecutionResultStore();
        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'sm-dup-1',
                name: 'Original Name',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/sm',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 2000
            });
            // Duplicate run_started must be ignored idempotently
            store.applyEvent({
                type: 'run_started',
                runId: 'sm-dup-1',
                name: 'Hijacked Name',
                framework: 'Other',
                mode: 'debug',
                workspaceId: 'file:///ws/other',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 99,
                timestamp: 9999
            });
            assert.strictEqual(store.getRun('sm-dup-1')!.name, 'Original Name');
            assert.strictEqual(store.getRun('sm-dup-1')!.totalSelected, 1);

            // Out-of-order step_started / step_finished / scenario_finished for unknown scenario
            store.applyEvent({ type: 'step_started', runId: 'sm-dup-1', scenarioId: 'ghost-sc', stepId: 'ghost-st', keyword: 'Given', text: 'ghost', timestamp: 2005 });
            store.applyEvent({ type: 'step_finished', runId: 'sm-dup-1', scenarioId: 'ghost-sc', stepId: 'ghost-st', keyword: 'Given', text: 'ghost', status: 'failed', endTime: 2006 });
            store.applyEvent({ type: 'scenario_finished', runId: 'sm-dup-1', scenarioId: 'ghost-sc', status: 'failed', endTime: 2007 });

            // Enqueue + duplicate enqueue by ID and aliased testItemId
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'sm-dup-1',
                scenario: { id: 'sc-1', scenarioId: 'sc-1', testItemId: 'ti-1', featureId: 'f1', featureName: 'F', scenarioName: 'S1', isOutlineExample: false }
            });
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'sm-dup-1',
                scenario: { id: 'sc-1', scenarioId: 'sc-1', testItemId: 'ti-1', featureId: 'f1', featureName: 'F', scenarioName: 'S1 dup', isOutlineExample: false }
            });
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'sm-dup-1',
                scenario: { id: 'sc-1-alias', scenarioId: 'sc-1-alias', testItemId: 'ti-1', featureId: 'f1', featureName: 'F', scenarioName: 'S1 alias', isOutlineExample: false }
            });
            assert.strictEqual(store.getRun('sm-dup-1')!.scenarios.length, 1, 'Duplicate/aliased enqueues must not duplicate scenarios');

            // Step reaches terminal 'passed', then conflicting late step_finished('failed') and out-of-order step_started arrive
            store.applyEvent({ type: 'scenario_started', runId: 'sm-dup-1', scenarioId: 'sc-1', timestamp: 2010 });
            store.applyEvent({ type: 'step_started', runId: 'sm-dup-1', scenarioId: 'sc-1', stepId: 'st-1', keyword: 'Given', text: 'step 1', timestamp: 2015 });
            store.applyEvent({ type: 'step_finished', runId: 'sm-dup-1', scenarioId: 'sc-1', stepId: 'st-1', keyword: 'Given', text: 'step 1', status: 'passed', durationMs: 10, endTime: 2025 });
            store.applyEvent({ type: 'step_finished', runId: 'sm-dup-1', scenarioId: 'sc-1', stepId: 'st-1', keyword: 'Given', text: 'step 1', status: 'failed', error: { message: 'late conflict' }, endTime: 2030 });
            store.applyEvent({ type: 'step_started', runId: 'sm-dup-1', scenarioId: 'sc-1', stepId: 'st-1', keyword: 'Given', text: 'step 1', timestamp: 2035 });

            // Scenario finishes 'passed', then conflicting scenario_finished('failed'), scenario_started, and step_finished arrive
            store.applyEvent({ type: 'scenario_finished', runId: 'sm-dup-1', scenarioId: 'sc-1', status: 'passed', endTime: 2040 });
            store.applyEvent({ type: 'scenario_finished', runId: 'sm-dup-1', scenarioId: 'sc-1', status: 'failed', error: { message: 'late scenario fail' }, endTime: 2045 });
            store.applyEvent({ type: 'scenario_started', runId: 'sm-dup-1', scenarioId: 'sc-1', timestamp: 2046 });
            store.applyEvent({ type: 'step_finished', runId: 'sm-dup-1', scenarioId: 'sc-1', stepId: 'st-late', keyword: 'Then', text: 'late', status: 'failed', endTime: 2047 });

            store.applyEvent({ type: 'run_finished', runId: 'sm-dup-1', timestamp: 2100 });
            const fpBeforeLateMeta = store.getRun('sm-dup-1')!.fingerprint?.id;

            // Post-terminal events must never mutate terminal run or fingerprint
            store.applyEvent({ type: 'run_metadata_updated', runId: 'sm-dup-1', frameworkVersion: '9.9.9' });
            store.applyEvent({ type: 'scenario_enqueued', runId: 'sm-dup-1', scenario: { id: 'sc-late', scenarioId: 'sc-late', featureId: 'f1', featureName: 'F', scenarioName: 'Late', isOutlineExample: false } });
            store.applyEvent({ type: 'scenario_started', runId: 'sm-dup-1', scenarioId: 'sc-late', timestamp: 2110 });
            store.applyEvent({ type: 'scenario_finished', runId: 'sm-dup-1', scenarioId: 'sc-1', status: 'errored', endTime: 2115 });

            const run = store.getRun('sm-dup-1')!;
            assert.strictEqual(run.status, 'passed');
            assert.strictEqual(run.scenarios.length, 1);
            assert.strictEqual(run.scenarios[0].status, 'passed');
            assert.strictEqual(run.scenarios[0].steps.length, 1);
            assert.strictEqual(run.scenarios[0].steps[0].status, 'passed');
            assert.strictEqual(run.fingerprint?.id, fpBeforeLateMeta, 'Fingerprint must remain immutable after terminal run');
            assert.ok((run.lateDiagnostics?.length ?? 0) >= 8, 'All conflicting/late events must be captured in lateDiagnostics');
            assertTerminalRunInvariants(run, 'duplicate-out-of-order');
        } finally {
            store.dispose();
        }
    });

    test('Cancel/error races in both directions preserve the first authoritative terminal status', () => {
        const store = new ExecutionResultStore();
        try {
            // 1. Cancel -> Error race: cancellation wins, late process error is recorded as diagnostic
            store.applyEvent({
                type: 'run_started',
                runId: 'race-cancel-first',
                name: 'Cancel First',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/race',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 3,
                timestamp: 3000
            });
            for (let i = 1; i <= 3; i++) {
                store.applyEvent({
                    type: 'scenario_enqueued',
                    runId: 'race-cancel-first',
                    scenario: { id: `cf-${i}`, scenarioId: `cf-${i}`, featureId: 'f', featureName: 'Race', scenarioName: `Case ${i}`, isOutlineExample: false }
                });
            }
            store.applyEvent({ type: 'scenario_started', runId: 'race-cancel-first', scenarioId: 'cf-1', timestamp: 3010 });
            store.applyEvent({ type: 'scenario_finished', runId: 'race-cancel-first', scenarioId: 'cf-1', status: 'passed', durationMs: 20, endTime: 3030 });
            store.applyEvent({ type: 'scenario_started', runId: 'race-cancel-first', scenarioId: 'cf-2', timestamp: 3035 });
            store.applyEvent({ type: 'step_started', runId: 'race-cancel-first', scenarioId: 'cf-2', stepId: 'cf-st-1', keyword: 'When', text: 'slow action', timestamp: 3040 });

            // User cancels while cf-2 is running and cf-3 is pending
            store.applyEvent({ type: 'run_cancelled', runId: 'race-cancel-first', timestamp: 3100 });
            // Late process error + late finish arrive after SIGKILL
            store.applyEvent({ type: 'run_errored', runId: 'race-cancel-first', error: { message: 'SIGKILL exit code 137', isHookOrProcessError: true }, timestamp: 3110 });
            store.applyEvent({ type: 'run_finished', runId: 'race-cancel-first', status: 'failed', timestamp: 3120 });

            const cancelRun = store.getRun('race-cancel-first')!;
            assert.strictEqual(cancelRun.status, 'cancelled');
            assert.strictEqual(cancelRun.processError, undefined, 'Late run_errored must not overwrite processError on a cancelled run');
            assert.strictEqual(cancelRun.scenarios[0].status, 'passed');
            assert.strictEqual(cancelRun.scenarios[1].status, 'cancelled');
            assert.strictEqual(cancelRun.scenarios[1].steps[0].status, 'cancelled');
            assert.strictEqual(cancelRun.scenarios[2].status, 'cancelled');
            assert.ok(cancelRun.lateDiagnostics?.some(d => d.eventType === 'run_errored' && d.error?.message.includes('SIGKILL')));
            assertTerminalRunInvariants(cancelRun, 'cancel-then-error');

            // 2. Error -> Cancel race: process error wins, running scenario becomes errored, pending becomes not_executed
            store.applyEvent({
                type: 'run_started',
                runId: 'race-error-first',
                name: 'Error First',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/race',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 2,
                timestamp: 4000
            });
            store.applyEvent({ type: 'scenario_enqueued', runId: 'race-error-first', scenario: { id: 'ef-1', scenarioId: 'ef-1', featureId: 'f', featureName: 'Race', scenarioName: 'Running One', isOutlineExample: false } });
            store.applyEvent({ type: 'scenario_enqueued', runId: 'race-error-first', scenario: { id: 'ef-2', scenarioId: 'ef-2', featureId: 'f', featureName: 'Race', scenarioName: 'Pending Two', isOutlineExample: false } });
            store.applyEvent({ type: 'scenario_started', runId: 'race-error-first', scenarioId: 'ef-1', timestamp: 4010 });
            store.applyEvent({ type: 'step_started', runId: 'race-error-first', scenarioId: 'ef-1', stepId: 'ef-st-1', keyword: 'When', text: 'crashes', timestamp: 4015 });

            store.applyEvent({ type: 'run_errored', runId: 'race-error-first', error: { message: 'ImportError: broken hook', isHookOrProcessError: true }, timestamp: 4050 });
            store.applyEvent({ type: 'run_cancelled', runId: 'race-error-first', timestamp: 4060 });

            const errRun = store.getRun('race-error-first')!;
            assert.strictEqual(errRun.status, 'errored');
            assert.strictEqual(errRun.processError?.message, 'ImportError: broken hook');
            assert.strictEqual(errRun.scenarios[0].status, 'errored');
            assert.strictEqual(errRun.scenarios[0].steps[0].status, 'errored');
            assert.strictEqual(errRun.scenarios[1].status, 'not_executed');
            assert.ok(errRun.lateDiagnostics?.some(d => d.eventType === 'run_cancelled'));
            assertTerminalRunInvariants(errRun, 'error-then-cancel');
        } finally {
            store.dispose();
        }
    });

    test('Process failure, empty run, failure-preservation invariant, and malformed terminal event regressions', () => {
        const store = new ExecutionResultStore();
        try {
            // 1. Process failure with blank/missing error still populates non-empty processError and reconciles unreported selected cases
            store.applyEvent({
                type: 'run_started',
                runId: 'proc-fail-blank',
                name: 'Process Crash',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/pf',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 3,
                timestamp: 5000
            });
            store.applyEvent({
                type: 'run_errored',
                runId: 'proc-fail-blank',
                error: { message: '   ' },
                timestamp: 5050
            });
            const pfRun = store.getRun('proc-fail-blank')!;
            assert.strictEqual(pfRun.status, 'errored');
            assert.ok(pfRun.processError && pfRun.processError.message.trim().length > 0);
            assert.strictEqual(computeExecutionCounts(pfRun).notExecuted, 3);
            assertTerminalRunInvariants(pfRun, 'process-failure-blank-error');

            // 2. Empty run (0 selected, 0 scenarios) finalizes cleanly without fabricating pass rate
            store.applyEvent({
                type: 'run_started',
                runId: 'empty-run-0',
                name: 'Empty Selection',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/empty',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 0,
                timestamp: 6000
            });
            store.applyEvent({ type: 'run_finished', runId: 'empty-run-0', timestamp: 6010 });
            const emptyRun = store.getRun('empty-run-0')!;
            assert.strictEqual(emptyRun.status, 'passed');
            const emptyCounts = computeExecutionCounts(emptyRun);
            assert.strictEqual(emptyCounts.total, 0);
            assert.strictEqual(emptyCounts.passRatePercent, undefined);
            assert.strictEqual(emptyCounts.progressPercent, 0);
            assertTerminalRunInvariants(emptyRun, 'empty-run-zero');
            store.selectRun('empty-run-0');
            assert.strictEqual(classifyOverviewState(buildInspectorSnapshot(store)).kind, 'no-results');

            // 3. Empty run with selected cases unreported (exited 0 with 0 events)
            store.applyEvent({
                type: 'run_started',
                runId: 'empty-run-unreported',
                name: 'Unreported Selection',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/empty',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 2,
                timestamp: 6100
            });
            store.applyEvent({ type: 'run_finished', runId: 'empty-run-unreported', timestamp: 6120 });
            const unrepRun = store.getRun('empty-run-unreported')!;
            assert.strictEqual(computeExecutionCounts(unrepRun).unreportedSelected, 2);
            assert.strictEqual(computeExecutionCounts(unrepRun).notExecuted, 2);
            assert.strictEqual(computeExecutionAvailability(unrepRun).isIncompleteRun, true);
            assertTerminalRunInvariants(unrepRun, 'empty-run-unreported');

            // 4. Regression (Defect #2): run_finished('passed') must NEVER override a recorded failed scenario
            store.applyEvent({
                type: 'run_started',
                runId: 'inconsistent-pass-finish',
                name: 'Inconsistent Runner',
                framework: 'Custom',
                mode: 'run',
                workspaceId: 'file:///ws/inv',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 7000
            });
            store.applyEvent({ type: 'scenario_started', runId: 'inconsistent-pass-finish', scenarioId: 's-fail', featureId: 'f', featureName: 'F', scenarioName: 'Fails', timestamp: 7010 });
            store.applyEvent({ type: 'scenario_finished', runId: 'inconsistent-pass-finish', scenarioId: 's-fail', status: 'failed', error: { message: 'AssertionError' }, endTime: 7020 });
            store.applyEvent({ type: 'run_finished', runId: 'inconsistent-pass-finish', status: 'passed', timestamp: 7030 });
            const upgradedRun = store.getRun('inconsistent-pass-finish')!;
            assert.strictEqual(upgradedRun.status, 'failed', 'Recorded failing scenario must prevent run_finished("passed") from marking run passed');
            assert.ok(upgradedRun.lateDiagnostics?.some(d => d.attemptedStatus === 'passed'));
            assertTerminalRunInvariants(upgradedRun, 'failure-preservation');

            // 5. Regression (Defect #3): malformed run_finished status must NOT strand run in 'running'
            store.applyEvent({
                type: 'run_started',
                runId: 'malformed-terminal-status',
                name: 'Malformed Terminal',
                framework: 'Custom',
                mode: 'run',
                workspaceId: 'file:///ws/inv',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 8000
            });
            store.applyEvent({ type: 'scenario_started', runId: 'malformed-terminal-status', scenarioId: 's-ok', featureId: 'f', featureName: 'F', scenarioName: 'Passes', timestamp: 8010 });
            store.applyEvent({ type: 'scenario_finished', runId: 'malformed-terminal-status', scenarioId: 's-ok', status: 'passed', endTime: 8020 });
            store.applyEvent({
                type: 'run_finished',
                runId: 'malformed-terminal-status',
                status: 'bogus_runner_token' as unknown as ExecutionRunStatus,
                timestamp: 8030
            });
            const malformedRun = store.getRun('malformed-terminal-status')!;
            assert.strictEqual(malformedRun.status, 'passed', 'Malformed run_finished status must fall back to derived terminal outcome instead of staying running');
            assertTerminalRunInvariants(malformedRun, 'malformed-terminal-fallback');
        } finally {
            store.dispose();
        }
    });

    test('Native GherkinTestController finalization integration: cancel/error race, process failure, and healthy recovery stay in lockstep', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-sm-regression-'));
        const featurePath = path.join(tempDir, 'state_machine.feature');
        fs.writeFileSync(
            featurePath,
            'Feature: State Machine\n  Scenario: First case\n    Given step one\n  Scenario: Second case\n    Given step two\n',
            'utf8'
        );
        const featureUri = vscode.Uri.file(featurePath);
        const configDiags = vscode.languages.createDiagnosticCollection('sm-regression-config');
        const configService = new ConfigurationService(configDiags, { load: async () => null });
        const store = new ExecutionResultStore();

        let mode: 'cancel_race' | 'process_failure' | 'healthy' = 'cancel_race';
        let activeCts: vscode.CancellationTokenSource | undefined;

        const syntheticAdapter: ExecutionAdapter = {
            id: 'SyntheticSM',
            displayName: 'SyntheticSM',
            frameworkKey: 'synthetic-sm',
            capabilities: BEHAVE_CAPABILITIES,
            supportsWorkspace: () => true,
            async runTarget(context: ExecutionRunContext): Promise<ExecutionTargetResult> {
                const firstLeaf = context.resolveScenario(2, 'First case');
                const secondLeaf = context.resolveScenario(4, 'Second case');
                if (mode === 'cancel_race') {
                    if (firstLeaf) {
                        context.onEvent({
                            type: 'scenario_started',
                            runId: context.runId,
                            scenarioId: firstLeaf.id,
                            testItemId: firstLeaf.testItemId,
                            featureId: firstLeaf.featureId,
                            featureName: firstLeaf.featureName,
                            featureUri: firstLeaf.featureUri,
                            scenarioName: firstLeaf.scenarioName,
                            line: firstLeaf.line,
                            timestamp: Date.now()
                        });
                    }
                    // Cancel mid-run, then return a non-zero exit code to simulate SIGKILL race
                    activeCts?.cancel();
                    return { exitCode: 137, executionEventsEmitted: 1 };
                }
                if (mode === 'process_failure') {
                    context.onDiagnostic?.({
                        kind: 'spawn_error',
                        message: 'Synthetic runner crashed during startup (ENOENT).',
                        priority: 'startup'
                    });
                    return { exitCode: 127, executionEventsEmitted: 0 };
                }
                const leaves = [firstLeaf, secondLeaf].filter((x): x is NonNullable<typeof x> => Boolean(x));
                for (const leaf of leaves) {
                    context.onEvent({
                        type: 'scenario_started',
                        runId: context.runId,
                        scenarioId: leaf.id,
                        testItemId: leaf.testItemId,
                        featureId: leaf.featureId,
                        featureName: leaf.featureName,
                        featureUri: leaf.featureUri,
                        scenarioName: leaf.scenarioName,
                        line: leaf.line,
                        timestamp: Date.now()
                    });
                    context.onEvent({
                        type: 'scenario_finished',
                        runId: context.runId,
                        scenarioId: leaf.id,
                        status: 'passed',
                        durationMs: 12,
                        endTime: Date.now()
                    });
                }
                return { exitCode: 0, executionEventsEmitted: leaves.length * 2 };
            }
        };
        const registry = new ExecutionAdapterRegistry(syntheticAdapter);

        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const controller = new GherkinTestController(
            mockCtx,
            configService,
            `gherkin-sm-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
            store,
            registry
        );

        try {
            const priv = controller as any;
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);

            const executeNativeRun = async (): Promise<{ endCount: number; outcomes: Array<{ id: string; outcome: string }> }> => {
                const outcomes: Array<{ id: string; outcome: string }> = [];
                let endCount = 0;
                const origCreate = priv.controller.createTestRun;
                priv.controller.createTestRun = (req: vscode.TestRunRequest) => {
                    const run = origCreate.call(priv.controller, req);
                    run.passed = (it: vscode.TestItem) => { outcomes.push({ id: it.id, outcome: 'passed' }); };
                    run.failed = (it: vscode.TestItem) => { outcomes.push({ id: it.id, outcome: 'failed' }); };
                    run.errored = (it: vscode.TestItem) => { outcomes.push({ id: it.id, outcome: 'errored' }); };
                    run.skipped = (it: vscode.TestItem) => { outcomes.push({ id: it.id, outcome: 'skipped' }); };
                    run.end = () => { endCount++; };
                    return run;
                };
                activeCts = new vscode.CancellationTokenSource();
                try {
                    await priv.runHandler(new vscode.TestRunRequest([fileItem]), activeCts.token, 'run');
                } finally {
                    priv.controller.createTestRun = origCreate;
                    activeCts.dispose();
                    activeCts = undefined;
                }
                return { endCount, outcomes };
            };

            // 1. Cancel/Error race: native TestRun ends once, Inspector preserves 'cancelled' and records late exit 137 diagnostic
            mode = 'cancel_race';
            const cancelNative = await executeNativeRun();
            assert.strictEqual(cancelNative.endCount, 1, 'Native TestRun.end() must be called exactly once on cancel/error race');
            const cancelRun = store.getLatestRun()!;
            assert.strictEqual(cancelRun.status, 'cancelled');
            assert.ok(cancelRun.lateDiagnostics?.some(d => d.eventType === 'run_errored' && d.error?.message.includes('137')));
            assertTerminalRunInvariants(cancelRun, 'native-cancel-race');

            // 2. Process failure before any scenario runs: native marks error + ends once, Inspector records errored + processError
            mode = 'process_failure';
            const failNative = await executeNativeRun();
            assert.strictEqual(failNative.endCount, 1, 'Native TestRun.end() must be called exactly once on process failure');
            assert.ok(failNative.outcomes.some(o => o.outcome === 'failed' || o.outcome === 'errored'));
            const failRun = store.getLatestRun()!;
            assert.strictEqual(failRun.status, 'errored');
            assert.ok(failRun.processError?.message.includes('ENOENT'));
            assertTerminalRunInvariants(failRun, 'native-process-failure');

            // 3. Recovery: subsequent healthy run succeeds cleanly in both native Testing and Inspector
            mode = 'healthy';
            const okNative = await executeNativeRun();
            assert.strictEqual(okNative.endCount, 1);
            assert.strictEqual(okNative.outcomes.filter(o => o.outcome === 'passed').length, 2);
            const okRun = store.getLatestRun()!;
            assert.strictEqual(okRun.status, 'passed');
            assert.strictEqual(okRun.lateDiagnostics, undefined);
            assert.strictEqual(isFailureStatus(okRun.scenarios[0].status), false);
            assertTerminalRunInvariants(okRun, 'native-healthy-recovery');
        } finally {
            controller.dispose();
            store.dispose();
            configDiags.dispose();
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    test('Incomplete unknown scenario outcome upgrades run_finished from passed to errored', () => {
        const store = new ExecutionResultStore();
        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'run-unknown-upgrade',
                name: 'Unknown Upgrade Run',
                framework: 'pytest-bdd',
                mode: 'run',
                workspaceId: 'file:///ws',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 2,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'scenario_started',
                runId: 'run-unknown-upgrade',
                scenarioId: 'sc-pass',
                featureName: 'Core',
                featureUri: 'file:///ws/features/core.feature',
                scenarioName: 'Pass',
                line: 2,
                timestamp: 1010
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'run-unknown-upgrade',
                scenarioId: 'sc-pass',
                status: 'passed',
                endTime: 1020
            });
            store.applyEvent({
                type: 'scenario_started',
                runId: 'run-unknown-upgrade',
                scenarioId: 'sc-unknown',
                featureName: 'Core',
                featureUri: 'file:///ws/features/core.feature',
                scenarioName: 'Incomplete',
                line: 6,
                timestamp: 1025
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'run-unknown-upgrade',
                scenarioId: 'sc-unknown',
                status: 'unknown',
                endTime: 1030
            });
            store.applyEvent({
                type: 'run_finished',
                runId: 'run-unknown-upgrade',
                status: 'passed',
                timestamp: 1040
            });

            const run = store.getRun('run-unknown-upgrade')!;
            assert.strictEqual(run.status, 'errored', 'Run with an unknown scenario must never finalize as passed');
            assert.ok(run.lateDiagnostics?.some(d => d.eventType === 'run_finished'));
            assertTerminalRunInvariants(run, 'unknown-scenario-upgrade');
        } finally {
            store.dispose();
        }
    });

    test('Native GherkinTestController finalization lockstep with PytestBddExecutionAdapter on cancel, exit 5, and zero-event exit 0', async () => {
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-sm-pytest-'));
        const featPath = path.join(tempDir, 'features', 'auth.feature');
        const testPath = path.join(tempDir, 'tests', 'test_auth.py');
        fs.mkdirSync(path.dirname(featPath), { recursive: true });
        fs.mkdirSync(path.dirname(testPath), { recursive: true });
        fs.writeFileSync(
            featPath,
            'Feature: Auth\n  Scenario: Sign in\n    Given a user\n',
            'utf8'
        );
        fs.writeFileSync(
            testPath,
            'from pytest_bdd import scenarios\nscenarios("../features/auth.feature")\n',
            'utf8'
        );

        const rootUri = vscode.Uri.file(tempDir);
        const featUri = vscode.Uri.file(featPath);
        const rootCanon = canonicalizeResourceUri(rootUri.toString());
        const featCanon = canonicalizeResourceUri(featUri.toString());
        const configDiags = vscode.languages.createDiagnosticCollection('sm-pytest-config');
        const configService = new ConfigurationService(configDiags, {
            load: async () => ({ framework: 'pytest-bdd' } as any)
        });
        const store = new ExecutionResultStore();
        const origGetWsFolder = vscode.workspace.getWorkspaceFolder;
        (vscode.workspace as any).getWorkspaceFolder = () => ({
            uri: rootUri,
            name: 'sm-pytest-root',
            index: 0
        });

        let simMode: 'cancel' | 'exit5' | 'zero_events_ok' = 'exit5';
        let spawnCount = 0;
        let activeCts: vscode.CancellationTokenSource | undefined;

        const pytestAdapter = new PytestBddExecutionAdapter({
            extensionPath: path.resolve(__dirname, '../../../'),
            isWorkspaceTrustedOverride: true,
            explicitInterpreter: process.execPath,
            spawnFn: (() => {
                spawnCount++;
                const { EventEmitter } = require('events');
                const child = new EventEmitter();
                child.stdout = new EventEmitter();
                child.stderr = new EventEmitter();
                child.pid = 424242;
                child.killed = false;
                child.kill = () => {
                    child.killed = true;
                    setTimeout(() => child.emit('close', null, 'SIGTERM'), 5);
                    return true;
                };
                setTimeout(() => {
                    if (simMode === 'cancel') {
                        activeCts?.cancel();
                        child.emit('close', null, 'SIGTERM');
                    } else if (simMode === 'exit5') {
                        child.emit('close', 5, null);
                    } else {
                        child.emit('close', 0, null);
                    }
                }, 10);
                return child;
            }) as any
        });
        const registry = new ExecutionAdapterRegistry(pytestAdapter, [pytestAdapter]);
        const editorService = new PytestBddEditorIntelligenceService(configService);
        const controller = new GherkinTestController(
            { subscriptions: [], extensionPath: path.resolve(__dirname, '../../../') } as unknown as vscode.ExtensionContext,
            configService,
            `sm-pytest-lockstep-${Date.now()}`,
            store,
            registry,
            editorService
        );

        try {
            await controller.indexFeatureFile(featUri);
            const normalizedCol = normalizePytestBddCollectionPayload(
                {
                    schemaVersion: 1,
                    exitStatus: 0,
                    rootPath: tempDir,
                    bddItems: [
                        {
                            nodeid: 'tests/test_auth.py::test_sign_in',
                            modulePath: testPath,
                            moduleRelPath: 'tests/test_auth.py',
                            functionName: 'test_sign_in',
                            functionLine: 2,
                            featurePath: featPath,
                            featureRelPath: 'features/auth.feature',
                            featureName: 'Auth',
                            scenarioName: 'Sign in',
                            scenarioLine: 2,
                            isOutline: false
                        }
                    ],
                    ordinaryPytestItemCount: 0,
                    deselectedBddCount: 0,
                    deselectedOrdinaryCount: 0
                },
                {
                    projectRootCanonicalUri: rootCanon,
                    projectRootPath: tempDir,
                    collectionId: 'sm-lockstep-col'
                }
            );
            assert.strictEqual(normalizedCol.ok, true);
            await controller.applyPytestBddCollectionReport(rootUri, (normalizedCol as { ok: true; report: any }).report);

            const priv = controller as any;
            const fileItem = priv.controller.items.get(featCanon) ??
                Array.from(priv.controller.items as Iterable<[string, vscode.TestItem]>)[0]?.[1];
            assert.ok(fileItem, 'Expected indexed pytest-bdd feature TestItem');
            const scItem = priv.findItemByLineRecursive(fileItem, 2) as vscode.TestItem;
            assert.ok(scItem, 'Expected indexed pytest-bdd scenario TestItem at line 2');

            const runNative = async () => {
                let endCount = 0;
                const outcomes: string[] = [];
                const origCreate = priv.controller.createTestRun.bind(priv.controller);
                priv.controller.createTestRun = (req: vscode.TestRunRequest) => {
                    const run = origCreate(req);
                    run.passed = () => { outcomes.push('passed'); };
                    run.failed = () => { outcomes.push('failed'); };
                    run.errored = () => { outcomes.push('errored'); };
                    run.skipped = () => { outcomes.push('skipped'); };
                    run.end = () => { endCount++; };
                    return run;
                };
                activeCts = new vscode.CancellationTokenSource();
                try {
                    await priv.runHandler(new vscode.TestRunRequest([scItem]), activeCts.token, 'run');
                } finally {
                    priv.controller.createTestRun = origCreate;
                    activeCts.dispose();
                    activeCts = undefined;
                }
                return { endCount, outcomes };
            };

            // 1. Exit code 5 (no tests collected) -> errored, single TestRun.end()
            simMode = 'exit5';
            const resExit5 = await runNative();
            assert.strictEqual(spawnCount, 1, 'Exit code 5 test must actually spawn PytestBddExecutionAdapter');
            assert.strictEqual(resExit5.endCount, 1, 'Exit code 5 must settle TestRun.end() exactly once');
            const runExit5 = store.getLatestRun()!;
            assert.strictEqual(runExit5.status, 'errored', `exit5 error=${runExit5.processError?.message}`);
            assertTerminalRunInvariants(runExit5, 'pytest-native-exit5');

            // 2. Exit code 0 with zero events -> errored (never false pass), single TestRun.end()
            simMode = 'zero_events_ok';
            const resZero = await runNative();
            assert.strictEqual(spawnCount, 2, 'Zero-event exit 0 test must actually spawn PytestBddExecutionAdapter');
            assert.strictEqual(resZero.endCount, 1, 'Zero-event exit 0 must settle TestRun.end() exactly once');
            assert.strictEqual(resZero.outcomes.includes('passed'), false, 'Zero-event exit 0 must never mark native item passed');
            const runZero = store.getLatestRun()!;
            assert.strictEqual(runZero.status, 'errored', `zero error=${runZero.processError?.message}`);
            assertTerminalRunInvariants(runZero, 'pytest-native-zero-events');

            // 3. Mid-run cancellation -> cancelled, single TestRun.end()
            simMode = 'cancel';
            const resCancel = await runNative();
            assert.strictEqual(spawnCount, 3, 'Cancel test must actually spawn PytestBddExecutionAdapter');
            assert.strictEqual(resCancel.endCount, 1, 'Cancelled pytest-bdd run must settle TestRun.end() exactly once');
            const runCancel = store.getLatestRun()!;
            assert.strictEqual(runCancel.status, 'cancelled', `cancel error=${runCancel.processError?.message}`);
            assertTerminalRunInvariants(runCancel, 'pytest-native-cancel');
        } finally {
            (vscode.workspace as any).getWorkspaceFolder = origGetWsFolder;
            controller.dispose();
            editorService.dispose();
            store.dispose();
            configDiags.dispose();
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
});
