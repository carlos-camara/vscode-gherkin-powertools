import { WorkspaceGraph, FeatureNode, ScenarioNode, StepNode, StepDefNode } from './graph';
import type { ProjectHealthMetrics } from './healthMetricsTypes';
import {
    RuleSeverity,
    RuleConfigValue,
    getRuleSeverity,
    getRuleParams,
    resolveRuleOverride
} from './rules';
import { describeUnsupportedMatcher } from './unsupportedMatcherDiagnostics';

type AntiPatternSeverity = RuleSeverity;
type AntiPatternCategory = 'Correctness' | 'Reliability' | 'Maintainability' | 'Style';

function validPositiveThreshold(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) && value >= 1 ? value : undefined;
}

interface RuleMetadata<T = any> {
    id: string;
    title: string;
    category: AntiPatternCategory;
    rationale: string;
    defaultSeverity: AntiPatternSeverity;
    defaultParams?: T;
}

export interface AntiPattern {
    id: string;
    title: string;
    category: AntiPatternCategory;
    explanation: string;
    rationale: string;
    severity: AntiPatternSeverity;
    affectedFiles: string[];
    affectedItems?: { label: string; uri: string; line?: number; description?: string; subItems?: { label: string; uri: string; line?: number }[]; scopeType?: 'feature' | 'scenario' | 'step'; scopeValue?: string; }[];
    suggestedFix: string;
}

interface AntiPatternRule<T = any> {
    metadata: RuleMetadata<T>;
    analyze(graph: WorkspaceGraph, metrics: ProjectHealthMetrics, severity: AntiPatternSeverity, params?: T): AntiPattern[];
}

interface OversizedFeatureParams { maxSteps: number; }
class OversizedFeatureRule implements AntiPatternRule<OversizedFeatureParams> {
    metadata: RuleMetadata<OversizedFeatureParams> = {
        id: 'oversized-feature',
        title: 'Oversized Feature',
        category: 'Maintainability',
        rationale: 'Large features often indicate that too many concerns are mixed into one file, making them hard to read and maintain.',
        defaultSeverity: 'info',
        defaultParams: { maxSteps: 50 }
    };

    analyze(_graph: WorkspaceGraph, metrics: ProjectHealthMetrics, severity: AntiPatternSeverity, params?: Partial<OversizedFeatureParams>): AntiPattern[] {
        if (severity === 'off') return [];
        const limit = validPositiveThreshold(params?.maxSteps) ?? this.metadata.defaultParams!.maxSteps;
        const antiPatterns: AntiPattern[] = [];
        const oversized = metrics.largestFeatures.filter(f => f.size > limit);
        if (oversized.length > 0) {
            antiPatterns.push({
                id: this.metadata.id,
                title: this.metadata.title,
                category: this.metadata.category,
                rationale: this.metadata.rationale,
                explanation: `Found ${oversized.length} feature(s) containing more than ${limit} steps.`,
                severity,
                affectedFiles: oversized.map(f => f.uri),
                affectedItems: oversized.map(f => ({
                    label: `${f.name || 'Unnamed'} (${f.size} steps)`,
                    description: `This feature contains ${f.size} steps, exceeding the threshold of ${limit}.`,
                    uri: f.uri,
                    line: f.line ?? 1,
                    scopeType: 'feature',
                    scopeValue: f.name || 'Unnamed'
                })),
                suggestedFix: 'Break down these features into multiple smaller, more focused feature files.'
            });
        }
        return antiPatterns;
    }
}

interface OversizedScenarioParams { maxSteps: number; }
class OversizedScenarioRule implements AntiPatternRule<OversizedScenarioParams> {
    metadata: RuleMetadata<OversizedScenarioParams> = {
        id: 'oversized-scenario',
        title: 'Oversized Scenario',
        category: 'Reliability',
        rationale: 'Long scenarios test too many behaviors, making them brittle and harder to debug when they fail.',
        defaultSeverity: 'warning',
        defaultParams: { maxSteps: 15 }
    };

    analyze(_graph: WorkspaceGraph, metrics: ProjectHealthMetrics, severity: AntiPatternSeverity, params?: Partial<OversizedScenarioParams>): AntiPattern[] {
        if (severity === 'off') return [];
        const limit = validPositiveThreshold(params?.maxSteps) ?? this.metadata.defaultParams!.maxSteps;
        const antiPatterns: AntiPattern[] = [];
        const oversized = metrics.largestScenarios.filter(s => s.size > limit);
        if (oversized.length > 0) {
            antiPatterns.push({
                id: this.metadata.id,
                title: this.metadata.title,
                category: this.metadata.category,
                rationale: this.metadata.rationale,
                explanation: `Found ${oversized.length} scenario(s) containing more than ${limit} steps.`,
                severity,
                affectedFiles: oversized.map(s => s.uri),
                affectedItems: oversized.map(s => ({
                    label: `${s.name || 'Unnamed'} (${s.size} steps)`,
                    description: `This scenario contains ${s.size} steps, exceeding the threshold of ${limit}.`,
                    uri: s.uri,
                    line: s.line,
                    scopeType: 'scenario',
                    scopeValue: s.name || 'Unnamed'
                })),
                suggestedFix: 'Split the scenario into multiple independent scenarios or use a Scenario Outline if you are repeating steps with different data.'
            });
        }
        return antiPatterns;
    }
}

class DuplicatedStepsRule implements AntiPatternRule {
    metadata: RuleMetadata = {
        id: 'duplicated-steps',
        title: 'Duplicate Step Definition',
        category: 'Correctness',
        rationale: 'Multiple step definitions matching the same pattern will cause ambiguous step errors during execution.',
        defaultSeverity: 'error'
    };

    analyze(_graph: WorkspaceGraph, metrics: ProjectHealthMetrics, severity: AntiPatternSeverity): AntiPattern[] {
        if (severity === 'off') return [];
        const antiPatterns: AntiPattern[] = [];
        for (const dupGroup of metrics.stepAnalysis.duplicatedSteps) {
            antiPatterns.push({
                id: this.metadata.id,
                title: `${this.metadata.title}: ${dupGroup.pattern}`,
                category: this.metadata.category,
                rationale: this.metadata.rationale,
                explanation: `The step pattern "${dupGroup.pattern}" is defined in ${dupGroup.stepDefs.length} places.`,
                severity,
                affectedFiles: Array.from(new Set(dupGroup.stepDefs.map(sd => sd.uri))),
                affectedItems: dupGroup.stepDefs.map(sd => ({
                    label: sd.uri.split('/').pop() + `:${sd.line + 1}`,
                    description: `This step pattern "${dupGroup.pattern}" is defined multiple times.`,
                    uri: sd.uri,
                    line: sd.line + 1
                })),
                suggestedFix: 'Remove or consolidate the duplicate definitions so the pattern is only defined once.'
            });
        }
        return antiPatterns;
    }
}

class UnusedStepsRule implements AntiPatternRule {
    metadata: RuleMetadata = {
        id: 'unused-steps',
        title: 'Unused Step Definitions',
        category: 'Maintainability',
        rationale: 'Step definitions that are never used add dead code to the project and increase maintenance overhead.',
        defaultSeverity: 'info'
    };

    analyze(_graph: WorkspaceGraph, metrics: ProjectHealthMetrics, severity: AntiPatternSeverity): AntiPattern[] {
        if (severity === 'off') return [];
        const antiPatterns: AntiPattern[] = [];
        if (metrics.stepAnalysis.unusedSteps.length > 0) {
            antiPatterns.push({
                id: this.metadata.id,
                title: this.metadata.title,
                category: this.metadata.category,
                rationale: this.metadata.rationale,
                explanation: `Found ${metrics.stepAnalysis.unusedSteps.length} step definition(s) that are never used in any feature file.`,
                severity,
                affectedFiles: Array.from(new Set(metrics.stepAnalysis.unusedSteps.map(u => u.stepDef.uri))),
                affectedItems: metrics.stepAnalysis.unusedSteps.map(u => ({
                    label: u.stepDef.pattern,
                    description: `This step definition is never used in any feature file.`,
                    uri: u.stepDef.uri,
                    line: u.stepDef.line + 1
                })),
                suggestedFix: 'Delete the unused step definitions to keep the codebase clean.'
            });
        }
        return antiPatterns;
    }
}

class AmbiguousStepsRule implements AntiPatternRule {
    metadata: RuleMetadata = {
        id: 'ambiguous-step',
        title: 'Ambiguous Steps in Feature Files',
        category: 'Correctness',
        rationale: 'Steps matching multiple step definitions lead to unpredictable test execution.',
        defaultSeverity: 'error'
    };

    analyze(_graph: WorkspaceGraph, metrics: ProjectHealthMetrics, severity: AntiPatternSeverity): AntiPattern[] {
        if (severity === 'off' || metrics.stepAnalysis.ambiguousSteps.length === 0) return [];
        return [{
            id: this.metadata.id,
            title: this.metadata.title,
            category: this.metadata.category,
            rationale: this.metadata.rationale,
            explanation: `Found ${metrics.stepAnalysis.ambiguousSteps.length} step(s) that match multiple step definitions.`,
            severity,
            affectedFiles: [],
            affectedItems: metrics.stepAnalysis.ambiguousSteps.map(a => ({
                label: `Step: ${a.step.keyword} ${a.step.text} (Matches ${a.matchingDefs.length} defs)`,
                uri: a.step.uri,
                line: a.step.line,
                scopeType: 'step',
                scopeValue: a.step.text,
                description: 'Matches the following definitions:',
                subItems: a.matchingDefs.map(d => ({
                    label: d.pattern,
                    uri: d.uri,
                    line: d.line + 1
                }))
            })),
            suggestedFix: 'Refine your step definition regex patterns to be more specific, so they do not overlap.'
        }];
    }
}

class AmbiguousStepDefinitionsRule implements AntiPatternRule {
    metadata: RuleMetadata = {
        id: 'ambiguous-step-definition',
        title: 'Ambiguous Step Definition',
        category: 'Correctness',
        rationale: 'This step definition overlaps with others, causing ambiguous matches during execution.',
        defaultSeverity: 'error'
    };

    analyze(_graph: WorkspaceGraph, metrics: ProjectHealthMetrics, severity: AntiPatternSeverity): AntiPattern[] {
        if (severity === 'off' || metrics.stepAnalysis.ambiguousSteps.length === 0) return [];
        
        const defCollisions = new Map<StepDefNode, Set<StepDefNode>>();
        const defToSteps = new Map<StepDefNode, Set<any>>(); // storing ASTNodes (steps)

        for (const a of metrics.stepAnalysis.ambiguousSteps) {
            for (const def of a.matchingDefs) {
                if (!defCollisions.has(def)) defCollisions.set(def, new Set());
                if (!defToSteps.has(def)) defToSteps.set(def, new Set());
                
                defToSteps.get(def)!.add(a.step);

                for (const other of a.matchingDefs) {
                    if (other !== def) {
                        defCollisions.get(def)!.add(other);
                    }
                }
            }
        }

        const antiPatterns: AntiPattern[] = [];
        for (const [def, others] of defCollisions.entries()) {
            const steps = Array.from(defToSteps.get(def)!);
            const otherList = Array.from(others);
            
            const stepExamples = steps.slice(0, 3).map(s => `"${s.text}"`).join(', ') + (steps.length > 3 ? '...' : '');
            
            const explanation = `This step definition is ambiguous because it matches step(s) (e.g. ${stepExamples}) that are also matched by:\n` + 
                otherList.map(o => `- ${o.uri.split('/').pop()}:${o.line + 1} (${o.pattern})`).join('\n');

            antiPatterns.push({
                id: this.metadata.id,
                title: this.metadata.title,
                category: this.metadata.category,
                rationale: this.metadata.rationale,
                explanation: explanation,
                severity,
                affectedFiles: [def.uri],
                affectedItems: [{
                    label: def.pattern,
                    description: `Collides with ${others.size} definition(s) over ${steps.length} step(s)`,
                    uri: def.uri,
                    line: def.line + 1,
                    scopeType: 'step',
                    scopeValue: def.pattern,
                    subItems: [
                        ...otherList.map(o => ({
                            label: `[Conflict] ${o.pattern}`,
                            uri: o.uri,
                            line: o.line + 1
                        })),
                        ...steps.map(s => ({
                            label: `[Trigger] ${s.text}`,
                            uri: s.uri || '',
                            line: s.line !== undefined ? (s.uri?.endsWith('.py') ? s.line + 1 : s.line) : 1
                        }))
                    ]
                }],
                suggestedFix: 'Refine the regex pattern to be more specific and avoid overlapping with other step definitions.'
            });
        }
        return antiPatterns;
    }
}

class UndefinedStepsRule implements AntiPatternRule {
    metadata: RuleMetadata = {
        id: 'undefined-steps',
        title: 'Undefined Steps',
        category: 'Correctness',
        rationale: 'Steps without a matching definition will fail during test execution.',
        defaultSeverity: 'error'
    };

    analyze(_graph: WorkspaceGraph, metrics: ProjectHealthMetrics, severity: AntiPatternSeverity): AntiPattern[] {
        if (severity === 'off' || metrics.undefinedSteps.length === 0) return [];
        return [{
            id: this.metadata.id,
            title: this.metadata.title,
            category: this.metadata.category,
            rationale: this.metadata.rationale,
            explanation: `Found ${metrics.undefinedSteps.length} step(s) that do not match any step definition.`,
            severity,
            affectedFiles: Array.from(new Set(metrics.undefinedSteps.map(u => u.uri))),
            affectedItems: metrics.undefinedSteps.map(u => ({
                label: `Step: ${u.keyword} ${u.text}`,
                description: `This step does not match any known step definition.`,
                uri: u.uri,
                line: u.line,
                scopeType: 'step',
                scopeValue: u.text
            })),
            suggestedFix: 'Implement the missing step definitions in your step files.'
        }];
    }
}

interface ExcessiveTagsParams { maxTags?: number; maxFeatureTags: number; maxScenarioTags: number; }
class ExcessiveTagsRule implements AntiPatternRule<ExcessiveTagsParams> {
    metadata: RuleMetadata<ExcessiveTagsParams> = {
        id: 'excessive-tags',
        title: 'Excessive Tags',
        category: 'Style',
        rationale: 'Heavy tagging is often a sign of over-categorization, which clutters the test suite and makes execution filtering difficult.',
        defaultSeverity: 'info',
        defaultParams: { maxFeatureTags: 5, maxScenarioTags: 5 }
    };

    analyze(graph: WorkspaceGraph, _metrics: ProjectHealthMetrics, severity: AntiPatternSeverity, params?: Partial<ExcessiveTagsParams>): AntiPattern[] {
        if (severity === 'off') return [];
        const sharedLimit = validPositiveThreshold(params?.maxTags);
        const limitFeature = validPositiveThreshold(params?.maxFeatureTags) ?? sharedLimit ?? this.metadata.defaultParams!.maxFeatureTags;
        const limitScenario = validPositiveThreshold(params?.maxScenarioTags) ?? sharedLimit ?? this.metadata.defaultParams!.maxScenarioTags;
        const antiPatterns: AntiPattern[] = [];
        
        const allNodes = graph.currentGeneration.getAllNodes();
        const features = allNodes.filter(n => n.type === 'Feature') as FeatureNode[];
        const scenarios = allNodes.filter(n => n.type === 'Scenario') as ScenarioNode[];
        
        const heavyFeatures = features.filter(f => f.tags.length > limitFeature);
        if (heavyFeatures.length > 0) {
            antiPatterns.push({
                id: this.metadata.id,
                title: 'Excessive Tags on Feature',
                category: this.metadata.category,
                rationale: this.metadata.rationale,
                explanation: `Found ${heavyFeatures.length} feature(s) with more than ${limitFeature} tags.`,
                severity,
                affectedFiles: heavyFeatures.map(f => f.uri),
                affectedItems: heavyFeatures.map(f => ({
                    label: `${f.name || 'Unnamed'} (${f.tags.length} tags)`,
                    description: `This feature has ${f.tags.length} tags, exceeding the threshold of ${limitFeature}.`,
                    uri: f.uri,
                    line: f.line,
                    scopeType: 'feature',
                    scopeValue: f.name || 'Unnamed'
                })),
                suggestedFix: 'Review and consolidate feature tags. Consider grouping related functionality into separate files.'
            });
        }
        
        const heavyScenarios = scenarios.filter(s => s.tags.length > limitScenario);
        if (heavyScenarios.length > 0) {
            antiPatterns.push({
                id: this.metadata.id,
                title: 'Excessive Tags on Scenario',
                category: this.metadata.category,
                rationale: this.metadata.rationale,
                explanation: `Found ${heavyScenarios.length} scenario(s) with more than ${limitScenario} tags.`,
                severity,
                affectedFiles: heavyScenarios.map(s => s.uri),
                affectedItems: heavyScenarios.map(s => ({
                    label: `${s.name || 'Unnamed'} (${s.tags.length} tags)`,
                    description: `This scenario has ${s.tags.length} tags, exceeding the threshold of ${limitScenario}.`,
                    uri: s.uri,
                    line: s.line,
                    scopeType: 'scenario',
                    scopeValue: s.name || 'Unnamed'
                })),
                suggestedFix: 'Reduce the number of tags by utilizing Feature-level tags or unifying overlapping tags.'
            });
        }
        return antiPatterns;
    }
}



class InconsistentFormattingRule implements AntiPatternRule {
    metadata: RuleMetadata = {
        id: 'inconsistent-formatting',
        title: 'Inconsistent Formatting: Trailing Spaces',
        category: 'Style',
        rationale: 'Trailing whitespaces cause parsing issues and degrade the readability of source control diffs.',
        defaultSeverity: 'info'
    };

    analyze(graph: WorkspaceGraph, _metrics: ProjectHealthMetrics, severity: AntiPatternSeverity): AntiPattern[] {
        if (severity === 'off') return [];
        const antiPatterns: AntiPattern[] = [];
        const allNodes = graph.currentGeneration.getAllNodes();
        const steps = allNodes.filter(n => n.type === 'Step') as StepNode[];
        
        const stepsWithTrailingSpaces = steps.filter(s => /[ \t]+$/.test(s.text));
        if (stepsWithTrailingSpaces.length > 0) {
            const uris = Array.from(new Set(stepsWithTrailingSpaces.map(s => s.uri)));
            antiPatterns.push({
                id: this.metadata.id,
                title: this.metadata.title,
                category: this.metadata.category,
                rationale: this.metadata.rationale,
                explanation: `Found ${stepsWithTrailingSpaces.length} step(s) with trailing spaces.`,
                severity,
                affectedFiles: uris,
                affectedItems: stepsWithTrailingSpaces.map(s => ({
                    label: `${s.keyword || ''} ${s.text.trim()}`.trim() || 'Step',
                    description: 'This step line ends with trailing whitespace.',
                    uri: s.uri,
                    line: s.line,
                    scopeType: 'step' as const,
                    scopeValue: s.text
                })),
                suggestedFix: 'Format the Gherkin documents to remove trailing whitespaces.'
            });
        }
        return antiPatterns;
    }
}

class SyntaxErrorsRule implements AntiPatternRule {
    metadata: RuleMetadata = {
        id: 'syntax-errors',
        title: 'Syntax Error',
        category: 'Correctness',
        rationale: 'Gherkin documents with syntax errors cannot be parsed or executed by test runners.',
        defaultSeverity: 'error'
    };

    analyze(_graph: WorkspaceGraph, metrics: ProjectHealthMetrics, severity: AntiPatternSeverity): AntiPattern[] {
        if (severity === 'off' || !metrics.parseErrors || metrics.parseErrors.length === 0) return [];
        
        const antiPatterns: AntiPattern[] = [];
        for (const fileErrors of metrics.parseErrors) {
            if (fileErrors.errors.length > 0) {
                antiPatterns.push({
                    id: this.metadata.id,
                    title: this.metadata.title,
                    category: this.metadata.category,
                    rationale: this.metadata.rationale,
                    explanation: `Found ${fileErrors.errors.length} parsing error(s). Gherkin structure is compromised.`,
                    severity,
                    affectedFiles: [fileErrors.uri],
                    affectedItems: fileErrors.errors.map((e: any) => ({
                        label: e.message || 'Syntax Error',
                        uri: fileErrors.uri,
                        line: typeof e.line === 'number' && Number.isFinite(e.line) && e.line > 0 ? Math.floor(e.line) : 1
                    })),
                    suggestedFix: 'Fix the Gherkin syntax errors highlighted in the file to allow proper parsing and validation.'
                });
            }
        }
        return antiPatterns;
    }
}

class UnsupportedStepMatcherRule implements AntiPatternRule {
    metadata: RuleMetadata = {
        id: 'unsupported-step-matcher',
        title: 'Unsupported Step Matcher',
        category: 'Reliability',
        rationale:
            'Dynamic decorators, malformed or unsafe regular expressions, unsupported custom matchers, and unverified custom types prevent complete static verification of Gherkin steps.',
        defaultSeverity: 'info'
    };

    analyze(graph: WorkspaceGraph, _metrics: ProjectHealthMetrics, severity: AntiPatternSeverity): AntiPattern[] {
        if (severity === 'off') return [];
        const stepDefs =
            typeof graph?.currentGeneration?.getAllStepDefNodes === 'function'
                ? graph.currentGeneration.getAllStepDefNodes()
                : [];
        const flagged = stepDefs.filter(
            d => d.evaluable === false || (Array.isArray(d.opaqueCustomTypes) && d.opaqueCustomTypes.length > 0)
        );
        if (flagged.length === 0) {
            return [];
        }

        const affectedItems = flagged.map(def => {
            const diagnosis = describeUnsupportedMatcher({
                matcherType: def.matcherType,
                customMatcherName: def.customMatcherName,
                unsupportedReason: def.unsupportedReason,
                compilationError: def.compilationError,
                opaqueCustomTypes: def.opaqueCustomTypes,
                rawPattern: def.pattern,
                isInterpolatedFString: def.isInterpolatedFString
            });
            return {
                label: `@${def.semanticType || 'step'}(${def.pattern}) — ${diagnosis.shortLabel}`,
                description: `${diagnosis.explanation} ${diagnosis.suggestedFix}`,
                uri: def.uri,
                line: def.line + 1,
                scopeType: 'step' as const,
                scopeValue: def.pattern
            };
        });

        const firstDiagnosis = describeUnsupportedMatcher({
            matcherType: flagged[0].matcherType,
            customMatcherName: flagged[0].customMatcherName,
            unsupportedReason: flagged[0].unsupportedReason,
            compilationError: flagged[0].compilationError,
            opaqueCustomTypes: flagged[0].opaqueCustomTypes,
            rawPattern: flagged[0].pattern,
            isInterpolatedFString: flagged[0].isInterpolatedFString
        });

        return [
            {
                id: this.metadata.id,
                title: this.metadata.title,
                category: this.metadata.category,
                rationale: this.metadata.rationale,
                explanation: `Found ${flagged.length} step definition(s) using unsupported, dynamic, malformed, or unverified matcher syntax.`,
                severity,
                affectedFiles: Array.from(new Set(flagged.map(d => d.uri))),
                affectedItems,
                suggestedFix: firstDiagnosis.suggestedFix
            }
        ];
    }
}

class StaticAnalysisCompletenessRule implements AntiPatternRule {
    metadata: RuleMetadata = {
        id: 'static-analysis-completeness',
        title: 'Partial Static BDD Analysis',
        category: 'Reliability',
        rationale:
            'Dynamic scenario bindings, custom parsers, unbound features, dynamic plugins, or ambiguous framework ownership prevent complete zero-execution static analysis without running user code.',
        defaultSeverity: 'info'
    };

    analyze(_graph: WorkspaceGraph, metrics: ProjectHealthMetrics, severity: AntiPatternSeverity): AntiPattern[] {
        const fwSummary = metrics.frameworkSummary;
        if (severity === 'off' || !fwSummary || fwSummary.staticCompleteness !== 'partial' || fwSummary.uncertainties.length === 0) {
            return [];
        }
        const affectedItems = fwSummary.uncertainties.slice(0, 50).map(u => ({
            label: `[${u.kind}] ${u.uri.split('/').pop() || u.uri}`,
            description: u.message,
            uri: u.uri,
            line: u.line ?? 1
        }));
        return [
            {
                id: this.metadata.id,
                title: this.metadata.title,
                category: this.metadata.category,
                rationale: this.metadata.rationale,
                explanation: `Static analysis is partial (${fwSummary.uncertainties.length} uncertainty notice(s); ${fwSummary.uncertainStepCount} uncertain step(s) excluded from false undefined-step errors).`,
                severity,
                affectedFiles: Array.from(new Set(fwSummary.uncertainties.map(u => u.uri))),
                affectedItems,
                suggestedFix:
                    'Bind features statically with @scenario/scenarios(), use supported literal/parse/cfparse/re parsers, or set gherkinPowerTools.framework explicitly in mixed roots.'
            }
        ];
    }
}

type TeamProfile = 'default' | 'strict' | 'relaxed';

export interface AntiPatternConfiguration {
    profile?: TeamProfile;
    rules?: Record<string, RuleConfigValue>;
}

export class AntiPatternEngine {
    private rules: AntiPatternRule[] = [];

    constructor() {
        this.registerRule(new OversizedFeatureRule());
        this.registerRule(new OversizedScenarioRule());
        this.registerRule(new DuplicatedStepsRule());
        this.registerRule(new UnusedStepsRule());
        this.registerRule(new AmbiguousStepsRule());
        this.registerRule(new AmbiguousStepDefinitionsRule());
        this.registerRule(new UndefinedStepsRule());
        this.registerRule(new ExcessiveTagsRule());

        this.registerRule(new InconsistentFormattingRule());
        this.registerRule(new SyntaxErrorsRule());
        this.registerRule(new UnsupportedStepMatcherRule());
        this.registerRule(new StaticAnalysisCompletenessRule());
    }

    registerRule(rule: AntiPatternRule) {
        this.rules.push(rule);
    }

    private resolveProfileSeverity(category: AntiPatternCategory, profile: TeamProfile, defaultSeverity: AntiPatternSeverity): AntiPatternSeverity {
        if (profile === 'relaxed') {
            if (category === 'Style' || category === 'Maintainability') return 'off';
            if (category === 'Reliability') return 'info';
        } else if (profile === 'strict') {
            if (category === 'Maintainability') return 'warning';
            if (category === 'Style') return 'warning';
        }
        return defaultSeverity;
    }

    generateAntiPatterns(graph: WorkspaceGraph, metrics: ProjectHealthMetrics, config: AntiPatternConfiguration): AntiPattern[] {
        const antiPatterns: AntiPattern[] = [];
        const profile = config.profile || 'default';
        const rulesConfig = config.rules || {};

        for (const rule of this.rules) {
            let severity: AntiPatternSeverity = this.resolveProfileSeverity(rule.metadata.category, profile, rule.metadata.defaultSeverity);
            let params: Record<string, unknown> | undefined = undefined;

            const ruleOverride = resolveRuleOverride(rulesConfig, rule.metadata.id);
            if (ruleOverride !== undefined) {
                const overrideSeverity = getRuleSeverity(ruleOverride);
                if (overrideSeverity !== undefined) {
                    severity = overrideSeverity;
                }
                const overrideParams = getRuleParams(ruleOverride);
                if (Object.keys(overrideParams).length > 0) {
                    params = overrideParams;
                }
            }

            antiPatterns.push(...rule.analyze(graph, metrics, severity, params));
        }
        
        const severityOrder = { 'error': 4, 'warning': 3, 'info': 2, 'hint': 1, 'off': 0 };
        return antiPatterns.sort((a, b) => severityOrder[b.severity] - severityOrder[a.severity]);
    }
}
