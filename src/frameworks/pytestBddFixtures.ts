import { TextSpan } from '../tokenizer';
import {
    CanonicalUriOptions,
    canonicalizeResourceUri
} from '../utils/uriCanonicalizer';
import { extractPytestBddModuleBindings } from './pytestBddBindings';
import {
    PytestBddStepDecorator,
    buildLineOffsetIndex,
    findMatchingCloseDelimiter,
    isIdentPart,
    isIdentStart,
    makeSpan,
    parseFunctionHeaderAt,
    parseImportItemsClause,
    parseStaticStringExpression,
    readQualifiedIdent,
    scanPythonStringAt,
    skipWhitespaceAndComments,
    splitPythonCallArguments
} from './pytestBddStepExtractor';
import {
    PytestBddConverterInfo,
    classifyPytestBddConverters
} from './pytestBddStepMatcher';
import {
    PytestBddModuleVisibilityScope,
    PytestBddPluginDeclaration,
    PytestBddScopedFixtureDefinition,
    PytestBddVisibilityIndex,
    resolveFixtureInScope,
    resolveModuleVisibilityScope
} from './pytestBddVisibility';

/**
 * Pure, zero-execution `pytest-bdd` fixture intelligence and navigation engine.
 *
 * Security & correctness invariants:
 * - NEVER executes user Python code and NEVER captures or exposes fixture return
 *   values, `yield` expressions, `params=[...]` values, or parameter default values
 *   (`SEC-006`). Only structural metadata (names, scopes, spans, boolean flags, and
 *   dependency names) is recorded.
 * - Strictly separates parser arguments (`parsers.parse`, `parsers.cfparse`,
 *   `parsers.re` named groups), Gherkin special fixtures (`datatable`, `docstring`),
 *   and pytest/`target_fixture` fixtures.
 * - Respects exact pytest shadowing semantics across `conftest.py` hierarchies for
 *   navigation, hover, and Find References.
 * - Surfaces explicit uncertainty for custom/dynamic parsers, external/dynamic
 *   `pytest_plugins`, dynamic `scope=...`, and dynamic `request.getfixturevalue(...)`.
 * - Uses strict linear-time scanning with zero backtracking regexes.
 */

export type PytestBddFixtureScopeKind =
    | 'function'
    | 'class'
    | 'module'
    | 'package'
    | 'session'
    | 'dynamic';

const FIXTURE_SCOPE_LIFETIME_RANK: Readonly<Record<Exclude<PytestBddFixtureScopeKind, 'dynamic'>, number>> = {
    function: 0,
    class: 1,
    module: 2,
    package: 3,
    session: 4
};

const VALID_STATIC_SCOPES = new Set<string>(['function', 'class', 'module', 'package', 'session']);

export const GHERKIN_SPECIAL_FIXTURES: Readonly<Record<string, string>> = Object.freeze({
    datatable: 'pytest-bdd built-in fixture injecting the Gherkin step Data Table (list[list[str]]).',
    docstring: 'pytest-bdd built-in fixture injecting the Gherkin step DocString (str).'
});

export interface PytestBddFunctionParameterSpan {
    readonly name: string;
    readonly span: TextSpan;
    readonly hasDefault: boolean;
}

export interface PytestBddUseFixtureRef {
    readonly name: string;
    readonly span: TextSpan;
}

export interface PytestBddFixtureDeclarationMetadata {
    /** Effective fixture name (`name="..."` alias if supplied, otherwise `functionName`). */
    readonly name: string;
    readonly aliasName?: string;
    readonly functionName: string;
    readonly scope: PytestBddFixtureScopeKind;
    readonly autouse: boolean;
    /** True when `params=...` is supplied (values are intentionally NEVER captured). */
    readonly isParametrized: boolean;
    /** True when the fixture body contains a `yield` teardown statement. */
    readonly isYieldFixture: boolean;
    readonly isAsync: boolean;
    readonly dependencies: readonly string[];
    readonly parameterSpans: readonly PytestBddFunctionParameterSpan[];
    readonly decoratorRange: TextSpan;
    readonly functionRange: TextSpan;
    readonly nameSpan: TextSpan;
    readonly hasDynamicInjection: boolean;
}

export interface PytestBddFunctionSymbolRecord {
    readonly kind: 'fixture' | 'step' | 'scenario';
    readonly functionName: string;
    readonly functionRange: TextSpan;
    readonly parameterSpans: readonly PytestBddFunctionParameterSpan[];
    readonly stepDecorators: readonly PytestBddStepDecorator[];
    readonly fixtureMeta?: PytestBddFixtureDeclarationMetadata;
    readonly staticUseFixtures: readonly PytestBddUseFixtureRef[];
    readonly hasDynamicUseFixtures: boolean;
    readonly hasDynamicInjection: boolean;
}

export interface PytestBddModuleFixtureMetadata {
    readonly fixtures: readonly PytestBddFixtureDeclarationMetadata[];
    readonly functions: readonly PytestBddFunctionSymbolRecord[];
    readonly hasDynamicModuleInjection: boolean;
}

export interface PytestBddTargetFixtureProducerInfo {
    readonly name: string;
    readonly stepType: PytestBddStepDecorator['type'];
    readonly stepPattern: string;
    readonly parserKind: PytestBddStepDecorator['parserKind'];
    readonly functionName?: string;
    readonly decoratorRange: TextSpan;
    readonly functionRange?: TextSpan;
    readonly targetFixtureSpan?: TextSpan;
    readonly sourceModuleCanonicalUri: string;
    readonly sourceRelativePath: string;
}

export type PytestBddParameterClassification =
    | {
          readonly role: 'parser_argument';
          readonly paramName: string;
          readonly paramSpan: TextSpan;
          readonly parserKinds: readonly string[];
          readonly stepPatterns: readonly string[];
          readonly converter?: PytestBddConverterInfo;
          readonly decoratorRange: TextSpan;
      }
    | {
          readonly role: 'gherkin_special';
          readonly paramName: 'datatable' | 'docstring';
          readonly paramSpan: TextSpan;
          readonly description: string;
      }
    | {
          readonly role: 'fixture';
          readonly status: 'resolved';
          readonly paramName: string;
          readonly paramSpan: TextSpan;
          readonly producer: PytestBddScopedFixtureDefinition;
          readonly producerMetadata?: PytestBddFixtureDeclarationMetadata;
          readonly targetFixtureProducer?: PytestBddTargetFixtureProducerInfo;
          readonly shadowedDefinitions: readonly PytestBddScopedFixtureDefinition[];
          readonly dependencies: readonly string[];
          readonly scopeMismatchWarning?: string;
          readonly mayBeParserArgument: boolean;
          readonly hasDynamicInjection: boolean;
      }
    | {
          readonly role: 'fixture';
          readonly status: 'unknown_plugin_fixture';
          readonly paramName: string;
          readonly paramSpan: TextSpan;
          readonly unknownPlugins: readonly string[];
          readonly dynamicPlugins: readonly PytestBddPluginDeclaration[];
          readonly mayBeParserArgument: boolean;
          readonly hasDynamicInjection: boolean;
          readonly reason: string;
      }
    | {
          readonly role: 'fixture';
          readonly status: 'uncertain' | 'absent';
          readonly paramName: string;
          readonly paramSpan: TextSpan;
          readonly mayBeParserArgument: boolean;
          readonly hasDynamicInjection: boolean;
          readonly reason: string;
      };

export type PytestBddPythonPositionInspection =
    | {
          readonly kind: 'parameter';
          readonly functionRecord: PytestBddFunctionSymbolRecord;
          readonly classification: PytestBddParameterClassification;
      }
    | {
          readonly kind: 'fixture_declaration';
          readonly fixture: PytestBddFixtureDeclarationMetadata;
          readonly sourceModuleCanonicalUri: string;
          readonly sourceRelativePath: string;
          readonly shadowedDefinitions: readonly PytestBddScopedFixtureDefinition[];
          readonly consumerCount: number;
      }
    | {
          readonly kind: 'target_fixture_declaration';
          readonly producer: PytestBddTargetFixtureProducerInfo;
          readonly shadowedDefinitions: readonly PytestBddScopedFixtureDefinition[];
          readonly consumerCount: number;
      }
    | {
          readonly kind: 'usefixtures_reference';
          readonly ref: PytestBddUseFixtureRef;
          readonly classification: Extract<PytestBddParameterClassification, { role: 'fixture' }>;
      };

export interface PytestBddFixtureReferenceLocation {
    readonly moduleCanonicalUri: string;
    readonly moduleRelativePath: string;
    readonly span: TextSpan;
    readonly kind: 'declaration' | 'target_fixture_declaration' | 'parameter_consumer' | 'usefixtures_consumer';
    readonly functionName?: string;
}

export interface PytestBddFixtureDependencyNode {
    readonly name: string;
    readonly resolved: boolean;
    readonly scope?: PytestBddFixtureScopeKind;
    readonly origin?: PytestBddScopedFixtureDefinition['origin'];
    readonly sourceRelativePath?: string;
    readonly dependencies: readonly string[];
    readonly cycleDetected?: boolean;
}

export interface PytestBddFixtureIntelligenceIndex {
    readonly projectRootCanonicalUri: string;
    readonly visibilityIndex: PytestBddVisibilityIndex;
    readonly moduleMetadataByUri: Readonly<Record<string, PytestBddModuleFixtureMetadata>>;
    readonly uriOptions?: CanonicalUriOptions;
}

// ---------------------------------------------------------------------------
// 1. Linear-time Python Extractor (fixtures, spans, yield, dynamic injection)
// ---------------------------------------------------------------------------

function isKeywordFollowedBySpace(content: string, offset: number, keyword: string): boolean {
    if (!content.startsWith(keyword, offset)) {
        return false;
    }
    const nextIdx = offset + keyword.length;
    if (nextIdx >= content.length) {
        return false;
    }
    const next = content[nextIdx];
    return next === ' ' || next === '\t';
}

function readLogicalLineEnd(content: string, startOffset: number): number {
    const len = content.length;
    let i = startOffset;
    let depth = 0;
    while (i < len) {
        const ch = content[i];
        if (ch === '#') {
            while (i < len && content[i] !== '\n') {
                i++;
            }
            if (depth === 0) {
                return i;
            }
            continue;
        }
        const prev = i > 0 ? content[i - 1] : '';
        if (ch === '\'' || ch === '"' || (!isIdentPart(prev) && scanPythonStringAt(content, i))) {
            const sLit = scanPythonStringAt(content, i);
            if (sLit) {
                i = sLit.literalEndOffset;
                continue;
            }
        }
        if (ch === '(' || ch === '[' || ch === '{') {
            depth++;
        } else if (ch === ')' || ch === ']' || ch === '}') {
            if (depth > 0) {
                depth--;
            }
        } else if (ch === '\\' && i + 1 < len && (content[i + 1] === '\n' || content[i + 1] === '\r')) {
            i += 2;
            if (i < len && content[i - 1] === '\r' && content[i] === '\n') {
                i++;
            }
            continue;
        } else if (ch === '\n' && depth === 0) {
            return i;
        }
        i++;
    }
    return len;
}

/**
 * Extracts exact parameter identifier `TextSpan`s from a function header starting at
 * `funcStartOffset` without capturing any default value expressions (`SEC-006`).
 */
function extractFunctionParameterSpans(
    content: string,
    funcStartOffset: number,
    lineIndex: ReturnType<typeof buildLineOffsetIndex>
): { readonly functionNameSpan?: TextSpan; readonly params: readonly PytestBddFunctionParameterSpan[] } {
    const len = content.length;
    let cursor = funcStartOffset;
    if (isKeywordFollowedBySpace(content, cursor, 'async')) {
        cursor = skipWhitespaceAndComments(content, cursor + 5, len);
    }
    if (!isKeywordFollowedBySpace(content, cursor, 'def')) {
        return { params: Object.freeze([]) };
    }
    const nameStart = skipWhitespaceAndComments(content, cursor + 3, len);
    if (nameStart >= len || !isIdentStart(content[nameStart])) {
        return { params: Object.freeze([]) };
    }
    let nameEnd = nameStart + 1;
    while (nameEnd < len && isIdentPart(content[nameEnd])) {
        nameEnd++;
    }
    const functionNameSpan = makeSpan(lineIndex, nameStart, nameEnd);
    const openParen = skipWhitespaceAndComments(content, nameEnd, len);
    if (openParen >= len || content[openParen] !== '(') {
        return { functionNameSpan, params: Object.freeze([]) };
    }
    const closeParen = findMatchingCloseDelimiter(content, openParen, '(', ')');
    if (closeParen === -1) {
        return { functionNameSpan, params: Object.freeze([]) };
    }

    const rawArgs = splitPythonCallArguments(content, openParen + 1, closeParen);
    const params: PytestBddFunctionParameterSpan[] = [];
    for (const arg of rawArgs) {
        // Note: `splitPythonCallArguments` treats `a=1` as `{ keyword: 'a', valueStartOffset: ... }`,
        // so locate the identifier start accurately from the slice before `=` if `arg.keyword` is set.
        if (arg.keyword) {
            // Find `arg.keyword` immediately before `=` preceding `arg.valueStartOffset`
            let eqPos = arg.valueStartOffset - 1;
            while (eqPos > openParen && content[eqPos] !== '=') {
                eqPos--;
            }
            let kwEnd = eqPos;
            while (kwEnd > openParen && (content[kwEnd - 1] === ' ' || content[kwEnd - 1] === '\t' || content[kwEnd - 1] === '\n' || content[kwEnd - 1] === '\r')) {
                kwEnd--;
            }
            const kwStart = kwEnd - arg.keyword.length;
            if (kwStart > openParen && content.slice(kwStart, kwEnd) === arg.keyword) {
                params.push(
                    Object.freeze({
                        name: arg.keyword,
                        span: makeSpan(lineIndex, kwStart, kwEnd),
                        hasDefault: true
                    })
                );
            }
            continue;
        }

        let s = arg.valueStartOffset;
        const e = arg.valueEndOffset;
        while (s < e && (content[s] === '*' || content[s] === ' ' || content[s] === '\t')) {
            s++;
        }
        if (s >= e || content[s] === '/' || !isIdentStart(content[s])) {
            continue;
        }
        let idEnd = s + 1;
        while (idEnd < e && isIdentPart(content[idEnd])) {
            idEnd++;
        }
        const paramName = content.slice(s, idEnd);
        const afterName = content.slice(idEnd, e);
        const hasDefault = afterName.includes('=');
        params.push(
            Object.freeze({
                name: paramName,
                span: makeSpan(lineIndex, s, idEnd),
                hasDefault
            })
        );
    }

    return { functionNameSpan, params: Object.freeze(params) };
}

/**
 * Scans a Python function body starting immediately after the header `:` in strict
 * linear time to detect:
 * 1. Top-level `yield` / `yield from` (ignoring nested `def`/`class` bodies, strings, comments).
 * 2. Dynamic `getfixturevalue(` calls (never capturing arguments or values!).
 */
function scanFunctionBodySignals(
    content: string,
    headerEndOffset: number,
    defIndentWidth: number
): { readonly isYieldFixture: boolean; readonly hasDynamicInjection: boolean } {
    const len = content.length;
    let i = headerEndOffset;
    let isYieldFixture = false;
    let hasDynamicInjection = false;

    const scanLineSegmentForSignals = (segStart: number, segEnd: number, inNestedDef: boolean) => {
        let k = segStart;
        while (k < segEnd) {
            const c = content[k];
            if (c === '#') {
                break;
            }
            const prev = k > 0 ? content[k - 1] : '';
            if (c === '\'' || c === '"' || (!isIdentPart(prev) && scanPythonStringAt(content, k))) {
                const sLit = scanPythonStringAt(content, k);
                if (sLit) {
                    k = Math.min(segEnd, sLit.literalEndOffset);
                    continue;
                }
            }
            if (isIdentStart(c) && !isIdentPart(prev)) {
                let idEnd = k + 1;
                while (idEnd < segEnd && isIdentPart(content[idEnd])) {
                    idEnd++;
                }
                const word = content.slice(k, idEnd);
                if (!inNestedDef && word === 'yield') {
                    isYieldFixture = true;
                } else if (word === 'getfixturevalue') {
                    const after = skipWhitespaceAndComments(content, idEnd, segEnd);
                    if (after < segEnd && content[after] === '(') {
                        hasDynamicInjection = true;
                    }
                }
                k = idEnd;
                continue;
            }
            k++;
        }
    };

    // Handle single-line body (`def fx(): yield 1`)
    let nlIdx = content.indexOf('\n', i);
    if (nlIdx === -1) {
        nlIdx = len;
    }
    scanLineSegmentForSignals(i, nlIdx, false);
    i = nlIdx < len ? nlIdx + 1 : len;

    let nestedDefIndent: number | undefined;

    while (i < len) {
        const lineStart = i;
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

        const lineIndent = i - lineStart;
        if (lineIndent <= defIndentWidth) {
            break;
        }

        if (nestedDefIndent !== undefined && lineIndent <= nestedDefIndent) {
            nestedDefIndent = undefined;
        }

        // Skip multiline string literals cleanly
        const leadingStr = scanPythonStringAt(content, i);
        if (leadingStr) {
            i = leadingStr.literalEndOffset;
            while (i < len && content[i] !== '\n') {
                i++;
            }
            if (i < len) {
                i++;
            }
            continue;
        }

        const isNestedHeader =
            isKeywordFollowedBySpace(content, i, 'def') ||
            isKeywordFollowedBySpace(content, i, 'async') ||
            isKeywordFollowedBySpace(content, i, 'class');
        if (isNestedHeader && nestedDefIndent === undefined) {
            nestedDefIndent = lineIndent;
        }

        const logicalEnd = readLogicalLineEnd(content, i);
        scanLineSegmentForSignals(i, logicalEnd, nestedDefIndent !== undefined);
        i = logicalEnd < len && content[logicalEnd] === '\n' ? logicalEnd + 1 : logicalEnd;
    }

    return { isYieldFixture, hasDynamicInjection };
}

interface PendingMetaDecorators {
    fixture?: {
        readonly aliasName?: string;
        readonly nameSpan?: TextSpan;
        readonly scope: PytestBddFixtureScopeKind;
        readonly autouse: boolean;
        readonly isParametrized: boolean;
        readonly decoratorRange: TextSpan;
    };
    useFixtures: PytestBddUseFixtureRef[];
    hasDynamicUseFixtures: boolean;
}

/**
 * Extracts rich structural fixture metadata and function parameter spans from a Python
 * module without executing code or capturing any fixture return/param values (`SEC-006`).
 */
export function extractPytestBddModuleFixtureMetadata(
    content: string,
    stepDecorators?: readonly PytestBddStepDecorator[]
): PytestBddModuleFixtureMetadata {
    const lineIndex = buildLineOffsetIndex(content);
    const extractedSteps = stepDecorators ?? [];
    const bindingsExtraction = extractPytestBddModuleBindings(content);

    // Map function start line -> step decorators & scenario decorators
    const stepsByFnStartLine = new Map<number, PytestBddStepDecorator[]>();
    for (const dec of extractedSteps) {
        if (dec.functionRange) {
            const list = stepsByFnStartLine.get(dec.functionRange.startLine) ?? [];
            list.push(dec);
            stepsByFnStartLine.set(dec.functionRange.startLine, list);
        }
    }
    const scenarioFnStartLines = new Set<number>();
    for (const scDec of bindingsExtraction.scenarioDecorators) {
        if (scDec.functionRange) {
            scenarioFnStartLines.add(scDec.functionRange.startLine);
        }
    }

    const fixtureAliases = new Set<string>();
    const pytestModuleAliases = new Set<string>();
    const fixtures: PytestBddFixtureDeclarationMetadata[] = [];
    const functions: PytestBddFunctionSymbolRecord[] = [];
    let hasDynamicModuleInjection = false;

    let pending: PendingMetaDecorators = { useFixtures: [], hasDynamicUseFixtures: false };
    const resetPending = () => {
        pending = { useFixtures: [], hasDynamicUseFixtures: false };
    };

    const isFixtureDecoratorExpr = (expr: string): boolean => {
        const parts = expr.split('.').map(p => p.trim()).filter(Boolean);
        if (parts.length === 1) {
            return fixtureAliases.has(parts[0]);
        }
        if (parts.length === 2) {
            return pytestModuleAliases.has(parts[0]) && (parts[1] === 'fixture' || parts[1] === 'yield_fixture');
        }
        return false;
    };

    const isUseFixturesDecoratorExpr = (expr: string): boolean => {
        const parts = expr.split('.').map(p => p.trim()).filter(Boolean);
        return (
            parts.length === 3 &&
            pytestModuleAliases.has(parts[0]) &&
            parts[1] === 'mark' &&
            parts[2] === 'usefixtures'
        );
    };

    const len = content.length;
    let i = 0;

    while (i < len) {
        const lineStart = i;
        while (i < len && (content[i] === ' ' || content[i] === '\t')) {
            i++;
        }
        const indentWidth = i - lineStart;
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

        const leadStr = scanPythonStringAt(content, i);
        if (leadStr) {
            resetPending();
            i = leadStr.literalEndOffset;
            while (i < len && content[i] !== '\n') {
                i++;
            }
            if (i < len) {
                i++;
            }
            continue;
        }

        if (isKeywordFollowedBySpace(content, i, 'from') || isKeywordFollowedBySpace(content, i, 'import')) {
            resetPending();
            const stmtEnd = readLogicalLineEnd(content, i);
            const rawStmt = content.slice(i, stmtEnd).replace(/#[^\r\n]*/g, '').replace(/\\\r?\n/g, ' ').trim();
            if (rawStmt.startsWith('from ') || rawStmt.startsWith('from\t')) {
                const afterFrom = rawStmt.slice(5).trimStart();
                const importIdx = afterFrom.search(/\s+import\b/);
                if (importIdx > 0) {
                    const modName = afterFrom.slice(0, importIdx).trim();
                    const rest = afterFrom.slice(importIdx).replace(/^\s*import\b/, '').trim();
                    for (const item of parseImportItemsClause(rest)) {
                        fixtureAliases.delete(item.local);
                        pytestModuleAliases.delete(item.local);
                        if ((modName === 'pytest' || modName === '_pytest.fixtures') && (item.imported === 'fixture' || item.imported === 'yield_fixture')) {
                            fixtureAliases.add(item.local);
                        }
                    }
                }
            } else if (rawStmt.startsWith('import ') || rawStmt.startsWith('import\t')) {
                for (const item of parseImportItemsClause(rawStmt.slice(7).trim())) {
                    const localRoot = item.local === item.imported ? item.imported.split('.')[0] : item.local;
                    fixtureAliases.delete(localRoot);
                    pytestModuleAliases.delete(localRoot);
                    if (item.imported === 'pytest') {
                        pytestModuleAliases.add(localRoot);
                    }
                }
            }
            i = stmtEnd < len && content[stmtEnd] === '\n' ? stmtEnd + 1 : stmtEnd;
            continue;
        }

        if (ch === '@') {
            const decStart = i;
            const calleeStart = skipWhitespaceAndComments(content, i + 1, len);
            const ident = readQualifiedIdent(content, calleeStart, len);
            if (!ident) {
                while (i < len && content[i] !== '\n') {
                    i++;
                }
                if (i < len) {
                    i++;
                }
                continue;
            }
            const afterIdent = skipWhitespaceAndComments(content, ident.endOffset, len);
            let decEnd = ident.endOffset;
            let openParen = -1;
            let closeParen = -1;
            if (afterIdent < len && content[afterIdent] === '(') {
                openParen = afterIdent;
                closeParen = findMatchingCloseDelimiter(content, openParen, '(', ')');
                if (closeParen !== -1) {
                    decEnd = closeParen + 1;
                }
            }

            if (isFixtureDecoratorExpr(ident.text)) {
                let aliasName: string | undefined;
                let nameSpan: TextSpan | undefined;
                let scope: PytestBddFixtureScopeKind = 'function';
                let autouse = false;
                let isParametrized = false;

                if (openParen !== -1 && closeParen !== -1) {
                    const args = splitPythonCallArguments(content, openParen + 1, closeParen);
                    for (const arg of args) {
                        if (arg.keyword === 'name') {
                            const parsed = parseStaticStringExpression(
                                content,
                                arg.valueStartOffset,
                                arg.valueEndOffset,
                                lineIndex
                            );
                            if (parsed.kind === 'static' && parsed.value) {
                                aliasName = parsed.value;
                                nameSpan = parsed.patternSpan ?? parsed.literalSpan;
                            }
                        } else if (arg.keyword === 'scope') {
                            const parsed = parseStaticStringExpression(
                                content,
                                arg.valueStartOffset,
                                arg.valueEndOffset,
                                lineIndex
                            );
                            if (parsed.kind === 'static' && parsed.value && VALID_STATIC_SCOPES.has(parsed.value)) {
                                scope = parsed.value as PytestBddFixtureScopeKind;
                            } else {
                                scope = 'dynamic';
                            }
                        } else if (arg.keyword === 'autouse') {
                            autouse = arg.rawValue.trim() === 'True';
                        } else if (arg.keyword === 'params') {
                            // Record ONLY boolean presence — never capture parameter values (`SEC-006`)
                            isParametrized = true;
                        }
                    }
                }

                pending.fixture = {
                    ...(aliasName ? { aliasName } : {}),
                    ...(nameSpan ? { nameSpan } : {}),
                    scope,
                    autouse,
                    isParametrized,
                    decoratorRange: makeSpan(lineIndex, decStart, decEnd)
                };
            } else if (isUseFixturesDecoratorExpr(ident.text) && openParen !== -1 && closeParen !== -1) {
                const args = splitPythonCallArguments(content, openParen + 1, closeParen);
                for (const arg of args) {
                    if (arg.keyword || arg.rawValue.startsWith('*')) {
                        pending.hasDynamicUseFixtures = true;
                        continue;
                    }
                    const parsed = parseStaticStringExpression(
                        content,
                        arg.valueStartOffset,
                        arg.valueEndOffset,
                        lineIndex
                    );
                    if (parsed.kind === 'static' && parsed.value) {
                        pending.useFixtures.push(
                            Object.freeze({
                                name: parsed.value,
                                span: parsed.patternSpan ?? parsed.literalSpan ?? makeSpan(lineIndex, arg.valueStartOffset, arg.valueEndOffset)
                            })
                        );
                    } else {
                        pending.hasDynamicUseFixtures = true;
                    }
                }
            }

            i = decEnd;
            while (i < len && content[i] !== '\n') {
                i++;
            }
            if (i < len) {
                i++;
            }
            continue;
        }

        const fnTarget = parseFunctionHeaderAt(content, i, lineIndex);
        if (fnTarget) {
            if (indentWidth === 0) {
                fixtureAliases.delete(fnTarget.functionName);
                pytestModuleAliases.delete(fnTarget.functionName);

                const { functionNameSpan, params } = extractFunctionParameterSpans(content, i, lineIndex);
                const bodySignals = scanFunctionBodySignals(content, fnTarget.nextOffset, indentWidth);
                if (bodySignals.hasDynamicInjection || pending.hasDynamicUseFixtures) {
                    hasDynamicModuleInjection = true;
                }

                const fnStartLine = fnTarget.functionRange.startLine;
                const matchingStepDecs = stepsByFnStartLine.get(fnStartLine) ?? [];
                const isScenarioFn = scenarioFnStartLines.has(fnStartLine);

                if (pending.fixture) {
                    const fxDecl: PytestBddFixtureDeclarationMetadata = Object.freeze({
                        name: pending.fixture.aliasName ?? fnTarget.functionName,
                        ...(pending.fixture.aliasName && pending.fixture.aliasName !== fnTarget.functionName
                            ? { aliasName: pending.fixture.aliasName }
                            : {}),
                        functionName: fnTarget.functionName,
                        scope: pending.fixture.scope,
                        autouse: pending.fixture.autouse,
                        isParametrized: pending.fixture.isParametrized,
                        isYieldFixture: bodySignals.isYieldFixture,
                        isAsync: fnTarget.isAsync,
                        dependencies: Object.freeze(params.map(p => p.name)),
                        parameterSpans: params,
                        decoratorRange: pending.fixture.decoratorRange,
                        functionRange: fnTarget.functionRange,
                        nameSpan: pending.fixture.nameSpan ?? functionNameSpan ?? fnTarget.functionRange,
                        hasDynamicInjection: bodySignals.hasDynamicInjection
                    });
                    fixtures.push(fxDecl);
                    functions.push(
                        Object.freeze({
                            kind: 'fixture',
                            functionName: fnTarget.functionName,
                            functionRange: fnTarget.functionRange,
                            parameterSpans: params,
                            stepDecorators: Object.freeze([]),
                            fixtureMeta: fxDecl,
                            staticUseFixtures: Object.freeze([...pending.useFixtures]),
                            hasDynamicUseFixtures: pending.hasDynamicUseFixtures,
                            hasDynamicInjection: bodySignals.hasDynamicInjection
                        })
                    );
                } else if (matchingStepDecs.length > 0) {
                    functions.push(
                        Object.freeze({
                            kind: 'step',
                            functionName: fnTarget.functionName,
                            functionRange: fnTarget.functionRange,
                            parameterSpans: params,
                            stepDecorators: Object.freeze(matchingStepDecs),
                            staticUseFixtures: Object.freeze([...pending.useFixtures]),
                            hasDynamicUseFixtures: pending.hasDynamicUseFixtures,
                            hasDynamicInjection: bodySignals.hasDynamicInjection
                        })
                    );
                } else if (isScenarioFn) {
                    functions.push(
                        Object.freeze({
                            kind: 'scenario',
                            functionName: fnTarget.functionName,
                            functionRange: fnTarget.functionRange,
                            parameterSpans: params,
                            stepDecorators: Object.freeze([]),
                            staticUseFixtures: Object.freeze([...pending.useFixtures]),
                            hasDynamicUseFixtures: pending.hasDynamicUseFixtures,
                            hasDynamicInjection: bodySignals.hasDynamicInjection
                        })
                    );
                }
            }

            resetPending();
            i = fnTarget.nextOffset;
            while (i < len && content[i] !== '\n') {
                i++;
            }
            if (i < len) {
                i++;
            }
            continue;
        }

        resetPending();
        const lineEnd = readLogicalLineEnd(content, i);
        i = lineEnd < len && content[lineEnd] === '\n' ? lineEnd + 1 : lineEnd;
    }

    return Object.freeze({
        fixtures: Object.freeze(fixtures),
        functions: Object.freeze(functions),
        hasDynamicModuleInjection
    });
}

// ---------------------------------------------------------------------------
// 2. Project-Wide Fixture Intelligence Index & Classification
// ---------------------------------------------------------------------------

function spanContains(span: TextSpan, line: number, col: number): boolean {
    if (line < span.startLine || line > span.endLine) {
        return false;
    }
    if (line === span.startLine && col < span.startCol) {
        return false;
    }
    if (line === span.endLine && col > span.endCol) {
        return false;
    }
    return true;
}

/**
 * Builds a project-wide fixture intelligence index backed by an existing
 * `PytestBddVisibilityIndex` and the project's Python module sources.
 */
export function buildPytestBddFixtureIntelligenceIndex(
    visibilityIndex: PytestBddVisibilityIndex,
    moduleSourcesByUri: ReadonlyMap<string, string>
): PytestBddFixtureIntelligenceIndex {
    const normalizedSources = new Map<string, string>();
    for (const [rawUri, source] of moduleSourcesByUri.entries()) {
        const canonical = canonicalizeResourceUri(rawUri, visibilityIndex.uriOptions);
        if (canonical) {
            normalizedSources.set(canonical, source);
        }
    }

    const moduleMetadataByUri: Record<string, PytestBddModuleFixtureMetadata> = {};

    for (const [canonicalUri, indexedMod] of Object.entries(visibilityIndex.modulesByUri)) {
        const source = normalizedSources.get(canonicalUri) ?? '';
        moduleMetadataByUri[canonicalUri] = extractPytestBddModuleFixtureMetadata(
            source,
            indexedMod.stepDecorators
        );
    }

    return Object.freeze({
        projectRootCanonicalUri: visibilityIndex.projectRootCanonicalUri,
        visibilityIndex,
        moduleMetadataByUri: Object.freeze(moduleMetadataByUri),
        ...(visibilityIndex.uriOptions ? { uriOptions: visibilityIndex.uriOptions } : {})
    });
}

/**
 * Retrieves the extracted `PytestBddModuleFixtureMetadata` for `moduleUri`
 * (accepting either raw paths/URIs or canonical URIs).
 */
export function getModuleFixtureMetadata(
    fixtureIndex: PytestBddFixtureIntelligenceIndex,
    moduleUri: string
): PytestBddModuleFixtureMetadata | undefined {
    const canonical = canonicalizeResourceUri(moduleUri, fixtureIndex.uriOptions);
    return fixtureIndex.moduleMetadataByUri[canonical];
}

function findProducerDeclarationMeta(
    fixtureIndex: PytestBddFixtureIntelligenceIndex,
    producer: PytestBddScopedFixtureDefinition
): PytestBddFixtureDeclarationMetadata | undefined {
    if (!producer.sourceModuleCanonicalUri) {
        return undefined;
    }
    const modMeta = fixtureIndex.moduleMetadataByUri[producer.sourceModuleCanonicalUri];
    if (!modMeta) {
        return undefined;
    }
    return modMeta.fixtures.find(
        f =>
            f.name === producer.name &&
            (!producer.functionName || f.functionName === producer.functionName)
    );
}

function findTargetFixtureProducerInfo(
    fixtureIndex: PytestBddFixtureIntelligenceIndex,
    producer: PytestBddScopedFixtureDefinition
): PytestBddTargetFixtureProducerInfo | undefined {
    if (producer.origin !== 'step_target_fixture' || !producer.sourceModuleCanonicalUri) {
        return undefined;
    }
    const indexedMod = fixtureIndex.visibilityIndex.modulesByUri[producer.sourceModuleCanonicalUri];
    if (!indexedMod) {
        return undefined;
    }
    const dec = indexedMod.stepDecorators.find(
        d =>
            d.targetFixture === producer.name &&
            (!producer.functionName || d.functionName === producer.functionName)
    );
    if (!dec) {
        return undefined;
    }
    return Object.freeze({
        name: producer.name,
        stepType: dec.type,
        stepPattern: dec.pattern,
        parserKind: dec.parserKind,
        ...(dec.functionName ? { functionName: dec.functionName } : {}),
        decoratorRange: dec.decoratorRange,
        ...(dec.functionRange ? { functionRange: dec.functionRange } : {}),
        ...(dec.targetFixtureSpan ? { targetFixtureSpan: dec.targetFixtureSpan } : {}),
        sourceModuleCanonicalUri: indexedMod.canonicalUri,
        sourceRelativePath: indexedMod.relativePath
    });
}

function checkScopeMismatch(
    consumerMeta: PytestBddFixtureDeclarationMetadata | undefined,
    producerMeta: PytestBddFixtureDeclarationMetadata | undefined,
    producerName: string
): string | undefined {
    if (!consumerMeta || !producerMeta) {
        return undefined;
    }
    if (consumerMeta.scope === 'dynamic' || producerMeta.scope === 'dynamic') {
        return undefined;
    }
    const consumerRank = FIXTURE_SCOPE_LIFETIME_RANK[consumerMeta.scope];
    const producerRank = FIXTURE_SCOPE_LIFETIME_RANK[producerMeta.scope];
    if (consumerRank > producerRank) {
        return `ScopeMismatch: '${consumerMeta.name}' (${consumerMeta.scope} scope) depends on narrower fixture '${producerName}' (${producerMeta.scope} scope).`;
    }
    return undefined;
}

/**
 * Classifies a single parameter of a `@given`/`@when`/`@then`/`@step`, `@scenario`,
 * or `@pytest.fixture` function, strictly separating parser arguments, Gherkin
 * special fixtures (`datatable`/`docstring`), and scoped pytest/`target_fixture` fixtures.
 */
export function classifyPythonFunctionParameter(
    fixtureIndex: PytestBddFixtureIntelligenceIndex,
    moduleCanonicalUri: string,
    fnRecord: PytestBddFunctionSymbolRecord,
    param: PytestBddFunctionParameterSpan,
    scope?: PytestBddModuleVisibilityScope
): PytestBddParameterClassification {
    const modScope = scope ?? resolveModuleVisibilityScope(fixtureIndex.visibilityIndex, moduleCanonicalUri);
    const indexedMod = fixtureIndex.visibilityIndex.modulesByUri[moduleCanonicalUri];

    let mayBeParserArgument = false;

    // 1. Check parser arguments and Gherkin special fixtures for step functions
    if (fnRecord.kind === 'step' && indexedMod) {
        const compiledForFn = indexedMod.compiledSteps.filter(
            c =>
                c.decorator.functionRange &&
                c.decorator.functionRange.startLine === fnRecord.functionRange.startLine
        );

        const matchingParserKinds: string[] = [];
        const matchingPatterns: string[] = [];
        let firstDecoratorRange: TextSpan | undefined;
        let matchingConverter: PytestBddConverterInfo | undefined;

        for (const compiled of compiledForFn) {
            if (
                compiled.decorator.evaluationStatus === 'custom_parser' ||
                compiled.decorator.evaluationStatus === 'dynamic'
            ) {
                mayBeParserArgument = true;
            }
            const hasParam = compiled.parameters.some(p => p.name === param.name);
            if (hasParam) {
                if (!matchingParserKinds.includes(compiled.parserKind)) {
                    matchingParserKinds.push(compiled.parserKind);
                }
                matchingPatterns.push(compiled.decorator.pattern);
                if (!firstDecoratorRange) {
                    firstDecoratorRange = compiled.decorator.decoratorRange;
                }
                const conv = classifyPytestBddConverters(compiled.decorator).find(
                    c => c.paramName === param.name
                );
                if (conv && !matchingConverter) {
                    matchingConverter = conv;
                }
            }
        }

        if (matchingParserKinds.length > 0 && firstDecoratorRange) {
            return Object.freeze({
                role: 'parser_argument',
                paramName: param.name,
                paramSpan: param.span,
                parserKinds: Object.freeze(matchingParserKinds),
                stepPatterns: Object.freeze(matchingPatterns),
                ...(matchingConverter ? { converter: matchingConverter } : {}),
                decoratorRange: firstDecoratorRange
            });
        }

        if (param.name === 'datatable' || param.name === 'docstring') {
            return Object.freeze({
                role: 'gherkin_special',
                paramName: param.name,
                paramSpan: param.span,
                description: GHERKIN_SPECIAL_FIXTURES[param.name]
            });
        }
    }

    // 2. Resolve as pytest fixture / target_fixture within exact visibility scope
    const lookup = resolveFixtureInScope(modScope, param.name);
    if (lookup.status === 'resolved') {
        const producerMetadata = findProducerDeclarationMeta(fixtureIndex, lookup.fixture);
        const targetFixtureProducer = findTargetFixtureProducerInfo(fixtureIndex, lookup.fixture);
        const scopeMismatchWarning = checkScopeMismatch(
            fnRecord.fixtureMeta,
            producerMetadata,
            lookup.fixture.name
        );

        return Object.freeze({
            role: 'fixture',
            status: 'resolved',
            paramName: param.name,
            paramSpan: param.span,
            producer: lookup.fixture,
            ...(producerMetadata ? { producerMetadata } : {}),
            ...(targetFixtureProducer ? { targetFixtureProducer } : {}),
            shadowedDefinitions: lookup.shadowedDefinitions,
            dependencies: producerMetadata?.dependencies ?? lookup.fixture.params,
            ...(scopeMismatchWarning ? { scopeMismatchWarning } : {}),
            mayBeParserArgument,
            hasDynamicInjection:
                fnRecord.hasDynamicInjection ||
                fnRecord.hasDynamicUseFixtures ||
                Boolean(producerMetadata?.hasDynamicInjection)
        });
    }

    if (lookup.status === 'unknown_plugin_fixture') {
        return Object.freeze({
            role: 'fixture',
            status: 'unknown_plugin_fixture',
            paramName: param.name,
            paramSpan: param.span,
            unknownPlugins: lookup.unknownPlugins,
            dynamicPlugins: lookup.dynamicPlugins,
            mayBeParserArgument,
            hasDynamicInjection: fnRecord.hasDynamicInjection || fnRecord.hasDynamicUseFixtures,
            reason: lookup.reason
        });
    }

    if (mayBeParserArgument || fnRecord.hasDynamicInjection || fnRecord.hasDynamicUseFixtures) {
        const reasons: string[] = [];
        if (mayBeParserArgument) {
            reasons.push('step uses a custom or dynamic parser that may inject this parameter at runtime');
        }
        if (fnRecord.hasDynamicInjection || fnRecord.hasDynamicUseFixtures) {
            reasons.push('function uses dynamic fixture injection (getfixturevalue / dynamic usefixtures)');
        }
        return Object.freeze({
            role: 'fixture',
            status: 'uncertain',
            paramName: param.name,
            paramSpan: param.span,
            mayBeParserArgument,
            hasDynamicInjection: fnRecord.hasDynamicInjection || fnRecord.hasDynamicUseFixtures,
            reason: `Parameter '${param.name}' could not be resolved statically because ${reasons.join(' and ')}.`
        });
    }

    return Object.freeze({
        role: 'fixture',
        status: 'absent',
        paramName: param.name,
        paramSpan: param.span,
        mayBeParserArgument: false,
        hasDynamicInjection: false,
        reason: lookup.reason
    });
}

// ---------------------------------------------------------------------------
// 3. References, Position Inspection & Static Dependency Graph
// ---------------------------------------------------------------------------

/**
 * Finds all static consumers (step parameters, `@scenario` parameters, `@pytest.fixture`
 * dependencies, and `@pytest.mark.usefixtures` references) across the project that
 * resolve to the exact producer `(producerModuleUri, fixtureName)` — strictly honoring
 * `conftest.py` shadowing so shadowed subtrees never produce false references.
 */
export function findPytestBddFixtureReferences(
    fixtureIndex: PytestBddFixtureIntelligenceIndex,
    fixtureName: string,
    producerModuleUri: string | undefined,
    includeDeclaration = true
): readonly PytestBddFixtureReferenceLocation[] {
    const producerCanonical = producerModuleUri
        ? canonicalizeResourceUri(producerModuleUri, fixtureIndex.uriOptions)
        : undefined;
    const locations: PytestBddFixtureReferenceLocation[] = [];
    const seen = new Set<string>();

    const addLoc = (loc: PytestBddFixtureReferenceLocation) => {
        const k = `${loc.moduleCanonicalUri}:${loc.span.startLine}:${loc.span.startCol}:${loc.span.endLine}:${loc.span.endCol}`;
        if (!seen.has(k)) {
            seen.add(k);
            locations.push(Object.freeze(loc));
        }
    };

    const matchesProducer = (def: PytestBddScopedFixtureDefinition): boolean => {
        if (def.name !== fixtureName) {
            return false;
        }
        if (!producerCanonical) {
            return def.origin === 'builtin';
        }
        return def.sourceModuleCanonicalUri === producerCanonical;
    };

    // 1. Optional declaration location(s)
    if (includeDeclaration && producerCanonical) {
        const producerMod = fixtureIndex.visibilityIndex.modulesByUri[producerCanonical];
        const producerMeta = fixtureIndex.moduleMetadataByUri[producerCanonical];
        if (producerMod && producerMeta) {
            for (const fx of producerMeta.fixtures) {
                if (fx.name === fixtureName) {
                    addLoc({
                        moduleCanonicalUri: producerCanonical,
                        moduleRelativePath: producerMod.relativePath,
                        span: fx.nameSpan,
                        kind: 'declaration',
                        functionName: fx.functionName
                    });
                }
            }
            for (const dec of producerMod.stepDecorators) {
                if (dec.targetFixture === fixtureName) {
                    addLoc({
                        moduleCanonicalUri: producerCanonical,
                        moduleRelativePath: producerMod.relativePath,
                        span: dec.targetFixtureSpan ?? dec.decoratorRange,
                        kind: 'target_fixture_declaration',
                        functionName: dec.functionName
                    });
                }
            }
        }
    }

    // 2. Scan every module in the project using its exact visibility scope
    const sortedModUris = Object.keys(fixtureIndex.visibilityIndex.modulesByUri).sort();
    for (const modUri of sortedModUris) {
        const mod = fixtureIndex.visibilityIndex.modulesByUri[modUri];
        const meta = fixtureIndex.moduleMetadataByUri[modUri];
        if (!meta) {
            continue;
        }
        const scope = resolveModuleVisibilityScope(fixtureIndex.visibilityIndex, modUri);

        for (const fn of meta.functions) {
            // Parameter consumers
            for (const param of fn.parameterSpans) {
                if (param.name !== fixtureName) {
                    continue;
                }
                const classified = classifyPythonFunctionParameter(fixtureIndex, modUri, fn, param, scope);
                if (
                    classified.role === 'fixture' &&
                    classified.status === 'resolved' &&
                    matchesProducer(classified.producer)
                ) {
                    addLoc({
                        moduleCanonicalUri: modUri,
                        moduleRelativePath: mod.relativePath,
                        span: param.span,
                        kind: 'parameter_consumer',
                        functionName: fn.functionName
                    });
                }
            }

            // `@pytest.mark.usefixtures("name")` consumers
            for (const uf of fn.staticUseFixtures) {
                if (uf.name !== fixtureName) {
                    continue;
                }
                const lookup = resolveFixtureInScope(scope, uf.name);
                if (lookup.status === 'resolved' && matchesProducer(lookup.fixture)) {
                    addLoc({
                        moduleCanonicalUri: modUri,
                        moduleRelativePath: mod.relativePath,
                        span: uf.span,
                        kind: 'usefixtures_consumer',
                        functionName: fn.functionName
                    });
                }
            }
        }
    }

    return Object.freeze(locations);
}

/**
 * Inspects a 0-based `(line, col)` cursor position in a Python module and returns
 * structured fixture/parameter intelligence for Hover, Go to Definition, and References.
 */
export function inspectPositionInPythonModule(
    fixtureIndex: PytestBddFixtureIntelligenceIndex,
    moduleUri: string,
    line: number,
    col: number
): PytestBddPythonPositionInspection | undefined {
    const canonical = canonicalizeResourceUri(moduleUri, fixtureIndex.uriOptions);
    const mod = fixtureIndex.visibilityIndex.modulesByUri[canonical];
    const meta = fixtureIndex.moduleMetadataByUri[canonical];
    if (!mod || !meta) {
        return undefined;
    }

    const scope = resolveModuleVisibilityScope(fixtureIndex.visibilityIndex, canonical);

    // 1. Check function parameters first (highest specificity)
    for (const fn of meta.functions) {
        for (const param of fn.parameterSpans) {
            if (spanContains(param.span, line, col)) {
                const classification = classifyPythonFunctionParameter(
                    fixtureIndex,
                    canonical,
                    fn,
                    param,
                    scope
                );
                return Object.freeze({
                    kind: 'parameter',
                    functionRecord: fn,
                    classification
                });
            }
        }

        // 2. Check `@pytest.mark.usefixtures("...")` literals
        for (const uf of fn.staticUseFixtures) {
            if (spanContains(uf.span, line, col)) {
                const syntheticParam: PytestBddFunctionParameterSpan = {
                    name: uf.name,
                    span: uf.span,
                    hasDefault: false
                };
                const rawClass = classifyPythonFunctionParameter(
                    fixtureIndex,
                    canonical,
                    { ...fn, kind: 'scenario' },
                    syntheticParam,
                    scope
                );
                if (rawClass.role === 'fixture') {
                    return Object.freeze({
                        kind: 'usefixtures_reference',
                        ref: uf,
                        classification: rawClass
                    });
                }
            }
        }
    }

    // 3. Check `target_fixture="..."` on step decorators
    for (const dec of mod.stepDecorators) {
        if (dec.targetFixture && dec.targetFixtureSpan && spanContains(dec.targetFixtureSpan, line, col)) {
            const lookup = resolveFixtureInScope(scope, dec.targetFixture);
            const shadowed =
                lookup.status === 'resolved'
                    ? [
                          ...(lookup.fixture.sourceModuleCanonicalUri !== canonical ? [lookup.fixture] : []),
                          ...lookup.shadowedDefinitions.filter(
                              d => d.sourceModuleCanonicalUri !== canonical
                          )
                      ]
                    : [];
            const refs = findPytestBddFixtureReferences(fixtureIndex, dec.targetFixture, canonical, false);
            return Object.freeze({
                kind: 'target_fixture_declaration',
                producer: Object.freeze({
                    name: dec.targetFixture,
                    stepType: dec.type,
                    stepPattern: dec.pattern,
                    parserKind: dec.parserKind,
                    ...(dec.functionName ? { functionName: dec.functionName } : {}),
                    decoratorRange: dec.decoratorRange,
                    ...(dec.functionRange ? { functionRange: dec.functionRange } : {}),
                    targetFixtureSpan: dec.targetFixtureSpan,
                    sourceModuleCanonicalUri: canonical,
                    sourceRelativePath: mod.relativePath
                }),
                shadowedDefinitions: Object.freeze(shadowed),
                consumerCount: refs.length
            });
        }
    }

    // 4. Check `@pytest.fixture` declaration (name span, decorator range, or function header)
    for (const fx of meta.fixtures) {
        if (
            spanContains(fx.nameSpan, line, col) ||
            spanContains(fx.decoratorRange, line, col) ||
            spanContains(fx.functionRange, line, col)
        ) {
            const lookup = resolveFixtureInScope(scope, fx.name);
            const shadowed =
                lookup.status === 'resolved'
                    ? lookup.shadowedDefinitions.filter(
                          d =>
                              d.sourceModuleCanonicalUri !== canonical ||
                              d.functionName !== fx.functionName
                      )
                    : [];
            const refs = findPytestBddFixtureReferences(fixtureIndex, fx.name, canonical, false);
            return Object.freeze({
                kind: 'fixture_declaration',
                fixture: fx,
                sourceModuleCanonicalUri: canonical,
                sourceRelativePath: mod.relativePath,
                shadowedDefinitions: Object.freeze(shadowed),
                consumerCount: refs.length
            });
        }
    }

    return undefined;
}

/**
 * Computes the static transitive dependency graph of `fixtureName` starting from
 * `moduleUri`'s visibility scope, with cycle protection and zero value evaluation.
 */
export function getFixtureDependencyGraph(
    fixtureIndex: PytestBddFixtureIntelligenceIndex,
    moduleUri: string,
    fixtureName: string
): readonly PytestBddFixtureDependencyNode[] {
    const canonical = canonicalizeResourceUri(moduleUri, fixtureIndex.uriOptions);
    const scope = resolveModuleVisibilityScope(fixtureIndex.visibilityIndex, canonical);
    const visited = new Set<string>();
    const activeStack = new Set<string>();
    const nodes: PytestBddFixtureDependencyNode[] = [];

    const visit = (name: string) => {
        if (visited.has(name)) {
            return;
        }
        visited.add(name);
        activeStack.add(name);

        const lookup = resolveFixtureInScope(scope, name);
        if (lookup.status !== 'resolved') {
            nodes.push(
                Object.freeze({
                    name,
                    resolved: false,
                    dependencies: Object.freeze([])
                })
            );
            activeStack.delete(name);
            return;
        }

        const meta = findProducerDeclarationMeta(fixtureIndex, lookup.fixture);
        const deps = meta?.dependencies ?? lookup.fixture.params;
        let cycleDetected = false;
        for (const dep of deps) {
            if (activeStack.has(dep)) {
                cycleDetected = true;
            }
        }

        nodes.push(
            Object.freeze({
                name,
                resolved: true,
                ...(meta ? { scope: meta.scope } : {}),
                origin: lookup.fixture.origin,
                ...(lookup.fixture.sourceRelativePath
                    ? { sourceRelativePath: lookup.fixture.sourceRelativePath }
                    : {}),
                dependencies: Object.freeze([...deps]),
                ...(cycleDetected ? { cycleDetected: true } : {})
            })
        );

        for (const dep of deps) {
            if (!visited.has(dep)) {
                visit(dep);
            }
        }
        activeStack.delete(name);
    };

    visit(fixtureName.trim());
    return Object.freeze(nodes);
}
