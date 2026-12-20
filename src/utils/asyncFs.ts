import * as fs from 'fs';

export type FsProbeResult =
    | { kind: 'file'; size: number; mtimeMs: number }
    | { kind: 'directory'; size: number; mtimeMs: number }
    | { kind: 'missing'; code: 'ENOENT' | 'ENOTDIR' }
    | { kind: 'permission_denied'; code: 'EACCES' | 'EPERM'; message: string }
    | { kind: 'error'; code: string; message: string };

export type FsReadResult<T> =
    | { ok: true; value: T }
    | { ok: false; kind: 'missing'; code: 'ENOENT' | 'ENOTDIR' }
    | { ok: false; kind: 'permission_denied'; code: 'EACCES' | 'EPERM'; message: string }
    | { ok: false; kind: 'error'; code: string; message: string };

export interface AsyncFsStatLike {
    isDirectory(): boolean;
    size: number;
    mtimeMs: number;
}

export interface AsyncFsAdapter {
    stat(fsPath: string): Promise<AsyncFsStatLike>;
    readFileBuffer(fsPath: string): Promise<Buffer>;
    readFileUtf8(fsPath: string): Promise<string>;
}

const DEFAULT_ADAPTER: AsyncFsAdapter = {
    stat: (fsPath: string) => fs.promises.stat(fsPath),
    readFileBuffer: (fsPath: string) => fs.promises.readFile(fsPath),
    readFileUtf8: (fsPath: string) => fs.promises.readFile(fsPath, 'utf8')
};

let activeAdapter: AsyncFsAdapter = DEFAULT_ADAPTER;

/**
 * Allows focused unit/integration tests to simulate slow/remote filesystems,
 * permission denials (`EACCES`/`EPERM`), or transient I/O failures deterministically.
 */
export function setAsyncFsAdapterForTesting(adapter?: AsyncFsAdapter): void {
    activeAdapter = adapter ?? DEFAULT_ADAPTER;
}

export function resetAsyncFsAdapter(): void {
    activeAdapter = DEFAULT_ADAPTER;
}

function getErrCode(err: unknown): string {
    if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
        return (err as { code: string }).code;
    }
    return 'UNKNOWN';
}

function getErrMessage(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/**
 * Non-blocking `stat` probe that explicitly distinguishes files, directories,
 * missing paths (`ENOENT`/`ENOTDIR`), permission errors (`EACCES`/`EPERM`),
 * and other I/O errors without throwing.
 */
export async function probeFileStat(fsPath: string): Promise<FsProbeResult> {
    try {
        const stat = await activeAdapter.stat(fsPath);
        if (stat.isDirectory()) {
            return { kind: 'directory', size: stat.size, mtimeMs: stat.mtimeMs };
        }
        return { kind: 'file', size: stat.size, mtimeMs: stat.mtimeMs };
    } catch (err: unknown) {
        const code = getErrCode(err);
        if (code === 'ENOENT' || code === 'ENOTDIR') {
            return { kind: 'missing', code };
        }
        if (code === 'EACCES' || code === 'EPERM') {
            return { kind: 'permission_denied', code, message: getErrMessage(err) };
        }
        return { kind: 'error', code, message: getErrMessage(err) };
    }
}

/**
 * Non-blocking UTF-8 file read that preserves `missing` vs `permission_denied` vs `error` distinctions.
 */
export async function readTextFileAsync(fsPath: string): Promise<FsReadResult<string>> {
    try {
        const value = await activeAdapter.readFileUtf8(fsPath);
        return { ok: true, value };
    } catch (err: unknown) {
        const code = getErrCode(err);
        if (code === 'ENOENT' || code === 'ENOTDIR') {
            return { ok: false, kind: 'missing', code };
        }
        if (code === 'EACCES' || code === 'EPERM') {
            return { ok: false, kind: 'permission_denied', code, message: getErrMessage(err) };
        }
        return { ok: false, kind: 'error', code, message: getErrMessage(err) };
    }
}

/**
 * Non-blocking binary file read that preserves `missing` vs `permission_denied` vs `error` distinctions.
 */
export async function readFileBufferAsync(fsPath: string): Promise<FsReadResult<Buffer>> {
    try {
        const value = await activeAdapter.readFileBuffer(fsPath);
        return { ok: true, value };
    } catch (err: unknown) {
        const code = getErrCode(err);
        if (code === 'ENOENT' || code === 'ENOTDIR') {
            return { ok: false, kind: 'missing', code };
        }
        if (code === 'EACCES' || code === 'EPERM') {
            return { ok: false, kind: 'permission_denied', code, message: getErrMessage(err) };
        }
        return { ok: false, kind: 'error', code, message: getErrMessage(err) };
    }
}

interface CacheEntry<T> {
    value: T;
    expiresAt: number;
}

export interface ProbeCacheStats {
    size: number;
    inFlightCount: number;
    hits: number;
    misses: number;
    coalesced: number;
}

/**
 * Bounded, TTL-governed async probe cache with in-flight request coalescing.
 * Prevents repeated filesystem probes across concurrent or back-to-back calls
 * while ensuring failed probes never poison cache state or strand in-flight entries.
 */
export class BoundedAsyncProbeCache<T> {
    private readonly entries = new Map<string, CacheEntry<T>>();
    private readonly inFlight = new Map<string, Promise<T>>();
    private hits = 0;
    private misses = 0;
    private coalesced = 0;

    constructor(
        private readonly ttlMs: number = 5_000,
        private readonly maxEntries: number = 64
    ) {}

    public getCached(key: string): { hit: true; value: T } | { hit: false } {
        const entry = this.entries.get(key);
        if (!entry) {
            return { hit: false };
        }
        if (Date.now() >= entry.expiresAt) {
            this.entries.delete(key);
            return { hit: false };
        }
        this.hits++;
        return { hit: true, value: entry.value };
    }

    public setCached(key: string, value: T): void {
        if (this.entries.has(key)) {
            this.entries.delete(key);
        }
        this.entries.set(key, { value, expiresAt: Date.now() + this.ttlMs });
        while (this.entries.size > this.maxEntries) {
            const oldestKey = this.entries.keys().next().value;
            if (oldestKey === undefined) {
                break;
            }
            this.entries.delete(oldestKey);
        }
    }

    public async getOrProbe(
        key: string,
        probeFn: () => Promise<T>,
        options?: { shouldCache?: (value: T) => boolean }
    ): Promise<T> {
        const cached = this.getCached(key);
        if (cached.hit) {
            return cached.value;
        }

        const existing = this.inFlight.get(key);
        if (existing) {
            this.coalesced++;
            return existing;
        }

        this.misses++;
        const promise = (async () => {
            const result = await probeFn();
            if (!options?.shouldCache || options.shouldCache(result)) {
                this.setCached(key, result);
            }
            return result;
        })();

        this.inFlight.set(key, promise);
        try {
            return await promise;
        } finally {
            if (this.inFlight.get(key) === promise) {
                this.inFlight.delete(key);
            }
        }
    }

    public invalidate(key: string): void {
        this.entries.delete(key);
    }

    public clear(): void {
        this.entries.clear();
        this.inFlight.clear();
        this.hits = 0;
        this.misses = 0;
        this.coalesced = 0;
    }

    public getStats(): ProbeCacheStats {
        return {
            size: this.entries.size,
            inFlightCount: this.inFlight.size,
            hits: this.hits,
            misses: this.misses,
            coalesced: this.coalesced
        };
    }
}
