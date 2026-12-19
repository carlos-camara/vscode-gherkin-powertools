import * as vscode from 'vscode';
import { WorkspaceEventBus } from './eventBus';
import { discoveryService } from './discovery';
import { ResourceIdentity } from './utils/resourceIdentity';
import { getUriBaseName } from './utils/sourceNavigation';
import { createWorkspaceScopePredicate } from './utils/workspaceScope';
import { logger } from './logger';

export type EnvironmentSymbolKind = 'hook' | 'fixture';

export interface EnvironmentSymbol {
    kind: EnvironmentSymbolKind;
    name: string;
    uri: vscode.Uri;
    line: number;
    /** Explicit tags referenced by this hook or fixture (without leading '@'). */
    matchedTags: string[];
    /** Tag prefixes matched via `tag.startswith(...)` (without leading '@'). */
    matchedTagPrefixes: string[];
    documentation?: string;
}

const BEHAVE_HOOKS = new Set([
    'before_all',
    'after_all',
    'before_feature',
    'after_feature',
    'before_rule',
    'after_rule',
    'before_scenario',
    'after_scenario',
    'before_step',
    'after_step',
    'before_tag',
    'after_tag'
]);

/**
 * Pure parser for Behave `environment.py` files that extracts lifecycle hooks,
 * `@fixture` definitions, and tag-matching rules inside `before_tag`/`after_tag`.
 */
export function parseEnvironmentFile(content: string, uri: vscode.Uri): EnvironmentSymbol[] {
    const lines = content.split(/\r?\n/);
    const symbols: EnvironmentSymbol[] = [];

    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();

        // Detect `@fixture` or `@behave.fixture` decorators
        if (/^@(?:[a-zA-Z_][a-zA-Z0-9_]*\.)*fixture(?:\s*\(.*\))?\s*$/.test(trimmed)) {
            for (let j = i + 1; j < Math.min(i + 8, lines.length); j++) {
                const defMatch = lines[j].trim().match(/^def\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/);
                if (defMatch) {
                    const fnName = defMatch[1];
                    const doc = extractPythonDocstring(lines, j);
                    symbols.push({
                        kind: 'fixture',
                        name: fnName,
                        uri,
                        line: j,
                        matchedTags: [`fixture.${fnName}`, fnName],
                        matchedTagPrefixes: [],
                        documentation: doc
                    });
                    i = j;
                    break;
                }
            }
            continue;
        }

        // Detect top-level Behave lifecycle hooks (`def before_tag(context, tag):`, etc.)
        const hookMatch = lines[i].match(/^def\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/);
        if (hookMatch && BEHAVE_HOOKS.has(hookMatch[1])) {
            const hookName = hookMatch[1];
            const doc = extractPythonDocstring(lines, i);
            const matchedTags: string[] = [];
            const matchedTagPrefixes: string[] = [];

            if (hookName === 'before_tag' || hookName === 'after_tag') {
                const body = extractTopLevelFunctionBody(lines, i);
                // Extract tag == "foo", "foo" in tag, tag in ("foo", "bar")
                const eqRegex = /\btag\s*==\s*['"]([^'"]+)['"]|['"]([^'"]+)['"]\s*==\s*\btag\b/g;
                let m: RegExpExecArray | null;
                while ((m = eqRegex.exec(body)) !== null) {
                    const val = (m[1] || m[2] || '').replace(/^@/, '');
                    if (val && !matchedTags.includes(val)) {
                        matchedTags.push(val);
                    }
                }

                const startswithRegex = /\btag\.startswith\(\s*['"]([^'"]+)['"]\s*\)/g;
                while ((m = startswithRegex.exec(body)) !== null) {
                    const prefix = m[1].replace(/^@/, '');
                    if (prefix && !matchedTagPrefixes.includes(prefix)) {
                        matchedTagPrefixes.push(prefix);
                    }
                }

                const inRegex = /['"]([^'"]+)['"]\s+in\s+\btag\b/g;
                while ((m = inRegex.exec(body)) !== null) {
                    const val = m[1].replace(/^@/, '');
                    if (val && !matchedTags.includes(val)) {
                        matchedTags.push(val);
                    }
                }

                // Extract `tag in ("a", "b")`, `tag in ["a", "b"]`, or `tag in {"a", "b"}`
                const tagInCollectionRegex = /\btag\s+in\s*[\(\[\{]([^\)\]\}]+)[\)\]\}]/g;
                while ((m = tagInCollectionRegex.exec(body)) !== null) {
                    const literals = m[1].match(/['"]([^'"]+)['"]/g) || [];
                    for (const lit of literals) {
                        const val = lit.slice(1, -1).replace(/^@/, '');
                        if (val && !matchedTags.includes(val)) {
                            matchedTags.push(val);
                        }
                    }
                }
            }

            symbols.push({
                kind: 'hook',
                name: hookName,
                uri,
                line: i,
                matchedTags,
                matchedTagPrefixes,
                documentation: doc
            });
        }
    }

    return symbols;
}

function extractTopLevelFunctionBody(lines: string[], defLineIdx: number): string {
    const bodyLines: string[] = [];
    for (let k = defLineIdx + 1; k < lines.length; k++) {
        const line = lines[k];
        if (line.trim() === '' || line.trim().startsWith('#')) {
            continue;
        }
        // Stop at the next non-indented statement/function/class
        if (!/^[ \t]/.test(line)) {
            break;
        }
        bodyLines.push(line);
    }
    return bodyLines.join('\n');
}

function extractPythonDocstring(lines: string[], defLineIdx: number): string | undefined {
    let headerEnd = defLineIdx;
    let sig = lines[defLineIdx].trim();
    while (!sig.endsWith(':') && headerEnd + 1 < lines.length) {
        headerEnd++;
        sig += ' ' + lines[headerEnd].trim();
    }

    for (let k = headerEnd + 1; k < Math.min(headerEnd + 6, lines.length); k++) {
        const docLine = lines[k].trim();
        if (!docLine) continue;
        if (docLine.startsWith('"""') || docLine.startsWith("'''")) {
            const quote = docLine.substring(0, 3);
            const rest = docLine.substring(3);
            if (rest.endsWith(quote) && rest.length >= 3) {
                return rest.slice(0, -3).trim();
            }
            const parts = [rest];
            for (let m = k + 1; m < lines.length; m++) {
                const mLine = lines[m];
                if (mLine.trim().endsWith(quote)) {
                    parts.push(mLine.substring(0, mLine.lastIndexOf(quote)));
                    break;
                }
                parts.push(mLine);
            }
            return parts.join('\n').trim();
        }
        break;
    }
    return undefined;
}

/**
 * Matches a normalized tag name (with or without leading '@') against parsed environment symbols.
 */
export function matchEnvironmentSymbolsForTag(
    symbols: EnvironmentSymbol[],
    rawTagName: string
): EnvironmentSymbol[] {
    const normalized = rawTagName.trim().replace(/^@/, '');
    if (!normalized) return [];

    return symbols.filter(sym => {
        if (sym.matchedTags.some(t => t.toLowerCase() === normalized.toLowerCase())) {
            return true;
        }
        if (sym.matchedTagPrefixes.some(p => normalized.toLowerCase().startsWith(p.toLowerCase()))) {
            return true;
        }
        // Fallback: if tag starts with `fixture.` and symbol is a fixture whose name matches the suffix
        if (sym.kind === 'fixture' && normalized.toLowerCase() === `fixture.${sym.name.toLowerCase()}`) {
            return true;
        }
        return false;
    });
}

/**
 * Indexes Behave `environment.py` files across the workspace for Tag Hover & Go-to-Definition.
 */
export class EnvironmentIndexService implements vscode.Disposable {
    private static readonly MAX_CACHE_ENTRIES = 100;
    private cache = new Map<string, EnvironmentSymbol[]>();
    private fileGenerations = new Map<string, number>();
    private clearGeneration = 0;
    private initialized = false;
    private initPromise: Promise<void> | null = null;
    private watcher?: vscode.FileSystemWatcher;
    private watcherDisposables: vscode.Disposable[] = [];
    private eventBusDisposable?: vscode.Disposable;
    private disposed = false;

    private bumpFileGeneration(key: string): number {
        const next = (this.fileGenerations.get(key) ?? 0) + 1;
        this.fileGenerations.set(key, next);
        return next;
    }

    public get cacheSize(): number {
        return this.cache.size;
    }

    public get activeSubscriptionCount(): number {
        return (this.watcher ? 1 : 0) + this.watcherDisposables.length + (this.eventBusDisposable ? 1 : 0);
    }

    public setEventBus(eventBus: WorkspaceEventBus): void {
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = undefined;
        if (this.disposed) {
            return;
        }
        this.eventBusDisposable = eventBus.onEvent(e => {
            if (this.disposed) {
                return;
            }
            if (e.type === 'textDocumentChanged' || e.type === 'textDocumentOpened') {
                const doc = e.type === 'textDocumentOpened' ? e.document : e.event.document;
                if (getUriBaseName(doc.uri) === 'environment.py') {
                    this.updateFromText(doc.uri, doc.getText());
                }
            }
        });
    }

    public startWatcher(): void {
        if (this.disposed || this.watcher) return;
        const watcher = vscode.workspace.createFileSystemWatcher('**/environment.py');
        this.watcher = watcher;
        const candidates: Array<vscode.Disposable | undefined> = [
            watcher.onDidCreate(uri => { if (!this.disposed) { void this.updateFile(uri); } }),
            watcher.onDidChange(uri => { if (!this.disposed) { void this.updateFile(uri); } }),
            watcher.onDidDelete(uri => {
                if (!this.disposed) {
                    this.removeFile(uri);
                }
            })
        ];
        for (const sub of candidates) {
            if (sub && typeof sub.dispose === 'function') {
                this.watcherDisposables.push(sub);
            }
        }
    }

    public removeFile(uri: vscode.Uri): void {
        const key = ResourceIdentity.getCanonicalUriString(uri);
        this.bumpFileGeneration(key);
        this.cache.delete(key);
    }

    public removeUnderRoot(rootUri: vscode.Uri): boolean {
        const canonicalRoot = ResourceIdentity.getCanonicalUriString(rootUri);
        this.bumpFileGeneration(canonicalRoot);
        let removedAny = false;
        for (const key of Array.from(this.fileGenerations.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.bumpFileGeneration(key);
            }
        }
        for (const key of Array.from(this.cache.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.bumpFileGeneration(key);
                this.cache.delete(key);
                removedAny = true;
            }
        }
        return removedAny;
    }

    public removeWorkspaceFolder(folderUri: vscode.Uri): void {
        this.removeUnderRoot(folderUri);
    }

    public async ensureInitialized(): Promise<void> {
        if (this.initialized) return;
        if (this.initPromise) return this.initPromise;

        this.initPromise = (async () => {
            try {
                const exclude = discoveryService.getExcludePattern();
                const files = await vscode.workspace.findFiles('**/environment.py', exclude);
                await Promise.all(files.map(uri => this.updateFile(uri)));
                this.initialized = true;
            } catch (err) {
                logger.debug(`EnvironmentIndexService initialization skipped/failed: ${err}`);
                this.initPromise = null;
            }
        })();

        return this.initPromise;
    }

    public async updateFile(uri: vscode.Uri): Promise<void> {
        if (this.disposed) {
            return;
        }
        const key = ResourceIdentity.getCanonicalUriString(uri);
        const expectedGen = this.bumpFileGeneration(key);
        const expectedClear = this.clearGeneration;
        try {
            const openDoc = vscode.workspace.textDocuments.find(
                d => ResourceIdentity.getCanonicalUriString(d.uri) === key
            );
            const text = openDoc
                ? openDoc.getText()
                : new TextDecoder('utf8').decode(await vscode.workspace.fs.readFile(uri));
            if (this.disposed || this.clearGeneration !== expectedClear || this.fileGenerations.get(key) !== expectedGen) {
                return;
            }
            this.applyParsedText(key, uri, text);
        } catch {
            if (this.disposed || this.clearGeneration !== expectedClear || this.fileGenerations.get(key) !== expectedGen) {
                return;
            }
            this.cache.delete(key);
        }
    }

    public updateFromText(uri: vscode.Uri, text: string): void {
        if (this.disposed) {
            return;
        }
        const key = ResourceIdentity.getCanonicalUriString(uri);
        this.bumpFileGeneration(key);
        this.applyParsedText(key, uri, text);
    }

    private applyParsedText(key: string, uri: vscode.Uri, text: string): void {
        const symbols = parseEnvironmentFile(text, uri);
        this.cache.delete(key);
        this.cache.set(key, symbols);
        if (this.cache.size > EnvironmentIndexService.MAX_CACHE_ENTRIES) {
            const oldest = this.cache.keys().next().value;
            if (oldest) {
                this.cache.delete(oldest);
            }
        }
    }

    public async getAllSymbols(scopeUri?: vscode.Uri): Promise<EnvironmentSymbol[]> {
        await this.ensureInitialized();
        const all: EnvironmentSymbol[] = [];
        const isAllowed = createWorkspaceScopePredicate(scopeUri);
        for (const list of this.cache.values()) {
            for (const sym of list) {
                if (!isAllowed || isAllowed(sym.uri)) {
                    all.push(sym);
                }
            }
        }
        return all;
    }

    public async getSymbolsForTag(tagName: string, scopeUri?: vscode.Uri): Promise<EnvironmentSymbol[]> {
        const all = await this.getAllSymbols(scopeUri);
        return matchEnvironmentSymbolsForTag(all, tagName);
    }

    public dispose(): void {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = undefined;
        while (this.watcherDisposables.length > 0) {
            this.watcherDisposables.pop()?.dispose();
        }
        this.watcher?.dispose();
        this.watcher = undefined;
        this.clearGeneration++;
        this.fileGenerations.clear();
        this.cache.clear();
        this.initialized = false;
        this.initPromise = null;
    }
}
