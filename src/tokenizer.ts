import type { StepMatcherType } from './stepMatcher';

export interface TextSpan {
    startLine: number;
    startCol: number;
    endLine: number;
    endCol: number;
}

export type PythonQuoteDelimiter = "'" | '"' | "'''" | '"""';

export interface TokenizedDecorator {
    type: 'given' | 'when' | 'then' | 'step';
    argumentText: string;
    isStringLiteral: boolean;
    isRawString?: boolean;
    isInterpolatedFString?: boolean;
    startLine: number;
    startCol: number;
    endLine: number;
    endCol: number;
    patternSpan?: TextSpan;
    literalSpan?: TextSpan;
    quoteDelimiter?: PythonQuoteDelimiter;
    stringPrefix?: string;
    rawArg: string;
    matcherHint?: StepMatcherType;
    customMatcherName?: string;
    reFlags?: string;
}

/**
 * Returns true when a Python f-string body contains unescaped runtime `{expr}` interpolation
 * (escaped `{{` and `}}` represent literal braces and remain statically evaluable).
 */
export function hasFStringInterpolation(text: string): boolean {
    const strippedEscapes = text.replace(/\{\{|\}\}/g, '');
    return strippedEscapes.includes('{') || strippedEscapes.includes('}');
}

export interface ParsedPythonDecoratorsResult {
    readonly decorators: TokenizedDecorator[];
    readonly activeMatcher: StepMatcherType;
}

export function parsePythonDecorators(content: string): TokenizedDecorator[] {
    return parsePythonDecoratorsWithContext(content).decorators;
}

/**
 * Returns the Behave step matcher active at the end of a Python file
 * (defaults to `'parse'` when no `use_step_matcher(...)` call is present).
 */
export function detectActiveStepMatcher(content: string): StepMatcherType {
    return parsePythonDecoratorsWithContext(content).activeMatcher;
}

export function parsePythonDecoratorsWithContext(content: string): ParsedPythonDecoratorsResult {
    const decorators: TokenizedDecorator[] = [];
    const len = content.length;
    let line = 0;
    let col = 0;
    let currentMatcher: StepMatcherType | undefined;
    let currentCustomMatcherName: string | undefined;

    let i = 0;
    while (i < len) {
        const char = content[i];

        // Skip line comments outside strings
        if (char === '#') {
            while (i < len && content[i] !== '\n') {
                advance(1);
            }
            continue;
        }

        // Skip top-level / body string literals (including triple-quoted docstrings)
        // so '@given(...)' inside strings or docstrings is never treated as a decorator.
        if (char === '\'' || char === '"') {
            skipStringLiteral();
            continue;
        }
        if ((char === 'r' || char === 'R' || char === 'u' || char === 'U' || char === 'f' || char === 'F' || char === 'b' || char === 'B') && i + 1 < len) {
            const next = content[i + 1];
            const prev = i > 0 ? content[i - 1] : '';
            const isIdentBoundary = !/[a-zA-Z0-9_]/.test(prev);
            if (isIdentBoundary && (next === '\'' || next === '"')) {
                advance(1);
                skipStringLiteral();
                continue;
            }
            if (isIdentBoundary && i + 2 < len && (content[i + 2] === '\'' || content[i + 2] === '"')) {
                const pair = content.substring(i, i + 2).toLowerCase();
                if (pair === 'rf' || pair === 'fr' || pair === 'rb' || pair === 'br') {
                    advance(2);
                    skipStringLiteral();
                    continue;
                }
            }
        }

        // Track file-scoped Behave use_step_matcher(...) calls, including custom/dynamic matchers
        if (char === 'u' && content.startsWith('use_step_matcher', i)) {
            const prev = i > 0 ? content[i - 1] : '';
            if (!/[a-zA-Z0-9_]/.test(prev)) {
                const slice = content.substring(i, Math.min(len, i + 160));
                const callMatch = slice.match(/^use_step_matcher\s*\(([^)\n]*)\)/);
                if (callMatch) {
                    const rawMatcherArg = callMatch[1].trim();
                    const literalMatch = rawMatcherArg.match(/^(?:name\s*=\s*)?(?:[rRuU])?(['"])([^'"]*)\1\s*,?$/);
                    if (literalMatch) {
                        const matcherName = literalMatch[2].trim();
                        if (matcherName === 'parse' || matcherName === 'cfparse' || matcherName === 're') {
                            currentMatcher = matcherName;
                            currentCustomMatcherName = undefined;
                        } else {
                            currentMatcher = 'custom';
                            currentCustomMatcherName = matcherName || 'unknown';
                        }
                    } else if (rawMatcherArg.length > 0) {
                        currentMatcher = 'custom';
                        currentCustomMatcherName = rawMatcherArg;
                    }
                    advance(callMatch[0].length);
                    continue;
                }
            }
        }

        if (char === '@') {
            const startLine = line;
            const startCol = col;

            // Check for @given/@when/@then/@step or module-qualified @behave.given(...)
            let matchType: 'given' | 'when' | 'then' | 'step' | null = null;
            let keywordAdvanceLen = 0;
            const rest = content.substring(i + 1, i + 80);
            const decMatch = rest.match(/^(?:(?:[a-zA-Z_][a-zA-Z0-9_]*\.)*)(given|when|then|step)(?=\s*\()/i);
            if (decMatch) {
                matchType = decMatch[1].toLowerCase() as 'given' | 'when' | 'then' | 'step';
                keywordAdvanceLen = decMatch[0].length + 1; // +1 for '@'
            }

            if (matchType) {
                // Move i past the decorator name
                advance(keywordAdvanceLen);

                // Find '('
                let foundParen = false;
                while (i < len) {
                    const c = content[i];
                    if (c === '(') {
                        foundParen = true;
                        advance(1);
                        break;
                    } else if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
                        advance(1);
                    } else {
                        break;
                    }
                }

                if (foundParen) {
                    // We are inside the decorator argument list.
                    // Parse until we hit matching ')'
                    let parens = 1;
                    const argStartIndex = i;
                    let stringsFound: Array<{
                        text: string;
                        isRaw: boolean;
                        isFString: boolean;
                        closed: boolean;
                        prefix: string;
                        quoteDelimiter: PythonQuoteDelimiter;
                        patternSpan: TextSpan;
                        literalSpan: TextSpan;
                        literalStartOffset: number;
                        literalEndOffset: number;
                    }> = [];
                    let nonWhitespaceEncounteredOutsideString = false;

                    while (i < len && parens > 0) {
                        const c = content[i];

                        if (c === '(') {
                            parens++;
                            nonWhitespaceEncounteredOutsideString = true;
                            advance(1);
                        } else if (c === ')') {
                            parens--;
                            if (parens > 0) {
                                nonWhitespaceEncounteredOutsideString = true;
                            }
                            advance(1);
                        } else {
                            let isQuote = c === '\'' || c === '"';
                            let quoteIndex = i;
                            let isRawLiteral = false;
                            let isFStringLiteral = false;
                            if (!isQuote) {
                                const p1 = content.substring(i, i + 1).toLowerCase();
                                const p2 = content.substring(i, i + 2).toLowerCase();
                                if (['r', 'u', 'f', 'b'].includes(p1) && (content[i + 1] === '\'' || content[i + 1] === '"')) {
                                    isQuote = true;
                                    quoteIndex = i + 1;
                                    isRawLiteral = p1 === 'r';
                                    isFStringLiteral = p1 === 'f';
                                } else if (['fr', 'rf', 'br', 'rb'].includes(p2) && (content[i + 2] === '\'' || content[i + 2] === '"')) {
                                    isQuote = true;
                                    quoteIndex = i + 2;
                                    isRawLiteral = p2.includes('r');
                                    isFStringLiteral = p2.includes('f');
                                }
                            }

                            if (isQuote) {
                                const literalStartOffset = i;
                                const literalStartLine = line;
                                const literalStartCol = col;
                                const prefixText = content.substring(i, quoteIndex);

                                // Advance past the prefix
                                if (quoteIndex > i) {
                                    advance(quoteIndex - i);
                                }

                                const quoteChar = content[quoteIndex];

                                // Check for triple quotes
                                let isTriple = false;
                                if (quoteIndex + 2 < len && content[quoteIndex + 1] === quoteChar && content[quoteIndex + 2] === quoteChar) {
                                    isTriple = true;
                                }

                                const boundary = (isTriple ? quoteChar + quoteChar + quoteChar : quoteChar) as PythonQuoteDelimiter;
                                advance(boundary.length);

                                const patternStartLine = line;
                                const patternStartCol = col;
                                let patternEndLine = line;
                                let patternEndCol = col;
                                let literalEndLine = line;
                                let literalEndCol = col;
                                let closed = false;

                                // Scan until end of string
                                let strContent = "";
                                while (i < len) {
                                    if (content.startsWith(boundary, i)) {
                                        patternEndLine = line;
                                        patternEndCol = col;
                                        advance(boundary.length);
                                        literalEndLine = line;
                                        literalEndCol = col;
                                        closed = true;
                                        break;
                                    } else if (content[i] === '\\') {
                                        strContent += content[i];
                                        advance(1);
                                        if (i < len) {
                                            strContent += content[i];
                                            advance(1);
                                        }
                                    } else {
                                        strContent += content[i];
                                        advance(1);
                                    }
                                }

                                stringsFound.push({
                                    text: strContent,
                                    isRaw: isRawLiteral,
                                    isFString: isFStringLiteral,
                                    closed,
                                    prefix: prefixText,
                                    quoteDelimiter: boundary,
                                    patternSpan: {
                                        startLine: patternStartLine,
                                        startCol: patternStartCol,
                                        endLine: patternEndLine,
                                        endCol: patternEndCol
                                    },
                                    literalSpan: {
                                        startLine: literalStartLine,
                                        startCol: literalStartCol,
                                        endLine: literalEndLine,
                                        endCol: literalEndCol
                                    },
                                    literalStartOffset,
                                    literalEndOffset: i
                                });
                            } else {
                                if (c !== ' ' && c !== '\t' && c !== '\r' && c !== '\n' && c !== '#' && c !== ',') {
                                    nonWhitespaceEncounteredOutsideString = true;
                                }
                                // Handle inline comments if they exist
                                if (c === '#') {
                                    while (i < len && content[i] !== '\n') {
                                        advance(1);
                                    }
                                } else {
                                    advance(1);
                                }
                            }
                        }
                    }

                    if (parens === 0) {
                        // Successfully found the end
                        const argEndIndex = i - 1;
                        const rawArg = content.substring(argStartIndex, argEndIndex).trim();
                        let argumentText = rawArg;
                        let isStringLiteral = false;
                        let isRawString = false;
                        let isInterpolatedFString = false;
                        let reFlags: string | undefined;
                        let patternSpan: TextSpan | undefined;
                        let literalSpan: TextSpan | undefined;
                        let quoteDelimiter: PythonQuoteDelimiter | undefined;
                        let stringPrefix: string | undefined;

                        if (stringsFound.length === 1 && stringsFound[0].closed && !nonWhitespaceEncounteredOutsideString) {
                            const found = stringsFound[0];
                            if (found.isFString && hasFStringInterpolation(found.text)) {
                                isStringLiteral = false;
                                isInterpolatedFString = true;
                            } else {
                                argumentText = found.text;
                                isStringLiteral = true;
                                isRawString = found.isRaw;
                                patternSpan = found.patternSpan;
                                literalSpan = found.literalSpan;
                                quoteDelimiter = found.quoteDelimiter;
                                stringPrefix = found.prefix;
                            }
                        } else if (stringsFound.length === 1 && stringsFound[0].closed) {
                            const found = stringsFound[0];
                            const stripOutsideComments = (segment: string): string =>
                                segment.replace(/#[^\n]*/g, '').trim();
                            const beforeLiteral = stripOutsideComments(
                                content.substring(argStartIndex, found.literalStartOffset)
                            );
                            const afterLiteral = stripOutsideComments(
                                content.substring(found.literalEndOffset, argEndIndex)
                            );
                            const beforeMatchesReCompile = /^re\.compile\s*\($/i.test(beforeLiteral);
                            const afterReMatch = /^(?:,\s*(?:flags\s*=\s*)?([a-zA-Z0-9_.|\s]+))?\s*,?\s*\)(?:\s*,)?$/.exec(afterLiteral);

                            if (beforeMatchesReCompile && afterReMatch) {
                                if (found.isFString && hasFStringInterpolation(found.text)) {
                                    isStringLiteral = false;
                                    isInterpolatedFString = true;
                                } else {
                                    argumentText = found.text;
                                    isStringLiteral = true;
                                    isRawString = found.isRaw;
                                    patternSpan = found.patternSpan;
                                    literalSpan = found.literalSpan;
                                    quoteDelimiter = found.quoteDelimiter;
                                    stringPrefix = found.prefix;
                                    const rawFlagExpr = afterReMatch[1]?.trim();
                                    if (rawFlagExpr) {
                                        let parsedFlags = '';
                                        if (/\bre\.(?:IGNORECASE|I)\b/.test(rawFlagExpr)) {
                                            parsedFlags += 'i';
                                        }
                                        if (/\bre\.(?:MULTILINE|M)\b/.test(rawFlagExpr)) {
                                            parsedFlags += 'm';
                                        }
                                        if (/\bre\.(?:DOTALL|S)\b/.test(rawFlagExpr)) {
                                            parsedFlags += 's';
                                        }
                                        reFlags = parsedFlags;
                                    }
                                }
                            }
                        }

                        decorators.push({
                            type: matchType,
                            argumentText: argumentText,
                            isStringLiteral: isStringLiteral,
                            isRawString,
                            ...(isInterpolatedFString ? { isInterpolatedFString: true } : {}),
                            startLine,
                            startCol,
                            endLine: line,
                            endCol: col,
                            ...(patternSpan ? { patternSpan } : {}),
                            ...(literalSpan ? { literalSpan } : {}),
                            ...(quoteDelimiter ? { quoteDelimiter } : {}),
                            ...(stringPrefix !== undefined ? { stringPrefix } : {}),
                            rawArg,
                            matcherHint: currentMatcher,
                            customMatcherName: currentCustomMatcherName,
                            reFlags
                        });
                        continue;
                    }
                }
            }
        }

        // Advance character
        if (i < len) {
            advance(1);
        }
    }

    return {
        decorators,
        activeMatcher: currentMatcher ?? 'parse'
    };

    function skipStringLiteral() {
        const quoteChar = content[i];
        const isTriple = i + 2 < len && content[i + 1] === quoteChar && content[i + 2] === quoteChar;
        const boundary = isTriple ? quoteChar + quoteChar + quoteChar : quoteChar;
        advance(boundary.length);
        while (i < len) {
            if (content.startsWith(boundary, i)) {
                advance(boundary.length);
                return;
            }
            if (content[i] === '\\') {
                advance(2);
            } else {
                advance(1);
            }
        }
    }

    function advance(n: number) {
        for (let k = 0; k < n && i < len; k++) {
            if (content[i] === '\n') {
                line++;
                col = 0;
            } else {
                col++;
            }
            i++;
        }
    }
}

interface TokenizedExecuteStep {
    keyword: string;
    text: string;
    line: number;
}

let cachedAllDialectStepKeywordsDesc: readonly string[] | undefined;

function getAllDialectStepKeywordsDesc(): readonly string[] {
    if (cachedAllDialectStepKeywordsDesc) {
        return cachedAllDialectStepKeywordsDesc;
    }
    const keywords = new Set<string>(['given', 'when', 'then', 'and', 'but', '*']);
    try {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const langs = require('@cucumber/gherkin/dist/gherkin-languages.json') as Record<
            string,
            Record<string, unknown>
        >;
        for (const dialect of Object.values(langs)) {
            for (const key of ['given', 'when', 'then', 'and', 'but']) {
                const list = dialect[key];
                if (!Array.isArray(list)) {
                    continue;
                }
                for (const raw of list) {
                    const norm = String(raw ?? '').trim().toLowerCase();
                    if (norm) {
                        keywords.add(norm);
                    }
                }
            }
        }
    } catch {
        // Keep English + '*' fallback if dialect JSON is unavailable
    }
    cachedAllDialectStepKeywordsDesc = Array.from(keywords).sort((a, b) => b.length - a.length);
    return cachedAllDialectStepKeywordsDesc;
}

function matchExecuteStepLine(trimmed: string): { keyword: string; text: string } | undefined {
    const englishMatch = trimmed.match(/^(Given|When|Then|And|But|\*)\s+(.*)$/i);
    if (englishMatch) {
        return { keyword: englishMatch[1], text: englishMatch[2] };
    }
    const lower = trimmed.toLowerCase();
    for (const kw of getAllDialectStepKeywordsDesc()) {
        if (!lower.startsWith(kw)) {
            continue;
        }
        const rest = trimmed.slice(kw.length);
        if (kw.endsWith("'")) {
            const text = rest.trim();
            if (text) {
                return { keyword: trimmed.slice(0, kw.length), text };
            }
        } else if (rest.length > 0 && /^\s/.test(rest)) {
            const text = rest.trim();
            if (text) {
                return { keyword: trimmed.slice(0, kw.length), text };
            }
        }
    }
    return undefined;
}

export function parseExecuteSteps(content: string): TokenizedExecuteStep[][] {
    const blocks: TokenizedExecuteStep[][] = [];
    const regex = /execute_steps\s*\(\s*(?:u|f|r|b)?(?:'''|"""|'|")([\s\S]*?)(?:'''|"""|'|")\s*\)/g;
    let match;

    while ((match = regex.exec(content)) !== null) {
        const executeString = match[1];
        const matchStart = match.index;

        // Calculate 0-indexed line number where the string starts
        const upToMatch = content.substring(0, matchStart);
        const upToMatchLines = upToMatch.split(/\r?\n/);
        let currentLine = upToMatchLines.length - 1;

        const executeCallPart = match[0].substring(0, match[0].indexOf(match[1]));
        currentLine += executeCallPart.split(/\r?\n/).length - 1;

        const stringLines = executeString.split(/\r?\n/);
        const blockSteps: TokenizedExecuteStep[] = [];
        for (let i = 0; i < stringLines.length; i++) {
            const trimmed = stringLines[i].trim();
            const parsed = matchExecuteStepLine(trimmed);
            if (parsed) {
                blockSteps.push({
                    keyword: parsed.keyword,
                    text: parsed.text,
                    line: currentLine + i
                });
            }
        }
        if (blockSteps.length > 0) {
            blocks.push(blockSteps);
        }
    }
    return blocks;
}
