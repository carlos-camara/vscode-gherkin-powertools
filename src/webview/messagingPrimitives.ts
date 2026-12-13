/**
 * Shared, pure runtime validation primitives for typed VS Code webview
 * messaging contracts. Contains zero `vscode` imports so validators remain
 * deterministic and directly testable.
 */

export const WEBVIEW_PROTOCOL_VERSION = 1 as const;
export type WebviewProtocolVersion = typeof WEBVIEW_PROTOCOL_VERSION;

export const DEFAULT_MAX_WEBVIEW_PAYLOAD_BYTES = 256 * 1024;
export const MAX_WEBVIEW_URI_LENGTH = 2048;
export const MAX_WEBVIEW_LINE_NUMBER = 1_000_000;

const FORBIDDEN_OWN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
// eslint-disable-next-line no-control-regex
const CONTROL_CHAR_REGEX = /[\u0000-\u001f\u007f]/;

/**
 * Verifies that `value` is a plain non-array object without own prototype-pollution keys.
 */
export function isPlainRecord(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
        return false;
    }
    for (const key of Object.keys(value)) {
        if (FORBIDDEN_OWN_KEYS.has(key)) {
            return false;
        }
    }
    return true;
}

/**
 * Checks whether a string contains ASCII control characters (including NUL, CR, LF, ESC).
 */
export function hasControlChars(value: string): boolean {
    return CONTROL_CHAR_REGEX.test(value);
}

/**
 * Checks that every own enumerable key on `record` belongs to `allowedKeys`.
 */
export function hasOnlyAllowedKeys(
    record: Record<string, unknown>,
    allowedKeys: ReadonlySet<string>
): boolean {
    for (const key of Object.keys(record)) {
        if (!allowedKeys.has(key)) {
            return false;
        }
    }
    return true;
}

/**
 * Validates the optional or required protocol version field on a webview message.
 * When `raw` is omitted (`undefined`), it is accepted unless `requireExplicit` is true;
 * whenever supplied, it must strictly equal `WEBVIEW_PROTOCOL_VERSION` (1).
 */
export function isValidProtocolVersion(raw: unknown, requireExplicit: boolean = false): boolean {
    if (raw === undefined) {
        return !requireExplicit;
    }
    return raw === WEBVIEW_PROTOCOL_VERSION;
}

/**
 * Ensures an untrusted message payload serializes cleanly within `maxBytes` UTF-8 bytes,
 * rejecting oversized objects, circular structures, or throwing property getters.
 */
export function isWithinPayloadSizeLimit(
    raw: unknown,
    maxBytes: number = DEFAULT_MAX_WEBVIEW_PAYLOAD_BYTES
): boolean {
    try {
        const serialized = JSON.stringify(raw);
        if (typeof serialized !== 'string') {
            return false;
        }
        return Buffer.byteLength(serialized, 'utf8') <= maxBytes;
    } catch {
        return false;
    }
}

/**
 * Validates a bounded string identifier (`runId`, `scenarioId`, `stepId`, `ruleId`, etc.),
 * rejecting non-strings, oversized values, control characters, and whitespace-only IDs
 * unless `allowEmpty` is explicitly enabled.
 */
export function validateBoundedId(
    raw: unknown,
    maxLength: number,
    allowEmpty: boolean = false
): string | undefined {
    if (typeof raw !== 'string' || raw.length > maxLength || hasControlChars(raw)) {
        return undefined;
    }
    if (!allowEmpty && raw.trim().length === 0) {
        return undefined;
    }
    return raw;
}

/**
 * Validates a finite integer line number within `[minLine, maxLine]`.
 */
export function validateBoundedLine(
    raw: unknown,
    minLine: number = 1,
    maxLine: number = MAX_WEBVIEW_LINE_NUMBER
): number | undefined {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw)) {
        return undefined;
    }
    if (raw < minLine || raw > maxLine) {
        return undefined;
    }
    return raw;
}
