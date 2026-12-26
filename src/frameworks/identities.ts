import {
    CanonicalUriOptions,
    canonicalizeResourceUri
} from '../utils/uriCanonicalizer';

/**
 * Pure, framework-independent identity model separating:
 * 1. Feature Scenario identity (`FeatureScenarioIdentity`)
 * 2. Examples block & row identity (`ExampleRowIdentity`) — anchored to source block/row ordinals, never values alone
 * 3. Framework / code binding identity (`FrameworkBindingIdentity`)
 * 4. Collection-local runtime invocation / nodeid identity (`CollectionNodeIdentity`)
 * 5. Cross-run logical test case identity (`LogicalCaseIdentity`)
 * 6. Execution attempt identity (`ExecutionAttemptIdentity`) & deeply frozen historical metadata (`HistoricalExecutionIdentitySnapshot`)
 *
 * Intentionally free of `vscode`, Python, Behave, and pytest runtime imports.
 */

export const IDENTITY_SCHEMA_VERSION = 'id:v1' as const;

export type FrameworkBindingKind =
    | 'implicit_feature'
    | 'scenario_decorator'
    | 'scenarios_bulk'
    | 'custom';

export interface FeatureScenarioIdentityInput {
    readonly featureUri: string;
    readonly scenarioName: string;
    /** 0-based ordinal among scenarios sharing the same `(ruleName, ruleOrdinal, scenarioName)` in this feature. */
    readonly scenarioOrdinal?: number;
    readonly ruleName?: string;
    /** 0-based ordinal among rules sharing the same `ruleName` in this feature. */
    readonly ruleOrdinal?: number;
    readonly isOutline?: boolean;
    /** Informational 1-based source line snapshot (intentionally excluded from canonical `id`). */
    readonly sourceLine?: number;
}

export interface FeatureScenarioIdentity {
    readonly id: string;
    readonly featureCanonicalUri: string;
    readonly ruleName?: string;
    readonly ruleOrdinal: number;
    readonly scenarioName: string;
    readonly scenarioOrdinal: number;
    readonly isOutline: boolean;
    readonly sourceLine?: number;
}

export interface ExampleRowIdentityInput {
    readonly scenario: FeatureScenarioIdentity;
    /** 0-based `Examples:` block index within the Scenario Outline (required; never inferred from values). */
    readonly blockIndex: number;
    /** 0-based row index within the `Examples:` block (required; preserves duplicate row values). */
    readonly rowIndex: number;
    readonly blockName?: string;
    readonly columns?: readonly string[];
    readonly values?: readonly string[];
    readonly blockLine?: number;
    readonly rowLine?: number;
}

export interface ExampleRowIdentity {
    readonly id: string;
    readonly blockId: string;
    readonly scenarioId: string;
    readonly blockIndex: number;
    readonly blockName?: string;
    readonly rowIndex: number;
    readonly columns?: readonly string[];
    readonly values?: readonly string[];
    readonly blockLine?: number;
    readonly rowLine?: number;
}

export interface FrameworkBindingIdentityInput {
    readonly frameworkId: string;
    readonly bindingKind: FrameworkBindingKind;
    readonly bindingSourceUri?: string;
    readonly symbolName?: string;
    /** 0-based ordinal disambiguating multiple bindings with the same `(bindingSourceUri, symbolName)`. */
    readonly bindingOrdinal?: number;
    readonly sourceLine?: number;
}

export interface FrameworkBindingIdentity {
    readonly id: string;
    readonly frameworkId: string;
    readonly bindingKind: FrameworkBindingKind;
    readonly bindingSourceCanonicalUri?: string;
    readonly symbolName?: string;
    readonly bindingOrdinal: number;
    readonly sourceLine?: number;
}

export interface CollectionNodeIdentityInput {
    /** Identifier of the specific collection pass or run (enforces collection-local scope). */
    readonly collectionId: string;
    readonly projectRootUri: string;
    readonly frameworkId: string;
    /** Exact raw runner invocation identifier (e.g. pytest `nodeid`). */
    readonly runtimeNodeId: string;
    /** Optional custom parameter ID declared by the runner (e.g. `@pytest.mark.parametrize(..., ids=[...])`). */
    readonly customParameterId?: string;
    /** Optional 0-based variant index when fixture parametrization expands one logical row into multiple invocations. */
    readonly parameterVariantIndex?: number;
}

/**
 * Collection-local runtime invocation identity (such as a pytest `nodeid`).
 * Intentionally separated from `LogicalCaseIdentity` because runtime nodeids
 * can change across collection passes, custom parameter IDs, or runner flags.
 */
export interface CollectionNodeIdentity {
    readonly id: string;
    readonly collectionId: string;
    readonly projectRootCanonicalUri: string;
    readonly frameworkId: string;
    readonly runtimeNodeId: string;
    readonly customParameterId?: string;
    readonly parameterVariantIndex?: number;
}

export interface LogicalCaseIdentityInput {
    readonly projectRootUri: string;
    readonly frameworkId: string;
    readonly scenario: FeatureScenarioIdentity;
    readonly example?: ExampleRowIdentity;
    readonly binding?: FrameworkBindingIdentity;
    /**
     * Explicit parameter variant identifier (for example pytest fixture parametrization IDs)
     * kept separate from Gherkin `Examples:` cell values.
     */
    readonly customParameterId?: string;
    readonly parameterVariantIndex?: number;
}

/**
 * Canonical cross-run logical test case identity.
 * Combines `(projectRoot, framework, featureScenario, exampleBlockRow, binding, parameterVariant)`
 * while excluding volatile line numbers, display labels, collection-local nodeids, and attempt numbers.
 */
export interface LogicalCaseIdentity {
    readonly id: string;
    readonly projectRootCanonicalUri: string;
    readonly frameworkId: string;
    readonly scenario: FeatureScenarioIdentity;
    readonly example?: ExampleRowIdentity;
    readonly binding?: FrameworkBindingIdentity;
    readonly customParameterId?: string;
    readonly parameterVariantIndex?: number;
}

export interface ExecutionAttemptIdentityInput {
    readonly runId: string;
    readonly logicalCaseId: string;
    /** 1-based attempt number within `runId` (defaults to `1`). */
    readonly attemptNumber?: number;
    readonly collectionNode?: CollectionNodeIdentity;
    readonly startedAt?: number;
}

export interface ExecutionAttemptIdentity {
    readonly id: string;
    readonly runId: string;
    readonly logicalCaseId: string;
    readonly attemptNumber: number;
    readonly collectionNode?: CollectionNodeIdentity;
    readonly startedAt?: number;
}

/**
 * Deeply immutable historical execution identity metadata captured at execution time
 * so later source edits, re-collections, or cache refreshes can never alter recorded runs.
 */
export interface HistoricalExecutionIdentitySnapshot {
    readonly version: typeof IDENTITY_SCHEMA_VERSION;
    readonly projectRootCanonicalUri: string;
    readonly frameworkId: string;
    readonly logicalCaseId: string;
    readonly scenario: FeatureScenarioIdentity;
    readonly example?: ExampleRowIdentity;
    readonly binding?: FrameworkBindingIdentity;
    readonly customParameterId?: string;
    readonly parameterVariantIndex?: number;
    readonly collectionNode?: CollectionNodeIdentity;
    readonly attempt: ExecutionAttemptIdentity;
    readonly displayTitle?: string;
    readonly sourceContentHash?: string;
    readonly capturedAt: number;
}

export type RuntimeIdentityUnresolvedCode =
    | 'MISSING_RUNTIME_ID'
    | 'COLLECTION_MISMATCH'
    | 'UNKNOWN_RUNTIME_ID';

export type RuntimeIdentityResolutionResult =
    | {
        readonly status: 'resolved';
        readonly logicalCase: LogicalCaseIdentity;
        readonly collectionNode: CollectionNodeIdentity;
    }
    | {
        readonly status: 'unresolved';
        readonly code: RuntimeIdentityUnresolvedCode;
        readonly runtimeNodeId: string;
        readonly reason: string;
    }
    | {
        readonly status: 'ambiguous';
        readonly code: 'COLLIDING_RUNTIME_ID';
        readonly runtimeNodeId: string;
        readonly candidateLogicalCaseIds: readonly string[];
        readonly reason: string;
    };

function normalizeNonNegativeInt(value: number | undefined, fieldName: string, defaultValue?: number): number {
    if (value === undefined) {
        if (defaultValue !== undefined) {
            return defaultValue;
        }
        throw new Error(`${fieldName} must be a non-negative integer.`);
    }
    if (!Number.isInteger(value) || value < 0) {
        throw new Error(`${fieldName} must be a non-negative integer, got ${value}.`);
    }
    return value;
}

function normalizePositiveInt(value: number | undefined, fieldName: string, defaultValue?: number): number {
    if (value === undefined) {
        if (defaultValue !== undefined) {
            return defaultValue;
        }
        throw new Error(`${fieldName} must be a positive integer.`);
    }
    if (!Number.isInteger(value) || value < 1) {
        throw new Error(`${fieldName} must be a positive integer, got ${value}.`);
    }
    return value;
}

function normalizeFrameworkId(frameworkId: string): string {
    const trimmed = String(frameworkId ?? '').trim().toLowerCase();
    if (!trimmed) {
        throw new Error('frameworkId must be a non-empty string.');
    }
    return trimmed;
}

function normalizeRequiredCanonicalUri(rawUri: string, fieldName: string, uriOptions?: CanonicalUriOptions): string {
    const canonical = canonicalizeResourceUri(rawUri, uriOptions);
    if (!canonical) {
        throw new Error(`${fieldName} must be a non-empty URI or path.`);
    }
    return canonical;
}

/**
 * Creates an immutable `FeatureScenarioIdentity` anchored to canonical feature URI
 * and `(ruleName, ruleOrdinal, scenarioName, scenarioOrdinal)`.
 * Volatile line numbers are preserved as informational metadata and excluded from `id`.
 */
export function createFeatureScenarioIdentity(
    input: FeatureScenarioIdentityInput,
    uriOptions?: CanonicalUriOptions
): FeatureScenarioIdentity {
    const featureCanonicalUri = normalizeRequiredCanonicalUri(input.featureUri, 'featureUri', uriOptions);
    const ruleName = input.ruleName?.trim() || undefined;
    const ruleOrdinal = normalizeNonNegativeInt(input.ruleOrdinal, 'ruleOrdinal', 0);
    const scenarioName = String(input.scenarioName ?? '').trim();
    const scenarioOrdinal = normalizeNonNegativeInt(input.scenarioOrdinal, 'scenarioOrdinal', 0);
    const isOutline = Boolean(input.isOutline);
    const sourceLine = typeof input.sourceLine === 'number' && Number.isInteger(input.sourceLine) && input.sourceLine > 0
        ? input.sourceLine
        : undefined;

    const id = JSON.stringify([
        IDENTITY_SCHEMA_VERSION,
        'scenario',
        featureCanonicalUri,
        ruleName ?? '',
        ruleOrdinal,
        scenarioName,
        scenarioOrdinal
    ]);

    return Object.freeze({
        id,
        featureCanonicalUri,
        ...(ruleName !== undefined ? { ruleName } : {}),
        ruleOrdinal,
        scenarioName,
        scenarioOrdinal,
        isOutline,
        ...(sourceLine !== undefined ? { sourceLine } : {})
    });
}

/**
 * Creates an immutable `ExampleRowIdentity` anchored strictly to parent scenario ID,
 * 0-based `Examples:` block index, and 0-based row index—never cell values alone.
 */
export function createExampleRowIdentity(input: ExampleRowIdentityInput): ExampleRowIdentity {
    const scenarioId = input.scenario.id;
    const blockIndex = normalizeNonNegativeInt(input.blockIndex, 'blockIndex');
    const rowIndex = normalizeNonNegativeInt(input.rowIndex, 'rowIndex');
    const blockName = input.blockName?.trim() || undefined;
    const columns = input.columns ? Object.freeze([...input.columns]) : undefined;
    const values = input.values ? Object.freeze([...input.values]) : undefined;
    const blockLine = typeof input.blockLine === 'number' && Number.isInteger(input.blockLine) && input.blockLine > 0
        ? input.blockLine
        : undefined;
    const rowLine = typeof input.rowLine === 'number' && Number.isInteger(input.rowLine) && input.rowLine > 0
        ? input.rowLine
        : undefined;

    const blockId = JSON.stringify([IDENTITY_SCHEMA_VERSION, 'examples_block', scenarioId, blockIndex]);
    const id = JSON.stringify([IDENTITY_SCHEMA_VERSION, 'example_row', scenarioId, blockIndex, rowIndex]);

    return Object.freeze({
        id,
        blockId,
        scenarioId,
        blockIndex,
        ...(blockName !== undefined ? { blockName } : {}),
        rowIndex,
        ...(columns !== undefined ? { columns } : {}),
        ...(values !== undefined ? { values } : {}),
        ...(blockLine !== undefined ? { blockLine } : {}),
        ...(rowLine !== undefined ? { rowLine } : {})
    });
}

/**
 * Creates an immutable `FrameworkBindingIdentity` identifying a code binding
 * (e.g., Python `@scenario(...)` / `scenarios(...)` declaration or implicit feature discovery).
 */
export function createFrameworkBindingIdentity(
    input: FrameworkBindingIdentityInput,
    uriOptions?: CanonicalUriOptions
): FrameworkBindingIdentity {
    const frameworkId = normalizeFrameworkId(input.frameworkId);
    const bindingKind = input.bindingKind;
    const bindingSourceCanonicalUri = input.bindingSourceUri
        ? canonicalizeResourceUri(input.bindingSourceUri, uriOptions) || undefined
        : undefined;
    const symbolName = input.symbolName?.trim() || undefined;
    const bindingOrdinal = normalizeNonNegativeInt(input.bindingOrdinal, 'bindingOrdinal', 0);
    const sourceLine = typeof input.sourceLine === 'number' && Number.isInteger(input.sourceLine) && input.sourceLine > 0
        ? input.sourceLine
        : undefined;

    const id = JSON.stringify([
        IDENTITY_SCHEMA_VERSION,
        'binding',
        frameworkId,
        bindingKind,
        bindingSourceCanonicalUri ?? '',
        symbolName ?? '',
        bindingOrdinal
    ]);

    return Object.freeze({
        id,
        frameworkId,
        bindingKind,
        ...(bindingSourceCanonicalUri !== undefined ? { bindingSourceCanonicalUri } : {}),
        ...(symbolName !== undefined ? { symbolName } : {}),
        bindingOrdinal,
        ...(sourceLine !== undefined ? { sourceLine } : {})
    });
}

/**
 * Creates an immutable, collection-local `CollectionNodeIdentity` representing
 * a single runtime runner nodeid (such as a pytest `nodeid`) inside one collection pass.
 */
export function createCollectionNodeIdentity(
    input: CollectionNodeIdentityInput,
    uriOptions?: CanonicalUriOptions
): CollectionNodeIdentity {
    const collectionId = String(input.collectionId ?? '').trim();
    if (!collectionId) {
        throw new Error('collectionId must be a non-empty string.');
    }
    const projectRootCanonicalUri = normalizeRequiredCanonicalUri(
        input.projectRootUri,
        'projectRootUri',
        uriOptions
    );
    const frameworkId = normalizeFrameworkId(input.frameworkId);
    const runtimeNodeId = String(input.runtimeNodeId ?? '').trim();
    if (!runtimeNodeId) {
        throw new Error('runtimeNodeId must be a non-empty string.');
    }
    const customParameterId = input.customParameterId?.trim() || undefined;
    const parameterVariantIndex = input.parameterVariantIndex !== undefined
        ? normalizeNonNegativeInt(input.parameterVariantIndex, 'parameterVariantIndex')
        : undefined;

    const id = JSON.stringify([
        IDENTITY_SCHEMA_VERSION,
        'collection_node',
        collectionId,
        projectRootCanonicalUri,
        frameworkId,
        runtimeNodeId
    ]);

    return Object.freeze({
        id,
        collectionId,
        projectRootCanonicalUri,
        frameworkId,
        runtimeNodeId,
        ...(customParameterId !== undefined ? { customParameterId } : {}),
        ...(parameterVariantIndex !== undefined ? { parameterVariantIndex } : {})
    });
}

/**
 * Creates an immutable cross-run `LogicalCaseIdentity` uniting project root,
 * framework, feature scenario, optional Examples block/row, optional binding,
 * and optional custom parameter variant—never colliding across roots, bindings,
 * duplicate names, duplicate row values, or custom parameter IDs.
 */
export function createLogicalCaseIdentity(
    input: LogicalCaseIdentityInput,
    uriOptions?: CanonicalUriOptions
): LogicalCaseIdentity {
    const projectRootCanonicalUri = normalizeRequiredCanonicalUri(
        input.projectRootUri,
        'projectRootUri',
        uriOptions
    );
    const frameworkId = normalizeFrameworkId(input.frameworkId);
    if (input.example && input.example.scenarioId !== input.scenario.id) {
        throw new Error('ExampleRowIdentity.scenarioId must match FeatureScenarioIdentity.id.');
    }
    if (input.binding && input.binding.frameworkId !== frameworkId) {
        throw new Error(
            `FrameworkBindingIdentity.frameworkId ('${input.binding.frameworkId}') must match LogicalCaseIdentity.frameworkId ('${frameworkId}').`
        );
    }

    const customParameterId = input.customParameterId?.trim() || undefined;
    const parameterVariantIndex = input.parameterVariantIndex !== undefined
        ? normalizeNonNegativeInt(input.parameterVariantIndex, 'parameterVariantIndex')
        : undefined;

    const paramKey = customParameterId !== undefined || parameterVariantIndex !== undefined
        ? JSON.stringify([customParameterId ?? '', parameterVariantIndex ?? -1])
        : '';

    const id = JSON.stringify([
        IDENTITY_SCHEMA_VERSION,
        'logical_case',
        projectRootCanonicalUri,
        frameworkId,
        input.scenario.id,
        input.example?.id ?? '',
        input.binding?.id ?? '',
        paramKey
    ]);

    return Object.freeze({
        id,
        projectRootCanonicalUri,
        frameworkId,
        scenario: input.scenario,
        ...(input.example !== undefined ? { example: input.example } : {}),
        ...(input.binding !== undefined ? { binding: input.binding } : {}),
        ...(customParameterId !== undefined ? { customParameterId } : {}),
        ...(parameterVariantIndex !== undefined ? { parameterVariantIndex } : {})
    });
}

/**
 * Creates an immutable `ExecutionAttemptIdentity` separating individual execution
 * attempts/retries from the stable `LogicalCaseIdentity`.
 */
export function createExecutionAttemptIdentity(
    input: ExecutionAttemptIdentityInput
): ExecutionAttemptIdentity {
    const runId = String(input.runId ?? '').trim();
    if (!runId) {
        throw new Error('runId must be a non-empty string.');
    }
    const logicalCaseId = String(input.logicalCaseId ?? '').trim();
    if (!logicalCaseId) {
        throw new Error('logicalCaseId must be a non-empty string.');
    }
    const attemptNumber = normalizePositiveInt(input.attemptNumber, 'attemptNumber', 1);
    const startedAt = typeof input.startedAt === 'number' && Number.isFinite(input.startedAt)
        ? input.startedAt
        : undefined;

    const id = JSON.stringify([
        IDENTITY_SCHEMA_VERSION,
        'attempt',
        runId,
        logicalCaseId,
        attemptNumber
    ]);

    return Object.freeze({
        id,
        runId,
        logicalCaseId,
        attemptNumber,
        ...(input.collectionNode !== undefined ? { collectionNode: input.collectionNode } : {}),
        ...(startedAt !== undefined ? { startedAt } : {})
    });
}

/**
 * Deeply clones and freezes a `HistoricalExecutionIdentitySnapshot` so recorded
 * execution history remains immutable regardless of subsequent caller mutations.
 */
export function freezeHistoricalIdentitySnapshot(
    snapshot: HistoricalExecutionIdentitySnapshot
): HistoricalExecutionIdentitySnapshot {
    const frozenScenario: FeatureScenarioIdentity = Object.freeze({ ...snapshot.scenario });
    const frozenExample: ExampleRowIdentity | undefined = snapshot.example
        ? Object.freeze({
              ...snapshot.example,
              ...(snapshot.example.columns ? { columns: Object.freeze([...snapshot.example.columns]) } : {}),
              ...(snapshot.example.values ? { values: Object.freeze([...snapshot.example.values]) } : {})
          })
        : undefined;
    const frozenBinding: FrameworkBindingIdentity | undefined = snapshot.binding
        ? Object.freeze({ ...snapshot.binding })
        : undefined;
    const frozenCollectionNode: CollectionNodeIdentity | undefined = snapshot.collectionNode
        ? Object.freeze({ ...snapshot.collectionNode })
        : undefined;
    const frozenAttempt: ExecutionAttemptIdentity = Object.freeze({
        ...snapshot.attempt,
        ...(snapshot.attempt.collectionNode
            ? { collectionNode: Object.freeze({ ...snapshot.attempt.collectionNode }) }
            : {})
    });

    return Object.freeze({
        version: IDENTITY_SCHEMA_VERSION,
        projectRootCanonicalUri: snapshot.projectRootCanonicalUri,
        frameworkId: snapshot.frameworkId,
        logicalCaseId: snapshot.logicalCaseId,
        scenario: frozenScenario,
        ...(frozenExample !== undefined ? { example: frozenExample } : {}),
        ...(frozenBinding !== undefined ? { binding: frozenBinding } : {}),
        ...(snapshot.customParameterId !== undefined ? { customParameterId: snapshot.customParameterId } : {}),
        ...(snapshot.parameterVariantIndex !== undefined ? { parameterVariantIndex: snapshot.parameterVariantIndex } : {}),
        ...(frozenCollectionNode !== undefined ? { collectionNode: frozenCollectionNode } : {}),
        attempt: frozenAttempt,
        ...(snapshot.displayTitle !== undefined ? { displayTitle: snapshot.displayTitle } : {}),
        ...(snapshot.sourceContentHash !== undefined ? { sourceContentHash: snapshot.sourceContentHash } : {}),
        capturedAt: snapshot.capturedAt
    });
}

export interface CreateHistoricalIdentitySnapshotInput {
    readonly logicalCase: LogicalCaseIdentity;
    readonly attempt: ExecutionAttemptIdentity;
    readonly collectionNode?: CollectionNodeIdentity;
    readonly displayTitle?: string;
    readonly sourceContentHash?: string;
    readonly capturedAt?: number;
}

export function createHistoricalIdentitySnapshot(
    input: CreateHistoricalIdentitySnapshotInput
): HistoricalExecutionIdentitySnapshot {
    if (input.attempt.logicalCaseId !== input.logicalCase.id) {
        throw new Error('ExecutionAttemptIdentity.logicalCaseId must match LogicalCaseIdentity.id.');
    }
    const collectionNode = input.collectionNode ?? input.attempt.collectionNode;
    return freezeHistoricalIdentitySnapshot({
        version: IDENTITY_SCHEMA_VERSION,
        projectRootCanonicalUri: input.logicalCase.projectRootCanonicalUri,
        frameworkId: input.logicalCase.frameworkId,
        logicalCaseId: input.logicalCase.id,
        scenario: input.logicalCase.scenario,
        example: input.logicalCase.example,
        binding: input.logicalCase.binding,
        customParameterId: input.logicalCase.customParameterId,
        parameterVariantIndex: input.logicalCase.parameterVariantIndex,
        collectionNode,
        attempt: input.attempt,
        displayTitle: input.displayTitle?.trim() || undefined,
        sourceContentHash: input.sourceContentHash?.trim() || undefined,
        capturedAt: typeof input.capturedAt === 'number' && Number.isFinite(input.capturedAt)
            ? input.capturedAt
            : Date.now()
    });
}

interface CollectionNodeRecord {
    readonly collectionNode: CollectionNodeIdentity;
    readonly logicalCase: LogicalCaseIdentity;
}

/**
 * Collection-local runtime identity resolver mapping exact runner IDs (e.g., pytest `nodeid`)
 * to `LogicalCaseIdentity` without ever guessing from display names.
 *
 * Guarantees:
 * - Nodeids are strictly scoped to one `collectionId`; querying with a different
 *   `collectionId` explicitly returns `unresolved (COLLECTION_MISMATCH)`.
 * - Colliding nodeids registered for two distinct logical cases are flagged explicitly
 *   as `ambiguous (COLLIDING_RUNTIME_ID)` instead of overwriting silently.
 * - Unrecognized runtime IDs explicitly return `unresolved (UNKNOWN_RUNTIME_ID)`.
 */
export class CollectionIdentityMap {
    public readonly collectionId: string;
    public readonly projectRootCanonicalUri: string;
    public readonly frameworkId: string;

    private readonly recordsByRuntimeNodeId = new Map<string, CollectionNodeRecord[]>();
    private readonly runtimeNodeIdsByLogicalCaseId = new Map<string, string[]>();

    constructor(
        collectionId: string,
        projectRootUri: string,
        frameworkId: string,
        uriOptions?: CanonicalUriOptions
    ) {
        const cleanCollectionId = String(collectionId ?? '').trim();
        if (!cleanCollectionId) {
            throw new Error('collectionId must be a non-empty string.');
        }
        this.collectionId = cleanCollectionId;
        this.projectRootCanonicalUri = normalizeRequiredCanonicalUri(
            projectRootUri,
            'projectRootUri',
            uriOptions
        );
        this.frameworkId = normalizeFrameworkId(frameworkId);
    }

    public get size(): number {
        return this.recordsByRuntimeNodeId.size;
    }

    /**
     * Registers an exact verified mapping between a collection-local `CollectionNodeIdentity`
     * and its `LogicalCaseIdentity`.
     */
    public register(
        collectionNode: CollectionNodeIdentity,
        logicalCase: LogicalCaseIdentity
    ): void {
        if (collectionNode.collectionId !== this.collectionId) {
            throw new Error(
                `CollectionNodeIdentity.collectionId ('${collectionNode.collectionId}') does not match CollectionIdentityMap.collectionId ('${this.collectionId}').`
            );
        }
        if (collectionNode.projectRootCanonicalUri !== this.projectRootCanonicalUri) {
            throw new Error(
                `CollectionNodeIdentity.projectRootCanonicalUri ('${collectionNode.projectRootCanonicalUri}') does not match map project root ('${this.projectRootCanonicalUri}').`
            );
        }
        if (collectionNode.frameworkId !== this.frameworkId) {
            throw new Error(
                `CollectionNodeIdentity.frameworkId ('${collectionNode.frameworkId}') does not match map framework ('${this.frameworkId}').`
            );
        }
        if (logicalCase.projectRootCanonicalUri !== this.projectRootCanonicalUri) {
            throw new Error(
                `LogicalCaseIdentity.projectRootCanonicalUri ('${logicalCase.projectRootCanonicalUri}') does not match map project root ('${this.projectRootCanonicalUri}').`
            );
        }
        if (logicalCase.frameworkId !== this.frameworkId) {
            throw new Error(
                `LogicalCaseIdentity.frameworkId ('${logicalCase.frameworkId}') does not match map framework ('${this.frameworkId}').`
            );
        }

        const key = collectionNode.runtimeNodeId;
        const existing = this.recordsByRuntimeNodeId.get(key);
        if (existing) {
            if (!existing.some(r => r.logicalCase.id === logicalCase.id)) {
                existing.push({ collectionNode, logicalCase });
            }
        } else {
            this.recordsByRuntimeNodeId.set(key, [{ collectionNode, logicalCase }]);
        }

        const nodeList = this.runtimeNodeIdsByLogicalCaseId.get(logicalCase.id);
        if (nodeList) {
            if (!nodeList.includes(key)) {
                nodeList.push(key);
            }
        } else {
            this.runtimeNodeIdsByLogicalCaseId.set(logicalCase.id, [key]);
        }
    }

    /**
     * Maps a runtime nodeid strictly within `collectionId` without guessing from display names.
     */
    public resolveRuntimeNodeId(
        runtimeNodeId: string | undefined | null,
        collectionId: string = this.collectionId
    ): RuntimeIdentityResolutionResult {
        const trimmed = typeof runtimeNodeId === 'string' ? runtimeNodeId.trim() : '';
        if (!trimmed) {
            return {
                status: 'unresolved',
                code: 'MISSING_RUNTIME_ID',
                runtimeNodeId: '',
                reason: 'Runtime event did not provide a nodeid; display-name guessing is disabled.'
            };
        }
        if (collectionId.trim() !== this.collectionId) {
            return {
                status: 'unresolved',
                code: 'COLLECTION_MISMATCH',
                runtimeNodeId: trimmed,
                reason: `Runtime nodeid '${trimmed}' belongs to collection '${collectionId}', not '${this.collectionId}'.`
            };
        }

        const records = this.recordsByRuntimeNodeId.get(trimmed);
        if (!records || records.length === 0) {
            return {
                status: 'unresolved',
                code: 'UNKNOWN_RUNTIME_ID',
                runtimeNodeId: trimmed,
                reason: `Runtime nodeid '${trimmed}' is not registered in collection '${this.collectionId}'.`
            };
        }
        if (records.length > 1) {
            return {
                status: 'ambiguous',
                code: 'COLLIDING_RUNTIME_ID',
                runtimeNodeId: trimmed,
                candidateLogicalCaseIds: records.map(r => r.logicalCase.id),
                reason: `Runtime nodeid '${trimmed}' collided across ${records.length} distinct logical cases in collection '${this.collectionId}'.`
            };
        }

        return {
            status: 'resolved',
            logicalCase: records[0].logicalCase,
            collectionNode: records[0].collectionNode
        };
    }

    /**
     * Returns exact collection-local runtime nodeids registered for a `logicalCaseId`.
     */
    public getRuntimeNodeIdsForLogicalCase(logicalCaseId: string): readonly string[] {
        return Object.freeze([...(this.runtimeNodeIdsByLogicalCaseId.get(logicalCaseId) ?? [])]);
    }
}

/**
 * Minimal structural subset of `@cucumber/messages` `GherkinDocument` so AST identity
 * extraction stays lightweight and strictly decoupled from editor/VS Code types.
 */
export interface GherkinDocumentIdentityLike {
    readonly feature?: {
        readonly name?: string;
        readonly children?: readonly {
            readonly scenario?: GherkinScenarioIdentityLike;
            readonly rule?: {
                readonly name?: string;
                readonly children?: readonly {
                    readonly scenario?: GherkinScenarioIdentityLike;
                }[];
            };
        }[];
    };
}

export interface GherkinScenarioIdentityLike {
    readonly name?: string;
    readonly location?: { readonly line?: number };
    readonly examples?: readonly {
        readonly name?: string;
        readonly location?: { readonly line?: number };
        readonly tableHeader?: {
            readonly cells?: readonly { readonly value?: string }[];
        };
        readonly tableBody?: readonly {
            readonly location?: { readonly line?: number };
            readonly cells?: readonly { readonly value?: string }[];
        }[];
    }[];
}

export interface ExtractedFeatureScenarioIdentities {
    readonly scenario: FeatureScenarioIdentity;
    readonly exampleRows: readonly ExampleRowIdentity[];
}

/**
 * Extracts deterministic `FeatureScenarioIdentity` and `ExampleRowIdentity` records
 * from a parsed Gherkin AST document, assigning stable 0-based ordinals to duplicate
 * rule names, duplicate scenario names, multiple `Examples:` blocks, and duplicate
 * example rows.
 */
export function extractFeatureIdentitiesFromGherkinDocument(
    featureUri: string,
    document: GherkinDocumentIdentityLike | undefined | null,
    uriOptions?: CanonicalUriOptions
): readonly ExtractedFeatureScenarioIdentities[] {
    const feature = document?.feature;
    if (!feature || !Array.isArray(feature.children)) {
        return [];
    }

    const ruleOrdinalByName = new Map<string, number>();
    const scenarioOrdinalByScope = new Map<string, number>();
    const results: ExtractedFeatureScenarioIdentities[] = [];

    const visitScenario = (
        sc: GherkinScenarioIdentityLike,
        ruleName: string | undefined,
        ruleOrdinal: number
    ) => {
        const name = String(sc.name ?? '').trim();
        const scopeKey = JSON.stringify([ruleName ?? '', ruleOrdinal, name]);
        const scenarioOrdinal = scenarioOrdinalByScope.get(scopeKey) ?? 0;
        scenarioOrdinalByScope.set(scopeKey, scenarioOrdinal + 1);

        const examples = sc.examples ?? [];
        const isOutline = examples.length > 0;

        const scenarioIdentity = createFeatureScenarioIdentity(
            {
                featureUri,
                ruleName,
                ruleOrdinal,
                scenarioName: name,
                scenarioOrdinal,
                isOutline,
                sourceLine: sc.location?.line
            },
            uriOptions
        );

        const exampleRows: ExampleRowIdentity[] = [];
        for (let blockIndex = 0; blockIndex < examples.length; blockIndex++) {
            const block = examples[blockIndex];
            const columns = (block.tableHeader?.cells ?? []).map(c => String(c.value ?? ''));
            const rows = block.tableBody ?? [];
            for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
                const row = rows[rowIndex];
                const values = (row.cells ?? []).map(c => String(c.value ?? ''));
                exampleRows.push(
                    createExampleRowIdentity({
                        scenario: scenarioIdentity,
                        blockIndex,
                        rowIndex,
                        blockName: block.name,
                        columns,
                        values,
                        blockLine: block.location?.line,
                        rowLine: row.location?.line
                    })
                );
            }
        }

        results.push({
            scenario: scenarioIdentity,
            exampleRows: Object.freeze(exampleRows)
        });
    };

    for (const child of feature.children) {
        if (child.scenario) {
            visitScenario(child.scenario, undefined, 0);
        } else if (child.rule) {
            const rName = String(child.rule.name ?? '').trim();
            const rOrd = ruleOrdinalByName.get(rName) ?? 0;
            ruleOrdinalByName.set(rName, rOrd + 1);
            for (const ruleChild of child.rule.children ?? []) {
                if (ruleChild.scenario) {
                    visitScenario(ruleChild.scenario, rName || undefined, rOrd);
                }
            }
        }
    }

    return Object.freeze(results);
}
