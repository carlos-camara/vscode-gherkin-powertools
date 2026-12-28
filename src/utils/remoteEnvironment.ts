import * as path from 'path';
import * as vscode from 'vscode';
import { ResourceIdentity } from './resourceIdentity';

const SUPPORTED_HOST_EXECUTION_SCHEMES = new Set(['file', 'vscode-remote']);

/**
 * Returns `true` when `uri` uses a virtual or non-host filesystem scheme
 * (e.g., `vscode-vfs://`, `memfs://`, `github://`, `untitled:`) that does not
 * have a local or remote OS process host attached to the Extension Host.
 */
export function isVirtualWorkspaceUri(uri: vscode.Uri): boolean {
    const scheme = (uri.scheme || '').toLowerCase();
    return !SUPPORTED_HOST_EXECUTION_SCHEMES.has(scheme);
}

/**
 * Returns `true` when `uri` explicitly carries a VS Code Remote authority
 * (`vscode-remote://wsl+...`, `vscode-remote://ssh-remote+...`,
 * `vscode-remote://dev-container+...`, `vscode-remote://codespaces+...`).
 */
export function isRemoteAuthorityUri(uri: vscode.Uri): boolean {
    return (uri.scheme || '').toLowerCase() === 'vscode-remote';
}

/**
 * Derives a human-readable environment label (`local`, `wsl`, `ssh-remote`,
 * `dev-container`, `codespaces`, or `virtual (<scheme>)`) from `vscode.env.remoteName`
 * and/or a workspace URI.
 */
export function getRemoteEnvironmentLabel(
    uri?: vscode.Uri,
    remoteName: string | undefined = vscode.env.remoteName
): string {
    if (remoteName && remoteName.trim().length > 0) {
        return remoteName.trim();
    }
    if (uri) {
        const scheme = (uri.scheme || '').toLowerCase();
        if (scheme === 'vscode-remote') {
            const auth = (uri.authority || '').trim();
            const plusIdx = auth.indexOf('+');
            if (plusIdx > 0) {
                return auth.slice(0, plusIdx);
            }
            return auth || 'vscode-remote';
        }
        if (scheme !== 'file') {
            return `virtual (${scheme})`;
        }
    }
    return 'local';
}

/**
 * Validates whether a workspace folder / target URI supports OS process execution
 * (Behave run and debug). Virtual workspaces (e.g. `vscode-vfs://`) are rejected
 * with an actionable message before reserving execution slots or spawning processes.
 */
export function validateExecutionWorkspaceHost(
    workspaceFolder: vscode.WorkspaceFolder | undefined,
    uri: vscode.Uri
): { supported: true } | { supported: false; reason: string } {
    if (isVirtualWorkspaceUri(uri)) {
        return {
            supported: false,
            reason: `Behave execution is not supported in virtual workspaces (${uri.scheme}://). Open the repository locally or in WSL, Remote-SSH, Dev Containers, or GitHub Codespaces to execute tests.`
        };
    }
    if (workspaceFolder && isVirtualWorkspaceUri(workspaceFolder.uri)) {
        return {
            supported: false,
            reason: `Behave execution is not supported in virtual workspaces (${workspaceFolder.uri.scheme}://). Open the repository locally or in WSL, Remote-SSH, Dev Containers, or GitHub Codespaces to execute tests.`
        };
    }
    return { supported: true };
}

/**
 * Detects a Windows drive path (`C:\...` or `C:/...`) configured when targeting a
 * POSIX / Linux remote host (WSL, SSH, Dev Container, Codespaces, or POSIX `vscode-remote://` URI).
 */
export function isCrossPlatformPathMismatch(
    executable: string,
    uri?: vscode.Uri,
    platform: NodeJS.Platform = process.platform,
    remoteName: string | undefined = vscode.env.remoteName
): boolean {
    const trimmed = (executable || '').trim();
    const isWindowsDrivePath = /^[A-Za-z]:[\\/]/.test(trimmed);
    if (!isWindowsDrivePath) {
        return false;
    }

    if (platform !== 'win32') {
        return true;
    }

    const normalizedRemote = (remoteName || '').trim().toLowerCase();
    if (
        normalizedRemote === 'wsl' ||
        normalizedRemote === 'dev-container' ||
        normalizedRemote === 'attached-container' ||
        normalizedRemote === 'codespaces'
    ) {
        return true;
    }

    if (uri && isRemoteAuthorityUri(uri)) {
        const uriPath = uri.path || '';
        // POSIX remote URI path (e.g., `/srv/app/...`) rather than `/c:/...`
        if (uriPath.startsWith('/') && !/^\/[A-Za-z]:[\\/]/.test(uriPath)) {
            return true;
        }
    }

    return false;
}

/**
 * Computes a clean relative Behave target path argument (`./features/my login.feature`)
 * preserving spaces and remote POSIX separators without leaking percent-encoding or
 * local Windows backslashes onto remote workspaces.
 */
export function resolveRelativeExecutionTargetPath(
    uri: vscode.Uri,
    workspaceFolder?: vscode.WorkspaceFolder
): string {
    if (workspaceFolder) {
        if (uri.scheme === 'file' && workspaceFolder.uri.scheme === 'file') {
            if (ResourceIdentity.isUriUnderRoot(uri, workspaceFolder.uri)) {
                const relFs = path.relative(workspaceFolder.uri.fsPath, uri.fsPath);
                if (relFs && !path.isAbsolute(relFs) && !relFs.startsWith('..')) {
                    return `./${relFs.replace(/\\/g, '/')}`;
                }
            }
            const rel = vscode.workspace.asRelativePath(uri, false);
            if (
                rel &&
                !path.isAbsolute(rel) &&
                !/^[A-Za-z]:[\\/]/.test(rel) &&
                !/^[a-z][a-z0-9+.-]*:\/\//i.test(rel)
            ) {
                return `./${rel.replace(/\\/g, '/')}`;
            }
            return uri.fsPath;
        }
        if (ResourceIdentity.isUriUnderRoot(uri, workspaceFolder.uri)) {
            const rootPath = (workspaceFolder.uri.path || '').replace(/\/+$/, '');
            const targetPath = uri.path || '';
            if (rootPath.length > 0 && targetPath.length > rootPath.length) {
                const rel = targetPath.slice(rootPath.length).replace(/^\/+/, '');
                if (rel.length > 0) {
                    return `./${rel}`;
                }
            }
        }
        const rel = vscode.workspace.asRelativePath(uri, false);
        if (rel && !path.isAbsolute(rel) && !/^[a-z][a-z0-9+.-]*:\/\//i.test(rel)) {
            return `./${rel.replace(/\\/g, '/')}`;
        }
    }

    return uri.scheme === 'file' ? uri.fsPath : (uri.path || uri.fsPath);
}

/**
 * Resolves a runner-emitted path (relative or absolute) into a full URI string,
 * preserving the remote scheme and authority when `workspaceRoot` is a non-`file`
 * `vscode.Uri` (such as `vscode-remote://ssh-remote+host/srv/my%20app`).
 */
export function resolvePathUnderWorkspaceUri(
    filePath: string,
    workspaceRoot?: string | vscode.Uri
): string | undefined {
    const trimmed = (filePath || '').trim();
    if (!trimmed) {
        return undefined;
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
        return trimmed;
    }

    const rootUri = typeof workspaceRoot === 'string'
        ? (/^[a-z][a-z0-9+.-]*:\/\//i.test(workspaceRoot) ? vscode.Uri.parse(workspaceRoot) : undefined)
        : workspaceRoot;

    if (rootUri && rootUri.scheme !== 'file') {
        const normalizedInput = trimmed.replace(/\\/g, '/');
        const resolvedPosix = normalizedInput.startsWith('/')
            ? path.posix.normalize(normalizedInput)
            : path.posix.resolve(rootUri.path || '/', normalizedInput);
        return rootUri.with({ path: resolvedPosix }).toString();
    }

    const isWinAbs = /^[A-Za-z]:[\\/]/.test(trimmed);
    if (isWinAbs || path.isAbsolute(trimmed)) {
        return vscode.Uri.file(trimmed).toString();
    }

    const rootFsPath = typeof workspaceRoot === 'string'
        ? (rootUri ? rootUri.fsPath : workspaceRoot)
        : rootUri?.fsPath;
    if (rootFsPath) {
        return vscode.Uri.file(path.resolve(rootFsPath, trimmed)).toString();
    }

    return undefined;
}
