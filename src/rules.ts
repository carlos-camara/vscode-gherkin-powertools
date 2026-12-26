import * as vscode from 'vscode';

export type RuleSeverity = 'error' | 'warning' | 'info' | 'hint' | 'off';
type RuleCategory = 'AST' | 'Semantic' | 'Behave' | 'Anti-Pattern';

export interface RuleParams {
    maxSteps?: number;
    maxTags?: number;
    maxFeatureTags?: number;
    maxScenarioTags?: number;
    [key: string]: unknown;
}

export interface RuleConfigObject extends RuleParams {
    severity?: RuleSeverity;
    params?: RuleParams;
}

export type RuleConfigValue = RuleSeverity | RuleConfigObject;

const VALID_RULE_SEVERITIES: readonly RuleSeverity[] = ['error', 'warning', 'info', 'hint', 'off'];
const POSITIVE_INT_THRESHOLD_KEYS = new Set(['maxSteps', 'maxTags', 'maxFeatureTags', 'maxScenarioTags']);

interface RuleDefinition {
    id: string;
    title: string;
    description: string;
    category: RuleCategory;
    defaultSeverity: RuleSeverity;
    enabledByDefault: boolean;
    supportsQuickFix: boolean;
    aliases: string[];
    documentationAnchor: string;
    safeFix?: boolean;
}

export const RULES_REGISTRY: Record<string, RuleDefinition> = {
    'syntax-error': {
        id: 'syntax-error',
        title: 'Syntax Error',
        description: 'The document contains invalid Gherkin syntax that prevents parsing.',
        category: 'AST',
        defaultSeverity: 'error',
        enabledByDefault: true,
        supportsQuickFix: false,
        aliases: ['SYNTAX_ERROR', 'syntax-errors'],
        documentationAnchor: 'syntax-error'
    },
    'missing-colon': {
        id: 'missing-colon',
        title: 'Missing Colon',
        description: 'A required trailing colon is missing after a keyword (e.g. Feature, Scenario).',
        category: 'AST',
        defaultSeverity: 'error',
        enabledByDefault: true,
        supportsQuickFix: true,
        safeFix: true,
        aliases: ['MISSING_COLON'],
        documentationAnchor: 'missing-colon'
    },
    'invalid-keyword': {
        id: 'invalid-keyword',
        title: 'Invalid Keyword',
        description: 'The keyword used is not valid for the current Gherkin dialect.',
        category: 'AST',
        defaultSeverity: 'error',
        enabledByDefault: true,
        supportsQuickFix: true,
        safeFix: true,
        aliases: ['MISSPELLED_KEYWORD', 'INVALID_KEYWORD'],
        documentationAnchor: 'invalid-keyword'
    },
    'scenario-with-examples': {
        id: 'scenario-with-examples',
        title: 'Scenario with Examples',
        description: 'A "Scenario" keyword is used instead of "Scenario Outline" when Examples are present.',
        category: 'Semantic',
        defaultSeverity: 'warning',
        enabledByDefault: true,
        supportsQuickFix: true,
        safeFix: true,
        aliases: ['SCENARIO_WITH_EXAMPLES'],
        documentationAnchor: 'scenario-with-examples'
    },
    'table-inconsistency': {
        id: 'table-inconsistency',
        title: 'Table Inconsistency',
        description: 'Rows in a Data Table or Examples block have an inconsistent number of cells.',
        category: 'Semantic',
        defaultSeverity: 'error',
        enabledByDefault: true,
        supportsQuickFix: true,
        aliases: ['INCONSISTENT_CELL_COUNT', 'TABLE_INCONSISTENCY'],
        documentationAnchor: 'table-inconsistency'
    },
    'missing-example-column': {
        id: 'missing-example-column',
        title: 'Missing Examples Column',
        description: 'A Scenario Outline placeholder (<param>) is not defined as a column in its Examples table.',
        category: 'Semantic',
        defaultSeverity: 'error',
        enabledByDefault: true,
        supportsQuickFix: true,
        aliases: ['MISSING_EXAMPLE_COLUMN'],
        documentationAnchor: 'missing-example-column'
    },
    'unused-example-column': {
        id: 'unused-example-column',
        title: 'Unused Examples Column',
        description: 'An Examples table column is never referenced in the Scenario Outline.',
        category: 'Semantic',
        defaultSeverity: 'warning',
        enabledByDefault: true,
        supportsQuickFix: true,
        aliases: ['UNUSED_EXAMPLE_COLUMN'],
        documentationAnchor: 'unused-example-column'
    },
    'undefined-step': {
        id: 'undefined-step',
        title: 'Undefined Step',
        description: 'No matching Python step definition was found for this step.',
        category: 'Behave',
        defaultSeverity: 'error',
        enabledByDefault: true,
        supportsQuickFix: true,
        aliases: ['UNDEFINED_STEP', 'undefined-steps'],
        documentationAnchor: 'undefined-step'
    },
    'ambiguous-step': {
        id: 'ambiguous-step',
        title: 'Ambiguous Step',
        description: 'Multiple Python step definitions match this step.',
        category: 'Behave',
        defaultSeverity: 'error',
        enabledByDefault: true,
        supportsQuickFix: false,
        aliases: ['AMBIGUOUS_STEP', 'ambiguous-steps'],
        documentationAnchor: 'ambiguous-step'
    },
    'unsupported-step-matcher': {
        id: 'unsupported-step-matcher',
        title: 'Unsupported Step Matcher',
        description: 'Step resolution is uncertain because one or more step definitions in scope use an unsupported custom matcher, dynamic expression, or non-evaluable pattern.',
        category: 'Behave',
        defaultSeverity: 'info',
        enabledByDefault: true,
        supportsQuickFix: false,
        aliases: ['UNSUPPORTED_STEP_MATCHER'],
        documentationAnchor: 'unsupported-step-matcher'
    },
    'ambiguous-step-definition': {
        id: 'ambiguous-step-definition',
        title: 'Ambiguous Step Definition',
        description: 'This Python step definition overlaps with another definition over one or more steps.',
        category: 'Anti-Pattern',
        defaultSeverity: 'error',
        enabledByDefault: true,
        supportsQuickFix: false,
        aliases: [],
        documentationAnchor: 'ambiguous-step-definition'
    },
    'oversized-scenario': {
        id: 'oversized-scenario',
        title: 'Oversized Scenario',
        description: 'The Scenario has too many steps, suggesting it is testing too much.',
        category: 'Anti-Pattern',
        defaultSeverity: 'warning',
        enabledByDefault: true,
        supportsQuickFix: false,
        aliases: [],
        documentationAnchor: 'oversized-scenario'
    },
    'oversized-feature': {
        id: 'oversized-feature',
        title: 'Oversized Feature',
        description: 'The Feature file has too many Scenarios, making it hard to maintain.',
        category: 'Anti-Pattern',
        defaultSeverity: 'info',
        enabledByDefault: true,
        supportsQuickFix: false,
        aliases: [],
        documentationAnchor: 'oversized-feature'
    },
    'duplicated-steps': {
        id: 'duplicated-steps',
        title: 'Duplicated Steps',
        description: 'The same exact steps are repeated multiple times.',
        category: 'Anti-Pattern',
        defaultSeverity: 'error',
        enabledByDefault: true,
        supportsQuickFix: false,
        aliases: [],
        documentationAnchor: 'duplicated-steps'
    },
    'unused-steps': {
        id: 'unused-steps',
        title: 'Unused Steps',
        description: 'Step definitions exist but are not used anywhere.',
        category: 'Anti-Pattern',
        defaultSeverity: 'info',
        enabledByDefault: true,
        supportsQuickFix: false,
        aliases: [],
        documentationAnchor: 'unused-steps'
    },
    'excessive-tags': {
        id: 'excessive-tags',
        title: 'Excessive Tags',
        description: 'Too many tags are applied to a single element.',
        category: 'Anti-Pattern',
        defaultSeverity: 'info',
        enabledByDefault: true,
        supportsQuickFix: false,
        aliases: [],
        documentationAnchor: 'excessive-tags'
    },
    'inconsistent-formatting': {
        id: 'inconsistent-formatting',
        title: 'Inconsistent Formatting',
        description: 'The Gherkin document contains inconsistent formatting.',
        category: 'Anti-Pattern',
        defaultSeverity: 'info',
        enabledByDefault: true,
        supportsQuickFix: false,
        aliases: [],
        documentationAnchor: 'inconsistent-formatting'
    }

};

export type RuleId = keyof typeof RULES_REGISTRY;



export function isValidRule(id: string): id is RuleId {
    return id in RULES_REGISTRY;
}

export function isValidSeverity(severity: string): severity is RuleSeverity {
    return (VALID_RULE_SEVERITIES as readonly string[]).includes(severity);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Validates and normalizes a rule configuration entry (either a severity string
 * or an object with flat thresholds like `{ severity: 'warning', maxSteps: 20 }`
 * or legacy nested `{ severity: 'warning', params: { maxSteps: 20 } }`).
 */
export function validateRuleConfigValue(
    ruleId: string,
    value: unknown
): { valid: boolean; normalized?: RuleConfigValue; error?: string } {
    if (typeof value === 'string') {
        if (isValidSeverity(value)) {
            return { valid: true, normalized: value };
        }
        return {
            valid: false,
            error: `"rules.${ruleId}" must be one of: error, warning, info, hint, off, or a rule configuration object.`
        };
    }

    if (!isPlainObject(value)) {
        return {
            valid: false,
            error: `"rules.${ruleId}" must be one of: error, warning, info, hint, off, or a rule configuration object.`
        };
    }

    let severity: RuleSeverity | undefined;
    if (value.severity !== undefined) {
        if (typeof value.severity !== 'string' || !isValidSeverity(value.severity)) {
            return {
                valid: false,
                error: `"rules.${ruleId}.severity" must be one of: error, warning, info, hint, off.`
            };
        }
        severity = value.severity;
    }

    const mergedParams: RuleParams = {};

    if (value.params !== undefined) {
        if (!isPlainObject(value.params)) {
            return {
                valid: false,
                error: `"rules.${ruleId}.params" must be an object.`
            };
        }
        for (const [paramKey, paramVal] of Object.entries(value.params)) {
            if (POSITIVE_INT_THRESHOLD_KEYS.has(paramKey)) {
                if (typeof paramVal !== 'number' || !Number.isInteger(paramVal) || paramVal < 1) {
                    return {
                        valid: false,
                        error: `"rules.${ruleId}.${paramKey}" must be a positive integer (>= 1).`
                    };
                }
            }
            mergedParams[paramKey] = paramVal;
        }
    }

    for (const [propKey, propVal] of Object.entries(value)) {
        if (propKey === 'severity' || propKey === 'params') {
            continue;
        }
        if (POSITIVE_INT_THRESHOLD_KEYS.has(propKey)) {
            if (typeof propVal !== 'number' || !Number.isInteger(propVal) || propVal < 1) {
                return {
                    valid: false,
                    error: `"rules.${ruleId}.${propKey}" must be a positive integer (>= 1).`
                };
            }
        }
        mergedParams[propKey] = propVal;
    }

    if (severity === undefined && Object.keys(mergedParams).length === 0) {
        return {
            valid: false,
            error: `"rules.${ruleId}" object must specify "severity" or at least one threshold parameter (e.g., "maxSteps").`
        };
    }

    const normalized: RuleConfigObject = {};
    if (severity !== undefined) {
        normalized.severity = severity;
    }
    for (const [paramKey, paramVal] of Object.entries(mergedParams)) {
        normalized[paramKey] = paramVal;
    }

    return { valid: true, normalized };
}

/**
 * Extracts the effective severity string from either a string or object-form rule value.
 */
export function getRuleSeverity(
    value: RuleConfigValue | undefined,
    fallback?: RuleSeverity
): RuleSeverity | undefined {
    if (typeof value === 'string' && isValidSeverity(value)) {
        return value;
    }
    if (isPlainObject(value) && typeof value.severity === 'string' && isValidSeverity(value.severity)) {
        return value.severity;
    }
    return fallback;
}

/**
 * Extracts rule threshold parameters from an object-form rule value, supporting
 * both flat properties (`{ severity: 'warning', maxSteps: 20 }`) and legacy
 * nested `params` (`{ severity: 'warning', params: { maxSteps: 20 } }`).
 * Flat properties take precedence over nested `params` if both are present.
 */
export function getRuleParams<T extends Record<string, unknown> = RuleParams>(
    value: RuleConfigValue | undefined
): Partial<T> {
    if (!isPlainObject(value)) {
        return {};
    }

    const merged: Record<string, unknown> = {};
    if (isPlainObject(value.params)) {
        Object.assign(merged, value.params);
    }
    for (const [key, propVal] of Object.entries(value)) {
        if (key === 'severity' || key === 'params') {
            continue;
        }
        merged[key] = propVal;
    }
    return merged as Partial<T>;
}

/**
 * Looks up a rule override by exact ID first, then falls back to canonical IDs
 * and known aliases in RULES_REGISTRY (e.g., `undefined-step` <-> `undefined-steps`).
 */
export function resolveRuleOverride(
    rulesConfig: Record<string, RuleConfigValue> | undefined,
    ruleId: string
): RuleConfigValue | undefined {
    if (!rulesConfig) {
        return undefined;
    }
    if (rulesConfig[ruleId] !== undefined) {
        return rulesConfig[ruleId];
    }

    const directDef = RULES_REGISTRY[ruleId];
    if (directDef) {
        for (const alias of directDef.aliases) {
            if (rulesConfig[alias] !== undefined) {
                return rulesConfig[alias];
            }
        }
    }

    for (const [canonicalId, def] of Object.entries(RULES_REGISTRY)) {
        if (def.aliases.includes(ruleId)) {
            if (rulesConfig[canonicalId] !== undefined) {
                return rulesConfig[canonicalId];
            }
            for (const alias of def.aliases) {
                if (alias !== ruleId && rulesConfig[alias] !== undefined) {
                    return rulesConfig[alias];
                }
            }
        }
    }

    return undefined;
}

export interface ExampleTableEditTarget {
    headerLine: number;
    bodyLines: number[];
}

interface CodeActionPayload {
    replacementText?: string;
    stepText?: string;
    stepKeyword?: string;
    effectiveKeyword?: 'given' | 'when' | 'then';
    framework?: 'behave' | 'pytest-bdd';
    targetModuleUri?: string;
    targetModuleRelativePath?: string;
    suggestedStepTypes?: Array<'given' | 'when' | 'then'>;
    scopeType?: string;
    scopeValue?: string;
    columnName?: string;
    exampleTables?: ExampleTableEditTarget[];
    columnIndex?: number;
    totalColumns?: number;
}

export class RuleDiagnostic extends vscode.Diagnostic {
    constructor(
        range: vscode.Range,
        message: string,
        severity: vscode.DiagnosticSeverity,
        public readonly ruleId: RuleId,
        public readonly documentVersion: number,
        public readonly actionPayload?: CodeActionPayload
    ) {
        super(range, message, severity);
        this.code = ruleId;
    }
}

/**
 * A side-channel registry to preserve strongly typed RuleDiagnostic 
 * instances that are otherwise stripped by VS Code's DiagnosticCollection.
 */
export const diagnosticRegistry = new Map<string, RuleDiagnostic[]>();
export const antiPatternRegistry = new Map<string, RuleDiagnostic[]>();
