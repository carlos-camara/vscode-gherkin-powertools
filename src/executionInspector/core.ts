import * as crypto from 'crypto';
import {
    PYTEST_NON_FILTER_VALUE_FLAGS,
    isSafePytestFilterExpression,
    parsePytestFilterArgAt
} from '../frameworks/pytestFilterNormalization';
import { canonicalizeResourceUri } from '../utils/uriCanonicalizer';
import type { HistoricalExecutionIdentitySnapshot } from '../frameworks/identities';

/**
 * Framework-independent execution domain models and pure helper utilities
 * for Gherkin Execution Inspector.
 *
 * Designed so the presentation layer (sidebar & webview) never depends on
 * Behave-specific output formats, Python stack frames, or runner commands.
 */

export type ExecutionStatus =
    | 'pending'
    | 'running'
    | 'passed'
    | 'failed'
    | 'errored'
    | 'skipped'
    | 'not_executed'
    | 'unknown'
    | 'cancelled'
    | 'undefined'
    | 'ambiguous';

export type ExecutionRunStatus =
    | 'starting'
    | 'running'
    | 'passed'
    | 'failed'
    | 'cancelled'
    | 'errored';

export type InspectorTab = 'overview' | 'timeline' | 'failures';

export interface ExecutionCapabilities {
    scenarioStatus: boolean;
    stepStatus: boolean;
    stepDurations: boolean;
    stepTimestamps: boolean;
    hookDurations: boolean;
    structuredAssertionDiff: boolean;
    executionLogs: boolean;
    stepOutput: boolean;
    sourceNavigation: boolean;
    debugging: boolean;
    outlineExampleGranularity: boolean;
}

export interface SourceLocationRef {
    uri: string;
    line: number; // 1-based line number
    column?: number; // 1-based column number when available
    displayPath?: string;
}

export type ExecutionFailurePhase = 'collection' | 'setup' | 'call' | 'teardown';

export type ExecutionFailureOrigin = 'step' | 'setup' | 'teardown' | 'scenario_body' | 'collection' | 'process';

export type ExecutionOutcomeAnnotation = 'xfail' | 'xpass' | 'strict_xpass' | 'deselected' | 'interrupted';

export interface ExecutionError {
    message: string;
    exceptionType?: string;
    stackTrace?: string;
    expected?: string;
    actual?: string;
    location?: SourceLocationRef;
    isHookOrProcessError?: boolean;
    phase?: ExecutionFailurePhase;
    failureOrigin?: ExecutionFailureOrigin;
    truncated?: boolean;
    omittedChars?: number;
}

export type TimingProvenance = 'framework' | 'observed' | 'estimated' | 'unavailable';
export type AggregateTimingProvenance = TimingProvenance | 'mixed';

export type StepOrigin = 'feature_background' | 'rule_background' | 'scenario' | 'unknown';

export interface StepExecution {
    id: string;
    index: number;
    keyword?: string;
    text: string;
    status: ExecutionStatus;
    startTime?: number;
    endTime?: number;
    durationMs?: number;
    timingSource?: TimingProvenance;
    location?: SourceLocationRef;
    implementationLocation?: SourceLocationRef;
    implementationId?: string;
    implementationName?: string;
    implementationPattern?: string;
    error?: ExecutionError;
    output?: string;
    outputTruncated?: boolean;
    outputOmittedChars?: number;
    isHook?: boolean;
    hookKind?: string;
    origin?: StepOrigin;
    isBackground?: boolean;
}

export interface ScenarioExecution {
    id: string;
    testItemId?: string;
    workspaceId: string;
    workspaceName?: string;
    framework: string;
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
    /** Optional runtime runner nodeid (e.g. pytest `tests/t.py::test_fn[custom-id]`). */
    runtimeNodeId?: string;
    /** Optional custom parameter ID (e.g. pytest `callspec.id`). */
    customParameterId?: string;
    /** Optional binding identifier (e.g. `test_orders.py::test_place_order`) distinguishing multiple bindings per row. */
    bindingName?: string;
    /** Deeply frozen normalized identity metadata separating scenario, block/row, binding, nodeid, logical case, and attempt. */
    readonly executionIdentity?: HistoricalExecutionIdentitySnapshot;
    status: ExecutionStatus;
    startTime?: number;
    endTime?: number;
    durationMs?: number;
    timingSource?: TimingProvenance;
    steps: StepExecution[];
    error?: ExecutionError;
    skipReason?: string;
    /** Optional framework-normalized outcome nuance (e.g. pytest `xfail`, `xpass`, `strict_xpass`). */
    outcomeAnnotation?: ExecutionOutcomeAnnotation;
    /** Optional execution phase where failure occurred (e.g. `setup`, `call`, `teardown`, `collection`). */
    failurePhase?: ExecutionFailurePhase;
    /** Optional origin distinguishing step errors from setup/teardown fixture errors or scenario-body failures. */
    failureOrigin?: ExecutionFailureOrigin;
    output: string;
    outputTruncated?: boolean;
    outputOmittedChars?: number;
    timingComplete: boolean;
}

export interface LateExecutionDiagnostic {
    timestamp: number;
    eventType: NormalizedExecutionEvent['type'];
    scope: 'run' | 'scenario' | 'step';
    targetId: string;
    currentStatus: ExecutionRunStatus | ExecutionStatus;
    attemptedStatus?: ExecutionRunStatus | ExecutionStatus;
    reason: string;
    error?: ExecutionError;
}

export interface SourceFileSnapshot {
    readonly uri: string;
    readonly canonicalUri: string;
    readonly contentHash?: string;
    readonly byteLength?: number;
    readonly mtimeMs?: number;
    readonly capturedAt: number;
}

export type HistoricalSourceFreshness = 'current' | 'modified' | 'deleted' | 'unknown';

export interface ScenarioSourceFreshness {
    state: HistoricalSourceFreshness;
    reason?: string;
}

export type RunSelectionKind = 'full' | 'partial';

export interface RunSelectionMetadata {
    kind: RunSelectionKind;
    filterSummary?: string;
    environmentId?: string;
}

export const EXECUTION_FINGERPRINT_VERSION = 'efp:v1';

export interface ExecutionFingerprintSelection {
    readonly kind: RunSelectionKind;
    readonly selectedCount: number;
    /** Strictly allowlisted selection flags only (e.g. --tags, --stage, --lang, --wip, --stop, --no-skipped). */
    readonly safeFilters: readonly string[];
    /** True when sensitive or non-allowlisted arguments were detected and omitted from the fingerprint. */
    readonly omittedUnsafeArgs: boolean;
}

/**
 * Strictly allowlisted, reproducible metadata fingerprint for an execution run.
 * Captures only framework/version, safe project name, safe execution profile,
 * and allowlisted selection metadata—never raw environment variables,
 * credentials, tokens, user home paths, or arbitrary command-line arguments.
 */
export interface ExecutionFingerprint {
    readonly version: typeof EXECUTION_FINGERPRINT_VERSION;
    /** Deterministic SHA-256 short identifier (`efp:v1:<16-hex>`) computed strictly over allowlisted fields. */
    readonly id: string;
    readonly framework: string;
    /** Optional framework version (e.g. `1.2.6`); `undefined` indicates explicitly unknown. */
    readonly frameworkVersion?: string;
    /** Safe project name (stripped of paths and credentials); `undefined` indicates explicitly unknown. */
    readonly project?: string;
    /** Safe execution profile identifier (never raw paths or secrets). */
    readonly profile: string;
    readonly selection: ExecutionFingerprintSelection;
}

export interface ExecutionFingerprintInput {
    framework?: string;
    frameworkVersion?: string;
    project?: string;
    profile?: string;
    mode?: 'run' | 'debug';
    selectionKind?: RunSelectionKind;
    selectedCount?: number;
    additionalArgs?: readonly string[];
    safeFilters?: readonly string[];
    omittedUnsafeArgs?: boolean;
}

export interface ExecutionRun {
    id: string;
    sequenceNumber: number;
    name: string;
    framework: string;
    mode: 'run' | 'debug';
    workspaceId: string;
    workspaceName?: string;
    projectName?: string;
    status: ExecutionRunStatus;
    capabilities: ExecutionCapabilities;
    selection?: RunSelectionMetadata;
    fingerprint?: ExecutionFingerprint;
    sourceSnapshots?: Readonly<Record<string, SourceFileSnapshot>>;
    startTime: number;
    endTime?: number;
    durationMs?: number;
    wallClockTimingSource?: TimingProvenance;
    totalSelected: number;
    scenarios: ScenarioExecution[];
    output: string;
    outputTruncated?: boolean;
    outputOmittedChars?: number;
    memoryTrimmed?: boolean;
    processError?: ExecutionError;
    lateDiagnostics?: LateExecutionDiagnostic[];
}

export interface ExecutionMemoryBudgetSnapshot {
    readonly maxTotalRetainedBytes: number;
    readonly retainedBytes: number;
    readonly maxTotalRetainedRecords: number;
    readonly retainedRecords: number;
    readonly retainedRuns: number;
    readonly activeRuns: number;
    readonly completedRuns: number;
    readonly evictedCompletedRuns: number;
    readonly truncatedBuffers: number;
    readonly memoryPressureActive: boolean;
    /** Approximate bytes retained by per-run lookup indexes (`scenarioIndexByRun`, `scenarioByTestItemId`, selection maps). */
    readonly retainedIndexBytes?: number;
    /** Approximate bytes retained by immutable `sourceSnapshots` metadata across retained runs. */
    readonly retainedSnapshotBytes?: number;
    /** Approximate bytes currently buffered by active execution adapters / live event queues. */
    readonly retainedActiveEventBytes?: number;
}

export type ExecutionStatusCategory =
    | 'passed'
    | 'failed'
    | 'errored'
    | 'skipped'
    | 'not_executed'
    | 'unknown'
    | 'cancelled'
    | 'running'
    | 'pending';

export interface ExecutionCounts {
    /** Canonical executable leaf denominator (`Math.max(selected, discovered)`). */
    total: number;
    /** Canonical denominator alias retained for backwards compatibility (`=== total`). */
    totalSelected: number;
    /** Exact count of executable leaf cases selected at run start (`run.totalSelected`). */
    selected: number;
    /** Exact count of unique executable leaf cases tracked in `run.scenarios` (outline rows counted once). */
    discovered: number;
    /** Executable leaf cases that produced a definitive executed outcome (`passed + failedTotal`). */
    executed: number;
    passed: number;
    failed: number;
    errored: number;
    /** Combined failure count (`failed + errored`), centralized so every view agrees. */
    failedTotal: number;
    running: number;
    pending: number;
    skipped: number;
    notExecuted: number;
    unknown: number;
    cancelled: number;
    /** Selected leaf cases without a recorded scenario entry (`Math.max(0, selected - discovered)`). */
    unreportedSelected: number;
    completed: number;
    progressPercent: number;
    /** Centralized pass rate over `executed` (`undefined` when `executed === 0`). */
    passRatePercent?: number;
}

export interface PerformanceSummary {
    hasTimingData: boolean;
    timingIncomplete: boolean;
    wallClockDurationMs?: number;
    wallClockTimingSource: TimingProvenance;
    scenarioTimingSource: AggregateTimingProvenance;
    stepTimingSource: AggregateTimingProvenance;
    accumulatedScenarioDurationMs?: number;
    hasParallelOverlap: boolean;
    averageScenarioDurationMs?: number;
    medianScenarioDurationMs?: number;
    p95ScenarioDurationMs?: number;
    minScenarioDurationMs?: number;
    maxScenarioDurationMs?: number;
    throughputScenariosPerSec?: number;
    slowestStepSharePercent?: number;
    totalMeasuredStepDurationMs?: number;
    measuredScenarios: number;
    totalScenarios: number;
    measuredSteps: number;
    totalSteps: number;
    slowestScenarios: Array<{
        scenarioId: string;
        scenarioName: string;
        featureName: string;
        featureUri?: string;
        line?: number;
        exampleLabel?: string;
        status: ExecutionStatus;
        durationMs: number;
    }>;
    slowestSteps: Array<{
        scenarioId: string;
        scenarioName: string;
        featureName: string;
        stepId: string;
        stepText: string;
        status: ExecutionStatus;
        durationMs: number;
        location?: SourceLocationRef;
        implementationLocation?: SourceLocationRef;
    }>;
}

export type StepImplementationResolution = 'resolved' | 'unresolved' | 'ambiguous';

export interface CumulativeStepCost {
    /** Stable step implementation identity (`impl:<canonicalUri>:<line>`, `ambiguous:<text>`, or `unresolved:<text>`). */
    implementationId: string;
    /** Primary label for display (definition pattern, function name, or rendered step text). */
    displayLabel: string;
    /** Representative rendered step text (preserved for backwards compatibility). */
    stepText: string;
    implementationName?: string;
    implementationPattern?: string;
    /** Whether this aggregate represents a resolved implementation or separated unresolved/ambiguous calls. */
    resolutionState: StepImplementationResolution;
    /** Total executed calls matching this implementation identity. */
    callCount: number;
    /** Number of calls with valid finite non-negative measured durations (`<= callCount`). */
    measuredCount: number;
    /** Number of executed calls missing a valid duration (`callCount - measuredCount`). */
    missingDurationCount: number;
    failedCount: number;
    /** Accumulated sum of measured durations in ms. */
    totalDurationMs: number;
    /** Mean of measured samples in ms (strictly over `measuredCount`). */
    averageDurationMs: number;
    /** Median (P50) of measured samples in ms (`undefined` when `measuredCount === 0`). */
    medianDurationMs?: number;
    /** P95 of measured samples in ms (`undefined` when `measuredCount === 0`). */
    p95DurationMs?: number;
    /** Maximum single measured sample in ms (`undefined` when `measuredCount === 0`). */
    maxDurationMs?: number;
    sharePercent: number;
    /** True when calls overlapped across parallel scenarios (accumulated != wall-clock). */
    hasParallelOverlap: boolean;
    /** Number of distinct rendered step texts aggregated into this implementation (e.g. parameterized steps). */
    distinctVariantCount: number;
    sampleScenarioId: string;
    sampleStepId: string;
    location?: SourceLocationRef;
    implementationLocation?: SourceLocationRef;
}

export interface TagBreakdownEntry {
    tag: string;
    total: number;
    executed: number;
    passed: number;
    failed: number;
    errored: number;
    failedTotal: number;
    skipped: number;
    notExecuted: number;
    unknown: number;
    running: number;
    pending: number;
    cancelled: number;
    passRatePercent?: number;
    totalDurationMs?: number;
}

export interface FeatureBreakdownEntry {
    featureId: string;
    featureName: string;
    featureUri?: string;
    total: number;
    executed: number;
    passed: number;
    failed: number;
    errored: number;
    failedTotal: number;
    skipped: number;
    notExecuted: number;
    unknown: number;
    running: number;
    pending: number;
    cancelled: number;
    passRatePercent?: number;
    totalDurationMs?: number;
    firstFailedScenarioId?: string;
    firstScenarioId?: string;
}

export const FAILURE_FINGERPRINT_VERSION = 'v1' as const;

export interface FailureFingerprint {
    /** Deterministic versioned fingerprint ID (`fp:v1:<16-char sha256 hex>`). */
    fingerprint: string;
    version: typeof FAILURE_FINGERPRINT_VERSION;
    /** Privacy-safe normalized signature for grouping similar failures. */
    signature: string;
    exceptionType?: string;
    /** Reliable application source frame (`file` or `file::symbol`) when available. */
    sourceFrame?: string;
    /** Privacy-safe concise sample headline (raw error stays preserved on ScenarioExecution/StepExecution). */
    sampleMessage: string;
    /** True when missing exception/message detail prevented safe merging with other scenarios. */
    isAmbiguous: boolean;
}

export interface FailureCluster {
    /** Deterministic versioned fingerprint ID (`fp:v1:<16-char sha256 hex>`). */
    id: string;
    fingerprint: string;
    fingerprintVersion: typeof FAILURE_FINGERPRINT_VERSION;
    signature: string;
    exceptionType?: string;
    sourceFrame?: string;
    sampleMessage: string;
    isAmbiguous: boolean;
    count: number;
    scenarioIds: string[];
}

export type AmbiguousComparisonReason =
    | 'duplicate_in_current'
    | 'duplicate_in_previous'
    | 'duplicate_in_both';

export interface AmbiguousComparisonMatch {
    comparisonKey: string;
    label: string;
    currentScenarioIds: string[];
    previousScenarioIds: string[];
    reason: AmbiguousComparisonReason;
}

export type RunComparability = 'full' | 'partial' | 'non_comparable';

export type ComparisonIncompatibilityReason =
    | 'different_workspace'
    | 'different_framework'
    | 'different_mode'
    | 'different_environment'
    | 'no_common_cases'
    | 'zero_baseline'
    | 'partial_selection'
    | 'scope_changed'
    | 'ambiguous_identities';

export interface ComparisonOutcomeTransition {
    readonly scenarioId: string;
    readonly previousScenarioId: string;
    readonly label: string;
    readonly previousStatus: ExecutionStatus;
    readonly currentStatus: ExecutionStatus;
    readonly previousAnnotation?: ExecutionOutcomeAnnotation;
    readonly currentAnnotation?: ExecutionOutcomeAnnotation;
    readonly previousFailureOrigin?: ExecutionFailureOrigin;
    readonly currentFailureOrigin?: ExecutionFailureOrigin;
}

export interface PytestOutcomeSummary {
    readonly xfail: number;
    readonly xpass: number;
    readonly strictXpass: number;
    readonly setupFailures: number;
    readonly teardownFailures: number;
    readonly collectionFailures: number;
    readonly scenarioBodyFailures: number;
    readonly stepFailures: number;
}

export interface RunComparisonDelta {
    previousRunId: string;
    previousSequenceNumber: number;
    previousRunName: string;
    comparability: RunComparability;
    comparabilityReasons: ComparisonIncompatibilityReason[];
    /** True only when the caller explicitly requested a cross-framework parity comparison. */
    isCrossFramework?: boolean;
    previousFramework?: string;
    currentFramework?: string;
    passRateDelta?: number;
    passRateDenominator: number;
    commonCurrentPassed: number;
    commonPreviousPassed: number;
    durationDeltaMs?: number;
    wallClockCurrentMs?: number;
    wallClockPreviousMs?: number;
    wallClockDeltaMs?: number;
    commonAccumulatedCurrentMs?: number;
    commonAccumulatedPreviousMs?: number;
    commonAccumulatedDurationDeltaMs?: number;
    commonMeasuredDurationCount: number;
    commonTimingIncomplete: boolean;
    matchedCount: number;
    commonScenarioIds: string[];
    regressionScenarioIds: string[];
    fixedScenarioIds: string[];
    stillFailingScenarioIds: string[];
    /** Common cases that remained expected failures (`xfail`) across both runs (not classified as unknown). */
    xfailScenarioIds?: string[];
    /** Explicit outcome/annotation/failure-origin transitions (and cross-framework differences). */
    outcomeTransitions?: ComparisonOutcomeTransition[];
    addedScenarioIds: string[];
    removedScenarioIds: string[];
    notSelectedScenarioIds: string[];
    unknownScenarioIds: string[];
    ambiguousScenarioIds: string[];
    ambiguousMatches: AmbiguousComparisonMatch[];
    unmatchedScenarioIds: string[];
    removedPreviousScenarioIds: string[];
}

export interface ScenarioOutlineRowResult {
    scenarioId: string;
    rowIndex: number;
    line?: number;
    status: ExecutionStatus;
    durationMs?: number;
    columns: string[];
    values: string[];
    exampleLabel?: string;
    tags?: string[];
    isSelected: boolean;
    canNavigate: boolean;
    canRerun: boolean;
    canDebug: boolean;
    sourceFreshness?: ScenarioSourceFreshness;
    isStaleNavigation: boolean;
    hasMissingMetadata: boolean;
    /** Optional 0-based column indices in `columns` whose values were missing from row metadata. */
    missingColumnIndices?: number[];
    /** Optional runtime runner nodeid (e.g. pytest `tests/t.py::test_fn[custom-id]`). */
    runtimeNodeId?: string;
    /** Optional custom parameter ID (e.g. pytest `callspec.id`). */
    customParameterId?: string;
    /** Optional binding label distinguishing multiple Python bindings for the same Examples row. */
    bindingName?: string;
    /** Optional framework-normalized outcome annotation (e.g. `xfail`, `xpass`, `strict_xpass`). */
    outcomeAnnotation?: ExecutionOutcomeAnnotation;
    /** Optional failure phase/origin (e.g. `setup`, `teardown`, `scenario_body`, `step`). */
    failureOrigin?: ExecutionFailureOrigin;
}

export const OUTLINE_SMALL_SAMPLE_THRESHOLD = 3;

export interface OutlineRowFilterOptions {
    /** Case-insensitive search query matching the existing outline search box semantics. */
    search?: string;
    /** Status filter matching the existing outline status dropdown (`'all'`, `'passed'`, `'failed'`, etc.). */
    statusFilter?: string;
}

export interface OutlineParameterValueBucket {
    /** Exact raw parameter value observed in the Examples table. */
    value: string;
    /** Total matching rows carrying this parameter value (sample size `n`). */
    total: number;
    /** Definitively executed rows (`passed + failedTotal`). */
    executed: number;
    passed: number;
    failed: number;
    errored: number;
    failedTotal: number;
    skipped: number;
    notExecuted: number;
    unknown: number;
    cancelled: number;
    running: number;
    pending: number;
    /** Percentage of executed rows that passed (`undefined` when `executed === 0`). */
    passRatePercent?: number;
    /** Percentage of executed rows that failed (`undefined` when `executed === 0`). */
    failRatePercent?: number;
    /** True when `total < OUTLINE_SMALL_SAMPLE_THRESHOLD` (`n < 3`). */
    isSmallSample: boolean;
    /** True when multiple rows share this exact parameter value (`total > 1`). */
    hasDuplicateValues: boolean;
    /** Scenario IDs of rows contributing to this bucket for exact reconciliation. */
    scenarioIds: string[];
}

export interface OutlineParameterInsights {
    /** Structured parameter column names available across the Scenario Outline. */
    availableParameters: string[];
    /** Selected parameter name currently being summarized. */
    selectedParameter?: string;
    /** True when `selectedParameter` exists in at least one structured column list. */
    parameterFound: boolean;
    /** Total rows in the currently evaluated (filtered or full) slice. */
    totalRows: number;
    /** Total rows across the entire Scenario Outline before active row filters. */
    unfilteredTotalRows: number;
    /** True when active row filters narrowed the evaluated slice. */
    isFiltered: boolean;
    /** Number of rows in the evaluated slice that have a non-empty value for `selectedParameter`. */
    coveredRowCount: number;
    /** Number of rows in the evaluated slice missing `selectedParameter` (missing column, missing metadata, or blank cell). */
    missingRowCount: number;
    /** Subset of `missingRowCount` whose cells were explicitly empty or whitespace-only. */
    emptyValueRowCount: number;
    /** Total distinct non-empty parameter values observed in the evaluated slice. */
    distinctValueCount: number;
    /** True when `totalRows < OUTLINE_SMALL_SAMPLE_THRESHOLD` or any bucket has `total < OUTLINE_SMALL_SAMPLE_THRESHOLD`. */
    hasSmallSample: boolean;
    /** Descriptive counts grouped by parameter value, sorted deterministically. */
    buckets: OutlineParameterValueBucket[];
    /** Truthful, strictly non-causal descriptive note stating scope and sample limitations. */
    descriptiveNotice: string;
}

export interface OutlineParameterInsightsOptions {
    /** Explicit parameter column name to group by; defaults to the first informative structured column. */
    parameterName?: string;
    /** Existing row filters (`outlineSearch` / `outlineStatusFilter`) to reuse for reconciliation. */
    filter?: OutlineRowFilterOptions;
}

export interface ScenarioOutlineExamplesBlockResult {
    groupKey: string;
    groupName: string;
    groupIndex: number;
    groupLine?: number;
    columns: string[];
    rows: ScenarioOutlineRowResult[];
    passedCount: number;
    failedCount: number;
    skippedCount: number;
    otherCount: number;
}

export interface ScenarioOutlineResultsView {
    outlineScenarioId: string;
    outlineName: string;
    featureName: string;
    featureUri?: string;
    totalRows: number;
    /** Count of distinct Gherkin Examples source rows represented (may be less than `totalRows` when fixtures or multiple bindings multiply invocations). */
    distinctSourceRowCount?: number;
    /** True when at least one Examples row produced multiple runtime invocations (e.g. parametrized fixture or duplicate bindings). */
    hasMultipleInvocationsPerRow?: boolean;
    /** True when multiple distinct code bindings executed rows of this Scenario Outline. */
    hasMultipleBindings?: boolean;
    isPartialSelection: boolean;
    blocks: ScenarioOutlineExamplesBlockResult[];
}

export interface ExecutionSelectionState {
    runId?: string;
    tab: InspectorTab;
    scenarioId?: string;
    exampleId?: string;
    stepId?: string;
    showOutput: boolean;
}

/**
 * Serializable Inspector UI filter and view preferences preserved across tab switches
 * and panel close/reopen cycles inside the current VS Code session.
 */
export interface InspectorUiState {
    mapFilter: string;
    mapSearch: string;
    mapTagFilter: string;
    mapViewMode: 'auto' | 'list' | 'grid' | 'features';
    mapSort: 'default' | 'slowest' | 'failures' | 'name';
    featureSort: 'default' | 'failures' | 'slowest' | 'passRate' | 'name';
    failedSummaryView: 'auto' | 'grouped' | 'scenarios';
    perfView: 'cumulative' | 'scenarios' | 'steps';
    timelineSearch: string;
    timelineStatusFilter: string;
    timelineSort: 'order' | 'slowest' | 'failures' | 'name';
    outlineSearch: string;
    outlineStatusFilter: string;
    selectedStepId?: string;
    failureSearch: string;
    failureClusterId: string;
    regressionsOnly: boolean;
    outputScope: 'run' | 'scenario';
    outputSearch: string;
    collapsedSections?: {
        map?: boolean;
        failed?: boolean;
        features?: boolean;
        perf?: boolean;
    };
}

export function createDefaultInspectorUiState(): InspectorUiState {
    return {
        mapFilter: 'all',
        mapSearch: '',
        mapTagFilter: '',
        mapViewMode: 'auto',
        mapSort: 'default',
        featureSort: 'default',
        failedSummaryView: 'auto',
        perfView: 'cumulative',
        timelineSearch: '',
        timelineStatusFilter: 'all',
        timelineSort: 'order',
        outlineSearch: '',
        outlineStatusFilter: 'all',
        selectedStepId: undefined,
        failureSearch: '',
        failureClusterId: 'all',
        regressionsOnly: false,
        outputScope: 'run',
        outputSearch: '',
        collapsedSections: {
            map: false,
            failed: false,
            features: false,
            perf: false
        }
    };
}

export type NormalizedExecutionEvent =
    | {
          type: 'run_started';
          runId: string;
          name: string;
          framework: string;
          mode: 'run' | 'debug';
          workspaceId: string;
          workspaceName?: string;
          projectName?: string;
          capabilities: ExecutionCapabilities;
          selection?: RunSelectionMetadata;
          fingerprint?: ExecutionFingerprint;
          sourceSnapshots?: Readonly<Record<string, SourceFileSnapshot>>;
          totalSelected: number;
          timestamp: number;
      }
    | {
          type: 'run_metadata_updated';
          runId: string;
          frameworkVersion?: string;
      }
    | {
          type: 'scenario_enqueued';
          runId: string;
          scenario: {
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
          };
      }
    | {
          type: 'scenario_started';
          runId: string;
          scenarioId: string;
          /** Parent Scenario Outline TestItem ID when this scenario represents an Examples row. */
          outlineScenarioId?: string;
          testItemId?: string;
          featureId?: string;
          featureName?: string;
          featureUri?: string;
          ruleName?: string;
          scenarioName?: string;
          exampleId?: string;
          exampleGroup?: string;
          exampleGroupIndex?: number;
          exampleGroupLine?: number;
          exampleRowIndex?: number;
          exampleLabel?: string;
          exampleRowValues?: string;
          exampleColumns?: string[];
          exampleValues?: string[];
          isOutlineExample?: boolean;
          tags?: string[];
          line?: number;
          runtimeNodeId?: string;
          customParameterId?: string;
          bindingName?: string;
          executionIdentity?: HistoricalExecutionIdentitySnapshot;
          timestamp?: number;
      }
    | {
          type: 'step_started';
          runId: string;
          scenarioId: string;
          stepId: string;
          index?: number;
          keyword?: string;
          text: string;
          location?: SourceLocationRef;
          timestamp?: number;
          isHook?: boolean;
          hookKind?: string;
          origin?: StepOrigin;
          isBackground?: boolean;
      }
    | {
          type: 'step_finished';
          runId: string;
          scenarioId: string;
          stepId: string;
          index?: number;
          keyword?: string;
          text: string;
          status: ExecutionStatus;
          durationMs?: number;
          timingSource?: TimingProvenance;
          startTime?: number;
          endTime?: number;
          location?: SourceLocationRef;
          implementationLocation?: SourceLocationRef;
          implementationId?: string;
          implementationName?: string;
          implementationPattern?: string;
          error?: ExecutionError;
          output?: string;
          isHook?: boolean;
          hookKind?: string;
          origin?: StepOrigin;
          isBackground?: boolean;
      }
    | {
          type: 'scenario_finished';
          runId: string;
          scenarioId: string;
          status: ExecutionStatus;
          durationMs?: number;
          timingSource?: TimingProvenance;
          endTime?: number;
          error?: ExecutionError;
          skipReason?: string;
          outcomeAnnotation?: ExecutionOutcomeAnnotation;
          failurePhase?: ExecutionFailurePhase;
          failureOrigin?: ExecutionFailureOrigin;
          timingComplete?: boolean;
      }
    | {
          type: 'output_appended';
          runId: string;
          scenarioId?: string;
          text: string;
      }
    | {
          type: 'run_cancelled';
          runId: string;
          timestamp: number;
      }
    | {
          type: 'run_errored';
          runId: string;
          error: ExecutionError;
          timestamp: number;
      }
    | {
          type: 'run_finished';
          runId: string;
          status?: ExecutionRunStatus;
          timestamp: number;
      };

export type MetadataState = 'available' | 'empty' | 'unavailable' | 'unsupported';

export interface ExecutionMetadataAvailability {
    steps: MetadataState;
    stepDurations: MetadataState;
    stepTimestamps: MetadataState;
    hookDurations: MetadataState;
    structuredAssertionDiff: MetadataState;
    executionLogs: MetadataState;
    stepOutput: MetadataState;
    sourceNavigation: MetadataState;
    debugging: MetadataState;
    outlineExampleGranularity: MetadataState;
    /** True when a run ended with unreported selected cases, unknown/not-executed cases, or missing timings on executed cases. */
    isIncompleteRun: boolean;
    /** True when at least one scenario in the run has no recorded source URI. */
    hasMissingSources: boolean;
    /** True when no discovered scenario in the run has a recorded source URI. */
    allSourcesMissing: boolean;
    /** True when at least one non-deleted scenario can be rerun via source location and framework capabilities. */
    hasRerunnableScenarios: boolean;
    /** True when at least one non-deleted failed scenario can be rerun. */
    hasRerunnableFailures: boolean;
}

const SAFE_BOOLEAN_SELECTION_FLAGS = new Set([
    '--no-skipped',
    '--stop',
    '--wip',
    '-x',
    '--exitfirst'
]);

const SENSITIVE_VALUE_FLAGS = new Set([
    '-d',
    '--define',
    '--password',
    '--passwd',
    '--secret',
    '--token',
    '--api-key',
    '--apikey',
    '--auth-token',
    '--client-secret',
    '--private-key',
    '--userdata'
]);

const SECRET_LIKE_TOKEN_PATTERN =
    /(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|auth[_-]?token|bearer|private[_-]?key|client[_-]?secret|credential|ghp_|github_pat_|gho_|sk-[a-z0-9]|akia[0-9a-z]{12}|eyj[a-z0-9_-]{8,}\.eyj|:\/\/[^/\s:@]+:[^/\s@]+@)/i;

const SAFE_TAG_EXPRESSION_PATTERN = /^[@A-Za-z0-9_.,~()\s-]{1,128}$/;
const SAFE_STAGE_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const SAFE_LANG_PATTERN = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})?$/;
const SAFE_VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+\-\s/]{0,63}$/;
const SAFE_PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:()-]{0,63}$/;

export const OMITTED_SELECTION_FILTER_SUMMARY = 'Filtered (filter details omitted)';

export interface SafeSelectionFilterOptions {
    readonly framework?: string;
}

export interface SafeSelectionFilterExtraction {
    safeFilters: string[];
    omittedUnsafeArgs: boolean;
    /** True whenever a selection-narrowing filter argument was detected, even if its value was omitted for privacy. */
    hasSelectionFilter: boolean;
    /** Count of selection-narrowing filters whose values could not be published safely. */
    omittedFilterCount: number;
}

/**
 * Formats a public, privacy-safe selection filter summary from an extraction
 * result. Never falls back to raw command-line arguments when filter values
 * were omitted for privacy.
 */
export function buildSafeSelectionFilterSummary(
    extracted: SafeSelectionFilterExtraction
): string | undefined {
    if (extracted.safeFilters.length > 0) {
        if (extracted.omittedFilterCount > 0) {
            return `${extracted.safeFilters.join(' ')} (+${extracted.omittedFilterCount} omitted filter${extracted.omittedFilterCount === 1 ? '' : 's'})`;
        }
        return extracted.safeFilters.join(' ');
    }
    if (extracted.hasSelectionFilter) {
        return OMITTED_SELECTION_FILTER_SUMMARY;
    }
    return undefined;
}

const BEHAVE_OMITTED_SELECTION_FLAGS = new Set([
    '--name',
    '--include',
    '--exclude',
    '-i',
    '-e'
]);

/**
 * Extracts strictly allowlisted Gherkin/Behave/pytest selection filters from
 * raw command-line arguments while tracking whether any selection-narrowing
 * filter was active independently of whether its value is safe to publish.
 * Arbitrary flags, userdata (`-D`/`--define`), raw paths, and secret-like
 * values are unconditionally excluded from `safeFilters` and flagged via
 * `omittedUnsafeArgs: true`.
 */
export function extractSafeSelectionFilters(
    args: readonly string[] | undefined,
    options?: SafeSelectionFilterOptions
): SafeSelectionFilterExtraction {
    if (!args || args.length === 0) {
        return {
            safeFilters: [],
            omittedUnsafeArgs: false,
            hasSelectionFilter: false,
            omittedFilterCount: 0
        };
    }

    const safe: string[] = [];
    let omittedUnsafeArgs = false;
    let hasSelectionFilter = false;
    let omittedFilterCount = 0;
    const isPytestFramework =
        typeof options?.framework === 'string' &&
        options.framework.toLowerCase().includes('pytest');

    const isSafeTagValue = (val: string): boolean => {
        const trimmed = val.trim();
        return (
            trimmed.length > 0 &&
            SAFE_TAG_EXPRESSION_PATTERN.test(trimmed) &&
            !SECRET_LIKE_TOKEN_PATTERN.test(trimmed)
        );
    };

    const isSafeFlagValue = (flag: string, val: string): boolean => {
        const trimmed = val.trim();
        if (!trimmed || SECRET_LIKE_TOKEN_PATTERN.test(trimmed)) {
            return false;
        }
        if (flag === '--tags' || flag === '-t' || flag === '-m' || flag === '-k') {
            return isSafeTagValue(trimmed);
        }
        if (flag === '--stage') {
            return SAFE_STAGE_PATTERN.test(trimmed);
        }
        if (flag === '--lang') {
            return SAFE_LANG_PATTERN.test(trimmed);
        }
        return false;
    };

    const isOmittedSelectionFlag = (flagLower: string): boolean =>
        BEHAVE_OMITTED_SELECTION_FLAGS.has(flagLower) ||
        (!isPytestFramework && flagLower === '-n');

    for (let i = 0; i < args.length; i++) {
        const raw = typeof args[i] === 'string' ? args[i].trim() : '';
        if (!raw) {
            continue;
        }
        if (raw === '--') {
            for (let j = i + 1; j < args.length; j++) {
                if (typeof args[j] === 'string' && args[j].trim().length > 0) {
                    omittedUnsafeArgs = true;
                    break;
                }
            }
            break;
        }

        // Pytest-specific selection filter normalization (-m, -k in separated/=/attached forms, and --deselect)
        const parsedPytestFilter = parsePytestFilterArgAt(args, i);
        if (parsedPytestFilter) {
            if (parsedPytestFilter.expression.length > 0) {
                hasSelectionFilter = true;
                if (
                    (parsedPytestFilter.flag === '-m' || parsedPytestFilter.flag === '-k') &&
                    isSafePytestFilterExpression(parsedPytestFilter.expression)
                ) {
                    safe.push(`${parsedPytestFilter.flag}=${parsedPytestFilter.expression}`);
                } else {
                    omittedUnsafeArgs = true;
                    omittedFilterCount++;
                }
            } else {
                omittedUnsafeArgs = true;
            }
            i += parsedPytestFilter.consumedTokens - 1;
            continue;
        }

        const lower = raw.toLowerCase();

        // Allowlisted boolean flags
        if (SAFE_BOOLEAN_SELECTION_FLAGS.has(lower)) {
            safe.push(lower);
            if (lower === '--wip') {
                hasSelectionFilter = true;
            }
            continue;
        }

        // Explicitly reject sensitive flags (and skip their following value token)
        if (SENSITIVE_VALUE_FLAGS.has(lower)) {
            omittedUnsafeArgs = true;
            if (i + 1 < args.length) {
                i++;
            }
            continue;
        }

        // Handle `--flag=value` forms
        const eqIdx = raw.indexOf('=');
        if (eqIdx > 0) {
            const flagPart = raw.slice(0, eqIdx).trim().toLowerCase();
            const valPart = raw.slice(eqIdx + 1).trim();
            const canonicalFlag = flagPart === '-t' ? '--tags' : flagPart;
            if (isOmittedSelectionFlag(canonicalFlag)) {
                omittedUnsafeArgs = true;
                if (valPart.length > 0) {
                    hasSelectionFilter = true;
                    omittedFilterCount++;
                }
            } else if (canonicalFlag === '--tags' || canonicalFlag === '--stage' || canonicalFlag === '--lang') {
                const narrowsSelection = canonicalFlag === '--tags' || canonicalFlag === '--stage';
                if (narrowsSelection && valPart.length > 0) {
                    hasSelectionFilter = true;
                }
                if (isSafeFlagValue(canonicalFlag, valPart)) {
                    safe.push(`${canonicalFlag}=${valPart}`);
                } else {
                    omittedUnsafeArgs = true;
                    if (narrowsSelection && valPart.length > 0) {
                        omittedFilterCount++;
                    }
                }
            } else {
                omittedUnsafeArgs = true;
            }
            continue;
        }

        // Handle non-allowlisted Behave selection filters (`--name`, `--include`, `--exclude`, `-n`, `-i`, `-e`)
        if (isOmittedSelectionFlag(lower)) {
            const nextVal = i + 1 < args.length && typeof args[i + 1] === 'string' ? args[i + 1].trim() : '';
            omittedUnsafeArgs = true;
            if (nextVal && !nextVal.startsWith('-')) {
                hasSelectionFilter = true;
                omittedFilterCount++;
                i++;
            }
            continue;
        }

        // Handle `--flag value` two-token forms for strictly allowlisted Behave flags
        const canonicalFlag = lower === '-t' ? '--tags' : lower;
        if (canonicalFlag === '--tags' || canonicalFlag === '--stage' || canonicalFlag === '--lang') {
            const narrowsSelection = canonicalFlag === '--tags' || canonicalFlag === '--stage';
            const nextVal = i + 1 < args.length && typeof args[i + 1] === 'string' ? args[i + 1].trim() : '';
            if (nextVal && !nextVal.startsWith('-')) {
                if (narrowsSelection) {
                    hasSelectionFilter = true;
                }
                if (isSafeFlagValue(canonicalFlag, nextVal)) {
                    safe.push(`${canonicalFlag}=${nextVal}`);
                } else {
                    omittedUnsafeArgs = true;
                    if (narrowsSelection) {
                        omittedFilterCount++;
                    }
                }
                i++;
            } else {
                omittedUnsafeArgs = true;
            }
            continue;
        }

        // Skip value token for known non-filter pytest value flags so their argument is not misclassified
        if (PYTEST_NON_FILTER_VALUE_FLAGS.has(raw)) {
            omittedUnsafeArgs = true;
            const nextVal = i + 1 < args.length && typeof args[i + 1] === 'string' ? args[i + 1].trim() : '';
            if (nextVal && !nextVal.startsWith('-')) {
                i++;
            }
            continue;
        }

        // Any other argument (arbitrary flags, file paths, -Dkey=val, unknown tokens) is excluded by allowlist
        omittedUnsafeArgs = true;
    }

    const deduped = Array.from(new Set(safe)).sort((a, b) => a.localeCompare(b));
    return {
        safeFilters: deduped,
        omittedUnsafeArgs,
        hasSelectionFilter,
        omittedFilterCount
    };
}

/**
 * Sanitizes an execution profile identifier against a strict allowlist so raw
 * filesystem paths, usernames, and credentials can never enter fingerprints.
 */
export function sanitizeSafeProfileIdentifier(raw: string | undefined, fallback: string): string {
    const trimmed = (raw ?? '').trim();
    if (
        trimmed.length > 0 &&
        SAFE_PROFILE_PATTERN.test(trimmed) &&
        !SECRET_LIKE_TOKEN_PATTERN.test(trimmed) &&
        !trimmed.includes('/') &&
        !trimmed.includes('\\')
    ) {
        return trimmed;
    }
    const cleanFallback = (fallback || 'default:run').trim().toLowerCase().replace(/[^a-z0-9._:()-]+/g, '-');
    return SAFE_PROFILE_PATTERN.test(cleanFallback) ? cleanFallback : 'default:run';
}

/**
 * Builds an immutable, strictly allowlisted ExecutionFingerprint (`efp:v1:<16-hex>`).
 * Extra non-allowlisted runtime properties (e.g. raw `env`, `secrets`, `rawArgs`) are
 * ignored completely, and unavailable fields remain explicitly `undefined` / `'unknown'`.
 */
export function buildExecutionFingerprint(input: ExecutionFingerprintInput): ExecutionFingerprint {
    const rawFramework = typeof input.framework === 'string' ? input.framework.trim() : '';
    const framework = (rawFramework && !SECRET_LIKE_TOKEN_PATTERN.test(rawFramework))
        ? rawFramework.slice(0, 64)
        : 'Unknown';

    const rawVersion = typeof input.frameworkVersion === 'string' ? input.frameworkVersion.trim() : '';
    const frameworkVersion = rawVersion && SAFE_VERSION_PATTERN.test(rawVersion) && !SECRET_LIKE_TOKEN_PATTERN.test(rawVersion)
        ? rawVersion
        : undefined;

    const rawProject = typeof input.project === 'string' ? input.project.trim() : '';
    let project: string | undefined;
    if (rawProject && !SECRET_LIKE_TOKEN_PATTERN.test(rawProject) && !rawProject.includes('://')) {
        const redactedHomeProject = rawProject
            .replace(/\b[A-Za-z]:[\\/]Users[\\/][^\\/\s"':;]+/gi, '<home>')
            .replace(/(?:\/Users\/|\/home\/)[^/\s"':;]+/gi, '<home>');
        const cleanedProject = redactedHomeProject.replace(/[\\/]+/g, ' ').trim().slice(0, 120);
        if (cleanedProject.length > 0) {
            project = cleanedProject;
        }
    }

    const modeSuffix = input.mode === 'debug' ? 'debug' : 'run';
    const defaultProfile = `${framework.toLowerCase().replace(/[^a-z0-9._-]+/g, '-') || 'unknown'}:${modeSuffix}`;
    const profile = sanitizeSafeProfileIdentifier(input.profile, defaultProfile);

    const selectedCount = typeof input.selectedCount === 'number' && Number.isFinite(input.selectedCount) && input.selectedCount >= 0
        ? Math.floor(input.selectedCount)
        : 0;

    let safeFilters: string[] = [];
    let omittedUnsafeArgs = Boolean(input.omittedUnsafeArgs);
    let hasSelectionFilter = false;
    if (input.additionalArgs !== undefined) {
        const extracted = extractSafeSelectionFilters(input.additionalArgs, { framework });
        safeFilters = extracted.safeFilters;
        omittedUnsafeArgs = omittedUnsafeArgs || extracted.omittedUnsafeArgs;
        hasSelectionFilter = extracted.hasSelectionFilter;
    } else if (input.safeFilters !== undefined) {
        const extracted = extractSafeSelectionFilters(input.safeFilters, { framework });
        safeFilters = extracted.safeFilters;
        omittedUnsafeArgs = omittedUnsafeArgs || extracted.omittedUnsafeArgs;
        hasSelectionFilter = extracted.hasSelectionFilter;
    }
    const selectionKind: RunSelectionKind =
        input.selectionKind === 'full' && !hasSelectionFilter ? 'full' : 'partial';

    const frozenFilters = Object.freeze([...safeFilters]);
    const selection: ExecutionFingerprintSelection = Object.freeze({
        kind: selectionKind,
        selectedCount,
        safeFilters: frozenFilters,
        omittedUnsafeArgs
    });

    const canonicalPayload = JSON.stringify([
        EXECUTION_FINGERPRINT_VERSION,
        framework.toLowerCase(),
        frameworkVersion ?? '',
        project ?? '',
        profile,
        selection.kind,
        selection.selectedCount,
        selection.safeFilters
    ]);
    const digest = crypto.createHash('sha256').update(canonicalPayload).digest('hex').slice(0, 16);

    return Object.freeze({
        version: EXECUTION_FINGERPRINT_VERSION,
        id: `${EXECUTION_FINGERPRINT_VERSION}:${digest}`,
        framework,
        frameworkVersion,
        project,
        profile,
        selection
    });
}

/**
 * Formats an ExecutionFingerprint into a concise, truthful human-readable
 * string with explicit `Unknown` labels for unavailable fields.
 */
export function formatExecutionFingerprintSummary(fp: ExecutionFingerprint): string {
    const fwPart = `${fp.framework} ${fp.frameworkVersion ?? '(version unknown)'}`;
    const projPart = `project ${fp.project ?? 'Unknown'}`;
    const selFilters = fp.selection.safeFilters.length > 0 ? ` · filters: ${fp.selection.safeFilters.join(' ')}` : '';
    const omittedPart = fp.selection.omittedUnsafeArgs ? ' · unsafe/arbitrary args omitted' : '';
    return `${fp.id} · ${fwPart} · ${projPart} · profile ${fp.profile} · ${fp.selection.kind} (${fp.selection.selectedCount} selected)${selFilters}${omittedPart}`;
}

export function createDefaultCapabilities(overrides?: Partial<ExecutionCapabilities>): ExecutionCapabilities {
    return {
        scenarioStatus: true,
        stepStatus: false,
        stepDurations: false,
        stepTimestamps: false,
        hookDurations: false,
        structuredAssertionDiff: false,
        executionLogs: false,
        stepOutput: false,
        sourceNavigation: false,
        debugging: false,
        outlineExampleGranularity: false,
        ...overrides
    };
}

/**
 * Sanitizes an ExecutionError without fabricating missing expected/actual values.
 * Empty or whitespace-only expected/actual strings are stripped to undefined, and
 * if only one side of a diff is present both are omitted so UI never invents the other.
 */
export function sanitizeExecutionError(error: ExecutionError | undefined): ExecutionError | undefined {
    if (!error) {
        return undefined;
    }
    const rawExpected = typeof error.expected === 'string' ? error.expected.trim() : '';
    const rawActual = typeof error.actual === 'string' ? error.actual.trim() : '';
    const hasBothSides = rawExpected.length > 0 && rawActual.length > 0;
    return {
        ...error,
        message: typeof error.message === 'string' ? error.message : '',
        expected: hasBothSides ? error.expected : undefined,
        actual: hasBothSides ? error.actual : undefined
    };
}


export const LEGAL_RUN_TRANSITIONS: Readonly<Record<ExecutionRunStatus, readonly ExecutionRunStatus[]>> = {
    starting: ['running', 'passed', 'failed', 'cancelled', 'errored'],
    running: ['passed', 'failed', 'cancelled', 'errored'],
    passed: [],
    failed: [],
    cancelled: [],
    errored: []
};

export const LEGAL_SCENARIO_TRANSITIONS: Readonly<Record<ExecutionStatus, readonly ExecutionStatus[]>> = {
    pending: ['running', 'passed', 'failed', 'errored', 'skipped', 'not_executed', 'unknown', 'cancelled', 'undefined', 'ambiguous'],
    running: ['passed', 'failed', 'errored', 'skipped', 'not_executed', 'unknown', 'cancelled', 'undefined', 'ambiguous'],
    passed: [],
    failed: [],
    errored: [],
    skipped: [],
    not_executed: [],
    unknown: [],
    cancelled: [],
    undefined: [],
    ambiguous: []
};

export const LEGAL_STEP_TRANSITIONS: Readonly<Record<ExecutionStatus, readonly ExecutionStatus[]>> = {
    pending: ['running', 'passed', 'failed', 'errored', 'skipped', 'not_executed', 'unknown', 'cancelled', 'undefined', 'ambiguous'],
    running: ['passed', 'failed', 'errored', 'skipped', 'not_executed', 'unknown', 'cancelled', 'undefined', 'ambiguous'],
    passed: [],
    failed: [],
    errored: [],
    skipped: [],
    not_executed: [],
    unknown: [],
    cancelled: [],
    undefined: [],
    ambiguous: []
};

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set<ExecutionRunStatus>([
    'passed',
    'failed',
    'cancelled',
    'errored'
]);

const TERMINAL_EXECUTION_STATUSES: ReadonlySet<string> = new Set<ExecutionStatus>([
    'passed',
    'failed',
    'errored',
    'skipped',
    'not_executed',
    'unknown',
    'cancelled',
    'undefined',
    'ambiguous'
]);

export function canTransitionRunStatus(from: ExecutionRunStatus, to: ExecutionRunStatus): boolean {
    const allowed = Object.prototype.hasOwnProperty.call(LEGAL_RUN_TRANSITIONS, from)
        ? LEGAL_RUN_TRANSITIONS[from]
        : undefined;
    return Boolean(allowed && allowed.includes(to));
}

export function canTransitionScenarioStatus(from: ExecutionStatus, to: ExecutionStatus): boolean {
    const allowed = Object.prototype.hasOwnProperty.call(LEGAL_SCENARIO_TRANSITIONS, from)
        ? LEGAL_SCENARIO_TRANSITIONS[from]
        : undefined;
    return Boolean(allowed && allowed.includes(to));
}

export function canTransitionStepStatus(from: ExecutionStatus, to: ExecutionStatus): boolean {
    const allowed = Object.prototype.hasOwnProperty.call(LEGAL_STEP_TRANSITIONS, from)
        ? LEGAL_STEP_TRANSITIONS[from]
        : undefined;
    return Boolean(allowed && allowed.includes(to));
}

export function normalizeStatus(rawStatus: string | undefined | null): ExecutionStatus {
    const normalized = String(rawStatus ?? '').trim().toLowerCase();
    switch (normalized) {
        case 'passed':
        case 'pass':
        case 'ok':
            return 'passed';
        case 'failed':
        case 'fail':
        case 'failure':
            return 'failed';
        case 'error':
        case 'errored':
        case 'hook_error':
            return 'errored';
        case 'skipped':
        case 'skip':
            return 'skipped';
        case 'not_executed':
        case 'not-executed':
        case 'not executed':
        case 'untested':
        case 'unreached':
            return 'not_executed';
        case 'cancelled':
        case 'canceled':
        case 'aborted':
            return 'cancelled';
        case 'undefined':
            return 'undefined';
        case 'ambiguous':
            return 'ambiguous';
        case 'running':
        case 'executing':
        case 'in_progress':
            return 'running';
        case 'pending':
        case 'queued':
        case 'enqueued':
            return 'pending';
        case 'unknown':
        default:
            return 'unknown';
    }
}

export function isFailureStatus(status: ExecutionStatus): boolean {
    return status === 'failed' || status === 'errored' || status === 'undefined' || status === 'ambiguous';
}

export function isTerminalScenarioStatus(status: ExecutionStatus): boolean {
    return typeof status === 'string' && TERMINAL_EXECUTION_STATUSES.has(status);
}

export function isTerminalStepStatus(status: ExecutionStatus): boolean {
    return typeof status === 'string' && TERMINAL_EXECUTION_STATUSES.has(status);
}

export function isTerminalRunStatus(status: ExecutionRunStatus): boolean {
    return typeof status === 'string' && TERMINAL_RUN_STATUSES.has(status);
}

export function normalizeCanonicalComparisonUri(raw: string | undefined): string {
    return canonicalizeResourceUri(raw);
}


export function normalizeComparisonResource(
    sc: Pick<ScenarioExecution, 'featureUri' | 'featureId' | 'featureName'>
): string {
    const uri = normalizeCanonicalComparisonUri(sc.featureUri);
    if (uri) {
        return uri;
    }
    const featureId = normalizeCanonicalComparisonUri(sc.featureId);
    if (featureId) {
        return featureId;
    }
    return (sc.featureName ?? '').trim();
}

/**
 * Strips ANSI escape sequences safely from untrusted execution output.
 */
export function stripAnsi(text: string): string {
    // eslint-disable-next-line no-control-regex
    return text.replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g, '');
}

/**
 * Formats a duration in milliseconds for compact UI display.
 * Returns `undefined` when timing is unavailable so UI never displays fake zeros.
 */
export function formatDurationMs(durationMs: number | undefined): string {
    if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) {
        return '—';
    }
    if (durationMs < 1000) {
        return `${Math.round(durationMs)}ms`;
    }
    const totalSeconds = durationMs / 1000;
    if (totalSeconds < 60) {
        return `${totalSeconds.toFixed(2)}s`;
    }
    const mins = Math.floor(totalSeconds / 60);
    const secs = Math.round(totalSeconds % 60);
    if (mins < 60) {
        return `${mins}m ${secs}s`;
    }
    const hours = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hours}h ${remMins}m`;
}

/**
 * Conservatively extracts structured expected/actual values ONLY when an error
 * message uses an unambiguous structured assertion pattern. Returns undefined
 * otherwise to avoid fabricating values.
 */
export function extractStructuredAssertionDiff(errorText: string): { expected: string; actual: string } | undefined {
    if (!errorText || errorText.length > 16000) {
        return undefined;
    }

    // Pattern 1: Explicit labeled multiline / single-line Expected: ... Actual: ...
    const explicitMatch = errorText.match(
        /(?:^|\n)\s*Expected\s*:\s*([^\r\n]+)\r?\n\s*(?:Actual|Received|Got|But was)\s*:\s*([^\r\n]+)/i
    );
    if (explicitMatch) {
        const expected = explicitMatch[1].trim();
        const actual = explicitMatch[2].trim();
        if (expected.length > 0 && actual.length > 0) {
            return { expected, actual };
        }
    }

    // Pattern 2: Python unittest / pytest style "AssertionError: <actual> != <expected>"
    // Reject compound boolean expressions so multi-clause asserts are not misparsed as expected/actual.
    const pyNeqMatch = errorText.match(/AssertionError:\s*([^\r\n]+?)\s*!=\s*([^\r\n]+?)(?:\r?\n|$)/);
    if (pyNeqMatch) {
        const actual = pyNeqMatch[1].trim();
        const expected = pyNeqMatch[2].trim();
        const isCompound = (val: string): boolean =>
            val.includes('!=') ||
            val.includes('==') ||
            /\b(?:and|or)\b|&&|\|\||;/.test(val);
        if (
            expected.length > 0 &&
            actual.length > 0 &&
            !actual.includes('AssertionError') &&
            !isCompound(actual) &&
            !isCompound(expected)
        ) {
            return { expected, actual };
        }
    }

    // Pattern 3: Natural single-line "Expected [label] <expected>[,] (but )?(got|received|was|found) <actual>"
    // Restricted to explicit quoted values or scalar literals so arbitrary prose is never misparsed.
    const quotedVal = `(?:'[^'\\r\\n]{1,120}'|"[^"\\r\\n]{1,120}")`;
    const scalarVal = `(?:true|false|null|none|undefined|-?\\d+(?:\\.\\d+)?)`;
    const valueAtom = `(?:${quotedVal}|${scalarVal})`;
    const naturalRe = new RegExp(
        `\\bexpected\\b(?:\\s+[a-zA-Z0-9_.-]+){0,4}?\\s+(${valueAtom})\\s*(?:,\\s*|\\s+)(?:but\\s+)?(?:got|received|was|found)\\s+(${valueAtom})(?=[\\s.,;)]|$)`,
        'i'
    );
    const naturalMatch = errorText.match(naturalRe);
    if (naturalMatch) {
        const expected = naturalMatch[1].trim();
        const actual = naturalMatch[2].trim();
        if (expected.length > 0 && actual.length > 0 && expected !== actual) {
            return { expected, actual };
        }
    }

    return undefined;
}

/**
 * Extracts exception type name from common error trace formats (Python, JS, JVM, .NET)
 * when unambiguously present.
 */
export function extractExceptionType(errorText: string): string | undefined {
    if (!errorText) {
        return undefined;
    }
    const lines = errorText.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
        const match = lines[i].match(/^([A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Failure|AssertionError))\b\s*:/);
        if (match) {
            return match[1];
        }
    }
    return undefined;
}

/**
 * Parses file path and line references from stack traces and parser errors:
 * - Python `File "...", line N`
 * - Gherkin/Behave parser errors (`Failed to parse "<path>"` + `at line N`, or `at <path>.feature:N`)
 * - JS/TS/JVM `at ... (path:line:col)`
 */
/**
 * Extracts compact display metadata (`bindingName` and bracketed `customParameterId`)
 * from a pytest runtime `nodeid` without guessing across display names.
 */
export function extractPytestNodeIdDisplayMeta(
    nodeid: string | undefined
): { readonly bindingName?: string; readonly customParameterId?: string } {
    if (!nodeid) {
        return {};
    }
    const trimmed = nodeid.trim();
    if (!trimmed) {
        return {};
    }
    const bracketStart = trimmed.indexOf('[');
    const hasBracket = bracketStart > 0 && trimmed.endsWith(']');
    const basePart = hasBracket ? trimmed.slice(0, bracketStart) : trimmed;
    const customParameterId = hasBracket ? trimmed.slice(bracketStart + 1, -1).trim() || undefined : undefined;
    const parts = basePart.split('::').filter(Boolean);
    const bindingName =
        parts.length >= 2
            ? `${parts[0].split(/[\\/]/).pop() || parts[0]}::${parts.slice(1).join('::')}`
            : parts[0];
    return {
        ...(bindingName ? { bindingName } : {}),
        ...(customParameterId ? { customParameterId } : {})
    };
}

export function extractStackTraceLocations(stackTrace: string): Array<{ filePath: string; line: number; rawLine: string }> {
    const locations: Array<{ filePath: string; line: number; rawLine: string }> = [];
    if (!stackTrace) {
        return locations;
    }

    const lines = stackTrace.split(/\r?\n/);
    let pendingParseFile: string | undefined;
    for (const rawLine of lines) {
        const parseFileMatch = rawLine.match(/Failed to parse\s+"([^"]+)"/i);
        if (parseFileMatch) {
            pendingParseFile = parseFileMatch[1];
            const inlineLineMatch = rawLine.match(/\bat\s+line\s+(\d+)\b/i);
            if (inlineLineMatch) {
                const lineNum = parseInt(inlineLineMatch[1], 10);
                if (Number.isFinite(lineNum) && lineNum > 0) {
                    locations.push({ filePath: pendingParseFile, line: lineNum, rawLine });
                    pendingParseFile = undefined;
                }
            }
            continue;
        }
        if (pendingParseFile) {
            const parseLineMatch = rawLine.match(/\bat\s+line\s+(\d+)\b/i);
            if (parseLineMatch) {
                const lineNum = parseInt(parseLineMatch[1], 10);
                if (Number.isFinite(lineNum) && lineNum > 0) {
                    locations.push({ filePath: pendingParseFile, line: lineNum, rawLine });
                    pendingParseFile = undefined;
                    continue;
                }
            }
        }
        const featureAtLineMatch = rawLine.match(/\bat\s+([^\r\n:"]+\.feature):(\d+)\b/i);
        if (featureAtLineMatch) {
            const lineNum = parseInt(featureAtLineMatch[2], 10);
            if (Number.isFinite(lineNum) && lineNum > 0) {
                locations.push({ filePath: featureAtLineMatch[1].trim(), line: lineNum, rawLine });
                continue;
            }
        }
        const pyMatch = rawLine.match(/File\s+"([^"]+)",\s*line\s+(\d+)/);
        if (pyMatch) {
            const lineNum = parseInt(pyMatch[2], 10);
            if (Number.isFinite(lineNum) && lineNum > 0) {
                locations.push({ filePath: pyMatch[1], line: lineNum, rawLine });
            }
            continue;
        }
        const jsMatch = rawLine.match(/\(?([A-Za-z]:\\[^():\r\n]+|\/[^():\r\n]+):(\d+)(?::\d+)?\)?/);
        if (jsMatch) {
            const lineNum = parseInt(jsMatch[2], 10);
            if (Number.isFinite(lineNum) && lineNum > 0) {
                locations.push({ filePath: jsMatch[1], line: lineNum, rawLine });
            }
            continue;
        }
        // Pytest traceback format: `tests/conftest.py:12: in broken_fixture` or `tests/test_app.py:42: AssertionError`
        const pytestFrameMatch = rawLine.match(/^\s*([^\s:()"']+\.py):(\d+):/);
        if (pytestFrameMatch) {
            const lineNum = parseInt(pytestFrameMatch[2], 10);
            if (Number.isFinite(lineNum) && lineNum > 0) {
                locations.push({ filePath: pytestFrameMatch[1].trim(), line: lineNum, rawLine });
            }
        }
    }
    if (pendingParseFile) {
        locations.push({ filePath: pendingParseFile, line: 1, rawLine: pendingParseFile });
    }
    return locations;
}

