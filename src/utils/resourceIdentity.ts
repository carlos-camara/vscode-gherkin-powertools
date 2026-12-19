import * as vscode from 'vscode';
import {
    CanonicalUriOptions,
    areResourcesEqual,
    canonicalizeResourceUri,
    clearCaseSensitivityCache,
    getRelativePathWithinRoot,
    isCanonicalUriUnderRoot,
    isResourceUriCaseSensitive
} from './uriCanonicalizer';

export { CanonicalUriOptions, clearCaseSensitivityCache } from './uriCanonicalizer';

/**
 * Centralized VS Code resource identity facade backed by the pure
 * `uriCanonicalizer` engine. Ensures consistent scheme, authority, drive,
 * remote-URI, and filesystem case-sensitivity handling across caches,
 * TestItem IDs, execution scopes, suppressions, and Execution Inspector views.
 */
export class ResourceIdentity {
    private static toRawString(uri: vscode.Uri | string | undefined | null): string {
        if (!uri) {
            return '';
        }
        return typeof uri === 'string' ? uri : uri.toString();
    }

    /**
     * Determines if a URI corresponds to a case-sensitive filesystem.
     * - Remote and virtual schemes (`vscode-remote`, `vscode-vfs`, `untitled`, etc.) are always case-sensitive.
     * - Local `file://` URIs respect Linux (case-sensitive), Windows (case-insensitive),
     *   and macOS (real APFS volume case-sensitivity probing with fallback to case-insensitive).
     */
    public static isCaseSensitive(
        uri: vscode.Uri | string,
        options?: CanonicalUriOptions
    ): boolean {
        return isResourceUriCaseSensitive(this.toRawString(uri), options);
    }

    /**
     * Returns the single canonical string representation of a URI across the extension.
     * Preserves remote scheme/authority/path identity and respects filesystem case sensitivity.
     */
    public static getCanonicalUriString(
        uri: vscode.Uri | string,
        options?: CanonicalUriOptions
    ): string {
        return canonicalizeResourceUri(this.toRawString(uri), options);
    }

    /**
     * Checks whether two URIs refer to the exact same canonical resource.
     */
    public static areEqual(
        a: vscode.Uri | string | undefined | null,
        b: vscode.Uri | string | undefined | null,
        options?: CanonicalUriOptions
    ): boolean {
        return areResourcesEqual(this.toRawString(a), this.toRawString(b), options);
    }

    /**
     * Checks whether `uri` resides within `rootUri` on the same scheme and authority
     * with a strict `/` path-segment boundary.
     */
    public static isUriUnderRoot(
        uri: vscode.Uri | string | undefined | null,
        rootUri: vscode.Uri | string | undefined | null,
        options?: CanonicalUriOptions
    ): boolean {
        return isCanonicalUriUnderRoot(this.toRawString(uri), this.toRawString(rootUri), options);
    }

    /**
     * Returns the forward-slash relative path of `uri` under `rootUri` (preserving
     * original path casing) or `undefined` if `uri` is outside `rootUri`.
     */
    public static getRelativePath(
        uri: vscode.Uri | string | undefined | null,
        rootUri: vscode.Uri | string | undefined | null,
        options?: CanonicalUriOptions
    ): string | undefined {
        return getRelativePathWithinRoot(this.toRawString(uri), this.toRawString(rootUri), options);
    }

    /**
     * Builds a canonical TestItem identifier anchored to `getCanonicalUriString(uri)`.
     */
    public static buildTestItemId(
        uri: vscode.Uri | string,
        suffix?: string,
        options?: CanonicalUriOptions
    ): string {
        const base = this.getCanonicalUriString(uri, options);
        return suffix ? `${base}${suffix}` : base;
    }

    /**
     * Resets cached filesystem volume case-sensitivity probes.
     */
    public static clearCache(): void {
        clearCaseSensitivityCache();
    }
}
