import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import {
    ExecutionRun,
    InspectorTab,
    InspectorUiState,
    ScenarioExecution,
    SourceLocationRef,
    StepExecution,
    computeRunComparisonDelta,
    createDefaultInspectorUiState,
    formatExecutionSummaryMarkdown,
    isFailureStatus,
    isTerminalRunStatus,
    normalizeCanonicalComparisonUri,
    resolveBaselineRun
} from '../models';
import { ExecutionResultStore } from '../store';
import { SymbolCache } from '../../cache';
import { isAllowedOpenFileUri } from '../../webview/security';
import { SourceLocationPresenter } from '../../utils/sourceLocationPresenter';
import { dialectService } from '../../dialect';
import {
    ExecutionSidebarVisibilitySource,
    ExecutionTargetRunner,
    InspectorHostMessage,
    InspectorSnapshot
} from './types';
import {
    ALLOWED_INSPECTOR_HOST_COMMANDS,
    INSPECTOR_PROTOCOL_VERSION,
    validateInspectorMessage
} from './messageValidation';
import { buildInspectorSnapshot } from './viewModels';
import { getExecutionInspectorHtml } from './htmlTemplate';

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
                if (this.disposed || this.panel !== panel) {
                    return;
                }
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

    private postHostMessage(message: InspectorHostMessage): void {
        if (this.disposed || !this.panel) {
            return;
        }
        try {
            const result = this.panel.webview.postMessage(message);
            if (result && typeof (result as PromiseLike<boolean>).then === 'function') {
                void Promise.resolve(result).catch(() => {
                    // Ignore late rejection if panel disposed mid-post
                });
            }
        } catch {
            // Ignore synchronous postMessage errors on disposed webviews
        }
    }

    private pushUpdateImmediate(): void {
        if (this.disposed || !this.panel) {
            return;
        }
        if (this.updateTimer) {
            clearTimeout(this.updateTimer);
            this.updateTimer = undefined;
        }
        const payload = this.buildSnapshotForPanel();
        this.postHostMessage({
            protocolVersion: INSPECTOR_PROTOCOL_VERSION,
            type: 'snapshot',
            payload
        });
    }

    public async handleWebviewMessage(raw: unknown): Promise<void> {
        if (this.disposed) {
            return;
        }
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
                if (!this.store.getSelectedRun()) {
                    return; // Reject stale scenario selection when no active/selected run exists
                }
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
            case 'openExecutionSidebar':
            case 'openNativeOutput':
                await vscode.commands.executeCommand(ALLOWED_INSPECTOR_HOST_COMMANDS[msg.type]);
                return;

            case 'copyText':
                await vscode.env.clipboard.writeText(msg.text);
                vscode.window.showInformationMessage(`${msg.label || 'Text'} copied to clipboard.`);
                return;

            case 'exportMarkdown': {
                const run = this.store.getRun(msg.runId);
                const markdown = this.buildMarkdownExport(msg.runId);
                if (!run || !markdown) {
                    return;
                }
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

