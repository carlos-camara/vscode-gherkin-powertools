import * as vscode from 'vscode';
import {
    ExecutionRun,
    ExecutionStatusSpec,
    computeExecutionAvailability,
    computeExecutionCounts,
    computeRunDurationMs,
    formatBoundedDisplayLabel,
    formatDurationMs,
    formatExecutionFingerprintSummary,
    getExecutionStatusSpec,
    getRunStatusDescription,
    getRunStatusLabel,
    getRunStatusSpec,
    getRunStatusSymbol,
    getStatusDescription,
    isTerminalRunStatus
} from './models';
import { ExecutionResultStore } from './store';
import { escapeMarkdownText } from '../webview/security';
import { isWorkspaceTrusted } from '../utils/workspaceTrust';
import { classifySidebarAnalysisState, normalizeRunMetadataText } from './webview/emptyErrorStates';

export class ExecutionSidebarItem extends vscode.TreeItem {
    constructor(
        label: string,
        options?: {
            description?: string;
            tooltip?: string | vscode.MarkdownString;
            iconPath?: vscode.ThemeIcon;
            command?: vscode.Command;
            contextValue?: string;
            id?: string;
        }
    ) {
        super(label, vscode.TreeItemCollapsibleState.None);
        if (options?.description !== undefined) {
            this.description = options.description;
        }
        if (options?.tooltip !== undefined) {
            this.tooltip = options.tooltip;
        }
        if (options?.iconPath !== undefined) {
            this.iconPath = options.iconPath;
        }
        if (options?.command !== undefined) {
            this.command = options.command;
        }
        if (options?.contextValue !== undefined) {
            this.contextValue = options.contextValue;
        }
        if (options?.id !== undefined) {
            this.id = options.id;
        }
    }
}

function toThemeIcon(spec: ExecutionStatusSpec): vscode.ThemeIcon {
    return spec.themeColor
        ? new vscode.ThemeIcon(spec.codicon, new vscode.ThemeColor(spec.themeColor))
        : new vscode.ThemeIcon(spec.codicon);
}

function getRunStatusIcon(status: unknown): vscode.ThemeIcon {
    return toThemeIcon(getRunStatusSpec(status));
}

/**
 * Native VS Code TreeDataProvider for the "Current Execution" sidebar section.
 */
export class CurrentExecutionTreeProvider implements vscode.TreeDataProvider<ExecutionSidebarItem>, vscode.Disposable {
    private readonly _onDidChangeTreeData = new vscode.EventEmitter<ExecutionSidebarItem | undefined | void>();
    public readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

    constructor(private readonly store: ExecutionResultStore) {}

    public refresh(): void {
        this._onDidChangeTreeData.fire();
    }

    public getTreeItem(element: ExecutionSidebarItem): vscode.TreeItem {
        return element;
    }

    public getChildren(element?: ExecutionSidebarItem): ExecutionSidebarItem[] {
        if (element) {
            return [];
        }
        const run = this.store.getSelectedRun();
        if (!run) {
            if (!isWorkspaceTrusted()) {
                return [
                    new ExecutionSidebarItem('Restricted Mode', {
                        description: 'Execution disabled',
                        tooltip: 'This workspace is untrusted. Trust the workspace to run or debug Gherkin tests.',
                        iconPath: new vscode.ThemeIcon('shield', new vscode.ThemeColor('editorWarning.foreground')),
                        command: {
                            command: 'workbench.action.manageTrust',
                            title: 'Manage Workspace Trust'
                        },
                        contextValue: 'restrictedWorkspaceNotice'
                    })
                ];
            }
            return []; // Triggers native viewsWelcome onboarding message
        }

        const counts = computeExecutionCounts(run);
        const availability = computeExecutionAvailability(run);
        const failedTotal = counts.failedTotal;
        const elapsedMs = computeRunDurationMs(run);
        const safeRunNameFull = normalizeRunMetadataText(run.name, `Run #${run.sequenceNumber}`);
        const safeRunName = formatBoundedDisplayLabel(safeRunNameFull, 72, `Run #${run.sequenceNumber}`);
        const safeFramework = formatBoundedDisplayLabel(run.framework, 48, 'Unknown');
        const safeMode = formatBoundedDisplayLabel(run.mode, 24, 'run');
        const runStatusLabelText = getRunStatusLabel(run.status);

        const items: ExecutionSidebarItem[] = [
            new ExecutionSidebarItem(safeRunName, {
                description: runStatusLabelText,
                tooltip: `${formatBoundedDisplayLabel(safeRunNameFull, 240, safeRunName)} (Run #${run.sequenceNumber}, ${safeFramework}, ${safeMode}): ${getRunStatusDescription(run.status)}`,
                iconPath: getRunStatusIcon(run.status),
                command: {
                    command: 'gherkinPowerTools.execution.openInspector',
                    title: 'Open Execution Inspector'
                },
                contextValue: 'currentRunHeader'
            }),
            new ExecutionSidebarItem('Framework', {
                description: safeMode === 'debug' ? `${safeFramework} (Debug)` : safeFramework,
                iconPath: new vscode.ThemeIcon('beaker')
            })
        ];

        const missingCapabilities: string[] = [];
        if (!run.capabilities.stepStatus) {
            missingCapabilities.push('step-level status');
        }
        if (!run.capabilities.stepDurations) {
            missingCapabilities.push('step durations');
        }
        if (!run.capabilities.executionLogs) {
            missingCapabilities.push('execution logs');
        }
        if (!run.capabilities.debugging) {
            missingCapabilities.push('debugging');
        }
        if (!run.capabilities.outlineExampleGranularity) {
            missingCapabilities.push('outline row reruns');
        }
        if (missingCapabilities.length > 0) {
            items.push(
                new ExecutionSidebarItem('Capabilities', {
                    description: 'Limited',
                    tooltip: `${safeFramework} does not report or support: ${missingCapabilities.join(', ')}. Available results remain inspectable.`,
                    iconPath: new vscode.ThemeIcon('info', new vscode.ThemeColor('editorInfo.foreground')),
                    command: {
                        command: 'gherkinPowerTools.diagnoseWorkspace',
                        title: 'Diagnose Workspace'
                    },
                    contextValue: 'limitedCapabilitiesNotice'
                })
            );
        }

        if (run.processError) {
            const firstErrLine = normalizeRunMetadataText(
                run.processError.message ? run.processError.message.split('\n')[0] : '',
                'Execution process failed without diagnostic output.'
            );
            items.push(
                new ExecutionSidebarItem('Process Error', {
                    description: formatBoundedDisplayLabel(firstErrLine, 96, 'Execution process failed without diagnostic output.'),
                    tooltip: `${formatBoundedDisplayLabel(firstErrLine, 300, 'Execution process failed without diagnostic output.')} Open Failures or Execution Output to inspect details.`,
                    iconPath: toThemeIcon(getRunStatusSpec('errored')),
                    command: {
                        command: 'gherkinPowerTools.execution.showFailures',
                        title: 'Show Process Error Details'
                    },
                    contextValue: 'processErrorSummary'
                }),
                new ExecutionSidebarItem('Diagnose Workspace', {
                    description: 'Check runner & environment',
                    tooltip: `Run workspace diagnostics to inspect ${safeFramework} runner and configuration issues.`,
                    iconPath: new vscode.ThemeIcon('tools'),
                    command: {
                        command: 'gherkinPowerTools.diagnoseWorkspace',
                        title: 'Diagnose Workspace'
                    },
                    contextValue: 'processErrorDiagnostics'
                })
            );
        }

        if (run.workspaceName) {
            const safeWorkspaceFull = normalizeRunMetadataText(run.workspaceName, '');
            if (safeWorkspaceFull) {
                items.push(
                    new ExecutionSidebarItem('Workspace', {
                        description: formatBoundedDisplayLabel(safeWorkspaceFull, 48, safeWorkspaceFull),
                        tooltip: formatBoundedDisplayLabel(safeWorkspaceFull, 200, safeWorkspaceFull),
                        iconPath: new vscode.ThemeIcon('folder')
                    })
                );
            }
        }

        const scopeTooltip = counts.total === 0
            ? 'No test cases selected or discovered (empty run)'
            : `Selected: ${counts.selected} · Discovered: ${counts.discovered} · Executed: ${counts.executed} · Completed: ${counts.completed}/${counts.total}`;
        const executedDescParts: string[] = [
            counts.discovered !== counts.selected
                ? `${counts.executed} (${counts.discovered} discovered / ${counts.selected} selected)`
                : `${counts.executed} / ${counts.selected}`
        ];
        if (counts.passRatePercent !== undefined) {
            executedDescParts.push(`${counts.passRatePercent}% pass`);
        }

        items.push(
            new ExecutionSidebarItem('Progress', {
                description: counts.total > 0
                    ? `${counts.completed} / ${counts.total} (${counts.progressPercent}%)`
                    : '0 / 0',
                tooltip: scopeTooltip,
                iconPath: new vscode.ThemeIcon('pulse')
            }),
            new ExecutionSidebarItem('Executed', {
                description: executedDescParts.join(' · '),
                tooltip: scopeTooltip,
                iconPath: new vscode.ThemeIcon('run-all')
            }),
            new ExecutionSidebarItem('Passed', {
                description: String(counts.passed),
                tooltip: `${counts.passed} passed: ${getStatusDescription('passed')}`,
                iconPath: toThemeIcon(getExecutionStatusSpec('passed'))
            })
        );

        if (failedTotal > 0 || isTerminalRunStatus(run.status)) {
            items.push(
                new ExecutionSidebarItem('Failed', {
                    description: String(failedTotal),
                    tooltip: failedTotal > 0
                        ? `${failedTotal} failed or errored: ${getStatusDescription('failed')} Click to inspect failures.`
                        : '0 failed scenarios in this run.',
                    iconPath: failedTotal > 0
                        ? toThemeIcon(getExecutionStatusSpec('failed'))
                        : new vscode.ThemeIcon('error'),
                    command: failedTotal > 0
                        ? { command: 'gherkinPowerTools.execution.showFailures', title: 'Show Execution Failures' }
                        : undefined
                })
            );
        }

        if (counts.running > 0) {
            items.push(
                new ExecutionSidebarItem('Running', {
                    description: String(counts.running),
                    tooltip: `${counts.running} running: ${getStatusDescription('running')}`,
                    iconPath: toThemeIcon(getExecutionStatusSpec('running'))
                })
            );
        }

        if (counts.pending > 0) {
            items.push(
                new ExecutionSidebarItem('Pending', {
                    description: String(counts.pending),
                    tooltip: `${counts.pending} pending: ${getStatusDescription('pending')}`,
                    iconPath: toThemeIcon(getExecutionStatusSpec('pending'))
                })
            );
        }

        if (counts.skipped > 0) {
            items.push(
                new ExecutionSidebarItem('Skipped', {
                    description: String(counts.skipped),
                    tooltip: `${counts.skipped} skipped: ${getStatusDescription('skipped')}`,
                    iconPath: toThemeIcon(getExecutionStatusSpec('skipped'))
                })
            );
        }

        if (counts.notExecuted > 0) {
            items.push(
                new ExecutionSidebarItem('Not Executed', {
                    description: String(counts.notExecuted),
                    tooltip: `${counts.notExecuted} not executed: ${getStatusDescription('not_executed')}`,
                    iconPath: toThemeIcon(getExecutionStatusSpec('not_executed'))
                })
            );
        }

        if (counts.unknown > 0) {
            items.push(
                new ExecutionSidebarItem('Unknown', {
                    description: String(counts.unknown),
                    tooltip: `${counts.unknown} unknown: ${getStatusDescription('unknown')}`,
                    iconPath: toThemeIcon(getExecutionStatusSpec('unknown'))
                })
            );
        }

        if (counts.cancelled > 0) {
            items.push(
                new ExecutionSidebarItem('Cancelled', {
                    description: String(counts.cancelled),
                    tooltip: `${counts.cancelled} cancelled: ${getStatusDescription('cancelled')}`,
                    iconPath: toThemeIcon(getExecutionStatusSpec('cancelled'))
                })
            );
        }

        if (counts.unreportedSelected > 0 && isTerminalRunStatus(run.status)) {
            items.push(
                new ExecutionSidebarItem('Unreported', {
                    description: `${counts.unreportedSelected} of ${counts.selected}`,
                    tooltip: `${counts.unreportedSelected} selected test case(s) were never reported by the runner (incomplete run).`,
                    iconPath: new vscode.ThemeIcon('warning', new vscode.ThemeColor('testing.iconQueued'))
                })
            );
        }

        if (run.lateDiagnostics && run.lateDiagnostics.length > 0) {
            items.push(
                new ExecutionSidebarItem('Late Diagnostics', {
                    description: String(run.lateDiagnostics.length),
                    tooltip: `${run.lateDiagnostics.length} late/out-of-order event(s) recorded after terminal transition without overriding authoritative outcome.`,
                    iconPath: new vscode.ThemeIcon('info'),
                    command: {
                        command: 'gherkinPowerTools.execution.showOutput',
                        title: 'Show Execution Output & Late Diagnostics'
                    }
                })
            );
        }

        const durationTooltip = elapsedMs === undefined
            ? (availability.stepDurations === 'unsupported'
                ? 'Execution timing is not provided by this framework or was not recorded.'
                : 'Wall-clock timing unavailable for this run.')
            : (elapsedMs === 0 ? 'Measured wall-clock duration (<1ms)' : `Wall-clock duration: ${formatDurationMs(elapsedMs)}`);

        items.push(
            new ExecutionSidebarItem('Duration', {
                description: formatDurationMs(elapsedMs),
                tooltip: durationTooltip,
                iconPath: new vscode.ThemeIcon('watch')
            })
        );

        if (run.fingerprint) {
            const fp = run.fingerprint;
            items.push(
                new ExecutionSidebarItem('Fingerprint', {
                    description: fp.id,
                    tooltip: formatExecutionFingerprintSummary(fp),
                    iconPath: new vscode.ThemeIcon('tag'),
                    contextValue: 'executionFingerprint'
                })
            );
        }

        return items;
    }

    public dispose(): void {
        this._onDidChangeTreeData.dispose();
    }
}

/**
 * Native VS Code TreeDataProvider for the "Execution Analysis" navigation section.
 */
export class ExecutionAnalysisTreeProvider implements vscode.TreeDataProvider<ExecutionSidebarItem>, vscode.Disposable {
    private readonly _onDidChangeTreeData = new vscode.EventEmitter<ExecutionSidebarItem | undefined | void>();
    public readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
    private cachedItems: ExecutionSidebarItem[] = [];

    constructor(private readonly store: ExecutionResultStore) {}

    public refresh(): void {
        this._onDidChangeTreeData.fire();
    }

    public getTreeItem(element: ExecutionSidebarItem): vscode.TreeItem {
        return element;
    }

    public getParent(): undefined {
        return undefined;
    }

    public getActiveItem(): ExecutionSidebarItem | undefined {
        if (this.cachedItems.length === 0) {
            this.getChildren();
        }
        const selection = this.store.getSelection();
        const targetId = selection.showOutput
            ? 'analysis:output'
            : (selection.tab === 'timeline'
                ? 'analysis:timeline'
                : (selection.tab === 'failures' ? 'analysis:failures' : 'analysis:overview'));
        return this.cachedItems.find(item => item.id === targetId) ?? this.cachedItems[0];
    }

    public getChildren(element?: ExecutionSidebarItem): ExecutionSidebarItem[] {
        if (element) {
            return [];
        }
        const run = this.store.getSelectedRun();
        const selection = this.store.getSelection();
        const counts = run ? computeExecutionCounts(run) : undefined;
        const availability = run ? computeExecutionAvailability(run) : undefined;
        const failureCount = counts ? counts.failedTotal : 0;

        const isOverviewActive = selection.tab === 'overview' && !selection.showOutput;
        const isTimelineActive = selection.tab === 'timeline' && !selection.showOutput;
        const isFailuresActive = selection.tab === 'failures' && !selection.showOutput;
        const isOutputActive = Boolean(selection.showOutput);
        const activeIconColor = new vscode.ThemeColor('textLink.foreground');
        const hasLateDiagnostics = Boolean(run?.lateDiagnostics && run.lateDiagnostics.length > 0);
        const isOutputUnsupported = Boolean(availability && availability.executionLogs === 'unsupported' && !hasLateDiagnostics);
        const isStepsUnsupported = Boolean(availability && availability.steps === 'unsupported');
        const analysisState = classifySidebarAnalysisState(run, isWorkspaceTrusted());
        const failuresIcon = analysisState.failuresIconKind === 'error'
            ? new vscode.ThemeIcon('error', new vscode.ThemeColor('testing.iconFailed'))
            : (analysisState.failuresIconKind === 'passed'
                ? new vscode.ThemeIcon('pass', new vscode.ThemeColor('testing.iconPassed'))
                : new vscode.ThemeIcon('circle-outline'));
        const failuresDesc = isFailuresActive
            ? (analysisState.failuresDescription ? `Active · ${analysisState.failuresDescription}` : 'Active')
            : analysisState.failuresDescription;

        this.cachedItems = [
            new ExecutionSidebarItem('Overview', {
                id: 'analysis:overview',
                description: isOverviewActive ? 'Active' : (!run ? analysisState.failuresDescription : undefined),
                tooltip: 'Live execution summary, interactive execution map, and performance overview',
                iconPath: isOverviewActive
                    ? new vscode.ThemeIcon('dashboard', activeIconColor)
                    : new vscode.ThemeIcon('dashboard'),
                command: {
                    command: 'gherkinPowerTools.execution.showOverview',
                    title: 'Show Execution Overview'
                },
                contextValue: 'analysisOverview'
            }),
            new ExecutionSidebarItem('Execution Timeline', {
                id: 'analysis:timeline',
                description: isTimelineActive ? 'Active' : (isStepsUnsupported ? 'Scenarios only' : undefined),
                tooltip: isStepsUnsupported
                    ? 'Step-level timeline details are not supported by this framework (scenario list available)'
                    : 'Step-by-step scenario execution timeline and durations',
                iconPath: isTimelineActive
                    ? new vscode.ThemeIcon('graph-line', activeIconColor)
                    : new vscode.ThemeIcon('graph-line'),
                command: {
                    command: 'gherkinPowerTools.execution.showTimeline',
                    title: 'Show Execution Timeline'
                },
                contextValue: 'analysisTimeline'
            }),
            new ExecutionSidebarItem(`Failures (${failureCount})`, {
                id: 'analysis:failures',
                description: failuresDesc,
                tooltip: analysisState.failuresTooltip,
                iconPath: failuresIcon,
                command: {
                    command: 'gherkinPowerTools.execution.showFailures',
                    title: 'Show Execution Failures'
                },
                contextValue: 'analysisFailures'
            }),
            new ExecutionSidebarItem('Execution Output', {
                id: 'analysis:output',
                description: isOutputActive
                    ? (isOutputUnsupported ? 'Open · Unsupported' : 'Open')
                    : (isOutputUnsupported ? 'Unsupported' : undefined),
                tooltip: isOutputUnsupported
                    ? 'Execution logs are not supported by this framework'
                    : 'Inspect captured execution logs in the Execution Inspector',
                iconPath: isOutputActive
                    ? new vscode.ThemeIcon('output', activeIconColor)
                    : new vscode.ThemeIcon('output'),
                command: {
                    command: 'gherkinPowerTools.execution.showOutput',
                    title: 'Show Execution Output'
                },
                contextValue: 'analysisOutput'
            })
        ];
        return this.cachedItems;
    }

    public dispose(): void {
        this._onDidChangeTreeData.dispose();
    }
}

/**
 * Native VS Code TreeDataProvider for the "Recent Executions" bounded history list.
 */
export class RecentExecutionsTreeProvider implements vscode.TreeDataProvider<ExecutionSidebarItem>, vscode.Disposable {
    private readonly _onDidChangeTreeData = new vscode.EventEmitter<ExecutionSidebarItem | undefined | void>();
    public readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
    private cachedItems: ExecutionSidebarItem[] = [];

    constructor(private readonly store: ExecutionResultStore) {}

    public refresh(): void {
        this._onDidChangeTreeData.fire();
    }

    public getTreeItem(element: ExecutionSidebarItem): vscode.TreeItem {
        return element;
    }

    public getParent(): undefined {
        return undefined;
    }

    public getSelectedItem(): ExecutionSidebarItem | undefined {
        const selectedRunId = this.store.getSelectedRun()?.id;
        if (!selectedRunId) {
            return undefined;
        }
        const targetId = `recent-run:${selectedRunId}`;
        const existing = this.cachedItems.find(item => item.id === targetId);
        if (existing) {
            return existing;
        }
        this.getChildren();
        return this.cachedItems.find(item => item.id === targetId);
    }

    public getChildren(element?: ExecutionSidebarItem): ExecutionSidebarItem[] {
        if (element) {
            return [];
        }
        const runs = this.store.getAllRuns();
        if (runs.length === 0) {
            this.cachedItems = [
                new ExecutionSidebarItem('No recent executions', {
                    description: 'Open Testing View to run',
                    tooltip: 'No test executions recorded in this session yet. Click to open the native VS Code Testing view.',
                    iconPath: new vscode.ThemeIcon('history'),
                    command: {
                        command: 'workbench.view.testing.focus',
                        title: 'Open Native Testing View'
                    },
                    contextValue: 'emptyRecentExecutions'
                })
            ];
            return this.cachedItems;
        }

        const selectedRunId = this.store.getSelectedRun()?.id;
        this.cachedItems = runs.map((run) => this.buildRunItem(run, run.id === selectedRunId));
        return this.cachedItems;
    }

    private buildRunItem(run: ExecutionRun, isSelected: boolean): ExecutionSidebarItem {
        const counts = computeExecutionCounts(run);
        const failedTotal = counts.failedTotal;
        const durationText = isTerminalRunStatus(run.status)
            ? formatDurationMs(run.durationMs)
            : 'running…';
        const symbol = getRunStatusSymbol(run.status);
        const label = `${symbol} Run #${run.sequenceNumber} · ${durationText}`;

        const safeRunNameFull = normalizeRunMetadataText(run.name, `Run #${run.sequenceNumber}`);
        const safeRunName = formatBoundedDisplayLabel(safeRunNameFull, 64, `Run #${run.sequenceNumber}`);
        const safeFramework = formatBoundedDisplayLabel(run.framework, 48, 'Unknown');
        const safeMode = formatBoundedDisplayLabel(run.mode, 24, 'run');
        const safeWorkspace = run.workspaceName ? formatBoundedDisplayLabel(run.workspaceName, 36, '') : '';

        const descParts: string[] = [];
        if (isSelected) {
            descParts.push('Inspecting');
        }
        descParts.push(safeRunName);
        if (safeWorkspace) {
            descParts.push(safeWorkspace);
        }

        const startedAt = new Date(run.startTime).toLocaleTimeString();
        const tooltip = new vscode.MarkdownString();
        tooltip.supportHtml = false;
        tooltip.isTrusted = false;
        tooltip.appendMarkdown(`**Run #${run.sequenceNumber}: ${escapeMarkdownText(formatBoundedDisplayLabel(safeRunNameFull, 200, safeRunName))}**\n\n`);
        tooltip.appendMarkdown(`- **Status:** ${escapeMarkdownText(getRunStatusLabel(run.status))}\n`);
        tooltip.appendMarkdown(`- **Framework:** ${escapeMarkdownText(safeFramework)} (${escapeMarkdownText(safeMode)})\n`);
        if (safeWorkspace) {
            tooltip.appendMarkdown(`- **Workspace:** ${escapeMarkdownText(formatBoundedDisplayLabel(run.workspaceName, 120, safeWorkspace))}\n`);
        }
        tooltip.appendMarkdown(`- **Started:** ${startedAt}\n`);
        tooltip.appendMarkdown(`- **Duration:** ${durationText}\n`);
        const resultBits: string[] = [
            `${counts.passed} passed`,
            `${failedTotal} failed`,
            `${counts.skipped} skipped`
        ];
        if (counts.notExecuted > 0) {
            resultBits.push(`${counts.notExecuted} not executed`);
        }
        if (counts.unknown > 0) {
            resultBits.push(`${counts.unknown} unknown`);
        }
        if (counts.cancelled > 0) {
            resultBits.push(`${counts.cancelled} cancelled`);
        }
        const scopeSummary = counts.discovered !== counts.selected
            ? `${counts.executed} executed · ${counts.discovered} discovered · ${counts.selected} selected`
            : `${counts.executed} executed · ${counts.selected} selected`;
        tooltip.appendMarkdown(`- **Results:** ${resultBits.join(', ')} (${scopeSummary})`);

        return new ExecutionSidebarItem(label, {
            id: `recent-run:${run.id}`,
            description: descParts.join(' · '),
            tooltip,
            iconPath: getRunStatusIcon(run.status),
            command: {
                command: 'gherkinPowerTools.execution.openInspector',
                title: 'Inspect Run',
                arguments: [{ runId: run.id }]
            },
            contextValue: isTerminalRunStatus(run.status) ? 'recentCompletedRun' : 'recentActiveRun'
        });
    }

    public dispose(): void {
        this._onDidChangeTreeData.dispose();
    }
}

/**
 * Coordinates all three native TreeViews inside the Gherkin Execution Activity Bar
 * container with throttled refreshes and clean resource disposal.
 */
export class GherkinExecutionSidebar implements vscode.Disposable {
    public readonly currentProvider: CurrentExecutionTreeProvider;
    public readonly analysisProvider: ExecutionAnalysisTreeProvider;
    public readonly recentProvider: RecentExecutionsTreeProvider;

    private readonly currentView: vscode.TreeView<ExecutionSidebarItem>;
    private readonly analysisView: vscode.TreeView<ExecutionSidebarItem>;
    private readonly recentView: vscode.TreeView<ExecutionSidebarItem>;
    private readonly disposables: vscode.Disposable[] = [];
    private readonly _onDidChangeVisibility = new vscode.EventEmitter<boolean>();
    public readonly onDidChangeVisibility = this._onDidChangeVisibility.event;
    private refreshTimer: ReturnType<typeof setTimeout> | undefined;
    private badgeTimer: ReturnType<typeof setTimeout> | undefined;
    private visibilityTimer: ReturnType<typeof setTimeout> | undefined;
    private lastVisible = false;
    private disposed = false;

    constructor(private readonly store: ExecutionResultStore, private readonly throttleMs: number = 120) {
        this.currentProvider = new CurrentExecutionTreeProvider(store);
        this.analysisProvider = new ExecutionAnalysisTreeProvider(store);
        this.recentProvider = new RecentExecutionsTreeProvider(store);

        this.currentView = vscode.window.createTreeView('gherkinPowerTools.views.currentExecution', {
            treeDataProvider: this.currentProvider,
            showCollapseAll: false
        });
        this.analysisView = vscode.window.createTreeView('gherkinPowerTools.views.executionAnalysis', {
            treeDataProvider: this.analysisProvider,
            showCollapseAll: false
        });
        this.recentView = vscode.window.createTreeView('gherkinPowerTools.views.recentExecutions', {
            treeDataProvider: this.recentProvider,
            showCollapseAll: false
        });

        this.lastVisible = this.isVisible();
        const handleVisibilityChange = () => {
            if (this.disposed) {
                return;
            }
            if (this.visibilityTimer) {
                clearTimeout(this.visibilityTimer);
            }
            // Wait one short tick so all 3 child TreeViews settle when switching Activity Bar containers
            this.visibilityTimer = setTimeout(() => {
                this.visibilityTimer = undefined;
                if (this.disposed) {
                    return;
                }
                const next = this.isVisible();
                if (next !== this.lastVisible) {
                    this.lastVisible = next;
                    if (next) {
                        this.refreshImmediate();
                    }
                    this._onDidChangeVisibility.fire(next);
                }
            }, 30);
        };

        this.disposables.push(
            this._onDidChangeVisibility,
            this.currentProvider,
            this.analysisProvider,
            this.recentProvider,
            this.currentView,
            this.analysisView,
            this.recentView,
            this.currentView.onDidChangeVisibility(handleVisibilityChange),
            this.analysisView.onDidChangeVisibility(handleVisibilityChange),
            this.recentView.onDidChangeVisibility(handleVisibilityChange),
            store.onDidChange((event) => {
                if (this.isVisible()) {
                    if (event.isTerminalTransition || event.kind === 'run_added' || event.kind === 'history_cleared') {
                        this.refreshImmediate();
                    } else {
                        this.scheduleRefresh();
                    }
                } else if (event.isTerminalTransition || event.kind === 'run_added' || event.kind === 'history_cleared') {
                    this.flushBadgeImmediate();
                } else {
                    this.scheduleBadgeUpdate();
                }
            }),
            store.onDidChangeSelection(() => {
                if (this.isVisible()) {
                    this.refreshImmediate();
                } else {
                    this.flushBadgeImmediate();
                }
            })
        );

        this.updateBadge();
    }

    public isVisible(): boolean {
        return this.currentView.visible || this.analysisView.visible || this.recentView.visible;
    }

    public refreshImmediate(): void {
        if (this.disposed) {
            return;
        }
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
            this.refreshTimer = undefined;
        }
        if (this.badgeTimer) {
            clearTimeout(this.badgeTimer);
            this.badgeTimer = undefined;
        }
        this.currentProvider.refresh();
        this.analysisProvider.refresh();
        this.recentProvider.refresh();
        this.updateBadge();
    }

    private flushBadgeImmediate(): void {
        if (this.disposed) {
            return;
        }
        if (this.badgeTimer) {
            clearTimeout(this.badgeTimer);
            this.badgeTimer = undefined;
        }
        this.updateBadge();
    }

    private scheduleBadgeUpdate(): void {
        if (this.disposed || this.badgeTimer) {
            return;
        }
        this.badgeTimer = setTimeout(() => {
            this.badgeTimer = undefined;
            if (!this.disposed) {
                this.updateBadge();
            }
        }, this.throttleMs);
    }

    private scheduleRefresh(): void {
        if (this.disposed || this.refreshTimer) {
            return;
        }
        this.refreshTimer = setTimeout(() => {
            this.refreshTimer = undefined;
            if (!this.disposed) {
                this.refreshImmediate();
            }
        }, this.throttleMs);
    }

    private updateBadge(): void {
        if (this.disposed) {
            return;
        }
        const run = this.store.getSelectedRun();
        if (!run) {
            this.currentView.badge = undefined;
            return;
        }
        const counts = computeExecutionCounts(run);
        const failures = counts.failedTotal;
        if (!isTerminalRunStatus(run.status)) {
            this.currentView.badge = {
                value: Math.max(1, counts.running),
                tooltip: `Execution in progress (${counts.completed}/${counts.total})`
            };
        } else if (failures > 0) {
            this.currentView.badge = {
                value: failures,
                tooltip: `${failures} failed test case${failures === 1 ? '' : 's'}`
            };
        } else {
            this.currentView.badge = undefined;
        }
    }

    public getLifecycleResourceCounts(): Readonly<{
        disposed: boolean;
        hasRefreshTimer: boolean;
        hasBadgeTimer: boolean;
        hasVisibilityTimer: boolean;
        activeDisposables: number;
    }> {
        return Object.freeze({
            disposed: this.disposed,
            hasRefreshTimer: this.refreshTimer !== undefined,
            hasBadgeTimer: this.badgeTimer !== undefined,
            hasVisibilityTimer: this.visibilityTimer !== undefined,
            activeDisposables: this.disposables.length
        });
    }

    public dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        if (this.refreshTimer) {
            clearTimeout(this.refreshTimer);
            this.refreshTimer = undefined;
        }
        if (this.badgeTimer) {
            clearTimeout(this.badgeTimer);
            this.badgeTimer = undefined;
        }
        if (this.visibilityTimer) {
            clearTimeout(this.visibilityTimer);
            this.visibilityTimer = undefined;
        }
        while (this.disposables.length > 0) {
            const d = this.disposables.pop();
            try {
                d?.dispose();
            } catch {
                // Ignore disposal errors
            }
        }
    }
}
