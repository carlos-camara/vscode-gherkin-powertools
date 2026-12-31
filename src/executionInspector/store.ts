import * as vscode from 'vscode';
import { ResourceIdentity } from '../utils/resourceIdentity';
import { redactCommandLogText } from '../utils/secretRedaction';
import {
    HistoricalExecutionIdentitySnapshot,
    freezeHistoricalIdentitySnapshot
} from '../frameworks/identities';
import {
    ExecutionError,
    ExecutionMemoryBudgetSnapshot,
    ExecutionRun,
    ExecutionRunStatus,
    ExecutionSelectionState,
    ExecutionStatus,
    InspectorTab,
    LateExecutionDiagnostic,
    NormalizedExecutionEvent,
    ScenarioExecution,
    SourceFileSnapshot,
    StepExecution,
    TimingProvenance,
    buildExecutionFingerprint,
    canTransitionRunStatus,
    canTransitionScenarioStatus,
    canTransitionStepStatus,
    computeObservedElapsedMs,
    createDefaultCapabilities,
    findPreviousCompletedRun,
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
    /** Maximum retained UTF-16 character length for a run's combined output buffer (default: 512 KB chars). */
    maxRunOutputChars?: number;
    /** Maximum retained UTF-16 character length for a single scenario's output buffer (default: 64 KB chars). */
    maxScenarioOutputChars?: number;
    /** Maximum retained UTF-16 character length for a single step's output buffer (default: 16 KB chars). */
    maxStepOutputChars?: number;
    /** Maximum retained UTF-16 character length for a single error field (message/stack/diff, default: 32 KB chars). */
    maxErrorTextChars?: number;
    /** Global aggregate byte budget across all retained runs, log buffers, errors, and records (default: 8 MB). */
    maxTotalRetainedBytes?: number;
    /** Global aggregate record cap (scenarios + steps + diagnostics) across all retained runs (default: 20,000). */
    maxTotalRetainedRecords?: number;
}

export interface ExecutionStoreChangeEvent {
    kind: 'run_added' | 'run_updated' | 'history_cleared';
    runId?: string;
    /** Optional reason hint used by observers (e.g. Execution Inspector) to choose incremental vs full updates. */
    reason?: 'run_started' | 'output_appended' | 'terminal' | 'history_cleared';
    /** True when the run just transitioned to a terminal status (`passed`, `failed`, `errored`, `cancelled`). */
    isTerminalTransition?: boolean;
    /** When `reason === 'output_appended'`, optional scenario ID whose output also grew. */
    scenarioId?: string;
    /** When `reason === 'output_appended'` and no truncation/trimming occurred, the exact appended chunk. */
    outputDelta?: string;
    /** True when `output_appended` can be safely applied as a pure append delta without re-syncing buffers. */
    outputIncrementalSafe?: boolean;
}

export interface ExecutionStoreResourceCounts {
    readonly runsById: number;
    readonly runOrder: number;
    readonly scenarioIndexByRun: number;
    readonly scenarioByTestItemId: number;
    readonly lastSelectionByRun: number;
    readonly activeEventOverheadEntries: number;
    readonly activeEventOverheadBytes: number;
    readonly approxRetainedBytes: number;
    readonly approxRetainedRecords: number;
    readonly evictedCompletedRuns: number;
    readonly disposed: boolean;
}

const DEFAULT_MAX_COMPLETED_RUNS = 5;
const DEFAULT_MAX_RUN_OUTPUT_CHARS = 512 * 1024;
const DEFAULT_MAX_SCENARIO_OUTPUT_CHARS = 64 * 1024;
const DEFAULT_MAX_STEP_OUTPUT_CHARS = 16 * 1024;
const DEFAULT_MAX_ERROR_TEXT_CHARS = 32 * 1024;
const DEFAULT_MAX_TOTAL_RETAINED_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_RETAINED_RECORDS = 20_000;
const MAX_LATE_DIAGNOSTICS_PER_RUN = 50;
const OUTPUT_TRUNCATION_MARKER = '\n… [output truncated to fit execution memory budget]';
const OUTPUT_TRIMMED_MARKER = '[output trimmed to preserve execution memory budget]';
const ERROR_TRUNCATION_MARKER = '\n… [error truncated to fit execution memory budget]';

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
    private readonly maxStepOutputChars: number;
    private readonly maxErrorTextChars: number;
    private readonly maxTotalRetainedBytes: number;
    private readonly maxTotalRetainedRecords: number;

    private readonly runsById = new Map<string, ExecutionRun>();
    private readonly runOrder: string[] = []; // newest first
    private readonly scenarioIndexByRun = new Map<string, Map<string, ScenarioExecution>>();
    private readonly scenarioByTestItemId = new Map<string, Map<string, ScenarioExecution>>();
    private readonly lastSelectionByRun = new Map<string, { scenarioId?: string; exampleId?: string; stepId?: string }>();
    private readonly activeEventOverheadBytesByRun = new Map<string, number>();
    private sequenceCounter = 0;
    private evictedCompletedRuns = 0;
    private approxRetainedBytes = 0;
    private approxRetainedRecords = 0;
    private approxTrimmableBytes = 0;
    private approxLateDiagnosticRecords = 0;
    private suppressChangeNotifications = false;
    private pendingBatchChange: ExecutionStoreChangeEvent | undefined;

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
        this.maxRunOutputChars = Math.max(256, options.maxRunOutputChars ?? DEFAULT_MAX_RUN_OUTPUT_CHARS);
        this.maxScenarioOutputChars = Math.max(128, options.maxScenarioOutputChars ?? DEFAULT_MAX_SCENARIO_OUTPUT_CHARS);
        this.maxStepOutputChars = Math.max(128, options.maxStepOutputChars ?? DEFAULT_MAX_STEP_OUTPUT_CHARS);
        this.maxErrorTextChars = Math.max(256, options.maxErrorTextChars ?? DEFAULT_MAX_ERROR_TEXT_CHARS);
        this.maxTotalRetainedBytes = Math.max(2048, options.maxTotalRetainedBytes ?? DEFAULT_MAX_TOTAL_RETAINED_BYTES);
        this.maxTotalRetainedRecords = Math.max(10, options.maxTotalRetainedRecords ?? DEFAULT_MAX_TOTAL_RETAINED_RECORDS);
    }

    /**
     * Emits a store change notification immediately unless currently batching
     * non-terminal events inside `applyEventBatch`. Terminal transitions and
     * `run_added`/`history_cleared` always flush immediately so observers never
     * miss authoritative lifecycle boundaries.
     */
    private emitStoreChange(change: ExecutionStoreChangeEvent): void {
        if (!this.suppressChangeNotifications) {
            this._onDidChange.fire(change);
            return;
        }
        if (
            change.kind === 'run_added' ||
            change.kind === 'history_cleared' ||
            change.isTerminalTransition
        ) {
            this.pendingBatchChange = undefined;
            this._onDidChange.fire(change);
            return;
        }
        if (!this.pendingBatchChange) {
            this.pendingBatchChange = change;
            return;
        }
        if (
            this.pendingBatchChange.kind === 'run_updated' &&
            change.kind === 'run_updated' &&
            this.pendingBatchChange.runId === change.runId &&
            this.pendingBatchChange.reason === 'output_appended' &&
            change.reason === 'output_appended' &&
            this.pendingBatchChange.outputIncrementalSafe &&
            change.outputIncrementalSafe &&
            this.pendingBatchChange.outputDelta !== undefined &&
            change.outputDelta !== undefined &&
            (this.pendingBatchChange.scenarioId === undefined ||
                change.scenarioId === undefined ||
                this.pendingBatchChange.scenarioId === change.scenarioId)
        ) {
            this.pendingBatchChange = {
                kind: 'run_updated',
                runId: change.runId,
                reason: 'output_appended',
                scenarioId: change.scenarioId ?? this.pendingBatchChange.scenarioId,
                outputDelta: this.pendingBatchChange.outputDelta + change.outputDelta,
                outputIncrementalSafe: true
            };
            return;
        }
        this.pendingBatchChange = {
            kind: 'run_updated',
            runId: change.runId ?? this.pendingBatchChange.runId
        };
    }

    /**
     * Applies a batch of normalized execution events sequentially using identical
     * state-machine rules as `applyEvent`, while coalescing redundant non-terminal
     * `onDidChange` notifications into at most one trailing notification per batch.
     * Essential lifecycle boundaries (`run_added`, terminal run transitions) always
     * flush immediately.
     */
    public applyEventBatch(events: readonly NormalizedExecutionEvent[]): void {
        if (this.disposed || events.length === 0) {
            return;
        }
        if (events.length === 1) {
            this.applyEvent(events[0]);
            return;
        }
        const wasSuppressed = this.suppressChangeNotifications;
        this.suppressChangeNotifications = true;
        try {
            for (const event of events) {
                if (this.disposed) {
                    break;
                }
                this.applyEvent(event);
            }
        } finally {
            this.suppressChangeNotifications = wasSuppressed;
            if (!wasSuppressed && !this.disposed && this.pendingBatchChange) {
                const pending = this.pendingBatchChange;
                this.pendingBatchChange = undefined;
                this._onDidChange.fire(pending);
            }
        }
    }

    /**
     * Updates the estimated active-event/streaming buffer byte footprint held by
     * an external adapter for an in-flight run so it is accounted for under the
     * shared global memory budget and automatically cleared on terminal completion.
     */
    public updateActiveEventOverhead(runId: string, bytes: number): void {
        if (this.disposed || !runId) {
            return;
        }
        const run = this.runsById.get(runId);
        const normalizedBytes =
            run && !isTerminalRunStatus(run.status) && Number.isFinite(bytes) && bytes > 0
                ? Math.floor(bytes)
                : 0;
        const prev = this.activeEventOverheadBytesByRun.get(runId) ?? 0;
        if (normalizedBytes === 0) {
            this.activeEventOverheadBytesByRun.delete(runId);
        } else {
            this.activeEventOverheadBytesByRun.set(runId, normalizedBytes);
        }
        const delta = normalizedBytes - prev;
        if (delta !== 0) {
            this.approxRetainedBytes = Math.max(0, this.approxRetainedBytes + delta);
            if (delta > 0) {
                this.enforceGlobalMemoryBudget(runId);
            }
        }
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
                let frozenSnapshots: Readonly<Record<string, SourceFileSnapshot>> | undefined;
                if (event.sourceSnapshots) {
                    const copy: Record<string, SourceFileSnapshot> = {};
                    for (const [k, snap] of Object.entries(event.sourceSnapshots)) {
                        const normKey = normalizeCanonicalComparisonUri(k) || k;
                        copy[normKey] = Object.freeze({ ...snap });
                    }
                    frozenSnapshots = Object.freeze(copy);
                }
                const normalizedWorkspaceId = (event.workspaceId || '').trim() || 'unknown-workspace';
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
                this.approxRetainedBytes += 512 + this.estimateSourceSnapshotsBytes(run.sourceSnapshots);
                this.enforceGlobalMemoryBudget(run.id);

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

                this.emitStoreChange({ kind: 'run_added', runId: run.id });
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
                        profile: prev.profile,
                        mode: run.mode,
                        selectionKind: prev.selection.kind,
                        selectedCount: prev.selection.selectedCount,
                        safeFilters: prev.selection.safeFilters,
                        omittedUnsafeArgs: prev.selection.omittedUnsafeArgs
                    });
                    if (updated.frameworkVersion) {
                        run.fingerprint = updated;
                        this.emitStoreChange({ kind: 'run_updated', runId: run.id });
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
                    this.emitStoreChange({ kind: 'run_updated', runId: run.id });
                    return;
                }
                const scenarioMap = this.scenarioIndexByRun.get(run.id)!;
                const itemIdMap = this.scenarioByTestItemId.get(run.id)!;
                if (scenarioMap.has(event.scenario.id)) {
                    return; // Duplicate enqueue ignored
                }
                if (event.scenario.testItemId && itemIdMap.has(event.scenario.testItemId)) {
                    const existingByItem = itemIdMap.get(event.scenario.testItemId)!;
                    if (
                        !event.scenario.runtimeNodeId ||
                        !existingByItem.runtimeNodeId ||
                        existingByItem.runtimeNodeId === event.scenario.runtimeNodeId
                    ) {
                        // Alias alternate ID to existing leaf entry so outline rows / scenarios are counted once
                        scenarioMap.set(event.scenario.id, existingByItem);
                        return;
                    }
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
                    ...(event.scenario.runtimeNodeId ? { runtimeNodeId: event.scenario.runtimeNodeId } : {}),
                    ...(event.scenario.customParameterId ? { customParameterId: event.scenario.customParameterId } : {}),
                    ...(event.scenario.bindingName ? { bindingName: event.scenario.bindingName } : {}),
                    ...(event.scenario.executionIdentity
                        ? { executionIdentity: freezeHistoricalIdentitySnapshot(event.scenario.executionIdentity) }
                        : {}),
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
                this.approxRetainedRecords += 1;
                this.approxRetainedBytes += this.estimateScenarioMetadataBytes(scenario) + (scenario.testItemId ? 96 : 48);
                this.enforceGlobalMemoryBudget(run.id);
                this.emitStoreChange({ kind: 'run_updated', runId: run.id });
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
                    this.emitStoreChange({ kind: 'run_updated', runId: run.id });
                    return;
                }
                const scenario = this.getOrCreateScenario(run, {
                    id: event.scenarioId,
                    testItemId: event.testItemId,
                    featureId: event.featureId || 'unknown-feature',
                    featureName: (event.featureName || '').trim() || 'Unknown Feature',
                    featureUri: event.featureUri,
                    ruleName: event.ruleName,
                    scenarioId: event.outlineScenarioId ?? event.scenarioId,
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
                    line: event.line,
                    runtimeNodeId: event.runtimeNodeId,
                    customParameterId: event.customParameterId,
                    bindingName: event.bindingName,
                    executionIdentity: event.executionIdentity
                });
                if (event.runtimeNodeId && !scenario.runtimeNodeId) {
                    scenario.runtimeNodeId = event.runtimeNodeId;
                }
                if (event.customParameterId && !scenario.customParameterId) {
                    scenario.customParameterId = event.customParameterId;
                }
                if (event.bindingName && !scenario.bindingName) {
                    scenario.bindingName = event.bindingName;
                }
                if (event.executionIdentity && !scenario.executionIdentity) {
                    (scenario as { executionIdentity?: HistoricalExecutionIdentitySnapshot }).executionIdentity =
                        freezeHistoricalIdentitySnapshot(event.executionIdentity);
                }
                if (
                    event.outlineScenarioId &&
                    event.outlineScenarioId !== scenario.id &&
                    (!scenario.scenarioId || scenario.scenarioId === scenario.id)
                ) {
                    scenario.scenarioId = event.outlineScenarioId;
                }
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
                this.emitStoreChange({ kind: 'run_updated', runId: run.id });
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
                        const wasUnknownOrigin = existing.origin === 'unknown';
                        if (event.origin && (!existing.origin || (wasUnknownOrigin && event.origin !== 'unknown'))) {
                            existing.origin = event.origin;
                        }
                        if (event.isBackground !== undefined && (existing.isBackground === undefined || wasUnknownOrigin)) {
                            existing.isBackground = event.isBackground;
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
                        hookKind: event.hookKind,
                        origin: event.origin,
                        isBackground: event.isBackground
                    };
                    scenario.steps.push(step);
                    this.approxRetainedBytes += this.estimateStepMetadataBytes(step);
                    this.approxRetainedRecords += 1;
                }
                this.emitStoreChange({ kind: 'run_updated', runId: run.id });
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
                    } else if (event.timingSource === 'unavailable') {
                        existing.durationMs = undefined;
                        existing.timingSource = 'unavailable';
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
                    const wasUnknownOrigin = existing.origin === 'unknown';
                    if (event.origin && (!existing.origin || (wasUnknownOrigin && event.origin !== 'unknown'))) {
                        existing.origin = event.origin;
                    }
                    if (event.isBackground !== undefined && (existing.isBackground === undefined || wasUnknownOrigin)) {
                        existing.isBackground = event.isBackground;
                    }
                    const sanitizedError = this.boundExecutionError(sanitizeExecutionError(event.error));
                    if (sanitizedError) {
                        existing.error = sanitizedError;
                        this.approxRetainedBytes += this.estimateErrorBytes(sanitizedError);
                    }
                    if (event.output) {
                        const prevLen = existing.output?.length ?? 0;
                        const chunk = existing.output ? `\n${event.output}` : event.output;
                        const stepOut = this.appendBounded(
                            existing.output ?? '',
                            chunk,
                            this.maxStepOutputChars,
                            existing.outputOmittedChars ?? 0,
                            Boolean(existing.outputTruncated)
                        );
                        existing.output = stepOut.value;
                        const addedStepOutBytes = Math.max(0, stepOut.value.length - prevLen) * 2;
                        this.approxRetainedBytes += addedStepOutBytes;
                        this.approxTrimmableBytes += addedStepOutBytes;
                        if (stepOut.truncated) {
                            existing.outputTruncated = true;
                            existing.outputOmittedChars = stepOut.omittedChars;
                        }
                    }
                } else {
                    const sanitizedError = this.boundExecutionError(sanitizeExecutionError(event.error));
                    const validEventDur = sanitizeDurationMs(event.durationMs);
                    let computedDuration: number | undefined;
                    let stepTimingSource: TimingProvenance = 'unavailable';
                    if (validEventDur !== undefined) {
                        computedDuration = validEventDur;
                        stepTimingSource = event.timingSource ?? 'framework';
                    } else if (event.timingSource === 'unavailable') {
                        computedDuration = undefined;
                        stepTimingSource = 'unavailable';
                    } else {
                        const observedDur = computeObservedElapsedMs(event.startTime, event.endTime);
                        if (observedDur !== undefined) {
                            computedDuration = observedDur;
                            stepTimingSource = 'observed';
                        }
                    }

                    const boundedStepOut = event.output
                        ? this.appendBounded('', event.output, this.maxStepOutputChars, 0, false)
                        : undefined;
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
                        output: boundedStepOut?.value,
                        outputTruncated: boundedStepOut?.truncated || undefined,
                        outputOmittedChars: boundedStepOut?.truncated ? boundedStepOut.omittedChars : undefined,
                        isHook: event.isHook,
                        hookKind: event.hookKind,
                        origin: event.origin,
                        isBackground: event.isBackground
                    };
                    scenario.steps.push(step);
                    const addedStepOutBytes = (boundedStepOut?.value.length ?? 0) * 2;
                    this.approxRetainedRecords += 1;
                    this.approxRetainedBytes += this.estimateStepMetadataBytes(step) + addedStepOutBytes + this.estimateErrorBytes(sanitizedError);
                    this.approxTrimmableBytes += addedStepOutBytes;
                }

                const stepSanitizedError = this.boundExecutionError(sanitizeExecutionError(event.error));
                if (stepSanitizedError && isFailureStatus(status) && !scenario.error) {
                    scenario.error = stepSanitizedError;
                    this.approxRetainedBytes += this.estimateErrorBytes(stepSanitizedError);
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

                this.enforceGlobalMemoryBudget(run.id);
                this.emitStoreChange({ kind: 'run_updated', runId: run.id });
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
                } else if (event.timingSource === 'unavailable') {
                    scenario.durationMs = undefined;
                    scenario.timingSource = 'unavailable';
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
                const sanitizedScError = this.boundExecutionError(sanitizeExecutionError(event.error));
                if (sanitizedScError) {
                    scenario.error = sanitizedScError;
                    this.approxRetainedBytes += this.estimateErrorBytes(sanitizedScError);
                }
                if (event.skipReason) {
                    scenario.skipReason = event.skipReason;
                }
                if (event.outcomeAnnotation) {
                    scenario.outcomeAnnotation = event.outcomeAnnotation;
                }
                if (event.failurePhase) {
                    scenario.failurePhase = event.failurePhase;
                }
                if (event.failureOrigin) {
                    scenario.failureOrigin = event.failureOrigin;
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
                this.finalizeScenarioChildren(scenario, nextStatus, event.endTime, sanitizedScError);
                this.enforceGlobalMemoryBudget(run.id);

                this.emitStoreChange({ kind: 'run_updated', runId: run.id });
                return;
            }

            case 'output_appended': {
                const run = this.runsById.get(event.runId);
                if (!run || !event.text) {
                    return;
                }
                const safeText = redactCommandLogText(event.text);
                const wasRunTruncated = Boolean(run.outputTruncated);
                const wasRunTrimmed = Boolean(run.memoryTrimmed);
                const prevRunOutLen = run.output.length;
                const runNext = this.appendBounded(
                    run.output,
                    safeText,
                    this.maxRunOutputChars,
                    run.outputOmittedChars ?? 0,
                    Boolean(run.outputTruncated)
                );
                run.output = runNext.value;
                const addedRunOutBytes = Math.max(0, runNext.value.length - prevRunOutLen) * 2;
                this.approxRetainedBytes += addedRunOutBytes;
                this.approxTrimmableBytes += addedRunOutBytes;
                if (runNext.truncated) {
                    run.outputTruncated = true;
                    run.outputOmittedChars = runNext.omittedChars;
                }

                let scenarioOutputTruncatedNow = false;
                let scenarioMatched = false;
                let addedScOutBytes = 0;
                if (event.scenarioId) {
                    const scenario = this.scenarioIndexByRun.get(run.id)?.get(event.scenarioId);
                    if (scenario) {
                        scenarioMatched = true;
                        const prevScOutLen = scenario.output.length;
                        const scNext = this.appendBounded(
                            scenario.output,
                            safeText,
                            this.maxScenarioOutputChars,
                            scenario.outputOmittedChars ?? 0,
                            Boolean(scenario.outputTruncated)
                        );
                        scenario.output = scNext.value;
                        addedScOutBytes = Math.max(0, scNext.value.length - prevScOutLen) * 2;
                        this.approxRetainedBytes += addedScOutBytes;
                        this.approxTrimmableBytes += addedScOutBytes;
                        if (scNext.truncated) {
                            scenario.outputTruncated = true;
                            scenario.outputOmittedChars = scNext.omittedChars;
                            scenarioOutputTruncatedNow = true;
                        }
                    }
                }
                if (addedRunOutBytes > 0 || addedScOutBytes > 0) {
                    this.enforceGlobalMemoryBudget(run.id);
                }
                const incrementalSafe =
                    !wasRunTruncated &&
                    !runNext.truncated &&
                    !wasRunTrimmed &&
                    !run.memoryTrimmed &&
                    !scenarioOutputTruncatedNow;
                this.emitStoreChange({
                    kind: 'run_updated',
                    runId: run.id,
                    reason: 'output_appended',
                    scenarioId: scenarioMatched ? event.scenarioId : undefined,
                    outputDelta: incrementalSafe ? safeText : undefined,
                    outputIncrementalSafe: incrementalSafe
                });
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
                this.finalizeRun(
                    run,
                    'errored',
                    event.timestamp,
                    'run_errored',
                    this.boundExecutionError(sanitizeExecutionError(event.error))
                );
                return;
            }

            case 'run_finished': {
                const run = this.runsById.get(event.runId);
                if (!run) {
                    return;
                }
                const hasFailingScenario = run.scenarios.some(s => isFailureStatus(s.status));
                const hasUnknownScenario = run.scenarios.some(s => s.status === 'unknown');
                let derivedStatus: ExecutionRunStatus;
                if (event.status && isTerminalRunStatus(event.status)) {
                    if (event.status === 'passed' && (run.processError || hasFailingScenario || hasUnknownScenario)) {
                        derivedStatus = run.processError || (!hasFailingScenario && hasUnknownScenario) ? 'errored' : 'failed';
                        if (!isTerminalRunStatus(run.status)) {
                            this.recordLateDiagnostic(run, {
                                timestamp: event.timestamp,
                                eventType: 'run_finished',
                                scope: 'run',
                                targetId: run.id,
                                currentStatus: run.status,
                                attemptedStatus: 'passed',
                                reason: `Upgraded inconsistent run_finished ('passed') to '${derivedStatus}' to preserve recorded failure or incomplete outcomes.`
                            });
                        }
                    } else {
                        derivedStatus = event.status;
                    }
                } else if (run.processError) {
                    derivedStatus = 'errored';
                } else if (hasFailingScenario) {
                    derivedStatus = 'failed';
                } else if (hasUnknownScenario) {
                    derivedStatus = 'errored';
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
     * Finds the immediately preceding completed run in the same canonical workspace
     * and framework retained in memory, delegating to the pure analytics service.
     */
    public getPreviousCompletedRun(runId: string): ExecutionRun | undefined {
        return findPreviousCompletedRun(this.getAllRuns(), runId);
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

    public getMemoryBudgetSnapshot(): ExecutionMemoryBudgetSnapshot {
        let retainedBytes = 0;
        let retainedRecords = 0;
        let retainedIndexBytes = 0;
        let retainedSnapshotBytes = 0;
        let retainedActiveEventBytes = 0;
        let activeRuns = 0;
        let completedRuns = 0;
        let truncatedBuffers = 0;
        let anyTrimmed = false;

        for (const run of this.getAllRuns()) {
            const est = this.estimateRunMemory(run);
            retainedBytes += est.bytes;
            retainedRecords += est.records;
            retainedIndexBytes += est.indexBytes;
            retainedSnapshotBytes += est.snapshotBytes;
            retainedActiveEventBytes += est.activeEventBytes;
            if (isTerminalRunStatus(run.status)) {
                completedRuns++;
            } else {
                activeRuns++;
            }
            if (run.outputTruncated) {
                truncatedBuffers++;
            }
            if (run.memoryTrimmed) {
                anyTrimmed = true;
            }
            if (run.processError?.truncated) {
                truncatedBuffers++;
            }
            for (const sc of run.scenarios) {
                if (sc.outputTruncated) {
                    truncatedBuffers++;
                }
                if (sc.error?.truncated) {
                    truncatedBuffers++;
                }
                for (const st of sc.steps) {
                    if (st.outputTruncated) {
                        truncatedBuffers++;
                    }
                    if (st.error?.truncated) {
                        truncatedBuffers++;
                    }
                }
            }
        }

        const memoryPressureActive =
            anyTrimmed ||
            this.evictedCompletedRuns > 0 ||
            retainedBytes >= Math.floor(this.maxTotalRetainedBytes * 0.85) ||
            retainedRecords >= Math.floor(this.maxTotalRetainedRecords * 0.85);

        return {
            maxTotalRetainedBytes: this.maxTotalRetainedBytes,
            retainedBytes,
            maxTotalRetainedRecords: this.maxTotalRetainedRecords,
            retainedRecords,
            retainedRuns: activeRuns + completedRuns,
            activeRuns,
            completedRuns,
            evictedCompletedRuns: this.evictedCompletedRuns,
            truncatedBuffers,
            memoryPressureActive,
            retainedIndexBytes,
            retainedSnapshotBytes,
            retainedActiveEventBytes
        };
    }

    public getSelection(): ExecutionSelectionState {
        return { ...this.selection };
    }

    private rememberRunSelection(
        runId: string,
        entry: { scenarioId?: string; exampleId?: string; stepId?: string }
    ): void {
        const hadEntry = this.lastSelectionByRun.has(runId);
        this.lastSelectionByRun.set(runId, entry);
        if (!hadEntry) {
            this.approxRetainedBytes += 64;
        }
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
            this.rememberRunSelection(targetRun.id, {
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
            this.rememberRunSelection(activeRun.id, {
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
            this.rememberRunSelection(activeRun.id, {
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
                this.activeEventOverheadBytesByRun.delete(id);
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
            this.syncAggregateMemoryCounters();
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

    /**
     * Removes all retained runs (active or completed) belonging to a removed
     * workspace folder so closed roots do not retain history or log buffers.
     */
    public removeWorkspaceFolder(folderUri: vscode.Uri | string): number {
        if (this.disposed) {
            return 0;
        }
        const rawTarget = typeof folderUri === 'string' ? folderUri.trim() : folderUri.toString();
        if (!rawTarget) {
            return 0;
        }
        const canonicalTarget = ResourceIdentity.getCanonicalUriString(folderUri);
        const normalizedTarget = normalizeCanonicalComparisonUri(rawTarget);
        const targetKeys = new Set<string>([rawTarget, canonicalTarget, normalizedTarget].filter(Boolean));

        let removedCount = 0;
        for (let i = this.runOrder.length - 1; i >= 0; i--) {
            const id = this.runOrder[i];
            const run = this.runsById.get(id);
            if (!run) {
                continue;
            }
            const runWs = run.workspaceId;
            const runWsNorm = normalizeCanonicalComparisonUri(runWs);
            const matchesWorkspace =
                targetKeys.has(runWs) ||
                (runWsNorm.length > 0 && targetKeys.has(runWsNorm)) ||
                (runWs.includes('://') && ResourceIdentity.isUriUnderRoot(runWs, folderUri));

            if (matchesWorkspace) {
                this.runsById.delete(id);
                this.scenarioIndexByRun.delete(id);
                this.scenarioByTestItemId.delete(id);
                this.lastSelectionByRun.delete(id);
                this.activeEventOverheadBytesByRun.delete(id);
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
            this.syncAggregateMemoryCounters();
            this._onDidChange.fire({ kind: 'history_cleared', reason: 'history_cleared' });
        }
        return removedCount;
    }

    /**
     * Returns immutable counts of internal store maps and memory counters for
     * leak verification and resource recovery diagnostics.
     */
    public getInternalResourceCounts(): ExecutionStoreResourceCounts {
        let activeEventOverheadBytes = 0;
        for (const bytes of this.activeEventOverheadBytesByRun.values()) {
            activeEventOverheadBytes += bytes;
        }
        return Object.freeze({
            runsById: this.runsById.size,
            runOrder: this.runOrder.length,
            scenarioIndexByRun: this.scenarioIndexByRun.size,
            scenarioByTestItemId: this.scenarioByTestItemId.size,
            lastSelectionByRun: this.lastSelectionByRun.size,
            activeEventOverheadEntries: this.activeEventOverheadBytesByRun.size,
            activeEventOverheadBytes,
            approxRetainedBytes: this.approxRetainedBytes,
            approxRetainedRecords: this.approxRetainedRecords,
            evictedCompletedRuns: this.evictedCompletedRuns,
            disposed: this.disposed
        });
    }

    public dispose(): void {
        this.disposed = true;
        this.runsById.clear();
        this.scenarioIndexByRun.clear();
        this.scenarioByTestItemId.clear();
        this.lastSelectionByRun.clear();
        this.activeEventOverheadBytesByRun.clear();
        this.pendingBatchChange = undefined;
        this.runOrder.length = 0;
        this.evictedCompletedRuns = 0;
        this.approxRetainedBytes = 0;
        this.approxRetainedRecords = 0;
        this.approxTrimmableBytes = 0;
        this.approxLateDiagnosticRecords = 0;
        this.selection = {
            runId: undefined,
            tab: 'overview',
            scenarioId: undefined,
            exampleId: undefined,
            stepId: undefined,
            showOutput: false
        };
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
        if (outcome === 'errored') {
            const normalizedProcessError: ExecutionError =
                error && typeof error.message === 'string' && error.message.trim().length > 0
                    ? error
                    : {
                          ...(error ?? {}),
                          message: 'Execution process failed without diagnostic output.',
                          isHookOrProcessError: true
                      };
            run.processError = normalizedProcessError;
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
        this.activeEventOverheadBytesByRun.delete(run.id);
        this.pruneCompletedRuns();
        this.enforceGlobalMemoryBudget(run.id);
        this.syncAggregateMemoryCounters();
        this.emitStoreChange({
            kind: 'run_updated',
            runId: run.id,
            reason: 'terminal',
            isTerminalTransition: true
        });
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
        const rawBoundedError = diagnostic.error
            ? this.boundExecutionError(sanitizeExecutionError(diagnostic.error))
            : undefined;
        const boundedError = rawBoundedError
            ? {
                ...rawBoundedError,
                message: redactCommandLogText(rawBoundedError.message),
                ...(rawBoundedError.stackTrace !== undefined
                    ? { stackTrace: redactCommandLogText(rawBoundedError.stackTrace) }
                    : {})
            }
            : undefined;
        const boundedReason = diagnostic.reason.length > 512
            ? `${diagnostic.reason.slice(0, 512)}…`
            : diagnostic.reason;
        const safeDiagnostic: LateExecutionDiagnostic = {
            ...diagnostic,
            reason: boundedReason,
            ...(boundedError ? { error: boundedError } : { error: undefined })
        };
        run.lateDiagnostics.push(safeDiagnostic);
        this.approxRetainedRecords += 1;
        this.approxLateDiagnosticRecords += 1;
        this.approxRetainedBytes += 128 + safeDiagnostic.reason.length * 2 + this.estimateErrorBytes(safeDiagnostic.error);
        this.enforceGlobalMemoryBudget(run.id);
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
            runtimeNodeId?: string;
            customParameterId?: string;
            bindingName?: string;
            executionIdentity?: HistoricalExecutionIdentitySnapshot;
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
            if (
                byItemId &&
                (!seed.runtimeNodeId || !byItemId.runtimeNodeId || byItemId.runtimeNodeId === seed.runtimeNodeId)
            ) {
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
            ...(seed.runtimeNodeId ? { runtimeNodeId: seed.runtimeNodeId } : {}),
            ...(seed.customParameterId ? { customParameterId: seed.customParameterId } : {}),
            ...(seed.bindingName ? { bindingName: seed.bindingName } : {}),
            tags: seed.tags ? Object.freeze([...seed.tags]) as string[] : undefined,
            line: seed.line,
            ...(seed.executionIdentity
                ? { executionIdentity: freezeHistoricalIdentitySnapshot(seed.executionIdentity) }
                : {}),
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
        this.approxRetainedRecords += 1;
        this.approxRetainedBytes += this.estimateScenarioMetadataBytes(scenario) + (scenario.testItemId ? 96 : 48);
        this.enforceGlobalMemoryBudget(run.id);
        return scenario;
    }

    private evictRunById(id: string, countTowardBudgetEvictions: boolean): boolean {
        const idx = this.runOrder.indexOf(id);
        if (idx < 0 && !this.runsById.has(id)) {
            return false;
        }
        this.runsById.delete(id);
        this.scenarioIndexByRun.delete(id);
        this.scenarioByTestItemId.delete(id);
        this.lastSelectionByRun.delete(id);
        this.activeEventOverheadBytesByRun.delete(id);
        if (idx >= 0) {
            this.runOrder.splice(idx, 1);
        }
        if (countTowardBudgetEvictions) {
            this.evictedCompletedRuns++;
        }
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
        return true;
    }

    private pruneCompletedRuns(): void {
        let completedSeen = 0;
        let evictedAny = false;
        for (let i = 0; i < this.runOrder.length; i++) {
            const id = this.runOrder[i];
            const run = this.runsById.get(id);
            if (!run) {
                continue;
            }
            if (isTerminalRunStatus(run.status)) {
                completedSeen++;
                if (completedSeen > this.maxCompletedRuns) {
                    if (this.evictRunById(id, true)) {
                        evictedAny = true;
                    }
                    i--;
                }
            }
        }
        if (evictedAny) {
            this.syncAggregateMemoryCounters();
        }
    }

    private estimateErrorBytes(err: ExecutionError | undefined): number {
        if (!err) {
            return 0;
        }
        return (
            (err.message?.length ?? 0) +
            (err.stackTrace?.length ?? 0) +
            (err.expected?.length ?? 0) +
            (err.actual?.length ?? 0) +
            (err.exceptionType?.length ?? 0)
        ) * 2 + 128;
    }

    private estimateSourceSnapshotsBytes(
        snapshots: Readonly<Record<string, SourceFileSnapshot>> | undefined
    ): number {
        if (!snapshots) {
            return 0;
        }
        let bytes = 0;
        for (const [uri, snap] of Object.entries(snapshots)) {
            bytes += 96 + (uri.length + (snap.uri?.length ?? 0) + (snap.contentHash?.length ?? 0)) * 2;
        }
        return bytes;
    }

    private estimateScenarioMetadataBytes(sc: ScenarioExecution): number {
        let chars =
            (sc.exampleLabel?.length ?? 0) +
            (sc.exampleRowValues?.length ?? 0) +
            (sc.runtimeNodeId?.length ?? 0) +
            (sc.customParameterId?.length ?? 0) +
            (sc.bindingName?.length ?? 0) +
            (sc.skipReason?.length ?? 0);
        if (sc.exampleColumns) {
            for (const col of sc.exampleColumns) {
                chars += col.length;
            }
        }
        if (sc.exampleValues) {
            for (const val of sc.exampleValues) {
                chars += val.length;
            }
        }
        if (sc.tags) {
            for (const tag of sc.tags) {
                chars += tag.length;
            }
        }
        if (sc.executionIdentity) {
            chars +=
                sc.executionIdentity.frameworkId.length +
                sc.executionIdentity.logicalCaseId.length +
                sc.executionIdentity.projectRootCanonicalUri.length +
                (sc.executionIdentity.collectionNode?.runtimeNodeId?.length ?? 0) +
                (sc.executionIdentity.displayTitle?.length ?? 0);
        }
        return 256 + chars * 2;
    }

    private estimateStepMetadataBytes(st: StepExecution): number {
        const chars =
            (st.text?.length ?? 0) +
            (st.implementationName?.length ?? 0) +
            (st.implementationPattern?.length ?? 0);
        return 128 + chars * 2;
    }

    private estimateRunIndexBytes(runId: string): number {
        const scIdxSize = this.scenarioIndexByRun.get(runId)?.size ?? 0;
        const itemIdxSize = this.scenarioByTestItemId.get(runId)?.size ?? 0;
        const selOverhead = this.lastSelectionByRun.has(runId) ? 64 : 0;
        return (scIdxSize + itemIdxSize) * 48 + selOverhead;
    }

    private estimateRunMemory(run: ExecutionRun): {
        bytes: number;
        records: number;
        trimmableBytes: number;
        lateDiagnosticRecords: number;
        indexBytes: number;
        snapshotBytes: number;
        activeEventBytes: number;
    } {
        const runOutputBytes = run.output.length * 2;
        const snapshotBytes = this.estimateSourceSnapshotsBytes(run.sourceSnapshots);
        const indexBytes = this.estimateRunIndexBytes(run.id);
        const activeEventBytes = isTerminalRunStatus(run.status)
            ? 0
            : (this.activeEventOverheadBytesByRun.get(run.id) ?? 0);
        let bytes =
            512 +
            runOutputBytes +
            snapshotBytes +
            indexBytes +
            activeEventBytes +
            this.estimateErrorBytes(run.processError);
        let trimmableBytes = runOutputBytes;
        let records = 0;

        for (const sc of run.scenarios) {
            records++;
            const scOutputBytes = sc.output.length * 2;
            trimmableBytes += scOutputBytes;
            bytes += this.estimateScenarioMetadataBytes(sc) + scOutputBytes + this.estimateErrorBytes(sc.error);
            for (const st of sc.steps) {
                records++;
                const stOutputBytes = (st.output?.length ?? 0) * 2;
                trimmableBytes += stOutputBytes;
                bytes += this.estimateStepMetadataBytes(st) + stOutputBytes + this.estimateErrorBytes(st.error);
            }
        }

        let lateDiagnosticRecords = 0;
        if (run.lateDiagnostics) {
            for (const d of run.lateDiagnostics) {
                records++;
                lateDiagnosticRecords++;
                bytes += 128 + d.reason.length * 2 + this.estimateErrorBytes(d.error);
            }
        }

        return {
            bytes,
            records,
            trimmableBytes,
            lateDiagnosticRecords,
            indexBytes,
            snapshotBytes,
            activeEventBytes
        };
    }

    private computeAggregateMemory(): {
        bytes: number;
        records: number;
        trimmableBytes: number;
        lateDiagnosticRecords: number;
    } {
        let bytes = 0;
        let records = 0;
        let trimmableBytes = 0;
        let lateDiagnosticRecords = 0;
        for (const run of this.getAllRuns()) {
            const est = this.estimateRunMemory(run);
            bytes += est.bytes;
            records += est.records;
            trimmableBytes += est.trimmableBytes;
            lateDiagnosticRecords += est.lateDiagnosticRecords;
        }
        return { bytes, records, trimmableBytes, lateDiagnosticRecords };
    }

    private syncAggregateMemoryCounters(): void {
        const synced = this.computeAggregateMemory();
        this.approxRetainedBytes = synced.bytes;
        this.approxRetainedRecords = synced.records;
        this.approxTrimmableBytes = synced.trimmableBytes;
        this.approxLateDiagnosticRecords = synced.lateDiagnosticRecords;
    }

    private hasEvictableCompletedRuns(protectedRunId?: string): boolean {
        for (const id of this.runOrder) {
            if (id === protectedRunId) {
                continue;
            }
            const run = this.runsById.get(id);
            if (run && isTerminalRunStatus(run.status)) {
                return true;
            }
        }
        return false;
    }

    private trimBufferToBytes(
        current: string,
        maxBytes: number,
        prevOmitted: number
    ): { value: string; removedBytes: number; omittedChars: number; changed: boolean } {
        const currentBytes = current.length * 2;
        if (currentBytes <= maxBytes) {
            return { value: current, removedBytes: 0, omittedChars: prevOmitted, changed: false };
        }
        const allowedChars = Math.max(0, Math.floor(maxBytes / 2));
        let nextValue: string;
        if (allowedChars === 0) {
            nextValue = '';
        } else if (allowedChars <= OUTPUT_TRIMMED_MARKER.length) {
            nextValue = OUTPUT_TRIMMED_MARKER.slice(0, allowedChars);
        } else {
            const marker = OUTPUT_TRUNCATION_MARKER;
            const keepChars = Math.max(0, allowedChars - marker.length);
            nextValue = keepChars > 0 ? current.slice(0, keepChars) + marker : OUTPUT_TRIMMED_MARKER.slice(0, allowedChars);
        }
        const removedChars = Math.max(0, current.length - nextValue.length);
        return {
            value: nextValue,
            removedBytes: (current.length - nextValue.length) * 2,
            omittedChars: prevOmitted + removedChars,
            changed: true
        };
    }

    private trimRunVerboseLogs(run: ExecutionRun, excessBytes: number): number {
        let reclaimed = 0;
        if (excessBytes <= 0) {
            return 0;
        }

        const trimStepOutputs = (onlyNonFailing: boolean) => {
            for (const sc of run.scenarios) {
                for (const st of sc.steps) {
                    if (reclaimed >= excessBytes) {
                        return;
                    }
                    if (!st.output || st.output.length === 0) {
                        continue;
                    }
                    if (onlyNonFailing && isFailureStatus(st.status)) {
                        continue;
                    }
                    const targetBytes = Math.max(0, st.output.length * 2 - (excessBytes - reclaimed));
                    const trimmed = this.trimBufferToBytes(st.output, targetBytes, st.outputOmittedChars ?? 0);
                    if (trimmed.changed) {
                        st.output = trimmed.value;
                        st.outputTruncated = true;
                        st.outputOmittedChars = trimmed.omittedChars;
                        run.memoryTrimmed = true;
                        reclaimed += trimmed.removedBytes;
                    }
                }
            }
        };

        const trimScenarioOutputs = (onlyNonFailing: boolean) => {
            for (const sc of run.scenarios) {
                if (reclaimed >= excessBytes) {
                    return;
                }
                if (!sc.output || sc.output.length === 0) {
                    continue;
                }
                if (onlyNonFailing && isFailureStatus(sc.status)) {
                    continue;
                }
                const targetBytes = Math.max(0, sc.output.length * 2 - (excessBytes - reclaimed));
                const trimmed = this.trimBufferToBytes(sc.output, targetBytes, sc.outputOmittedChars ?? 0);
                if (trimmed.changed) {
                    sc.output = trimmed.value;
                    sc.outputTruncated = true;
                    sc.outputOmittedChars = trimmed.omittedChars;
                    run.memoryTrimmed = true;
                    reclaimed += trimmed.removedBytes;
                }
            }
        };

        // Prioritize keeping errors and failing scenario logs over passing/step logs
        trimStepOutputs(true);
        if (reclaimed < excessBytes) {
            trimScenarioOutputs(true);
        }
        if (reclaimed < excessBytes) {
            trimStepOutputs(false);
        }
        if (reclaimed < excessBytes) {
            trimScenarioOutputs(false);
        }
        if (reclaimed < excessBytes && run.output.length > 0) {
            const targetBytes = Math.max(0, run.output.length * 2 - (excessBytes - reclaimed));
            const trimmed = this.trimBufferToBytes(run.output, targetBytes, run.outputOmittedChars ?? 0);
            if (trimmed.changed) {
                run.output = trimmed.value;
                run.outputTruncated = true;
                run.outputOmittedChars = trimmed.omittedChars;
                run.memoryTrimmed = true;
                reclaimed += trimmed.removedBytes;
            }
        }

        return reclaimed;
    }

    /**
     * Enforces the global aggregate byte and record budgets across all retained runs:
     * 1. Deterministically evicts oldest completed runs first (never evicting active runs).
     * 2. Trims verbose log buffers on remaining completed runs while preserving statuses & errors.
     * 3. Under extreme concurrent pressure, trims verbose log buffers on active runs (oldest/non-protected
     *    first, passing logs before failing logs) while preserving active statuses, counts, and errors.
     * 4. Trims late diagnostics if aggregate record counts still exceed `maxTotalRetainedRecords`.
     */
    private enforceGlobalMemoryBudget(protectedRunId?: string): void {
        const bytesExceeded = this.approxRetainedBytes > this.maxTotalRetainedBytes;
        const recordsExceeded = this.approxRetainedRecords > this.maxTotalRetainedRecords;

        // O(1) fast path: conservative incremental upper-bound counters stay below caps
        if (!bytesExceeded && !recordsExceeded) {
            return;
        }

        // O(1) active-floor guard: avoid O(N^2) rescans when no evictable completed runs,
        // trimmable log buffers, or late diagnostics remain to be reclaimed.
        const canEvictCompleted = this.hasEvictableCompletedRuns(protectedRunId);
        const canTrimLogs = bytesExceeded && this.approxTrimmableBytes > 0;
        const canDropLateDiagnostics = recordsExceeded && this.approxLateDiagnosticRecords > 0;
        if (!canEvictCompleted && !canTrimLogs && !canDropLateDiagnostics) {
            return;
        }

        const totals = this.computeAggregateMemory();
        if (totals.bytes <= this.maxTotalRetainedBytes && totals.records <= this.maxTotalRetainedRecords) {
            this.approxRetainedBytes = totals.bytes;
            this.approxRetainedRecords = totals.records;
            this.approxTrimmableBytes = totals.trimmableBytes;
            this.approxLateDiagnosticRecords = totals.lateDiagnosticRecords;
            return;
        }

        // Phase 1: Deterministically evict oldest completed runs (tail of runOrder -> head)
        for (let i = this.runOrder.length - 1; i >= 0; i--) {
            if (totals.bytes <= this.maxTotalRetainedBytes && totals.records <= this.maxTotalRetainedRecords) {
                break;
            }
            const id = this.runOrder[i];
            if (id === protectedRunId) {
                continue; // Never self-evict a run whose terminal state is being finalized
            }
            const run = this.runsById.get(id);
            if (!run || !isTerminalRunStatus(run.status)) {
                continue; // Never evict active runs
            }
            const est = this.estimateRunMemory(run);
            this.evictRunById(id, true);
            totals.bytes = Math.max(0, totals.bytes - est.bytes);
            totals.records = Math.max(0, totals.records - est.records);
        }

        // Phase 2: Trim verbose logs on remaining completed runs (oldest first)
        if (totals.bytes > this.maxTotalRetainedBytes) {
            for (let i = this.runOrder.length - 1; i >= 0 && totals.bytes > this.maxTotalRetainedBytes; i--) {
                const run = this.runsById.get(this.runOrder[i]);
                if (!run || !isTerminalRunStatus(run.status)) {
                    continue;
                }
                const reclaimed = this.trimRunVerboseLogs(run, totals.bytes - this.maxTotalRetainedBytes);
                totals.bytes = Math.max(0, totals.bytes - reclaimed);
            }
        }

        // Phase 3: Trim verbose logs on active runs under extreme concurrent pressure
        // (oldest non-protected active runs first, then protected active run; statuses & errors preserved)
        if (totals.bytes > this.maxTotalRetainedBytes) {
            const activeIdsOldestFirst: string[] = [];
            for (let i = this.runOrder.length - 1; i >= 0; i--) {
                const id = this.runOrder[i];
                const run = this.runsById.get(id);
                if (run && !isTerminalRunStatus(run.status) && id !== protectedRunId) {
                    activeIdsOldestFirst.push(id);
                }
            }
            if (protectedRunId && this.runsById.has(protectedRunId)) {
                const protectedRun = this.runsById.get(protectedRunId)!;
                if (!isTerminalRunStatus(protectedRun.status)) {
                    activeIdsOldestFirst.push(protectedRunId);
                }
            }
            for (const id of activeIdsOldestFirst) {
                if (totals.bytes <= this.maxTotalRetainedBytes) {
                    break;
                }
                const run = this.runsById.get(id);
                if (!run) {
                    continue;
                }
                const reclaimed = this.trimRunVerboseLogs(run, totals.bytes - this.maxTotalRetainedBytes);
                totals.bytes = Math.max(0, totals.bytes - reclaimed);
            }
        }

        // Phase 4: Trim lateDiagnostics if record budget is still exceeded
        if (totals.records > this.maxTotalRetainedRecords) {
            for (let i = this.runOrder.length - 1; i >= 0 && totals.records > this.maxTotalRetainedRecords; i--) {
                const run = this.runsById.get(this.runOrder[i]);
                if (!run?.lateDiagnostics || run.lateDiagnostics.length === 0) {
                    continue;
                }
                // Drop non-error diagnostics first
                for (let j = 0; j < run.lateDiagnostics.length && totals.records > this.maxTotalRetainedRecords; ) {
                    if (!run.lateDiagnostics[j].error) {
                        run.lateDiagnostics.splice(j, 1);
                        totals.records--;
                        run.memoryTrimmed = true;
                    } else {
                        j++;
                    }
                }
                while (run.lateDiagnostics.length > 0 && totals.records > this.maxTotalRetainedRecords) {
                    run.lateDiagnostics.shift();
                    totals.records--;
                    run.memoryTrimmed = true;
                }
            }
        }

        this.syncAggregateMemoryCounters();
    }

    private boundTextField(
        text: string,
        maxChars: number,
        marker: string
    ): { value: string; truncated: boolean; omittedChars: number } {
        if (text.length <= maxChars) {
            return { value: text, truncated: false, omittedChars: 0 };
        }
        const keep = Math.max(0, maxChars - marker.length);
        const value = keep > 0 ? text.slice(0, keep) + marker : text.slice(0, maxChars);
        return {
            value,
            truncated: true,
            omittedChars: Math.max(0, text.length - keep)
        };
    }

    private boundExecutionError(error: ExecutionError | undefined): ExecutionError | undefined {
        if (!error) {
            return undefined;
        }
        let truncated = Boolean(error.truncated);
        let omittedChars = error.omittedChars ?? 0;

        const msg = this.boundTextField(error.message, this.maxErrorTextChars, ERROR_TRUNCATION_MARKER);
        if (msg.truncated) {
            truncated = true;
            omittedChars += msg.omittedChars;
        }

        let stackTrace = error.stackTrace;
        if (stackTrace !== undefined) {
            const st = this.boundTextField(stackTrace, this.maxErrorTextChars, ERROR_TRUNCATION_MARKER);
            stackTrace = st.value;
            if (st.truncated) {
                truncated = true;
                omittedChars += st.omittedChars;
            }
        }

        let expected = error.expected;
        if (expected !== undefined) {
            const exp = this.boundTextField(expected, this.maxErrorTextChars, ERROR_TRUNCATION_MARKER);
            expected = exp.value;
            if (exp.truncated) {
                truncated = true;
                omittedChars += exp.omittedChars;
            }
        }

        let actual = error.actual;
        if (actual !== undefined) {
            const act = this.boundTextField(actual, this.maxErrorTextChars, ERROR_TRUNCATION_MARKER);
            actual = act.value;
            if (act.truncated) {
                truncated = true;
                omittedChars += act.omittedChars;
            }
        }

        if (!truncated) {
            return error;
        }
        return {
            ...error,
            message: msg.value,
            stackTrace,
            expected,
            actual,
            truncated: true,
            omittedChars
        };
    }

    private appendBounded(
        current: string,
        chunk: string,
        maxChars: number,
        prevOmittedChars: number = 0,
        alreadyTruncated: boolean = false
    ): { value: string; truncated: boolean; omittedChars: number } {
        if (alreadyTruncated || current.length >= maxChars) {
            // Avoid allocating huge incoming chunks once already truncated
            return {
                value: current,
                truncated: true,
                omittedChars: prevOmittedChars + chunk.length
            };
        }
        if (current.length + chunk.length <= maxChars) {
            return {
                value: current + chunk,
                truncated: false,
                omittedChars: prevOmittedChars
            };
        }

        // Fit visible truncation marker strictly within maxChars without allocating full combined huge chunk
        const marker = OUTPUT_TRUNCATION_MARKER;
        const keepTotal = Math.max(0, maxChars - marker.length);
        let prefix: string;
        let keptFromChunk = 0;
        if (keepTotal === 0) {
            const remaining = Math.max(0, maxChars - current.length);
            prefix = (current + chunk.slice(0, remaining)).slice(0, maxChars);
            keptFromChunk = Math.min(chunk.length, remaining);
        } else if (current.length >= keepTotal) {
            prefix = current.slice(0, keepTotal) + marker;
            keptFromChunk = 0;
        } else {
            keptFromChunk = keepTotal - current.length;
            prefix = current + chunk.slice(0, keptFromChunk) + marker;
        }
        const droppedChars = Math.max(0, current.length + chunk.length - (keepTotal > 0 ? keepTotal : prefix.length));
        return {
            value: prefix,
            truncated: true,
            omittedChars: prevOmittedChars + droppedChars
        };
    }
}
