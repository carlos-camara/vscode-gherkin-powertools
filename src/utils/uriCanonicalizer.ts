import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const IS_REAL_DARWIN_HOST = os.type() === 'Darwin';

export type CaseSensitivityResolver = (fsPath: string) => boolean | undefined;

export interface CanonicalUriOptions {
    /** Override runtime platform (`process.platform`) for deterministic cross-platform testing. */
    platform?: NodeJS.Platform;
    /**
     * Optional volume/path case-sensitivity probe used for local `file://` URIs
     * (particularly on macOS where APFS volumes may be case-sensitive or case-insensitive).
     * Returning `undefined` falls back to the platform default (`false` on win32/darwin, `true` on linux).
     */
    caseSensitivityResolver?: CaseSensitivityResolver;
}

export interface ParsedResourceUri {
    scheme: string;
    hasAuthority: boolean;
    authority: string;
    path: string;
    query: string;
    fragment: string;
}

const MAX_VOLUME_CACHE_ENTRIES = 128;
const MAX_PATH_CACHE_ENTRIES = 1024;
const volumeCaseSensitivityCache = new Map<string, boolean>();
const pathCaseSensitivityCache = new Map<string, boolean>();
const URI_SCHEME_PATTERN = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/;
const WINDOWS_DRIVE_FS_PATTERN = /^([A-Za-z]):([\\/].*)?$/;
const WINDOWS_UNC_FS_PATTERN = /^\\\\([^\\]+)\\(.*)$/;

/**
 * Clears the cached macOS/filesystem volume case-sensitivity probes.
 * Exposed for deterministic unit tests and deactivation cleanup.
 */
export function clearCaseSensitivityCache(): void {
    volumeCaseSensitivityCache.clear();
    pathCaseSensitivityCache.clear();
}

function swapFirstAsciiLetterCase(name: string): string | undefined {
    for (let i = 0; i < name.length; i++) {
        const ch = name[i];
        const lower = ch.toLowerCase();
        const upper = ch.toUpperCase();
        if (lower !== upper) {
            const flipped = ch === lower ? upper : lower;
            return name.slice(0, i) + flipped + name.slice(i + 1);
        }
    }
    return undefined;
}

/**
 * Probes the real filesystem volume backing `targetFsPath` to determine whether
 * it is case-sensitive without creating or modifying any files on disk.
 *
 * Returns `true` for case-sensitive volumes (e.g. Linux ext4 or macOS APFS Case-Sensitive),
 * `false` for case-insensitive volumes (e.g. NTFS or standard macOS APFS), or `undefined`
 * when no existing ancestor with an alphabetic segment can be probed.
 */
export function probeFilesystemCaseSensitivity(targetFsPath: string): boolean | undefined {
    const trimmed = (targetFsPath ?? '').trim();
    if (!trimmed) {
        return undefined;
    }

    const resolvedInitial = path.resolve(trimmed);
    const directCached = pathCaseSensitivityCache.get(resolvedInitial);
    if (directCached !== undefined) {
        return directCached;
    }
    const parentCached = pathCaseSensitivityCache.get(path.dirname(resolvedInitial));
    if (parentCached !== undefined) {
        return parentCached;
    }

    const recordPathCache = (p: string, value: boolean): void => {
        if (pathCaseSensitivityCache.size >= MAX_PATH_CACHE_ENTRIES) {
            pathCaseSensitivityCache.clear();
        }
        pathCaseSensitivityCache.set(p, value);
    };

    let current = resolvedInitial;
    const visitedAncestors: string[] = [];
    for (let depth = 0; depth < 32; depth++) {
        try {
            const stat = fs.statSync(current);
            const devKey = `dev:${stat.dev}`;
            const cached = volumeCaseSensitivityCache.get(devKey);
            if (cached !== undefined) {
                recordPathCache(current, cached);
                recordPathCache(resolvedInitial, cached);
                return cached;
            }

            // Try swapping case on `current` basename first (if it has an ASCII letter and isn't root)
            const parentDir = path.dirname(current);
            const base = path.basename(current);
            const tryPair = (entryPath: string, entryStat: fs.Stats): boolean | undefined => {
                const entryBase = path.basename(entryPath);
                const swappedBase = swapFirstAsciiLetterCase(entryBase);
                if (!swappedBase || swappedBase === entryBase) {
                    return undefined;
                }
                const swappedPath = path.join(path.dirname(entryPath), swappedBase);
                try {
                    const swappedStat = fs.statSync(swappedPath);
                    return !(swappedStat.dev === entryStat.dev && swappedStat.ino === entryStat.ino);
                } catch {
                    // Swapped-case name does not resolve to the same entry -> case-sensitive volume
                    return true;
                }
            };

            let detected: boolean | undefined;
            if (parentDir !== current && base) {
                detected = tryPair(current, stat);
            }
            if (detected === undefined && stat.isDirectory()) {
                try {
                    const entries = fs.readdirSync(current);
                    for (const entryName of entries) {
                        if (!swapFirstAsciiLetterCase(entryName)) {
                            continue;
                        }
                        const full = path.join(current, entryName);
                        const entryStat = fs.statSync(full);
                        detected = tryPair(full, entryStat);
                        if (detected !== undefined) {
                            break;
                        }
                    }
                } catch {
                    // Ignore unreadable directories
                }
            }

            if (detected !== undefined) {
                if (volumeCaseSensitivityCache.size >= MAX_VOLUME_CACHE_ENTRIES) {
                    volumeCaseSensitivityCache.clear();
                }
                volumeCaseSensitivityCache.set(devKey, detected);
                recordPathCache(current, detected);
                recordPathCache(resolvedInitial, detected);
                return detected;
            }
            return undefined;
        } catch {
            const parent = path.dirname(current);
            if (parent === current || visitedAncestors.includes(parent)) {
                return undefined;
            }
            visitedAncestors.push(current);
            current = parent;
        }
    }
    return undefined;
}

/**
 * Converts a `file://` URI's authority and path to a platform filesystem path for
 * case-sensitivity probing.
 */
function fileUriComponentsToFsPath(authority: string, uriPath: string, platform: NodeJS.Platform): string {
    let decoded = uriPath;
    try {
        decoded = decodeURIComponent(uriPath);
    } catch {
        // Keep raw path on malformed percent-escape sequences
    }
    if (platform === 'win32') {
        if (authority) {
            return `\\\\${authority}${decoded.replace(/\//g, '\\')}`;
        }
        if (/^\/[A-Za-z]:/.test(decoded)) {
            return decoded.slice(1).replace(/\//g, '\\');
        }
        return decoded.replace(/\//g, '\\');
    }
    return authority ? `//${authority}${decoded}` : decoded;
}

function uppercasePercentEscapes(value: string): string {
    return value.replace(/%([0-9a-fA-F]{2})/g, (_match, hex: string) => `%${hex.toUpperCase()}`);
}

/**
 * Lowercases literal characters while keeping RFC 3986 `%XX` escape sequences
 * strictly uppercase so canonical strings match VS Code's `Uri.toString()` output
 * (e.g. `file:///c%3A/repo/a.feature`).
 */
function lowercasePreservingPercentEscapes(value: string): string {
    return value.replace(/(%[0-9a-fA-F]{2})|([^%]+)/g, (_match, esc: string | undefined, literal: string | undefined) => {
        if (esc) {
            return esc.toUpperCase();
        }
        return (literal ?? '').toLowerCase();
    });
}

function encodeRawFsPathSegment(segment: string): string {
    return encodeURIComponent(segment)
        .replace(/[!']/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

const SEGMENT_NEEDS_DECODE_OR_ENCODE = /[%\s]|[^\x00-\x7F]/;

/**
 * Normalizes a single URI path segment so raw Unicode literals, percent-encoded
 * UTF-8 sequences, and case-folded Unicode characters (such as `Café` vs `CAFÉ`
 * on Windows or case-insensitive macOS) produce one canonical representation
 * while falling back safely on malformed percent-escape sequences (`%ZZ`).
 */
function normalizeUriPathSegment(segment: string, caseSensitive: boolean): string {
    if (!segment) {
        return segment;
    }
    if (!SEGMENT_NEEDS_DECODE_OR_ENCODE.test(segment)) {
        return caseSensitive ? segment : segment.toLowerCase();
    }
    try {
        const decoded = decodeURIComponent(segment);
        const cased = caseSensitive ? decoded : decoded.toLowerCase();
        return encodeRawFsPathSegment(cased);
    } catch {
        return caseSensitive ? uppercasePercentEscapes(segment) : lowercasePreservingPercentEscapes(segment);
    }
}

function splitNonEmptyPathSegments(uriPath: string): string[] {
    return uriPath.split('/').filter(seg => seg.length > 0);
}

/**
 * Parses a raw URI string or raw local filesystem path into structured RFC 3986
 * components without throwing on malformed input.
 */
export function parseResourceUriString(raw: string): ParsedResourceUri | undefined {
    const trimmed = (raw ?? '').trim();
    if (!trimmed) {
        return undefined;
    }

    // Raw Windows drive path (e.g. C:\Repo\Login.feature or C:/Repo/Login.feature)
    const winDrive = WINDOWS_DRIVE_FS_PATTERN.exec(trimmed);
    if (winDrive) {
        const drive = winDrive[1];
        const rest = (winDrive[2] ?? '/').replace(/\\/g, '/');
        const encodedRest = rest
            .split('/')
            .map(seg => (seg ? encodeRawFsPathSegment(seg) : ''))
            .join('/');
        const normalizedRest = encodedRest.startsWith('/') ? encodedRest : `/${encodedRest}`;
        return {
            scheme: 'file',
            hasAuthority: true,
            authority: '',
            path: `/${drive}%3A${normalizedRest}`,
            query: '',
            fragment: ''
        };
    }

    // Raw Windows UNC path (e.g. \\server\share\Login.feature)
    const winUnc = WINDOWS_UNC_FS_PATTERN.exec(trimmed);
    if (winUnc) {
        const host = winUnc[1];
        const rest = winUnc[2].replace(/\\/g, '/');
        const encodedRest = rest
            .split('/')
            .map(seg => (seg ? encodeRawFsPathSegment(seg) : ''))
            .join('/');
        return {
            scheme: 'file',
            hasAuthority: true,
            authority: host,
            path: encodedRest.startsWith('/') ? encodedRest : `/${encodedRest}`,
            query: '',
            fragment: ''
        };
    }

    // Raw POSIX absolute path (e.g. /home/user/Login.feature)
    if (trimmed.startsWith('/')) {
        const encodedPath = trimmed
            .split('/')
            .map(seg => (seg ? encodeRawFsPathSegment(seg) : ''))
            .join('/');
        return {
            scheme: 'file',
            hasAuthority: true,
            authority: '',
            path: encodedPath,
            query: '',
            fragment: ''
        };
    }

    const match = URI_SCHEME_PATTERN.exec(trimmed);
    if (!match) {
        return undefined;
    }

    const scheme = match[1].toLowerCase();
    let remainder = match[2];

    let fragment = '';
    const hashIdx = remainder.indexOf('#');
    if (hashIdx !== -1) {
        fragment = remainder.slice(hashIdx + 1);
        remainder = remainder.slice(0, hashIdx);
    }

    let query = '';
    const queryIdx = remainder.indexOf('?');
    if (queryIdx !== -1) {
        query = remainder.slice(queryIdx + 1);
        remainder = remainder.slice(0, queryIdx);
    }

    let hasAuthority = false;
    let authority = '';
    let uriPath = remainder;

    if (remainder.startsWith('//')) {
        hasAuthority = true;
        const afterSlashes = remainder.slice(2);
        const pathStart = afterSlashes.indexOf('/');
        if (pathStart === -1) {
            authority = afterSlashes;
            uriPath = '';
        } else {
            authority = afterSlashes.slice(0, pathStart);
            uriPath = afterSlashes.slice(pathStart);
        }
    }

    return { scheme, hasAuthority, authority, path: uriPath, query, fragment };
}

/**
 * Determines whether a resource URI resolves against a case-sensitive filesystem.
 *
 * Rules:
 * - Non-`file` schemes (`vscode-remote`, `vscode-vfs`, `untitled`, etc.) are ALWAYS
 *   treated as case-sensitive to protect remote Linux/WSL/container and virtual paths.
 * - `file://` on Linux (`linux`): case-sensitive (`true`).
 * - `file://` on Windows (`win32`): case-insensitive (`false`).
 * - `file://` on macOS (`darwin`): probes the actual underlying APFS/HFS+ volume via
 *   `caseSensitivityResolver` (or real `fs.statSync` inode probing when on macOS),
 *   falling back to `false` when the path does not exist on disk.
 */
export function isResourceUriCaseSensitive(
    rawOrParsed: string | ParsedResourceUri | undefined,
    options: CanonicalUriOptions = {}
): boolean {
    if (!rawOrParsed) {
        return true;
    }
    const parsed = typeof rawOrParsed === 'string' ? parseResourceUriString(rawOrParsed) : rawOrParsed;
    if (!parsed) {
        return true;
    }
    if (parsed.scheme !== 'file') {
        return true;
    }

    const platform = options.platform ?? process.platform;
    if (platform === 'linux') {
        return true;
    }
    if (platform === 'win32') {
        return false;
    }
    if (platform === 'darwin') {
        const fsPath = fileUriComponentsToFsPath(parsed.authority, parsed.path, platform);
        if (options.caseSensitivityResolver) {
            const resolved = options.caseSensitivityResolver(fsPath);
            if (typeof resolved === 'boolean') {
                return resolved;
            }
            return false;
        }
        // Only run live host fs probes when actually running on a macOS kernel
        if (IS_REAL_DARWIN_HOST) {
            const probed = probeFilesystemCaseSensitivity(fsPath);
            if (typeof probed === 'boolean') {
                return probed;
            }
        }
        return false;
    }
    // Other POSIX platforms (FreeBSD, etc.) default to case-sensitive
    return true;
}

function normalizeUriPath(
    rawPath: string,
    scheme: string,
    caseSensitive: boolean,
    platform: NodeJS.Platform
): string {
    let p = rawPath;
    if (scheme === 'file') {
        p = p.replace(/\\/g, '/');
    }
    p = uppercasePercentEscapes(p);

    // Canonicalize Windows drive prefix `/C:/...` or `/C%3A/...` to `/<drive>%3A/...`
    // matching VS Code's `Uri.toString()` encoding.
    let drivePrefix = '';
    if (scheme === 'file') {
        const driveMatch = /^\/([A-Za-z])(?::|%3A)(\/.*)?$/.exec(p);
        if (driveMatch) {
            const driveLetter = caseSensitive ? driveMatch[1] : driveMatch[1].toLowerCase();
            drivePrefix = `/${driveLetter}%3A`;
            p = driveMatch[2] ?? '';
        } else if (platform === 'win32') {
            const bareDrive = /^([A-Za-z])(?::|%3A)(\/.*)?$/.exec(p);
            if (bareDrive) {
                const driveLetter = caseSensitive ? bareDrive[1] : bareDrive[1].toLowerCase();
                drivePrefix = `/${driveLetter}%3A`;
                p = bareDrive[2] ?? '';
            }
        }
    }

    if (p) {
        const isRooted = p.startsWith('/');
        const normalizedPosix = path.posix.normalize(p);
        p = isRooted && !normalizedPosix.startsWith('/') ? `/${normalizedPosix}` : normalizedPosix;
        // Strip trailing slash from non-root paths so folder identities stay stable
        if (p.length > 1 && p.endsWith('/')) {
            p = p.slice(0, -1);
        }
        p = p
            .split('/')
            .map(seg => normalizeUriPathSegment(seg, caseSensitive))
            .join('/');
    }

    if (drivePrefix) {
        if (!p || p === '/') {
            p = `${drivePrefix}/`;
        } else {
            p = `${drivePrefix}${p.startsWith('/') ? p : `/${p}`}`;
        }
    }

    return p;
}

/**
 * Produces the single canonical string identity for any local, Windows, macOS,
 * Linux, virtual, or remote resource URI.
 *
 * Guarantees:
 * - Scheme is canonicalized to lowercase (RFC 3986).
 * - Remote and virtual authorities (`ssh-remote+HostA`, `wsl+Ubuntu`, `github`) and
 *   their paths preserve exact case so distinct remote hosts/paths never collide.
 * - Local `file://` paths respect filesystem case sensitivity (Linux case-sensitive,
 *   Windows case-insensitive with unified `%3A` drive encoding, macOS volume-aware).
 * - Never throws on empty or malformed strings.
 */
export function canonicalizeResourceUri(
    raw: string | undefined | null,
    options: CanonicalUriOptions = {}
): string {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    if (!trimmed) {
        return '';
    }

    const parsed = parseResourceUriString(trimmed);
    if (!parsed) {
        return trimmed;
    }

    const platform = options.platform ?? process.platform;
    const caseSensitive = isResourceUriCaseSensitive(parsed, options);
    const normalizedPath = normalizeUriPath(parsed.path, parsed.scheme, caseSensitive, platform);

    // Preserve authority case on remote/virtual schemes; only normalize Windows UNC host on win32 file URIs
    const normalizedAuthority =
        parsed.scheme === 'file' && !caseSensitive && parsed.authority
            ? lowercasePreservingPercentEscapes(parsed.authority)
            : uppercasePercentEscapes(parsed.authority);

    const authorityPart = parsed.hasAuthority ? `//${normalizedAuthority}` : '';
    const queryPart = parsed.query ? `?${parsed.query}` : '';
    const fragmentPart = parsed.fragment ? `#${parsed.fragment}` : '';
    return `${parsed.scheme}:${authorityPart}${normalizedPath}${queryPart}${fragmentPart}`;
}

/**
 * Checks whether two resource URIs refer to the exact same canonical resource.
 */
export function areResourcesEqual(
    a: string | undefined | null,
    b: string | undefined | null,
    options: CanonicalUriOptions = {}
): boolean {
    const ca = canonicalizeResourceUri(a, options);
    const cb = canonicalizeResourceUri(b, options);
    return Boolean(ca && cb && ca === cb);
}

/**
 * Checks whether `candidateUri` lies strictly within `rootUri` (or equals `rootUri`),
 * enforcing matching scheme + authority and a strict `/` path-segment boundary so
 * `/repo/app2/a.feature` never falsely matches `/repo/app`.
 */
export function isCanonicalUriUnderRoot(
    candidateUri: string | undefined | null,
    rootUri: string | undefined | null,
    options: CanonicalUriOptions = {}
): boolean {
    const cRaw = canonicalizeResourceUri(candidateUri, options);
    const rRaw = canonicalizeResourceUri(rootUri, options);
    if (!cRaw || !rRaw) {
        return false;
    }
    const cParsed = parseResourceUriString(cRaw);
    const rParsed = parseResourceUriString(rRaw);
    if (!cParsed || !rParsed) {
        return false;
    }
    if (
        cParsed.scheme !== rParsed.scheme ||
        cParsed.hasAuthority !== rParsed.hasAuthority ||
        cParsed.authority !== rParsed.authority
    ) {
        return false;
    }
    if (cParsed.path === rParsed.path) {
        return true;
    }
    const prefix = rParsed.path.endsWith('/') ? rParsed.path : `${rParsed.path}/`;
    return cParsed.path.startsWith(prefix);
}

/**
 * Computes the forward-slash relative path of `candidateUri` inside `rootUri`,
 * preserving the candidate's original path casing while checking containment
 * using canonical case-sensitivity and authority rules.
 */
export function getRelativePathWithinRoot(
    candidateUri: string | undefined | null,
    rootUri: string | undefined | null,
    options: CanonicalUriOptions = {}
): string | undefined {
    if (!isCanonicalUriUnderRoot(candidateUri, rootUri, options)) {
        return undefined;
    }
    const cOrig = parseResourceUriString((candidateUri ?? '').trim());
    const rCanon = parseResourceUriString(canonicalizeResourceUri(rootUri, options));
    const cCanon = parseResourceUriString(canonicalizeResourceUri(candidateUri, options));
    if (!cOrig || !rCanon || !cCanon) {
        return undefined;
    }

    // Re-normalize candidate path preserving its original case for clean relative display.
    // Slice by path segment count rather than character offset so Unicode case folding
    // that changes UTF-8 byte length (e.g. `İ` -> `i\u0307`) never corrupts relative paths.
    const platform = options.platform ?? process.platform;
    const origNormPath = normalizeUriPath(cOrig.path, cOrig.scheme, true, platform);
    if (cCanon.path === rCanon.path) {
        return '';
    }
    const rootSegments = splitNonEmptyPathSegments(rCanon.path);
    const origSegments = splitNonEmptyPathSegments(origNormPath);
    const relSegments = origSegments.slice(rootSegments.length).map(seg => {
        try {
            return decodeURIComponent(seg);
        } catch {
            return seg;
        }
    });
    return relSegments.join('/');
}
