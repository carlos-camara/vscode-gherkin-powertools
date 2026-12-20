import * as vscode from 'vscode';

const ALLOWED_OPEN_FILE_SCHEMES = new Set(['file', 'untitled', 'vscode-remote', 'vscode-vfs']);

/**
 * Escapes HTML meta-characters for safe rendering inside webview templates.
 */
export function escapeHtml(unsafe: string): string {
    return unsafe
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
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

/**
 * Validates that a raw URI string uses an allowlisted safe scheme before opening
 * or navigating to a workspace resource from a webview message.
 */
export function isAllowedOpenFileUri(rawUri: string): vscode.Uri | undefined {
    if (typeof rawUri !== 'string' || rawUri.trim().length === 0) {
        return undefined;
    }
    const uri = vscode.Uri.parse(rawUri);
    if (!ALLOWED_OPEN_FILE_SCHEMES.has(uri.scheme.toLowerCase())) {
        return undefined;
    }
    return uri;
}
