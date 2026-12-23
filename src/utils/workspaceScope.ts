import * as vscode from 'vscode';
import { ResourceIdentity } from './resourceIdentity';

/**
 * Resolves the deepest matching workspace folder root URI for `uri`.
 * Uses canonical resource identity so Windows drive casing, remote authorities,
 * and nested multi-root folders (e.g. `/monorepo` and `/monorepo/services/billing`)
 * always resolve to the most specific owning root.
 */
export function resolveWorkspaceRootForUri(
    uri: vscode.Uri,
    folders: readonly vscode.WorkspaceFolder[] | undefined = vscode.workspace.workspaceFolders
): vscode.Uri | undefined {
    let bestFolder: vscode.WorkspaceFolder | undefined;
    let bestLength = -1;

    if (folders && folders.length > 0) {
        for (const folder of folders) {
            if (ResourceIdentity.isUriUnderRoot(uri, folder.uri)) {
                const canonical = ResourceIdentity.getCanonicalUriString(folder.uri);
                if (canonical.length > bestLength) {
                    bestLength = canonical.length;
                    bestFolder = folder;
                }
            }
        }
        if (bestFolder) {
            return bestFolder.uri;
        }
    }

    try {
        return vscode.workspace.getWorkspaceFolder(uri)?.uri;
    } catch {
        return undefined;
    }
}

/**
 * Cross-root navigation and symbol resolution policy:
 * - When `scopeUri` belongs to a workspace folder, only candidates belonging to
 *   that exact owning workspace folder root (deepest match) are in scope.
 * - When `scopeUri` is omitted or does not belong to any open workspace folder
 *   (e.g. untitled buffers, standalone files outside the workspace, or unscoped
 *   diagnostics), candidates are not filtered so standalone usage keeps working.
 */
export function isInWorkspaceScope(
    candidateUri: vscode.Uri,
    scopeUri?: vscode.Uri,
    folders: readonly vscode.WorkspaceFolder[] | undefined = vscode.workspace.workspaceFolders
): boolean {
    if (!scopeUri) {
        return true;
    }
    const scopeRoot = resolveWorkspaceRootForUri(scopeUri, folders);
    if (!scopeRoot) {
        return true;
    }
    const candidateRoot = resolveWorkspaceRootForUri(candidateUri, folders);
    if (candidateRoot) {
        return ResourceIdentity.areEqual(candidateRoot, scopeRoot);
    }
    return ResourceIdentity.isUriUnderRoot(candidateUri, scopeRoot);
}

/**
 * Returns a reusable predicate that tests whether a candidate URI belongs to the
 * same owning workspace folder as `scopeUri`, or `undefined` when no filtering is
 * required (single-root workspace, omitted `scopeUri`, or standalone file outside
 * all open workspace folders).
 *
 * Precomputes the owning root and any nested sub-roots once so hot loops (such as
 * `SymbolCache.getStepDefinitions` during 10k-case indexing) pay zero overhead in
 * single-root workspaces and avoid repeated `vscode.workspace.getWorkspaceFolder`
 * calls in multi-root workspaces.
 */
export function createWorkspaceScopePredicate(
    scopeUri?: vscode.Uri,
    folders: readonly vscode.WorkspaceFolder[] | undefined = vscode.workspace.workspaceFolders
): ((candidateUri: vscode.Uri) => boolean) | undefined {
    if (!scopeUri || !folders || folders.length <= 1) {
        return undefined;
    }

    const roots = folders.map(folder => ({
        uri: folder.uri,
        canonical: ResourceIdentity.getCanonicalUriString(folder.uri)
    }));

    let scopeRoot: { uri: vscode.Uri; canonical: string } | undefined;
    for (const root of roots) {
        if (ResourceIdentity.isUriUnderRoot(scopeUri, root.uri)) {
            if (!scopeRoot || root.canonical.length > scopeRoot.canonical.length) {
                scopeRoot = root;
            }
        }
    }

    if (!scopeRoot) {
        return undefined;
    }

    const nestedSubRoots = roots.filter(
        root =>
            root.canonical.length > scopeRoot!.canonical.length &&
            ResourceIdentity.isUriUnderRoot(root.uri, scopeRoot!.uri)
    );

    const owningRootUri = scopeRoot.uri;
    if (nestedSubRoots.length === 0) {
        return (candidateUri: vscode.Uri) => ResourceIdentity.isUriUnderRoot(candidateUri, owningRootUri);
    }

    return (candidateUri: vscode.Uri) => {
        if (!ResourceIdentity.isUriUnderRoot(candidateUri, owningRootUri)) {
            return false;
        }
        for (const subRoot of nestedSubRoots) {
            if (ResourceIdentity.isUriUnderRoot(candidateUri, subRoot.uri)) {
                return false;
            }
        }
        return true;
    };
}

/**
 * Returns true if two URIs belong to the same owning workspace root (or if neither
 * belongs to any open workspace folder).
 */
export function areInSameWorkspaceRoot(
    uriA: vscode.Uri,
    uriB: vscode.Uri,
    folders: readonly vscode.WorkspaceFolder[] | undefined = vscode.workspace.workspaceFolders
): boolean {
    const rootA = resolveWorkspaceRootForUri(uriA, folders);
    const rootB = resolveWorkspaceRootForUri(uriB, folders);
    if (!rootA && !rootB) {
        return true;
    }
    if (!rootA || !rootB) {
        return false;
    }
    return ResourceIdentity.areEqual(rootA, rootB);
}
