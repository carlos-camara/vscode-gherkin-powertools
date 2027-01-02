import * as vscode from 'vscode';
import { logger } from './logger';
import { TypedWorkspaceEventBus, WorkspaceEventType } from './eventBus';

const IMPACT_REFRESH_EVENT_TYPES: ReadonlySet<WorkspaceEventType> = new Set([
    'featureFileCreated',
    'featureFileChanged',
    'featureFileDeleted',
    'stepFileCreated',
    'stepDefinitionsUpdated',
    'stepFileDeleted',
    'filesCreated',
    'filesRenamed',
    'filesDeleted'
]);

type CapabilityState = 'pending' | 'running' | 'ready' | 'failed' | 'cancelled';
type CapabilityCriticality = 'essential' | 'optional' | 'dependent';
export type BootstrapHealth = 'pending' | 'healthy' | 'degraded' | 'failed' | 'cancelled';

export interface CapabilityStatus {
    id: string;
    criticality: CapabilityCriticality;
    state: CapabilityState;
    error?: string;
    retryCount: number;
}

export interface BootstrapHealthSummary {
    state: 'idle' | 'waiting' | 'running' | 'finished' | 'disposed';
    health: BootstrapHealth;
    isDegraded: boolean;
    failedEssential: CapabilityStatus[];
    failedOptional: CapabilityStatus[];
    failedDependent: CapabilityStatus[];
    cancelled: CapabilityStatus[];
}

export interface DeferredBootstrapOptions {
    /** Optional parent cancellation token linked from ExtensionLifecycle. */
    cancellationToken?: vscode.CancellationToken;
    /** Invoked once when bootstrap finishes with one or more failed essential capabilities. */
    onEssentialFailure?: (failures: CapabilityStatus[]) => void;
    /** Invoked once when bootstrap finishes in a degraded state (optional/dependent failures). */
    onDegraded?: (summary: BootstrapHealthSummary) => void;
    /** Invoked when a retry recovers previously failed capabilities. */
    onRecovered?: (summary: BootstrapHealthSummary) => void;
}

export interface BootstrapComponents {
    symbolCache: { ensureInitialized: (token?: vscode.CancellationToken) => Promise<void> };
    featureCache: { ensureInitialized: (token?: vscode.CancellationToken) => Promise<void> };
    workspaceGraph: { initialize: (token?: vscode.CancellationToken) => Promise<void> };
    impactCodeLensProvider: { refresh: () => void };
    eventBus: TypedWorkspaceEventBus;
    discoveryService: { setupWatchers: () => vscode.Disposable[] };
    featureDiscoveryService: { setupWatchers: () => vscode.Disposable[] };
    pytestBddDiscovery?: { setupWatchers: () => vscode.Disposable[] };
}

function safeDisposeItem(item: vscode.Disposable | undefined | null): void {
    if (!item || typeof item.dispose !== 'function') {
        return;
    }
    try {
        item.dispose();
    } catch (err: any) {
        logger.debug(`DeferredBootstrap: Suppressed error disposing resource: ${err?.message || String(err)}`);
    }
}

/**
 * Cancellable sleep helper that immediately clears its timer when `token` is cancelled,
 * preventing leaked Node timers during deactivation.
 */
function cancellableDelay(ms: number, token: vscode.CancellationToken): Promise<void> {
    if (token.isCancellationRequested || ms <= 0) {
        return Promise.resolve();
    }
    return new Promise<void>(resolve => {
        let settled = false;
        let cancelSub: vscode.Disposable | undefined;
        const finish = () => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            safeDisposeItem(cancelSub);
            resolve();
        };
        const timer = setTimeout(finish, ms);
        cancelSub = token.onCancellationRequested(finish);
    });
}

export class DeferredBootstrap implements vscode.Disposable {
    private timeoutHandle?: NodeJS.Timeout;
    private cts?: vscode.CancellationTokenSource;
    private parentCancelSub?: vscode.Disposable;
    private subscriptions: vscode.Disposable[] = [];
    private readonly stateEmitter = new vscode.EventEmitter<BootstrapHealthSummary>();
    private completionPromise?: Promise<void>;
    private resolveCompletion?: () => void;
    private retryInFlight?: Promise<BootstrapHealthSummary>;
    public state: 'idle' | 'waiting' | 'running' | 'finished' | 'disposed' = 'idle';

    /** Fires whenever bootstrap phase or any capability status transitions. */
    public readonly onDidChangeState: vscode.Event<BootstrapHealthSummary> = this.stateEmitter.event;

    private capabilities: Map<string, CapabilityStatus> = new Map([
        ['watchers', { id: 'watchers', criticality: 'essential', state: 'pending', retryCount: 0 }],
        ['eventBusListeners', { id: 'eventBusListeners', criticality: 'essential', state: 'pending', retryCount: 0 }],
        ['symbolCache', { id: 'symbolCache', criticality: 'essential', state: 'pending', retryCount: 0 }],
        ['workspaceGraph', { id: 'workspaceGraph', criticality: 'dependent', state: 'pending', retryCount: 0 }],
        ['featureCache', { id: 'featureCache', criticality: 'optional', state: 'pending', retryCount: 0 }],
        ['impactCodeLens', { id: 'impactCodeLens', criticality: 'dependent', state: 'pending', retryCount: 0 }]
    ]);

    constructor(
        private components: BootstrapComponents,
        private delayMs: number = 2000,
        private options: DeferredBootstrapOptions = {}
    ) {}

    public start(): void {
        if (this.state !== 'idle') {
            logger.debug('DeferredBootstrap: start() called but state is already ' + this.state);
            return;
        }

        if (this.options.cancellationToken?.isCancellationRequested) {
            this.dispose();
            return;
        }

        this.state = 'waiting';
        this.cts = new vscode.CancellationTokenSource();
        const token = this.cts.token;
        this.notifyStateChange();

        if (this.options.cancellationToken) {
            this.parentCancelSub = this.options.cancellationToken.onCancellationRequested(() => {
                this.dispose();
            });
        }

        this.completionPromise = new Promise<void>(resolve => {
            this.resolveCompletion = resolve;
        });

        this.timeoutHandle = setTimeout(() => {
            this.timeoutHandle = undefined;
            void this.executeInitialization(token).catch(err => {
                logger.error(`DeferredBootstrap: Unexpected initialization error: ${err?.message || String(err)}`);
            }).finally(() => {
                this.resolveCompletion?.();
                this.resolveCompletion = undefined;
            });
        }, this.delayMs);
    }

    /**
     * Resolves once the bootstrap run has finished, failed, or been cancelled/disposed.
     */
    public whenFinished(): Promise<void> {
        return this.completionPromise ?? Promise.resolve();
    }

    /**
     * Returns `true` only when initialization has finished and one or more
     * capabilities failed and can be safely retried.
     */
    public canRetry(): boolean {
        if (this.state !== 'finished' || this.retryInFlight) {
            return false;
        }
        if (this.options.cancellationToken?.isCancellationRequested) {
            return false;
        }
        for (const cap of this.capabilities.values()) {
            if (cap.state === 'failed') {
                return true;
            }
        }
        return false;
    }

    /**
     * Safely retries only failed capabilities while honoring dependency order
     * and cancellation. Returns the current summary unchanged if retry is not
     * supported in the current state.
     */
    public async retryFailedCapabilities(): Promise<BootstrapHealthSummary> {
        if (this.retryInFlight) {
            return this.retryInFlight;
        }
        if (!this.canRetry()) {
            return this.getHealthSummary();
        }

        const runRetry = async (): Promise<BootstrapHealthSummary> => {
            if (!this.cts || this.cts.token.isCancellationRequested) {
                safeDisposeItem(this.cts);
                this.cts = new vscode.CancellationTokenSource();
            }
            const token = this.cts.token;
            if (this.isInactive(token)) {
                return this.getHealthSummary();
            }

            this.state = 'running';
            this.notifyStateChange();

            if (this.capabilities.get('watchers')?.state === 'failed') {
                this.initWatchers(token);
            }
            if (this.capabilities.get('eventBusListeners')?.state === 'failed') {
                this.initEventBusListeners(token);
            }

            if (this.isInactive(token)) {
                this.cleanup();
                return this.getHealthSummary();
            }

            const tasks: Promise<unknown>[] = [];

            const symbolState = this.capabilities.get('symbolCache')?.state;
            const graphState = this.capabilities.get('workspaceGraph')?.state;
            const impactState = this.capabilities.get('impactCodeLens')?.state;

            if (symbolState === 'failed') {
                tasks.push(
                    this.runWithRetry('symbolCache', () => this.components.symbolCache.ensureInitialized(token), token)
                        .then(success => {
                            if (success && !this.isInactive(token)) {
                                return this.runWithRetry('workspaceGraph', () => this.components.workspaceGraph.initialize(token), token)
                                    .then(graphSuccess => {
                                        if (graphSuccess && !this.isInactive(token)) {
                                            this.initImpactCodeLens(token);
                                        } else {
                                            this.markCancelledOrFailed('impactCodeLens', token, 'Dependency workspaceGraph failed');
                                        }
                                    });
                            }
                            this.markCancelledOrFailed('workspaceGraph', token, 'Dependency symbolCache failed');
                            this.markCancelledOrFailed('impactCodeLens', token, 'Dependency workspaceGraph failed');
                            return undefined;
                        })
                );
            } else if (symbolState === 'ready' && graphState === 'failed') {
                tasks.push(
                    this.runWithRetry('workspaceGraph', () => this.components.workspaceGraph.initialize(token), token)
                        .then(graphSuccess => {
                            if (graphSuccess && !this.isInactive(token)) {
                                this.initImpactCodeLens(token);
                            } else {
                                this.markCancelledOrFailed('impactCodeLens', token, 'Dependency workspaceGraph failed');
                            }
                        })
                );
            } else if (symbolState === 'ready' && graphState === 'ready' && impactState === 'failed') {
                this.initImpactCodeLens(token);
            }

            if (this.capabilities.get('featureCache')?.state === 'failed') {
                tasks.push(
                    this.runWithRetry('featureCache', () => this.components.featureCache.ensureInitialized(token), token)
                );
            }

            await Promise.allSettled(tasks);

            if (this.isInactive(token)) {
                this.cleanup();
                return this.getHealthSummary();
            }

            this.state = 'finished';
            const summary = this.getHealthSummary();
            this.notifyStateChange();

            if (summary.failedEssential.length > 0) {
                try {
                    this.options.onEssentialFailure?.(summary.failedEssential);
                } catch (err: any) {
                    logger.debug(`DeferredBootstrap: onEssentialFailure callback error: ${err?.message || String(err)}`);
                }
            } else if (summary.isDegraded) {
                try {
                    this.options.onDegraded?.(summary);
                } catch (err: any) {
                    logger.debug(`DeferredBootstrap: onDegraded callback error: ${err?.message || String(err)}`);
                }
            }

            try {
                this.options.onRecovered?.(summary);
            } catch (err: any) {
                logger.debug(`DeferredBootstrap: onRecovered callback error: ${err?.message || String(err)}`);
            }

            return summary;
        };

        this.retryInFlight = runRetry().finally(() => {
            this.retryInFlight = undefined;
        });
        return this.retryInFlight;
    }

    private notifyStateChange(): void {
        try {
            this.stateEmitter.fire(this.getHealthSummary());
        } catch (err: any) {
            logger.debug(`DeferredBootstrap: state listener error: ${err?.message || String(err)}`);
        }
    }

    private isInactive(token: vscode.CancellationToken): boolean {
        return this.state === 'disposed' || token.isCancellationRequested;
    }

    /**
     * Registers a disposable only if bootstrap is still active; otherwise disposes
     * it immediately to prevent late listeners/watchers after deactivation.
     */
    private registerSubscription(disposable: vscode.Disposable | undefined | null, token: vscode.CancellationToken): boolean {
        if (!disposable) {
            return false;
        }
        if (this.isInactive(token)) {
            safeDisposeItem(disposable);
            return false;
        }
        this.subscriptions.push(disposable);
        return true;
    }

    private async executeInitialization(token: vscode.CancellationToken): Promise<void> {
        if (this.isInactive(token)) {
            return;
        }
        this.state = 'running';
        this.notifyStateChange();
        logger.debug('DeferredBootstrap: Starting lazy initialization of services');

        // Wire up synchronous/essential watchers immediately
        this.initWatchers(token);
        this.initEventBusListeners(token);

        if (this.isInactive(token)) {
            this.cleanup();
            return;
        }

        // Start asynchronous initializations concurrently but safely isolated
        const initTasks = [
            this.runWithRetry('symbolCache', () => this.components.symbolCache.ensureInitialized(token), token)
                .then(success => {
                    if (success && !this.isInactive(token)) {
                        return this.runWithRetry('workspaceGraph', () => this.components.workspaceGraph.initialize(token), token)
                            .then(graphSuccess => {
                                if (graphSuccess && !this.isInactive(token)) {
                                    this.initImpactCodeLens(token);
                                } else {
                                    this.markCancelledOrFailed('impactCodeLens', token, 'Dependency workspaceGraph failed');
                                }
                            });
                    } else {
                        this.markCancelledOrFailed('workspaceGraph', token, 'Dependency symbolCache failed');
                        this.markCancelledOrFailed('impactCodeLens', token, 'Dependency workspaceGraph failed');
                    }
                }),
            this.runWithRetry('featureCache', () => this.components.featureCache.ensureInitialized(token), token)
        ];

        await Promise.allSettled(initTasks);

        if (this.isInactive(token)) {
            this.cleanup();
            logger.debug('DeferredBootstrap: Cancelled during initialization wait');
            return;
        }

        this.state = 'finished';
        const summary = this.getHealthSummary();
        this.notifyStateChange();

        if (summary.failedEssential.length > 0) {
            logger.error(
                `DeferredBootstrap: Completed with ${summary.failedEssential.length} essential failure(s): ${summary.failedEssential.map(c => c.id).join(', ')}`
            );
            try {
                this.options.onEssentialFailure?.(summary.failedEssential);
            } catch (err: any) {
                logger.debug(`DeferredBootstrap: onEssentialFailure callback error: ${err?.message || String(err)}`);
            }
        } else if (summary.isDegraded) {
            logger.warn(
                `DeferredBootstrap: Completed in degraded state (${[...summary.failedOptional, ...summary.failedDependent].map(c => c.id).join(', ')})`
            );
            try {
                this.options.onDegraded?.(summary);
            } catch (err: any) {
                logger.debug(`DeferredBootstrap: onDegraded callback error: ${err?.message || String(err)}`);
            }
        } else {
            logger.debug('DeferredBootstrap: Initialization completed');
        }
    }

    private markCancelledOrFailed(id: string, token: vscode.CancellationToken, reason: string) {
        const cap = this.capabilities.get(id);
        if (cap && (cap.state === 'pending' || cap.state === 'running')) {
            cap.state = this.isInactive(token) ? 'cancelled' : 'failed';
            cap.error = reason;
            this.notifyStateChange();
        }
    }

    private initWatchers(token: vscode.CancellationToken) {
        if (this.isInactive(token)) {
            this.markCancelledOrFailed('watchers', token, 'Cancelled');
            return;
        }
        const cap = this.capabilities.get('watchers')!;
        cap.state = 'running';
        try {
            const serviceWatchers = this.components.discoveryService.setupWatchers() || [];
            for (const w of serviceWatchers) {
                this.registerSubscription(w, token);
            }

            if (this.isInactive(token)) {
                cap.state = 'cancelled';
                return;
            }

            const featureWatchers = this.components.featureDiscoveryService.setupWatchers() || [];
            for (const w of featureWatchers) {
                this.registerSubscription(w, token);
            }

            if (this.isInactive(token)) {
                cap.state = 'cancelled';
                return;
            }

            if (this.components.pytestBddDiscovery) {
                const pytestWatchers = this.components.pytestBddDiscovery.setupWatchers() || [];
                for (const w of pytestWatchers) {
                    this.registerSubscription(w, token);
                }
            }

            if (!this.isInactive(token)) {
                cap.state = 'ready';
                cap.error = undefined;
            } else {
                cap.state = 'cancelled';
            }
            this.notifyStateChange();
        } catch (e: any) {
            if (this.isInactive(token)) {
                cap.state = 'cancelled';
                this.notifyStateChange();
                return;
            }
            cap.state = 'failed';
            cap.error = e?.message || String(e);
            logger.error(`DeferredBootstrap: Watchers failed: ${cap.error}`);
            this.notifyStateChange();
        }
    }

    private initEventBusListeners(token: vscode.CancellationToken) {
        if (this.isInactive(token)) {
            this.markCancelledOrFailed('eventBusListeners', token, 'Cancelled');
            return;
        }
        const cap = this.capabilities.get('eventBusListeners')!;
        cap.state = 'running';
        try {
            const listener = this.components.eventBus.onEvent(e => {
                if (this.isInactive(token)) {
                    return;
                }
                if (IMPACT_REFRESH_EVENT_TYPES.has(e.type)) {
                    this.components.impactCodeLensProvider.refresh();
                }
            });
            const registered = this.registerSubscription(listener, token);
            if (registered && !this.isInactive(token)) {
                cap.state = 'ready';
                cap.error = undefined;
            } else {
                cap.state = 'cancelled';
            }
            this.notifyStateChange();
        } catch (e: any) {
            if (this.isInactive(token)) {
                cap.state = 'cancelled';
                this.notifyStateChange();
                return;
            }
            cap.state = 'failed';
            cap.error = e?.message || String(e);
            logger.error(`DeferredBootstrap: Event bus listeners failed: ${cap.error}`);
            this.notifyStateChange();
        }
    }

    private initImpactCodeLens(token: vscode.CancellationToken) {
        if (this.isInactive(token)) {
            this.markCancelledOrFailed('impactCodeLens', token, 'Cancelled');
            return;
        }
        const cap = this.capabilities.get('impactCodeLens')!;
        cap.state = 'running';
        try {
            this.components.impactCodeLensProvider.refresh();
            if (!this.isInactive(token)) {
                cap.state = 'ready';
                cap.error = undefined;
            } else {
                cap.state = 'cancelled';
            }
            this.notifyStateChange();
        } catch (e: any) {
            if (this.isInactive(token)) {
                cap.state = 'cancelled';
                this.notifyStateChange();
                return;
            }
            cap.state = 'failed';
            cap.error = e?.message || String(e);
            logger.error(`DeferredBootstrap: Impact CodeLens failed: ${cap.error}`);
            this.notifyStateChange();
        }
    }

    private async runWithRetry(id: string, task: () => Promise<void>, token: vscode.CancellationToken, maxRetries = 3): Promise<boolean> {
        const cap = this.capabilities.get(id)!;

        for (let attempt = 1; attempt <= maxRetries; attempt++) {
            if (this.isInactive(token)) {
                cap.state = 'cancelled';
                return false;
            }

            cap.state = 'running';
            cap.retryCount = attempt - 1;
            this.notifyStateChange();

            try {
                await task();

                if (this.isInactive(token)) {
                    cap.state = 'cancelled';
                    this.notifyStateChange();
                    return false;
                }

                cap.state = 'ready';
                cap.error = undefined;
                this.notifyStateChange();
                return true;
            } catch (e: any) {
                if (this.isInactive(token)) {
                    cap.state = 'cancelled';
                    this.notifyStateChange();
                    return false;
                }

                cap.error = e?.message || String(e);
                logger.debug(`DeferredBootstrap: ${id} failed (attempt ${attempt}/${maxRetries}): ${cap.error}`);

                if (attempt < maxRetries && !this.isInactive(token)) {
                    const delay = Math.pow(2, attempt) * 10;
                    await cancellableDelay(delay, token);
                } else {
                    if (!this.isInactive(token)) {
                        cap.state = 'failed';
                        logger.error(`DeferredBootstrap: ${id} permanently failed after ${maxRetries} attempts.`);
                    } else {
                        cap.state = 'cancelled';
                    }
                    this.notifyStateChange();
                    return false;
                }
            }
        }
        return false;
    }

    private cleanup(): void {
        while (this.subscriptions.length > 0) {
            safeDisposeItem(this.subscriptions.pop());
        }
    }

    public dispose(): void {
        if (this.state === 'disposed') {
            return;
        }
        this.state = 'disposed';

        if (this.timeoutHandle) {
            clearTimeout(this.timeoutHandle);
            this.timeoutHandle = undefined;
        }

        safeDisposeItem(this.parentCancelSub);
        this.parentCancelSub = undefined;

        if (this.cts) {
            try {
                this.cts.cancel();
            } catch {
                // Ignore
            }
            safeDisposeItem(this.cts);
            this.cts = undefined;
        }

        this.cleanup();

        // Mark remaining capabilities as cancelled
        for (const cap of this.capabilities.values()) {
            if (cap.state === 'pending' || cap.state === 'running') {
                cap.state = 'cancelled';
            }
        }

        this.notifyStateChange();
        safeDisposeItem(this.stateEmitter);

        this.resolveCompletion?.();
        this.resolveCompletion = undefined;

        logger.debug('DeferredBootstrap: Disposed gracefully');
    }

    public getDiagnostics(): CapabilityStatus[] {
        return Array.from(this.capabilities.values()).map(cap => ({ ...cap }));
    }

    public isDegraded(): boolean {
        return this.getHealthSummary().isDegraded;
    }

    public getHealthSummary(): BootstrapHealthSummary {
        const all = this.getDiagnostics();
        const failedEssential = all.filter(c => c.state === 'failed' && c.criticality === 'essential');
        const failedOptional = all.filter(c => c.state === 'failed' && c.criticality === 'optional');
        const failedDependent = all.filter(c => c.state === 'failed' && c.criticality === 'dependent');
        const cancelled = all.filter(c => c.state === 'cancelled');

        let health: BootstrapHealth;
        if (this.state === 'disposed' || (cancelled.length > 0 && failedEssential.length === 0 && failedOptional.length === 0 && failedDependent.length === 0)) {
            health = 'cancelled';
        } else if (failedEssential.length > 0) {
            health = 'failed';
        } else if (failedOptional.length > 0 || failedDependent.length > 0) {
            health = 'degraded';
        } else if (this.state === 'finished' && all.every(c => c.state === 'ready')) {
            health = 'healthy';
        } else {
            health = 'pending';
        }

        return {
            state: this.state,
            health,
            isDegraded: health === 'degraded' || health === 'failed',
            failedEssential,
            failedOptional,
            failedDependent,
            cancelled
        };
    }
}
