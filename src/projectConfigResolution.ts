import * as path from 'path';
import * as vscode from 'vscode';
import { readTextFileAsync } from './utils/asyncFs';
import { ResourceIdentity } from './utils/resourceIdentity';

/**
 * Explicit outcome category for loading and validating a workspace's project configuration.
 */
export type ConfigLoadErrorCategory =
    | 'ok'
    | 'not_found'
    | 'permission'
    | 'io_error'
    | 'invalid_json'
    | 'schema_error';

/**
 * Structured validation error for a single invalid or unknown configuration key.
 * Always includes the full dotted key path, expected type/range/values, and a safe
 * type label (never raw configuration values, preventing secret disclosure).
 */
export interface ConfigValidationError {
    readonly key: string;
    readonly path: string;
    readonly expected: string;
    readonly receivedType?: string;
    readonly resource?: string;
    readonly message: string;
}

/**
 * Structured per-workspace configuration loading status exposed for diagnostics,
 * notifications, CLI warnings, and tests.
 */
export interface ConfigLoadStatus {
    readonly category: ConfigLoadErrorCategory;
    readonly uri?: vscode.Uri;
    readonly fileName?: string;
    readonly resource?: string;
    readonly code?: string;
    readonly message?: string;
    readonly schemaErrorCount?: number;
    readonly validationErrors?: readonly ConfigValidationError[];
    readonly isRemote?: boolean;
    readonly usingLastValidSnapshot?: boolean;
    readonly lastValidUri?: vscode.Uri;
    readonly shadowedUris?: readonly vscode.Uri[];
}

/**
 * Raw loaded project configuration file plus structured error and shadowing metadata.
 */
export interface ProjectConfiguration {
    content: string;
    parsed: any | null;
    uri?: vscode.Uri;
    fileName?: string;
    errorCategory?: ConfigLoadErrorCategory;
    readError?: string;
    readErrorCode?: string;
    parseError?: string;
    isRemoteError?: boolean;
    shadowedUris?: readonly vscode.Uri[];
}

/**
 * Canonical project configuration filenames in deterministic precedence order
 * (highest precedence first). Kept in strict 1-to-1 sync with `package.json`
 * `contributes.jsonValidation` (verified by `npm run check:config`).
 */
export const PROJECT_CONFIG_FILENAMES = [
    '.gherkin-powertoolsrc.json',
    '.gherkin-powertoolsrc',
    '.gherkin.json',
    '.gherkin'
] as const;

export type ProjectConfigFileName = (typeof PROJECT_CONFIG_FILENAMES)[number];

/**
 * Recommended primary filename created when initializing or writing a new
 * team configuration file.
 */
export const PRIMARY_PROJECT_CONFIG_FILENAME: ProjectConfigFileName = PROJECT_CONFIG_FILENAMES[0];

/**
 * Root-scoped JSON schema `fileMatch` entries matching `package.json` `contributes.jsonValidation`.
 */
export const PROJECT_CONFIG_SCHEMA_FILE_MATCH: readonly string[] = PROJECT_CONFIG_FILENAMES.map(
    name => `/${name}`
);

/**
 * Single VS Code `FileSystemWatcher` glob matching all supported project configuration filenames
 * across workspace roots (filtered strictly by `isProjectConfigUriForRoot` on events).
 */
export const PROJECT_CONFIG_WATCHER_GLOB = `**/{${PROJECT_CONFIG_FILENAMES.join(',')}}`;

const PROJECT_CONFIG_FILENAME_SET = new Set<string>(PROJECT_CONFIG_FILENAMES);
const PROJECT_CONFIG_FILENAME_LOWER_SET = new Set<string>(
    PROJECT_CONFIG_FILENAMES.map(name => name.toLowerCase())
);

/**
 * Returns true if `fileName` is one of the canonical project configuration filenames.
 */
export function isProjectConfigFileName(fileName: string, caseSensitive: boolean = true): boolean {
    if (caseSensitive) {
        return PROJECT_CONFIG_FILENAME_SET.has(fileName);
    }
    return PROJECT_CONFIG_FILENAME_LOWER_SET.has(fileName.toLowerCase());
}

/**
 * Returns true if `configUri` is a supported project configuration file located
 * directly at the root of `workspaceRootUri` (never inside a nested subdirectory
 * unless that subdirectory is itself the target `workspaceRootUri`).
 */
export function isProjectConfigUriForRoot(
    configUri: vscode.Uri,
    workspaceRootUri: vscode.Uri
): boolean {
    const relative = ResourceIdentity.getRelativePath(configUri, workspaceRootUri);
    if (!relative || relative.includes('/')) {
        return false;
    }
    const caseSensitive = ResourceIdentity.isCaseSensitive(configUri);
    return isProjectConfigFileName(relative, caseSensitive);
}

export type CandidateProbeOutcome =
    | { readonly kind: 'ok'; readonly content: string }
    | { readonly kind: 'missing' }
    | { readonly kind: 'directory' }
    | { readonly kind: 'permission'; readonly code: string; readonly message: string; readonly isRemote?: boolean }
    | { readonly kind: 'io_error'; readonly code: string; readonly message: string; readonly isRemote?: boolean };

/**
 * Joins a child config filename to a workspace root URI safely across VS Code and the standalone CLI shim.
 */
export function joinConfigChildUri(rootUri: vscode.Uri, fileName: string): vscode.Uri {
    if (typeof vscode.Uri.joinPath === 'function') {
        return vscode.Uri.joinPath(rootUri, fileName);
    }
    if (rootUri.scheme === 'file') {
        return vscode.Uri.file(path.join(rootUri.fsPath, fileName));
    }
    const basePath = (rootUri.path || '').replace(/\/+$/, '');
    return rootUri.with({ path: `${basePath}/${fileName}` });
}

/**
 * Classifies a local or remote filesystem error into a strict probe outcome
 * (`missing`, `directory`, `permission`, or `io_error`).
 */
export function classifyConfigFsError(err: unknown, isRemote: boolean = false): CandidateProbeOutcome {
    const rawCode = (err as { code?: string; name?: string } | null)?.code
        || (err as { name?: string } | null)?.name
        || 'UNKNOWN';
    const message = err instanceof Error ? err.message : String(err ?? rawCode);
    const combined = `${rawCode} ${message}`;

    if (/FileNotFound|ENOENT|ENOTDIR|EntryNotFound|not found|does not exist/i.test(combined)) {
        return { kind: 'missing' };
    }
    if (/FileIsADirectory|EISDIR|is a directory/i.test(combined)) {
        return { kind: 'directory' };
    }
    if (/NoPermissions|EACCES|EPERM|permission denied|access denied/i.test(combined)) {
        const normalizedCode = /EACCES/i.test(combined)
            ? 'EACCES'
            : /EPERM/i.test(combined)
                ? 'EPERM'
                : /NoPermissions/i.test(combined)
                    ? 'NoPermissions'
                    : rawCode;
        return { kind: 'permission', code: normalizedCode, message, isRemote };
    }
    return { kind: 'io_error', code: rawCode, message, isRemote };
}

/**
 * Extracts an approximate 0-based line and column from a V8 `JSON.parse()` SyntaxError
 * message when available (e.g. `at line 3 column 5` or `at position 42`).
 */
export function extractJsonParseLocation(content: string, parseError?: string): { line: number; col: number } {
    if (!parseError) {
        return { line: 0, col: 0 };
    }
    const lineColMatch = parseError.match(/line\s+(\d+)\s+column\s+(\d+)/i);
    if (lineColMatch) {
        const line = Math.max(0, Number.parseInt(lineColMatch[1], 10) - 1);
        const col = Math.max(0, Number.parseInt(lineColMatch[2], 10) - 1);
        return { line, col };
    }
    const posMatch = parseError.match(/position\s+(\d+)/i);
    if (posMatch) {
        const offset = Math.min(content.length, Math.max(0, Number.parseInt(posMatch[1], 10)));
        const before = content.slice(0, offset);
        const lines = before.split('\n');
        return {
            line: Math.max(0, lines.length - 1),
            col: Math.max(0, lines[lines.length - 1].length)
        };
    }
    return { line: 0, col: 0 };
}

/**
 * Pure deterministic resolver for a single workspace folder root.
 *
 * Probes all canonical filenames in strict precedence order:
 * - The first existing regular file (even if it contains invalid JSON or cannot be read)
 *   becomes the active project configuration so broken higher-precedence configs never
 *   silently fall through to stale lower-precedence aliases.
 * - Any additional existing lower-precedence aliases are recorded in `shadowedUris` so
 *   diagnostics can warn the user clearly.
 * - Directories matching a config filename (for example a `.gherkin/` folder) are skipped.
 */
export async function resolveProjectConfigInRoot(
    rootUri: vscode.Uri,
    probeCandidate: (candidateUri: vscode.Uri, fileName: ProjectConfigFileName) => Promise<CandidateProbeOutcome>
): Promise<ProjectConfiguration | null> {
    let activeConfig: ProjectConfiguration | null = null;
    const shadowedUris: vscode.Uri[] = [];
    const isRemoteRoot = rootUri.scheme !== 'file';

    for (const fileName of PROJECT_CONFIG_FILENAMES) {
        const candidateUri = joinConfigChildUri(rootUri, fileName);
        const outcome = await probeCandidate(candidateUri, fileName);

        if (outcome.kind === 'missing' || outcome.kind === 'directory') {
            continue;
        }

        if (!activeConfig) {
            if (outcome.kind === 'permission' || outcome.kind === 'io_error') {
                activeConfig = {
                    content: '',
                    parsed: null,
                    uri: candidateUri,
                    fileName,
                    errorCategory: outcome.kind,
                    readError: outcome.message,
                    readErrorCode: outcome.code,
                    isRemoteError: outcome.isRemote ?? isRemoteRoot
                };
            } else {
                let parsed: unknown = null;
                let parseError: string | undefined;
                if (outcome.content.trim() !== '') {
                    try {
                        parsed = JSON.parse(outcome.content);
                    } catch (err: unknown) {
                        parseError = err instanceof Error ? err.message : String(err ?? 'Invalid JSON');
                    }
                }
                activeConfig = {
                    content: outcome.content,
                    parsed,
                    uri: candidateUri,
                    fileName,
                    ...(parseError ? { errorCategory: 'invalid_json' as const, parseError } : {})
                };
            }
        } else if (outcome.kind === 'ok') {
            shadowedUris.push(candidateUri);
        }
    }

    if (activeConfig && shadowedUris.length > 0) {
        activeConfig.shadowedUris = shadowedUris;
    }

    return activeConfig;
}

/**
 * Resolves the active project configuration file from a local filesystem directory
 * using non-blocking `asyncFs` probes (shared by the standalone CLI, onboarding, and
 * local VS Code workspaces).
 */
export async function resolveNodeProjectConfig(rootDirPath: string): Promise<ProjectConfiguration | null> {
    const rootUri = vscode.Uri.file(rootDirPath);
    return resolveProjectConfigInRoot(rootUri, async (_candidateUri, fileName) => {
        const filePath = path.join(rootDirPath, fileName);
        const readRes = await readTextFileAsync(filePath);
        if (readRes.ok) {
            return { kind: 'ok', content: readRes.value };
        }
        if (readRes.kind === 'missing') {
            return { kind: 'missing' };
        }
        if (readRes.code === 'EISDIR') {
            return { kind: 'directory' };
        }
        if (readRes.kind === 'permission_denied') {
            return {
                kind: 'permission',
                code: readRes.code,
                message: readRes.message || readRes.code,
                isRemote: false
            };
        }
        return {
            kind: 'io_error',
            code: readRes.code,
            message: readRes.message || readRes.code,
            isRemote: false
        };
    });
}

/**
 * Resolves the active project configuration file for any VS Code workspace folder URI
 * (supporting both local `file://` and remote/virtual `vscode-remote://` / `vscode-vfs://` roots).
 */
export async function resolveVsCodeProjectConfig(rootUri: vscode.Uri): Promise<ProjectConfiguration | null> {
    if (rootUri.scheme === 'file') {
        return resolveNodeProjectConfig(rootUri.fsPath);
    }

    return resolveProjectConfigInRoot(rootUri, async (candidateUri) => {
        try {
            const stat = await vscode.workspace.fs.stat(candidateUri);
            if ((stat.type & vscode.FileType.Directory) !== 0 && (stat.type & vscode.FileType.File) === 0) {
                return { kind: 'directory' };
            }
            const bytes = await vscode.workspace.fs.readFile(candidateUri);
            return { kind: 'ok', content: new TextDecoder('utf-8').decode(bytes) };
        } catch (err: unknown) {
            return classifyConfigFsError(err, true);
        }
    });
}
