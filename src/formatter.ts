import * as vscode from 'vscode';
import { astRepository } from './ast';
import { parseGherkin } from './parser';
import { logger } from './logger';
import type { GherkinDocument, Scenario, Background, TableCell, Tag } from '@cucumber/messages';
import { ConfigurationService } from './configuration';
import {
    SemanticComparisonResult,
    compareSemanticGherkinAst,
    isLosslessJsonForFormatting
} from './utils/gherkinSemanticEquivalence';

export interface FormatterOptions {
    stepIndentation: number;
    alignTableToKeyword: boolean;
    docStrings?: { alignToKeyword: boolean, formatJson?: 'tagged' | 'auto' | 'off' };
    tagsFormat: 'wrap' | 'singleLine';
    tagsSort: 'preserve' | 'alphabetical';
    emptyLinesBetweenScenarios: number;
}

export type FormatDocumentOutcomeStatus =
    | 'unchanged'
    | 'changed'
    | 'disabled'
    | 'parse_error'
    | 'semantic_rejected'
    | 'cancelled';

export interface FormatDocumentResult {
    readonly status: FormatDocumentOutcomeStatus;
    readonly edits: vscode.TextEdit[];
    readonly reason?: string;
}

type InternalFormatOutcome =
    | { readonly kind: 'ok'; readonly lines: FormattedLine[]; readonly map: Map<number, NodeInfo>; readonly document: GherkinDocument }
    | { readonly kind: 'parse_error'; readonly reason: string }
    | { readonly kind: 'cancelled' };

interface NodeInfo {
    type: 'Feature' | 'Rule' | 'Scenario' | 'Background' | 'Step' | 'Examples' | 'TableRow' | 'DocString' | 'FormattedTags' | 'Skip' | 'Comment';
    indent: number;
    keyword?: string;
    cells?: readonly TableCell[];
    lines?: string[]; // for FormattedTags or DocString content
    emptyLinesBefore?: number;
    groupId?: string;
    mediaType?: string;
    originalEndLine?: number;
}

interface FormattedLine {
    text: string;
    originalLine: number;
}




export class GherkinFormattingEditProvider
    implements
        vscode.DocumentFormattingEditProvider,
        vscode.DocumentRangeFormattingEditProvider,
        vscode.OnTypeFormattingEditProvider {

    constructor(private configService: ConfigurationService) {}

    private getOptions(uri?: vscode.Uri): FormatterOptions {
        const config = this.configService.getConfiguration(uri);
        return {
            stepIndentation: config.indentation?.steps ?? 4,
            alignTableToKeyword: config.tables?.alignToKeyword ?? true,
            docStrings: { alignToKeyword: config.docStrings?.alignToKeyword ?? true, formatJson: config.docStrings?.formatJson ?? 'auto' },
            tagsFormat: config.tags?.format ?? 'wrap',
            tagsSort: config.tags?.sort ?? 'preserve',
            emptyLinesBetweenScenarios: config.emptyLines?.betweenScenarios ?? 1
        };
    }

    public async formatDocumentWithResult(
        document: vscode.TextDocument,
        _options: vscode.FormattingOptions,
        token: vscode.CancellationToken
    ): Promise<FormatDocumentResult> {
        const config = this.configService.getConfiguration(document.uri);
        if (config.formatter?.enabled === false) {
            return {
                status: 'disabled',
                edits: [],
                reason: 'Formatter is disabled by configuration.'
            };
        }
        if (token.isCancellationRequested) {
            return {
                status: 'cancelled',
                edits: [],
                reason: 'Formatting was cancelled.'
            };
        }

        const options = this.getOptions(document.uri);
        const text = document.getText();
        const hasBom = text.startsWith('\uFEFF');
        const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';
        const hasFinalNewline = text.endsWith('\n');

        const internalOutcome = await this.formatGherkinInternal(document, options, token);
        if (internalOutcome.kind === 'cancelled' || token.isCancellationRequested) {
            return {
                status: 'cancelled',
                edits: [],
                reason: 'Formatting was cancelled.'
            };
        }
        if (internalOutcome.kind === 'parse_error') {
            return {
                status: 'parse_error',
                edits: [],
                reason: internalOutcome.reason
            };
        }

        const formattedText = internalOutcome.lines.map(l => l.text).join(eol);
        const withFinalNewline = hasFinalNewline && !formattedText.endsWith(eol) ? formattedText + eol : formattedText;
        const finalText = hasBom && !withFinalNewline.startsWith('\uFEFF') ? '\uFEFF' + withFinalNewline : withFinalNewline;

        if (finalText === text) {
            return {
                status: 'unchanged',
                edits: []
            };
        }

        // Semantic safety guard: verify formatted output parses cleanly and preserves
        // exact Gherkin AST semantics before returning any document edit.
        const semanticCheck = await this.verifyFormattedDocumentSemantics(
            internalOutcome.document,
            finalText,
            options
        );
        if (!semanticCheck.equivalent) {
            const detail = semanticCheck.reason || 'Formatted output did not preserve Gherkin AST semantics.';
            logger.warn(`Formatter aborted non-destructively to preserve Gherkin semantics: ${detail}`);
            return {
                status: 'semantic_rejected',
                edits: [],
                reason: `Semantic verification failed: ${detail}`
            };
        }

        const lastLine = document.lineAt(document.lineCount - 1);
        const start = new vscode.Position(0, 0);
        const end = new vscode.Position(document.lineCount - 1, lastLine.text.length);
        const range = new vscode.Range(start, end);

        return {
            status: 'changed',
            edits: [vscode.TextEdit.replace(range, finalText)]
        };
    }

    public async provideDocumentFormattingEdits(
        document: vscode.TextDocument,
        options: vscode.FormattingOptions,
        token: vscode.CancellationToken
    ): Promise<vscode.TextEdit[]> {
        const result = await this.formatDocumentWithResult(document, options, token);
        return result.status === 'changed' ? result.edits : [];
    }

    /**
     * Verifies that formatted text parses with zero syntax errors and remains
     * semantically equivalent to `originalDocument` under `options`.
     */
    public async verifyFormattedDocumentSemantics(
        originalDocument: GherkinDocument,
        formattedText: string,
        options: FormatterOptions
    ): Promise<SemanticComparisonResult> {
        const reparsed = await parseGherkin(formattedText);
        if (!reparsed.document || reparsed.errors.length > 0) {
            return {
                equivalent: false,
                reason: reparsed.errors.length > 0
                    ? `Formatted output introduced syntax errors: ${reparsed.errors[0].message}`
                    : 'Formatted output failed to produce a valid Gherkin AST.'
            };
        }
        return compareSemanticGherkinAst(originalDocument, reparsed.document, {
            tagsSort: options.tagsSort,
            formatJson: options.docStrings?.formatJson ?? 'auto'
        });
    }

    public async provideDocumentRangeFormattingEdits(
        document: vscode.TextDocument,
        range: vscode.Range,
        _options: vscode.FormattingOptions,
        token: vscode.CancellationToken
    ): Promise<vscode.TextEdit[]> {
        const config = this.configService.getConfiguration(document.uri);
        if (config.formatter?.enabled === false) {
            return [];
        }
        const options = this.getOptions(document.uri);
        const eol = document.eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n';

        const internalOutcome = await this.formatGherkinInternal(document, options, token);
        if (internalOutcome.kind !== 'ok' || token.isCancellationRequested) return [];

        const { lines: formattedLines, map: astMap } = internalOutcome;

        if (document.lineCount === 0) {
            return [];
        }
        const maxLineIdx = document.lineCount - 1;
        const rawStart = range.start;
        const rawEnd = range.end;
        const isReversed =
            rawStart.line > rawEnd.line ||
            (rawStart.line === rawEnd.line && rawStart.character > rawEnd.character);
        const normStart = isReversed ? rawEnd : rawStart;
        const normEnd = isReversed ? rawStart : rawEnd;

        const clampedStartIdx = Math.max(0, Math.min(normStart.line, maxLineIdx));
        let clampedEndIdx = Math.max(clampedStartIdx, Math.min(normEnd.line, maxLineIdx));
        // Standard VS Code selection semantics: a multi-line selection ending at column 0
        // of the following line excludes that trailing line.
        if (
            normEnd.line > normStart.line &&
            normEnd.line <= maxLineIdx &&
            normEnd.character === 0 &&
            clampedEndIdx > clampedStartIdx
        ) {
            clampedEndIdx--;
        }

        let startLineOriginal = clampedStartIdx + 1; // 1-indexed
        let endLineOriginal = clampedEndIdx + 1; // 1-indexed

        // Expand Start if inside a multi-line safe unit (including tables/tags with intervening comments)
        const startNode = astMap.get(startLineOriginal);
        if (startNode && startNode.groupId) {
            for (const [ln, info] of astMap.entries()) {
                if (info.groupId === startNode.groupId && ln < startLineOriginal) {
                    startLineOriginal = ln;
                }
            }
        }

        // Expand End if inside a multi-line safe unit (including tables/tags with intervening comments)
        const endNode = astMap.get(endLineOriginal);
        if (endNode && endNode.groupId) {
            for (const [ln, info] of astMap.entries()) {
                if (info.groupId === endNode.groupId && ln > endLineOriginal) {
                    endLineOriginal = ln;
                }
            }
        }

        // Ensure expanded bounds stay strictly within document line bounds
        startLineOriginal = Math.max(1, Math.min(startLineOriginal, document.lineCount));
        endLineOriginal = Math.max(startLineOriginal, Math.min(endLineOriginal, document.lineCount));

        const filteredLines = formattedLines.filter(l => l.originalLine >= startLineOriginal && l.originalLine <= endLineOriginal);
        if (filteredLines.length === 0) {
            return [];
        }

        const rawReplacementText = filteredLines.map(l => l.text).join(eol);
        const replacementText =
            startLineOriginal === 1 && document.getText().startsWith('\uFEFF') && !rawReplacementText.startsWith('\uFEFF')
                ? '\uFEFF' + rawReplacementText
                : rawReplacementText;

        // Construct the full-line exact replacement range
        const replacementRange = new vscode.Range(
            new vscode.Position(startLineOriginal - 1, 0),
            new vscode.Position(endLineOriginal - 1, document.lineAt(endLineOriginal - 1).text.length)
        );

        const originalTextRange = document.getText(replacementRange);
        if (originalTextRange === replacementText) {
            return [];
        }

        // Verify that applying this range replacement preserves exact Gherkin AST semantics
        const fullLines = document.getText().split(/\r?\n/);
        const candidateLines = [
            ...fullLines.slice(0, startLineOriginal - 1),
            ...replacementText.split(/\r?\n/),
            ...fullLines.slice(endLineOriginal)
        ];
        const candidateText = candidateLines.join(eol);
        const semanticCheck = await this.verifyFormattedDocumentSemantics(
            internalOutcome.document,
            candidateText,
            options
        );
        if (!semanticCheck.equivalent) {
            logger.warn(`Range formatter aborted non-destructively to preserve Gherkin semantics: ${semanticCheck.reason}`);
            return [];
        }

        return [vscode.TextEdit.replace(replacementRange, replacementText)];
    }

    /**
     * Auto-aligns the active contiguous Gherkin Data Table or `Examples:` table
     * as the user closes cells with `|` or finishes rows with `Enter` (`\n`).
     * Works locally even while the active row or surrounding document is incomplete.
     */
    public provideOnTypeFormattingEdits(
        document: vscode.TextDocument,
        position: vscode.Position,
        ch: string,
        _options: vscode.FormattingOptions,
        token: vscode.CancellationToken
    ): vscode.TextEdit[] {
        if (token.isCancellationRequested) {
            return [];
        }
        const config = this.configService.getConfiguration(document.uri);
        if (config.formatter?.enabled === false) {
            return [];
        }

        if (ch !== '|' && ch !== '\n') {
            return [];
        }

        // For Enter ('\n'), VS Code invokes on the newly created line, so target the table row right above it
        const targetLine = ch === '\n' ? position.line - 1 : position.line;
        if (targetLine < 0 || targetLine >= document.lineCount) {
            return [];
        }

        const targetText = document.lineAt(targetLine).text;
        if (!targetText.trim().startsWith('|')) {
            return [];
        }

        // Never format table-like lines inside a `"""` or ```` ``` ```` DocString
        if (this.isInsideDocString(document, targetLine)) {
            return [];
        }

        // Ignore escaped pipes (`\|`) when triggered on `|`
        if (ch === '|' && position.character >= 2 && this.isPipeEscaped(targetText, position.character - 1)) {
            return [];
        }

        const targetPipes = this.findUnescapedPipes(targetText);
        // Require at least one closed cell (`| value |`) before aligning
        if (targetPipes.length < 2) {
            return [];
        }

        // Expand upward and downward to capture the entire contiguous table block
        let startLine = targetLine;
        while (startLine > 0 && document.lineAt(startLine - 1).text.trim().startsWith('|')) {
            startLine--;
        }
        let endLine = targetLine;
        while (endLine + 1 < document.lineCount && document.lineAt(endLine + 1).text.trim().startsWith('|')) {
            endLine++;
        }

        interface ParsedOnTypeRow {
            lineIndex: number;
            originalText: string;
            cells: string[];
            trailingText: string;
            hasClosedCells: boolean;
        }

        const rows: ParsedOnTypeRow[] = [];
        const colWidths: number[] = [];

        for (let lineIdx = startLine; lineIdx <= endLine; lineIdx++) {
            const lineText = document.lineAt(lineIdx).text;
            const pipes = this.findUnescapedPipes(lineText);
            if (pipes.length < 2) {
                rows.push({
                    lineIndex: lineIdx,
                    originalText: lineText,
                    cells: [],
                    trailingText: '',
                    hasClosedCells: false
                });
                continue;
            }

            const cells: string[] = [];
            for (let k = 0; k < pipes.length - 1; k++) {
                const cellText = lineText.substring(pipes[k] + 1, pipes[k + 1]).trim();
                cells.push(cellText);
                if (!colWidths[k] || cellText.length > colWidths[k]) {
                    colWidths[k] = cellText.length;
                }
            }
            const rawTrailing = lineText.substring(pipes[pipes.length - 1] + 1);
            const trailingText = rawTrailing.trim().length > 0 ? rawTrailing : '';

            rows.push({
                lineIndex: lineIdx,
                originalText: lineText,
                cells,
                trailingText,
                hasClosedCells: true
            });
        }

        // Preserve the table header's indentation so on-type edits never shift the table horizontally
        const headerText = document.lineAt(startLine).text;
        const headerIndentMatch = headerText.match(/^(\s*)/);
        const tableIndentStr = headerIndentMatch ? headerIndentMatch[1] : '';

        const edits: vscode.TextEdit[] = [];
        for (const row of rows) {
            if (!row.hasClosedCells) {
                continue;
            }
            const paddedCells = row.cells.map((cell, idx) => cell.padEnd(colWidths[idx] ?? 0, ' '));
            const formattedLine = `${tableIndentStr}| ${paddedCells.join(' | ')} |${row.trailingText}`;
            if (formattedLine !== row.originalText) {
                edits.push(
                    vscode.TextEdit.replace(
                        new vscode.Range(row.lineIndex, 0, row.lineIndex, row.originalText.length),
                        formattedLine
                    )
                );
            }
        }

        // When triggered by Enter ('\n'), align whitespace on the new line to match the table indent
        if (ch === '\n' && position.line < document.lineCount) {
            const newLineText = document.lineAt(position.line).text;
            if (newLineText.trim().length === 0 && newLineText !== tableIndentStr) {
                edits.push(
                    vscode.TextEdit.replace(
                        new vscode.Range(position.line, 0, position.line, newLineText.length),
                        tableIndentStr
                    )
                );
            }
        }

        return edits;
    }

    private isPipeEscaped(lineText: string, pipeIdx: number): boolean {
        if (pipeIdx < 0 || pipeIdx >= lineText.length || lineText[pipeIdx] !== '|') {
            return false;
        }
        let backslashes = 0;
        for (let j = pipeIdx - 1; j >= 0 && lineText[j] === '\\'; j--) {
            backslashes++;
        }
        return backslashes % 2 === 1;
    }

    private findUnescapedPipes(lineText: string): number[] {
        const indices: number[] = [];
        for (let i = 0; i < lineText.length; i++) {
            if (lineText[i] === '|' && !this.isPipeEscaped(lineText, i)) {
                indices.push(i);
            }
        }
        return indices;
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

    public async formatGherkin(document: vscode.TextDocument | { uri: vscode.Uri, version: number, getText(): string }, options: FormatterOptions, token: vscode.CancellationToken): Promise<FormattedLine[] | null> {
        const result = await this.formatGherkinInternal(document, options, token);
        return result.kind === 'ok' ? result.lines : null;
    }

    private async formatGherkinInternal(
        document: vscode.TextDocument | { uri: vscode.Uri, version: number, getText(): string },
        options: FormatterOptions,
        token: vscode.CancellationToken
    ): Promise<InternalFormatOutcome> {
        if (token.isCancellationRequested) {
            return { kind: 'cancelled' };
        }
        const text = document.getText();
        const { document: gherkinDocument, errors } = await astRepository.getAST(document);

        if (!gherkinDocument || errors.length > 0) {
            const firstError = errors[0];
            let reason = 'Parse error: failed to produce a valid Gherkin AST.';
            if (firstError) {
                const hasLinePrefix = /^\(\d+:\d+\):/.test(firstError.message);
                reason = firstError.line !== undefined && !hasLinePrefix
                    ? `Parse error at line ${firstError.line}: ${firstError.message}`
                    : `Parse error: ${firstError.message}`;
            }
            return { kind: 'parse_error', reason };
        }

        const lines = text.split(/\r?\n/);
        const astMap = new Map<number, NodeInfo>();
        this.buildASTMap(gherkinDocument, options, astMap, lines);

        // Precompute unified column widths per table group so comments between rows
        // never split a DataTable or Examples table into misaligned fragments.
        const tableColWidthsByGroup = this.computeTableColumnWidths(astMap);

        const out: FormattedLine[] = [];
        let droppedBlankLineNums: number[] = [];

        for (let i = 0; i < lines.length; i++) {
            if (token.isCancellationRequested) return { kind: 'cancelled' };

            const lineNum = i + 1;
            const rawLine = lines[i];
            const trimmedLine = rawLine.trim();
            const node = astMap.get(lineNum);

            // 1. Enforce empty lines before blocks
            if (node && node.emptyLinesBefore !== undefined) {
                if (out.length > 0) {
                    let blankCount = 0;
                    for (let j = out.length - 1; j >= 0; j--) {
                        if (out[j].text.trim() === '') blankCount++;
                        else break;
                    }
                    if (blankCount > node.emptyLinesBefore) {
                        for (let j = 0; j < blankCount - node.emptyLinesBefore; j++) out.pop();
                    } else if (blankCount < node.emptyLinesBefore) {
                        for (let j = 0; j < node.emptyLinesBefore - blankCount; j++) {
                            // Reuse previously collapsed raw blank line numbers first so range formatting
                            // on a single Scenario/Rule/Examples line stays idempotent when emptyLinesBefore >= 2.
                            const mappedBlankLine = droppedBlankLineNums.shift() ?? lineNum;
                            out.push({ text: '', originalLine: mappedBlankLine });
                        }
                    }
                }
            }

            // 2. Skip marked lines (e.g. DocString contents or duplicate tag lines)
            if (node && node.type === 'Skip') continue;

            // 3. Handle raw empty lines
            if (trimmedLine === '') {
                // Preserve at most 1 empty line in the middle of blocks (e.g. between steps)
                if (out.length > 0 && out[out.length - 1].text.trim() !== '') {
                    out.push({ text: '', originalLine: lineNum });
                } else if (out.length > 0) {
                    droppedBlankLineNums.push(lineNum);
                }
                continue;
            }

            droppedBlankLineNums = [];

            // 4. Handle Tables (using precomputed per-group column widths and preserving trailing inline comments)
            if (node && node.type === 'TableRow' && node.cells) {
                const colWidths = node.groupId ? tableColWidthsByGroup.get(node.groupId) : undefined;
                const trailingComment = this.extractTrailingTableComment(rawLine);
                const formattedRow = this.formatTableRow(node.cells, node.indent, colWidths, trailingComment);
                out.push({ text: formattedRow, originalLine: lineNum });
                continue;
            }

            // 5. Handle Mapped Nodes
            if (node) {
                if (node.type === 'FormattedTags' && node.lines) {
                    // Tag formatting could expand to multiple lines. Assign them all to the first line.
                    node.lines.forEach(text => out.push({ text, originalLine: lineNum }));
                    continue;
                }

                if (node.type === 'DocString' && node.keyword && node.lines !== undefined) {
                    const mediaType = node.mediaType ? node.mediaType : '';
                    const actualEndLine = node.originalEndLine !== undefined ? node.originalEndLine : lineNum + node.lines.length + 1;
                    out.push({ text: ' '.repeat(node.indent) + node.keyword + mediaType, originalLine: lineNum });
                    node.lines.forEach((cl, idx) => {
                        const escaped = this.escapeDocStringLine(cl, node.keyword!);
                        // Clamp emitted content lines within [lineNum, actualEndLine] so pretty-printed
                        // JSON DocStrings that expand beyond originalEndLine are never clipped by range formatting.
                        const mappedLine = Math.min(lineNum + 1 + idx, actualEndLine);
                        out.push({ text: escaped === '' ? '' : ' '.repeat(node.indent) + escaped, originalLine: mappedLine });
                    });

                    out.push({ text: ' '.repeat(node.indent) + node.keyword, originalLine: actualEndLine });
                    continue;
                }

                if (node.type === 'Comment') {
                    if (/^#\s*language:/i.test(trimmedLine)) {
                        out.push({ text: trimmedLine, originalLine: lineNum });
                        continue;
                    }
                    let contextIndent = 0;
                    for (let j = lineNum; j <= lines.length; j++) {
                        const nextNode = astMap.get(j);
                        if (nextNode && nextNode.type !== 'Comment' && nextNode.type !== 'Skip' && nextNode.type !== 'FormattedTags') {
                            contextIndent = nextNode.indent;
                            break;
                        }
                    }
                    out.push({ text: ' '.repeat(contextIndent) + trimmedLine, originalLine: lineNum });
                    continue;
                }

                // Handle standard nodes (Feature, Rule, Scenario, Background, Step, Examples)
                let textToAppend = trimmedLine;
                out.push({ text: ' '.repeat(node.indent) + textToAppend, originalLine: lineNum });

            } else if (/^#\s*language:/i.test(trimmedLine)) {
                // Keep Gherkin # language: directives at column 0 (lexer consumes them outside document.comments)
                out.push({ text: trimmedLine, originalLine: lineNum });
            } else {
                // 6. Handle unmapped lines (Descriptions)
                let parentIndent = 0;
                for (let j = lineNum - 1; j > 0; j--) {
                    const pNode = astMap.get(j);
                    if (pNode && pNode.type !== 'Comment' && pNode.type !== 'Skip' && pNode.type !== 'FormattedTags') {
                        parentIndent = pNode.indent;
                        break;
                    }
                }
                out.push({ text: ' '.repeat(parentIndent + 2) + trimmedLine, originalLine: lineNum });
            }
        }

        // Clean trailing empty lines
        while (out.length > 0 && out[out.length - 1].text.trim() === '') {
            out.pop();
        }

        return { kind: 'ok', lines: out, map: astMap, document: gherkinDocument };
    }



    private buildASTMap(
        document: GherkinDocument,
        options: FormatterOptions,
        map: Map<number, NodeInfo>,
        sourceLines: readonly string[]
    ) {
        // Always map standalone comments first so comment-only files (no Feature keyword yet)
        // stay at column 0 instead of being misclassified as indented descriptions.
        document.comments?.forEach(c => {
            map.set(c.location.line, { type: 'Comment', indent: -1 });
        });

        if (!document.feature) return;

        this.processTags(document.feature.tags, 0, options, map, sourceLines);
        this.markEmptyLinesBefore(document.feature.tags, document.feature.location.line, 0, map);

        map.set(document.feature.location.line, { type: 'Feature', indent: 0, keyword: document.feature.keyword, emptyLinesBefore: map.get(document.feature.location.line)?.emptyLinesBefore });

        document.feature.children?.forEach(child => {
            if (child.rule) {
                this.processTags(child.rule.tags, 2, options, map, sourceLines);
                this.markEmptyLinesBefore(child.rule.tags, child.rule.location.line, options.emptyLinesBetweenScenarios, map);
                map.set(child.rule.location.line, { type: 'Rule', indent: 2, keyword: child.rule.keyword, emptyLinesBefore: map.get(child.rule.location.line)?.emptyLinesBefore });

                child.rule.children?.forEach(rc => {
                    this.mapScenario(rc.background || rc.scenario, 4, options, map, sourceLines, Boolean(rc.background));
                });
            } else {
                this.mapScenario(child.background || child.scenario, 2, options, map, sourceLines, Boolean(child.background));
            }
        });
    }

    private mapScenario(
        scenario: Scenario | Background | undefined,
        indent: number,
        options: FormatterOptions,
        map: Map<number, NodeInfo>,
        sourceLines: readonly string[],
        isBackground: boolean
    ) {
        if (!scenario) return;

        const tags = 'tags' in scenario ? scenario.tags : undefined;

        this.processTags(tags, indent, options, map, sourceLines);
        this.markEmptyLinesBefore(tags, scenario.location.line, options.emptyLinesBetweenScenarios, map);

        map.set(scenario.location.line, {
            type: isBackground ? 'Background' : 'Scenario',
            indent,
            keyword: scenario.keyword,
            emptyLinesBefore: map.get(scenario.location.line)?.emptyLinesBefore
        });

        scenario.steps?.forEach(step => {
            const stepIndent = indent + options.stepIndentation;
            map.set(step.location.line, { type: 'Step', indent: stepIndent, keyword: step.keyword });

            if (step.dataTable) {
                const tableIndent = options.alignTableToKeyword ? stepIndent + (step.keyword?.length || 6) : stepIndent + 2;
                const groupId = `table-${step.location.line}`;
                const rowLines: number[] = [];
                step.dataTable.rows?.forEach(r => {
                    map.set(r.location.line, { type: 'TableRow', indent: tableIndent, cells: r.cells, groupId });
                    rowLines.push(r.location.line);
                });
                if (rowLines.length > 1) {
                    const minRow = Math.min(...rowLines);
                    const maxRow = Math.max(...rowLines);
                    for (let ln = minRow + 1; ln < maxRow; ln++) {
                        const existing = map.get(ln);
                        if (existing && existing.type === 'Comment' && !existing.groupId) {
                            map.set(ln, { ...existing, groupId });
                        }
                    }
                }
            }
            if (step.docString) {
                const startLine = step.docString.location.line;
                const delimiter = step.docString.delimiter;

                // Locate the actual closing delimiter line in the source text using @cucumber/gherkin's
                // startsWith(delimiter) rule so empty DocStrings and 4+ delimiter fences (e.g. """") match.
                let originalEndLine: number | undefined;
                for (let j = startLine + 1; j <= sourceLines.length; j++) {
                    if (sourceLines[j - 1].trim().startsWith(delimiter)) {
                        originalEndLine = j;
                        break;
                    }
                }
                if (originalEndLine === undefined) {
                    const fallbackLineCount = step.docString.content === '' ? 0 : step.docString.content.split(/\r?\n/).length;
                    originalEndLine = startLine + fallbackLineCount + 1;
                }

                const isTrulyEmpty = step.docString.content === '' && originalEndLine === startLine + 1;
                let contentLines = isTrulyEmpty ? [] : step.docString.content.split(/\r?\n/);
                if (!isTrulyEmpty && options.docStrings?.formatJson !== 'off') {
                    const isTagged = step.docString.mediaType?.trim().toLowerCase() === 'json';
                    const isAuto = options.docStrings?.formatJson === 'auto';
                    if (
                        (isTagged || (isAuto && !step.docString.mediaType && (step.docString.content.trim().startsWith('{') || step.docString.content.trim().startsWith('[')))) &&
                        isLosslessJsonForFormatting(step.docString.content)
                    ) {
                        try {
                            const parsed = JSON.parse(step.docString.content);
                            contentLines = JSON.stringify(parsed, null, 2).split(/\r?\n/);
                        } catch (e) {
                            // Invalid JSON, fallback to original content
                        }
                    }
                }

                const docStringIndent = options.docStrings?.alignToKeyword ? stepIndent + (step.keyword?.length || 6) : stepIndent + 2;
                const groupId = `docstring-${startLine}`;
                map.set(startLine, {
                    type: 'DocString',
                    indent: docStringIndent,
                    keyword: delimiter,
                    mediaType: step.docString.mediaType,
                    lines: contentLines,
                    originalEndLine: originalEndLine,
                    groupId
                });

                for (let j = startLine + 1; j <= originalEndLine; j++) {
                    map.set(j, { type: 'Skip', indent: 0, groupId });
                }
            }
        });

        if ('examples' in scenario && scenario.examples) {
            scenario.examples.forEach(ex => {
                const examplesIndent = indent + options.stepIndentation;
                this.processTags(ex.tags, examplesIndent, options, map, sourceLines);
                this.markEmptyLinesBefore(ex.tags, ex.location.line, options.emptyLinesBetweenScenarios, map);

                map.set(ex.location.line, { type: 'Examples', indent: examplesIndent, keyword: ex.keyword, emptyLinesBefore: map.get(ex.location.line)?.emptyLinesBefore });

                const tableIndent = examplesIndent + 2;
                const groupId = `table-${ex.location.line}`;
                const rowLines: number[] = [];
                if (ex.tableHeader) {
                    map.set(ex.tableHeader.location.line, { type: 'TableRow', indent: tableIndent, cells: ex.tableHeader.cells, groupId });
                    rowLines.push(ex.tableHeader.location.line);
                }
                ex.tableBody?.forEach(r => {
                    map.set(r.location.line, { type: 'TableRow', indent: tableIndent, cells: r.cells, groupId });
                    rowLines.push(r.location.line);
                });
                if (rowLines.length > 1) {
                    const minRow = Math.min(...rowLines);
                    const maxRow = Math.max(...rowLines);
                    for (let ln = minRow + 1; ln < maxRow; ln++) {
                        const existing = map.get(ln);
                        if (existing && existing.type === 'Comment' && !existing.groupId) {
                            map.set(ln, { ...existing, groupId });
                        }
                    }
                }
            });
        }
    }

    private processTags(
        tags: readonly Tag[] | undefined,
        indent: number,
        options: FormatterOptions,
        map: Map<number, NodeInfo>,
        sourceLines: readonly string[]
    ) {
        if (!tags || tags.length === 0) return;

        const tagLines = Array.from(new Set(tags.map(t => t.location.line))).sort((a,b) => a - b);
        let tagNames = tags.map(t => t.name);
        if (options.tagsSort === 'alphabetical') {
            tagNames = [...tagNames].sort();
        }

        const formattedTagLines: string[] = [];
        const indentStr = ' '.repeat(indent);

        if (options.tagsFormat === 'singleLine') {
            formattedTagLines.push(indentStr + tagNames.join(' '));
        } else {
            let currentLine = indentStr;
            for (const tag of tagNames) {
                if (currentLine.length + 1 + tag.length > 80 && currentLine.trim().length > 0) {
                    formattedTagLines.push(currentLine);
                    currentLine = indentStr + tag;
                } else {
                    currentLine = currentLine.trim().length === 0 ? currentLine + tag : currentLine + ' ' + tag;
                }
            }
            if (currentLine.trim().length > 0) {
                formattedTagLines.push(currentLine);
            }
        }

        const groupId = `tags-${tagLines[0]}`;
        // Preserve trailing inline comments on tag lines (e.g. `@smoke # ticket 123`)
        // which @cucumber/gherkin strips during tokenization.
        const inlineTagComments: string[] = [];
        for (const line of tagLines) {
            const rawTagLine = sourceLines[line - 1] ?? '';
            const trailing = this.extractTrailingTagComment(rawTagLine);
            if (trailing) {
                inlineTagComments.push(trailing);
            }
        }
        const finalTagLines = [...formattedTagLines];
        if (inlineTagComments.length > 0 && finalTagLines.length > 0) {
            const combinedInlineComment = inlineTagComments.join(' ');
            const lastIdx = finalTagLines.length - 1;
            finalTagLines[lastIdx] = `${finalTagLines[lastIdx]} ${combinedInlineComment}`;
        }

        for (let i = 0; i < tagLines.length; i++) {
            const line = tagLines[i];
            if (i === 0) {
                map.set(line, { type: 'FormattedTags', indent, lines: finalTagLines, groupId });
            } else {
                map.set(line, { type: 'Skip', indent: 0, groupId });
            }
        }
        // Collapse blank lines strictly between multi-line tag blocks so merged tags
        // never leave an unintended gap before the tagged Scenario, Rule, or Feature,
        // and bind intervening comments to the same groupId for safe range expansion.
        if (tagLines.length > 1) {
            const firstTagLine = tagLines[0];
            const lastTagLine = tagLines[tagLines.length - 1];
            for (let line = firstTagLine + 1; line < lastTagLine; line++) {
                const existing = map.get(line);
                if (!existing && (sourceLines[line - 1] ?? '').trim() === '') {
                    map.set(line, { type: 'Skip', indent: 0, groupId });
                } else if (existing && existing.type === 'Comment' && !existing.groupId) {
                    map.set(line, { ...existing, groupId });
                }
            }
        }
    }

    private escapeDocStringLine(line: string, delimiter: string): string {
        if (delimiter === '"""') {
            return line.replace(/"""/g, '\\"\\"\\"');
        }
        if (delimiter === '```') {
            return line.replace(/```/g, '\\`\\`\\`');
        }
        return line;
    }

    private markEmptyLinesBefore(tags: readonly Tag[] | undefined, keywordLine: number, lines: number, map: Map<number, NodeInfo>) {
        const firstLine = tags && tags.length > 0 ? Math.min(...tags.map(t => t.location.line)) : keywordLine;
        const existing = map.get(firstLine) || { type: 'Skip', indent: 0 };
        existing.emptyLinesBefore = lines;
        map.set(firstLine, existing);
    }

    private escapeTableCell(value: string): string {
        return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, '\\n');
    }

    private computeTableColumnWidths(astMap: Map<number, NodeInfo>): Map<string, number[]> {
        const widthsByGroup = new Map<string, number[]>();
        for (const node of astMap.values()) {
            if (node.type !== 'TableRow' || !node.cells || !node.groupId) {
                continue;
            }
            let colWidths = widthsByGroup.get(node.groupId);
            if (!colWidths) {
                colWidths = [];
                widthsByGroup.set(node.groupId, colWidths);
            }
            node.cells.forEach((cell, idx) => {
                const escapedLen = this.escapeTableCell(cell.value).length;
                if (!colWidths![idx] || escapedLen > colWidths![idx]) {
                    colWidths![idx] = escapedLen;
                }
            });
        }
        return widthsByGroup;
    }

    private extractTrailingTableComment(rawLine: string): string | undefined {
        const pipes = this.findUnescapedPipes(rawLine);
        if (pipes.length < 2) {
            return undefined;
        }
        const trailing = rawLine.slice(pipes[pipes.length - 1] + 1).trim();
        return trailing.startsWith('#') ? trailing : undefined;
    }

    private extractTrailingTagComment(rawLine: string): string | undefined {
        const match = /(?:^|\s)(#.*)$/.exec(rawLine);
        return match ? match[1].trim() : undefined;
    }

    private formatTableRow(
        cells: readonly TableCell[],
        indent: number,
        colWidths?: readonly number[],
        trailingComment?: string
    ): string {
        const indentStr = ' '.repeat(indent);
        const paddedCells = cells.map((cell, idx) => {
            const escaped = this.escapeTableCell(cell.value);
            return escaped.padEnd(colWidths?.[idx] ?? escaped.length, ' ');
        });
        const base = indentStr + '| ' + paddedCells.join(' | ') + ' |';
        return trailingComment ? `${base} ${trailingComment}` : base;
    }
}
