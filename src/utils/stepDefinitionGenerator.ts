import { parsePythonDecorators, detectActiveStepMatcher } from '../tokenizer';
import {
    BuiltinStepMatcherType,
    StepMatcherType,
    compileBehavePatternDetails,
    escapeRegexLiteral,
    unescapePythonStringLiteral
} from '../stepMatcher';
import { compileSafeRegex, safeRegexExec } from './safeRegex';

export type PythonStepKeyword = 'given' | 'when' | 'then' | 'step';

/**
 * Python 3 reserved keywords (`keyword.kwlist`) that cannot be used as function or parameter identifiers.
 */
export const PYTHON_RESERVED_KEYWORDS: ReadonlySet<string> = new Set<string>([
    'False', 'None', 'True',
    'and', 'as', 'assert', 'async', 'await',
    'break', 'class', 'continue', 'def', 'del',
    'elif', 'else', 'except', 'finally', 'for', 'from',
    'global', 'if', 'import', 'in', 'is', 'lambda',
    'nonlocal', 'not', 'or', 'pass', 'raise', 'return',
    'try', 'while', 'with', 'yield'
]);

const OUTLINE_PLACEHOLDER_TOKEN_RE = /^<([^<>\s][^<>]*)>/;
const EXACT_OUTLINE_PLACEHOLDER_RE = /^<([^<>\s][^<>]*)>$/;
const HAS_OUTLINE_PLACEHOLDER_RE = /<[^<>\s][^<>]*>/;
const STANDALONE_NUMBER_RE = /^\d+(?:\.\d+)?/;
const WORD_CHAR_RE = /[a-zA-Z0-9_]/;
const UNSAFE_RAW_CONTROL_RE = /[\x00-\x1F\x7F-\x9F\u2028\u2029]/;

export interface ExtractedStepTemplate {
    readonly pattern: string;
    readonly funcArgs: string[];
    readonly effectiveMatcher: BuiltinStepMatcherType;
}

export interface GeneratedStepDefinition {
    readonly pyKeyword: PythonStepKeyword;
    readonly matcherType: BuiltinStepMatcherType;
    readonly pattern: string;
    readonly patternLiteral: string;
    readonly errorLiteral: string;
    readonly funcName: string;
    readonly funcArgs: string[];
    readonly code: string;
}

export function normalizePythonStepKeyword(keyword: string): PythonStepKeyword {
    const normalized = keyword.toLowerCase().trim();
    if (normalized === 'given' || normalized === 'when' || normalized === 'then' || normalized === 'step') {
        return normalized;
    }
    return 'step';
}

function hasOddTrailingBackslashes(value: string): boolean {
    let count = 0;
    for (let idx = value.length - 1; idx >= 0 && value[idx] === '\\'; idx--) {
        count++;
    }
    return count % 2 === 1;
}

/**
 * Serializes arbitrary text to a safe Python string literal (e.g. u'Hello').
 */
export function serializeToPythonString(text: string): string {
    let escaped = text.replace(/\\/g, '\\\\');
    escaped = escaped.replace(/'/g, "\\'");
    escaped = escaped.replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
    escaped = escaped.replace(/[\x00-\x1F\x7F-\x9F]/g, char => '\\x' + ('00' + char.charCodeAt(0).toString(16)).slice(-2));
    escaped = escaped.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    return `u'${escaped}'`;
}

/**
 * Serializes a Behave `re` matcher pattern to a safe Python raw string literal when possible,
 * falling back to an escaped non-raw Python string literal if raw quotes cannot legally encode it.
 */
export function serializeToPythonRegexLiteral(pattern: string): string {
    if (!UNSAFE_RAW_CONTROL_RE.test(pattern) && !hasOddTrailingBackslashes(pattern)) {
        if (!pattern.includes("'")) {
            return `r'${pattern}'`;
        }
        if (!pattern.includes('"')) {
            return `r"${pattern}"`;
        }
    }
    return serializeToPythonString(pattern);
}

/**
 * Safely encodes arbitrary multiline text for placement inside a Python triple-single-quoted
 * string literal (`u'''...'''`), preventing backslash corruption or premature string termination.
 */
export function encodeTripleSingleQuotedBody(text: string): string {
    let encoded = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    encoded = encoded.replace(/\\/g, '\\\\');
    encoded = encoded.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g, char =>
        '\\x' + ('00' + char.charCodeAt(0).toString(16)).slice(-2)
    );
    encoded = encoded.replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
    encoded = encoded.replace(/'''/g, "\\'\\'\\'");
    encoded = encoded.replace(/'+$/, match => match.split('').map(ch => `\\${ch}`).join(''));
    return encoded;
}

/**
 * Generates a deterministic, syntactically valid Python function identifier.
 * Guards against empty results, leading digits, Unicode/punctuation, and Python reserved keywords.
 */
export function generateStepFunctionName(text: string): string {
    let name = text.replace(/[^a-zA-Z0-9]/g, '_');
    name = name.replace(/_+/g, '_');
    name = name.replace(/^_|_$/g, '');
    name = name.toLowerCase();

    if (!name || /^[0-9]/.test(name) || PYTHON_RESERVED_KEYWORDS.has(name)) {
        name = 'step_' + (name || 'impl');
    }
    return name;
}

/**
 * Normalizes a raw placeholder or parameter name into a valid, non-keyword, non-`context`,
 * non-colliding Python parameter identifier and registers it in `usedNames`.
 */
export function sanitizePythonParameterName(rawName: string, usedNames: Set<string>): string {
    let base = rawName.replace(/[^a-zA-Z0-9]/g, '_');
    base = base.replace(/_+/g, '_');
    base = base.replace(/^_|_$/g, '');
    base = base.toLowerCase();

    if (!base) {
        base = 'param';
    } else if (/^[0-9]/.test(base) || base === 'context' || PYTHON_RESERVED_KEYWORDS.has(base)) {
        base = `param_${base}`;
    }

    let candidate = base;
    let suffix = 2;
    while (usedNames.has(candidate)) {
        candidate = `${base}_${suffix}`;
        suffix++;
    }
    usedNames.add(candidate);
    return candidate;
}

/**
 * Resolves a unique Python function name that does not collide with existing `def <name>(`
 * declarations in `existingContent` or with `reservedNames` in the current batch.
 */
export function resolveUniquePythonFunctionName(
    baseName: string,
    existingContent: string,
    reservedNames?: ReadonlySet<string>
): string {
    let funcName = baseName;
    let suffix = 1;
    while (
        reservedNames?.has(funcName) ||
        new RegExp(`^\\s*(?:async\\s+)?def\\s+${escapeRegexLiteral(funcName)}\\s*\\(`, 'm').test(existingContent)
    ) {
        funcName = `${baseName}_${suffix}`;
        suffix++;
    }
    return funcName;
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

/**
 * Formats a Behave `use_step_matcher("re")` regex body so it is accepted by
 * Behave's `SimplifiedRegexMatcher` (which adds `^...$` boundaries itself and
 * rejects any pattern starting with `^` or ending with `$`, including a trailing
 * escaped `\$`). Preserves literal trailing `$` via `[$]`.
 */
export function formatBehaveRePattern(rawRegexBody: string): string {
    let result = rawRegexBody;
    if (result.startsWith('^')) {
        result = result.slice(1);
    }
    if (result.endsWith('$')) {
        const prefix = result.slice(0, -1);
        if (hasOddTrailingBackslashes(prefix)) {
            result = `${prefix.slice(0, -1)}[$]`;
        } else {
            result = prefix;
        }
    }
    return result;
}

/**
 * Formats a literal (non-parameterized) Gherkin step text into a valid Behave
 * decorator pattern for the target matcher (`parse`, `cfparse`, or `re`).
 */
export function buildLiteralBehaveStepPattern(
    stepText: string,
    matcherType: StepMatcherType = 'parse'
): string {
    if (matcherType === 're') {
        return formatBehaveRePattern(escapeRegexLiteral(stepText));
    }
    return stepText.replace(/\{/g, '{{').replace(/\}/g, '}}');
}

/**
 * Extracts parameters (quoted strings, Scenario Outline `<placeholders>`, standalone numbers)
 * from Gherkin step text and formats a valid Behave pattern for the target matcher
 * (`parse`, `cfparse`, or `re`). Escapes literal `{`/`}` braces for `parse`/`cfparse`
 * and regex metacharacters for `re`.
 */
export function extractGeneratedStepParameters(
    text: string,
    matcherType: StepMatcherType = 'parse'
): ExtractedStepTemplate {
    const effectiveMatcher: BuiltinStepMatcherType =
        matcherType === 're' || matcherType === 'cfparse' ? matcherType : 'parse';
    const isRegexMatcher = effectiveMatcher === 're';

    const funcArgs: string[] = [];
    const usedArgs = new Set<string>(['context']);
    let genericIndex = 1;

    const nextGenericArg = (): string => {
        while (usedArgs.has(`arg${genericIndex}`)) {
            genericIndex++;
        }
        const name = `arg${genericIndex++}`;
        usedArgs.add(name);
        return name;
    };

    let out = '';
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];

        // 1. Double-quoted string literal (including quoted outline placeholders like "<email>")
        if (ch === '"') {
            const closeIdx = findClosingDoubleQuote(text, i);
            if (closeIdx !== -1) {
                const inner = text.slice(i + 1, closeIdx);
                const exactPlaceholder = inner.match(EXACT_OUTLINE_PLACEHOLDER_RE);
                if (exactPlaceholder) {
                    const argName = sanitizePythonParameterName(exactPlaceholder[1], usedArgs);
                    funcArgs.push(argName);
                    out += isRegexMatcher ? `"(?P<${argName}>[^"]+)"` : `"{${argName}}"`;
                } else if (inner.length === 0) {
                    // Behave `parse` `{arg}` requires at least one character; keep empty `""` literal there.
                    if (isRegexMatcher) {
                        const argName = nextGenericArg();
                        funcArgs.push(argName);
                        out += `"(?P<${argName}>[^"]*)"`;
                    } else {
                        out += '""';
                    }
                } else {
                    const argName = nextGenericArg();
                    funcArgs.push(argName);
                    if (isRegexMatcher) {
                        const groupBody = inner.includes('\\"') ? '(?:[^"\\\\]|\\\\.)+' : '[^"]+';
                        out += `"(?P<${argName}>${groupBody})"`;
                    } else {
                        out += `"{${argName}}"`;
                    }
                }
                i = closeIdx;
                continue;
            }
        }

        // 2. Unquoted Scenario Outline placeholder `<placeholder>`
        if (ch === '<') {
            const placeholderMatch = text.slice(i).match(OUTLINE_PLACEHOLDER_TOKEN_RE);
            if (placeholderMatch) {
                const argName = sanitizePythonParameterName(placeholderMatch[1], usedArgs);
                funcArgs.push(argName);
                out += isRegexMatcher ? `(?P<${argName}>.+?)` : `{${argName}}`;
                i += placeholderMatch[0].length - 1;
                continue;
            }
        }

        // 3. Standalone integer or decimal number
        if (ch >= '0' && ch <= '9') {
            const prevIsWord = i > 0 && WORD_CHAR_RE.test(text[i - 1]);
            if (!prevIsWord) {
                const numMatch = text.slice(i).match(STANDALONE_NUMBER_RE);
                if (numMatch) {
                    const afterIdx = i + numMatch[0].length;
                    const nextIsWord = afterIdx < text.length && WORD_CHAR_RE.test(text[afterIdx]);
                    if (!nextIsWord) {
                        const argName = nextGenericArg();
                        funcArgs.push(argName);
                        out += isRegexMatcher ? `(?P<${argName}>\\d+(?:\\.\\d+)?)` : `{${argName}}`;
                        i += numMatch[0].length - 1;
                        continue;
                    }
                }
            }
        }

        // 4. Literal character escaping
        if (isRegexMatcher) {
            out += escapeRegexLiteral(ch);
        } else if (ch === '{') {
            out += '{{';
        } else if (ch === '}') {
            out += '}}';
        } else {
            out += ch;
        }
    }

    const pattern = isRegexMatcher ? formatBehaveRePattern(out) : out;
    return { pattern, funcArgs, effectiveMatcher };
}

/**
 * Builds a complete, syntactically valid Python step definition snippet tailored to the
 * active Behave step matcher and existing function declarations in the destination file.
 */
export function buildGeneratedStepDefinition(
    stepText: string,
    keyword: string,
    options?: {
        matcherType?: StepMatcherType;
        existingContent?: string;
        reservedFuncNames?: ReadonlySet<string>;
    }
): GeneratedStepDefinition {
    const pyKeyword = normalizePythonStepKeyword(keyword);
    const existingContent = options?.existingContent ?? '';
    const detectedMatcher = options?.matcherType ?? detectActiveStepMatcher(existingContent);
    const { pattern, funcArgs, effectiveMatcher } = extractGeneratedStepParameters(stepText, detectedMatcher);

    const patternLiteral = effectiveMatcher === 're'
        ? serializeToPythonRegexLiteral(pattern)
        : serializeToPythonString(pattern);
    const errorLiteral = serializeToPythonString(pattern);

    const baseFuncName = generateStepFunctionName(stepText);
    const funcName = resolveUniquePythonFunctionName(baseFuncName, existingContent, options?.reservedFuncNames);
    const argsString = ['context', ...funcArgs].join(', ');
    const code = `@${pyKeyword}(${patternLiteral})\ndef ${funcName}(${argsString}):\n    raise NotImplementedError(${errorLiteral})\n`;

    return {
        pyKeyword,
        matcherType: effectiveMatcher,
        pattern,
        patternLiteral,
        errorLiteral,
        funcName,
        funcArgs,
        code
    };
}

function isCompatibleDecoratorType(
    existingType: PythonStepKeyword,
    requestedKeyword: PythonStepKeyword
): boolean {
    if (requestedKeyword === 'step') {
        return existingType === 'step';
    }
    return existingType === 'step' || existingType === requestedKeyword;
}

/**
 * Checks whether `fileContent` already defines a compatible Behave step decorator that matches
 * the candidate pattern or concrete step text, regardless of quote style or string prefix
 * (`'...'`, `"..."`, `u'...'`, `r'...'`, triple quotes, or `@step(...)`).
 */
export function hasExistingStepDefinition(
    fileContent: string,
    candidatePattern: string,
    pyKeyword: PythonStepKeyword,
    candidateMatcher: StepMatcherType,
    sampleStepText?: string
): boolean {
    if (!fileContent.trim()) {
        return false;
    }

    const existingDecorators = parsePythonDecorators(fileContent);
    const hasConcreteSample = Boolean(sampleStepText && !HAS_OUTLINE_PLACEHOLDER_RE.test(sampleStepText));

    for (const dec of existingDecorators) {
        if (!dec.isStringLiteral || dec.isInterpolatedFString) {
            continue;
        }
        if (!isCompatibleDecoratorType(dec.type, pyKeyword)) {
            continue;
        }

        const decMatcher: StepMatcherType = dec.matcherHint ?? 'parse';
        const decPattern = unescapePythonStringLiteral(dec.argumentText, Boolean(dec.isRawString));

        if (decPattern === candidatePattern) {
            if (decMatcher === candidateMatcher) {
                return true;
            }
            const bothParseFamily =
                (decMatcher === 'parse' || decMatcher === 'cfparse') &&
                (candidateMatcher === 'parse' || candidateMatcher === 'cfparse');
            if (bothParseFamily) {
                return true;
            }
        }

        if (hasConcreteSample && sampleStepText) {
            const compiled = compileBehavePatternDetails(decPattern, decMatcher, { reFlags: dec.reFlags });
            if (compiled.ok && compiled.regexSource) {
                const safe = compileSafeRegex(compiled.regexSource, {
                    flags: compiled.flags,
                    anchorFullMatch: true,
                    strictWildcards: decMatcher === 're'
                });
                if (safe.ok && safe.regex) {
                    const execResult = safeRegexExec(safe.regex, sampleStepText, {
                        requiredLiterals: safe.requiredLiterals,
                        caseInsensitive: compiled.flags.includes('i'),
                        unboundedWildcardCount: safe.unboundedWildcardCount
                    });
                    if (execResult.matched) {
                        return true;
                    }
                }
            }
        }
    }

    return false;
}
