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

const BUILTIN_PYTEST_PARSE_SPECS: Readonly<Record<string, string>> = {
    d: '[+-]?\\d+',
    n: '[+-]?\\d+',
    D: '\\D+',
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

const BUILTIN_PYTHON_CALLABLE_EXTRA_TYPES: Readonly<Record<string, string>> = {
    int: '[+-]?\\d+',
    float: '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[eE][+-]?\\d+)?',
    Decimal: '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)',
    'decimal.Decimal': '[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)',
    str: '.+?'
};

function stripParseSpecModifiers(typeSpec: string): string {
    let i = 0;
    while (i < typeSpec.length) {
        const ch = typeSpec[i];
        if (
            ch === '<' ||
            ch === '>' ||
            ch === '=' ||
            ch === '^' ||
            ch === '+' ||
            ch === '-' ||
            ch === ' ' ||
            ch === '0' ||
            ch === ',' ||
            ch === '_' ||
            ch === '.' ||
            (ch >= '1' && ch <= '9')
        ) {
            i++;
        } else {
            break;
        }
    }
    return typeSpec.slice(i);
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
    readonly source?: string;
    readonly flags?: string;
    readonly namedGroups: readonly string[];
    readonly groupNameMap: Readonly<Record<string, string>>;
    readonly error?: string;
}

/**
 * Translates a Python `re` pattern into a JS-compatible RegExp source in strict O(N) time:
 * - Extracts leading inline flags (`(?i)`, `(?m)`, `(?s)`, `(?a)`, `(?u)`).
 * - Converts `(?P<name>...)` into uniquely named JS capture groups `(?<__gN>...)` mapped
 *   back to `name` in `groupNameMap` (matching `re.Match.groupdict()`).
 * - Converts Python named backreferences `(?P=name)` into `\k<__gN>`.
 * - Ignores `(?P<...>)` inside character classes `[...]` and backslash escapes.
 */
function translatePythonRegexToJs(rawPattern: string, initialFlags: string): TranslatedPythonRegex {
    let pattern = rawPattern;
    let flags = initialFlags;

    // Strip leading Python inline flags like `(?i)`, `(?im)`
    if (pattern.startsWith('(?')) {
        let idx = 2;
        while (idx < pattern.length) {
            const c = pattern[idx];
            if (c === 'i' || c === 'm' || c === 's' || c === 'a' || c === 'u' || c === 'L') {
                idx++;
            } else {
                break;
            }
        }
        if (idx > 2 && idx < pattern.length && pattern[idx] === ')') {
            const pyFlags = pattern.slice(2, idx);
            if (pyFlags.includes('i') && !flags.includes('i')) {
                flags += 'i';
            }
            if (pyFlags.includes('m') && !flags.includes('m')) {
                flags += 'm';
            }
            if (pyFlags.includes('s') && !flags.includes('s')) {
                flags += 's';
            }
            pattern = pattern.slice(idx + 1);
        }
    }

    let out = '';
    let inCharClass = false;
    let groupCounter = 0;
    const namedGroups: string[] = [];
    const groupNameMap: Record<string, string> = Object.create(null);
    const pythonToJsGroup = new Map<string, string>();

    for (let i = 0; i < pattern.length; i++) {
        const ch = pattern[i];
        if (ch === '\\') {
            if (i + 1 < pattern.length) {
                const next = pattern[i + 1];
                // Python `\A` (start of string) and `\Z` (end of string)
                if (!inCharClass && next === 'A') {
                    out += '^';
                    i++;
                    continue;
                }
                if (!inCharClass && next === 'Z') {
                    out += '$';
                    i++;
                    continue;
                }
                out += ch + next;
                i++;
                continue;
            }
            out += ch;
            continue;
        }

        if (inCharClass) {
            if (ch === ']') {
                inCharClass = false;
            }
            out += ch;
            continue;
        }

        if (ch === '[') {
            inCharClass = true;
            out += ch;
            continue;
        }

        if (ch === '(' && pattern.startsWith('(?P<', i)) {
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
            out += `(?<${jsName}>`;
            i = closeAngle;
            continue;
        }

        if (ch === '(' && pattern.startsWith('(?P=', i)) {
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

        out += ch;
    }

    return {
        ok: true,
        source: out,
        flags,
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
        const translated = translatePythonRegexToJs(decorator.pattern, decorator.reFlags ?? '');
        if (!translated.ok || translated.source === undefined) {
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
    const flags = caseSensitive ? '' : 'i';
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

        const baseSpec = stripParseSpecModifiers(token.typeSpec);
        let atom: string;
        let isWildcard = false;

        if (baseSpec === '') {
            atom = token.cardinality === '+' || token.cardinality === '*' ? '[^,]+?' : '.+?';
            isWildcard = true;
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
                atom = `(?:${strippedCustom})`;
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
        } else if (Object.prototype.hasOwnProperty.call(BUILTIN_PYTEST_PARSE_SPECS, baseSpec)) {
            if ((token.cardinality === '+' || token.cardinality === '*') && baseSpec === 'S') {
                atom = '[^\\s,]+';
            } else {
                atom = BUILTIN_PYTEST_PARSE_SPECS[baseSpec];
            }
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

        if (token.name) {
            const jsGroup = `__g${groupCounter++}`;
            groupNameMap[jsGroup] = token.name;
            parts.push(`(?<${jsGroup}>${quantifiedAtom})`);
            parameters.push({
                name: token.name,
                ...(token.typeSpec ? { typeHint: token.typeSpec } : {}),
                ...(token.cardinality === '?' || token.cardinality === '*' ? { optional: true } : {})
            });
        } else {
            parts.push(`(?:${quantifiedAtom})`);
        }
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
