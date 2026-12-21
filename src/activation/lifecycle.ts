import * as vscode from 'vscode';
import { logger } from '../logger';

export type LifecyclePhase = 'initializing' | 'active' | 'degraded' | 'failed' | 'cancelled' | 'disposed';
export type LifecycleCriticality = 'essential' | 'optional' | 'dependent';

export interface DegradedComponentRecord {
    id: string;
    criticality: LifecycleCriticality;
    error: string;
    timestamp: number;
}

export interface LifecycleSnapshot {
    generation: number;
    phase: LifecyclePhase;
    isDisposed: boolean;
    isCancelled: boolean;
    isDegraded: boolean;
    degradedComponents: DegradedComponentRecord[];
    ownedDisposableCount: number;
    essentialFailure?: string;
}

export interface ExtensionLifecycleOptions {
    /** Optional notification sink for essential startup/runtime failures (defaults to `vscode.window.showErrorMessage`). */
    onEssentialErrorNotification?: (message: string) => void;
}

function formatLifecycleError(error: unknown): string {
    if (error instanceof Error) {
        return error.message || error.name;
    }
    return String(error ?? 'Unknown error');
}

function safeDispose(item: vscode.Disposable | undefined | null): void {
    if (!item || typeof item.dispose !== 'function') {
        return;
    }
    try {
        item.dispose();
    } catch (err) {
        logger.debug(`ExtensionLifecycle: Suppressed error during disposable cleanup: ${formatLifecycleError(err)}`);
    }
}

/**
 * Coordinates a single extension activation generation with:
 * - Cooperative cancellation (`token`) propagated to async setup and deferred tasks
 * - Strict late-registration prevention (`register()` immediately disposes items if already cancelled/disposed)
 * - Degraded-state tracking for optional/dependent subsystem failures
 * - Visible essential-failure reporting with LIFO disposal of all partially initialized services
 * - Idempotent teardown safe against repeated activation or mid-initialization deactivation
 */
export class ExtensionLifecycle implements vscode.Disposable {
    private readonly cts = new vscode.CancellationTokenSource();
    private readonly ownedDisposables: vscode.Disposable[] = [];
    private readonly degradedComponents: DegradedComponentRecord[] = [];
    private phase: LifecyclePhase = 'initializing';
    private essentialFailure?: string;
    private disposed = false;

    constructor(
        public readonly generation: number,
        private readonly contextSubscriptions: { push(...items: vscode.Disposable[]): unknown },
        private readonly options: ExtensionLifecycleOptions = {}
    ) {}

    public get token(): vscode.CancellationToken {
        return this.cts.token;
    }

    public get isDisposed(): boolean {
        return this.disposed;
    }

    public get isCancelledOrDisposed(): boolean {
        return this.disposed || this.cts.token.isCancellationRequested;
    }

    /**
     * Registers one or more disposables to this lifecycle generation and `context.subscriptions`.
     * If the lifecycle has already been cancelled or disposed, every passed disposable is
     * disposed immediately and never registered (preventing late listeners or leaks).
     */
    public register(...items: vscode.Disposable[]): boolean {
        if (this.isCancelledOrDisposed) {
            for (let i = items.length - 1; i >= 0; i--) {
                safeDispose(items[i]);
            }
            return false;
        }
        for (const item of items) {
            if (!item) {
                continue;
            }
            this.ownedDisposables.push(item);
            this.contextSubscriptions.push(item);
        }
        return true;
    }

    /**
     * Marks activation as complete unless already degraded, failed, cancelled, or disposed.
     */
    public markActive(): void {
        if (this.disposed || this.cts.token.isCancellationRequested) {
            return;
        }
        if (this.phase === 'initializing') {
            this.phase = this.degradedComponents.length > 0 ? 'degraded' : 'active';
        }
    }

    /**
     * Records a non-fatal failure in an optional or dependent capability without crashing
     * the extension, transitioning active state to `degraded`.
     */
    public recordDegraded(id: string, criticality: LifecycleCriticality, error: unknown): void {
        const message = formatLifecycleError(error);
        const existingIdx = this.degradedComponents.findIndex(entry => entry.id === id);
        const record: DegradedComponentRecord = {
            id,
            criticality,
            error: message,
            timestamp: Date.now()
        };
        if (existingIdx >= 0) {
            this.degradedComponents[existingIdx] = record;
        } else {
            this.degradedComponents.push(record);
        }

        if (this.phase === 'active') {
            this.phase = 'degraded';
        }
        logger.warn(`ExtensionLifecycle[gen=${this.generation}]: Optional/dependent component "${id}" degraded: ${message}`);
    }

    /**
     * Reconciles previously degraded bootstrap components after a retry succeeds,
     * removing recovered component IDs and restoring `active` phase when none remain.
     */
    public clearRecoveredComponents(recoveredIds: ReadonlyArray<string>): void {
        if (this.disposed || this.cts.token.isCancellationRequested || recoveredIds.length === 0) {
            return;
        }
        const recoveredSet = new Set(recoveredIds);
        for (let i = this.degradedComponents.length - 1; i >= 0; i--) {
            if (recoveredSet.has(this.degradedComponents[i].id)) {
                this.degradedComponents.splice(i, 1);
            }
        }
        if (this.degradedComponents.length === 0 && (this.phase === 'degraded' || this.phase === 'failed')) {
            this.essentialFailure = undefined;
            this.phase = 'active';
        }
    }

    /**
     * Records a fatal failure in an essential capability, surfaces a visible error
     * notification, and optionally disposes all partially initialized services.
     */
    public reportEssentialFailure(componentId: string, error: unknown, disposePartial: boolean = false): void {
        const message = formatLifecycleError(error);
        this.essentialFailure = `${componentId}: ${message}`;
        this.recordDegraded(componentId, 'essential', message);

        if (!this.disposed) {
            this.phase = 'failed';
        }

        const userMessage = `Gherkin PowerTools failed to initialize essential component "${componentId}": ${message}`;
        logger.error(`ExtensionLifecycle[gen=${this.generation}]: ${userMessage}`);

        if (this.options.onEssentialErrorNotification) {
            try {
                this.options.onEssentialErrorNotification(userMessage);
            } catch {
                // Never allow notification errors to obscure root failure
            }
        } else {
            void Promise.resolve(vscode.window.showErrorMessage(userMessage)).catch(() => {
                // Ignore UI notification failures during host shutdown
            });
        }

        if (disposePartial) {
            this.disposeInternal('failed');
        }
    }

    /**
     * Returns an immutable snapshot of the lifecycle state for diagnostics and testing.
     */
    public getSnapshot(): LifecycleSnapshot {
        return {
            generation: this.generation,
            phase: this.phase,
            isDisposed: this.disposed,
            isCancelled: this.cts.token.isCancellationRequested,
            isDegraded: this.phase === 'degraded' || this.degradedComponents.length > 0,
            degradedComponents: this.degradedComponents.map(entry => ({ ...entry })),
            ownedDisposableCount: this.ownedDisposables.length,
            essentialFailure: this.essentialFailure
        };
    }

    /**
     * Idempotently cancels cooperative tokens and disposes every owned service in LIFO order.
     */
    public dispose(): void {
        const targetPhase: LifecyclePhase =
            this.phase === 'failed'
                ? 'failed'
                : (this.phase === 'initializing' ? 'cancelled' : 'disposed');
        this.disposeInternal(targetPhase);
    }

    private disposeInternal(finalPhase: LifecyclePhase): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.phase = finalPhase;

        try {
            this.cts.cancel();
        } catch {
            // Ignore
        }

        // Dispose partially or fully initialized services in reverse (LIFO) order
        while (this.ownedDisposables.length > 0) {
            safeDispose(this.ownedDisposables.pop());
        }

        safeDispose(this.cts);
    }
}
