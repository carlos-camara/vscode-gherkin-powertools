import * as vscode from 'vscode';
import { SymbolCache, StepDefinition, extractStepParameters, compileBehavePatternToRegex } from './cache';
import { dialectService } from './dialect';

export interface ComputedInlayHint {
    line: number;
    character: number;
    label: string;
    tooltip: string;
}

/**
 * Compiles a Behave `parse`/`cfparse` pattern into a capturing RegExp with `d` (hasIndices)
 * or incremental segment matching so exact character offsets of each argument can be located.
 */
function buildCapturingRegexForParse(rawPattern: string, matcherType: 'parse' | 'cfparse' | 're'): RegExp | null {
    if (matcherType === 're') {
        try {
            // Convert Python named capture groups `(?P<name>...)` to JS named groups `(?<name>...)`
            // so preceding unnamed capturing groups never shift parameter indices.
            const source = rawPattern.replace(/\(\?P<([^>]+)>/g, '(?<$1>');
            return new RegExp('^' + source + '$', 'id');
        } catch {
            return null;
        }
    }

    try {
        // Wrap each placeholder's compiled atom in a capturing group
        const parts: string[] = [];
        const tokenRegex = /\{[^}]+\}/g;
        let lastIdx = 0;
        let match: RegExpExecArray | null;

        while ((match = tokenRegex.exec(rawPattern)) !== null) {
            const literal = rawPattern.slice(lastIdx, match.index);
            if (literal) {
                parts.push(literal.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&'));
            }
            const compiledAtom = compileBehavePatternToRegex(match[0], matcherType);
            parts.push(`(${compiledAtom})`);
            lastIdx = match.index + match[0].length;
        }

        const tail = rawPattern.slice(lastIdx);
        if (tail) {
            parts.push(tail.replace(/[-\/\\^$*+?.()|[\]{}]/g, '\\$&'));
        }

        return new RegExp('^' + parts.join('') + '$', 'id');
    } catch {
        return null;
    }
}

/**
 * Pure computation of parameter inlay hints for a single Gherkin step line.
 */
export function computeStepInlayHints(
    lineText: string,
    lineNumber: number,
    stepTextStartCol: number,
    stepText: string,
    stepDef: StepDefinition
): ComputedInlayHint[] {
    const params = extractStepParameters(stepDef.rawPattern, stepDef.matcherType);
    if (params.length === 0) {
        return [];
    }

    const capturingRegex = buildCapturingRegexForParse(stepDef.rawPattern, stepDef.matcherType);
    if (!capturingRegex) {
        return [];
    }

    const match = capturingRegex.exec(stepText) as (RegExpExecArray & {
        indices?: Array<[number, number] | undefined> & { groups?: Record<string, [number, number] | undefined> };
    }) | null;
    if (!match || !match.indices) {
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
            const defs = await this.symbolCache.getStepDefinitions(stepText, semanticType);
            // Only show hints for unambiguously resolved step definitions
            if (defs.length !== 1) continue;

            const stepTextStartCol = lineText.indexOf(stepText);
            if (stepTextStartCol === -1) continue;

            const computed = computeStepInlayHints(lineText, lineNum, stepTextStartCol, stepText, defs[0]);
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
