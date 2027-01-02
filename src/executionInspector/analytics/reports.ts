import {
    ComparisonIncompatibilityReason,
    ComparisonOutcomeTransition,
    ExecutionCounts,
    ExecutionFailureOrigin,
    ExecutionFingerprint,
    ExecutionOutcomeAnnotation,
    ExecutionRun,
    ExecutionStatus,
    PytestOutcomeSummary,
    RunComparability,
    RunComparisonDelta,
    TimingProvenance,
    formatDurationMs,
    formatExecutionFingerprintSummary
} from '../core';
import {
    computeCumulativeStepCosts,
    computeExecutionCounts,
    computePerformanceSummary,
    computePytestOutcomeSummary,
    getExecutableLeafScenarios,
    sanitizeDurationMs
} from './statistics';
import {
    computeFailureClusters,
    extractErrorHeadline,
    extractSensitiveExampleValues,
    formatRedactedExampleRowSummary,
    redactSensitiveExampleValuesInText,
    redactSensitiveFailureText
} from './grouping';
import { formatBoundedDisplayLabel } from '../vocabulary';

/**
 * Pure, zero-`vscode` execution report sanitizers and CSV / JSON exporters.
 *
 * Security & correctness invariants:
 * - Zero `vscode` imports (pure, deterministic, directly unit-testable).
 * - Redacts secrets (PEM private keys, Bearer/Basic/JWT/API tokens, HTTP
 *   Authorization/Cookie headers, passwords, user home paths) across every
 *   exported string field without mutating the source `ExecutionRun`.
 * - Neutralizes CSV / spreadsheet formula injection (`CWE-1236`: leading
 *   `=`, `+`, `-`, `@`, `\t`, `\r`, including after leading whitespace or
 *   control characters) on every text cell.
 * - Reconciles totals strictly via `computeExecutionCounts` and preserves
 *   pytest outcome semantics (`xfail`, `xpass`, `strict_xpass`, failure origins),
 *   measured step implementation costs, and historical metadata snapshots.
 */

export const EXECUTION_REPORT_SCHEMA_VERSION = 1 as const;

const FORMULA_LEADING_CHAR_RE = /^[=+\-@\t\r]/;
const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g;

/**
 * Neutralizes spreadsheet formula injection (`CWE-1236`) on untrusted text cells
 * by prefixing a single quote `'` whenever the raw or left-trimmed string starts
 * with a formula trigger (`=`, `+`, `-`, `@`, `\t`, or `\r`).
 */
export function neutralizeSpreadsheetFormula(value: string): string {
    if (!value) {
        return '';
    }
    const strippedControl = value.replace(CONTROL_CHARS_RE, '');
    const leftTrimmed = strippedControl.replace(/^[\t\r\n ]+/, '');
    if (FORMULA_LEADING_CHAR_RE.test(strippedControl) || FORMULA_LEADING_CHAR_RE.test(leftTrimmed)) {
        return `'${strippedControl}`;
    }
    return strippedControl;
}

/**
 * Redacts secrets and local home paths, collapses newlines, removes ASCII control
 * characters, and bounds text length for safe inclusion in JSON / CSV exports.
 */
export function sanitizeExportText(raw: unknown, maxChars: number = 400): string {
    if (typeof raw !== 'string') {
        return '';
    }
    const redacted = redactSensitiveFailureText(raw).replace(CONTROL_CHARS_RE, '');
    const bounded = formatBoundedDisplayLabel(redacted, maxChars, '');
    return bounded;
}

/**
 * Formats a single RFC-4180 CSV field with secret redaction and formula-injection
 * neutralization on text cells. Explicit numeric cells emit finite numbers directly.
 */
export function escapeCsvField(
    raw: unknown,
    options?: { readonly isNumeric?: boolean; readonly maxChars?: number }
): string {
    if (options?.isNumeric) {
        if (typeof raw === 'number' && Number.isFinite(raw)) {
            return String(raw);
        }
        return '';
    }
    const text =
        raw === undefined || raw === null
            ? ''
            : sanitizeExportText(String(raw), options?.maxChars ?? 400);
    const safe = neutralizeSpreadsheetFormula(text);
    if (
        safe.includes(',') ||
        safe.includes('"') ||
        safe.includes('\n') ||
        safe.includes('\r') ||
        safe.startsWith('\'')
    ) {
        return `"${safe.replace(/"/g, '""')}"`;
    }
    return safe;
}

export interface SanitizedReportStepCost {
    readonly implementationId: string;
    readonly displayLabel: string;
    readonly resolutionState: 'resolved' | 'ambiguous' | 'unresolved';
    readonly callCount: number;
    readonly measuredCount: number;
    readonly missingDurationCount: number;
    readonly failedCount: number;
    readonly totalDurationMs?: number;
    readonly averageDurationMs?: number;
    readonly medianDurationMs?: number;
    readonly p95DurationMs?: number;
    readonly maxDurationMs?: number;
    readonly sharePercent: number;
    readonly hasParallelOverlap: boolean;
    readonly distinctVariantCount: number;
}

export interface SanitizedReportScenarioRow {
    readonly id: string;
    readonly featureName: string;
    readonly scenarioName: string;
    readonly status: ExecutionStatus;
    readonly outcomeAnnotation?: ExecutionOutcomeAnnotation;
    readonly failureOrigin?: ExecutionFailureOrigin;
    readonly exampleGroup?: string;
    readonly exampleRowValues?: string;
    readonly bindingName?: string;
    readonly customParameterId?: string;
    readonly durationMs?: number;
    readonly timingSource: TimingProvenance;
    readonly comparisonBucket?: string;
    readonly failureMessage?: string;
}

export interface SanitizedExecutionReportJson {
    readonly schemaVersion: typeof EXECUTION_REPORT_SCHEMA_VERSION;
    readonly run: {
        readonly sequenceNumber: number;
        readonly name: string;
        readonly framework: string;
        readonly frameworkVersion?: string;
        readonly mode: 'run' | 'debug';
        readonly status: ExecutionRun['status'];
        readonly workspaceName?: string;
        readonly startTime: number;
        readonly endTime?: number;
        readonly wallClockDurationMs?: number;
        readonly wallClockTimingSource: TimingProvenance;
        readonly fingerprint?: ExecutionFingerprint;
        readonly fingerprintSummary?: string;
        readonly selectionFilterSummary?: string;
        readonly environmentId?: string;
        readonly historicalSourceSnapshotCount: number;
        readonly historicalSourceHashes: readonly string[];
    };
    readonly counts: ExecutionCounts;
    readonly pytestOutcomes: PytestOutcomeSummary;
    readonly stepImplementationCosts: readonly SanitizedReportStepCost[];
    readonly failureClusters: ReadonlyArray<{
        readonly fingerprint: string;
        readonly count: number;
        readonly signature: string;
        readonly sourceFrame?: string;
        readonly isAmbiguous: boolean;
    }>;
    readonly comparison?: {
        readonly previousSequenceNumber: number;
        readonly previousRunName: string;
        readonly comparability: RunComparability;
        readonly comparabilityReasons: readonly ComparisonIncompatibilityReason[];
        readonly isCrossFramework: boolean;
        readonly previousFramework?: string;
        readonly currentFramework?: string;
        readonly matchedCount: number;
        readonly passRateDelta?: number;
        readonly passRateDenominator: number;
        readonly wallClockDeltaMs?: number;
        readonly commonAccumulatedDurationDeltaMs?: number;
        readonly commonMeasuredDurationCount: number;
        readonly regressionCount: number;
        readonly fixedCount: number;
        readonly stillFailingCount: number;
        readonly xfailCount: number;
        readonly addedCount: number;
        readonly removedCount: number;
        readonly notSelectedCount: number;
        readonly unknownCount: number;
        readonly ambiguousCount: number;
        readonly outcomeTransitions: readonly ComparisonOutcomeTransition[];
    };
    readonly scenarios: readonly SanitizedReportScenarioRow[];
}

function classifyScenarioComparisonBucket(
    scenarioId: string,
    delta: RunComparisonDelta | undefined
): string | undefined {
    if (!delta) {
        return undefined;
    }
    if (delta.regressionScenarioIds.includes(scenarioId)) {
        return 'regression';
    }
    if (delta.fixedScenarioIds.includes(scenarioId)) {
        return 'fixed';
    }
    if (delta.stillFailingScenarioIds.includes(scenarioId)) {
        return 'still_failing';
    }
    if (delta.xfailScenarioIds?.includes(scenarioId)) {
        return 'xfail_unchanged';
    }
    if (delta.outcomeTransitions?.some(t => t.scenarioId === scenarioId)) {
        return delta.isCrossFramework ? 'cross_framework_diff' : 'outcome_transition';
    }
    if (delta.ambiguousScenarioIds.includes(scenarioId)) {
        return 'ambiguous';
    }
    if (delta.addedScenarioIds.includes(scenarioId)) {
        return 'added';
    }
    if (delta.notSelectedScenarioIds.includes(scenarioId)) {
        return 'not_selected';
    }
    if (delta.unknownScenarioIds.includes(scenarioId)) {
        return 'unknown';
    }
    if (delta.commonScenarioIds.includes(scenarioId)) {
        return 'unchanged';
    }
    return undefined;
}

/**
 * Builds a structured, privacy-sanitized, reconciled execution report object
 * preserving historical metadata, pytest outcomes, measured step implementation
 * costs, and explicit comparison comparability without mutating `run`.
 */
export function buildSanitizedExecutionReport(
    run: ExecutionRun,
    delta?: RunComparisonDelta
): SanitizedExecutionReportJson {
    const counts = computeExecutionCounts(run);
    const perf = computePerformanceSummary(run, 10);
    const pytestOutcomes = computePytestOutcomeSummary(run);
    const stepCosts = computeCumulativeStepCosts(run, 10);
    const clusters = computeFailureClusters(run);
    const leaves = getExecutableLeafScenarios(run);

    const snapshotEntries = run.sourceSnapshots ? Object.values(run.sourceSnapshots) : [];
    const historicalSourceHashes = snapshotEntries
        .map(s => s.contentHash)
        .filter((h): h is string => typeof h === 'string' && h.length > 0)
        .sort();

    const runSensitiveValuesSet = new Set<string>();
    for (const sc of leaves) {
        for (const val of extractSensitiveExampleValues(sc.exampleColumns, sc.exampleValues)) {
            if (val.length >= 3) {
                runSensitiveValuesSet.add(val);
            }
        }
    }
    const runSensitiveValues = [...runSensitiveValuesSet].sort((a, b) => b.length - a.length);
    const redactRunText = (raw: unknown, maxChars: number = 400): string =>
        sanitizeExportText(
            typeof raw === 'string' ? redactSensitiveExampleValuesInText(raw, runSensitiveValues) : raw,
            maxChars
        );

    const sanitizedStepCosts: SanitizedReportStepCost[] = stepCosts.map(cost => ({
        implementationId: redactRunText(cost.implementationId, 180),
        displayLabel: redactRunText(cost.displayLabel, 180),
        resolutionState: cost.resolutionState,
        callCount: cost.callCount,
        measuredCount: cost.measuredCount,
        missingDurationCount: cost.missingDurationCount,
        failedCount: cost.failedCount,
        ...(cost.measuredCount > 0
            ? {
                  totalDurationMs: cost.totalDurationMs,
                  averageDurationMs: cost.averageDurationMs,
                  ...(cost.medianDurationMs !== undefined ? { medianDurationMs: cost.medianDurationMs } : {}),
                  ...(cost.p95DurationMs !== undefined ? { p95DurationMs: cost.p95DurationMs } : {}),
                  ...(cost.maxDurationMs !== undefined ? { maxDurationMs: cost.maxDurationMs } : {})
              }
            : {}),
        sharePercent: cost.sharePercent,
        hasParallelOverlap: cost.hasParallelOverlap,
        distinctVariantCount: cost.distinctVariantCount
    }));

    const sanitizedClusters = clusters.map(c => ({
        fingerprint: c.fingerprint,
        count: c.count,
        signature: redactRunText(c.signature, 240),
        ...(c.sourceFrame ? { sourceFrame: redactRunText(c.sourceFrame, 120) } : {}),
        isAmbiguous: c.isAmbiguous
    }));

    const sanitizedScenarios: SanitizedReportScenarioRow[] = leaves.map(sc => {
        const measuredDur =
            sc.timingSource === 'unavailable' ? undefined : sanitizeDurationMs(sc.durationMs);
        const origin = sc.failureOrigin ?? sc.error?.failureOrigin;
        const scSensitiveValues = extractSensitiveExampleValues(sc.exampleColumns, sc.exampleValues);
        const redactScenarioField = (raw: string, maxChars: number): string =>
            sanitizeExportText(redactSensitiveExampleValuesInText(raw, scSensitiveValues), maxChars);
        const failedStep = Array.isArray(sc.steps)
            ? sc.steps.find(st => st && (st.status === 'failed' || st.status === 'errored'))
            : undefined;
        const preferScenarioError =
            Boolean(sc.error) &&
            (origin === 'setup' || origin === 'teardown' || origin === 'collection' || !failedStep);
        const activeError = preferScenarioError ? sc.error : (failedStep?.error || sc.error);
        const rawFailureMsg = sc.error?.message?.trim() ?? '';
        const isRawDiffGuideOnly =
            !rawFailureMsg ||
            rawFailureMsg.split(/\r?\n/).every(line => {
                const trimmed = line.trim();
                return !trimmed || /^(?:\?\s*[\^~+\-\s]+|[\^~+\-=?|]+(?:\s+[\^~+\-=?|]+)*)$/.test(trimmed);
            });
        const resolvedFailureMsg = !isRawDiffGuideOnly
            ? rawFailureMsg
            : (activeError ? extractErrorHeadline(activeError, '') : '');
        const failureMsg = resolvedFailureMsg ? redactScenarioField(resolvedFailureMsg, 300) : undefined;
        const bucket = classifyScenarioComparisonBucket(sc.id, delta);
        const redactedExampleSummary = formatRedactedExampleRowSummary(
            sc.exampleColumns,
            sc.exampleValues,
            sc.exampleRowValues
        );
        return {
            id: redactScenarioField(sc.id, 180),
            featureName: sanitizeExportText(sc.featureName, 140),
            scenarioName: redactScenarioField(sc.scenarioName, 180),
            status: sc.status,
            ...(sc.outcomeAnnotation ? { outcomeAnnotation: sc.outcomeAnnotation } : {}),
            ...(origin ? { failureOrigin: origin } : {}),
            ...(sc.exampleGroup ? { exampleGroup: sanitizeExportText(sc.exampleGroup, 100) } : {}),
            ...(redactedExampleSummary ? { exampleRowValues: sanitizeExportText(redactedExampleSummary, 200) } : {}),
            ...(sc.bindingName ? { bindingName: redactScenarioField(sc.bindingName, 120) } : {}),
            ...(sc.customParameterId ? { customParameterId: redactScenarioField(sc.customParameterId, 120) } : {}),
            ...(measuredDur !== undefined ? { durationMs: Math.round(measuredDur) } : {}),
            timingSource: measuredDur !== undefined ? (sc.timingSource ?? 'observed') : 'unavailable',
            ...(bucket ? { comparisonBucket: bucket } : {}),
            ...(failureMsg ? { failureMessage: failureMsg } : {})
        };
    });

    const sanitizedTransitions: ComparisonOutcomeTransition[] = (delta?.outcomeTransitions ?? []).map(t => ({
        scenarioId: redactRunText(t.scenarioId, 180),
        previousScenarioId: redactRunText(t.previousScenarioId, 180),
        label: redactRunText(t.label, 200),
        previousStatus: t.previousStatus,
        currentStatus: t.currentStatus,
        ...(t.previousAnnotation ? { previousAnnotation: t.previousAnnotation } : {}),
        ...(t.currentAnnotation ? { currentAnnotation: t.currentAnnotation } : {}),
        ...(t.previousFailureOrigin ? { previousFailureOrigin: t.previousFailureOrigin } : {}),
        ...(t.currentFailureOrigin ? { currentFailureOrigin: t.currentFailureOrigin } : {})
    }));

    return {
        schemaVersion: EXECUTION_REPORT_SCHEMA_VERSION,
        run: {
            sequenceNumber: run.sequenceNumber,
            name: sanitizeExportText(run.name, 140) || 'Unnamed Execution',
            framework: sanitizeExportText(run.framework, 64) || 'Unknown',
            ...(run.fingerprint?.frameworkVersion
                ? { frameworkVersion: sanitizeExportText(run.fingerprint.frameworkVersion, 32) }
                : {}),
            mode: run.mode,
            status: run.status,
            ...(run.workspaceName ? { workspaceName: sanitizeExportText(run.workspaceName, 80) } : {}),
            startTime: run.startTime,
            ...(run.endTime !== undefined ? { endTime: run.endTime } : {}),
            ...(perf.wallClockDurationMs !== undefined ? { wallClockDurationMs: perf.wallClockDurationMs } : {}),
            wallClockTimingSource: perf.wallClockTimingSource,
            ...(run.fingerprint ? { fingerprint: run.fingerprint } : {}),
            ...(run.fingerprint
                ? { fingerprintSummary: sanitizeExportText(formatExecutionFingerprintSummary(run.fingerprint), 200) }
                : {}),
            ...(run.selection?.filterSummary
                ? { selectionFilterSummary: sanitizeExportText(run.selection.filterSummary, 160) }
                : {}),
            ...(run.selection?.environmentId
                ? { environmentId: sanitizeExportText(run.selection.environmentId, 64) }
                : {}),
            historicalSourceSnapshotCount: snapshotEntries.length,
            historicalSourceHashes
        },
        counts,
        pytestOutcomes,
        stepImplementationCosts: sanitizedStepCosts,
        failureClusters: sanitizedClusters,
        ...(delta
            ? {
                  comparison: {
                      previousSequenceNumber: delta.previousSequenceNumber,
                      previousRunName: sanitizeExportText(delta.previousRunName, 140),
                      comparability: delta.comparability,
                      comparabilityReasons: [...delta.comparabilityReasons],
                      isCrossFramework: Boolean(delta.isCrossFramework),
                      ...(delta.previousFramework
                          ? { previousFramework: sanitizeExportText(delta.previousFramework, 64) }
                          : {}),
                      ...(delta.currentFramework
                          ? { currentFramework: sanitizeExportText(delta.currentFramework, 64) }
                          : {}),
                      matchedCount: delta.matchedCount,
                      ...(delta.passRateDelta !== undefined ? { passRateDelta: delta.passRateDelta } : {}),
                      passRateDenominator: delta.passRateDenominator,
                      ...(delta.wallClockDeltaMs !== undefined ? { wallClockDeltaMs: delta.wallClockDeltaMs } : {}),
                      ...(delta.commonAccumulatedDurationDeltaMs !== undefined
                          ? { commonAccumulatedDurationDeltaMs: delta.commonAccumulatedDurationDeltaMs }
                          : {}),
                      commonMeasuredDurationCount: delta.commonMeasuredDurationCount,
                      regressionCount: delta.regressionScenarioIds.length,
                      fixedCount: delta.fixedScenarioIds.length,
                      stillFailingCount: delta.stillFailingScenarioIds.length,
                      xfailCount: delta.xfailScenarioIds?.length ?? 0,
                      addedCount: delta.addedScenarioIds.length,
                      removedCount: delta.removedScenarioIds.length,
                      notSelectedCount: delta.notSelectedScenarioIds.length,
                      unknownCount: delta.unknownScenarioIds.length,
                      ambiguousCount: delta.ambiguousScenarioIds.length,
                      outcomeTransitions: sanitizedTransitions
                  }
              }
            : {}),
        scenarios: sanitizedScenarios
    };
}

/**
 * Formats a deterministic, privacy-sanitized JSON execution report reconciling
 * identically with Execution Inspector counters, pytest outcomes, measured step
 * implementation costs, and comparison metadata.
 */
export function formatExecutionReportJson(
    run: ExecutionRun,
    delta?: RunComparisonDelta
): string {
    return JSON.stringify(buildSanitizedExecutionReport(run, delta), null, 2);
}

const CSV_HEADERS = [
    'Run #',
    'Framework',
    'Mode',
    'Status',
    'Outcome Annotation',
    'Failure Origin',
    'Feature',
    'Scenario',
    'Examples Group',
    'Examples Row',
    'Binding',
    'Duration (ms)',
    'Timing Provenance',
    'Comparison',
    'Failure Message'
] as const;

/**
 * Formats a formula-injection-safe, secret-redacted RFC-4180 CSV execution report
 * containing one row per deduplicated executable leaf scenario (`row count === counts.discovered`).
 */
export function formatExecutionReportCsv(
    run: ExecutionRun,
    delta?: RunComparisonDelta
): string {
    const report = buildSanitizedExecutionReport(run, delta);
    const lines: string[] = [CSV_HEADERS.map(h => escapeCsvField(h)).join(',')];

    for (const sc of report.scenarios) {
        const row = [
            escapeCsvField(report.run.sequenceNumber, { isNumeric: true }),
            escapeCsvField(report.run.framework),
            escapeCsvField(report.run.mode),
            escapeCsvField(sc.status),
            escapeCsvField(sc.outcomeAnnotation ?? ''),
            escapeCsvField(sc.failureOrigin ?? ''),
            escapeCsvField(sc.featureName),
            escapeCsvField(sc.scenarioName),
            escapeCsvField(sc.exampleGroup ?? ''),
            escapeCsvField(sc.exampleRowValues ?? ''),
            escapeCsvField(sc.bindingName ?? ''),
            escapeCsvField(sc.durationMs, { isNumeric: true }),
            escapeCsvField(sc.timingSource),
            escapeCsvField(sc.comparisonBucket ?? ''),
            escapeCsvField(sc.failureMessage ?? '', { maxChars: 300 })
        ];
        lines.push(row.join(','));
    }

    return lines.join('\n');
}

/**
 * Formats a concise single-line summary of measured step implementation costs for
 * inclusion in Markdown reports without fabricating durations for unmeasured steps.
 */
export function formatMeasuredStepCostSummary(
    cost: SanitizedReportStepCost
): string {
    const durPart =
        cost.measuredCount > 0 && cost.totalDurationMs !== undefined
            ? `${formatDurationMs(cost.totalDurationMs)} total (avg ${formatDurationMs(cost.averageDurationMs ?? 0)})`
            : 'Timing unavailable';
    const measurePart =
        cost.missingDurationCount > 0
            ? `${cost.measuredCount}/${cost.callCount} measured`
            : `${cost.callCount} call${cost.callCount === 1 ? '' : 's'}`;
    return `${durPart} · ${measurePart}`;
}
