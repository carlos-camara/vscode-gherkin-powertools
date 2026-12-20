import { compileSafeRegex, RegexSafetyIssue } from './utils/safeRegex';

export type BuiltinStepMatcherType = 'parse' | 'cfparse' | 're';
export type StepMatcherType = BuiltinStepMatcherType | 'custom';

export type StepUnsupportedReason =
    | 'unsupported_matcher'
    | 'dynamic_expression'
    | 'invalid_syntax'
    | 'unsafe_regex'
    | 'unsafe_custom_type'
    | 'runtime_timeout';

export type StepResolutionStatus = 'resolved' | 'ambiguous' | 'undefined' | 'unsupported';

export interface StepParameterInfo {
    name: string;
    typeHint?: string;
    optional?: boolean;
}

export interface CustomTypeDefinition {
    name: string;
    /** Statically extracted regex source (from `@parse.with_pattern`, `.pattern =`, or `TypeBuilder.make_choice`). */
    pattern?: string;
    /** True when the custom type pattern was dynamic or rejected by ReDoS/syntax checks. */
    unsafe?: boolean;
    /** Human-readable reason if `unsafe` is true. */
    error?: string;
    /** True when registered without a statically discoverable pattern. */
    opaque?: boolean;
}

export type ParsePatternToken =
    | { kind: 'literal'; text: string }
    | {
          kind: 'placeholder';
          raw: string;
          name: string;
          typeSpec: string;
          cardinality: '' | '?' | '+' | '*';
      };

export type ParseTokenizeResult =
    | { ok: true; tokens: ParsePatternToken[] }
    | { ok: false; error: string };

export interface CompiledBehavePattern {
    ok: boolean;
    regexSource?: string;
    flags: string;
    unsupportedReason?: StepUnsupportedReason;
    error?: string;
    regexSafetyIssue?: RegexSafetyIssue;
    resolvedCustomTypes: string[];
    opaqueCustomTypes: string[];
    hasCustomTypeReferences: boolean;
}

const REGEX_META_RE = /[-\/\\^$*+?.()|[\]{}]/g;

export function escapeRegexLiteral(text: string): string {
    return text.replace(REGEX_META_RE, '\\$&');
}

/**
 * Decodes standard Python escape sequences for non-raw string literals while leaving
 * raw strings (`r'...'`) and unrecognized escapes (such as `\d` in non-raw strings) intact.
 */
export function unescapePythonStringLiteral(raw: string, isRaw: boolean): string {
    if (isRaw || !raw.includes('\\')) {
        return raw;
    }
    let out = '';
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (ch === '\\' && i + 1 < raw.length) {
            const next = raw[i + 1];
            switch (next) {
                case '\\':
                    out += '\\';
                    i++;
                    continue;
                case '\'':
                    out += '\'';
                    i++;
                    continue;
                case '"':
                    out += '"';
                    i++;
                    continue;
                case 'n':
                    out += '\n';
                    i++;
                    continue;
                case 'r':
                    out += '\r';
                    i++;
                    continue;
                case 't':
                    out += '\t';
                    i++;
                    continue;
                default:
                    out += ch + next;
                    i++;
                    continue;
            }
        }
        out += ch;
    }
    return out;
}

/**
 * Tokenizes a Behave `parse` / `cfparse` pattern in O(N) time, properly handling
 * Python format-string escaped brace literals (`{{` -> `{`, `}}` -> `}`) and
 * reporting unbalanced braces instead of corrupting the compiled regex.
 */
export function tokenizeParsePattern(rawPattern: string, matcherType: 'parse' | 'cfparse' = 'parse'): ParseTokenizeResult {
    const tokens: ParsePatternToken[] = [];
    let literalBuf = '';

    const flushLiteral = () => {
        if (literalBuf.length > 0) {
            tokens.push({ kind: 'literal', text: literalBuf });
            literalBuf = '';
        }
    };

    for (let i = 0; i < rawPattern.length; i++) {
        const ch = rawPattern[i];
        if (ch === '{') {
            if (i + 1 < rawPattern.length && rawPattern[i + 1] === '{') {
                literalBuf += '{';
                i++;
                continue;
            }
            let closeIdx = -1;
            for (let j = i + 1; j < rawPattern.length; j++) {
                if (rawPattern[j] === '{') {
                    return { ok: false, error: `Unexpected nested '{' inside placeholder in pattern: "${rawPattern}"` };
                }
                if (rawPattern[j] === '}') {
                    closeIdx = j;
                    break;
                }
            }
            if (closeIdx === -1) {
                return { ok: false, error: `Unclosed '{' placeholder in pattern: "${rawPattern}"` };
            }

            flushLiteral();
            const raw = rawPattern.slice(i, closeIdx + 1);
            const inside = rawPattern.slice(i + 1, closeIdx).trim();
            const colonIdx = inside.indexOf(':');
            let rawName = colonIdx !== -1 ? inside.slice(0, colonIdx).trim() : inside;
            let typeSpec = colonIdx !== -1 ? inside.slice(colonIdx + 1).trim() : '';
            let cardinality: '' | '?' | '+' | '*' = '';

            if (matcherType === 'cfparse' || /[?*+]$/.test(typeSpec) || (colonIdx === -1 && /[?*+]$/.test(rawName))) {
                const target = colonIdx !== -1 ? typeSpec : rawName;
                const cardMatch = target.match(/([?*+])$/);
                if (cardMatch) {
                    cardinality = cardMatch[1] as '?' | '+' | '*';
                    if (colonIdx !== -1) {
                        typeSpec = typeSpec.slice(0, -1).trim();
                    } else {
                        rawName = rawName.slice(0, -1).trim();
                    }
                }
            }

            tokens.push({
                kind: 'placeholder',
                raw,
                name: rawName,
                typeSpec,
                cardinality
            });
            i = closeIdx;
            continue;
        }

        if (ch === '}') {
            if (i + 1 < rawPattern.length && rawPattern[i + 1] === '}') {
                literalBuf += '}';
                i++;
                continue;
            }
            return { ok: false, error: `Unmatched '}' in pattern: "${rawPattern}"` };
        }

        literalBuf += ch;
    }

    flushLiteral();
    return { ok: true, tokens };
}

const BUILTIN_PARSE_SPEC_PATTERNS: Readonly<Record<string, string>> = {
    d: '[+-]?\\d+',
    n: '[+-]?\\d+',
    D: '\\D+',
    Number: '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)',
    f: '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?',
    g: '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?',
    e: '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?',
    F: '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?',
    G: '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?',
    E: '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?',
    w: '\\w+',
    W: '\\W+',
    s: '\\s+',
    S: '\\S+',
    l: '[a-zA-Z]+',
    b: '[01]+',
    o: '[0-7]+',
    x: '[0-9a-fA-F]+',
    X: '[0-9a-fA-F]+',
    c: '.'
};

export function isBuiltinParseTypeSpec(typeSpec: string): boolean {
    const baseSpec = typeSpec.replace(/^[<>=^0-9.,_+-]*/, '');
    return baseSpec === '' || Object.prototype.hasOwnProperty.call(BUILTIN_PARSE_SPEC_PATTERNS, baseSpec);
}

/**
 * Compiles a single parsed placeholder token into a JS RegExp atom (without outer capture group).
 */
export function compileParsePlaceholderToken(
    token: Extract<ParsePatternToken, { kind: 'placeholder' }>,
    customTypes?: ReadonlyMap<string, CustomTypeDefinition>
): {
    ok: boolean;
    atom?: string;
    resolvedCustomType?: string;
    opaqueCustomType?: string;
    error?: string;
    regexSafetyIssue?: RegexSafetyIssue;
} {
    const baseSpec = token.typeSpec.replace(/^[<>=^0-9.,_+-]*/, '');
    let atom = '.*';
    let isWildcard = true;
    let resolvedCustomType: string | undefined;
    let opaqueCustomType: string | undefined;

    if (baseSpec === '') {
        atom = '.*';
        isWildcard = true;
    } else if (Object.prototype.hasOwnProperty.call(BUILTIN_PARSE_SPEC_PATTERNS, baseSpec)) {
        atom = BUILTIN_PARSE_SPEC_PATTERNS[baseSpec];
        isWildcard = false;
    } else {
        const customDef = customTypes?.get(baseSpec);
        if (customDef?.unsafe) {
            return {
                ok: false,
                error: customDef.error || `Custom type '${baseSpec}' uses an unsafe or dynamic regex pattern.`
            };
        }
        if (customDef?.pattern) {
            const normalizedCustom = customDef.pattern.replace(/\(\?P<[^>]+>/g, '(');
            const safetyCheck = compileSafeRegex(normalizedCustom, {
                flags: 'i',
                anchorFullMatch: false,
                strictWildcards: true
            });
            if (!safetyCheck.ok) {
                return {
                    ok: false,
                    error: `Custom type '${baseSpec}' has an invalid or unsafe pattern (${safetyCheck.issue?.code || 'unsafe'}): ${safetyCheck.issue?.message || 'rejected'}`,
                    regexSafetyIssue: safetyCheck.issue
                };
            }
            atom = `(?:${normalizedCustom})`;
            isWildcard = false;
            resolvedCustomType = baseSpec;
        } else {
            // Registered without a static regex pattern or externally defined custom type:
            // match non-empty text permissively while surfacing uncertainty to callers.
            atom = '.+?';
            isWildcard = true;
            opaqueCustomType = baseSpec;
        }
    }

    // Allow Scenario Outline <placeholder> tokens to match typed specifiers statically
    // while preserving strict concrete type validation.
    const typedAtom = isWildcard ? atom : `(?:<[^<>]+>|${atom})`;

    let compiled: string;
    if (token.cardinality === '?') {
        compiled = isWildcard ? '.*?' : `(?:${typedAtom})?`;
    } else if (token.cardinality === '+') {
        compiled = isWildcard ? '.+' : `(?:${typedAtom}(?:\\s*,\\s*${typedAtom})*)`;
    } else if (token.cardinality === '*') {
        compiled = isWildcard ? '.*' : `(?:${typedAtom}(?:\\s*,\\s*${typedAtom})*)?`;
    } else {
        compiled = typedAtom;
    }

    return {
        ok: true,
        atom: compiled,
        resolvedCustomType,
        opaqueCustomType
    };
}

/**
 * Strips a leading Python inline flag prefix like `(?i)` and merges it into JS RegExp flags.
 */
function extractPythonInlineFlags(rawRegex: string, initialFlags: string): { pattern: string; flags: string } {
    let pattern = rawRegex;
    let flags = initialFlags;
    const inlineMatch = pattern.match(/^\(\?([imsauL]+)\)/);
    if (inlineMatch) {
        const pyFlags = inlineMatch[1];
        if (pyFlags.includes('i') && !flags.includes('i')) {
            flags += 'i';
        }
        if (pyFlags.includes('m') && !flags.includes('m')) {
            flags += 'm';
        }
        if (pyFlags.includes('s') && !flags.includes('s')) {
            flags += 's';
        }
        pattern = pattern.slice(inlineMatch[0].length);
    }
    return { pattern, flags };
}

/**
 * Compiles a Behave step pattern (`parse`, `cfparse`, `re`, or unsupported `custom`)
 * into a detailed compilation result preserving matcher semantics, escaped literals,
 * and registered custom types.
 */
export function compileBehavePatternDetails(
    rawPattern: string,
    matcherType: StepMatcherType,
    options?: {
        customTypes?: ReadonlyMap<string, CustomTypeDefinition>;
        customMatcherName?: string;
        reFlags?: string;
    }
): CompiledBehavePattern {
    if (matcherType === 'custom') {
        const label = options?.customMatcherName ? `'${options.customMatcherName}'` : 'custom';
        return {
            ok: false,
            flags: '',
            unsupportedReason: 'unsupported_matcher',
            error: `Unsupported Behave step matcher ${label} cannot be statically evaluated.`,
            resolvedCustomTypes: [],
            opaqueCustomTypes: [],
            hasCustomTypeReferences: false
        };
    }

    if (matcherType === 're') {
        const { pattern, flags } = extractPythonInlineFlags(rawPattern, options?.reFlags || '');
        const regexSource = pattern
            .replace(/\(\?P<[^>]+>/g, '(')
            .replace(/(?:\.\*)+/g, '.*');
        return {
            ok: true,
            regexSource,
            flags,
            resolvedCustomTypes: [],
            opaqueCustomTypes: [],
            hasCustomTypeReferences: false
        };
    }

    const tokenized = tokenizeParsePattern(rawPattern, matcherType);
    if (!tokenized.ok) {
        return {
            ok: false,
            flags: 'i',
            unsupportedReason: 'invalid_syntax',
            error: tokenized.error,
            resolvedCustomTypes: [],
            opaqueCustomTypes: [],
            hasCustomTypeReferences: false
        };
    }

    const parts: string[] = [];
    const resolvedCustomTypes: string[] = [];
    const opaqueCustomTypes: string[] = [];
    let hasCustomTypeReferences = false;

    for (const token of tokenized.tokens) {
        if (token.kind === 'literal') {
            parts.push(escapeRegexLiteral(token.text));
            continue;
        }
        if (token.typeSpec && !isBuiltinParseTypeSpec(token.typeSpec)) {
            hasCustomTypeReferences = true;
        }
        const compiledAtom = compileParsePlaceholderToken(token, options?.customTypes);
        if (!compiledAtom.ok || !compiledAtom.atom) {
            return {
                ok: false,
                flags: 'i',
                unsupportedReason: 'unsafe_custom_type',
                error: compiledAtom.error,
                regexSafetyIssue: compiledAtom.regexSafetyIssue,
                resolvedCustomTypes,
                opaqueCustomTypes,
                hasCustomTypeReferences
            };
        }
        if (compiledAtom.resolvedCustomType && !resolvedCustomTypes.includes(compiledAtom.resolvedCustomType)) {
            resolvedCustomTypes.push(compiledAtom.resolvedCustomType);
        }
        if (compiledAtom.opaqueCustomType && !opaqueCustomTypes.includes(compiledAtom.opaqueCustomType)) {
            opaqueCustomTypes.push(compiledAtom.opaqueCustomType);
        }
        parts.push(compiledAtom.atom);
    }

    const regexSource = parts.join('').replace(/(?:\.\*)+/g, '.*');
    return {
        ok: true,
        regexSource,
        flags: 'i',
        resolvedCustomTypes,
        opaqueCustomTypes,
        hasCustomTypeReferences
    };
}

/**
 * Backwards-compatible wrapper that compiles a Behave step pattern (`parse`, `cfparse`, or `re`)
 * into a JS RegExp source string. Supports escaped `{{`/`}}` literals, built-in `parse` specifiers,
 * `cfparse` cardinality suffixes (`?`, `+`, `*`), and registered custom types.
 */
export function compileBehavePatternToRegex(
    rawPattern: string,
    matcherType: 'parse' | 'cfparse' | 're',
    customTypes?: ReadonlyMap<string, CustomTypeDefinition>
): string {
    const details = compileBehavePatternDetails(rawPattern, matcherType, { customTypes });
    if (details.ok && details.regexSource !== undefined) {
        return details.regexSource;
    }
    return escapeRegexLiteral(rawPattern);
}

/**
 * Extracts parameter names and optional type hints from a Behave step pattern,
 * ignoring escaped brace literals (`{{` / `}}`) in `parse`/`cfparse` patterns.
 */
export function extractStepParameters(rawPattern: string, matcherType: StepMatcherType): StepParameterInfo[] {
    if (matcherType === 'custom') {
        return [];
    }
    const params: StepParameterInfo[] = [];
    if (matcherType === 're') {
        const namedRegex = /\(\?P<([^>]+)>/g;
        let m: RegExpExecArray | null;
        while ((m = namedRegex.exec(rawPattern)) !== null) {
            params.push({ name: m[1] });
        }
        return params;
    }

    const tokenized = tokenizeParsePattern(rawPattern, matcherType);
    if (!tokenized.ok) {
        return [];
    }
    for (const token of tokenized.tokens) {
        if (token.kind !== 'placeholder') {
            continue;
        }
        if (token.name) {
            params.push({
                name: token.name,
                typeHint: token.typeSpec || undefined,
                optional: token.cardinality === '?'
            });
        }
    }
    return params;
}

/**
 * Checks whether a regex source string contains a top-level alternation `|` (paren depth 0,
 * outside character classes and backslash escapes).
 */
function hasTopLevelAlternation(source: string): boolean {
    let parenDepth = 0;
    let inCharClass = false;
    for (let i = 0; i < source.length; i++) {
        const ch = source[i];
        if (ch === '\\') {
            i++;
            continue;
        }
        if (inCharClass) {
            if (ch === ']') {
                inCharClass = false;
            }
            continue;
        }
        if (ch === '[') {
            inCharClass = true;
            continue;
        }
        if (ch === '(') {
            parenDepth++;
            continue;
        }
        if (ch === ')' && parenDepth > 0) {
            parenDepth--;
            continue;
        }
        if (ch === '|' && parenDepth === 0) {
            return true;
        }
    }
    return false;
}

/**
 * Computes a sound static first-word prefix key for fast candidate bucketing.
 * Returns `undefined` (placing the definition in the wildcard bucket) whenever a leading
 * quantifier, alternation, or adjacent placeholder could alter the first word of a matching step.
 */
export function computeStaticPrefix(rawPattern: string, matcherType: StepMatcherType): string | undefined {
    if (matcherType === 'custom') {
        return undefined;
    }

    if (matcherType === 're') {
        let normalized = rawPattern.replace(/^\(\?[imsauL]+\)/, '');
        if (normalized.startsWith('^')) {
            normalized = normalized.slice(1);
        }
        if (hasTopLevelAlternation(normalized)) {
            return undefined;
        }
        const m = normalized.match(/^([a-zA-Z0-9_\-]+)(?:\s|\$|$)/);
        return m && m[1].length > 0 ? m[1].toLowerCase() : undefined;
    }

    const tokenized = tokenizeParsePattern(rawPattern, matcherType);
    if (!tokenized.ok || tokenized.tokens.length === 0) {
        return undefined;
    }
    const first = tokenized.tokens[0];
    if (first.kind !== 'literal') {
        return undefined;
    }
    if (tokenized.tokens.length === 1) {
        const m = first.text.match(/^([a-zA-Z0-9_\-]+)(?:\s|$)/);
        return m && m[1].length > 0 ? m[1].toLowerCase() : undefined;
    }
    // When followed by a placeholder, require whitespace separation so patterns like `user{s?} logs in`
    // are never bucketed under `user` (which would miss `users logs in`).
    const m = first.text.match(/^([a-zA-Z0-9_\-]+)\s/);
    return m && m[1].length > 0 ? m[1].toLowerCase() : undefined;
}

// ---------------------------------------------------------------------------
// Python Custom Type Extractor (`register_type`, `@parse.with_pattern`, `TypeBuilder`)
// ---------------------------------------------------------------------------

interface ExtractedPythonString {
    raw: string;
    value: string;
    isRaw: boolean;
    endIndex: number;
}

function readPythonStringAt(content: string, startIndex: number): ExtractedPythonString | null {
    const len = content.length;
    let idx = startIndex;
    let isRaw = false;

    const p2 = content.slice(idx, idx + 2).toLowerCase();
    const p1 = content.slice(idx, idx + 1).toLowerCase();
    if (
        (p2 === 'rf' || p2 === 'fr' || p2 === 'rb' || p2 === 'br') &&
        idx + 2 < len &&
        (content[idx + 2] === '\'' || content[idx + 2] === '"')
    ) {
        isRaw = p2.includes('r');
        idx += 2;
    } else if (
        (p1 === 'r' || p1 === 'u' || p1 === 'f' || p1 === 'b') &&
        idx + 1 < len &&
        (content[idx + 1] === '\'' || content[idx + 1] === '"')
    ) {
        isRaw = p1 === 'r';
        idx += 1;
    }

    if (idx >= len || (content[idx] !== '\'' && content[idx] !== '"')) {
        return null;
    }
    const quoteChar = content[idx];
    const isTriple = idx + 2 < len && content[idx + 1] === quoteChar && content[idx + 2] === quoteChar;
    const boundary = isTriple ? quoteChar.repeat(3) : quoteChar;
    idx += boundary.length;

    let raw = '';
    while (idx < len) {
        if (content.startsWith(boundary, idx)) {
            idx += boundary.length;
            return {
                raw,
                value: unescapePythonStringLiteral(raw, isRaw),
                isRaw,
                endIndex: idx
            };
        }
        if (content[idx] === '\\' && idx + 1 < len) {
            raw += content[idx] + content[idx + 1];
            idx += 2;
        } else {
            raw += content[idx];
            idx++;
        }
    }
    return null;
}

function stripPythonComments(content: string): string {
    let out = '';
    let i = 0;
    const len = content.length;
    while (i < len) {
        const ch = content[i];
        if (ch === '#') {
            while (i < len && content[i] !== '\n') {
                i++;
            }
            continue;
        }
        if (ch === '\'' || ch === '"') {
            const str = readPythonStringAt(content, i);
            if (str) {
                out += content.slice(i, str.endIndex);
                i = str.endIndex;
                continue;
            }
        }
        if (/[rRuUfFbB]/.test(ch)) {
            const prev = i > 0 ? content[i - 1] : '';
            if (!/[a-zA-Z0-9_]/.test(prev)) {
                const str = readPythonStringAt(content, i);
                if (str) {
                    out += content.slice(i, str.endIndex);
                    i = str.endIndex;
                    continue;
                }
            }
        }
        out += ch;
        i++;
    }
    return out;
}

function extractBalancedCallArgs(content: string, openParenIdx: number): { args: string; endIndex: number } | null {
    let depth = 1;
    let i = openParenIdx + 1;
    const len = content.length;
    while (i < len && depth > 0) {
        const ch = content[i];
        if (ch === '\'' || ch === '"') {
            const str = readPythonStringAt(content, i);
            if (str) {
                i = str.endIndex;
                continue;
            }
        }
        if (ch === '(') {
            depth++;
        } else if (ch === ')') {
            depth--;
            if (depth === 0) {
                return { args: content.slice(openParenIdx + 1, i), endIndex: i + 1 };
            }
        }
        i++;
    }
    return null;
}

function splitTopLevelCommas(argsText: string): string[] {
    const items: string[] = [];
    let current = '';
    let paren = 0;
    let bracket = 0;
    let brace = 0;
    let i = 0;
    while (i < argsText.length) {
        const ch = argsText[i];
        if (ch === '\'' || ch === '"') {
            const str = readPythonStringAt(argsText, i);
            if (str) {
                current += argsText.slice(i, str.endIndex);
                i = str.endIndex;
                continue;
            }
        }
        if (ch === '(') paren++;
        else if (ch === ')') paren = Math.max(0, paren - 1);
        else if (ch === '[') bracket++;
        else if (ch === ']') bracket = Math.max(0, bracket - 1);
        else if (ch === '{') brace++;
        else if (ch === '}') brace = Math.max(0, brace - 1);
        else if (ch === ',' && paren === 0 && bracket === 0 && brace === 0) {
            if (current.trim()) {
                items.push(current.trim());
            }
            current = '';
            i++;
            continue;
        }
        current += ch;
        i++;
    }
    if (current.trim()) {
        items.push(current.trim());
    }
    return items;
}

function parseSingleStringExpression(expr: string): string | null {
    const trimmed = expr.trim();
    const str = readPythonStringAt(trimmed, 0);
    if (!str) {
        return null;
    }
    const trailing = trimmed.slice(str.endIndex).trim();
    if (trailing === '' || trailing === ',') {
        return str.value;
    }
    return null;
}

function extractMakeChoicePattern(expr: string): string | null {
    const m = expr.match(/(?:^|\.)TypeBuilder\.make_choice\s*\(/);
    if (!m || m.index === undefined) {
        return null;
    }
    const openParen = m.index + m[0].length - 1;
    const call = extractBalancedCallArgs(expr, openParen);
    if (!call) {
        return null;
    }
    const trimmedArgs = call.args.trim();
    const inner = trimmedArgs.replace(/^[\[(]/, '').replace(/[\])]$/, '');
    const items = splitTopLevelCommas(inner);
    const choices: string[] = [];
    for (const item of items) {
        const parsed = parseSingleStringExpression(item);
        if (parsed === null) {
            return null;
        }
        choices.push(parsed);
    }
    if (choices.length === 0) {
        return null;
    }
    const sortedUnique = Array.from(new Set(choices)).sort((a, b) => b.length - a.length || a.localeCompare(b));
    return sortedUnique.map(c => escapeRegexLiteral(c)).join('|');
}

function extractInlineWithPattern(expr: string): { pattern?: string; unsafe?: boolean; error?: string } | null {
    const m = expr.match(/(?:^|\.)with_pattern\s*\(/);
    if (!m || m.index === undefined) {
        return null;
    }
    const openParen = m.index + m[0].length - 1;
    const call = extractBalancedCallArgs(expr, openParen);
    if (!call) {
        return null;
    }
    const firstArg = splitTopLevelCommas(call.args)[0] || '';
    const literal = parseSingleStringExpression(firstArg);
    if (literal !== null) {
        return { pattern: literal };
    }
    return {
        unsafe: true,
        error: `Dynamic pattern expression '${firstArg}' in with_pattern() cannot be statically evaluated.`
    };
}

/**
 * Extracts Behave custom types registered via `register_type(...)` in Python source,
 * resolving static patterns from `@parse.with_pattern(...)`, `fn.pattern = ...`,
 * `parse.with_pattern(...)(fn)`, and `TypeBuilder.make_choice([...])`.
 */
export function parsePythonCustomTypes(content: string): CustomTypeDefinition[] {
    if (!content.includes('register_type')) {
        return [];
    }

    const stripped = stripPythonComments(content);
    const fnPatterns = new Map<string, { pattern?: string; unsafe?: boolean; error?: string }>();

    // 1. Decorated converters: `@parse.with_pattern(r'...')` / `@with_pattern(r'...')` before `def fn(...)`
    const decRe = /@(?:[a-zA-Z_][a-zA-Z0-9_]*\.)*with_pattern\s*\(/g;
    let m: RegExpExecArray | null;
    while ((m = decRe.exec(stripped)) !== null) {
        const openParen = m.index + m[0].length - 1;
        const call = extractBalancedCallArgs(stripped, openParen);
        if (!call) continue;
        const after = stripped.slice(call.endIndex);
        const defMatch = after.match(/^(?:\s|@[^\n]*\n)*def\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/);
        if (!defMatch) continue;
        const fnName = defMatch[1];
        const firstArg = splitTopLevelCommas(call.args)[0] || '';
        const literal = parseSingleStringExpression(firstArg);
        if (literal !== null) {
            fnPatterns.set(fnName, { pattern: literal });
        } else {
            fnPatterns.set(fnName, {
                unsafe: true,
                error: `Dynamic pattern expression '${firstArg}' in @with_pattern() for '${fnName}' cannot be statically evaluated.`
            });
        }
    }

    // 2. Attribute assignments: `fn_name.pattern = r'...'`
    const attrRe = /\b([a-zA-Z_][a-zA-Z0-9_]*)\.pattern\s*=\s*([^\n]+)/g;
    while ((m = attrRe.exec(stripped)) !== null) {
        const fnName = m[1];
        const rhs = m[2].trim();
        const literal = parseSingleStringExpression(rhs);
        if (literal !== null) {
            fnPatterns.set(fnName, { pattern: literal });
        } else {
            fnPatterns.set(fnName, {
                unsafe: true,
                error: `Dynamic pattern assignment '${rhs}' for '${fnName}.pattern' cannot be statically evaluated.`
            });
        }
    }

    // 3. Variable assignments: `var = TypeBuilder.make_choice([...])` or `var = parse.with_pattern(...)(fn)`
    const assignRe = /(?:^|\n)\s*([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*/g;
    while ((m = assignRe.exec(stripped)) !== null) {
        const varName = m[1];
        const rhsStart = m.index + m[0].length;
        const rhsSlice = stripped.slice(rhsStart, Math.min(stripped.length, rhsStart + 512));
        if (rhsSlice.startsWith('TypeBuilder.make_choice') || /^[a-zA-Z_][a-zA-Z0-9_.]*\.TypeBuilder\.make_choice/.test(rhsSlice)) {
            const choicePattern = extractMakeChoicePattern(rhsSlice);
            if (choicePattern) {
                fnPatterns.set(varName, { pattern: choicePattern });
            }
        } else if (/^(?:[a-zA-Z_][a-zA-Z0-9_]*\.)*with_pattern\s*\(/.test(rhsSlice)) {
            const inlineInfo = extractInlineWithPattern(rhsSlice);
            if (inlineInfo) {
                fnPatterns.set(varName, inlineInfo);
            }
        }
    }

    // 4. `register_type(Name=converter, ...)` calls
    const results = new Map<string, CustomTypeDefinition>();
    const regRe = /\b(?:[a-zA-Z_][a-zA-Z0-9_]*\.)*register_type\s*\(/g;
    while ((m = regRe.exec(stripped)) !== null) {
        const openParen = m.index + m[0].length - 1;
        const call = extractBalancedCallArgs(stripped, openParen);
        if (!call) continue;

        const entries = splitTopLevelCommas(call.args);
        for (const entry of entries) {
            const eqIdx = entry.indexOf('=');
            if (eqIdx === -1) continue;
            const typeName = entry.slice(0, eqIdx).trim();
            const expr = entry.slice(eqIdx + 1).trim();
            if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(typeName) || !expr) {
                continue;
            }

            const choicePattern = extractMakeChoicePattern(expr);
            if (choicePattern) {
                results.set(typeName, { name: typeName, pattern: choicePattern });
                continue;
            }

            const inlineWithPattern = extractInlineWithPattern(expr);
            if (inlineWithPattern) {
                results.set(typeName, { name: typeName, ...inlineWithPattern });
                continue;
            }

            if (/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(expr) && fnPatterns.has(expr)) {
                results.set(typeName, { name: typeName, ...fnPatterns.get(expr)! });
                continue;
            }

            results.set(typeName, { name: typeName, opaque: true });
        }
    }

    return Array.from(results.values());
}
