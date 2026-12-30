/**
 * Single source of truth for `pytest` / `pytest-bdd` `nodeid` admissibility and
 * transport limits shared identically across:
 * - Collection (`assets/vscode_pytest_bdd_collector.py`, `pytestBddCollection.ts`)
 * - Test Explorer classification (`testExplorerMetadata.ts`)
 * - Selection & Rerun (`pytestBddSelection.ts`)
 * - Run & Debug argv construction (`pytestBddAdapter.ts`)
 * - Execution event reporting & normalization (`assets/vscode_pytest_bdd_reporter.py`, `pytestBddReporter.ts`)
 *
 * Design invariants:
 * - Zero `vscode` imports (pure, deterministic, and directly unit-testable).
 * - Never truncates an executed `nodeid` silently.
 * - Reports rejected/unrepresentable lengths in characters and UTF-8 bytes
 *   without dumping raw user data from the `nodeid`.
 */

export const PYTEST_NODEID_MAX_CHARS = 4096;
export const PYTEST_NODEID_MAX_UTF8_BYTES = 8192;
export const PYTEST_NODEID_INLINE_MAX_CHARS = 512;
export const PYTEST_NODE_REF_RE = /^n\d{1,7}$/;

const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;

export type PytestNodeIdRejectionReasonCode =
    | 'empty'
    | 'leading_dash'
    | 'control_chars'
    | 'path_traversal'
    | 'exceeds_limit';

export type PytestNodeIdValidationResult =
    | {
          readonly ok: true;
          readonly nodeid: string;
          readonly charLength: number;
          readonly utf8ByteLength: number;
      }
    | {
          readonly ok: false;
          readonly reasonCode: PytestNodeIdRejectionReasonCode;
          readonly charLength: number;
          readonly utf8ByteLength: number;
          readonly message: string;
      };

export function hasPytestNodeIdPathTraversal(nodeid: string): boolean {
    const filePart = nodeid.split('::', 1)[0];
    if (!filePart) {
        return false;
    }
    const normalized = filePart.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) {
        return true;
    }
    return normalized.split('/').some(seg => seg === '..');
}

export function formatUnrepresentablePytestNodeIdReason(
    charLength: number,
    utf8ByteLength: number
): string {
    return (
        `Pytest nodeid exceeds the transport limit (${charLength} chars, ${utf8ByteLength} UTF-8 bytes; ` +
        `max ${PYTEST_NODEID_MAX_CHARS} chars / ${PYTEST_NODEID_MAX_UTF8_BYTES} UTF-8 bytes). ` +
        'Shorten the Scenario Outline parameter values or configure custom pytest IDs before running.'
    );
}

/**
 * Validates a pytest `nodeid` against the unified transport and safety contract.
 * Never truncates the ID and never embeds raw user payload text in error messages.
 */
export function validatePytestNodeId(raw: unknown): PytestNodeIdValidationResult {
    if (typeof raw !== 'string') {
        return Object.freeze({
            ok: false,
            reasonCode: 'empty',
            charLength: 0,
            utf8ByteLength: 0,
            message: 'Collected pytest nodeid cannot be empty.'
        });
    }

    const trimmed = raw.trim();
    const charLength = trimmed.length;
    const utf8ByteLength = Buffer.byteLength(trimmed, 'utf8');

    if (charLength === 0) {
        return Object.freeze({
            ok: false,
            reasonCode: 'empty',
            charLength: 0,
            utf8ByteLength: 0,
            message: 'Collected pytest nodeid cannot be empty.'
        });
    }
    if (trimmed.startsWith('-')) {
        return Object.freeze({
            ok: false,
            reasonCode: 'leading_dash',
            charLength,
            utf8ByteLength,
            message: `Invalid pytest nodeid (${charLength} chars, ${utf8ByteLength} UTF-8 bytes): nodeid cannot start with '-'.`
        });
    }
    if (CONTROL_CHAR_RE.test(trimmed)) {
        return Object.freeze({
            ok: false,
            reasonCode: 'control_chars',
            charLength,
            utf8ByteLength,
            message: `Invalid pytest nodeid (${charLength} chars, ${utf8ByteLength} UTF-8 bytes): contains control characters.`
        });
    }
    if (hasPytestNodeIdPathTraversal(trimmed)) {
        return Object.freeze({
            ok: false,
            reasonCode: 'path_traversal',
            charLength,
            utf8ByteLength,
            message: `Refusing pytest nodeid (${charLength} chars, ${utf8ByteLength} UTF-8 bytes) with unsafe path traversal or absolute path outside project root.`
        });
    }
    if (charLength > PYTEST_NODEID_MAX_CHARS || utf8ByteLength > PYTEST_NODEID_MAX_UTF8_BYTES) {
        return Object.freeze({
            ok: false,
            reasonCode: 'exceeds_limit',
            charLength,
            utf8ByteLength,
            message: formatUnrepresentablePytestNodeIdReason(charLength, utf8ByteLength)
        });
    }

    return Object.freeze({
        ok: true,
        nodeid: trimmed,
        charLength,
        utf8ByteLength
    });
}
