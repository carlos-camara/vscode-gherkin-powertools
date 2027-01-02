import * as vscode from 'vscode';
import {
    ExecutionRun,
    InspectorTab,
    InspectorUiState,
    ScenarioExecution,
    SourceLocationRef,
    StepExecution,
    computeRunComparisonDelta,
    createDefaultInspectorUiState,
    formatActionableErrorMessage,
    formatExecutionReportCsv,
    formatExecutionReportJson,
    formatExecutionSummaryMarkdown,
    isFailureStatus,
    isTerminalRunStatus,
    normalizeCanonicalComparisonUri,
    redactSensitiveFailureText,
    resolveBaselineRun,
    stripAnsi
} from '../models';
import { ExecutionResultStore, ExecutionStoreChangeEvent } from '../store';
import { SymbolCache } from '../../cache';
import { logger } from '../../logger';
import { generateWebviewNonce, isAllowedOpenFileUri } from '../../webview/security';
import { SourceLocationPresenter } from '../../utils/sourceLocationPresenter';
import { getUriBaseName, isAllowedRunSourceUri, probeNavigationTarget } from '../../utils/sourceNavigation';
import { requireWorkspaceTrust } from '../../utils/workspaceTrust';
import { dialectService } from '../../dialect';
import {
    ExecutionSidebarVisibilitySource,
    ExecutionTargetRunner,
    InspectorHostMessage,
    InspectorSnapshot,
    InspectorUpdateMetrics
} from './types';
import {
    ALLOWED_INSPECTOR_HOST_COMMANDS,
    INSPECTOR_PROTOCOL_VERSION,
    validateInspectorMessage
} from './messageValidation';
import {
    SourceFileLiveProbe,
    assessSingleScenarioSourceFreshness,
    buildInspectorSnapshot,
    buildRedactedRunOutput,
    buildScenarioDetailView,
    probeRunSourceFilesAsync,
    resolveSelectionForRun,
    resolveWorkspaceRootForRun
} from './viewModels';
import { getExecutionInspectorHtml } from './htmlTemplate';
import {
    buildPersistedInspectorViewState,
    getCurrentWorkspaceStateSignature,
    loadPersistedInspectorState,
    reconcileInspectorUiStateForRun,
    savePersistedInspectorState
} from '../../webview/statePersistence';

const MAX_COALESCED_OUTPUT_PATCH_CHARS = 64 * 1024;

interface PendingOutputPatch {
    runId: string;
    outputDelta: string;
    scenarioId?: string;
    scenarioOutputDelta?: string;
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
    private workspaceSignature: string = getCurrentWorkspaceStateSignature();
    private activeRunIdForUi: string | undefined;
    private disposed = false;

    private updateVersion = 0;
    private snapshotRevision = 0;
    private dirtyData = false;
    private dirtySelection = false;
    private deliveryDesynced = false;
    private retryScheduled = false;
    private panelHasSyncedBaseline = false;
    private lastSyncedRunId: string | undefined;
    private lastSyncedCompareRunId: string | undefined;
    private pendingOutputPatch: PendingOutputPatch | undefined;
    private suppressSelectionPush = false;
    private cachedSourceProbesRunId: string | undefined;
    private cachedSourceProbes = new Map<string, SourceFileLiveProbe>();
    private cachedSourceProbesAt = 0;
    private sourceProbeRefreshInFlight = false;

    private readonly metrics: InspectorUpdateMetrics = {
        fullSnapshotsSent: 0,
        incrementalPatchesSent: 0,
        selectionPatchesSent: 0,
        outputPatchesSent: 0,
        detailPatchesSent: 0,
        staleDetailRequestsIgnored: 0,
        skippedWhileHidden: 0,
        droppedDeliveries: 0,
        coalescedEvents: 0,
        terminalFlushes: 0,
        resyncsOnRevealOrReopen: 0
    };

    constructor(
        private readonly store: ExecutionResultStore,
        private readonly symbolCache: SymbolCache,
        private readonly runner: ExecutionTargetRunner,
        throttleMs: number = 100,
        private readonly sidebarVisibility?: ExecutionSidebarVisibilitySource,
        private readonly workspaceState?: vscode.Memento,
        private readonly writeClipboard: (text: string) => Promise<void> = (text) => Promise.resolve(vscode.env.clipboard.writeText(text))
    ) {
        this.throttleMs = throttleMs;
        this.restorePersistedViewState();
        this.activeRunIdForUi = this.store.getSelectedRun()?.id;
        this.disposables.push(
            this.store.onDidChange((event) => this.handleStoreChange(event)),
            this.store.onDidChangeSelection(() => this.handleSelectionOrVisibilityChange())
        );
        if (typeof vscode.workspace.onDidChangeWorkspaceFolders === 'function') {
            this.disposables.push(
                vscode.workspace.onDidChangeWorkspaceFolders(() => {
                    this.handleWorkspaceFoldersChanged();
                })
            );
        }
        if (typeof vscode.workspace.onDidGrantWorkspaceTrust === 'function') {
            this.disposables.push(
                vscode.workspace.onDidGrantWorkspaceTrust(() => {
                    if (this.disposed) {
                        return;
                    }
                    this.dirtyData = true;
                    if (this.panel?.visible) {
                        this.pushUpdateImmediate();
                    }
                })
            );
        }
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
                    this.handleSelectionOrVisibilityChange();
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
        this.suppressSelectionPush = true;
        try {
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
        } finally {
            this.suppressSelectionPush = false;
        }
        const activeStep = this.store.getSelection().stepId;
        const selectedRun = this.store.getSelectedRun();
        this.uiState = reconcileInspectorUiStateForRun(this.uiState, this.activeRunIdForUi, selectedRun);
        this.activeRunIdForUi = selectedRun?.id;
        if (activeStep !== undefined) {
            this.uiState.selectedStepId = activeStep;
        }
        this.persistCurrentViewState();

        if (this.panel) {
            const wasHidden = !this.isPanelVisible();
            this.retryScheduled = false;
            this.panel.reveal(options?.viewColumn ?? this.panel.viewColumn ?? vscode.ViewColumn.Active);
            if (
                wasHidden ||
                this.dirtyData ||
                this.deliveryDesynced ||
                this.pendingOutputPatch !== undefined ||
                this.lastSyncedRunId !== this.store.getSelectedRun()?.id ||
                this.lastSyncedCompareRunId !== this.compareRunId
            ) {
                this.metrics.resyncsOnRevealOrReopen++;
                this.pushUpdateImmediate();
            } else {
                this.pushSelectionOrFullUpdate();
            }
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
        try {
            const nonce = generateWebviewNonce();
            const cspSource = panel.webview.cspSource || '';
            const initialRevision = ++this.snapshotRevision;
            const initialSnapshot = this.buildSnapshotForPanel(initialRevision);
            this.updateVersion = 1;
            this.dirtyData = false;
            this.dirtySelection = false;
            this.deliveryDesynced = false;
            this.retryScheduled = false;
            this.pendingOutputPatch = undefined;
            this.panelHasSyncedBaseline = true;
            this.lastSyncedRunId = initialSnapshot.selectedRun?.id;
            this.lastSyncedCompareRunId = this.compareRunId;
            panel.webview.html = getExecutionInspectorHtml({ nonce, cspSource, initialSnapshot });

            this.panelDisposables.push(
                panel.onDidDispose(() => {
                    if (!this.disposed) {
                        this.dismissedRunId = this.store.getSelectedRun()?.id ?? '__empty__';
                    }
                    this.cleanupPanel();
                }),
                panel.onDidChangeViewState(({ webviewPanel }) => {
                    if (this.disposed || this.panel !== webviewPanel) {
                        return;
                    }
                    if (webviewPanel.visible) {
                        this.handlePanelBecameVisible();
                    }
                }),
                panel.webview.onDidReceiveMessage((raw) => {
                    if (this.disposed || this.panel !== panel) {
                        return;
                    }
                    void this.handleWebviewMessage(raw);
                })
            );
        } catch (err) {
            this.cleanupPanel();
            try {
                panel.dispose();
            } catch {
                // Ignore secondary disposal errors
            }
            throw err;
        }
    }

    public isOpen(): boolean {
        return this.panel !== undefined;
    }

    public getLifecycleResourceCounts(): Readonly<{
        isOpen: boolean;
        panelDisposables: number;
        controllerDisposables: number;
        hasUpdateTimer: boolean;
        hasPendingOutputPatch: boolean;
        hasCompareRunId: boolean;
        hasDismissedRunId: boolean;
        cachedSourceProbes: number;
        disposed: boolean;
    }> {
        return Object.freeze({
            isOpen: this.panel !== undefined,
            panelDisposables: this.panelDisposables.length,
            controllerDisposables: this.disposables.length,
            hasUpdateTimer: this.updateTimer !== undefined,
            hasPendingOutputPatch: this.pendingOutputPatch !== undefined,
            hasCompareRunId: this.compareRunId !== undefined,
            hasDismissedRunId: this.dismissedRunId !== undefined,
            cachedSourceProbes: this.cachedSourceProbes.size,
            disposed: this.disposed
        });
    }

    public getUiState(): InspectorUiState {
        return { ...this.uiState };
    }

    /**
     * Returns cumulative telemetry counters for snapshot coalescing, hidden-panel gating,
     * incremental patch delivery, terminal flushes, and dropped-message recovery.
     */
    public getUpdateMetrics(): InspectorUpdateMetrics {
        return { ...this.metrics };
    }

    /**
     * Builds the canonical Markdown summary for `runId` using the controller's active
     * baseline selection (`compareRunId`) and the pure analytics services, guaranteeing
     * exact parity between the Inspector UI and Markdown exports.
     */
    public buildMarkdownExport(runId: string): string | undefined {
        const run = this.store.getRun(runId);
        if (!run) {
            return undefined;
        }
        const baseline = resolveBaselineRun(this.store.getAllRuns(), run, this.compareRunId);
        const delta = computeRunComparisonDelta(run, baseline);
        return formatExecutionSummaryMarkdown(run, delta);
    }

    /**
     * Builds the canonical privacy-sanitized JSON report for `runId` using the
     * active baseline selection (`compareRunId`).
     */
    public buildJsonExport(runId: string): string | undefined {
        const run = this.store.getRun(runId);
        if (!run) {
            return undefined;
        }
        const baseline = resolveBaselineRun(this.store.getAllRuns(), run, this.compareRunId);
        const delta = computeRunComparisonDelta(run, baseline);
        return formatExecutionReportJson(run, delta);
    }

    /**
     * Builds the formula-injection-safe, privacy-sanitized CSV report for `runId`
     * using the active baseline selection (`compareRunId`).
     */
    public buildCsvExport(runId: string): string | undefined {
        const run = this.store.getRun(runId);
        if (!run) {
            return undefined;
        }
        const baseline = resolveBaselineRun(this.store.getAllRuns(), run, this.compareRunId);
        const delta = computeRunComparisonDelta(run, baseline);
        return formatExecutionReportCsv(run, delta);
    }

    private restorePersistedViewState(): void {
        const persisted = loadPersistedInspectorState(this.workspaceState, this.workspaceSignature);
        if (!persisted) {
            return;
        }
        this.uiState = {
            ...createDefaultInspectorUiState(),
            ...persisted.uiPreferences,
            collapsedSections: persisted.uiPreferences.collapsedSections
                ? {
                    ...createDefaultInspectorUiState().collapsedSections,
                    ...persisted.uiPreferences.collapsedSections
                }
                : createDefaultInspectorUiState().collapsedSections
        };
        this.suppressSelectionPush = true;
        try {
            this.store.selectTab(persisted.tab);
            this.store.setShowOutput(persisted.showOutput);
        } finally {
            this.suppressSelectionPush = false;
        }
    }

    private persistCurrentViewState(): void {
        if (!this.workspaceState || this.disposed) {
            return;
        }
        const payload = buildPersistedInspectorViewState(
            this.workspaceSignature,
            this.store.getSelection(),
            this.uiState
        );
        void savePersistedInspectorState(this.workspaceState, payload);
    }

    private handleWorkspaceFoldersChanged(): void {
        if (this.disposed) {
            return;
        }
        const nextSignature = getCurrentWorkspaceStateSignature();
        if (nextSignature === this.workspaceSignature) {
            return;
        }
        this.workspaceSignature = nextSignature;
        // Reset workspace-scoped stale references so previous workspace state cannot leak
        this.compareRunId = undefined;
        this.dismissedRunId = undefined;
        const currentRun = this.store.getSelectedRun();
        this.uiState = reconcileInspectorUiStateForRun(
            createDefaultInspectorUiState(),
            this.activeRunIdForUi,
            currentRun
        );
        this.activeRunIdForUi = currentRun?.id;
        if (!currentRun) {
            this.suppressSelectionPush = true;
            try {
                this.store.selectTab('overview');
                this.store.setShowOutput(false);
            } finally {
                this.suppressSelectionPush = false;
            }
        }
        this.persistCurrentViewState();
        this.dirtyData = true;
        this.pendingOutputPatch = undefined;
        if (this.panel?.visible) {
            this.pushUpdateImmediate();
        }
    }

    private scheduleAsyncSourceProbeRefresh(run: ExecutionRun | undefined): void {
        if (!run || this.disposed || this.sourceProbeRefreshInFlight) {
            return;
        }
        // Historical source freshness only applies to terminal runs that captured sourceSnapshots.
        // Skipping active runs and snapshot-less synthetic runs avoids unnecessary background disk
        // probes and prevents spurious full-snapshot invalidations during streaming output_patch bursts.
        const hasRecordedSnapshots = Boolean(
            isTerminalRunStatus(run.status) &&
            run.sourceSnapshots &&
            Object.keys(run.sourceSnapshots).length > 0
        );
        const hasLocalFeatureUri = hasRecordedSnapshots && run.scenarios.some(sc =>
            Boolean(sc.featureUri && /^file:/i.test(sc.featureUri))
        );
        if (!hasLocalFeatureUri) {
            this.cachedSourceProbesRunId = run.id;
            this.cachedSourceProbesAt = Date.now();
            return;
        }
        const now = Date.now();
        const isSameRun = this.cachedSourceProbesRunId === run.id;
        if (isSameRun && now - this.cachedSourceProbesAt < 2000) {
            return;
        }
        this.sourceProbeRefreshInFlight = true;
        const targetRunId = run.id;
        void probeRunSourceFilesAsync(run)
            .then((nextProbes) => {
                this.sourceProbeRefreshInFlight = false;
                if (this.disposed) {
                    return;
                }
                const currentSelected = this.store.getSelectedRun();
                if (!currentSelected || currentSelected.id !== targetRunId) {
                    return;
                }
                let changed = nextProbes.size !== this.cachedSourceProbes.size;
                if (!changed) {
                    for (const [k, v] of nextProbes.entries()) {
                        const prev = this.cachedSourceProbes.get(k);
                        if (!prev || prev.exists !== v.exists || prev.contentHash !== v.contentHash) {
                            changed = true;
                            break;
                        }
                    }
                }
                this.cachedSourceProbesRunId = targetRunId;
                this.cachedSourceProbes = nextProbes;
                this.cachedSourceProbesAt = Date.now();
                if (changed && this.panel?.visible) {
                    this.dirtyData = true;
                    this.scheduleCoalescedFlush();
                }
            })
            .catch(() => {
                this.sourceProbeRefreshInFlight = false;
            });
    }

    private buildSnapshotForPanel(revision: number): InspectorSnapshot {
        if (this.compareRunId && !this.store.getRun(this.compareRunId)) {
            this.compareRunId = undefined;
        }
        const selectedRun = this.store.getSelectedRun();
        this.uiState = reconcileInspectorUiStateForRun(this.uiState, this.activeRunIdForUi, selectedRun);
        this.activeRunIdForUi = selectedRun?.id;
        if (selectedRun?.id !== this.cachedSourceProbesRunId) {
            this.cachedSourceProbesRunId = undefined;
            this.cachedSourceProbes.clear();
            this.cachedSourceProbesAt = 0;
        }
        this.scheduleAsyncSourceProbeRefresh(selectedRun);
        return buildInspectorSnapshot(
            this.store,
            this.compareRunId,
            this.sidebarVisibility ? this.sidebarVisibility.isVisible() : true,
            this.uiState,
            Date.now(),
            this.cachedSourceProbes,
            revision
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
        this.clearUpdateTimer();
        this.panel = undefined;
        this.snapshotRevision = 0;
        this.dirtyData = false;
        this.dirtySelection = false;
        this.deliveryDesynced = false;
        this.retryScheduled = false;
        this.panelHasSyncedBaseline = false;
        this.lastSyncedRunId = undefined;
        this.lastSyncedCompareRunId = undefined;
        this.pendingOutputPatch = undefined;
        this.cachedSourceProbesRunId = undefined;
        this.cachedSourceProbes.clear();
        this.cachedSourceProbesAt = 0;
        this.sourceProbeRefreshInFlight = false;
        while (this.panelDisposables.length > 0) {
            const d = this.panelDisposables.pop();
            try {
                d?.dispose();
            } catch {
                // Ignore
            }
        }
    }

    private isPanelVisible(): boolean {
        return Boolean(this.panel && this.panel.visible !== false);
    }

    private clearUpdateTimer(): void {
        if (this.updateTimer) {
            clearTimeout(this.updateTimer);
            this.updateTimer = undefined;
        }
    }

    private handlePanelBecameVisible(): void {
        if (this.disposed || !this.panel) {
            return;
        }
        this.retryScheduled = false;
        if (
            this.dirtyData ||
            this.dirtySelection ||
            this.deliveryDesynced ||
            this.pendingOutputPatch !== undefined ||
            this.lastSyncedRunId !== this.store.getSelectedRun()?.id ||
            this.lastSyncedCompareRunId !== this.compareRunId
        ) {
            this.metrics.resyncsOnRevealOrReopen++;
            this.pushUpdateImmediate();
        }
    }

    private handleStoreChange(event: ExecutionStoreChangeEvent): void {
        if (this.disposed) {
            return;
        }
        // Release stale run ID references whenever runs are evicted or workspace history is cleared
        if (this.compareRunId && !this.store.getRun(this.compareRunId)) {
            this.compareRunId = undefined;
        }
        if (this.dismissedRunId && this.dismissedRunId !== '__empty__' && !this.store.getRun(this.dismissedRunId)) {
            this.dismissedRunId = undefined;
        }
        const activeRun = this.store.getSelectedRun();
        if (activeRun?.id !== this.activeRunIdForUi) {
            this.uiState = reconcileInspectorUiStateForRun(this.uiState, this.activeRunIdForUi, activeRun);
            this.activeRunIdForUi = activeRun?.id;
        }
        if (!this.panel) {
            return;
        }
        this.retryScheduled = false;

        if (!this.isPanelVisible()) {
            this.dirtyData = true;
            this.pendingOutputPatch = undefined;
            this.clearUpdateTimer();
            this.metrics.skippedWhileHidden++;
            return;
        }

        // Terminal run transitions always flush promptly so the final authoritative state is never delayed
        if (event.isTerminalTransition) {
            this.dirtyData = true;
            this.pendingOutputPatch = undefined;
            this.metrics.terminalFlushes++;
            this.pushUpdateImmediate();
            return;
        }

        // Coalesce pure output appends into a lightweight incremental output_patch when safe
        if (
            event.reason === 'output_appended' &&
            event.outputIncrementalSafe &&
            event.outputDelta &&
            !this.dirtyData &&
            !this.deliveryDesynced &&
            this.panelHasSyncedBaseline &&
            event.runId &&
            event.runId === this.lastSyncedRunId
        ) {
            const canMergePatch =
                !this.pendingOutputPatch ||
                (this.pendingOutputPatch.runId === event.runId &&
                    (this.pendingOutputPatch.scenarioId === undefined ||
                        event.scenarioId === undefined ||
                        this.pendingOutputPatch.scenarioId === event.scenarioId) &&
                    this.pendingOutputPatch.outputDelta.length + event.outputDelta.length <= MAX_COALESCED_OUTPUT_PATCH_CHARS);

            if (canMergePatch) {
                if (!this.pendingOutputPatch) {
                    this.pendingOutputPatch = {
                        runId: event.runId,
                        outputDelta: event.outputDelta,
                        ...(event.scenarioId
                            ? { scenarioId: event.scenarioId, scenarioOutputDelta: event.outputDelta }
                            : {})
                    };
                } else {
                    this.pendingOutputPatch.outputDelta += event.outputDelta;
                    if (event.scenarioId) {
                        this.pendingOutputPatch.scenarioId = event.scenarioId;
                        this.pendingOutputPatch.scenarioOutputDelta =
                            (this.pendingOutputPatch.scenarioOutputDelta ?? '') + event.outputDelta;
                    }
                }
                this.scheduleCoalescedFlush();
                return;
            }
        }

        this.dirtyData = true;
        this.pendingOutputPatch = undefined;
        this.scheduleCoalescedFlush();
    }

    private handleSelectionOrVisibilityChange(): void {
        if (this.disposed || this.suppressSelectionPush) {
            return;
        }
        this.uiState.selectedStepId = this.store.getSelection().stepId;
        if (!this.panel) {
            return;
        }
        this.retryScheduled = false;

        if (!this.isPanelVisible()) {
            this.dirtySelection = true;
            this.clearUpdateTimer();
            this.metrics.skippedWhileHidden++;
            return;
        }

        this.pushSelectionOrFullUpdate();
    }

    private scheduleCoalescedFlush(): void {
        if (this.disposed || !this.panel) {
            return;
        }
        if (this.updateTimer) {
            this.metrics.coalescedEvents++;
            return;
        }
        this.updateTimer = setTimeout(() => {
            this.updateTimer = undefined;
            this.flushPendingUpdate();
        }, this.throttleMs);
    }

    private emitOutputPatch(patch: PendingOutputPatch): void {
        const cleanOutputDelta = stripAnsi(patch.outputDelta);
        const cleanScenarioDelta =
            patch.scenarioId && patch.scenarioOutputDelta !== undefined
                ? stripAnsi(patch.scenarioOutputDelta)
                : undefined;
        if (!cleanOutputDelta && !cleanScenarioDelta) {
            return;
        }
        const version = ++this.updateVersion;
        this.metrics.incrementalPatchesSent++;
        this.metrics.outputPatchesSent++;
        this.postHostMessage({
            protocolVersion: INSPECTOR_PROTOCOL_VERSION,
            type: 'output_patch',
            version,
            runId: patch.runId,
            outputDelta: cleanOutputDelta,
            ...(patch.scenarioId && cleanScenarioDelta !== undefined
                ? { scenarioId: patch.scenarioId, scenarioOutputDelta: cleanScenarioDelta }
                : {})
        });
    }

    private flushPendingUpdate(): void {
        if (this.disposed || !this.panel) {
            return;
        }
        if (!this.isPanelVisible()) {
            this.metrics.skippedWhileHidden++;
            return;
        }
        if (this.dirtyData || this.deliveryDesynced || !this.panelHasSyncedBaseline) {
            this.pushUpdateImmediate();
            return;
        }
        if (this.pendingOutputPatch) {
            const patch = this.pendingOutputPatch;
            this.pendingOutputPatch = undefined;
            const currentRunId = this.store.getSelectedRun()?.id;
            if (patch.runId !== currentRunId) {
                this.pushUpdateImmediate();
                return;
            }
            this.emitOutputPatch(patch);
            if (this.dirtySelection && !this.deliveryDesynced) {
                this.pushSelectionOrFullUpdate();
            }
            return;
        }
        if (this.dirtySelection) {
            this.pushSelectionOrFullUpdate();
        }
    }

    private pushSelectionOrFullUpdate(): void {
        if (this.disposed || !this.panel) {
            return;
        }
        if (!this.isPanelVisible()) {
            this.dirtySelection = true;
            this.metrics.skippedWhileHidden++;
            return;
        }
        const selectedRun = this.store.getSelectedRun();
        const selectedRunId = selectedRun?.id;
        if (
            this.dirtyData ||
            this.deliveryDesynced ||
            !this.panelHasSyncedBaseline ||
            selectedRunId !== this.lastSyncedRunId ||
            this.compareRunId !== this.lastSyncedCompareRunId
        ) {
            this.pushUpdateImmediate();
            return;
        }
        // Flush any buffered output delta before applying selection patch so ordering stays exact
        if (this.pendingOutputPatch) {
            this.clearUpdateTimer();
            const patch = this.pendingOutputPatch;
            this.pendingOutputPatch = undefined;
            this.emitOutputPatch(patch);
            if (this.deliveryDesynced) {
                return;
            }
        }

        this.dirtySelection = false;
        const version = ++this.updateVersion;
        this.metrics.incrementalPatchesSent++;
        this.metrics.selectionPatchesSent++;
        this.postHostMessage({
            protocolVersion: INSPECTOR_PROTOCOL_VERSION,
            type: 'selection_patch',
            version,
            selection: resolveSelectionForRun(this.store.getSelection(), selectedRun),
            isExecutionSidebarVisible: this.sidebarVisibility ? this.sidebarVisibility.isVisible() : true
        });
    }

    private handleDroppedDelivery(targetPanel: vscode.WebviewPanel): void {
        if (this.disposed || this.panel !== targetPanel) {
            return;
        }
        this.deliveryDesynced = true;
        this.dirtyData = true;
        this.pendingOutputPatch = undefined;
        this.metrics.droppedDeliveries++;
        if (this.isPanelVisible() && !this.retryScheduled) {
            this.retryScheduled = true;
            this.scheduleCoalescedFlush();
        }
    }

    private postHostMessage(message: InspectorHostMessage): void {
        if (this.disposed || !this.panel) {
            return;
        }
        const targetPanel = this.panel;
        try {
            const result = targetPanel.webview.postMessage(message);
            if (result && typeof (result as PromiseLike<boolean>).then === 'function') {
                void Promise.resolve(result).then(
                    (delivered) => {
                        if (delivered === false) {
                            this.handleDroppedDelivery(targetPanel);
                        }
                    },
                    () => {
                        this.handleDroppedDelivery(targetPanel);
                    }
                );
            } else if ((result as unknown) === false) {
                this.handleDroppedDelivery(targetPanel);
            }
        } catch {
            this.handleDroppedDelivery(targetPanel);
        }
    }

    private pushUpdateImmediate(): void {
        if (this.disposed || !this.panel) {
            return;
        }
        this.clearUpdateTimer();
        if (!this.isPanelVisible()) {
            this.dirtyData = true;
            this.pendingOutputPatch = undefined;
            this.metrics.skippedWhileHidden++;
            return;
        }
        const revision = ++this.snapshotRevision;
        const payload = this.buildSnapshotForPanel(revision);
        const version = ++this.updateVersion;
        this.dirtyData = false;
        this.dirtySelection = false;
        this.deliveryDesynced = false;
        this.pendingOutputPatch = undefined;
        this.panelHasSyncedBaseline = true;
        this.lastSyncedRunId = payload.selectedRun?.id;
        this.lastSyncedCompareRunId = this.compareRunId;
        this.metrics.fullSnapshotsSent++;
        this.postHostMessage({
            protocolVersion: INSPECTOR_PROTOCOL_VERSION,
            type: 'snapshot',
            version,
            payload
        });
    }

    public async handleWebviewMessage(raw: unknown): Promise<void> {
        if (this.disposed) {
            return;
        }
        const activePanel = this.panel;
        const isStillActive = (): boolean => !this.disposed && (!activePanel || this.panel === activePanel);
        const msg = validateInspectorMessage(raw);
        if (!msg) {
            return;
        }

        switch (msg.type) {
            case 'ready':
                this.retryScheduled = false;
                if (this.dirtyData || this.dirtySelection || this.deliveryDesynced || this.pendingOutputPatch !== undefined) {
                    this.metrics.resyncsOnRevealOrReopen++;
                }
                this.pushUpdateImmediate();
                return;

            case 'selectRun': {
                this.compareRunId = undefined;
                this.suppressSelectionPush = true;
                let ok = false;
                try {
                    ok = this.store.selectRun(msg.runId);
                    if (!ok) {
                        const latest = this.store.getLatestRun();
                        this.store.selectRun(latest?.id);
                        vscode.window.showInformationMessage(
                            latest
                                ? `Selected execution run was evicted from history; showing Run #${latest.sequenceNumber}.`
                                : 'Selected execution run is no longer in history.'
                        );
                    }
                } finally {
                    this.suppressSelectionPush = false;
                }
                const nextRun = this.store.getSelectedRun();
                this.uiState = reconcileInspectorUiStateForRun(this.uiState, this.activeRunIdForUi, nextRun);
                this.activeRunIdForUi = nextRun?.id;
                this.uiState.selectedStepId = this.store.getSelection().stepId;
                this.persistCurrentViewState();
                this.pushUpdateImmediate();
                return;
            }

            case 'selectCompareRun':
                this.compareRunId = msg.compareRunId && this.store.getRun(msg.compareRunId)
                    ? msg.compareRunId
                    : undefined;
                this.pushUpdateImmediate();
                return;

            case 'selectTab': {
                let validScenarioId = msg.scenarioId;
                let validStepId = msg.stepId;
                if (validScenarioId !== undefined) {
                    const selectedRun = this.store.getSelectedRun();
                    const scenario = selectedRun?.scenarios.find(s => s.id === validScenarioId);
                    if (!scenario) {
                        this.pushSelectionOrFullUpdate();
                        return; // Reject stale scenarioId without corrupting selection
                    }
                    if (validStepId !== undefined && !scenario.steps.some(st => st.id === validStepId)) {
                        validStepId = undefined;
                    }
                } else if (validStepId !== undefined) {
                    const selectedRun = this.store.getSelectedRun();
                    const activeScenarioId = this.store.getSelection().scenarioId;
                    const scenario = selectedRun?.scenarios.find(s => s.id === activeScenarioId);
                    if (!scenario || !scenario.steps.some(st => st.id === validStepId)) {
                        validStepId = undefined;
                    }
                }
                this.store.selectTab(msg.tab, validScenarioId, validStepId);
                this.uiState.selectedStepId = this.store.getSelection().stepId;
                this.persistCurrentViewState();
                return;
            }

            case 'selectScenario': {
                const selectedRun = this.store.getSelectedRun();
                if (!selectedRun) {
                    this.pushSelectionOrFullUpdate();
                    return; // Reject stale scenario selection when no active/selected run exists
                }
                const scenario = selectedRun.scenarios.find(s => s.id === msg.scenarioId);
                if (!scenario) {
                    this.pushSelectionOrFullUpdate();
                    return; // Reject stale/unknown scenarioId without mutating tab or selection
                }
                const validStepId = msg.stepId !== undefined && scenario.steps.some(st => st.id === msg.stepId)
                    ? msg.stepId
                    : undefined;
                this.store.selectScenario(msg.scenarioId, msg.tab, validStepId);
                this.uiState.selectedStepId = this.store.getSelection().stepId;
                if (msg.tab !== undefined) {
                    this.persistCurrentViewState();
                }
                return;
            }

            case 'syncUiState':
                this.uiState = {
                    ...this.uiState,
                    ...msg.uiState,
                    collapsedSections: msg.uiState.collapsedSections
                        ? {
                            ...createDefaultInspectorUiState().collapsedSections,
                            ...this.uiState.collapsedSections,
                            ...msg.uiState.collapsedSections
                        }
                        : this.uiState.collapsedSections
                };
                this.persistCurrentViewState();
                return;

            case 'toggleOutput':
                this.store.setShowOutput(msg.showOutput);
                this.persistCurrentViewState();
                return;

            case 'openTestingView':
            case 'openExecutionSidebar':
            case 'openNativeOutput':
            case 'openManageTrust':
            case 'openDiagnostics':
                if (!Object.prototype.hasOwnProperty.call(ALLOWED_INSPECTOR_HOST_COMMANDS, msg.type)) {
                    return;
                }
                await vscode.commands.executeCommand(ALLOWED_INSPECTOR_HOST_COMMANDS[msg.type]);
                return;

            case 'openExecutionSettings': {
                const selectedRun = this.store.getSelectedRun();
                const fw = (selectedRun?.framework || '').toLowerCase();
                const query = fw.includes('pytest')
                    ? '@ext:carloscamara.vscode-gherkin-powertools pytest.'
                    : (!fw || fw.includes('behave')
                        ? '@ext:carloscamara.vscode-gherkin-powertools behave.execution'
                        : '@ext:carloscamara.vscode-gherkin-powertools');
                await vscode.commands.executeCommand(
                    ALLOWED_INSPECTOR_HOST_COMMANDS.openExecutionSettings,
                    query
                );
                return;
            }

            case 'copyText':
                try {
                    await this.writeClipboard(msg.text);
                    vscode.window.showInformationMessage(`${msg.label || 'Text'} copied to clipboard.`);
                } catch (err) {
                    const detail = redactSensitiveFailureText(err instanceof Error ? err.message : String(err ?? 'Unknown clipboard error'));
                    logger.warn(`ExecutionInspectorController: failed to copy ${msg.label || 'Text'} to clipboard: ${detail}`);
                    vscode.window.showErrorMessage(`Failed to copy ${(msg.label || 'text').toLowerCase()} to clipboard. Please try again.`);
                }
                return;

            case 'exportMarkdown': {
                const run = this.store.getRun(msg.runId);
                const markdown = this.buildMarkdownExport(msg.runId);
                if (!run || !markdown) {
                    return;
                }
                try {
                    await this.writeClipboard(markdown);
                    vscode.window.showInformationMessage(`Execution summary for Run #${run.sequenceNumber} copied as Markdown.`);
                } catch (err) {
                    const detail = redactSensitiveFailureText(err instanceof Error ? err.message : String(err ?? 'Unknown clipboard error'));
                    logger.warn(`ExecutionInspectorController: failed to copy Markdown summary for Run #${run.sequenceNumber}: ${detail}`);
                    vscode.window.showErrorMessage(`Failed to copy execution summary for Run #${run.sequenceNumber} to clipboard.`);
                }
                return;
            }

            case 'openSource': {
                const selectedRun = this.store.getSelectedRun();
                if (selectedRun && !selectedRun.capabilities.sourceNavigation) {
                    vscode.window.showInformationMessage('Source navigation is not supported for this framework.');
                    return;
                }
                await this.openSourceUri(msg.uri, msg.line, activePanel);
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
                const staleOrDeleted = isTerminal && await this.isScenarioSourceStaleOrDeleted(run, scenario);
                if (!isStillActive()) {
                    return;
                }
                let loc = step.implementationLocation;
                if (!loc && !step.isHook && !staleOrDeleted) {
                    loc = await this.resolveStepImplementation(step, scenario, isTerminal, run.framework);
                    if (!isStillActive()) {
                        return;
                    }
                    if (loc) {
                        this.store.setStepImplementationLocation(run.id, scenario.id, step.id, loc);
                        this.pushUpdateImmediate();
                    }
                }
                if (loc) {
                    await this.openSourceUri(loc.uri, loc.line, activePanel);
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
                if (isTerminal && await this.isScenarioSourceStaleOrDeleted(run, scenario)) {
                    return; // Never reconstruct historical step locations from modified/deleted feature files
                }
                if (!isStillActive()) {
                    return;
                }
                const resolved = await this.resolveStepImplementation(step, scenario, isTerminal, run.framework);
                if (!isStillActive()) {
                    return;
                }
                if (resolved) {
                    this.store.setStepImplementationLocation(run.id, scenario.id, step.id, resolved);
                    this.pushUpdateImmediate();
                }
                return;
            }

            case 'requestScenarioDetail': {
                const selectedRun = this.store.getSelectedRun();
                if (!selectedRun || selectedRun.id !== msg.runId || msg.revision !== this.snapshotRevision) {
                    this.metrics.staleDetailRequestsIgnored++;
                    return;
                }
                const scenario = selectedRun.scenarios.find(s => s.id === msg.scenarioId);
                if (!scenario) {
                    this.metrics.staleDetailRequestsIgnored++;
                    return;
                }
                if (!this.panel || !this.isPanelVisible()) {
                    return;
                }
                const probes = this.cachedSourceProbesRunId === selectedRun.id ? this.cachedSourceProbes : undefined;
                const freshness = assessSingleScenarioSourceFreshness(selectedRun, scenario, probes);
                const scenarioView = buildScenarioDetailView(
                    scenario,
                    resolveWorkspaceRootForRun(selectedRun),
                    freshness,
                    true
                );
                const version = ++this.updateVersion;
                this.metrics.incrementalPatchesSent++;
                this.metrics.detailPatchesSent++;
                this.postHostMessage({
                    protocolVersion: INSPECTOR_PROTOCOL_VERSION,
                    type: 'scenario_detail_patch',
                    version,
                    runId: selectedRun.id,
                    revision: this.snapshotRevision,
                    scenario: scenarioView
                });
                return;
            }

            case 'requestRunOutput': {
                const selectedRun = this.store.getSelectedRun();
                if (!selectedRun || selectedRun.id !== msg.runId || msg.revision !== this.snapshotRevision) {
                    this.metrics.staleDetailRequestsIgnored++;
                    return;
                }
                if (!this.panel || !this.isPanelVisible()) {
                    return;
                }
                const output = buildRedactedRunOutput(selectedRun);
                const version = ++this.updateVersion;
                this.metrics.incrementalPatchesSent++;
                this.metrics.detailPatchesSent++;
                this.postHostMessage({
                    protocolVersion: INSPECTOR_PROTOCOL_VERSION,
                    type: 'run_output_patch',
                    version,
                    runId: selectedRun.id,
                    revision: this.snapshotRevision,
                    output,
                    ...(selectedRun.outputTruncated !== undefined ? { outputTruncated: selectedRun.outputTruncated } : {}),
                    ...(selectedRun.outputOmittedChars !== undefined ? { outputOmittedChars: selectedRun.outputOmittedChars } : {})
                });
                return;
            }

            case 'rerunFailed': {
                if (!requireWorkspaceTrust('execution')) {
                    return;
                }
                const run = this.store.getRun(msg.runId);
                if (!run) {
                    vscode.window.showWarningMessage(
                        formatActionableErrorMessage(
                            'Selected execution run is no longer in history',
                            'Select an available run or launch a new execution from the Testing view'
                        )
                    );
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
                    if (uri && isAllowedRunSourceUri(uri, run)) {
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
                if (!requireWorkspaceTrust('execution')) {
                    return;
                }
                const run = this.store.getRun(msg.runId);
                if (!run) {
                    vscode.window.showWarningMessage(
                        formatActionableErrorMessage(
                            'Selected execution run is no longer in history',
                            'Select an available run or launch a new execution from the Testing view'
                        )
                    );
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
                    if (uri && isAllowedRunSourceUri(uri, run)) {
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
                if (!requireWorkspaceTrust(msg.type === 'debugScenario' ? 'debug' : 'execution')) {
                    return;
                }
                const run = this.store.getRun(msg.runId);
                const scenario = run?.scenarios.find(s => s.id === msg.scenarioId);
                if (!run || !scenario || !scenario.featureUri) {
                    vscode.window.showWarningMessage(
                        formatActionableErrorMessage(
                            'Target scenario source location is unavailable',
                            'Open the feature file directly or rerun from the native VS Code Testing view'
                        )
                    );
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
                if (!uri || !isAllowedRunSourceUri(uri, run)) {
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

    private async isScenarioSourceStaleOrDeleted(run: ExecutionRun, scenario: ScenarioExecution): Promise<boolean> {
        if (!scenario.featureUri || !run.sourceSnapshots) {
            return false;
        }
        const canonicalKey = normalizeCanonicalComparisonUri(scenario.featureUri);
        const recorded = run.sourceSnapshots[canonicalKey];
        if (!recorded) {
            return false;
        }
        const parsedUri = isAllowedOpenFileUri(scenario.featureUri);
        if (!parsedUri) {
            return false;
        }
        const probe = await probeNavigationTarget(parsedUri, recorded);
        return !probe.exists || probe.isStale;
    }

    private async openSourceUri(rawUri: string, line?: number, activePanel?: vscode.WebviewPanel): Promise<void> {
        const isStillActive = (): boolean => !this.disposed && (!activePanel || this.panel === activePanel);
        const uri = isAllowedOpenFileUri(rawUri);
        if (!uri || !isStillActive()) {
            return;
        }

        const selectedRun = this.store.getSelectedRun();
        const baseName = getUriBaseName(uri);
        if (!isAllowedRunSourceUri(uri, selectedRun)) {
            vscode.window.showWarningMessage(
                `Cannot open source outside the current workspace or selected execution run (${baseName}).`
            );
            return;
        }

        const recordedSnapshot = selectedRun && isTerminalRunStatus(selectedRun.status) && selectedRun.sourceSnapshots
            ? selectedRun.sourceSnapshots[normalizeCanonicalComparisonUri(uri.toString())]
            : undefined;
        const probe = await probeNavigationTarget(uri, recordedSnapshot);
        if (!isStillActive()) {
            return;
        }
        if (!probe.exists) {
            this.pushUpdateImmediate();
            const missingDetail = uri.scheme === 'file' && probe.errorKind === 'missing'
                ? 'Source file no longer exists on disk'
                : probe.errorKind === 'missing'
                    ? 'Source file no longer exists'
                    : 'Source file could not be read';
            vscode.window.showWarningMessage(
                `${missingDetail} (${baseName}). Historical execution results remain preserved.`
            );
            return;
        }
        const isStaleHistorical = probe.isStale;

        try {
            const doc = await vscode.workspace.openTextDocument(uri);
            if (!isStillActive()) {
                return;
            }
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
                    `Recorded line ${requestedLine} is beyond the current end of ${baseName} (${maxLine} line${maxLine === 1 ? '' : 's'}); navigated to line ${clampedLine}.`
                );
            } else if (isStaleHistorical && selectedRun) {
                vscode.window.showInformationMessage(
                    `${baseName} was edited after Run #${selectedRun.sequenceNumber}; line ${requestedLine} reflects the historical location and may have shifted.`
                );
            }
        } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(
                formatActionableErrorMessage(
                    `Could not open source location (${baseName}): ${detail}`,
                    'Verify the file still exists and is readable in this workspace'
                )
            );
        }
    }

    private async resolveStepImplementation(
        step: StepExecution,
        scenario: ScenarioExecution,
        isTerminalRun: boolean = false,
        runFramework?: string
    ): Promise<SourceLocationRef | undefined> {
        const normalizedFramework = (runFramework || '').trim().toLowerCase();
        // SymbolCache only indexes Behave step definitions; never cross-resolve non-Behave runs against it
        if (normalizedFramework.length > 0 && !normalizedFramework.includes('behave')) {
            return undefined;
        }
        const scopeUri = scenario.featureUri ? isAllowedOpenFileUri(scenario.featureUri) : undefined;
        try {
            const semanticType = this.inferSemanticType(step.keyword);
            const matches = await this.symbolCache.getStepDefinitions(step.text, semanticType, scopeUri);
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
            if (!isTerminalRun && scopeUri && step.location?.line) {
                try {
                    const doc = await vscode.workspace.openTextDocument(scopeUri);
                    const semantic = dialectService.resolveDocumentLineSemanticType(doc, Math.max(0, step.location.line - 1));
                    const matches = await this.symbolCache.getStepDefinitions(step.text, semantic, scopeUri);
                    if (matches.length === 1) {
                        return {
                            uri: matches[0].uri.toString(),
                            line: matches[0].decoratorRange.start.line + 1,
                            displayPath: SourceLocationPresenter.formatShort(matches[0].uri)
                        };
                    }
                } catch {
                    return undefined;
                }
            }
            return undefined;
        }
    }

    private inferSemanticType(keyword?: string): 'given' | 'when' | 'then' | 'step' | undefined {
        return dialectService.resolveAnyDialectKeywordSemanticType(keyword);
    }
}

