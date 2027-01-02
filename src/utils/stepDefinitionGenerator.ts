import { parsePythonDecorators, detectActiveStepMatcher } from '../tokenizer';
import { parseGherkin } from '../parser';
import {
    BuiltinStepMatcherType,
    StepMatcherType,
    compileBehavePatternDetails,
    escapeRegexLiteral,
    parsePythonCustomTypes,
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

export interface OutlineExampleRowInput {
    readonly line?: number;
    readonly cells: Readonly<Record<string, string>>;
}

export interface OutlinePlaceholderAnalysis {
    readonly name: string;
    readonly hasEmptyValue: boolean;
    readonly hasWhitespaceOnlyValue: boolean;
    readonly hasNonEmptyValue: boolean;
    readonly hasEscapedOrEmbeddedQuote: boolean;
    readonly hasMissingColumn: boolean;
    readonly emptyRowLines: readonly number[];
    readonly whitespaceOnlyRowLines: readonly number[];
    readonly missingColumnRowLines: readonly number[];
    readonly sampleValues: readonly string[];
}

export interface UnsupportedEmptyOutlineRow {
    readonly rowIndex: number;
    readonly line?: number;
    readonly placeholder: string;
    readonly renderedStepText: string;
    readonly reason: 'empty_quoted_value';
}

export interface OutlineStepAnalysis {
    readonly isOutline: boolean;
    readonly evaluatedRowCount: number;
    readonly placeholders: Readonly<Record<string, OutlinePlaceholderAnalysis>>;
    readonly emptyQuotedPlaceholders: readonly string[];
    readonly missingColumnPlaceholders: readonly string[];
    readonly unsupportedEmptyRows: readonly UnsupportedEmptyOutlineRow[];
}

export interface ExtractedStepTemplate {
    readonly pattern: string;
    readonly funcArgs: string[];
    readonly effectiveMatcher: BuiltinStepMatcherType;
    readonly usedCustomConverters?: readonly string[];
    readonly unresolvedEmptyPlaceholders?: readonly string[];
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
    readonly outlineAnalysis?: OutlineStepAnalysis;
    readonly unsupportedEmptyOutlineRows?: readonly UnsupportedEmptyOutlineRow[];
    readonly requiresUnavailableConverter?: boolean;
    readonly warnings?: readonly string[];
    readonly previewCode?: string;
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

function extractQuotedPlaceholderNames(stepText: string): string[] {
    const names: string[] = [];
    for (let i = 0; i < stepText.length; i++) {
        if (stepText[i] !== '"') {
            continue;
        }
        const closeIdx = findClosingDoubleQuote(stepText, i);
        if (closeIdx === -1) {
            continue;
        }
        const inner = stepText.slice(i + 1, closeIdx);
        const exact = inner.match(EXACT_OUTLINE_PLACEHOLDER_RE);
        if (exact && !names.includes(exact[1])) {
            names.push(exact[1]);
        }
        i = closeIdx;
    }
    return names;
}

function extractAllPlaceholderNames(stepText: string): string[] {
    const names: string[] = [];
    for (let i = 0; i < stepText.length; i++) {
        if (stepText[i] !== '<') {
            continue;
        }
        const match = stepText.slice(i).match(OUTLINE_PLACEHOLDER_TOKEN_RE);
        if (match) {
            if (!names.includes(match[1])) {
                names.push(match[1]);
            }
            i += match[0].length - 1;
        }
    }
    return names;
}

function renderOutlineStepForRow(stepText: string, cells: Readonly<Record<string, string>>): string {
    let rendered = '';
    for (let i = 0; i < stepText.length; i++) {
        if (stepText[i] === '<') {
            const match = stepText.slice(i).match(OUTLINE_PLACEHOLDER_TOKEN_RE);
            if (match) {
                const key = match[1];
                if (Object.prototype.hasOwnProperty.call(cells, key)) {
                    rendered += cells[key];
                } else {
                    rendered += match[0];
                }
                i += match[0].length - 1;
                continue;
            }
        }
        rendered += stepText[i];
    }
    return rendered;
}

/**
 * Analyzes a Scenario Outline step template against its Examples rows, distinguishing:
 * - empty cells (`""`), which fail built-in `parse`/`cfparse` `{arg}` and `re` `[^"]+`,
 * - whitespace-only cells (e.g. `"   "`), which have length >= 1 and match built-in matchers,
 * - missing columns (placeholder absent from Examples header, left unsubstituted by Gherkin),
 * - values containing quotes or escaped quotes (`"` / `\"`).
 */
export function analyzeOutlineStepForGeneration(
    stepText: string,
    examples: readonly OutlineExampleRowInput[]
): OutlineStepAnalysis {
    const allNames = extractAllPlaceholderNames(stepText);
    const quotedSet = new Set<string>(extractQuotedPlaceholderNames(stepText));
    const isOutline = allNames.length > 0 && examples.length > 0;

    if (!isOutline) {
        return {
            isOutline: false,
            evaluatedRowCount: 0,
            placeholders: Object.freeze({}),
            emptyQuotedPlaceholders: Object.freeze([]),
            missingColumnPlaceholders: Object.freeze([]),
            unsupportedEmptyRows: Object.freeze([])
        };
    }

    const stats: Record<
        string,
        {
            hasEmptyValue: boolean;
            hasWhitespaceOnlyValue: boolean;
            hasNonEmptyValue: boolean;
            hasEscapedOrEmbeddedQuote: boolean;
            hasMissingColumn: boolean;
            emptyRowLines: number[];
            whitespaceOnlyRowLines: number[];
            missingColumnRowLines: number[];
            sampleValues: string[];
        }
    > = {};

    for (const name of allNames) {
        stats[name] = {
            hasEmptyValue: false,
            hasWhitespaceOnlyValue: false,
            hasNonEmptyValue: false,
            hasEscapedOrEmbeddedQuote: false,
            hasMissingColumn: false,
            emptyRowLines: [],
            whitespaceOnlyRowLines: [],
            missingColumnRowLines: [],
            sampleValues: []
        };
    }

    const unsupportedEmptyRows: UnsupportedEmptyOutlineRow[] = [];

    for (let rowIdx = 0; rowIdx < examples.length; rowIdx++) {
        const row = examples[rowIdx];
        const cells = row.cells || {};
        const renderedStepText = renderOutlineStepForRow(stepText, cells);

        for (const name of allNames) {
            const entry = stats[name];
            if (!Object.prototype.hasOwnProperty.call(cells, name)) {
                entry.hasMissingColumn = true;
                if (typeof row.line === 'number') {
                    entry.missingColumnRowLines.push(row.line);
                }
                continue;
            }
            const rawValue = String(cells[name]);
            if (!entry.sampleValues.includes(rawValue) && entry.sampleValues.length < 50) {
                entry.sampleValues.push(rawValue);
            }
            if (rawValue.length === 0) {
                entry.hasEmptyValue = true;
                if (typeof row.line === 'number') {
                    entry.emptyRowLines.push(row.line);
                }
                if (quotedSet.has(name)) {
                    unsupportedEmptyRows.push(
                        Object.freeze({
                            rowIndex: rowIdx,
                            ...(typeof row.line === 'number' ? { line: row.line } : {}),
                            placeholder: name,
                            renderedStepText,
                            reason: 'empty_quoted_value'
                        })
                    );
                }
            } else {
                entry.hasNonEmptyValue = true;
                if (rawValue.trim().length === 0) {
                    entry.hasWhitespaceOnlyValue = true;
                    if (typeof row.line === 'number') {
                        entry.whitespaceOnlyRowLines.push(row.line);
                    }
                }
                if (rawValue.includes('"') || rawValue.includes('\\"')) {
                    entry.hasEscapedOrEmbeddedQuote = true;
                }
            }
        }
    }

    const frozenPlaceholders: Record<string, OutlinePlaceholderAnalysis> = {};
    const emptyQuotedPlaceholders: string[] = [];
    const missingColumnPlaceholders: string[] = [];

    for (const name of allNames) {
        const s = stats[name];
        frozenPlaceholders[name] = Object.freeze({
            name,
            hasEmptyValue: s.hasEmptyValue,
            hasWhitespaceOnlyValue: s.hasWhitespaceOnlyValue,
            hasNonEmptyValue: s.hasNonEmptyValue,
            hasEscapedOrEmbeddedQuote: s.hasEscapedOrEmbeddedQuote,
            hasMissingColumn: s.hasMissingColumn,
            emptyRowLines: Object.freeze(s.emptyRowLines),
            whitespaceOnlyRowLines: Object.freeze(s.whitespaceOnlyRowLines),
            missingColumnRowLines: Object.freeze(s.missingColumnRowLines),
            sampleValues: Object.freeze(s.sampleValues)
        });
        if (s.hasEmptyValue && quotedSet.has(name)) {
            emptyQuotedPlaceholders.push(name);
        }
        if (s.hasMissingColumn) {
            missingColumnPlaceholders.push(name);
        }
    }

    return Object.freeze({
        isOutline: true,
        evaluatedRowCount: examples.length,
        placeholders: Object.freeze(frozenPlaceholders),
        emptyQuotedPlaceholders: Object.freeze(emptyQuotedPlaceholders),
        missingColumnPlaceholders: Object.freeze(missingColumnPlaceholders),
        unsupportedEmptyRows: Object.freeze(unsupportedEmptyRows)
    });
}

/**
 * Extracts all Scenario Outline `Examples:` rows from a Gherkin `.feature` source
 * for scenarios containing `stepText`. Returns an empty array if the document is
 * not an Outline or does not match `stepText`.
 */
export async function extractOutlineExampleRowsFromFeatureText(
    featureText: string,
    stepText: string
): Promise<readonly OutlineExampleRowInput[]> {
    if (!featureText || !stepText || !HAS_OUTLINE_PLACEHOLDER_RE.test(stepText)) {
        return Object.freeze([]);
    }
    const parsed = await parseGherkin(featureText);
    const feature = parsed.document?.feature;
    if (!feature?.children) {
        return Object.freeze([]);
    }

    const scenarios: any[] = [];
    for (const child of feature.children) {
        if (child.scenario) {
            scenarios.push(child.scenario);
        } else if (child.rule?.children) {
            for (const rc of child.rule.children) {
                if (rc.scenario) {
                    scenarios.push(rc.scenario);
                }
            }
        }
    }

    const rows: OutlineExampleRowInput[] = [];
    const trimmedTarget = stepText.trim();

    for (const sc of scenarios) {
        if (!Array.isArray(sc.examples) || sc.examples.length === 0 || !Array.isArray(sc.steps)) {
            continue;
        }
        const hasStep = sc.steps.some((st: any) => typeof st?.text === 'string' && st.text.trim() === trimmedTarget);
        if (!hasStep) {
            continue;
        }
        for (const ex of sc.examples) {
            const headers: string[] = (ex.tableHeader?.cells || []).map((c: any) => String(c?.value ?? ''));
            const bodyRows: any[] = ex.tableBody || [];
            for (const bodyRow of bodyRows) {
                const cellMap: Record<string, string> = {};
                const bodyCells: any[] = bodyRow.cells || [];
                for (let colIdx = 0; colIdx < headers.length; colIdx++) {
                    const headerName = headers[colIdx];
                    if (headerName) {
                        cellMap[headerName] = String(bodyCells[colIdx]?.value ?? '');
                    }
                }
                rows.push(
                    Object.freeze({
                        ...(typeof bodyRow.location?.line === 'number' ? { line: bodyRow.location.line } : {}),
                        cells: Object.freeze(cellMap)
                    })
                );
            }
        }
    }

    return Object.freeze(rows);
}

/**
 * Finds an existing registered custom type converter in `existingContent` that safely
 * matches both empty string `""` and all observed sample values for an Outline placeholder.
 */
function findCompatibleEmptyStringConverter(
    existingContent: string,
    sampleValues: readonly string[]
): string | undefined {
    if (!existingContent.trim()) {
        return undefined;
    }
    const customTypes = parsePythonCustomTypes(existingContent);
    if (customTypes.length === 0) {
        return undefined;
    }
    const valuesToTest = Array.from(new Set(['', ...sampleValues]));
    const candidates = [...customTypes].sort((a, b) => a.name.localeCompare(b.name));

    for (const def of candidates) {
        if (def.unsafe || def.opaque || !def.pattern) {
            continue;
        }
        const normalized = def.pattern.replace(/\(\?P<[^>]+>/g, '(');
        const compiled = compileSafeRegex(normalized, {
            flags: 'i',
            anchorFullMatch: true,
            strictWildcards: true
        });
        if (!compiled.ok || !compiled.regex) {
            continue;
        }
        const matchesAll = valuesToTest.every(val => compiled.regex!.test(val));
        if (matchesAll) {
            return def.name;
        }
    }
    return undefined;
}

function existingContentMatchesNonEmptyQuotedStep(
    existingContent: string,
    pyKeyword: PythonStepKeyword,
    stepTextWithEmptyQuotes: string,
    openQuoteIdx: number,
    closeQuoteIdx: number
): boolean {
    if (!existingContent.trim()) {
        return false;
    }
    const probeStep = `${stepTextWithEmptyQuotes.slice(0, openQuoteIdx + 1)}sample_value${stepTextWithEmptyQuotes.slice(closeQuoteIdx)}`;
    return hasExistingStepDefinition(existingContent, probeStep, pyKeyword, 're', probeStep);
}

/**
 * Extracts parameters (quoted strings, Scenario Outline `<placeholders>`, standalone numbers)
 * from Gherkin step text and formats a valid Behave pattern for the target matcher
 * (`parse`, `cfparse`, or `re`). Escapes literal `{`/`}` braces for `parse`/`cfparse`
 * and regex metacharacters for `re`.
 */
export function extractGeneratedStepParameters(
    text: string,
    matcherType: StepMatcherType = 'parse',
    options?: {
        readonly outlineAnalysis?: OutlineStepAnalysis;
        readonly existingContent?: string;
        readonly pyKeyword?: PythonStepKeyword;
    }
): ExtractedStepTemplate {
    const effectiveMatcher: BuiltinStepMatcherType =
        matcherType === 're' || matcherType === 'cfparse' ? matcherType : 'parse';
    const isRegexMatcher = effectiveMatcher === 're';
    const outlineAnalysis = options?.outlineAnalysis;
    const existingContent = options?.existingContent ?? '';
    const pyKeyword = options?.pyKeyword ?? 'step';

    const funcArgs: string[] = [];
    const usedArgs = new Set<string>(['context']);
    const usedCustomConverters: string[] = [];
    const unresolvedEmptyPlaceholders: string[] = [];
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
                    const rawPlaceholderName = exactPlaceholder[1];
                    const argName = sanitizePythonParameterName(rawPlaceholderName, usedArgs);
                    const phInfo = outlineAnalysis?.placeholders[rawPlaceholderName];
                    const hasEmpty = Boolean(phInfo?.hasEmptyValue);
                    const hasEscapedQuote = Boolean(phInfo?.hasEscapedOrEmbeddedQuote);
                    funcArgs.push(argName);
                    if (isRegexMatcher) {
                        if (hasEmpty && hasEscapedQuote) {
                            out += `"(?P<${argName}>(?:[^"\\\\]|\\\\.)*)"`;
                        } else if (hasEmpty) {
                            out += `"(?P<${argName}>[^"]*)"`;
                        } else if (hasEscapedQuote) {
                            out += `"(?P<${argName}>(?:[^"\\\\]|\\\\.)+)"`;
                        } else {
                            out += `"(?P<${argName}>[^"]+)"`;
                        }
                    } else if (hasEmpty) {
                        const converter = findCompatibleEmptyStringConverter(
                            existingContent,
                            phInfo?.sampleValues ?? []
                        );
                        if (converter) {
                            if (!usedCustomConverters.includes(converter)) {
                                usedCustomConverters.push(converter);
                            }
                            out += `"{${argName}:${converter}}"`;
                        } else {
                            if (!unresolvedEmptyPlaceholders.includes(rawPlaceholderName)) {
                                unresolvedEmptyPlaceholders.push(rawPlaceholderName);
                            }
                            out += `"{${argName}}"`;
                        }
                    } else {
                        out += `"{${argName}}"`;
                    }
                } else if (inner.length === 0) {
                    // Behave `parse` `{arg}` requires at least one character; keep empty `""` literal there.
                    // Under `re`, avoid creating an ambiguous overlap if a neighbor already matches non-empty quoted text.
                    if (
                        isRegexMatcher &&
                        !existingContentMatchesNonEmptyQuotedStep(existingContent, pyKeyword, text, i, closeIdx)
                    ) {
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
                const rawPlaceholderName = placeholderMatch[1];
                const argName = sanitizePythonParameterName(rawPlaceholderName, usedArgs);
                const phInfo = outlineAnalysis?.placeholders[rawPlaceholderName];
                funcArgs.push(argName);
                out += isRegexMatcher
                    ? `(?P<${argName}>${phInfo?.hasEmptyValue ? '.*?' : '.+?'})`
                    : `{${argName}}`;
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
    return {
        pattern,
        funcArgs,
        effectiveMatcher,
        ...(usedCustomConverters.length > 0 ? { usedCustomConverters: Object.freeze(usedCustomConverters) } : {}),
        ...(unresolvedEmptyPlaceholders.length > 0
            ? { unresolvedEmptyPlaceholders: Object.freeze(unresolvedEmptyPlaceholders) }
            : {})
    };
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
        outlineExamples?: readonly OutlineExampleRowInput[];
        outlineAnalysis?: OutlineStepAnalysis;
    }
): GeneratedStepDefinition {
    const pyKeyword = normalizePythonStepKeyword(keyword);
    const existingContent = options?.existingContent ?? '';
    const detectedMatcher = options?.matcherType ?? detectActiveStepMatcher(existingContent);
    const outlineAnalysis =
        options?.outlineAnalysis ??
        (options?.outlineExamples && options.outlineExamples.length > 0
            ? analyzeOutlineStepForGeneration(stepText, options.outlineExamples)
            : undefined);

    const {
        pattern,
        funcArgs,
        effectiveMatcher,
        unresolvedEmptyPlaceholders
    } = extractGeneratedStepParameters(stepText, detectedMatcher, {
        outlineAnalysis,
        existingContent,
        pyKeyword
    });

    const patternLiteral = effectiveMatcher === 're'
        ? serializeToPythonRegexLiteral(pattern)
        : serializeToPythonString(pattern);
    const errorLiteral = serializeToPythonString(pattern);

    const baseFuncName = generateStepFunctionName(stepText);
    const funcName = resolveUniquePythonFunctionName(baseFuncName, existingContent, options?.reservedFuncNames);
    const argsString = ['context', ...funcArgs].join(', ');
    const code = `@${pyKeyword}(${patternLiteral})\ndef ${funcName}(${argsString}):\n    raise NotImplementedError(${errorLiteral})\n`;

    const unresolvedSet = new Set<string>(unresolvedEmptyPlaceholders ?? []);
    const unsupportedEmptyOutlineRows =
        unresolvedSet.size > 0 && outlineAnalysis
            ? outlineAnalysis.unsupportedEmptyRows.filter(r => unresolvedSet.has(r.placeholder))
            : [];
    const requiresUnavailableConverter = unsupportedEmptyOutlineRows.length > 0;

    let warnings: readonly string[] | undefined;
    let previewCode: string | undefined;
    if (requiresUnavailableConverter) {
        const placeholderList = Array.from(unresolvedSet).map(p => `<${p}>`).join(', ');
        const rowDescriptions = unsupportedEmptyOutlineRows
            .map(r => (r.line !== undefined ? `row #${r.rowIndex + 1} (line ${r.line}: "${r.renderedStepText}")` : `row #${r.rowIndex + 1} ("${r.renderedStepText}")`))
            .join('; ');
        warnings = Object.freeze([
            `Behave '${effectiveMatcher}' matcher requires at least one character for ${placeholderList} and will not match empty Examples ${rowDescriptions} without a custom converter. Register an empty-capable converter (e.g. @parse.with_pattern(r'(?:[^"\\\\]|\\\\.)*')) or add a dedicated empty-string handler.`
        ]);
        const suggestedConverterPreview = [
            '# Option 1: register a custom converter in this step file (parse / cfparse)',
            'import parse',
            'from behave import register_type',
            '',
            '@parse.with_pattern(r\'(?:[^"\\\\]|\\\\.)*\')',
            'def parse_nullable_quoted(text):',
            '    return text',
            '',
            'register_type(NullableQuoted=parse_nullable_quoted)',
            '',
            '# Proposed step definition (preserves current matcher without inventing defaults):',
            code.trimEnd()
        ].join('\n');
        previewCode = suggestedConverterPreview;
    }

    return {
        pyKeyword,
        matcherType: effectiveMatcher,
        pattern,
        patternLiteral,
        errorLiteral,
        funcName,
        funcArgs,
        code,
        ...(outlineAnalysis ? { outlineAnalysis } : {}),
        ...(requiresUnavailableConverter
            ? {
                  unsupportedEmptyOutlineRows: Object.freeze(unsupportedEmptyOutlineRows),
                  requiresUnavailableConverter: true,
                  warnings,
                  previewCode
              }
            : {})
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
