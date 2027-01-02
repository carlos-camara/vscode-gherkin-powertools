import * as vscode from 'vscode';
import { WorkspaceEventBus } from './eventBus';
import { astRepository } from './ast';
import { ParserInfrastructureError } from './parser';
import { featureDiscoveryService } from './featureDiscovery';
import {
    SymbolCache,
    expandOutlineStepCombinations
} from './cache';
import { ResourceIdentity } from './utils/resourceIdentity';
import { resolveLineTokenRange } from './utils/sourceNavigation';
import { createWorkspaceScopePredicate, resolveWorkspaceRootForUri } from './utils/workspaceScope';
import { logger } from './logger';
import { DialectService } from './dialect';
import type { Tag, Step } from '@cucumber/messages';
import { parseExecuteSteps } from './tokenizer';

import { mergeUniqueTags, type EffectiveStepOrigin } from './scenarioExpansion';

type NodeType = 'Feature' | 'Rule' | 'Background' | 'Scenario' | 'Step' | 'Example' | 'Tag' | 'StepDefinition' | 'PythonFile';

interface GraphNode {
    readonly id: string;
    readonly type: NodeType;
    readonly uri: string;
    readonly line: number;
}

export interface FeatureNode extends GraphNode { readonly type: 'Feature'; children: string[]; tags: string[]; readonly name: string; backgroundId?: string; }
export interface RuleNode extends GraphNode { readonly type: 'Rule'; children: string[]; tags: string[]; readonly parent: string; readonly name: string; backgroundId?: string; }
export interface ScenarioNode extends GraphNode { readonly type: 'Scenario'; steps: string[]; examples: string[]; tags: string[]; readonly parent: string; readonly name: string; }
export interface BackgroundNode extends GraphNode { readonly type: 'Background'; steps: string[]; readonly parent: string; }

export interface EffectiveGraphStep {
    readonly step: StepNode;
    readonly origin: EffectiveStepOrigin;
    readonly inherited: boolean;
}
export interface StepOutlineCombinationSummary {
    readonly renderedText: string;
    readonly missingPlaceholders: readonly string[];
    readonly rowCount: number;
    readonly rowLines?: readonly number[];
}

export interface StepOutlineExpansionSummary {
    readonly totalRowCount: number;
    readonly evaluatedRowCount: number;
    readonly skippedRowCount: number;
    readonly isIncomplete: boolean;
    readonly missingPlaceholderRowCount: number;
    readonly unresolvedRowCount: number;
    readonly ambiguousRowCount: number;
}

export interface StepNode extends GraphNode {
    readonly type: 'Step';
    readonly text: string;
    readonly column?: number;
    readonly endColumn?: number;
    readonly resolvedText?: string;
    readonly resolvedTexts?: readonly string[];
    readonly outlineCombinations?: readonly StepOutlineCombinationSummary[];
    readonly outlineExpansion?: StepOutlineExpansionSummary;
    readonly definitionId?: string;
    readonly definitionIds?: readonly string[];
    readonly outlineRowLinesByDef?: Readonly<Record<string, readonly number[]>>;
    readonly ambiguousCandidates?: string[];
    readonly unsupportedCandidates?: string[];
    readonly resolutionStatus?: 'resolved' | 'ambiguous' | 'undefined' | 'unsupported';
    readonly parent: string;
    readonly keyword: string;
    readonly semanticType?: 'given' | 'when' | 'then' | 'step';
}
export interface ExampleNode extends GraphNode {
    readonly type: 'Example';
    tags: string[];
    readonly parent: string;
    readonly name: string;
    readonly rowLines?: readonly number[];
    readonly rowCount?: number;
}
export interface TagNode extends GraphNode { readonly type: 'Tag'; readonly name: string; targets: string[]; }
export interface StepDefNode extends GraphNode {
    readonly type: 'StepDefinition';
    readonly pattern: string;
    readonly matcherType: string;
    readonly semanticType?: 'given' | 'when' | 'then' | 'step';
    readonly evaluable?: boolean;
    readonly unsupportedReason?: string;
    readonly compilationError?: string;
    readonly customMatcherName?: string;
    readonly opaqueCustomTypes?: readonly string[];
    readonly isRawString?: boolean;
    readonly isInterpolatedFString?: boolean;
    readonly pythonFile: string;
    usages: string[];
}
interface PythonFileNode extends GraphNode { readonly type: 'PythonFile'; definitions: string[]; }

export class WorkspaceGraphGeneration {
    constructor(
        public readonly version: number,
        public readonly nodes: ReadonlyMap<string, GraphNode>,
        public readonly uriToNodes: ReadonlyMap<string, ReadonlySet<string>>,
        public readonly unresolvedSteps: ReadonlySet<string>,
        public readonly parseErrors: ReadonlyMap<string, ReadonlyArray<any>> = new Map()
    ) {}

    public getAllStepNodes(): StepNode[] {
        return Array.from(this.nodes.values()).filter(n => n.type === 'Step') as StepNode[];
    }

    public getAllStepDefNodes(): StepDefNode[] {
        return Array.from(this.nodes.values()).filter(n => n.type === 'StepDefinition') as StepDefNode[];
    }

    public getUsages(stepDefId: string): StepNode[] {
        const defNode = this.nodes.get(stepDefId) as StepDefNode | undefined;
        if (!defNode) return [];
        return defNode.usages.map(id => this.nodes.get(id) as StepNode).filter(n => !!n);
    }

    public getReferences(stepId: string): StepDefNode | undefined {
        const stepNode = this.nodes.get(stepId) as StepNode | undefined;
        if (!stepNode || !stepNode.definitionId) return undefined;
        return this.nodes.get(stepNode.definitionId) as StepDefNode | undefined;
    }

    public getAllReferences(stepId: string): StepDefNode[] {
        const stepNode = this.nodes.get(stepId) as StepNode | undefined;
        if (!stepNode) return [];
        const ids = stepNode.definitionIds && stepNode.definitionIds.length > 0
            ? stepNode.definitionIds
            : (stepNode.definitionId ? [stepNode.definitionId] : []);
        const defs: StepDefNode[] = [];
        const seen = new Set<string>();
        for (const id of ids) {
            if (seen.has(id)) continue;
            seen.add(id);
            const node = this.nodes.get(id) as StepDefNode | undefined;
            if (node) defs.push(node);
        }
        return defs;
    }

    public getImpactedScenarios(tagId: string, scopeUri?: vscode.Uri): ScenarioNode[] {
        const tagNode = this.nodes.get(tagId.startsWith('Tag:') ? tagId : `Tag:${tagId}`) as TagNode | undefined;
        if (!tagNode) return [];
        const isAllowed = createWorkspaceScopePredicate(scopeUri);
        return tagNode.targets
            .map(id => this.nodes.get(id) as ScenarioNode)
            .filter((n): n is ScenarioNode => {
                if (!n) return false;
                if (!isAllowed) return true;
                return isAllowed(vscode.Uri.parse(n.uri));
            });
    }

    /**
     * Returns the effective execution step sequence for a Scenario in Gherkin/Behave order:
     * Feature Background (if any) -> enclosing Rule Background (if any) -> authored Scenario steps.
     * Distinguishes inherited Background steps from authored Scenario steps via `origin` and `inherited`.
     */
    public getEffectiveScenarioSteps(scenarioId: string): EffectiveGraphStep[] {
        const scNode = this.nodes.get(scenarioId);
        if (!scNode || scNode.type !== 'Scenario') {
            return [];
        }
        const scenario = scNode as ScenarioNode;
        const parentNode = this.nodes.get(scenario.parent);

        let featureNode: FeatureNode | undefined;
        let ruleNode: RuleNode | undefined;

        if (parentNode?.type === 'Rule') {
            ruleNode = parentNode as RuleNode;
            const grandParent = this.nodes.get(ruleNode.parent);
            if (grandParent?.type === 'Feature') {
                featureNode = grandParent as FeatureNode;
            }
        } else if (parentNode?.type === 'Feature') {
            featureNode = parentNode as FeatureNode;
        }

        const effective: EffectiveGraphStep[] = [];
        const appendBackgroundSteps = (container: FeatureNode | RuleNode | undefined, origin: 'feature_background' | 'rule_background') => {
            if (!container) return;
            const bgId = container.backgroundId
                ?? container.children.find(childId => this.nodes.get(childId)?.type === 'Background');
            if (!bgId) return;
            const bgNode = this.nodes.get(bgId);
            if (!bgNode || bgNode.type !== 'Background') return;
            for (const stepId of (bgNode as BackgroundNode).steps) {
                const st = this.nodes.get(stepId);
                if (st && st.type === 'Step') {
                    effective.push({ step: st as StepNode, origin, inherited: true });
                }
            }
        };

        appendBackgroundSteps(featureNode, 'feature_background');
        appendBackgroundSteps(ruleNode, 'rule_background');

        for (const stepId of scenario.steps) {
            const st = this.nodes.get(stepId);
            if (st && st.type === 'Step') {
                effective.push({ step: st as StepNode, origin: 'scenario', inherited: false });
            }
        }

        return effective;
    }

    public getDuplicateImplementations(scopeUri?: vscode.Uri): StepDefNode[][] {
        const duplicates: StepDefNode[][] = [];
        const patternMap = new Map<string, StepDefNode[]>();
        const isAllowed = createWorkspaceScopePredicate(scopeUri);
        const multiRoot = (vscode.workspace.workspaceFolders?.length ?? 0) > 1;

        for (const node of this.nodes.values()) {
            if (node.type === 'StepDefinition') {
                const def = node as StepDefNode;
                const defUri = vscode.Uri.parse(def.uri);
                if (isAllowed && !isAllowed(defUri)) {
                    continue;
                }
                const root = multiRoot ? resolveWorkspaceRootForUri(defUri) : undefined;
                const scopePrefix = root ? `${ResourceIdentity.getCanonicalUriString(root)}|` : '';
                const key = `${scopePrefix}${def.matcherType}:${def.pattern}`;
                if (!patternMap.has(key)) patternMap.set(key, []);
                patternMap.get(key)!.push(def);
            }
        }

        for (const defs of patternMap.values()) {
            if (defs.length > 1) {
                duplicates.push(defs);
            }
        }

        return duplicates;
    }

    public getAllNodes(): GraphNode[] {
        return Array.from(this.nodes.values());
    }

    public getNode(id: string): GraphNode | undefined {
        return this.nodes.get(id);
    }
}

class GraphTransaction {
    public readonly baseGeneration: WorkspaceGraphGeneration;
    public readonly nodes: Map<string, GraphNode>;
    public readonly uriToNodes: Map<string, Set<string>>;
    public readonly unresolvedSteps: Set<string>;
    public readonly parseErrors: Map<string, readonly any[]>;
    private modified = new Set<string>();

    constructor(baseGeneration: WorkspaceGraphGeneration) {
        this.baseGeneration = baseGeneration;
        this.nodes = new Map(baseGeneration.nodes);
        this.uriToNodes = new Map();
        for (const [uri, set] of baseGeneration.uriToNodes.entries()) {
            this.uriToNodes.set(uri, new Set(set));
        }
        this.unresolvedSteps = new Set(baseGeneration.unresolvedSteps);
        this.parseErrors = new Map(baseGeneration.parseErrors);
    }

    public getNodeForMutation<T extends GraphNode>(id: string): T | undefined {
        const node = this.nodes.get(id);
        if (!node) return undefined;

        if (!this.modified.has(id)) {
            // Deep clone arrays for safety on structural sharing
            const cloned = { ...node } as any;
            if (cloned.children) cloned.children = [...cloned.children];
            if (cloned.tags) cloned.tags = [...cloned.tags];
            if (cloned.targets) cloned.targets = [...cloned.targets];
            if (cloned.usages) cloned.usages = [...cloned.usages];
            if (cloned.examples) cloned.examples = [...cloned.examples];
            if (cloned.steps) cloned.steps = [...cloned.steps];
            if (cloned.definitions) cloned.definitions = [...cloned.definitions];
            if (cloned.definitionIds) cloned.definitionIds = [...cloned.definitionIds];
            if (cloned.ambiguousCandidates) cloned.ambiguousCandidates = [...cloned.ambiguousCandidates];
            if (cloned.unsupportedCandidates) cloned.unsupportedCandidates = [...cloned.unsupportedCandidates];

            this.nodes.set(id, cloned as T);
            this.modified.add(id);
            return cloned as T;
        }

        return node as T;
    }

    public setNode(node: GraphNode): void {
        this.nodes.set(node.id, node);
        this.modified.add(node.id);

        if (!this.uriToNodes.has(node.uri)) {
            this.uriToNodes.set(node.uri, new Set());
        }
        this.uriToNodes.get(node.uri)!.add(node.id);

        if (node.type === 'Step') {
            const step = node as StepNode;
            if (!step.definitionId) {
                this.unresolvedSteps.add(node.id);
            } else {
                this.unresolvedSteps.delete(node.id);
            }
        }
    }

    public deleteNode(id: string): void {
        const node = this.nodes.get(id);
        if (node) {
            const set = this.uriToNodes.get(node.uri);
            if (set) {
                set.delete(id);
                if (set.size === 0) {
                    this.uriToNodes.delete(node.uri);
                    this.parseErrors.delete(node.uri);
                }
            }
            if (node.type === 'Step') {
                this.unresolvedSteps.delete(id);
            }
        }
        this.nodes.delete(id);
        this.modified.add(id);
    }

    public commit(): WorkspaceGraphGeneration {
        return new WorkspaceGraphGeneration(
            this.baseGeneration.version + 1,
            this.nodes,
            this.uriToNodes,
            this.unresolvedSteps,
            this.parseErrors
        );
    }
}

export interface WorkspaceGraphRebuildStatus {
    readonly isRebuilding: boolean;
    readonly isStale: boolean;
    readonly lastError?: string;
    readonly currentVersion: number;
}

/**
 * Derives a deterministic, collision-free `WorkspaceGraph` node identity for a step
 * inside Python `context.execute_steps(...)` solely from stable source coordinates:
 * canonical file URI, enclosing step-definition scope (`def:<decoratorLine>` or `module`),
 * 0-based source line, 0-based `execute_steps(...)` block ordinal within that scope,
 * and 0-based step ordinal within the block.
 */
export function buildExecuteStepNodeId(params: {
    readonly uriStr: string;
    readonly parentDefId: string;
    readonly line: number;
    readonly blockIndex: number;
    readonly stepIndex: number;
}): string {
    const parentScope = params.parentDefId.startsWith(`${params.uriStr}:`)
        ? `def:${params.parentDefId.slice(params.uriStr.length + 1)}`
        : 'module';
    return `${params.uriStr}:execute_steps:${parentScope}:${params.line}:${params.blockIndex}:${params.stepIndex}`;
}

export class WorkspaceGraph {
    public currentGeneration: WorkspaceGraphGeneration = new WorkspaceGraphGeneration(0, new Map(), new Map(), new Set());
    private updateRequests = new Map<string, number>();
    private commitMutex: Promise<void> = Promise.resolve();

    private eventBusDisposable?: vscode.Disposable;
    private symbolCache: SymbolCache;
    private readonly dialectService = new DialectService();

    private isInitialized = false;
    private disposed = false;
    private initPromise: Promise<void> | null = null;
    private rebuildSeq = 0;
    private activeRebuilds = 0;
    private _isStale = false;
    private _lastRebuildError: string | undefined;

    constructor(symbolCache: SymbolCache) {
        this.symbolCache = symbolCache;
    }

    /** True while a full graph initialization or atomic rebuild is currently constructing a candidate generation. */
    public get isRebuilding(): boolean {
        return this.activeRebuilds > 0;
    }

    /** True when the most recent full rebuild failed and `currentGeneration` is preserving the last known-good snapshot. */
    public get isStale(): boolean {
        return this._isStale;
    }

    /** Error summary from the most recent failed full rebuild while `isStale` is true. */
    public get lastRebuildError(): string | undefined {
        return this._lastRebuildError;
    }

    public getRebuildStatus(): WorkspaceGraphRebuildStatus {
        return {
            isRebuilding: this.isRebuilding,
            isStale: this._isStale,
            lastError: this._lastRebuildError,
            currentVersion: this.currentGeneration.version
        };
    }

    private getCanonicalUri(uri: vscode.Uri | string): string {
        return ResourceIdentity.getCanonicalUriString(uri);
    }

    public setEventBus(eventBus: WorkspaceEventBus) {
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = eventBus.onEvent(e => {
            if (e.type === 'featureFileChanged' || e.type === 'featureFileCreated') {
                this.indexFeatureFile(e.uri);
            } else if (e.type === 'featureFileDeleted') {
                this.removeFileAsync(this.getCanonicalUri(e.uri));
            } else if (e.type === 'stepDefinitionsUpdated') {
                if (e.uri.scheme === 'file' && e.uri.path === '/symbolCache/ready') {
                    void this.rebuildGraph().catch(() => {
                        // Error is logged and the last valid generation is preserved as stale inside rebuildGraph().
                    });
                } else {
                    this.indexPythonFile(e.uri);
                }
            } else if (e.type === 'stepFileDeleted') {
                this.removeFileAsync(this.getCanonicalUri(e.uri));
            }
        });
    }

    /**
     * Atomically rebuilds the full workspace graph into an isolated candidate generation.
     * The existing `currentGeneration` remains intact and readable throughout construction
     * and is swapped only after the replacement graph finishes building and passes validation.
     * On failure, the last known-good generation is preserved and marked stale (`isStale === true`).
     */
    public async rebuildGraph(token?: vscode.CancellationToken): Promise<void> {
        return this.runAtomicFullBuild({ token, isRebuild: true });
    }

    public async initialize(token?: vscode.CancellationToken): Promise<void> {
        if (this.disposed || token?.isCancellationRequested) {
            return;
        }
        if (this.isInitialized || this.initPromise) {
            return this.initPromise || Promise.resolve();
        }

        const promise = this.runAtomicFullBuild({ token, isRebuild: false }).finally(() => {
            if (this.initPromise === promise) {
                this.initPromise = null;
            }
        });
        this.initPromise = promise;
        return promise;
    }

    /**
     * Validates structural invariants on a candidate `GraphTransaction` before atomically
     * promoting it to `currentGeneration`. Throws if any referential or index invariant fails.
     */
    protected validateGraphTransaction(tx: GraphTransaction): void {
        for (const [id, node] of tx.nodes.entries()) {
            if (!node || node.id !== id) {
                throw new Error(`WorkspaceGraph validation failed: node entry "${id}" has mismatched or missing id.`);
            }
            if (typeof node.uri !== 'string' || (node.type !== 'Tag' && node.uri.length === 0)) {
                throw new Error(`WorkspaceGraph validation failed: node "${id}" (${node.type}) has an invalid uri.`);
            }
        }

        for (const [uri, nodeIds] of tx.uriToNodes.entries()) {
            for (const nodeId of nodeIds) {
                const node = tx.nodes.get(nodeId);
                if (!node) {
                    throw new Error(`WorkspaceGraph validation failed: uriToNodes["${uri}"] references missing node "${nodeId}".`);
                }
                if (node.uri !== uri) {
                    throw new Error(`WorkspaceGraph validation failed: node "${nodeId}" uri "${node.uri}" does not match index key "${uri}".`);
                }
            }
        }

        for (const stepId of tx.unresolvedSteps) {
            const node = tx.nodes.get(stepId);
            if (!node || node.type !== 'Step') {
                throw new Error(`WorkspaceGraph validation failed: unresolvedSteps references non-Step or missing node "${stepId}".`);
            }
        }

        for (const node of tx.nodes.values()) {
            if (node.type === 'StepDefinition') {
                const defNode = node as StepDefNode;
                for (const usageId of defNode.usages) {
                    const usageNode = tx.nodes.get(usageId);
                    if (!usageNode || usageNode.type !== 'Step') {
                        throw new Error(`WorkspaceGraph validation failed: StepDefinition "${defNode.id}" references missing or non-Step usage "${usageId}".`);
                    }
                }
            }
        }
    }

    private getSymbolCacheGeneration(): number | undefined {
        return typeof this.symbolCache?.getGeneration === 'function'
            ? this.symbolCache.getGeneration()
            : undefined;
    }

    /**
     * Reconciles `tx` against the latest `SymbolCache` step definitions when `SymbolCache`
     * mutated concurrently across an async `await` inside a graph transaction.
     */
    private async reconcileStaleSymbolSnapshotTx(
        tx: GraphTransaction,
        expectedSymbolGen: number | undefined,
        maxPasses: number = 2
    ): Promise<void> {
        let lastCheckedGen = expectedSymbolGen;
        for (let pass = 0; pass < maxPasses; pass++) {
            const currentGen = this.getSymbolCacheGeneration();
            if (currentGen === lastCheckedGen || this.disposed) {
                return;
            }
            lastCheckedGen = currentGen;

            const allDefs = await this.symbolCache.getAllStepDefinitions();
            if (this.disposed) {
                return;
            }
            const defsByUri = new Map<string, { uri: vscode.Uri; defs: typeof allDefs }>();
            for (const def of allDefs) {
                const key = this.getCanonicalUri(def.uri);
                let bucket = defsByUri.get(key);
                if (!bucket) {
                    bucket = { uri: def.uri, defs: [] };
                    defsByUri.set(key, bucket);
                }
                bucket.defs.push(def);
            }

            // Remove Python files that no longer have step definitions in SymbolCache
            const existingPyUris = new Set<string>();
            for (const node of tx.nodes.values()) {
                if (node.type === 'PythonFile' || node.type === 'StepDefinition') {
                    existingPyUris.add(node.uri);
                }
            }
            for (const pyUri of existingPyUris) {
                if (!defsByUri.has(pyUri)) {
                    this.removeNodesByUriTx(tx, pyUri);
                    tx.parseErrors.delete(pyUri);
                }
            }

            // Re-apply current Python step definitions from SymbolCache
            for (const [pyUriStr, entry] of defsByUri.entries()) {
                try {
                    const content = await this.readTextFile(entry.uri, pyUriStr);
                    this.applyPythonFileToTx(tx, pyUriStr, entry.defs, content);
                } catch {
                    this.applyPythonFileToTx(tx, pyUriStr, entry.defs, '');
                }
            }

            await this.resolveImpactedStepsTx(tx, true);
        }
    }

    private async runAtomicFullBuild(options: {
        readonly token?: vscode.CancellationToken;
        readonly isRebuild: boolean;
    }): Promise<void> {
        const { token, isRebuild } = options;
        if (this.disposed || token?.isCancellationRequested) {
            return;
        }

        const mySeq = ++this.rebuildSeq;
        this.activeRebuilds++;

        try {
            const startSymbolGen = this.getSymbolCacheGeneration();
            const allDefs = await this.symbolCache.getAllStepDefinitions();
            if (this.disposed || token?.isCancellationRequested || this.rebuildSeq !== mySeq) {
                return;
            }
            const postDefsSymbolGen = this.getSymbolCacheGeneration() ?? startSymbolGen;

            // Group step definitions by canonical URI once (O(D)) instead of filtering per file (O(F * D))
            const defsByUri = new Map<string, { uri: vscode.Uri; defs: typeof allDefs }>();
            for (const def of allDefs) {
                const key = this.getCanonicalUri(def.uri);
                let bucket = defsByUri.get(key);
                if (!bucket) {
                    bucket = { uri: def.uri, defs: [] };
                    defsByUri.set(key, bucket);
                }
                bucket.defs.push(def);
            }

            const featureUris = await featureDiscoveryService.getFeatureFiles();
            if (this.disposed || token?.isCancellationRequested || this.rebuildSeq !== mySeq) {
                return;
            }

            // Fast path for truly empty cold-start workspaces (never skip on rebuild when prior nodes exist)
            if (
                !isRebuild &&
                defsByUri.size === 0 &&
                featureUris.length === 0 &&
                this.currentGeneration.nodes.size === 0 &&
                this.currentGeneration.parseErrors.size === 0
            ) {
                this.isInitialized = true;
                this._isStale = false;
                this._lastRebuildError = undefined;
                return;
            }

            // Full rebuilds construct a fresh generation from an empty base so removed files never linger;
            // initial lazy `initialize()` clones `currentGeneration` (copy-on-write, still atomic) so any
            // nodes indexed incrementally before `initialize()` ran are preserved.
            const baseGeneration = isRebuild
                ? new WorkspaceGraphGeneration(0, new Map(), new Map(), new Set(), new Map())
                : this.currentGeneration;
            const hasPreExistingNodes = !isRebuild && baseGeneration.nodes.size > 0;
            const tx = new GraphTransaction(baseGeneration);

            let processedCount = 0;
            for (const [uriStr, entry] of defsByUri.entries()) {
                if (this.disposed || token?.isCancellationRequested || this.rebuildSeq !== mySeq) {
                    return;
                }
                try {
                    const content = await this.readTextFile(entry.uri, uriStr);
                    this.applyPythonFileToTx(tx, uriStr, entry.defs, content);
                } catch (err) {
                    logger.error(`WorkspaceGraph: Error parsing execute_steps for ${uriStr}`, err);
                }
                if (++processedCount % 15 === 0) {
                    await new Promise(r => setImmediate(r));
                }
            }

            for (const uri of featureUris) {
                if (this.disposed || token?.isCancellationRequested || this.rebuildSeq !== mySeq) {
                    return;
                }
                const uriStr = this.getCanonicalUri(uri);
                try {
                    const openDoc = vscode.workspace.textDocuments.find(d => this.getCanonicalUri(d.uri) === uriStr);
                    const content = openDoc ? openDoc.getText() : await this.readTextFile(uri, uriStr);
                    const parseResult = await astRepository.getAST({
                        uri,
                        version: openDoc ? openDoc.version : 0,
                        getText: () => content
                    });
                    await this.applyFeatureFileToTx(tx, uriStr, content, parseResult);
                } catch (err) {
                    if (err instanceof ParserInfrastructureError) {
                        throw err;
                    }
                    logger.error(`WorkspaceGraph: Error indexing feature file ${uriStr}`, err);
                }
                if (++processedCount % 15 === 0) {
                    await new Promise(r => setImmediate(r));
                }
            }

            // Resolve any steps from execute_steps() blocks (and re-link pre-existing steps when
            // lazy initialize() ran after incremental file indexing). Feature steps just indexed above
            // were already resolved against the current definitions in applyFeatureFileToTx.
            if (hasPreExistingNodes && defsByUri.size > 0) {
                await this.resolveImpactedStepsTx(tx, true);
            } else if (tx.unresolvedSteps.size > 0) {
                for (const id of Array.from(tx.unresolvedSteps)) {
                    const step = tx.nodes.get(id) as StepNode | undefined;
                    if (step && step.type === 'Step' && step.uri.toLowerCase().endsWith('.py')) {
                        await this.resolveStepDefinitionTx(tx, step);
                    }
                }
            }

            if (this.disposed || token?.isCancellationRequested || this.rebuildSeq !== mySeq) {
                return;
            }

            // Validate structural invariants before taking the commit lock and atomically swapping
            this.validateGraphTransaction(tx);

            const previousMutex = this.commitMutex;
            let resolveMutex: () => void;
            this.commitMutex = new Promise(r => (resolveMutex = r));
            await previousMutex;

            try {
                if (this.disposed || token?.isCancellationRequested || this.rebuildSeq !== mySeq) {
                    return;
                }
                if (this.getSymbolCacheGeneration() !== postDefsSymbolGen) {
                    await this.reconcileStaleSymbolSnapshotTx(tx, postDefsSymbolGen);
                    if (this.disposed || token?.isCancellationRequested || this.rebuildSeq !== mySeq) {
                        return;
                    }
                    this.validateGraphTransaction(tx);
                }
                this.currentGeneration = new WorkspaceGraphGeneration(
                    this.currentGeneration.version + 1,
                    tx.nodes,
                    tx.uriToNodes,
                    tx.unresolvedSteps,
                    tx.parseErrors
                );
                this.isInitialized = true;
                this._isStale = false;
                this._lastRebuildError = undefined;
            } finally {
                resolveMutex!();
            }
        } catch (err) {
            if (this.disposed || token?.isCancellationRequested || this.rebuildSeq !== mySeq) {
                return;
            }
            const hasPriorValidGeneration =
                this.isInitialized ||
                this.currentGeneration.version > 0 ||
                this.currentGeneration.nodes.size > 0;
            if (hasPriorValidGeneration) {
                this._isStale = true;
                this._lastRebuildError = err instanceof Error ? err.message : String(err);
            }
            logger.error(
                `WorkspaceGraph: Error during ${isRebuild ? 'full graph rebuild' : 'initialization'} (preserving last valid generation v${this.currentGeneration.version})`,
                err
            );
            throw err;
        } finally {
            this.activeRebuilds = Math.max(0, this.activeRebuilds - 1);
        }
    }

    private async readTextFile(uri: vscode.Uri, uriStr: string): Promise<string> {
        const openDoc = vscode.workspace.textDocuments.find(d => this.getCanonicalUri(d.uri) === uriStr);
        if (openDoc) {
            return openDoc.getText();
        }
        const bytes = await vscode.workspace.fs.readFile(uri);
        return new TextDecoder('utf8').decode(bytes);
    }

    public async executeTransaction(reqId: number, uriStr: string, buildFn: (tx: GraphTransaction) => Promise<void>) {
        const previousMutex = this.commitMutex;
        let resolveMutex: () => void;
        this.commitMutex = new Promise(r => resolveMutex = r);

        await previousMutex;

        try {
            if (this.disposed || this.updateRequests.get(uriStr) !== reqId) {
                return; // Obsolete request or disposed
            }
            const startSymbolGen = this.getSymbolCacheGeneration();
            const tx = new GraphTransaction(this.currentGeneration);
            await buildFn(tx);
            if (!this.disposed && this.getSymbolCacheGeneration() !== startSymbolGen) {
                await this.reconcileStaleSymbolSnapshotTx(tx, startSymbolGen);
            }
            if (!this.disposed) {
                this.currentGeneration = tx.commit();
            }
        } finally {
            resolveMutex!();
        }
    }

    private removeSubtreeNodesTx(tx: GraphTransaction, rootUri: vscode.Uri | string): boolean {
        const canonicalRoot = this.getCanonicalUri(rootUri);
        const matchingUris = new Set<string>();
        for (const uriStr of tx.uriToNodes.keys()) {
            if (ResourceIdentity.isUriUnderRoot(uriStr, canonicalRoot)) {
                matchingUris.add(uriStr);
            }
        }
        for (const uriStr of tx.parseErrors.keys()) {
            if (ResourceIdentity.isUriUnderRoot(uriStr, canonicalRoot)) {
                matchingUris.add(uriStr);
            }
        }

        let removedPython = false;
        for (const uriStr of matchingUris) {
            const nodeIds = tx.uriToNodes.get(uriStr);
            if (nodeIds) {
                for (const id of nodeIds) {
                    const node = tx.nodes.get(id);
                    if (node && (node.type === 'PythonFile' || node.type === 'StepDefinition')) {
                        removedPython = true;
                        break;
                    }
                }
            }
            if (!removedPython && uriStr.toLowerCase().endsWith('.py')) {
                removedPython = true;
            }
            this.removeNodesByUriTx(tx, uriStr);
            tx.parseErrors.delete(uriStr);
        }
        return removedPython;
    }

    private bumpSubtreeRequests(rootUri: vscode.Uri | string): void {
        const canonicalRoot = this.getCanonicalUri(rootUri);
        this.updateRequests.set(canonicalRoot, (this.updateRequests.get(canonicalRoot) || 0) + 1);
        for (const uriStr of this.currentGeneration.uriToNodes.keys()) {
            if (ResourceIdentity.isUriUnderRoot(uriStr, canonicalRoot)) {
                this.updateRequests.set(uriStr, (this.updateRequests.get(uriStr) || 0) + 1);
            }
        }
        for (const uriStr of this.updateRequests.keys()) {
            if (ResourceIdentity.isUriUnderRoot(uriStr, canonicalRoot)) {
                this.updateRequests.set(uriStr, (this.updateRequests.get(uriStr) || 0) + 1);
            }
        }
    }

    /**
     * Atomically removes all nodes and parse errors under one or more file/directory roots
     * and re-resolves dependent feature steps if any step definitions were removed.
     */
    public async removeSubtrees(
        rootUris: ReadonlyArray<vscode.Uri>,
        options?: { stepDefinitionsChanged?: boolean }
    ): Promise<void> {
        if (this.disposed || rootUris.length === 0) {
            return;
        }
        for (const rootUri of rootUris) {
            this.bumpSubtreeRequests(rootUri);
        }

        const previousMutex = this.commitMutex;
        let resolveMutex: () => void;
        this.commitMutex = new Promise(r => resolveMutex = r);
        await previousMutex;

        try {
            if (this.disposed) {
                return;
            }
            const tx = new GraphTransaction(this.currentGeneration);
            let removedPython = Boolean(options?.stepDefinitionsChanged);
            for (const rootUri of rootUris) {
                if (this.removeSubtreeNodesTx(tx, rootUri) || rootUri.path.toLowerCase().endsWith('.py')) {
                    removedPython = true;
                }
            }
            if (removedPython) {
                await this.resolveImpactedStepsTx(tx, true);
            }
            if (!this.disposed) {
                this.currentGeneration = tx.commit();
            }
        } finally {
            resolveMutex!();
        }
    }

    public async removeWorkspaceFolder(folderUri: vscode.Uri): Promise<void> {
        await this.removeSubtrees([folderUri]);
    }

    /**
     * Atomically updates the graph for file/directory renames (or batch creations) inside a
     * single GraphTransaction: removes all stale nodes under `oldRoots`, indexes newly
     * eligible step and feature files, and re-resolves impacted steps without exposing an
     * intermediate ghost or duplicate-definition generation.
     */
    public async applyFileRenames(params: {
        oldRoots: ReadonlyArray<vscode.Uri>;
        newFeatureUris: ReadonlyArray<vscode.Uri>;
        newStepUris: ReadonlyArray<vscode.Uri>;
        stepDefinitionsChanged?: boolean;
    }): Promise<void> {
        if (this.disposed) {
            return;
        }
        if (params.oldRoots.length === 0 && params.newFeatureUris.length === 0 && params.newStepUris.length === 0) {
            return;
        }

        for (const oldRoot of params.oldRoots) {
            this.bumpSubtreeRequests(oldRoot);
        }
        const expectedStepReqs = new Map<string, number>();
        for (const uri of params.newStepUris) {
            const key = this.getCanonicalUri(uri);
            const next = (this.updateRequests.get(key) || 0) + 1;
            this.updateRequests.set(key, next);
            expectedStepReqs.set(key, next);
        }
        const expectedFeatureReqs = new Map<string, number>();
        for (const uri of params.newFeatureUris) {
            const key = this.getCanonicalUri(uri);
            const next = (this.updateRequests.get(key) || 0) + 1;
            this.updateRequests.set(key, next);
            expectedFeatureReqs.set(key, next);
        }

        const previousMutex = this.commitMutex;
        let resolveMutex: () => void;
        this.commitMutex = new Promise(r => resolveMutex = r);
        await previousMutex;

        try {
            if (this.disposed) {
                return;
            }
            const startSymbolGen = this.getSymbolCacheGeneration();
            const tx = new GraphTransaction(this.currentGeneration);
            let stepDefinitionsTouched = Boolean(params.stepDefinitionsChanged);

            for (const oldRoot of params.oldRoots) {
                if (this.removeSubtreeNodesTx(tx, oldRoot) || oldRoot.path.toLowerCase().endsWith('.py')) {
                    stepDefinitionsTouched = true;
                }
            }

            if (params.newStepUris.length > 0) {
                const allDefs = await this.symbolCache.getAllStepDefinitions();
                if (this.disposed) {
                    return;
                }
                const defsByUri = new Map<string, typeof allDefs>();
                for (const def of allDefs) {
                    const key = this.getCanonicalUri(def.uri);
                    let list = defsByUri.get(key);
                    if (!list) {
                        list = [];
                        defsByUri.set(key, list);
                    }
                    list.push(def);
                }

                for (const uri of params.newStepUris) {
                    const uriStr = this.getCanonicalUri(uri);
                    if (this.updateRequests.get(uriStr) !== expectedStepReqs.get(uriStr)) {
                        continue;
                    }
                    const fileDefs = defsByUri.get(uriStr) || [];
                    if (fileDefs.length === 0) {
                        this.removeNodesByUriTx(tx, uriStr);
                        tx.parseErrors.delete(uriStr);
                        stepDefinitionsTouched = true;
                        continue;
                    }
                    try {
                        const content = await this.readTextFile(uri, uriStr);
                        if (this.disposed || this.updateRequests.get(uriStr) !== expectedStepReqs.get(uriStr)) {
                            continue;
                        }
                        this.applyPythonFileToTx(tx, uriStr, fileDefs, content);
                        stepDefinitionsTouched = true;
                    } catch (err) {
                        logger.error(`WorkspaceGraph: Error indexing renamed step file ${uriStr}`, err);
                        this.removeNodesByUriTx(tx, uriStr);
                        tx.parseErrors.delete(uriStr);
                        stepDefinitionsTouched = true;
                    }
                }
            }

            if (params.newFeatureUris.length > 0) {
                await this.symbolCache.ensureInitialized();
                for (const uri of params.newFeatureUris) {
                    if (this.disposed) {
                        return;
                    }
                    const uriStr = this.getCanonicalUri(uri);
                    if (this.updateRequests.get(uriStr) !== expectedFeatureReqs.get(uriStr)) {
                        continue;
                    }
                    try {
                        const openDoc = vscode.workspace.textDocuments.find(d => this.getCanonicalUri(d.uri) === uriStr);
                        const content = openDoc ? openDoc.getText() : await this.readTextFile(uri, uriStr);
                        const parseResult = await astRepository.getAST({
                            uri,
                            version: openDoc ? openDoc.version : 0,
                            getText: () => content
                        });
                        if (this.disposed || this.updateRequests.get(uriStr) !== expectedFeatureReqs.get(uriStr)) {
                            continue;
                        }
                        await this.applyFeatureFileToTx(tx, uriStr, content, parseResult);
                    } catch (err) {
                        logger.error(`WorkspaceGraph: Error indexing renamed feature file ${uriStr}`, err);
                        this.removeNodesByUriTx(tx, uriStr);
                        tx.parseErrors.delete(uriStr);
                    }
                }
            }

            if (stepDefinitionsTouched) {
                await this.resolveImpactedStepsTx(tx, true);
            }

            if (!this.disposed && this.getSymbolCacheGeneration() !== startSymbolGen) {
                await this.reconcileStaleSymbolSnapshotTx(tx, startSymbolGen);
            }

            if (!this.disposed) {
                this.currentGeneration = tx.commit();
            }
        } finally {
            resolveMutex!();
        }
    }

    private async removeFileAsync(uriStr: string) {
        const reqId = (this.updateRequests.get(uriStr) || 0) + 1;
        this.updateRequests.set(uriStr, reqId);
        await this.executeTransaction(reqId, uriStr, async (tx) => {
            this.removeNodesByUriTx(tx, uriStr);
            tx.parseErrors.delete(uriStr);
            if (uriStr.toLowerCase().endsWith('.py')) {
                await this.resolveImpactedStepsTx(tx, true);
            }
        });
    }

    public cancelAll() {
        this.updateRequests.clear();
    }

    /**
     * Visible for testing only. Bypasses transaction locking to inject nodes directly.
     */
    public setNodeForTest(node: GraphNode) {
        const newNodes = new Map<string, GraphNode>((this.currentGeneration as any).nodes);
        newNodes.set(node.id, node);

        const newUriToNodes = new Map(this.currentGeneration.uriToNodes);
        if (!newUriToNodes.has(node.uri)) {
            newUriToNodes.set(node.uri, new Set());
        }
        const set = new Set(newUriToNodes.get(node.uri));
        set.add(node.id);
        newUriToNodes.set(node.uri, set);

        const newUnresolvedSteps = new Set(this.currentGeneration.unresolvedSteps);
        if (node.type === 'Step') {
            const step = node as StepNode;
            if (!step.definitionId) {
                newUnresolvedSteps.add(node.id);
            } else {
                newUnresolvedSteps.delete(node.id);
            }
        }

        this.currentGeneration = new WorkspaceGraphGeneration(this.currentGeneration.version + 1, newNodes, newUriToNodes, newUnresolvedSteps);
    }

    /**
     * Visible for testing only. Bypasses transaction locking to remove nodes directly.
     */
    public deleteNodeForTest(id: string) {
        const node = this.currentGeneration.nodes.get(id);
        const newNodes = new Map<string, GraphNode>((this.currentGeneration as any).nodes);
        newNodes.delete(id);

        const newUriToNodes = new Map(this.currentGeneration.uriToNodes);
        if (node && newUriToNodes.has(node.uri)) {
            const set = new Set(newUriToNodes.get(node.uri));
            set.delete(id);
            if (set.size === 0) {
                newUriToNodes.delete(node.uri);
            } else {
                newUriToNodes.set(node.uri, set);
            }
        }

        const newUnresolvedSteps = new Set(this.currentGeneration.unresolvedSteps);
        if (node && node.type === 'Step') {
            newUnresolvedSteps.delete(id);
        }

        this.currentGeneration = new WorkspaceGraphGeneration(this.currentGeneration.version + 1, newNodes, newUriToNodes, newUnresolvedSteps);
    }

    private async indexFeatureFile(uri: vscode.Uri) {
        const uriStr = this.getCanonicalUri(uri);
        const reqId = (this.updateRequests.get(uriStr) || 0) + 1;
        this.updateRequests.set(uriStr, reqId);

        try {
            let content = '';
            const openDoc = vscode.workspace.textDocuments.find(d => this.getCanonicalUri(d.uri) === uriStr);
            if (openDoc) {
                content = openDoc.getText();
            } else {
                const bytes = await vscode.workspace.fs.readFile(uri);
                content = new TextDecoder('utf8').decode(bytes);
            }

            const parseResult = await astRepository.getAST({ uri, version: openDoc ? openDoc.version : 0, getText: () => content });

            if (this.updateRequests.get(uriStr) !== reqId) return;

            await this.executeTransaction(reqId, uriStr, async (tx) => {
                await this.symbolCache.ensureInitialized();
                await this.applyFeatureFileToTx(tx, uriStr, content, parseResult);
            });
        } catch (err: any) {
            if (this.updateRequests.get(uriStr) === reqId) {
                const msg = typeof err?.message === 'string' ? err.message : '';
                if (err?.code === 'ENOENT' || err?.code === 'FileNotFound' || /ENOENT|FileNotFound|does not exist/i.test(msg)) {
                    await this.executeTransaction(reqId, uriStr, async (tx) => {
                        this.removeNodesByUriTx(tx, uriStr);
                        tx.parseErrors.delete(uriStr);
                    });
                    return;
                }
            }
            logger.error(`WorkspaceGraph: Error indexing feature file ${uriStr}`, err);
        }
    }

    private async applyFeatureFileToTx(
        tx: GraphTransaction,
        uriStr: string,
        content: string,
        parseResult: { document?: any; errors?: readonly any[] }
    ): Promise<void> {
        this.removeNodesByUriTx(tx, uriStr);

        // Store parse errors
        if (parseResult.errors && parseResult.errors.length > 0) {
            tx.parseErrors.set(uriStr, parseResult.errors);
        } else {
            tx.parseErrors.delete(uriStr);
        }

        const docAST = parseResult.document;
        if (!docAST || !docAST.feature) return;

        const featureAST = docAST.feature;

        const processTags = (tags: readonly Tag[] | undefined): string[] => {
            if (!tags) return [];
            const tagNames = tags.map(t => t.name);
            tagNames.forEach(t => {
                let tagNode = tx.nodes.get(`Tag:${t}`) as TagNode;
                if (!tagNode) {
                    tagNode = { id: `Tag:${t}`, type: 'Tag', uri: '', line: 0, name: t, targets: [] };
                    tx.setNode(tagNode);
                }
            });
            return tagNames;
        };

        const featureId = `${uriStr}:${featureAST.location.line}`;
        const featureTags = processTags(featureAST.tags);
        const featureNode: FeatureNode = {
            id: featureId, type: 'Feature', uri: uriStr, line: featureAST.location.line,
            children: [], tags: featureTags, name: featureAST.name
        };

        const dialect = this.dialectService.detectDialect(content);
        const contentLines = content.split(/\r?\n/);

        const traverseSteps = async (steps: readonly Step[] | undefined, parentId: string, scenario?: any): Promise<string[]> => {
            let currentSemanticType: 'given' | 'when' | 'then' | 'step' = 'step';
            if (!steps) return [];
            const stepIds: string[] = [];
            for (const step of steps) {
                const stepId = `${uriStr}:${step.location.line}`;
                const kw = step.keyword ? step.keyword.trim() : '';
                currentSemanticType = this.dialectService.resolveKeywordSemanticType(kw, dialect, currentSemanticType);
                const zeroLine = Math.max(0, step.location.line - 1);
                const lineText = contentLines[zeroLine] ?? '';
                const stepRange = resolveLineTokenRange(lineText, zeroLine, step.text, step.location.column);
                const expansion = expandOutlineStepCombinations(step.text, scenario);
                const outlineCombinations: StepOutlineCombinationSummary[] | undefined =
                    expansion.isOutlineStep && expansion.uniqueCombinations.length > 0
                        ? expansion.uniqueCombinations.map(c => ({
                              renderedText: c.renderedText,
                              missingPlaceholders: c.missingPlaceholders,
                              rowCount: c.rows.length,
                              rowLines: c.rows.map(r => r.line).filter((l): l is number => typeof l === 'number')
                          }))
                        : undefined;
                const firstCompleteCombo = expansion.uniqueCombinations.find(c => c.missingPlaceholders.length === 0)
                    ?? expansion.uniqueCombinations[0];
                const resolved = firstCompleteCombo?.renderedText ?? step.text;
                const resolvedTexts = outlineCombinations
                    ? outlineCombinations.filter(c => c.missingPlaceholders.length === 0).map(c => c.renderedText)
                    : undefined;

                const stepNode: StepNode = {
                    id: stepId, type: 'Step', uri: uriStr, line: step.location.line,
                    text: step.text,
                    column: stepRange.start.character,
                    endColumn: stepRange.end.character,
                    resolvedText: resolved !== step.text ? resolved : undefined,
                    resolvedTexts: resolvedTexts && resolvedTexts.length > 0 ? resolvedTexts : undefined,
                    outlineCombinations,
                    outlineExpansion: expansion.isOutlineStep && expansion.totalRowCount > 0
                        ? {
                              totalRowCount: expansion.totalRowCount,
                              evaluatedRowCount: expansion.evaluatedRowCount,
                              skippedRowCount: expansion.skippedRowCount,
                              isIncomplete: expansion.isIncomplete,
                              missingPlaceholderRowCount: 0,
                              unresolvedRowCount: 0,
                              ambiguousRowCount: 0
                          }
                        : undefined,
                    parent: parentId, keyword: step.keyword,
                    semanticType: currentSemanticType
                };
                tx.setNode(stepNode);
                stepIds.push(stepId);

                await this.resolveStepDefinitionTx(tx, stepNode);
            }
            return stepIds;
        };

        const indexScenarioNode = async (
            sc: any,
            parentId: string,
            inheritedTags: readonly string[]
        ): Promise<string> => {
            const scId = `${uriStr}:${sc.location.line}`;
            const scTags = processTags(sc.tags);
            const scNode: ScenarioNode = {
                id: scId,
                type: 'Scenario',
                uri: uriStr,
                line: sc.location.line,
                steps: await traverseSteps(sc.steps, scId, sc),
                examples: [],
                tags: scTags,
                parent: parentId,
                name: sc.name
            };

            const exampleTagLists: string[][] = [];
            if (sc.examples) {
                for (const ex of sc.examples) {
                    const exId = `${uriStr}:${ex.location.line}`;
                    const exTags = processTags(ex.tags);
                    if (exTags.length > 0) {
                        exampleTagLists.push(exTags);
                    }
                    const rowLines = (ex.tableBody || [])
                        .map((row: any) => row?.location?.line)
                        .filter((l: unknown): l is number => typeof l === 'number');
                    const exNode: ExampleNode = {
                        id: exId,
                        type: 'Example',
                        uri: uriStr,
                        line: ex.location.line,
                        tags: exTags,
                        parent: scId,
                        name: ex.name,
                        rowLines,
                        rowCount: rowLines.length
                    };
                    tx.setNode(exNode);
                    scNode.examples.push(exId);
                }
            }
            tx.setNode(scNode);

            const effectiveTags = mergeUniqueTags(inheritedTags, scTags, ...exampleTagLists);
            effectiveTags.forEach(t => {
                const tNode = tx.getNodeForMutation<TagNode>(`Tag:${t}`);
                if (tNode && !tNode.targets.includes(scId)) {
                    tNode.targets.push(scId);
                }
            });
            return scId;
        };

        if (featureAST.children) {
            for (const child of featureAST.children) {
                if (child.background) {
                    const bgId = `${uriStr}:${child.background.location.line}`;
                    const bgNode: BackgroundNode = {
                        id: bgId, type: 'Background', uri: uriStr, line: child.background.location.line,
                        steps: await traverseSteps(child.background.steps, bgId), parent: featureId
                    };
                    tx.setNode(bgNode);
                    featureNode.backgroundId = bgId;
                    featureNode.children.push(bgId);
                } else if (child.scenario) {
                    const scId = await indexScenarioNode(child.scenario, featureId, featureTags);
                    featureNode.children.push(scId);
                } else if (child.rule) {
                    const r = child.rule;
                    const rId = `${uriStr}:${r.location.line}`;
                    const rTags = processTags(r.tags);
                    const rNode: RuleNode = {
                        id: rId, type: 'Rule', uri: uriStr, line: r.location.line,
                        children: [], tags: rTags, parent: featureId, name: r.name
                    };
                    const ruleEffectiveTags = mergeUniqueTags(featureTags, rTags);

                    if (r.children) {
                        for (const rChild of r.children) {
                            if (rChild.background) {
                                const bgId = `${uriStr}:${rChild.background.location.line}`;
                                const bgNode: BackgroundNode = {
                                    id: bgId, type: 'Background', uri: uriStr, line: rChild.background.location.line,
                                    steps: await traverseSteps(rChild.background.steps, bgId), parent: rId
                                };
                                tx.setNode(bgNode);
                                rNode.backgroundId = bgId;
                                rNode.children.push(bgId);
                            } else if (rChild.scenario) {
                                const scId = await indexScenarioNode(rChild.scenario, rId, ruleEffectiveTags);
                                rNode.children.push(scId);
                            }
                        }
                    }
                    tx.setNode(rNode);
                    featureNode.children.push(rId);
                }
            }
        }
        tx.setNode(featureNode);
    }

    private async indexPythonFile(uri: vscode.Uri) {
        const uriStr = this.getCanonicalUri(uri);
        const reqId = (this.updateRequests.get(uriStr) || 0) + 1;
        this.updateRequests.set(uriStr, reqId);

        const allDefs = await this.symbolCache.getAllStepDefinitions();
        if (this.updateRequests.get(uriStr) !== reqId) {
            return;
        }
        const fileDefs = allDefs.filter(d => this.getCanonicalUri(d.uri) === uriStr);

        if (fileDefs.length === 0) {
            await this.executeTransaction(reqId, uriStr, async (tx) => {
                this.removeNodesByUriTx(tx, uriStr);
                tx.parseErrors.delete(uriStr);
                await this.resolveImpactedStepsTx(tx, true);
            });
            return;
        }

        try {
            let content = '';
            const openDoc = vscode.workspace.textDocuments.find(d => this.getCanonicalUri(d.uri) === uriStr);
            if (openDoc) {
                content = openDoc.getText();
            } else {
                const bytes = await vscode.workspace.fs.readFile(uri);
                content = new TextDecoder('utf8').decode(bytes);
            }

            if (this.updateRequests.get(uriStr) !== reqId) return;

            await this.executeTransaction(reqId, uriStr, async (tx) => {
                this.applyPythonFileToTx(tx, uriStr, fileDefs, content);
                await this.resolveImpactedStepsTx(tx, true);
            });
        } catch (err: any) {
            if (this.updateRequests.get(uriStr) === reqId) {
                const msg = typeof err?.message === 'string' ? err.message : '';
                if (err?.code === 'ENOENT' || err?.code === 'FileNotFound' || /ENOENT|FileNotFound|does not exist/i.test(msg)) {
                    await this.executeTransaction(reqId, uriStr, async (tx) => {
                        this.removeNodesByUriTx(tx, uriStr);
                        tx.parseErrors.delete(uriStr);
                        await this.resolveImpactedStepsTx(tx, true);
                    });
                    return;
                }
            }
            logger.error(`WorkspaceGraph: Error parsing execute_steps for ${uriStr}`, err);
        }
    }

    private applyPythonFileToTx(
        tx: GraphTransaction,
        uriStr: string,
        fileDefs: Awaited<ReturnType<SymbolCache['getAllStepDefinitions']>>,
        content: string
    ): void {
        this.removeNodesByUriTx(tx, uriStr);

        const pyFileNode: PythonFileNode = {
            id: uriStr, type: 'PythonFile', uri: uriStr, line: 0, definitions: []
        };

        for (const def of fileDefs) {
            const defId = `${uriStr}:${def.decoratorRange.start.line}`;
            const defNode: StepDefNode = {
                id: defId, type: 'StepDefinition', uri: uriStr, line: def.decoratorRange.start.line,
                pattern: def.rawPattern, matcherType: def.matcherType, semanticType: def.type,
                evaluable: def.evaluable, unsupportedReason: def.unsupportedReason,
                compilationError: def.compilationError,
                customMatcherName: def.customMatcherName,
                opaqueCustomTypes: def.opaqueCustomTypes ? [...def.opaqueCustomTypes] : undefined,
                isRawString: def.isRawString,
                isInterpolatedFString: def.isInterpolatedFString,
                pythonFile: uriStr, usages: []
            };
            tx.setNode(defNode);
            pyFileNode.definitions.push(defId);
        }

        const executeSteps = parseExecuteSteps(content);
        if (executeSteps.length > 0) {
            const dialect = this.dialectService.detectDialect(content);
            const contentLines = content.split(/\r?\n/);

            const findEnclosingStepDefId = (zeroBasedStepLine: number): string => {
                // First locate the `execute_steps(` call line at or above `zeroBasedStepLine`
                let callLine = Math.min(Math.max(0, zeroBasedStepLine), contentLines.length - 1);
                for (let l = callLine; l >= Math.max(0, callLine - 60); l--) {
                    if (contentLines[l].includes('execute_steps')) {
                        callLine = l;
                        break;
                    }
                }
                const callIndentMatch = contentLines[callLine]?.match(/^(\s*)/);
                const callIndent = callIndentMatch ? callIndentMatch[1].length : 0;

                // Walk upwards across nested control blocks (if/for/with/try) to find the enclosing Python `def`
                let enclosingDefLine: number | undefined;
                let minIndent = callIndent;
                for (let l = callLine - 1; l >= 0; l--) {
                    const lineText = contentLines[l];
                    const trimmed = lineText.trim();
                    if (!trimmed || trimmed.startsWith('#')) {
                        continue;
                    }
                    const indentMatch = lineText.match(/^(\s*)/);
                    const indent = indentMatch ? indentMatch[1].length : 0;
                    if (indent < minIndent) {
                        minIndent = indent;
                        if (/^(?:async\s+)?def\s+[a-zA-Z0-9_]+\s*\(/.test(trimmed)) {
                            enclosingDefLine = l;
                            break;
                        }
                        if (indent === 0) {
                            break;
                        }
                    }
                }

                if (enclosingDefLine !== undefined) {
                    const matchedDef = fileDefs.find(
                        d => d.functionRange && d.functionRange.start.line === enclosingDefLine
                    );
                    if (matchedDef) {
                        return `${uriStr}:${matchedDef.decoratorRange.start.line}`;
                    }
                }
                return uriStr;
            };

            const blockOrdinalByParent = new Map<string, number>();
            for (const exStepBlock of executeSteps) {
                if (exStepBlock.length === 0) {
                    continue;
                }
                const parentDefId = findEnclosingStepDefId(exStepBlock[0].line);
                const blockIndex = blockOrdinalByParent.get(parentDefId) ?? 0;
                blockOrdinalByParent.set(parentDefId, blockIndex + 1);

                let currentSemanticType: 'given' | 'when' | 'then' | 'step' = 'step';
                for (let stepIndex = 0; stepIndex < exStepBlock.length; stepIndex++) {
                    const exStep = exStepBlock[stepIndex];
                    const stepId = buildExecuteStepNodeId({
                        uriStr,
                        parentDefId,
                        line: exStep.line,
                        blockIndex,
                        stepIndex
                    });
                    const kw = exStep.keyword;
                    currentSemanticType = this.dialectService.resolveKeywordSemanticType(kw, dialect, currentSemanticType);

                    const exLineText = contentLines[Math.max(0, exStep.line)] ?? '';
                    const exRange = resolveLineTokenRange(exLineText, Math.max(0, exStep.line), exStep.text);

                    const stepNode: StepNode = {
                        id: stepId, type: 'Step', uri: uriStr, line: exStep.line,
                        text: exStep.text,
                        column: exRange.start.character,
                        endColumn: exRange.end.character,
                        parent: parentDefId, keyword: kw,
                        semanticType: currentSemanticType
                    };
                    tx.setNode(stepNode);
                }
            }
        }

        tx.setNode(pyFileNode);
    }

    private removeNodesByUriTx(tx: GraphTransaction, uriStr: string) {
        const normalizedUri = ResourceIdentity.getCanonicalUriString(uriStr);
        const nodeIds = tx.uriToNodes.get(normalizedUri);
        if (!nodeIds) return;

        const toDelete = Array.from(nodeIds);

        toDelete.forEach(id => {
            const node = tx.nodes.get(id);
            if (node) {
                if (node.type === 'Scenario') {
                    const scNode = node as ScenarioNode;
                    const parentNode = tx.nodes.get(scNode.parent);
                    const ruleTags = parentNode?.type === 'Rule' ? (parentNode as RuleNode).tags : undefined;
                    const grandParent = parentNode?.type === 'Rule' ? tx.nodes.get((parentNode as RuleNode).parent) : undefined;
                    const featureTags = parentNode?.type === 'Feature'
                        ? (parentNode as FeatureNode).tags
                        : grandParent?.type === 'Feature'
                            ? (grandParent as FeatureNode).tags
                            : undefined;
                    const exampleTagLists = (scNode.examples || []).map(exId => {
                        const exNode = tx.nodes.get(exId) as ExampleNode | undefined;
                        return exNode?.type === 'Example' ? exNode.tags : undefined;
                    });
                    const tagsToClean = mergeUniqueTags(featureTags, ruleTags, scNode.tags, ...exampleTagLists);
                    tagsToClean.forEach(t => {
                        const tagNode = tx.getNodeForMutation<TagNode>(`Tag:${t}`);
                        if (tagNode && tagNode.targets.includes(id)) {
                            tagNode.targets = tagNode.targets.filter(tId => tId !== id);
                            if (tagNode.targets.length === 0) {
                                tx.deleteNode(tagNode.id);
                            } else {
                                tx.setNode(tagNode);
                            }
                        }
                    });
                }
                if (node.type === 'Feature' || node.type === 'Rule' || node.type === 'Example') {
                    const containerTags = (node as FeatureNode | RuleNode | ExampleNode).tags || [];
                    containerTags.forEach(t => {
                        const tagNode = tx.nodes.get(`Tag:${t}`) as TagNode | undefined;
                        if (tagNode && tagNode.targets.length === 0) {
                            tx.deleteNode(tagNode.id);
                        }
                    });
                }
                if (node.type === 'Step') {
                    const stNode = node as StepNode;
                    const linkedDefIds = new Set<string>();
                    if (stNode.definitionId) linkedDefIds.add(stNode.definitionId);
                    if (stNode.definitionIds) stNode.definitionIds.forEach(dId => linkedDefIds.add(dId));
                    if (stNode.ambiguousCandidates) stNode.ambiguousCandidates.forEach(cId => linkedDefIds.add(cId));
                    for (const linkedId of linkedDefIds) {
                        const defNode = tx.getNodeForMutation<StepDefNode>(linkedId);
                        if (defNode) {
                            defNode.usages = defNode.usages.filter(uId => uId !== id);
                            tx.setNode(defNode);
                        }
                    }
                }
                if (node.type === 'StepDefinition') {
                    const defNode = node as StepDefNode;
                    defNode.usages.forEach(stepId => {
                        const stepMut = tx.getNodeForMutation<StepNode>(stepId);
                        if (stepMut) {
                            (stepMut as any).definitionId = undefined;
                            (stepMut as any).definitionIds = undefined;
                            (stepMut as any).outlineRowLinesByDef = undefined;
                            (stepMut as any).ambiguousCandidates = undefined;
                            tx.setNode(stepMut); // Triggers unresolvedSteps.add(stepId)
                        }
                    });
                }
            }
        });
        toDelete.forEach(id => tx.deleteNode(id));
    }

    private detachStepUsagesTx(tx: GraphTransaction, stepNode: StepNode): void {
        const linkedDefIds = new Set<string>();
        if (stepNode.definitionId) linkedDefIds.add(stepNode.definitionId);
        if (stepNode.definitionIds) stepNode.definitionIds.forEach(dId => linkedDefIds.add(dId));
        if (stepNode.ambiguousCandidates) stepNode.ambiguousCandidates.forEach(cId => linkedDefIds.add(cId));
        for (const linkedId of linkedDefIds) {
            const defNode = tx.getNodeForMutation<StepDefNode>(linkedId);
            if (defNode && defNode.usages.includes(stepNode.id)) {
                defNode.usages = defNode.usages.filter(uId => uId !== stepNode.id);
                tx.setNode(defNode);
            }
        }
    }

    private async resolveStepDefinitionTx(tx: GraphTransaction, stepNode: StepNode) {
        if (!stepNode.text) return;

        // Clear any previous definition usage edges before recomputing resolution
        this.detachStepUsagesTx(tx, stepNode);

        // Multi-row Scenario Outline step: evaluate every deduplicated combination across all blocks
        const stepScopeUri = (vscode.workspace.workspaceFolders?.length ?? 0) > 1
            ? vscode.Uri.parse(stepNode.uri)
            : undefined;

        const unsupportedDefs = typeof this.symbolCache.getUnsupportedStepDefinitions === 'function'
            ? await this.symbolCache.getUnsupportedStepDefinitions(stepNode.semanticType, stepScopeUri)
            : [];
        const unsupportedIds = unsupportedDefs.map(d => `${this.getCanonicalUri(d.uri)}:${d.decoratorRange.start.line}`);
        if (stepNode.outlineCombinations && stepNode.outlineCombinations.length > 0) {
            const resolvedDefIds: string[] = [];
            const seenResolvedIds = new Set<string>();
            const ambiguousDefIds: string[] = [];
            const seenAmbiguousIds = new Set<string>();
            const allLinkedDefIds = new Set<string>();
            const rowLinesByDef = new Map<string, Set<number>>();
            const recordDefRows = (defId: string, rowLines?: readonly number[]) => {
                if (!rowLines || rowLines.length === 0) return;
                let set = rowLinesByDef.get(defId);
                if (!set) {
                    set = new Set<number>();
                    rowLinesByDef.set(defId, set);
                }
                for (const l of rowLines) {
                    set.add(l);
                }
            };
            let unresolvedRowCount = 0;
            let ambiguousRowCount = 0;
            let missingPlaceholderRowCount = 0;

            for (const combo of stepNode.outlineCombinations) {
                if (combo.missingPlaceholders.length > 0) {
                    missingPlaceholderRowCount += combo.rowCount;
                    continue;
                }
                const defs = await this.symbolCache.getStepDefinitions(combo.renderedText, stepNode.semanticType, stepScopeUri);
                if (defs.length === 1) {
                    const def = defs[0];
                    const defId = `${this.getCanonicalUri(def.uri)}:${def.decoratorRange.start.line}`;
                    allLinkedDefIds.add(defId);
                    recordDefRows(defId, combo.rowLines);
                    if (!seenResolvedIds.has(defId)) {
                        seenResolvedIds.add(defId);
                        resolvedDefIds.push(defId);
                    }
                } else if (defs.length > 1) {
                    ambiguousRowCount += combo.rowCount;
                    for (const def of defs) {
                        const defId = `${this.getCanonicalUri(def.uri)}:${def.decoratorRange.start.line}`;
                        allLinkedDefIds.add(defId);
                        recordDefRows(defId, combo.rowLines);
                        if (!seenAmbiguousIds.has(defId)) {
                            seenAmbiguousIds.add(defId);
                            ambiguousDefIds.push(defId);
                        }
                    }
                } else {
                    unresolvedRowCount += combo.rowCount;
                }
            }

            const outlineRowLinesByDef: Record<string, readonly number[]> | undefined =
                rowLinesByDef.size > 0
                    ? Object.fromEntries(
                          Array.from(rowLinesByDef.entries()).map(([k, set]) => [
                              k,
                              Array.from(set).sort((a, b) => a - b)
                          ])
                      )
                    : undefined;

            const allRowsUnambiguouslyResolved =
                unresolvedRowCount === 0 &&
                missingPlaceholderRowCount === 0 &&
                ambiguousRowCount === 0 &&
                resolvedDefIds.length > 0;

            const resolutionStatus: StepNode['resolutionStatus'] = allRowsUnambiguouslyResolved
                ? 'resolved'
                : ambiguousRowCount > 0
                  ? 'ambiguous'
                  : unresolvedRowCount > 0 && unsupportedIds.length > 0
                    ? 'unsupported'
                    : 'undefined';

            const stepMut = tx.getNodeForMutation<StepNode>(stepNode.id);
            if (stepMut) {
                (stepMut as any).definitionId = allRowsUnambiguouslyResolved ? resolvedDefIds[0] : undefined;
                (stepMut as any).definitionIds = resolvedDefIds.length > 0 ? resolvedDefIds : undefined;
                (stepMut as any).outlineRowLinesByDef = outlineRowLinesByDef;
                (stepMut as any).ambiguousCandidates = ambiguousDefIds.length > 0 ? ambiguousDefIds : undefined;
                (stepMut as any).unsupportedCandidates =
                    resolutionStatus === 'unsupported' ? unsupportedIds : undefined;
                (stepMut as any).resolutionStatus = resolutionStatus;
                if (stepMut.outlineExpansion) {
                    (stepMut as any).outlineExpansion = {
                        ...stepMut.outlineExpansion,
                        missingPlaceholderRowCount,
                        unresolvedRowCount,
                        ambiguousRowCount
                    };
                }
                tx.setNode(stepMut);
            }

            for (const defId of allLinkedDefIds) {
                const defNode = tx.getNodeForMutation<StepDefNode>(defId);
                if (defNode && !defNode.usages.includes(stepNode.id)) {
                    defNode.usages.push(stepNode.id);
                    tx.setNode(defNode);
                }
            }
            return;
        }

        const defs = await this.symbolCache.getStepDefinitions(stepNode.resolvedText || stepNode.text, stepNode.semanticType, stepScopeUri);
        
        if (defs.length === 1) {
            const def = defs[0];
            const defUriStr = this.getCanonicalUri(def.uri);
            const defId = `${defUriStr}:${def.decoratorRange.start.line}`;

            const stepMut = tx.getNodeForMutation<StepNode>(stepNode.id);
            if (stepMut) {
                (stepMut as any).definitionId = defId;
                (stepMut as any).definitionIds = [defId];
                (stepMut as any).ambiguousCandidates = undefined;
                (stepMut as any).unsupportedCandidates = undefined;
                (stepMut as any).resolutionStatus = 'resolved';
                tx.setNode(stepMut); // Triggers unresolvedSteps.delete(stepNode.id)
            }

            const defNode = tx.getNodeForMutation<StepDefNode>(defId);
            if (defNode && !defNode.usages.includes(stepNode.id)) {
                defNode.usages.push(stepNode.id);
                tx.setNode(defNode);
            }
        } else if (defs.length > 1) {
            const stepMut = tx.getNodeForMutation<StepNode>(stepNode.id);
            if (stepMut) {
                (stepMut as any).definitionId = undefined;
                (stepMut as any).definitionIds = undefined;
                (stepMut as any).ambiguousCandidates = defs.map(d => `${this.getCanonicalUri(d.uri)}:${d.decoratorRange.start.line}`);
                (stepMut as any).unsupportedCandidates = undefined;
                (stepMut as any).resolutionStatus = 'ambiguous';
                tx.setNode(stepMut); // Triggers unresolvedSteps.add(stepNode.id)
            }
            
            for (const def of defs) {
                const defUriStr = this.getCanonicalUri(def.uri);
                const defId = `${defUriStr}:${def.decoratorRange.start.line}`;
                const defNode = tx.getNodeForMutation<StepDefNode>(defId);
                if (defNode && !defNode.usages.includes(stepNode.id)) {
                    defNode.usages.push(stepNode.id);
                    tx.setNode(defNode);
                }
            }
        } else {
            const stepMut = tx.getNodeForMutation<StepNode>(stepNode.id);
            if (stepMut) {
                (stepMut as any).definitionId = undefined;
                (stepMut as any).definitionIds = undefined;
                (stepMut as any).ambiguousCandidates = undefined;
                (stepMut as any).unsupportedCandidates = unsupportedIds.length > 0 ? unsupportedIds : undefined;
                (stepMut as any).resolutionStatus = unsupportedIds.length > 0 ? 'unsupported' : 'undefined';
                tx.setNode(stepMut);
            }
        }
    }

    private async resolveImpactedStepsTx(tx: GraphTransaction, includeResolved: boolean = false) {
        const stepIds = includeResolved
            ? Array.from(tx.nodes.values())
                  .filter((n): n is StepNode => n.type === 'Step')
                  .map(n => n.id)
            : Array.from(tx.unresolvedSteps);
        for (const id of stepIds) {
            const step = tx.nodes.get(id) as StepNode;
            if (step) {
                await this.resolveStepDefinitionTx(tx, step);
            }
        }
    }

    public dispose() {
        this.disposed = true;
        this.rebuildSeq++;
        this._isStale = false;
        this._lastRebuildError = undefined;
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = undefined;
        this.currentGeneration = new WorkspaceGraphGeneration(this.currentGeneration.version + 1, new Map(), new Map(), new Set());
    }
}
