import {
    AmbiguousComparisonMatch,
    AmbiguousComparisonReason,
    ComparisonIncompatibilityReason,
    ComparisonOutcomeTransition,
    ExecutionRun,
    ExecutionStatus,
    RunComparability,
    RunComparisonDelta,
    ScenarioExecution,
    TimingProvenance,
    isFailureStatus,
    isTerminalRunStatus,
    normalizeCanonicalComparisonUri,
    normalizeComparisonResource
} from '../core';
import {
    computeExecutionCounts,
    getExecutableLeafScenarios
} from './statistics';
import { redactCommandLogText } from '../../utils/secretRedaction';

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
export interface ScenarioComparisonKeyOptions {
    /**
     * When `true` (used strictly for explicit cross-framework parity comparisons),
     * omits framework tags and framework-specific logical/binding identifiers so
     * the same Gherkin feature/scenario/row can be matched across frameworks.
     */
    readonly ignoreFramework?: boolean;
}

export interface ComputeRunComparisonOptions {
    /**
     * Enables an explicit, meaningful cross-framework parity comparison between
     * two runs in the SAME canonical workspace (e.g. Behave vs pytest-bdd).
     * Always remains `comparability: 'non_comparable'` with suppressed pass-rate,
     * wall-clock, and regression claims—exposing only matched cases and explicit
     * `outcomeTransitions` so cross-framework differences never produce false regressions.
     * Defaults to `false`.
     */
    readonly allowCrossFramework?: boolean;
    /**
     * When `true`, returns a `non_comparable` delta describing `different_workspace`
     * or `different_framework` instead of `undefined`. Defaults to `false` to preserve
     * silent suppression on incompatible pairs.
     */
    readonly reportIncompatible?: boolean;
}

export function getScenarioComparisonKey(
    sc: ScenarioExecution,
    runContext?: { workspaceId?: string; framework?: string },
    options?: ScenarioComparisonKeyOptions
): string {
    const project = normalizeCanonicalComparisonUri(runContext?.workspaceId ?? sc.workspaceId);
    const ignoreFramework = Boolean(options?.ignoreFramework);
    const framework = ignoreFramework
        ? ''
        : (runContext?.framework ?? sc.framework ?? '').trim().toLowerCase();

    if (!ignoreFramework && sc.executionIdentity?.logicalCaseId) {
        return JSON.stringify(['v2:logical_case', project, framework, sc.executionIdentity.logicalCaseId]);
    }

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

    const parts: string[] = [project, framework, resource, rule, scenario, exampleKind, exampleGroup, exampleRow];
    if (!ignoreFramework && (sc.runtimeNodeId || sc.bindingName || sc.customParameterId)) {
        // Prefer full POSIX-normalized module::function prefix from runtimeNodeId so
        // identical filenames in different directories (e.g. tests/api/test_a.py::test_x vs
        // tests/ui/test_a.py::test_x) never collide on basename-only bindingName.
        let bindingIdentity = (sc.bindingName ?? '').trim();
        if (sc.runtimeNodeId) {
            const trimmedNodeId = sc.runtimeNodeId.trim();
            const bracketIdx = trimmedNodeId.indexOf('[');
            const baseNodeId = (bracketIdx >= 0 ? trimmedNodeId.slice(0, bracketIdx) : trimmedNodeId)
                .replace(/\\/g, '/')
                .replace(/^\.\//, '');
            if (baseNodeId) {
                bindingIdentity = baseNodeId;
            }
        }
        parts.push(bindingIdentity, (sc.customParameterId ?? '').trim());
    }

    return JSON.stringify(parts);
}

function isDefinitiveOutcomeStatus(status: ExecutionStatus): boolean {
    return status === 'passed' || isFailureStatus(status);
}

function isValidMeasuredDuration(
    durationMs: number | undefined,
    timingSource?: TimingProvenance
): durationMs is number {
    if (timingSource === 'unavailable') {
        return false;
    }
    return typeof durationMs === 'number' && Number.isFinite(durationMs) && durationMs >= 0;
}

function buildIncompatibleComparisonDelta(
    current: ExecutionRun,
    previous: ExecutionRun,
    reason: 'different_workspace' | 'different_framework'
): RunComparisonDelta {
    const curLeaves = getExecutableLeafScenarios(current);
    const prevLeaves = getExecutableLeafScenarios(previous);
    const wallClockCurrentMs = isValidMeasuredDuration(current.durationMs, current.wallClockTimingSource)
        ? Math.round(current.durationMs)
        : undefined;
    const wallClockPreviousMs = isValidMeasuredDuration(previous.durationMs, previous.wallClockTimingSource)
        ? Math.round(previous.durationMs)
        : undefined;
    return {
        previousRunId: previous.id,
        previousSequenceNumber: previous.sequenceNumber,
        previousRunName: redactCommandLogText(previous.name),
        comparability: 'non_comparable',
        comparabilityReasons: [reason],
        isCrossFramework: reason === 'different_framework',
        previousFramework: previous.framework,
        currentFramework: current.framework,
        passRateDelta: undefined,
        passRateDenominator: 0,
        commonCurrentPassed: 0,
        commonPreviousPassed: 0,
        durationDeltaMs: undefined,
        wallClockCurrentMs,
        wallClockPreviousMs,
        wallClockDeltaMs: undefined,
        commonAccumulatedCurrentMs: undefined,
        commonAccumulatedPreviousMs: undefined,
        commonAccumulatedDurationDeltaMs: undefined,
        commonMeasuredDurationCount: 0,
        commonTimingIncomplete: false,
        matchedCount: 0,
        commonScenarioIds: [],
        regressionScenarioIds: [],
        fixedScenarioIds: [],
        stillFailingScenarioIds: [],
        xfailScenarioIds: [],
        outcomeTransitions: [],
        addedScenarioIds: curLeaves.map(s => s.id),
        removedScenarioIds: [],
        notSelectedScenarioIds: [],
        unknownScenarioIds: [],
        ambiguousScenarioIds: [],
        ambiguousMatches: [],
        unmatchedScenarioIds: curLeaves.map(s => s.id),
        removedPreviousScenarioIds: prevLeaves.map(s => s.id)
    };
}

function normalizeEnvironmentId(envId: string | undefined): string {
    return (envId ?? '').trim().toLowerCase();
}

export interface ComparableRunSummary {
    id: string;
    sequenceNumber: number;
    name: string;
}

/**
 * Checks whether two runs belong to the same canonical workspace and framework
 * so baseline discovery, UI dropdown options, and Markdown exports share one
 * single comparability rule.
 */
export function isSameScopeRunPair(
    a: Pick<ExecutionRun, 'id' | 'workspaceId' | 'framework'> | undefined | null,
    b: Pick<ExecutionRun, 'id' | 'workspaceId' | 'framework'> | undefined | null
): boolean {
    if (!a || !b || !a.id || !b.id || a.id === b.id) {
        return false;
    }
    return (
        normalizeCanonicalComparisonUri(a.workspaceId) === normalizeCanonicalComparisonUri(b.workspaceId) &&
        (a.framework ?? '').trim().toLowerCase() === (b.framework ?? '').trim().toLowerCase()
    );
}

/**
 * Returns the deduplicated list of terminal runs in the same canonical workspace
 * and framework that can be compared against `targetRun`.
 */
export function getComparableRuns(
    allRuns: ReadonlyArray<ExecutionRun> | undefined | null,
    targetRun: ExecutionRun | undefined | null
): ComparableRunSummary[] {
    if (!targetRun || !Array.isArray(allRuns) || allRuns.length === 0) {
        return [];
    }
    const seenIds = new Set<string>();
    const results: ComparableRunSummary[] = [];
    for (const candidate of allRuns) {
        if (
            !candidate ||
            !candidate.id ||
            seenIds.has(candidate.id) ||
            !isTerminalRunStatus(candidate.status) ||
            !isSameScopeRunPair(candidate, targetRun)
        ) {
            continue;
        }
        seenIds.add(candidate.id);
        results.push({
            id: candidate.id,
            sequenceNumber: candidate.sequenceNumber,
            name: redactCommandLogText(candidate.name)
        });
    }
    return results;
}

/**
 * Finds the immediately preceding completed run in the same canonical workspace
 * and framework from an ordered (newest-first) list of runs.
 */
export function findPreviousCompletedRun(
    allRuns: ReadonlyArray<ExecutionRun> | undefined | null,
    targetRunId: string | undefined | null
): ExecutionRun | undefined {
    if (!targetRunId || !Array.isArray(allRuns) || allRuns.length === 0) {
        return undefined;
    }
    const idx = allRuns.findIndex(r => r && r.id === targetRunId);
    if (idx === -1) {
        return undefined;
    }
    const current = allRuns[idx];
    for (let i = idx + 1; i < allRuns.length; i++) {
        const candidate = allRuns[i];
        if (candidate && isTerminalRunStatus(candidate.status) && isSameScopeRunPair(candidate, current)) {
            return candidate;
        }
    }
    return undefined;
}

/**
 * Resolves the canonical baseline run for comparing `targetRun`, honoring an
 * explicit `requestedCompareRunId` when it is in the same canonical workspace
 * and framework, and otherwise falling back to the immediately preceding
 * completed run. Shared across UI snapshots, store queries, and Markdown export.
 */
export function resolveBaselineRun(
    allRuns: ReadonlyArray<ExecutionRun> | undefined | null,
    targetRun: ExecutionRun | undefined | null,
    requestedCompareRunId?: string
): ExecutionRun | undefined {
    if (!targetRun || !Array.isArray(allRuns) || allRuns.length === 0) {
        return undefined;
    }
    if (requestedCompareRunId) {
        const requested = allRuns.find(r => r && r.id === requestedCompareRunId);
        if (requested && isTerminalRunStatus(requested.status) && isSameScopeRunPair(requested, targetRun)) {
            return requested;
        }
    }
    return findPreviousCompletedRun(allRuns, targetRun.id);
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
export function computeRunComparisonDelta(
    current: ExecutionRun,
    previous: ExecutionRun | undefined,
    options?: ComputeRunComparisonOptions
): RunComparisonDelta | undefined {
    if (!current || !previous || !current.id || !previous.id || current.id === previous.id) {
        return undefined;
    }

    const sameWorkspace =
        normalizeCanonicalComparisonUri(current.workspaceId) ===
        normalizeCanonicalComparisonUri(previous.workspaceId);
    if (!sameWorkspace) {
        return options?.reportIncompatible
            ? buildIncompatibleComparisonDelta(current, previous, 'different_workspace')
            : undefined;
    }

    const sameFramework =
        (current.framework ?? '').trim().toLowerCase() ===
        (previous.framework ?? '').trim().toLowerCase();
    const isCrossFramework = !sameFramework;
    if (isCrossFramework && !options?.allowCrossFramework) {
        return options?.reportIncompatible
            ? buildIncompatibleComparisonDelta(current, previous, 'different_framework')
            : undefined;
    }

    const prevLeaves = getExecutableLeafScenarios(previous);
    const curLeaves = getExecutableLeafScenarios(current);
    const keyOpts: ScenarioComparisonKeyOptions | undefined = isCrossFramework
        ? { ignoreFramework: true }
        : undefined;
    const prevBuckets = new Map<string, ScenarioExecution[]>();
    for (const sc of prevLeaves) {
        const key = getScenarioComparisonKey(sc, previous, keyOpts);
        const bucket = prevBuckets.get(key);
        if (bucket) {
            bucket.push(sc);
        } else {
            prevBuckets.set(key, [sc]);
        }
    }

    const curBuckets = new Map<string, ScenarioExecution[]>();
    for (const sc of curLeaves) {
        const key = getScenarioComparisonKey(sc, current, keyOpts);
        const bucket = curBuckets.get(key);
        if (bucket) {
            bucket.push(sc);
        } else {
            curBuckets.set(key, [sc]);
        }
    }

    const incompatibilityReasons: ComparisonIncompatibilityReason[] = [];
    if (isCrossFramework) {
        incompatibilityReasons.push('different_framework');
    }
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
    const xfailScenarioIds: string[] = [];
    const outcomeTransitions: ComparisonOutcomeTransition[] = [];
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

            const curIsXfail = sc.outcomeAnnotation === 'xfail';
            const prevIsXfail = prevSc.outcomeAnnotation === 'xfail';
            const curDefinitive = isDefinitiveOutcomeStatus(sc.status);
            const prevDefinitive = isDefinitiveOutcomeStatus(prevSc.status);

            if (curIsXfail && prevIsXfail) {
                xfailScenarioIds.push(sc.id);
            } else if (!curDefinitive || !prevDefinitive) {
                if (sc.status === 'not_executed' || sc.status === 'pending') {
                    commonNotExecutedIds.push(sc.id);
                } else if (!curIsXfail && !prevIsXfail) {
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

    const isNonComparable =
        isCrossFramework || differentMode || differentEnvironment || isZeroBaseline || matchedCount === 0;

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

    // Classify common-case regressions/fixes and common-case pass-rate strictly when comparable;
    // record explicit outcome transitions (including xfail/xpass/strict_xpass and explicit cross-framework parity diffs).
    let passRateDenominator = 0;
    let commonCurrentPassed = 0;
    let commonPreviousPassed = 0;
    let commonMeasuredDurationCount = 0;
    let commonAccCurSum = 0;
    let commonAccPrevSum = 0;

    for (const { cur, prev } of commonPairs) {
        const curAnnotation = cur.outcomeAnnotation;
        const prevAnnotation = prev.outcomeAnnotation;
        const curOrigin = cur.failureOrigin ?? cur.error?.failureOrigin;
        const prevOrigin = prev.failureOrigin ?? prev.error?.failureOrigin;

        const statusOrAnnotationChanged =
            cur.status !== prev.status ||
            curAnnotation !== prevAnnotation ||
            (isFailureStatus(cur.status) && isFailureStatus(prev.status) && curOrigin !== prevOrigin);

        if (
            statusOrAnnotationChanged &&
            (isCrossFramework || curAnnotation !== undefined || prevAnnotation !== undefined || curOrigin !== prevOrigin)
        ) {
            outcomeTransitions.push({
                scenarioId: cur.id,
                previousScenarioId: prev.id,
                label: formatComparisonScenarioLabel(cur),
                previousStatus: prev.status,
                currentStatus: cur.status,
                ...(prevAnnotation ? { previousAnnotation: prevAnnotation } : {}),
                ...(curAnnotation ? { currentAnnotation: curAnnotation } : {}),
                ...(prevOrigin ? { previousFailureOrigin: prevOrigin } : {}),
                ...(curOrigin ? { currentFailureOrigin: curOrigin } : {})
            });
        }

        if (!isNonComparable) {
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

            if (
                isValidMeasuredDuration(cur.durationMs, cur.timingSource) &&
                isValidMeasuredDuration(prev.durationMs, prev.timingSource)
            ) {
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

    const wallClockCurrentMs = isValidMeasuredDuration(current.durationMs, current.wallClockTimingSource)
        ? Math.round(current.durationMs)
        : undefined;
    const wallClockPreviousMs = isValidMeasuredDuration(previous.durationMs, previous.wallClockTimingSource)
        ? Math.round(previous.durationMs)
        : undefined;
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
        previousRunName: redactCommandLogText(previous.name),
        comparability,
        comparabilityReasons,
        ...(isCrossFramework
            ? {
                  isCrossFramework: true,
                  previousFramework: previous.framework,
                  currentFramework: current.framework
              }
            : {}),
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
        ...(xfailScenarioIds.length > 0 ? { xfailScenarioIds } : {}),
        ...(outcomeTransitions.length > 0 ? { outcomeTransitions } : {}),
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
