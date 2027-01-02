import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as path from 'path';
import { astRepository } from './ast';
import { dialectService } from './dialect';
import { featureDiscoveryService } from './featureDiscovery';
import { logger } from './logger';
import { ConfigurationService } from './configuration';
import {
    ExecutionReservation,
    containsSensitiveExecutionArg,
    isDeletedWorkspaceFeatureFile,
    snapshotExecutionAdditionalArgs,
    tryReserveExecution
} from './execution';
import { WorkspaceEventBus } from './eventBus';
import { ExecutionResultStore } from './executionInspector/store';
import {
    ExecutionAdapter,
    ExecutionAdapterRegistry,
    ExecutionDiagnostic,
    ExecutionScenarioDescriptor,
    ExecutionTargetResult
} from './executionInspector/adapter';
import { createDefaultExecutionAdapterRegistry } from './executionInspector/defaultAdapters';
import {
    ExecutionStatus,
    NormalizedExecutionEvent,
    SourceFileSnapshot,
    SourceLocationRef,
    extractPytestNodeIdDisplayMeta,
    isFailureStatus,
    isSensitiveExampleColumn,
    stripAnsi
} from './executionInspector/models';
import { getExecutionStatusSpec } from './executionInspector/vocabulary';
import { redactCommandLogText } from './utils/secretRedaction';
import { captureExecutionFingerprint } from './executionInspector/fingerprint';
import { ResourceIdentity } from './utils/resourceIdentity';
import { getUriBaseName, isFeatureResourceUri } from './utils/sourceNavigation';
import { probeFileStat, readFileBufferAsync, readTextFileAsync } from './utils/asyncFs';
import { buildSafeMarkdownErrorMessage } from './webview/security';
import { requireWorkspaceTrust } from './utils/workspaceTrust';
import { canonicalizeResourceUri } from './utils/uriCanonicalizer';
import { mergeUniqueTags } from './scenarioExpansion';
import type { PytestBddBindingGraph } from './frameworks/pytestBddBindings';
import {
    PytestBddEditorIntelligenceService,
    PytestBddRoutingResult
} from './frameworks/pytestBddEditorService';
import {
    PytestBddCollectionOptions,
    PytestBddCollectionReport,
    PytestBddCollectionResult,
    collectPytestBddScenarios
} from './frameworks/pytestBddCollection';
import {
    PytestBddCollectionReportIndex,
    TestItemFrameworkMetadata,
    classifyPytestBddFeatureForTree,
    classifyPytestBddScenarioOrExampleForTree,
    createAmbiguousItemMetadata,
    createBehaveItemMetadata,
    createPytestBddCollectionReportIndex
} from './frameworks/testExplorerMetadata';
import {
    PytestBddSelectionTargetInput,
    buildOutlineRowValueKey,
    buildScopedPytestNodeKey,
    resolvePytestBddSelectionPlan
} from './frameworks/pytestBddSelection';
import { evaluatePytestExecutionMode } from './frameworks/pytestExecutionModeGuard';

function isTestItemKind(
    item: Pick<vscode.TestItem, 'description'> | undefined,
    kind: 'Feature' | 'Rule' | 'Scenario' | 'Scenario Outline' | 'Examples' | 'Example'
): boolean {
    const desc = item?.description;
    if (!desc) {
        return false;
    }
    return desc === kind || desc.startsWith(`${kind} ·`);
}

/** Extracts the scenario line number from a TestItem ID of the form `uri#scenario:LINE` */
export function extractLineFromId(id: string): number | undefined {
    const match = id.match(/#scenario:(\d+)(?:#|::|$)/);
    return match ? parseInt(match[1], 10) : undefined;
}

export function getCanonicalId(uri: vscode.Uri): string {
    return ResourceIdentity.getCanonicalUriString(uri);
}

/**
 * Formats an inline step execution duration badge shown at the end of executed Gherkin step lines.
 * Uses canonical symbols and labels from `vocabulary.ts` and omits fabricated durations when missing.
 */
export function formatStepDurationBadge(
    durationSeconds: number | undefined,
    status: string,
    slowThresholdMs: number = 1000
): { text: string; isSlow: boolean; isFailed: boolean } {
    const rawStatus = typeof status === 'string' ? status.trim().toLowerCase() : '';
    const normalizedStatus = rawStatus === 'error' || rawStatus === 'hook_error'
        ? 'errored'
        : rawStatus === 'untested'
            ? 'not_executed'
            : (rawStatus || 'unknown');
    const spec = getExecutionStatusSpec(normalizedStatus);

    const hasDuration = typeof durationSeconds === 'number' && Number.isFinite(durationSeconds) && durationSeconds >= 0;
    const ms = hasDuration ? Math.max(0, Math.round(durationSeconds * 1000)) : undefined;
    const formatted = ms !== undefined ? (ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`) : undefined;
    const isFailed = isFailureStatus(spec.id as ExecutionStatus);

    if (isFailed) {
        return {
            text: formatted !== undefined ? `  ${spec.symbol} ${formatted}` : `  ${spec.symbol} ${spec.label.toLowerCase()}`,
            isSlow: false,
            isFailed: true
        };
    }
    if (normalizedStatus === 'passed') {
        const isSlow = ms !== undefined && ms >= slowThresholdMs;
        if (formatted === undefined) {
            return { text: `  ${spec.symbol} passed`, isSlow: false, isFailed: false };
        }
        return {
            text: isSlow ? `  ${spec.symbol} ${formatted} 🐢` : `  ${spec.symbol} ${formatted}`,
            isSlow,
            isFailed: false
        };
    }
    return {
        text: `  ${spec.symbol} ${spec.label.toLowerCase()}`,
        isSlow: false,
        isFailed: false
    };
}


export class GherkinTestController {
    private controller: vscode.TestController;
    private configService: ConfigurationService;
    private executionStore?: ExecutionResultStore;
    private adapterRegistry: ExecutionAdapterRegistry;
    private readonly pytestBddEditor?: PytestBddEditorIntelligenceService;
    private readonly extensionPath?: string;
    private readonly pytestBddCollector: (
        options: PytestBddCollectionOptions
    ) => Promise<PytestBddCollectionResult>;
    private eventBus?: WorkspaceEventBus;
    private eventBusDisposable?: vscode.Disposable;
    private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private fileParseGeneration = new Map<string, number>();
    private nextFileParseGeneration = 1;
    private testItemFrameworkMetaById = new Map<string, TestItemFrameworkMetadata>();
    private pytestBddCollectionReportsByRoot = new Map<string, PytestBddCollectionReport>();
    private pytestBddCollectionIndexByRoot = new Map<string, PytestBddCollectionReportIndex>();
    private stalePytestBddRoots = new Set<string>();
    private pytestBddCollectionGenerationByRoot = new Map<string, number>();
    private nextPytestBddCollectionGeneration = 1;
    private activeStepDecoration: vscode.TextEditorDecorationType;
    private focusDecoration: vscode.TextEditorDecorationType;
    private stepDurationDecoration: vscode.TextEditorDecorationType;
    private readonly windowDisposables: vscode.Disposable[] = [];
    private stepDurationsByUri = new Map<string, Map<number, vscode.DecorationOptions>>();
    private activeStepByUri = new Map<string, Map<string, number>>();
    private exampleMetaById = new Map<string, {
        exampleGroup: string;
        exampleGroupIndex: number;
        exampleGroupLine?: number;
        exampleRowIndex: number;
        exampleColumns: string[];
        exampleValues: string[];
        exampleRowValues: string;
    }>();
    private runOriginItems = new Map<string, {
        targets: ReadonlyArray<{ uri: vscode.Uri; line?: number }>;
        excludedIds: ReadonlySet<string>;
    }>();
    private activeCancellationSources = new Map<vscode.CancellationTokenSource, ReadonlySet<string>>();
    private disposed = false;

    constructor(
        context: vscode.ExtensionContext,
        configService: ConfigurationService,
        testControllerId?: string,
        executionStore?: ExecutionResultStore,
        adapterRegistry?: ExecutionAdapterRegistry,
        pytestBddEditor?: PytestBddEditorIntelligenceService,
        pytestBddCollector?: (
            options: PytestBddCollectionOptions
        ) => Promise<PytestBddCollectionResult>
    ) {
        this.configService = configService;
        this.executionStore = executionStore;
        this.adapterRegistry = adapterRegistry ?? createDefaultExecutionAdapterRegistry();
        this.pytestBddEditor = pytestBddEditor;
        this.extensionPath = context.extensionPath;
        this.pytestBddCollector = pytestBddCollector ?? collectPytestBddScenarios;
        const cid = testControllerId || 'gherkin-tests';
        this.controller = vscode.tests.createTestController(cid, 'Gherkin Tests');

        this.activeStepDecoration = vscode.window.createTextEditorDecorationType({
            backgroundColor: new vscode.ThemeColor('editor.wordHighlightBackground'),
            isWholeLine: true,
            border: '1px solid',
            borderColor: new vscode.ThemeColor('editor.wordHighlightBorder')
        });

        this.focusDecoration = vscode.window.createTextEditorDecorationType({
            backgroundColor: new vscode.ThemeColor('editor.wordHighlightBackground'),
            isWholeLine: true,
            borderWidth: '0 0 0 4px',
            borderStyle: 'solid',
            borderColor: new vscode.ThemeColor('list.highlightForeground')
        });

        this.stepDurationDecoration = vscode.window.createTextEditorDecorationType({
            after: {
                margin: '0 0 0 12px',
                fontStyle: 'italic'
            }
        });

        this.windowDisposables.push(
            vscode.window.onDidChangeActiveTextEditor(editor => {
                if (this.disposed) {
                    return;
                }
                if (editor && editor.document.languageId === 'feature') {
                    this.applyStepDurationDecorations(editor.document.uri);
                    this.applyActiveStepDecoration(editor);
                }
            })
        );

        if (typeof vscode.window.onDidChangeVisibleTextEditors === 'function') {
            this.windowDisposables.push(
                vscode.window.onDidChangeVisibleTextEditors(editors => {
                    if (this.disposed) {
                        return;
                    }
                    for (const editor of editors) {
                        if (editor.document.languageId === 'feature') {
                            this.applyStepDurationDecorations(editor.document.uri);
                            this.applyActiveStepDecoration(editor);
                        }
                    }
                })
            );
        }

        this.windowDisposables.push(
            vscode.window.onDidChangeTextEditorSelection(e => {
                if (this.disposed) {
                    return;
                }
                this.updateFocusDecoration(e.textEditor);
            })
        );

        this.controller.resolveHandler = async (item) => {
            if (!item) {
                await this.discoverAllFilesInWorkspace();
            } else {
                await this.parseTestsInFileContents(item);
            }
        };

        this.controller.refreshHandler = async (token) => {
            await this.refreshTestExplorer(token, { collectTrustedPytestBdd: true });
        };

        // --- Run profile ---
        this.controller.createRunProfile(
            '▶ Run',
            vscode.TestRunProfileKind.Run,
            async (request, token) => { await this.runHandler(request, token, 'run'); },
            true
        );

        // --- Debug profile ---
        this.controller.createRunProfile(
            '🐞 Debug',
            vscode.TestRunProfileKind.Debug,
            async (request, token) => { await this.runHandler(request, token, 'debug'); },
            true
        );

        // Note: "Edit args & Run" is exposed as a standalone toolbar icon button
        // via package.json contributes.menus > view/title (see gherkinPowerTools.testExplorerEditAndRun)
    }

    /**
     * Subscribes to the Workspace Event Bus to receive file system and editor changes.
     * This service relies on the Event Bus for lifecycle updates rather than direct API calls.
     */
    public setEventBus(eventBus: WorkspaceEventBus) {
        this.eventBus = eventBus;
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = this.eventBus.onEvent(e => {
            if (this.disposed) {
                return;
            }
            if (e.type === 'featureFileCreated' || e.type === 'featureFileChanged') {
                this.markCachedPytestBddRootsStaleForUri(e.uri);
                void this.parseTestsInFileContents(this.getOrCreateFile(e.uri));
            } else if (e.type === 'featureFileDeleted') {
                this.markCachedPytestBddRootsStaleForUri(e.uri);
                this.removeFile(e.uri);
            } else if (e.type === 'featureDiscoveryConfigChanged') {
                void this.discoverAllFilesInWorkspace();
            } else if (e.type === 'pytestBddScopeInvalidated') {
                const invalidatedRoot = canonicalizeResourceUri(e.projectRootCanonicalUri);
                const hadCachedCollection = this.pytestBddCollectionReportsByRoot.has(invalidatedRoot);
                this.invalidatePytestBddCollectionRoot(invalidatedRoot, { dropCachedReport: true });

                let hasPytestItemsUnderRoot = hadCachedCollection;
                const toRefresh: vscode.TestItem[] = [];
                this.controller.items.forEach(item => {
                    if (
                        item.uri &&
                        ResourceIdentity.isUriUnderRoot(item.uri, e.projectRootCanonicalUri)
                    ) {
                        toRefresh.push(item);
                        if (!hasPytestItemsUnderRoot) {
                            const meta = this.testItemFrameworkMetaById.get(item.id);
                            if (meta && meta.frameworkId !== 'behave') {
                                hasPytestItemsUnderRoot = true;
                            }
                        }
                    }
                });
                const isStructuralPytestChange =
                    e.reason === 'config_changed' ||
                    e.reason === 'conftest_created' ||
                    e.reason === 'conftest_changed' ||
                    e.reason === 'conftest_deleted' ||
                    e.reason === 'conftest_renamed';
                const explicitlyConfiguredPytest = Boolean(
                    e.folder &&
                    this.configService.getEffectivePytestConfig(e.folder.uri).configuredFramework === 'pytest-bdd'
                );
                if (hasPytestItemsUnderRoot || isStructuralPytestChange || explicitlyConfiguredPytest) {
                    for (const item of toRefresh) {
                        void this.parseTestsInFileContents(item);
                    }
                }
            } else if (e.type === 'filesDeleted' || e.type === 'filesCreated' || e.type === 'filesRenamed') {
                const touchedUris: vscode.Uri[] =
                    e.type === 'filesRenamed'
                        ? e.files.flatMap(pair => [pair.oldUri, pair.newUri])
                        : [...e.files];
                const refreshedItems = new Set<vscode.TestItem>();
                for (const touched of touchedUris) {
                    const lowerPath = (touched.path || touched.fsPath || '').toLowerCase();
                    const isPyOrConfig =
                        lowerPath.endsWith('.py') ||
                        lowerPath.endsWith('/pyproject.toml') ||
                        lowerPath.endsWith('/pytest.ini') ||
                        lowerPath.endsWith('/.pytest.ini') ||
                        lowerPath.endsWith('/setup.cfg') ||
                        lowerPath.endsWith('/tox.ini');
                    if (!isPyOrConfig) {
                        continue;
                    }
                    this.markCachedPytestBddRootsStaleForUri(touched);
                    const folder = vscode.workspace.getWorkspaceFolder(touched);
                    if (!folder) {
                        continue;
                    }
                    const rootCanon = ResourceIdentity.getCanonicalUriString(folder.uri);
                    this.controller.items.forEach(item => {
                        if (item.uri && ResourceIdentity.isUriUnderRoot(item.uri, rootCanon)) {
                            const meta = this.testItemFrameworkMetaById.get(item.id);
                            if (meta && meta.frameworkId !== 'behave') {
                                refreshedItems.add(item);
                            }
                        }
                    });
                }
                for (const item of refreshedItems) {
                    void this.parseTestsInFileContents(item);
                }
            } else if (e.type === 'textDocumentOpened' || e.type === 'textDocumentChanged') {
                const doc = e.type === 'textDocumentOpened' ? e.document : e.event.document;
                if (!isFeatureResourceUri(doc.uri)) { return; }

                if (e.type === 'textDocumentChanged') {
                    this.markCachedPytestBddRootsStaleForUri(doc.uri);
                    this.clearStepDurationDecorations(doc.uri);
                }

                const key = getCanonicalId(doc.uri);
                const existing = this.debounceTimers.get(key);
                if (existing) { clearTimeout(existing); }

                const timer = setTimeout(() => {
                    this.debounceTimers.delete(key);
                    if (this.disposed || doc.isClosed) {
                        return;
                    }
                    const fileItem = this.getOrCreateFile(doc.uri);
                    void this.parseTestsInDocumentContent(fileItem, doc);
                }, 400);

                this.debounceTimers.set(key, timer);
            }
        });

        for (const document of vscode.workspace.textDocuments) {
            if (isFeatureResourceUri(document.uri)) {
                const fileItem = this.getOrCreateFile(document.uri);
                this.parseTestsInDocumentContent(fileItem, document);
            }
        }
    }
    private bumpFileParseGeneration(canonicalId: string): number {
        const next = this.nextFileParseGeneration++;
        this.fileParseGeneration.set(canonicalId, next);
        return next;
    }

    /**
     * Immediately removes a single feature file's TestItem, pending timers, example metadata,
     * and editor decorations while invalidating any in-flight async parse for that URI.
     */
    public removeFile(uri: vscode.Uri): void {
        if (this.disposed) {
            return;
        }
        const canonicalId = getCanonicalId(uri);
        this.fileParseGeneration.delete(canonicalId);
        const timer = this.debounceTimers.get(canonicalId);
        if (timer) {
            clearTimeout(timer);
            this.debounceTimers.delete(canonicalId);
        }
        this.controller.items.delete(canonicalId);
        this.clearExampleMetadataForFile(canonicalId);
        this.clearFrameworkMetadataForFile(canonicalId);
        this.clearStepDurationDecorations(uri);
        this.clearActiveStepDecoration(uri);
    }

    /**
     * Removes all TestItems, pending timers, metadata, and decorations matching or residing
     * under `rootUri` (used for file/directory deletions, renames, and workspace folder removal).
     */
    public removeUnderRoot(rootUri: vscode.Uri): void {
        if (this.disposed) {
            return;
        }
        const canonicalRoot = getCanonicalId(rootUri);
        for (const [cts, scopedUris] of Array.from(this.activeCancellationSources.entries())) {
            let matchesRoot = false;
            for (const scoped of scopedUris) {
                if (ResourceIdentity.isUriUnderRoot(scoped, canonicalRoot)) {
                    matchesRoot = true;
                    break;
                }
            }
            if (matchesRoot) {
                try {
                    cts.cancel();
                } catch {
                    // Best-effort cancellation on root removal
                }
            }
        }
        this.fileParseGeneration.delete(canonicalRoot);
        for (const key of Array.from(this.fileParseGeneration.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.fileParseGeneration.delete(key);
            }
        }
        const idsToDelete: string[] = [];
        this.controller.items.forEach(item => {
            if ((item.uri && ResourceIdentity.isUriUnderRoot(item.uri, canonicalRoot)) || ResourceIdentity.isUriUnderRoot(item.id, canonicalRoot)) {
                idsToDelete.push(item.id);
            }
        });
        for (const id of idsToDelete) {
            this.fileParseGeneration.delete(id);
            this.controller.items.delete(id);
            this.clearExampleMetadataForFile(id);
            this.clearFrameworkMetadataForFile(id);
        }
        const normalizedRoot = canonicalizeResourceUri(canonicalRoot);
        for (const trackedRoot of Array.from(this.pytestBddCollectionGenerationByRoot.keys())) {
            if (ResourceIdentity.isUriUnderRoot(trackedRoot, normalizedRoot) || trackedRoot === normalizedRoot) {
                this.pytestBddCollectionGenerationByRoot.delete(trackedRoot);
            }
        }
        for (const cachedRoot of Array.from(this.pytestBddCollectionReportsByRoot.keys())) {
            if (ResourceIdentity.isUriUnderRoot(cachedRoot, normalizedRoot) || cachedRoot === normalizedRoot) {
                this.pytestBddCollectionReportsByRoot.delete(cachedRoot);
            }
        }
        for (const indexedRoot of Array.from(this.pytestBddCollectionIndexByRoot.keys())) {
            if (ResourceIdentity.isUriUnderRoot(indexedRoot, normalizedRoot) || indexedRoot === normalizedRoot) {
                this.pytestBddCollectionIndexByRoot.delete(indexedRoot);
            }
        }
        for (const staleRoot of Array.from(this.stalePytestBddRoots)) {
            if (ResourceIdentity.isUriUnderRoot(staleRoot, normalizedRoot) || staleRoot === normalizedRoot) {
                this.stalePytestBddRoots.delete(staleRoot);
            }
        }
        for (const [key, timer] of Array.from(this.debounceTimers.entries())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                clearTimeout(timer);
                this.debounceTimers.delete(key);
            }
        }
        for (const key of Array.from(this.stepDurationsByUri.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.stepDurationsByUri.delete(key);
            }
        }
        for (const key of Array.from(this.activeStepByUri.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.activeStepByUri.delete(key);
            }
        }
        for (const [runId, origin] of Array.from(this.runOriginItems.entries())) {
            const remainingTargets = origin.targets.filter(t => !ResourceIdentity.isUriUnderRoot(t.uri, canonicalRoot));
            if (remainingTargets.length === 0) {
                this.runOriginItems.delete(runId);
            } else if (remainingTargets.length !== origin.targets.length) {
                this.runOriginItems.set(runId, {
                    targets: remainingTargets,
                    excludedIds: origin.excludedIds
                });
            }
        }
        for (const editor of vscode.window.visibleTextEditors) {
            if (ResourceIdentity.isUriUnderRoot(editor.document.uri, canonicalRoot)) {
                editor.setDecorations(this.activeStepDecoration, []);
                editor.setDecorations(this.stepDurationDecoration, []);
            }
        }
    }

    /**
     * Atomically clears stale TestItems under `oldRoots` and parses newly created/moved feature files.
     */
    public async applyFileRenames(
        oldRoots: ReadonlyArray<vscode.Uri>,
        newFeatureUris: ReadonlyArray<vscode.Uri>
    ): Promise<void> {
        if (this.disposed) {
            return;
        }
        for (const oldRoot of oldRoots) {
            this.removeUnderRoot(oldRoot);
        }
        for (const uri of newFeatureUris) {
            if (this.disposed) {
                break;
            }
            await this.parseTestsInFileContents(this.getOrCreateFile(uri));
        }
    }

    public async indexFeatureFile(uri: vscode.Uri): Promise<void> {
        if (this.disposed) {
            return;
        }
        await this.parseTestsInFileContents(this.getOrCreateFile(uri));
    }

    public removeWorkspaceFolder(folderUri: vscode.Uri): void {
        this.removeUnderRoot(folderUri);
    }

    /**
     * Returns immutable counts of internal maps, timers, and cancellation sources
     * for memory-recovery and leak verification.
     */
    public getInternalResourceCounts(): Readonly<{
        testItems: number;
        debounceTimers: number;
        stepDurationsByUri: number;
        activeStepByUri: number;
        exampleMetaById: number;
        testItemFrameworkMetaById: number;
        pytestBddCollectionReportsByRoot: number;
        pytestBddCollectionIndexByRoot: number;
        runOriginItems: number;
        activeCancellationSources: number;
        disposed: boolean;
    }> {
        let testItems = 0;
        this.controller.items.forEach(() => {
            testItems++;
        });
        return Object.freeze({
            testItems,
            debounceTimers: this.debounceTimers.size,
            stepDurationsByUri: this.stepDurationsByUri.size,
            activeStepByUri: this.activeStepByUri.size,
            exampleMetaById: this.exampleMetaById.size,
            testItemFrameworkMetaById: this.testItemFrameworkMetaById.size,
            pytestBddCollectionReportsByRoot: this.pytestBddCollectionReportsByRoot.size,
            pytestBddCollectionIndexByRoot: this.pytestBddCollectionIndexByRoot.size,
            runOriginItems: this.runOriginItems.size,
            activeCancellationSources: this.activeCancellationSources.size,
            disposed: this.disposed
        });
    }

    public dispose() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        for (const cts of Array.from(this.activeCancellationSources.keys())) {
            try {
                cts.cancel();
            } finally {
                cts.dispose();
            }
        }
        this.activeCancellationSources.clear();
        this.exampleMetaById.clear();
        this.testItemFrameworkMetaById.clear();
        this.pytestBddCollectionReportsByRoot.clear();
        this.pytestBddCollectionIndexByRoot.clear();
        this.stalePytestBddRoots.clear();
        this.pytestBddCollectionGenerationByRoot.clear();
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = undefined;
        this.eventBus = undefined;
        for (const sub of this.windowDisposables) {
            try {
                sub.dispose();
            } catch {
                // Ignore best-effort listener disposal errors
            }
        }
        this.windowDisposables.length = 0;
        this.controller.dispose();
        this.adapterRegistry.dispose();
        for (const timer of this.debounceTimers.values()) { clearTimeout(timer); }
        this.debounceTimers.clear();
        this.fileParseGeneration.clear();
        this.activeStepDecoration.dispose();
        this.focusDecoration.dispose();
        this.stepDurationDecoration.dispose();
        this.stepDurationsByUri.clear();
        this.activeStepByUri.clear();
        this.runOriginItems.clear();
    }

    private recordStepDuration(uri: vscode.Uri, oneBasedLine: number, durationSeconds: number | undefined, status: string) {
        const cfg = vscode.workspace.getConfiguration('gherkinPowerTools', uri);
        if (!cfg.get<boolean>('execution.showStepDurations', true)) {
            return;
        }
        const slowThresholdMs = cfg.get<number>('execution.slowStepThresholdMs', 1000);
        const badge = formatStepDurationBadge(durationSeconds, status, slowThresholdMs);
        const zeroLine = Math.max(0, oneBasedLine - 1);
        const canonical = getCanonicalId(uri);

        const MAX_STEP_DURATION_URIS = 200;
        const existingMap = this.stepDurationsByUri.get(canonical);
        if (existingMap) {
            // Refresh LRU order
            this.stepDurationsByUri.delete(canonical);
            this.stepDurationsByUri.set(canonical, existingMap);
        } else {
            while (this.stepDurationsByUri.size >= MAX_STEP_DURATION_URIS) {
                const oldestKey = this.stepDurationsByUri.keys().next().value;
                if (oldestKey === undefined) { break; }
                this.stepDurationsByUri.delete(oldestKey);
            }
            this.stepDurationsByUri.set(canonical, new Map());
        }

        const color = badge.isFailed
            ? new vscode.ThemeColor('testing.iconFailed')
            : badge.isSlow
                ? new vscode.ThemeColor('editorWarning.foreground')
                : new vscode.ThemeColor('editorCodeLens.foreground');

        const lineEndCol = Number.MAX_SAFE_INTEGER;
        this.stepDurationsByUri.get(canonical)!.set(zeroLine, {
            range: new vscode.Range(zeroLine, lineEndCol, zeroLine, lineEndCol),
            renderOptions: {
                after: {
                    contentText: badge.text,
                    color
                }
            }
        });

        this.applyStepDurationDecorations(uri);
    }

    private applyStepDurationDecorations(uri: vscode.Uri) {
        const canonical = getCanonicalId(uri);
        const map = this.stepDurationsByUri.get(canonical);
        const decorations = map ? Array.from(map.values()) : [];
        for (const editor of vscode.window.visibleTextEditors) {
            if (getCanonicalId(editor.document.uri) === canonical) {
                editor.setDecorations(this.stepDurationDecoration, decorations);
            }
        }
    }

    private clearStepDurationDecorations(uri?: vscode.Uri) {
        if (uri) {
            const canonical = getCanonicalId(uri);
            if (!this.stepDurationsByUri.has(canonical)) {
                return;
            }
            this.stepDurationsByUri.delete(canonical);
            this.applyStepDurationDecorations(uri);
            return;
        }
        if (this.stepDurationsByUri.size === 0) {
            return;
        }
        this.stepDurationsByUri.clear();
        for (const editor of vscode.window.visibleTextEditors) {
            editor.setDecorations(this.stepDurationDecoration, []);
        }
    }

    private renderActiveStepDecorationsForCanonical(canonical: string) {
        const activeRuns = this.activeStepByUri.get(canonical);
        const ranges = activeRuns
            ? Array.from(new Set(activeRuns.values())).map(zeroLine => new vscode.Range(zeroLine, 0, zeroLine, 0))
            : [];
        for (const editor of vscode.window.visibleTextEditors) {
            if (getCanonicalId(editor.document.uri) === canonical) {
                editor.setDecorations(this.activeStepDecoration, ranges);
                if (ranges.length > 0) {
                    editor.setDecorations(this.focusDecoration, []);
                }
            }
        }
    }

    private setActiveStepDecoration(uri: vscode.Uri, oneBasedLine: number, runId: string = 'default') {
        const canonical = getCanonicalId(uri);
        const zeroLine = Math.max(0, oneBasedLine - 1);
        let activeRuns = this.activeStepByUri.get(canonical);
        if (!activeRuns) {
            activeRuns = new Map<string, number>();
            this.activeStepByUri.set(canonical, activeRuns);
        }
        activeRuns.set(runId, zeroLine);
        this.renderActiveStepDecorationsForCanonical(canonical);
    }

    private applyActiveStepDecoration(editor: vscode.TextEditor) {
        const activeRuns = this.activeStepByUri.get(getCanonicalId(editor.document.uri));
        if (!activeRuns || activeRuns.size === 0) {
            return;
        }
        const ranges = Array.from(new Set(activeRuns.values())).map(zeroLine => new vscode.Range(zeroLine, 0, zeroLine, 0));
        editor.setDecorations(this.activeStepDecoration, ranges);
        editor.setDecorations(this.focusDecoration, []);
    }

    private clearActiveStepDecoration(uri?: vscode.Uri, runId?: string) {
        if (uri) {
            const canonical = getCanonicalId(uri);
            if (runId) {
                const activeRuns = this.activeStepByUri.get(canonical);
                if (!activeRuns || !activeRuns.has(runId)) {
                    return;
                }
                activeRuns.delete(runId);
                if (activeRuns.size === 0) {
                    this.activeStepByUri.delete(canonical);
                }
            } else {
                this.activeStepByUri.delete(canonical);
            }
            this.renderActiveStepDecorationsForCanonical(canonical);
            return;
        }

        if (runId) {
            const affectedCanonicals: string[] = [];
            for (const [canonical, activeRuns] of Array.from(this.activeStepByUri.entries())) {
                if (activeRuns.delete(runId)) {
                    if (activeRuns.size === 0) {
                        this.activeStepByUri.delete(canonical);
                    }
                    affectedCanonicals.push(canonical);
                }
            }
            for (const canonical of affectedCanonicals) {
                this.renderActiveStepDecorationsForCanonical(canonical);
            }
            return;
        }

        this.activeStepByUri.clear();
        for (const editor of vscode.window.visibleTextEditors) {
            editor.setDecorations(this.activeStepDecoration, []);
            editor.setDecorations(this.focusDecoration, []);
        }
    }



    private updateFocusDecoration(editor: vscode.TextEditor) {
        if (!editor || editor.document.languageId !== 'feature') {
            return;
        }
        const activeRuns = this.activeStepByUri.get(getCanonicalId(editor.document.uri));
        if (activeRuns && activeRuns.size > 0) {
            return;
        }
        
        const uri = editor.document.uri;
        const line = editor.selection.active.line;
        
        const featureItem = this.controller.items.get(getCanonicalId(uri));
        if (!featureItem) {
            editor.setDecorations(this.focusDecoration, []);
            return;
        }

        const findMatchingTestRange = (parent: vscode.TestItem, targetLine: number): vscode.Range | undefined => {
            for (const [_, child] of parent.children) {
                if (child.range && child.range.start.line === targetLine) {
                    return child.range;
                }
                const found = findMatchingTestRange(child, targetLine);
                if (found) {
                    return found;
                }
            }
            return undefined;
        };

        const range = findMatchingTestRange(featureItem, line);
        if (range) {
            editor.setDecorations(this.focusDecoration, [range]);
        } else {
            editor.setDecorations(this.focusDecoration, []);
        }
    }

    private async discoverAllFilesInWorkspace(token?: vscode.CancellationToken) {
        if (this.disposed || token?.isCancellationRequested) {
            return;
        }
        const files = await featureDiscoveryService.getFeatureFiles();
        if (this.disposed || token?.isCancellationRequested) {
            return;
        }
        const discoveredIds = new Set(files.map(f => getCanonicalId(f)));
        const staleUris: vscode.Uri[] = [];
        this.controller.items.forEach(item => {
            if (item.uri && item.uri.scheme !== 'untitled' && !discoveredIds.has(item.id)) {
                staleUris.push(item.uri);
            }
        });
        for (const staleUri of staleUris) {
            this.removeFile(staleUri);
        }
        for (const file of files) {
            if (this.disposed || token?.isCancellationRequested) {
                return;
            }
            await this.parseTestsInFileContents(this.getOrCreateFile(file));
        }
    }

    private getOrCreateFile(uri: vscode.Uri): vscode.TestItem {
        const existing = this.controller.items.get(getCanonicalId(uri));
        if (existing) { return existing; }
        
        const fileName = getUriBaseName(uri);
        const niceName = fileName
            .replace(/\.feature$/i, '')
            .replace(/[-_]/g, ' ')
            .replace(/\b\w/g, c => c.toUpperCase());

        const file = this.controller.createTestItem(getCanonicalId(uri), niceName, uri);
        file.description = fileName;
        
        this.controller.items.add(file);
        file.canResolveChildren = true;
        return file;
    }

    private async captureSourceFileSnapshot(uri: vscode.Uri): Promise<SourceFileSnapshot | undefined> {
        try {
            const canonicalUri = ResourceIdentity.getCanonicalUriString(uri);
            const openDoc = vscode.workspace.textDocuments.find(
                d => ResourceIdentity.getCanonicalUriString(d.uri) === canonicalUri
            );
            if (openDoc && openDoc.isDirty) {
                const text = openDoc.getText();
                return Object.freeze({
                    uri: uri.toString(),
                    canonicalUri,
                    contentHash: crypto.createHash('sha256').update(text, 'utf8').digest('hex'),
                    byteLength: Buffer.byteLength(text, 'utf8'),
                    capturedAt: Date.now()
                });
            }
            if (uri.scheme === 'file') {
                const [bufRes, statRes] = await Promise.all([
                    readFileBufferAsync(uri.fsPath),
                    probeFileStat(uri.fsPath)
                ]);
                if (bufRes.ok && statRes.kind === 'file') {
                    return Object.freeze({
                        uri: uri.toString(),
                        canonicalUri,
                        contentHash: crypto.createHash('sha256').update(bufRes.value).digest('hex'),
                        byteLength: statRes.size,
                        mtimeMs: statRes.mtimeMs,
                        capturedAt: Date.now()
                    });
                }
            } else {
                const bytes = await vscode.workspace.fs.readFile(uri);
                const rawBuf = Buffer.from(bytes);
                return Object.freeze({
                    uri: uri.toString(),
                    canonicalUri,
                    contentHash: crypto.createHash('sha256').update(rawBuf).digest('hex'),
                    byteLength: rawBuf.byteLength,
                    capturedAt: Date.now()
                });
            }
        } catch {
            // Best-effort source snapshot capture; missing fingerprint surfaces as 'unknown'
        }
        return undefined;
    }

    private async parseTestsInFileContents(fileItem: vscode.TestItem) {
        if (this.disposed || !fileItem.uri) { return; }
        const targetKey = getCanonicalId(fileItem.uri);
        const parseGen = this.bumpFileParseGeneration(targetKey);
        const isStale = () =>
            this.disposed ||
            this.fileParseGeneration.get(targetKey) !== parseGen ||
            this.controller.items.get(targetKey) !== fileItem;
        try {
            const openDoc = vscode.workspace.textDocuments.find(d => getCanonicalId(d.uri) === targetKey);
            if (openDoc && openDoc.isDirty) {
                await this.parseTestsInDocumentContent(fileItem, openDoc, parseGen);
                return;
            }
            if (fileItem.uri.scheme === 'file') {
                const diskRead = await readTextFileAsync(fileItem.uri.fsPath);
                if (isStale()) {
                    return;
                }
                if (diskRead.ok) {
                    const diskText = diskRead.value;
                    if (openDoc && openDoc.getText() === diskText) {
                        await this.parseTestsInDocumentContent(fileItem, openDoc, parseGen);
                        return;
                    }
                    await this.parseTestsInDocumentContent(fileItem, {
                        uri: fileItem.uri,
                        version: Date.now(),
                        getText: () => diskText
                    } as unknown as vscode.TextDocument, parseGen);
                    return;
                }
                if (diskRead.kind === 'missing') {
                    this.removeFile(fileItem.uri);
                    return;
                }
            }
            const doc = await vscode.workspace.openTextDocument(fileItem.uri);
            if (isStale()) {
                return;
            }
            await this.parseTestsInDocumentContent(fileItem, doc, parseGen);
        } catch (e: any) {
            if (isStale()) {
                return;
            }
            const msg = typeof e?.message === 'string' ? e.message : String(e ?? '');
            if (e?.code === 'ENOENT' || e?.code === 'FileNotFound' || /ENOENT|FileNotFound|does not exist|cannot open/i.test(msg)) {
                this.removeFile(fileItem.uri);
                return;
            }
            logger.error(`Error parsing file for Test Explorer: ${e}`);
        }
    }

    private clearExampleMetadataForFile(fileCanonicalId: string) {
        const prefix = `${fileCanonicalId}#`;
        for (const key of Array.from(this.exampleMetaById.keys())) {
            if (key.startsWith(prefix)) {
                this.exampleMetaById.delete(key);
            }
        }
    }

    private clearFrameworkMetadataForFile(fileCanonicalId: string) {
        this.testItemFrameworkMetaById.delete(fileCanonicalId);
        const prefix = `${fileCanonicalId}#`;
        for (const key of Array.from(this.testItemFrameworkMetaById.keys())) {
            if (key.startsWith(prefix)) {
                this.testItemFrameworkMetaById.delete(key);
            }
        }
    }

    /**
     * Returns framework ownership, static binding, and trusted collection metadata
     * for a TestItem (walking up to its owning file item if needed).
     */
    public getTestItemFrameworkMetadata(itemIdOrItem: string | vscode.TestItem): TestItemFrameworkMetadata | undefined {
        if (typeof itemIdOrItem === 'string') {
            return this.testItemFrameworkMetaById.get(itemIdOrItem);
        }
        let cursor: vscode.TestItem | undefined = itemIdOrItem;
        while (cursor) {
            const meta = this.testItemFrameworkMetaById.get(cursor.id);
            if (meta) {
                return meta;
            }
            cursor = cursor.parent;
        }
        return undefined;
    }

    private bumpPytestBddCollectionGeneration(rootCanon: string): number {
        const next = this.nextPytestBddCollectionGeneration++;
        this.pytestBddCollectionGenerationByRoot.set(rootCanon, next);
        return next;
    }

    private invalidatePytestBddCollectionRoot(
        rootCanon: string,
        options?: { readonly dropCachedReport?: boolean }
    ): void {
        this.bumpPytestBddCollectionGeneration(rootCanon);
        this.stalePytestBddRoots.add(rootCanon);
        if (options?.dropCachedReport) {
            this.pytestBddCollectionReportsByRoot.delete(rootCanon);
            this.pytestBddCollectionIndexByRoot.delete(rootCanon);
        }
    }

    private isPytestBddCollectionGenerationCurrent(
        rootCanon: string,
        expectedGeneration: number,
        rootUri: vscode.Uri,
        hadWorkspaceFolder: boolean,
        token?: vscode.CancellationToken
    ): boolean {
        if (this.disposed || token?.isCancellationRequested) {
            return false;
        }
        if (this.pytestBddCollectionGenerationByRoot.get(rootCanon) !== expectedGeneration) {
            return false;
        }
        if (hadWorkspaceFolder && !vscode.workspace.getWorkspaceFolder(rootUri)) {
            return false;
        }
        return true;
    }

    private commitPytestBddCollectionResult(params: {
        readonly rootCanon: string;
        readonly rootUri: vscode.Uri;
        readonly expectedGeneration: number;
        readonly hadWorkspaceFolder: boolean;
        readonly result: PytestBddCollectionResult;
        readonly token?: vscode.CancellationToken;
    }): 'accepted' | 'rejected_stale_or_cancelled' | 'failed_without_report' {
        const { rootCanon, rootUri, expectedGeneration, hadWorkspaceFolder, result, token } = params;
        if (
            !this.isPytestBddCollectionGenerationCurrent(
                rootCanon,
                expectedGeneration,
                rootUri,
                hadWorkspaceFolder,
                token
            )
        ) {
            return 'rejected_stale_or_cancelled';
        }
        if (result.report) {
            const reportIndex = createPytestBddCollectionReportIndex(result.report, { token });
            if (
                !reportIndex ||
                !this.isPytestBddCollectionGenerationCurrent(
                    rootCanon,
                    expectedGeneration,
                    rootUri,
                    hadWorkspaceFolder,
                    token
                )
            ) {
                return 'rejected_stale_or_cancelled';
            }
            this.pytestBddCollectionReportsByRoot.set(rootCanon, result.report);
            this.pytestBddCollectionIndexByRoot.set(rootCanon, reportIndex);
            this.stalePytestBddRoots.delete(rootCanon);
            return 'accepted';
        }
        // Valid (non-superseded) refresh or recollection failed without a report:
        // drop previous cached inventory and mark the root stale so stale nodeids cannot launch.
        this.pytestBddCollectionReportsByRoot.delete(rootCanon);
        this.pytestBddCollectionIndexByRoot.delete(rootCanon);
        this.stalePytestBddRoots.add(rootCanon);
        return 'failed_without_report';
    }

    private async rebuildItemsUnderPytestBddRoot(
        rootCanonical: string,
        expectedGeneration: number,
        rootUri: vscode.Uri,
        hadWorkspaceFolder: boolean,
        token?: vscode.CancellationToken
    ): Promise<boolean> {
        const matchingItems: vscode.TestItem[] = [];
        this.controller.items.forEach(item => {
            if (item.uri && ResourceIdentity.isUriUnderRoot(item.uri, rootCanonical)) {
                matchingItems.push(item);
            }
        });
        for (const item of matchingItems) {
            if (
                !this.isPytestBddCollectionGenerationCurrent(
                    rootCanonical,
                    expectedGeneration,
                    rootUri,
                    hadWorkspaceFolder,
                    token
                )
            ) {
                return false;
            }
            await this.parseTestsInFileContents(item);
        }
        return this.isPytestBddCollectionGenerationCurrent(
            rootCanonical,
            expectedGeneration,
            rootUri,
            hadWorkspaceFolder,
            token
        );
    }

    /**
     * Marks a `pytest-bdd` project root's cached collection report as stale so the
     * next trusted Run or Rerun triggers exact recollection before launching pytest.
     */
    public markPytestBddRootStale(projectRootUri: vscode.Uri): void {
        if (this.disposed) {
            return;
        }
        const rootCanonical = canonicalizeResourceUri(ResourceIdentity.getCanonicalUriString(projectRootUri));
        this.invalidatePytestBddCollectionRoot(rootCanonical);
    }

    /**
     * Returns true when `projectRootUri`'s cached `pytest-bdd` collection has been
     * marked stale after workspace edits or invalidation.
     */
    public isPytestBddRootStale(projectRootUri: vscode.Uri): boolean {
        const rootCanonical = canonicalizeResourceUri(ResourceIdentity.getCanonicalUriString(projectRootUri));
        return this.stalePytestBddRoots.has(rootCanonical);
    }

    /**
     * Returns the currently cached `PytestBddCollectionReport` for `projectRootUri`, if any.
     */
    public getPytestBddCollectionReport(projectRootUri: vscode.Uri): PytestBddCollectionReport | undefined {
        const rootCanonical = canonicalizeResourceUri(ResourceIdentity.getCanonicalUriString(projectRootUri));
        return this.pytestBddCollectionReportsByRoot.get(rootCanonical);
    }

    private markCachedPytestBddRootsStaleForUri(uri: vscode.Uri): void {
        const trackedRoots = new Set<string>([
            ...this.pytestBddCollectionReportsByRoot.keys(),
            ...this.pytestBddCollectionGenerationByRoot.keys()
        ]);
        for (const trackedRoot of trackedRoots) {
            if (ResourceIdentity.isUriUnderRoot(uri, trackedRoot)) {
                this.invalidatePytestBddCollectionRoot(trackedRoot);
            }
        }
    }

    /**
     * Applies a trusted `PytestBddCollectionReport` to all TestItems residing under
     * `projectRootUri` without mutating sibling Behave roots or introducing ordinary
     * pytest unit test nodes owned by the Python extension.
     */
    public async applyPytestBddCollectionReport(
        projectRootUri: vscode.Uri,
        report: PytestBddCollectionReport
    ): Promise<void> {
        if (this.disposed) {
            return;
        }
        const rootCanonical = canonicalizeResourceUri(ResourceIdentity.getCanonicalUriString(projectRootUri));
        const generation = this.bumpPytestBddCollectionGeneration(rootCanonical);
        const hadWorkspaceFolder = Boolean(vscode.workspace.getWorkspaceFolder(projectRootUri));
        const outcome = this.commitPytestBddCollectionResult({
            rootCanon: rootCanonical,
            rootUri: projectRootUri,
            expectedGeneration: generation,
            hadWorkspaceFolder,
            result: {
                ok: true,
                framework: 'pytest-bdd',
                status: 'ok',
                reasonCode: 'ok',
                spawnedProcess: false,
                message: 'Applied trusted pytest-bdd collection report.',
                report
            }
        });
        if (outcome !== 'accepted') {
            return;
        }
        await this.rebuildItemsUnderPytestBddRoot(
            rootCanonical,
            generation,
            projectRootUri,
            hadWorkspaceFolder
        );
    }

    /**
     * Refreshes the shared Test Explorer tree. When `collectTrustedPytestBdd` is
     * enabled and the workspace is trusted, runs explicit trusted `pytest --collect-only`
     * collection per `pytest-bdd` project root to bind exact pytest `nodeid`s while
     * keeping Behave roots untouched and excluding ordinary pytest unit tests.
     */
    public async refreshTestExplorer(
        token?: vscode.CancellationToken,
        options?: {
            readonly collectTrustedPytestBdd?: boolean;
            readonly explicitInterpreter?: string;
            readonly extensionPath?: string;
        }
    ): Promise<void> {
        if (this.disposed || token?.isCancellationRequested) {
            return;
        }
        this.pytestBddEditor?.invalidateAll();

        let attemptedPytestRoots = 0;
        let acceptedOrValidFailedRoots = 0;

        if (
            options?.collectTrustedPytestBdd &&
            vscode.workspace.isTrusted &&
            this.pytestBddEditor
        ) {
            const files = await featureDiscoveryService.getFeatureFiles();
            if (this.disposed || token?.isCancellationRequested) {
                return;
            }
            const pytestProjectRoots = new Map<string, vscode.Uri>();
            for (const fileUri of files) {
                if (this.disposed || token?.isCancellationRequested) {
                    return;
                }
                const routing = await this.pytestBddEditor.resolveRoutingForUri(fileUri, token);
                if (this.disposed || token?.isCancellationRequested) {
                    return;
                }
                if (routing.decision === 'pytest-bdd') {
                    const rootCanon = canonicalizeResourceUri(routing.snapshot.projectRootCanonicalUri);
                    if (!pytestProjectRoots.has(rootCanon)) {
                        pytestProjectRoots.set(rootCanon, routing.snapshot.projectRootUri);
                    }
                }
            }

            attemptedPytestRoots = pytestProjectRoots.size;
            const rootOutcomes = await Promise.all(
                Array.from(pytestProjectRoots.entries()).map(async ([rootCanon, rootUri]) => {
                    if (this.disposed || token?.isCancellationRequested) {
                        return 'rejected_stale_or_cancelled' as const;
                    }
                    const generation = this.bumpPytestBddCollectionGeneration(rootCanon);
                    const wsFolder = vscode.workspace.getWorkspaceFolder(rootUri);
                    const hadWorkspaceFolder = Boolean(wsFolder);
                    const pytestSessionArgs = snapshotExecutionAdditionalArgs(rootUri, this.configService, 'pytest-bdd', wsFolder);
                    const result = await this.pytestBddCollector({
                        trusted: true,
                        trigger: 'test_refresh',
                        workspaceFolder: wsFolder,
                        projectRootUri: rootUri,
                        projectRootPath: rootUri.scheme === 'file' ? rootUri.fsPath : undefined,
                        configService: this.configService,
                        additionalArguments: pytestSessionArgs.length > 0 ? pytestSessionArgs : undefined,
                        explicitInterpreter: options.explicitInterpreter,
                        extensionPath: options.extensionPath ?? this.extensionPath,
                        token
                    });
                    return this.commitPytestBddCollectionResult({
                        rootCanon,
                        rootUri,
                        expectedGeneration: generation,
                        hadWorkspaceFolder,
                        result,
                        token
                    });
                })
            );
            acceptedOrValidFailedRoots = rootOutcomes.filter(
                outcome => outcome === 'accepted' || outcome === 'failed_without_report'
            ).length;
        }

        if (this.disposed || token?.isCancellationRequested) {
            return;
        }
        if (attemptedPytestRoots > 0 && acceptedOrValidFailedRoots === 0) {
            return;
        }

        await this.discoverAllFilesInWorkspace(token);
    }

    private async parseTestsInDocumentContent(
        fileItem: vscode.TestItem,
        document: vscode.TextDocument,
        expectedGen?: number
    ) {
        if (this.disposed || !fileItem.uri) { return; }
        const targetKey = getCanonicalId(fileItem.uri);
        const parseGen = expectedGen ?? this.bumpFileParseGeneration(targetKey);
        try {
            const { document: docAST } = await astRepository.getAST(document);
            if (
                this.disposed ||
                this.fileParseGeneration.get(targetKey) !== parseGen ||
                this.controller.items.get(targetKey) !== fileItem
            ) {
                return;
            }

            let routing: PytestBddRoutingResult = { decision: 'behave' };
            if (this.pytestBddEditor) {
                routing = await this.pytestBddEditor.resolveRoutingForUri(fileItem.uri);
                if (
                    this.disposed ||
                    this.fileParseGeneration.get(targetKey) !== parseGen ||
                    this.controller.items.get(targetKey) !== fileItem
                ) {
                    return;
                }
            }

            this.clearExampleMetadataForFile(fileItem.id);
            this.clearFrameworkMetadataForFile(fileItem.id);
            fileItem.children.replace([]);
            fileItem.error = undefined;

            const fileName = getUriBaseName(fileItem.uri);
            const featureCanonical = canonicalizeResourceUri(targetKey);
            let pytestCollectionReport: PytestBddCollectionReport | undefined;
            let pytestCollectionIndex: PytestBddCollectionReportIndex | undefined;

            const parsedScenarios: Array<{ readonly line: number; readonly name: string; readonly isOutline: boolean }> = [];
            if (docAST?.feature?.children) {
                const featLang = typeof docAST.feature.language === 'string' ? docAST.feature.language : undefined;
                const pushParsedScenario = (sc: any) => {
                    if (typeof sc?.location?.line !== 'number') {
                        return;
                    }
                    const scIsOutline =
                        dialectService.isScenarioOutlineKeyword(sc.keyword, featLang) ||
                        (Array.isArray(sc.examples) && sc.examples.length > 0);
                    parsedScenarios.push({
                        line: sc.location.line,
                        name: String(sc.name || '').trim(),
                        isOutline: scIsOutline
                    });
                };
                for (const child of docAST.feature.children) {
                    if (child.scenario) {
                        pushParsedScenario(child.scenario);
                    } else if (child.rule && Array.isArray(child.rule.children)) {
                        for (const ruleChild of child.rule.children) {
                            if (ruleChild.scenario) {
                                pushParsedScenario(ruleChild.scenario);
                            }
                        }
                    }
                }
            }

            if (routing.decision === 'ambiguous') {
                const ambMeta = createAmbiguousItemMetadata(
                    routing.candidateFrameworkIds,
                    routing.remediation,
                    routing.snapshot.projectRootCanonicalUri
                );
                fileItem.description = `${fileName} · Ambiguous (${routing.candidateFrameworkIds.join(' vs ')})`;
                fileItem.error = ambMeta.nonRunnableReason;
                this.testItemFrameworkMetaById.set(fileItem.id, ambMeta);
            } else if (routing.decision === 'pytest-bdd') {
                const rootCanon = canonicalizeResourceUri(routing.snapshot.projectRootCanonicalUri);
                pytestCollectionReport = this.pytestBddCollectionReportsByRoot.get(rootCanon);
                pytestCollectionIndex = this.pytestBddCollectionIndexByRoot.get(rootCanon);
                const isRootStale = this.stalePytestBddRoots.has(rootCanon);
                const featureSummary = classifyPytestBddFeatureForTree({
                    fileName,
                    featureCanonicalUri: featureCanonical,
                    projectRootCanonicalUri: rootCanon,
                    bindingGraph: routing.snapshot.bindingGraph,
                    collectionReport: pytestCollectionReport,
                    collectionIndex: pytestCollectionIndex,
                    isCollectionStale: isRootStale,
                    parsedScenarios
                });
                fileItem.description = featureSummary.fileDescription;
                if (featureSummary.errorMessage) {
                    fileItem.error = featureSummary.errorMessage;
                }
                this.testItemFrameworkMetaById.set(fileItem.id, featureSummary.metadata);
            } else {
                fileItem.description = fileName;
                this.testItemFrameworkMetaById.set(fileItem.id, createBehaveItemMetadata());
            }

            if (!docAST?.feature) { return; }

            const feature = docAST.feature;
            const featureItem = this.controller.createTestItem(
                `${fileItem.id}#feature`,
                feature.name || 'Unnamed Feature',
                fileItem.uri
            );
            const fileMeta = this.testItemFrameworkMetaById.get(fileItem.id);
            if (routing.decision === 'pytest-bdd') {
                const rootCanon = canonicalizeResourceUri(routing.snapshot.projectRootCanonicalUri);
                const isRootStale = this.stalePytestBddRoots.has(rootCanon);
                const featureSummary = classifyPytestBddFeatureForTree({
                    fileName,
                    featureCanonicalUri: featureCanonical,
                    projectRootCanonicalUri: rootCanon,
                    bindingGraph: routing.snapshot.bindingGraph,
                    collectionReport: pytestCollectionReport,
                    collectionIndex: pytestCollectionIndex,
                    isCollectionStale: isRootStale,
                    parsedScenarios
                });
                featureItem.description = featureSummary.featureDescription;
                this.testItemFrameworkMetaById.set(featureItem.id, featureSummary.metadata);
            } else if (routing.decision === 'ambiguous' && fileMeta) {
                featureItem.description = 'Feature · Ambiguous';
                this.testItemFrameworkMetaById.set(featureItem.id, fileMeta);
            } else {
                featureItem.description = 'Feature';
                if (fileMeta) {
                    this.testItemFrameworkMetaById.set(featureItem.id, fileMeta);
                }
            }
            featureItem.sortText = String(feature.location.line).padStart(5, '0');
            const featureTags: string[] = (feature.tags && Array.isArray(feature.tags))
                ? feature.tags.map((t: any) => t.name)
                : [];
            if (featureTags.length > 0) {
                featureItem.tags = featureTags.map(name => new vscode.TestTag(name));
            }
            const fLine = feature.location.line - 1;
            featureItem.range = new vscode.Range(fLine, 0, fLine, 100);
            fileItem.children.add(featureItem);

            const featureLanguage = typeof feature.language === 'string' ? feature.language : undefined;
            const scenarioOrdByScope = new Map<string, number>();
            const ruleOrdByName = new Map<string, number>();
            const nextScenarioOrdinal = (ruleName: string | undefined, ruleOrd: number, scenarioName: string): number => {
                const key = JSON.stringify([ruleName ?? '', ruleOrd, scenarioName.trim()]);
                const ord = scenarioOrdByScope.get(key) ?? 0;
                scenarioOrdByScope.set(key, ord + 1);
                return ord;
            };

            const routingCtx =
                routing.decision === 'pytest-bdd'
                    ? {
                          kind: 'pytest-bdd' as const,
                          projectRootCanonicalUri: canonicalizeResourceUri(routing.snapshot.projectRootCanonicalUri),
                          bindingGraph: routing.snapshot.bindingGraph,
                          collectionReport: pytestCollectionReport,
                          collectionIndex: pytestCollectionIndex,
                          isCollectionStale: this.stalePytestBddRoots.has(
                              canonicalizeResourceUri(routing.snapshot.projectRootCanonicalUri)
                          )
                      }
                    : routing.decision === 'ambiguous' && fileMeta
                      ? { kind: 'ambiguous' as const, meta: fileMeta }
                      : { kind: 'behave' as const };

            for (const child of feature.children) {
                if (child.scenario) {
                    const scOrd = nextScenarioOrdinal(undefined, 0, String(child.scenario.name ?? ''));
                    this.addScenario(featureItem, child.scenario, fileItem.uri, featureTags, featureLanguage, scOrd, routingCtx);
                } else if (child.rule) {
                    const ruleName = String(child.rule.name ?? '').trim();
                    const ruleOrd = ruleOrdByName.get(ruleName) ?? 0;
                    ruleOrdByName.set(ruleName, ruleOrd + 1);
                    const ruleItem = this.controller.createTestItem(
                        `${fileItem.id}#rule:${child.rule.location.line}`,
                        child.rule.name || 'Unnamed Rule',
                        fileItem.uri
                    );
                    ruleItem.description = 'Rule';
                    ruleItem.sortText = String(child.rule.location.line).padStart(5, '0');
                    const ruleOwnTags: string[] = (child.rule.tags && Array.isArray(child.rule.tags))
                        ? child.rule.tags.map((t: any) => t.name)
                        : [];
                    const ruleEffectiveTags = mergeUniqueTags(featureTags, ruleOwnTags);
                    if (ruleEffectiveTags.length > 0) {
                        ruleItem.tags = ruleEffectiveTags.map(name => new vscode.TestTag(name));
                    }
                    const rLine = child.rule.location.line - 1;
                    ruleItem.range = new vscode.Range(rLine, 0, rLine, 100);
                    featureItem.children.add(ruleItem);
                    for (const ruleChild of child.rule.children) {
                        if (ruleChild.scenario) {
                            const scOrd = nextScenarioOrdinal(ruleName || undefined, ruleOrd, String(ruleChild.scenario.name ?? ''));
                            this.addScenario(ruleItem, ruleChild.scenario, fileItem.uri, ruleEffectiveTags, featureLanguage, scOrd, routingCtx);
                        }
                    }
                }
            }
        } catch (e) {
            logger.error(`Error parsing file for Test Explorer: ${e}`);
        }
    }

    private addScenario(
        parentItem: vscode.TestItem,
        scenario: any,
        uri: vscode.Uri,
        inheritedTags: string[] = [],
        featureLanguage?: string,
        scenarioOrdinal: number = 0,
        routingCtx?:
            | { readonly kind: 'behave' }
            | { readonly kind: 'ambiguous'; readonly meta: TestItemFrameworkMetadata }
            | {
                  readonly kind: 'pytest-bdd';
                  readonly projectRootCanonicalUri: string;
                  readonly bindingGraph: PytestBddBindingGraph;
                  readonly collectionReport?: PytestBddCollectionReport;
                  readonly collectionIndex?: PytestBddCollectionReportIndex;
                  readonly isCollectionStale?: boolean;
              }
    ) {
        const line = scenario.location.line;
        const isOutline =
            dialectService.isScenarioOutlineKeyword(scenario.keyword, featureLanguage) ||
            (Array.isArray(scenario.examples) && scenario.examples.length > 0);
        const canonicalFile = getCanonicalId(uri);
        const featureCanonical = canonicalizeResourceUri(canonicalFile);
        const scenarioName = String(scenario.name || '').trim();

        const scenarioItem = this.controller.createTestItem(
            `${canonicalFile}#scenario:${line}`,
            scenario.name || `Unnamed ${isOutline ? 'Outline' : 'Scenario'}`,
            uri
        );
        if (routingCtx?.kind === 'pytest-bdd') {
            const cls = classifyPytestBddScenarioOrExampleForTree({
                kind: isOutline ? 'outline' : 'scenario',
                featureCanonicalUri: featureCanonical,
                projectRootCanonicalUri: routingCtx.projectRootCanonicalUri,
                scenarioName,
                scenarioLine: line,
                scenarioOrdinal,
                bindingGraph: routingCtx.bindingGraph,
                collectionReport: routingCtx.collectionReport,
                collectionIndex: routingCtx.collectionIndex,
                isCollectionStale: routingCtx.isCollectionStale
            });
            scenarioItem.description = cls.description;
            this.testItemFrameworkMetaById.set(scenarioItem.id, cls.metadata);
        } else if (routingCtx?.kind === 'ambiguous') {
            scenarioItem.description = `${isOutline ? 'Scenario Outline' : 'Scenario'} · Ambiguous`;
            this.testItemFrameworkMetaById.set(scenarioItem.id, routingCtx.meta);
        } else {
            scenarioItem.description = isOutline ? 'Scenario Outline' : 'Scenario';
            this.testItemFrameworkMetaById.set(scenarioItem.id, createBehaveItemMetadata());
        }
        scenarioItem.sortText = String(line).padStart(5, '0');
        
        const scenarioOwnTags: string[] = (scenario.tags && Array.isArray(scenario.tags))
            ? scenario.tags.map((t: any) => t.name)
            : [];
        const effectiveScenarioTags = mergeUniqueTags(inheritedTags, scenarioOwnTags);
        if (effectiveScenarioTags.length > 0) {
            scenarioItem.tags = effectiveScenarioTags.map(name => new vscode.TestTag(name));
        }

        scenarioItem.range = new vscode.Range(line - 1, 0, line - 1, 100);
        parentItem.children.add(scenarioItem);

        // Expand each Examples table row as a child TestItem so they can be run individually.
        // When a Scenario Outline has multiple or named Examples tables, group rows under
        // an intermediate Examples node so each dataset is visually separated and runnable.
        if (isOutline && scenario.examples) {
            const shouldGroupExamples =
                scenario.examples.length > 1 ||
                scenario.examples.some((ex: any) => Boolean(ex.name && ex.name.trim()));

            // Pre-compute total outline row count and exact duplicate-value multiplicities
            // across all Examples blocks so duplicate rows map deterministically even under
            // parametrized fixtures or duplicate Python bindings.
            let totalOutlineRows = 0;
            const totalDupesByKey = new Map<string, number>();
            for (const exBlock of scenario.examples) {
                const hdr: string[] = (exBlock.tableHeader?.cells || []).map((c: any) => String(c.value ?? ''));
                const bodyRows: any[] = exBlock.tableBody || [];
                for (const r of bodyRows) {
                    const vals: string[] = (r.cells || []).map((c: any) => String(c.value ?? ''));
                    const key = buildOutlineRowValueKey(hdr, vals);
                    totalDupesByKey.set(key, (totalDupesByKey.get(key) ?? 0) + 1);
                    totalOutlineRows++;
                }
            }
            const seenDupesByKey = new Map<string, number>();
            let rowIndexInOutline = 0;

            for (let exIdx = 0; exIdx < scenario.examples.length; exIdx++) {
                const examplesBlock = scenario.examples[exIdx];
                const tableRows: any[] = examplesBlock.tableBody || [];
                const headerCells: string[] = (examplesBlock.tableHeader?.cells || []).map((c: any) => c.value);
                const examplesTags: string[] = (examplesBlock.tags && Array.isArray(examplesBlock.tags))
                    ? examplesBlock.tags.map((t: any) => t.name)
                    : [];
                const effectiveExampleTags = Array.from(new Set([...effectiveScenarioTags, ...examplesTags]));

                const exGroupName = (examplesBlock.name && examplesBlock.name.trim())
                    ? examplesBlock.name.trim()
                    : `Examples ${exIdx + 1}`;
                const exLine: number = examplesBlock.location?.line ?? line;
                let rowParent: vscode.TestItem = scenarioItem;
                if (shouldGroupExamples) {
                    const examplesItem = this.controller.createTestItem(
                        `${canonicalFile}#examples:${exLine}`,
                        exGroupName,
                        uri
                    );
                    examplesItem.description = 'Examples';
                    examplesItem.sortText = String(exLine).padStart(5, '0');
                    if (effectiveExampleTags.length > 0) {
                        examplesItem.tags = effectiveExampleTags.map(name => new vscode.TestTag(name));
                    }
                    examplesItem.range = new vscode.Range(exLine - 1, 0, exLine - 1, 100);
                    scenarioItem.children.add(examplesItem);
                    rowParent = examplesItem;
                }

                for (let rowIdx = 0; rowIdx < tableRows.length; rowIdx++) {
                    const row = tableRows[rowIdx];
                    const rowLine = row.location.line;
                    const cellValues: string[] = (row.cells || []).map((c: any) => String(c.value ?? ''));
                    const orderedColumns: string[] = headerCells.length > 0
                        ? [...headerCells]
                        : cellValues.map((_, i) => `col${i + 1}`);
                    const rowValueKey = buildOutlineRowValueKey(headerCells, cellValues);
                    const duplicateOccurrenceIndex = seenDupesByKey.get(rowValueKey) ?? 0;
                    seenDupesByKey.set(rowValueKey, duplicateOccurrenceIndex + 1);
                    const totalDuplicateOccurrences = totalDupesByKey.get(rowValueKey) ?? 1;

                    // Build a readable label using first two columns as preview
                    const preview = cellValues.slice(0, 2).map((v, i) => `${orderedColumns[i] ?? `col${i + 1}`}=${v}`).join(', ');
                    const fullRowValues = cellValues
                        .map((v, i) => `${orderedColumns[i] ?? `col${i + 1}`}=${v}`)
                        .join(' | ');
                    const exampleItem = this.controller.createTestItem(
                        `${canonicalFile}#scenario:${rowLine}`,
                        preview || `Row ${rowLine}`,
                        uri
                    );
                    if (routingCtx?.kind === 'pytest-bdd') {
                        const rowCls = classifyPytestBddScenarioOrExampleForTree({
                            kind: 'example',
                            featureCanonicalUri: featureCanonical,
                            projectRootCanonicalUri: routingCtx.projectRootCanonicalUri,
                            scenarioName,
                            scenarioLine: line,
                            scenarioOrdinal,
                            bindingGraph: routingCtx.bindingGraph,
                            collectionReport: routingCtx.collectionReport,
                            collectionIndex: routingCtx.collectionIndex,
                            isCollectionStale: routingCtx.isCollectionStale,
                            exampleRow: {
                                columns: [...headerCells],
                                values: cellValues,
                                rowIndexInOutline,
                                totalOutlineRows,
                                duplicateOccurrenceIndex,
                                totalDuplicateOccurrences
                            }
                        });
                        exampleItem.description = rowCls.description;
                        this.testItemFrameworkMetaById.set(exampleItem.id, rowCls.metadata);
                    } else if (routingCtx?.kind === 'ambiguous') {
                        exampleItem.description = 'Example · Ambiguous';
                        this.testItemFrameworkMetaById.set(exampleItem.id, routingCtx.meta);
                    } else {
                        exampleItem.description = 'Example';
                        this.testItemFrameworkMetaById.set(exampleItem.id, createBehaveItemMetadata());
                    }
                    rowIndexInOutline++;
                    exampleItem.sortText = String(rowLine).padStart(5, '0');
                    if (effectiveExampleTags.length > 0) {
                        exampleItem.tags = effectiveExampleTags.map(name => new vscode.TestTag(name));
                    }
                    exampleItem.range = new vscode.Range(rowLine - 1, 0, rowLine - 1, 100);
                    this.exampleMetaById.set(exampleItem.id, {
                        exampleGroup: exGroupName,
                        exampleGroupIndex: exIdx,
                        exampleGroupLine: exLine,
                        exampleRowIndex: rowIdx,
                        exampleColumns: orderedColumns,
                        exampleValues: cellValues,
                        exampleRowValues: fullRowValues || `Row ${rowLine}`
                    });
                    rowParent.children.add(exampleItem);
                }
            }
        }
    }

    private async resolveLiveTargetItem(
        uri: vscode.Uri,
        line: number | undefined,
        refreshedFiles?: Set<string>
    ): Promise<{ ok: true; item: vscode.TestItem } | { ok: false; reason: string }> {
        if (await isDeletedWorkspaceFeatureFile(uri)) {
            this.controller.items.delete(getCanonicalId(uri));
            return {
                ok: false,
                reason: `Source feature file no longer exists on disk (${getUriBaseName(uri)}).`
            };
        }

        const canonical = getCanonicalId(uri);
        const fileItem = this.getOrCreateFile(uri);
        if (!refreshedFiles || !refreshedFiles.has(canonical)) {
            await this.parseTestsInFileContents(fileItem);
            refreshedFiles?.add(canonical);
        }

        if (line !== undefined) {
            const exact = this.findItemByLineRecursive(fileItem, line);
            if (!exact) {
                return {
                    ok: false,
                    reason: `Exact test item at line ${line} could not be resolved (the file may have been edited). Refusing to broaden execution scope.`
                };
            }
            return { ok: true, item: exact };
        }

        const leaves = this.collectExecutableLeafItems([fileItem]);
        if (leaves.length === 0) {
            return {
                ok: false,
                reason: `Feature "${fileItem.label}" contains no executable scenarios.`
            };
        }
        return { ok: true, item: fileItem };
    }

    /**
     * Reuses the existing TestController run pipeline to re-execute a specific
     * feature, scenario, or Scenario Outline example row without duplicating execution logic.
     */
    public async rerunTarget(uri: vscode.Uri, line?: number): Promise<{ executed: boolean; reason?: string }> {
        return this.executeTargetedItem(uri, line, 'run');
    }

    /**
     * Reuses the existing TestController run pipeline to re-execute a batch of
     * specific scenarios or Scenario Outline example rows in a single TestRun.
     */
    public async rerunTargets(
        targets: Array<{ uri: vscode.Uri; line?: number }>
    ): Promise<{ executed: boolean; resolvedCount: number; skippedCount: number; reason?: string }> {
        if (!requireWorkspaceTrust('execution')) {
            return { executed: false, resolvedCount: 0, skippedCount: targets.length, reason: 'Workspace is untrusted.' };
        }
        if (targets.length === 0) {
            return { executed: false, resolvedCount: 0, skippedCount: 0, reason: 'No targets to rerun.' };
        }

        const resolvedItems: vscode.TestItem[] = [];
        const seen = new Set<string>();
        const refreshedFiles = new Set<string>();
        let skippedCount = 0;
        let lastFailureReason: string | undefined;

        for (const t of targets) {
            const resolved = await this.resolveLiveTargetItem(t.uri, t.line, refreshedFiles);
            if (!resolved.ok) {
                skippedCount++;
                lastFailureReason = resolved.reason;
                continue;
            }
            if (!seen.has(resolved.item.id)) {
                seen.add(resolved.item.id);
                resolvedItems.push(resolved.item);
            }
        }

        if (resolvedItems.length === 0) {
            return {
                executed: false,
                resolvedCount: 0,
                skippedCount,
                reason: lastFailureReason || 'None of the selected scenarios could be resolved to exact test items. Refusing to broaden execution scope.'
            };
        }

        const cts = new vscode.CancellationTokenSource();
        const scopedUris = new Set<string>(
            resolvedItems.map(it => it.uri ? getCanonicalId(it.uri) : it.id)
        );
        this.activeCancellationSources.set(cts, scopedUris);
        try {
            const request = new vscode.TestRunRequest(resolvedItems);
            const ran = await this.runHandler(request, cts.token, 'run');
            return {
                executed: ran,
                resolvedCount: ran ? resolvedItems.length : 0,
                skippedCount,
                reason: ran ? undefined : 'Target execution could not be started.'
            };
        } finally {
            this.activeCancellationSources.delete(cts);
            cts.dispose();
        }
    }

    /**
     * Re-executes the exact original TestItem selection (and exclusions) of a
     * previously recorded run after re-validating every source target on disk.
     */
    public async rerunRun(runId: string): Promise<{ executed: boolean; reason?: string }> {
        if (!requireWorkspaceTrust('execution')) {
            return { executed: false, reason: 'Workspace is untrusted.' };
        }
        const origin = this.runOriginItems.get(runId);
        if (!origin || origin.targets.length === 0) {
            return { executed: false, reason: 'Original run targets are no longer retained.' };
        }

        const refreshedFiles = new Set<string>();
        const liveItems: vscode.TestItem[] = [];
        const seen = new Set<string>();
        let lastFailureReason: string | undefined;

        for (const t of origin.targets) {
            const resolved = await this.resolveLiveTargetItem(t.uri, t.line, refreshedFiles);
            if (!resolved.ok) {
                lastFailureReason = resolved.reason;
                continue;
            }
            if (!seen.has(resolved.item.id)) {
                seen.add(resolved.item.id);
                liveItems.push(resolved.item);
            }
        }

        if (liveItems.length === 0) {
            return {
                executed: false,
                reason: lastFailureReason || 'Original run targets are no longer available (source files may have been deleted or modified). Refusing to broaden execution scope.'
            };
        }

        const liveExcluded: vscode.TestItem[] = [];
        const seenExcludedIds = new Set<string>();
        if (origin.excludedIds.size > 0) {
            const collectExcluded = (node: vscode.TestItem) => {
                if (origin.excludedIds.has(node.id)) {
                    if (!seenExcludedIds.has(node.id)) {
                        seenExcludedIds.add(node.id);
                        liveExcluded.push(node);
                    }
                    return;
                }
                node.children.forEach(collectExcluded);
            };
            liveItems.forEach(collectExcluded);
            if (seenExcludedIds.size < origin.excludedIds.size) {
                this.controller.items.forEach(collectExcluded);
            }
        }

        const cts = new vscode.CancellationTokenSource();
        const scopedUris = new Set<string>(
            liveItems.map(it => it.uri ? getCanonicalId(it.uri) : it.id)
        );
        this.activeCancellationSources.set(cts, scopedUris);
        try {
            const request = new vscode.TestRunRequest(liveItems, liveExcluded.length > 0 ? liveExcluded : undefined);
            const ran = await this.runHandler(request, cts.token, 'run');
            return ran
                ? { executed: true }
                : { executed: false, reason: 'No executable targets remained after applying exclusions.' };
        } finally {
            this.activeCancellationSources.delete(cts);
            cts.dispose();
        }
    }

    /**
     * Reuses the existing TestController debug pipeline to debug a specific
     * feature, scenario, or Scenario Outline example row.
     */
    public async debugTarget(uri: vscode.Uri, line?: number): Promise<{ executed: boolean; reason?: string }> {
        return this.executeTargetedItem(uri, line, 'debug');
    }

    private async executeTargetedItem(
        uri: vscode.Uri,
        line: number | undefined,
        mode: 'run' | 'debug'
    ): Promise<{ executed: boolean; reason?: string }> {
        if (!requireWorkspaceTrust(mode === 'debug' ? 'debug' : 'execution')) {
            return { executed: false, reason: 'Workspace is untrusted.' };
        }
        const resolved = await this.resolveLiveTargetItem(uri, line);
        if (!resolved.ok) {
            return { executed: false, reason: resolved.reason };
        }

        let target = resolved.item;
        const staleRecollect = await this.recollectStalePytestBddItems([target]);
        if (!staleRecollect.ok) {
            vscode.window.showWarningMessage(staleRecollect.reason);
            return { executed: false, reason: staleRecollect.reason };
        }
        target = staleRecollect.items[0];

        const frameworkBlock = this.checkFrameworkExecutionGate(target, mode);
        if (frameworkBlock) {
            vscode.window.showWarningMessage(frameworkBlock);
            return { executed: false, reason: frameworkBlock };
        }
        const targetFolder = target.uri ? vscode.workspace.getWorkspaceFolder(target.uri) : vscode.workspace.getWorkspaceFolder(uri);
        const targetMeta = this.getTestItemFrameworkMetadata(target);
        const adapter =
            targetMeta?.frameworkId === 'pytest-bdd'
                ? this.adapterRegistry.resolveByFrameworkKey('pytest-bdd') ??
                  this.adapterRegistry.resolve(target.uri ?? uri, targetFolder)
                : this.adapterRegistry.resolve(target.uri ?? uri, targetFolder);

        if (mode === 'debug' && (!adapter.capabilities.debugging || typeof adapter.debugTarget !== 'function')) {
            const reason = `Debugging is not supported by the "${adapter.displayName}" execution adapter.`;
            vscode.window.showWarningMessage(reason);
            return { executed: false, reason };
        }
        if (isTestItemKind(target, 'Example') && !adapter.capabilities.outlineExampleGranularity) {
            const reason = `Scenario Outline example row execution is not supported by the "${adapter.displayName}" execution adapter.`;
            vscode.window.showWarningMessage(reason);
            return { executed: false, reason };
        }
        if (mode === 'debug' && target.id.includes('#examples:')) {
            const rowCount = this.collectExecutableLeafItems([target]).length;
            if (rowCount !== 1) {
                return {
                    executed: false,
                    reason: 'Debugging an Examples table directly is not supported; select a single Scenario Outline example row to debug.'
                };
            }
        }

        const cts = new vscode.CancellationTokenSource();
        const scopedUris = new Set<string>([getCanonicalId(target.uri ?? uri)]);
        this.activeCancellationSources.set(cts, scopedUris);
        try {
            const request = new vscode.TestRunRequest([target]);
            const ran = await this.runHandler(request, cts.token, mode);
            return ran
                ? { executed: true }
                : {
                    executed: false,
                    reason: mode === 'debug'
                        ? 'Debug session could not be started for the selected target.'
                        : 'Target execution could not be started.'
                };
        } finally {
            this.activeCancellationSources.delete(cts);
            cts.dispose();
        }
    }

    private findItemByIdExactRecursive(parent: vscode.TestItem, targetId: string): vscode.TestItem | undefined {
        if (parent.id === targetId && !parent.id.includes('#error:')) {
            return parent;
        }
        for (const [, child] of parent.children) {
            const found = this.findItemByIdExactRecursive(child, targetId);
            if (found) {
                return found;
            }
        }
        return undefined;
    }

    /**
     * When any selected `pytest-bdd` TestItem belongs to a project root whose cached
     * collection was marked stale after workspace edits, triggers scoped trusted
     * recollection for those roots and re-resolves every selected item by exact ID.
     * Refuses vanished or unmapped targets rather than broadening execution scope.
     */
    private resolveProjectRootUri(
        projectRootCanonicalUri: string | undefined,
        folder?: vscode.WorkspaceFolder
    ): vscode.Uri | undefined {
        if (!projectRootCanonicalUri) {
            return undefined;
        }
        if (folder && ResourceIdentity.areEqual(folder.uri, projectRootCanonicalUri)) {
            return folder.uri;
        }
        return vscode.Uri.parse(projectRootCanonicalUri);
    }

    private async recollectStalePytestBddItems(
        items: readonly vscode.TestItem[],
        token?: vscode.CancellationToken
    ): Promise<{ readonly ok: true; readonly items: vscode.TestItem[] } | { readonly ok: false; readonly reason: string }> {
        const staleRootsToCollect = new Map<string, vscode.Uri>();
        for (const item of items) {
            const meta = this.getTestItemFrameworkMetadata(item);
            if (meta?.frameworkId !== 'pytest-bdd' || !meta.projectRootCanonicalUri) {
                continue;
            }
            const rootCanon = canonicalizeResourceUri(meta.projectRootCanonicalUri);
            const needsRecollect = Boolean(meta.stale || this.stalePytestBddRoots.has(rootCanon));
            if (needsRecollect && !staleRootsToCollect.has(rootCanon)) {
                const itemFolder = item.uri ? vscode.workspace.getWorkspaceFolder(item.uri) : undefined;
                const resolvedRootUri = this.resolveProjectRootUri(meta.projectRootCanonicalUri, itemFolder);
                if (resolvedRootUri) {
                    staleRootsToCollect.set(rootCanon, resolvedRootUri);
                }
            }
        }

        if (staleRootsToCollect.size === 0) {
            return { ok: true, items: [...items] };
        }

        if (!vscode.workspace.isTrusted) {
            return {
                ok: false,
                reason: 'Collected pytest-bdd nodeids are stale and workspace is untrusted; cannot recollect safely.'
            };
        }

        if (token?.isCancellationRequested) {
            return { ok: false, reason: 'pytest-bdd recollection was cancelled.' };
        }

        this.pytestBddEditor?.invalidateAll();

        for (const [rootCanon, rootUri] of staleRootsToCollect.entries()) {
            if (this.disposed || token?.isCancellationRequested) {
                return { ok: false, reason: 'pytest-bdd recollection was cancelled.' };
            }
            const generation = this.bumpPytestBddCollectionGeneration(rootCanon);
            const wsFolder = vscode.workspace.getWorkspaceFolder(rootUri);
            const hadWorkspaceFolder = Boolean(wsFolder);
            const pytestSessionArgs = snapshotExecutionAdditionalArgs(rootUri, this.configService, 'pytest-bdd', wsFolder);
            const result = await this.pytestBddCollector({
                trusted: true,
                trigger: 'user_action',
                workspaceFolder: wsFolder,
                projectRootUri: rootUri,
                projectRootPath: rootUri.scheme === 'file' ? rootUri.fsPath : undefined,
                configService: this.configService,
                additionalArguments: pytestSessionArgs.length > 0 ? pytestSessionArgs : undefined,
                extensionPath: this.extensionPath,
                token
            });
            const outcome = this.commitPytestBddCollectionResult({
                rootCanon,
                rootUri,
                expectedGeneration: generation,
                hadWorkspaceFolder,
                result,
                token
            });
            if (outcome === 'rejected_stale_or_cancelled') {
                return {
                    ok: false,
                    reason: token?.isCancellationRequested
                        ? 'pytest-bdd recollection was cancelled.'
                        : 'pytest-bdd recollection was superseded by a newer change or refresh; refusing to run stale nodeids.'
                };
            }
            if (outcome === 'failed_without_report') {
                await this.rebuildItemsUnderPytestBddRoot(
                    rootCanon,
                    generation,
                    rootUri,
                    hadWorkspaceFolder,
                    token
                );
                return {
                    ok: false,
                    reason:
                        result.message ||
                        'pytest-bdd recollection failed after workspace edits; refusing to run stale nodeids.'
                };
            }
            const rebuiltCurrent = await this.rebuildItemsUnderPytestBddRoot(
                rootCanon,
                generation,
                rootUri,
                hadWorkspaceFolder,
                token
            );
            if (!rebuiltCurrent) {
                return {
                    ok: false,
                    reason: 'pytest-bdd recollection was superseded or cancelled while refreshing test items.'
                };
            }
        }

        const refreshedItems: vscode.TestItem[] = [];
        for (const orig of items) {
            if (!orig.uri) {
                refreshedItems.push(orig);
                continue;
            }
            const fileItem = this.controller.items.get(getCanonicalId(orig.uri));
            if (!fileItem) {
                return {
                    ok: false,
                    reason: `Selected test "${orig.label}" no longer exists after pytest-bdd recollection. Refusing to broaden execution scope.`
                };
            }
            const fresh = this.findItemByIdExactRecursive(fileItem, orig.id);
            if (!fresh) {
                return {
                    ok: false,
                    reason: `Selected test "${orig.label}" shifted or disappeared after pytest-bdd recollection. Refusing to broaden execution scope.`
                };
            }
            refreshedItems.push(fresh);
        }

        return { ok: true, items: refreshedItems };
    }

    private toPytestBddSelectionTargetInput(item: vscode.TestItem): PytestBddSelectionTargetInput | undefined {
        const meta = this.getTestItemFrameworkMetadata(item);
        if (!meta || meta.frameworkId === 'behave') {
            return undefined;
        }
        return {
            id: item.id,
            label: item.label,
            frameworkId: meta.frameworkId,
            projectRootCanonicalUri: meta.projectRootCanonicalUri,
            state: meta.state,
            runnable: meta.runnable,
            nonRunnableReason: meta.nonRunnableReason,
            collectedNodeIds: meta.collectedNodeIds,
            stale: meta.stale,
            fixtureMultiplicationFactor: meta.fixtureMultiplicationFactor
        };
    }

    private findItemByLineRecursive(parent: vscode.TestItem, line: number): vscode.TestItem | undefined {
        const itemLine = extractLineFromId(parent.id);
        if (itemLine === line && !parent.id.includes('#error:')) {
            return parent;
        }
        for (const [, child] of parent.children) {
            const found = this.findItemByLineRecursive(child, line);
            if (found) {
                return found;
            }
        }
        return undefined;
    }

    private collectExecutableLeafItems(roots: vscode.TestItem[]): vscode.TestItem[] {
        const result: vscode.TestItem[] = [];
        const seen = new Set<string>();

        const visit = (node: vscode.TestItem) => {
            if (node.id.includes('#error:')) {
                return;
            }
            const realChildren: vscode.TestItem[] = [];
            node.children.forEach(child => {
                if (!child.id.includes('#error:')) {
                    realChildren.push(child);
                }
            });

            if (realChildren.length === 0) {
                if (
                    node.id.includes('#scenario:') &&
                    !isTestItemKind(node, 'Scenario Outline') &&
                    !seen.has(node.id)
                ) {
                    seen.add(node.id);
                    result.push(node);
                }
                return;
            }
            for (const child of realChildren) {
                visit(child);
            }
        };

        for (const root of roots) {
            visit(root);
        }
        return result;
    }

    public getAdapterRegistry(): ExecutionAdapterRegistry {
        return this.adapterRegistry;
    }

    public resolveAdapter(
        uri: vscode.Uri | undefined,
        workspaceFolder?: vscode.WorkspaceFolder
    ): ExecutionAdapter {
        return this.adapterRegistry.resolve(uri, workspaceFolder);
    }

    private checkFrameworkExecutionGate(
        item: vscode.TestItem,
        mode: 'run' | 'debug'
    ): string | undefined {
        const meta = this.getTestItemFrameworkMetadata(item);
        if (!meta || meta.frameworkId === 'behave') {
            return undefined;
        }
        if (meta.frameworkId === 'ambiguous') {
            return (
                meta.nonRunnableReason ||
                'Cannot run tests while BDD framework ownership is ambiguous. Select an explicit framework in gherkinPowerTools.framework.'
            );
        }
        if (mode === 'debug') {
            const pytestAdapter = this.adapterRegistry.resolveByFrameworkKey('pytest-bdd');
            const supportsDebug = Boolean(
                pytestAdapter &&
                    pytestAdapter.capabilities.debugging &&
                    typeof pytestAdapter.debugTarget === 'function'
            );
            if (!supportsDebug) {
                return (
                    pytestAdapter?.getDebugUnavailableReason?.() ||
                    'Debugging is not supported for pytest-bdd yet. Install the Python Debugger extension (ms-python.debugpy or ms-python.python) or switch to a supported debugging adapter.'
                );
            }
        }
        if (!meta.runnable || meta.collectedNodeIds.length === 0) {
            return (
                meta.nonRunnableReason ||
                'Cannot run pytest-bdd scenario before exact pytest nodeid mapping is collected. Refresh Testing Explorer in a trusted workspace first.'
            );
        }
        const pytestAdapter = this.adapterRegistry.resolveByFrameworkKey('pytest-bdd');
        if (!pytestAdapter) {
            return `Exact pytest-bdd nodeid mapping is ready (${meta.collectedNodeIds.length} nodeid(s)), but no pytest-bdd execution adapter is registered yet. Refusing to fall back to Behave.`;
        }
        if (item.uri) {
            const itemFolder = vscode.workspace.getWorkspaceFolder(item.uri);
            const effectiveConfig =
                typeof this.configService?.getEffectivePytestConfig === 'function'
                    ? this.configService.getEffectivePytestConfig(item.uri)
                    : undefined;
            const projectRootUri = this.resolveProjectRootUri(meta.projectRootCanonicalUri, itemFolder);
            const cwd =
                (projectRootUri?.scheme === 'file' ? projectRootUri.fsPath : undefined) ||
                effectiveConfig?.resolvedRootDir ||
                itemFolder?.uri.fsPath ||
                (item.uri.scheme === 'file' ? path.dirname(item.uri.fsPath) : undefined);
            const snapshottedArgs = snapshotExecutionAdditionalArgs(
                item.uri,
                this.configService,
                'pytest-bdd',
                itemFolder
            );
            const modeEval = evaluatePytestExecutionMode({
                operation: mode,
                cwd,
                configFile: effectiveConfig?.resolvedConfigFile,
                additionalArguments: snapshottedArgs,
                env: process.env
            });
            if (!modeEval.supported) {
                return `${modeEval.summaryMessage} ${modeEval.guidance ?? ''}`.trim();
            }
        }
        return undefined;
    }

    private describeExecutableItem(item: vscode.TestItem): ExecutionScenarioDescriptor {
        const line = extractLineFromId(item.id);
        const isOutlineExample = isTestItemKind(item, 'Example');

        let featureName = item.uri ? getUriBaseName(item.uri) : 'Feature';
        let featureId = item.uri ? getCanonicalId(item.uri) : item.id;
        let ruleName: string | undefined;
        let scenarioName = item.label;
        let scenarioId = item.id;
        let exampleId: string | undefined;
        let exampleGroup: string | undefined;
        let exampleGroupIndex: number | undefined;
        let exampleGroupLine: number | undefined;
        let exampleRowIndex: number | undefined;
        let exampleLabel: string | undefined;
        let exampleRowValues: string | undefined;
        let exampleColumns: string[] | undefined;
        let exampleValues: string[] | undefined;

        if (isOutlineExample) {
            exampleId = item.id;
            exampleLabel = item.label;
            const meta = this.exampleMetaById.get(item.id);
            if (meta) {
                exampleGroup = meta.exampleGroup;
                exampleGroupIndex = meta.exampleGroupIndex;
                exampleGroupLine = meta.exampleGroupLine;
                exampleRowIndex = meta.exampleRowIndex;
                exampleColumns = [...meta.exampleColumns];
                exampleValues = [...meta.exampleValues];
                exampleRowValues = meta.exampleRowValues;
            }
        }

        let cursor: vscode.TestItem | undefined = item.parent;
        while (cursor) {
            if (isOutlineExample && isTestItemKind(cursor, 'Examples')) {
                if (!exampleGroup) {
                    exampleGroup = cursor.label;
                }
            } else if (isOutlineExample && isTestItemKind(cursor, 'Scenario Outline')) {
                scenarioName = cursor.label;
                scenarioId = cursor.id;
            } else if (isTestItemKind(cursor, 'Rule')) {
                ruleName = cursor.label;
            } else if (isTestItemKind(cursor, 'Feature')) {
                featureName = cursor.label;
                featureId = cursor.id;
            }
            cursor = cursor.parent;
        }

        const tags = Array.isArray(item.tags) && item.tags.length > 0
            ? item.tags.map(t => t.id)
            : undefined;

        return {
            id: item.id,
            testItemId: item.id,
            featureId,
            featureName,
            featureUri: item.uri?.toString(),
            ruleName,
            scenarioId,
            scenarioName,
            exampleId,
            exampleGroup,
            exampleGroupIndex,
            exampleGroupLine,
            exampleRowIndex,
            exampleLabel,
            exampleRowValues,
            exampleColumns,
            exampleValues,
            isOutlineExample,
            tags,
            line
        };
    }

    private buildRunDisplayName(itemsToRun: vscode.TestItem[], leafItems: vscode.TestItem[]): string {
        if (itemsToRun.length === 1) {
            const single = itemsToRun[0];
            if (isTestItemKind(single, 'Example') && single.parent) {
                const outline = isTestItemKind(single.parent, 'Examples') && single.parent.parent
                    ? single.parent.parent
                    : single.parent;
                return `${outline.label} (${single.label})`;
            }
            return single.label;
        }
        if (leafItems.length > 0) {
            return `${leafItems.length} test cases`;
        }
        return itemsToRun.length > 0 ? `${itemsToRun.length} targets` : 'Workspace test run';
    }

    private async runHandler(
        request: vscode.TestRunRequest,
        token: vscode.CancellationToken,
        mode: 'run' | 'debug' | 'edit'
    ): Promise<boolean> {
        if (!requireWorkspaceTrust(mode === 'debug' ? 'debug' : 'execution')) {
            return false;
        }

        const includeRoots: vscode.TestItem[] = [];
        if (request.include) {
            includeRoots.push(...request.include);
        } else {
            this.controller.items.forEach(item => includeRoots.push(item));
        }

        const excludedIds = new Set<string>(request.exclude?.map(i => i.id) ?? []);
        const hasExcludedDescendant = (node: vscode.TestItem): boolean => {
            if (excludedIds.has(node.id)) {
                return true;
            }
            let found = false;
            node.children.forEach(child => {
                if (!found && !child.id.includes('#error:') && hasExcludedDescendant(child)) {
                    found = true;
                }
            });
            return found;
        };

        // Resolve exact execution targets honoring `request.exclude` and decomposing
        // `#examples:` tables or partially-excluded containers into exact non-excluded
        // subtrees/leaves so excluded tests are never executed and scope is never broadened.
        const executionItems: vscode.TestItem[] = [];
        const seenExecutionIds = new Set<string>();
        const collectExecutionTargets = (node: vscode.TestItem) => {
            if (node.id.includes('#error:') || excludedIds.has(node.id)) {
                return;
            }
            const realChildren: vscode.TestItem[] = [];
            node.children.forEach(child => {
                if (!child.id.includes('#error:')) {
                    realChildren.push(child);
                }
            });

            if (node.id.includes('#examples:')) {
                for (const child of realChildren) {
                    collectExecutionTargets(child);
                }
                return;
            }

            if (isTestItemKind(node, 'Scenario Outline')) {
                const outlineLeaves = this.collectExecutableLeafItems([node]);
                if (outlineLeaves.length === 0) {
                    return; // Empty Examples table(s): no executable rows
                }
            }

            if (realChildren.length > 0 && hasExcludedDescendant(node)) {
                for (const child of realChildren) {
                    collectExecutionTargets(child);
                }
                return;
            }

            if (!seenExecutionIds.has(node.id)) {
                seenExecutionIds.add(node.id);
                executionItems.push(node);
            }
        };
        for (const root of includeRoots) {
            if (root.id.includes('#error:')) {
                if (!excludedIds.has(root.id) && root.parent) {
                    collectExecutionTargets(root.parent);
                }
                continue;
            }
            collectExecutionTargets(root);
        }

        if (token.isCancellationRequested) {
            if (mode === 'run') {
                const cancelledRun = this.controller.createTestRun(request);
                cancelledRun.end();
            }
            return false;
        }

        if (mode === 'edit') {
            const firstUri = executionItems[0]?.uri ?? includeRoots[0]?.uri;
            if (firstUri) {
                await vscode.commands.executeCommand('gherkinPowerTools.runScenarioWithArgs', firstUri, undefined);
            }
            return true;
        }

        if (executionItems.length === 0) {
            return false;
        }

        let resolvedExecutionItems: vscode.TestItem[] = executionItems;
        if (mode === 'run' || mode === 'debug') {
            const recollected = await this.recollectStalePytestBddItems(executionItems, token);
            if (!recollected.ok) {
                vscode.window.showWarningMessage(recollected.reason);
                return false;
            }
            resolvedExecutionItems = recollected.items;
        }

        const excludedPytestTargets: PytestBddSelectionTargetInput[] = [];
        if (request.exclude && request.exclude.length > 0) {
            for (const exItem of request.exclude) {
                const exInput = this.toPytestBddSelectionTargetInput(exItem);
                if (exInput) {
                    excludedPytestTargets.push(exInput);
                }
            }
        }

        const resolveTargetLine = (item: vscode.TestItem): number | undefined => {
            return extractLineFromId(item.id);
        };

        // Validate adapter support and synchronously reserve scoped execution slots
        // BEFORE any async filesystem check or native TestRun creation so concurrent
        // requests for the same target cannot race into duplicate processes or create
        // orphan TestRun instances.
        const itemReservations = new Map<vscode.TestItem, ExecutionReservation>();
        const releaseAllReservations = () => {
            for (const reservation of itemReservations.values()) {
                reservation.release();
            }
            itemReservations.clear();
        };

        const exactPytestNodeIdsByItem = new Map<vscode.TestItem, readonly string[]>();
        let candidateItems: vscode.TestItem[] = resolvedExecutionItems;
        if (mode === 'run') {
            const supportedItems: vscode.TestItem[] = [];
            let unsupportedOutlineAdapterName: string | undefined;
            let firstFrameworkBlockReason: string | undefined;
            let blockedFrameworkCount = 0;
            for (const item of resolvedExecutionItems) {
                const frameworkBlock = this.checkFrameworkExecutionGate(item, 'run');
                if (frameworkBlock) {
                    blockedFrameworkCount++;
                    if (!firstFrameworkBlockReason) {
                        firstFrameworkBlockReason = frameworkBlock;
                    }
                    continue;
                }
                const itemFolder = item.uri ? vscode.workspace.getWorkspaceFolder(item.uri) : undefined;
                const itemMeta = this.getTestItemFrameworkMetadata(item);
                if (itemMeta?.frameworkId === 'pytest-bdd') {
                    const targetInput = this.toPytestBddSelectionTargetInput(item);
                    const plan = resolvePytestBddSelectionPlan({
                        includedTargets: targetInput ? [targetInput] : [],
                        excludedTargets: excludedPytestTargets,
                        staleRootCanonicalUris: this.stalePytestBddRoots
                    });
                    if (!plan.ok) {
                        blockedFrameworkCount++;
                        if (!firstFrameworkBlockReason) {
                            firstFrameworkBlockReason = plan.reason;
                        }
                        continue;
                    }
                    exactPytestNodeIdsByItem.set(item, plan.nodeIds);
                }
                const itemAdapter =
                    itemMeta?.frameworkId === 'pytest-bdd'
                        ? this.adapterRegistry.resolveByFrameworkKey('pytest-bdd') ?? this.adapterRegistry.resolve(item.uri, itemFolder)
                        : this.adapterRegistry.resolve(item.uri, itemFolder);
                if (isTestItemKind(item, 'Example') && !itemAdapter.capabilities.outlineExampleGranularity) {
                    unsupportedOutlineAdapterName = itemAdapter.displayName;
                    continue;
                }
                supportedItems.push(item);
            }
            if (supportedItems.length === 0 && firstFrameworkBlockReason) {
                vscode.window.showWarningMessage(firstFrameworkBlockReason);
                return false;
            }
            if (blockedFrameworkCount > 0 && firstFrameworkBlockReason) {
                vscode.window.showWarningMessage(firstFrameworkBlockReason);
            }
            if (supportedItems.length === 0 && unsupportedOutlineAdapterName) {
                vscode.window.showWarningMessage(
                    `Scenario Outline example row execution is not supported by the "${unsupportedOutlineAdapterName}" execution adapter.`
                );
                return false;
            }

            const reservedItems: vscode.TestItem[] = [];
            let runnableWithUriCount = 0;
            for (const item of supportedItems) {
                if (!item.uri) {
                    continue;
                }
                runnableWithUriCount++;
                const targetLine = resolveTargetLine(item);
                const itemFolder = vscode.workspace.getWorkspaceFolder(item.uri);
                const reservation = tryReserveExecution(item.uri, targetLine, 'testrun', itemFolder);
                if (reservation) {
                    itemReservations.set(item, reservation);
                    reservedItems.push(item);
                }
            }
            if (runnableWithUriCount > 0 && reservedItems.length === 0) {
                vscode.window.showWarningMessage('This test is already running.');
                return false;
            }
            candidateItems = reservedItems;
        }

        // Filter out targets whose source feature files were deleted from disk,
        // releasing any reservation held for a deleted target immediately.
        const missingFiles: string[] = [];
        const liveExecutionItems: vscode.TestItem[] = [];
        try {
            for (const item of candidateItems) {
                if (item.uri && await isDeletedWorkspaceFeatureFile(item.uri)) {
                    const staleReservation = itemReservations.get(item);
                    if (staleReservation) {
                        staleReservation.release();
                        itemReservations.delete(item);
                    }
                    this.controller.items.delete(getCanonicalId(item.uri));
                    const name = getUriBaseName(item.uri);
                    if (!missingFiles.includes(name)) {
                        missingFiles.push(name);
                    }
                    continue;
                }
                liveExecutionItems.push(item);
            }
        } catch (err) {
            releaseAllReservations();
            throw err;
        }

        if (missingFiles.length > 0 && liveExecutionItems.length === 0) {
            releaseAllReservations();
            vscode.window.showWarningMessage(
                `Source feature file no longer exists on disk: ${missingFiles.join(', ')}.`
            );
            return false;
        }

        if (liveExecutionItems.length === 0 || token.isCancellationRequested) {
            releaseAllReservations();
            return false;
        }

        if (mode === 'debug' && liveExecutionItems.length > 1) {
            vscode.window.showWarningMessage(
                'Debugging supports a single feature, scenario, or Scenario Outline example row at a time. Select one target to debug.'
            );
            return false;
        }

        if (mode === 'debug') {
            const debugTarget = liveExecutionItems[0];
            const debugFrameworkBlock = this.checkFrameworkExecutionGate(debugTarget, 'debug');
            if (debugFrameworkBlock) {
                vscode.window.showWarningMessage(debugFrameworkBlock);
                return false;
            }
            const debugFolder = debugTarget.uri ? vscode.workspace.getWorkspaceFolder(debugTarget.uri) : undefined;
            const debugMeta = this.getTestItemFrameworkMetadata(debugTarget);
            if (debugMeta?.frameworkId === 'pytest-bdd') {
                const targetInput = this.toPytestBddSelectionTargetInput(debugTarget);
                const plan = resolvePytestBddSelectionPlan({
                    includedTargets: targetInput ? [targetInput] : [],
                    excludedTargets: excludedPytestTargets,
                    staleRootCanonicalUris: this.stalePytestBddRoots
                });
                if (!plan.ok) {
                    vscode.window.showWarningMessage(plan.reason);
                    return false;
                }
                exactPytestNodeIdsByItem.set(debugTarget, plan.nodeIds);
            }
            const debugAdapter =
                debugMeta?.frameworkId === 'pytest-bdd'
                    ? this.adapterRegistry.resolveByFrameworkKey('pytest-bdd') ??
                      this.adapterRegistry.resolve(debugTarget.uri, debugFolder)
                    : this.adapterRegistry.resolve(debugTarget.uri, debugFolder);
            if (!debugAdapter.capabilities.debugging || typeof debugAdapter.debugTarget !== 'function') {
                vscode.window.showWarningMessage(
                    debugAdapter.getDebugUnavailableReason?.() ||
                        `Debugging is not supported by the "${debugAdapter.displayName}" execution adapter.`
                );
                return false;
            }
            if (isTestItemKind(debugTarget, 'Example') && !debugAdapter.capabilities.outlineExampleGranularity) {
                vscode.window.showWarningMessage(
                    `Scenario Outline example row debugging is not supported by the "${debugAdapter.displayName}" execution adapter.`
                );
                return false;
            }
        }

        const effectiveExecutionItems: vscode.TestItem[] = liveExecutionItems;

        const run = mode === 'run' ? this.controller.createTestRun(request) : undefined;

        // Recursively enqueue only non-excluded live targets so the UI shows accurate spinners
        const enqueueItem = (item: vscode.TestItem) => {
            if (item.id.includes('#error:') || excludedIds.has(item.id)) {
                return;
            }
            run?.enqueued(item);
            item.children.forEach(enqueueItem);
        };
        effectiveExecutionItems.forEach(enqueueItem);

        // Resolve the execution adapter per target and snapshot resource-scoped additional
        // arguments synchronously at launch so mid-run setting or session edits never mutate in-flight runs.
        const itemAdapterMap = new Map<vscode.TestItem, ExecutionAdapter>();
        const launchAdditionalArgsByItem = new Map<vscode.TestItem, readonly string[]>();
        for (const item of effectiveExecutionItems) {
            if (!item.uri) {
                continue;
            }
            const itemFolder = vscode.workspace.getWorkspaceFolder(item.uri);
            const itemMeta = this.getTestItemFrameworkMetadata(item);
            const itemAdapter =
                itemMeta?.frameworkId === 'pytest-bdd'
                    ? this.adapterRegistry.resolveByFrameworkKey('pytest-bdd') ?? this.adapterRegistry.resolve(item.uri, itemFolder)
                    : this.adapterRegistry.resolve(item.uri, itemFolder);
            itemAdapterMap.set(item, itemAdapter);
            launchAdditionalArgsByItem.set(
                item,
                snapshotExecutionAdditionalArgs(item.uri, this.configService, itemAdapter.frameworkKey, itemFolder)
            );
        }

        // Partition targets into deterministic batches by (adapter.id, projectRoot/workspaceId)
        // so mixed multi-root workspaces AND sibling pytest projects inside a single VS Code
        // folder execute independently with accurate per-project scope, capabilities, and runs
        // while sharing the single native VS Code TestRun.
        interface ExecutionBatch {
            readonly key: string;
            readonly adapter: ExecutionAdapter;
            readonly folder?: vscode.WorkspaceFolder;
            readonly workspaceId: string;
            readonly projectRootCanonicalUri?: string;
            readonly projectName?: string;
            readonly items: vscode.TestItem[];
        }
        const batches: ExecutionBatch[] = [];
        const batchMap = new Map<string, ExecutionBatch>();
        const defaultFolder = vscode.workspace.workspaceFolders?.[0];
        for (const item of effectiveExecutionItems) {
            const itemFolder = item.uri ? vscode.workspace.getWorkspaceFolder(item.uri) : defaultFolder;
            const itemMeta = this.getTestItemFrameworkMetadata(item);
            const adapter = itemAdapterMap.get(item) ?? this.adapterRegistry.resolve(item.uri, itemFolder);
            const folderWorkspaceId = itemFolder
                ? ResourceIdentity.getCanonicalUriString(itemFolder.uri)
                : 'workspace:default';
            const itemProjectRoot =
                adapter.frameworkKey === 'pytest-bdd' && itemMeta?.projectRootCanonicalUri
                    ? canonicalizeResourceUri(itemMeta.projectRootCanonicalUri)
                    : undefined;
            const workspaceId = itemProjectRoot ?? folderWorkspaceId;
            const projectName =
                itemProjectRoot && itemProjectRoot !== folderWorkspaceId
                    ? getUriBaseName(vscode.Uri.parse(itemProjectRoot))
                    : itemFolder?.name;
            const batchKey = `${adapter.id}::${workspaceId}`;
            let batch = batchMap.get(batchKey);
            if (!batch) {
                batch = {
                    key: batchKey,
                    adapter,
                    folder: itemFolder,
                    workspaceId,
                    ...(itemProjectRoot ? { projectRootCanonicalUri: itemProjectRoot } : {}),
                    ...(projectName ? { projectName } : {}),
                    items: []
                };
                batchMap.set(batchKey, batch);
                batches.push(batch);
            }
            batch.items.push(item);
        }

        const store = this.executionStore;
        let nativeRunEnded = false;
        const finalizedNativeItems = new Set<string>();
        let anyDebugAborted = false;

        const isExecutableLeafTestItem = (node: vscode.TestItem): boolean => {
            if (node.id.includes('#error:') || !node.id.includes('#scenario:')) {
                return false;
            }
            if (
                isTestItemKind(node, 'Scenario Outline') ||
                isTestItemKind(node, 'Examples') ||
                isTestItemKind(node, 'Feature') ||
                isTestItemKind(node, 'Rule')
            ) {
                return false;
            }
            let hasRealChild = false;
            node.children.forEach(child => {
                if (!child.id.includes('#error:')) {
                    hasRealChild = true;
                }
            });
            return !hasRealChild;
        };

        const findItemByIdRecursive = (parent: vscode.TestItem, targetId: string): vscode.TestItem | undefined => {
            if (parent.id === targetId && isExecutableLeafTestItem(parent)) {
                return parent;
            }
            for (const [, child] of parent.children) {
                const found = findItemByIdRecursive(child, targetId);
                if (found) {
                    return found;
                }
            }
            return undefined;
        };

        // Helper to find an executable leaf item by its line number (never returns a Scenario Outline container)
        const findItemByLine = (parent: vscode.TestItem, line: number): vscode.TestItem | undefined => {
            const itemLine = extractLineFromId(parent.id);
            if (itemLine === line && isExecutableLeafTestItem(parent)) {
                return parent;
            }
            for (const [_, child] of parent.children) {
                const found = findItemByLine(child, line);
                if (found) return found;
            }
            return undefined;
        };

        // Helper to find an executable leaf item by its name as fallback (never double-counts Scenario Outline containers)
        const findItemByName = (parent: vscode.TestItem, name: string): vscode.TestItem | undefined => {
            if (isExecutableLeafTestItem(parent) && (parent.label.includes(name) || name.includes(parent.label))) {
                return parent;
            }
            for (const [_, child] of parent.children) {
                const found = findItemByName(child, name);
                if (found) return found;
            }
            return undefined;
        };

        try {
            for (const batch of batches) {
                if (token.isCancellationRequested) {
                    break;
                }

                const adapter = batch.adapter;
                const folder = batch.folder;
                const batchItems = batch.items;
                const firstUri = batchItems.find(i => i.uri)?.uri;
                const batchScopeUris = new Set<string>();
                if (folder) {
                    batchScopeUris.add(getCanonicalId(folder.uri));
                }
                if (batch.projectRootCanonicalUri) {
                    batchScopeUris.add(batch.projectRootCanonicalUri);
                }
                for (const bi of batchItems) {
                    if (bi.uri) {
                        batchScopeUris.add(getCanonicalId(bi.uri));
                    }
                }
                const batchCts = new vscode.CancellationTokenSource();
                const parentCancelSub = token.onCancellationRequested(() => batchCts.cancel());
                if (token.isCancellationRequested) {
                    batchCts.cancel();
                }
                this.activeCancellationSources.set(batchCts, batchScopeUris);
                const batchToken = batchCts.token;
                const invocationRunId = `run-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`;
                const runId = store ? invocationRunId : undefined;
                const leafItems = store ? this.collectExecutableLeafItems(batchItems) : [];
                const expectedInvocationsByLeafId = new Map<string, number>();
                const invocationIdsByLeafId = new Map<string, string[]>();
                const excludedPytestNodeIdSet = new Set<string>();
                for (const exTarget of excludedPytestTargets) {
                    for (const nid of exTarget.collectedNodeIds) {
                        if (nid.trim()) {
                            excludedPytestNodeIdSet.add(
                                buildScopedPytestNodeKey(exTarget.projectRootCanonicalUri, nid)
                            );
                        }
                    }
                }
                const enqueuedDescriptors: ExecutionScenarioDescriptor[] = [];
                for (const leaf of leafItems) {
                    const baseDesc = this.describeExecutableItem(leaf);
                    if (adapter.frameworkKey === 'pytest-bdd') {
                        const leafMeta = this.getTestItemFrameworkMetadata(leaf);
                        const leafProjectRoot = leafMeta?.projectRootCanonicalUri ?? batch.projectRootCanonicalUri;
                        const collectedLeafNodeIds = leafMeta?.collectedNodeIds ?? [];
                        const leafNodeIds = collectedLeafNodeIds.filter(
                            nid => !excludedPytestNodeIdSet.has(buildScopedPytestNodeKey(leafProjectRoot, nid))
                        );
                        if (collectedLeafNodeIds.length > 0 && leafNodeIds.length === 0) {
                            continue;
                        }
                        if (leafNodeIds.length > 1) {
                            expectedInvocationsByLeafId.set(leaf.id, leafNodeIds.length);
                            const invIds: string[] = [];
                            for (const nid of leafNodeIds) {
                                const invId = `${leaf.id}::node:${nid}`;
                                invIds.push(invId);
                                const dispMeta = extractPytestNodeIdDisplayMeta(nid);
                                enqueuedDescriptors.push({
                                    ...baseDesc,
                                    id: invId,
                                    runtimeNodeId: nid,
                                    ...dispMeta
                                });
                            }
                            invocationIdsByLeafId.set(leaf.id, invIds);
                            continue;
                        }
                        if (leafNodeIds.length === 1) {
                            const nid = leafNodeIds[0];
                            const dispMeta = extractPytestNodeIdDisplayMeta(nid);
                            enqueuedDescriptors.push({
                                ...baseDesc,
                                runtimeNodeId: nid,
                                ...dispMeta
                            });
                            continue;
                        }
                    }
                    enqueuedDescriptors.push(baseDesc);
                }
                const completedInvocationsByLeafId = new Map<string, { passed: number; skipped: number; total: number }>();
                const completedInvocationIds = new Set<string>();
                let runFinalized = false;
                const featureProcessErrors: string[] = [];

                // Idempotent native TestItem finalizer: first terminal outcome per item wins
                // and no native mutation can occur after the batch or run has reached a terminal state.
                const finalizeNativeItem = (
                    target: vscode.TestItem,
                    outcome: 'passed' | 'failed' | 'errored' | 'skipped',
                    message?: vscode.TestMessage | readonly vscode.TestMessage[],
                    durationMs?: number
                ): boolean => {
                    if (!run || runFinalized || nativeRunEnded) {
                        return false;
                    }
                    if (finalizedNativeItems.has(target.id)) {
                        return false;
                    }
                    finalizedNativeItems.add(target.id);
                    switch (outcome) {
                        case 'passed':
                            run.passed(target, durationMs);
                            break;
                        case 'failed':
                            run.failed(target, message ?? [], durationMs);
                            break;
                        case 'errored':
                            run.errored(target, message ?? [], durationMs);
                            break;
                        case 'skipped':
                            run.skipped(target);
                            break;
                    }
                    return true;
                };

                // Centralized, idempotent run-level finalizer shared across cancellation,
                // process errors, and normal completion so native TestRun and Inspector stay in lockstep.
                const finalizeRun = (
                    outcome: 'cancelled' | 'errored' | 'finished',
                    errorMessage?: string
                ): void => {
                    if (runFinalized) {
                        return;
                    }
                    runFinalized = true;
                    if (store && runId) {
                        const nowTs = Date.now();
                        if (outcome === 'cancelled') {
                            store.applyEvent({
                                type: 'run_cancelled',
                                runId,
                                timestamp: nowTs
                            });
                        } else if (outcome === 'errored') {
                            store.applyEvent({
                                type: 'run_errored',
                                runId,
                                error: {
                                    message: errorMessage || 'Test execution process exited unexpectedly.',
                                    isHookOrProcessError: true
                                },
                                timestamp: nowTs
                            });
                        } else {
                            store.applyEvent({
                                type: 'run_finished',
                                runId,
                                timestamp: nowTs
                            });
                        }
                    }
                };

                if (store && runId) {
                    const originTargets = batchItems
                        .filter((it): it is vscode.TestItem & { uri: vscode.Uri } => Boolean(it.uri))
                        .map(it => ({ uri: it.uri, line: resolveTargetLine(it) }));
                    const batchExcludedIds = new Set<string>();
                    if (request.exclude && request.exclude.length > 0) {
                        const batchRootScope = batch.projectRootCanonicalUri
                            ?? (folder ? ResourceIdentity.getCanonicalUriString(folder.uri) : undefined);
                        for (const exItem of request.exclude) {
                            if (!batchRootScope) {
                                batchExcludedIds.add(exItem.id);
                                continue;
                            }
                            const exMeta = this.getTestItemFrameworkMetadata(exItem);
                            const exRootCanon = exMeta?.projectRootCanonicalUri
                                ? canonicalizeResourceUri(exMeta.projectRootCanonicalUri)
                                : undefined;
                            if (
                                (exRootCanon && exRootCanon === batchRootScope) ||
                                (exItem.uri && ResourceIdentity.isUriUnderRoot(exItem.uri, batchRootScope))
                            ) {
                                batchExcludedIds.add(exItem.id);
                            }
                        }
                    }
                    this.runOriginItems.set(runId, {
                        targets: originTargets,
                        excludedIds: batchExcludedIds
                    });
                    while (this.runOriginItems.size > 20) {
                        const oldestKey = this.runOriginItems.keys().next().value;
                        if (oldestKey === undefined) { break; }
                        this.runOriginItems.delete(oldestKey);
                    }
                    const firstItemArgs = batchItems.length > 0
                        ? (launchAdditionalArgsByItem.get(batchItems[0]) ?? [])
                        : [];
                    const hasSelectionFilterArg = firstItemArgs.some(arg =>
                        /^(-t|--tags|-n|--name|--include|--exclude|--stage|-m|-k|--deselect)(=|$)/i.test(arg.trim())
                    );
                    const isFullWorkspaceRun =
                        batches.length === 1 &&
                        (!request.include || request.include.length === 0) &&
                        batchExcludedIds.size === 0 &&
                        !hasSelectionFilterArg;
                    const batchProjectName = batch.projectName ?? folder?.name;
                    const fingerprint = captureExecutionFingerprint({
                        framework: adapter.id,
                        mode,
                        projectName: batchProjectName,
                        selectionKind: isFullWorkspaceRun ? 'full' : 'partial',
                        selectedCount: enqueuedDescriptors.length,
                        additionalArgs: firstItemArgs
                    });
                    const safeFilterSummary = fingerprint.selection.safeFilters.length > 0
                        ? fingerprint.selection.safeFilters.join(' ')
                        : (hasSelectionFilterArg && !containsSensitiveExecutionArg(firstItemArgs)
                            ? firstItemArgs.join(' ')
                            : undefined);
                    const configuredEnvId = firstUri
                        ? adapter.resolveEnvironmentId?.(firstUri, this.configService)
                        : undefined;
                    const sourceSnapshots: Record<string, SourceFileSnapshot> = {};
                    for (const target of batchItems) {
                        if (!target.uri) { continue; }
                        const canonical = ResourceIdentity.getCanonicalUriString(target.uri);
                        if (sourceSnapshots[canonical]) { continue; }
                        const snap = await this.captureSourceFileSnapshot(target.uri);
                        if (snap) {
                            sourceSnapshots[canonical] = snap;
                        }
                    }
                    store.applyEvent({
                        type: 'run_started',
                        runId,
                        name: this.buildRunDisplayName(batchItems, leafItems),
                        framework: adapter.id,
                        mode,
                        workspaceId: batch.workspaceId,
                        workspaceName: batchProjectName,
                        projectName: batchProjectName,
                        capabilities: adapter.capabilities,
                        selection: {
                            kind: isFullWorkspaceRun ? 'full' : 'partial',
                            filterSummary: safeFilterSummary,
                            environmentId: configuredEnvId
                        },
                        fingerprint,
                        sourceSnapshots: Object.keys(sourceSnapshots).length > 0 ? sourceSnapshots : undefined,
                        totalSelected: enqueuedDescriptors.length,
                        timestamp: Date.now()
                    });

                    if (enqueuedDescriptors.length > 0) {
                        store.applyEventBatch(
                            enqueuedDescriptors.map(desc => ({
                                type: 'scenario_enqueued' as const,
                                runId,
                                scenario: desc
                            }))
                        );
                    }

                    const autoOpen = vscode.workspace
                        .getConfiguration('gherkinPowerTools', firstUri)
                        .get<boolean>('execution.autoOpenInspector', false);
                    if (autoOpen) {
                        void vscode.commands.executeCommand('gherkinPowerTools.execution.openInspector');
                    }
                }

                // Immediately lock terminal cancellation in the store as soon as VS Code signals cancel
                // or the owning workspace folder is removed during execution.
                const cancelDisposable = batchToken.onCancellationRequested(() => {
                    finalizeRun('cancelled');
                });
                if (batchToken.isCancellationRequested) {
                    finalizeRun('cancelled');
                }

                let batchDebugAborted = false;
                try {
                    for (const item of batchItems) {
                        if (batchToken.isCancellationRequested || runFinalized) break;
                        if (!item.uri) continue;

                        const line = resolveTargetLine(item);
                        const itemReservation = itemReservations.get(item);
                        if (!runFinalized) {
                            run?.started(item);
                        }
                        if (mode === 'run') {
                            const activeOnUri = this.activeStepByUri.get(getCanonicalId(item.uri));
                            if (!activeOnUri || activeOnUri.size === 0) {
                                this.clearStepDurationDecorations(item.uri);
                            }
                        }

                        const resolveDescriptorForEvent = (
                            evLine: number | undefined,
                            evName: string | undefined
                        ): ExecutionScenarioDescriptor | undefined => {
                            const matched = (evLine !== undefined ? findItemByLine(item, evLine) : undefined)
                                || (evName ? findItemByName(item, evName) : undefined);
                            return matched ? this.describeExecutableItem(matched) : undefined;
                        };

                        if (mode === 'debug') {
                            const debugUri = item.uri;
                            const debugItemMeta = this.getTestItemFrameworkMetadata(item);
                            const debugNodeIds =
                                exactPytestNodeIdsByItem.get(item) ??
                                (debugItemMeta?.frameworkId === 'pytest-bdd'
                                    ? debugItemMeta.collectedNodeIds
                                    : undefined);
                            const debugProjectRootUri = this.resolveProjectRootUri(
                                debugItemMeta?.projectRootCanonicalUri,
                                folder
                            );
                            const debugProjectRootCanonical =
                                debugItemMeta?.projectRootCanonicalUri ?? batch.projectRootCanonicalUri;
                            // Pre-index executable leaves once for O(1) project-scoped nodeid lookup
                            // (avoiding O(N^2) on 1,000+ outline rows and preventing cross-root collisions)
                            const debugLeafByNodeId = new Map<string, vscode.TestItem>();
                            const indexDebugLeaves = (rootNode: vscode.TestItem) => {
                                if (isExecutableLeafTestItem(rootNode)) {
                                    const nodeMeta = this.testItemFrameworkMetaById.get(rootNode.id);
                                    if (nodeMeta) {
                                        const leafRoot = nodeMeta.projectRootCanonicalUri ?? debugProjectRootCanonical;
                                        for (const nid of nodeMeta.collectedNodeIds) {
                                            const scopedKey = buildScopedPytestNodeKey(leafRoot, nid);
                                            if (!debugLeafByNodeId.has(scopedKey)) {
                                                debugLeafByNodeId.set(scopedKey, rootNode);
                                            }
                                        }
                                    }
                                    return;
                                }
                                rootNode.children.forEach(child => {
                                    if (!child.id.includes('#error:')) {
                                        indexDebugLeaves(child);
                                    }
                                });
                            };
                            indexDebugLeaves(item);
                            const resolveDebugDescriptorForNodeId = (
                                runtimeNodeId: string
                            ): ExecutionScenarioDescriptor | undefined => {
                                const matched = debugLeafByNodeId.get(
                                    buildScopedPytestNodeKey(debugProjectRootCanonical, runtimeNodeId)
                                );
                                if (!matched) {
                                    return undefined;
                                }
                                const baseDesc = this.describeExecutableItem(matched);
                                const dispMeta = extractPytestNodeIdDisplayMeta(runtimeNodeId);
                                const expectedForLeaf = expectedInvocationsByLeafId.get(matched.id) ?? 1;
                                return {
                                    ...baseDesc,
                                    ...(expectedForLeaf > 1 ? { id: `${matched.id}::node:${runtimeNodeId}` } : {}),
                                    runtimeNodeId,
                                    ...dispMeta
                                };
                            };
                            try {
                                const debugResult = await adapter.debugTarget!({
                                    runId: invocationRunId,
                                    targetUri: debugUri,
                                    targetLine: line,
                                    ...(debugNodeIds && debugNodeIds.length > 0
                                        ? { targetNodeIds: debugNodeIds }
                                        : {}),
                                    ...(debugProjectRootUri ? { projectRootUri: debugProjectRootUri } : {}),
                                    workspaceFolder: folder,
                                    configService: this.configService,
                                    additionalArgs: launchAdditionalArgsByItem.get(item),
                                    token: batchToken,
                                    resolveScenario: resolveDescriptorForEvent,
                                    resolveNodeId: resolveDebugDescriptorForNodeId,
                                    onActiveOverheadBytes: (bytes) => {
                                        if (store && runId) {
                                            store.updateActiveEventOverhead(runId, bytes);
                                        }
                                    },
                                    onOutput: (text) => {
                                        if (store && runId) {
                                            store.applyEvent({ type: 'output_appended', runId, text });
                                        }
                                    },
                                    onEventBatch: (events) => {
                                        for (const nEvent of events) {
                                            if (nEvent.type === 'step_started' && typeof nEvent.location?.line === 'number') {
                                                this.setActiveStepDecoration(debugUri, nEvent.location.line, invocationRunId);
                                            } else if (nEvent.type === 'step_finished' || nEvent.type === 'scenario_finished') {
                                                this.clearActiveStepDecoration(debugUri, invocationRunId);
                                            }
                                        }
                                        if (store) {
                                            store.applyEventBatch(events);
                                        }
                                    },
                                    onEvent: (nEvent: NormalizedExecutionEvent) => {
                                        if (nEvent.type === 'step_started' && typeof nEvent.location?.line === 'number') {
                                            this.setActiveStepDecoration(debugUri, nEvent.location.line, invocationRunId);
                                        } else if (nEvent.type === 'step_finished' || nEvent.type === 'scenario_finished') {
                                            this.clearActiveStepDecoration(debugUri, invocationRunId);
                                        }
                                        if (store) {
                                            store.applyEvent(nEvent);
                                        }
                                    }
                                });
                                if (debugResult.abortedBeforeStart) {
                                    batchDebugAborted = true;
                                    anyDebugAborted = true;
                                } else if (debugResult.exitCode !== 0 && debugResult.exitCode !== null) {
                                    featureProcessErrors.push(
                                        debugResult.classifiedFailureMessage ||
                                        `${adapter.displayName} debug session exited with code ${debugResult.exitCode}.`
                                    );
                                }
                            } catch (err) {
                                const errMsg = err instanceof Error ? err.message : String(err);
                                featureProcessErrors.push(`${adapter.displayName} debug error: ${errMsg}`);
                            } finally {
                                debugLeafByNodeId.clear();
                                if (store && runId) {
                                    store.updateActiveEventOverhead(runId, 0);
                                }
                                this.clearActiveStepDecoration(debugUri, invocationRunId);
                            }
                        } else if (run) {
                            // Use Cyan (\x1b[36m) to make the "Running" text stand out in the console without looking like an error
                            const headerText = `\r\n\x1b[36m▶ Running: ${item.label}\x1b[0m\r\n`;
                            run.appendOutput(headerText, undefined, item);
                            if (store && runId && adapter.capabilities.executionLogs) {
                                store.applyEvent({ type: 'output_appended', runId, text: headerText });
                            }

                            const MAX_CAPTURED_FALLBACK_OUTPUT_CHARS = 32 * 1024;
                            const MAX_ITEM_DIAGNOSTICS = 100;
                            let capturedOutput = '';
                            let capturedOutputTruncated = false;
                            const appendCapturedOutput = (chunk: string) => {
                                if (!chunk || capturedOutputTruncated) {
                                    return;
                                }
                                const remaining = MAX_CAPTURED_FALLBACK_OUTPUT_CHARS - capturedOutput.length;
                                if (remaining <= 0) {
                                    capturedOutputTruncated = true;
                                    return;
                                }
                                if (chunk.length <= remaining) {
                                    capturedOutput += chunk;
                                } else {
                                    capturedOutput += chunk.slice(0, remaining) + '\n… [diagnostic output truncated]';
                                    capturedOutputTruncated = true;
                                }
                            };
                            let activeScenarioId: string | undefined;
                            let currentScenarioItem: vscode.TestItem | undefined;
                            let currentScenarioFailed = false;
                            let currentScenarioDurationMs = 0;
                            let currentScenarioErrorLocation: SourceLocationRef | undefined;
                            let currentScenarioErrorMessage: string | undefined;
                            const processedItems = new Set<vscode.TestItem>();
                            const itemDiagnostics: ExecutionDiagnostic[] = [];
                            let itemEventsReceived = 0;
                            let itemReportedFailure = false;
                            let adapterResult: ExecutionTargetResult = { exitCode: null, executionEventsEmitted: 0 };

                            const runItemMetaForIndex = this.getTestItemFrameworkMetadata(item);
                            const runItemProjectRoot =
                                runItemMetaForIndex?.projectRootCanonicalUri ?? batch.projectRootCanonicalUri;
                            // Pre-index executable leaves once per target item so 1,000+ outline rows resolve in O(1)
                            const leafByIdIndex = new Map<string, vscode.TestItem>();
                            const leafByLineIndex = new Map<number, vscode.TestItem>();
                            const leafByNodeIdIndex = new Map<string, vscode.TestItem>();
                            const indexRunLeaves = (rootNode: vscode.TestItem) => {
                                if (isExecutableLeafTestItem(rootNode)) {
                                    leafByIdIndex.set(rootNode.id, rootNode);
                                    const nodeLine = extractLineFromId(rootNode.id);
                                    if (nodeLine !== undefined && !leafByLineIndex.has(nodeLine)) {
                                        leafByLineIndex.set(nodeLine, rootNode);
                                    }
                                    const nodeMeta = this.testItemFrameworkMetaById.get(rootNode.id);
                                    if (nodeMeta) {
                                        const leafRoot = nodeMeta.projectRootCanonicalUri ?? runItemProjectRoot;
                                        for (const nid of nodeMeta.collectedNodeIds) {
                                            const scopedKey = buildScopedPytestNodeKey(leafRoot, nid);
                                            if (!leafByNodeIdIndex.has(scopedKey)) {
                                                leafByNodeIdIndex.set(scopedKey, rootNode);
                                            }
                                        }
                                    }
                                    return;
                                }
                                rootNode.children.forEach(child => {
                                    if (!child.id.includes('#error:')) {
                                        indexRunLeaves(child);
                                    }
                                });
                            };
                            indexRunLeaves(item);

                            const resolveNativeItemForScenario = (
                                scenarioId: string,
                                testItemId?: string,
                                evLine?: number,
                                evName?: string
                            ): vscode.TestItem | undefined => {
                                const baseScenarioId = scenarioId.includes('::node:')
                                    ? scenarioId.slice(0, scenarioId.indexOf('::node:'))
                                    : scenarioId;
                                if (
                                    currentScenarioItem &&
                                    (currentScenarioItem.id === scenarioId ||
                                        currentScenarioItem.id === baseScenarioId ||
                                        (testItemId && currentScenarioItem.id === testItemId))
                                ) {
                                    return currentScenarioItem;
                                }
                                if (testItemId) {
                                    const byTestId = leafByIdIndex.get(testItemId) ?? findItemByIdRecursive(item, testItemId);
                                    if (byTestId) return byTestId;
                                }
                                const byScenarioId = leafByIdIndex.get(baseScenarioId) ?? findItemByIdRecursive(item, baseScenarioId);
                                if (byScenarioId) return byScenarioId;
                                const lineFromId = evLine ?? extractLineFromId(baseScenarioId);
                                if (lineFromId !== undefined) {
                                    const byLine = leafByLineIndex.get(lineFromId) ?? findItemByLine(item, lineFromId);
                                    if (byLine) return byLine;
                                }
                                if (evName) {
                                    return findItemByName(item, evName);
                                }
                                return undefined;
                            };

                            const processNormalizedEventForNative = (nEvent: NormalizedExecutionEvent) => {
                                if (nEvent.type !== 'run_metadata_updated' && nEvent.type !== 'output_appended') {
                                    itemEventsReceived++;
                                }

                                // Never mutate native TestRun after cancellation or terminal finalization
                                if (token.isCancellationRequested || runFinalized) {
                                    return;
                                }

                                if (nEvent.type === 'output_appended') {
                                    appendCapturedOutput(nEvent.text);
                                    if (!nativeRunEnded) {
                                        run.appendOutput(nEvent.text, undefined, currentScenarioItem || item);
                                    }
                                    return;
                                }

                                if (nEvent.type === 'scenario_started') {
                                    if (currentScenarioItem && !processedItems.has(currentScenarioItem)) {
                                        processedItems.add(currentScenarioItem);
                                        finalizeNativeItem(currentScenarioItem, 'skipped');
                                    }
                                    activeScenarioId = nEvent.scenarioId;
                                    currentScenarioFailed = false;
                                    currentScenarioDurationMs = 0;
                                    currentScenarioErrorLocation = undefined;
                                    currentScenarioErrorMessage = undefined;
                                    currentScenarioItem = resolveNativeItemForScenario(
                                        nEvent.scenarioId,
                                        nEvent.testItemId,
                                        nEvent.line,
                                        nEvent.scenarioName
                                    );
                                    if (currentScenarioItem && !finalizedNativeItems.has(currentScenarioItem.id)) {
                                        const childrenToRemove: string[] = [];
                                        currentScenarioItem.children.forEach(child => {
                                            if (child.id.includes('#error:')) {
                                                childrenToRemove.push(child.id);
                                            }
                                        });
                                        childrenToRemove.forEach(id => currentScenarioItem!.children.delete(id));
                                        run.started(currentScenarioItem);
                                    }
                                    return;
                                }

                                if (nEvent.type === 'step_started') {
                                    if (currentScenarioItem?.uri && typeof nEvent.location?.line === 'number') {
                                        this.setActiveStepDecoration(currentScenarioItem.uri, nEvent.location.line, invocationRunId);
                                    }
                                    return;
                                }

                                if (nEvent.type === 'step_finished') {
                                    if (currentScenarioItem?.uri) {
                                        this.clearActiveStepDecoration(currentScenarioItem.uri, invocationRunId);
                                        if (typeof nEvent.location?.line === 'number') {
                                            this.recordStepDuration(
                                                currentScenarioItem.uri,
                                                nEvent.location.line,
                                                typeof nEvent.durationMs === 'number' && Number.isFinite(nEvent.durationMs) && nEvent.durationMs >= 0
                                                    ? nEvent.durationMs / 1000
                                                    : undefined,
                                                nEvent.status || 'unknown'
                                            );
                                        }
                                    }
                                    if (isFailureStatus(nEvent.status)) {
                                        currentScenarioFailed = true;
                                        if (nEvent.error?.location) {
                                            currentScenarioErrorLocation = nEvent.error.location;
                                        }
                                        if (nEvent.error?.message) {
                                            currentScenarioErrorMessage = nEvent.error.message;
                                        }
                                    }
                                    if (typeof nEvent.durationMs === 'number' && Number.isFinite(nEvent.durationMs) && nEvent.durationMs >= 0) {
                                        currentScenarioDurationMs += nEvent.durationMs;
                                    }
                                    return;
                                }

                                if (nEvent.type === 'scenario_finished') {
                                    const targetScenarioItem = resolveNativeItemForScenario(nEvent.scenarioId);
                                    if (!targetScenarioItem) {
                                        if (nEvent.scenarioId === activeScenarioId) {
                                            activeScenarioId = undefined;
                                            currentScenarioItem = undefined;
                                        }
                                        return;
                                    }

                                    // Idempotent guard: ignore duplicate scenario_finished for already finalized items
                                    if (finalizedNativeItems.has(targetScenarioItem.id)) {
                                        if (targetScenarioItem === currentScenarioItem) {
                                            this.clearActiveStepDecoration(targetScenarioItem.uri, invocationRunId);
                                            currentScenarioItem = undefined;
                                            activeScenarioId = undefined;
                                        }
                                        return;
                                    }
                                    completedInvocationIds.add(nEvent.scenarioId);
                                    const expectedForLeaf = expectedInvocationsByLeafId.get(targetScenarioItem.id) ?? 1;
                                    processedItems.add(targetScenarioItem);

                                    const effectiveDurationMs =
                                        typeof nEvent.durationMs === 'number' && Number.isFinite(nEvent.durationMs) && nEvent.durationMs > 0
                                            ? nEvent.durationMs
                                            : (currentScenarioDurationMs > 0 ? currentScenarioDurationMs : undefined);
                                    const isFailure = isFailureStatus(nEvent.status) || currentScenarioFailed;
                                    if (isFailure) {
                                        itemReportedFailure = true;
                                        if (nEvent.error?.message) {
                                            currentScenarioErrorMessage = nEvent.error.message;
                                        }
                                        const errorLocation = nEvent.error?.location ?? currentScenarioErrorLocation;
                                        const rawMsg = currentScenarioErrorMessage || 'Scenario failed';
                                        const msgText = rawMsg.split('\n').filter((l, index, arr) => index === 0 || l !== arr[index - 1]).join('\n');

                                        const fenceLang = adapter.errorCodeFenceLanguage || 'text';
                                        const md = buildSafeMarkdownErrorMessage('Execution Failed', msgText, fenceLang);
                                        const msg = new vscode.TestMessage(md);

                                        let stepItem: vscode.TestItem | undefined;
                                        if (errorLocation && errorLocation.line > 0) {
                                            const errUri = vscode.Uri.parse(errorLocation.uri);
                                            const pos = new vscode.Position(errorLocation.line - 1, 0);
                                            msg.location = new vscode.Location(errUri, pos);

                                            // Create a child TestItem so clicking the scenario doesn't auto-open peek view.
                                            // Omit stepItem.range so VS Code does not draw a duplicate gutter icon on the
                                            // failing step line; msg.location still renders the inline failure callout there.
                                            const stepId = `${targetScenarioItem.id}#error:${errorLocation.line}`;
                                            stepItem = this.controller.createTestItem(
                                                stepId,
                                                `Failed at line ${errorLocation.line}`,
                                                errUri
                                            );
                                            stepItem.description = 'Exception';
                                            targetScenarioItem.children.add(stepItem);
                                            run.started(stepItem);
                                            run.failed(stepItem, msg, effectiveDurationMs);
                                        }

                                        if (stepItem) {
                                            // Fail the scenario without a message to prevent auto-peek
                                            finalizeNativeItem(targetScenarioItem, 'failed', [], effectiveDurationMs);
                                        } else {
                                            finalizeNativeItem(targetScenarioItem, 'failed', msg, effectiveDurationMs);
                                        }
                                    } else if (expectedForLeaf > 1) {
                                        // Multi-invocation leaf (duplicate bindings or parametrized fixtures):
                                        // never aggregate partial passing variants as a pass until ALL invocations complete.
                                        let acc = completedInvocationsByLeafId.get(targetScenarioItem.id);
                                        if (!acc) {
                                            acc = { passed: 0, skipped: 0, total: 0 };
                                            completedInvocationsByLeafId.set(targetScenarioItem.id, acc);
                                        }
                                        acc.total++;
                                        if (nEvent.status === 'passed') {
                                            acc.passed++;
                                        } else if (
                                            nEvent.status === 'skipped' ||
                                            nEvent.status === 'not_executed' ||
                                            nEvent.status === 'cancelled'
                                        ) {
                                            acc.skipped++;
                                        }
                                        if (acc.total >= expectedForLeaf) {
                                            if (acc.passed > 0 && acc.passed + acc.skipped === acc.total) {
                                                finalizeNativeItem(targetScenarioItem, 'passed', undefined, effectiveDurationMs);
                                            } else if (acc.skipped === acc.total) {
                                                finalizeNativeItem(targetScenarioItem, 'skipped');
                                            } else {
                                                const unknownMsg = new vscode.TestMessage(
                                                    `${adapter.displayName} reported unknown scenario status. Outcome could not be confirmed.`
                                                );
                                                finalizeNativeItem(targetScenarioItem, 'errored', unknownMsg);
                                            }
                                        }
                                    } else if (nEvent.status === 'passed') {
                                        finalizeNativeItem(targetScenarioItem, 'passed', undefined, effectiveDurationMs);
                                    } else if (
                                        nEvent.status === 'skipped' ||
                                        nEvent.status === 'not_executed' ||
                                        nEvent.status === 'cancelled'
                                    ) {
                                        finalizeNativeItem(targetScenarioItem, 'skipped');
                                    } else {
                                        // Unknown / unrecognized status: NEVER infer pass in native Testing
                                        const unknownMsg = new vscode.TestMessage(
                                            `${adapter.displayName} reported unknown scenario status. Outcome could not be confirmed.`
                                        );
                                        finalizeNativeItem(targetScenarioItem, 'errored', unknownMsg);
                                    }

                                    this.clearActiveStepDecoration(targetScenarioItem.uri, invocationRunId);
                                    if (targetScenarioItem === currentScenarioItem) {
                                        currentScenarioItem = undefined;
                                        activeScenarioId = undefined;
                                    }
                                }
                            };

                            const handleNormalizedEvent = (nEvent: NormalizedExecutionEvent) => {
                                if (store) {
                                    store.applyEvent(nEvent);
                                }
                                processNormalizedEventForNative(nEvent);
                            };

                            const handleNormalizedEventBatch = (events: readonly NormalizedExecutionEvent[]) => {
                                if (events.length === 0) {
                                    return;
                                }
                                if (store) {
                                    store.applyEventBatch(events);
                                }
                                for (const nEvent of events) {
                                    processNormalizedEventForNative(nEvent);
                                }
                            };

                            const itemFwMeta = this.getTestItemFrameworkMetadata(item);
                            const itemProjectRootCanonical =
                                itemFwMeta?.projectRootCanonicalUri ?? batch.projectRootCanonicalUri;
                            const resolveDescriptorForNodeId = (
                                runtimeNodeId: string
                            ): ExecutionScenarioDescriptor | undefined => {
                                const matched = leafByNodeIdIndex.get(
                                    buildScopedPytestNodeKey(itemProjectRootCanonical, runtimeNodeId)
                                );
                                if (!matched) {
                                    return undefined;
                                }
                                const baseDesc = this.describeExecutableItem(matched);
                                const dispMeta = extractPytestNodeIdDisplayMeta(runtimeNodeId);
                                const expectedForLeaf = expectedInvocationsByLeafId.get(matched.id) ?? 1;
                                return {
                                    ...baseDesc,
                                    ...(expectedForLeaf > 1 ? { id: `${matched.id}::node:${runtimeNodeId}` } : {}),
                                    runtimeNodeId,
                                    ...dispMeta
                                };
                            };
                            const targetProjectRootUri = this.resolveProjectRootUri(
                                itemFwMeta?.projectRootCanonicalUri,
                                folder
                            );

                            const resolvedTargetNodeIds =
                                exactPytestNodeIdsByItem.get(item) ??
                                (itemFwMeta?.frameworkId === 'pytest-bdd' ? itemFwMeta.collectedNodeIds : undefined);

                            try {
                                adapterResult = await adapter.runTarget({
                                    runId: invocationRunId,
                                    targetUri: item.uri,
                                    targetLine: line,
                                    ...(resolvedTargetNodeIds && resolvedTargetNodeIds.length > 0
                                        ? { targetNodeIds: resolvedTargetNodeIds }
                                        : {}),
                                    ...(targetProjectRootUri ? { projectRootUri: targetProjectRootUri } : {}),
                                    workspaceFolder: folder,
                                    configService: this.configService,
                                    additionalArgs: launchAdditionalArgsByItem.get(item),
                                    reservation: itemReservation,
                                    token: batchToken,
                                    resolveScenario: resolveDescriptorForEvent,
                                    resolveNodeId: resolveDescriptorForNodeId,
                                    onActiveOverheadBytes: (bytes) => {
                                        if (store && runId) {
                                            store.updateActiveEventOverhead(runId, bytes);
                                        }
                                    },
                                    onOutput: (text) => {
                                        appendCapturedOutput(text);
                                        if (!runFinalized && !nativeRunEnded) {
                                            run.appendOutput(text, undefined, currentScenarioItem || item);
                                        }
                                        if (store && runId) {
                                            store.applyEvent({
                                                type: 'output_appended',
                                                runId,
                                                scenarioId: activeScenarioId,
                                                text
                                            });
                                        }
                                    },
                                    onEventBatch: handleNormalizedEventBatch,
                                    onEvent: handleNormalizedEvent,
                                    onDiagnostic: (diag) => {
                                        if (itemDiagnostics.length < MAX_ITEM_DIAGNOSTICS) {
                                            itemDiagnostics.push(diag);
                                        }
                                    },
                                    onContextSnapshot: (scenarioId, snapshot) => {
                                        if (batchToken.isCancellationRequested || runFinalized || nativeRunEnded) {
                                            return;
                                        }
                                        const keys = Object.keys(snapshot);
                                        if (keys.length === 0) {
                                            return;
                                        }
                                        const snapshotTarget = (scenarioId ? resolveNativeItemForScenario(scenarioId) : undefined) || currentScenarioItem || item;
                                        let snapshotOutput = '\r\n\x1b[35m--------------------------------------------------\x1b[0m\r\n';
                                        snapshotOutput += '\x1b[35mFINAL CONTEXT STATE (Context Snapshot)\x1b[0m\r\n';
                                        snapshotOutput += '\x1b[35m--------------------------------------------------\x1b[0m\r\n';
                                        for (const key of keys) {
                                            const safeVal = isSensitiveExampleColumn(key)
                                                ? '<redacted>'
                                                : redactCommandLogText(String(snapshot[key] ?? ''));
                                            snapshotOutput += `\x1b[34m• context.${key}\x1b[0m = ${safeVal}\r\n`;
                                        }
                                        snapshotOutput += '\x1b[35m--------------------------------------------------\x1b[0m\r\n\r\n';
                                        run.appendOutput(snapshotOutput, undefined, snapshotTarget);
                                    }
                                });
                            } catch (err) {
                                const errMsg = err instanceof Error ? err.message : String(err);
                                itemDiagnostics.push({
                                    kind: 'adapter_error',
                                    message: `${adapter.displayName} adapter failed unexpectedly: ${errMsg}`,
                                    priority: 'startup'
                                });
                                adapterResult = { exitCode: null, executionEventsEmitted: itemEventsReceived };
                            } finally {
                                leafByIdIndex.clear();
                                leafByLineIndex.clear();
                                leafByNodeIdIndex.clear();
                                if (store && runId) {
                                    store.updateActiveEventOverhead(runId, 0);
                                }
                                if (itemReservation) {
                                    itemReservation.release();
                                    itemReservations.delete(item);
                                }
                            }

                            const exitCode = adapterResult.exitCode;
                            const totalEventsReceived = Math.max(itemEventsReceived, adapterResult.executionEventsEmitted);

                            // 1. Cancellation ALWAYS takes precedence over late non-zero exit codes / process errors.
                            if (batchToken.isCancellationRequested || runFinalized) {
                                this.clearActiveStepDecoration(item.uri, invocationRunId);
                                finalizeRun('cancelled');
                                if (exitCode !== 0 && exitCode !== null && store && runId) {
                                    const cleanLate = stripAnsi(capturedOutput).trim();
                                    // Record late process exit as diagnostic without overriding authoritative 'cancelled' status
                                    store.applyEvent({
                                        type: 'run_errored',
                                        runId,
                                        error: {
                                            message: cleanLate || `${adapter.displayName} exited with code ${exitCode} after cancellation.`,
                                            isHookOrProcessError: true
                                        },
                                        timestamp: Date.now()
                                    });
                                }
                                break;
                            }

                            const resolveActionableFailure = (fallbackContext?: string): string => {
                                const startupDiag = itemDiagnostics.find(d =>
                                    d.priority === 'startup' ||
                                    d.kind === 'missing_executable' ||
                                    d.kind === 'permission_denied' ||
                                    d.kind === 'spawn_error' ||
                                    d.kind === 'timeout' ||
                                    d.kind === 'adapter_error'
                                );
                                if (startupDiag) {
                                    return startupDiag.message;
                                }
                                const runnerEnvDiag = itemDiagnostics.find(d => d.priority === 'runner_environment');
                                if (runnerEnvDiag) {
                                    return runnerEnvDiag.message;
                                }
                                const streamDiag = itemDiagnostics.find(d =>
                                    d.priority === 'stream' ||
                                    d.kind === 'truncated_stream' ||
                                    d.kind === 'malformed_event'
                                );
                                if (streamDiag) {
                                    const clean = stripAnsi(capturedOutput).trim();
                                    return clean && !clean.includes(streamDiag.message)
                                        ? `${streamDiag.message}\n${clean}`
                                        : streamDiag.message;
                                }
                                if (adapterResult.classifiedFailureMessage) {
                                    return adapterResult.classifiedFailureMessage;
                                }
                                if (itemDiagnostics.length > 0) {
                                    return itemDiagnostics[0].message;
                                }
                                const clean = stripAnsi(capturedOutput).trim();
                                if (clean) {
                                    return clean;
                                }
                                const exitDesc = exitCode !== null ? `code ${exitCode}` : 'unexpected termination';
                                return fallbackContext
                                    ? `${adapter.displayName} exited (${exitDesc}) ${fallbackContext}.`
                                    : `${adapter.displayName} exited with ${exitDesc}.`;
                            };

                            // 2. Handle process termination mid-scenario / mid-step (scenario started but never emitted scenario_finished).
                            if (currentScenarioItem && !processedItems.has(currentScenarioItem)) {
                                const crashedScenario = currentScenarioItem;
                                const crashedScenarioId = activeScenarioId || crashedScenario.id;
                                this.clearActiveStepDecoration(crashedScenario.uri, invocationRunId);
                                currentScenarioItem = undefined;
                                activeScenarioId = undefined;
                                processedItems.add(crashedScenario);

                                if (exitCode !== 0 || exitCode === null || itemDiagnostics.length > 0) {
                                    itemReportedFailure = true;
                                    const exitDetail = exitCode !== null ? `code ${exitCode}` : 'unexpected termination';
                                    const errMsg = resolveActionableFailure(`while executing "${crashedScenario.label}"`);
                                    const md = buildSafeMarkdownErrorMessage(
                                        `${adapter.displayName} terminated unexpectedly (${exitDetail}).`,
                                        errMsg,
                                        'text'
                                    );
                                    finalizeNativeItem(crashedScenario, 'errored', new vscode.TestMessage(md));
                                    if (store && runId) {
                                        store.applyEvent({
                                            type: 'scenario_finished',
                                            runId,
                                            scenarioId: crashedScenarioId,
                                            status: 'errored',
                                            endTime: Date.now(),
                                            error: {
                                                message: errMsg,
                                                isHookOrProcessError: true
                                            }
                                        });
                                    }
                                } else {
                                    const incompleteMsg = `${adapter.displayName} exited with code 0 before reporting completion for "${crashedScenario.label}".`;
                                    finalizeNativeItem(crashedScenario, 'errored', new vscode.TestMessage(incompleteMsg));
                                    if (store && runId) {
                                        store.applyEvent({
                                            type: 'scenario_finished',
                                            runId,
                                            scenarioId: crashedScenarioId,
                                            status: 'unknown',
                                            endTime: Date.now()
                                        });
                                    }
                                    featureProcessErrors.push(incompleteMsg);
                                }
                            }

                            const targetLeaves = this.collectExecutableLeafItems([item]);
                            const targetIdsForLeaf = (leafId: string): readonly string[] =>
                                invocationIdsByLeafId.get(leafId) ?? [leafId];

                            // 3. Process failed before executing any scenarios, or exited 0 with zero execution events.
                            if ((exitCode !== 0 || exitCode === null || itemDiagnostics.length > 0) && processedItems.size === 0) {
                                const exitDesc = exitCode !== null ? `code ${exitCode}` : 'unexpected termination';
                                const errMessage = resolveActionableFailure();
                                const md = buildSafeMarkdownErrorMessage(
                                    `${adapter.displayName} exited with ${exitDesc}.`,
                                    errMessage,
                                    'text'
                                );
                                const testMsg = new vscode.TestMessage(md);
                                finalizeNativeItem(item, 'failed', testMsg);
                                for (const leaf of targetLeaves) {
                                    if (leaf.id !== item.id) {
                                        finalizeNativeItem(leaf, 'errored', testMsg);
                                    }
                                }
                                if (store && runId) {
                                    const nowTs = Date.now();
                                    for (const leaf of targetLeaves) {
                                        for (const targetScenarioId of targetIdsForLeaf(leaf.id)) {
                                            store.applyEvent({
                                                type: 'scenario_finished',
                                                runId,
                                                scenarioId: targetScenarioId,
                                                status: 'errored',
                                                endTime: nowTs,
                                                error: {
                                                    message: errMessage,
                                                    isHookOrProcessError: true
                                                }
                                            });
                                        }
                                    }
                                    if (batchItems.length === 1) {
                                        finalizeRun('errored', errMessage);
                                    } else {
                                        // Multi-file run: scope the error strictly to this target's scenarios
                                        // so remaining features still run and finalize cleanly.
                                        featureProcessErrors.push(`${item.label}: ${errMessage}`);
                                    }
                                }
                            } else if (exitCode === 0 && processedItems.size === 0 && totalEventsReceived === 0 && targetLeaves.length > 0) {
                                // Never infer pass from missing events: exit code 0 without a single execution event
                                // indicates the runner/formatter did not execute or output was swallowed/corrupted.
                                const errMessage =
                                    adapterResult.missingEventsMessage ||
                                    `${adapter.displayName} exited with code 0 without emitting any execution events.`;
                                const md = buildSafeMarkdownErrorMessage(
                                    `No execution events received from ${adapter.displayName}.`,
                                    errMessage,
                                    'text'
                                );
                                const testMsg = new vscode.TestMessage(md);
                                finalizeNativeItem(item, 'errored', testMsg);
                                for (const leaf of targetLeaves) {
                                    if (leaf.id !== item.id) {
                                        finalizeNativeItem(leaf, 'errored', testMsg);
                                    }
                                }
                                if (store && runId) {
                                    const nowTs = Date.now();
                                    for (const leaf of targetLeaves) {
                                        for (const targetScenarioId of targetIdsForLeaf(leaf.id)) {
                                            store.applyEvent({
                                                type: 'scenario_finished',
                                                runId,
                                                scenarioId: targetScenarioId,
                                                status: 'unknown',
                                                endTime: nowTs
                                            });
                                        }
                                    }
                                }
                                featureProcessErrors.push(errMessage);
                            } else {
                                // 4. Preserve completed partial results and mark remaining unreached leaves cleanly.
                                const markUnprocessed = (node: vscode.TestItem) => {
                                    const realChildren: vscode.TestItem[] = [];
                                    node.children.forEach(child => {
                                        if (!child.id.includes('#error:')) {
                                            realChildren.push(child);
                                        }
                                    });
                                    if (realChildren.length === 0) {
                                        const leafInvIds = invocationIdsByLeafId.get(node.id);
                                        if (leafInvIds && leafInvIds.length > 1) {
                                            const unreachedInvIds = leafInvIds.filter(id => !completedInvocationIds.has(id));
                                            if (store && runId && unreachedInvIds.length > 0) {
                                                const nowTs = Date.now();
                                                for (const invId of unreachedInvIds) {
                                                    store.applyEvent({
                                                        type: 'scenario_finished',
                                                        runId,
                                                        scenarioId: invId,
                                                        status: 'not_executed',
                                                        endTime: nowTs
                                                    });
                                                }
                                            }
                                            if (!finalizedNativeItems.has(node.id)) {
                                                const acc = completedInvocationsByLeafId.get(node.id);
                                                finalizeNativeItem(node, acc && acc.passed > 0 ? 'errored' : 'skipped');
                                            }
                                        } else if (!processedItems.has(node) && !finalizedNativeItems.has(node.id)) {
                                            finalizeNativeItem(node, 'skipped');
                                            if (store && runId && node.id.includes('#scenario:')) {
                                                store.applyEvent({
                                                    type: 'scenario_finished',
                                                    runId,
                                                    scenarioId: node.id,
                                                    status: 'not_executed',
                                                    endTime: Date.now()
                                                });
                                            }
                                        }
                                    } else {
                                        realChildren.forEach(markUnprocessed);
                                    }
                                };
                                markUnprocessed(item);

                                // Detect unexpected process failure or stream corruption after partial results
                                // so partial passes are preserved while the run itself ends coherently as errored.
                                const hasStreamOrStartupDiagnostic = itemDiagnostics.some(d =>
                                    d.priority === 'startup' ||
                                    d.priority === 'stream' ||
                                    d.kind === 'missing_events' ||
                                    d.kind === 'truncated_stream' ||
                                    d.kind === 'malformed_event' ||
                                    d.kind === 'timeout' ||
                                    d.kind === 'missing_executable' ||
                                    d.kind === 'permission_denied' ||
                                    d.kind === 'spawn_error' ||
                                    d.kind === 'adapter_error'
                                );
                                const hasUnexpectedExitAfterPartial =
                                    exitCode === null ||
                                    (exitCode !== 0 && !itemReportedFailure);
                                if (hasStreamOrStartupDiagnostic || hasUnexpectedExitAfterPartial) {
                                    const partialErr = resolveActionableFailure(
                                        `after completing ${processedItems.size} scenario(s)`
                                    );
                                    featureProcessErrors.push(partialErr);
                                }
                            }
                        }
                    }
                } finally {
                    cancelDisposable.dispose();
                    parentCancelSub.dispose();
                    this.activeCancellationSources.delete(batchCts);
                    if (batchToken.isCancellationRequested || batchDebugAborted) {
                        finalizeRun('cancelled');
                    } else if (featureProcessErrors.length > 0) {
                        finalizeRun('errored', featureProcessErrors.join('\n\n'));
                    } else {
                        finalizeRun('finished');
                    }
                    batchCts.dispose();
                    this.clearActiveStepDecoration(undefined, invocationRunId);
                }
            }
        } finally {
            releaseAllReservations();
            if (run && !nativeRunEnded) {
                nativeRunEnded = true;
                run.end();
            }
        }
        return !anyDebugAborted;
    }

}
