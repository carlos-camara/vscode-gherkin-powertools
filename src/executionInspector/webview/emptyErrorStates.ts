import {
    ExecutionRun,
    InspectorTab,
    computeExecutionAvailability,
    computeExecutionCounts
} from '../models';
import { InspectorSnapshot } from './types';

export type ExecutionEmptyErrorKind =
    | 'ready'
    | 'no-run'
    | 'no-selection'
    | 'no-results'
    | 'unsupported'
    | 'process-error'
    | 'cancelled'
    | 'no-failures';

export type ExecutionStateActionId =
    | 'open-testing-view'
    | 'open-manage-trust'
    | 'open-diagnostics'
    | 'open-execution-settings'
    | 'toggle-output'
    | 'open-native-output'
    | 'select-run-button'
    | 'select-tab'
    | 'rerun-run';

export interface ExecutionStateAction {
    label: string;
    action: ExecutionStateActionId;
    primary?: boolean;
    runId?: string;
    tab?: InspectorTab;
}

export interface ExecutionStateDescriptor {
    kind: ExecutionEmptyErrorKind;
    title: string;
    description: string;
    actions: ExecutionStateAction[];
}

export interface SidebarAnalysisStateSummary {
    hasRun: boolean;
    hasProcessError: boolean;
    isCancelled: boolean;
    isUnsupportedTrust: boolean;
    isNonCleanZeroFailures: boolean;
    failuresIconKind: 'error' | 'neutral' | 'passed';
    failuresDescription?: string;
    failuresTooltip: string;
}

/**
 * Normalizes potentially missing or blank metadata fields from partial or synthetic runs
 * so UI surfaces never render empty parentheses or blank headers.
 */
export function normalizeRunMetadataText(value: string | undefined | null, fallback: string): string {
    if (typeof value !== 'string') {
        return fallback;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : fallback;
}

/**
 * Classifies the primary empty/error/unsupported state for the Execution Inspector
 * Overview surface from a normalized `InspectorSnapshot`.
 */
export function classifyOverviewState(snapshot: InspectorSnapshot): ExecutionStateDescriptor {
    const run = snapshot.selectedRun;
    if (!run) {
        if (!snapshot.isWorkspaceTrusted && snapshot.runs.length === 0) {
            return {
                kind: 'unsupported',
                title: 'Test Execution Disabled in Restricted Mode',
                description: 'This workspace is currently untrusted. Trust the workspace to run or debug Gherkin tests and inspect live execution results.',
                actions: [
                    { label: 'Manage Workspace Trust', action: 'open-manage-trust', primary: true },
                    { label: 'Open Native Testing View', action: 'open-testing-view' }
                ]
            };
        }
        if (!snapshot.hasWorkspaceFolders && snapshot.runs.length === 0) {
            return {
                kind: 'unsupported',
                title: 'No Workspace Folder Open',
                description: 'Open a folder containing Gherkin .feature files to discover and run tests in the Execution Inspector.',
                actions: [
                    { label: 'Open Native Testing View', action: 'open-testing-view', primary: true },
                    { label: 'Diagnose Workspace', action: 'open-diagnostics' }
                ]
            };
        }
        if (snapshot.runs.length > 0) {
            const latest = snapshot.runs[0];
            return {
                kind: 'no-selection',
                title: 'No Execution Selected',
                description: `${snapshot.runs.length} recent execution${snapshot.runs.length === 1 ? ' is' : 's are'} available in this session. Select a run to inspect its summary, timeline, and failures.`,
                actions: [
                    { label: `Inspect Run #${latest.sequenceNumber}`, action: 'select-run-button', primary: true, runId: latest.id },
                    { label: 'Open Native Testing View', action: 'open-testing-view' }
                ]
            };
        }
        return {
            kind: 'no-run',
            title: 'No Executions Recorded Yet',
            description: 'Launch any feature, scenario, or Scenario Outline example from the native VS Code Testing view to explore live pass rates, execution maps, step waterfalls, and clustered failures here.',
            actions: [
                { label: 'Open Native Testing View', action: 'open-testing-view', primary: true },
                { label: 'Diagnose Workspace', action: 'open-diagnostics' }
            ]
        };
    }

    if (run.processError) {
        const firstLine = normalizeRunMetadataText(
            run.processError.message ? run.processError.message.split('\n')[0] : '',
            'Execution process failed without diagnostic output.'
        );
        const actions: ExecutionStateAction[] = [
            { label: 'View Execution Output', action: 'toggle-output', primary: true },
            { label: 'Diagnose Workspace', action: 'open-diagnostics' },
            { label: 'Execution Settings', action: 'open-execution-settings' }
        ];
        return {
            kind: 'process-error',
            title: `Execution Process Error (Run #${run.sequenceNumber})`,
            description: firstLine,
            actions
        };
    }

    if (run.status === 'cancelled' && run.scenarios.length === 0) {
        return {
            kind: 'cancelled',
            title: `Execution Cancelled Before Results (Run #${run.sequenceNumber})`,
            description: 'The run was cancelled before the test runner reported any scenario results.',
            actions: [
                { label: 'View Execution Output', action: 'toggle-output', primary: true },
                { label: 'Open Native Testing View', action: 'open-testing-view' }
            ]
        };
    }

    if (!run.isActive && run.scenarios.length === 0) {
        return {
            kind: 'no-results',
            title: `No Results Reported (Run #${run.sequenceNumber})`,
            description: 'The execution finished without reporting any scenarios or Scenario Outline rows. Check the runner output or workspace configuration.',
            actions: [
                { label: 'View Execution Output', action: 'toggle-output', primary: true },
                { label: 'Diagnose Workspace', action: 'open-diagnostics' },
                { label: 'Open Native Testing View', action: 'open-testing-view' }
            ]
        };
    }

    return {
        kind: 'ready',
        title: normalizeRunMetadataText(run.name, `Run #${run.sequenceNumber}`),
        description: '',
        actions: []
    };
}

/**
 * Classifies the Timeline tab state so empty, cancelled, process-error, and unsupported
 * step-granularity runs each present truthful messaging and actionable commands.
 */
export function classifyTimelineState(snapshot: InspectorSnapshot): ExecutionStateDescriptor {
    const run = snapshot.selectedRun;
    if (!run) {
        return classifyOverviewState(snapshot);
    }

    if (run.scenarios.length === 0) {
        if (run.processError) {
            return {
                kind: 'process-error',
                title: 'Timeline Unavailable Due to Process Error',
                description: normalizeRunMetadataText(
                    run.processError.message ? run.processError.message.split('\n')[0] : '',
                    'The test runner exited with an error before recording any scenarios.'
                ),
                actions: [
                    { label: 'View Execution Output', action: 'toggle-output', primary: true },
                    { label: 'Open Failures', action: 'select-tab', tab: 'failures' },
                    { label: 'Diagnose Workspace', action: 'open-diagnostics' }
                ]
            };
        }
        if (run.status === 'cancelled') {
            return {
                kind: 'cancelled',
                title: 'Execution Cancelled Before Scenarios Ran',
                description: 'No scenario timeline events were recorded before cancellation.',
                actions: [
                    { label: 'View Execution Output', action: 'toggle-output', primary: true },
                    { label: 'Open Native Testing View', action: 'open-testing-view' }
                ]
            };
        }
        return {
            kind: 'no-results',
            title: run.isActive ? 'Waiting for Scenario Events...' : 'No Scenarios Recorded in This Run',
            description: run.isActive
                ? 'The test runner is active and has not reported its first scenario yet.'
                : 'No scenarios or Scenario Outline rows were reported in this execution.',
            actions: [
                { label: 'View Execution Output', action: 'toggle-output', primary: true },
                { label: 'Open Native Testing View', action: 'open-testing-view' }
            ]
        };
    }

    if (!run.capabilities.stepStatus) {
        return {
            kind: 'unsupported',
            title: 'Step-Level Timeline Not Supported by Framework',
            description: `The active framework (${normalizeRunMetadataText(run.framework, 'Unknown')}) does not emit step-level execution events. Scenario-level outcomes remain available.`,
            actions: [
                { label: 'View Overview', action: 'select-tab', tab: 'overview' }
            ]
        };
    }

    return {
        kind: 'ready',
        title: 'Execution Timeline',
        description: '',
        actions: []
    };
}

/**
 * Classifies the Failures tab state so process errors, cancelled runs, zero-result runs,
 * and clean zero-failure runs are never conflated or blank.
 */
export function classifyFailuresState(snapshot: InspectorSnapshot): ExecutionStateDescriptor {
    const run = snapshot.selectedRun;
    if (!run) {
        return classifyOverviewState(snapshot);
    }

    const failedCount = run.counts.failedTotal;
    if (failedCount > 0) {
        return {
            kind: 'ready',
            title: `${failedCount} Failure${failedCount === 1 ? '' : 's'}`,
            description: '',
            actions: []
        };
    }

    if (run.processError) {
        return {
            kind: 'process-error',
            title: 'Execution Process Failure',
            description: normalizeRunMetadataText(
                run.processError.message,
                'The test runner failed without producing an error message. Inspect the output panel or run workspace diagnostics.'
            ),
            actions: [
                { label: 'View Execution Output', action: 'toggle-output', primary: true },
                { label: 'VS Code Output', action: 'open-native-output' },
                { label: 'Diagnose Workspace', action: 'open-diagnostics' },
                { label: 'Execution Settings', action: 'open-execution-settings' }
            ]
        };
    }

    if (run.status === 'cancelled') {
        return {
            kind: 'cancelled',
            title: `Execution Cancelled — No Failures Recorded (Run #${run.sequenceNumber})`,
            description: run.counts.executed > 0
                ? `Run was cancelled after ${run.counts.executed} executed scenario${run.counts.executed === 1 ? '' : 's'} (${run.counts.completed}/${run.counts.total} completed) with no reported failures.`
                : 'Run was cancelled before any scenarios finished executing.',
            actions: [
                { label: 'View Overview', action: 'select-tab', tab: 'overview', primary: true },
                { label: 'View Execution Output', action: 'toggle-output' }
            ]
        };
    }

    if (run.counts.total === 0) {
        return {
            kind: 'no-results',
            title: `No Test Cases Selected in Run #${run.sequenceNumber}`,
            description: 'No executable scenarios or Scenario Outline rows were selected or discovered in this run.',
            actions: [
                { label: 'Open Native Testing View', action: 'open-testing-view', primary: true },
                { label: 'View Execution Output', action: 'toggle-output' }
            ]
        };
    }

    if (run.counts.executed === 0) {
        return {
            kind: 'no-results',
            title: `No Failures — 0 Executed in Run #${run.sequenceNumber}`,
            description: `No scenarios executed to a pass/fail outcome (${run.counts.completed}/${run.counts.total} completed as skipped, not executed, cancelled, or unknown).`,
            actions: [
                { label: 'View Overview', action: 'select-tab', tab: 'overview', primary: true },
                { label: 'View Execution Output', action: 'toggle-output' }
            ]
        };
    }

    const nonExecBits: string[] = [];
    if (run.counts.notExecuted > 0) { nonExecBits.push(`${run.counts.notExecuted} not executed`); }
    if (run.counts.unknown > 0) { nonExecBits.push(`${run.counts.unknown} unknown`); }
    if (run.counts.cancelled > 0) { nonExecBits.push(`${run.counts.cancelled} cancelled`); }

    return {
        kind: 'no-failures',
        title: `Zero Failures in Run #${run.sequenceNumber}`,
        description: nonExecBits.length > 0
            ? `All ${run.counts.executed} executed scenario${run.counts.executed === 1 ? '' : 's'} passed (${nonExecBits.join(', ')}).`
            : 'Every executed scenario passed cleanly.',
        actions: [
            { label: 'View Overview', action: 'select-tab', tab: 'overview', primary: true },
            { label: 'Open Timeline', action: 'select-tab', tab: 'timeline' }
        ]
    };
}

/**
 * Classifies the sidebar Execution Analysis state so the Failures item never displays a
 * misleading green pass checkmark before the first run, on process errors, or on cancelled/empty runs.
 */
export function classifySidebarAnalysisState(
    run: ExecutionRun | undefined,
    isWorkspaceTrusted: boolean
): SidebarAnalysisStateSummary {
    if (!run) {
        return {
            hasRun: false,
            hasProcessError: false,
            isCancelled: false,
            isUnsupportedTrust: !isWorkspaceTrusted,
            isNonCleanZeroFailures: true,
            failuresIconKind: 'neutral',
            failuresDescription: !isWorkspaceTrusted ? 'Restricted Mode' : 'No run yet',
            failuresTooltip: !isWorkspaceTrusted
                ? 'Test execution is disabled in Restricted Mode. Trust the workspace to run tests.'
                : 'No test executions recorded in this session yet.'
        };
    }

    const counts = computeExecutionCounts(run);
    const availability = computeExecutionAvailability(run);
    const failureCount = counts.failedTotal;
    const hasProcessError = Boolean(run.processError);
    const isCancelled = run.status === 'cancelled';

    if (failureCount > 0) {
        return {
            hasRun: true,
            hasProcessError,
            isCancelled,
            isUnsupportedTrust: !isWorkspaceTrusted,
            isNonCleanZeroFailures: false,
            failuresIconKind: 'error',
            failuresTooltip: 'Detailed failure inspection, stack traces, and rerun/debug actions'
        };
    }

    if (hasProcessError) {
        return {
            hasRun: true,
            hasProcessError: true,
            isCancelled,
            isUnsupportedTrust: !isWorkspaceTrusted,
            isNonCleanZeroFailures: true,
            failuresIconKind: 'error',
            failuresDescription: 'Process Error',
            failuresTooltip: normalizeRunMetadataText(
                run.processError?.message ? `Process Error: ${run.processError.message.split('\n')[0]}` : '',
                'The test runner failed with a process error. Inspect Execution Output or run Diagnose Workspace.'
            )
        };
    }

    if (isCancelled) {
        return {
            hasRun: true,
            hasProcessError: false,
            isCancelled: true,
            isUnsupportedTrust: !isWorkspaceTrusted,
            isNonCleanZeroFailures: true,
            failuresIconKind: 'neutral',
            failuresDescription: 'Cancelled',
            failuresTooltip: 'Execution was cancelled with 0 reported failures.'
        };
    }

    if (counts.total === 0) {
        return {
            hasRun: true,
            hasProcessError: false,
            isCancelled: false,
            isUnsupportedTrust: !isWorkspaceTrusted,
            isNonCleanZeroFailures: true,
            failuresIconKind: 'neutral',
            failuresDescription: 'No results',
            failuresTooltip: 'No test cases were selected or discovered in this run.'
        };
    }

    if (counts.executed === 0) {
        return {
            hasRun: true,
            hasProcessError: false,
            isCancelled: false,
            isUnsupportedTrust: !isWorkspaceTrusted,
            isNonCleanZeroFailures: true,
            failuresIconKind: 'neutral',
            failuresDescription: '0 executed',
            failuresTooltip: '0 scenarios executed to a pass/fail outcome.'
        };
    }

    if (availability.isIncompleteRun) {
        return {
            hasRun: true,
            hasProcessError: false,
            isCancelled: false,
            isUnsupportedTrust: !isWorkspaceTrusted,
            isNonCleanZeroFailures: true,
            failuresIconKind: 'neutral',
            failuresDescription: 'Incomplete',
            failuresTooltip: '0 failures reported, but the run ended incomplete.'
        };
    }

    return {
        hasRun: true,
        hasProcessError: false,
        isCancelled: false,
        isUnsupportedTrust: !isWorkspaceTrusted,
        isNonCleanZeroFailures: false,
        failuresIconKind: 'passed',
        failuresTooltip: 'Zero failures: every executed scenario passed cleanly.'
    };
}
