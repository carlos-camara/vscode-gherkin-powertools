import {
    CumulativeStepCost,
    ExecutionCounts,
    ExecutionMetadataAvailability,
    ExecutionRun,
    FailureCluster,
    FeatureBreakdownEntry,
    MetadataState,
    PerformanceSummary,
    RunComparisonDelta,
    ScenarioOutlineResultsView,
    ScenarioSourceFreshness,
    TagBreakdownEntry,
    createDefaultCapabilities,
    formatDurationMs,
    formatExecutionFingerprintSummary,
    isFailureStatus,
    isTerminalRunStatus,
    normalizeCanonicalComparisonUri
} from '../core';
import {
    computeCumulativeStepCosts,
    computeExecutionCounts,
    computeFeatureBreakdown,
    computePerformanceSummary,
    computePytestOutcomeSummary,
    computeRunDurationMs,
    computeTagBreakdown,
    formatTimingProvenanceLabel,
    getExecutableLeafScenarios,
    sanitizeDurationMs
} from './statistics';
import {
    buildDeduplicatedScenarioOutlineResults,
    computeFailureClusters,
    extractSensitiveExampleValues,
    redactSensitiveExampleValuesInText,
    redactSensitiveFailureText
} from './grouping';
import {
    ComparableRunSummary,
    computeRunComparisonDelta,
    getComparableRuns,
    resolveBaselineRun
} from './comparison';
import {
    formatBoundedDisplayLabel,
    getRunStatusLabel,
    getRunStatusSymbol
} from '../vocabulary';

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

        const rawSteps = Array.isArray(sc.steps) ? sc.steps : [];
        const seenStepIds = new Set<string>();
        for (const st of rawSteps) {
            if (!st) {
                continue;
            }
            if (st.id && seenStepIds.has(st.id)) {
                continue;
            }
            if (st.id) {
                seenStepIds.add(st.id);
            }
            totalSteps++;
            const validDur = st.timingSource === 'unavailable' ? undefined : sanitizeDurationMs(st.durationMs);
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

/**
 * Escapes inline Markdown and HTML metacharacters so untrusted text interpolated
 * into prose headings or bullets cannot inject HTML, links, or formatting syntax.
 */
function escapeMarkdownInlineText(text: string): string {
    return text
        .replace(/\\/g, '\\\\')
        .replace(/([`*_[\]()|~])/g, '\\$1')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/**
 * Redacts secrets/home paths, bounds to a single-line display label, and escapes
 * Markdown/HTML characters for safe inline prose rendering.
 */
function formatMarkdownProseLabel(raw: unknown, maxChars: number, fallback: string): string {
    const redacted = typeof raw === 'string' ? redactSensitiveFailureText(raw) : raw;
    const bounded = formatBoundedDisplayLabel(redacted, maxChars, fallback);
    return escapeMarkdownInlineText(bounded);
}

/**
 * Redacts secrets/home paths, bounds to a single line, and wraps the result in
 * a CommonMark inline code span using a backtick fence strictly longer than any
 * backtick run inside the text to prevent code-span breakout.
 */
function formatMarkdownInlineCode(raw: unknown, maxChars: number, fallback: string): string {
    const redacted = typeof raw === 'string' ? redactSensitiveFailureText(raw) : raw;
    const bounded = formatBoundedDisplayLabel(redacted, maxChars, fallback);
    const runs = bounded.match(/`+/g);
    let maxRun = 0;
    if (runs) {
        for (const run of runs) {
            if (run.length > maxRun) {
                maxRun = run.length;
            }
        }
    }
    const fence = '`'.repeat(maxRun + 1);
    const needsSpacePad =
        bounded.startsWith('`') ||
        bounded.endsWith('`') ||
        (bounded.startsWith(' ') && bounded.endsWith(' ') && bounded.trim().length > 0);
    return needsSpacePad ? `${fence} ${bounded} ${fence}` : `${fence}${bounded}${fence}`;
}

/**
 * Formats a clean Markdown execution summary suitable for PR comments or team chat,
 * using strictly real recorded execution metrics with privacy redaction and safe
 * Markdown/HTML escaping on all dynamic fields.
 */
export function formatExecutionSummaryMarkdown(
    run: ExecutionRun,
    delta?: RunComparisonDelta
): string {
    const counts = computeExecutionCounts(run);
    const perf = computePerformanceSummary(run, 5);
    const pytestOutcomes = computePytestOutcomeSummary(run);
    const stepCosts = computeCumulativeStepCosts(run, 5);
    const clusters = computeFailureClusters(run);
    const availability = computeExecutionAvailability(run);
    const runName = formatMarkdownProseLabel(run.name, 140, 'Unnamed Execution');
    const frameworkName = formatMarkdownProseLabel(run.framework, 64, 'Unknown');
    const safeFrameworkVersion = run.fingerprint?.frameworkVersion
        ? formatMarkdownProseLabel(run.fingerprint.frameworkVersion, 32, '')
        : '';
    const safeMode = formatMarkdownProseLabel(run.mode, 24, 'run');
    const safeWorkspace = run.workspaceName ? formatMarkdownProseLabel(run.workspaceName, 80, '') : '';
    const statusText = `${getRunStatusSymbol(run.status)} ${getRunStatusLabel(run.status)}`;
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
        `## Gherkin Execution Summary: Run #${run.sequenceNumber} (${runName})`,
        '',
        `- **Status:** ${statusText} | **Framework:** ${frameworkName}${safeFrameworkVersion ? ` ${safeFrameworkVersion}` : ''} (${safeMode})${safeWorkspace ? ` | **Workspace:** ${safeWorkspace}` : ''}`,
        `- **Pass Rate:** ${passRate} (${countParts.join(', ')})`,
        `- **Wall-Clock Duration:** ${formatDurationMs(perf.wallClockDurationMs)} (${formatTimingProvenanceLabel(perf.wallClockTimingSource)})${perf.hasParallelOverlap && perf.accumulatedScenarioDurationMs !== undefined ? ` | **Accumulated Scenarios (Parallel):** ${formatDurationMs(perf.accumulatedScenarioDurationMs)}` : ''}${perf.totalMeasuredStepDurationMs !== undefined ? ` | **Accumulated Step Time:** ${formatDurationMs(perf.totalMeasuredStepDurationMs)} (${formatTimingProvenanceLabel(perf.stepTimingSource)})` : ''}${perf.medianScenarioDurationMs !== undefined ? ` | **Median Scenario:** ${formatDurationMs(perf.medianScenarioDurationMs)}` : ''}${perf.p95ScenarioDurationMs !== undefined ? ` | **P95:** ${formatDurationMs(perf.p95ScenarioDurationMs)}` : ''}`
    ];

    if (run.fingerprint) {
        const rawFingerprintSummary = formatExecutionFingerprintSummary(run.fingerprint).replace(`${run.fingerprint.id} · `, '');
        const safeFingerprintId = formatMarkdownInlineCode(run.fingerprint.id, 80, 'unknown');
        const safeFingerprintDetail = formatMarkdownProseLabel(rawFingerprintSummary, 160, '');
        lines.push(`- **Fingerprint:** ${safeFingerprintId}${safeFingerprintDetail ? ` (${safeFingerprintDetail})` : ''}`);
    }

    if (run.selection?.filterSummary) {
        const safeSelectionFilter = formatMarkdownProseLabel(run.selection.filterSummary, 160, '');
        if (safeSelectionFilter) {
            lines.push(`- **Selection Filter:** ${safeSelectionFilter}`);
        }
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

    const pytestOutcomeParts: string[] = [];
    if (pytestOutcomes.xfail > 0) {
        pytestOutcomeParts.push(`${pytestOutcomes.xfail} xfail (in skipped)`);
    }
    if (pytestOutcomes.xpass > 0) {
        pytestOutcomeParts.push(`${pytestOutcomes.xpass} xpass (in passed)`);
    }
    if (pytestOutcomes.strictXpass > 0) {
        pytestOutcomeParts.push(`${pytestOutcomes.strictXpass} strict xpass (in failed)`);
    }
    const originParts: string[] = [];
    if (pytestOutcomes.setupFailures > 0) {
        originParts.push(`${pytestOutcomes.setupFailures} setup`);
    }
    if (pytestOutcomes.teardownFailures > 0) {
        originParts.push(`${pytestOutcomes.teardownFailures} teardown`);
    }
    if (pytestOutcomes.collectionFailures > 0) {
        originParts.push(`${pytestOutcomes.collectionFailures} collection`);
    }
    if (pytestOutcomes.scenarioBodyFailures > 0) {
        originParts.push(`${pytestOutcomes.scenarioBodyFailures} scenario body`);
    }
    if (originParts.length > 0 && pytestOutcomes.stepFailures > 0) {
        originParts.push(`${pytestOutcomes.stepFailures} step`);
    }
    if (pytestOutcomeParts.length > 0 || originParts.length > 0) {
        const combined = [
            ...pytestOutcomeParts,
            ...(originParts.length > 0 ? [`failure origins: ${originParts.join(', ')}`] : [])
        ];
        lines.push(`- **Framework Outcomes:** ${combined.join(' · ')}`);
    }

    if (delta) {
        const deltaBits: string[] = [];
        if (delta.isCrossFramework) {
            const prevFw = formatMarkdownProseLabel(delta.previousFramework, 48, 'other framework');
            const curFw = formatMarkdownProseLabel(delta.currentFramework ?? run.framework, 48, 'current framework');
            const diffCount = delta.outcomeTransitions?.length ?? 0;
            deltaBits.push(
                `explicit cross-framework parity (${curFw} vs ${prevFw}; non-comparable, ${delta.matchedCount} common, ${diffCount} outcome difference${diffCount === 1 ? '' : 's'})`
            );
        } else if (delta.comparability === 'non_comparable') {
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
        if ((delta.xfailScenarioIds?.length ?? 0) > 0) {
            deltaBits.push(`${delta.xfailScenarioIds!.length} xfail unchanged`);
        }
        if (!delta.isCrossFramework && (delta.outcomeTransitions?.length ?? 0) > 0) {
            deltaBits.push(`${delta.outcomeTransitions!.length} outcome transition(s)`);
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

    const leaves = getExecutableLeafScenarios(run);
    const runSensitiveSet = new Set<string>();
    for (const sc of leaves) {
        for (const val of extractSensitiveExampleValues(sc.exampleColumns, sc.exampleValues)) {
            if (val.length >= 3) {
                runSensitiveSet.add(val);
            }
        }
    }
    const runSensitiveValues = [...runSensitiveSet].sort((a, b) => b.length - a.length);
    const redactMdSensitive = (raw: string | undefined): string =>
        raw ? redactSensitiveExampleValuesInText(raw, runSensitiveValues) : '';

    if (clusters.length > 0) {
        lines.push('', `### Failures (${counts.failedTotal} across ${clusters.length} similar failure group${clusters.length === 1 ? '' : 's'})`);
        for (const c of clusters.slice(0, 10)) {
            const safeSignature = formatMarkdownInlineCode(redactMdSensitive(c.signature), 240, 'Failure');
            const safeFingerprint = escapeMarkdownInlineText(c.fingerprint);
            const safeSourceFrame = c.sourceFrame ? formatMarkdownProseLabel(redactMdSensitive(c.sourceFrame), 120, '') : '';
            const sourceSuffix = safeSourceFrame ? ` · ${safeSourceFrame}` : '';
            lines.push(`- **(${c.count}×)** ${safeSignature} *(${safeFingerprint}${sourceSuffix})*`);
        }
    }

    if (perf.slowestSteps.length > 0) {
        lines.push('', '### Slowest Steps');
        for (const st of perf.slowestSteps.slice(0, 5)) {
            const safeStep = formatMarkdownInlineCode(redactMdSensitive(st.stepText), 140, 'Unnamed Step');
            const safeScenario = formatMarkdownProseLabel(redactMdSensitive(st.scenarioName), 120, 'Unnamed Scenario');
            lines.push(`- **${formatDurationMs(st.durationMs)}** (${safeStep} in *${safeScenario}*)`);
        }
    }

    const measuredImplCosts = stepCosts.filter(c => c.measuredCount > 0);
    if (measuredImplCosts.length > 0) {
        lines.push('', '### Measured Step Implementation Costs');
        for (const cost of measuredImplCosts.slice(0, 5)) {
            const safeLabel = formatMarkdownInlineCode(redactMdSensitive(cost.displayLabel), 140, 'Unnamed Implementation');
            const measureLabel =
                cost.missingDurationCount > 0
                    ? `${cost.measuredCount}/${cost.callCount} measured`
                    : `${cost.callCount} call${cost.callCount === 1 ? '' : 's'}`;
            lines.push(
                `- **${formatDurationMs(cost.totalDurationMs)} total** (avg ${formatDurationMs(cost.averageDurationMs)}, ${measureLabel}) · ${safeLabel}`
            );
        }
    }

    return lines.join('\n');
}

export interface ComputeRunAnalyticsOptions {
    /** Ordered (newest-first) runs used for comparable-run discovery and baseline delta resolution. */
    allRuns?: ReadonlyArray<ExecutionRun>;
    /** Explicit baseline run ID selected by the user; falls back to the previous completed run if omitted or incompatible. */
    compareRunId?: string;
    /** Explicit reference timestamp (`ms` since epoch) for deterministic active-run wall-clock calculation. */
    nowMs?: number;
    /** Maximum number of entries in `performance.slowest*` and `cumulativeStepCosts` (default: 6). */
    topN?: number;
    /** Canonical URIs known to have been deleted on disk (used to gate availability & outline rerun actions). */
    deletedCanonicalUris?: ReadonlySet<string>;
    /** Optional outline-view options (workspace trust + read-only source freshness map). */
    outlineOptions?: {
        isWorkspaceTrusted?: boolean;
        sourceFreshnessByUri?: Readonly<Record<string, ScenarioSourceFreshness>>;
    };
}

export interface RunAnalyticsBundle {
    durationMs: number | undefined;
    counts: ExecutionCounts;
    availability: ExecutionMetadataAvailability;
    performance: PerformanceSummary;
    cumulativeStepCosts: CumulativeStepCost[];
    featureBreakdown: FeatureBreakdownEntry[];
    tagBreakdown: TagBreakdownEntry[];
    failureClusters: FailureCluster[];
    comparableRuns: ComparableRunSummary[];
    baselineRun: ExecutionRun | undefined;
    comparisonDelta: RunComparisonDelta | undefined;
    outlineResultsByKey: Record<string, ScenarioOutlineResultsView>;
    outlineKeyByScenarioId: Record<string, string>;
    outlineTotalRows: number;
    outlineResultsByScenarioId: Record<string, ScenarioOutlineResultsView>;
}

/**
 * Single canonical pure analytics entrypoint computing all derived run metrics,
 * breakdowns, failure clusters, step costs, availability, baseline comparison,
 * and Scenario Outline views from explicit inputs with zero side effects or
 * VS Code dependencies.
 */
export function computeRunAnalytics(
    run: ExecutionRun,
    options: ComputeRunAnalyticsOptions = {}
): RunAnalyticsBundle {
    const topN = options.topN ?? 6;
    const durationMs = computeRunDurationMs(run, options.nowMs);
    const counts = computeExecutionCounts(run);
    const availability = computeExecutionAvailability(run, options.deletedCanonicalUris);
    const performance = computePerformanceSummary(run, topN);
    const cumulativeStepCosts = computeCumulativeStepCosts(run, topN);
    const featureBreakdown = computeFeatureBreakdown(run);
    const tagBreakdown = computeTagBreakdown(run);
    const failureClusters = computeFailureClusters(run);
    const comparableRuns = getComparableRuns(options.allRuns, run);
    const baselineRun = resolveBaselineRun(options.allRuns, run, options.compareRunId);
    const comparisonDelta = computeRunComparisonDelta(run, baselineRun);
    const dedupedOutlines = buildDeduplicatedScenarioOutlineResults(run, options.outlineOptions);
    const outlineResultsByScenarioId: Record<string, ScenarioOutlineResultsView> = {};
    for (const [scenarioId, key] of Object.entries(dedupedOutlines.keyByScenarioId)) {
        const view = dedupedOutlines.byKey[key];
        if (view) {
            outlineResultsByScenarioId[scenarioId] = view;
        }
    }

    return {
        durationMs,
        counts,
        availability,
        performance,
        cumulativeStepCosts,
        featureBreakdown,
        tagBreakdown,
        failureClusters,
        comparableRuns,
        baselineRun,
        comparisonDelta,
        outlineResultsByKey: dedupedOutlines.byKey,
        outlineKeyByScenarioId: dedupedOutlines.keyByScenarioId,
        outlineTotalRows: dedupedOutlines.totalRows,
        outlineResultsByScenarioId
    };
}

export * from './statistics';
export * from './grouping';
export * from './comparison';
export * from './parameterInsights';
export * from './reports';
