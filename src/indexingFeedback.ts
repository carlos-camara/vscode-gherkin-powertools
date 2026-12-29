import * as vscode from 'vscode';
import { BootstrapHealthSummary, CapabilityStatus, DeferredBootstrap } from './bootstrap';
import { GherkinPowerToolsCommands } from './commands';
import type { WorkspaceGraphRebuildStatus } from './graph';
import { logger } from './logger';

export type IndexingFeedbackKind =
    | 'idle'
    | 'waiting'
    | 'indexing'
    | 'ready'
    | 'degraded'
    | 'failed'
    | 'cancelled';

export type IndexingFeedbackActionId = 'retry' | 'diagnostics' | 'logs';

export interface IndexingFeedbackViewModel {
    readonly kind: IndexingFeedbackKind;
    readonly statusBarText: string;
    readonly tooltip: string;
    readonly severity: 'normal' | 'warning' | 'error';
    readonly readyCount: number;
    readonly totalCount: number;
    readonly runningCapabilities: readonly string[];
    readonly failedCapabilities: readonly CapabilityStatus[];
    readonly cancelledCapabilities: readonly string[];
    readonly canRetry: boolean;
    readonly actions: readonly IndexingFeedbackActionId[];
    readonly staleGraphReason?: string;
    readonly isGraphRebuilding?: boolean;
}

export interface IndexingGraphStatusProvider {
    getRebuildStatus(): WorkspaceGraphRebuildStatus;
    rebuildGraph?(): Promise<unknown>;
}

export interface IndexingFeedbackExtraStatus {
    readonly graphStatus?: WorkspaceGraphRebuildStatus;
}

export interface IndexingFeedbackControllerOptions {
    /** Optional workspace graph status provider to surface post-bootstrap rebuilds or stale graph state. */
    readonly workspaceGraph?: IndexingGraphStatusProvider;
    /** Delay in ms before showing the indexing spinner so fast startups never flicker (default 250 ms). */
    readonly slowIndexThresholdMs?: number;
    /** Duration in ms to briefly display Ready after slow indexing completes before hiding (default 4000 ms). */
    readonly readyDisplayMs?: number;
    /** Optional status bar item factory for deterministic unit tests. */
    readonly createStatusBarItem?: () => vscode.StatusBarItem;
    /** Optional QuickPick presenter for deterministic unit tests. */
    readonly showQuickPick?: <T extends vscode.QuickPickItem>(items: readonly T[], options?: vscode.QuickPickOptions) => Thenable<T | undefined>;
    /** Optional command executor override for tests. */
    readonly executeCommand?: (command: string, ...args: unknown[]) => Thenable<unknown>;
    /** Optional log viewer override for tests. */
    readonly showLogs?: () => void;
}

const CAPABILITY_LABELS: Readonly<Record<string, string>> = {
    watchers: 'File Watchers',
    eventBusListeners: 'Workspace Events',
    symbolCache: 'Step Definitions Index',
    workspaceGraph: 'Workspace Graph',
    featureCache: 'Feature Index',
    impactCodeLens: 'Impact Analysis'
};

function labelForCapability(id: string): string {
    return CAPABILITY_LABELS[id] || id;
}

function summarizeErrorReason(raw: string | undefined): string {
    if (!raw) {
        return 'Initialization failed';
    }
    const singleLine = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
    return singleLine.length > 140 ? `${singleLine.slice(0, 137)}...` : singleLine;
}

/**
 * Pure, deterministic state classifier translating actual `DeferredBootstrap`
 * health and capability snapshots into truthful UI feedback with zero fabricated
 * percentages and retry gated strictly to retryable terminal failures.
 */
export function buildIndexingFeedbackViewModel(
    summary: BootstrapHealthSummary,
    capabilities: readonly CapabilityStatus[],
    extra?: IndexingFeedbackExtraStatus
): IndexingFeedbackViewModel {
    const safeCaps = Array.isArray(capabilities) ? capabilities : [];
    const totalCount = safeCaps.length;
    const readyCount = safeCaps.filter(c => c.state === 'ready').length;
    const runningCapabilities = safeCaps.filter(c => c.state === 'running').map(c => c.id);
    const failedCapabilities = safeCaps.filter(c => c.state === 'failed');
    const cancelledCapabilities = safeCaps.filter(c => c.state === 'cancelled').map(c => c.id);
    const graphStatus = extra?.graphStatus;
    const isGraphRebuilding = Boolean(graphStatus?.isRebuilding);
    const isGraphStale = Boolean(graphStatus?.isStale);
    const staleGraphReason = isGraphStale ? summarizeErrorReason(graphStatus?.lastError) : undefined;

    let kind: IndexingFeedbackKind;
    if (summary.state === 'disposed' || summary.health === 'cancelled') {
        kind = 'cancelled';
    } else if (summary.state === 'running' || (summary.state === 'finished' && isGraphRebuilding)) {
        kind = 'indexing';
    } else if (summary.state === 'waiting') {
        kind = 'waiting';
    } else if (summary.state === 'idle') {
        kind = 'idle';
    } else if (summary.health === 'failed' || summary.failedEssential.length > 0) {
        kind = 'failed';
    } else if (summary.health === 'degraded' || failedCapabilities.length > 0 || isGraphStale) {
        kind = 'degraded';
    } else {
        kind = 'ready';
    }

    // Retry is supported strictly when bootstrap is finished and at least one capability failed or graph is stale
    const canRetry = summary.state === 'finished' && (failedCapabilities.length > 0 || isGraphStale);
    const actions: IndexingFeedbackActionId[] = canRetry
        ? ['retry', 'diagnostics', 'logs']
        : ['diagnostics', 'logs'];

    const countSummary = totalCount > 0 ? `${readyCount}/${totalCount} services ready` : 'No background services registered';

    let statusBarText: string;
    let severity: 'normal' | 'warning' | 'error' = 'normal';
    const tooltipLines: string[] = [];

    switch (kind) {
        case 'indexing': {
            statusBarText = isGraphRebuilding && summary.state === 'finished'
                ? '$(sync~spin) Gherkin: Rebuilding Index'
                : '$(sync~spin) Gherkin: Indexing';
            tooltipLines.push(
                isGraphRebuilding && summary.state === 'finished'
                    ? `Gherkin PowerTools: Rebuilding workspace graph (${countSummary})`
                    : `Gherkin PowerTools: Indexing workspace (${countSummary})`
            );
            if (runningCapabilities.length > 0) {
                tooltipLines.push(`Active: ${runningCapabilities.map(labelForCapability).join(', ')}`);
            } else if (isGraphRebuilding) {
                tooltipLines.push('Active: Workspace Graph');
            }
            tooltipLines.push('The editor remains fully usable while indexing finishes.');
            tooltipLines.push('Click to inspect service readiness.');
            break;
        }
        case 'failed': {
            statusBarText = '$(error) Gherkin: Index Failed';
            severity = 'error';
            tooltipLines.push(`Gherkin PowerTools: Essential indexing failed (${countSummary})`);
            for (const cap of failedCapabilities) {
                tooltipLines.push(`- ${labelForCapability(cap.id)} (${cap.criticality}): ${summarizeErrorReason(cap.error)}`);
            }
            if (staleGraphReason) {
                tooltipLines.push(`- Workspace Graph (stale snapshot): ${staleGraphReason}`);
            }
            tooltipLines.push(canRetry ? 'Click to retry failed services or open diagnostics.' : 'Click to inspect diagnostics.');
            break;
        }
        case 'degraded': {
            statusBarText = isGraphStale && failedCapabilities.length === 0
                ? '$(warning) Gherkin: Stale Index'
                : '$(warning) Gherkin: Degraded';
            severity = 'warning';
            tooltipLines.push(
                isGraphStale && failedCapabilities.length === 0
                    ? `Gherkin PowerTools: Workspace graph is preserving the last valid snapshot (${countSummary})`
                    : `Gherkin PowerTools: Running in degraded mode (${countSummary})`
            );
            for (const cap of failedCapabilities) {
                tooltipLines.push(`- ${labelForCapability(cap.id)} (${cap.criticality}): ${summarizeErrorReason(cap.error)}`);
            }
            if (staleGraphReason) {
                tooltipLines.push(`- Workspace Graph (stale snapshot): ${staleGraphReason}`);
            }
            tooltipLines.push('Core editing remains available. Click to retry failed services or open diagnostics.');
            break;
        }
        case 'cancelled': {
            statusBarText = '$(circle-slash) Gherkin: Cancelled';
            tooltipLines.push(`Gherkin PowerTools: Background indexing was cancelled (${countSummary})`);
            if (cancelledCapabilities.length > 0) {
                tooltipLines.push(`Cancelled: ${cancelledCapabilities.map(labelForCapability).join(', ')}`);
            }
            tooltipLines.push('Click to inspect workspace diagnostics.');
            break;
        }
        case 'ready': {
            statusBarText = '$(check) Gherkin: Ready';
            tooltipLines.push(`Gherkin PowerTools: Workspace index ready (${countSummary})`);
            tooltipLines.push('Click to view service status or open diagnostics.');
            break;
        }
        case 'waiting': {
            statusBarText = '$(clock) Gherkin: Starting';
            tooltipLines.push('Gherkin PowerTools: Background indexing scheduled.');
            break;
        }
        default: {
            statusBarText = '$(circle-outline) Gherkin: Idle';
            tooltipLines.push('Gherkin PowerTools: Background indexing has not started.');
            break;
        }
    }

    return Object.freeze({
        kind,
        statusBarText,
        tooltip: tooltipLines.join('\n'),
        severity,
        readyCount,
        totalCount,
        runningCapabilities: Object.freeze(runningCapabilities),
        failedCapabilities: Object.freeze(failedCapabilities.map(c => ({ ...c }))),
        cancelledCapabilities: Object.freeze(cancelledCapabilities),
        canRetry,
        actions: Object.freeze(actions),
        ...(staleGraphReason ? { staleGraphReason } : {}),
        ...(isGraphRebuilding ? { isGraphRebuilding } : {})
    });
}

interface StatusQuickPickItem extends vscode.QuickPickItem {
    readonly action?: IndexingFeedbackActionId;
}

/**
 * Non-blocking status bar and QuickPick controller surfacing truthful startup
 * and workspace indexing readiness, degraded states, cancellation, and safe
 * retry only when supported.
 */
export class IndexingFeedbackController implements vscode.Disposable {
    private readonly statusBarItem: vscode.StatusBarItem;
    private readonly bootstrapSub: vscode.Disposable;
    private readonly slowIndexThresholdMs: number;
    private readonly readyDisplayMs: number;
    private readonly showQuickPickFn: NonNullable<IndexingFeedbackControllerOptions['showQuickPick']>;
    private readonly executeCommandFn: NonNullable<IndexingFeedbackControllerOptions['executeCommand']>;
    private readonly showLogsFn: () => void;
    private readonly workspaceGraph?: IndexingGraphStatusProvider;

    private slowTimer?: NodeJS.Timeout;
    private readyHideTimer?: NodeJS.Timeout;
    private indexingIndicatorShown = false;
    private isVisible = false;
    private disposed = false;
    private lastViewModel: IndexingFeedbackViewModel;

    constructor(
        private readonly bootstrap: DeferredBootstrap,
        options: IndexingFeedbackControllerOptions = {}
    ) {
        this.slowIndexThresholdMs = typeof options.slowIndexThresholdMs === 'number' && options.slowIndexThresholdMs >= 0
            ? options.slowIndexThresholdMs
            : 250;
        this.readyDisplayMs = typeof options.readyDisplayMs === 'number' && options.readyDisplayMs >= 0
            ? options.readyDisplayMs
            : 4000;
        this.showQuickPickFn = options.showQuickPick ?? ((items, opts) => vscode.window.showQuickPick(items, opts));
        this.executeCommandFn = options.executeCommand ?? ((cmd, ...args) => vscode.commands.executeCommand(cmd, ...args));
        this.showLogsFn = options.showLogs ?? (() => logger.show());
        this.workspaceGraph = options.workspaceGraph;

        this.statusBarItem = options.createStatusBarItem
            ? options.createStatusBarItem()
            : vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
        this.statusBarItem.name = 'Gherkin PowerTools Indexing Status';
        this.statusBarItem.command = GherkinPowerToolsCommands.showIndexingStatus.id;

        this.lastViewModel = this.computeCurrentViewModel();
        this.syncFromBootstrap();

        this.bootstrapSub = this.bootstrap.onDidChangeState(() => {
            this.syncFromBootstrap();
        });
    }

    public getCurrentViewModel(): IndexingFeedbackViewModel {
        return this.lastViewModel;
    }

    public get isStatusBarVisible(): boolean {
        return this.isVisible;
    }

    private computeCurrentViewModel(): IndexingFeedbackViewModel {
        let graphStatus: WorkspaceGraphRebuildStatus | undefined;
        try {
            graphStatus = this.workspaceGraph?.getRebuildStatus();
        } catch {
            graphStatus = undefined;
        }
        return buildIndexingFeedbackViewModel(
            this.bootstrap.getHealthSummary(),
            this.bootstrap.getDiagnostics(),
            graphStatus ? { graphStatus } : undefined
        );
    }

    private clearSlowTimer(): void {
        if (this.slowTimer) {
            clearTimeout(this.slowTimer);
            this.slowTimer = undefined;
        }
    }

    private clearReadyHideTimer(): void {
        if (this.readyHideTimer) {
            clearTimeout(this.readyHideTimer);
            this.readyHideTimer = undefined;
        }
    }

    private applyStatusBar(vm: IndexingFeedbackViewModel, visible: boolean): void {
        if (this.disposed) {
            return;
        }
        this.statusBarItem.text = vm.statusBarText;
        this.statusBarItem.tooltip = vm.tooltip;
        if (vm.severity === 'error') {
            this.statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
        } else if (vm.severity === 'warning') {
            this.statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
        } else {
            this.statusBarItem.backgroundColor = undefined;
        }

        if (visible) {
            this.statusBarItem.show();
            this.isVisible = true;
        } else {
            this.statusBarItem.hide();
            this.isVisible = false;
        }
    }

    public syncFromBootstrap(): void {
        if (this.disposed) {
            return;
        }
        const vm = this.computeCurrentViewModel();
        this.lastViewModel = vm;

        if (vm.kind === 'indexing') {
            this.clearReadyHideTimer();
            if (this.indexingIndicatorShown || this.slowIndexThresholdMs === 0) {
                this.indexingIndicatorShown = true;
                this.applyStatusBar(vm, true);
            } else if (!this.slowTimer) {
                this.slowTimer = setTimeout(() => {
                    this.slowTimer = undefined;
                    if (this.disposed) {
                        return;
                    }
                    const latest = this.computeCurrentViewModel();
                    this.lastViewModel = latest;
                    if (latest.kind === 'indexing') {
                        this.indexingIndicatorShown = true;
                        this.applyStatusBar(latest, true);
                    }
                }, this.slowIndexThresholdMs);
            }
            return;
        }

        this.clearSlowTimer();

        if (vm.kind === 'degraded' || vm.kind === 'failed') {
            this.clearReadyHideTimer();
            this.indexingIndicatorShown = true;
            this.applyStatusBar(vm, true);
            return;
        }

        if (vm.kind === 'ready') {
            if (this.indexingIndicatorShown) {
                this.applyStatusBar(vm, true);
                this.clearReadyHideTimer();
                if (this.readyDisplayMs > 0) {
                    this.readyHideTimer = setTimeout(() => {
                        this.readyHideTimer = undefined;
                        if (!this.disposed && this.lastViewModel.kind === 'ready') {
                            this.indexingIndicatorShown = false;
                            this.applyStatusBar(this.lastViewModel, false);
                        }
                    }, this.readyDisplayMs);
                }
            } else {
                this.applyStatusBar(vm, false);
            }
            return;
        }

        if (vm.kind === 'cancelled') {
            this.clearReadyHideTimer();
            // Do not leave a stale spinner or fabricated Ready badge after cancellation
            this.indexingIndicatorShown = false;
            this.applyStatusBar(vm, false);
            return;
        }

        // idle / waiting: stay quiet so editor startup stays clean
        this.clearReadyHideTimer();
        this.applyStatusBar(vm, false);
    }

    /**
     * Opens a non-blocking QuickPick detailing actual service readiness and
     * exposing retry strictly when failed retryable capabilities exist.
     */
    public async showStatusQuickPick(): Promise<void> {
        if (this.disposed) {
            return;
        }
        const vm = this.computeCurrentViewModel();
        this.lastViewModel = vm;
        const caps = this.bootstrap.getDiagnostics();

        const items: StatusQuickPickItem[] = [];

        if (vm.canRetry) {
            const retryTargets = [
                ...vm.failedCapabilities.map(c => labelForCapability(c.id)),
                ...(vm.staleGraphReason ? ['Workspace Graph'] : [])
            ];
            items.push({
                label: '$(refresh) Retry Failed Indexing Services',
                description: Array.from(new Set(retryTargets)).join(', '),
                detail: 'Re-run only the services that failed without blocking editor input.',
                action: 'retry'
            });
        }

        items.push(
            {
                label: '$(stethoscope) Open Workspace Diagnostics',
                description: 'Generate full workspace troubleshooting report',
                action: 'diagnostics'
            },
            {
                label: '$(output) Show Extension Output Logs',
                description: 'Inspect Gherkin PowerTools log output',
                action: 'logs'
            },
            {
                label: `Service Readiness (${vm.readyCount}/${vm.totalCount})`,
                kind: vscode.QuickPickItemKind.Separator
            }
        );

        for (const cap of caps) {
            const icon = cap.state === 'ready'
                ? '$(pass)'
                : cap.state === 'running'
                    ? '$(sync~spin)'
                    : cap.state === 'failed'
                        ? '$(error)'
                        : cap.state === 'cancelled'
                            ? '$(circle-slash)'
                            : '$(clock)';
            items.push({
                label: `${icon} ${labelForCapability(cap.id)}`,
                description: `${cap.state} (${cap.criticality})`,
                detail: cap.error ? summarizeErrorReason(cap.error) : undefined
            });
        }

        if (vm.staleGraphReason) {
            items.push({
                label: '$(warning) Workspace Graph (Stale Snapshot)',
                description: 'preserving last valid generation',
                detail: vm.staleGraphReason
            });
        }

        const picked = await this.showQuickPickFn(items, {
            title: 'Gherkin PowerTools Indexing Status',
            placeHolder: vm.kind === 'indexing'
                ? 'Workspace indexing is in progress. Select an action or inspect services.'
                : vm.kind === 'degraded' || vm.kind === 'failed'
                    ? 'Some background services failed. Retry or inspect diagnostics.'
                    : `Status: ${vm.kind} (${vm.readyCount}/${vm.totalCount} services ready)`
        });

        if (!picked?.action || this.disposed) {
            return;
        }

        if (picked.action === 'retry') {
            if (vm.failedCapabilities.length > 0) {
                await this.bootstrap.retryFailedCapabilities();
            }
            if (vm.staleGraphReason && typeof this.workspaceGraph?.rebuildGraph === 'function') {
                try {
                    await this.workspaceGraph.rebuildGraph();
                } catch {
                    // rebuildGraph preserves last known-good generation and records error
                }
            }
            this.syncFromBootstrap();
        } else if (picked.action === 'diagnostics') {
            await this.executeCommandFn(GherkinPowerToolsCommands.diagnoseWorkspace.id);
        } else if (picked.action === 'logs') {
            this.showLogsFn();
        }
    }

    public dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.clearSlowTimer();
        this.clearReadyHideTimer();
        try {
            this.bootstrapSub.dispose();
        } catch {
            // Ignore cleanup errors
        }
        try {
            this.statusBarItem.hide();
            this.statusBarItem.dispose();
        } catch {
            // Ignore cleanup errors
        }
        this.isVisible = false;
    }
}
