import {
    CustomTypeDefinition,
    ParsePatternToken,
    ParseTokenizeResult,
    StepParameterInfo,
    escapeRegexLiteral
} from '../stepMatcher';
import {
    RegexSafetyIssue,
    SAFE_REGEX_LIMITS,
    SafeRegexExecOptions,
    compileSafeRegex,
    safeRegexExec
} from '../utils/safeRegex';
import {
    PytestBddParserKind,
    PytestBddStepDecorator,
    PytestBddStepKeyword,
    buildLineOffsetIndex,
    findMatchingCloseDelimiter,
    isIdentPart,
    isIdentStart,
    parseFunctionHeaderAt,
    parseStaticStringExpression,
    readQualifiedIdent,
    scanPythonStringAt,
    skipWhitespaceAndComments,
    splitPythonCallArguments
} from './pytestBddStepExtractor';

/**
 * Pure, zero-execution `pytest-bdd` step parser compiler and bounded matcher.
 *
 * Parity invariants aligned with upstream `pytest-bdd` (`src/pytest_bdd/parsers.py`):
 * - Default plain string / `parsers.string`: strictly literal, case-sensitive equality
 *   with zero placeholder interpolation (`{raw_braces}` matches literally).
 * - `parsers.parse`: Python `parse.compile` semantics (case-insensitive by default unless
 *   `case_sensitive=True`, `{{`/`}}` escaped literal braces, built-in format specifiers,
 *   `extra_types`, and NO cardinality suffixes).
 * - `parsers.cfparse`: `parse_type.cfparse` cardinality suffixes (`?`, `+`, `*`) on top
 *   of built-in `parse` specifiers and `extra_types`.
 * - `parsers.re`: Python `re.fullmatch` semantics (full-string anchored, case-sensitive
 *   unless `flags` or inline `(?i)` is supplied), extracting ONLY named groups
 *   `(?P<name>...)` (matching `match.groupdict()`).
 * - `converters={...}`: statically classifies known Python converters (`int`, `float`,
 *   `str`, `bool`, `Decimal`, collections, or opaque custom callables) and validates
 *   captured parameter values without altering parser `is_matching` semantics.
 * - Custom parsers and dynamic expressions remain explicitly `uncertain` so they NEVER
 *   produce false definitive `undefined` diagnostics.
 * - All regex compilation and execution is strictly bounded through `compileSafeRegex`
 *   and `safeRegexExec` (ReDoS protection and VM timeout isolation).
 */

export type PytestBddCompiledStatus = 'compiled' | 'uncertain' | 'invalid';

export type PytestBddCompiledReason =
    | 'custom_parser'
    | 'dynamic_expression'
    | 'unsupported_regex_feature'
    | 'unsupported_parse_format'
    | 'invalid_syntax'
    | 'unsafe_regex'
    | 'unsafe_extra_type';

export type PytestBddStaticConverterKind =
    | 'int'
    | 'float'
    | 'str'
    | 'bool'
    | 'decimal'
    | 'collection'
    | 'custom';

export interface PytestBddConverterInfo {
    readonly paramName: string;
    readonly expression: string;
    readonly kind: PytestBddStaticConverterKind;
}

export interface PytestBddConverterCheck {
    readonly paramName: string;
    readonly converterKind: PytestBddStaticConverterKind;
    readonly expression: string;
    readonly capturedValue: string;
    readonly status: 'valid' | 'invalid_value' | 'opaque';
    readonly message?: string;
}

export interface PytestBddCompileOptions {
    /** Module-local extra-type definitions extracted via `extractPytestBddModuleExtraTypes`. */
    readonly moduleExtraTypes?: ReadonlyMap<string, CustomTypeDefinition>;
    /** Additional shared/conftest extra-type definitions. */
    readonly externalExtraTypes?: ReadonlyMap<string, CustomTypeDefinition>;
    /**
     * When true, typed placeholders also accept unexpanded Scenario Outline `<placeholder>`
     * tokens (useful for static editor diagnostics on template steps). Defaults to `false`
     * for strict concrete runtime parity.
     */
    readonly allowOutlinePlaceholders?: boolean;
}

export interface PytestBddCompiledStepPattern {
    readonly ok: boolean;
    readonly status: PytestBddCompiledStatus;
    readonly reason?: PytestBddCompiledReason;
    readonly error?: string;
    readonly decorator: PytestBddStepDecorator;
    readonly parserKind: PytestBddParserKind;
    readonly caseSensitive: boolean;
    /** Exact literal string when `parserKind === 'literal'` (matched in O(N) without regex). */
    readonly literalText?: string;
    readonly regex?: RegExp;
    readonly regexSource?: string;
    readonly flags?: string;
    readonly regexSafetyIssue?: RegexSafetyIssue;
    readonly unboundedWildcardCount: number;
    readonly requiredLiterals: readonly string[];
    /** Ordered parameter metadata extracted from placeholders or named regex groups. */
    readonly parameters: readonly StepParameterInfo[];
    /** Maps internal JS capture group name -> logical Python parameter name. */
    readonly groupNameMap: Readonly<Record<string, string>>;
    readonly resolvedExtraTypes: readonly string[];
    readonly opaqueExtraTypes: readonly string[];
    readonly converters: readonly PytestBddConverterInfo[];
    /**
     * True when this definition could still match steps at runtime despite not being
     * statically compilable (e.g., custom `StepParser` subclass or dynamic expression).
     */
    readonly canMatchUnknownSteps: boolean;
}

export interface PytestBddStepMatchResult {
    readonly matched: boolean;
    readonly captures: Readonly<Record<string, string>>;
    readonly converterChecks: readonly PytestBddConverterCheck[];
    readonly timedOut: boolean;
    readonly abortedReason?: 'runtime_timeout' | 'input_too_long';
    readonly hasOpaqueExtraTypes: boolean;
}

export interface PytestBddResolvedMatchEntry {
    readonly compiled: PytestBddCompiledStepPattern;
    readonly captures: Readonly<Record<string, string>>;
    readonly converterChecks: readonly PytestBddConverterCheck[];
    readonly hasOpaqueExtraTypes: boolean;
}

export type PytestBddStepResolutionStatus =
    | 'resolved'
    | 'ambiguous'
    | 'uncertain'
    | 'undefined';

export interface PytestBddStepResolution {
    readonly status: PytestBddStepResolutionStatus;
    readonly matches: readonly PytestBddResolvedMatchEntry[];
    readonly uncertainDefinitions: readonly PytestBddCompiledStepPattern[];
    readonly abortedDefinitions: readonly {
        readonly compiled: PytestBddCompiledStepPattern;
        readonly reason: 'runtime_timeout' | 'input_too_long';
    }[];
    readonly reasons: readonly string[];
}

// ---------------------------------------------------------------------------
// 1. Built-in Python `parse` specifiers and callable extra_types
// ---------------------------------------------------------------------------

// Built-in Python `parse` / `parse_type.cfparse` non-numeric specifiers (compiled with JS `/u`).
// Numeric specifiers (`d`, `n`, `b`, `o`, `x`, `X`, `f`, `F`, `g`, `G`, `e`, `E`, `%`) are
// constructed by `buildPytestParseNumericAtom` so base, sign, grouping, fraction, exponent,
// precision, and width match Python `parse` independently.
const BUILTIN_PYTEST_PARSE_NON_NUMERIC_SPECS: Readonly<Record<string, string>> = {
    D: '\\P{Nd}+',
    w: '[\\p{L}\\p{N}_]+',
    W: '[^\\p{L}\\p{N}_]+',
    s: '\\s+',
    S: '\\S+',
    l: '[a-zA-Z]+',
    c: '.'
};

const NUMERIC_PYTEST_PARSE_TYPES = new Set([
    'd',
    'n',
    'b',
    'o',
    'x',
    'X',
    'f',
    'F',
    'g',
    'G',
    'e',
    'E',
    '%'
]);

const UNMODELED_PYTEST_PARSE_DATETIME_TYPES = new Set([
    'ti',
    'tg',
    'ta',
    'te',
    'th',
    'tc',
    'tt',
    'ts'
]);

const STRFTIME_DIRECTIVE_RE = /%[YymdHMSfAaBbIpjUWcxX%zZ]/;

const BUILTIN_PYTHON_CALLABLE_EXTRA_TYPES: Readonly<Record<string, string>> = {
    int: '[+-]?\\d+',
    float: '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?',
    Decimal: '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)',
    'decimal.Decimal': '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)',
    str: '.+?'
};

interface ParsedPytestParseFormatSpec {
    readonly fill?: string;
    readonly align?: '<' | '>' | '=' | '^';
    readonly sign?: '+' | '-' | ' ';
    readonly zero: boolean;
    readonly width?: string;
    readonly grouping?: ',' | '_';
    readonly precision?: string;
    readonly type: string;
}

/**
 * Parses a Python `parse` format specification matching upstream `parse.extract_format`:
 * `[[fill]align][sign][0][width][grouping][.precision][type]`
 */
function parsePytestParseFormatSpec(typeSpec: string): ParsedPytestParseFormatSpec {
    let rest = typeSpec;
    let fill: string | undefined;
    let align: '<' | '>' | '=' | '^' | undefined;
    let sign: '+' | '-' | ' ' | undefined;
    let zero = false;
    let width: string | undefined;
    let grouping: ',' | '_' | undefined;
    let precision: string | undefined;

    if (rest.length >= 1 && (rest[0] === '<' || rest[0] === '>' || rest[0] === '=' || rest[0] === '^')) {
        align = rest[0];
        rest = rest.slice(1);
    } else if (
        rest.length >= 2 &&
        (rest[1] === '<' || rest[1] === '>' || rest[1] === '=' || rest[1] === '^')
    ) {
        fill = rest[0];
        align = rest[1];
        rest = rest.slice(2);
    }

    if (rest.startsWith('+') || rest.startsWith('-') || rest.startsWith(' ')) {
        sign = rest[0] as '+' | '-' | ' ';
        rest = rest.slice(1);
    }

    if (rest.startsWith('0')) {
        zero = true;
        rest = rest.slice(1);
    }

    let wEnd = 0;
    while (wEnd < rest.length && rest[wEnd] >= '0' && rest[wEnd] <= '9') {
        wEnd++;
    }
    if (wEnd > 0) {
        width = rest.slice(0, wEnd);
        rest = rest.slice(wEnd);
    }

    if (rest.startsWith(',') || rest.startsWith('_')) {
        grouping = rest[0] as ',' | '_';
        rest = rest.slice(1);
    }

    if (rest.startsWith('.')) {
        rest = rest.slice(1);
        let pEnd = 0;
        while (pEnd < rest.length && rest[pEnd] >= '0' && rest[pEnd] <= '9') {
            pEnd++;
        }
        precision = rest.slice(0, pEnd);
        rest = rest.slice(pEnd);
    }

    return {
        ...(fill !== undefined ? { fill } : {}),
        ...(align !== undefined ? { align } : {}),
        ...(sign !== undefined ? { sign } : {}),
        zero,
        ...(width !== undefined ? { width } : {}),
        ...(grouping !== undefined ? { grouping } : {}),
        ...(precision !== undefined ? { precision } : {}),
        type: rest
    };
}

function buildGroupedDigitsPattern(
    digitClass: string,
    grouping: ',' | '_' | undefined,
    widthNum: number | undefined
): string {
    if (!grouping) {
        return widthNum !== undefined ? `[${digitClass}]{1,${widthNum}}` : `[${digitClass}]+`;
    }
    if (widthNum !== undefined) {
        // Bounded width with grouping: require at least one actual digit so `int_convert` succeeds
        return `(?=[${grouping}]*[${digitClass}])[${digitClass}${grouping}]{1,${widthNum}}`;
    }
    // Linear-time zero-backtracking form requiring at least one actual digit
    return `${grouping}*[${digitClass}][${digitClass}${grouping}]*`;
}

function applyParseNumericSignAndEqFill(
    body: string,
    spec: ParsedPytestParseFormatSpec
): string {
    let out = body;
    if (spec.align === '=') {
        const eqFill = escapeRegexLiteral(spec.fill ?? '0');
        out = `${eqFill}*${out}`;
    }
    return `[-+ ]?${out}`;
}

function buildPytestParseNumericAtom(
    spec: ParsedPytestParseFormatSpec,
    widthNum: number | undefined
): string {
    const t = spec.type;
    if (t === 'd') {
        const dec = buildGroupedDigitsPattern('0-9', spec.grouping, widthNum);
        const hex = buildGroupedDigitsPattern('0-9a-fA-F', spec.grouping, widthNum);
        const bin = buildGroupedDigitsPattern('01', spec.grouping, widthNum);
        const oct = buildGroupedDigitsPattern('0-7', spec.grouping, widthNum);
        const rawBody = `[-+ ]?${dec}|[-+ ]?0[xX]${hex}|[-+ ]?0[bB]${bin}|[-+ ]?0[oO]${oct}`;
        return `(?:${applyParseNumericSignAndEqFill(rawBody, spec)})`;
    }
    if (t === 'n') {
        // `parse` applies `int_convert(10)` which strips non-ASCII digits, so only ASCII [0-9] matches
        return `(?:${applyParseNumericSignAndEqFill('[0-9]{1,3}(?:[,.][0-9]{3})*', spec)})`;
    }
    if (t === 'b') {
        return `(?:${applyParseNumericSignAndEqFill('(?:0[bB])?[01]+', spec)})`;
    }
    if (t === 'o') {
        return `(?:${applyParseNumericSignAndEqFill('(?:0[oO])?[0-7]+', spec)})`;
    }
    if (t === 'x' || t === 'X') {
        return `(?:${applyParseNumericSignAndEqFill('(?:0[xX])?[0-9a-fA-F]+', spec)})`;
    }
    if (t === '%') {
        return `(?:${applyParseNumericSignAndEqFill('\\p{Nd}+(?:\\.\\p{Nd}+)?%', spec)})`;
    }
    if (t === 'f' || t === 'F') {
        const core =
            spec.precision === '0'
                ? '(?:\\p{Nd}+|nan|NAN|inf|INF)'
                : '(?:\\p{Nd}*\\.\\p{Nd}+|nan|NAN|inf|INF)';
        return `(?:${applyParseNumericSignAndEqFill(core, spec)})`;
    }
    if (t === 'e' || t === 'E') {
        const rawBody = '\\p{Nd}*\\.\\p{Nd}+[eE][-+]?\\p{Nd}+|nan|NAN|[-+]?inf|[-+]?INF';
        return `(?:${applyParseNumericSignAndEqFill(rawBody, spec)})`;
    }
    // `g` / `G`
    const rawBody = '\\p{Nd}+(?:\\.\\p{Nd}+)?(?:[eE][-+]?\\p{Nd}+)?|nan|NAN|[-+]?inf|[-+]?INF';
    return `(?:${applyParseNumericSignAndEqFill(rawBody, spec)})`;
}

// ---------------------------------------------------------------------------
// 2. Static module-level extra_types extractor (linear-time, zero execution)
// ---------------------------------------------------------------------------

function parseInlineMakeChoice(expr: string): string | undefined {
    const trimmed = expr.trim();
    const marker = 'make_choice';
    const markerIdx = trimmed.indexOf(marker);
    if (markerIdx === -1) {
        return undefined;
    }
    // Verify it is `make_choice(` or `*.make_choice(`
    if (markerIdx > 0 && trimmed[markerIdx - 1] !== '.') {
        return undefined;
    }
    const openParen = skipWhitespaceAndComments(trimmed, markerIdx + marker.length, trimmed.length);
    if (openParen >= trimmed.length || trimmed[openParen] !== '(') {
        return undefined;
    }
    const closeParen = findMatchingCloseDelimiter(trimmed, openParen, '(', ')');
    if (closeParen === -1) {
        return undefined;
    }
    const innerStart = skipWhitespaceAndComments(trimmed, openParen + 1, closeParen);
    let innerEnd = closeParen;
    while (
        innerEnd > innerStart &&
        (trimmed[innerEnd - 1] === ' ' ||
            trimmed[innerEnd - 1] === '\t' ||
            trimmed[innerEnd - 1] === '\r' ||
            trimmed[innerEnd - 1] === '\n')
    ) {
        innerEnd--;
    }
    if (innerStart >= innerEnd) {
        return undefined;
    }
    let listStart = innerStart;
    let listEnd = innerEnd;
    if (
        (trimmed[listStart] === '[' && trimmed[listEnd - 1] === ']') ||
        (trimmed[listStart] === '(' && trimmed[listEnd - 1] === ')')
    ) {
        listStart++;
        listEnd--;
    }
    const lineIndex = buildLineOffsetIndex(trimmed);
    const args = splitPythonCallArguments(trimmed, listStart, listEnd);
    const choices: string[] = [];
    for (const arg of args) {
        const parsed = parseStaticStringExpression(trimmed, arg.valueStartOffset, arg.valueEndOffset, lineIndex);
        if (parsed.kind !== 'static' || parsed.value === undefined) {
            return undefined;
        }
        choices.push(parsed.value);
    }
    if (choices.length === 0) {
        return undefined;
    }
    const uniqueSorted = Array.from(new Set(choices)).sort((a, b) => b.length - a.length || a.localeCompare(b));
    return uniqueSorted.map(c => escapeRegexLiteral(c)).join('|');
}

function parseInlineWithPattern(expr: string): { pattern?: string; unsafe?: boolean; error?: string } | undefined {
    const trimmed = expr.trim();
    const marker = 'with_pattern';
    const markerIdx = trimmed.indexOf(marker);
    if (markerIdx === -1) {
        return undefined;
    }
    if (markerIdx > 0 && trimmed[markerIdx - 1] !== '.') {
        return undefined;
    }
    const openParen = skipWhitespaceAndComments(trimmed, markerIdx + marker.length, trimmed.length);
    if (openParen >= trimmed.length || trimmed[openParen] !== '(') {
        return undefined;
    }
    const closeParen = findMatchingCloseDelimiter(trimmed, openParen, '(', ')');
    if (closeParen === -1) {
        return undefined;
    }
    const args = splitPythonCallArguments(trimmed, openParen + 1, closeParen);
    const firstArg = args[0];
    if (!firstArg) {
        return { unsafe: true, error: 'with_pattern() called without a pattern argument.' };
    }
    const lineIndex = buildLineOffsetIndex(trimmed);
    const parsed = parseStaticStringExpression(trimmed, firstArg.valueStartOffset, firstArg.valueEndOffset, lineIndex);
    if (parsed.kind === 'static' && parsed.value !== undefined) {
        return { pattern: parsed.value };
    }
    return {
        unsafe: true,
        error: `Dynamic pattern expression '${firstArg.rawValue}' in with_pattern() cannot be statically evaluated.`
    };
}

/**
 * Extracts statically verifiable `parse` / `parse_type` converter patterns from a Python
 * module (`@parse.with_pattern(...)`, `fn.pattern = r"..."`, `var = TypeBuilder.make_choice([...])`,
 * and `var = parse.with_pattern(...)(fn)`) in strict linear time without executing code.
 */
export function extractPytestBddModuleExtraTypes(content: string): ReadonlyMap<string, CustomTypeDefinition> {
    const result = new Map<string, CustomTypeDefinition>();
    if (!content) {
        return result;
    }

    const lineIndex = buildLineOffsetIndex(content);
    const len = content.length;
    let i = 0;
    let pendingWithPattern: { pattern?: string; unsafe?: boolean; error?: string } | undefined;

    while (i < len) {
        while (i < len && (content[i] === ' ' || content[i] === '\t')) {
            i++;
        }
        if (i >= len) {
            break;
        }
        const ch = content[i];

        if (ch === '\n' || ch === '\r') {
            i = ch === '\r' && i + 1 < len && content[i + 1] === '\n' ? i + 2 : i + 1;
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

        // Skip top-level string literals / docstrings
        const leadStr = scanPythonStringAt(content, i);
        if (leadStr) {
            pendingWithPattern = undefined;
            i = leadStr.literalEndOffset;
            while (i < len && content[i] !== '\n') {
                i++;
            }
            if (i < len) {
                i++;
            }
            continue;
        }

        // Decorator: `@parse.with_pattern(r"...")` or `@with_pattern(r"...")`
        if (ch === '@') {
            const calleeStart = skipWhitespaceAndComments(content, i + 1, len);
            const ident = readQualifiedIdent(content, calleeStart, len);
            if (ident) {
                const afterIdent = skipWhitespaceAndComments(content, ident.endOffset, len);
                if (afterIdent < len && content[afterIdent] === '(') {
                    const closeParen = findMatchingCloseDelimiter(content, afterIdent, '(', ')');
                    if (closeParen !== -1) {
                        const lastSeg = ident.text.split('.').pop();
                        if (lastSeg === 'with_pattern') {
                            pendingWithPattern = parseInlineWithPattern(content.slice(calleeStart, closeParen + 1));
                        }
                        i = closeParen + 1;
                        while (i < len && content[i] !== '\n') {
                            i++;
                        }
                        if (i < len) {
                            i++;
                        }
                        continue;
                    }
                }
            }
            while (i < len && content[i] !== '\n') {
                i++;
            }
            if (i < len) {
                i++;
            }
            continue;
        }

        // Function definition: binds pending `@with_pattern(...)`
        const fn = parseFunctionHeaderAt(content, i, lineIndex);
        if (fn) {
            if (pendingWithPattern) {
                result.set(fn.functionName, {
                    name: fn.functionName,
                    ...pendingWithPattern
                });
                pendingWithPattern = undefined;
            }
            i = fn.nextOffset;
            while (i < len && content[i] !== '\n') {
                i++;
            }
            if (i < len) {
                i++;
            }
            continue;
        }

        pendingWithPattern = undefined;

        // Assignments: `fn.pattern = r"..."` or `Choice = TypeBuilder.make_choice([...])`
        const lhs = readQualifiedIdent(content, i, len);
        if (lhs) {
            const afterLhs = skipWhitespaceAndComments(content, lhs.endOffset, len);
            if (
                afterLhs < len &&
                content[afterLhs] === '=' &&
                (afterLhs + 1 >= len || content[afterLhs + 1] !== '=')
            ) {
                const rhsStart = skipWhitespaceAndComments(content, afterLhs + 1, len);
                // Read logical RHS end (balancing parentheses/brackets across lines)
                let rhsEnd = rhsStart;
                let depth = 0;
                while (rhsEnd < len) {
                    const rc = content[rhsEnd];
                    if (rc === '#') {
                        while (rhsEnd < len && content[rhsEnd] !== '\n') {
                            rhsEnd++;
                        }
                        if (depth === 0) {
                            break;
                        }
                        continue;
                    }
                    const prev = rhsEnd > 0 ? content[rhsEnd - 1] : '';
                    if (rc === '\'' || rc === '"' || (!isIdentPart(prev) && scanPythonStringAt(content, rhsEnd))) {
                        const sLit = scanPythonStringAt(content, rhsEnd);
                        if (sLit) {
                            rhsEnd = sLit.literalEndOffset;
                            continue;
                        }
                    }
                    if (rc === '(' || rc === '[' || rc === '{') {
                        depth++;
                    } else if (rc === ')' || rc === ']' || rc === '}') {
                        if (depth > 0) {
                            depth--;
                        }
                    } else if (rc === '\n' && depth === 0) {
                        break;
                    }
                    rhsEnd++;
                }

                const rhsText = content.slice(rhsStart, rhsEnd).trim();
                const parts = lhs.text.split('.');

                if (parts.length === 2 && parts[1] === 'pattern') {
                    const parsed = parseStaticStringExpression(content, rhsStart, rhsEnd, lineIndex);
                    if (parsed.kind === 'static' && parsed.value !== undefined) {
                        result.set(parts[0], { name: parts[0], pattern: parsed.value });
                    } else {
                        result.set(parts[0], {
                            name: parts[0],
                            unsafe: true,
                            error: `Dynamic pattern assignment '${rhsText}' for '${lhs.text}' cannot be statically evaluated.`
                        });
                    }
                } else if (parts.length === 1) {
                    const choicePat = parseInlineMakeChoice(rhsText);
                    if (choicePat) {
                        result.set(parts[0], { name: parts[0], pattern: choicePat });
                    } else {
                        const withPat = parseInlineWithPattern(rhsText);
                        if (withPat) {
                            result.set(parts[0], { name: parts[0], ...withPat });
                        }
                    }
                }

                i = rhsEnd < len && content[rhsEnd] === '\n' ? rhsEnd + 1 : rhsEnd;
                continue;
            }
        }

        // Advance past rest of line safely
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

    return result;
}

function resolveDecoratorExtraTypes(
    decorator: PytestBddStepDecorator,
    options?: PytestBddCompileOptions
): ReadonlyMap<string, CustomTypeDefinition> {
    const resolved = new Map<string, CustomTypeDefinition>();

    if (options?.externalExtraTypes) {
        for (const [k, v] of options.externalExtraTypes.entries()) {
            resolved.set(k, v);
        }
    }

    const entries = decorator.extraTypeEntries;
    if (entries) {
        for (const [typeName, rawExpr] of Object.entries(entries)) {
            const trimmed = rawExpr.trim();
            const inlineChoice = parseInlineMakeChoice(trimmed);
            if (inlineChoice) {
                resolved.set(typeName, { name: typeName, pattern: inlineChoice });
                continue;
            }
            const inlineWithPattern = parseInlineWithPattern(trimmed);
            if (inlineWithPattern) {
                resolved.set(typeName, { name: typeName, ...inlineWithPattern });
                continue;
            }
            if (Object.prototype.hasOwnProperty.call(BUILTIN_PYTHON_CALLABLE_EXTRA_TYPES, trimmed)) {
                resolved.set(typeName, {
                    name: typeName,
                    pattern: BUILTIN_PYTHON_CALLABLE_EXTRA_TYPES[trimmed]
                });
                continue;
            }
            const moduleDef = options?.moduleExtraTypes?.get(trimmed);
            if (moduleDef) {
                resolved.set(typeName, { ...moduleDef, name: typeName });
                continue;
            }
            const externalDef = options?.externalExtraTypes?.get(trimmed);
            if (externalDef) {
                resolved.set(typeName, { ...externalDef, name: typeName });
                continue;
            }
            resolved.set(typeName, { name: typeName, opaque: true });
        }
    }

    for (const typeName of decorator.extraTypeNames) {
        if (!resolved.has(typeName)) {
            resolved.set(typeName, { name: typeName, opaque: true });
        }
    }

    return resolved;
}

// ---------------------------------------------------------------------------
// 3. Static `converters={...}` classification & value validation
// ---------------------------------------------------------------------------

export function classifyPytestBddConverters(
    decorator: PytestBddStepDecorator
): readonly PytestBddConverterInfo[] {
    const infos: PytestBddConverterInfo[] = [];
    const entries = decorator.converterEntries ?? {};
    const names = Array.from(new Set([...decorator.converterNames, ...Object.keys(entries)]));

    for (const paramName of names) {
        const expr = (entries[paramName] ?? '').trim();
        let kind: PytestBddStaticConverterKind = 'custom';
        if (expr === 'int') {
            kind = 'int';
        } else if (expr === 'float') {
            kind = 'float';
        } else if (expr === 'str') {
            kind = 'str';
        } else if (expr === 'bool') {
            kind = 'bool';
        } else if (expr === 'Decimal' || expr === 'decimal.Decimal') {
            kind = 'decimal';
        } else if (expr === 'list' || expr === 'tuple' || expr === 'set') {
            kind = 'collection';
        }
        infos.push(Object.freeze({ paramName, expression: expr, kind }));
    }

    return Object.freeze(infos);
}

function isValidPythonInt(value: string): boolean {
    const trimmed = value.trim();
    if (!trimmed) {
        return false;
    }
    let idx = 0;
    if (trimmed[0] === '+' || trimmed[0] === '-') {
        idx = 1;
    }
    if (idx >= trimmed.length) {
        return false;
    }
    let hasDigit = false;
    for (let i = idx; i < trimmed.length; i++) {
        const ch = trimmed[i];
        if (ch >= '0' && ch <= '9') {
            hasDigit = true;
        } else if (ch === '_') {
            // Python allows single underscores between digits
            if (i === idx || i === trimmed.length - 1 || trimmed[i - 1] === '_') {
                return false;
            }
        } else {
            return false;
        }
    }
    return hasDigit;
}

function isValidPythonFloat(value: string): boolean {
    const trimmed = value.trim();
    if (!trimmed) {
        return false;
    }
    const lower = trimmed.toLowerCase();
    if (lower === 'inf' || lower === '+inf' || lower === '-inf' || lower === 'nan' || lower === '+nan' || lower === '-nan') {
        return true;
    }
    const cleaned = trimmed.replace(/_/g, '');
    if (!cleaned || cleaned.includes(' ')) {
        return false;
    }
    return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(cleaned);
}

function isValidPythonDecimal(value: string): boolean {
    const trimmed = value.trim();
    if (!trimmed) {
        return false;
    }
    return /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(trimmed);
}

function validateConverters(
    converters: readonly PytestBddConverterInfo[],
    captures: Readonly<Record<string, string>>
): readonly PytestBddConverterCheck[] {
    if (converters.length === 0) {
        return [];
    }
    const checks: PytestBddConverterCheck[] = [];
    for (const conv of converters) {
        if (!Object.prototype.hasOwnProperty.call(captures, conv.paramName)) {
            continue;
        }
        const capturedValue = captures[conv.paramName];
        if (conv.kind === 'int') {
            const ok = isValidPythonInt(capturedValue);
            checks.push(
                Object.freeze({
                    paramName: conv.paramName,
                    converterKind: conv.kind,
                    expression: conv.expression,
                    capturedValue,
                    status: ok ? 'valid' : 'invalid_value',
                    ...(ok ? {} : { message: `Captured value '${capturedValue}' is not a valid int for converter '${conv.paramName}'.` })
                })
            );
        } else if (conv.kind === 'float') {
            const ok = isValidPythonFloat(capturedValue);
            checks.push(
                Object.freeze({
                    paramName: conv.paramName,
                    converterKind: conv.kind,
                    expression: conv.expression,
                    capturedValue,
                    status: ok ? 'valid' : 'invalid_value',
                    ...(ok ? {} : { message: `Captured value '${capturedValue}' is not a valid float for converter '${conv.paramName}'.` })
                })
            );
        } else if (conv.kind === 'decimal') {
            const ok = isValidPythonDecimal(capturedValue);
            checks.push(
                Object.freeze({
                    paramName: conv.paramName,
                    converterKind: conv.kind,
                    expression: conv.expression,
                    capturedValue,
                    status: ok ? 'valid' : 'invalid_value',
                    ...(ok ? {} : { message: `Captured value '${capturedValue}' is not a valid Decimal for converter '${conv.paramName}'.` })
                })
            );
        } else if (conv.kind === 'str' || conv.kind === 'bool' || conv.kind === 'collection') {
            checks.push(
                Object.freeze({
                    paramName: conv.paramName,
                    converterKind: conv.kind,
                    expression: conv.expression,
                    capturedValue,
                    status: 'valid'
                })
            );
        } else {
            checks.push(
                Object.freeze({
                    paramName: conv.paramName,
                    converterKind: conv.kind,
                    expression: conv.expression,
                    capturedValue,
                    status: 'opaque'
                })
            );
        }
    }
    return Object.freeze(checks);
}

// ---------------------------------------------------------------------------
// 4. Strict `parse` / `cfparse` tokenizer & Python `re` translator
// ---------------------------------------------------------------------------

/**
 * Tokenizes a `pytest-bdd` `parse` or `cfparse` pattern strictly:
 * - Unescapes `{{` -> `{` and `}}` -> `}` as literal braces.
 * - Recognizes cardinality suffixes (`?`, `+`, `*`) ONLY in `cfparse` mode.
 */
export function tokenizePytestBddParsePattern(
    rawPattern: string,
    mode: 'parse' | 'cfparse'
): ParseTokenizeResult {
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
                    return {
                        ok: false,
                        error: `Unexpected nested '{' inside placeholder in pattern: "${rawPattern}"`
                    };
                }
                if (rawPattern[j] === '}') {
                    closeIdx = j;
                    break;
                }
            }
            if (closeIdx === -1) {
                return {
                    ok: false,
                    error: `Unclosed '{' placeholder in pattern: "${rawPattern}"`
                };
            }

            flushLiteral();
            const raw = rawPattern.slice(i, closeIdx + 1);
            const inside = rawPattern.slice(i + 1, closeIdx).trim();
            const colonIdx = inside.indexOf(':');
            let name = colonIdx !== -1 ? inside.slice(0, colonIdx).trim() : inside;
            let typeSpec = colonIdx !== -1 ? inside.slice(colonIdx + 1).trim() : '';
            let cardinality: '' | '?' | '+' | '*' = '';

            if (mode === 'cfparse') {
                if (colonIdx !== -1 && typeSpec.length > 0) {
                    const last = typeSpec[typeSpec.length - 1];
                    if (last === '?' || last === '+' || last === '*') {
                        cardinality = last;
                        typeSpec = typeSpec.slice(0, -1).trim();
                    }
                } else if (colonIdx === -1 && name.length > 0) {
                    const last = name[name.length - 1];
                    if (last === '?' || last === '+' || last === '*') {
                        cardinality = last;
                        name = name.slice(0, -1).trim();
                    }
                }
            }

            tokens.push({
                kind: 'placeholder',
                raw,
                name,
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

interface TranslatedPythonRegex {
    readonly ok: boolean;
    readonly uncertain?: boolean;
    readonly source?: string;
    readonly flags?: string;
    readonly namedGroups: readonly string[];
    readonly groupNameMap: Readonly<Record<string, string>>;
    readonly error?: string;
}

const UNICODE_WORD_CLASS_INNER = '\\p{L}\\p{N}_';
const UNICODE_WORD_CLASS = `[${UNICODE_WORD_CLASS_INNER}]`;
const UNICODE_NON_WORD_CLASS = `[^${UNICODE_WORD_CLASS_INNER}]`;
const ASCII_WORD_CLASS_INNER = 'A-Za-z0-9_';
const ASCII_WORD_CLASS = `[${ASCII_WORD_CLASS_INNER}]`;
const ASCII_NON_WORD_CLASS = `[^${ASCII_WORD_CLASS_INNER}]`;
const ASCII_DIGIT_CLASS_INNER = '0-9';
const ASCII_DIGIT_CLASS = `[${ASCII_DIGIT_CLASS_INNER}]`;
const ASCII_NON_DIGIT_CLASS = `[^${ASCII_DIGIT_CLASS_INNER}]`;
const ASCII_SPACE_CLASS_INNER = ' \\t\\n\\r\\f\\v';
const ASCII_SPACE_CLASS = `[${ASCII_SPACE_CLASS_INNER}]`;
const ASCII_NON_SPACE_CLASS = `[^${ASCII_SPACE_CLASS_INNER}]`;

const JS_UNICODE_SYNTAX_ESCAPES = new Set('^$\\.*+?()[]{}|/');
const JS_UNICODE_CLASS_SYNTAX_ESCAPES = new Set('^$\\.*+?()[]{}|/-');

function isAsciiLetter(ch: string): boolean {
    return (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
}

function isAsciiDigit(ch: string): boolean {
    return ch >= '0' && ch <= '9';
}

function isAsciiPunctuation(ch: string): boolean {
    const code = ch.charCodeAt(0);
    return (
        (code >= 33 && code <= 47) ||
        (code >= 58 && code <= 64) ||
        (code >= 91 && code <= 96) ||
        (code >= 123 && code <= 126)
    );
}

interface TranslatedCharClassResult {
    readonly ok: boolean;
    readonly uncertain?: boolean;
    readonly replacement?: string;
    readonly nextIndex: number;
    readonly error?: string;
}

interface ParsedCharClassElement {
    readonly kind: 'normal' | 'shorthand' | 'neg_W' | 'neg_D' | 'neg_S';
    readonly raw: string;
}

function translatePythonCharClass(
    pattern: string,
    openBracketIndex: number,
    asciiMode: boolean
): TranslatedCharClassResult {
    let i = openBracketIndex + 1;
    let negated = false;
    if (i < pattern.length && pattern[i] === '^') {
        negated = true;
        i++;
    }

    const elements: ParsedCharClassElement[] = [];
    let closed = false;
    let isFirst = true;

    while (i < pattern.length) {
        const ch = pattern[i];
        if (ch === ']' && !isFirst) {
            closed = true;
            break;
        }
        isFirst = false;

        if (ch === ']') {
            // Leading literal `]` right after `[` or `[^`
            elements.push({ kind: 'normal', raw: '\\]' });
            i++;
            continue;
        }

        if (ch === '\\') {
            if (i + 1 >= pattern.length) {
                return {
                    ok: false,
                    nextIndex: i,
                    error: 'Trailing backslash inside character class.'
                };
            }
            const next = pattern[i + 1];
            if (next === 'w') {
                elements.push({
                    kind: 'shorthand',
                    raw: asciiMode ? ASCII_WORD_CLASS_INNER : UNICODE_WORD_CLASS_INNER
                });
                i += 2;
                continue;
            }
            if (next === 'W') {
                elements.push({ kind: 'neg_W', raw: '' });
                i += 2;
                continue;
            }
            if (next === 'd') {
                elements.push({
                    kind: 'shorthand',
                    raw: asciiMode ? ASCII_DIGIT_CLASS_INNER : '\\p{Nd}'
                });
                i += 2;
                continue;
            }
            if (next === 'D') {
                if (asciiMode) {
                    elements.push({ kind: 'neg_D', raw: '' });
                } else {
                    // `\P{Nd}` is an exact single Unicode property atom valid in both `[...]` and `[^...]`
                    elements.push({ kind: 'shorthand', raw: '\\P{Nd}' });
                }
                i += 2;
                continue;
            }
            if (next === 's') {
                elements.push({
                    kind: 'shorthand',
                    raw: asciiMode ? ASCII_SPACE_CLASS_INNER : '\\s'
                });
                i += 2;
                continue;
            }
            if (next === 'S') {
                if (asciiMode) {
                    elements.push({ kind: 'neg_S', raw: '' });
                } else {
                    elements.push({ kind: 'shorthand', raw: '\\S' });
                }
                i += 2;
                continue;
            }
            if (next === 'a') {
                elements.push({ kind: 'normal', raw: '\\x07' });
                i += 2;
                continue;
            }
            if (next === 'b' || next === 't' || next === 'n' || next === 'r' || next === 'f' || next === 'v') {
                elements.push({ kind: 'normal', raw: `\\${next}` });
                i += 2;
                continue;
            }
            if (next === '0') {
                if (i + 2 < pattern.length && isAsciiDigit(pattern[i + 2])) {
                    return {
                        ok: false,
                        uncertain: true,
                        nextIndex: i,
                        error: 'Octal escape inside Python character class cannot be translated faithfully.'
                    };
                }
                elements.push({ kind: 'normal', raw: '\\0' });
                i += 2;
                continue;
            }
            if (next === 'x') {
                const hex = pattern.slice(i + 2, i + 4);
                if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
                    return { ok: false, nextIndex: i, error: 'Invalid \\x escape in character class.' };
                }
                elements.push({ kind: 'normal', raw: `\\x${hex}` });
                i += 4;
                continue;
            }
            if (next === 'u') {
                const hex = pattern.slice(i + 2, i + 6);
                if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
                    return { ok: false, nextIndex: i, error: 'Invalid \\u escape in character class.' };
                }
                elements.push({ kind: 'normal', raw: `\\u${hex}` });
                i += 6;
                continue;
            }
            if (next === 'U') {
                const hex = pattern.slice(i + 2, i + 10);
                if (!/^[0-9a-fA-F]{8}$/.test(hex)) {
                    return { ok: false, nextIndex: i, error: 'Invalid \\U escape in character class.' };
                }
                const cpVal = parseInt(hex, 16);
                if (cpVal > 0x10ffff) {
                    return { ok: false, nextIndex: i, error: 'Out-of-range \\U escape in character class.' };
                }
                elements.push({ kind: 'normal', raw: `\\u{${cpVal.toString(16)}}` });
                i += 10;
                continue;
            }
            if (next === 'N' || (next >= '1' && next <= '7')) {
                return {
                    ok: false,
                    uncertain: true,
                    nextIndex: i,
                    error: `Python character class escape '\\${next}' cannot be translated faithfully.`
                };
            }
            if (JS_UNICODE_CLASS_SYNTAX_ESCAPES.has(next)) {
                elements.push({ kind: 'normal', raw: `\\${next}` });
                i += 2;
                continue;
            }
            if (isAsciiPunctuation(next)) {
                // Non-syntax ASCII punctuation identity escape (valid in Python, invalid under JS `/u`)
                elements.push({ kind: 'normal', raw: next });
                i += 2;
                continue;
            }
            if (isAsciiLetter(next)) {
                return {
                    ok: false,
                    uncertain: true,
                    nextIndex: i,
                    error: `Unsupported Python escape '\\${next}' inside character class.`
                };
            }
            elements.push({ kind: 'normal', raw: next });
            i += 2;
            continue;
        }

        if (ch === '-') {
            elements.push({ kind: 'normal', raw: '-' });
            i++;
            continue;
        }

        elements.push({ kind: 'normal', raw: ch });
        i++;
    }

    if (!closed) {
        return {
            ok: false,
            nextIndex: i,
            error: 'Unclosed character class in regex pattern.'
        };
    }

    const negShortKinds = new Set<'neg_W' | 'neg_D' | 'neg_S'>();
    const normalOrShorthand: ParsedCharClassElement[] = [];
    for (const el of elements) {
        if (el.kind === 'neg_W' || el.kind === 'neg_D' || el.kind === 'neg_S') {
            negShortKinds.add(el.kind);
        } else {
            normalOrShorthand.push(el);
        }
    }

    // Escape `-` when adjacent to a shorthand class so JS `/u` treats it literally like Python `re`
    const serializeElements = (list: readonly ParsedCharClassElement[]): string => {
        let buf = '';
        for (let idx = 0; idx < list.length; idx++) {
            const cur = list[idx];
            if (cur.raw === '-') {
                const prev = idx > 0 ? list[idx - 1] : undefined;
                const next = idx + 1 < list.length ? list[idx + 1] : undefined;
                if (prev?.kind === 'shorthand' || next?.kind === 'shorthand') {
                    buf += '\\-';
                    continue;
                }
            }
            buf += cur.raw;
        }
        return buf;
    };

    if (negShortKinds.size === 0) {
        const inner = serializeElements(normalOrShorthand);
        return {
            ok: true,
            replacement: `${negated ? '[^' : '['}${inner}]`,
            nextIndex: i
        };
    }

    // Negated class containing `\W` (or ASCII `\D`/`\S`)
    if (negated) {
        if (normalOrShorthand.length === 0 && negShortKinds.size === 1) {
            if (negShortKinds.has('neg_W')) {
                return {
                    ok: true,
                    replacement: asciiMode ? ASCII_WORD_CLASS : UNICODE_WORD_CLASS,
                    nextIndex: i
                };
            }
            if (negShortKinds.has('neg_D')) {
                return {
                    ok: true,
                    replacement: ASCII_DIGIT_CLASS,
                    nextIndex: i
                };
            }
            if (negShortKinds.has('neg_S')) {
                return {
                    ok: true,
                    replacement: ASCII_SPACE_CLASS,
                    nextIndex: i
                };
            }
        }
        return {
            ok: false,
            uncertain: true,
            nextIndex: i,
            error: 'Negated character class combining a negated shorthand (\\W/\\D/\\S) with additional elements cannot be translated faithfully to JavaScript RegExp.'
        };
    }

    // Positive class `[...]` containing `\W` (or ASCII `\D`/`\S`)
    const alternatives: string[] = [];
    if (negShortKinds.has('neg_W')) {
        alternatives.push(asciiMode ? ASCII_NON_WORD_CLASS : UNICODE_NON_WORD_CLASS);
    }
    if (negShortKinds.has('neg_D')) {
        alternatives.push(ASCII_NON_DIGIT_CLASS);
    }
    if (negShortKinds.has('neg_S')) {
        alternatives.push(ASCII_NON_SPACE_CLASS);
    }
    if (normalOrShorthand.length > 0) {
        const remainingRaw = serializeElements(normalOrShorthand).replace(/^-/, '\\-');
        alternatives.push(`[${remainingRaw}]`);
    }

    return {
        ok: true,
        replacement: alternatives.length === 1 ? alternatives[0] : `(?:${alternatives.join('|')})`,
        nextIndex: i
    };
}

/**
 * Translates a Python 3 `re` pattern into a JS `/u`-compatible RegExp source in strict O(N) time:
 * - Preserves Python 3 Unicode semantics by default (`\w`, `\W`, `\d`, `\D` inside and outside
 *   positive/negated character classes) and respects explicit ASCII mode (`re.ASCII`/`re.A`,
 *   leading `(?a)`, and scoped `(?a:...)` / `(?u:...)` / `(?-a:...)`).
 * - Normalizes Python identity escapes of non-syntax ASCII punctuation so JS `/u` does not reject
 *   valid Python patterns.
 * - Converts `(?P<name>...)` into uniquely named JS capture groups `(?<__gN>...)` mapped back to
 *   `name` in `groupNameMap`, and converts `(?P=name)` into `\k<__gN>`.
 * - Returns explicit `{ ok: false, uncertain: true }` whenever a Python regex construct or flag
 *   cannot be translated faithfully (e.g. `re.VERBOSE`, `re.LOCALE`, `[^\W_]`, Unicode `\b`/`\B`,
 *   scoped `(?i:...)`, atomic/conditional groups) so callers mark resolution `uncertain` instead
 *   of producing false `undefined` diagnostics.
 */
function translatePythonRegexToJs(rawPattern: string, initialFlags: string): TranslatedPythonRegex {
    let pattern = rawPattern;
    let jsFlags = '';
    if (initialFlags.includes('i')) {
        jsFlags += 'i';
    }
    if (initialFlags.includes('m')) {
        jsFlags += 'm';
    }
    if (initialFlags.includes('s')) {
        jsFlags += 's';
    }
    let globalAsciiMode = initialFlags.includes('a');
    let globalUnicodeMode = initialFlags.includes('u');

    if (globalAsciiMode && globalUnicodeMode) {
        return {
            ok: false,
            namedGroups: [],
            groupNameMap: Object.freeze({}),
            error: 'ASCII and UNICODE regex flags are mutually exclusive.'
        };
    }

    // Parse leading global inline flags such as `(?i)`, `(?a)`, `(?im)`
    const leadingGlobalFlags = /^\(\?([a-zA-Z]+)\)/.exec(pattern);
    if (leadingGlobalFlags) {
        const pyFlags = leadingGlobalFlags[1];
        for (const c of pyFlags) {
            if (c === 'i') {
                if (!jsFlags.includes('i')) {
                    jsFlags += 'i';
                }
            } else if (c === 'm') {
                if (!jsFlags.includes('m')) {
                    jsFlags += 'm';
                }
            } else if (c === 's') {
                if (!jsFlags.includes('s')) {
                    jsFlags += 's';
                }
            } else if (c === 'a') {
                globalAsciiMode = true;
            } else if (c === 'u') {
                globalUnicodeMode = true;
            } else if (c === 'x' || c === 'L') {
                return {
                    ok: false,
                    uncertain: true,
                    namedGroups: [],
                    groupNameMap: Object.freeze({}),
                    error: `Python regex inline flag '(?${c})' cannot be evaluated faithfully statically.`
                };
            } else {
                return {
                    ok: false,
                    uncertain: true,
                    namedGroups: [],
                    groupNameMap: Object.freeze({}),
                    error: `Unsupported Python regex inline flag '(?${pyFlags})'.`
                };
            }
        }
        if (globalAsciiMode && globalUnicodeMode) {
            return {
                ok: false,
                namedGroups: [],
                groupNameMap: Object.freeze({}),
                error: 'ASCII and UNICODE regex flags are mutually exclusive.'
            };
        }
        pattern = pattern.slice(leadingGlobalFlags[0].length);
    }

    if (!jsFlags.includes('u')) {
        jsFlags += 'u';
    }

    let out = '';
    let groupCounter = 0;
    const namedGroups: string[] = [];
    const groupNameMap: Record<string, string> = Object.create(null);
    const pythonToJsGroup = new Map<string, string>();
    const groupStack: Array<{ readonly asciiMode: boolean }> = [];

    const currentAsciiMode = (): boolean =>
        groupStack.length > 0 ? groupStack[groupStack.length - 1].asciiMode : globalAsciiMode;

    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        const asciiMode = currentAsciiMode();

        if (ch === '\\') {
            if (i + 1 >= pattern.length) {
                return {
                    ok: false,
                    namedGroups: [],
                    groupNameMap: Object.freeze({}),
                    error: `Trailing backslash in regex pattern: "${rawPattern}"`
                };
            }
            const next = pattern[i + 1];
            if (next === 'w') {
                out += asciiMode ? ASCII_WORD_CLASS : UNICODE_WORD_CLASS;
                i++;
                continue;
            }
            if (next === 'W') {
                out += asciiMode ? ASCII_NON_WORD_CLASS : UNICODE_NON_WORD_CLASS;
                i++;
                continue;
            }
            if (next === 'd') {
                out += asciiMode ? ASCII_DIGIT_CLASS : '\\p{Nd}';
                i++;
                continue;
            }
            if (next === 'D') {
                out += asciiMode ? ASCII_NON_DIGIT_CLASS : '\\P{Nd}';
                i++;
                continue;
            }
            if (next === 's') {
                out += asciiMode ? ASCII_SPACE_CLASS : '\\s';
                i++;
                continue;
            }
            if (next === 'S') {
                out += asciiMode ? ASCII_NON_SPACE_CLASS : '\\S';
                i++;
                continue;
            }
            if (next === 'b' || next === 'B') {
                if (!asciiMode) {
                    return {
                        ok: false,
                        uncertain: true,
                        namedGroups: [],
                        groupNameMap: Object.freeze({}),
                        error: `Python Unicode word boundary '\\${next}' differs from JavaScript ASCII '\\${next}' and cannot be translated faithfully.`
                    };
                }
                out += `\\${next}`;
                i++;
                continue;
            }
            if (next === 'A') {
                if (jsFlags.includes('m')) {
                    return {
                        ok: false,
                        uncertain: true,
                        namedGroups: [],
                        groupNameMap: Object.freeze({}),
                        error: "Python '\\A' combined with MULTILINE flag differs from JavaScript '^'."
                    };
                }
                out += '^';
                i++;
                continue;
            }
            if (next === 'Z') {
                if (jsFlags.includes('m')) {
                    return {
                        ok: false,
                        uncertain: true,
                        namedGroups: [],
                        groupNameMap: Object.freeze({}),
                        error: "Python '\\Z' combined with MULTILINE flag differs from JavaScript '$'."
                    };
                }
                out += '$';
                i++;
                continue;
            }
            if (next === 'a') {
                out += '\\x07';
                i++;
                continue;
            }
            if (next === 't' || next === 'n' || next === 'r' || next === 'f' || next === 'v') {
                out += `\\${next}`;
                i++;
                continue;
            }
            if (next === '0') {
                if (i + 2 < pattern.length && isAsciiDigit(pattern[i + 2])) {
                    return {
                        ok: false,
                        uncertain: true,
                        namedGroups: [],
                        groupNameMap: Object.freeze({}),
                        error: 'Octal escape in Python regex cannot be translated faithfully.'
                    };
                }
                out += '\\0';
                i++;
                continue;
            }
            if (next >= '1' && next <= '9') {
                let end = i + 2;
                while (end < pattern.length && isAsciiDigit(pattern[end])) {
                    end++;
                }
                const digits = pattern.slice(i + 1, end);
                if (digits.length >= 3) {
                    return {
                        ok: false,
                        uncertain: true,
                        namedGroups: [],
                        groupNameMap: Object.freeze({}),
                        error: `Python octal escape '\\${digits}' cannot be translated faithfully.`
                    };
                }
                out += `\\${digits}`;
                i = end - 1;
                continue;
            }
            if (next === 'x') {
                const hex = pattern.slice(i + 2, i + 4);
                if (!/^[0-9a-fA-F]{2}$/.test(hex)) {
                    return {
                        ok: false,
                        namedGroups: [],
                        groupNameMap: Object.freeze({}),
                        error: `Invalid \\x escape in regex pattern: "${rawPattern}"`
                    };
                }
                out += `\\x${hex}`;
                i += 3;
                continue;
            }
            if (next === 'u') {
                const hex = pattern.slice(i + 2, i + 6);
                if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
                    return {
                        ok: false,
                        namedGroups: [],
                        groupNameMap: Object.freeze({}),
                        error: `Invalid \\u escape in regex pattern: "${rawPattern}"`
                    };
                }
                out += `\\u${hex}`;
                i += 5;
                continue;
            }
            if (next === 'U') {
                const hex = pattern.slice(i + 2, i + 10);
                if (!/^[0-9a-fA-F]{8}$/.test(hex)) {
                    return {
                        ok: false,
                        namedGroups: [],
                        groupNameMap: Object.freeze({}),
                        error: `Invalid \\U escape in regex pattern: "${rawPattern}"`
                    };
                }
                const cpVal = parseInt(hex, 16);
                if (cpVal > 0x10ffff) {
                    return {
                        ok: false,
                        namedGroups: [],
                        groupNameMap: Object.freeze({}),
                        error: `Out-of-range \\U escape in regex pattern: "${rawPattern}"`
                    };
                }
                out += `\\u{${cpVal.toString(16)}}`;
                i += 9;
                continue;
            }
            if (next === 'N') {
                return {
                    ok: false,
                    uncertain: true,
                    namedGroups: [],
                    groupNameMap: Object.freeze({}),
                    error: "Python named Unicode escape '\\N{...}' cannot be translated faithfully."
                };
            }
            if (JS_UNICODE_SYNTAX_ESCAPES.has(next)) {
                out += `\\${next}`;
                i++;
                continue;
            }
            if (isAsciiPunctuation(next)) {
                // Identity escape of non-syntax punctuation (valid in Python, SyntaxError under JS `/u`)
                out += next;
                i++;
                continue;
            }
            if (isAsciiLetter(next)) {
                return {
                    ok: false,
                    uncertain: true,
                    namedGroups: [],
                    groupNameMap: Object.freeze({}),
                    error: `Unsupported Python regex escape '\\${next}'.`
                };
            }
            out += next;
            i++;
            continue;
        }

        if (ch === '[') {
            const cls = translatePythonCharClass(pattern, i, asciiMode);
            if (!cls.ok || cls.replacement === undefined) {
                return {
                    ok: false,
                    ...(cls.uncertain ? { uncertain: true } : {}),
                    namedGroups: [],
                    groupNameMap: Object.freeze({}),
                    error: cls.error ?? `Invalid character class in regex pattern: "${rawPattern}"`
                };
            }
            out += cls.replacement;
            i = cls.nextIndex;
            continue;
        }

        if (ch === '(') {
            // Python inline comment `(?#...)`
            if (pattern.startsWith('(?#', i)) {
                const closeParen = pattern.indexOf(')', i + 3);
                if (closeParen === -1) {
                    return {
                        ok: false,
                        namedGroups: [],
                        groupNameMap: Object.freeze({}),
                        error: `Unclosed inline comment '(?#' in regex pattern: "${rawPattern}"`
                    };
                }
                i = closeParen;
                continue;
            }

            if (pattern.startsWith('(?P<', i)) {
                const closeAngle = pattern.indexOf('>', i + 4);
                if (closeAngle === -1) {
                    return {
                        ok: false,
                        namedGroups: [],
                        groupNameMap: Object.freeze({}),
                        error: `Unclosed named capture group '(?P<' in regex pattern: "${rawPattern}"`
                    };
                }
                const pyName = pattern.slice(i + 4, closeAngle);
                if (!pyName || !isIdentStart(pyName[0])) {
                    return {
                        ok: false,
                        namedGroups: [],
                        groupNameMap: Object.freeze({}),
                        error: `Invalid named capture group '${pyName}' in regex pattern.`
                    };
                }
                for (let k = 1; k < pyName.length; k++) {
                    if (!isIdentPart(pyName[k])) {
                        return {
                            ok: false,
                            namedGroups: [],
                            groupNameMap: Object.freeze({}),
                            error: `Invalid named capture group '${pyName}' in regex pattern.`
                        };
                    }
                }
                if (pythonToJsGroup.has(pyName)) {
                    return {
                        ok: false,
                        namedGroups: [],
                        groupNameMap: Object.freeze({}),
                        error: `Redefinition of group name '${pyName}' in regex pattern.`
                    };
                }
                const jsName = `__g${groupCounter++}`;
                pythonToJsGroup.set(pyName, jsName);
                groupNameMap[jsName] = pyName;
                namedGroups.push(pyName);
                groupStack.push({ asciiMode });
                out += `(?<${jsName}>`;
                i = closeAngle;
                continue;
            }

            if (pattern.startsWith('(?P=', i)) {
                const closeParen = pattern.indexOf(')', i + 4);
                if (closeParen === -1) {
                    return {
                        ok: false,
                        namedGroups: [],
                        groupNameMap: Object.freeze({}),
                        error: `Unclosed named backreference '(?P=' in regex pattern: "${rawPattern}"`
                    };
                }
                const pyName = pattern.slice(i + 4, closeParen);
                const jsName = pythonToJsGroup.get(pyName);
                if (!jsName) {
                    return {
                        ok: false,
                        namedGroups: [],
                        groupNameMap: Object.freeze({}),
                        error: `Unknown group name '${pyName}' referenced by '(?P=${pyName})'.`
                    };
                }
                out += `\\k<${jsName}>`;
                i = closeParen;
                continue;
            }

            // Atomic `(?>...)` or conditional `(?(...)...)` Python groups
            if (pattern.startsWith('(?>', i) || pattern.startsWith('(?(', i)) {
                return {
                    ok: false,
                    uncertain: true,
                    namedGroups: [],
                    groupNameMap: Object.freeze({}),
                    error: 'Python atomic or conditional regex group cannot be translated faithfully.'
                };
            }

            // Scoped inline flags `(?a:...)`, `(?u:...)`, `(?-a:...)`, or unsupported `(?i:...)`
            const scopedFlagMatch = /^\(\?([a-zA-Z]*)(?:-([a-zA-Z]+))?:/.exec(pattern.slice(i));
            if (scopedFlagMatch && (scopedFlagMatch[1].length > 0 || (scopedFlagMatch[2]?.length ?? 0) > 0)) {
                const addFlags = scopedFlagMatch[1];
                const removeFlags = scopedFlagMatch[2] ?? '';
                const allScoped = addFlags + removeFlags;
                for (const c of allScoped) {
                    if (c !== 'a' && c !== 'u') {
                        return {
                            ok: false,
                            uncertain: true,
                            namedGroups: [],
                            groupNameMap: Object.freeze({}),
                            error: `Scoped Python regex flag '${scopedFlagMatch[0]}' cannot be translated faithfully.`
                        };
                    }
                }
                if (addFlags.includes('a') && addFlags.includes('u')) {
                    return {
                        ok: false,
                        namedGroups: [],
                        groupNameMap: Object.freeze({}),
                        error: 'ASCII and UNICODE regex flags are mutually exclusive.'
                    };
                }
                let nextAscii = asciiMode;
                if (addFlags.includes('a')) {
                    nextAscii = true;
                } else if (addFlags.includes('u') || removeFlags.includes('a')) {
                    nextAscii = false;
                }
                groupStack.push({ asciiMode: nextAscii });
                out += '(?:';
                i += scopedFlagMatch[0].length - 1;
                continue;
            }

            // Mid-pattern global inline flags like `foo(?i)bar`
            const midGlobalFlagMatch = /^\(\?([a-zA-Z]+)\)/.exec(pattern.slice(i));
            if (midGlobalFlagMatch) {
                return {
                    ok: false,
                    uncertain: true,
                    namedGroups: [],
                    groupNameMap: Object.freeze({}),
                    error: `Mid-pattern Python inline flag '${midGlobalFlagMatch[0]}' cannot be translated faithfully.`
                };
            }

            // Standard groups: `(?:`, `(?=`, `(?!`, `(?<=`, `(?<!`, or capturing `(`
            groupStack.push({ asciiMode });
            out += ch;
            continue;
        }

        if (ch === ')') {
            if (groupStack.length > 0) {
                groupStack.pop();
            }
            out += ch;
            continue;
        }

        out += ch;
    }

    return {
        ok: true,
        source: out,
        flags: jsFlags,
        namedGroups: Object.freeze(namedGroups),
        groupNameMap: Object.freeze({ ...groupNameMap })
    };
}

// ---------------------------------------------------------------------------
// 5. Pattern compiler (`literal`, `parse`, `cfparse`, `re`, `custom`, `dynamic`)
// ---------------------------------------------------------------------------

/**
 * Compiles a statically extracted `PytestBddStepDecorator` into a bounded matcher
 * preserving exact `pytest-bdd` parser semantics.
 */
export function compilePytestBddStepPattern(
    decorator: PytestBddStepDecorator,
    options?: PytestBddCompileOptions
): PytestBddCompiledStepPattern {
    const converters = classifyPytestBddConverters(decorator);

    // 1. Custom parser -> explicitly uncertain (never definitive undefined)
    if (decorator.evaluationStatus === 'custom_parser' || decorator.parserKind === 'custom') {
        const label = decorator.customParserName ? `'${decorator.customParserName}'` : 'custom';
        return Object.freeze({
            ok: false,
            status: 'uncertain',
            reason: 'custom_parser',
            error: `Custom pytest-bdd parser ${label} cannot be evaluated statically without executing user code.`,
            decorator,
            parserKind: 'custom',
            caseSensitive: true,
            unboundedWildcardCount: 0,
            requiredLiterals: Object.freeze([]),
            parameters: Object.freeze([]),
            groupNameMap: Object.freeze({}),
            resolvedExtraTypes: Object.freeze([]),
            opaqueExtraTypes: Object.freeze([]),
            converters,
            canMatchUnknownSteps: true
        });
    }

    // 2. Dynamic step pattern -> explicitly uncertain (never definitive undefined)
    if (decorator.evaluationStatus === 'dynamic' || decorator.parserKind === 'unknown') {
        return Object.freeze({
            ok: false,
            status: 'uncertain',
            reason: 'dynamic_expression',
            error: `Dynamic pytest-bdd step expression (${decorator.dynamicReason ?? 'dynamic_expression'}) cannot be evaluated statically.`,
            decorator,
            parserKind: decorator.parserKind,
            caseSensitive: true,
            unboundedWildcardCount: 0,
            requiredLiterals: Object.freeze([]),
            parameters: Object.freeze([]),
            groupNameMap: Object.freeze({}),
            resolvedExtraTypes: Object.freeze([]),
            opaqueExtraTypes: Object.freeze([]),
            converters,
            canMatchUnknownSteps: true
        });
    }

    // 3. Default literal / `parsers.string`: exact case-sensitive string equality, zero regex
    if (decorator.parserKind === 'literal') {
        return Object.freeze({
            ok: true,
            status: 'compiled',
            decorator,
            parserKind: 'literal',
            caseSensitive: true,
            literalText: decorator.pattern,
            unboundedWildcardCount: 0,
            requiredLiterals: Object.freeze(decorator.pattern ? [decorator.pattern] : []),
            parameters: Object.freeze([]),
            groupNameMap: Object.freeze({}),
            resolvedExtraTypes: Object.freeze([]),
            opaqueExtraTypes: Object.freeze([]),
            converters,
            canMatchUnknownSteps: false
        });
    }

    // 4. `parsers.re`: Python `re.fullmatch` semantics + strict ReDoS validation
    if (decorator.parserKind === 're') {
        if (decorator.hasUnsupportedReFlags) {
            return Object.freeze({
                ok: false,
                status: 'uncertain',
                reason: 'unsupported_regex_feature',
                error: `Unsupported or dynamic Python regex flags (${decorator.rawReFlags ?? 'flags'}) cannot be evaluated faithfully statically.`,
                decorator,
                parserKind: 're',
                caseSensitive: !(decorator.reFlags ?? '').includes('i'),
                unboundedWildcardCount: 0,
                requiredLiterals: Object.freeze([]),
                parameters: Object.freeze([]),
                groupNameMap: Object.freeze({}),
                resolvedExtraTypes: Object.freeze([]),
                opaqueExtraTypes: Object.freeze([]),
                converters,
                canMatchUnknownSteps: true
            });
        }

        const translated = translatePythonRegexToJs(decorator.pattern, decorator.reFlags ?? '');
        if (!translated.ok || translated.source === undefined) {
            if (translated.uncertain) {
                return Object.freeze({
                    ok: false,
                    status: 'uncertain',
                    reason: 'unsupported_regex_feature',
                    error:
                        translated.error ??
                        'Python regular expression feature cannot be translated faithfully to JavaScript RegExp.',
                    decorator,
                    parserKind: 're',
                    caseSensitive: !(decorator.reFlags ?? '').includes('i'),
                    unboundedWildcardCount: 0,
                    requiredLiterals: Object.freeze([]),
                    parameters: Object.freeze([]),
                    groupNameMap: Object.freeze({}),
                    resolvedExtraTypes: Object.freeze([]),
                    opaqueExtraTypes: Object.freeze([]),
                    converters,
                    canMatchUnknownSteps: true
                });
            }
            return Object.freeze({
                ok: false,
                status: 'invalid',
                reason: 'invalid_syntax',
                error: translated.error ?? 'Invalid Python regular expression syntax.',
                decorator,
                parserKind: 're',
                caseSensitive: !(decorator.reFlags ?? '').includes('i'),
                unboundedWildcardCount: 0,
                requiredLiterals: Object.freeze([]),
                parameters: Object.freeze([]),
                groupNameMap: Object.freeze({}),
                resolvedExtraTypes: Object.freeze([]),
                opaqueExtraTypes: Object.freeze([]),
                converters,
                canMatchUnknownSteps: false
            });
        }

        const safe = compileSafeRegex(translated.source, {
            flags: translated.flags ?? '',
            anchorFullMatch: true,
            strictWildcards: true
        });
        if (!safe.ok || !safe.regex) {
            return Object.freeze({
                ok: false,
                status: 'invalid',
                reason: safe.issue?.code === 'syntax_error' ? 'invalid_syntax' : 'unsafe_regex',
                error: safe.issue?.message ?? 'Regex pattern rejected by safety analyzer.',
                decorator,
                parserKind: 're',
                caseSensitive: !(translated.flags ?? '').includes('i'),
                regexSource: translated.source,
                flags: translated.flags ?? '',
                ...(safe.issue ? { regexSafetyIssue: safe.issue } : {}),
                unboundedWildcardCount: safe.unboundedWildcardCount,
                requiredLiterals: Object.freeze(safe.requiredLiterals),
                parameters: Object.freeze(translated.namedGroups.map(name => ({ name }))),
                groupNameMap: translated.groupNameMap,
                resolvedExtraTypes: Object.freeze([]),
                opaqueExtraTypes: Object.freeze([]),
                converters,
                canMatchUnknownSteps: false
            });
        }

        return Object.freeze({
            ok: true,
            status: 'compiled',
            decorator,
            parserKind: 're',
            caseSensitive: !(translated.flags ?? '').includes('i'),
            regex: safe.regex,
            regexSource: translated.source,
            flags: translated.flags ?? '',
            unboundedWildcardCount: safe.unboundedWildcardCount,
            requiredLiterals: Object.freeze(safe.requiredLiterals),
            parameters: Object.freeze(translated.namedGroups.map(name => ({ name }))),
            groupNameMap: translated.groupNameMap,
            resolvedExtraTypes: Object.freeze([]),
            opaqueExtraTypes: Object.freeze([]),
            converters,
            canMatchUnknownSteps: false
        });
    }

    // 5. `parsers.parse` and `parsers.cfparse`
    const mode: 'parse' | 'cfparse' = decorator.parserKind === 'cfparse' ? 'cfparse' : 'parse';
    const caseSensitive = decorator.caseSensitive === true;
    const flags = caseSensitive ? 'u' : 'iu';
    const tokenized = tokenizePytestBddParsePattern(decorator.pattern, mode);

    if (!tokenized.ok) {
        return Object.freeze({
            ok: false,
            status: 'invalid',
            reason: 'invalid_syntax',
            error: tokenized.error,
            decorator,
            parserKind: mode,
            caseSensitive,
            unboundedWildcardCount: 0,
            requiredLiterals: Object.freeze([]),
            parameters: Object.freeze([]),
            groupNameMap: Object.freeze({}),
            resolvedExtraTypes: Object.freeze([]),
            opaqueExtraTypes: Object.freeze([]),
            converters,
            canMatchUnknownSteps: false
        });
    }

    const extraTypes = resolveDecoratorExtraTypes(decorator, options);
    const allowOutline = options?.allowOutlinePlaceholders === true;
    const parts: string[] = [];
    const parameters: StepParameterInfo[] = [];
    const groupNameMap: Record<string, string> = Object.create(null);
    const resolvedExtraTypes: string[] = [];
    const opaqueExtraTypes: string[] = [];
    let groupCounter = 0;

    for (const token of tokenized.tokens) {
        if (token.kind === 'literal') {
            parts.push(escapeRegexLiteral(token.text));
            continue;
        }

        const parsedSpec = parsePytestParseFormatSpec(token.typeSpec);
        const baseSpec = parsedSpec.type;
        let widthNum: number | undefined;
        if (parsedSpec.width !== undefined) {
            const wVal = parseInt(parsedSpec.width, 10);
            if (!Number.isFinite(wVal) || wVal < 1 || wVal > SAFE_REGEX_LIMITS.maxFiniteQuantifierBound) {
                return Object.freeze({
                    ok: false,
                    status: 'uncertain',
                    reason: 'unsupported_parse_format',
                    error: `Format width '${parsedSpec.width}' in '{${token.name}:${token.typeSpec}}' exceeds static safety bounds.`,
                    decorator,
                    parserKind: mode,
                    caseSensitive,
                    unboundedWildcardCount: 0,
                    requiredLiterals: Object.freeze([]),
                    parameters: Object.freeze(parameters),
                    groupNameMap: Object.freeze({ ...groupNameMap }),
                    resolvedExtraTypes: Object.freeze(resolvedExtraTypes),
                    opaqueExtraTypes: Object.freeze(opaqueExtraTypes),
                    converters,
                    canMatchUnknownSteps: true
                });
            }
            widthNum = wVal;
        }

        let atom: string;
        let isWildcard = false;

        if (baseSpec === '') {
            if (parsedSpec.precision !== undefined && parsedSpec.precision !== '') {
                const pVal = parseInt(parsedSpec.precision, 10);
                if (!Number.isFinite(pVal) || pVal < 1 || pVal > SAFE_REGEX_LIMITS.maxFiniteQuantifierBound) {
                    return Object.freeze({
                        ok: false,
                        status: 'uncertain',
                        reason: 'unsupported_parse_format',
                        error: `Format precision '.${parsedSpec.precision}' in '{${token.name}:${token.typeSpec}}' exceeds static safety bounds.`,
                        decorator,
                        parserKind: mode,
                        caseSensitive,
                        unboundedWildcardCount: 0,
                        requiredLiterals: Object.freeze([]),
                        parameters: Object.freeze(parameters),
                        groupNameMap: Object.freeze({ ...groupNameMap }),
                        resolvedExtraTypes: Object.freeze(resolvedExtraTypes),
                        opaqueExtraTypes: Object.freeze(opaqueExtraTypes),
                        converters,
                        canMatchUnknownSteps: true
                    });
                }
                const minLen = widthNum !== undefined ? widthNum : 1;
                if (minLen > pVal) {
                    return Object.freeze({
                        ok: false,
                        status: 'uncertain',
                        reason: 'unsupported_parse_format',
                        error: `Format width/precision '${parsedSpec.width ?? ''}.${parsedSpec.precision}' cannot be evaluated statically.`,
                        decorator,
                        parserKind: mode,
                        caseSensitive,
                        unboundedWildcardCount: 0,
                        requiredLiterals: Object.freeze([]),
                        parameters: Object.freeze(parameters),
                        groupNameMap: Object.freeze({ ...groupNameMap }),
                        resolvedExtraTypes: Object.freeze(resolvedExtraTypes),
                        opaqueExtraTypes: Object.freeze(opaqueExtraTypes),
                        converters,
                        canMatchUnknownSteps: true
                    });
                }
                atom = `.{${minLen},${pVal}}?`;
            } else if (widthNum !== undefined) {
                atom = `.{${widthNum},}?`;
                isWildcard = true;
            } else {
                atom = token.cardinality === '+' || token.cardinality === '*' ? '[^,]+?' : '.+?';
                isWildcard = true;
            }
        } else if (extraTypes.has(baseSpec)) {
            // Explicit `extra_types` takes precedence over built-ins, matching `parse.compile`
            const customDef = extraTypes.get(baseSpec)!;
            if (customDef.unsafe) {
                return Object.freeze({
                    ok: false,
                    status: 'invalid',
                    reason: 'unsafe_extra_type',
                    error: customDef.error ?? `Extra type '${baseSpec}' has an unsafe or dynamic pattern.`,
                    decorator,
                    parserKind: mode,
                    caseSensitive,
                    unboundedWildcardCount: 0,
                    requiredLiterals: Object.freeze([]),
                    parameters: Object.freeze(parameters),
                    groupNameMap: Object.freeze({ ...groupNameMap }),
                    resolvedExtraTypes: Object.freeze(resolvedExtraTypes),
                    opaqueExtraTypes: Object.freeze(opaqueExtraTypes),
                    converters,
                    canMatchUnknownSteps: false
                });
            }
            if (customDef.pattern) {
                const translatedCustom = translatePythonRegexToJs(customDef.pattern, '');
                if (!translatedCustom.ok || !translatedCustom.source) {
                    if (translatedCustom.uncertain) {
                        return Object.freeze({
                            ok: false,
                            status: 'uncertain',
                            reason: 'unsupported_regex_feature',
                            error: `Extra type '${baseSpec}' uses a Python regex feature that cannot be evaluated faithfully statically: ${translatedCustom.error ?? 'unsupported'}`,
                            decorator,
                            parserKind: mode,
                            caseSensitive,
                            unboundedWildcardCount: 0,
                            requiredLiterals: Object.freeze([]),
                            parameters: Object.freeze(parameters),
                            groupNameMap: Object.freeze({ ...groupNameMap }),
                            resolvedExtraTypes: Object.freeze(resolvedExtraTypes),
                            opaqueExtraTypes: Object.freeze(opaqueExtraTypes),
                            converters,
                            canMatchUnknownSteps: true
                        });
                    }
                    return Object.freeze({
                        ok: false,
                        status: 'invalid',
                        reason: 'unsafe_extra_type',
                        error: `Extra type '${baseSpec}' has invalid regex syntax: ${translatedCustom.error ?? 'invalid'}`,
                        decorator,
                        parserKind: mode,
                        caseSensitive,
                        unboundedWildcardCount: 0,
                        requiredLiterals: Object.freeze([]),
                        parameters: Object.freeze(parameters),
                        groupNameMap: Object.freeze({ ...groupNameMap }),
                        resolvedExtraTypes: Object.freeze(resolvedExtraTypes),
                        opaqueExtraTypes: Object.freeze(opaqueExtraTypes),
                        converters,
                        canMatchUnknownSteps: false
                    });
                }
                // Strip internal capture group names inside extra_type patterns so they don't leak into step args
                const strippedCustom = translatedCustom.source.replace(/\(\?<__g\d+>/g, '(?:');
                const customSafety = compileSafeRegex(strippedCustom, {
                    flags,
                    anchorFullMatch: false,
                    strictWildcards: true
                });
                if (!customSafety.ok) {
                    return Object.freeze({
                        ok: false,
                        status: 'invalid',
                        reason: 'unsafe_extra_type',
                        error: `Extra type '${baseSpec}' pattern rejected by safety analyzer (${customSafety.issue?.code ?? 'unsafe'}): ${customSafety.issue?.message ?? 'rejected'}`,
                        decorator,
                        parserKind: mode,
                        caseSensitive,
                        ...(customSafety.issue ? { regexSafetyIssue: customSafety.issue } : {}),
                        unboundedWildcardCount: 0,
                        requiredLiterals: Object.freeze([]),
                        parameters: Object.freeze(parameters),
                        groupNameMap: Object.freeze({ ...groupNameMap }),
                        resolvedExtraTypes: Object.freeze(resolvedExtraTypes),
                        opaqueExtraTypes: Object.freeze(opaqueExtraTypes),
                        converters,
                        canMatchUnknownSteps: false
                    });
                }
                atom = NUMERIC_PYTEST_PARSE_TYPES.has(baseSpec)
                    ? `(?:${applyParseNumericSignAndEqFill(`(?:${strippedCustom})`, parsedSpec)})`
                    : `(?:${strippedCustom})`;
                if (!resolvedExtraTypes.includes(baseSpec)) {
                    resolvedExtraTypes.push(baseSpec);
                }
            } else {
                atom = token.cardinality === '+' || token.cardinality === '*' ? '[^,]+?' : '.+?';
                isWildcard = true;
                if (!opaqueExtraTypes.includes(baseSpec)) {
                    opaqueExtraTypes.push(baseSpec);
                }
            }
        } else if (NUMERIC_PYTEST_PARSE_TYPES.has(baseSpec)) {
            atom = buildPytestParseNumericAtom(parsedSpec, widthNum);
        } else if (Object.prototype.hasOwnProperty.call(BUILTIN_PYTEST_PARSE_NON_NUMERIC_SPECS, baseSpec)) {
            if ((token.cardinality === '+' || token.cardinality === '*') && baseSpec === 'S') {
                atom = '[^\\s,]+';
            } else {
                atom = BUILTIN_PYTEST_PARSE_NON_NUMERIC_SPECS[baseSpec];
            }
        } else if (
            UNMODELED_PYTEST_PARSE_DATETIME_TYPES.has(baseSpec) ||
            (baseSpec.length > 1 && STRFTIME_DIRECTIVE_RE.test(baseSpec)) ||
            baseSpec.startsWith('#')
        ) {
            return Object.freeze({
                ok: false,
                status: 'uncertain',
                reason: 'unsupported_parse_format',
                error: `Format specification '${token.typeSpec}' is unmodeled or uses an unsupported modifier and cannot be evaluated definitively.`,
                decorator,
                parserKind: mode,
                caseSensitive,
                unboundedWildcardCount: 0,
                requiredLiterals: Object.freeze([]),
                parameters: Object.freeze(parameters),
                groupNameMap: Object.freeze({ ...groupNameMap }),
                resolvedExtraTypes: Object.freeze(resolvedExtraTypes),
                opaqueExtraTypes: Object.freeze(opaqueExtraTypes),
                converters,
                canMatchUnknownSteps: true
            });
        } else {
            // Unregistered / external custom type spec: match permissively and record opacity
            atom = token.cardinality === '+' || token.cardinality === '*' ? '[^,]+?' : '.+?';
            isWildcard = true;
            if (!opaqueExtraTypes.includes(baseSpec)) {
                opaqueExtraTypes.push(baseSpec);
            }
        }

        const typedAtom = allowOutline && !isWildcard ? `(?:<[^<>,]+>|${atom})` : atom;

        let quantifiedAtom: string;
        if (token.cardinality === '?') {
            quantifiedAtom = isWildcard ? '.*?' : `(?:${typedAtom})?`;
        } else if (token.cardinality === '+') {
            quantifiedAtom = `(?:${typedAtom}(?:\\s*,\\s*${typedAtom})*)`;
        } else if (token.cardinality === '*') {
            quantifiedAtom = `(?:${typedAtom}(?:\\s*,\\s*${typedAtom})*)?`;
        } else {
            quantifiedAtom = typedAtom;
        }

        let fieldPattern: string;
        if (token.name) {
            const jsGroup = `__g${groupCounter++}`;
            groupNameMap[jsGroup] = token.name;
            fieldPattern = `(?<${jsGroup}>${quantifiedAtom})`;
            parameters.push({
                name: token.name,
                ...(token.typeSpec ? { typeHint: token.typeSpec } : {}),
                ...(token.cardinality === '?' || token.cardinality === '*' ? { optional: true } : {})
            });
        } else {
            fieldPattern = `(?:${quantifiedAtom})`;
        }

        // Apply `parse` outer alignment/width padding outside the capture group
        if (!token.cardinality) {
            const effectiveAlign = parsedSpec.align ?? (parsedSpec.width ? '>' : undefined);
            if (effectiveAlign === '<' || effectiveAlign === '>' || effectiveAlign === '^') {
                const padFill = escapeRegexLiteral(parsedSpec.fill ?? ' ');
                if (effectiveAlign === '<') {
                    fieldPattern = `${fieldPattern}${padFill}*`;
                } else if (effectiveAlign === '>') {
                    fieldPattern = `${padFill}*${fieldPattern}`;
                } else {
                    fieldPattern = `${padFill}*${fieldPattern}${padFill}*`;
                }
            }
        }

        parts.push(fieldPattern);
    }

    const regexSource = parts.join('');
    const safe = compileSafeRegex(regexSource, {
        flags,
        anchorFullMatch: true,
        strictWildcards: false
    });

    if (!safe.ok || !safe.regex) {
        return Object.freeze({
            ok: false,
            status: 'invalid',
            reason: safe.issue?.code === 'syntax_error' ? 'invalid_syntax' : 'unsafe_regex',
            error: safe.issue?.message ?? 'Compiled parse pattern rejected by safety analyzer.',
            decorator,
            parserKind: mode,
            caseSensitive,
            regexSource,
            flags,
            ...(safe.issue ? { regexSafetyIssue: safe.issue } : {}),
            unboundedWildcardCount: safe.unboundedWildcardCount,
            requiredLiterals: Object.freeze(safe.requiredLiterals),
            parameters: Object.freeze(parameters),
            groupNameMap: Object.freeze({ ...groupNameMap }),
            resolvedExtraTypes: Object.freeze(resolvedExtraTypes),
            opaqueExtraTypes: Object.freeze(opaqueExtraTypes),
            converters,
            canMatchUnknownSteps: false
        });
    }

    return Object.freeze({
        ok: true,
        status: 'compiled',
        decorator,
        parserKind: mode,
        caseSensitive,
        regex: safe.regex,
        regexSource,
        flags,
        unboundedWildcardCount: safe.unboundedWildcardCount,
        requiredLiterals: Object.freeze(safe.requiredLiterals),
        parameters: Object.freeze(parameters),
        groupNameMap: Object.freeze({ ...groupNameMap }),
        resolvedExtraTypes: Object.freeze(resolvedExtraTypes),
        opaqueExtraTypes: Object.freeze(opaqueExtraTypes),
        converters,
        canMatchUnknownSteps: false
    });
}

// ---------------------------------------------------------------------------
// 6. Bounded step matching & multi-definition resolution
// ---------------------------------------------------------------------------

export function isPytestBddKeywordCompatible(
    decoratorKeyword: PytestBddStepKeyword,
    stepKeyword: 'given' | 'when' | 'then'
): boolean {
    return decoratorKeyword === 'step' || decoratorKeyword === stepKeyword;
}

/**
 * Matches a single compiled `pytest-bdd` step pattern against `stepText` using
 * exact O(N) string equality for `literal` or bounded `safeRegexExec` for regex parsers.
 */
export function matchPytestBddStep(
    compiled: PytestBddCompiledStepPattern,
    stepText: string,
    execOptions?: SafeRegexExecOptions
): PytestBddStepMatchResult {
    const hasOpaqueExtraTypes = compiled.opaqueExtraTypes.length > 0;

    if (!compiled.ok) {
        return Object.freeze({
            matched: false,
            captures: Object.freeze({}),
            converterChecks: Object.freeze([]),
            timedOut: false,
            hasOpaqueExtraTypes
        });
    }

    if (compiled.parserKind === 'literal') {
        const matched = stepText === compiled.literalText;
        return Object.freeze({
            matched,
            captures: Object.freeze({}),
            converterChecks: Object.freeze([]),
            timedOut: false,
            hasOpaqueExtraTypes: false
        });
    }

    if (!compiled.regex) {
        return Object.freeze({
            matched: false,
            captures: Object.freeze({}),
            converterChecks: Object.freeze([]),
            timedOut: false,
            hasOpaqueExtraTypes
        });
    }

    const exec = safeRegexExec(compiled.regex, stepText, {
        timeoutMs: execOptions?.timeoutMs ?? SAFE_REGEX_LIMITS.defaultTimeoutMs,
        maxInputLength: execOptions?.maxInputLength ?? SAFE_REGEX_LIMITS.maxInputLength,
        requiredLiterals: compiled.requiredLiterals,
        caseInsensitive: !compiled.caseSensitive,
        unboundedWildcardCount: compiled.unboundedWildcardCount,
        forceIsolation: execOptions?.forceIsolation
    });

    if (!exec.matched || !exec.value) {
        return Object.freeze({
            matched: false,
            captures: Object.freeze({}),
            converterChecks: Object.freeze([]),
            timedOut: exec.timedOut,
            ...(exec.abortedReason ? { abortedReason: exec.abortedReason } : {}),
            hasOpaqueExtraTypes
        });
    }

    const captures: Record<string, string> = {};
    const rawGroups = exec.value.groups;
    if (rawGroups) {
        for (const [jsName, pyName] of Object.entries(compiled.groupNameMap)) {
            const val = rawGroups[jsName];
            if (val !== undefined) {
                captures[pyName] = val;
            }
        }
    }

    const frozenCaptures = Object.freeze(captures);
    const converterChecks = validateConverters(compiled.converters, frozenCaptures);

    return Object.freeze({
        matched: true,
        captures: frozenCaptures,
        converterChecks,
        timedOut: false,
        hasOpaqueExtraTypes
    });
}

/**
 * Resolves a Gherkin step (`given` | `when` | `then`, after resolving `And`/`But`/`*`)
 * against a set of compiled `pytest-bdd` step definitions:
 * - `'resolved'`: exactly one static definition matched.
 * - `'ambiguous'`: two or more static definitions matched.
 * - `'uncertain'`: zero static definitions matched, but at least one keyword-compatible
 *   definition uses a custom parser, dynamic expression, or was aborted due to safety bounds
 *   (must NOT produce a definitive `'undefined'` diagnostic).
 * - `'undefined'`: zero static definitions matched and zero uncertain candidates exist.
 */
export function resolvePytestBddStep(
    stepKeyword: 'given' | 'when' | 'then',
    stepText: string,
    compiledDefinitions: readonly PytestBddCompiledStepPattern[],
    execOptions?: SafeRegexExecOptions
): PytestBddStepResolution {
    const matches: PytestBddResolvedMatchEntry[] = [];
    const uncertainDefinitions: PytestBddCompiledStepPattern[] = [];
    const abortedDefinitions: Array<{
        readonly compiled: PytestBddCompiledStepPattern;
        readonly reason: 'runtime_timeout' | 'input_too_long';
    }> = [];
    const reasons: string[] = [];

    for (const compiled of compiledDefinitions) {
        if (!isPytestBddKeywordCompatible(compiled.decorator.type, stepKeyword)) {
            continue;
        }

        if (!compiled.ok) {
            if (compiled.canMatchUnknownSteps || compiled.status === 'uncertain' || compiled.status === 'invalid') {
                uncertainDefinitions.push(compiled);
                reasons.push(
                    compiled.error ??
                        `Step definition '${compiled.decorator.pattern}' uses an unsupported, unsafe, or unparseable matcher.`
                );
            }
            continue;
        }

        const result = matchPytestBddStep(compiled, stepText, execOptions);
        if (result.abortedReason) {
            abortedDefinitions.push(Object.freeze({ compiled, reason: result.abortedReason }));
            uncertainDefinitions.push(compiled);
            reasons.push(
                `Matching step against '${compiled.decorator.pattern}' aborted (${result.abortedReason}).`
            );
            continue;
        }

        if (result.matched) {
            matches.push(
                Object.freeze({
                    compiled,
                    captures: result.captures,
                    converterChecks: result.converterChecks,
                    hasOpaqueExtraTypes: result.hasOpaqueExtraTypes
                })
            );
        }
    }

    if (matches.length === 1) {
        return Object.freeze({
            status: 'resolved',
            matches: Object.freeze(matches),
            uncertainDefinitions: Object.freeze(uncertainDefinitions),
            abortedDefinitions: Object.freeze(abortedDefinitions),
            reasons: Object.freeze(reasons)
        });
    }

    if (matches.length > 1) {
        return Object.freeze({
            status: 'ambiguous',
            matches: Object.freeze(matches),
            uncertainDefinitions: Object.freeze(uncertainDefinitions),
            abortedDefinitions: Object.freeze(abortedDefinitions),
            reasons: Object.freeze([
                `Step '${stepText}' matched ${matches.length} pytest-bdd step definitions.`,
                ...reasons
            ])
        });
    }

    if (uncertainDefinitions.length > 0 || abortedDefinitions.length > 0) {
        return Object.freeze({
            status: 'uncertain',
            matches: Object.freeze([]),
            uncertainDefinitions: Object.freeze(uncertainDefinitions),
            abortedDefinitions: Object.freeze(abortedDefinitions),
            reasons: Object.freeze(reasons)
        });
    }

    return Object.freeze({
        status: 'undefined',
        matches: Object.freeze([]),
        uncertainDefinitions: Object.freeze([]),
        abortedDefinitions: Object.freeze([]),
        reasons: Object.freeze([])
    });
}
