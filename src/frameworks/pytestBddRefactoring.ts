import * as path from 'path';
import type { Dialect } from '@cucumber/gherkin';
import type { GherkinDocument, Step } from '@cucumber/messages';
import {
    compileParsePlaceholderToken,
    escapeRegexLiteral,
    extractStepParameters,
    tokenizeParsePattern
} from '../stepMatcher';
import { PythonQuoteDelimiter, TextSpan } from '../tokenizer';
import { compileSafeRegex, safeRegexExec } from '../utils/safeRegex';
import {
    generateStepFunctionName,
    resolveUniquePythonFunctionName,
    sanitizePythonParameterName
} from '../utils/stepDefinitionGenerator';
import { canonicalizeResourceUri } from '../utils/uriCanonicalizer';
import {
    PytestBddBindingGraph,
    PytestBddFeatureBindingState,
    PytestBddResolvedScenarioBinding,
    getFeatureBindingState,
    getScenarioBindings
} from './pytestBddBindings';
import {
    PytestBddParserKind,
    PytestBddStepDecorator,
    PytestBddStepKeyword,
    buildLineOffsetIndex,
    extractPytestBddStepDecorators,
    findMatchingCloseDelimiter,
    makeSpan,
    offsetToLineCol,
    readQualifiedIdent,
    scanPythonStringAt,
    skipWhitespaceAndComments
} from './pytestBddStepExtractor';
import { isPytestBddKeywordCompatible } from './pytestBddStepMatcher';
import {
    PytestBddModuleVisibilityScope,
    PytestBddScopedStepDefinition,
    PytestBddVisibilityIndex,
    resolveEffectiveGherkinStepKeywords,
    resolveModuleVisibilityScope,
    resolveStepInScope
} from './pytestBddVisibility';

/**
 * Pure, zero-execution `pytest-bdd` step generation and safe refactoring engine.
 *
 * Design invariants:
 * - Zero `vscode` dependency and zero execution of user Python code.
 * - Step generation preserves target file style (EOL, quote preference, indentation,
 *   module/step aliases), merges missing symbols cleanly into existing
 *   `from pytest_bdd import ...` statements without duplicates, emits NO Behave
 *   `context` parameter, and selects binding-aware destinations (never Behave's
 *   `features/steps/`).
 * - Safe step renaming modifies ONLY proven matching ranges and bindings across
 *   `.feature` and Python files, respecting `pytest-bdd` visibility/shadowing,
 *   multilingual Gherkin dialects (70+ dialects), exact Python `patternSpan` /
 *   `literalSpan` delimiters, and cooperative cancellation. Ambiguous, custom-parser,
 *   dynamic, concatenated-literal, colliding, or unbound cases are cleanly rejected
 *   with actionable reasons and zero partial edits.
 */

const gherkinDialects: Readonly<Record<string, Dialect>> = require('@cucumber/gherkin/dist/gherkin-languages.json');
const DIALECT_BY_LOWER = new Map<string, Dialect>(
    Object.entries(gherkinDialects).map(([code, dialect]) => [code.toLowerCase(), dialect])
);

const OUTLINE_PLACEHOLDER_RE = /<[^<>\s][^<>]*>/;
const OUTLINE_PLACEHOLDER_ATOM = '<[^<>\\s][^<>]*>';

// ---------------------------------------------------------------------------
// Shared Edit & Style Types
// ---------------------------------------------------------------------------

export interface PytestBddPlannedTextEdit {
    readonly fileCanonicalUri: string;
    readonly relativePath?: string;
    readonly range: TextSpan;
    readonly newText: string;
    readonly label: string;
    readonly needsConfirmation: boolean;
}

export interface PytestBddPythonFileStyle {
    readonly eol: '\r\n' | '\n';
    readonly quote: '"' | "'";
    readonly indent: string;
    /** Module alias from `import pytest_bdd [as alias]` (e.g. `pytest_bdd` or `bdd`). */
    readonly moduleAlias?: string;
    /** Parser module alias from `from pytest_bdd import parsers [as alias]`. */
    readonly parserModuleAlias?: string;
    /** Local alias already imported for a step keyword (e.g. `given -> 'g'`). */
    readonly stepKeywordAliases: Readonly<Partial<Record<PytestBddStepKeyword, string>>>;
    /** First top-level `from pytest_bdd import ...` statement span (if present & non-wildcard). */
    readonly existingFromImportSpan?: TextSpan;
    readonly existingFromImportSymbols: readonly string[];
    readonly existingFromImportIsParenthesized: boolean;
    readonly existingFromImportTrailingComment?: string;
    /** True when `from pytest_bdd import *` is present. */
    readonly hasWildcardImport: boolean;
    /** 0-based line where a new `from pytest_bdd import ...` line should be inserted. */
    readonly insertImportLine: number;
}

// ---------------------------------------------------------------------------
// Pure Helpers: Python 3 String Encoding & File Style Detection
// ---------------------------------------------------------------------------

function hasOddTrailingBackslashes(value: string): boolean {
    let count = 0;
    for (let i = value.length - 1; i >= 0 && value[i] === '\\'; i--) {
        count++;
    }
    return count % 2 === 1;
}

function escapePythonStringBody(value: string, quoteChar: "'" | '"'): string {
    let out = '';
    for (let i = 0; i < value.length; i++) {
        const ch = value[i];
        const code = ch.charCodeAt(0);
        if (ch === '\\') {
            out += '\\\\';
        } else if (ch === quoteChar) {
            out += `\\${quoteChar}`;
        } else if (ch === '\n') {
            out += '\\n';
        } else if (ch === '\r') {
            out += '\\r';
        } else if (ch === '\t') {
            out += '\\t';
        } else if (code === 0x2028) {
            out += '\\u2028';
        } else if (code === 0x2029) {
            out += '\\u2029';
        } else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
            out += '\\x' + ('00' + code.toString(16)).slice(-2);
        } else {
            out += ch;
        }
    }
    return out;
}

/**
 * Formats a string as a clean Python 3 literal (never emitting legacy Python 2 `u'...'`),
 * respecting `preferredQuote` when possible without excessive escaping.
 */
export function formatPython3StringLiteral(
    value: string,
    preferredQuote: '"' | "'" = '"',
    isRaw: boolean = false
): string {
    const otherQuote: '"' | "'" = preferredQuote === '"' ? "'" : '"';
    if (isRaw) {
        let hasControl = false;
        for (let i = 0; i < value.length; i++) {
            const c = value.charCodeAt(i);
            if (c < 0x20 || (c >= 0x7f && c <= 0x9f) || c === 0x2028 || c === 0x2029) {
                hasControl = true;
                break;
            }
        }
        if (!hasControl && !hasOddTrailingBackslashes(value)) {
            if (!value.includes(preferredQuote)) {
                return `r${preferredQuote}${value}${preferredQuote}`;
            }
            if (!value.includes(otherQuote)) {
                return `r${otherQuote}${value}${otherQuote}`;
            }
        }
    }

    if (!value.includes(preferredQuote)) {
        return `${preferredQuote}${escapePythonStringBody(value, preferredQuote)}${preferredQuote}`;
    }
    if (!value.includes(otherQuote)) {
        return `${otherQuote}${escapePythonStringBody(value, otherQuote)}${otherQuote}`;
    }
    return `${preferredQuote}${escapePythonStringBody(value, preferredQuote)}${preferredQuote}`;
}

export interface EncodedPytestBddPatternEdit {
    readonly mode: 'inner' | 'literal';
    readonly text: string;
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

function encodeNonRawPatternBody(
    value: string,
    delimiter: PythonQuoteDelimiter,
    isFString: boolean
): string {
    let encoded = isFString ? value.replace(/\{/g, '{{').replace(/\}/g, '}}') : value;
    encoded = encoded.replace(/\\/g, '\\\\');

    if (delimiter.length === 1) {
        const quoteChar = delimiter as "'" | '"';
        let out = '';
        for (let i = 0; i < encoded.length; i++) {
            const ch = encoded[i];
            const code = ch.charCodeAt(0);
            if (ch === quoteChar) {
                out += `\\${quoteChar}`;
            } else if (ch === '\n') {
                out += '\\n';
            } else if (ch === '\r') {
                out += '\\r';
            } else if (ch === '\t') {
                out += '\\t';
            } else if (code === 0x2028) {
                out += '\\u2028';
            } else if (code === 0x2029) {
                out += '\\u2029';
            } else if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) {
                out += '\\x' + ('00' + code.toString(16)).slice(-2);
            } else {
                out += ch;
            }
        }
        return out;
    }

    const quoteChar = delimiter[0];
    const escapedTriple = `\\${quoteChar}\\${quoteChar}\\${quoteChar}`;
    encoded = encoded.replace(/\r(?!\n)/g, '\\r');
    encoded = encoded.split(delimiter).join(escapedTriple);
    // Escape trailing quote characters so they never merge with the closing triple delimiter
    let trailingCount = 0;
    for (let i = encoded.length - 1; i >= 0 && encoded[i] === quoteChar; i--) {
        trailingCount++;
    }
    if (trailingCount > 0) {
        const prefixPart = encoded.slice(0, encoded.length - trailingCount);
        const escapedSuffix = `\\${quoteChar}`.repeat(trailingCount);
        encoded = prefixPart + escapedSuffix;
    }
    return encoded;
}

/**
 * Encodes a logical `pytest-bdd` step pattern into an existing Python string literal,
 * preserving the original quote delimiter (`'`, `"`, `'''`, `"""`) and string prefix
 * (`r`, `R`, `u`, `rf`, etc.) whenever syntactically legal.
 */
export function encodePytestBddPatternForLiteral(
    value: string,
    options: {
        readonly prefix: string;
        readonly quoteDelimiter: PythonQuoteDelimiter;
        readonly isRaw: boolean;
    }
): EncodedPytestBddPatternEdit {
    const { prefix, quoteDelimiter, isRaw } = options;
    const isFString = prefix.toLowerCase().includes('f');

    if (!isRaw) {
        return {
            mode: 'inner',
            text: encodeNonRawPatternBody(value, quoteDelimiter, isFString)
        };
    }

    const rawBody = isFString ? value.replace(/\{/g, '{{').replace(/\}/g, '}}') : value;
    if (canRepresentInRawQuote(rawBody, quoteDelimiter)) {
        return { mode: 'inner', text: rawBody };
    }

    if (!hasOddTrailingBackslashes(rawBody)) {
        const candidates: PythonQuoteDelimiter[] =
            quoteDelimiter.length === 1
                ? [quoteDelimiter === "'" ? '"' : "'", '"""', "'''"]
                : [quoteDelimiter === '"""' ? "'''" : '"""'];
        for (const candidate of candidates) {
            if (canRepresentInRawQuote(rawBody, candidate)) {
                return {
                    mode: 'literal',
                    text: `${prefix}${candidate}${rawBody}${candidate}`
                };
            }
        }
    }

    const nonRawPrefix = prefix.replace(/[rR]/g, '');
    const nonRawBody = encodeNonRawPatternBody(value, quoteDelimiter, isFString);
    return {
        mode: 'literal',
        text: `${nonRawPrefix}${quoteDelimiter}${nonRawBody}${quoteDelimiter}`
    };
}

/**
 * Detects file style (EOL, dominant quote character, indentation) and existing
 * top-level `pytest_bdd` imports in strict linear time without executing Python code.
 */
export function detectPythonFileStyle(source: string): PytestBddPythonFileStyle {
    // 1. EOL detection
    let crlfCount = 0;
    let lfCount = 0;
    for (let i = 0; i < source.length; i++) {
        if (source[i] === '\n') {
            if (i > 0 && source[i - 1] === '\r') {
                crlfCount++;
            } else {
                lfCount++;
            }
        }
    }
    const eol: '\r\n' | '\n' = crlfCount > lfCount ? '\r\n' : '\n';

    // 2. Dominant quote style detection via linear string scan
    let singleQuoteCount = 0;
    let doubleQuoteCount = 0;
    let scanPos = 0;
    while (scanPos < source.length) {
        const ch = source[scanPos];
        if (ch === '#') {
            const nl = source.indexOf('\n', scanPos);
            scanPos = nl === -1 ? source.length : nl + 1;
            continue;
        }
        const lit = scanPythonStringAt(source, scanPos);
        if (lit) {
            if (lit.quoteDelimiter === "'") {
                singleQuoteCount++;
            } else if (lit.quoteDelimiter === '"') {
                doubleQuoteCount++;
            }
            scanPos = Math.max(scanPos + 1, lit.literalEndOffset);
            continue;
        }
        scanPos++;
    }
    const quote: '"' | "'" = singleQuoteCount > doubleQuoteCount ? "'" : '"';

    // 3. Indentation detection from first indented body line
    const lines = source.split(/\r?\n/);
    let indent = '    ';
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.length === 0) {
            continue;
        }
        if (line[0] === '\t') {
            indent = '\t';
            break;
        }
        if (line[0] === ' ') {
            let spaces = 0;
            while (spaces < line.length && line[spaces] === ' ') {
                spaces++;
            }
            if (spaces > 0 && spaces < line.length && line[spaces] !== '#') {
                if (spaces === 2 || spaces === 4) {
                    indent = ' '.repeat(spaces);
                    break;
                }
            }
        }
    }

    // 4. Scan top-level preamble (shebang, encoding comment, module docstring, __future__ imports)
    //    and top-level `pytest_bdd` imports
    const lineIndex = buildLineOffsetIndex(source);
    let insertImportLine = 0;
    let preambleDone = false;
    let moduleAlias: string | undefined;
    let parserModuleAlias: string | undefined;
    const stepKeywordAliases: Partial<Record<PytestBddStepKeyword, string>> = {};
    let existingFromImportSpan: TextSpan | undefined;
    let existingFromImportSymbols: string[] = [];
    let existingFromImportIsParenthesized = false;
    let existingFromImportTrailingComment: string | undefined;
    let hasWildcardImport = false;

    let pos = 0;
    while (pos < source.length) {
        // Advance to start of line content
        const lineStart = pos;
        while (pos < source.length && (source[pos] === ' ' || source[pos] === '\t')) {
            pos++;
        }
        const isTopLevel = pos === lineStart;

        if (pos >= source.length) {
            break;
        }

        if (source[pos] === '\r' || source[pos] === '\n') {
            if (source[pos] === '\r' && source[pos + 1] === '\n') {
                pos += 2;
            } else {
                pos += 1;
            }
            continue;
        }

        if (source[pos] === '#') {
            const lineNum = offsetToLineCol(lineIndex, lineStart).line;
            const nl = source.indexOf('\n', pos);
            const lineEnd = nl === -1 ? source.length : nl;
            const commentText = source.slice(pos, lineEnd);
            if (
                !preambleDone &&
                (lineNum === 0 && commentText.startsWith('#!') ||
                    lineNum <= 1 && commentText.toLowerCase().includes('coding'))
            ) {
                insertImportLine = lineNum + 1;
            }
            pos = nl === -1 ? source.length : nl + 1;
            continue;
        }

        // Check module docstring at top of file before any code
        if (!preambleDone && isTopLevel) {
            const docLit = scanPythonStringAt(source, pos);
            if (docLit) {
                const afterDoc = docLit.literalEndOffset;
                const endLine = offsetToLineCol(lineIndex, Math.max(pos, afterDoc - 1)).line;
                insertImportLine = endLine + 1;
                const nl = source.indexOf('\n', afterDoc);
                pos = nl === -1 ? source.length : nl + 1;
                continue;
            }
        }

        // Check top-level `from ... import ...` or `import ...`
        if (isTopLevel) {
            const ident = readQualifiedIdent(source, pos, source.length);
            if (ident && ident.text === 'from') {
                const afterFrom = skipWhitespaceAndComments(source, ident.endOffset, source.length);
                const modIdent = readQualifiedIdent(source, afterFrom, source.length);
                if (modIdent) {
                    const afterMod = skipWhitespaceAndComments(source, modIdent.endOffset, source.length);
                    const impKw = readQualifiedIdent(source, afterMod, source.length);
                    if (impKw && impKw.text === 'import') {
                        const afterImp = skipWhitespaceAndComments(source, impKw.endOffset, source.length);
                        let stmtEnd: number;
                        let isParen = false;
                        let bodyStart: number;
                        let bodyEnd: number;
                        let trailingComment: string | undefined;

                        if (source[afterImp] === '(') {
                            isParen = true;
                            const closeParen = findMatchingCloseDelimiter(source, afterImp, '(', ')');
                            if (closeParen !== -1) {
                                bodyStart = afterImp + 1;
                                bodyEnd = closeParen;
                                stmtEnd = closeParen + 1;
                                // Capture any trailing comment on closing line
                                const nl = source.indexOf('\n', stmtEnd);
                                const rest = source.slice(stmtEnd, nl === -1 ? source.length : nl).replace(/\r$/, '');
                                if (rest.trim().startsWith('#')) {
                                    trailingComment = rest;
                                    stmtEnd = stmtEnd + rest.length;
                                }
                            } else {
                                const nl = source.indexOf('\n', afterImp);
                                stmtEnd = nl === -1 ? source.length : nl;
                                bodyStart = afterImp;
                                bodyEnd = stmtEnd;
                            }
                        } else {
                            // Single-line (or backslash-continued) import
                            let cur = afterImp;
                            let commentStart = -1;
                            while (cur < source.length) {
                                const c = source[cur];
                                if (c === '#') {
                                    commentStart = cur;
                                    const nl = source.indexOf('\n', cur);
                                    cur = nl === -1 ? source.length : nl;
                                    break;
                                }
                                if (c === '\\' && (source[cur + 1] === '\n' || (source[cur + 1] === '\r' && source[cur + 2] === '\n'))) {
                                    cur += source[cur + 1] === '\r' ? 3 : 2;
                                    continue;
                                }
                                if (c === '\r' || c === '\n') {
                                    break;
                                }
                                cur++;
                            }
                            stmtEnd = cur;
                            if (stmtEnd > 0 && source[stmtEnd - 1] === '\r') {
                                stmtEnd--;
                            }
                            bodyStart = afterImp;
                            if (commentStart !== -1) {
                                let wsStart = commentStart;
                                while (
                                    wsStart > afterImp &&
                                    (source[wsStart - 1] === ' ' || source[wsStart - 1] === '\t')
                                ) {
                                    wsStart--;
                                }
                                bodyEnd = wsStart;
                                trailingComment = source.slice(wsStart, stmtEnd);
                            } else {
                                bodyEnd = stmtEnd;
                            }
                        }

                        const endLine = offsetToLineCol(lineIndex, Math.max(lineStart, stmtEnd - 1)).line;
                        if (modIdent.text === '__future__' && !preambleDone) {
                            insertImportLine = endLine + 1;
                        } else {
                            preambleDone = true;
                        }

                        if (modIdent.text === 'pytest_bdd' || modIdent.text === 'pytest_bdd.steps') {
                            const rawClause = source.slice(bodyStart, bodyEnd);
                            if (rawClause.trim() === '*') {
                                hasWildcardImport = true;
                            } else {
                                const parsedItems = parseImportClauseItems(rawClause);
                                for (const item of parsedItems) {
                                    if (
                                        item.imported === 'given' ||
                                        item.imported === 'when' ||
                                        item.imported === 'then' ||
                                        item.imported === 'step'
                                    ) {
                                        if (!stepKeywordAliases[item.imported]) {
                                            stepKeywordAliases[item.imported] = item.local;
                                        }
                                    } else if (item.imported === 'parsers' && modIdent.text === 'pytest_bdd') {
                                        if (!parserModuleAlias) {
                                            parserModuleAlias = item.local;
                                        }
                                    }
                                }
                                if (modIdent.text === 'pytest_bdd' && !existingFromImportSpan) {
                                    existingFromImportSpan = makeSpan(lineIndex, lineStart, stmtEnd);
                                    existingFromImportSymbols = parsedItems.map(i =>
                                        i.local !== i.imported ? `${i.imported} as ${i.local}` : i.imported
                                    );
                                    existingFromImportIsParenthesized = isParen;
                                    existingFromImportTrailingComment = trailingComment;
                                }
                            }
                        }

                        const nextNl = source.indexOf('\n', stmtEnd);
                        pos = nextNl === -1 ? source.length : nextNl + 1;
                        continue;
                    }
                }
            } else if (ident && ident.text === 'import') {
                preambleDone = true;
                const nl = source.indexOf('\n', pos);
                const lineEnd = nl === -1 ? source.length : nl;
                const rawLine = source.slice(ident.endOffset, lineEnd).replace(/\r$/, '');
                const hashIdx = rawLine.indexOf('#');
                const importClause = hashIdx === -1 ? rawLine : rawLine.slice(0, hashIdx);
                for (const item of parseImportClauseItems(importClause)) {
                    if (item.imported === 'pytest_bdd' && !moduleAlias) {
                        moduleAlias = item.local;
                    }
                }
                pos = nl === -1 ? source.length : nl + 1;
                continue;
            } else {
                preambleDone = true;
            }
        } else {
            preambleDone = true;
        }

        // Advance past current line (skipping multiline strings safely)
        while (pos < source.length) {
            const c = source[pos];
            if (c === '#') {
                const nl = source.indexOf('\n', pos);
                pos = nl === -1 ? source.length : nl + 1;
                break;
            }
            if (c === '\n') {
                pos++;
                break;
            }
            const lit = scanPythonStringAt(source, pos);
            if (lit) {
                pos = Math.max(pos + 1, lit.literalEndOffset);
                continue;
            }
            pos++;
        }
    }

    return Object.freeze({
        eol,
        quote,
        indent,
        ...(moduleAlias ? { moduleAlias } : {}),
        ...(parserModuleAlias ? { parserModuleAlias } : {}),
        stepKeywordAliases: Object.freeze({ ...stepKeywordAliases }),
        ...(existingFromImportSpan ? { existingFromImportSpan } : {}),
        existingFromImportSymbols: Object.freeze(existingFromImportSymbols),
        existingFromImportIsParenthesized,
        ...(existingFromImportTrailingComment ? { existingFromImportTrailingComment } : {}),
        hasWildcardImport,
        insertImportLine
    });
}

function parseImportClauseItems(clause: string): Array<{ imported: string; local: string }> {
    // Strip inline comments per line before splitting on commas
    const cleaned = clause
        .split(/\r?\n/)
        .map(line => {
            const hash = line.indexOf('#');
            return hash === -1 ? line : line.slice(0, hash);
        })
        .join(' ')
        .replace(/\\/g, ' ');

    const results: Array<{ imported: string; local: string }> = [];
    for (const rawPart of cleaned.split(',')) {
        const part = rawPart.trim();
        if (!part) {
            continue;
        }
        const tokens = part.split(/\s+/).filter(Boolean);
        if (tokens.length === 1) {
            results.push({ imported: tokens[0], local: tokens[0] });
        } else if (tokens.length === 3 && tokens[1] === 'as') {
            results.push({ imported: tokens[0], local: tokens[2] });
        }
    }
    return results;
}

// ---------------------------------------------------------------------------
// Step Generation (Binding-Aware, Style-Preserving, Import-Merging)
// ---------------------------------------------------------------------------

export type PytestBddGenerationParserMode = 'auto' | 'literal' | 'parse' | 'cfparse' | 're';

export interface PytestBddStepGenerationRequest {
    readonly stepText: string;
    readonly semanticType: PytestBddStepKeyword;
    readonly parserMode?: PytestBddGenerationParserMode;
}

export interface PytestBddDestinationCandidate {
    readonly canonicalUri: string;
    readonly relativePath: string;
    readonly kind: 'bound_test_module' | 'shared_conftest' | 'ancestor_conftest';
}

export type PytestBddDestinationResolution =
    | {
          readonly status: 'resolved';
          readonly target: PytestBddDestinationCandidate;
          readonly candidates: readonly PytestBddDestinationCandidate[];
      }
    | {
          readonly status: 'unbound';
          readonly reason: string;
      };

/**
 * Resolves the appropriate Python destination module for a missing `pytest-bdd`
 * step definition strictly from static bindings and ancestor `conftest.py` files.
 * Never falls back to Behave's `features/steps/`.
 */
export function resolvePytestBddGenerationDestination(
    bindingGraph: PytestBddBindingGraph,
    visibilityIndex: PytestBddVisibilityIndex,
    featureCanonicalUri: string,
    options?: {
        readonly scenarioName?: string;
        readonly scenarioOrdinal?: number;
    }
): PytestBddDestinationResolution {
    const normalizedFeature = canonicalizeResourceUri(featureCanonicalUri);
    const featureState =
        getFeatureBindingState(bindingGraph, featureCanonicalUri) ??
        getFeatureBindingState(bindingGraph, normalizedFeature);

    if (!featureState || featureState.status === 'unbound') {
        const reason = bindingGraph.hasDynamicBindings
            ? 'This feature has no static @scenario or scenarios() binding (dynamic bindings require trusted pytest collection). Bind the feature in a test module before generating step definitions.'
            : 'This feature is not bound by any @scenario(...) decorator or scenarios(...) call in this pytest-bdd project. Add a test module binding first.';
        return { status: 'unbound', reason };
    }

    const scenarioBindings =
        options?.scenarioName !== undefined
            ? getScenarioBindings(
                  bindingGraph,
                  featureState.featureCanonicalUri,
                  options.scenarioName,
                  options.scenarioOrdinal
              )
            : featureState.bindings;

    const effectiveBindings = scenarioBindings.length > 0 ? scenarioBindings : featureState.bindings;
    if (effectiveBindings.length === 0) {
        return {
            status: 'unbound',
            reason: 'This scenario has no static pytest-bdd binding. Bind it with @scenario(...) or scenarios(...) before generating step definitions.'
        };
    }

    // Collect unique bound test modules in deterministic order
    const uniqueModules = new Map<string, { canonicalUri: string; relativePath: string }>();
    for (const b of effectiveBindings) {
        const key = canonicalizeResourceUri(b.moduleCanonicalUri);
        if (!uniqueModules.has(key)) {
            uniqueModules.set(key, {
                canonicalUri: b.moduleCanonicalUri,
                relativePath: b.moduleRelativePath
            });
        }
    }
    const boundList = Array.from(uniqueModules.values()).sort((a, b) =>
        a.relativePath.localeCompare(b.relativePath)
    );

    // Build candidate list including ancestor conftest.py files visible to the bound module(s)
    const candidates: PytestBddDestinationCandidate[] = [];
    const seen = new Set<string>();
    const addCandidate = (c: PytestBddDestinationCandidate) => {
        const k = canonicalizeResourceUri(c.canonicalUri);
        if (!seen.has(k)) {
            seen.add(k);
            candidates.push(c);
        }
    };

    if (boundList.length === 1) {
        const primary = boundList[0];
        const primaryCandidate: PytestBddDestinationCandidate = {
            canonicalUri: primary.canonicalUri,
            relativePath: primary.relativePath,
            kind: 'bound_test_module'
        };
        addCandidate(primaryCandidate);

        // Also list ancestor conftest.py files as secondary candidates
        const scope = resolveModuleVisibilityScope(visibilityIndex, primary.canonicalUri);
        for (const cfUri of scope.ancestorConftestUris) {
            const cfMod =
                visibilityIndex.modulesByUri[cfUri] ??
                Object.values(visibilityIndex.modulesByUri).find(
                    m => canonicalizeResourceUri(m.canonicalUri) === canonicalizeResourceUri(cfUri)
                );
            addCandidate({
                canonicalUri: cfMod?.canonicalUri ?? cfUri,
                relativePath: cfMod?.relativePath ?? path.basename(cfUri),
                kind: 'ancestor_conftest'
            });
        }

        return {
            status: 'resolved',
            target: primaryCandidate,
            candidates: Object.freeze(candidates)
        };
    }

    // Multiple bound modules: prefer the deepest shared ancestor `conftest.py` if one exists
    const ancestorSets = boundList.map(m => {
        const scope = resolveModuleVisibilityScope(visibilityIndex, m.canonicalUri);
        return scope.ancestorConftestUris;
    });

    let sharedConftest: PytestBddDestinationCandidate | undefined;
    if (ancestorSets.length > 0 && ancestorSets[0].length > 0) {
        // ancestorConftestUris are ordered deepest-first (closest to module first)
        for (const cfUri of ancestorSets[0]) {
            const cfKey = canonicalizeResourceUri(cfUri);
            const inAll = ancestorSets.every(list =>
                list.some(itemUri => canonicalizeResourceUri(itemUri) === cfKey)
            );
            if (inAll) {
                const cfMod =
                    visibilityIndex.modulesByUri[cfUri] ??
                    Object.values(visibilityIndex.modulesByUri).find(
                        m => canonicalizeResourceUri(m.canonicalUri) === cfKey
                    );
                sharedConftest = {
                    canonicalUri: cfMod?.canonicalUri ?? cfUri,
                    relativePath: cfMod?.relativePath ?? path.basename(cfUri),
                    kind: 'shared_conftest'
                };
                break;
            }
        }
    }

    if (sharedConftest) {
        addCandidate(sharedConftest);
    }
    for (const m of boundList) {
        addCandidate({
            canonicalUri: m.canonicalUri,
            relativePath: m.relativePath,
            kind: 'bound_test_module'
        });
    }

    return {
        status: 'resolved',
        target: sharedConftest ?? candidates[0],
        candidates: Object.freeze(candidates)
    };
}

export interface PytestBddGeneratedStepStub {
    readonly keyword: 'given' | 'when' | 'then';
    readonly parserKind: 'literal' | 'parse' | 'cfparse' | 're';
    readonly pattern: string;
    readonly functionName: string;
    readonly parameters: readonly string[];
    readonly code: string;
    readonly requiredImports: readonly string[];
}

export interface PytestBddStepGenerationPlan {
    readonly ok: boolean;
    readonly targetModuleCanonicalUri: string;
    readonly targetModuleRelativePath?: string;
    readonly edits: readonly PytestBddPlannedTextEdit[];
    readonly generatedStubs: readonly PytestBddGeneratedStepStub[];
    readonly skippedDuplicateCount: number;
    readonly previewSource: string;
    readonly error?: string;
}

function normalizeGenerationKeyword(kw: PytestBddStepKeyword): 'given' | 'when' | 'then' {
    if (kw === 'when' || kw === 'then' || kw === 'given') {
        return kw;
    }
    return 'given';
}

function buildPatternAndParamsForStep(
    stepText: string,
    mode: PytestBddGenerationParserMode
): {
    readonly parserKind: 'literal' | 'parse' | 'cfparse' | 're';
    readonly pattern: string;
    readonly params: readonly string[];
} {
    const usedParams = new Set<string>();
    const params: string[] = [];

    // Extract `<placeholder>` tokens (Scenario Outline) in linear time
    const hasOutline = OUTLINE_PLACEHOLDER_RE.test(stepText);
    const effectiveMode: 'literal' | 'parse' | 'cfparse' | 're' =
        mode === 'auto' ? (hasOutline ? 'parse' : 'literal') : mode;

    if (effectiveMode === 'literal') {
        return {
            parserKind: 'literal',
            pattern: stepText,
            params: []
        };
    }

    if (effectiveMode === 'parse' || effectiveMode === 'cfparse') {
        let pattern = '';
        for (let i = 0; i < stepText.length; i++) {
            const ch = stepText[i];
            if (ch === '<') {
                const closeIdx = stepText.indexOf('>', i + 1);
                if (closeIdx > i + 1) {
                    const rawName = stepText.slice(i + 1, closeIdx).trim();
                    if (rawName && !rawName.includes('<') && !/\s/.test(rawName)) {
                        const paramName = sanitizePythonParameterName(rawName, usedParams);
                        params.push(paramName);
                        pattern += `{${paramName}}`;
                        i = closeIdx;
                        continue;
                    }
                }
            }
            if (ch === '{') {
                pattern += '{{';
            } else if (ch === '}') {
                pattern += '}}';
            } else {
                pattern += ch;
            }
        }
        return {
            parserKind: effectiveMode,
            pattern,
            params
        };
    }

    // `re` mode: escape literal segments and turn `<placeholder>` into `(?P<name>.+)`
    let pattern = '^';
    for (let i = 0; i < stepText.length; i++) {
        const ch = stepText[i];
        if (ch === '<') {
            const closeIdx = stepText.indexOf('>', i + 1);
            if (closeIdx > i + 1) {
                const rawName = stepText.slice(i + 1, closeIdx).trim();
                if (rawName && !rawName.includes('<') && !/\s/.test(rawName)) {
                    const paramName = sanitizePythonParameterName(rawName, usedParams);
                    params.push(paramName);
                    pattern += `(?P<${paramName}>.+)`;
                    i = closeIdx;
                    continue;
                }
            }
        }
        pattern += escapeRegexLiteral(ch);
    }
    pattern += '$';
    return {
        parserKind: 're',
        pattern,
        params
    };
}

/**
 * Plans the import edit (merging into an existing `from pytest_bdd import ...`
 * statement when present, or inserting a new import at the proper preamble line)
 * without duplicating symbols or disrupting existing aliases.
 */
export function planPytestBddImportEdit(
    source: string,
    style: PytestBddPythonFileStyle,
    requiredSymbols: readonly string[],
    targetModuleCanonicalUri: string,
    targetModuleRelativePath?: string
): PytestBddPlannedTextEdit | undefined {
    if (style.hasWildcardImport || requiredSymbols.length === 0) {
        return undefined;
    }

    // Filter out symbols already imported or covered by `import pytest_bdd [as alias]`
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const sym of requiredSymbols) {
        if (seen.has(sym)) {
            continue;
        }
        seen.add(sym);
        if (style.moduleAlias) {
            // `pytest_bdd.given` / `bdd.parsers.parse` needs zero additional imports
            continue;
        }
        if (sym === 'parsers') {
            if (style.parserModuleAlias) {
                continue;
            }
        } else if (
            sym === 'given' ||
            sym === 'when' ||
            sym === 'then' ||
            sym === 'step'
        ) {
            if (style.stepKeywordAliases[sym]) {
                continue;
            }
        }
        missing.push(sym);
    }

    if (missing.length === 0) {
        return undefined;
    }

    const eol = style.eol;

    // Case 1: Merge into existing top-level `from pytest_bdd import ...`
    if (style.existingFromImportSpan) {
        const merged = [...style.existingFromImportSymbols, ...missing];
        const commentSuffix = style.existingFromImportTrailingComment ?? '';
        let replacement: string;
        if (style.existingFromImportIsParenthesized) {
            const innerLines = merged.map(sym => `${style.indent}${sym},`).join(eol);
            replacement = `from pytest_bdd import (${eol}${innerLines}${eol})${commentSuffix}`;
        } else {
            replacement = `from pytest_bdd import ${merged.join(', ')}${commentSuffix}`;
        }
        return {
            fileCanonicalUri: targetModuleCanonicalUri,
            relativePath: targetModuleRelativePath,
            range: style.existingFromImportSpan,
            newText: replacement,
            label: `Merge pytest_bdd imports (${missing.join(', ')})`,
            needsConfirmation: false
        };
    }

    // Case 2: Insert new import statement right after preamble (shebang/encoding/docstring/__future__)
    const lines = source.split(/\r?\n/);
    const insertLine = Math.max(0, Math.min(style.insertImportLine, lines.length));
    const targetLineText = lines[insertLine] ?? '';
    const needsBlankAfter =
        insertLine < lines.length &&
        targetLineText.trim().length > 0 &&
        !targetLineText.trim().startsWith('import ') &&
        !targetLineText.trim().startsWith('from ');
    const needsBlankBefore =
        insertLine > 0 &&
        lines[insertLine - 1].trim().length > 0 &&
        !lines[insertLine - 1].trim().startsWith('import ') &&
        !lines[insertLine - 1].trim().startsWith('from ');

    const prefix = needsBlankBefore ? eol : '';
    const suffix = needsBlankAfter ? `${eol}${eol}` : eol;
    const newText = `${prefix}from pytest_bdd import ${missing.join(', ')}${suffix}`;

    return {
        fileCanonicalUri: targetModuleCanonicalUri,
        relativePath: targetModuleRelativePath,
        range: {
            startLine: insertLine,
            startCol: 0,
            endLine: insertLine,
            endCol: 0
        },
        newText,
        label: `Add pytest_bdd import (${missing.join(', ')})`,
        needsConfirmation: false
    };
}

/**
 * Applies a set of non-overlapping `PytestBddPlannedTextEdit` edits targeting a single
 * file to `source` (bottom-up order) to produce a deterministic preview string.
 */
export function applyPlannedEditsToText(
    source: string,
    edits: readonly PytestBddPlannedTextEdit[]
): string {
    if (edits.length === 0) {
        return source;
    }
    const lineIndex = buildLineOffsetIndex(source);
    const toOffset = (line: number, col: number): number => {
        if (line >= lineIndex.lineStarts.length) {
            return source.length;
        }
        const lineStart = lineIndex.lineStarts[Math.max(0, line)];
        const nextLineStart =
            line + 1 < lineIndex.lineStarts.length ? lineIndex.lineStarts[line + 1] : source.length;
        const lineEnd =
            nextLineStart > lineStart && source[nextLineStart - 1] === '\n'
                ? nextLineStart - 1 - (nextLineStart - 2 >= lineStart && source[nextLineStart - 2] === '\r' ? 1 : 0)
                : nextLineStart;
        return Math.max(lineStart, Math.min(lineStart + col, lineEnd));
    };

    const resolved = edits
        .map(edit => ({
            start: toOffset(edit.range.startLine, edit.range.startCol),
            end: toOffset(edit.range.endLine, edit.range.endCol),
            newText: edit.newText
        }))
        .sort((a, b) => b.start - a.start || b.end - a.end);

    let result = source;
    for (const item of resolved) {
        result = result.slice(0, item.start) + item.newText + result.slice(item.end);
    }
    return result;
}

/**
 * Generates one or more style-preserving, valid Python 3 `pytest-bdd` step definitions
 * for a target Python module, merging imports cleanly and avoiding Behave `context`
 * parameters, duplicate step definitions, and conflicting function names.
 */
export function planPytestBddStepGeneration(options: {
    readonly steps: readonly PytestBddStepGenerationRequest[];
    readonly targetModuleCanonicalUri: string;
    readonly targetModuleRelativePath?: string;
    readonly targetModuleSource: string;
    readonly existingScope?: PytestBddModuleVisibilityScope;
    readonly needsConfirmation?: boolean;
}): PytestBddStepGenerationPlan {
    const {
        steps,
        targetModuleCanonicalUri,
        targetModuleRelativePath,
        targetModuleSource,
        existingScope,
        needsConfirmation = false
    } = options;

    const style = detectPythonFileStyle(targetModuleSource);
    const existingExtraction = extractPytestBddStepDecorators(targetModuleSource);
    const reservedFuncNames = new Set<string>();
    const generatedBatchKeys = new Set<string>();
    const generatedStubs: PytestBddGeneratedStepStub[] = [];
    const requiredImports: string[] = [];
    let skippedDuplicateCount = 0;

    for (const req of steps) {
        const stepText = req.stepText.trim();
        if (!stepText) {
            continue;
        }
        const keyword = normalizeGenerationKeyword(req.semanticType);
        const { parserKind, pattern, params } = buildPatternAndParamsForStep(
            stepText,
            req.parserMode ?? 'auto'
        );

        const batchKey = `${keyword}\0${parserKind}\0${pattern}`;
        if (generatedBatchKeys.has(batchKey)) {
            skippedDuplicateCount++;
            continue;
        }

        // Check existing decorators in target file
        const alreadyInFile = existingExtraction.decorators.some(
            dec =>
                dec.evaluationStatus === 'static' &&
                isPytestBddKeywordCompatible(dec.type, keyword) &&
                dec.parserKind === parserKind &&
                dec.pattern === pattern
        );
        if (alreadyInFile) {
            skippedDuplicateCount++;
            continue;
        }

        // Check existing resolved scope if provided (for literal/non-outline steps)
        if (existingScope && !OUTLINE_PLACEHOLDER_RE.test(stepText)) {
            const existingRes = resolveStepInScope(existingScope, keyword, stepText);
            if (existingRes.status === 'resolved' || existingRes.status === 'ambiguous') {
                skippedDuplicateCount++;
                continue;
            }
        }

        const baseFnName = generateStepFunctionName(stepText);
        const functionName = resolveUniquePythonFunctionName(
            baseFnName,
            targetModuleSource,
            reservedFuncNames
        );
        reservedFuncNames.add(functionName);
        generatedBatchKeys.add(batchKey);

        // Determine decorator expression respecting existing imports/aliases
        const decoratorName = style.stepKeywordAliases[keyword]
            ? style.stepKeywordAliases[keyword]!
            : style.moduleAlias
              ? `${style.moduleAlias}.${keyword}`
              : keyword;

        const stepRequiredImports: string[] = [];
        if (!style.moduleAlias && !style.stepKeywordAliases[keyword] && !style.hasWildcardImport) {
            stepRequiredImports.push(keyword);
        }

        let decoratorArg: string;
        if (parserKind === 'literal') {
            decoratorArg = formatPython3StringLiteral(pattern, style.quote, false);
        } else {
            const parserPrefix = style.parserModuleAlias
                ? style.parserModuleAlias
                : style.moduleAlias
                  ? `${style.moduleAlias}.parsers`
                  : 'parsers';
            if (!style.moduleAlias && !style.parserModuleAlias && !style.hasWildcardImport) {
                stepRequiredImports.push('parsers');
            }
            const patternLiteral = formatPython3StringLiteral(
                pattern,
                style.quote,
                parserKind === 're'
            );
            decoratorArg = `${parserPrefix}.${parserKind}(${patternLiteral})`;
        }

        for (const sym of stepRequiredImports) {
            if (!requiredImports.includes(sym)) {
                requiredImports.push(sym);
            }
        }

        const eol = style.eol;
        const paramList = params.join(', ');
        const errorLiteral = formatPython3StringLiteral(`Step not implemented: ${stepText}`, style.quote, false);
        const code = [
            `@${decoratorName}(${decoratorArg})`,
            `def ${functionName}(${paramList}):`,
            `${style.indent}raise NotImplementedError(${errorLiteral})`
        ].join(eol);

        generatedStubs.push(
            Object.freeze({
                keyword,
                parserKind,
                pattern,
                functionName,
                parameters: Object.freeze(params),
                code,
                requiredImports: Object.freeze(stepRequiredImports)
            })
        );
    }

    if (generatedStubs.length === 0) {
        return Object.freeze({
            ok: false,
            targetModuleCanonicalUri,
            targetModuleRelativePath,
            edits: Object.freeze([]),
            generatedStubs: Object.freeze([]),
            skippedDuplicateCount,
            previewSource: targetModuleSource,
            error:
                skippedDuplicateCount > 0
                    ? 'Matching pytest-bdd step definition(s) already exist in scope.'
                    : 'No valid steps provided for generation.'
        });
    }

    const edits: PytestBddPlannedTextEdit[] = [];
    const importEdit = planPytestBddImportEdit(
        targetModuleSource,
        style,
        requiredImports,
        targetModuleCanonicalUri,
        targetModuleRelativePath
    );
    if (importEdit) {
        edits.push({ ...importEdit, needsConfirmation });
    }

    // Compute clean PEP 8 spacing (two blank lines before top-level function/decorator)
    const eol = style.eol;
    const lines = targetModuleSource.split(/\r?\n/);
    const lastLine = Math.max(0, lines.length - 1);
    const lastCol = lines[lastLine]?.length ?? 0;

    let leadingSep: string;
    if (targetModuleSource.trim().length === 0) {
        leadingSep = importEdit ? eol : '';
    } else if (targetModuleSource.endsWith(`${eol}${eol}`)) {
        leadingSep = eol;
    } else if (targetModuleSource.endsWith('\n')) {
        leadingSep = `${eol}${eol}`;
    } else {
        leadingSep = `${eol}${eol}${eol}`;
    }

    const joinedStubs = generatedStubs.map(s => s.code).join(`${eol}${eol}${eol}`);
    const appendText = `${leadingSep}${joinedStubs}${eol}`;

    edits.push({
        fileCanonicalUri: targetModuleCanonicalUri,
        relativePath: targetModuleRelativePath,
        range: {
            startLine: lastLine,
            startCol: lastCol,
            endLine: lastLine,
            endCol: lastCol
        },
        newText: appendText,
        label:
            generatedStubs.length === 1
                ? `Generate pytest-bdd step '${generatedStubs[0].functionName}'`
                : `Generate ${generatedStubs.length} pytest-bdd step definitions`,
        needsConfirmation
    });

    const previewSource = applyPlannedEditsToText(targetModuleSource, edits);

    return Object.freeze({
        ok: true,
        targetModuleCanonicalUri,
        targetModuleRelativePath,
        edits: Object.freeze(edits),
        generatedStubs: Object.freeze(generatedStubs),
        skippedDuplicateCount,
        previewSource
    });
}

// ---------------------------------------------------------------------------
// Pure Multilingual Dialect Step Span Resolution
// ---------------------------------------------------------------------------

export interface PureResolvedStepTextSpan {
    readonly keyword: string;
    readonly text: string;
    readonly startCol: number;
    readonly endCol: number;
}

function detectGherkinDialectFromSource(featureSource: string): Dialect {
    const normalizedSource = featureSource.charCodeAt(0) === 0xFEFF ? featureSource.slice(1) : featureSource;
    const lines = normalizedSource.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed) {
            continue;
        }
        if (!trimmed.startsWith('#')) {
            break;
        }
        const colonIdx = trimmed.indexOf(':');
        if (colonIdx === -1) {
            continue;
        }
        const key = trimmed.slice(1, colonIdx).trim().toLowerCase();
        if (key === 'language') {
            const langCode = trimmed.slice(colonIdx + 1).trim().toLowerCase();
            const found = DIALECT_BY_LOWER.get(langCode);
            if (found) {
                return found;
            }
            break;
        }
    }
    return gherkinDialects['en'];
}

/**
 * Pure, zero-`vscode` multilingual step text span resolver covering all 70+
 * Gherkin dialects (including multi-word keywords like `Dado que `, elided
 * apostrophe keywords like `Lorsqu'`, continuation keywords `And`/`Y`/`*`,
 * leading indentation, and tab separators).
 */
export function resolvePureDialectStepTextSpan(
    featureSource: string,
    zeroBasedLine: number,
    astStepText?: string,
    astKeyword?: string
): PureResolvedStepTextSpan | undefined {
    const lines = featureSource.split(/\r?\n/);
    if (zeroBasedLine < 0 || zeroBasedLine >= lines.length) {
        return undefined;
    }
    const lineText = lines[zeroBasedLine];
    let leadingWsLen = 0;
    while (
        leadingWsLen < lineText.length &&
        (lineText[leadingWsLen] === ' ' || lineText[leadingWsLen] === '\t')
    ) {
        leadingWsLen++;
    }
    const afterIndent = lineText.slice(leadingWsLen);

    let matchedKeyword: string | undefined;
    let afterKeywordCol: number | undefined;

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

    if (afterKeywordCol === undefined) {
        const dialect = detectGherkinDialectFromSource(featureSource);
        const allKeywords = [
            ...(dialect.given ?? []),
            ...(dialect.when ?? []),
            ...(dialect.then ?? []),
            ...(dialect.and ?? []),
            ...(dialect.but ?? []),
            '*'
        ]
            .map(k => k.trim())
            .filter(k => k.length > 0);
        const uniqueKeywords = Array.from(new Set(allKeywords)).sort((a, b) => b.length - a.length);

        for (const kw of uniqueKeywords) {
            if (!afterIndent.startsWith(kw)) {
                continue;
            }
            const nextChar = afterIndent[kw.length];
            const isElided = kw.endsWith("'");
            if (isElided || nextChar === undefined || nextChar === ' ' || nextChar === '\t') {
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

// ---------------------------------------------------------------------------
// Safe Step Rename Engine (Multilingual Spans + Scope Isolation)
// ---------------------------------------------------------------------------

export type PytestBddRenameRejectionCode =
    | 'cancelled'
    | 'outside_step'
    | 'unbound_feature'
    | 'undefined_step'
    | 'ambiguous_step'
    | 'uncertain_step'
    | 'multiple_definitions'
    | 'unsupported_parser'
    | 'dynamic_decorator'
    | 'concatenated_literal'
    | 'invalid_new_name'
    | 'name_collision'
    | 'unsafe_usage_rewrite';

export interface PytestBddRenameTargetDefinition {
    readonly definitionKey: string;
    readonly moduleCanonicalUri: string;
    readonly moduleRelativePath: string;
    readonly decorator: PytestBddStepDecorator;
}

export type PytestBddPrepareRenameResult =
    | {
          readonly ok: true;
          readonly sourceKind: 'feature' | 'python';
          readonly range: TextSpan;
          readonly placeholder: string;
          readonly target: PytestBddRenameTargetDefinition;
      }
    | {
          readonly ok: false;
          readonly code: PytestBddRenameRejectionCode;
          readonly message: string;
      };

export type PytestBddRenamePlanResult =
    | {
          readonly ok: true;
          readonly noOp: boolean;
          readonly target: PytestBddRenameTargetDefinition;
          readonly edits: readonly PytestBddPlannedTextEdit[];
          readonly affectedFileCanonicalUris: readonly string[];
          readonly updatedFeatureUsageCount: number;
      }
    | {
          readonly ok: false;
          readonly code: PytestBddRenameRejectionCode;
          readonly message: string;
      };

export interface PytestBddRenameWorkspaceContext {
    readonly bindingGraph: PytestBddBindingGraph;
    readonly visibilityIndex: PytestBddVisibilityIndex;
    readonly featureAstByCanonicalUri: ReadonlyMap<string, GherkinDocument>;
    readonly featureSourcesByCanonicalUri: ReadonlyMap<string, string>;
    readonly moduleSourcesByCanonicalUri: ReadonlyMap<string, string>;
    readonly isCancelled?: () => boolean;
}

function makeDefinitionKey(moduleCanonicalUri: string, dec: PytestBddStepDecorator): string {
    return `${canonicalizeResourceUri(moduleCanonicalUri)}:${dec.decoratorRange.startLine}:${dec.decoratorRange.startCol}`;
}

function spanContainsPosition(span: TextSpan, line: number, character: number): boolean {
    if (line < span.startLine || line > span.endLine) {
        return false;
    }
    if (line === span.startLine && character < span.startCol) {
        return false;
    }
    if (line === span.endLine && character > span.endCol) {
        return false;
    }
    return true;
}

function lookupCanonicalMap<V>(map: ReadonlyMap<string, V>, rawUri: string): V | undefined {
    const direct = map.get(rawUri);
    if (direct !== undefined) {
        return direct;
    }
    const normalized = canonicalizeResourceUri(rawUri);
    const normHit = map.get(normalized);
    if (normHit !== undefined) {
        return normHit;
    }
    for (const [k, v] of map.entries()) {
        if (canonicalizeResourceUri(k) === normalized) {
            return v;
        }
    }
    return undefined;
}

export type PytestBddPythonPatternPosition =
    | {
          readonly kind: 'valid';
          readonly decorator: PytestBddStepDecorator;
          readonly patternSpan: TextSpan;
          readonly literalSpan: TextSpan;
      }
    | {
          readonly kind: 'unsupported';
          readonly decorator: PytestBddStepDecorator;
          readonly code: 'unsupported_parser' | 'dynamic_decorator' | 'concatenated_literal';
          readonly message: string;
      }
    | {
          readonly kind: 'outside';
      };

/**
 * Resolves whether `(line, character)` in a `pytest-bdd` Python module lies inside
 * a safely renameable static decorator pattern literal, an unsupported/dynamic
 * decorator, or outside any `pytest-bdd` step decorator.
 */
export function resolvePytestBddPatternAtPosition(
    moduleSource: string,
    line: number,
    character: number
): PytestBddPythonPatternPosition {
    const extraction = extractPytestBddStepDecorators(moduleSource);
    for (const dec of extraction.decorators) {
        if (!spanContainsPosition(dec.decoratorRange, line, character)) {
            continue;
        }
        if (dec.evaluationStatus === 'custom_parser' || dec.parserKind === 'custom') {
            return {
                kind: 'unsupported',
                decorator: dec,
                code: 'unsupported_parser',
                message: `Cannot safely rename a pytest-bdd step using custom parser '${dec.customParserName ?? 'custom'}'.`
            };
        }
        if (dec.evaluationStatus === 'dynamic' || !dec.isStringLiteral) {
            return {
                kind: 'unsupported',
                decorator: dec,
                code: 'dynamic_decorator',
                message: 'Cannot safely rename a pytest-bdd step backed by a dynamic expression or interpolated f-string.'
            };
        }
        if (dec.isConcatenatedLiteral || !dec.patternSpan || !dec.literalSpan) {
            return {
                kind: 'unsupported',
                decorator: dec,
                code: 'concatenated_literal',
                message: 'Cannot safely rename an implicitly concatenated multi-part string literal in a pytest-bdd step decorator.'
            };
        }
        if (spanContainsPosition(dec.literalSpan, line, character) || spanContainsPosition(dec.patternSpan, line, character)) {
            return {
                kind: 'valid',
                decorator: dec,
                patternSpan: dec.patternSpan,
                literalSpan: dec.literalSpan
            };
        }
        // Cursor is on `@given(...)` outside the pattern string itself: still allow safe rename
        // targeting `dec.patternSpan` if inside the decorator call.
        return {
            kind: 'valid',
            decorator: dec,
            patternSpan: dec.patternSpan,
            literalSpan: dec.literalSpan
        };
    }
    return { kind: 'outside' };
}

interface FeatureStepEntry {
    readonly step: Step;
    readonly effectiveKeyword: 'given' | 'when' | 'then';
    readonly scenarioName?: string;
    readonly scenarioOrdinal?: number;
    readonly ruleName?: string;
    readonly ruleOrdinal?: number;
    readonly isBackground: boolean;
}

function collectFeatureSteps(docAst: GherkinDocument): FeatureStepEntry[] {
    const entries: FeatureStepEntry[] = [];
    if (!docAst.feature?.children) {
        return entries;
    }

    const pushSteps = (
        rawSteps: readonly Step[] | undefined,
        meta: { scenarioName?: string; scenarioOrdinal?: number; ruleName?: string; ruleOrdinal?: number; isBackground: boolean }
    ) => {
        if (!rawSteps || rawSteps.length === 0) {
            return;
        }
        const eff = resolveEffectiveGherkinStepKeywords(
            rawSteps.map(s => ({ keyword: s.keyword, text: s.text, keywordType: s.keywordType }))
        );
        for (let i = 0; i < rawSteps.length; i++) {
            entries.push({
                step: rawSteps[i],
                effectiveKeyword: eff[i].effectiveKeyword,
                scenarioName: meta.scenarioName,
                scenarioOrdinal: meta.scenarioOrdinal,
                ruleName: meta.ruleName,
                ruleOrdinal: meta.ruleOrdinal,
                isBackground: meta.isBackground
            });
        }
    };

    const scenarioOrdByScope = new Map<string, number>();
    const ruleOrdByName = new Map<string, number>();

    const visitScenario = (sc: any, ruleName: string | undefined, ruleOrd: number) => {
        const name = String(sc.name ?? '').trim();
        const key = JSON.stringify([ruleName ?? '', ruleOrd, name]);
        const ord = scenarioOrdByScope.get(key) ?? 0;
        scenarioOrdByScope.set(key, ord + 1);
        pushSteps(sc.steps, {
            scenarioName: name,
            scenarioOrdinal: ord,
            ruleName,
            ruleOrdinal: ruleName !== undefined ? ruleOrd : undefined,
            isBackground: false
        });
    };

    for (const child of docAst.feature.children) {
        if (child.background) {
            pushSteps(child.background.steps, { isBackground: true });
        } else if (child.scenario) {
            visitScenario(child.scenario, undefined, 0);
        } else if (child.rule) {
            const rName = String(child.rule.name ?? '').trim();
            const rOrd = ruleOrdByName.get(rName) ?? 0;
            ruleOrdByName.set(rName, rOrd + 1);
            for (const rc of child.rule.children ?? []) {
                if (rc.background) {
                    pushSteps(rc.background.steps, {
                        isBackground: true,
                        ruleName: rName || undefined,
                        ruleOrdinal: rOrd
                    });
                } else if (rc.scenario) {
                    visitScenario(rc.scenario, rName || undefined, rOrd);
                }
            }
        }
    }

    return entries;
}

function resolveBindingsForFeatureStepEntry(
    bindingGraph: PytestBddBindingGraph,
    featureState: PytestBddFeatureBindingState,
    entry: FeatureStepEntry
): readonly PytestBddResolvedScenarioBinding[] {
    if (entry.scenarioName !== undefined) {
        return getScenarioBindings(
            bindingGraph,
            featureState.featureCanonicalUri,
            entry.scenarioName,
            entry.scenarioOrdinal,
            undefined,
            { ruleName: entry.ruleName, ruleOrdinal: entry.ruleOrdinal }
        );
    }
    if (entry.isBackground && entry.ruleName !== undefined) {
        const ruleScoped = featureState.bindings.filter(
            b =>
                b.scenario.ruleName === entry.ruleName &&
                (entry.ruleOrdinal === undefined || (b.scenario.ruleOrdinal ?? 0) === entry.ruleOrdinal)
        );
        return ruleScoped;
    }
    return featureState.bindings;
}

/**
 * Rewrites a concrete `.feature` step text when renaming a `pytest-bdd`
 * `literal`, `parse`, or `cfparse` step pattern, preserving captured argument
 * values and Scenario Outline `<placeholder>` tokens.
 * Returns `null` when parameters cannot be safely mapped.
 */
export function rewritePytestBddStepUsageForRename(
    oldPattern: string,
    newPattern: string,
    parserKind: PytestBddParserKind,
    oldStepText: string,
    caseSensitive: boolean
): string | null {
    if (parserKind === 'custom' || parserKind === 'unknown') {
        return null;
    }

    if (parserKind === 'literal') {
        return oldStepText === oldPattern ? newPattern : null;
    }

    if (parserKind === 're') {
        // Regex capture groups or metacharacters cannot be safely inverted into concrete step text
        if (/[\\^$*+?.()|[\]{}]/.test(oldPattern) || /[\\^$*+?.()|[\]{}]/.test(newPattern)) {
            return null;
        }
        return newPattern;
    }

    const oldParams = extractStepParameters(oldPattern, parserKind);
    const newParams = extractStepParameters(newPattern, parserKind);

    if (oldParams.length === 0 && newParams.length === 0) {
        const tokenizedNew = tokenizeParsePattern(newPattern, parserKind);
        if (!tokenizedNew.ok) {
            return null;
        }
        return tokenizedNew.tokens.map(t => (t.kind === 'literal' ? t.text : t.raw)).join('');
    }

    const oldNames = new Set(oldParams.map(p => p.name));
    for (const np of newParams) {
        if (!oldNames.has(np.name)) {
            return null;
        }
    }

    const tokenizedOld = tokenizeParsePattern(oldPattern, parserKind);
    const tokenizedNew = tokenizeParsePattern(newPattern, parserKind);
    if (!tokenizedOld.ok || !tokenizedNew.ok) {
        return null;
    }

    const allowOutlinePlaceholders = OUTLINE_PLACEHOLDER_RE.test(oldStepText);
    const parts: string[] = [];
    const paramOrder: string[] = [];

    for (const token of tokenizedOld.tokens) {
        if (token.kind === 'literal') {
            parts.push(escapeRegexLiteral(token.text));
            continue;
        }
        const compiledAtom = compileParsePlaceholderToken(token);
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

    const flags = caseSensitive ? '' : 'i';
    const compiled = compileSafeRegex(parts.join(''), {
        flags,
        anchorFullMatch: true,
        strictWildcards: false
    });
    if (!compiled.ok || !compiled.regex) {
        return null;
    }

    const execResult = safeRegexExec(compiled.regex, oldStepText, {
        requiredLiterals: compiled.requiredLiterals,
        unboundedWildcardCount: compiled.unboundedWildcardCount,
        caseInsensitive: !caseSensitive
    });
    if (!execResult.matched || !execResult.value) {
        return null;
    }

    const capturedByName = new Map<string, string>();
    for (let i = 0; i < paramOrder.length; i++) {
        capturedByName.set(paramOrder[i], execResult.value[i + 1] ?? '');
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

function validateNewStepName(
    newName: string,
    targetDecorator: PytestBddStepDecorator
): { readonly ok: true; readonly trimmed: string } | { readonly ok: false; readonly message: string } {
    const trimmed = (newName ?? '').trim();
    if (!trimmed) {
        return { ok: false, message: 'Step rename cancelled: new step pattern cannot be empty.' };
    }
    for (let i = 0; i < trimmed.length; i++) {
        const c = trimmed.charCodeAt(i);
        if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0x7f) {
            return {
                ok: false,
                message: 'Step rename cancelled: new step pattern contains invalid control characters.'
            };
        }
    }

    if (targetDecorator.parserKind === 'parse' || targetDecorator.parserKind === 'cfparse') {
        const tokenized = tokenizeParsePattern(trimmed, targetDecorator.parserKind);
        if (!tokenized.ok) {
            return {
                ok: false,
                message: `Invalid ${targetDecorator.parserKind} pattern syntax in renamed step: ${tokenized.error ?? 'unbalanced placeholders'}.`
            };
        }
        const oldParams = extractStepParameters(targetDecorator.pattern, targetDecorator.parserKind);
        const newParams = extractStepParameters(trimmed, targetDecorator.parserKind);
        const oldNames = new Set(oldParams.map(p => p.name));
        for (const np of newParams) {
            if (!oldNames.has(np.name)) {
                return {
                    ok: false,
                    message: `Cannot introduce new placeholder '{${np.name}}' during rename because existing .feature steps do not supply a value for it.`
                };
            }
        }
    } else if (targetDecorator.parserKind === 're') {
        const compiled = compileSafeRegex(trimmed, {
            flags: targetDecorator.reFlags ?? '',
            anchorFullMatch: true,
            strictWildcards: false
        });
        if (!compiled.ok) {
            return {
                ok: false,
                message: `Cannot rename regex step to an invalid or unsafe regular expression: ${compiled.issue?.message ?? 'regex rejected'}.`
            };
        }
    }

    return { ok: true, trimmed };
}

/**
 * Validates whether a rename at `(documentCanonicalUri, line, character)` can be
 * performed safely on a `pytest-bdd` step (initiated from either `.feature` or `.py`).
 */
export function preparePytestBddStepRename(
    ctx: PytestBddRenameWorkspaceContext,
    documentCanonicalUri: string,
    sourceKind: 'feature' | 'python',
    line: number,
    character: number
): PytestBddPrepareRenameResult {
    if (ctx.isCancelled?.()) {
        return { ok: false, code: 'cancelled', message: 'Step rename was cancelled.' };
    }

    const scopeCache = new Map<string, PytestBddModuleVisibilityScope>();
    const getScope = (modUri: string): PytestBddModuleVisibilityScope => {
        const k = canonicalizeResourceUri(modUri);
        let s = scopeCache.get(k);
        if (!s) {
            s = resolveModuleVisibilityScope(ctx.visibilityIndex, modUri);
            scopeCache.set(k, s);
        }
        return s;
    };

    if (sourceKind === 'python') {
        const modSource = lookupCanonicalMap(ctx.moduleSourcesByCanonicalUri, documentCanonicalUri);
        if (modSource === undefined) {
            return {
                ok: false,
                code: 'outside_step',
                message: 'You cannot rename this element. Only static pytest-bdd steps and step definitions can be renamed.'
            };
        }
        const resolved = resolvePytestBddPatternAtPosition(modSource, line, character);
        if (resolved.kind === 'outside') {
            return {
                ok: false,
                code: 'outside_step',
                message: 'You cannot rename this element. Place the cursor inside a static pytest-bdd step decorator pattern.'
            };
        }
        if (resolved.kind === 'unsupported') {
            return {
                ok: false,
                code: resolved.code,
                message: resolved.message
            };
        }

        const indexedMod =
            ctx.visibilityIndex.modulesByUri[documentCanonicalUri] ??
            ctx.visibilityIndex.modulesByUri[canonicalizeResourceUri(documentCanonicalUri)] ??
            Object.values(ctx.visibilityIndex.modulesByUri).find(
                m => canonicalizeResourceUri(m.canonicalUri) === canonicalizeResourceUri(documentCanonicalUri)
            );
        const modCanonical = indexedMod?.canonicalUri ?? documentCanonicalUri;
        const modRel = indexedMod?.relativePath ?? path.basename(modCanonical);

        return {
            ok: true,
            sourceKind: 'python',
            range: resolved.patternSpan,
            placeholder: resolved.decorator.pattern,
            target: Object.freeze({
                definitionKey: makeDefinitionKey(modCanonical, resolved.decorator),
                moduleCanonicalUri: modCanonical,
                moduleRelativePath: modRel,
                decorator: resolved.decorator
            })
        };
    }

    // `.feature` source
    const featureState =
        getFeatureBindingState(ctx.bindingGraph, documentCanonicalUri) ??
        getFeatureBindingState(ctx.bindingGraph, canonicalizeResourceUri(documentCanonicalUri));
    if (!featureState || featureState.status === 'unbound') {
        return {
            ok: false,
            code: 'unbound_feature',
            message: 'Cannot safely rename a step in an unbound pytest-bdd feature file. Bind the feature with @scenario(...) or scenarios(...) first.'
        };
    }

    const docAst = lookupCanonicalMap(ctx.featureAstByCanonicalUri, featureState.featureCanonicalUri);
    const featureSource = lookupCanonicalMap(ctx.featureSourcesByCanonicalUri, featureState.featureCanonicalUri);
    if (!docAst || featureSource === undefined) {
        return {
            ok: false,
            code: 'outside_step',
            message: 'Unable to parse the current feature document for safe step rename.'
        };
    }

    const allSteps = collectFeatureSteps(docAst);
    const stepEntry = allSteps.find(e => e.step.location?.line === line + 1);
    if (!stepEntry) {
        return {
            ok: false,
            code: 'outside_step',
            message: 'You cannot rename this element. Only Gherkin steps and step definitions can be renamed.'
        };
    }

    const bindings = resolveBindingsForFeatureStepEntry(ctx.bindingGraph, featureState, stepEntry);

    if (bindings.length === 0) {
        return {
            ok: false,
            code: 'unbound_feature',
            message: 'Cannot safely rename a step in an unbound pytest-bdd scenario.'
        };
    }

    const scopes = Array.from(new Set(bindings.map(b => b.moduleCanonicalUri))).map(getScope);
    const stepText = stepEntry.step.text.trim();
    const resolvedWinners = new Map<string, PytestBddScopedStepDefinition>();

    for (const scope of scopes) {
        if (ctx.isCancelled?.()) {
            return { ok: false, code: 'cancelled', message: 'Step rename was cancelled.' };
        }
        const res = resolveStepInScope(scope, stepEntry.effectiveKeyword, stepText);
        if (res.status === 'ambiguous') {
            return {
                ok: false,
                code: 'ambiguous_step',
                message: 'Cannot safely rename an ambiguous pytest-bdd step that matches multiple step definitions.'
            };
        }
        if (res.status === 'uncertain') {
            return {
                ok: false,
                code: 'uncertain_step',
                message: `Cannot safely rename a pytest-bdd step with uncertain resolution: ${res.reasons[0] ?? 'custom parser, dynamic expression, or external plugin present'}.`
            };
        }
        if (res.status === 'undefined' || !res.winner) {
            return {
                ok: false,
                code: 'undefined_step',
                message: 'Cannot rename an undefined pytest-bdd step. Generate or bind a step definition first.'
            };
        }
        const def = res.winner.definition;
        const key = makeDefinitionKey(def.sourceModuleCanonicalUri, def.compiled.decorator);
        resolvedWinners.set(key, def);
    }

    if (resolvedWinners.size !== 1) {
        return {
            ok: false,
            code: 'multiple_definitions',
            message: 'Cannot safely rename this step because multiple bound test modules resolve it to different Python step definitions.'
        };
    }

    const winningDef = Array.from(resolvedWinners.values())[0];
    const dec = winningDef.compiled.decorator;

    if (dec.evaluationStatus === 'custom_parser' || dec.parserKind === 'custom') {
        return {
            ok: false,
            code: 'unsupported_parser',
            message: `Cannot safely rename a pytest-bdd step backed by custom parser '${dec.customParserName ?? 'custom'}'.`
        };
    }
    if (dec.evaluationStatus === 'dynamic' || !dec.isStringLiteral) {
        return {
            ok: false,
            code: 'dynamic_decorator',
            message: 'Cannot safely rename a pytest-bdd step backed by a dynamic expression.'
        };
    }
    if (dec.isConcatenatedLiteral || !dec.patternSpan || !dec.literalSpan) {
        return {
            ok: false,
            code: 'concatenated_literal',
            message: 'Cannot safely rename a pytest-bdd step backed by a concatenated string literal.'
        };
    }
    if (dec.parserKind === 're' && /[\\^$*+?.()|[\]{}]/.test(dec.pattern)) {
        return {
            ok: false,
            code: 'unsupported_parser',
            message: 'Cannot safely rename a parsers.re() regex step from a .feature file because concrete step values cannot be inverted into regex syntax.'
        };
    }

    const span = resolvePureDialectStepTextSpan(
        featureSource,
        line,
        stepEntry.step.text,
        stepEntry.step.keyword
    );
    if (!span) {
        return {
            ok: false,
            code: 'outside_step',
            message: 'Unable to determine the exact step text range on this line.'
        };
    }

    const params =
        dec.parserKind === 'parse' || dec.parserKind === 'cfparse'
            ? extractStepParameters(dec.pattern, dec.parserKind)
            : [];
    const placeholder = params.length > 0 ? dec.pattern : span.text;

    return {
        ok: true,
        sourceKind: 'feature',
        range: {
            startLine: line,
            startCol: span.startCol,
            endLine: line,
            endCol: span.endCol
        },
        placeholder,
        target: Object.freeze({
            definitionKey: makeDefinitionKey(winningDef.sourceModuleCanonicalUri, dec),
            moduleCanonicalUri: winningDef.sourceModuleCanonicalUri,
            moduleRelativePath: winningDef.sourceRelativePath,
            decorator: dec
        })
    };
}

/**
 * Plans a safe, atomic, scope-isolated rename across a `pytest-bdd` Python step
 * definition and all proven matching `.feature` step usages.
 *
 * Guarantees:
 * - Zero partial edits on rejection or cancellation.
 * - Never touches shadowed sibling modules, unrelated `.feature` files, comments,
 *   or DocStrings.
 * - Refuses renames that would collide with another visible step definition in the
 *   same tier or fail safe parameter reconstruction.
 */
export function planPytestBddStepRename(
    ctx: PytestBddRenameWorkspaceContext,
    documentCanonicalUri: string,
    sourceKind: 'feature' | 'python',
    line: number,
    character: number,
    newName: string,
    options?: { readonly requirePreviewConfirmation?: boolean }
): PytestBddRenamePlanResult {
    if (ctx.isCancelled?.()) {
        return { ok: false, code: 'cancelled', message: 'Step rename was cancelled.' };
    }

    const prepared = preparePytestBddStepRename(ctx, documentCanonicalUri, sourceKind, line, character);
    if (!prepared.ok) {
        return prepared;
    }

    const target = prepared.target;
    const dec = target.decorator;
    const validation = validateNewStepName(newName, dec);
    if (!validation.ok) {
        return {
            ok: false,
            code: 'invalid_new_name',
            message: validation.message
        };
    }

    const trimmedNewName = validation.trimmed;
    if (trimmedNewName === dec.pattern) {
        return {
            ok: true,
            noOp: true,
            target,
            edits: Object.freeze([]),
            affectedFileCanonicalUris: Object.freeze([]),
            updatedFeatureUsageCount: 0
        };
    }

    // 1. Collision guard: check if another step definition in the same module (or same visibility tier
    //    of any scope reaching this definition) already owns the target pattern with a compatible keyword.
    const targetModKey = canonicalizeResourceUri(target.moduleCanonicalUri);
    const sameModule = Object.values(ctx.visibilityIndex.modulesByUri).find(
        m => canonicalizeResourceUri(m.canonicalUri) === targetModKey
    );
    if (sameModule) {
        for (const other of sameModule.compiledSteps) {
            const otherKey = makeDefinitionKey(sameModule.canonicalUri, other.decorator);
            if (otherKey === target.definitionKey) {
                continue;
            }
            if (other.decorator.evaluationStatus !== 'static') {
                continue;
            }
            const keywordsOverlap =
                isPytestBddKeywordCompatible(other.decorator.type, dec.type === 'step' ? 'given' : dec.type) ||
                isPytestBddKeywordCompatible(dec.type, other.decorator.type === 'step' ? 'given' : other.decorator.type);
            if (
                keywordsOverlap &&
                other.decorator.parserKind === dec.parserKind &&
                other.decorator.pattern === trimmedNewName
            ) {
                return {
                    ok: false,
                    code: 'name_collision',
                    message: `Cannot rename step to "${trimmedNewName}" because '${target.moduleRelativePath}' already defines a matching step with that pattern.`
                };
            }
        }
    }

    // 2. Plan the exact Python decorator literal/inner edit
    const encodedPy = encodePytestBddPatternForLiteral(trimmedNewName, {
        prefix: dec.stringPrefix ?? '',
        quoteDelimiter: dec.quoteDelimiter ?? '"',
        isRaw: dec.isRawString
    });
    const pyEditRange = encodedPy.mode === 'inner' ? dec.patternSpan! : dec.literalSpan!;
    const plannedEdits: PytestBddPlannedTextEdit[] = [];
    const seenFeatureEditKeys = new Set<string>();

    // 3. Scan ONLY bound runnable features in the same project and rewrite ONLY steps whose
    //    effective visibility scope(s) unambiguously resolve to `target.definitionKey`.
    const scopeCache = new Map<string, PytestBddModuleVisibilityScope>();
    const getScope = (modUri: string): PytestBddModuleVisibilityScope => {
        const k = canonicalizeResourceUri(modUri);
        let s = scopeCache.get(k);
        if (!s) {
            s = resolveModuleVisibilityScope(ctx.visibilityIndex, modUri);
            scopeCache.set(k, s);
        }
        return s;
    };

    const caseSensitive =
        dec.parserKind === 'literal'
            ? true
            : dec.parserKind === 're'
              ? !(dec.reFlags ?? '').includes('i')
              : Boolean(dec.caseSensitive);

    let updatedFeatureUsageCount = 0;

    for (const featureState of Object.values(ctx.bindingGraph.featuresByUri)) {
        if (ctx.isCancelled?.()) {
            return { ok: false, code: 'cancelled', message: 'Step rename was cancelled.' };
        }
        if (!featureState.runnable) {
            continue;
        }
        const docAst = lookupCanonicalMap(ctx.featureAstByCanonicalUri, featureState.featureCanonicalUri);
        const featureSource = lookupCanonicalMap(ctx.featureSourcesByCanonicalUri, featureState.featureCanonicalUri);
        if (!docAst || featureSource === undefined) {
            continue;
        }

        const stepEntries = collectFeatureSteps(docAst);
        for (const entry of stepEntries) {
            if (ctx.isCancelled?.()) {
                return { ok: false, code: 'cancelled', message: 'Step rename was cancelled.' };
            }
            const stepBindings = resolveBindingsForFeatureStepEntry(ctx.bindingGraph, featureState, entry);
            if (stepBindings.length === 0) {
                continue;
            }

            const scopes = Array.from(new Set(stepBindings.map(b => b.moduleCanonicalUri))).map(getScope);
            const rawStepText = entry.step.text.trim();
            const resolutions = scopes.map(sc =>
                resolveStepInScope(sc, entry.effectiveKeyword, rawStepText)
            );

            // Check whether ANY scope touches our target definition
            const touchesTarget = resolutions.some(res =>
                res.matches.some(
                    m =>
                        makeDefinitionKey(m.definition.sourceModuleCanonicalUri, m.definition.compiled.decorator) ===
                        target.definitionKey
                )
            );
            if (!touchesTarget) {
                continue;
            }

            // If ANY scope for this step is ambiguous, uncertain, or resolves to a DIFFERENT winner,
            // refuse the rename cleanly rather than corrupting shared/ambiguous step lines!
            for (const res of resolutions) {
                if (res.status === 'ambiguous') {
                    return {
                        ok: false,
                        code: 'ambiguous_step',
                        message: `Cannot safely rename: step "${rawStepText}" in '${featureState.relativePath}' is ambiguous.`
                    };
                }
                if (res.status === 'uncertain') {
                    return {
                        ok: false,
                        code: 'uncertain_step',
                        message: `Cannot safely rename: step "${rawStepText}" in '${featureState.relativePath}' has uncertain resolution.`
                    };
                }
                if (
                    res.status !== 'resolved' ||
                    !res.winner ||
                    makeDefinitionKey(
                        res.winner.definition.sourceModuleCanonicalUri,
                        res.winner.definition.compiled.decorator
                    ) !== target.definitionKey
                ) {
                    return {
                        ok: false,
                        code: 'multiple_definitions',
                        message: `Cannot safely rename: step "${rawStepText}" in '${featureState.relativePath}' resolves to different definitions across bound test modules.`
                    };
                }
            }

            const line0 = Math.max(0, entry.step.location.line - 1);
            const dedupKey = `${canonicalizeResourceUri(featureState.featureCanonicalUri)}:${line0}`;
            if (seenFeatureEditKeys.has(dedupKey)) {
                continue;
            }
            seenFeatureEditKeys.add(dedupKey);

            const rewritten = rewritePytestBddStepUsageForRename(
                dec.pattern,
                trimmedNewName,
                dec.parserKind,
                rawStepText,
                caseSensitive
            );
            if (rewritten === null) {
                return {
                    ok: false,
                    code: 'unsafe_usage_rewrite',
                    message: `Cannot safely rewrite step usage "${rawStepText}" in '${featureState.relativePath}' for pattern "${trimmedNewName}".`
                };
            }

            const span = resolvePureDialectStepTextSpan(
                featureSource,
                line0,
                entry.step.text,
                entry.step.keyword
            );
            if (!span) {
                return {
                    ok: false,
                    code: 'unsafe_usage_rewrite',
                    message: `Unable to locate exact step text range on line ${line0 + 1} of '${featureState.relativePath}'.`
                };
            }

            // Preserve any leading/trailing whitespace outside the trimmed step text
            const originalFullText = entry.step.text;
            const leadingPadLen = originalFullText.length - originalFullText.trimStart().length;
            const trailingPadLen = originalFullText.length - originalFullText.trimEnd().length;
            const replacementText =
                originalFullText.slice(0, leadingPadLen) +
                rewritten +
                (trailingPadLen > 0 ? originalFullText.slice(originalFullText.length - trailingPadLen) : '');

            plannedEdits.push({
                fileCanonicalUri: featureState.featureCanonicalUri,
                relativePath: featureState.relativePath,
                range: {
                    startLine: line0,
                    startCol: span.startCol,
                    endLine: line0,
                    endCol: span.endCol
                },
                newText: replacementText,
                label: `Rename pytest-bdd step usage in ${featureState.relativePath}`,
                needsConfirmation: false
            });
            updatedFeatureUsageCount++;
        }
    }

    if (ctx.isCancelled?.()) {
        return { ok: false, code: 'cancelled', message: 'Step rename was cancelled.' };
    }

    const affectedSet = new Set<string>([target.moduleCanonicalUri]);
    for (const e of plannedEdits) {
        affectedSet.add(e.fileCanonicalUri);
    }
    const isMultiFile = affectedSet.size > 1;
    const needsConfirmation = options?.requirePreviewConfirmation ?? isMultiFile;

    const finalEdits: PytestBddPlannedTextEdit[] = [
        {
            fileCanonicalUri: target.moduleCanonicalUri,
            relativePath: target.moduleRelativePath,
            range: pyEditRange,
            newText: encodedPy.text,
            label: `Rename pytest-bdd step definition in ${target.moduleRelativePath}`,
            needsConfirmation
        },
        ...plannedEdits.map(e => ({ ...e, needsConfirmation }))
    ];

    return {
        ok: true,
        noOp: false,
        target,
        edits: Object.freeze(finalEdits),
        affectedFileCanonicalUris: Object.freeze(Array.from(affectedSet)),
        updatedFeatureUsageCount
    };
}
