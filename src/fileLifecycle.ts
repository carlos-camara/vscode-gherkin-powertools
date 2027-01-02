import * as vscode from 'vscode';
import { WorkspaceEventBus } from './eventBus';
import { logger } from './logger';
import { ResourceIdentity } from './utils/resourceIdentity';
import { resolveWorkspaceRootForUri } from './utils/workspaceScope';

const MAX_DIRECTORY_SCAN_FILES = 5000;
const MAX_DIRECTORY_SCAN_DEPTH = 32;

export interface FileLifecycleDependencies {
    readonly discoveryService: {
        invalidateScanCache(): void;
        cancelPendingUnderRoot(rootUri: vscode.Uri): void;
        removeWorkspaceFolder(folderUri: vscode.Uri): void;
        isEligibleStepFile(uri: vscode.Uri, stepGlobs?: readonly string[], ignoreGlobs?: readonly string[], rootUri?: vscode.Uri): boolean;
        isIgnored(uri: vscode.Uri, ignoreGlobs?: string[], rootUri?: vscode.Uri): boolean;
    };
    readonly featureDiscoveryService: {
        invalidateScanCache(): void;
        cancelPendingUnderRoot(rootUri: vscode.Uri): void;
        removeWorkspaceFolder(folderUri: vscode.Uri): void;
        isEligibleFeatureFile(uri: vscode.Uri, featureGlobs?: readonly string[], ignoreGlobs?: readonly string[], rootUri?: vscode.Uri): boolean;
        isIgnored(uri: vscode.Uri, ignoreGlobs?: string[], rootUri?: vscode.Uri): boolean;
    };
    readonly symbolCache: {
        removeUnderRoot(rootUri: vscode.Uri, options?: { silent?: boolean }): boolean;
        applyFileRenames(
            oldRoots: ReadonlyArray<vscode.Uri>,
            newStepUris: ReadonlyArray<vscode.Uri>,
            options?: { silent?: boolean }
        ): Promise<boolean>;
    };
    readonly featureCache: {
        removeUnderRoot(rootUri: vscode.Uri): boolean;
        applyFileRenames(
            oldRoots: ReadonlyArray<vscode.Uri>,
            newFeatureUris: ReadonlyArray<vscode.Uri>
        ): Promise<void>;
    };
    readonly workspaceGraph: {
        removeSubtrees(
            rootUris: ReadonlyArray<vscode.Uri>,
            options?: { stepDefinitionsChanged?: boolean }
        ): Promise<void>;
        applyFileRenames(params: {
            oldRoots: ReadonlyArray<vscode.Uri>;
            newFeatureUris: ReadonlyArray<vscode.Uri>;
            newStepUris: ReadonlyArray<vscode.Uri>;
            stepDefinitionsChanged?: boolean;
        }): Promise<void>;
    };
    readonly environmentIndex: {
        removeUnderRoot(rootUri: vscode.Uri): boolean;
        updateFile(uri: vscode.Uri): Promise<void>;
    };
    readonly astRepository: {
        invalidateUnderRoot(rootUri: vscode.Uri): void;
    };
    readonly completionContextCache: {
        removeWorkspaceFolder(folderUri: vscode.Uri): void;
    };
    readonly testController: {
        removeUnderRoot(rootUri: vscode.Uri): void;
        applyFileRenames(
            oldRoots: ReadonlyArray<vscode.Uri>,
            newFeatureUris: ReadonlyArray<vscode.Uri>
        ): Promise<void>;
    };
    readonly linter: {
        clearUnderRoot(rootUri: vscode.Uri): void;
    };
    readonly antiPatternDiagnostics: {
        clearUnderRoot(rootUri: vscode.Uri): void;
    };
    readonly executionStore?: {
        removeWorkspaceFolder(folderUri: vscode.Uri): void;
    };
    readonly pytestBddDiscovery?: {
        cancelPendingUnderRoot?(rootUri: vscode.Uri): void;
        handleFilesRenamed(files: ReadonlyArray<{ readonly oldUri: vscode.Uri; readonly newUri: vscode.Uri }>): Promise<unknown>;
        handleFilesDeleted(files: ReadonlyArray<vscode.Uri>): Promise<unknown>;
        handleFilesCreated(files: ReadonlyArray<vscode.Uri>): Promise<unknown>;
        removeWorkspaceFolder(folderUri: vscode.Uri): void;
    };
    readonly pytestBddEditor?: {
        removeWorkspaceFolder(folderUri: vscode.Uri): void;
    };
    readonly eventBus: WorkspaceEventBus;
}

interface ClassifiedTargets {
    readonly featureUris: vscode.Uri[];
    readonly stepUris: vscode.Uri[];
    readonly environmentUris: vscode.Uri[];
}

function isEnvironmentFileName(uri: vscode.Uri): boolean {
    const pathPart = (uri.path || uri.fsPath || '').replace(/\\/g, '/');
    const lastSlash = pathPart.lastIndexOf('/');
    const baseName = lastSlash >= 0 ? pathPart.slice(lastSlash + 1) : pathPart;
    return baseName === 'environment.py';
}

/**
 * Coordinates atomic, serialized file creation, deletion, rename (including directory
 * moves and cross-root moves), and workspace-folder removal across caches, WorkspaceGraph,
 * diagnostics, and the native TestController so no ghost symbols, scenarios, or TestItems
 * linger after filesystem transitions or burst changes.
 */
export class FileLifecycleCoordinator implements vscode.Disposable {
    private operationQueue: Promise<void> = Promise.resolve();
    private disposed = false;

    constructor(private readonly deps: FileLifecycleDependencies) {}

    public handleFilesRenamed(
        files: ReadonlyArray<{ readonly oldUri: vscode.Uri; readonly newUri: vscode.Uri }>
    ): Promise<void> {
        if (this.disposed || files.length === 0) {
            return Promise.resolve();
        }
        const batch = files.map(f => ({ oldUri: f.oldUri, newUri: f.newUri }));
        return this.enqueue(async () => {
            if (this.disposed) {
                return;
            }
            const oldRoots = batch.map(f => f.oldUri);
            const newRoots = batch.map(f => f.newUri);

            // Phase 1: Cancel conflicting watcher queues and clear stale caches/diagnostics immediately
            for (const uri of [...oldRoots, ...newRoots]) {
                this.deps.discoveryService.cancelPendingUnderRoot(uri);
                this.deps.featureDiscoveryService.cancelPendingUnderRoot(uri);
                this.deps.pytestBddDiscovery?.cancelPendingUnderRoot?.(uri);
                this.deps.astRepository.invalidateUnderRoot(uri);
                this.deps.completionContextCache.removeWorkspaceFolder(uri);
            }
            for (const oldUri of oldRoots) {
                this.deps.linter.clearUnderRoot(oldUri);
                this.deps.antiPatternDiagnostics.clearUnderRoot(oldUri);
            }

            // Phase 2: Collect eligible target files (expanding renamed directories safely)
            const targets = await this.collectEligibleTargets(newRoots);
            if (this.disposed) {
                return;
            }

            // Phase 3: Atomically swap symbol, feature, and environment caches
            const stepsChanged = await this.deps.symbolCache.applyFileRenames(oldRoots, targets.stepUris, { silent: true });
            await this.deps.featureCache.applyFileRenames(oldRoots, targets.featureUris);
            for (const oldUri of oldRoots) {
                this.deps.environmentIndex.removeUnderRoot(oldUri);
            }
            for (const envUri of targets.environmentUris) {
                if (this.disposed) {
                    return;
                }
                await this.deps.environmentIndex.updateFile(envUri);
            }

            // Phase 4: Commit atomic WorkspaceGraph generation using updated SymbolCache
            await this.deps.workspaceGraph.applyFileRenames({
                oldRoots,
                newFeatureUris: targets.featureUris,
                newStepUris: targets.stepUris,
                stepDefinitionsChanged: stepsChanged
            });

            // Phase 5: Update pytest-bdd discovery & invalidate editor snapshots BEFORE
            // re-parsing TestController items so routing sees post-rename bindings.
            if (this.deps.pytestBddDiscovery && !this.disposed) {
                await this.deps.pytestBddDiscovery.handleFilesRenamed(batch);
            }
            if (!this.disposed) {
                this.deps.eventBus.publish({ type: 'filesRenamed', files: batch });
            }

            // Phase 6: Update native TestController items atomically against fresh caches
            if (!this.disposed) {
                await this.deps.testController.applyFileRenames(oldRoots, targets.featureUris);
            }
        });
    }

    public handleFilesDeleted(files: ReadonlyArray<vscode.Uri>): Promise<void> {
        if (this.disposed || files.length === 0) {
            return Promise.resolve();
        }
        const batch = [...files];
        return this.enqueue(async () => {
            if (this.disposed) {
                return;
            }
            // Phase 1: Cancel pending watcher events and invalidate caches/diagnostics immediately
            for (const uri of batch) {
                this.deps.discoveryService.cancelPendingUnderRoot(uri);
                this.deps.featureDiscoveryService.cancelPendingUnderRoot(uri);
                this.deps.pytestBddDiscovery?.cancelPendingUnderRoot?.(uri);
                this.deps.astRepository.invalidateUnderRoot(uri);
                this.deps.completionContextCache.removeWorkspaceFolder(uri);
                this.deps.linter.clearUnderRoot(uri);
                this.deps.antiPatternDiagnostics.clearUnderRoot(uri);
            }

            // Phase 2: Remove subtrees from symbol, feature, environment, and TestController state
            let stepsRemoved = false;
            for (const uri of batch) {
                if (this.deps.symbolCache.removeUnderRoot(uri, { silent: true })) {
                    stepsRemoved = true;
                }
                this.deps.featureCache.removeUnderRoot(uri);
                this.deps.environmentIndex.removeUnderRoot(uri);
                this.deps.testController.removeUnderRoot(uri);
            }

            // Phase 3: Atomically remove subtrees from WorkspaceGraph and re-resolve dependent steps
            await this.deps.workspaceGraph.removeSubtrees(batch, { stepDefinitionsChanged: stepsRemoved });
            if (this.deps.pytestBddDiscovery && !this.disposed) {
                await this.deps.pytestBddDiscovery.handleFilesDeleted(batch);
            }

            // Phase 4: Notify passive listeners (Linter re-lint, AntiPatterns, ImpactCodeLens)
            if (!this.disposed) {
                this.deps.eventBus.publish({ type: 'filesDeleted', files: batch });
            }
        });
    }

    public handleFilesCreated(files: ReadonlyArray<vscode.Uri>): Promise<void> {
        if (this.disposed || files.length === 0) {
            return Promise.resolve();
        }
        const batch = [...files];
        return this.enqueue(async () => {
            if (this.disposed) {
                return;
            }
            for (const uri of batch) {
                this.deps.discoveryService.cancelPendingUnderRoot(uri);
                this.deps.featureDiscoveryService.cancelPendingUnderRoot(uri);
                this.deps.pytestBddDiscovery?.cancelPendingUnderRoot?.(uri);
                this.deps.astRepository.invalidateUnderRoot(uri);
            }

            const targets = await this.collectEligibleTargets(batch);
            if (this.deps.pytestBddDiscovery && !this.disposed) {
                await this.deps.pytestBddDiscovery.handleFilesCreated(batch);
            }
            if (this.disposed) {
                return;
            }
            const hasBehaveTargets =
                targets.featureUris.length > 0 ||
                targets.stepUris.length > 0 ||
                targets.environmentUris.length > 0;
            if (!hasBehaveTargets) {
                // Still notify listeners (e.g. pytest-bdd editor/testController) when non-Behave
                // Python modules or pytest configs are created outside Behave's steps/ glob.
                const hasRelevantPytestFile = batch.some(u => {
                    const p = (u.path || u.fsPath || '').toLowerCase();
                    return (
                        p.endsWith('.py') ||
                        p.endsWith('/pyproject.toml') ||
                        p.endsWith('/pytest.ini') ||
                        p.endsWith('/.pytest.ini') ||
                        p.endsWith('/setup.cfg') ||
                        p.endsWith('/tox.ini')
                    );
                });
                if (hasRelevantPytestFile && !this.disposed) {
                    this.deps.eventBus.publish({
                        type: 'filesCreated',
                        files: batch,
                        hasStepFiles: false
                    });
                }
                return;
            }

            const stepsUpdated = targets.stepUris.length > 0
                ? await this.deps.symbolCache.applyFileRenames([], targets.stepUris, { silent: true })
                : false;
            if (targets.featureUris.length > 0) {
                await this.deps.featureCache.applyFileRenames([], targets.featureUris);
            }
            for (const envUri of targets.environmentUris) {
                if (this.disposed) {
                    return;
                }
                await this.deps.environmentIndex.updateFile(envUri);
            }

            await this.deps.workspaceGraph.applyFileRenames({
                oldRoots: [],
                newFeatureUris: targets.featureUris,
                newStepUris: targets.stepUris,
                stepDefinitionsChanged: stepsUpdated
            });

            if (targets.featureUris.length > 0) {
                await this.deps.testController.applyFileRenames([], targets.featureUris);
            }

            if (!this.disposed) {
                this.deps.eventBus.publish({
                    type: 'filesCreated',
                    files: batch,
                    hasStepFiles: stepsUpdated
                });
            }
        });
    }

    public handleWorkspaceFoldersRemoved(folderUris: ReadonlyArray<vscode.Uri>): Promise<void> {
        if (this.disposed || folderUris.length === 0) {
            return Promise.resolve();
        }
        const batch = [...folderUris];
        return this.enqueue(async () => {
            if (this.disposed) {
                return;
            }
            this.deps.discoveryService.invalidateScanCache();
            this.deps.featureDiscoveryService.invalidateScanCache();

            let stepsRemoved = false;
            for (const folderUri of batch) {
                this.deps.discoveryService.cancelPendingUnderRoot(folderUri);
                this.deps.featureDiscoveryService.cancelPendingUnderRoot(folderUri);
                this.deps.discoveryService.removeWorkspaceFolder(folderUri);
                this.deps.featureDiscoveryService.removeWorkspaceFolder(folderUri);
                this.deps.astRepository.invalidateUnderRoot(folderUri);
                this.deps.completionContextCache.removeWorkspaceFolder(folderUri);
                if (this.deps.symbolCache.removeUnderRoot(folderUri, { silent: true })) {
                    stepsRemoved = true;
                }
                this.deps.featureCache.removeUnderRoot(folderUri);
                this.deps.environmentIndex.removeUnderRoot(folderUri);
                this.deps.testController.removeUnderRoot(folderUri);
                this.deps.linter.clearUnderRoot(folderUri);
                this.deps.antiPatternDiagnostics.clearUnderRoot(folderUri);
                this.deps.executionStore?.removeWorkspaceFolder(folderUri);
                this.deps.pytestBddDiscovery?.removeWorkspaceFolder(folderUri);
                this.deps.pytestBddEditor?.removeWorkspaceFolder(folderUri);
            }

            await this.deps.workspaceGraph.removeSubtrees(batch, { stepDefinitionsChanged: stepsRemoved });

            if (!this.disposed) {
                this.deps.eventBus.publish({ type: 'filesDeleted', files: batch });
            }
        });
    }

    /**
     * Waits for all queued lifecycle operations to finish (useful for deterministic verification).
     */
    public async waitForIdle(): Promise<void> {
        await this.operationQueue;
    }

    public dispose(): void {
        this.disposed = true;
    }

    private enqueue(task: () => Promise<void>): Promise<void> {
        const next = this.operationQueue.then(async () => {
            try {
                await task();
            } catch (err) {
                logger.error('FileLifecycleCoordinator: Error processing file lifecycle event:', err);
            }
        });
        this.operationQueue = next;
        return next;
    }

    private async collectEligibleTargets(roots: ReadonlyArray<vscode.Uri>): Promise<ClassifiedTargets> {
        const featureMap = new Map<string, vscode.Uri>();
        const stepMap = new Map<string, vscode.Uri>();
        const envMap = new Map<string, vscode.Uri>();
        let scannedFiles = 0;

        const classifyFile = (uri: vscode.Uri): void => {
            const rootUri = resolveWorkspaceRootForUri(uri);
            const canonical = ResourceIdentity.getCanonicalUriString(uri);
            if (this.deps.featureDiscoveryService.isEligibleFeatureFile(uri, undefined, undefined, rootUri)) {
                featureMap.set(canonical, uri);
            }
            if (this.deps.discoveryService.isEligibleStepFile(uri, undefined, undefined, rootUri)) {
                stepMap.set(canonical, uri);
            }
            if (
                isEnvironmentFileName(uri) &&
                !this.deps.discoveryService.isIgnored(uri, undefined, rootUri)
            ) {
                envMap.set(canonical, uri);
            }
        };

        const walkDirectory = async (dirUri: vscode.Uri, depth: number): Promise<void> => {
            if (this.disposed || depth > MAX_DIRECTORY_SCAN_DEPTH || scannedFiles >= MAX_DIRECTORY_SCAN_FILES) {
                return;
            }
            const rootUri = resolveWorkspaceRootForUri(dirUri);
            if (
                depth > 0 &&
                this.deps.discoveryService.isIgnored(dirUri, undefined, rootUri) &&
                this.deps.featureDiscoveryService.isIgnored(dirUri, undefined, rootUri)
            ) {
                return;
            }
            let entries: [string, vscode.FileType][];
            try {
                entries = await vscode.workspace.fs.readDirectory(dirUri);
            } catch {
                return;
            }
            for (const [name, fileType] of entries) {
                if (this.disposed || scannedFiles >= MAX_DIRECTORY_SCAN_FILES) {
                    return;
                }
                const childUri = vscode.Uri.joinPath(dirUri, name);
                if ((fileType & vscode.FileType.Directory) !== 0 && (fileType & vscode.FileType.SymbolicLink) === 0) {
                    await walkDirectory(childUri, depth + 1);
                } else if ((fileType & vscode.FileType.File) !== 0) {
                    scannedFiles++;
                    classifyFile(childUri);
                }
            }
        };

        for (const root of roots) {
            if (this.disposed || scannedFiles >= MAX_DIRECTORY_SCAN_FILES) {
                break;
            }
            try {
                const stat = await vscode.workspace.fs.stat(root);
                if ((stat.type & vscode.FileType.Directory) !== 0) {
                    await walkDirectory(root, 0);
                } else if ((stat.type & vscode.FileType.File) !== 0) {
                    scannedFiles++;
                    classifyFile(root);
                }
            } catch {
                // Destination disappeared mid-burst or is unreadable; treat as non-existent without leaving stale state
            }
        }

        return {
            featureUris: Array.from(featureMap.values()),
            stepUris: Array.from(stepMap.values()),
            environmentUris: Array.from(envMap.values())
        };
    }
}
