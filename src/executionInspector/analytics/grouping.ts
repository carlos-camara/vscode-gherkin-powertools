import * as crypto from 'crypto';
import {
    ExecutionError,
    ExecutionRun,
    FAILURE_FINGERPRINT_VERSION,
    FailureCluster,
    FailureFingerprint,
    ScenarioExecution,
    ScenarioOutlineExamplesBlockResult,
    ScenarioOutlineResultsView,
    ScenarioOutlineRowResult,
    ScenarioSourceFreshness,
    SourceFileSnapshot,
    StepExecution,
    extractExceptionType,
    isFailureStatus,
    isTerminalRunStatus,
    normalizeCanonicalComparisonUri,
    normalizeComparisonResource,
    stripAnsi
} from '../core';
import {
    classifyExecutionStatus,
    getExecutableLeafScenarios,
    sanitizeDurationMs
} from './statistics';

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
 * Redacts sensitive tokens, private keys, HTTP auth/session headers, embedded
 * URL credentials, and local user home paths from failure strings used in
 * fingerprints, group labels, and exported summaries without mutating raw
 * in-memory `ExecutionError` records.
 */
export function redactSensitiveFailureText(text: string): string {
    if (!text) {
        return '';
    }
    let result = text;
    if (result.includes('PRIVATE KEY-----')) {
        result = result.replace(
            /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
            '<redacted-private-key>'
        );
    }
    result = result
        // Local user home directories (Windows & POSIX)
        .replace(/\b[A-Za-z]:[\\/]Users[\\/][^\\/\s"':;]+/gi, '<home>')
        .replace(/(?:\/Users\/|\/home\/)[^/\s"':;]+/gi, '<home>')
        // Embedded URL credentials (scheme://user:pass@host)
        .replace(
            /\b(https?|wss?|ftp|ssh|postgres(?:ql)?|mysql|redis|amqp|mongodb(?:\+srv)?):\/\/[^/\s:@]+:[^/\s@]+@/gi,
            '$1://<redacted>@'
        )
        // HTTP Authorization / Proxy-Authorization headers (colon or equals, optional JSON quotes)
        .replace(
            /(\b(?:Proxy-)?Authorization["']?\s*[:=]\s*['"]?)(?:(Bearer|Basic|Digest|Token|ApiKey)\s+([^'"\s\r\n,;}\]]+)|([^'"\s\r\n,;}\]]+))(['"]?)/gi,
            (
                _match,
                prefix: string,
                scheme: string | undefined,
                _schemeVal: string | undefined,
                _rawVal: string | undefined,
                suffix: string
            ) => (scheme ? `${prefix}${scheme} <redacted>${suffix}` : `${prefix}<redacted>${suffix}`)
        )
        // HTTP Cookie / Set-Cookie headers (redact full cookie payload across semicolon-separated pairs)
        .replace(
            /(\b(?:Set-)?Cookie["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n}\]]+)/gi,
            '$1<redacted>'
        )
        // Standalone Bearer / Basic tokens
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}\b/gi, '$1 <redacted>')
        // JWT tokens
        .replace(/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '<redacted-jwt>')
        // Common VCS / cloud / API secret token prefixes
        .replace(
            /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g,
            '<redacted-token>'
        );
    // Key-value secret assignments & API/auth headers (e.g. X-API-Key, db_password='...', password=...)
    // Guarded by separator check and bounded prefix length ({0,32}) to prevent quadratic backtracking on long payloads.
    if (result.includes(':') || result.includes('=')) {
        result = result.replace(
            /(\b[A-Za-z0-9_.-]{0,32}(?:x-api-key|x-auth-token|x-access-token|password|passwd|pwd|passphrase|secret|api[_-]?key|access[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|vsce[_-]?pat|ovsx[_-]?pat|credential|token)["']?\s*[:=]\s*)(?:(['"])([^'"\r\n]*)\2|([^'"\s,;}\])]+))/gi,
            (_m, prefix: string, quote: string | undefined) =>
                quote ? `${prefix}${quote}<redacted>${quote}` : `${prefix}<redacted>`
        );
    }
    return result;
}

const SENSITIVE_EXAMPLE_COLUMN_RE =
    /(?:password|passwd|passphrase|secret|api[\s_-]?key|access[\s_-]?key|auth[\s_-]?key|private[\s_-]?key|credential|authorization|cookie|bearer|jwt|vsce[\s_-]?pat|ovsx[\s_-]?pat|(?:^|[\s_.-])(?:pwd|pat)(?:$|[\s_.-])|(?:^|[\s_.-]|auth|access|refresh|session|csrf|xsrf|bearer|oauth|api|client|user|service|secret)[\s_-]?token(?:$|[\s_.-]))/i;
const NON_SENSITIVE_TOKEN_METRIC_COLUMN_RE =
    /(?:^(?:max|min|num|total|input|output|prompt|completion)[\s_-]?tokens?$|token[\s_-]?(?:count|limit|len|length|size|budget)$)/i;

/**
 * Returns `true` when a Gherkin `Examples:` header column name indicates a
 * credential, password, secret, or auth token so cell values can be redacted
 * even when the raw value itself has no recognizable token prefix.
 */
export function isSensitiveExampleColumn(columnName: string | undefined): boolean {
    if (!columnName) {
        return false;
    }
    const normalized = columnName.trim();
    if (!normalized || NON_SENSITIVE_TOKEN_METRIC_COLUMN_RE.test(normalized)) {
        return false;
    }
    return SENSITIVE_EXAMPLE_COLUMN_RE.test(normalized);
}

/**
 * Redacts an individual `Examples:` cell value based on both its column header
 * semantics and inline secret patterns while preserving empty cells.
 */
export function redactExampleCellValue(columnName: string | undefined, value: string): string {
    const raw = String(value ?? '');
    if (!raw.trim()) {
        return raw;
    }
    if (isSensitiveExampleColumn(columnName)) {
        return '<redacted>';
    }
    return redactSensitiveFailureText(raw);
}

/**
 * Redacts all cell values in an `Examples:` row using column-aware and
 * pattern-aware redaction without mutating the source arrays.
 */
export function redactExampleRowValues(
    columns: readonly string[] | undefined,
    values: readonly string[] | undefined
): string[] {
    if (!Array.isArray(values) || values.length === 0) {
        return [];
    }
    return values.map((val, idx) => redactExampleCellValue(columns?.[idx], String(val ?? '')));
}

/**
 * Collects unique non-empty cell values from sensitive `Examples:` columns
 * (such as `password`, `secret`, `token`, `api_key`), sorted longest-first
 * so compound secrets are redacted cleanly before shorter substrings.
 */
export function extractSensitiveExampleValues(
    columns: readonly string[] | undefined,
    values: readonly string[] | undefined
): string[] {
    if (!Array.isArray(columns) || !Array.isArray(values)) {
        return [];
    }
    const seen = new Set<string>();
    const len = Math.min(columns.length, values.length);
    for (let i = 0; i < len; i++) {
        if (!isSensitiveExampleColumn(columns[i])) {
            continue;
        }
        const rawVal = String(values[i] ?? '').trim();
        if (rawVal) {
            seen.add(rawVal);
        }
    }
    return [...seen].sort((a, b) => b.length - a.length);
}

/**
 * Replaces any sensitive `Examples:` cell values embedded inside derived
 * identifiers or rendered step text (for example pytest-bdd `[user-pass]`
 * nodeids or substituted step lines) with `<redacted>`.
 */
export function redactSensitiveExampleValuesInText(
    text: string,
    sensitiveValues: readonly string[]
): string {
    if (!text || sensitiveValues.length === 0) {
        return text;
    }
    let result = text;
    for (const secret of sensitiveValues) {
        if (secret && result.includes(secret)) {
            result = result.split(secret).join('<redacted>');
        }
    }
    return result;
}

/**
 * Redacts a compact `exampleLabel` in place using both inline secret patterns
 * and column-aware sensitive cell replacement, without expanding long cell
 * payloads into the label.
 */
export function redactExampleLabel(
    label: string | undefined,
    columns: readonly string[] | undefined,
    values: readonly string[] | undefined
): string | undefined {
    if (!label) {
        return label;
    }
    const result = redactSensitiveFailureText(label);
    return redactSensitiveExampleValuesInText(result, extractSensitiveExampleValues(columns, values));
}

/**
 * Formats a redacted `col=val | ...` summary for an `Examples:` row, falling
 * back to pattern-redacted `fallbackText` when structured values are unavailable.
 * Optional `maxCellChars` keeps summary strings bounded for long cell payloads.
 */
export function formatRedactedExampleRowSummary(
    columns: readonly string[] | undefined,
    values: readonly string[] | undefined,
    fallbackText?: string,
    maxCellChars?: number
): string | undefined {
    if (Array.isArray(values) && values.length > 0) {
        const redactedVals = redactExampleRowValues(columns, values);
        const parts = redactedVals.map((val, idx) => {
            const boundedVal =
                typeof maxCellChars === 'number' && maxCellChars > 0 && val.length > maxCellChars
                    ? `${val.slice(0, maxCellChars)}…`
                    : val;
            const col = columns?.[idx]?.trim();
            return col ? `${col}=${boundedVal}` : boundedVal;
        });
        const joined = parts.join(' | ').trim();
        if (joined) {
            return joined;
        }
    }
    if (fallbackText && fallbackText.trim()) {
        return redactSensitiveFailureText(fallbackText.trim());
    }
    return undefined;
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
        norm.includes('/site-packages/_pytest/') ||
        norm.includes('/dist-packages/_pytest/') ||
        norm.includes('/site-packages/pytest/') ||
        norm.includes('/dist-packages/pytest/') ||
        norm.includes('/site-packages/pluggy/') ||
        norm.includes('/dist-packages/pluggy/') ||
        norm.includes('/site-packages/pytest_bdd/') ||
        norm.includes('/dist-packages/pytest_bdd/') ||
        norm.includes('vscode_pytest_bdd_reporter.py') ||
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
                continue;
            }
            const pytestMatch = rawLine.match(/^\s*([^\s:()"']+\.py):\d+:(?:\s*in\s+([^\r\n]+))?/);
            if (pytestMatch) {
                pyFrames.push({
                    filePath: pytestMatch[1].trim(),
                    funcName: pytestMatch[2]?.trim()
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
    const rawSteps = Array.isArray(scenario.steps) ? scenario.steps : [];
    const failedStep = rawSteps.find(st => st && isFailureStatus(st.status));
    const failureOrigin = scenario.failureOrigin ?? scenario.error?.failureOrigin;
    const preferScenarioError =
        Boolean(scenario.error) &&
        (failureOrigin === 'setup' || failureOrigin === 'teardown' || failureOrigin === 'collection' || !failedStep);
    const err = preferScenarioError ? scenario.error : (failedStep?.error || scenario.error);
    const rawMsg = stripAnsi(err?.message || '').trim();
    const rawStack = stripAnsi(err?.stackTrace || '').trim();

    const fallbackLabel = `${scenario.status} (no error message)`;
    const rawHeadline = extractErrorHeadline(err, fallbackLabel);
    const exceptionType = err?.exceptionType || extractExceptionType(rawMsg) || extractExceptionType(rawStack);
    const sourceFrame = extractReliableErrorSource(err, failedStep);

    const sensitiveExampleValues = extractSensitiveExampleValues(
        scenario.exampleColumns,
        scenario.exampleValues
    );
    const safeHeadline = redactSensitiveExampleValuesInText(
        redactSensitiveFailureText(rawHeadline),
        sensitiveExampleValues
    );
    const normalizedHeadline = redactSensitiveExampleValuesInText(
        normalizeVolatileFailureTokens(rawHeadline),
        sensitiveExampleValues
    );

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

    const originScope =
        failureOrigin && failureOrigin !== 'step' ? failureOrigin : undefined;
    const canonicalPayload = JSON.stringify({
        v: FAILURE_FINGERPRINT_VERSION,
        status: classifyExecutionStatus(scenario.status),
        ...(originScope ? { failureOrigin: originScope } : {}),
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
function buildScenarioOutlineResultsFromRows(
    run: ExecutionRun,
    selected: ScenarioExecution,
    matchingRows: ScenarioExecution[],
    options?: {
        isWorkspaceTrusted?: boolean;
        sourceFreshnessByUri?: Readonly<Record<string, ScenarioSourceFreshness>>;
    }
): ScenarioOutlineResultsView | undefined {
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
            ? redactExampleRowValues(rawColumns, sc.exampleValues)
            : [fallbackText ? redactSensitiveFailureText(fallbackText) : 'Unknown'];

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
                durationMs: sc.timingSource === 'unavailable' ? undefined : sanitizeDurationMs(sc.durationMs),
                columns: [...rawColumns],
                values: [...rawValues],
                exampleLabel: sc.exampleLabel
                    ? redactExampleLabel(sc.exampleLabel, rawColumns, sc.exampleValues)
                    : undefined,
                tags: sc.tags ? [...sc.tags] : undefined,
                isSelected: sc.id === selected.id,
                canNavigate,
                canRerun,
                canDebug,
                sourceFreshness,
                isStaleNavigation,
                hasMissingMetadata: missingRowValues || (!hasGroupName && !hasGroupIndex),
                ...(sc.runtimeNodeId ? { runtimeNodeId: sc.runtimeNodeId } : {}),
                ...(sc.customParameterId ? { customParameterId: redactSensitiveFailureText(sc.customParameterId) } : {}),
                ...(sc.bindingName ? { bindingName: redactSensitiveFailureText(sc.bindingName) } : {}),
                ...(sc.outcomeAnnotation ? { outcomeAnnotation: sc.outcomeAnnotation } : {}),
                ...(sc.failureOrigin ? { failureOrigin: sc.failureOrigin } : {})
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
                    const missingColumnIndices: number[] = [];
                    const normalizedValues = b.columns.length > 0
                        ? b.columns.map((_, colIdx) => {
                              if (entry.row.hasMissingMetadata && entry.row.columns.length === 1 && entry.row.columns[0] === 'Example' && entry.row.values[0] === 'Unknown') {
                                  missingColumnIndices.push(colIdx);
                                  return 'Unknown';
                              }
                              if (colIdx < entry.row.values.length) {
                                  return entry.row.values[colIdx];
                              }
                              missingColumnIndices.push(colIdx);
                              return 'Unknown';
                          })
                        : entry.row.values;
                    return {
                        ...entry.row,
                        rowIndex: typeof entry.row.rowIndex === 'number' ? entry.row.rowIndex : idx,
                        columns: [...b.columns],
                        values: normalizedValues,
                        ...(missingColumnIndices.length > 0 ? { missingColumnIndices } : {})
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

    const distinctSourceRows = new Set<string>();
    const distinctBindings = new Set<string>();
    for (const blk of sortedBlocks) {
        for (const r of blk.rows) {
            distinctSourceRows.add(`${blk.groupKey}::${r.rowIndex}::${r.line ?? 'na'}`);
            if (r.bindingName) {
                distinctBindings.add(r.bindingName);
            }
        }
    }
    const distinctSourceRowCount = distinctSourceRows.size;
    const hasMultipleInvocationsPerRow = matchingRows.length > distinctSourceRowCount;
    const hasMultipleBindings = distinctBindings.size > 1;

    return {
        outlineScenarioId: selected.scenarioId || selected.id,
        outlineName: selected.scenarioName || 'Unknown Scenario',
        featureName: selected.featureName || 'Unknown Feature',
        featureUri: selected.featureUri,
        totalRows: matchingRows.length,
        ...(distinctSourceRowCount > 0 ? { distinctSourceRowCount } : {}),
        ...(hasMultipleInvocationsPerRow ? { hasMultipleInvocationsPerRow: true } : {}),
        ...(hasMultipleBindings ? { hasMultipleBindings: true } : {}),
        isPartialSelection: run.selection?.kind === 'partial',
        blocks: sortedBlocks
    };
}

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
    return buildScenarioOutlineResultsFromRows(run, selected, matchingRows, options);
}

/**
 * Single-pass O(N) builder returning deduplicated Scenario Outline views keyed by
 * outline identity plus a compact `scenarioId -> outlineKey` pointer map so JSON
 * serialization stays strictly O(R) instead of duplicating tables O(R^2) per row.
 */
export function buildDeduplicatedScenarioOutlineResults(
    run: ExecutionRun,
    options?: {
        isWorkspaceTrusted?: boolean;
        sourceFreshnessByUri?: Readonly<Record<string, ScenarioSourceFreshness>>;
    }
): {
    byKey: Record<string, ScenarioOutlineResultsView>;
    keyByScenarioId: Record<string, string>;
    totalRows: number;
} {
    const groupedRows = new Map<string, ScenarioExecution[]>();
    let totalRows = 0;
    for (const sc of getExecutableLeafScenarios(run)) {
        if (!sc.isOutlineExample) {
            continue;
        }
        totalRows++;
        const outlineKey = getOutlineIdentityKey(sc);
        let list = groupedRows.get(outlineKey);
        if (!list) {
            list = [];
            groupedRows.set(outlineKey, list);
        }
        list.push(sc);
    }

    const byKey: Record<string, ScenarioOutlineResultsView> = {};
    const keyByScenarioId: Record<string, string> = {};
    for (const [outlineKey, rows] of groupedRows.entries()) {
        const built = buildScenarioOutlineResultsFromRows(run, rows[0], rows, options);
        if (!built) {
            continue;
        }
        byKey[outlineKey] = built;
        for (const sc of rows) {
            keyByScenarioId[sc.id] = outlineKey;
        }
    }

    return { byKey, keyByScenarioId, totalRows };
}

/**
 * Precomputes Scenario Outline Results views keyed by each outline example's `scenarioId`
 * in a single O(N) pass so direct callers remain backwards-compatible without O(N*G) scans.
 */
export function buildAllScenarioOutlineResults(
    run: ExecutionRun,
    options?: {
        isWorkspaceTrusted?: boolean;
        sourceFreshnessByUri?: Readonly<Record<string, ScenarioSourceFreshness>>;
    }
): Record<string, ScenarioOutlineResultsView> {
    const { byKey, keyByScenarioId } = buildDeduplicatedScenarioOutlineResults(run, options);
    const byScenarioId: Record<string, ScenarioOutlineResultsView> = {};
    for (const [scenarioId, key] of Object.entries(keyByScenarioId)) {
        const view = byKey[key];
        if (view) {
            byScenarioId[scenarioId] = view;
        }
    }
    return byScenarioId;
}
