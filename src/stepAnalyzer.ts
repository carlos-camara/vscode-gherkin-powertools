import * as vscode from 'vscode';
import { WorkspaceGraph, StepNode, StepDefNode } from './graph';
import { ResourceIdentity } from './utils/resourceIdentity';
import { resolveWorkspaceRootForUri } from './utils/workspaceScope';
import { SymbolCache } from './cache';

interface UnusedStep {
    stepDef: StepDefNode;
}

interface DuplicatedStep {
    pattern: string;
    matcherType: string;
    semanticType?: 'given' | 'when' | 'then' | 'step';
    stepDefs: StepDefNode[];
}

interface AmbiguousStep {
    step: StepNode;
    matchingDefs: StepDefNode[];
}

export interface StepAnalysisResult {
    totalStepDefs: number;
    unusedSteps: UnusedStep[];
    duplicatedSteps: DuplicatedStep[];
    ambiguousSteps: AmbiguousStep[];
}

export class StepAnalyzer {
    constructor(private graph: WorkspaceGraph, private symbolCache: SymbolCache) {}

    public async analyze(): Promise<StepAnalysisResult> {
        const stepDefs = this.graph.currentGeneration.getAllStepDefNodes();
        const steps = this.graph.currentGeneration.getAllStepNodes();

        // 1. Unused steps (never claim non-evaluable/unsupported definitions are unused)
        const unusedSteps = stepDefs
            .filter(d => d.evaluable !== false && d.usages.length === 0)
            .map(d => ({ stepDef: d }));

        // 2. Duplicated steps (scoped per workspace root; skip non-evaluable/dynamic definitions)
        const groupedByScope = new Map<string, Map<string, Map<string, Map<string, StepDefNode[]>>>>();

        for (const def of stepDefs) {
            if (def.evaluable === false) {
                continue;
            }
            const defUri = vscode.Uri.parse(def.uri);
            const rootUri = resolveWorkspaceRootForUri(defUri);
            const scopeKey = rootUri ? ResourceIdentity.getCanonicalUriString(rootUri) : '__global__';
            const matcherType = def.matcherType;
            const pattern = def.pattern;
            const semanticType = def.semanticType || '';

            if (!groupedByScope.has(scopeKey)) groupedByScope.set(scopeKey, new Map());
            const groupedByMatcher = groupedByScope.get(scopeKey)!;

            if (!groupedByMatcher.has(matcherType)) groupedByMatcher.set(matcherType, new Map());
            const byPattern = groupedByMatcher.get(matcherType)!;

            if (!byPattern.has(pattern)) byPattern.set(pattern, new Map());
            const bySemanticType = byPattern.get(pattern)!;

            if (!bySemanticType.has(semanticType)) bySemanticType.set(semanticType, []);
            bySemanticType.get(semanticType)!.push(def);
        }

        const duplicatedSteps: DuplicatedStep[] = [];
        for (const groupedByMatcher of groupedByScope.values()) {
            for (const [matcherType, byPattern] of groupedByMatcher.entries()) {
                for (const [pattern, bySemanticType] of byPattern.entries()) {
                    for (const [semanticType, defs] of bySemanticType.entries()) {
                        if (defs.length > 1) {
                            duplicatedSteps.push({
                                matcherType,
                                pattern,
                                semanticType: semanticType ? (semanticType as 'given' | 'when' | 'then' | 'step') : undefined,
                                stepDefs: defs
                            });
                        }
                    }
                }
            }
        }

        // 3. Ambiguous steps (scoped to each step's workspace root to prevent multi-root false positives)
        const ambiguousSteps: AmbiguousStep[] = [];
        for (const step of steps) {
            if (!step.text) {
                continue;
            }
            const stepUri = step.uri ? vscode.Uri.parse(step.uri) : undefined;
            const candidateTexts =
                step.outlineCombinations && step.outlineCombinations.length > 0
                    ? step.outlineCombinations
                          .filter(c => c.missingPlaceholders.length === 0)
                          .map(c => c.renderedText)
                    : [step.resolvedText || step.text];

            const matchedDefMap = new Map<string, StepDefNode>();
            let hasAmbiguousCombination = false;
            for (const candidateText of candidateTexts) {
                const matches = await this.symbolCache.getStepDefinitions(candidateText, step.semanticType, stepUri);
                if (matches.length > 1) {
                    hasAmbiguousCombination = true;
                    for (const m of matches) {
                        const canonUri = ResourceIdentity.getCanonicalUriString(m.uri.toString());
                        const defNode = stepDefs.find(
                            n => ResourceIdentity.getCanonicalUriString(n.uri) === canonUri && n.line === m.decoratorRange.start.line
                        );
                        if (defNode) {
                            matchedDefMap.set(defNode.id, defNode);
                        }
                    }
                }
            }
            if (hasAmbiguousCombination && matchedDefMap.size > 1) {
                ambiguousSteps.push({ step, matchingDefs: Array.from(matchedDefMap.values()) });
            }
        }



        return {
            totalStepDefs: stepDefs.length,
            unusedSteps,
            duplicatedSteps,
            ambiguousSteps
        };
    }

}
