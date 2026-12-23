import { ExecutionRunStatus, ExecutionStatus } from './core';

/**
 * Canonical, framework-independent UI presentation metadata for every
 * execution status and run status across the sidebar, Execution Inspector
 * webview, and Markdown export.
 *
 * Kept strictly pure (zero `vscode` imports) so pure analytics tests,
 * headless exports, and UI surfaces share one authoritative vocabulary.
 */
export interface ExecutionStatusSpec {
    /** Canonical status identifier (`ExecutionStatus`, `ExecutionRunStatus`, or `'unknown'`). */
    readonly id: string;
    /** Non-color Unicode symbol used alongside labels across sidebar and webview. */
    readonly symbol: string;
    /** Canonical Title Case human-readable label. */
    readonly label: string;
    /** Concise tooltip/explanation clearly distinguishing similar states (e.g. Skipped vs Not Executed). */
    readonly description: string;
    /** VS Code Codicon identifier used in native TreeViews. */
    readonly codicon: string;
    /** Optional VS Code ThemeColor identifier for native TreeViews. */
    readonly themeColor?: string;
}

export const CANONICAL_EXECUTION_STATUS_VOCABULARY: Readonly<Record<ExecutionStatus, ExecutionStatusSpec>> = Object.freeze({
    passed: Object.freeze({
        id: 'passed',
        symbol: '✓',
        label: 'Passed',
        description: 'Executed and passed.',
        codicon: 'pass',
        themeColor: 'testing.iconPassed'
    }),
    failed: Object.freeze({
        id: 'failed',
        symbol: '✗',
        label: 'Failed',
        description: 'Executed and failed an assertion or step check.',
        codicon: 'error',
        themeColor: 'testing.iconFailed'
    }),
    errored: Object.freeze({
        id: 'errored',
        symbol: '!',
        label: 'Error',
        description: 'Failed due to an unexpected runtime, lifecycle hook, or parser error.',
        codicon: 'warning',
        themeColor: 'testing.iconFailed'
    }),
    running: Object.freeze({
        id: 'running',
        symbol: '●',
        label: 'Running',
        description: 'Currently executing.',
        codicon: 'sync~spin',
        themeColor: 'testing.iconQueued'
    }),
    pending: Object.freeze({
        id: 'pending',
        symbol: '○',
        label: 'Pending',
        description: 'Queued to execute in the active run.',
        codicon: 'clock'
    }),
    skipped: Object.freeze({
        id: 'skipped',
        symbol: '–',
        label: 'Skipped',
        description: 'Explicitly skipped by a tag filter, lifecycle hook, or runner rule.',
        codicon: 'debug-step-over',
        themeColor: 'testing.iconSkipped'
    }),
    not_executed: Object.freeze({
        id: 'not_executed',
        symbol: '◦',
        label: 'Not Executed',
        description: 'Selected for this run, but never reached before execution ended.',
        codicon: 'circle-outline'
    }),
    unknown: Object.freeze({
        id: 'unknown',
        symbol: '◌',
        label: 'Unknown',
        description: 'Outcome could not be confirmed by the test runner or status token is unrecognized.',
        codicon: 'question',
        themeColor: 'testing.iconQueued'
    }),
    cancelled: Object.freeze({
        id: 'cancelled',
        symbol: '⊘',
        label: 'Cancelled',
        description: 'Stopped before completion after the run was cancelled.',
        codicon: 'circle-slash',
        themeColor: 'testing.iconSkipped'
    }),
    undefined: Object.freeze({
        id: 'undefined',
        symbol: '?',
        label: 'Undefined',
        description: 'No matching step definition was found for this step.',
        codicon: 'question',
        themeColor: 'testing.iconFailed'
    }),
    ambiguous: Object.freeze({
        id: 'ambiguous',
        symbol: '≈',
        label: 'Ambiguous',
        description: 'Multiple step definitions matched this step.',
        codicon: 'warning',
        themeColor: 'testing.iconFailed'
    })
});

export const CANONICAL_RUN_STATUS_VOCABULARY: Readonly<Record<ExecutionRunStatus, ExecutionStatusSpec>> = Object.freeze({
    starting: Object.freeze({
        id: 'starting',
        symbol: '●',
        label: 'Starting',
        description: 'Test runner is initializing.',
        codicon: 'sync~spin',
        themeColor: 'testing.iconQueued'
    }),
    running: Object.freeze({
        id: 'running',
        symbol: '●',
        label: 'Running',
        description: 'Test execution is currently in progress.',
        codicon: 'sync~spin',
        themeColor: 'testing.iconQueued'
    }),
    passed: Object.freeze({
        id: 'passed',
        symbol: '✓',
        label: 'Passed',
        description: 'All executed test cases passed.',
        codicon: 'pass-filled',
        themeColor: 'testing.iconPassed'
    }),
    failed: Object.freeze({
        id: 'failed',
        symbol: '✗',
        label: 'Failed',
        description: 'One or more executed test cases failed.',
        codicon: 'error',
        themeColor: 'testing.iconFailed'
    }),
    errored: Object.freeze({
        id: 'errored',
        symbol: '!',
        label: 'Process Error',
        description: 'Test runner process exited with an error before completing execution.',
        codicon: 'warning',
        themeColor: 'testing.iconFailed'
    }),
    cancelled: Object.freeze({
        id: 'cancelled',
        symbol: '⊘',
        label: 'Cancelled',
        description: 'Execution was cancelled before completion.',
        codicon: 'circle-slash',
        themeColor: 'testing.iconSkipped'
    })
});

const UNKNOWN_STATUS_SPEC: ExecutionStatusSpec = CANONICAL_EXECUTION_STATUS_VOCABULARY.unknown;

export function isKnownExecutionStatus(value: unknown): value is ExecutionStatus {
    return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CANONICAL_EXECUTION_STATUS_VOCABULARY, value);
}

export function isKnownRunStatus(value: unknown): value is ExecutionRunStatus {
    return typeof value === 'string' && Object.prototype.hasOwnProperty.call(CANONICAL_RUN_STATUS_VOCABULARY, value);
}

/**
 * Resolves the canonical status spec for a scenario or step status.
 * Any unrecognized, blank, or non-string status falls back cleanly to `unknown`
 * without throwing or exposing raw internal tokens.
 */
export function getExecutionStatusSpec(status: unknown): ExecutionStatusSpec {
    if (typeof status !== 'string') {
        return UNKNOWN_STATUS_SPEC;
    }
    const key = status.trim().toLowerCase();
    if (key === 'starting') {
        return CANONICAL_RUN_STATUS_VOCABULARY.starting;
    }
    if (isKnownExecutionStatus(key)) {
        return CANONICAL_EXECUTION_STATUS_VOCABULARY[key];
    }
    return UNKNOWN_STATUS_SPEC;
}

/**
 * Resolves the canonical status spec for a run-level status (`starting`, `running`,
 * `passed`, `failed`, `errored`, `cancelled`), falling back to `unknown` for
 * unrecognized or malformed inputs.
 */
export function getRunStatusSpec(status: unknown): ExecutionStatusSpec {
    if (typeof status !== 'string') {
        return UNKNOWN_STATUS_SPEC;
    }
    const key = status.trim().toLowerCase();
    if (isKnownRunStatus(key)) {
        return CANONICAL_RUN_STATUS_VOCABULARY[key];
    }
    return UNKNOWN_STATUS_SPEC;
}

export function getStatusSymbol(status: unknown): string {
    return getExecutionStatusSpec(status).symbol;
}

export function getRunStatusSymbol(status: unknown): string {
    return getRunStatusSpec(status).symbol;
}

export function getStatusLabel(status: unknown): string {
    return getExecutionStatusSpec(status).label;
}

export function getRunStatusLabel(status: unknown): string {
    return getRunStatusSpec(status).label;
}

export function getStatusDescription(status: unknown): string {
    return getExecutionStatusSpec(status).description;
}

export function getRunStatusDescription(status: unknown): string {
    return getRunStatusSpec(status).description;
}

/**
 * Normalizes and truncates arbitrary display labels safely by Unicode code points
 * so surrogate pairs (emoji, supplementary scripts) are never split, control
 * characters and line breaks cannot corrupt single-line labels or Markdown headers,
 * and blank inputs fall back deterministically.
 */
export function formatBoundedDisplayLabel(
    raw: unknown,
    maxChars: number = 120,
    fallback: string = 'Unknown'
): string {
    const safeLimit = typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars >= 4
        ? Math.floor(maxChars)
        : 120;
    const rawStr = typeof raw === 'string' ? raw : '';
    const cleaned = rawStr
        // Strip non-printable ASCII control characters while turning whitespace runs into single spaces
        .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]+/g, ' ')
        .replace(/[\r\n\t]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim();
    const resolved = cleaned.length > 0 ? cleaned : fallback;
    if (resolved.length <= safeLimit) {
        return resolved;
    }
    const codePoints = Array.from(resolved);
    if (codePoints.length <= safeLimit) {
        return resolved;
    }
    return `${codePoints.slice(0, Math.max(1, safeLimit - 1)).join('').trimEnd()}…`;
}

/**
 * Formats a scenario or Scenario Outline example title consistently across UI surfaces
 * while guarding against blank names, control characters, and extremely long labels.
 */
export function formatScenarioDisplayTitle(
    scenarioName: unknown,
    exampleLabel?: unknown,
    maxChars: number = 160
): string {
    const safeName = formatBoundedDisplayLabel(scenarioName, maxChars, 'Unnamed Scenario');
    const cleanedExample = typeof exampleLabel === 'string'
        ? exampleLabel.replace(/[\x00-\x1F\x7F]+/g, ' ').replace(/\s+/g, ' ').trim()
        : '';
    if (!cleanedExample) {
        return safeName;
    }
    const combined = `${safeName} [${cleanedExample}]`;
    const safeLimit = typeof maxChars === 'number' && Number.isFinite(maxChars) && maxChars >= 12
        ? Math.floor(maxChars)
        : 160;
    if (Array.from(combined).length <= safeLimit) {
        return combined;
    }
    const maxExampleChars = Math.max(8, Math.min(48, Math.floor(safeLimit * 0.35)));
    const boundedExample = formatBoundedDisplayLabel(cleanedExample, maxExampleChars, '');
    const remainingForName = Math.max(8, safeLimit - Array.from(boundedExample).length - 3);
    const boundedName = formatBoundedDisplayLabel(scenarioName, remainingForName, 'Unnamed Scenario');
    return `${boundedName} [${boundedExample}]`;
}

/**
 * Formats an actionable error or warning message combining what happened with
 * a concrete next step so users never face vague or dead-end error copy.
 */
export function formatActionableErrorMessage(summary: string, nextStep: string): string {
    const cleanSummary = formatBoundedDisplayLabel(summary, 300, 'Operation could not be completed');
    const cleanNext = formatBoundedDisplayLabel(nextStep, 220, '');
    const normalizedSummary = /[.!?]$/.test(cleanSummary) ? cleanSummary : `${cleanSummary}.`;
    if (!cleanNext) {
        return normalizedSummary;
    }
    const normalizedNext = /[.!?]$/.test(cleanNext) ? cleanNext : `${cleanNext}.`;
    return `${normalizedSummary} ${normalizedNext}`;
}
