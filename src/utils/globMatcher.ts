import * as vscode from 'vscode';
import { ResourceIdentity } from './resourceIdentity';
import {
    SAFE_REGEX_LIMITS,
    compileSafeRegex,
    safeRegexTest
} from './safeRegex';

export const MAX_GLOB_BRACE_EXPANSIONS = 64;
const MAX_COMPILED_GLOB_CACHE_SIZE = 256;

export interface GlobMatchOptions {
    /** Override filesystem case sensitivity (defaults to `ResourceIdentity.isCaseSensitive(uri)`). */
    readonly caseSensitive?: boolean;
    /** Workspace root URI for root-relative glob evaluation. */
    readonly rootUri?: vscode.Uri;
    /** When true and `rootUri` is set, URIs outside `rootUri` never match. */
    readonly requireUnderRoot?: boolean;
}

export interface CompiledGlobPattern {
    readonly raw: string;
    readonly valid: boolean;
    readonly error?: string;
    readonly caseSensitive: boolean;
    readonly expandedPatterns: readonly string[];
    readonly regexes: readonly {
        readonly regex: RegExp;
        readonly requiredLiterals: readonly string[];
        readonly unboundedWildcardCount: number;
    }[];
    readonly combinedRegex: RegExp;
}

const compiledGlobCache = new Map<string, CompiledGlobPattern>();

function escapeRegexChar(ch: string): string {
    return './+?^${}()|[]\\*'.includes(ch) ? `\\${ch}` : ch;
}

/**
 * Normalizes a POSIX-style relative path for glob evaluation.
 */
export function normalizeRelativeGlobPath(rawPath: string): string {
    let normalized = rawPath.replace(/\\/g, '/').trim();
    while (normalized.startsWith('./')) {
        normalized = normalized.slice(2);
    }
    normalized = normalized.replace(/\/{2,}/g, '/').replace(/^\/+/, '');
    if (normalized.length > 1 && normalized.endsWith('/')) {
        normalized = normalized.slice(0, -1);
    }
    return normalized;
}

/**
 * Normalizes a glob pattern (POSIX slashes, collapses redundant wildcards, strips leading `./` and `/`).
 */
export function normalizeGlobPattern(rawGlob: string): string | null {
    if (typeof rawGlob !== 'string') {
        return null;
    }
    const trimmed = rawGlob.trim();
    if (trimmed.length === 0 || trimmed.length > SAFE_REGEX_LIMITS.maxGlobLength) {
        return null;
    }
    // Convert Windows path separators (`\`) to `/` while preserving backslash escapes
    // before glob metacharacters (`\*`, `\?`, `\[`, `\]`, `\{`, `\}`, `\!`, `\\`).
    let normalized = trimmed
        .replace(/\\(?![*?[\]{}!\\])/g, '/')
        .replace(/\*{3,}/g, '**')
        .replace(/(?:\*\*\/){2,}/g, '**/');
    while (normalized.startsWith('./')) {
        normalized = normalized.slice(2);
    }
    normalized = normalized.replace(/\/{2,}/g, '/').replace(/^\/+/, '');
    if (normalized.length > 1 && normalized.endsWith('/')) {
        normalized = normalized.slice(0, -1);
    }
    return normalized.length > 0 ? normalized : null;
}

/**
 * Expands glob brace expressions (`{a,b}`, including nested `{a,{b,c}}`) while respecting
 * backslash escapes and character classes (`[...]`). Enforces a strict expansion cap to
 * prevent brace-bomb memory exhaustion.
 */
export function expandGlobBraces(
    pattern: string,
    maxExpansions: number = MAX_GLOB_BRACE_EXPANSIONS
): { ok: true; patterns: string[] } | { ok: false; error: string } {
    // Find the first brace group `{...}` containing at least one top-level comma (outside `[...]` and escapes)
    let inCharClass = false;
    let openIdx = -1;
    let closeIdx = -1;
    let depth = 0;
    let commaIndices: number[] = [];

    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === '\\') {
            i++;
            continue;
        }
        if (inCharClass) {
            if (ch === ']') {
                inCharClass = false;
            }
            continue;
        }
        if (ch === '[') {
            inCharClass = true;
            continue;
        }
        if (ch === '{') {
            if (depth === 0) {
                openIdx = i;
                commaIndices = [];
            }
            depth++;
            continue;
        }
        if (ch === ',' && depth === 1) {
            commaIndices.push(i);
            continue;
        }
        if (ch === '}' && depth > 0) {
            depth--;
            if (depth === 0) {
                if (commaIndices.length > 0) {
                    closeIdx = i;
                    break;
                }
                // `{foo}` with no comma is treated as literal; continue scanning after this block
                openIdx = -1;
                commaIndices = [];
            }
        }
    }

    if (openIdx === -1 || closeIdx === -1) {
        return { ok: true, patterns: [pattern] };
    }

    const prefix = pattern.slice(0, openIdx);
    const suffix = pattern.slice(closeIdx + 1);
    const alternatives: string[] = [];
    let partStart = openIdx + 1;
    for (const cIdx of commaIndices) {
        alternatives.push(pattern.slice(partStart, cIdx));
        partStart = cIdx + 1;
    }
    alternatives.push(pattern.slice(partStart, closeIdx));

    if (alternatives.length > maxExpansions) {
        return { ok: false, error: `Glob brace expansion exceeded limit of ${maxExpansions} alternatives.` };
    }

    const suffixExpanded = expandGlobBraces(suffix, maxExpansions);
    if (!suffixExpanded.ok) {
        return suffixExpanded;
    }

    const out: string[] = [];
    for (const alt of alternatives) {
        const altExpanded = expandGlobBraces(alt, maxExpansions);
        if (!altExpanded.ok) {
            return altExpanded;
        }
        for (const a of altExpanded.patterns) {
            for (const s of suffixExpanded.patterns) {
                if (out.length >= maxExpansions) {
                    return { ok: false, error: `Glob brace expansion exceeded limit of ${maxExpansions} alternatives.` };
                }
                out.push(`${prefix}${a}${s}`);
            }
        }
    }

    return { ok: true, patterns: out };
}

// Translates a single brace-free glob pattern into an anchored JS RegExp body (without ^/$).
// Supports `*`, `?`, globstar (`**`), character classes (`[abc]`, `[a-z]`, `[!0-9]`, `[^0-9]`),
// and backslash escapes.
function singleGlobToRegexBody(pattern: string): string {
    let regexStr = '';
    const len = pattern.length;
    let i = 0;

    while (i < len) {
        // Leading `**/` matches zero or more leading directory segments
        if (i === 0 && pattern.startsWith('**/')) {
            regexStr += '(?:.+/)?';
            i += 3;
            continue;
        }

        // Interior `/**/` matches `/` followed by zero or more intermediate directory segments
        if (pattern.startsWith('/**/', i)) {
            regexStr += '/(?:.+/)?';
            i += 4;
            continue;
        }

        // Trailing `/**` matches exact directory or anything nested inside it (never sibling prefix)
        if (i + 3 === len && pattern.startsWith('/**', i)) {
            regexStr += '(?:/.*)?';
            i += 3;
            continue;
        }

        const ch = pattern[i];

        if (ch === '\\') {
            if (i + 1 < len) {
                regexStr += escapeRegexChar(pattern[i + 1]);
                i += 2;
            } else {
                regexStr += '\\\\';
                i++;
            }
            continue;
        }

        if (ch === '*') {
            if (i + 1 < len && pattern[i + 1] === '*') {
                regexStr += '.*';
                i += 2;
            } else {
                regexStr += '[^/]*';
                i++;
            }
            continue;
        }

        if (ch === '?') {
            regexStr += '[^/]';
            i++;
            continue;
        }

        if (ch === '[') {
            // Find matching closing `]`
            let j = i + 1;
            let negated = false;
            if (j < len && (pattern[j] === '!' || pattern[j] === '^')) {
                negated = true;
                j++;
            }
            // A `]` immediately after `[` or `[!`/`[^` is a literal character inside the class
            if (j < len && pattern[j] === ']') {
                j++;
            }
            let closeBracket = -1;
            while (j < len) {
                if (pattern[j] === '\\' && j + 1 < len) {
                    j += 2;
                    continue;
                }
                if (pattern[j] === ']') {
                    closeBracket = j;
                    break;
                }
                j++;
            }

            if (closeBracket === -1) {
                // Unclosed `[` degrades safely to a literal bracket
                regexStr += '\\[';
                i++;
                continue;
            }

            const innerStart = i + 1 + (negated ? 1 : 0);
            const rawInner = pattern.slice(innerStart, closeBracket);
            if (rawInner.length === 0) {
                regexStr += '\\[\\]';
                i = closeBracket + 1;
                continue;
            }

            // Escape unescaped `/` inside the class and prevent negated classes from crossing `/`
            const safeInner = rawInner.replace(/(^|[^\\])\//g, '$1\\/');
            regexStr += negated ? `[^/${safeInner}]` : `[${safeInner}]`;
            i = closeBracket + 1;
            continue;
        }

        regexStr += escapeRegexChar(ch);
        i++;
    }

    return regexStr;
}

const NEVER_MATCH_REGEX = /^(?!)$/;

/**
 * Compiles a glob pattern into ReDoS-safe anchored regular expressions with bounded LRU caching.
 */
export function compileGlobPattern(
    rawGlob: string,
    options?: { readonly caseSensitive?: boolean }
): CompiledGlobPattern {
    const caseSensitive = options?.caseSensitive ?? false;
    const cacheKey = `${caseSensitive ? 'cs' : 'ci'}::${rawGlob}`;
    const cached = compiledGlobCache.get(cacheKey);
    if (cached) {
        return cached;
    }

    const storeAndReturn = (entry: CompiledGlobPattern): CompiledGlobPattern => {
        if (compiledGlobCache.size >= MAX_COMPILED_GLOB_CACHE_SIZE) {
            const oldestKey = compiledGlobCache.keys().next().value;
            if (oldestKey !== undefined) {
                compiledGlobCache.delete(oldestKey);
            }
        }
        compiledGlobCache.set(cacheKey, entry);
        return entry;
    };

    const normalized = normalizeGlobPattern(rawGlob);
    if (!normalized) {
        return storeAndReturn({
            raw: typeof rawGlob === 'string' ? rawGlob : '',
            valid: false,
            error: 'Empty, non-string, or oversized glob pattern.',
            caseSensitive,
            expandedPatterns: [],
            regexes: [],
            combinedRegex: NEVER_MATCH_REGEX
        });
    }

    const expanded = expandGlobBraces(normalized);
    if (!expanded.ok) {
        return storeAndReturn({
            raw: rawGlob,
            valid: false,
            error: expanded.error,
            caseSensitive,
            expandedPatterns: [],
            regexes: [],
            combinedRegex: NEVER_MATCH_REGEX
        });
    }

    const flags = caseSensitive ? '' : 'i';
    const regexEntries: Array<{
        regex: RegExp;
        requiredLiterals: readonly string[];
        unboundedWildcardCount: number;
    }> = [];
    const bodies: string[] = [];

    for (const pat of expanded.patterns) {
        const cleanPat = normalizeGlobPattern(pat);
        if (!cleanPat) {
            continue;
        }
        const body = singleGlobToRegexBody(cleanPat);
        const compiled = compileSafeRegex(`^${body}$`, {
            flags,
            anchorFullMatch: false,
            strictWildcards: false
        });
        if (!compiled.ok || !compiled.regex) {
            return storeAndReturn({
                raw: rawGlob,
                valid: false,
                error: compiled.issue?.message || 'Glob pattern rejected by safety guard.',
                caseSensitive,
                expandedPatterns: expanded.patterns,
                regexes: [],
                combinedRegex: NEVER_MATCH_REGEX
            });
        }
        regexEntries.push({
            regex: compiled.regex,
            requiredLiterals: compiled.requiredLiterals,
            unboundedWildcardCount: compiled.unboundedWildcardCount
        });
        bodies.push(body);
    }

    let combinedRegex: RegExp = NEVER_MATCH_REGEX;
    if (regexEntries.length === 1) {
        combinedRegex = regexEntries[0].regex;
    } else if (bodies.length > 1) {
        const combined = compileSafeRegex(`^(?:${bodies.join('|')})$`, {
            flags,
            anchorFullMatch: false,
            strictWildcards: false
        });
        combinedRegex = combined.ok && combined.regex ? combined.regex : regexEntries[0].regex;
    }

    return storeAndReturn({
        raw: rawGlob,
        valid: regexEntries.length > 0,
        caseSensitive,
        expandedPatterns: expanded.patterns,
        regexes: regexEntries,
        combinedRegex
    });
}

/**
 * Tests a root-relative POSIX path against a single glob pattern using ReDoS-safe evaluation.
 */
export function matchGlobPath(
    relativePath: string,
    rawGlob: string,
    options?: { readonly caseSensitive?: boolean }
): boolean {
    const cleanPath = normalizeRelativeGlobPath(relativePath);
    if (!cleanPath) {
        return false;
    }
    const compiled = compileGlobPattern(rawGlob, options);
    if (!compiled.valid) {
        return false;
    }
    for (const entry of compiled.regexes) {
        const result = safeRegexTest(entry.regex, cleanPath, {
            requiredLiterals: entry.requiredLiterals,
            unboundedWildcardCount: entry.unboundedWildcardCount,
            caseInsensitive: !compiled.caseSensitive
        });
        if (result.matched) {
            return true;
        }
    }
    return false;
}

/**
 * Resolves the root-relative POSIX path for a VS Code URI using `ResourceIdentity`.
 * Returns `null` only when `requireUnderRoot` is true and `uri` is outside `rootUri`.
 */
export function resolveGlobPathForUri(
    uri: vscode.Uri,
    options?: Pick<GlobMatchOptions, 'rootUri' | 'requireUnderRoot'>
): string | null {
    const explicitRoot = options?.rootUri;
    if (explicitRoot) {
        const rel = ResourceIdentity.getRelativePath(uri, explicitRoot);
        if (rel !== undefined) {
            return normalizeRelativeGlobPath(rel);
        }
        if (options?.requireUnderRoot) {
            return null;
        }
    }

    const wsFolder = typeof vscode.workspace?.getWorkspaceFolder === 'function'
        ? vscode.workspace.getWorkspaceFolder(uri)
        : undefined;
    if (wsFolder) {
        const rel = ResourceIdentity.getRelativePath(uri, wsFolder.uri);
        if (rel !== undefined) {
            return normalizeRelativeGlobPath(rel);
        }
    }

    const fallback = (uri.scheme === 'file' ? uri.fsPath : uri.path)
        .replace(/\\/g, '/')
        .replace(/^[a-zA-Z]:/, '');
    return normalizeRelativeGlobPath(fallback);
}

/**
 * Tests whether a VS Code URI matches at least one glob pattern in `globs`,
 * resolving paths relative to the workspace root and respecting filesystem case sensitivity.
 */
export function matchesAnyGlob(
    uri: vscode.Uri,
    globs: readonly string[],
    options?: GlobMatchOptions
): boolean {
    if (!Array.isArray(globs) || globs.length === 0) {
        return false;
    }
    const targetPath = resolveGlobPathForUri(uri, options);
    if (!targetPath) {
        return false;
    }
    const caseSensitive = typeof options?.caseSensitive === 'boolean'
        ? options.caseSensitive
        : ResourceIdentity.isCaseSensitive(uri);

    for (const glob of globs) {
        if (matchGlobPath(targetPath, glob, { caseSensitive })) {
            return true;
        }
    }
    return false;
}

/**
 * Formats an array of globs for VS Code's `findFiles` exclude/include string parameter,
 * flattening nested brace groups cleanly so VS Code never receives nested `{a,{b,c}}`.
 */
export function formatVsCodeGlobPattern(globs: readonly string[]): string {
    const flattened: string[] = [];
    const seen = new Set<string>();
    for (const raw of globs) {
        const normalized = normalizeGlobPattern(raw);
        if (!normalized) {
            continue;
        }
        const expanded = expandGlobBraces(normalized);
        const candidates = expanded.ok ? expanded.patterns : [normalized];
        for (const c of candidates) {
            const clean = normalizeGlobPattern(c);
            if (clean && !seen.has(clean)) {
                seen.add(clean);
                flattened.push(clean);
            }
        }
    }
    if (flattened.length === 0) {
        return '';
    }
    if (flattened.length === 1) {
        return flattened[0];
    }
    return `{${flattened.join(',')}}`;
}

/**
 * Clears the compiled glob cache (primarily for testing).
 */
export function clearGlobMatcherCache(): void {
    compiledGlobCache.clear();
}
