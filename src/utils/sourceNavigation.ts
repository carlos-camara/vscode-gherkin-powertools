import * as crypto from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { ResourceIdentity } from './resourceIdentity';
import { readFileBufferAsync } from './asyncFs';
import type { ExecutionRun } from '../executionInspector/models';
import { extractStackTraceLocations } from '../executionInspector/models';

export interface NavigationProbeResult {
    readonly exists: boolean;
    readonly isStale: boolean;
    readonly errorKind?: 'missing' | 'unreadable';
}

/**
 * Returns a clean, scheme-safe basename for display messages so remote POSIX URIs
 * (e.g. `vscode-remote://ssh-remote+host/srv/app/login.feature`) never suffer from
 * Windows `path.basename(uri.fsPath)` quirks.
 */
export function getUriBaseName(uri: vscode.Uri): string {
    if (uri.scheme === 'file') {
        return path.basename(uri.fsPath || uri.path);
    }
    const cleanPath = (uri.path || '').replace(/\/+$/, '');
    const slash = cleanPath.lastIndexOf('/');
    const base = slash >= 0 ? cleanPath.slice(slash + 1) : cleanPath;
    try {
        return decodeURIComponent(base) || uri.toString();
    } catch {
        return base || uri.toString();
    }
}

/**
 * Converts a 1-based Unicode code-point column (as emitted by `@cucumber/gherkin`
 * for tokens following astral-plane characters like emojis) into a 0-based UTF-16
 * character offset suitable for `vscode.Position`.
 */
export function codePointColumnToUtf16(lineText: string, oneBasedCodePointCol: number): number {
    if (!Number.isFinite(oneBasedCodePointCol) || oneBasedCodePointCol <= 1) {
        return 0;
    }
    const targetCodePoints = Math.floor(oneBasedCodePointCol) - 1;
    let codePoints = 0;
    let utf16Index = 0;
    while (utf16Index < lineText.length && codePoints < targetCodePoints) {
        const cp = lineText.codePointAt(utf16Index);
        utf16Index += cp !== undefined && cp > 0xffff ? 2 : 1;
        codePoints++;
    }
    return Math.min(utf16Index, lineText.length);
}

/**
 * Computes an exact UTF-16 `vscode.Range` for a token on a given line, accounting for
 * astral-plane Unicode surrogate pairs, accented characters, and tabs, and clamping safely
 * within `[0, lineText.length]`.
 */
export function resolveLineTokenRange(
    lineText: string,
    zeroBasedLine: number,
    tokenText?: string,
    oneBasedColumnHint?: number
): vscode.Range {
    const safeLine = Math.max(0, zeroBasedLine);
    const lineLen = lineText.length;
    const hintedStart = oneBasedColumnHint && oneBasedColumnHint > 0
        ? codePointColumnToUtf16(lineText, oneBasedColumnHint)
        : 0;

    if (tokenText && tokenText.length > 0) {
        // First try at/after the Unicode-converted hint, then fallback to full-line search
        let idx = lineText.indexOf(tokenText, hintedStart);
        if (idx === -1 && hintedStart > 0) {
            // Also check raw 1-based UTF-16 offset (used by @cucumber/gherkin table cells)
            const rawStart = Math.min(Math.max(0, Math.floor((oneBasedColumnHint ?? 1) - 1)), lineLen);
            idx = lineText.indexOf(tokenText, rawStart);
        }
        if (idx === -1) {
            idx = lineText.indexOf(tokenText);
        }
        if (idx !== -1) {
            return new vscode.Range(safeLine, idx, safeLine, Math.min(lineLen, idx + tokenText.length));
        }
    }

    const startCol = Math.min(hintedStart, lineLen);
    return new vscode.Range(safeLine, startCol, safeLine, lineLen);
}

/**
 * Returns true when `lineIndex` lies strictly inside a Gherkin `"""` or ```` ``` ```` DocString block.
 */
export function isLineInsideDocString(
    document: Pick<vscode.TextDocument, 'lineAt'>,
    lineIndex: number
): boolean {
    if (lineIndex <= 0) {
        return false;
    }
    let openDelimiter: '"""' | '```' | null = null;
    for (let i = 0; i < lineIndex; i++) {
        const trimmed = document.lineAt(i).text.trim();
        if (openDelimiter === null) {
            if (trimmed.startsWith('"""')) {
                openDelimiter = '"""';
            } else if (trimmed.startsWith('```')) {
                openDelimiter = '```';
            }
        } else if (trimmed === openDelimiter) {
            openDelimiter = null;
        }
    }
    return openDelimiter !== null;
}

/**
 * Checks whether a URI or URI string refers to a Python file (ignoring query/fragment and casing).
 */
export function isPythonResourceUri(uriOrString: vscode.Uri | string): boolean {
    try {
        const uri = typeof uriOrString === 'string' ? vscode.Uri.parse(uriOrString) : uriOrString;
        const p = (uri.path || uri.fsPath || '').toLowerCase();
        return p.endsWith('.py');
    } catch {
        return String(uriOrString).toLowerCase().endsWith('.py');
    }
}

/**
 * Checks whether a URI or URI string refers to a Gherkin `.feature` file across both
 * local (`file://`) and remote/virtual (`vscode-remote://`, `vscode-vfs://`) schemes.
 */
export function isFeatureResourceUri(uriOrString: vscode.Uri | string): boolean {
    try {
        const uri = typeof uriOrString === 'string' ? vscode.Uri.parse(uriOrString) : uriOrString;
        const p = (uri.path || uri.fsPath || '').toLowerCase();
        return p.endsWith('.feature');
    } catch {
        return String(uriOrString).toLowerCase().endsWith('.feature');
    }
}

/**
 * Converts a WorkspaceGraph `StepNode` line into a clamped 0-based `vscode.Position` line:
 * Gherkin AST step lines are 1-based while Python `execute_steps` lines are 0-based.
 */
export function toZeroBasedUsageLine(usage: { readonly uri: string; readonly line: number }): number {
    const raw = isPythonResourceUri(usage.uri) ? usage.line : usage.line - 1;
    return Math.max(0, Number.isFinite(raw) ? Math.floor(raw) : 0);
}

/**
 * Probes whether a navigation target URI currently exists and whether its live content
 * differs from a recorded historical SHA-256 snapshot. Supports both local `file://`
 * URIs and remote/virtual schemes (`vscode-remote://`, `vscode-vfs://`).
 */
export async function probeNavigationTarget(
    uri: vscode.Uri,
    recordedSnapshot?: { readonly contentHash?: string }
): Promise<NavigationProbeResult> {
    const canonicalUri = ResourceIdentity.getCanonicalUriString(uri);
    const openDoc = vscode.workspace.textDocuments.find(
        d => !d.isClosed && ResourceIdentity.getCanonicalUriString(d.uri) === canonicalUri
    );

    if (uri.scheme === 'untitled') {
        return { exists: Boolean(openDoc), isStale: false, ...(openDoc ? {} : { errorKind: 'missing' as const }) };
    }

    if (uri.scheme === 'file') {
        const readRes = await readFileBufferAsync(uri.fsPath);
        if (!readRes.ok) {
            return {
                exists: false,
                isStale: false,
                errorKind: readRes.kind === 'missing' ? 'missing' : 'unreadable'
            };
        }
        let isStale = false;
        if (recordedSnapshot?.contentHash) {
            const liveBuf = openDoc && openDoc.isDirty
                ? Buffer.from(openDoc.getText(), 'utf8')
                : readRes.value;
            const liveHash = crypto.createHash('sha256').update(liveBuf).digest('hex');
            isStale = liveHash !== recordedSnapshot.contentHash;
        }
        return { exists: true, isStale };
    }

    // Remote / virtual schemes (e.g. vscode-remote://, vscode-vfs://)
    try {
        if (recordedSnapshot?.contentHash) {
            if (openDoc && openDoc.isDirty) {
                const liveHash = crypto.createHash('sha256').update(openDoc.getText(), 'utf8').digest('hex');
                return { exists: true, isStale: liveHash !== recordedSnapshot.contentHash };
            }
            const bytes = await vscode.workspace.fs.readFile(uri);
            const liveHash = crypto.createHash('sha256').update(Buffer.from(bytes)).digest('hex');
            return { exists: true, isStale: liveHash !== recordedSnapshot.contentHash };
        }
        await vscode.workspace.fs.stat(uri);
        return { exists: true, isStale: false };
    } catch (err: unknown) {
        const code = (err as { code?: string; name?: string } | null)?.code
            || (err as { name?: string } | null)?.name
            || '';
        const msg = err instanceof Error ? err.message : String(err ?? '');
        const isMissing = /FileNotFound|ENOENT|EntryNotFound|not found|does not exist/i.test(`${code} ${msg}`);
        return {
            exists: false,
            isStale: false,
            errorKind: isMissing ? 'missing' : 'unreadable'
        };
    }
}

/**
 * Verifies that a target navigation URI belongs either to an open workspace folder,
 * an open text document, or the currently selected execution run's recorded resources
 * (scenarios, steps, step implementations, source snapshots, or stack frames) so
 * stale or crafted navigation requests cannot open unrelated files.
 */
export function isAllowedRunSourceUri(
    uri: vscode.Uri,
    run?: ExecutionRun,
    workspaceFolders: readonly vscode.WorkspaceFolder[] | undefined = vscode.workspace.workspaceFolders
): boolean {
    if (workspaceFolders && workspaceFolders.some(folder => ResourceIdentity.isUriUnderRoot(uri, folder.uri))) {
        return true;
    }

    if (vscode.workspace.textDocuments.some(d => !d.isClosed && ResourceIdentity.areEqual(d.uri, uri))) {
        return true;
    }

    if (!run) {
        return false;
    }

    if (run.workspaceId && ResourceIdentity.isUriUnderRoot(uri, run.workspaceId)) {
        return true;
    }

    if (run.sourceSnapshots) {
        for (const snap of Object.values(run.sourceSnapshots)) {
            if (
                ResourceIdentity.areEqual(snap.uri, uri) ||
                ResourceIdentity.areEqual(snap.canonicalUri, uri)
            ) {
                return true;
            }
        }
    }

    const matchesError = (err?: { location?: { uri: string }; message?: string; stackTrace?: string }): boolean => {
        if (!err) {
            return false;
        }
        if (err.location?.uri && ResourceIdentity.areEqual(err.location.uri, uri)) {
            return true;
        }
        const texts = [err.message, err.stackTrace].filter((t): t is string => Boolean(t));
        for (const text of texts) {
            const frames = extractStackTraceLocations(text);
            for (const f of frames) {
                try {
                    const frameUri = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(f.filePath)
                        ? vscode.Uri.parse(f.filePath)
                        : vscode.Uri.file(f.filePath);
                    if (ResourceIdentity.areEqual(frameUri, uri)) {
                        return true;
                    }
                } catch {
                    // Ignore malformed stack frame path
                }
            }
        }
        return false;
    };

    if (matchesError(run.processError)) {
        return true;
    }

    for (const sc of run.scenarios) {
        if (sc.featureUri && ResourceIdentity.areEqual(sc.featureUri, uri)) {
            return true;
        }
        if (matchesError(sc.error)) {
            return true;
        }
        for (const st of sc.steps) {
            if (st.location?.uri && ResourceIdentity.areEqual(st.location.uri, uri)) {
                return true;
            }
            if (st.implementationLocation?.uri && ResourceIdentity.areEqual(st.implementationLocation.uri, uri)) {
                return true;
            }
            if (matchesError(st.error)) {
                return true;
            }
        }
    }

    return false;
}
