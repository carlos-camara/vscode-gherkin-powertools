import * as vscode from 'vscode';
import { logger } from './logger';
import { discoveryService } from './discovery';
import { featureDiscoveryService } from './featureDiscovery';
import { astRepository } from './ast';
import { dialectService } from './dialect';
import { parsePythonDecorators } from './tokenizer';
import type { Tag, Scenario } from '@cucumber/messages';
import { WorkspaceEventBus } from './eventBus';
import { ResourceIdentity } from './utils/resourceIdentity';
import { createWorkspaceScopePredicate, resolveWorkspaceRootForUri } from './utils/workspaceScope';
import { mergeUniqueTags } from './scenarioExpansion';
import { generateStepDefId } from './utils/stepIdentity';
import {
    compileSafeRegex,
    safeRegexTest,
    RegexSafetyIssue
} from './utils/safeRegex';
import {
    StepMatcherType,
    StepUnsupportedReason,
    StepResolutionStatus,
    CustomTypeDefinition,
    compileBehavePatternDetails,
    computeStaticPrefix,
    unescapePythonStringLiteral,
    parsePythonCustomTypes
} from './stepMatcher';
import {
    OutlineExpansionOptions,
    OutlineScenarioLike,
    OutlineStepResolution,
    resolveOutlineStepWithMatcher
} from './outlineInterpolation';

export {
    BuiltinStepMatcherType,
    StepMatcherType,
    StepUnsupportedReason,
    StepResolutionStatus,
    StepParameterInfo,
    CustomTypeDefinition,
    compileBehavePatternDetails,
    compileBehavePatternToRegex,
    extractStepParameters,
    tokenizeParsePattern,
    compileParsePlaceholderToken,
    computeStaticPrefix,
    unescapePythonStringLiteral,
    parsePythonCustomTypes
} from './stepMatcher';
export {
    DEFAULT_MAX_OUTLINE_ROWS,
    DEFAULT_MAX_UNIQUE_RENDERED_TEXTS,
    OutlineExpansionOptions,
    OutlineExpansionResult,
    OutlineRenderedCombination,
    OutlineRowMatchOutcome,
    OutlineRowMatchStatus,
    OutlineRowReference,
    OutlineScenarioLike,
    OutlineStepResolution,
    OutlineStepResolutionStatus,
    expandOutlineStepCombinations,
    extractOutlinePlaceholders,
    findScenarioForLine,
    interpolateOutlineStepText,
    resolveOutlineStepWithMatcher
} from './outlineInterpolation';

export interface StepDefinition {
    id: string;
    type: 'given' | 'when' | 'then' | 'step';
    rawPattern: string;
    matcherType: StepMatcherType;
    customMatcherName?: string;
    regex?: RegExp;
    regexFlags?: string;
    evaluable: boolean;
    unsupportedReason?: StepUnsupportedReason;
    compilationError?: string;
    regexSafetyIssue?: RegexSafetyIssue;
    resolvedCustomTypes?: string[];
    opaqueCustomTypes?: string[];
    unboundedWildcardCount?: number;
    requiredLiterals?: string[];
    decoratorRange: vscode.Range;
    functionRange?: vscode.Range;
    functionName?: string;
    documentation?: string;
    uri: vscode.Uri;
    staticPrefix?: string;
    hasCustomTypeReferences?: boolean;
    isStringLiteral?: boolean;
    isRawString?: boolean;
    isInterpolatedFString?: boolean;
    reFlags?: string;
}

export interface StepResolutionResult {
    readonly status: StepResolutionStatus;
    readonly matches: readonly StepDefinition[];
    readonly unsupportedDefinitions: readonly StepDefinition[];
    readonly uncertainCustomTypes: readonly string[];
}

export function compareStepDefinitions(a: StepDefinition, b: StepDefinition): number {
    const uriA = ResourceIdentity.getCanonicalUriString(a.uri);
    const uriB = ResourceIdentity.getCanonicalUriString(b.uri);
    if (uriA !== uriB) {
        return uriA < uriB ? -1 : 1;
    }
    const lineA = a.decoratorRange?.start?.line ?? 0;
    const lineB = b.decoratorRange?.start?.line ?? 0;
    if (lineA !== lineB) {
        return lineA - lineB;
    }
    const charA = a.decoratorRange?.start?.character ?? 0;
    const charB = b.decoratorRange?.start?.character ?? 0;
    if (charA !== charB) {
        return charA - charB;
    }
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

type CacheState = 'uninitialized' | 'initializing' | 'ready' | 'failed';

export class SymbolCache {
    // Map of file URI string to a list of step definitions in that file
    private cache: Map<string, StepDefinition[]> = new Map();
    // Registered custom Behave types (`register_type(...)`) indexed by canonical file URI
    private customTypesByFile: Map<string, CustomTypeDefinition[]> = new Map();
    private customTypesByScope: Map<string, Map<string, CustomTypeDefinition>> = new Map();
    private customTypes: Map<string, CustomTypeDefinition> = new Map();
    private customTypesSignature = '';
    // Global indexes for O(1)/fast lookups
    private prefixBuckets: Map<string, StepDefinition[]> = new Map();
    private semanticBuckets: Record<'given'|'when'|'then'|'step', StepDefinition[]> = { given: [], when: [], then: [], step: [] };
    private wildcardBucket: StepDefinition[] = [];
    private unsupportedDefinitions: StepDefinition[] = [];
    public state: CacheState = 'uninitialized';
    private initPromise: Promise<void> | null = null;
    private eventBus?: WorkspaceEventBus;
    private eventBusDisposable?: vscode.Disposable;
    private disposed = false;
    private generation = 0;
    private clearGeneration = 0;
    private fileGenerations: Map<string, number> = new Map();

    private getCustomTypeScopeKey(uri: vscode.Uri | string): string {
        if ((vscode.workspace.workspaceFolders?.length ?? 0) <= 1) {
            return '__default__';
        }
        const parsed = typeof uri === 'string' ? vscode.Uri.parse(uri) : uri;
        const root = resolveWorkspaceRootForUri(parsed);
        return root ? this.getCanonicalUri(root) : '__standalone__';
    }

    public getCustomTypes(scopeUri?: vscode.Uri): ReadonlyMap<string, CustomTypeDefinition> {
        if (scopeUri && (vscode.workspace.workspaceFolders?.length ?? 0) > 1) {
            const scopeKey = this.getCustomTypeScopeKey(scopeUri);
            return this.customTypesByScope.get(scopeKey) ?? new Map<string, CustomTypeDefinition>();
        }
        return this.customTypes;
    }

    /**
     * Re-buckets cached `register_type()` custom types whenever workspace folders
     * are added or removed (for example transitioning from single-root to multi-root).
     */
    public refreshWorkspaceScopes(): void {
        if (this.disposed) {
            return;
        }
        this.rebuildCustomTypes();
    }

    private rebuildCustomTypes(): boolean {
        const merged = new Map<string, CustomTypeDefinition>();
        const byScope = new Map<string, Map<string, CustomTypeDefinition>>();
        const sortedUris = Array.from(this.customTypesByFile.keys()).sort();
        for (const uriKey of sortedUris) {
            const scopeKey = this.getCustomTypeScopeKey(uriKey);
            let scopeMap = byScope.get(scopeKey);
            if (!scopeMap) {
                scopeMap = new Map<string, CustomTypeDefinition>();
                byScope.set(scopeKey, scopeMap);
            }
            const entries = this.customTypesByFile.get(uriKey) || [];
            for (const entry of entries) {
                scopeMap.set(entry.name, entry);
                merged.set(entry.name, entry);
            }
        }
        const sig = Array.from(byScope.entries())
            .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
            .map(([scopeKey, scopeMap]) =>
                `${scopeKey}=` +
                Array.from(scopeMap.entries())
                    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                    .map(([name, def]) => `${name}:${def.pattern ?? ''}:${def.unsafe ? '1' : '0'}:${def.opaque ? '1' : '0'}:${def.error ?? ''}`)
                    .join(',')
            )
            .join('|');
        this.customTypesByScope = byScope;
        this.customTypes = merged;
        const changed = sig !== this.customTypesSignature;
        this.customTypesSignature = sig;
        return changed;
    }

    private compileStepDefinition(def: StepDefinition): void {
        def.regex = undefined;
        def.regexFlags = undefined;
        def.evaluable = true;
        def.unsupportedReason = undefined;
        def.compilationError = undefined;
        def.regexSafetyIssue = undefined;
        def.resolvedCustomTypes = undefined;
        def.opaqueCustomTypes = undefined;
        def.unboundedWildcardCount = 0;
        def.requiredLiterals = undefined;
        def.hasCustomTypeReferences = false;
        def.staticPrefix = undefined;

        if (def.isStringLiteral === false) {
            def.evaluable = false;
            def.unsupportedReason = 'dynamic_expression';
            def.compilationError = def.isInterpolatedFString
                ? 'Dynamic Python f-string decorator contains runtime interpolation and cannot be statically evaluated.'
                : 'Dynamic Python expression in step decorator cannot be statically evaluated.';
            return;
        }

        const effectivePattern = unescapePythonStringLiteral(def.rawPattern, def.isRawString ?? true);
        const compiledDetails = compileBehavePatternDetails(effectivePattern, def.matcherType, {
            customTypes: this.getCustomTypes(def.uri),
            customMatcherName: def.customMatcherName,
            reFlags: def.reFlags
        });

        def.hasCustomTypeReferences = compiledDetails.hasCustomTypeReferences;
        if (compiledDetails.resolvedCustomTypes.length > 0) {
            def.resolvedCustomTypes = compiledDetails.resolvedCustomTypes;
        }
        if (compiledDetails.opaqueCustomTypes.length > 0) {
            def.opaqueCustomTypes = compiledDetails.opaqueCustomTypes;
        }

        if (!compiledDetails.ok || compiledDetails.regexSource === undefined) {
            def.evaluable = false;
            def.unsupportedReason = compiledDetails.unsupportedReason || 'invalid_syntax';
            def.compilationError = compiledDetails.error || 'Unsupported step pattern';
            def.regexSafetyIssue = compiledDetails.regexSafetyIssue;
            return;
        }

        const compiled = compileSafeRegex(compiledDetails.regexSource, {
            flags: compiledDetails.flags,
            anchorFullMatch: true,
            strictWildcards: def.matcherType === 're'
        });

        if (compiled.ok && compiled.regex) {
            def.regex = compiled.regex;
            def.regexFlags = compiledDetails.flags;
            def.unboundedWildcardCount = compiled.unboundedWildcardCount;
            def.requiredLiterals = compiled.requiredLiterals;
            def.staticPrefix = computeStaticPrefix(effectivePattern, def.matcherType);
        } else {
            def.evaluable = false;
            def.regexSafetyIssue = compiled.issue;
            const isSyntax = compiled.issue?.code === 'syntax_error';
            def.unsupportedReason = isSyntax ? 'invalid_syntax' : 'unsafe_regex';
            def.compilationError = isSyntax
                ? (compiled.issue?.message || 'Invalid regular expression')
                : `Unsafe regular expression rejected (${compiled.issue?.code || 'unsafe'}): ${compiled.issue?.message || 'Potential catastrophic backtracking'}`;
            if (isSyntax) {
                logger.debug(`Skipping regex compilation for step: ${def.rawPattern}. Error: ${def.compilationError}`);
            } else {
                logger.warn(`Rejected unsafe regex pattern in ${def.uri.fsPath}:${def.decoratorRange.start.line + 1} (${compiled.issue?.code}): ${def.rawPattern}`);
            }
        }
    }

    private recompileCustomTypedDefinitions(): void {
        for (const defs of this.cache.values()) {
            for (const def of defs) {
                if (def.hasCustomTypeReferences) {
                    this.compileStepDefinition(def);
                }
            }
        }
    }

    public getGeneration(): number {
        return this.generation;
    }

    public getFileGeneration(uri: vscode.Uri | string): number {
        return this.fileGenerations.get(this.getCanonicalUri(uri)) ?? 0;
    }

    private bumpFileGeneration(uriString: string): number {
        const next = (this.fileGenerations.get(uriString) ?? 0) + 1;
        this.fileGenerations.set(uriString, next);
        return next;
    }

    private isStaleWrite(
        uriString: string,
        expectedFileGen: number,
        expectedClearGen: number,
        token?: vscode.CancellationToken
    ): boolean {
        return (
            this.disposed ||
            Boolean(token?.isCancellationRequested) ||
            this.clearGeneration !== expectedClearGen ||
            this.fileGenerations.get(uriString) !== expectedFileGen
        );
    }

    private getCanonicalUri(uri: vscode.Uri | string): string {
        return ResourceIdentity.getCanonicalUriString(uri);
    }

    /**
     * Subscribes to the Workspace Event Bus to receive file system and editor changes.
     * This service relies on the Event Bus for lifecycle updates rather than direct API calls.
     */
    public setEventBus(eventBus: WorkspaceEventBus) {
        this.eventBus = eventBus;
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = this.eventBus.onEvent(e => {
            if (e.type === 'stepFileCreated' || e.type === 'stepFileChanged') {
                this.updateFile(e.uri);
            } else if (e.type === 'textDocumentOpened' || e.type === 'textDocumentChanged') {
                const doc = e.type === 'textDocumentOpened' ? e.document : e.event.document;
                if (doc.languageId === 'python' && this.cache.has(this.getCanonicalUri(doc.uri))) {
                    this.updateFile(doc.uri);
                }
            } else if (e.type === 'stepFileDeleted') {
                this.removeFile(e.uri);
            } else if (e.type === 'stepDiscoveryConfigChanged') {
                if (e.folder) {
                    // Remove only files for this workspace folder
                    const urisToRemove: vscode.Uri[] = [];
                    for (const uriString of this.cache.keys()) {
                        const uri = vscode.Uri.parse(uriString);
                        const folder = vscode.workspace.getWorkspaceFolder(uri);
                        if (folder && ResourceIdentity.areEqual(folder.uri, e.folder.uri)) {
                            urisToRemove.push(uri);
                        }
                    }
                    for (const uri of urisToRemove) {
                        this.removeFile(uri);
                    }
                    // Re-discover files for this folder
                    discoveryService.getStepFiles().then(files => {
                        const folderFiles = files.filter(f => {
                            const folder = vscode.workspace.getWorkspaceFolder(f);
                            return Boolean(folder && ResourceIdentity.areEqual(folder.uri, e.folder!.uri));
                        });
                        Promise.all(folderFiles.map(f => this.updateFile(f))).catch(() => {
                            // ignore errors
                        });
                    });
                } else {
                    this.clear();
                    this.ensureInitialized();
                }
            }
        });
    }

    public clear(): void {
        this.clearGeneration++;
        this.generation++;
        for (const pending of this.updateDebounce.values()) {
            clearTimeout(pending.timeout);
            pending.resolves.forEach(r => r());
        }
        this.updateDebounce.clear();
        this.fileGenerations.clear();
        this.cache.clear();
        this.customTypesByFile.clear();
        this.customTypesByScope.clear();
        this.customTypes.clear();
        this.customTypesSignature = '';
        this.prefixBuckets.clear();
        this.semanticBuckets = { given: [], when: [], then: [], step: [] };
        this.wildcardBucket = [];
        this.unsupportedDefinitions = [];
        this.state = 'uninitialized';
        this.initPromise = null;
    }

    public dispose(): void {
        this.disposed = true;
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = undefined;
        this.clear();
    }

    public ensureInitialized(token?: vscode.CancellationToken): Promise<void> {
        if (this.disposed || token?.isCancellationRequested) {
            return Promise.resolve();
        }
        if (this.state === 'initializing' || this.state === 'ready') {
            return this.initPromise!;
        }

        this.state = 'initializing';
        const initClearGen = this.clearGeneration;
        this.initPromise = (async () => {
            try {
                const stepFiles = await discoveryService.getStepFiles();
                if (this.disposed || token?.isCancellationRequested || this.clearGeneration !== initClearGen) {
                    if (this.clearGeneration === initClearGen) {
                        this.state = 'uninitialized';
                        this.initPromise = null;
                    }
                    return;
                }
                // Cold-start batch indexing: bypass the 300ms interactive typing debounce and
                // defer global index rebuild until all discovered files finish (O(N) instead of O(F²)).
                const CONCURRENCY = 12;
                for (let i = 0; i < stepFiles.length; i += CONCURRENCY) {
                    if (this.disposed || token?.isCancellationRequested || this.clearGeneration !== initClearGen) {
                        if (this.clearGeneration === initClearGen) {
                            this.state = 'uninitialized';
                            this.initPromise = null;
                        }
                        return;
                    }
                    const batch = stepFiles.slice(i, i + CONCURRENCY);
                    await Promise.all(
                        batch.map(file => this.indexFileImmediate(file, token, true))
                    );
                }

                if (this.disposed || token?.isCancellationRequested || this.clearGeneration !== initClearGen) {
                    if (this.clearGeneration === initClearGen) {
                        this.state = 'uninitialized';
                        this.initPromise = null;
                    }
                    return;
                }
                this.rebuildCustomTypes();
                if (this.customTypes.size > 0) {
                    this.recompileCustomTypedDefinitions();
                }
                this.rebuildIndexes();
                this.generation++;
                this.state = 'ready';
                logger.info(`Gherkin PowerTools: Symbol cache initialized with ${stepFiles.length} files.`);
                this.eventBus?.publish({ type: 'stepDefinitionsUpdated', uri: vscode.Uri.parse('file:///symbolCache/ready') });
            } catch (err) {
                if (this.disposed || token?.isCancellationRequested || this.clearGeneration !== initClearGen) {
                    if (this.clearGeneration === initClearGen) {
                        this.state = 'uninitialized';
                        this.initPromise = null;
                    }
                    return;
                }
                this.state = 'failed';
                logger.error('Error initializing symbol cache:', err);
                throw err;
            }
        })();

        return this.initPromise;
    }

    private async indexFileImmediate(
        uri: vscode.Uri,
        token?: vscode.CancellationToken,
        skipRebuildAndEmit: boolean = false
    ): Promise<void> {
        if (this.disposed || token?.isCancellationRequested) {
            return;
        }
        const uriString = this.getCanonicalUri(uri);
        const fileGen = this.bumpFileGeneration(uriString);
        const clearGen = this.clearGeneration;
        await this.processFile(uri, uriString, fileGen, clearGen, token, skipRebuildAndEmit);
    }

    private updateDebounce: Map<string, { timeout: NodeJS.Timeout, resolves: Array<() => void>, fileGen: number }> = new Map();

    public async updateFile(uri: vscode.Uri, token?: vscode.CancellationToken): Promise<void> {
        if (this.disposed || token?.isCancellationRequested) {
            return;
        }
        const uriString = this.getCanonicalUri(uri);
        const fileGen = this.bumpFileGeneration(uriString);
        const clearGen = this.clearGeneration;

        return new Promise<void>((resolve) => {
            const existing = this.updateDebounce.get(uriString);
            if (existing) {
                clearTimeout(existing.timeout);
                existing.resolves.push(resolve);
            }

            const resolves = existing ? existing.resolves : [resolve];

            const timeout = setTimeout(async () => {
                this.updateDebounce.delete(uriString);
                if (!this.isStaleWrite(uriString, fileGen, clearGen, token)) {
                    await this.processFile(uri, uriString, fileGen, clearGen, token);
                }
                resolves.forEach(r => r());
            }, 300);

            this.updateDebounce.set(uriString, { timeout, resolves, fileGen });
        });
    }

    private async processFile(
        uri: vscode.Uri,
        uriString: string = this.getCanonicalUri(uri),
        expectedFileGen: number = this.fileGenerations.get(uriString) ?? 0,
        expectedClearGen: number = this.clearGeneration,
        token?: vscode.CancellationToken,
        skipRebuildAndEmit: boolean = false
    ): Promise<void> {
        if (this.isStaleWrite(uriString, expectedFileGen, expectedClearGen, token)) {
            return;
        }
        try {
            let content = '';
            const openDoc = vscode.workspace.textDocuments.find(d => this.getCanonicalUri(d.uri) === uriString);
            if (openDoc) {
                content = openDoc.getText();
            } else {
                const rawBytes = await vscode.workspace.fs.readFile(uri);
                content = new TextDecoder('utf8').decode(rawBytes);
            }
            if (this.isStaleWrite(uriString, expectedFileGen, expectedClearGen, token)) {
                return;
            }
            const lines = content.split(/\r?\n/);
            const definitions: StepDefinition[] = [];

            const fileCustomTypes = parsePythonCustomTypes(content);
            if (fileCustomTypes.length > 0) {
                this.customTypesByFile.set(uriString, fileCustomTypes);
            } else {
                this.customTypesByFile.delete(uriString);
            }
            const customTypesChanged = this.rebuildCustomTypes();

            const decorators = parsePythonDecorators(content);

            for (const dec of decorators) {
                const stepType = dec.type;
                const rawPattern = dec.argumentText;

                let matcherType: StepMatcherType = dec.matcherHint || 'parse';
                if (matcherType !== 'custom') {
                    if (dec.rawArg.includes('re.compile') || (!dec.matcherHint && rawPattern.includes('(?P<'))) {
                        matcherType = 're';
                    } else if (!dec.matcherHint && /\{[^}]*:[a-zA-Z0-9_]+[?*+]\}/.test(rawPattern)) {
                        matcherType = 'cfparse';
                    }
                }

                const decoratorRange = new vscode.Range(dec.startLine, dec.startCol, dec.endLine, dec.endCol);

                    let functionName: string | undefined;
                    let functionRange: vscode.Range | undefined;
                    let documentation: string | undefined;

                    for (let j = dec.endLine + 1; j < Math.min(dec.endLine + 15, lines.length); j++) {
                        const aheadLine = lines[j].trim();
                        if (!functionName && aheadLine.startsWith('def ')) {
                            const defMatch = aheadLine.match(/^def\s+([a-zA-Z0-9_]+)\s*\(/);
                            if (defMatch) {
                                functionName = defMatch[1];
                                const defStartLine = j;
                                const defStartCol = lines[j].indexOf('def ');

                                let currentLineIdx = j;
                                let functionSignature = aheadLine;
                                while (!functionSignature.endsWith(':') && currentLineIdx + 1 < lines.length) {
                                    currentLineIdx++;
                                    const nextLine = lines[currentLineIdx].trim();
                                    functionSignature += ' ' + nextLine;
                                }

                                functionRange = new vscode.Range(
                                    defStartLine, Math.max(0, defStartCol),
                                    currentLineIdx, lines[currentLineIdx].length
                                );

                                for (let k = currentLineIdx + 1; k < Math.min(currentLineIdx + 10, lines.length); k++) {
                                    const docLine = lines[k].trim();
                                    if (docLine.startsWith('"""') || docLine.startsWith("'''")) {
                                        const quote = docLine.substring(0, 3);
                                        let doc = docLine.substring(3);
                                        if (doc.endsWith(quote) && docLine.length > 3) {
                                            documentation = doc.slice(0, -3).trim();
                                            break;
                                        } else {
                                            let fullDoc = doc + '\n';
                                            for (let m = k + 1; m < lines.length; m++) {
                                                const mLine = lines[m];
                                                const mTrimmed = mLine.trim();
                                                if (mTrimmed.endsWith(quote)) {
                                                    fullDoc += mLine.substring(0, mLine.lastIndexOf(quote));
                                                    break;
                                                }
                                                fullDoc += mLine + '\n';
                                            }
                                            documentation = fullDoc.trim();
                                            break;
                                        }
                                    } else if (docLine !== '') {
                                        break;
                                    }
                                }
                            }
                            break;
                        }
                    }

                    const stepDef: StepDefinition = {
                        id: generateStepDefId(stepType, matcherType, rawPattern, uri, functionName),
                        type: stepType,
                        rawPattern,
                        matcherType,
                        customMatcherName: dec.customMatcherName,
                        evaluable: true,
                        decoratorRange,
                        functionRange,
                        functionName,
                        documentation,
                        uri,
                        isStringLiteral: dec.isStringLiteral,
                        isRawString: dec.isRawString,
                        isInterpolatedFString: dec.isInterpolatedFString,
                        reFlags: dec.reFlags
                    };
                    this.compileStepDefinition(stepDef);
                    if (!stepDef.evaluable && stepDef.unsupportedReason === 'dynamic_expression') {
                        logger.debug(`Skipping dynamic expression for step: ${rawPattern}.`);
                    }

                    definitions.push(stepDef);
            }

            if (this.isStaleWrite(uriString, expectedFileGen, expectedClearGen, token)) {
                return;
            }
            this.cache.set(uriString, definitions);
            if (!skipRebuildAndEmit) {
                if (customTypesChanged) {
                    this.recompileCustomTypedDefinitions();
                }
                this.rebuildIndexes();
                this.generation++;
                this.eventBus?.publish({ type: 'stepDefinitionsUpdated', uri });
            }
        } catch (err) {
            if (this.isStaleWrite(uriString, expectedFileGen, expectedClearGen, token)) {
                return;
            }
            logger.error(`Error updating cache for file ${uri.fsPath}:`, err);
            this.removeFile(uri);
        }
    }

    public removeFile(uri: vscode.Uri): void {
        const uriString = this.getCanonicalUri(uri);
        this.bumpFileGeneration(uriString);
        const existingTimeout = this.updateDebounce.get(uriString);
        if (existingTimeout) {
            clearTimeout(existingTimeout.timeout);
            existingTimeout.resolves.forEach(r => r());
            this.updateDebounce.delete(uriString);
        }
        const existed = this.cache.delete(uriString);
        const hadCustomTypes = this.customTypesByFile.delete(uriString);
        if (hadCustomTypes && this.rebuildCustomTypes()) {
            this.recompileCustomTypedDefinitions();
        }
        this.rebuildIndexes();
        this.generation++;
        if ((existed || hadCustomTypes) && !this.disposed) {
            this.eventBus?.publish({ type: 'stepDefinitionsUpdated', uri });
        }
    }

    /**
     * Removes all cached step definitions, custom types, and pending debounced updates
     * whose canonical URI matches or lies under `rootUri`.
     */
    public removeUnderRoot(rootUri: vscode.Uri, options?: { silent?: boolean }): boolean {
        const canonicalRoot = this.getCanonicalUri(rootUri);
        this.bumpFileGeneration(canonicalRoot);

        for (const [key, pending] of Array.from(this.updateDebounce.entries())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                clearTimeout(pending.timeout);
                pending.resolves.forEach(r => r());
                this.updateDebounce.delete(key);
                this.bumpFileGeneration(key);
            }
        }
        for (const key of Array.from(this.fileGenerations.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.bumpFileGeneration(key);
            }
        }

        let removedAny = false;
        let hadCustomTypes = false;
        for (const key of Array.from(this.cache.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.bumpFileGeneration(key);
                this.cache.delete(key);
                removedAny = true;
            }
        }
        for (const key of Array.from(this.customTypesByFile.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.bumpFileGeneration(key);
                this.customTypesByFile.delete(key);
                hadCustomTypes = true;
            }
        }

        if (removedAny || hadCustomTypes) {
            if (hadCustomTypes && this.rebuildCustomTypes()) {
                this.recompileCustomTypedDefinitions();
            }
            this.rebuildIndexes();
            this.generation++;
            if (!options?.silent && !this.disposed) {
                this.eventBus?.publish({ type: 'stepDefinitionsUpdated', uri: rootUri });
            }
        }
        return removedAny || hadCustomTypes;
    }

    /**
     * Atomically replaces old step file/directory subtrees with newly renamed/moved step URIs,
     * rebuilding custom types and global lookup indexes once so consumers never observe a
     * transient duplicate-ambiguous or missing-definition state.
     */
    public async applyFileRenames(
        oldRoots: ReadonlyArray<vscode.Uri>,
        newStepUris: ReadonlyArray<vscode.Uri>,
        options?: { silent?: boolean; token?: vscode.CancellationToken }
    ): Promise<boolean> {
        if (this.disposed || options?.token?.isCancellationRequested) {
            return false;
        }

        let mutated = false;
        for (const oldRoot of oldRoots) {
            if (this.removeUnderRoot(oldRoot, { silent: true })) {
                mutated = true;
            }
        }

        for (const newUri of newStepUris) {
            if (this.disposed || options?.token?.isCancellationRequested) {
                break;
            }
            const uriString = this.getCanonicalUri(newUri);
            const existing = this.updateDebounce.get(uriString);
            if (existing) {
                clearTimeout(existing.timeout);
                existing.resolves.forEach(r => r());
                this.updateDebounce.delete(uriString);
            }
            await this.indexFileImmediate(newUri, options?.token, true);
            mutated = true;
        }

        if (mutated && !this.disposed) {
            const customTypesChanged = this.rebuildCustomTypes();
            if (customTypesChanged || this.customTypes.size > 0) {
                this.recompileCustomTypedDefinitions();
            }
            this.rebuildIndexes();
            this.generation++;
            if (!options?.silent) {
                const emitUri = newStepUris[0] ?? oldRoots[0] ?? vscode.Uri.parse('file:///symbolCache/rename');
                this.eventBus?.publish({ type: 'stepDefinitionsUpdated', uri: emitUri });
            }
        }
        return mutated;
    }

    /**
     * Immediately indexes a step file (canceling any older pending debounced update).
     */
    public async indexFileImmediately(uri: vscode.Uri, token?: vscode.CancellationToken): Promise<void> {
        if (this.disposed || token?.isCancellationRequested) {
            return;
        }
        const uriString = this.getCanonicalUri(uri);
        const existing = this.updateDebounce.get(uriString);
        if (existing) {
            clearTimeout(existing.timeout);
            existing.resolves.forEach(r => r());
            this.updateDebounce.delete(uriString);
        }
        await this.indexFileImmediate(uri, token, false);
    }

    private rebuildIndexes(): void {
        this.prefixBuckets.clear();
        this.semanticBuckets = { given: [], when: [], then: [], step: [] };
        this.wildcardBucket = [];
        this.unsupportedDefinitions = [];

        for (const [_, definitions] of this.cache) {
            for (const def of definitions) {
                if (!def.evaluable) {
                    this.unsupportedDefinitions.push(def);
                }
                // Add to semantic buckets
                if (def.type === 'given' || def.type === 'when' || def.type === 'then' || def.type === 'step') {
                    this.semanticBuckets[def.type].push(def);
                }

                // Add to prefix bucket
                if (def.staticPrefix) {
                    let bucket = this.prefixBuckets.get(def.staticPrefix);
                    if (!bucket) {
                        bucket = [];
                        this.prefixBuckets.set(def.staticPrefix, bucket);
                    }
                    bucket.push(def);
                } else {
                    this.wildcardBucket.push(def);
                }
            }
        }
    }

    public async getStepDefinitions(
        stepText: string,
        semanticType?: 'given' | 'when' | 'then' | 'step',
        scopeUri?: vscode.Uri
    ): Promise<StepDefinition[]> {
        await this.ensureInitialized();
        return this.matchStepDefinitionsSync(stepText, semanticType, scopeUri);
    }

    /**
     * Synchronous best-effort step lookup used by latency-sensitive Code Actions.
     * Returns an empty list if the cache has not finished initial indexing yet.
     */
    public getStepDefinitionsIfReady(
        stepText: string,
        semanticType?: 'given' | 'when' | 'then' | 'step',
        scopeUri?: vscode.Uri
    ): StepDefinition[] {
        if (this.state !== 'ready') {
            return [];
        }
        return this.matchStepDefinitionsSync(stepText, semanticType, scopeUri);
    }

    private matchStepDefinitionsSync(
        stepText: string,
        semanticType?: 'given' | 'when' | 'then' | 'step',
        scopeUri?: vscode.Uri
    ): StepDefinition[] {
        const matches: StepDefinition[] = [];

        let candidates: StepDefinition[] = [];

        const firstWordMatch = stepText.match(/^([a-zA-Z0-9_\-]+)/);
        const prefix = firstWordMatch && firstWordMatch[1].length > 0 ? firstWordMatch[1].toLowerCase() : undefined;

        if (prefix) {
            const bucket = this.prefixBuckets.get(prefix);
            if (bucket) {
                candidates = candidates.concat(bucket);
            }
        }
        candidates = candidates.concat(this.wildcardBucket);
        if (candidates.length === 0) {
            return matches;
        }

        const isAllowed = createWorkspaceScopePredicate(scopeUri);
        for (const def of candidates) {
            if (isAllowed && !isAllowed(def.uri)) {
                continue;
            }
            if (semanticType && semanticType !== 'step' && def.type !== 'step' && def.type !== semanticType) {
                continue;
            }
            if (def.evaluable && def.regex) {
                const matchResult = safeRegexTest(def.regex, stepText, {
                    requiredLiterals: def.requiredLiterals,
                    unboundedWildcardCount: def.unboundedWildcardCount,
                    caseInsensitive: def.regex.ignoreCase
                });
                if (matchResult.timedOut) {
                    def.evaluable = false;
                    def.regex = undefined;
                    def.unsupportedReason = 'runtime_timeout';
                    def.regexSafetyIssue = {
                        code: 'runtime_timeout',
                        message: 'Pattern matching exceeded the safe runtime budget and was disabled to keep the Extension Host responsive.'
                    };
                    def.compilationError = `Unsafe regular expression rejected (runtime_timeout): ${def.regexSafetyIssue.message}`;
                    if (!this.unsupportedDefinitions.includes(def)) {
                        this.unsupportedDefinitions.push(def);
                    }
                    logger.warn(`Disabled slow regex step definition in ${def.uri.fsPath}:${def.decoratorRange.start.line + 1} after runtime timeout: ${def.rawPattern}`);
                    continue;
                }
                if (matchResult.matched) {
                    matches.push(def);
                }
            }
        }
        matches.sort(compareStepDefinitions);
        return matches;
    }

    /**
     * Resolves a single concrete step text deterministically, distinguishing
     * `resolved`, `ambiguous`, `undefined`, and `unsupported` outcomes without
     * ever picking an arbitrary winner among overlapping definitions.
     */
    public async resolveStep(
        stepText: string,
        semanticType?: 'given' | 'when' | 'then' | 'step',
        scopeUri?: vscode.Uri
    ): Promise<StepResolutionResult> {
        const matches = await this.getStepDefinitions(stepText, semanticType, scopeUri);
        const unsupportedDefinitions = await this.getUnsupportedStepDefinitions(semanticType, scopeUri);

        if (matches.length > 1) {
            const uncertainCustomTypes = Array.from(
                new Set(matches.flatMap(m => m.opaqueCustomTypes || []))
            );
            return {
                status: 'ambiguous',
                matches,
                unsupportedDefinitions,
                uncertainCustomTypes
            };
        }

        if (matches.length === 1) {
            return {
                status: 'resolved',
                matches,
                unsupportedDefinitions,
                uncertainCustomTypes: matches[0].opaqueCustomTypes ? [...matches[0].opaqueCustomTypes] : []
            };
        }

        if (unsupportedDefinitions.length > 0) {
            return {
                status: 'unsupported',
                matches: [],
                unsupportedDefinitions,
                uncertainCustomTypes: []
            };
        }

        return {
            status: 'undefined',
            matches: [],
            unsupportedDefinitions: [],
            uncertainCustomTypes: []
        };
    }

    /**
     * Resolves a step across all deduplicated Scenario Outline `Examples` combinations
     * (falling back to matching `stepText` directly for non-outline steps or empty tables).
     */
    public async resolveOutlineStep(
        stepText: string,
        semanticType?: 'given' | 'when' | 'then' | 'step',
        scenario?: OutlineScenarioLike,
        options?: OutlineExpansionOptions,
        scopeUri?: vscode.Uri
    ): Promise<OutlineStepResolution<StepDefinition>> {
        await this.ensureInitialized();
        return resolveOutlineStepWithMatcher(
            stepText,
            semanticType,
            (rendered, sem) => this.getStepDefinitions(rendered, sem, scopeUri),
            scenario,
            options
        );
    }

    public async getAllStepDefinitions(
        semanticType?: 'given' | 'when' | 'then' | 'step',
        scopeUri?: vscode.Uri,
        token?: vscode.CancellationToken
    ): Promise<StepDefinition[]> {
        if (token?.isCancellationRequested) {
            return [];
        }
        await this.ensureInitialized(token);
        if (token?.isCancellationRequested) {
            return [];
        }
        const all = semanticType && semanticType !== 'step'
            ? [...this.semanticBuckets[semanticType], ...this.semanticBuckets.step]
            : [
                ...this.semanticBuckets.given,
                ...this.semanticBuckets.when,
                ...this.semanticBuckets.then,
                ...this.semanticBuckets.step
            ];
        const isAllowed = createWorkspaceScopePredicate(scopeUri);
        if (!isAllowed) {
            return all;
        }
        return all.filter(def => isAllowed(def.uri));
    }

    /**
     * Returns all indexed step definitions that could not be safely compiled or evaluated
     * (unsupported custom matchers, dynamic expressions, syntax errors, or ReDoS-rejected / timed-out patterns),
     * optionally scoped to a semantic keyword (`given` | `when` | `then` | `step`, always including `@step`)
     * and owning workspace folder (`scopeUri`).
     */
    public async getUnsupportedStepDefinitions(
        semanticType?: 'given' | 'when' | 'then' | 'step',
        scopeUri?: vscode.Uri
    ): Promise<StepDefinition[]> {
        if (this.state === 'ready') {
            if (this.unsupportedDefinitions.length === 0) {
                return [];
            }
            const isAllowed = createWorkspaceScopePredicate(scopeUri);
            const matches: StepDefinition[] = [];
            for (const def of this.unsupportedDefinitions) {
                if (def.evaluable) {
                    continue;
                }
                if (isAllowed && !isAllowed(def.uri)) {
                    continue;
                }
                if (semanticType && semanticType !== 'step' && def.type !== 'step' && def.type !== semanticType) {
                    continue;
                }
                matches.push(def);
            }
            return matches.sort(compareStepDefinitions);
        }
        const all = await this.getAllStepDefinitions(semanticType, scopeUri);
        return all.filter(def => !def.evaluable).sort(compareStepDefinitions);
    }
}


interface FileState {
    counts: Map<string, number>;
    status: 'current' | 'stale' | 'partial';
}

export class FeatureCache {
    private fileTagCounts: Map<string, FileState> = new Map();
    private globalTagCount: Map<string, number> = new Map();
    private updateDebounce: Map<string, { timeout: NodeJS.Timeout, resolves: Array<() => void>, fileGen: number }> = new Map();

    public state: CacheState = 'uninitialized';
    private initPromise: Promise<void> | null = null;
    private eventBus?: WorkspaceEventBus;
    private eventBusDisposable?: vscode.Disposable;
    private disposed = false;
    private generation = 0;
    private clearGeneration = 0;
    private fileGenerations: Map<string, number> = new Map();

    public getGeneration(): number {
        return this.generation;
    }

    public getFileGeneration(uri: vscode.Uri | string): number {
        return this.fileGenerations.get(this.getCanonicalUri(uri)) ?? 0;
    }

    private bumpFileGeneration(uriString: string): number {
        const next = (this.fileGenerations.get(uriString) ?? 0) + 1;
        this.fileGenerations.set(uriString, next);
        return next;
    }

    private isStaleWrite(
        uriString: string,
        expectedFileGen: number,
        expectedClearGen: number,
        token?: vscode.CancellationToken
    ): boolean {
        return (
            this.disposed ||
            Boolean(token?.isCancellationRequested) ||
            this.clearGeneration !== expectedClearGen ||
            this.fileGenerations.get(uriString) !== expectedFileGen
        );
    }

    private getCanonicalUri(uri: vscode.Uri | string): string {
        return ResourceIdentity.getCanonicalUriString(uri);
    }

    /**
     * Subscribes to the Workspace Event Bus to receive file system and editor changes.
     * This service relies on the Event Bus for lifecycle updates rather than direct API calls.
     */
    public setEventBus(eventBus: WorkspaceEventBus) {
        this.eventBus = eventBus;
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = this.eventBus.onEvent(e => {
            if (e.type === 'featureFileCreated' || e.type === 'featureFileChanged') {
                this.updateFile(e.uri);
            } else if (e.type === 'featureFileDeleted') {
                this.removeFile(e.uri);
            } else if (e.type === 'featureDiscoveryConfigChanged') {
                if (e.folder) {
                    const urisToRemove: vscode.Uri[] = [];
                    for (const uriString of this.fileTagCounts.keys()) {
                        const uri = vscode.Uri.parse(uriString);
                        const folder = vscode.workspace.getWorkspaceFolder(uri);
                        if (folder && ResourceIdentity.areEqual(folder.uri, e.folder.uri)) {
                            urisToRemove.push(uri);
                        }
                    }
                    for (const uri of urisToRemove) {
                        this.removeFile(uri);
                    }
                    // Re-discover files for this folder
                    featureDiscoveryService.getFeatureFiles().then(files => {
                        const folderFiles = files.filter(f => {
                            const folder = vscode.workspace.getWorkspaceFolder(f);
                            return Boolean(folder && ResourceIdentity.areEqual(folder.uri, e.folder!.uri));
                        });
                        Promise.all(folderFiles.map(f => this.updateFile(f))).catch(() => {
                            // ignore errors
                        });
                    });
                } else {
                    this.clear();
                    this.ensureInitialized();
                }
            }
        });
    }

    public ensureInitialized(token?: vscode.CancellationToken): Promise<void> {
        if (this.disposed || token?.isCancellationRequested) {
            return Promise.resolve();
        }
        if (this.state === 'ready' || this.state === 'initializing') {
            return this.initPromise!;
        }

        this.state = 'initializing';
        const initClearGen = this.clearGeneration;
        this.initPromise = (async () => {
            try {
                const featureFiles = await featureDiscoveryService.getFeatureFiles();
                // Cold-start batch indexing: bypass the 300ms interactive typing debounce
                const CONCURRENCY = 12;
                for (let i = 0; i < featureFiles.length; i += CONCURRENCY) {
                    if (this.disposed || token?.isCancellationRequested || this.clearGeneration !== initClearGen) {
                        if (this.clearGeneration === initClearGen) {
                            this.state = 'uninitialized';
                            this.initPromise = null;
                        }
                        return;
                    }
                    const batch = featureFiles.slice(i, i + CONCURRENCY);
                    await Promise.all(batch.map(file => this.indexFileImmediate(file, token)));
                }
                if (this.disposed || token?.isCancellationRequested || this.clearGeneration !== initClearGen) {
                    if (this.clearGeneration === initClearGen) {
                        this.state = 'uninitialized';
                        this.initPromise = null;
                    }
                    return;
                }
                this.state = 'ready';
                logger.info(`Gherkin PowerTools: Feature cache initialized with ${featureFiles.length} files.`);
            } catch (err) {
                if (this.disposed || token?.isCancellationRequested || this.clearGeneration !== initClearGen) {
                    if (this.clearGeneration === initClearGen) {
                        this.state = 'uninitialized';
                        this.initPromise = null;
                    }
                    return;
                }
                this.state = 'failed';
                logger.error('Error initializing feature cache:', err);
                throw err;
            }
        })();

        return this.initPromise;
    }

    private async indexFileImmediate(uri: vscode.Uri, token?: vscode.CancellationToken): Promise<void> {
        if (this.disposed || token?.isCancellationRequested) {
            return;
        }
        const uriString = this.getCanonicalUri(uri);
        const fileGen = this.bumpFileGeneration(uriString);
        const clearGen = this.clearGeneration;
        await this.processFile(uri, uriString, fileGen, clearGen, token);
    }

    public async updateFile(uri: vscode.Uri, token?: vscode.CancellationToken): Promise<void> {
        if (this.disposed || token?.isCancellationRequested) {
            return;
        }
        const uriString = this.getCanonicalUri(uri);
        const fileGen = this.bumpFileGeneration(uriString);
        const clearGen = this.clearGeneration;

        return new Promise<void>((resolve) => {
            const existing = this.updateDebounce.get(uriString);
            if (existing) {
                clearTimeout(existing.timeout);
                existing.resolves.push(resolve);
            }

            const resolves = existing ? existing.resolves : [resolve];

            const timeout = setTimeout(async () => {
                this.updateDebounce.delete(uriString);
                if (!this.isStaleWrite(uriString, fileGen, clearGen, token)) {
                    await this.processFile(uri, uriString, fileGen, clearGen, token);
                }
                resolves.forEach(r => r());
            }, 300);

            this.updateDebounce.set(uriString, { timeout, resolves, fileGen });
        });
    }

    private async processFile(
        uri: vscode.Uri,
        uriString: string = this.getCanonicalUri(uri),
        expectedFileGen: number = this.fileGenerations.get(uriString) ?? 0,
        expectedClearGen: number = this.clearGeneration,
        token?: vscode.CancellationToken
    ): Promise<void> {
        if (this.isStaleWrite(uriString, expectedFileGen, expectedClearGen, token)) {
            return;
        }
        let content: string;
        let docVersion = 0;
        try {
            // Prefer open document (matched by canonical URI)
            const doc = vscode.workspace.textDocuments.find(d => this.getCanonicalUri(d.uri) === uriString);
            if (doc) {
                content = doc.getText();
                docVersion = doc.version;
            } else {
                const bytes = await vscode.workspace.fs.readFile(uri);
                content = new TextDecoder('utf8').decode(bytes);
            }
            if (this.isStaleWrite(uriString, expectedFileGen, expectedClearGen, token)) {
                return;
            }
        } catch (err) {
            if (this.isStaleWrite(uriString, expectedFileGen, expectedClearGen, token)) {
                return;
            }
            logger.error(`Error reading feature file ${uri.toString()}:`, err);
            // File read failure (e.g. temporary unreachability for remote fs). Retain old state but mark stale.
            const existing = this.fileTagCounts.get(uriString);
            if (existing) {
                existing.status = 'stale';
            }
            return;
        }

        try {
            const { document: docAST, errors } = await astRepository.getAST({ uri, version: docVersion, getText: () => content });
            if (this.isStaleWrite(uriString, expectedFileGen, expectedClearGen, token)) {
                return;
            }
            const tagCounts = new Map<string, number>();

            const addTagCount = (tag: string, count: number) => {
                tagCounts.set(tag, (tagCounts.get(tag) || 0) + count);
            };

            const processTags = (tags: readonly Tag[] | undefined): string[] => {
                if (!tags) return [];
                return tags.map(t => t.name);
            };

            const traverse = (node: Scenario, inheritedTags: readonly string[]) => {
                const currentTags = processTags(node.tags);
                const allTags = mergeUniqueTags(inheritedTags, currentTags);

                // Check if the scenario has examples (Scenario Outline)
                if (node.examples && node.examples.length > 0) {
                    // Scenario Outline
                    for (const example of node.examples) {
                        const exampleTags = processTags(example.tags);
                        const combinedTags = mergeUniqueTags(allTags, exampleTags);
                        const rowCount = example.tableBody ? example.tableBody.length : 0;
                        if (rowCount > 0) {
                            for (const tag of combinedTags) { addTagCount(tag, rowCount); }
                        } else {
                            // Fallback: If the table is empty or malformed but the outline exists, count it as 1
                            for (const tag of combinedTags) { addTagCount(tag, 1); }
                        }
                    }
                } else {
                    // Standard Scenario (or Outline without examples)
                    for (const tag of allTags) { addTagCount(tag, 1); }
                }
            };

            if (docAST && docAST.feature) {
                const featureTags = processTags(docAST.feature.tags);
                if (docAST.feature.children) {
                    for (const child of docAST.feature.children) {
                        if (child.rule) {
                            const ruleTags = processTags(child.rule.tags);
                            const combinedRuleTags = mergeUniqueTags(featureTags, ruleTags);
                            if (child.rule.children) {
                                for (const rChild of child.rule.children) {
                                    if (rChild.scenario) traverse(rChild.scenario, combinedRuleTags);
                                }
                            }
                        } else if (child.scenario) {
                            traverse(child.scenario, featureTags);
                        }
                    }
                }
                const status = errors.length > 0 ? 'partial' : 'current';
                this.updateIncrementalTagCounts(uriString, tagCounts, status);
            } else {
                // Partial or unparsable AST, use fallback
                const fallbackCounts = this.fallbackParseTags(content);
                this.updateIncrementalTagCounts(uriString, fallbackCounts, 'partial');
            }
        } catch (err) {
            if (this.isStaleWrite(uriString, expectedFileGen, expectedClearGen, token)) {
                return;
            }
            logger.error(`Error parsing feature file ${uri.toString()}:`, err);
            const fallbackCounts = this.fallbackParseTags(content);
            this.updateIncrementalTagCounts(uriString, fallbackCounts, 'partial');
        }
    }

    private fallbackParseTags(content: string): Map<string, number> {
        const tagCounts = new Map<string, number>();
        const lines = content.split(/\r?\n/);
        const dialect = dialectService.detectDialect(content);

        const buildColonPrefixMatcher = (keywords: readonly string[]): ((trimmedLine: string) => boolean) => {
            const normalized = keywords
                .map(k => k.trim().toLowerCase())
                .filter(k => k.length > 0);
            return (trimmedLine: string) => {
                const lower = trimmedLine.toLowerCase();
                return normalized.some(k => lower.startsWith(`${k}:`));
            };
        };

        const isFeatureLine = buildColonPrefixMatcher(dialect.feature || ['Feature']);
        const isRuleLine = buildColonPrefixMatcher(dialect.rule || ['Rule']);
        const isScenarioLine = buildColonPrefixMatcher([
            ...(dialect.scenario || ['Scenario']),
            ...(dialect.scenarioOutline || ['Scenario Outline'])
        ]);
        const isExamplesLine = buildColonPrefixMatcher(dialect.examples || ['Examples']);

        let featureTags: string[] = [];
        let ruleTags: string[] = [];
        let currentTags: string[] = [];
        let currentScenarioTags: string[] = [];

        let isInsideExamples = false;
        let exampleHeaderSeen = false;
        let isFirstExamplesBlock = false;

        const addTags = (tags: string[], count: number) => {
            for (const tag of tags) {
                tagCounts.set(tag, (tagCounts.get(tag) || 0) + count);
            }
        };

        for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;

            if (trimmed.startsWith('@')) {
                const tagsOnLine = trimmed.split(/\s+/).filter(t => t.startsWith('@'));
                currentTags.push(...tagsOnLine);
            } else if (isFeatureLine(trimmed)) {
                featureTags = [...currentTags];
                currentTags = [];
                ruleTags = [];
                isInsideExamples = false;
            } else if (isRuleLine(trimmed)) {
                ruleTags = [...currentTags];
                currentTags = [];
                isInsideExamples = false;
            } else if (isScenarioLine(trimmed)) {
                isInsideExamples = false;
                isFirstExamplesBlock = true;
                const allTags = [...new Set([...featureTags, ...ruleTags, ...currentTags])];
                currentScenarioTags = allTags;
                addTags(currentScenarioTags, 1);
                currentTags = [];
            } else if (isExamplesLine(trimmed)) {
                isInsideExamples = true;
                exampleHeaderSeen = false;
                const examplesTags = [...new Set([...currentScenarioTags, ...currentTags])];
                currentScenarioTags = examplesTags;
                currentTags = [];
            } else if (isInsideExamples && trimmed.startsWith('|')) {
                if (!exampleHeaderSeen) {
                    exampleHeaderSeen = true;
                } else {
                    if (isFirstExamplesBlock) {
                        addTags(currentScenarioTags, -1);
                        isFirstExamplesBlock = false;
                    }
                    addTags(currentScenarioTags, 1);
                }
            } else {
                currentTags = [];
            }
        }

        for (const [tag, count] of tagCounts.entries()) {
            if (count <= 0) tagCounts.delete(tag);
        }
        return tagCounts;
    }

    private updateIncrementalTagCounts(uriString: string, newCounts: Map<string, number>, status: 'current' | 'stale' | 'partial') {
        const oldState = this.fileTagCounts.get(uriString);
        const oldCounts = oldState ? oldState.counts : new Map<string, number>();

        // Remove old counts
        for (const [tag, count] of oldCounts) {
            const currentGlobal = this.globalTagCount.get(tag) || 0;
            this.globalTagCount.set(tag, Math.max(0, currentGlobal - count));
        }

        // Add new counts
        for (const [tag, count] of newCounts) {
            const currentGlobal = this.globalTagCount.get(tag) || 0;
            this.globalTagCount.set(tag, currentGlobal + count);
        }

        this.fileTagCounts.set(uriString, { counts: newCounts, status });
        this.generation++;
    }

    public removeFile(uri: vscode.Uri): void {
        const uriString = this.getCanonicalUri(uri);
        this.bumpFileGeneration(uriString);
        const existingTimeout = this.updateDebounce.get(uriString);
        if (existingTimeout) {
            clearTimeout(existingTimeout.timeout);
            existingTimeout.resolves.forEach(r => r()); // resolve dangling promises
            this.updateDebounce.delete(uriString);
        }

        const oldState = this.fileTagCounts.get(uriString);
        if (oldState) {
            for (const [tag, count] of oldState.counts) {
                const currentGlobal = this.globalTagCount.get(tag) || 0;
                this.globalTagCount.set(tag, Math.max(0, currentGlobal - count));
            }
            this.fileTagCounts.delete(uriString);
            this.generation++;
        }
    }

    /**
     * Removes all cached feature tag counts and pending debounced updates whose canonical URI
     * matches or lies under `rootUri`.
     */
    public removeUnderRoot(rootUri: vscode.Uri): boolean {
        const canonicalRoot = this.getCanonicalUri(rootUri);
        this.bumpFileGeneration(canonicalRoot);

        for (const [key, pending] of Array.from(this.updateDebounce.entries())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                clearTimeout(pending.timeout);
                pending.resolves.forEach(r => r());
                this.updateDebounce.delete(key);
                this.bumpFileGeneration(key);
            }
        }
        for (const key of Array.from(this.fileGenerations.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.bumpFileGeneration(key);
            }
        }

        let removedAny = false;
        for (const key of Array.from(this.fileTagCounts.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                const oldState = this.fileTagCounts.get(key);
                if (oldState) {
                    for (const [tag, count] of oldState.counts) {
                        const currentGlobal = this.globalTagCount.get(tag) || 0;
                        this.globalTagCount.set(tag, Math.max(0, currentGlobal - count));
                    }
                }
                this.fileTagCounts.delete(key);
                removedAny = true;
            }
        }
        if (removedAny) {
            this.generation++;
        }
        return removedAny;
    }

    /**
     * Immediately indexes a feature file (canceling any older pending debounced update).
     */
    public async indexFileImmediately(uri: vscode.Uri, token?: vscode.CancellationToken): Promise<void> {
        if (this.disposed || token?.isCancellationRequested) {
            return;
        }
        const uriString = this.getCanonicalUri(uri);
        const existing = this.updateDebounce.get(uriString);
        if (existing) {
            clearTimeout(existing.timeout);
            existing.resolves.forEach(r => r());
            this.updateDebounce.delete(uriString);
        }
        await this.indexFileImmediate(uri, token);
    }

    /**
     * Removes tag counts under `oldRoots` and indexes all newly renamed/moved feature URIs.
     */
    public async applyFileRenames(
        oldRoots: ReadonlyArray<vscode.Uri>,
        newFeatureUris: ReadonlyArray<vscode.Uri>,
        token?: vscode.CancellationToken
    ): Promise<void> {
        if (this.disposed || token?.isCancellationRequested) {
            return;
        }
        for (const oldRoot of oldRoots) {
            this.removeUnderRoot(oldRoot);
        }
        for (const newUri of newFeatureUris) {
            if (this.disposed || token?.isCancellationRequested) {
                break;
            }
            await this.indexFileImmediately(newUri, token);
        }
    }

    public async getTagBlastRadius(tag: string, scopeUri?: vscode.Uri): Promise<number> {
        await this.ensureInitialized();
        const isAllowed = createWorkspaceScopePredicate(scopeUri);
        if (!isAllowed) {
            return this.globalTagCount.get(tag) || 0;
        }
        let total = 0;
        for (const [fileKey, state] of this.fileTagCounts.entries()) {
            const count = state.counts.get(tag);
            if (!count) { continue; }
            try {
                if (isAllowed(vscode.Uri.parse(fileKey))) {
                    total += count;
                }
            } catch {
                // Ignore malformed key
            }
        }
        return total;
    }

    /**
     * Returns all workspace tags with positive usage counts (`@tag` -> scenario/example count),
     * optionally scoped to the owning workspace folder of `scopeUri`.
     */
    public async getAllTagCounts(scopeUri?: vscode.Uri): Promise<Map<string, number>> {
        await this.ensureInitialized();
        const result = new Map<string, number>();
        const isAllowed = createWorkspaceScopePredicate(scopeUri);
        if (!isAllowed) {
            for (const [tag, count] of this.globalTagCount.entries()) {
                if (count > 0) {
                    result.set(tag, count);
                }
            }
            return result;
        }
        for (const [fileKey, state] of this.fileTagCounts.entries()) {
            try {
                if (!isAllowed(vscode.Uri.parse(fileKey))) {
                    continue;
                }
            } catch {
                continue;
            }
            for (const [tag, count] of state.counts.entries()) {
                if (count > 0) {
                    result.set(tag, (result.get(tag) || 0) + count);
                }
            }
        }
        return result;
    }

    public getFileState(uri: vscode.Uri): FileState | undefined {
        return this.fileTagCounts.get(this.getCanonicalUri(uri));
    }

    public async hasStaleOrPartialFilesForTag(tag: string, scopeUri?: vscode.Uri): Promise<boolean> {
        await this.ensureInitialized();
        const isAllowed = createWorkspaceScopePredicate(scopeUri);
        for (const [uriStr, state] of this.fileTagCounts.entries()) {
            if (isAllowed && !isAllowed(vscode.Uri.parse(uriStr))) {
                continue;
            }
            if ((state.status === 'stale' || state.status === 'partial') && state.counts.has(tag)) {
                return true;
            }
        }
        return false;
    }

    public clear(): void {
        this.clearGeneration++;
        this.generation++;
        for (const pending of this.updateDebounce.values()) {
            clearTimeout(pending.timeout);
            pending.resolves.forEach(r => r());
        }
        this.updateDebounce.clear();
        this.fileGenerations.clear();
        this.fileTagCounts.clear();
        this.globalTagCount.clear();
        this.state = 'uninitialized';
        this.initPromise = null;
    }

    public dispose(): void {
        this.disposed = true;
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = undefined;
        this.clear();
    }
}
