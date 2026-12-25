import * as vscode from 'vscode';
import { ConfigurationService } from './configuration';
import { WorkspaceEventBus } from './eventBus';
import { getCachedBehaveProjectConfig, loadBehaveProjectConfigAsync } from './behaveConfig';
import { ResourceIdentity } from './utils/resourceIdentity';
import {
    compileGlobPattern,
    formatVsCodeGlobPattern,
    matchesAnyGlob
} from './utils/globMatcher';
import { BoundedAsyncProbeCache } from './utils/asyncFs';

export class BehaveFileDiscoveryService {
    private pendingEvents = new Map<string, { type: 'create' | 'change' | 'delete'; hadDelete: boolean; seq: number; uri: vscode.Uri; timer: NodeJS.Timeout }>();
    private eventSeq = new Map<string, number>();
    private activeGlobs = new Map<string, { stepGlobs: string[], ignoreGlobs: string[] }>();
    private isRebuildingWatchers = false;
    private fileSystemWatchers = new Map<string, vscode.FileSystemWatcher[]>();
    private watcherSubscriptions = new Map<string, vscode.Disposable[]>();
    public metrics = { totalEventsReceived: 0, totalEventsEmitted: 0 };
    private readonly scanCache = new BoundedAsyncProbeCache<vscode.Uri[]>(5_000, 16);
    private lastFindFilesRef: unknown;

    public invalidateScanCache(): void {
        this.scanCache.clear();
    }

    // Kept for backward compatibility if other classes access it
    private stepWatchers: vscode.FileSystemWatcher[] = [];
    public configService?: ConfigurationService;
    private _eventBus?: WorkspaceEventBus;
    private eventBusDisposable?: vscode.Disposable;

    /**
     * Subscribes to the Workspace Event Bus to receive configuration changes.
     * This service relies on the Event Bus for lifecycle updates rather than direct API calls.
     */
    public set eventBus(bus: WorkspaceEventBus | undefined) {
        this._eventBus = bus;
        this.eventBusDisposable?.dispose();
        if (this._eventBus) {
            this.eventBusDisposable = this._eventBus.onEvent(e => {
                if (e.type === 'stepDiscoveryConfigChanged') {
                    this.rebuildWatchers(e.folder);
                }
            });
        }
    }

    public get eventBus(): WorkspaceEventBus | undefined {
        return this._eventBus;
    }

    // Validates and normalizes an array of glob strings
    public normalizeGlobs(globs: any, defaultGlobs: string[]): string[] {
        if (!globs || !Array.isArray(globs) || globs.length === 0) {
            return defaultGlobs;
        }
        const validGlobs = globs.filter(g => typeof g === 'string' && g.trim().length > 0);
        return validGlobs.length > 0 ? validGlobs : defaultGlobs;
    }

    public getStepGlobs(uri?: vscode.Uri): string[] {
        const globs = this.configService?.getConfiguration(uri)?.behave?.stepGlobs;
        const baseGlobs = (globs && globs.length > 0)
            ? [...globs]
            : ['**/steps/**/*.py', '**/features/steps/**/*.py'];

        // Enrich discovery with paths declared in behave.ini / .behaverc / setup.cfg / pyproject.toml.
        // Read from the non-blocking probe cache and schedule an async warm-up on cache miss so
        // synchronous callers never block the Extension Host event loop on disk I/O.
        const folder = uri ? vscode.workspace.getWorkspaceFolder(uri) : vscode.workspace.workspaceFolders?.[0];
        if (folder && folder.uri.scheme === 'file') {
            const cached = getCachedBehaveProjectConfig(folder.uri.fsPath);
            if (!cached.hit) {
                void loadBehaveProjectConfigAsync(folder.uri.fsPath);
            }
            const behaveCfg = cached.config;
            if (behaveCfg && behaveCfg.paths.length > 0) {
                for (const p of behaveCfg.paths) {
                    const clean = p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
                    if (clean && !clean.endsWith('.feature')) {
                        const candidate = `${clean}/steps/**/*.py`;
                        if (!baseGlobs.includes(candidate)) {
                            baseGlobs.push(candidate);
                        }
                    }
                }
            }
        }

        return baseGlobs;
    }

    public getIgnoreGlobs(uri?: vscode.Uri): string[] {
        if (this.configService) {
            return this.configService.getConfiguration(uri)?.behave?.ignoreGlobs || ['**/node_modules/**', '**/.venv/**', '**/venv/**', '**/env/**', '**/.git/**'];
        }
        return ['**/node_modules/**', '**/.venv/**', '**/venv/**', '**/env/**', '**/.git/**'];
    }

    public getGlobPattern(uri?: vscode.Uri): string {
        const globs = this.getStepGlobs(uri);
        return formatVsCodeGlobPattern(globs);
    }

    public getExcludePattern(uri?: vscode.Uri): string {
        const globs = this.getIgnoreGlobs(uri);
        return formatVsCodeGlobPattern(globs);
    }

    public globToRegex(glob: string, options?: { caseSensitive?: boolean }): RegExp {
        return compileGlobPattern(glob, options).combinedRegex;
    }

    public isIgnored(uri: vscode.Uri, ignoreGlobs?: string[], rootUri?: vscode.Uri): boolean {
        const globs = ignoreGlobs || this.getIgnoreGlobs(uri);
        return matchesAnyGlob(uri, globs, { rootUri });
    }

    /**
     * Canonical eligibility check shared between initial discovery and incremental watcher filtering.
     */
    public isEligibleStepFile(
        uri: vscode.Uri,
        stepGlobs?: readonly string[],
        ignoreGlobs?: readonly string[],
        rootUri?: vscode.Uri
    ): boolean {
        const includes = stepGlobs || this.getStepGlobs(rootUri ?? uri);
        const excludes = ignoreGlobs || this.getIgnoreGlobs(rootUri ?? uri);
        if (matchesAnyGlob(uri, excludes, { rootUri })) {
            return false;
        }
        return matchesAnyGlob(uri, includes, { rootUri });
    }

    private deduplicateStepGlobsForScan(globs: string[]): string[] {
        const unique = Array.from(new Set(globs));
        // `**/features/steps/**/*.py` is a strict subset of `**/steps/**/*.py`
        if (unique.includes('**/steps/**/*.py')) {
            return unique.filter(g => g !== '**/features/steps/**/*.py');
        }
        return unique;
    }

    private buildScanCacheKey(): string {
        const folders = vscode.workspace.workspaceFolders;
        if (!folders || folders.length === 0) {
            return `global::${this.getStepGlobs(undefined).join(',')}::${this.getIgnoreGlobs(undefined).join(',')}`;
        }
        return folders
            .map(f => `${ResourceIdentity.getCanonicalUriString(f.uri)}|${this.getStepGlobs(f.uri).join(',')}|${this.getIgnoreGlobs(f.uri).join(',')}`)
            .join(';;');
    }

    public async getStepFiles(token?: vscode.CancellationToken): Promise<vscode.Uri[]> {
        if (token?.isCancellationRequested) {
            return [];
        }
        if (this.lastFindFilesRef !== vscode.workspace.findFiles) {
            this.scanCache.clear();
            this.lastFindFilesRef = vscode.workspace.findFiles;
        }

        // Pre-warm native Behave config asynchronously before computing step globs
        // so `getStepGlobs()` reads from cache without blocking the event loop.
        const foldersToWarm = vscode.workspace.workspaceFolders ?? [];
        if (foldersToWarm.length > 0) {
            await Promise.all(
                foldersToWarm
                    .filter(f => f.uri.scheme === 'file')
                    .map(f => loadBehaveProjectConfigAsync(f.uri.fsPath))
            );
            if (token?.isCancellationRequested) {
                return [];
            }
        }

        const scanFiles = async (scanToken?: vscode.CancellationToken): Promise<vscode.Uri[]> => {
            const fileMap = new Map<string, vscode.Uri>();

            if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
                const stepGlobs = this.deduplicateStepGlobsForScan(this.getStepGlobs(undefined));
                const excludePattern = this.getExcludePattern(undefined);
                const ignoreGlobs = this.getIgnoreGlobs(undefined);
                for (const pattern of stepGlobs) {
                    if (scanToken?.isCancellationRequested) {
                        return [];
                    }
                    const files = scanToken
                        ? await vscode.workspace.findFiles(pattern, excludePattern, undefined, scanToken)
                        : await vscode.workspace.findFiles(pattern, excludePattern);
                    if (scanToken?.isCancellationRequested) {
                        return [];
                    }
                    for (const file of files) {
                        if (this.isEligibleStepFile(file, stepGlobs, ignoreGlobs)) {
                            fileMap.set(ResourceIdentity.getCanonicalUriString(file), file);
                        }
                    }
                }
                return Array.from(fileMap.values());
            }

            for (const folder of vscode.workspace.workspaceFolders) {
                if (scanToken?.isCancellationRequested) {
                    return [];
                }
                const stepGlobs = this.deduplicateStepGlobsForScan(this.getStepGlobs(folder.uri));
                const excludePattern = this.getExcludePattern(folder.uri);
                const ignoreGlobs = this.getIgnoreGlobs(folder.uri);
                for (const pattern of stepGlobs) {
                    if (scanToken?.isCancellationRequested) {
                        return [];
                    }
                    const relativePattern = new vscode.RelativePattern(folder, pattern);
                    const files = scanToken
                        ? await vscode.workspace.findFiles(relativePattern, excludePattern, undefined, scanToken)
                        : await vscode.workspace.findFiles(relativePattern, excludePattern);
                    if (scanToken?.isCancellationRequested) {
                        return [];
                    }
                    for (const file of files) {
                        if (this.isEligibleStepFile(file, stepGlobs, ignoreGlobs, folder.uri)) {
                            fileMap.set(ResourceIdentity.getCanonicalUriString(file), file);
                        }
                    }
                }
            }

            return Array.from(fileMap.values());
        };

        // Never share or cache partial results from a cancellable probe in scanCache.
        if (token) {
            return scanFiles(token);
        }

        const cacheKey = this.buildScanCacheKey();
        const cached = await this.scanCache.getOrProbe(cacheKey, () => scanFiles(undefined));
        return [...cached];
    }

    public async flushEvent(uriString: string) {
        const canonicalKey = ResourceIdentity.getCanonicalUriString(uriString);
        const pending = this.pendingEvents.get(canonicalKey) ?? this.pendingEvents.get(uriString);
        if (!pending) return;
        this.pendingEvents.delete(canonicalKey);
        this.pendingEvents.delete(uriString);

        const uri = pending.uri;

        try {
            await vscode.workspace.fs.stat(uri);
            if (this.eventSeq.get(canonicalKey) !== pending.seq) {
                return;
            }
            // File exists
            if (pending.type === 'create' && !pending.hadDelete) {
                this.metrics.totalEventsEmitted++;
                this.eventBus?.publish({ type: 'stepFileCreated', uri });
            } else {
                // Change, atomic save, or delete+recreate burst -> emit change
                this.metrics.totalEventsEmitted++;
                this.eventBus?.publish({ type: 'stepFileChanged', uri });
            }
        } catch {
            if (this.eventSeq.get(canonicalKey) !== pending.seq) {
                return;
            }
            // File does not exist: emit delete for pending delete/change/hadDelete so caches never retain stale definitions
            if (pending.type === 'delete' || pending.type === 'change' || pending.hadDelete) {
                this.metrics.totalEventsEmitted++;
                this.eventBus?.publish({ type: 'stepFileDeleted', uri });
            }
            // If create only and it no longer exists, ignore (transient file).
        }
    }

    public queueEvent(uri: vscode.Uri, type: 'create' | 'change' | 'delete', delayMs = 150): void {
        if (type === 'create' || type === 'delete') {
            this.scanCache.clear();
        }
        this.metrics.totalEventsReceived++;
        const canonicalKey = ResourceIdentity.getCanonicalUriString(uri);
        const existing = this.pendingEvents.get(canonicalKey);
        const seq = (this.eventSeq.get(canonicalKey) ?? 0) + 1;
        this.eventSeq.set(canonicalKey, seq);

        let nextType = type;
        let hadDelete = type === 'delete';
        if (existing) {
            clearTimeout(existing.timer);
            hadDelete = existing.hadDelete || type === 'delete';
            // State machine reduction rules
            if (existing.type === 'create' && type === 'change') {
                nextType = 'create';
            } else if (existing.type === 'create' && type === 'delete') {
                // Verify on flush via stat so previously indexed files are never left stale on create+delete bursts
                nextType = 'delete';
            } else if (existing.type === 'change' && type === 'change') {
                nextType = 'change';
            } else if (existing.type === 'change' && type === 'delete') {
                nextType = 'delete';
            } else if (existing.type === 'delete' && type === 'create') {
                nextType = 'change';
            } else if (existing.type === 'delete' && type === 'change') {
                nextType = 'change';
            }
        }

        const timer = setTimeout(() => {
            void this.flushEvent(canonicalKey);
        }, delayMs);

        this.pendingEvents.set(canonicalKey, { type: nextType, hadDelete, seq, uri, timer });
    }

    /**
     * Cancels queued watcher events and invalidates in-flight stat checks under `rootUri`
     * (used when workspace rename/delete handlers settle resources atomically).
     */
    public cancelPendingUnderRoot(rootUri: vscode.Uri): void {
        this.scanCache.clear();
        const canonicalRoot = ResourceIdentity.getCanonicalUriString(rootUri);
        this.eventSeq.set(canonicalRoot, (this.eventSeq.get(canonicalRoot) ?? 0) + 1);
        for (const [uriStr, pending] of Array.from(this.pendingEvents.entries())) {
            if (ResourceIdentity.isUriUnderRoot(uriStr, canonicalRoot)) {
                clearTimeout(pending.timer);
                this.pendingEvents.delete(uriStr);
                this.eventSeq.set(uriStr, (this.eventSeq.get(uriStr) ?? 0) + 1);
            }
        }
        for (const key of Array.from(this.eventSeq.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.eventSeq.set(key, (this.eventSeq.get(key) ?? 0) + 1);
            }
        }
    }

    public async rebuildWatchers(folder?: vscode.WorkspaceFolder) {
        this.scanCache.clear();
        if (this.isRebuildingWatchers) return;
        this.isRebuildingWatchers = true;

        try {
            if (!folder) {
                this.disposeWatchersFor('global');
                this.setupWatchersFor(undefined, 'global');
            } else {
                const id = folder.uri.toString();
                this.disposeWatchersFor(id);
                this.setupWatchersFor(folder, id);
            }
        } finally {
            this.isRebuildingWatchers = false;
        }
    }

    private disposeWatchersFor(id: string) {
        const subs = this.watcherSubscriptions.get(id);
        if (subs) {
            subs.forEach(s => s?.dispose());
        }
        this.watcherSubscriptions.delete(id);

        const watchers = this.fileSystemWatchers.get(id);
        if (watchers) {
            watchers.forEach(w => w?.dispose());
            const disposedSet = new Set(watchers);
            this.stepWatchers = this.stepWatchers.filter(w => !disposedSet.has(w));
        }
        this.fileSystemWatchers.delete(id);
        this.activeGlobs.delete(id);
    }

    public removeWorkspaceFolder(folderUri: vscode.Uri): void {
        const canonical = ResourceIdentity.getCanonicalUriString(folderUri);
        for (const id of Array.from(this.fileSystemWatchers.keys())) {
            if (id === folderUri.toString() || ResourceIdentity.areEqual(id, canonical)) {
                this.disposeWatchersFor(id);
            }
        }
        for (const [uriStr, pending] of Array.from(this.pendingEvents.entries())) {
            if (ResourceIdentity.isUriUnderRoot(uriStr, folderUri)) {
                clearTimeout(pending.timer);
                this.pendingEvents.delete(uriStr);
            }
        }
    }

    private setupWatchersFor(folder: vscode.WorkspaceFolder | undefined, id: string) {
        const uri = folder ? folder.uri : undefined;
        const stepGlobs = this.getStepGlobs(uri);
        const ignoreGlobs = this.getIgnoreGlobs(uri);

        this.activeGlobs.set(id, { stepGlobs: [...stepGlobs], ignoreGlobs: [...ignoreGlobs] });
        const watchers: vscode.FileSystemWatcher[] = [];
        const subs: vscode.Disposable[] = [];

        const wrap = (fileUri: vscode.Uri, type: 'create' | 'change' | 'delete') => {
            if (this.isIgnored(fileUri, ignoreGlobs, uri)) return;
            this.queueEvent(fileUri, type);
        };

        const uniqueGlobs = Array.from(new Set(stepGlobs));
        for (const pattern of uniqueGlobs) {
            const watchPattern = folder ? new vscode.RelativePattern(folder, pattern) : pattern;
            const watcher = vscode.workspace.createFileSystemWatcher(watchPattern);
            const candidates: Array<vscode.Disposable | undefined> = [
                watcher.onDidCreate(u => wrap(u, 'create')),
                watcher.onDidChange(u => wrap(u, 'change')),
                watcher.onDidDelete(u => wrap(u, 'delete'))
            ];
            for (const sub of candidates) {
                if (sub && typeof sub.dispose === 'function') {
                    subs.push(sub);
                }
            }
            watchers.push(watcher);
            this.stepWatchers.push(watcher); // keep in global list for backward compatibility if needed
        }
        this.fileSystemWatchers.set(id, watchers);
        this.watcherSubscriptions.set(id, subs);
    }

    public setupWatchers(): vscode.FileSystemWatcher[] {
        this.disposeWatchers();
        const folders = vscode.workspace.workspaceFolders;
        if (!folders || folders.length === 0) {
            this.rebuildWatchers(undefined);
        } else {
            for (const folder of folders) {
                this.setupWatchersFor(folder, folder.uri.toString());
            }
        }
        return this.stepWatchers;
    }

    public dispose() {
        this.scanCache.clear();
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = undefined;
        this._eventBus = undefined;
        this.disposeWatchers();
    }

    public disposeWatchers(): void {
        for (const pending of this.pendingEvents.values()) {
            clearTimeout(pending.timer);
        }
        this.pendingEvents.clear();
        this.eventSeq.clear();

        for (const subs of this.watcherSubscriptions.values()) {
            subs.forEach(s => s?.dispose());
        }
        this.watcherSubscriptions.clear();

        const disposedWatchers = new Set<vscode.FileSystemWatcher>();
        for (const watchers of this.fileSystemWatchers.values()) {
            watchers.forEach(w => {
                if (!disposedWatchers.has(w)) {
                    disposedWatchers.add(w);
                    w.dispose();
                }
            });
        }
        this.fileSystemWatchers.clear();
        this.activeGlobs.clear();

        this.stepWatchers.forEach(watcher => {
            if (!disposedWatchers.has(watcher)) {
                disposedWatchers.add(watcher);
                watcher.dispose();
            }
        });
        this.stepWatchers = [];
    }

    public getResourceCounts(): { watchers: number; subscriptions: number; pendingTimers: number } {
        let subscriptions = this.eventBusDisposable ? 1 : 0;
        for (const list of this.watcherSubscriptions.values()) {
            subscriptions += list.length;
        }
        return {
            watchers: this.stepWatchers.length,
            subscriptions,
            pendingTimers: this.pendingEvents.size
        };
    }

    public getBestWorkspaceFolder(documentUri: vscode.Uri): vscode.WorkspaceFolder | undefined {
        if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
            return undefined;
        }

        const folder = vscode.workspace.getWorkspaceFolder(documentUri);
        if (folder) {
            return folder;
        }

        return undefined;
    }
}

export const discoveryService = new BehaveFileDiscoveryService();
