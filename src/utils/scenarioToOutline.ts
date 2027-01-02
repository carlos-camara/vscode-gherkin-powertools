import * as vscode from 'vscode';
import type { Dialect } from '@cucumber/gherkin';
import { SymbolCache } from '../cache';
import { dialectService } from '../dialect';
import { computeStepParameterSpans } from '../inlayHints';

export type ExtractedLiteralKind = 'double-quoted' | 'single-quoted' | 'number';

export interface ExtractedStepLiteral {
    readonly kind: ExtractedLiteralKind;
    readonly value: string;
    /** Start offset within `stepText` to replace with `<placeholder>` (inside quotes for quoted strings). */
    readonly replaceStart: number;
    /** End offset within `stepText` to replace with `<placeholder>` (inside quotes for quoted strings). */
    readonly replaceEnd: number;
    /** Outer start offset within `stepText` (includes surrounding quotes for quoted strings). */
    readonly outerStart: number;
    /** Outer end offset within `stepText` (includes surrounding quotes for quoted strings). */
    readonly outerEnd: number;
}

export interface OutlineExampleColumn {
    readonly name: string;
    readonly value: string;
    readonly escapedValue: string;
}

export interface ConvertScenarioToOutlineResult {
    readonly edit: vscode.WorkspaceEdit;
    readonly outlineKeyword: string;
    readonly examplesKeyword: string;
    readonly scenarioLine: number;
    readonly columns: readonly OutlineExampleColumn[];
    readonly extractedLiteralCount: number;
}

type BlockKind = 'feature' | 'rule' | 'background' | 'scenario' | 'scenarioOutline' | 'examples';

interface ScenarioStepInfo {
    readonly line: number;
    readonly stepTextStartCol: number;
    readonly stepText: string;
    readonly semanticType: 'given' | 'when' | 'then' | 'step';
}

interface EnclosingPlainScenario {
    readonly headerLine: number;
    readonly keywordStartCol: number;
    readonly keywordEndCol: number;
    readonly scenarioIndent: string;
    readonly scenarioTitle: string;
    readonly steps: readonly ScenarioStepInfo[];
    readonly lastContentLine: number;
    readonly endLineExclusive: number;
}

const OUTLINE_PLACEHOLDER_TOKEN_RE = /^<([^<>\s][^<>]*)>/;
const OUTLINE_PLACEHOLDER_GLOBAL_RE = /<([^<>\s][^<>]*)>/g;
const NUMBER_LITERAL_RE = /^-?\d+(?:\.\d+)?/;
const WORD_OR_IDENT_CHAR_RE = /[A-Za-z0-9_]/;
const NUMBER_PRECEDING_ALLOWED_RE = /^[\s([$€£¥=]$/;
const NUMBER_FOLLOWING_ALLOWED_RE = /^[\s,;)\]%!?]$/;
const SINGLE_QUOTE_PRECEDING_ALLOWED_RE = /^[\s([,:;=]$/;
const SINGLE_QUOTE_FOLLOWING_ALLOWED_RE = /^[\s.,;:)\]!?]$/;
const DOCSTRING_FENCE_RE = /^(\s*)(`{3,}|"{3,})/;

function getDocStringFence(lineText: string): { readonly char: string; readonly length: number } | undefined {
    const match = lineText.match(DOCSTRING_FENCE_RE);
    if (!match || !match[2]) {
        return undefined;
    }
    return { char: match[2][0], length: match[2].length };
}

function classifyBlockHeader(
    lineText: string,
    dialect: Dialect
): { readonly kind: BlockKind; readonly keyword: string; readonly indent: string; readonly title: string } | undefined {
    const entries: Array<{ kind: BlockKind; keyword: string }> = [];
    const addKeywords = (kind: BlockKind, list: readonly string[] | undefined): void => {
        for (const raw of list || []) {
            const kw = raw.trim();
            if (kw.length > 0) {
                entries.push({ kind, keyword: kw });
            }
        }
    };

    addKeywords('scenarioOutline', dialect.scenarioOutline);
    addKeywords('scenario', dialect.scenario);
    addKeywords('background', dialect.background);
    addKeywords('examples', dialect.examples);
    addKeywords('feature', dialect.feature);
    addKeywords('rule', dialect.rule);

    // Longest keywords first so "Scenario Outline" always matches before "Scenario".
    entries.sort((a, b) => b.keyword.length - a.keyword.length);

    const indentMatch = lineText.match(/^(\s*)/);
    const indent = indentMatch ? indentMatch[1] : '';
    const trimmed = lineText.slice(indent.length);
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('@') || trimmed.startsWith('|')) {
        return undefined;
    }

    for (const entry of entries) {
        if (!trimmed.startsWith(entry.keyword)) {
            continue;
        }
        const rest = trimmed.slice(entry.keyword.length);
        const colonMatch = rest.match(/^\s*:(.*)$/);
        if (colonMatch) {
            return {
                kind: entry.kind,
                keyword: entry.keyword,
                indent,
                title: (colonMatch[1] || '').trim()
            };
        }
    }

    return undefined;
}

function findClosingDoubleQuote(text: string, openIndex: number): number {
    for (let i = openIndex + 1; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\\') {
            i++;
            continue;
        }
        if (ch === '"') {
            return i;
        }
    }
    return -1;
}

function findClosingSingleQuote(text: string, openIndex: number): number {
    for (let i = openIndex + 1; i < text.length; i++) {
        const ch = text[i];
        if (ch === '\\') {
            i++;
            continue;
        }
        if (ch === "'") {
            const nextCh = i + 1 < text.length ? text[i + 1] : '';
            if (!nextCh || SINGLE_QUOTE_FOLLOWING_ALLOWED_RE.test(nextCh)) {
                return i;
            }
        }
    }
    return -1;
}

/**
 * Linear O(N) scanner that extracts double-quoted strings, standalone single-quoted strings,
 * and standalone numeric literals from a Gherkin step text while skipping existing
 * `<placeholders>`, contractions (`don't`, `user's`), identifiers (`v2`, `item_1`),
 * dates/versions (`2026-12-24`, `1.2.3`), and padded quoted strings whose whitespace
 * would not round-trip losslessly through Gherkin `Examples:` cells.
 */
export function extractStepLiterals(stepText: string): ExtractedStepLiteral[] {
    const literals: ExtractedStepLiteral[] = [];

    for (let i = 0; i < stepText.length; i++) {
        const ch = stepText[i];

        // 1. Skip existing Scenario Outline `<placeholder>` tokens verbatim
        if (ch === '<') {
            const placeholderMatch = stepText.slice(i).match(OUTLINE_PLACEHOLDER_TOKEN_RE);
            if (placeholderMatch) {
                i += placeholderMatch[0].length - 1;
                continue;
            }
        }

        // 2. Double-quoted string literal `"..."`
        if (ch === '"') {
            const closeIdx = findClosingDoubleQuote(stepText, i);
            if (closeIdx !== -1) {
                const inner = stepText.slice(i + 1, closeIdx);
                if (
                    inner.length > 0 &&
                    inner === inner.trim() &&
                    !OUTLINE_PLACEHOLDER_GLOBAL_RE.test(inner)
                ) {
                    OUTLINE_PLACEHOLDER_GLOBAL_RE.lastIndex = 0;
                    literals.push({
                        kind: 'double-quoted',
                        value: inner,
                        replaceStart: i + 1,
                        replaceEnd: closeIdx,
                        outerStart: i,
                        outerEnd: closeIdx + 1
                    });
                }
                OUTLINE_PLACEHOLDER_GLOBAL_RE.lastIndex = 0;
                i = closeIdx;
                continue;
            }
        }

        // 3. Standalone single-quoted string literal `'...'` (ignoring contractions like `don't` / `user's`)
        if (ch === "'") {
            const prevCh = i > 0 ? stepText[i - 1] : '';
            if (!prevCh || SINGLE_QUOTE_PRECEDING_ALLOWED_RE.test(prevCh)) {
                const closeIdx = findClosingSingleQuote(stepText, i);
                if (closeIdx !== -1) {
                    const inner = stepText.slice(i + 1, closeIdx);
                    if (
                        inner.length > 0 &&
                        inner === inner.trim() &&
                        !OUTLINE_PLACEHOLDER_GLOBAL_RE.test(inner)
                    ) {
                        OUTLINE_PLACEHOLDER_GLOBAL_RE.lastIndex = 0;
                        literals.push({
                            kind: 'single-quoted',
                            value: inner,
                            replaceStart: i + 1,
                            replaceEnd: closeIdx,
                            outerStart: i,
                            outerEnd: closeIdx + 1
                        });
                    }
                    OUTLINE_PLACEHOLDER_GLOBAL_RE.lastIndex = 0;
                    i = closeIdx;
                    continue;
                }
            }
        }

        // 4. Standalone numeric literal (`42`, `10.0`, `-3.5`, `$19.99`, `15%`)
        const startsNumber =
            (ch >= '0' && ch <= '9') ||
            (ch === '-' && i + 1 < stepText.length && stepText[i + 1] >= '0' && stepText[i + 1] <= '9');
        if (startsNumber) {
            const prevCh = i > 0 ? stepText[i - 1] : '';
            const prevAllowed = !prevCh || NUMBER_PRECEDING_ALLOWED_RE.test(prevCh);
            if (prevAllowed) {
                const numMatch = stepText.slice(i).match(NUMBER_LITERAL_RE);
                if (numMatch) {
                    const rawNum = numMatch[0];
                    const afterIdx = i + rawNum.length;
                    const nextCh = afterIdx < stepText.length ? stepText[afterIdx] : '';
                    const afterNextCh = afterIdx + 1 < stepText.length ? stepText[afterIdx + 1] : '';

                    // Reject dates (`2026-12-24`), times (`10:30`), versions (`1.2.3`), paths (`1/2`), or identifiers (`2px`, `2_foo`)
                    const isTrailingSentencePeriod =
                        nextCh === '.' && (!afterNextCh || /\s/.test(afterNextCh));
                    const isNegativeRangeOrDateDash = nextCh === '-';
                    const nextAllowed =
                        !nextCh ||
                        isTrailingSentencePeriod ||
                        (!isNegativeRangeOrDateDash &&
                            !WORD_OR_IDENT_CHAR_RE.test(nextCh) &&
                            nextCh !== '.' &&
                            nextCh !== ':' &&
                            nextCh !== '/' &&
                            NUMBER_FOLLOWING_ALLOWED_RE.test(nextCh));

                    if (nextAllowed) {
                        literals.push({
                            kind: 'number',
                            value: rawNum,
                            replaceStart: i,
                            replaceEnd: afterIdx,
                            outerStart: i,
                            outerEnd: afterIdx
                        });
                        i = afterIdx - 1;
                        continue;
                    }
                }
            }
        }
    }

    return literals;
}

/**
 * Escapes backslashes, pipes, and control newlines for safe placement inside a Gherkin `Examples:` cell.
 */
export function escapeGherkinTableCell(value: string): string {
    return value
        .replace(/\\/g, '\\\\')
        .replace(/\|/g, '\\|')
        .replace(/\r?\n/g, '\\n');
}

function sanitizePlaceholderName(rawName: string): string | undefined {
    const cleaned = rawName
        .trim()
        .replace(/[^A-Za-z0-9_]+/g, '_')
        .replace(/_+/g, '_')
        .replace(/^_|_$/g, '');
    return cleaned.length > 0 ? cleaned : undefined;
}

function findEnclosingPlainScenario(
    document: vscode.TextDocument,
    range: vscode.Range,
    dialect: Dialect
): EnclosingPlainScenario | undefined {
    const lineCount = document.lineCount;
    if (lineCount <= 0 || range.start.line < 0 || range.end.line >= lineCount) {
        return undefined;
    }

    const stepRegex = dialectService.getStepRegex(dialect);
    let activeFence: { readonly char: string; readonly length: number } | undefined;

    let currentBlockKind: BlockKind | undefined;
    let currentHeaderLine = -1;
    let currentKeywordStart = 0;
    let currentKeywordEnd = 0;
    let currentIndent = '';
    let currentTitle = '';
    let currentHasExamples = false;
    let currentLastContentLine = -1;
    let currentSteps: ScenarioStepInfo[] = [];
    let currentSemanticType: 'given' | 'when' | 'then' | 'step' = 'step';

    const finalizeCandidate = (endLineExclusive: number): EnclosingPlainScenario | undefined => {
        if (
            currentBlockKind !== 'scenario' ||
            currentHeaderLine < 0 ||
            currentHasExamples ||
            currentSteps.length === 0
        ) {
            return undefined;
        }
        // Selection must stay within this scenario's header..lastContentLine span
        const maxSelectableLine = Math.max(currentHeaderLine, currentLastContentLine);
        if (range.start.line < currentHeaderLine || range.end.line > maxSelectableLine) {
            return undefined;
        }
        return {
            headerLine: currentHeaderLine,
            keywordStartCol: currentKeywordStart,
            keywordEndCol: currentKeywordEnd,
            scenarioIndent: currentIndent,
            scenarioTitle: currentTitle,
            steps: currentSteps,
            lastContentLine: currentLastContentLine,
            endLineExclusive
        };
    };

    for (let lineIdx = 0; lineIdx < lineCount; lineIdx++) {
        const lineText = document.lineAt(lineIdx).text;
        const trimmed = lineText.trim();

        const fence = getDocStringFence(lineText);
        if (activeFence) {
            if (currentBlockKind === 'scenario') {
                currentLastContentLine = lineIdx;
            }
            if (fence && fence.char === activeFence.char && fence.length >= activeFence.length && trimmed === fence.char.repeat(fence.length)) {
                activeFence = undefined;
            }
            continue;
        }

        if (fence) {
            activeFence = fence;
            if (currentBlockKind === 'scenario') {
                currentLastContentLine = lineIdx;
            }
            continue;
        }

        const header = classifyBlockHeader(lineText, dialect);
        if (header) {
            if (header.kind === 'examples' && currentBlockKind === 'scenario') {
                currentHasExamples = true;
                continue;
            }

            const matched = finalizeCandidate(lineIdx);
            if (matched) {
                return matched;
            }

            currentBlockKind = header.kind;
            currentHeaderLine = lineIdx;
            currentKeywordStart = header.indent.length;
            currentKeywordEnd = header.indent.length + header.keyword.length;
            currentIndent = header.indent;
            currentTitle = header.title;
            currentHasExamples = false;
            currentLastContentLine = lineIdx;
            currentSteps = [];
            currentSemanticType = 'step';
            continue;
        }

        if (currentBlockKind !== 'scenario' || currentHasExamples) {
            continue;
        }

        // Ignore blank lines, comments, and tag lines for `lastContentLine` so trailing tags/comments
        // belonging to the next Scenario or Rule remain untouched below the inserted Examples table.
        if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith('@')) {
            continue;
        }

        if (trimmed.startsWith('|')) {
            currentLastContentLine = lineIdx;
            continue;
        }

        const stepMatch = lineText.match(stepRegex);
        if (stepMatch && stepMatch[1] !== undefined) {
            const rawKeyword = stepMatch[1];
            const rawStepBody = stepMatch[2] ?? '';
            const stepText = rawStepBody.trimEnd();
            const keywordEndOffset = lineText.indexOf(rawKeyword) + rawKeyword.length;
            const leadingSpaces = rawStepBody.length - rawStepBody.trimStart().length;
            const stepTextStartCol = keywordEndOffset + leadingSpaces;
            const normalizedStepText = stepText.trimStart();

            currentSemanticType = dialectService.resolveKeywordSemanticType(
                rawKeyword,
                dialect,
                currentSemanticType
            );
            currentLastContentLine = lineIdx;

            if (normalizedStepText.length > 0) {
                currentSteps.push({
                    line: lineIdx,
                    stepTextStartCol,
                    stepText: normalizedStepText,
                    semanticType: currentSemanticType
                });
            }
            continue;
        }

        // Scenario narrative description line (before steps)
        if (currentSteps.length === 0) {
            currentLastContentLine = lineIdx;
        }
    }

    return finalizeCandidate(lineCount);
}

function inferParameterNamesForStep(
    step: ScenarioStepInfo,
    literals: readonly ExtractedStepLiteral[],
    documentUri: vscode.Uri,
    symbolCache?: SymbolCache
): Map<number, string> {
    const inferred = new Map<number, string>();
    if (!symbolCache || literals.length === 0) {
        return inferred;
    }

    const defs = symbolCache.getStepDefinitionsIfReady(step.stepText, step.semanticType, documentUri);
    if (defs.length !== 1) {
        return inferred;
    }

    const customTypes = typeof symbolCache.getCustomTypes === 'function'
        ? symbolCache.getCustomTypes(documentUri)
        : undefined;
    const spans = computeStepParameterSpans(step.stepText, defs[0], customTypes);
    if (spans.length === 0) {
        return inferred;
    }

    for (let i = 0; i < literals.length; i++) {
        const lit = literals[i];
        const matchingSpan = spans.find(
            s =>
                (s.startOffset === lit.replaceStart && s.endOffset === lit.replaceEnd) ||
                (s.startOffset === lit.outerStart && s.endOffset === lit.outerEnd)
        );
        if (matchingSpan) {
            const sanitized = sanitizePlaceholderName(matchingSpan.name);
            if (sanitized) {
                inferred.set(i, sanitized);
            }
        }
    }

    return inferred;
}

function detectDocumentEol(document: vscode.TextDocument): string {
    if (document.eol === vscode.EndOfLine.CRLF) {
        return '\r\n';
    }
    if (document.eol === vscode.EndOfLine.LF) {
        return '\n';
    }
    return document.getText().includes('\r\n') ? '\r\n' : '\n';
}

function computeExamplesIndentation(
    document: vscode.TextDocument,
    scenario: EnclosingPlainScenario
): { readonly examplesIndent: string; readonly tableIndent: string } {
    const firstStepLine = scenario.steps[0]?.line;
    const firstStepText = firstStepLine !== undefined ? document.lineAt(firstStepLine).text : '';
    const stepIndentMatch = firstStepText.match(/^(\s*)/);
    const detectedStepIndent = stepIndentMatch ? stepIndentMatch[1] : '';

    const indentUnit = detectedStepIndent.startsWith('\t') ? '\t' : '  ';
    const examplesIndent =
        detectedStepIndent.length > scenario.scenarioIndent.length
            ? detectedStepIndent
            : `${scenario.scenarioIndent}${indentUnit}`;
    const tableIndent = `${examplesIndent}${indentUnit}`;
    return { examplesIndent, tableIndent };
}

function formatAlignedExamplesBlock(
    examplesKeyword: string,
    columns: readonly OutlineExampleColumn[],
    examplesIndent: string,
    tableIndent: string,
    eol: string
): string {
    const widths = columns.map(col => Math.max(col.name.length, col.escapedValue.length));
    const headerRow = `${tableIndent}| ${columns.map((c, idx) => c.name.padEnd(widths[idx])).join(' | ')} |`;
    const valueRow = `${tableIndent}| ${columns.map((c, idx) => c.escapedValue.padEnd(widths[idx])).join(' | ')} |`;
    return `${examplesIndent}${examplesKeyword}:${eol}${headerRow}${eol}${valueRow}`;
}

/**
 * Builds an in-memory `WorkspaceEdit` that converts the plain `Scenario` enclosing `range`
 * into a dialect-aware `Scenario Outline`, replacing extracted step literals with `<placeholders>`
 * and generating an aligned `Examples:` table.
 *
 * Returns `undefined` when the cursor is not inside a convertible plain `Scenario`, or when
 * the cursor is inside a step line of a scenario that has no extractable literals.
 */
export function buildConvertScenarioToOutlineEdit(
    document: vscode.TextDocument,
    range: vscode.Range,
    options?: {
        readonly symbolCache?: SymbolCache;
        readonly skipIfZeroLiterals?: boolean;
    }
): ConvertScenarioToOutlineResult | undefined {
    const dialect = dialectService.getDialect(document);
    const scenario = findEnclosingPlainScenario(document, range, dialect);
    if (!scenario) {
        return undefined;
    }

    // Collect existing `<placeholders>` so newly generated column names never collide.
    const usedNames = new Set<string>();
    const collectExistingPlaceholders = (text: string): void => {
        OUTLINE_PLACEHOLDER_GLOBAL_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = OUTLINE_PLACEHOLDER_GLOBAL_RE.exec(text)) !== null) {
            usedNames.add(match[1].trim());
        }
        OUTLINE_PLACEHOLDER_GLOBAL_RE.lastIndex = 0;
    };
    collectExistingPlaceholders(scenario.scenarioTitle);
    for (const step of scenario.steps) {
        collectExistingPlaceholders(step.stepText);
    }

    const columns: OutlineExampleColumn[] = [];
    const placeholderByKey = new Map<string, string>();
    const stepReplacements: Array<{ readonly range: vscode.Range; readonly placeholder: string }> = [];
    let genericParamIndex = 1;

    const allocateUniqueName = (preferred?: string): string => {
        if (preferred) {
            if (!usedNames.has(preferred)) {
                usedNames.add(preferred);
                return preferred;
            }
            let suffix = 2;
            while (usedNames.has(`${preferred}_${suffix}`)) {
                suffix++;
            }
            const unique = `${preferred}_${suffix}`;
            usedNames.add(unique);
            return unique;
        }
        while (usedNames.has(`param${genericParamIndex}`)) {
            genericParamIndex++;
        }
        const genericName = `param${genericParamIndex++}`;
        usedNames.add(genericName);
        return genericName;
    };

    for (const step of scenario.steps) {
        const literals = extractStepLiterals(step.stepText);
        if (literals.length === 0) {
            continue;
        }
        const inferredNames = inferParameterNamesForStep(step, literals, document.uri, options?.symbolCache);

        for (let idx = 0; idx < literals.length; idx++) {
            const lit = literals[idx];
            const inferredName = inferredNames.get(idx);
            const dedupeKey = inferredName
                ? `named:${inferredName}:${lit.value}`
                : `anon:${lit.kind}:${lit.value}`;

            let placeholderName = placeholderByKey.get(dedupeKey);
            if (!placeholderName) {
                placeholderName = allocateUniqueName(inferredName);
                placeholderByKey.set(dedupeKey, placeholderName);
                columns.push({
                    name: placeholderName,
                    value: lit.value,
                    escapedValue: escapeGherkinTableCell(lit.value)
                });
            }

            const startCol = step.stepTextStartCol + lit.replaceStart;
            const endCol = step.stepTextStartCol + lit.replaceEnd;
            stepReplacements.push({
                range: new vscode.Range(step.line, startCol, step.line, endCol),
                placeholder: `<${placeholderName}>`
            });
        }
    }

    const extractedLiteralCount = stepReplacements.length;
    const isOnHeaderLine = range.start.line === scenario.headerLine;

    // On step lines, only surface the refactoring when there is at least one literal to extract.
    // On the `Scenario:` header line itself, allow scaffolding a starter `Examples:` table even with 0 literals.
    if (extractedLiteralCount === 0 && (options?.skipIfZeroLiterals || !isOnHeaderLine)) {
        return undefined;
    }

    const finalColumns: OutlineExampleColumn[] =
        columns.length > 0
            ? columns
            : [{ name: allocateUniqueName(), value: 'value', escapedValue: 'value' }];

    const outlineKeyword = dialectService.getPrimaryBlockKeyword(dialect, 'scenarioOutline');
    const examplesKeyword = dialectService.getPrimaryBlockKeyword(dialect, 'examples');
    const eol = detectDocumentEol(document);
    const { examplesIndent, tableIndent } = computeExamplesIndentation(document, scenario);

    const edit = new vscode.WorkspaceEdit();

    // 1. Replace `Scenario` keyword with localized `Scenario Outline` keyword
    const headerKeywordRange = new vscode.Range(
        scenario.headerLine,
        scenario.keywordStartCol,
        scenario.headerLine,
        scenario.keywordEndCol
    );
    edit.replace(document.uri, headerKeywordRange, outlineKeyword);

    // 2. Replace each extracted literal with its `<placeholder>`
    for (const rep of stepReplacements) {
        edit.replace(document.uri, rep.range, rep.placeholder);
    }

    // 3. Append the aligned `Examples:` table right after the last content line of the scenario
    const examplesBlock = formatAlignedExamplesBlock(
        examplesKeyword,
        finalColumns,
        examplesIndent,
        tableIndent,
        eol
    );
    const lastLineText = document.lineAt(scenario.lastContentLine).text;
    const nextLineIdx = scenario.lastContentLine + 1;
    const needsTrailingBlankLine =
        nextLineIdx < document.lineCount && document.lineAt(nextLineIdx).text.trim().length > 0;
    const insertText = `${eol}${eol}${examplesBlock}${needsTrailingBlankLine ? eol : ''}`;
    edit.insert(
        document.uri,
        new vscode.Position(scenario.lastContentLine, lastLineText.length),
        insertText
    );

    return {
        edit,
        outlineKeyword,
        examplesKeyword,
        scenarioLine: scenario.headerLine,
        columns: finalColumns,
        extractedLiteralCount
    };
}
