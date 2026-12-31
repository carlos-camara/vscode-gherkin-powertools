import * as fs from 'fs';
import * as vscode from 'vscode';
import { logger } from './logger';
import { WorkspaceGraph, FeatureNode, ScenarioNode, BackgroundNode, StepNode, StepDefNode, TagNode } from './graph';
import { SymbolCache } from './cache';
import {
    PytestBddAnalyzedFeatureInput,
    PytestBddRoutingProvider,
    PytestBddStaticSnapshotLike,
    analyzePytestBddProjectHealth,
    extractAnalyzedFeatureFromGherkinDocument
} from './frameworks/pytestBddWorkspaceAnalytics';
import { ProjectHealthMetrics, WorkspaceFrameworkHealthSummary, WorkspaceFrameworkUncertainty } from './healthMetricsTypes';
import { SourceLocationPresenter } from './utils/sourceLocationPresenter';
import { ResourceIdentity } from './utils/resourceIdentity';
import { resolveWorkspaceRootForUri } from './utils/workspaceScope';
import { getUriBaseName, NavigationProbeResult, probeNavigationTarget } from './utils/sourceNavigation';
import { getWorkspaceTrustMessage, isWorkspaceTrusted, promptWorkspaceTrustWarning } from './utils/workspaceTrust';
import { StepAnalyzer } from './stepAnalyzer';
import { AntiPattern, AntiPatternEngine } from './antiPatternEngine';
import { ConfigurationService } from './configuration';
import { RuleConfigValue, RULES_REGISTRY, validateRuleConfigValue } from './rules';
import { SuppressionEngine } from './suppressions';
import { MetricsHistory, VersionedSnapshot } from './history';
import { batchCreateStepDefinitions } from './codeAction';
import {
    assertValidWebviewNonce,
    buildWebviewCsp,
    escapeHtml,
    escapeHtmlAttribute,
    generateWebviewNonce,
    isAllowedLocalWebviewAssetUri,
    isAllowedOpenFileUri,
    safeJsonForInlineScript,
    sanitizeCssClassToken,
    sanitizeCssPercentage,
    sanitizeNonNegativeInt
} from './webview/security';
import { getSharedStatusStateStyles, getSharedWebviewThemeStyles } from './webview/themeTokens';
import {
    PersistedHealthDashboardViewState,
    buildPersistedHealthDashboardViewState,
    getCurrentWorkspaceStateSignature,
    loadPersistedHealthDashboardState,
    savePersistedHealthDashboardState
} from './webview/statePersistence';
import {
    HEALTH_DASHBOARD_PROTOCOL_VERSION,
    validateHealthDashboardMessage
} from './webview/healthDashboardMessaging';

export { ProjectHealthMetrics } from './healthMetricsTypes';
export { escapeHtml, isAllowedOpenFileUri, safeJsonForInlineScript } from './webview/security';

let currentPanel: vscode.WebviewPanel | undefined;
let currentPanelMessageDisposable: vscode.Disposable | undefined;
let currentPanelDisposed = true;
let currentDashboardRenderRequestId = 0;

/**
 * Returns whether the Project Health Dashboard panel is currently open and active.
 */
export function isProjectHealthDashboardOpen(): boolean {
    return Boolean(currentPanel && !currentPanelDisposed);
}

/**
 * Idempotently disposes the Project Health Dashboard panel and its message listener
 * during extension deactivation so no panel or closure is retained.
 */
export function disposeProjectHealthDashboard(): void {
    const panel = currentPanel;
    currentDashboardRenderRequestId++;
    currentPanelDisposed = true;
    currentPanel = undefined;
    currentPanelMessageDisposable?.dispose();
    currentPanelMessageDisposable = undefined;
    try {
        panel?.dispose();
    } catch {
        // Ignore already-disposed panel errors
    }
}

export interface HealthDashboardMessageHostDeps {
    metrics: ProjectHealthMetrics;
    symbolCache: SymbolCache;
    isPanelActive: () => boolean;
    openFile?: (uri: vscode.Uri, line?: number) => Promise<void>;
    probeTarget?: (uri: vscode.Uri) => Promise<NavigationProbeResult>;
    batchCreateSteps?: (steps: StepNode[], documentUri?: vscode.Uri) => Promise<vscode.Uri | undefined>;
    executeCommand?: (command: string) => Thenable<unknown>;
    isWorkspaceTrusted?: () => boolean;
    enforceSourceScope?: boolean;
    workspaceFolders?: readonly vscode.WorkspaceFolder[];
    saveViewState?: (expandedPanels: string[], activeFilterType: string) => Promise<void> | void;
}

/**
 * Verifies that a Project Health Dashboard `openFile` URI belongs either to an open
 * workspace folder, an open editor document, or a resource reported in the current
 * dashboard metrics snapshot so forged webview messages cannot open arbitrary host files.
 */
export function isAllowedDashboardSourceUri(
    uri: vscode.Uri,
    metrics?: ProjectHealthMetrics,
    workspaceFolders: readonly vscode.WorkspaceFolder[] | undefined = vscode.workspace.workspaceFolders
): boolean {
    if (workspaceFolders && workspaceFolders.some(folder => ResourceIdentity.isUriUnderRoot(uri, folder.uri))) {
        return true;
    }
    if (vscode.workspace.textDocuments.some(d => !d.isClosed && ResourceIdentity.areEqual(d.uri, uri))) {
        return true;
    }
    if (!metrics) {
        return false;
    }
    const matchesAny = (candidates?: readonly (string | vscode.Uri)[]): boolean =>
        Boolean(candidates?.some(c => ResourceIdentity.areEqual(c, uri)));

    if (matchesAny(metrics.largestFeatures?.map(f => f.uri))) return true;
    if (matchesAny(metrics.largestScenarios?.map(s => s.uri))) return true;
    if (matchesAny(metrics.undefinedSteps?.map(s => s.uri))) return true;
    if (matchesAny(metrics.parseErrors?.map(p => p.uri))) return true;
    if (metrics.tagFrequencies?.some(t => matchesAny(t.files))) return true;
    if (metrics.stepAnalysis) {
        if (matchesAny(metrics.stepAnalysis.unusedSteps?.map(s => s.stepDef.uri))) return true;
        if (metrics.stepAnalysis.duplicatedSteps?.some(g => matchesAny(g.stepDefs?.map(d => d.uri)))) return true;
        if (metrics.stepAnalysis.ambiguousSteps?.some(a =>
            ResourceIdentity.areEqual(a.step.uri, uri) || matchesAny(a.matchingDefs?.map(d => d.uri))
        )) {
            return true;
        }
    }
    if (matchesAny(metrics.frameworkSummary?.uncertainties?.map(u => u.uri))) return true;
    return false;
}

/**
 * Strictly validates and dispatches messages from the Project Health Dashboard
 * webview. Rejects malformed payloads, unknown commands/rules, invalid URI schemes,
 * and late messages targeting a disposed panel without side effects.
 */
export async function handleHealthDashboardMessage(
    raw: unknown,
    deps: HealthDashboardMessageHostDeps
): Promise<boolean> {
    if (!deps.isPanelActive()) {
        return false;
    }
    const msg = validateHealthDashboardMessage(raw, {
        validateUri: (rawUri) => isAllowedOpenFileUri(rawUri)?.toString()
    });
    if (!msg) {
        return false;
    }

    switch (msg.command) {
        case 'openFile': {
            try {
                const uri = isAllowedOpenFileUri(msg.uri);
                if (!uri || !deps.isPanelActive()) {
                    return false;
                }
                const shouldEnforceScope = deps.enforceSourceScope === true || !deps.openFile;
                if (shouldEnforceScope && !isAllowedDashboardSourceUri(uri, deps.metrics, deps.workspaceFolders)) {
                    vscode.window.showWarningMessage(
                        `Cannot open source outside the current workspace or health report (${getUriBaseName(uri)}).`
                    );
                    return false;
                }
                if (deps.probeTarget) {
                    const probe = await deps.probeTarget(uri);
                    if (!probe.exists) {
                        vscode.window.showWarningMessage(
                            `Source file no longer exists or cannot be read (${getUriBaseName(uri)}).`
                        );
                        return false;
                    }
                }
                if (deps.openFile) {
                    await deps.openFile(uri, msg.line);
                    return true;
                }
                if (!deps.probeTarget) {
                    const probe = await probeNavigationTarget(uri);
                    if (!probe.exists) {
                        vscode.window.showWarningMessage(
                            `Source file no longer exists or cannot be read (${getUriBaseName(uri)}).`
                        );
                        return false;
                    }
                }
                const doc = await vscode.workspace.openTextDocument(uri);
                if (!deps.isPanelActive()) {
                    return false;
                }
                const editor = await vscode.window.showTextDocument(doc, { preview: false });
                const maxLine = Math.max(0, doc.lineCount - 1);
                const zeroBasedLine = typeof msg.line === 'number' && msg.line > 0
                    ? Math.min(maxLine, msg.line - 1)
                    : 0;
                const range = new vscode.Range(zeroBasedLine, 0, zeroBasedLine, 0);
                editor.selection = new vscode.Selection(range.start, range.end);
                editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
                return true;
            } catch (e) {
                vscode.window.showErrorMessage(`Could not open file: ${e}`);
                return false;
            }
        }

        case 'autoFix': {
            const trusted = deps.isWorkspaceTrusted ? deps.isWorkspaceTrusted() : isWorkspaceTrusted();
            if (!trusted) {
                promptWorkspaceTrustWarning(getWorkspaceTrustMessage('step_generation'));
                return false;
            }
            if (msg.ruleId === 'undefined-steps') {
                if (deps.metrics.undefinedSteps && deps.metrics.undefinedSteps.length > 0) {
                    let stepsToFix = deps.metrics.undefinedSteps;
                    if (msg.uri) {
                        const targetUri = isAllowedOpenFileUri(msg.uri);
                        if (!targetUri) {
                            return false;
                        }
                        stepsToFix = deps.metrics.undefinedSteps.filter(s =>
                            ResourceIdentity.areEqual(s.uri, targetUri) &&
                            (typeof msg.line !== 'number' || s.line === msg.line)
                        );
                        if (stepsToFix.length === 0) {
                            vscode.window.showErrorMessage(`Could not find step to fix at ${msg.uri}${typeof msg.line === 'number' ? `:${msg.line}` : ''}`);
                            return false;
                        }
                    } else if (typeof msg.line === 'number') {
                        return false;
                    }
                    const createSteps = deps.batchCreateSteps ?? batchCreateStepDefinitions;
                    const scopeDocUri = msg.uri ? isAllowedOpenFileUri(msg.uri) : undefined;
                    const targetUri = await createSteps(stepsToFix, scopeDocUri);
                    if (targetUri && deps.isPanelActive()) {
                        await deps.symbolCache.updateFile(targetUri);
                        const exec = deps.executeCommand ?? ((cmd: string) => vscode.commands.executeCommand(cmd));
                        await exec('gherkinPowerTools.showGherkinHealth');
                    }
                    return true;
                }
                vscode.window.showInformationMessage('No undefined steps to fix.');
                return false;
            }
            return false;
        }

        case 'refresh': {
            const exec = deps.executeCommand ?? ((cmd: string) => vscode.commands.executeCommand(cmd));
            await exec('gherkinPowerTools.showGherkinHealth');
            return true;
        }

        case 'saveViewState': {
            if (deps.saveViewState) {
                await deps.saveViewState(msg.expandedPanels, msg.activeFilterType);
            }
            return true;
        }
    }
}

export function formatRelativeTime(dateStr: string, now: number = Date.now()): string {
    const parsed = new Date(dateStr).getTime();
    if (Number.isNaN(parsed)) {
        return 'last analysis';
    }
    const diff = Math.max(0, now - parsed);
    const days = Math.floor(diff / (1000 * 60 * 60 * 24));
    if (days === 0) {
        const hours = Math.floor(diff / (1000 * 60 * 60));
        if (hours === 0) {
            const mins = Math.floor(diff / (1000 * 60));
            return mins <= 1 ? 'a moment ago' : `${mins} min ago`;
        }
        return `${hours}h ago`;
    }
    if (days === 1) return 'yesterday';
    if (days < 7) return `${days} days ago`;
    if (days < 14) return 'last week';
    const weeks = Math.floor(days / 7);
    if (weeks < 4) return `${weeks} weeks ago`;
    const months = Math.floor(days / 30);
    return months <= 1 ? 'last month' : `${months} months ago`;
}

export function resolveDashboardRules(
    configService?: ConfigurationService,
    uri?: vscode.Uri
): Record<string, RuleConfigValue> {
    if (configService) {
        return configService.getConfiguration(uri).rules;
    }

    const merged: Record<string, RuleConfigValue> = {};
    const applyRules = (raw: Record<string, unknown> | undefined) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
            return;
        }
        for (const [key, value] of Object.entries(raw)) {
            if (RULES_REGISTRY[key]) {
                const validation = validateRuleConfigValue(key, value);
                if (validation.valid && validation.normalized !== undefined) {
                    merged[key] = validation.normalized;
                }
            }
        }
    };

    const legacyConfig = vscode.workspace.getConfiguration('gherkinPowerTools.antiPatterns', uri);
    const legacyInspect = typeof legacyConfig.inspect === 'function'
        ? legacyConfig.inspect<Record<string, unknown>>('rules')
        : undefined;
    const legacyRaw = legacyInspect
        ? (legacyInspect.workspaceFolderValue ?? legacyInspect.workspaceValue ?? legacyInspect.globalValue)
        : legacyConfig.get<Record<string, unknown>>('rules');
    applyRules(legacyRaw);

    const unifiedConfig = vscode.workspace.getConfiguration('gherkinPowerTools', uri);
    const unifiedInspect = typeof unifiedConfig.inspect === 'function'
        ? unifiedConfig.inspect<Record<string, unknown>>('rules')
        : undefined;
    const unifiedRaw = unifiedInspect
        ? (unifiedInspect.workspaceFolderValue ?? unifiedInspect.workspaceValue ?? unifiedInspect.globalValue)
        : unifiedConfig.get<Record<string, unknown>>('rules');
    applyRules(unifiedRaw);

    return merged;
}

/**
 * Resolves the webview URI for the bundled `assets/vendor/chart.umd.min.js` script,
 * verifying readability on local `file:` installs so a missing asset degrades cleanly
 * instead of rendering a broken `<script src>` tag.
 */
export async function resolveBundledChartJsUri(
    extensionUri: vscode.Uri | undefined,
    webview: Pick<vscode.Webview, 'asWebviewUri'> | undefined
): Promise<string | undefined> {
    if (!extensionUri || !webview || typeof webview.asWebviewUri !== 'function') {
        return undefined;
    }
    const chartUri = vscode.Uri.joinPath(extensionUri, 'assets', 'vendor', 'chart.umd.min.js');
    if (chartUri.scheme === 'file') {
        let extensionRootExists = false;
        try {
            await fs.promises.access(extensionUri.fsPath, fs.constants.R_OK);
            extensionRootExists = true;
        } catch {
            extensionRootExists = false;
        }
        if (extensionRootExists) {
            try {
                await fs.promises.access(chartUri.fsPath, fs.constants.R_OK);
            } catch {
                logger.warn(
                    `Bundled Chart.js asset is missing or unreadable at "${chartUri.fsPath}". Rendering Health Dashboard without chart script.`
                );
                return undefined;
            }
        }
    }
    return webview.asWebviewUri(chartUri).toString();
}

function filterDashboardAntiPatternsByOwner(
    antiPatterns: AntiPattern[],
    matchesOwner: (uriString: string) => boolean,
    includeProjectWide: boolean
): AntiPattern[] {
    const filtered: AntiPattern[] = [];
    for (const pattern of antiPatterns) {
        if (pattern.affectedItems && pattern.affectedItems.length > 0) {
            const ownedItems = pattern.affectedItems.filter(item => item.uri && matchesOwner(item.uri));
            if (ownedItems.length > 0) {
                filtered.push({
                    ...pattern,
                    affectedItems: ownedItems,
                    affectedFiles: Array.from(new Set(ownedItems.map(i => i.uri)))
                });
            }
        } else if (pattern.affectedFiles && pattern.affectedFiles.length > 0) {
            const ownedFiles = pattern.affectedFiles.filter(uri => matchesOwner(uri));
            if (ownedFiles.length > 0) {
                filtered.push({
                    ...pattern,
                    affectedFiles: ownedFiles
                });
            }
        } else if (includeProjectWide) {
            filtered.push({ ...pattern });
        }
    }
    return filtered;
}

function applySuppressionEngineToRecommendations(
    recommendations: AntiPattern[],
    suppressionEngine: SuppressionEngine
): AntiPattern[] {
    const active: AntiPattern[] = [];
    for (const rec of recommendations) {
        if (rec.affectedItems && rec.affectedItems.length > 0) {
            const remainingItems = rec.affectedItems.filter(item =>
                !suppressionEngine.isSuppressed(rec.id, item.uri, item.scopeType, item.scopeValue)
            );
            if (remainingItems.length > 0) {
                active.push({
                    ...rec,
                    affectedItems: remainingItems,
                    affectedFiles: Array.from(new Set(remainingItems.map(i => i.uri)))
                });
            }
        } else if (rec.affectedFiles && rec.affectedFiles.length > 0) {
            const remainingFiles = rec.affectedFiles.filter(uri =>
                !suppressionEngine.isSuppressed(rec.id, uri)
            );
            if (remainingFiles.length > 0) {
                active.push({
                    ...rec,
                    affectedFiles: remainingFiles
                });
            }
        } else {
            active.push({ ...rec });
        }
    }
    return active;
}

function mergeCanonicalScopedRecommendations(scoped: AntiPattern[]): AntiPattern[] {
    const mergedByKey = new Map<string, AntiPattern>();
    for (const rec of scoped) {
        const key = `${rec.id}::${rec.severity}`;
        const existing = mergedByKey.get(key);
        if (!existing) {
            mergedByKey.set(key, {
                ...rec,
                affectedItems: rec.affectedItems ? [...rec.affectedItems] : undefined,
                affectedFiles: rec.affectedFiles ? [...rec.affectedFiles] : []
            });
            continue;
        }
        if (rec.affectedItems && rec.affectedItems.length > 0) {
            const combined = [...(existing.affectedItems ?? []), ...rec.affectedItems];
            const seen = new Set<string>();
            const deduped: NonNullable<AntiPattern['affectedItems']> = [];
            for (const item of combined) {
                const itemKey = `${ResourceIdentity.getCanonicalUriString(item.uri)}::${item.line ?? 0}::${item.label}`;
                if (!seen.has(itemKey)) {
                    seen.add(itemKey);
                    deduped.push(item);
                }
            }
            existing.affectedItems = deduped;
            existing.affectedFiles = Array.from(new Set(deduped.map(i => i.uri)));
        } else if (rec.affectedFiles && rec.affectedFiles.length > 0) {
            const seen = new Set<string>();
            const dedupedFiles: string[] = [];
            for (const fileUri of [...existing.affectedFiles, ...rec.affectedFiles]) {
                const canon = ResourceIdentity.getCanonicalUriString(fileUri);
                if (!seen.has(canon)) {
                    seen.add(canon);
                    dedupedFiles.push(fileUri);
                }
            }
            existing.affectedFiles = dedupedFiles;
        }
    }

    const result = Array.from(mergedByKey.values());
    for (const rec of result) {
        if (rec.affectedItems && rec.affectedItems.length > 0) {
            rec.affectedItems.sort((a, b) => {
                const ua = ResourceIdentity.getCanonicalUriString(a.uri);
                const ub = ResourceIdentity.getCanonicalUriString(b.uri);
                if (ua !== ub) return ua.localeCompare(ub);
                const la = a.line ?? 0;
                const lb = b.line ?? 0;
                if (la !== lb) return la - lb;
                return a.label.localeCompare(b.label);
            });
        }
        if (rec.affectedFiles && rec.affectedFiles.length > 0) {
            rec.affectedFiles.sort((a, b) =>
                ResourceIdentity.getCanonicalUriString(a).localeCompare(ResourceIdentity.getCanonicalUriString(b))
            );
        }
    }
    return result;
}

export interface DashboardSuppressionLink {
    readonly folderName: string;
    readonly uri: string;
    readonly count: number;
}

export async function showProjectHealthDashboard(
    context: vscode.ExtensionContext,
    graph: WorkspaceGraph,
    symbolCache: SymbolCache,
    configService?: ConfigurationService,
    pytestBddEditor?: PytestBddRoutingProvider
) {
    const vendorDir = context.extensionUri ? vscode.Uri.joinPath(context.extensionUri, 'assets', 'vendor') : undefined;
    if (currentPanel && !currentPanelDisposed) {
        currentPanel.reveal(vscode.ViewColumn.One);
    } else {
        currentPanelDisposed = false;
        const createdPanel = vscode.window.createWebviewPanel(
            'gherkinHealthDashboard',
            'Gherkin Health',
            vscode.ViewColumn.One,
            {
                enableScripts: true,
                retainContextWhenHidden: true,
                localResourceRoots: vendorDir ? [vendorDir] : []
            }
        );
        currentPanel = createdPanel;
        createdPanel.onDidDispose(() => {
            if (currentPanel === createdPanel) {
                currentDashboardRenderRequestId++;
                currentPanelDisposed = true;
                currentPanel = undefined;
            }
            currentPanelMessageDisposable?.dispose();
            currentPanelMessageDisposable = undefined;
        });
    }

    const panel = currentPanel;
    const requestId = ++currentDashboardRenderRequestId;
    const isPanelActive = () => !currentPanelDisposed && currentPanel === panel;
    const isCurrentRequest = () => isPanelActive() && requestId === currentDashboardRenderRequestId;
    const initialFolders = [...(vscode.workspace.workspaceFolders ?? [])];

    panel.webview.html = getLoadingHtml();

    try {
        const { metrics, recommendations, snapshots, suppressedCount, suppressionsUri, suppressionsLinks } = await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: "Calculating Gherkin Health & Anti-patterns",
            cancellable: false
        }, async () => {
            await graph.initialize();
            const metrics = await calculateHealthMetrics(graph, symbolCache, { pytestBddEditor });
            const liveFolders = [...(vscode.workspace.workspaceFolders ?? [])];
            const removedRoots = initialFolders.filter(
                initial => !liveFolders.some(live => ResourceIdentity.areEqual(live.uri, initial.uri))
            );
            const isUnderRemovedRoot = (uriStr: string): boolean => {
                if (removedRoots.length === 0) return false;
                try {
                    const parsed = vscode.Uri.parse(uriStr);
                    return removedRoots.some(r => ResourceIdentity.isUriUnderRoot(parsed, r.uri));
                } catch {
                    return false;
                }
            };

            const sortedFolders = [...liveFolders].sort((a, b) =>
                ResourceIdentity.getCanonicalUriString(a.uri).localeCompare(ResourceIdentity.getCanonicalUriString(b.uri))
            );

            const engine = new AntiPatternEngine();
            let activeRecommendations: AntiPattern[] = [];
            let suppressedCount = 0;
            const suppressionsLinks: DashboardSuppressionLink[] = [];

            if (sortedFolders.length <= 1) {
                const scopeFolder = sortedFolders[0];
                const scopeUri = scopeFolder?.uri;
                const ruleConfig = resolveDashboardRules(configService, scopeUri);
                const profile = vscode.workspace.getConfiguration('gherkinPowerTools', scopeUri).get<string>('profile', 'default');
                let generated = engine.generateAntiPatterns(graph, metrics, { profile: profile as any, rules: ruleConfig });
                if (removedRoots.length > 0) {
                    generated = filterDashboardAntiPatternsByOwner(generated, uriStr => !isUnderRemovedRoot(uriStr), true);
                }

                const suppressionEngine = new SuppressionEngine(scopeUri, { deferLoad: true });
                await suppressionEngine.loadAsync();
                suppressedCount = suppressionEngine.getSuppressedCount();
                if (scopeFolder && suppressedCount > 0) {
                    suppressionsLinks.push({
                        folderName: scopeFolder.name,
                        uri: vscode.Uri.joinPath(scopeFolder.uri, '.gherkin-pt-suppressions.json').toString(),
                        count: suppressedCount
                    });
                }

                activeRecommendations = applySuppressionEngineToRecommendations(generated, suppressionEngine);
            } else {
                // Multi-root workspace: evaluate each folder with its own effective rules, profile,
                // and suppression store (supporting both local and remote URIs), then merge canonically
                // so folder ordering [A, B] vs [B, A] never changes findings, suppressions, or counts.
                const scopedPatterns: AntiPattern[] = [];
                let includedProjectWide = false;

                const preloadedEngines = new Map<string, SuppressionEngine>();
                await Promise.all(
                    sortedFolders.map(async folder => {
                        const key = ResourceIdentity.getCanonicalUriString(folder.uri);
                        const suppEngine = new SuppressionEngine(folder.uri, { deferLoad: true });
                        await suppEngine.loadAsync();
                        preloadedEngines.set(key, suppEngine);
                    })
                );

                for (const folder of sortedFolders) {
                    const folderKey = ResourceIdentity.getCanonicalUriString(folder.uri);
                    const folderSuppEngine = preloadedEngines.get(folderKey) ?? new SuppressionEngine(folder.uri, { deferLoad: true });
                    const folderSuppressed = folderSuppEngine.getSuppressedCount();
                    suppressedCount += folderSuppressed;
                    if (folderSuppressed > 0) {
                        suppressionsLinks.push({
                            folderName: folder.name,
                            uri: vscode.Uri.joinPath(folder.uri, '.gherkin-pt-suppressions.json').toString(),
                            count: folderSuppressed
                        });
                    }

                    const folderAntiPatternsCfg = vscode.workspace.getConfiguration('gherkinPowerTools.antiPatterns', folder.uri);
                    if (!folderAntiPatternsCfg.get<boolean>('enabled', true)) {
                        continue;
                    }
                    const folderRules = resolveDashboardRules(configService, folder.uri);
                    const folderProfile = vscode.workspace.getConfiguration('gherkinPowerTools', folder.uri).get<string>('profile', 'default');
                    const generated = engine.generateAntiPatterns(graph, metrics, {
                        profile: folderProfile as any,
                        rules: folderRules
                    });
                    const owned = filterDashboardAntiPatternsByOwner(
                        generated,
                        uriStr => {
                            if (isUnderRemovedRoot(uriStr)) return false;
                            try {
                                const owner = resolveWorkspaceRootForUri(vscode.Uri.parse(uriStr), liveFolders);
                                return owner !== undefined && ResourceIdentity.areEqual(owner, folder.uri);
                            } catch {
                                return false;
                            }
                        },
                        !includedProjectWide
                    );
                    if (!includedProjectWide && owned.some(p => (!p.affectedItems || p.affectedItems.length === 0) && (!p.affectedFiles || p.affectedFiles.length === 0))) {
                        includedProjectWide = true;
                    }
                    scopedPatterns.push(...applySuppressionEngineToRecommendations(owned, folderSuppEngine));
                }

                // Preserve standalone/unowned documents outside any workspace folder (excluding removed roots)
                const globalAntiPatternsCfg = vscode.workspace.getConfiguration('gherkinPowerTools.antiPatterns');
                if (globalAntiPatternsCfg.get<boolean>('enabled', true)) {
                    const globalRules = resolveDashboardRules(configService, undefined);
                    const globalProfile = vscode.workspace.getConfiguration('gherkinPowerTools').get<string>('profile', 'default');
                    const generated = engine.generateAntiPatterns(graph, metrics, {
                        profile: globalProfile as any,
                        rules: globalRules
                    });
                    const unowned = filterDashboardAntiPatternsByOwner(
                        generated,
                        uriStr => {
                            if (isUnderRemovedRoot(uriStr)) return false;
                            try {
                                return resolveWorkspaceRootForUri(vscode.Uri.parse(uriStr), liveFolders) === undefined;
                            } catch {
                                return false;
                            }
                        },
                        !includedProjectWide
                    );
                    scopedPatterns.push(...unowned);
                }

                activeRecommendations = mergeCanonicalScopedRecommendations(scopedPatterns);
            }

            const finalLiveFolders = [...(vscode.workspace.workspaceFolders ?? [])];
            const history = new MetricsHistory(context);
            const snapshots = await history.addAggregateSnapshotAsync(
                metrics,
                finalLiveFolders.map(f => f.uri)
            );
            const suppressionsUri = suppressionsLinks.length === 1
                ? suppressionsLinks[0].uri
                : (finalLiveFolders.length === 1
                    ? vscode.Uri.joinPath(finalLiveFolders[0].uri, '.gherkin-pt-suppressions.json').toString()
                    : undefined);

            return { metrics, recommendations: activeRecommendations, snapshots, suppressedCount, suppressionsUri, suppressionsLinks };
        });

        if (!isCurrentRequest()) {
            return;
        }

        const version = context.extension?.packageJSON?.version || '1.9.0';
        const chartJsSrc = await resolveBundledChartJsUri(context.extensionUri, panel.webview);
        const cspSource = panel.webview.cspSource || '';
        const workspaceSignature = getCurrentWorkspaceStateSignature();
        const initialViewState = loadPersistedHealthDashboardState(context.workspaceState, workspaceSignature);
        panel.webview.html = getDashboardHtml(metrics, recommendations, version, snapshots, suppressedCount, {
            chartJsSrc,
            cspSource,
            suppressionsUri,
            suppressionsLinks,
            workspaceSignature,
            initialViewState
        });

        currentPanelMessageDisposable?.dispose();
        currentPanelMessageDisposable = panel.webview.onDidReceiveMessage(async message => {
            await handleHealthDashboardMessage(message, {
                metrics,
                symbolCache,
                isPanelActive: isCurrentRequest,
                saveViewState: async (expandedPanels, activeFilterType) => {
                    const payload = buildPersistedHealthDashboardViewState(
                        workspaceSignature,
                        expandedPanels,
                        activeFilterType
                    );
                    await savePersistedHealthDashboardState(context.workspaceState, payload);
                }
            });
        });
    } catch (error) {
        if (!isCurrentRequest()) {
            return;
        }
        panel.webview.html = getDashboardErrorHtml(error);
    }
}

export interface CalculateHealthMetricsOptions {
    readonly pytestBddEditor?: PytestBddRoutingProvider;
}

export async function calculateHealthMetrics(
    graph: WorkspaceGraph,
    symbolCache: SymbolCache,
    options?: CalculateHealthMetricsOptions
): Promise<ProjectHealthMetrics> {
    const allNodes = graph.currentGeneration.getAllNodes();
    const features = allNodes.filter(n => n.type === 'Feature') as FeatureNode[];
    const scenarios = allNodes.filter(n => n.type === 'Scenario') as ScenarioNode[];
    const backgrounds = allNodes.filter(n => n.type === 'Background') as BackgroundNode[];
    const steps = allNodes.filter(n => n.type === 'Step') as StepNode[];
    const tags = allNodes.filter(n => n.type === 'Tag') as TagNode[];

    const parseErrors: { uri: string; errors: any[] }[] = [];
    for (const [uri, errors] of graph.currentGeneration.parseErrors.entries()) {
        parseErrors.push({ uri, errors: Array.from(errors) });
    }

    const totalSteps = steps.length;
    const averageScenarioLength = scenarios.length > 0 ? scenarios.reduce((acc, s) => acc + s.steps.length, 0) / scenarios.length : 0;
    const averageBackgroundLength = backgrounds.length > 0 ? backgrounds.reduce((acc, b) => acc + b.steps.length, 0) / backgrounds.length : 0;

    const largestScenarios = [...scenarios]
        .sort((a, b) => b.steps.length - a.steps.length)
        .slice(0, 10)
        .map(s => ({ uri: s.uri, line: s.line, name: s.name, size: s.steps.length }));

    const stepCountByUri = new Map<string, number>();
    for (const step of steps) {
        stepCountByUri.set(step.uri, (stepCountByUri.get(step.uri) ?? 0) + 1);
    }
    const featureSizes = features.map(f => ({
        uri: f.uri,
        name: f.name,
        size: stepCountByUri.get(f.uri) ?? 0,
        line: f.line
    }));
    const largestFeatures = [...featureSizes].sort((a, b) => b.size - a.size).slice(0, 10);

    // Optional framework-aware routing so pytest-bdd and ambiguous features are evaluated
    // with their own scoped bindings/visibility/confidence rather than Behave's step index.
    const pytestFeatureCanonUris = new Set<string>();
    const ambiguousFeatureCanonUris = new Set<string>();
    const pytestSnapshotsByRoot = new Map<string, PytestBddStaticSnapshotLike>();
    const frameworkUncertainties: WorkspaceFrameworkUncertainty[] = [];
    let behaveFeatureCount = 0;
    let pytestBddFeatureCount = 0;
    let ambiguousFeatureCount = 0;
    let uncertainStepCount = 0;
    let unboundFeatureCount = 0;
    let dynamicBindingCount = 0;

    const uniqueFeatureUris = Array.from(new Set(features.map(f => f.uri)));
    if (options?.pytestBddEditor) {
        for (const featUriStr of uniqueFeatureUris) {
            const parsedUri = vscode.Uri.parse(featUriStr);
            const canonUri = ResourceIdentity.getCanonicalUriString(parsedUri);
            const routing = await options.pytestBddEditor.resolveRoutingForUri(parsedUri);
            if (routing.decision === 'pytest-bdd') {
                pytestBddFeatureCount++;
                pytestFeatureCanonUris.add(canonUri);
                pytestSnapshotsByRoot.set(routing.snapshot.projectRootCanonicalUri, routing.snapshot);
            } else if (routing.decision === 'ambiguous') {
                ambiguousFeatureCount++;
                ambiguousFeatureCanonUris.add(canonUri);
                frameworkUncertainties.push({
                    kind: 'ambiguous_framework_ownership',
                    uri: featUriStr,
                    message:
                        routing.remediation ||
                        'Framework ownership is ambiguous between Behave and pytest-bdd.'
                });
            } else {
                behaveFeatureCount++;
            }
        }
    } else {
        behaveFeatureCount = uniqueFeatureUris.length;
    }

    const isNonBehaveStepUri = (rawUri: string): boolean => {
        if (pytestFeatureCanonUris.size === 0 && ambiguousFeatureCanonUris.size === 0) {
            return false;
        }
        const canon = ResourceIdentity.getCanonicalUriString(rawUri);
        return pytestFeatureCanonUris.has(canon) || ambiguousFeatureCanonUris.has(canon);
    };

    const undefinedSteps: StepNode[] = steps.filter(
        s =>
            !isNonBehaveStepUri(s.uri) &&
            !s.definitionId &&
            !(s.ambiguousCandidates && s.ambiguousCandidates.length > 1) &&
            s.resolutionStatus !== 'ambiguous' &&
            s.resolutionStatus !== 'unsupported'
    );

    const scenarioUriById = new Map<string, string>();
    for (const sc of scenarios) {
        if (sc.id && sc.uri) {
            scenarioUriById.set(sc.id, sc.uri);
        }
    }
    const tagFrequencies = tags.map(t => ({
        name: t.name,
        count: t.targets.length,
        files: Array.from(new Set(t.targets.map(id => {
            const directUri = scenarioUriById.get(id);
            if (directUri) {
                return directUri;
            }
            if (id.includes('://')) {
                const lastColon = id.lastIndexOf(':');
                return lastColon > id.indexOf('://') + 2 ? id.slice(0, lastColon) : id;
            }
            const parts = id.split(':');
            return parts.length >= 2 ? parts[1] : '';
        }).filter(p => p !== '')))
    })).sort((a, b) => b.count - a.count);

    const analyzer = new StepAnalyzer(graph, symbolCache);
    const stepAnalysis = await analyzer.analyze();

    // Filter out non-Behave features from Behave's ambiguous list before merging pytest-bdd analytics
    if (pytestFeatureCanonUris.size > 0 || ambiguousFeatureCanonUris.size > 0) {
        stepAnalysis.ambiguousSteps = stepAnalysis.ambiguousSteps.filter(a => !isNonBehaveStepUri(a.step.uri));
    }

    let frameworkSummary: WorkspaceFrameworkHealthSummary | undefined;
    if (options?.pytestBddEditor && (pytestBddFeatureCount > 0 || ambiguousFeatureCount > 0)) {
        const toSyntheticStepDefNode = (
            uri: string,
            line: number,
            pattern: string,
            parserKind: string
        ): StepDefNode => ({
            id: `pytest-stepdef:${uri}:${line}:${pattern}`,
            type: 'StepDefinition',
            uri,
            line,
            pattern,
            pythonFile: uri,
            usages: [],
            matcherType: parserKind === 're' ? 're' : parserKind === 'cfparse' ? 'cfparse' : 'parse',
            evaluable: true
        });

        for (const snapshot of pytestSnapshotsByRoot.values()) {
            const analyzedFeatures: PytestBddAnalyzedFeatureInput[] = [];
            for (const [featCanon, doc] of snapshot.featureAstByCanonicalUri.entries()) {
                if (!pytestFeatureCanonUris.has(featCanon)) {
                    continue;
                }
                const extracted = extractAnalyzedFeatureFromGherkinDocument(featCanon, doc);
                if (extracted) {
                    analyzedFeatures.push(extracted);
                }
            }
            const ptHealth = analyzePytestBddProjectHealth({
                projectRootCanonicalUri: snapshot.projectRootCanonicalUri,
                bindingGraph: snapshot.bindingGraph,
                visibilityIndex: snapshot.visibilityIndex,
                fixtureIndex: snapshot.fixtureIndex,
                features: analyzedFeatures
            });

            stepAnalysis.totalStepDefs += ptHealth.totalStepDefs;
            uncertainStepCount += ptHealth.uncertainSteps.length;
            unboundFeatureCount += ptHealth.unboundFeatureUris.length;
            dynamicBindingCount += ptHealth.dynamicBindingCount;

            for (const u of ptHealth.uncertainties) {
                frameworkUncertainties.push(u);
            }

            for (const uStep of ptHealth.undefinedSteps) {
                undefinedSteps.push({
                    id: uStep.id,
                    type: 'Step',
                    uri: uStep.uri,
                    line: uStep.line,
                    keyword: uStep.keyword,
                    text: uStep.text,
                    parent: uStep.uri,
                    resolutionStatus: 'undefined'
                });
            }

            for (const amb of ptHealth.ambiguousSteps) {
                const matchingDefs = amb.matchingDefs.map(d =>
                    toSyntheticStepDefNode(
                        d.sourceModuleCanonicalUri,
                        d.compiled.decorator.decoratorRange.startLine,
                        d.compiled.decorator.pattern,
                        d.compiled.decorator.parserKind
                    )
                );
                stepAnalysis.ambiguousSteps.push({
                    step: {
                        id: amb.step.id,
                        type: 'Step',
                        uri: amb.step.uri,
                        line: amb.step.line,
                        keyword: amb.step.keyword,
                        text: amb.step.text,
                        parent: amb.step.uri,
                        resolutionStatus: 'ambiguous'
                    },
                    matchingDefs
                });
            }

            for (const dup of ptHealth.duplicatedStepDefs) {
                const firstKind = dup.stepDefs[0]?.compiled.decorator.parserKind ?? 'parse';
                stepAnalysis.duplicatedSteps.push({
                    pattern: dup.pattern,
                    matcherType: firstKind === 're' ? 're' : firstKind === 'cfparse' ? 'cfparse' : 'parse',
                    stepDefs: dup.stepDefs.map(d =>
                        toSyntheticStepDefNode(
                            d.sourceModuleCanonicalUri,
                            d.compiled.decorator.decoratorRange.startLine,
                            d.compiled.decorator.pattern,
                            d.compiled.decorator.parserKind
                        )
                    )
                });
            }

            for (const unused of ptHealth.unusedStepDefs) {
                stepAnalysis.unusedSteps.push({
                    stepDef: toSyntheticStepDefNode(
                        unused.sourceModuleCanonicalUri,
                        unused.compiled.decorator.decoratorRange.startLine,
                        unused.compiled.decorator.pattern,
                        unused.compiled.decorator.parserKind
                    )
                });
            }
        }

        const frameworksDetected: ('behave' | 'pytest-bdd')[] = [];
        if (behaveFeatureCount > 0) {
            frameworksDetected.push('behave');
        }
        if (pytestBddFeatureCount > 0) {
            frameworksDetected.push('pytest-bdd');
        }
        frameworkSummary = Object.freeze({
            frameworksDetected: Object.freeze(frameworksDetected),
            featureCountsByFramework: Object.freeze({
                behave: behaveFeatureCount,
                pytestBdd: pytestBddFeatureCount,
                ambiguous: ambiguousFeatureCount
            }),
            staticCompleteness: frameworkUncertainties.length > 0 ? 'partial' : 'complete',
            uncertainStepCount,
            unboundFeatureCount,
            dynamicBindingCount,
            uncertainties: Object.freeze(frameworkUncertainties)
        });
    }

    // Scoring Algorithms
    // 1. Complexity (0 to 100, where 0 is perfect simple code, 100 is extreme spaghetti)
    let complexity = 0;
    complexity += Math.min((averageScenarioLength / 20) * 40, 40);
    complexity += Math.min(((largestScenarios[0]?.size || 0) / 30) * 30, 30);
    complexity += Math.min((averageBackgroundLength / 5) * 10, 10);
    complexity += Math.min(((largestFeatures[0]?.size || 0) / 100) * 20, 20);
    const finalComplexity = Math.round(Math.min(100, Math.max(0, complexity)));

    // 2. Maintainability (0 to 100, where 100 is perfect)
    let maintainability = 100;
    const totalDefs = Math.max(stepAnalysis.totalStepDefs, 1);
    const unusedPenalty = Math.min((stepAnalysis.unusedSteps.length / totalDefs) * 100, 30);
    const duplicatePenalty = Math.min((stepAnalysis.duplicatedSteps.length / totalDefs) * 100, 40);
    const undefinedPenalty = Math.min((undefinedSteps.length / Math.max(totalSteps, 1)) * 100, 30);
    maintainability -= (unusedPenalty + duplicatePenalty + undefinedPenalty);
    const finalMaintainability = Math.round(Math.min(100, Math.max(0, maintainability)));

    // 3. Overall Health (0 to 100)
    const health = Math.round((finalMaintainability * 0.6) + ((100 - finalComplexity) * 0.4));

    return {
        totalFiles: new Set(features.map(f => f.uri)).size,
        totalFeatures: features.length,
        totalScenarios: scenarios.length,
        totalBackgrounds: backgrounds.length,
        totalSteps: steps.length,
        totalTags: tags.length,
        averageScenarioLength,
        averageBackgroundLength,
        largestFeatures,
        largestScenarios,
        undefinedSteps,
        tagFrequencies,
        stepAnalysis,
        parseErrors,
        ...(frameworkSummary ? { frameworkSummary } : {}),
        scores: {
            complexity: finalComplexity,
            maintainability: finalMaintainability,
            health,
            maintainabilityPenalties: {
                unused: Math.round(unusedPenalty),
                duplicate: Math.round(duplicatePenalty),
                undefined: Math.round(undefinedPenalty)
            },
            complexityPenalties: {
                scenarioLength: Math.round(Math.min((averageScenarioLength / 20) * 40, 40)),
                largestScenario: Math.round(Math.min(((largestScenarios[0]?.size || 0) / 30) * 30, 30)),
                backgroundLength: Math.round(Math.min((averageBackgroundLength / 5) * 10, 10)),
                largestFeature: Math.round(Math.min(((largestFeatures[0]?.size || 0) / 100) * 20, 20))
            }
        }
    };
}

export function getLoadingHtml(options?: { nonce?: string }): string {
    const nonce = options && Object.prototype.hasOwnProperty.call(options, 'nonce')
        ? assertValidWebviewNonce(options.nonce)
        : generateWebviewNonce();
    const csp = buildWebviewCsp({
        nonce,
        allowScripts: false,
        allowInlineStyles: false,
        allowDataImages: false
    });
    const styles = getSharedStatusStateStyles();
    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta http-equiv="Content-Security-Policy" content="${csp}"><title>Gherkin Health</title><style nonce="${nonce}">${styles}</style></head><body><main class="gpt-state-shell" role="status" aria-live="polite"><h2>Analyzing Project Health...</h2><p>Scanning project...</p></main></body></html>`;
}

export function getDashboardErrorHtml(error: unknown, options?: { nonce?: string }): string {
    const nonce = options && Object.prototype.hasOwnProperty.call(options, 'nonce')
        ? assertValidWebviewNonce(options.nonce)
        : generateWebviewNonce();
    const csp = buildWebviewCsp({
        nonce,
        allowScripts: false,
        allowInlineStyles: false,
        allowDataImages: false
    });
    const safeErr = escapeHtml(error instanceof Error ? (error.stack || error.message) : String(error));
    const styles = getSharedStatusStateStyles();
    return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta http-equiv="Content-Security-Policy" content="${csp}"><title>Gherkin Health Error</title><style nonce="${nonce}">${styles}</style></head><body><main class="gpt-state-shell" role="alert"><h1>Error generating dashboard</h1><pre class="gpt-state-error-pre">${safeErr}</pre></main></body></html>`;
}

export interface DashboardRenderOptions {
    chartJsSrc?: string;
    cspSource?: string;
    nonce?: string;
    workspaceSignature?: string;
    suppressionsUri?: string;
    suppressionsLinks?: readonly DashboardSuppressionLink[];
    initialViewState?: PersistedHealthDashboardViewState;
}

export function getDashboardHtml(
    metrics: ProjectHealthMetrics,
    recommendations: AntiPattern[],
    version: string,
    snapshots: VersionedSnapshot[] = [],
    suppressedCount: number = 0,
    options?: DashboardRenderOptions
): string {
    const workspaceSignature = options?.workspaceSignature ?? getCurrentWorkspaceStateSignature();
    const nonce = options && Object.prototype.hasOwnProperty.call(options, 'nonce')
        ? assertValidWebviewNonce(options.nonce)
        : generateWebviewNonce();
    const csp = buildWebviewCsp({
        nonce,
        cspSource: options?.cspSource,
        allowScripts: true,
        allowInlineStyles: true,
        allowDataImages: true
    });
    const chartJsTag = options?.chartJsSrc && isAllowedLocalWebviewAssetUri(options.chartJsSrc, options.cspSource)
        ? `<script nonce="${nonce}" src="${escapeHtml(options.chartJsSrc)}"></script>`
        : '';

    const renderLink = (uri: string, line: number, text: string) => {
        const safeText = escapeHtml(text);
        if (!isAllowedOpenFileUri(uri)) {
            return `<span class="file-link-inert">${safeText}</span>`;
        }
        const safeLine = sanitizeNonNegativeInt(line, 0);
        return `<a href="#" class="file-link" data-action="open-file" data-uri="${escapeHtmlAttribute(uri)}" data-line="${safeLine}">${safeText}</a>`;
    };

    const renderOpenFileIconLink = (uri: string, line: number, opacity: string) => {
        if (!isAllowedOpenFileUri(uri)) {
            return '';
        }
        const safeLine = sanitizeNonNegativeInt(line, 0);
        return `<a href="#" style="opacity: ${opacity}; text-decoration: none; padding-left: 10px; font-size: 1.25em;" data-action="open-file" data-uri="${escapeHtmlAttribute(uri)}" data-line="${safeLine}" title="Go to line ${safeLine}" aria-label="Open file at line ${safeLine}"><span aria-hidden="true">↗</span></a>`;
    };

    const renderAutoFixIconLink = (ruleId: string, uri: string, line: number) => {
        if (!isAllowedOpenFileUri(uri)) {
            return '';
        }
        const safeLine = sanitizeNonNegativeInt(line, 0);
        return `<a href="#" style="opacity: 0.8; text-decoration: none; padding-left: 10px; font-size: 1.25em;" data-action="auto-fix" data-rule-id="${escapeHtmlAttribute(ruleId)}" data-uri="${escapeHtmlAttribute(uri)}" data-line="${safeLine}" title="Fix this step automatically" aria-label="Fix step automatically at line ${safeLine}"><span aria-hidden="true">🛠️</span></a>`;
    };

    const prevSnapshot = snapshots.length > 1 ? snapshots[snapshots.length - 2] : undefined;

    const renderDelta = (current: number, previous: number | undefined, timestamp?: string, inverse = false) => {
        if (previous === undefined) return '';
        const diff = current - previous;
        if (diff === 0) return '<div class="delta-neutral">= No change</div>';

        const isGood = inverse ? diff < 0 : diff > 0;
        const deltaClass = isGood ? 'delta-good' : 'delta-bad';
        const arrow = diff > 0 ? '↑' : '↓';
        const agoText = timestamp ? formatRelativeTime(timestamp) : 'last analysis';

        return `<div class="delta-row">
            <span class="delta-pill ${deltaClass}">${diff > 0 ? '+' : ''}${diff}% ${arrow}</span>
            <span class="delta-since">since ${escapeHtml(agoText)}</span>
        </div>`;
    };

    const allFiles = new Set<string>();
    recommendations.forEach(rec => {
        if (rec.affectedItems) rec.affectedItems.forEach(i => allFiles.add(i.uri));
        if (rec.affectedFiles) rec.affectedFiles.forEach(f => allFiles.add(f));
    });
    const uniqueFiles = Array.from(allFiles).flatMap(f => {
        const parsed = isAllowedOpenFileUri(f);
        if (!parsed) {
            return [];
        }
        return [{ uri: f, basename: SourceLocationPresenter.formatShort(parsed) }];
    }).sort((a, b) => a.basename.localeCompare(b.basename));

    // Compact, deduplicated logical index for client-side filtering & bounded DOM pagination.
    // Keeps totals and search strictly independent of the rendered DOM window without embedding
    // full raw ProjectHealthMetrics or AntiPattern blobs.
    const MAX_INDEXED_ITEMS_PER_REC = 5000;
    const recUriTable: string[] = [];
    const recBasenameTable: string[] = [];
    const recUriIndexMap = new Map<string, number>();
    const internRecUri = (rawUri: string): number => {
        const existing = recUriIndexMap.get(rawUri);
        if (existing !== undefined) return existing;
        const safeUri = isAllowedOpenFileUri(rawUri) ? rawUri : '';
        const basename = rawUri.split('/').pop() || rawUri;
        const idx = recUriTable.length;
        recUriTable.push(safeUri);
        recBasenameTable.push(basename);
        recUriIndexMap.set(rawUri, idx);
        return idx;
    };

    const recLogicalEntries = recommendations.map((rec, recIdx) => {
        const type = rec.title.includes(':') ? rec.title.split(':')[0].trim() : rec.title;
        if (rec.affectedItems && rec.affectedItems.length > 0) {
            const grouped = new Map<string, typeof rec.affectedItems>();
            for (const item of rec.affectedItems) {
                let bucket = grouped.get(item.uri);
                if (!bucket) {
                    bucket = [];
                    grouped.set(item.uri, bucket);
                }
                bucket.push(item);
            }
            let remainingBudget = MAX_INDEXED_ITEMS_PER_REC;
            const groups: Array<[number, number, Array<unknown[]>]> = [];
            for (const [uri, items] of grouped.entries()) {
                const uriIdx = internRecUri(uri);
                const sliceCount = Math.min(items.length, remainingBudget);
                remainingBudget -= sliceCount;
                const compactItems: Array<unknown[]> = [];
                for (let j = 0; j < sliceCount; j++) {
                    const item = items[j];
                    const itemLine = sanitizeNonNegativeInt(item.line, 0);
                    const hasDesc = Boolean(item.description);
                    const hasSubs = Boolean(item.subItems && item.subItems.length > 0);
                    if (!hasDesc && !hasSubs) {
                        compactItems.push([itemLine, item.label]);
                    } else {
                        const compactSubs = hasSubs
                            ? item.subItems!.map(sub => [
                                sanitizeNonNegativeInt(sub.line, 0),
                                sub.label,
                                internRecUri(String(sub.uri ?? ''))
                            ])
                            : undefined;
                        compactItems.push(
                            compactSubs
                                ? [itemLine, item.label, item.description || '', compactSubs]
                                : [itemLine, item.label, item.description || '']
                        );
                    }
                }
                groups.push([uriIdx, items.length, compactItems]);
            }
            return {
                i: recIdx,
                id: rec.id,
                t: type,
                af: rec.id === 'undefined-steps' ? 1 : 0,
                m: 'items',
                tc: rec.affectedItems.length,
                g: groups
            };
        }
        if (rec.affectedFiles && rec.affectedFiles.length > 0) {
            return {
                i: recIdx,
                id: rec.id,
                t: type,
                af: 0,
                m: 'files',
                tc: rec.affectedFiles.length,
                f: rec.affectedFiles.map(internRecUri)
            };
        }
        return {
            i: recIdx,
            id: rec.id,
            t: type,
            af: 0,
            m: 'card',
            tc: 1
        };
    });
    const logicalRecIndexPayload = {
        u: recUriTable,
        b: recBasenameTable,
        r: recLogicalEntries
    };

    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="Content-Security-Policy" content="${csp}">
    ${chartJsTag}
    <title>Gherkin Health</title>
    <style nonce="${nonce}">
        ${getSharedWebviewThemeStyles()}

        :root {
            --radius-xl: var(--gpt-radius-xl);
            --radius-lg: var(--gpt-radius-lg);
            --radius-md: var(--gpt-radius-md);
            --spacing: var(--gpt-space-6);
            --glass-border: var(--gpt-border);
            --glass-border-light: var(--gpt-border-strong);
            --shadow-sm: var(--gpt-shadow-sm);
            --shadow-lg: var(--gpt-shadow-lg);
            --apple-font: var(--gpt-font-family);
            --text-primary: var(--gpt-fg);
            --text-secondary: var(--gpt-muted);
            --bg-base: var(--gpt-bg);
            --bg-surface: var(--gpt-surface);
        }

        @keyframes fadeInUp {
            from { opacity: 0; transform: translateY(16px); }
            to { opacity: 1; transform: translateY(0); }
        }

        body {
            font-family: var(--gpt-font-family);
            font-size: var(--gpt-font-size);
            padding: 28px 28px;
            color: var(--text-primary);
            margin: 0 auto;
            line-height: var(--gpt-line-height);
            max-width: 1040px;
            background-color: var(--bg-base);
            -webkit-font-smoothing: antialiased;
            -moz-osx-font-smoothing: grayscale;
            overflow-x: hidden;
        }

        .header {
            margin-bottom: 24px;
            display: flex;
            flex-wrap: wrap;
            justify-content: space-between;
            align-items: center;
            gap: 12px 16px;
            animation: fadeInUp 0.4s var(--gpt-ease) forwards;
        }
        .header h1 {
            margin: 0;
            font-size: clamp(1.5rem, 2.5vw, 2rem);
            font-weight: 700;
            letter-spacing: -0.025em;
            color: var(--text-primary);
        }
        .header-controls {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 10px;
        }
        .badge {
            display: inline-flex;
            align-items: center;
            padding: 2px 9px;
            border-radius: 999px;
            font-size: 0.78rem;
            font-weight: 500;
            line-height: 1.3;
            background: rgba(128, 128, 128, 0.1);
            border: 1px solid var(--glass-border);
            color: var(--text-secondary);
            white-space: nowrap;
            font-variant-numeric: tabular-nums;
        }
        .header .badge {
            font-size: 13px;
            padding: 4px 12px;
            background: var(--gpt-btn2-bg);
            border: 1px solid var(--glass-border);
            border-radius: 12px;
            font-weight: 500;
            color: var(--text-primary);
        }
        .badge-suppressed {
            background: color-mix(in srgb, var(--gpt-status-warning) 18%, var(--bg-base));
            border: 1px solid color-mix(in srgb, var(--gpt-status-warning) 45%, var(--glass-border));
            color: var(--gpt-status-warning);
            padding: 5px 12px;
            font-size: 12px;
            font-family: inherit;
            cursor: pointer;
            transition: background 0.15s var(--gpt-ease);
        }
        .badge-suppressed:hover {
            background: color-mix(in srgb, var(--gpt-status-warning) 28%, var(--bg-base));
        }

        .refresh-btn {
            background: var(--gpt-btn2-bg);
            border: 1px solid var(--glass-border);
            color: var(--text-primary);
            width: 32px;
            height: 32px;
            border-radius: 16px;
            display: flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            transition: background 0.2s var(--gpt-ease), transform 0.2s var(--gpt-ease);
        }

        .refresh-btn:hover {
            background: var(--gpt-btn2-hover);
            transform: scale(1.05);
        }

        .search-container {
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            gap: 10px;
            margin-bottom: 16px;
        }
        .search-input-wrap {
            position: relative;
            flex: 1 1 260px;
            min-width: 200px;
        }
        .spotlight-search {
            width: 100%;
            padding: 10px 36px 10px 14px;
            font-size: 0.95rem;
            font-family: var(--gpt-font-family);
            border: 1px solid var(--gpt-input-border);
            border-radius: var(--radius-md);
            background: var(--gpt-input-bg);
            color: var(--gpt-input-fg);
            box-shadow: var(--shadow-sm);
            transition: border-color 0.2s var(--gpt-ease), background 0.2s var(--gpt-ease), box-shadow 0.2s var(--gpt-ease);
            box-sizing: border-box;
        }
        .search-clear-btn {
            position: absolute;
            right: 8px;
            top: 50%;
            transform: translateY(-50%);
            width: 20px;
            height: 20px;
            border-radius: 999px;
            border: none;
            background: color-mix(in srgb, var(--gpt-fg) 14%, transparent);
            color: var(--gpt-fg);
            font-size: 13px;
            line-height: 1;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            cursor: pointer;
            padding: 0;
        }
        .search-clear-btn:hover {
            background: color-mix(in srgb, var(--gpt-fg) 24%, transparent);
        }
        .filter-file-wrap {
            display: inline-flex;
            align-items: center;
            gap: 8px;
            flex: 0 1 auto;
        }
        .filter-file-select {
            background: var(--vscode-dropdown-background);
            color: var(--vscode-dropdown-foreground);
            border: 1px solid var(--vscode-dropdown-border);
            padding: 9px 10px;
            border-radius: var(--radius-md);
            font-family: inherit;
            font-size: 0.9rem;
            cursor: pointer;
            max-width: 240px;
        }
        .filter-reset-btn {
            background: var(--gpt-btn2-bg, rgba(128, 128, 128, 0.16));
            color: var(--gpt-fg);
            border: 1px solid var(--glass-border);
            border-radius: var(--radius-md);
            padding: 8px 12px;
            font-family: inherit;
            font-size: 0.85rem;
            font-weight: 600;
            cursor: pointer;
            white-space: nowrap;
        }
        .filter-reset-btn:hover {
            background: var(--gpt-btn2-hover, rgba(128, 128, 128, 0.26));
        }
        .score-details {
            margin-top: 12px;
            width: 100%;
            text-align: left;
            background: rgba(128, 128, 128, 0.05);
            border: 1px solid transparent;
            font-size: 12.5px;
            border-radius: 8px;
            padding: 6px 10px;
            box-sizing: border-box;
        }
        .score-details:hover {
            border-color: var(--glass-border);
        }
        .score-details > summary {
            font-weight: 500;
            font-size: 12px;
            color: var(--text-secondary);
            list-style: none;
            display: flex;
            align-items: center;
            justify-content: center;
            gap: 5px;
            cursor: pointer;
        }
        .score-details > summary::-webkit-details-marker { display: none; }
        .score-details > summary::before {
            content: '▸';
            font-size: 11px;
            transition: transform 0.15s ease;
        }
        .score-details[open] > summary::before {
            transform: rotate(90deg);
        }
        .score-details-body {
            margin-top: 8px;
            color: var(--text-secondary);
            line-height: 1.6;
        }

        .spotlight-search::placeholder {
            color: var(--text-secondary);
            opacity: 0.85;
        }

        .spotlight-search:focus,
        .spotlight-search:focus-visible {
            background: var(--bg-surface);
            border-color: var(--gpt-focus);
            outline: 2px solid var(--gpt-focus);
            outline-offset: 2px;
            box-shadow: 0 0 0 2px color-mix(in srgb, var(--gpt-focus) 25%, transparent), var(--shadow-lg);
        }

        /* Card Base Styles */
        .premium-card {
            background: var(--bg-surface);
            border: 1px solid var(--glass-border);
            border-radius: var(--radius-lg);
            box-shadow: var(--shadow-sm);
            transition: transform 0.25s var(--gpt-ease), box-shadow 0.25s var(--gpt-ease);
            position: relative;
            overflow: hidden;
            min-width: 0;
        }
        .premium-card:hover {
            transform: translateY(-2px);
            box-shadow: var(--shadow-lg);
        }

        /* Scores Grid */
        .scores-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr));
            gap: 18px;
            margin-bottom: 32px;
            animation: fadeInUp 0.4s var(--gpt-ease) forwards 0.1s;
        }

        .score-card {
            border-radius: var(--radius-xl);
            padding: 32px 24px;
            text-align: center;
            display: flex; flex-direction: column; justify-content: center; align-items: center;
            background: var(--gpt-card);
            border: 1px solid var(--glass-border);
            -webkit-backdrop-filter: blur(20px);
            backdrop-filter: blur(20px);
            min-width: 0;
        }

        .delta-neutral {
            font-size: 13px;
            color: var(--text-secondary);
            margin-top: 4px;
            font-weight: normal;
            letter-spacing: normal;
        }
        .delta-row {
            font-size: 13px;
            margin-top: 4px;
            font-weight: 500;
            letter-spacing: normal;
            display: flex;
            flex-wrap: wrap;
            align-items: center;
            justify-content: center;
            gap: 6px;
        }
        .delta-pill {
            padding: 2px 8px;
            border-radius: 12px;
            font-weight: 700;
            border: 1px solid var(--glass-border);
        }
        .delta-pill.delta-good {
            color: var(--gpt-status-passed);
            background: color-mix(in srgb, var(--gpt-status-passed) 14%, transparent);
            border-color: color-mix(in srgb, var(--gpt-status-passed) 34%, transparent);
        }
        .delta-pill.delta-bad {
            color: var(--gpt-status-failed);
            background: color-mix(in srgb, var(--gpt-status-failed) 14%, transparent);
            border-color: color-mix(in srgb, var(--gpt-status-failed) 34%, transparent);
        }
        .delta-since {
            color: var(--text-secondary);
        }
        .status-perfect {
            color: var(--gpt-status-passed);
            font-weight: 600;
        }

        .score-value {
            font-size: 64px;
            font-weight: 700;
            margin: 4px 0 8px 0;
            line-height: 1;
            letter-spacing: -0.04em;
        }
        .score-card.health .score-value { color: var(--text-primary); }
        .score-card.maintain .score-value { color: var(--text-primary); }
        .score-card.complex .score-value { color: var(--text-primary); }

        .score-label {
            font-size: 13px;
            color: var(--text-secondary);
            text-transform: uppercase;
            letter-spacing: 1px;
            font-weight: 600;
        }

        h2.section-title {
            font-size: 1.35rem;
            font-weight: 700;
            letter-spacing: -0.02em;
            margin: 36px 0 12px 0;
            border: none;
            padding: 0;
            color: var(--text-primary);
            animation: fadeInUp 0.4s cubic-bezier(0.2, 0.8, 0.2, 1) forwards 0.15s;
        }

        /* Charts Grid */
        .charts-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr));
            gap: 24px;
            margin-bottom: 64px;
            animation: fadeInUp 0.4s var(--gpt-ease) forwards 0.2s;
        }
        .chart-card {
            padding: 32px;
            display: flex;
            flex-direction: column;
            align-items: center;
            justify-content: center;
            background: var(--bg-surface);
            border-radius: var(--radius-lg);
            border: 1px solid var(--glass-border);
            min-width: 0;
        }
        .chart-card h3 {
            margin-top: 0;
            margin-bottom: 24px;
            font-weight: 600;
            text-align: center;
            font-size: 1.2rem;
            letter-spacing: -0.01em;
        }
        .chart-container {
            position: relative;
            width: 100%;
            min-height: 320px;
        }

        /* Anti-Patterns Grid */
        .rec-grid {
            display: grid;
            grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr));
            gap: 24px;
            margin-bottom: 48px;
            animation: fadeInUp 0.4s var(--gpt-ease) forwards 0.25s;
        }

        .rec-card,
        .rec-clean-state {
            padding: 24px;
            display: flex;
            flex-direction: column;
            background: var(--gpt-card);
            border: 1px solid var(--glass-border);
            border-radius: var(--radius-lg);
            min-width: 0;
        }
        .rec-clean-state {
            text-align: center;
            grid-column: 1 / -1;
            padding: 40px;
        }
        .rec-header {
            display: flex;
            flex-wrap: wrap;
            justify-content: space-between;
            align-items: flex-start;
            gap: 8px;
            margin-bottom: 16px;
        }
        .rec-title { margin: 0; font-size: 1.2rem; font-weight: 600; letter-spacing: -0.01em; overflow-wrap: anywhere; }
        .severity-badge {
            display: inline-flex;
            align-items: center;
            gap: 4px;
            padding: 2px 10px;
            border-radius: 10px;
            font-size: 0.75em;
            font-weight: 600;
            letter-spacing: 0.3px;
            text-transform: uppercase;
            border: 1px solid transparent;
        }
        .severity-error {
            background: color-mix(in srgb, var(--gpt-status-failed) 14%, transparent);
            border-color: color-mix(in srgb, var(--gpt-status-failed) 34%, transparent);
            border-style: solid;
            color: var(--gpt-status-failed);
        }
        .severity-warning {
            background: color-mix(in srgb, var(--gpt-status-warning) 16%, transparent);
            border-color: color-mix(in srgb, var(--gpt-status-warning) 36%, transparent);
            border-style: dashed;
            color: var(--gpt-status-warning);
        }
        .severity-info {
            background: color-mix(in srgb, var(--gpt-status-info) 14%, transparent);
            border-color: color-mix(in srgb, var(--gpt-status-info) 34%, transparent);
            border-style: dotted;
            color: var(--gpt-status-info);
        }
        .rec-explanation { margin: 0 0 20px 0; color: var(--text-secondary); flex-grow: 1; font-size: 0.95rem; overflow-wrap: anywhere; word-break: break-word; }
        .rec-fix {
            background-color: var(--gpt-code-bg);
            border-left: 3px solid var(--gpt-link);
            padding: 12px 16px;
            border-radius: 6px;
            margin-bottom: 20px;
            font-size: 0.9em;
            line-height: 1.4;
            overflow-wrap: anywhere;
            word-break: break-word;
        }
        .rec-affected { font-size: 0.9em; min-width: 0; overflow-wrap: anywhere; word-break: break-word; }
        .rec-affected ul { margin: 8px 0 0 0; padding-left: 20px; }
        .inner-item {
            min-width: 0;
            overflow-wrap: anywhere;
            word-break: break-word;
            padding: 5px 6px;
            border-radius: 6px;
            transition: background 0.12s ease;
        }
        .inner-item:hover {
            background: var(--gpt-hover);
        }

        /* Metrics Grid */
        .metrics-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr));
            gap: 20px;
            animation: fadeInUp 0.4s var(--gpt-ease) forwards 0.3s;
        }

        .metric-panel {
            background: var(--bg-surface);
            border: 1px solid var(--glass-border);
            border-radius: var(--radius-lg);
            overflow: hidden;
            padding: 0;
            min-width: 0;
        }
        .metric-header {
            width: 100%;
            border: none;
            color: inherit;
            font-family: inherit;
            text-align: left;
            padding: 16px 20px;
            font-size: 1.05rem;
            font-weight: 600;
            display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px;
            cursor: pointer; user-select: none;
            background: transparent;
            transition: background 0.2s var(--gpt-ease);
        }
        .metric-header:hover { background: var(--gpt-hover); }
        .metric-header .icon-title { display: flex; align-items: center; gap: 12px; }
        .chevron-icon {
            transition: transform 0.2s ease;
            opacity: 0.4;
            display: flex;
        }
        .metric-panel.expanded .chevron-icon { transform: rotate(90deg); }

        .metric-body {
            padding: 0 20px;
            max-height: 0;
            overflow: hidden;
            visibility: hidden;
            transition: max-height 0.3s ease, padding 0.3s ease, opacity 0.3s ease, visibility 0.3s ease;
            opacity: 0;
        }
        .metric-panel.expanded .metric-body {
            max-height: 500px;
            padding: 12px 20px 20px 20px;
            opacity: 1;
            visibility: visible;
            overflow-y: auto;
        }

        /* Leaderboard Item */
        .leaderboard-item {
            display: flex;
            align-items: center;
            gap: 12px;
            padding: 10px 0;
            border-bottom: 1px solid var(--glass-border);
        }
        .leaderboard-item:last-child { border-bottom: none; }
        .leaderboard-item-btn {
            width: 100%;
            background: transparent;
            border: none;
            border-bottom: 1px solid var(--glass-border);
            color: inherit;
            font-family: inherit;
            text-align: left;
            cursor: pointer;
            border-radius: 6px;
            padding: 10px 6px;
            transition: background 0.15s var(--gpt-ease);
        }
        .leaderboard-item-btn:hover {
            background: var(--gpt-hover);
        }
        .leaderboard-item-btn:last-child { border-bottom: none; }
        .leaderboard-rank {
            font-size: 0.9rem; font-weight: 600; width: 24px; height: 24px;
            background: var(--gpt-btn2-bg); border-radius: 6px;
            display: flex; align-items: center; justify-content: center;
            color: var(--text-secondary);
        }
        .leaderboard-content { flex-grow: 1; min-width: 0; }
        .leaderboard-bar {
            height: 4px;
            background: var(--vscode-textLink-foreground);
            border-radius: 2px;
            margin-top: 6px;
            opacity: 0.8;
            transition: width 0.8s ease;
        }

        .list-item { padding: 10px 12px; border-bottom: 1px solid var(--glass-border); display: flex; justify-content: space-between; align-items: center; }
        .list-item:last-child { border-bottom: none; }

        /* Compact Overview Stats Strip */
        .bento-grid {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
            gap: 12px;
            margin-top: -14px;
            margin-bottom: 28px;
        }
        .bento-card {
            background: var(--bg-surface);
            border: 1px solid var(--glass-border);
            border-radius: var(--radius-md);
            padding: 14px 16px;
            display: flex;
            flex-direction: column;
            justify-content: center;
            position: relative;
            overflow: hidden;
            transition: background 0.2s ease, border-color 0.2s ease;
            min-height: 72px;
        }
        .bento-card:hover {
            background: var(--gpt-hover);
        }
        .bento-value {
            font-size: 1.75rem;
            font-weight: 700;
            letter-spacing: -0.02em;
            line-height: 1.1;
            margin-bottom: 4px;
            color: var(--text-primary);
            font-variant-numeric: tabular-nums;
            z-index: 1;
        }
        .bento-label {
            font-size: 0.8rem;
            font-weight: 500;
            color: var(--text-secondary);
            z-index: 1;
        }
        .bento-icon {
            position: absolute;
            right: 8px;
            bottom: 4px;
            font-size: 2.2rem;
            opacity: 0.08;
            z-index: 0;
            pointer-events: none;
            line-height: 1;
        }

        .file-link {
            color: var(--vscode-textLink-foreground);
            text-decoration: none;
            cursor: pointer;
            font-weight: 500;
            display: inline-block;
        }
        .file-link:hover { text-decoration: underline; }

        details {
            background: var(--gpt-card);
            border: 1px solid var(--glass-border);
            border-radius: var(--radius-md);
            padding: 10px 14px;
            margin-top: 12px;
        }
        summary {
            font-weight: 500; cursor: pointer; user-select: none;
            color: var(--vscode-textLink-foreground);
        }
        details > ul { margin-top: 12px; margin-bottom: 4px; padding-left: 20px; }

        .step-def {
            margin-top: 4px;
            font-size: 12px;
            font-family: var(--vscode-editor-font-family);
            background: var(--gpt-code-bg);
            padding: 4px 8px;
            border-radius: 6px;
            display: inline-block;
        }

        .empty-state {
            text-align: center;
            padding: 32px 16px;
            color: var(--text-secondary);
        }
        .empty-state .emoji { font-size: 40px; margin-bottom: 12px; display: block; }

        .overview-stats { margin-top: 12px; animation: fadeInUp 0.4s cubic-bezier(0.2, 0.8, 0.2, 1) forwards 0.35s; }
        .stat-pill {
            background: var(--gpt-card);
            border: 1px solid var(--glass-border);
            padding: 8px 16px;
            border-radius: 20px;
            font-size: 13px;
            display: inline-flex; gap: 6px; align-items: center;
            margin-right: 8px;
            margin-bottom: 8px;
        }
        .stat-pill strong { color: var(--text-primary); font-weight: 600; opacity: 0.9; }

        .trends-chart-card {
            padding: 32px;
            margin-bottom: 60px;
        }
        .trends-chart-wrap {
            position: relative;
            width: 100%;
            height: 250px;
        }
        .antipatterns-subtitle {
            color: var(--vscode-descriptionForeground);
            margin-bottom: 16px;
            animation: fadeInUp 0.6s ease-out backwards 0.4s;
        }
        .antipatterns-badge-bar {
            display: flex;
            flex-wrap: wrap;
            gap: 8px;
            margin-bottom: 24px;
            animation: fadeInUp 0.6s ease-out backwards 0.45s;
        }
        .anti-pattern-badge {
            cursor: pointer;
            color: inherit;
            font-family: inherit;
            background: var(--gpt-btn2-bg);
            border: 1px solid var(--glass-border);
            padding: 4px 12px;
            border-radius: 20px;
            font-size: 0.9em;
            font-weight: 600;
            display: inline-flex;
            align-items: center;
            gap: 6px;
            transition: background 0.2s, border-color 0.2s, color 0.2s;
        }
        .anti-pattern-badge[aria-pressed="true"] {
            background: var(--vscode-button-background);
            color: var(--vscode-button-foreground);
            border-color: var(--vscode-focusBorder, var(--vscode-contrastBorder, currentColor));
            box-shadow: 0 0 0 2px var(--vscode-focusBorder);
        }

        .load-more-btn {
            background: none; border: none;
            color: var(--gpt-link);
            cursor: pointer; font-size: 12px; padding: 4px 0;
            margin-top: 8px; margin-left: 16px; font-weight: 500;
        }
        .load-more-btn:hover { text-decoration: underline; }
        .fix-btn { font-size: 1.1em; cursor: pointer; opacity: 0.7; transition: opacity 0.2s; }
        .fix-btn:hover { opacity: 1; }

        /* High-contrast adaptations for Dashboard */
        body.vscode-high-contrast .premium-card,
        body.vscode-high-contrast-light .premium-card,
        body.vscode-high-contrast .score-card,
        body.vscode-high-contrast-light .score-card,
        body.vscode-high-contrast .rec-card,
        body.vscode-high-contrast-light .rec-card,
        body.vscode-high-contrast .metric-panel,
        body.vscode-high-contrast-light .metric-panel,
        body.vscode-high-contrast .bento-card,
        body.vscode-high-contrast-light .bento-card,
        body.vscode-high-contrast .severity-badge,
        body.vscode-high-contrast-light .severity-badge,
        body.vscode-high-contrast .delta-pill,
        body.vscode-high-contrast-light .delta-pill,
        body.vscode-high-contrast .spotlight-search,
        body.vscode-high-contrast-light .spotlight-search,
        body.vscode-high-contrast .refresh-btn,
        body.vscode-high-contrast-light .refresh-btn,
        body.vscode-high-contrast .header .badge,
        body.vscode-high-contrast-light .header .badge,
        body.vscode-high-contrast .badge-suppressed,
        body.vscode-high-contrast-light .badge-suppressed,
        body.vscode-high-contrast .anti-pattern-badge,
        body.vscode-high-contrast-light .anti-pattern-badge {
            border-color: var(--vscode-contrastBorder, currentColor);
            box-shadow: none;
        }
        body.vscode-high-contrast .anti-pattern-badge[aria-pressed="true"],
        body.vscode-high-contrast-light .anti-pattern-badge[aria-pressed="true"] {
            border-width: 2px;
            border-color: var(--vscode-contrastActiveBorder, var(--vscode-focusBorder, currentColor));
        }
        @media (forced-colors: active) {
            .anti-pattern-badge {
                border: 1px solid ButtonText;
            }
            .anti-pattern-badge[aria-pressed="true"] {
                border: 2px solid Highlight;
            }
        }

        /* Narrow-panel responsive layout */
        @media (max-width: 720px) {
            .trends-chart-card {
                padding: 16px;
                margin-bottom: 36px;
            }
            body {
                padding: 24px 16px;
            }
            .header {
                margin-bottom: 24px;
            }
            .search-container {
                margin-bottom: 24px;
            }
            h2.section-title {
                margin: 36px 0 16px 0;
                font-size: 1.4rem;
            }
            .chart-card {
                padding: 20px;
            }
        }
        @media (max-width: 480px) {
            body {
                padding: 16px 12px;
            }
            .score-card {
                padding: 20px 16px;
            }
            .score-value {
                font-size: 44px;
            }
            .rec-card {
                padding: 16px;
            }
            .scores-grid,
            .charts-grid,
            .rec-grid,
            .metrics-grid {
                grid-template-columns: 1fr;
                gap: 14px;
            }
            .bento-grid {
                grid-template-columns: repeat(auto-fit, minmax(min(100%, 120px), 1fr));
                gap: 10px;
            }
            .bento-card {
                aspect-ratio: auto;
                padding: 14px;
            }
            .bento-value {
                font-size: 2rem;
            }
        }
    </style>
    <script nonce="${nonce}">
        const vscode = acquireVsCodeApi();
        const DASHBOARD_STATE_VERSION = 1;
        const DASHBOARD_WORKSPACE_SIGNATURE = ${safeJsonForInlineScript(workspaceSignature)};
        const DASHBOARD_INITIAL_PERSISTED_STATE = ${safeJsonForInlineScript(options?.initialViewState ?? null)};

        function persistDashboardViewState() {
            try {
                const expandedPanels = [];
                document.querySelectorAll('.metric-header[aria-controls]').forEach(btn => {
                    if (btn.getAttribute('aria-expanded') === 'true') {
                        const ctrl = btn.getAttribute('aria-controls');
                        if (ctrl) expandedPanels.push(ctrl);
                    }
                });
                let activeFilterType = '';
                const pressedBadge = document.querySelector('.anti-pattern-badge[aria-pressed="true"]');
                if (pressedBadge) {
                    activeFilterType = pressedBadge.getAttribute('data-type') || '';
                }
                if (vscode && typeof vscode.setState === 'function') {
                    vscode.setState({
                        version: DASHBOARD_STATE_VERSION,
                        workspaceSignature: DASHBOARD_WORKSPACE_SIGNATURE,
                        expandedPanels,
                        activeFilterType
                    });
                }
                if (vscode && typeof vscode.postMessage === 'function') {
                    vscode.postMessage({
                        protocolVersion: ${HEALTH_DASHBOARD_PROTOCOL_VERSION},
                        command: 'saveViewState',
                        expandedPanels,
                        activeFilterType
                    });
                }
            } catch {
                // Non-fatal state persistence
            }
        }

        function restoreDashboardViewState() {
            try {
                let saved = undefined;
                if (vscode && typeof vscode.getState === 'function') {
                    saved = vscode.getState();
                }
                if (!saved || typeof saved !== 'object' || saved.version !== DASHBOARD_STATE_VERSION || saved.workspaceSignature !== DASHBOARD_WORKSPACE_SIGNATURE) {
                    if (saved !== undefined && vscode && typeof vscode.setState === 'function') {
                        vscode.setState(undefined);
                    }
                    saved = DASHBOARD_INITIAL_PERSISTED_STATE;
                }
                if (!saved || typeof saved !== 'object' || saved.version !== DASHBOARD_STATE_VERSION || saved.workspaceSignature !== DASHBOARD_WORKSPACE_SIGNATURE) {
                    return;
                }
                if (Array.isArray(saved.expandedPanels)) {
                    const allowedIds = new Set(saved.expandedPanels.filter(id => typeof id === 'string'));
                    document.querySelectorAll('.metric-header[aria-controls]').forEach(btn => {
                        const ctrl = btn.getAttribute('aria-controls');
                        const panel = btn.closest('.metric-panel');
                        if (ctrl && panel && allowedIds.has(ctrl)) {
                            panel.classList.add('expanded');
                            btn.setAttribute('aria-expanded', 'true');
                        }
                    });
                }
                if (typeof saved.activeFilterType === 'string' && saved.activeFilterType.length > 0) {
                    const matchingBadge = Array.from(document.querySelectorAll('.anti-pattern-badge'))
                        .find(b => b.getAttribute('data-type') === saved.activeFilterType);
                    if (matchingBadge) {
                        filterByType(saved.activeFilterType, matchingBadge);
                    }
                }
            } catch {
                // Ignore corrupted persisted state safely
            }
        }

        function getDashboardScrollBehavior() {
            try {
                return (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) ? 'auto' : 'smooth';
            } catch {
                return 'auto';
            }
        }

        let lastDashboardAnnouncement = '';
        let lastDashboardAnnouncementTs = 0;
        function announceDashboardStatus(rawMessage) {
            try {
                const region = document.getElementById('dashboard-live-region');
                if (!region || typeof rawMessage !== 'string') return;
                const cleaned = rawMessage.replace(/[\\x00-\\x1F\\x7F]+/g, ' ').replace(/\\s+/g, ' ').trim();
                if (!cleaned) return;
                const nowTs = Date.now();
                if (cleaned === lastDashboardAnnouncement && (nowTs - lastDashboardAnnouncementTs) < 1000) return;
                if ((nowTs - lastDashboardAnnouncementTs) < 250) return;
                lastDashboardAnnouncement = cleaned;
                lastDashboardAnnouncementTs = nowTs;
                region.textContent = cleaned;
            } catch {
                // Non-fatal assistive announcement
            }
        }

        const DASHBOARD_PROTOCOL_VERSION = ${HEALTH_DASHBOARD_PROTOCOL_VERSION};
        const DASHBOARD_RECOMMENDATION_COUNT = ${recommendations.length};
        const recIndex = ${safeJsonForInlineScript(logicalRecIndexPayload)};
        const FILE_PAGE_STEP = 10;
        const ITEM_PAGE_STEP = 10;
        const cardPagingState = {};
        function isSafeDashboardUri(rawUri) {
            if (typeof rawUri !== 'string') return false;
            const trimmed = rawUri.trim();
            if (!trimmed || trimmed.length > 2048 || /[\\x00-\\x1F\\x7F]/.test(trimmed)) return false;
            if (!/^(?:file|untitled|vscode-remote|vscode-vfs):/i.test(trimmed)) return false;
            if (/(?:^|[\\\\/])\\.\\.(?:[\\\\/]|$)/.test(trimmed) || /(?:^|[\\\\/]|%2f|%5c)(?:\\.%2e|%2e\\.|%2e%2e)(?:[\\\\/]|%2f|%5c|$)/i.test(trimmed)) return false;
            const lower = trimmed.toLowerCase();
            if (!lower.startsWith('untitled:')) {
                const afterScheme = trimmed.slice(trimmed.indexOf(':') + 1);
                if (!afterScheme || afterScheme === '/' || afterScheme === '//' || afterScheme === '///') return false;
            }
            return true;
        }
        function postDashboardMessage(msg) {
            vscode.postMessage(Object.assign({ protocolVersion: DASHBOARD_PROTOCOL_VERSION }, msg));
        }
        function refreshDashboard() { postDashboardMessage({ command: 'refresh' }); }
        function openFile(uri, line) {
            if (!isSafeDashboardUri(uri)) return;
            const safeLine = typeof line === 'number' && Number.isFinite(line) && line >= 0 ? Math.floor(line) : 0;
            postDashboardMessage({ command: 'openFile', uri, line: safeLine });
        }
        function autoFix(ruleId, uri, line) {
            if (uri !== undefined && !isSafeDashboardUri(uri)) return;
            const safeLine = typeof line === 'number' && Number.isFinite(line) && line >= 0 ? Math.floor(line) : undefined;
            postDashboardMessage({ command: 'autoFix', ruleId, uri, line: safeLine });
        }
        function createSafeFileLinkElement(uri, line, label) {
            const safeLine = typeof line === 'number' && Number.isFinite(line) && line >= 0 ? Math.floor(line) : 0;
            if (uri && isSafeDashboardUri(uri)) {
                const a = document.createElement('a');
                a.className = 'file-link';
                a.setAttribute('href', '#');
                a.setAttribute('data-action', 'open-file');
                a.setAttribute('data-uri', uri);
                a.setAttribute('data-line', String(safeLine));
                a.textContent = label;
                return a;
            }
            const span = document.createElement('span');
            span.className = 'file-link';
            span.textContent = label;
            return span;
        }

        function createOpenFileIconElement(uri, line, opacity) {
            if (!uri || !isSafeDashboardUri(uri)) return null;
            const safeLine = typeof line === 'number' && Number.isFinite(line) && line >= 0 ? Math.floor(line) : 0;
            const a = document.createElement('a');
            a.setAttribute('href', '#');
            a.setAttribute('data-action', 'open-file');
            a.setAttribute('data-uri', uri);
            a.setAttribute('data-line', String(safeLine));
            a.setAttribute('title', 'Open file');
            a.setAttribute('aria-label', 'Open file at line ' + safeLine);
            a.style.opacity = opacity || '0.7';
            a.style.textDecoration = 'none';
            a.style.paddingLeft = '10px';
            a.style.fontSize = '1.1em';
            const icon = document.createElement('span');
            icon.setAttribute('aria-hidden', 'true');
            icon.textContent = '↗';
            a.appendChild(icon);
            return a;
        }

        function createAutoFixIconElement(ruleId, uri, line) {
            if (!uri || !isSafeDashboardUri(uri)) return null;
            const safeLine = typeof line === 'number' && Number.isFinite(line) && line >= 0 ? Math.floor(line) : 0;
            const a = document.createElement('a');
            a.setAttribute('href', '#');
            a.setAttribute('data-action', 'auto-fix');
            a.setAttribute('data-rule-id', ruleId);
            a.setAttribute('data-uri', uri);
            a.setAttribute('data-line', String(safeLine));
            a.setAttribute('title', 'Fix this step automatically');
            a.setAttribute('aria-label', 'Fix step automatically at line ' + safeLine);
            a.style.opacity = '0.8';
            a.style.textDecoration = 'none';
            a.style.paddingLeft = '10px';
            a.style.fontSize = '1.25em';
            const icon = document.createElement('span');
            icon.setAttribute('aria-hidden', 'true');
            icon.textContent = '🛠️';
            a.appendChild(icon);
            return a;
        }

        function formatWindowStatusText(totalItems, matchedItems, displayedFiles, totalFiles, isFiltered) {
            const fileNoun = totalFiles === 1 ? 'file' : 'files';
            const remainingFiles = Math.max(0, totalFiles - displayedFiles);
            const suffix = remainingFiles > 0 ? (' (' + remainingFiles + ' more files not shown)') : '';
            if (isFiltered) {
                return matchedItems + ' matched of ' + totalItems + ' total | Showing ' + displayedFiles + ' of ' + totalFiles + ' matching ' + fileNoun + suffix;
            }
            return totalItems + ' total | Showing ' + displayedFiles + ' of ' + totalFiles + ' ' + fileNoun + suffix;
        }

        function renderCardItemsWindow(card, model, state, isFiltered) {
            const container = card.querySelector('[data-items-list="true"]');
            if (!container) return;

            card.querySelectorAll('[data-static-truncation="true"]').forEach(el => {
                el.style.display = 'none';
            });

            const groups = state.matchedGroups || [];
            const visibleFiles = Math.min(groups.length, state.visibleFiles);
            container.textContent = '';
            container.setAttribute('data-visible', String(visibleFiles));

            for (let i = 0; i < visibleFiles; i++) {
                const group = groups[i];
                const fileBox = document.createElement('div');
                fileBox.className = 'filterable-item is-match';
                fileBox.setAttribute('data-file', group.uri);
                fileBox.style.marginBottom = '12px';
                fileBox.style.background = 'rgba(128,128,128,0.04)';
                fileBox.style.border = '1px solid var(--glass-border)';
                fileBox.style.borderRadius = '8px';
                fileBox.style.padding = '12px';

                const headerRow = document.createElement('div');
                headerRow.style.fontWeight = '600';
                headerRow.style.marginBottom = '8px';
                headerRow.style.display = 'flex';
                headerRow.style.alignItems = 'center';
                headerRow.style.justifyContent = 'space-between';

                const leftWrap = document.createElement('div');
                const folderIcon = document.createElement('span');
                folderIcon.style.opacity = '0.8';
                folderIcon.style.marginRight = '6px';
                folderIcon.textContent = '📁';
                leftWrap.appendChild(folderIcon);
                leftWrap.appendChild(createSafeFileLinkElement(group.uri, 0, group.basename));

                const countBadge = document.createElement('span');
                countBadge.className = 'badge';
                countBadge.textContent = group.matchedCount + ' ' + (group.matchedCount === 1 ? 'item' : 'items');

                headerRow.appendChild(leftWrap);
                headerRow.appendChild(countBadge);
                fileBox.appendChild(headerRow);

                const innerContainer = document.createElement('div');
                innerContainer.className = 'inner-items-container';
                const desiredInner = state.visibleItemsByUri[group.uri] || ITEM_PAGE_STEP;
                const visibleInner = Math.min(group.items.length, desiredInner);
                innerContainer.setAttribute('data-visible', String(visibleInner));
                innerContainer.style.paddingLeft = '6px';
                innerContainer.style.display = 'flex';
                innerContainer.style.flexDirection = 'column';
                innerContainer.style.gap = '4px';

                for (let j = 0; j < visibleInner; j++) {
                    const rawItem = group.items[j];
                    const itemLine = typeof rawItem[0] === 'number' ? rawItem[0] : 0;
                    const itemLabel = typeof rawItem[1] === 'string' ? rawItem[1] : '';
                    const itemDesc = typeof rawItem[2] === 'string' ? rawItem[2] : '';
                    const subItems = Array.isArray(rawItem[3]) ? rawItem[3] : [];

                    const row = document.createElement('div');
                    row.className = 'inner-item';
                    row.style.display = 'flex';
                    row.style.gap = '8px';
                    row.style.fontSize = '0.92em';
                    row.style.alignItems = 'flex-start';

                    const lineSpan = document.createElement('span');
                    lineSpan.style.fontVariantNumeric = 'tabular-nums';
                    lineSpan.style.minWidth = '34px';
                    lineSpan.style.flexShrink = '0';
                    lineSpan.appendChild(createSafeFileLinkElement(group.uri, itemLine, 'L' + itemLine));
                    row.appendChild(lineSpan);

                    const bodySpan = document.createElement('span');
                    bodySpan.style.flexGrow = '1';
                    bodySpan.style.fontFamily = 'var(--vscode-editor-font-family)';
                    bodySpan.textContent = itemLabel;

                    if (itemDesc || subItems.length > 0) {
                        const descBox = document.createElement('div');
                        descBox.style.fontSize = '0.9em';
                        descBox.style.opacity = '0.8';
                        descBox.style.marginTop = '6px';
                        descBox.style.marginBottom = '4px';
                        descBox.style.paddingLeft = '8px';
                        descBox.style.borderLeft = '2px solid var(--vscode-focusBorder)';
                        descBox.style.lineHeight = '1.4';
                        if (itemDesc) {
                            const descLines = itemDesc.split('\\n');
                            descLines.forEach((dl, dlIdx) => {
                                if (dlIdx > 0) {
                                    descBox.appendChild(document.createElement('br'));
                                }
                                const txt = document.createElement('span');
                                txt.textContent = dl;
                                descBox.appendChild(txt);
                            });
                        }
                        if (subItems.length > 0) {
                            const subList = document.createElement('div');
                            subList.style.marginTop = '6px';
                            subList.style.display = 'flex';
                            subList.style.flexDirection = 'column';
                            subList.style.gap = '4px';
                            subItems.forEach(sub => {
                                const subLine = typeof sub[0] === 'number' ? sub[0] : 0;
                                const subLabel = typeof sub[1] === 'string' ? sub[1] : '';
                                const subUriIdx = typeof sub[2] === 'number' ? sub[2] : -1;
                                const subUri = subUriIdx >= 0 ? (recIndex.u[subUriIdx] || '') : '';
                                const subBase = subUriIdx >= 0 ? (recIndex.b[subUriIdx] || '') : '';

                                const subRow = document.createElement('div');
                                subRow.style.display = 'flex';
                                subRow.style.gap = '8px';
                                subRow.style.fontSize = '1em';
                                subRow.style.alignItems = 'center';
                                subRow.style.width = '100%';

                                const subLineEl = document.createElement('span');
                                subLineEl.style.color = 'var(--vscode-descriptionForeground)';
                                subLineEl.style.fontVariantNumeric = 'tabular-nums';
                                subLineEl.style.opacity = '0.8';
                                subLineEl.style.minWidth = '30px';
                                subLineEl.textContent = 'L' + subLine;
                                subRow.appendChild(subLineEl);

                                const subLabelEl = document.createElement('span');
                                subLabelEl.style.flexGrow = '1';
                                subLabelEl.style.fontFamily = 'var(--vscode-editor-font-family)';
                                subLabelEl.textContent = subBase ? (subLabel + ' (' + subBase + ')') : subLabel;
                                subRow.appendChild(subLabelEl);

                                const subOpen = createOpenFileIconElement(subUri, subLine, '0.5');
                                if (subOpen) subRow.appendChild(subOpen);
                                subList.appendChild(subRow);
                            });
                            descBox.appendChild(subList);
                        }
                        bodySpan.appendChild(descBox);
                    }
                    row.appendChild(bodySpan);

                    if (model.af) {
                        const fixIcon = createAutoFixIconElement(model.id, group.uri, itemLine);
                        if (fixIcon) row.appendChild(fixIcon);
                    }
                    const openIcon = createOpenFileIconElement(group.uri, itemLine, '0.7');
                    if (openIcon) row.appendChild(openIcon);
                    innerContainer.appendChild(row);
                }

                fileBox.appendChild(innerContainer);

                const remainingInner = group.items.length - visibleInner;
                if (remainingInner > 0) {
                    const moreInnerBtn = document.createElement('button');
                    moreInnerBtn.className = 'load-more-inner-btn';
                    moreInnerBtn.setAttribute('type', 'button');
                    moreInnerBtn.setAttribute('data-action', 'show-more-inner');
                    moreInnerBtn.setAttribute('data-rec-index', String(model.i));
                    moreInnerBtn.setAttribute('data-file', group.uri);
                    moreInnerBtn.style.marginTop = '8px';
                    moreInnerBtn.style.marginLeft = '28px';
                    moreInnerBtn.style.background = 'transparent';
                    moreInnerBtn.style.border = '1px solid var(--glass-border)';
                    moreInnerBtn.style.color = 'var(--vscode-textLink-foreground)';
                    moreInnerBtn.style.cursor = 'pointer';
                    moreInnerBtn.style.padding = '4px 10px';
                    moreInnerBtn.style.borderRadius = '12px';
                    moreInnerBtn.style.fontSize = '0.85em';
                    moreInnerBtn.style.fontWeight = '500';
                    moreInnerBtn.textContent = 'Show more (' + remainingInner + ' remaining)';
                    fileBox.appendChild(moreInnerBtn);
                }

                const unindexedInner = Math.max(0, group.matchedCount - group.items.length);
                if (unindexedInner > 0) {
                    const note = document.createElement('div');
                    note.style.marginTop = '8px';
                    note.style.marginLeft = '28px';
                    note.style.fontSize = '0.85em';
                    note.style.opacity = '0.7';
                    note.style.fontStyle = 'italic';
                    note.textContent = '...and ' + unindexedInner + ' more items not shown';
                    fileBox.appendChild(note);
                }

                container.appendChild(fileBox);
            }

            const loadMoreBtn = card.querySelector('.load-more-btn');
            if (loadMoreBtn) {
                const remainingFiles = groups.length - visibleFiles;
                if (remainingFiles > 0) {
                    loadMoreBtn.textContent = 'Show more (' + remainingFiles + ' files remaining)';
                    loadMoreBtn.style.display = '';
                } else {
                    loadMoreBtn.style.display = 'none';
                }
            }

            const statusEl = card.querySelector('.rec-window-status');
            if (statusEl) {
                statusEl.textContent = formatWindowStatusText(
                    model.tc,
                    state.matchedItemTotal,
                    visibleFiles,
                    groups.length,
                    isFiltered
                );
            }
        }

        function renderCardFilesWindow(card, model, state, isFiltered) {
            const container = card.querySelector('[data-files-list="true"]');
            if (!container) return;

            card.querySelectorAll('[data-static-truncation="true"]').forEach(el => {
                el.style.display = 'none';
            });

            const files = state.matchedFiles || [];
            const visibleFiles = Math.min(files.length, state.visibleFiles);
            container.textContent = '';
            container.setAttribute('data-visible', String(visibleFiles));

            for (let i = 0; i < visibleFiles; i++) {
                const f = files[i];
                const li = document.createElement('li');
                li.className = 'filterable-item is-match';
                li.setAttribute('data-file', f.uri);
                li.appendChild(createSafeFileLinkElement(f.uri, 0, f.basename));
                container.appendChild(li);
            }

            const loadMoreBtn = card.querySelector('.load-more-btn');
            if (loadMoreBtn) {
                const remainingFiles = files.length - visibleFiles;
                if (remainingFiles > 0) {
                    loadMoreBtn.textContent = 'Show more (' + remainingFiles + ' remaining)';
                    loadMoreBtn.style.display = '';
                } else {
                    loadMoreBtn.style.display = 'none';
                }
            }

            const statusEl = card.querySelector('.rec-window-status');
            if (statusEl) {
                statusEl.textContent = formatWindowStatusText(
                    model.tc,
                    state.matchedItemTotal,
                    visibleFiles,
                    files.length,
                    isFiltered
                );
            }
        }

        function applyFilters() {
            const searchInput = document.getElementById('search-input');
            const query = searchInput ? searchInput.value.toLowerCase().trim() : '';
            const featureFilter = document.getElementById('feature-filter');
            const uri = featureFilter ? featureFilter.value : '';
            const clearSearchBtn = document.getElementById('search-clear-btn');
            const clearAllBtn = document.getElementById('clear-all-filters-btn');
            const isAnyFilterActive = query.length > 0 || uri.length > 0;
            if (clearSearchBtn) { clearSearchBtn.style.display = query.length > 0 ? 'inline-flex' : 'none'; }
            if (clearAllBtn) { clearAllBtn.style.display = isAnyFilterActive ? 'inline-flex' : 'none'; }

            const cards = document.querySelectorAll('.rec-card[data-rec-card="true"]');

            let isTagSearch = query.startsWith('@');
            let tagFiles = [];
            if (isTagSearch) {
                const matchedTag = tagsData.find(t => t.name.toLowerCase() === query);
                if (matchedTag) {
                    tagFiles = matchedTag.files.map(f => f.toLowerCase());
                } else {
                    const partialTags = tagsData.filter(t => t.name.toLowerCase().includes(query));
                    partialTags.forEach(t => {
                        tagFiles.push(...t.files.map(f => f.toLowerCase()));
                    });
                }
            }
            renderTopTags(null);

            const filterKey = query + '\\0' + uri;
            const typeCounts = {};
            let visibleCardCount = 0;

            cards.forEach(card => {
                const titleEl = card.querySelector('.rec-title');
                const explanationEl = card.querySelector('.rec-explanation');
                const title = titleEl && typeof titleEl.textContent === 'string' ? titleEl.textContent.toLowerCase() : '';
                const explanation = explanationEl && typeof explanationEl.textContent === 'string' ? explanationEl.textContent.toLowerCase() : '';
                const cardSearchMatches = !isTagSearch && (title.includes(query) || explanation.includes(query));

                const recIdxAttr = card.getAttribute('data-rec-index');
                const recIdx = recIdxAttr !== null ? parseInt(recIdxAttr, 10) : -1;
                const model = recIndex && Array.isArray(recIndex.r) && recIdx >= 0 ? recIndex.r[recIdx] : null;

                let logicalMatchedItems = 0;

                if (model && model.m === 'items' && Array.isArray(model.g)) {
                    const matchedGroups = [];
                    for (let gi = 0; gi < model.g.length; gi++) {
                        const grp = model.g[gi];
                        const uriIdx = grp[0];
                        const fileTotalCount = grp[1];
                        const items = grp[2] || [];
                        const fileUri = recIndex.u[uriIdx] || '';
                        const fileBase = recIndex.b[uriIdx] || '';
                        const fileUriLower = fileUri.toLowerCase();
                        const fileBaseLower = fileBase.toLowerCase();

                        const uriMatches = !uri || (fileUri === uri);
                        if (!uriMatches) continue;

                        if (isTagSearch) {
                            const tagMatches = fileUriLower.length > 0 && tagFiles.some(tf => fileUriLower.includes(tf));
                            if (tagMatches) {
                                matchedGroups.push({
                                    uri: fileUri,
                                    basename: fileBase,
                                    matchedCount: fileTotalCount,
                                    items
                                });
                                logicalMatchedItems += fileTotalCount;
                            }
                        } else if (query.length === 0 || cardSearchMatches || fileUriLower.includes(query) || fileBaseLower.includes(query)) {
                            matchedGroups.push({
                                uri: fileUri,
                                basename: fileBase,
                                matchedCount: fileTotalCount,
                                items
                            });
                            logicalMatchedItems += fileTotalCount;
                        } else {
                            const matchedItems = [];
                            for (let ii = 0; ii < items.length; ii++) {
                                const it = items[ii];
                                const labelLower = typeof it[1] === 'string' ? it[1].toLowerCase() : '';
                                const descLower = typeof it[2] === 'string' ? it[2].toLowerCase() : '';
                                let itemMatch = labelLower.includes(query) || descLower.includes(query);
                                if (!itemMatch && Array.isArray(it[3])) {
                                    for (let si = 0; si < it[3].length; si++) {
                                        const sub = it[3][si];
                                        const subLabelLower = typeof sub[1] === 'string' ? sub[1].toLowerCase() : '';
                                        const subBaseLower = typeof sub[2] === 'number' ? String(recIndex.b[sub[2]] || '').toLowerCase() : '';
                                        if (subLabelLower.includes(query) || subBaseLower.includes(query)) {
                                            itemMatch = true;
                                            break;
                                        }
                                    }
                                }
                                if (itemMatch) {
                                    matchedItems.push(it);
                                }
                            }
                            if (matchedItems.length > 0) {
                                matchedGroups.push({
                                    uri: fileUri,
                                    basename: fileBase,
                                    matchedCount: matchedItems.length,
                                    items: matchedItems
                                });
                                logicalMatchedItems += matchedItems.length;
                            }
                        }
                    }

                    const prevState = cardPagingState[recIdx];
                    const resetPaging = !prevState || prevState.lastFilterKey !== filterKey;
                    const state = {
                        lastFilterKey: filterKey,
                        visibleFiles: resetPaging ? FILE_PAGE_STEP : prevState.visibleFiles,
                        visibleItemsByUri: resetPaging ? {} : prevState.visibleItemsByUri,
                        matchedGroups,
                        matchedItemTotal: logicalMatchedItems,
                        isFiltered: isAnyFilterActive
                    };
                    cardPagingState[recIdx] = state;

                    card.style.display = logicalMatchedItems > 0 ? '' : 'none';
                    renderCardItemsWindow(card, model, state, isAnyFilterActive);

                    const details = card.querySelector('.rec-affected details');
                    if (details && isAnyFilterActive && matchedGroups.length > 0) {
                        details.open = true;
                    }
                } else if (model && model.m === 'files' && Array.isArray(model.f)) {
                    const matchedFiles = [];
                    for (let fi = 0; fi < model.f.length; fi++) {
                        const uriIdx = model.f[fi];
                        const fileUri = recIndex.u[uriIdx] || '';
                        const fileBase = recIndex.b[uriIdx] || '';
                        const fileUriLower = fileUri.toLowerCase();
                        const fileBaseLower = fileBase.toLowerCase();

                        const uriMatches = !uri || (fileUri === uri);
                        if (!uriMatches) continue;

                        let searchMatches = false;
                        if (isTagSearch) {
                            searchMatches = fileUriLower.length > 0 && tagFiles.some(tf => fileUriLower.includes(tf));
                        } else {
                            searchMatches = query.length === 0 || cardSearchMatches || fileUriLower.includes(query) || fileBaseLower.includes(query);
                        }
                        if (searchMatches) {
                            matchedFiles.push({ uri: fileUri, basename: fileBase });
                        }
                    }
                    logicalMatchedItems = matchedFiles.length;

                    const prevState = cardPagingState[recIdx];
                    const resetPaging = !prevState || prevState.lastFilterKey !== filterKey;
                    const state = {
                        lastFilterKey: filterKey,
                        visibleFiles: resetPaging ? FILE_PAGE_STEP : prevState.visibleFiles,
                        visibleItemsByUri: {},
                        matchedFiles,
                        matchedItemTotal: logicalMatchedItems,
                        isFiltered: isAnyFilterActive
                    };
                    cardPagingState[recIdx] = state;

                    card.style.display = logicalMatchedItems > 0 ? '' : 'none';
                    renderCardFilesWindow(card, model, state, isAnyFilterActive);

                    const details = card.querySelector('.rec-affected details');
                    if (details && isAnyFilterActive && matchedFiles.length > 0) {
                        details.open = true;
                    }
                } else {
                    const matches = !uri && (query.length === 0 || cardSearchMatches);
                    card.style.display = matches ? '' : 'none';
                    logicalMatchedItems = matches ? (model ? model.tc : 1) : 0;
                }

                const summaryCount = card.querySelector('.summary-count');
                if (summaryCount) {
                    summaryCount.textContent = String(logicalMatchedItems);
                }

                if (card.style.display !== 'none') {
                    visibleCardCount++;
                    const cardType = card.getAttribute('data-type');
                    if (cardType) {
                        typeCounts[cardType] = (typeCounts[cardType] || 0) + logicalMatchedItems;
                    }
                }
            });

            const apHeader = document.getElementById('antipatterns-header');
            if (apHeader) {
                const totalRecommendations = typeof DASHBOARD_RECOMMENDATION_COUNT === 'number'
                    ? DASHBOARD_RECOMMENDATION_COUNT
                    : cards.length;
                const isAnyFilter = totalRecommendations > 0 && isAnyFilterActive;
                apHeader.textContent = isAnyFilter
                    ? ('Actionable Anti-patterns (' + visibleCardCount + ' of ' + totalRecommendations + ')')
                    : ('Actionable Anti-patterns (' + totalRecommendations + ')');
            }
            const emptyFilterEl = document.getElementById('rec-empty-filter-state');
            if (emptyFilterEl) {
                emptyFilterEl.style.display = (cards.length > 0 && visibleCardCount === 0) ? '' : 'none';
            }

            document.querySelectorAll('.anti-pattern-badge').forEach(badge => {
                const type = badge.getAttribute('data-type');
                const countSpan = badge.querySelector('.badge-count');
                if (type && countSpan) {
                    const newCount = typeCounts[type] || 0;
                    countSpan.textContent = String(newCount);
                    const isPressed = query.length > 0 && query === type.toLowerCase();
                    badge.setAttribute('aria-pressed', isPressed ? 'true' : 'false');
                    if (newCount === 0 && !isPressed) {
                        badge.style.display = 'none';
                    } else {
                        badge.style.display = 'inline-flex';
                    }
                }
            });
        }

        function filterFeatures(uri) { applyFilters(); }

        const tagsData = ${safeJsonForInlineScript(metrics.tagFrequencies.slice(0, 200))};

        function renderTopTags(fileFilter) {
            const container = document.getElementById('tags-leaderboard-container');
            if (!container) return;

            let filteredTags = Array.isArray(tagsData) ? tagsData : [];
            if (fileFilter && fileFilter.length > 0) {
                const lowerFilter = fileFilter.toLowerCase();
                filteredTags = filteredTags.filter(t => Array.isArray(t.files) && t.files.some(f => String(f).toLowerCase().includes(lowerFilter)));
            }

            filteredTags = [...filteredTags]
                .sort((a, b) => (Number(b.count) || 0) - (Number(a.count) || 0))
                .slice(0, 10);

            container.textContent = '';

            if (filteredTags.length === 0) {
                const empty = document.createElement('div');
                empty.className = 'empty-state';
                const emoji = document.createElement('span');
                emoji.className = 'emoji';
                emoji.textContent = '🎉';
                const label = document.createElement('span');
                label.textContent = 'No tags match.';
                empty.appendChild(emoji);
                empty.appendChild(label);
                container.appendChild(empty);
                return;
            }

            const max = Math.max(...filteredTags.map(t => (typeof t.count === 'number' && Number.isFinite(t.count) ? t.count : 0)), 1);

            filteredTags.forEach((t, i) => {
                const safeCount = typeof t.count === 'number' && Number.isFinite(t.count) && t.count >= 0 ? Math.floor(t.count) : 0;
                const barWidth = Math.max(0, Math.min(100, (safeCount / max) * 100));
                const tagNameStr = t && t.name !== undefined && t.name !== null ? String(t.name) : '';

                const item = document.createElement('button');
                item.className = 'leaderboard-item leaderboard-item-btn';
                if (typeof item.setAttribute === 'function') {
                    item.setAttribute('type', 'button');
                    item.setAttribute('data-action', 'filter-tag');
                    item.setAttribute('data-tag', tagNameStr);
                    item.setAttribute('title', 'Filter anti-patterns by ' + tagNameStr);
                }

                const rankEl = document.createElement('div');
                rankEl.className = 'leaderboard-rank';
                rankEl.textContent = (i + 1) + '.';

                const contentEl = document.createElement('div');
                contentEl.className = 'leaderboard-content';

                const rowEl = document.createElement('div');
                rowEl.style.display = 'flex';
                rowEl.style.justifyContent = 'space-between';
                rowEl.style.alignItems = 'center';
                rowEl.style.marginBottom = '4px';
                rowEl.style.gap = '8px';

                const nameEl = document.createElement('span');
                nameEl.style.flex = '1';
                nameEl.style.minWidth = '0';
                nameEl.style.whiteSpace = 'nowrap';
                nameEl.style.overflow = 'hidden';
                nameEl.style.textOverflow = 'ellipsis';
                nameEl.style.fontWeight = '500';
                nameEl.textContent = tagNameStr;

                const countEl = document.createElement('span');
                countEl.className = 'badge';
                countEl.style.flexShrink = '0';
                countEl.style.whiteSpace = 'nowrap';
                countEl.style.background = 'transparent';
                countEl.style.color = 'inherit';
                countEl.style.border = 'none';
                countEl.style.padding = '0';
                countEl.textContent = safeCount + ' usages';

                rowEl.appendChild(nameEl);
                rowEl.appendChild(countEl);

                const barEl = document.createElement('div');
                barEl.className = 'leaderboard-bar';
                barEl.style.width = barWidth + '%';
                barEl.style.background = 'var(--gpt-status-passed)';

                contentEl.appendChild(rowEl);
                contentEl.appendChild(barEl);
                item.appendChild(rankEl);
                item.appendChild(contentEl);
                container.appendChild(item);
            });
        }

        function filterByTag(tagName) {
            const normalizedTag = tagName.startsWith('@') ? tagName : ('@' + tagName);
            const actionableCards = document.querySelectorAll('.rec-card[data-rec-card="true"]');
            const input = document.getElementById('search-input');
            if (!input || actionableCards.length === 0) {
                announceDashboardStatus('No active anti-patterns to filter by ' + normalizedTag);
                return;
            }
            input.value = (input.value.trim().toLowerCase() === normalizedTag.toLowerCase()) ? '' : normalizedTag;
            applyFilters();
            persistDashboardViewState();
            announceDashboardStatus(input.value ? ('Filtered anti-patterns by ' + normalizedTag) : 'Cleared tag filter');
            const apHeader = document.getElementById('antipatterns-header');
            if (apHeader && typeof apHeader.scrollIntoView === 'function') {
                apHeader.scrollIntoView({ behavior: getDashboardScrollBehavior(), block: 'start' });
            }
        }
        function clearAllDashboardFilters() {
            const searchInput = document.getElementById('search-input');
            const featureFilter = document.getElementById('feature-filter');
            if (searchInput) { searchInput.value = ''; }
            if (featureFilter) { featureFilter.value = ''; }
            applyFilters();
            persistDashboardViewState();
            announceDashboardStatus('Cleared all dashboard filters');
            if (searchInput && typeof searchInput.focus === 'function') {
                const container = searchInput.closest ? searchInput.closest('.search-container') : null;
                if (!container || container.style.display !== 'none') {
                    searchInput.focus();
                    return;
                }
            }
            const mainEl = document.getElementById('dashboard-main');
            if (mainEl && typeof mainEl.focus === 'function') {
                mainEl.focus();
            }
        }
        function showMoreItems(btn) {
            const card = btn && btn.closest ? btn.closest('.rec-card[data-rec-card="true"]') : null;
            const recIdxAttr = (btn && btn.getAttribute && btn.getAttribute('data-rec-index')) || (card && card.getAttribute('data-rec-index'));
            const recIdx = recIdxAttr !== null && recIdxAttr !== undefined ? parseInt(recIdxAttr, 10) : -1;
            const model = recIndex && Array.isArray(recIndex.r) && recIdx >= 0 ? recIndex.r[recIdx] : null;
            const state = recIdx >= 0 ? cardPagingState[recIdx] : null;
            if (card && model && state) {
                state.visibleFiles += FILE_PAGE_STEP;
                if (model.m === 'items') {
                    renderCardItemsWindow(card, model, state, Boolean(state.isFiltered));
                } else if (model.m === 'files') {
                    renderCardFilesWindow(card, model, state, Boolean(state.isFiltered));
                }
                return;
            }
        }

        function showMoreInnerItems(btn) {
            const card = btn && btn.closest ? btn.closest('.rec-card[data-rec-card="true"]') : null;
            const recIdxAttr = (btn && btn.getAttribute && btn.getAttribute('data-rec-index')) || (card && card.getAttribute('data-rec-index'));
            const fileUri = btn && btn.getAttribute ? btn.getAttribute('data-file') : null;
            const recIdx = recIdxAttr !== null && recIdxAttr !== undefined ? parseInt(recIdxAttr, 10) : -1;
            const model = recIndex && Array.isArray(recIndex.r) && recIdx >= 0 ? recIndex.r[recIdx] : null;
            const state = recIdx >= 0 ? cardPagingState[recIdx] : null;
            if (card && model && state && fileUri !== null && model.m === 'items') {
                const current = state.visibleItemsByUri[fileUri] || ITEM_PAGE_STEP;
                state.visibleItemsByUri[fileUri] = current + ITEM_PAGE_STEP;
                renderCardItemsWindow(card, model, state, Boolean(state.isFiltered));
                return;
            }
        }

        function filterByType(type, el) {
            const searchInput = document.getElementById('search-input');
            if (!searchInput) return;

            const searchContainer = document.getElementById('antipatterns-header') || document.querySelector('.search-container');
            const scrollBefore = searchContainer ? searchContainer.getBoundingClientRect().top : 0;

            if (searchInput.value === type) {
                searchInput.value = '';
                applyFilters();
                el.setAttribute('aria-pressed', 'false');
                announceDashboardStatus('Cleared anti-pattern filter');
            } else {
                searchInput.value = type;
                applyFilters();
                document.querySelectorAll('.anti-pattern-badge').forEach(b => {
                    b.setAttribute('aria-pressed', 'false');
                });
                el.setAttribute('aria-pressed', 'true');
                announceDashboardStatus('Filtered by ' + type);
            }

            if (searchContainer) {
                const scrollAfter = searchContainer.getBoundingClientRect().top;
                window.scrollBy(0, scrollAfter - scrollBefore);
            }
            persistDashboardViewState();
        }

        function filterDashboard(query) { applyFilters(); }
        // Initial render & idempotent CSP-safe delegated event listeners
        let dashboardInitialized = false;
        function initDashboard() {
            if (dashboardInitialized) return;
            dashboardInitialized = true;

            renderTopTags('');

            const searchInput = document.getElementById('search-input');
            if (searchInput) {
                searchInput.addEventListener('input', (e) => filterDashboard(e.target.value));
            }
            const featureFilter = document.getElementById('feature-filter');
            if (featureFilter) {
                featureFilter.addEventListener('change', (e) => filterFeatures(e.target.value));
            }

            document.querySelectorAll('.metric-header').forEach(el => {
                el.addEventListener('click', function() {
                    const panel = this.closest('.metric-panel');
                    if (panel) {
                        panel.classList.toggle('expanded');
                        const isExpanded = panel.classList.contains('expanded');
                        this.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
                        if (typeof persistDashboardViewState === 'function') {
                            persistDashboardViewState();
                        }
                        if (isExpanded) {
                            const delay = getDashboardScrollBehavior() === 'auto' ? 0 : 400;
                            setTimeout(() => {
                                panel.scrollIntoView({ behavior: getDashboardScrollBehavior(), block: 'nearest' });
                            }, delay);
                        }
                    }
                });
            });

            document.querySelectorAll('details').forEach(el => {
                el.addEventListener('toggle', function() {
                    if (this.open) {
                        setTimeout(() => {
                            this.scrollIntoView({ behavior: getDashboardScrollBehavior(), block: 'nearest' });
                        }, 50);
                    }
                });
            });

            document.addEventListener('keydown', (e) => {
                if (!searchInput) return;
                const activeTag = document.activeElement && document.activeElement.tagName
                    ? document.activeElement.tagName.toLowerCase()
                    : '';
                const isTyping = activeTag === 'input' || activeTag === 'textarea' || activeTag === 'select';
                if (e.key === '/' && !isTyping && !e.ctrlKey && !e.metaKey && !e.altKey) {
                    const container = searchInput.closest('.search-container');
                    if (container && container.style.display === 'none') return;
                    e.preventDefault();
                    searchInput.focus();
                    if (typeof searchInput.select === 'function') { searchInput.select(); }
                } else if (e.key === 'Escape' && document.activeElement === searchInput && searchInput.value.length > 0) {
                    e.preventDefault();
                    searchInput.value = '';
                    applyFilters();
                    persistDashboardViewState();
                }
            });

            document.addEventListener('click', (e) => {
                const target = e.target && e.target.closest ? e.target.closest('[data-action]') : null;
                if (!target) return;

                const action = target.getAttribute('data-action');
                if (action === 'open-file') {
                    e.preventDefault();
                    const uri = target.getAttribute('data-uri') || '';
                    const line = parseInt(target.getAttribute('data-line') || '0', 10);
                    openFile(uri, isNaN(line) ? 0 : line);
                } else if (action === 'refresh') {
                    e.preventDefault();
                    refreshDashboard();
                } else if (action === 'filter-type') {
                    e.preventDefault();
                    const type = target.getAttribute('data-type') || '';
                    filterByType(type, target);
                } else if (action === 'filter-tag') {
                    e.preventDefault();
                    const tag = target.getAttribute('data-tag') || '';
                    if (tag) { filterByTag(tag); }
                } else if (action === 'clear-search') {
                    e.preventDefault();
                    const searchInput = document.getElementById('search-input');
                    if (searchInput) {
                        searchInput.value = '';
                        searchInput.focus();
                    }
                    applyFilters();
                    persistDashboardViewState();
                } else if (action === 'clear-filters') {
                    e.preventDefault();
                    clearAllDashboardFilters();
                } else if (action === 'auto-fix') {
                    e.preventDefault();
                    const ruleId = target.getAttribute('data-rule-id') || '';
                    const uri = target.getAttribute('data-uri') || undefined;
                    const lineAttr = target.getAttribute('data-line');
                    const line = lineAttr !== null ? parseInt(lineAttr, 10) : undefined;
                    autoFix(ruleId, uri, line);
                } else if (action === 'show-more-inner') {
                    e.preventDefault();
                    showMoreInnerItems(target);
                } else if (action === 'show-more') {
                    e.preventDefault();
                    showMoreItems(target);
                }
            });
        }

        if (document.readyState === 'loading') {
            document.addEventListener('DOMContentLoaded', initDashboard);
        } else {
            initDashboard();
        }
    </script>
</head>
<body>
    <a href="#dashboard-main" class="gpt-skip-link">Skip to main content</a>
    <div id="dashboard-live-region" class="gpt-sr-only" role="status" aria-live="polite" aria-atomic="true"></div>
    <header class="header">
        <h1>Gherkin Health</h1>
        <div class="header-controls">
            ${metrics.frameworkSummary && metrics.frameworkSummary.frameworksDetected.length > 0
                ? `<span class="badge" title="Detected BDD framework(s) in workspace" aria-label="${escapeHtmlAttribute(`Detected BDD frameworks: ${metrics.frameworkSummary.frameworksDetected.join(', ')}`)}">${escapeHtml(metrics.frameworkSummary.frameworksDetected.join(' + '))}</span>`
                : ''}
            ${metrics.frameworkSummary?.staticCompleteness === 'partial'
                ? `<span class="badge badge-suppressed" tabindex="0" role="status" style="cursor: help;" title="${escapeHtmlAttribute(`Static analysis is partial (${metrics.frameworkSummary.uncertainties.length} uncertainty notice(s), ${metrics.frameworkSummary.uncertainStepCount} uncertain step(s))`)}" aria-label="${escapeHtmlAttribute(`Partial static analysis: ${metrics.frameworkSummary.uncertainties.length} uncertainty notice(s), ${metrics.frameworkSummary.uncertainStepCount} uncertain step(s)`)}">Partial Static Analysis (${sanitizeNonNegativeInt(metrics.frameworkSummary.uncertainties.length)})</span>`
                : ''}
            ${suppressedCount > 0
                ? (options?.suppressionsLinks && options.suppressionsLinks.length > 1
                    ? options.suppressionsLinks
                        .filter(link => link.count > 0)
                        .map(link => isAllowedOpenFileUri(link.uri)
                            ? `<button type="button" class="badge badge-suppressed" data-action="open-file" data-uri="${escapeHtmlAttribute(link.uri)}" data-line="0" title="${escapeHtmlAttribute(`Open ${link.folderName}/.gherkin-pt-suppressions.json`)}">🛡️ ${escapeHtml(link.folderName)}: ${sanitizeNonNegativeInt(link.count, 0)} Suppressed</button>`
                            : `<span class="badge badge-suppressed" style="cursor: help;" title="${escapeHtmlAttribute(`See ${link.folderName}/.gherkin-pt-suppressions.json for details`)}">🛡️ ${escapeHtml(link.folderName)}: ${sanitizeNonNegativeInt(link.count, 0)} Suppressed</span>`)
                        .join('')
                    : (options?.suppressionsUri && isAllowedOpenFileUri(options.suppressionsUri)
                        ? `<button type="button" class="badge badge-suppressed" data-action="open-file" data-uri="${escapeHtmlAttribute(options.suppressionsUri)}" data-line="0" title="Open .gherkin-pt-suppressions.json">🛡️ ${suppressedCount} Suppressed</button>`
                        : `<span class="badge badge-suppressed" style="cursor: help;" title="See .gherkin-pt-suppressions.json for details">🛡️ ${suppressedCount} Suppressed</span>`))
                : ''}
            <button type="button" data-action="refresh" class="refresh-btn" title="Refresh Dashboard" aria-label="Refresh Dashboard">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.59-9.21l5.67-5.67"/>
                </svg>
            </button>
            <span class="badge" style="font-size: 14px; padding: 6px 14px;">v${escapeHtml(version)}</span>
        </div>
    </header>

    <main id="dashboard-main" tabindex="-1">
    <div class="hide-on-search">
        <div class="scores-grid">
        <div class="score-card premium-card health">
            <div class="score-label">Health Balance</div>
            <div class="score-value">
                ${metrics.scores.health}%
            </div>
            ${renderDelta(metrics.scores.health, prevSnapshot?.health, prevSnapshot?.timestamp)}
            <details class="score-details">
                <summary>View Formula</summary>
                <div class="score-details-body">
                    <div>60% Maintainability: <strong>${metrics.scores.maintainability}%</strong></div>
                    <div>40% Simplicity: <strong>${100 - metrics.scores.complexity}%</strong></div>
                </div>
            </details>
        </div>
        <div class="score-card premium-card maintain">
            <div class="score-label">Maintainability</div>
            <div class="score-value">
                ${metrics.scores.maintainability}%
            </div>
            ${renderDelta(metrics.scores.maintainability, prevSnapshot?.maintainability, prevSnapshot?.timestamp)}
            <details class="score-details">
                <summary>View Penalties</summary>
                <div class="score-details-body">
                    ${metrics.scores.maintainabilityPenalties.unused > 0 ? `<div>- Unused Steps: <strong>-${metrics.scores.maintainabilityPenalties.unused}</strong></div>` : ''}
                    ${metrics.scores.maintainabilityPenalties.duplicate > 0 ? `<div>- Duplicate Steps: <strong>-${metrics.scores.maintainabilityPenalties.duplicate}</strong></div>` : ''}
                    ${metrics.scores.maintainabilityPenalties.undefined > 0 ? `<div>- Undefined Steps: <strong>-${metrics.scores.maintainabilityPenalties.undefined}</strong></div>` : ''}
                    ${metrics.scores.maintainability === 100 ? `<div class="status-perfect">Perfect Maintainability</div>` : ''}
                </div>
            </details>
        </div>
        <div class="score-card premium-card complex">
            <div class="score-label">Complexity</div>
            <div class="score-value">
                ${metrics.scores.complexity}%
            </div>
            ${renderDelta(metrics.scores.complexity, prevSnapshot?.complexity, prevSnapshot?.timestamp, true)}
            <details class="score-details">
                <summary>View Contributors</summary>
                <div class="score-details-body">
                    ${metrics.scores.complexityPenalties.scenarioLength > 0 ? `<div>+ Avg Scenario Length: <strong>+${metrics.scores.complexityPenalties.scenarioLength}</strong></div>` : ''}
                    ${metrics.scores.complexityPenalties.largestScenario > 0 ? `<div>+ Largest Scenario: <strong>+${metrics.scores.complexityPenalties.largestScenario}</strong></div>` : ''}
                    ${metrics.scores.complexityPenalties.backgroundLength > 0 ? `<div>+ Avg Background: <strong>+${metrics.scores.complexityPenalties.backgroundLength}</strong></div>` : ''}
                    ${metrics.scores.complexityPenalties.largestFeature > 0 ? `<div>+ Largest Feature: <strong>+${metrics.scores.complexityPenalties.largestFeature}</strong></div>` : ''}
                    ${metrics.scores.complexity === 0 ? `<div class="status-perfect">Perfectly Simple</div>` : ''}
                </div>
            </details>
        </div>
    </div>

    <div class="bento-grid" aria-label="Workspace overview stats">
        <div class="bento-card">
            <div class="bento-value">${metrics.totalFeatures}</div>
            <div class="bento-label">Features</div>
            <div class="bento-icon" aria-hidden="true">📚</div>
        </div>
        <div class="bento-card">
            <div class="bento-value">${metrics.totalScenarios}</div>
            <div class="bento-label">Scenarios</div>
            <div class="bento-icon" aria-hidden="true">🎬</div>
        </div>
        <div class="bento-card">
            <div class="bento-value">${metrics.totalSteps}</div>
            <div class="bento-label">Total Steps</div>
            <div class="bento-icon" aria-hidden="true">👣</div>
        </div>
        <div class="bento-card">
            <div class="bento-value">${metrics.stepAnalysis.totalStepDefs}</div>
            <div class="bento-label">Step Definitions</div>
            <div class="bento-icon" aria-hidden="true">🧩</div>
        </div>
        <div class="bento-card">
            <div class="bento-value">${metrics.averageScenarioLength.toFixed(1)}</div>
            <div class="bento-label">Avg. Scenario Length</div>
            <div class="bento-icon" aria-hidden="true">📏</div>
        </div>
        <div class="bento-card">
            <div class="bento-value">${metrics.totalTags}</div>
            <div class="bento-label">Tags Used</div>
            <div class="bento-icon" aria-hidden="true">🏷️</div>
        </div>
    </div>

    ${snapshots.length > 1 ? `
    <h2 class="section-title">Historical Trends</h2>
    <div class="premium-card trends-chart-card">
        <div class="trends-chart-wrap">
            <canvas id="trendsChart" width="1000" height="250" role="img" aria-label="Historical quality trends chart"></canvas>
        </div>
    </div>
    ` : ''}

    </div> <!-- end hide-on-search -->
    ${recommendations.length > 0 ? `
    <h2 class="section-title" id="antipatterns-header">Actionable Anti-patterns</h2>
    <p class="antipatterns-subtitle">Prioritized anti-patterns affecting the health, maintenance, and reliability of your Gherkin tests.</p>

    <div class="search-container" role="search">
        <div class="search-input-wrap">
            <input type="text" id="search-input" class="spotlight-search" aria-label="Search features, files, or anti-patterns" placeholder="🔍 Search features, files, @tags, or anti-patterns...">
            <button type="button" id="search-clear-btn" class="search-clear-btn" data-action="clear-search" aria-label="Clear search" title="Clear search" style="display: none;">×</button>
        </div>
        ${uniqueFiles.length > 0 ? `
        <div class="filter-file-wrap">
            <label for="feature-filter" style="font-weight: 600; font-size: 0.9rem; white-space: nowrap;">File:</label>
            <select id="feature-filter" class="filter-file-select">
                <option value="">All Files (${uniqueFiles.length})</option>
                ${uniqueFiles.map(f => `<option value="${escapeHtml(f.uri)}">${escapeHtml(f.basename)}</option>`).join('')}
            </select>
        </div>
        ` : ''}
        <button type="button" id="clear-all-filters-btn" class="filter-reset-btn" data-action="clear-filters" style="display: none;">Clear Filters</button>
    </div>

    <div class="antipatterns-badge-bar">
        ${(() => {
            const aggregated: Record<string, number> = {};
            recommendations.forEach(r => {
                const type = r.title.includes(':') ? r.title.split(':')[0].trim() : r.title;
                const count = (r.affectedItems && r.affectedItems.length) || (r.affectedFiles && r.affectedFiles.length) || 1;
                aggregated[type] = (aggregated[type] || 0) + count;
            });
            const emojis: Record<string, string> = {
                'Undefined Steps': '🔴',
                'Oversized Scenario': '🐘',
                'Oversized Feature': '📚',
                'Duplicated Steps': '👯',
                'Unused Steps': '👻',
                'Ambiguous Steps': '🤷',
                'Excessive Tags on Feature': '🏷️',
                'Excessive Tags on Scenario': '🏷️',
                'Low Maintainability Score': '📉',
                'Inconsistent Formatting': '🧹'
            };
            return Object.entries(aggregated).map(([type, count]) => {
                const emoji = emojis[type] || '⚠️';
                return `<button type="button" class="anti-pattern-badge" aria-pressed="false" data-action="filter-type" data-type="${escapeHtmlAttribute(type)}">
                    <span aria-hidden="true">${emoji}</span> <span class="badge-count">${count}</span> ${escapeHtml(type)}
                </button>`;
            }).join('');
        })()}
    </div>

    <div class="rec-grid">
        ${recommendations.map((rec, recIdx) => {
            const type = rec.title.includes(':') ? rec.title.split(':')[0].trim() : rec.title;
            const severityToken = sanitizeCssClassToken(rec.severity, 'info');
            const severitySymbol = severityToken === 'error' ? '✗' : (severityToken === 'warning' ? '⚠' : 'ℹ');
            return `
            <div class="premium-card rec-card" data-rec-card="true" data-rec-index="${recIdx}" data-type="${escapeHtmlAttribute(type)}">
                <div class="rec-header">
                    <h3 class="rec-title">${escapeHtml(rec.title)}</h3>
                    <span class="severity-badge severity-${severityToken}" aria-label="Severity: ${escapeHtmlAttribute(String(rec.severity ?? 'info'))}"><span aria-hidden="true">${severitySymbol}</span><span>${escapeHtml(String(rec.severity ?? ''))}</span></span>
                </div>
                <p class="rec-explanation">${escapeHtml(rec.explanation)}</p>
                <div class="rec-fix">
                    <strong>Suggested Fix:</strong> ${escapeHtml(rec.suggestedFix)}
                    ${rec.id === 'undefined-steps' ? `
                    <div style="margin-top: 12px;">
                        <button type="button" data-action="auto-fix" data-rule-id="${escapeHtmlAttribute(rec.id)}" style="background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 12px; border-radius: 4px; cursor: pointer; font-family: var(--vscode-font-family); font-weight: 600; display: inline-flex; align-items: center; gap: 6px;">
                            <span style="font-size: 14px;">🛠️</span> Fix all automatically
                        </button>
                    </div>
                    ` : ''}
                </div>
                ${rec.affectedItems && rec.affectedItems.length > 0 ? `
                <div class="rec-affected">
                    <strong>Affected Items:</strong>
                    <details>
                        <summary class="rec-summary">Show all <span class="summary-count">${rec.affectedItems.length}</span> items</summary>
                        ${(() => {
                            const grouped: Record<string, any[]> = {};
                            rec.affectedItems.forEach(item => {
                                if (!grouped[item.uri]) grouped[item.uri] = [];
                                grouped[item.uri].push(item);
                            });
                            const MAX_FILES = 30;
                            const MAX_ITEMS = 50;
                            const fileUris = Object.keys(grouped);
                            const renderedFiles = fileUris.slice(0, MAX_FILES);
                            return `
                            <div class="rec-window-status" style="font-size: 0.85em; opacity: 0.8; margin-top: 8px;">${rec.affectedItems.length} total | Showing ${renderedFiles.length} of ${fileUris.length} ${fileUris.length === 1 ? 'file' : 'files'}${fileUris.length > MAX_FILES ? ` (${fileUris.length - MAX_FILES} more files not shown)` : ''}</div>
                            <div data-visible="10" data-items-list="true" data-rec-index="${recIdx}" style="margin-top: 12px;">
                                ${renderedFiles.map((uri, i) => {
                                    const items = grouped[uri];
                                    const renderedItems = items.slice(0, MAX_ITEMS);
                                    return `
                                    <div data-file="${escapeHtmlAttribute(uri)}" class="filterable-item" style="${i >= 10 ? 'display: none;' : ''} margin-bottom: 12px; background: rgba(128,128,128,0.04); border: 1px solid var(--glass-border); border-radius: 8px; padding: 12px;">
                                        <div style="font-weight: 600; margin-bottom: 8px; display: flex; align-items: center; justify-content: space-between;">
                                            <div>
                                                <span style="opacity: 0.8; margin-right: 6px;">📁</span>
                                                ${renderLink(uri, 0, uri.split('/').pop() || uri)}
                                            </div>
                                            <span class="badge">${items.length} ${items.length === 1 ? 'item' : 'items'}</span>
                                        </div>
                                        <div class="inner-items-container" data-visible="10" style="padding-left: 6px; display: flex; flex-direction: column; gap: 4px;">
                                            ${renderedItems.map((item: any, j: number) => {
                                                const itemLine = sanitizeNonNegativeInt(item.line, 0);
                                                return `
                                                <div class="inner-item" style="display: ${j >= 10 ? 'none' : 'flex'}; gap: 8px; font-size: 0.92em; align-items: flex-start;">
                                                    <span style="font-variant-numeric: tabular-nums; min-width: 34px; flex-shrink: 0;">${renderLink(uri, itemLine, `L${itemLine}`)}</span>
                                                    <span style="flex-grow: 1; font-family: var(--vscode-editor-font-family);">
                                                        ${escapeHtml(item.label)}
                                                        ${item.description ? `<div style="font-size: 0.9em; opacity: 0.8; margin-top: 6px; margin-bottom: 4px; padding-left: 8px; border-left: 2px solid var(--vscode-focusBorder); line-height: 1.4;">${escapeHtml(item.description).replace(/\\n/g, '<br>')}
                                                            ${item.subItems && item.subItems.length > 0 ? `
                                                                <div style="margin-top: 6px; display: flex; flex-direction: column; gap: 4px;">
                                                                    ${item.subItems.map((sub: any) => {
                                                                        const subLine = sanitizeNonNegativeInt(sub.line, 0);
                                                                        return `
                                                                        <div style="display: flex; gap: 8px; font-size: 1em; align-items: center; width: 100%;">
                                                                            <span style="color: var(--vscode-descriptionForeground); font-variant-numeric: tabular-nums; opacity: 0.8; min-width: 30px;">L${subLine}</span>
                                                                            <span style="flex-grow: 1; font-family: var(--vscode-editor-font-family);">${escapeHtml(sub.label)} <span style="opacity: 0.6; font-size: 0.9em;">(${escapeHtml(String(sub.uri ?? '').split('/').pop() || String(sub.uri ?? ''))})</span></span>
                                                                            ${renderOpenFileIconLink(sub.uri, subLine, '0.5')}
                                                                        </div>
                                                                        `;
                                                                    }).join('')}
                                                                </div>
                                                            ` : ''}
                                                        </div>` : ''}
                                                    </span>
                                                    ${rec.id === 'undefined-steps' ? renderAutoFixIconLink(rec.id, uri, itemLine) : ''}
                                                    ${renderOpenFileIconLink(uri, itemLine, '0.7')}
                                                </div>
                                                `;
                                            }).join('')}
                                        </div>
                                        ${renderedItems.length > 10 ? `<button type="button" class="load-more-inner-btn" data-action="show-more-inner" data-rec-index="${recIdx}" data-file="${escapeHtmlAttribute(uri)}" style="margin-top: 8px; margin-left: 28px; background: transparent; border: 1px solid var(--glass-border); color: var(--vscode-textLink-foreground); cursor: pointer; padding: 4px 10px; border-radius: 12px; font-size: 0.85em; font-weight: 500;">Show more (${renderedItems.length - 10} hidden)</button>` : ''}
                                        ${items.length > MAX_ITEMS ? `<div data-static-truncation="true" style="margin-top: 8px; margin-left: 28px; font-size: 0.85em; opacity: 0.7; font-style: italic;">...and ${items.length - MAX_ITEMS} more items not shown</div>` : ''}
                                    </div>
                                    `;
                                }).join('')}
                            </div>
                            <button type="button" class="load-more-btn" data-action="show-more" data-rec-index="${recIdx}" style="${fileUris.length > 10 ? '' : 'display: none;'}">Show more (${Math.max(0, fileUris.length - 10)} files remaining)</button>
                            ${fileUris.length > MAX_FILES ? `<div data-static-truncation="true" style="margin-top: 12px; font-size: 0.9em; opacity: 0.7; font-style: italic;">...and ${fileUris.length - MAX_FILES} more files not shown</div>` : ''}
                            `;
                        })()}
                    </details>
                </div>` : rec.affectedFiles && rec.affectedFiles.length > 0 ? `
                <div class="rec-affected">
                    <strong>Affected Files:</strong>
                    <details>
                        <summary class="rec-summary">Show all <span class="summary-count">${rec.affectedFiles.length}</span> files</summary>
                        ${(() => {
                            const MAX_FILES = 30;
                            const renderedFiles = rec.affectedFiles.slice(0, MAX_FILES);
                            return `<div class="rec-window-status" style="font-size: 0.85em; opacity: 0.8; margin-top: 8px;">${rec.affectedFiles.length} total | Showing ${renderedFiles.length} of ${rec.affectedFiles.length} ${rec.affectedFiles.length === 1 ? 'file' : 'files'}${rec.affectedFiles.length > MAX_FILES ? ` (${rec.affectedFiles.length - MAX_FILES} more files not shown)` : ''}</div>` +
                                `<ul data-visible="10" data-files-list="true" data-rec-index="${recIdx}">` +
                                renderedFiles.map((uri, i) => `
                                    <li data-file="${escapeHtmlAttribute(uri)}" class="filterable-item" style="${i >= 10 ? 'display: none;' : ''}">${renderLink(uri, 0, uri.split('/').pop() || uri)}</li>
                                `).join('') +
                                `</ul>` +
                                `<button type="button" class="load-more-btn" data-action="show-more" data-rec-index="${recIdx}" style="${rec.affectedFiles.length > 10 ? '' : 'display: none;'}">Show more (${Math.max(0, rec.affectedFiles.length - 10)} remaining)</button>` +
                                (rec.affectedFiles.length > MAX_FILES ? `<div data-static-truncation="true" style="margin-top: 12px; font-size: 0.9em; opacity: 0.7; font-style: italic;">...and ${rec.affectedFiles.length - MAX_FILES} more files not shown</div>` : '');
                        })()}
                    </details>
                </div>` : ''}
            </div>
        `;
        }).join('')}
    </div>
    <div id="rec-empty-filter-state" class="premium-card" style="display: none; text-align: center; padding: 32px; margin-bottom: 48px;">
        <div style="font-weight: 600; font-size: 1.05rem; margin-bottom: 6px;">No anti-patterns match the current filter</div>
        <p style="color: var(--vscode-descriptionForeground); margin: 0 0 14px 0;">Try adjusting your search text, tag, or file filter.</p>
        <button type="button" class="filter-reset-btn" data-action="clear-filters">Clear Filters</button>
    </div>
    ` : `
    <h2 class="section-title" id="antipatterns-header">Actionable Anti-patterns (0)</h2>
    <div class="rec-grid">
        <div id="rec-clean-state" class="premium-card rec-clean-state" role="status" aria-labelledby="rec-clean-state-heading">
            ${suppressedCount > 0 ? `
            <span aria-hidden="true" style="font-size: 32px; display: block; margin-bottom: 16px;">🛡️</span>
            <h3 id="rec-clean-state-heading" style="margin: 0 0 8px 0;">All anti-patterns suppressed</h3>
            <p style="color: var(--vscode-descriptionForeground); margin: 0;">No active anti-patterns remain (${suppressedCount} suppressed in .gherkin-pt-suppressions.json).</p>
            ` : `
            <span aria-hidden="true" style="font-size: 32px; display: block; margin-bottom: 16px;">🎉</span>
            <h3 id="rec-clean-state-heading" style="margin: 0 0 8px 0;">Amazing!</h3>
            <p style="color: var(--vscode-descriptionForeground); margin: 0;">Your workspace is perfectly healthy. No anti-patterns found.</p>
            `}
        </div>
    </div>
    `}

    <div class="hide-on-search">
    <h2 class="section-title">Architecture &amp; Size</h2>
    <p style="color: var(--vscode-descriptionForeground); margin-bottom: 20px;">Largest scenarios, features, and most frequent tags across your workspace. Click any tag to filter anti-patterns.</p>
    <div class="metrics-grid">
        <div class="metric-panel">
            <button type="button" class="metric-header" aria-expanded="false" aria-controls="metric-body-scenarios">
                <span class="icon-title"><span aria-hidden="true">🐘</span> <span>Largest Scenarios</span></span>
                <span style="display: flex; align-items: center; gap: 12px;">
                    <span class="badge">Top 10</span>
                    <span class="chevron-icon" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg></span>
                </span>
            </button>
            <div id="metric-body-scenarios" class="metric-body">
                ${(() => {
                    if (!metrics.largestScenarios.length) return '<div class="empty-state"><span class="emoji">🎉</span><span>No scenarios found.</span></div>';
                    const max = Math.max(...metrics.largestScenarios.map(s => s.size), 1);
                    return metrics.largestScenarios.map((s, i) => {
                        const rank = `${i + 1}.`;
                        return `
                        <div class="leaderboard-item">
                            <div class="leaderboard-rank">${rank}</div>
                            <div class="leaderboard-content">
                                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; gap: 8px;">
                                    <span style="flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 500;">
                                        ${renderLink(s.uri, s.line, s.name || 'Unnamed')}
                                    </span>
                                    <span class="badge" style="flex-shrink: 0; white-space: nowrap; background: transparent; color: var(--vscode-foreground); border: none; padding: 0;">${sanitizeNonNegativeInt(s.size, 0)} steps</span>
                                </div>
                                <div class="leaderboard-bar" style="width: ${sanitizeCssPercentage((s.size / max) * 100, 0, 100)}%;"></div>
                            </div>
                        </div>`;
                    }).join('');
                })()}
            </div>
        </div>

        <div class="metric-panel">
            <button type="button" class="metric-header" aria-expanded="false" aria-controls="metric-body-features">
                <span class="icon-title"><span aria-hidden="true">📚</span> <span>Largest Features</span></span>
                <span style="display: flex; align-items: center; gap: 12px;">
                    <span class="badge">Top 10</span>
                    <span class="chevron-icon" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg></span>
                </span>
            </button>
            <div id="metric-body-features" class="metric-body">
                ${(() => {
                    if (!metrics.largestFeatures.length) return '<div class="empty-state"><span class="emoji">🎉</span><span>No features found.</span></div>';
                    const max = Math.max(...metrics.largestFeatures.map(f => f.size), 1);
                    return metrics.largestFeatures.map((f, i) => {
                        const rank = `${i + 1}.`;
                        return `
                        <div class="leaderboard-item">
                            <div class="leaderboard-rank">${rank}</div>
                            <div class="leaderboard-content">
                                <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px; gap: 8px;">
                                    <span style="flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 500;">
                                        ${renderLink(f.uri, 0, f.name || 'Unnamed')}
                                    </span>
                                    <span class="badge" style="flex-shrink: 0; white-space: nowrap; background: transparent; color: var(--vscode-foreground); border: none; padding: 0;">${sanitizeNonNegativeInt(f.size, 0)} steps</span>
                                </div>
                                <div class="leaderboard-bar" style="width: ${sanitizeCssPercentage((f.size / max) * 100, 0, 100)}%;"></div>
                            </div>
                        </div>`;
                    }).join('');
                })()}
            </div>
        </div>

        <div class="metric-panel">
            <button type="button" class="metric-header" aria-expanded="false" aria-controls="metric-body-tags">
                <span class="icon-title"><span aria-hidden="true">🏷️</span> <span>Top Tags</span></span>
                <span style="display: flex; align-items: center; gap: 12px;">
                    <span class="badge">Top 10</span>
                    <span class="chevron-icon" aria-hidden="true"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18l6-6-6-6"/></svg></span>
                </span>
            </button>
            <div id="metric-body-tags" class="metric-body">
                <div id="tags-leaderboard-container">
                    <!-- Rendered by JS -->
                </div>
            </div>
        </div>
    </div>

    </div> <!-- end second hide-on-search -->
    </main>

    <script nonce="${nonce}">
        const snapshots = ${safeJsonForInlineScript(snapshots)};
        const recommendationCount = ${recommendations.length};

        const header = document.getElementById('antipatterns-header');
        if (header) header.textContent = \`Actionable Anti-patterns (\${recommendationCount})\`;

        function readToken(name, fallback) {
            try {
                const bodyVal = document.body ? (getComputedStyle(document.body).getPropertyValue(name) || '').trim() : '';
                if (bodyVal) return bodyVal;
                const rootVal = document.documentElement ? (getComputedStyle(document.documentElement).getPropertyValue(name) || '').trim() : '';
                return rootVal || fallback;
            } catch {
                return fallback;
            }
        }

        function resolveDashboardChartPalette() {
            return {
                textColor: readToken('--gpt-fg', readToken('--vscode-foreground', 'currentColor')),
                gridColor: readToken('--gpt-border-strong', readToken('--vscode-editorWidget-border', 'rgba(128,128,128,0.2)')),
                tooltipBg: readToken('--vscode-editorHoverWidget-background', readToken('--gpt-surface', '#1e1e1e')),
                tooltipFg: readToken('--vscode-editorHoverWidget-foreground', readToken('--gpt-fg', '#ffffff')),
                tooltipBorder: readToken('--vscode-contrastBorder', readToken('--gpt-border-strong', 'rgba(128,128,128,0.35)')),
                fontFamily: readToken('--gpt-font-family', 'sans-serif'),
                passedColor: readToken('--gpt-status-passed', '#2da44e'),
                warningColor: readToken('--gpt-status-errored', '#d97706'),
                failedColor: readToken('--gpt-status-failed', '#cf222e')
            };
        }

        let trendsChart = null;
        function applyDashboardThemeToCharts() {
            if (typeof Chart === 'undefined') return;
            try {
                const palette = resolveDashboardChartPalette();
                Chart.defaults.color = palette.textColor;
                if (Chart.defaults.font) {
                    Chart.defaults.font.family = palette.fontFamily;
                }
                if (trendsChart) {
                    const seriesColors = [palette.passedColor, palette.warningColor, palette.failedColor];
                    if (trendsChart.data && Array.isArray(trendsChart.data.datasets)) {
                        trendsChart.data.datasets.forEach((ds, idx) => {
                            if (seriesColors[idx]) {
                                ds.borderColor = seriesColors[idx];
                            }
                        });
                    }
                    if (trendsChart.options && trendsChart.options.scales) {
                        if (trendsChart.options.scales.x) {
                            if (trendsChart.options.scales.x.grid) trendsChart.options.scales.x.grid.color = palette.gridColor;
                            if (trendsChart.options.scales.x.ticks) trendsChart.options.scales.x.ticks.color = palette.textColor;
                        }
                        if (trendsChart.options.scales.y) {
                            if (trendsChart.options.scales.y.grid) trendsChart.options.scales.y.grid.color = palette.gridColor;
                            if (trendsChart.options.scales.y.ticks) trendsChart.options.scales.y.ticks.color = palette.textColor;
                        }
                    }
                    if (trendsChart.options && trendsChart.options.plugins) {
                        if (trendsChart.options.plugins.legend && trendsChart.options.plugins.legend.labels) {
                            trendsChart.options.plugins.legend.labels.color = palette.textColor;
                        }
                        if (trendsChart.options.plugins.tooltip) {
                            trendsChart.options.plugins.tooltip.backgroundColor = palette.tooltipBg;
                            trendsChart.options.plugins.tooltip.titleColor = palette.tooltipFg;
                            trendsChart.options.plugins.tooltip.bodyColor = palette.tooltipFg;
                            trendsChart.options.plugins.tooltip.borderColor = palette.tooltipBorder;
                        }
                    }
                    trendsChart.update('none');
                }
            } catch {
                // Keep previously rendered chart intact if theme refresh fails
            }
        }

        if (typeof Chart !== 'undefined') {
            const initialPalette = resolveDashboardChartPalette();
            Chart.defaults.color = initialPalette.textColor;
            if (Chart.defaults.font) {
                Chart.defaults.font.family = initialPalette.fontFamily;
            }

            // 3. Historical Trends (if available)
            const trendsCanvas = document.getElementById('trendsChart');
            const trendsCtx = trendsCanvas && typeof trendsCanvas.getContext === 'function' ? trendsCanvas.getContext('2d') : null;
            if (trendsCtx && snapshots.length > 1) {
                const labels = snapshots.map(s => {
                    const d = new Date(s.timestamp);
                    return d.toLocaleDateString() + ' ' + d.toLocaleTimeString([], {hour: '2-digit', minute:'2-digit'});
                });
                const buildPointStyles = (baseStyle) => snapshots.map((s, i) => i === 0 ? baseStyle : (s.metricsAlgorithmVersion !== snapshots[i-1].metricsAlgorithmVersion ? 'rectRot' : baseStyle));
                const pointRadii = snapshots.map((s, i) => i === 0 ? 3.5 : (s.metricsAlgorithmVersion !== snapshots[i-1].metricsAlgorithmVersion ? 6 : 3.5));
                trendsChart = new Chart(trendsCtx, {
                    type: 'line',
                    data: {
                        labels,
                        datasets: [
                            { label: 'Health', data: snapshots.map(s => s.health), borderColor: initialPalette.passedColor, backgroundColor: 'transparent', fill: false, borderDash: [], pointStyle: buildPointStyles('circle'), pointRadius: pointRadii, borderWidth: 3, tension: 0.4 },
                            { label: 'Maintainability', data: snapshots.map(s => s.maintainability), borderColor: initialPalette.warningColor, backgroundColor: 'transparent', fill: false, borderDash: [6, 3], pointStyle: buildPointStyles('triangle'), pointRadius: pointRadii, borderWidth: 3, tension: 0.4 },
                            { label: 'Complexity', data: snapshots.map(s => s.complexity), borderColor: initialPalette.failedColor, backgroundColor: 'transparent', fill: false, borderDash: [2, 2], pointStyle: buildPointStyles('rect'), pointRadius: pointRadii, borderWidth: 3, tension: 0.4 }
                        ]
                    },
                    options: {
                        responsive: true, maintainAspectRatio: false,
                        scales: {
                            x: { grid: { color: initialPalette.gridColor, display: false }, ticks: { color: initialPalette.textColor } },
                            y: { min: 0, max: 100, grid: { color: initialPalette.gridColor, borderDash: [5, 5] }, ticks: { color: initialPalette.textColor } }
                        },
                        plugins: {
                            legend: { labels: { color: initialPalette.textColor, usePointStyle: true, padding: 20, font: { weight: '500' } } },
                            tooltip: {
                                backgroundColor: initialPalette.tooltipBg,
                                titleColor: initialPalette.tooltipFg,
                                bodyColor: initialPalette.tooltipFg,
                                borderColor: initialPalette.tooltipBorder,
                                borderWidth: 1
                            }
                        },
                        interaction: { mode: 'index', intersect: false }
                    }
                });
            }
        }

        // Keep Chart.js theme colors synchronized when VS Code switches themes live
        let themeMutationObserver = null;
        if (typeof MutationObserver !== 'undefined' && document.body) {
            themeMutationObserver = new MutationObserver(() => {
                applyDashboardThemeToCharts();
            });
            themeMutationObserver.observe(document.body, {
                attributes: true,
                attributeFilter: ['class', 'data-vscode-theme-kind', 'style']
            });
            const disconnectThemeObserver = () => {
                if (themeMutationObserver) {
                    themeMutationObserver.disconnect();
                    themeMutationObserver = null;
                }
            };
            window.addEventListener('pagehide', disconnectThemeObserver);
            window.addEventListener('beforeunload', disconnectThemeObserver);
        }

        filterFeatures('');
        if (typeof restoreDashboardViewState === 'function') {
            restoreDashboardViewState();
        }
    </script>
</body>
</html>`;
}
