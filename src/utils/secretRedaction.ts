/**
 * Framework-agnostic execution secret detection and command/output log redaction.
 *
 * Pure utility with zero VS Code or runtime-specific dependencies so shared
 * execution stores, adapters, and analytics can redact sensitive values without
 * coupling to Python-specific runtime modules.
 */

const SENSITIVE_ARG_PATTERN = /(?:^|[\s:'",;&?({\[])[A-Za-z0-9_.-]{0,32}(?:x-api-key|x-auth-token|x-access-token|password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|auth[_-]?token|bearer|private[_-]?key|client[_-]?secret|credential|proxy-authorization|authorization|set-cookie|cookie)\s*[:=]\s*\S+/i;
const SENSITIVE_KV_REPLACE_PATTERN = /((?:^|[\s:'",;&?({\[])[A-Za-z0-9_.-]{0,32}(?:x-api-key|x-auth-token|x-access-token|password|passwd|pwd|passphrase|secret|token|api[_-]?key|access[_-]?key|auth[_-]?token|bearer|private[_-]?key|client[_-]?secret|credential)["']?\s*[:=]\s*)('[^']*'|"[^"]*"|[^\s'";&)}\]]+)/gi;
const SENSITIVE_AUTH_HEADER_REPLACE_PATTERN = /(\b(?:Proxy-)?Authorization["']?\s*[:=]\s*['"]?)(?:(Bearer|Basic|Digest|Token|ApiKey)\s+([^'"\s\r\n,;}\]]+)|([^'"\s\r\n,;}\]]+))(['"]?)/gi;
const SENSITIVE_COOKIE_HEADER_REPLACE_PATTERN = /(\b(?:Set-)?Cookie["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n}\]]+)/gi;
const SENSITIVE_BEARER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const SENSITIVE_JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const SENSITIVE_PEM_START_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const SENSITIVE_PEM_END_PATTERN = /-----END [A-Z0-9 ]*PRIVATE KEY-----/;
const SENSITIVE_PEM_BLOCK_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const SENSITIVE_PEM_TRUNCATED_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*/g;
const SENSITIVE_URL_CRED_PATTERN = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/g;
const KNOWN_SECRET_TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g;
const SENSITIVE_FLAG_NAMES = new Set([
    '--password',
    '--passwd',
    '--secret',
    '--token',
    '--api-key',
    '--apikey',
    '--access-key',
    '--auth-token',
    '--bearer',
    '--credential',
    '--client-secret',
    '--private-key'
]);
const SENSITIVE_FLAG_TEXT_PATTERN = /(--(?:password|passwd|secret|token|api-key|apikey|access-key|auth-token|bearer|credential|client-secret|private-key)(?:\s+|=))([^\s'"]+|'[^']*'|"[^"]*")/gi;

/**
 * Returns `true` when an argument vector appears to contain secret/credential
 * values (e.g., `-D api_key=...`, `--token ...`, `password=...`, PEM private
 * keys, JWTs, or HTTP auth/cookie headers) so callers can refuse to persist
 * them to Workspace Settings or logs.
 */
export function containsSensitiveExecutionArg(args: readonly string[]): boolean {
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        const isSensitive =
            SENSITIVE_ARG_PATTERN.test(arg) ||
            SENSITIVE_PEM_START_PATTERN.test(arg) ||
            SENSITIVE_BEARER_PATTERN.test(arg) ||
            SENSITIVE_JWT_PATTERN.test(arg) ||
            SENSITIVE_URL_CRED_PATTERN.test(arg) ||
            KNOWN_SECRET_TOKEN_PATTERN.test(arg);
        SENSITIVE_BEARER_PATTERN.lastIndex = 0;
        SENSITIVE_JWT_PATTERN.lastIndex = 0;
        SENSITIVE_URL_CRED_PATTERN.lastIndex = 0;
        KNOWN_SECRET_TOKEN_PATTERN.lastIndex = 0;
        if (isSensitive) {
            return true;
        }
        const normalizedFlag = arg.trim().toLowerCase();
        if (SENSITIVE_FLAG_NAMES.has(normalizedFlag) && i + 1 < args.length && args[i + 1].trim().length > 0) {
            return true;
        }
        const eqIdx = normalizedFlag.indexOf('=');
        if (eqIdx > 0 && SENSITIVE_FLAG_NAMES.has(normalizedFlag.slice(0, eqIdx)) && normalizedFlag.slice(eqIdx + 1).length > 0) {
            return true;
        }
    }
    return false;
}

/**
 * Redacts potential secrets, PEM private keys, HTTP auth/session headers,
 * tokens, bearer headers, and embedded URL credentials from arbitrary command
 * log lines or spawn diagnostic text.
 */
export function redactCommandLogText(text: string): string {
    if (!text) {
        return text;
    }
    let result = text;
    if (result.includes('PRIVATE KEY-----')) {
        result = result.replace(SENSITIVE_PEM_BLOCK_PATTERN, '<redacted-private-key>');
        if (SENSITIVE_PEM_START_PATTERN.test(result)) {
            result = result.replace(SENSITIVE_PEM_TRUNCATED_PATTERN, '<redacted-private-key>');
        }
    }
    return result
        .replace(SENSITIVE_URL_CRED_PATTERN, '$1<redacted>$3')
        .replace(
            SENSITIVE_AUTH_HEADER_REPLACE_PATTERN,
            (
                _match,
                prefix: string,
                scheme: string | undefined,
                _schemeVal: string | undefined,
                _rawVal: string | undefined,
                suffix: string
            ) => (scheme ? `${prefix}${scheme} <redacted>${suffix}` : `${prefix}<redacted>${suffix}`)
        )
        .replace(SENSITIVE_COOKIE_HEADER_REPLACE_PATTERN, '$1<redacted>')
        .replace(SENSITIVE_BEARER_PATTERN, '$1 <redacted>')
        .replace(SENSITIVE_JWT_PATTERN, '<redacted>')
        .replace(SENSITIVE_FLAG_TEXT_PATTERN, '$1<redacted>')
        .replace(SENSITIVE_KV_REPLACE_PATTERN, '$1<redacted>')
        .replace(KNOWN_SECRET_TOKEN_PATTERN, '<redacted>');
}

/**
 * Returns a redacted copy of an argument vector safe for diagnostic output and
 * debug logging without modifying the live argument vector passed to the runner.
 */
export function redactExecutionArgs(args: readonly string[]): string[] {
    const redacted: string[] = [];
    for (let i = 0; i < args.length; i++) {
        const arg = String(args[i] ?? '');
        const normalizedFlag = arg.trim().toLowerCase();
        if (SENSITIVE_FLAG_NAMES.has(normalizedFlag)) {
            redacted.push(arg);
            if (i + 1 < args.length) {
                redacted.push('<redacted>');
                i++;
            }
            continue;
        }
        const eqIdx = normalizedFlag.indexOf('=');
        if (eqIdx > 0 && SENSITIVE_FLAG_NAMES.has(normalizedFlag.slice(0, eqIdx))) {
            redacted.push(`${arg.slice(0, eqIdx + 1)}<redacted>`);
            continue;
        }
        redacted.push(redactCommandLogText(arg));
    }
    return redacted;
}

export interface LineStreamSecretRedactor {
    redactLine(line: string): string;
    reset(): void;
}

/**
 * Stateful line-by-line redactor that collapses multiline PEM private key blocks
 * streamed across stdout/stderr lines so base64 key body lines never leak even
 * when chunks are processed individually.
 */
export function createLineStreamSecretRedactor(): LineStreamSecretRedactor {
    let inPrivateKeyBlock = false;
    return {
        redactLine(line: string): string {
            if (!line) {
                return line;
            }
            const trailingNewline = line.endsWith('\r\n') ? '\r\n' : line.endsWith('\n') ? '\n' : '';
            const body = trailingNewline ? line.slice(0, -trailingNewline.length) : line;

            if (inPrivateKeyBlock) {
                const endMatch = SENSITIVE_PEM_END_PATTERN.exec(body);
                if (!endMatch) {
                    return '';
                }
                inPrivateKeyBlock = false;
                const afterEnd = body.slice(endMatch.index + endMatch[0].length);
                if (!afterEnd) {
                    return '';
                }
                return `${redactCommandLogText(afterEnd)}${trailingNewline}`;
            }

            if (SENSITIVE_PEM_START_PATTERN.test(body)) {
                const singleLineRedacted = body.replace(SENSITIVE_PEM_BLOCK_PATTERN, '<redacted-private-key>');
                if (SENSITIVE_PEM_START_PATTERN.test(singleLineRedacted)) {
                    inPrivateKeyBlock = true;
                    const replaced = singleLineRedacted.replace(
                        SENSITIVE_PEM_TRUNCATED_PATTERN,
                        '<redacted-private-key>'
                    );
                    return `${redactCommandLogText(replaced)}${trailingNewline}`;
                }
                return `${redactCommandLogText(singleLineRedacted)}${trailingNewline}`;
            }

            return redactCommandLogText(line);
        },
        reset(): void {
            inPrivateKeyBlock = false;
        }
    };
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
