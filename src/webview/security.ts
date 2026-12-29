import * as crypto from 'crypto';
import * as vscode from 'vscode';

const ALLOWED_OPEN_FILE_SCHEMES = new Set(['file', 'untitled', 'vscode-remote', 'vscode-vfs']);
const ALLOWED_LOCAL_WEBVIEW_ASSET_SCHEMES = new Set([
    'vscode-resource:',
    'vscode-webview-resource:',
    'vscode-webview:'
]);
const VALID_NONCE_RE = /^[A-Za-z0-9+/=_-]{8,128}$/;
const UNSAFE_CSP_TOKEN_RE = /[;'"<>\r\n\t]/;
const FORBIDDEN_CSP_SOURCE_KEYWORDS = new Set([
    'unsafe-inline',
    'unsafe-eval',
    'unsafe-hashes',
    'strict-dynamic',
    'wasm-unsafe-eval',
    '*'
]);

export interface WebviewCspOptions {
    /** Cryptographic nonce required for `<script nonce="...">` or `<style nonce="...">`. */
    readonly nonce?: string;
    /** VS Code `webview.cspSource` origin string (sanitized before interpolation). */
    readonly cspSource?: string;
    /** Whether scripts with the matching nonce are permitted (defaults to `true`). */
    readonly allowScripts?: boolean;
    /** Whether inline `style="..."` attributes are permitted (defaults to `false`). */
    readonly allowInlineStyles?: boolean;
    /** Whether `data:` images are permitted in `img-src` (defaults to `false`). */
    readonly allowDataImages?: boolean;
}

/**
 * Generates a fresh 128-bit cryptographically random nonce safe for HTML attributes
 * and Content Security Policy `'nonce-...'` tokens.
 */
export function generateWebviewNonce(): string {
    return crypto.randomBytes(16).toString('hex');
}

/**
 * Validates that a webview CSP nonce is present, sufficiently long, and free of
 * delimiter/injection characters. Throws on missing or malformed nonces so callers
 * can never emit a weak or broken CSP header silently.
 */
export function assertValidWebviewNonce(nonce: unknown): string {
    if (typeof nonce !== 'string' || !VALID_NONCE_RE.test(nonce)) {
        throw new Error('Invalid or missing webview CSP nonce.');
    }
    return nonce;
}

/**
 * Sanitizes VS Code's `webview.cspSource` into safe space-delimited CSP source tokens,
 * stripping control characters, delimiters, or unsafe directives.
 */
export function sanitizeCspSource(cspSource?: string): string {
    if (typeof cspSource !== 'string' || cspSource.trim().length === 0) {
        return '';
    }
    // Never allow injected CSP directive separators (`;` or newlines) to leak trailing origins.
    const primarySegment = cspSource.split(/[;\r\n]/)[0];
    const tokens = primarySegment
        .trim()
        .split(/\s+/)
        .filter(token => {
            if (!token || UNSAFE_CSP_TOKEN_RE.test(token)) {
                return false;
            }
            const normalized = token.replace(/^'+|'+$/g, '').toLowerCase();
            if (FORBIDDEN_CSP_SOURCE_KEYWORDS.has(normalized)) {
                return false;
            }
            return /^[a-z][a-z0-9+.-]*:(?:\/\/[A-Za-z0-9.*+_:-]+)?$/i.test(token);
        });
    return tokens.join(' ');
}

function matchesCspHttpsHost(hostname: string, cspSource?: string): boolean {
    const lowerHost = hostname.toLowerCase();
    if (lowerHost.endsWith('.vscode-cdn.net') || lowerHost.endsWith('.vscode-webview.net')) {
        return true;
    }
    const sanitized = sanitizeCspSource(cspSource);
    if (!sanitized) {
        return false;
    }
    for (const token of sanitized.split(' ')) {
        if (!token.toLowerCase().startsWith('https://')) {
            continue;
        }
        const hostPattern = token.slice('https://'.length).split('/')[0].toLowerCase();
        if (hostPattern.startsWith('*.')) {
            const suffix = hostPattern.slice(1); // `.example.com`
            if (lowerHost.endsWith(suffix) && lowerHost.length > suffix.length) {
                return true;
            }
        } else if (hostPattern && lowerHost === hostPattern) {
            return true;
        }
    }
    return false;
}

/**
 * Validates that a webview `<script src="...">` or asset URI points strictly to a
 * local VS Code webview resource URI (never `http:`, `javascript:`, `data:`, or
 * external public CDNs).
 */
export function isAllowedLocalWebviewAssetUri(rawSrc: unknown, cspSource?: string): boolean {
    if (typeof rawSrc !== 'string' || rawSrc.length === 0 || /[\s<>"'`\x00-\x1F\x7F]/.test(rawSrc)) {
        return false;
    }
    let parsed: URL;
    try {
        parsed = new URL(rawSrc);
    } catch {
        return false;
    }
    const protocol = parsed.protocol.toLowerCase();
    if (ALLOWED_LOCAL_WEBVIEW_ASSET_SCHEMES.has(protocol)) {
        return true;
    }
    if (protocol === 'https:') {
        return matchesCspHttpsHost(parsed.hostname, cspSource);
    }
    return false;
}

/**
 * Builds a strict Content Security Policy header for VS Code webviews.
 * Enforces `default-src 'none'`, `base-uri 'none'`, `form-action 'none'`, `object-src 'none'`,
 * forbids `'unsafe-eval'`, remote script origins, and inline script execution without a valid nonce.
 */
export function buildWebviewCsp(options: WebviewCspOptions): string {
    const allowScripts = options.allowScripts !== false;
    const allowInlineStyles = options.allowInlineStyles === true;
    const allowDataImages = options.allowDataImages === true;

    const needsNonce = allowScripts || !allowInlineStyles;
    const safeNonce = needsNonce ? assertValidWebviewNonce(options.nonce) : undefined;
    const safeCspSource = sanitizeCspSource(options.cspSource);

    const directives: string[] = [
        "default-src 'none'",
        "base-uri 'none'",
        "form-action 'none'",
        "object-src 'none'"
    ];

    const imgParts: string[] = [];
    if (safeCspSource) {
        imgParts.push(safeCspSource);
    }
    if (allowDataImages) {
        imgParts.push('data:');
    }
    if (imgParts.length > 0) {
        directives.push(`img-src ${imgParts.join(' ')}`);
    }

    if (allowInlineStyles) {
        directives.push("style-src 'unsafe-inline'");
    } else if (safeNonce) {
        directives.push(`style-src 'nonce-${safeNonce}'`);
    }

    if (allowScripts && safeNonce) {
        directives.push(`script-src 'nonce-${safeNonce}'`);
    } else {
        directives.push("script-src 'none'");
    }

    return `${directives.join('; ')};`;
}

/**
 * Escapes HTML meta-characters for safe rendering inside webview text and attribute templates.
 */
export function escapeHtml(unsafe: string): string {
    if (unsafe === null || unsafe === undefined) {
        return '';
    }
    return String(unsafe)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;')
        .replace(/`/g, '&#96;');
}

/**
 * Escapes untrusted values for context-specific HTML attribute interpolation,
 * additionally neutralizing ASCII control characters that could corrupt attributes.
 */
export function escapeHtmlAttribute(unsafe: unknown): string {
    if (unsafe === null || unsafe === undefined) {
        return '';
    }
    return escapeHtml(String(unsafe).replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, ''));
}

const SAFE_CSS_TOKEN_RE = /^[A-Za-z0-9_-]{1,64}$/;

/**
 * Validates a single CSS class token (such as a status or severity identifier),
 * preventing whitespace-delimited class injection from untrusted payloads.
 */
export function sanitizeCssClassToken(raw: unknown, fallback = 'unknown'): string {
    if (typeof raw === 'string' && SAFE_CSS_TOKEN_RE.test(raw)) {
        return raw;
    }
    return fallback;
}

/**
 * Clamps an untrusted numeric value into a finite CSS percentage range (`[min, max]`).
 */
export function sanitizeCssPercentage(value: unknown, min = 0, max = 100): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return min;
    }
    return Math.max(min, Math.min(max, value));
}

/**
 * Coerces an untrusted value into a finite non-negative integer for safe DOM/attribute rendering.
 */
export function sanitizeNonNegativeInt(value: unknown, fallback = 0): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return fallback;
    }
    return Math.max(0, Math.floor(value));
}

/**
 * Escapes Markdown metacharacters so untrusted text interpolated into `MarkdownString`
 * renders inertly without creating links, headings, HTML tags, or code spans.
 */
export function escapeMarkdownText(raw: unknown): string {
    if (raw === null || raw === undefined) {
        return '';
    }
    return String(raw)
        .replace(/\\/g, '\\\\')
        .replace(/([`*_[\]()<>#|~])/g, '\\$1');
}

const SAFE_CODE_FENCE_LANG_RE = /^[A-Za-z0-9_-]{1,24}$/;

/**
 * Wraps untrusted text in a CommonMark inline code span using a backtick fence
 * strictly longer than any backtick run inside the content (and space-padding
 * leading/trailing backticks or spaces), preventing inline code-span breakout.
 */
export function buildSafeInlineCodeSpan(value: unknown): string {
    const content = (value === null || value === undefined ? '' : String(value)).replace(/[\r\n]+/g, ' ');
    const runs = content.match(/`+/g);
    let maxRun = 0;
    if (runs) {
        for (const run of runs) {
            if (run.length > maxRun) {
                maxRun = run.length;
            }
        }
    }
    const fence = '`'.repeat(maxRun + 1);
    const needsPad =
        content.length === 0 ||
        content.startsWith('`') ||
        content.endsWith('`') ||
        (content.startsWith(' ') && content.endsWith(' ') && content.trim().length > 0);
    return needsPad ? `${fence} ${content} ${fence}` : `${fence}${content}${fence}`;
}

/**
 * Creates a strictly untrusted `vscode.MarkdownString` (`supportHtml = false`, `isTrusted = false`).
 */
export function createUntrustedMarkdownString(supportThemeIcons = false): vscode.MarkdownString {
    const md = new vscode.MarkdownString();
    md.supportHtml = false;
    md.isTrusted = false;
    if (supportThemeIcons) {
        md.supportThemeIcons = true;
    }
    return md;
}

/**
 * Wraps untrusted text in a CommonMark fenced code block using a backtick fence
 * strictly longer than any backtick run inside the content, preventing fence breakout.
 */
export function buildSafeFencedCodeBlock(value: unknown, language = 'text'): string {
    const content = value === null || value === undefined ? '' : String(value);
    const safeLang = typeof language === 'string' && SAFE_CODE_FENCE_LANG_RE.test(language)
        ? language
        : 'text';
    const runs = content.match(/`+/g);
    let maxRun = 0;
    if (runs) {
        for (const run of runs) {
            if (run.length > maxRun) {
                maxRun = run.length;
            }
        }
    }
    const fence = '`'.repeat(Math.max(3, maxRun + 1));
    return `${fence}${safeLang}\n${content}\n${fence}`;
}

/**
 * Creates a strictly untrusted `vscode.MarkdownString` (`supportHtml = false`, `isTrusted = false`)
 * displaying an escaped bold heading followed by an injection-proof fenced code block.
 */
export function buildSafeMarkdownErrorMessage(
    title: string,
    body: string,
    language = 'text'
): vscode.MarkdownString {
    const md = new vscode.MarkdownString();
    md.supportHtml = false;
    md.isTrusted = false;
    md.appendMarkdown(`**${escapeMarkdownText(title)}**\n\n${buildSafeFencedCodeBlock(body, language)}`);
    return md;
}

/**
 * Safely serializes arbitrary JSON for embedding inside an inline `<script>` block,
 * preventing `</script>` breakout and HTML entity / line-separator injection.
 */
export function safeJsonForInlineScript(value: unknown): string {
    return JSON.stringify(value)
        .replace(/</g, '\\u003c')
        .replace(/>/g, '\\u003e')
        .replace(/&/g, '\\u0026')
        .replace(/\u2028/g, '\\u2028')
        .replace(/\u2029/g, '\\u2029');
}

const EXPLICIT_URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const URI_CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;
const PATH_TRAVERSAL_SEGMENT_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const ENCODED_TRAVERSAL_SEGMENT_RE = /(?:^|[\\/]|%2f|%5c)(?:\.%2e|%2e\.|%2e%2e)(?:[\\/]|%2f|%5c|$)/i;
const MAX_ALLOWED_OPEN_URI_LENGTH = 2048;

/**
 * Validates that a raw URI string uses an explicit allowlisted safe scheme,
 * parses strictly without control characters or path traversal segments, and
 * targets a concrete resource path before opening or navigating from a webview.
 */
export function isAllowedOpenFileUri(rawUri: string): vscode.Uri | undefined {
    if (
        typeof rawUri !== 'string' ||
        rawUri.trim().length === 0 ||
        rawUri.length > MAX_ALLOWED_OPEN_URI_LENGTH ||
        URI_CONTROL_CHAR_RE.test(rawUri) ||
        !EXPLICIT_URI_SCHEME_RE.test(rawUri)
    ) {
        return undefined;
    }
    if (PATH_TRAVERSAL_SEGMENT_RE.test(rawUri) || ENCODED_TRAVERSAL_SEGMENT_RE.test(rawUri)) {
        return undefined;
    }
    let uri: vscode.Uri;
    try {
        uri = vscode.Uri.parse(rawUri, true);
    } catch {
        return undefined;
    }
    const scheme = uri.scheme.toLowerCase();
    if (!ALLOWED_OPEN_FILE_SCHEMES.has(scheme)) {
        return undefined;
    }
    if (PATH_TRAVERSAL_SEGMENT_RE.test(uri.path)) {
        return undefined;
    }
    if (scheme !== 'untitled' && (!uri.path || uri.path === '/')) {
        return undefined;
    }
    return uri;
}
