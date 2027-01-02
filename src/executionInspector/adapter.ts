import * as vscode from 'vscode';
import { ConfigurationService } from '../configuration';
import { ExecutionReservation } from '../execution';
import {
    ExecutionCapabilities,
    NormalizedExecutionEvent
} from './models';
import type {
    AmbiguousFrameworkOwnership,
    ErrorFrameworkOwnership,
    FrameworkOwnershipResult,
    ResolvedFrameworkOwnership,
    UnknownFrameworkOwnership
} from '../frameworks/ownership';
import type { HistoricalExecutionIdentitySnapshot } from '../frameworks/identities';

/**
 * Framework-independent descriptor for an executable scenario or Scenario Outline
 * example row resolved from the native VS Code Test Explorer tree.
 */
export interface ExecutionScenarioDescriptor {
    id: string;
    testItemId?: string;
    featureId: string;
    featureName: string;
    featureUri?: string;
    ruleName?: string;
    scenarioId: string;
    scenarioName: string;
    exampleId?: string;
    exampleGroup?: string;
    exampleGroupIndex?: number;
    exampleGroupLine?: number;
    exampleRowIndex?: number;
    exampleLabel?: string;
    exampleRowValues?: string;
    exampleColumns?: string[];
    exampleValues?: string[];
    isOutlineExample: boolean;
    tags?: string[];
    line?: number;
    runtimeNodeId?: string;
    customParameterId?: string;
    bindingName?: string;
    executionIdentity?: HistoricalExecutionIdentitySnapshot;
}

/**
 * Framework-independent startup, stream, or process failure diagnostic reported by
 * an execution adapter during a run.
 */
export interface ExecutionDiagnostic {
    readonly kind: string;
    readonly message: string;
    readonly code?: string;
    readonly priority?: 'startup' | 'runner_environment' | 'stream' | 'output';
}

/**
 * Execution context provided by `GherkinTestController` to an `ExecutionAdapter`
 * when executing or debugging a single target (feature, scenario, or outline row).
 */
export interface ExecutionRunContext {
    readonly runId: string;
    readonly targetUri: vscode.Uri;
    readonly targetLine?: number;
    /** Optional exact collected runtime invocation IDs (e.g., pytest nodeids) for adapters that execute by exact collection IDs. */
    readonly targetNodeIds?: readonly string[];
    /** Optional enclosing project root URI for nested/monorepo layouts. */
    readonly projectRootUri?: vscode.Uri;
    readonly workspaceFolder?: vscode.WorkspaceFolder;
    readonly configService: ConfigurationService;
    readonly additionalArgs?: readonly string[];
    readonly reservation?: ExecutionReservation;
    readonly token: vscode.CancellationToken;
    /** Resolves an executable scenario descriptor for a reported line number or name. */
    readonly resolveScenario: (
        line: number | undefined,
        name: string | undefined
    ) => ExecutionScenarioDescriptor | undefined;
    /** Resolves an executable scenario descriptor by exact collection-local runtime ID without display-name guessing. */
    readonly resolveNodeId?: (runtimeNodeId: string) => ExecutionScenarioDescriptor | undefined;
    /** Emits a framework-independent normalized event consumed by both native Testing and Inspector. */
    readonly onEvent: (event: NormalizedExecutionEvent) => void;
    /** Optional batched event hook allowing adapters to deliver a poll chunk with coalesced store notifications. */
    readonly onEventBatch?: (events: readonly NormalizedExecutionEvent[]) => void;
    /** Optional live memory-pressure callback reporting active adapter/event-queue bytes into the shared global budget. */
    readonly onActiveOverheadBytes?: (bytes: number) => void;
    /** Emits raw terminal output text for the active target. */
    readonly onOutput: (text: string) => void;
    /** Reports structured startup, stream, or process failure diagnostics. */
    readonly onDiagnostic?: (diagnostic: ExecutionDiagnostic) => void;
    /** Optional hook for adapters that emit structured context snapshots upon scenario completion. */
    readonly onContextSnapshot?: (
        scenarioId: string | undefined,
        snapshot: Record<string, unknown>
    ) => void;
}

/**
 * Settlement summary returned by `ExecutionAdapter.runTarget` / `debugTarget`.
 */
export interface ExecutionTargetResult {
    /** Process exit code when applicable (`0` = normal exit, non-zero or `null` = abnormal termination). */
    readonly exitCode: number | null;
    /** Count of meaningful execution events emitted (excluding passive runner metadata). */
    readonly executionEventsEmitted: number;
    /** `true` when launch aborted before execution started (e.g., cancelled or unsupported debug launch). */
    readonly abortedBeforeStart?: boolean;
    /** Optional adapter-classified failure explanation for non-zero exits or malformed output. */
    readonly classifiedFailureMessage?: string;
    /** Optional adapter-specific explanation when `exitCode === 0` with zero execution events. */
    readonly missingEventsMessage?: string;
}

/**
 * Minimal framework-independent execution adapter contract consumed by
 * `GherkinTestController`. Concrete adapters (such as `BehaveExecutionAdapter`)
 * wrap their underlying runner and emit `NormalizedExecutionEvent`s without
 * leaking framework-specific imports or output formats into the controller or Inspector.
 */
export interface ExecutionAdapter {
    /** Canonical framework identifier shown in run metadata and Inspector views (e.g., `'Behave'`). */
    readonly id: string;
    /** Human-readable framework display name for diagnostics and warnings. */
    readonly displayName: string;
    /** Scoped framework key used for workspace-isolated execution arguments (e.g., `'behave'`). */
    readonly frameworkKey: string;
    /** Declared runtime capabilities used to gate debugging, outline row actions, and Inspector UI. */
    readonly capabilities: ExecutionCapabilities;
    /** Optional Markdown code-fence language for error callouts in native TestMessage (defaults to `'text'`). */
    readonly errorCodeFenceLanguage?: string;

    /**
     * Optional dynamic explanation when `capabilities.debugging` is currently `false`
     * because host debug prerequisites (e.g., `ms-python.debugpy`) are unavailable.
     */
    getDebugUnavailableReason?(): string | undefined;

    /**
     * Optional predicate used by `ExecutionAdapterRegistry` to match a target URI or
     * workspace root in mixed multi-root workspaces.
     */
    supportsWorkspace?(uri: vscode.Uri, workspaceFolder?: vscode.WorkspaceFolder): boolean;

    /**
     * Optional non-sensitive environment identifier for execution comparison metadata
     * (never returns secrets or raw environment variables).
     */
    resolveEnvironmentId?(uri: vscode.Uri, configService: ConfigurationService): string | undefined;

    /** Executes a single feature, scenario, or outline row target and emits normalized events. */
    runTarget(context: ExecutionRunContext): Promise<ExecutionTargetResult>;

    /**
     * Debugs a single feature, scenario, or outline row target when `capabilities.debugging` is `true`.
     * Adapters that do not support debugging omit this method and declare `capabilities.debugging = false`.
     */
    debugTarget?(context: ExecutionRunContext): Promise<ExecutionTargetResult>;
}

/**
 * Explicit ownership-aware execution adapter lookup outcome.
 * Guarantees that `pytest-bdd` or any non-Behave selection, ambiguity, unknown
 * project, or configuration error NEVER silently falls back to the default Behave adapter.
 */
export type ExecutionAdapterResolutionResult =
    | {
        readonly kind: 'resolved';
        readonly adapter: ExecutionAdapter;
        readonly ownership: ResolvedFrameworkOwnership;
    }
    | {
        readonly kind: 'unregistered_framework';
        readonly frameworkId: string;
        readonly ownership: ResolvedFrameworkOwnership;
        readonly message: string;
    }
    | {
        readonly kind: 'ambiguous';
        readonly ownership: AmbiguousFrameworkOwnership;
        readonly message: string;
    }
    | {
        readonly kind: 'unknown';
        readonly ownership: UnknownFrameworkOwnership;
        readonly message: string;
    }
    | {
        readonly kind: 'error';
        readonly ownership: ErrorFrameworkOwnership;
        readonly message: string;
    };

/**
 * Resolves the appropriate `ExecutionAdapter` for a target URI / workspace root,
 * supporting mixed multi-root workspaces while preserving a deterministic default adapter.
 */
export class ExecutionAdapterRegistry {
    private readonly adapters: ExecutionAdapter[] = [];
    private readonly fallbackAdapter: ExecutionAdapter;

    constructor(
        fallbackAdapter: ExecutionAdapter,
        initialAdapters: readonly ExecutionAdapter[] = []
    ) {
        this.fallbackAdapter = fallbackAdapter;
        for (const adapter of initialAdapters) {
            this.register(adapter);
        }
    }

    /**
     * Registers an adapter checked in registration order before the fallback adapter.
     * Returns an idempotent disposable to unregister the adapter.
     */
    public register(adapter: ExecutionAdapter): vscode.Disposable {
        if (!this.adapters.includes(adapter)) {
            this.adapters.push(adapter);
        }
        let disposed = false;
        return {
            dispose: () => {
                if (disposed) {
                    return;
                }
                disposed = true;
                const idx = this.adapters.indexOf(adapter);
                if (idx >= 0) {
                    this.adapters.splice(idx, 1);
                }
            }
        };
    }

    /**
     * Resolves the adapter responsible for executing `uri` / `workspaceFolder`.
     */
    public resolve(
        uri: vscode.Uri | undefined,
        workspaceFolder?: vscode.WorkspaceFolder
    ): ExecutionAdapter {
        if (uri) {
            const folder = workspaceFolder ?? vscode.workspace.getWorkspaceFolder(uri);
            for (const adapter of this.adapters) {
                try {
                    if (adapter.supportsWorkspace?.(uri, folder)) {
                        return adapter;
                    }
                } catch {
                    // Ignore failing predicate and continue to next registered adapter
                }
            }
        }
        return this.fallbackAdapter;
    }

    /**
     * Resolves a registered or fallback adapter by its normalized `frameworkKey`
     * (or `id`), returning `undefined` when no adapter matches.
     */
    public resolveByFrameworkKey(frameworkKey: string): ExecutionAdapter | undefined {
        const normalized = frameworkKey.trim().toLowerCase();
        if (!normalized) {
            return undefined;
        }
        for (const adapter of this.getAll()) {
            if (
                adapter.frameworkKey.trim().toLowerCase() === normalized ||
                adapter.id.trim().toLowerCase() === normalized
            ) {
                return adapter;
            }
        }
        return undefined;
    }

    /**
     * Resolves an `ExecutionAdapter` strictly from an explicit `FrameworkOwnershipResult`.
     * Never silently falls back to `fallbackAdapter` (Behave) when ownership is resolved
     * to an unregistered framework (such as `pytest-bdd` before adapter registration),
     * ambiguous, unknown, or errored.
     */
    public resolveForOwnership(
        ownership: FrameworkOwnershipResult
    ): ExecutionAdapterResolutionResult {
        if (ownership.status === 'resolved') {
            const adapter = this.resolveByFrameworkKey(ownership.frameworkId);
            if (!adapter) {
                return {
                    kind: 'unregistered_framework',
                    frameworkId: ownership.frameworkId,
                    ownership,
                    message: `Framework '${ownership.frameworkId}' owns this target, but no execution adapter is registered for it. Execution will not fall back to ${this.fallbackAdapter.displayName}.`
                };
            }
            return {
                kind: 'resolved',
                adapter,
                ownership
            };
        }

        if (ownership.status === 'ambiguous') {
            return {
                kind: 'ambiguous',
                ownership,
                message: ownership.remediation
            };
        }

        if (ownership.status === 'unknown') {
            return {
                kind: 'unknown',
                ownership,
                message: ownership.remediation
            };
        }

        return {
            kind: 'error',
            ownership,
            message: ownership.remediation
        };
    }

    /**
     * Returns registered adapters followed by the fallback adapter (deduplicated).
     */
    public getAll(): readonly ExecutionAdapter[] {
        const result: ExecutionAdapter[] = [...this.adapters];
        if (!result.includes(this.fallbackAdapter)) {
            result.push(this.fallbackAdapter);
        }
        return result;
    }

    /**
     * Idempotently disposes any registered or fallback adapters that expose a `dispose()` method.
     */
    public dispose(): void {
        for (const adapter of this.getAll()) {
            const disposable = adapter as ExecutionAdapter & { dispose?: () => void };
            if (typeof disposable.dispose === 'function') {
                try {
                    disposable.dispose();
                } catch {
                    // Ignore best-effort adapter cleanup errors during shutdown
                }
            }
        }
    }
}
