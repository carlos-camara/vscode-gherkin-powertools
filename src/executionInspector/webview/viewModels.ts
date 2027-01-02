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
    ScenarioExecution,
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
    isFailureStatus,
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
    InspectorFailedStepSummary,
    InspectorRunDetail,
    InspectorRunSummary,
    InspectorScenarioStepCounts,
    InspectorScenarioView,
    InspectorSnapshot,
    InspectorStackLink
} from './types';

/**
 * Runs with more executable leaf scenarios than this threshold defer heavy per-scenario
 * payloads (`steps`, full `stackTrace`/`stackLinks`, scenario `output`) and closed-drawer
 * run output until requested on demand. Small runs keep full eager payloads with zero
 * round-trip overhead.
 */
export const LAZY_SCENARIO_DETAIL_THRESHOLD = 100;
const COMPACT_DEFERRED_ERROR_MAX_CHARS = 512;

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

export function resolveWorkspaceRootForRun(run: Pick<ExecutionRun, 'workspaceId'> | undefined): vscode.Uri | undefined {
    if (!run?.workspaceId || !/^(?:file|vscode-remote):/i.test(run.workspaceId)) {
        return undefined;
    }
    try {
        return vscode.Uri.parse(run.workspaceId);
    } catch {
        return undefined;
    }
}

export function buildRedactedRunOutput(run: Pick<ExecutionRun, 'output'>): string {
    return run.output ? stripAnsi(redactCommandLogText(run.output)) : '';
}

function buildCompactDeferredError(
    sc: ScenarioExecution,
    workspaceRoot: vscode.Uri | undefined,
    sensitiveExampleValues: readonly string[] | undefined
): InspectorErrorView | undefined {
    const failedStep = sc.steps.find(st => isFailureStatus(st.status));
    const origin = sc.failureOrigin || sc.error?.failureOrigin;
    const preferScenarioError = Boolean(
        sc.error &&
        (origin === 'setup' || origin === 'teardown' || origin === 'collection' || !failedStep)
    );
    const sourceErr = preferScenarioError ? sc.error : (failedStep?.error || sc.error);
    if (!sourceErr) {
        return undefined;
    }
    const cleanMsg = stripAnsi(sourceErr.message || '');
    const applyRedaction = (text: string): string =>
        sensitiveExampleValues && sensitiveExampleValues.length > 0
            ? redactSensitiveExampleValuesInText(redactCommandLogText(text), sensitiveExampleValues)
            : redactCommandLogText(text);
    const redactedMsg = cleanErrorMessageForDisplay(applyRedaction(cleanMsg));
    const boundedMsg = redactedMsg.length > COMPACT_DEFERRED_ERROR_MAX_CHARS
        ? `${redactedMsg.slice(0, COMPACT_DEFERRED_ERROR_MAX_CHARS - 1)}…`
        : redactedMsg;
    const inferredExceptionType =
        sourceErr.exceptionType ||
        extractExceptionType(cleanMsg) ||
        (sourceErr.stackTrace ? extractExceptionType(stripAnsi(sourceErr.stackTrace)) : undefined);
    let safeLoc = sourceErr.location && isAllowedOpenFileUri(sourceErr.location.uri)
        ? sourceErr.location
        : undefined;
    if (!safeLoc) {
        const firstRawLoc = extractStackTraceLocations(cleanMsg)[0]
            || (sourceErr.stackTrace ? extractStackTraceLocations(stripAnsi(sourceErr.stackTrace))[0] : undefined);
        if (firstRawLoc) {
            try {
                const uri = resolvePathUnderWorkspaceUri(firstRawLoc.filePath, workspaceRoot);
                if (uri && isAllowedOpenFileUri(uri)) {
                    safeLoc = {
                        uri,
                        line: firstRawLoc.line,
                        displayPath: firstRawLoc.filePath.split(/[\\/]/).pop() || path.basename(firstRawLoc.filePath)
                    };
                }
            } catch {
                // Ignore invalid location
            }
        }
    }
    return {
        message: boundedMsg,
        ...(inferredExceptionType ? { exceptionType: inferredExceptionType } : {}),
        ...(safeLoc ? { location: safeLoc } : {}),
        ...(sourceErr.isHookOrProcessError ? { isHookOrProcessError: true } : {}),
        ...(sourceErr.phase ? { phase: sourceErr.phase } : {}),
        ...(sourceErr.failureOrigin ? { failureOrigin: sourceErr.failureOrigin } : {}),
        ...(sourceErr.truncated ? { truncated: true } : {}),
        stackLinks: []
    };
}

/**
 * Builds the full, redacted, error-enriched `InspectorScenarioView` for a single scenario.
 * Shared between eager snapshots and on-demand `scenario_detail_patch` hydration so redaction,
 * privacy filters, and stack-link resolution remain strictly identical across both paths.
 */
export function buildScenarioDetailView(
    sc: ScenarioExecution,
    workspaceRoot?: vscode.Uri,
    sourceFreshness?: ScenarioSourceFreshness,
    includeLazyMeta: boolean = false
): InspectorScenarioView {
    const resolvedFreshness = sourceFreshness ?? {
        state: 'unknown' as const,
        reason: 'Source file identity was not recorded for this execution.'
    };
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
    const redactedOutput = sc.output
        ? stripAnsi(redactSensitiveExampleValuesInText(redactCommandLogText(sc.output), scSensitiveValues))
        : '';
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
        sourceFreshness: resolvedFreshness,
        ...(includeLazyMeta
            ? {
                  detailsDeferred: false,
                  stepCount: sc.steps.length,
                  hasOutput: redactedOutput.trim().length > 0
              }
            : {}),
        steps: sc.steps.map(st => ({
            ...st,
            text: redactSensitiveExampleValuesInText(redactCommandLogText(st.text), scSensitiveValues),
            output: st.output ? stripAnsi(redactSensitiveExampleValuesInText(redactCommandLogText(st.output), scSensitiveValues)) : undefined,
            error: enrichErrorForView(st.error, workspaceRoot, scSensitiveValues)
        })),
        error: enrichErrorForView(sc.error, workspaceRoot, scSensitiveValues),
        output: redactedOutput
    };
}

function buildCompactDeferredScenarioView(
    sc: ScenarioExecution,
    workspaceRoot: vscode.Uri | undefined,
    redactedTextCache: Map<string, string>
): InspectorScenarioView {
    const hasSensitiveCols = Boolean(sc.exampleColumns && sc.exampleValues && sc.exampleColumns.length > 0);
    const scSensitiveValues = hasSensitiveCols
        ? extractSensitiveExampleValues(sc.exampleColumns, sc.exampleValues)
        : undefined;
    const redactCached = (raw: string): string => {
        let cached = redactedTextCache.get(raw);
        if (cached === undefined) {
            cached = redactCommandLogText(raw);
            if (redactedTextCache.size < 2048) {
                redactedTextCache.set(raw, cached);
            }
        }
        return cached;
    };
    const baseFeatureName = redactCached(sc.featureName);
    const featureName = scSensitiveValues && scSensitiveValues.length > 0
        ? redactSensitiveExampleValuesInText(baseFeatureName, scSensitiveValues)
        : baseFeatureName;
    const baseScenarioName = redactCached(sc.scenarioName);
    const scenarioName = scSensitiveValues && scSensitiveValues.length > 0
        ? redactSensitiveExampleValuesInText(baseScenarioName, scSensitiveValues)
        : baseScenarioName;
    const exampleLabel = sc.exampleLabel
        ? redactExampleLabel(sc.exampleLabel, sc.exampleColumns, sc.exampleValues)
        : undefined;

    const failed = isFailureStatus(sc.status);
    let stepCounts: InspectorScenarioStepCounts | undefined;
    let failedStepSummary: InspectorFailedStepSummary | undefined;
    if (failed && sc.steps.length > 0) {
        let passed = 0;
        let failedCount = 0;
        let skipped = 0;
        let firstFailedStep: ScenarioExecution['steps'][number] | undefined;
        for (const st of sc.steps) {
            if (st.status === 'passed') {
                passed++;
            } else if (isFailureStatus(st.status)) {
                failedCount++;
                if (!firstFailedStep) {
                    firstFailedStep = st;
                }
            } else if (st.status === 'skipped') {
                skipped++;
            }
        }
        stepCounts = { passed, failed: failedCount, skipped };
        if (firstFailedStep) {
            const rawStepText = redactCommandLogText(firstFailedStep.text);
            const safeStepText = scSensitiveValues && scSensitiveValues.length > 0
                ? redactSensitiveExampleValuesInText(rawStepText, scSensitiveValues)
                : rawStepText;
            failedStepSummary = {
                ...(firstFailedStep.keyword ? { keyword: firstFailedStep.keyword } : {}),
                text: safeStepText.length > 200 ? `${safeStepText.slice(0, 199)}…` : safeStepText,
                ...(firstFailedStep.location?.line ? { line: firstFailedStep.location.line } : {}),
                ...(firstFailedStep.isHook ? { isHook: true } : {})
            };
        }
    }

    const compactError = (failed || sc.error)
        ? buildCompactDeferredError(sc, workspaceRoot, scSensitiveValues)
        : undefined;
    const hasOutput = Boolean(sc.output && sc.output.trim().length > 0);

    return {
        id: sc.id,
        featureId: sc.featureId,
        featureName,
        ...(sc.featureUri ? { featureUri: sc.featureUri } : {}),
        ...(sc.ruleName ? { ruleName: sc.ruleName } : {}),
        scenarioName,
        ...(exampleLabel ? { exampleLabel } : {}),
        isOutlineExample: sc.isOutlineExample,
        ...(sc.tags && sc.tags.length > 0 ? { tags: sc.tags } : {}),
        ...(sc.line !== undefined ? { line: sc.line } : {}),
        status: sc.status,
        ...(sc.durationMs !== undefined ? { durationMs: sc.durationMs } : {}),
        ...(sc.status === 'running' ? { startTime: sc.startTime } : {}),
        ...(sc.skipReason ? { skipReason: redactCommandLogText(sc.skipReason) } : {}),
        ...(sc.outcomeAnnotation ? { outcomeAnnotation: sc.outcomeAnnotation } : {}),
        ...(sc.failurePhase ? { failurePhase: sc.failurePhase } : {}),
        ...(sc.failureOrigin ? { failureOrigin: sc.failureOrigin } : {}),
        detailsDeferred: true,
        stepCount: sc.steps.length,
        ...(stepCounts ? { stepCounts } : {}),
        ...(failedStepSummary ? { failedStepSummary } : {}),
        ...(hasOutput ? { hasOutput: true } : {}),
        ...(sc.outputTruncated ? { outputTruncated: true } : {}),
        ...(sc.outputOmittedChars ? { outputOmittedChars: sc.outputOmittedChars } : {}),
        steps: [],
        ...(compactError ? { error: compactError } : {}),
        output: ''
    };
}

export function assessSingleScenarioSourceFreshness(
    run: ExecutionRun,
    sc: ScenarioExecution,
    precomputedSourceProbes?: ReadonlyMap<string, SourceFileLiveProbe>
): ScenarioSourceFreshness {
    if (!sc.featureUri) {
        return { state: 'unknown', reason: 'Source file identity was not recorded for this execution.' };
    }
    const parsedUri = isAllowedOpenFileUri(sc.featureUri);
    const canonicalKey = normalizeCanonicalComparisonUri(sc.featureUri);
    const recordedSnap =
        (canonicalKey ? run.sourceSnapshots?.[canonicalKey] : undefined) ??
        (parsedUri ? run.sourceSnapshots?.[ResourceIdentity.getCanonicalUriString(parsedUri)] : undefined);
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
            } else if (precomputedSourceProbes !== undefined && canonicalKey) {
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
    return assessHistoricalSourceFreshness(sc.featureUri, recordedSnap, liveProbe);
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
    precomputedSourceProbes?: ReadonlyMap<string, SourceFileLiveProbe>,
    revision?: number
): InspectorSnapshot {
    const allRuns = store.getAllRuns();
    const latestId = allRuns[0]?.id;
    const selectedRun = store.getSelectedRun();
    const selection = store.getSelection();
    const resolvedSelection = resolveSelectionForRun(selection, selectedRun);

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

        const workspaceRoot = resolveWorkspaceRootForRun(selectedRun);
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
        } else if (resolvedSelection.scenarioId && analytics.outlineKeyByScenarioId[resolvedSelection.scenarioId]) {
            const key = analytics.outlineKeyByScenarioId[resolvedSelection.scenarioId];
            if (analytics.outlineResultsByKey[key]) {
                compactOutlineByScenarioId = { [resolvedSelection.scenarioId]: analytics.outlineResultsByKey[key] };
            }
        }

        const useLazyDetails = leafScenarios.length > LAZY_SCENARIO_DETAIL_THRESHOLD;
        const eagerScenarioIds = new Set<string>();
        if (useLazyDetails) {
            if (resolvedSelection.scenarioId) {
                eagerScenarioIds.add(resolvedSelection.scenarioId);
            }
            if (resolvedSelection.tab === 'failures') {
                const selectedIsFail = resolvedSelection.scenarioId
                    ? leafScenarios.some(s => s.id === resolvedSelection.scenarioId && isFailureStatus(s.status))
                    : false;
                if (!selectedIsFail) {
                    const firstFailed = leafScenarios.find(s => isFailureStatus(s.status));
                    if (firstFailed) {
                        eagerScenarioIds.add(firstFailed.id);
                    }
                }
            } else if (resolvedSelection.tab === 'timeline' && !resolvedSelection.scenarioId) {
                let bestTimeline: ScenarioExecution | undefined;
                let bestDur = -1;
                for (const sc of leafScenarios) {
                    if (sc.steps.length > 0) {
                        const dur = typeof sc.durationMs === 'number' ? sc.durationMs : -1;
                        if (!bestTimeline || dur > bestDur) {
                            bestTimeline = sc;
                            bestDur = dur;
                        }
                    }
                }
                const defaultTimeline = bestTimeline || leafScenarios[0];
                if (defaultTimeline) {
                    eagerScenarioIds.add(defaultTimeline.id);
                }
            }
            if (isActive) {
                const runningSc = leafScenarios.find(s => s.status === 'running');
                if (runningSc) {
                    eagerScenarioIds.add(runningSc.id);
                }
            }
        }

        const redactedTextCache = new Map<string, string>();
        const hasRunOutput = Boolean(selectedRun.output && selectedRun.output.trim().length > 0);
        const deferRunOutput = useLazyDetails && !resolvedSelection.showOutput && hasRunOutput;
        let compactFreshnessByRawUri: Record<string, ScenarioSourceFreshness> | undefined;
        if (useLazyDetails && (hasStaleSources || hasDeletedSources)) {
            const byRawUri: Record<string, ScenarioSourceFreshness> = {};
            for (const sc of leafScenarios) {
                if (!sc.featureUri || byRawUri[sc.featureUri]) {
                    continue;
                }
                const canonicalKey = normalizeCanonicalComparisonUri(sc.featureUri);
                const freshness = canonicalKey ? sourceFreshnessByUri[canonicalKey] : undefined;
                if (freshness && (freshness.state === 'modified' || freshness.state === 'deleted')) {
                    byRawUri[sc.featureUri] = freshness;
                }
            }
            if (Object.keys(byRawUri).length > 0) {
                compactFreshnessByRawUri = byRawUri;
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
            ...(compactFreshnessByRawUri ? { sourceFreshnessByUri: compactFreshnessByRawUri } : {}),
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
                if (useLazyDetails && !eagerScenarioIds.has(sc.id)) {
                    return buildCompactDeferredScenarioView(sc, workspaceRoot, redactedTextCache);
                }
                const canonicalKey = normalizeCanonicalComparisonUri(sc.featureUri);
                const sourceFreshness = canonicalKey && sourceFreshnessByUri[canonicalKey]
                    ? sourceFreshnessByUri[canonicalKey]
                    : undefined;
                return buildScenarioDetailView(sc, workspaceRoot, sourceFreshness, useLazyDetails);
            }),
            output: deferRunOutput ? '' : buildRedactedRunOutput(selectedRun),
            ...(deferRunOutput ? { outputDeferred: true, hasOutput: true } : {}),
            outputTruncated: selectedRun.outputTruncated,
            outputOmittedChars: selectedRun.outputOmittedChars,
            memoryTrimmed: selectedRun.memoryTrimmed,
            processError: enrichErrorForView(selectedRun.processError, workspaceRoot),
            lateDiagnostics: selectedRun.lateDiagnostics ? [...selectedRun.lateDiagnostics] : undefined
        };
    }

    return {
        ...(revision !== undefined ? { revision } : {}),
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
