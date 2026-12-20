import * as vscode from 'vscode';
import { ConfigurationService } from './configuration';
import { WorkspaceEventBus } from './eventBus';
import { ResourceIdentity } from './utils/resourceIdentity';
import {
    compileGlobPattern,
    formatVsCodeGlobPattern,
    matchesAnyGlob
} from './utils/globMatcher';
import { BoundedAsyncProbeCache } from './utils/asyncFs';

interface FeatureFileDiagnostics {
    includedCount: number;
    ignoredCount: number;
    staleCount: number;
}

export class FeatureDiscoveryService {
    private featureWatchers: vscode.FileSystemWatcher[] = [];
    private watcherSubscriptions: vscode.Disposable[] = [];
    private debounceTimers: Map<string, NodeJS.Timeout> = new Map();
    private pendingEvents = new Map<string, { type: 'create' | 'change' | 'delete'; hadDelete: boolean; seq: number; uri: vscode.Uri; timer: NodeJS.Timeout }>();
    private eventSeq = new Map<string, number>();
    public configService?: ConfigurationService;
    private _eventBus?: WorkspaceEventBus;
    private eventBusDisposable?: vscode.Disposable;
    private _lastIncludedCount = 0;
    private _lastIgnoredCount = 0;
    private readonly scanCache = new BoundedAsyncProbeCache<vscode.Uri[]>(5_000, 16);
    private lastFindFilesRef: unknown;

    public invalidateScanCache(): void {
        this.scanCache.clear();
    }

    /**
     * Subscribes to the Workspace Event Bus to receive configuration changes.
     */
    public set eventBus(bus: WorkspaceEventBus | undefined) {
        this._eventBus = bus;
        this.eventBusDisposable?.dispose();
        if (this._eventBus) {
            this.eventBusDisposable = this._eventBus.onEvent(e => {
                if (e.type === 'featureDiscoveryConfigChanged') {
                    this.rebuildWatchers();
                }
            });
        }
    }

    private rebuildWatchers() {
        this.scanCache.clear();
        this.disposeWatchers();
        this.setupWatchers();
    }

    public get eventBus(): WorkspaceEventBus | undefined {
        return this._eventBus;
    }

    public getFeatureGlobs(uri?: vscode.Uri): string[] {
        const globs = this.configService?.getConfiguration(uri).featureGlobs;
        if (globs && globs.length > 0) {
            return globs;
        }
        return ['**/*.feature'];
    }

    public getIgnoreGlobs(uri?: vscode.Uri): string[] {
        if (this.configService) {
            return this.configService.getConfiguration(uri).behave.ignoreGlobs;
        }
        return ['**/node_modules/**', '**/.venv/**', '**/venv/**', '**/env/**', '**/.git/**'];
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
    public isEligibleFeatureFile(
        uri: vscode.Uri,
        featureGlobs?: readonly string[],
        ignoreGlobs?: readonly string[],
        rootUri?: vscode.Uri
    ): boolean {
        const includes = featureGlobs || this.getFeatureGlobs(rootUri ?? uri);
        const excludes = ignoreGlobs || this.getIgnoreGlobs(rootUri ?? uri);
        if (matchesAnyGlob(uri, excludes, { rootUri })) {
            return false;
        }
        return matchesAnyGlob(uri, includes, { rootUri });
    }

    private buildScanCacheKey(): string {
        const folders = vscode.workspace.workspaceFolders;
        if (!folders || folders.length === 0) {
            return `global::${this.getFeatureGlobs(undefined).join(',')}::${this.getIgnoreGlobs(undefined).join(',')}`;
        }
        return folders
            .map(f => `${ResourceIdentity.getCanonicalUriString(f.uri)}|${this.getFeatureGlobs(f.uri).join(',')}|${this.getIgnoreGlobs(f.uri).join(',')}`)
            .join(';;');
    }

    public async getFeatureFiles(): Promise<vscode.Uri[]> {
        if (this.lastFindFilesRef !== vscode.workspace.findFiles) {
            this.scanCache.clear();
            this.lastFindFilesRef = vscode.workspace.findFiles;
        }
        const cacheKey = this.buildScanCacheKey();
        const cached = await this.scanCache.getOrProbe(cacheKey, async () => {
            const fileMap = new Map<string, vscode.Uri>();
            let included = 0;
            let ignored = 0;

            if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
                const featureGlobs = this.getFeatureGlobs(undefined);
                const excludePattern = this.getExcludePattern(undefined);
                const ignoreGlobs = this.getIgnoreGlobs(undefined);
                for (const pattern of featureGlobs) {
                    const files = await vscode.workspace.findFiles(pattern, excludePattern);
                    for (const file of files) {
                        if (this.isEligibleFeatureFile(file, featureGlobs, ignoreGlobs)) {
                            fileMap.set(ResourceIdentity.getCanonicalUriString(file), file);
                            included++;
                        } else {
                            ignored++;
                        }
                    }
                }
            } else {
                for (const folder of vscode.workspace.workspaceFolders) {
                    const featureGlobs = this.getFeatureGlobs(folder.uri);
                    const excludePattern = this.getExcludePattern(folder.uri);
                    const ignoreGlobs = this.getIgnoreGlobs(folder.uri);
                    for (const pattern of featureGlobs) {
                        const relativePattern = new vscode.RelativePattern(folder, pattern);
                        const files = await vscode.workspace.findFiles(relativePattern, excludePattern);
                        for (const file of files) {
                            if (this.isEligibleFeatureFile(file, featureGlobs, ignoreGlobs, folder.uri)) {
                                fileMap.set(ResourceIdentity.getCanonicalUriString(file), file);
                                included++;
                            } else {
                                ignored++;
                            }
                        }
                    }
                }
            }

            this._lastIncludedCount = included;
            this._lastIgnoredCount = ignored;
            return Array.from(fileMap.values());
        });
        return [...cached];
    }

    public debounceEvent(key: string, fn: () => void, delayMs = 100): void {
        if (this.debounceTimers.has(key)) {
            clearTimeout(this.debounceTimers.get(key)!);
        }
        const timer = setTimeout(() => {
            this.debounceTimers.delete(key);
            fn();
        }, delayMs);
        this.debounceTimers.set(key, timer);
    }

    /**
     * Coalesces rapid create/change/delete events per canonical URI using a deterministic
     * state machine and verifies actual file existence on disk before publishing so rapid
     * delete+recreate, atomic saves, and renames never emit out-of-order events.
     */
    public queueEvent(uri: vscode.Uri, type: 'create' | 'change' | 'delete', delayMs = 100): void {
        if (type === 'create' || type === 'delete') {
            this.scanCache.clear();
        }
        const canonicalKey = ResourceIdentity.getCanonicalUriString(uri);
        const existing = this.pendingEvents.get(canonicalKey);
        const seq = (this.eventSeq.get(canonicalKey) ?? 0) + 1;
        this.eventSeq.set(canonicalKey, seq);

        let nextType = type;
        let hadDelete = type === 'delete';
        if (existing) {
            clearTimeout(existing.timer);
            hadDelete = existing.hadDelete || type === 'delete';
            if (existing.type === 'create' && type === 'change') {
                nextType = 'create';
            } else if (existing.type === 'create' && type === 'delete') {
                // Transient create+delete may still need delete if previously indexed; verify via stat on flush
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

    public async flushEvent(canonicalKey: string): Promise<void> {
        const pending = this.pendingEvents.get(canonicalKey);
        if (!pending) {
            return;
        }
        this.pendingEvents.delete(canonicalKey);

        if (pending.type === 'delete' || pending.hadDelete) {
            try {
                await vscode.workspace.fs.stat(pending.uri);
                if (this.eventSeq.get(canonicalKey) !== pending.seq) {
                    return;
                }
                // File still exists on disk (atomic save or delete+recreate) -> emit changed
                this._eventBus?.publish({ type: 'featureFileChanged', uri: pending.uri });
            } catch {
                if (this.eventSeq.get(canonicalKey) !== pending.seq) {
                    return;
                }
                // File does not exist on disk -> emit deleted so caches/diagnostics never retain stale entries
                this._eventBus?.publish({ type: 'featureFileDeleted', uri: pending.uri });
            }
            return;
        }

        if (this.eventSeq.get(canonicalKey) !== pending.seq) {
            return;
        }
        if (pending.type === 'create') {
            this._eventBus?.publish({ type: 'featureFileCreated', uri: pending.uri });
        } else {
            this._eventBus?.publish({ type: 'featureFileChanged', uri: pending.uri });
        }
    }

    /**
     * Cancels queued watcher events and invalidates in-flight stat checks under `rootUri`
     * (used when workspace rename/delete handlers settle resources atomically).
     */
    public cancelPendingUnderRoot(rootUri: vscode.Uri): void {
        this.scanCache.clear();
        const canonicalRoot = ResourceIdentity.getCanonicalUriString(rootUri);
        this.eventSeq.set(canonicalRoot, (this.eventSeq.get(canonicalRoot) ?? 0) + 1);
        for (const [key, timer] of Array.from(this.debounceTimers.entries())) {
            const uriPart = key.slice(key.indexOf(':') + 1);
            if (ResourceIdentity.isUriUnderRoot(uriPart, canonicalRoot)) {
                clearTimeout(timer);
                this.debounceTimers.delete(key);
            }
        }
        for (const [canonicalKey, pending] of Array.from(this.pendingEvents.entries())) {
            if (ResourceIdentity.isUriUnderRoot(canonicalKey, canonicalRoot)) {
                clearTimeout(pending.timer);
                this.pendingEvents.delete(canonicalKey);
                this.eventSeq.set(canonicalKey, (this.eventSeq.get(canonicalKey) ?? 0) + 1);
            }
        }
        for (const key of Array.from(this.eventSeq.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.eventSeq.set(key, (this.eventSeq.get(key) ?? 0) + 1);
            }
        }
    }

    public setupWatchers(): vscode.FileSystemWatcher[] {
        this.disposeWatchers();

        const wrapCreated = (uri: vscode.Uri, folderUri?: vscode.Uri) => {
            const ignoreGlobs = this.getIgnoreGlobs(folderUri);
            if (this.isIgnored(uri, ignoreGlobs, folderUri)) return;
            this.queueEvent(uri, 'create');
        };

        const wrapChanged = (uri: vscode.Uri, folderUri?: vscode.Uri) => {
            const ignoreGlobs = this.getIgnoreGlobs(folderUri);
            if (this.isIgnored(uri, ignoreGlobs, folderUri)) return;
            this.queueEvent(uri, 'change');
        };

        const wrapDeleted = (uri: vscode.Uri, folderUri?: vscode.Uri) => {
            const ignoreGlobs = this.getIgnoreGlobs(folderUri);
            if (this.isIgnored(uri, ignoreGlobs, folderUri)) return;
            this.queueEvent(uri, 'delete');
        };
        
        const trackWatcherSubs = (watcher: vscode.FileSystemWatcher, folderUri?: vscode.Uri) => {
            const candidates: Array<vscode.Disposable | undefined> = [
                watcher.onDidCreate(uri => wrapCreated(uri, folderUri)),
                watcher.onDidChange(uri => wrapChanged(uri, folderUri)),
                watcher.onDidDelete(uri => wrapDeleted(uri, folderUri))
            ];
            for (const sub of candidates) {
                if (sub && typeof sub.dispose === 'function') {
                    this.watcherSubscriptions.push(sub);
                }
            }
        };

        if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
            const uniqueGlobs = Array.from(new Set(this.getFeatureGlobs(undefined)));
            for (const pattern of uniqueGlobs) {
                const watcher = vscode.workspace.createFileSystemWatcher(pattern);
                trackWatcherSubs(watcher);
                this.featureWatchers.push(watcher);
            }
            return this.featureWatchers;
        }

        for (const folder of vscode.workspace.workspaceFolders) {
            const uniqueGlobs = Array.from(new Set(this.getFeatureGlobs(folder.uri)));
            for (const pattern of uniqueGlobs) {
                const relativePattern = new vscode.RelativePattern(folder, pattern);
                const watcher = vscode.workspace.createFileSystemWatcher(relativePattern);
                trackWatcherSubs(watcher, folder.uri);
                this.featureWatchers.push(watcher);
            }
        }
        
        return this.featureWatchers;
    }

    public removeWorkspaceFolder(folderUri: vscode.Uri): void {
        this.scanCache.clear();
        for (const [key, timer] of Array.from(this.debounceTimers.entries())) {
            const uriPart = key.slice(key.indexOf(':') + 1);
            if (ResourceIdentity.isUriUnderRoot(uriPart, folderUri)) {
                clearTimeout(timer);
                this.debounceTimers.delete(key);
            }
        }
        for (const [canonicalKey, pending] of Array.from(this.pendingEvents.entries())) {
            if (ResourceIdentity.isUriUnderRoot(canonicalKey, folderUri)) {
                clearTimeout(pending.timer);
                this.pendingEvents.delete(canonicalKey);
            }
        }
        if (this.featureWatchers.length > 0) {
            this.setupWatchers();
        }
    }

    public dispose() {
        this.scanCache.clear();
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = undefined;
        this._eventBus = undefined;
        this.disposeWatchers();
    }

    public disposeWatchers(): void {
        for (const timer of this.debounceTimers.values()) {
            clearTimeout(timer);
        }
        this.debounceTimers.clear();

        for (const pending of this.pendingEvents.values()) {
            clearTimeout(pending.timer);
        }
        this.pendingEvents.clear();
        this.eventSeq.clear();

        while (this.watcherSubscriptions.length > 0) {
            this.watcherSubscriptions.pop()?.dispose();
        }

        this.featureWatchers.forEach(watcher => watcher.dispose());
        this.featureWatchers = [];
    }

    public getResourceCounts(): { watchers: number; subscriptions: number; pendingTimers: number } {
        return {
            watchers: this.featureWatchers.length,
            subscriptions: this.watcherSubscriptions.length + (this.eventBusDisposable ? 1 : 0),
            pendingTimers: this.debounceTimers.size + this.pendingEvents.size
        };
    }

    public getDiagnostics(): FeatureFileDiagnostics {
        return {
            includedCount: this._lastIncludedCount,
            ignoredCount: this._lastIgnoredCount,
            staleCount: 0 // Tracked by cache, not discovery service
        };
    }
}

export const featureDiscoveryService = new FeatureDiscoveryService();
