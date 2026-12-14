import * as vscode from 'vscode';
import { ConfigurationService } from './configuration';
import { WorkspaceEventBus } from './eventBus';
import { loadBehaveProjectConfig } from './behaveConfig';
import { ResourceIdentity } from './utils/resourceIdentity';
import { compileSafeRegex, normalizeGlobForSafeRegex, safeRegexTest } from './utils/safeRegex';
import { BoundedAsyncProbeCache } from './utils/asyncFs';

export class BehaveFileDiscoveryService {
    private pendingEvents = new Map<string, { type: 'create' | 'change' | 'delete', uri: vscode.Uri, timer: NodeJS.Timeout }>();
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

        // Enrich discovery with paths declared in behave.ini / .behaverc / setup.cfg / pyproject.toml
        const folder = uri ? vscode.workspace.getWorkspaceFolder(uri) : vscode.workspace.workspaceFolders?.[0];
        if (folder && folder.uri.scheme === 'file') {
            const behaveCfg = loadBehaveProjectConfig(folder.uri.fsPath);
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
        return globs.length > 1 ? `{${globs.join(',')}}` : globs[0];
    }

    public getExcludePattern(uri?: vscode.Uri): string {
        const globs = this.getIgnoreGlobs(uri);
        return globs.length > 1 ? `{${globs.join(',')}}` : globs[0];
    }

    public globToRegex(glob: string): RegExp {
        const normalized = normalizeGlobForSafeRegex(glob);
        let pattern = normalized;
        if (pattern.startsWith('**/')) {
            pattern = pattern.substring(3);
        }

        let regexStr = '';
        for (let i = 0; i < pattern.length; i++) {
            if (pattern.substring(i, i + 3) === '/**' && (i + 3 === pattern.length || pattern[i + 3] === '/')) {
                regexStr += '(?:/.*)?';
                i += 2;
                if (i + 1 < pattern.length && pattern[i + 1] === '/') {
                    i++;
                }
                continue;
            }

            const c = pattern[i];
            if (c === '*') {
                if (pattern[i + 1] === '*') {
                    regexStr += '.*';
                    i++;
                } else {
                    regexStr += '[^/]*';
                }
            } else if (c === '?') {
                regexStr += '[^/]';
            } else if ('./+?^${}()|[]\\'.includes(c)) {
                regexStr += '\\' + c;
            } else {
                regexStr += c;
            }
        }
        const compiled = compileSafeRegex(`(?:^|/)${regexStr}$`, {
            flags: 'i',
            strictWildcards: true
        });
        return compiled.ok && compiled.regex ? compiled.regex : /^(?!)$/;
    }

    public isIgnored(uri: vscode.Uri, ignoreGlobs?: string[]): boolean {
        const globs = ignoreGlobs || this.getIgnoreGlobs(uri);
        const pathString = uri.fsPath.replace(/\\/g, '/');

        for (const rawGlob of globs) {
            if (!rawGlob || typeof rawGlob !== 'string' || rawGlob.trim().length === 0) {
                continue;
            }
            const glob = rawGlob.trim().replace(/\\/g, '/');

            // 1. Check path segment ignores like **/node_modules/**, **/.venv/**, **/venv/**, **/env/**
            const segmentMatch = glob.match(/^\*\*\/([^/*]+)\/\*\*$/);
            if (segmentMatch) {
                const segment = segmentMatch[1];
                const segmentRegex = new RegExp(`(?:^|/)${segment.replace(/[-[\]{}()+^$.,\\#\s]/g, '\\$&')}(?:/|$)`, 'i');
                if (segmentRegex.test(pathString)) {
                    return true;
                }
                continue;
            }

            // 2. Check general glob pattern
            try {
                const regex = this.globToRegex(glob);
                if (
                    safeRegexTest(regex, pathString, { caseInsensitive: true, unboundedWildcardCount: 2 }).matched ||
                    safeRegexTest(regex, uri.path, { caseInsensitive: true, unboundedWildcardCount: 2 }).matched
                ) {
                    return true;
                }
            } catch (err) {
                if (pathString.includes(glob)) {
                    return true;
                }
            }
        }

        return false;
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

    public async getStepFiles(): Promise<vscode.Uri[]> {
        if (this.lastFindFilesRef !== vscode.workspace.findFiles) {
            this.scanCache.clear();
            this.lastFindFilesRef = vscode.workspace.findFiles;
        }
        const cacheKey = this.buildScanCacheKey();
        const cached = await this.scanCache.getOrProbe(cacheKey, async () => {
            const fileMap = new Map<string, vscode.Uri>();

            if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
                const stepGlobs = this.deduplicateStepGlobsForScan(this.getStepGlobs(undefined));
                const excludePattern = this.getExcludePattern(undefined);
                const ignoreGlobs = this.getIgnoreGlobs(undefined);
                for (const pattern of stepGlobs) {
                    const files = await vscode.workspace.findFiles(pattern, excludePattern);
                    for (const file of files) {
                        if (!this.isIgnored(file, ignoreGlobs)) {
                            fileMap.set(file.toString(), file);
                        }
                    }
                }
                return Array.from(fileMap.values());
            }

            for (const folder of vscode.workspace.workspaceFolders) {
                const stepGlobs = this.deduplicateStepGlobsForScan(this.getStepGlobs(folder.uri));
                const excludePattern = this.getExcludePattern(folder.uri);
                const ignoreGlobs = this.getIgnoreGlobs(folder.uri);
                for (const pattern of stepGlobs) {
                    const relativePattern = new vscode.RelativePattern(folder, pattern);
                    const files = await vscode.workspace.findFiles(relativePattern, excludePattern);
                    for (const file of files) {
                        if (!this.isIgnored(file, ignoreGlobs)) {
                            fileMap.set(file.toString(), file);
                        }
                    }
                }
            }

            return Array.from(fileMap.values());
        });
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
            // File exists
            if (pending.type === 'create') {
                this.metrics.totalEventsEmitted++;
                this.eventBus?.publish({ type: 'stepFileCreated', uri });
            } else if (pending.type === 'change') {
                this.metrics.totalEventsEmitted++;
                this.eventBus?.publish({ type: 'stepFileChanged', uri });
            } else if (pending.type === 'delete') {
                // Was deleted but exists? Likely an atomic save (change/delete/create). Convert to change.
                this.metrics.totalEventsEmitted++;
                this.eventBus?.publish({ type: 'stepFileChanged', uri });
            }
        } catch (e) {
            // File does not exist: emit delete for pending delete/change so caches never retain stale definitions
            if (pending.type === 'delete' || pending.type === 'change') {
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

        let nextType = type;
        if (existing) {
            clearTimeout(existing.timer);
            // State machine reduction rules
            if (existing.type === 'create' && type === 'change') {
                nextType = 'create';
            } else if (existing.type === 'create' && type === 'delete') {
                this.pendingEvents.delete(canonicalKey);
                return; // cancel transient create+delete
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

        this.pendingEvents.set(canonicalKey, { type: nextType, uri, timer });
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
            if (this.isIgnored(fileUri, ignoreGlobs)) return;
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
        this.rebuildWatchers(undefined);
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
