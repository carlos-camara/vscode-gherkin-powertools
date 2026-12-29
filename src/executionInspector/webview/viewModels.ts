import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { readFileBufferAsync } from '../../utils/asyncFs';
import {
    ExecutionError,
    ExecutionRun,
    ExecutionSelectionState,
    InspectorUiState,
    ScenarioOutlineResultsView,
    ScenarioSourceFreshness,
    assessHistoricalSourceFreshness,
    cleanErrorMessageForDisplay,
    computeExecutionCounts,
    computeRunAnalytics,
    computeRunDurationMs,
    extractExceptionType,
    extractSensitiveExampleValues,
    extractStackTraceLocations,
    formatRedactedExampleRowSummary,
    getExecutableLeafScenarios,
    isTerminalRunStatus,
    normalizeCanonicalComparisonUri,
    redactExampleLabel,
    redactExampleRowValues,
    redactSensitiveExampleValuesInText,
    redactSensitiveFailureText,
    stripAnsi
} from '../models';
import { ExecutionResultStore } from '../store';
import { isAllowedOpenFileUri } from '../../webview/security';
import { redactCommandLogText } from '../../pythonRuntime';
import { ResourceIdentity } from '../../utils/resourceIdentity';
import { resolvePathUnderWorkspaceUri } from '../../utils/remoteEnvironment';
import {
    InspectorErrorView,
    InspectorRunDetail,
    InspectorRunSummary,
    InspectorSnapshot,
    InspectorStackLink
} from './types';

function enrichErrorForView(
    err: ExecutionError | undefined,
    workspaceRoot?: string | vscode.Uri,
    sensitiveExampleValues?: readonly string[]
): InspectorErrorView | undefined {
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
    const isRemoteRoot = workspaceRoot instanceof vscode.Uri && workspaceRoot.scheme !== 'file';
    const workspaceRootFsPath = typeof workspaceRoot === 'string'
        ? workspaceRoot
        : (workspaceRoot && workspaceRoot.scheme === 'file' ? workspaceRoot.fsPath : undefined);
    for (const loc of rawLocations) {
        try {
            const isWinAbs = /^[A-Za-z]:[\\/]/.test(loc.filePath);
            const isAbs = isWinAbs || path.isAbsolute(loc.filePath) || loc.filePath.startsWith('/');
            const resolvedPath = isAbs
                ? loc.filePath
                : (workspaceRootFsPath
                    ? path.resolve(workspaceRootFsPath, loc.filePath)
                    : (isRemoteRoot
                        ? path.posix.resolve(workspaceRoot.path || '/', loc.filePath.replace(/\\/g, '/'))
                        : loc.filePath));
            if (!isAbs && !isRemoteRoot && !path.isAbsolute(resolvedPath)) {
                continue;
            }
            const uri = resolvePathUnderWorkspaceUri(loc.filePath, workspaceRoot);
            if (!uri || !isAllowedOpenFileUri(uri)) {
                continue;
            }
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
    const safeExplicitLocation = err.location && isAllowedOpenFileUri(err.location.uri)
        ? err.location
        : undefined;
    const inferredLocation = safeExplicitLocation || (stackLinks.length > 0
        ? { uri: stackLinks[0].uri, line: stackLinks[0].line, displayPath: stackLinks[0].displayPath }
        : undefined);
    const inferredExceptionType = err.exceptionType || extractExceptionType(cleanMsg) || (cleanStack ? extractExceptionType(cleanStack) : undefined);
    const applyRedaction = (text: string): string =>
        sensitiveExampleValues && sensitiveExampleValues.length > 0
            ? redactSensitiveExampleValuesInText(redactCommandLogText(text), sensitiveExampleValues)
            : redactCommandLogText(text);
    return {
        ...err,
        message: cleanErrorMessageForDisplay(applyRedaction(cleanMsg)),
        stackTrace: cleanStack ? applyRedaction(cleanStack) : undefined,
        expected: err.expected !== undefined ? applyRedaction(err.expected) : undefined,
        actual: err.actual !== undefined ? applyRedaction(err.actual) : undefined,
        exceptionType: inferredExceptionType,
        location: inferredLocation,
        stackLinks
    };
}

/**
 * Resolves and normalizes an `ExecutionSelectionState` against a concrete run's
 * executable leaf scenarios so full snapshots and incremental `selection_patch`
 * messages always agree on `runId`, `scenarioId`, `exampleId`, and `stepId`.
 */
export function resolveSelectionForRun(
    selection: ExecutionSelectionState,
    run?: Pick<ExecutionRun, 'id' | 'scenarios'>
): ExecutionSelectionState {
    const resolvedSelection: ExecutionSelectionState = {
        ...selection,
        runId: run?.id
    };
    if (run && resolvedSelection.scenarioId) {
        const leafScenarios = getExecutableLeafScenarios(run);
        const matchedSc = leafScenarios.find(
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
    } else if (!run) {
        resolvedSelection.scenarioId = undefined;
        resolvedSelection.exampleId = undefined;
        resolvedSelection.stepId = undefined;
    }
    return resolvedSelection;
}

export interface SourceFileLiveProbe {
    readonly exists: boolean;
    readonly contentHash?: string;
}

/**
 * Asynchronously probes local source `.feature` files referenced by `run` without
 * blocking the Extension Host event loop. Open dirty documents are hashed in-memory;
 * clean/closed local files are read via `readFileBufferAsync` (`fs.promises.readFile`).
 */
export async function probeRunSourceFilesAsync(
    run: ExecutionRun | undefined
): Promise<Map<string, SourceFileLiveProbe>> {
    const probes = new Map<string, SourceFileLiveProbe>();
    if (!run) {
        return probes;
    }
    const leafScenarios = getExecutableLeafScenarios(run);
    const seenKeys = new Set<string>();
    const tasks: Array<Promise<void>> = [];

    for (const sc of leafScenarios) {
        if (!sc.featureUri) {
            continue;
        }
        const canonicalKey = normalizeCanonicalComparisonUri(sc.featureUri);
        if (!canonicalKey || seenKeys.has(canonicalKey)) {
            continue;
        }
        seenKeys.add(canonicalKey);

        const parsedUri = isAllowedOpenFileUri(sc.featureUri);
        if (!parsedUri || parsedUri.scheme !== 'file') {
            continue;
        }
        const docCanonical = ResourceIdentity.getCanonicalUriString(parsedUri);
        const openDoc = vscode.workspace.textDocuments.find(
            d => ResourceIdentity.getCanonicalUriString(d.uri) === docCanonical
        );
        if (openDoc && openDoc.isDirty) {
            probes.set(canonicalKey, {
                exists: true,
                contentHash: crypto.createHash('sha256').update(openDoc.getText(), 'utf8').digest('hex')
            });
            continue;
        }

        tasks.push((async () => {
            const readRes = await readFileBufferAsync(parsedUri.fsPath);
            if (readRes.ok) {
                probes.set(canonicalKey, {
                    exists: true,
                    contentHash: crypto.createHash('sha256').update(readRes.value).digest('hex')
                });
            } else if (readRes.kind === 'missing') {
                probes.set(canonicalKey, { exists: false });
            }
        })());
    }

    if (tasks.length > 0) {
        await Promise.all(tasks);
    }
    return probes;
}

/**
 * Projects the framework-independent `ExecutionResultStore` into a clean,
 * serializable snapshot consumed by the Execution Inspector webview.
 */
export function buildInspectorSnapshot(
    store: ExecutionResultStore,
    compareRunId?: string,
    isExecutionSidebarVisible: boolean = true,
    uiState?: InspectorUiState,
    nowMs: number = Date.now(),
    precomputedSourceProbes?: ReadonlyMap<string, SourceFileLiveProbe>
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
            name: redactCommandLogText(run.name),
            framework: run.framework,
            mode: run.mode,
            workspaceId: run.workspaceId,
            workspaceName: run.workspaceName ? redactCommandLogText(run.workspaceName) : run.workspaceName,
            status: run.status,
            isActive,
            isHistorical: !isActive && run.id !== latestId,
            startTime: run.startTime,
            endTime: run.endTime,
            durationMs: computeRunDurationMs(run, nowMs),
            counts: computeExecutionCounts(run)
        };
    });

    let selectedRunDetail: InspectorRunDetail | undefined;
    if (selectedRun) {
        const isActive = !isTerminalRunStatus(selectedRun.status);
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
            let liveProbe: SourceFileLiveProbe | undefined;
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
                    } else if (precomputedSourceProbes !== undefined) {
                        liveProbe = precomputedSourceProbes.get(canonicalKey);
                    } else {
                        try {
                            const rawBuf = fs.readFileSync(parsedUri.fsPath);
                            liveProbe = {
                                exists: true,
                                contentHash: crypto.createHash('sha256').update(rawBuf).digest('hex')
                            };
                        } catch (readErr: unknown) {
                            const errCode = (readErr as { code?: string } | null)?.code;
                            liveProbe = (errCode === 'ENOENT' || errCode === 'ENOTDIR')
                                ? { exists: false }
                                : undefined;
                        }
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

        let workspaceRoot: vscode.Uri | undefined;
        if (selectedRun.workspaceId && /^(?:file|vscode-remote):/i.test(selectedRun.workspaceId)) {
            try {
                workspaceRoot = vscode.Uri.parse(selectedRun.workspaceId);
            } catch {
                workspaceRoot = undefined;
            }
        }
        const deletedCanonicalUris = new Set<string>();
        for (const [k, freshness] of Object.entries(sourceFreshnessByUri)) {
            if (freshness.state === 'deleted') {
                deletedCanonicalUris.add(k);
            }
        }
        const analytics = computeRunAnalytics(selectedRun, {
            allRuns,
            compareRunId,
            nowMs,
            topN: 6,
            deletedCanonicalUris,
            outlineOptions: {
                isWorkspaceTrusted: vscode.workspace.isTrusted,
                sourceFreshnessByUri
            }
        });
        let compactOutlineByScenarioId: Record<string, ScenarioOutlineResultsView> | undefined;
        if (analytics.outlineTotalRows > 0 && analytics.outlineTotalRows <= 50) {
            compactOutlineByScenarioId = analytics.outlineResultsByScenarioId;
        } else if (selection.scenarioId && analytics.outlineKeyByScenarioId[selection.scenarioId]) {
            const key = analytics.outlineKeyByScenarioId[selection.scenarioId];
            if (analytics.outlineResultsByKey[key]) {
                compactOutlineByScenarioId = { [selection.scenarioId]: analytics.outlineResultsByKey[key] };
            }
        }

        selectedRunDetail = {
            id: selectedRun.id,
            sequenceNumber: selectedRun.sequenceNumber,
            name: redactCommandLogText(selectedRun.name),
            framework: selectedRun.framework,
            mode: selectedRun.mode,
            workspaceId: selectedRun.workspaceId,
            workspaceName: selectedRun.workspaceName ? redactCommandLogText(selectedRun.workspaceName) : selectedRun.workspaceName,
            status: selectedRun.status,
            isActive,
            isHistorical: !isActive && selectedRun.id !== latestId,
            hasStaleSources,
            hasDeletedSources,
            capabilities: { ...selectedRun.capabilities },
            availability: analytics.availability,
            fingerprint: selectedRun.fingerprint
                ? {
                      ...selectedRun.fingerprint,
                      project: selectedRun.fingerprint.project
                          ? redactCommandLogText(selectedRun.fingerprint.project)
                          : selectedRun.fingerprint.project
                  }
                : selectedRun.fingerprint,
            startTime: selectedRun.startTime,
            endTime: selectedRun.endTime,
            durationMs: analytics.durationMs,
            counts: analytics.counts,
            performance: analytics.performance,
            cumulativeStepCosts: analytics.cumulativeStepCosts,
            featureBreakdown: analytics.featureBreakdown,
            tagBreakdown: analytics.tagBreakdown,
            failureClusters: analytics.failureClusters,
            comparisonDelta: analytics.comparisonDelta,
            comparableRuns: analytics.comparableRuns,
            outlineResultsByKey: Object.keys(analytics.outlineResultsByKey).length > 0 ? analytics.outlineResultsByKey : undefined,
            outlineKeyByScenarioId: Object.keys(analytics.outlineKeyByScenarioId).length > 0 ? analytics.outlineKeyByScenarioId : undefined,
            outlineResultsByScenarioId: compactOutlineByScenarioId,
            scenarios: leafScenarios.map(sc => {
                const canonicalKey = normalizeCanonicalComparisonUri(sc.featureUri);
                const sourceFreshness = canonicalKey && sourceFreshnessByUri[canonicalKey]
                    ? sourceFreshnessByUri[canonicalKey]
                    : { state: 'unknown' as const, reason: 'Source file identity was not recorded for this execution.' };
                const scSensitiveValues = extractSensitiveExampleValues(sc.exampleColumns, sc.exampleValues);
                const redactedExampleValues =
                    Array.isArray(sc.exampleValues) && sc.exampleValues.length > 0
                        ? redactExampleRowValues(sc.exampleColumns, sc.exampleValues)
                        : sc.exampleValues;
                const redactedExampleRowValues = sc.exampleRowValues
                    ? formatRedactedExampleRowSummary(sc.exampleColumns, sc.exampleValues, sc.exampleRowValues, 160)
                    : undefined;
                const redactedExampleLabel = sc.exampleLabel
                    ? redactExampleLabel(sc.exampleLabel, sc.exampleColumns, sc.exampleValues)
                    : undefined;
                return {
                    ...sc,
                    workspaceName: sc.workspaceName ? redactCommandLogText(sc.workspaceName) : sc.workspaceName,
                    featureName: redactSensitiveExampleValuesInText(redactCommandLogText(sc.featureName), scSensitiveValues),
                    scenarioName: redactSensitiveExampleValuesInText(redactCommandLogText(sc.scenarioName), scSensitiveValues),
                    runtimeNodeId: sc.runtimeNodeId
                        ? redactSensitiveExampleValuesInText(redactCommandLogText(sc.runtimeNodeId), scSensitiveValues)
                        : sc.runtimeNodeId,
                    exampleValues: redactedExampleValues,
                    exampleRowValues: redactedExampleRowValues,
                    exampleLabel: redactedExampleLabel,
                    customParameterId: sc.customParameterId
                        ? redactSensitiveExampleValuesInText(
                              redactSensitiveFailureText(sc.customParameterId),
                              scSensitiveValues
                          )
                        : sc.customParameterId,
                    skipReason: sc.skipReason ? redactCommandLogText(sc.skipReason) : sc.skipReason,
                    sourceFreshness,
                    steps: sc.steps.map(st => ({
                        ...st,
                        text: redactSensitiveExampleValuesInText(redactCommandLogText(st.text), scSensitiveValues),
                        output: st.output ? stripAnsi(redactSensitiveExampleValuesInText(redactCommandLogText(st.output), scSensitiveValues)) : undefined,
                        error: enrichErrorForView(st.error, workspaceRoot, scSensitiveValues)
                    })),
                    error: enrichErrorForView(sc.error, workspaceRoot, scSensitiveValues),
                    output: stripAnsi(redactSensitiveExampleValuesInText(redactCommandLogText(sc.output), scSensitiveValues))
                };
            }),
            output: stripAnsi(redactCommandLogText(selectedRun.output)),
            outputTruncated: selectedRun.outputTruncated,
            outputOmittedChars: selectedRun.outputOmittedChars,
            memoryTrimmed: selectedRun.memoryTrimmed,
            processError: enrichErrorForView(selectedRun.processError, workspaceRoot),
            lateDiagnostics: selectedRun.lateDiagnostics ? [...selectedRun.lateDiagnostics] : undefined
        };
    }

    const resolvedSelection = resolveSelectionForRun(selection, selectedRun);

    return {
        runs,
        selectedRun: selectedRunDetail,
        selection: resolvedSelection,
        uiState: uiState ? { ...uiState } : undefined,
        memoryBudget: store.getMemoryBudgetSnapshot(),
        isWorkspaceTrusted: vscode.workspace.isTrusted,
        hasWorkspaceFolders: Boolean(vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0),
        isExecutionSidebarVisible
    };
}
