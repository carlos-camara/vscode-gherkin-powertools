import * as vscode from 'vscode';

export type TableRefactoringKind =
    | 'add-column'
    | 'duplicate-row'
    | 'delete-column'
    | 'sort-asc'
    | 'sort-desc';

export interface TableRefactoringAction {
    readonly kind: TableRefactoringKind;
    readonly title: string;
    readonly edit: vscode.WorkspaceEdit;
    readonly columnIndex: number;
    readonly columnLabel: string;
}

interface ParsedTableRow {
    readonly lineIndex: number;
    readonly indent: string;
    readonly cells: readonly string[];
    readonly pipes: readonly number[];
    readonly trailingComment: string;
}

interface ParsedTableContext {
    readonly rows: readonly ParsedTableRow[];
    readonly targetRowIdx: number;
    readonly activeColIdx: number;
    readonly colCount: number;
    readonly columnLabel: string;
    readonly hasInterveningComments: boolean;
}

const DOCSTRING_FENCE_RE = /^(\s*)(`{3,}|"{3,})/;
const NUMERIC_CELL_RE = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)$/;

function getDocStringFence(lineText: string): { readonly char: string; readonly length: number } | undefined {
    const match = lineText.match(DOCSTRING_FENCE_RE);
    if (!match || !match[2]) {
        return undefined;
    }
    return { char: match[2][0], length: match[2].length };
}

function isLineInsideDocString(document: vscode.TextDocument, targetLine: number): boolean {
    let activeFence: { readonly char: string; readonly length: number } | undefined;
    for (let i = 0; i <= targetLine; i++) {
        const lineText = document.lineAt(i).text;
        const trimmed = lineText.trim();
        const fence = getDocStringFence(lineText);
        if (activeFence) {
            if (i === targetLine) {
                return true;
            }
            if (
                fence &&
                fence.char === activeFence.char &&
                fence.length >= activeFence.length &&
                trimmed === fence.char.repeat(fence.length)
            ) {
                activeFence = undefined;
            }
            continue;
        }
        if (fence) {
            if (i === targetLine) {
                return true;
            }
            activeFence = fence;
        }
    }
    return false;
}

function findUnescapedPipes(lineText: string): number[] {
    const indices: number[] = [];
    for (let i = 0; i < lineText.length; i++) {
        if (lineText[i] === '|') {
            let backslashes = 0;
            for (let j = i - 1; j >= 0 && lineText[j] === '\\'; j--) {
                backslashes++;
            }
            if (backslashes % 2 === 0) {
                indices.push(i);
            }
        }
    }
    return indices;
}

function splitTrailingTableComment(lineText: string): { readonly content: string; readonly trailingComment: string } {
    const pipes = findUnescapedPipes(lineText);
    if (pipes.length === 0) {
        return { content: lineText, trailingComment: '' };
    }
    const lastPipe = pipes[pipes.length - 1];
    const afterLastPipe = lineText.slice(lastPipe + 1);
    const commentMatch = afterLastPipe.match(/^(\s*#.*)$/);
    if (!commentMatch) {
        return { content: lineText, trailingComment: '' };
    }
    return {
        content: lineText.slice(0, lastPipe + 1),
        trailingComment: commentMatch[1]
    };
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

function parseTableRow(lineText: string, lineIndex: number): ParsedTableRow | undefined {
    const indentMatch = lineText.match(/^(\s*)/);
    const indent = indentMatch ? indentMatch[1] : '';
    const { content, trailingComment } = splitTrailingTableComment(lineText);
    const trimmedContent = content.trimEnd();
    const pipes = findUnescapedPipes(trimmedContent);
    if (pipes.length < 2) {
        return undefined;
    }
    // Require closed leading and trailing unescaped pipes
    if (pipes[0] !== indent.length || pipes[pipes.length - 1] !== trimmedContent.length - 1) {
        return undefined;
    }

    const cells: string[] = [];
    for (let i = 0; i < pipes.length - 1; i++) {
        cells.push(trimmedContent.slice(pipes[i] + 1, pipes[i + 1]).trim());
    }
    return {
        lineIndex,
        indent,
        cells,
        pipes,
        trailingComment
    };
}

function formatColumnLabel(rawHeader: string, colIdx: number): string {
    const trimmed = rawHeader.trim();
    if (!trimmed) {
        return `column ${colIdx + 1}`;
    }
    return trimmed.length > 24 ? `${trimmed.slice(0, 23)}…` : trimmed;
}

function parseTableAtCursor(
    document: vscode.TextDocument,
    range: vscode.Range
): ParsedTableContext | undefined {
    if (
        document.lineCount <= 0 ||
        range.start.line !== range.end.line ||
        range.start.line < 0 ||
        range.start.line >= document.lineCount
    ) {
        return undefined;
    }

    const targetLine = range.start.line;
    const targetText = document.lineAt(targetLine).text;
    if (!targetText.trimStart().startsWith('|')) {
        return undefined;
    }
    if (isLineInsideDocString(document, targetLine)) {
        return undefined;
    }

    // Expand upward and downward across contiguous `|` rows and intervening `#` comments
    let blockStart = targetLine;
    while (blockStart > 0) {
        const prevTrimmed = document.lineAt(blockStart - 1).text.trim();
        if (prevTrimmed.startsWith('|') || prevTrimmed.startsWith('#')) {
            blockStart--;
        } else {
            break;
        }
    }
    let blockEnd = targetLine;
    while (blockEnd + 1 < document.lineCount) {
        const nextTrimmed = document.lineAt(blockEnd + 1).text.trim();
        if (nextTrimmed.startsWith('|') || nextTrimmed.startsWith('#')) {
            blockEnd++;
        } else {
            break;
        }
    }

    // Trim leading/trailing `#` comment lines outside the table rows
    while (blockStart < targetLine && !document.lineAt(blockStart).text.trim().startsWith('|')) {
        blockStart++;
    }
    while (blockEnd > targetLine && !document.lineAt(blockEnd).text.trim().startsWith('|')) {
        blockEnd--;
    }

    const rows: ParsedTableRow[] = [];
    let targetRowIdx = -1;
    let hasInterveningComments = false;

    for (let lineIdx = blockStart; lineIdx <= blockEnd; lineIdx++) {
        const lineText = document.lineAt(lineIdx).text;
        const trimmed = lineText.trim();
        if (trimmed.startsWith('#')) {
            hasInterveningComments = true;
            continue;
        }
        const parsed = parseTableRow(lineText, lineIdx);
        if (!parsed) {
            // Table has unclosed or malformed row -> defer to table-inconsistency Quick Fixes
            return undefined;
        }
        if (lineIdx === targetLine) {
            targetRowIdx = rows.length;
        }
        rows.push(parsed);
    }

    if (rows.length === 0 || targetRowIdx === -1) {
        return undefined;
    }

    const colCount = rows[0].cells.length;
    if (colCount === 0 || rows.some(r => r.cells.length !== colCount)) {
        // Inconsistent column count -> defer to table-inconsistency Quick Fixes
        return undefined;
    }

    const targetRow = rows[targetRowIdx];
    const cursorChar = range.start.character;
    let activeColIdx = colCount - 1;
    if (cursorChar <= targetRow.pipes[0]) {
        activeColIdx = 0;
    } else {
        for (let c = 0; c < colCount; c++) {
            if (cursorChar > targetRow.pipes[c] && cursorChar <= targetRow.pipes[c + 1]) {
                activeColIdx = c;
                break;
            }
        }
    }

    const columnLabel = formatColumnLabel(rows[0].cells[activeColIdx], activeColIdx);
    return {
        rows,
        targetRowIdx,
        activeColIdx,
        colCount,
        columnLabel,
        hasInterveningComments
    };
}

function formatAlignedRows(
    rows: ReadonlyArray<{ readonly indent: string; readonly cells: readonly string[]; readonly trailingComment: string }>,
    baseIndent: string
): string[] {
    const colCount = rows[0]?.cells.length ?? 0;
    const widths: number[] = new Array(colCount).fill(0);

    for (const row of rows) {
        for (let c = 0; c < colCount; c++) {
            const len = row.cells[c].length;
            if (len > widths[c]) {
                widths[c] = len;
            }
        }
    }

    return rows.map(row => {
        const indent = baseIndent;
        const body = row.cells.map((cell, c) => cell.padEnd(widths[c])).join(' | ');
        return `${indent}| ${body} |${row.trailingComment}`;
    });
}

function buildRowReplacementEdit(
    document: vscode.TextDocument,
    originalRows: readonly ParsedTableRow[],
    formattedLines: readonly string[]
): vscode.WorkspaceEdit {
    const edit = new vscode.WorkspaceEdit();
    for (let i = 0; i < originalRows.length; i++) {
        const lineIndex = originalRows[i].lineIndex;
        const existingText = document.lineAt(lineIndex).text;
        const nextText = formattedLines[i];
        if (existingText !== nextText) {
            edit.replace(
                document.uri,
                new vscode.Range(lineIndex, 0, lineIndex, existingText.length),
                nextText
            );
        }
    }
    return edit;
}

function allocateNewColumnName(existingHeaders: readonly string[]): string {
    const existing = new Set(existingHeaders.map(h => h.trim().toLowerCase()));
    if (!existing.has('new_col')) {
        return 'new_col';
    }
    let idx = 2;
    while (existing.has(`new_col_${idx}`)) {
        idx++;
    }
    return `new_col_${idx}`;
}

function parseNumericCell(rawCell: string): number | undefined {
    const stripped = rawCell
        .trim()
        .replace(/^[$€£¥]\s*/, '')
        .replace(/\s*%$/, '');
    if (!stripped || !NUMERIC_CELL_RE.test(stripped)) {
        return undefined;
    }
    const num = Number(stripped);
    return Number.isFinite(num) ? num : undefined;
}

function unescapeCellForSort(rawCell: string): string {
    return rawCell.replace(/\\(\||\\)/g, '$1').trim();
}

function compareTableCells(
    aRaw: string,
    bRaw: string,
    allNumeric: boolean
): number {
    if (allNumeric) {
        const aNum = parseNumericCell(aRaw);
        const bNum = parseNumericCell(bRaw);
        if (aNum !== undefined && bNum !== undefined) {
            return aNum - bNum;
        }
        if (aNum === undefined && bNum !== undefined) {
            return 1;
        }
        if (aNum !== undefined && bNum === undefined) {
            return -1;
        }
    }

    const aStr = unescapeCellForSort(aRaw);
    const bStr = unescapeCellForSort(bRaw);
    const cmp = aStr.localeCompare(bStr, 'en', { numeric: true, sensitivity: 'base' });
    if (cmp !== 0) {
        return cmp;
    }
    return aStr < bStr ? -1 : aStr > bStr ? 1 : 0;
}

/**
 * Builds pure in-memory `RefactorRewrite` actions for a well-formed Gherkin Data Table
 * or `Examples:` table at `range`:
 * - Add column after active column
 * - Duplicate active row
 * - Delete active column (when table has >= 2 columns)
 * - Sort body rows ascending / descending by active column (when >= 2 body rows without intervening comments)
 */
export function buildTableRefactoringActions(
    document: vscode.TextDocument,
    range: vscode.Range,
    options?: {
        readonly skipDeleteColumn?: boolean;
        readonly skipDeleteColumnIndices?: ReadonlySet<number>;
    }
): TableRefactoringAction[] {
    const ctx = parseTableAtCursor(document, range);
    if (!ctx) {
        return [];
    }

    const { rows, targetRowIdx, activeColIdx, colCount, columnLabel, hasInterveningComments } = ctx;
    const baseIndent = rows[0].indent;
    const eol = detectDocumentEol(document);
    const results: TableRefactoringAction[] = [];

    // 1. Add column after active column
    {
        const newHeader = allocateNewColumnName(rows[0].cells);
        const updatedRows = rows.map((row, idx) => {
            const nextCells = [...row.cells];
            nextCells.splice(activeColIdx + 1, 0, idx === 0 ? newHeader : '');
            return {
                indent: row.indent,
                cells: nextCells,
                trailingComment: row.trailingComment
            };
        });
        const formatted = formatAlignedRows(updatedRows, baseIndent);
        const edit = buildRowReplacementEdit(document, rows, formatted);
        if (edit.size > 0) {
            results.push({
                kind: 'add-column',
                title: `Add column after '${columnLabel}'`,
                edit,
                columnIndex: activeColIdx,
                columnLabel
            });
        }
    }

    // 2. Duplicate table row (body rows, or the sole row of a 1-row Data Table)
    if (targetRowIdx >= 1 || rows.length === 1) {
        const formattedCurrent = formatAlignedRows(rows, baseIndent);
        const duplicateRowNoComment = formatAlignedRows(
            rows.map(r => ({ indent: r.indent, cells: r.cells, trailingComment: '' })),
            baseIndent
        )[targetRowIdx];
        const edit = new vscode.WorkspaceEdit();
        for (let i = 0; i < rows.length; i++) {
            const lineIndex = rows[i].lineIndex;
            const existingText = document.lineAt(lineIndex).text;
            const nextText = i === targetRowIdx
                ? `${formattedCurrent[i]}${eol}${duplicateRowNoComment}`
                : formattedCurrent[i];
            if (existingText !== nextText) {
                edit.replace(
                    document.uri,
                    new vscode.Range(lineIndex, 0, lineIndex, existingText.length),
                    nextText
                );
            }
        }
        results.push({
            kind: 'duplicate-row',
            title: 'Duplicate table row',
            edit,
            columnIndex: activeColIdx,
            columnLabel
        });
    }

    // 3. Delete active column (only when table has >= 2 columns)
    const shouldSkipDeleteColumn =
        Boolean(options?.skipDeleteColumn) ||
        Boolean(options?.skipDeleteColumnIndices?.has(activeColIdx));
    if (colCount >= 2 && !shouldSkipDeleteColumn) {
        const updatedRows = rows.map(row => {
            const nextCells = row.cells.filter((_, idx) => idx !== activeColIdx);
            return {
                indent: row.indent,
                cells: nextCells,
                trailingComment: row.trailingComment
            };
        });
        const formatted = formatAlignedRows(updatedRows, baseIndent);
        const edit = buildRowReplacementEdit(document, rows, formatted);
        if (edit.size > 0) {
            results.push({
                kind: 'delete-column',
                title: `Delete column '${columnLabel}'`,
                edit,
                columnIndex: activeColIdx,
                columnLabel
            });
        }
    }

    // 4. Sort table rows by active column (ascending / descending)
    const bodyRows = rows.slice(1);
    if (bodyRows.length >= 2 && !hasInterveningComments) {
        const nonEmptyColValues = bodyRows
            .map(r => r.cells[activeColIdx])
            .filter(v => v.trim().length > 0);
        const allNumeric =
            nonEmptyColValues.length > 0 &&
            nonEmptyColValues.every(v => parseNumericCell(v) !== undefined);

        const buildSortAction = (direction: 'asc' | 'desc'): TableRefactoringAction | undefined => {
            const indexed = bodyRows.map((row, idx) => ({ row, idx }));
            indexed.sort((a, b) => {
                const cmp = compareTableCells(
                    a.row.cells[activeColIdx],
                    b.row.cells[activeColIdx],
                    allNumeric
                );
                if (cmp !== 0) {
                    return direction === 'asc' ? cmp : -cmp;
                }
                return a.idx - b.idx;
            });

            const orderChanged = indexed.some((entry, pos) => entry.idx !== pos);
            if (!orderChanged) {
                return undefined;
            }

            const reordered = [rows[0], ...indexed.map(e => e.row)];
            const formatted = formatAlignedRows(reordered, baseIndent);
            const edit = buildRowReplacementEdit(document, rows, formatted);
            if (edit.size === 0) {
                return undefined;
            }

            return {
                kind: direction === 'asc' ? 'sort-asc' : 'sort-desc',
                title: `Sort table by '${columnLabel}' (${direction === 'asc' ? 'A→Z' : 'Z→A'})`,
                edit,
                columnIndex: activeColIdx,
                columnLabel
            };
        };

        const ascAction = buildSortAction('asc');
        if (ascAction) {
            results.push(ascAction);
        }
        const descAction = buildSortAction('desc');
        if (descAction) {
            results.push(descAction);
        }
    }

    return results;
}
