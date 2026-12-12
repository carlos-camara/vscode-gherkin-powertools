import * as vscode from 'vscode';
import {
    ExecutionRun,
    ExecutionSelectionState,
    InspectorTab,
    NormalizedExecutionEvent,
    ScenarioExecution,
    StepExecution,
    isFailureStatus,
    isTerminalRunStatus,
    isTerminalScenarioStatus,
    normalizeStatus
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
    private sequenceCounter = 0;

    private selection: ExecutionSelectionState = {
        runId: undefined,
        tab: 'overview',
        scenarioId: undefined,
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
                const run: ExecutionRun = {
                    id: event.runId,
                    sequenceNumber: this.sequenceCounter,
                    name: event.name,
                    framework: event.framework,
                    mode: event.mode,
                    workspaceId: event.workspaceId,
                    workspaceName: event.workspaceName,
                    projectName: event.projectName,
                    status: 'running',
                    capabilities: { ...event.capabilities },
                    startTime: event.timestamp,
                    totalSelected: Math.max(0, event.totalSelected),
                    scenarios: [],
                    output: ''
                };
                this.runsById.set(run.id, run);
                this.scenarioIndexByRun.set(run.id, new Map());
                this.runOrder.unshift(run.id);

                // Automatically focus the newly started run on Overview unless the user is actively viewing another active run
                const currentSelected = this.selection.runId ? this.runsById.get(this.selection.runId) : undefined;
                if (!currentSelected || isTerminalRunStatus(currentSelected.status)) {
                    this.selection = {
                        ...this.selection,
                        runId: run.id,
                        tab: 'overview',
                        scenarioId: undefined,
                        showOutput: false
                    };
                    this._onDidChangeSelection.fire({ ...this.selection });
                }

                this._onDidChange.fire({ kind: 'run_added', runId: run.id });
                return;
            }

            case 'scenario_enqueued': {
                const run = this.runsById.get(event.runId);
                if (!run) {
                    return;
                }
                const scenarioMap = this.scenarioIndexByRun.get(run.id)!;
                if (scenarioMap.has(event.scenario.id)) {
                    return; // Duplicate enqueue ignored
                }
                const scenario: ScenarioExecution = {
                    id: event.scenario.id,
                    testItemId: event.scenario.testItemId,
                    workspaceId: run.workspaceId,
                    workspaceName: run.workspaceName,
                    framework: run.framework,
                    featureId: event.scenario.featureId,
                    featureName: event.scenario.featureName,
                    featureUri: event.scenario.featureUri,
                    scenarioId: event.scenario.scenarioId,
                    scenarioName: event.scenario.scenarioName,
                    exampleId: event.scenario.exampleId,
                    exampleLabel: event.scenario.exampleLabel,
                    isOutlineExample: event.scenario.isOutlineExample,
                    tags: event.scenario.tags ? [...event.scenario.tags] : undefined,
                    line: event.scenario.line,
                    status: 'pending',
                    steps: [],
                    output: '',
                    timingComplete: true
                };
                run.scenarios.push(scenario);
                scenarioMap.set(scenario.id, scenario);
                if (run.scenarios.length > run.totalSelected) {
                    run.totalSelected = run.scenarios.length;
                }
                this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                return;
            }

            case 'scenario_started': {
                const run = this.runsById.get(event.runId);
                if (!run || isTerminalRunStatus(run.status)) {
                    return;
                }
                const scenario = this.getOrCreateScenario(run, {
                    id: event.scenarioId,
                    testItemId: event.testItemId,
                    featureId: event.featureId || 'unknown-feature',
                    featureName: event.featureName || 'Unknown Feature',
                    featureUri: event.featureUri,
                    scenarioId: event.scenarioId,
                    scenarioName: event.scenarioName || 'Unnamed Scenario',
                    exampleId: event.exampleId,
                    exampleLabel: event.exampleLabel,
                    isOutlineExample: Boolean(event.isOutlineExample),
                    tags: event.tags,
                    line: event.line
                });
                if (event.tags && event.tags.length > 0 && (!scenario.tags || scenario.tags.length === 0)) {
                    scenario.tags = [...event.tags];
                }

                // Guard against late out-of-order start after terminal finish
                if (isTerminalScenarioStatus(scenario.status)) {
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
                if (!run || isTerminalRunStatus(run.status)) {
                    return;
                }
                const scenario = this.scenarioIndexByRun.get(run.id)?.get(event.scenarioId);
                if (!scenario || isTerminalScenarioStatus(scenario.status)) {
                    return;
                }
                const existing = scenario.steps.find(s => s.id === event.stepId);
                if (existing) {
                    if (!isTerminalScenarioStatus(existing.status)) {
                        existing.status = 'running';
                        if (event.timestamp !== undefined && existing.startTime === undefined) {
                            existing.startTime = event.timestamp;
                        }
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
                const scenario = this.scenarioIndexByRun.get(run.id)?.get(event.scenarioId);
                if (!scenario) {
                    return;
                }
                const status = normalizeStatus(event.status);
                const existing = scenario.steps.find(s => s.id === event.stepId);
                if (existing) {
                    // Ignore duplicate identical terminal step events
                    if (isTerminalScenarioStatus(existing.status) && existing.status === status && existing.durationMs === event.durationMs) {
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
                    if (event.durationMs !== undefined && Number.isFinite(event.durationMs)) {
                        existing.durationMs = Math.max(0, event.durationMs);
                    } else if (existing.startTime !== undefined && existing.endTime !== undefined) {
                        existing.durationMs = Math.max(0, existing.endTime - existing.startTime);
                    }
                    if (event.location) {
                        existing.location = event.location;
                    }
                    if (event.implementationLocation) {
                        existing.implementationLocation = event.implementationLocation;
                    }
                    if (event.error) {
                        existing.error = event.error;
                    }
                    if (event.output) {
                        existing.output = existing.output ? `${existing.output}\n${event.output}` : event.output;
                    }
                } else {
                    const computedDuration =
                        event.durationMs !== undefined && Number.isFinite(event.durationMs)
                            ? Math.max(0, event.durationMs)
                            : event.startTime !== undefined && event.endTime !== undefined
                                ? Math.max(0, event.endTime - event.startTime)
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
                        location: event.location,
                        implementationLocation: event.implementationLocation,
                        error: event.error,
                        output: event.output,
                        isHook: event.isHook,
                        hookKind: event.hookKind
                    };
                    scenario.steps.push(step);
                }

                if (event.error && isFailureStatus(status) && !scenario.error) {
                    scenario.error = event.error;
                }
                if (event.durationMs === undefined && status !== 'skipped' && status !== 'pending') {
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
                const scenario = this.scenarioIndexByRun.get(run.id)?.get(event.scenarioId);
                if (!scenario) {
                    return;
                }
                const nextStatus = normalizeStatus(event.status);
                // Ignore duplicate terminal finish with same status
                if (isTerminalScenarioStatus(scenario.status) && scenario.status === nextStatus && scenario.endTime !== undefined) {
                    return;
                }
                scenario.status = nextStatus;
                if (event.endTime !== undefined) {
                    scenario.endTime = event.endTime;
                }
                if (event.durationMs !== undefined && Number.isFinite(event.durationMs)) {
                    scenario.durationMs = Math.max(0, event.durationMs);
                } else if (scenario.startTime !== undefined && scenario.endTime !== undefined) {
                    scenario.durationMs = Math.max(0, scenario.endTime - scenario.startTime);
                } else {
                    const stepDurations = scenario.steps
                        .map(s => s.durationMs)
                        .filter((d): d is number => typeof d === 'number' && Number.isFinite(d));
                    if (stepDurations.length > 0 && stepDurations.length === scenario.steps.filter(s => s.status !== 'skipped').length) {
                        scenario.durationMs = stepDurations.reduce((sum, d) => sum + d, 0);
                    }
                }
                if (event.error) {
                    scenario.error = event.error;
                }
                if (event.skipReason) {
                    scenario.skipReason = event.skipReason;
                }
                if (event.timingComplete !== undefined) {
                    scenario.timingComplete = event.timingComplete;
                } else if (scenario.durationMs === undefined && nextStatus !== 'skipped' && nextStatus !== 'cancelled') {
                    scenario.timingComplete = false;
                }

                // Mark any still-running step as terminated consistently
                for (const step of scenario.steps) {
                    if (step.status === 'running') {
                        step.status = isFailureStatus(nextStatus) ? nextStatus : 'skipped';
                    }
                }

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
                if (!run || isTerminalRunStatus(run.status)) {
                    return;
                }
                run.status = 'cancelled';
                run.endTime = event.timestamp;
                run.durationMs = Math.max(0, event.timestamp - run.startTime);
                for (const scenario of run.scenarios) {
                    if (!isTerminalScenarioStatus(scenario.status)) {
                        scenario.status = 'cancelled';
                        for (const step of scenario.steps) {
                            if (!isTerminalScenarioStatus(step.status)) {
                                step.status = 'cancelled';
                            }
                        }
                    }
                }
                this.pruneCompletedRuns();
                this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                return;
            }

            case 'run_errored': {
                const run = this.runsById.get(event.runId);
                if (!run) {
                    return;
                }
                run.processError = event.error;
                run.status = 'errored';
                run.endTime = event.timestamp;
                run.durationMs = Math.max(0, event.timestamp - run.startTime);
                for (const scenario of run.scenarios) {
                    if (scenario.status === 'running') {
                        scenario.status = 'errored';
                        if (!scenario.error) {
                            scenario.error = event.error;
                        }
                    }
                }
                this.pruneCompletedRuns();
                this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
                return;
            }

            case 'run_finished': {
                const run = this.runsById.get(event.runId);
                if (!run || isTerminalRunStatus(run.status)) {
                    return;
                }
                run.endTime = event.timestamp;
                run.durationMs = Math.max(0, event.timestamp - run.startTime);

                // Finalize any non-terminal scenarios
                for (const scenario of run.scenarios) {
                    if (!isTerminalScenarioStatus(scenario.status)) {
                        scenario.status = 'skipped';
                    }
                }

                if (event.status) {
                    run.status = event.status;
                } else if (run.processError) {
                    run.status = 'errored';
                } else if (run.scenarios.some(s => isFailureStatus(s.status))) {
                    run.status = 'failed';
                } else {
                    run.status = 'passed';
                }

                this.pruneCompletedRuns();
                this._onDidChange.fire({ kind: 'run_updated', runId: run.id });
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
            if (candidate && isTerminalRunStatus(candidate.status) && candidate.workspaceId === current.workspaceId) {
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

    public selectRun(runId: string | undefined, scenarioId?: string): void {
        if (runId !== undefined && !this.runsById.has(runId)) {
            return;
        }
        const runChanged = this.selection.runId !== runId;
        this.selection = {
            ...this.selection,
            runId,
            scenarioId: scenarioId !== undefined ? scenarioId : (runChanged ? undefined : this.selection.scenarioId)
        };
        this._onDidChangeSelection.fire({ ...this.selection });
    }

    public selectTab(tab: InspectorTab, scenarioId?: string): void {
        this.selection = {
            ...this.selection,
            tab,
            scenarioId: scenarioId !== undefined ? scenarioId : this.selection.scenarioId
        };
        this._onDidChangeSelection.fire({ ...this.selection });
    }

    public selectScenario(scenarioId: string | undefined, tab?: InspectorTab): void {
        this.selection = {
            ...this.selection,
            scenarioId,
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
     * Caches a lazily resolved step implementation location on an existing step
     * without re-running step matching unnecessarily.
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
        if (!step) {
            return;
        }
        step.implementationLocation = location;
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
                this.runOrder.splice(i, 1);
                removedCount++;
            }
        }

        if (this.selection.runId && !this.runsById.has(this.selection.runId)) {
            const nextRun = this.getLatestRun();
            this.selection = {
                ...this.selection,
                runId: nextRun?.id,
                scenarioId: undefined
            };
            this._onDidChangeSelection.fire({ ...this.selection });
        }

        if (removedCount > 0) {
            this._onDidChange.fire({ kind: 'history_cleared' });
        }
        return removedCount;
    }

    public findScenarioByTestItemId(testItemId: string): { run: ExecutionRun; scenario: ScenarioExecution } | undefined {
        for (const run of this.getAllRuns()) {
            const match = run.scenarios.find(s => s.testItemId === testItemId || s.id === testItemId);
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
        this.runOrder.length = 0;
        this._onDidChange.dispose();
        this._onDidChangeSelection.dispose();
    }

    private getOrCreateScenario(
        run: ExecutionRun,
        seed: {
            id: string;
            testItemId?: string;
            featureId: string;
            featureName: string;
            featureUri?: string;
            scenarioId: string;
            scenarioName: string;
            exampleId?: string;
            exampleLabel?: string;
            isOutlineExample: boolean;
            tags?: string[];
            line?: number;
        }
    ): ScenarioExecution {
        const scenarioMap = this.scenarioIndexByRun.get(run.id)!;
        const existing = scenarioMap.get(seed.id);
        if (existing) {
            return existing;
        }
        const scenario: ScenarioExecution = {
            id: seed.id,
            testItemId: seed.testItemId,
            workspaceId: run.workspaceId,
            workspaceName: run.workspaceName,
            framework: run.framework,
            featureId: seed.featureId,
            featureName: seed.featureName,
            featureUri: seed.featureUri,
            scenarioId: seed.scenarioId,
            scenarioName: seed.scenarioName,
            exampleId: seed.exampleId,
            exampleLabel: seed.exampleLabel,
            isOutlineExample: seed.isOutlineExample,
            tags: seed.tags ? [...seed.tags] : undefined,
            line: seed.line,
            status: 'pending',
            steps: [],
            output: '',
            timingComplete: true
        };
        run.scenarios.push(scenario);
        scenarioMap.set(scenario.id, scenario);
        if (run.scenarios.length > run.totalSelected) {
            run.totalSelected = run.scenarios.length;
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
                    this.runOrder.splice(i, 1);
                    i--;
                    if (this.selection.runId === id) {
                        this.selection = {
                            ...this.selection,
                            runId: this.getLatestRun()?.id,
                            scenarioId: undefined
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
