import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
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
    SourceLocationRef,
    StepExecution,
    TagBreakdownEntry,
    assessHistoricalSourceFreshness,
    buildAllScenarioOutlineResults,
    computeCumulativeStepCosts,
    computeExecutionAvailability,
    computeExecutionCounts,
    computeFailureClusters,
    computeFeatureBreakdown,
    computePerformanceSummary,
    computeRunComparisonDelta,
    computeTagBreakdown,
    cleanErrorMessageForDisplay,
    createDefaultInspectorUiState,
    extractExceptionType,
    extractStackTraceLocations,
    formatExecutionSummaryMarkdown,
    getExecutableLeafScenarios,
    isFailureStatus,
    isTerminalRunStatus,
    normalizeCanonicalComparisonUri,
    stripAnsi
} from './models';
import { ExecutionResultStore } from './store';
import { SymbolCache } from '../cache';
import { dialectService } from '../dialect';
import { isAllowedOpenFileUri, safeJsonForInlineScript } from '../statistics';
import { SourceLocationPresenter } from '../utils/sourceLocationPresenter';
import { ResourceIdentity } from '../utils/resourceIdentity';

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

const VALID_TABS = new Set<InspectorTab>(['overview', 'timeline', 'failures']);
const VALID_MAP_VIEWS = new Set(['auto', 'list', 'grid', 'features']);
const VALID_MAP_SORTS = new Set(['default', 'slowest', 'failures', 'name']);
const VALID_FEATURE_SORTS = new Set(['default', 'failures', 'slowest', 'passRate', 'name']);
const VALID_FAILED_VIEWS = new Set(['auto', 'grouped', 'scenarios']);
const VALID_PERF_VIEWS = new Set(['cumulative', 'scenarios', 'steps']);
const VALID_TIMELINE_SORTS = new Set(['order', 'slowest', 'failures', 'name']);
const VALID_OUTPUT_SCOPES = new Set(['run', 'scenario']);
const VALID_STATUS_FILTERS = new Set(['all', 'passed', 'failed', 'running', 'pending', 'skipped', 'not_executed', 'unknown', 'cancelled']);
const MAX_COPY_TEXT_LENGTH = 200_000;
const MAX_FILTER_STRING_LENGTH = 256;

/**
 * Strictly validates untrusted messages posted from the webview before executing
 * any extension host action.
 */
export function validateInspectorMessage(raw: unknown): InspectorWebviewMessage | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return undefined;
    }
    const msg = raw as Record<string, unknown>;
    if (typeof msg.type !== 'string') {
        return undefined;
    }

    switch (msg.type) {
        case 'ready':
        case 'openTestingView':
        case 'openExecutionSidebar':
        case 'openNativeOutput':
            return { type: msg.type };

        case 'selectRun':
        case 'rerunFailed':
        case 'rerunRun':
        case 'exportMarkdown':
            if (typeof msg.runId !== 'string' || msg.runId.trim().length === 0 || msg.runId.length > 256) {
                return undefined;
            }
            return { type: msg.type, runId: msg.runId };

        case 'selectCompareRun':
            if (typeof msg.compareRunId !== 'string' || msg.compareRunId.length > 256) {
                return undefined;
            }
            return { type: 'selectCompareRun', compareRunId: msg.compareRunId };

        case 'selectTab': {
            if (typeof msg.tab !== 'string' || !VALID_TABS.has(msg.tab as InspectorTab)) {
                return undefined;
            }
            const scenarioId = typeof msg.scenarioId === 'string' && msg.scenarioId.length <= 512
                ? msg.scenarioId
                : undefined;
            const stepId = typeof msg.stepId === 'string' && msg.stepId.length <= 512
                ? msg.stepId
                : undefined;
            return stepId !== undefined
                ? { type: 'selectTab', tab: msg.tab as InspectorTab, scenarioId, stepId }
                : { type: 'selectTab', tab: msg.tab as InspectorTab, scenarioId };
        }

        case 'selectScenario': {
            if (typeof msg.scenarioId !== 'string' || msg.scenarioId.trim().length === 0 || msg.scenarioId.length > 512) {
                return undefined;
            }
            const tab = typeof msg.tab === 'string' && VALID_TABS.has(msg.tab as InspectorTab)
                ? (msg.tab as InspectorTab)
                : undefined;
            const stepId = typeof msg.stepId === 'string' && msg.stepId.length <= 512
                ? msg.stepId
                : undefined;
            return { type: 'selectScenario', scenarioId: msg.scenarioId, tab, stepId };
        }

        case 'syncUiState': {
            if (!msg.uiState || typeof msg.uiState !== 'object' || Array.isArray(msg.uiState)) {
                return undefined;
            }
            const rawUi = msg.uiState as Record<string, unknown>;
            const sanitized: Partial<InspectorUiState> = {};
            if (typeof rawUi.mapFilter === 'string' && VALID_STATUS_FILTERS.has(rawUi.mapFilter)) {
                sanitized.mapFilter = rawUi.mapFilter;
            }
            if (typeof rawUi.mapSearch === 'string' && rawUi.mapSearch.length <= MAX_FILTER_STRING_LENGTH) {
                sanitized.mapSearch = rawUi.mapSearch;
            }
            if (typeof rawUi.mapTagFilter === 'string' && rawUi.mapTagFilter.length <= MAX_FILTER_STRING_LENGTH) {
                sanitized.mapTagFilter = rawUi.mapTagFilter;
            }
            if (typeof rawUi.mapViewMode === 'string' && VALID_MAP_VIEWS.has(rawUi.mapViewMode)) {
                sanitized.mapViewMode = rawUi.mapViewMode as InspectorUiState['mapViewMode'];
            }
            if (typeof rawUi.mapSort === 'string' && VALID_MAP_SORTS.has(rawUi.mapSort)) {
                sanitized.mapSort = rawUi.mapSort as InspectorUiState['mapSort'];
            }
            if (typeof rawUi.featureSort === 'string' && VALID_FEATURE_SORTS.has(rawUi.featureSort)) {
                sanitized.featureSort = rawUi.featureSort as InspectorUiState['featureSort'];
            }
            if (typeof rawUi.failedSummaryView === 'string' && VALID_FAILED_VIEWS.has(rawUi.failedSummaryView)) {
                sanitized.failedSummaryView = rawUi.failedSummaryView as InspectorUiState['failedSummaryView'];
            }
            if (typeof rawUi.perfView === 'string' && VALID_PERF_VIEWS.has(rawUi.perfView)) {
                sanitized.perfView = rawUi.perfView as InspectorUiState['perfView'];
            }
            if (typeof rawUi.timelineSearch === 'string' && rawUi.timelineSearch.length <= MAX_FILTER_STRING_LENGTH) {
                sanitized.timelineSearch = rawUi.timelineSearch;
            }
            if (typeof rawUi.timelineStatusFilter === 'string' && VALID_STATUS_FILTERS.has(rawUi.timelineStatusFilter)) {
                sanitized.timelineStatusFilter = rawUi.timelineStatusFilter;
            }
            if (typeof rawUi.timelineSort === 'string' && VALID_TIMELINE_SORTS.has(rawUi.timelineSort)) {
                sanitized.timelineSort = rawUi.timelineSort as InspectorUiState['timelineSort'];
            }
            if (rawUi.selectedStepId === null || rawUi.selectedStepId === '') {
                sanitized.selectedStepId = undefined;
            } else if (typeof rawUi.selectedStepId === 'string' && rawUi.selectedStepId.length <= 512) {
                sanitized.selectedStepId = rawUi.selectedStepId;
            }
            if (typeof rawUi.failureSearch === 'string' && rawUi.failureSearch.length <= MAX_FILTER_STRING_LENGTH) {
                sanitized.failureSearch = rawUi.failureSearch;
            }
            if (typeof rawUi.failureClusterId === 'string' && rawUi.failureClusterId.length <= MAX_FILTER_STRING_LENGTH) {
                sanitized.failureClusterId = rawUi.failureClusterId;
            }
            if (typeof rawUi.regressionsOnly === 'boolean') {
                sanitized.regressionsOnly = rawUi.regressionsOnly;
            }
            if (typeof rawUi.outputScope === 'string' && VALID_OUTPUT_SCOPES.has(rawUi.outputScope)) {
                sanitized.outputScope = rawUi.outputScope as InspectorUiState['outputScope'];
            }
            if (typeof rawUi.outputSearch === 'string' && rawUi.outputSearch.length <= MAX_FILTER_STRING_LENGTH) {
                sanitized.outputSearch = rawUi.outputSearch;
            }
            return { type: 'syncUiState', uiState: sanitized };
        }

        case 'toggleOutput':
            if (typeof msg.showOutput !== 'boolean') {
                return undefined;
            }
            return { type: 'toggleOutput', showOutput: msg.showOutput };

        case 'openSource': {
            if (typeof msg.uri !== 'string' || msg.uri.trim().length === 0 || msg.uri.length > 2048) {
                return undefined;
            }
            const uri = isAllowedOpenFileUri(msg.uri);
            if (!uri) {
                return undefined;
            }
            let line: number | undefined;
            if (msg.line !== undefined) {
                if (typeof msg.line !== 'number' || !Number.isFinite(msg.line) || msg.line < 1 || msg.line > 1_000_000) {
                    return undefined;
                }
                line = Math.floor(msg.line);
            }
            return { type: 'openSource', uri: uri.toString(), line };
        }

        case 'resolveStepImpl':
        case 'openStepImplementation':
            if (
                typeof msg.runId !== 'string' || msg.runId.length === 0 || msg.runId.length > 256 ||
                typeof msg.scenarioId !== 'string' || msg.scenarioId.length === 0 || msg.scenarioId.length > 512 ||
                typeof msg.stepId !== 'string' || msg.stepId.length === 0 || msg.stepId.length > 512
            ) {
                return undefined;
            }
            return {
                type: msg.type,
                runId: msg.runId,
                scenarioId: msg.scenarioId,
                stepId: msg.stepId
            };

        case 'copyText':
            if (typeof msg.text !== 'string' || msg.text.length > MAX_COPY_TEXT_LENGTH) {
                return undefined;
            }
            return {
                type: 'copyText',
                text: msg.text,
                label: typeof msg.label === 'string' && msg.label.length <= 64 ? msg.label : undefined
            };

        case 'rerunScenario':
        case 'debugScenario':
            if (
                typeof msg.runId !== 'string' || msg.runId.length === 0 || msg.runId.length > 256 ||
                typeof msg.scenarioId !== 'string' || msg.scenarioId.length === 0 || msg.scenarioId.length > 512
            ) {
                return undefined;
            }
            return {
                type: msg.type,
                runId: msg.runId,
                scenarioId: msg.scenarioId
            };

        default:
            return undefined;
    }
}

function enrichErrorForView(err: ExecutionError | undefined, workspaceRootPath?: string): InspectorErrorView | undefined {
    if (!err) {
        return undefined;
    }
    const cleanMsg = stripAnsi(err.message);
    const cleanStack = err.stackTrace ? stripAnsi(err.stackTrace) : undefined;
    const rawLocations = [
        ...extractStackTraceLocations(cleanMsg),
        ...(cleanStack ? extractStackTraceLocations(cleanStack) : [])
    ];
    const stackLinks: InspectorStackLink[] = [];
    const seen = new Set<string>();
    for (const loc of rawLocations) {
        try {
            const isWinAbs = /^[A-Za-z]:[\\/]/.test(loc.filePath);
            const isAbs = isWinAbs || path.isAbsolute(loc.filePath);
            const resolvedPath = isAbs
                ? loc.filePath
                : (workspaceRootPath ? path.resolve(workspaceRootPath, loc.filePath) : loc.filePath);
            if (!isAbs && !path.isAbsolute(resolvedPath)) {
                continue;
            }
            const uri = vscode.Uri.file(resolvedPath).toString();
            const key = `${uri}:${loc.line}`;
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
            stackLinks.push({
                filePath: resolvedPath,
                uri,
                line: loc.line,
                displayPath: resolvedPath.split(/[\\/]/).pop() || path.basename(resolvedPath)
            });
        } catch {
            // Skip invalid path references
        }
    }
    const inferredLocation = err.location || (stackLinks.length > 0
        ? { uri: stackLinks[0].uri, line: stackLinks[0].line, displayPath: stackLinks[0].displayPath }
        : undefined);
    const inferredExceptionType = err.exceptionType || extractExceptionType(cleanMsg) || (cleanStack ? extractExceptionType(cleanStack) : undefined);
    return {
        ...err,
        message: cleanErrorMessageForDisplay(cleanMsg),
        stackTrace: cleanStack,
        exceptionType: inferredExceptionType,
        location: inferredLocation,
        stackLinks
    };
}

/**
 * Projects the framework-independent `ExecutionResultStore` into a clean,
 * serializable snapshot consumed by the Execution Inspector webview.
 */
export function buildInspectorSnapshot(
    store: ExecutionResultStore,
    compareRunId?: string,
    isExecutionSidebarVisible: boolean = true,
    uiState?: InspectorUiState
): InspectorSnapshot {
    const allRuns = store.getAllRuns();
    const latestId = allRuns[0]?.id;
    const selectedRun = store.getSelectedRun();
    const selection = store.getSelection();

    const runs: InspectorRunSummary[] = allRuns.map((run) => {
        const isActive = !isTerminalRunStatus(run.status);
        return {
            id: run.id,
            sequenceNumber: run.sequenceNumber,
            name: run.name,
            framework: run.framework,
            mode: run.mode,
            workspaceId: run.workspaceId,
            workspaceName: run.workspaceName,
            status: run.status,
            isActive,
            isHistorical: !isActive && run.id !== latestId,
            startTime: run.startTime,
            endTime: run.endTime,
            durationMs: isActive ? Math.max(0, Date.now() - run.startTime) : run.durationMs,
            counts: computeExecutionCounts(run)
        };
    });

    let selectedRunDetail: InspectorRunDetail | undefined;
    if (selectedRun) {
        const isActive = !isTerminalRunStatus(selectedRun.status);
        const counts = computeExecutionCounts(selectedRun);
        const performance = computePerformanceSummary(selectedRun, 6);
        const cumulativeStepCosts = computeCumulativeStepCosts(selectedRun, 6);
        const featureBreakdown = computeFeatureBreakdown(selectedRun);
        const tagBreakdown = computeTagBreakdown(selectedRun);
        const failureClusters = computeFailureClusters(selectedRun);
        const comparableRuns = allRuns
            .filter(r =>
                r.id !== selectedRun.id &&
                isTerminalRunStatus(r.status) &&
                r.workspaceId === selectedRun.workspaceId &&
                r.framework.trim().toLowerCase() === selectedRun.framework.trim().toLowerCase()
            )
            .map(r => ({ id: r.id, sequenceNumber: r.sequenceNumber, name: r.name }));
        const requestedBase = compareRunId ? store.getRun(compareRunId) : undefined;
        const baselineRun =
            requestedBase &&
            requestedBase.id !== selectedRun.id &&
            requestedBase.workspaceId === selectedRun.workspaceId &&
            requestedBase.framework.trim().toLowerCase() === selectedRun.framework.trim().toLowerCase()
                ? requestedBase
                : store.getPreviousCompletedRun(selectedRun.id);
        const comparisonDelta = computeRunComparisonDelta(selectedRun, baselineRun);

        const leafScenarios = getExecutableLeafScenarios(selectedRun);
        // Read-only freshness probe of recorded source files: never mutates stored historical
        // metadata and never re-parses edited files to reconstruct past results.
        const sourceFreshnessByUri: Record<string, ScenarioSourceFreshness> = {};
        let hasStaleSources = false;
        let hasDeletedSources = false;
        for (const sc of leafScenarios) {
            if (!sc.featureUri) {
                continue;
            }
            const parsedUri = isAllowedOpenFileUri(sc.featureUri);
            const canonicalKey = normalizeCanonicalComparisonUri(sc.featureUri);
            if (!canonicalKey || sourceFreshnessByUri[canonicalKey]) {
                continue;
            }
            const recordedSnap =
                selectedRun.sourceSnapshots?.[canonicalKey] ??
                (parsedUri ? selectedRun.sourceSnapshots?.[ResourceIdentity.getCanonicalUriString(parsedUri)] : undefined);
            let liveProbe: { exists: boolean; contentHash?: string } | undefined;
            if (parsedUri && parsedUri.scheme === 'file') {
                try {
                    const docCanonical = ResourceIdentity.getCanonicalUriString(parsedUri);
                    const openDoc = vscode.workspace.textDocuments.find(
                        d => ResourceIdentity.getCanonicalUriString(d.uri) === docCanonical
                    );
                    if (openDoc && openDoc.isDirty) {
                        liveProbe = {
                            exists: true,
                            contentHash: crypto.createHash('sha256').update(openDoc.getText(), 'utf8').digest('hex')
                        };
                    } else if (fs.existsSync(parsedUri.fsPath)) {
                        const rawBuf = fs.readFileSync(parsedUri.fsPath);
                        liveProbe = {
                            exists: true,
                            contentHash: crypto.createHash('sha256').update(rawBuf).digest('hex')
                        };
                    } else {
                        liveProbe = { exists: false };
                    }
                } catch {
                    liveProbe = undefined;
                }
            }
            const freshness = assessHistoricalSourceFreshness(sc.featureUri, recordedSnap, liveProbe);
            sourceFreshnessByUri[canonicalKey] = freshness;
            if (freshness.state === 'modified') {
                hasStaleSources = true;
            } else if (freshness.state === 'deleted') {
                hasDeletedSources = true;
            }
        }

        const outlineResultsByScenarioId = buildAllScenarioOutlineResults(selectedRun, {
            isWorkspaceTrusted: vscode.workspace.isTrusted,
            sourceFreshnessByUri
        });

        let workspaceRootPath: string | undefined;
        if (selectedRun.workspaceId && selectedRun.workspaceId.startsWith('file:')) {
            try {
                workspaceRootPath = vscode.Uri.parse(selectedRun.workspaceId).fsPath;
            } catch {
                workspaceRootPath = undefined;
            }
        }
        const deletedCanonicalUris = new Set<string>();
        for (const [k, freshness] of Object.entries(sourceFreshnessByUri)) {
            if (freshness.state === 'deleted') {
                deletedCanonicalUris.add(k);
            }
        }
        const availability = computeExecutionAvailability(selectedRun, deletedCanonicalUris);

        selectedRunDetail = {
            id: selectedRun.id,
            sequenceNumber: selectedRun.sequenceNumber,
            name: selectedRun.name,
            framework: selectedRun.framework,
            mode: selectedRun.mode,
            workspaceId: selectedRun.workspaceId,
            workspaceName: selectedRun.workspaceName,
            status: selectedRun.status,
            isActive,
            isHistorical: !isActive && selectedRun.id !== latestId,
            hasStaleSources,
            hasDeletedSources,
            capabilities: { ...selectedRun.capabilities },
            availability,
            fingerprint: selectedRun.fingerprint,
            startTime: selectedRun.startTime,
            endTime: selectedRun.endTime,
            durationMs: isActive
                ? (Number.isFinite(selectedRun.startTime) ? Math.max(0, Date.now() - selectedRun.startTime) : undefined)
                : selectedRun.durationMs,
            counts,
            performance,
            cumulativeStepCosts,
            featureBreakdown,
            tagBreakdown,
            failureClusters,
            comparisonDelta,
            comparableRuns,
            outlineResultsByScenarioId,
            scenarios: leafScenarios.map(sc => {
                const canonicalKey = normalizeCanonicalComparisonUri(sc.featureUri);
                const sourceFreshness = canonicalKey && sourceFreshnessByUri[canonicalKey]
                    ? sourceFreshnessByUri[canonicalKey]
                    : { state: 'unknown' as const, reason: 'Source file identity was not recorded for this execution.' };
                return {
                    ...sc,
                    sourceFreshness,
                    steps: sc.steps.map(st => ({
                        ...st,
                        output: st.output ? stripAnsi(st.output) : undefined,
                        error: enrichErrorForView(st.error, workspaceRootPath)
                    })),
                    error: enrichErrorForView(sc.error, workspaceRootPath),
                    output: stripAnsi(sc.output)
                };
            }),
            output: stripAnsi(selectedRun.output),
            outputTruncated: selectedRun.outputTruncated,
            processError: enrichErrorForView(selectedRun.processError, workspaceRootPath),
            lateDiagnostics: selectedRun.lateDiagnostics ? [...selectedRun.lateDiagnostics] : undefined
        };
    }

    const resolvedSelection: ExecutionSelectionState = {
        ...selection,
        runId: selectedRun?.id
    };
    if (selectedRunDetail && resolvedSelection.scenarioId) {
        const matchedSc = selectedRunDetail.scenarios.find(
            s => s.id === resolvedSelection.scenarioId || s.exampleId === resolvedSelection.scenarioId
        );
        if (!matchedSc) {
            resolvedSelection.scenarioId = undefined;
            resolvedSelection.exampleId = undefined;
            resolvedSelection.stepId = undefined;
        } else {
            resolvedSelection.scenarioId = matchedSc.id;
            resolvedSelection.exampleId = matchedSc.exampleId;
            if (resolvedSelection.stepId && !matchedSc.steps.some(st => st.id === resolvedSelection.stepId)) {
                resolvedSelection.stepId = undefined;
            }
        }
    } else if (!selectedRunDetail) {
        resolvedSelection.scenarioId = undefined;
        resolvedSelection.exampleId = undefined;
        resolvedSelection.stepId = undefined;
    }

    return {
        runs,
        selectedRun: selectedRunDetail,
        selection: resolvedSelection,
        uiState: uiState ? { ...uiState } : undefined,
        isWorkspaceTrusted: vscode.workspace.isTrusted,
        hasWorkspaceFolders: Boolean(vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0),
        isExecutionSidebarVisible
    };
}

/**
 * Generates the static, nonce-protected HTML shell for the shared Gherkin Execution Inspector webview.
 * Designed with a calm, native VS Code visual hierarchy, theme variables, strict CSP,
 * zero external assets/CDNs, and zero inline event handlers.
 */
export function getExecutionInspectorHtml(options: {
    nonce: string;
    cspSource: string;
    initialSnapshot: InspectorSnapshot;
}): string {
    const { nonce, cspSource, initialSnapshot } = options;
    const serializedSnapshot = safeJsonForInlineScript(initialSnapshot);

    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
<title>Gherkin Execution Inspector</title>
<style nonce="${nonce}">
:root {
    --ei-bg: var(--vscode-editor-background);
    --ei-surface: color-mix(in srgb, var(--vscode-sideBar-background, var(--vscode-editorWidget-background)) 78%, var(--vscode-editor-background));
    --ei-card: color-mix(in srgb, var(--vscode-foreground) 3%, var(--vscode-editor-background));
    --ei-card-hover: color-mix(in srgb, var(--vscode-foreground) 5.5%, var(--vscode-editor-background));
    --ei-fg: var(--vscode-foreground);
    --ei-muted: var(--vscode-descriptionForeground);
    --ei-hairline: color-mix(in srgb, var(--vscode-foreground) 10%, transparent);
    --ei-hairline-strong: color-mix(in srgb, var(--vscode-foreground) 17%, transparent);
    --ei-hover: color-mix(in srgb, var(--vscode-foreground) 6.5%, transparent);
    --ei-active: var(--vscode-list-activeSelectionBackground, rgba(10,132,255,0.2));
    --ei-focus: var(--vscode-focusBorder, #0a84ff);
    --ei-btn-bg: var(--vscode-button-background, #0a84ff);
    --ei-btn-fg: var(--vscode-button-foreground, #ffffff);
    --ei-btn-hover: var(--vscode-button-hoverBackground, #0070e0);
    --ei-btn2-bg: color-mix(in srgb, var(--vscode-foreground) 6.5%, transparent);
    --ei-btn2-fg: var(--vscode-foreground);
    --ei-btn2-hover: color-mix(in srgb, var(--vscode-foreground) 11.5%, transparent);
    --ei-input-bg: color-mix(in srgb, var(--vscode-input-background, var(--vscode-editor-background)) 88%, transparent);
    --ei-input-fg: var(--vscode-input-foreground, var(--vscode-foreground));
    --ei-input-border: var(--vscode-input-border, var(--ei-hairline));
    --ei-passed: var(--vscode-testing-iconPassed, #30d158);
    --ei-failed: var(--vscode-testing-iconFailed, #ff453a);
    --ei-errored: var(--vscode-testing-iconErrored, #ff9f0a);
    --ei-amber: var(--vscode-charts-orange, #d97706);
    --ei-running: var(--vscode-charts-blue, #0a84ff);
    --ei-pending: var(--vscode-descriptionForeground, #8e8e93);
    --ei-skipped: var(--vscode-testing-iconSkipped, #8e8e93);
    --ei-warning: var(--vscode-editorWarning-foreground, #ffd60a);
    --ei-purple: var(--vscode-charts-purple, #bf5af2);
    --ei-code-bg: color-mix(in srgb, var(--vscode-foreground) 4.5%, var(--vscode-editor-background));
    --ei-link: var(--vscode-textLink-foreground, #0a84ff);
    --ei-radius-sm: 7px;
    --ei-radius: 12px;
    --ei-radius-lg: 16px;
    --ei-ease: cubic-bezier(0.22, 1, 0.36, 1);
    --ei-mono: var(--vscode-editor-font-family, 'SF Mono', Consolas, 'Courier New', monospace);
}
* { box-sizing: border-box; }
html, body {
    margin: 0;
    padding: 0;
    height: 100%;
    background: var(--ei-bg);
    color: var(--ei-fg);
    font-family: var(--vscode-font-family, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif);
    font-size: var(--vscode-font-size, 13px);
    line-height: 1.45;
    -webkit-font-smoothing: antialiased;
    text-rendering: optimizeLegibility;
}
button, select, input {
    font-family: inherit;
    font-size: inherit;
    color: inherit;
}
button:focus-visible, select:focus-visible, input:focus-visible, [tabindex]:focus-visible {
    outline: 2px solid var(--ei-focus);
    outline-offset: 2px;
}
.ico {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    vertical-align: middle;
}
.app-shell {
    display: flex;
    flex-direction: column;
    height: 100vh;
    overflow: hidden;
}

/* Single Unified Translucent Toolbar */
.unified-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
    flex: 0 0 auto;
    padding: 8px 16px;
    background: color-mix(in srgb, var(--ei-surface) 92%, transparent);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    border-bottom: 1px solid var(--ei-hairline);
    z-index: 30;
    position: relative;
}
.bar-left {
    display: flex;
    align-items: center;
    gap: 8px;
    flex: 1 1 240px;
    min-width: 0;
}
.bar-center {
    display: flex;
    align-items: center;
    justify-content: center;
    flex: 0 0 auto;
}
.bar-right {
    display: flex;
    align-items: center;
    justify-content: flex-end;
    gap: 6px;
    flex: 0 0 auto;
}
@media (max-width: 820px) {
    .bar-left {
        flex: 1 1 100%;
    }
    .bar-center {
        flex: 0 1 auto;
    }
    .bar-right .btn-label {
        display: none;
    }
    .bar-right .btn.icon-pill {
        padding: 5px 8px;
    }
}
@media (max-width: 520px) {
    .seg-btn {
        padding: 4px 9px;
        font-size: 12px;
    }
    .main-content {
        padding: 12px 14px 24px;
    }
}
.brand-mark {
    width: 26px;
    height: 26px;
    border-radius: 8px;
    background: color-mix(in srgb, var(--ei-running) 15%, transparent);
    border: 1px solid color-mix(in srgb, var(--ei-running) 28%, transparent);
    color: var(--ei-running);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
}
/* Popover Run Picker */
.run-picker-wrap {
    position: relative;
    min-width: 0;
    max-width: 340px;
    flex: 0 1 300px;
}
.run-picker-trigger {
    display: flex;
    align-items: center;
    gap: 7px;
    width: 100%;
    min-width: 150px;
    padding: 4.5px 10px;
    border-radius: 8px;
    border: 1px solid var(--ei-hairline-strong);
    background: var(--ei-input-bg);
    color: var(--ei-input-fg);
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    text-align: left;
    transition: border-color 140ms var(--ei-ease), background 140ms var(--ei-ease);
}
.run-picker-trigger:hover {
    background: var(--ei-card-hover);
    border-color: color-mix(in srgb, var(--ei-fg) 26%, transparent);
}
.run-picker-trigger[aria-expanded="true"] {
    border-color: var(--ei-focus);
}
.run-dot {
    width: 7.5px;
    height: 7.5px;
    border-radius: 999px;
    flex-shrink: 0;
    background: var(--ei-skipped);
}
.run-dot.passed { background: var(--ei-passed); }
.run-dot.failed, .run-dot.errored { background: var(--ei-failed); }
.run-dot.running, .run-dot.starting { background: var(--ei-running); animation: eiPulse 1.5s ease-in-out infinite; }
.run-dot.cancelled { background: var(--ei-warning); }
.run-picker-num {
    font-variant-numeric: tabular-nums;
    color: var(--ei-muted);
    font-weight: 600;
    flex-shrink: 0;
}
.run-picker-name {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.run-picker-chevron {
    color: var(--ei-muted);
    flex-shrink: 0;
    margin-left: 2px;
    transition: transform 140ms var(--ei-ease);
}
.run-picker-trigger[aria-expanded="true"] .run-picker-chevron {
    transform: rotate(180deg);
}
.run-picker-menu {
    position: absolute;
    top: calc(100% + 6px);
    left: 0;
    width: min(380px, calc(100vw - 36px));
    max-height: 320px;
    overflow-y: auto;
    padding: 5px;
    border-radius: 12px;
    background: color-mix(in srgb, var(--vscode-editorHoverWidget-background, var(--vscode-editor-background)) 96%, transparent);
    backdrop-filter: blur(18px);
    -webkit-backdrop-filter: blur(18px);
    border: 1px solid var(--ei-hairline-strong);
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.28);
    z-index: 100;
}
.run-picker-item {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    width: 100%;
    padding: 8px 10px;
    border-radius: 8px;
    border: 1px solid transparent;
    background: transparent;
    text-align: left;
    cursor: pointer;
    transition: background 110ms var(--ei-ease);
}
.run-picker-item:hover { background: var(--ei-hover); }
.run-picker-item.selected {
    background: color-mix(in srgb, var(--ei-focus) 14%, transparent);
    border-color: color-mix(in srgb, var(--ei-focus) 36%, transparent);
}
.run-picker-item-body {
    flex: 1 1 auto;
    min-width: 0;
}
.run-picker-item-top {
    display: flex;
    align-items: center;
    gap: 6px;
    font-size: 12.5px;
    font-weight: 600;
}
.run-picker-item-title {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.run-picker-item-sub {
    font-size: 11px;
    color: var(--ei-muted);
    margin-top: 2px;
    font-variant-numeric: tabular-nums;
}
.run-select, .scenario-select, .compare-select {
    appearance: none;
    -webkit-appearance: none;
    background-color: var(--ei-input-bg);
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%238e8e93' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 9px center;
    background-size: 12px 12px;
    color: var(--ei-input-fg);
    border: 1px solid var(--ei-input-border);
    text-overflow: ellipsis;
    overflow: hidden;
    white-space: nowrap;
    cursor: pointer;
    transition: border-color 140ms var(--ei-ease), background-color 140ms var(--ei-ease);
}
.run-select {
    border-radius: 8px;
    padding: 5px 28px 5px 10px;
    max-width: 280px;
    min-width: 120px;
    font-size: 12px;
    font-weight: 500;
}
.run-select:hover, .scenario-select:hover, .compare-select:hover { border-color: var(--ei-hairline-strong); }

/* Segmented Control */
.segmented-control {
    display: inline-flex;
    align-items: center;
    padding: 3px;
    border-radius: 10px;
    background: color-mix(in srgb, var(--ei-fg) 6.5%, transparent);
    border: 1px solid var(--ei-hairline);
    gap: 2px;
}
.seg-btn {
    background: transparent;
    border: 1px solid transparent;
    border-radius: 7px;
    padding: 4.5px 13px;
    cursor: pointer;
    color: var(--ei-muted);
    font-weight: 500;
    font-size: 12.5px;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    transition: background 150ms var(--ei-ease), color 150ms var(--ei-ease), border-color 150ms var(--ei-ease), box-shadow 150ms var(--ei-ease);
}
.seg-btn:hover { color: var(--ei-fg); }
.seg-btn[aria-selected="true"] {
    background: var(--ei-bg);
    color: var(--ei-fg);
    border-color: var(--ei-hairline);
    box-shadow: 0 1px 2px rgba(0, 0, 0, 0.14);
    font-weight: 600;
}
.seg-badge {
    font-size: 10.5px;
    padding: 0.5px 6px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--ei-fg) 9%, transparent);
    color: var(--ei-muted);
    font-variant-numeric: tabular-nums;
}
.seg-btn[aria-selected="true"] .seg-badge { color: var(--ei-fg); }
.seg-badge.has-failures {
    background: color-mix(in srgb, var(--ei-failed) 20%, transparent);
    color: var(--ei-failed);
    font-weight: 600;
}

.meta-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 2.5px 9px;
    border-radius: 999px;
    font-size: 11.5px;
    font-weight: 500;
    border: 1px solid var(--ei-hairline);
    background: var(--ei-card);
    color: var(--ei-muted);
    white-space: nowrap;
}
.meta-pill.status-passed { background: color-mix(in srgb, var(--ei-passed) 13%, transparent); border-color: color-mix(in srgb, var(--ei-passed) 32%, transparent); color: var(--ei-passed); }
.meta-pill.status-failed { background: color-mix(in srgb, var(--ei-failed) 13%, transparent); border-color: color-mix(in srgb, var(--ei-failed) 32%, transparent); color: var(--ei-failed); }
.meta-pill.status-errored { background: color-mix(in srgb, var(--ei-errored) 13%, transparent); border-color: color-mix(in srgb, var(--ei-errored) 32%, transparent); color: var(--ei-errored); }
.meta-pill.status-running, .meta-pill.status-starting { background: color-mix(in srgb, var(--ei-running) 13%, transparent); border-color: color-mix(in srgb, var(--ei-running) 32%, transparent); color: var(--ei-running); }
.meta-pill.status-cancelled { background: color-mix(in srgb, var(--ei-warning) 13%, transparent); border-color: color-mix(in srgb, var(--ei-warning) 32%, transparent); color: var(--ei-warning); }
.meta-pill.status-not_executed { background: color-mix(in srgb, var(--ei-muted) 11%, transparent); border-color: color-mix(in srgb, var(--ei-muted) 26%, transparent); color: var(--ei-muted); border-style: dashed; }
.meta-pill.status-unknown { background: color-mix(in srgb, var(--ei-warning) 11%, transparent); border-color: color-mix(in srgb, var(--ei-warning) 28%, transparent); color: var(--ei-warning); }
.meta-pill.historical { border-style: dashed; }
.meta-pill.delta-good { background: color-mix(in srgb, var(--ei-passed) 12%, transparent); border-color: color-mix(in srgb, var(--ei-passed) 28%, transparent); color: var(--ei-passed); }
.meta-pill.delta-bad { background: color-mix(in srgb, var(--ei-failed) 12%, transparent); border-color: color-mix(in srgb, var(--ei-failed) 28%, transparent); color: var(--ei-failed); }
.meta-pill.delta-warn { background: color-mix(in srgb, var(--ei-warning) 14%, transparent); border-color: color-mix(in srgb, var(--ei-warning) 34%, transparent); color: var(--ei-warning); }
.meta-pill.clickable { cursor: pointer; transition: filter 140ms var(--ei-ease), transform 100ms var(--ei-ease); }
.meta-pill.clickable:hover { filter: brightness(1.12); transform: translateY(-0.5px); }

.btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5.5px;
    padding: 5.5px 11px;
    border-radius: 8px;
    border: 1px solid var(--ei-hairline);
    cursor: pointer;
    font-size: 12px;
    font-weight: 500;
    background: var(--ei-btn2-bg);
    color: var(--ei-btn2-fg);
    white-space: nowrap;
    transition: background 140ms var(--ei-ease), border-color 140ms var(--ei-ease), color 140ms var(--ei-ease), transform 90ms var(--ei-ease);
}
.btn:hover:not(:disabled) { background: var(--ei-btn2-hover); border-color: var(--ei-hairline-strong); }
.btn:active:not(:disabled) { transform: scale(0.975); }
.btn.primary { background: var(--ei-btn-bg); color: var(--ei-btn-fg); border-color: transparent; }
.btn.primary:hover:not(:disabled) { background: var(--ei-btn-hover); }
.btn.danger { background: color-mix(in srgb, var(--ei-failed) 14%, transparent); color: var(--ei-failed); border-color: color-mix(in srgb, var(--ei-failed) 32%, transparent); }
.btn.danger:hover:not(:disabled) { background: color-mix(in srgb, var(--ei-failed) 22%, transparent); }
.btn.copied { background: color-mix(in srgb, var(--ei-passed) 16%, transparent) !important; color: var(--ei-passed) !important; border-color: color-mix(in srgb, var(--ei-passed) 38%, transparent) !important; }
.btn:disabled { opacity: 0.42; cursor: not-allowed; }
.btn.compact { padding: 4px 9px; font-size: 11.5px; border-radius: 7px; }
.btn.icon-pill { padding: 4.5px 9px; font-size: 11.5px; }

.main-content {
    flex: 1 1 auto;
    overflow-y: auto;
    padding: 18px 22px 32px;
}
.content-wrap {
    max-width: 1400px;
    margin: 0 auto;
}

/* Unified Overview Summary Header */
@keyframes eiPulse {
    0%, 100% { opacity: 1; transform: scale(1); }
    50% { opacity: 0.4; transform: scale(0.8); }
}
.live-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    background: var(--ei-running);
    display: inline-block;
    animation: eiPulse 1.5s ease-in-out infinite;
}
.hero-bento {
    display: grid;
    grid-template-columns: minmax(0, 1.45fr) minmax(280px, 1fr);
    gap: 14px;
    margin-bottom: 14px;
}
@media (max-width: 960px) {
    .hero-bento { grid-template-columns: 1fr; }
}
.hero-card {
    display: grid;
    grid-template-columns: auto 1fr;
    align-items: center;
    gap: 20px;
    padding: 20px 22px;
    border-radius: var(--ei-radius-lg);
    background: var(--ei-card);
    border: 1px solid var(--ei-hairline);
    position: relative;
    overflow: hidden;
}
.hero-card::before {
    content: '';
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    height: 2.5px;
    background: var(--ei-hairline);
}
.hero-card.tone-passed::before { background: var(--ei-passed); }
.hero-card.tone-failed::before { background: var(--ei-failed); }
.hero-card.tone-errored::before { background: var(--ei-errored); }
.hero-card.tone-running::before, .hero-card.tone-starting::before { background: var(--ei-running); }
.hero-card.tone-cancelled::before { background: var(--ei-warning); }
@media (max-width: 580px) {
    .hero-card { grid-template-columns: 1fr; }
}
.ring-box {
    position: relative;
    width: 96px;
    height: 96px;
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
}
.ring-svg { transform: rotate(-90deg); }
.ring-track { fill: none; stroke: color-mix(in srgb, var(--ei-fg) 9%, transparent); stroke-width: 7.5; }
.ring-seg { fill: none; stroke-width: 7.5; stroke-linecap: butt; transition: stroke-dasharray 280ms var(--ei-ease), stroke-dashoffset 280ms var(--ei-ease); }
.ring-center {
    position: absolute;
    text-align: center;
    line-height: 1.08;
}
.ring-pct {
    font-size: 18px;
    font-weight: 700;
    letter-spacing: -0.03em;
    font-variant-numeric: tabular-nums;
}
.ring-sub {
    font-size: 9.5px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: var(--ei-muted);
    margin-top: 2px;
}
.hero-title-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
    margin-bottom: 4px;
}
.hero-title {
    font-size: 17px;
    font-weight: 650;
    letter-spacing: -0.025em;
    margin: 0;
}
.hero-meta {
    font-size: 12px;
    color: var(--ei-muted);
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px 10px;
    margin-bottom: 10px;
}
.hero-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-top: 11px;
}
.hero-deltas {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
}
.hero-cta-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
}

/* Right-side 2x2 Key Insights Grid */
.insights-bento {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 10px;
}
.insight-tile {
    background: var(--ei-card);
    border: 1px solid var(--ei-hairline);
    border-radius: var(--ei-radius);
    padding: 12px 14px;
    display: flex;
    flex-direction: column;
    justify-content: space-between;
    text-align: left;
    min-width: 0;
    transition: background 140ms var(--ei-ease), border-color 140ms var(--ei-ease), transform 110ms var(--ei-ease);
}
button.insight-tile { cursor: pointer; }
button.insight-tile:hover { background: var(--ei-card-hover); border-color: var(--ei-hairline-strong); transform: translateY(-1px); }
.kpi-label {
    font-size: 10.5px;
    font-weight: 600;
    color: var(--ei-muted);
    text-transform: uppercase;
    letter-spacing: 0.06em;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
}
.kpi-label-left {
    display: inline-flex;
    align-items: center;
    gap: 5px;
}
.kpi-info-hint {
    color: var(--ei-muted);
    opacity: 0.36;
    display: inline-flex;
    align-items: center;
    transition: opacity 130ms var(--ei-ease);
}
.insight-tile:hover .kpi-info-hint,
.insight-tile:focus-visible .kpi-info-hint {
    opacity: 0.85;
}
.popover-title {
    font-weight: 600;
    font-size: 12px;
    margin-bottom: 4px;
    display: flex;
    align-items: center;
    gap: 6px;
}
.popover-body {
    font-size: 11.5px;
    color: var(--ei-muted);
    line-height: 1.48;
}
.popover-body strong { color: var(--ei-fg); font-weight: 600; }
.popover-list {
    margin: 5px 0 0;
    padding-left: 14px;
    font-size: 11px;
    color: var(--ei-muted);
    line-height: 1.5;
}
.popover-list strong { color: var(--ei-fg); font-weight: 600; }
.popover-swatch {
    display: inline-block;
    width: 8px;
    height: 8px;
    border-radius: 999px;
    vertical-align: -1px;
    margin-right: 4px;
}
.kpi-mini-filter {
    background: transparent;
    border: 1px solid transparent;
    border-radius: 999px;
    padding: 1px 6px;
    font-size: 10px;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-transform: uppercase;
    color: var(--ei-muted);
    cursor: pointer;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease), color 120ms var(--ei-ease);
}
.kpi-mini-filter:hover {
    background: var(--ei-hover);
    border-color: var(--ei-hairline);
    color: var(--ei-fg);
}
.kpi-mini-filter.active {
    background: color-mix(in srgb, var(--ei-focus) 15%, transparent);
    border-color: color-mix(in srgb, var(--ei-focus) 48%, transparent);
    color: var(--ei-fg);
}
.hero-live-strip {
    margin-top: 9px;
    width: 100%;
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    border-radius: 8px;
    border: 1px solid color-mix(in srgb, var(--ei-running) 28%, transparent);
    background: color-mix(in srgb, var(--ei-running) 8%, transparent);
    color: var(--ei-fg);
    font-size: 11.5px;
    text-align: left;
    cursor: pointer;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.hero-live-strip:hover {
    background: color-mix(in srgb, var(--ei-running) 14%, transparent);
    border-color: color-mix(in srgb, var(--ei-running) 46%, transparent);
}
.hero-live-text {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.hero-live-step {
    color: var(--ei-muted);
    font-weight: 400;
}
.hero-live-timer {
    font-family: var(--ei-mono);
    font-size: 11px;
    color: var(--ei-running);
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
}
.section-card.collapsed {
    padding: 12px 18px;
}
.section-card.collapsed .section-header {
    margin-bottom: 0;
}
.section-collapse-btn {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: transparent;
    border: none;
    padding: 2px 4px 2px 0;
    margin: -2px 0 -2px -2px;
    border-radius: 6px;
    color: inherit;
    cursor: pointer;
    transition: color 120ms var(--ei-ease);
}
.section-collapse-btn:hover .section-title {
    color: var(--ei-fg);
}
.section-collapse-chev {
    color: var(--ei-muted);
    display: inline-flex;
    align-items: center;
    transition: transform 150ms var(--ei-ease), color 120ms var(--ei-ease);
}
.section-card.collapsed .section-collapse-chev {
    transform: rotate(-90deg);
}
.section-info-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 19px;
    height: 19px;
    border-radius: 999px;
    color: var(--ei-muted);
    opacity: 0.52;
    cursor: help;
    transition: opacity 120ms var(--ei-ease), background 120ms var(--ei-ease), color 120ms var(--ei-ease);
}
.section-info-btn:hover,
.section-info-btn:focus-visible {
    opacity: 1;
    background: var(--ei-hover);
    color: var(--ei-fg);
}
.section-header-right {
    display: inline-flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
}
.root-cause-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    margin-bottom: 10px;
}
.root-cause-chip {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    max-width: 100%;
    padding: 3.5px 9px;
    border-radius: 999px;
    border: 1px solid var(--ei-hairline);
    background: var(--ei-bg);
    color: var(--ei-fg);
    font-size: 11px;
    cursor: pointer;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.root-cause-chip:hover {
    background: var(--ei-hover);
    border-color: var(--ei-hairline-strong);
}
.root-cause-count {
    font-weight: 650;
    color: var(--ei-failed);
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
}
.root-cause-count.is-error { color: var(--ei-amber); }
.root-cause-sig {
    font-family: var(--ei-mono);
    font-size: 10.5px;
    color: var(--ei-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 280px;
}
.kpi-value {
    font-size: 21px;
    font-weight: 650;
    letter-spacing: -0.03em;
    margin-top: 6px;
    font-variant-numeric: tabular-nums;
    line-height: 1.15;
}
.kpi-sub {
    font-size: 11px;
    color: var(--ei-muted);
    margin-top: 5px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}
.results-split {
    display: flex;
    align-items: stretch;
    gap: 10px;
    margin-top: 6px;
}
.result-stat-btn {
    flex: 1 1 0;
    background: transparent;
    border: 1px solid transparent;
    padding: 3px 6px;
    margin: -3px -4px;
    border-radius: 7px;
    text-align: left;
    cursor: pointer;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.result-stat-btn:hover { background: var(--ei-hover); }
.result-stat-btn.active {
    background: color-mix(in srgb, var(--ei-focus) 13%, transparent);
    border-color: color-mix(in srgb, var(--ei-focus) 42%, transparent);
}
.result-stat-num {
    display: block;
    font-size: 21px;
    font-weight: 650;
    letter-spacing: -0.03em;
    line-height: 1.15;
    font-variant-numeric: tabular-nums;
}
.result-stat-cap {
    display: block;
    font-size: 10.5px;
    color: var(--ei-muted);
    margin-top: 2px;
}
.results-divider {
    width: 1px;
    background: var(--ei-hairline);
    align-self: stretch;
}
.latency-pair {
    display: flex;
    align-items: baseline;
    gap: 10px;
    margin-top: 6px;
    flex-wrap: wrap;
}
.latency-item {
    display: inline-flex;
    align-items: baseline;
    gap: 4px;
}
.latency-num {
    font-size: 19px;
    font-weight: 650;
    letter-spacing: -0.03em;
    font-variant-numeric: tabular-nums;
    line-height: 1.15;
}
.latency-tag {
    font-size: 10px;
    font-weight: 600;
    color: var(--ei-muted);
    text-transform: uppercase;
    letter-spacing: 0.04em;
}
.micro-bar-track {
    height: 3.5px;
    width: 100%;
    border-radius: 999px;
    background: color-mix(in srgb, var(--ei-fg) 9%, transparent);
    overflow: hidden;
    margin-top: 7px;
    position: relative;
}
.micro-bar-fill {
    height: 100%;
    border-radius: 999px;
}
.bottleneck-pill {
    display: inline-flex;
    align-items: center;
    gap: 2px;
    padding: 1px 6px;
    border-radius: 999px;
    font-size: 10.5px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    background: color-mix(in srgb, var(--ei-amber) 15%, transparent);
    color: var(--ei-amber);
}
.kpi-value.passed { color: var(--ei-passed); }
.kpi-value.failed { color: var(--ei-failed); }
.kpi-value.running { color: var(--ei-running); }

.progress-track {
    height: 6px;
    width: 100%;
    background: color-mix(in srgb, var(--ei-fg) 8.5%, transparent);
    border-radius: 999px;
    overflow: hidden;
    display: flex;
}
.progress-seg-passed { background: var(--ei-passed); height: 100%; }
.progress-seg-failed { background: var(--ei-failed); height: 100%; }
.progress-seg-errored { background: var(--ei-errored); height: 100%; }
.progress-seg-running { background: var(--ei-running); height: 100%; }
.progress-seg-skipped { background: var(--ei-skipped); height: 100%; }
.progress-seg-cancelled { background: var(--ei-warning); height: 100%; }

/* 2-Column Overview Analytics Row */
.overview-bento-row {
    display: grid;
    grid-template-columns: minmax(0, 1.1fr) minmax(0, 1fr);
    gap: 14px;
    align-items: start;
}
@media (max-width: 980px) {
    .overview-bento-row { grid-template-columns: 1fr; }
}

/* Floating frosted hover popover for Execution Map */
.map-popover {
    position: fixed;
    z-index: 999;
    pointer-events: none;
    max-width: 315px;
    padding: 11px 13px;
    border-radius: 12px;
    background: color-mix(in srgb, var(--vscode-editorHoverWidget-background, var(--vscode-editor-background)) 92%, transparent);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    border: 1px solid var(--ei-hairline-strong);
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.3);
    font-size: 12px;
    opacity: 0;
    transform: translateY(4px);
    transition: opacity 110ms var(--ei-ease), transform 110ms var(--ei-ease);
}
.map-popover.visible { opacity: 1; transform: translateY(0); }

/* Split Timeline Inspector on wide screens */
.timeline-split {
    display: grid;
    grid-template-columns: minmax(0, 1.48fr) minmax(310px, 1fr);
    gap: 14px;
    align-items: start;
}
.timeline-sticky { position: sticky; top: 8px; }
@media (max-width: 1040px) {
    .timeline-split { grid-template-columns: 1fr; }
    .timeline-sticky { position: static; }
}

.tag-pill {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    padding: 3px 9px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 500;
    font-family: var(--ei-mono);
    background: var(--ei-bg);
    color: var(--ei-fg);
    border: 1px solid var(--ei-hairline);
}
.tag-chip-btn {
    cursor: pointer;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease), color 120ms var(--ei-ease);
}
.tag-chip-btn:hover {
    background: var(--ei-hover);
    border-color: var(--ei-hairline-strong);
}
.tag-chip-btn.has-fail {
    border-color: color-mix(in srgb, var(--ei-failed) 34%, transparent);
}
.tag-chip-btn.active {
    background: color-mix(in srgb, var(--ei-focus) 16%, transparent);
    border-color: color-mix(in srgb, var(--ei-focus) 55%, transparent);
    color: var(--ei-fg);
    font-weight: 600;
}
.tag-dot {
    width: 6.5px;
    height: 6.5px;
    border-radius: 999px;
    flex-shrink: 0;
    background: var(--ei-passed);
}
.tag-dot.has-fail { background: var(--ei-failed); }
.tag-dot.neutral { background: var(--ei-skipped); }
.tag-metric {
    font-family: var(--ei-font);
    font-variant-numeric: tabular-nums;
    font-size: 10.5px;
    color: var(--ei-muted);
    font-weight: 600;
}
.tag-chip-btn.has-fail .tag-metric { color: var(--ei-failed); }
.tag-chip-btn.active .tag-metric { color: var(--ei-fg); }
.mini-seg {
    display: inline-flex;
    padding: 2.5px;
    border-radius: 8px;
    background: color-mix(in srgb, var(--ei-fg) 6%, transparent);
    border: 1px solid var(--ei-hairline);
    gap: 2px;
}
.mini-seg-btn {
    background: transparent;
    border: 1px solid transparent;
    border-radius: 6px;
    padding: 3px 9px;
    font-size: 11.5px;
    font-weight: 500;
    color: var(--ei-muted);
    cursor: pointer;
    transition: background 130ms var(--ei-ease), color 130ms var(--ei-ease);
}
.mini-seg-btn:hover { color: var(--ei-fg); }
.mini-seg-btn.active {
    background: var(--ei-bg);
    color: var(--ei-fg);
    border-color: var(--ei-hairline);
    font-weight: 600;
}
.compare-select {
    border-radius: 999px;
    padding: 3px 26px 3px 10px;
    font-size: 11px;
    font-weight: 500;
}

.banner {
    padding: 10px 14px;
    border-radius: var(--ei-radius);
    border: 1px solid var(--ei-hairline);
    background: var(--ei-card);
    margin-bottom: 14px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    font-size: 12.5px;
}
.banner.error { background: color-mix(in srgb, var(--ei-failed) 9%, var(--ei-bg)); border-color: color-mix(in srgb, var(--ei-failed) 32%, transparent); }
.banner.warning { background: color-mix(in srgb, var(--ei-warning) 9%, var(--ei-bg)); border-color: color-mix(in srgb, var(--ei-warning) 32%, transparent); }

.section-card {
    background: var(--ei-card);
    border: 1px solid var(--ei-hairline);
    border-radius: var(--ei-radius-lg);
    padding: 16px 18px;
    margin-bottom: 14px;
}
.section-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 12px;
}
.section-title {
    font-size: 11px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.07em;
    color: var(--ei-muted);
    margin: 0;
}
.toolbar-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-bottom: 12px;
}
/* Compact Search Field */
.search-wrap {
    position: relative;
    display: inline-flex;
    align-items: center;
    flex: 1 1 200px;
    max-width: 340px;
    min-width: 170px;
}
.search-wrap .search-ico {
    position: absolute;
    left: 9px;
    color: var(--ei-muted);
    pointer-events: none;
}
.search-input {
    background: var(--ei-input-bg);
    color: var(--ei-input-fg);
    border: 1px solid var(--ei-input-border);
    border-radius: 8px;
    padding: 5px 28px 5px 29px;
    width: 100%;
    font-size: 12.5px;
    transition: border-color 140ms var(--ei-ease);
}
.search-input:hover { border-color: var(--ei-hairline-strong); }
.search-kbd {
    position: absolute;
    right: 7px;
    font-family: var(--ei-mono);
    font-size: 10px;
    padding: 0 4.5px;
    border-radius: 4px;
    border: 1px solid var(--ei-hairline);
    color: var(--ei-muted);
    pointer-events: none;
}
.search-clear-btn {
    position: absolute;
    right: 6px;
    width: 17px;
    height: 17px;
    border-radius: 999px;
    border: none;
    background: color-mix(in srgb, var(--ei-fg) 14%, transparent);
    color: var(--ei-fg);
    font-size: 11px;
    line-height: 1;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    cursor: pointer;
    padding: 0;
}
.search-clear-btn:hover { background: color-mix(in srgb, var(--ei-fg) 24%, transparent); }
.chip-group {
    display: flex;
    flex-wrap: wrap;
    gap: 5px;
}
.chip {
    display: inline-flex;
    align-items: center;
    gap: 5.5px;
    background: transparent;
    border: 1px solid var(--ei-hairline);
    border-radius: 999px;
    padding: 3.5px 10px;
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    color: var(--ei-muted);
    font-variant-numeric: tabular-nums;
    transition: background 140ms var(--ei-ease), color 140ms var(--ei-ease), border-color 140ms var(--ei-ease);
}
.chip:hover { color: var(--ei-fg); background: var(--ei-hover); }
.chip.active {
    background: color-mix(in srgb, var(--ei-focus) 15%, transparent);
    color: var(--ei-fg);
    border-color: color-mix(in srgb, var(--ei-focus) 50%, transparent);
    font-weight: 600;
}
.chip:disabled {
    opacity: 0.42;
    cursor: not-allowed;
}
.chip:disabled:hover {
    color: var(--ei-muted);
    background: transparent;
}
.chip-dot {
    width: 6.5px;
    height: 6.5px;
    border-radius: 999px;
    flex-shrink: 0;
}
.chip-dot.passed { background: var(--ei-passed); }
.chip-dot.failed { background: var(--ei-failed); }
.chip-dot.running { background: var(--ei-running); animation: eiPulse 1.5s ease-in-out infinite; }
.chip-dot.pending { background: var(--ei-pending); }
.chip-dot.skipped { background: var(--ei-skipped); }
.chip-dot.cancelled { background: var(--ei-warning); }

.map-header-left {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 8px;
}
.map-count-pill {
    font-size: 11px;
    color: var(--ei-muted);
    font-variant-numeric: tabular-nums;
    padding: 1.5px 7.5px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--ei-fg) 6%, transparent);
    border: 1px solid var(--ei-hairline);
}
.map-reset-btn {
    background: transparent;
    border: none;
    color: var(--ei-link);
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    padding: 1px 4px;
    border-radius: 5px;
}
.map-reset-btn:hover { background: var(--ei-hover); text-decoration: underline; }

/* Execution Map Squircle Cells & Adaptive List Cards */
.exec-map-grid { display: flex; flex-wrap: wrap; gap: 5px; }
.map-list-grid {
    display: grid;
    grid-template-columns: repeat(auto-fill, minmax(230px, 1fr));
    gap: 7px;
}
.map-list-card {
    display: flex;
    align-items: center;
    gap: 9px;
    padding: 7.5px 10px;
    border-radius: 9px;
    border: 1px solid var(--ei-hairline);
    background: var(--ei-bg);
    cursor: pointer;
    text-align: left;
    min-width: 0;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease), transform 90ms var(--ei-ease);
}
.map-list-card:hover {
    background: var(--ei-hover);
    border-color: var(--ei-hairline-strong);
    transform: translateY(-0.5px);
}
.map-list-card.selected {
    border-color: var(--ei-focus);
    box-shadow: 0 0 0 1px var(--ei-focus);
}
.map-list-card.failed, .map-list-card.errored {
    border-color: color-mix(in srgb, var(--ei-failed) 34%, transparent);
}
.map-card-badge {
    width: 19px;
    height: 19px;
    border-radius: 5.5px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 10px;
    font-weight: 700;
    color: #ffffff;
    flex-shrink: 0;
}
.map-card-badge.passed { background: var(--ei-passed); }
.map-card-badge.failed, .map-card-badge.undefined, .map-card-badge.ambiguous { background: var(--ei-failed); }
.map-card-badge.errored { background: var(--ei-errored); }
.map-card-badge.running { background: var(--ei-running); }
.map-card-badge.pending { background: transparent; color: var(--ei-pending); border: 1px dashed var(--ei-pending); }
.map-card-badge.skipped { background: var(--ei-skipped); }
.map-card-badge.cancelled { background: var(--ei-warning); color: #111111; }
.map-card-body {
    flex: 1 1 auto;
    min-width: 0;
}
.map-card-name {
    font-size: 12px;
    font-weight: 500;
    color: var(--ei-fg);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
}
.map-card-sub {
    font-size: 10.5px;
    color: var(--ei-muted);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    margin-top: 1px;
}
.map-card-dur {
    font-family: var(--ei-mono);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    color: var(--ei-muted);
    flex-shrink: 0;
}
.map-card-dur.slowest {
    color: var(--ei-amber);
    font-weight: 600;
}
.map-group { margin-bottom: 14px; }
.map-group:last-child { margin-bottom: 0; }
.map-group-title {
    font-size: 12px;
    font-weight: 600;
    margin-bottom: 7px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
}
.map-cell {
    position: relative;
    width: 22px;
    height: 22px;
    border-radius: 6px;
    border: 1px solid rgba(128,128,128,0.2);
    cursor: pointer;
    padding: 0;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 10.5px;
    font-weight: 700;
    line-height: 1;
    color: #ffffff;
    transition: transform 110ms var(--ei-ease), filter 110ms var(--ei-ease);
}
.map-cell.slowest::after {
    content: '';
    position: absolute;
    top: -2px;
    right: -2px;
    width: 6px;
    height: 6px;
    border-radius: 999px;
    background: var(--ei-amber);
    border: 1.5px solid var(--ei-card);
}
.map-grid-legend {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-top: 8px;
    font-size: 11px;
    color: var(--ei-muted);
}
.map-legend-dot {
    width: 6.5px;
    height: 6.5px;
    border-radius: 999px;
    background: var(--ei-amber);
    display: inline-block;
}
.map-cell.passed { background: var(--ei-passed); }
.map-cell.failed, .map-cell.undefined, .map-cell.ambiguous { background: var(--ei-failed); }
.map-cell.errored { background: var(--ei-errored); }
.map-cell.running { background: var(--ei-running); }
.map-cell.pending { background: transparent; color: var(--ei-pending); border-style: dashed; }
.map-cell.skipped { background: var(--ei-skipped); }
.map-cell.cancelled { background: var(--ei-warning); color: #111111; }
.map-cell.selected { outline: 2px solid var(--ei-focus); outline-offset: 2px; }
.map-cell:hover { transform: translateY(-1px) scale(1.1); filter: brightness(1.08); }

.map-tags-row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid var(--ei-hairline);
}
.pagination-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px 12px;
    margin-top: 12px;
    padding-top: 10px;
    border-top: 1px solid var(--ei-hairline);
    font-size: 11.5px;
    color: var(--ei-muted);
    font-variant-numeric: tabular-nums;
}
.pagination-nav {
    display: inline-flex;
    align-items: center;
    gap: 3px;
}
.page-btn {
    min-width: 26px;
    height: 25px;
    padding: 0 7px;
    border-radius: 7px;
    border: 1px solid transparent;
    background: transparent;
    color: var(--ei-muted);
    font-size: 11.5px;
    font-weight: 500;
    font-variant-numeric: tabular-nums;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 3px;
    cursor: pointer;
    transition: background 120ms var(--ei-ease), color 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.page-btn:hover:not(:disabled) {
    background: var(--ei-hover);
    color: var(--ei-fg);
}
.page-btn.active {
    background: color-mix(in srgb, var(--ei-focus) 16%, transparent);
    border-color: color-mix(in srgb, var(--ei-focus) 48%, transparent);
    color: var(--ei-fg);
    font-weight: 600;
}
.page-btn:disabled {
    opacity: 0.35;
    cursor: not-allowed;
}
.page-ellipsis {
    padding: 0 4px;
    color: var(--ei-muted);
    user-select: none;
}
.page-size-select {
    appearance: none;
    -webkit-appearance: none;
    background-color: var(--ei-input-bg);
    background-image: url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='11' height='11' viewBox='0 0 24 24' fill='none' stroke='%238e8e93' stroke-width='2.2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpolyline points='6 9 12 15 18 9'/%3E%3C/svg%3E");
    background-repeat: no-repeat;
    background-position: right 7px center;
    background-size: 11px 11px;
    color: var(--ei-fg);
    border: 1px solid var(--ei-hairline);
    border-radius: 7px;
    padding: 3px 23px 3px 8px;
    font-size: 11px;
    font-weight: 500;
    cursor: pointer;
}
.page-size-select:hover { border-color: var(--ei-hairline-strong); }

/* Feature Health List */
.feature-list {
    display: flex;
    flex-direction: column;
    gap: 5px;
}
.feature-item {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px 14px;
    padding: 8px 10px;
    border-radius: 9px;
    border: 1px solid transparent;
    background: transparent;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.feature-item:hover {
    background: var(--ei-hover);
}
.feature-item.active {
    background: color-mix(in srgb, var(--ei-focus) 12%, transparent);
    border-color: color-mix(in srgb, var(--ei-focus) 38%, transparent);
}
.feature-item-main {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    align-items: flex-start;
    gap: 9px;
    background: transparent;
    border: none;
    padding: 0;
    text-align: left;
    cursor: pointer;
    color: inherit;
}
.feature-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    flex-shrink: 0;
    margin-top: 5px;
    background: var(--ei-passed);
}
.feature-dot.has-fail { background: var(--ei-failed); }
.feature-dot.neutral { background: var(--ei-skipped); }
.feature-name-wrap {
    min-width: 0;
    flex: 1 1 auto;
}
.feature-name {
    font-size: 12.5px;
    font-weight: 600;
    line-height: 1.3;
    word-break: break-word;
}
.feature-sub {
    font-size: 11px;
    color: var(--ei-muted);
    margin-top: 2px;
    font-variant-numeric: tabular-nums;
}
.feature-metrics {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 8px;
    flex-shrink: 0;
}
.feature-counts {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
}
.feature-stat-pill {
    display: inline-flex;
    align-items: center;
    gap: 3px;
    padding: 1.5px 6.5px;
    border-radius: 999px;
    font-size: 11px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}
.feature-stat-pill.passed {
    background: color-mix(in srgb, var(--ei-passed) 13%, transparent);
    color: var(--ei-passed);
}
.feature-stat-pill.failed {
    background: color-mix(in srgb, var(--ei-failed) 13%, transparent);
    color: var(--ei-failed);
}
.feature-stat-pill.skipped {
    background: color-mix(in srgb, var(--ei-fg) 7%, transparent);
    color: var(--ei-muted);
}
.feature-rate-wrap {
    display: inline-flex;
    align-items: center;
    gap: 7px;
    white-space: nowrap;
}
.feature-bar {
    width: 68px;
    height: 6px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--ei-fg) 9%, transparent);
    overflow: hidden;
    display: inline-flex;
    flex-shrink: 0;
}
.feature-open-btn {
    padding: 4px 6px;
    border-radius: 7px;
}
@media (max-width: 620px) {
    .feature-item { flex-direction: column; align-items: stretch; }
    .feature-metrics { justify-content: flex-start; padding-left: 16px; }
}

.bar-list { display: flex; flex-direction: column; gap: 3px; }
.bar-item {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5.5px 8px;
    border-radius: 9px;
    border: 1px solid transparent;
    background: transparent;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.bar-item:hover { background: var(--ei-hover); }
.bar-item.is-top-hot {
    background: color-mix(in srgb, var(--ei-amber) 6%, transparent);
    border-color: color-mix(in srgb, var(--ei-amber) 20%, transparent);
}
.bar-item.is-top-hot:hover {
    background: color-mix(in srgb, var(--ei-amber) 11%, transparent);
}
.bar-row {
    flex: 1 1 auto;
    min-width: 0;
    display: grid;
    grid-template-columns: 20px minmax(100px, 1fr) 92px 44px 50px 12px;
    align-items: center;
    gap: 8px;
    padding: 0;
    border: none;
    background: transparent;
    text-align: left;
    cursor: pointer;
    color: inherit;
}
.bar-rank {
    width: 18px;
    height: 18px;
    border-radius: 5px;
    font-size: 10.5px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    color: var(--ei-muted);
    background: color-mix(in srgb, var(--ei-fg) 6%, transparent);
}
.bar-item.is-top-hot .bar-rank {
    background: color-mix(in srgb, var(--ei-amber) 18%, transparent);
    color: var(--ei-amber);
}
.bar-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; font-weight: 500; }
.bar-sub { display: block; font-size: 11px; font-weight: 400; color: var(--ei-muted); overflow: hidden; text-overflow: ellipsis; margin-top: 1px; }
.bar-sub-src { font-family: var(--ei-mono); font-size: 10.5px; opacity: 0.85; }
.bar-track { height: 6px; width: 100%; background: color-mix(in srgb, var(--ei-fg) 8.5%, transparent); border-radius: 999px; overflow: hidden; }
.bar-fill { height: 100%; border-radius: 999px; background: var(--ei-running); }
.bar-fill.failed { background: var(--ei-failed); }
.bar-fill.slow { background: var(--ei-amber); }
.bar-val { font-family: var(--ei-mono); font-size: 11.5px; text-align: right; color: var(--ei-muted); font-variant-numeric: tabular-nums; }
.bar-share-col {
    display: flex;
    justify-content: flex-end;
    white-space: nowrap;
}
.bar-val-main {
    font-family: var(--ei-mono);
    font-size: 11.5px;
    font-variant-numeric: tabular-nums;
    color: var(--ei-fg);
    font-weight: 600;
    text-align: right;
    white-space: nowrap;
}
.bar-val-main.subms {
    color: var(--ei-muted);
    font-weight: 400;
}
.bar-share-pill {
    font-size: 10px;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    padding: 0.5px 5.5px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--ei-amber) 14%, transparent);
    color: var(--ei-amber);
}
.bar-share-muted {
    font-size: 10.5px;
    font-variant-numeric: tabular-nums;
    color: var(--ei-muted);
    opacity: 0.7;
}
.bar-chevron {
    color: var(--ei-muted);
    opacity: 0.32;
    display: inline-flex;
    justify-content: flex-end;
    transition: opacity 120ms var(--ei-ease), transform 120ms var(--ei-ease);
}
.bar-item:hover .bar-chevron {
    opacity: 0.9;
    transform: translateX(1.5px);
}
.bar-src-btn {
    flex-shrink: 0;
    padding: 4px 6px;
    border-radius: 7px;
}
@media (max-width: 560px) {
    .bar-row { grid-template-columns: 18px minmax(80px, 1fr) 50px 46px 10px; gap: 6px; }
    .bar-share-col { display: none; }
}
.perf-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 6px 12px;
    margin-top: 10px;
    padding-top: 9px;
    border-top: 1px solid var(--ei-hairline);
    font-size: 11px;
    color: var(--ei-muted);
    font-variant-numeric: tabular-nums;
}

.failure-summary-card {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    padding: 11px 13px;
    border-radius: 11px;
    border: 1px solid var(--ei-hairline);
    background: var(--ei-bg);
    margin-bottom: 8px;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.failure-summary-card:last-child { margin-bottom: 0; }
.failure-summary-card:hover {
    background: var(--ei-hover);
    border-color: var(--ei-hairline-strong);
}
.failure-card-main {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    align-items: flex-start;
    gap: 11px;
    background: transparent;
    border: none;
    padding: 0;
    text-align: left;
    cursor: pointer;
    color: inherit;
}
.failure-card-badge {
    width: 22px;
    height: 22px;
    border-radius: 6.5px;
    background: color-mix(in srgb, var(--ei-failed) 12%, transparent);
    border: 1px solid color-mix(in srgb, var(--ei-failed) 28%, transparent);
    color: var(--ei-failed);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 11px;
    font-weight: 700;
    flex-shrink: 0;
    margin-top: 1px;
}
.failure-card-badge.is-error {
    background: color-mix(in srgb, var(--ei-amber) 14%, transparent);
    border-color: color-mix(in srgb, var(--ei-amber) 34%, transparent);
    color: var(--ei-amber);
}
.cause-count-badge {
    min-width: 30px;
    height: 24px;
    padding: 0 7px;
    border-radius: 7px;
    background: color-mix(in srgb, var(--ei-failed) 11%, transparent);
    border: 1px solid color-mix(in srgb, var(--ei-failed) 26%, transparent);
    color: var(--ei-failed);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 11.5px;
    font-weight: 700;
    font-variant-numeric: tabular-nums;
    flex-shrink: 0;
    margin-top: 1px;
}
.cause-count-badge.is-error {
    background: color-mix(in srgb, var(--ei-amber) 13%, transparent);
    border-color: color-mix(in srgb, var(--ei-amber) 32%, transparent);
    color: var(--ei-amber);
}
.failure-card-body {
    flex: 1 1 auto;
    min-width: 0;
}
.failure-card-title-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    font-size: 13px;
    font-weight: 600;
    letter-spacing: -0.01em;
}
.failure-card-meta {
    display: flex;
    align-items: baseline;
    flex-wrap: wrap;
    gap: 3px 10px;
    font-size: 11.5px;
    color: var(--ei-muted);
    margin-top: 3px;
}
.failure-card-step {
    color: var(--ei-fg);
    opacity: 0.88;
}
.failure-err-snippet {
    display: block;
    width: fit-content;
    max-width: 100%;
    margin-top: 6px;
    padding: 5px 10px;
    border-radius: 7px;
    background: var(--ei-code-bg);
    border: 1px solid var(--ei-hairline);
    border-left: 2.5px solid var(--ei-failed);
    font-family: var(--ei-mono);
    font-size: 11.5px;
    line-height: 1.45;
    color: var(--ei-fg);
    white-space: normal;
    overflow-wrap: anywhere;
    word-break: break-word;
}
.failure-err-snippet.is-error {
    border-left-color: var(--ei-amber);
}
.err-prefix-fail { color: var(--ei-failed); font-weight: 600; }
.err-prefix-error { color: var(--ei-amber); font-weight: 600; }
.failure-card-actions {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    flex-shrink: 0;
}
.failure-card-actions .btn {
    opacity: 0.78;
    transition: opacity 120ms var(--ei-ease), background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.failure-summary-card:hover .failure-card-actions .btn,
.failure-summary-card:focus-within .failure-card-actions .btn {
    opacity: 1;
}
.failure-step-counts {
    font-size: 10.5px;
    font-variant-numeric: tabular-nums;
    color: var(--ei-muted);
    padding: 1px 6.5px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--ei-fg) 6%, transparent);
    border: 1px solid var(--ei-hairline);
}
@media (max-width: 780px) {
    .failure-summary-card { flex-direction: column; align-items: stretch; }
    .failure-card-actions { justify-content: flex-end; padding-left: 33px; }
}

/* Outline Sibling Matrix Strip */
.sibling-strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px;
    margin-top: 10px;
    padding-top: 10px;
    border-top: 1px solid var(--ei-hairline);
}
.sibling-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 3px 9px;
    border-radius: 7px;
    font-size: 11.5px;
    border: 1px solid var(--ei-hairline);
    background: var(--ei-bg);
    cursor: pointer;
    color: var(--ei-muted);
    transition: background 120ms var(--ei-ease);
}
.sibling-pill:hover { background: var(--ei-hover); color: var(--ei-fg); }
.sibling-pill.active { border-color: var(--ei-focus); color: var(--ei-fg); font-weight: 600; background: color-mix(in srgb, var(--ei-focus) 14%, transparent); }
.sibling-pill.failed, .sibling-pill.errored { border-color: color-mix(in srgb, var(--ei-failed) 42%, transparent); color: var(--ei-failed); }
.sibling-pill.passed { border-color: color-mix(in srgb, var(--ei-passed) 32%, transparent); }

/* Scenario Outline Results Grouped Examples Tables */
.outline-results-card {
    margin-bottom: 12px;
}
.outline-block {
    border: 1px solid var(--ei-hairline);
    border-radius: 10px;
    background: var(--ei-bg);
    overflow: hidden;
    margin-top: 8px;
}
.outline-block:first-of-type { margin-top: 0; }
.outline-block-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 8px 12px;
    background: var(--ei-surface-elevated);
    border-bottom: 1px solid var(--ei-hairline);
    font-size: 12px;
}
.outline-block-title {
    font-weight: 600;
    display: inline-flex;
    align-items: center;
    gap: 6px;
}
.outline-block-meta {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    font-size: 11px;
    color: var(--ei-muted);
}
.outline-table-wrap {
    overflow-x: auto;
    max-width: 100%;
}
.outline-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 12px;
    table-layout: auto;
}
.outline-table th {
    text-align: left;
    padding: 6px 10px;
    font-size: 11px;
    font-weight: 600;
    color: var(--ei-muted);
    background: color-mix(in srgb, var(--ei-surface-elevated) 55%, transparent);
    border-bottom: 1px solid var(--ei-hairline);
    white-space: nowrap;
}
.outline-table td {
    padding: 6px 10px;
    border-bottom: 1px solid var(--ei-hairline);
    vertical-align: middle;
}
.outline-table tbody tr:last-child td { border-bottom: none; }
.outline-row {
    cursor: pointer;
    transition: background 110ms var(--ei-ease);
}
.outline-row:hover { background: var(--ei-hover); }
.outline-row.selected {
    background: color-mix(in srgb, var(--ei-focus) 12%, transparent);
    box-shadow: inset 3px 0 0 var(--ei-focus);
}
.outline-row-idx-btn {
    border: none;
    background: transparent;
    color: var(--ei-muted);
    font-family: var(--ei-mono);
    font-size: 11px;
    padding: 2px 4px;
    cursor: pointer;
}
.outline-row.selected .outline-row-idx-btn { color: var(--ei-fg); font-weight: 600; }
.outline-cell-val {
    display: inline-block;
    max-width: 240px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    vertical-align: bottom;
    font-family: var(--ei-mono);
    font-size: 11.5px;
}
.outline-dur {
    font-family: var(--ei-mono);
    font-size: 11.5px;
    color: var(--ei-muted);
    white-space: nowrap;
}
.outline-row-actions {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
}

.kw { font-weight: 600; color: var(--ei-purple); margin-right: 4px; }

/* Timeline Waterfall with Quarter Gridlines */
.timeline-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
    margin-bottom: 12px;
}
.scenario-select {
    border-radius: 8px;
    padding: 5px 28px 5px 10px;
    min-width: 220px;
    flex: 1 1 260px;
    font-size: 12.5px;
}
.timeline-axis {
    display: flex;
    justify-content: space-between;
    font-family: var(--ei-mono);
    font-size: 10.5px;
    color: var(--ei-muted);
    padding: 0 6px 6px 258px;
    border-bottom: 1px solid var(--ei-hairline);
    margin-bottom: 6px;
}
.waterfall-row {
    display: grid;
    grid-template-columns: 248px 1fr 104px;
    align-items: center;
    gap: 10px;
    padding: 6.5px 8px;
    border-radius: 8px;
    border: 1px solid transparent;
    background: transparent;
    width: 100%;
    text-align: left;
    cursor: pointer;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.waterfall-row:hover { background: var(--ei-hover); }
.waterfall-row.selected {
    background: color-mix(in srgb, var(--ei-focus) 13%, transparent);
    border-color: color-mix(in srgb, var(--ei-focus) 48%, transparent);
}
.waterfall-step-label {
    font-size: 12.5px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.waterfall-track {
    position: relative;
    height: 16px;
    border-radius: 5px;
    overflow: hidden;
    background-color: color-mix(in srgb, var(--ei-fg) 5.5%, transparent);
    background-image: linear-gradient(
        to right,
        transparent 24.8%,
        color-mix(in srgb, var(--ei-fg) 8%, transparent) 25%,
        transparent 25.2%,
        transparent 49.8%,
        color-mix(in srgb, var(--ei-fg) 8%, transparent) 50%,
        transparent 50.2%,
        transparent 74.8%,
        color-mix(in srgb, var(--ei-fg) 8%, transparent) 75%,
        transparent 75.2%
    );
}
.waterfall-bar {
    position: absolute;
    top: 3px;
    bottom: 3px;
    min-width: 5px;
    border-radius: 999px;
}
.waterfall-bar.is-instant {
    min-width: 4px;
    width: 4px;
    opacity: 0.5;
}
.timeline-hint {
    font-size: 11.5px;
    color: var(--ei-muted);
    margin: -6px 0 10px;
}
.timeline-pos-count {
    font-size: 11.5px;
    color: var(--ei-muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
}
.waterfall-bar.passed { background: var(--ei-passed); }
.waterfall-bar.failed, .waterfall-bar.undefined, .waterfall-bar.ambiguous { background: var(--ei-failed); }
.waterfall-bar.errored { background: var(--ei-errored); }
.waterfall-bar.running { background: var(--ei-running); }
.waterfall-bar.skipped, .waterfall-bar.pending, .waterfall-bar.cancelled { background: var(--ei-skipped); opacity: 0.65; }
.slow-tag {
    font-size: 9.5px;
    padding: 1px 6px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--ei-amber) 18%, transparent);
    color: var(--ei-amber);
    margin-left: 6px;
    font-weight: 600;
}

.detail-kv {
    display: grid;
    grid-template-columns: 120px 1fr;
    gap: 7px 12px;
    font-size: 12.5px;
    margin-bottom: 10px;
}
.detail-k { color: var(--ei-muted); font-size: 12px; }
.link-btn {
    background: none;
    border: none;
    padding: 0;
    color: var(--ei-link);
    cursor: pointer;
    text-decoration: none;
    font-size: inherit;
    text-align: left;
}
.link-btn:hover { text-decoration: underline; }

/* Failures Master-Detail & Vertical Connected Step Trail */
.failures-top-bar {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 10px 14px;
    margin-bottom: 12px;
}
.cluster-chips {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    flex: 1 1 auto;
    min-width: 0;
}
.failures-top-actions {
    flex-shrink: 0;
    display: flex;
    align-items: center;
    gap: 6px;
}
.cluster-count {
    font-weight: 700;
    color: var(--ei-failed);
    font-variant-numeric: tabular-nums;
}
.chip.active .cluster-count { color: inherit; }
@media (max-width: 720px) {
    .failures-top-bar { flex-direction: column; align-items: stretch; }
    .failures-top-actions { justify-content: flex-end; }
}
.failures-layout {
    display: grid;
    grid-template-columns: minmax(250px, 320px) 1fr;
    gap: 14px;
    align-items: start;
}
@media (max-width: 760px) {
    .failures-layout { grid-template-columns: 1fr; }
    .timeline-axis { padding-left: 0; }
    .waterfall-row { grid-template-columns: 1fr 90px; }
    .waterfall-track { grid-column: 1 / -1; }
}
.failure-list { display: flex; flex-direction: column; gap: 5px; max-height: 580px; overflow-y: auto; }
.failure-nav-item {
    display: flex;
    align-items: flex-start;
    gap: 9px;
    padding: 8px 10px;
    border-radius: 10px;
    border: 1px solid var(--ei-hairline);
    background: var(--ei-bg);
    text-align: left;
    cursor: pointer;
    width: 100%;
    transition: background 120ms var(--ei-ease), border-color 120ms var(--ei-ease);
}
.failure-nav-item:hover { background: var(--ei-hover); }
.failure-nav-item.selected {
    background: color-mix(in srgb, var(--ei-focus) 13%, transparent);
    border-color: color-mix(in srgb, var(--ei-focus) 52%, transparent);
}
.failure-nav-badge {
    width: 20px;
    height: 20px;
    border-radius: 6px;
    background: color-mix(in srgb, var(--ei-failed) 14%, transparent);
    border: 1px solid color-mix(in srgb, var(--ei-failed) 34%, transparent);
    color: var(--ei-failed);
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 10.5px;
    font-weight: 700;
    flex-shrink: 0;
    margin-top: 1px;
}
.failure-nav-body {
    flex: 1 1 auto;
    min-width: 0;
}
.failure-nav-title {
    font-weight: 600;
    font-size: 12px;
    line-height: 1.3;
    display: flex;
    align-items: center;
    gap: 5px;
    flex-wrap: wrap;
}
.failure-nav-meta {
    font-size: 11px;
    color: var(--ei-muted);
    margin-top: 2px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.failure-nav-err {
    font-family: var(--ei-mono);
    font-size: 10.5px;
    color: var(--ei-failed);
    margin-top: 3px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
}
.failure-detail-header {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 10px 14px;
    margin-bottom: 12px;
}
.failure-detail-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
}
.failure-shared-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    flex-wrap: wrap;
    gap: 8px;
    padding: 8px 12px;
    margin-bottom: 12px;
    border-radius: 9px;
    border: 1px solid color-mix(in srgb, var(--ei-amber) 34%, transparent);
    background: color-mix(in srgb, var(--ei-amber) 9%, transparent);
    font-size: 12px;
}
.failure-error-callout {
    margin-top: 10px;
    border-radius: 10px;
    border: 1px solid color-mix(in srgb, var(--ei-failed) 28%, transparent);
    border-left: 3.5px solid var(--ei-failed);
    background: color-mix(in srgb, var(--ei-failed) 5.5%, var(--ei-bg));
    overflow: hidden;
}
.failure-error-head {
    display: flex;
    align-items: flex-start;
    justify-content: space-between;
    gap: 8px;
    padding: 10px 13px;
    border-bottom: 1px solid color-mix(in srgb, var(--ei-failed) 16%, transparent);
    background: color-mix(in srgb, var(--ei-failed) 7%, transparent);
}
.failure-error-headline {
    font-family: var(--ei-mono);
    font-size: 12px;
    font-weight: 600;
    color: var(--ei-failed);
    line-height: 1.45;
    overflow-wrap: anywhere;
    word-break: break-word;
}
.failure-error-pre {
    font-family: var(--ei-mono);
    font-size: 11.5px;
    line-height: 1.5;
    padding: 10px 13px;
    margin: 0;
    overflow-x: auto;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 260px;
    overflow-y: auto;
    color: var(--ei-fg);
}
.assertion-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
    gap: 10px;
    margin: 10px 0;
}
.assertion-box {
    border: 1px solid var(--ei-hairline);
    border-radius: 10px;
    padding: 10px 13px;
    background: var(--ei-code-bg);
}
.assertion-box.expected { border-top: 3px solid var(--ei-passed); }
.assertion-box.actual { border-top: 3px solid var(--ei-failed); }
.code-block {
    font-family: var(--ei-mono);
    font-size: 12px;
    background: var(--ei-code-bg);
    border: 1px solid var(--ei-hairline);
    border-radius: 9px;
    padding: 11px 13px;
    overflow-x: auto;
    white-space: pre-wrap;
    word-break: break-word;
    max-height: 290px;
    overflow-y: auto;
    margin: 6px 0 0;
}
.step-trail {
    position: relative;
    padding-left: 18px;
}
.step-trail::before {
    content: '';
    position: absolute;
    left: 6px;
    top: 12px;
    bottom: 12px;
    width: 1.5px;
    background: var(--ei-hairline-strong);
}
.step-seq-row {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6.5px 10px;
    border-radius: 8px;
    font-size: 12.5px;
    margin-bottom: 5px;
    background: var(--ei-bg);
    border: 1px solid transparent;
    width: 100%;
    text-align: left;
    cursor: pointer;
    transition: background 120ms var(--ei-ease);
}
.step-seq-row::before {
    content: '';
    position: absolute;
    left: -15.5px;
    width: 8px;
    height: 8px;
    border-radius: 999px;
    background: var(--ei-skipped);
    border: 2px solid var(--ei-card);
}
.step-seq-row.passed::before { background: var(--ei-passed); }
.step-seq-row.failed::before, .step-seq-row.errored::before, .step-seq-row.undefined::before, .step-seq-row.ambiguous::before { background: var(--ei-failed); }
.step-seq-row:hover { background: var(--ei-hover); }
.step-seq-row.failed, .step-seq-row.errored, .step-seq-row.undefined, .step-seq-row.ambiguous {
    border-color: color-mix(in srgb, var(--ei-failed) 42%, transparent);
    background: color-mix(in srgb, var(--ei-failed) 11%, var(--ei-bg));
    font-weight: 600;
}
.step-seq-row.skipped { opacity: 0.6; }

/* Output drawer */
.output-drawer {
    flex: 0 0 auto;
    border-top: 1px solid var(--ei-hairline);
    background: var(--ei-surface);
    display: flex;
    flex-direction: column;
    max-height: 36vh;
    min-height: 155px;
}
.output-drawer-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 7px 18px;
    border-bottom: 1px solid var(--ei-hairline);
}
.output-pre {
    flex: 1 1 auto;
    margin: 0;
    padding: 12px 18px;
    overflow: auto;
    font-family: var(--ei-mono);
    font-size: 11.5px;
    line-height: 1.5;
    white-space: pre-wrap;
    word-break: break-word;
    background: var(--ei-bg);
}

.timeline-empty-card {
    display: flex;
    flex-direction: column;
    gap: 12px;
}
.timeline-empty-banner {
    display: flex;
    align-items: flex-start;
    gap: 12px;
    padding: 12px 14px;
    border-radius: 10px;
    border: 1px solid var(--ei-hairline);
    background: var(--ei-bg);
}
.timeline-empty-icon {
    width: 28px;
    height: 28px;
    border-radius: 8px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    font-size: 13px;
    font-weight: 700;
    flex-shrink: 0;
    background: color-mix(in srgb, var(--ei-fg) 8%, transparent);
    color: var(--ei-muted);
}
.timeline-empty-icon.skipped { background: color-mix(in srgb, var(--ei-skipped) 18%, transparent); color: var(--ei-muted); }
.timeline-empty-icon.cancelled { background: color-mix(in srgb, var(--ei-warning) 18%, transparent); color: var(--ei-warning); }
.timeline-empty-icon.errored, .timeline-empty-icon.failed { background: color-mix(in srgb, var(--ei-failed) 15%, transparent); color: var(--ei-failed); }
.skip-reason-box {
    margin-top: 6px;
    padding: 6px 10px;
    border-radius: 7px;
    background: color-mix(in srgb, var(--ei-fg) 5.5%, transparent);
    border: 1px solid var(--ei-hairline);
    font-family: var(--ei-mono);
    font-size: 11.5px;
    color: var(--ei-fg);
    white-space: pre-wrap;
    word-break: break-word;
}

.empty-state {
    max-width: 500px;
    margin: 64px auto;
    text-align: center;
    padding: 32px 28px;
    border: 1px solid var(--ei-hairline);
    border-radius: var(--ei-radius-lg);
    background: var(--ei-card);
}
.empty-state h2 { margin: 14px 0 8px; font-size: 18px; letter-spacing: -0.025em; }
.empty-state p { margin: 0 0 18px; color: var(--ei-muted); font-size: 13px; }

@media (prefers-reduced-motion: reduce) {
    * { transition: none !important; animation: none !important; }
}
@media (forced-colors: active) {
    .map-cell, .btn, .section-card, .insight-tile, .hero-card, .segmented-control { border: 1px solid CanvasText; }
}
</style>
</head>
<body>
<div id="app" class="app-shell" role="application" aria-label="Gherkin Execution Inspector"></div>
<div id="map-popover" class="map-popover" role="tooltip" aria-hidden="true"></div>
<script nonce="${nonce}">
(function () {
    const vscode = acquireVsCodeApi();
    let snapshot = ${serializedSnapshot};

    const initialUi = (snapshot && snapshot.uiState) || {};
    const ui = {
        mapFilter: initialUi.mapFilter || 'all',
        mapSearch: initialUi.mapSearch || '',
        mapTagFilter: initialUi.mapTagFilter || '',
        mapViewMode: initialUi.mapViewMode || 'auto',
        mapSort: initialUi.mapSort || 'default',
        featureSort: initialUi.featureSort || 'default',
        collapsedSections: { map: false, failed: false, features: false, perf: false },
        tagsExpanded: false,
        siblingsExpanded: false,
        mapPage: 1,
        mapPageSize: { list: 20, grid: 200, features: 5 },
        featurePage: 1,
        failedSummaryPage: 1,
        failedSummaryView: initialUi.failedSummaryView || 'auto',
        perfView: initialUi.perfView || 'cumulative',
        timelineSearch: initialUi.timelineSearch || '',
        timelineStatusFilter: initialUi.timelineStatusFilter || 'all',
        timelineSort: initialUi.timelineSort || 'order',
        selectedStepId: initialUi.selectedStepId || (snapshot && snapshot.selection && snapshot.selection.stepId) || null,
        failureSearch: initialUi.failureSearch || '',
        failureClusterId: initialUi.failureClusterId || 'all',
        clustersExpanded: false,
        regressionsOnly: Boolean(initialUi.regressionsOnly),
        outputScope: initialUi.outputScope || 'run',
        outputSearch: initialUi.outputSearch || '',
        runPickerOpen: false
    };
    let lastSyncedUiJson = '';
    function persistUiState() {
        const payload = {
            mapFilter: ui.mapFilter,
            mapSearch: ui.mapSearch,
            mapTagFilter: ui.mapTagFilter,
            mapViewMode: ui.mapViewMode,
            mapSort: ui.mapSort,
            featureSort: ui.featureSort,
            failedSummaryView: ui.failedSummaryView,
            perfView: ui.perfView,
            timelineSearch: ui.timelineSearch,
            timelineStatusFilter: ui.timelineStatusFilter,
            timelineSort: ui.timelineSort,
            selectedStepId: ui.selectedStepId,
            failureSearch: ui.failureSearch,
            failureClusterId: ui.failureClusterId,
            regressionsOnly: ui.regressionsOnly,
            outputScope: ui.outputScope,
            outputSearch: ui.outputSearch
        };
        const serialized = JSON.stringify(payload);
        if (serialized !== lastSyncedUiJson) {
            lastSyncedUiJson = serialized;
            vscode.postMessage({ type: 'syncUiState', uiState: payload });
        }
    }
    const requestedStepImpls = new Set();
    let liveClockInterval = null;
    let lastRenderedTab = null;
    let lastRenderedRunId = null;

    function esc(str) {
        if (str === null || str === undefined) { return ''; }
        return String(str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#039;');
    }

    function fmtMs(ms) {
        if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) { return '—'; }
        if (ms < 1000) { return Math.round(ms) + 'ms'; }
        const s = ms / 1000;
        if (s < 60) { return s.toFixed(2) + 's'; }
        const m = Math.floor(s / 60);
        const rem = Math.round(s % 60);
        return m + 'm ' + rem + 's';
    }

    function statusSymbol(status) {
        switch (status) {
            case 'passed': return '✓';
            case 'failed': return '✗';
            case 'errored': return '!';
            case 'running':
            case 'starting': return '●';
            case 'skipped': return '–';
            case 'not_executed': return '◦';
            case 'unknown': return '◌';
            case 'cancelled': return '⊘';
            case 'undefined': return '?';
            case 'ambiguous': return '≈';
            default: return '○';
        }
    }

    function statusLabel(status) {
        if (!status) { return 'Unknown'; }
        if (status === 'errored') { return 'Error'; }
        if (status === 'not_executed') { return 'Not Executed'; }
        return status.charAt(0).toUpperCase() + status.slice(1);
    }

    function runStatusLabel(status) {
        if (status === 'errored') { return 'Process Error'; }
        return statusLabel(status);
    }

    function isFail(status) {
        return status === 'failed' || status === 'errored' || status === 'undefined' || status === 'ambiguous';
    }

    function formatScenarioTitle(sc) {
        return sc.exampleLabel ? (sc.scenarioName + ' [' + sc.exampleLabel + ']') : sc.scenarioName;
    }

    function shortenErrPaths(line) {
        return String(line || '')
            .replace(/"(?:[A-Za-z]:[\\\\/]|\\/)[^"\\r\\n]*?[\\\\/]([^\\\\/"\\r\\n]+)"/g, '"$1"')
            .replace(/\\b(?:[A-Za-z]:[\\\\/]|\\/)[^\\s:"'\\r\\n]*?[\\\\/]([^\\\\/:\\s"'\\r\\n]+\\.(?:feature|py|ts|js|java|cs))/gi, '$1');
    }

    function cleanErrorText(text) {
        const str = String(text || '').trim();
        if (!str) { return ''; }
        const filtered = str.split(/\\r?\\n/).filter(l => !/^\\s*USING RUNNER:\\s*/i.test(l));
        return filtered.join('\\n').trim() || str;
    }

    function extractErrorHeadline(sc) {
        const failedStep = sc.steps ? sc.steps.find(st => isFail(st.status)) : null;
        const err = (failedStep && failedStep.error) || sc.error;
        if (!err) { return 'Execution failed'; }
        const pickFromText = (text) => {
            if (!text) { return null; }
            const lines = String(text)
                .split(/\\r?\\n/)
                .map(l => l.trim())
                .filter(Boolean)
                .filter(l => !/^Step:\\s*/i.test(l) && !/^USING RUNNER:\\s*/i.test(l));
            if (!lines.length) { return null; }
            const parseIdx = lines.findIndex(l => /^ParserError:\\s*Failed to parse\\s+"([^"]+)"/i.test(l));
            if (parseIdx !== -1) {
                const fileMatch = lines[parseIdx].match(/Failed to parse\\s+"([^"]+)"/i);
                const rawFile = fileMatch ? fileMatch[1] : '';
                const baseFile = rawFile.split(/[\\\\/]/).pop() || rawFile;
                const detailLine = lines.slice(parseIdx + 1).find(l => !/^File\\s+"/.test(l) && !/^Traceback\\b/i.test(l));
                if (detailLine) {
                    const lineMatch = detailLine.match(/\\bat\\s+line\\s+(\\d+)\\b/i);
                    const locTag = baseFile ? (lineMatch ? (baseFile + ':' + lineMatch[1]) : baseFile) : '';
                    const compactDetail = detailLine.replace(/^Parser failure\\s+in\\s+\\S+\\s+at\\s+line\\s+\\d+:\\s*/i, 'syntax error near ');
                    return locTag ? ('ParserError: ' + locTag + ' — ' + compactDetail) : ('ParserError: ' + detailLine);
                }
                return baseFile ? ('ParserError: Failed to parse ' + baseFile) : shortenErrPaths(lines[parseIdx]);
            }
            if (lines.some(l => /^Traceback \\(most recent call last\\):/i.test(l))) {
                let lastFrameIdx = -1;
                for (let i = 0; i < lines.length; i++) {
                    if (/^File\\s+"/.test(lines[i]) || /^at\\s+/.test(lines[i])) {
                        lastFrameIdx = i;
                    }
                }
                const tailStart = lastFrameIdx >= 0 ? lastFrameIdx + 1 : 0;
                for (let i = tailStart; i < lines.length; i++) {
                    const line = lines[i];
                    if (/^Traceback \\(most recent call last\\):/i.test(line) || /^File\\s+"/.test(line) || /^[~^]+$/.test(line)) {
                        continue;
                    }
                    if (/^(?:[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Failure|Warning|Exit)\\b\\s*(?::|$)|ASSERT FAILED:)/i.test(line)) {
                        const bareHeader = /^[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Failure|Warning|Exit)\\s*:\\s*$/i.test(line);
                        if (bareHeader && i + 1 < lines.length && !/^[~^]+$/.test(lines[i + 1])) {
                            return shortenErrPaths(line + ' ' + lines[i + 1]);
                        }
                        return shortenErrPaths(line);
                    }
                }
                for (let i = lines.length - 1; i >= 0; i--) {
                    const line = lines[i];
                    if (!/^Traceback \\(most recent call last\\):/i.test(line) && !/^File\\s+"/.test(line) && !/^[~^]+$/.test(line)) {
                        return shortenErrPaths(line);
                    }
                }
            }
            const nonFrame = lines.find(l => !/^File\\s+"/.test(l) && !/^at\\s+/.test(l) && !/^Traceback\\b/i.test(l));
            return shortenErrPaths(nonFrame || lines[0]);
        };
        const headline = pickFromText(err.message) || pickFromText(err.stackTrace);
        if (!headline) { return err.exceptionType || 'Execution failed'; }
        if (err.exceptionType && !headline.startsWith(err.exceptionType) && !/^ASSERT FAILED:/i.test(headline)) {
            return err.exceptionType + ': ' + headline;
        }
        return headline;
    }

    function formatErrorSnippetHtml(errText, isInfraError) {
        const str = String(errText || '');
        const m = str.match(/^([A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Failure)|ASSERT FAILED)\\s*:\\s*(.*)$/);
        if (m) {
            const cls = isInfraError ? 'err-prefix-error' : 'err-prefix-fail';
            return '<span class="' + cls + '">' + esc(m[1]) + ':</span> ' + esc(m[2]);
        }
        return esc(str);
    }

    function getFilteredTimelineScenarios(run) {
        if (!run) { return []; }
        const q = ui.timelineSearch.trim().toLowerCase();
        const filtered = run.scenarios.filter(sc => {
            if (ui.timelineStatusFilter !== 'all') {
                if (ui.timelineStatusFilter === 'failed') {
                    if (!isFail(sc.status)) { return false; }
                } else if (sc.status !== ui.timelineStatusFilter) {
                    return false;
                }
            }
            if (q) {
                const tagsStr = (sc.tags && sc.tags.length) ? (' ' + sc.tags.join(' ')) : '';
                const hay = (sc.featureName + ' ' + sc.scenarioName + ' ' + (sc.exampleLabel || '') + tagsStr).toLowerCase();
                if (!hay.includes(q)) { return false; }
            }
            return true;
        });
        if (ui.timelineSort === 'order') {
            return filtered;
        }
        return filtered.slice().sort((a, b) => {
            if (ui.timelineSort === 'slowest') {
                return (b.durationMs !== undefined ? b.durationMs : -1) - (a.durationMs !== undefined ? a.durationMs : -1);
            }
            if (ui.timelineSort === 'failures') {
                const fDiff = (isFail(a.status) ? 0 : 1) - (isFail(b.status) ? 0 : 1);
                return fDiff !== 0 ? fDiff : ((b.durationMs || -1) - (a.durationMs || -1));
            }
            if (ui.timelineSort === 'name') {
                return formatScenarioTitle(a).localeCompare(formatScenarioTitle(b));
            }
            return 0;
        });
    }

    function pickBestDefaultTimelineScenario(list) {
        if (!list || !list.length) { return null; }
        let best = null;
        let bestDur = -1;
        for (const sc of list) {
            if (sc.steps && sc.steps.length > 0) {
                const dur = typeof sc.durationMs === 'number' ? sc.durationMs : -1;
                if (!best || dur > bestDur) {
                    best = sc;
                    bestDur = dur;
                }
            }
        }
        return best || list[0];
    }

    function getFilteredFailures(run) {
        if (!run) { return []; }
        const allFailed = run.scenarios.filter(s => isFail(s.status));
        const clusters = run.failureClusters || [];
        const regressionIds = new Set((run.comparisonDelta && run.comparisonDelta.regressionScenarioIds) || []);
        const activeCluster = clusters.find(cl => cl.id === ui.failureClusterId);
        const clusterScIds = activeCluster ? new Set(activeCluster.scenarioIds) : null;
        const q = ui.failureSearch.trim().toLowerCase();
        return allFailed.filter(sc => {
            if (ui.regressionsOnly && !regressionIds.has(sc.id)) { return false; }
            if (clusterScIds && !clusterScIds.has(sc.id)) { return false; }
            if (!q) { return true; }
            const failedSt = (sc.steps || []).find(st => isFail(st.status));
            const errText = ((failedSt && failedSt.error && failedSt.error.message) || (sc.error && sc.error.message) || '');
            const hay = (sc.featureName + ' ' + sc.scenarioName + ' ' + (sc.exampleLabel || '') + ' ' + errText).toLowerCase();
            return hay.includes(q);
        });
    }

    function renderStepMarkup(st) {
        const hookLabel = st.hookKind ? ('Hook: ' + st.hookKind) : 'Hook';
        const hook = st.isHook ? '<span class="meta-pill" style="margin-right:5px;padding:0 6px;font-size:10px;">' + esc(hookLabel) + '</span>' : '';
        const kw = st.keyword ? '<span class="kw">' + esc(st.keyword) + '</span>' : '';
        return hook + kw + esc(st.text);
    }

    function renderStepTextWithKw(stepText) {
        const str = String(stepText || '');
        const m = str.match(/^(Given|When|Then|And|But|Dado|Dada|Dados|Dadas|Cuando|Entonces|Y|E|Pero|Soit|Quand|Alors|Et|Mais|Angenommen|Wenn|Dann|Und|Aber|\\*)\\s+(.*)$/i);
        if (m) {
            return '<span class="kw">' + esc(m[1]) + '</span>' + esc(m[2]);
        }
        return esc(str);
    }

    function fmtPerfMs(ms) {
        if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) { return '—'; }
        if (ms === 0) { return '<1ms'; }
        return fmtMs(ms);
    }

    function renderPaginationBar(cfg) {
        const minSize = cfg.sizeOptions && cfg.sizeOptions.length ? cfg.sizeOptions[0] : cfg.pageSize;
        if (cfg.totalPages <= 1 && cfg.totalItems <= minSize) {
            return '';
        }
        const pages = [];
        const tp = cfg.totalPages;
        const cp = cfg.page;
        if (tp <= 7) {
            for (let i = 1; i <= tp; i++) { pages.push(i); }
        } else {
            pages.push(1);
            if (cp > 3) { pages.push('...'); }
            const start = Math.max(2, cp - 1);
            const end = Math.min(tp - 1, cp + 1);
            for (let i = start; i <= end; i++) { pages.push(i); }
            if (cp < tp - 2) { pages.push('...'); }
            pages.push(tp);
        }

        const navHtml = tp > 1
            ? '<div class="pagination-nav" role="navigation" aria-label="Pagination">' +
                '<button type="button" class="page-btn" data-action="' + esc(cfg.pageAction) + '" data-page="' + (cp - 1) + '"' + (cp <= 1 ? ' disabled' : '') + ' aria-label="Previous page">' + svgIcon('chevronLeft', 12) + '</button>' +
                pages.map(p => p === '...'
                    ? '<span class="page-ellipsis">…</span>'
                    : '<button type="button" class="page-btn' + (p === cp ? ' active' : '') + '" data-action="' + esc(cfg.pageAction) + '" data-page="' + p + '" aria-current="' + (p === cp ? 'page' : 'false') + '">' + p + '</button>'
                ).join('') +
                '<button type="button" class="page-btn" data-action="' + esc(cfg.pageAction) + '" data-page="' + (cp + 1) + '"' + (cp >= tp ? ' disabled' : '') + ' aria-label="Next page">' + svgIcon('chevronRight', 12) + '</button>' +
              '</div>'
            : '';

        const sizeHtml = cfg.sizeOptions && cfg.sizeAction
            ? '<select class="page-size-select" data-action="' + esc(cfg.sizeAction) + '" data-view="' + esc(cfg.viewKey || '') + '" aria-label="Items per page">' +
                cfg.sizeOptions.map(sz =>
                    '<option value="' + sz + '"' + (cfg.pageSize === sz ? ' selected' : '') + '>' + sz + ' / page</option>'
                ).join('') +
              '</select>'
            : '';

        const rangeLabel = cfg.totalItems > 0
            ? 'Showing ' + (cfg.startIdx + 1) + '–' + cfg.endIdx + ' of ' + cfg.totalItems + (cfg.unitLabel ? ' ' + cfg.unitLabel : '')
            : '';

        return '<div class="pagination-bar">' +
            '<span>' + esc(rangeLabel) + '</span>' +
            navHtml +
            sizeHtml +
        '</div>';
    }

    function getSelectedScenario(run, preferredFailureOnly) {
        if (!run || !run.scenarios.length) { return null; }
        const pool = preferredFailureOnly ? run.scenarios.filter(s => isFail(s.status)) : run.scenarios;
        if (!pool.length) { return null; }
        if (snapshot.selection.scenarioId) {
            const found = pool.find(s => s.id === snapshot.selection.scenarioId);
            if (found) { return found; }
        }
        return pool[0];
    }

    function getOutlineSiblings(run, sc) {
        if (!run || !sc || !sc.isOutlineExample) { return []; }
        return run.scenarios.filter(other =>
            other.isOutlineExample &&
            other.featureId === sc.featureId &&
            other.scenarioName === sc.scenarioName
        );
    }

    function timingProvenanceLabel(src) {
        if (src === 'framework') { return 'Framework-measured'; }
        if (src === 'observed') { return 'Observed'; }
        if (src === 'estimated') { return 'Estimated'; }
        if (src === 'mixed') { return 'Mixed timing'; }
        return 'Timing unavailable';
    }

    function renderOutlineResultsCard(run, selected) {
        if (!selected || !selected.isOutlineExample) { return ''; }
        const outlineMap = run.outlineResultsByScenarioId || {};
        const view = outlineMap[selected.id];
        if (!view || !view.blocks || view.blocks.length === 0) { return ''; }

        const blocksHtml = view.blocks.map(block => {
            const countsBits = [];
            if (block.passedCount > 0) { countsBits.push('<span style="color:var(--ei-passed);">' + block.passedCount + ' passed</span>'); }
            if (block.failedCount > 0) { countsBits.push('<span style="color:var(--ei-failed);">' + block.failedCount + ' failed</span>'); }
            if (block.skippedCount > 0) { countsBits.push('<span>' + block.skippedCount + ' skipped</span>'); }
            if (block.otherCount > 0) { countsBits.push('<span>' + block.otherCount + ' other</span>'); }

            const blockLineBtn = (view.featureUri && run.capabilities.sourceNavigation && typeof block.groupLine === 'number')
                ? '<button type="button" class="btn compact" data-action="open-source" data-uri="' + esc(view.featureUri) + '" data-line="' + esc(block.groupLine) + '" title="Open Examples block in feature file">L' + esc(block.groupLine) + '</button>'
                : '';

            const headerColsHtml = block.columns.map(col => '<th>' + esc(col) + '</th>').join('');
            const rowsHtml = block.rows.map((row, idx) => {
                const isSel = row.scenarioId === selected.id;
                const cellsHtml = block.columns.map((_, colIdx) => {
                    const val = row.values[colIdx] !== undefined ? String(row.values[colIdx]) : '';
                    return '<td><span class="outline-cell-val" title="' + esc(val) + '">' + esc(val) + '</span></td>';
                }).join('');
                const navTitle = row.sourceFreshness && row.sourceFreshness.state === 'deleted'
                    ? 'Source file was deleted after this execution'
                    : (row.sourceFreshness && row.sourceFreshness.state === 'modified'
                        ? ('Source file edited since this run — recorded line ' + row.line + ' may be stale')
                        : (row.canNavigate
                            ? ('Open exact Examples row (line ' + row.line + ')')
                            : 'Source navigation unavailable for this row'));
                const rerunTitle = row.canRerun
                    ? 'Rerun this Examples row via TestController'
                    : (!snapshot.isWorkspaceTrusted
                        ? 'Disabled in untrusted workspace'
                        : (run.isActive
                            ? 'Unavailable while run is active'
                            : (!run.capabilities.outlineExampleGranularity
                                ? 'Row-level rerun unsupported by framework'
                                : 'Source file unavailable')));
                const debugTitle = row.canDebug
                    ? 'Debug this Examples row'
                    : (!run.capabilities.debugging ? 'Debugging unsupported by framework' : rerunTitle);
                return '<tr class="outline-row' + (isSel ? ' selected' : '') + '" data-action="open-timeline-scenario" data-scenario-id="' + esc(row.scenarioId) + '" aria-selected="' + (isSel ? 'true' : 'false') + '">' +
                    '<td><button type="button" class="outline-row-idx-btn" data-action="open-timeline-scenario" data-scenario-id="' + esc(row.scenarioId) + '" title="Inspect step timeline for row #' + (idx + 1) + '">#' + (idx + 1) + (row.line ? ' · L' + row.line : '') + '</button></td>' +
                    '<td><span class="meta-pill status-' + esc(row.status) + '" style="padding:1px 7px;font-size:11px;">' + statusSymbol(row.status) + ' ' + esc(statusLabel(row.status)) + '</span></td>' +
                    cellsHtml +
                    '<td class="outline-dur">' + esc(fmtPerfMs(row.durationMs)) + '</td>' +
                    '<td><div class="outline-row-actions">' +
                        '<button type="button" class="btn compact" data-action="open-source" data-uri="' + esc(view.featureUri || '') + '" data-line="' + esc(row.line || 1) + '"' + (row.canNavigate ? '' : ' disabled') + ' title="' + esc(navTitle) + '">' + svgIcon('file', 11) + '</button>' +
                        '<button type="button" class="btn compact" data-action="rerun-scenario" data-run-id="' + esc(run.id) + '" data-scenario-id="' + esc(row.scenarioId) + '"' + (row.canRerun ? '' : ' disabled') + ' title="' + esc(rerunTitle) + '">' + svgIcon('play', 10) + '</button>' +
                        '<button type="button" class="btn compact" data-action="debug-scenario" data-run-id="' + esc(run.id) + '" data-scenario-id="' + esc(row.scenarioId) + '"' + (row.canDebug ? '' : ' disabled') + ' title="' + esc(debugTitle) + '">' + svgIcon('bug', 11) + '</button>' +
                    '</div></td>' +
                '</tr>';
            }).join('');

            return '<div class="outline-block" aria-label="' + esc(block.groupName) + '">' +
                '<div class="outline-block-header">' +
                    '<span class="outline-block-title">' + esc(block.groupName) + ' <span style="font-weight:400;color:var(--ei-muted);">(' + block.rows.length + ' row' + (block.rows.length === 1 ? '' : 's') + ')</span></span>' +
                    '<span class="outline-block-meta">' + countsBits.join(' · ') + blockLineBtn + '</span>' +
                '</div>' +
                '<div class="outline-table-wrap">' +
                    '<table class="outline-table">' +
                        '<thead><tr><th>Row</th><th>Status</th>' + headerColsHtml + '<th>Duration</th><th>Actions</th></tr></thead>' +
                        '<tbody>' + rowsHtml + '</tbody>' +
                    '</table>' +
                '</div>' +
            '</div>';
        }).join('');

        return '<section class="section-card outline-results-card" aria-label="Scenario Outline Results">' +
            '<div class="section-header" style="margin-bottom:8px;">' +
                '<h3 class="section-title">Scenario Outline Results <span style="font-weight:400;color:var(--ei-muted);">(' + view.totalRows + ' row' + (view.totalRows === 1 ? '' : 's') + ' · ' + view.blocks.length + ' Examples block' + (view.blocks.length === 1 ? '' : 's') + ')</span></h3>' +
                (view.isPartialSelection
                    ? '<span class="meta-pill delta-warn" title="Only a subset of rows was selected for this run">Partial selection</span>'
                    : '<span style="font-size:11.5px;color:var(--ei-muted);">Select a row to inspect its step timeline</span>') +
            '</div>' +
            blocksHtml +
        '</section>';
    }

    function renderSiblingStrip(run, sc, targetTab) {
        const siblings = getOutlineSiblings(run, sc);
        if (siblings.length <= 1) { return ''; }
        const maxInline = ui.siblingsExpanded ? siblings.length : 10;
        let visible = siblings.slice(0, maxInline);
        if (!ui.siblingsExpanded && !visible.some(s => s.id === sc.id)) {
            visible = visible.slice(0, maxInline - 1).concat([sc]);
        }
        const hiddenCount = Math.max(0, siblings.length - visible.length);
        return '<div class="sibling-strip" aria-label="Scenario Outline examples">' +
            '<span style="font-size:11px;color:var(--ei-muted);margin-right:4px;">Outline Examples (' + siblings.length + '):</span>' +
            visible.map(sib =>
                '<button type="button" class="sibling-pill ' + esc(sib.status) + (sib.id === sc.id ? ' active' : '') + '" ' +
                    'data-action="' + (targetTab === 'failures' && isFail(sib.status) ? 'open-failure-scenario' : 'open-timeline-scenario') + '" ' +
                    'data-scenario-id="' + esc(sib.id) + '" title="' + esc(formatScenarioTitle(sib) + ' · ' + statusLabel(sib.status)) + '">' +
                    statusSymbol(sib.status) + ' ' + esc(sib.exampleLabel || 'Row') +
                '</button>'
            ).join('') +
            (hiddenCount > 0
                ? '<button type="button" class="sibling-pill" data-action="toggle-siblings-expand">+' + hiddenCount + ' more</button>'
                : (siblings.length > 10 ? '<button type="button" class="sibling-pill" data-action="toggle-siblings-expand">Show less</button>' : '')) +
        '</div>';
    }

    function svgIcon(name, size) {
        const s = size || 13;
        const paths = {
            pulse: '<path d="M3 13H7.5L10 6.5L13.5 17.5L16 11L18 13H21"/>',
            refresh: '<path d="M21 12a9 9 0 1 1-2.64-6.36"/><polyline points="21 3 21 9 15 9"/>',
            copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
            check: '<polyline points="20 6 9 17 4 12"/>',
            terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
            beaker: '<path d="M9 3h6M10 3v5.5L5.2 17.8A2 2 0 0 0 7 20.5h10a2 2 0 0 0 1.8-2.7L14 8.5V3"/>',
            search: '<circle cx="11" cy="11" r="7"/><line x1="20" y1="20" x2="16.2" y2="16.2"/>',
            play: '<polygon points="6 4 20 12 6 20 6 4"/>',
            bug: '<rect x="7" y="8" width="10" height="11" rx="5"/><path d="M9 8V6a3 3 0 0 1 6 0v2M4 13h3M17 13h3M5 9l2.5 1.5M19 9l-2.5 1.5M5 18l2.5-1.5M19 18l-2.5-1.5"/>',
            file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>',
            code: '<polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/>',
            alert: '<circle cx="12" cy="12" r="9"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/>',
            chevronLeft: '<polyline points="15 18 9 12 15 6"/>',
            chevronRight: '<polyline points="9 18 15 12 9 6"/>',
            chevronDown: '<polyline points="6 9 12 15 18 9"/>',
            clock: '<circle cx="12" cy="12" r="9"/><polyline points="12 7 12 12 15.5 14"/>',
            zap: '<polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/>',
            activity: '<polyline points="22 12 18 12 15 21 9 3 6 12 2 12"/>',
            info: '<circle cx="12" cy="12" r="9"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>'
        };
        const body = paths[name] || '';
        return '<span class="ico" aria-hidden="true"><svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">' + body + '</svg></span>';
    }

    function flashCopiedButton(btn) {
        if (!btn) { return; }
        const origHtml = btn.getAttribute('data-orig-html') || btn.innerHTML;
        btn.setAttribute('data-orig-html', origHtml);
        btn.classList.add('copied');
        btn.innerHTML = svgIcon('check', 12) + '<span>Copied</span>';
        setTimeout(() => {
            btn.classList.remove('copied');
            btn.innerHTML = origHtml;
        }, 1500);
    }

    function renderUnifiedToolbar(run) {
        const runs = snapshot.runs || [];
        const activeTab = snapshot.selection.tab || 'overview';
        const failCount = run ? run.counts.failedTotal : 0;

        const tabDef = [
            { id: 'overview', label: 'Overview', badge: run ? String(run.counts.total) : '', title: run ? (run.counts.discovered !== run.counts.selected ? ('Overview: ' + run.counts.discovered + ' discovered / ' + run.counts.selected + ' selected') : ('Overview: ' + run.counts.total + ' executable cases')) : '' },
            { id: 'timeline', label: 'Timeline', badge: run ? String(run.counts.discovered) : '', title: run ? ('Timeline: ' + run.counts.discovered + ' recorded scenario' + (run.counts.discovered === 1 ? '' : 's')) : '' },
            { id: 'failures', label: 'Failures', badge: String(failCount), isFail: failCount > 0, title: 'Failures: ' + failCount + ' failed or errored' }
        ];

        const statusPill = run
            ? '<span class="meta-pill status-' + esc(run.status) + '" title="' + esc(run.status === 'errored' ? 'Test runner process exited with an error before completing scenarios' : ('Execution status: ' + runStatusLabel(run.status))) + '" aria-label="Execution status: ' + esc(runStatusLabel(run.status)) + '">' + (run.isActive ? '<span class="live-dot" aria-hidden="true"></span>' : statusSymbol(run.status)) + ' ' + esc(runStatusLabel(run.status)) + '</span>'
            : '';

        const outPressed = snapshot.selection.showOutput ? 'true' : 'false';

        let pickerHtml = '<span style="font-weight:600;font-size:13px;letter-spacing:-0.01em;">Execution Inspector</span>';
        if (runs.length > 0 && run) {
            const triggerTitle = 'Run #' + run.sequenceNumber + ' · ' + run.name + ' (' + runStatusLabel(run.status) + ' · ' + new Date(run.startTime).toLocaleTimeString() + ')';
            const menuItemsHtml = ui.runPickerOpen
                ? '<div class="run-picker-menu" role="listbox" aria-label="Execution history">' +
                    runs.map((r, idx) => {
                        const isSel = r.id === run.id;
                        const rFail = r.counts.failedTotal;
                        const badgeText = r.isActive ? 'Live' : (idx === 0 ? 'Latest' : 'History');
                        const badgeCls = r.isActive ? 'status-running' : (idx === 0 ? '' : 'historical');
                        return '<button type="button" role="option" aria-selected="' + (isSel ? 'true' : 'false') + '" class="run-picker-item' + (isSel ? ' selected' : '') + '" data-action="choose-run" data-run-id="' + esc(r.id) + '">' +
                            '<span class="run-dot ' + esc(r.status) + '" style="margin-top:5px;"></span>' +
                            '<span class="run-picker-item-body">' +
                                '<span class="run-picker-item-top">' +
                                    '<span style="color:var(--ei-muted);flex-shrink:0;">#' + r.sequenceNumber + '</span>' +
                                    '<span class="run-picker-item-title">' + esc(r.name) + '</span>' +
                                    '<span class="meta-pill ' + badgeCls + '" style="padding:0 6px;font-size:10px;margin-left:auto;">' + badgeText + '</span>' +
                                '</span>' +
                                '<div class="run-picker-item-sub">' +
                                    r.counts.passed + ' passed' +
                                    (rFail > 0 ? ' · <span style="color:var(--ei-failed);font-weight:600;">' + rFail + ' failed</span>' : '') +
                                    (r.counts.skipped > 0 ? ' · ' + r.counts.skipped + ' skipped' : '') +
                                    (r.counts.notExecuted > 0 ? ' · ' + r.counts.notExecuted + ' not executed' : '') +
                                    (r.counts.unknown > 0 ? ' · ' + r.counts.unknown + ' unknown' : '') +
                                    (r.counts.cancelled > 0 ? ' · ' + r.counts.cancelled + ' cancelled' : '') +
                                    ' · ' + esc(fmtMs(r.durationMs)) +
                                    ' · ' + esc(new Date(r.startTime).toLocaleTimeString()) +
                                '</div>' +
                            '</span>' +
                            (isSel ? '<span style="color:var(--ei-focus);margin-top:3px;">' + svgIcon('check', 13) + '</span>' : '') +
                        '</button>';
                    }).join('') +
                  '</div>'
                : '';

            pickerHtml = '<div class="run-picker-wrap">' +
                '<button type="button" class="run-picker-trigger" data-action="toggle-run-picker" aria-haspopup="listbox" aria-expanded="' + (ui.runPickerOpen ? 'true' : 'false') + '" title="' + esc(triggerTitle) + '">' +
                    '<span class="run-dot ' + esc(run.status) + '"></span>' +
                    '<span class="run-picker-num">#' + run.sequenceNumber + '</span>' +
                    '<span class="run-picker-name">' + esc(run.name) + '</span>' +
                    '<span class="run-picker-chevron">' + svgIcon('chevronDown', 12) + '</span>' +
                '</button>' +
                menuItemsHtml +
            '</div>';
        }

        return '<header class="unified-bar">' +
            '<div class="bar-left">' +
                '<span class="brand-mark" title="Gherkin Execution Inspector">' + svgIcon('pulse', 14) + '</span>' +
                pickerHtml +
                statusPill +
                (run && run.isHistorical ? '<span class="meta-pill historical" title="Viewing a retained in-memory historical run">History</span>' : '') +
            '</div>' +
            '<nav class="bar-center" aria-label="Inspector sections">' +
                '<div class="segmented-control" role="tablist">' +
                    tabDef.map(t =>
                        '<button class="seg-btn" role="tab" type="button" id="tab-' + t.id + '" aria-selected="' + (activeTab === t.id ? 'true' : 'false') + '" data-action="select-tab" data-tab="' + t.id + '"' + (t.title ? ' title="' + esc(t.title) + '"' : '') + '>' +
                            '<span>' + esc(t.label) + '</span>' +
                            (t.badge ? '<span class="seg-badge' + (t.isFail ? ' has-failures' : '') + '">' + esc(t.badge) + '</span>' : '') +
                        '</button>'
                    ).join('') +
                '</div>' +
            '</nav>' +
            '<div class="bar-right">' +
                (run ? '<button class="btn icon-pill" type="button" data-action="export-markdown" data-run-id="' + esc(run.id) + '" title="Copy Markdown summary for PRs or chat" aria-label="Copy Markdown summary">' + svgIcon('copy', 13) + '<span class="btn-label">Summary</span></button>' : '') +
                '<button class="btn icon-pill" type="button" data-action="toggle-output" aria-pressed="' + outPressed + '" title="' + esc(run && run.availability && run.availability.executionLogs === 'unsupported' && !(run.lateDiagnostics && run.lateDiagnostics.length > 0) ? 'Execution logs are not supported by this framework' : 'Toggle execution output drawer') + '" aria-label="Toggle execution output">' + svgIcon('terminal', 13) + '<span class="btn-label">Output</span></button>' +
                (snapshot.isExecutionSidebarVisible === false
                    ? '<button class="btn icon-pill" type="button" data-action="open-execution-sidebar" title="Return to Gherkin Execution analysis sidebar" aria-label="Return to Gherkin Execution sidebar">' + svgIcon('pulse', 13) + '<span class="btn-label">Execution</span></button>'
                    : '<button class="btn icon-pill" type="button" data-action="open-testing-view" title="Switch sidebar to native VS Code Testing view" aria-label="Open Testing view">' + svgIcon('beaker', 13) + '<span class="btn-label">Testing</span></button>') +
            '</div>' +
        '</header>';
    }

    function renderEmptyState() {
        return '<div class="empty-state">' +
            '<span class="brand-mark" style="width:42px;height:42px;border-radius:12px;margin:0 auto;" aria-hidden="true">' +
                '<svg width="22" height="22" viewBox="0 0 24 24" fill="none">' +
                    '<path d="M3 13H7.5L10 6.5L13.5 17.5L16 11L18 13H21" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/>' +
                '</svg>' +
            '</span>' +
            '<h2>Don’t Just Run Your Tests. Understand Them.</h2>' +
            '<p>Launch any feature, scenario, or Scenario Outline example from the native VS Code Testing view to explore live pass rates, execution maps, step waterfalls, and clustered failures here.</p>' +
            '<button class="btn primary" type="button" data-action="open-testing-view">Open Native Testing View</button>' +
        '</div>';
    }

    function renderOverview(run) {
        const c = run.counts;
        const perf = run.performance;
        const delta = run.comparisonDelta;
        const failedTotal = c.failedTotal;
        const passRateNum = typeof c.passRatePercent === 'number' ? c.passRatePercent : null;
        const totalForRing = Math.max(1, c.total);

        // Multi-segment donut ring reconciled with progress bar & canonical status taxonomy
        const radius = 39;
        const circ = 2 * Math.PI * radius;
        const passArc = (c.passed / totalForRing) * circ;
        const failArc = (failedTotal / totalForRing) * circ;
        const skipArc = ((c.skipped + c.notExecuted + c.unknown + c.cancelled) / totalForRing) * circ;
        const runArc = (c.running / totalForRing) * circ;

        const totalForBar = Math.max(1, c.total);
        const pct = (n) => ((n / totalForBar) * 100).toFixed(2) + '%';

        let bannerHtml = '';
        if (run.processError) {
            bannerHtml = '<div class="banner error" role="alert"><div><strong>Execution process error:</strong> ' + esc(run.processError.message.split('\\n')[0]) + '</div>' +
                '<button class="btn compact" type="button" data-action="toggle-output">' + svgIcon('terminal', 12) + '<span>View Output</span></button></div>';
        } else if (run.status === 'cancelled') {
            bannerHtml = '<div class="banner warning" role="status"><div><strong>Execution cancelled</strong> — completed ' + c.completed + ' of ' + c.totalSelected + ' selected test cases.</div></div>';
        } else if (run.hasDeletedSources) {
            bannerHtml = '<div class="banner warning" role="status"><div><strong>Source file deleted after run</strong> — historical results and row values are preserved unchanged; navigation is disabled for missing files.</div></div>';
        } else if (run.hasStaleSources) {
            bannerHtml = '<div class="banner warning" role="status"><div><strong>Source file edited after run</strong> — historical results and row values are preserved unchanged; source line navigation may be stale.</div></div>';
        } else if (!run.isActive && c.unreportedSelected > 0) {
            bannerHtml = '<div class="banner warning" role="status"><div><strong>Incomplete execution</strong> — ' + c.unreportedSelected + ' of ' + c.selected + ' selected test case' + (c.unreportedSelected === 1 ? ' was' : 's were') + ' never reported by the runner.</div></div>';
        } else if (run.availability && run.availability.allSourcesMissing && run.scenarios.length > 0) {
            bannerHtml = '<div class="banner warning" role="status"><div><strong>Source locations unavailable</strong> — this run did not report source file URIs; source navigation and rerun actions are disabled.</div></div>';
        }

        // In-session comparison pills + baseline picker
        const comparableRuns = run.comparableRuns || [];
        let deltaHtml = '';
        if (delta || comparableRuns.length > 0) {
            const pills = [];
            if (comparableRuns.length > 0) {
                pills.push(
                    '<select class="compare-select" data-action="select-compare-run" aria-label="Compare against previous run">' +
                        comparableRuns.map(cr =>
                            '<option value="' + esc(cr.id) + '"' + (delta && delta.previousRunId === cr.id ? ' selected' : '') + '>vs Run #' + cr.sequenceNumber + '</option>'
                        ).join('') +
                    '</select>'
                );
            }
            if (delta && delta.comparability === 'non_comparable') {
                const reasonText = (delta.comparabilityReasons || []).join(', ').replace(/_/g, ' ') || 'incompatible runs';
                pills.push('<span class="meta-pill delta-warn" title="Run #' + delta.previousSequenceNumber + ' is not comparable (' + esc(reasonText) + '); percentage and timing deltas are suppressed">Not comparable</span>');
            } else if (delta && delta.comparability === 'partial') {
                pills.push('<span class="meta-pill delta-warn" title="Partial comparison over ' + delta.matchedCount + ' common case(s); wall-clock delta omitted because selection scopes differ">Partial · ' + delta.matchedCount + ' common</span>');
            }
            if (delta && delta.regressionScenarioIds.length > 0) {
                pills.push('<button type="button" class="meta-pill delta-bad clickable" data-action="open-regressions" title="Passed in Run #' + delta.previousSequenceNumber + ' and failed here (among ' + delta.passRateDenominator + ' common evaluated)">▲ ' + delta.regressionScenarioIds.length + ' Regression' + (delta.regressionScenarioIds.length === 1 ? '' : 's') + '</button>');
            }
            if (delta && delta.fixedScenarioIds.length > 0) {
                pills.push('<span class="meta-pill delta-good" title="Failed in Run #' + delta.previousSequenceNumber + ' and passed here (among ' + delta.passRateDenominator + ' common evaluated)">' + svgIcon('check', 11) + ' ' + delta.fixedScenarioIds.length + ' Fixed</span>');
            }
            if (delta && delta.addedScenarioIds && delta.addedScenarioIds.length > 0) {
                pills.push('<span class="meta-pill" title="Present in this run but not in Run #' + delta.previousSequenceNumber + '">+' + delta.addedScenarioIds.length + ' Added</span>');
            }
            if (delta && delta.removedScenarioIds && delta.removedScenarioIds.length > 0) {
                pills.push('<span class="meta-pill" title="Present in Run #' + delta.previousSequenceNumber + ' but removed or renamed here">-' + delta.removedScenarioIds.length + ' Removed</span>');
            }
            if (delta && delta.notSelectedScenarioIds && delta.notSelectedScenarioIds.length > 0) {
                pills.push('<span class="meta-pill" title="Present in Run #' + delta.previousSequenceNumber + ' but not selected or not executed in this run">' + delta.notSelectedScenarioIds.length + ' Not selected</span>');
            }
            if (delta && delta.unknownScenarioIds && delta.unknownScenarioIds.length > 0) {
                pills.push('<span class="meta-pill" title="Common case(s) with skipped, cancelled, or unknown status in either run">' + delta.unknownScenarioIds.length + ' Unknown</span>');
            }
            if (delta && delta.ambiguousScenarioIds && delta.ambiguousScenarioIds.length > 0) {
                pills.push('<span class="meta-pill delta-warn" title="' + delta.ambiguousScenarioIds.length + ' test case(s) had duplicate identities against Run #' + delta.previousSequenceNumber + ' and were not guessed">⚠ ' + delta.ambiguousScenarioIds.length + ' Ambiguous</span>');
            }
            if (delta && delta.comparability !== 'non_comparable' && typeof delta.passRateDelta === 'number' && delta.passRateDelta !== 0 && delta.passRateDenominator > 0) {
                const up = delta.passRateDelta > 0;
                pills.push('<span class="meta-pill ' + (up ? 'delta-good' : 'delta-bad') + '" title="Common pass rate: ' + delta.commonCurrentPassed + '/' + delta.passRateDenominator + ' vs ' + delta.commonPreviousPassed + '/' + delta.passRateDenominator + ' in Run #' + delta.previousSequenceNumber + '">' + (up ? '+' : '') + delta.passRateDelta + '% (' + delta.passRateDenominator + ' common)</span>');
            }
            if (delta && delta.comparability === 'full' && typeof delta.wallClockDeltaMs === 'number' && Math.abs(delta.wallClockDeltaMs) >= 10) {
                const faster = delta.wallClockDeltaMs < 0;
                pills.push('<span class="meta-pill ' + (faster ? 'delta-good' : '') + '" title="Full-run wall-clock delta vs Run #' + delta.previousSequenceNumber + '">' + (faster ? '-' + fmtMs(Math.abs(delta.wallClockDeltaMs)) + ' wall-clock' : '+' + fmtMs(delta.wallClockDeltaMs) + ' wall-clock') + '</span>');
            } else if (delta && delta.comparability === 'partial' && typeof delta.commonAccumulatedDurationDeltaMs === 'number' && Math.abs(delta.commonAccumulatedDurationDeltaMs) >= 10 && delta.commonMeasuredDurationCount > 0) {
                const faster = delta.commonAccumulatedDurationDeltaMs < 0;
                const partialTimingTitle = 'Accumulated scenario time across ' + delta.commonMeasuredDurationCount + '/' + delta.matchedCount + ' common measured cases (wall-clock omitted due to partial selection)';
                pills.push('<span class="meta-pill ' + (faster ? 'delta-good' : '') + '" title="' + esc(partialTimingTitle) + '">' + (faster ? '-' + fmtMs(Math.abs(delta.commonAccumulatedDurationDeltaMs)) : '+' + fmtMs(delta.commonAccumulatedDurationDeltaMs)) + ' acc. (' + delta.commonMeasuredDurationCount + '/' + delta.matchedCount + ' common)</span>');
            }
            if (pills.length > 0) {
                deltaHtml = '<div class="hero-deltas" aria-label="Comparison with previous run">' + pills.join('') + '</div>';
            }
        }

        const avail = run.availability || null;
        const canBatchRerun = Boolean(snapshot.isWorkspaceTrusted && failedTotal > 0 && !run.isActive && (!avail || avail.hasRerunnableFailures));
        const canRerunWholeRun = Boolean(snapshot.isWorkspaceTrusted && !run.isActive && run.scenarios.length > 0 && (!avail || avail.hasRerunnableScenarios));
        const batchRerunDisabledReason = !snapshot.isWorkspaceTrusted
            ? 'Disabled in untrusted workspace'
            : (run.isActive
                ? 'Unavailable while execution is running'
                : (avail && !avail.hasRerunnableFailures
                    ? (avail.allSourcesMissing ? 'Source locations unavailable for failed scenarios' : (!run.capabilities.outlineExampleGranularity ? 'Precise outline example rerun is not supported by this framework' : 'No rerunnable failed scenarios available'))
                    : 'Unavailable'));
        const topCum = (run.cumulativeStepCosts || []).find(s => s.measuredCount > 0) || null;

        // Live "Now Running" strip during active runs
        let liveRunningStripHtml = '';
        if (run.isActive) {
            const runningSc = run.scenarios.find(s => s.status === 'running' || s.status === 'starting');
            if (runningSc) {
                const runningStep = (runningSc.steps || []).find(st => st.status === 'running');
                const liveStartTs = (runningStep && typeof runningStep.startTime === 'number')
                    ? runningStep.startTime
                    : (typeof runningSc.startTime === 'number' ? runningSc.startTime : null);
                const liveStepLabel = runningStep
                    ? ' › ' + (runningStep.keyword ? runningStep.keyword + ' ' : '') + runningStep.text
                    : '';
                liveRunningStripHtml = '<button type="button" class="hero-live-strip" data-action="open-timeline-scenario" data-scenario-id="' + esc(runningSc.id) + '" title="Inspect live scenario in Timeline">' +
                    '<span class="live-dot" aria-hidden="true"></span>' +
                    '<span class="hero-live-text"><strong>' + esc(formatScenarioTitle(runningSc)) + '</strong>' +
                        (liveStepLabel ? '<span class="hero-live-step">' + esc(liveStepLabel) + '</span>' : '') +
                    '</span>' +
                    (liveStartTs !== null
                        ? '<span class="hero-live-timer" data-live-step-start="' + liveStartTs + '">' + esc(fmtMs(Math.max(0, Date.now() - liveStartTs))) + '</span>'
                        : '') +
                    '<span style="color:var(--ei-muted);display:inline-flex;">' + svgIcon('chevronRight', 12) + '</span>' +
                '</button>';
            }
        }

        const secondaryResultFilterHtml = c.skipped > 0
            ? '<button type="button" class="kpi-mini-filter' + (ui.mapFilter === 'skipped' ? ' active' : '') + '" aria-pressed="' + (ui.mapFilter === 'skipped' ? 'true' : 'false') + '" data-action="toggle-map-filter" data-filter="skipped" title="Filter Execution Map by skipped scenarios">' + c.skipped + ' skipped</button>'
            : (c.unknown > 0
                ? '<button type="button" class="kpi-mini-filter' + (ui.mapFilter === 'unknown' ? ' active' : '') + '" aria-pressed="' + (ui.mapFilter === 'unknown' ? 'true' : 'false') + '" data-action="toggle-map-filter" data-filter="unknown" title="Filter Execution Map by unknown outcome scenarios">' + c.unknown + ' unknown</button>'
                : (c.notExecuted > 0
                    ? '<button type="button" class="kpi-mini-filter' + (ui.mapFilter === 'not_executed' ? ' active' : '') + '" aria-pressed="' + (ui.mapFilter === 'not_executed' ? 'true' : 'false') + '" data-action="toggle-map-filter" data-filter="not_executed" title="Filter Execution Map by not executed scenarios">' + c.notExecuted + ' not executed</button>'
                    : (c.cancelled > 0
                        ? '<button type="button" class="kpi-mini-filter' + (ui.mapFilter === 'cancelled' ? ' active' : '') + '" aria-pressed="' + (ui.mapFilter === 'cancelled' ? 'true' : 'false') + '" data-action="toggle-map-filter" data-filter="cancelled" title="Filter Execution Map by cancelled scenarios">' + c.cancelled + ' cancelled</button>'
                        : (c.pending > 0
                            ? '<button type="button" class="kpi-mini-filter' + (ui.mapFilter === 'pending' ? ' active' : '') + '" aria-pressed="' + (ui.mapFilter === 'pending' ? 'true' : 'false') + '" data-action="toggle-map-filter" data-filter="pending" title="Filter Execution Map by pending scenarios">' + c.pending + ' pending</button>'
                            : ''))));

        const heroBentoHtml = '<section class="hero-bento" aria-label="Run overview">' +
            '<div class="hero-card tone-' + esc(run.status) + '">' +
                '<div class="ring-box" aria-label="Pass rate ' + (passRateNum !== null ? passRateNum + '%' : 'unavailable') + '">' +
                    '<svg class="ring-svg" width="96" height="96" viewBox="0 0 96 96">' +
                        '<circle class="ring-track" cx="48" cy="48" r="' + radius + '"/>' +
                        (passArc > 0 ? '<circle class="ring-seg" cx="48" cy="48" r="' + radius + '" stroke="var(--ei-passed)" stroke-dasharray="' + passArc.toFixed(1) + ' ' + circ.toFixed(1) + '" stroke-dashoffset="0"/>' : '') +
                        (failArc > 0 ? '<circle class="ring-seg" cx="48" cy="48" r="' + radius + '" stroke="var(--ei-failed)" stroke-dasharray="' + failArc.toFixed(1) + ' ' + circ.toFixed(1) + '" stroke-dashoffset="' + (-passArc).toFixed(1) + '"/>' : '') +
                        (runArc > 0 ? '<circle class="ring-seg" cx="48" cy="48" r="' + radius + '" stroke="var(--ei-running)" stroke-dasharray="' + runArc.toFixed(1) + ' ' + circ.toFixed(1) + '" stroke-dashoffset="' + (-(passArc + failArc)).toFixed(1) + '"/>' : '') +
                        (skipArc > 0 ? '<circle class="ring-seg" cx="48" cy="48" r="' + radius + '" stroke="var(--ei-skipped)" stroke-dasharray="' + skipArc.toFixed(1) + ' ' + circ.toFixed(1) + '" stroke-dashoffset="' + (-(passArc + failArc + runArc)).toFixed(1) + '"/>' : '') +
                    '</svg>' +
                    '<div class="ring-center">' +
                        '<div class="ring-pct">' + (passRateNum !== null ? passRateNum + '%' : '—') + '</div>' +
                        '<div class="ring-sub">' + (passRateNum !== null ? 'Pass Rate' : (c.total === 0 ? 'No Tests' : '0 Executed')) + '</div>' +
                    '</div>' +
                '</div>' +
                '<div style="min-width:0;">' +
                    '<div class="hero-title-row">' +
                        '<h2 class="hero-title">' + esc(run.name) + '</h2>' +
                        '<span style="font-size:11.5px;color:var(--ei-muted);">' + esc(new Date(run.startTime).toLocaleTimeString()) + '</span>' +
                    '</div>' +
                    '<div class="hero-meta">' +
                        '<span>' + esc(run.framework + (run.fingerprint && run.fingerprint.frameworkVersion ? ' ' + run.fingerprint.frameworkVersion : '')) + (run.mode === 'debug' ? ' · Debug' : '') + '</span>' +
                        (run.workspaceName ? '<span>· ' + esc(run.workspaceName) + '</span>' : '') +
                        '<span title="Completed ' + c.completed + ' of ' + c.total + ' · Executed ' + c.executed + ' · Discovered ' + c.discovered + ' · Selected ' + c.selected + '">· <strong>' + c.completed + '/' + c.total + '</strong> (' + c.progressPercent + '%) · ' + c.executed + ' executed' + (c.discovered !== c.selected ? ' · ' + c.discovered + ' discovered / ' + c.selected + ' selected' : '') + '</span>' +
                        (run.fingerprint
                            ? (function () {
                                const fp = run.fingerprint;
                                const gitBits = fp.isRemoteRoot
                                    ? ('remote (' + (fp.workspaceScheme || 'non-file') + ', git unknown)')
                                    : (fp.gitCommit ? (fp.gitCommit.slice(0, 7) + ' (' + fp.gitDirty + ')') : ('git unknown (' + fp.gitDirty + ')'));
                                const fpCopy = fp.id + ' · ' + fp.framework + ' ' + (fp.frameworkVersion || '(version unknown)') + ' · project ' + (fp.project || 'Unknown') + ' · ' + gitBits + ' · profile ' + fp.profile + ' · ' + fp.selection.kind + ' (' + fp.selection.selectedCount + ' selected)' + (fp.selection.safeFilters.length > 0 ? (' · filters: ' + fp.selection.safeFilters.join(' ')) : '') + (fp.selection.omittedUnsafeArgs ? ' · unsafe/arbitrary args omitted' : '');
                                const fpShort = fp.id + (fp.gitCommit ? (' · ' + fp.gitCommit.slice(0, 7) + (fp.gitDirty === 'dirty' ? ' (dirty)' : '')) : (fp.isRemoteRoot ? ' · remote' : ''));
                                return '<button type="button" class="meta-pill clickable' + (fp.gitDirty === 'dirty' ? ' delta-warn' : '') + '" style="padding:0 6px;font-size:10.5px;font-family:var(--ei-mono);" data-action="copy-text" data-label="Execution fingerprint" data-text="' + esc(fpCopy) + '" title="' + esc('Click to copy execution fingerprint — ' + fpCopy) + '">' + esc(fpShort) + '</button>';
                            })()
                            : '') +
                    '</div>' +
                    '<div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + Math.round(c.progressPercent) + '">' +
                        '<div class="progress-seg-passed" style="width:' + pct(c.passed) + '"></div>' +
                        '<div class="progress-seg-failed" style="width:' + pct(c.failed) + '"></div>' +
                        '<div class="progress-seg-errored" style="width:' + pct(c.errored) + '"></div>' +
                        '<div class="progress-seg-running" style="width:' + pct(c.running) + '"></div>' +
                        '<div class="progress-seg-skipped" style="width:' + pct(c.skipped + (c.notExecuted || 0) + (c.unknown || 0)) + '"></div>' +
                        '<div class="progress-seg-cancelled" style="width:' + pct(c.cancelled) + '"></div>' +
                    '</div>' +
                    liveRunningStripHtml +
                    '<div class="hero-footer">' +
                        (deltaHtml || '<span></span>') +
                        '<div class="hero-cta-row">' +
                            (failedTotal > 0
                                ? '<button class="btn compact primary" type="button" data-action="rerun-failed" data-run-id="' + esc(run.id) + '"' + (canBatchRerun ? '' : ' disabled title="' + esc(batchRerunDisabledReason) + '"') + '>' + svgIcon('refresh', 12) + '<span>Rerun Failed (' + failedTotal + ')</span></button>' +
                                  (canRerunWholeRun ? '<button class="btn compact" type="button" data-action="rerun-run" data-run-id="' + esc(run.id) + '" title="Re-run all targets in this execution">' + svgIcon('play', 11) + '<span>Rerun All</span></button>' : '') +
                                  '<button class="btn compact danger" type="button" data-action="select-tab" data-tab="failures">' + svgIcon('alert', 12) + '<span>Failures</span></button>'
                                : (canRerunWholeRun ? '<button class="btn compact primary" type="button" data-action="rerun-run" data-run-id="' + esc(run.id) + '" title="Re-run this execution">' + svgIcon('refresh', 12) + '<span>Rerun</span></button>' : '') +
                                  '<button class="btn compact" type="button" data-action="select-tab" data-tab="timeline">Explore Timeline</button>') +
                        '</div>' +
                    '</div>' +
                '</div>' +
            '</div>' +
            '<div class="insights-bento" aria-label="Key execution insights">' +
                '<div class="insight-tile" tabindex="0" data-hover-insight="results">' +
                    '<div class="kpi-label"><span class="kpi-label-left"><span style="color:var(--ei-passed);">' + svgIcon('check', 12) + '</span><span>Results</span></span><span style="display:inline-flex;align-items:center;gap:4px;">' + secondaryResultFilterHtml + '<span class="kpi-info-hint" aria-hidden="true">' + svgIcon('info', 11) + '</span></span></div>' +
                    '<div class="results-split">' +
                        '<button type="button" class="result-stat-btn' + (ui.mapFilter === 'passed' ? ' active' : '') + '" aria-pressed="' + (ui.mapFilter === 'passed' ? 'true' : 'false') + '" data-action="toggle-map-filter" data-filter="passed">' +
                            '<span class="result-stat-num" style="color:var(--ei-passed);">' + c.passed + '</span>' +
                            '<span class="result-stat-cap">passed</span>' +
                        '</button>' +
                        '<span class="results-divider" aria-hidden="true"></span>' +
                        '<button type="button" class="result-stat-btn' + (ui.mapFilter === 'failed' ? ' active' : '') + '" aria-pressed="' + (ui.mapFilter === 'failed' ? 'true' : 'false') + '" data-action="toggle-map-filter" data-filter="failed">' +
                            '<span class="result-stat-num" style="color:' + (failedTotal > 0 ? 'var(--ei-failed)' : 'var(--ei-muted)') + ';">' + failedTotal + '</span>' +
                            '<span class="result-stat-cap">failed</span>' +
                        '</button>' +
                    '</div>' +
                '</div>' +
                (function () {
                    const overheadMs = (
                        !perf.hasParallelOverlap &&
                        !perf.timingIncomplete &&
                        run.capabilities.stepDurations &&
                        perf.totalSteps > 0 &&
                        perf.measuredSteps === perf.totalSteps &&
                        typeof run.durationMs === 'number' &&
                        typeof perf.totalMeasuredStepDurationMs === 'number' &&
                        run.durationMs > perf.totalMeasuredStepDurationMs + 20
                    )
                        ? (run.durationMs - perf.totalMeasuredStepDurationMs)
                        : null;
                    const subParts = [
                        perf.wallClockDurationMs === undefined && !run.capabilities.stepDurations && !run.capabilities.stepTimestamps
                            ? 'Timing unsupported'
                            : timingProvenanceLabel(perf.wallClockTimingSource)
                    ];
                    if (perf.hasParallelOverlap && typeof perf.accumulatedScenarioDurationMs === 'number') {
                        subParts.push('Parallel · ' + fmtMs(perf.accumulatedScenarioDurationMs) + ' acc.');
                    } else if (typeof perf.totalMeasuredStepDurationMs === 'number') {
                        subParts.push(fmtMs(perf.totalMeasuredStepDurationMs) + ' acc. steps');
                    }
                    if (perf.throughputScenariosPerSec) { subParts.push(perf.throughputScenariosPerSec + ' sc/s'); }
                    if (overheadMs !== null && !run.isActive) { subParts.push(fmtMs(overheadMs) + ' overhead'); }
                    else if (!perf.throughputScenariosPerSec && !perf.hasParallelOverlap && perf.totalScenarios > 0) { subParts.push(perf.measuredScenarios + '/' + perf.totalScenarios + ' measured'); }
                    return '<div class="insight-tile" tabindex="0" data-hover-insight="wallclock">' +
                        '<div class="kpi-label"><span class="kpi-label-left"><span style="color:var(--ei-running);">' + svgIcon('clock', 12) + '</span><span>Wall-Clock</span></span><span class="kpi-info-hint" aria-hidden="true">' + svgIcon('info', 11) + '</span></div>' +
                        '<div class="kpi-value" data-live-wall-clock="1">' + esc(fmtMs(perf.wallClockDurationMs)) + '</div>' +
                        '<div class="kpi-sub">' + esc(subParts.join(' · ')) + '</div>' +
                    '</div>';
                })() +
                (function () {
                    const p50 = perf.medianScenarioDurationMs;
                    const p95 = perf.p95ScenarioDurationMs;
                    const p50Share = (typeof p50 === 'number' && typeof p95 === 'number' && p95 > 0)
                        ? Math.max(4, Math.min(100, Math.round((p50 / p95) * 100)))
                        : 0;
                    const latencySub = perf.measuredScenarios > 0
                        ? (timingProvenanceLabel(perf.scenarioTimingSource) + ' · avg ' + fmtMs(perf.averageScenarioDurationMs) + ' · max ' + fmtMs(perf.maxScenarioDurationMs))
                        : (c.total === 0
                            ? 'No test cases selected'
                            : (!run.capabilities.stepDurations && !run.capabilities.stepTimestamps ? 'Timing unsupported' : 'Timing unavailable'));
                    return '<div class="insight-tile" tabindex="0" data-hover-insight="latency">' +
                        '<div class="kpi-label"><span class="kpi-label-left"><span style="color:var(--ei-purple);">' + svgIcon('activity', 12) + '</span><span>Latency</span></span><span class="kpi-info-hint" aria-hidden="true">' + svgIcon('info', 11) + '</span></div>' +
                        '<div class="latency-pair">' +
                            '<span class="latency-item"><span class="latency-num">' + esc(fmtMs(p50)) + '</span><span class="latency-tag">P50</span></span>' +
                            '<span style="color:var(--ei-muted);opacity:0.4;">·</span>' +
                            '<span class="latency-item"><span class="latency-num">' + esc(fmtMs(p95)) + '</span><span class="latency-tag">P95</span></span>' +
                        '</div>' +
                        (p50Share > 0
                            ? '<div class="micro-bar-track"><div class="micro-bar-fill" style="width:' + p50Share + '%;background:var(--ei-purple);"></div></div>'
                            : '') +
                        '<div class="kpi-sub">' + esc(latencySub) + '</div>' +
                    '</div>';
                })() +
                (topCum
                    ? '<button type="button" class="insight-tile" data-hover-insight="bottleneck" data-action="open-timeline-scenario" data-scenario-id="' + esc(topCum.sampleScenarioId) + '" data-step-id="' + esc(topCum.sampleStepId) + '">' +
                        '<div class="kpi-label"><span class="kpi-label-left"><span style="color:var(--ei-amber);">' + svgIcon('zap', 12) + '</span><span>Top Bottleneck</span></span><span class="bottleneck-pill">' + topCum.sharePercent + '%' + svgIcon('chevronRight', 11) + '</span></div>' +
                        '<div class="kpi-value">' + esc(fmtMs(topCum.totalDurationMs)) + '</div>' +
                        '<div class="micro-bar-track"><div class="micro-bar-fill" style="width:' + Math.max(5, Math.min(100, Math.round(topCum.sharePercent))) + '%;background:var(--ei-amber);"></div></div>' +
                        '<div class="kpi-sub">' + topCum.measuredCount + '/' + topCum.callCount + ' measured · ' + esc(topCum.displayLabel || topCum.stepText) + '</div>' +
                      '</button>'
                    : (function () {
                        const failTileSub = failedTotal > 0
                            ? 'similar failure groups'
                            : (c.total === 0
                                ? 'no tests selected'
                                : (c.executed === 0 && run.status === 'errored'
                                    ? 'process error before tests'
                                    : (c.executed === 0 && run.status === 'cancelled'
                                        ? 'cancelled before tests'
                                        : (c.executed === 0
                                            ? '0 executed'
                                            : (avail && avail.isIncompleteRun ? 'incomplete run' : 'clean execution')))));
                        return '<div class="insight-tile" tabindex="0" data-hover-insight="errors">' +
                            '<div class="kpi-label"><span class="kpi-label-left"><span style="color:' + (failedTotal > 0 ? 'var(--ei-failed)' : (failTileSub === 'clean execution' ? 'var(--ei-passed)' : 'var(--ei-muted)')) + ';">' + svgIcon('alert', 12) + '</span><span>Similar Failures</span></span><span class="kpi-info-hint" aria-hidden="true">' + svgIcon('info', 11) + '</span></div>' +
                            '<div class="kpi-value">' + (run.failureClusters ? run.failureClusters.length : 0) + '</div>' +
                            '<div class="kpi-sub">' + esc(failTileSub) + '</div>' +
                        '</div>';
                    })()) +
            '</div>' +
        '</section>';

        // Execution Map
        const q = ui.mapSearch.trim().toLowerCase();
        const activeTag = ui.mapTagFilter;
        const filtered = run.scenarios.filter(sc => {
            if (ui.mapFilter !== 'all') {
                if (ui.mapFilter === 'failed') {
                    if (!isFail(sc.status)) { return false; }
                } else if (sc.status !== ui.mapFilter) {
                    return false;
                }
            }
            if (activeTag) {
                const scTags = sc.tags || [];
                if (!scTags.includes(activeTag)) { return false; }
            }
            if (q) {
                const tagsStr = (sc.tags && sc.tags.length) ? (' ' + sc.tags.join(' ')) : '';
                const hay = (sc.featureName + ' ' + sc.scenarioName + ' ' + (sc.exampleLabel || '') + tagsStr).toLowerCase();
                if (!hay.includes(q)) { return false; }
            }
            return true;
        });

        const hasActiveFilter = Boolean(ui.mapFilter !== 'all' || q || activeTag || ui.mapSort !== 'default');
        const statusRank = (st) => {
            if (isFail(st)) { return 0; }
            if (st === 'running' || st === 'starting') { return 1; }
            if (st === 'skipped' || st === 'cancelled') { return 2; }
            if (st === 'pending') { return 3; }
            return 4;
        };
        const sortedFiltered = ui.mapSort === 'default'
            ? filtered
            : filtered.slice().sort((a, b) => {
                if (ui.mapSort === 'slowest') {
                    return (b.durationMs || -1) - (a.durationMs || -1);
                }
                if (ui.mapSort === 'failures') {
                    const rDiff = statusRank(a.status) - statusRank(b.status);
                    return rDiff !== 0 ? rDiff : ((b.durationMs || -1) - (a.durationMs || -1));
                }
                if (ui.mapSort === 'name') {
                    return formatScenarioTitle(a).localeCompare(formatScenarioTitle(b));
                }
                return 0;
            });

        const resolvedMapView = ui.mapViewMode === 'auto'
            ? (sortedFiltered.length > 0 && sortedFiltered.length <= 18 ? 'list' : 'grid')
            : ui.mapViewMode;

        const distinctFeatures = new Set(run.scenarios.map(s => s.featureName || 'Feature')).size;
        let slowestScId = null;
        let slowestScDur = 0;
        for (const sc of run.scenarios) {
            if (typeof sc.durationMs === 'number' && sc.durationMs > slowestScDur) {
                slowestScDur = sc.durationMs;
                slowestScId = sc.id;
            }
        }
        const markSlowest = run.scenarios.length > 1 && slowestScDur > 0;

        const renderCell = (sc) => {
            const isSlowest = markSlowest && sc.id === slowestScId;
            const title = sc.featureName + ' › ' + formatScenarioTitle(sc) + ' · ' + statusLabel(sc.status) + (sc.durationMs !== undefined ? ' · ' + fmtMs(sc.durationMs) : '') + (isSlowest ? ' · Slowest' : '');
            const isSel = snapshot.selection.scenarioId === sc.id;
            return '<button type="button" class="map-cell ' + esc(sc.status) + (isSel ? ' selected' : '') + (isSlowest ? ' slowest' : '') + '" ' +
                'role="gridcell" data-action="inspect-scenario" data-hover-scenario="' + esc(sc.id) + '" data-scenario-id="' + esc(sc.id) + '" data-failed="' + (isFail(sc.status) ? '1' : '0') + '"' + (isSlowest ? ' data-slowest="1"' : '') + ' ' +
                'aria-label="' + esc(title) + '">' + statusSymbol(sc.status) + '</button>';
        };

        const renderListCard = (sc, hideFeatureSub) => {
            const isSlowest = markSlowest && sc.id === slowestScId;
            const isSel = snapshot.selection.scenarioId === sc.id;
            const showSub = !hideFeatureSub && distinctFeatures > 1;
            return '<button type="button" class="map-list-card ' + esc(sc.status) + (isSel ? ' selected' : '') + '" ' +
                'data-action="inspect-scenario" data-hover-scenario="' + esc(sc.id) + '" data-scenario-id="' + esc(sc.id) + '" data-failed="' + (isFail(sc.status) ? '1' : '0') + '"' + (isSlowest ? ' data-slowest="1"' : '') + '>' +
                '<span class="map-card-badge ' + esc(sc.status) + '" aria-hidden="true">' + statusSymbol(sc.status) + '</span>' +
                '<span class="map-card-body">' +
                    '<div class="map-card-name">' + esc(formatScenarioTitle(sc)) + '</div>' +
                    (showSub ? '<div class="map-card-sub">' + esc(sc.featureName) + '</div>' : '') +
                '</span>' +
                (sc.durationMs !== undefined
                    ? '<span class="map-card-dur' + (isSlowest ? ' slowest' : '') + '" title="' + (isSlowest ? 'Slowest scenario in this run' : 'Scenario duration') + '">' + esc(fmtMs(sc.durationMs)) + '</span>'
                    : '') +
            '</button>';
        };

        let mapBodyHtml = '';
        let mapPaginationHtml = '';
        if (sortedFiltered.length === 0) {
            const emptyMapMsg = run.scenarios.length === 0
                ? (c.selected > 0
                    ? ('No scenario events were reported by the runner (' + c.selected + ' test case' + (c.selected === 1 ? '' : 's') + ' selected).')
                    : 'No test cases were selected or discovered in this run.')
                : 'No test cases match the current filter.';
            mapBodyHtml = '<div style="color:var(--ei-muted);font-size:12px;padding:10px 0;">' + esc(emptyMapMsg) + '</div>';
        } else if (resolvedMapView === 'features') {
            const groups = new Map();
            for (const sc of sortedFiltered) {
                const key = sc.featureName || 'Feature';
                if (!groups.has(key)) { groups.set(key, []); }
                groups.get(key).push(sc);
            }
            const groupEntries = Array.from(groups.entries());
            if (ui.mapSort === 'slowest') {
                groupEntries.sort((a, b) => {
                    const durA = a[1].reduce((acc, s) => acc + (typeof s.durationMs === 'number' ? s.durationMs : 0), 0);
                    const durB = b[1].reduce((acc, s) => acc + (typeof s.durationMs === 'number' ? s.durationMs : 0), 0);
                    return durB - durA;
                });
            } else if (ui.mapSort === 'failures') {
                groupEntries.sort((a, b) => {
                    const failA = a[1].filter(s => isFail(s.status)).length;
                    const failB = b[1].filter(s => isFail(s.status)).length;
                    return failB - failA;
                });
            } else if (ui.mapSort === 'name') {
                groupEntries.sort((a, b) => a[0].localeCompare(b[0]));
            }
            const pageSize = ui.mapPageSize.features || 5;
            const totalPages = Math.max(1, Math.ceil(groupEntries.length / pageSize));
            const curPage = Math.max(1, Math.min(totalPages, ui.mapPage));
            ui.mapPage = curPage;
            const startIdx = (curPage - 1) * pageSize;
            const pageGroups = groupEntries.slice(startIdx, startIdx + pageSize);
            const totalInPage = pageGroups.reduce((acc, g) => acc + g[1].length, 0);
            const useCardsInGroups = totalInPage <= 40;

            for (const [featureName, list] of pageGroups) {
                const gPassed = list.filter(s => s.status === 'passed').length;
                const gFailed = list.filter(s => isFail(s.status)).length;
                const gDur = list.reduce((acc, s) => acc + (typeof s.durationMs === 'number' ? s.durationMs : 0), 0);
                const gMeta = gPassed + ' passed' + (gFailed > 0 ? ' · <span style="color:var(--ei-failed);font-weight:600;">' + gFailed + ' failed</span>' : '') + (gDur > 0 ? ' · ' + esc(fmtMs(gDur)) : '');
                mapBodyHtml += '<div class="map-group">' +
                    '<div class="map-group-title"><span>' + esc(featureName) + '</span><span style="color:var(--ei-muted);font-weight:400;font-size:11px;font-variant-numeric:tabular-nums;">' + gMeta + '</span></div>' +
                    (useCardsInGroups && list.length <= 20
                        ? '<div class="map-list-grid">' + list.map(sc => renderListCard(sc, true)).join('') + '</div>'
                        : '<div class="exec-map-grid" role="grid">' + list.map(renderCell).join('') + '</div>') +
                '</div>';
            }
            mapPaginationHtml = renderPaginationBar({
                page: curPage,
                totalPages,
                startIdx,
                endIdx: startIdx + pageGroups.length,
                totalItems: groupEntries.length,
                unitLabel: 'features',
                pageAction: 'map-page',
                sizeAction: 'map-page-size',
                viewKey: 'features',
                pageSize,
                sizeOptions: [5, 10, 20]
            });
        } else {
            const isList = resolvedMapView === 'list';
            const pageSize = isList ? (ui.mapPageSize.list || 20) : (ui.mapPageSize.grid || 200);
            const totalPages = Math.max(1, Math.ceil(sortedFiltered.length / pageSize));
            const curPage = Math.max(1, Math.min(totalPages, ui.mapPage));
            ui.mapPage = curPage;
            const startIdx = (curPage - 1) * pageSize;
            const pageScenarios = sortedFiltered.slice(startIdx, startIdx + pageSize);

            mapBodyHtml = isList
                ? '<div class="map-list-grid" aria-label="Execution scenario list">' + pageScenarios.map(sc => renderListCard(sc, false)).join('') + '</div>'
                : '<div class="exec-map-grid" role="grid" aria-label="Execution map">' + pageScenarios.map(renderCell).join('') + '</div>' +
                  (markSlowest && pageScenarios.some(s => s.id === slowestScId)
                      ? '<div class="map-grid-legend"><span class="map-legend-dot" aria-hidden="true"></span><span>Slowest scenario in run</span></div>'
                      : '');

            mapPaginationHtml = renderPaginationBar({
                page: curPage,
                totalPages,
                startIdx,
                endIdx: startIdx + pageScenarios.length,
                totalItems: sortedFiltered.length,
                unitLabel: 'cases',
                pageAction: 'map-page',
                sizeAction: 'map-page-size',
                viewKey: isList ? 'list' : 'grid',
                pageSize,
                sizeOptions: isList ? [20, 40, 80, 160] : [100, 200, 500]
            });
        }

        // Execution Map chip counts strictly reflect the discovered leaf scenarios scope
        // so All always equals the exact sum of every status chip; unreported selected cases
        // are surfaced explicitly in the header badge when c.unreportedSelected > 0.
        const mapCounts = {
            passed: 0,
            failed: 0,
            running: 0,
            pending: 0,
            skipped: 0,
            not_executed: 0,
            unknown: 0,
            cancelled: 0
        };
        for (const sc of run.scenarios) {
            if (sc.status === 'passed') { mapCounts.passed++; }
            else if (isFail(sc.status)) { mapCounts.failed++; }
            else if (sc.status === 'running') { mapCounts.running++; }
            else if (sc.status === 'pending') { mapCounts.pending++; }
            else if (sc.status === 'skipped') { mapCounts.skipped++; }
            else if (sc.status === 'not_executed') { mapCounts.not_executed++; }
            else if (sc.status === 'cancelled') { mapCounts.cancelled++; }
            else { mapCounts.unknown++; }
        }
        const rawFilterDefs = [
            { id: 'all', label: 'All', count: run.scenarios.length, dot: '' },
            { id: 'passed', label: 'Passed', count: mapCounts.passed, dot: 'passed' },
            { id: 'failed', label: 'Failed', count: mapCounts.failed, dot: 'failed' },
            { id: 'running', label: 'Running', count: mapCounts.running, dot: 'running' },
            { id: 'pending', label: 'Pending', count: mapCounts.pending, dot: 'pending' },
            { id: 'skipped', label: 'Skipped', count: mapCounts.skipped, dot: 'skipped' },
            { id: 'not_executed', label: 'Not Executed', count: mapCounts.not_executed, dot: 'skipped' },
            { id: 'unknown', label: 'Unknown', count: mapCounts.unknown, dot: 'cancelled' },
            { id: 'cancelled', label: 'Cancelled', count: mapCounts.cancelled, dot: 'cancelled' }
        ];
        const filterChips = rawFilterDefs.filter(ch =>
            ch.id === 'all' ||
            ch.count > 0 ||
            ui.mapFilter === ch.id ||
            (run.isActive && ch.id === 'running')
        );

        const tags = run.tagBreakdown || [];
        const maxInlineTags = ui.tagsExpanded ? tags.length : 10;
        const hiddenTagCount = Math.max(0, tags.length - maxInlineTags);
        const inlineTagsHtml = tags.length > 0
            ? '<div class="map-tags-row" role="group" aria-label="Filter by tag">' +
                '<span style="font-size:11px;color:var(--ei-muted);margin-right:3px;">Tags</span>' +
                tags.slice(0, maxInlineTags).map(t => {
                    const isTagActive = activeTag === t.tag;
                    const tFailed = typeof t.failedTotal === 'number' ? t.failedTotal : (t.failed + (t.errored || 0));
                    const dotCls = tFailed > 0 ? 'has-fail' : (t.passed > 0 ? '' : 'neutral');
                    const metric = tFailed > 0 ? (t.passed + '/' + t.total) : String(t.total);
                    const tagTitleBits = [t.passed + ' passed', tFailed + ' failed', t.skipped + ' skipped'];
                    if (t.notExecuted > 0) { tagTitleBits.push(t.notExecuted + ' not executed'); }
                    if (t.unknown > 0) { tagTitleBits.push(t.unknown + ' unknown'); }
                    if (t.cancelled > 0) { tagTitleBits.push(t.cancelled + ' cancelled'); }
                    return '<button type="button" class="tag-pill tag-chip-btn' + (tFailed > 0 ? ' has-fail' : '') + (isTagActive ? ' active' : '') + '" aria-pressed="' + (isTagActive ? 'true' : 'false') + '" data-action="toggle-map-tag" data-tag="' + esc(t.tag) + '" title="' + esc(t.tag + ': ' + tagTitleBits.join(', ') + ' (click to filter)') + '">' +
                        '<span class="tag-dot ' + dotCls + '" aria-hidden="true"></span>' +
                        '<span>' + esc(t.tag) + '</span>' +
                        '<span class="tag-metric">' + esc(metric) + '</span>' +
                    '</button>';
                }).join('') +
                (hiddenTagCount > 0
                    ? '<button type="button" class="tag-pill tag-chip-btn" data-action="toggle-tags-expand">+' + hiddenTagCount + ' more</button>'
                    : (tags.length > 10 ? '<button type="button" class="tag-pill tag-chip-btn" data-action="toggle-tags-expand">Show less</button>' : '')) +
              '</div>'
            : '';

        const mapCountBadge = (ui.mapFilter !== 'all' || q || activeTag)
            ? sortedFiltered.length + ' of ' + run.scenarios.length + ' shown'
            : (c.unreportedSelected > 0
                ? (run.scenarios.length + ' discovered · ' + c.unreportedSelected + ' unreported of ' + c.selected + ' selected')
                : (c.total + ' case' + (c.total === 1 ? '' : 's')));
        const mapCollapsed = Boolean(ui.collapsedSections.map);

        const mapSection = '<section class="section-card' + (mapCollapsed ? ' collapsed' : '') + '" aria-label="Execution map">' +
            '<div class="section-header">' +
                '<div class="map-header-left">' +
                    '<button type="button" class="section-collapse-btn" data-action="toggle-section" data-section="map" aria-expanded="' + (!mapCollapsed ? 'true' : 'false') + '">' +
                        '<span class="section-collapse-chev" aria-hidden="true">' + svgIcon('chevronDown', 12) + '</span>' +
                        '<h3 class="section-title">Execution Map</h3>' +
                    '</button>' +
                    '<span class="map-count-pill">' + esc(mapCountBadge) + '</span>' +
                    (hasActiveFilter ? '<button class="map-reset-btn" type="button" data-action="reset-map-filters">Reset</button>' : '') +
                '</div>' +
                (!mapCollapsed
                    ? '<div class="section-header-right">' +
                        '<select class="page-size-select" data-action="map-sort" aria-label="Sort execution map">' +
                            '<option value="default"' + (ui.mapSort === 'default' ? ' selected' : '') + '>Sort: Order</option>' +
                            '<option value="slowest"' + (ui.mapSort === 'slowest' ? ' selected' : '') + '>Sort: Slowest</option>' +
                            '<option value="failures"' + (ui.mapSort === 'failures' ? ' selected' : '') + '>Sort: Failures first</option>' +
                            '<option value="name"' + (ui.mapSort === 'name' ? ' selected' : '') + '>Sort: Name</option>' +
                        '</select>' +
                        '<div class="mini-seg" role="group" aria-label="Execution map view">' +
                            '<button type="button" class="mini-seg-btn' + (resolvedMapView === 'list' ? ' active' : '') + '" data-action="set-map-view" data-view="list">List</button>' +
                            '<button type="button" class="mini-seg-btn' + (resolvedMapView === 'grid' ? ' active' : '') + '" data-action="set-map-view" data-view="grid">Grid</button>' +
                            '<button type="button" class="mini-seg-btn' + (resolvedMapView === 'features' ? ' active' : '') + '" data-action="set-map-view" data-view="features">Features</button>' +
                        '</div>' +
                      '</div>'
                    : '') +
            '</div>' +
            (!mapCollapsed
                ? '<div class="toolbar-row">' +
                    '<span class="search-wrap">' +
                        '<span class="search-ico">' + svgIcon('search', 12) + '</span>' +
                        '<input class="search-input" type="search" placeholder="Filter feature, scenario, example, or @tag..." value="' + esc(ui.mapSearch) + '" data-action="map-search" aria-label="Search execution map"/>' +
                        (ui.mapSearch
                            ? '<button type="button" class="search-clear-btn" data-action="clear-map-search" aria-label="Clear search" title="Clear search">×</button>'
                            : '<span class="search-kbd">/</span>') +
                    '</span>' +
                    '<div class="chip-group" role="group" aria-label="Filter by status">' +
                        filterChips.map(ch =>
                            '<button type="button" class="chip' + (ui.mapFilter === ch.id ? ' active' : '') + '" data-action="map-filter" data-filter="' + ch.id + '">' +
                                (ch.dot ? '<span class="chip-dot ' + ch.dot + '" aria-hidden="true"></span>' : '') +
                                '<span>' + esc(ch.label) + '</span>' +
                                '<span style="opacity:0.75;">' + ch.count + '</span>' +
                            '</button>'
                        ).join('') +
                    '</div>' +
                  '</div>' +
                  mapBodyHtml +
                  mapPaginationHtml +
                  inlineTagsHtml
                : '') +
        '</section>';

        // Feature Breakdown List (real per-feature aggregation)
        const rawFeatures = run.featureBreakdown || [];
        const features = ui.featureSort === 'default'
            ? rawFeatures
            : rawFeatures.slice().sort((a, b) => {
                if (ui.featureSort === 'failures') {
                    const diff = (b.failed + b.errored) - (a.failed + a.errored);
                    return diff !== 0 ? diff : ((b.totalDurationMs || 0) - (a.totalDurationMs || 0));
                }
                if (ui.featureSort === 'slowest') {
                    return (b.totalDurationMs || 0) - (a.totalDurationMs || 0);
                }
                if (ui.featureSort === 'passRate') {
                    const rA = typeof a.passRatePercent === 'number' ? a.passRatePercent : 101;
                    const rB = typeof b.passRatePercent === 'number' ? b.passRatePercent : 101;
                    return rA - rB;
                }
                if (ui.featureSort === 'name') {
                    return (a.featureName || '').localeCompare(b.featureName || '');
                }
                return 0;
            });
        let featureSection = '';
        if (features.length > 0) {
            const canFilterFeatures = features.length > 1;
            const activeFeatureFilter = features.some(f => ui.mapSearch === f.featureName);
            const featCollapsed = Boolean(ui.collapsedSections.features);
            const featPageSize = 8;
            const featTotalPages = Math.max(1, Math.ceil(features.length / featPageSize));
            const featPage = Math.max(1, Math.min(featTotalPages, ui.featurePage));
            ui.featurePage = featPage;
            const featStart = (featPage - 1) * featPageSize;
            const visibleFeatures = features.slice(featStart, featStart + featPageSize);

            featureSection = '<section class="section-card' + (featCollapsed ? ' collapsed' : '') + '" aria-label="Feature health breakdown">' +
                '<div class="section-header">' +
                    '<div class="map-header-left">' +
                        '<button type="button" class="section-collapse-btn" data-action="toggle-section" data-section="features" aria-expanded="' + (!featCollapsed ? 'true' : 'false') + '">' +
                            '<span class="section-collapse-chev" aria-hidden="true">' + svgIcon('chevronDown', 12) + '</span>' +
                            '<h3 class="section-title">Feature Breakdown</h3>' +
                        '</button>' +
                        '<span class="map-count-pill">' + features.length + '</span>' +
                        (perf.measuredScenarios > 0 ? '<span class="meta-pill" style="padding:1px 7px;font-size:10.5px;" title="Feature durations are accumulated scenario times (' + esc(timingProvenanceLabel(perf.scenarioTimingSource)) + ')">Acc. · ' + esc(timingProvenanceLabel(perf.scenarioTimingSource)) + '</span>' : '') +
                        '<span class="section-info-btn" tabindex="0" data-hover-insight="features" aria-label="About Feature Breakdown">' + svgIcon('info', 12) + '</span>' +
                        (activeFeatureFilter ? '<button type="button" class="map-reset-btn" data-action="clear-map-search">Reset</button>' : '') +
                    '</div>' +
                    (!featCollapsed && features.length > 1
                        ? '<div class="section-header-right">' +
                            '<select class="page-size-select" data-action="feature-sort" aria-label="Sort features">' +
                                '<option value="default"' + (ui.featureSort === 'default' ? ' selected' : '') + '>Sort: Default</option>' +
                                '<option value="failures"' + (ui.featureSort === 'failures' ? ' selected' : '') + '>Sort: Failures first</option>' +
                                '<option value="slowest"' + (ui.featureSort === 'slowest' ? ' selected' : '') + '>Sort: Slowest</option>' +
                                '<option value="passRate"' + (ui.featureSort === 'passRate' ? ' selected' : '') + '>Sort: Pass rate</option>' +
                                '<option value="name"' + (ui.featureSort === 'name' ? ' selected' : '') + '>Sort: Name</option>' +
                            '</select>' +
                          '</div>'
                        : '') +
                '</div>' +
                (!featCollapsed
                    ? '<div class="feature-list">' +
                        visibleFeatures.map(f => {
                            const fFail = typeof f.failedTotal === 'number' ? f.failedTotal : (f.failed + f.errored);
                            const fNonExec = f.skipped + (f.notExecuted || 0) + (f.unknown || 0) + (f.cancelled || 0);
                            const fTot = Math.max(1, f.total);
                            const isActiveFeat = canFilterFeatures && ui.mapSearch === f.featureName;
                            const dotCls = fFail > 0 ? 'has-fail' : (f.passed > 0 ? '' : 'neutral');
                            let shortFile = '';
                            if (f.featureUri) {
                                try {
                                    const seg = f.featureUri.split('/').pop() || '';
                                    shortFile = decodeURIComponent(seg);
                                } catch {
                                    shortFile = '';
                                }
                            }
                            const subText = f.total + ' scenario' + (f.total === 1 ? '' : 's') + (shortFile ? ' · ' + shortFile : '');
                            const mainAction = canFilterFeatures
                                ? 'data-action="filter-by-feature" data-feature-name="' + esc(f.featureName) + '"'
                                : (f.firstFailedScenarioId
                                    ? 'data-action="open-failure-scenario" data-scenario-id="' + esc(f.firstFailedScenarioId) + '"'
                                    : 'data-action="open-timeline-scenario" data-scenario-id="' + esc(f.firstScenarioId) + '"');
                            const mainTitle = canFilterFeatures
                                ? (isActiveFeat ? 'Clear feature filter' : 'Filter Execution Map by this feature')
                                : (f.firstFailedScenarioId ? 'Inspect failing scenario' : 'Inspect feature timeline');
                            return '<div class="feature-item' + (isActiveFeat ? ' active' : '') + '">' +
                                '<button type="button" class="feature-item-main" ' + mainAction + ' title="' + esc(mainTitle) + '">' +
                                    '<span class="feature-dot ' + dotCls + '" aria-hidden="true"></span>' +
                                    '<span class="feature-name-wrap">' +
                                        '<div class="feature-name">' + esc(f.featureName) + '</div>' +
                                        '<div class="feature-sub">' + esc(subText) + '</div>' +
                                    '</span>' +
                                '</button>' +
                                '<div class="feature-metrics">' +
                                    '<span class="feature-counts">' +
                                        (f.passed > 0 ? '<span class="feature-stat-pill passed">' + f.passed + ' ✓</span>' : '') +
                                        (fFail > 0 ? '<span class="feature-stat-pill failed">' + fFail + ' ✗</span>' : '') +
                                        (f.skipped > 0 ? '<span class="feature-stat-pill skipped">' + f.skipped + ' –</span>' : '') +
                                        (f.notExecuted > 0 ? '<span class="feature-stat-pill skipped" title="Not executed">' + f.notExecuted + ' ○</span>' : '') +
                                        (f.unknown > 0 ? '<span class="feature-stat-pill skipped" title="Unknown outcome">' + f.unknown + ' ?</span>' : '') +
                                        (f.cancelled > 0 ? '<span class="feature-stat-pill skipped" title="Cancelled">' + f.cancelled + ' ⊘</span>' : '') +
                                    '</span>' +
                                    '<span class="feature-rate-wrap">' +
                                        '<span class="feature-bar">' +
                                            '<span class="progress-seg-passed" style="width:' + ((f.passed / fTot) * 100).toFixed(1) + '%"></span>' +
                                            '<span class="progress-seg-failed" style="width:' + ((fFail / fTot) * 100).toFixed(1) + '%"></span>' +
                                            '<span class="progress-seg-skipped" style="width:' + ((fNonExec / fTot) * 100).toFixed(1) + '%"></span>' +
                                        '</span>' +
                                        '<span style="font-variant-numeric:tabular-nums;color:var(--ei-muted);font-size:11.5px;min-width:36px;text-align:right;">' + (f.passRatePercent !== undefined ? f.passRatePercent + '%' : '—') + '</span>' +
                                    '</span>' +
                                    '<span class="bar-val" style="min-width:44px;">' + esc(fmtMs(f.totalDurationMs)) + '</span>' +
                                    (f.featureUri && run.capabilities.sourceNavigation
                                        ? '<button type="button" class="btn compact feature-open-btn" data-action="open-source" data-uri="' + esc(f.featureUri) + '" data-line="1" title="Open ' + esc(shortFile || f.featureName) + '" aria-label="Open feature file">' + svgIcon('file', 12) + '</button>'
                                        : '') +
                                '</div>' +
                            '</div>';
                        }).join('') +
                    '</div>' +
                    renderPaginationBar({
                        page: featPage,
                        totalPages: featTotalPages,
                        startIdx: featStart,
                        endIdx: featStart + visibleFeatures.length,
                        totalItems: features.length,
                        unitLabel: 'features',
                        pageAction: 'feature-page',
                        pageSize: featPageSize
                    })
                    : '') +
            '</section>';
        }

        // Failed scenarios summary
        const regressionSet = new Set((delta && delta.regressionScenarioIds) || []);
        const failedScenarios = run.scenarios.filter(s => isFail(s.status));
        let failSummarySection = '';
        if (failedScenarios.length > 0) {
            const clusters = run.failureClusters || [];
            const clusterCount = clusters.length;
            const failedCollapsed = Boolean(ui.collapsedSections.failed);
            const canGroupByCause = clusterCount > 0 && failedScenarios.length > clusterCount;
            const activeFailView = ui.failedSummaryView === 'auto'
                ? (canGroupByCause ? 'grouped' : 'scenarios')
                : (ui.failedSummaryView === 'grouped' && clusterCount === 0 ? 'scenarios' : ui.failedSummaryView);

            const isClusterInfra = (cl, scList) => {
                if (cl.exceptionType && /ParserError|SyntaxError|ImportError/i.test(cl.exceptionType)) { return true; }
                return scList.length > 0 && scList.every(s => s.status === 'errored');
            };

            let failBodyHtml = '';
            if (!failedCollapsed) {
                if (activeFailView === 'grouped') {
                    const scById = new Map(failedScenarios.map(s => [s.id, s]));
                    const grpPageSize = 6;
                    const grpTotalPages = Math.max(1, Math.ceil(clusters.length / grpPageSize));
                    const grpPage = Math.max(1, Math.min(grpTotalPages, ui.failedSummaryPage));
                    ui.failedSummaryPage = grpPage;
                    const grpStart = (grpPage - 1) * grpPageSize;
                    const visibleClusters = clusters.slice(grpStart, grpStart + grpPageSize);

                    failBodyHtml = visibleClusters.map(cl => {
                        const memberScenarios = (cl.scenarioIds || []).map(id => scById.get(id)).filter(Boolean);
                        const firstSc = memberScenarios[0];
                        const isInfra = isClusterInfra(cl, memberScenarios);
                        const distinctFeats = Array.from(new Set(memberScenarios.map(s => s.featureName).filter(Boolean)));
                        const previewNames = memberScenarios.slice(0, 2).map(s => formatScenarioTitle(s));
                        const moreCount = Math.max(0, memberScenarios.length - previewNames.length);
                        const affectedSummary = previewNames.join(' · ') + (moreCount > 0 ? ' +' + moreCount + ' more' : '');
                        const firstFailedStep = firstSc && firstSc.steps ? firstSc.steps.find(st => isFail(st.status)) : null;
                        const firstErr = (firstFailedStep && firstFailedStep.error) || (firstSc && firstSc.error);
                        const errLoc = firstErr && firstErr.location ? firstErr.location : null;
                        const srcUri = (errLoc && errLoc.uri) || (firstSc && firstSc.featureUri) || (firstFailedStep && firstFailedStep.location && firstFailedStep.location.uri);
                        const srcLine = (errLoc && errLoc.line) || (firstFailedStep && firstFailedStep.location && firstFailedStep.location.line) || (firstSc && firstSc.line) || 1;
                        const srcLabel = errLoc && errLoc.displayPath ? (errLoc.displayPath + ':' + srcLine) : 'Source';
                        const firstScId = firstSc ? firstSc.id : '';

                        return '<div class="failure-summary-card" role="group" aria-label="Similar failure group: ' + esc(cl.signature) + '">' +
                            '<button type="button" class="failure-card-main" data-action="open-failure-cluster" data-cluster-id="' + esc(cl.id) + '" data-scenario-id="' + esc(firstScId) + '" title="' + esc('Similar failures (' + (cl.fingerprint || cl.id) + ') — heuristic grouping, not a proven root cause') + '">' +
                                '<span class="cause-count-badge' + (isInfra ? ' is-error' : '') + '" aria-hidden="true">' + cl.count + '×</span>' +
                                '<span class="failure-card-body">' +
                                    '<div class="failure-err-snippet' + (isInfra ? ' is-error' : '') + '" style="margin-top:0;" title="' + esc(cl.sampleMessage || cl.signature) + '">' + formatErrorSnippetHtml(cl.sampleMessage || cl.signature, isInfra) + '</div>' +
                                    '<div class="failure-card-meta" style="margin-top:5px;">' +
                                        (cl.sourceFrame ? '<span>' + esc(cl.sourceFrame) + '</span>' : '') +
                                        (distinctFeats.length > 0 ? '<span>' + (cl.sourceFrame ? '· ' : '') + esc(distinctFeats.slice(0, 2).join(', ') + (distinctFeats.length > 2 ? ' +' + (distinctFeats.length - 2) : '')) + '</span>' : '') +
                                        (affectedSummary ? '<span style="opacity:0.85;">· ' + esc(affectedSummary) + '</span>' : '') +
                                    '</div>' +
                                '</span>' +
                            '</button>' +
                            '<div class="failure-card-actions">' +
                                (srcUri && run.capabilities.sourceNavigation
                                    ? '<button type="button" class="btn compact" data-action="open-source" data-uri="' + esc(srcUri) + '" data-line="' + esc(srcLine) + '" title="Open source at ' + esc(srcLabel) + '">' + svgIcon('file', 12) + '<span>' + esc(srcLabel) + '</span></button>'
                                    : '') +
                                '<button type="button" class="btn compact" data-action="open-failure-cluster" data-cluster-id="' + esc(cl.id) + '" data-scenario-id="' + esc(firstScId) + '" title="Inspect all ' + cl.count + ' similar failures in Failures"><span>Inspect</span>' + svgIcon('chevronRight', 12) + '</button>' +
                            '</div>' +
                        '</div>';
                    }).join('') +
                    renderPaginationBar({
                        page: grpPage,
                        totalPages: grpTotalPages,
                        startIdx: grpStart,
                        endIdx: grpStart + visibleClusters.length,
                        totalItems: clusters.length,
                        unitLabel: 'similar failure groups',
                        pageAction: 'failed-summary-page',
                        pageSize: grpPageSize
                    });
                } else {
                    const scById = new Map(failedScenarios.map(s => [s.id, s]));
                    const rootCauseRowHtml = (clusterCount > 0 && (clusterCount > 1 || failedScenarios.length > 1))
                        ? '<div class="root-cause-row" role="group" aria-label="Filter by similar failure group">' +
                            clusters.slice(0, 5).map(cl => {
                                const firstScId = (cl.scenarioIds && cl.scenarioIds[0]) || '';
                                const members = (cl.scenarioIds || []).map(id => scById.get(id)).filter(Boolean);
                                const isInfra = isClusterInfra(cl, members);
                                return '<button type="button" class="root-cause-chip" data-action="open-failure-cluster" data-cluster-id="' + esc(cl.id) + '" data-scenario-id="' + esc(firstScId) + '" title="' + esc('Open Failures filtered by similar failure group (' + (cl.fingerprint || cl.id) + '): ' + cl.signature) + '">' +
                                    '<span class="root-cause-count' + (isInfra ? ' is-error' : '') + '">' + cl.count + '×</span>' +
                                    '<span class="root-cause-sig">' + esc(cl.signature) + '</span>' +
                                '</button>';
                            }).join('') +
                          '</div>'
                        : '';
                    const failPageSize = 5;
                    const failTotalPages = Math.max(1, Math.ceil(failedScenarios.length / failPageSize));
                    const failPage = Math.max(1, Math.min(failTotalPages, ui.failedSummaryPage));
                    ui.failedSummaryPage = failPage;
                    const failStart = (failPage - 1) * failPageSize;
                    const visibleFailures = failedScenarios.slice(failStart, failStart + failPageSize);

                    failBodyHtml = rootCauseRowHtml +
                        visibleFailures.map(sc => {
                            const failedStep = sc.steps.find(st => isFail(st.status));
                            const errLine = extractErrorHeadline(sc);
                            const isInfra = sc.status === 'errored';
                            const isReg = regressionSet.has(sc.id);
                            const passedCount = sc.steps.filter(st => st.status === 'passed').length;
                            const failedCount = sc.steps.filter(st => isFail(st.status)).length;
                            const skippedCount = sc.steps.filter(st => st.status === 'skipped').length;
                            const stepPillsHtml = sc.steps.length > 0
                                ? '<span class="feature-counts">' +
                                    (passedCount > 0 ? '<span class="feature-stat-pill passed">' + passedCount + ' ✓</span>' : '') +
                                    (failedCount > 0 ? '<span class="feature-stat-pill failed">' + failedCount + ' ✗</span>' : '') +
                                    (skippedCount > 0 ? '<span class="feature-stat-pill skipped">' + skippedCount + ' skipped</span>' : '') +
                                  '</span>'
                                : '';

                            const isDeletedSc = Boolean(sc.sourceFreshness && sc.sourceFreshness.state === 'deleted');
                            const canRerunSc = Boolean(snapshot.isWorkspaceTrusted && !run.isActive && !isDeletedSc && sc.featureUri && (!sc.isOutlineExample || run.capabilities.outlineExampleGranularity));
                            const canDebugSc = Boolean(canRerunSc && run.capabilities.debugging);
                            const errLoc = (failedStep && failedStep.error && failedStep.error.location) || (sc.error && sc.error.location);
                            const srcUri = (errLoc && errLoc.uri) || sc.featureUri || (failedStep && failedStep.location && failedStep.location.uri);
                            const srcLine = (errLoc && errLoc.line) || (failedStep && failedStep.location && failedStep.location.line) || sc.line || 1;

                            return '<div class="failure-summary-card" role="group" aria-label="Failed scenario: ' + esc(formatScenarioTitle(sc)) + '">' +
                                '<button type="button" class="failure-card-main" data-action="open-failure-scenario" data-scenario-id="' + esc(sc.id) + '">' +
                                    '<span class="failure-card-badge' + (isInfra ? ' is-error' : '') + '" aria-hidden="true">' + statusSymbol(sc.status) + '</span>' +
                                    '<span class="failure-card-body">' +
                                        '<div class="failure-card-title-row">' +
                                            '<span>' + esc(formatScenarioTitle(sc)) + '</span>' +
                                            (isReg ? '<span class="meta-pill delta-bad" style="padding:0 6px;font-size:10px;">Regression</span>' : '') +
                                            stepPillsHtml +
                                        '</div>' +
                                        '<div class="failure-card-meta">' +
                                            '<span>' + esc(sc.featureName) + '</span>' +
                                            (failedStep
                                                ? '<span class="failure-card-step">' + (failedStep.keyword ? '<span class="kw">' + esc(failedStep.keyword) + '</span>' : '') + esc(failedStep.text) + '</span>'
                                                : '') +
                                        '</div>' +
                                        '<div class="failure-err-snippet' + (isInfra ? ' is-error' : '') + '" title="' + esc(errLine) + '">' + formatErrorSnippetHtml(errLine, isInfra) + '</div>' +
                                    '</span>' +
                                '</button>' +
                                '<div class="failure-card-actions">' +
                                    (sc.durationMs !== undefined ? '<span class="bar-val" style="margin-right:4px;">' + esc(fmtMs(sc.durationMs)) + '</span>' : '') +
                                    (srcUri && run.capabilities.sourceNavigation
                                        ? '<button type="button" class="btn compact" data-action="open-source" data-uri="' + esc(srcUri) + '" data-line="' + esc(srcLine) + '" title="Open failing line in source">' + svgIcon('file', 12) + '<span>Source</span></button>'
                                        : '') +
                                    (canRerunSc
                                        ? '<button type="button" class="btn compact" data-action="rerun-scenario" data-run-id="' + esc(run.id) + '" data-scenario-id="' + esc(sc.id) + '" title="Rerun this scenario">' + svgIcon('play', 11) + '<span>Rerun</span></button>'
                                        : '') +
                                    (canDebugSc
                                        ? '<button type="button" class="btn compact" data-action="debug-scenario" data-run-id="' + esc(run.id) + '" data-scenario-id="' + esc(sc.id) + '" title="Debug this scenario">' + svgIcon('bug', 12) + '<span>Debug</span></button>'
                                        : '') +
                                    '<button type="button" class="btn compact" data-action="open-failure-scenario" data-scenario-id="' + esc(sc.id) + '" title="Inspect failure details" aria-label="Inspect failure details">' + svgIcon('chevronRight', 13) + '</button>' +
                                '</div>' +
                            '</div>';
                        }).join('') +
                        renderPaginationBar({
                            page: failPage,
                            totalPages: failTotalPages,
                            startIdx: failStart,
                            endIdx: failStart + visibleFailures.length,
                            totalItems: failedScenarios.length,
                            unitLabel: 'failures',
                            pageAction: 'failed-summary-page',
                            pageSize: failPageSize
                        });
                }
            }

            const failViewSwitchHtml = (!failedCollapsed && clusterCount > 0 && failedScenarios.length > 1)
                ? '<div class="mini-seg" role="group" aria-label="Failed scenarios view">' +
                    '<button type="button" class="mini-seg-btn' + (activeFailView === 'grouped' ? ' active' : '') + '" data-action="set-failed-summary-view" data-view="grouped" title="Group similar failures by deterministic fingerprint">Similar (' + clusterCount + ')</button>' +
                    '<button type="button" class="mini-seg-btn' + (activeFailView === 'scenarios' ? ' active' : '') + '" data-action="set-failed-summary-view" data-view="scenarios">Scenarios (' + failedScenarios.length + ')</button>' +
                  '</div>'
                : '';

            failSummarySection = '<section class="section-card' + (failedCollapsed ? ' collapsed' : '') + '" aria-label="Failed scenarios summary">' +
                '<div class="section-header">' +
                    '<div class="map-header-left">' +
                        '<button type="button" class="section-collapse-btn" data-action="toggle-section" data-section="failed" aria-expanded="' + (!failedCollapsed ? 'true' : 'false') + '">' +
                            '<span class="section-collapse-chev" aria-hidden="true">' + svgIcon('chevronDown', 12) + '</span>' +
                            '<h3 class="section-title">Failed Scenarios</h3>' +
                        '</button>' +
                        '<span class="map-count-pill">' + failedScenarios.length + '</span>' +
                        (clusterCount > 0 && failedScenarios.length > 1
                            ? '<span class="map-count-pill" title="Heuristic grouping of similar failures by fingerprint (not proven root causes)">' + (clusterCount === 1 ? '1 similar group' : clusterCount + ' similar groups') + '</span>'
                            : '') +
                    '</div>' +
                    '<div class="section-header-right">' +
                        failViewSwitchHtml +
                        '<button type="button" class="map-reset-btn" data-action="select-tab" data-tab="failures" style="display:inline-flex;align-items:center;gap:2px;"><span>Open Failures</span>' + svgIcon('chevronRight', 12) + '</button>' +
                    '</div>' +
                '</div>' +
                failBodyHtml +
            '</section>';
        }

        // Performance summary with 3-way segmented switcher
        const cumSteps = run.cumulativeStepCosts || [];
        const canShowStepsPerf = Boolean(run.capabilities.stepDurations || perf.slowestSteps.length > 0);
        let perfSection = '';
        if (!perf.hasTimingData) {
            const noTimingMsg = c.total === 0
                ? 'No test cases were selected in this execution.'
                : (!run.capabilities.stepDurations && !run.capabilities.stepTimestamps
                    ? 'Timing metrics are not provided by this framework.'
                    : 'Timing information is unavailable for this execution.');
            perfSection = '<section class="section-card"><h3 class="section-title">Performance Summary</h3><p style="color:var(--ei-muted);font-size:12px;margin:8px 0 0;">' + esc(noTimingMsg) + '</p></section>';
        } else {
            let activePerf = (ui.perfView === 'cumulative' && cumSteps.length === 0) ? 'scenarios' : ui.perfView;
            if (activePerf === 'steps' && !canShowStepsPerf) {
                activePerf = 'scenarios';
            }
            let perfBodyHtml = '';
            if (activePerf === 'cumulative') {
                const maxCum = Math.max(1, ...cumSteps.map(s => (s.measuredCount > 0 ? s.totalDurationMs : 0)));
                perfBodyHtml = '<div class="bar-list">' + cumSteps.map((st, idx) => {
                    const hasMeasured = st.measuredCount > 0;
                    const isSubMs = hasMeasured && st.totalDurationMs === 0;
                    const widthPct = (!hasMeasured || isSubMs) ? 0 : Math.max(5, Math.round((st.totalDurationMs / maxCum) * 100));
                    const isHot = hasMeasured && !isSubMs && st.sharePercent >= 25;
                    const isTopHot = idx === 0 && isHot;
                    const fillCls = st.failedCount > 0 ? ' failed' : (isHot ? ' slow' : '');
                    const countText = st.callCount + '× (' + st.measuredCount + ' measured' + (st.missingDurationCount > 0 ? ', ' + st.missingDurationCount + ' missing' : '') + ')';
                    const subParts = [countText];
                    if (hasMeasured) {
                        if (typeof st.medianDurationMs === 'number') { subParts.push('med ' + fmtPerfMs(st.medianDurationMs)); }
                        if (typeof st.p95DurationMs === 'number') { subParts.push('p95 ' + fmtPerfMs(st.p95DurationMs)); }
                        if (typeof st.maxDurationMs === 'number') { subParts.push('max ' + fmtPerfMs(st.maxDurationMs)); }
                    } else {
                        subParts.push('duration missing');
                    }
                    if (st.distinctVariantCount > 1) { subParts.push(st.distinctVariantCount + ' variants'); }
                    if (st.hasParallelOverlap) { subParts.push('parallel acc.'); }
                    if (st.failedCount > 0) { subParts.push(st.failedCount + ' failed'); }
                    const implLoc = st.implementationLocation;
                    const implLabel = implLoc ? ((implLoc.displayPath || '') + (implLoc.line ? ':' + implLoc.line : '')) : '';
                    const resBadge = st.resolutionState === 'ambiguous'
                        ? ' <span class="meta-pill delta-warn" style="padding:0 5px;font-size:9.5px;margin-left:4px;" title="Ambiguous step definition — kept separate from resolved implementations">Ambiguous</span>'
                        : (st.resolutionState === 'unresolved'
                            ? ' <span class="meta-pill" style="padding:0 5px;font-size:9.5px;margin-left:4px;" title="Step implementation unresolved — grouped separately by rendered step text">Unresolved</span>'
                            : '');
                    const labelText = st.displayLabel || st.stepText;
                    const shareHtml = isHot
                        ? '<span class="bar-share-pill">' + st.sharePercent + '%</span>'
                        : (hasMeasured && !isSubMs && st.sharePercent >= 1 ? '<span class="bar-share-muted">' + st.sharePercent + '%</span>' : '');
                    const srcBtnHtml = run.capabilities.sourceNavigation
                        ? (implLoc
                            ? '<button type="button" class="btn compact bar-src-btn" data-action="open-source" data-uri="' + esc(implLoc.uri) + '" data-line="' + esc(implLoc.line || 1) + '" title="Open step implementation: ' + esc(implLabel) + '" aria-label="Open step implementation">' + svgIcon('code', 12) + '</button>'
                            : '<button type="button" class="btn compact bar-src-btn" data-action="open-step-impl" data-run-id="' + esc(run.id) + '" data-scenario-id="' + esc(st.sampleScenarioId) + '" data-step-id="' + esc(st.sampleStepId) + '" title="Open step implementation code" aria-label="Open step implementation">' + svgIcon('code', 12) + '</button>')
                        : '';
                    const rowTitle = labelText + (st.implementationId ? ' [' + st.implementationId + ']' : '');
                    return '<div class="bar-item' + (isTopHot ? ' is-top-hot' : '') + '">' +
                        '<button type="button" class="bar-row" data-action="open-timeline-scenario" data-scenario-id="' + esc(st.sampleScenarioId) + '" data-step-id="' + esc(st.sampleStepId) + '" title="' + esc(rowTitle) + '">' +
                            '<span class="bar-rank">' + (idx + 1) + '</span>' +
                            '<div class="bar-label">' + renderStepTextWithKw(labelText) + resBadge + '<span class="bar-sub">' + esc(subParts.join(' · ')) + (implLabel ? ' · <span class="bar-sub-src">' + esc(implLabel) + '</span>' : '') + '</span></div>' +
                            '<div class="bar-track">' + (widthPct > 0 ? '<div class="bar-fill' + fillCls + '" style="width:' + widthPct + '%"></div>' : '') + '</div>' +
                            '<span class="bar-share-col">' + shareHtml + '</span>' +
                            '<span class="bar-val-main' + (isSubMs || !hasMeasured ? ' subms' : '') + '">' + esc(hasMeasured ? fmtPerfMs(st.totalDurationMs) : '—') + '</span>' +
                            '<span class="bar-chevron">' + svgIcon('chevronRight', 12) + '</span>' +
                        '</button>' +
                        srcBtnHtml +
                    '</div>';
                }).join('') + '</div>';
            } else if (activePerf === 'steps') {
                const maxStDur = Math.max(1, ...(perf.slowestSteps.map(s => s.durationMs)));
                const totalStSum = Math.max(1, perf.totalMeasuredStepDurationMs || maxStDur);
                perfBodyHtml = perf.slowestSteps.length === 0
                    ? '<div style="font-size:12px;color:var(--ei-muted);">No step timings recorded yet.</div>'
                    : '<div class="bar-list">' + perf.slowestSteps.map((st, idx) => {
                        const isSubMs = st.durationMs === 0;
                        const widthPct = isSubMs ? 0 : Math.max(5, Math.round((st.durationMs / maxStDur) * 100));
                        const pctShare = Math.round((st.durationMs / totalStSum) * 1000) / 10;
                        const isHot = !isSubMs && (idx === 0 || pctShare >= 25);
                        const isTopHot = idx === 0 && isHot;
                        const fillCls = isFail(st.status) ? ' failed' : (isHot ? ' slow' : '');
                        const implLoc = st.implementationLocation;
                        const implLabel = implLoc ? ((implLoc.displayPath || '') + (implLoc.line ? ':' + implLoc.line : '')) : '';
                        const shareHtml = isHot
                            ? '<span class="bar-share-pill">' + pctShare + '%</span>'
                            : (!isSubMs && pctShare >= 1 ? '<span class="bar-share-muted">' + pctShare + '%</span>' : '');
                        const srcBtnHtml = run.capabilities.sourceNavigation
                            ? (implLoc
                                ? '<button type="button" class="btn compact bar-src-btn" data-action="open-source" data-uri="' + esc(implLoc.uri) + '" data-line="' + esc(implLoc.line || 1) + '" title="Open step implementation: ' + esc(implLabel) + '" aria-label="Open step implementation">' + svgIcon('code', 12) + '</button>'
                                : '<button type="button" class="btn compact bar-src-btn" data-action="open-step-impl" data-run-id="' + esc(run.id) + '" data-scenario-id="' + esc(st.scenarioId) + '" data-step-id="' + esc(st.stepId) + '" title="Open step implementation code" aria-label="Open step implementation">' + svgIcon('code', 12) + '</button>')
                            : '';
                        return '<div class="bar-item' + (isTopHot ? ' is-top-hot' : '') + '">' +
                            '<button type="button" class="bar-row" data-action="open-timeline-scenario" data-scenario-id="' + esc(st.scenarioId) + '" data-step-id="' + esc(st.stepId) + '" title="' + esc(st.stepText) + '">' +
                                '<span class="bar-rank">' + (idx + 1) + '</span>' +
                                '<div class="bar-label">' + renderStepTextWithKw(st.stepText) + '<span class="bar-sub">' + esc(st.scenarioName) + (implLabel ? ' · <span class="bar-sub-src">' + esc(implLabel) + '</span>' : (' · ' + esc(st.featureName))) + '</span></div>' +
                                '<div class="bar-track">' + (widthPct > 0 ? '<div class="bar-fill' + fillCls + '" style="width:' + widthPct + '%"></div>' : '') + '</div>' +
                                '<span class="bar-share-col">' + shareHtml + '</span>' +
                                '<span class="bar-val-main' + (isSubMs ? ' subms' : '') + '">' + esc(fmtPerfMs(st.durationMs)) + '</span>' +
                                '<span class="bar-chevron">' + svgIcon('chevronRight', 12) + '</span>' +
                            '</button>' +
                            srcBtnHtml +
                        '</div>';
                    }).join('') + '</div>';
            } else {
                const maxScDur = Math.max(1, ...(perf.slowestScenarios.map(s => s.durationMs)));
                const totalScSum = Math.max(1, perf.slowestScenarios.reduce((a, b) => a + b.durationMs, 0));
                perfBodyHtml = perf.slowestScenarios.length === 0
                    ? '<div style="font-size:12px;color:var(--ei-muted);">No scenario timings recorded yet.</div>'
                    : '<div class="bar-list">' + perf.slowestScenarios.map((s, idx) => {
                        const isSubMs = s.durationMs === 0;
                        const widthPct = isSubMs ? 0 : Math.max(5, Math.round((s.durationMs / maxScDur) * 100));
                        const pctShare = Math.round((s.durationMs / totalScSum) * 1000) / 10;
                        const isHot = !isSubMs && (idx === 0 && s.durationMs >= 250);
                        const isTopHot = idx === 0 && isHot;
                        const fillCls = isFail(s.status) ? ' failed' : (isHot ? ' slow' : '');
                        const shareHtml = isHot
                            ? '<span class="bar-share-pill">' + pctShare + '%</span>'
                            : (!isSubMs && pctShare >= 1 ? '<span class="bar-share-muted">' + pctShare + '%</span>' : '');
                        let scFileLabel = '';
                        if (s.featureUri) {
                            try {
                                const seg = decodeURIComponent(s.featureUri.split('/').pop() || '');
                                scFileLabel = seg + (s.line ? ':' + s.line : '');
                            } catch {
                                scFileLabel = '';
                            }
                        }
                        const srcBtnHtml = (s.featureUri && run.capabilities.sourceNavigation)
                            ? '<button type="button" class="btn compact bar-src-btn" data-action="open-source" data-uri="' + esc(s.featureUri) + '" data-line="' + esc(s.line || 1) + '" title="Open scenario source: ' + esc(scFileLabel || s.featureName) + '" aria-label="Open scenario source">' + svgIcon('file', 12) + '</button>'
                            : '';
                        return '<div class="bar-item' + (isTopHot ? ' is-top-hot' : '') + '">' +
                            '<button type="button" class="bar-row" data-action="open-timeline-scenario" data-scenario-id="' + esc(s.scenarioId) + '">' +
                                '<span class="bar-rank">' + (idx + 1) + '</span>' +
                                '<div class="bar-label">' + esc(s.exampleLabel ? s.scenarioName + ' [' + s.exampleLabel + ']' : s.scenarioName) + '<span class="bar-sub">' + esc(s.featureName) + (scFileLabel ? ' · <span class="bar-sub-src">' + esc(scFileLabel) + '</span>' : '') + '</span></div>' +
                                '<div class="bar-track">' + (widthPct > 0 ? '<div class="bar-fill' + fillCls + '" style="width:' + widthPct + '%"></div>' : '') + '</div>' +
                                '<span class="bar-share-col">' + shareHtml + '</span>' +
                                '<span class="bar-val-main' + (isSubMs ? ' subms' : '') + '">' + esc(fmtPerfMs(s.durationMs)) + '</span>' +
                                '<span class="bar-chevron">' + svgIcon('chevronRight', 12) + '</span>' +
                            '</button>' +
                            srcBtnHtml +
                        '</div>';
                    }).join('') + '</div>';
            }

            const perfCollapsed = Boolean(ui.collapsedSections.perf);
            const activePerfSource = activePerf === 'scenarios' ? perf.scenarioTimingSource : perf.stepTimingSource;
            const perfProvenanceText = timingProvenanceLabel(activePerfSource) + (activePerf === 'cumulative' || (activePerf === 'scenarios' && perf.hasParallelOverlap) ? ' · Accumulated' : '');
            perfSection = '<section class="section-card' + (perfCollapsed ? ' collapsed' : '') + '" aria-label="Performance summary">' +
                '<div class="section-header">' +
                    '<div class="map-header-left">' +
                        '<button type="button" class="section-collapse-btn" data-action="toggle-section" data-section="perf" aria-expanded="' + (!perfCollapsed ? 'true' : 'false') + '">' +
                            '<span class="section-collapse-chev" aria-hidden="true">' + svgIcon('chevronDown', 12) + '</span>' +
                            '<h3 class="section-title">Performance & Bottlenecks</h3>' +
                        '</button>' +
                        '<span class="meta-pill" style="padding:1px 7px;font-size:10.5px;" title="Timing provenance for this chart">' + esc(perfProvenanceText) + '</span>' +
                        '<span class="section-info-btn" tabindex="0" data-hover-insight="perf" aria-label="About Performance & Bottlenecks">' + svgIcon('info', 12) + '</span>' +
                    '</div>' +
                    (!perfCollapsed
                        ? '<div class="mini-seg" role="group" aria-label="Performance view">' +
                            (cumSteps.length > 0 ? '<button type="button" class="mini-seg-btn' + (activePerf === 'cumulative' ? ' active' : '') + '" data-action="perf-view" data-view="cumulative">Total Cost</button>' : '') +
                            '<button type="button" class="mini-seg-btn' + (activePerf === 'scenarios' ? ' active' : '') + '" data-action="perf-view" data-view="scenarios">Scenarios</button>' +
                            (canShowStepsPerf ? '<button type="button" class="mini-seg-btn' + (activePerf === 'steps' ? ' active' : '') + '" data-action="perf-view" data-view="steps">Steps</button>' : '') +
                          '</div>'
                        : '') +
                '</div>' +
                (!perfCollapsed
                    ? perfBodyHtml +
                      '<div class="perf-footer">' +
                          '<span>Measured ' + perf.measuredScenarios + '/' + perf.totalScenarios + ' scenarios' + (canShowStepsPerf ? (' · ' + perf.measuredSteps + '/' + perf.totalSteps + ' steps') : ' · step durations unsupported') + (perf.timingIncomplete ? ' · incomplete' : '') + '</span>' +
                          '<span>Click a row to inspect in Timeline</span>' +
                      '</div>'
                    : '') +
            '</section>';
        }

        const bottomGrid = (featureSection && perfSection)
            ? '<div class="overview-bento-row">' + featureSection + perfSection + '</div>'
            : (featureSection + perfSection);

        return bannerHtml + heroBentoHtml + mapSection + failSummarySection + bottomGrid;
    }

    function renderTimeline(run) {
        if (!run.scenarios.length) {
            return '<div class="section-card"><p style="color:var(--ei-muted);margin:0;">No scenarios recorded in this execution yet.</p></div>';
        }
        const filtered = getFilteredTimelineScenarios(run);
        const hasTimelineFilter = Boolean(ui.timelineSearch.trim() || ui.timelineStatusFilter !== 'all');
        const explicitInFiltered = snapshot.selection.scenarioId
            ? filtered.find(s => s.id === snapshot.selection.scenarioId)
            : null;
        const explicitInRun = snapshot.selection.scenarioId
            ? run.scenarios.find(s => s.id === snapshot.selection.scenarioId)
            : null;
        // Preserve stable scenarioId when filters temporarily hide the selected scenario
        // instead of silently overwriting snapshot.selection.scenarioId with another row.
        const selectedHiddenByFilter = Boolean(explicitInRun && !explicitInFiltered && hasTimelineFilter);
        const selected = explicitInFiltered || (filtered.length > 0 ? pickBestDefaultTimelineScenario(filtered) : null);
        const selIdx = selected ? filtered.findIndex(s => s.id === selected.id) : -1;

        let slowestScenario = null;
        let slowestDur = 0;
        for (const sc of run.scenarios) {
            if (sc.steps && sc.steps.length > 0 && typeof sc.durationMs === 'number' && sc.durationMs > slowestDur) {
                slowestDur = sc.durationMs;
                slowestScenario = sc;
            }
        }
        const showSlowestJump = Boolean(slowestScenario && (!selected || selected.id !== slowestScenario.id));

        const selectorBar = '<div class="timeline-controls">' +
            '<span class="search-wrap">' +
                '<span class="search-ico">' + svgIcon('search', 12) + '</span>' +
                '<input class="search-input" type="search" placeholder="Filter scenarios, features, or @tag..." value="' + esc(ui.timelineSearch) + '" data-action="timeline-search" aria-label="Search scenarios"/>' +
                (ui.timelineSearch
                    ? '<button type="button" class="search-clear-btn" data-action="clear-timeline-search" aria-label="Clear search" title="Clear search">×</button>'
                    : '<span class="search-kbd">/</span>') +
            '</span>' +
            '<select class="run-select" style="min-width:96px;max-width:128px;" data-action="timeline-status-filter" aria-label="Filter scenario status">' +
                ['all', 'passed', 'failed', 'running', 'skipped', 'not_executed', 'unknown', 'cancelled', 'pending'].map(st =>
                    '<option value="' + st + '"' + (ui.timelineStatusFilter === st ? ' selected' : '') + '>' + statusLabel(st) + '</option>'
                ).join('') +
            '</select>' +
            '<select class="page-size-select" data-action="timeline-sort" aria-label="Sort timeline scenarios">' +
                '<option value="order"' + (ui.timelineSort === 'order' ? ' selected' : '') + '>Sort: Order</option>' +
                '<option value="slowest"' + (ui.timelineSort === 'slowest' ? ' selected' : '') + '>Sort: Slowest</option>' +
                '<option value="failures"' + (ui.timelineSort === 'failures' ? ' selected' : '') + '>Sort: Failures</option>' +
                '<option value="name"' + (ui.timelineSort === 'name' ? ' selected' : '') + '>Sort: Name</option>' +
            '</select>' +
            '<select class="scenario-select" data-action="select-timeline-scenario" aria-label="Select scenario">' +
                (filtered.length === 0
                    ? '<option value="">No matching scenarios</option>'
                    : filtered.map(sc =>
                        '<option value="' + esc(sc.id) + '"' + (selected && sc.id === selected.id ? ' selected' : '') + '>' +
                            statusSymbol(sc.status) + ' ' + esc(sc.featureName) + ' › ' + esc(formatScenarioTitle(sc)) + ' (' + esc(fmtPerfMs(sc.durationMs)) + ')' +
                        '</option>'
                    ).join('')) +
            '</select>' +
            (showSlowestJump
                ? '<button class="btn compact" type="button" data-action="timeline-jump-slowest" data-scenario-id="' + esc(slowestScenario.id) + '" title="' + esc('Jump to slowest scenario: ' + formatScenarioTitle(slowestScenario) + ' (' + fmtMs(slowestDur) + ')') + '">' + svgIcon('zap', 12) + '<span>Slowest</span></button>'
                : '') +
            (filtered.length > 0 && selIdx >= 0 ? '<span class="timeline-pos-count">' + (selIdx + 1) + ' / ' + filtered.length + '</span>' : '') +
            '<button class="btn compact" type="button" data-action="timeline-prev"' + (selIdx <= 0 ? ' disabled' : '') + ' title="Previous scenario">' + svgIcon('chevronLeft', 12) + '<span>Prev</span></button>' +
            '<button class="btn compact" type="button" data-action="timeline-next"' + (selIdx < 0 || selIdx >= filtered.length - 1 ? ' disabled' : '') + ' title="Next scenario"><span>Next</span>' + svgIcon('chevronRight', 12) + '</button>' +
        '</div>';

        if (!selected) {
            return selectorBar + '<div class="section-card" style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">' +
                '<p style="color:var(--ei-muted);margin:0;">' + (hasTimelineFilter ? 'No scenarios match the current Timeline filter.' : 'Select a scenario to inspect its step timeline.') + '</p>' +
                (hasTimelineFilter ? '<button class="btn compact" type="button" data-action="reset-timeline-filters">Clear Filter</button>' : '') +
            '</div>';
        }
        const hiddenSelectionBanner = selectedHiddenByFilter
            ? '<div class="banner warning" role="status" style="margin-bottom:10px;"><div>Selected scenario <strong>' + esc(formatScenarioTitle(explicitInRun)) + '</strong> is hidden by the current filter. Showing filtered match below without resetting your selection.</div><button class="btn compact" type="button" data-action="reset-timeline-filters">Clear Filter</button></div>'
            : '';

        const steps = selected.steps || [];
        const passedSteps = steps.filter(s => s.status === 'passed').length;
        const failedSteps = steps.filter(s => isFail(s.status)).length;
        const skippedSteps = steps.filter(s => s.status === 'skipped').length;
        const notExecutedSteps = steps.filter(s => s.status === 'not_executed').length;
        const unknownSteps = steps.filter(s => s.status === 'unknown').length;
        const cancelledSteps = steps.filter(s => s.status === 'cancelled').length;
        const executedSteps = passedSteps + failedSteps;
        const isDeletedSelected = Boolean(selected.sourceFreshness && selected.sourceFreshness.state === 'deleted');
        const canRunSc = Boolean(snapshot.isWorkspaceTrusted && !run.isActive && !isDeletedSelected && selected.featureUri && (!selected.isOutlineExample || run.capabilities.outlineExampleGranularity));
        const canDebugSc = Boolean(canRunSc && run.capabilities.debugging);

        let scFileShort = '';
        if (selected.featureUri) {
            try {
                scFileShort = decodeURIComponent(selected.featureUri.split('/').pop() || '');
            } catch {
                scFileShort = '';
            }
        }

        const stepCountSummary = steps.length > 0
            ? (executedSteps + ' executed, ' + passedSteps + ' passed, ' + failedSteps + ' failed, ' + skippedSteps + ' skipped' + (notExecutedSteps > 0 ? ', ' + notExecutedSteps + ' not executed' : '') + (unknownSteps > 0 ? ', ' + unknownSteps + ' unknown' : '') + (cancelledSteps > 0 ? ', ' + cancelledSteps + ' cancelled' : ''))
            : (selected.status === 'skipped'
                ? 'Skipped before running steps'
                : (selected.status === 'not_executed'
                    ? 'Not executed in this run'
                    : (selected.status === 'unknown'
                        ? 'Outcome unknown — run ended before reporting result'
                        : (selected.status === 'cancelled'
                            ? 'Cancelled before execution'
                            : (selected.status === 'pending' ? (run.isActive ? 'Queued in active execution' : 'Not executed in this run') : 'No steps recorded')))));

        const summaryHtml = '<section class="section-card">' +
            '<div class="section-header" style="margin-bottom:6px;">' +
                '<div>' +
                    '<div style="font-size:15px;font-weight:600;letter-spacing:-0.015em;">' + statusSymbol(selected.status) + ' ' + esc(formatScenarioTitle(selected)) + '</div>' +
                    '<div style="font-size:12px;color:var(--ei-muted);margin-top:2px;">' + esc(selected.featureName) + (selected.exampleLabel ? ' · Example: ' + esc(selected.exampleLabel) : '') + ' · ' + esc(stepCountSummary) + '</div>' +
                    (selected.tags && selected.tags.length > 0
                        ? '<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:6px;">' + selected.tags.map(t => '<span class="tag-pill">' + esc(t) + '</span>').join('') + '</div>'
                        : '') +
                '</div>' +
                '<div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">' +
                    '<span class="meta-pill status-' + esc(selected.status) + '">' + esc(statusLabel(selected.status)) + '</span>' +
                    (typeof selected.durationMs === 'number' ? '<span class="meta-pill">' + esc(fmtMs(selected.durationMs)) + '</span>' : '') +
                    (canRunSc
                        ? '<button class="btn compact primary" type="button" data-action="rerun-scenario" data-run-id="' + esc(run.id) + '" data-scenario-id="' + esc(selected.id) + '" title="Run this scenario via native TestController">' + svgIcon('play', 11) + '<span>Run</span></button>'
                        : '') +
                    (canDebugSc
                        ? '<button class="btn compact" type="button" data-action="debug-scenario" data-run-id="' + esc(run.id) + '" data-scenario-id="' + esc(selected.id) + '" title="Debug this scenario">' + svgIcon('bug', 12) + '<span>Debug</span></button>'
                        : '') +
                    (selected.sourceFreshness && selected.sourceFreshness.state === 'deleted'
                        ? '<span class="meta-pill delta-warn" title="' + esc(selected.sourceFreshness.reason || 'Source file was deleted after this execution') + '">Deleted source</span>'
                        : (selected.sourceFreshness && selected.sourceFreshness.state === 'modified'
                            ? '<span class="meta-pill delta-warn" title="' + esc(selected.sourceFreshness.reason || 'Source file was edited after this execution') + '">Stale source</span>'
                            : '')) +
                    (selected.featureUri && run.capabilities.sourceNavigation
                        ? '<button class="btn compact" type="button" data-action="open-source" data-uri="' + esc(selected.featureUri) + '" data-line="' + esc(selected.line || 1) + '"' + (selected.sourceFreshness && selected.sourceFreshness.state === 'deleted' ? ' disabled title="Source feature file was deleted after this execution"' : (selected.sourceFreshness && selected.sourceFreshness.state === 'modified' ? ' title="Source file was edited after this run; recorded line may be stale"' : '')) + '>' + svgIcon('file', 12) + '<span>' + (selected.sourceFreshness && selected.sourceFreshness.state === 'modified' ? 'Open Feature (Stale)' : 'Open Feature') + '</span></button>'
                        : '') +
                    (isFail(selected.status)
                        ? '<button class="btn compact danger" type="button" data-action="open-failure-scenario" data-scenario-id="' + esc(selected.id) + '">Inspect Failure</button>'
                        : '') +
                '</div>' +
            '</div>' +
        '</section>' +
        renderOutlineResultsCard(run, selected);

        if (steps.length === 0) {
            let emptyHeading = run.capabilities.stepStatus ? 'No Step Events Recorded' : 'Step Details Unsupported';
            let emptyDesc = run.capabilities.stepStatus
                ? 'This scenario completed without emitting individual step events.'
                : 'Step-level execution details are not provided by this framework.';

            if (selected.status === 'skipped') {
                emptyHeading = 'Scenario Skipped';
                emptyDesc = selected.skipReason
                    ? 'Reported skip reason from test runner:'
                    : 'No steps were executed. Scenarios are typically skipped by a tag filter, a lifecycle hook calling skip, or an excluded feature.';
            } else if (selected.status === 'not_executed') {
                emptyHeading = 'Scenario Not Executed';
                emptyDesc = 'This scenario was selected for execution, but the run ended before reaching it (for example, filtered out or an earlier feature exited early).';
            } else if (selected.status === 'unknown') {
                emptyHeading = 'Outcome Unknown';
                emptyDesc = 'This scenario started executing, but the test runner terminated without reporting a final result.';
            } else if (selected.status === 'pending') {
                emptyHeading = run.isActive ? 'Waiting to Execute' : 'Scenario Not Executed';
                emptyDesc = run.isActive
                    ? 'This scenario is queued in the active run and has not started yet.'
                    : 'This scenario was queued for execution, but the run ended before reaching it (for example, an earlier feature failed to parse or exited early).';
            } else if (selected.status === 'cancelled') {
                emptyHeading = 'Scenario Cancelled';
                emptyDesc = 'The test run was cancelled before this scenario executed.';
            } else if (run.capabilities.stepStatus && selected.status === 'errored' && selected.error) {
                emptyHeading = 'Failed Before Running Steps';
                emptyDesc = 'The runner reported an error before any steps in this scenario executed:';
            }

            const srcDisplay = scFileShort ? (scFileShort + (selected.line ? ':' + selected.line : '')) : '';
            const emptySourceHtml = !run.capabilities.sourceNavigation
                ? '<span style="color:var(--ei-muted);">' + esc(srcDisplay ? (srcDisplay + ' (navigation unsupported by framework)') : 'Unsupported by framework') + '</span>'
                : (selected.featureUri
                    ? (isDeletedSelected
                        ? '<span style="color:var(--ei-muted);">' + esc((srcDisplay || selected.featureUri) + ' (deleted on disk)') + '</span>'
                        : '<button type="button" class="link-btn" data-action="open-source" data-uri="' + esc(selected.featureUri) + '" data-line="' + esc(selected.line || 1) + '">' + esc(srcDisplay || selected.featureUri) + '</button>')
                    : '<span style="color:var(--ei-muted);">Unavailable (not reported)</span>');
            const emptyCard = '<section class="section-card timeline-empty-card" aria-label="Scenario execution status">' +
                '<div class="timeline-empty-banner">' +
                    '<span class="timeline-empty-icon ' + esc(selected.status) + '" aria-hidden="true">' + statusSymbol(selected.status) + '</span>' +
                    '<div style="flex:1;min-width:0;">' +
                        '<div style="font-weight:600;font-size:13.5px;">' + esc(emptyHeading) + '</div>' +
                        '<div style="font-size:12px;color:var(--ei-muted);margin-top:3px;line-height:1.5;">' + esc(emptyDesc) + '</div>' +
                        (selected.skipReason ? '<div class="skip-reason-box">' + esc(selected.skipReason) + '</div>' : '') +
                        (selected.error && selected.error.message ? '<div class="skip-reason-box" style="color:var(--ei-failed);">' + esc(extractErrorHeadline(selected)) + '</div>' : '') +
                    '</div>' +
                '</div>' +
                '<div class="detail-kv" style="margin-bottom:0;">' +
                    '<div class="detail-k">Feature</div><div>' + esc(selected.featureName) + '</div>' +
                    '<div class="detail-k">Source</div><div>' + emptySourceHtml + '</div>' +
                    (selected.tags && selected.tags.length > 0
                        ? '<div class="detail-k">Tags</div><div style="display:flex;flex-wrap:wrap;gap:4px;">' + selected.tags.map(t => '<span class="tag-pill">' + esc(t) + '</span>').join('') + '</div>'
                        : '') +
                    '<div class="detail-k">Status</div><div><span class="meta-pill status-' + esc(selected.status) + '">' + statusSymbol(selected.status) + ' ' + esc(statusLabel(selected.status)) + '</span></div>' +
                '</div>' +
            '</section>';

            return selectorBar + summaryHtml + emptyCard;
        }

        const measuredSteps = steps.filter(s => typeof s.durationMs === 'number' && Number.isFinite(s.durationMs));
        const monotonicTimedSteps = steps.filter(s => typeof s.startTime === 'number' && typeof s.endTime === 'number' && s.endTime >= s.startTime);
        const hasClockSkewInSteps = steps.some(s => typeof s.startTime === 'number' && typeof s.endTime === 'number' && s.endTime < s.startTime);
        const hasTimestamps = Boolean(
            run.capabilities.stepTimestamps &&
            !hasClockSkewInSteps &&
            monotonicTimedSteps.length > 0
        );

        let timelineStart = 0;
        let totalSpanMs = 0;
        if (hasTimestamps) {
            const starts = monotonicTimedSteps.map(s => s.startTime);
            const ends = monotonicTimedSteps.map(s => (s.timingSource === 'framework' && typeof s.durationMs === 'number') ? (s.startTime + s.durationMs) : s.endTime);
            timelineStart = Math.min(...starts);
            totalSpanMs = Math.max(1, Math.max(...ends) - timelineStart);
        } else {
            totalSpanMs = Math.max(1, measuredSteps.reduce((acc, s) => acc + s.durationMs, 0));
        }

        let slowestStepId = null;
        let maxStepDur = -1;
        for (const s of measuredSteps) {
            if (s.durationMs > maxStepDur) {
                maxStepDur = s.durationMs;
                slowestStepId = s.id;
            }
        }

        const totalMeasuredMs = measuredSteps.reduce((acc, s) => acc + s.durationMs, 0);
        let selectedStep = steps.find(s => s.id === ui.selectedStepId) || steps[0] || null;
        if (selectedStep) {
            ui.selectedStepId = selectedStep.id;
        }
        const selectedStepIdx = selectedStep ? steps.findIndex(s => s.id === selectedStep.id) : -1;

        // Never fabricate a 0ms -> 1ms axis when no step has measured duration
        const axisHtml = measuredSteps.length === 0
            ? ''
            : (totalSpanMs < 4
                ? '<div class="timeline-axis"><span>0ms</span><span>' + esc(fmtPerfMs(totalSpanMs)) + ' total</span></div>'
                : '<div class="timeline-axis"><span>0ms</span><span>' + esc(fmtMs(totalSpanMs * 0.25)) + '</span><span>' + esc(fmtMs(totalSpanMs * 0.5)) + '</span><span>' + esc(fmtMs(totalSpanMs * 0.75)) + '</span><span>' + esc(fmtMs(totalSpanMs)) + '</span></div>');

        let runningOffset = 0;
        const rowsHtml = steps.length === 0
            ? '<div style="color:var(--ei-muted);font-size:12px;padding:8px 0;">' +
                (run.capabilities.stepStatus ? 'No step events recorded for this scenario.' : 'Step-level execution details are not provided by this framework.') +
              '</div>'
            : axisHtml +
              steps.map(st => {
                  const dur = typeof st.durationMs === 'number' ? st.durationMs : 0;
                  const isInstant = typeof st.durationMs === 'number' && st.durationMs === 0;
                  let leftPct = 0;
                  let widthPct = 0;
                  if (hasTimestamps && typeof st.startTime === 'number') {
                      leftPct = Math.max(0, Math.min(98, ((st.startTime - timelineStart) / totalSpanMs) * 100));
                      const spanDur = (st.timingSource === 'framework' && typeof st.durationMs === 'number')
                          ? st.durationMs
                          : (typeof st.endTime === 'number' && st.endTime >= st.startTime ? (st.endTime - st.startTime) : dur);
                      widthPct = isInstant ? 0 : Math.max(1.2, Math.min(100 - leftPct, (spanDur / totalSpanMs) * 100));
                  } else {
                      leftPct = Math.max(0, Math.min(98, (runningOffset / totalSpanMs) * 100));
                      widthPct = dur > 0 ? Math.max(1.2, Math.min(100 - leftPct, (dur / totalSpanMs) * 100)) : 0;
                      runningOffset += dur;
                  }
                  const fullPlain = (st.keyword ? st.keyword + ' ' : '') + st.text;
                  const shareStr = (typeof st.durationMs === 'number' && totalMeasuredMs > 0 && st.durationMs > 0) ? Math.round((st.durationMs / totalMeasuredMs) * 100) + '%' : '';
                  const isSlowest = st.id === slowestStepId && measuredSteps.length > 1 && maxStepDur > 0;
                  const isSel = selectedStep && selectedStep.id === st.id;
                  const barStyle = isInstant
                      ? ('left:' + leftPct.toFixed(2) + '%;')
                      : ('left:' + leftPct.toFixed(2) + '%;width:' + widthPct.toFixed(2) + '%;');
                  const durText = st.status === 'running' && typeof st.startTime === 'number'
                      ? fmtMs(Math.max(0, Date.now() - st.startTime))
                      : (st.status === 'skipped' ? 'skipped' : (st.status === 'not_executed' ? 'not executed' : (st.status === 'unknown' ? 'unknown' : fmtPerfMs(st.durationMs))));
                  return '<button type="button" class="waterfall-row' + (isSel ? ' selected' : '') + '" data-action="select-step" data-step-id="' + esc(st.id) + '">' +
                      '<div class="waterfall-step-label" title="' + esc(fullPlain) + '">' + statusSymbol(st.status) + ' ' + renderStepMarkup(st) + (isSlowest ? '<span class="slow-tag">Slowest</span>' : '') + '</div>' +
                      '<div class="waterfall-track">' +
                          (typeof st.durationMs === 'number'
                              ? '<div class="waterfall-bar ' + esc(st.status) + (isInstant ? ' is-instant' : '') + '" style="' + barStyle + '"></div>'
                              : '') +
                      '</div>' +
                      '<div class="bar-val"' + (st.status === 'running' && typeof st.startTime === 'number' ? ' data-live-step-start="' + st.startTime + '"' : '') + '>' + esc(durText) + (shareStr ? ' <span style="opacity:0.65;">(' + shareStr + ')</span>' : '') + '</div>' +
                  '</button>';
              }).join('');

        const stepSources = Array.from(new Set(measuredSteps.map(s => s.timingSource || 'framework').filter(s => s !== 'unavailable')));
        const scenarioStepProv = stepSources.length === 0 ? 'unavailable' : (stepSources.length === 1 ? stepSources[0] : 'mixed');
        const modeNote = measuredSteps.length === 0
            ? (!run.capabilities.stepDurations ? 'Step timing unsupported' : 'Timing unavailable')
            : (timingProvenanceLabel(scenarioStepProv) + (hasTimestamps ? ' · timestamps' : ' · sequential'));
        const timelineHint = measuredSteps.length === 0
            ? (!run.capabilities.stepDurations
                ? 'Step durations are not provided by this framework. Click a step or press ↑ / ↓ to inspect its details.'
                : 'Step timing data is unavailable for this scenario. Click a step or press ↑ / ↓ to inspect its details.')
            : 'Each bar shows when a step ran and how long it took. Click a step or press ↑ / ↓ to inspect its code.';

        const waterfallCard = '<section class="section-card" aria-label="Step execution timeline">' +
            '<div class="section-header">' +
                '<div class="map-header-left">' +
                    '<h3 class="section-title">Step Execution Timeline</h3>' +
                    '<span class="map-count-pill">' + steps.length + ' step' + (steps.length === 1 ? '' : 's') + '</span>' +
                    '<span class="section-info-btn" tabindex="0" data-hover-insight="timeline" aria-label="How to read Step Execution Timeline">' + svgIcon('info', 12) + '</span>' +
                '</div>' +
                '<span class="meta-pill">' + esc(modeNote) + '</span>' +
            '</div>' +
            '<div class="timeline-hint">' + esc(timelineHint) + '</div>' +
            rowsHtml +
        '</section>';

        let stepDetailCard = '';
        if (selectedStep) {
            const fullText = (selectedStep.keyword ? selectedStep.keyword + ' ' : '') + selectedStep.text;
            const sharePct = (typeof selectedStep.durationMs === 'number' && totalMeasuredMs > 0)
                ? ((selectedStep.durationMs / totalMeasuredMs) * 100).toFixed(1) + '%'
                : '—';
            const gherkinLoc = selectedStep.location;
            const implLoc = selectedStep.implementationLocation;
            const cleanStepErr = selectedStep.error ? cleanErrorText(selectedStep.error.message) : '';

            const stepDurProvLabel = selectedStep.durationMs !== undefined
                ? timingProvenanceLabel(selectedStep.timingSource || 'framework')
                : (selectedStep.isHook && !run.capabilities.hookDurations
                    ? 'Hook timing unsupported by framework'
                    : (!run.capabilities.stepDurations ? 'Unsupported by framework' : 'Timing unavailable'));
            const gherkinSourceValueHtml = !run.capabilities.sourceNavigation
                ? '<span style="color:var(--ei-muted);">' + esc(gherkinLoc ? ((gherkinLoc.displayPath || gherkinLoc.uri) + ':' + gherkinLoc.line + ' (navigation unsupported)') : 'Unsupported by framework') + '</span>'
                : (gherkinLoc
                    ? '<button type="button" class="link-btn" data-action="open-source" data-uri="' + esc(gherkinLoc.uri) + '" data-line="' + esc(gherkinLoc.line) + '">' + esc((gherkinLoc.displayPath || gherkinLoc.uri) + ':' + gherkinLoc.line) + '</button>'
                    : '<span style="color:var(--ei-muted);">Unavailable (not reported)</span>');
            const implSourceValueHtml = selectedStep.isHook
                ? '<span style="color:var(--ei-muted);">' + esc(selectedStep.hookKind ? ('Lifecycle hook (' + selectedStep.hookKind + ')') : 'Lifecycle hook') + '</span>'
                : (!run.capabilities.sourceNavigation
                    ? '<span style="color:var(--ei-muted);">' + esc(implLoc ? ((implLoc.displayPath || implLoc.uri) + ':' + implLoc.line + ' (navigation unsupported)') : 'Unsupported by framework') + '</span>'
                    : (implLoc
                        ? '<button type="button" class="link-btn" data-action="open-source" data-uri="' + esc(implLoc.uri) + '" data-line="' + esc(implLoc.line) + '">' + esc((implLoc.displayPath || implLoc.uri) + ':' + implLoc.line) + '</button>'
                        : '<span style="color:var(--ei-muted);">Not resolved or ambiguous</span>'));

            stepDetailCard = '<section class="section-card" aria-label="Selected step details">' +
                '<div class="section-header">' +
                    '<div class="map-header-left">' +
                        '<h3 class="section-title">Step Inspector</h3>' +
                        (selectedStepIdx >= 0 ? '<span class="map-count-pill">Step ' + (selectedStepIdx + 1) + ' of ' + steps.length + '</span>' : '') +
                    '</div>' +
                    '<div style="display:flex;gap:6px;flex-wrap:wrap;">' +
                        (gherkinLoc && run.capabilities.sourceNavigation
                            ? '<button class="btn compact" type="button" data-action="open-source" data-uri="' + esc(gherkinLoc.uri) + '" data-line="' + esc(gherkinLoc.line) + '">' + svgIcon('file', 12) + '<span>Gherkin</span></button>'
                            : '') +
                        (implLoc && run.capabilities.sourceNavigation
                            ? '<button class="btn compact primary" type="button" data-action="open-source" data-uri="' + esc(implLoc.uri) + '" data-line="' + esc(implLoc.line) + '">' + svgIcon('code', 12) + '<span>Step Code</span></button>'
                            : '') +
                        '<button class="btn compact" type="button" data-action="copy-text" data-label="Step text" data-text="' + esc(fullText) + '">' + svgIcon('copy', 12) + '<span>Copy</span></button>' +
                        (selectedStep.error
                            ? '<button class="btn compact" type="button" data-action="copy-text" data-label="Error message" data-text="' + esc(cleanStepErr || selectedStep.error.message) + '">' + svgIcon('copy', 12) + '<span>Error</span></button>'
                            : '') +
                    '</div>' +
                '</div>' +
                '<div class="detail-kv">' +
                    '<div class="detail-k">Step</div><div>' + renderStepMarkup(selectedStep) + '</div>' +
                    '<div class="detail-k">Status</div><div><span class="meta-pill status-' + esc(selectedStep.status) + '">' + statusSymbol(selectedStep.status) + ' ' + esc(statusLabel(selectedStep.status)) + '</span></div>' +
                    '<div class="detail-k">Duration</div><div><strong>' + esc(fmtPerfMs(selectedStep.durationMs)) + '</strong> <span style="color:var(--ei-muted);">(' + (selectedStep.durationMs !== undefined ? (esc(sharePct) + ' of measured scenario time · ') : '') + esc(stepDurProvLabel) + ')</span></div>' +
                    '<div class="detail-k">Gherkin Source</div><div>' + gherkinSourceValueHtml + '</div>' +
                    '<div class="detail-k">Implementation</div><div>' + implSourceValueHtml + '</div>' +
                '</div>' +
                (selectedStep.error ? '<pre class="code-block">' + esc(cleanStepErr || selectedStep.error.message) + '</pre>' : '') +
                (selectedStep.output && selectedStep.output.trim().length > 0 ? '<details style="margin-top:8px;"><summary style="cursor:pointer;font-size:12px;">Step Output</summary><pre class="code-block">' + esc(selectedStep.output) + '</pre></details>' : '') +
            '</section>';
        }

        return selectorBar + hiddenSelectionBanner + summaryHtml + '<div class="timeline-split"><div>' + waterfallCard + '</div><div class="timeline-sticky">' + stepDetailCard + '</div></div>';
    }

    function renderFailures(run) {
        const c = run.counts;
        const allFailed = run.scenarios.filter(s => isFail(s.status));
        if (allFailed.length === 0 && !run.processError) {
            let emptyHeading = 'Zero Failures in Run #' + run.sequenceNumber;
            let emptyDesc = 'Every executed scenario passed cleanly.';
            if (c.total === 0) {
                emptyHeading = 'No Test Cases Selected in Run #' + run.sequenceNumber;
                emptyDesc = 'No executable scenarios or Scenario Outline rows were selected or discovered in this run.';
            } else if (c.executed === 0) {
                emptyHeading = 'No Failures — 0 Executed in Run #' + run.sequenceNumber;
                emptyDesc = 'No scenarios executed to a pass/fail outcome (' + c.completed + '/' + c.total + ' completed as skipped, not executed, cancelled, or unknown).';
            } else if (c.unknown > 0 || c.notExecuted > 0 || c.cancelled > 0) {
                const nonExecBits = [];
                if (c.notExecuted > 0) { nonExecBits.push(c.notExecuted + ' not executed'); }
                if (c.unknown > 0) { nonExecBits.push(c.unknown + ' unknown'); }
                if (c.cancelled > 0) { nonExecBits.push(c.cancelled + ' cancelled'); }
                emptyDesc = 'All ' + c.executed + ' executed scenario' + (c.executed === 1 ? '' : 's') + ' passed (' + nonExecBits.join(', ') + ').';
            }
            return '<div class="empty-state">' +
                '<div style="font-size:28px;color:' + (c.executed > 0 && c.unknown === 0 ? 'var(--ei-passed)' : 'var(--ei-muted)') + ';">' + (c.executed > 0 && c.unknown === 0 ? '✓' : '○') + '</div>' +
                '<h2>' + esc(emptyHeading) + '</h2>' +
                '<p>' + esc(emptyDesc) + '</p>' +
            '</div>';
        }

        if (allFailed.length === 0 && run.processError) {
            return '<section class="section-card">' +
                '<div class="section-header"><h3 class="section-title">Execution Process Failure</h3>' +
                    '<button class="btn compact" type="button" data-action="copy-text" data-label="Process error" data-text="' + esc(run.processError.message) + '">Copy Error</button>' +
                '</div>' +
                '<pre class="code-block">' + esc(run.processError.message) + '</pre>' +
            '</section>';
        }

        const clusters = run.failureClusters || [];
        if (ui.failureClusterId !== 'all' && !clusters.some(cl => cl.id === ui.failureClusterId)) {
            ui.failureClusterId = 'all';
        }
        const regressionIds = new Set((run.comparisonDelta && run.comparisonDelta.regressionScenarioIds) || []);
        const filtered = getFilteredFailures(run);

        const selectedInFiltered = filtered.find(s => s.id === snapshot.selection.scenarioId) || null;
        const selected = selectedInFiltered || filtered[0] || allFailed[0];
        const selIdx = selected ? filtered.findIndex(s => s.id === selected.id) : -1;
        const failAvail = run.availability || null;
        const canBatchRerun = Boolean(snapshot.isWorkspaceTrusted && !run.isActive && (!failAvail || failAvail.hasRerunnableFailures));
        const failBatchHint = !snapshot.isWorkspaceTrusted
            ? 'Disabled in untrusted workspace'
            : (run.isActive
                ? 'Unavailable while execution is running'
                : (failAvail && !failAvail.hasRerunnableFailures
                    ? (failAvail.allSourcesMissing ? 'Source locations unavailable for failed scenarios' : (!run.capabilities.outlineExampleGranularity ? 'Precise outline example rerun is not supported by this framework' : 'No rerunnable failed scenarios available'))
                    : 'Rerun all failed scenarios'));

        // Similar Failure Cluster Filter Bar with pinned right action
        const maxInlineClusters = ui.clustersExpanded ? clusters.length : 5;
        const hiddenClusters = Math.max(0, clusters.length - maxInlineClusters);
        let chipsHtml = '<button type="button" class="chip' + (ui.failureClusterId === 'all' && !ui.regressionsOnly ? ' active' : '') + '" data-action="failure-cluster" data-cluster-id="all">All Failures (' + allFailed.length + ')</button>';
        if (regressionIds.size > 0) {
            chipsHtml += '<button type="button" class="chip' + (ui.regressionsOnly ? ' active' : '') + '" data-action="toggle-regressions-only">Regressions (' + regressionIds.size + ')</button>';
        }
        if (clusters.length > 1 || (clusters.length === 1 && clusters[0].count > 1)) {
            chipsHtml += clusters.slice(0, maxInlineClusters).map(cl => {
                const shortSig = cl.signature.length > 52 ? cl.signature.slice(0, 51) + '…' : cl.signature;
                return '<button type="button" class="chip' + (ui.failureClusterId === cl.id ? ' active' : '') + '" data-action="failure-cluster" data-cluster-id="' + esc(cl.id) + '" title="' + esc('Similar failures (' + (cl.fingerprint || cl.id) + '): ' + cl.signature) + '"><span class="cluster-count">' + cl.count + '×</span><span>' + esc(shortSig) + '</span></button>';
            }).join('');
            if (hiddenClusters > 0) {
                chipsHtml += '<button type="button" class="chip" data-action="toggle-clusters-expand">+' + hiddenClusters + ' more</button>';
            } else if (clusters.length > 5) {
                chipsHtml += '<button type="button" class="chip" data-action="toggle-clusters-expand">Show less</button>';
            }
        }
        const clusterBarHtml = '<div class="failures-top-bar" role="group" aria-label="Filter by similar failure group">' +
            '<div class="cluster-chips">' + chipsHtml + '</div>' +
            '<div class="failures-top-actions">' +
                '<button type="button" class="btn compact primary" data-action="rerun-failed" data-run-id="' + esc(run.id) + '" title="' + esc(failBatchHint) + '"' + (canBatchRerun ? '' : ' disabled') + '>' + svgIcon('refresh', 12) + '<span>Rerun All Failed (' + allFailed.length + ')</span></button>' +
            '</div>' +
        '</div>';

        const countLabel = filtered.length > 0 && selIdx >= 0
            ? (selIdx + 1) + ' / ' + filtered.length
            : (filtered.length + ' shown');

        const listPane = '<aside class="section-card" aria-label="Failed scenarios list">' +
            '<div class="toolbar-row" style="margin-bottom:8px;">' +
                '<span class="search-wrap" style="max-width:none;">' +
                    '<span class="search-ico">' + svgIcon('search', 12) + '</span>' +
                    '<input class="search-input" type="search" placeholder="Search failures or errors..." value="' + esc(ui.failureSearch) + '" data-action="failure-search" aria-label="Search failed scenarios"/>' +
                    (ui.failureSearch
                        ? '<button type="button" class="search-clear-btn" data-action="clear-failure-search" aria-label="Clear failure search" title="Clear search">×</button>'
                        : '<span class="search-kbd">/</span>') +
                '</span>' +
            '</div>' +
            '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;font-size:11.5px;color:var(--ei-muted);font-variant-numeric:tabular-nums;">' +
                '<span>' + esc(countLabel) + '</span>' +
                '<div style="display:flex;gap:4px;">' +
                    '<button class="btn compact" type="button" data-action="failure-prev"' + (selIdx <= 0 ? ' disabled' : '') + ' title="Previous failure (ArrowUp)">' + svgIcon('chevronLeft', 12) + '<span>Prev</span></button>' +
                    '<button class="btn compact" type="button" data-action="failure-next"' + (selIdx < 0 || selIdx >= filtered.length - 1 ? ' disabled' : '') + ' title="Next failure (ArrowDown)"><span>Next</span>' + svgIcon('chevronRight', 12) + '</button>' +
                '</div>' +
            '</div>' +
            '<div class="failure-list">' +
                (filtered.length === 0
                    ? '<div style="font-size:12px;color:var(--ei-muted);padding:10px 2px;">No failures match the current filter.</div>'
                    : filtered.map(sc => {
                        const active = selected && sc.id === selected.id;
                        const errLine = extractErrorHeadline(sc);
                        const isReg = regressionIds.has(sc.id);
                        const metaSub = sc.featureName + (typeof sc.durationMs === 'number' ? ' · ' + fmtMs(sc.durationMs) : '');
                        return '<button type="button" class="failure-nav-item' + (active ? ' selected' : '') + '" data-action="open-failure-scenario" data-scenario-id="' + esc(sc.id) + '">' +
                            '<span class="failure-nav-badge" aria-hidden="true">' + statusSymbol(sc.status) + '</span>' +
                            '<span class="failure-nav-body">' +
                                '<div class="failure-nav-title">' +
                                    '<span>' + esc(formatScenarioTitle(sc)) + '</span>' +
                                    (isReg ? '<span class="meta-pill delta-bad" style="padding:0 5px;font-size:9.5px;">Regression</span>' : '') +
                                '</div>' +
                                '<div class="failure-nav-meta">' + esc(metaSub) + '</div>' +
                                '<div class="failure-nav-err" title="' + esc(errLine) + '">' + esc(errLine) + '</div>' +
                            '</span>' +
                        '</button>';
                    }).join('')) +
            '</div>' +
        '</aside>';

        const failedStep = selected.steps.find(st => isFail(st.status));
        const activeError = (failedStep && failedStep.error) || selected.error;
        const selectedCluster = clusters.find(cl => cl.scenarioIds && cl.scenarioIds.includes(selected.id)) || null;
        const isDeletedFailSrc = Boolean(selected.sourceFreshness && selected.sourceFreshness.state === 'deleted');
        const canRerun = Boolean(snapshot.isWorkspaceTrusted && !run.isActive && !isDeletedFailSrc && selected.featureUri && (!selected.isOutlineExample || run.capabilities.outlineExampleGranularity));
        const canDebug = Boolean(canRerun && run.capabilities.debugging);
        const rerunHint = !snapshot.isWorkspaceTrusted
            ? 'Disabled in untrusted workspace'
            : (run.isActive
                ? 'Unavailable while execution is running'
                : (isDeletedFailSrc
                    ? 'Source file was deleted after this execution'
                    : (!selected.featureUri
                        ? 'Source location unavailable for this scenario'
                        : (selected.isOutlineExample && !run.capabilities.outlineExampleGranularity
                            ? 'Precise example-level rerun is not supported by this framework'
                            : 'Rerun this exact test case via native TestController'))));
        const debugHint = !run.capabilities.debugging ? 'Debugging is not supported by this framework' : rerunHint;

        const errLoc = activeError && activeError.location ? activeError.location : null;
        const errLocLabel = errLoc
            ? ((errLoc.displayPath || 'Error Line') + (errLoc.line ? ':' + errLoc.line : ''))
            : 'Error Line';
        const cleanErrMsg = activeError ? cleanErrorText(activeError.message) : '';
        const errHeadline = extractErrorHeadline(selected);

        const sharedRootBannerHtml = (selectedCluster && selectedCluster.count > 1)
            ? '<div class="failure-shared-banner" title="' + esc('Heuristic similar-failure group ' + (selectedCluster.fingerprint || selectedCluster.id) + ' (not a proven root cause)') + '">' +
                '<span><strong>Similar failures</strong> · <strong>' + selectedCluster.count + ' scenarios</strong> share fingerprint <code>' + esc(selectedCluster.fingerprint || selectedCluster.id) + '</code></span>' +
                (ui.failureClusterId === selectedCluster.id
                    ? '<button type="button" class="btn compact" data-action="failure-cluster" data-cluster-id="all">Show All Failures</button>'
                    : '<button type="button" class="btn compact" data-action="failure-cluster" data-cluster-id="' + esc(selectedCluster.id) + '">Filter Group (' + selectedCluster.count + ')</button>') +
              '</div>'
            : '';

        const hasStructuredAssertionDiff = Boolean(
            run.capabilities.structuredAssertionDiff &&
            activeError &&
            typeof activeError.expected === 'string' &&
            activeError.expected.trim().length > 0 &&
            typeof activeError.actual === 'string' &&
            activeError.actual.trim().length > 0
        );
        const assertionHtml = hasStructuredAssertionDiff
            ? '<div style="margin-top:12px;"><div class="section-title">Assertion Comparison</div>' +
                '<div class="assertion-grid">' +
                    '<div class="assertion-box expected"><div class="kpi-label">Expected</div><pre style="margin:6px 0 0;font-family:var(--ei-mono);white-space:pre-wrap;">' + esc(activeError.expected) + '</pre></div>' +
                    '<div class="assertion-box actual"><div class="kpi-label">Actual</div><pre style="margin:6px 0 0;font-family:var(--ei-mono);white-space:pre-wrap;">' + esc(activeError.actual) + '</pre></div>' +
                '</div></div>'
            : '';

        const errorCalloutHtml = activeError
            ? '<div class="failure-error-callout">' +
                '<div class="failure-error-head">' +
                    '<div style="display:flex;align-items:center;gap:7px;flex-wrap:wrap;min-width:0;">' +
                        (activeError.exceptionType ? '<span class="meta-pill status-failed" style="padding:1px 7px;font-size:10.5px;">' + esc(activeError.exceptionType) + '</span>' : '') +
                        '<span class="failure-error-headline">' + esc(errHeadline) + '</span>' +
                    '</div>' +
                    '<button class="btn compact" type="button" data-action="copy-text" data-label="Error message" data-text="' + esc(cleanErrMsg || activeError.message) + '">' + svgIcon('copy', 12) + '<span>Copy</span></button>' +
                '</div>' +
                (cleanErrMsg && cleanErrMsg !== errHeadline
                    ? '<pre class="failure-error-pre">' + esc(cleanErrMsg) + '</pre>'
                    : '') +
              '</div>'
            : '<div style="color:var(--ei-muted);font-size:12px;margin-top:8px;">No error message was reported for this failure.</div>';

        const stackHtml = (activeError && activeError.stackTrace)
            ? '<details open style="margin-top:12px;"><summary style="cursor:pointer;font-weight:600;font-size:12px;">Stack Trace</summary>' +
                '<div style="display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:6px;margin-top:8px;">' +
                    '<div style="display:flex;flex-wrap:wrap;gap:6px;">' +
                        (run.capabilities.sourceNavigation && activeError.stackLinks && activeError.stackLinks.length > 0
                            ? activeError.stackLinks.slice(0, 6).map(l =>
                                '<button type="button" class="btn compact" data-action="open-source" data-uri="' + esc(l.uri) + '" data-line="' + esc(l.line) + '">' + svgIcon('file', 11) + '<span>' + esc(l.displayPath + ':' + l.line) + '</span></button>'
                              ).join('')
                            : '') +
                    '</div>' +
                    '<button class="btn compact" type="button" data-action="copy-text" data-label="Stack trace" data-text="' + esc(activeError.stackTrace) + '" title="Copy full stack trace to clipboard">' + svgIcon('copy', 12) + '<span>Copy Stack</span></button>' +
                '</div>' +
                '<pre class="code-block">' + esc(activeError.stackTrace) + '</pre>' +
              '</details>'
            : '';

        const gherkinLine = (failedStep && failedStep.location ? failedStep.location.line : selected.line) || 1;
        const errLocDuplicatesGherkin = Boolean(
            errLoc &&
            selected.featureUri &&
            errLoc.uri.toLowerCase() === selected.featureUri.toLowerCase() &&
            (errLoc.line || 1) === gherkinLine
        );
        const isParseErr = Boolean(
            (activeError && activeError.exceptionType && /ParserError/i.test(activeError.exceptionType)) ||
            /ParserError|Failed to parse/i.test(cleanErrMsg)
        );
        const isHookOrProcessFailure = Boolean((activeError && activeError.isHookOrProcessError) || selected.status === 'errored');
        const noStepsHeading = isParseErr
            ? 'Feature Parse Error (Before Steps Executed)'
            : (!run.capabilities.stepStatus
                ? 'Step Details Unsupported'
                : (isHookOrProcessFailure ? 'Failed Outside Gherkin Steps' : 'No Step Events Recorded'));
        const noStepsBody = isParseErr
            ? 'The test runner could not parse the Gherkin feature file, so none of its scenarios executed. Fixing the syntax error resolves all affected scenarios in this file.'
            : (!run.capabilities.stepStatus
                ? 'Step-level trail is not provided by this framework. Inspect the reported error message above for failure details.'
                : (isHookOrProcessFailure
                    ? 'This failure was reported outside a Gherkin step (such as a lifecycle hook or runner process error).'
                    : 'The runner reported a scenario failure without emitting individual step events.'));
        const stepSeqHtml = selected.steps.length > 0
            ? '<div style="margin-top:14px;"><div class="section-title" style="margin-bottom:8px;">Step Trail <span style="font-weight:400;text-transform:none;letter-spacing:0;">(click any step to inspect in Timeline)</span></div>' +
                '<div class="step-trail">' + selected.steps.map(st => {
                    const note = st.status === 'skipped' ? 'Skipped' : (st.status === 'not_executed' ? 'Not executed' : (st.status === 'unknown' ? 'Unknown' : fmtMs(st.durationMs)));
                    return '<button type="button" class="step-seq-row ' + esc(st.status) + '" data-action="open-timeline-scenario" data-scenario-id="' + esc(selected.id) + '" data-step-id="' + esc(st.id) + '">' +
                        '<span>' + renderStepMarkup(st) + '</span>' +
                        '<span style="font-family:var(--ei-mono);font-size:11px;color:var(--ei-muted);">' + esc(note) + '</span>' +
                    '</button>';
                }).join('') + '</div>' +
              '</div>'
            : '<div class="timeline-empty-banner" style="margin-top:14px;">' +
                '<span class="timeline-empty-icon errored" aria-hidden="true">!</span>' +
                '<div style="flex:1;min-width:0;">' +
                    '<div style="font-weight:600;font-size:12.5px;">' + esc(noStepsHeading) + '</div>' +
                    '<div style="font-size:11.5px;color:var(--ei-muted);margin-top:3px;line-height:1.48;">' + esc(noStepsBody) + '</div>' +
                    '<div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:8px;">' +
                        (errLoc && run.capabilities.sourceNavigation
                            ? '<button class="btn compact primary" type="button" data-action="open-source" data-uri="' + esc(errLoc.uri) + '" data-line="' + esc(errLoc.line || 1) + '">' + svgIcon('alert', 12) + '<span>Open ' + esc(errLocLabel) + '</span></button>'
                            : '') +
                        ((run.capabilities.executionLogs || (run.output && run.output.trim().length > 0))
                            ? '<button class="btn compact" type="button" data-action="toggle-output">' + svgIcon('terminal', 12) + '<span>View Runner Output</span></button>'
                            : '') +
                    '</div>' +
                '</div>' +
              '</div>';

        const detailPane = '<div class="section-card" aria-label="Failure details">' +
            '<div class="failure-detail-header">' +
                '<div style="min-width:0;flex:1 1 260px;">' +
                    '<div style="font-size:15px;font-weight:600;letter-spacing:-0.015em;display:flex;align-items:center;gap:7px;flex-wrap:wrap;">' +
                        '<span class="meta-pill status-' + esc(selected.status) + '" style="padding:1px 7px;font-size:10.5px;">' + statusSymbol(selected.status) + ' ' + esc(statusLabel(selected.status)) + '</span>' +
                        '<span>' + esc(formatScenarioTitle(selected)) + '</span>' +
                        (regressionIds.has(selected.id) ? '<span class="meta-pill delta-bad">Regression</span>' : '') +
                    '</div>' +
                    '<div style="font-size:12px;color:var(--ei-muted);margin-top:4px;">' +
                        esc(selected.featureName) +
                        (typeof selected.durationMs === 'number' ? ' · ' + esc(fmtMs(selected.durationMs)) : '') +
                        (failedStep ? ' · failed at step' : '') +
                    '</div>' +
                    (selected.tags && selected.tags.length > 0
                        ? '<div style="display:flex;flex-wrap:wrap;gap:4px;margin-top:6px;">' + selected.tags.map(t => '<span class="tag-pill">' + esc(t) + '</span>').join('') + '</div>'
                        : '') +
                '</div>' +
                '<div class="failure-detail-actions">' +
                    '<button class="btn compact primary" type="button" data-action="rerun-scenario" data-run-id="' + esc(run.id) + '" data-scenario-id="' + esc(selected.id) + '" title="' + esc(rerunHint) + '"' + (canRerun ? '' : ' disabled') + '>' + svgIcon('play', 11) + '<span>Rerun</span></button>' +
                    '<button class="btn compact" type="button" data-action="debug-scenario" data-run-id="' + esc(run.id) + '" data-scenario-id="' + esc(selected.id) + '" title="' + esc(debugHint) + '"' + (canDebug ? '' : ' disabled') + '>' + svgIcon('bug', 12) + '<span>Debug</span></button>' +
                    (selected.featureUri && run.capabilities.sourceNavigation
                        ? '<button class="btn compact" type="button" data-action="open-source" data-uri="' + esc(selected.featureUri) + '" data-line="' + esc(gherkinLine) + '" title="Open scenario in Gherkin feature">' + svgIcon('file', 12) + '<span>Gherkin</span></button>'
                        : '') +
                    (failedStep && failedStep.implementationLocation && run.capabilities.sourceNavigation
                        ? '<button class="btn compact" type="button" data-action="open-source" data-uri="' + esc(failedStep.implementationLocation.uri) + '" data-line="' + esc(failedStep.implementationLocation.line) + '" title="Open step implementation code">' + svgIcon('code', 12) + '<span>Step Code</span></button>'
                        : '') +
                    (errLoc && !errLocDuplicatesGherkin && run.capabilities.sourceNavigation
                        ? '<button class="btn compact" type="button" data-action="open-source" data-uri="' + esc(errLoc.uri) + '" data-line="' + esc(errLoc.line || 1) + '" title="Jump directly to ' + esc(errLocLabel) + '">' + svgIcon('alert', 12) + '<span>' + esc(errLocLabel) + '</span></button>'
                        : '') +
                '</div>' +
            '</div>' +
            sharedRootBannerHtml +
            renderSiblingStrip(run, selected, 'failures') +
            assertionHtml +
            errorCalloutHtml +
            stackHtml +
            stepSeqHtml +
            (selected.output
                ? '<details style="margin-top:12px;"><summary style="cursor:pointer;font-weight:600;font-size:12px;">Relevant Execution Output</summary><pre class="code-block">' + esc(selected.output) + '</pre></details>'
                : '') +
        '</div>';

        return clusterBarHtml + '<div class="failures-layout">' + listPane + detailPane + '</div>';
    }

    function renderOutputDrawer(run) {
        if (!snapshot.selection.showOutput) { return ''; }
        const selectedScenario = run ? getSelectedScenario(run, snapshot.selection.tab === 'failures') : null;
        const hasScenarioOutput = Boolean(selectedScenario && selectedScenario.output && selectedScenario.output.trim().length > 0);
        if (ui.outputScope === 'scenario' && !selectedScenario) {
            ui.outputScope = 'run';
        }
        const logsUnsupported = Boolean(run && !run.capabilities.executionLogs);
        const scenarioScopeEmptyMsg = selectedScenario
            ? (logsUnsupported
                ? 'Scenario-scoped execution logs are not supported by this framework.'
                : (selectedScenario.steps.length === 0 && selectedScenario.status === 'errored'
                    ? 'No scenario-scoped output was captured for "' + formatScenarioTitle(selectedScenario) + '" because the error occurred before its steps executed. Switch to "Complete Run" to inspect the full runner log.'
                    : (selectedScenario.status === 'skipped'
                        ? 'No scenario-scoped output was captured for "' + formatScenarioTitle(selectedScenario) + '" because it was skipped.'
                        : (selectedScenario.status === 'not_executed'
                            ? 'No scenario-scoped output was captured for "' + formatScenarioTitle(selectedScenario) + '" because it was never executed before the run ended.'
                            : (selectedScenario.status === 'unknown'
                                ? 'No scenario-scoped output was captured for "' + formatScenarioTitle(selectedScenario) + '" and its terminal outcome could not be confirmed.'
                                : (selectedScenario.status === 'pending'
                                    ? 'No scenario-scoped output was captured for "' + formatScenarioTitle(selectedScenario) + '" because it has not executed.'
                                    : 'No stdout/stderr output was emitted while running "' + formatScenarioTitle(selectedScenario) + '". Switch to "Complete Run" to view the full runner output.'))))))
            : 'Select a scenario to inspect its captured output.';

        const runOutputEmptyMsg = logsUnsupported
            ? 'Execution logs are not supported by this framework.'
            : 'Execution output is empty (0 lines captured).';
        const rawText = !run
            ? 'No execution output available yet.'
            : (ui.outputScope === 'scenario'
                ? (hasScenarioOutput ? selectedScenario.output : scenarioScopeEmptyMsg)
                : (run.output && run.output.trim().length > 0 ? run.output : runOutputEmptyMsg));
        const rawLines = rawText.split('\\n');
        const q = ui.outputSearch.trim().toLowerCase();
        const matchedLines = q ? rawLines.filter(l => l.toLowerCase().includes(q)) : rawLines;
        const displayText = matchedLines.length > 0 ? matchedLines.join('\\n') : '(No matching lines)';
        const matchInfo = q ? '<span class="meta-pill" style="padding:1px 7px;font-size:10.5px;">' + matchedLines.length + ' / ' + rawLines.length + ' lines</span>' : '';
        const scenarioTitleHint = selectedScenario
            ? ('View output captured during "' + formatScenarioTitle(selectedScenario) + '"')
            : 'No scenario selected in this run';

        const lateDiags = (run && Array.isArray(run.lateDiagnostics)) ? run.lateDiagnostics : [];
        const lateDiagsHtml = lateDiags.length > 0
            ? '<details style="border-top:1px solid var(--ei-hairline);padding:6px 12px;background:var(--ei-surface-2);font-size:11.5px;">' +
                '<summary style="cursor:pointer;color:var(--ei-warning);font-weight:600;">Late Diagnostics (' + lateDiags.length + ') — recorded after terminal state without overriding outcome</summary>' +
                '<ul style="margin:6px 0 2px;padding-left:18px;color:var(--ei-muted);font-family:var(--ei-mono);font-size:11px;">' +
                    lateDiags.map(d => '<li>' + esc('[' + d.eventType + '] ' + d.reason + (d.error && d.error.message ? ' — ' + d.error.message : '')) + '</li>').join('') +
                '</ul>' +
              '</details>'
            : '';

        return '<section class="output-drawer" aria-label="Execution output">' +
            '<div class="output-drawer-header">' +
                '<div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">' +
                    '<strong style="font-size:12px;">Execution Output</strong>' +
                    '<button class="chip' + (ui.outputScope === 'run' ? ' active' : '') + '" type="button" data-action="output-scope" data-scope="run">Complete Run</button>' +
                    '<button class="chip' + (ui.outputScope === 'scenario' ? ' active' : '') + '" type="button" data-action="output-scope" data-scope="scenario"' + (selectedScenario ? '' : ' disabled') + ' title="' + esc(scenarioTitleHint) + '">Selected Scenario</button>' +
                    (run && run.outputTruncated ? '<span style="font-size:11px;color:var(--ei-warning);">Output truncated to preserve memory</span>' : '') +
                '</div>' +
                '<div style="display:flex;align-items:center;gap:6px;">' +
                    matchInfo +
                    '<input class="search-input" style="min-width:140px;max-width:210px;padding:3px 8px;" type="search" placeholder="Filter output..." value="' + esc(ui.outputSearch) + '" data-action="output-search" aria-label="Filter execution output"/>' +
                    '<button class="btn compact" type="button" data-action="copy-text" data-label="Execution output" data-text="' + esc(rawText) + '">Copy</button>' +
                    '<button class="btn compact" type="button" data-action="open-native-output" title="Open native VS Code Test Results output panel">VS Code Output</button>' +
                    '<button class="btn compact" type="button" data-action="toggle-output">Close</button>' +
                '</div>' +
            '</div>' +
            '<pre class="output-pre">' + esc(displayText) + '</pre>' +
            lateDiagsHtml +
        '</section>';
    }

    function requestLazyStepResolution(run) {
        if (!run || !run.capabilities || !run.capabilities.sourceNavigation) { return; }
        let sc = null;
        let step = null;
        if (snapshot.selection.tab === 'timeline') {
            sc = getSelectedScenario(run, false);
            if (sc) {
                step = sc.steps.find(s => s.id === ui.selectedStepId) || sc.steps[0];
            }
        } else if (snapshot.selection.tab === 'failures') {
            sc = getSelectedScenario(run, true);
            if (sc) {
                step = sc.steps.find(s => isFail(s.status)) || null;
            }
        }
        if (sc && step && !step.implementationLocation && step.text && !step.isHook) {
            const key = run.id + '::' + sc.id + '::' + step.id;
            if (requestedStepImpls.has(key)) { return; }
            requestedStepImpls.add(key);
            vscode.postMessage({
                type: 'resolveStepImpl',
                runId: run.id,
                scenarioId: sc.id,
                stepId: step.id
            });
        }
    }

    function render() {
        const app = document.getElementById('app');
        if (!app) { return; }

        const prevMain = app.querySelector('.main-content');
        const prevMainScroll = prevMain ? prevMain.scrollTop : 0;
        const prevFailList = app.querySelector('.failure-list');
        const prevFailScroll = prevFailList ? prevFailList.scrollTop : 0;
        const prevOutput = app.querySelector('.output-pre');
        const prevOutputScroll = prevOutput ? prevOutput.scrollTop : 0;

        const activeEl = document.activeElement;
        const activeAction = activeEl && activeEl.getAttribute ? activeEl.getAttribute('data-action') : null;
        const activeSelStart = activeEl && typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;

        const run = snapshot.selectedRun || null;
        const curTab = snapshot.selection.tab || 'overview';
        const curRunId = run ? run.id : null;
        const sameContext = lastRenderedTab === curTab && lastRenderedRunId === curRunId;
        if (!sameContext) {
            hideMapPopover();
        }
        lastRenderedTab = curTab;
        lastRenderedRunId = curRunId;

        let bodyHtml = '';
        if (!run) {
            bodyHtml = renderEmptyState();
        } else {
            if (curTab === 'timeline') {
                bodyHtml = renderTimeline(run);
            } else if (curTab === 'failures') {
                bodyHtml = renderFailures(run);
            } else {
                bodyHtml = renderOverview(run);
            }
        }

        app.innerHTML =
            renderUnifiedToolbar(run) +
            '<main class="main-content" role="tabpanel"><div class="content-wrap">' + bodyHtml + '</div></main>' +
            renderOutputDrawer(run);

        if (sameContext) {
            const nextMain = app.querySelector('.main-content');
            if (nextMain && prevMainScroll > 0) {
                nextMain.scrollTop = prevMainScroll;
            }
            const nextFailList = app.querySelector('.failure-list');
            if (nextFailList && prevFailScroll > 0) {
                nextFailList.scrollTop = prevFailScroll;
            }
            const nextOutput = app.querySelector('.output-pre');
            if (nextOutput && prevOutputScroll > 0) {
                nextOutput.scrollTop = prevOutputScroll;
            }
        }

        if (activeAction && (activeAction === 'map-search' || activeAction === 'timeline-search' || activeAction === 'failure-search' || activeAction === 'output-search')) {
            const restored = app.querySelector('[data-action="' + activeAction + '"]');
            if (restored) {
                restored.focus({ preventScroll: true });
                if (activeSelStart !== null && typeof restored.setSelectionRange === 'function') {
                    restored.setSelectionRange(activeSelStart, activeSelStart);
                }
            }
        }

        syncLiveClock(run);
        requestLazyStepResolution(run);
        persistUiState();
    }

    function syncLiveClock(run) {
        if (liveClockInterval) {
            clearInterval(liveClockInterval);
            liveClockInterval = null;
        }
        if (!run || !run.isActive) { return; }
        liveClockInterval = setInterval(() => {
            const cur = snapshot.selectedRun;
            if (!cur || !cur.isActive) {
                clearInterval(liveClockInterval);
                liveClockInterval = null;
                return;
            }
            const wallEl = document.querySelector('[data-live-wall-clock]');
            if (wallEl) {
                wallEl.textContent = fmtMs(Math.max(0, Date.now() - cur.startTime));
            }
            const runningSteps = document.querySelectorAll('[data-live-step-start]');
            runningSteps.forEach((el) => {
                const startTs = parseInt(el.getAttribute('data-live-step-start') || '', 10);
                if (Number.isFinite(startTs)) {
                    el.textContent = fmtMs(Math.max(0, Date.now() - startTs));
                }
            });
        }, 1000);
    }

    function showMapPopover(cell) {
        const pop = document.getElementById('map-popover');
        const run = snapshot.selectedRun;
        if (!pop || !run) { return; }
        const scId = cell.getAttribute('data-hover-scenario');
        const sc = run.scenarios.find(s => s.id === scId);
        if (!sc) { return; }
        const isSlowest = cell.getAttribute('data-slowest') === '1';
        const tagsHtml = sc.tags && sc.tags.length > 0
            ? '<div style="display:flex;flex-wrap:wrap;gap:3px;margin-top:5px;">' + sc.tags.slice(0, 5).map(t => '<span class="tag-pill" style="font-size:10px;padding:0 5px;">' + esc(t) + '</span>').join('') + '</div>'
            : '';
        pop.innerHTML =
            '<div style="display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px;">' +
                '<span style="display:inline-flex;align-items:center;gap:5px;">' +
                    '<span class="meta-pill status-' + esc(sc.status) + '" style="padding:1px 7px;font-size:10.5px;">' + statusSymbol(sc.status) + ' ' + esc(statusLabel(sc.status)) + '</span>' +
                    (isSlowest ? '<span class="slow-tag" style="margin-left:0;">Slowest</span>' : '') +
                '</span>' +
                '<span style="font-family:var(--ei-mono);font-size:11px;color:var(--ei-muted);">' + esc(fmtMs(sc.durationMs)) + '</span>' +
            '</div>' +
            '<div style="font-weight:600;line-height:1.3;">' + esc(formatScenarioTitle(sc)) + '</div>' +
            '<div style="font-size:11px;color:var(--ei-muted);margin-top:2px;">' + esc(sc.featureName) + '</div>' +
            tagsHtml;
        const rect = cell.getBoundingClientRect();
        const top = Math.max(8, rect.top > 120 ? rect.top - pop.offsetHeight - 8 : rect.bottom + 8);
        const left = Math.max(8, Math.min(window.innerWidth - 320, rect.left - 20));
        pop.style.top = top + 'px';
        pop.style.left = left + 'px';
        pop.setAttribute('aria-hidden', 'false');
        pop.classList.add('visible');
    }

    function positionPopover(pop, anchorEl) {
        const rect = anchorEl.getBoundingClientRect();
        const popHeight = pop.offsetHeight || 110;
        const spaceBelow = window.innerHeight - rect.bottom;
        const top = spaceBelow >= popHeight + 16
            ? rect.bottom + 8
            : Math.max(8, rect.top - popHeight - 8);
        const popWidth = Math.min(315, pop.offsetWidth || 315);
        const left = Math.max(8, Math.min(window.innerWidth - popWidth - 10, rect.left));
        pop.style.top = top + 'px';
        pop.style.left = left + 'px';
        pop.setAttribute('aria-hidden', 'false');
        pop.classList.add('visible');
    }

    function showInsightPopover(tile) {
        const pop = document.getElementById('map-popover');
        const run = snapshot.selectedRun;
        if (!pop || !run) { return; }
        const kind = tile.getAttribute('data-hover-insight');
        const c = run.counts;
        const perf = run.performance;
        const failedTotal = c.failed + c.errored;
        let html = '';

        if (kind === 'results') {
            const breakdownBits = [
                '<strong>' + c.passed + ' passed</strong>',
                '<strong>' + c.failedTotal + ' failed</strong>'
            ];
            if (c.skipped > 0) { breakdownBits.push('<strong>' + c.skipped + ' skipped</strong>'); }
            if (c.notExecuted > 0) { breakdownBits.push('<strong>' + c.notExecuted + ' not executed</strong>'); }
            if (c.unknown > 0) { breakdownBits.push('<strong>' + c.unknown + ' unknown</strong>'); }
            if (c.cancelled > 0) { breakdownBits.push('<strong>' + c.cancelled + ' cancelled</strong>'); }
            if (c.pending > 0) { breakdownBits.push('<strong>' + c.pending + ' pending</strong>'); }
            html = '<div class="popover-title"><span style="color:var(--ei-passed);">' + svgIcon('check', 12) + '</span><span>Execution Results</span></div>' +
                '<div class="popover-body">Executable leaf summary: <strong>' + c.executed + ' executed</strong> · <strong>' + c.discovered + ' discovered</strong> · <strong>' + c.selected + ' selected</strong> (<strong>' + c.completed + '/' + c.total + '</strong> completed).</div>' +
                '<ul class="popover-list">' +
                    '<li>' + breakdownBits.join(' · ') + '</li>' +
                    '<li>Click <strong>passed</strong>, <strong>failed</strong>' + (c.skipped > 0 ? ', or <strong>skipped</strong>' : '') + ' inside this card to filter the Execution Map below.</li>' +
                '</ul>';
        } else if (kind === 'wallclock') {
            const stepMs = typeof perf.totalMeasuredStepDurationMs === 'number' ? perf.totalMeasuredStepDurationMs : null;
            const overheadMs = (typeof run.durationMs === 'number' && stepMs !== null && run.durationMs > stepMs + 20)
                ? (run.durationMs - stepMs)
                : null;
            html = '<div class="popover-title"><span style="color:var(--ei-running);">' + svgIcon('clock', 12) + '</span><span>Wall-Clock Time & Overhead</span></div>' +
                '<div class="popover-body">Total real elapsed time from run start to finish (<strong>' + esc(fmtMs(run.durationMs)) + '</strong>).</div>' +
                '<ul class="popover-list">' +
                    (perf.throughputScenariosPerSec ? '<li><strong>' + perf.throughputScenariosPerSec + ' sc/s:</strong> average throughput in scenarios completed per second.</li>' : '') +
                    (overheadMs !== null ? '<li><strong>' + esc(fmtMs(overheadMs)) + ' overhead:</strong> time spent outside measured steps (runner startup, feature parsing, hooks, and teardown) vs <strong>' + esc(fmtMs(stepMs)) + '</strong> in steps.</li>' : '') +
                '</ul>';
        } else if (kind === 'latency') {
            html = '<div class="popover-title"><span style="color:var(--ei-purple);">' + svgIcon('activity', 12) + '</span><span>Scenario Latency Percentiles</span></div>' +
                '<div class="popover-body">Distribution of individual scenario durations across <strong>' + perf.measuredScenarios + '</strong> measured scenarios.</div>' +
                '<ul class="popover-list">' +
                    '<li><strong>P50 (' + esc(fmtMs(perf.medianScenarioDurationMs)) + '):</strong> median — half of scenarios finished at or under this time.</li>' +
                    '<li><strong>P95 (' + esc(fmtMs(perf.p95ScenarioDurationMs)) + '):</strong> 95% finished at or under this time (highlights slow tail outliers).</li>' +
                    '<li>The bar shows the P50-to-P95 ratio; average <strong>' + esc(fmtMs(perf.averageScenarioDurationMs)) + '</strong>, slowest <strong>' + esc(fmtMs(perf.maxScenarioDurationMs)) + '</strong>.</li>' +
                '</ul>';
        } else if (kind === 'bottleneck') {
            const topCum = (run.cumulativeStepCosts || []).find(s => s.measuredCount > 0) || null;
            if (!topCum) { return; }
            html = '<div class="popover-title"><span style="color:var(--ei-amber);">' + svgIcon('zap', 12) + '</span><span>Top Step Implementation Bottleneck</span></div>' +
                '<div class="popover-body">Step implementation consuming the largest share of measured step time (<strong>' + esc(fmtMs(topCum.totalDurationMs)) + '</strong> · <strong>' + topCum.sharePercent + '%</strong> · <strong>' + topCum.measuredCount + '/' + topCum.callCount + '</strong> measured' + (topCum.missingDurationCount > 0 ? ', ' + topCum.missingDurationCount + ' missing' : '') + ').</div>' +
                '<ul class="popover-list">' +
                    '<li><strong>Median (P50):</strong> ' + esc(fmtPerfMs(topCum.medianDurationMs)) + ' · <strong>P95:</strong> ' + esc(fmtPerfMs(topCum.p95DurationMs)) + ' · <strong>Max:</strong> ' + esc(fmtPerfMs(topCum.maxDurationMs)) + '</li>' +
                    (topCum.distinctVariantCount > 1 ? '<li>Aggregated across <strong>' + topCum.distinctVariantCount + '</strong> parameterized step variants sharing the same implementation.</li>' : '') +
                    (topCum.hasParallelOverlap ? '<li>Total is accumulated across parallel scenarios (not wall-clock time).</li>' : '') +
                '</ul>' +
                '<div class="skip-reason-box" style="margin-top:6px;font-size:11px;">' + esc(topCum.displayLabel || topCum.stepText) + '</div>' +
                '<div style="font-size:10.5px;color:var(--ei-muted);margin-top:5px;">Click this card to inspect the slowest invocation in Timeline.</div>';
        } else if (kind === 'errors') {
            const count = run.failureClusters ? run.failureClusters.length : 0;
            const iconColor = count > 0 ? 'var(--ei-failed)' : 'var(--ei-passed)';
            html = '<div class="popover-title"><span style="color:' + iconColor + ';">' + svgIcon('alert', 12) + '</span><span>Similar Failures</span></div>' +
                '<div class="popover-body">Heuristically groups failed scenarios with similar exception, message, and source fingerprints (<strong>' + count + '</strong> similar failure group' + (count === 1 ? '' : 's') + '; not proven root causes).</div>' +
                (count > 0 ? '<div style="font-size:10.5px;color:var(--ei-muted);margin-top:5px;">Click this card to inspect similar failure groups in the Failures tab.</div>' : '');
        } else if (kind === 'perf') {
            html = '<div class="popover-title"><span style="color:var(--ei-amber);">' + svgIcon('zap', 12) + '</span><span>Performance & Bottlenecks</span></div>' +
                '<ul class="popover-list" style="margin-top:2px;">' +
                    '<li><strong>Total Cost:</strong> aggregates calls by stable step implementation (not rendered text), showing count, measured sample size, missing durations, median, P95, and max. Unresolved and ambiguous steps are kept separate.</li>' +
                    '<li><strong>Scenarios / Steps:</strong> slowest single scenario or step executions.</li>' +
                    '<li><span class="popover-swatch" style="background:var(--ei-amber);"></span><strong>Amber:</strong> bottleneck (≥25% of step time) · <span class="popover-swatch" style="background:var(--ei-failed);"></span><strong>Red:</strong> failed · <span class="popover-swatch" style="background:var(--ei-running);"></span><strong>Blue:</strong> normal · <strong>Empty:</strong> &lt;1ms or missing duration.</li>' +
                '</ul>';
        } else if (kind === 'features') {
            html = '<div class="popover-title"><span style="color:var(--ei-running);">' + svgIcon('file', 12) + '</span><span>Feature Breakdown</span></div>' +
                '<div class="popover-body">Per-feature pass rate, status counts, and cumulative measured duration across <strong>' + (run.featureBreakdown ? run.featureBreakdown.length : 0) + '</strong> feature file' + (run.featureBreakdown && run.featureBreakdown.length === 1 ? '' : 's') + '.</div>' +
                '<ul class="popover-list">' +
                    '<li>Click a feature row to filter the Execution Map above.</li>' +
                    '<li>Use the file button on the right to jump directly to the <code>.feature</code> file.</li>' +
                '</ul>';
        } else if (kind === 'timeline') {
            html = '<div class="popover-title"><span style="color:var(--ei-running);">' + svgIcon('clock', 12) + '</span><span>How to Read Step Timeline</span></div>' +
                '<div class="popover-body">Step-by-step execution view of a single scenario from start (<strong>0ms</strong>) to finish.</div>' +
                '<ul class="popover-list">' +
                    '<li>Bars cascade left to right showing when each step ran and its proportional duration (<strong>&lt;1ms</strong> steps show a subtle dot).</li>' +
                    '<li>The <strong>Slowest</strong> badge marks the step taking the largest share of scenario time.</li>' +
                    '<li>Click any step (or use <strong>↑ / ↓</strong>) to open its <strong>Gherkin</strong> line and Python <strong>Step Code</strong> on the right.</li>' +
                '</ul>';
        } else {
            return;
        }

        pop.innerHTML = html;
        positionPopover(pop, tile);
    }

    function hideMapPopover() {
        const pop = document.getElementById('map-popover');
        if (!pop) { return; }
        pop.classList.remove('visible');
        pop.setAttribute('aria-hidden', 'true');
    }

    document.addEventListener('mouseover', (e) => {
        const cell = e.target && e.target.closest ? e.target.closest('[data-hover-scenario]') : null;
        if (cell) { showMapPopover(cell); return; }
        const tile = e.target && e.target.closest ? e.target.closest('[data-hover-insight]') : null;
        if (tile) { showInsightPopover(tile); return; }
        hideMapPopover();
    });
    document.addEventListener('focusin', (e) => {
        const cell = e.target && e.target.closest ? e.target.closest('[data-hover-scenario]') : null;
        if (cell) { showMapPopover(cell); return; }
        const tile = e.target && e.target.closest ? e.target.closest('[data-hover-insight]') : null;
        if (tile) { showInsightPopover(tile); }
    });
    document.addEventListener('focusout', (e) => {
        const trigger = e.target && e.target.closest ? e.target.closest('[data-hover-scenario], [data-hover-insight]') : null;
        if (trigger) { hideMapPopover(); }
    });

    // Delegated click handler (zero inline handlers — strict nonce CSP compliant)
    document.addEventListener('click', (e) => {
        const insidePicker = e.target && e.target.closest ? e.target.closest('.run-picker-wrap') : null;
        if (ui.runPickerOpen && !insidePicker) {
            ui.runPickerOpen = false;
            render();
        }
        const target = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
        if (!target || target.disabled) { return; }
        const action = target.getAttribute('data-action');
        const run = snapshot.selectedRun;

        switch (action) {
            case 'toggle-run-picker': {
                ui.runPickerOpen = !ui.runPickerOpen;
                render();
                break;
            }
            case 'choose-run': {
                const runId = target.getAttribute('data-run-id');
                ui.runPickerOpen = false;
                if (runId) {
                    ui.tagsExpanded = false;
                    ui.siblingsExpanded = false;
                    ui.mapPage = 1;
                    ui.featurePage = 1;
                    ui.failedSummaryPage = 1;
                    vscode.postMessage({ type: 'selectRun', runId });
                }
                render();
                break;
            }
            case 'reset-timeline-filters': {
                ui.timelineSearch = '';
                ui.timelineStatusFilter = 'all';
                ui.timelineSort = 'order';
                render();
                break;
            }
            case 'select-tab': {
                const tab = target.getAttribute('data-tab');
                if (tab) {
                    snapshot.selection.tab = tab;
                    vscode.postMessage({ type: 'selectTab', tab });
                    render();
                }
                break;
            }
            case 'open-regressions': {
                ui.regressionsOnly = true;
                ui.failureClusterId = 'all';
                snapshot.selection.tab = 'failures';
                vscode.postMessage({ type: 'selectTab', tab: 'failures' });
                render();
                break;
            }
            case 'toggle-regressions-only': {
                ui.regressionsOnly = !ui.regressionsOnly;
                ui.failureClusterId = 'all';
                render();
                break;
            }
            case 'failure-cluster': {
                ui.failureClusterId = target.getAttribute('data-cluster-id') || 'all';
                ui.regressionsOnly = false;
                render();
                break;
            }
            case 'open-failure-cluster': {
                const cid = target.getAttribute('data-cluster-id') || 'all';
                const scId = target.getAttribute('data-scenario-id') || undefined;
                ui.failureClusterId = cid;
                ui.regressionsOnly = false;
                snapshot.selection.tab = 'failures';
                if (scId) {
                    snapshot.selection.scenarioId = scId;
                }
                vscode.postMessage({ type: 'selectTab', tab: 'failures', scenarioId: scId });
                render();
                break;
            }
            case 'toggle-section': {
                const sec = target.getAttribute('data-section');
                if (sec && Object.prototype.hasOwnProperty.call(ui.collapsedSections, sec)) {
                    ui.collapsedSections[sec] = !ui.collapsedSections[sec];
                    hideMapPopover();
                    render();
                }
                break;
            }
            case 'filter-by-feature': {
                const fname = target.getAttribute('data-feature-name') || '';
                ui.mapSearch = (ui.mapSearch === fname) ? '' : fname;
                ui.mapTagFilter = '';
                ui.mapFilter = 'all';
                ui.mapPage = 1;
                render();
                break;
            }
            case 'toggle-map-tag': {
                const tag = target.getAttribute('data-tag') || '';
                ui.mapTagFilter = (ui.mapTagFilter === tag) ? '' : tag;
                ui.mapPage = 1;
                render();
                break;
            }
            case 'toggle-tags-expand': {
                ui.tagsExpanded = !ui.tagsExpanded;
                render();
                break;
            }
            case 'toggle-siblings-expand': {
                ui.siblingsExpanded = !ui.siblingsExpanded;
                render();
                break;
            }
            case 'reset-map-filters': {
                ui.mapFilter = 'all';
                ui.mapSearch = '';
                ui.mapTagFilter = '';
                ui.mapSort = 'default';
                ui.mapPage = 1;
                render();
                break;
            }
            case 'perf-view': {
                const v = target.getAttribute('data-view');
                if (v === 'cumulative' || v === 'scenarios' || v === 'steps') {
                    ui.perfView = v;
                    render();
                }
                break;
            }
            case 'clear-map-search': {
                ui.mapSearch = '';
                ui.mapPage = 1;
                render();
                break;
            }
            case 'clear-failure-search': {
                ui.failureSearch = '';
                render();
                break;
            }
            case 'clear-timeline-search': {
                ui.timelineSearch = '';
                render();
                break;
            }
            case 'timeline-jump-slowest': {
                const scId = target.getAttribute('data-scenario-id');
                if (scId) {
                    ui.timelineSearch = '';
                    ui.timelineStatusFilter = 'all';
                    snapshot.selection.scenarioId = scId;
                    ui.selectedStepId = null;
                    vscode.postMessage({ type: 'selectScenario', scenarioId: scId, tab: 'timeline' });
                    render();
                }
                break;
            }
            case 'toggle-clusters-expand': {
                ui.clustersExpanded = !ui.clustersExpanded;
                render();
                break;
            }
            case 'toggle-output': {
                const next = !snapshot.selection.showOutput;
                snapshot.selection.showOutput = next;
                vscode.postMessage({ type: 'toggleOutput', showOutput: next });
                render();
                break;
            }
            case 'open-testing-view':
                vscode.postMessage({ type: 'openTestingView' });
                break;
            case 'open-execution-sidebar':
                vscode.postMessage({ type: 'openExecutionSidebar' });
                break;
            case 'open-native-output':
                vscode.postMessage({ type: 'openNativeOutput' });
                break;
            case 'export-markdown': {
                const runId = target.getAttribute('data-run-id');
                if (runId) {
                    flashCopiedButton(target);
                    vscode.postMessage({ type: 'exportMarkdown', runId });
                }
                break;
            }
            case 'rerun-failed': {
                const runId = target.getAttribute('data-run-id');
                if (runId) {
                    vscode.postMessage({ type: 'rerunFailed', runId });
                }
                break;
            }
            case 'rerun-run': {
                const runId = target.getAttribute('data-run-id');
                if (runId) {
                    vscode.postMessage({ type: 'rerunRun', runId });
                }
                break;
            }
            case 'map-filter':
                ui.mapFilter = target.getAttribute('data-filter') || 'all';
                ui.mapPage = 1;
                render();
                break;
            case 'toggle-map-filter': {
                const nextFilter = target.getAttribute('data-filter') || 'all';
                ui.mapFilter = (ui.mapFilter === nextFilter) ? 'all' : nextFilter;
                ui.mapPage = 1;
                render();
                break;
            }
            case 'set-map-view': {
                const mode = target.getAttribute('data-view');
                if (mode === 'list' || mode === 'grid' || mode === 'features') {
                    ui.mapViewMode = mode;
                    ui.mapPage = 1;
                    render();
                }
                break;
            }
            case 'set-failed-summary-view': {
                const mode = target.getAttribute('data-view');
                if (mode === 'grouped' || mode === 'scenarios') {
                    ui.failedSummaryView = mode;
                    ui.failedSummaryPage = 1;
                    render();
                }
                break;
            }
            case 'map-page': {
                const p = parseInt(target.getAttribute('data-page') || '1', 10);
                if (Number.isFinite(p) && p >= 1) {
                    ui.mapPage = p;
                    render();
                }
                break;
            }
            case 'feature-page': {
                const p = parseInt(target.getAttribute('data-page') || '1', 10);
                if (Number.isFinite(p) && p >= 1) {
                    ui.featurePage = p;
                    render();
                }
                break;
            }
            case 'failed-summary-page': {
                const p = parseInt(target.getAttribute('data-page') || '1', 10);
                if (Number.isFinite(p) && p >= 1) {
                    ui.failedSummaryPage = p;
                    render();
                }
                break;
            }
            case 'inspect-scenario': {
                const scId = target.getAttribute('data-scenario-id');
                const failed = target.getAttribute('data-failed') === '1';
                if (scId) {
                    const nextTab = failed ? 'failures' : 'timeline';
                    snapshot.selection.scenarioId = scId;
                    snapshot.selection.tab = nextTab;
                    ui.selectedStepId = null;
                    vscode.postMessage({ type: 'selectScenario', scenarioId: scId, tab: nextTab });
                    render();
                }
                break;
            }
            case 'open-timeline-scenario': {
                const scId = target.getAttribute('data-scenario-id');
                const stepId = target.getAttribute('data-step-id');
                if (scId) {
                    snapshot.selection.scenarioId = scId;
                    snapshot.selection.tab = 'timeline';
                    ui.selectedStepId = stepId || null;
                    vscode.postMessage({ type: 'selectScenario', scenarioId: scId, tab: 'timeline', stepId: stepId || undefined });
                    render();
                }
                break;
            }
            case 'open-failure-scenario': {
                const scId = target.getAttribute('data-scenario-id');
                if (scId) {
                    snapshot.selection.scenarioId = scId;
                    snapshot.selection.tab = 'failures';
                    vscode.postMessage({ type: 'selectScenario', scenarioId: scId, tab: 'failures' });
                    render();
                }
                break;
            }
            case 'select-step': {
                const stepId = target.getAttribute('data-step-id');
                if (stepId) {
                    ui.selectedStepId = stepId;
                    if (snapshot.selection.scenarioId) {
                        vscode.postMessage({ type: 'selectScenario', scenarioId: snapshot.selection.scenarioId, tab: 'timeline', stepId });
                    }
                    render();
                }
                break;
            }
            case 'timeline-prev':
            case 'timeline-next': {
                if (!run) { break; }
                const list = getFilteredTimelineScenarios(run);
                if (!list.length) { break; }
                const explicitIdx = list.findIndex(s => s.id === snapshot.selection.scenarioId);
                const fallbackSc = explicitIdx >= 0 ? list[explicitIdx] : pickBestDefaultTimelineScenario(list);
                const curIdx = fallbackSc ? list.findIndex(s => s.id === fallbackSc.id) : 0;
                const nextIdx = action === 'timeline-prev' ? curIdx - 1 : curIdx + 1;
                if (nextIdx >= 0 && nextIdx < list.length) {
                    snapshot.selection.scenarioId = list[nextIdx].id;
                    ui.selectedStepId = null;
                    vscode.postMessage({ type: 'selectScenario', scenarioId: list[nextIdx].id, tab: 'timeline' });
                    render();
                }
                break;
            }
            case 'failure-prev':
            case 'failure-next': {
                if (!run) { break; }
                const failedList = getFilteredFailures(run);
                if (!failedList.length) { break; }
                const explicitIdx = failedList.findIndex(s => s.id === snapshot.selection.scenarioId);
                const curIdx = explicitIdx >= 0 ? explicitIdx : 0;
                const nextIdx = action === 'failure-prev' ? curIdx - 1 : curIdx + 1;
                if (nextIdx >= 0 && nextIdx < failedList.length) {
                    snapshot.selection.scenarioId = failedList[nextIdx].id;
                    vscode.postMessage({ type: 'selectScenario', scenarioId: failedList[nextIdx].id, tab: 'failures' });
                    render();
                }
                break;
            }
            case 'open-source': {
                const uri = target.getAttribute('data-uri');
                const lineAttr = target.getAttribute('data-line');
                const line = lineAttr ? parseInt(lineAttr, 10) : undefined;
                if (uri) {
                    vscode.postMessage({ type: 'openSource', uri, line: Number.isFinite(line) ? line : undefined });
                }
                break;
            }
            case 'open-step-impl': {
                const runId = target.getAttribute('data-run-id');
                const scenarioId = target.getAttribute('data-scenario-id');
                const stepId = target.getAttribute('data-step-id');
                if (runId && scenarioId && stepId) {
                    vscode.postMessage({ type: 'openStepImplementation', runId, scenarioId, stepId });
                }
                break;
            }
            case 'copy-text': {
                const text = target.getAttribute('data-text') || '';
                const label = target.getAttribute('data-label') || 'Text';
                flashCopiedButton(target);
                vscode.postMessage({ type: 'copyText', text, label });
                break;
            }
            case 'rerun-scenario': {
                const runId = target.getAttribute('data-run-id');
                const scenarioId = target.getAttribute('data-scenario-id');
                if (runId && scenarioId) {
                    vscode.postMessage({ type: 'rerunScenario', runId, scenarioId });
                }
                break;
            }
            case 'debug-scenario': {
                const runId = target.getAttribute('data-run-id');
                const scenarioId = target.getAttribute('data-scenario-id');
                if (runId && scenarioId) {
                    vscode.postMessage({ type: 'debugScenario', runId, scenarioId });
                }
                break;
            }
            case 'output-scope': {
                const scope = target.getAttribute('data-scope');
                if (scope === 'run' || scope === 'scenario') {
                    ui.outputScope = scope;
                    render();
                }
                break;
            }
        }
    });

    document.addEventListener('change', (e) => {
        const target = e.target;
        if (!target || !target.getAttribute) { return; }
        const action = target.getAttribute('data-action');
        if (action === 'select-run') {
            ui.selectedStepId = null;
            ui.failureClusterId = 'all';
            ui.regressionsOnly = false;
            vscode.postMessage({ type: 'selectRun', runId: target.value });
        } else if (action === 'select-compare-run') {
            vscode.postMessage({ type: 'selectCompareRun', compareRunId: target.value });
        } else if (action === 'select-timeline-scenario') {
            if (target.value) {
                snapshot.selection.scenarioId = target.value;
                ui.selectedStepId = null;
                vscode.postMessage({ type: 'selectScenario', scenarioId: target.value, tab: 'timeline' });
                render();
            }
        } else if (action === 'timeline-status-filter') {
            ui.timelineStatusFilter = target.value || 'all';
            render();
        } else if (action === 'timeline-sort') {
            const v = target.value || 'order';
            if (v === 'order' || v === 'slowest' || v === 'failures' || v === 'name') {
                ui.timelineSort = v;
                render();
            }
        } else if (action === 'map-page-size') {
            const sz = parseInt(target.value || '20', 10);
            const vKey = target.getAttribute('data-view') || 'list';
            if (Number.isFinite(sz) && sz > 0 && (vKey === 'list' || vKey === 'grid' || vKey === 'features')) {
                ui.mapPageSize[vKey] = sz;
                ui.mapPage = 1;
                render();
            }
        } else if (action === 'map-sort') {
            const v = target.value || 'default';
            if (v === 'default' || v === 'slowest' || v === 'failures' || v === 'name') {
                ui.mapSort = v;
                ui.mapPage = 1;
                render();
            }
        } else if (action === 'feature-sort') {
            const v = target.value || 'default';
            if (v === 'default' || v === 'failures' || v === 'slowest' || v === 'passRate' || v === 'name') {
                ui.featureSort = v;
                ui.featurePage = 1;
                render();
            }
        }
    });

    document.addEventListener('input', (e) => {
        const target = e.target;
        if (!target || !target.getAttribute) { return; }
        const action = target.getAttribute('data-action');
        if (action === 'map-search') {
            ui.mapSearch = target.value || '';
            ui.mapPage = 1;
            render();
        } else if (action === 'timeline-search') {
            ui.timelineSearch = target.value || '';
            render();
        } else if (action === 'failure-search') {
            ui.failureSearch = target.value || '';
            render();
        } else if (action === 'output-search') {
            ui.outputSearch = target.value || '';
            render();
        }
    });

    // Keyboard shortcuts (1/2/3 tabs, / focus search, ArrowLeft/ArrowRight on segmented control)
    document.addEventListener('keydown', (e) => {
        const target = e.target;
        const tag = target && target.tagName ? target.tagName.toLowerCase() : '';
        const isTyping = tag === 'input' || tag === 'textarea' || tag === 'select';

        if (e.key === 'Escape' && ui.runPickerOpen) {
            ui.runPickerOpen = false;
            render();
            return;
        }
        if (!isTyping && !e.ctrlKey && !e.metaKey && !e.altKey) {
            if (e.key === '1' || e.key === '2' || e.key === '3') {
                const map = { '1': 'overview', '2': 'timeline', '3': 'failures' };
                const nextTab = map[e.key];
                snapshot.selection.tab = nextTab;
                vscode.postMessage({ type: 'selectTab', tab: nextTab });
                render();
                return;
            }
            if (e.key === '/') {
                const searchEl = document.querySelector('.main-content input[type="search"]');
                if (searchEl) {
                    e.preventDefault();
                    searchEl.focus();
                }
                return;
            }
            if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && snapshot.selection.tab === 'failures' && snapshot.selectedRun) {
                const failedList = getFilteredFailures(snapshot.selectedRun);
                if (failedList.length > 1) {
                    e.preventDefault();
                    const curIdx = Math.max(0, failedList.findIndex(s => s.id === snapshot.selection.scenarioId));
                    const nextIdx = e.key === 'ArrowDown'
                        ? Math.min(failedList.length - 1, curIdx + 1)
                        : Math.max(0, curIdx - 1);
                    if (nextIdx !== curIdx) {
                        snapshot.selection.scenarioId = failedList[nextIdx].id;
                        vscode.postMessage({ type: 'selectScenario', scenarioId: failedList[nextIdx].id, tab: 'failures' });
                        render();
                    }
                    return;
                }
            }
            if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && snapshot.selection.tab === 'timeline' && snapshot.selectedRun) {
                const sc = getSelectedScenario(snapshot.selectedRun, false);
                if (sc && sc.steps && sc.steps.length > 1) {
                    e.preventDefault();
                    const curIdx = Math.max(0, sc.steps.findIndex(s => s.id === ui.selectedStepId));
                    const nextIdx = e.key === 'ArrowDown'
                        ? Math.min(sc.steps.length - 1, curIdx + 1)
                        : Math.max(0, curIdx - 1);
                    if (nextIdx !== curIdx) {
                        ui.selectedStepId = sc.steps[nextIdx].id;
                        render();
                    }
                    return;
                }
            }
        }

        if (!target || target.getAttribute('role') !== 'tab') { return; }
        const order = ['overview', 'timeline', 'failures'];
        const current = target.getAttribute('data-tab');
        const idx = order.indexOf(current);
        if (idx === -1) { return; }
        if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
            e.preventDefault();
            const nextIdx = e.key === 'ArrowRight' ? (idx + 1) % order.length : (idx - 1 + order.length) % order.length;
            const nextTab = order[nextIdx];
            snapshot.selection.tab = nextTab;
            vscode.postMessage({ type: 'selectTab', tab: nextTab });
            render();
            const nextBtn = document.getElementById('tab-' + nextTab);
            if (nextBtn) { nextBtn.focus(); }
        }
    });

    window.addEventListener('message', (event) => {
        const msg = event.data;
        if (!msg || typeof msg !== 'object') { return; }
        if (msg.type === 'snapshot' && msg.payload) {
            const prevRunId = snapshot && snapshot.selectedRun ? snapshot.selectedRun.id : null;
            snapshot = msg.payload;
            const nextRunId = snapshot && snapshot.selectedRun ? snapshot.selectedRun.id : null;
            if (prevRunId !== nextRunId && snapshot.selection) {
                ui.selectedStepId = snapshot.selection.stepId || null;
            } else if (snapshot.selection && snapshot.selection.stepId && !ui.selectedStepId) {
                ui.selectedStepId = snapshot.selection.stepId;
            }
            render();
        }
    });

    window.addEventListener('unload', () => {
        if (liveClockInterval) {
            clearInterval(liveClockInterval);
            liveClockInterval = null;
        }
    });

    render();
    vscode.postMessage({ type: 'ready' });
})();
</script>
</body>
</html>`;
}

/**
 * Manages the single shared Gherkin Execution Inspector WebviewPanel,
 * synchronizing live execution state, sidebar selection, source navigation,
 * lazy step definition resolution, batch rerun, Markdown export, and rerun/debug reuse.
 */
export class ExecutionInspectorController implements vscode.Disposable {
    private panel: vscode.WebviewPanel | undefined;
    private panelDisposables: vscode.Disposable[] = [];
    private readonly disposables: vscode.Disposable[] = [];
    private updateTimer: ReturnType<typeof setTimeout> | undefined;
    private readonly throttleMs: number;
    private compareRunId: string | undefined;
    private dismissedRunId: string | undefined;
    private uiState: InspectorUiState = createDefaultInspectorUiState();
    private disposed = false;

    constructor(
        private readonly store: ExecutionResultStore,
        private readonly symbolCache: SymbolCache,
        private readonly runner: ExecutionTargetRunner,
        throttleMs: number = 100,
        private readonly sidebarVisibility?: ExecutionSidebarVisibilitySource
    ) {
        this.throttleMs = throttleMs;
        this.disposables.push(
            this.store.onDidChange(() => this.scheduleUpdate()),
            this.store.onDidChangeSelection(() => this.pushUpdateImmediate())
        );
        if (this.sidebarVisibility) {
            this.disposables.push(
                this.sidebarVisibility.onDidChangeVisibility((visible) => {
                    if (visible && !this.panel) {
                        const activeRunKey = this.store.getSelectedRun()?.id ?? '__empty__';
                        if (this.dismissedRunId !== activeRunKey) {
                            this.open({ tab: this.store.getSelection().tab || 'overview' });
                            return;
                        }
                    }
                    this.pushUpdateImmediate();
                })
            );
        }
    }

    public open(options?: {
        runId?: string;
        tab?: InspectorTab;
        scenarioId?: string;
        stepId?: string;
        showOutput?: boolean;
        viewColumn?: vscode.ViewColumn;
    }): void {
        if (this.disposed) {
            return;
        }
        this.dismissedRunId = undefined;
        if (options?.runId !== undefined) {
            const selectedOk = this.store.selectRun(options.runId, options.scenarioId, options.stepId);
            if (!selectedOk) {
                const latest = this.store.getLatestRun();
                this.store.selectRun(latest?.id);
                vscode.window.showInformationMessage(
                    latest
                        ? `Selected execution run was evicted from history; showing Run #${latest.sequenceNumber}.`
                        : 'Selected execution run is no longer in history.'
                );
            }
        } else if (options?.scenarioId !== undefined) {
            this.store.selectScenario(options.scenarioId, options.tab, options.stepId);
        }
        if (options?.tab !== undefined) {
            this.store.selectTab(options.tab, options.scenarioId, options.stepId);
        }
        if (options?.showOutput !== undefined) {
            this.store.setShowOutput(options.showOutput);
        }
        const activeStep = this.store.getSelection().stepId;
        if (activeStep !== undefined) {
            this.uiState.selectedStepId = activeStep;
        }

        if (this.panel) {
            this.panel.reveal(options?.viewColumn ?? this.panel.viewColumn ?? vscode.ViewColumn.Active);
            this.pushUpdateImmediate();
            return;
        }

        const panel = vscode.window.createWebviewPanel(
            'gherkinExecutionInspector',
            'Gherkin Execution Inspector',
            options?.viewColumn ?? vscode.ViewColumn.Active,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: []
            }
        );

        this.panel = panel;
        const nonce = crypto.randomBytes(16).toString('hex');
        const cspSource = panel.webview.cspSource || '';
        const initialSnapshot = this.buildSnapshotForPanel();
        panel.webview.html = getExecutionInspectorHtml({ nonce, cspSource, initialSnapshot });

        this.panelDisposables.push(
            panel.onDidDispose(() => {
                if (!this.disposed) {
                    this.dismissedRunId = this.store.getSelectedRun()?.id ?? '__empty__';
                }
                this.cleanupPanel();
            }),
            panel.webview.onDidReceiveMessage((raw) => {
                void this.handleWebviewMessage(raw);
            })
        );
    }

    public isOpen(): boolean {
        return this.panel !== undefined;
    }

    public getUiState(): InspectorUiState {
        return { ...this.uiState };
    }

    private buildSnapshotForPanel(): InspectorSnapshot {
        if (this.compareRunId && !this.store.getRun(this.compareRunId)) {
            this.compareRunId = undefined;
        }
        return buildInspectorSnapshot(
            this.store,
            this.compareRunId,
            this.sidebarVisibility ? this.sidebarVisibility.isVisible() : true,
            this.uiState
        );
    }

    public dispose(): void {
        this.disposed = true;
        if (this.updateTimer) {
            clearTimeout(this.updateTimer);
            this.updateTimer = undefined;
        }
        const activePanel = this.panel;
        this.cleanupPanel();
        if (activePanel) {
            try {
                activePanel.dispose();
            } catch {
                // Ignore
            }
        }
        while (this.disposables.length > 0) {
            const d = this.disposables.pop();
            try {
                d?.dispose();
            } catch {
                // Ignore
            }
        }
    }

    private cleanupPanel(): void {
        if (this.updateTimer) {
            clearTimeout(this.updateTimer);
            this.updateTimer = undefined;
        }
        this.panel = undefined;
        while (this.panelDisposables.length > 0) {
            const d = this.panelDisposables.pop();
            try {
                d?.dispose();
            } catch {
                // Ignore
            }
        }
    }

    private scheduleUpdate(): void {
        if (!this.panel || this.updateTimer) {
            return;
        }
        this.updateTimer = setTimeout(() => {
            this.updateTimer = undefined;
            this.pushUpdateImmediate();
        }, this.throttleMs);
    }

    private pushUpdateImmediate(): void {
        if (!this.panel) {
            return;
        }
        if (this.updateTimer) {
            clearTimeout(this.updateTimer);
            this.updateTimer = undefined;
        }
        const payload = this.buildSnapshotForPanel();
        void this.panel.webview.postMessage({ type: 'snapshot', payload });
    }

    public async handleWebviewMessage(raw: unknown): Promise<void> {
        const msg = validateInspectorMessage(raw);
        if (!msg) {
            return;
        }

        switch (msg.type) {
            case 'ready':
                this.pushUpdateImmediate();
                return;

            case 'selectRun': {
                this.compareRunId = undefined;
                const ok = this.store.selectRun(msg.runId);
                if (!ok) {
                    const latest = this.store.getLatestRun();
                    this.store.selectRun(latest?.id);
                    vscode.window.showInformationMessage(
                        latest
                            ? `Selected execution run was evicted from history; showing Run #${latest.sequenceNumber}.`
                            : 'Selected execution run is no longer in history.'
                    );
                }
                this.uiState.selectedStepId = this.store.getSelection().stepId;
                this.pushUpdateImmediate();
                return;
            }

            case 'selectCompareRun':
                this.compareRunId = msg.compareRunId && this.store.getRun(msg.compareRunId)
                    ? msg.compareRunId
                    : undefined;
                this.pushUpdateImmediate();
                return;

            case 'selectTab':
                this.store.selectTab(msg.tab, msg.scenarioId, msg.stepId);
                return;

            case 'selectScenario':
                this.store.selectScenario(msg.scenarioId, msg.tab, msg.stepId);
                this.uiState.selectedStepId = this.store.getSelection().stepId;
                return;

            case 'syncUiState':
                this.uiState = {
                    ...this.uiState,
                    ...msg.uiState
                };
                return;

            case 'toggleOutput':
                this.store.setShowOutput(msg.showOutput);
                return;

            case 'openTestingView':
                await vscode.commands.executeCommand('workbench.view.testing.focus');
                return;

            case 'openExecutionSidebar':
                await vscode.commands.executeCommand('workbench.view.extension.gherkinExecution');
                return;

            case 'openNativeOutput':
                await vscode.commands.executeCommand('testing.showMostRecentOutput');
                return;

            case 'copyText':
                await vscode.env.clipboard.writeText(msg.text);
                vscode.window.showInformationMessage(`${msg.label || 'Text'} copied to clipboard.`);
                return;

            case 'exportMarkdown': {
                const run = this.store.getRun(msg.runId);
                if (!run) {
                    return;
                }
                const prev = this.store.getPreviousCompletedRun(run.id);
                const delta = computeRunComparisonDelta(run, prev);
                const markdown = formatExecutionSummaryMarkdown(run, delta);
                await vscode.env.clipboard.writeText(markdown);
                vscode.window.showInformationMessage(`Execution summary for Run #${run.sequenceNumber} copied as Markdown.`);
                return;
            }

            case 'openSource': {
                const selectedRun = this.store.getSelectedRun();
                if (selectedRun && !selectedRun.capabilities.sourceNavigation) {
                    vscode.window.showInformationMessage('Source navigation is not supported for this framework.');
                    return;
                }
                await this.openSourceUri(msg.uri, msg.line);
                return;
            }

            case 'openStepImplementation': {
                const run = this.store.getRun(msg.runId);
                const scenario = run?.scenarios.find(s => s.id === msg.scenarioId);
                const step = scenario?.steps.find(s => s.id === msg.stepId);
                if (!run || !scenario || !step) {
                    return;
                }
                if (!run.capabilities.sourceNavigation) {
                    vscode.window.showInformationMessage('Source navigation is not supported for this framework.');
                    return;
                }
                const isTerminal = isTerminalRunStatus(run.status);
                const staleOrDeleted = isTerminal && this.isScenarioSourceStaleOrDeleted(run, scenario);
                let loc = step.implementationLocation;
                if (!loc && !step.isHook && !staleOrDeleted) {
                    loc = await this.resolveStepImplementation(step, scenario, isTerminal);
                    if (loc) {
                        this.store.setStepImplementationLocation(run.id, scenario.id, step.id, loc);
                        this.pushUpdateImmediate();
                    }
                }
                if (loc) {
                    await this.openSourceUri(loc.uri, loc.line);
                } else if (staleOrDeleted) {
                    vscode.window.showInformationMessage('Source feature file changed or was deleted after this run; step implementation cannot be reconstructed from edited files.');
                } else {
                    vscode.window.showInformationMessage('Step implementation could not be uniquely resolved.');
                }
                return;
            }

            case 'resolveStepImpl': {
                const run = this.store.getRun(msg.runId);
                const scenario = run?.scenarios.find(s => s.id === msg.scenarioId);
                const step = scenario?.steps.find(s => s.id === msg.stepId);
                if (!run || !scenario || !step || !run.capabilities.sourceNavigation || step.implementationLocation || step.isHook) {
                    return;
                }
                const isTerminal = isTerminalRunStatus(run.status);
                if (isTerminal && this.isScenarioSourceStaleOrDeleted(run, scenario)) {
                    return; // Never reconstruct historical step locations from modified/deleted feature files
                }
                const resolved = await this.resolveStepImplementation(step, scenario, isTerminal);
                if (resolved) {
                    this.store.setStepImplementationLocation(run.id, scenario.id, step.id, resolved);
                    this.pushUpdateImmediate();
                }
                return;
            }

            case 'rerunFailed': {
                if (!vscode.workspace.isTrusted) {
                    vscode.window.showWarningMessage('Test execution disabled in untrusted workspace.');
                    return;
                }
                const run = this.store.getRun(msg.runId);
                if (!run) {
                    vscode.window.showWarningMessage('Selected execution run is no longer in history.');
                    return;
                }
                const targets: Array<{ uri: vscode.Uri; line?: number }> = [];
                let unsupportedOutlineRows = 0;
                for (const sc of run.scenarios) {
                    if (!isFailureStatus(sc.status) || !sc.featureUri) {
                        continue;
                    }
                    if (sc.isOutlineExample && !run.capabilities.outlineExampleGranularity) {
                        unsupportedOutlineRows++;
                        continue;
                    }
                    const uri = isAllowedOpenFileUri(sc.featureUri);
                    if (uri) {
                        targets.push({ uri, line: sc.line });
                    }
                }
                if (targets.length === 0) {
                    if (unsupportedOutlineRows > 0) {
                        vscode.window.showWarningMessage('Precise Scenario Outline example rerun is not supported for this framework.');
                    } else {
                        vscode.window.showWarningMessage('No failed scenarios with resolvable source locations to rerun.');
                    }
                    return;
                }
                if (typeof this.runner.rerunTargets === 'function') {
                    const res = await this.runner.rerunTargets(targets);
                    if (!res.executed && res.reason) {
                        vscode.window.showWarningMessage(res.reason);
                    } else if (res.executed && res.skippedCount > 0) {
                        vscode.window.showWarningMessage(
                            `Reran ${res.resolvedCount} failed scenario(s); skipped ${res.skippedCount} whose source location is no longer available.`
                        );
                    }
                } else {
                    for (const t of targets) {
                        await this.runner.rerunTarget(t.uri, t.line);
                    }
                }
                return;
            }

            case 'rerunRun': {
                if (!vscode.workspace.isTrusted) {
                    vscode.window.showWarningMessage('Test execution disabled in untrusted workspace.');
                    return;
                }
                const run = this.store.getRun(msg.runId);
                if (!run) {
                    vscode.window.showWarningMessage('Selected execution run is no longer in history.');
                    return;
                }
                if (typeof this.runner.rerunRun === 'function') {
                    const res = await this.runner.rerunRun(run.id);
                    if (res.executed) {
                        return;
                    }
                    // Only fall back to per-scenario target resolution when origin metadata was evicted
                    // from retention; surface deleted/stale/untrusted reasons directly instead of broadening.
                    if (res.reason && !res.reason.includes('no longer retained')) {
                        vscode.window.showWarningMessage(res.reason);
                        return;
                    }
                }
                const targets: Array<{ uri: vscode.Uri; line?: number }> = [];
                let unsupportedOutlineRows = 0;
                for (const sc of run.scenarios) {
                    if (!sc.featureUri) {
                        continue;
                    }
                    if (sc.isOutlineExample && !run.capabilities.outlineExampleGranularity) {
                        unsupportedOutlineRows++;
                        continue;
                    }
                    const uri = isAllowedOpenFileUri(sc.featureUri);
                    if (uri) {
                        targets.push({ uri, line: sc.line });
                    }
                }
                if (targets.length === 0) {
                    if (unsupportedOutlineRows > 0) {
                        vscode.window.showWarningMessage('Precise Scenario Outline example rerun is not supported for this framework.');
                    } else {
                        vscode.window.showWarningMessage('No scenarios with resolvable source locations to rerun.');
                    }
                    return;
                }
                if (typeof this.runner.rerunTargets === 'function') {
                    const res = await this.runner.rerunTargets(targets);
                    if (!res.executed && res.reason) {
                        vscode.window.showWarningMessage(res.reason);
                    } else if (res.executed && res.skippedCount > 0) {
                        vscode.window.showWarningMessage(
                            `Reran ${res.resolvedCount} scenario(s); skipped ${res.skippedCount} whose source location is no longer available.`
                        );
                    }
                } else {
                    for (const t of targets) {
                        await this.runner.rerunTarget(t.uri, t.line);
                    }
                }
                return;
            }

            case 'rerunScenario':
            case 'debugScenario': {
                if (!vscode.workspace.isTrusted) {
                    vscode.window.showWarningMessage('Test execution disabled in untrusted workspace.');
                    return;
                }
                const run = this.store.getRun(msg.runId);
                const scenario = run?.scenarios.find(s => s.id === msg.scenarioId);
                if (!run || !scenario || !scenario.featureUri) {
                    vscode.window.showWarningMessage('Target scenario source location is unavailable.');
                    return;
                }
                if (scenario.isOutlineExample && !run.capabilities.outlineExampleGranularity) {
                    vscode.window.showWarningMessage('Precise Scenario Outline example execution is not supported for this framework.');
                    return;
                }
                if (msg.type === 'debugScenario' && !run.capabilities.debugging) {
                    vscode.window.showWarningMessage('Debugging is not supported for this framework.');
                    return;
                }
                const uri = isAllowedOpenFileUri(scenario.featureUri);
                if (!uri) {
                    return;
                }
                const result = msg.type === 'rerunScenario'
                    ? await this.runner.rerunTarget(uri, scenario.line)
                    : await this.runner.debugTarget(uri, scenario.line);
                if (!result.executed && result.reason) {
                    vscode.window.showWarningMessage(result.reason);
                }
                return;
            }
        }
    }

    private isScenarioSourceStaleOrDeleted(run: ExecutionRun, scenario: ScenarioExecution): boolean {
        if (!scenario.featureUri || !run.sourceSnapshots) {
            return false;
        }
        const canonicalKey = normalizeCanonicalComparisonUri(scenario.featureUri);
        const recorded = run.sourceSnapshots[canonicalKey];
        if (!recorded) {
            return false;
        }
        const parsedUri = isAllowedOpenFileUri(scenario.featureUri);
        if (!parsedUri || parsedUri.scheme !== 'file') {
            return false;
        }
        try {
            if (!fs.existsSync(parsedUri.fsPath)) {
                return true;
            }
            const rawBuf = fs.readFileSync(parsedUri.fsPath);
            const liveHash = crypto.createHash('sha256').update(rawBuf).digest('hex');
            return Boolean(recorded.contentHash && recorded.contentHash !== liveHash);
        } catch {
            return false;
        }
    }

    private async openSourceUri(rawUri: string, line?: number): Promise<void> {
        const uri = isAllowedOpenFileUri(rawUri);
        if (!uri) {
            return;
        }
        if (uri.scheme === 'file' && !fs.existsSync(uri.fsPath)) {
            this.pushUpdateImmediate();
            vscode.window.showWarningMessage(
                `Source file no longer exists on disk (${path.basename(uri.fsPath)}). Historical execution results remain preserved.`
            );
            return;
        }

        const selectedRun = this.store.getSelectedRun();
        let isStaleHistorical = false;
        if (selectedRun && isTerminalRunStatus(selectedRun.status) && selectedRun.sourceSnapshots && uri.scheme === 'file') {
            const canonicalKey = normalizeCanonicalComparisonUri(uri.toString());
            const recorded = selectedRun.sourceSnapshots[canonicalKey];
            if (recorded?.contentHash) {
                try {
                    const liveHash = crypto.createHash('sha256').update(fs.readFileSync(uri.fsPath)).digest('hex');
                    isStaleHistorical = liveHash !== recorded.contentHash;
                } catch {
                    isStaleHistorical = false;
                }
            }
        }

        try {
            const doc = await vscode.workspace.openTextDocument(uri);
            const targetColumn = this.panel?.viewColumn === vscode.ViewColumn.One
                ? vscode.ViewColumn.Beside
                : vscode.ViewColumn.One;
            const editor = await vscode.window.showTextDocument(doc, {
                preview: false,
                viewColumn: targetColumn
            });
            const requestedLine = typeof line === 'number' && Number.isFinite(line) && line >= 1 ? Math.floor(line) : 1;
            const maxLine = Math.max(1, doc.lineCount);
            const clampedLine = Math.min(requestedLine, maxLine);
            const zeroLine = Math.max(0, clampedLine - 1);
            const pos = new vscode.Position(zeroLine, 0);
            editor.selection = new vscode.Selection(pos, pos);
            editor.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);

            if (requestedLine > maxLine) {
                vscode.window.showWarningMessage(
                    `Recorded line ${requestedLine} is beyond the current end of ${path.basename(uri.fsPath)} (${maxLine} line${maxLine === 1 ? '' : 's'}); navigated to line ${clampedLine}.`
                );
            } else if (isStaleHistorical && selectedRun) {
                vscode.window.showInformationMessage(
                    `${path.basename(uri.fsPath)} was edited after Run #${selectedRun.sequenceNumber}; line ${requestedLine} reflects the historical location and may have shifted.`
                );
            }
        } catch (err) {
            vscode.window.showErrorMessage(`Could not open source location: ${err}`);
        }
    }

    private async resolveStepImplementation(
        step: StepExecution,
        scenario: ScenarioExecution,
        isTerminalRun: boolean = false
    ): Promise<SourceLocationRef | undefined> {
        try {
            const semanticType = this.inferSemanticType(step.keyword);
            const matches = await this.symbolCache.getStepDefinitions(step.text, semanticType);
            if (!matches || matches.length !== 1) {
                return undefined;
            }
            const def = matches[0];
            return {
                uri: def.uri.toString(),
                line: def.decoratorRange.start.line + 1,
                displayPath: SourceLocationPresenter.formatShort(def.uri)
            };
        } catch {
            // Never re-read edited feature files to reconstruct step semantics for completed historical runs
            if (!isTerminalRun && scenario.featureUri && step.location?.line) {
                try {
                    const uri = isAllowedOpenFileUri(scenario.featureUri);
                    if (uri) {
                        const doc = await vscode.workspace.openTextDocument(uri);
                        const semantic = dialectService.resolveDocumentLineSemanticType(doc, Math.max(0, step.location.line - 1));
                        const matches = await this.symbolCache.getStepDefinitions(step.text, semantic);
                        if (matches.length === 1) {
                            return {
                                uri: matches[0].uri.toString(),
                                line: matches[0].decoratorRange.start.line + 1,
                                displayPath: SourceLocationPresenter.formatShort(matches[0].uri)
                            };
                        }
                    }
                } catch {
                    return undefined;
                }
            }
            return undefined;
        }
    }

    private inferSemanticType(keyword?: string): 'given' | 'when' | 'then' | 'step' | undefined {
        const norm = (keyword || '').trim().toLowerCase();
        if (norm === 'given' || norm === 'dado' || norm === 'soit' || norm === 'angenommen') {
            return 'given';
        }
        if (norm === 'when' || norm === 'cuando' || norm === 'quand' || norm === 'wenn') {
            return 'when';
        }
        if (norm === 'then' || norm === 'entonces' || norm === 'alors' || norm === 'dann') {
            return 'then';
        }
        return undefined;
    }
}
