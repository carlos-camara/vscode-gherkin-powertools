import * as vscode from 'vscode';
import { SymbolCache, resolveOutlineStepWithMatcher } from './cache';
import { dialectService } from './dialect';
import { astRepository } from './ast';
import type { Step } from '@cucumber/messages';
import { ConfigurationService } from './configuration';
import { WorkspaceEventBus } from './eventBus';
import { WorkspaceGraph } from './graph';
import { RuleDiagnostic, RULES_REGISTRY, diagnosticRegistry, getRuleSeverity, resolveRuleOverride } from './rules';
import { SuppressionEngine } from './suppressions';
import { ResourceIdentity } from './utils/resourceIdentity';
import { isPythonResourceUri } from './utils/sourceNavigation';
import { areInSameWorkspaceRoot, resolveWorkspaceRootForUri } from './utils/workspaceScope';
import { logger } from './logger';
import {
    buildFeatureUncertainStepMessage,
    describeUnsupportedMatcher
} from './unsupportedMatcherDiagnostics';
import { PytestBddEditorIntelligenceService } from './frameworks/pytestBddEditorService';

const COMMON_PROSE_WORDS = new Set([
    // English articles, prepositions, pronouns, conjunctions, and common prose plurals/nouns
    'the', 'an', 'in', 'as', 'so', 'at', 'on', 'to', 'of', 'or', 'if', 'is', 'it', 'we', 'be', 'by', 'no', 'for',
    'all', 'are', 'can', 'may', 'per', 'via', 'this', 'that', 'with', 'from', 'into', 'where', 'while', 'what',
    'they', 'give', 'gives', 'role', 'roles', 'fixture', 'fixtures', 'failure', 'failures', 'future', 'nature',
    'sample', 'samples', 'rules', 'features', 'scenarios', 'backgrounds', 'steps', 'users', 'system',
    // Spanish common prose words (excludes exact Gherkin keywords like 'y', 'e', 'dado', 'cuando', 'entonces', 'pero')
    'en', 'un', 'el', 'la', 'de', 'es', 'si', 'se', 'al', 'lo', 'su', 'ya', 'por', 'con', 'los', 'las', 'del',
    'una', 'para', 'como', 'esta', 'este', 'reglas',
    // French common prose words (excludes exact Gherkin keywords like 'et', 'soit', 'quand', 'alors', 'mais')
    'le', 'les', 'des', 'une', 'du', 'au', 'ou', 'ce', 'ne', 'dans', 'pour', 'avec', 'sur', 'par',
    // German common prose words (excludes exact Gherkin keywords like 'und', 'aber', 'wenn', 'dann')
    'da', 'zu', 'am', 'im', 'ab', 'er', 'sie', 'wir', 'der', 'die', 'das', 'ein', 'eine', 'den', 'dem', 'des',
    'mit', 'von', 'auf', 'aus', 'regeln'
]);

const PROSE_FOLLOWING_WORDS = new Set([
    'is', 'are', 'was', 'were', 'has', 'have', 'can', 'may', 'will', 'should', 'must', 'of', 'for', 'about',
    'on', 'in', 'to', 'with', 'details', 'information', 'notes', 'context', 'overview', 'usage', 'behavior',
    'behaviour', 'description', 'es', 'son', 'de', 'del', 'para', 'sobre', 'en', 'est', 'sont', 'pour', 'ist', 'sind', 'für'
]);

function startsWithWholeKeyword(normalizedTrimmed: string, kwLower: string): boolean {
    if (!kwLower) {
        return false;
    }
    if (kwLower.endsWith("'")) {
        return normalizedTrimmed.startsWith(kwLower);
    }
    if (!normalizedTrimmed.startsWith(kwLower)) {
        return false;
    }
    if (normalizedTrimmed.length === kwLower.length) {
        return true;
    }
    const nextChar = normalizedTrimmed[kwLower.length];
    return nextChar === ' ' || nextChar === '\t' || nextChar === ':';
}

function looksLikeNarrativeBlockProse(trimmed: string, kwLower: string): boolean {
    if (trimmed.length <= kwLower.length) {
        return false;
    }
    const remainder = trimmed.slice(kwLower.length).trim();
    if (!remainder || remainder.startsWith(':')) {
        return false;
    }
    if (/[.!?]$/.test(remainder)) {
        return true;
    }
    const nextWord = remainder.split(/\s+/)[0]?.toLowerCase() ?? '';
    return PROSE_FOLLOWING_WORDS.has(nextWord);
}

type InvalidationReason =
    | { type: 'documentOpened', document: vscode.TextDocument }
    | { type: 'documentChanged', document: vscode.TextDocument }
    | { type: 'configurationChanged', affectsLinter: boolean }
    | { type: 'stepDefinitionsUpdated', affectedFeatureUris?: vscode.Uri[] };

interface LinterMetrics {
    candidateDocs: number;
    lintedDocs: number;
    skippedDocs: number;
    elapsedTimeMs: number;
}
/**
 * Diagnostic Provider that acts as a realtime Linter for Gherkin files.
 * It uses the official @cucumber/gherkin AST parser to catch syntax errors instantly.
 */
export class GherkinLinter {
    private diagnosticCollection: vscode.DiagnosticCollection;
    private symbolCache: SymbolCache;
    private pendingRequests: Map<string, { timer?: NodeJS.Timeout, requestId: number }> = new Map();
    private latestRequestIdByUri: Map<string, number> = new Map();
    private latestVersionByUri: Map<string, number> = new Map();
    private activeCancellationByUri: Map<string, vscode.CancellationTokenSource> = new Map();
    private nextRequestId: number = 0;
    private globalGeneration: number = 0;
    private eventBus?: WorkspaceEventBus;
    private eventBusDisposable?: vscode.Disposable;
    private workspaceGraph?: WorkspaceGraph;
    private pytestBddEditor?: PytestBddEditorIntelligenceService;

    private invalidationQueue: Map<string, InvalidationReason> = new Map();
    private flushDebounceTimer?: NodeJS.Timeout;
    private isFlushing = false;
    private suppressionEnginesByRoot: Map<string, SuppressionEngine> = new Map();

    constructor(
        symbolCache: SymbolCache,
        private configService: ConfigurationService,
        pytestBddEditor?: PytestBddEditorIntelligenceService
    ) {
        this.diagnosticCollection = vscode.languages.createDiagnosticCollection('gherkin');
        this.symbolCache = symbolCache;
        this.pytestBddEditor = pytestBddEditor;
    }

    public setWorkspaceGraph(graph: WorkspaceGraph) {
        this.workspaceGraph = graph;
    }

    public setPytestBddEditor(editor: PytestBddEditorIntelligenceService) {
        this.pytestBddEditor = editor;
    }

    public setEventBus(eventBus: WorkspaceEventBus) {
        this.eventBus = eventBus;
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = this.eventBus.onEvent(e => {
            if (e.type === 'textDocumentOpened') {
                this.immediateInvalidation({ type: 'documentOpened', document: e.document });
            } else if (e.type === 'textDocumentChanged') {
                this.queueInvalidation({ type: 'documentChanged', document: e.event.document });
            } else if (e.type === 'featureFileDeleted') {
                this.clearUri(e.uri);
            } else if (e.type === 'filesCreated') {
                const hasPytestRelevantFile =
                    Boolean(this.pytestBddEditor) &&
                    e.files.some(u => {
                        const p = (u.path || u.fsPath || '').toLowerCase();
                        return (
                            p.endsWith('.py') ||
                            p.endsWith('/pyproject.toml') ||
                            p.endsWith('/pytest.ini') ||
                            p.endsWith('/.pytest.ini') ||
                            p.endsWith('/setup.cfg') ||
                            p.endsWith('/tox.ini')
                        );
                    });
                if (e.hasStepFiles || hasPytestRelevantFile) {
                    const affected = vscode.workspace.textDocuments.map(d => d.uri);
                    this.queueInvalidation({ type: 'stepDefinitionsUpdated', affectedFeatureUris: affected });
                }
            } else if (e.type === 'filesDeleted') {
                for (const uri of e.files) {
                    this.clearUnderRoot(uri);
                }
                const affected = vscode.workspace.textDocuments.map(d => d.uri);
                this.queueInvalidation({ type: 'stepDefinitionsUpdated', affectedFeatureUris: affected });
            } else if (e.type === 'filesRenamed') {
                for (const { oldUri, newUri } of e.files) {
                    this.clearUnderRoot(oldUri);
                    this.clearUnderRoot(newUri);
                }
                const affected = vscode.workspace.textDocuments.map(d => d.uri);
                this.queueInvalidation({ type: 'stepDefinitionsUpdated', affectedFeatureUris: affected });
            } else if (e.type === 'textDocumentClosed') {
                this.clearUri(e.document.uri);
            } else if (e.type === 'diagnosticsConfigChanged' || e.type === 'suppressionsChanged') {
                if (e.type === 'suppressionsChanged') {
                    this.suppressionEnginesByRoot.clear();
                }
                this.queueInvalidation({ type: 'configurationChanged', affectsLinter: true });
            } else if (e.type === 'stepDefinitionsUpdated' || e.type === 'stepFileDeleted' || e.type === 'pytestBddScopeInvalidated') {
                let affected: vscode.Uri[] | undefined = undefined;
                if (this.workspaceGraph) {
                    // Correctness-first: if definitions change, any unresolved step might now be resolved,
                    // and any resolved step might become ambiguous.
                    // For now, we consider all open feature files as candidates to be safe, but we let the queue batch it.
                    affected = vscode.workspace.textDocuments.map(d => d.uri);
                }
                this.queueInvalidation({ type: 'stepDefinitionsUpdated', affectedFeatureUris: affected });
            }
        });
    }

    private cancelInFlightForUri(canonicalUri: string): void {
        const active = this.activeCancellationByUri.get(canonicalUri);
        if (active) {
            this.activeCancellationByUri.delete(canonicalUri);
            active.cancel();
            active.dispose();
        }
    }

    private cancelAllInFlight(): void {
        for (const [key, cts] of Array.from(this.activeCancellationByUri.entries())) {
            this.activeCancellationByUri.delete(key);
            cts.cancel();
            cts.dispose();
        }
    }

    private bumpGlobalGeneration(): number {
        this.globalGeneration++;
        this.cancelAllInFlight();
        return this.globalGeneration;
    }

    private deleteDiagnosticsByCanonical(uri: vscode.Uri, canonicalUri: string): void {
        const urisToDelete: vscode.Uri[] = [];
        if (typeof this.diagnosticCollection.forEach === 'function') {
            try {
                this.diagnosticCollection.forEach(existingUri => {
                    if (ResourceIdentity.areEqual(existingUri, canonicalUri)) {
                        urisToDelete.push(existingUri);
                    }
                });
            } catch {
                // Fallback for minimal test mocks whose forEach is unimplemented
            }
        }
        for (const existingUri of urisToDelete) {
            this.diagnosticCollection.delete(existingUri);
        }
        this.diagnosticCollection.delete(uri);
        for (const key of Array.from(diagnosticRegistry.keys())) {
            if (ResourceIdentity.areEqual(key, canonicalUri)) {
                diagnosticRegistry.delete(key);
            }
        }
    }

    private queueInvalidation(reason: InvalidationReason) {
        if (this.disposed) {
            return;
        }
        if (reason.type === 'documentOpened' || reason.type === 'documentChanged') {
            if (reason.document.languageId !== 'feature' && reason.document.languageId !== 'gherkin') {
                // Re-lint open `.feature` documents in the same root when a Python buffer changes
                // (e.g. unsaved `pytest-bdd` edits or applying a `pytest-bdd` Quick Fix).
                if (
                    reason.type === 'documentChanged' &&
                    this.pytestBddEditor &&
                    isPythonResourceUri(reason.document.uri)
                ) {
                    const affected = vscode.workspace.textDocuments
                        .filter(
                            d =>
                                !d.isClosed &&
                                (d.languageId === 'feature' || d.languageId === 'gherkin') &&
                                areInSameWorkspaceRoot(d.uri, reason.document.uri)
                        )
                        .map(d => d.uri);
                    if (affected.length > 0) {
                        this.queueInvalidation({ type: 'stepDefinitionsUpdated', affectedFeatureUris: affected });
                    }
                }
                return;
            }
            const canonicalUri = ResourceIdentity.getCanonicalUriString(reason.document.uri);
            // Immediately supersede and cancel any slower in-flight analysis for this URI
            // so stale results cannot publish during the debounce window.
            this.cancelInFlightForUri(canonicalUri);
            this.latestRequestIdByUri.set(canonicalUri, ++this.nextRequestId);
            if (reason.type === 'documentOpened') {
                if (typeof reason.document.version === 'number') {
                    this.latestVersionByUri.set(canonicalUri, reason.document.version);
                } else {
                    this.latestVersionByUri.delete(canonicalUri);
                }
            } else if (typeof reason.document.version === 'number') {
                const prevVersion = this.latestVersionByUri.get(canonicalUri) ?? -Infinity;
                if (reason.document.version > prevVersion) {
                    this.latestVersionByUri.set(canonicalUri, reason.document.version);
                }
            }
            const config = this.configService.getConfiguration(reason.document.uri);
            if (!config.linter.enabled) {
                this.clear(reason.document);
                return;
            }
            this.invalidationQueue.set(canonicalUri, reason);
        } else if (reason.type === 'configurationChanged') {
            this.bumpGlobalGeneration();
            this.invalidationQueue.set(`config:global`, reason);
        } else if (reason.type === 'stepDefinitionsUpdated') {
            this.bumpGlobalGeneration();
            this.invalidationQueue.set('stepDefs', reason);
        }

        if (this.flushDebounceTimer) {
            clearTimeout(this.flushDebounceTimer);
        }
        this.flushDebounceTimer = setTimeout(() => {
            this.flushDebounceTimer = undefined;
            void this.flush();
        }, 250);
    }

    private immediateInvalidation(reason: InvalidationReason) {
        if (this.disposed) {
            return;
        }
        this.queueInvalidation(reason);
        if (this.flushDebounceTimer) {
            clearTimeout(this.flushDebounceTimer);
            this.flushDebounceTimer = undefined;
        }
        void this.flush();
    }

    private async flush(): Promise<LinterMetrics | undefined> {
        if (this.disposed || this.isFlushing || this.invalidationQueue.size === 0) return;
        this.isFlushing = true;
        const startTime = Date.now();
        let metrics: LinterMetrics;

        try {
            const reasons = Array.from(this.invalidationQueue.values());
            this.invalidationQueue.clear();

            let candidates = new Map<string, vscode.TextDocument>();
            let globalConfigChanged = false;
            let stepDefsChanged = false;

            for (const reason of reasons) {
                if (reason.type === 'documentOpened' || reason.type === 'documentChanged') {
                    candidates.set(ResourceIdentity.getCanonicalUriString(reason.document.uri), reason.document);
                } else if (reason.type === 'configurationChanged') {
                    globalConfigChanged = true;
                } else if (reason.type === 'stepDefinitionsUpdated') {
                    stepDefsChanged = true;
                }
            }

            if (globalConfigChanged || stepDefsChanged) {
                // Add all open feature documents as candidates
                vscode.workspace.textDocuments.forEach(doc => {
                    if (doc.languageId === 'feature' || doc.languageId === 'gherkin') {
                        candidates.set(ResourceIdentity.getCanonicalUriString(doc.uri), doc);
                    }
                });
            }

            metrics = {
                candidateDocs: candidates.size,
                lintedDocs: 0,
                skippedDocs: 0,
                elapsedTimeMs: 0
            };

            // Limit concurrency to 5
            const limit = 5;
            const activePromises = new Set<Promise<void>>();

            for (const doc of candidates.values()) {
                if (this.disposed) {
                    break;
                }
                if (doc.isClosed) {
                    metrics.skippedDocs++;
                    continue;
                }
                const config = this.configService.getConfiguration(doc.uri);
                if (!config.linter.enabled) {
                    this.clear(doc);
                    metrics.skippedDocs++;
                    continue;
                }

                const p = this.lint(doc, ++this.nextRequestId, doc.version).then(() => {
                    metrics.lintedDocs++;
                }).catch(err => {
                    metrics.skippedDocs++;
                    logger.error(`GherkinLinter: Error linting ${doc.uri.toString()}:`, err);
                }).finally(() => {
                    activePromises.delete(p);
                });
                activePromises.add(p);

                if (activePromises.size >= limit) {
                    await Promise.race(activePromises);
                }
            }

            await Promise.all(activePromises);
            metrics.elapsedTimeMs = Date.now() - startTime;
        } finally {
            this.isFlushing = false;
            // Drain any invalidations that arrived while this flush was running so the final state is never lost
            if (!this.disposed && this.invalidationQueue.size > 0 && !this.flushDebounceTimer) {
                void this.flush();
            }
        }

        // Output metrics for observability
        process.stdout.write(`\n--- LINTER FLUSH METRICS: candidates=${metrics.candidateDocs}, linted=${metrics.lintedDocs}, skipped=${metrics.skippedDocs}, time=${metrics.elapsedTimeMs}ms ---\n`);
        return metrics;
    }

    public scheduleLint(document: vscode.TextDocument) {
        this.queueInvalidation({ type: 'documentChanged', document });
    }

    public immediateLint(document: vscode.TextDocument) {
        this.immediateInvalidation({ type: 'documentChanged', document });
    }

    /**
     * Lints the document and applies diagnostics.
     * @param document The VS Code text document to lint.
     * @param requestId The execution request ID to track stale runs.
     * @param version The document version at the time of the request.
     * @param isExplicitCommand Whether invoked explicitly by a user command.
     * @param cancellationToken Optional external cancellation token.
     */
    public async lint(
        document: vscode.TextDocument,
        requestId: number = ++this.nextRequestId,
        version: number = document.version,
        isExplicitCommand: boolean = false,
        cancellationToken?: vscode.CancellationToken
    ) {
        if (this.disposed || document.isClosed || cancellationToken?.isCancellationRequested) {
            return;
        }
        if (document.languageId !== 'feature' && document.languageId !== 'gherkin') {
            return;
        }

        const canonicalUri = ResourceIdentity.getCanonicalUriString(document.uri);
        const prevLatest = this.latestRequestIdByUri.get(canonicalUri) ?? 0;
        if (requestId < prevLatest) {
            return;
        }
        if (typeof version === 'number') {
            const latestSeenVersion = this.latestVersionByUri.get(canonicalUri);
            if (latestSeenVersion !== undefined && version < latestSeenVersion) {
                return;
            }
        }

        const config = this.configService.getConfiguration(document.uri);
        if (!config.linter.enabled) {
            this.clear(document);
            if (isExplicitCommand) {
                vscode.window.showInformationMessage("Linter is currently DISABLED by configuration.");
            }
            return;
        }

        if (typeof document.version === 'number' && document.version !== version) {
            return;
        }

        this.latestRequestIdByUri.set(canonicalUri, requestId);
        if (typeof version === 'number') {
            this.latestVersionByUri.set(canonicalUri, version);
        }

        // Cancel any older in-flight lint execution for this URI
        this.cancelInFlightForUri(canonicalUri);
        const runCts = new vscode.CancellationTokenSource();
        this.activeCancellationByUri.set(canonicalUri, runCts);

        const startGlobalGen = this.globalGeneration;
        const startSymbolCacheGen = this.symbolCache.getGeneration();

        const isStale = (): boolean => {
            if (
                this.disposed ||
                document.isClosed ||
                runCts.token.isCancellationRequested ||
                cancellationToken?.isCancellationRequested ||
                document.version !== version ||
                this.globalGeneration !== startGlobalGen ||
                this.latestRequestIdByUri.get(canonicalUri) !== requestId
            ) {
                return true;
            }
            if (typeof version === 'number') {
                const latestSeenVersion = this.latestVersionByUri.get(canonicalUri);
                if (latestSeenVersion !== undefined && latestSeenVersion > version) {
                    return true;
                }
            }
            const pending = this.pendingRequests.get(document.uri.toString());
            if (pending && pending.requestId !== requestId) {
                return true;
            }
            return false;
        };

        try {
            if (isStale()) {
                return;
            }

            const dialect = dialectService.getDialect(document);
            const { document: gherkinDocument, errors } = await astRepository.getAST(document);

            if (isStale()) {
                return;
            }

        if (errors && errors.length > 0) {
            // Error handling below
        }

        const diagnostics: vscode.Diagnostic[] = [];
        const { allLines: docStringLines, bodyLines: docStringBodyLines } = this.collectDocStringLines(document);
        let hasFatalSyntaxError = false;

        for (const error of errors) {
            if (typeof error.line === 'number') {
                // AST locations are 1-indexed, VS Code positions are 0-indexed
                const lineIndex = Math.min(Math.max(0, error.line - 1), document.lineCount > 0 ? document.lineCount - 1 : 0);
                const lineText = document.lineCount > 0 ? document.lineAt(lineIndex).text : '';

                // Column from AST is 1-indexed. If not present or 0, default to first non-whitespace char.
                let startChar = error.column ? Math.max(0, error.column - 1) : 0;
                if (startChar === 0) {
                    const firstWordMatch = lineText.match(/\S+/);
                    startChar = firstWordMatch ? lineText.indexOf(firstWordMatch[0]) : 0;
                }

                    // Highlight the whole line to ensure the lightbulb is easily accessible
                    let endChar = lineText.length;

                    // Format the error message cleanly
                    let message = error.message;
                    let code = 'syntax-error';
                    let suggestedEdit = '';

                    const gotMatch = message.match(/got '(.*?)'/);
                    if (gotMatch) {
                        const gotText = gotMatch[1];

                        // Suppress cascading errors from broken AST state
                        const bKeywords = dialectService.getBlockKeywords(dialect).map(k => k.trim());
                        const sKeywords = dialectService.getStepKeywords(dialect).map(k => k.trim());
                        let isLocallyValid = false;

                        if (bKeywords.some(kw => gotText.startsWith(kw + ':'))) {
                            isLocallyValid = true;
                        } else if (sKeywords.some(kw => gotText.startsWith(kw + ' ') || gotText === kw)) {
                            isLocallyValid = true;
                        } else if (
                            gotText.trim().startsWith('|') ||
                            gotText.trim().startsWith('"""') ||
                            gotText.trim().startsWith("'''") ||
                            gotText.trim().startsWith('```') ||
                            gotText.trim().startsWith('@') ||
                            gotText.trim().startsWith('#')
                        ) {
                            isLocallyValid = true;
                        }

                        if (hasFatalSyntaxError && (isLocallyValid || docStringBodyLines.has(lineIndex))) {
                            continue;
                        }

                        const blockKeywords = dialectService.getBlockKeywords(dialect);
                        const startsWithBlockKeyword = [...blockKeywords]
                            .sort((a, b) => b.length - a.length)
                            .find(k => gotText.startsWith(k));

                        const hasColon = gotText.startsWith(startsWithBlockKeyword + ':') || gotText.startsWith(startsWithBlockKeyword + ' :');
                        if (startsWithBlockKeyword && !hasColon) {
                            code = 'missing-colon';
                            message = `Missing colon (':') after ${startsWithBlockKeyword}`;
                            suggestedEdit = ':';
                            // Point diagnostic exactly at the end of the keyword where colon is missing
                            startChar = startChar + startsWithBlockKeyword.length;
                            endChar = startChar;
                        } else if (startsWithBlockKeyword && hasColon) {
                            code = 'invalid-keyword';
                            const isExamplesAlias = dialect?.examples?.includes(startsWithBlockKeyword);
                            if (isExamplesAlias) {
                                const scenarioKeyword = dialect?.scenario?.[0] || 'Scenario';
                                message = `'${startsWithBlockKeyword}:' is not allowed in this context. Did you mean '${scenarioKeyword}:'?`;
                                suggestedEdit = scenarioKeyword + ':';
                                const firstNonWhitespace = lineText.search(/\S/);
                                startChar = firstNonWhitespace !== -1 ? firstNonWhitespace : 0;
                                endChar = startChar + startsWithBlockKeyword.length + 1; // Cover the colon too
                            } else {
                                message = `'${startsWithBlockKeyword}:' is structurally out of place here.`;
                                suggestedEdit = '';
                            }
                        } else {
                            const firstWord = gotText.split(/\s+/)[0];
                            const stepKeywords = dialectService.getStepKeywords(dialect);
                            const validKeywords = [...blockKeywords, ...stepKeywords];

                            let bestMatch = '';
                            let lowestDistance = 999;
                            const normalizedFirst = firstWord.toLowerCase();

                            let prefixMatch = '';

                            if (!COMMON_PROSE_WORDS.has(normalizedFirst)) {
                                for (const kw of validKeywords) {
                                    const normalizedKw = kw.toLowerCase();

                                    // Direct prefix match (e.g. 'whe' -> 'When', 'give' -> 'Given')
                                    if (normalizedFirst.length >= 3 && normalizedKw.startsWith(normalizedFirst)) {
                                        if (!prefixMatch || kw.length < prefixMatch.length) {
                                            prefixMatch = kw;
                                        }
                                    }

                                    // Typo match (e.g. 'Givn' -> 'Given')
                                    const dist = getLevenshteinDistance(normalizedFirst, normalizedKw);
                                    // Allow up to 2 typos for longer words, 1 typo for medium words, 0 for short words
                                    const threshold = normalizedKw.length <= 3 ? 0 : (normalizedKw.length <= 5 ? 1 : 2);
                                    if (dist < lowestDistance && dist <= threshold) {
                                        lowestDistance = dist;
                                        bestMatch = kw;
                                    } else if (dist === lowestDistance && dist <= threshold) {
                                        const currentLenDiff = Math.abs(normalizedFirst.length - bestMatch.length);
                                        const newLenDiff = Math.abs(normalizedFirst.length - normalizedKw.length);
                                        if (newLenDiff < currentLenDiff) {
                                            bestMatch = kw;
                                        }
                                    }
                                }
                            }

                            if (prefixMatch) {
                                bestMatch = prefixMatch;
                            }

                            if (bestMatch) {
                                code = 'invalid-keyword';

                                const isBlockKeyword = blockKeywords.includes(bestMatch);

                                if (isBlockKeyword) {
                                    const isExamplesAlias = dialect?.examples?.includes(bestMatch);
                                    if (isExamplesAlias) {
                                        let scenarioKeyword = dialect?.scenario?.[0] || 'Scenario';
                                        if (dialect?.scenario) {
                                            const similar = dialect.scenario.find((k: string) => 
                                                bestMatch.toLowerCase().startsWith(k.toLowerCase()) || 
                                                k.toLowerCase().startsWith(bestMatch.toLowerCase().replace(/s$/, ''))
                                            );
                                            if (similar) {
                                                scenarioKeyword = similar;
                                            } else {
                                                const notExample = dialect.scenario.find((k: string) => !['Example', 'Ejemplo'].includes(k));
                                                if (notExample) {
                                                    scenarioKeyword = notExample;
                                                }
                                            }
                                        }
                                        message = `'${bestMatch}:' is not allowed in this context. Did you mean '${scenarioKeyword}:'?`;
                                        suggestedEdit = scenarioKeyword + ':';
                                    } else {
                                        message = `Misspelled or incomplete block keyword: '${firstWord}'. Did you mean '${bestMatch}:'?`;
                                        suggestedEdit = bestMatch + ':';
                                    }
                                } else {
                                    message = `Misspelled or incomplete keyword: '${firstWord}'. Did you mean '${bestMatch.trim()}'?`;
                                    suggestedEdit = bestMatch.trim();
                                }
                                // Adjust endChar to cover only the misspelled word
                                endChar = startChar + firstWord.length;
                            } else {
                                if (message.includes('expected:')) {
                                    message = `Syntax Error\nInvalid Gherkin syntax. Expected a valid keyword in ${dialect.name} (${validKeywords.slice(0, 5).join(', ')}, etc.)`;
                                } else {
                                    message = `Syntax Error\n${message.replace(/^(\d+:\d+):\s*/, '')}`;
                                }
                            }
                        }
                    } else if (message.includes('inconsistent cell count')) {
                        code = 'table-inconsistency';
                        const tLine = document.lineAt(lineIndex).text.trim();
                        let lastUnescapedPipe = -1;
                        for (let p = 0; p < tLine.length; p++) {
                            if (tLine[p] === '\\') {
                                p++;
                                continue;
                            }
                            if (tLine[p] === '|') {
                                lastUnescapedPipe = p;
                            }
                        }
                        const afterLastPipe = lastUnescapedPipe >= 0 ? tLine.slice(lastUnescapedPipe + 1).trim() : '';
                        const hasClosingPipe =
                            lastUnescapedPipe > 0 && (afterLastPipe.length === 0 || afterLastPipe.startsWith('#'));
                        if (tLine.startsWith('|') && !hasClosingPipe) {
                            message = "Table row is missing a closing pipe ('|'). All rows must begin and end with a pipe.";
                        } else {
                            message = "Inconsistent table row: The number of cells (separated by '|') doesn't match the header. Check for missing or extra cells.";
                        }
                    } else {
                        if (message.includes('expected:')) {
                            const validKeywords = [...dialectService.getBlockKeywords(dialect), ...dialectService.getStepKeywords(dialect)];
                            message = `Invalid Gherkin syntax. Expected a valid keyword in ${dialect.name} (${validKeywords.slice(0, 5).join(', ')}, etc.)`;
                        } else {
                            message = message.replace(/^(\d+:\d+):\s*/, '');
                        }
                    }

                    let severity = vscode.DiagnosticSeverity.Error;
                    message = `❌ ${message}`;

                    // Ensure startChar and endChar are bounded properly
                    startChar = Math.max(0, Math.min(startChar, lineText.length));
                    endChar = Math.max(startChar, Math.min(endChar, lineText.length));
                    const range = new vscode.Range(lineIndex, startChar, lineIndex, endChar);

                    const diagnostic = new RuleDiagnostic(
                        range,
                        message,
                        severity,
                        code as any,
                        document.version,
                        suggestedEdit ? { replacementText: suggestedEdit } : undefined
                    );
                    diagnostic.source = 'Gherkin Parser';

                    diagnostics.push(diagnostic);

                    if (code !== 'table-inconsistency') {
                        hasFatalSyntaxError = true;
                    }
                }
            }


        // If parsed successfully, check for undefined steps and semantic issues
        if (gherkinDocument && gherkinDocument.feature) {
            const dialect = dialectService.getDialect(document);
            const allExpectedKeywords = Array.from(new Set([
                ...dialect.feature, ...dialect.background, ...dialect.rule, ...dialect.scenario, ...dialect.scenarioOutline,
                ...dialect.given, ...dialect.when, ...dialect.then, ...dialect.and, ...dialect.but, ...dialect.examples
            ].map(k => k.trim())));

            const blockKeywords = dialectService.getBlockKeywords(dialect);

            const pytestRouting = this.pytestBddEditor
                ? await this.pytestBddEditor.resolveRoutingForUri(document.uri, runCts.token)
                : undefined;
            if (isStale()) {
                return;
            }
            const handledStepsByPytestBdd = Boolean(
                pytestRouting &&
                (pytestRouting.decision === 'pytest-bdd' || pytestRouting.decision === 'ambiguous')
            );
            if (handledStepsByPytestBdd && this.pytestBddEditor && pytestRouting && pytestRouting.decision !== 'behave') {
                await this.pytestBddEditor.provideStepDiagnostics(
                    document,
                    gherkinDocument,
                    pytestRouting,
                    diagnostics,
                    isStale
                );
                if (isStale()) {
                    return;
                }
            }

            this.checkDescription(gherkinDocument.feature, diagnostics, document, allExpectedKeywords, blockKeywords, dialect, 'feature');
            if (gherkinDocument.feature.children) {
                for (const child of gherkinDocument.feature.children) {
                    if (isStale()) {
                        return;
                    }
                    if (child.rule) {
                        this.checkDescription(child.rule, diagnostics, document, allExpectedKeywords, blockKeywords, dialect, 'rule');
                        if (child.rule.children) {
                            for (const ruleChild of child.rule.children) {
                                if (isStale()) {
                                    return;
                                }
                                const ruleScenario = ruleChild.scenario || ruleChild.background;
                                if (ruleScenario) {
                                    if (!handledStepsByPytestBdd) {
                                        await this.checkSteps(ruleScenario.steps || [], diagnostics, document, ruleChild.scenario, isStale);
                                        if (isStale()) {
                                            return;
                                        }
                                    }
                                    this.checkScenarioExamples(ruleChild.scenario, diagnostics, document);
                                    this.checkDescription(ruleScenario, diagnostics, document, allExpectedKeywords, blockKeywords, dialect, 'scenario');
                                }
                            }
                        }
                    } else {
                        const scenario = child.scenario || child.background;
                        if (scenario) {
                            if (!handledStepsByPytestBdd) {
                                await this.checkSteps(scenario.steps || [], diagnostics, document, child.scenario, isStale);
                                if (isStale()) {
                                    return;
                                }
                            }
                            this.checkScenarioExamples(child.scenario, diagnostics, document);
                            this.checkDescription(scenario, diagnostics, document, allExpectedKeywords, blockKeywords, dialect, 'scenario');
                        }
                    }
                }
            }
        } else {
            // If the document failed to parse (e.g. because of a syntax error like 'Whe'),
            // the AST is null and we can't detect scenario-with-examples via AST.
            // Let's do a fallback text scan just for this specific semantic error.
            this.fallbackCheckScenarioExamples(document, diagnostics, dialect, docStringLines);
        }

        // Only run the document-wide fallback keyword scanner when parsing failed or produced errors;
        // for cleanly parsed documents, checkDescription already validates description lines with node context.
        if (!gherkinDocument?.feature || errors.length > 0) {
            this.fallbackCheckMisspelledKeywords(document, diagnostics, dialect, docStringLines);
        }

        // Before publishing, verify we are still the most recent request/generation/version
        // and the document has not been modified, closed, deleted, cancelled, or superseded.
        if (isStale()) {
            process.stdout.write(`\n--- LINTER ABORT: stale or cancelled analysis. doc=${document.uri.toString()} ---\n`);
            return;
        }

        // If SymbolCache changed while this lint pass was in flight, discard outdated step
        // diagnostics and schedule one converging re-check instead of flashing stale results.
        if (this.symbolCache.getGeneration() !== startSymbolCacheGen) {
            if (!this.disposed && !document.isClosed) {
                this.queueInvalidation({ type: 'documentChanged', document });
            }
            return;
        }

        const suppressionEngine = await this.getSuppressionEngineForUriAsync(document.uri);
        if (isStale()) {
            return;
        }
        let finalDiagnostics: vscode.Diagnostic[] = [];

        for (const d of diagnostics) {
            const ruleCode = d.code as string;

            // syntax-error is always an error, cannot be disabled or suppressed
            if (ruleCode === 'syntax-error') {
                finalDiagnostics.push(d);
                continue;
            }

            const rawRuleConfig = resolveRuleOverride(config.rules, ruleCode);
            const effectiveSeverity =
                getRuleSeverity(rawRuleConfig) ??
                RULES_REGISTRY[ruleCode]?.defaultSeverity;

            if (effectiveSeverity === 'off') {
                continue;
            }
            if (effectiveSeverity === 'warning') {
                d.severity = vscode.DiagnosticSeverity.Warning;
            } else if (effectiveSeverity === 'info') {
                d.severity = vscode.DiagnosticSeverity.Information;
            } else if (effectiveSeverity === 'hint') {
                d.severity = vscode.DiagnosticSeverity.Hint;
            } else if (effectiveSeverity === 'error') {
                d.severity = vscode.DiagnosticSeverity.Error;
            }

            if (suppressionEngine) {
                const payload = d instanceof RuleDiagnostic ? d.actionPayload : undefined;
                const scopeType = payload?.scopeType ?? (payload?.stepText ? 'step' : undefined);
                const scopeValue = payload?.scopeValue ?? payload?.stepText;
                if (suppressionEngine.isSuppressed(ruleCode, document.uri, scopeType, scopeValue)) {
                    continue;
                }
            }

            finalDiagnostics.push(d);
        }

        diagnosticRegistry.set(document.uri.toString(), finalDiagnostics as RuleDiagnostic[]);
        this.diagnosticCollection.set(document.uri, finalDiagnostics);
        } finally {
            if (this.activeCancellationByUri.get(canonicalUri) === runCts) {
                this.activeCancellationByUri.delete(canonicalUri);
            }
            runCts.dispose();
        }
    }

    private collectDocStringLines(document: vscode.TextDocument): { allLines: Set<number>; bodyLines: Set<number> } {
        const allLines = new Set<number>();
        const bodyLines = new Set<number>();
        let openDelimiter: '"""' | "'''" | '```' | null = null;

        for (let i = 0; i < document.lineCount; i++) {
            const trimmed = document.lineAt(i).text.trim();
            if (openDelimiter === null) {
                if (trimmed.startsWith('"""')) {
                    openDelimiter = '"""';
                    allLines.add(i);
                } else if (trimmed.startsWith('```')) {
                    openDelimiter = '```';
                    allLines.add(i);
                } else if (trimmed.startsWith("'''")) {
                    openDelimiter = "'''";
                    allLines.add(i);
                }
            } else if (trimmed === openDelimiter) {
                allLines.add(i);
                openDelimiter = null;
            } else {
                allLines.add(i);
                bodyLines.add(i);
            }
        }

        return { allLines, bodyLines };
    }

    private fallbackCheckScenarioExamples(document: vscode.TextDocument, diagnostics: vscode.Diagnostic[], dialect: any, docStringLines: Set<number>) {
        let currentScenarioLine = -1;
        let currentScenarioStartChar = -1;

        const scenarioKeywords = dialect.scenario.map((k: string) => k.trim());
        const scenarioOutlineKeywords = dialect.scenarioOutline.map((k: string) => k.trim());
        const examplesKeywords = dialect.examples.map((k: string) => k.trim());
        const otherBlockKeywords = [...dialect.feature, ...dialect.background, ...dialect.rule].map((k: string) => k.trim());

        for (let i = 0; i < document.lineCount; i++) {
            if (docStringLines.has(i)) continue;
            const line = document.lineAt(i).text;
            const trimmed = line.trim();

            if (trimmed.startsWith('#')) continue;

            // Check if line starts with any Scenario keyword + ':'
            const isScenario = scenarioKeywords.some((k: string) => trimmed.startsWith(k + ':'));
            const isScenarioOutline = scenarioOutlineKeywords.some((k: string) => trimmed.startsWith(k + ':'));
            const isExamples = examplesKeywords.some((k: string) => trimmed.startsWith(k + ':'));
            const isOtherBlock = otherBlockKeywords.some((k: string) => trimmed.startsWith(k + ':'));

            if (isScenario) {
                currentScenarioLine = i;
                const matchKeyword = scenarioKeywords.find((k: string) => trimmed.startsWith(k + ':')) || 'Scenario';
                currentScenarioStartChar = line.indexOf(matchKeyword + ':');
            } else if (isScenarioOutline) {
                currentScenarioLine = -1;
            } else if (isOtherBlock) {
                currentScenarioLine = -1;
            } else if (isExamples) {
                if (currentScenarioLine !== -1) {
                    const matchKeyword = scenarioKeywords.find((k: string) => document.lineAt(currentScenarioLine).text.trim().startsWith(k + ':')) || scenarioKeywords[0] || 'Scenario';
                    const examplesKeyword = examplesKeywords.find((k: string) => trimmed.startsWith(k + ':')) || examplesKeywords[0] || 'Examples';
                    const outlineKeyword = dialectService.getPrimaryBlockKeyword(dialect, 'scenarioOutline');

                    const range = new vscode.Range(
                        currentScenarioLine,
                        currentScenarioStartChar,
                        currentScenarioLine,
                        currentScenarioStartChar + matchKeyword.length
                    );
                    const diagnostic = new RuleDiagnostic(
                        range,
                        `A '${matchKeyword}' cannot have '${examplesKeyword}'. Use '${outlineKeyword}' instead.`,
                        vscode.DiagnosticSeverity.Error,
                        'scenario-with-examples',
                        document.version,
                        { replacementText: outlineKeyword }
                    );
                    diagnostic.source = 'Gherkin Semantic';
                    diagnostics.push(diagnostic);

                    currentScenarioLine = -1;
                }
            }
        }
    }

    private fallbackCheckMisspelledKeywords(document: vscode.TextDocument, diagnostics: vscode.Diagnostic[], dialect: any, docStringLines: Set<number>) {
        const rawStepKeywords = dialectService.getStepKeywords(dialect);
        const expectedKeywords = [...dialect.given, ...dialect.when, ...dialect.then, ...dialect.and, ...dialect.but, ...dialect.examples, ...dialect.scenario, ...dialect.scenarioOutline, ...dialect.background, ...dialect.feature, ...dialect.rule].map((k: string) => k.trim());
        const blockKeywords = dialectService.getBlockKeywords(dialect);

        for (let i = 0; i < document.lineCount; i++) {
            if (docStringLines.has(i)) continue;
            const line = document.lineAt(i).text;
            const trimmed = line.trim();
            if (!trimmed || trimmed.startsWith('#')) continue;

            if (trimmed.startsWith('|') || trimmed.startsWith('@')) continue;

            const firstWord = trimmed.split(/\s+/)[0];

            // Match single-word, multi-word (e.g. "Dado que ", "Gegeben sei ", "Esquema del escenario:"),
            // and elided/apostrophe keywords (e.g. French "Lorsqu'", "Et qu'") from the active dialect.
            const matchesBlockKeyword = blockKeywords.some(k => trimmed.startsWith(k + ':'));
            const matchesStepKeyword = rawStepKeywords.some(k => {
                if (k.endsWith("'") || k.endsWith(' ')) {
                    return trimmed.startsWith(k);
                }
                return trimmed === k || trimmed.startsWith(k + ' ');
            });

            // If it already exactly matches a valid keyword (with or without colon for blocks), it's either correct or will be flagged by syntax parser.
            if (matchesBlockKeyword || matchesStepKeyword || expectedKeywords.includes(firstWord) || expectedKeywords.some((k: string) => firstWord === k + ':')) {
                continue;
            }

            const normalizedFirst = firstWord.toLowerCase();
            const normalizedTrimmed = trimmed.toLowerCase();
            if (COMMON_PROSE_WORDS.has(normalizedFirst)) {
                continue;
            }

            let bestMatch = '';
            let lowestDistance = 999;

            const sortedKeywords = [...expectedKeywords].sort((a, b) => b.length - a.length);

            for (const kw of sortedKeywords) {
                if (startsWithWholeKeyword(normalizedTrimmed, kw.toLowerCase())) {
                    bestMatch = kw;
                    break;
                }
            }

            if (!bestMatch) {
                let prefixMatch = '';
                for (const kw of sortedKeywords) {
                    const normalizedKw = kw.toLowerCase();
                    if (normalizedFirst.length >= 3 && normalizedKw.startsWith(normalizedFirst)) {
                        if (!prefixMatch || kw.length < prefixMatch.length) {
                            prefixMatch = kw;
                        }
                    }
                    const dist = getLevenshteinDistance(normalizedFirst, normalizedKw);
                    const threshold = normalizedKw.length <= 3 ? 0 : (normalizedKw.length <= 5 ? 1 : 2);
                    if (dist < lowestDistance && dist <= threshold) {
                        lowestDistance = dist;
                        bestMatch = kw;
                    } else if (dist === lowestDistance && dist <= threshold) {
                        const currentLenDiff = Math.abs(normalizedFirst.length - bestMatch.length);
                        const newLenDiff = Math.abs(normalizedFirst.length - normalizedKw.length);
                        if (newLenDiff < currentLenDiff) {
                            bestMatch = kw;
                        }
                    }
                }

                if (prefixMatch) {
                    bestMatch = prefixMatch;
                }
            }

            if (bestMatch) {
                const firstNonWhitespace = line.search(/\S/);
                const startChar = firstNonWhitespace !== -1 ? firstNonWhitespace : 0;
                const isBlockKeyword = blockKeywords.includes(bestMatch);
                const isExactMatch = startsWithWholeKeyword(normalizedTrimmed, bestMatch.toLowerCase());
                const matchedLen = isExactMatch ? bestMatch.length : firstWord.length;
                const endChar = Math.min(line.length, startChar + matchedLen);
                const range = new vscode.Range(i, startChar, i, endChar);

                let code = 'invalid-keyword';
                let message = '';
                let suggestedEdit = '';

                if (isExactMatch || normalizedFirst === bestMatch.toLowerCase()) {
                    if (isBlockKeyword) {
                        const hasColon = normalizedTrimmed.startsWith(bestMatch.toLowerCase() + ':') || normalizedTrimmed.startsWith(bestMatch.toLowerCase() + ' :');
                        if (!hasColon) {
                            code = 'missing-colon';
                            message = `Missing colon (':') after ${bestMatch}`;
                            suggestedEdit = bestMatch + ':';
                        } else {
                            code = 'invalid-keyword';
                            const isExamplesAlias = dialect?.examples?.includes(bestMatch);
                            if (isExamplesAlias) {
                                let scenarioKeyword = dialect?.scenario?.[0] || 'Scenario';
                                if (dialect?.scenario) {
                                    const similar = dialect.scenario.find((k: string) => 
                                        bestMatch.toLowerCase().startsWith(k.toLowerCase()) || 
                                        k.toLowerCase().startsWith(bestMatch.toLowerCase().replace(/s$/, ''))
                                    );
                                    if (similar) {
                                        scenarioKeyword = similar;
                                    } else {
                                        const notExample = dialect.scenario.find((k: string) => !['Example', 'Ejemplo'].includes(k));
                                        if (notExample) {
                                            scenarioKeyword = notExample;
                                        }
                                    }
                                }
                                message = `'${bestMatch}:' is not allowed in this context. Did you mean '${scenarioKeyword}:'?`;
                                suggestedEdit = scenarioKeyword + ':';
                            } else {
                                message = `'${bestMatch}:' is structurally out of place here.`;
                                suggestedEdit = '';
                            }
                        }
                    } else {
                        message = `Incorrect casing: '${isExactMatch ? bestMatch.toLowerCase() : firstWord}'. Did you mean '${bestMatch}'?`;
                        suggestedEdit = bestMatch;
                    }
                } else {
                    if (isBlockKeyword) {
                        message = `Misspelled or incomplete block keyword: '${firstWord}'. Did you mean '${bestMatch}:'?`;
                        suggestedEdit = bestMatch + ':';
                    } else {
                        message = `Misspelled or incomplete keyword: '${firstWord}'. Did you mean '${bestMatch}'?`;
                        suggestedEdit = bestMatch;
                    }
                }

                // Check if the syntax error loop ALREADY added an error overlapping this exact range
                const alreadyHasError = diagnostics.some((d: vscode.Diagnostic) => d.range.intersection(range));
                if (!alreadyHasError) {
                    const diagnostic = new RuleDiagnostic(
                        range,
                        message,
                        vscode.DiagnosticSeverity.Error,
                        code as any,
                        document.version,
                        suggestedEdit ? { replacementText: suggestedEdit } : undefined
                    );
                    diagnostic.source = 'Gherkin Semantic';
                    diagnostics.push(diagnostic);
                }
            }
        }
    }

    private checkDescription(
        node: any,
        diagnostics: vscode.Diagnostic[],
        document: vscode.TextDocument,
        expectedKeywords: string[],
        blockKeywords: string[],
        dialect: any,
        nodeKind: 'feature' | 'rule' | 'scenario' = 'scenario'
    ) {
        if (!node || !node.description) return;

        const descLines = node.description.split('\n');
        // node.location.line is 1-indexed. The description usually starts on the next line (0-indexed).
        let currentLineIdx = node.location.line;

        for (const line of descLines) {
            const trimmed = line.trim();
            if (trimmed) {
                // Find the actual line in the document that matches this line
                while (currentLineIdx < document.lineCount) {
                    if (document.lineAt(currentLineIdx).text.includes(trimmed)) {
                        break;
                    }
                    currentLineIdx++;
                }

                if (currentLineIdx >= document.lineCount) {
                    break; // Failsafe
                }

                const firstWord = trimmed.split(/\s+/)[0];
                const normalizedFirst = firstWord.toLowerCase();
                const normalizedTrimmed = trimmed.toLowerCase();

                if (COMMON_PROSE_WORDS.has(normalizedFirst)) {
                    currentLineIdx++;
                    continue;
                }

                let bestMatch = '';
                let lowestDistance = 999;

                const candidateKeywords = (nodeKind === 'feature' || nodeKind === 'rule')
                    ? blockKeywords
                    : expectedKeywords;
                const sortedKeywords = [...candidateKeywords].sort((a, b) => b.length - a.length);

                for (const kw of sortedKeywords) {
                    if (startsWithWholeKeyword(normalizedTrimmed, kw.toLowerCase())) {
                        bestMatch = kw;
                        break;
                    }
                }

                if (!bestMatch) {
                    for (const kw of sortedKeywords) {
                        const normalizedKw = kw.toLowerCase();
                        const dist = getLevenshteinDistance(normalizedFirst, normalizedKw);
                        const threshold = normalizedKw.length <= 3 ? 0 : (normalizedKw.length <= 5 ? 1 : 2);
                        if (dist < lowestDistance && dist <= threshold) {
                            lowestDistance = dist;
                            bestMatch = kw;
                        } else if (dist === lowestDistance && dist <= threshold) {
                            const currentLenDiff = Math.abs(normalizedFirst.length - bestMatch.length);
                            const newLenDiff = Math.abs(normalizedFirst.length - normalizedKw.length);
                            if (newLenDiff < currentLenDiff) {
                                bestMatch = kw;
                            }
                        }
                    }
                }

                if (bestMatch) {
                    const documentLineText = document.lineAt(currentLineIdx).text;
                    const firstNonWhitespace = documentLineText.search(/\S/);
                    const isExactMatch = startsWithWholeKeyword(normalizedTrimmed, bestMatch.toLowerCase());
                    const isBlockKeyword = blockKeywords.includes(bestMatch);
                    let startChar = firstNonWhitespace !== -1 ? firstNonWhitespace : 0;
                    const matchedLen = isExactMatch ? bestMatch.length : firstWord.length;
                    let endChar = Math.min(documentLineText.length, startChar + matchedLen);

                    let code = 'invalid-keyword';
                    let message = `Misspelled or incomplete keyword: '${firstWord}'. Did you mean '${bestMatch}'?`;
                    let suggestedEdit = bestMatch;

                    if (
                        isBlockKeyword &&
                        (nodeKind === 'feature' || nodeKind === 'rule') &&
                        looksLikeNarrativeBlockProse(trimmed, bestMatch.toLowerCase())
                    ) {
                        currentLineIdx++;
                        continue;
                    }

                    if (isExactMatch || normalizedFirst === bestMatch.toLowerCase()) {
                        if (isBlockKeyword) {
                            const hasColon = normalizedTrimmed.startsWith(bestMatch.toLowerCase() + ':') || normalizedTrimmed.startsWith(bestMatch.toLowerCase() + ' :');
                            if (!hasColon) {
                                code = 'missing-colon';
                                message = `Missing colon (':') after ${bestMatch}`;
                                suggestedEdit = ':';
                                startChar = endChar;
                            } else {
                                code = 'invalid-keyword';
                                const isExamplesAlias = dialect?.examples?.includes(bestMatch);
                                if (isExamplesAlias) {
                                    let scenarioKeyword = dialect?.scenario?.[0] || 'Scenario';
                                    if (dialect?.scenario) {
                                        const similar = dialect.scenario.find((k: string) => 
                                            bestMatch.toLowerCase().startsWith(k.toLowerCase()) || 
                                            k.toLowerCase().startsWith(bestMatch.toLowerCase().replace(/s$/, ''))
                                        );
                                        if (similar) {
                                            scenarioKeyword = similar;
                                        } else {
                                            const notExample = dialect.scenario.find((k: string) => !['Example', 'Ejemplo'].includes(k));
                                            if (notExample) {
                                                scenarioKeyword = notExample;
                                            }
                                        }
                                    }
                                    message = `'${bestMatch}:' is not allowed in this context. Did you mean '${scenarioKeyword}:'?`;
                                    suggestedEdit = scenarioKeyword + ':';
                                    startChar = firstNonWhitespace !== -1 ? firstNonWhitespace : 0;
                                    endChar = startChar + bestMatch.length + 1; // Cover the colon too
                                } else {
                                    message = `'${bestMatch}:' is structurally out of place here.`;
                                    suggestedEdit = '';
                                }
                            }
                        } else {
                            if (isExactMatch && trimmed.startsWith(bestMatch)) {
                                currentLineIdx++;
                                continue;
                            } else {
                                code = 'invalid-keyword';
                                message = `Incorrect casing: '${isExactMatch ? bestMatch.toLowerCase() : firstWord}'. Did you mean '${bestMatch}'?`;
                                suggestedEdit = bestMatch;
                            }
                        }
                    } else {
                        // Typo or prefix
                        if (isBlockKeyword) {
                            // Since it's in the description and a block keyword, it's missing a colon too!
                            code = 'invalid-keyword';
                            message = `Misspelled or incomplete block keyword: '${firstWord}'. Did you mean '${bestMatch}:'?`;
                            suggestedEdit = bestMatch + ':';
                        } else {
                            code = 'invalid-keyword';
                            message = `Misspelled or incomplete step keyword: '${firstWord}'. Did you mean '${bestMatch}'?`;
                            suggestedEdit = bestMatch;
                        }
                    }

                    const range = new vscode.Range(currentLineIdx, startChar, currentLineIdx, endChar);
                    const diagnostic = new RuleDiagnostic(
                        range,
                        message,
                        vscode.DiagnosticSeverity.Error,
                        code as any,
                        document.version,
                        suggestedEdit ? { replacementText: suggestedEdit } : undefined
                    );
                    diagnostic.source = 'Gherkin Semantic';
                    diagnostics.push(diagnostic);
                }
            }
            currentLineIdx++;
        }
    }

    private checkScenarioExamples(scenario: any, diagnostics: vscode.Diagnostic[], document: vscode.TextDocument) {
        const dialect = dialectService.getDialect(document);
        const scenarioKeywords = dialect.scenario.map(k => k.trim());
        const examplesKeywords = dialect.examples.map(k => k.trim());

        if (scenario && scenario.keyword && scenarioKeywords.includes(scenario.keyword.trim()) && scenario.examples && scenario.examples.length > 0) {
            const lineIndex = Math.max(0, scenario.location.line - 1);
            const startChar = Math.max(0, scenario.location.column - 1);
            const endChar = startChar + scenario.keyword.length;

            const matchKeyword = scenario.keyword.trim();
            const examplesKeyword = examplesKeywords[0] || 'Examples';
            const outlineKeyword = dialectService.getPrimaryBlockKeyword(dialect, 'scenarioOutline');

            const range = new vscode.Range(lineIndex, startChar, lineIndex, endChar);
            const diagnostic = new RuleDiagnostic(
                range,
                `A '${matchKeyword}' cannot have '${examplesKeyword}'. Use '${outlineKeyword}' instead.`,
                vscode.DiagnosticSeverity.Error,
                'scenario-with-examples',
                document.version,
                { replacementText: outlineKeyword }
            );
            diagnostic.source = 'Gherkin Semantic';
            diagnostics.push(diagnostic);
        }

        if (scenario && Array.isArray(scenario.examples) && scenario.examples.length > 0) {
            this.checkOutlineExampleColumns(scenario, diagnostics, document);
        }
    }

    private checkOutlineExampleColumns(scenario: any, diagnostics: vscode.Diagnostic[], document: vscode.TextDocument) {
        const examplesWithHeaders = (scenario.examples || []).filter(
            (ex: any) => ex?.tableHeader && Array.isArray(ex.tableHeader.cells) && ex.tableHeader.cells.length > 0
        );
        if (examplesWithHeaders.length === 0) {
            return;
        }

        interface ParsedExampleTable {
            name: string;
            headerLine: number;
            bodyLines: number[];
            headers: Set<string>;
            cells: Array<{ value: string; line: number; column: number }>;
        }

        const tables: ParsedExampleTable[] = examplesWithHeaders.map((ex: any, idx: number) => {
            const headerLine = Math.max(0, (ex.tableHeader.location?.line || 1) - 1);
            const bodyLines = (ex.tableBody || []).map((row: any) => Math.max(0, (row.location?.line || 1) - 1));
            const cells = (ex.tableHeader.cells || []).map((c: any) => ({
                value: String(c.value || '').trim(),
                line: Math.max(0, (c.location?.line || ex.tableHeader.location?.line || 1) - 1),
                column: Math.max(0, (c.location?.column || 1) - 1)
            }));
            const headers = new Set<string>(cells.map((c: { value: string }) => c.value).filter(Boolean));
            const rawName = (ex.name || '').trim();
            return {
                name: rawName || `Examples #${idx + 1}`,
                headerLine,
                bodyLines,
                headers,
                cells
            };
        });

        const placeholderUsages: Array<{ name: string; range: vscode.Range }> = [];
        const usedColumnNames = new Set<string>();

        const collectPlaceholdersFromLine = (text: string, lineIndex: number, searchFromCol: number) => {
            if (lineIndex < 0 || lineIndex >= document.lineCount) {
                return;
            }
            const fullLine = document.lineAt(lineIndex).text;
            let cursor = Math.max(0, searchFromCol);
            for (const match of this.extractOutlinePlaceholders(text, allHeaderNames)) {
                usedColumnNames.add(match.name);
                const foundCol = fullLine.indexOf(match.token, cursor);
                const startCol = foundCol !== -1 ? foundCol : Math.max(0, searchFromCol + match.index);
                const endCol = Math.min(fullLine.length, startCol + match.token.length);
                placeholderUsages.push({
                    name: match.name,
                    range: new vscode.Range(lineIndex, startCol, lineIndex, Math.max(startCol + 1, endCol))
                });
                cursor = endCol;
            }
        };

        // Collect all Examples header column names up front so non-placeholder angle-bracket
        // tokens (HTML/XML tags, emails, URLs) are ignored unless they match an actual column.
        const allHeaderNames = new Set<string>();
        for (const t of tables) {
            for (const h of t.headers) {
                allHeaderNames.add(h);
            }
        }

        // 1. Collect placeholders from Scenario Outline title
        if (scenario.name && scenario.location?.line) {
            const titleLine = Math.max(0, scenario.location.line - 1);
            const colonIdx = titleLine < document.lineCount ? document.lineAt(titleLine).text.indexOf(':') : -1;
            collectPlaceholdersFromLine(scenario.name, titleLine, colonIdx !== -1 ? colonIdx + 1 : 0);
        }

        // 2. Collect placeholders from steps, step DataTables, and check DocStrings for used columns

        for (const step of scenario.steps || []) {
            const stepLine = Math.max(0, (step.location?.line || 1) - 1);
            if (step.text) {
                const lineText = stepLine < document.lineCount ? document.lineAt(stepLine).text : '';
                const stepCol = Math.max(0, (step.location?.column || 1) - 1);
                const textIdx = lineText.indexOf(step.text, stepCol);
                collectPlaceholdersFromLine(step.text, stepLine, textIdx !== -1 ? textIdx : stepCol);
            }

            if (step.dataTable && Array.isArray(step.dataTable.rows)) {
                for (const row of step.dataTable.rows) {
                    const rowLine = Math.max(0, (row.location?.line || 1) - 1);
                    for (const cell of row.cells || []) {
                        if (cell.value) {
                            const cellCol = Math.max(0, (cell.location?.column || 1) - 1);
                            collectPlaceholdersFromLine(cell.value, rowLine, cellCol);
                        }
                    }
                }
            }

            // For DocStrings, count any `<headerName>` occurrence as used so XML/HTML tags do not trigger false missing errors
            if (step.docString && typeof step.docString.content === 'string') {
                for (const headerName of allHeaderNames) {
                    if (step.docString.content.includes(`<${headerName}>`)) {
                        usedColumnNames.add(headerName);
                    }
                }
            }
        }

        // 3. Flag placeholders missing from any Examples table in this outline
        for (const usage of placeholderUsages) {
            const missingTables = tables.filter(t => !t.headers.has(usage.name));
            if (missingTables.length > 0) {
                const message = tables.length === 1 || missingTables.length === tables.length
                    ? `Placeholder '<${usage.name}>' is missing a matching column in Examples.`
                    : `Placeholder '<${usage.name}>' is missing from Examples table(s): ${missingTables.map(t => t.name).join(', ')}.`;

                const diagnostic = new RuleDiagnostic(
                    usage.range,
                    message,
                    vscode.DiagnosticSeverity.Error,
                    'missing-example-column',
                    document.version,
                    {
                        columnName: usage.name,
                        exampleTables: missingTables.map(t => ({
                            headerLine: t.headerLine,
                            bodyLines: t.bodyLines
                        }))
                    }
                );
                diagnostic.source = 'Gherkin Semantic';
                diagnostics.push(diagnostic);
            }
        }

        // 4. Flag Examples columns that are never referenced in this outline
        for (const table of tables) {
            for (let colIdx = 0; colIdx < table.cells.length; colIdx++) {
                const cell = table.cells[colIdx];
                if (!cell.value || usedColumnNames.has(cell.value)) {
                    continue;
                }
                if (cell.line < 0 || cell.line >= document.lineCount) {
                    continue;
                }
                const headerText = document.lineAt(cell.line).text;
                const foundIdx = headerText.indexOf(cell.value, cell.column);
                const startCol = foundIdx !== -1 ? foundIdx : Math.min(cell.column, headerText.length);
                const endCol = Math.min(headerText.length, startCol + cell.value.length);
                const range = new vscode.Range(cell.line, startCol, cell.line, Math.max(startCol + 1, endCol));

                const diagnostic = new RuleDiagnostic(
                    range,
                    `Examples column '${cell.value}' is never used in this Scenario Outline.`,
                    vscode.DiagnosticSeverity.Warning,
                    'unused-example-column',
                    document.version,
                    {
                        columnName: cell.value,
                        columnIndex: colIdx,
                        totalColumns: table.cells.length,
                        exampleTables: [{
                            headerLine: table.headerLine,
                            bodyLines: table.bodyLines
                        }]
                    }
                );
                diagnostic.source = 'Gherkin Semantic';
                diagnostic.tags = [vscode.DiagnosticTag.Unnecessary];
                diagnostics.push(diagnostic);
            }
        }
    }

    /**
     * Extracts Gherkin Scenario Outline `<placeholder>` tokens in O(N) time without
     * using angle-bracket regular expressions (avoiding ReDoS and CodeQL HTML-filter false positives).
     */
    private extractOutlinePlaceholders(
        text: string,
        knownHeaderNames?: ReadonlySet<string>
    ): Array<{ token: string; name: string; index: number }> {
        const results: Array<{ token: string; name: string; index: number }> = [];
        for (let i = 0; i < text.length; i++) {
            if (text[i] !== '<') {
                continue;
            }
            let j = i + 1;
            while (j < text.length && text[j] !== '<' && text[j] !== '>') {
                j++;
            }
            if (j >= text.length) {
                break;
            }
            if (text[j] === '<') {
                i = j - 1;
                continue;
            }
            const inner = text.slice(i + 1, j);
            if (inner.length > 0 && !/\s/.test(inner[0]) && !/\s/.test(inner[inner.length - 1])) {
                const isKnownHeader = Boolean(knownHeaderNames?.has(inner));
                const looksLikeMarkupOrUri =
                    inner.startsWith('/') ||
                    inner.endsWith('/') ||
                    inner.includes('://') ||
                    inner.includes('=') ||
                    inner.includes(',') ||
                    inner.includes(';') ||
                    /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(inner);
                if (isKnownHeader || !looksLikeMarkupOrUri) {
                    results.push({ token: text.slice(i, j + 1), name: inner, index: i });
                }
            }
            i = j;
        }
        return results;
    }

    private async checkSteps(
        steps: readonly Step[],
        diagnostics: vscode.Diagnostic[],
        document: vscode.TextDocument,
        scenario?: any,
        isStale?: () => boolean
    ) {
        const cacheState = this.symbolCache.state;
        if (cacheState !== 'ready' && cacheState !== 'failed') {
            return;
        }
        const isCacheIncomplete = cacheState === 'failed';
        let currentContext: 'given' | 'when' | 'then' | 'step' = 'step';
        const dialect = dialectService.getDialect(document);

        for (const step of steps) {
            if (isStale?.()) {
                return;
            }
            const stepText = step.text.trim();
            const keyword = step.keyword ? step.keyword.trim() : '';

            currentContext = dialectService.resolveKeywordSemanticType(keyword, dialect, currentContext);
            const semanticType = currentContext;

            if (isCacheIncomplete) {
                const lineIndex = Math.max(0, step.location.line - 1);
                const lineText = document.lineAt(lineIndex).text;
                let startChar = step.location.column ? Math.max(0, step.location.column - 1) : 0;
                const textIndex = lineText.indexOf(stepText, startChar);
                if (textIndex !== -1) {
                    startChar = textIndex;
                }
                const endChar = startChar + stepText.length;
                const range = new vscode.Range(lineIndex, startChar, lineIndex, Math.max(startChar + 1, endChar));
                const diagnostic = new RuleDiagnostic(
                    range,
                    buildFeatureUncertainStepMessage({
                        stepText,
                        unsupportedDefs: [],
                        incompleteCacheAnalysis: true
                    }),
                    vscode.DiagnosticSeverity.Information,
                    'unsupported-step-matcher',
                    document.version
                );
                diagnostic.source = 'Gherkin Definition';
                diagnostics.push(diagnostic);
                continue;
            }

            const resolution = await resolveOutlineStepWithMatcher(
                stepText,
                semanticType,
                (rendered, sem) => this.symbolCache.getStepDefinitions(rendered, sem, document.uri),
                scenario
            );
            if (isStale?.()) {
                return;
            }

            const lineIndex = Math.max(0, step.location.line - 1);
            const lineText = document.lineAt(lineIndex).text;

            // Highlight just the step text (after the keyword)
            let startChar = step.location.column ? Math.max(0, step.location.column - 1) : 0;
            const textIndex = lineText.indexOf(stepText, startChar);
            if (textIndex !== -1) {
                startChar = textIndex;
            }
            const endChar = startChar + stepText.length;
            const range = new vscode.Range(lineIndex, startChar, lineIndex, Math.max(startChar + 1, endChar));

            const unsupportedInScope = typeof this.symbolCache.getUnsupportedStepDefinitions === 'function'
                ? await this.symbolCache.getUnsupportedStepDefinitions(semanticType, document.uri)
                : [];
            if (isStale?.()) {
                return;
            }

            const buildUnsupportedRelatedInfo = () =>
                unsupportedInScope.slice(0, 5).map(def => {
                    const diagnosis = describeUnsupportedMatcher(def);
                    return new vscode.DiagnosticRelatedInformation(
                        new vscode.Location(def.uri, def.decoratorRange),
                        `@${def.type} (${diagnosis.shortLabel}): ${diagnosis.explanation}`
                    );
                });

            if (resolution.rowOutcomes.length === 0) {
                const defs = resolution.uniqueDefinitions;
                if (defs.length === 0) {
                    let matchingOtherTypes: Array<'given' | 'when' | 'then'> = [];
                    if (semanticType !== 'step') {
                        const anyTypeDefs = await this.symbolCache.getStepDefinitions(stepText, 'step', document.uri);
                        if (isStale?.()) {
                            return;
                        }
                        matchingOtherTypes = Array.from(
                            new Set(
                                anyTypeDefs
                                    .map(d => d.type)
                                    .filter((t): t is 'given' | 'when' | 'then' => t !== 'step' && t !== semanticType)
                            )
                        );
                    }
                    if (unsupportedInScope.length > 0 || isCacheIncomplete) {
                        const diagnostic = new RuleDiagnostic(
                            range,
                            buildFeatureUncertainStepMessage({
                                stepText,
                                unsupportedDefs: unsupportedInScope,
                                matchingOtherTypes,
                                incompleteCacheAnalysis: isCacheIncomplete
                            }),
                            vscode.DiagnosticSeverity.Information,
                            'unsupported-step-matcher',
                            document.version
                        );
                        diagnostic.source = 'Gherkin Definition';
                        if (unsupportedInScope.length > 0) {
                            diagnostic.relatedInformation = buildUnsupportedRelatedInfo();
                        }
                        diagnostics.push(diagnostic);
                    } else {
                        const definedAs = matchingOtherTypes.map(t => `@${t}`).join(', ');
                        const message = matchingOtherTypes.length > 0
                            ? `⚠️ Undefined '${keyword}' step (defined as ${definedAs}): "${stepText}"`
                            : `⚠️ Undefined step: "${stepText}"`;
                        const diagnostic = new RuleDiagnostic(
                            range,
                            message,
                            vscode.DiagnosticSeverity.Warning,
                            'undefined-step',
                            document.version,
                            {
                                stepText,
                                stepKeyword: keyword,
                                ...(matchingOtherTypes.length > 0 ? { suggestedStepTypes: matchingOtherTypes } : {})
                            }
                        );
                        diagnostic.source = 'Gherkin Definition';
                        diagnostics.push(diagnostic);
                    }
                } else if (defs.length > 1) {
                    const patterns = defs.map(d => `'${d.rawPattern}'`).join(', ');
                    const diagnostic = new RuleDiagnostic(
                        range,
                        `⚠️ Ambiguous step: matches multiple definitions (${patterns})`,
                        vscode.DiagnosticSeverity.Warning,
                        'ambiguous-step',
                        document.version
                    );
                    diagnostic.source = 'Gherkin Definition';
                    diagnostics.push(diagnostic);
                }
                continue;
            }

            // Scenario Outline with expanded Examples rows: preserve row-level outcomes across all blocks
            const evaluatedCount = resolution.expansion.evaluatedRowCount;
            if (resolution.unresolvedRowCount > 0) {
                const firstUnresolved = resolution.rowOutcomes.find(o => o.status === 'unresolved');
                const sampleText = firstUnresolved?.renderedText ?? stepText;
                const sampleLine = firstUnresolved?.row.line;
                let matchingOtherTypes: Array<'given' | 'when' | 'then'> = [];
                if (semanticType !== 'step' && firstUnresolved) {
                    const anyTypeDefs = await this.symbolCache.getStepDefinitions(firstUnresolved.renderedText, 'step', document.uri);
                    if (isStale?.()) {
                        return;
                    }
                    matchingOtherTypes = Array.from(
                        new Set(
                            anyTypeDefs
                                .map(d => d.type)
                                .filter((t): t is 'given' | 'when' | 'then' => t !== 'step' && t !== semanticType)
                        )
                    );
                }
                const locationHint = sampleLine ? `line ${sampleLine}: ` : '';
                if (unsupportedInScope.length > 0 || isCacheIncomplete) {
                    const diagnostic = new RuleDiagnostic(
                        range,
                        buildFeatureUncertainStepMessage({
                            stepText,
                            unsupportedDefs: unsupportedInScope,
                            matchingOtherTypes,
                            incompleteCacheAnalysis: isCacheIncomplete,
                            outlineSummary: {
                                unresolvedRowCount: resolution.unresolvedRowCount,
                                evaluatedRowCount: evaluatedCount,
                                sampleText,
                                sampleLine
                            }
                        }),
                        vscode.DiagnosticSeverity.Information,
                        'unsupported-step-matcher',
                        document.version
                    );
                    diagnostic.source = 'Gherkin Definition';
                    if (unsupportedInScope.length > 0) {
                        diagnostic.relatedInformation = buildUnsupportedRelatedInfo();
                    }
                    diagnostics.push(diagnostic);
                } else {
                    const definedAs = matchingOtherTypes.map(t => `@${t}`).join(', ');
                    const rowSummary = resolution.unresolvedRowCount === evaluatedCount
                        ? `all ${evaluatedCount} Examples row${evaluatedCount === 1 ? '' : 's'} unresolved`
                        : `${resolution.unresolvedRowCount} of ${evaluatedCount} Examples rows unresolved`;
                    const message = matchingOtherTypes.length > 0
                        ? `⚠️ Undefined '${keyword}' step (defined as ${definedAs}) — ${rowSummary} (e.g. ${locationHint}"${sampleText}")`
                        : `⚠️ Undefined step — ${rowSummary} (e.g. ${locationHint}"${sampleText}")`;
                    const diagnostic = new RuleDiagnostic(
                        range,
                        message,
                        vscode.DiagnosticSeverity.Warning,
                        'undefined-step',
                        document.version,
                        {
                            stepText,
                            stepKeyword: keyword,
                            ...(matchingOtherTypes.length > 0 ? { suggestedStepTypes: matchingOtherTypes } : {})
                        }
                    );
                    diagnostic.source = 'Gherkin Definition';
                    diagnostics.push(diagnostic);
                }
            }

            if (resolution.ambiguousRowCount > 0) {
                const firstAmbiguous = resolution.rowOutcomes.find(o => o.status === 'ambiguous');
                const patterns = (firstAmbiguous?.definitions ?? []).map(d => `'${d.rawPattern}'`).join(', ');
                const sampleLine = firstAmbiguous?.row.line;
                const locationHint = sampleLine ? ` (e.g. line ${sampleLine}: "${firstAmbiguous?.renderedText}")` : '';
                const diagnostic = new RuleDiagnostic(
                    range,
                    `⚠️ Ambiguous step — ${resolution.ambiguousRowCount} of ${evaluatedCount} Examples rows match multiple definitions (${patterns})${locationHint}`,
                    vscode.DiagnosticSeverity.Warning,
                    'ambiguous-step',
                    document.version
                );
                diagnostic.source = 'Gherkin Definition';
                diagnostics.push(diagnostic);
            }

            if (resolution.expansion.isIncomplete) {
                const diagnostic = new RuleDiagnostic(
                    range,
                    `ℹ️ Outline step analysis bounded: evaluated ${resolution.expansion.evaluatedRowCount} of ${resolution.expansion.totalRowCount} Examples rows (${resolution.expansion.skippedRowCount} skipped).`,
                    vscode.DiagnosticSeverity.Information,
                    'incomplete-outline-analysis',
                    document.version
                );
                diagnostic.source = 'Gherkin Definition';
                diagnostics.push(diagnostic);
            }
        }
    }

    /**
     * Clears diagnostics for a specific document.
     */
    public clear(document: vscode.TextDocument) {
        if (this.disposed) {
            return;
        }
        const uriStr = document.uri.toString();
        const canonicalUri = ResourceIdentity.getCanonicalUriString(document.uri);
        this.cancelInFlightForUri(canonicalUri);
        this.invalidationQueue.delete(uriStr);
        this.invalidationQueue.delete(canonicalUri);
        const pending = this.pendingRequests.get(uriStr);
        if (pending?.timer) {
            clearTimeout(pending.timer);
        }
        this.pendingRequests.delete(uriStr);
        this.latestRequestIdByUri.set(canonicalUri, ++this.nextRequestId);
        this.latestVersionByUri.delete(canonicalUri);
        this.deleteDiagnosticsByCanonical(document.uri, canonicalUri);
    }

    public clearUri(uri: vscode.Uri) {
        if (this.disposed) {
            return;
        }
        const uriStr = uri.toString();
        const canonicalUri = ResourceIdentity.getCanonicalUriString(uri);
        this.cancelInFlightForUri(canonicalUri);
        this.latestRequestIdByUri.set(canonicalUri, ++this.nextRequestId);
        this.latestVersionByUri.delete(canonicalUri);
        this.invalidationQueue.delete(uriStr);
        this.invalidationQueue.delete(canonicalUri);
        for (const [key, pending] of Array.from(this.pendingRequests.entries())) {
            if (key === uriStr || ResourceIdentity.areEqual(key, canonicalUri)) {
                if (pending.timer) {
                    clearTimeout(pending.timer);
                }
                this.pendingRequests.delete(key);
            }
        }
        this.deleteDiagnosticsByCanonical(uri, canonicalUri);
    }

    /**
     * Clears diagnostics, pending requests, and invalidation queue entries for all URIs
     * matching or residing under `rootUri` (for directory renames/deletes and folder removal).
     */
    public clearUnderRoot(rootUri: vscode.Uri) {
        if (this.disposed) {
            return;
        }
        const canonicalRoot = ResourceIdentity.getCanonicalUriString(rootUri);
        for (const key of Array.from(this.activeCancellationByUri.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.cancelInFlightForUri(key);
            }
        }
        this.latestRequestIdByUri.set(canonicalRoot, ++this.nextRequestId);
        for (const key of Array.from(this.latestRequestIdByUri.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.latestRequestIdByUri.set(key, ++this.nextRequestId);
            }
        }
        for (const key of Array.from(this.latestVersionByUri.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.latestVersionByUri.delete(key);
            }
        }
        for (const key of Array.from(this.invalidationQueue.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.invalidationQueue.delete(key);
            }
        }
        for (const [key, pending] of Array.from(this.pendingRequests.entries())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                if (pending.timer) {
                    clearTimeout(pending.timer);
                }
                this.pendingRequests.delete(key);
            }
        }
        for (const key of Array.from(diagnosticRegistry.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                diagnosticRegistry.delete(key);
            }
        }
        for (const key of Array.from(this.suppressionEnginesByRoot.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                this.suppressionEnginesByRoot.delete(key);
            }
        }
        const urisToDelete: vscode.Uri[] = [];
        if (typeof this.diagnosticCollection.forEach === 'function') {
            try {
                this.diagnosticCollection.forEach(uri => {
                    if (ResourceIdentity.isUriUnderRoot(uri, canonicalRoot)) {
                        urisToDelete.push(uri);
                    }
                });
            } catch {
                // Fallback for minimal test mocks whose forEach is unimplemented
            }
        }
        for (const uri of urisToDelete) {
            this.diagnosticCollection.delete(uri);
        }
        this.diagnosticCollection.delete(rootUri);
    }

    private async getSuppressionEngineForUriAsync(uri: vscode.Uri): Promise<SuppressionEngine | undefined> {
        const rootUri = resolveWorkspaceRootForUri(uri);
        if (!rootUri || rootUri.scheme !== 'file') {
            return undefined;
        }
        const key = ResourceIdentity.getCanonicalUriString(rootUri);
        let engine = this.suppressionEnginesByRoot.get(key);
        if (!engine) {
            engine = new SuppressionEngine(rootUri.fsPath, { deferLoad: true });
            this.suppressionEnginesByRoot.set(key, engine);
            await engine.loadAsync();
        }
        return engine;
    }

    private disposed = false;

    /**
     * Idempotently disposes timers, event subscriptions, diagnostic registry entries,
     * and the VS Code DiagnosticCollection.
     */
    public dispose() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.bumpGlobalGeneration();
        if (this.flushDebounceTimer) {
            clearTimeout(this.flushDebounceTimer);
            this.flushDebounceTimer = undefined;
        }
        this.invalidationQueue.clear();
        for (const [_, pending] of this.pendingRequests) {
            if (pending.timer) {
                clearTimeout(pending.timer);
            }
        }
        this.pendingRequests.clear();
        this.latestRequestIdByUri.clear();
        this.latestVersionByUri.clear();
        this.suppressionEnginesByRoot.clear();
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = undefined;
        diagnosticRegistry.clear();
        this.diagnosticCollection.clear();
        this.diagnosticCollection.dispose();
    }
}

function getLevenshteinDistance(a: string, b: string): number {
    const matrix = [];
    for (let i = 0; i <= b.length; i++) { matrix[i] = [i]; }
    for (let j = 0; j <= a.length; j++) { matrix[0][j] = j; }
    for (let i = 1; i <= b.length; i++) {
        for (let j = 1; j <= a.length; j++) {
            if (b.charAt(i - 1) === a.charAt(j - 1)) {
                matrix[i][j] = matrix[i - 1][j - 1];
            } else {
                matrix[i][j] = Math.min(matrix[i - 1][j - 1] + 1, Math.min(matrix[i][j - 1] + 1, matrix[i - 1][j] + 1));
            }
        }
    }
    return matrix[b.length][a.length];
}
