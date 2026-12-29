import * as path from 'path';
import { TextSpan } from '../tokenizer';
import { SafeRegexExecOptions } from '../utils/safeRegex';
import {
    CanonicalUriOptions,
    canonicalizeResourceUri
} from '../utils/uriCanonicalizer';
import {
    PytestBddBindingGraph,
    getScenarioBindings
} from './pytestBddBindings';
import {
    PytestBddStepDecorator,
    buildLineOffsetIndex,
    extractPytestBddStepDecorators,
    findMatchingCloseDelimiter,
    isIdentPart,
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
    PytestBddCompiledStepPattern,
    PytestBddConverterCheck,
    compilePytestBddStepPattern,
    extractPytestBddModuleExtraTypes,
    isPytestBddKeywordCompatible,
    matchPytestBddStep
} from './pytestBddStepMatcher';

/**
 * Pure, zero-execution `pytest-bdd` fixture visibility, step scope isolation,
 * shadowing, and precedence resolver.
 *
 * Parity invariants aligned with pytest & `pytest-bdd`:
 * - Never assumes global step or fixture visibility across unrelated test modules
 *   or sibling `conftest.py` directories.
 * - Walks ancestor `conftest.py` files strictly from the test module's directory
 *   up to `projectRoot` (stopping at the project root for multi-root isolation).
 * - Resolves local imported fixtures/steps (both named and `from mod import *`,
 *   relative and project-rooted dotted paths, with cycle protection) and static
 *   `pytest_plugins` declarations.
 * - Marks dynamic `pytest_plugins` expressions and unresolved external plugin
 *   names explicitly as uncertain so unknown plugin fixtures and steps are clearly
 *   distinguished from definitively absent/undefined ones.
 * - Enforces pytest scope shadowing precedence: test module > nearest ancestor
 *   `conftest.py` > farther ancestor `conftest.py` > local `pytest_plugins` >
 *   built-in pytest/`pytest-bdd` fixtures. Same-tier overlapping matches produce
 *   true `ambiguous` results; nearer-scope overrides shadow ancestors without false
 *   ambiguity.
 * - Uses strict linear-time scanning with zero backtracking regexes.
 */

export type PytestBddVisibilityOrigin =
    | 'test_module'
    | 'imported_module'
    | 'conftest'
    | 'pytest_plugin_local'
    | 'step_target_fixture'
    | 'builtin';

export interface PytestBddExtractedFixture {
    /** Effective fixture name (`name="..."` kwarg when present, otherwise `functionName`). */
    readonly name: string;
    readonly functionName: string;
    readonly scope?: string;
    readonly autouse: boolean;
    readonly functionParams: readonly string[];
    readonly isAsync: boolean;
    readonly decoratorRange: TextSpan;
    readonly functionRange: TextSpan;
}

export interface PytestBddModuleImportItem {
    readonly imported: string;
    readonly local: string;
}

export interface PytestBddModuleImportRef {
    readonly kind: 'from' | 'import';
    /** Leading dot count for relative imports (`0` for absolute, `1` for `.`, `2` for `..`, etc.). */
    readonly relativeLevel: number;
    /** Module dotted name without leading dots (may be empty for `from . import foo`). */
    readonly moduleName: string;
    readonly isStarImport: boolean;
    readonly items: readonly PytestBddModuleImportItem[];
    readonly span: TextSpan;
}

export interface PytestBddPluginDeclaration {
    readonly evaluationStatus: 'static' | 'dynamic';
    readonly pluginModules: readonly string[];
    readonly rawExpression: string;
    readonly reason?: 'dynamic_expression' | 'interpolated_fstring' | 'empty_declaration';
    readonly span: TextSpan;
    readonly sourceModuleCanonicalUri?: string;
    readonly sourceRelativePath?: string;
}

export interface PytestBddModuleVisibilityExtraction {
    readonly fixtures: readonly PytestBddExtractedFixture[];
    readonly imports: readonly PytestBddModuleImportRef[];
    readonly pytestPlugins: readonly PytestBddPluginDeclaration[];
}

export interface PytestBddVisibilityModuleInput {
    readonly uri: string;
    /** Project-root-relative path (POSIX or platform separators). */
    readonly relativePath: string;
    readonly source: string;
}

export interface PytestBddVisibilityIndexInput {
    readonly projectRootUri: string;
    readonly modules: readonly PytestBddVisibilityModuleInput[];
    /** Optional plugin module names declared in pytest config (e.g., `-p my_plugin` in `addopts`). */
    readonly configPluginModules?: readonly string[];
    /** Optional dynamic plugin flag from config/CLI (e.g. unresolved plugin expressions). */
    readonly hasDynamicConfigPlugins?: boolean;
    readonly allowOutlinePlaceholders?: boolean;
    readonly uriOptions?: CanonicalUriOptions;
}

export interface PytestBddScopedFixtureDefinition {
    readonly name: string;
    readonly origin: PytestBddVisibilityOrigin;
    /** Lower rank = higher precedence (0 = test module, increasing outward to root conftest / plugins / builtin). */
    readonly tierRank: number;
    readonly sourceModuleCanonicalUri?: string;
    readonly sourceRelativePath?: string;
    readonly functionName?: string;
    readonly functionRange?: TextSpan;
    readonly decoratorRange?: TextSpan;
    readonly scope?: string;
    readonly autouse?: boolean;
    readonly params: readonly string[];
}

export interface PytestBddResolvedFixtureEntry {
    readonly name: string;
    readonly active: PytestBddScopedFixtureDefinition;
    readonly shadowedDefinitions: readonly PytestBddScopedFixtureDefinition[];
}

export type PytestBddFixtureLookupResult =
    | {
          readonly status: 'resolved';
          readonly fixture: PytestBddScopedFixtureDefinition;
          readonly shadowedDefinitions: readonly PytestBddScopedFixtureDefinition[];
      }
    | {
          readonly status: 'unknown_plugin_fixture';
          readonly fixtureName: string;
          readonly unknownPlugins: readonly string[];
          readonly dynamicPlugins: readonly PytestBddPluginDeclaration[];
          readonly reason: string;
      }
    | {
          readonly status: 'absent';
          readonly fixtureName: string;
          readonly reason: string;
      };

export interface PytestBddScopedStepDefinition {
    readonly origin: Exclude<PytestBddVisibilityOrigin, 'step_target_fixture' | 'builtin'>;
    /** Lower rank = higher precedence (nearer scope shadows farther ancestor scope). */
    readonly tierRank: number;
    readonly sourceModuleCanonicalUri: string;
    readonly sourceRelativePath: string;
    readonly compiled: PytestBddCompiledStepPattern;
    /** True when brought in via explicit named import (`from shared import step_fn`) rather than star import / conftest / plugin. */
    readonly viaNamedImport: boolean;
}

export interface PytestBddVisibilityTierSummary {
    readonly tierRank: number;
    readonly origin: PytestBddVisibilityOrigin;
    readonly moduleCanonicalUri?: string;
    readonly relativePath?: string;
    readonly fixtureCount: number;
    readonly stepCount: number;
}

export interface PytestBddModuleVisibilityScope {
    readonly projectRootCanonicalUri: string;
    readonly moduleCanonicalUri: string;
    readonly moduleRelativePath: string;
    readonly orderedTiers: readonly PytestBddVisibilityTierSummary[];
    readonly ancestorConftestUris: readonly string[];
    readonly resolvedLocalPluginUris: readonly string[];
    readonly visibleFixtures: Readonly<Record<string, PytestBddResolvedFixtureEntry>>;
    readonly visibleSteps: readonly PytestBddScopedStepDefinition[];
    readonly unknownPlugins: readonly string[];
    readonly dynamicPluginDeclarations: readonly PytestBddPluginDeclaration[];
    readonly hasUnknownOrDynamicPlugins: boolean;
}

export interface PytestBddScopedStepMatch {
    readonly definition: PytestBddScopedStepDefinition;
    readonly captures: Readonly<Record<string, string>>;
    readonly converterChecks: readonly PytestBddConverterCheck[];
    readonly hasOpaqueExtraTypes: boolean;
}

export type PytestBddScopedStepResolutionStatus =
    | 'resolved'
    | 'ambiguous'
    | 'uncertain'
    | 'undefined';

export interface PytestBddScopedStepResolution {
    readonly status: PytestBddScopedStepResolutionStatus;
    readonly winner?: PytestBddScopedStepMatch;
    /** All matches in the highest-precedence winning tier (length 1 when `resolved`, >=2 when `ambiguous`). */
    readonly matches: readonly PytestBddScopedStepMatch[];
    /** Matches from strictly lower-precedence ancestor/plugin tiers shadowed by `matches`. */
    readonly shadowedMatches: readonly PytestBddScopedStepMatch[];
    readonly uncertainDefinitions: readonly PytestBddScopedStepDefinition[];
    readonly unknownPlugins: readonly string[];
    readonly dynamicPlugins: readonly PytestBddPluginDeclaration[];
    readonly reasons: readonly string[];
}

export interface PytestBddIndexedVisibilityModule {
    readonly canonicalUri: string;
    readonly relativePath: string;
    readonly directory: string;
    readonly isConftest: boolean;
    readonly extraction: PytestBddModuleVisibilityExtraction;
    readonly stepDecorators: readonly PytestBddStepDecorator[];
    readonly compiledSteps: readonly PytestBddCompiledStepPattern[];
}

export interface PytestBddVisibilityIndex {
    readonly projectRootCanonicalUri: string;
    readonly modulesByUri: Readonly<Record<string, PytestBddIndexedVisibilityModule>>;
    readonly modulesByRelativePath: Readonly<Record<string, PytestBddIndexedVisibilityModule>>;
    readonly conftestByDirectory: Readonly<Record<string, PytestBddIndexedVisibilityModule>>;
    readonly configPluginModules: readonly string[];
    readonly hasDynamicConfigPlugins: boolean;
    readonly uriOptions?: CanonicalUriOptions;
}

export interface GherkinStepKeywordInput {
    readonly keyword: string;
    readonly text: string;
    /** Optional `@cucumber/messages` `StepKeywordType` (`Context` | `Action` | `Outcome` | `Conjunction` | `Unknown`). */
    readonly keywordType?: string;
}

export interface ResolvedGherkinStepKeyword {
    readonly originalKeyword: string;
    readonly effectiveKeyword: 'given' | 'when' | 'then';
    readonly inherited: boolean;
    readonly text: string;
}

export interface PytestBddBoundScenarioStepResolution {
    readonly moduleCanonicalUri: string;
    readonly moduleRelativePath: string;
    readonly steps: readonly {
        readonly step: ResolvedGherkinStepKeyword;
        readonly resolution: PytestBddScopedStepResolution;
    }[];
}

// ---------------------------------------------------------------------------
// Built-in pytest and pytest-bdd fixtures (always visible, lowest precedence)
// ---------------------------------------------------------------------------

export const BUILTIN_PYTEST_FIXTURES: readonly string[] = Object.freeze([
    'cache',
    'capfd',
    'capfdbinary',
    'caplog',
    'capsys',
    'capsysbinary',
    'capteesys',
    'datatable',
    'doctest_namespace',
    'docstring',
    'monkeypatch',
    'pytestbdd_strict_gherkin',
    'pytestconfig',
    'pytester',
    'record_property',
    'record_testsuite_property',
    'record_xml_attribute',
    'recwarn',
    'request',
    'testdir',
    'tmp_path',
    'tmp_path_factory',
    'tmpdir',
    'tmpdir_factory'
]);

const BUILTIN_PYTEST_FIXTURE_SET = new Set<string>(BUILTIN_PYTEST_FIXTURES);

// ---------------------------------------------------------------------------
// 1. Static Python Extractor (fixtures, imports, `pytest_plugins`)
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

function readLogicalStatementEnd(content: string, startOffset: number): number {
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

interface MutableFixtureImportState {
    fixtureAliases: Set<string>;
    pytestModuleAliases: Set<string>;
}

function createEmptyFixtureImportState(): MutableFixtureImportState {
    return {
        fixtureAliases: new Set(),
        pytestModuleAliases: new Set()
    };
}

function unbindFixtureLocalName(state: MutableFixtureImportState, local: string): void {
    state.fixtureAliases.delete(local);
    state.pytestModuleAliases.delete(local);
}

function parseImportStatement(
    rawStmt: string,
    span: TextSpan,
    fixtureImports: MutableFixtureImportState
): PytestBddModuleImportRef | undefined {
    const cleaned = rawStmt.replace(/#[^\r\n]*/g, '').replace(/\\\r?\n/g, ' ').trim();

    if (cleaned.startsWith('from ') || cleaned.startsWith('from\t')) {
        const afterFrom = cleaned.slice(5).trimStart();
        const importIdx = afterFrom.search(/\s+import\b/);
        if (importIdx <= 0) {
            return undefined;
        }
        const rawMod = afterFrom.slice(0, importIdx).trim();
        let relativeLevel = 0;
        while (relativeLevel < rawMod.length && rawMod[relativeLevel] === '.') {
            relativeLevel++;
        }
        const moduleName = rawMod.slice(relativeLevel).trim();
        const rest = afterFrom.slice(importIdx).replace(/^\s*import\b/, '').trim();
        const strippedParens = rest.replace(/[()]/g, ' ').trim();
        const isStarImport = strippedParens === '*';
        const items = isStarImport ? [] : parseImportItemsClause(rest);

        for (const item of items) {
            unbindFixtureLocalName(fixtureImports, item.local);
            if (relativeLevel === 0 && (moduleName === 'pytest' || moduleName === '_pytest.fixtures')) {
                if (item.imported === 'fixture' || item.imported === 'yield_fixture') {
                    fixtureImports.fixtureAliases.add(item.local);
                }
            }
        }

        return Object.freeze({
            kind: 'from',
            relativeLevel,
            moduleName,
            isStarImport,
            items: Object.freeze(items.map(it => Object.freeze({ imported: it.imported, local: it.local }))),
            span
        });
    }

    if (cleaned.startsWith('import ') || cleaned.startsWith('import\t')) {
        const rest = cleaned.slice(7).trim();
        const items = parseImportItemsClause(rest);
        for (const item of items) {
            const localRoot = item.local === item.imported ? item.imported.split('.')[0] : item.local;
            unbindFixtureLocalName(fixtureImports, localRoot);
            if (item.imported === 'pytest') {
                fixtureImports.pytestModuleAliases.add(localRoot);
            }
        }

        return Object.freeze({
            kind: 'import',
            relativeLevel: 0,
            moduleName: '',
            isStarImport: false,
            items: Object.freeze(items.map(it => Object.freeze({ imported: it.imported, local: it.local }))),
            span
        });
    }

    return undefined;
}

function isPytestFixtureDecorator(expr: string, state: MutableFixtureImportState): boolean {
    const parts = expr.split('.').map(p => p.trim()).filter(Boolean);
    if (parts.length === 1) {
        return state.fixtureAliases.has(parts[0]);
    }
    if (parts.length === 2) {
        return (
            state.pytestModuleAliases.has(parts[0]) &&
            (parts[1] === 'fixture' || parts[1] === 'yield_fixture')
        );
    }
    return false;
}

interface PendingFixtureDecorator {
    readonly customName?: string;
    readonly scope?: string;
    readonly autouse: boolean;
    readonly decoratorRange: TextSpan;
}

function parsePytestPluginsRhs(
    content: string,
    rhsStart: number,
    rhsEnd: number,
    stmtSpan: TextSpan,
    lineIndex: ReturnType<typeof buildLineOffsetIndex>
): PytestBddPluginDeclaration {
    const rawExpression = content.slice(rhsStart, rhsEnd).trim();
    const s = skipWhitespaceAndComments(content, rhsStart, rhsEnd);
    let e = rhsEnd;
    while (
        e > s &&
        (content[e - 1] === ' ' || content[e - 1] === '\t' || content[e - 1] === '\r' || content[e - 1] === '\n')
    ) {
        e--;
    }

    if (s >= e) {
        return Object.freeze({
            evaluationStatus: 'dynamic',
            pluginModules: Object.freeze([]),
            rawExpression,
            reason: 'empty_declaration',
            span: stmtSpan
        });
    }

    // Case 1: Single static string literal (`pytest_plugins = "my.plugin"`)
    const singleStr = parseStaticStringExpression(content, s, e, lineIndex);
    if (singleStr.kind === 'static' && singleStr.value !== undefined) {
        const val = singleStr.value.trim();
        return Object.freeze({
            evaluationStatus: 'static',
            pluginModules: Object.freeze(val ? [val] : []),
            rawExpression,
            span: stmtSpan
        });
    }
    if (singleStr.kind === 'interpolated_fstring') {
        return Object.freeze({
            evaluationStatus: 'dynamic',
            pluginModules: Object.freeze([]),
            rawExpression,
            reason: 'interpolated_fstring',
            span: stmtSpan
        });
    }

    // Case 2: Static list or tuple of string literals (`pytest_plugins = ["a.b", "c.d"]` or `("a.b",)`)
    const openCh = content[s];
    if (openCh === '[' || openCh === '(') {
        const closeCh = openCh === '[' ? ']' : ')';
        const closeIdx = findMatchingCloseDelimiter(content, s, openCh, closeCh);
        if (closeIdx === e - 1) {
            const elements = splitPythonCallArguments(content, s + 1, closeIdx);
            const resolved: string[] = [];
            let hasDynamicElement = false;
            let hasFString = false;

            for (const el of elements) {
                if (el.rawValue.startsWith('*')) {
                    hasDynamicElement = true;
                    continue;
                }
                const parsed = parseStaticStringExpression(
                    content,
                    el.valueStartOffset,
                    el.valueEndOffset,
                    lineIndex
                );
                if (parsed.kind === 'static' && parsed.value !== undefined) {
                    const trimmed = parsed.value.trim();
                    if (trimmed) {
                        resolved.push(trimmed);
                    }
                } else {
                    hasDynamicElement = true;
                    if (parsed.kind === 'interpolated_fstring') {
                        hasFString = true;
                    }
                }
            }

            if (hasDynamicElement) {
                return Object.freeze({
                    evaluationStatus: 'dynamic',
                    pluginModules: Object.freeze(resolved),
                    rawExpression,
                    reason: hasFString ? 'interpolated_fstring' : 'dynamic_expression',
                    span: stmtSpan
                });
            }

            return Object.freeze({
                evaluationStatus: 'static',
                pluginModules: Object.freeze(resolved),
                rawExpression,
                span: stmtSpan
            });
        }
    }

    return Object.freeze({
        evaluationStatus: 'dynamic',
        pluginModules: Object.freeze([]),
        rawExpression,
        reason: 'dynamic_expression',
        span: stmtSpan
    });
}

/**
 * Extracts `@pytest.fixture` declarations, module imports, and `pytest_plugins`
 * declarations from a Python source file without executing user code.
 */
export function extractPytestBddModuleVisibilityInfo(
    content: string
): PytestBddModuleVisibilityExtraction {
    const lineIndex = buildLineOffsetIndex(content);
    const fixtureImports = createEmptyFixtureImportState();
    const fixtures: PytestBddExtractedFixture[] = [];
    const imports: PytestBddModuleImportRef[] = [];
    const pytestPlugins: PytestBddPluginDeclaration[] = [];
    let pendingFixture: PendingFixtureDecorator | undefined;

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

        // Skip top-level docstrings/strings cleanly
        const leadingStr = scanPythonStringAt(content, i);
        if (leadingStr) {
            pendingFixture = undefined;
            i = leadingStr.literalEndOffset;
            while (i < len && content[i] !== '\n') {
                i++;
            }
            if (i < len) {
                i++;
            }
            continue;
        }

        // Import statement
        if (isKeywordFollowedBySpace(content, i, 'from') || isKeywordFollowedBySpace(content, i, 'import')) {
            pendingFixture = undefined;
            const stmtEnd = readLogicalStatementEnd(content, i);
            const stmtSpan = makeSpan(lineIndex, i, stmtEnd);
            const parsedImport = parseImportStatement(content.slice(i, stmtEnd), stmtSpan, fixtureImports);
            if (parsedImport && indentWidth === 0) {
                imports.push(parsedImport);
            }
            i = stmtEnd < len && content[stmtEnd] === '\n' ? stmtEnd + 1 : stmtEnd;
            continue;
        }

        // Decorator (`@pytest.fixture` / `@pytest.fixture(...)`)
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

            if (isPytestFixtureDecorator(ident.text, fixtureImports)) {
                let customName: string | undefined;
                let scope: string | undefined;
                let autouse = false;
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
                                customName = parsed.value;
                            }
                        } else if (arg.keyword === 'scope') {
                            const parsed = parseStaticStringExpression(
                                content,
                                arg.valueStartOffset,
                                arg.valueEndOffset,
                                lineIndex
                            );
                            if (parsed.kind === 'static' && parsed.value) {
                                scope = parsed.value;
                            }
                        } else if (arg.keyword === 'autouse') {
                            autouse = arg.rawValue.trim() === 'True';
                        }
                    }
                }
                pendingFixture = {
                    ...(customName ? { customName } : {}),
                    ...(scope ? { scope } : {}),
                    autouse,
                    decoratorRange: makeSpan(lineIndex, decStart, decEnd)
                };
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

        // Function definition
        const fnTarget = parseFunctionHeaderAt(content, i, lineIndex);
        if (fnTarget) {
            if (indentWidth === 0) {
                unbindFixtureLocalName(fixtureImports, fnTarget.functionName);
            }
            if (pendingFixture && indentWidth === 0) {
                fixtures.push(
                    Object.freeze({
                        name: pendingFixture.customName ?? fnTarget.functionName,
                        functionName: fnTarget.functionName,
                        ...(pendingFixture.scope ? { scope: pendingFixture.scope } : {}),
                        autouse: pendingFixture.autouse,
                        functionParams: fnTarget.functionParams,
                        isAsync: fnTarget.isAsync,
                        decoratorRange: pendingFixture.decoratorRange,
                        functionRange: fnTarget.functionRange
                    })
                );
            }
            pendingFixture = undefined;
            i = fnTarget.nextOffset;
            while (i < len && content[i] !== '\n') {
                i++;
            }
            if (i < len) {
                i++;
            }
            continue;
        }

        pendingFixture = undefined;

        // Top-level `pytest_plugins = ...` (or local variable shadowing)
        if (indentWidth === 0) {
            const lhs = readQualifiedIdent(content, i, len);
            if (lhs && !lhs.text.includes('.')) {
                const afterLhs = skipWhitespaceAndComments(content, lhs.endOffset, len);
                if (
                    afterLhs < len &&
                    content[afterLhs] === '=' &&
                    (afterLhs + 1 >= len || content[afterLhs + 1] !== '=')
                ) {
                    unbindFixtureLocalName(fixtureImports, lhs.text);
                    const stmtEnd = readLogicalStatementEnd(content, i);
                    if (lhs.text === 'pytest_plugins') {
                        const rhsStart = skipWhitespaceAndComments(content, afterLhs + 1, stmtEnd);
                        const stmtSpan = makeSpan(lineIndex, i, stmtEnd);
                        pytestPlugins.push(
                            parsePytestPluginsRhs(content, rhsStart, stmtEnd, stmtSpan, lineIndex)
                        );
                    }
                    i = stmtEnd < len && content[stmtEnd] === '\n' ? stmtEnd + 1 : stmtEnd;
                    continue;
                }
            }
        }

        // Advance cleanly to next line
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

    return Object.freeze({
        fixtures: Object.freeze(fixtures),
        imports: Object.freeze(imports),
        pytestPlugins: Object.freeze(pytestPlugins)
    });
}

// ---------------------------------------------------------------------------
// 2. Project-Scoped Visibility Index & Ancestor / Import / Plugin Resolution
// ---------------------------------------------------------------------------

function normalizeRelativePosix(rawPath: string): string {
    const posix = rawPath.replace(/\\/g, '/').trim();
    if (!posix) {
        return '';
    }
    const normalized = path.posix.normalize(posix);
    if (normalized === '.' || normalized === './') {
        return '';
    }
    return normalized.replace(/^\/+/, '').replace(/\/+$/, '');
}

function getRelativeDirectory(relativePath: string): string {
    const dir = path.posix.dirname(relativePath);
    return dir === '.' ? '' : dir;
}

function getAncestorDirectoriesNearestFirst(dir: string): string[] {
    const dirs: string[] = [];
    let current = dir;
    while (true) {
        dirs.push(current);
        if (!current) {
            break;
        }
        const parent = path.posix.dirname(current);
        current = parent === '.' || parent === current ? '' : parent;
    }
    return dirs;
}

function resolveDottedModulePath(
    dottedName: string,
    modulesByRelativePath: Readonly<Record<string, PytestBddIndexedVisibilityModule>>,
    baseDir = ''
): PytestBddIndexedVisibilityModule | undefined {
    const clean = dottedName.trim().replace(/^\.+|\.+$/g, '');
    if (!clean) {
        return undefined;
    }
    const segPath = clean.split('.').filter(Boolean).join('/');
    if (!segPath) {
        return undefined;
    }

    const candidates: string[] = [];
    if (baseDir) {
        const joined = path.posix.normalize(path.posix.join(baseDir, segPath));
        if (!joined.startsWith('..')) {
            candidates.push(`${joined}.py`, `${joined}/__init__.py`);
        }
    }
    candidates.push(`${segPath}.py`, `${segPath}/__init__.py`);
    // Also support common `src/` layout when resolving project-rooted dotted paths
    if (!baseDir) {
        candidates.push(`src/${segPath}.py`, `src/${segPath}/__init__.py`);
    }

    for (const candidate of candidates) {
        const found = modulesByRelativePath[candidate];
        if (found) {
            return found;
        }
    }
    return undefined;
}

function resolveRelativeBaseDir(fromDir: string, relativeLevel: number): string | undefined {
    if (relativeLevel <= 1) {
        return fromDir;
    }
    let current = fromDir;
    for (let step = 1; step < relativeLevel; step++) {
        if (!current) {
            // Attempting to climb above project root -> outside project boundary
            return undefined;
        }
        const parent = path.posix.dirname(current);
        current = parent === '.' ? '' : parent;
    }
    return current;
}

/**
 * Builds a project-scoped visibility index for all Python modules and `conftest.py`
 * files within a single project root (never crossing multi-root boundaries).
 */
export function buildPytestBddVisibilityIndex(
    input: PytestBddVisibilityIndexInput
): PytestBddVisibilityIndex {
    const uriOptions = input.uriOptions;
    const projectRootCanonicalUri = canonicalizeResourceUri(input.projectRootUri, uriOptions);
    if (!projectRootCanonicalUri) {
        throw new Error('projectRootUri must be a non-empty URI or path.');
    }

    const modulesByUri: Record<string, PytestBddIndexedVisibilityModule> = {};
    const modulesByRelativePath: Record<string, PytestBddIndexedVisibilityModule> = {};
    const conftestByDirectory: Record<string, PytestBddIndexedVisibilityModule> = {};

    const sortedInputs = [...input.modules]
        .map(m => ({
            canonicalUri: canonicalizeResourceUri(m.uri, uriOptions),
            relativePath: normalizeRelativePosix(m.relativePath),
            source: m.source
        }))
        .filter(m => Boolean(m.canonicalUri && m.relativePath && !m.relativePath.startsWith('..')))
        .sort((a, b) => a.relativePath.localeCompare(b.relativePath));

    for (const mod of sortedInputs) {
        const extraction = extractPytestBddModuleVisibilityInfo(mod.source);
        const stepExtraction = extractPytestBddStepDecorators(mod.source);
        const moduleExtraTypes = extractPytestBddModuleExtraTypes(mod.source);
        const compiledSteps = stepExtraction.decorators.map(dec =>
            compilePytestBddStepPattern(dec, {
                moduleExtraTypes,
                allowOutlinePlaceholders: input.allowOutlinePlaceholders
            })
        );

        const directory = getRelativeDirectory(mod.relativePath);
        const baseName = path.posix.basename(mod.relativePath).toLowerCase();
        const isConftest = baseName === 'conftest.py';

        const indexed: PytestBddIndexedVisibilityModule = Object.freeze({
            canonicalUri: mod.canonicalUri,
            relativePath: mod.relativePath,
            directory,
            isConftest,
            extraction,
            stepDecorators: stepExtraction.decorators,
            compiledSteps: Object.freeze(compiledSteps)
        });

        modulesByUri[mod.canonicalUri] = indexed;
        modulesByRelativePath[mod.relativePath] = indexed;
        if (isConftest) {
            conftestByDirectory[directory] = indexed;
        }
    }

    const configPluginModules = Array.from(
        new Set((input.configPluginModules ?? []).map(p => p.trim()).filter(Boolean))
    ).sort();

    return Object.freeze({
        projectRootCanonicalUri,
        modulesByUri: Object.freeze(modulesByUri),
        modulesByRelativePath: Object.freeze(modulesByRelativePath),
        conftestByDirectory: Object.freeze(conftestByDirectory),
        configPluginModules: Object.freeze(configPluginModules),
        hasDynamicConfigPlugins: Boolean(input.hasDynamicConfigPlugins),
        ...(uriOptions ? { uriOptions } : {})
    });
}

function addFixtureCandidate(
    fixtureMap: Map<string, PytestBddScopedFixtureDefinition[]>,
    def: PytestBddScopedFixtureDefinition
): void {
    const existing = fixtureMap.get(def.name);
    if (existing) {
        // Avoid duplicating the exact same fixture declaration
        if (
            existing.some(
                e =>
                    e.sourceModuleCanonicalUri === def.sourceModuleCanonicalUri &&
                    e.functionName === def.functionName &&
                    e.origin === def.origin &&
                    e.tierRank === def.tierRank
            )
        ) {
            return;
        }
        existing.push(def);
    } else {
        fixtureMap.set(def.name, [def]);
    }
}

/**
 * Resolves the exact fixture and step visibility scope for a single Python test
 * module (or `conftest.py`) inside a `PytestBddVisibilityIndex`:
 * - Tier 0: The test module itself (own fixtures, steps, `target_fixture`s)
 * - Tier 1: Directly imported local fixtures/steps in the test module
 * - Tier 2..K: Ancestor `conftest.py` files from nearest directory up to project root
 *   (each including its own direct local imports, strictly excluding sibling conftests!)
 * - Tier K+1: Statically declared local `pytest_plugins` modules
 * - Tier K+2: Built-in pytest / `pytest-bdd` fixtures
 */
export function resolveModuleVisibilityScope(
    index: PytestBddVisibilityIndex,
    moduleUri: string
): PytestBddModuleVisibilityScope {
    const canonical = canonicalizeResourceUri(moduleUri, index.uriOptions);
    const targetMod = index.modulesByUri[canonical];

    const orderedTiers: PytestBddVisibilityTierSummary[] = [];
    const fixtureCandidates = new Map<string, PytestBddScopedFixtureDefinition[]>();
    const visibleSteps: PytestBddScopedStepDefinition[] = [];
    const seenStepKeys = new Set<string>();
    const ancestorConftestUris: string[] = [];
    const resolvedLocalPluginUris: string[] = [];
    const unknownPluginsSet = new Set<string>();
    const dynamicPluginDeclarations: PytestBddPluginDeclaration[] = [];

    const addScopedStep = (entry: PytestBddScopedStepDefinition) => {
        const key = `${entry.sourceModuleCanonicalUri}::${entry.compiled.decorator.decoratorRange.startLine}:${entry.compiled.decorator.decoratorRange.startCol}::${entry.tierRank}`;
        if (seenStepKeys.has(key)) {
            return;
        }
        seenStepKeys.add(key);
        visibleSteps.push(Object.freeze(entry));
    };

    const collectModuleContents = (
        mod: PytestBddIndexedVisibilityModule,
        tierRank: number,
        origin: Exclude<PytestBddVisibilityOrigin, 'step_target_fixture' | 'builtin'>,
        filter?: {
            readonly importedSymbolMap?: ReadonlyMap<string, string>; // importedName -> localAlias
            readonly viaNamedImport?: boolean;
        }
    ): { fixtureCount: number; stepCount: number } => {
        let fixtureCount = 0;
        let stepCount = 0;

        for (const fx of mod.extraction.fixtures) {
            if (filter?.importedSymbolMap) {
                const localAlias =
                    filter.importedSymbolMap.get(fx.functionName) ??
                    filter.importedSymbolMap.get(fx.name);
                if (!localAlias) {
                    continue;
                }
                addFixtureCandidate(fixtureCandidates, {
                    name: fx.name !== fx.functionName ? fx.name : localAlias,
                    origin,
                    tierRank,
                    sourceModuleCanonicalUri: mod.canonicalUri,
                    sourceRelativePath: mod.relativePath,
                    functionName: fx.functionName,
                    functionRange: fx.functionRange,
                    decoratorRange: fx.decoratorRange,
                    ...(fx.scope ? { scope: fx.scope } : {}),
                    autouse: fx.autouse,
                    params: fx.functionParams
                });
                fixtureCount++;
            } else {
                addFixtureCandidate(fixtureCandidates, {
                    name: fx.name,
                    origin,
                    tierRank,
                    sourceModuleCanonicalUri: mod.canonicalUri,
                    sourceRelativePath: mod.relativePath,
                    functionName: fx.functionName,
                    functionRange: fx.functionRange,
                    decoratorRange: fx.decoratorRange,
                    ...(fx.scope ? { scope: fx.scope } : {}),
                    autouse: fx.autouse,
                    params: fx.functionParams
                });
                fixtureCount++;
            }
        }

        for (const compiled of mod.compiledSteps) {
            const dec = compiled.decorator;
            if (filter?.importedSymbolMap) {
                if (!dec.functionName || !filter.importedSymbolMap.has(dec.functionName)) {
                    continue;
                }
            }
            addScopedStep({
                origin,
                tierRank,
                sourceModuleCanonicalUri: mod.canonicalUri,
                sourceRelativePath: mod.relativePath,
                compiled,
                viaNamedImport: Boolean(filter?.viaNamedImport)
            });
            stepCount++;

            if (dec.targetFixture) {
                addFixtureCandidate(fixtureCandidates, {
                    name: dec.targetFixture,
                    origin: 'step_target_fixture',
                    tierRank,
                    sourceModuleCanonicalUri: mod.canonicalUri,
                    sourceRelativePath: mod.relativePath,
                    functionName: dec.functionName,
                    functionRange: dec.functionRange,
                    decoratorRange: dec.decoratorRange,
                    params: dec.functionParams
                });
                fixtureCount++;
            }
        }

        return { fixtureCount, stepCount };
    };

    const collectLocalImports = (
        ownerMod: PytestBddIndexedVisibilityModule,
        importTierRank: number,
        visitedImportUris: Set<string>
    ) => {
        for (const imp of ownerMod.extraction.imports) {
            if (imp.kind !== 'from') {
                continue;
            }
            const baseDir =
                imp.relativeLevel > 0
                    ? resolveRelativeBaseDir(ownerMod.directory, imp.relativeLevel)
                    : '';
            if (baseDir === undefined) {
                continue;
            }

            // Case A: `from . import submod` (moduleName is empty, items name sibling submodules)
            if (!imp.moduleName && imp.relativeLevel > 0) {
                for (const item of imp.items) {
                    const resolvedMod = resolveDottedModulePath(
                        item.imported,
                        index.modulesByRelativePath,
                        baseDir
                    );
                    if (resolvedMod && !visitedImportUris.has(resolvedMod.canonicalUri)) {
                        // Importing a submodule object itself doesn't inject its fixtures into namespace
                        continue;
                    }
                }
                continue;
            }

            const resolvedMod = resolveDottedModulePath(
                imp.moduleName,
                index.modulesByRelativePath,
                baseDir
            );
            if (!resolvedMod || resolvedMod.canonicalUri === ownerMod.canonicalUri) {
                continue;
            }
            if (visitedImportUris.has(resolvedMod.canonicalUri)) {
                continue;
            }
            visitedImportUris.add(resolvedMod.canonicalUri);

            if (imp.isStarImport) {
                const counts = collectModuleContents(resolvedMod, importTierRank, 'imported_module');
                if (counts.fixtureCount > 0 || counts.stepCount > 0) {
                    orderedTiers.push(
                        Object.freeze({
                            tierRank: importTierRank,
                            origin: 'imported_module',
                            moduleCanonicalUri: resolvedMod.canonicalUri,
                            relativePath: resolvedMod.relativePath,
                            fixtureCount: counts.fixtureCount,
                            stepCount: counts.stepCount
                        })
                    );
                }
                // Follow transitive `from ... import *` safely with cycle guard
                collectLocalImports(resolvedMod, importTierRank, visitedImportUris);
            } else if (imp.items.length > 0) {
                const symMap = new Map<string, string>();
                for (const item of imp.items) {
                    symMap.set(item.imported, item.local);
                }
                const counts = collectModuleContents(resolvedMod, importTierRank, 'imported_module', {
                    importedSymbolMap: symMap,
                    viaNamedImport: true
                });
                if (counts.fixtureCount > 0 || counts.stepCount > 0) {
                    orderedTiers.push(
                        Object.freeze({
                            tierRank: importTierRank,
                            origin: 'imported_module',
                            moduleCanonicalUri: resolvedMod.canonicalUri,
                            relativePath: resolvedMod.relativePath,
                            fixtureCount: counts.fixtureCount,
                            stepCount: counts.stepCount
                        })
                    );
                }
            }
        }
    };

    const collectedPluginModuleNames: string[] = [...index.configPluginModules];

    const recordPluginDeclarations = (mod: PytestBddIndexedVisibilityModule) => {
        for (const decl of mod.extraction.pytestPlugins) {
            if (decl.evaluationStatus === 'dynamic') {
                dynamicPluginDeclarations.push(
                    Object.freeze({
                        ...decl,
                        sourceModuleCanonicalUri: mod.canonicalUri,
                        sourceRelativePath: mod.relativePath
                    })
                );
            }
            for (const pluginModName of decl.pluginModules) {
                collectedPluginModuleNames.push(pluginModName);
            }
        }
    };

    let nextTierRank = 0;

    if (targetMod) {
        // Tier 0: Target test module itself
        const ownTierRank = nextTierRank++;
        const ownCounts = collectModuleContents(targetMod, ownTierRank, 'test_module');
        orderedTiers.push(
            Object.freeze({
                tierRank: ownTierRank,
                origin: 'test_module',
                moduleCanonicalUri: targetMod.canonicalUri,
                relativePath: targetMod.relativePath,
                fixtureCount: ownCounts.fixtureCount,
                stepCount: ownCounts.stepCount
            })
        );
        recordPluginDeclarations(targetMod);

        // Tier 1: Direct local imports inside the target test module
        const importTierRank = nextTierRank++;
        collectLocalImports(targetMod, importTierRank, new Set<string>([targetMod.canonicalUri]));

        // Tier 2..K: Ancestor `conftest.py` files from nearest directory up to project root
        const ancestorDirs = getAncestorDirectoriesNearestFirst(targetMod.directory);
        for (const dir of ancestorDirs) {
            const conftest = index.conftestByDirectory[dir];
            if (!conftest || conftest.canonicalUri === targetMod.canonicalUri) {
                continue;
            }
            ancestorConftestUris.push(conftest.canonicalUri);
            const conftestRank = nextTierRank++;
            const counts = collectModuleContents(conftest, conftestRank, 'conftest');
            orderedTiers.push(
                Object.freeze({
                    tierRank: conftestRank,
                    origin: 'conftest',
                    moduleCanonicalUri: conftest.canonicalUri,
                    relativePath: conftest.relativePath,
                    fixtureCount: counts.fixtureCount,
                    stepCount: counts.stepCount
                })
            );
            recordPluginDeclarations(conftest);
            // Imports inside this `conftest.py` inherit this conftest's scope rank
            collectLocalImports(conftest, conftestRank, new Set<string>([conftest.canonicalUri]));
        }
    }

    // Tier K+1: Statically declared `pytest_plugins` (local project modules vs external plugins)
    const pluginTierRank = nextTierRank++;
    const seenPlugins = new Set<string>();
    const pluginQueue = [...collectedPluginModuleNames];
    while (pluginQueue.length > 0) {
        const pluginName = pluginQueue.shift()!;
        if (!pluginName || seenPlugins.has(pluginName)) {
            continue;
        }
        seenPlugins.add(pluginName);

        const localPluginMod = resolveDottedModulePath(pluginName, index.modulesByRelativePath);
        if (localPluginMod) {
            resolvedLocalPluginUris.push(localPluginMod.canonicalUri);
            const counts = collectModuleContents(localPluginMod, pluginTierRank, 'pytest_plugin_local');
            orderedTiers.push(
                Object.freeze({
                    tierRank: pluginTierRank,
                    origin: 'pytest_plugin_local',
                    moduleCanonicalUri: localPluginMod.canonicalUri,
                    relativePath: localPluginMod.relativePath,
                    fixtureCount: counts.fixtureCount,
                    stepCount: counts.stepCount
                })
            );
            // Local plugins can declare nested `pytest_plugins` or imports
            for (const nestedDecl of localPluginMod.extraction.pytestPlugins) {
                if (nestedDecl.evaluationStatus === 'dynamic') {
                    dynamicPluginDeclarations.push(
                        Object.freeze({
                            ...nestedDecl,
                            sourceModuleCanonicalUri: localPluginMod.canonicalUri,
                            sourceRelativePath: localPluginMod.relativePath
                        })
                    );
                }
                for (const nestedMod of nestedDecl.pluginModules) {
                    if (!seenPlugins.has(nestedMod)) {
                        pluginQueue.push(nestedMod);
                    }
                }
            }
            collectLocalImports(
                localPluginMod,
                pluginTierRank,
                new Set<string>([localPluginMod.canonicalUri])
            );
        } else {
            unknownPluginsSet.add(pluginName);
        }
    }

    // Tier K+2: Built-in pytest & pytest-bdd fixtures (lowest precedence so user overrides always shadow them)
    const builtinTierRank = nextTierRank++;
    for (const builtinName of BUILTIN_PYTEST_FIXTURES) {
        addFixtureCandidate(fixtureCandidates, {
            name: builtinName,
            origin: 'builtin',
            tierRank: builtinTierRank,
            params: Object.freeze([])
        });
    }

    // Build final shadowed fixture map sorted by ascending `tierRank` (lower rank = higher precedence)
    const visibleFixtures: Record<string, PytestBddResolvedFixtureEntry> = {};
    for (const [fxName, defs] of Array.from(fixtureCandidates.entries()).sort(([a], [b]) =>
        a.localeCompare(b)
    )) {
        const sortedDefs = [...defs].sort((a, b) => a.tierRank - b.tierRank);
        visibleFixtures[fxName] = Object.freeze({
            name: fxName,
            active: Object.freeze(sortedDefs[0]),
            shadowedDefinitions: Object.freeze(sortedDefs.slice(1).map(d => Object.freeze(d)))
        });
    }

    const unknownPlugins = Array.from(unknownPluginsSet).sort();
    const hasUnknownOrDynamicPlugins =
        unknownPlugins.length > 0 ||
        dynamicPluginDeclarations.length > 0 ||
        index.hasDynamicConfigPlugins;

    return Object.freeze({
        projectRootCanonicalUri: index.projectRootCanonicalUri,
        moduleCanonicalUri: canonical,
        moduleRelativePath: targetMod?.relativePath ?? '',
        orderedTiers: Object.freeze(orderedTiers),
        ancestorConftestUris: Object.freeze(ancestorConftestUris),
        resolvedLocalPluginUris: Object.freeze(resolvedLocalPluginUris),
        visibleFixtures: Object.freeze(visibleFixtures),
        visibleSteps: Object.freeze(visibleSteps),
        unknownPlugins: Object.freeze(unknownPlugins),
        dynamicPluginDeclarations: Object.freeze(dynamicPluginDeclarations),
        hasUnknownOrDynamicPlugins
    });
}

// ---------------------------------------------------------------------------
// 3. Fixture Lookup & Step Precedence Resolution
// ---------------------------------------------------------------------------

/**
 * Looks up a fixture name within a resolved `PytestBddModuleVisibilityScope`,
 * strictly distinguishing resolved fixtures (with shadowed ancestor history),
 * unknown/dynamic plugin fixtures, and definitively absent fixtures.
 */
export function resolveFixtureInScope(
    scope: PytestBddModuleVisibilityScope,
    fixtureName: string
): PytestBddFixtureLookupResult {
    const trimmed = fixtureName.trim();
    const entry = scope.visibleFixtures[trimmed];
    if (entry) {
        return Object.freeze({
            status: 'resolved',
            fixture: entry.active,
            shadowedDefinitions: entry.shadowedDefinitions
        });
    }

    if (BUILTIN_PYTEST_FIXTURE_SET.has(trimmed)) {
        return Object.freeze({
            status: 'resolved',
            fixture: Object.freeze({
                name: trimmed,
                origin: 'builtin',
                tierRank: Number.MAX_SAFE_INTEGER,
                params: Object.freeze([])
            }),
            shadowedDefinitions: Object.freeze([])
        });
    }

    if (scope.hasUnknownOrDynamicPlugins) {
        const sources: string[] = [];
        if (scope.unknownPlugins.length > 0) {
            sources.push(`external plugin(s): ${scope.unknownPlugins.join(', ')}`);
        }
        if (scope.dynamicPluginDeclarations.length > 0) {
            sources.push(`${scope.dynamicPluginDeclarations.length} dynamic pytest_plugins declaration(s)`);
        }
        return Object.freeze({
            status: 'unknown_plugin_fixture',
            fixtureName: trimmed,
            unknownPlugins: scope.unknownPlugins,
            dynamicPlugins: scope.dynamicPluginDeclarations,
            reason: `Fixture '${trimmed}' was not found statically, but may be provided by ${sources.join(' and ') || 'dynamic pytest plugins'}.`
        });
    }

    return Object.freeze({
        status: 'absent',
        fixtureName: trimmed,
        reason: `Fixture '${trimmed}' is not defined in '${scope.moduleRelativePath || scope.moduleCanonicalUri}', its ancestor conftest.py files, or visible local plugins.`
    });
}

/**
 * Resolves a single Gherkin step within a `PytestBddModuleVisibilityScope`:
 * - Evaluates only steps visible to this module (no global visibility or sibling leaks).
 * - Enforces pytest scope shadowing precedence (`tierRank`): a nearer definition in the
 *   test module or a deeper ancestor `conftest.py` shadows ancestor definitions without
 *   false ambiguity.
 * - Reports `ambiguous` when multiple visible definitions at the SAME highest-precedence
 *   tier match the step text.
 * - Reports `uncertain` (never definitive `undefined`) when no static match exists and
 *   custom parsers, dynamic step expressions, safety aborts, or unknown/dynamic plugins
 *   are in scope.
 */
export function resolveStepInScope(
    scope: PytestBddModuleVisibilityScope,
    stepKeyword: 'given' | 'when' | 'then',
    stepText: string,
    execOptions?: SafeRegexExecOptions
): PytestBddScopedStepResolution {
    const matchedEntries: PytestBddScopedStepMatch[] = [];
    const uncertainDefinitions: PytestBddScopedStepDefinition[] = [];
    const reasons: string[] = [];

    for (const def of scope.visibleSteps) {
        if (!isPytestBddKeywordCompatible(def.compiled.decorator.type, stepKeyword)) {
            continue;
        }

        if (!def.compiled.ok) {
            if (
                def.compiled.canMatchUnknownSteps ||
                def.compiled.status === 'uncertain' ||
                def.compiled.status === 'invalid'
            ) {
                uncertainDefinitions.push(def);
                reasons.push(
                    def.compiled.error ??
                        `Visible step definition in '${def.sourceRelativePath}' cannot be evaluated statically.`
                );
            }
            continue;
        }

        const result = matchPytestBddStep(def.compiled, stepText, execOptions);
        if (result.abortedReason) {
            uncertainDefinitions.push(def);
            reasons.push(
                `Matching step against '${def.compiled.decorator.pattern}' in '${def.sourceRelativePath}' aborted (${result.abortedReason}).`
            );
            continue;
        }

        if (result.matched) {
            matchedEntries.push(
                Object.freeze({
                    definition: def,
                    captures: result.captures,
                    converterChecks: result.converterChecks,
                    hasOpaqueExtraTypes: result.hasOpaqueExtraTypes
                })
            );
        }
    }

    if (matchedEntries.length > 0) {
        matchedEntries.sort((a, b) => a.definition.tierRank - b.definition.tierRank);
        const winningRank = matchedEntries[0].definition.tierRank;
        const winners = matchedEntries.filter(m => m.definition.tierRank === winningRank);
        const shadowed = matchedEntries.filter(m => m.definition.tierRank > winningRank);

        if (winners.length === 1) {
            return Object.freeze({
                status: 'resolved',
                winner: winners[0],
                matches: Object.freeze(winners),
                shadowedMatches: Object.freeze(shadowed),
                uncertainDefinitions: Object.freeze(uncertainDefinitions),
                unknownPlugins: scope.unknownPlugins,
                dynamicPlugins: scope.dynamicPluginDeclarations,
                reasons: Object.freeze(reasons)
            });
        }

        return Object.freeze({
            status: 'ambiguous',
            matches: Object.freeze(winners),
            shadowedMatches: Object.freeze(shadowed),
            uncertainDefinitions: Object.freeze(uncertainDefinitions),
            unknownPlugins: scope.unknownPlugins,
            dynamicPlugins: scope.dynamicPluginDeclarations,
            reasons: Object.freeze([
                `Step '${stepText}' matched ${winners.length} visible pytest-bdd definitions at the same scope tier (rank ${winningRank}).`,
                ...reasons
            ])
        });
    }

    if (uncertainDefinitions.length > 0 || scope.hasUnknownOrDynamicPlugins) {
        const extraReasons = [...reasons];
        if (scope.unknownPlugins.length > 0) {
            extraReasons.push(
                `Step may be provided by unresolved external pytest plugin(s): ${scope.unknownPlugins.join(', ')}.`
            );
        }
        if (scope.dynamicPluginDeclarations.length > 0) {
            extraReasons.push(
                `Step may be provided by dynamic pytest_plugins declaration(s) requiring trusted pytest collection.`
            );
        }
        return Object.freeze({
            status: 'uncertain',
            matches: Object.freeze([]),
            shadowedMatches: Object.freeze([]),
            uncertainDefinitions: Object.freeze(uncertainDefinitions),
            unknownPlugins: scope.unknownPlugins,
            dynamicPlugins: scope.dynamicPluginDeclarations,
            reasons: Object.freeze(extraReasons)
        });
    }

    return Object.freeze({
        status: 'undefined',
        matches: Object.freeze([]),
        shadowedMatches: Object.freeze([]),
        uncertainDefinitions: Object.freeze([]),
        unknownPlugins: scope.unknownPlugins,
        dynamicPlugins: scope.dynamicPluginDeclarations,
        reasons: Object.freeze([])
    });
}

// ---------------------------------------------------------------------------
// 4. Keyword Inheritance (`Given`/`When`/`Then` + `And`/`But`/`*`) & Binding Glue
// ---------------------------------------------------------------------------

let cachedDialectPrimaryStepKeywords: Map<string, 'given' | 'when' | 'then'> | undefined;

function getAnyDialectPrimaryStepKeyword(rawKeyword: string): 'given' | 'when' | 'then' | undefined {
    const lower = rawKeyword.trim().toLowerCase();
    if (!lower) {
        return undefined;
    }
    if (lower === 'given') { return 'given'; }
    if (lower === 'when') { return 'when'; }
    if (lower === 'then') { return 'then'; }
    if (!cachedDialectPrimaryStepKeywords) {
        cachedDialectPrimaryStepKeywords = new Map<string, 'given' | 'when' | 'then'>();
        try {
            // Pure JSON require (zero vscode dependency) for multilingual keyword fallback
            const dialects = require('@cucumber/gherkin/dist/gherkin-languages.json') as Record<
                string,
                { given?: string[]; when?: string[]; then?: string[] }
            >;
            const register = (words: string[] | undefined, kind: 'given' | 'when' | 'then') => {
                if (!Array.isArray(words)) { return; }
                for (const w of words) {
                    const trimmed = String(w || '').trim().toLowerCase();
                    if (!trimmed || trimmed === '*') { continue; }
                    if (!cachedDialectPrimaryStepKeywords!.has(trimmed)) {
                        cachedDialectPrimaryStepKeywords!.set(trimmed, kind);
                    }
                }
            };
            for (const d of Object.values(dialects)) {
                register(d.given, 'given');
                register(d.when, 'when');
                register(d.then, 'then');
            }
        } catch {
            // Fall back to English-only map if dialect JSON is unavailable
        }
    }
    return cachedDialectPrimaryStepKeywords.get(lower);
}

/**
 * Resolves Gherkin step keyword inheritance (`And`, `But`, `*`, and dialect-neutral
 * `@cucumber/messages` `keywordType`) into effective `given` | `when` | `then`
 * step types matching `pytest-bdd` 8.x/9.x semantics.
 */
export function resolveEffectiveGherkinStepKeywords(
    steps: readonly GherkinStepKeywordInput[]
): readonly ResolvedGherkinStepKeyword[] {
    let current: 'given' | 'when' | 'then' = 'given';
    const out: ResolvedGherkinStepKeyword[] = [];

    for (const step of steps) {
        const kwType = step.keywordType?.trim();
        const rawKw = step.keyword.trim();

        let primary: 'given' | 'when' | 'then' | undefined;
        if (kwType === 'Context') {
            primary = 'given';
        } else if (kwType === 'Action') {
            primary = 'when';
        } else if (kwType === 'Outcome') {
            primary = 'then';
        } else {
            primary = getAnyDialectPrimaryStepKeyword(rawKw);
        }

        if (primary) {
            current = primary;
            out.push(
                Object.freeze({
                    originalKeyword: rawKw,
                    effectiveKeyword: primary,
                    inherited: false,
                    text: step.text
                })
            );
        } else {
            out.push(
                Object.freeze({
                    originalKeyword: rawKw,
                    effectiveKeyword: current,
                    inherited: true,
                    text: step.text
                })
            );
        }
    }

    return Object.freeze(out);
}

/**
 * Resolves a scenario's steps strictly inside each test module that binds that
 * scenario in `bindingGraph`, keeping each bound module's visibility scope isolated.
 */
export function resolveBoundScenarioStepsInVisibility(
    index: PytestBddVisibilityIndex,
    bindingGraph: PytestBddBindingGraph,
    featureUri: string,
    scenarioName: string,
    steps: readonly GherkinStepKeywordInput[],
    scenarioOrdinal?: number,
    execOptions?: SafeRegexExecOptions
): readonly PytestBddBoundScenarioStepResolution[] {
    const bindings = getScenarioBindings(
        bindingGraph,
        featureUri,
        scenarioName,
        scenarioOrdinal,
        index.uriOptions
    );
    if (bindings.length === 0) {
        return [];
    }

    const effectiveSteps = resolveEffectiveGherkinStepKeywords(steps);
    const seenModules = new Set<string>();
    const results: PytestBddBoundScenarioStepResolution[] = [];

    for (const b of bindings) {
        if (seenModules.has(b.moduleCanonicalUri)) {
            continue;
        }
        seenModules.add(b.moduleCanonicalUri);

        const scope = resolveModuleVisibilityScope(index, b.moduleCanonicalUri);
        const resolvedSteps = effectiveSteps.map(step =>
            Object.freeze({
                step,
                resolution: resolveStepInScope(scope, step.effectiveKeyword, step.text, execOptions)
            })
        );

        results.push(
            Object.freeze({
                moduleCanonicalUri: b.moduleCanonicalUri,
                moduleRelativePath: b.moduleRelativePath,
                steps: Object.freeze(resolvedSteps)
            })
        );
    }

    return Object.freeze(results);
}
