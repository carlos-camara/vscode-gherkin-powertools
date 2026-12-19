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
import { generateStepDefId } from './utils/stepIdentity';
import {
    compileSafeRegex,
    safeRegexTest,
    RegexSafetyIssue
} from './utils/safeRegex';
import {
    OutlineExpansionOptions,
    OutlineScenarioLike,
    OutlineStepResolution,
    resolveOutlineStepWithMatcher
} from './outlineInterpolation';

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
export interface StepParameterInfo {
    name: string;
    typeHint?: string;
    optional?: boolean;
}

/**
 * Compiles a Behave step pattern (`parse`, `cfparse`, or `re`) into a JS RegExp source string.
 * Supports typed `parse` specifiers (`:d`, `:f`, `:w`, `:S`, `:l`, `:Number`) and `cfparse`
 * cardinality suffixes (`?`, `+`, `*`) to minimize false-positive ambiguous step collisions.
 */
export function compileBehavePatternToRegex(rawPattern: string, matcherType: 'parse' | 'cfparse' | 're'): string {
    let regexPattern = rawPattern;
    if (matcherType === 're') {
        regexPattern = regexPattern.replace(/\(\?P<[^>]+>/g, '(');
    } else {
        // Escape regex special characters first, then decode escaped \{...\} placeholders
        regexPattern = regexPattern
            .replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&')
            .replace(/\\\{([^}]+)\\\}/g, (_match, rawInside: string) => {
                // Unescape any characters that were escaped inside the placeholder
                const inside = rawInside.replace(/\\(.)/g, '$1').trim();
                const colonIdx = inside.indexOf(':');
                let typeSpec = colonIdx !== -1 ? inside.slice(colonIdx + 1).trim() : '';
                let cardinality = '';

                if (matcherType === 'cfparse' || /[?*+]$/.test(typeSpec) || (colonIdx === -1 && /[?*+]$/.test(inside))) {
                    const target = colonIdx !== -1 ? typeSpec : inside;
                    const cardMatch = target.match(/([?*+])$/);
                    if (cardMatch) {
                        cardinality = cardMatch[1];
                        if (colonIdx !== -1) {
                            typeSpec = typeSpec.slice(0, -1).trim();
                        }
                    }
                }

                // Strip alignment/width modifiers from parse specs (e.g. ':02d' -> 'd')
                const baseSpec = typeSpec.replace(/^[<>=^0-9.,_+-]*/, '');
                let atom = '.*';
                if (baseSpec === 'd' || baseSpec === 'n') {
                    atom = '[+-]?\\d+';
                } else if (baseSpec === 'Number') {
                    atom = '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)';
                } else if (baseSpec === 'f' || baseSpec === 'g' || baseSpec === 'e' || baseSpec === 'F') {
                    atom = '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?';
                } else if (baseSpec === 'w') {
                    atom = '\\w+';
                } else if (baseSpec === 'S') {
                    atom = '\\S+';
                } else if (baseSpec === 'l') {
                    atom = '[a-zA-Z]+';
                } else if (baseSpec === 'b') {
                    atom = '[01]+';
                } else if (baseSpec === 'x' || baseSpec === 'X') {
                    atom = '[0-9a-fA-F]+';
                }

                // Allow Scenario Outline <placeholder> tokens to match typed specifiers
                // statically while preserving strict concrete type validation.
                const typedAtom = atom === '.*' ? atom : `(?:<[^<>]+>|${atom})`;

                if (cardinality === '?') {
                    return atom === '.*' ? '.*?' : `(?:${typedAtom})?`;
                }
                if (cardinality === '+' && atom !== '.*') {
                    return `(?:${typedAtom}(?:\\s*,\\s*${typedAtom})*)`;
                }
                if (cardinality === '*' && atom !== '.*') {
                    return `(?:${typedAtom}(?:\\s*,\\s*${typedAtom})*)?`;
                }
                return typedAtom;
            });
    }

    // Prevent exponential backtracking
    return regexPattern.replace(/(?:\.\*)+/g, '.*');
}

/**
 * Extracts parameter names and optional type hints from a Behave step pattern.
 */
export function extractStepParameters(rawPattern: string, matcherType: 'parse' | 'cfparse' | 're'): StepParameterInfo[] {
    const params: StepParameterInfo[] = [];
    if (matcherType === 're') {
        const namedRegex = /\(\?P<([^>]+)>/g;
        let m: RegExpExecArray | null;
        while ((m = namedRegex.exec(rawPattern)) !== null) {
            params.push({ name: m[1] });
        }
        return params;
    }

    const parseRegex = /\{([^}]+)\}/g;
    let m: RegExpExecArray | null;
    while ((m = parseRegex.exec(rawPattern)) !== null) {
        const inside = m[1].trim();
        const colonIdx = inside.indexOf(':');
        const rawName = (colonIdx !== -1 ? inside.slice(0, colonIdx) : inside).trim();
        const rawType = colonIdx !== -1 ? inside.slice(colonIdx + 1).trim() : undefined;
        const optional = rawName.endsWith('?') || (rawType ? rawType.endsWith('?') : false);
        const name = rawName.replace(/[?*+]$/, '');
        const typeHint = rawType ? rawType.replace(/[?*+]$/, '') : undefined;
        if (name) {
            params.push({ name, typeHint: typeHint || undefined, optional });
        }
    }
    return params;
}

export interface StepDefinition {
    id: string;
    type: 'given' | 'when' | 'then' | 'step';
    rawPattern: string;
    matcherType: 'parse' | 'cfparse' | 're';
    regex?: RegExp;
    evaluable: boolean;
    compilationError?: string;
    regexSafetyIssue?: RegexSafetyIssue;
    unboundedWildcardCount?: number;
    requiredLiterals?: string[];
    decoratorRange: vscode.Range;
    functionRange?: vscode.Range;
    functionName?: string;
    documentation?: string;
    uri: vscode.Uri;
    staticPrefix?: string;
}

type CacheState = 'uninitialized' | 'initializing' | 'ready' | 'failed';

export class SymbolCache {
    // Map of file URI string to a list of step definitions in that file
    private cache: Map<string, StepDefinition[]> = new Map();
    // Global indexes for O(1)/fast lookups
    private prefixBuckets: Map<string, StepDefinition[]> = new Map();
    private semanticBuckets: Record<'given'|'when'|'then'|'step', StepDefinition[]> = { given: [], when: [], then: [], step: [] };
    private wildcardBucket: StepDefinition[] = [];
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
                        if (folder && folder.uri.toString() === e.folder.uri.toString()) {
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
                            return folder && folder.uri.toString() === e.folder!.uri.toString();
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
        this.prefixBuckets.clear();
        this.semanticBuckets = { given: [], when: [], then: [], step: [] };
        this.wildcardBucket = [];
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

            const decorators = parsePythonDecorators(content);

            for (const dec of decorators) {
                const stepType = dec.type;
                const rawPattern = dec.argumentText;

                let matcherType: 'parse' | 'cfparse' | 're' = dec.matcherHint || 'parse';
                if (dec.rawArg.includes('re.compile') || rawPattern.includes('(?P<')) {
                    matcherType = 're';
                } else if (!dec.matcherHint && /\{[^}]*:[a-zA-Z0-9_]+[?*+]\}/.test(rawPattern)) {
                    matcherType = 'cfparse';
                }

                const regexPattern = compileBehavePatternToRegex(rawPattern, matcherType);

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

                    let regex: RegExp | undefined;
                    let evaluable = true;
                    let compilationError: string | undefined;
                    let regexSafetyIssue: RegexSafetyIssue | undefined;
                    let unboundedWildcardCount = 0;
                    let requiredLiterals: string[] | undefined;

                    if (!dec.isStringLiteral) {
                        evaluable = false;
                        compilationError = 'Dynamic Python expression is not supported';
                        logger.debug(`Skipping dynamic expression for step: ${rawPattern}.`);
                    } else {
                        const compiled = compileSafeRegex(regexPattern, {
                            flags: 'i',
                            anchorFullMatch: true,
                            strictWildcards: matcherType === 're'
                        });
                        if (compiled.ok && compiled.regex) {
                            regex = compiled.regex;
                            unboundedWildcardCount = compiled.unboundedWildcardCount;
                            requiredLiterals = compiled.requiredLiterals;
                        } else {
                            evaluable = false;
                            regexSafetyIssue = compiled.issue;
                            const isSyntax = compiled.issue?.code === 'syntax_error';
                            compilationError = isSyntax
                                ? (compiled.issue?.message || 'Invalid regular expression')
                                : `Unsafe regular expression rejected (${compiled.issue?.code || 'unsafe'}): ${compiled.issue?.message || 'Potential catastrophic backtracking'}`;
                            if (isSyntax) {
                                logger.debug(`Skipping regex compilation for step: ${rawPattern}. Error: ${compilationError}`);
                            } else {
                                logger.warn(`Rejected unsafe regex pattern in ${uri.fsPath}:${dec.startLine + 1} (${compiled.issue?.code}): ${rawPattern}`);
                            }
                        }
                    }

                    let staticPrefix: string | undefined;
                    const firstWordMatch = rawPattern.match(/^([a-zA-Z0-9_\-]+)/);
                    if (firstWordMatch && firstWordMatch[1].length > 0) {
                        staticPrefix = firstWordMatch[1].toLowerCase();
                    }

                    definitions.push({
                        id: generateStepDefId(stepType, matcherType, rawPattern, uri, functionName),
                        type: stepType,
                        rawPattern,
                        matcherType,
                        regex,
                        evaluable,
                        compilationError,
                        regexSafetyIssue,
                        unboundedWildcardCount,
                        requiredLiterals,
                        decoratorRange,
                        functionRange,
                        functionName,
                        documentation,
                        uri,
                        staticPrefix
                    });
            }

            if (this.isStaleWrite(uriString, expectedFileGen, expectedClearGen, token)) {
                return;
            }
            this.cache.set(uriString, definitions);
            if (!skipRebuildAndEmit) {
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
        this.rebuildIndexes();
        this.generation++;
        if (existed && !this.disposed) {
            this.eventBus?.publish({ type: 'stepDefinitionsUpdated', uri });
        }
    }

    private rebuildIndexes(): void {
        this.prefixBuckets.clear();
        this.semanticBuckets = { given: [], when: [], then: [], step: [] };
        this.wildcardBucket = [];

        for (const [_, definitions] of this.cache) {
            for (const def of definitions) {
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

    public async getStepDefinitions(stepText: string, semanticType?: 'given' | 'when' | 'then' | 'step'): Promise<StepDefinition[]> {
        await this.ensureInitialized();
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

        for (const def of candidates) {
            if (semanticType && semanticType !== 'step' && def.type !== 'step' && def.type !== semanticType) {
                continue;
            }
            if (def.evaluable && def.regex) {
                const matchResult = safeRegexTest(def.regex, stepText, {
                    requiredLiterals: def.requiredLiterals,
                    unboundedWildcardCount: def.unboundedWildcardCount,
                    caseInsensitive: true
                });
                if (matchResult.timedOut) {
                    def.evaluable = false;
                    def.regex = undefined;
                    def.regexSafetyIssue = {
                        code: 'runtime_timeout',
                        message: 'Pattern matching exceeded the safe runtime budget and was disabled to keep the Extension Host responsive.'
                    };
                    def.compilationError = `Unsafe regular expression rejected (runtime_timeout): ${def.regexSafetyIssue.message}`;
                    logger.warn(`Disabled slow regex step definition in ${def.uri.fsPath}:${def.decoratorRange.start.line + 1} after runtime timeout: ${def.rawPattern}`);
                    continue;
                }
                if (matchResult.matched) {
                    matches.push(def);
                }
            }
        }
        return matches;
    }

    /**
     * Resolves a step across all deduplicated Scenario Outline `Examples` combinations
     * (falling back to matching `stepText` directly for non-outline steps or empty tables).
     */
    public async resolveOutlineStep(
        stepText: string,
        semanticType?: 'given' | 'when' | 'then' | 'step',
        scenario?: OutlineScenarioLike,
        options?: OutlineExpansionOptions
    ): Promise<OutlineStepResolution<StepDefinition>> {
        await this.ensureInitialized();
        return resolveOutlineStepWithMatcher(
            stepText,
            semanticType,
            (rendered, sem) => this.getStepDefinitions(rendered, sem),
            scenario,
            options
        );
    }

    public async getAllStepDefinitions(semanticType?: 'given' | 'when' | 'then' | 'step'): Promise<StepDefinition[]> {
        await this.ensureInitialized();
        if (semanticType && semanticType !== 'step') {
            return [...this.semanticBuckets[semanticType], ...this.semanticBuckets.step];
        }

        return [
            ...this.semanticBuckets.given,
            ...this.semanticBuckets.when,
            ...this.semanticBuckets.then,
            ...this.semanticBuckets.step
        ];
    }

    /**
     * Returns all indexed step definitions that could not be safely compiled or evaluated
     * (dynamic expressions, syntax errors, or ReDoS-rejected / timed-out patterns).
     */
    public async getUnsupportedStepDefinitions(): Promise<StepDefinition[]> {
        const all = await this.getAllStepDefinitions();
        return all.filter(def => !def.evaluable);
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
                        if (folder && folder.uri.toString() === e.folder.uri.toString()) {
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
                            return folder && folder.uri.toString() === e.folder!.uri.toString();
                        });
                        Promise.all(folderFiles.map(f => this.updateFile(f))).catch(() => {
                            // ignore errors
                        });
                    });
                } else {
                    this.fileTagCounts.clear();
                    this.globalTagCount.clear();
                    this.state = 'uninitialized';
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

            const traverse = (node: Scenario, inheritedTags: string[]) => {
                const currentTags = processTags(node.tags);
                const allTags = [...new Set([...inheritedTags, ...currentTags])];

                // Check if the scenario has examples (Scenario Outline)
                if (node.examples && node.examples.length > 0) {
                    // Scenario Outline
                    for (const example of node.examples) {
                        const exampleTags = processTags(example.tags);
                        const combinedTags = [...new Set([...allTags, ...exampleTags])];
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
                            const combinedRuleTags = [...new Set([...featureTags, ...ruleTags])];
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

    public async getTagBlastRadius(tag: string): Promise<number> {
        await this.ensureInitialized();
        return this.globalTagCount.get(tag) || 0;
    }

    /**
     * Returns all workspace tags with positive usage counts (`@tag` -> scenario/example count).
     */
    public async getAllTagCounts(): Promise<Map<string, number>> {
        await this.ensureInitialized();
        const result = new Map<string, number>();
        for (const [tag, count] of this.globalTagCount.entries()) {
            if (count > 0) {
                result.set(tag, count);
            }
        }
        return result;
    }

    public getFileState(uri: vscode.Uri): FileState | undefined {
        return this.fileTagCounts.get(this.getCanonicalUri(uri));
    }

    public async hasStaleOrPartialFilesForTag(tag: string): Promise<boolean> {
        await this.ensureInitialized();
        for (const state of this.fileTagCounts.values()) {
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
