import * as vscode from 'vscode';
import {
    SymbolCache,
    StepDefinition,
    StepMatcherType,
    CustomTypeDefinition,
    extractStepParameters,
    tokenizeParsePattern,
    compileParsePlaceholderToken,
    unescapePythonStringLiteral
} from './cache';
import { escapeRegexLiteral } from './stepMatcher';
import { dialectService } from './dialect';
import { compileSafeRegex, safeRegexExec } from './utils/safeRegex';

export interface ComputedInlayHint {
    line: number;
    character: number;
    label: string;
    tooltip: string;
}

interface CompiledCapturingRegex {
    regex: RegExp;
    unboundedWildcardCount: number;
    requiredLiterals: string[];
}

/**
 * Compiles a Behave `parse`/`cfparse` pattern into a capturing RegExp with `d` (hasIndices)
 * using safe static ReDoS validation so exact character offsets of each argument can be located
 * without risking Extension Host stalls.
 */
function buildCapturingRegexForParse(
    rawPattern: string,
    matcherType: StepMatcherType,
    options?: {
        regexFlags?: string;
        customTypes?: ReadonlyMap<string, CustomTypeDefinition>;
    }
): CompiledCapturingRegex | null {
    if (matcherType === 'custom') {
        return null;
    }

    if (matcherType === 're') {
        // Convert Python named capture groups `(?P<name>...)` to JS named groups `(?<name>...)`
        // so preceding unnamed capturing groups never shift parameter indices.
        const inlineNormalized = rawPattern.replace(/^\(\?[imsauL]+\)/, '');
        const source = inlineNormalized.replace(/\(\?P<([^>]+)>/g, '(?<$1>');
        const baseFlags = options?.regexFlags ?? '';
        const flags = baseFlags.includes('d') ? baseFlags : `${baseFlags}d`;
        const compiled = compileSafeRegex(source, {
            flags,
            anchorFullMatch: true,
            strictWildcards: true
        });
        if (!compiled.ok || !compiled.regex) {
            return null;
        }
        return {
            regex: compiled.regex,
            unboundedWildcardCount: compiled.unboundedWildcardCount,
            requiredLiterals: compiled.requiredLiterals
        };
    }

    const tokenized = tokenizeParsePattern(rawPattern, matcherType);
    if (!tokenized.ok) {
        return null;
    }

    // Wrap each named placeholder's compiled atom in a capturing group while preserving escaped `{{`/`}}` literals
    const parts: string[] = [];
    for (const token of tokenized.tokens) {
        if (token.kind === 'literal') {
            parts.push(escapeRegexLiteral(token.text));
            continue;
        }
        const compiledAtom = compileParsePlaceholderToken(token, options?.customTypes);
        if (!compiledAtom.ok || !compiledAtom.atom) {
            return null;
        }
        parts.push(token.name ? `(${compiledAtom.atom})` : `(?:${compiledAtom.atom})`);
    }

    const compiled = compileSafeRegex(parts.join(''), {
        flags: 'id',
        anchorFullMatch: true,
        strictWildcards: false
    });
    if (!compiled.ok || !compiled.regex) {
        return null;
    }
    return {
        regex: compiled.regex,
        unboundedWildcardCount: compiled.unboundedWildcardCount,
        requiredLiterals: compiled.requiredLiterals
    };
}

/**
 * Pure computation of parameter inlay hints for a single Gherkin step line.
 */
export function computeStepInlayHints(
    lineText: string,
    lineNumber: number,
    stepTextStartCol: number,
    stepText: string,
    stepDef: StepDefinition,
    customTypes?: ReadonlyMap<string, CustomTypeDefinition>
): ComputedInlayHint[] {
    if (stepDef.evaluable === false || stepDef.matcherType === 'custom') {
        return [];
    }

    const effectivePattern = unescapePythonStringLiteral(stepDef.rawPattern, stepDef.isRawString ?? true);
    const params = extractStepParameters(effectivePattern, stepDef.matcherType);
    if (params.length === 0) {
        return [];
    }

    const compiled = buildCapturingRegexForParse(effectivePattern, stepDef.matcherType, {
        regexFlags: stepDef.regexFlags,
        customTypes
    });
    if (!compiled) {
        return [];
    }

    const execResult = safeRegexExec(compiled.regex, stepText, {
        requiredLiterals: compiled.requiredLiterals,
        unboundedWildcardCount: compiled.unboundedWildcardCount,
        caseInsensitive: compiled.regex.ignoreCase
    });
    const match = execResult.value as (RegExpExecArray & {
        indices?: Array<[number, number] | undefined> & { groups?: Record<string, [number, number] | undefined> };
    }) | null;
    if (!execResult.matched || !match || !match.indices) {
        return [];
    }

    const hints: ComputedInlayHint[] = [];
    for (let idx = 0; idx < params.length; idx++) {
        const param = params[idx];
        const groupRange = stepDef.matcherType === 're'
            ? match.indices.groups?.[param.name]
            : match.indices[idx + 1];
        if (!groupRange) continue;
        const [startOffset, endOffset] = groupRange;
        if (startOffset === endOffset) continue;

        const capturedValue = stepText.slice(startOffset, endOffset).trim();
        // Skip Scenario Outline `<placeholder>` values since they are already self-descriptive
        if (/^<[^<>]+>$/.test(capturedValue)) {
            continue;
        }

        const label = param.typeHint ? `${param.name} (${param.typeHint}):` : `${param.name}:`;
        const tooltip = `Python parameter \`${param.name}\`${param.typeHint ? ` (type specifier \`${param.typeHint}\`)` : ''} from \`${stepDef.functionName || 'step_impl'}\``;

        // Guard against out-of-bounds line offsets
        const charPos = stepTextStartCol + startOffset;
        if (charPos >= 0 && charPos <= lineText.length) {
            hints.push({
                line: lineNumber,
                character: charPos,
                label,
                tooltip
            });
        }
    }

    return hints;
}

/**
 * Provides subtle inline parameter name hints for Gherkin steps matched to Python Behave definitions.
 */
export class GherkinInlayHintsProvider implements vscode.InlayHintsProvider {
    private symbolCache: SymbolCache;

    constructor(symbolCache: SymbolCache) {
        this.symbolCache = symbolCache;
    }

    public async provideInlayHints(
        document: vscode.TextDocument,
        range: vscode.Range,
        token: vscode.CancellationToken
    ): Promise<vscode.InlayHint[]> {
        const enabled = vscode.workspace
            .getConfiguration('gherkinPowerTools', document.uri)
            .get<boolean>('inlayHints.enabled', true);

        if (!enabled || this.symbolCache.state !== 'ready') {
            return [];
        }

        const dialect = dialectService.getDialect(document);
        const stepRegex = dialectService.getStepRegex(dialect);
        const hints: vscode.InlayHint[] = [];

        const startLine = Math.max(0, range.start.line);
        const endLine = Math.min(document.lineCount - 1, range.end.line);

        for (let lineNum = startLine; lineNum <= endLine; lineNum++) {
            if (token.isCancellationRequested) {
                return hints;
            }

            const lineText = document.lineAt(lineNum).text;
            const match = lineText.match(stepRegex);
            if (!match || !match[2]) continue;

            const stepText = match[2].trim();
            if (!stepText) continue;

            const semanticType = dialectService.resolveDocumentLineSemanticType(document, lineNum);
            const defs = await this.symbolCache.getStepDefinitions(stepText, semanticType, document.uri);
            // Only show hints for unambiguously resolved step definitions
            if (defs.length !== 1) continue;

            const stepTextStartCol = lineText.indexOf(stepText);
            if (stepTextStartCol === -1) continue;

            const customTypes = typeof this.symbolCache.getCustomTypes === 'function'
                ? this.symbolCache.getCustomTypes()
                : undefined;
            const computed = computeStepInlayHints(lineText, lineNum, stepTextStartCol, stepText, defs[0], customTypes);
            for (const c of computed) {
                const hint = new vscode.InlayHint(
                    new vscode.Position(c.line, c.character),
                    c.label,
                    vscode.InlayHintKind.Parameter
                );
                hint.paddingRight = true;
                hint.tooltip = new vscode.MarkdownString(c.tooltip);
                hints.push(hint);
            }
        }

        return hints;
    }
}
