import type { StepMatcherType, StepUnsupportedReason } from './stepMatcher';

export interface UnsupportedMatcherInput {
    readonly matcherType: StepMatcherType | string;
    readonly customMatcherName?: string;
    readonly unsupportedReason?: StepUnsupportedReason | string;
    readonly compilationError?: string;
    readonly opaqueCustomTypes?: readonly string[];
    readonly rawPattern?: string;
    readonly isInterpolatedFString?: boolean;
}

export interface UnsupportedMatcherDiagnosis {
    readonly shortLabel: string;
    readonly explanation: string;
    readonly suggestedFix: string;
    readonly isOpaqueFallbackOnly: boolean;
}

/**
 * Produces human-readable, actionable diagnostics for unsupported, dynamic,
 * malformed, unsafe, or opaque-custom-type Behave step definitions.
 */
export function describeUnsupportedMatcher(input: UnsupportedMatcherInput): UnsupportedMatcherDiagnosis {
    const reason = input.unsupportedReason;

    if (reason === 'dynamic_expression') {
        if (input.isInterpolatedFString) {
            return {
                shortLabel: 'dynamic f-string decorator',
                explanation:
                    input.compilationError ||
                    'Step decorator uses a Python f-string with runtime interpolation and cannot be statically evaluated.',
                suggestedFix:
                    'Use a static string literal with Behave `{param}` placeholders (or escape literal braces as `{{`/`}}`) so static matching and diagnostics can verify usages.',
                isOpaqueFallbackOnly: false
            };
        }
        return {
            shortLabel: 'dynamic decorator expression',
            explanation:
                input.compilationError ||
                'Step decorator uses a dynamic Python expression (variable, concatenation, or call) that cannot be statically evaluated.',
            suggestedFix:
                'Replace the dynamic expression with a static string literal (using `{param}` placeholders or regex groups) if you want static step verification and navigation.',
            isOpaqueFallbackOnly: false
        };
    }

    if (reason === 'invalid_syntax') {
        const isRegex = input.matcherType === 're';
        const detail = input.compilationError ? ` (${input.compilationError})` : '';
        return {
            shortLabel: isRegex ? 'malformed regular expression' : 'malformed step pattern syntax',
            explanation: isRegex
                ? `Regular expression step pattern is malformed or uses syntax unsupported by the static matcher${detail}.`
                : `Step pattern has malformed '${input.matcherType}' placeholder syntax${detail}.`,
            suggestedFix: isRegex
                ? 'Fix the regular expression syntax (balance parentheses, character classes, and escapes) or switch to a valid `re` / `parse` / `cfparse` pattern.'
                : 'Balance `{placeholder}` braces or escape literal braces using `{{` and `}}`.',
            isOpaqueFallbackOnly: false
        };
    }

    if (reason === 'unsafe_regex') {
        const detail = input.compilationError ? ` (${input.compilationError})` : '';
        return {
            shortLabel: 'unsafe regular expression (ReDoS risk)',
            explanation: `Step regular expression was rejected to protect the Extension Host from catastrophic backtracking${detail}.`,
            suggestedFix:
                'Simplify nested quantifiers or overlapping wildcards (for example, replace `(a+)+` or repeated `.*` groups with bounded non-overlapping patterns).',
            isOpaqueFallbackOnly: false
        };
    }

    if (reason === 'runtime_timeout') {
        return {
            shortLabel: 'regex runtime budget exceeded',
            explanation:
                input.compilationError ||
                'Step regular expression exceeded the safe static matching runtime budget and was disabled to keep the editor responsive.',
            suggestedFix:
                'Make the regular expression more specific (anchor literal prefixes and avoid overlapping quantifiers).',
            isOpaqueFallbackOnly: false
        };
    }

    if (reason === 'unsupported_matcher' || input.matcherType === 'custom') {
        const name = input.customMatcherName ? `'${input.customMatcherName}'` : 'custom';
        return {
            shortLabel: `unsupported custom matcher ${name}`,
            explanation:
                input.compilationError ||
                `Behave step matcher ${name} cannot be statically evaluated; static matching only supports built-in 'parse', 'cfparse', and 're' matchers.`,
            suggestedFix:
                "Switch to a built-in Behave matcher (`use_step_matcher('parse')`, `'cfparse'`, or `'re'`) if static step resolution is desired.",
            isOpaqueFallbackOnly: false
        };
    }

    if (reason === 'unsafe_custom_type') {
        const detail = input.compilationError ? ` (${input.compilationError})` : '';
        return {
            shortLabel: 'invalid or unsafe custom type pattern',
            explanation: `Step references a custom Behave type whose registered pattern is invalid or unsafe${detail}.`,
            suggestedFix:
                'Update the custom type pattern (`@parse.with_pattern(...)`, `.pattern = ...`, or `TypeBuilder.make_choice(...)`) to a valid, non-backtracking regex.',
            isOpaqueFallbackOnly: false
        };
    }

    if (input.opaqueCustomTypes && input.opaqueCustomTypes.length > 0) {
        const names = input.opaqueCustomTypes.map(t => `'${t}'`).join(', ');
        return {
            shortLabel: `unverified custom type (${names})`,
            explanation: `Custom Behave type(s) ${names} have no statically discoverable regex pattern in this workspace; static matching falls back to permissive text matching.`,
            suggestedFix:
                'Decorate the parser function with `@parse.with_pattern(r"...")`, assign `.pattern = r"..."`, or use `TypeBuilder.make_choice([...])` so static validation can enforce exact type formats.',
            isOpaqueFallbackOnly: true
        };
    }

    return {
        shortLabel: 'non-evaluable step pattern',
        explanation:
            input.compilationError ||
            'Step definition cannot be statically evaluated by the extension.',
        suggestedFix:
            'Use a static `parse`, `cfparse`, or `re` string literal pattern for full static verification.',
        isOpaqueFallbackOnly: false
    };
}

export interface FeatureUncertainMessageParams {
    readonly stepText: string;
    readonly unsupportedDefs: ReadonlyArray<UnsupportedMatcherInput>;
    readonly matchingOtherTypes?: ReadonlyArray<'given' | 'when' | 'then'>;
    readonly incompleteCacheAnalysis?: boolean;
    readonly outlineSummary?: {
        readonly unresolvedRowCount: number;
        readonly evaluatedRowCount: number;
        readonly sampleText: string;
        readonly sampleLine?: number;
    };
}

/**
 * Formats an actionable, honest `.feature` diagnostic message when step analysis is
 * incomplete (due to unsupported/dynamic/malformed definitions in scope or failed cache
 * initialization) so the linter never reports false `undefined-step` certainty.
 */
export function buildFeatureUncertainStepMessage(params: FeatureUncertainMessageParams): string {
    const otherTypesNote =
        params.matchingOtherTypes && params.matchingOtherTypes.length > 0
            ? ` Note: a static ${params.matchingOtherTypes.map(t => `@${t}`).join(', ')} definition matches this text.`
            : '';

    if (params.incompleteCacheAnalysis && params.unsupportedDefs.length === 0) {
        if (params.outlineSummary) {
            const { unresolvedRowCount, evaluatedRowCount, sampleText, sampleLine } = params.outlineSummary;
            const loc = sampleLine ? `line ${sampleLine}: ` : '';
            const rowSummary =
                unresolvedRowCount === evaluatedRowCount
                    ? `all ${evaluatedRowCount} Examples row${evaluatedRowCount === 1 ? '' : 's'} unverified`
                    : `${unresolvedRowCount} of ${evaluatedRowCount} Examples rows unverified`;
            return `ℹ️ Step match uncertain — ${rowSummary} (e.g. ${loc}"${sampleText}"); step definition indexing is incomplete, so this step is not marked undefined.${otherTypesNote}`;
        }
        return `ℹ️ Step match uncertain for "${params.stepText}": step definition indexing is incomplete, so this step is not marked undefined.${otherTypesNote}`;
    }

    const labels = Array.from(
        new Set(params.unsupportedDefs.map(d => describeUnsupportedMatcher(d).shortLabel))
    );
    const reasonText = labels.length > 0 ? labels.join(', ') : 'non-evaluable step definition';
    const firstFix = params.unsupportedDefs.length > 0
        ? describeUnsupportedMatcher(params.unsupportedDefs[0]).suggestedFix
        : undefined;
    const actionHint = firstFix ? ` ${firstFix}` : '';

    if (params.outlineSummary) {
        const { unresolvedRowCount, evaluatedRowCount, sampleText, sampleLine } = params.outlineSummary;
        const loc = sampleLine ? `line ${sampleLine}: ` : '';
        const rowSummary =
            unresolvedRowCount === evaluatedRowCount
                ? `all ${evaluatedRowCount} Examples row${evaluatedRowCount === 1 ? '' : 's'} uncertain`
                : `${unresolvedRowCount} of ${evaluatedRowCount} Examples rows uncertain`;
        return `ℹ️ Step match uncertain — ${rowSummary} (e.g. ${loc}"${sampleText}"); ${params.unsupportedDefs.length} definition(s) in scope cannot be statically evaluated (${reasonText}).${otherTypesNote}${actionHint}`;
    }

    return `ℹ️ Step match uncertain: no evaluable definition matched "${params.stepText}", and ${params.unsupportedDefs.length} definition(s) in scope cannot be statically evaluated (${reasonText}).${otherTypesNote}${actionHint}`;
}
