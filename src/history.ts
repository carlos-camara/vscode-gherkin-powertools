import * as crypto from 'crypto';
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type { ProjectHealthMetrics } from './healthMetricsTypes';
import { ResourceIdentity } from './utils/resourceIdentity';
import { resolveWorkspaceRootForUri } from './utils/workspaceScope';

const GIT_BRANCH_CACHE_TTL_MS = 5000;
const gitBranchCache = new Map<string, { branch: string; expiresAt: number }>();

export function clearGitBranchCache(): void {
    gitBranchCache.clear();
}

function parseGitHeadContent(headContent: string): string {
    const trimmed = headContent.trim();
    const refPrefix = 'ref: refs/heads/';
    if (trimmed.startsWith(refPrefix)) {
        const branch = trimmed.slice(refPrefix.length).trim();
        return branch || 'default';
    }
    if (/^[0-9a-f]{7,40}$/i.test(trimmed)) {
        return `detached-${trimmed.slice(0, 7)}`;
    }
    return 'default';
}

/**
 * Asynchronously reads the current Git branch name directly from `.git/HEAD`
 * without spawning a subprocess or blocking the Extension Host event loop.
 */
export async function readGitBranchFromRootAsync(workspaceRoot: string): Promise<string> {
    const now = Date.now();
    const cached = gitBranchCache.get(workspaceRoot);
    if (cached && cached.expiresAt > now) {
        return cached.branch;
    }

    let branch = 'default';
    try {
        const dotGitPath = path.join(workspaceRoot, '.git');
        const stat = await fs.promises.stat(dotGitPath);
        let headPath: string;
        if (stat.isDirectory()) {
            headPath = path.join(dotGitPath, 'HEAD');
        } else {
            const gitFileContent = (await fs.promises.readFile(dotGitPath, 'utf8')).trim();
            const match = gitFileContent.match(/^gitdir:\s*(.+)$/i);
            if (!match) {
                gitBranchCache.set(workspaceRoot, { branch, expiresAt: now + GIT_BRANCH_CACHE_TTL_MS });
                return branch;
            }
            const gitDir = path.resolve(workspaceRoot, match[1].trim());
            headPath = path.join(gitDir, 'HEAD');
        }
        const headContent = await fs.promises.readFile(headPath, 'utf8');
        branch = parseGitHeadContent(headContent);
    } catch {
        branch = 'default';
    }

    gitBranchCache.set(workspaceRoot, { branch, expiresAt: now + GIT_BRANCH_CACHE_TTL_MS });
    return branch;
}

/**
 * Reads the current Git branch name directly from `.git/HEAD` without spawning a subprocess.
 * Supports standard repositories as well as Git worktrees/submodules where `.git` is a file
 * pointing to `gitdir: <path>`. Safe in untrusted workspaces.
 */
export function readGitBranchFromRoot(workspaceRoot: string): string {
    try {
        const dotGitPath = path.join(workspaceRoot, '.git');
        if (!fs.existsSync(dotGitPath)) {
            return 'default';
        }

        let headPath: string;
        const stat = fs.statSync(dotGitPath);
        if (stat.isDirectory()) {
            headPath = path.join(dotGitPath, 'HEAD');
        } else {
            const gitFileContent = fs.readFileSync(dotGitPath, 'utf8').trim();
            const match = gitFileContent.match(/^gitdir:\s*(.+)$/i);
            if (!match) {
                return 'default';
            }
            const gitDir = path.resolve(workspaceRoot, match[1].trim());
            headPath = path.join(gitDir, 'HEAD');
        }

        if (!fs.existsSync(headPath)) {
            return 'default';
        }

        const headContent = fs.readFileSync(headPath, 'utf8');
        return parseGitHeadContent(headContent);
    } catch {
        // Ignore filesystem errors and fall back cleanly
    }
    return 'default';
}

export interface VersionedSnapshot {
    timestamp: string;
    health: number;
    maintainability: number;
    complexity: number;
    techDebtTotal: number;
    metricsAlgorithmVersion: string;
}

interface HistorySchemaV1 {
    schemaVersion: 1;
    workspaceName: string;
    branches: {
        [branchName: string]: VersionedSnapshot[];
    };
}

function hasOwnBranch(
    branches: Record<string, VersionedSnapshot[]>,
    branch: string
): boolean {
    return Object.prototype.hasOwnProperty.call(branches, branch);
}

function setOwnBranch(
    branches: Record<string, VersionedSnapshot[]>,
    branch: string,
    series: VersionedSnapshot[]
): void {
    Object.defineProperty(branches, branch, {
        value: series,
        writable: true,
        enumerable: true,
        configurable: true
    });
}

function isValidVersionedSnapshot(value: unknown): value is VersionedSnapshot {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const candidate = value as Record<string, unknown>;
    return (
        typeof candidate.timestamp === 'string' &&
        typeof candidate.health === 'number' &&
        Number.isFinite(candidate.health) &&
        typeof candidate.maintainability === 'number' &&
        Number.isFinite(candidate.maintainability) &&
        typeof candidate.complexity === 'number' &&
        Number.isFinite(candidate.complexity) &&
        typeof candidate.techDebtTotal === 'number' &&
        Number.isFinite(candidate.techDebtTotal) &&
        typeof candidate.metricsAlgorithmVersion === 'string'
    );
}

function getOwnBranchSnapshots(
    branches: Record<string, VersionedSnapshot[]>,
    branch: string
): VersionedSnapshot[] {
    if (!hasOwnBranch(branches, branch)) {
        return [];
    }
    const series = branches[branch];
    return Array.isArray(series) ? series : [];
}

export class MetricsHistory {
    private static readonly STATE_KEY = 'gherkinPowerTools.historicalSnapshots';
    private static readonly CURRENT_ALGORITHM_VERSION = '1.1.0';

    constructor(private context: vscode.ExtensionContext) {}

    private getStorageKey(folderUri?: vscode.Uri): string {
        if (!folderUri) {
            return MetricsHistory.STATE_KEY;
        }
        const rootUri = resolveWorkspaceRootForUri(folderUri) ?? folderUri;
        return `${MetricsHistory.STATE_KEY}:${ResourceIdentity.getCanonicalUriString(rootUri)}`;
    }

    /**
     * Computes a deterministic, folder-order-independent storage key for multi-root
     * aggregate snapshots so aggregate metrics never overwrite an individual root's
     * branch history. Falls back to the standard single-root key when 0 or 1 root is given.
     */
    public getAggregateStorageKey(folderUris: readonly vscode.Uri[]): string {
        const canonicalSet = new Set<string>();
        for (const uri of folderUris) {
            const rootUri = resolveWorkspaceRootForUri(uri) ?? uri;
            canonicalSet.add(ResourceIdentity.getCanonicalUriString(rootUri));
        }
        const sorted = Array.from(canonicalSet).sort();
        if (sorted.length === 0) {
            return MetricsHistory.STATE_KEY;
        }
        if (sorted.length === 1) {
            return `${MetricsHistory.STATE_KEY}:${sorted[0]}`;
        }
        const digest = crypto.createHash('sha256').update(sorted.join('\n')).digest('hex').slice(0, 16);
        return `${MetricsHistory.STATE_KEY}:aggregate:${digest}`;
    }

    private getCurrentBranch(folderUri?: vscode.Uri): string {
        if (folderUri) {
            const rootUri = resolveWorkspaceRootForUri(folderUri) ?? folderUri;
            if (rootUri.scheme === 'file') {
                return readGitBranchFromRoot(rootUri.fsPath);
            }
            return 'default';
        }
        const folders = vscode.workspace.workspaceFolders;
        if (folders && folders.length > 0 && folders[0].uri.scheme === 'file') {
            return readGitBranchFromRoot(folders[0].uri.fsPath);
        }
        return 'default';
    }

    private async getCurrentBranchAsync(folderUri?: vscode.Uri): Promise<string> {
        if (folderUri) {
            const rootUri = resolveWorkspaceRootForUri(folderUri) ?? folderUri;
            if (rootUri.scheme === 'file') {
                return readGitBranchFromRootAsync(rootUri.fsPath);
            }
            return 'default';
        }
        const folders = vscode.workspace.workspaceFolders;
        if (folders && folders.length > 0 && folders[0].uri.scheme === 'file') {
            return readGitBranchFromRootAsync(folders[0].uri.fsPath);
        }
        return 'default';
    }

    private getWorkspaceName(folderUri?: vscode.Uri): string {
        if (folderUri) {
            const rootUri = resolveWorkspaceRootForUri(folderUri) ?? folderUri;
            const folder = vscode.workspace.workspaceFolders?.find(f => ResourceIdentity.areEqual(f.uri, rootUri));
            return folder?.name || path.basename(rootUri.path || rootUri.fsPath) || 'default';
        }
        return vscode.workspace.name || 'default';
    }

    public getHistoryStorage(folderUri?: vscode.Uri, storageKeyOverride?: string): HistorySchemaV1 {
        const storageKey = storageKeyOverride ?? this.getStorageKey(folderUri);
        try {
            const raw = this.context.workspaceState.get<any>(storageKey);
            if (!raw) {
                return this.createEmptySchema(folderUri);
            }

            // Migration from v0 (Array) to v1
            if (Array.isArray(raw)) {
                return this.migrateFromV0(raw, folderUri);
            }

            // If it has a valid schemaVersion 1 structure, validate each branch series individually
            // so one corrupted branch never invalidates sibling branches and inherited Object.prototype
            // keys are never mistaken for stored branch series.
            if (
                raw.schemaVersion === 1 &&
                raw.branches &&
                typeof raw.branches === 'object' &&
                !Array.isArray(raw.branches)
            ) {
                const normalizedBranches: { [branchName: string]: VersionedSnapshot[] } = {};
                for (const [branchName, rawSeries] of Object.entries(raw.branches as Record<string, unknown>)) {
                    if (!Array.isArray(rawSeries)) {
                        // Recover only the corrupted series while preserving all sibling branches
                        continue;
                    }
                    const validSeries = rawSeries.filter(isValidVersionedSnapshot);
                    setOwnBranch(normalizedBranches, branchName, validSeries);
                }
                return {
                    schemaVersion: 1,
                    workspaceName: typeof raw.workspaceName === 'string' ? raw.workspaceName : this.getWorkspaceName(folderUri),
                    branches: normalizedBranches
                };
            }

            // Unrecognized schema
            this.archiveCorrupted(raw, storageKey);
            return this.createEmptySchema(folderUri);
        } catch (e) {
            this.context.workspaceState.update(storageKey + '.corrupted', Date.now());
            return this.createEmptySchema(folderUri);
        }
    }

    private createEmptySchema(folderUri?: vscode.Uri): HistorySchemaV1 {
        return {
            schemaVersion: 1,
            workspaceName: this.getWorkspaceName(folderUri),
            branches: {}
        };
    }

    private migrateFromV0(oldSnapshots: any[], folderUri?: vscode.Uri): HistorySchemaV1 {
        const schema = this.createEmptySchema(folderUri);
        const branch = this.getCurrentBranch(folderUri);

        const migrated = oldSnapshots
            .filter(s => s && typeof s === 'object' && !Array.isArray(s))
            .map(s => ({
                timestamp: typeof s.timestamp === 'string' ? s.timestamp : new Date().toISOString(),
                health: typeof s.health === 'number' && Number.isFinite(s.health) ? s.health : 0,
                maintainability: typeof s.maintainability === 'number' && Number.isFinite(s.maintainability) ? s.maintainability : 0,
                complexity: typeof s.complexity === 'number' && Number.isFinite(s.complexity) ? s.complexity : 0,
                techDebtTotal: typeof s.techDebtTotal === 'number' && Number.isFinite(s.techDebtTotal) ? s.techDebtTotal : 0,
                metricsAlgorithmVersion: '1.0.0' // Explicitly mark old ones
            }));
        setOwnBranch(schema.branches, branch, migrated);

        return schema;
    }

    private archiveCorrupted(raw: any, storageKey: string = MetricsHistory.STATE_KEY) {
        this.context.workspaceState.update(storageKey + '.corrupted_' + Date.now(), raw);
    }

    public getSnapshots(branch?: string, folderUri?: vscode.Uri): VersionedSnapshot[] {
        const history = this.getHistoryStorage(folderUri);
        const targetBranch = branch || this.getCurrentBranch(folderUri);
        return getOwnBranchSnapshots(history.branches, targetBranch);
    }

    public async getSnapshotsAsync(branch?: string, folderUri?: vscode.Uri): Promise<VersionedSnapshot[]> {
        const history = this.getHistoryStorage(folderUri);
        const targetBranch = branch || await this.getCurrentBranchAsync(folderUri);
        return getOwnBranchSnapshots(history.branches, targetBranch);
    }

    private applySnapshotForBranch(
        metrics: ProjectHealthMetrics,
        branch: string,
        folderUri?: vscode.Uri,
        storageKeyOverride?: string
    ): VersionedSnapshot[] {
        const config = vscode.workspace.getConfiguration('gherkinPowerTools', folderUri);
        const storageKey = storageKeyOverride ?? this.getStorageKey(folderUri);
        const history = this.getHistoryStorage(folderUri, storageKey);

        let snapshots = getOwnBranchSnapshots(history.branches, branch);
        if (!hasOwnBranch(history.branches, branch) || !Array.isArray(history.branches[branch])) {
            snapshots = [];
            setOwnBranch(history.branches, branch, snapshots);
        }
        const retention = config.get<number>('analytics.historicalTrends.retentionSnapshots', 30);
        const maxStorageBytes = config.get<number>('analytics.historicalTrends.maxStorageBytes', 500000);

        const techDebtTotal =
            (metrics.undefinedSteps?.length || 0) +
            (metrics.stepAnalysis?.unusedSteps?.length || 0) +
            (metrics.stepAnalysis?.duplicatedSteps?.length || 0) +
            (metrics.stepAnalysis?.ambiguousSteps?.length || 0);

        // Deduplication
        if (snapshots.length > 0) {
            const last = snapshots[snapshots.length - 1];
            if (last.health === metrics.scores.health &&
                last.maintainability === metrics.scores.maintainability &&
                last.complexity === metrics.scores.complexity &&
                last.techDebtTotal === techDebtTotal &&
                last.metricsAlgorithmVersion === MetricsHistory.CURRENT_ALGORITHM_VERSION) {

                // Update timestamp but don't append a new record
                last.timestamp = new Date().toISOString();
                this.saveStorage(history, maxStorageBytes, storageKey);
                return snapshots;
            }
        }

        const newSnapshot: VersionedSnapshot = {
            timestamp: new Date().toISOString(),
            health: metrics.scores.health,
            maintainability: metrics.scores.maintainability,
            complexity: metrics.scores.complexity,
            techDebtTotal,
            metricsAlgorithmVersion: MetricsHistory.CURRENT_ALGORITHM_VERSION
        };

        snapshots.push(newSnapshot);

        while (snapshots.length > retention) {
            snapshots.shift();
        }

        this.saveStorage(history, maxStorageBytes, storageKey);
        return snapshots;
    }

    public addSnapshot(metrics: ProjectHealthMetrics, folderUri?: vscode.Uri): VersionedSnapshot[] {
        const config = vscode.workspace.getConfiguration('gherkinPowerTools', folderUri);
        const enabled = config.get<boolean>('analytics.historicalTrends.enabled', true);

        if (!enabled) {
            return this.getSnapshots(undefined, folderUri);
        }

        const branch = this.getCurrentBranch(folderUri);
        return this.applySnapshotForBranch(metrics, branch, folderUri);
    }

    /**
     * Asynchronously records a project health snapshot using non-blocking Git branch
     * resolution (`readGitBranchFromRootAsync`) on the Extension Host hot path.
     */
    public async addSnapshotAsync(metrics: ProjectHealthMetrics, folderUri?: vscode.Uri): Promise<VersionedSnapshot[]> {
        const config = vscode.workspace.getConfiguration('gherkinPowerTools', folderUri);
        const enabled = config.get<boolean>('analytics.historicalTrends.enabled', true);

        if (!enabled) {
            return this.getSnapshotsAsync(undefined, folderUri);
        }

        const branch = await this.getCurrentBranchAsync(folderUri);
        return this.applySnapshotForBranch(metrics, branch, folderUri);
    }

    /**
     * Records a snapshot for an explicit workspace folder set. For 0 or 1 root, delegates
     * to `addSnapshotAsync` so single-root history stays unchanged. For 2+ roots, writes
     * to a dedicated order-independent aggregate key keyed by sorted canonical root branches
     * so aggregate metrics never pollute any individual root's branch history.
     */
    public async addAggregateSnapshotAsync(
        metrics: ProjectHealthMetrics,
        folderUris: readonly vscode.Uri[]
    ): Promise<VersionedSnapshot[]> {
        const byCanonical = new Map<string, vscode.Uri>();
        for (const uri of folderUris) {
            const rootUri = resolveWorkspaceRootForUri(uri) ?? uri;
            const canon = ResourceIdentity.getCanonicalUriString(rootUri);
            if (!byCanonical.has(canon)) {
                byCanonical.set(canon, rootUri);
            }
        }
        const sortedEntries = Array.from(byCanonical.entries()).sort(([a], [b]) => a.localeCompare(b));
        if (sortedEntries.length === 0) {
            return this.addSnapshotAsync(metrics, undefined);
        }
        if (sortedEntries.length === 1) {
            return this.addSnapshotAsync(metrics, sortedEntries[0][1]);
        }

        const storageKey = this.getAggregateStorageKey(sortedEntries.map(([, u]) => u));
        const config = vscode.workspace.getConfiguration('gherkinPowerTools');
        const enabled = config.get<boolean>('analytics.historicalTrends.enabled', true);

        const branchParts = await Promise.all(
            sortedEntries.map(async ([, rootUri]) => {
                const name = this.getWorkspaceName(rootUri);
                const branch = await this.getCurrentBranchAsync(rootUri);
                return `${name}@${branch}`;
            })
        );
        const compositeBranch = branchParts.join('+');

        if (!enabled) {
            const history = this.getHistoryStorage(undefined, storageKey);
            return getOwnBranchSnapshots(history.branches, compositeBranch);
        }

        return this.applySnapshotForBranch(metrics, compositeBranch, undefined, storageKey);
    }

    private saveStorage(history: HistorySchemaV1, maxStorageBytes: number, storageKey: string = MetricsHistory.STATE_KEY) {
        // Enforce max storage size across all branches
        let serialized = JSON.stringify(history);
        while (serialized.length > maxStorageBytes) {
            // Need to trim the oldest snapshot from any branch
            let oldestBranch: string | null = null;
            let oldestTime = new Date('9999-12-31').getTime();

            for (const [branch, snaps] of Object.entries(history.branches)) {
                if (Array.isArray(snaps) && snaps.length > 0) {
                    const parsedTime = new Date(snaps[0].timestamp).getTime();
                    const time = Number.isFinite(parsedTime) ? parsedTime : 0;
                    if (time < oldestTime) {
                        oldestTime = time;
                        oldestBranch = branch;
                    }
                } else {
                    // Empty or invalid branch bucket, delete it
                    delete history.branches[branch];
                }
            }

            if (oldestBranch && hasOwnBranch(history.branches, oldestBranch) && Array.isArray(history.branches[oldestBranch])) {
                history.branches[oldestBranch].shift();
            } else {
                // If we get here, it means we can't trim anymore (shouldn't happen unless schema overhead is huge)
                break;
            }

            serialized = JSON.stringify(history);
        }

        this.context.workspaceState.update(storageKey, history);
    }

    public exportHistory(folderUri?: vscode.Uri): string {
        const history = this.getHistoryStorage(folderUri);
        return JSON.stringify(history, null, 2);
    }

    public clearHistory(folderUri?: vscode.Uri): void {
        this.context.workspaceState.update(this.getStorageKey(folderUri), undefined);
    }

    public removeWorkspaceFolder(folderUri: vscode.Uri): void {
        this.clearHistory(folderUri);
    }
}
