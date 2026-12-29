import * as vscode from 'vscode';
import type { Dialect } from '@cucumber/gherkin';
import { WorkspaceGraph, StepDefNode } from './graph';
import {
    SymbolCache,
    StepMatcherType,
    CustomTypeDefinition,
    extractStepParameters,
    tokenizeParsePattern,
    compileParsePlaceholderToken
} from './cache';
import { escapeRegexLiteral, unescapePythonStringLiteral } from './stepMatcher';
import {
    detectActiveStepMatcher,
    parsePythonDecorators,
    TokenizedDecorator,
    PythonQuoteDelimiter,
    TextSpan
} from './tokenizer';
import { ResourceIdentity } from './utils/resourceIdentity';
import { compileSafeRegex, safeRegexExec } from './utils/safeRegex';
import { dialectService } from './dialect';
import { isPythonResourceUri, toZeroBasedUsageLine } from './utils/sourceNavigation';
import { SourceLocationPresenter } from './utils/sourceLocationPresenter';
import {
    encodeTripleSingleQuotedBody,
    generateStepFunctionName,
    hasExistingStepDefinition,
    resolveUniquePythonFunctionName,
    serializeToPythonRegexLiteral
} from './utils/stepDefinitionGenerator';
import { createWorkspaceScopePredicate } from './utils/workspaceScope';
import { requireWorkspaceTrust } from './utils/workspaceTrust';

const OUTLINE_PLACEHOLDER_PATTERN = /<[^<>\s][^<>]*>/;
const OUTLINE_PLACEHOLDER_ATOM = '<[^<>\\s][^<>]*>';

export interface ResolvedStepTextSpan {
    readonly keyword: string;
    readonly text: string;
    readonly startCol: number;
    readonly endCol: number;
}

/**
 * Resolves the exact UTF-16 character range of a Gherkin step's text on a `.feature` line
 * using the active dialect and optional AST/graph metadata, preserving multi-word keywords
 * (e.g., `Dado que `, `Gegeben sei `), elided apostrophe keywords (e.g., `Lorsqu'`, `Et qu'`),
 * continuation keywords (`And`, `But`, `Y`, `Und`, `*`), leading indentation, and extra spacing.
 */
export function resolveDialectStepTextSpan(
    lineText: string,
    dialect: Dialect,
    astStepText?: string,
    astKeyword?: string
): ResolvedStepTextSpan | undefined {
    const leadingWsMatch = lineText.match(/^[ \t]*/);
    const leadingWsLen = leadingWsMatch ? leadingWsMatch[0].length : 0;
    const afterIndent = lineText.slice(leadingWsLen);

    let matchedKeyword: string | undefined;
    let afterKeywordCol: number | undefined;

    // 1. Prefer exact AST/graph keyword when it matches the line prefix
    const trimmedAstKw = astKeyword?.trim();
    if (trimmedAstKw && afterIndent.startsWith(trimmedAstKw)) {
        const nextChar = afterIndent[trimmedAstKw.length];
        const isElided = trimmedAstKw.endsWith("'");
        if (isElided || nextChar === undefined || nextChar === ' ' || nextChar === '\t') {
            matchedKeyword = trimmedAstKw;
            let col = leadingWsLen + trimmedAstKw.length;
            while (col < lineText.length && (lineText[col] === ' ' || lineText[col] === '\t')) {
                col++;
            }
            afterKeywordCol = col;
        }
    }

    // 2. Fall back to dialect-aware step keywords (covers all 70+ Gherkin dialects, including tab separators)
    if (afterKeywordCol === undefined) {
        const keywords = dialectService
            .getStepKeywords(dialect)
            .map(k => k.trim())
            .filter(k => k.length > 0);
        if (!keywords.includes('*')) {
            keywords.push('*');
        }
        keywords.sort((a, b) => b.length - a.length);

        for (const kw of keywords) {
            if (!afterIndent.startsWith(kw)) {
                continue;
            }
            const nextChar = afterIndent[kw.length];
            const isElided = kw.endsWith("'");
            if (isElided || nextChar === ' ' || nextChar === '\t') {
                matchedKeyword = kw;
                let col = leadingWsLen + kw.length;
                while (col < lineText.length && (lineText[col] === ' ' || lineText[col] === '\t')) {
                    col++;
                }
                afterKeywordCol = col;
                break;
            }
        }
        if (afterKeywordCol === undefined) {
            return undefined;
        }
    }

    // 3. When AST step text is provided and matches verbatim after the keyword, use its exact span
    if (astStepText && astStepText.length > 0) {
        const exactIdx = lineText.indexOf(astStepText, afterKeywordCol);
        if (exactIdx === afterKeywordCol) {
            return {
                keyword: matchedKeyword!,
                text: astStepText,
                startCol: exactIdx,
                endCol: exactIdx + astStepText.length
            };
        }
    }

    const rawText = lineText.slice(afterKeywordCol).trimEnd();
    if (rawText.length === 0) {
        return undefined;
    }
    return {
        keyword: matchedKeyword!,
        text: rawText,
        startCol: afterKeywordCol,
        endCol: afterKeywordCol + rawText.length
    };
}

/**
 * Formats a string as a syntactically valid Python single- or double-quoted string literal,
 * escaping backslashes, quotes, newlines, and control characters so arbitrary text cannot
 * break Python syntax or inject code.
 */
export function formatPythonStringLiteral(value: string, isRaw: boolean = false): string {
    if (isRaw) {
        const hasUnsafeControl = /[\x00-\x1F\x7F-\x9F\u2028\u2029]/.test(value);
        if (!hasUnsafeControl && !hasOddTrailingBackslashes(value)) {
            if (!value.includes("'")) {
                return `r'${value}'`;
            }
            if (!value.includes('"')) {
                return `r"${value}"`;
            }
        }
        // Raw string syntax cannot represent this value safely; fall back to an escaped literal.
    }

    const escapePythonStringBody = (input: string, quoteChar: "'" | '"'): string =>
        input.replace(/[\\'"\n\r\t\x00-\x1F\x7F-\x9F\u2028\u2029]/g, char => {
            if (char === '\\') {
                return '\\\\';
            }
            if (char === quoteChar) {
                return `\\${quoteChar}`;
            }
            if (char === "'" || char === '"') {
                return char;
            }
            if (char === '\n') {
                return '\\n';
            }
            if (char === '\r') {
                return '\\r';
            }
            if (char === '\t') {
                return '\\t';
            }
            if (char === '\u2028') {
                return '\\u2028';
            }
            if (char === '\u2029') {
                return '\\u2029';
            }
            return '\\x' + ('00' + char.charCodeAt(0).toString(16)).slice(-2);
        });

    if (!value.includes("'")) {
        return `'${escapePythonStringBody(value, "'")}'`;
    }
    if (!value.includes('"')) {
        return `"${escapePythonStringBody(value, '"')}"`;
    }
    return `'${escapePythonStringBody(value, "'")}'`;
}

export interface EncodedPythonPatternEdit {
    readonly mode: 'inner' | 'literal';
    readonly text: string;
}

function hasOddTrailingBackslashes(value: string): boolean {
    let count = 0;
    for (let idx = value.length - 1; idx >= 0 && value[idx] === '\\'; idx--) {
        count++;
    }
    return count % 2 === 1;
}

function canRepresentInRawQuote(body: string, delimiter: PythonQuoteDelimiter): boolean {
    if (hasOddTrailingBackslashes(body)) {
        return false;
    }
    if (delimiter.length === 1) {
        return !body.includes(delimiter) && !body.includes('\n') && !body.includes('\r');
    }
    return !body.includes(delimiter) && !body.endsWith(delimiter[0]);
}

function escapeControlCharactersForPython(input: string): string {
    return input.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u2028\u2029]/g, ch => {
        const code = ch.charCodeAt(0);
        if (code <= 0xff) {
            return `\\x${code.toString(16).padStart(2, '0')}`;
        }
        return `\\u${code.toString(16).padStart(4, '0')}`;
    });
}

function encodeNonRawBody(value: string, delimiter: PythonQuoteDelimiter, isFString: boolean): string {
    let encoded = isFString
        ? value.replace(/\{/g, '{{').replace(/\}/g, '}}')
        : value;
    encoded = encoded.replace(/\\/g, '\\\\');
    encoded = escapeControlCharactersForPython(encoded);

    if (delimiter.length === 1) {
        encoded = encoded
            .replace(/\r/g, '\\r')
            .replace(/\n/g, '\\n')
            .replace(/\t/g, '\\t');
        const quoteChar = delimiter;
        return encoded.split(quoteChar).join(`\\${quoteChar}`);
    }

    // Triple-quoted non-raw string: preserve literal newlines, escape standalone CR,
    // break any embedded triple delimiter, and escape trailing quote characters so they
    // never merge with the closing triple delimiter.
    const quoteChar = delimiter[0];
    const escapedTriple = `\\${quoteChar}\\${quoteChar}\\${quoteChar}`;
    encoded = encoded.replace(/\r(?!\n)/g, '\\r');
    encoded = encoded.split(delimiter).join(escapedTriple);
    const trailingQuotesRe = quoteChar === '"' ? /"+$/ : /'+$/;
    encoded = encoded.replace(trailingQuotesRe, match =>
        match.split('').map(ch => `\\${ch}`).join('')
    );
    return encoded;
}

/**
 * Encodes a logical step pattern for replacement inside an existing Python string literal,
 * preserving the original quote delimiter, string prefix (`r`, `R`, `u`, `rf`, etc.), and escapes.
 *
 * Returns `mode: 'inner'` when only the characters inside the existing quotes need to be replaced,
 * or `mode: 'literal'` when Python syntax requires switching quotes or dropping a raw prefix
 * (for example, introducing an apostrophe into `r'...'` or a trailing backslash into a raw string).
 */
export function encodePythonPatternForLiteral(
    value: string,
    options: {
        prefix: string;
        quoteDelimiter: PythonQuoteDelimiter;
        isRaw: boolean;
    }
): EncodedPythonPatternEdit {
    const { prefix, quoteDelimiter, isRaw } = options;
    const isFString = prefix.toLowerCase().includes('f');

    if (!isRaw) {
        return {
            mode: 'inner',
            text: encodeNonRawBody(value, quoteDelimiter, isFString)
        };
    }

    const rawBody = isFString
        ? value.replace(/\{/g, '{{').replace(/\}/g, '}}')
        : value;

    if (canRepresentInRawQuote(rawBody, quoteDelimiter)) {
        return { mode: 'inner', text: rawBody };
    }

    if (!hasOddTrailingBackslashes(rawBody)) {
        const candidateQuotes: PythonQuoteDelimiter[] = quoteDelimiter.length === 1
            ? [quoteDelimiter === "'" ? '"' : "'", '"""', "'''"]
            : [quoteDelimiter === '"""' ? "'''" : '"""'];
        for (const candidate of candidateQuotes) {
            if (canRepresentInRawQuote(rawBody, candidate)) {
                return {
                    mode: 'literal',
                    text: `${prefix}${candidate}${rawBody}${candidate}`
                };
            }
        }
    }

    // Fallback when the new pattern cannot be represented as any Python raw string
    // (for example, it ends with an odd number of backslashes).
    const nonRawPrefix = prefix.replace(/[rR]/g, '');
    const nonRawBody = encodeNonRawBody(value, quoteDelimiter, isFString);
    return {
        mode: 'literal',
        text: `${nonRawPrefix}${quoteDelimiter}${nonRawBody}${quoteDelimiter}`
    };
}

export type PythonPatternPositionResult =
    | {
          readonly kind: 'valid';
          readonly decorator: TokenizedDecorator;
          readonly patternRange: vscode.Range;
          readonly literalRange: vscode.Range;
          readonly logicalPattern: string;
      }
    | {
          readonly kind: 'unsupported';
          readonly decorator: TokenizedDecorator;
          readonly reason: 'dynamic_expression' | 'interpolated_fstring';
      }
    | {
          readonly kind: 'outside';
      };

function spanToRange(span: TextSpan, lineOffset: number = 0): vscode.Range {
    return new vscode.Range(
        span.startLine + lineOffset,
        span.startCol,
        span.endLine + lineOffset,
        span.endCol
    );
}

/**
 * Resolves whether `position` in a Python step file lies strictly inside a supported static
 * step decorator pattern string literal, inside an unsupported/dynamic decorator expression,
 * or outside any valid step pattern.
 */
export function resolvePythonPatternAtPosition(
    content: string,
    position: vscode.Position
): PythonPatternPositionResult {
    const decorators = parsePythonDecorators(content);

    for (const dec of decorators) {
        if (dec.isStringLiteral && dec.patternSpan && dec.literalSpan) {
            const patternRange = spanToRange(dec.patternSpan);
            if (patternRange.contains(position)) {
                return {
                    kind: 'valid',
                    decorator: dec,
                    patternRange,
                    literalRange: spanToRange(dec.literalSpan),
                    logicalPattern: unescapePythonStringLiteral(dec.argumentText, Boolean(dec.isRawString))
                };
            }
        }
    }

    for (const dec of decorators) {
        if (!dec.isStringLiteral) {
            const decoratorRange = new vscode.Range(dec.startLine, dec.startCol, dec.endLine, dec.endCol);
            if (decoratorRange.contains(position)) {
                return {
                    kind: 'unsupported',
                    decorator: dec,
                    reason: dec.isInterpolatedFString ? 'interpolated_fstring' : 'dynamic_expression'
                };
            }
        }
    }

    return { kind: 'outside' };
}

/**
 * Rewrites a concrete `.feature` step text when renaming a Behave step pattern,
 * preserving concrete argument values for parameterized `parse`/`cfparse` patterns.
 * Returns `null` when parameters cannot be mapped safely.
 */
export function rewriteStepUsageForRename(
    oldPattern: string,
    newPattern: string,
    matcherType: StepMatcherType,
    oldStepText: string,
    customTypes?: ReadonlyMap<string, CustomTypeDefinition>
): string | null {
    if (matcherType === 'custom') {
        return null;
    }

    const oldParams = extractStepParameters(oldPattern, matcherType);
    const newParams = extractStepParameters(newPattern, matcherType);

    // Static (non-parameterized) step: direct replacement
    if (oldParams.length === 0 && newParams.length === 0) {
        if (matcherType === 're' && /[\\^$*+?.()|[\]{}]/.test(oldPattern)) {
            return null;
        }
        if (matcherType === 'parse' || matcherType === 'cfparse') {
            const tokenizedNew = tokenizeParsePattern(newPattern, matcherType);
            if (!tokenizedNew.ok) {
                return null;
            }
            return tokenizedNew.tokens.map(t => (t.kind === 'literal' ? t.text : t.raw)).join('');
        }
        return newPattern;
    }

    // Regex patterns with capture groups cannot be safely reconstructed into concrete step text
    if (matcherType === 're') {
        return null;
    }

    // Ensure every placeholder in newPattern exists in oldPattern
    const oldNames = new Set(oldParams.map(p => p.name));
    for (const np of newParams) {
        if (!oldNames.has(np.name)) {
            return null;
        }
    }

    const tokenizedOld = tokenizeParsePattern(oldPattern, matcherType);
    const tokenizedNew = tokenizeParsePattern(newPattern, matcherType);
    if (!tokenizedOld.ok || !tokenizedNew.ok) {
        return null;
    }

    // Build capturing regex for oldPattern to extract concrete argument values
    // (or Scenario Outline `<placeholder>` tokens when renaming outline steps)
    const allowOutlinePlaceholders = OUTLINE_PLACEHOLDER_PATTERN.test(oldStepText);
    const parts: string[] = [];
    const paramOrder: string[] = [];

    for (const token of tokenizedOld.tokens) {
        if (token.kind === 'literal') {
            parts.push(escapeRegexLiteral(token.text));
            continue;
        }
        const compiledAtom = compileParsePlaceholderToken(token, customTypes);
        if (!compiledAtom.ok || !compiledAtom.atom) {
            return null;
        }
        const effectiveAtom = allowOutlinePlaceholders
            ? `(?:${OUTLINE_PLACEHOLDER_ATOM}|${compiledAtom.atom})`
            : compiledAtom.atom;
        if (token.name) {
            paramOrder.push(token.name);
            parts.push(`(${effectiveAtom})`);
        } else {
            parts.push(`(?:${effectiveAtom})`);
        }
    }

    const compiled = compileSafeRegex(parts.join(''), {
        flags: 'i',
        anchorFullMatch: true,
        strictWildcards: false
    });
    if (!compiled.ok || !compiled.regex) {
        return null;
    }

    const execResult = safeRegexExec(compiled.regex, oldStepText, {
        requiredLiterals: compiled.requiredLiterals,
        unboundedWildcardCount: compiled.unboundedWildcardCount,
        caseInsensitive: true
    });
    if (!execResult.matched || !execResult.value) {
        return null;
    }
    const match = execResult.value;

    const capturedByName = new Map<string, string>();
    for (let idx = 0; idx < paramOrder.length; idx++) {
        capturedByName.set(paramOrder[idx], match[idx + 1] ?? '');
    }

    return tokenizedNew.tokens
        .map(token => {
            if (token.kind === 'literal') {
                return token.text;
            }
            return capturedByName.has(token.name) ? capturedByName.get(token.name)! : token.raw;
        })
        .join('');
}

export class StepRefactoringService {
    private graph: WorkspaceGraph;
    private symbolCache: SymbolCache;

    constructor(graph: WorkspaceGraph, symbolCache: SymbolCache) {
        this.graph = graph;
        this.symbolCache = symbolCache;
    }

    private static isDocumentStale(
        doc: vscode.TextDocument | undefined,
        expectedVersion: number | undefined
    ): boolean {
        if (!doc) {
            return false;
        }
        if (doc.isClosed) {
            return true;
        }
        return expectedVersion !== undefined && doc.version !== expectedVersion;
    }

    /**
     * Rename a step and all its usages.
     * Supports cooperative cancellation and aborts without partial edits if cancelled
     * or if any involved document changes while workspace usages are being resolved.
     * @param document The document where the rename was initiated
     * @param position The position of the cursor
     * @param newName The new name for the step
     * @param token Optional cancellation token
     * @returns A WorkspaceEdit containing the changes, or undefined if cancelled/aborted
     */
    public async renameStep(
        document: vscode.TextDocument,
        position: vscode.Position,
        newName: string,
        token?: vscode.CancellationToken
    ): Promise<vscode.WorkspaceEdit | undefined> {
        if (token?.isCancellationRequested) {
            return undefined;
        }
        const initialSourceVersion = document.version;
        if (StepRefactoringService.isDocumentStale(document, initialSourceVersion)) {
            return undefined;
        }
        if (!vscode.workspace.isTrusted) {
            vscode.window.showWarningMessage('Renaming steps modifies Python code and requires Workspace Trust.');
            return undefined;
        }
        const trimmedNewName = (newName ?? '').trim();
        if (!trimmedNewName) {
            vscode.window.showWarningMessage('Step rename cancelled: new step name cannot be empty.');
            return undefined;
        }

        await this.graph.initialize(token); // Ensure graph is ready
        if (token?.isCancellationRequested || StepRefactoringService.isDocumentStale(document, initialSourceVersion)) {
            return undefined;
        }

        const generation = this.graph.currentGeneration;
        const edit = new vscode.WorkspaceEdit();
        const uriStr = ResourceIdentity.getCanonicalUriString(document.uri);
        const lowerPath = (document.uri.path || document.uri.fsPath || '').toLowerCase();
        const touchedDocs: Array<{ doc: vscode.TextDocument; version: number | undefined }> = [
            { doc: document, version: initialSourceVersion }
        ];
        let targetDefNode: StepDefNode | undefined;

        if (lowerPath.endsWith('.feature')) {
            const stepId = `${uriStr}:${position.line + 1}`;
            const stepNode = generation.getAllStepNodes().find(n => n.id === stepId);
            if (stepNode?.resolutionStatus === 'ambiguous') {
                vscode.window.showWarningMessage('Cannot safely rename an ambiguous step that matches multiple step definitions.');
                return undefined;
            }
            if (stepNode?.resolutionStatus === 'unsupported') {
                vscode.window.showWarningMessage('Cannot safely rename a step backed by an unsupported or dynamic matcher.');
                return undefined;
            }
            if (stepNode && stepNode.definitionId) {
                targetDefNode = generation.getAllStepDefNodes().find(n => n.id === stepNode.definitionId);
            }
        } else if (isPythonResourceUri(document.uri)) {
            if (typeof document.getText === 'function') {
                const resolved = resolvePythonPatternAtPosition(document.getText(), position);
                if (resolved.kind === 'unsupported') {
                    vscode.window.showWarningMessage('Cannot safely rename a step backed by an unsupported or dynamic matcher.');
                    return undefined;
                }
                if (resolved.kind !== 'valid') {
                    return undefined;
                }
                targetDefNode = generation.getAllStepDefNodes().find(
                    n => n.id === `${uriStr}:${resolved.decorator.startLine}`
                );
            } else {
                const cachedDefs = await this.symbolCache.getAllStepDefinitions(undefined, undefined, token);
                if (token?.isCancellationRequested || StepRefactoringService.isDocumentStale(document, initialSourceVersion)) {
                    return undefined;
                }
                const sameFileDefs = cachedDefs.filter(d => ResourceIdentity.getCanonicalUriString(d.uri) === uriStr);
                const matched = sameFileDefs.find(d => d.decoratorRange.contains(position));
                if (matched) {
                    targetDefNode = generation.getAllStepDefNodes().find(
                        n => n.id === `${uriStr}:${matched.decoratorRange.start.line}`
                    );
                }
                if (!targetDefNode) {
                    const allDefs = generation.getAllStepDefNodes().filter(n => n.uri === uriStr);
                    targetDefNode = allDefs.find(n => position.line === n.line);
                }
            }
        }

        if (token?.isCancellationRequested || StepRefactoringService.isDocumentStale(document, initialSourceVersion)) {
            return undefined;
        }
        if (!targetDefNode || targetDefNode.evaluable === false) {
            return undefined;
        }

        // 1. Update Python Definition (replacing only the exact pattern literal span)
        const cachedDefs = await this.symbolCache.getAllStepDefinitions(undefined, undefined, token);
        if (
            token?.isCancellationRequested ||
            StepRefactoringService.isDocumentStale(document, initialSourceVersion) ||
            this.graph.currentGeneration.version !== generation.version
        ) {
            return undefined;
        }
        const defDetails = cachedDefs.find(d => `${ResourceIdentity.getCanonicalUriString(d.uri)}:${d.decoratorRange.start.line}` === targetDefNode!.id);
        let liveDecorator: TokenizedDecorator | undefined;
        let liveDecoratorLineOffset = 0;

        if (defDetails) {
            const doc = await vscode.workspace.openTextDocument(defDetails.uri);
            if (token?.isCancellationRequested || StepRefactoringService.isDocumentStale(document, initialSourceVersion)) {
                return undefined;
            }
            const defDocVersion = doc.version;
            if (StepRefactoringService.isDocumentStale(doc, defDocVersion)) {
                return undefined;
            }
            touchedDocs.push({ doc, version: defDocVersion });

            const startLine = defDetails.decoratorRange.start.line;
            const endLine = defDetails.decoratorRange.end.line;

            if (typeof doc.getText === 'function') {
                const fullDecorators = parsePythonDecorators(doc.getText());
                liveDecorator = fullDecorators.find(d => d.startLine === startLine);
            }

            if (!liveDecorator && typeof doc.lineAt === 'function') {
                const sliceLines: string[] = [];
                for (let l = startLine; l <= endLine; l++) {
                    sliceLines.push(doc.lineAt(l).text);
                }
                const sliceDecorators = parsePythonDecorators(sliceLines.join('\n'));
                liveDecorator = sliceDecorators.find(d => d.startLine === 0);
                if (liveDecorator) {
                    liveDecoratorLineOffset = startLine;
                }
            }

            if (!liveDecorator || !liveDecorator.isStringLiteral || !liveDecorator.patternSpan || !liveDecorator.literalSpan) {
                vscode.window.showWarningMessage(
                    'Safe step rename aborted: the Python step decorator is no longer a static string literal.'
                );
                return undefined;
            }

            const encoded = encodePythonPatternForLiteral(trimmedNewName, {
                prefix: liveDecorator.stringPrefix ?? '',
                quoteDelimiter: liveDecorator.quoteDelimiter ?? "'",
                isRaw: Boolean(liveDecorator.isRawString)
            });
            const targetRange = encoded.mode === 'inner'
                ? spanToRange(liveDecorator.patternSpan, liveDecoratorLineOffset)
                : spanToRange(liveDecorator.literalSpan, liveDecoratorLineOffset);

            edit.replace(defDetails.uri, targetRange, encoded.text);
        }

        // 2. Update Feature Usages (strictly scoped to the same workspace root)
        const isAllowed = createWorkspaceScopePredicate(document.uri);
        const rawUsages = generation.getUsages(targetDefNode.id);
        const usages = isAllowed
            ? rawUsages.filter(u => isAllowed(vscode.Uri.parse(u.uri)))
            : rawUsages;
        const uniqueScenarios = new Set<string>();
        const uniqueFeatures = new Set<string>();

        const rawOldPattern = liveDecorator?.argumentText ?? defDetails?.rawPattern ?? targetDefNode.pattern;
        const isRawOldPattern = liveDecorator?.isRawString ?? defDetails?.isRawString ?? targetDefNode.isRawString ?? true;
        const oldPattern = unescapePythonStringLiteral(rawOldPattern, isRawOldPattern);
        const matcherType = (defDetails?.matcherType ?? targetDefNode.matcherType ?? 'parse') as StepMatcherType;
        const customTypes = typeof this.symbolCache.getCustomTypes === 'function'
            ? this.symbolCache.getCustomTypes(document.uri)
            : undefined;

        for (const usage of usages) {
            if (
                token?.isCancellationRequested ||
                this.graph.currentGeneration.version !== generation.version ||
                touchedDocs.some(entry => StepRefactoringService.isDocumentStale(entry.doc, entry.version))
            ) {
                return undefined;
            }

            uniqueFeatures.add(usage.uri);
            if (usage.parent) {
                uniqueScenarios.add(usage.parent);
            }

            const usageUri = vscode.Uri.parse(usage.uri);
            const usageDoc = await vscode.workspace.openTextDocument(usageUri);
            if (
                token?.isCancellationRequested ||
                this.graph.currentGeneration.version !== generation.version
            ) {
                return undefined;
            }
            const usageDocVersion = usageDoc.version;
            if (StepRefactoringService.isDocumentStale(usageDoc, usageDocVersion)) {
                return undefined;
            }
            if (!touchedDocs.some(entry => entry.doc === usageDoc)) {
                touchedDocs.push({ doc: usageDoc, version: usageDocVersion });
            }

            const targetUsageUri = usageDoc.uri ?? usageUri;
            const lineIdx = toZeroBasedUsageLine(usage);
            if (lineIdx < 0 || (typeof usageDoc.lineCount === 'number' && lineIdx >= usageDoc.lineCount)) {
                continue;
            }
            const lineText = usageDoc.lineAt(lineIdx).text;

            // Replace the text after the keyword, preserving concrete argument values and outline `<placeholders>`
            const stepText = usage.text;
            const rewrittenStepText = rewriteStepUsageForRename(oldPattern, trimmedNewName, matcherType, stepText, customTypes);
            if (rewrittenStepText === null) {
                vscode.window.showWarningMessage(
                    'Safe step rename aborted: parameterized or regex placeholders could not be preserved without overwriting concrete step arguments.'
                );
                return undefined;
            }

            if (!isPythonResourceUri(targetUsageUri)) {
                const usageDialect = dialectService.getDialect(usageDoc);
                const span = resolveDialectStepTextSpan(lineText, usageDialect, stepText, usage.keyword);
                if (span) {
                    edit.replace(targetUsageUri, new vscode.Range(lineIdx, span.startCol, lineIdx, span.endCol), rewrittenStepText);
                    continue;
                }
            }

            // Fallback for Python `context.execute_steps(...)` usages or minimal test mocks
            const keyword = usage.keyword.trim();
            const keywordIdx = keyword ? lineText.indexOf(keyword) : -1;
            const searchStartIdx = keywordIdx !== -1 ? keywordIdx + keyword.length : 0;
            const textStartIdx = lineText.indexOf(stepText, searchStartIdx);

            if (textStartIdx !== -1) {
                edit.replace(targetUsageUri, new vscode.Range(lineIdx, textStartIdx, lineIdx, textStartIdx + stepText.length), rewrittenStepText);
            }
        }

        // Final cancellation, graph generation, and document freshness check before returning any edit
        if (
            token?.isCancellationRequested ||
            this.graph.currentGeneration.version !== generation.version ||
            touchedDocs.some(entry => StepRefactoringService.isDocumentStale(entry.doc, entry.version))
        ) {
            return undefined;
        }

        // 3. Progressive Disclosure / Impact Analysis Warning
        // If graph is still initializing or out of sync, unique counts might be 0, so we just do a simple replacement.
        // If impact is high (many scenarios or across features), force VS Code Refactor Preview.
        const isHighImpact = uniqueScenarios.size > 3 || uniqueFeatures.size > 1;

        if (isHighImpact && usages.length > 0) {
            const metadata: vscode.WorkspaceEditEntryMetadata = {
                needsConfirmation: true,
                label: `High Impact Rename: ${uniqueScenarios.size} scenarios across ${uniqueFeatures.size} features`
            };

            const finalEdit = new vscode.WorkspaceEdit();
            for (const [uri, textEdits] of edit.entries()) {
                for (const textEdit of textEdits) {
                    finalEdit.replace(uri, textEdit.range, textEdit.newText, metadata);
                }
            }
            if (
                token?.isCancellationRequested ||
                this.graph.currentGeneration.version !== generation.version ||
                touchedDocs.some(entry => StepRefactoringService.isDocumentStale(entry.doc, entry.version))
            ) {
                return undefined;
            }
            return finalEdit;
        }

        return edit;
    }

    /**
     * Extract a selected block of steps into a single step definition.
     * Supports cooperative cancellation and aborts cleanly if source or target documents change mid-operation.
     */
    public async extractStep(
        document: vscode.TextDocument,
        range: vscode.Range,
        newName: string,
        targetPythonUri?: vscode.Uri,
        token?: vscode.CancellationToken
    ): Promise<vscode.WorkspaceEdit | undefined> {
        if (token?.isCancellationRequested) {
            return undefined;
        }
        if (!requireWorkspaceTrust('refactoring')) {
            return undefined;
        }
        const cleanNewName = newName.replace(/[\r\n]+/g, ' ').trim();
        if (!cleanNewName) {
            return undefined;
        }
        const initialDocVersion = document.version;
        if (StepRefactoringService.isDocumentStale(document, initialDocVersion)) {
            return undefined;
        }

        const edit = new vscode.WorkspaceEdit();
        
        // 1. Get original text
        const originalText = document.getText(range);
        
        // Infer semantic type and localized Gherkin keyword using the document's active dialect
        const dialect = dialectService.getDialect(document);
        const stepRegex = dialectService.getStepRegex(dialect);
        let keyword: 'given' | 'when' | 'then' | 'step' = 'step';
        let featureKeyword = '*';

        const firstLine = originalText.split(/\r?\n/).find(l => l.trim().length > 0) || '';
        const stepMatch = firstLine.match(stepRegex);
        if (stepMatch) {
            const matchedKw = stepMatch[1];
            const directType = dialectService.resolveKeywordSemanticType(matchedKw, dialect, 'step');
            const resolvedType = directType !== 'step'
                ? directType
                : dialectService.resolveDocumentLineSemanticType(document, range.start.line);
            if (resolvedType === 'given' || resolvedType === 'when' || resolvedType === 'then') {
                keyword = resolvedType;
                featureKeyword = dialectService.getPrimaryKeyword(dialect, resolvedType);
            }
        }

        // 2. Replace feature file lines with new step
        const leadingWhitespaceMatch = originalText.match(/^([ \t]*)/);
        const leadingWhitespace = leadingWhitespaceMatch ? leadingWhitespaceMatch[1] : '';
        const separator = featureKeyword.endsWith("'") ? '' : ' ';
        const newStepLine = `${leadingWhitespace}${featureKeyword}${separator}${cleanNewName}`;
        edit.replace(document.uri, range, newStepLine);

        // 3. Create Python stub
        let pyDoc: vscode.TextDocument | undefined;
        let pyDocVersion: number | undefined;
        if (targetPythonUri) {
            if (token?.isCancellationRequested) {
                return undefined;
            }
            pyDoc = await vscode.workspace.openTextDocument(targetPythonUri);
            pyDocVersion = pyDoc.version;
            if (
                token?.isCancellationRequested ||
                StepRefactoringService.isDocumentStale(document, initialDocVersion) ||
                StepRefactoringService.isDocumentStale(pyDoc, pyDocVersion)
            ) {
                return undefined;
            }
            const pyContent = typeof pyDoc.getText === 'function' ? pyDoc.getText() : '';
            const activeMatcher = detectActiveStepMatcher(pyContent);
            const effectiveMatcher = activeMatcher === 're' || activeMatcher === 'cfparse' ? activeMatcher : 'parse';
            const effectivePattern = effectiveMatcher === 're'
                ? `^${escapeRegexLiteral(cleanNewName)}$`
                : cleanNewName.replace(/\{/g, '{{').replace(/\}/g, '}}');

            if (hasExistingStepDefinition(pyContent, effectivePattern, keyword, effectiveMatcher, cleanNewName)) {
                vscode.window.showWarningMessage(
                    `A matching @${keyword} step definition already exists in ${SourceLocationPresenter.formatShort(targetPythonUri)}.`
                );
                return undefined;
            }

            const decoratorLiteral = effectiveMatcher === 're'
                ? serializeToPythonRegexLiteral(effectivePattern)
                : formatPythonStringLiteral(effectivePattern, false);
            const funcName = resolveUniquePythonFunctionName(generateStepFunctionName(cleanNewName), pyContent);

            // Indent and safely escape the original text for the triple-quoted string
            const indentedOriginal = originalText
                .replace(/\r\n/g, '\n')
                .replace(/\r/g, '\n')
                .split('\n')
                .map(line => `        ${line.trim()}`)
                .join('\n');
            const safeExecuteBody = encodeTripleSingleQuotedBody(indentedOriginal);
            const newPyCode = `\n\n@${keyword}(${decoratorLiteral})\ndef ${funcName}(context):\n    context.execute_steps(u'''\n${safeExecuteBody}\n    ''')\n`;
            
            const eof = new vscode.Position(pyDoc.lineCount ?? 0, 0);
            edit.insert(targetPythonUri, eof, newPyCode);
        }

        if (
            token?.isCancellationRequested ||
            StepRefactoringService.isDocumentStale(document, initialDocVersion) ||
            StepRefactoringService.isDocumentStale(pyDoc, pyDocVersion)
        ) {
            return undefined;
        }
        
        return edit;
    }



}
