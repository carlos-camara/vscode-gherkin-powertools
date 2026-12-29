import * as vscode from 'vscode';
import * as os from 'os';
import { WorkspaceEventBus } from './eventBus';
import { GherkinFormattingEditProvider } from './formatter';
import { GherkinDocumentSymbolProvider } from './outline';
import { GherkinFoldingRangeProvider } from './folding';
import { GherkinLinter } from './linter';
import { GherkinHighlighter } from './highlighter';
import { showProjectHealthDashboard, disposeProjectHealthDashboard } from './statistics';
import { MetricsHistory } from './history';
import { clearBehaveProjectConfigCache } from './behaveConfig';
import { GherkinDefinitionProvider } from './definition';
import { SymbolCache, FeatureCache } from './cache';
import { logger } from './logger';
import { GherkinCodeActionProvider, applySafeFixAll } from './codeAction';
import { diagnosticRegistry } from './rules';
import { SuppressionEngine } from './suppressions';
import { GherkinCompletionProvider, CompletionContextCache } from './completion';
import { CompletionRankingService } from './completionRanking';
import { explainCompletionRanking, disposeCompletionDiagnosticsChannel } from './completionDiagnostics';
import { GherkinHoverProvider } from './hover';
import { astRepository } from './ast';
import { WorkspaceGraph } from './graph';
import { metricsLogger } from './metrics';
import { discoveryService } from './discovery';
import { featureDiscoveryService } from './featureDiscovery';
import { PytestBddDiscoveryService } from './frameworks/pytestBddDiscovery';
import { PytestBddEditorIntelligenceService } from './frameworks/pytestBddEditorService';
import { registerExecutionListeners, disposeAllActiveExecutions } from './execution';
import { showDiagnosticsReport, disposeDiagnosticsChannel } from './diagnostics';
import { FirstRunExperience, runDeferredOnboarding } from './onboarding';
import { showCommandCenter } from './commandCenter';
import { GherkinTestController } from './testController';
import { ExecutionResultStore } from './executionInspector/store';
import { createDefaultExecutionAdapterRegistry } from './executionInspector/defaultAdapters';
import { GherkinExecutionSidebar } from './executionInspector/sidebarProvider';
import { ExecutionInspectorController } from './executionInspector/inspectorPanel';
import { isFailureStatus } from './executionInspector/models';
import { StepRefactoringService } from './refactoring';
import { GherkinRenameProvider } from './renameProvider';
import { GherkinReferenceProvider } from './references';
import { ConfigurationService, ConfigurationLoader, ProjectConfiguration } from './configuration';
import {
    PROJECT_CONFIG_WATCHER_GLOB,
    isProjectConfigUriForRoot,
    resolveVsCodeProjectConfig
} from './projectConfigResolution';
import { ContextualFeatureDiscoveryService } from './contextualDiscovery';
import { ImpactCodeLensProvider } from './impactCodeLens';
import { AntiPatternDiagnosticsManager } from './antiPatternDiagnostics';
import { DeferredBootstrap } from './bootstrap';
import { IndexingFeedbackController } from './indexingFeedback';
import { EnvironmentIndexService } from './environmentIndex';
import { GherkinInlayHintsProvider } from './inlayHints';

import { executeMigrations, migrateLegacyExecutionSettings } from './activation/migration';
import { GherkinContextService } from './activation/contextService';
import { registerWalkthroughCommands } from './activation/walkthrough';
import { registerProductionCommands } from './activation/commands';
import { ExtensionLifecycle, LifecycleSnapshot } from './activation/lifecycle';
import { FileLifecycleCoordinator } from './fileLifecycle';
import { requireWorkspaceTrust } from './utils/workspaceTrust';
import { clearCaseSensitivityCache } from './utils/resourceIdentity';

export interface ActivateOptions {
    /** Optional async hook executed before configuration initialization (used by lifecycle tests). */
    beforeConfigInit?: (token: vscode.CancellationToken) => Promise<void>;
    /** Override DeferredBootstrap delay in milliseconds (default: 2000). */
    bootstrapDelayMs?: number;
    /** Optional sink for essential failure notifications. */
    onEssentialErrorNotification?: (message: string) => void;
    /** Skip optional onboarding / first-run prompts (useful for deterministic tests). */
    skipOnboarding?: boolean;
}

export interface StartupMetricsSnapshot {
    readonly activationGeneration: number;
    readonly lastActivateMs: number;
    readonly inspectorInstantiated: boolean;
    readonly deferredBootstrapState: string;
}

let activeLifecycle: ExtensionLifecycle | undefined;
let activationGeneration = 0;
let lastActivateMs = 0;
let activeInspectorInstantiated = false;
let activeBootstrapRef: DeferredBootstrap | undefined;

/**
 * Returns an immutable snapshot of the current (or most recently terminated)
 * extension activation lifecycle for diagnostics and verification.
 */
export function getExtensionLifecycleSnapshot(): LifecycleSnapshot | undefined {
    return activeLifecycle?.getSnapshot();
}

/**
 * Returns lightweight startup and lazy-initialization metrics for activation audits.
 */
export function getStartupMetrics(): StartupMetricsSnapshot {
    return Object.freeze({
        activationGeneration,
        lastActivateMs,
        inspectorInstantiated: activeInspectorInstantiated,
        deferredBootstrapState: activeBootstrapRef?.state ?? 'idle'
    });
}

const GHERKIN_LANGUAGES = ['feature', 'gherkin'];

class VsCodeConfigurationLoader implements ConfigurationLoader {
    async load(workspaceFolder: vscode.WorkspaceFolder | undefined): Promise<ProjectConfiguration | null> {
        if (!workspaceFolder) return null;
        return resolveVsCodeProjectConfig(workspaceFolder.uri);
    }
}

export async function activate(context: vscode.ExtensionContext, options: ActivateOptions = {}) {
    const activateStart = Date.now();
    // Repeated activation safety: cleanly cancel and dispose any prior activation generation
    if (activeLifecycle && !activeLifecycle.isDisposed) {
        logger.debug(`Extension: Repeated activate() detected; disposing prior lifecycle generation ${activeLifecycle.generation}.`);
        activeLifecycle.dispose();
    }
    activeInspectorInstantiated = false;
    activeBootstrapRef = undefined;

    const lifecycle = new ExtensionLifecycle(++activationGeneration, context.subscriptions, {
        onEssentialErrorNotification: options.onEssentialErrorNotification
    });
    activeLifecycle = lifecycle;

    const abortIfCancelled = (): boolean => {
        if (lifecycle.isCancelledOrDisposed) {
            lifecycle.dispose();
            return true;
        }
        return false;
    };

    logger.info('Extension "vscode-gherkin-powertools" is now active.');

    try {
        // 1. Optional Migrations & Legacy Cleanup (isolated so optional failure degrades gracefully)
        try {
            await executeMigrations(context);
        } catch (err) {
            if (!lifecycle.isCancelledOrDisposed) {
                lifecycle.recordDegraded('migrations', 'optional', err);
            }
        }
        if (abortIfCancelled()) {
            return;
        }

        if (options.beforeConfigInit) {
            await options.beforeConfigInit(lifecycle.token);
            if (abortIfCancelled()) {
                return;
            }
        }

        // 2. Core Services
        const eventBus = new WorkspaceEventBus();
        if (!lifecycle.register(eventBus)) {
            return;
        }

        const configDiagnostics = vscode.languages.createDiagnosticCollection('gherkin-configuration');
        if (!lifecycle.register(configDiagnostics)) {
            return;
        }
        const configLoader = new VsCodeConfigurationLoader();
        const configService = new ConfigurationService(configDiagnostics, configLoader);
        configService.setEventBus(eventBus);
        await configService.initialize();
        if (abortIfCancelled()) {
            return;
        }

        const configWatcher = vscode.workspace.createFileSystemWatcher(PROJECT_CONFIG_WATCHER_GLOB);
        if (!lifecycle.register(configWatcher)) {
            return;
        }

        const suppressionWatcher = vscode.workspace.createFileSystemWatcher('**/.gherkin-pt-suppressions.json');
        if (!lifecycle.register(suppressionWatcher)) {
            return;
        }

        const contextService = new GherkinContextService();
        if (!lifecycle.register(contextService)) {
            return;
        }

        if (!lifecycle.register(metricsLogger.bindForLifecycle())) {
            return;
        }
        if (!lifecycle.register(...registerExecutionListeners())) {
            return;
        }

        // 3. Service Dependencies
        discoveryService.configService = configService;
        discoveryService.eventBus = eventBus;
        featureDiscoveryService.configService = configService;
        featureDiscoveryService.eventBus = eventBus;
        const pytestBddDiscovery = new PytestBddDiscoveryService();
        pytestBddDiscovery.configService = configService;
        pytestBddDiscovery.eventBus = eventBus;
        if (!lifecycle.register(pytestBddDiscovery)) {
            return;
        }

        const pytestBddEditor = new PytestBddEditorIntelligenceService(
            configService,
            pytestBddDiscovery,
            eventBus
        );
        if (!lifecycle.register(pytestBddEditor)) {
            return;
        }

        const executionStore = new ExecutionResultStore();
        if (!lifecycle.register(executionStore)) {
            return;
        }

        const executionAdapters = createDefaultExecutionAdapterRegistry({
            extensionPath: context.extensionPath
        });
        const testController = new GherkinTestController(
            context,
            configService,
            undefined,
            executionStore,
            executionAdapters,
            pytestBddEditor
        );
        testController.setEventBus(eventBus);
        if (!lifecycle.register(testController)) {
            return;
        }

        // Caches and Analytics
        const symbolCache = new SymbolCache();
        symbolCache.setEventBus(eventBus);
        if (!lifecycle.register(symbolCache)) {
            return;
        }

        const executionSidebar = new GherkinExecutionSidebar(executionStore);
        if (!lifecycle.register(executionSidebar)) {
            return;
        }

        // Defer optional ExecutionInspectorController instantiation until the user opens
        // the Execution sidebar or invokes an Execution Inspector command.
        let executionInspector: ExecutionInspectorController | undefined;
        const getOrCreateExecutionInspector = (): ExecutionInspectorController | undefined => {
            if (lifecycle.isCancelledOrDisposed) {
                return undefined;
            }
            if (!executionInspector) {
                const candidate = new ExecutionInspectorController(
                    executionStore,
                    symbolCache,
                    testController,
                    100,
                    executionSidebar,
                    context.workspaceState
                );
                if (!lifecycle.register(candidate)) {
                    return undefined;
                }
                executionInspector = candidate;
                activeInspectorInstantiated = true;
            }
            return executionInspector;
        };

        if (!lifecycle.register(
            executionSidebar.onDidChangeVisibility((visible) => {
                if (visible && !lifecycle.isCancelledOrDisposed && !executionInspector) {
                    getOrCreateExecutionInspector()?.open({ tab: executionStore.getSelection().tab || 'overview' });
                }
            })
        )) {
            return;
        }

        const featureCache = new FeatureCache();
        featureCache.setEventBus(eventBus);
        if (!lifecycle.register(featureCache)) {
            return;
        }

        const environmentIndex = new EnvironmentIndexService();
        environmentIndex.setEventBus(eventBus);
        environmentIndex.startWatcher();
        if (!lifecycle.register(environmentIndex)) {
            return;
        }

        astRepository.setEventBus(eventBus);
        if (!lifecycle.register({ dispose: () => astRepository.dispose() })) {
            return;
        }

        const workspaceGraph = new WorkspaceGraph(symbolCache);
        workspaceGraph.setEventBus(eventBus);
        if (!lifecycle.register({ dispose: () => workspaceGraph.dispose() })) {
            return;
        }

        const rankingService = new CompletionRankingService(workspaceGraph, context.workspaceState);
        const completionContextCache = new CompletionContextCache();
        if (!lifecycle.register(completionContextCache)) {
            return;
        }

        const antiPatternDiagnostics = new AntiPatternDiagnosticsManager(workspaceGraph, symbolCache, eventBus, configService);
        if (!lifecycle.register(antiPatternDiagnostics)) {
            return;
        }

        const contextualDiscoveryService = new ContextualFeatureDiscoveryService(context, workspaceGraph);
        if (!lifecycle.register(contextualDiscoveryService)) {
            return;
        }

        // 4. Action Services & Command Modules
        const refactoringService = new StepRefactoringService(workspaceGraph, symbolCache);
        const renameProvider = new GherkinRenameProvider(refactoringService, workspaceGraph, pytestBddEditor);
        const referenceProvider = new GherkinReferenceProvider(workspaceGraph, symbolCache, pytestBddEditor);
        const impactCodeLensProvider = new ImpactCodeLensProvider(workspaceGraph);
        if (!lifecycle.register(impactCodeLensProvider)) {
            return;
        }
        const formatter = new GherkinFormattingEditProvider(configService);
        const symbolProvider = new GherkinDocumentSymbolProvider();

        // 5. Deferred background tasks (cooperatively linked to lifecycle token)
        const bootstrap = new DeferredBootstrap(
            {
                symbolCache,
                featureCache,
                workspaceGraph,
                impactCodeLensProvider,
                eventBus,
                discoveryService,
                featureDiscoveryService,
                pytestBddDiscovery
            },
            options.bootstrapDelayMs ?? 2000,
            {
                cancellationToken: lifecycle.token,
                onDegraded: (summary) => {
                    for (const failed of [...summary.failedOptional, ...summary.failedDependent]) {
                        lifecycle.recordDegraded(failed.id, failed.criticality, failed.error || 'Initialization failed');
                    }
                },
                onEssentialFailure: (failures) => {
                    for (const failed of failures) {
                        lifecycle.reportEssentialFailure(failed.id, failed.error || 'Initialization failed', false);
                    }
                },
                onRecovered: () => {
                    const recoveredIds = bootstrap
                        .getDiagnostics()
                        .filter(cap => cap.state === 'ready')
                        .map(cap => cap.id);
                    lifecycle.clearRecoveredComponents(recoveredIds);
                }
            }
        );
        activeBootstrapRef = bootstrap;
        const indexingFeedback = new IndexingFeedbackController(bootstrap, { workspaceGraph });
        if (!lifecycle.register(bootstrap, indexingFeedback)) {
            return;
        }

        // 6. Contextual Subscriptions for commands
        if (!lifecycle.register(
            ...registerWalkthroughCommands(formatter, configService),
            ...registerProductionCommands({
                configService,
                refactoringService,
                symbolCache,
                eventBus,
                testController,
                pytestBddEditor
            })
        )) {
            return;
        }

        // Additional generic commands
        if (!lifecycle.register(
            vscode.commands.registerCommand('gherkinPowerTools.showMetrics', () => { metricsLogger.showMetrics(); }),
            vscode.commands.registerCommand('gherkinPowerTools.replayOnboarding', () => { FirstRunExperience.replayOnboarding(context); }),
            vscode.commands.registerCommand('gherkinPowerTools.resetContextualRecommendations', async () => {
                await contextualDiscoveryService.reset();
                vscode.window.showInformationMessage("Feature recommendations reset.");
            }),
            vscode.commands.registerCommand('gherkinPowerTools.internal.recordCompletion', (ids: string | string[]) => { rankingService.recordCompletion(ids); }),
            vscode.commands.registerCommand('gherkinPowerTools.showGherkinHealth', () => showProjectHealthDashboard(context, workspaceGraph, symbolCache, configService, pytestBddEditor)),
            vscode.commands.registerCommand('gherkinPowerTools.analytics.exportHistory', async () => {
                const history = new MetricsHistory(context);
                const data = history.exportHistory();
                const doc = await vscode.workspace.openTextDocument({ content: data, language: 'json' });
                await vscode.window.showTextDocument(doc);
            }),
            vscode.commands.registerCommand('gherkinPowerTools.analytics.clearHistory', () => {
                const history = new MetricsHistory(context);
                history.clearHistory();
                vscode.window.showInformationMessage("Historical trends cleared.");
            }),
            vscode.commands.registerCommand('gherkinPowerTools.commandCenter', showCommandCenter),
            vscode.commands.registerCommand('gherkinPowerTools.diagnostics.explainCompletionRanking', () => {
                return explainCompletionRanking(symbolCache, rankingService, completionContextCache);
            }),
            vscode.commands.registerCommand('gherkinPowerTools.diagnoseWorkspace', () => {
                return showDiagnosticsReport(context, symbolCache, featureCache, configService, bootstrap, undefined, workspaceGraph);
            }),
            vscode.commands.registerCommand('gherkinPowerTools.showIndexingStatus', () => {
                return indexingFeedback.showStatusQuickPick();
            }),
            vscode.commands.registerCommand('gherkinPowerTools.execution.openInspector', (arg?: { runId?: string; tab?: 'overview' | 'timeline' | 'failures'; scenarioId?: string; showOutput?: boolean }) => {
                getOrCreateExecutionInspector()?.open(arg);
            }),
            vscode.commands.registerCommand('gherkinPowerTools.execution.inspectLatest', () => {
                const latest = executionStore.getLatestRun();
                getOrCreateExecutionInspector()?.open({ runId: latest?.id, tab: 'overview', showOutput: false });
            }),
            vscode.commands.registerCommand('gherkinPowerTools.execution.inspectTestItem', (testItem?: vscode.TestItem) => {
                if (testItem && typeof testItem.id === 'string') {
                    const match = executionStore.findScenarioByTestItemId(testItem.id);
                    if (match) {
                        const targetTab = isFailureStatus(match.scenario.status) ? 'failures' : 'timeline';
                        getOrCreateExecutionInspector()?.open({
                            runId: match.run.id,
                            scenarioId: match.scenario.id,
                            tab: targetTab,
                            showOutput: false
                        });
                        return;
                    }
                }
                getOrCreateExecutionInspector()?.open({ tab: 'overview', showOutput: false });
            }),
            vscode.commands.registerCommand('gherkinPowerTools.execution.showOverview', () => {
                getOrCreateExecutionInspector()?.open({ tab: 'overview', showOutput: false });
            }),
            vscode.commands.registerCommand('gherkinPowerTools.execution.showTimeline', () => {
                getOrCreateExecutionInspector()?.open({ tab: 'timeline', showOutput: false });
            }),
            vscode.commands.registerCommand('gherkinPowerTools.execution.showFailures', () => {
                getOrCreateExecutionInspector()?.open({ tab: 'failures', showOutput: false });
            }),
            vscode.commands.registerCommand('gherkinPowerTools.execution.showOutput', () => {
                getOrCreateExecutionInspector()?.open({ showOutput: true });
            }),
            vscode.commands.registerCommand('gherkinPowerTools.execution.clearHistory', () => {
                const removed = executionStore.clearCompletedHistory();
                if (removed > 0) {
                    vscode.window.showInformationMessage(`Cleared ${removed} completed execution${removed === 1 ? '' : 's'} from recent history.`);
                } else {
                    vscode.window.showInformationMessage('No completed executions to clear.');
                }
            }),
            vscode.commands.registerCommand('gherkinPowerTools.execution.refreshSidebar', () => {
                executionSidebar.refreshImmediate();
            })
        )) {
            return;
        }

        if (!lifecycle.register(vscode.languages.registerCodeLensProvider({ language: 'python' }, impactCodeLensProvider))) {
            return;
        }

        // 7. Providers Initialization
        const linter = new GherkinLinter(symbolCache, configService, pytestBddEditor);
        linter.setWorkspaceGraph(workspaceGraph);
        linter.setEventBus(eventBus);

        const highlighter = new GherkinHighlighter();
        highlighter.setEventBus(eventBus);

        if (!lifecycle.register(linter, highlighter)) {
            return;
        }

        const fileLifecycle = new FileLifecycleCoordinator({
            discoveryService,
            featureDiscoveryService,
            symbolCache,
            featureCache,
            workspaceGraph,
            environmentIndex,
            astRepository,
            completionContextCache,
            testController,
            linter,
            antiPatternDiagnostics,
            executionStore,
            pytestBddDiscovery,
            pytestBddEditor,
            eventBus
        });
        if (!lifecycle.register(fileLifecycle)) {
            return;
        }

        if (!lifecycle.register(
            vscode.commands.registerCommand('gherkinPowerTools.suppressFinding', async (ruleId: string, uriString: string, scopeType?: string, scopeValue?: string) => {
                if (!requireWorkspaceTrust('suppression')) {
                    return;
                }
                const uri = vscode.Uri.parse(uriString);
                const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
                if (!workspaceFolder) {
                    vscode.window.showErrorMessage("Cannot suppress finding outside of a workspace.");
                    return;
                }

                const reason = await vscode.window.showInputBox({
                    prompt: `Reason for suppressing '${ruleId}'`,
                    placeHolder: "E.g. Approved exception for legacy component",
                    validateInput: text => {
                        return text.trim().length > 0 ? null : 'A reason is required.';
                    }
                });

                if (!reason) {
                    return; // User cancelled
                }

                const engine = new SuppressionEngine(workspaceFolder.uri, { deferLoad: true });

                try {
                    await engine.loadAsync();
                    await engine.addSuppressionAsync({
                        ruleId,
                        uri: uri.toString(),
                        scopeType,
                        scopeValue,
                        reason,
                        timestamp: new Date().toISOString(),
                        by: process.env.USER || process.env.USERNAME || (() => { try { return os.userInfo().username; } catch { return 'Unknown'; } })()
                    });
                    vscode.window.showInformationMessage(`Suppressed '${ruleId}'`);
                    // Re-lint the file to remove the diagnostic immediately
                    const doc = await vscode.workspace.openTextDocument(uri);
                    linter.immediateLint(doc);
                    eventBus.publish({ type: 'suppressionsChanged', folder: workspaceFolder });
                } catch (err) {
                    vscode.window.showErrorMessage(`Failed to add suppression: ${err}`);
                }
            }),
            vscode.commands.registerCommand('gherkinPowerTools.fixAllAuto', async (uri: vscode.Uri, token?: vscode.CancellationToken) => {
                if (token?.isCancellationRequested) return;
                const document = await vscode.workspace.openTextDocument(uri);
                const result = await applySafeFixAll(document, diagnosticRegistry.get(document.uri.toString()) || [], { token });
                if (result.status === 'applied') {
                    linter.immediateLint(document);
                } else if (result.status === 'cancelled') {
                    return;
                } else if (result.status === 'stale-document') {
                    vscode.window.showWarningMessage('Document changed before fixes could be applied. Please try again.');
                } else if (result.status === 'rejected' || result.status === 'error') {
                    vscode.window.showWarningMessage('Could not apply automatic fixes. The document may be read-only or have changed.');
                }
            }),
            vscode.commands.registerCommand('gherkinPowerTools.fixAllSafe', async (token?: vscode.CancellationToken) => {
                if (token?.isCancellationRequested) return;
                const editor = vscode.window.activeTextEditor;
                if (!editor) return;
                const doc = editor.document;
                const diagnostics = diagnosticRegistry.get(doc.uri.toString()) || [];
                const result = await applySafeFixAll(doc, diagnostics, { expectedVersion: doc.version, token });
                if (result.status === 'applied') {
                    linter.immediateLint(doc);
                } else if (result.status === 'cancelled') {
                    return;
                } else if (result.status === 'no-edits') {
                    vscode.window.showInformationMessage("No safe deterministic fixes available in this file.");
                } else if (result.status === 'stale-document') {
                    vscode.window.showWarningMessage('Document changed before fixes could be applied. Please try again.');
                } else if (result.status === 'rejected' || result.status === 'error') {
                    vscode.window.showWarningMessage('Could not apply safe fixes. The document may be read-only or have changed.');
                }
            }),
            vscode.languages.registerRenameProvider({ language: 'python' }, renameProvider),
            vscode.languages.registerReferenceProvider({ language: 'python' }, referenceProvider)
        )) {
            return;
        }

        const definitionProvider = new GherkinDefinitionProvider(symbolCache, environmentIndex, pytestBddEditor);
        const hoverProvider = new GherkinHoverProvider(symbolCache, featureCache, environmentIndex, pytestBddEditor);
        const completionProvider = new GherkinCompletionProvider(symbolCache, rankingService, completionContextCache, featureCache, environmentIndex, pytestBddEditor);
        const codeActionProvider = new GherkinCodeActionProvider(symbolCache, pytestBddEditor);
        const inlayHintsProvider = new GherkinInlayHintsProvider(symbolCache);
        const foldingRangeProvider = new GherkinFoldingRangeProvider();

        if (!lifecycle.register(
            vscode.languages.registerDefinitionProvider({ language: 'python' }, definitionProvider),
            vscode.languages.registerHoverProvider({ language: 'python' }, hoverProvider)
        )) {
            return;
        }

        for (const language of GHERKIN_LANGUAGES) {
            if (!lifecycle.register(
                vscode.languages.registerDocumentFormattingEditProvider({ language }, formatter),
                vscode.languages.registerDocumentRangeFormattingEditProvider({ language }, formatter),
                vscode.languages.registerOnTypeFormattingEditProvider({ language }, formatter, '|', '\n'),
                vscode.languages.registerDocumentSymbolProvider({ language }, symbolProvider),
                vscode.languages.registerFoldingRangeProvider({ language }, foldingRangeProvider),
                vscode.languages.registerDefinitionProvider({ language }, definitionProvider),
                vscode.languages.registerCompletionItemProvider({ language }, completionProvider, ' ', '<', '@'),
                vscode.languages.registerHoverProvider({ language }, hoverProvider),
                vscode.languages.registerCodeActionsProvider({ language }, codeActionProvider, { providedCodeActionKinds: GherkinCodeActionProvider.providedCodeActionKinds }),
                vscode.languages.registerRenameProvider({ language }, renameProvider),
                vscode.languages.registerReferenceProvider({ language }, referenceProvider),
                vscode.languages.registerInlayHintsProvider({ language }, inlayHintsProvider)
            )) {
                return;
            }
        }

        // 8. Reactive Watchers and Bus bindings (all tracked and cancelled on disposal)
        if (!lifecycle.register(
            vscode.workspace.onDidChangeConfiguration(e => {
                if (!lifecycle.isCancelledOrDisposed && e.affectsConfiguration('gherkinPowerTools')) {
                    configService.invalidateCache();
                }
            }),
            configWatcher.onDidChange(uri => {
                if (lifecycle.isCancelledOrDisposed) { return; }
                const folder = vscode.workspace.getWorkspaceFolder(uri);
                if (!folder || !isProjectConfigUriForRoot(uri, folder.uri)) { return; }
                void configService.loadConfiguration(uri).catch(err => {
                    logger.error(`Error reloading configuration: ${err}`);
                });
            }),
            configWatcher.onDidCreate(uri => {
                if (lifecycle.isCancelledOrDisposed) { return; }
                const folder = vscode.workspace.getWorkspaceFolder(uri);
                if (!folder || !isProjectConfigUriForRoot(uri, folder.uri)) { return; }
                void configService.loadConfiguration(uri).catch(err => {
                    logger.error(`Error loading created configuration: ${err}`);
                });
            }),
            configWatcher.onDidDelete(uri => {
                if (lifecycle.isCancelledOrDisposed) { return; }
                const folder = vscode.workspace.getWorkspaceFolder(uri);
                if (!folder || !isProjectConfigUriForRoot(uri, folder.uri)) { return; }
                void configService.loadConfiguration(uri).catch(err => {
                    logger.error(`Error handling deleted configuration: ${err}`);
                });
            }),
            suppressionWatcher.onDidChange(() => {
                if (!lifecycle.isCancelledOrDisposed) {
                    eventBus.publish({ type: 'suppressionsChanged' });
                }
            }),
            suppressionWatcher.onDidCreate(() => {
                if (!lifecycle.isCancelledOrDisposed) {
                    eventBus.publish({ type: 'suppressionsChanged' });
                }
            }),
            suppressionWatcher.onDidDelete(() => {
                if (!lifecycle.isCancelledOrDisposed) {
                    eventBus.publish({ type: 'suppressionsChanged' });
                }
            }),
            vscode.workspace.onDidOpenTextDocument(document => {
                if (!lifecycle.isCancelledOrDisposed) {
                    eventBus.publish({ type: 'textDocumentOpened', document });
                }
            }),
            vscode.workspace.onDidChangeTextDocument(event => {
                if (!lifecycle.isCancelledOrDisposed) {
                    eventBus.publish({ type: 'textDocumentChanged', event });
                }
            }),
            vscode.workspace.onDidCloseTextDocument(doc => {
                if (!lifecycle.isCancelledOrDisposed) {
                    linter.clear(doc);
                    completionContextCache.invalidate(doc.uri);
                    eventBus.publish({ type: 'textDocumentClosed', document: doc });
                }
            }),
            ...(typeof vscode.workspace.onDidRenameFiles === 'function'
                ? [
                    vscode.workspace.onDidRenameFiles(e => {
                        if (!lifecycle.isCancelledOrDisposed) {
                            void fileLifecycle.handleFilesRenamed(e.files);
                        }
                    })
                ]
                : []),
            ...(typeof vscode.workspace.onDidDeleteFiles === 'function'
                ? [
                    vscode.workspace.onDidDeleteFiles(e => {
                        if (!lifecycle.isCancelledOrDisposed) {
                            void fileLifecycle.handleFilesDeleted(e.files);
                        }
                    })
                ]
                : []),
            ...(typeof vscode.workspace.onDidCreateFiles === 'function'
                ? [
                    vscode.workspace.onDidCreateFiles(e => {
                        if (!lifecycle.isCancelledOrDisposed) {
                            void fileLifecycle.handleFilesCreated(e.files);
                        }
                    })
                ]
                : []),
            vscode.workspace.onDidChangeWorkspaceFolders(e => {
                if (lifecycle.isCancelledOrDisposed) {
                    return;
                }
                discoveryService.invalidateScanCache();
                featureDiscoveryService.invalidateScanCache();
                if (e.removed.length > 0) {
                    clearBehaveProjectConfigCache();
                    const history = new MetricsHistory(context);
                    for (const removed of e.removed) {
                        configService.removeWorkspaceFolder(removed.uri);
                        history.removeWorkspaceFolder(removed.uri);
                    }
                    void fileLifecycle.handleWorkspaceFoldersRemoved(e.removed.map(r => r.uri));
                }
                if (e.added.length > 0) {
                    clearBehaveProjectConfigCache();
                    symbolCache.refreshWorkspaceScopes();
                    for (const added of e.added) {
                        void configService.loadConfiguration(added.uri).catch(err => {
                            logger.error(`Error loading configuration for added folder: ${err}`);
                        });
                    }
                    discoveryService.invalidateScanCache();
                    featureDiscoveryService.invalidateScanCache();
                    discoveryService.setupWatchers();
                    featureDiscoveryService.setupWatchers();
                    pytestBddDiscovery.setupWatchers();
                    for (const added of e.added) {
                        eventBus.publish({ type: 'stepDiscoveryConfigChanged', folder: added });
                        eventBus.publish({ type: 'featureDiscoveryConfigChanged', folder: added });
                    }
                }
            }),
            vscode.window.onDidChangeActiveTextEditor(editor => {
                if (!lifecycle.isCancelledOrDisposed) {
                    eventBus.publish({ type: 'activeEditorChanged', editor });
                }
            }),
            ...(typeof vscode.workspace.onDidGrantWorkspaceTrust === 'function'
                ? [
                    vscode.workspace.onDidGrantWorkspaceTrust(() => {
                        if (lifecycle.isCancelledOrDisposed) {
                            return;
                        }
                        logger.info('Workspace Trust granted; refreshing configuration, deferred migrations, and open documents.');
                        void migrateLegacyExecutionSettings().catch(err => {
                            logger.error(`Error during post-trust legacy migration: ${err}`);
                        });
                        configService.invalidateCache();
                        executionSidebar.refreshImmediate();
                        for (const doc of vscode.workspace.textDocuments) {
                            if (doc.languageId === 'feature' || doc.languageId === 'gherkin') {
                                linter.immediateLint(doc);
                            }
                        }
                        if (!options.skipOnboarding) {
                            void runDeferredOnboarding(context, configService, lifecycle.token).catch(err => {
                                if (!lifecycle.isCancelledOrDisposed) {
                                    lifecycle.recordDegraded('onboarding', 'optional', err);
                                }
                            });
                        }
                    })
                ]
                : [])
        )) {
            return;
        }

        if (abortIfCancelled()) {
            return;
        }

        // Initial state setup: only lint open Gherkin documents at activation
        for (const doc of vscode.workspace.textDocuments) {
            if (doc.languageId === 'feature' || doc.languageId === 'gherkin') {
                linter.immediateLint(doc);
            }
        }
        if (vscode.window.activeTextEditor) {
            highlighter.highlight(vscode.window.activeTextEditor);
            eventBus.publish({ type: 'activeEditorChanged', editor: vscode.window.activeTextEditor });
        }

        bootstrap.start();
        lifecycle.markActive();
        lastActivateMs = Date.now() - activateStart;

        if (!options.skipOnboarding && !lifecycle.isCancelledOrDisposed) {
            // Defer optional onboarding until after bootstrap settles so it reuses cached
            // workspace scans and never competes with cold activation I/O.
            void bootstrap.whenFinished().then(() => {
                if (lifecycle.isCancelledOrDisposed) {
                    return;
                }
                return runDeferredOnboarding(context, configService, lifecycle.token);
            }).catch(err => {
                if (!lifecycle.isCancelledOrDisposed) {
                    lifecycle.recordDegraded('onboarding', 'optional', err);
                }
            });
        }

        logger.info(`Activation finished successfully in ${lastActivateMs}ms.`);
    } catch (err) {
        if (lifecycle.isCancelledOrDisposed) {
            lifecycle.dispose();
            return;
        }
        lifecycle.reportEssentialFailure('activation', err, true);
        throw err;
    }
}

export function deactivate() {
    if (activeLifecycle) {
        activeLifecycle.dispose();
    }
    activeInspectorInstantiated = false;
    activeBootstrapRef = undefined;
    const teardownSteps: Array<[string, () => void]> = [
        ['disposeProjectHealthDashboard', () => disposeProjectHealthDashboard()],
        ['disposeDiagnosticsChannel', () => disposeDiagnosticsChannel()],
        ['disposeCompletionDiagnosticsChannel', () => disposeCompletionDiagnosticsChannel()],
        ['metricsLogger', () => metricsLogger.dispose()],
        ['disposeAllActiveExecutions', () => disposeAllActiveExecutions()],
        ['clearBehaveProjectConfigCache', () => clearBehaveProjectConfigCache()],
        ['clearCaseSensitivityCache', () => clearCaseSensitivityCache()],
        ['discoveryService', () => {
            discoveryService.configService = undefined;
            discoveryService.dispose();
        }],
        ['featureDiscoveryService', () => {
            featureDiscoveryService.configService = undefined;
            featureDiscoveryService.dispose();
        }]
    ];
    for (const [label, fn] of teardownSteps) {
        try {
            fn();
        } catch (err) {
            logger.debug(`Error disposing ${label} during deactivate: ${err}`);
        }
    }
}
