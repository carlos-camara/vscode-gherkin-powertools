import { unescapePythonStringLiteral } from '../stepMatcher';
import {
    PythonQuoteDelimiter,
    TextSpan,
    hasFStringInterpolation
} from '../tokenizer';

/**
 * Pure, zero-execution Python static extractor for `pytest-bdd` step decorators.
 *
 * Capabilities & invariants:
 * - Resolves `pytest_bdd` imports, aliases (`from pytest_bdd import given as g`),
 *   duplicate aliases, submodule imports (`pytest_bdd.steps`, `pytest_bdd.parsers`),
 *   qualified calls (`@pytest_bdd.given(...)`, `@bdd.when(...)`), and shadowing
 *   so unrelated decorators (such as Hypothesis `@given` or Behave `@given`) are
 *   never falsely indexed.
 * - Handles stacked decorators (including interleaved non-BDD decorators),
 *   multiline triple-quoted strings, raw strings, implicitly concatenated string
 *   literals, `target_fixture`, `converters`, and parser calls (`parsers.parse`,
 *   `parsers.cfparse`, `parsers.re`, `parsers.string`, and aliases).
 * - Records exact 0-based line/column `TextSpan` ranges for the decorator,
 *   pattern content, string literal, target fixture, and target function.
 * - Keeps custom parsers and dynamic expressions explicitly unknown/dynamic
 *   without guessing or importing user modules.
 * - Uses strict linear-time scanning with zero backtracking regexes.
 */

export type PytestBddStepKeyword = 'given' | 'when' | 'then' | 'step';

export type PytestBddParserKind =
    | 'literal'
    | 'parse'
    | 'cfparse'
    | 're'
    | 'custom'
    | 'unknown';

export type PytestBddDecoratorEvaluationStatus =
    | 'static'
    | 'custom_parser'
    | 'dynamic';

export type PytestBddDynamicReason =
    | 'interpolated_fstring'
    | 'dynamic_expression'
    | 'missing_pattern_argument'
    | 'unclosed_string_literal'
    | 'custom_parser_call';

export interface PytestBddStepDecorator {
    /** Canonical keyword (`given`, `when`, `then`, `step`). */
    readonly type: PytestBddStepKeyword;
    /** Exact decorator expression used in source (e.g. `given`, `g`, `bdd.when`). */
    readonly decoratorExpression: string;
    /** Resolved parser kind (`literal` by default for plain pytest-bdd strings). */
    readonly parserKind: PytestBddParserKind;
    /** Explicit evaluation state separating static definitions from custom/dynamic ones. */
    readonly evaluationStatus: PytestBddDecoratorEvaluationStatus;
    readonly dynamicReason?: PytestBddDynamicReason;
    readonly customParserName?: string;
    /** Unescaped static pattern string when `evaluationStatus === 'static'`, or raw expression otherwise. */
    readonly pattern: string;
    /** Raw inner text of the literal before unescaping (useful for precise range renames). */
    readonly rawPatternText: string;
    /** Full raw argument list inside `@decorator(...)`. */
    readonly rawArg: string;
    readonly isStringLiteral: boolean;
    readonly isRawString: boolean;
    readonly isMultiline: boolean;
    readonly isConcatenatedLiteral: boolean;
    readonly isInterpolatedFString: boolean;
    readonly quoteDelimiter?: PythonQuoteDelimiter;
    readonly stringPrefix?: string;
    /** Regex flags extracted from `parsers.re(..., flags=...)` (`i`, `m`, `s`, `a`, `u`). */
    readonly reFlags?: string;
    /** True when `parsers.re(..., flags=...)` includes unsupported or dynamic flags (e.g. `re.VERBOSE`, `re.LOCALE`, variables). */
    readonly hasUnsupportedReFlags?: boolean;
    /** Raw `flags=...` expression when unsupported/dynamic flags were detected. */
    readonly rawReFlags?: string;
    /** Static keys declared inside `extra_types={...}` on `parsers.parse`/`parsers.cfparse`. */
    readonly extraTypeNames: readonly string[];
    /** Static key -> raw Python expression map from `extra_types={...}` or `extra_types=dict(...)`. */
    readonly extraTypeEntries?: Readonly<Record<string, string>>;
    /** Static keys declared inside `converters={...}` on the step decorator. */
    readonly converterNames: readonly string[];
    /** Static key -> raw Python expression map from `converters={...}` or `converters=dict(...)`. */
    readonly converterEntries?: Readonly<Record<string, string>>;
    /** Explicit `case_sensitive=True|False` argument on `parsers.parse`/`parsers.cfparse`, if present. */
    readonly caseSensitive?: boolean;
    /** Optional `target_fixture="..."` name declared on the decorator. */
    readonly targetFixture?: string;
    readonly targetFixtureSpan?: TextSpan;
    /** 0-based index of this decorator within the target function's decorator stack. */
    readonly stackIndex: number;
    /** Exact 0-based range of the entire `@decorator(...)` expression. */
    readonly decoratorRange: TextSpan;
    /** Exact inner text range of the pattern literal (present for single static literals). */
    readonly patternSpan?: TextSpan;
    /** Exact outer range of the string literal including prefix and quotes. */
    readonly literalSpan?: TextSpan;
    /** Exact range of the parser call expression (e.g. `parsers.parse(...)`), if present. */
    readonly parserCallSpan?: TextSpan;
    readonly functionName?: string;
    readonly functionRange?: TextSpan;
    readonly functionParams: readonly string[];
    readonly isAsync: boolean;
    readonly documentation?: string;
}

export interface PytestBddImportBindingsSnapshot {
    /** Local alias -> step keyword (`given` | `when` | `then` | `step`). */
    readonly stepAliases: Readonly<Record<string, PytestBddStepKeyword>>;
    /** Local module alias -> `'pytest_bdd'` | `'pytest_bdd.steps'`. */
    readonly stepModuleAliases: Readonly<Record<string, 'pytest_bdd' | 'pytest_bdd.steps'>>;
    /** Local parser module alias -> `'pytest_bdd.parsers'`. */
    readonly parserModuleAliases: readonly string[];
    /** Local parser callable alias -> `'parse' | 'cfparse' | 're' | 'literal'`. */
    readonly parserCallableAliases: Readonly<Record<string, 'parse' | 'cfparse' | 're' | 'literal'>>;
}

export interface PytestBddExtractionResult {
    readonly decorators: readonly PytestBddStepDecorator[];
    readonly imports: PytestBddImportBindingsSnapshot;
}

export interface PytestBddIndexedStepDefinition extends PytestBddStepDecorator {
    readonly id: string;
    readonly uri: string;
    readonly projectRootCanonicalUri?: string;
}

const STEP_KEYWORDS = new Set<string>(['given', 'when', 'then', 'step']);
const PARSER_CALLABLES: Readonly<Record<string, 'parse' | 'cfparse' | 're' | 'literal'>> = {
    parse: 'parse',
    cfparse: 'cfparse',
    re: 're',
    string: 'literal'
};

export interface LineOffsetIndex {
    readonly lineStarts: readonly number[];
}

export function buildLineOffsetIndex(content: string): LineOffsetIndex {
    const starts: number[] = [0];
    for (let i = 0; i < content.length; i++) {
        if (content[i] === '\n') {
            starts.push(i + 1);
        }
    }
    return { lineStarts: starts };
}

export function offsetToLineCol(index: LineOffsetIndex, offset: number): { line: number; col: number } {
    const starts = index.lineStarts;
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (starts[mid] <= offset) {
            lo = mid;
        } else {
            hi = mid - 1;
        }
    }
    return { line: lo, col: offset - starts[lo] };
}

export function makeSpan(index: LineOffsetIndex, startOffset: number, endOffset: number): TextSpan {
    const start = offsetToLineCol(index, startOffset);
    const end = offsetToLineCol(index, endOffset);
    return {
        startLine: start.line,
        startCol: start.col,
        endLine: end.line,
        endCol: end.col
    };
}

export function isIdentStart(ch: string): boolean {
    if (!ch) {
        return false;
    }
    const code = ch.charCodeAt(0);
    return (
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        code === 95
    );
}

export function isIdentPart(ch: string): boolean {
    if (!ch) {
        return false;
    }
    const code = ch.charCodeAt(0);
    return (
        (code >= 65 && code <= 90) ||
        (code >= 97 && code <= 122) ||
        (code >= 48 && code <= 57) ||
        code === 95
    );
}

export interface ScannedStringLiteral {
    readonly prefix: string;
    readonly quoteDelimiter: PythonQuoteDelimiter;
    readonly rawInnerText: string;
    readonly isRaw: boolean;
    readonly isFString: boolean;
    readonly isMultiline: boolean;
    readonly closed: boolean;
    readonly literalStartOffset: number;
    readonly literalEndOffset: number;
    readonly innerStartOffset: number;
    readonly innerEndOffset: number;
}

/**
 * Checks whether `content` at `offset` starts a Python string literal
 * (including `r`, `u`, `f`, `b`, `rf`, `fr`, `rb`, `br` prefixes and
 * single or triple quotes) and scans it in strict linear time.
 */
export function scanPythonStringAt(content: string, offset: number): ScannedStringLiteral | undefined {
    const len = content.length;
    if (offset >= len) {
        return undefined;
    }
    let quoteIdx = offset;
    const ch = content[offset];
    if (ch !== '\'' && ch !== '"') {
        const p1 = ch.toLowerCase();
        if (
            (p1 === 'r' || p1 === 'u' || p1 === 'f' || p1 === 'b') &&
            offset + 1 < len &&
            (content[offset + 1] === '\'' || content[offset + 1] === '"')
        ) {
            quoteIdx = offset + 1;
        } else if (offset + 2 < len && (content[offset + 2] === '\'' || content[offset + 2] === '"')) {
            const p2 = content.slice(offset, offset + 2).toLowerCase();
            if (p2 === 'rf' || p2 === 'fr' || p2 === 'rb' || p2 === 'br') {
                quoteIdx = offset + 2;
            } else {
                return undefined;
            }
        } else {
            return undefined;
        }
    }

    const prefix = content.slice(offset, quoteIdx);
    const prefixLower = prefix.toLowerCase();
    const quoteChar = content[quoteIdx];
    const isTriple =
        quoteIdx + 2 < len &&
        content[quoteIdx + 1] === quoteChar &&
        content[quoteIdx + 2] === quoteChar;
    const delimiter = (isTriple ? quoteChar.repeat(3) : quoteChar) as PythonQuoteDelimiter;
    const innerStartOffset = quoteIdx + delimiter.length;
    let i = innerStartOffset;
    let closed = false;
    let innerEndOffset = len;

    while (i < len) {
        if (content.startsWith(delimiter, i)) {
            innerEndOffset = i;
            i += delimiter.length;
            closed = true;
            break;
        }
        if (content[i] === '\\') {
            i = Math.min(len, i + 2);
        } else {
            i++;
        }
    }

    const rawInnerText = content.slice(innerStartOffset, innerEndOffset);
    return {
        prefix,
        quoteDelimiter: delimiter,
        rawInnerText,
        isRaw: prefixLower.includes('r'),
        isFString: prefixLower.includes('f'),
        isMultiline: rawInnerText.includes('\n'),
        closed,
        literalStartOffset: offset,
        literalEndOffset: i,
        innerStartOffset,
        innerEndOffset
    };
}

export function skipWhitespaceAndComments(content: string, offset: number, endOffset: number): number {
    let i = offset;
    while (i < endOffset) {
        const ch = content[i];
        if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
            i++;
        } else if (ch === '#') {
            while (i < endOffset && content[i] !== '\n') {
                i++;
            }
        } else if (ch === '\\' && i + 1 < endOffset && (content[i + 1] === '\n' || content[i + 1] === '\r')) {
            i += 2;
            if (i < endOffset && content[i - 1] === '\r' && content[i] === '\n') {
                i++;
            }
        } else {
            break;
        }
    }
    return i;
}

export function findMatchingCloseDelimiter(
    content: string,
    openOffset: number,
    openChar: '(' | '[' | '{',
    closeChar: ')' | ']' | '}'
): number {
    const len = content.length;
    if (content[openOffset] !== openChar) {
        return -1;
    }
    let depth = 1;
    let i = openOffset + 1;
    while (i < len && depth > 0) {
        const ch = content[i];
        if (ch === '#') {
            while (i < len && content[i] !== '\n') {
                i++;
            }
            continue;
        }
        const prev = i > 0 ? content[i - 1] : '';
        if (ch === '\'' || ch === '"' || (!isIdentPart(prev) && scanPythonStringAt(content, i))) {
            const str = scanPythonStringAt(content, i);
            if (str) {
                i = str.literalEndOffset;
                continue;
            }
        }
        if (ch === openChar) {
            depth++;
        } else if (ch === closeChar) {
            depth--;
            if (depth === 0) {
                return i;
            }
        }
        i++;
    }
    return -1;
}

export interface ParsedCallArgument {
    readonly keyword?: string;
    readonly valueStartOffset: number;
    readonly valueEndOffset: number;
    readonly rawValue: string;
}

/**
 * Splits a Python call argument list (`content.slice(start, end)`) at top-level
 * commas, respecting nested `()`, `[]`, `{}`, comments, and string literals.
 */
export function splitPythonCallArguments(
    content: string,
    startOffset: number,
    endOffset: number
): ParsedCallArgument[] {
    const args: ParsedCallArgument[] = [];
    let segStart = startOffset;
    let depth = 0;
    let i = startOffset;

    const pushSegment = (rawStart: number, rawEnd: number) => {
        const trimmedStart = skipWhitespaceAndComments(content, rawStart, rawEnd);
        let trimmedEnd = rawEnd;
        while (trimmedEnd > trimmedStart) {
            const ch = content[trimmedEnd - 1];
            if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
                trimmedEnd--;
            } else {
                break;
            }
        }
        if (trimmedStart >= trimmedEnd) {
            return;
        }

        // Check for top-level `keyword = value` (must not be `==`, `!=`, `<=`, `>=`, `:=`)
        let scan = trimmedStart;
        if (isIdentStart(content[scan])) {
            while (scan < trimmedEnd && isIdentPart(content[scan])) {
                scan++;
            }
            const identEnd = scan;
            scan = skipWhitespaceAndComments(content, scan, trimmedEnd);
            if (
                scan < trimmedEnd &&
                content[scan] === '=' &&
                (scan + 1 >= trimmedEnd || content[scan + 1] !== '=')
            ) {
                const kwName = content.slice(trimmedStart, identEnd);
                const valStart = skipWhitespaceAndComments(content, scan + 1, trimmedEnd);
                args.push({
                    keyword: kwName,
                    valueStartOffset: valStart,
                    valueEndOffset: trimmedEnd,
                    rawValue: content.slice(valStart, trimmedEnd)
                });
                return;
            }
        }

        args.push({
            valueStartOffset: trimmedStart,
            valueEndOffset: trimmedEnd,
            rawValue: content.slice(trimmedStart, trimmedEnd)
        });
    };

    while (i < endOffset) {
        const ch = content[i];
        if (ch === '#') {
            while (i < endOffset && content[i] !== '\n') {
                i++;
            }
            continue;
        }
        const prev = i > 0 ? content[i - 1] : '';
        if (ch === '\'' || ch === '"' || (!isIdentPart(prev) && scanPythonStringAt(content, i))) {
            const str = scanPythonStringAt(content, i);
            if (str) {
                i = Math.min(endOffset, str.literalEndOffset);
                continue;
            }
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            depth++;
        } else if (ch === ')' || ch === ']' || ch === '}') {
            if (depth > 0) {
                depth--;
            }
        } else if (ch === ',' && depth === 0) {
            pushSegment(segStart, i);
            segStart = i + 1;
        }
        i++;
    }
    pushSegment(segStart, endOffset);
    return args;
}

export interface ParsedStaticStringExpr {
    readonly kind: 'static' | 'interpolated_fstring' | 'unclosed_string' | 'not_string';
    readonly value?: string;
    readonly rawInnerText?: string;
    readonly isRaw?: boolean;
    readonly isMultiline?: boolean;
    readonly isConcatenated?: boolean;
    readonly quoteDelimiter?: PythonQuoteDelimiter;
    readonly stringPrefix?: string;
    readonly patternSpan?: TextSpan;
    readonly literalSpan?: TextSpan;
}

/**
 * Evaluates a Python expression slice strictly as a single string literal or
 * implicitly concatenated adjacent string literals (optionally wrapped in
 * parentheses). Never evaluates `+`, variables, calls, or interpolated f-strings.
 */
export function parseStaticStringExpression(
    content: string,
    startOffset: number,
    endOffset: number,
    lineIndex: LineOffsetIndex
): ParsedStaticStringExpr {
    let s = skipWhitespaceAndComments(content, startOffset, endOffset);
    let e = endOffset;
    while (e > s && (content[e - 1] === ' ' || content[e - 1] === '\t' || content[e - 1] === '\r' || content[e - 1] === '\n')) {
        e--;
    }
    // Strip balanced outer parentheses wrapping a string literal expression: ("a" "b")
    while (s < e && content[s] === '(') {
        const closeIdx = findMatchingCloseDelimiter(content, s, '(', ')');
        if (closeIdx === e - 1) {
            s = skipWhitespaceAndComments(content, s + 1, closeIdx);
            e = closeIdx;
            while (e > s && (content[e - 1] === ' ' || content[e - 1] === '\t' || content[e - 1] === '\r' || content[e - 1] === '\n')) {
                e--;
            }
        } else {
            break;
        }
    }

    if (s >= e) {
        return { kind: 'not_string' };
    }

    const literals: ScannedStringLiteral[] = [];
    let cursor = s;
    while (cursor < e) {
        cursor = skipWhitespaceAndComments(content, cursor, e);
        if (cursor >= e) {
            break;
        }
        const scanned = scanPythonStringAt(content, cursor);
        if (!scanned || scanned.literalEndOffset > e) {
            return { kind: 'not_string' };
        }
        if (!scanned.closed) {
            return { kind: 'unclosed_string' };
        }
        if (scanned.isFString && hasFStringInterpolation(scanned.rawInnerText)) {
            return { kind: 'interpolated_fstring' };
        }
        literals.push(scanned);
        cursor = scanned.literalEndOffset;
    }

    if (literals.length === 0) {
        return { kind: 'not_string' };
    }

    const isConcatenated = literals.length > 1;
    const unescapedParts = literals.map(lit => unescapePythonStringLiteral(lit.rawInnerText, lit.isRaw));
    const value = unescapedParts.join('');
    const first = literals[0];
    const last = literals[literals.length - 1];
    const isMultiline =
        literals.some(l => l.isMultiline) ||
        offsetToLineCol(lineIndex, first.literalStartOffset).line !==
            offsetToLineCol(lineIndex, last.literalEndOffset).line;

    return {
        kind: 'static',
        value,
        rawInnerText: isConcatenated ? value : first.rawInnerText,
        isRaw: first.isRaw,
        isMultiline,
        isConcatenated,
        quoteDelimiter: isConcatenated ? undefined : first.quoteDelimiter,
        stringPrefix: isConcatenated ? undefined : first.prefix,
        patternSpan: isConcatenated
            ? undefined
            : makeSpan(lineIndex, first.innerStartOffset, first.innerEndOffset),
        literalSpan: makeSpan(lineIndex, first.literalStartOffset, last.literalEndOffset)
    };
}

function extractStaticDictEntries(
    content: string,
    startOffset: number,
    endOffset: number
): { keys: string[]; entries: Record<string, string> } {
    const s = skipWhitespaceAndComments(content, startOffset, endOffset);
    let e = endOffset;
    while (e > s && (content[e - 1] === ' ' || content[e - 1] === '\t' || content[e - 1] === '\r' || content[e - 1] === '\n')) {
        e--;
    }
    const keys: string[] = [];
    const entries: Record<string, string> = {};
    if (s >= e) {
        return { keys, entries };
    }

    // Case 1: Dict literal `{ "Key": expr, ... }`
    if (content[s] === '{') {
        const closeIdx = findMatchingCloseDelimiter(content, s, '{', '}');
        if (closeIdx !== e - 1) {
            return { keys, entries };
        }
        const rawEntries = splitPythonCallArguments(content, s + 1, closeIdx);
        for (const entry of rawEntries) {
            const raw = entry.rawValue;
            const trimmed = raw.trim();
            const keyStr = scanPythonStringAt(trimmed, 0);
            if (!keyStr || !keyStr.closed) {
                continue;
            }
            const afterKey = trimmed.slice(keyStr.literalEndOffset).trimStart();
            if (!afterKey.startsWith(':')) {
                continue;
            }
            const key = unescapePythonStringLiteral(keyStr.rawInnerText, keyStr.isRaw);
            const val = afterKey.slice(1).trim();
            if (key) {
                if (!keys.includes(key)) {
                    keys.push(key);
                }
                if (val) {
                    entries[key] = val;
                }
            }
        }
        return { keys, entries };
    }

    // Case 2: `dict(Key=expr, ...)`
    if (content.startsWith('dict', s)) {
        const afterDict = skipWhitespaceAndComments(content, s + 4, e);
        if (afterDict < e && content[afterDict] === '(') {
            const closeIdx = findMatchingCloseDelimiter(content, afterDict, '(', ')');
            if (closeIdx === e - 1) {
                const kwargs = splitPythonCallArguments(content, afterDict + 1, closeIdx);
                for (const kw of kwargs) {
                    if (kw.keyword) {
                        if (!keys.includes(kw.keyword)) {
                            keys.push(kw.keyword);
                        }
                        if (kw.rawValue) {
                            entries[kw.keyword] = kw.rawValue;
                        }
                    }
                }
            }
        }
    }

    return { keys, entries };
}

function parseStaticBoolLiteral(raw: string): boolean | undefined {
    const trimmed = raw.trim();
    if (trimmed === 'True') {
        return true;
    }
    if (trimmed === 'False') {
        return false;
    }
    return undefined;
}

interface ExtractedRegexFlagsResult {
    readonly flags?: string;
    readonly unsupported: boolean;
    readonly rawExpr?: string;
}

function stripOuterParens(expr: string): string {
    let cur = expr.trim();
    while (cur.startsWith('(') && cur.endsWith(')')) {
        let depth = 0;
        let wrapsAll = true;
        for (let i = 0; i < cur.length; i++) {
            const ch = cur[i];
            if (ch === '(') {
                depth++;
            } else if (ch === ')') {
                depth--;
                if (depth === 0 && i < cur.length - 1) {
                    wrapsAll = false;
                    break;
                }
            }
        }
        if (!wrapsAll || depth !== 0) {
            break;
        }
        cur = cur.slice(1, -1).trim();
    }
    return cur;
}

function extractRegexFlags(rawFlagExpr: string): ExtractedRegexFlagsResult {
    const cleaned = rawFlagExpr.replace(/#[^\r\n]*/g, '').trim();
    if (!cleaned) {
        return { unsupported: false };
    }
    const unwrapped = stripOuterParens(cleaned);
    if (!unwrapped || unwrapped === '0' || unwrapped === 'None') {
        return { unsupported: false };
    }

    const tokens = unwrapped.split('|').map(part => stripOuterParens(part));
    let flags = '';
    let unsupported = false;

    const addFlag = (f: string) => {
        if (!flags.includes(f)) {
            flags += f;
        }
    };

    for (const token of tokens) {
        if (!token) {
            unsupported = true;
            continue;
        }
        if (token === '0') {
            continue;
        }
        const match = /^(?:(?:[A-Za-z_][A-Za-z0-9_]*\.)?(?:RegexFlag\.)?)?(IGNORECASE|I|MULTILINE|M|DOTALL|S|ASCII|A|UNICODE|U)$/.exec(
            token
        );
        if (!match) {
            unsupported = true;
            continue;
        }
        const flagName = match[1];
        if (flagName === 'IGNORECASE' || flagName === 'I') {
            addFlag('i');
        } else if (flagName === 'MULTILINE' || flagName === 'M') {
            addFlag('m');
        } else if (flagName === 'DOTALL' || flagName === 'S') {
            addFlag('s');
        } else if (flagName === 'ASCII' || flagName === 'A') {
            addFlag('a');
        } else if (flagName === 'UNICODE' || flagName === 'U') {
            addFlag('u');
        }
    }

    if (flags.includes('a') && flags.includes('u')) {
        unsupported = true;
    }

    return {
        ...(flags ? { flags } : {}),
        unsupported,
        ...(unsupported ? { rawExpr: rawFlagExpr.trim() } : {})
    };
}

interface MutableImportBindings {
    stepAliases: Map<string, PytestBddStepKeyword>;
    stepModuleAliases: Map<string, 'pytest_bdd' | 'pytest_bdd.steps'>;
    parserModuleAliases: Set<string>;
    parserCallableAliases: Map<string, 'parse' | 'cfparse' | 're' | 'literal'>;
}

function createEmptyBindings(): MutableImportBindings {
    return {
        stepAliases: new Map(),
        stepModuleAliases: new Map(),
        parserModuleAliases: new Set(),
        parserCallableAliases: new Map()
    };
}

function unbindLocalName(bindings: MutableImportBindings, name: string): void {
    bindings.stepAliases.delete(name);
    bindings.stepModuleAliases.delete(name);
    bindings.parserModuleAliases.delete(name);
    bindings.parserCallableAliases.delete(name);
}

export function parseImportItemsClause(clause: string): Array<{ imported: string; local: string }> {
    const cleaned = clause.replace(/#[^\r\n]*/g, '').replace(/[()\\\r\n]/g, ' ').trim();
    if (!cleaned) {
        return [];
    }
    const items: Array<{ imported: string; local: string }> = [];
    for (const rawPart of cleaned.split(',')) {
        const part = rawPart.trim();
        if (!part || part === '*') {
            continue;
        }
        const tokens = part.split(/\s+/);
        if (tokens.length === 1) {
            items.push({ imported: tokens[0], local: tokens[0] });
        } else if (tokens.length === 3 && tokens[1] === 'as') {
            items.push({ imported: tokens[0], local: tokens[2] });
        }
    }
    return items;
}

function applyImportStatement(bindings: MutableImportBindings, stmt: string): void {
    const normalized = stmt.replace(/#[^\r\n]*/g, '').replace(/\\\r?\n/g, ' ').trim();
    if (normalized.startsWith('from ') || normalized.startsWith('from\t')) {
        const afterFrom = normalized.slice(5).trimStart();
        const importIdx = afterFrom.search(/\s+import\b/);
        if (importIdx <= 0) {
            return;
        }
        const moduleName = afterFrom.slice(0, importIdx).trim();
        const rest = afterFrom.slice(importIdx).replace(/^\s*import\b/, '').trim();
        const items = parseImportItemsClause(rest);

        for (const item of items) {
            // Re-importing the same local name from another module shadows any prior pytest_bdd binding
            unbindLocalName(bindings, item.local);

            if (moduleName === 'pytest_bdd') {
                if (STEP_KEYWORDS.has(item.imported)) {
                    bindings.stepAliases.set(item.local, item.imported as PytestBddStepKeyword);
                } else if (item.imported === 'parsers') {
                    bindings.parserModuleAliases.add(item.local);
                } else if (item.imported === 'steps') {
                    bindings.stepModuleAliases.set(item.local, 'pytest_bdd.steps');
                }
            } else if (moduleName === 'pytest_bdd.steps') {
                if (STEP_KEYWORDS.has(item.imported)) {
                    bindings.stepAliases.set(item.local, item.imported as PytestBddStepKeyword);
                }
            } else if (moduleName === 'pytest_bdd.parsers') {
                const parserKind = PARSER_CALLABLES[item.imported];
                if (parserKind) {
                    bindings.parserCallableAliases.set(item.local, parserKind);
                }
            }
        }
        return;
    }

    if (normalized.startsWith('import ') || normalized.startsWith('import\t')) {
        const rest = normalized.slice(7).trim();
        const items = parseImportItemsClause(rest);
        for (const item of items) {
            const localRoot = item.local === item.imported ? item.imported.split('.')[0] : item.local;
            unbindLocalName(bindings, localRoot);
            if (item.imported === 'pytest_bdd') {
                bindings.stepModuleAliases.set(localRoot, 'pytest_bdd');
            } else if (item.imported === 'pytest_bdd.steps') {
                if (item.local !== item.imported) {
                    bindings.stepModuleAliases.set(item.local, 'pytest_bdd.steps');
                } else {
                    bindings.stepModuleAliases.set('pytest_bdd', 'pytest_bdd');
                }
            } else if (item.imported === 'pytest_bdd.parsers') {
                if (item.local !== item.imported) {
                    bindings.parserModuleAliases.add(item.local);
                } else {
                    bindings.stepModuleAliases.set('pytest_bdd', 'pytest_bdd');
                }
            }
        }
    }
}

function resolveStepDecoratorKeyword(
    expr: string,
    bindings: MutableImportBindings
): PytestBddStepKeyword | undefined {
    const parts = expr.split('.').map(p => p.trim()).filter(Boolean);
    if (parts.length === 1) {
        return bindings.stepAliases.get(parts[0]);
    }
    if (parts.length === 2) {
        const modKind = bindings.stepModuleAliases.get(parts[0]);
        if (modKind && STEP_KEYWORDS.has(parts[1])) {
            return parts[1] as PytestBddStepKeyword;
        }
    }
    if (parts.length === 3) {
        const modKind = bindings.stepModuleAliases.get(parts[0]);
        if (modKind === 'pytest_bdd' && parts[1] === 'steps' && STEP_KEYWORDS.has(parts[2])) {
            return parts[2] as PytestBddStepKeyword;
        }
    }
    return undefined;
}

function resolveParserCallKind(
    calleeExpr: string,
    bindings: MutableImportBindings
): { kind: 'parse' | 'cfparse' | 're' | 'literal' } | { kind: 'custom'; customName: string } | undefined {
    const parts = calleeExpr.split('.').map(p => p.trim()).filter(Boolean);
    if (parts.length === 0) {
        return undefined;
    }
    if (parts.length === 1) {
        const direct = bindings.parserCallableAliases.get(parts[0]);
        if (direct) {
            return { kind: direct };
        }
        return { kind: 'custom', customName: parts[0] };
    }
    if (parts.length === 2) {
        if (bindings.parserModuleAliases.has(parts[0])) {
            const known = PARSER_CALLABLES[parts[1]];
            if (known) {
                return { kind: known };
            }
        }
        return { kind: 'custom', customName: calleeExpr };
    }
    if (parts.length === 3) {
        if (bindings.stepModuleAliases.get(parts[0]) === 'pytest_bdd' && parts[1] === 'parsers') {
            const known = PARSER_CALLABLES[parts[2]];
            if (known) {
                return { kind: known };
            }
        }
        return { kind: 'custom', customName: calleeExpr };
    }
    return { kind: 'custom', customName: calleeExpr };
}

export function readQualifiedIdent(content: string, startOffset: number, endOffset: number): { text: string; endOffset: number } | undefined {
    let i = startOffset;
    if (i >= endOffset || !isIdentStart(content[i])) {
        return undefined;
    }
    while (i < endOffset && isIdentPart(content[i])) {
        i++;
    }
    while (i < endOffset) {
        const afterWs = skipWhitespaceAndComments(content, i, endOffset);
        if (afterWs < endOffset && content[afterWs] === '.') {
            const nextStart = skipWhitespaceAndComments(content, afterWs + 1, endOffset);
            if (nextStart < endOffset && isIdentStart(content[nextStart])) {
                let segEnd = nextStart + 1;
                while (segEnd < endOffset && isIdentPart(content[segEnd])) {
                    segEnd++;
                }
                i = segEnd;
                continue;
            }
        }
        break;
    }
    const raw = content.slice(startOffset, i);
    const compact = raw.replace(/\s+/g, '');
    return { text: compact, endOffset: i };
}

export interface ParsedFunctionTarget {
    readonly functionName: string;
    readonly functionRange: TextSpan;
    readonly functionParams: readonly string[];
    readonly isAsync: boolean;
    readonly documentation?: string;
    readonly nextOffset: number;
}

function extractParameterNames(content: string, openParen: number, closeParen: number): string[] {
    const rawArgs = splitPythonCallArguments(content, openParen + 1, closeParen);
    const params: string[] = [];
    for (const arg of rawArgs) {
        let candidate = arg.keyword ?? arg.rawValue;
        candidate = candidate.trim();
        if (!candidate || candidate === '/' || candidate === '*') {
            continue;
        }
        candidate = candidate.replace(/^\*{1,2}/, '').trim();
        const colonIdx = candidate.indexOf(':');
        if (colonIdx > 0) {
            candidate = candidate.slice(0, colonIdx).trim();
        }
        const eqIdx = candidate.indexOf('=');
        if (eqIdx > 0) {
            candidate = candidate.slice(0, eqIdx).trim();
        }
        if (candidate && isIdentStart(candidate[0])) {
            let valid = true;
            for (let k = 1; k < candidate.length; k++) {
                if (!isIdentPart(candidate[k])) {
                    valid = false;
                    break;
                }
            }
            if (valid) {
                params.push(candidate);
            }
        }
    }
    return params;
}

export function parseFunctionHeaderAt(
    content: string,
    startOffset: number,
    lineIndex: LineOffsetIndex
): ParsedFunctionTarget | undefined {
    const len = content.length;
    let cursor = startOffset;
    let isAsync = false;

    if (content.startsWith('async', cursor) && cursor + 5 < len && (content[cursor + 5] === ' ' || content[cursor + 5] === '\t')) {
        const afterAsync = skipWhitespaceAndComments(content, cursor + 5, len);
        if (content.startsWith('def', afterAsync) && afterAsync + 3 < len && (content[afterAsync + 3] === ' ' || content[afterAsync + 3] === '\t')) {
            isAsync = true;
            cursor = afterAsync + 3;
        } else {
            return undefined;
        }
    } else if (content.startsWith('def', cursor) && cursor + 3 < len && (content[cursor + 3] === ' ' || content[cursor + 3] === '\t')) {
        cursor = cursor + 3;
    } else {
        return undefined;
    }

    const nameStart = skipWhitespaceAndComments(content, cursor, len);
    if (nameStart >= len || !isIdentStart(content[nameStart])) {
        return undefined;
    }
    let nameEnd = nameStart + 1;
    while (nameEnd < len && isIdentPart(content[nameEnd])) {
        nameEnd++;
    }
    const functionName = content.slice(nameStart, nameEnd);
    const parenStart = skipWhitespaceAndComments(content, nameEnd, len);
    if (parenStart >= len || content[parenStart] !== '(') {
        return undefined;
    }
    const parenClose = findMatchingCloseDelimiter(content, parenStart, '(', ')');
    if (parenClose === -1) {
        return undefined;
    }

    const functionParams = extractParameterNames(content, parenStart, parenClose);

    // Find header-terminating `:` (after optional `-> ReturnType` annotation)
    let headerEnd = parenClose + 1;
    let bracketDepth = 0;
    while (headerEnd < len) {
        const ch = content[headerEnd];
        if (ch === '#') {
            while (headerEnd < len && content[headerEnd] !== '\n') {
                headerEnd++;
            }
            continue;
        }
        const prev = headerEnd > 0 ? content[headerEnd - 1] : '';
        if (ch === '\'' || ch === '"' || (!isIdentPart(prev) && scanPythonStringAt(content, headerEnd))) {
            const str = scanPythonStringAt(content, headerEnd);
            if (str) {
                headerEnd = str.literalEndOffset;
                continue;
            }
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            bracketDepth++;
        } else if (ch === ')' || ch === ']' || ch === '}') {
            if (bracketDepth > 0) {
                bracketDepth--;
            }
        } else if (ch === ':' && bracketDepth === 0) {
            headerEnd++;
            break;
        }
        headerEnd++;
    }

    // Optional docstring immediately following function header
    let documentation: string | undefined;
    const bodyStart = skipWhitespaceAndComments(content, headerEnd, len);
    const docLit = scanPythonStringAt(content, bodyStart);
    if (docLit && docLit.closed && !docLit.isFString) {
        documentation = unescapePythonStringLiteral(docLit.rawInnerText, docLit.isRaw).trim();
    }

    return {
        functionName,
        functionRange: makeSpan(lineIndex, startOffset, headerEnd),
        functionParams: Object.freeze(functionParams),
        isAsync,
        ...(documentation ? { documentation } : {}),
        nextOffset: headerEnd
    };
}

interface PendingStepDecorator {
    readonly type: PytestBddStepKeyword;
    readonly decoratorExpression: string;
    readonly parserKind: PytestBddParserKind;
    readonly evaluationStatus: PytestBddDecoratorEvaluationStatus;
    readonly dynamicReason?: PytestBddDynamicReason;
    readonly customParserName?: string;
    readonly pattern: string;
    readonly rawPatternText: string;
    readonly rawArg: string;
    readonly isStringLiteral: boolean;
    readonly isRawString: boolean;
    readonly isMultiline: boolean;
    readonly isConcatenatedLiteral: boolean;
    readonly isInterpolatedFString: boolean;
    readonly quoteDelimiter?: PythonQuoteDelimiter;
    readonly stringPrefix?: string;
    readonly reFlags?: string;
    readonly extraTypeNames: readonly string[];
    readonly extraTypeEntries?: Readonly<Record<string, string>>;
    readonly converterNames: readonly string[];
    readonly converterEntries?: Readonly<Record<string, string>>;
    readonly caseSensitive?: boolean;
    readonly targetFixture?: string;
    readonly targetFixtureSpan?: TextSpan;
    readonly stackIndex: number;
    readonly decoratorRange: TextSpan;
    readonly patternSpan?: TextSpan;
    readonly literalSpan?: TextSpan;
    readonly parserCallSpan?: TextSpan;
}

/**
 * Extracts all static and dynamic `pytest-bdd` step decorators from a Python
 * source string without executing or importing user code.
 */
export function extractPytestBddStepDecorators(content: string): PytestBddExtractionResult {
    const lineIndex = buildLineOffsetIndex(content);
    const bindings = createEmptyBindings();
    const results: PytestBddStepDecorator[] = [];
    let pendingStack: PendingStepDecorator[] = [];
    let currentStackTotalDecorators = 0;

    const flushPendingWithoutFunction = () => {
        for (const item of pendingStack) {
            results.push(
                Object.freeze({
                    ...item,
                    functionParams: Object.freeze([]),
                    isAsync: false
                })
            );
        }
        pendingStack = [];
        currentStackTotalDecorators = 0;
    };

    const flushPendingWithFunction = (fn: ParsedFunctionTarget) => {
        for (const item of pendingStack) {
            results.push(
                Object.freeze({
                    ...item,
                    functionName: fn.functionName,
                    functionRange: fn.functionRange,
                    functionParams: fn.functionParams,
                    isAsync: fn.isAsync,
                    ...(fn.documentation ? { documentation: fn.documentation } : {})
                })
            );
        }
        pendingStack = [];
        currentStackTotalDecorators = 0;
    };

    const len = content.length;
    let i = 0;

    while (i < len) {
        const lineStart = i;
        // Skip leading indentation on this line
        while (i < len && (content[i] === ' ' || content[i] === '\t')) {
            i++;
        }
        const indent = i - lineStart;

        if (i >= len) {
            break;
        }
        const ch = content[i];

        // Blank line or comment line
        if (ch === '\r' || ch === '\n') {
            i = ch === '\r' && content[i + 1] === '\n' ? i + 2 : i + 1;
            continue;
        }
        if (ch === '#') {
            while (i < len && content[i] !== '\n') {
                i++;
            }
            if (i < len) {
                i++;
            }
            continue;
        }

        // Top-level or body standalone string literal / docstring
        const strAtLine = scanPythonStringAt(content, i);
        if (strAtLine) {
            if (pendingStack.length > 0) {
                flushPendingWithoutFunction();
            }
            i = strAtLine.literalEndOffset;
            while (i < len && content[i] !== '\n') {
                i++;
            }
            if (i < len) {
                i++;
            }
            continue;
        }

        // Module-level import statements (`from ... import ...` / `import ...`)
        if (
            indent === 0 &&
            (content.startsWith('from ', i) ||
                content.startsWith('from\t', i) ||
                content.startsWith('import ', i) ||
                content.startsWith('import\t', i))
        ) {
            if (pendingStack.length > 0) {
                flushPendingWithoutFunction();
            }
            const stmtStart = i;
            let parenDepth = 0;
            while (i < len) {
                const c = content[i];
                if (c === '#') {
                    while (i < len && content[i] !== '\n') {
                        i++;
                    }
                    if (parenDepth === 0) {
                        break;
                    }
                    continue;
                }
                if (c === '(') {
                    parenDepth++;
                } else if (c === ')') {
                    if (parenDepth > 0) {
                        parenDepth--;
                    }
                } else if (c === '\\' && i + 1 < len && (content[i + 1] === '\n' || content[i + 1] === '\r')) {
                    i += 2;
                    if (i < len && content[i - 1] === '\r' && content[i] === '\n') {
                        i++;
                    }
                    continue;
                } else if (c === '\n' && parenDepth === 0) {
                    i++;
                    break;
                }
                i++;
            }
            applyImportStatement(bindings, content.slice(stmtStart, i));
            continue;
        }

        // Decorator line (`@...`)
        if (ch === '@') {
            const decStart = i;
            const identStart = skipWhitespaceAndComments(content, i + 1, len);
            const qual = readQualifiedIdent(content, identStart, len);
            if (!qual) {
                // Advance to end of line
                while (i < len && content[i] !== '\n') {
                    i++;
                }
                if (i < len) {
                    i++;
                }
                continue;
            }

            const afterName = skipWhitespaceAndComments(content, qual.endOffset, len);
            let decEnd = qual.endOffset;
            let openParen = -1;
            let closeParen = -1;
            if (afterName < len && content[afterName] === '(') {
                openParen = afterName;
                closeParen = findMatchingCloseDelimiter(content, openParen, '(', ')');
                if (closeParen !== -1) {
                    decEnd = closeParen + 1;
                } else {
                    decEnd = len;
                }
            }

            const stackIndex = currentStackTotalDecorators++;
            const stepKeyword = resolveStepDecoratorKeyword(qual.text, bindings);

            if (stepKeyword && openParen !== -1 && closeParen !== -1) {
                const parsedDec = parseStepDecoratorCall({
                    content,
                    lineIndex,
                    stepKeyword,
                    decoratorExpression: qual.text,
                    decStart,
                    decEnd,
                    openParen,
                    closeParen,
                    stackIndex,
                    bindings
                });
                pendingStack.push(parsedDec);
            }

            // Advance past decorator expression to end of its closing line
            i = decEnd;
            while (i < len && content[i] !== '\n') {
                i++;
            }
            if (i < len) {
                i++;
            }
            continue;
        }

        // Function definition (`def ...` / `async def ...`)
        const fnTarget = parseFunctionHeaderAt(content, i, lineIndex);
        if (fnTarget) {
            if (indent === 0) {
                // A top-level `def given(...)` shadows any prior imported `given`
                unbindLocalName(bindings, fnTarget.functionName);
            }
            if (pendingStack.length > 0) {
                flushPendingWithFunction(fnTarget);
            }
            i = fnTarget.nextOffset;
            while (i < len && content[i] !== '\n') {
                i++;
            }
            if (i < len) {
                i++;
            }
            continue;
        }

        // Module-level assignment rebinding (`given = ...`) shadows imported alias
        if (indent === 0 && isIdentStart(ch)) {
            let nameEnd = i + 1;
            while (nameEnd < len && isIdentPart(content[nameEnd])) {
                nameEnd++;
            }
            const afterIdent = skipWhitespaceAndComments(content, nameEnd, len);
            if (
                afterIdent < len &&
                content[afterIdent] === '=' &&
                (afterIdent + 1 >= len || content[afterIdent + 1] !== '=')
            ) {
                unbindLocalName(bindings, content.slice(i, nameEnd));
            }
        }

        if (pendingStack.length > 0) {
            flushPendingWithoutFunction();
        }

        // Advance cleanly to next line (skipping any multiline string on this line)
        while (i < len && content[i] !== '\n') {
            const c = content[i];
            if (c === '#') {
                while (i < len && content[i] !== '\n') {
                    i++;
                }
                break;
            }
            const prev = i > 0 ? content[i - 1] : '';
            if (c === '\'' || c === '"' || (!isIdentPart(prev) && scanPythonStringAt(content, i))) {
                const sLit = scanPythonStringAt(content, i);
                if (sLit) {
                    i = sLit.literalEndOffset;
                    continue;
                }
            }
            i++;
        }
        if (i < len && content[i] === '\n') {
            i++;
        }
    }

    if (pendingStack.length > 0) {
        flushPendingWithoutFunction();
    }

    return {
        decorators: Object.freeze(results),
        imports: {
            stepAliases: Object.fromEntries(bindings.stepAliases.entries()),
            stepModuleAliases: Object.fromEntries(bindings.stepModuleAliases.entries()),
            parserModuleAliases: Array.from(bindings.parserModuleAliases).sort(),
            parserCallableAliases: Object.fromEntries(bindings.parserCallableAliases.entries())
        }
    };
}

function parseStepDecoratorCall(params: {
    readonly content: string;
    readonly lineIndex: LineOffsetIndex;
    readonly stepKeyword: PytestBddStepKeyword;
    readonly decoratorExpression: string;
    readonly decStart: number;
    readonly decEnd: number;
    readonly openParen: number;
    readonly closeParen: number;
    readonly stackIndex: number;
    readonly bindings: MutableImportBindings;
}): PendingStepDecorator {
    const {
        content,
        lineIndex,
        stepKeyword,
        decoratorExpression,
        decStart,
        decEnd,
        openParen,
        closeParen,
        stackIndex,
        bindings
    } = params;

    const rawArg = content.slice(openParen + 1, closeParen).trim();
    const callArgs = splitPythonCallArguments(content, openParen + 1, closeParen);

    // Extract optional `target_fixture` and `converters` kwargs
    let targetFixture: string | undefined;
    let targetFixtureSpan: TextSpan | undefined;
    let converterNames: string[] = [];
    let converterEntries: Record<string, string> = {};

    for (const arg of callArgs) {
        if (arg.keyword === 'target_fixture') {
            const parsedTf = parseStaticStringExpression(
                content,
                arg.valueStartOffset,
                arg.valueEndOffset,
                lineIndex
            );
            if (parsedTf.kind === 'static' && parsedTf.value !== undefined) {
                targetFixture = parsedTf.value;
                targetFixtureSpan = parsedTf.patternSpan ?? parsedTf.literalSpan;
            }
        } else if (arg.keyword === 'converters') {
            const extracted = extractStaticDictEntries(content, arg.valueStartOffset, arg.valueEndOffset);
            converterNames = extracted.keys;
            converterEntries = extracted.entries;
        }
    }
    const frozenConverterEntries =
        Object.keys(converterEntries).length > 0 ? Object.freeze({ ...converterEntries }) : undefined;

    // Locate the pattern argument: first positional argument or `name=` keyword argument
    const patternArg =
        callArgs.find(a => a.keyword === undefined) ??
        callArgs.find(a => a.keyword === 'name');

    const decoratorRange = makeSpan(lineIndex, decStart, decEnd);

    if (!patternArg) {
        return {
            type: stepKeyword,
            decoratorExpression,
            parserKind: 'unknown',
            evaluationStatus: 'dynamic',
            dynamicReason: 'missing_pattern_argument',
            pattern: rawArg,
            rawPatternText: rawArg,
            rawArg,
            isStringLiteral: false,
            isRawString: false,
            isMultiline: rawArg.includes('\n'),
            isConcatenatedLiteral: false,
            isInterpolatedFString: false,
            extraTypeNames: Object.freeze([]),
            converterNames: Object.freeze(converterNames),
            ...(frozenConverterEntries ? { converterEntries: frozenConverterEntries } : {}),
            ...(targetFixture ? { targetFixture, targetFixtureSpan } : {}),
            stackIndex,
            decoratorRange
        };
    }

    // 1. Direct string literal (default in pytest-bdd is strictly 'literal'!)
    const directStr = parseStaticStringExpression(
        content,
        patternArg.valueStartOffset,
        patternArg.valueEndOffset,
        lineIndex
    );
    if (directStr.kind === 'static' && directStr.value !== undefined) {
        return {
            type: stepKeyword,
            decoratorExpression,
            parserKind: 'literal',
            evaluationStatus: 'static',
            pattern: directStr.value,
            rawPatternText: directStr.rawInnerText ?? directStr.value,
            rawArg,
            isStringLiteral: true,
            isRawString: Boolean(directStr.isRaw),
            isMultiline: Boolean(directStr.isMultiline),
            isConcatenatedLiteral: Boolean(directStr.isConcatenated),
            isInterpolatedFString: false,
            ...(directStr.quoteDelimiter ? { quoteDelimiter: directStr.quoteDelimiter } : {}),
            ...(directStr.stringPrefix !== undefined ? { stringPrefix: directStr.stringPrefix } : {}),
            extraTypeNames: Object.freeze([]),
            converterNames: Object.freeze(converterNames),
            ...(frozenConverterEntries ? { converterEntries: frozenConverterEntries } : {}),
            ...(targetFixture ? { targetFixture, targetFixtureSpan } : {}),
            stackIndex,
            decoratorRange,
            ...(directStr.patternSpan ? { patternSpan: directStr.patternSpan } : {}),
            ...(directStr.literalSpan ? { literalSpan: directStr.literalSpan } : {})
        };
    }

    if (directStr.kind === 'interpolated_fstring' || directStr.kind === 'unclosed_string') {
        return {
            type: stepKeyword,
            decoratorExpression,
            parserKind: 'unknown',
            evaluationStatus: 'dynamic',
            dynamicReason:
                directStr.kind === 'interpolated_fstring'
                    ? 'interpolated_fstring'
                    : 'unclosed_string_literal',
            pattern: patternArg.rawValue,
            rawPatternText: patternArg.rawValue,
            rawArg,
            isStringLiteral: false,
            isRawString: false,
            isMultiline: patternArg.rawValue.includes('\n'),
            isConcatenatedLiteral: false,
            isInterpolatedFString: directStr.kind === 'interpolated_fstring',
            extraTypeNames: Object.freeze([]),
            converterNames: Object.freeze(converterNames),
            ...(frozenConverterEntries ? { converterEntries: frozenConverterEntries } : {}),
            ...(targetFixture ? { targetFixture, targetFixtureSpan } : {}),
            stackIndex,
            decoratorRange
        };
    }

    // 2. Parser call expression: e.g. `parsers.parse("...")`, `cfparse(...)`, `p.re(r"...", flags=re.I)`, or `CustomParser(...)`
    const calleeStart = skipWhitespaceAndComments(content, patternArg.valueStartOffset, patternArg.valueEndOffset);
    const callee = readQualifiedIdent(content, calleeStart, patternArg.valueEndOffset);
    if (callee) {
        const afterCallee = skipWhitespaceAndComments(content, callee.endOffset, patternArg.valueEndOffset);
        if (afterCallee < patternArg.valueEndOffset && content[afterCallee] === '(') {
            const callClose = findMatchingCloseDelimiter(content, afterCallee, '(', ')');
            const trailingStart = callClose !== -1 ? skipWhitespaceAndComments(content, callClose + 1, patternArg.valueEndOffset) : -1;
            if (callClose !== -1 && trailingStart === patternArg.valueEndOffset) {
                const parserResolution = resolveParserCallKind(callee.text, bindings);
                const parserCallSpan = makeSpan(lineIndex, calleeStart, callClose + 1);
                const innerArgs = splitPythonCallArguments(content, afterCallee + 1, callClose);
                const innerPatternArg =
                    innerArgs.find(a => a.keyword === undefined) ??
                    innerArgs.find(a => a.keyword === 'format' || a.keyword === 'name' || a.keyword === 'pattern');

                let extraTypeNames: string[] = [];
                let extraTypeEntries: Record<string, string> = {};
                let reFlags: string | undefined;
                let hasUnsupportedReFlags = false;
                let rawReFlags: string | undefined;
                let caseSensitive: boolean | undefined;
                for (const innerArg of innerArgs) {
                    if (innerArg.keyword === 'extra_types') {
                        const extracted = extractStaticDictEntries(content, innerArg.valueStartOffset, innerArg.valueEndOffset);
                        extraTypeNames = extracted.keys;
                        extraTypeEntries = extracted.entries;
                    } else if (innerArg.keyword === 'flags') {
                        const parsedFlags = extractRegexFlags(innerArg.rawValue);
                        reFlags = parsedFlags.flags;
                        hasUnsupportedReFlags = parsedFlags.unsupported;
                        rawReFlags = parsedFlags.rawExpr;
                    } else if (innerArg.keyword === 'case_sensitive') {
                        caseSensitive = parseStaticBoolLiteral(innerArg.rawValue);
                    }
                }
                const frozenExtraTypeEntries =
                    Object.keys(extraTypeEntries).length > 0 ? Object.freeze({ ...extraTypeEntries }) : undefined;

                // Positional flags argument on `parsers.re(pattern, re.I)`
                if (!reFlags && !hasUnsupportedReFlags && parserResolution && parserResolution.kind === 're') {
                    const positionalArgs = innerArgs.filter(a => a.keyword === undefined);
                    if (positionalArgs.length >= 2) {
                        const parsedFlags = extractRegexFlags(positionalArgs[1].rawValue);
                        reFlags = parsedFlags.flags;
                        hasUnsupportedReFlags = parsedFlags.unsupported;
                        rawReFlags = parsedFlags.rawExpr;
                    }
                }

                if (parserResolution && parserResolution.kind === 'custom') {
                    return {
                        type: stepKeyword,
                        decoratorExpression,
                        parserKind: 'custom',
                        evaluationStatus: 'custom_parser',
                        dynamicReason: 'custom_parser_call',
                        customParserName: parserResolution.customName,
                        pattern: patternArg.rawValue,
                        rawPatternText: patternArg.rawValue,
                        rawArg,
                        isStringLiteral: false,
                        isRawString: false,
                        isMultiline: patternArg.rawValue.includes('\n'),
                        isConcatenatedLiteral: false,
                        isInterpolatedFString: false,
                        extraTypeNames: Object.freeze(extraTypeNames),
                        ...(frozenExtraTypeEntries ? { extraTypeEntries: frozenExtraTypeEntries } : {}),
                        converterNames: Object.freeze(converterNames),
                        ...(frozenConverterEntries ? { converterEntries: frozenConverterEntries } : {}),
                        ...(caseSensitive !== undefined ? { caseSensitive } : {}),
                        ...(targetFixture ? { targetFixture, targetFixtureSpan } : {}),
                        stackIndex,
                        decoratorRange,
                        parserCallSpan
                    };
                }

                if (parserResolution) {
                    const innerStr = innerPatternArg
                        ? parseStaticStringExpression(
                              content,
                              innerPatternArg.valueStartOffset,
                              innerPatternArg.valueEndOffset,
                              lineIndex
                          )
                        : { kind: 'not_string' as const };

                    if (innerStr.kind === 'static' && innerStr.value !== undefined) {
                        return {
                            type: stepKeyword,
                            decoratorExpression,
                            parserKind: parserResolution.kind,
                            evaluationStatus: 'static',
                            pattern: innerStr.value,
                            rawPatternText: innerStr.rawInnerText ?? innerStr.value,
                            rawArg,
                            isStringLiteral: true,
                            isRawString: Boolean(innerStr.isRaw),
                            isMultiline: Boolean(innerStr.isMultiline),
                            isConcatenatedLiteral: Boolean(innerStr.isConcatenated),
                            isInterpolatedFString: false,
                            ...(innerStr.quoteDelimiter ? { quoteDelimiter: innerStr.quoteDelimiter } : {}),
                            ...(innerStr.stringPrefix !== undefined ? { stringPrefix: innerStr.stringPrefix } : {}),
                            ...(reFlags ? { reFlags } : {}),
                            ...(hasUnsupportedReFlags ? { hasUnsupportedReFlags: true } : {}),
                            ...(rawReFlags ? { rawReFlags } : {}),
                            extraTypeNames: Object.freeze(extraTypeNames),
                            ...(frozenExtraTypeEntries ? { extraTypeEntries: frozenExtraTypeEntries } : {}),
                            converterNames: Object.freeze(converterNames),
                            ...(frozenConverterEntries ? { converterEntries: frozenConverterEntries } : {}),
                            ...(caseSensitive !== undefined ? { caseSensitive } : {}),
                            ...(targetFixture ? { targetFixture, targetFixtureSpan } : {}),
                            stackIndex,
                            decoratorRange,
                            ...(innerStr.patternSpan ? { patternSpan: innerStr.patternSpan } : {}),
                            ...(innerStr.literalSpan ? { literalSpan: innerStr.literalSpan } : {}),
                            parserCallSpan
                        };
                    }

                    return {
                        type: stepKeyword,
                        decoratorExpression,
                        parserKind: parserResolution.kind,
                        evaluationStatus: 'dynamic',
                        dynamicReason:
                            innerStr.kind === 'interpolated_fstring'
                                ? 'interpolated_fstring'
                                : innerStr.kind === 'unclosed_string'
                                    ? 'unclosed_string_literal'
                                    : innerPatternArg
                                        ? 'dynamic_expression'
                                        : 'missing_pattern_argument',
                        pattern: innerPatternArg ? innerPatternArg.rawValue : patternArg.rawValue,
                        rawPatternText: innerPatternArg ? innerPatternArg.rawValue : patternArg.rawValue,
                        rawArg,
                        isStringLiteral: false,
                        isRawString: false,
                        isMultiline: patternArg.rawValue.includes('\n'),
                        isConcatenatedLiteral: false,
                        isInterpolatedFString: innerStr.kind === 'interpolated_fstring',
                        ...(reFlags ? { reFlags } : {}),
                        extraTypeNames: Object.freeze(extraTypeNames),
                        ...(frozenExtraTypeEntries ? { extraTypeEntries: frozenExtraTypeEntries } : {}),
                        converterNames: Object.freeze(converterNames),
                        ...(frozenConverterEntries ? { converterEntries: frozenConverterEntries } : {}),
                        ...(caseSensitive !== undefined ? { caseSensitive } : {}),
                        ...(targetFixture ? { targetFixture, targetFixtureSpan } : {}),
                        stackIndex,
                        decoratorRange,
                        parserCallSpan
                    };
                }
            }
        }
    }

    // 3. Any other non-literal expression (variable, concatenation with +, ternary, etc.) stays explicitly dynamic
    return {
        type: stepKeyword,
        decoratorExpression,
        parserKind: 'unknown',
        evaluationStatus: 'dynamic',
        dynamicReason: 'dynamic_expression',
        pattern: patternArg.rawValue,
        rawPatternText: patternArg.rawValue,
        rawArg,
        isStringLiteral: false,
        isRawString: false,
        isMultiline: patternArg.rawValue.includes('\n'),
        isConcatenatedLiteral: false,
        isInterpolatedFString: false,
        extraTypeNames: Object.freeze([]),
        converterNames: Object.freeze(converterNames),
        ...(frozenConverterEntries ? { converterEntries: frozenConverterEntries } : {}),
        ...(targetFixture ? { targetFixture, targetFixtureSpan } : {}),
        stackIndex,
        decoratorRange
    };
}

function buildIndexedStepId(
    uri: string,
    dec: PytestBddStepDecorator
): string {
    const fn = dec.functionName ?? 'anonymous';
    return `pytest-bdd::${uri}::${dec.decoratorRange.startLine}:${dec.decoratorRange.startCol}::${dec.type}::${dec.parserKind}::${fn}`;
}

/**
 * Pure, project-scoped in-memory index of statically extracted `pytest-bdd`
 * step decorators (reused by binding, visibility, completion, and hover layers).
 */
export class PytestBddStepIndex {
    private readonly byFile = new Map<string, readonly PytestBddIndexedStepDefinition[]>();
    private readonly fileProject = new Map<string, string>();

    public updateFile(
        canonicalUri: string,
        source: string,
        projectRootCanonicalUri?: string
    ): readonly PytestBddIndexedStepDefinition[] {
        const extracted = extractPytestBddStepDecorators(source);
        const indexed = Object.freeze(
            extracted.decorators.map(dec =>
                Object.freeze({
                    ...dec,
                    id: buildIndexedStepId(canonicalUri, dec),
                    uri: canonicalUri,
                    ...(projectRootCanonicalUri ? { projectRootCanonicalUri } : {})
                })
            )
        );
        if (indexed.length > 0) {
            this.byFile.set(canonicalUri, indexed);
            if (projectRootCanonicalUri) {
                this.fileProject.set(canonicalUri, projectRootCanonicalUri);
            } else {
                this.fileProject.delete(canonicalUri);
            }
        } else {
            this.byFile.delete(canonicalUri);
            this.fileProject.delete(canonicalUri);
        }
        return indexed;
    }

    public removeFile(canonicalUri: string): boolean {
        this.fileProject.delete(canonicalUri);
        return this.byFile.delete(canonicalUri);
    }

    public removeProject(projectRootCanonicalUri: string): number {
        let removed = 0;
        for (const [uri, root] of Array.from(this.fileProject.entries())) {
            if (root === projectRootCanonicalUri) {
                this.fileProject.delete(uri);
                if (this.byFile.delete(uri)) {
                    removed++;
                }
            }
        }
        return removed;
    }

    public getDefinitionsForFile(canonicalUri: string): readonly PytestBddIndexedStepDefinition[] {
        return this.byFile.get(canonicalUri) ?? [];
    }

    public getAllDefinitions(projectRootCanonicalUri?: string): PytestBddIndexedStepDefinition[] {
        const out: PytestBddIndexedStepDefinition[] = [];
        const sortedUris = Array.from(this.byFile.keys()).sort();
        for (const uri of sortedUris) {
            if (projectRootCanonicalUri && this.fileProject.get(uri) !== projectRootCanonicalUri) {
                continue;
            }
            out.push(...(this.byFile.get(uri) ?? []));
        }
        return out;
    }

    public clear(): void {
        this.byFile.clear();
        this.fileProject.clear();
    }
}
