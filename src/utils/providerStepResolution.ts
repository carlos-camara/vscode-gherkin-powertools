import * as vscode from 'vscode';
import {
    SymbolCache,
    StepDefinition,
    OutlineStepResolution,
    compareStepDefinitions,
    findScenarioForLine,
    resolveOutlineStepWithMatcher
} from '../cache';
import { dialectService } from '../dialect';
import { ResourceIdentity } from './resourceIdentity';
import { isLineInsideDocString } from './sourceNavigation';

export type ProviderSemanticStepType = 'given' | 'when' | 'then' | 'step';

export interface ResolvedFeatureStepContext {
    readonly stepText: string;
    readonly semanticType: ProviderSemanticStepType;
    readonly stepRange: vscode.Range;
    readonly resolution: OutlineStepResolution<StepDefinition>;
    readonly uniqueDefinitions: readonly StepDefinition[];
}

/**
 * Deduplicates and deterministically orders step definition candidates using canonical
 * URI identity and full decorator ranges so Hover, Definition, and Reference providers
 * always agree on candidate identity and presentation order.
 */
export function normalizeStepDefinitionCandidates(defs: readonly StepDefinition[]): StepDefinition[] {
    const seen = new Set<string>();
    const unique: StepDefinition[] = [];
    for (const def of defs) {
        if (!def || !def.uri) {
            continue;
        }
        const canonicalUri = ResourceIdentity.getCanonicalUriString(def.uri);
        const startLine = def.decoratorRange?.start?.line ?? 0;
        const startCol = def.decoratorRange?.start?.character ?? 0;
        const endLine = def.decoratorRange?.end?.line ?? startLine;
        const endCol = def.decoratorRange?.end?.character ?? startCol;
        const key = `${canonicalUri}:${startLine}:${startCol}-${endLine}:${endCol}`;
        if (!seen.has(key)) {
            seen.add(key);
            unique.push(def);
        }
    }
    unique.sort(compareStepDefinitions);
    return unique;
}

/**
 * Shared dialect-aware step matching and Scenario Outline resolution for Hover,
 * Go to Definition, and Find All References providers.
 * Respects DocString boundaries, cooperative cancellation, workspace scoping, and
 * degrades cleanly when caches/indexes are missing or throw.
 */
export async function resolveFeatureStepAtPosition(
    document: vscode.TextDocument,
    position: vscode.Position,
    symbolCache: SymbolCache | undefined,
    token?: vscode.CancellationToken
): Promise<ResolvedFeatureStepContext | undefined> {
    if (!symbolCache || token?.isCancellationRequested) {
        return undefined;
    }
    if (position.line < 0 || (typeof document.lineCount === 'number' && position.line >= document.lineCount)) {
        return undefined;
    }
    if (isLineInsideDocString(document, position.line)) {
        return undefined;
    }

    const rawLine = document.lineAt(position.line).text;
    const dialect = dialectService.getDialect(document);
    const match = rawLine.match(dialectService.getStepRegex(dialect));
    if (!match) {
        return undefined;
    }

    const stepText = match[2].trim();
    if (!stepText) {
        return undefined;
    }

    const kwIdx = rawLine.indexOf(match[1]);
    const searchFrom = kwIdx >= 0 ? kwIdx + match[1].length : 0;
    const textIdx = rawLine.indexOf(stepText, searchFrom);
    const stepRange = textIdx >= 0
        ? new vscode.Range(position.line, textIdx, position.line, textIdx + stepText.length)
        : new vscode.Range(position.line, 0, position.line, rawLine.length);

    if (token?.isCancellationRequested) {
        return undefined;
    }

    const semanticType = dialectService.resolveDocumentLineSemanticType(document, position.line);
    let scenario: any = undefined;
    if (stepText.includes('<')) {
        try {
            scenario = await findScenarioForLine(document, position.line);
        } catch {
            scenario = undefined;
        }
    }
    if (token?.isCancellationRequested) {
        return undefined;
    }

    let resolution: OutlineStepResolution<StepDefinition>;
    try {
        resolution = await resolveOutlineStepWithMatcher(
            stepText,
            semanticType,
            (rendered, sem) => symbolCache.getStepDefinitions(rendered, sem, document.uri),
            scenario
        );
    } catch {
        return undefined;
    }

    if (token?.isCancellationRequested) {
        return undefined;
    }

    const uniqueDefinitions = normalizeStepDefinitionCandidates(resolution.uniqueDefinitions);
    return {
        stepText,
        semanticType,
        stepRange,
        resolution,
        uniqueDefinitions
    };
}

/**
 * Formats a truthful Python decorator preview snippet for Hover Markdown,
 * preserving raw string prefixes and choosing safe single- or triple-quote delimiters
 * for multiline patterns.
 */
export function formatDecoratorPreview(stepDef: StepDefinition): string {
    const raw = stepDef.rawPattern || '';
    const prefix = stepDef.isRawString ? 'r' : '';
    let quote: string;
    if (raw.includes('\n')) {
        quote = raw.includes('"""') ? "'''" : '"""';
    } else if (raw.includes("'") && !raw.includes('"')) {
        quote = '"';
    } else {
        quote = "'";
    }
    return `@${stepDef.type}(${prefix}${quote}${raw}${quote})\ndef ${stepDef.functionName || 'step_impl'}(context, ...):`;
}
