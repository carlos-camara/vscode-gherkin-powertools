import * as crypto from 'crypto';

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

export interface ExecutionError {
    message: string;
    exceptionType?: string;
    stackTrace?: string;
    expected?: string;
    actual?: string;
    location?: SourceLocationRef;
    isHookOrProcessError?: boolean;
}

export type TimingProvenance = 'framework' | 'observed' | 'estimated' | 'unavailable';
export type AggregateTimingProvenance = TimingProvenance | 'mixed';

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
    isHook?: boolean;
    hookKind?: string;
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
    status: ExecutionStatus;
    startTime?: number;
    endTime?: number;
    durationMs?: number;
    timingSource?: TimingProvenance;
    steps: StepExecution[];
    error?: ExecutionError;
    skipReason?: string;
    output: string;
    outputTruncated?: boolean;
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

export type GitDirtyState = 'clean' | 'dirty' | 'unknown';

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
 * Never includes raw environment variables, credentials, tokens, user home paths,
 * or arbitrary command-line arguments.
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
    /** Normalized workspace URI scheme (e.g. `file`, `vscode-remote`); `undefined` indicates unknown. */
    readonly workspaceScheme?: string;
    /** True when the workspace root is non-local (`scheme !== 'file'`), so local Git probing is skipped. */
    readonly isRemoteRoot: boolean;
    /** Short lowercase Git commit SHA (7-12 hex chars) on local Git repositories; `undefined` when unavailable. */
    readonly gitCommit?: string;
    /** Explicit Git working-tree cleanliness state (`clean` | `dirty` | `unknown`). */
    readonly gitDirty: GitDirtyState;
    /** Safe execution profile identifier (never raw paths or secrets). */
    readonly profile: string;
    readonly selection: ExecutionFingerprintSelection;
}

export interface ExecutionFingerprintInput {
    framework?: string;
    frameworkVersion?: string;
    project?: string;
    workspaceScheme?: string;
    isRemoteRoot?: boolean;
    gitCommit?: string;
    gitDirty?: GitDirtyState;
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
    processError?: ExecutionError;
    lateDiagnostics?: LateExecutionDiagnostic[];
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

export interface RunComparisonDelta {
    previousRunId: string;
    previousSequenceNumber: number;
    previousRunName: string;
    comparability: RunComparability;
    comparabilityReasons: ComparisonIncompatibilityReason[];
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
    selectedStepId?: string;
    failureSearch: string;
    failureClusterId: string;
    regressionsOnly: boolean;
    outputScope: 'run' | 'scenario';
    outputSearch: string;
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
        selectedStepId: undefined,
        failureSearch: '',
        failureClusterId: 'all',
        regressionsOnly: false,
        outputScope: 'run',
        outputSearch: ''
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
          };
      }
    | {
          type: 'scenario_started';
          runId: string;
          scenarioId: string;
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
    '--wip'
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
const SAFE_VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,31}$/;
const SAFE_PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:()-]{0,63}$/;
const SAFE_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]{0,31}$/;
const SAFE_GIT_COMMIT_PATTERN = /^[0-9a-f]{7,40}$/i;

/**
 * Extracts strictly allowlisted Gherkin/Behave selection filters from raw
 * command-line arguments. Arbitrary flags, userdata (`-D`/`--define`), raw
 * paths, and secret-like values are unconditionally excluded and flagged via
 * `omittedUnsafeArgs: true`.
 */
export function extractSafeSelectionFilters(
    args: readonly string[] | undefined
): { safeFilters: string[]; omittedUnsafeArgs: boolean } {
    if (!args || args.length === 0) {
        return { safeFilters: [], omittedUnsafeArgs: false };
    }

    const safe: string[] = [];
    let omittedUnsafeArgs = false;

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
        if (flag === '--tags' || flag === '-t') {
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

    for (let i = 0; i < args.length; i++) {
        const raw = typeof args[i] === 'string' ? args[i].trim() : '';
        if (!raw) {
            continue;
        }
        const lower = raw.toLowerCase();

        // Allowlisted boolean flags
        if (SAFE_BOOLEAN_SELECTION_FLAGS.has(lower)) {
            safe.push(lower);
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

        // Handle `--flag=value` forms for strictly allowlisted flags
        const eqIdx = raw.indexOf('=');
        if (eqIdx > 0) {
            const flagPart = raw.slice(0, eqIdx).trim().toLowerCase();
            const valPart = raw.slice(eqIdx + 1).trim();
            const canonicalFlag = flagPart === '-t' ? '--tags' : flagPart;
            if ((canonicalFlag === '--tags' || canonicalFlag === '--stage' || canonicalFlag === '--lang') && isSafeFlagValue(canonicalFlag, valPart)) {
                safe.push(`${canonicalFlag}=${valPart}`);
            } else {
                omittedUnsafeArgs = true;
            }
            continue;
        }

        // Handle `--flag value` two-token forms for strictly allowlisted flags
        const canonicalFlag = lower === '-t' ? '--tags' : lower;
        if (canonicalFlag === '--tags' || canonicalFlag === '--stage' || canonicalFlag === '--lang') {
            const nextVal = i + 1 < args.length && typeof args[i + 1] === 'string' ? args[i + 1].trim() : '';
            if (nextVal && !nextVal.startsWith('-') && isSafeFlagValue(canonicalFlag, nextVal)) {
                safe.push(`${canonicalFlag}=${nextVal}`);
                i++;
            } else {
                omittedUnsafeArgs = true;
                if (nextVal && !nextVal.startsWith('-')) {
                    i++;
                }
            }
            continue;
        }

        // Any other argument (arbitrary flags, file paths, -Dkey=val, unknown tokens) is excluded by allowlist
        omittedUnsafeArgs = true;
    }

    const deduped = Array.from(new Set(safe)).sort((a, b) => a.localeCompare(b));
    return { safeFilters: deduped, omittedUnsafeArgs };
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
        const cleanedProject = rawProject.replace(/[\\/]+/g, ' ').trim().slice(0, 120);
        if (cleanedProject.length > 0) {
            project = cleanedProject;
        }
    }

    const rawScheme = typeof input.workspaceScheme === 'string' ? input.workspaceScheme.trim().toLowerCase() : '';
    const workspaceScheme = rawScheme && SAFE_SCHEME_PATTERN.test(rawScheme) ? rawScheme : undefined;
    const isRemoteRoot = Boolean(input.isRemoteRoot || (workspaceScheme && workspaceScheme !== 'file'));

    let gitCommit: string | undefined;
    let gitDirty: GitDirtyState = 'unknown';
    if (!isRemoteRoot) {
        const rawCommit = typeof input.gitCommit === 'string' ? input.gitCommit.trim() : '';
        if (rawCommit && SAFE_GIT_COMMIT_PATTERN.test(rawCommit)) {
            gitCommit = rawCommit.toLowerCase().slice(0, 12);
        }
        if (input.gitDirty === 'clean' || input.gitDirty === 'dirty') {
            gitDirty = input.gitDirty;
        }
    }

    const modeSuffix = input.mode === 'debug' ? 'debug' : 'run';
    const defaultProfile = `${framework.toLowerCase().replace(/[^a-z0-9._-]+/g, '-') || 'unknown'}:${modeSuffix}`;
    const profile = sanitizeSafeProfileIdentifier(input.profile, defaultProfile);

    const selectionKind: RunSelectionKind = input.selectionKind === 'full' ? 'full' : 'partial';
    const selectedCount = typeof input.selectedCount === 'number' && Number.isFinite(input.selectedCount) && input.selectedCount >= 0
        ? Math.floor(input.selectedCount)
        : 0;

    let safeFilters: string[] = [];
    let omittedUnsafeArgs = Boolean(input.omittedUnsafeArgs);
    if (input.additionalArgs !== undefined) {
        const extracted = extractSafeSelectionFilters(input.additionalArgs);
        safeFilters = extracted.safeFilters;
        omittedUnsafeArgs = omittedUnsafeArgs || extracted.omittedUnsafeArgs;
    } else if (input.safeFilters !== undefined) {
        const extracted = extractSafeSelectionFilters(input.safeFilters);
        safeFilters = extracted.safeFilters;
        omittedUnsafeArgs = omittedUnsafeArgs || extracted.omittedUnsafeArgs;
    }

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
        workspaceScheme ?? '',
        isRemoteRoot ? 'remote' : 'local',
        gitCommit ?? '',
        gitDirty,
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
        workspaceScheme,
        isRemoteRoot,
        gitCommit,
        gitDirty,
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
    const gitPart = fp.isRemoteRoot
        ? `remote root (${fp.workspaceScheme ?? 'non-file'}, git unknown)`
        : (fp.gitCommit ? `commit ${fp.gitCommit} (${fp.gitDirty})` : `git unknown (${fp.gitDirty})`);
    const selFilters = fp.selection.safeFilters.length > 0 ? ` · filters: ${fp.selection.safeFilters.join(' ')}` : '';
    const omittedPart = fp.selection.omittedUnsafeArgs ? ' · unsafe/arbitrary args omitted' : '';
    return `${fp.id} · ${fwPart} · ${projPart} · ${gitPart} · profile ${fp.profile} · ${fp.selection.kind} (${fp.selection.selectedCount} selected)${selFilters}${omittedPart}`;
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

/**
 * Evaluates feature availability across declared framework capabilities and
 * actual recorded run data so every UI view and export can distinguish
 * unsupported, unknown/unavailable, zero, and empty states truthfully.
 */
export function computeExecutionAvailability(
    run: ExecutionRun,
    deletedCanonicalUris?: ReadonlySet<string>
): ExecutionMetadataAvailability {
    const cap = createDefaultCapabilities(run.capabilities);
    const leaves = getExecutableLeafScenarios(run);
    const counts = computeExecutionCounts(run);

    let totalSteps = 0;
    let measuredSteps = 0;
    let hasMonotonicStepTimestamps = false;
    let totalHooks = 0;
    let measuredHooks = 0;
    let hasStepOutput = false;
    let hasAssertionDiff = false;
    let hasAnySourceUri = false;
    let hasMissingSources = false;
    let hasOutlineRows = false;
    let hasRerunnableScenarios = false;
    let hasRerunnableFailures = false;

    for (const sc of leaves) {
        if (sc.isOutlineExample) {
            hasOutlineRows = true;
        }
        const canonicalUri = sc.featureUri ? normalizeCanonicalComparisonUri(sc.featureUri) : '';
        const isDeleted = Boolean(canonicalUri && deletedCanonicalUris?.has(canonicalUri));
        if (sc.featureUri) {
            hasAnySourceUri = true;
            const canRerunThis = !isDeleted && (!sc.isOutlineExample || cap.outlineExampleGranularity);
            if (canRerunThis) {
                hasRerunnableScenarios = true;
                if (isFailureStatus(sc.status)) {
                    hasRerunnableFailures = true;
                }
            }
        } else {
            hasMissingSources = true;
        }

        if (
            sc.error &&
            typeof sc.error.expected === 'string' &&
            sc.error.expected.trim().length > 0 &&
            typeof sc.error.actual === 'string' &&
            sc.error.actual.trim().length > 0
        ) {
            hasAssertionDiff = true;
        }

        for (const st of sc.steps) {
            totalSteps++;
            const validDur = sanitizeDurationMs(st.durationMs);
            if (validDur !== undefined) {
                measuredSteps++;
            }
            if (
                typeof st.startTime === 'number' &&
                typeof st.endTime === 'number' &&
                Number.isFinite(st.startTime) &&
                Number.isFinite(st.endTime) &&
                st.endTime >= st.startTime
            ) {
                hasMonotonicStepTimestamps = true;
            }
            if (st.isHook) {
                totalHooks++;
                if (validDur !== undefined) {
                    measuredHooks++;
                }
            }
            if (typeof st.output === 'string' && st.output.trim().length > 0) {
                hasStepOutput = true;
            }
            if (
                st.error &&
                typeof st.error.expected === 'string' &&
                st.error.expected.trim().length > 0 &&
                typeof st.error.actual === 'string' &&
                st.error.actual.trim().length > 0
            ) {
                hasAssertionDiff = true;
            }
        }
    }

    const hasRunLogs = Boolean(
        (typeof run.output === 'string' && run.output.trim().length > 0) ||
        leaves.some(sc => typeof sc.output === 'string' && sc.output.trim().length > 0)
    );

    const steps: MetadataState = totalSteps > 0
        ? 'available'
        : (cap.stepStatus ? 'empty' : 'unsupported');

    const stepDurations: MetadataState = measuredSteps > 0
        ? 'available'
        : (!cap.stepDurations ? 'unsupported' : (totalSteps === 0 ? 'empty' : 'unavailable'));

    const stepTimestamps: MetadataState = !cap.stepTimestamps
        ? 'unsupported'
        : (hasMonotonicStepTimestamps ? 'available' : (totalSteps === 0 ? 'empty' : 'unavailable'));

    const hookDurations: MetadataState = !cap.hookDurations
        ? 'unsupported'
        : (measuredHooks > 0 ? 'available' : (totalHooks === 0 ? 'empty' : 'unavailable'));

    const structuredAssertionDiff: MetadataState = !cap.structuredAssertionDiff
        ? 'unsupported'
        : (hasAssertionDiff ? 'available' : 'unavailable');

    const executionLogs: MetadataState = hasRunLogs
        ? 'available'
        : (cap.executionLogs ? 'empty' : 'unsupported');

    const stepOutput: MetadataState = hasStepOutput
        ? 'available'
        : (cap.stepOutput ? 'empty' : 'unsupported');

    const sourceNavigation: MetadataState = !cap.sourceNavigation
        ? 'unsupported'
        : (hasAnySourceUri ? 'available' : (leaves.length === 0 ? 'empty' : 'unavailable'));

    const debugging: MetadataState = !cap.debugging
        ? 'unsupported'
        : (hasRerunnableScenarios ? 'available' : (leaves.length === 0 ? 'empty' : 'unavailable'));

    const outlineExampleGranularity: MetadataState = !cap.outlineExampleGranularity
        ? 'unsupported'
        : (hasOutlineRows ? 'available' : 'empty');

    const isTerminal = isTerminalRunStatus(run.status);
    const isIncompleteRun = Boolean(
        isTerminal && (
            counts.unreportedSelected > 0 ||
            counts.unknown > 0 ||
            counts.notExecuted > 0 ||
            counts.pending > 0 ||
            (run.status === 'cancelled' && counts.completed < counts.total) ||
            (run.status === 'errored' && counts.executed === 0 && counts.total > 0)
        )
    );

    return {
        steps,
        stepDurations,
        stepTimestamps,
        hookDurations,
        structuredAssertionDiff,
        executionLogs,
        stepOutput,
        sourceNavigation,
        debugging,
        outlineExampleGranularity,
        isIncompleteRun,
        hasMissingSources,
        allSourcesMissing: leaves.length > 0 && !hasAnySourceUri,
        hasRerunnableScenarios,
        hasRerunnableFailures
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

export function canTransitionRunStatus(from: ExecutionRunStatus, to: ExecutionRunStatus): boolean {
    return LEGAL_RUN_TRANSITIONS[from].includes(to);
}

export function canTransitionScenarioStatus(from: ExecutionStatus, to: ExecutionStatus): boolean {
    return LEGAL_SCENARIO_TRANSITIONS[from].includes(to);
}

export function canTransitionStepStatus(from: ExecutionStatus, to: ExecutionStatus): boolean {
    return LEGAL_STEP_TRANSITIONS[from].includes(to);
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
    return status !== 'pending' && status !== 'running';
}

export function isTerminalStepStatus(status: ExecutionStatus): boolean {
    return status !== 'pending' && status !== 'running';
}

export function isTerminalRunStatus(status: ExecutionRunStatus): boolean {
    return status !== 'starting' && status !== 'running';
}

/**
 * Maps any raw or normalized status into the canonical execution status taxonomy
 * used identically across store, sidebar, Inspector, breakdowns, and exports.
 */
export function classifyExecutionStatus(status: ExecutionStatus | string | undefined | null): ExecutionStatusCategory {
    const normalized = normalizeStatus(status);
    switch (normalized) {
        case 'passed':
            return 'passed';
        case 'failed':
        case 'undefined':
        case 'ambiguous':
            return 'failed';
        case 'errored':
            return 'errored';
        case 'skipped':
            return 'skipped';
        case 'not_executed':
            return 'not_executed';
        case 'cancelled':
            return 'cancelled';
        case 'running':
            return 'running';
        case 'pending':
            return 'pending';
        case 'unknown':
        default:
            return 'unknown';
    }
}

/**
 * Centralized pass-rate formula over definitively executed leaf cases (`passed + failedTotal`).
 * Returns `undefined` when no leaf cases were executed (`executed <= 0`).
 */
export function computePassRatePercent(passed: number, executed: number): number | undefined {
    if (!Number.isFinite(passed) || !Number.isFinite(executed) || executed <= 0) {
        return undefined;
    }
    return Math.round((Math.max(0, passed) / executed) * 1000) / 10;
}

/**
 * Returns the deduplicated executable leaf scenarios for a run:
 * - Each regular `Scenario` counts once.
 * - Each `Scenario Outline` `Examples` row (`isOutlineExample === true`) counts once.
 * - Duplicate entries sharing the same `id` or `testItemId` are deduplicated.
 * - Non-leaf outline parent containers (a non-example entry whose `id`/`scenarioId` matches
 *   the parent `scenarioId` of recorded outline rows) are excluded so outline rows are never
 *   double-counted alongside their parent outline header.
 */
export function getExecutableLeafScenarios(run: Pick<ExecutionRun, 'scenarios'>): ScenarioExecution[] {
    const outlineParentIds = new Set<string>();
    for (const sc of run.scenarios) {
        if (sc.isOutlineExample && sc.scenarioId && sc.scenarioId !== sc.id) {
            outlineParentIds.add(sc.scenarioId);
        }
    }

    const leaves: ScenarioExecution[] = [];
    const seenIds = new Set<string>();
    const seenTestItemIds = new Set<string>();

    for (const sc of run.scenarios) {
        if (!sc.isOutlineExample && outlineParentIds.has(sc.id)) {
            continue;
        }
        if (seenIds.has(sc.id)) {
            continue;
        }
        if (sc.testItemId && seenTestItemIds.has(sc.testItemId)) {
            continue;
        }
        seenIds.add(sc.id);
        if (sc.testItemId) {
            seenTestItemIds.add(sc.testItemId);
        }
        leaves.push(sc);
    }
    return leaves;
}

/**
 * Computes internally consistent execution counters for a run using the single
 * executable leaf denominator (`Math.max(selected, discovered)`) and canonical
 * status taxonomy. Explicitly distinguishes `selected`, `discovered`, `executed`,
 * `failedTotal`, `skipped`, `notExecuted`, `unknown`, and `cancelled`, and ensures
 * exact partition reconciliation with zero active counts on terminal runs.
 */
export function computeExecutionCounts(run: ExecutionRun): ExecutionCounts {
    const leaves = getExecutableLeafScenarios(run);
    let passed = 0;
    let failed = 0;
    let errored = 0;
    let running = 0;
    let pending = 0;
    let skipped = 0;
    let notExecuted = 0;
    let unknown = 0;
    let cancelled = 0;

    for (const scenario of leaves) {
        switch (classifyExecutionStatus(scenario.status)) {
            case 'passed':
                passed++;
                break;
            case 'failed':
                failed++;
                break;
            case 'errored':
                errored++;
                break;
            case 'running':
                running++;
                break;
            case 'skipped':
                skipped++;
                break;
            case 'not_executed':
                notExecuted++;
                break;
            case 'unknown':
                unknown++;
                break;
            case 'cancelled':
                cancelled++;
                break;
            case 'pending':
                pending++;
                break;
        }
    }

    const selected = typeof run.totalSelected === 'number' && Number.isFinite(run.totalSelected) && run.totalSelected > 0
        ? Math.floor(run.totalSelected)
        : 0;
    const discovered = leaves.length;
    const total = Math.max(selected, discovered);
    const unreportedSelected = Math.max(0, selected - discovered);

    const accounted = passed + failed + errored + running + pending + skipped + notExecuted + unknown + cancelled;
    if (accounted < total) {
        const deficit = total - accounted;
        if (run.status === 'cancelled') {
            cancelled += deficit;
        } else if (isTerminalRunStatus(run.status)) {
            notExecuted += deficit;
        } else {
            pending += deficit;
        }
    }

    const failedTotal = failed + errored;
    const executed = passed + failedTotal;
    const completed = passed + failedTotal + skipped + notExecuted + unknown + cancelled;
    const progressPercent = total > 0
        ? Math.min(100, Math.round((completed / total) * 1000) / 10)
        : 0;
    const passRatePercent = computePassRatePercent(passed, executed);

    return {
        total,
        totalSelected: total,
        selected,
        discovered,
        executed,
        passed,
        failed,
        errored,
        failedTotal,
        running,
        pending,
        skipped,
        notExecuted,
        unknown,
        cancelled,
        unreportedSelected,
        completed,
        progressPercent,
        passRatePercent
    };
}

/**
 * Validates that a duration value is a finite, non-negative number.
 * Returns `undefined` for `undefined`, `null`, `NaN`, `Infinity`, or negative values
 * so invalid or skewed timings never silently collapse to `0`.
 */
export function sanitizeDurationMs(value: number | undefined | null): number | undefined {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        return undefined;
    }
    return value;
}

/**
 * Computes an observed elapsed duration from two timestamps, returning `undefined`
 * on missing values, non-finite numbers, or backward clock skew (`endTime < startTime`).
 */
export function computeObservedElapsedMs(
    startTime: number | undefined,
    endTime: number | undefined
): number | undefined {
    if (
        typeof startTime !== 'number' ||
        typeof endTime !== 'number' ||
        !Number.isFinite(startTime) ||
        !Number.isFinite(endTime) ||
        endTime < startTime
    ) {
        return undefined;
    }
    return endTime - startTime;
}

export function aggregateTimingProvenance(
    sources: ReadonlyArray<TimingProvenance | undefined>
): AggregateTimingProvenance {
    const distinct = new Set<TimingProvenance>();
    for (const s of sources) {
        if (s && s !== 'unavailable') {
            distinct.add(s);
        }
    }
    if (distinct.size === 0) {
        return 'unavailable';
    }
    if (distinct.size === 1) {
        return Array.from(distinct)[0];
    }
    return 'mixed';
}

export function formatTimingProvenanceLabel(provenance: AggregateTimingProvenance | undefined): string {
    switch (provenance) {
        case 'framework':
            return 'Framework-measured';
        case 'observed':
            return 'Observed';
        case 'estimated':
            return 'Estimated';
        case 'mixed':
            return 'Mixed';
        default:
            return 'Timing unavailable';
    }
}

/**
 * Computes slowest scenarios, slowest steps, and average scenario duration
 * without conflating wall-clock run duration with summed scenario durations
 * (preserving parallel overlap detection and explicit timing provenance).
 */
export function computePerformanceSummary(run: ExecutionRun, topN: number = 6): PerformanceSummary {
    const leaves = getExecutableLeafScenarios(run);
    const measuredScenarioList: PerformanceSummary['slowestScenarios'] = [];
    const measuredStepList: PerformanceSummary['slowestSteps'] = [];
    const scenarioProvenances: TimingProvenance[] = [];
    const stepProvenances: TimingProvenance[] = [];
    const timedIntervals: Array<{ start: number; end: number }> = [];
    let totalSteps = 0;
    let totalScenarioDurationMs = 0;
    let timingIncomplete = false;

    for (const scenario of leaves) {
        const validScDur = sanitizeDurationMs(scenario.durationMs);
        if (validScDur !== undefined) {
            totalScenarioDurationMs += validScDur;
            scenarioProvenances.push(scenario.timingSource ?? 'observed');
            measuredScenarioList.push({
                scenarioId: scenario.id,
                scenarioName: scenario.scenarioName,
                featureName: scenario.featureName,
                featureUri: scenario.featureUri,
                line: scenario.line,
                exampleLabel: scenario.exampleLabel,
                status: scenario.status,
                durationMs: validScDur
            });
            if (
                typeof scenario.startTime === 'number' &&
                typeof scenario.endTime === 'number' &&
                Number.isFinite(scenario.startTime) &&
                Number.isFinite(scenario.endTime) &&
                scenario.endTime > scenario.startTime
            ) {
                timedIntervals.push({ start: scenario.startTime, end: scenario.endTime });
            }
        } else if (
            isTerminalScenarioStatus(scenario.status) &&
            scenario.status !== 'skipped' &&
            scenario.status !== 'not_executed' &&
            scenario.status !== 'unknown' &&
            scenario.status !== 'cancelled'
        ) {
            timingIncomplete = true;
        }

        if (
            !scenario.timingComplete &&
            isTerminalScenarioStatus(scenario.status) &&
            scenario.status !== 'skipped' &&
            scenario.status !== 'not_executed' &&
            scenario.status !== 'unknown' &&
            scenario.status !== 'cancelled'
        ) {
            timingIncomplete = true;
        }

        for (const step of scenario.steps) {
            totalSteps++;
            const validStDur = sanitizeDurationMs(step.durationMs);
            if (validStDur !== undefined) {
                stepProvenances.push(step.timingSource ?? 'framework');
                measuredStepList.push({
                    scenarioId: scenario.id,
                    scenarioName: scenario.scenarioName,
                    featureName: scenario.featureName,
                    stepId: step.id,
                    stepText: step.keyword ? `${step.keyword.trim()} ${step.text}` : step.text,
                    status: step.status,
                    durationMs: validStDur,
                    location: step.location,
                    implementationLocation: step.implementationLocation
                });
            } else if (
                run.capabilities.stepDurations &&
                (!step.isHook || run.capabilities.hookDurations) &&
                isTerminalStepStatus(step.status) &&
                step.status !== 'skipped' &&
                step.status !== 'not_executed' &&
                step.status !== 'unknown' &&
                step.status !== 'cancelled'
            ) {
                timingIncomplete = true;
            }
        }
    }

    measuredScenarioList.sort((a, b) => b.durationMs - a.durationMs);
    measuredStepList.sort((a, b) => b.durationMs - a.durationMs);

    const measuredScenarios = measuredScenarioList.length;
    const measuredSteps = measuredStepList.length;
    const wallClockDurationMs = sanitizeDurationMs(run.durationMs);
    const wallClockTimingSource: TimingProvenance =
        wallClockDurationMs !== undefined
            ? (run.wallClockTimingSource ?? 'observed')
            : 'unavailable';

    const accumulatedScenarioDurationMs = measuredScenarios > 0 ? Math.round(totalScenarioDurationMs) : undefined;

    // Detect parallel scenario execution via overlapping monotonic intervals or accumulated > wall-clock
    let hasParallelOverlap = false;
    if (timedIntervals.length > 1) {
        timedIntervals.sort((a, b) => a.start - b.start || a.end - b.end);
        let maxEnd = timedIntervals[0].end;
        for (let i = 1; i < timedIntervals.length; i++) {
            if (timedIntervals[i].start < maxEnd) {
                hasParallelOverlap = true;
                break;
            }
            if (timedIntervals[i].end > maxEnd) {
                maxEnd = timedIntervals[i].end;
            }
        }
    }
    if (
        !hasParallelOverlap &&
        wallClockDurationMs !== undefined &&
        accumulatedScenarioDurationMs !== undefined &&
        measuredScenarios > 1 &&
        accumulatedScenarioDurationMs > wallClockDurationMs + 5
    ) {
        hasParallelOverlap = true;
    }

    const hasTimingData = measuredScenarios > 0 || measuredSteps > 0 || wallClockDurationMs !== undefined;

    // Percentile computation from sorted ascending scenario durations
    const ascDurations = measuredScenarioList.map(s => s.durationMs).sort((a, b) => a - b);
    const percentile = (arr: number[], p: number): number | undefined => {
        if (arr.length === 0) {
            return undefined;
        }
        const idx = Math.min(arr.length - 1, Math.max(0, Math.ceil((p / 100) * arr.length) - 1));
        return Math.round(arr[idx]);
    };

    const totalMeasuredStepMs = measuredStepList.reduce((acc, s) => acc + s.durationMs, 0);
    const slowestStepSharePercent =
        measuredStepList.length > 0 && totalMeasuredStepMs > 0
            ? Math.round((measuredStepList[0].durationMs / totalMeasuredStepMs) * 1000) / 10
            : undefined;

    const completedCount = leaves.filter(s => isTerminalScenarioStatus(s.status)).length;
    const throughputScenariosPerSec =
        wallClockDurationMs !== undefined && wallClockDurationMs >= 100 && completedCount > 0
            ? Math.round((completedCount / (wallClockDurationMs / 1000)) * 10) / 10
            : undefined;

    return {
        hasTimingData,
        timingIncomplete: hasTimingData && (timingIncomplete || (leaves.length > 0 && measuredScenarios < leaves.length)),
        wallClockDurationMs,
        wallClockTimingSource,
        scenarioTimingSource: aggregateTimingProvenance(scenarioProvenances),
        stepTimingSource: aggregateTimingProvenance(stepProvenances),
        accumulatedScenarioDurationMs,
        hasParallelOverlap,
        averageScenarioDurationMs: measuredScenarios > 0 ? Math.round(totalScenarioDurationMs / measuredScenarios) : undefined,
        medianScenarioDurationMs: percentile(ascDurations, 50),
        p95ScenarioDurationMs: percentile(ascDurations, 95),
        minScenarioDurationMs: ascDurations.length > 0 ? Math.round(ascDurations[0]) : undefined,
        maxScenarioDurationMs: ascDurations.length > 0 ? Math.round(ascDurations[ascDurations.length - 1]) : undefined,
        throughputScenariosPerSec,
        slowestStepSharePercent,
        totalMeasuredStepDurationMs: measuredSteps > 0 ? Math.round(totalMeasuredStepMs) : undefined,
        measuredScenarios,
        totalScenarios: leaves.length,
        measuredSteps,
        totalSteps,
        slowestScenarios: measuredScenarioList.slice(0, topN),
        slowestSteps: measuredStepList.slice(0, topN)
    };
}

/**
 * Aggregates real executable leaf scenario results by Feature using the canonical
 * status taxonomy so feature totals reconcile strictly with run-level counts.
 */
export function computeFeatureBreakdown(run: ExecutionRun): FeatureBreakdownEntry[] {
    const byFeature = new Map<string, FeatureBreakdownEntry & { measuredDurationSum: number; hasDuration: boolean }>();

    for (const sc of getExecutableLeafScenarios(run)) {
        const resourceKey = normalizeComparisonResource(sc);
        const key = resourceKey || sc.featureId || sc.featureName || 'Feature';
        let entry = byFeature.get(key);
        if (!entry) {
            entry = {
                featureId: sc.featureId || key,
                featureName: sc.featureName || 'Feature',
                featureUri: sc.featureUri,
                total: 0,
                executed: 0,
                passed: 0,
                failed: 0,
                errored: 0,
                failedTotal: 0,
                skipped: 0,
                notExecuted: 0,
                unknown: 0,
                running: 0,
                pending: 0,
                cancelled: 0,
                firstScenarioId: sc.id,
                measuredDurationSum: 0,
                hasDuration: false
            };
            byFeature.set(key, entry);
        }

        entry.total++;
        switch (classifyExecutionStatus(sc.status)) {
            case 'passed':
                entry.passed++;
                break;
            case 'failed':
                entry.failed++;
                if (!entry.firstFailedScenarioId) {
                    entry.firstFailedScenarioId = sc.id;
                }
                break;
            case 'errored':
                entry.errored++;
                if (!entry.firstFailedScenarioId) {
                    entry.firstFailedScenarioId = sc.id;
                }
                break;
            case 'skipped':
                entry.skipped++;
                break;
            case 'not_executed':
                entry.notExecuted++;
                break;
            case 'unknown':
                entry.unknown++;
                break;
            case 'running':
                entry.running++;
                break;
            case 'cancelled':
                entry.cancelled++;
                break;
            case 'pending':
                entry.pending++;
                break;
        }

        const validDur = sanitizeDurationMs(sc.durationMs);
        if (validDur !== undefined) {
            entry.measuredDurationSum += validDur;
            entry.hasDuration = true;
        }
    }

    const entries: FeatureBreakdownEntry[] = [];
    for (const entry of byFeature.values()) {
        const failedTotal = entry.failed + entry.errored;
        const executed = entry.passed + failedTotal;
        entries.push({
            featureId: entry.featureId,
            featureName: entry.featureName,
            featureUri: entry.featureUri,
            total: entry.total,
            executed,
            passed: entry.passed,
            failed: entry.failed,
            errored: entry.errored,
            failedTotal,
            skipped: entry.skipped,
            notExecuted: entry.notExecuted,
            unknown: entry.unknown,
            running: entry.running,
            pending: entry.pending,
            cancelled: entry.cancelled,
            passRatePercent: computePassRatePercent(entry.passed, executed),
            totalDurationMs: entry.hasDuration ? Math.round(entry.measuredDurationSum) : undefined,
            firstFailedScenarioId: entry.firstFailedScenarioId,
            firstScenarioId: entry.firstScenarioId
        });
    }

    // Sort: failing features first, then slowest, then alphabetically
    entries.sort((a, b) => {
        const failDiff = b.failedTotal - a.failedTotal;
        if (failDiff !== 0) {
            return failDiff;
        }
        const durDiff = (b.totalDurationMs ?? -1) - (a.totalDurationMs ?? -1);
        if (durDiff !== 0) {
            return durDiff;
        }
        return a.featureName.localeCompare(b.featureName);
    });

    return entries;
}

/**
 * Resolves a stable, framework-independent implementation identity for a step so
 * performance metrics aggregate parameterized calls by their underlying definition
 * rather than rendered step text, while keeping ambiguous and unresolved steps
 * strictly separated from resolved implementations.
 */
export function resolveStepImplementationIdentity(step: Pick<
    StepExecution,
    'keyword' | 'text' | 'status' | 'implementationId' | 'implementationLocation' | 'implementationName' | 'implementationPattern'
>): {
    implementationId: string;
    resolutionState: StepImplementationResolution;
    displayLabel: string;
    stepText: string;
} {
    const stepText = step.keyword ? `${step.keyword.trim()} ${step.text}`.trim() : step.text.trim();
    const fallbackText = stepText || 'Unnamed step';

    if (step.status === 'ambiguous') {
        return {
            implementationId: `ambiguous:${fallbackText}`,
            resolutionState: 'ambiguous',
            displayLabel: fallbackText,
            stepText: fallbackText
        };
    }

    const explicitId = (step.implementationId ?? '').trim();
    const implUri = step.implementationLocation?.uri
        ? normalizeCanonicalComparisonUri(step.implementationLocation.uri)
        : '';
    const implLine = typeof step.implementationLocation?.line === 'number' && step.implementationLocation.line > 0
        ? Math.floor(step.implementationLocation.line)
        : undefined;
    const implName = (step.implementationName ?? '').trim() || undefined;
    const implPattern = (step.implementationPattern ?? '').trim() || undefined;

    if (step.status !== 'undefined' && (explicitId || implUri)) {
        const stableId = explicitId || (implLine !== undefined
            ? `impl:${implUri}:${implLine}`
            : (implName ? `impl:${implUri}::${implName}` : `impl:${implUri}`));
        const displayLabel = implPattern || implName || fallbackText;
        return {
            implementationId: stableId,
            resolutionState: 'resolved',
            displayLabel,
            stepText: fallbackText
        };
    }

    return {
        implementationId: `unresolved:${fallbackText}`,
        resolutionState: 'unresolved',
        displayLabel: fallbackText,
        stepText: fallbackText
    };
}

function hasOverlappingIntervals(intervals: Array<{ start: number; end: number }>): boolean {
    if (intervals.length <= 1) {
        return false;
    }
    const sorted = intervals.slice().sort((a, b) => a.start - b.start || a.end - b.end);
    let maxEnd = sorted[0].end;
    for (let i = 1; i < sorted.length; i++) {
        if (sorted[i].start < maxEnd) {
            return true;
        }
        if (sorted[i].end > maxEnd) {
            maxEnd = sorted[i].end;
        }
    }
    return false;
}

/**
 * Aggregates step execution performance metrics by stable step implementation identity
 * (e.g., parameterized calls hitting the same Python step definition), separating
 * ambiguous and unresolved steps cleanly and reporting count, measured count, missing
 * durations, total, mean, median (P50), P95, max, and parallel-overlap awareness.
 */
export function computeCumulativeStepCosts(run: ExecutionRun, topN: number = 6): CumulativeStepCost[] {
    const byImpl = new Map<
        string,
        {
            implementationId: string;
            displayLabel: string;
            stepText: string;
            implementationName?: string;
            implementationPattern?: string;
            resolutionState: StepImplementationResolution;
            callCount: number;
            failedCount: number;
            samples: number[];
            totalDurationMs: number;
            maxSingleMs: number;
            variants: Set<string>;
            scenarioIds: Set<string>;
            intervals: Array<{ start: number; end: number }>;
            sampleScenarioId: string;
            sampleStepId: string;
            location?: SourceLocationRef;
            implementationLocation?: SourceLocationRef;
        }
    >();
    let grandTotalMs = 0;
    const runWallClockMs = sanitizeDurationMs(run.durationMs);

    for (const sc of getExecutableLeafScenarios(run)) {
        const scHasInterval =
            typeof sc.startTime === 'number' &&
            typeof sc.endTime === 'number' &&
            Number.isFinite(sc.startTime) &&
            Number.isFinite(sc.endTime) &&
            sc.endTime > sc.startTime;

        for (const st of sc.steps) {
            const validDur = sanitizeDurationMs(st.durationMs);
            const didExecute =
                validDur !== undefined ||
                (run.capabilities.stepDurations && (
                    st.status === 'passed' ||
                    isFailureStatus(st.status) ||
                    st.status === 'unknown'
                ));
            if (!didExecute) {
                continue;
            }

            const identity = resolveStepImplementationIdentity(st);
            if (!identity.stepText) {
                continue;
            }

            if (validDur !== undefined) {
                grandTotalMs += validDur;
            }

            let agg = byImpl.get(identity.implementationId);
            if (!agg) {
                agg = {
                    implementationId: identity.implementationId,
                    displayLabel: identity.displayLabel,
                    stepText: identity.stepText,
                    implementationName: st.implementationName?.trim() || undefined,
                    implementationPattern: st.implementationPattern?.trim() || undefined,
                    resolutionState: identity.resolutionState,
                    callCount: 0,
                    failedCount: 0,
                    samples: [],
                    totalDurationMs: 0,
                    maxSingleMs: -1,
                    variants: new Set<string>(),
                    scenarioIds: new Set<string>(),
                    intervals: [],
                    sampleScenarioId: sc.id,
                    sampleStepId: st.id,
                    location: st.location,
                    implementationLocation: st.implementationLocation
                };
                byImpl.set(identity.implementationId, agg);
            }

            agg.callCount++;
            agg.variants.add(identity.stepText);
            agg.scenarioIds.add(sc.id);
            if (isFailureStatus(st.status)) {
                agg.failedCount++;
            }
            if (!agg.implementationName && st.implementationName?.trim()) {
                agg.implementationName = st.implementationName.trim();
            }
            if (!agg.implementationPattern && st.implementationPattern?.trim()) {
                agg.implementationPattern = st.implementationPattern.trim();
                if (agg.resolutionState === 'resolved') {
                    agg.displayLabel = agg.implementationPattern;
                }
            }
            if (!agg.implementationLocation && st.implementationLocation) {
                agg.implementationLocation = st.implementationLocation;
            }
            if (!agg.location && st.location) {
                agg.location = st.location;
            }

            if (
                typeof st.startTime === 'number' &&
                typeof st.endTime === 'number' &&
                Number.isFinite(st.startTime) &&
                Number.isFinite(st.endTime) &&
                st.endTime > st.startTime
            ) {
                agg.intervals.push({ start: st.startTime, end: st.endTime });
            } else if (scHasInterval) {
                agg.intervals.push({ start: sc.startTime!, end: sc.endTime! });
            }

            if (validDur !== undefined) {
                agg.samples.push(validDur);
                agg.totalDurationMs += validDur;
                if (validDur > agg.maxSingleMs) {
                    agg.maxSingleMs = validDur;
                    agg.sampleScenarioId = sc.id;
                    agg.sampleStepId = st.id;
                    agg.stepText = identity.stepText;
                    if (st.implementationLocation) {
                        agg.implementationLocation = st.implementationLocation;
                    }
                    if (st.location) {
                        agg.location = st.location;
                    }
                }
            }
        }
    }

    const computePct = (sortedAsc: number[], p: number): number | undefined => {
        if (sortedAsc.length === 0) {
            return undefined;
        }
        const idx = Math.min(sortedAsc.length - 1, Math.max(0, Math.ceil((p / 100) * sortedAsc.length) - 1));
        return Math.round(sortedAsc[idx]);
    };

    return Array.from(byImpl.values())
        .sort((a, b) => {
            const aMeasured = a.samples.length > 0 ? 1 : 0;
            const bMeasured = b.samples.length > 0 ? 1 : 0;
            if (bMeasured !== aMeasured) {
                return bMeasured - aMeasured;
            }
            return (
                b.totalDurationMs - a.totalDurationMs ||
                b.callCount - a.callCount ||
                a.implementationId.localeCompare(b.implementationId)
            );
        })
        .slice(0, topN)
        .map(agg => {
            const measuredCount = agg.samples.length;
            const missingDurationCount = Math.max(0, agg.callCount - measuredCount);
            const asc = agg.samples.slice().sort((a, b) => a - b);
            const totalDurationMs = Math.round(agg.totalDurationMs);
            const hasParallelOverlap =
                agg.scenarioIds.size > 1 &&
                (
                    hasOverlappingIntervals(agg.intervals) ||
                    (runWallClockMs !== undefined && totalDurationMs > runWallClockMs + 5)
                );

            return {
                implementationId: agg.implementationId,
                displayLabel: agg.displayLabel,
                stepText: agg.stepText,
                implementationName: agg.implementationName,
                implementationPattern: agg.implementationPattern,
                resolutionState: agg.resolutionState,
                callCount: agg.callCount,
                measuredCount,
                missingDurationCount,
                failedCount: agg.failedCount,
                totalDurationMs,
                averageDurationMs: measuredCount > 0 ? Math.round(agg.totalDurationMs / measuredCount) : 0,
                medianDurationMs: computePct(asc, 50),
                p95DurationMs: computePct(asc, 95),
                maxDurationMs: asc.length > 0 ? Math.round(asc[asc.length - 1]) : undefined,
                sharePercent: grandTotalMs > 0 && measuredCount > 0
                    ? Math.round((agg.totalDurationMs / grandTotalMs) * 1000) / 10
                    : 0,
                hasParallelOverlap,
                distinctVariantCount: agg.variants.size,
                sampleScenarioId: agg.sampleScenarioId,
                sampleStepId: agg.sampleStepId,
                location: agg.location,
                implementationLocation: agg.implementationLocation
            };
        });
}

/**
 * Aggregates real executable leaf scenario outcomes by Gherkin `@tag` using the
 * canonical status taxonomy so tag metrics never conflate skipped, not_executed,
 * cancelled, or unknown cases.
 */
export function computeTagBreakdown(run: ExecutionRun): TagBreakdownEntry[] {
    const map = new Map<string, TagBreakdownEntry & { durSum: number; hasDur: boolean }>();

    for (const sc of getExecutableLeafScenarios(run)) {
        if (!sc.tags || sc.tags.length === 0) {
            continue;
        }
        const uniqueTags = new Set(sc.tags.map(t => t.trim()).filter(Boolean));
        const category = classifyExecutionStatus(sc.status);
        const validDur = sanitizeDurationMs(sc.durationMs);
        for (const tag of uniqueTags) {
            let entry = map.get(tag);
            if (!entry) {
                entry = {
                    tag,
                    total: 0,
                    executed: 0,
                    passed: 0,
                    failed: 0,
                    errored: 0,
                    failedTotal: 0,
                    skipped: 0,
                    notExecuted: 0,
                    unknown: 0,
                    running: 0,
                    pending: 0,
                    cancelled: 0,
                    durSum: 0,
                    hasDur: false
                };
                map.set(tag, entry);
            }
            entry.total++;
            switch (category) {
                case 'passed':
                    entry.passed++;
                    break;
                case 'failed':
                    entry.failed++;
                    break;
                case 'errored':
                    entry.errored++;
                    break;
                case 'skipped':
                    entry.skipped++;
                    break;
                case 'not_executed':
                    entry.notExecuted++;
                    break;
                case 'unknown':
                    entry.unknown++;
                    break;
                case 'running':
                    entry.running++;
                    break;
                case 'pending':
                    entry.pending++;
                    break;
                case 'cancelled':
                    entry.cancelled++;
                    break;
            }
            if (validDur !== undefined) {
                entry.durSum += validDur;
                entry.hasDur = true;
            }
        }
    }

    return Array.from(map.values())
        .map(e => {
            const failedTotal = e.failed + e.errored;
            const executed = e.passed + failedTotal;
            return {
                tag: e.tag,
                total: e.total,
                executed,
                passed: e.passed,
                failed: e.failed,
                errored: e.errored,
                failedTotal,
                skipped: e.skipped,
                notExecuted: e.notExecuted,
                unknown: e.unknown,
                running: e.running,
                pending: e.pending,
                cancelled: e.cancelled,
                passRatePercent: computePassRatePercent(e.passed, executed),
                totalDurationMs: e.hasDur ? Math.round(e.durSum) : undefined
            };
        })
        .sort((a, b) => b.failedTotal - a.failedTotal || b.total - a.total || a.tag.localeCompare(b.tag));
}

/**
 * Shortens absolute or nested file paths inside an error line to their basename
 * (e.g. `"c:\Users\...\features\foo.feature"` -> `foo.feature`) for compact display.
 */
function shortenPathsInErrorLine(line: string): string {
    return line
        .replace(/"(?:[A-Za-z]:[\\/]|\/)[^"\r\n]*?[\\/]([^\\/"\r\n]+)"/g, '"$1"')
        .replace(/\b(?:[A-Za-z]:[\\/]|\/)[^\s:"'\r\n]*?[\\/]([^\\/:\s"'\r\n]+\.(?:feature|py|ts|js|java|cs))/gi, '$1');
}

/**
 * Strips runner startup noise lines (e.g. Behave's `USING RUNNER: ...` preamble)
 * from raw error text while preserving actual diagnostic content.
 */
export function cleanErrorMessageForDisplay(rawMessage: string): string {
    const cleaned = stripAnsi(rawMessage || '').trim();
    if (!cleaned) {
        return '';
    }
    const lines = cleaned.split(/\r?\n/);
    const filtered = lines.filter(l => !/^\s*USING RUNNER:\s*/i.test(l));
    const joined = filtered.join('\n').trim();
    return joined || cleaned;
}

/**
 * Extracts the concise, real error headline from an ExecutionError, skipping
 * runner boilerplate prefixes (`USING RUNNER: ...`, `Step: ...`, Python
 * `Traceback (most recent call last):`, and `File "..."` stack frames) so
 * summaries and clusters show the actual exception.
 */
export function extractErrorHeadline(err?: ExecutionError, fallback: string = 'Execution failed'): string {
    if (!err) {
        return fallback;
    }
    const rawMsg = stripAnsi(err.message || '').trim();
    const rawStack = stripAnsi(err.stackTrace || '').trim();
    const pickFromText = (text: string): string | undefined => {
        if (!text) {
            return undefined;
        }
        const lines = text
            .split(/\r?\n/)
            .map(l => l.trim())
            .filter(Boolean)
            .filter(l => !/^Step:\s*/i.test(l) && !/^USING RUNNER:\s*/i.test(l));
        if (lines.length === 0) {
            return undefined;
        }
        // Combine multi-line ParserError ("Failed to parse <file>:" + "Parser failure ... at line N: ...")
        const parseIdx = lines.findIndex(l => /^ParserError:\s*Failed to parse\s+"([^"]+)"/i.test(l));
        if (parseIdx !== -1) {
            const fileMatch = lines[parseIdx].match(/Failed to parse\s+"([^"]+)"/i);
            const rawFile = fileMatch ? fileMatch[1] : '';
            const baseFile = rawFile.split(/[\\/]/).pop() || rawFile;
            const detailLine = lines.slice(parseIdx + 1).find(l => !/^File\s+"/.test(l) && !/^Traceback\b/i.test(l));
            if (detailLine) {
                const lineMatch = detailLine.match(/\bat\s+line\s+(\d+)\b/i);
                const locTag = baseFile ? (lineMatch ? `${baseFile}:${lineMatch[1]}` : baseFile) : '';
                const compactDetail = detailLine.replace(/^Parser failure\s+in\s+\S+\s+at\s+line\s+\d+:\s*/i, 'syntax error near ');
                return locTag ? `ParserError: ${locTag} — ${compactDetail}` : `ParserError: ${detailLine}`;
            }
            return baseFile ? `ParserError: Failed to parse ${baseFile}` : shortenPathsInErrorLine(lines[parseIdx]);
        }
        const hasTraceback = lines.some(l => /^Traceback \(most recent call last\):/i.test(l));
        if (hasTraceback) {
            // Find the last stack frame so multiline exception messages pick the actual exception
            // header line (e.g. `AssertionError: Checkout mismatch:`) rather than a trailing detail line.
            let lastFrameIdx = -1;
            for (let i = 0; i < lines.length; i++) {
                if (/^File\s+"/.test(lines[i]) || /^at\s+/.test(lines[i])) {
                    lastFrameIdx = i;
                }
            }
            const tailStart = lastFrameIdx >= 0 ? lastFrameIdx + 1 : 0;
            for (let i = tailStart; i < lines.length; i++) {
                const line = lines[i];
                if (/^Traceback \(most recent call last\):/i.test(line) || /^File\s+"/.test(line) || /^[~^]+$/.test(line)) {
                    continue;
                }
                if (/^(?:[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Failure|Warning|Exit)\b\s*(?::|$)|ASSERT FAILED:)/i.test(line)) {
                    const bareHeader = /^[A-Za-z_][A-Za-z0-9_.]*(?:Error|Exception|Failure|Warning|Exit)\s*:\s*$/i.test(line);
                    if (bareHeader && i + 1 < lines.length && !/^[~^]+$/.test(lines[i + 1])) {
                        return shortenPathsInErrorLine(`${line} ${lines[i + 1]}`);
                    }
                    return shortenPathsInErrorLine(line);
                }
            }
            for (let i = lines.length - 1; i >= 0; i--) {
                const line = lines[i];
                if (!/^Traceback \(most recent call last\):/i.test(line) && !/^File\s+"/.test(line) && !/^[~^]+$/.test(line)) {
                    return shortenPathsInErrorLine(line);
                }
            }
        }
        const nonFrame = lines.find(l => !/^File\s+"/.test(l) && !/^at\s+/.test(l) && !/^Traceback\b/i.test(l));
        return shortenPathsInErrorLine(nonFrame || lines[0]);
    };

    const headline = pickFromText(rawMsg) || pickFromText(rawStack);
    if (!headline) {
        return err.exceptionType || fallback;
    }
    if (err.exceptionType && !headline.startsWith(err.exceptionType) && !/^ASSERT FAILED:/i.test(headline)) {
        return `${err.exceptionType}: ${headline}`;
    }
    return headline;
}

/**
 * Redacts sensitive tokens, embedded URL credentials, and local user home paths
 * from failure strings used in fingerprints, group labels, and exported summaries
 * without mutating raw in-memory `ExecutionError` records.
 */
export function redactSensitiveFailureText(text: string): string {
    if (!text) {
        return '';
    }
    return text
        // Local user home directories (Windows & POSIX)
        .replace(/\b[A-Za-z]:[\\/]Users[\\/][^\\/\s"':;]+/gi, '<home>')
        .replace(/(?:\/Users\/|\/home\/)[^/\s"':;]+/gi, '<home>')
        // Embedded URL credentials (scheme://user:pass@host)
        .replace(
            /\b(https?|wss?|ftp|postgres(?:ql)?|mysql|redis|amqp|mongodb(?:\+srv)?):\/\/[^/\s:@]+:[^/\s@]+@/gi,
            '$1://<redacted>@'
        )
        // Bearer / Basic authorization headers
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, '$1 <redacted>')
        // JWT tokens
        .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '<redacted-jwt>')
        // Common VCS / API secret token prefixes
        .replace(/\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16})\b/g, '<redacted-token>')
        // Key-value secret assignments
        .replace(
            /(\b(?:password|passwd|pwd|secret|api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|token)\s*[:=]\s*['"]?)([^'"\s,;}\])]+)(['"]?)/gi,
            '$1<redacted>$3'
        );
}

/**
 * Conservatively normalizes ONLY well-known volatile runtime tokens (UUIDs,
 * ISO-8601 timestamps, hex memory addresses, labeled/prefixed dynamic IDs,
 * 24-64 char hex hashes, and `line N` numbers) for failure fingerprinting.
 * Deliberately preserves HTTP status codes, numeric assertion values, and
 * domain identifiers so distinct failures are never falsely merged.
 */
export function normalizeVolatileFailureTokens(text: string): string {
    if (!text) {
        return '';
    }
    return redactSensitiveFailureText(stripAnsi(text))
        .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '<uuid>')
        .replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, '<timestamp>')
        .replace(/\b0x[0-9a-f]{4,}\b/gi, '<hex>')
        .replace(
            /(\b(?:request|req|trace|correlation|corr|session|sess|transaction|txn|tx|run|job|execution|exec|event|evt|span|object|obj)[_-]?id\s*[:=]\s*['"]?)[A-Za-z0-9_-]{4,}(['"]?)/gi,
            '$1<id>$2'
        )
        .replace(/\b(?:req|trace|corr|span|sess|txn|tx|job|exec|evt)[-_][A-Za-z0-9]{6,}\b/gi, '<id>')
        .replace(/\b[0-9a-f]{24,64}\b/gi, '<hex-id>')
        .replace(/\bline\s+\d+\b/gi, 'line <n>')
        .replace(/\s+/g, ' ')
        .trim();
}

function isFrameworkInternalPath(filePath: string): boolean {
    const norm = filePath.replace(/\\/g, '/').toLowerCase();
    return (
        norm.includes('/site-packages/behave/') ||
        norm.includes('/dist-packages/behave/') ||
        norm.includes('/behave/model.py') ||
        norm.includes('/behave/matchers.py') ||
        norm.includes('/behave/runner.py') ||
        norm.startsWith('<frozen') ||
        norm.includes('importlib')
    );
}

function extractBasenameSafe(rawPathOrUri: string): string {
    const cleaned = rawPathOrUri.trim();
    if (!cleaned) {
        return '';
    }
    const withoutScheme = cleaned.replace(/^file:\/\/\/?/i, '');
    const decoded = (() => {
        try {
            return decodeURIComponent(withoutScheme);
        } catch {
            return withoutScheme;
        }
    })();
    const parts = decoded.split(/[\\/]/).filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : decoded;
}

/**
 * Extracts a reliable, privacy-safe application source frame (`file` or `file::symbol`)
 * from stack traces, step implementation locations, or error locations without leaking
 * user home paths or brittle line numbers.
 */
function extractReliableErrorSource(
    err: ExecutionError | undefined,
    failedStep: StepExecution | undefined
): string | undefined {
    const stackText = stripAnsi(err?.stackTrace || err?.message || '').trim();
    if (stackText) {
        const pyFrames: Array<{ filePath: string; funcName?: string }> = [];
        for (const rawLine of stackText.split(/\r?\n/)) {
            const pyMatch = rawLine.match(/File\s+"([^"]+)",\s*line\s+\d+(?:,\s*in\s+([^\r\n]+))?/);
            if (pyMatch) {
                pyFrames.push({
                    filePath: pyMatch[1].trim(),
                    funcName: pyMatch[2]?.trim()
                });
                continue;
            }
            const jsMatch = rawLine.match(/\bat\s+(?:([^\s(]+)\s+)?\(?([A-Za-z]:\\[^():\r\n]+|\/[^():\r\n]+):\d+(?::\d+)?\)?/);
            if (jsMatch) {
                pyFrames.push({
                    filePath: jsMatch[2].trim(),
                    funcName: jsMatch[1]?.trim()
                });
            }
        }
        // Prefer deepest non-framework application frame (Python tracebacks list deepest frame last)
        for (let i = pyFrames.length - 1; i >= 0; i--) {
            const frame = pyFrames[i];
            if (!isFrameworkInternalPath(frame.filePath)) {
                const file = extractBasenameSafe(frame.filePath);
                if (file) {
                    return frame.funcName && frame.funcName !== '<module>'
                        ? `${file}::${frame.funcName}`
                        : file;
                }
            }
        }
        if (pyFrames.length > 0) {
            const last = pyFrames[pyFrames.length - 1];
            const file = extractBasenameSafe(last.filePath);
            if (file) {
                return last.funcName && last.funcName !== '<module>'
                    ? `${file}::${last.funcName}`
                    : file;
            }
        }
    }

    if (failedStep?.implementationLocation?.uri) {
        const file = failedStep.implementationLocation.displayPath || extractBasenameSafe(failedStep.implementationLocation.uri);
        if (file) {
            return file;
        }
    }

    if (err?.location?.uri) {
        const file = err.location.displayPath || extractBasenameSafe(err.location.uri);
        if (file) {
            return file;
        }
    }

    return undefined;
}

const GENERIC_UNCHARACTERIZED_MESSAGES = new Set([
    'execution failed',
    'scenario failed',
    'step failed',
    'failed',
    'error',
    'errored',
    'unknown',
    'unknown error',
    'assertion failed'
]);

/**
 * Builds a deterministic, versioned failure fingerprint (`fp:v1:<hash>`) from
 * reliable exception, message, and source fields while conservatively normalizing
 * only known volatile tokens and applying privacy redaction.
 *
 * Raw errors on `scenario.error` and `step.error` are never mutated. Ambiguous or
 * uncharacterized failures (missing exception and missing/generic message) are
 * scoped per scenario so unrelated failures are never falsely merged.
 */
export function buildFailureSignature(scenario: ScenarioExecution): FailureFingerprint {
    const failedStep = scenario.steps.find(st => isFailureStatus(st.status));
    const err = failedStep?.error || scenario.error;
    const rawMsg = stripAnsi(err?.message || '').trim();
    const rawStack = stripAnsi(err?.stackTrace || '').trim();

    const fallbackLabel = `${scenario.status} (no error message)`;
    const rawHeadline = extractErrorHeadline(err, fallbackLabel);
    const exceptionType = err?.exceptionType || extractExceptionType(rawMsg) || extractExceptionType(rawStack);
    const sourceFrame = extractReliableErrorSource(err, failedStep);

    const safeHeadline = redactSensitiveFailureText(rawHeadline);
    const normalizedHeadline = normalizeVolatileFailureTokens(rawHeadline);

    // Determine whether we have enough reliable signal to group similar failures safely
    const strippedDetail = exceptionType
        ? normalizedHeadline.replace(new RegExp(`^${exceptionType.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*:?\\s*`, 'i'), '').trim()
        : normalizedHeadline;
    const lowerDetail = strippedDetail.toLowerCase();
    const hasNoErrorContent = !err || (!rawMsg && !rawStack && !exceptionType);
    const isGenericWithoutDetail = !lowerDetail || GENERIC_UNCHARACTERIZED_MESSAGES.has(lowerDetail);
    const isAmbiguous = hasNoErrorContent || (!exceptionType && isGenericWithoutDetail) || (isGenericWithoutDetail && !sourceFrame);

    const truncatedNorm = normalizedHeadline.slice(0, 140);
    const shouldPrefixType = Boolean(
        exceptionType &&
        !truncatedNorm.startsWith(exceptionType) &&
        !(exceptionType === 'AssertionError' && /^ASSERT FAILED:/i.test(truncatedNorm))
    );
    let signature = shouldPrefixType
        ? `${exceptionType}: ${truncatedNorm}`
        : truncatedNorm;

    if (isAmbiguous) {
        const scenarioLabel = scenario.exampleLabel
            ? `${scenario.scenarioName} [${scenario.exampleLabel}]`
            : scenario.scenarioName;
        signature = `${signature} — ${scenarioLabel}`.slice(0, 160);
    }

    const canonicalPayload = JSON.stringify({
        v: FAILURE_FINGERPRINT_VERSION,
        status: classifyExecutionStatus(scenario.status),
        exceptionType: (exceptionType ?? '').trim(),
        sourceFrame: (sourceFrame ?? '').trim().toLowerCase(),
        normalizedMessage: truncatedNorm,
        ambiguousScope: isAmbiguous ? scenario.id : ''
    });
    const digest = crypto.createHash('sha256').update(canonicalPayload, 'utf8').digest('hex').slice(0, 16);
    const fingerprint = `fp:${FAILURE_FINGERPRINT_VERSION}:${digest}`;

    return {
        fingerprint,
        version: FAILURE_FINGERPRINT_VERSION,
        signature,
        exceptionType,
        sourceFrame,
        sampleMessage: safeHeadline.slice(0, 180),
        isAmbiguous
    };
}

/**
 * Groups failed/errored executable leaf scenarios by deterministic versioned
 * failure fingerprints (`similar failures`, not proven root causes). Guarantees
 * zero lost members and exact reconciliation with `computeExecutionCounts(run).failedTotal`.
 */
export function computeFailureClusters(run: ExecutionRun): FailureCluster[] {
    const map = new Map<string, FailureCluster>();

    for (const sc of getExecutableLeafScenarios(run)) {
        if (!isFailureStatus(sc.status)) {
            continue;
        }
        const fp = buildFailureSignature(sc);
        let cluster = map.get(fp.fingerprint);
        if (!cluster) {
            cluster = {
                id: fp.fingerprint,
                fingerprint: fp.fingerprint,
                fingerprintVersion: fp.version,
                signature: fp.signature,
                exceptionType: fp.exceptionType,
                sourceFrame: fp.sourceFrame,
                sampleMessage: fp.sampleMessage,
                isAmbiguous: fp.isAmbiguous,
                count: 0,
                scenarioIds: []
            };
            map.set(fp.fingerprint, cluster);
        }
        cluster.count++;
        cluster.scenarioIds.push(sc.id);
    }

    return Array.from(map.values()).sort(
        (a, b) =>
            b.count - a.count ||
            a.signature.localeCompare(b.signature) ||
            a.fingerprint.localeCompare(b.fingerprint)
    );
}

export function normalizeCanonicalComparisonUri(raw: string | undefined): string {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) {
        return '';
    }
    if (trimmed.toLowerCase().startsWith('file://')) {
        return process.platform === 'linux' ? trimmed : trimmed.toLowerCase();
    }
    return trimmed;
}

function normalizeComparisonResource(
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

function formatComparisonScenarioLabel(sc: ScenarioExecution): string {
    const base = sc.featureName ? `${sc.featureName} > ${sc.scenarioName}` : sc.scenarioName;
    const exParts: string[] = [];
    if (sc.exampleGroup) {
        exParts.push(sc.exampleGroup);
    }
    if (sc.exampleLabel || sc.exampleRowValues) {
        exParts.push(sc.exampleLabel || sc.exampleRowValues || '');
    }
    return exParts.length > 0 ? `${base} [${exParts.join(' · ')}]` : base;
}

/**
 * Computes the cross-run comparison identity for a scenario or Scenario Outline example row.
 *
 * Intentionally distinct from the within-run `ScenarioExecution.id` (which includes line numbers
 * so every executed test case inside a single run stays uniquely addressable):
 * - Scoped by `(project/workspaceId, framework, canonicalResource, ruleName, scenarioName, exampleGroup, exampleRowValues)`.
 * - Excludes fragile line numbers so inserting/deleting lines above a scenario preserves cross-run matching.
 * - Uses structured JSON array serialization so delimiter characters like `::` inside names can never collide.
 */
export function getScenarioComparisonKey(
    sc: ScenarioExecution,
    runContext?: { workspaceId?: string; framework?: string }
): string {
    const project = normalizeCanonicalComparisonUri(runContext?.workspaceId ?? sc.workspaceId);
    const framework = (runContext?.framework ?? sc.framework ?? '').trim().toLowerCase();
    const resource = normalizeComparisonResource(sc);
    const rule = (sc.ruleName ?? '').trim();
    const scenario = (sc.scenarioName ?? '').trim();
    const isExample = Boolean(
        sc.isOutlineExample ||
        sc.exampleGroup ||
        sc.exampleRowValues ||
        (sc.exampleValues && sc.exampleValues.length > 0) ||
        sc.exampleLabel
    );
    const exampleKind = isExample ? 'example' : 'scenario';
    const exampleGroup = isExample ? (sc.exampleGroup ?? '').trim() : '';
    const exampleRow = isExample
        ? (
            sc.exampleValues && sc.exampleValues.length > 0
                ? JSON.stringify({
                      columns: sc.exampleColumns ?? [],
                      values: sc.exampleValues
                  })
                : (sc.exampleRowValues ?? sc.exampleLabel ?? '').trim()
        )
        : '';

    return JSON.stringify([project, framework, resource, rule, scenario, exampleKind, exampleGroup, exampleRow]);
}

function getOutlineIdentityKey(sc: ScenarioExecution): string {
    const resource = normalizeComparisonResource(sc);
    if (sc.scenarioId && sc.scenarioId !== sc.id) {
        return `${resource}::${sc.scenarioId}`;
    }
    return `${resource}::${(sc.ruleName ?? '').trim()}::${sc.scenarioName}`;
}

/**
 * Evaluates whether a historical scenario's recorded source file still matches disk state,
 * without ever mutating or reconstructing historical results from edited files.
 */
export function assessHistoricalSourceFreshness(
    featureUri: string | undefined,
    recordedSnapshot: SourceFileSnapshot | undefined,
    liveProbe: { exists: boolean; contentHash?: string } | undefined
): ScenarioSourceFreshness {
    if (!featureUri || !featureUri.trim()) {
        return {
            state: 'unknown',
            reason: 'Source file identity was not recorded for this execution.'
        };
    }
    if (liveProbe && !liveProbe.exists) {
        return {
            state: 'deleted',
            reason: 'Source feature file was deleted after this execution; historical results are preserved unchanged.'
        };
    }
    if (!recordedSnapshot?.contentHash || !liveProbe?.contentHash) {
        return {
            state: 'unknown',
            reason: 'Original source fingerprint is unavailable; recorded line numbers cannot be verified.'
        };
    }
    if (recordedSnapshot.contentHash !== liveProbe.contentHash) {
        return {
            state: 'modified',
            reason: 'Source feature file was modified after this execution; historical results are unchanged, but line navigation may be stale.'
        };
    }
    return { state: 'current' };
}

/**
 * Builds a structured, framework-independent Scenario Outline Results view grouped by
 * `Examples` blocks in original source order, preserving ordered columns, escaped/long
 * cell values, duplicate rows, row status/duration, exact row line navigation, stale
 * navigation awareness, and capability-gated rerun/debug actions.
 *
 * Returns `undefined` when `selected` is not a Scenario Outline example row.
 */
export function buildScenarioOutlineResults(
    run: ExecutionRun,
    selected: ScenarioExecution,
    options?: {
        isWorkspaceTrusted?: boolean;
        sourceFreshnessByUri?: Readonly<Record<string, ScenarioSourceFreshness>>;
    }
): ScenarioOutlineResultsView | undefined {
    if (!selected.isOutlineExample) {
        return undefined;
    }

    const outlineKey = getOutlineIdentityKey(selected);
    const matchingRows = getExecutableLeafScenarios(run).filter(
        other => other.isOutlineExample && getOutlineIdentityKey(other) === outlineKey
    );
    if (matchingRows.length === 0) {
        return undefined;
    }

    const isActive = !isTerminalRunStatus(run.status);
    const isWorkspaceTrusted = options?.isWorkspaceTrusted !== false;
    const blocksByKey = new Map<
        string,
        {
            groupKey: string;
            groupName: string;
            groupIndex: number;
            groupLine?: number;
            encounterOrder: number;
            columns: string[];
            entries: Array<{ row: ScenarioOutlineRowResult; sortOrder: number; encounterOrder: number }>;
            passedCount: number;
            failedCount: number;
            skippedCount: number;
            otherCount: number;
        }
    >();

    let blockEncounter = 0;
    let rowEncounter = 0;

    for (const sc of matchingRows) {
        const hasGroupIndex = typeof sc.exampleGroupIndex === 'number' && Number.isFinite(sc.exampleGroupIndex);
        const groupIndex = hasGroupIndex ? sc.exampleGroupIndex! : 0;
        const hasGroupName = Boolean(sc.exampleGroup && sc.exampleGroup.trim());
        const groupName = hasGroupName
            ? sc.exampleGroup!.trim()
            : (hasGroupIndex ? `Examples ${groupIndex + 1}` : 'Unknown Examples');
        const groupKey = `${hasGroupIndex ? groupIndex : 'unknown'}::${sc.exampleGroupLine ?? 'na'}::${groupName}`;

        const hasStructuredCols = Array.isArray(sc.exampleColumns) && sc.exampleColumns.length > 0;
        const hasStructuredVals = Array.isArray(sc.exampleValues) && sc.exampleValues.length > 0;
        const fallbackText = (sc.exampleLabel || sc.exampleRowValues || '').trim();
        const missingRowValues = !hasStructuredVals && !fallbackText;
        const rawColumns = hasStructuredCols
            ? [...sc.exampleColumns!]
            : (hasStructuredVals
                ? sc.exampleValues!.map((_, idx) => `Column ${idx + 1}`)
                : ['Example']);
        const rawValues = hasStructuredVals
            ? [...sc.exampleValues!]
            : [fallbackText || 'Unknown'];

        let block = blocksByKey.get(groupKey);
        if (!block) {
            block = {
                groupKey,
                groupName,
                groupIndex,
                groupLine: sc.exampleGroupLine,
                encounterOrder: blockEncounter++,
                columns: [...rawColumns],
                entries: [],
                passedCount: 0,
                failedCount: 0,
                skippedCount: 0,
                otherCount: 0
            };
            blocksByKey.set(groupKey, block);
        } else if (rawColumns.length > block.columns.length) {
            block.columns = [...rawColumns];
        }

        const canonicalUri = normalizeCanonicalComparisonUri(sc.featureUri);
        const sourceFreshness = canonicalUri && options?.sourceFreshnessByUri
            ? options.sourceFreshnessByUri[canonicalUri]
            : (!sc.featureUri ? { state: 'unknown' as const, reason: 'Source file identity was not recorded for this execution.' } : undefined);
        const isDeletedSource = sourceFreshness?.state === 'deleted';
        const isStaleNavigation = sourceFreshness?.state === 'modified' || isDeletedSource;

        const canNavigate = Boolean(
            !isDeletedSource &&
            run.capabilities.sourceNavigation &&
            sc.featureUri &&
            typeof sc.line === 'number' &&
            sc.line > 0
        );
        const canRerun = Boolean(
            !isDeletedSource &&
            isWorkspaceTrusted &&
            !isActive &&
            sc.featureUri &&
            run.capabilities.outlineExampleGranularity
        );
        const canDebug = Boolean(canRerun && run.capabilities.debugging);

        const rowIndex = typeof sc.exampleRowIndex === 'number' && Number.isFinite(sc.exampleRowIndex)
            ? sc.exampleRowIndex
            : block.entries.length;
        const sortOrder = typeof sc.exampleRowIndex === 'number' && Number.isFinite(sc.exampleRowIndex)
            ? sc.exampleRowIndex
            : (typeof sc.line === 'number' ? sc.line : rowEncounter);

        if (sc.status === 'passed') {
            block.passedCount++;
        } else if (isFailureStatus(sc.status)) {
            block.failedCount++;
        } else if (sc.status === 'skipped') {
            block.skippedCount++;
        } else {
            block.otherCount++;
        }

        block.entries.push({
            sortOrder,
            encounterOrder: rowEncounter++,
            row: {
                scenarioId: sc.id,
                rowIndex,
                line: sc.line,
                status: sc.status,
                durationMs: isValidMeasuredDuration(sc.durationMs) ? sc.durationMs : undefined,
                columns: rawColumns,
                values: rawValues,
                exampleLabel: sc.exampleLabel,
                tags: sc.tags ? [...sc.tags] : undefined,
                isSelected: sc.id === selected.id,
                canNavigate,
                canRerun,
                canDebug,
                sourceFreshness,
                isStaleNavigation,
                hasMissingMetadata: missingRowValues || (!hasGroupName && !hasGroupIndex)
            }
        });
    }

    const sortedBlocks: ScenarioOutlineExamplesBlockResult[] = Array.from(blocksByKey.values())
        .sort((a, b) =>
            a.groupIndex - b.groupIndex ||
            (a.groupLine ?? Number.MAX_SAFE_INTEGER) - (b.groupLine ?? Number.MAX_SAFE_INTEGER) ||
            a.encounterOrder - b.encounterOrder
        )
        .map(b => {
            const orderedRows = b.entries
                .sort((a, c) => a.sortOrder - c.sortOrder || a.encounterOrder - c.encounterOrder)
                .map((entry, idx) => {
                    const normalizedValues = b.columns.length > 0
                        ? b.columns.map((_, colIdx) => (
                              colIdx < entry.row.values.length ? entry.row.values[colIdx] : 'Unknown'
                          ))
                        : entry.row.values;
                    return {
                        ...entry.row,
                        rowIndex: typeof entry.row.rowIndex === 'number' ? entry.row.rowIndex : idx,
                        columns: [...b.columns],
                        values: normalizedValues
                    };
                });

            return {
                groupKey: b.groupKey,
                groupName: b.groupName,
                groupIndex: b.groupIndex,
                groupLine: b.groupLine,
                columns: b.columns,
                rows: orderedRows,
                passedCount: b.passedCount,
                failedCount: b.failedCount,
                skippedCount: b.skippedCount,
                otherCount: b.otherCount
            };
        });

    return {
        outlineScenarioId: selected.scenarioId || selected.id,
        outlineName: selected.scenarioName || 'Unknown Scenario',
        featureName: selected.featureName || 'Unknown Feature',
        featureUri: selected.featureUri,
        totalRows: matchingRows.length,
        isPartialSelection: run.selection?.kind === 'partial',
        blocks: sortedBlocks
    };
}

/**
 * Precomputes Scenario Outline Results views keyed by each outline example's `scenarioId`
 * so the Execution Inspector renders grouped Examples tables with zero duplicated logic.
 */
export function buildAllScenarioOutlineResults(
    run: ExecutionRun,
    options?: {
        isWorkspaceTrusted?: boolean;
        sourceFreshnessByUri?: Readonly<Record<string, ScenarioSourceFreshness>>;
    }
): Record<string, ScenarioOutlineResultsView> {
    const byOutlineKey = new Map<string, ScenarioOutlineResultsView>();
    const byScenarioId: Record<string, ScenarioOutlineResultsView> = {};

    for (const sc of getExecutableLeafScenarios(run)) {
        if (!sc.isOutlineExample) {
            continue;
        }
        const outlineKey = getOutlineIdentityKey(sc);
        let view = byOutlineKey.get(outlineKey);
        if (!view) {
            const built = buildScenarioOutlineResults(run, sc, options);
            if (!built) {
                continue;
            }
            view = built;
            byOutlineKey.set(outlineKey, view);
        }
        byScenarioId[sc.id] = view;
    }

    return byScenarioId;
}

function isDefinitiveOutcomeStatus(status: ExecutionStatus): boolean {
    return status === 'passed' || isFailureStatus(status);
}

function isValidMeasuredDuration(durationMs: number | undefined): durationMs is number {
    return typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0;
}

function normalizeEnvironmentId(envId: string | undefined): string {
    return (envId ?? '').trim().toLowerCase();
}

/**
 * Computes real in-session comparison metrics against a previous completed run in the same
 * workspace and framework, classifying runs as `full`, `partial`, or `non_comparable`.
 *
 * Key accuracy guarantees:
 * - Never overwrites colliding cases and never guesses across ambiguous duplicates.
 * - Compares pass-rate and accumulated timing strictly across unambiguously matched common cases
 *   with explicit denominators.
 * - Separates `added`, `removed`, `notSelected`, and `unknown` cases cleanly.
 * - Suppresses wall-clock duration deltas on `partial` or `non_comparable` comparisons so smaller
 *   selections (e.g., smoke vs full suite) never appear as false performance improvements.
 * - Suppresses misleading pass-rate/regression percentages when baseline is zero, non-comparable,
 *   or environments/modes differ.
 */
export function computeRunComparisonDelta(current: ExecutionRun, previous: ExecutionRun | undefined): RunComparisonDelta | undefined {
    if (
        !previous ||
        previous.id === current.id ||
        normalizeCanonicalComparisonUri(previous.workspaceId) !== normalizeCanonicalComparisonUri(current.workspaceId) ||
        previous.framework.trim().toLowerCase() !== current.framework.trim().toLowerCase()
    ) {
        return undefined;
    }

    const prevLeaves = getExecutableLeafScenarios(previous);
    const curLeaves = getExecutableLeafScenarios(current);
    const prevBuckets = new Map<string, ScenarioExecution[]>();
    for (const sc of prevLeaves) {
        const key = getScenarioComparisonKey(sc, previous);
        const bucket = prevBuckets.get(key);
        if (bucket) {
            bucket.push(sc);
        } else {
            prevBuckets.set(key, [sc]);
        }
    }

    const curBuckets = new Map<string, ScenarioExecution[]>();
    for (const sc of curLeaves) {
        const key = getScenarioComparisonKey(sc, current);
        const bucket = curBuckets.get(key);
        if (bucket) {
            bucket.push(sc);
        } else {
            curBuckets.set(key, [sc]);
        }
    }

    const incompatibilityReasons: ComparisonIncompatibilityReason[] = [];
    const differentMode = current.mode !== previous.mode;
    if (differentMode) {
        incompatibilityReasons.push('different_mode');
    }
    const curEnv = normalizeEnvironmentId(current.selection?.environmentId);
    const prevEnv = normalizeEnvironmentId(previous.selection?.environmentId);
    const differentEnvironment = Boolean(curEnv && prevEnv && curEnv !== prevEnv);
    if (differentEnvironment) {
        incompatibilityReasons.push('different_environment');
    }

    const commonPairs: Array<{ cur: ScenarioExecution; prev: ScenarioExecution }> = [];
    const commonScenarioIds: string[] = [];
    const regressionScenarioIds: string[] = [];
    const fixedScenarioIds: string[] = [];
    const stillFailingScenarioIds: string[] = [];
    const unknownScenarioIds: string[] = [];
    const ambiguousScenarioIds: string[] = [];
    const ambiguousMatches: AmbiguousComparisonMatch[] = [];
    const addedScenarioIds: string[] = [];
    const prevOnlyUniqueIds: string[] = [];
    const commonNotExecutedIds: string[] = [];

    for (const [key, curList] of curBuckets.entries()) {
        const prevList = prevBuckets.get(key) ?? [];
        if (curList.length === 1 && prevList.length === 1) {
            const sc = curList[0];
            const prevSc = prevList[0];
            commonPairs.push({ cur: sc, prev: prevSc });
            commonScenarioIds.push(sc.id);

            const curDefinitive = isDefinitiveOutcomeStatus(sc.status);
            const prevDefinitive = isDefinitiveOutcomeStatus(prevSc.status);
            if (!curDefinitive || !prevDefinitive) {
                if (sc.status === 'not_executed' || sc.status === 'pending') {
                    commonNotExecutedIds.push(sc.id);
                } else {
                    unknownScenarioIds.push(sc.id);
                }
            }
            continue;
        }

        if (curList.length > 1 || prevList.length > 1) {
            const reason: AmbiguousComparisonReason =
                curList.length > 1 && prevList.length > 1
                    ? 'duplicate_in_both'
                    : curList.length > 1
                        ? 'duplicate_in_current'
                        : 'duplicate_in_previous';
            for (const sc of curList) {
                ambiguousScenarioIds.push(sc.id);
            }
            ambiguousMatches.push({
                comparisonKey: key,
                label: formatComparisonScenarioLabel(curList[0]),
                currentScenarioIds: curList.map(s => s.id),
                previousScenarioIds: prevList.map(s => s.id),
                reason
            });
            continue;
        }

        // curList.length === 1 && prevList.length === 0 (newly added or renamed scenario)
        addedScenarioIds.push(curList[0].id);
    }

    for (const [key, prevList] of prevBuckets.entries()) {
        if (curBuckets.has(key)) {
            continue;
        }
        if (prevList.length === 1) {
            prevOnlyUniqueIds.push(prevList[0].id);
        } else if (prevList.length > 1) {
            ambiguousMatches.push({
                comparisonKey: key,
                label: formatComparisonScenarioLabel(prevList[0]),
                currentScenarioIds: [],
                previousScenarioIds: prevList.map(s => s.id),
                reason: 'duplicate_in_previous'
            });
        }
    }

    // Separate previous-only scenarios into "not selected" (partial/subset selection such as smoke vs full)
    // versus genuinely "removed" (full suite runs or renames where scope was not simply narrowed).
    const isNarrowedSubsetSelection =
        current.selection?.kind === 'partial' ||
        (
            current.selection?.kind !== 'full' &&
            addedScenarioIds.length === 0 &&
            prevOnlyUniqueIds.length > 0 &&
            curLeaves.length < prevLeaves.length
        );
    const removedScenarioIds: string[] = isNarrowedSubsetSelection ? [] : [...prevOnlyUniqueIds];
    const notSelectedScenarioIds: string[] = isNarrowedSubsetSelection
        ? [...prevOnlyUniqueIds, ...commonNotExecutedIds]
        : [...commonNotExecutedIds];

    const matchedCount = commonPairs.length;
    const prevCounts = computeExecutionCounts(previous);
    const isZeroBaseline = prevLeaves.length === 0 || prevCounts.executed === 0;

    if (isZeroBaseline) {
        incompatibilityReasons.push('zero_baseline');
    }
    if (matchedCount === 0) {
        incompatibilityReasons.push('no_common_cases');
    }

    const isNonComparable = differentMode || differentEnvironment || isZeroBaseline || matchedCount === 0;

    const partialReasons: ComparisonIncompatibilityReason[] = [];
    if (!isNonComparable) {
        if (
            current.selection?.kind === 'partial' ||
            previous.selection?.kind === 'partial' ||
            notSelectedScenarioIds.length > 0
        ) {
            partialReasons.push('partial_selection');
        }
        if (addedScenarioIds.length > 0 || removedScenarioIds.length > 0) {
            partialReasons.push('scope_changed');
        }
        if (ambiguousMatches.length > 0) {
            partialReasons.push('ambiguous_identities');
        }
    }

    const comparability: RunComparability = isNonComparable
        ? 'non_comparable'
        : partialReasons.length > 0
            ? 'partial'
            : 'full';

    const comparabilityReasons: ComparisonIncompatibilityReason[] = isNonComparable
        ? incompatibilityReasons
        : partialReasons;

    // Classify common-case regressions/fixes and common-case pass-rate strictly when comparable
    let passRateDenominator = 0;
    let commonCurrentPassed = 0;
    let commonPreviousPassed = 0;
    let commonMeasuredDurationCount = 0;
    let commonAccCurSum = 0;
    let commonAccPrevSum = 0;

    if (!isNonComparable) {
        for (const { cur, prev } of commonPairs) {
            const curDefinitive = isDefinitiveOutcomeStatus(cur.status);
            const prevDefinitive = isDefinitiveOutcomeStatus(prev.status);
            if (curDefinitive && prevDefinitive) {
                passRateDenominator++;
                if (cur.status === 'passed') {
                    commonCurrentPassed++;
                }
                if (prev.status === 'passed') {
                    commonPreviousPassed++;
                }
                const curFailed = isFailureStatus(cur.status);
                const prevFailed = isFailureStatus(prev.status);
                if (prev.status === 'passed' && curFailed) {
                    regressionScenarioIds.push(cur.id);
                } else if (prevFailed && cur.status === 'passed') {
                    fixedScenarioIds.push(cur.id);
                } else if (prevFailed && curFailed) {
                    stillFailingScenarioIds.push(cur.id);
                }
            }

            if (isValidMeasuredDuration(cur.durationMs) && isValidMeasuredDuration(prev.durationMs)) {
                commonMeasuredDurationCount++;
                commonAccCurSum += cur.durationMs;
                commonAccPrevSum += prev.durationMs;
            }
        }
    }

    const passRateDelta =
        !isNonComparable && passRateDenominator > 0
            ? Math.round(
                  ((commonCurrentPassed / passRateDenominator) * 100 -
                      (commonPreviousPassed / passRateDenominator) * 100) *
                      10
              ) / 10
            : undefined;

    const wallClockCurrentMs = isValidMeasuredDuration(current.durationMs) ? Math.round(current.durationMs) : undefined;
    const wallClockPreviousMs = isValidMeasuredDuration(previous.durationMs) ? Math.round(previous.durationMs) : undefined;
    // Wall-clock duration delta is ONLY reported for full comparable runs so a smaller
    // selection (e.g. smoke vs full suite) never produces a misleading "faster" claim.
    const wallClockDeltaMs =
        comparability === 'full' && wallClockCurrentMs !== undefined && wallClockPreviousMs !== undefined
            ? Math.round(wallClockCurrentMs - wallClockPreviousMs)
            : undefined;

    const commonAccumulatedCurrentMs =
        !isNonComparable && commonMeasuredDurationCount > 0 ? Math.round(commonAccCurSum) : undefined;
    const commonAccumulatedPreviousMs =
        !isNonComparable && commonMeasuredDurationCount > 0 ? Math.round(commonAccPrevSum) : undefined;
    const commonAccumulatedDurationDeltaMs =
        commonAccumulatedCurrentMs !== undefined && commonAccumulatedPreviousMs !== undefined
            ? Math.round(commonAccumulatedCurrentMs - commonAccumulatedPreviousMs)
            : undefined;
    const commonTimingIncomplete = matchedCount > 0 && commonMeasuredDurationCount < matchedCount;

    return {
        previousRunId: previous.id,
        previousSequenceNumber: previous.sequenceNumber,
        previousRunName: previous.name,
        comparability,
        comparabilityReasons,
        passRateDelta,
        passRateDenominator,
        commonCurrentPassed,
        commonPreviousPassed,
        durationDeltaMs: wallClockDeltaMs,
        wallClockCurrentMs,
        wallClockPreviousMs,
        wallClockDeltaMs,
        commonAccumulatedCurrentMs,
        commonAccumulatedPreviousMs,
        commonAccumulatedDurationDeltaMs,
        commonMeasuredDurationCount,
        commonTimingIncomplete,
        matchedCount,
        commonScenarioIds,
        regressionScenarioIds,
        fixedScenarioIds,
        stillFailingScenarioIds,
        addedScenarioIds,
        removedScenarioIds,
        notSelectedScenarioIds,
        unknownScenarioIds,
        ambiguousScenarioIds,
        ambiguousMatches,
        unmatchedScenarioIds: [...addedScenarioIds],
        removedPreviousScenarioIds: [...prevOnlyUniqueIds]
    };
}

/**
 * Formats a clean Markdown execution summary suitable for PR comments or team chat,
 * using strictly real recorded execution metrics.
 */
export function formatExecutionSummaryMarkdown(
    run: ExecutionRun,
    delta?: RunComparisonDelta
): string {
    const counts = computeExecutionCounts(run);
    const perf = computePerformanceSummary(run, 5);
    const clusters = computeFailureClusters(run);
    const availability = computeExecutionAvailability(run);
    const runName = (run.name || '').trim() || 'Unnamed Execution';
    const frameworkName = (run.framework || '').trim() || 'Unknown';
    const passRate = counts.passRatePercent !== undefined
        ? `${counts.passRatePercent.toFixed(1)}%`
        : (counts.total === 0 ? '— (no test cases selected)' : '— (0 executed)');
    const failPart = counts.errored > 0 && counts.failed > 0
        ? `${counts.failedTotal} failed (${counts.failed} failed, ${counts.errored} errored)`
        : (counts.errored > 0 ? `${counts.failedTotal} failed (${counts.errored} errored)` : `${counts.failedTotal} failed`);
    const countParts: string[] = [
        `${counts.passed} passed`,
        failPart,
        `${counts.skipped} skipped`
    ];
    if (counts.notExecuted > 0) {
        countParts.push(`${counts.notExecuted} not executed`);
    }
    if (counts.unknown > 0) {
        countParts.push(`${counts.unknown} unknown`);
    }
    if (counts.cancelled > 0) {
        countParts.push(`${counts.cancelled} cancelled`);
    }
    if (counts.running > 0) {
        countParts.push(`${counts.running} running`);
    }
    if (counts.pending > 0) {
        countParts.push(`${counts.pending} pending`);
    }
    if (counts.unreportedSelected > 0) {
        countParts.push(`${counts.unreportedSelected} unreported`);
    }
    const scopeParts: string[] = [`${counts.executed} executed`];
    if (counts.discovered !== counts.selected) {
        scopeParts.push(`${counts.discovered} discovered`);
    }
    scopeParts.push(`${counts.selected} selected`);
    countParts.push(scopeParts.join(' · '));

    const lines: string[] = [
        `## Gherkin Execution Summary — Run #${run.sequenceNumber} (${runName})`,
        '',
        `- **Status:** ${run.status.toUpperCase()} | **Framework:** ${frameworkName}${run.fingerprint?.frameworkVersion ? ` ${run.fingerprint.frameworkVersion}` : ''} (${run.mode})${run.workspaceName ? ` | **Workspace:** ${run.workspaceName}` : ''}`,
        `- **Pass Rate:** ${passRate} (${countParts.join(', ')})`,
        `- **Wall-Clock Duration:** ${formatDurationMs(perf.wallClockDurationMs)} (${formatTimingProvenanceLabel(perf.wallClockTimingSource)})${perf.hasParallelOverlap && perf.accumulatedScenarioDurationMs !== undefined ? ` | **Accumulated Scenarios (Parallel):** ${formatDurationMs(perf.accumulatedScenarioDurationMs)}` : ''}${perf.totalMeasuredStepDurationMs !== undefined ? ` | **Accumulated Step Time:** ${formatDurationMs(perf.totalMeasuredStepDurationMs)} (${formatTimingProvenanceLabel(perf.stepTimingSource)})` : ''}${perf.medianScenarioDurationMs !== undefined ? ` | **Median Scenario:** ${formatDurationMs(perf.medianScenarioDurationMs)}` : ''}${perf.p95ScenarioDurationMs !== undefined ? ` | **P95:** ${formatDurationMs(perf.p95ScenarioDurationMs)}` : ''}`
    ];

    if (run.fingerprint) {
        lines.push(`- **Fingerprint:** \`${run.fingerprint.id}\` (${formatExecutionFingerprintSummary(run.fingerprint).replace(`${run.fingerprint.id} · `, '')})`);
    }

    if (availability.isIncompleteRun) {
        const incParts: string[] = [];
        if (counts.unreportedSelected > 0) {
            incParts.push(`${counts.unreportedSelected} of ${counts.selected} selected test case(s) unreported`);
        }
        if (counts.unknown > 0) {
            incParts.push(`${counts.unknown} unknown outcome`);
        }
        if (counts.notExecuted > 0) {
            incParts.push(`${counts.notExecuted} not executed`);
        }
        if (incParts.length > 0) {
            lines.push(`- **Completeness:** Incomplete run (${incParts.join(', ')})`);
        }
    }
    if (availability.allSourcesMissing) {
        lines.push('- **Source Locations:** Unavailable (not provided by framework)');
    }

    if (delta) {
        const deltaBits: string[] = [];
        if (delta.comparability === 'non_comparable') {
            deltaBits.push(`non-comparable (${delta.comparabilityReasons.join(', ') || 'incompatible'})`);
        } else if (delta.comparability === 'partial') {
            deltaBits.push(`partial (${delta.matchedCount} common)`);
        }
        if (delta.regressionScenarioIds.length > 0) {
            deltaBits.push(`${delta.regressionScenarioIds.length} new regression(s)`);
        }
        if (delta.fixedScenarioIds.length > 0) {
            deltaBits.push(`${delta.fixedScenarioIds.length} fixed`);
        }
        if (delta.passRateDelta !== undefined && delta.passRateDelta !== 0 && delta.passRateDenominator > 0) {
            const sign = delta.passRateDelta > 0 ? '+' : '';
            deltaBits.push(`${sign}${delta.passRateDelta}% over ${delta.passRateDenominator} common`);
        }
        if (delta.addedScenarioIds.length > 0) {
            deltaBits.push(`+${delta.addedScenarioIds.length} added`);
        }
        if (delta.removedScenarioIds.length > 0) {
            deltaBits.push(`-${delta.removedScenarioIds.length} removed`);
        }
        if (delta.notSelectedScenarioIds.length > 0) {
            deltaBits.push(`${delta.notSelectedScenarioIds.length} not selected`);
        }
        if (delta.unknownScenarioIds.length > 0) {
            deltaBits.push(`${delta.unknownScenarioIds.length} unknown`);
        }
        if (delta.ambiguousScenarioIds.length > 0) {
            deltaBits.push(`${delta.ambiguousScenarioIds.length} ambiguous (not guessed)`);
        }
        if (delta.wallClockDeltaMs !== undefined) {
            const sign = delta.wallClockDeltaMs >= 0 ? '+' : '-';
            deltaBits.push(`wall-clock ${sign}${formatDurationMs(Math.abs(delta.wallClockDeltaMs))}`);
        } else if (delta.commonAccumulatedDurationDeltaMs !== undefined && delta.commonMeasuredDurationCount > 0) {
            const sign = delta.commonAccumulatedDurationDeltaMs >= 0 ? '+' : '-';
            deltaBits.push(
                `common accumulated ${sign}${formatDurationMs(Math.abs(delta.commonAccumulatedDurationDeltaMs))} (${delta.commonMeasuredDurationCount}/${delta.matchedCount} measured)`
            );
        }
        if (deltaBits.length > 0) {
            lines.push(`- **vs Run #${delta.previousSequenceNumber}:** ${deltaBits.join(' · ')}`);
        }
    }

    if (clusters.length > 0) {
        lines.push('', `### Failures (${counts.failedTotal} across ${clusters.length} similar failure group${clusters.length === 1 ? '' : 's'})`);
        for (const c of clusters.slice(0, 10)) {
            const sourceSuffix = c.sourceFrame ? ` · ${c.sourceFrame}` : '';
            lines.push(`- **(${c.count}×)** \`${redactSensitiveFailureText(c.signature)}\` *(${c.fingerprint}${sourceSuffix})*`);
        }
    }

    if (perf.slowestSteps.length > 0) {
        lines.push('', '### Slowest Steps');
        for (const st of perf.slowestSteps.slice(0, 5)) {
            lines.push(`- **${formatDurationMs(st.durationMs)}** — \`${st.stepText}\` *(${st.scenarioName})*`);
        }
    }

    return lines.join('\n');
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
        }
    }
    if (pendingParseFile) {
        locations.push({ filePath: pendingParseFile, line: 1, rawLine: pendingParseFile });
    }
    return locations;
}
