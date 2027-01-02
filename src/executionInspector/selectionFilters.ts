/**
 * Pure, VS Code-free normalization and allowlist validation helpers for
 * selection filter CLI options (`-m`, `-k`, and `--deselect`).
 *
 * Keeps the raw argument vector passed to the test runner untouched while
 * giving selection inspection, Execution Inspector fingerprints, and the test
 * controller a single consistent parser for separated (`-m expr`), equals
 * (`-m=expr`), and attached (`-mexpr`) forms.
 */

export type PytestFilterFlag = '-k' | '-m';
export type PytestSelectionFilterFlag = PytestFilterFlag | '--deselect';
export type PytestFilterArgForm = 'separated' | 'equals' | 'attached';

export interface ParsedPytestFilterArg {
    readonly flag: PytestSelectionFilterFlag;
    readonly expression: string;
    readonly consumedTokens: 1 | 2;
    readonly form: PytestFilterArgForm;
}

/**
 * Known pytest CLI flags (excluding `-k`, `-m`, and `--deselect`) that consume
 * the immediately following argv token as their option value when not written
 * with `=`. Shared so option values are never misclassified as filters or
 * stray positional targets.
 */
export const PYTEST_NON_FILTER_VALUE_FLAGS: ReadonlySet<string> = new Set<string>([
    '-c',
    '--config-file',
    '-o',
    '--override-ini',
    '-p',
    '-n',
    '--numprocesses',
    '--dist',
    '-W',
    '--pythonwarnings',
    '--rootdir',
    '--basetemp',
    '--confcutdir',
    '--ignore',
    '--ignore-glob',
    '--tb',
    '--capture',
    '--show-capture',
    '--color',
    '--code-highlight',
    '--maxfail',
    '--durations',
    '--durations-min',
    '--junitxml',
    '--junit-prefix',
    '--log-level',
    '--log-format',
    '--log-date-format',
    '--log-cli-level',
    '--log-cli-format',
    '--log-cli-date-format',
    '--log-file',
    '--log-file-level',
    '--log-file-format',
    '--log-file-date-format',
    '--lfnf',
    '--last-failed-no-failures',
    '--verbosity',
    '--assert',
    '--import-mode',
    '--doctest-glob',
    '--doctest-report',
    '--timeout',
    '--timeout-method',
    '--cov',
    '--cov-report',
    '--cov-config',
    '--cov-fail-under',
    '--html',
    '--reruns',
    '--reruns-delay',
    '-r',
    '--pastebin',
    '--result-log'
]);

const SAFE_PYTEST_FILTER_EXPRESSION_PATTERN = /^[@A-Za-z0-9_.,~()\s-]{1,128}$/;
const SECRET_LIKE_FILTER_TOKEN_PATTERN =
    /(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|auth[_-]?token|bearer|private[_-]?key|client[_-]?secret|credential|ghp_|github_pat_|gho_|sk-[a-z0-9]|akia[0-9a-z]{12}|eyj[a-z0-9_-]{8,}\.eyj|:\/\/[^/\s:@]+:[^/\s@]+@)/i;

/**
 * Validates whether a pytest `-m` / `-k` filter expression is safe to display
 * in public Execution Inspector summaries, fingerprints, and diagnostics.
 * Paths, assignments, credentials, and arbitrary unsafe characters are rejected.
 */
export function isSafePytestFilterExpression(expression: string): boolean {
    const trimmed = expression.trim();
    return (
        trimmed.length > 0 &&
        SAFE_PYTEST_FILTER_EXPRESSION_PATTERN.test(trimmed) &&
        !SECRET_LIKE_FILTER_TOKEN_PATTERN.test(trimmed)
    );
}

/**
 * Formats a pytest filter for user-facing conflict diagnostics without ever
 * leaking private or non-allowlisted filter values.
 */
export function formatSafePytestFilterForDiagnostic(
    flag: PytestSelectionFilterFlag,
    expression: string
): string {
    const trimmed = expression.trim();
    if ((flag === '-m' || flag === '-k') && isSafePytestFilterExpression(trimmed)) {
        return `${flag} ${JSON.stringify(trimmed)}`;
    }
    return `${flag} <omitted>`;
}

/**
 * Parses a pytest selection filter (`-m`, `-k`, or `--deselect`) at `index`
 * within `args`.
 *
 * Matches pytest's exact short-option semantics:
 * - `-m` and `-k` are strictly lowercase (`-M` and `-K` are ignored).
 * - Supports separated (`-m passing`), equals (`-m=passing`), and attached
 *   (`-mpassing`, `-mpassing and not slow`, `-k(pricing or checkout)`).
 * - Does not match long options starting with `--` (`--markers`, `--maxfail`).
 * - Supports `--deselect <nodeid>` and `--deselect=<nodeid>`.
 */
export function parsePytestFilterArgAt(
    args: readonly string[],
    index: number
): ParsedPytestFilterArg | undefined {
    const raw = typeof args[index] === 'string' ? args[index].trim() : '';
    if (!raw || raw === '--') {
        return undefined;
    }

    if (raw === '-m' || raw === '-k') {
        if (index + 1 < args.length) {
            const nextRaw = typeof args[index + 1] === 'string' ? args[index + 1].trim() : '';
            if (nextRaw === '' || !nextRaw.startsWith('-')) {
                return {
                    flag: raw,
                    expression: nextRaw,
                    consumedTokens: 2,
                    form: 'separated'
                };
            }
        }
        return {
            flag: raw,
            expression: '',
            consumedTokens: 1,
            form: 'separated'
        };
    }

    if (raw.startsWith('-m=') || raw.startsWith('-k=')) {
        const flag: PytestFilterFlag = raw.startsWith('-m=') ? '-m' : '-k';
        return {
            flag,
            expression: raw.slice(3).trim(),
            consumedTokens: 1,
            form: 'equals'
        };
    }

    if ((raw.startsWith('-m') || raw.startsWith('-k')) && !raw.startsWith('--') && raw.length > 2) {
        const flag: PytestFilterFlag = raw.startsWith('-m') ? '-m' : '-k';
        return {
            flag,
            expression: raw.slice(2).trim(),
            consumedTokens: 1,
            form: 'attached'
        };
    }

    if (raw === '--deselect') {
        if (index + 1 < args.length) {
            const nextRaw = typeof args[index + 1] === 'string' ? args[index + 1].trim() : '';
            if (nextRaw === '' || !nextRaw.startsWith('-')) {
                return {
                    flag: '--deselect',
                    expression: nextRaw,
                    consumedTokens: 2,
                    form: 'separated'
                };
            }
        }
        return {
            flag: '--deselect',
            expression: '',
            consumedTokens: 1,
            form: 'separated'
        };
    }

    if (raw.startsWith('--deselect=')) {
        return {
            flag: '--deselect',
            expression: raw.slice('--deselect='.length).trim(),
            consumedTokens: 1,
            form: 'equals'
        };
    }

    return undefined;
}
