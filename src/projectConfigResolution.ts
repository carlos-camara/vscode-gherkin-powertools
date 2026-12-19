import * as path from 'path';
import * as vscode from 'vscode';
import type { ProjectConfiguration } from './configuration';
import { readTextFileAsync } from './utils/asyncFs';
import { ResourceIdentity } from './utils/resourceIdentity';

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
    | { readonly kind: 'unreadable'; readonly code: string; readonly message: string };

function joinChildUri(rootUri: vscode.Uri, fileName: string): vscode.Uri {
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

    for (const fileName of PROJECT_CONFIG_FILENAMES) {
        const candidateUri = joinChildUri(rootUri, fileName);
        const outcome = await probeCandidate(candidateUri, fileName);

        if (outcome.kind === 'missing' || outcome.kind === 'directory') {
            continue;
        }

        if (!activeConfig) {
            if (outcome.kind === 'unreadable') {
                activeConfig = {
                    content: '',
                    parsed: null,
                    uri: candidateUri,
                    fileName,
                    readError: outcome.message,
                    readErrorCode: outcome.code
                };
            } else {
                let parsed: unknown = null;
                try {
                    parsed = JSON.parse(outcome.content);
                } catch {
                    // Preserve raw content so ConfigurationService emits JSON syntax diagnostics
                }
                activeConfig = {
                    content: outcome.content,
                    parsed,
                    uri: candidateUri,
                    fileName
                };
            }
        } else {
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
        return {
            kind: 'unreadable',
            code: readRes.code,
            message: readRes.message || readRes.code
        };
    });
}

function classifyRemoteFsError(err: unknown): CandidateProbeOutcome {
    const code = (err as { code?: string; name?: string } | null)?.code
        || (err as { name?: string } | null)?.name
        || 'UNKNOWN';
    const message = err instanceof Error ? err.message : String(err ?? code);
    const combined = `${code} ${message}`;
    if (/FileNotFound|ENOENT|ENOTDIR|EntryNotFound|not found|does not exist/i.test(combined)) {
        return { kind: 'missing' };
    }
    if (/FileIsADirectory|EISDIR|is a directory/i.test(combined)) {
        return { kind: 'directory' };
    }
    return { kind: 'unreadable', code, message };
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
            return classifyRemoteFsError(err);
        }
    });
}
