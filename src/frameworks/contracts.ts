import {
    ExecutionCapabilities,
    createDefaultCapabilities
} from '../executionInspector/core';

/**
 * Framework-independent capability flags separating project detection,
 * static analysis, trusted test collection, editor intelligence, and runtime execution.
 *
 * Intentionally free of Python, Behave, pytest, or VS Code host dependencies so
 * generic UI, CLI, and orchestration layers stay completely framework-agnostic.
 */
export interface FrameworkCapabilities {
    readonly staticDetection: boolean;
    readonly staticStepAnalysis: boolean;
    readonly trustedCollection: boolean;
    readonly fixtureIntelligence: boolean;
    readonly stepGeneration: boolean;
    readonly stepRename: boolean;
    readonly execution: ExecutionCapabilities;
}

export type FrameworkCapabilityKey =
    | 'staticDetection'
    | 'staticStepAnalysis'
    | 'trustedCollection'
    | 'fixtureIntelligence'
    | 'stepGeneration'
    | 'stepRename'
    | 'execution';

export type DetectionConfidence = 'explicit' | 'high' | 'medium' | 'low' | 'none';

export type StaticCompleteness = 'complete' | 'partial' | 'unknown';

/**
 * Discriminated result contract ensuring callers always distinguish verified results
 * from unsupported capabilities, unknown/dynamic states, and execution/probe errors.
 */
export type FrameworkOperationResult<T> =
    | {
        readonly kind: 'ok';
        readonly frameworkId: string;
        readonly value: T;
    }
    | {
        readonly kind: 'unsupported';
        readonly frameworkId: string;
        readonly capability: FrameworkCapabilityKey;
        readonly reason: string;
    }
    | {
        readonly kind: 'unknown';
        readonly frameworkId: string;
        readonly reason: string;
        readonly details?: string;
    }
    | {
        readonly kind: 'error';
        readonly frameworkId: string;
        readonly code: string;
        readonly message: string;
    };

export function createDefaultFrameworkCapabilities(
    overrides?: Partial<Omit<FrameworkCapabilities, 'execution'>> & {
        readonly execution?: Partial<ExecutionCapabilities>;
    }
): FrameworkCapabilities {
    return {
        staticDetection: overrides?.staticDetection ?? false,
        staticStepAnalysis: overrides?.staticStepAnalysis ?? false,
        trustedCollection: overrides?.trustedCollection ?? false,
        fixtureIntelligence: overrides?.fixtureIntelligence ?? false,
        stepGeneration: overrides?.stepGeneration ?? false,
        stepRename: overrides?.stepRename ?? false,
        execution: createDefaultCapabilities(overrides?.execution)
    };
}

export function okResult<T>(frameworkId: string, value: T): FrameworkOperationResult<T> {
    return { kind: 'ok', frameworkId, value };
}

export function unsupportedResult<T = never>(
    frameworkId: string,
    capability: FrameworkCapabilityKey,
    reason: string
): FrameworkOperationResult<T> {
    return { kind: 'unsupported', frameworkId, capability, reason };
}

export function unknownResult<T = never>(
    frameworkId: string,
    reason: string,
    details?: string
): FrameworkOperationResult<T> {
    return details !== undefined
        ? { kind: 'unknown', frameworkId, reason, details }
        : { kind: 'unknown', frameworkId, reason };
}

export function errorResult<T = never>(
    frameworkId: string,
    code: string,
    message: string
): FrameworkOperationResult<T> {
    return { kind: 'error', frameworkId, code, message };
}

/**
 * Pure static project-detection request using canonical resource URIs and
 * workspace-relative candidate file paths (never executes workspace code).
 */
export interface ProjectDetectionRequest {
    readonly workspaceRootCanonicalUri: string;
    readonly workspaceRootPath?: string;
    readonly fileScheme: string;
    readonly candidateRelativePaths?: readonly string[];
    readonly explicitFrameworkOverride?: string;
}

export interface ProjectDetectionEvidence {
    readonly frameworkId: string;
    readonly detected: boolean;
    readonly confidence: DetectionConfidence;
    readonly reasons: readonly string[];
    readonly isAmbiguous?: boolean;
}

export interface ProjectDetectionContract {
    detectProject(
        request: ProjectDetectionRequest
    ): Promise<FrameworkOperationResult<ProjectDetectionEvidence>>;
}

export interface StaticAnalysisRequest {
    readonly workspaceRootCanonicalUri: string;
    readonly featureCanonicalUris?: readonly string[];
}

export interface StaticAnalysisSummary {
    readonly frameworkId: string;
    readonly indexedDefinitionCount: number;
    readonly resolvedBindingCount: number;
    readonly completeness: StaticCompleteness;
    readonly unknownReasons: readonly string[];
}

export interface StaticAnalysisContract {
    analyzeWorkspace(
        request: StaticAnalysisRequest
    ): Promise<FrameworkOperationResult<StaticAnalysisSummary>>;
}

export interface TestCollectionRequest {
    readonly workspaceRootCanonicalUri: string;
    readonly featureCanonicalUris?: readonly string[];
    /**
     * Explicit Workspace Trust gate: adapters whose collection imports or executes
     * project code must refuse collection when `trusted` is `false`.
     */
    readonly trusted: boolean;
}

export interface CollectedTestCase {
    /** Collection-local runtime invocation ID (e.g., pytest `nodeid`). */
    readonly id: string;
    readonly featureCanonicalUri: string;
    readonly scenarioName: string;
    readonly line?: number;
    readonly bindingId?: string;
    readonly bindingSourceCanonicalUri?: string;
    readonly symbolName?: string;
    readonly exampleBlockIndex?: number;
    readonly exampleRowIndex?: number;
    /** Stable cross-run logical case identifier separated from collection-local `id` and attempts. */
    readonly logicalCaseId?: string;
    readonly scenarioIdentityId?: string;
    readonly exampleRowIdentityId?: string;
    readonly collectionId?: string;
    readonly customParameterId?: string;
}

export interface CollectedTestInventory {
    readonly frameworkId: string;
    readonly cases: readonly CollectedTestCase[];
    readonly excludedNonBddCount?: number;
    readonly unresolvedFeatureUris?: readonly string[];
    readonly warnings?: readonly string[];
}

export interface TestCollectionContract {
    collectRunnableCases(
        request: TestCollectionRequest
    ): Promise<FrameworkOperationResult<CollectedTestInventory>>;
}
