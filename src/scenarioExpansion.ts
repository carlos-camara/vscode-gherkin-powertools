import { dialectService } from './dialect';

export type EffectiveStepOrigin = 'feature_background' | 'rule_background' | 'scenario';
export type EffectiveSemanticStepType = 'given' | 'when' | 'then' | 'step';

export interface EffectiveStep {
    readonly keyword: string;
    readonly text: string;
    readonly line: number;
    readonly origin: EffectiveStepOrigin;
    readonly inherited: boolean;
    readonly semanticType: EffectiveSemanticStepType;
    readonly sourceBlockName?: string;
    readonly sourceBlockLine?: number;
    readonly ruleName?: string;
    readonly ruleLine?: number;
}

export interface EffectiveScenario {
    readonly featureName: string;
    readonly featureLine: number;
    readonly language: string;
    readonly ruleName?: string;
    readonly ruleLine?: number;
    readonly scenarioName: string;
    readonly scenarioLine: number;
    readonly scenarioKeyword: string;
    readonly isOutline: boolean;
    readonly effectiveTags: readonly string[];
    readonly featureBackgroundSteps: readonly EffectiveStep[];
    readonly ruleBackgroundSteps: readonly EffectiveStep[];
    readonly authoredSteps: readonly EffectiveStep[];
    readonly effectiveSteps: readonly EffectiveStep[];
    readonly hasEmptyFeatureBackground: boolean;
    readonly hasEmptyRuleBackground: boolean;
}

export interface EffectiveOutlineRowExpansion {
    readonly featureName: string;
    readonly ruleName?: string;
    readonly scenarioName: string;
    readonly renderedScenarioName: string;
    readonly exampleGroupName?: string;
    readonly rowIndex: number;
    readonly rowLine: number;
    readonly effectiveTags: readonly string[];
    readonly featureBackgroundSteps: readonly EffectiveStep[];
    readonly ruleBackgroundSteps: readonly EffectiveStep[];
    readonly authoredSteps: readonly EffectiveStep[];
    readonly effectiveSteps: readonly EffectiveStep[];
}

function extractTagNames(tags: unknown): string[] {
    if (!Array.isArray(tags)) {
        return [];
    }
    const out: string[] = [];
    for (const t of tags) {
        if (t && typeof (t as any).name === 'string' && (t as any).name.trim().length > 0) {
            out.push((t as any).name.trim());
        }
    }
    return out;
}

export function mergeUniqueTags(...groups: readonly (readonly string[] | undefined)[]): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const group of groups) {
        if (!group) {
            continue;
        }
        for (const tag of group) {
            if (!seen.has(tag)) {
                seen.add(tag);
                out.push(tag);
            }
        }
    }
    return out;
}

function buildEffectiveStepsForBlock(
    rawSteps: unknown,
    origin: EffectiveStepOrigin,
    dialect: ReturnType<typeof dialectService.getDialectByLanguageCode>,
    meta: {
        sourceBlockName?: string;
        sourceBlockLine?: number;
        ruleName?: string;
        ruleLine?: number;
    }
): EffectiveStep[] {
    if (!Array.isArray(rawSteps) || rawSteps.length === 0) {
        return [];
    }
    const steps: EffectiveStep[] = [];
    // Each Background or Scenario block starts with a fresh semantic continuation context.
    let currentSemantic: EffectiveSemanticStepType = 'step';
    for (const raw of rawSteps) {
        if (!raw || typeof raw !== 'object') {
            continue;
        }
        const keyword = typeof (raw as any).keyword === 'string' ? (raw as any).keyword : '';
        const text = typeof (raw as any).text === 'string' ? (raw as any).text : '';
        const line = typeof (raw as any).location?.line === 'number' ? (raw as any).location.line : 1;
        currentSemantic = dialectService.resolveKeywordSemanticType(keyword.trim(), dialect, currentSemantic);
        steps.push({
            keyword,
            text,
            line,
            origin,
            inherited: origin !== 'scenario',
            semanticType: currentSemantic,
            sourceBlockName: meta.sourceBlockName,
            sourceBlockLine: meta.sourceBlockLine,
            ruleName: meta.ruleName,
            ruleLine: meta.ruleLine
        });
    }
    return steps;
}

function replaceOutlinePlaceholders(text: string, substitutions: ReadonlyMap<string, string>): string {
    if (!text || !text.includes('<')) {
        return text;
    }
    return text.replace(/<([^<>]+)>/g, (full, key: string) =>
        substitutions.has(key) ? substitutions.get(key)! : full
    );
}

/**
 * Expands a parsed Gherkin AST document into effective scenarios in document order,
 * applying Feature-level and enclosing Rule-level `Background` steps in exact
 * Gherkin/Behave execution order (`Feature Background` -> `Rule Background` -> `Scenario`)
 * while distinguishing inherited steps (`origin` / `inherited: true`) from authored
 * scenario steps (`origin: 'scenario'`, `inherited: false`).
 */
export function expandFeatureScenarios(
    docAST: any,
    options?: { language?: string }
): EffectiveScenario[] {
    const feature = docAST?.feature;
    if (!feature || !Array.isArray(feature.children)) {
        return [];
    }

    const language =
        (typeof options?.language === 'string' && options.language.trim()) ||
        (typeof feature.language === 'string' && feature.language.trim()) ||
        'en';
    const dialect = dialectService.getDialectByLanguageCode(language);
    const featureName = typeof feature.name === 'string' ? feature.name : '';
    const featureLine = typeof feature.location?.line === 'number' ? feature.location.line : 1;
    const featureTags = extractTagNames(feature.tags);

    let featureBackgroundSteps: EffectiveStep[] = [];
    let hasEmptyFeatureBackground = false;

    const results: EffectiveScenario[] = [];

    const addScenarioEntry = (
        scenario: any,
        ruleCtx?: {
            ruleName: string;
            ruleLine: number;
            ruleTags: readonly string[];
            ruleBackgroundSteps: readonly EffectiveStep[];
            hasEmptyRuleBackground: boolean;
        }
    ) => {
        if (!scenario || typeof scenario !== 'object') {
            return;
        }
        const scenarioName = typeof scenario.name === 'string' ? scenario.name : '';
        const scenarioLine = typeof scenario.location?.line === 'number' ? scenario.location.line : 1;
        const scenarioKeyword = typeof scenario.keyword === 'string' ? scenario.keyword.trim() : 'Scenario';
        const isOutline =
            dialectService.isScenarioOutlineKeyword(scenarioKeyword, language) ||
            (Array.isArray(scenario.examples) && scenario.examples.length > 0);
        const scenarioTags = extractTagNames(scenario.tags);
        const effectiveTags = mergeUniqueTags(featureTags, ruleCtx?.ruleTags ?? [], scenarioTags);

        const authoredSteps = buildEffectiveStepsForBlock(scenario.steps, 'scenario', dialect, {
            sourceBlockName: scenarioName || undefined,
            sourceBlockLine: scenarioLine,
            ruleName: ruleCtx?.ruleName,
            ruleLine: ruleCtx?.ruleLine
        });

        const ruleBgSteps = ruleCtx ? ruleCtx.ruleBackgroundSteps : [];
        const effectiveSteps: EffectiveStep[] = [
            ...featureBackgroundSteps,
            ...ruleBgSteps,
            ...authoredSteps
        ];

        results.push({
            featureName,
            featureLine,
            language,
            ruleName: ruleCtx?.ruleName,
            ruleLine: ruleCtx?.ruleLine,
            scenarioName,
            scenarioLine,
            scenarioKeyword,
            isOutline,
            effectiveTags,
            featureBackgroundSteps: [...featureBackgroundSteps],
            ruleBackgroundSteps: [...ruleBgSteps],
            authoredSteps,
            effectiveSteps,
            hasEmptyFeatureBackground,
            hasEmptyRuleBackground: ruleCtx ? ruleCtx.hasEmptyRuleBackground : false
        });
    };

    for (const child of feature.children) {
        if (!child || typeof child !== 'object') {
            continue;
        }

        if (child.background) {
            const bg = child.background;
            const bgLine = typeof bg.location?.line === 'number' ? bg.location.line : 1;
            const bgName = typeof bg.name === 'string' && bg.name.trim() ? bg.name.trim() : undefined;
            featureBackgroundSteps = buildEffectiveStepsForBlock(bg.steps, 'feature_background', dialect, {
                sourceBlockName: bgName,
                sourceBlockLine: bgLine
            });
            hasEmptyFeatureBackground = featureBackgroundSteps.length === 0;
        } else if (child.scenario) {
            addScenarioEntry(child.scenario);
        } else if (child.rule) {
            const rule = child.rule;
            const ruleName = typeof rule.name === 'string' ? rule.name : '';
            const ruleLine = typeof rule.location?.line === 'number' ? rule.location.line : 1;
            const ruleTags = extractTagNames(rule.tags);
            let ruleBackgroundSteps: EffectiveStep[] = [];
            let hasEmptyRuleBackground = false;

            const ruleChildren = Array.isArray(rule.children) ? rule.children : [];
            for (const rc of ruleChildren) {
                if (!rc || typeof rc !== 'object') {
                    continue;
                }
                if (rc.background) {
                    const rBg = rc.background;
                    const rBgLine = typeof rBg.location?.line === 'number' ? rBg.location.line : ruleLine;
                    const rBgName = typeof rBg.name === 'string' && rBg.name.trim() ? rBg.name.trim() : undefined;
                    ruleBackgroundSteps = buildEffectiveStepsForBlock(rBg.steps, 'rule_background', dialect, {
                        sourceBlockName: rBgName,
                        sourceBlockLine: rBgLine,
                        ruleName,
                        ruleLine
                    });
                    hasEmptyRuleBackground = ruleBackgroundSteps.length === 0;
                } else if (rc.scenario) {
                    addScenarioEntry(rc.scenario, {
                        ruleName,
                        ruleLine,
                        ruleTags,
                        ruleBackgroundSteps,
                        hasEmptyRuleBackground
                    });
                }
            }
        }
    }

    return results;
}

/**
 * Expands a specific Scenario Outline `Examples` data row (given a 0-based line number)
 * into its full effective step sequence: `Feature Background` (verbatim) -> enclosing
 * `Rule Background` (verbatim) -> interpolated authored Scenario Outline steps.
 */
export function expandOutlineRowEffectiveSteps(
    docAST: any,
    zeroBasedLine: number,
    options?: { language?: string }
): EffectiveOutlineRowExpansion | null {
    const feature = docAST?.feature;
    if (!feature || !Array.isArray(feature.children)) {
        return null;
    }

    const targetOneBasedLine = zeroBasedLine + 1;
    const expandedScenarios = expandFeatureScenarios(docAST, options);
    const expandedByLine = new Map<number, EffectiveScenario>();
    for (const sc of expandedScenarios) {
        expandedByLine.set(sc.scenarioLine, sc);
    }

    const rawScenarios: any[] = [];
    for (const child of feature.children) {
        if (child?.scenario) {
            rawScenarios.push(child.scenario);
        } else if (child?.rule && Array.isArray(child.rule.children)) {
            for (const rc of child.rule.children) {
                if (rc?.scenario) {
                    rawScenarios.push(rc.scenario);
                }
            }
        }
    }

    for (const scenario of rawScenarios) {
        if (!Array.isArray(scenario.examples) || scenario.examples.length === 0) {
            continue;
        }
        const scenarioLine = typeof scenario.location?.line === 'number' ? scenario.location.line : 1;
        const expanded = expandedByLine.get(scenarioLine);
        if (!expanded) {
            continue;
        }

        for (const ex of scenario.examples) {
            const headers: string[] = (ex?.tableHeader?.cells || []).map((c: any) => String(c?.value ?? ''));
            const rows: any[] = ex?.tableBody || [];
            const exTags = extractTagNames(ex?.tags);
            const exampleGroupName = typeof ex?.name === 'string' && ex.name.trim() ? ex.name.trim() : undefined;

            for (let rIdx = 0; rIdx < rows.length; rIdx++) {
                const row = rows[rIdx];
                if (row?.location?.line !== targetOneBasedLine) {
                    continue;
                }
                const values: string[] = (row.cells || []).map((c: any) => String(c?.value ?? ''));
                const substitutions = new Map<string, string>();
                for (let c = 0; c < headers.length; c++) {
                    substitutions.set(headers[c], values[c] ?? '');
                }

                const renderedScenarioName = replaceOutlinePlaceholders(
                    expanded.scenarioName || 'Unnamed Scenario',
                    substitutions
                );

                // In Gherkin/Behave, Background steps run verbatim while only authored Scenario Outline steps interpolate <placeholders>.
                const interpolatedAuthored: EffectiveStep[] = expanded.authoredSteps.map(step => ({
                    ...step,
                    text: replaceOutlinePlaceholders(step.text, substitutions)
                }));

                return {
                    featureName: expanded.featureName,
                    ruleName: expanded.ruleName,
                    scenarioName: expanded.scenarioName,
                    renderedScenarioName,
                    exampleGroupName,
                    rowIndex: rIdx,
                    rowLine: targetOneBasedLine,
                    effectiveTags: mergeUniqueTags(expanded.effectiveTags, exTags),
                    featureBackgroundSteps: expanded.featureBackgroundSteps,
                    ruleBackgroundSteps: expanded.ruleBackgroundSteps,
                    authoredSteps: interpolatedAuthored,
                    effectiveSteps: [
                        ...expanded.featureBackgroundSteps,
                        ...expanded.ruleBackgroundSteps,
                        ...interpolatedAuthored
                    ]
                };
            }
        }
    }

    return null;
}
