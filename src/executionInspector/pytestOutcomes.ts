import {
    AggregateTimingProvenance,
    ExecutionCapabilities,
    ExecutionError,
    ExecutionRunStatus,
    ExecutionStatus,
    NormalizedExecutionEvent,
    ScenarioExecution,
    TimingProvenance,
    createDefaultCapabilities,
    isFailureStatus,
    sanitizeExecutionError
} from './core';
import {
    aggregateTimingProvenance,
    classifyExecutionStatus,
    computePassRatePercent,
    sanitizeDurationMs
} from './analytics/statistics';
import {
    FrameworkCapabilities,
    createDefaultFrameworkCapabilities
} from '../frameworks/contracts';

/**
 * Pure pytest / pytest-bdd outcome semantics, capability declarations,
 * exit-code reconciliation, timing provenance rules, and logical-case vs
 * attempt counting.
 *
 * Intentionally kept strictly inside the pytest layer (zero `vscode` imports,
 * zero leakage into generic contracts or Behave adapters).
 */

export const PYTEST_BDD_FRAMEWORK_ID = 'pytest-bdd';
export const PYTEST_BDD_DISPLAY_NAME = 'pytest-bdd';

/**
 * Declared runtime execution capabilities for the pytest-bdd adapter.
 * Runtime debugging is enabled when a supported Python debugger extension
 * (`ms-python.debugpy` or `ms-python.python`) is available in VS Code.
 */
export const PYTEST_BDD_EXECUTION_CAPABILITIES: ExecutionCapabilities = Object.freeze(
    createDefaultCapabilities({
        scenarioStatus: true,
        stepStatus: true,
        stepDurations: true,
        stepTimestamps: true,
        hookDurations: true,
        structuredAssertionDiff: false,
        executionLogs: true,
        stepOutput: false,
        sourceNavigation: true,
        debugging: true,
        outlineExampleGranularity: true
    })
);

/**
 * Declared framework-level capability baseline for pytest-bdd.
 */
export const PYTEST_BDD_FRAMEWORK_CAPABILITIES: FrameworkCapabilities = Object.freeze(
    createDefaultFrameworkCapabilities({
        staticDetection: true,
        staticStepAnalysis: false,
        trustedCollection: true,
        fixtureIntelligence: false,
        stepGeneration: false,
        stepRename: false,
        execution: PYTEST_BDD_EXECUTION_CAPABILITIES
    })
);

export type PytestPhase = 'collection' | 'setup' | 'call' | 'teardown';
export type PytestExecutionPhase = 'setup' | 'call' | 'teardown';
export type PytestRawOutcome = 'passed' | 'failed' | 'skipped';

/**
 * Official pytest process exit codes (`pytest.ExitCode`).
 */
export const PYTEST_EXIT_CODE = Object.freeze({
    OK: 0,
    TESTS_FAILED: 1,
    INTERRUPTED: 2,
    INTERNAL_ERROR: 3,
    USAGE_ERROR: 4,
    NO_TESTS_COLLECTED: 5
} as const);

export type PytestOutcomeDetail =
    | 'passed'
    | 'failed'
    | 'skipped'
    | 'xfail'
    | 'xpass'
    | 'xpass_strict'
    | 'setup_error'
    | 'teardown_error'
    | 'collection_error'
    | 'deselected'
    | 'interrupted'
    | 'cancelled'
    | 'missing_events'
    | 'unknown';

export type NativeTestingOutcomeState =
    | 'passed'
    | 'failed'
    | 'errored'
    | 'skipped'
    | 'not_executed'
    | 'cancelled'
    | 'unknown';

export interface PytestPhaseReport {
    readonly when: PytestExecutionPhase;
    readonly outcome: PytestRawOutcome;
    /** Present (even as empty string `""`) when pytest marked the report with `wasxfail`. */
    readonly wasxfail?: string;
    /** Explicit strict-XPASS indicator (also inferred from `[XPASS(strict)]` or failed + `wasxfail`). */
    readonly strictXpass?: boolean;
    /** Raw framework-reported duration in seconds (`report.duration`). */
    readonly durationSec?: number | null;
    /** Optional observed elapsed milliseconds fallback when framework duration is unavailable. */
    readonly observedElapsedMs?: number;
    readonly error?: ExecutionError;
    readonly skipReason?: string;
}

export interface PytestCollectionReport {
    readonly nodeid: string;
    readonly outcome: 'passed' | 'failed' | 'skipped';
    readonly error?: ExecutionError;
    readonly durationSec?: number | null;
}

export interface NormalizedPytestPhaseOutcome {
    readonly phase: PytestExecutionPhase;
    readonly detail: PytestOutcomeDetail;
    readonly status: ExecutionStatus;
    readonly isHookPhase: boolean;
    readonly durationMs?: number;
    readonly timingSource: TimingProvenance;
    readonly error?: ExecutionError;
    readonly skipReason?: string;
    readonly annotation?: string;
}

export interface PytestCaseOutcomeInput {
    readonly reports?: readonly PytestPhaseReport[];
    readonly deselected?: boolean;
    readonly deselectionReason?: string;
    readonly interrupted?: boolean;
    readonly cancelled?: boolean;
    readonly collectionError?: ExecutionError;
}

export interface NormalizedPytestCaseOutcome {
    readonly status: ExecutionStatus;
    readonly detail: PytestOutcomeDetail;
    readonly nativeTestState: NativeTestingOutcomeState;
    readonly phases: Readonly<{
        setup?: NormalizedPytestPhaseOutcome;
        call?: NormalizedPytestPhaseOutcome;
        teardown?: NormalizedPytestPhaseOutcome;
    }>;
    readonly durationMs?: number;
    readonly timingSource: AggregateTimingProvenance;
    readonly timingComplete: boolean;
    readonly error?: ExecutionError;
    readonly secondaryError?: ExecutionError;
    readonly skipReason?: string;
    readonly annotation?: string;
    readonly isExpectedFailure: boolean;
    readonly isUnexpectedPass: boolean;
    readonly isStrictXpass: boolean;
    readonly isDeselected: boolean;
    readonly hasMissingEvents: boolean;
}

export interface PytestRunOutcomeInput {
    readonly exitCode: number | null;
    readonly expectedCaseCount: number;
    readonly cases: readonly NormalizedPytestCaseOutcome[];
    readonly collectionErrors?: readonly PytestCollectionReport[];
    readonly deselectedCount?: number;
    readonly wasCancelled?: boolean;
    readonly wasInterrupted?: boolean;
    readonly processError?: ExecutionError;
    readonly streamIncomplete?: boolean;
    readonly streamIncompleteReason?: string;
}

export interface NormalizedPytestRunOutcome {
    readonly runStatus: ExecutionRunStatus;
    readonly exitCode: number | null;
    readonly exitCodeCategory:
        | 'ok'
        | 'tests_failed'
        | 'interrupted'
        | 'internal_error'
        | 'usage_error'
        | 'no_tests_collected'
        | 'missing_events'
        | 'collection_error'
        | 'unexpected_exit';
    readonly noTestsCollected: boolean;
    readonly missingEvents: boolean;
    readonly hasCollectionErrors: boolean;
    readonly deselectedCount: number;
    readonly summaryMessage: string;
    readonly processError?: ExecutionError;
}

export interface StatusBucketCounts {
    readonly total: number;
    readonly executed: number;
    readonly passed: number;
    readonly failed: number;
    readonly errored: number;
    readonly failedTotal: number;
    readonly skipped: number;
    readonly notExecuted: number;
    readonly unknown: number;
    readonly cancelled: number;
    readonly pending: number;
    readonly running: number;
    readonly passRatePercent?: number;
}

export interface LogicalCaseAttemptRecord {
    readonly logicalCaseId: string;
    readonly attemptCount: number;
    readonly latestAttemptNumber: number;
    readonly latestScenarioId: string;
    readonly finalStatus: ExecutionStatus;
    readonly attemptStatuses: readonly ExecutionStatus[];
}

export interface LogicalCaseAttemptSummary {
    readonly logicalCaseCount: number;
    readonly attemptCount: number;
    readonly retriedLogicalCaseCount: number;
    readonly logicalCounts: StatusBucketCounts;
    readonly attemptCounts: StatusBucketCounts;
    readonly byLogicalCase: readonly LogicalCaseAttemptRecord[];
}

const STRICT_XPASS_PATTERN = /\[XPASS\(strict\)\]/i;

function normalizePhaseTiming(
    durationSec: number | null | undefined,
    observedElapsedMs: number | undefined,
    isSkippedOrUnexecuted: boolean
): { durationMs?: number; timingSource: TimingProvenance } {
    const validSec = sanitizeDurationMs(durationSec);
    if (validSec !== undefined) {
        if (isSkippedOrUnexecuted && validSec === 0) {
            return { durationMs: undefined, timingSource: 'unavailable' };
        }
        return {
            durationMs: Math.round(validSec * 1000),
            timingSource: 'framework'
        };
    }

    if (!isSkippedOrUnexecuted) {
        const validObserved = sanitizeDurationMs(observedElapsedMs);
        if (validObserved !== undefined) {
            return {
                durationMs: Math.round(validObserved),
                timingSource: 'observed'
            };
        }
    }

    return { durationMs: undefined, timingSource: 'unavailable' };
}

function buildHookError(
    phase: 'setup' | 'teardown' | 'collection',
    rawError: ExecutionError | undefined
): ExecutionError {
    const sanitized = sanitizeExecutionError(rawError);
    if (sanitized && sanitized.message.trim().length > 0) {
        return {
            ...sanitized,
            isHookOrProcessError: true
        };
    }
    const label = phase === 'setup' ? 'Fixture setup' : phase === 'teardown' ? 'Fixture teardown' : 'Test collection';
    return {
        message: `${label} failed during pytest execution.`,
        isHookOrProcessError: true
    };
}

/**
 * Normalizes a single pytest phase report (`setup`, `call`, or `teardown`)
 * preserving `skip`, `xfail`, non-strict `xpass`, `strict xpass`, hook errors,
 * and strict timing provenance (unknown durations stay `undefined` / `'unavailable'`).
 */
export function normalizePytestPhaseReport(
    report: PytestPhaseReport
): NormalizedPytestPhaseOutcome {
    const isHookPhase = report.when !== 'call';
    const hasWasXfail = report.wasxfail !== undefined;
    const xfailReason = typeof report.wasxfail === 'string' ? report.wasxfail.trim() : '';
    const sanitizedError = sanitizeExecutionError(report.error);
    const matchesStrictXpassMessage = Boolean(
        sanitizedError?.message && STRICT_XPASS_PATTERN.test(sanitizedError.message)
    );

    if (report.outcome === 'failed') {
        if (report.when === 'setup') {
            const timing = normalizePhaseTiming(report.durationSec, report.observedElapsedMs, false);
            return Object.freeze({
                phase: 'setup',
                detail: 'setup_error',
                status: 'errored',
                isHookPhase: true,
                durationMs: timing.durationMs,
                timingSource: timing.timingSource,
                error: buildHookError('setup', sanitizedError)
            });
        }
        if (report.when === 'teardown') {
            const timing = normalizePhaseTiming(report.durationSec, report.observedElapsedMs, false);
            return Object.freeze({
                phase: 'teardown',
                detail: 'teardown_error',
                status: 'errored',
                isHookPhase: true,
                durationMs: timing.durationMs,
                timingSource: timing.timingSource,
                error: buildHookError('teardown', sanitizedError)
            });
        }

        // call + failed: distinguish strict XPASS from ordinary assertion failure
        const isStrictXpass = Boolean(report.strictXpass || hasWasXfail || matchesStrictXpassMessage);
        const timing = normalizePhaseTiming(report.durationSec, report.observedElapsedMs, false);
        const detail: PytestOutcomeDetail = isStrictXpass ? 'xpass_strict' : 'failed';
        const error: ExecutionError = sanitizedError && sanitizedError.message.trim().length > 0
            ? sanitizedError
            : {
                  message: isStrictXpass
                      ? (xfailReason ? `[XPASS(strict)] ${xfailReason}` : '[XPASS(strict)] Unexpected pass marked strict')
                      : 'Test failed in pytest call phase.'
              };
        return Object.freeze({
            phase: 'call',
            detail,
            status: 'failed',
            isHookPhase: false,
            durationMs: timing.durationMs,
            timingSource: timing.timingSource,
            error,
            ...(isStrictXpass
                ? { annotation: xfailReason ? `XPASS (strict): ${xfailReason}` : 'XPASS (strict)' }
                : {})
        });
    }

    if (report.outcome === 'skipped') {
        const timing = normalizePhaseTiming(report.durationSec, report.observedElapsedMs, true);
        if (hasWasXfail) {
            const reason = xfailReason || report.skipReason?.trim() || 'Expected failure (xfail)';
            return Object.freeze({
                phase: report.when,
                detail: 'xfail',
                status: 'skipped',
                isHookPhase,
                durationMs: timing.durationMs,
                timingSource: timing.timingSource,
                skipReason: reason.toLowerCase().startsWith('xfail') ? reason : `xfail: ${reason}`,
                annotation: xfailReason ? `XFAIL: ${xfailReason}` : 'XFAIL'
            });
        }
        const skipReason = report.skipReason?.trim() || undefined;
        return Object.freeze({
            phase: report.when,
            detail: 'skipped',
            status: 'skipped',
            isHookPhase,
            durationMs: timing.durationMs,
            timingSource: timing.timingSource,
            ...(skipReason ? { skipReason } : {})
        });
    }

    // outcome === 'passed'
    const timing = normalizePhaseTiming(report.durationSec, report.observedElapsedMs, false);
    if (report.when === 'call' && hasWasXfail) {
        return Object.freeze({
            phase: 'call',
            detail: 'xpass',
            status: 'passed',
            isHookPhase: false,
            durationMs: timing.durationMs,
            timingSource: timing.timingSource,
            annotation: xfailReason ? `XPASS (non-strict): ${xfailReason}` : 'XPASS (non-strict)'
        });
    }

    return Object.freeze({
        phase: report.when,
        detail: 'passed',
        status: 'passed',
        isHookPhase,
        durationMs: timing.durationMs,
        timingSource: timing.timingSource
    });
}

/**
 * Maps a normalized pytest scenario outcome cleanly onto Native VS Code Test Explorer
 * state so Native Testing and Execution Inspector always agree.
 */
export function mapPytestOutcomeToTestState(
    status: ExecutionStatus,
    detail?: PytestOutcomeDetail
): NativeTestingOutcomeState {
    if (detail === 'deselected' || status === 'not_executed') {
        return 'not_executed';
    }
    if (detail === 'interrupted' || detail === 'cancelled' || status === 'cancelled') {
        return 'cancelled';
    }
    if (detail === 'missing_events' || detail === 'unknown' || status === 'unknown') {
        return 'unknown';
    }
    if (status === 'errored') {
        return 'errored';
    }
    if (status === 'failed' || status === 'undefined' || status === 'ambiguous') {
        return 'failed';
    }
    if (status === 'skipped') {
        return 'skipped';
    }
    if (status === 'passed') {
        return 'passed';
    }
    return 'unknown';
}

/**
 * Combines separate pytest `setup`, `call`, and `teardown` reports (plus
 * collection error, deselection, interruption, and cancellation flags) into
 * one authoritative `NormalizedPytestCaseOutcome`.
 *
 * Key guarantees:
 * - Setup or teardown failures ALWAYS surface as failures/errors (a teardown failure
 *   after a passing `call` becomes `'errored'`, never falsely `'passed'`).
 * - `xfail` -> `'skipped'` (`isExpectedFailure: true`), non-strict `xpass` -> `'passed'`
 *   (`isUnexpectedPass: true`), strict `xpass` -> `'failed'` (`isStrictXpass: true`).
 * - Deselected items become `'not_executed'`, never `'passed'` or `'skipped'`.
 * - Missing events (no `call` and no `setup` terminal skip/error) become `'unknown'`
 *   with `hasMissingEvents: true` — NEVER a false `'passed'`.
 * - Unknown durations remain `undefined` with `timingSource: 'unavailable'`.
 */
export function normalizePytestCaseOutcome(
    input: PytestCaseOutcomeInput
): NormalizedPytestCaseOutcome {
    if (input.collectionError) {
        const err = buildHookError('collection', input.collectionError);
        return Object.freeze({
            status: 'errored',
            detail: 'collection_error',
            nativeTestState: 'errored',
            phases: Object.freeze({}),
            timingSource: 'unavailable',
            timingComplete: false,
            error: err,
            isExpectedFailure: false,
            isUnexpectedPass: false,
            isStrictXpass: false,
            isDeselected: false,
            hasMissingEvents: false
        });
    }

    if (input.deselected) {
        return Object.freeze({
            status: 'not_executed',
            detail: 'deselected',
            nativeTestState: 'not_executed',
            phases: Object.freeze({}),
            timingSource: 'unavailable',
            timingComplete: true,
            skipReason: input.deselectionReason?.trim() || 'Deselected by pytest filter',
            isExpectedFailure: false,
            isUnexpectedPass: false,
            isStrictXpass: false,
            isDeselected: true,
            hasMissingEvents: false
        });
    }

    const reports = input.reports ?? [];
    let setup: NormalizedPytestPhaseOutcome | undefined;
    let call: NormalizedPytestPhaseOutcome | undefined;
    let teardown: NormalizedPytestPhaseOutcome | undefined;

    for (const raw of reports) {
        const normalized = normalizePytestPhaseReport(raw);
        if (normalized.phase === 'setup') {
            setup = normalized;
        } else if (normalized.phase === 'call') {
            call = normalized;
        } else if (normalized.phase === 'teardown') {
            teardown = normalized;
        }
    }

    const phases = Object.freeze({
        ...(setup ? { setup } : {}),
        ...(call ? { call } : {}),
        ...(teardown ? { teardown } : {})
    });

    // Aggregate measured durations across phases without fabricating 0ms for missing phases
    const presentPhases = [setup, call, teardown].filter(
        (p): p is NormalizedPytestPhaseOutcome => p !== undefined
    );
    const measuredPhases = presentPhases.filter(p => p.durationMs !== undefined);
    const executedPhases = presentPhases.filter(
        p => p.status !== 'skipped' && p.status !== 'not_executed'
    );
    const durationMs = measuredPhases.length > 0
        ? measuredPhases.reduce((acc, p) => acc + (p.durationMs ?? 0), 0)
        : undefined;
    const timingSource = aggregateTimingProvenance(measuredPhases.map(p => p.timingSource));
    const timingComplete = executedPhases.every(p => p.durationMs !== undefined);

    // Explicit cancellation or interruption without a definitive terminal failure
    if (input.cancelled || input.interrupted) {
        const detail: PytestOutcomeDetail = input.interrupted ? 'interrupted' : 'cancelled';
        return Object.freeze({
            status: 'cancelled',
            detail,
            nativeTestState: 'cancelled',
            phases,
            ...(durationMs !== undefined ? { durationMs } : {}),
            timingSource,
            timingComplete: false,
            isExpectedFailure: false,
            isUnexpectedPass: false,
            isStrictXpass: false,
            isDeselected: false,
            hasMissingEvents: false
        });
    }

    // 1. Setup error (call never ran)
    if (setup && setup.status === 'errored') {
        return Object.freeze({
            status: 'errored',
            detail: 'setup_error',
            nativeTestState: 'errored',
            phases,
            ...(durationMs !== undefined ? { durationMs } : {}),
            timingSource,
            timingComplete,
            error: setup.error,
            ...(teardown?.status === 'errored' ? { secondaryError: teardown.error } : {}),
            isExpectedFailure: false,
            isUnexpectedPass: false,
            isStrictXpass: false,
            isDeselected: false,
            hasMissingEvents: false
        });
    }

    // 2. Setup skipped / xfail(run=False)
    if (setup && setup.status === 'skipped') {
        if (teardown && teardown.status === 'errored') {
            return Object.freeze({
                status: 'errored',
                detail: 'teardown_error',
                nativeTestState: 'errored',
                phases,
                ...(durationMs !== undefined ? { durationMs } : {}),
                timingSource,
                timingComplete,
                error: teardown.error,
                skipReason: setup.skipReason,
                annotation: setup.annotation,
                isExpectedFailure: setup.detail === 'xfail',
                isUnexpectedPass: false,
                isStrictXpass: false,
                isDeselected: false,
                hasMissingEvents: false
            });
        }
        return Object.freeze({
            status: 'skipped',
            detail: setup.detail,
            nativeTestState: 'skipped',
            phases,
            ...(durationMs !== undefined ? { durationMs } : {}),
            timingSource,
            timingComplete: true,
            ...(setup.skipReason ? { skipReason: setup.skipReason } : {}),
            ...(setup.annotation ? { annotation: setup.annotation } : {}),
            isExpectedFailure: setup.detail === 'xfail',
            isUnexpectedPass: false,
            isStrictXpass: false,
            isDeselected: false,
            hasMissingEvents: false
        });
    }

    // 3. Missing call event (e.g., setup passed or empty report list, runner crashed before call) -> NEVER false pass!
    if (!call) {
        if (teardown && teardown.status === 'errored') {
            return Object.freeze({
                status: 'errored',
                detail: 'teardown_error',
                nativeTestState: 'errored',
                phases,
                ...(durationMs !== undefined ? { durationMs } : {}),
                timingSource,
                timingComplete: false,
                error: teardown.error,
                isExpectedFailure: false,
                isUnexpectedPass: false,
                isStrictXpass: false,
                isDeselected: false,
                hasMissingEvents: true
            });
        }
        return Object.freeze({
            status: 'unknown',
            detail: 'missing_events',
            nativeTestState: 'unknown',
            phases,
            ...(durationMs !== undefined ? { durationMs } : {}),
            timingSource,
            timingComplete: false,
            isExpectedFailure: false,
            isUnexpectedPass: false,
            isStrictXpass: false,
            isDeselected: false,
            hasMissingEvents: true
        });
    }

    // 4. Call failed (ordinary assertion failure or strict XPASS)
    if (call.status === 'failed') {
        return Object.freeze({
            status: 'failed',
            detail: call.detail,
            nativeTestState: 'failed',
            phases,
            ...(durationMs !== undefined ? { durationMs } : {}),
            timingSource,
            timingComplete,
            error: call.error,
            ...(teardown?.status === 'errored' ? { secondaryError: teardown.error } : {}),
            ...(call.annotation ? { annotation: call.annotation } : {}),
            isExpectedFailure: false,
            isUnexpectedPass: call.detail === 'xpass_strict',
            isStrictXpass: call.detail === 'xpass_strict',
            isDeselected: false,
            hasMissingEvents: false
        });
    }

    // 5. Teardown failure overrides a passing or skipped/xfail call -> errored (never false pass!)
    if (teardown && teardown.status === 'errored') {
        return Object.freeze({
            status: 'errored',
            detail: 'teardown_error',
            nativeTestState: 'errored',
            phases,
            ...(durationMs !== undefined ? { durationMs } : {}),
            timingSource,
            timingComplete,
            error: teardown.error,
            ...(call.skipReason ? { skipReason: call.skipReason } : {}),
            ...(call.annotation ? { annotation: call.annotation } : {}),
            isExpectedFailure: call.detail === 'xfail',
            isUnexpectedPass: call.detail === 'xpass',
            isStrictXpass: false,
            isDeselected: false,
            hasMissingEvents: false
        });
    }

    // 6. Call skipped or expected failure (xfail)
    if (call.status === 'skipped') {
        return Object.freeze({
            status: 'skipped',
            detail: call.detail,
            nativeTestState: 'skipped',
            phases,
            ...(durationMs !== undefined ? { durationMs } : {}),
            timingSource,
            timingComplete: true,
            ...(call.skipReason ? { skipReason: call.skipReason } : {}),
            ...(call.annotation ? { annotation: call.annotation } : {}),
            isExpectedFailure: call.detail === 'xfail',
            isUnexpectedPass: false,
            isStrictXpass: false,
            isDeselected: false,
            hasMissingEvents: false
        });
    }

    // 7. Call passed (normal pass or non-strict XPASS) and teardown did not error
    return Object.freeze({
        status: 'passed',
        detail: call.detail,
        nativeTestState: 'passed',
        phases,
        ...(durationMs !== undefined ? { durationMs } : {}),
        timingSource,
        timingComplete,
        ...(call.annotation ? { annotation: call.annotation } : {}),
        isExpectedFailure: false,
        isUnexpectedPass: call.detail === 'xpass',
        isStrictXpass: false,
        isDeselected: false,
        hasMissingEvents: false
    });
}

/**
 * Reconciles pytest's process exit code, collection reports, and normalized case
 * outcomes into a single run-level `ExecutionRunStatus` that agrees with pytest
 * and NEVER produces a false `'passed'` on missing events, collection errors, or
 * `EXIT_NO_TESTS_COLLECTED` (exit code 5).
 */
export function normalizePytestRunOutcome(
    input: PytestRunOutcomeInput
): NormalizedPytestRunOutcome {
    const collectionErrors = (input.collectionErrors ?? []).filter(r => r.outcome === 'failed');
    const hasCollectionErrors = collectionErrors.length > 0;
    const deselectedFromCases = input.cases.filter(c => c.isDeselected).length;
    const deselectedCount = Math.max(input.deselectedCount ?? 0, deselectedFromCases);
    const activeCases = input.cases.filter(c => !c.isDeselected);
    const hasCaseFailure = activeCases.some(c => isFailureStatus(c.status));
    const hasMissingCaseEvents = activeCases.some(c => c.hasMissingEvents || c.status === 'unknown');
    const hasIncompleteStream = Boolean(input.streamIncomplete);
    const expectedPositive = Math.max(0, Math.floor(input.expectedCaseCount));
    const zeroReportedForExpected = expectedPositive > 0 && activeCases.length === 0 && deselectedCount < expectedPositive;

    if (input.wasCancelled || input.wasInterrupted || input.exitCode === PYTEST_EXIT_CODE.INTERRUPTED) {
        if (hasCollectionErrors && !input.wasCancelled && !input.wasInterrupted) {
            // Pytest returns exit code 2 on collection/usage interruption errors as well
            return Object.freeze({
                runStatus: 'errored',
                exitCode: input.exitCode,
                exitCodeCategory: 'collection_error',
                noTestsCollected: false,
                missingEvents: false,
                hasCollectionErrors: true,
                deselectedCount,
                summaryMessage: `pytest collection failed with ${collectionErrors.length} error(s).`,
                processError: collectionErrors[0].error ?? buildHookError('collection', undefined)
            });
        }
        return Object.freeze({
            runStatus: 'cancelled',
            exitCode: input.exitCode,
            exitCodeCategory: 'interrupted',
            noTestsCollected: false,
            missingEvents: false,
            hasCollectionErrors,
            deselectedCount,
            summaryMessage: input.wasCancelled
                ? 'pytest execution was cancelled.'
                : 'pytest execution was interrupted (exit code 2).'
        });
    }

    if (input.processError) {
        return Object.freeze({
            runStatus: 'errored',
            exitCode: input.exitCode,
            exitCodeCategory: input.exitCode === PYTEST_EXIT_CODE.USAGE_ERROR
                ? 'usage_error'
                : input.exitCode === PYTEST_EXIT_CODE.INTERNAL_ERROR
                    ? 'internal_error'
                    : 'unexpected_exit',
            noTestsCollected: false,
            missingEvents: zeroReportedForExpected || hasMissingCaseEvents || hasIncompleteStream,
            hasCollectionErrors,
            deselectedCount,
            summaryMessage: input.processError.message,
            processError: input.processError
        });
    }

    if (hasCollectionErrors) {
        return Object.freeze({
            runStatus: 'errored',
            exitCode: input.exitCode,
            exitCodeCategory: 'collection_error',
            noTestsCollected: false,
            missingEvents: false,
            hasCollectionErrors: true,
            deselectedCount,
            summaryMessage: `pytest collection failed with ${collectionErrors.length} error(s).`,
            processError: collectionErrors[0].error ?? buildHookError('collection', undefined)
        });
    }

    if (input.exitCode === PYTEST_EXIT_CODE.NO_TESTS_COLLECTED) {
        const msg = deselectedCount > 0
            ? `pytest collected 0 runnable tests (${deselectedCount} deselected; exit code 5).`
            : 'pytest collected no tests to run (exit code 5).';
        return Object.freeze({
            runStatus: 'errored',
            exitCode: input.exitCode,
            exitCodeCategory: 'no_tests_collected',
            noTestsCollected: true,
            missingEvents: false,
            hasCollectionErrors: false,
            deselectedCount,
            summaryMessage: msg,
            processError: { message: msg, isHookOrProcessError: true }
        });
    }

    if (input.exitCode === PYTEST_EXIT_CODE.INTERNAL_ERROR) {
        const msg = 'pytest aborted due to an internal error (exit code 3).';
        return Object.freeze({
            runStatus: 'errored',
            exitCode: input.exitCode,
            exitCodeCategory: 'internal_error',
            noTestsCollected: false,
            missingEvents: zeroReportedForExpected || hasMissingCaseEvents || hasIncompleteStream,
            hasCollectionErrors: false,
            deselectedCount,
            summaryMessage: msg,
            processError: { message: msg, isHookOrProcessError: true }
        });
    }

    if (input.exitCode === PYTEST_EXIT_CODE.USAGE_ERROR) {
        const msg = 'pytest exited with a command-line usage or configuration error (exit code 4).';
        return Object.freeze({
            runStatus: 'errored',
            exitCode: input.exitCode,
            exitCodeCategory: 'usage_error',
            noTestsCollected: false,
            missingEvents: zeroReportedForExpected || hasMissingCaseEvents || hasIncompleteStream,
            hasCollectionErrors: false,
            deselectedCount,
            summaryMessage: msg,
            processError: { message: msg, isHookOrProcessError: true }
        });
    }

    if (input.exitCode === PYTEST_EXIT_CODE.TESTS_FAILED) {
        if (zeroReportedForExpected) {
            const msg = 'pytest exited with code 1 (tests failed) without emitting structured test events.';
            return Object.freeze({
                runStatus: 'errored',
                exitCode: input.exitCode,
                exitCodeCategory: 'missing_events',
                noTestsCollected: false,
                missingEvents: true,
                hasCollectionErrors: false,
                deselectedCount,
                summaryMessage: msg,
                processError: { message: msg, isHookOrProcessError: true }
            });
        }
        return Object.freeze({
            runStatus: 'failed',
            exitCode: input.exitCode,
            exitCodeCategory: 'tests_failed',
            noTestsCollected: false,
            missingEvents: hasMissingCaseEvents || hasIncompleteStream,
            hasCollectionErrors: false,
            deselectedCount,
            summaryMessage: hasIncompleteStream
                ? (input.streamIncompleteReason || 'One or more pytest scenarios failed, and the event channel ended before session_finish.')
                : 'One or more pytest scenarios failed or errored (exit code 1).'
        });
    }

    if (input.exitCode === PYTEST_EXIT_CODE.OK) {
        // Strict anti-false-pass guard: exit code 0 with missing events, incomplete stream, or recorded failures is NEVER passed
        if (zeroReportedForExpected || hasMissingCaseEvents || hasIncompleteStream) {
            const msg = zeroReportedForExpected
                ? `pytest exited with code 0 without reporting any of the ${expectedPositive} selected scenario(s).`
                : hasMissingCaseEvents
                    ? 'pytest exited with code 0, but one or more scenarios had incomplete/missing lifecycle events.'
                    : (input.streamIncompleteReason ||
                        'pytest exited with code 0, but the event channel ended before reporting session_finish.');
            return Object.freeze({
                runStatus: 'errored',
                exitCode: input.exitCode,
                exitCodeCategory: 'missing_events',
                noTestsCollected: false,
                missingEvents: true,
                hasCollectionErrors: false,
                deselectedCount,
                summaryMessage: msg,
                processError: { message: msg, isHookOrProcessError: true }
            });
        }
        if (hasCaseFailure) {
            return Object.freeze({
                runStatus: 'failed',
                exitCode: input.exitCode,
                exitCodeCategory: 'tests_failed',
                noTestsCollected: false,
                missingEvents: false,
                hasCollectionErrors: false,
                deselectedCount,
                summaryMessage: 'One or more scenarios reported failure despite exit code 0.'
            });
        }
        return Object.freeze({
            runStatus: 'passed',
            exitCode: input.exitCode,
            exitCodeCategory: 'ok',
            noTestsCollected: false,
            missingEvents: false,
            hasCollectionErrors: false,
            deselectedCount,
            summaryMessage: 'All executed pytest scenarios passed (exit code 0).'
        });
    }

    const msg = input.exitCode === null
        ? 'pytest process terminated unexpectedly without an exit code.'
        : `pytest exited with unexpected exit code ${input.exitCode}.`;
    return Object.freeze({
        runStatus: 'errored',
        exitCode: input.exitCode,
        exitCodeCategory: 'unexpected_exit',
        noTestsCollected: false,
        missingEvents: zeroReportedForExpected || hasMissingCaseEvents || hasIncompleteStream,
        hasCollectionErrors: false,
        deselectedCount,
        summaryMessage: msg,
        processError: { message: msg, isHookOrProcessError: true }
    });
}

/**
 * Converts a normalized pytest case outcome into framework-independent
 * `NormalizedExecutionEvent`s (including explicit setup/teardown hook step
 * records when hooks errored or carried durations) consumed by `ExecutionResultStore`.
 */
export function buildNormalizedEventsForPytestCase(
    runId: string,
    scenarioId: string,
    outcome: NormalizedPytestCaseOutcome,
    endTime: number = Date.now()
): readonly NormalizedExecutionEvent[] {
    const events: NormalizedExecutionEvent[] = [];
    let hookStepIdx = 0;

    if (outcome.phases.setup && (outcome.phases.setup.status === 'errored' || outcome.phases.setup.durationMs !== undefined)) {
        events.push({
            type: 'step_finished',
            runId,
            scenarioId,
            stepId: `${scenarioId}#hook:setup`,
            index: hookStepIdx++,
            keyword: 'Setup',
            text: 'Fixture setup',
            status: outcome.phases.setup.status,
            durationMs: outcome.phases.setup.durationMs,
            timingSource: outcome.phases.setup.timingSource,
            error: outcome.phases.setup.error,
            isHook: true,
            hookKind: 'setup'
        });
    }

    if (outcome.phases.teardown && (outcome.phases.teardown.status === 'errored' || outcome.phases.teardown.durationMs !== undefined)) {
        events.push({
            type: 'step_finished',
            runId,
            scenarioId,
            stepId: `${scenarioId}#hook:teardown`,
            index: hookStepIdx++,
            keyword: 'Teardown',
            text: 'Fixture teardown',
            status: outcome.phases.teardown.status,
            durationMs: outcome.phases.teardown.durationMs,
            timingSource: outcome.phases.teardown.timingSource,
            error: outcome.phases.teardown.error,
            isHook: true,
            hookKind: 'teardown'
        });
    }

    const scenarioTimingSource: TimingProvenance =
        outcome.timingSource === 'mixed'
            ? 'observed'
            : outcome.timingSource;

    events.push({
        type: 'scenario_finished',
        runId,
        scenarioId,
        status: outcome.status,
        durationMs: outcome.durationMs,
        timingSource: scenarioTimingSource,
        endTime,
        error: outcome.error,
        skipReason: outcome.skipReason,
        timingComplete: outcome.timingComplete
    });

    return Object.freeze(events);
}

function summarizeStatusBuckets(statuses: readonly ExecutionStatus[]): StatusBucketCounts {
    let passed = 0;
    let failed = 0;
    let errored = 0;
    let skipped = 0;
    let notExecuted = 0;
    let unknown = 0;
    let cancelled = 0;
    let pending = 0;
    let running = 0;

    for (const status of statuses) {
        switch (classifyExecutionStatus(status)) {
            case 'passed':
                passed++;
                break;
            case 'failed':
                failed++;
                break;
            case 'errored':
                errored++;
                break;
            case 'skipped':
                skipped++;
                break;
            case 'not_executed':
                notExecuted++;
                break;
            case 'cancelled':
                cancelled++;
                break;
            case 'pending':
                pending++;
                break;
            case 'running':
                running++;
                break;
            case 'unknown':
            default:
                unknown++;
                break;
        }
    }

    const failedTotal = failed + errored;
    const executed = passed + failedTotal;
    return Object.freeze({
        total: statuses.length,
        executed,
        passed,
        failed,
        errored,
        failedTotal,
        skipped,
        notExecuted,
        unknown,
        cancelled,
        pending,
        running,
        passRatePercent: computePassRatePercent(passed, executed)
    });
}

/**
 * Separates distinct logical test case counts from execution attempt counts
 * (for example, when flaky retries or reruns record multiple attempts for one
 * `logicalCaseId`). The authoritative final outcome for each logical case comes
 * from its highest `attemptNumber`.
 */
export function computeLogicalCaseAttemptSummary(
    scenarios: readonly Pick<ScenarioExecution, 'id' | 'status' | 'executionIdentity'>[]
): LogicalCaseAttemptSummary {
    const groups = new Map<
        string,
        Array<{ scenarioId: string; attemptNumber: number; order: number; status: ExecutionStatus }>
    >();

    for (let i = 0; i < scenarios.length; i++) {
        const sc = scenarios[i];
        const logicalCaseId = sc.executionIdentity?.logicalCaseId || sc.id;
        const attemptNumber = sc.executionIdentity?.attempt.attemptNumber ?? 1;
        const list = groups.get(logicalCaseId);
        const entry = {
            scenarioId: sc.id,
            attemptNumber,
            order: i,
            status: sc.status
        };
        if (list) {
            list.push(entry);
        } else {
            groups.set(logicalCaseId, [entry]);
        }
    }

    const byLogicalCase: LogicalCaseAttemptRecord[] = [];
    const logicalStatuses: ExecutionStatus[] = [];
    const attemptStatuses: ExecutionStatus[] = [];
    let retriedLogicalCaseCount = 0;

    for (const [logicalCaseId, entries] of groups.entries()) {
        const sorted = [...entries].sort((a, b) =>
            a.attemptNumber !== b.attemptNumber
                ? a.attemptNumber - b.attemptNumber
                : a.order - b.order
        );
        const latest = sorted[sorted.length - 1];
        if (sorted.length > 1) {
            retriedLogicalCaseCount++;
        }
        logicalStatuses.push(latest.status);
        for (const e of sorted) {
            attemptStatuses.push(e.status);
        }
        byLogicalCase.push(
            Object.freeze({
                logicalCaseId,
                attemptCount: sorted.length,
                latestAttemptNumber: latest.attemptNumber,
                latestScenarioId: latest.scenarioId,
                finalStatus: latest.status,
                attemptStatuses: Object.freeze(sorted.map(e => e.status))
            })
        );
    }

    return Object.freeze({
        logicalCaseCount: byLogicalCase.length,
        attemptCount: attemptStatuses.length,
        retriedLogicalCaseCount,
        logicalCounts: summarizeStatusBuckets(logicalStatuses),
        attemptCounts: summarizeStatusBuckets(attemptStatuses),
        byLogicalCase: Object.freeze(byLogicalCase)
    });
}
