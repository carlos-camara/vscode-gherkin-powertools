import * as vscode from 'vscode';
import * as crypto from 'crypto';
import { WorkspaceEventBus } from './eventBus';
import { ParseResult, parseGherkin } from './parser';
import { metricsLogger } from './metrics';
import { ResourceIdentity } from './utils/resourceIdentity';

interface ASTDocument {
    uri: vscode.Uri;
    version: number;
    getText(): string;
}

interface CacheEntry {
    version: number;
    contentSignature?: string;
    generation: number;
    promise: Promise<ParseResult>;
    lastAccessed: number;
    sizeBytes: number;
}

class AstRepository {
    private cache = new Map<string, CacheEntry>();
    private canonicalToKeys = new Map<string, Set<string>>();
    private uriGenerations = new Map<string, number>();
    private nextGeneration = 1;
    private eventBusDisposable?: vscode.Disposable;
    
    // Soft memory budget (approx. 50MB)
    private maxCacheBytes = 50 * 1024 * 1024;
    private currentCacheBytes = 0;

    private getCanonicalKey(uri: vscode.Uri): string {
        return ResourceIdentity.getCanonicalUriString(uri);
    }

    private bumpGeneration(canonicalKey: string): number {
        const next = this.nextGeneration++;
        this.uriGenerations.set(canonicalKey, next);
        return next;
    }

    private computeContentSignature(text: string): string {
        return `${text.length}:${crypto.createHash('sha1').update(text, 'utf8').digest('hex')}`;
    }

    /**
     * Subscribes to the Workspace Event Bus to automatically invalidate caches on file changes.
     */
    public setEventBus(eventBus: WorkspaceEventBus) {
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = eventBus.onEvent(e => {
            if (e.type === 'featureFileCreated' || e.type === 'featureFileChanged' || e.type === 'featureFileDeleted') {
                this.invalidate(e.uri);
            } else if (e.type === 'filesDeleted') {
                for (const uri of e.files) {
                    this.invalidateUnderRoot(uri);
                }
            } else if (e.type === 'filesRenamed') {
                for (const { oldUri, newUri } of e.files) {
                    this.invalidateUnderRoot(oldUri);
                    this.invalidateUnderRoot(newUri);
                }
            } else if (e.type === 'textDocumentClosed') {
                // Clear the cache to prevent memory leaks for closed documents
                this.invalidate(e.document.uri);
            }
        });
    }

    /**
     * Retrieves the AST for a given document.
     * Caches the AST Promise based on document URI, version (or content signature for disk reads),
     * and per-URI invalidation generation so stale parses never overwrite newer entries.
     */
    public async getAST(document: ASTDocument): Promise<ParseResult> {
        const uriStr = document.uri.toString();
        const canonicalKey = this.getCanonicalKey(document.uri);
        const cached = this.cache.get(uriStr);
        const text = document.version <= 0 ? document.getText() : undefined;
        const signature = text !== undefined ? this.computeContentSignature(text) : undefined;

        // If we have a cached version that matches both document version and (for disk reads) content signature, return it
        if (
            cached &&
            cached.version === document.version &&
            (document.version > 0 || cached.contentSignature === signature)
        ) {
            cached.lastAccessed = Date.now();
            metricsLogger.recordCacheHit();
            return cached.promise;
        }

        // Handle version/content mismatch eviction
        if (cached) {
            this.currentCacheBytes = Math.max(0, this.currentCacheBytes - cached.sizeBytes);
            this.cache.delete(uriStr);
        }

        // Cache miss or version mismatch: parse and cache under a new per-URI generation
        metricsLogger.recordCacheMiss();
        const gen = this.bumpGeneration(canonicalKey);
        const content = text !== undefined ? text : document.getText();
        
        // Use a 20x multiplier of the text length as a safe proxy for the JS heap size of the AST
        const estimatedSizeBytes = content.length * 20;
        
        const promise = parseGherkin(content);
        
        const entry: CacheEntry = {
            version: document.version,
            contentSignature: signature,
            generation: gen,
            promise,
            lastAccessed: Date.now(),
            sizeBytes: estimatedSizeBytes
        };
        
        this.cache.set(uriStr, entry);
        let keys = this.canonicalToKeys.get(canonicalKey);
        if (!keys) {
            keys = new Set<string>();
            this.canonicalToKeys.set(canonicalKey, keys);
        }
        keys.add(uriStr);
        this.currentCacheBytes += estimatedSizeBytes;
        
        metricsLogger.updateCacheMemory(this.currentCacheBytes);

        // Evict old entries if cache grows beyond soft memory budget
        this.evictIfNecessary();

        let result: ParseResult;
        try {
            result = await promise;
        } catch (err) {
            const current = this.cache.get(uriStr);
            if (current && current.generation === gen) {
                this.currentCacheBytes = Math.max(0, this.currentCacheBytes - current.sizeBytes);
                this.cache.delete(uriStr);
                metricsLogger.updateCacheMemory(this.currentCacheBytes);
            }
            throw err;
        }
        // If invalidated or superseded during async parse, ensure stale entry does not linger
        if (this.uriGenerations.get(canonicalKey) !== gen) {
            const current = this.cache.get(uriStr);
            if (current && current.generation === gen) {
                this.currentCacheBytes = Math.max(0, this.currentCacheBytes - current.sizeBytes);
                this.cache.delete(uriStr);
                metricsLogger.updateCacheMemory(this.currentCacheBytes);
            }
        }
        return result;
    }

    /**
     * Invalidates the cache for a specific document URI (canonical and raw key forms).
     */
    public invalidate(uri: vscode.Uri): void {
        const uriStr = uri.toString();
        const canonicalKey = this.getCanonicalKey(uri);
        this.uriGenerations.delete(canonicalKey);

        const keysToDelete = new Set<string>([uriStr]);
        const mappedKeys = this.canonicalToKeys.get(canonicalKey);
        if (mappedKeys) {
            for (const k of mappedKeys) {
                keysToDelete.add(k);
            }
            this.canonicalToKeys.delete(canonicalKey);
        }

        let removedAny = false;
        for (const key of keysToDelete) {
            const cached = this.cache.get(key);
            if (cached) {
                this.currentCacheBytes = Math.max(0, this.currentCacheBytes - (cached.sizeBytes || 0));
                this.cache.delete(key);
                removedAny = true;
            }
        }
        if (removedAny) {
            metricsLogger.updateCacheMemory(this.currentCacheBytes);
        }
    }

    /**
     * Invalidates all cached AST entries whose canonical URI matches or lies under `rootUri`
     * (used for directory renames/deletes and workspace folder removal).
     */
    public invalidateUnderRoot(rootUri: vscode.Uri): void {
        const canonicalRoot = this.getCanonicalKey(rootUri);
        for (const key of Array.from(this.uriGenerations.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.uriGenerations.delete(key);
            }
        }

        const keysToDelete = new Set<string>();
        for (const [canonicalKey, mappedKeys] of Array.from(this.canonicalToKeys.entries())) {
            if (ResourceIdentity.isUriUnderRoot(canonicalKey, canonicalRoot)) {
                for (const k of mappedKeys) {
                    keysToDelete.add(k);
                }
                this.canonicalToKeys.delete(canonicalKey);
            }
        }
        for (const key of Array.from(this.cache.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                keysToDelete.add(key);
            }
        }

        let removedAny = false;
        for (const key of keysToDelete) {
            const cached = this.cache.get(key);
            if (cached) {
                this.currentCacheBytes = Math.max(0, this.currentCacheBytes - (cached.sizeBytes || 0));
                this.cache.delete(key);
                removedAny = true;
            }
        }
        if (removedAny) {
            metricsLogger.updateCacheMemory(this.currentCacheBytes);
        }
    }

    /**
     * Clears all cached ASTs and bumps generations so any in-flight parse is rejected.
     */
    public clear(): void {
        this.uriGenerations.clear();
        this.cache.clear();
        this.canonicalToKeys.clear();
        this.currentCacheBytes = 0;
        metricsLogger.updateCacheMemory(this.currentCacheBytes);
    }

    public dispose(): void {
        this.eventBusDisposable?.dispose();
        this.clear();
    }

    /**
     * Weighted LRU eviction strategy. 
     * Keeps removing the oldest elements until the memory budget is respected (plus a 25% buffer).
     */
    private evictIfNecessary(): void {
        if (this.currentCacheBytes > this.maxCacheBytes) {
            const entries = Array.from(this.cache.entries());
            entries.sort((a, b) => a[1].lastAccessed - b[1].lastAccessed);
            
            let i = 0;
            // Evict until we are down to 75% of the max budget to prevent thrashing
            const targetBytes = this.maxCacheBytes * 0.75;
            
            while (this.currentCacheBytes > targetBytes && i < entries.length) {
                const [uriStr, entry] = entries[i];
                this.cache.delete(uriStr);
                this.currentCacheBytes -= entry.sizeBytes;
                for (const [canonicalKey, mappedKeys] of Array.from(this.canonicalToKeys.entries())) {
                    if (mappedKeys.delete(uriStr) && mappedKeys.size === 0) {
                        this.canonicalToKeys.delete(canonicalKey);
                        this.uriGenerations.delete(canonicalKey);
                    }
                }
                metricsLogger.recordCacheEviction();
                i++;
            }
            
            metricsLogger.updateCacheMemory(this.currentCacheBytes);
        }
    }
}

export const astRepository = new AstRepository();
