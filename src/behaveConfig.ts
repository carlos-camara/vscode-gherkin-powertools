import * as fs from 'fs';
import * as path from 'path';
import { BoundedAsyncProbeCache, readTextFileAsync } from './utils/asyncFs';
import { logger } from './logger';

export interface BehaveProjectConfig {
    sourceFile: string;
    paths: string[];
    lang?: string;
    defaultTags?: string;
    userdata: Record<string, string>;
}

export interface BehaveConfigLoadError {
    readonly filePath: string;
    readonly category: 'permission' | 'io_error';
    readonly code: string;
    readonly message: string;
}

export type BehaveConfigLoadOutcome =
    | { readonly status: 'ok'; readonly config: BehaveProjectConfig }
    | { readonly status: 'not_found' }
    | { readonly status: 'error'; readonly error: BehaveConfigLoadError };

const INI_CANDIDATES = ['behave.ini', '.behaverc', 'setup.cfg'];

/**
 * Parses `[behave]` and `[behave.userdata]` sections from INI-style Behave configs
 * (`behave.ini`, `.behaverc`, `setup.cfg`).
 */
export function parseBehaveIniContent(content: string, sourceFile: string): BehaveProjectConfig | null {
    const lines = content.split(/\r?\n/);
    let section = '';
    let foundBehaveSection = false;
    const paths: string[] = [];
    let lang: string | undefined;
    let defaultTags: string | undefined;
    const userdata: Record<string, string> = {};

    let currentKey: string | undefined;

    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
            continue;
        }

        const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/);
        if (sectionMatch) {
            section = sectionMatch[1].trim().toLowerCase();
            currentKey = undefined;
            if (section === 'behave' || section === 'behave.userdata') {
                foundBehaveSection = true;
            }
            continue;
        }

        if (section !== 'behave' && section !== 'behave.userdata') {
            continue;
        }

        // Indented continuation line (common for multi-line `paths =` in behave.ini)
        if (/^[ \t]+/.test(rawLine) && currentKey === 'paths' && section === 'behave') {
            paths.push(...trimmed.split(/[\s,]+/).filter(Boolean));
            continue;
        }

        const kvMatch = trimmed.match(/^([^=:]+?)\s*[=:]\s*(.*)$/);
        if (!kvMatch) {
            continue;
        }

        const key = kvMatch[1].trim().toLowerCase();
        const value = kvMatch[2].trim();
        currentKey = key;

        if (section === 'behave.userdata') {
            if (kvMatch[1].trim()) {
                userdata[kvMatch[1].trim()] = value;
            }
            continue;
        }

        if (key === 'paths') {
            paths.push(...value.split(/[\s,]+/).filter(Boolean));
        } else if (key === 'lang') {
            lang = value;
        } else if (key === 'default_tags' || key === 'tags') {
            defaultTags = value;
        }
    }

    if (!foundBehaveSection) {
        return null;
    }

    return { sourceFile, paths, lang, defaultTags, userdata };
}

/**
 * Parses `[tool.behave]` and `[tool.behave.userdata]` sections from `pyproject.toml`.
 */
export function parsePyprojectBehaveContent(content: string, sourceFile: string): BehaveProjectConfig | null {
    const lines = content.split(/\r?\n/);
    let section = '';
    let foundBehaveSection = false;
    const paths: string[] = [];
    let lang: string | undefined;
    let defaultTags: string | undefined;
    const userdata: Record<string, string> = {};

    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#')) {
            continue;
        }

        const sectionMatch = trimmed.match(/^\[([^\]]+)\]$/);
        if (sectionMatch) {
            section = sectionMatch[1].trim().toLowerCase();
            if (section === 'tool.behave' || section === 'tool.behave.userdata') {
                foundBehaveSection = true;
            }
            continue;
        }

        if (section !== 'tool.behave' && section !== 'tool.behave.userdata') {
            continue;
        }

        const kvMatch = trimmed.match(/^([a-zA-Z0-9_.-]+)\s*=\s*(.+)$/);
        if (!kvMatch) {
            continue;
        }

        const rawKey = kvMatch[1].trim();
        const key = rawKey.toLowerCase();
        const rawVal = kvMatch[2].trim();

        if (section === 'tool.behave.userdata') {
            userdata[rawKey] = stripTomlQuotes(rawVal);
            continue;
        }

        if (key === 'paths') {
            if (rawVal.startsWith('[')) {
                const items = rawVal.match(/['"]([^'"]+)['"]/g) || [];
                paths.push(...items.map(s => s.slice(1, -1)));
            } else {
                paths.push(...stripTomlQuotes(rawVal).split(/[\s,]+/).filter(Boolean));
            }
        } else if (key === 'lang') {
            lang = stripTomlQuotes(rawVal);
        } else if (key === 'default_tags' || key === 'tags') {
            defaultTags = stripTomlQuotes(rawVal);
        }
    }

    if (!foundBehaveSection) {
        return null;
    }

    return { sourceFile, paths, lang, defaultTags, userdata };
}

function stripTomlQuotes(val: string): string {
    const cleaned = val.replace(/\s+#.*$/, '').trim();
    if ((cleaned.startsWith('"') && cleaned.endsWith('"')) || (cleaned.startsWith("'") && cleaned.endsWith("'"))) {
        return cleaned.slice(1, -1);
    }
    return cleaned;
}

const behaveConfigProbeCache = new BoundedAsyncProbeCache<BehaveConfigLoadOutcome>(5_000, 32);

function normalizeBehaveConfigCacheKey(workspaceRoot: string): string {
    const resolved = path.resolve(workspaceRoot);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function clearBehaveProjectConfigCache(): void {
    behaveConfigProbeCache.clear();
}

/**
 * Asynchronously discovers and parses native Behave configuration files in a workspace root
 * following Behave's strict precedence (`behave.ini` > `.behaverc` > `setup.cfg` > `pyproject.toml`),
 * returning structured `ok` / `not_found` / `error` status so permission or I/O failures on a
 * higher-precedence file are never silently swallowed or cached.
 */
export async function loadBehaveProjectConfigWithStatusAsync(workspaceRoot: string): Promise<BehaveConfigLoadOutcome> {
    const cacheKey = normalizeBehaveConfigCacheKey(workspaceRoot);
    return behaveConfigProbeCache.getOrProbe(
        cacheKey,
        async () => {
            for (const candidate of INI_CANDIDATES) {
                const fullPath = path.join(workspaceRoot, candidate);
                const readRes = await readTextFileAsync(fullPath);
                if (readRes.ok) {
                    const parsed = parseBehaveIniContent(readRes.value, fullPath);
                    if (parsed) {
                        return { status: 'ok', config: parsed };
                    }
                    continue;
                }
                if (readRes.kind === 'missing' || readRes.code === 'EISDIR') {
                    continue;
                }
                const category: 'permission' | 'io_error' = readRes.kind === 'permission_denied' ? 'permission' : 'io_error';
                const message = readRes.message || readRes.code;
                logger.warn(`BehaveConfig: Unable to read ${candidate} (${readRes.code}): ${message}`);
                return {
                    status: 'error',
                    error: { filePath: fullPath, category, code: readRes.code, message }
                };
            }

            const pyprojectPath = path.join(workspaceRoot, 'pyproject.toml');
            const pyRes = await readTextFileAsync(pyprojectPath);
            if (pyRes.ok) {
                const parsed = parsePyprojectBehaveContent(pyRes.value, pyprojectPath);
                return parsed ? { status: 'ok', config: parsed } : { status: 'not_found' };
            }
            if (pyRes.kind !== 'missing' && pyRes.code !== 'EISDIR') {
                const category: 'permission' | 'io_error' = pyRes.kind === 'permission_denied' ? 'permission' : 'io_error';
                const message = pyRes.message || pyRes.code;
                logger.warn(`BehaveConfig: Unable to read pyproject.toml (${pyRes.code}): ${message}`);
                return {
                    status: 'error',
                    error: { filePath: pyprojectPath, category, code: pyRes.code, message }
                };
            }

            return { status: 'not_found' };
        },
        { shouldCache: outcome => outcome.status !== 'error' }
    );
}

/**
 * Asynchronously discovers and parses native Behave configuration files in a workspace root
 * following Behave's strict precedence (`behave.ini` > `.behaverc` > `setup.cfg` > `pyproject.toml`).
 * Uses a bounded short-TTL probe cache with in-flight coalescing to avoid repeated disk probes.
 */
export async function loadBehaveProjectConfigAsync(workspaceRoot: string): Promise<BehaveProjectConfig | null> {
    const outcome = await loadBehaveProjectConfigWithStatusAsync(workspaceRoot);
    return outcome.status === 'ok' ? outcome.config : null;
}

/**
 * Returns the cached Behave project config without touching the filesystem.
 * Async discovery entrypoints pre-warm the cache via `loadBehaveProjectConfigAsync`
 * so synchronous readers like `getStepGlobs()` stay non-blocking on the Extension Host.
 */
export function getCachedBehaveProjectConfig(workspaceRoot: string): { hit: boolean; config: BehaveProjectConfig | null } {
    const cached = behaveConfigProbeCache.getCached(normalizeBehaveConfigCacheKey(workspaceRoot));
    if (!cached.hit) {
        return { hit: false, config: null };
    }
    return { hit: true, config: cached.value.status === 'ok' ? cached.value.config : null };
}

/**
 * Synchronous Behave project config lookup backed by the shared short-TTL probe cache
 * so synchronous callers (e.g. `getStepGlobs()`) avoid repeated blocking disk probes.
 * Prefer `loadBehaveProjectConfigAsync()` in async code paths.
 */
export function loadBehaveProjectConfig(workspaceRoot: string): BehaveProjectConfig | null {
    const cacheKey = normalizeBehaveConfigCacheKey(workspaceRoot);
    const cached = behaveConfigProbeCache.getCached(cacheKey);
    if (cached.hit) {
        return cached.value.status === 'ok' ? cached.value.config : null;
    }

    let result: BehaveProjectConfig | null = null;
    let hadAccessError = false;
    for (const candidate of INI_CANDIDATES) {
        const fullPath = path.join(workspaceRoot, candidate);
        try {
            const parsed = parseBehaveIniContent(fs.readFileSync(fullPath, 'utf8'), fullPath);
            if (parsed) {
                result = parsed;
                break;
            }
        } catch (err: unknown) {
            const code = (err as NodeJS.ErrnoException | null)?.code;
            if (code && code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EISDIR') {
                hadAccessError = true;
                logger.warn(`BehaveConfig: Unable to read ${candidate} (${code})`);
                break;
            }
        }
    }

    if (!result && !hadAccessError) {
        const pyprojectPath = path.join(workspaceRoot, 'pyproject.toml');
        try {
            result = parsePyprojectBehaveContent(fs.readFileSync(pyprojectPath, 'utf8'), pyprojectPath);
        } catch (err: unknown) {
            const code = (err as NodeJS.ErrnoException | null)?.code;
            if (code && code !== 'ENOENT' && code !== 'ENOTDIR' && code !== 'EISDIR') {
                hadAccessError = true;
                logger.warn(`BehaveConfig: Unable to read pyproject.toml (${code})`);
            }
            result = null;
        }
    }

    if (!hadAccessError) {
        behaveConfigProbeCache.setCached(
            cacheKey,
            result ? { status: 'ok', config: result } : { status: 'not_found' }
        );
    }
    return result;
}
