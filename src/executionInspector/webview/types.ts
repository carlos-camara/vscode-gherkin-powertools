import * as vscode from 'vscode';
import {
    CumulativeStepCost,
    ExecutionCapabilities,
    ExecutionCounts,
    ExecutionError,
    ExecutionFingerprint,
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

export interface InspectorScenarioView extends Omit<ScenarioExecution, 'steps' | 'error' | 'output'> {
    steps: InspectorStepView[];
    error?: InspectorErrorView;
    output: string;
    sourceFreshness?: ScenarioSourceFreshness;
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
    outlineResultsByScenarioId?: Record<string, ScenarioOutlineResultsView>;
    scenarios: InspectorScenarioView[];
    output: string;
    outputTruncated?: boolean;
    processError?: InspectorErrorView;
    lateDiagnostics?: LateExecutionDiagnostic[];
}

export interface InspectorSnapshot {
    runs: InspectorRunSummary[];
    selectedRun?: InspectorRunDetail;
    selection: ExecutionSelectionState;
    uiState?: InspectorUiState;
    isWorkspaceTrusted: boolean;
    hasWorkspaceFolders: boolean;
    isExecutionSidebarVisible: boolean;
}

export type InspectorWebviewMessage =
    | { type: 'ready' }
    | { type: 'selectRun'; runId: string }
    | { type: 'selectCompareRun'; compareRunId: string }
    | { type: 'selectTab'; tab: InspectorTab; scenarioId?: string; stepId?: string }
    | { type: 'selectScenario'; scenarioId: string; tab?: InspectorTab; stepId?: string }
    | { type: 'syncUiState'; uiState: Partial<InspectorUiState> }
    | { type: 'toggleOutput'; showOutput: boolean }
    | { type: 'openSource'; uri: string; line?: number }
    | { type: 'openStepImplementation'; runId: string; scenarioId: string; stepId: string }
    | { type: 'resolveStepImpl'; runId: string; scenarioId: string; stepId: string }
    | { type: 'copyText'; text: string; label?: string }
    | { type: 'rerunScenario'; runId: string; scenarioId: string }
    | { type: 'rerunFailed'; runId: string }
    | { type: 'rerunRun'; runId: string }
    | { type: 'debugScenario'; runId: string; scenarioId: string }
    | { type: 'exportMarkdown'; runId: string }
    | { type: 'openTestingView' }
    | { type: 'openExecutionSidebar' }
    | { type: 'openNativeOutput' };
