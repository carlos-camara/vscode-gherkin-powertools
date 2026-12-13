import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    ExecutionError,
    ExecutionSelectionState,
    InspectorUiState,
    ScenarioSourceFreshness,
    assessHistoricalSourceFreshness,
    buildAllScenarioOutlineResults,
    cleanErrorMessageForDisplay,
    computeCumulativeStepCosts,
    computeExecutionAvailability,
    computeExecutionCounts,
    computeFailureClusters,
    computeFeatureBreakdown,
    computePerformanceSummary,
    computeRunComparisonDelta,
    computeTagBreakdown,
    extractExceptionType,
    extractStackTraceLocations,
    getExecutableLeafScenarios,
    isTerminalRunStatus,
    normalizeCanonicalComparisonUri,
    stripAnsi
} from '../models';
import { ExecutionResultStore } from '../store';
import { isAllowedOpenFileUri } from '../../statistics';
import { ResourceIdentity } from '../../utils/resourceIdentity';
import {
    InspectorErrorView,
    InspectorRunDetail,
    InspectorRunSummary,
    InspectorSnapshot,
    InspectorStackLink
} from './types';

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
