import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationService, buildFeatureGlobsFromRoots } from '../configuration';
import { WorkspaceEventBus } from '../eventBus';
import { PROJECT_CONFIG_FILENAMES } from '../projectConfigResolution';
import { formatVsCodeGlobPattern, matchesAnyGlob } from '../utils/globMatcher';
import { ResourceIdentity } from '../utils/resourceIdentity';
import { isResourceUriCaseSensitive } from '../utils/uriCanonicalizer';
import { resolveWorkspaceRootForUri } from '../utils/workspaceScope';

/**
 * Project-scoped discovery, file watching, and incremental invalidation for
 * `pytest-bdd` workspaces.
 *
 * Design invariants:
 * - Reuses unified glob & exclusion semantics (`globMatcher.ts`, `ignoreGlobs`,
 *   and `buildFeatureGlobsFromRoots`) without scanning virtual environments or
 *   Python cache directories.
 * - Discovers `.feature` files, `conftest.py`, Python test/step modules outside
 *   Behave's `steps/` convention, and pytest/project config files.
 * - Strictly enforces deepest-root multi-root ownership (`workspaceScope.ts`)
 *   and symlink containment/cycle protection so sibling or nested roots never
 *   contaminate each other.
 * - Reuses the per-project index across queries (no repeated full scans) and
 *   cancels stale in-flight scans via monotonic generations + `CancellationToken`.
 * - Invalidates dependent bindings and `conftest.py` fixture subtrees
 *   incrementally on file create/change/delete/rename and config updates.
 */

export type PytestBddDiscoveredFileKind = 'feature' | 'conftest' | 'python_module' | 'config';

export type PytestBddInvalidationScope =
    | 'feature'
    | 'module_bindings'
    | 'fixture_subtree'
    | 'project';

export type PytestBddInvalidationReason =
    | 'feature_created'
    | 'feature_changed'
    | 'feature_deleted'
    | 'feature_renamed'
    | 'module_created'
    | 'module_changed'
    | 'module_deleted'
    | 'module_renamed'
    | 'conftest_created'
    | 'conftest_changed'
    | 'conftest_deleted'
    | 'conftest_renamed'
    | 'config_changed'
    | 'workspace_folder_removed'
    | 'manual_refresh';

export interface PytestBddScopeInvalidationEvent {
    readonly projectRootUri: vscode.Uri;
    readonly projectRootCanonicalUri: string;
    readonly folder?: vscode.WorkspaceFolder;
    readonly reason: PytestBddInvalidationReason;
    readonly scope: PytestBddInvalidationScope;
    readonly affectedDirectories: readonly string[];
    readonly invalidatedFeatureUris: readonly string[];
    readonly invalidatedModuleUris: readonly string[];
    readonly invalidatedConftestUris: readonly string[];
    readonly requiresFullRescan: boolean;
}

export interface PytestBddProjectScopeSnapshot {
    readonly projectRootUri: vscode.Uri;
    readonly projectRootCanonicalUri: string;
    readonly generation: number;
    readonly initialized: boolean;
    readonly scanCount: number;
    readonly cancelledScanCount: number;
    readonly features: readonly vscode.Uri[];
    readonly conftests: readonly vscode.Uri[];
    readonly pythonModules: readonly vscode.Uri[];
    readonly configFiles: readonly vscode.Uri[];
}

export interface SymlinkContainmentResult {
    readonly allowed: boolean;
    readonly isSymlink: boolean;
    readonly reason?: 'broken_symlink' | 'escapes_project_root' | 'inside_nested_root';
    readonly realPath?: string;
}

const DEFAULT_BASE_IGNORE_GLOBS: readonly string[] = [
    '**/node_modules/**',
    '**/.venv/**',
    '**/venv/**',
    '**/env/**',
    '**/.git/**'
];

const PYTHON_TOOLING_IGNORE_GLOBS: readonly string[] = [
    '**/__pycache__/**',
    '**/.pytest_cache/**',
    '**/.tox/**',
    '**/.nox/**',
    '**/.mypy_cache/**',
    '**/.ruff_cache/**',
    '**/site-packages/**',
    '**/dist-packages/**',
    '**/.eggs/**'
];

const PYTEST_CONFIG_BASENAMES = new Set<string>([
    'pyproject.toml',
    'pytest.ini',
    '.pytest.ini',
    'setup.cfg',
    'tox.ini',
    ...PROJECT_CONFIG_FILENAMES
]);

const MAX_DIR_WALK_DEPTH = 32;
const MAX_DIR_WALK_FILES = 10_000;

interface ProjectScopeState {
    projectRootUri: vscode.Uri;
    projectRootCanonicalUri: string;
    folder?: vscode.WorkspaceFolder;
    generation: number;
    initialized: boolean;
    scanCount: number;
    cancelledScanCount: number;
    inFlightScan?: Promise<PytestBddProjectScopeSnapshot>;
    activeScanCts?: vscode.CancellationTokenSource;
    features: Map<string, vscode.Uri>;
    conftests: Map<string, vscode.Uri>;
    pythonModules: Map<string, vscode.Uri>;
    configFiles: Map<string, vscode.Uri>;
    /** featureCanonicalUri -> Set<moduleCanonicalUri> */
    featureToModules: Map<string, Set<string>>;
    /** moduleCanonicalUri -> Set<featureCanonicalUri> */
    moduleToFeatures: Map<string, Set<string>>;
}

function getUriBaseNameLower(uri: vscode.Uri): string {
    const raw = (uri.path || uri.fsPath || '').replace(/\\/g, '/');
    const idx = raw.lastIndexOf('/');
    return (idx >= 0 ? raw.slice(idx + 1) : raw).toLowerCase();
}

function getCanonicalParentDir(uri: vscode.Uri): string {
    const canonical = ResourceIdentity.getCanonicalUriString(uri);
    const idx = canonical.lastIndexOf('/');
    return idx > 0 ? canonical.slice(0, idx) : canonical;
}

function isCanonicalUriUnderDir(candidateCanonical: string, dirCanonical: string): boolean {
    if (candidateCanonical === dirCanonical) {
        return true;
    }
    const prefix = dirCanonical.endsWith('/') ? dirCanonical : `${dirCanonical}/`;
    return candidateCanonical.startsWith(prefix);
}

function normalizePosixRelative(rootFsPath: string, targetFsPath: string): string | undefined {
    const rel = path.relative(rootFsPath, targetFsPath);
    if (!rel || rel === '.') {
        return '.';
    }
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
        return undefined;
    }
    return rel.replace(/\\/g, '/');
}

/**
 * Verifies that a local `file://` URI (including symlinks) stays strictly
 * contained inside its owning `projectRootUri` and does not escape into a
 * sibling or nested workspace root or point to a broken target.
 * Non-`file://` schemes (remote/virtual) pass cleanly without local `fs` probes.
 */
export async function checkSymlinkContainment(
    uri: vscode.Uri,
    projectRootUri: vscode.Uri,
    folders?: readonly vscode.WorkspaceFolder[]
): Promise<SymlinkContainmentResult> {
    if (uri.scheme !== 'file' || projectRootUri.scheme !== 'file') {
        return { allowed: true, isSymlink: false };
    }

    let lstat: fs.Stats;
    try {
        lstat = await fs.promises.lstat(uri.fsPath);
    } catch {
        return { allowed: false, isSymlink: false, reason: 'broken_symlink' };
    }

    const isSymlink = lstat.isSymbolicLink();
    if (!isSymlink) {
        return { allowed: true, isSymlink: false, realPath: uri.fsPath };
    }

    let realTarget: string;
    let realRoot: string;
    try {
        [realTarget, realRoot] = await Promise.all([
            fs.promises.realpath(uri.fsPath),
            fs.promises.realpath(projectRootUri.fsPath)
        ]);
    } catch {
        return { allowed: false, isSymlink: true, reason: 'broken_symlink' };
    }

    const relToRoot = normalizePosixRelative(realRoot, realTarget);
    if (relToRoot === undefined) {
        return { allowed: false, isSymlink: true, reason: 'escapes_project_root', realPath: realTarget };
    }

    // Ensure the resolved real target does not cross into a nested sub-root owned by another folder
    const effectiveFolders = folders ?? vscode.workspace.workspaceFolders;
    if (effectiveFolders && effectiveFolders.length > 1) {
        const realTargetUri = vscode.Uri.file(realTarget);
        const targetOwner = resolveWorkspaceRootForUri(realTargetUri, effectiveFolders);
        if (targetOwner && !ResourceIdentity.areEqual(targetOwner, projectRootUri)) {
            return { allowed: false, isSymlink: true, reason: 'inside_nested_root', realPath: realTarget };
        }
    }

    return { allowed: true, isSymlink: true, realPath: realTarget };
}

/**
 * Coordinates project-scoped `pytest-bdd` discovery, file watching, and
 * incremental binding/fixture invalidation without repeated full scans.
 */
export class PytestBddDiscoveryService implements vscode.Disposable {
    public configService?: ConfigurationService;
    private _eventBus?: WorkspaceEventBus;
    private eventBusDisposable?: vscode.Disposable;
    private readonly projects = new Map<string, ProjectScopeState>();
    private readonly rootMutationGeneration = new Map<string, number>();
    private nextMutationGen = 1;
    private readonly folderWatchers = new Map<string, vscode.FileSystemWatcher[]>();
    private readonly folderWatcherSubs = new Map<string, vscode.Disposable[]>();
    private readonly pendingEvents = new Map<
        string,
        {
            readonly uri: vscode.Uri;
            readonly folder?: vscode.WorkspaceFolder;
            readonly type: 'create' | 'change' | 'delete';
            readonly timer: NodeJS.Timeout;
        }
    >();
    private readonly invalidationEmitter = new vscode.EventEmitter<PytestBddScopeInvalidationEvent>();
    public readonly onDidInvalidate: vscode.Event<PytestBddScopeInvalidationEvent> = this.invalidationEmitter.event;
    private disposed = false;

    public set eventBus(bus: WorkspaceEventBus | undefined) {
        this._eventBus = bus;
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = undefined;
        if (this._eventBus && !this.disposed) {
            this.eventBusDisposable = this._eventBus.onEvent(event => {
                if (this.disposed) {
                    return;
                }
                if (
                    event.type === 'featureDiscoveryConfigChanged' ||
                    event.type === 'executionConfigChanged' ||
                    event.type === 'stepDiscoveryConfigChanged'
                ) {
                    void this.handleConfigurationChanged(event.folder);
                }
            });
        }
    }

    public get eventBus(): WorkspaceEventBus | undefined {
        return this._eventBus;
    }

    /**
     * Returns the merged exclusion globs for `projectRootUri` combining the
     * workspace's `ignoreGlobs` with standard Python cache/venv exclusions.
     */
    public getIgnoreGlobs(projectRootUri?: vscode.Uri): string[] {
        const configured = this.configService?.getConfiguration(projectRootUri)?.behave?.ignoreGlobs;
        const base = configured && configured.length > 0 ? configured : DEFAULT_BASE_IGNORE_GLOBS;
        return Array.from(new Set([...base, ...PYTHON_TOOLING_IGNORE_GLOBS]));
    }

    /**
     * Returns effective `.feature` discovery globs for `projectRootUri`
     * honoring configured `featureRoots` and preserving `**\/*.feature` fallback.
     */
    public getFeatureGlobs(projectRootUri?: vscode.Uri): string[] {
        const config = this.configService?.getConfiguration(projectRootUri);
        return buildFeatureGlobsFromRoots(config?.featureRoots, config?.featureGlobs);
    }

    /**
     * Returns true when `uri` belongs strictly to `projectRootUri` as its
     * deepest owning workspace root (preventing parent roots from claiming
     * files owned by a nested workspace folder).
     */
    public isOwnedByProjectRoot(
        uri: vscode.Uri,
        projectRootUri: vscode.Uri,
        folders?: readonly vscode.WorkspaceFolder[]
    ): boolean {
        if (!ResourceIdentity.isUriUnderRoot(uri, projectRootUri)) {
            return false;
        }
        const effectiveFolders = folders ?? vscode.workspace.workspaceFolders;
        if (!effectiveFolders || effectiveFolders.length <= 1) {
            return true;
        }
        const deepestOwner = resolveWorkspaceRootForUri(uri, effectiveFolders);
        if (!deepestOwner) {
            return true;
        }
        return ResourceIdentity.areEqual(deepestOwner, projectRootUri);
    }

    /**
     * Classifies a candidate URI inside `projectRootUri` using unified glob
     * and exclusion rules, returning `undefined` for ignored,
     * out-of-root, or unrelated files.
     */
    public classifyFile(
        uri: vscode.Uri,
        projectRootUri: vscode.Uri,
        folders?: readonly vscode.WorkspaceFolder[]
    ): PytestBddDiscoveredFileKind | undefined {
        if (!this.isOwnedByProjectRoot(uri, projectRootUri, folders)) {
            return undefined;
        }

        const ignoreGlobs = this.getIgnoreGlobs(projectRootUri);
        if (matchesAnyGlob(uri, ignoreGlobs, { rootUri: projectRootUri })) {
            return undefined;
        }

        const baseLower = getUriBaseNameLower(uri);
        if (baseLower === 'conftest.py') {
            return 'conftest';
        }

        // Check pytest / project configuration files (root-level standard names or configured pytest.configFile)
        const config = this.configService?.getConfiguration(projectRootUri);
        const customConfigRel = config?.pytest?.configFile?.trim().replace(/\\/g, '/').replace(/^\.\//, '');
        if (customConfigRel) {
            if (matchesAnyGlob(uri, [customConfigRel], { rootUri: projectRootUri })) {
                return 'config';
            }
        }
        if (PYTEST_CONFIG_BASENAMES.has(baseLower)) {
            const parentCanonical = getCanonicalParentDir(uri);
            const rootCanonical = ResourceIdentity.getCanonicalUriString(projectRootUri);
            const customRootDir = config?.pytest?.rootDir?.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
            const customRootCanonical = customRootDir && customRootDir !== '.'
                ? ResourceIdentity.getCanonicalUriString(vscode.Uri.joinPath(projectRootUri, customRootDir))
                : undefined;
            if (
                parentCanonical === rootCanonical ||
                (customRootCanonical !== undefined && parentCanonical === customRootCanonical)
            ) {
                return 'config';
            }
        }

        const featureGlobs = this.getFeatureGlobs(projectRootUri);
        if (matchesAnyGlob(uri, featureGlobs, { rootUri: projectRootUri })) {
            return 'feature';
        }

        if (baseLower.endsWith('.py')) {
            return 'python_module';
        }

        return undefined;
    }

    /**
     * Ensures `folder` is indexed once and reuses the cached in-memory index on
     * subsequent calls (zero repeated full scans unless invalidated).
     */
    public async ensureIndexed(
        folder: vscode.WorkspaceFolder,
        token?: vscode.CancellationToken,
        folders?: readonly vscode.WorkspaceFolder[]
    ): Promise<PytestBddProjectScopeSnapshot> {
        const state = this.getOrCreateProjectState(folder.uri, folder);
        if (state.initialized) {
            return this.toSnapshot(state);
        }
        if (state.inFlightScan && !token) {
            return state.inFlightScan;
        }
        return this.refreshProject(folder, token, folders);
    }

    /**
     * Cancels any stale in-flight scan for `folder` and runs a fresh,
     * generation-guarded scoped scan that ignores virtual environments,
     * nested sub-roots, and escaping/cyclic symlinks.
     */
    public async refreshProject(
        folder: vscode.WorkspaceFolder,
        externalToken?: vscode.CancellationToken,
        folders?: readonly vscode.WorkspaceFolder[]
    ): Promise<PytestBddProjectScopeSnapshot> {
        const state = this.getOrCreateProjectState(folder.uri, folder);
        if (this.disposed) {
            return this.toSnapshot(state);
        }

        // Cancel any previous in-flight scan for this exact project root
        if (state.activeScanCts) {
            state.cancelledScanCount++;
            state.activeScanCts.cancel();
            state.activeScanCts.dispose();
            state.activeScanCts = undefined;
        }

        const scanCts = new vscode.CancellationTokenSource();
        const extSub = externalToken?.onCancellationRequested(() => {
            if (!scanCts.token.isCancellationRequested) {
                state.cancelledScanCount++;
                scanCts.cancel();
            }
        });
        if (externalToken?.isCancellationRequested) {
            state.cancelledScanCount++;
            scanCts.cancel();
        }

        state.activeScanCts = scanCts;
        const myGeneration = ++state.generation;

        const runScan = async (): Promise<PytestBddProjectScopeSnapshot> => {
            try {
                if (scanCts.token.isCancellationRequested || this.disposed) {
                    return this.toSnapshot(state);
                }

                const nextFeatures = new Map<string, vscode.Uri>();
                const nextConftests = new Map<string, vscode.Uri>();
                const nextModules = new Map<string, vscode.Uri>();
                const nextConfigs = new Map<string, vscode.Uri>();

                const effectiveFolders = folders ?? vscode.workspace.workspaceFolders;
                const candidates = await this.collectProjectCandidateUris(folder, scanCts.token, effectiveFolders);
                if (scanCts.token.isCancellationRequested || this.disposed || state.generation !== myGeneration) {
                    return this.toSnapshot(state);
                }

                for (const uri of candidates) {
                    if (scanCts.token.isCancellationRequested || this.disposed || state.generation !== myGeneration) {
                        return this.toSnapshot(state);
                    }
                    const kind = this.classifyFile(uri, folder.uri, effectiveFolders);
                    if (!kind) {
                        continue;
                    }
                    const containment = await checkSymlinkContainment(uri, folder.uri, effectiveFolders);
                    if (!containment.allowed) {
                        continue;
                    }
                    if (scanCts.token.isCancellationRequested || this.disposed || state.generation !== myGeneration) {
                        return this.toSnapshot(state);
                    }
                    const canonical = ResourceIdentity.getCanonicalUriString(uri);
                    if (kind === 'feature') {
                        nextFeatures.set(canonical, uri);
                    } else if (kind === 'conftest') {
                        nextConftests.set(canonical, uri);
                    } else if (kind === 'python_module') {
                        nextModules.set(canonical, uri);
                    } else if (kind === 'config') {
                        nextConfigs.set(canonical, uri);
                    }
                }

                if (scanCts.token.isCancellationRequested || this.disposed || state.generation !== myGeneration) {
                    return this.toSnapshot(state);
                }

                state.features = nextFeatures;
                state.conftests = nextConftests;
                state.pythonModules = nextModules;
                state.configFiles = nextConfigs;
                state.initialized = true;
                state.scanCount++;
                this.pruneOrphanBindingDependencies(state);
                return this.toSnapshot(state);
            } finally {
                extSub?.dispose();
                if (state.activeScanCts === scanCts) {
                    state.activeScanCts = undefined;
                }
                scanCts.dispose();
                if (state.inFlightScan === scanPromise) {
                    state.inFlightScan = undefined;
                }
            }
        };

        const scanPromise = runScan();
        state.inFlightScan = scanPromise;
        return scanPromise;
    }

    /**
     * Returns the current immutable index snapshot for `projectRootUri` without
     * triggering any filesystem scan.
     */
    public getProjectSnapshot(projectRootUri: vscode.Uri): PytestBddProjectScopeSnapshot | undefined {
        const key = ResourceIdentity.getCanonicalUriString(projectRootUri);
        const state = this.projects.get(key);
        return state ? this.toSnapshot(state) : undefined;
    }

    /**
     * Registers a static binding dependency edge (`featureUri <-> moduleUri`)
     * within the owning project root so module or `conftest.py` changes can
     * invalidate affected features incrementally.
     */
    public registerBindingDependency(
        featureUri: vscode.Uri,
        moduleUri: vscode.Uri,
        folders?: readonly vscode.WorkspaceFolder[]
    ): boolean {
        const featureRoot = resolveWorkspaceRootForUri(featureUri, folders);
        const moduleRoot = resolveWorkspaceRootForUri(moduleUri, folders);
        if (!featureRoot || !moduleRoot || !ResourceIdentity.areEqual(featureRoot, moduleRoot)) {
            return false;
        }
        const state = this.getOrCreateProjectState(featureRoot);
        const featureCanon = ResourceIdentity.getCanonicalUriString(featureUri);
        const moduleCanon = ResourceIdentity.getCanonicalUriString(moduleUri);

        let modules = state.featureToModules.get(featureCanon);
        if (!modules) {
            modules = new Set<string>();
            state.featureToModules.set(featureCanon, modules);
        }
        modules.add(moduleCanon);

        let features = state.moduleToFeatures.get(moduleCanon);
        if (!features) {
            features = new Set<string>();
            state.moduleToFeatures.set(moduleCanon, features);
        }
        features.add(featureCanon);
        return true;
    }

    /**
     * Returns the ordered root-to-leaf ancestor chain of indexed `conftest.py`
     * files visible to `targetUri` strictly inside its owning project root.
     */
    public getVisibleConftestsForUri(
        targetUri: vscode.Uri,
        folders?: readonly vscode.WorkspaceFolder[]
    ): vscode.Uri[] {
        const owningRoot = resolveWorkspaceRootForUri(targetUri, folders);
        if (!owningRoot) {
            return [];
        }
        const rootCanonical = ResourceIdentity.getCanonicalUriString(owningRoot);
        const state = this.projects.get(rootCanonical);
        if (!state) {
            return [];
        }
        const targetCanonical = ResourceIdentity.getCanonicalUriString(targetUri);
        const matching: Array<{ dirLen: number; uri: vscode.Uri }> = [];

        for (const [conftestCanonical, conftestUri] of state.conftests.entries()) {
            const conftestDir = getCanonicalParentDir(conftestUri);
            if (
                isCanonicalUriUnderDir(targetCanonical, conftestDir) &&
                isCanonicalUriUnderDir(conftestCanonical, rootCanonical)
            ) {
                matching.push({ dirLen: conftestDir.length, uri: conftestUri });
            }
        }

        matching.sort((a, b) => a.dirLen - b.dirLen);
        return matching.map(item => item.uri);
    }

    /**
     * Incrementally handles file creation or modification without rescanning
     * the whole workspace, invalidating only affected bindings or fixture subtrees.
     */
    private bumpRootMutationGeneration(rootCanonical: string): number {
        const next = this.nextMutationGen++;
        this.rootMutationGeneration.set(rootCanonical, next);
        return next;
    }

    /**
     * Cancels any debounced watcher events pending under `rootUri` so explicit
     * file lifecycle operations (rename/delete/create) cannot be raced by stale
     * watcher timers.
     */
    public cancelPendingUnderRoot(rootUri: vscode.Uri): void {
        const rootCanonical = ResourceIdentity.getCanonicalUriString(rootUri);
        for (const [key, pending] of Array.from(this.pendingEvents.entries())) {
            if (ResourceIdentity.isUriUnderRoot(key, rootCanonical)) {
                clearTimeout(pending.timer);
                this.pendingEvents.delete(key);
            }
        }
    }

    public async handleFileUpsert(
        uri: vscode.Uri,
        changeType: 'create' | 'change',
        folders?: readonly vscode.WorkspaceFolder[],
        options?: { readonly fromWatcher?: boolean }
    ): Promise<PytestBddScopeInvalidationEvent | undefined> {
        if (this.disposed) {
            return undefined;
        }
        const effectiveFolders = folders ?? vscode.workspace.workspaceFolders;
        const owningRoot = resolveWorkspaceRootForUri(uri, effectiveFolders);
        if (!owningRoot) {
            return undefined;
        }
        const rootCanonical = ResourceIdentity.getCanonicalUriString(owningRoot);
        const folder = effectiveFolders?.find(f => ResourceIdentity.areEqual(f.uri, owningRoot));
        const state = this.projects.get(rootCanonical);
        const kind = this.classifyFile(uri, owningRoot, effectiveFolders);
        if (!kind) {
            return undefined;
        }

        // In uninitialized workspaces (e.g. pure Behave projects), ignore passive watcher
        // edits to generic `.py` or `.feature` files unless pytest-bdd is explicitly configured
        // or the project was already indexed / received a pytest config or conftest file.
        if (options?.fromWatcher && !state && kind !== 'config' && kind !== 'conftest') {
            const configuredFramework = this.configService?.getEffectivePytestConfig(owningRoot).configuredFramework;
            if (configuredFramework !== 'pytest-bdd') {
                return undefined;
            }
        }

        const startMutationGen = this.rootMutationGeneration.get(rootCanonical) ?? 0;
        const containment = await checkSymlinkContainment(uri, owningRoot, effectiveFolders);
        if (
            !containment.allowed ||
            this.disposed ||
            (this.rootMutationGeneration.get(rootCanonical) ?? 0) !== startMutationGen
        ) {
            return undefined;
        }

        const canonical = ResourceIdentity.getCanonicalUriString(uri);
        if (kind === 'config') {
            if (state) {
                state.configFiles.set(canonical, uri);
            }
            if (folder && state?.initialized) {
                await this.refreshProject(folder, undefined, effectiveFolders);
            }
            return this.emitInvalidation({
                projectRootUri: owningRoot,
                projectRootCanonicalUri: ResourceIdentity.getCanonicalUriString(owningRoot),
                folder,
                reason: 'config_changed',
                scope: 'project',
                affectedDirectories: [ResourceIdentity.getCanonicalUriString(owningRoot)],
                invalidatedFeatureUris: state ? Array.from(state.features.keys()) : [],
                invalidatedModuleUris: state ? Array.from(state.pythonModules.keys()) : [],
                invalidatedConftestUris: state ? Array.from(state.conftests.keys()) : [],
                requiresFullRescan: true
            });
        }

        const targetState = state ?? this.getOrCreateProjectState(owningRoot, folder);
        if (kind === 'conftest') {
            targetState.conftests.set(canonical, uri);
            const conftestDir = getCanonicalParentDir(uri);
            const affected = this.collectFixtureSubtreeImpact(targetState, [conftestDir]);
            return this.emitInvalidation({
                projectRootUri: owningRoot,
                projectRootCanonicalUri: targetState.projectRootCanonicalUri,
                folder: folder ?? targetState.folder,
                reason: changeType === 'create' ? 'conftest_created' : 'conftest_changed',
                scope: 'fixture_subtree',
                affectedDirectories: [conftestDir],
                invalidatedFeatureUris: affected.features,
                invalidatedModuleUris: affected.modules,
                invalidatedConftestUris: [canonical],
                requiresFullRescan: false
            });
        }

        if (kind === 'python_module') {
            targetState.pythonModules.set(canonical, uri);
            const dependentFeatures = Array.from(targetState.moduleToFeatures.get(canonical) ?? []);
            return this.emitInvalidation({
                projectRootUri: owningRoot,
                projectRootCanonicalUri: targetState.projectRootCanonicalUri,
                folder: folder ?? targetState.folder,
                reason: changeType === 'create' ? 'module_created' : 'module_changed',
                scope: 'module_bindings',
                affectedDirectories: [getCanonicalParentDir(uri)],
                invalidatedFeatureUris: dependentFeatures,
                invalidatedModuleUris: [canonical],
                invalidatedConftestUris: [],
                requiresFullRescan: false
            });
        }

        // Feature file
        targetState.features.set(canonical, uri);
        const boundModules = Array.from(targetState.featureToModules.get(canonical) ?? []);
        return this.emitInvalidation({
            projectRootUri: owningRoot,
            projectRootCanonicalUri: targetState.projectRootCanonicalUri,
            folder: folder ?? targetState.folder,
            reason: changeType === 'create' ? 'feature_created' : 'feature_changed',
            scope: 'feature',
            affectedDirectories: [getCanonicalParentDir(uri)],
            invalidatedFeatureUris: [canonical],
            invalidatedModuleUris: boundModules,
            invalidatedConftestUris: [],
            requiresFullRescan: false
        });
    }

    /**
     * Incrementally handles file or directory deletion (including `conftest.py`
     * deletion) without rescanning unrelated directories or sibling roots.
     */
    public async handleFilesDeleted(
        uris: readonly vscode.Uri[],
        folders?: readonly vscode.WorkspaceFolder[]
    ): Promise<PytestBddScopeInvalidationEvent[]> {
        if (this.disposed || uris.length === 0) {
            return [];
        }
        const effectiveFolders = folders ?? vscode.workspace.workspaceFolders;
        const emitted: PytestBddScopeInvalidationEvent[] = [];

        for (const deletedUri of uris) {
            const owningRoot = resolveWorkspaceRootForUri(deletedUri, effectiveFolders);
            if (!owningRoot) {
                continue;
            }
            const rootCanonical = ResourceIdentity.getCanonicalUriString(owningRoot);
            this.bumpRootMutationGeneration(rootCanonical);
            const state = this.projects.get(rootCanonical);
            const folder = effectiveFolders?.find(f => ResourceIdentity.areEqual(f.uri, owningRoot)) ?? state?.folder;
            const deletedCanonical = ResourceIdentity.getCanonicalUriString(deletedUri);

            if (!state) {
                continue;
            }

            const removedConfigs = this.removeEntriesUnderPrefix(state.configFiles, deletedCanonical);
            if (removedConfigs.length > 0) {
                if (folder && state.initialized) {
                    await this.refreshProject(folder, undefined, effectiveFolders);
                }
                emitted.push(
                    this.emitInvalidation({
                        projectRootUri: owningRoot,
                        projectRootCanonicalUri: rootCanonical,
                        folder,
                        reason: 'config_changed',
                        scope: 'project',
                        affectedDirectories: [rootCanonical],
                        invalidatedFeatureUris: Array.from(state.features.keys()),
                        invalidatedModuleUris: Array.from(state.pythonModules.keys()),
                        invalidatedConftestUris: Array.from(state.conftests.keys()),
                        requiresFullRescan: true
                    })
                );
                continue;
            }

            const removedConftests = this.removeEntriesUnderPrefix(state.conftests, deletedCanonical);
            const removedModules = this.removeEntriesUnderPrefix(state.pythonModules, deletedCanonical);
            const removedFeatures = this.removeEntriesUnderPrefix(state.features, deletedCanonical);

            const affectedFeatures = new Set<string>(removedFeatures);
            const affectedModules = new Set<string>(removedModules);
            const affectedDirs = new Set<string>();

            for (const modCanon of removedModules) {
                for (const feat of state.moduleToFeatures.get(modCanon) ?? []) {
                    affectedFeatures.add(feat);
                }
                this.removeModuleEdges(state, modCanon);
            }
            for (const featCanon of removedFeatures) {
                for (const mod of state.featureToModules.get(featCanon) ?? []) {
                    affectedModules.add(mod);
                }
                this.removeFeatureEdges(state, featCanon);
            }

            if (removedConftests.length > 0) {
                for (const cfCanon of removedConftests) {
                    const idx = cfCanon.lastIndexOf('/');
                    affectedDirs.add(idx > 0 ? cfCanon.slice(0, idx) : cfCanon);
                }
                const subtree = this.collectFixtureSubtreeImpact(state, Array.from(affectedDirs));
                for (const m of subtree.modules) { affectedModules.add(m); }
                for (const f of subtree.features) { affectedFeatures.add(f); }
                emitted.push(
                    this.emitInvalidation({
                        projectRootUri: owningRoot,
                        projectRootCanonicalUri: rootCanonical,
                        folder,
                        reason: 'conftest_deleted',
                        scope: 'fixture_subtree',
                        affectedDirectories: Array.from(affectedDirs),
                        invalidatedFeatureUris: Array.from(affectedFeatures),
                        invalidatedModuleUris: Array.from(affectedModules),
                        invalidatedConftestUris: removedConftests,
                        requiresFullRescan: false
                    })
                );
            } else if (removedModules.length > 0) {
                emitted.push(
                    this.emitInvalidation({
                        projectRootUri: owningRoot,
                        projectRootCanonicalUri: rootCanonical,
                        folder,
                        reason: 'module_deleted',
                        scope: 'module_bindings',
                        affectedDirectories: [getCanonicalParentDir(deletedUri)],
                        invalidatedFeatureUris: Array.from(affectedFeatures),
                        invalidatedModuleUris: Array.from(affectedModules),
                        invalidatedConftestUris: [],
                        requiresFullRescan: false
                    })
                );
            } else if (removedFeatures.length > 0) {
                emitted.push(
                    this.emitInvalidation({
                        projectRootUri: owningRoot,
                        projectRootCanonicalUri: rootCanonical,
                        folder,
                        reason: 'feature_deleted',
                        scope: 'feature',
                        affectedDirectories: [getCanonicalParentDir(deletedUri)],
                        invalidatedFeatureUris: Array.from(affectedFeatures),
                        invalidatedModuleUris: Array.from(affectedModules),
                        invalidatedConftestUris: [],
                        requiresFullRescan: false
                    })
                );
            }
        }

        return emitted;
    }

    /**
     * Incrementally handles file/directory renames (including `conftest.py`
     * rename/move and cross-root moves) while invalidating both source and
     * destination fixture scopes with zero stale entries.
     */
    public async handleFilesRenamed(
        files: ReadonlyArray<{ readonly oldUri: vscode.Uri; readonly newUri: vscode.Uri }>,
        folders?: readonly vscode.WorkspaceFolder[]
    ): Promise<PytestBddScopeInvalidationEvent[]> {
        if (this.disposed || files.length === 0) {
            return [];
        }
        const effectiveFolders = folders ?? vscode.workspace.workspaceFolders;
        const emitted: PytestBddScopeInvalidationEvent[] = [];

        for (const { oldUri, newUri } of files) {
            const oldRoot = resolveWorkspaceRootForUri(oldUri, effectiveFolders);
            const newRoot = resolveWorkspaceRootForUri(newUri, effectiveFolders);
            const sameRoot = Boolean(oldRoot && newRoot && ResourceIdentity.areEqual(oldRoot, newRoot));

            // Expand directory renames safely on disk when destination is a directory
            const expandedNewUris = await this.expandUriIfDirectory(newUri, newRoot, effectiveFolders);

            if (sameRoot && oldRoot) {
                const rootCanonical = ResourceIdentity.getCanonicalUriString(oldRoot);
                const state = this.getOrCreateProjectState(
                    oldRoot,
                    effectiveFolders?.find(f => ResourceIdentity.areEqual(f.uri, oldRoot))
                );
                const oldCanonical = ResourceIdentity.getCanonicalUriString(oldUri);

                const removedConfigs = this.removeEntriesUnderPrefix(state.configFiles, oldCanonical);
                const removedConftests = this.removeEntriesUnderPrefix(state.conftests, oldCanonical);
                const removedModules = this.removeEntriesUnderPrefix(state.pythonModules, oldCanonical);
                const removedFeatures = this.removeEntriesUnderPrefix(state.features, oldCanonical);

                const affectedFeatures = new Set<string>(removedFeatures);
                const affectedModules = new Set<string>(removedModules);
                const affectedConftests = new Set<string>(removedConftests);
                const affectedDirs = new Set<string>();
                let touchedConfig = removedConfigs.length > 0;

                for (const modCanon of removedModules) {
                    for (const f of state.moduleToFeatures.get(modCanon) ?? []) {
                        affectedFeatures.add(f);
                    }
                    this.removeModuleEdges(state, modCanon);
                }
                for (const featCanon of removedFeatures) {
                    for (const m of state.featureToModules.get(featCanon) ?? []) {
                        affectedModules.add(m);
                    }
                    this.removeFeatureEdges(state, featCanon);
                }
                for (const cfCanon of removedConftests) {
                    const idx = cfCanon.lastIndexOf('/');
                    affectedDirs.add(idx > 0 ? cfCanon.slice(0, idx) : cfCanon);
                }

                for (const destUri of expandedNewUris) {
                    const kind = this.classifyFile(destUri, oldRoot, effectiveFolders);
                    if (!kind) {
                        continue;
                    }
                    const renameGen = this.rootMutationGeneration.get(rootCanonical) ?? 0;
                    const containment = await checkSymlinkContainment(destUri, oldRoot, effectiveFolders);
                    if (
                        !containment.allowed ||
                        this.disposed ||
                        this.projects.get(rootCanonical) !== state ||
                        (this.rootMutationGeneration.get(rootCanonical) ?? 0) !== renameGen
                    ) {
                        continue;
                    }
                    const destCanonical = ResourceIdentity.getCanonicalUriString(destUri);
                    if (kind === 'config') {
                        state.configFiles.set(destCanonical, destUri);
                        touchedConfig = true;
                    } else if (kind === 'conftest') {
                        state.conftests.set(destCanonical, destUri);
                        affectedConftests.add(destCanonical);
                        affectedDirs.add(getCanonicalParentDir(destUri));
                    } else if (kind === 'python_module') {
                        state.pythonModules.set(destCanonical, destUri);
                        affectedModules.add(destCanonical);
                    } else if (kind === 'feature') {
                        state.features.set(destCanonical, destUri);
                        affectedFeatures.add(destCanonical);
                    }
                }

                if (touchedConfig) {
                    if (state.folder && state.initialized) {
                        await this.refreshProject(state.folder, undefined, effectiveFolders);
                    }
                    emitted.push(
                        this.emitInvalidation({
                            projectRootUri: oldRoot,
                            projectRootCanonicalUri: rootCanonical,
                            folder: state.folder,
                            reason: 'config_changed',
                            scope: 'project',
                            affectedDirectories: [rootCanonical],
                            invalidatedFeatureUris: Array.from(state.features.keys()),
                            invalidatedModuleUris: Array.from(state.pythonModules.keys()),
                            invalidatedConftestUris: Array.from(state.conftests.keys()),
                            requiresFullRescan: true
                        })
                    );
                } else if (affectedConftests.size > 0) {
                    const subtree = this.collectFixtureSubtreeImpact(state, Array.from(affectedDirs));
                    for (const m of subtree.modules) { affectedModules.add(m); }
                    for (const f of subtree.features) { affectedFeatures.add(f); }
                    emitted.push(
                        this.emitInvalidation({
                            projectRootUri: oldRoot,
                            projectRootCanonicalUri: rootCanonical,
                            folder: state.folder,
                            reason: 'conftest_renamed',
                            scope: 'fixture_subtree',
                            affectedDirectories: Array.from(affectedDirs),
                            invalidatedFeatureUris: Array.from(affectedFeatures),
                            invalidatedModuleUris: Array.from(affectedModules),
                            invalidatedConftestUris: Array.from(affectedConftests),
                            requiresFullRescan: false
                        })
                    );
                } else if (affectedModules.size > 0) {
                    emitted.push(
                        this.emitInvalidation({
                            projectRootUri: oldRoot,
                            projectRootCanonicalUri: rootCanonical,
                            folder: state.folder,
                            reason: 'module_renamed',
                            scope: 'module_bindings',
                            affectedDirectories: [getCanonicalParentDir(oldUri), getCanonicalParentDir(newUri)],
                            invalidatedFeatureUris: Array.from(affectedFeatures),
                            invalidatedModuleUris: Array.from(affectedModules),
                            invalidatedConftestUris: [],
                            requiresFullRescan: false
                        })
                    );
                } else if (affectedFeatures.size > 0) {
                    emitted.push(
                        this.emitInvalidation({
                            projectRootUri: oldRoot,
                            projectRootCanonicalUri: rootCanonical,
                            folder: state.folder,
                            reason: 'feature_renamed',
                            scope: 'feature',
                            affectedDirectories: [getCanonicalParentDir(oldUri), getCanonicalParentDir(newUri)],
                            invalidatedFeatureUris: Array.from(affectedFeatures),
                            invalidatedModuleUris: Array.from(affectedModules),
                            invalidatedConftestUris: [],
                            requiresFullRescan: false
                        })
                    );
                }
            } else {
                // Cross-root move: remove from old root and upsert into new root independently
                const deleteEvents = await this.handleFilesDeleted([oldUri], effectiveFolders);
                emitted.push(...deleteEvents);
                for (const destUri of expandedNewUris) {
                    const createEvent = await this.handleFileUpsert(destUri, 'create', effectiveFolders);
                    if (createEvent) {
                        emitted.push(createEvent);
                    }
                }
            }
        }

        return emitted;
    }

    public async handleFilesCreated(
        uris: readonly vscode.Uri[],
        folders?: readonly vscode.WorkspaceFolder[]
    ): Promise<PytestBddScopeInvalidationEvent[]> {
        if (this.disposed || uris.length === 0) {
            return [];
        }
        const effectiveFolders = folders ?? vscode.workspace.workspaceFolders;
        const emitted: PytestBddScopeInvalidationEvent[] = [];
        for (const uri of uris) {
            const owningRoot = resolveWorkspaceRootForUri(uri, effectiveFolders);
            const expanded = await this.expandUriIfDirectory(uri, owningRoot, effectiveFolders);
            for (const fileUri of expanded) {
                const evt = await this.handleFileUpsert(fileUri, 'create', effectiveFolders);
                if (evt) {
                    emitted.push(evt);
                }
            }
        }
        return emitted;
    }

    /**
     * Handles project configuration changes (from VS Code settings or
     * `.gherkin-powertoolsrc.json`), cancelling stale scans and refreshing
     * ONLY the affected workspace folder without requiring an editor reload.
     */
    public async handleConfigurationChanged(
        folder?: vscode.WorkspaceFolder,
        folders?: readonly vscode.WorkspaceFolder[]
    ): Promise<PytestBddScopeInvalidationEvent[]> {
        if (this.disposed) {
            return [];
        }
        const effectiveFolders = folders ?? vscode.workspace.workspaceFolders ?? [];
        const targets = folder
            ? [folder]
            : effectiveFolders.filter(f => this.projects.has(ResourceIdentity.getCanonicalUriString(f.uri)));

        const emitted: PytestBddScopeInvalidationEvent[] = [];
        for (const targetFolder of targets) {
            const rootCanonical = ResourceIdentity.getCanonicalUriString(targetFolder.uri);
            const state = this.projects.get(rootCanonical);
            if (!state) {
                continue;
            }
            if (this.folderWatchers.has(rootCanonical)) {
                this.rebuildWatchers(targetFolder);
            }
            await this.refreshProject(targetFolder, undefined, effectiveFolders);
            emitted.push(
                this.emitInvalidation({
                    projectRootUri: targetFolder.uri,
                    projectRootCanonicalUri: rootCanonical,
                    folder: targetFolder,
                    reason: 'config_changed',
                    scope: 'project',
                    affectedDirectories: [rootCanonical],
                    invalidatedFeatureUris: Array.from(state.features.keys()),
                    invalidatedModuleUris: Array.from(state.pythonModules.keys()),
                    invalidatedConftestUris: Array.from(state.conftests.keys()),
                    requiresFullRescan: true
                })
            );
        }
        return emitted;
    }

    /**
     * Cancels in-flight scans, disposes watchers, and purges index entries for
     * a removed workspace folder without touching sibling or nested roots.
     */
    public removeWorkspaceFolder(folderUri: vscode.Uri): void {
        const rootCanonical = ResourceIdentity.getCanonicalUriString(folderUri);
        this.bumpRootMutationGeneration(rootCanonical);
        this.cancelPendingUnderRoot(folderUri);
        const state = this.projects.get(rootCanonical);
        if (state) {
            state.generation++;
            if (state.activeScanCts) {
                state.cancelledScanCount++;
                state.activeScanCts.cancel();
                state.activeScanCts.dispose();
                state.activeScanCts = undefined;
            }
            this.projects.delete(rootCanonical);
        }
        this.disposeWatchersFor(rootCanonical);
        for (const [key, pending] of Array.from(this.pendingEvents.entries())) {
            if (ResourceIdentity.isUriUnderRoot(pending.uri, folderUri)) {
                clearTimeout(pending.timer);
                this.pendingEvents.delete(key);
            }
        }
    }

    /**
     * Sets up per-folder watchers for `.feature`, Python modules/conftest, and
     * pytest config files using existing exclusion rules (ignoring venvs/caches).
     */
    public setupWatchers(folders?: readonly vscode.WorkspaceFolder[]): vscode.FileSystemWatcher[] {
        this.disposeWatchers();
        const effectiveFolders = folders ?? vscode.workspace.workspaceFolders ?? [];
        const allWatchers: vscode.FileSystemWatcher[] = [];
        for (const folder of effectiveFolders) {
            allWatchers.push(...this.setupWatchersForFolder(folder));
        }
        return allWatchers;
    }

    public rebuildWatchers(folder: vscode.WorkspaceFolder): vscode.FileSystemWatcher[] {
        const key = ResourceIdentity.getCanonicalUriString(folder.uri);
        this.disposeWatchersFor(key);
        return this.setupWatchersForFolder(folder);
    }

    public getResourceCounts(): {
        readonly projects: number;
        readonly watchers: number;
        readonly subscriptions: number;
        readonly pendingTimers: number;
    } {
        let watchers = 0;
        let subscriptions = this.eventBusDisposable ? 1 : 0;
        for (const list of this.folderWatchers.values()) {
            watchers += list.length;
        }
        for (const list of this.folderWatcherSubs.values()) {
            subscriptions += list.length;
        }
        return {
            projects: this.projects.size,
            watchers,
            subscriptions,
            pendingTimers: this.pendingEvents.size
        };
    }

    public dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = undefined;
        this._eventBus = undefined;
        for (const state of this.projects.values()) {
            state.generation++;
            state.activeScanCts?.cancel();
            state.activeScanCts?.dispose();
            state.activeScanCts = undefined;
        }
        this.projects.clear();
        this.rootMutationGeneration.clear();
        this.disposeWatchers();
        this.invalidationEmitter.dispose();
    }

    private setupWatchersForFolder(folder: vscode.WorkspaceFolder): vscode.FileSystemWatcher[] {
        const rootCanonical = ResourceIdentity.getCanonicalUriString(folder.uri);
        const patterns = new Set<string>([
            ...this.getFeatureGlobs(folder.uri),
            '**/*.py',
            'pyproject.toml',
            'pytest.ini',
            '.pytest.ini',
            'setup.cfg',
            'tox.ini'
        ]);
        const customConfig = this.configService?.getConfiguration(folder.uri)?.pytest?.configFile?.trim().replace(/\\/g, '/').replace(/^\.\//, '');
        if (customConfig) {
            patterns.add(customConfig);
        }

        const watchers: vscode.FileSystemWatcher[] = [];
        const subs: vscode.Disposable[] = [];

        const scheduleEvent = (uri: vscode.Uri, type: 'create' | 'change' | 'delete') => {
            if (this.disposed) {
                return;
            }
            if (!this.isOwnedByProjectRoot(uri, folder.uri)) {
                return;
            }
            const ignoreGlobs = this.getIgnoreGlobs(folder.uri);
            if (matchesAnyGlob(uri, ignoreGlobs, { rootUri: folder.uri })) {
                return;
            }
            const key = ResourceIdentity.getCanonicalUriString(uri);
            const existing = this.pendingEvents.get(key);
            if (existing) {
                clearTimeout(existing.timer);
            }
            const timer = setTimeout(() => {
                this.pendingEvents.delete(key);
                if (this.disposed) {
                    return;
                }
                void (async () => {
                    if (uri.scheme === 'file') {
                        try {
                            await vscode.workspace.fs.stat(uri);
                            if (this.disposed) {
                                return;
                            }
                            await this.handleFileUpsert(uri, type === 'create' ? 'create' : 'change', undefined, { fromWatcher: true });
                        } catch {
                            if (this.disposed) {
                                return;
                            }
                            await this.handleFilesDeleted([uri]);
                        }
                        return;
                    }
                    if (type === 'delete') {
                        await this.handleFilesDeleted([uri]);
                    } else {
                        await this.handleFileUpsert(uri, type, undefined, { fromWatcher: true });
                    }
                })();
            }, 120);
            this.pendingEvents.set(key, { uri, folder, type, timer });
        };

        for (const pattern of patterns) {
            const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(folder, pattern));
            watchers.push(watcher);
            const candidates = [
                watcher.onDidCreate(u => scheduleEvent(u, 'create')),
                watcher.onDidChange(u => scheduleEvent(u, 'change')),
                watcher.onDidDelete(u => scheduleEvent(u, 'delete'))
            ];
            for (const sub of candidates) {
                if (sub && typeof sub.dispose === 'function') {
                    subs.push(sub);
                }
            }
        }

        this.folderWatchers.set(rootCanonical, watchers);
        this.folderWatcherSubs.set(rootCanonical, subs);
        return watchers;
    }

    private disposeWatchersFor(rootCanonical: string): void {
        for (const sub of this.folderWatcherSubs.get(rootCanonical) ?? []) {
            sub.dispose();
        }
        this.folderWatcherSubs.delete(rootCanonical);
        for (const watcher of this.folderWatchers.get(rootCanonical) ?? []) {
            watcher.dispose();
        }
        this.folderWatchers.delete(rootCanonical);
    }

    private disposeWatchers(): void {
        for (const pending of this.pendingEvents.values()) {
            clearTimeout(pending.timer);
        }
        this.pendingEvents.clear();
        for (const key of Array.from(this.folderWatchers.keys())) {
            this.disposeWatchersFor(key);
        }
    }

    private getOrCreateProjectState(projectRootUri: vscode.Uri, folder?: vscode.WorkspaceFolder): ProjectScopeState {
        const canonical = ResourceIdentity.getCanonicalUriString(projectRootUri);
        let state = this.projects.get(canonical);
        if (!state) {
            state = {
                projectRootUri,
                projectRootCanonicalUri: canonical,
                folder,
                generation: 0,
                initialized: false,
                scanCount: 0,
                cancelledScanCount: 0,
                features: new Map(),
                conftests: new Map(),
                pythonModules: new Map(),
                configFiles: new Map(),
                featureToModules: new Map(),
                moduleToFeatures: new Map()
            };
            this.projects.set(canonical, state);
        } else if (folder && !state.folder) {
            state.folder = folder;
        }
        return state;
    }

    private toSnapshot(state: ProjectScopeState): PytestBddProjectScopeSnapshot {
        const sortUris = (entries: Iterable<[string, vscode.Uri]>): readonly vscode.Uri[] =>
            Object.freeze(
                Array.from(entries)
                    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
                    .map(entry => entry[1])
            );

        return Object.freeze({
            projectRootUri: state.projectRootUri,
            projectRootCanonicalUri: state.projectRootCanonicalUri,
            generation: state.generation,
            initialized: state.initialized,
            scanCount: state.scanCount,
            cancelledScanCount: state.cancelledScanCount,
            features: sortUris(state.features.entries()),
            conftests: sortUris(state.conftests.entries()),
            pythonModules: sortUris(state.pythonModules.entries()),
            configFiles: sortUris(state.configFiles.entries())
        });
    }

    private async collectProjectCandidateUris(
        folder: vscode.WorkspaceFolder,
        token: vscode.CancellationToken,
        folders?: readonly vscode.WorkspaceFolder[]
    ): Promise<vscode.Uri[]> {
        if (folder.uri.scheme === 'file') {
            return this.walkLocalProjectFiles(folder.uri, token, folders);
        }

        // Non-file schemes (vscode-remote / vscode-vfs): use VS Code's findFiles with unified ignoreGlobs
        const ignoreGlobs = this.getIgnoreGlobs(folder.uri);
        const excludePattern = formatVsCodeGlobPattern(ignoreGlobs);
        const patterns = Array.from(
            new Set([
                ...this.getFeatureGlobs(folder.uri),
                '**/*.py',
                'pyproject.toml',
                'pytest.ini',
                '.pytest.ini',
                'setup.cfg',
                'tox.ini',
                ...PROJECT_CONFIG_FILENAMES
            ])
        );
        const customConfig = this.configService?.getConfiguration(folder.uri)?.pytest?.configFile?.trim().replace(/\\/g, '/').replace(/^\.\//, '');
        if (customConfig) {
            patterns.push(customConfig);
        }

        const deduped = new Map<string, vscode.Uri>();
        for (const pattern of patterns) {
            if (token.isCancellationRequested) {
                return [];
            }
            const found = await vscode.workspace.findFiles(
                new vscode.RelativePattern(folder, pattern),
                excludePattern,
                undefined,
                token
            );
            if (token.isCancellationRequested) {
                return [];
            }
            for (const uri of found) {
                if (this.isOwnedByProjectRoot(uri, folder.uri, folders)) {
                    deduped.set(ResourceIdentity.getCanonicalUriString(uri), uri);
                }
            }
        }
        return Array.from(deduped.values());
    }

    private async walkLocalProjectFiles(
        rootUri: vscode.Uri,
        token: vscode.CancellationToken,
        folders?: readonly vscode.WorkspaceFolder[],
        startDirFsPath?: string
    ): Promise<vscode.Uri[]> {
        const ignoreGlobs = this.getIgnoreGlobs(rootUri);
        const visitedRealDirs = new Set<string>();
        const results: vscode.Uri[] = [];
        let seenFiles = 0;

        const walkStartDir = startDirFsPath ?? rootUri.fsPath;
        let realStartPath: string;
        try {
            realStartPath = await fs.promises.realpath(walkStartDir);
        } catch {
            return [];
        }
        const caseSensitive = isResourceUriCaseSensitive(rootUri.toString());
        const toVisitKey = (realPath: string): string => (caseSensitive ? realPath : realPath.toLowerCase());
        visitedRealDirs.add(toVisitKey(realStartPath));

        const walk = async (dirPath: string, depth: number): Promise<void> => {
            if (token.isCancellationRequested || depth > MAX_DIR_WALK_DEPTH || seenFiles >= MAX_DIR_WALK_FILES) {
                return;
            }
            let entries: fs.Dirent[];
            try {
                entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
            } catch {
                return;
            }
            for (const entry of entries) {
                if (token.isCancellationRequested || seenFiles >= MAX_DIR_WALK_FILES) {
                    return;
                }
                const fullPath = path.join(dirPath, entry.name);
                const childUri = vscode.Uri.file(fullPath);

                // Skip nested workspace roots owned by another folder
                if (!this.isOwnedByProjectRoot(childUri, rootUri, folders)) {
                    continue;
                }
                // Skip ignored directories/files (venvs, caches, node_modules, .git) BEFORE recursing
                if (matchesAnyGlob(childUri, ignoreGlobs, { rootUri })) {
                    continue;
                }

                if (entry.isSymbolicLink()) {
                    const containment = await checkSymlinkContainment(childUri, rootUri, folders);
                    if (!containment.allowed || !containment.realPath) {
                        continue;
                    }
                    let targetStat: fs.Stats;
                    try {
                        targetStat = await fs.promises.stat(containment.realPath);
                    } catch {
                        continue;
                    }
                    if (targetStat.isDirectory()) {
                        const visitKey = toVisitKey(containment.realPath);
                        if (visitedRealDirs.has(visitKey)) {
                            continue; // Symlink cycle protection
                        }
                        visitedRealDirs.add(visitKey);
                        await walk(fullPath, depth + 1);
                    } else if (targetStat.isFile()) {
                        seenFiles++;
                        results.push(childUri);
                    }
                } else if (entry.isDirectory()) {
                    let realSubDir: string;
                    try {
                        realSubDir = await fs.promises.realpath(fullPath);
                    } catch {
                        continue;
                    }
                    const visitKey = toVisitKey(realSubDir);
                    if (visitedRealDirs.has(visitKey)) {
                        continue;
                    }
                    visitedRealDirs.add(visitKey);
                    await walk(fullPath, depth + 1);
                } else if (entry.isFile()) {
                    seenFiles++;
                    results.push(childUri);
                }
            }
        };

        await walk(walkStartDir, 0);
        return results;
    }

    private async expandUriIfDirectory(
        uri: vscode.Uri,
        owningRoot: vscode.Uri | undefined,
        folders?: readonly vscode.WorkspaceFolder[]
    ): Promise<vscode.Uri[]> {
        if (!owningRoot) {
            return [uri];
        }
        if (uri.scheme !== 'file') {
            try {
                const stat = await vscode.workspace.fs.stat(uri);
                if ((stat.type & vscode.FileType.Directory) !== 0) {
                    const ignoreGlobs = this.getIgnoreGlobs(owningRoot);
                    const collected: vscode.Uri[] = [];
                    const walkRemote = async (dirUri: vscode.Uri, depth: number): Promise<void> => {
                        if (depth > MAX_DIR_WALK_DEPTH || collected.length >= MAX_DIR_WALK_FILES) {
                            return;
                        }
                        let entries: [string, vscode.FileType][];
                        try {
                            entries = await vscode.workspace.fs.readDirectory(dirUri);
                        } catch {
                            return;
                        }
                        entries.sort((a, b) => a[0].localeCompare(b[0]));
                        for (const [name, ftype] of entries) {
                            if (collected.length >= MAX_DIR_WALK_FILES) {
                                return;
                            }
                            if ((ftype & vscode.FileType.SymbolicLink) !== 0) {
                                continue;
                            }
                            const childUri = vscode.Uri.joinPath(dirUri, name);
                            if (matchesAnyGlob(childUri, ignoreGlobs, { rootUri: owningRoot })) {
                                continue;
                            }
                            if ((ftype & vscode.FileType.Directory) !== 0) {
                                await walkRemote(childUri, depth + 1);
                            } else if ((ftype & vscode.FileType.File) !== 0) {
                                if (this.isOwnedByProjectRoot(childUri, owningRoot, folders)) {
                                    collected.push(childUri);
                                }
                            }
                        }
                    };
                    await walkRemote(uri, 0);
                    return collected;
                }
            } catch {
                // Fall through and return the URI as-is
            }
            return [uri];
        }
        try {
            const stat = await fs.promises.lstat(uri.fsPath);
            if (stat.isDirectory()) {
                const cts = new vscode.CancellationTokenSource();
                try {
                    const walked = await this.walkLocalProjectFiles(owningRoot, cts.token, folders, uri.fsPath);
                    return walked.filter(u => this.isOwnedByProjectRoot(u, owningRoot, folders));
                } finally {
                    cts.dispose();
                }
            }
        } catch {
            // Fall through and return the URI as-is
        }
        return [uri];
    }

    private collectFixtureSubtreeImpact(
        state: ProjectScopeState,
        directories: readonly string[]
    ): { readonly modules: string[]; readonly features: string[] } {
        const affectedModules = new Set<string>();
        const affectedFeatures = new Set<string>();

        for (const dir of directories) {
            for (const modCanon of state.pythonModules.keys()) {
                if (isCanonicalUriUnderDir(modCanon, dir)) {
                    affectedModules.add(modCanon);
                    for (const depFeat of state.moduleToFeatures.get(modCanon) ?? []) {
                        affectedFeatures.add(depFeat);
                    }
                }
            }
            for (const featCanon of state.features.keys()) {
                if (isCanonicalUriUnderDir(featCanon, dir)) {
                    affectedFeatures.add(featCanon);
                }
            }
        }

        return {
            modules: Array.from(affectedModules).sort(),
            features: Array.from(affectedFeatures).sort()
        };
    }

    private removeEntriesUnderPrefix(map: Map<string, vscode.Uri>, prefixCanonical: string): string[] {
        const removed: string[] = [];
        for (const key of Array.from(map.keys())) {
            if (key === prefixCanonical || isCanonicalUriUnderDir(key, prefixCanonical)) {
                map.delete(key);
                removed.push(key);
            }
        }
        return removed;
    }

    private removeModuleEdges(state: ProjectScopeState, moduleCanonical: string): void {
        const features = state.moduleToFeatures.get(moduleCanonical);
        if (features) {
            for (const feat of features) {
                const mods = state.featureToModules.get(feat);
                mods?.delete(moduleCanonical);
                if (mods && mods.size === 0) {
                    state.featureToModules.delete(feat);
                }
            }
            state.moduleToFeatures.delete(moduleCanonical);
        }
    }

    private removeFeatureEdges(state: ProjectScopeState, featureCanonical: string): void {
        const modules = state.featureToModules.get(featureCanonical);
        if (modules) {
            for (const mod of modules) {
                const feats = state.moduleToFeatures.get(mod);
                feats?.delete(featureCanonical);
                if (feats && feats.size === 0) {
                    state.moduleToFeatures.delete(mod);
                }
            }
            state.featureToModules.delete(featureCanonical);
        }
    }

    private pruneOrphanBindingDependencies(state: ProjectScopeState): void {
        for (const featCanon of Array.from(state.featureToModules.keys())) {
            if (!state.features.has(featCanon)) {
                this.removeFeatureEdges(state, featCanon);
            }
        }
        for (const modCanon of Array.from(state.moduleToFeatures.keys())) {
            if (!state.pythonModules.has(modCanon)) {
                this.removeModuleEdges(state, modCanon);
            }
        }
    }

    private emitInvalidation(event: PytestBddScopeInvalidationEvent): PytestBddScopeInvalidationEvent {
        const frozen: PytestBddScopeInvalidationEvent = Object.freeze({
            ...event,
            affectedDirectories: Object.freeze([...event.affectedDirectories]),
            invalidatedFeatureUris: Object.freeze([...event.invalidatedFeatureUris]),
            invalidatedModuleUris: Object.freeze([...event.invalidatedModuleUris]),
            invalidatedConftestUris: Object.freeze([...event.invalidatedConftestUris])
        });
        if (!this.disposed) {
            this.invalidationEmitter.fire(frozen);
            this._eventBus?.publish({
                type: 'pytestBddScopeInvalidated',
                folder: frozen.folder,
                projectRootCanonicalUri: frozen.projectRootCanonicalUri,
                reason: frozen.reason,
                scope: frozen.scope,
                invalidatedFeatureUris: frozen.invalidatedFeatureUris,
                invalidatedModuleUris: frozen.invalidatedModuleUris,
                invalidatedConftestUris: frozen.invalidatedConftestUris
            });
        }
        return frozen;
    }
}
