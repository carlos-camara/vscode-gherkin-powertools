import * as vscode from 'vscode';
import { logger } from './logger';

/**
 * Canonical map of every internal workspace event name to its strictly typed payload.
 * All event unions, publisher signatures, and typed subscribers derive directly from this map.
 */
export interface WorkspaceEventMap {
    featureFileCreated: { uri: vscode.Uri };
    featureFileChanged: { uri: vscode.Uri };
    featureFileDeleted: { uri: vscode.Uri };
    stepFileCreated: { uri: vscode.Uri };
    stepFileChanged: { uri: vscode.Uri };
    stepFileDeleted: { uri: vscode.Uri };
    filesCreated: { files: ReadonlyArray<vscode.Uri>; hasStepFiles: boolean };
    filesRenamed: { files: ReadonlyArray<{ readonly oldUri: vscode.Uri; readonly newUri: vscode.Uri }> };
    filesDeleted: { files: ReadonlyArray<vscode.Uri> };
    stepDefinitionsUpdated: { uri: vscode.Uri };
    stepDiscoveryConfigChanged: { folder?: vscode.WorkspaceFolder };
    featureDiscoveryConfigChanged: { folder?: vscode.WorkspaceFolder };
    diagnosticsConfigChanged: { folder?: vscode.WorkspaceFolder };
    formattingConfigChanged: { folder?: vscode.WorkspaceFolder };
    executionConfigChanged: { folder?: vscode.WorkspaceFolder };
    pytestBddScopeInvalidated: {
        folder?: vscode.WorkspaceFolder;
        projectRootCanonicalUri: string;
        reason: string;
        scope: 'feature' | 'module_bindings' | 'fixture_subtree' | 'project';
        invalidatedFeatureUris: readonly string[];
        invalidatedModuleUris: readonly string[];
        invalidatedConftestUris: readonly string[];
    };
    suppressionsChanged: { folder?: vscode.WorkspaceFolder };
    textDocumentChanged: { event: vscode.TextDocumentChangeEvent };
    textDocumentOpened: { document: vscode.TextDocument };
    textDocumentClosed: { document: vscode.TextDocument };
    activeEditorChanged: { editor: vscode.TextEditor | undefined };
}

export type WorkspaceEventType = keyof WorkspaceEventMap;

/**
 * Represents a discrete event occurring within the VS Code workspace environment.
 * Services should subscribe to the Event Bus to receive these instead of creating
 * their own file system watchers or VS Code event listeners.
 */
export type WorkspaceEvent = {
    [K in WorkspaceEventType]: { type: K } & WorkspaceEventMap[K];
}[WorkspaceEventType];

export type WorkspaceEventOf<K extends WorkspaceEventType> = Extract<WorkspaceEvent, { type: K }>;

export type WorkspaceEventHandler<T extends WorkspaceEvent = WorkspaceEvent> = (event: T) => void;

/**
 * Strictly typed contract shared by `WorkspaceEventBus`, `DeferredBootstrap`,
 * and test doubles without relying on `any` payloads.
 */
export interface TypedWorkspaceEventBus {
    readonly onEvent: vscode.Event<WorkspaceEvent>;
    publish(event: WorkspaceEvent): void;
    onEventType?<K extends WorkspaceEventType>(
        type: K,
        listener: WorkspaceEventHandler<WorkspaceEventOf<K>>,
        thisArgs?: unknown,
        disposables?: vscode.Disposable[]
    ): vscode.Disposable;
}

interface SubscriptionRecord {
    readonly id: symbol;
    readonly handler: (event: WorkspaceEvent) => void;
    readonly thisArgs: unknown;
    readonly eventType?: WorkspaceEventType;
}

const NOOP_DISPOSABLE: vscode.Disposable = Object.freeze({ dispose: () => {} });

/**
 * A centralized, strictly typed internal message broker for the extension.
 * Decouples file watchers and generic VS Code workspace events from specific
 * domain services (like the Linter, Cache, Graph, or Test Controller) while
 * enforcing:
 * - Compile-time event payload verification via `WorkspaceEventMap`
 * - Duplicate-delivery protection with independent idempotent unsubscribe tokens
 * - Snapshot iteration and per-listener error isolation
 * - Zero late subscriptions or deliveries after disposal
 */
export class WorkspaceEventBus implements TypedWorkspaceEventBus, vscode.Disposable {
    private readonly subscriptions = new Map<symbol, SubscriptionRecord>();
    private disposed = false;

    public get isDisposed(): boolean {
        return this.disposed;
    }

    public get listenerCount(): number {
        return this.subscriptions.size;
    }

    public readonly onEvent: vscode.Event<WorkspaceEvent> = (
        listener: (e: WorkspaceEvent) => unknown,
        thisArgs?: unknown,
        disposables?: vscode.Disposable[]
    ): vscode.Disposable => {
        return this.addSubscription(listener as (event: WorkspaceEvent) => void, thisArgs, undefined, disposables);
    };

    /**
     * Subscribes to a single event type with exact payload narrowing from `WorkspaceEventMap`.
     */
    public onEventType<K extends WorkspaceEventType>(
        type: K,
        listener: WorkspaceEventHandler<WorkspaceEventOf<K>>,
        thisArgs?: unknown,
        disposables?: vscode.Disposable[]
    ): vscode.Disposable {
        return this.addSubscription(
            listener as (event: WorkspaceEvent) => void,
            thisArgs,
            type,
            disposables
        );
    }

    private addSubscription(
        handler: (event: WorkspaceEvent) => void,
        thisArgs: unknown,
        eventType: WorkspaceEventType | undefined,
        disposables?: vscode.Disposable[]
    ): vscode.Disposable {
        if (this.disposed || typeof handler !== 'function') {
            return NOOP_DISPOSABLE;
        }

        const id = Symbol('WorkspaceEventBus.subscription');
        this.subscriptions.set(id, { id, handler, thisArgs, eventType });

        let unsubscribed = false;
        const disposable: vscode.Disposable = {
            dispose: () => {
                if (unsubscribed) {
                    return;
                }
                unsubscribed = true;
                this.subscriptions.delete(id);
            }
        };

        if (Array.isArray(disposables)) {
            disposables.push(disposable);
        }
        return disposable;
    }

    public publish(event: WorkspaceEvent): void {
        if (this.disposed) {
            return;
        }

        const snapshot = Array.from(this.subscriptions.values());
        // Prevent duplicate delivery when the exact same handler reference was registered twice
        const invokedForEvent = new Map<(event: WorkspaceEvent) => void, Set<unknown>>();

        for (const sub of snapshot) {
            if (this.disposed) {
                return;
            }
            if (!this.subscriptions.has(sub.id)) {
                continue; // Unsubscribed by an earlier listener during this dispatch
            }
            if (sub.eventType !== undefined && sub.eventType !== event.type) {
                continue;
            }

            let seenThisArgs = invokedForEvent.get(sub.handler);
            if (!seenThisArgs) {
                seenThisArgs = new Set<unknown>();
                invokedForEvent.set(sub.handler, seenThisArgs);
            }
            if (seenThisArgs.has(sub.thisArgs)) {
                continue;
            }
            seenThisArgs.add(sub.thisArgs);

            try {
                sub.handler.call(sub.thisArgs, event);
            } catch (err) {
                logger.error(`WorkspaceEventBus: Listener error for "${event.type}":`, err);
            }
        }
    }

    public dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.subscriptions.clear();
    }
}
