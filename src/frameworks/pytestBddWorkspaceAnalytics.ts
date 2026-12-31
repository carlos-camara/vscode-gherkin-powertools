import * as fs from 'fs';
import * as path from 'path';
import type { GherkinDocument, Step } from '@cucumber/messages';
import { parseGherkin } from '../parser';
import { canonicalizeResourceUri, isResourceUriCaseSensitive } from '../utils/uriCanonicalizer';
import {
    FrameworkOperationResult,
    ProjectDetectionEvidence,
    okResult
} from './contracts';
import { extractFeatureIdentitiesFromGherkinDocument } from './identities';
import {
    FrameworkProjectDescriptor,
    resolveFeatureFrameworkOwnership
} from './ownership';
import {
    PytestBddBindingGraph,
    PytestBddConfigFileInput,
    PytestBddFeatureInput,
    PytestBddModuleInput,
    PytestBddResolvedScenarioBinding,
    buildPytestBddBindingGraph,
    getFeatureBindingState,
    getScenarioBindings,
    toFeatureFrameworkBindings
} from './pytestBddBindings';
import {
    detectPytestBddStatically,
    toProjectDetectionEvidence
} from './pytestBddDetection';
import {
    PytestBddFixtureIntelligenceIndex,
    PytestBddFunctionSymbolRecord,
    buildPytestBddFixtureIntelligenceIndex,
    classifyPythonFunctionParameter
} from './pytestBddFixtures';
import {
    PytestBddModuleVisibilityScope,
    PytestBddScopedStepDefinition,
    PytestBddVisibilityIndex,
    buildPytestBddVisibilityIndex,
    resolveEffectiveGherkinStepKeywords,
    resolveFixtureInScope,
    resolveModuleVisibilityScope,
    resolveStepInScope
} from './pytestBddVisibility';

/**
 * Pure, zero-`vscode`, zero-execution workspace analytics engine for `pytest-bdd`.
 *
 * Shared single source of truth powering:
 * - Project Health Dashboard (`calculateHealthMetrics` in `src/statistics.ts`)
 * - Scoped Impact Analysis (`ImpactAnalyzer` in `src/impactAnalysis.ts`)
 * - Static CLI & SARIF analysis (`src/cli/index.ts`, `src/cli/sarif.ts`)
 *
 * Design invariants:
 * - Zero `vscode` imports and zero workspace Python execution/imports.
 * - Uses the exact same static binding graph (`PytestBddBindingGraph`),
 *   visibility/shadowing index (`PytestBddVisibilityIndex`), and fixture
 *   dependency index (`PytestBddFixtureIntelligenceIndex`) as editor intelligence.
 * - Never emits false definitive `undefined-step` errors for unbound features,
 *   dynamic bindings, custom parsers, dynamic step expressions, or dynamic
 *   `pytest_plugins` / fixtures; always reports explicit `staticCompleteness`
 *   (`'complete' | 'partial'`) and structured `uncertainties`.
 */

const MAX_OUTLINE_ROWS_EVALUATED = 100;

export type PytestBddStaticCompleteness = 'complete' | 'partial';

export type PytestBddUncertaintyKind =
    | 'unbound_feature'
    | 'dynamic_binding'
    | 'custom_parser'
    | 'dynamic_step_expression'
    | 'dynamic_plugin_or_fixture'
    | 'bounded_outline_expansion'
    | 'ambiguous_framework_ownership'
    | 'missing_or_deleted_file'
    | 'parse_error';

export interface PytestBddUncertaintyItem {
    readonly kind: PytestBddUncertaintyKind;
    readonly uri: string;
    readonly line?: number;
    readonly message: string;
}

export interface PytestBddAnalyzedStepInput {
    readonly id: string;
    readonly uri: string;
    readonly line: number;
    readonly keyword: string;
    readonly effectiveKeyword: 'given' | 'when' | 'then';
    readonly text: string;
    readonly isBackground: boolean;
}

export interface PytestBddAnalyzedScenarioInput {
    readonly id: string;
    readonly featureCanonicalUri: string;
    readonly featureName: string;
    readonly ruleName?: string;
    readonly ruleOrdinal?: number;
    readonly scenarioName: string;
    readonly scenarioLine: number;
    readonly scenarioOrdinal: number;
    readonly isOutline: boolean;
    readonly exampleColumns: readonly string[];
    readonly exampleRows: ReadonlyArray<{
        readonly line: number;
        readonly values: readonly string[];
        readonly columns?: readonly string[];
    }>;
    readonly steps: readonly PytestBddAnalyzedStepInput[];
}

export interface PytestBddAnalyzedFeatureInput {
    readonly featureCanonicalUri: string;
    readonly featureName: string;
    readonly scenarios: readonly PytestBddAnalyzedScenarioInput[];
}

export interface PytestBddWorkspaceAnalyticsInput {
    readonly projectRootCanonicalUri: string;
    readonly bindingGraph: PytestBddBindingGraph;
    readonly visibilityIndex: PytestBddVisibilityIndex;
    readonly fixtureIndex: PytestBddFixtureIntelligenceIndex;
    readonly features: readonly PytestBddAnalyzedFeatureInput[];
}

export interface PytestBddUncertainStepFinding {
    readonly step: PytestBddAnalyzedStepInput;
    readonly kind: PytestBddUncertaintyKind;
    readonly reason: string;
}

export interface PytestBddAmbiguousStepFinding {
    readonly step: PytestBddAnalyzedStepInput;
    readonly matchingDefs: readonly PytestBddScopedStepDefinition[];
}

export interface PytestBddDuplicateStepGroup {
    readonly pattern: string;
    readonly scopeUri: string;
    readonly stepDefs: readonly PytestBddScopedStepDefinition[];
}

export interface PytestBddProjectHealthAnalytics {
    readonly projectRootCanonicalUri: string;
    readonly totalStepDefs: number;
    readonly matchedStepCount: number;
    readonly undefinedSteps: readonly PytestBddAnalyzedStepInput[];
    readonly ambiguousSteps: readonly PytestBddAmbiguousStepFinding[];
    readonly uncertainSteps: readonly PytestBddUncertainStepFinding[];
    readonly unusedStepDefs: readonly PytestBddScopedStepDefinition[];
    readonly duplicatedStepDefs: readonly PytestBddDuplicateStepGroup[];
    readonly unboundFeatureUris: readonly string[];
    readonly dynamicBindingCount: number;
    readonly staticCompleteness: PytestBddStaticCompleteness;
    readonly uncertainties: readonly PytestBddUncertaintyItem[];
}

export interface PytestBddImpactedCase {
    readonly id: string;
    readonly scenarioId: string;
    readonly featureId: string;
    readonly uri: string;
    readonly line: number;
    readonly scenarioName: string;
    readonly isOutlineRow: boolean;
    readonly viaBackground: boolean;
    readonly viaSharedStep: boolean;
    readonly viaFixture: boolean;
    readonly isAmbiguous: boolean;
}

export interface PytestBddImpactAnalysisResult {
    readonly framework: 'pytest-bdd';
    readonly affectedFeatures: number;
    readonly affectedScenarios: number;
    readonly affectedOutlineRows: number;
    readonly severity: 'Low' | 'Medium' | 'High';
    readonly affectedFeatureUris: readonly string[];
    readonly affectedCases: readonly PytestBddImpactedCase[];
    readonly affectedFixtures: readonly string[];
    readonly isAmbiguous: boolean;
    readonly unsupportedDependencies: readonly PytestBddUncertaintyItem[];
    readonly isIncomplete: boolean;
    readonly staticCompleteness: PytestBddStaticCompleteness;
}

export interface PytestBddStepRowInput {
    readonly columns?: readonly string[];
    readonly values: readonly string[];
    readonly line?: number;
}

export interface PytestBddExpandedStepCandidate {
    readonly text: string;
    readonly rowLines: readonly number[];
    readonly hasMissingPlaceholder: boolean;
}

export interface PytestBddStepExpansionResult {
    readonly candidates: readonly PytestBddExpandedStepCandidate[];
    readonly isParameterized: boolean;
    readonly wasBounded: boolean;
    readonly totalRowCount: number;
    readonly evaluatedRowCount: number;
}

function expandStepPlaceholdersDetailed(
    text: string,
    columns: readonly string[],
    values: readonly string[]
): {
    readonly rendered: string;
    readonly hasMissingPlaceholder: boolean;
    readonly anySubstituted: boolean;
} {
    const colMap = new Map<string, string>();
    for (let i = 0; i < columns.length && i < values.length; i++) {
        const col = columns[i];
        if (col && values[i] !== undefined) {
            colMap.set(col, values[i]);
        }
    }
    let hasMissingPlaceholder = false;
    let anySubstituted = false;
    const rendered = text.replace(/<([^<>\r\n]+)>/g, (full, name: string) => {
        if (colMap.has(name)) {
            anySubstituted = true;
            return colMap.get(name)!;
        }
        const looksLikeMarkupOrUri =
            name.startsWith('/') ||
            name.endsWith('/') ||
            name.includes('://') ||
            name.includes('=') ||
            name.includes(',') ||
            name.includes(';') ||
            /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(name);
        if (!looksLikeMarkupOrUri) {
            hasMissingPlaceholder = true;
        }
        return full;
    });
    return { rendered, hasMissingPlaceholder, anySubstituted };
}

/**
 * Expands Gherkin `<placeholder>` tokens for a single step within a consuming scenario
 * using `pytest-bdd` 8.x/9.x semantics:
 * - For both Background steps (`Feature` and `Rule`) and Scenario Outline steps, rows of
 *   the consuming Scenario Outline substitute matching `<column>` placeholders.
 * - For Background steps, placeholders whose names do not appear in the consuming row's
 *   Examples header (such as `<not_expanded>`) remain literal rather than becoming
 *   missing-placeholder errors.
 * - Normal (non-Outline) scenarios evaluate inherited Background steps literally.
 * - Work is bounded by `maxRows` (default 100) and records `wasBounded` explicitly.
 */
export function expandPytestBddStepForScenario(options: {
    readonly stepText: string;
    readonly isBackground: boolean;
    readonly isOutline: boolean;
    readonly defaultColumns?: readonly string[];
    readonly rows: readonly PytestBddStepRowInput[];
    readonly maxRows?: number;
}): PytestBddStepExpansionResult {
    const { stepText, isBackground, isOutline, rows } = options;
    const defaultColumns = options.defaultColumns ?? [];
    const totalRowCount = rows.length;

    if (!isOutline || totalRowCount === 0 || !stepText.includes('<')) {
        return {
            candidates: [{ text: stepText, rowLines: [], hasMissingPlaceholder: false }],
            isParameterized: false,
            wasBounded: false,
            totalRowCount,
            evaluatedRowCount: 0
        };
    }

    const limit = options.maxRows ?? MAX_OUTLINE_ROWS_EVALUATED;
    const wasBounded = totalRowCount > limit;
    const rowsToEval = wasBounded ? rows.slice(0, limit) : rows;
    const byKey = new Map<
        string,
        { text: string; rowLines: number[]; hasMissingPlaceholder: boolean }
    >();
    let anySubstituted = false;

    for (const row of rowsToEval) {
        const cols = row.columns && row.columns.length > 0 ? row.columns : defaultColumns;
        const expanded = expandStepPlaceholdersDetailed(stepText, cols, row.values);
        if (expanded.anySubstituted) {
            anySubstituted = true;
        }
        // In pytest-bdd, Background steps keep unreferenced `<placeholder>` tokens literally
        const effectiveMissing = isBackground ? false : expanded.hasMissingPlaceholder;
        const key = `${effectiveMissing ? 'M:' : 'R:'}${expanded.rendered}`;
        let entry = byKey.get(key);
        if (!entry) {
            entry = {
                text: expanded.rendered,
                rowLines: [],
                hasMissingPlaceholder: effectiveMissing
            };
            byKey.set(key, entry);
        }
        if (row.line !== undefined) {
            entry.rowLines.push(row.line);
        }
    }

    return {
        candidates: Array.from(byKey.values()),
        isParameterized: isBackground ? anySubstituted : true,
        wasBounded,
        totalRowCount,
        evaluatedRowCount: rowsToEval.length
    };
}

function makeStepKey(def: PytestBddScopedStepDefinition): string {
    const dec = def.compiled.decorator;
    return `${def.sourceModuleCanonicalUri}:${dec.decoratorRange.startLine}:${dec.decoratorRange.startCol}:${dec.pattern}`;
}

function makeCompiledStepKey(sourceModuleCanonicalUri: string, compiled: PytestBddScopedStepDefinition['compiled']): string {
    const dec = compiled.decorator;
    return `${sourceModuleCanonicalUri}:${dec.decoratorRange.startLine}:${dec.decoratorRange.startCol}:${dec.pattern}`;
}

function makeFixtureProducerKey(sourceModuleCanonicalUri: string, fixtureName: string): string {
    return `${sourceModuleCanonicalUri}::${fixtureName}`;
}

function computeImpactSeverity(
    affectedScenarios: number,
    affectedCasesCount: number,
    affectedOutlineRows: number
): 'Low' | 'Medium' | 'High' {
    const weight = affectedOutlineRows > 0 ? Math.max(affectedScenarios, affectedCasesCount) : affectedScenarios;
    if (weight >= 20) {
        return 'High';
    }
    if (weight >= 5) {
        return 'Medium';
    }
    return 'Low';
}

/**
 * Pure extractor turning a parsed `@cucumber/messages` `GherkinDocument` into
 * structured scenarios, outline example rows, and effective-keyword steps
 * (including `Feature`-level and `Rule`-level `Background` steps).
 */
export function extractAnalyzedFeatureFromGherkinDocument(
    featureUri: string,
    doc: GherkinDocument
): PytestBddAnalyzedFeatureInput | undefined {
    const feature = doc.feature;
    if (!feature) {
        return undefined;
    }

    const featureCanonicalUri = canonicalizeResourceUri(featureUri);
    const featureName = feature.name || 'Unnamed Feature';
    const scenarios: PytestBddAnalyzedScenarioInput[] = [];
    const seenOrdinalByScope = new Map<string, number>();
    const seenRuleOrdinalByName = new Map<string, number>();

    const toAnalyzedSteps = (
        rawSteps: readonly Step[],
        isBackground: boolean
    ): PytestBddAnalyzedStepInput[] => {
        const effective = resolveEffectiveGherkinStepKeywords(
            rawSteps.map(s => ({ keyword: s.keyword || '', text: s.text || '', keywordType: s.keywordType }))
        );
        return rawSteps.map((s, idx) => {
            const line = s.location?.line ?? 1;
            const eff = effective[idx]?.effectiveKeyword ?? 'given';
            return {
                id: `${featureCanonicalUri}#step:${line}`,
                uri: featureCanonicalUri,
                line,
                keyword: (s.keyword || '').trim(),
                effectiveKeyword: eff,
                text: s.text || '',
                isBackground
            };
        });
    };

    const featureBgSteps: PytestBddAnalyzedStepInput[] = [];
    for (const child of feature.children || []) {
        if (child.background?.steps) {
            featureBgSteps.push(...toAnalyzedSteps(child.background.steps, true));
        }
    }

    const processScenario = (
        sc: NonNullable<NonNullable<typeof feature.children>[number]['scenario']>,
        inheritedBgSteps: readonly PytestBddAnalyzedStepInput[],
        ruleName: string | undefined,
        ruleOrdinal: number
    ) => {
        const scName = (sc.name || '').trim();
        const scLine = sc.location?.line ?? 1;
        const scopeKey = JSON.stringify([ruleName ?? '', ruleOrdinal, scName]);
        const ord = seenOrdinalByScope.get(scopeKey) ?? 0;
        seenOrdinalByScope.set(scopeKey, ord + 1);

        const isOutline = Boolean(sc.examples && sc.examples.length > 0);
        const exampleColumns: string[] = [];
        const exampleRows: Array<{ line: number; values: readonly string[]; columns?: readonly string[] }> = [];

        if (isOutline && sc.examples) {
            for (const ex of sc.examples) {
                const headerCols = (ex.tableHeader?.cells || []).map(c => String(c.value ?? ''));
                if (exampleColumns.length === 0 && headerCols.length > 0) {
                    exampleColumns.push(...headerCols);
                }
                for (const row of ex.tableBody || []) {
                    exampleRows.push({
                        line: row.location?.line ?? scLine,
                        values: (row.cells || []).map(c => String(c.value ?? '')),
                        columns: headerCols
                    });
                }
            }
        }

        const ownSteps = toAnalyzedSteps(sc.steps || [], false);
        scenarios.push({
            id: `${featureCanonicalUri}#scenario:${scLine}`,
            featureCanonicalUri,
            featureName,
            ...(ruleName !== undefined ? { ruleName, ruleOrdinal } : {}),
            scenarioName: scName,
            scenarioLine: scLine,
            scenarioOrdinal: ord,
            isOutline,
            exampleColumns,
            exampleRows,
            steps: [...inheritedBgSteps, ...ownSteps]
        });
    };

    for (const child of feature.children || []) {
        if (child.scenario) {
            processScenario(child.scenario, featureBgSteps, undefined, 0);
        } else if (child.rule) {
            const ruleName = (child.rule.name || '').trim() || undefined;
            const ruleKey = ruleName ?? '';
            const ruleOrd = seenRuleOrdinalByName.get(ruleKey) ?? 0;
            seenRuleOrdinalByName.set(ruleKey, ruleOrd + 1);
            const ruleBgSteps: PytestBddAnalyzedStepInput[] = [...featureBgSteps];
            for (const rc of child.rule.children || []) {
                if (rc.background?.steps) {
                    ruleBgSteps.push(...toAnalyzedSteps(rc.background.steps, true));
                }
            }
            for (const rc of child.rule.children || []) {
                if (rc.scenario) {
                    processScenario(rc.scenario, ruleBgSteps, ruleName, ruleOrd);
                }
            }
        }
    }

    return {
        featureCanonicalUri,
        featureName,
        scenarios
    };
}

/**
 * Evaluates a `pytest-bdd` project's step definitions, bindings, visibility scopes,
 * and static completeness cleanly without executing any Python code.
 */
export function analyzePytestBddProjectHealth(
    input: PytestBddWorkspaceAnalyticsInput
): PytestBddProjectHealthAnalytics {
    const { projectRootCanonicalUri, bindingGraph, visibilityIndex, features } = input;
    const scopeCache = new Map<string, PytestBddModuleVisibilityScope>();
    const getScope = (moduleUri: string): PytestBddModuleVisibilityScope => {
        let s = scopeCache.get(moduleUri);
        if (!s) {
            s = resolveModuleVisibilityScope(visibilityIndex, moduleUri);
            scopeCache.set(moduleUri, s);
        }
        return s;
    };

    const allStaticDefs = new Map<string, PytestBddScopedStepDefinition>();
    const matchedDefKeys = new Set<string>();
    const uncertaintiesMap = new Map<string, PytestBddUncertaintyItem>();
    const addUncertainty = (item: PytestBddUncertaintyItem) => {
        const key = `${item.kind}|${item.uri}|${item.line ?? -1}|${item.message}`;
        if (!uncertaintiesMap.has(key)) {
            uncertaintiesMap.set(key, item);
        }
    };

    const duplicateGroups: PytestBddDuplicateStepGroup[] = [];
    for (const mod of Object.values(visibilityIndex.modulesByUri)) {
        const byPattern = new Map<string, PytestBddScopedStepDefinition[]>();
        for (const compiled of mod.compiledSteps) {
            const dec = compiled.decorator;
            const scopedDef: PytestBddScopedStepDefinition = {
                origin: mod.isConftest ? 'conftest' : 'test_module',
                tierRank: 0,
                sourceModuleCanonicalUri: mod.canonicalUri,
                sourceRelativePath: mod.relativePath,
                compiled,
                viaNamedImport: false
            };
            if (dec.evaluationStatus === 'static') {
                if (dec.parserKind !== 'custom' && compiled.ok) {
                    allStaticDefs.set(makeStepKey(scopedDef), scopedDef);
                    const dupKey = `${dec.type}|${dec.parserKind}|${dec.pattern}`;
                    const list = byPattern.get(dupKey) ?? [];
                    list.push(scopedDef);
                    byPattern.set(dupKey, list);
                } else {
                    addUncertainty({
                        kind: 'custom_parser',
                        uri: mod.canonicalUri,
                        line: dec.decoratorRange.startLine + 1,
                        message:
                            compiled.error ??
                            `Step definition in ${mod.relativePath} uses a custom or statically unsupported parser that cannot be statically matched.`
                    });
                }
            } else {
                addUncertainty({
                    kind: 'dynamic_step_expression',
                    uri: mod.canonicalUri,
                    line: dec.decoratorRange.startLine + 1,
                    message: `Step definition in ${mod.relativePath} uses a dynamic expression that cannot be statically matched.`
                });
            }
        }
        for (const defs of byPattern.values()) {
            if (defs.length > 1) {
                duplicateGroups.push({
                    pattern: defs[0].compiled.decorator.pattern,
                    scopeUri: mod.canonicalUri,
                    stepDefs: Object.freeze(defs)
                });
            }
        }
        const scopeForMod = getScope(mod.canonicalUri);
        if (scopeForMod.hasUnknownOrDynamicPlugins) {
            addUncertainty({
                kind: 'dynamic_plugin_or_fixture',
                uri: mod.canonicalUri,
                message: `${mod.relativePath} declares dynamic or external pytest_plugins; additional step definitions or fixtures may exist at runtime.`
            });
        }
    }

    for (const dyn of bindingGraph.dynamicBindings) {
        addUncertainty({
            kind: 'dynamic_binding',
            uri: dyn.moduleCanonicalUri,
            line: dyn.span.startLine + 1,
            message: `Dynamic pytest-bdd scenario binding (${dyn.reason}) in ${dyn.moduleRelativePath} requires trusted pytest collection for complete resolution.`
        });
    }

    const undefinedStepsByKey = new Map<string, PytestBddAnalyzedStepInput>();
    const ambiguousStepsByKey = new Map<string, PytestBddAmbiguousStepFinding>();
    const uncertainStepsByKey = new Map<string, PytestBddUncertainStepFinding>();
    const unboundFeatureUris: string[] = [];
    let matchedStepCount = 0;

    for (const feature of features) {
        const featState = getFeatureBindingState(bindingGraph, feature.featureCanonicalUri);
        if (!featState || featState.status === 'unbound') {
            unboundFeatureUris.push(feature.featureCanonicalUri);
            addUncertainty({
                kind: 'unbound_feature',
                uri: feature.featureCanonicalUri,
                message: `Feature "${feature.featureName}" has no static @scenario/scenarios() binding in this pytest-bdd project.`
            });
            for (const sc of feature.scenarios) {
                for (const st of sc.steps) {
                    const stKey = `${st.uri}:${st.line}`;
                    if (!uncertainStepsByKey.has(stKey)) {
                        uncertainStepsByKey.set(stKey, {
                            step: st,
                            kind: 'unbound_feature',
                            reason: 'Feature has no static pytest-bdd scenario binding.'
                        });
                    }
                }
            }
            continue;
        }

        for (const sc of feature.scenarios) {
            const bindings = getScenarioBindings(
                bindingGraph,
                feature.featureCanonicalUri,
                sc.scenarioName,
                sc.scenarioOrdinal,
                undefined,
                sc.ruleName !== undefined ? { ruleName: sc.ruleName, ruleOrdinal: sc.ruleOrdinal } : undefined
            );

            if (bindings.length === 0) {
                addUncertainty({
                    kind: 'unbound_feature',
                    uri: feature.featureCanonicalUri,
                    line: sc.scenarioLine,
                    message: `Scenario "${sc.scenarioName}" has no static pytest-bdd binding.`
                });
                for (const st of sc.steps) {
                    const stKey = `${st.uri}:${st.line}`;
                    if (!uncertainStepsByKey.has(stKey)) {
                        uncertainStepsByKey.set(stKey, {
                            step: st,
                            kind: 'unbound_feature',
                            reason: `Scenario "${sc.scenarioName}" has no static pytest-bdd binding.`
                        });
                    }
                }
                continue;
            }

            const scopes = bindings.map(b => getScope(b.moduleCanonicalUri));

            for (const st of sc.steps) {
                const stKey = `${st.uri}:${st.line}`;
                const expansion = expandPytestBddStepForScenario({
                    stepText: st.text,
                    isBackground: st.isBackground,
                    isOutline: sc.isOutline,
                    defaultColumns: sc.exampleColumns,
                    rows: sc.exampleRows,
                    maxRows: MAX_OUTLINE_ROWS_EVALUATED
                });
                if (expansion.wasBounded) {
                    addUncertainty({
                        kind: 'bounded_outline_expansion',
                        uri: st.uri,
                        line: st.line,
                        message: `Scenario Outline step expansion bounded to ${expansion.evaluatedRowCount}/${expansion.totalRowCount} rows.`
                    });
                }

                const uniqueCandidateTexts = new Set<string>();
                let hasMissingPlaceholderRow = false;
                for (const cand of expansion.candidates) {
                    if (cand.hasMissingPlaceholder) {
                        hasMissingPlaceholderRow = true;
                    } else {
                        uniqueCandidateTexts.add(cand.text);
                    }
                }

                let anyMatched = false;
                let anyUndefined = hasMissingPlaceholderRow;
                let anyUncertain = false;
                let uncertainKind: PytestBddUncertaintyKind = 'custom_parser';
                let uncertainReason = '';
                const ambiguousDefMap = new Map<string, PytestBddScopedStepDefinition>();

                for (const scope of scopes) {
                    for (const rendered of uniqueCandidateTexts) {
                        const res = resolveStepInScope(scope, st.effectiveKeyword, rendered);
                        if (res.status === 'resolved' && res.winner) {
                            anyMatched = true;
                            matchedDefKeys.add(makeStepKey(res.winner.definition));
                        } else if (res.status === 'ambiguous') {
                            for (const cand of res.matches) {
                                matchedDefKeys.add(makeStepKey(cand.definition));
                                ambiguousDefMap.set(makeStepKey(cand.definition), cand.definition);
                            }
                        } else if (res.status === 'uncertain') {
                            anyUncertain = true;
                            uncertainReason = res.reasons.join('; ');
                            if (
                                res.uncertainDefinitions.some(
                                    d =>
                                        d.compiled.decorator.parserKind === 'custom' ||
                                        d.compiled.reason === 'unsupported_regex_feature' ||
                                        d.compiled.reason === 'unsupported_parse_format'
                                )
                            ) {
                                uncertainKind = 'custom_parser';
                            } else if (res.uncertainDefinitions.some(d => d.compiled.decorator.evaluationStatus === 'dynamic')) {
                                uncertainKind = 'dynamic_step_expression';
                            } else {
                                uncertainKind = 'dynamic_plugin_or_fixture';
                            }
                        } else {
                            anyUndefined = true;
                        }
                    }
                }

                if (ambiguousDefMap.size > 1) {
                    ambiguousStepsByKey.set(stKey, {
                        step: st,
                        matchingDefs: Object.freeze(Array.from(ambiguousDefMap.values()))
                    });
                }
                if (anyUncertain) {
                    if (!uncertainStepsByKey.has(stKey)) {
                        uncertainStepsByKey.set(stKey, {
                            step: st,
                            kind: uncertainKind,
                            reason: uncertainReason || 'Step could not be definitively proven undefined due to dynamic or custom constructs.'
                        });
                    }
                } else if (anyUndefined) {
                    if (!uncertainStepsByKey.has(stKey)) {
                        undefinedStepsByKey.set(stKey, st);
                    }
                } else if (anyMatched) {
                    matchedStepCount++;
                }
            }
        }
    }

    const unusedStepDefs: PytestBddScopedStepDefinition[] = [];
    // Only report unused step definitions when static analysis has no dynamic bindings,
    // unbound features, or bounded outline expansions that could consume definitions at runtime.
    const hasBoundedOutlineExpansion = Array.from(uncertaintiesMap.values()).some(
        u => u.kind === 'bounded_outline_expansion'
    );
    if (
        bindingGraph.dynamicBindings.length === 0 &&
        unboundFeatureUris.length === 0 &&
        !hasBoundedOutlineExpansion
    ) {
        for (const [key, def] of allStaticDefs.entries()) {
            if (!matchedDefKeys.has(key)) {
                unusedStepDefs.push(def);
            }
        }
    }

    const uncertainties = Object.freeze(Array.from(uncertaintiesMap.values()));
    const staticCompleteness: PytestBddStaticCompleteness =
        uncertainties.length === 0 ? 'complete' : 'partial';

    return {
        projectRootCanonicalUri,
        totalStepDefs: allStaticDefs.size,
        matchedStepCount,
        undefinedSteps: Object.freeze(Array.from(undefinedStepsByKey.values())),
        ambiguousSteps: Object.freeze(Array.from(ambiguousStepsByKey.values())),
        uncertainSteps: Object.freeze(Array.from(uncertainStepsByKey.values())),
        unusedStepDefs: Object.freeze(unusedStepDefs),
        duplicatedStepDefs: Object.freeze(duplicateGroups),
        unboundFeatureUris: Object.freeze(unboundFeatureUris),
        dynamicBindingCount: bindingGraph.dynamicBindings.length,
        staticCompleteness,
        uncertainties
    };
}

/**
 * Pure, scoped impact analysis for `pytest-bdd` projects using the static binding
 * graph, visibility/shadowing scopes, and fixture dependency graph.
 *
 * Traces:
 * - Changed `.feature` files -> all scenarios & outline rows in that file
 * - Changed Python test modules -> directly bound scenarios (`@scenario` / `scenarios()`)
 * - Changed step definitions -> unshadowed bound scenarios whose steps match them
 * - Changed `@pytest.fixture` / `conftest.py` / `target_fixture` producers ->
 *   dependent fixtures -> dependent steps & scenario test functions -> bound scenarios,
 *   including `autouse=True` fixtures scoped strictly to their `conftest.py` subtree
 * - Explicit uncertainty disclosures whenever dynamic bindings, custom parsers, or
 *   dynamic fixture/plugin injection limit static completeness (`isIncomplete: true`).
 */
export function analyzePytestBddFileImpact(
    input: PytestBddWorkspaceAnalyticsInput,
    changedUris: readonly string[],
    explicitChangedFixtureNames?: readonly string[]
): PytestBddImpactAnalysisResult {
    const { bindingGraph, visibilityIndex, fixtureIndex, features } = input;
    const changedSet = new Set(changedUris.map(u => canonicalizeResourceUri(u)));
    const featuresByUri = new Map<string, PytestBddAnalyzedFeatureInput>();
    for (const f of features) {
        featuresByUri.set(f.featureCanonicalUri, f);
    }

    const scopeCache = new Map<string, PytestBddModuleVisibilityScope>();
    const getScope = (moduleUri: string): PytestBddModuleVisibilityScope => {
        let s = scopeCache.get(moduleUri);
        if (!s) {
            s = resolveModuleVisibilityScope(visibilityIndex, moduleUri);
            scopeCache.set(moduleUri, s);
        }
        return s;
    };

    const affectedFeatureUris = new Set<string>();
    const affectedScenarioIds = new Set<string>();
    const affectedCasesMap = new Map<string, PytestBddImpactedCase>();
    const affectedFixtureNames = new Set<string>();
    const unsupportedDeps = new Map<string, PytestBddUncertaintyItem>();
    let isAmbiguous = false;

    const addUncertainty = (item: PytestBddUncertaintyItem) => {
        const key = `${item.kind}|${item.uri}|${item.line ?? -1}|${item.message}`;
        if (!unsupportedDeps.has(key)) {
            unsupportedDeps.set(key, item);
        }
    };

    const recordScenarioImpact = (
        sc: PytestBddAnalyzedScenarioInput,
        opts: {
            viaBackground: boolean;
            viaSharedStep: boolean;
            viaFixture: boolean;
            isAmbiguous: boolean;
            matchingRowLines?: ReadonlySet<number>;
        }
    ) => {
        affectedFeatureUris.add(sc.featureCanonicalUri);
        affectedScenarioIds.add(sc.id);
        if (opts.isAmbiguous) {
            isAmbiguous = true;
        }
        if (sc.isOutline && sc.exampleRows.length > 0) {
            const targetRows = opts.matchingRowLines
                ? sc.exampleRows.filter(row => opts.matchingRowLines!.has(row.line))
                : sc.exampleRows;
            for (const row of targetRows) {
                const caseId = `${sc.id}#row:${row.line}`;
                const existing = affectedCasesMap.get(caseId);
                if (existing) {
                    affectedCasesMap.set(caseId, {
                        ...existing,
                        viaBackground: existing.viaBackground || opts.viaBackground,
                        viaSharedStep: existing.viaSharedStep || opts.viaSharedStep,
                        viaFixture: existing.viaFixture || opts.viaFixture,
                        isAmbiguous: existing.isAmbiguous || opts.isAmbiguous
                    });
                } else {
                    affectedCasesMap.set(caseId, {
                        id: caseId,
                        scenarioId: sc.id,
                        featureId: sc.featureCanonicalUri,
                        uri: sc.featureCanonicalUri,
                        line: row.line,
                        scenarioName: sc.scenarioName,
                        isOutlineRow: true,
                        viaBackground: opts.viaBackground,
                        viaSharedStep: opts.viaSharedStep,
                        viaFixture: opts.viaFixture,
                        isAmbiguous: opts.isAmbiguous
                    });
                }
            }
            return;
        }

        const existing = affectedCasesMap.get(sc.id);
        if (existing) {
            affectedCasesMap.set(sc.id, {
                ...existing,
                viaBackground: existing.viaBackground || opts.viaBackground,
                viaSharedStep: existing.viaSharedStep || opts.viaSharedStep,
                viaFixture: existing.viaFixture || opts.viaFixture,
                isAmbiguous: existing.isAmbiguous || opts.isAmbiguous
            });
        } else {
            affectedCasesMap.set(sc.id, {
                id: sc.id,
                scenarioId: sc.id,
                featureId: sc.featureCanonicalUri,
                uri: sc.featureCanonicalUri,
                line: sc.scenarioLine,
                scenarioName: sc.scenarioName,
                isOutlineRow: false,
                viaBackground: opts.viaBackground,
                viaSharedStep: opts.viaSharedStep,
                viaFixture: opts.viaFixture,
                isAmbiguous: opts.isAmbiguous
            });
        }
    };

    // 1. Seed changed step definitions, directly bound modules, and changed fixture producers
    const impactedStepDefKeys = new Set<string>();
    const impactedFixtureProducers = new Set<string>();
    const autouseFixtureProducers: Array<{ name: string; sourceModuleCanonicalUri: string }> = [];
    const impactedScenarioFunctions = new Set<string>(); // `${moduleUri}::${functionName}`
    let matchedAnyChangedResource = false;

    for (const uri of changedSet) {
        const feat = featuresByUri.get(uri);
        if (feat) {
            matchedAnyChangedResource = true;
            const state = getFeatureBindingState(bindingGraph, uri);
            if (!state || state.status === 'unbound') {
                addUncertainty({
                    kind: 'unbound_feature',
                    uri,
                    message: `Changed feature "${feat.featureName}" has no static pytest-bdd binding.`
                });
            }
            for (const sc of feat.scenarios) {
                recordScenarioImpact(sc, {
                    viaBackground: false,
                    viaSharedStep: false,
                    viaFixture: false,
                    isAmbiguous: false
                });
            }
            continue;
        }

        const visMod = visibilityIndex.modulesByUri[uri];
        const fxMeta = fixtureIndex.moduleMetadataByUri[uri];
        if (!visMod && !fxMeta) {
            addUncertainty({
                kind: 'missing_or_deleted_file',
                uri,
                message: 'Changed file is not indexed in the pytest-bdd static project graph.'
            });
            continue;
        }
        matchedAnyChangedResource = true;

        if (visMod) {
            for (const compiled of visMod.compiledSteps) {
                const dec = compiled.decorator;
                if (dec.evaluationStatus === 'static' && dec.parserKind !== 'custom' && compiled.ok) {
                    impactedStepDefKeys.add(makeCompiledStepKey(visMod.canonicalUri, compiled));
                } else {
                    addUncertainty({
                        kind: dec.evaluationStatus === 'dynamic' ? 'dynamic_step_expression' : 'custom_parser',
                        uri,
                        line: dec.decoratorRange.startLine + 1,
                        message:
                            compiled.error ??
                            `Changed step definition in ${visMod.relativePath} cannot be statically matched; additional scenarios may be affected.`
                    });
                }
                if (dec.targetFixture) {
                    const prodKey = makeFixtureProducerKey(visMod.canonicalUri, dec.targetFixture);
                    impactedFixtureProducers.add(prodKey);
                    affectedFixtureNames.add(dec.targetFixture);
                }
            }
            const scopeForMod = getScope(visMod.canonicalUri);
            if (scopeForMod.hasUnknownOrDynamicPlugins) {
                addUncertainty({
                    kind: 'dynamic_plugin_or_fixture',
                    uri,
                    message: `Changed module ${visMod.relativePath} declares dynamic or external pytest_plugins; runtime impact may be broader.`
                });
            }
        }

        if (fxMeta) {
            for (const fx of fxMeta.fixtures) {
                const prodKey = makeFixtureProducerKey(uri, fx.name);
                impactedFixtureProducers.add(prodKey);
                affectedFixtureNames.add(fx.name);
                if (fx.autouse) {
                    autouseFixtureProducers.push({ name: fx.name, sourceModuleCanonicalUri: uri });
                }
                if (fx.hasDynamicInjection) {
                    addUncertainty({
                        kind: 'dynamic_plugin_or_fixture',
                        uri,
                        line: fx.functionRange.startLine + 1,
                        message: `Fixture "${fx.name}" uses dynamic fixture lookup (e.g. request.getfixturevalue); static dependency impact may be incomplete.`
                    });
                }
            }
            if (fxMeta.hasDynamicModuleInjection) {
                addUncertainty({
                    kind: 'dynamic_plugin_or_fixture',
                    uri,
                    message: 'Changed module uses dynamic fixture injection or dynamic usefixtures; impact may be incomplete.'
                });
            }
        }
    }

    if (explicitChangedFixtureNames) {
        for (const rawName of explicitChangedFixtureNames) {
            const name = rawName.trim();
            if (!name) {
                continue;
            }
            affectedFixtureNames.add(name);
            for (const [modUri, fxMeta] of Object.entries(fixtureIndex.moduleMetadataByUri)) {
                for (const fx of fxMeta.fixtures) {
                    if (fx.name === name) {
                        impactedFixtureProducers.add(makeFixtureProducerKey(modUri, fx.name));
                        if (fx.autouse) {
                            autouseFixtureProducers.push({ name: fx.name, sourceModuleCanonicalUri: modUri });
                        }
                    }
                }
            }
            for (const mod of Object.values(visibilityIndex.modulesByUri)) {
                for (const dec of mod.stepDecorators) {
                    if (dec.targetFixture === name) {
                        impactedFixtureProducers.add(makeFixtureProducerKey(mod.canonicalUri, name));
                    }
                }
            }
        }
    }

    // 2 & 3. Unified transitive fixed-point propagation through scoped fixture dependencies,
    //        step `target_fixture` producers, and scenario functions (strictly respecting shadowing!)
    const fixtureImpactedStepDefKeys = new Set<string>();
    const fnUsesImpactedFixture = (
        modUri: string,
        fn: PytestBddFunctionSymbolRecord,
        scope: PytestBddModuleVisibilityScope
    ): boolean => {
        for (const param of fn.parameterSpans) {
            const cls = classifyPythonFunctionParameter(fixtureIndex, modUri, fn, param, scope);
            if (cls.role === 'fixture' && cls.status === 'resolved' && cls.producer.sourceModuleCanonicalUri) {
                const key = makeFixtureProducerKey(cls.producer.sourceModuleCanonicalUri, cls.producer.name);
                if (impactedFixtureProducers.has(key)) {
                    return true;
                }
            }
        }
        for (const uf of fn.staticUseFixtures) {
            const lookup = resolveFixtureInScope(scope, uf.name);
            if (lookup.status === 'resolved' && lookup.fixture.sourceModuleCanonicalUri) {
                const key = makeFixtureProducerKey(lookup.fixture.sourceModuleCanonicalUri, lookup.fixture.name);
                if (impactedFixtureProducers.has(key)) {
                    return true;
                }
            }
        }
        return false;
    };

    if (impactedFixtureProducers.size > 0) {
        let changed = true;
        let guardIterations = 0;
        while (changed && guardIterations < 64) {
            changed = false;
            guardIterations++;
            for (const [modUri, fxMeta] of Object.entries(fixtureIndex.moduleMetadataByUri)) {
                const scope = getScope(modUri);
                const visMod = visibilityIndex.modulesByUri[modUri];
                for (const fx of fxMeta.fixtures) {
                    const fxProdKey = makeFixtureProducerKey(modUri, fx.name);
                    if (impactedFixtureProducers.has(fxProdKey)) {
                        continue;
                    }
                    const dependsOnImpacted = fx.dependencies.some(depName => {
                        const lookup = resolveFixtureInScope(scope, depName);
                        if (lookup.status !== 'resolved' || !lookup.fixture.sourceModuleCanonicalUri) {
                            return false;
                        }
                        return impactedFixtureProducers.has(
                            makeFixtureProducerKey(lookup.fixture.sourceModuleCanonicalUri, lookup.fixture.name)
                        );
                    });
                    if (dependsOnImpacted) {
                        impactedFixtureProducers.add(fxProdKey);
                        affectedFixtureNames.add(fx.name);
                        if (fx.autouse) {
                            autouseFixtureProducers.push({ name: fx.name, sourceModuleCanonicalUri: modUri });
                        }
                        changed = true;
                    }
                }
                for (const fn of fxMeta.functions) {
                    if (fn.kind === 'step' && fnUsesImpactedFixture(modUri, fn, scope)) {
                        for (const dec of fn.stepDecorators) {
                            if (dec.evaluationStatus === 'static' && dec.parserKind !== 'custom') {
                                const key = `${modUri}:${dec.decoratorRange.startLine}:${dec.decoratorRange.startCol}:${dec.pattern}`;
                                fixtureImpactedStepDefKeys.add(key);
                            }
                            if (dec.targetFixture) {
                                const tfKey = makeFixtureProducerKey(modUri, dec.targetFixture);
                                if (!impactedFixtureProducers.has(tfKey)) {
                                    impactedFixtureProducers.add(tfKey);
                                    affectedFixtureNames.add(dec.targetFixture);
                                    changed = true;
                                }
                            }
                        }
                        if (visMod) {
                            for (const compiled of visMod.compiledSteps) {
                                if (
                                    compiled.decorator.functionName === fn.functionName &&
                                    compiled.decorator.evaluationStatus === 'static' &&
                                    compiled.decorator.parserKind !== 'custom' &&
                                    compiled.ok
                                ) {
                                    fixtureImpactedStepDefKeys.add(makeCompiledStepKey(modUri, compiled));
                                }
                            }
                        }
                    } else if (fn.kind === 'scenario' && fnUsesImpactedFixture(modUri, fn, scope)) {
                        impactedScenarioFunctions.add(`${modUri}::${fn.functionName}`);
                    }
                }
            }
        }
    }

    // 4. Check every bound scenario against:
    //    (a) directly edited binding module, (b) autouse fixtures in scope,
    //    (c) impacted scenario test function, (d) impacted step definitions (direct or via fixture)
    if (bindingGraph.dynamicBindings.length > 0 && matchedAnyChangedResource) {
        for (const dyn of bindingGraph.dynamicBindings) {
            addUncertainty({
                kind: 'dynamic_binding',
                uri: dyn.moduleCanonicalUri,
                line: dyn.span.startLine + 1,
                message: `Project has dynamic scenario binding (${dyn.reason}) in ${dyn.moduleRelativePath}; additional scenarios may be affected.`
            });
        }
    }

    const matchScenarioByBinding = (
        binding: PytestBddResolvedScenarioBinding
    ): PytestBddAnalyzedScenarioInput | undefined => {
        const feat = featuresByUri.get(binding.featureCanonicalUri);
        if (!feat) {
            return undefined;
        }
        return feat.scenarios.find(
            s =>
                s.scenarioName === binding.scenario.scenarioName &&
                s.scenarioOrdinal === binding.scenario.scenarioOrdinal &&
                (s.ruleName || undefined) === (binding.scenario.ruleName || undefined) &&
                (s.ruleName === undefined || (s.ruleOrdinal ?? 0) === (binding.scenario.ruleOrdinal ?? 0))
        );
    };

    for (const binding of bindingGraph.bindings) {
        const sc = matchScenarioByBinding(binding);
        if (!sc) {
            continue;
        }
        const scope = getScope(binding.moduleCanonicalUri);

        // (a) Direct module change
        if (changedSet.has(binding.moduleCanonicalUri)) {
            recordScenarioImpact(sc, {
                viaBackground: false,
                viaSharedStep: false,
                viaFixture: false,
                isAmbiguous: false
            });
        }

        // (b) Scoped autouse fixture visible (and unshadowed!) in this binding's scope
        if (autouseFixtureProducers.length > 0) {
            for (const autoFx of autouseFixtureProducers) {
                const lookup = resolveFixtureInScope(scope, autoFx.name);
                if (
                    lookup.status === 'resolved' &&
                    lookup.fixture.sourceModuleCanonicalUri === autoFx.sourceModuleCanonicalUri
                ) {
                    recordScenarioImpact(sc, {
                        viaBackground: false,
                        viaSharedStep: false,
                        viaFixture: true,
                        isAmbiguous: false
                    });
                }
            }
        }

        // (c) Scenario test function consumes an impacted fixture
        if (binding.functionName && impactedScenarioFunctions.has(`${binding.moduleCanonicalUri}::${binding.functionName}`)) {
            recordScenarioImpact(sc, {
                viaBackground: false,
                viaSharedStep: false,
                viaFixture: true,
                isAmbiguous: false
            });
        }

        // (d) Any step in the scenario resolves to an impacted step definition
        if (impactedStepDefKeys.size > 0 || fixtureImpactedStepDefKeys.size > 0) {
            for (const st of sc.steps) {
                const expansion = expandPytestBddStepForScenario({
                    stepText: st.text,
                    isBackground: st.isBackground,
                    isOutline: sc.isOutline,
                    defaultColumns: sc.exampleColumns,
                    rows: sc.exampleRows,
                    maxRows: MAX_OUTLINE_ROWS_EVALUATED
                });
                if (expansion.wasBounded) {
                    addUncertainty({
                        kind: 'bounded_outline_expansion',
                        uri: st.uri,
                        line: st.line,
                        message: `Scenario Outline impact expansion bounded to ${expansion.evaluatedRowCount}/${expansion.totalRowCount} rows.`
                    });
                }

                for (const cand of expansion.candidates) {
                    if (cand.hasMissingPlaceholder) {
                        continue;
                    }
                    const res = resolveStepInScope(scope, st.effectiveKeyword, cand.text);
                    const rowFilter = expansion.isParameterized ? new Set<number>(cand.rowLines) : undefined;
                    if (res.status === 'resolved' && res.winner) {
                        const defKey = makeStepKey(res.winner.definition);
                        const directHit = impactedStepDefKeys.has(defKey);
                        const fixtureHit = fixtureImpactedStepDefKeys.has(defKey);
                        if (directHit || fixtureHit) {
                            recordScenarioImpact(sc, {
                                viaBackground: st.isBackground,
                                viaSharedStep: false,
                                viaFixture: fixtureHit && !directHit,
                                isAmbiguous: false,
                                matchingRowLines: rowFilter
                            });
                        }
                    } else if (res.status === 'ambiguous') {
                        const hitDirect = res.matches.some(c => impactedStepDefKeys.has(makeStepKey(c.definition)));
                        const hitFx = res.matches.some(c => fixtureImpactedStepDefKeys.has(makeStepKey(c.definition)));
                        if (hitDirect || hitFx) {
                            recordScenarioImpact(sc, {
                                viaBackground: st.isBackground,
                                viaSharedStep: false,
                                viaFixture: hitFx && !hitDirect,
                                isAmbiguous: true,
                                matchingRowLines: rowFilter
                            });
                        }
                    }
                }
            }
        }
    }

    const affectedCases = Array.from(affectedCasesMap.values());
    const affectedOutlineRows = affectedCases.filter(c => c.isOutlineRow).length;
    const unsupportedList = Array.from(unsupportedDeps.values());
    const isIncomplete = unsupportedList.length > 0;

    return {
        framework: 'pytest-bdd',
        affectedFeatures: affectedFeatureUris.size,
        affectedScenarios: affectedScenarioIds.size,
        affectedOutlineRows,
        severity: computeImpactSeverity(affectedScenarioIds.size, affectedCases.length, affectedOutlineRows),
        affectedFeatureUris: Object.freeze(Array.from(affectedFeatureUris)),
        affectedCases: Object.freeze(affectedCases),
        affectedFixtures: Object.freeze(Array.from(affectedFixtureNames).sort()),
        isAmbiguous,
        unsupportedDependencies: Object.freeze(unsupportedList),
        isIncomplete,
        staticCompleteness: isIncomplete ? 'partial' : 'complete'
    };
}

/**
 * Minimal snapshot shape shared by `PytestBddEditorIntelligenceService` (VS Code host)
 * and `createStaticPytestBddRoutingProvider` (zero-dependency Node CLI).
 */
export interface PytestBddStaticSnapshotLike {
    readonly projectRootCanonicalUri: string;
    readonly bindingGraph: PytestBddBindingGraph;
    readonly visibilityIndex: PytestBddVisibilityIndex;
    readonly fixtureIndex: PytestBddFixtureIntelligenceIndex;
    readonly featureAstByCanonicalUri: ReadonlyMap<string, GherkinDocument>;
}

export type PytestBddStaticRoutingResult =
    | { readonly decision: 'behave' }
    | { readonly decision: 'pytest-bdd'; readonly snapshot: PytestBddStaticSnapshotLike }
    | {
          readonly decision: 'ambiguous';
          readonly remediation: string;
          readonly snapshot: PytestBddStaticSnapshotLike;
      };

export interface PytestBddRoutingProvider {
    resolveRoutingForUri(uri: { readonly scheme: string; readonly fsPath: string; toString(): string }): Promise<PytestBddStaticRoutingResult>;
}

const STATIC_IGNORED_DIRS = new Set([
    '.git',
    '.hg',
    '.svn',
    '.venv',
    'venv',
    'env',
    '.tox',
    '.nox',
    '.mypy_cache',
    '.pytest_cache',
    '.ruff_cache',
    '__pycache__',
    'node_modules',
    'dist',
    'dist-cli',
    'out',
    'build',
    'site-packages',
    'dist-packages',
    '.eggs',
    '.vscode-test',
    'test-results',
    'coverage'
]);

const STATIC_PROJECT_MARKERS = [
    'pyproject.toml',
    'pytest.ini',
    '.pytest.ini',
    'setup.cfg',
    'tox.ini',
    'behave.ini',
    '.behaverc',
    'behave.toml'
] as const;

const STATIC_PYTEST_CONFIGS = new Set(['pyproject.toml', 'pytest.ini', '.pytest.ini', 'setup.cfg', 'tox.ini']);
const STATIC_BEHAVE_CONFIGS = new Set(['behave.ini', '.behaverc', 'behave.toml']);

async function pathReadableAsync(fsPath: string): Promise<boolean> {
    try {
        await fs.promises.access(fsPath);
        return true;
    } catch {
        return false;
    }
}

async function hasStaticProjectMarkerAsync(dirFsPath: string): Promise<boolean> {
    for (const marker of STATIC_PROJECT_MARKERS) {
        if (await pathReadableAsync(path.join(dirFsPath, marker))) {
            return true;
        }
    }
    return pathReadableAsync(path.join(dirFsPath, 'features', 'steps'));
}

function toFileCanonicalUri(fsPath: string): string {
    const resolved = path.resolve(fsPath).replace(/\\/g, '/');
    const prefixed = resolved.startsWith('/') ? `file://${resolved}` : `file:///${resolved}`;
    return canonicalizeResourceUri(prefixed);
}

async function scanStaticProjectFilesAsync(rootFsPath: string): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dirFsPath: string, depth: number): Promise<void> => {
        if (depth > 16 || out.length >= 1500) {
            return;
        }
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(dirFsPath, { withFileTypes: true });
        } catch {
            return;
        }
        entries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of entries) {
            if (out.length >= 1500) {
                return;
            }
            if (entry.isSymbolicLink()) {
                continue;
            }
            const fullPath = path.join(dirFsPath, entry.name);
            if (entry.isDirectory()) {
                if (STATIC_IGNORED_DIRS.has(entry.name.toLowerCase())) {
                    continue;
                }
                if (depth >= 0 && fullPath !== rootFsPath && (await hasStaticProjectMarkerAsync(fullPath))) {
                    continue;
                }
                await walk(fullPath, depth + 1);
            } else if (entry.isFile()) {
                const rel = path.relative(rootFsPath, fullPath).replace(/\\/g, '/');
                if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
                    out.push(rel);
                }
            }
        }
    };
    await walk(rootFsPath, 0);
    return out;
}

function hasStaticBehaveImport(source: string): boolean {
    for (const line of source.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (
            trimmed.startsWith('from behave import') ||
            trimmed.startsWith('from behave.') ||
            trimmed === 'import behave' ||
            trimmed.startsWith('import behave ') ||
            trimmed.startsWith('import behave,')
        ) {
            return true;
        }
    }
    return false;
}

/**
 * Creates a pure, zero-`vscode`, zero-execution static routing and snapshot
 * provider suitable for the standalone Node CLI (`dist-cli/cli.js`) and headless
 * tests. Uses the exact same ownership, static detection, binding graph,
 * visibility index, and fixture intelligence engines as the VS Code extension.
 */
export function createStaticPytestBddRoutingProvider(options: {
    readonly workspaceRootFsPath: string;
    readonly getConfiguredFramework?: (fsPath: string) => 'auto' | 'behave' | 'pytest-bdd';
}): PytestBddRoutingProvider {
    const wsRootResolved = path.resolve(options.workspaceRootFsPath);
    const caseInsensitiveWs = !isResourceUriCaseSensitive(wsRootResolved);
    const foldWsPath = (p: string): string => (caseInsensitiveWs ? p.toLowerCase() : p);
    const wsRootCmp = foldWsPath(wsRootResolved);
    let wsRootRealCmp: string | undefined;
    try {
        const real = fs.realpathSync(wsRootResolved);
        const cmp = foldWsPath(real);
        if (cmp !== wsRootCmp) {
            wsRootRealCmp = cmp;
        }
    } catch {
        // Ignore when realpath is unavailable
    }

    interface BuiltStaticProject {
        readonly snapshot: PytestBddStaticSnapshotLike;
        readonly descriptor: FrameworkProjectDescriptor;
        readonly hasPytestBddEvidence: boolean;
    }

    const cacheByRoot = new Map<string, Promise<BuiltStaticProject>>();

    const resolveEnclosingRoot = async (targetFsPath: string): Promise<string> => {
        let current = path.resolve(path.dirname(targetFsPath));
        for (let depth = 0; depth < 16; depth++) {
            const curCmp = foldWsPath(current);
            const atOrOutsideWs =
                curCmp === wsRootCmp ||
                curCmp === wsRootRealCmp ||
                (!curCmp.startsWith(wsRootCmp + path.sep) &&
                    (!wsRootRealCmp || !curCmp.startsWith(wsRootRealCmp + path.sep)));
            if (atOrOutsideWs) {
                return wsRootResolved;
            }
            if (await hasStaticProjectMarkerAsync(current)) {
                return current;
            }
            const parent = path.dirname(current);
            if (parent === current) {
                break;
            }
            current = parent;
        }
        return wsRootResolved;
    };

    const getOrBuildRoot = (
        rootFsPath: string,
        explicitFramework: 'auto' | 'behave' | 'pytest-bdd'
    ): Promise<BuiltStaticProject> => {
        const rootKeyPath = foldWsPath(path.resolve(rootFsPath));
        const cacheKey = `${rootKeyPath}::${explicitFramework}`;
        let pending = cacheByRoot.get(cacheKey);
        if (pending) {
            return pending;
        }
        pending = (async () => {
            const rootCanonicalUri = toFileCanonicalUri(rootFsPath);
            const relFiles = await scanStaticProjectFilesAsync(rootFsPath);

            const MAX_STATIC_FILE_BYTES = 2 * 1024 * 1024;
            const resolvedRootPath = path.resolve(rootFsPath);
            const caseInsensitiveRoot = !isResourceUriCaseSensitive(resolvedRootPath);
            const foldRootPath = (p: string): string => (caseInsensitiveRoot ? p.toLowerCase() : p);
            let realRootPath = resolvedRootPath;
            try {
                realRootPath = await fs.promises.realpath(resolvedRootPath);
            } catch {
                // Keep resolvedRootPath when realpath fails
            }

            const readFile = async (rel: string) => {
                try {
                    const candidate = path.resolve(resolvedRootPath, rel);
                    const normRoot = foldRootPath(resolvedRootPath);
                    const normCand = foldRootPath(candidate);
                    const relCheck = path.relative(normRoot, normCand);
                    if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
                        return { ok: false as const, kind: 'missing' as const };
                    }
                    const lstat = await fs.promises.lstat(candidate);
                    if (lstat.isSymbolicLink() || !lstat.isFile() || lstat.size > MAX_STATIC_FILE_BYTES) {
                        return { ok: false as const, kind: 'missing' as const };
                    }
                    const realCand = await fs.promises.realpath(candidate);
                    const normRealRoot = foldRootPath(realRootPath);
                    const normRealCand = foldRootPath(realCand);
                    const realRel = path.relative(normRealRoot, normRealCand);
                    if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
                        return { ok: false as const, kind: 'missing' as const };
                    }
                    const content = await fs.promises.readFile(candidate, 'utf8');
                    return { ok: true as const, content };
                } catch (err: unknown) {
                    const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
                    if (code === 'EACCES' || code === 'EPERM') {
                        return {
                            ok: false as const,
                            kind: 'permission_denied' as const,
                            error: err instanceof Error ? err.message : code
                        };
                    }
                    if (code === 'ENOENT' || code === 'ENOTDIR') {
                        return { ok: false as const, kind: 'missing' as const };
                    }
                    return {
                        ok: false as const,
                        kind: 'error' as const,
                        error: err instanceof Error ? err.message : String(err ?? 'Read error')
                    };
                }
            };

            const detection = await detectPytestBddStatically(
                {
                    workspaceRootCanonicalUri: rootCanonicalUri,
                    workspaceRootPath: rootFsPath,
                    fileScheme: 'file',
                    candidateRelativePaths: relFiles,
                    explicitFrameworkOverride: explicitFramework === 'pytest-bdd' ? 'pytest-bdd' : undefined
                },
                { readFile }
            );

            const configFiles: PytestBddConfigFileInput[] = [];
            const features: PytestBddFeatureInput[] = [];
            const modules: PytestBddModuleInput[] = [];
            const featureAstByCanonicalUri = new Map<string, GherkinDocument>();
            let hasBehaveEvidence = false;
            const behaveReasons: string[] = [];

            for (const rel of relFiles) {
                const lowerBase = path.posix.basename(rel).toLowerCase();
                if (!rel.includes('/') && STATIC_BEHAVE_CONFIGS.has(lowerBase)) {
                    hasBehaveEvidence = true;
                    behaveReasons.push(`Found Behave configuration file '${rel}'.`);
                }
                if (!rel.includes('/') && STATIC_PYTEST_CONFIGS.has(lowerBase)) {
                    const r = await readFile(rel);
                    if (r.ok) {
                        configFiles.push({ fileName: rel, content: r.content });
                    }
                    continue;
                }
                if (rel.toLowerCase().endsWith('.feature')) {
                    const r = await readFile(rel);
                    if (r.ok) {
                        const featCanon = toFileCanonicalUri(path.join(rootFsPath, rel));
                        const parsed = await parseGherkin(r.content);
                        if (parsed.document) {
                            featureAstByCanonicalUri.set(featCanon, parsed.document);
                            const extracted = extractFeatureIdentitiesFromGherkinDocument(featCanon, parsed.document);
                            features.push({
                                uri: featCanon,
                                relativePath: rel,
                                scenarios: extracted
                            });
                        }
                    }
                    continue;
                }
                if (rel.toLowerCase().endsWith('.py')) {
                    const r = await readFile(rel);
                    if (r.ok) {
                        if (
                            rel.toLowerCase().includes('/steps/') ||
                            rel.toLowerCase().startsWith('steps/') ||
                            hasStaticBehaveImport(r.content)
                        ) {
                            hasBehaveEvidence = true;
                            behaveReasons.push(`Found Behave steps or import in '${rel}'.`);
                        }
                        modules.push({
                            uri: toFileCanonicalUri(path.join(rootFsPath, rel)),
                            relativePath: rel,
                            source: r.content
                        });
                    }
                }
            }

            const bindingGraph = buildPytestBddBindingGraph({
                projectRootUri: rootCanonicalUri,
                configFiles,
                features,
                modules
            });
            const visibilityIndex = buildPytestBddVisibilityIndex({
                projectRootUri: rootCanonicalUri,
                modules,
                allowOutlinePlaceholders: true
            });
            const moduleSourcesByCanonical = new Map<string, string>();
            for (const m of modules) {
                moduleSourcesByCanonical.set(m.uri, m.source);
            }
            const fixtureIndex = buildPytestBddFixtureIntelligenceIndex(
                visibilityIndex,
                moduleSourcesByCanonical
            );

            const staticEvidence: FrameworkOperationResult<ProjectDetectionEvidence>[] = [];
            if (detection) {
                staticEvidence.push(okResult('pytest-bdd', toProjectDetectionEvidence(detection)));
            }
            if (hasBehaveEvidence) {
                staticEvidence.push(
                    okResult('behave', {
                        frameworkId: 'behave',
                        detected: true,
                        confidence: 'high' as const,
                        reasons: behaveReasons
                    })
                );
            }

            const descriptor: FrameworkProjectDescriptor = Object.freeze({
                projectRootCanonicalUri: rootCanonicalUri,
                explicitFramework: explicitFramework === 'auto' ? undefined : explicitFramework,
                staticEvidence: Object.freeze(staticEvidence),
                featureBindings: toFeatureFrameworkBindings(bindingGraph)
            });

            return {
                snapshot: {
                    projectRootCanonicalUri: rootCanonicalUri,
                    bindingGraph,
                    visibilityIndex,
                    fixtureIndex,
                    featureAstByCanonicalUri
                },
                descriptor,
                hasPytestBddEvidence: Boolean(detection?.detected) || bindingGraph.bindings.length > 0
            };
        })();
        cacheByRoot.set(cacheKey, pending);
        return pending;
    };

    return {
        async resolveRoutingForUri(uri): Promise<PytestBddStaticRoutingResult> {
            if (uri.scheme !== 'file') {
                return { decision: 'behave' };
            }
            const explicitFramework = options.getConfiguredFramework?.(uri.fsPath) ?? 'auto';
            if (explicitFramework === 'behave') {
                return { decision: 'behave' };
            }
            const rootFsPath = await resolveEnclosingRoot(uri.fsPath);
            const built = await getOrBuildRoot(rootFsPath, explicitFramework);
            if (explicitFramework === 'pytest-bdd') {
                return { decision: 'pytest-bdd', snapshot: built.snapshot };
            }
            if (!built.hasPytestBddEvidence) {
                return { decision: 'behave' };
            }
            const ownership = resolveFeatureFrameworkOwnership(
                canonicalizeResourceUri(uri.toString()),
                [built.descriptor]
            );
            if (ownership.status === 'resolved' && ownership.frameworkId === 'pytest-bdd') {
                return { decision: 'pytest-bdd', snapshot: built.snapshot };
            }
            if (ownership.status === 'ambiguous') {
                return {
                    decision: 'ambiguous',
                    remediation: ownership.remediation ?? 'Framework ownership is ambiguous.',
                    snapshot: built.snapshot
                };
            }
            return { decision: 'behave' };
        }
    };
}
