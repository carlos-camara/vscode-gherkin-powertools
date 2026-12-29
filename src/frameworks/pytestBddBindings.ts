import * as path from 'path';
import { TextSpan } from '../tokenizer';
import { unescapePythonStringLiteral } from '../stepMatcher';
import {
    CanonicalUriOptions,
    canonicalizeResourceUri,
    isResourceUriCaseSensitive
} from '../utils/uriCanonicalizer';
import {
    ExampleRowIdentity,
    ExtractedFeatureScenarioIdentities,
    FeatureScenarioIdentity,
    FrameworkBindingIdentity,
    LogicalCaseIdentity,
    createFrameworkBindingIdentity,
    createLogicalCaseIdentity
} from './identities';
import { FeatureFrameworkBinding } from './ownership';
import {
    LineOffsetIndex,
    ParsedFunctionTarget,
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

/**
 * Pure, zero-execution static resolver for `pytest-bdd` scenario bindings
 * (`@scenario(...)` decorators and `scenarios(...)` bulk calls).
 *
 * Design invariants:
 * - Never executes or imports user Python modules.
 * - Resolves literal file and directory targets using `pytest-bdd` base-directory
 *   precedence (`features_base_dir` call kwarg > `bdd_features_base_dir` config >
 *   test-module directory), while rejecting path traversal outside the project root.
 * - Evaluates explicit `@scenario(...)` bindings BEFORE bulk `scenarios(...)` calls
 *   within each module so explicit bindings win without generating duplicate bulk
 *   bindings in the same module, while preserving distinct bindings across modules.
 * - Preserves full Scenario Outline `Examples:` row identities (`ExampleRowIdentity`)
 *   and duplicate scenario names without collapsing or guessing from display names.
 * - Keeps dynamic paths, dynamic scenario names, dynamic `features_base_dir`, and
 *   starred arguments explicitly `dynamic` (requiring trusted pytest collection).
 * - Distinguishes `bound`, `partially_bound`, and `unbound` features clearly, and
 *   flags `mayBeBoundDynamically` whenever unresolved dynamic bindings exist.
 * - Uses strict linear-time scanning with zero backtracking regexes.
 */

export type PytestBddBindingEvaluationStatus = 'static' | 'dynamic';

export type PytestBddBindingDynamicReason =
    | 'dynamic_feature_path'
    | 'dynamic_scenario_name'
    | 'dynamic_features_base_dir'
    | 'interpolated_fstring'
    | 'unclosed_string_literal'
    | 'missing_required_argument'
    | 'starred_argument';

export interface PytestBddScenarioBindingImports {
    /** Local aliases bound to `pytest_bdd.scenario` (e.g. `scenario`, `sc`). */
    readonly scenarioAliases: readonly string[];
    /** Local aliases bound to `pytest_bdd.scenarios` (e.g. `scenarios`, `load_all`). */
    readonly scenariosAliases: readonly string[];
    /** Local module aliases bound to `pytest_bdd` or `pytest_bdd.scenario`. */
    readonly moduleAliases: Readonly<Record<string, 'pytest_bdd' | 'pytest_bdd.scenario'>>;
}

export interface PytestBddExtractedScenarioDecorator {
    readonly kind: 'scenario_decorator';
    readonly decoratorExpression: string;
    readonly evaluationStatus: PytestBddBindingEvaluationStatus;
    readonly dynamicReason?: PytestBddBindingDynamicReason;
    readonly featurePath?: string;
    readonly rawFeaturePathArg?: string;
    readonly featurePathSpan?: TextSpan;
    readonly scenarioName?: string;
    readonly rawScenarioNameArg?: string;
    readonly scenarioNameSpan?: TextSpan;
    readonly featuresBaseDir?: string;
    readonly featuresBaseDirStatus: 'static' | 'dynamic' | 'omitted';
    readonly rawFeaturesBaseDirArg?: string;
    readonly featuresBaseDirSpan?: TextSpan;
    readonly decoratorRange: TextSpan;
    readonly functionName?: string;
    readonly functionRange?: TextSpan;
    readonly functionParams: readonly string[];
    readonly isAsync: boolean;
}

export interface PytestBddScenariosPathArg {
    readonly index: number;
    readonly evaluationStatus: PytestBddBindingEvaluationStatus;
    readonly dynamicReason?: PytestBddBindingDynamicReason;
    readonly featurePath?: string;
    readonly rawValue: string;
    readonly span: TextSpan;
}

export interface PytestBddExtractedScenariosCall {
    readonly kind: 'scenarios_bulk';
    readonly calleeExpression: string;
    readonly pathArgs: readonly PytestBddScenariosPathArg[];
    readonly featuresBaseDir?: string;
    readonly featuresBaseDirStatus: 'static' | 'dynamic' | 'omitted';
    readonly rawFeaturesBaseDirArg?: string;
    readonly featuresBaseDirSpan?: TextSpan;
    /** True when `filter_=...` is passed (static resolver cannot run arbitrary Python callables). */
    readonly hasCustomFilter: boolean;
    /** True when the call is indented inside control flow or a helper block rather than column 0. */
    readonly isNestedScope: boolean;
    readonly callRange: TextSpan;
}

export interface PytestBddModuleBindingExtraction {
    readonly scenarioDecorators: readonly PytestBddExtractedScenarioDecorator[];
    readonly scenariosCalls: readonly PytestBddExtractedScenariosCall[];
    readonly imports: PytestBddScenarioBindingImports;
}

export interface PytestBddConfigFileInput {
    readonly fileName: string;
    readonly content: string;
}

export interface PytestBddResolvedConfigBaseDir {
    readonly value: string;
    readonly sourceFile: string;
}

export interface PytestBddFeatureInput {
    readonly uri: string;
    /** Project-root-relative path (POSIX or platform separators). */
    readonly relativePath: string;
    /** Parsed scenario and example row identities from `extractFeatureIdentitiesFromGherkinDocument`. */
    readonly scenarios: readonly ExtractedFeatureScenarioIdentities[];
}

export interface PytestBddModuleInput {
    readonly uri: string;
    /** Project-root-relative path (POSIX or platform separators). */
    readonly relativePath: string;
    readonly source: string;
}

export interface PytestBddBindingGraphInput {
    readonly projectRootUri: string;
    /** Optional explicit `bdd_features_base_dir` (takes precedence over `configFiles` when non-empty). */
    readonly featuresBaseDir?: string;
    /** Optional raw pytest config files from which `bdd_features_base_dir` is extracted statically. */
    readonly configFiles?: readonly PytestBddConfigFileInput[];
    readonly features: readonly PytestBddFeatureInput[];
    readonly modules: readonly PytestBddModuleInput[];
    readonly uriOptions?: CanonicalUriOptions;
}

export type PytestBddBindingDiagnosticCode =
    | 'missing_feature'
    | 'missing_scenario'
    | 'duplicate_scenario_name'
    | 'duplicate_bulk_target'
    | 'path_escapes_project_root'
    | 'dynamic_binding'
    | 'bulk_custom_filter';

export type PytestBddBindingDiagnosticSeverity = 'warning' | 'info';

export interface PytestBddBindingDiagnostic {
    readonly code: PytestBddBindingDiagnosticCode;
    readonly severity: PytestBddBindingDiagnosticSeverity;
    readonly message: string;
    readonly moduleCanonicalUri: string;
    readonly moduleRelativePath: string;
    readonly span: TextSpan;
    readonly rawTarget?: string;
    readonly resolvedRelativePath?: string;
    readonly featureCanonicalUri?: string;
    readonly scenarioName?: string;
    readonly requiresTrustedCollection?: boolean;
    readonly candidateScenarioIds?: readonly string[];
}

export interface PytestBddDynamicBindingRecord {
    readonly kind: 'scenario_decorator' | 'scenarios_bulk';
    readonly reason: PytestBddBindingDynamicReason;
    readonly moduleCanonicalUri: string;
    readonly moduleRelativePath: string;
    readonly span: TextSpan;
    readonly rawExpression: string;
    readonly functionName?: string;
    readonly requiresTrustedCollection: true;
}

export interface PytestBddResolvedScenarioBinding {
    readonly binding: FrameworkBindingIdentity;
    readonly bindingKind: 'scenario_decorator' | 'scenarios_bulk';
    readonly featureCanonicalUri: string;
    readonly featureRelativePath: string;
    readonly scenario: FeatureScenarioIdentity;
    readonly exampleRows: readonly ExampleRowIdentity[];
    /**
     * Canonical cross-run logical test cases produced by this binding:
     * - 1 logical case for a plain Scenario (or Scenario Outline with 0 example rows)
     * - 1 logical case per `ExampleRowIdentity` for a Scenario Outline
     */
    readonly logicalCases: readonly LogicalCaseIdentity[];
    readonly moduleCanonicalUri: string;
    readonly moduleRelativePath: string;
    /** Exact navigation range inside the Python test module (function header for `@scenario`, path/call for `scenarios()`). */
    readonly navigationRange: TextSpan;
    /** Full range of the `@scenario(...)` decorator or `scenarios(...)` call. */
    readonly declarationRange: TextSpan;
    readonly functionName?: string;
    readonly functionRange?: TextSpan;
    readonly isAsync: boolean;
    readonly resolvedFromDirectory: boolean;
    readonly baseDirSource: 'call_argument' | 'config' | 'module_directory';
    readonly hasDuplicateScenarioNameInFeature: boolean;
    readonly hasCustomFilter: boolean;
}

export type PytestBddFeatureBindingStatus = 'bound' | 'partially_bound' | 'unbound';

export interface PytestBddFeatureBindingState {
    readonly featureCanonicalUri: string;
    readonly relativePath: string;
    readonly status: PytestBddFeatureBindingStatus;
    readonly runnable: boolean;
    readonly mayBeBoundDynamically: boolean;
    readonly totalScenarioCount: number;
    readonly boundScenarioCount: number;
    readonly unboundScenarioCount: number;
    readonly logicalCaseCount: number;
    readonly unboundScenarioIds: readonly string[];
    readonly boundModuleUris: readonly string[];
    readonly bindings: readonly PytestBddResolvedScenarioBinding[];
}

export interface PytestBddBindingGraph {
    readonly projectRootCanonicalUri: string;
    readonly configuredFeaturesBaseDir?: string;
    readonly configuredFeaturesBaseDirSource?: string;
    readonly bindings: readonly PytestBddResolvedScenarioBinding[];
    readonly logicalCases: readonly LogicalCaseIdentity[];
    readonly featuresByUri: Readonly<Record<string, PytestBddFeatureBindingState>>;
    readonly dynamicBindings: readonly PytestBddDynamicBindingRecord[];
    readonly diagnostics: readonly PytestBddBindingDiagnostic[];
    readonly hasDynamicBindings: boolean;
    readonly suppressedBulkBindingCount: number;
}

const PYTEST_BDD_FRAMEWORK_ID = 'pytest-bdd';

const CONFIG_FILE_PRECEDENCE: readonly string[] = [
    'pytest.ini',
    '.pytest.ini',
    'pyproject.toml',
    'tox.ini',
    'setup.cfg'
];

// ---------------------------------------------------------------------------
// 1. Static `bdd_features_base_dir` config extraction (linear, zero ReDoS)
// ---------------------------------------------------------------------------

function normalizeConfigBasename(fileName: string): string {
    const normalized = fileName.replace(/\\/g, '/');
    const idx = normalized.lastIndexOf('/');
    return (idx >= 0 ? normalized.slice(idx + 1) : normalized).trim().toLowerCase();
}

function stripInlineCommentOutsideQuotes(rawValue: string): string {
    let quote: '"' | '\'' | null = null;
    for (let i = 0; i < rawValue.length; i++) {
        const ch = rawValue[i];
        if (quote) {
            if (ch === '\\' && quote === '"' && i + 1 < rawValue.length) {
                i++;
                continue;
            }
            if (ch === quote) {
                quote = null;
            }
        } else {
            if (ch === '"' || ch === '\'') {
                quote = ch;
            } else if (ch === '#') {
                return rawValue.slice(0, i).trim();
            }
        }
    }
    return rawValue.trim();
}

function unquoteConfigValue(raw: string, isToml: boolean): string | undefined {
    const trimmed = stripInlineCommentOutsideQuotes(raw);
    if (!trimmed) {
        return undefined;
    }
    if (trimmed.length >= 2) {
        const first = trimmed[0];
        const last = trimmed[trimmed.length - 1];
        if ((first === '"' && last === '"') || (first === '\'' && last === '\'')) {
            const inner = trimmed.slice(1, -1);
            return first === '"' ? unescapePythonStringLiteral(inner, false) : inner;
        }
    }
    // TOML requires quoted strings for string values; INI allows unquoted values
    if (isToml) {
        return undefined;
    }
    return trimmed;
}

function parseSectionHeader(line: string): string | undefined {
    const trimmed = line.trim();
    if (!trimmed.startsWith('[')) {
        return undefined;
    }
    // Strip trailing inline comment outside brackets
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx <= 1) {
        return undefined;
    }
    const afterClose = trimmed.slice(closeIdx + 1).trim();
    if (afterClose && !afterClose.startsWith('#') && !afterClose.startsWith(';')) {
        return undefined;
    }
    return trimmed.slice(1, closeIdx).trim().toLowerCase();
}

/**
 * Statically extracts `bdd_features_base_dir` from `pyproject.toml`, `pytest.ini`,
 * `setup.cfg`, or `tox.ini` in strict linear time without executing code.
 */
export function extractPytestBddFeaturesBaseDir(
    fileName: string,
    content: string
): string | undefined {
    if (!content) {
        return undefined;
    }
    const baseName = normalizeConfigBasename(fileName);
    const isToml = baseName === 'pyproject.toml';
    const validSections = new Set<string>(
        isToml
            ? ['tool.pytest.ini_options', 'tool.pytest']
            : baseName === 'setup.cfg'
                ? ['tool:pytest']
                : ['pytest']
    );

    const lines = content.split(/\r?\n/);
    let currentSection = '';
    for (const rawLine of lines) {
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#') || (!isToml && trimmed.startsWith(';'))) {
            continue;
        }
        const section = parseSectionHeader(trimmed);
        if (section !== undefined) {
            currentSection = section;
            continue;
        }
        if (!validSections.has(currentSection)) {
            continue;
        }

        const eqIdx = trimmed.indexOf('=');
        const colonIdx = !isToml ? trimmed.indexOf(':') : -1;
        let sepIdx = eqIdx;
        if (colonIdx >= 0 && (sepIdx < 0 || colonIdx < sepIdx)) {
            sepIdx = colonIdx;
        }
        if (sepIdx <= 0) {
            continue;
        }
        const key = trimmed.slice(0, sepIdx).trim();
        if (key !== 'bdd_features_base_dir') {
            continue;
        }
        const rawVal = trimmed.slice(sepIdx + 1);
        const parsed = unquoteConfigValue(rawVal, isToml);
        if (parsed !== undefined) {
            return parsed;
        }
    }
    return undefined;
}

/**
 * Resolves `bdd_features_base_dir` across project config files following pytest's
 * documented precedence (`pytest.ini` > `pyproject.toml` > `tox.ini` > `setup.cfg`).
 */
export function resolveConfiguredFeaturesBaseDir(
    configFiles: readonly PytestBddConfigFileInput[] | undefined
): PytestBddResolvedConfigBaseDir | undefined {
    if (!configFiles || configFiles.length === 0) {
        return undefined;
    }

    const ordered = [...configFiles].sort((a, b) => {
        const aName = normalizeConfigBasename(a.fileName);
        const bName = normalizeConfigBasename(b.fileName);
        const aIdx = CONFIG_FILE_PRECEDENCE.indexOf(aName);
        const bIdx = CONFIG_FILE_PRECEDENCE.indexOf(bName);
        const aRank = aIdx === -1 ? CONFIG_FILE_PRECEDENCE.length : aIdx;
        const bRank = bIdx === -1 ? CONFIG_FILE_PRECEDENCE.length : bIdx;
        if (aRank !== bRank) {
            return aRank - bRank;
        }
        return a.fileName.localeCompare(b.fileName);
    });

    for (const cfg of ordered) {
        const value = extractPytestBddFeaturesBaseDir(cfg.fileName, cfg.content);
        if (value !== undefined) {
            return { value, sourceFile: cfg.fileName };
        }
    }
    return undefined;
}

// ---------------------------------------------------------------------------
// 2. Python static extractor for `@scenario(...)` and `scenarios(...)`
// ---------------------------------------------------------------------------

interface MutableBindingImports {
    scenarioAliases: Set<string>;
    scenariosAliases: Set<string>;
    moduleAliases: Map<string, 'pytest_bdd' | 'pytest_bdd.scenario'>;
}

function createEmptyBindingImports(): MutableBindingImports {
    return {
        scenarioAliases: new Set(),
        scenariosAliases: new Set(),
        moduleAliases: new Map()
    };
}

function unbindLocalBindingName(imports: MutableBindingImports, local: string): void {
    imports.scenarioAliases.delete(local);
    imports.scenariosAliases.delete(local);
    imports.moduleAliases.delete(local);
}

function applyBindingImportStatement(imports: MutableBindingImports, stmt: string): void {
    const cleaned = stmt.replace(/#[^\r\n]*/g, '').replace(/\\\r?\n/g, ' ').trim();
    if (cleaned.startsWith('from ') || cleaned.startsWith('from\t')) {
        const afterFrom = cleaned.slice(5).trimStart();
        const importIdx = afterFrom.search(/\s+import\b/);
        if (importIdx <= 0) {
            return;
        }
        const moduleName = afterFrom.slice(0, importIdx).trim();
        const rest = afterFrom.slice(importIdx).replace(/^\s*import\b/, '').trim();
        const items = parseImportItemsClause(rest);

        for (const item of items) {
            unbindLocalBindingName(imports, item.local);
            if (moduleName === 'pytest_bdd' || moduleName === 'pytest_bdd.scenario') {
                if (item.imported === 'scenario') {
                    imports.scenarioAliases.add(item.local);
                } else if (item.imported === 'scenarios') {
                    imports.scenariosAliases.add(item.local);
                }
            }
        }
        return;
    }

    if (cleaned.startsWith('import ') || cleaned.startsWith('import\t')) {
        const rest = cleaned.slice(7).trim();
        const items = parseImportItemsClause(rest);
        for (const item of items) {
            const localRoot = item.local === item.imported ? item.imported.split('.')[0] : item.local;
            unbindLocalBindingName(imports, localRoot);
            if (item.imported === 'pytest_bdd') {
                imports.moduleAliases.set(localRoot, 'pytest_bdd');
            } else if (item.imported === 'pytest_bdd.scenario') {
                if (item.local !== item.imported) {
                    imports.moduleAliases.set(item.local, 'pytest_bdd.scenario');
                } else {
                    imports.moduleAliases.set('pytest_bdd', 'pytest_bdd');
                }
            }
        }
    }
}

function resolveBindingCalleeKind(
    expr: string,
    imports: MutableBindingImports
): 'scenario' | 'scenarios' | undefined {
    const parts = expr.split('.').map(p => p.trim()).filter(Boolean);
    if (parts.length === 1) {
        if (imports.scenarioAliases.has(parts[0])) {
            return 'scenario';
        }
        if (imports.scenariosAliases.has(parts[0])) {
            return 'scenarios';
        }
        return undefined;
    }
    if (parts.length === 2) {
        const modKind = imports.moduleAliases.get(parts[0]);
        if (modKind && (parts[1] === 'scenario' || parts[1] === 'scenarios')) {
            return parts[1];
        }
        return undefined;
    }
    if (parts.length === 3) {
        const modKind = imports.moduleAliases.get(parts[0]);
        if (
            modKind === 'pytest_bdd' &&
            parts[1] === 'scenario' &&
            (parts[2] === 'scenario' || parts[2] === 'scenarios')
        ) {
            return parts[2];
        }
    }
    return undefined;
}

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

function readImportStatementEnd(content: string, startOffset: number): number {
    const len = content.length;
    let i = startOffset;
    let parenDepth = 0;
    while (i < len) {
        const ch = content[i];
        if (ch === '#') {
            while (i < len && content[i] !== '\n') {
                i++;
            }
            continue;
        }
        if (ch === '(') {
            parenDepth++;
        } else if (ch === ')') {
            if (parenDepth > 0) {
                parenDepth--;
            }
        } else if (ch === '\\' && i + 1 < len && (content[i + 1] === '\n' || content[i + 1] === '\r')) {
            i += 2;
            if (i < len && content[i - 1] === '\r' && content[i] === '\n') {
                i++;
            }
            continue;
        } else if (ch === '\n' && parenDepth === 0) {
            return i + 1;
        }
        i++;
    }
    return len;
}

function parseFeaturesBaseDirKwarg(
    content: string,
    arg: { valueStartOffset: number; valueEndOffset: number; rawValue: string } | undefined,
    lineIndex: LineOffsetIndex
): {
    status: 'static' | 'dynamic' | 'omitted';
    value?: string;
    rawValue?: string;
    span?: TextSpan;
    dynamicReason?: PytestBddBindingDynamicReason;
} {
    if (!arg) {
        return { status: 'omitted' };
    }
    const span = makeSpan(lineIndex, arg.valueStartOffset, arg.valueEndOffset);
    const parsed = parseStaticStringExpression(
        content,
        arg.valueStartOffset,
        arg.valueEndOffset,
        lineIndex
    );
    if (parsed.kind === 'static' && parsed.value !== undefined) {
        return {
            status: 'static',
            value: parsed.value,
            rawValue: arg.rawValue,
            span: parsed.literalSpan ?? span
        };
    }
    return {
        status: 'dynamic',
        rawValue: arg.rawValue,
        span,
        dynamicReason:
            parsed.kind === 'interpolated_fstring'
                ? 'interpolated_fstring'
                : parsed.kind === 'unclosed_string'
                    ? 'unclosed_string_literal'
                    : 'dynamic_features_base_dir'
    };
}

interface PendingScenarioDecorator {
    readonly decoratorExpression: string;
    readonly evaluationStatus: PytestBddBindingEvaluationStatus;
    readonly dynamicReason?: PytestBddBindingDynamicReason;
    readonly featurePath?: string;
    readonly rawFeaturePathArg?: string;
    readonly featurePathSpan?: TextSpan;
    readonly scenarioName?: string;
    readonly rawScenarioNameArg?: string;
    readonly scenarioNameSpan?: TextSpan;
    readonly featuresBaseDir?: string;
    readonly featuresBaseDirStatus: 'static' | 'dynamic' | 'omitted';
    readonly rawFeaturesBaseDirArg?: string;
    readonly featuresBaseDirSpan?: TextSpan;
    readonly decoratorRange: TextSpan;
}

function parseScenarioDecoratorCall(
    content: string,
    decoratorStartOffset: number,
    decoratorExpression: string,
    openParenOffset: number,
    closeParenOffset: number,
    lineIndex: LineOffsetIndex
): PendingScenarioDecorator {
    const decoratorRange = makeSpan(lineIndex, decoratorStartOffset, closeParenOffset + 1);
    const args = splitPythonCallArguments(content, openParenOffset + 1, closeParenOffset);

    const positional = args.filter(a => !a.keyword);
    const featureArg = args.find(a => a.keyword === 'feature_name') ?? positional[0];
    const scenarioArg = args.find(a => a.keyword === 'scenario_name') ?? positional[1];
    const baseDirArg = args.find(a => a.keyword === 'features_base_dir');
    const hasStarred = positional.some(a => a.rawValue.startsWith('*'));

    const baseDir = parseFeaturesBaseDirKwarg(content, baseDirArg, lineIndex);

    if (hasStarred) {
        return {
            decoratorExpression,
            evaluationStatus: 'dynamic',
            dynamicReason: 'starred_argument',
            ...(featureArg
                ? {
                      rawFeaturePathArg: featureArg.rawValue,
                      featurePathSpan: makeSpan(lineIndex, featureArg.valueStartOffset, featureArg.valueEndOffset)
                  }
                : {}),
            ...(scenarioArg
                ? {
                      rawScenarioNameArg: scenarioArg.rawValue,
                      scenarioNameSpan: makeSpan(lineIndex, scenarioArg.valueStartOffset, scenarioArg.valueEndOffset)
                  }
                : {}),
            ...(baseDir.value !== undefined ? { featuresBaseDir: baseDir.value } : {}),
            featuresBaseDirStatus: baseDir.status,
            ...(baseDir.rawValue !== undefined ? { rawFeaturesBaseDirArg: baseDir.rawValue } : {}),
            ...(baseDir.span ? { featuresBaseDirSpan: baseDir.span } : {}),
            decoratorRange
        };
    }

    if (!featureArg || !scenarioArg) {
        return {
            decoratorExpression,
            evaluationStatus: 'dynamic',
            dynamicReason: 'missing_required_argument',
            ...(featureArg
                ? {
                      rawFeaturePathArg: featureArg.rawValue,
                      featurePathSpan: makeSpan(lineIndex, featureArg.valueStartOffset, featureArg.valueEndOffset)
                  }
                : {}),
            ...(scenarioArg
                ? {
                      rawScenarioNameArg: scenarioArg.rawValue,
                      scenarioNameSpan: makeSpan(lineIndex, scenarioArg.valueStartOffset, scenarioArg.valueEndOffset)
                  }
                : {}),
            ...(baseDir.value !== undefined ? { featuresBaseDir: baseDir.value } : {}),
            featuresBaseDirStatus: baseDir.status,
            ...(baseDir.rawValue !== undefined ? { rawFeaturesBaseDirArg: baseDir.rawValue } : {}),
            ...(baseDir.span ? { featuresBaseDirSpan: baseDir.span } : {}),
            decoratorRange
        };
    }

    const parsedFeature = parseStaticStringExpression(
        content,
        featureArg.valueStartOffset,
        featureArg.valueEndOffset,
        lineIndex
    );
    const parsedScenario = parseStaticStringExpression(
        content,
        scenarioArg.valueStartOffset,
        scenarioArg.valueEndOffset,
        lineIndex
    );

    const featureSpan =
        parsedFeature.literalSpan ?? makeSpan(lineIndex, featureArg.valueStartOffset, featureArg.valueEndOffset);
    const scenarioSpan =
        parsedScenario.literalSpan ?? makeSpan(lineIndex, scenarioArg.valueStartOffset, scenarioArg.valueEndOffset);

    let evaluationStatus: PytestBddBindingEvaluationStatus = 'static';
    let dynamicReason: PytestBddBindingDynamicReason | undefined;

    if (parsedFeature.kind !== 'static' || parsedFeature.value === undefined) {
        evaluationStatus = 'dynamic';
        dynamicReason =
            parsedFeature.kind === 'interpolated_fstring'
                ? 'interpolated_fstring'
                : parsedFeature.kind === 'unclosed_string'
                    ? 'unclosed_string_literal'
                    : 'dynamic_feature_path';
    } else if (parsedScenario.kind !== 'static' || parsedScenario.value === undefined) {
        evaluationStatus = 'dynamic';
        dynamicReason =
            parsedScenario.kind === 'interpolated_fstring'
                ? 'interpolated_fstring'
                : parsedScenario.kind === 'unclosed_string'
                    ? 'unclosed_string_literal'
                    : 'dynamic_scenario_name';
    } else if (baseDir.status === 'dynamic') {
        evaluationStatus = 'dynamic';
        dynamicReason = baseDir.dynamicReason ?? 'dynamic_features_base_dir';
    }

    return {
        decoratorExpression,
        evaluationStatus,
        ...(dynamicReason ? { dynamicReason } : {}),
        ...(parsedFeature.kind === 'static' && parsedFeature.value !== undefined
            ? { featurePath: parsedFeature.value }
            : {}),
        rawFeaturePathArg: featureArg.rawValue,
        featurePathSpan: featureSpan,
        ...(parsedScenario.kind === 'static' && parsedScenario.value !== undefined
            ? { scenarioName: parsedScenario.value }
            : {}),
        rawScenarioNameArg: scenarioArg.rawValue,
        scenarioNameSpan: scenarioSpan,
        ...(baseDir.value !== undefined ? { featuresBaseDir: baseDir.value } : {}),
        featuresBaseDirStatus: baseDir.status,
        ...(baseDir.rawValue !== undefined ? { rawFeaturesBaseDirArg: baseDir.rawValue } : {}),
        ...(baseDir.span ? { featuresBaseDirSpan: baseDir.span } : {}),
        decoratorRange
    };
}

function parseScenariosBulkCall(
    content: string,
    callStartOffset: number,
    calleeExpression: string,
    openParenOffset: number,
    closeParenOffset: number,
    isNestedScope: boolean,
    lineIndex: LineOffsetIndex
): PytestBddExtractedScenariosCall {
    const callRange = makeSpan(lineIndex, callStartOffset, closeParenOffset + 1);
    const args = splitPythonCallArguments(content, openParenOffset + 1, closeParenOffset);
    const baseDirArg = args.find(a => a.keyword === 'features_base_dir');
    const filterArg = args.find(a => a.keyword === 'filter_');
    const baseDir = parseFeaturesBaseDirKwarg(content, baseDirArg, lineIndex);

    const positional = args.filter(a => !a.keyword);
    const pathArgs: PytestBddScenariosPathArg[] = [];

    if (positional.length === 0) {
        pathArgs.push(
            Object.freeze({
                index: 0,
                evaluationStatus: 'dynamic',
                dynamicReason: 'missing_required_argument',
                rawValue: '',
                span: callRange
            })
        );
    } else {
        for (let idx = 0; idx < positional.length; idx++) {
            const arg = positional[idx];
            const rawSpan = makeSpan(lineIndex, arg.valueStartOffset, arg.valueEndOffset);
            if (arg.rawValue.startsWith('*')) {
                pathArgs.push(
                    Object.freeze({
                        index: idx,
                        evaluationStatus: 'dynamic',
                        dynamicReason: 'starred_argument',
                        rawValue: arg.rawValue,
                        span: rawSpan
                    })
                );
                continue;
            }
            const parsed = parseStaticStringExpression(
                content,
                arg.valueStartOffset,
                arg.valueEndOffset,
                lineIndex
            );
            if (parsed.kind === 'static' && parsed.value !== undefined) {
                pathArgs.push(
                    Object.freeze({
                        index: idx,
                        evaluationStatus: 'static',
                        featurePath: parsed.value,
                        rawValue: arg.rawValue,
                        span: parsed.literalSpan ?? rawSpan
                    })
                );
            } else {
                pathArgs.push(
                    Object.freeze({
                        index: idx,
                        evaluationStatus: 'dynamic',
                        dynamicReason:
                            parsed.kind === 'interpolated_fstring'
                                ? 'interpolated_fstring'
                                : parsed.kind === 'unclosed_string'
                                    ? 'unclosed_string_literal'
                                    : 'dynamic_feature_path',
                        rawValue: arg.rawValue,
                        span: rawSpan
                    })
                );
            }
        }
    }

    return Object.freeze({
        kind: 'scenarios_bulk',
        calleeExpression,
        pathArgs: Object.freeze(pathArgs),
        ...(baseDir.value !== undefined ? { featuresBaseDir: baseDir.value } : {}),
        featuresBaseDirStatus: baseDir.status,
        ...(baseDir.rawValue !== undefined ? { rawFeaturesBaseDirArg: baseDir.rawValue } : {}),
        ...(baseDir.span ? { featuresBaseDirSpan: baseDir.span } : {}),
        hasCustomFilter: Boolean(filterArg),
        isNestedScope,
        callRange
    });
}

/**
 * Statically extracts all `@scenario(...)` decorators and `scenarios(...)` calls
 * from a Python test module without executing or importing user code.
 */
export function extractPytestBddModuleBindings(content: string): PytestBddModuleBindingExtraction {
    const lineIndex = buildLineOffsetIndex(content);
    const imports = createEmptyBindingImports();
    const scenarioDecorators: PytestBddExtractedScenarioDecorator[] = [];
    const scenariosCalls: PytestBddExtractedScenariosCall[] = [];
    let pendingDecorators: PendingScenarioDecorator[] = [];

    const flushPendingWithoutFunction = () => {
        for (const dec of pendingDecorators) {
            scenarioDecorators.push(
                Object.freeze({
                    kind: 'scenario_decorator',
                    ...dec,
                    functionParams: Object.freeze([]),
                    isAsync: false
                })
            );
        }
        pendingDecorators = [];
    };

    const flushPendingWithFunction = (fn: ParsedFunctionTarget) => {
        for (const dec of pendingDecorators) {
            scenarioDecorators.push(
                Object.freeze({
                    kind: 'scenario_decorator',
                    ...dec,
                    functionName: fn.functionName,
                    functionRange: fn.functionRange,
                    functionParams: fn.functionParams,
                    isAsync: fn.isAsync
                })
            );
        }
        pendingDecorators = [];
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

        // Blank or comment line: preserve pending decorator stack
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

        // Top-level multiline string literal (e.g., module docstring): skip in linear time
        const leadingStr = scanPythonStringAt(content, i);
        if (leadingStr) {
            flushPendingWithoutFunction();
            i = leadingStr.literalEndOffset;
            while (i < len && content[i] !== '\n') {
                i++;
            }
            if (i < len) {
                i++;
            }
            continue;
        }

        // Import statements (`from ... import ...` / `import ...`)
        if (isKeywordFollowedBySpace(content, i, 'from') || isKeywordFollowedBySpace(content, i, 'import')) {
            flushPendingWithoutFunction();
            const stmtEnd = readImportStatementEnd(content, i);
            applyBindingImportStatement(imports, content.slice(i, stmtEnd));
            i = stmtEnd;
            continue;
        }

        // Decorator line (`@...`)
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
            if (afterIdent < len && content[afterIdent] === '(') {
                const closeParen = findMatchingCloseDelimiter(content, afterIdent, '(', ')');
                if (closeParen !== -1) {
                    const calleeKind = resolveBindingCalleeKind(ident.text, imports);
                    if (calleeKind === 'scenario') {
                        pendingDecorators.push(
                            parseScenarioDecoratorCall(
                                content,
                                decStart,
                                ident.text,
                                afterIdent,
                                closeParen,
                                lineIndex
                            )
                        );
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
            // Bare decorator (e.g. `@pytest.mark.slow`) — keep pending decorators intact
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
            // Re-defining a local function with the same name as an imported alias shadows it at top level
            if (indentWidth === 0) {
                unbindLocalBindingName(imports, fnTarget.functionName);
            }
            flushPendingWithFunction(fnTarget);
            i = fnTarget.nextOffset;
            while (i < len && content[i] !== '\n') {
                i++;
            }
            if (i < len) {
                i++;
            }
            continue;
        }

        // Any other statement terminates a pending decorator stack
        flushPendingWithoutFunction();

        // Check for `scenarios(...)` bulk call statement (qualified or aliased)
        const stmtIdent = readQualifiedIdent(content, i, len);
        if (stmtIdent) {
            const calleeKind = resolveBindingCalleeKind(stmtIdent.text, imports);
            if (calleeKind === 'scenarios') {
                const afterIdent = skipWhitespaceAndComments(content, stmtIdent.endOffset, len);
                if (afterIdent < len && content[afterIdent] === '(') {
                    const closeParen = findMatchingCloseDelimiter(content, afterIdent, '(', ')');
                    if (closeParen !== -1) {
                        scenariosCalls.push(
                            parseScenariosBulkCall(
                                content,
                                i,
                                stmtIdent.text,
                                afterIdent,
                                closeParen,
                                indentWidth > 0,
                                lineIndex
                            )
                        );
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
            } else if (indentWidth === 0 && !stmtIdent.text.includes('.')) {
                // Top-level assignment `scenarios = ...` shadows an imported binding name
                const afterIdent = skipWhitespaceAndComments(content, stmtIdent.endOffset, len);
                if (
                    afterIdent < len &&
                    content[afterIdent] === '=' &&
                    (afterIdent + 1 >= len || content[afterIdent + 1] !== '=')
                ) {
                    unbindLocalBindingName(imports, stmtIdent.text);
                }
            }
        }

        // Advance past the current logical line (skipping multiline strings cleanly)
        while (i < len && content[i] !== '\n') {
            if (content[i] === '#') {
                while (i < len && content[i] !== '\n') {
                    i++;
                }
                break;
            }
            const prev = i > 0 ? content[i - 1] : '';
            if (content[i] === '\'' || content[i] === '"' || (!isIdentPart(prev) && scanPythonStringAt(content, i))) {
                const str = scanPythonStringAt(content, i);
                if (str) {
                    i = str.literalEndOffset;
                    continue;
                }
            }
            i++;
        }
        if (i < len && content[i] === '\n') {
            i++;
        }
    }

    flushPendingWithoutFunction();

    const moduleAliasesRecord: Record<string, 'pytest_bdd' | 'pytest_bdd.scenario'> = {};
    for (const [alias, target] of Array.from(imports.moduleAliases.entries()).sort(([a], [b]) =>
        a.localeCompare(b)
    )) {
        moduleAliasesRecord[alias] = target;
    }

    return Object.freeze({
        scenarioDecorators: Object.freeze(scenarioDecorators),
        scenariosCalls: Object.freeze(scenariosCalls),
        imports: Object.freeze({
            scenarioAliases: Object.freeze(Array.from(imports.scenarioAliases).sort()),
            scenariosAliases: Object.freeze(Array.from(imports.scenariosAliases).sort()),
            moduleAliases: Object.freeze(moduleAliasesRecord)
        })
    });
}

// ---------------------------------------------------------------------------
// 3. Binding Graph Construction & Resolution
// ---------------------------------------------------------------------------

function normalizeProjectRelativePath(rawPath: string): string {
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

function isAbsoluteOrEscapingPath(rawPath: string): boolean {
    const trimmed = rawPath.trim().replace(/\\/g, '/');
    if (!trimmed) {
        return false;
    }
    if (trimmed.startsWith('/')) {
        return true;
    }
    // Windows drive letter path (e.g. `C:/...`)
    if (trimmed.length >= 2 && trimmed[1] === ':' && isIdentStart(trimmed[0])) {
        return true;
    }
    return false;
}

interface ResolvedTargetPath {
    readonly ok: boolean;
    readonly normalizedRelativePath?: string;
    readonly baseDirSource: 'call_argument' | 'config' | 'module_directory';
    readonly escapedProjectRoot?: boolean;
}

function joinAndCheckContainment(baseDir: string, target: string): { path: string; escaped: boolean } {
    const combined = baseDir ? path.posix.join(baseDir, target) : target;
    const normalized = path.posix.normalize(combined);
    if (normalized === '..' || normalized.startsWith('../')) {
        return { path: normalized, escaped: true };
    }
    if (normalized === '.') {
        return { path: '', escaped: false };
    }
    return { path: normalized.replace(/\/+$/, ''), escaped: false };
}

function resolveFeatureTargetPath(
    rawFeaturePath: string,
    callBaseDir: string | undefined,
    configBaseDir: string | undefined,
    moduleRelativePath: string,
    knownFeaturePaths: ReadonlySet<string>,
    knownFeatureDirs: ReadonlySet<string>,
    toLookupKey: (p: string) => string = p => p
): ResolvedTargetPath {
    const rawPosix = rawFeaturePath.replace(/\\/g, '/').trim();
    const moduleDir = path.posix.dirname(normalizeProjectRelativePath(moduleRelativePath));
    const cleanModuleDir = moduleDir === '.' ? '' : moduleDir;

    if (isAbsoluteOrEscapingPath(rawPosix)) {
        return {
            ok: false,
            baseDirSource: callBaseDir !== undefined ? 'call_argument' : configBaseDir !== undefined ? 'config' : 'module_directory',
            escapedProjectRoot: true
        };
    }

    if (callBaseDir !== undefined) {
        const cleanCallBase = callBaseDir.replace(/\\/g, '/').trim();
        if (isAbsoluteOrEscapingPath(cleanCallBase)) {
            return { ok: false, baseDirSource: 'call_argument', escapedProjectRoot: true };
        }
        // Explicit `./` or `../` in `features_base_dir` resolves relative to module dir first;
        // project-style paths (e.g. `"features"`) try project root first, then module dir.
        const preferModuleFirst =
            cleanCallBase === '.' ||
            cleanCallBase === '..' ||
            cleanCallBase.startsWith('./') ||
            cleanCallBase.startsWith('../');

        const fromRoot = joinAndCheckContainment(cleanCallBase, rawPosix);
        const fromModule = joinAndCheckContainment(
            cleanModuleDir ? path.posix.join(cleanModuleDir, cleanCallBase) : cleanCallBase,
            rawPosix
        );

        const primary = preferModuleFirst ? fromModule : fromRoot;
        const secondary = preferModuleFirst ? fromRoot : fromModule;

        if (!primary.escaped && (knownFeaturePaths.has(toLookupKey(primary.path)) || knownFeatureDirs.has(toLookupKey(primary.path)))) {
            return { ok: true, normalizedRelativePath: primary.path, baseDirSource: 'call_argument' };
        }
        if (!secondary.escaped && (knownFeaturePaths.has(toLookupKey(secondary.path)) || knownFeatureDirs.has(toLookupKey(secondary.path)))) {
            return { ok: true, normalizedRelativePath: secondary.path, baseDirSource: 'call_argument' };
        }
        if (primary.escaped) {
            return { ok: false, baseDirSource: 'call_argument', escapedProjectRoot: true };
        }
        return { ok: true, normalizedRelativePath: primary.path, baseDirSource: 'call_argument' };
    }

    if (configBaseDir !== undefined) {
        const cleanConfigBase = configBaseDir.replace(/\\/g, '/').trim();
        if (isAbsoluteOrEscapingPath(cleanConfigBase)) {
            return { ok: false, baseDirSource: 'config', escapedProjectRoot: true };
        }
        const fromConfig = joinAndCheckContainment(cleanConfigBase, rawPosix);
        if (fromConfig.escaped) {
            return { ok: false, baseDirSource: 'config', escapedProjectRoot: true };
        }
        return { ok: true, normalizedRelativePath: fromConfig.path, baseDirSource: 'config' };
    }

    const fromModule = joinAndCheckContainment(cleanModuleDir, rawPosix);
    if (fromModule.escaped) {
        return { ok: false, baseDirSource: 'module_directory', escapedProjectRoot: true };
    }
    return { ok: true, normalizedRelativePath: fromModule.path, baseDirSource: 'module_directory' };
}

function buildKnownDirectorySet(featurePaths: readonly string[]): Set<string> {
    const dirs = new Set<string>(['']);
    for (const rel of featurePaths) {
        let dir = path.posix.dirname(rel);
        while (dir && dir !== '.') {
            dirs.add(dir);
            const parent = path.posix.dirname(dir);
            if (parent === dir) {
                break;
            }
            dir = parent;
        }
    }
    return dirs;
}

function buildLogicalCasesForBinding(
    projectRootCanonicalUri: string,
    scenario: FeatureScenarioIdentity,
    exampleRows: readonly ExampleRowIdentity[],
    binding: FrameworkBindingIdentity,
    uriOptions?: CanonicalUriOptions
): readonly LogicalCaseIdentity[] {
    if (exampleRows.length > 0) {
        return Object.freeze(
            exampleRows.map(example =>
                createLogicalCaseIdentity(
                    {
                        projectRootUri: projectRootCanonicalUri,
                        frameworkId: PYTEST_BDD_FRAMEWORK_ID,
                        scenario,
                        example,
                        binding
                    },
                    uriOptions
                )
            )
        );
    }

    return Object.freeze([
        createLogicalCaseIdentity(
            {
                projectRootUri: projectRootCanonicalUri,
                frameworkId: PYTEST_BDD_FRAMEWORK_ID,
                scenario,
                binding
            },
            uriOptions
        )
    ]);
}

interface NormalizedFeatureRecord {
    readonly canonicalUri: string;
    readonly relativePath: string;
    readonly scenarios: readonly ExtractedFeatureScenarioIdentities[];
}

interface NormalizedModuleRecord {
    readonly canonicalUri: string;
    readonly relativePath: string;
    readonly source: string;
}

/**
 * Builds a deterministic, static `pytest-bdd` scenario binding graph for a project.
 */
export function buildPytestBddBindingGraph(input: PytestBddBindingGraphInput): PytestBddBindingGraph {
    const uriOptions = input.uriOptions;
    const projectRootCanonicalUri = canonicalizeResourceUri(input.projectRootUri, uriOptions);
    if (!projectRootCanonicalUri) {
        throw new Error('projectRootUri must be a non-empty URI or path.');
    }

    const explicitBaseDir = input.featuresBaseDir?.trim();
    const configResolved = !explicitBaseDir
        ? resolveConfiguredFeaturesBaseDir(input.configFiles)
        : undefined;
    const configuredFeaturesBaseDir = explicitBaseDir || configResolved?.value;
    const configuredFeaturesBaseDirSource = explicitBaseDir
        ? 'explicit_configuration'
        : configResolved?.sourceFile;

    // Normalize and sort features deterministically
    const normalizedFeatures: NormalizedFeatureRecord[] = input.features
        .map(f => ({
            canonicalUri: canonicalizeResourceUri(f.uri, uriOptions),
            relativePath: normalizeProjectRelativePath(f.relativePath),
            scenarios: f.scenarios
        }))
        .filter(f => Boolean(f.canonicalUri && f.relativePath))
        .sort((a, b) => a.relativePath.localeCompare(b.relativePath));

    const caseSensitive = isResourceUriCaseSensitive(projectRootCanonicalUri, uriOptions);
    const toLookupKey = (p: string): string => (caseSensitive ? p : p.toLowerCase());

    const featureByRelativePath = new Map<string, NormalizedFeatureRecord>();
    const knownFeaturePaths = new Set<string>();
    for (const f of normalizedFeatures) {
        const lookupKey = toLookupKey(f.relativePath);
        if (!featureByRelativePath.has(lookupKey)) {
            featureByRelativePath.set(lookupKey, f);
        }
        knownFeaturePaths.add(lookupKey);
    }
    const knownFeatureDirs = buildKnownDirectorySet(Array.from(knownFeaturePaths));

    // Normalize and sort Python modules deterministically
    const normalizedModules: NormalizedModuleRecord[] = input.modules
        .map(m => ({
            canonicalUri: canonicalizeResourceUri(m.uri, uriOptions),
            relativePath: normalizeProjectRelativePath(m.relativePath),
            source: m.source
        }))
        .filter(m => Boolean(m.canonicalUri && m.relativePath))
        .sort((a, b) => a.relativePath.localeCompare(b.relativePath));

    const resolvedBindings: PytestBddResolvedScenarioBinding[] = [];
    const allLogicalCases: LogicalCaseIdentity[] = [];
    const dynamicBindings: PytestBddDynamicBindingRecord[] = [];
    const diagnostics: PytestBddBindingDiagnostic[] = [];
    let suppressedBulkBindingCount = 0;

    // Track binding ordinals per `(moduleUri, bindingKind, symbolName)` to avoid collisions
    const bindingOrdinalCounter = new Map<string, number>();
    const nextBindingOrdinal = (moduleUri: string, kind: string, symbolName: string): number => {
        const key = `${moduleUri}::${kind}::${symbolName}`;
        const ord = bindingOrdinalCounter.get(key) ?? 0;
        bindingOrdinalCounter.set(key, ord + 1);
        return ord;
    };

    for (const mod of normalizedModules) {
        const extracted = extractPytestBddModuleBindings(mod.source);

        // Scenarios explicitly bound in THIS module (keyed by `${featureCanonicalUri}::${scenarioName}`)
        const explicitlyBoundInModule = new Set<string>();
        // Scenarios already bulk-bound in THIS module (keyed by `${featureCanonicalUri}::${scenarioId}`)
        const bulkBoundInModule = new Set<string>();

        // -------------------------------------------------------------------
        // Pass 1: Explicit `@scenario(...)` decorators (always precede bulk)
        // -------------------------------------------------------------------
        for (const dec of extracted.scenarioDecorators) {
            if (dec.evaluationStatus === 'dynamic' || !dec.featurePath || dec.scenarioName === undefined) {
                const reason = dec.dynamicReason ?? 'dynamic_feature_path';
                const rawExpr =
                    dec.rawFeaturePathArg ??
                    dec.rawScenarioNameArg ??
                    dec.rawFeaturesBaseDirArg ??
                    dec.decoratorExpression;
                dynamicBindings.push(
                    Object.freeze({
                        kind: 'scenario_decorator',
                        reason,
                        moduleCanonicalUri: mod.canonicalUri,
                        moduleRelativePath: mod.relativePath,
                        span: dec.decoratorRange,
                        rawExpression: rawExpr,
                        ...(dec.functionName ? { functionName: dec.functionName } : {}),
                        requiresTrustedCollection: true
                    })
                );
                diagnostics.push(
                    Object.freeze({
                        code: 'dynamic_binding',
                        severity: 'info',
                        message: `Dynamic @scenario binding in '${mod.relativePath}' (${reason}) cannot be resolved statically and requires trusted pytest collection.`,
                        moduleCanonicalUri: mod.canonicalUri,
                        moduleRelativePath: mod.relativePath,
                        span: dec.decoratorRange,
                        rawTarget: rawExpr,
                        requiresTrustedCollection: true
                    })
                );
                continue;
            }

            const resolvedPath = resolveFeatureTargetPath(
                dec.featurePath,
                dec.featuresBaseDirStatus === 'static' ? dec.featuresBaseDir : undefined,
                configuredFeaturesBaseDir,
                mod.relativePath,
                knownFeaturePaths,
                knownFeatureDirs,
                toLookupKey
            );

            if (!resolvedPath.ok || resolvedPath.normalizedRelativePath === undefined) {
                diagnostics.push(
                    Object.freeze({
                        code: 'path_escapes_project_root',
                        severity: 'warning',
                        message: `@scenario target '${dec.featurePath}' in '${mod.relativePath}' resolves outside the project root.`,
                        moduleCanonicalUri: mod.canonicalUri,
                        moduleRelativePath: mod.relativePath,
                        span: dec.featurePathSpan ?? dec.decoratorRange,
                        rawTarget: dec.featurePath
                    })
                );
                continue;
            }

            const targetFeature = featureByRelativePath.get(toLookupKey(resolvedPath.normalizedRelativePath));
            if (!targetFeature) {
                diagnostics.push(
                    Object.freeze({
                        code: 'missing_feature',
                        severity: 'warning',
                        message: `Feature file '${resolvedPath.normalizedRelativePath}' referenced by @scenario in '${mod.relativePath}' was not found.`,
                        moduleCanonicalUri: mod.canonicalUri,
                        moduleRelativePath: mod.relativePath,
                        span: dec.featurePathSpan ?? dec.decoratorRange,
                        rawTarget: dec.featurePath,
                        resolvedRelativePath: resolvedPath.normalizedRelativePath
                    })
                );
                continue;
            }

            const matchingScenarios = targetFeature.scenarios.filter(
                entry => entry.scenario.scenarioName === dec.scenarioName
            );

            if (matchingScenarios.length === 0) {
                diagnostics.push(
                    Object.freeze({
                        code: 'missing_scenario',
                        severity: 'warning',
                        message: `Scenario '${dec.scenarioName}' was not found in '${targetFeature.relativePath}' (referenced from '${mod.relativePath}').`,
                        moduleCanonicalUri: mod.canonicalUri,
                        moduleRelativePath: mod.relativePath,
                        span: dec.scenarioNameSpan ?? dec.decoratorRange,
                        rawTarget: dec.scenarioName,
                        resolvedRelativePath: targetFeature.relativePath,
                        featureCanonicalUri: targetFeature.canonicalUri,
                        scenarioName: dec.scenarioName
                    })
                );
                continue;
            }

            const hasDuplicateNameInFeature = matchingScenarios.length > 1;
            if (hasDuplicateNameInFeature) {
                diagnostics.push(
                    Object.freeze({
                        code: 'duplicate_scenario_name',
                        severity: 'warning',
                        message: `Feature '${targetFeature.relativePath}' contains ${matchingScenarios.length} scenarios named '${dec.scenarioName}'; @scenario in '${mod.relativePath}' matches multiple scenario definitions.`,
                        moduleCanonicalUri: mod.canonicalUri,
                        moduleRelativePath: mod.relativePath,
                        span: dec.scenarioNameSpan ?? dec.decoratorRange,
                        rawTarget: dec.scenarioName,
                        resolvedRelativePath: targetFeature.relativePath,
                        featureCanonicalUri: targetFeature.canonicalUri,
                        scenarioName: dec.scenarioName,
                        candidateScenarioIds: Object.freeze(matchingScenarios.map(m => m.scenario.id))
                    })
                );
            }

            explicitlyBoundInModule.add(`${targetFeature.canonicalUri}::${dec.scenarioName}`);

            for (const matched of matchingScenarios) {
                const symbolName = dec.functionName ?? `scenario:${dec.scenarioName}`;
                const bindingOrdinal = nextBindingOrdinal(mod.canonicalUri, 'scenario_decorator', symbolName);
                const bindingIdentity = createFrameworkBindingIdentity(
                    {
                        frameworkId: PYTEST_BDD_FRAMEWORK_ID,
                        bindingKind: 'scenario_decorator',
                        bindingSourceUri: mod.canonicalUri,
                        symbolName,
                        bindingOrdinal,
                        sourceLine: (dec.functionRange?.startLine ?? dec.decoratorRange.startLine) + 1
                    },
                    uriOptions
                );

                const logicalCases = buildLogicalCasesForBinding(
                    projectRootCanonicalUri,
                    matched.scenario,
                    matched.exampleRows,
                    bindingIdentity,
                    uriOptions
                );

                resolvedBindings.push(
                    Object.freeze({
                        binding: bindingIdentity,
                        bindingKind: 'scenario_decorator',
                        featureCanonicalUri: targetFeature.canonicalUri,
                        featureRelativePath: targetFeature.relativePath,
                        scenario: matched.scenario,
                        exampleRows: matched.exampleRows,
                        logicalCases,
                        moduleCanonicalUri: mod.canonicalUri,
                        moduleRelativePath: mod.relativePath,
                        navigationRange: dec.functionRange ?? dec.decoratorRange,
                        declarationRange: dec.decoratorRange,
                        ...(dec.functionName ? { functionName: dec.functionName } : {}),
                        ...(dec.functionRange ? { functionRange: dec.functionRange } : {}),
                        isAsync: dec.isAsync,
                        resolvedFromDirectory: false,
                        baseDirSource: resolvedPath.baseDirSource,
                        hasDuplicateScenarioNameInFeature: hasDuplicateNameInFeature,
                        hasCustomFilter: false
                    })
                );
                allLogicalCases.push(...logicalCases);
            }
        }

        // -------------------------------------------------------------------
        // Pass 2: Bulk `scenarios(...)` calls (skip explicitly bound names)
        // -------------------------------------------------------------------
        for (const call of extracted.scenariosCalls) {
            if (call.hasCustomFilter) {
                diagnostics.push(
                    Object.freeze({
                        code: 'bulk_custom_filter',
                        severity: 'info',
                        message: `scenarios() call in '${mod.relativePath}' uses a custom 'filter_' predicate; exact runtime filtering requires trusted pytest collection.`,
                        moduleCanonicalUri: mod.canonicalUri,
                        moduleRelativePath: mod.relativePath,
                        span: call.callRange,
                        requiresTrustedCollection: true
                    })
                );
            }

            if (call.featuresBaseDirStatus === 'dynamic') {
                const rawExpr = call.rawFeaturesBaseDirArg ?? call.calleeExpression;
                dynamicBindings.push(
                    Object.freeze({
                        kind: 'scenarios_bulk',
                        reason: 'dynamic_features_base_dir',
                        moduleCanonicalUri: mod.canonicalUri,
                        moduleRelativePath: mod.relativePath,
                        span: call.featuresBaseDirSpan ?? call.callRange,
                        rawExpression: rawExpr,
                        requiresTrustedCollection: true
                    })
                );
                diagnostics.push(
                    Object.freeze({
                        code: 'dynamic_binding',
                        severity: 'info',
                        message: `scenarios() call in '${mod.relativePath}' uses a dynamic features_base_dir and requires trusted pytest collection.`,
                        moduleCanonicalUri: mod.canonicalUri,
                        moduleRelativePath: mod.relativePath,
                        span: call.featuresBaseDirSpan ?? call.callRange,
                        rawTarget: rawExpr,
                        requiresTrustedCollection: true
                    })
                );
                continue;
            }

            for (const pathArg of call.pathArgs) {
                if (pathArg.evaluationStatus === 'dynamic' || pathArg.featurePath === undefined) {
                    const reason = pathArg.dynamicReason ?? 'dynamic_feature_path';
                    dynamicBindings.push(
                        Object.freeze({
                            kind: 'scenarios_bulk',
                            reason,
                            moduleCanonicalUri: mod.canonicalUri,
                            moduleRelativePath: mod.relativePath,
                            span: pathArg.span,
                            rawExpression: pathArg.rawValue || call.calleeExpression,
                            requiresTrustedCollection: true
                        })
                    );
                    diagnostics.push(
                        Object.freeze({
                            code: 'dynamic_binding',
                            severity: 'info',
                            message: `Dynamic scenarios() path argument in '${mod.relativePath}' (${reason}) cannot be resolved statically and requires trusted pytest collection.`,
                            moduleCanonicalUri: mod.canonicalUri,
                            moduleRelativePath: mod.relativePath,
                            span: pathArg.span,
                            rawTarget: pathArg.rawValue,
                            requiresTrustedCollection: true
                        })
                    );
                    continue;
                }

                const resolvedPath = resolveFeatureTargetPath(
                    pathArg.featurePath,
                    call.featuresBaseDirStatus === 'static' ? call.featuresBaseDir : undefined,
                    configuredFeaturesBaseDir,
                    mod.relativePath,
                    knownFeaturePaths,
                    knownFeatureDirs,
                    toLookupKey
                );

                if (!resolvedPath.ok || resolvedPath.normalizedRelativePath === undefined) {
                    diagnostics.push(
                        Object.freeze({
                            code: 'path_escapes_project_root',
                            severity: 'warning',
                            message: `scenarios() target '${pathArg.featurePath}' in '${mod.relativePath}' resolves outside the project root.`,
                            moduleCanonicalUri: mod.canonicalUri,
                            moduleRelativePath: mod.relativePath,
                            span: pathArg.span,
                            rawTarget: pathArg.featurePath
                        })
                    );
                    continue;
                }

                const normalizedTarget = resolvedPath.normalizedRelativePath;
                const exactFeature = featureByRelativePath.get(toLookupKey(normalizedTarget));
                let matchedFeatures: NormalizedFeatureRecord[];
                let resolvedFromDirectory = false;

                if (exactFeature) {
                    matchedFeatures = [exactFeature];
                } else {
                    const dirPrefix = normalizedTarget ? `${toLookupKey(normalizedTarget)}/` : '';
                    matchedFeatures = normalizedFeatures.filter(f =>
                        dirPrefix ? toLookupKey(f.relativePath).startsWith(dirPrefix) : true
                    );
                    resolvedFromDirectory = matchedFeatures.length > 0;
                }

                if (matchedFeatures.length === 0) {
                    diagnostics.push(
                        Object.freeze({
                            code: 'missing_feature',
                            severity: 'warning',
                            message: `Feature file or directory '${normalizedTarget || pathArg.featurePath}' referenced by scenarios() in '${mod.relativePath}' matched no .feature files.`,
                            moduleCanonicalUri: mod.canonicalUri,
                            moduleRelativePath: mod.relativePath,
                            span: pathArg.span,
                            rawTarget: pathArg.featurePath,
                            resolvedRelativePath: normalizedTarget
                        })
                    );
                    continue;
                }

                for (const feature of matchedFeatures) {
                    // Count duplicate scenario names inside this feature for transparent diagnostics
                    const nameCounts = new Map<string, number>();
                    for (const entry of feature.scenarios) {
                        nameCounts.set(
                            entry.scenario.scenarioName,
                            (nameCounts.get(entry.scenario.scenarioName) ?? 0) + 1
                        );
                    }
                    const reportedDuplicateNames = new Set<string>();

                    for (const entry of feature.scenarios) {
                        const explicitKey = `${feature.canonicalUri}::${entry.scenario.scenarioName}`;
                        if (explicitlyBoundInModule.has(explicitKey)) {
                            suppressedBulkBindingCount++;
                            continue;
                        }

                        const bulkKey = `${feature.canonicalUri}::${entry.scenario.id}`;
                        if (bulkBoundInModule.has(bulkKey)) {
                            diagnostics.push(
                                Object.freeze({
                                    code: 'duplicate_bulk_target',
                                    severity: 'info',
                                    message: `Scenario '${entry.scenario.scenarioName}' in '${feature.relativePath}' is targeted multiple times by scenarios() in '${mod.relativePath}'.`,
                                    moduleCanonicalUri: mod.canonicalUri,
                                    moduleRelativePath: mod.relativePath,
                                    span: pathArg.span,
                                    rawTarget: pathArg.featurePath,
                                    resolvedRelativePath: feature.relativePath,
                                    featureCanonicalUri: feature.canonicalUri,
                                    scenarioName: entry.scenario.scenarioName
                                })
                            );
                            continue;
                        }
                        bulkBoundInModule.add(bulkKey);

                        const dupCount = nameCounts.get(entry.scenario.scenarioName) ?? 1;
                        const hasDuplicateNameInFeature = dupCount > 1;
                        if (hasDuplicateNameInFeature && !reportedDuplicateNames.has(entry.scenario.scenarioName)) {
                            reportedDuplicateNames.add(entry.scenario.scenarioName);
                            const dupIds = feature.scenarios
                                .filter(s => s.scenario.scenarioName === entry.scenario.scenarioName)
                                .map(s => s.scenario.id);
                            diagnostics.push(
                                Object.freeze({
                                    code: 'duplicate_scenario_name',
                                    severity: 'warning',
                                    message: `Feature '${feature.relativePath}' defines ${dupCount} scenarios named '${entry.scenario.scenarioName}' bound via scenarios() in '${mod.relativePath}'.`,
                                    moduleCanonicalUri: mod.canonicalUri,
                                    moduleRelativePath: mod.relativePath,
                                    span: pathArg.span,
                                    rawTarget: pathArg.featurePath,
                                    resolvedRelativePath: feature.relativePath,
                                    featureCanonicalUri: feature.canonicalUri,
                                    scenarioName: entry.scenario.scenarioName,
                                    candidateScenarioIds: Object.freeze(dupIds)
                                })
                            );
                        }

                        const symbolName = `scenarios:${feature.relativePath}#${entry.scenario.scenarioName}`;
                        const bindingOrdinal = nextBindingOrdinal(mod.canonicalUri, 'scenarios_bulk', symbolName);
                        const bindingIdentity = createFrameworkBindingIdentity(
                            {
                                frameworkId: PYTEST_BDD_FRAMEWORK_ID,
                                bindingKind: 'scenarios_bulk',
                                bindingSourceUri: mod.canonicalUri,
                                symbolName,
                                bindingOrdinal,
                                sourceLine: pathArg.span.startLine + 1
                            },
                            uriOptions
                        );

                        const logicalCases = buildLogicalCasesForBinding(
                            projectRootCanonicalUri,
                            entry.scenario,
                            entry.exampleRows,
                            bindingIdentity,
                            uriOptions
                        );

                        resolvedBindings.push(
                            Object.freeze({
                                binding: bindingIdentity,
                                bindingKind: 'scenarios_bulk',
                                featureCanonicalUri: feature.canonicalUri,
                                featureRelativePath: feature.relativePath,
                                scenario: entry.scenario,
                                exampleRows: entry.exampleRows,
                                logicalCases,
                                moduleCanonicalUri: mod.canonicalUri,
                                moduleRelativePath: mod.relativePath,
                                navigationRange: pathArg.span,
                                declarationRange: call.callRange,
                                isAsync: false,
                                resolvedFromDirectory,
                                baseDirSource: resolvedPath.baseDirSource,
                                hasDuplicateScenarioNameInFeature: hasDuplicateNameInFeature,
                                hasCustomFilter: call.hasCustomFilter
                            })
                        );
                        allLogicalCases.push(...logicalCases);
                    }
                }
            }
        }
    }

    const hasDynamicBindings = dynamicBindings.length > 0;
    const featuresByUri: Record<string, PytestBddFeatureBindingState> = {};

    for (const feature of normalizedFeatures) {
        const featureBindings = resolvedBindings.filter(b => b.featureCanonicalUri === feature.canonicalUri);
        const boundScenarioIds = new Set(featureBindings.map(b => b.scenario.id));
        const unboundScenarioIds = feature.scenarios
            .map(s => s.scenario.id)
            .filter(id => !boundScenarioIds.has(id));
        const totalScenarioCount = feature.scenarios.length;
        const boundScenarioCount = boundScenarioIds.size;
        const unboundScenarioCount = unboundScenarioIds.length;

        let status: PytestBddFeatureBindingStatus;
        if (totalScenarioCount > 0 && unboundScenarioCount === 0) {
            status = 'bound';
        } else if (boundScenarioCount > 0) {
            status = 'partially_bound';
        } else {
            status = 'unbound';
        }

        const boundModuleUris = Array.from(
            new Set(featureBindings.map(b => b.moduleCanonicalUri))
        ).sort();
        const logicalCaseCount = featureBindings.reduce(
            (sum, b) => sum + b.logicalCases.length,
            0
        );

        featuresByUri[feature.canonicalUri] = Object.freeze({
            featureCanonicalUri: feature.canonicalUri,
            relativePath: feature.relativePath,
            status,
            runnable: boundScenarioCount > 0,
            mayBeBoundDynamically: status !== 'bound' && hasDynamicBindings,
            totalScenarioCount,
            boundScenarioCount,
            unboundScenarioCount,
            logicalCaseCount,
            unboundScenarioIds: Object.freeze(unboundScenarioIds),
            boundModuleUris: Object.freeze(boundModuleUris),
            bindings: Object.freeze(featureBindings)
        });
    }

    return Object.freeze({
        projectRootCanonicalUri,
        ...(configuredFeaturesBaseDir !== undefined ? { configuredFeaturesBaseDir } : {}),
        ...(configuredFeaturesBaseDirSource !== undefined ? { configuredFeaturesBaseDirSource } : {}),
        bindings: Object.freeze(resolvedBindings),
        logicalCases: Object.freeze(allLogicalCases),
        featuresByUri: Object.freeze(featuresByUri),
        dynamicBindings: Object.freeze(dynamicBindings),
        diagnostics: Object.freeze(diagnostics),
        hasDynamicBindings,
        suppressedBulkBindingCount
    });
}

// ---------------------------------------------------------------------------
// 4. Navigation, Query, and Ownership Adapters
// ---------------------------------------------------------------------------

export function getFeatureBindingState(
    graph: PytestBddBindingGraph,
    featureUri: string,
    uriOptions?: CanonicalUriOptions
): PytestBddFeatureBindingState | undefined {
    const canonical = canonicalizeResourceUri(featureUri, uriOptions);
    return graph.featuresByUri[canonical];
}

export function getScenarioBindings(
    graph: PytestBddBindingGraph,
    featureUri: string,
    scenarioName: string,
    scenarioOrdinal?: number,
    uriOptions?: CanonicalUriOptions,
    ruleScope?: { readonly ruleName?: string; readonly ruleOrdinal?: number }
): readonly PytestBddResolvedScenarioBinding[] {
    const state = getFeatureBindingState(graph, featureUri, uriOptions);
    if (!state) {
        return [];
    }
    const trimmedName = scenarioName.trim();
    return Object.freeze(
        state.bindings.filter(b => {
            if (b.scenario.scenarioName !== trimmedName) {
                return false;
            }
            if (scenarioOrdinal !== undefined && b.scenario.scenarioOrdinal !== scenarioOrdinal) {
                return false;
            }
            if (ruleScope !== undefined) {
                const expectedRuleName = ruleScope.ruleName || undefined;
                const actualRuleName = b.scenario.ruleName || undefined;
                if (actualRuleName !== expectedRuleName) {
                    return false;
                }
                if (
                    expectedRuleName !== undefined &&
                    ruleScope.ruleOrdinal !== undefined &&
                    (b.scenario.ruleOrdinal ?? 0) !== ruleScope.ruleOrdinal
                ) {
                    return false;
                }
            }
            return true;
        })
    );
}

export function getModuleBindings(
    graph: PytestBddBindingGraph,
    moduleUri: string,
    uriOptions?: CanonicalUriOptions
): {
    readonly bindings: readonly PytestBddResolvedScenarioBinding[];
    readonly dynamicBindings: readonly PytestBddDynamicBindingRecord[];
    readonly diagnostics: readonly PytestBddBindingDiagnostic[];
} {
    const canonical = canonicalizeResourceUri(moduleUri, uriOptions);
    return Object.freeze({
        bindings: Object.freeze(graph.bindings.filter(b => b.moduleCanonicalUri === canonical)),
        dynamicBindings: Object.freeze(graph.dynamicBindings.filter(d => d.moduleCanonicalUri === canonical)),
        diagnostics: Object.freeze(graph.diagnostics.filter(d => d.moduleCanonicalUri === canonical))
    });
}

/**
 * Converts resolved static bindings in a `PytestBddBindingGraph` into deduplicated
 * `FeatureFrameworkBinding` records consumed by `resolveFeatureFrameworkOwnership`.
 */
export function toFeatureFrameworkBindings(
    graph: PytestBddBindingGraph
): readonly FeatureFrameworkBinding[] {
    const seen = new Set<string>();
    const results: FeatureFrameworkBinding[] = [];

    for (const item of graph.bindings) {
        const key = `${item.featureCanonicalUri}::${item.moduleCanonicalUri}::${item.bindingKind}::${item.functionName ?? ''}`;
        if (seen.has(key)) {
            continue;
        }
        seen.add(key);

        const bindingLabel = item.functionName
            ? `@scenario ${item.moduleRelativePath}::${item.functionName}`
            : `scenarios() in ${item.moduleRelativePath}`;

        results.push(
            Object.freeze({
                featureCanonicalUri: item.featureCanonicalUri,
                frameworkId: PYTEST_BDD_FRAMEWORK_ID,
                bindingId: item.binding.id,
                bindingSourceCanonicalUri: item.moduleCanonicalUri,
                confidence: 'high',
                reason: `Static pytest-bdd binding (${bindingLabel}) resolves '${item.featureRelativePath}'.`
            })
        );
    }

    return Object.freeze(results);
}
