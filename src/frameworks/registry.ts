import * as vscode from 'vscode';
import {
    ExecutionAdapter,
    ExecutionAdapterRegistry
} from '../executionInspector/adapter';
import {
    CollectedTestInventory,
    FrameworkCapabilities,
    FrameworkOperationResult,
    ProjectDetectionContract,
    ProjectDetectionEvidence,
    ProjectDetectionRequest,
    StaticAnalysisContract,
    StaticAnalysisRequest,
    StaticAnalysisSummary,
    TestCollectionContract,
    TestCollectionRequest,
    errorResult,
    unknownResult,
    unsupportedResult
} from './contracts';

/**
 * Unified framework registration contract separating static detection,
 * static analysis, trusted collection, runtime execution, and capabilities.
 *
 * Concrete language/framework types stay inside each adapter implementation,
 * never inside this generic registry layer.
 */
export interface FrameworkAdapter {
    /** Canonical lowercase framework identifier (e.g., `'behave'`, `'pytest-bdd'`). */
    readonly id: string;
    /** Human-readable display label shown in diagnostics and UI metadata. */
    readonly displayName: string;
    /** Explicit capability flags covering detection, analysis, collection, and execution. */
    readonly capabilities: FrameworkCapabilities;
    readonly detection?: ProjectDetectionContract;
    readonly staticAnalysis?: StaticAnalysisContract;
    readonly collection?: TestCollectionContract;
    readonly execution?: ExecutionAdapter;
}

function normalizeFrameworkId(id: string): string {
    return id.trim().toLowerCase();
}

/**
 * Single registry owning registered `FrameworkAdapter` instances and optionally
 * synchronizing their `ExecutionAdapter`s into the single shared
 * `ExecutionAdapterRegistry` (preventing duplicate controllers or stores).
 */
export class FrameworkRegistry {
    private readonly adaptersById = new Map<string, FrameworkAdapter>();
    private readonly executionDisposables = new Map<string, vscode.Disposable>();
    private readonly defaultFrameworkId: string;
    private executionRegistry?: ExecutionAdapterRegistry;

    constructor(
        defaultAdapter: FrameworkAdapter,
        initialAdapters: readonly FrameworkAdapter[] = [],
        executionRegistry?: ExecutionAdapterRegistry
    ) {
        this.defaultFrameworkId = normalizeFrameworkId(defaultAdapter.id);
        this.executionRegistry = executionRegistry;
        this.register(defaultAdapter);
        for (const adapter of initialAdapters) {
            this.register(adapter);
        }
    }

    /**
     * Attaches the single shared `ExecutionAdapterRegistry` so registering or
     * unregistering a `FrameworkAdapter` automatically updates execution routing.
     */
    public attachExecutionRegistry(registry: ExecutionAdapterRegistry): void {
        if (this.executionRegistry === registry) {
            return;
        }
        this.detachExecutionRegistry();
        this.executionRegistry = registry;
        for (const [key, adapter] of this.adaptersById.entries()) {
            if (key !== this.defaultFrameworkId && adapter.execution) {
                this.executionDisposables.set(key, registry.register(adapter.execution));
            }
        }
    }

    public detachExecutionRegistry(): void {
        for (const d of this.executionDisposables.values()) {
            d.dispose();
        }
        this.executionDisposables.clear();
        this.executionRegistry = undefined;
    }

    /**
     * Registers a `FrameworkAdapter` under its canonical lowercase `id`.
     * Returns an idempotent disposable to unregister it.
     */
    public register(adapter: FrameworkAdapter): vscode.Disposable {
        const key = normalizeFrameworkId(adapter.id);
        if (!key) {
            throw new Error('FrameworkAdapter.id must be a non-empty string.');
        }

        const existingExecDisp = this.executionDisposables.get(key);
        if (existingExecDisp) {
            existingExecDisp.dispose();
            this.executionDisposables.delete(key);
        }

        this.adaptersById.set(key, adapter);
        if (this.executionRegistry && key !== this.defaultFrameworkId && adapter.execution) {
            this.executionDisposables.set(key, this.executionRegistry.register(adapter.execution));
        }

        let disposed = false;
        return {
            dispose: () => {
                if (disposed) {
                    return;
                }
                disposed = true;
                if (this.adaptersById.get(key) === adapter) {
                    this.adaptersById.delete(key);
                }
                const disp = this.executionDisposables.get(key);
                if (disp) {
                    disp.dispose();
                    this.executionDisposables.delete(key);
                }
            }
        };
    }

    public getDefaultFramework(): FrameworkAdapter | undefined {
        return this.adaptersById.get(this.defaultFrameworkId);
    }

    public resolveById(frameworkId: string): FrameworkAdapter | undefined {
        return this.adaptersById.get(normalizeFrameworkId(frameworkId));
    }

    public getAll(): readonly FrameworkAdapter[] {
        return Array.from(this.adaptersById.values());
    }

    public getExecutionAdapter(frameworkId: string): ExecutionAdapter | undefined {
        return this.resolveById(frameworkId)?.execution;
    }

    /**
     * Builds a single `ExecutionAdapterRegistry` backed by the default framework's
     * execution adapter and synchronized with every additional registered adapter.
     */
    public createExecutionAdapterRegistry(): ExecutionAdapterRegistry {
        const defaultExec = this.getDefaultFramework()?.execution;
        if (!defaultExec) {
            throw new Error(`Default framework '${this.defaultFrameworkId}' does not provide an ExecutionAdapter.`);
        }
        const registry = new ExecutionAdapterRegistry(defaultExec);
        this.attachExecutionRegistry(registry);
        return registry;
    }

    public async detectProject(
        frameworkId: string,
        request: ProjectDetectionRequest
    ): Promise<FrameworkOperationResult<ProjectDetectionEvidence>> {
        const normalizedId = normalizeFrameworkId(frameworkId);
        const adapter = this.adaptersById.get(normalizedId);
        if (!adapter) {
            return unknownResult(normalizedId || frameworkId, `Framework '${frameworkId}' is not registered.`);
        }
        if (!adapter.capabilities.staticDetection || !adapter.detection) {
            return unsupportedResult(
                adapter.id,
                'staticDetection',
                `${adapter.displayName} does not support static project detection.`
            );
        }
        try {
            return await adapter.detection.detectProject(request);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return errorResult(adapter.id, 'DETECTION_ERROR', msg);
        }
    }

    public async detectAllProjects(
        request: ProjectDetectionRequest
    ): Promise<ReadonlyArray<FrameworkOperationResult<ProjectDetectionEvidence>>> {
        const results: FrameworkOperationResult<ProjectDetectionEvidence>[] = [];
        for (const adapter of this.adaptersById.values()) {
            results.push(await this.detectProject(adapter.id, request));
        }
        return results;
    }

    public async analyzeStatic(
        frameworkId: string,
        request: StaticAnalysisRequest
    ): Promise<FrameworkOperationResult<StaticAnalysisSummary>> {
        const normalizedId = normalizeFrameworkId(frameworkId);
        const adapter = this.adaptersById.get(normalizedId);
        if (!adapter) {
            return unknownResult(normalizedId || frameworkId, `Framework '${frameworkId}' is not registered.`);
        }
        if (!adapter.capabilities.staticStepAnalysis || !adapter.staticAnalysis) {
            return unsupportedResult(
                adapter.id,
                'staticStepAnalysis',
                `${adapter.displayName} does not support static step analysis.`
            );
        }
        try {
            return await adapter.staticAnalysis.analyzeWorkspace(request);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return errorResult(adapter.id, 'STATIC_ANALYSIS_ERROR', msg);
        }
    }

    public async collectCases(
        frameworkId: string,
        request: TestCollectionRequest
    ): Promise<FrameworkOperationResult<CollectedTestInventory>> {
        const normalizedId = normalizeFrameworkId(frameworkId);
        const adapter = this.adaptersById.get(normalizedId);
        if (!adapter) {
            return unknownResult(normalizedId || frameworkId, `Framework '${frameworkId}' is not registered.`);
        }
        if (!adapter.capabilities.trustedCollection || !adapter.collection) {
            return unsupportedResult(
                adapter.id,
                'trustedCollection',
                `${adapter.displayName} does not support trusted runtime test collection.`
            );
        }
        if (!request.trusted) {
            return unsupportedResult(
                adapter.id,
                'trustedCollection',
                `Workspace Trust is required before running ${adapter.displayName} test collection.`
            );
        }
        try {
            return await adapter.collection.collectRunnableCases(request);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return errorResult(adapter.id, 'COLLECTION_ERROR', msg);
        }
    }
}
