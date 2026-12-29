import {
    AggregateTimingProvenance,
    CumulativeStepCost,
    ExecutionCounts,
    ExecutionRun,
    ExecutionStatus,
    ExecutionStatusCategory,
    FeatureBreakdownEntry,
    PerformanceSummary,
    PytestOutcomeSummary,
    ScenarioExecution,
    SourceLocationRef,
    StepExecution,
    StepImplementationResolution,
    TagBreakdownEntry,
    TimingProvenance,
    isFailureStatus,
    isTerminalRunStatus,
    isTerminalScenarioStatus,
    isTerminalStepStatus,
    normalizeCanonicalComparisonUri,
    normalizeComparisonResource,
    normalizeStatus
} from '../core';
import {
    extractSensitiveExampleValues,
    redactCommandLogText,
    redactSensitiveExampleValuesInText
} from '../../utils/secretRedaction';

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
export function getExecutableLeafScenarios(run: Pick<ExecutionRun, 'scenarios'> | undefined | null): ScenarioExecution[] {
    const rawScenarios = Array.isArray(run?.scenarios) ? run.scenarios : [];
    const outlineParentIds = new Set<string>();
    for (const sc of rawScenarios) {
        if (!sc) {
            continue;
        }
        if (sc.isOutlineExample && sc.scenarioId && sc.scenarioId !== sc.id) {
            outlineParentIds.add(sc.scenarioId);
        }
    }

    const leaves: ScenarioExecution[] = [];
    const seenIds = new Set<string>();
    const seenTestItemIds = new Set<string>();

    for (const sc of rawScenarios) {
        if (!sc) {
            continue;
        }
        if (!sc.isOutlineExample && outlineParentIds.has(sc.id)) {
            continue;
        }
        if (sc.id && seenIds.has(sc.id)) {
            continue;
        }
        const testItemDedupKey = sc.testItemId
            ? (sc.runtimeNodeId ? `${sc.testItemId}::node:${sc.runtimeNodeId}` : sc.testItemId)
            : undefined;
        if (testItemDedupKey && seenTestItemIds.has(testItemDedupKey)) {
            continue;
        }
        if (sc.id) {
            seenIds.add(sc.id);
        }
        if (testItemDedupKey) {
            seenTestItemIds.add(testItemDedupKey);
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
 * Summarizes framework-normalized pytest outcomes (`xfail`, `xpass`, `strict_xpass`)
 * and failure origins (`setup`, `teardown`, `collection`, `scenario_body`, `step`)
 * strictly over deduplicated executable leaf scenarios so report breakdowns reconcile
 * cleanly with `computeExecutionCounts(run)` without double counting.
 */
export function computePytestOutcomeSummary(run: ExecutionRun): PytestOutcomeSummary {
    let xfail = 0;
    let xpass = 0;
    let strictXpass = 0;
    let setupFailures = 0;
    let teardownFailures = 0;
    let collectionFailures = 0;
    let scenarioBodyFailures = 0;
    let stepFailures = 0;

    for (const sc of getExecutableLeafScenarios(run)) {
        if (sc.outcomeAnnotation === 'xfail') {
            xfail++;
        } else if (sc.outcomeAnnotation === 'xpass') {
            xpass++;
        } else if (sc.outcomeAnnotation === 'strict_xpass') {
            strictXpass++;
        }

        if (isFailureStatus(sc.status)) {
            const origin = sc.failureOrigin ?? sc.error?.failureOrigin;
            if (origin === 'setup') {
                setupFailures++;
            } else if (origin === 'teardown') {
                teardownFailures++;
            } else if (origin === 'collection') {
                collectionFailures++;
            } else if (origin === 'scenario_body') {
                scenarioBodyFailures++;
            } else if (origin === 'step') {
                stepFailures++;
            }
        }
    }

    return Object.freeze({
        xfail,
        xpass,
        strictXpass,
        setupFailures,
        teardownFailures,
        collectionFailures,
        scenarioBodyFailures,
        stepFailures
    });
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

/**
 * Computes the deterministic wall-clock duration for a run using an explicit
 * reference timestamp (`nowMs`) for active runs and the validated recorded
 * `durationMs` for terminal runs. Never fabricates `0` on invalid timestamps.
 */
export function computeRunDurationMs(
    run: Pick<ExecutionRun, 'status' | 'startTime' | 'durationMs'> | undefined | null,
    nowMs?: number
): number | undefined {
    if (!run) {
        return undefined;
    }
    if (isTerminalRunStatus(run.status)) {
        return sanitizeDurationMs(run.durationMs);
    }
    if (typeof run.startTime !== 'number' || !Number.isFinite(run.startTime)) {
        return sanitizeDurationMs(run.durationMs);
    }
    const referenceNow = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
    return Math.max(0, referenceNow - run.startTime);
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
    const safeTopN = typeof topN === 'number' && Number.isFinite(topN) && topN >= 0 ? Math.floor(topN) : 6;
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
        const scSensitive = extractSensitiveExampleValues(scenario.exampleColumns, scenario.exampleValues);
        const safeScenarioName = redactSensitiveExampleValuesInText(
            redactCommandLogText(scenario.scenarioName),
            scSensitive
        );
        const safeFeatureName = redactSensitiveExampleValuesInText(
            redactCommandLogText(scenario.featureName),
            scSensitive
        );
        const safeExampleLabel = scenario.exampleLabel
            ? redactSensitiveExampleValuesInText(redactCommandLogText(scenario.exampleLabel), scSensitive)
            : scenario.exampleLabel;
        const validScDur = scenario.timingSource === 'unavailable' ? undefined : sanitizeDurationMs(scenario.durationMs);
        if (validScDur !== undefined) {
            totalScenarioDurationMs += validScDur;
            scenarioProvenances.push(scenario.timingSource ?? 'observed');
            measuredScenarioList.push({
                scenarioId: scenario.id,
                scenarioName: safeScenarioName,
                featureName: safeFeatureName,
                featureUri: scenario.featureUri,
                line: scenario.line,
                exampleLabel: safeExampleLabel,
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

        const rawSteps = Array.isArray(scenario.steps) ? scenario.steps : [];
        const seenStepIds = new Set<string>();
        for (const step of rawSteps) {
            if (!step) {
                continue;
            }
            if (step.id && seenStepIds.has(step.id)) {
                continue;
            }
            if (step.id) {
                seenStepIds.add(step.id);
            }
            totalSteps++;
            const validStDur = step.timingSource === 'unavailable' ? undefined : sanitizeDurationMs(step.durationMs);
            if (validStDur !== undefined) {
                stepProvenances.push(step.timingSource ?? 'framework');
                const rawStepText = step.keyword ? `${step.keyword.trim()} ${step.text ?? ''}`.trim() : (step.text ?? '');
                measuredStepList.push({
                    scenarioId: scenario.id,
                    scenarioName: safeScenarioName,
                    featureName: safeFeatureName,
                    stepId: step.id,
                    stepText: redactSensitiveExampleValuesInText(redactCommandLogText(rawStepText), scSensitive),
                    status: step.status,
                    durationMs: validStDur,
                    location: step.location ? { ...step.location } : undefined,
                    implementationLocation: step.implementationLocation ? { ...step.implementationLocation } : undefined
                });
            } else if (
                Boolean(run.capabilities?.stepDurations) &&
                (!step.isHook || Boolean(run.capabilities?.hookDurations)) &&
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
        slowestScenarios: measuredScenarioList.slice(0, safeTopN),
        slowestSteps: measuredStepList.slice(0, safeTopN)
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
                featureName: redactCommandLogText(sc.featureName || 'Feature'),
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

        const validDur = sc.timingSource === 'unavailable' ? undefined : sanitizeDurationMs(sc.durationMs);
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
    const rawText = typeof step.text === 'string' ? step.text : '';
    const stepText = step.keyword ? `${step.keyword.trim()} ${rawText}`.trim() : rawText.trim();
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
    const safeTopN = typeof topN === 'number' && Number.isFinite(topN) && topN >= 0 ? Math.floor(topN) : 6;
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
        const scSensitive = extractSensitiveExampleValues(sc.exampleColumns, sc.exampleValues);
        const scHasInterval =
            typeof sc.startTime === 'number' &&
            typeof sc.endTime === 'number' &&
            Number.isFinite(sc.startTime) &&
            Number.isFinite(sc.endTime) &&
            sc.endTime > sc.startTime;

        const rawSteps = Array.isArray(sc.steps) ? sc.steps : [];
        const seenStepIds = new Set<string>();
        for (const st of rawSteps) {
            if (!st || st.isHook) {
                continue;
            }
            if (st.id && seenStepIds.has(st.id)) {
                continue;
            }
            if (st.id) {
                seenStepIds.add(st.id);
            }
            const validDur = st.timingSource === 'unavailable' ? undefined : sanitizeDurationMs(st.durationMs);
            const didExecute =
                validDur !== undefined ||
                (Boolean(run.capabilities?.stepDurations) && (
                    st.status === 'passed' ||
                    isFailureStatus(st.status) ||
                    st.status === 'unknown'
                ));
            if (!didExecute) {
                continue;
            }

            const safeStText =
                typeof st.text === 'string'
                    ? redactSensitiveExampleValuesInText(redactCommandLogText(st.text), scSensitive)
                    : st.text;
            const identity = resolveStepImplementationIdentity({ ...st, text: safeStText });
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
        .slice(0, safeTopN)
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
                location: agg.location ? { ...agg.location } : undefined,
                implementationLocation: agg.implementationLocation ? { ...agg.implementationLocation } : undefined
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
        if (!Array.isArray(sc.tags) || sc.tags.length === 0) {
            continue;
        }
        const uniqueTags = new Set(
            sc.tags
                .filter((t): t is string => typeof t === 'string')
                .map(t => t.trim())
                .filter(Boolean)
        );
        const category = classifyExecutionStatus(sc.status);
        const validDur = sc.timingSource === 'unavailable' ? undefined : sanitizeDurationMs(sc.durationMs);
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

