import { WebviewProtocolVersion } from '../../webview/messagingPrimitives';
import * as vscode from 'vscode';
import {
    CumulativeStepCost,
    ExecutionCapabilities,
    ExecutionCounts,
    ExecutionError,
    ExecutionFingerprint,
    ExecutionMemoryBudgetSnapshot,
    ExecutionMetadataAvailability,
    ExecutionRun,
    ExecutionSelectionState,
    FailureCluster,
    FeatureBreakdownEntry,
    InspectorTab,
    InspectorUiState,
    LateExecutionDiagnostic,
    PerformanceSummary,
    RunComparisonDelta,
    ScenarioExecution,
    ScenarioOutlineResultsView,
    ScenarioSourceFreshness,
    StepExecution,
    TagBreakdownEntry
} from '../models';

export interface ExecutionTargetRunner {
    rerunTarget(uri: vscode.Uri, line?: number): Promise<{ executed: boolean; reason?: string }>;
    rerunTargets?(
        targets: Array<{ uri: vscode.Uri; line?: number }>
    ): Promise<{ executed: boolean; resolvedCount: number; skippedCount: number; reason?: string }>;
    rerunRun?(runId: string): Promise<{ executed: boolean; reason?: string }>;
    debugTarget(uri: vscode.Uri, line?: number): Promise<{ executed: boolean; reason?: string }>;
}

export interface ExecutionSidebarVisibilitySource {
    isVisible(): boolean;
    readonly onDidChangeVisibility: vscode.Event<boolean>;
}

export interface InspectorRunSummary {
    id: string;
    sequenceNumber: number;
    name: string;
    framework: string;
    mode: 'run' | 'debug';
    workspaceId: string;
    workspaceName?: string;
    status: ExecutionRun['status'];
    isActive: boolean;
    isHistorical: boolean;
    startTime: number;
    endTime?: number;
    durationMs?: number;
    counts: ExecutionCounts;
}

export interface InspectorStackLink {
    filePath: string;
    uri: string;
    line: number;
    displayPath: string;
}

export interface InspectorErrorView extends ExecutionError {
    stackLinks: InspectorStackLink[];
}

export interface InspectorStepView extends StepExecution {
    error?: InspectorErrorView;
}

export interface InspectorScenarioStepCounts {
    passed: number;
    failed: number;
    skipped: number;
}

export interface InspectorFailedStepSummary {
    keyword?: string;
    text: string;
    line?: number;
    isHook?: boolean;
}

export interface InspectorScenarioView extends Omit<ScenarioExecution, 'steps' | 'error' | 'output' | 'workspaceId' | 'framework' | 'scenarioId' | 'timingComplete'> {
    workspaceId?: string;
    framework?: string;
    scenarioId?: string;
    timingComplete?: boolean;
    steps: InspectorStepView[];
    error?: InspectorErrorView;
    output: string;
    sourceFreshness?: ScenarioSourceFreshness;
    /** True when heavy per-scenario details (steps, full stack trace, scenario output) are deferred until requested. */
    detailsDeferred?: boolean;
    /** Total recorded step count (present even when `steps` is deferred). */
    stepCount?: number;
    /** Compact step status counts for failed-scenario summary cards when `steps` is deferred. */
    stepCounts?: InspectorScenarioStepCounts;
    /** Redacted headline of the failing step for compact failure cards when `steps` is deferred. */
    failedStepSummary?: InspectorFailedStepSummary;
    /** True when this scenario captured non-empty output in the store. */
    hasOutput?: boolean;
}

export interface InspectorRunDetail {
    id: string;
    sequenceNumber: number;
    name: string;
    framework: string;
    mode: 'run' | 'debug';
    workspaceId: string;
    workspaceName?: string;
    status: ExecutionRun['status'];
    isActive: boolean;
    isHistorical: boolean;
    hasStaleSources?: boolean;
    hasDeletedSources?: boolean;
    /** Deduplicated non-current source freshness map keyed by featureUri for compact deferred snapshots. */
    sourceFreshnessByUri?: Record<string, ScenarioSourceFreshness>;
    capabilities: ExecutionCapabilities;
    availability: ExecutionMetadataAvailability;
    fingerprint?: ExecutionFingerprint;
    startTime: number;
    endTime?: number;
    durationMs?: number;
    counts: ExecutionCounts;
    performance: PerformanceSummary;
    cumulativeStepCosts: CumulativeStepCost[];
    featureBreakdown: FeatureBreakdownEntry[];
    tagBreakdown: TagBreakdownEntry[];
    failureClusters: FailureCluster[];
    comparisonDelta?: RunComparisonDelta;
    comparableRuns: Array<{ id: string; sequenceNumber: number; name: string }>;
    /** Deduplicated Scenario Outline tables keyed by outline identity (O(R) JSON size). */
    outlineResultsByKey?: Record<string, ScenarioOutlineResultsView>;
    /** Compact `scenarioId -> outlineKey` lookup pointing into `outlineResultsByKey`. */
    outlineKeyByScenarioId?: Record<string, string>;
    /** Direct per-scenario lookup populated for small runs (<= 50 outline rows) or selected scenario. */
    outlineResultsByScenarioId?: Record<string, ScenarioOutlineResultsView>;
    scenarios: InspectorScenarioView[];
    output: string;
    /** True when full run output is deferred until the Output Drawer is opened. */
    outputDeferred?: boolean;
    /** True when this run has non-empty execution output stored on the host. */
    hasOutput?: boolean;
    outputTruncated?: boolean;
    outputOmittedChars?: number;
    memoryTrimmed?: boolean;
    processError?: InspectorErrorView;
    lateDiagnostics?: LateExecutionDiagnostic[];
}

export interface InspectorSnapshot {
    /** Monotonic snapshot revision emitted by the controller to guard on-demand detail responses. */
    revision?: number;
    runs: InspectorRunSummary[];
    selectedRun?: InspectorRunDetail;
    selection: ExecutionSelectionState;
    uiState?: InspectorUiState;
    memoryBudget?: ExecutionMemoryBudgetSnapshot;
    isWorkspaceTrusted: boolean;
    hasWorkspaceFolders: boolean;
    isExecutionSidebarVisible: boolean;
}

export interface InspectorUpdateMetrics {
    fullSnapshotsSent: number;
    incrementalPatchesSent: number;
    selectionPatchesSent: number;
    outputPatchesSent: number;
    detailPatchesSent: number;
    staleDetailRequestsIgnored: number;
    skippedWhileHidden: number;
    droppedDeliveries: number;
    coalescedEvents: number;
    terminalFlushes: number;
    resyncsOnRevealOrReopen: number;
}

export type InspectorHostMessage =
    | {
        protocolVersion: WebviewProtocolVersion;
        type: 'snapshot';
        version?: number;
        payload: InspectorSnapshot;
    }
    | {
        protocolVersion: WebviewProtocolVersion;
        type: 'selection_patch';
        version: number;
        selection: ExecutionSelectionState;
        isExecutionSidebarVisible?: boolean;
    }
    | {
        protocolVersion: WebviewProtocolVersion;
        type: 'output_patch';
        version: number;
        runId: string;
        outputDelta: string;
        scenarioId?: string;
        scenarioOutputDelta?: string;
    }
    | {
        protocolVersion: WebviewProtocolVersion;
        type: 'scenario_detail_patch';
        version: number;
        runId: string;
        revision: number;
        scenario: InspectorScenarioView;
    }
    | {
        protocolVersion: WebviewProtocolVersion;
        type: 'run_output_patch';
        version: number;
        runId: string;
        revision: number;
        output: string;
        outputTruncated?: boolean;
        outputOmittedChars?: number;
    };

export type InspectorWebviewMessage =
    | { protocolVersion?: WebviewProtocolVersion; type: 'ready' }
    | { protocolVersion?: WebviewProtocolVersion; type: 'selectRun'; runId: string }
    | { protocolVersion?: WebviewProtocolVersion; type: 'selectCompareRun'; compareRunId: string }
    | { protocolVersion?: WebviewProtocolVersion; type: 'selectTab'; tab: InspectorTab; scenarioId?: string; stepId?: string }
    | { protocolVersion?: WebviewProtocolVersion; type: 'selectScenario'; scenarioId: string; tab?: InspectorTab; stepId?: string }
    | { protocolVersion?: WebviewProtocolVersion; type: 'syncUiState'; uiState: Partial<InspectorUiState> }
    | { protocolVersion?: WebviewProtocolVersion; type: 'toggleOutput'; showOutput: boolean }
    | { protocolVersion?: WebviewProtocolVersion; type: 'openSource'; uri: string; line?: number }
    | { protocolVersion?: WebviewProtocolVersion; type: 'openStepImplementation'; runId: string; scenarioId: string; stepId: string }
    | { protocolVersion?: WebviewProtocolVersion; type: 'resolveStepImpl'; runId: string; scenarioId: string; stepId: string }
    | { protocolVersion?: WebviewProtocolVersion; type: 'requestScenarioDetail'; runId: string; revision: number; scenarioId: string }
    | { protocolVersion?: WebviewProtocolVersion; type: 'requestRunOutput'; runId: string; revision: number }
    | { protocolVersion?: WebviewProtocolVersion; type: 'copyText'; text: string; label?: string }
    | { protocolVersion?: WebviewProtocolVersion; type: 'rerunScenario'; runId: string; scenarioId: string }
    | { protocolVersion?: WebviewProtocolVersion; type: 'rerunFailed'; runId: string }
    | { protocolVersion?: WebviewProtocolVersion; type: 'rerunRun'; runId: string }
    | { protocolVersion?: WebviewProtocolVersion; type: 'debugScenario'; runId: string; scenarioId: string }
    | { protocolVersion?: WebviewProtocolVersion; type: 'exportMarkdown'; runId: string }
    | { protocolVersion?: WebviewProtocolVersion; type: 'openTestingView' }
    | { protocolVersion?: WebviewProtocolVersion; type: 'openExecutionSidebar' }
    | { protocolVersion?: WebviewProtocolVersion; type: 'openNativeOutput' }
    | { protocolVersion?: WebviewProtocolVersion; type: 'openManageTrust' }
    | { protocolVersion?: WebviewProtocolVersion; type: 'openDiagnostics' }
    | { protocolVersion?: WebviewProtocolVersion; type: 'openExecutionSettings' };
