import * as vscode from 'vscode';
import {
    ExecutionError,
    ExecutionRun,
    ExecutionRunStatus,
    ExecutionSelectionState,
    ExecutionStatus,
    InspectorTab,
    LateExecutionDiagnostic,
    NormalizedExecutionEvent,
    ScenarioExecution,
    StepExecution,
    TimingProvenance,
    buildExecutionFingerprint,
    canTransitionRunStatus,
    canTransitionScenarioStatus,
    canTransitionStepStatus,
    computeObservedElapsedMs,
    createDefaultCapabilities,
    isFailureStatus,
    isTerminalRunStatus,
    isTerminalScenarioStatus,
    isTerminalStepStatus,
    normalizeCanonicalComparisonUri,
    normalizeStatus,
    sanitizeDurationMs,
    sanitizeExecutionError
} from './models';

export interface ExecutionStoreOptions {
    /** Maximum number of completed runs retained in memory (default: 5). */
    maxCompletedRuns?: number;
    /** Maximum retained UTF-16 character length for a run's combined output buffer. */
    maxRunOutputChars?: number;
    /** Maximum retained UTF-16 character length for a single scenario's output buffer. */
    maxScenarioOutputChars?: number;
}

export interface ExecutionStoreChangeEvent {
    kind: 'run_added' | 'run_updated' | 'history_cleared';
    runId?: string;
}

const DEFAULT_MAX_COMPLETED_RUNS = 5;
const DEFAULT_MAX_RUN_OUTPUT_CHARS = 512 * 1024;
const DEFAULT_MAX_SCENARIO_OUTPUT_CHARS = 64 * 1024;
const MAX_LATE_DIAGNOSTICS_PER_RUN = 50;

/**
 * Shared, framework-independent in-memory store for active and recent test executions.
 *
 * Acts as the single execution state projection consumed by both the native
 * Gherkin Execution sidebar and the shared Execution Inspector webview panel.
 */
export class ExecutionResultStore implements vscode.Disposable {
    private readonly maxCompletedRuns: number;
    private readonly maxRunOutputChars: number;
    private readonly maxScenarioOutputChars: number;

    private readonly runsById = new Map<string, ExecutionRun>();
    private readonly runOrder: string[] = []; // newest first
    private readonly scenarioIndexByRun = new Map<string, Map<string, ScenarioExecution>>();
    private readonly scenarioByTestItemId = new Map<string, Map<string, ScenarioExecution>>();
    private readonly lastSelectionByRun = new Map<string, { scenarioId?: string; exampleId?: string; stepId?: string }>();
    private sequenceCounter = 0;

    private selection: ExecutionSelectionState = {
        runId: undefined,
        tab: 'overview',
        scenarioId: undefined,
        exampleId: undefined,
        stepId: undefined,
        showOutput: false
    };

    private readonly _onDidChange = new vscode.EventEmitter<ExecutionStoreChangeEvent>();
    public readonly onDidChange = this._onDidChange.event;

    private readonly _onDidChangeSelection = new vscode.EventEmitter<ExecutionSelectionState>();
    public readonly onDidChangeSelection = this._onDidChangeSelection.event;

    private disposed = false;

    constructor(options: ExecutionStoreOptions = {}) {
        this.maxCompletedRuns = Math.max(1, options.maxCompletedRuns ?? DEFAULT_MAX_COMPLETED_RUNS);
        this.maxRunOutputChars = Math.max(1024, options.maxRunOutputChars ?? DEFAULT_MAX_RUN_OUTPUT_CHARS);
        this.maxScenarioOutputChars = Math.max(512, options.maxScenarioOutputChars ?? DEFAULT_MAX_SCENARIO_OUTPUT_CHARS);
    }

    public applyEvent(event: NormalizedExecutionEvent): void {
        if (this.disposed) {
            return;
        }

        switch (event.type) {
            case 'run_started': {
                if (this.runsById.has(event.runId)) {
                    return; // Guard against duplicate run_started
                }
                this.sequenceCounter++;
                let frozenSnapshots: Readonly<Record<string, import('./models').SourceFileSnapshot>> | undefined;
                if (event.sourceSnapshots) {
                    const copy: Record<string, import('./models').SourceFileSnapshot> = {};
                    for (const [k, snap] of Object.entries(event.sourceSnapshots)) {
                        const normKey = normalizeCanonicalComparisonUri(k) || k;
                        copy[normKey] = Object.freeze({ ...snap });
                    }
                    frozenSnapshots = Object.freeze(copy);
                }
                const normalizedWorkspaceId = (event.workspaceId || '').trim() || 'unknown-workspace';
                const schemeMatch = normalizedWorkspaceId.match(/^([a-z][a-z0-9+.-]*):\/\//i);
                const derivedScheme = schemeMatch ? schemeMatch[1].toLowerCase() : undefined;
                const normalizedFramework = (event.framework || '').trim() || 'Unknown';
                const normalizedMode = event.mode === 'debug' ? 'debug' : 'run';
                const normalizedSelected = Number.isFinite(event.totalSelected) && event.totalSelected > 0
                    ? Math.floor(event.totalSelected)
                    : 0;
                const fingerprint = event.fingerprint
                    ? buildExecutionFingerprint({
                          framework: event.fingerprint.framework || normalizedFramework,
                          frameworkVersion: event.fingerprint.frameworkVersion,
                          project: event.fingerprint.project ?? event.projectName ?? event.workspaceName,
                          workspaceScheme: event.fingerprint.workspaceScheme ?? derivedScheme,
                          isRemoteRoot: event.fingerprint.isRemoteRoot,
                          gitCommit: event.fingerprint.gitCommit,
                          gitDirty: event.fingerprint.gitDirty,
                          profile: event.fingerprint.profile,
                          mode: normalizedMode,
                          selectionKind: event.fingerprint.selection.kind,
                          selectedCount: event.fingerprint.selection.selectedCount,
                          safeFilters: event.fingerprint.selection.safeFilters,
                          omittedUnsafeArgs: event.fingerprint.selection.omittedUnsafeArgs
                      })
                    : buildExecutionFingerprint({
                          framework: normalizedFramework,
                          project: event.projectName ?? event.workspaceName,
                          workspaceScheme: derivedScheme,
                          mode: normalizedMode,
                          selectionKind: event.selection?.kind ?? 'partial',
                          selectedCount: normalizedSelected
                      });
                const run: ExecutionRun = {
                    id: event.runId,
                    sequenceNumber: this.sequenceCounter,
                    name: (event.name || '').trim() || 'Unnamed Execution',
                    framework: normalizedFramework,
                    mode: normalizedMode,
                    workspaceId: normalizedWorkspaceId,
                    workspaceName: event.workspaceName,
                    projectName: event.projectName,
                    status: 'running',
                    capabilities: createDefaultCapabilities(event.capabilities),
                    selection: event.selection ? Object.freeze({ ...event.selection }) : undefined,
                    fingerprint,
                    sourceSnapshots: frozenSnapshots,
                    startTime: typeof event.timestamp === 'number' && Number.isFinite(event.timestamp)
                        ? event.timestamp
                        : Date.now(),
                    totalSelected: normalizedSelected,
                    scenarios: [],
                    output: ''
                };
                this.runsById.set(run.id, run);
                this.scenarioIndexByRun.set(run.id, new Map());
                this.scenarioByTestItemId.set(run.id, new Map());
                this.runOrder.unshift(run.id);

                // Automatically focus the newly started run on Overview unless the user is actively viewing another active run
                const currentSelected = this.selection.runId ? this.runsById.get(this.selection.runId) : undefined;
                if (!currentSelected || isTerminalRunStatus(currentSelected.status)) {
                    this.selection = {
                        ...this.selection,
                        runId: run.id,
                        tab: 'overview',
                        scenarioId: undefined,
                        exampleId: undefined,
                        stepId: undefined,
                        showOutput: false
                    };
                    this._onDidChangeSelection.fire({ ...this.selection });
                }

                this._onDidChange.fire({ kind: 'run_added', runId: run.id });
                return;
            }

            case 'run_metadata_updated': {
                const run = this.runsById.get(event.runId);
                if (!run || isTerminalRunStatus(run.status)) {
                    return; // Preserve immutable historical fingerprints once run is terminal
                }
                if (event.frameworkVersion && run.fingerprint && !run.fingerprint.frameworkVersion) {
                    const prev = run.fingerprint;
                    const updated = buildExecutionFingerprint({
                        framework: prev.framework,
                        frameworkVersion: event.frameworkVersion,
                        project: prev.project,
                        workspaceScheme: prev.workspaceScheme,
                        isRemoteRoot: prev.isRemoteRoot,
                        gitCommit: prev.gitCommit,
                        gitDirty: prev.gitDirty,
                        profile: prev.profile,
                        mode: run.mode,
                        selectionKind: prev.selection.kind,
                        selectedCount: prev.selection.selectedCount,
                        safeFilters: prev.selection.safeFilters,
                        omittedUnsafeArgs: prev.selection.omittedUnsafeArgs
                    });
                    if (updated.frameworkVersion) {
                        run.fingerprint = updated;
                        this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                    }
                }
                return;
            }

            case 'scenario_enqueued': {
                const run = this.runsById.get(event.runId);
                if (!run) {
                    return;
                }
                if (isTerminalRunStatus(run.status)) {
                    this.recordLateDiagnostic(run, {
                        timestamp: Date.now(),
                        eventType: event.type,
                        scope: 'scenario',
                        targetId: event.scenario.id,
                        currentStatus: run.status,
                        attemptedStatus: 'pending',
                        reason: `Ignored late scenario_enqueued after run reached terminal status '${run.status}'.`
                    });
                    this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                    return;
                }
                const scenarioMap = this.scenarioIndexByRun.get(run.id)!;
                const itemIdMap = this.scenarioByTestItemId.get(run.id)!;
                if (scenarioMap.has(event.scenario.id)) {
                    return; // Duplicate enqueue ignored
                }
                if (event.scenario.testItemId && itemIdMap.has(event.scenario.testItemId)) {
                    // Alias alternate ID to existing leaf entry so outline rows / scenarios are counted once
                    scenarioMap.set(event.scenario.id, itemIdMap.get(event.scenario.testItemId)!);
                    return;
                }
                const scenario: ScenarioExecution = {
                    id: event.scenario.id,
                    testItemId: event.scenario.testItemId,
                    workspaceId: run.workspaceId,
                    workspaceName: run.workspaceName,
                    framework: run.framework,
                    featureId: event.scenario.featureId || 'unknown-feature',
                    featureName: (event.scenario.featureName || '').trim() || 'Unknown Feature',
                    featureUri: event.scenario.featureUri,
                    ruleName: event.scenario.ruleName,
                    scenarioId: event.scenario.scenarioId,
                    scenarioName: (event.scenario.scenarioName || '').trim() || 'Unknown Scenario',
                    exampleId: event.scenario.exampleId,
                    exampleGroup: event.scenario.exampleGroup,
                    exampleGroupIndex: event.scenario.exampleGroupIndex,
                    exampleGroupLine: event.scenario.exampleGroupLine,
                    exampleRowIndex: event.scenario.exampleRowIndex,
                    exampleLabel: event.scenario.exampleLabel,
                    exampleRowValues: event.scenario.exampleRowValues,
                    exampleColumns: event.scenario.exampleColumns ? Object.freeze([...event.scenario.exampleColumns]) as string[] : undefined,
                    exampleValues: event.scenario.exampleValues ? Object.freeze([...event.scenario.exampleValues]) as string[] : undefined,
                    isOutlineExample: event.scenario.isOutlineExample,
                    tags: event.scenario.tags ? Object.freeze([...event.scenario.tags]) as string[] : undefined,
                    line: event.scenario.line,
                    status: 'pending',
                    steps: [],
                    output: '',
                    timingComplete: true
                };
                run.scenarios.push(scenario);
                scenarioMap.set(scenario.id, scenario);
                if (scenario.testItemId) {
                    itemIdMap.set(scenario.testItemId, scenario);
                }
                this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                return;
            }

            case 'scenario_started': {
                const run = this.runsById.get(event.runId);
                if (!run) {
                    return;
                }
                if (isTerminalRunStatus(run.status)) {
                    this.recordLateDiagnostic(run, {
                        timestamp: event.timestamp ?? Date.now(),
                        eventType: event.type,
                        scope: 'scenario',
                        targetId: event.scenarioId,
                        currentStatus: run.status,
                        attemptedStatus: 'running',
                        reason: `Ignored late scenario_started after run reached terminal status '${run.status}'.`
                    });
                    this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                    return;
                }
                const scenario = this.getOrCreateScenario(run, {
                    id: event.scenarioId,
                    testItemId: event.testItemId,
                    featureId: event.featureId || 'unknown-feature',
                    featureName: (event.featureName || '').trim() || 'Unknown Feature',
                    featureUri: event.featureUri,
                    ruleName: event.ruleName,
                    scenarioId: event.scenarioId,
                    scenarioName: (event.scenarioName || '').trim() || 'Unknown Scenario',
                    exampleId: event.exampleId,
                    exampleGroup: event.exampleGroup,
                    exampleGroupIndex: event.exampleGroupIndex,
                    exampleGroupLine: event.exampleGroupLine,
                    exampleRowIndex: event.exampleRowIndex,
                    exampleLabel: event.exampleLabel,
                    exampleRowValues: event.exampleRowValues,
                    exampleColumns: event.exampleColumns,
                    exampleValues: event.exampleValues,
                    isOutlineExample: Boolean(event.isOutlineExample),
                    tags: event.tags,
                    line: event.line
                });
                if (event.tags && event.tags.length > 0 && (!scenario.tags || scenario.tags.length === 0)) {
                    scenario.tags = [...event.tags];
                }

                // Guard against late out-of-order start after terminal finish or duplicate start
                if (!canTransitionScenarioStatus(scenario.status, 'running')) {
                    if (isTerminalScenarioStatus(scenario.status)) {
                        this.recordLateDiagnostic(run, {
                            timestamp: event.timestamp ?? Date.now(),
                            eventType: event.type,
                            scope: 'scenario',
                            targetId: scenario.id,
                            currentStatus: scenario.status,
                            attemptedStatus: 'running',
                            reason: `Ignored out-of-order scenario_started after scenario reached terminal status '${scenario.status}'.`
                        });
                        this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                    }
                    return;
                }
                scenario.status = 'running';
                if (event.timestamp !== undefined && scenario.startTime === undefined) {
                    scenario.startTime = event.timestamp;
                }
                this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                return;
            }

            case 'step_started': {
                const run = this.runsById.get(event.runId);
                if (!run) {
                    return;
                }
                if (isTerminalRunStatus(run.status)) {
                    this.recordLateDiagnostic(run, {
                        timestamp: event.timestamp ?? Date.now(),
                        eventType: event.type,
                        scope: 'step',
                        targetId: event.stepId,
                        currentStatus: run.status,
                        attemptedStatus: 'running',
                        reason: `Ignored late step_started after run reached terminal status '${run.status}'.`
                    });
                    this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                    return;
                }
                const scenario = this.scenarioIndexByRun.get(run.id)?.get(event.scenarioId);
                if (!scenario) {
                    this.recordLateDiagnostic(run, {
                        timestamp: event.timestamp ?? Date.now(),
                        eventType: event.type,
                        scope: 'step',
                        targetId: event.stepId,
                        currentStatus: run.status,
                        attemptedStatus: 'running',
                        reason: `Ignored out-of-order step_started for unknown scenario '${event.scenarioId}'.`
                    });
                    this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                    return;
                }
                if (isTerminalScenarioStatus(scenario.status)) {
                    this.recordLateDiagnostic(run, {
                        timestamp: event.timestamp ?? Date.now(),
                        eventType: event.type,
                        scope: 'step',
                        targetId: event.stepId,
                        currentStatus: scenario.status,
                        attemptedStatus: 'running',
                        reason: `Ignored late step_started after scenario '${scenario.id}' reached terminal status '${scenario.status}'.`
                    });
                    this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                    return;
                }
                if (scenario.status === 'pending' && canTransitionScenarioStatus(scenario.status, 'running')) {
                    scenario.status = 'running';
                    if (event.timestamp !== undefined && scenario.startTime === undefined) {
                        scenario.startTime = event.timestamp;
                    }
                }
                const existing = scenario.steps.find(s => s.id === event.stepId);
                if (existing) {
                    if (canTransitionStepStatus(existing.status, 'running')) {
                        existing.status = 'running';
                        if (event.timestamp !== undefined && existing.startTime === undefined) {
                            existing.startTime = event.timestamp;
                        }
                    } else if (isTerminalStepStatus(existing.status)) {
                        this.recordLateDiagnostic(run, {
                            timestamp: event.timestamp ?? Date.now(),
                            eventType: event.type,
                            scope: 'step',
                            targetId: existing.id,
                            currentStatus: existing.status,
                            attemptedStatus: 'running',
                            reason: `Ignored out-of-order step_started after step reached terminal status '${existing.status}'.`
                        });
                    }
                } else {
                    const step: StepExecution = {
                        id: event.stepId,
                        index: event.index ?? scenario.steps.length,
                        keyword: event.keyword,
                        text: event.text,
                        status: 'running',
                        startTime: event.timestamp,
                        location: event.location,
                        isHook: event.isHook,
                        hookKind: event.hookKind
                    };
                    scenario.steps.push(step);
                }
                this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                return;
            }

            case 'step_finished': {
                const run = this.runsById.get(event.runId);
                if (!run) {
                    return;
                }
                const normalizedStatus = normalizeStatus(event.status);
                const status: ExecutionStatus = isTerminalStepStatus(normalizedStatus) ? normalizedStatus : 'unknown';

                if (isTerminalRunStatus(run.status)) {
                    this.recordLateDiagnostic(run, {
                        timestamp: event.endTime ?? Date.now(),
                        eventType: event.type,
                        scope: 'step',
                        targetId: event.stepId,
                        currentStatus: run.status,
                        attemptedStatus: status,
                        reason: `Ignored late step_finished ('${status}') after run reached terminal status '${run.status}'.`,
                        error: event.error
                    });
                    this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                    return;
                }
                const scenario = this.scenarioIndexByRun.get(run.id)?.get(event.scenarioId);
                if (!scenario) {
                    this.recordLateDiagnostic(run, {
                        timestamp: event.endTime ?? Date.now(),
                        eventType: event.type,
                        scope: 'step',
                        targetId: event.stepId,
                        currentStatus: run.status,
                        attemptedStatus: status,
                        reason: `Ignored out-of-order step_finished for unknown scenario '${event.scenarioId}'.`,
                        error: event.error
                    });
                    this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                    return;
                }
                if (isTerminalScenarioStatus(scenario.status)) {
                    this.recordLateDiagnostic(run, {
                        timestamp: event.endTime ?? Date.now(),
                        eventType: event.type,
                        scope: 'step',
                        targetId: event.stepId,
                        currentStatus: scenario.status,
                        attemptedStatus: status,
                        reason: `Ignored late step_finished ('${status}') after scenario '${scenario.id}' reached terminal status '${scenario.status}'.`,
                        error: event.error
                    });
                    this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                    return;
                }
                if (scenario.status === 'pending' && canTransitionScenarioStatus(scenario.status, 'running')) {
                    scenario.status = 'running';
                    if (event.startTime !== undefined && scenario.startTime === undefined) {
                        scenario.startTime = event.startTime;
                    }
                }
                const existing = scenario.steps.find(s => s.id === event.stepId);
                if (existing) {
                    // Preserve first authoritative terminal step outcome; record conflicting/error duplicates separately
                    if (!canTransitionStepStatus(existing.status, status)) {
                        if (existing.status !== status || (event.error && !existing.error)) {
                            this.recordLateDiagnostic(run, {
                                timestamp: event.endTime ?? Date.now(),
                                eventType: event.type,
                                scope: 'step',
                                targetId: existing.id,
                                currentStatus: existing.status,
                                attemptedStatus: status,
                                reason: `Preserved authoritative terminal step status '${existing.status}' against late/duplicate step_finished ('${status}').`,
                                error: event.error
                            });
                            this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                        }
                        return;
                    }
                    existing.status = status;
                    if (event.keyword && !existing.keyword) {
                        existing.keyword = event.keyword;
                    }
                    if (event.text) {
                        existing.text = event.text;
                    }
                    if (event.startTime !== undefined && existing.startTime === undefined) {
                        existing.startTime = event.startTime;
                    }
                    if (event.endTime !== undefined) {
                        existing.endTime = event.endTime;
                    }
                    const validEventDur = sanitizeDurationMs(event.durationMs);
                    if (validEventDur !== undefined) {
                        existing.durationMs = validEventDur;
                        existing.timingSource = event.timingSource ?? 'framework';
                    } else {
                        const observedDur = computeObservedElapsedMs(existing.startTime, existing.endTime);
                        if (observedDur !== undefined) {
                            existing.durationMs = observedDur;
                            existing.timingSource = 'observed';
                        } else {
                            existing.durationMs = undefined;
                            existing.timingSource = 'unavailable';
                        }
                    }
                    if (event.location) {
                        existing.location = event.location;
                    }
                    if (event.implementationLocation) {
                        existing.implementationLocation = event.implementationLocation;
                    }
                    if (event.implementationId) {
                        existing.implementationId = event.implementationId;
                    }
                    if (event.implementationName) {
                        existing.implementationName = event.implementationName;
                    }
                    if (event.implementationPattern) {
                        existing.implementationPattern = event.implementationPattern;
                    }
                    const sanitizedError = sanitizeExecutionError(event.error);
                    if (sanitizedError) {
                        existing.error = sanitizedError;
                    }
                    if (event.output) {
                        existing.output = existing.output ? `${existing.output}\n${event.output}` : event.output;
                    }
                } else {
                    const sanitizedError = sanitizeExecutionError(event.error);
                    const validEventDur = sanitizeDurationMs(event.durationMs);
                    let computedDuration: number | undefined;
                    let stepTimingSource: TimingProvenance = 'unavailable';
                    if (validEventDur !== undefined) {
                        computedDuration = validEventDur;
                        stepTimingSource = event.timingSource ?? 'framework';
                    } else {
                        const observedDur = computeObservedElapsedMs(event.startTime, event.endTime);
                        if (observedDur !== undefined) {
                            computedDuration = observedDur;
                            stepTimingSource = 'observed';
                        }
                    }

                    const step: StepExecution = {
                        id: event.stepId,
                        index: event.index ?? scenario.steps.length,
                        keyword: event.keyword,
                        text: event.text,
                        status,
                        startTime: event.startTime,
                        endTime: event.endTime,
                        durationMs: computedDuration,
                        timingSource: stepTimingSource,
                        location: event.location,
                        implementationLocation: event.implementationLocation,
                        implementationId: event.implementationId,
                        implementationName: event.implementationName,
                        implementationPattern: event.implementationPattern,
                        error: sanitizedError,
                        output: event.output,
                        isHook: event.isHook,
                        hookKind: event.hookKind
                    };
                    scenario.steps.push(step);
                }

                const stepSanitizedError = sanitizeExecutionError(event.error);
                if (stepSanitizedError && isFailureStatus(status) && !scenario.error) {
                    scenario.error = stepSanitizedError;
                }
                const recordedStep = scenario.steps.find(s => s.id === event.stepId);
                if (
                    run.capabilities.stepDurations &&
                    (!recordedStep?.isHook || run.capabilities.hookDurations) &&
                    recordedStep?.durationMs === undefined &&
                    status !== 'skipped' &&
                    status !== 'not_executed' &&
                    status !== 'unknown' &&
                    status !== 'cancelled'
                ) {
                    scenario.timingComplete = false;
                }

                this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                return;
            }

            case 'scenario_finished': {
                const run = this.runsById.get(event.runId);
                if (!run) {
                    return;
                }
                const normalizedStatus = normalizeStatus(event.status);
                const nextStatus: ExecutionStatus = isTerminalScenarioStatus(normalizedStatus) ? normalizedStatus : 'unknown';

                if (isTerminalRunStatus(run.status)) {
                    this.recordLateDiagnostic(run, {
                        timestamp: event.endTime ?? Date.now(),
                        eventType: event.type,
                        scope: 'scenario',
                        targetId: event.scenarioId,
                        currentStatus: run.status,
                        attemptedStatus: nextStatus,
                        reason: `Ignored late scenario_finished ('${nextStatus}') after run reached terminal status '${run.status}'.`,
                        error: event.error
                    });
                    this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                    return;
                }
                const scenario = this.scenarioIndexByRun.get(run.id)?.get(event.scenarioId);
                if (!scenario) {
                    this.recordLateDiagnostic(run, {
                        timestamp: event.endTime ?? Date.now(),
                        eventType: event.type,
                        scope: 'scenario',
                        targetId: event.scenarioId,
                        currentStatus: run.status,
                        attemptedStatus: nextStatus,
                        reason: `Ignored out-of-order scenario_finished for unknown scenario '${event.scenarioId}'.`,
                        error: event.error
                    });
                    this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                    return;
                }
                // Preserve first authoritative terminal outcome; record conflicting or error-carrying duplicates separately
                if (!canTransitionScenarioStatus(scenario.status, nextStatus)) {
                    if (scenario.status !== nextStatus || (event.error && !scenario.error)) {
                        this.recordLateDiagnostic(run, {
                            timestamp: event.endTime ?? Date.now(),
                            eventType: event.type,
                            scope: 'scenario',
                            targetId: scenario.id,
                            currentStatus: scenario.status,
                            attemptedStatus: nextStatus,
                            reason: `Preserved authoritative terminal scenario status '${scenario.status}' against late/duplicate scenario_finished ('${nextStatus}').`,
                            error: event.error
                        });
                        this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                    }
                    return;
                }
                scenario.status = nextStatus;
                if (event.endTime !== undefined) {
                    scenario.endTime = event.endTime;
                }
                const validScEventDur = sanitizeDurationMs(event.durationMs);
                const observedScDur = computeObservedElapsedMs(scenario.startTime, scenario.endTime);
                if (validScEventDur !== undefined) {
                    scenario.durationMs = validScEventDur;
                    scenario.timingSource = event.timingSource ?? 'observed';
                } else if ((nextStatus === 'skipped' || nextStatus === 'not_executed') && scenario.steps.length === 0) {
                    scenario.durationMs = undefined;
                    scenario.timingSource = 'unavailable';
                } else if (observedScDur !== undefined) {
                    scenario.durationMs = observedScDur;
                    scenario.timingSource = 'observed';
                } else {
                    const executedSteps = scenario.steps.filter(
                        s => s.status !== 'skipped' && s.status !== 'not_executed' && s.status !== 'cancelled'
                    );
                    const stepDurations = executedSteps
                        .map(s => sanitizeDurationMs(s.durationMs))
                        .filter((d): d is number => d !== undefined);
                    if (stepDurations.length > 0 && stepDurations.length === executedSteps.length) {
                        scenario.durationMs = stepDurations.reduce((sum, d) => sum + d, 0);
                        scenario.timingSource = 'estimated';
                    } else {
                        scenario.durationMs = undefined;
                        scenario.timingSource = 'unavailable';
                    }
                }
                const sanitizedScError = sanitizeExecutionError(event.error);
                if (sanitizedScError) {
                    scenario.error = sanitizedScError;
                }
                if (event.skipReason) {
                    scenario.skipReason = event.skipReason;
                }
                if (event.timingComplete !== undefined) {
                    scenario.timingComplete = event.timingComplete;
                } else if (
                    scenario.durationMs === undefined &&
                    nextStatus !== 'skipped' &&
                    nextStatus !== 'not_executed' &&
                    nextStatus !== 'unknown' &&
                    nextStatus !== 'cancelled'
                ) {
                    scenario.timingComplete = false;
                }

                // Finalize all non-terminal child steps consistently
                this.finalizeScenarioChildren(scenario, nextStatus, event.endTime, event.error);

                this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                return;
            }

            case 'output_appended': {
                const run = this.runsById.get(event.runId);
                if (!run || !event.text) {
                    return;
                }
                const runNext = this.appendBounded(run.output, event.text, this.maxRunOutputChars);
                run.output = runNext.value;
                if (runNext.truncated) {
                    run.outputTruncated = true;
                }

                if (event.scenarioId) {
                    const scenario = this.scenarioIndexByRun.get(run.id)?.get(event.scenarioId);
                    if (scenario) {
                        const scNext = this.appendBounded(scenario.output, event.text, this.maxScenarioOutputChars);
                        scenario.output = scNext.value;
                        if (scNext.truncated) {
                            scenario.outputTruncated = true;
                        }
                    }
                }
                this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                return;
            }

            case 'run_cancelled': {
                const run = this.runsById.get(event.runId);
                if (!run) {
                    return;
                }
                this.finalizeRun(run, 'cancelled', event.timestamp, 'run_cancelled');
                return;
            }

            case 'run_errored': {
                const run = this.runsById.get(event.runId);
                if (!run) {
                    return;
                }
                this.finalizeRun(run, 'errored', event.timestamp, 'run_errored', sanitizeExecutionError(event.error));
                return;
            }

            case 'run_finished': {
                const run = this.runsById.get(event.runId);
                if (!run) {
                    return;
                }
                let derivedStatus: ExecutionRunStatus;
                if (event.status && isTerminalRunStatus(event.status)) {
                    derivedStatus = event.status;
                } else if (run.processError) {
                    derivedStatus = 'errored';
                } else if (run.scenarios.some(s => isFailureStatus(s.status))) {
                    derivedStatus = 'failed';
                } else {
                    derivedStatus = 'passed';
                }
                this.finalizeRun(run, derivedStatus, event.timestamp, 'run_finished');
                return;
            }
        }
    }

    public getRun(runId: string): ExecutionRun | undefined {
        return this.runsById.get(runId);
    }

    public getAllRuns(): ExecutionRun[] {
        return this.runOrder
            .map(id => this.runsById.get(id))
            .filter((r): r is ExecutionRun => r !== undefined);
    }

    public getActiveRuns(): ExecutionRun[] {
        return this.getAllRuns().filter(r => !isTerminalRunStatus(r.status));
    }

    public getCompletedRuns(): ExecutionRun[] {
        return this.getAllRuns().filter(r => isTerminalRunStatus(r.status));
    }

    public getLatestRun(): ExecutionRun | undefined {
        const active = this.getActiveRuns();
        if (active.length > 0) {
            return active[0];
        }
        return this.getAllRuns()[0];
    }

    /**
     * Finds the immediately preceding completed run in the same workspace retained
     * in memory, used for in-session regression and duration delta comparisons.
     */
    public getPreviousCompletedRun(runId: string): ExecutionRun | undefined {
        const current = this.runsById.get(runId);
        if (!current) {
            return undefined;
        }
        const idx = this.runOrder.indexOf(runId);
        if (idx === -1) {
            return undefined;
        }
        for (let i = idx + 1; i < this.runOrder.length; i++) {
            const candidate = this.runsById.get(this.runOrder[i]);
            if (
                candidate &&
                isTerminalRunStatus(candidate.status) &&
                candidate.workspaceId === current.workspaceId &&
                candidate.framework.trim().toLowerCase() === current.framework.trim().toLowerCase()
            ) {
                return candidate;
            }
        }
        return undefined;
    }

    public getSelectedRun(): ExecutionRun | undefined {
        if (this.selection.runId) {
            const run = this.runsById.get(this.selection.runId);
            if (run) {
                return run;
            }
        }
        return this.getLatestRun();
    }

    public getSelection(): ExecutionSelectionState {
        return { ...this.selection };
    }

    private resolveScenarioInRun(run: ExecutionRun | undefined, targetId: string | undefined): ScenarioExecution | undefined {
        if (!run || !targetId) {
            return undefined;
        }
        const byId = this.scenarioIndexByRun.get(run.id)?.get(targetId);
        if (byId) {
            return byId;
        }
        const byItem = this.scenarioByTestItemId.get(run.id)?.get(targetId);
        if (byItem) {
            return byItem;
        }
        return run.scenarios.find(s => s.id === targetId || s.exampleId === targetId || s.testItemId === targetId);
    }

    public selectRun(runId: string | undefined, scenarioId?: string, stepId?: string): boolean {
        if (runId !== undefined && !this.runsById.has(runId)) {
            return false;
        }
        const targetRun = runId !== undefined ? this.runsById.get(runId) : undefined;
        const runChanged = this.selection.runId !== runId;

        let nextScenarioId: string | undefined;
        let nextExampleId: string | undefined;
        let nextStepId: string | undefined;

        if (targetRun) {
            if (scenarioId !== undefined) {
                const matched = this.resolveScenarioInRun(targetRun, scenarioId);
                nextScenarioId = matched?.id;
                nextExampleId = matched?.exampleId;
                nextStepId = matched && stepId && matched.steps.some(st => st.id === stepId) ? stepId : undefined;
            } else if (runChanged) {
                const remembered = this.lastSelectionByRun.get(targetRun.id);
                const matched = remembered?.scenarioId
                    ? this.resolveScenarioInRun(targetRun, remembered.scenarioId)
                    : undefined;
                nextScenarioId = matched?.id;
                nextExampleId = matched?.exampleId;
                nextStepId = matched && remembered?.stepId && matched.steps.some(st => st.id === remembered.stepId)
                    ? remembered.stepId
                    : undefined;
            } else {
                const matched = this.resolveScenarioInRun(targetRun, this.selection.scenarioId);
                nextScenarioId = matched?.id;
                nextExampleId = matched?.exampleId;
                const candStep = stepId ?? this.selection.stepId;
                nextStepId = matched && candStep && matched.steps.some(st => st.id === candStep) ? candStep : undefined;
            }
            this.lastSelectionByRun.set(targetRun.id, {
                scenarioId: nextScenarioId,
                exampleId: nextExampleId,
                stepId: nextStepId
            });
        }

        this.selection = {
            ...this.selection,
            runId,
            scenarioId: nextScenarioId,
            exampleId: nextExampleId,
            stepId: nextStepId
        };
        this._onDidChangeSelection.fire({ ...this.selection });
        return true;
    }

    public selectTab(tab: InspectorTab, scenarioId?: string, stepId?: string): void {
        const activeRun = this.getSelectedRun();
        let nextScenarioId = this.selection.scenarioId;
        let nextExampleId = this.selection.exampleId;
        let nextStepId = this.selection.stepId;

        if (scenarioId !== undefined) {
            const matched = this.resolveScenarioInRun(activeRun, scenarioId);
            nextScenarioId = matched?.id;
            nextExampleId = matched?.exampleId;
            nextStepId = matched && stepId && matched.steps.some(st => st.id === stepId)
                ? stepId
                : (matched?.id === this.selection.scenarioId ? this.selection.stepId : undefined);
        } else if (activeRun && nextScenarioId) {
            const matched = this.resolveScenarioInRun(activeRun, nextScenarioId);
            nextScenarioId = matched?.id;
            nextExampleId = matched?.exampleId;
            nextStepId = matched && nextStepId && matched.steps.some(st => st.id === nextStepId) ? nextStepId : undefined;
        }

        if (activeRun) {
            this.lastSelectionByRun.set(activeRun.id, {
                scenarioId: nextScenarioId,
                exampleId: nextExampleId,
                stepId: nextStepId
            });
        }

        this.selection = {
            ...this.selection,
            tab,
            scenarioId: nextScenarioId,
            exampleId: nextExampleId,
            stepId: nextStepId
        };
        this._onDidChangeSelection.fire({ ...this.selection });
    }

    public selectScenario(scenarioId: string | undefined, tab?: InspectorTab, stepId?: string): void {
        const activeRun = this.getSelectedRun();
        let nextScenarioId: string | undefined;
        let nextExampleId: string | undefined;
        let nextStepId: string | undefined;

        if (scenarioId !== undefined) {
            const matched = this.resolveScenarioInRun(activeRun, scenarioId);
            if (!matched && activeRun) {
                return; // Ignore stale/cross-run scenario IDs cleanly
            }
            nextScenarioId = matched?.id ?? scenarioId;
            nextExampleId = matched?.exampleId;
            nextStepId = matched && stepId && matched.steps.some(st => st.id === stepId)
                ? stepId
                : (stepId && !matched ? stepId : undefined);
        }

        if (activeRun) {
            this.lastSelectionByRun.set(activeRun.id, {
                scenarioId: nextScenarioId,
                exampleId: nextExampleId,
                stepId: nextStepId
            });
        }

        this.selection = {
            ...this.selection,
            scenarioId: nextScenarioId,
            exampleId: nextExampleId,
            stepId: nextStepId,
            tab: tab ?? this.selection.tab
        };
        this._onDidChangeSelection.fire({ ...this.selection });
    }

    public setShowOutput(showOutput: boolean): void {
        if (this.selection.showOutput === showOutput) {
            return;
        }
        this.selection = {
            ...this.selection,
            showOutput
        };
        this._onDidChangeSelection.fire({ ...this.selection });
    }

    /**
     * Caches a lazily resolved step implementation location on a step once,
     * never overwriting an already-recorded authoritative implementation location.
     */
    public setStepImplementationLocation(
        runId: string,
        scenarioId: string,
        stepId: string,
        location: { uri: string; line: number; displayPath?: string }
    ): void {
        const scenario = this.scenarioIndexByRun.get(runId)?.get(scenarioId);
        if (!scenario) {
            return;
        }
        const step = scenario.steps.find(s => s.id === stepId);
        if (!step || step.implementationLocation) {
            return; // Write-once: never overwrite recorded step metadata
        }
        step.implementationLocation = Object.freeze({ ...location });
    }

    /**
     * Clears completed execution runs from memory without affecting or interrupting
     * any currently active runs.
     */
    public clearCompletedHistory(): number {
        let removedCount = 0;
        for (let i = this.runOrder.length - 1; i >= 0; i--) {
            const id = this.runOrder[i];
            const run = this.runsById.get(id);
            if (run && isTerminalRunStatus(run.status)) {
                this.runsById.delete(id);
                this.scenarioIndexByRun.delete(id);
                this.scenarioByTestItemId.delete(id);
                this.lastSelectionByRun.delete(id);
                this.runOrder.splice(i, 1);
                removedCount++;
            }
        }

        if (this.selection.runId && !this.runsById.has(this.selection.runId)) {
            const nextRun = this.getLatestRun();
            const remembered = nextRun ? this.lastSelectionByRun.get(nextRun.id) : undefined;
            const matched = remembered?.scenarioId ? this.resolveScenarioInRun(nextRun, remembered.scenarioId) : undefined;
            this.selection = {
                ...this.selection,
                runId: nextRun?.id,
                scenarioId: matched?.id,
                exampleId: matched?.exampleId,
                stepId: matched && remembered?.stepId && matched.steps.some(st => st.id === remembered.stepId)
                    ? remembered.stepId
                    : undefined
            };
            this._onDidChangeSelection.fire({ ...this.selection });
        }

        if (removedCount > 0) {
            this._onDidChange.fire({ kind: 'history_cleared' });
        }
        return removedCount;
    }

    public findScenarioByTestItemId(testItemId: string): { run: ExecutionRun; scenario: ScenarioExecution } | undefined {
        const selected = this.getSelectedRun();
        if (selected) {
            const inSelected = this.resolveScenarioInRun(selected, testItemId);
            if (inSelected) {
                return { run: selected, scenario: inSelected };
            }
        }
        for (const run of this.getAllRuns()) {
            const match = this.resolveScenarioInRun(run, testItemId);
            if (match) {
                return { run, scenario: match };
            }
        }
        return undefined;
    }

    public dispose(): void {
        this.disposed = true;
        this.runsById.clear();
        this.scenarioIndexByRun.clear();
        this.scenarioByTestItemId.clear();
        this.lastSelectionByRun.clear();
        this.runOrder.length = 0;
        this._onDidChange.dispose();
        this._onDidChangeSelection.dispose();
    }

    /**
     * Centralized, idempotent terminal finalizer for an ExecutionRun.
     * Preserves the first authoritative terminal status, records any conflicting or
     * error-carrying late terminal events as separate diagnostics, and guarantees
     * that no child scenario or step remains active (`pending` or `running`).
     */
    private finalizeRun(
        run: ExecutionRun,
        outcome: ExecutionRunStatus,
        timestamp: number,
        eventType: 'run_cancelled' | 'run_errored' | 'run_finished',
        error?: ExecutionError
    ): void {
        if (!isTerminalRunStatus(outcome)) {
            return;
        }
        if (!canTransitionRunStatus(run.status, outcome)) {
            // Preserve the first authoritative terminal outcome; capture late errors or conflicting transitions separately
            if (run.status !== outcome || error !== undefined) {
                this.recordLateDiagnostic(run, {
                    timestamp,
                    eventType,
                    scope: 'run',
                    targetId: run.id,
                    currentStatus: run.status,
                    attemptedStatus: outcome,
                    reason: `Preserved authoritative terminal run status '${run.status}' against late ${eventType} ('${outcome}').`,
                    error
                });
                this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
            }
            return;
        }

        const runWallClockMs = computeObservedElapsedMs(run.startTime, timestamp);
        run.endTime = typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : undefined;
        run.durationMs = runWallClockMs;
        run.wallClockTimingSource = runWallClockMs !== undefined ? 'observed' : 'unavailable';
        if (outcome === 'errored' && error) {
            run.processError = error;
        }

        const safeChildEnd = typeof timestamp === 'number' && Number.isFinite(timestamp) ? timestamp : undefined;
        for (const scenario of run.scenarios) {
            if (!isTerminalScenarioStatus(scenario.status)) {
                let childOutcome: ExecutionStatus;
                if (outcome === 'cancelled') {
                    childOutcome = 'cancelled';
                } else if (outcome === 'errored') {
                    childOutcome = scenario.status === 'running' ? 'errored' : 'not_executed';
                } else {
                    childOutcome = scenario.status === 'running' ? 'unknown' : 'not_executed';
                }

                const wasRunning = scenario.status === 'running';
                scenario.status = childOutcome;
                scenario.endTime = safeChildEnd;
                if (wasRunning && scenario.durationMs === undefined) {
                    const observedChildDur = computeObservedElapsedMs(scenario.startTime, safeChildEnd);
                    if (observedChildDur !== undefined) {
                        scenario.durationMs = observedChildDur;
                        scenario.timingSource = 'observed';
                    } else {
                        scenario.timingSource = 'unavailable';
                        scenario.timingComplete = false;
                    }
                }
                if (childOutcome === 'errored' && error && !scenario.error) {
                    scenario.error = error;
                }
            }

            // Defense-in-depth: guarantee zero active steps remain inside any scenario
            this.finalizeScenarioChildren(scenario, scenario.status, safeChildEnd, error);
        }

        run.status = outcome;
        this.pruneCompletedRuns();
        this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
    }

    /**
     * Ensures every non-terminal step inside a finalized scenario transitions
     * deterministically to a legal terminal state (`cancelled`, failure status,
     * `skipped`, `not_executed`, or `unknown`).
     */
    private finalizeScenarioChildren(
        scenario: ScenarioExecution,
        parentStatus: ExecutionStatus,
        endTime?: number,
        error?: ExecutionError
    ): void {
        for (const step of scenario.steps) {
            if (isTerminalStepStatus(step.status)) {
                continue;
            }
            if (step.status === 'running') {
                if (parentStatus === 'cancelled') {
                    step.status = 'cancelled';
                } else if (isFailureStatus(parentStatus)) {
                    step.status = parentStatus;
                    if (error && !step.error) {
                        step.error = error;
                    }
                } else {
                    step.status = 'unknown';
                }
                if (endTime !== undefined) {
                    step.endTime = endTime;
                    if (step.durationMs === undefined) {
                        const observedStepDur = computeObservedElapsedMs(step.startTime, endTime);
                        if (observedStepDur !== undefined) {
                            step.durationMs = observedStepDur;
                            step.timingSource = 'observed';
                        } else {
                            step.timingSource = 'unavailable';
                        }
                    }
                }
            } else {
                // step.status === 'pending'
                if (parentStatus === 'cancelled') {
                    step.status = 'cancelled';
                } else if (parentStatus === 'skipped') {
                    step.status = 'skipped';
                } else {
                    step.status = 'not_executed';
                }
            }
        }
    }

    private recordLateDiagnostic(run: ExecutionRun, diagnostic: LateExecutionDiagnostic): void {
        if (!run.lateDiagnostics) {
            run.lateDiagnostics = [];
        }
        if (run.lateDiagnostics.length >= MAX_LATE_DIAGNOSTICS_PER_RUN) {
            return;
        }
        run.lateDiagnostics.push(diagnostic);
    }

    private getOrCreateScenario(
        run: ExecutionRun,
        seed: {
            id: string;
            testItemId?: string;
            featureId: string;
            featureName: string;
            featureUri?: string;
            ruleName?: string;
            scenarioId: string;
            scenarioName: string;
            exampleId?: string;
            exampleGroup?: string;
            exampleGroupIndex?: number;
            exampleGroupLine?: number;
            exampleRowIndex?: number;
            exampleLabel?: string;
            exampleRowValues?: string;
            exampleColumns?: string[];
            exampleValues?: string[];
            isOutlineExample: boolean;
            tags?: string[];
            line?: number;
        }
    ): ScenarioExecution {
        const scenarioMap = this.scenarioIndexByRun.get(run.id)!;
        const itemIdMap = this.scenarioByTestItemId.get(run.id)!;
        const existing = scenarioMap.get(seed.id);
        if (existing) {
            return existing;
        }
        if (seed.testItemId) {
            const byItemId = itemIdMap.get(seed.testItemId);
            if (byItemId) {
                scenarioMap.set(seed.id, byItemId);
                return byItemId;
            }
        }
        const scenario: ScenarioExecution = {
            id: seed.id,
            testItemId: seed.testItemId,
            workspaceId: run.workspaceId,
            workspaceName: run.workspaceName,
            framework: run.framework,
            featureId: seed.featureId || 'unknown-feature',
            featureName: (seed.featureName || '').trim() || 'Unknown Feature',
            featureUri: seed.featureUri,
            ruleName: seed.ruleName,
            scenarioId: seed.scenarioId,
            scenarioName: (seed.scenarioName || '').trim() || 'Unknown Scenario',
            exampleId: seed.exampleId,
            exampleGroup: seed.exampleGroup,
            exampleGroupIndex: seed.exampleGroupIndex,
            exampleGroupLine: seed.exampleGroupLine,
            exampleRowIndex: seed.exampleRowIndex,
            exampleLabel: seed.exampleLabel,
            exampleRowValues: seed.exampleRowValues,
            exampleColumns: seed.exampleColumns ? Object.freeze([...seed.exampleColumns]) as string[] : undefined,
            exampleValues: seed.exampleValues ? Object.freeze([...seed.exampleValues]) as string[] : undefined,
            isOutlineExample: seed.isOutlineExample,
            tags: seed.tags ? Object.freeze([...seed.tags]) as string[] : undefined,
            line: seed.line,
            status: 'pending',
            steps: [],
            output: '',
            timingComplete: true
        };
        run.scenarios.push(scenario);
        scenarioMap.set(scenario.id, scenario);
        if (scenario.testItemId) {
            itemIdMap.set(scenario.testItemId, scenario);
        }
        return scenario;
    }

    private pruneCompletedRuns(): void {
        let completedSeen = 0;
        for (let i = 0; i < this.runOrder.length; i++) {
            const id = this.runOrder[i];
            const run = this.runsById.get(id);
            if (!run) {
                continue;
            }
            if (isTerminalRunStatus(run.status)) {
                completedSeen++;
                if (completedSeen > this.maxCompletedRuns) {
                    this.runsById.delete(id);
                    this.scenarioIndexByRun.delete(id);
                    this.scenarioByTestItemId.delete(id);
                    this.lastSelectionByRun.delete(id);
                    this.runOrder.splice(i, 1);
                    i--;
                    if (this.selection.runId === id) {
                        const nextRun = this.getLatestRun();
                        const remembered = nextRun ? this.lastSelectionByRun.get(nextRun.id) : undefined;
                        const matched = remembered?.scenarioId ? this.resolveScenarioInRun(nextRun, remembered.scenarioId) : undefined;
                        this.selection = {
                            ...this.selection,
                            runId: nextRun?.id,
                            scenarioId: matched?.id,
                            exampleId: matched?.exampleId,
                            stepId: matched && remembered?.stepId && matched.steps.some(st => st.id === remembered.stepId)
                                ? remembered.stepId
                                : undefined
                        };
                        this._onDidChangeSelection.fire({ ...this.selection });
                    }
                }
            }
        }
    }

    private appendBounded(current: string, chunk: string, maxChars: number): { value: string; truncated: boolean } {
        if (current.length >= maxChars) {
            return { value: current, truncated: true };
        }
        const combined = current + chunk;
        if (combined.length <= maxChars) {
            return { value: combined, truncated: false };
        }
        return {
            value: combined.slice(0, maxChars),
            truncated: true
        };
    }
}
