import * as vscode from 'vscode';
import * as crypto from 'crypto';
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
    NormalizedExecutionEvent,
    SourceFileSnapshot,
    SourceLocationRef,
    isFailureStatus,
    stripAnsi
} from './executionInspector/models';
import { captureExecutionFingerprint } from './executionInspector/fingerprint';
import { ResourceIdentity } from './utils/resourceIdentity';
import { getUriBaseName, isFeatureResourceUri } from './utils/sourceNavigation';
import { probeFileStat, readFileBufferAsync, readTextFileAsync } from './utils/asyncFs';
import { buildSafeMarkdownErrorMessage } from './webview/security';
import { requireWorkspaceTrust } from './utils/workspaceTrust';
import { mergeUniqueTags } from './scenarioExpansion';

/** Extracts the scenario line number from a TestItem ID of the form `uri#scenario:LINE` */
export function extractLineFromId(id: string): number | undefined {
    const match = id.match(/#scenario:(\d+)(?:#|$)/);
    return match ? parseInt(match[1], 10) : undefined;
}

export function getCanonicalId(uri: vscode.Uri): string {
    return ResourceIdentity.getCanonicalUriString(uri);
}

/**
 * Formats an inline step execution duration badge shown at the end of executed Gherkin step lines.
 */
export function formatStepDurationBadge(
    durationSeconds: number,
    status: string,
    slowThresholdMs: number = 1000
): { text: string; isSlow: boolean; isFailed: boolean } {
    const ms = Math.max(0, Math.round(durationSeconds * 1000));
    const formatted = ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${ms}ms`;
    const isFailed = ['failed', 'error', 'undefined', 'hook_error'].includes(status);
    const isSkipped = status === 'skipped' || status === 'untested';
    const isSlow = !isFailed && !isSkipped && ms >= slowThresholdMs;

    if (isFailed) {
        return { text: `  ✗ ${formatted}`, isSlow: false, isFailed: true };
    }
    if (isSkipped) {
        return { text: `  ○ skipped`, isSlow: false, isFailed: false };
    }
    return {
        text: isSlow ? `  ✓ ${formatted} 🐢` : `  ✓ ${formatted}`,
        isSlow,
        isFailed: false
    };
}


export class GherkinTestController {
    private controller: vscode.TestController;
    private configService: ConfigurationService;
    private executionStore?: ExecutionResultStore;
    private adapterRegistry: ExecutionAdapterRegistry;
    private eventBus?: WorkspaceEventBus;
    private eventBusDisposable?: vscode.Disposable;
    private debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private fileParseGeneration = new Map<string, number>();
    private activeStepDecoration: vscode.TextEditorDecorationType;
    private focusDecoration: vscode.TextEditorDecorationType;
    private stepDurationDecoration: vscode.TextEditorDecorationType;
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
        adapterRegistry?: ExecutionAdapterRegistry
    ) {
        this.configService = configService;
        this.executionStore = executionStore;
        this.adapterRegistry = adapterRegistry ?? createDefaultExecutionAdapterRegistry();
        const cid = testControllerId || 'gherkin-tests';
        this.controller = vscode.tests.createTestController(cid, 'Gherkin Tests');

        this.activeStepDecoration = vscode.window.createTextEditorDecorationType({
            backgroundColor: new vscode.ThemeColor('editor.wordHighlightBackground'),
            isWholeLine: true,
            border: '1px solid',
            borderColor: new vscode.ThemeColor('editor.wordHighlightBorder')
        });
        context.subscriptions.push(this.activeStepDecoration);

        this.focusDecoration = vscode.window.createTextEditorDecorationType({
            backgroundColor: new vscode.ThemeColor('editor.wordHighlightBackground'),
            isWholeLine: true,
            borderWidth: '0 0 0 4px',
            borderStyle: 'solid',
            borderColor: new vscode.ThemeColor('list.highlightForeground')
        });
        context.subscriptions.push(this.focusDecoration);

        this.stepDurationDecoration = vscode.window.createTextEditorDecorationType({
            after: {
                margin: '0 0 0 12px',
                fontStyle: 'italic'
            }
        });
        context.subscriptions.push(this.stepDurationDecoration);

        context.subscriptions.push(
            vscode.window.onDidChangeActiveTextEditor(editor => {
                if (editor && editor.document.languageId === 'feature') {
                    this.applyStepDurationDecorations(editor.document.uri);
                    this.applyActiveStepDecoration(editor);
                }
            })
        );

        if (typeof vscode.window.onDidChangeVisibleTextEditors === 'function') {
            context.subscriptions.push(
                vscode.window.onDidChangeVisibleTextEditors(editors => {
                    for (const editor of editors) {
                        if (editor.document.languageId === 'feature') {
                            this.applyStepDurationDecorations(editor.document.uri);
                            this.applyActiveStepDecoration(editor);
                        }
                    }
                })
            );
        }

        context.subscriptions.push(
            vscode.window.onDidChangeTextEditorSelection(e => {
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
                void this.parseTestsInFileContents(this.getOrCreateFile(e.uri));
            } else if (e.type === 'featureFileDeleted') {
                this.removeFile(e.uri);
            } else if (e.type === 'featureDiscoveryConfigChanged') {
                void this.discoverAllFilesInWorkspace();
            } else if (e.type === 'textDocumentOpened' || e.type === 'textDocumentChanged') {
                const doc = e.type === 'textDocumentOpened' ? e.document : e.event.document;
                if (!isFeatureResourceUri(doc.uri)) { return; }

                if (e.type === 'textDocumentChanged') {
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
        const next = (this.fileParseGeneration.get(canonicalId) ?? 0) + 1;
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
        this.bumpFileParseGeneration(canonicalId);
        const timer = this.debounceTimers.get(canonicalId);
        if (timer) {
            clearTimeout(timer);
            this.debounceTimers.delete(canonicalId);
        }
        this.controller.items.delete(canonicalId);
        this.clearExampleMetadataForFile(canonicalId);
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
        this.bumpFileParseGeneration(canonicalRoot);
        for (const key of Array.from(this.fileParseGeneration.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.bumpFileParseGeneration(key);
            }
        }
        const idsToDelete: string[] = [];
        this.controller.items.forEach(item => {
            if ((item.uri && ResourceIdentity.isUriUnderRoot(item.uri, canonicalRoot)) || ResourceIdentity.isUriUnderRoot(item.id, canonicalRoot)) {
                idsToDelete.push(item.id);
            }
        });
        for (const id of idsToDelete) {
            this.bumpFileParseGeneration(id);
            this.controller.items.delete(id);
            this.clearExampleMetadataForFile(id);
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
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = undefined;
        this.eventBus = undefined;
        this.controller.dispose();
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

    private recordStepDuration(uri: vscode.Uri, oneBasedLine: number, durationSeconds: number, status: string) {
        const cfg = vscode.workspace.getConfiguration('gherkinPowerTools', uri);
        if (!cfg.get<boolean>('execution.showStepDurations', true)) {
            return;
        }
        const slowThresholdMs = cfg.get<number>('execution.slowStepThresholdMs', 1000);
        const badge = formatStepDurationBadge(durationSeconds, status, slowThresholdMs);
        const zeroLine = Math.max(0, oneBasedLine - 1);
        const canonical = getCanonicalId(uri);

        if (!this.stepDurationsByUri.has(canonical)) {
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

    private async discoverAllFilesInWorkspace() {
        if (this.disposed) {
            return;
        }
        const files = await featureDiscoveryService.getFeatureFiles();
        if (this.disposed) {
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
            if (this.disposed) {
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
            this.clearExampleMetadataForFile(fileItem.id);
            fileItem.children.replace([]);
            if (!docAST?.feature) { return; }

            const feature = docAST.feature;
            const featureItem = this.controller.createTestItem(
                `${fileItem.id}#feature`,
                feature.name || 'Unnamed Feature',
                fileItem.uri
            );
            featureItem.description = 'Feature';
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
            for (const child of feature.children) {
                if (child.scenario) {
                    this.addScenario(featureItem, child.scenario, fileItem.uri, featureTags, featureLanguage);
                } else if (child.rule) {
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
                            this.addScenario(ruleItem, ruleChild.scenario, fileItem.uri, ruleEffectiveTags, featureLanguage);
                        }
                    }
                }
            }
        } catch (e) {
            logger.error(`Error parsing file for Test Explorer: ${e}`);
        }
    }

    private addScenario(parentItem: vscode.TestItem, scenario: any, uri: vscode.Uri, inheritedTags: string[] = [], featureLanguage?: string) {
        const line = scenario.location.line;
        const isOutline =
            dialectService.isScenarioOutlineKeyword(scenario.keyword, featureLanguage) ||
            (Array.isArray(scenario.examples) && scenario.examples.length > 0);
        
        const scenarioItem = this.controller.createTestItem(
            `${getCanonicalId(uri)}#scenario:${line}`,
            scenario.name || `Unnamed ${isOutline ? 'Outline' : 'Scenario'}`,
            uri
        );
        scenarioItem.description = isOutline ? 'Scenario Outline' : 'Scenario';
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
                        `${getCanonicalId(uri)}#examples:${exLine}`,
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
                    // Build a readable label using first two columns as preview
                    const preview = cellValues.slice(0, 2).map((v, i) => `${orderedColumns[i] ?? `col${i + 1}`}=${v}`).join(', ');
                    const fullRowValues = cellValues
                        .map((v, i) => `${orderedColumns[i] ?? `col${i + 1}`}=${v}`)
                        .join(' | ');
                    const exampleItem = this.controller.createTestItem(
                        `${getCanonicalId(uri)}#scenario:${rowLine}`,
                        preview || `Row ${rowLine}`,
                        uri
                    );
                    exampleItem.description = 'Example';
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
        if (origin.excludedIds.size > 0) {
            const collectExcluded = (node: vscode.TestItem) => {
                if (origin.excludedIds.has(node.id)) {
                    liveExcluded.push(node);
                    return;
                }
                node.children.forEach(collectExcluded);
            };
            liveItems.forEach(collectExcluded);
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

        const target = resolved.item;
        const targetFolder = target.uri ? vscode.workspace.getWorkspaceFolder(target.uri) : vscode.workspace.getWorkspaceFolder(uri);
        const adapter = this.adapterRegistry.resolve(target.uri ?? uri, targetFolder);

        if (mode === 'debug' && (!adapter.capabilities.debugging || typeof adapter.debugTarget !== 'function')) {
            const reason = `Debugging is not supported by the "${adapter.displayName}" execution adapter.`;
            vscode.window.showWarningMessage(reason);
            return { executed: false, reason };
        }
        if (target.description === 'Example' && !adapter.capabilities.outlineExampleGranularity) {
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
                    node.description !== 'Scenario Outline' &&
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

    private describeExecutableItem(item: vscode.TestItem): ExecutionScenarioDescriptor {
        const line = extractLineFromId(item.id);
        const isOutlineExample = item.description === 'Example';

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
            if (isOutlineExample && cursor.description === 'Examples') {
                if (!exampleGroup) {
                    exampleGroup = cursor.label;
                }
            } else if (isOutlineExample && cursor.description === 'Scenario Outline') {
                scenarioName = cursor.label;
                scenarioId = cursor.id;
            } else if (cursor.description === 'Rule') {
                ruleName = cursor.label;
            } else if (cursor.description === 'Feature') {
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
            if (single.description === 'Example' && single.parent) {
                const outline = single.parent.description === 'Examples' && single.parent.parent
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

            if (node.description === 'Scenario Outline') {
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

        let candidateItems: vscode.TestItem[] = executionItems;
        if (mode === 'run') {
            const supportedItems: vscode.TestItem[] = [];
            let unsupportedOutlineAdapterName: string | undefined;
            for (const item of executionItems) {
                const itemFolder = item.uri ? vscode.workspace.getWorkspaceFolder(item.uri) : undefined;
                const itemAdapter = this.adapterRegistry.resolve(item.uri, itemFolder);
                if (item.description === 'Example' && !itemAdapter.capabilities.outlineExampleGranularity) {
                    unsupportedOutlineAdapterName = itemAdapter.displayName;
                    continue;
                }
                supportedItems.push(item);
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
            const debugFolder = debugTarget.uri ? vscode.workspace.getWorkspaceFolder(debugTarget.uri) : undefined;
            const debugAdapter = this.adapterRegistry.resolve(debugTarget.uri, debugFolder);
            if (!debugAdapter.capabilities.debugging || typeof debugAdapter.debugTarget !== 'function') {
                vscode.window.showWarningMessage(
                    `Debugging is not supported by the "${debugAdapter.displayName}" execution adapter.`
                );
                return false;
            }
            if (debugTarget.description === 'Example' && !debugAdapter.capabilities.outlineExampleGranularity) {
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
            const itemAdapter = this.adapterRegistry.resolve(item.uri, itemFolder);
            itemAdapterMap.set(item, itemAdapter);
            launchAdditionalArgsByItem.set(
                item,
                snapshotExecutionAdditionalArgs(item.uri, this.configService, itemAdapter.frameworkKey, itemFolder)
            );
        }

        // Partition targets into deterministic batches by (adapter.id, workspaceId) so
        // mixed multi-root workspaces with distinct adapters execute independently with
        // accurate per-adapter capabilities, framework IDs, and store runs while sharing
        // the single native VS Code TestRun.
        interface ExecutionBatch {
            readonly key: string;
            readonly adapter: ExecutionAdapter;
            readonly folder?: vscode.WorkspaceFolder;
            readonly workspaceId: string;
            readonly items: vscode.TestItem[];
        }
        const batches: ExecutionBatch[] = [];
        const batchMap = new Map<string, ExecutionBatch>();
        const defaultFolder = vscode.workspace.workspaceFolders?.[0];
        for (const item of effectiveExecutionItems) {
            const itemFolder = item.uri ? vscode.workspace.getWorkspaceFolder(item.uri) : defaultFolder;
            const adapter = itemAdapterMap.get(item) ?? this.adapterRegistry.resolve(item.uri, itemFolder);
            const workspaceId = itemFolder ? ResourceIdentity.getCanonicalUriString(itemFolder.uri) : 'workspace:default';
            const batchKey = `${adapter.id}::${workspaceId}`;
            let batch = batchMap.get(batchKey);
            if (!batch) {
                batch = {
                    key: batchKey,
                    adapter,
                    folder: itemFolder,
                    workspaceId,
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
            if (node.description === 'Scenario Outline' || node.description === 'Examples' || node.description === 'Feature' || node.description === 'Rule') {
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
                    this.runOriginItems.set(runId, {
                        targets: originTargets,
                        excludedIds: new Set(excludedIds)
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
                        /^(-t|--tags|-n|--name|--include|--exclude|--stage)(=|$)/i.test(arg.trim())
                    );
                    const isFullWorkspaceRun =
                        batches.length === 1 &&
                        (!request.include || request.include.length === 0) &&
                        excludedIds.size === 0 &&
                        !hasSelectionFilterArg;
                    const fingerprint = captureExecutionFingerprint({
                        framework: adapter.id,
                        mode,
                        projectName: folder?.name,
                        selectionKind: isFullWorkspaceRun ? 'full' : 'partial',
                        selectedCount: leafItems.length,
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
                        workspaceName: folder?.name,
                        projectName: folder?.name,
                        capabilities: adapter.capabilities,
                        selection: {
                            kind: isFullWorkspaceRun ? 'full' : 'partial',
                            filterSummary: safeFilterSummary,
                            environmentId: configuredEnvId
                        },
                        fingerprint,
                        sourceSnapshots: Object.keys(sourceSnapshots).length > 0 ? sourceSnapshots : undefined,
                        totalSelected: leafItems.length,
                        timestamp: Date.now()
                    });

                    for (const leaf of leafItems) {
                        store.applyEvent({
                            type: 'scenario_enqueued',
                            runId,
                            scenario: this.describeExecutableItem(leaf)
                        });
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
                            try {
                                const debugResult = await adapter.debugTarget!({
                                    runId: invocationRunId,
                                    targetUri: debugUri,
                                    targetLine: line,
                                    workspaceFolder: folder,
                                    configService: this.configService,
                                    additionalArgs: launchAdditionalArgsByItem.get(item),
                                    token: batchToken,
                                    resolveScenario: resolveDescriptorForEvent,
                                    onOutput: (text) => {
                                        if (store && runId) {
                                            store.applyEvent({ type: 'output_appended', runId, text });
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
                                this.clearActiveStepDecoration(debugUri, invocationRunId);
                            }
                        } else if (run) {
                            // Use Cyan (\x1b[36m) to make the "Running" text stand out in the console without looking like an error
                            const headerText = `\r\n\x1b[36m▶ Running: ${item.label}\x1b[0m\r\n`;
                            run.appendOutput(headerText, undefined, item);
                            if (store && runId && adapter.capabilities.executionLogs) {
                                store.applyEvent({ type: 'output_appended', runId, text: headerText });
                            }

                            let capturedOutput = '';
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

                            const resolveNativeItemForScenario = (
                                scenarioId: string,
                                testItemId?: string,
                                evLine?: number,
                                evName?: string
                            ): vscode.TestItem | undefined => {
                                if (currentScenarioItem && (currentScenarioItem.id === scenarioId || (testItemId && currentScenarioItem.id === testItemId))) {
                                    return currentScenarioItem;
                                }
                                if (testItemId) {
                                    const byTestId = findItemByIdRecursive(item, testItemId);
                                    if (byTestId) return byTestId;
                                }
                                const byScenarioId = findItemByIdRecursive(item, scenarioId);
                                if (byScenarioId) return byScenarioId;
                                const lineFromId = evLine ?? extractLineFromId(scenarioId);
                                if (lineFromId !== undefined) {
                                    const byLine = findItemByLine(item, lineFromId);
                                    if (byLine) return byLine;
                                }
                                if (evName) {
                                    return findItemByName(item, evName);
                                }
                                return undefined;
                            };

                            const handleNormalizedEvent = (nEvent: NormalizedExecutionEvent) => {
                                if (nEvent.type !== 'run_metadata_updated' && nEvent.type !== 'output_appended') {
                                    itemEventsReceived++;
                                }
                                if (store) {
                                    store.applyEvent(nEvent);
                                }

                                // Never mutate native TestRun after cancellation or terminal finalization
                                if (token.isCancellationRequested || runFinalized) {
                                    return;
                                }

                                if (nEvent.type === 'output_appended') {
                                    capturedOutput += nEvent.text;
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
                                                typeof nEvent.durationMs === 'number' ? nEvent.durationMs / 1000 : 0,
                                                nEvent.status || 'passed'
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

                            try {
                                adapterResult = await adapter.runTarget({
                                    runId: invocationRunId,
                                    targetUri: item.uri,
                                    targetLine: line,
                                    workspaceFolder: folder,
                                    configService: this.configService,
                                    additionalArgs: launchAdditionalArgsByItem.get(item),
                                    reservation: itemReservation,
                                    token: batchToken,
                                    resolveScenario: resolveDescriptorForEvent,
                                    onOutput: (text) => {
                                        capturedOutput += text;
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
                                    onEvent: handleNormalizedEvent,
                                    onDiagnostic: (diag) => {
                                        itemDiagnostics.push(diag);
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
                                            snapshotOutput += `\x1b[34m• context.${key}\x1b[0m = ${snapshot[key]}\r\n`;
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
                                    finalizeNativeItem(crashedScenario, 'skipped');
                                    if (store && runId) {
                                        store.applyEvent({
                                            type: 'scenario_finished',
                                            runId,
                                            scenarioId: crashedScenarioId,
                                            status: 'unknown',
                                            endTime: Date.now()
                                        });
                                    }
                                    featureProcessErrors.push(
                                        `${adapter.displayName} exited with code 0 before reporting completion for "${crashedScenario.label}".`
                                    );
                                }
                            }

                            const targetLeaves = this.collectExecutableLeafItems([item]);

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
                                        store.applyEvent({
                                            type: 'scenario_finished',
                                            runId,
                                            scenarioId: leaf.id,
                                            status: 'errored',
                                            endTime: nowTs,
                                            error: {
                                                message: errMessage,
                                                isHookOrProcessError: true
                                            }
                                        });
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
                                        store.applyEvent({
                                            type: 'scenario_finished',
                                            runId,
                                            scenarioId: leaf.id,
                                            status: 'unknown',
                                            endTime: nowTs
                                        });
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
                                        if (!processedItems.has(node) && !finalizedNativeItems.has(node.id)) {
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
