import { dialectService } from './dialect';
import {
    extractOutlinePlaceholders,
    interpolateBehaveOutlineText,
    interpolateSinglePassOutlineText
} from './outlineInterpolation';

export type EffectiveStepOrigin = 'feature_background' | 'rule_background' | 'scenario';
export type EffectiveSemanticStepType = 'given' | 'when' | 'then' | 'step';
export type OutlinePreviewFramework = 'behave' | 'pytest-bdd' | 'ambiguous';
export type BackgroundInterpolationMode =
    | 'interpolated'
    | 'literal'
    | 'uncertain_behave_version'
    | 'ambiguous_framework';

export interface OutlineRowExpansionOptions {
    readonly language?: string;
    readonly framework?: OutlinePreviewFramework;
    /** Optional already-known Behave version (e.g. "1.2.6" or "1.3.3"). Never triggers Python execution. */
    readonly behaveVersion?: string;
}

export interface EffectiveStep {
    readonly keyword: string;
    readonly text: string;
    /** Original source step text before Examples interpolation (preserved for declared vs executed clarity). */
    readonly declaredText?: string;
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
    readonly framework: OutlinePreviewFramework;
    readonly behaveVersion?: string;
    readonly backgroundInterpolationMode: BackgroundInterpolationMode;
    readonly interpolationWarning?: string;
    readonly missingPlaceholders: readonly string[];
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

function parseBehaveInterpolatesBackground(version?: string): boolean | undefined {
    if (!version || typeof version !== 'string') {
        return undefined;
    }
    const match = /^(\d+)\.(\d+)/.exec(version.trim());
    if (!match) {
        return undefined;
    }
    const major = parseInt(match[1], 10);
    const minor = parseInt(match[2], 10);
    if (!Number.isFinite(major) || !Number.isFinite(minor)) {
        return undefined;
    }
    return major > 1 || (major === 1 && minor >= 3);
}

function stepHasMatchingPlaceholder(stepText: string, headerSet: ReadonlySet<string>): boolean {
    if (!stepText.includes('<') || headerSet.size === 0) {
        return false;
    }
    const placeholders = extractOutlinePlaceholders(stepText);
    return placeholders.some(name => headerSet.has(name));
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
 * into its effective step sequence (`Feature Background` -> enclosing `Rule Background` ->
 * authored Scenario Outline steps), matching the interpolation semantics of the resolved
 * execution framework without invoking any external interpreter.
 */
export function expandOutlineRowEffectiveSteps(
    docAST: any,
    zeroBasedLine: number,
    options?: OutlineRowExpansionOptions
): EffectiveOutlineRowExpansion | null {
    const feature = docAST?.feature;
    if (!feature || !Array.isArray(feature.children)) {
        return null;
    }

    const framework: OutlinePreviewFramework = options?.framework ?? 'behave';
    const behaveVersion = options?.behaveVersion?.trim() || undefined;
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
            const headerSet = new Set<string>(headers.filter(Boolean));
            const rows: any[] = ex?.tableBody || [];
            const exTags = extractTagNames(ex?.tags);
            const exampleGroupName = typeof ex?.name === 'string' && ex.name.trim() ? ex.name.trim() : undefined;

            for (let rIdx = 0; rIdx < rows.length; rIdx++) {
                const row = rows[rIdx];
                if (row?.location?.line !== targetOneBasedLine) {
                    continue;
                }
                const values: string[] = (row.cells || []).map((c: any) => String(c?.value ?? ''));

                const missingPlaceholderSet = new Set<string>();
                for (const step of expanded.authoredSteps) {
                    for (const ph of extractOutlinePlaceholders(step.text)) {
                        if (!headerSet.has(ph)) {
                            missingPlaceholderSet.add(ph);
                        }
                    }
                }
                const missingPlaceholders = Array.from(missingPlaceholderSet);

                const hasMatchingBgPlaceholder =
                    expanded.featureBackgroundSteps.some(s => stepHasMatchingPlaceholder(s.text, headerSet)) ||
                    expanded.ruleBackgroundSteps.some(s => stepHasMatchingPlaceholder(s.text, headerSet));

                const withDeclared = (step: EffectiveStep, renderedText: string): EffectiveStep => ({
                    ...step,
                    declaredText: step.text,
                    text: renderedText
                });

                let renderedScenarioName = expanded.scenarioName || 'Unnamed Scenario';
                let featureBgSteps: EffectiveStep[];
                let ruleBgSteps: EffectiveStep[];
                let authoredSteps: EffectiveStep[];
                let backgroundInterpolationMode: BackgroundInterpolationMode;
                let interpolationWarning: string | undefined;

                if (framework === 'ambiguous') {
                    // Ambiguous framework ownership: keep declared source text without promising runtime parity
                    backgroundInterpolationMode = 'ambiguous_framework';
                    interpolationWarning =
                        'Ambiguous framework ownership (Behave vs pytest-bdd): showing declared source steps without assuming runtime interpolation equivalence.';
                    featureBgSteps = expanded.featureBackgroundSteps.map(s => withDeclared(s, s.text));
                    ruleBgSteps = expanded.ruleBackgroundSteps.map(s => withDeclared(s, s.text));
                    authoredSteps = expanded.authoredSteps.map(s => withDeclared(s, s.text));
                } else if (framework === 'pytest-bdd') {
                    // pytest-bdd 8.x/9.x: single-pass substitution across Feature BG, Rule BG, and authored steps
                    backgroundInterpolationMode = 'interpolated';
                    renderedScenarioName = interpolateSinglePassOutlineText(renderedScenarioName, headers, values);
                    featureBgSteps = expanded.featureBackgroundSteps.map(s =>
                        withDeclared(s, interpolateSinglePassOutlineText(s.text, headers, values))
                    );
                    ruleBgSteps = expanded.ruleBackgroundSteps.map(s =>
                        withDeclared(s, interpolateSinglePassOutlineText(s.text, headers, values))
                    );
                    authoredSteps = expanded.authoredSteps.map(s =>
                        withDeclared(s, interpolateSinglePassOutlineText(s.text, headers, values))
                    );
                } else {
                    // Behave: column-order sequential substitution on authored steps; Background depends on version (1.2.x vs 1.3+)
                    renderedScenarioName = interpolateBehaveOutlineText(renderedScenarioName, headers, values);
                    authoredSteps = expanded.authoredSteps.map(s =>
                        withDeclared(s, interpolateBehaveOutlineText(s.text, headers, values))
                    );

                    const behaveInterpolatesBg = parseBehaveInterpolatesBackground(behaveVersion);
                    if (behaveInterpolatesBg === true) {
                        backgroundInterpolationMode = 'interpolated';
                        featureBgSteps = expanded.featureBackgroundSteps.map(s =>
                            withDeclared(s, interpolateBehaveOutlineText(s.text, headers, values))
                        );
                        ruleBgSteps = expanded.ruleBackgroundSteps.map(s =>
                            withDeclared(s, interpolateBehaveOutlineText(s.text, headers, values))
                        );
                    } else if (behaveInterpolatesBg === false) {
                        backgroundInterpolationMode = 'literal';
                        featureBgSteps = expanded.featureBackgroundSteps.map(s => withDeclared(s, s.text));
                        ruleBgSteps = expanded.ruleBackgroundSteps.map(s => withDeclared(s, s.text));
                    } else {
                        featureBgSteps = expanded.featureBackgroundSteps.map(s => withDeclared(s, s.text));
                        ruleBgSteps = expanded.ruleBackgroundSteps.map(s => withDeclared(s, s.text));
                        if (hasMatchingBgPlaceholder) {
                            backgroundInterpolationMode = 'uncertain_behave_version';
                            interpolationWarning =
                                'Behave version is unknown (hover does not run Python): Background steps show declared source text because Behave 1.2.x keeps Background placeholders literal while Behave 1.3+ interpolates them.';
                        } else {
                            backgroundInterpolationMode = 'literal';
                        }
                    }
                }

                return {
                    featureName: expanded.featureName,
                    ruleName: expanded.ruleName,
                    scenarioName: expanded.scenarioName,
                    renderedScenarioName,
                    exampleGroupName,
                    rowIndex: rIdx,
                    rowLine: targetOneBasedLine,
                    effectiveTags: mergeUniqueTags(expanded.effectiveTags, exTags),
                    framework,
                    ...(behaveVersion ? { behaveVersion } : {}),
                    backgroundInterpolationMode,
                    ...(interpolationWarning ? { interpolationWarning } : {}),
                    missingPlaceholders,
                    featureBackgroundSteps: featureBgSteps,
                    ruleBackgroundSteps: ruleBgSteps,
                    authoredSteps,
                    effectiveSteps: [...featureBgSteps, ...ruleBgSteps, ...authoredSteps]
                };
            }
        }
    }

    return null;
}
