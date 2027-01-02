import * as vscode from 'vscode';
import { SymbolCache, StepDefinition, FeatureCache, compareStepDefinitions } from './cache';
import { EnvironmentIndexService, EnvironmentSymbol } from './environmentIndex';
import { dialectService } from './dialect';
import type { Dialect } from '@cucumber/gherkin';
import { CompletionRankingService, RankingContext, RankingScore } from './completionRanking';
import { astRepository } from './ast';
import { unescapePythonStringLiteral } from './stepMatcher';
import { SourceLocationPresenter } from './utils/sourceLocationPresenter';
import { ResourceIdentity } from './utils/resourceIdentity';
import { SAFE_REGEX_LIMITS, safeRegexTest } from './utils/safeRegex';
import { PytestBddEditorIntelligenceService } from './frameworks/pytestBddEditorService';
import {
    buildSafeFencedCodeBlock,
    buildSafeInlineCodeSpan,
    createUntrustedMarkdownString,
    escapeMarkdownText
} from './webview/security';

function compareAscii(a: string, b: string): number {
    return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Builds a dialect-aware regex matching the leading step keyword and any trailing
 * spaces or tabs (supporting multi-word keywords such as `Dado que `, elided
 * apostrophe keywords such as `Lorsqu'`, `* `, and extra spacing).
 */
export function buildStepCompletionRegex(dialect: Dialect): RegExp {
    const stepKeywords = [...dialectService.getStepKeywords(dialect)];
    if (!stepKeywords.includes('* ')) {
        stepKeywords.push('* ');
    }
    stepKeywords.sort((a, b) => b.length - a.length);
    const patterns = stepKeywords.map(rawKw => {
        const endsWithSpace = /\s$/.test(rawKw);
        const trimmed = rawKw.trimEnd();
        const escaped = trimmed.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        if (endsWithSpace) {
            return `${escaped}[ \\t]+`;
        }
        return `${escaped}[ \\t]*`;
    });
    return new RegExp(`^([ \\t]*(?:${patterns.join('|')}))`);
}

/**
 * Converts a Behave `parse` / `cfparse` pattern into a safe VS Code `SnippetString`
 * and human-readable label, decoding escaped `{{` / `}}` literal braces and safely
 * escaping `$` / `\` in literal segments so inserted Gherkin text is never corrupted.
 */
export function buildParseSnippetAndLabel(effectivePattern: string): {
    snippet: vscode.SnippetString;
    label: string;
} {
    const snippet = new vscode.SnippetString();
    let label = '';
    let literalBuf = '';
    let counter = 1;

    const flushLiteral = () => {
        if (literalBuf.length > 0) {
            snippet.appendText(literalBuf);
            label += literalBuf;
            literalBuf = '';
        }
    };

    for (let i = 0; i < effectivePattern.length; i++) {
        const ch = effectivePattern[i];
        if (ch === '{') {
            if (effectivePattern[i + 1] === '{') {
                literalBuf += '{';
                i++;
                continue;
            }
            const closeIdx = effectivePattern.indexOf('}', i + 1);
            if (closeIdx !== -1) {
                const inside = effectivePattern.slice(i + 1, closeIdx);
                const colonIdx = inside.indexOf(':');
                const rawName = (colonIdx === -1 ? inside : inside.slice(0, colonIdx)).trim();
                const placeholderName = rawName.length > 0 ? rawName : `param${counter}`;
                flushLiteral();
                const displayToken = `<${placeholderName}>`;
                snippet.appendPlaceholder(displayToken, counter++);
                label += displayToken;
                i = closeIdx;
                continue;
            }
        } else if (ch === '}' && effectivePattern[i + 1] === '}') {
            literalBuf += '}';
            i++;
            continue;
        }
        literalBuf += ch;
    }

    flushLiteral();
    return { snippet, label };
}

function buildRegexSnippetFromSafe(safeSnippet: string): {
    snippet: vscode.SnippetString;
    label: string;
} {
    const snippet = new vscode.SnippetString();
    let label = '';
    const placeholderRe = /\$\{(\d+):([^}]+)\}/g;
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = placeholderRe.exec(safeSnippet)) !== null) {
        if (match.index > lastIndex) {
            const literal = safeSnippet.slice(lastIndex, match.index);
            snippet.appendText(literal);
            label += literal;
        }
        const tabstop = Number(match[1]);
        const displayToken = `<${match[2]}>`;
        snippet.appendPlaceholder(displayToken, tabstop);
        label += displayToken;
        lastIndex = placeholderRe.lastIndex;
    }

    if (lastIndex < safeSnippet.length) {
        const tail = safeSnippet.slice(lastIndex);
        snippet.appendText(tail);
        label += tail;
    }

    return { snippet, label };
}

interface CompletionContextSnapshot {
    version: number;
    tags: string[];
    featureStepTexts: string[];
}

export class CompletionContextCache implements vscode.Disposable {
    private static readonly MAX_ENTRIES = 10;
    private cache = new Map<string, CompletionContextSnapshot>();

    public get size(): number {
        return this.cache.size;
    }

    public async getSnapshot(document: vscode.TextDocument, stepRegex: RegExp): Promise<CompletionContextSnapshot> {
        const uriStr = ResourceIdentity.getCanonicalUriString(document.uri);
        const cached = this.cache.get(uriStr);

        if (cached && cached.version === document.version) {
            // Refresh LRU order
            this.cache.delete(uriStr);
            this.cache.set(uriStr, cached);
            return cached;
        }

        let gherkinDocument = null;
        try {
            const result = await astRepository.getAST(document);
            gherkinDocument = result.document;
        } catch (e) {
            // Ignored, will fallback to regex
        }

        const tags = new Set<string>();
        const featureStepTexts: string[] = [];

        if (gherkinDocument && gherkinDocument.feature) {
            const feature = gherkinDocument.feature;
            feature.tags?.forEach((t: any) => tags.add(t.name));

            for (const child of feature.children || []) {
                if (child.background?.steps) {
                    child.background.steps.forEach((s: any) => featureStepTexts.push(s.text.trim()));
                }
                if (child.scenario) {
                    child.scenario.tags?.forEach((t: any) => tags.add(t.name));
                    child.scenario.steps?.forEach((s: any) => featureStepTexts.push(s.text.trim()));
                }
                if (child.rule) {
                    child.rule.tags?.forEach((t: any) => tags.add(t.name));
                    child.rule.children?.forEach((rc: any) => {
                        if (rc.background?.steps) {
                            rc.background.steps.forEach((s: any) => featureStepTexts.push(s.text.trim()));
                        }
                        if (rc.scenario) {
                            rc.scenario.tags?.forEach((t: any) => tags.add(t.name));
                            rc.scenario.steps?.forEach((s: any) => featureStepTexts.push(s.text.trim()));
                        }
                    });
                }
            }
        } else {
            // Text Fallback: If AST failed severely, fallback to regex
            const currentText = document.getText();
            const matches = currentText.matchAll(/@[\w-]+/g);
            for (const m of matches) tags.add(m[0]);

            for (let i = 0; i < document.lineCount; i++) {
                const line = document.lineAt(i).text.trim();
                const stepMatch = line.match(stepRegex);
                if (stepMatch) {
                    featureStepTexts.push(line.substring(stepMatch[1].length).trim());
                }
            }
        }

        const snapshot: CompletionContextSnapshot = {
            version: document.version,
            tags: Array.from(tags),
            featureStepTexts
        };

        this.cache.set(uriStr, snapshot);

        // Bound memory to max 10 open documents (LRU)
        if (this.cache.size > CompletionContextCache.MAX_ENTRIES) {
            const firstKey = this.cache.keys().next().value;
            if (firstKey) this.cache.delete(firstKey);
        }

        return snapshot;
    }

    public invalidate(uri: vscode.Uri): void {
        this.cache.delete(ResourceIdentity.getCanonicalUriString(uri));
    }

    public removeWorkspaceFolder(folderUri: vscode.Uri): void {
        for (const key of Array.from(this.cache.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, folderUri)) {
                this.cache.delete(key);
            }
        }
    }

    public dispose(): void {
        this.cache.clear();
    }
}

export function validateSnippetAgainstRegex(snippet: string, regex: RegExp): boolean {
    const concrete = snippet.replace(/\$\{\d+:([^}]+)\}/g, '$1');
    return safeRegexTest(regex, concrete, {
        forceIsolation: concrete.length >= SAFE_REGEX_LIMITS.multiWildcardIsolationThreshold
    }).matched;
}

/**
 * Generates a safe, human-readable snippet from a regex pattern.
 * If validation fails (e.g. complex lookarounds or failing classes), returns null.
 */
export function generateSafeRegexSnippet(pattern: string, regex?: RegExp): string | null {
    if (pattern.length > SAFE_REGEX_LIMITS.maxPatternLength) {
        return null;
    }
    let clean = pattern;
    let counter = 1;
    const maxLoopIterations = 50;

    // Resolve alternations ANYWHERE inside parentheses: e.g. (first|second) -> pick first
    let prev: string;
    let iter = 0;
    do {
        prev = clean;
        clean = clean.replace(/\(([^()|]*?)\|[^()]*\)/g, '($1)');
        iter++;
    } while (clean !== prev && iter < maxLoopIterations);

    // Resolve non-capturing groups (?:a) -> a
    iter = 0;
    do {
        prev = clean;
        clean = clean.replace(/\(\?:([^()]*)\)/g, '$1');
        iter++;
    } while (clean !== prev && iter < maxLoopIterations);

    // Character classes FIRST
    clean = clean.replace(/\\d\+/g, '123');
    clean = clean.replace(/\\d\*/g, '123');
    clean = clean.replace(/\\w\+/g, 'text');
    clean = clean.replace(/\\w\*/g, 'text');
    clean = clean.replace(/\.\*/g, '...');
    clean = clean.replace(/\.\+/g, '...');

    // Then named groups
    clean = clean.replace(/\(\?P<([^>]+)>[^()]*\)/g, (_match, name) => {
        return `\${${counter++}:${name}}`;
    });

    // Then unnamed groups
    clean = clean.replace(/\([^()?P][^()]*\)/g, (match) => {
        let inner = match.substring(1, match.length - 1);
        if (!inner || inner.includes('\\') || inner.includes('[')) {
            inner = 'val';
        }
        return `\${${counter++}:${inner}}`;
    });

    clean = clean.replace(/\?/g, '');
    clean = clean.replace(/[()]/g, '');
    clean = clean.replace(/\\s[*+]/g, ' ');

    clean = clean.replace(/\\([a-zA-Z0-9.])/g, '$1');
    clean = clean.replace(/\\\$/g, '$');
    clean = clean.replace(/^\^/, '').replace(/\$$/, '');
    clean = clean.replace(/\s+/g, ' ').trim();

    if (regex) {
        if (!validateSnippetAgainstRegex(clean, regex)) {
            return null;
        }
    }

    return clean;
}
export class GherkinCompletionProvider implements vscode.CompletionItemProvider {
    private symbolCache: SymbolCache;
    private rankingService: CompletionRankingService;
    private contextCache: CompletionContextCache;
    private featureCache?: FeatureCache;
    private environmentIndex?: EnvironmentIndexService;
    private pytestBddEditor?: PytestBddEditorIntelligenceService;

    constructor(
        symbolCache: SymbolCache,
        rankingService: CompletionRankingService,
        contextCache: CompletionContextCache,
        featureCache?: FeatureCache,
        environmentIndex?: EnvironmentIndexService,
        pytestBddEditor?: PytestBddEditorIntelligenceService
    ) {
        this.symbolCache = symbolCache;
        this.rankingService = rankingService;
        this.contextCache = contextCache;
        this.featureCache = featureCache;
        this.environmentIndex = environmentIndex;
        this.pytestBddEditor = pytestBddEditor;
    }

    public async provideCompletionItems(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken,
        _context: vscode.CompletionContext
    ): Promise<vscode.CompletionItem[] | vscode.CompletionList | undefined> {
        if (token.isCancellationRequested) {
            return undefined;
        }

        const linePrefix = document.lineAt(position).text.substring(0, position.character);

        // Never offer tag, placeholder, or step completions inside a DocString block
        if (this.isInsideDocString(document, position.line)) {
            return undefined;
        }

        // Check if we are typing a Gherkin tag on a tag line (e.g., "@", "  @sm", "  @smoke @fixture.")
        const tagMatch = linePrefix.match(/^\s*(?:@[^\s@]+\s+)*@([^\s@]*)$/);
        if (tagMatch) {
            return this.provideTagCompletions(document, position, tagMatch[1], token);
        }

        if (linePrefix.trimStart().startsWith('#')) {
            return undefined;
        }

        const dialect = dialectService.getDialect(document);

        // Check if we are inside a parameter typing state: e.g. "Given I do <fo"
        const paramMatch = linePrefix.match(/<([^>]*)$/);

        if (paramMatch) {
            const typedParamText = paramMatch[1];
            const headers = await this.getOutlineHeaders(document, position.line, dialect);
            if (token.isCancellationRequested) {
                return undefined;
            }

            if (headers.length > 0) {
                const fullLineText = document.lineAt(position).text;
                const hasClosingAngle = fullLineText[position.character] === '>';
                const replaceRange = new vscode.Range(
                    position.line,
                    position.character - typedParamText.length,
                    position.line,
                    hasClosingAngle ? position.character + 1 : position.character
                );

                const items = headers.map(header => {
                    const item = new vscode.CompletionItem(header, vscode.CompletionItemKind.Variable);
                    // Append the closing '>' (replacing any auto-closed '>' at cursor) and place the cursor after it
                    item.insertText = new vscode.SnippetString().appendText(`${header}>`).appendTabstop(0);
                    item.range = replaceRange;
                    item.detail = 'Examples Table Column';
                    item.sortText = '0_' + header; // Force to the top of the completion list
                    return item;
                });
                return items;
            }
        }

        // Ensure we only autocomplete when a valid step keyword is present
        const stepRegex = buildStepCompletionRegex(dialect);

        const match = linePrefix.match(stepRegex);
        if (!match) {
            return undefined;
        }

        const keywordPrefix = match[1];
        const typedText = linePrefix.substring(keywordPrefix.length);

        // Range to replace (everything after the keyword and its spacing up to the cursor)
        const replaceRange = new vscode.Range(
            position.line,
            keywordPrefix.length,
            position.line,
            position.character
        );

        // Determine semantic type of the current step
        const semanticType = dialectService.resolveDocumentLineSemanticType(document, position.line);

        if (this.pytestBddEditor) {
            const routing = await this.pytestBddEditor.resolveRoutingForUri(document.uri, token);
            if (token.isCancellationRequested) {
                return undefined;
            }
            if (routing.decision === 'pytest-bdd') {
                const items = await this.pytestBddEditor.provideCompletions(
                    document,
                    position,
                    semanticType,
                    typedText,
                    routing.snapshot,
                    token
                );
                for (const item of items) {
                    item.range = replaceRange;
                }
                return items;
            }
            if (routing.decision === 'ambiguous') {
                return [];
            }
        }

        let definitions: StepDefinition[];
        let isIncomplete = false;
        try {
            definitions = await this.symbolCache.getAllStepDefinitions(semanticType, document.uri, token);
        } catch {
            return new vscode.CompletionList([], true);
        }
        if (token.isCancellationRequested) {
            return undefined;
        }
        if (this.symbolCache.state === 'initializing' || this.symbolCache.state === 'failed') {
            isIncomplete = true;
        }

        const completionItems: vscode.CompletionItem[] = [];
        const seenOccurrences = new Set<string>();

        interface GroupedCompletion {
            readableLabel: string;
            finalInsertText: string | vscode.SnippetString;
            kind: vscode.CompletionItemKind;
            highestScore: RankingScore;
            defs: StepDefinition[];
        }
        const groups = new Map<string, GroupedCompletion>();

        // Fast extraction of current document context for ranking via Snapshot Cache
        const snapshot = await this.contextCache.getSnapshot(document, stepRegex);
        if (token.isCancellationRequested) {
            return undefined;
        }

        const rankingContext: RankingContext = {
            semanticType,
            typedText,
            currentTags: snapshot.tags,
            currentFeatureStepTexts: snapshot.featureStepTexts
        };

        for (const def of definitions) {
            if (token.isCancellationRequested) {
                return undefined;
            }

            // Include decorator coordinates so distinct duplicate definitions sharing `def step_impl`
            // in the same Python file are both preserved and grouped as ambiguous.
            const occurrenceKey = `${def.id}@${def.decoratorRange?.start?.line ?? 0}:${def.decoratorRange?.start?.character ?? 0}`;
            if (seenOccurrences.has(occurrenceKey)) {
                continue;
            }
            seenOccurrences.add(occurrenceKey);

            const effectivePattern = unescapePythonStringLiteral(def.rawPattern, def.isRawString ?? true);

            let kind = vscode.CompletionItemKind.Function;
            if (def.type === 'given') kind = vscode.CompletionItemKind.Event;
            else if (def.type === 'when') kind = vscode.CompletionItemKind.Method;
            else if (def.type === 'then') kind = vscode.CompletionItemKind.Value;

            let readableLabel = effectivePattern;
            let finalInsertText: string | vscode.SnippetString = effectivePattern;

            if (def.matcherType === 'custom' || def.evaluable === false) {
                // Keep unsupported/custom matchers as plain literal text without parse snippet rewriting
                finalInsertText = effectivePattern;
                readableLabel = effectivePattern;
            } else if (def.matcherType === 're') {
                const safeSnippet = generateSafeRegexSnippet(effectivePattern, def.regex);
                if (safeSnippet !== null) {
                    const built = buildRegexSnippetFromSafe(safeSnippet);
                    finalInsertText = built.snippet;
                    readableLabel = built.label;
                } else {
                    // Fallback UX for unsupported or unsafe regex
                    finalInsertText = def.rawPattern;
                    readableLabel = def.rawPattern + ' [Regex]';
                }
            } else {
                const built = buildParseSnippetAndLabel(effectivePattern);
                finalInsertText = built.snippet;
                readableLabel = built.label;
            }

            const score = this.rankingService.scoreItem(def, rankingContext);
            const insertTextStr = typeof finalInsertText === 'string' ? finalInsertText : finalInsertText.value;
            const groupKey = `${readableLabel}::${insertTextStr}`;

            const existingGroup = groups.get(groupKey);
            if (!existingGroup) {
                groups.set(groupKey, {
                    readableLabel,
                    finalInsertText,
                    kind,
                    highestScore: score,
                    defs: [def]
                });
            } else {
                const kindRank: Record<vscode.CompletionItemKind, number> = {
                    [vscode.CompletionItemKind.Function]: 1,
                    [vscode.CompletionItemKind.Value]: 2, // then
                    [vscode.CompletionItemKind.Method]: 3, // when
                    [vscode.CompletionItemKind.Event]: 4, // given
                } as any;

                const existingKindRank = kindRank[existingGroup.kind] || 0;
                const currentKindRank = kindRank[kind] || 0;
                if (currentKindRank > existingKindRank) {
                    existingGroup.kind = kind;
                }

                const existingSort = this.rankingService.getSortText(existingGroup.highestScore);
                const currentSort = this.rankingService.getSortText(score);
                if (currentSort < existingSort) { // Lower string is better
                    existingGroup.highestScore = score;
                }

                existingGroup.defs.push(def);
            }
        }

        for (const group of groups.values()) {
            // Sort definitions deterministically regardless of async filesystem discovery order
            group.defs.sort(compareStepDefinitions);

            const item = new vscode.CompletionItem(group.readableLabel, group.kind);
            item.insertText = group.finalInsertText;

            const defCount = group.defs.length;
            const uniqueTypes = Array.from(new Set(group.defs.map(d => d.type))).sort(compareAscii);
            const typeLabel = uniqueTypes.length === 1
                ? `@${uniqueTypes[0]}`
                : uniqueTypes.map(t => `@${t}`).join('/');

            if (defCount === 1) {
                const onlyDef = group.defs[0];
                if (onlyDef.isStringLiteral === false) {
                    item.detail = `(behave) ${typeLabel} [unsupported]`;
                } else if (onlyDef.matcherType === 'custom') {
                    item.detail = `(behave) ${typeLabel} [custom: ${onlyDef.customMatcherName || 'unknown'}]`;
                } else if (onlyDef.evaluable === false) {
                    item.detail = `(behave) ${typeLabel} [unsupported]`;
                } else {
                    item.detail = `(behave) ${typeLabel}`;
                }
            } else {
                item.detail = `(behave) ${typeLabel} (${defCount} matching definitions)`;
            }

            const doc = createUntrustedMarkdownString(true);

            if (defCount > 1) {
                doc.appendMarkdown(`**Ambiguous Definitions (${defCount})**\n\n`);
                for (let i = 0; i < group.defs.length; i++) {
                    const def = group.defs[i];
                    if (i > 0) {
                        doc.appendMarkdown(`\n\n---\n\n`);
                    }
                    const line = def.decoratorRange ? def.decoratorRange.start.line + 1 : 1;
                    const displayLink = SourceLocationPresenter.formatMarkdownLink(def.uri, line);
                    
                    let icon = 'symbol-function';
                    if (def.type === 'given') icon = 'symbol-event';
                    else if (def.type === 'when') icon = 'symbol-method';
                    else if (def.type === 'then') icon = 'symbol-constant';
                    
                    doc.appendMarkdown(`$(${icon}) **${buildSafeInlineCodeSpan(def.functionName || 'step_impl')}** &nbsp;•&nbsp; $(file) ${displayLink} &nbsp;•&nbsp; $(gear) ${buildSafeInlineCodeSpan(def.matcherType)}\n\n`);
                    
                    if (!(def as any).evaluable && (def as any).evaluable !== undefined) {
                        doc.appendMarkdown(`> ⚠️ **Unsupported Matcher:** ${escapeMarkdownText((def as any).compilationError || 'Dynamic expression is not supported')}\n\n`);
                    }
                    
                    const quote = def.rawPattern.includes('\n') ? '"""' : "'";
                    doc.appendCodeblock(`@${def.type}(${quote}${def.rawPattern}${quote})\ndef ${def.functionName || 'step_impl'}(context, ...):`, 'python');
                }
            } else {
                const def = group.defs[0];
                const line = def.decoratorRange ? def.decoratorRange.start.line + 1 : 1;
                const displayLink = SourceLocationPresenter.formatMarkdownLink(def.uri, line);
                
                let icon = 'symbol-function';
                if (def.type === 'given') icon = 'symbol-event';
                else if (def.type === 'when') icon = 'symbol-method';
                else if (def.type === 'then') icon = 'symbol-constant';
                
                doc.appendMarkdown(`$(${icon}) **${buildSafeInlineCodeSpan(def.functionName || 'step_impl')}** &nbsp;•&nbsp; $(file) ${displayLink} &nbsp;•&nbsp; $(gear) ${buildSafeInlineCodeSpan(def.matcherType)}\n\n`);
                
                if (!(def as any).evaluable && (def as any).evaluable !== undefined) {
                    doc.appendMarkdown(`> ⚠️ **Unsupported Matcher:** ${escapeMarkdownText((def as any).compilationError || 'Dynamic expression is not supported')}\n\n`);
                }
                
                const quote = def.rawPattern.includes('\n') ? '"""' : "'";
                doc.appendCodeblock(`@${def.type}(${quote}${def.rawPattern}${quote})\ndef ${def.functionName || 'step_impl'}(context, ...):`, 'python');
                
                if (def.documentation) {
                    doc.appendMarkdown(`\n\n`);
                    doc.appendCodeblock(def.documentation, 'text');
                }
            }

            item.documentation = doc;
            item.range = replaceRange;
            item.filterText = group.readableLabel;
            item.sortText = this.rankingService.getSortText(group.highestScore);

            const defIds = group.defs.map(d => d.id);
            item.command = {
                title: 'Record Completion',
                command: 'gherkinPowerTools.internal.recordCompletion',
                arguments: [defIds]
            };

            completionItems.push(item);
        }

        // Deterministic output ordering matching VS Code's lexicographical sortText order
        completionItems.sort((a, b) =>
            compareAscii(a.sortText ?? '', b.sortText ?? '') ||
            compareAscii(String(a.label), String(b.label))
        );

        return isIncomplete
            ? new vscode.CompletionList(completionItems, true)
            : completionItems;
    }

    private async getOutlineHeaders(document: vscode.TextDocument, currentLine: number, dialect: Dialect): Promise<string[]> {
        let gherkinDocument = null;
        try {
            const result = await astRepository.getAST(document);
            gherkinDocument = result.document;
        } catch (e) {
            // Ignored, will fallback to regex
        }

        if (gherkinDocument && gherkinDocument.feature) {
            const scenarios: any[] = [];
            for (const child of gherkinDocument.feature.children || []) {
                if (child.scenario) scenarios.push(child.scenario);
                if (child.rule && child.rule.children) {
                    child.rule.children.forEach(rc => {
                        if (rc.scenario) scenarios.push(rc.scenario);
                    });
                }
            }

            const targetLine = currentLine + 1; // AST is 1-indexed, VSCode is 0-indexed
            let activeScenario: any = null;
            let maxLine = -1;

            for (const scenario of scenarios) {
                if (scenario.location.line <= targetLine && scenario.location.line > maxLine) {
                    maxLine = scenario.location.line;
                    activeScenario = scenario;
                }
            }

            if (activeScenario && activeScenario.examples && activeScenario.examples.length > 0) {
                const headersSet = new Set<string>();
                for (const example of activeScenario.examples) {
                    if (example.tableHeader && example.tableHeader.cells) {
                        for (const cell of example.tableHeader.cells) {
                            if (cell.value && cell.value.trim() !== '') {
                                headersSet.add(cell.value); // AST parser automatically resolves escaped pipes
                            }
                        }
                    }
                }
                if (headersSet.size > 0) {
                    return Array.from(headersSet);
                }
            }
        }

        // Narrow Text Fallback: If AST failed or is incomplete while typing, fallback to regex
        return this.getOutlineHeadersRegex(document, currentLine, dialect);
    }

    private getOutlineHeadersRegex(document: vscode.TextDocument, currentLine: number, dialect: Dialect): string[] {
        const outlineKeywords = dialect.scenarioOutline.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
        const scenarioKeywords = dialect.scenario.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
        const rootKeywords = [...dialect.feature, ...dialect.rule, ...dialect.background]
            .map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
        const examplesKeywords = dialect.examples.map(k => k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');

        const outlineRegex = new RegExp(`^\\s*(?:${outlineKeywords})\\s*:`);
        const scenarioRegex = new RegExp(`^\\s*(?:${scenarioKeywords})\\s*:`);
        const rootRegex = new RegExp(`^\\s*(?:${rootKeywords})\\s*:`);
        const examplesRegex = new RegExp(`^\\s*(?:${examplesKeywords})\\s*:`);
        const blockRegex = dialectService.getStructureRegex(dialect);

        let outlineStartLine = -1;
        for (let i = currentLine; i >= 0; i--) {
            const line = document.lineAt(i).text.trim();
            if (outlineRegex.test(line)) {
                outlineStartLine = i;
                break;
            }
            if (scenarioRegex.test(line)) {
                return []; // Not in an outline
            }
            if (rootRegex.test(line)) {
                return []; // Hit the top boundaries
            }
        }

        if (outlineStartLine === -1) return [];

        let inExamples = false;
        for (let i = outlineStartLine + 1; i < document.lineCount; i++) {
            const line = document.lineAt(i).text.trim();
            if (examplesRegex.test(line)) {
                inExamples = true;
                continue;
            }
            if (inExamples && line.startsWith('|')) {
                // Return the cells of the first table row
                return line.split('|')
                    .filter(c => c.trim() !== '')
                    .map(c => c.trim());
            }
            if (blockRegex.test(line)) {
                break; // hit the next block
            }
        }
        return [];
    }

    private isInsideDocString(document: vscode.TextDocument, lineIndex: number): boolean {
        let openDelimiter: '"""' | '```' | null = null;
        for (let i = 0; i < lineIndex; i++) {
            const trimmed = document.lineAt(i).text.trim();
            if (openDelimiter === null) {
                if (trimmed.startsWith('"""')) {
                    openDelimiter = '"""';
                } else if (trimmed.startsWith('```')) {
                    openDelimiter = '```';
                }
            } else if (trimmed === openDelimiter) {
                openDelimiter = null;
            }
        }
        return openDelimiter !== null;
    }

    private async provideTagCompletions(
        document: vscode.TextDocument,
        position: vscode.Position,
        typedTag: string,
        token: vscode.CancellationToken
    ): Promise<vscode.CompletionItem[] | vscode.CompletionList> {
        interface TagCandidate {
            tag: string;
            usageCount: number;
            fixtures: EnvironmentSymbol[];
            hooks: EnvironmentSymbol[];
            isLocalOnly: boolean;
        }

        const atStartCol = position.character - typedTag.length - 1;
        const replaceRange = new vscode.Range(position.line, atStartCol, position.line, position.character);

        // Exclude tags already written elsewhere on this exact tag line
        const fullLineText = document.lineAt(position.line).text;
        const beforeToken = fullLineText.substring(0, atStartCol);
        const afterToken = fullLineText.substring(position.character);
        const existingLineTags = new Set<string>();
        for (const segment of [beforeToken, afterToken]) {
            const matches = segment.match(/@[^\s@]+/g) || [];
            for (const m of matches) {
                existingLineTags.add(m.toLowerCase());
            }
        }

        const candidates = new Map<string, TagCandidate>();
        const getOrCreate = (rawTag: string, isLocalOnly = false): TagCandidate => {
            const normalized = rawTag.startsWith('@') ? rawTag : `@${rawTag}`;
            const key = normalized.toLowerCase();
            let candidate = candidates.get(key);
            if (!candidate) {
                candidate = {
                    tag: normalized,
                    usageCount: 0,
                    fixtures: [],
                    hooks: [],
                    isLocalOnly
                };
                candidates.set(key, candidate);
            } else if (!isLocalOnly) {
                candidate.isLocalOnly = false;
            }
            return candidate;
        };

        // 1. Behave environment.py fixtures and lifecycle hooks (strictly scoped to Behave-owned roots)
        let envSymbols: EnvironmentSymbol[] = [];
        let isIncomplete = false;
        let skipBehaveEnv = false;
        if (this.pytestBddEditor) {
            try {
                const routing = await this.pytestBddEditor.resolveRoutingForUri(document.uri, token);
                if (token.isCancellationRequested) {
                    return [];
                }
                if (routing.decision === 'pytest-bdd' || routing.decision === 'ambiguous') {
                    skipBehaveEnv = true;
                }
            } catch {
                // Leave Behave env lookup intact if routing probe fails
            }
        }
        if (this.environmentIndex && !skipBehaveEnv) {
            try {
                envSymbols = await this.environmentIndex.getAllSymbols(document.uri);
            } catch {
                isIncomplete = true;
            }
        }
        if (token.isCancellationRequested) {
            return [];
        }

        for (const sym of envSymbols) {
            if (sym.kind === 'fixture') {
                const candidate = getOrCreate(`@fixture.${sym.name}`);
                candidate.fixtures.push(sym);
            } else if (sym.kind === 'hook') {
                for (const matchedTag of sym.matchedTags) {
                    const candidate = getOrCreate(matchedTag);
                    candidate.hooks.push(sym);
                }
            }
        }

        // 2. Workspace tags and scenario blast-radius frequencies from FeatureCache (strictly scoped to root)
        if (this.featureCache) {
            try {
                const tagCounts = await this.featureCache.getAllTagCounts(document.uri);
                if (token.isCancellationRequested) {
                    return [];
                }
                if (this.featureCache.state === 'initializing' || this.featureCache.state === 'failed') {
                    isIncomplete = true;
                }
                for (const [tag, count] of tagCounts.entries()) {
                    if (count > 0 && tag.length > 1) {
                        const candidate = getOrCreate(tag);
                        candidate.usageCount = count;
                    }
                }
            } catch {
                isIncomplete = true;
            }
        }

        // 3. Local tags from other tag lines in the current document (for unsaved/untitled files)
        for (let i = 0; i < document.lineCount; i++) {
            if (i === position.line) continue;
            const trimmed = document.lineAt(i).text.trim();
            if (!trimmed.startsWith('@')) continue;
            const lineTags = trimmed.match(/@[^\s@]+/g) || [];
            for (const localTag of lineTags) {
                if (localTag.length > 1 && !candidates.has(localTag.toLowerCase())) {
                    getOrCreate(localTag, true);
                }
            }
        }

        // Attach prefix-matching hooks (e.g. `tag.startswith("fixture.")`) to matching candidates
        const prefixHooks = envSymbols.filter(s => s.kind === 'hook' && s.matchedTagPrefixes.length > 0);
        if (prefixHooks.length > 0) {
            for (const candidate of candidates.values()) {
                const bare = candidate.tag.slice(1).toLowerCase();
                for (const hook of prefixHooks) {
                    if (
                        hook.matchedTagPrefixes.some(p => bare.startsWith(p.toLowerCase())) &&
                        !candidate.hooks.includes(hook)
                    ) {
                        candidate.hooks.push(hook);
                    }
                }
            }
        }

        const items: vscode.CompletionItem[] = [];
        for (const [key, candidate] of candidates.entries()) {
            if (existingLineTags.has(key)) {
                continue;
            }

            const hasFixture = candidate.fixtures.length > 0;
            const hasHook = candidate.hooks.length > 0;
            const kind = hasFixture
                ? vscode.CompletionItemKind.Function
                : hasHook
                    ? vscode.CompletionItemKind.Event
                    : vscode.CompletionItemKind.EnumMember;

            const item = new vscode.CompletionItem(candidate.tag, kind);
            item.insertText = candidate.tag;
            item.filterText = candidate.tag;
            item.range = replaceRange;

            const usageSuffix = candidate.usageCount > 0
                ? `${candidate.usageCount} ${candidate.usageCount === 1 ? 'scenario' : 'scenarios'}`
                : '';

            if (hasFixture) {
                item.detail = usageSuffix ? `Behave @fixture • ${usageSuffix}` : 'Behave @fixture (environment.py)';
            } else if (hasHook) {
                const hookNames = Array.from(new Set(candidate.hooks.map(h => h.name))).join(', ');
                item.detail = usageSuffix
                    ? `environment.py (${hookNames}) • ${usageSuffix}`
                    : `environment.py (${hookNames})`;
            } else if (candidate.usageCount > 0) {
                item.detail = `Workspace tag • ${usageSuffix}`;
            } else {
                item.detail = 'Document tag';
            }

            const md = createUntrustedMarkdownString();
            const docSections: string[] = [];

            for (const f of candidate.fixtures) {
                const loc = `${SourceLocationPresenter.formatPath(f.uri)}:${f.line + 1}`;
                let section = `**Behave Fixture** ${buildSafeInlineCodeSpan(`@fixture.${f.name}`)}\n\n*Defined in* ${buildSafeInlineCodeSpan(loc)}`;
                if (f.documentation) {
                    section += `\n\n${buildSafeFencedCodeBlock(f.documentation, 'text')}`;
                }
                docSections.push(section);
            }

            for (const h of candidate.hooks) {
                const loc = `${SourceLocationPresenter.formatPath(h.uri)}:${h.line + 1}`;
                let section = `**Behave Hook** ${buildSafeInlineCodeSpan(`def ${h.name}(...)`)}\n\n*Defined in* ${buildSafeInlineCodeSpan(loc)}`;
                if (h.documentation) {
                    section += `\n\n${buildSafeFencedCodeBlock(h.documentation, 'text')}`;
                }
                docSections.push(section);
            }

            if (candidate.usageCount > 0) {
                docSections.push(
                    `Used across **${candidate.usageCount}** ` +
                    `${candidate.usageCount === 1 ? 'scenario / example row' : 'scenarios / example rows'} in this workspace.`
                );
            } else if (candidate.isLocalOnly) {
                docSections.push('Tag found in the current `.feature` document.');
            }

            if (docSections.length > 0) {
                md.appendMarkdown(docSections.join('\n\n---\n\n'));
                item.documentation = md;
            }

            const tier = hasFixture ? 0 : hasHook ? 1 : candidate.isLocalOnly ? 3 : 2;
            const invFreq = String(Math.max(0, 999999 - Math.min(candidate.usageCount, 999999))).padStart(6, '0');
            item.sortText = `${tier}_${invFreq}_${key}`;

            items.push(item);
        }

        items.sort((a, b) =>
            compareAscii(a.sortText ?? '', b.sortText ?? '') ||
            compareAscii(String(a.label), String(b.label))
        );

        return isIncomplete ? new vscode.CompletionList(items, true) : items;
    }
}
