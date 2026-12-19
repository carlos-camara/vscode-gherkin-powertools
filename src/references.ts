import * as vscode from 'vscode';
import { WorkspaceGraph } from './graph';
import { SymbolCache, StepDefinition, findScenarioForLine, resolveOutlineStepWithMatcher } from './cache';
import { dialectService } from './dialect';
import { ResourceIdentity } from './utils/resourceIdentity';
import { toZeroBasedUsageLine } from './utils/sourceNavigation';
import { createWorkspaceScopePredicate } from './utils/workspaceScope';

export class GherkinReferenceProvider implements vscode.ReferenceProvider {
    private workspaceGraph: WorkspaceGraph;
    private symbolCache: SymbolCache;

    constructor(workspaceGraph: WorkspaceGraph, symbolCache: SymbolCache) {
        this.workspaceGraph = workspaceGraph;
        this.symbolCache = symbolCache;
    }

    public async provideReferences(
        document: vscode.TextDocument,
        position: vscode.Position,
        context: vscode.ReferenceContext,
        token: vscode.CancellationToken
    ): Promise<vscode.Location[] | null> {

        const isPython = document.languageId === 'python';
        
        let matchingDefIds: string[] = [];
        let matchingDefinitions: StepDefinition[] = [];

        if (isPython) {
            // Check if cursor is on a step definition decorator or function
            const uriStr = ResourceIdentity.getCanonicalUriString(document.uri);
            const allDefs = await this.symbolCache.getAllStepDefinitions();
            const fileDefs = allDefs.filter(d => ResourceIdentity.getCanonicalUriString(d.uri) === uriStr);

            for (const def of fileDefs) {
                if (
                    def.decoratorRange.contains(position) || 
                    (def.functionRange && def.functionRange.contains(position))
                ) {
                    matchingDefinitions.push(def);
                    // Match the ID format used in WorkspaceGraph
                    matchingDefIds.push(`${uriStr}:${def.decoratorRange.start.line}`);
                }
            }
        } else {
            // Feature file step
            const lineText = document.lineAt(position.line).text.trim();
            const dialect = dialectService.getDialect(document);
            
            const match = lineText.match(dialectService.getStepRegex(dialect));
            if (!match) {
                return null;
            }

            const stepText = match[2].trim();
            const semanticType = dialectService.resolveDocumentLineSemanticType(document, position.line);
            const scenario = stepText.includes('<') ? await findScenarioForLine(document, position.line) : undefined;
            if (token.isCancellationRequested) {
                return null;
            }

            const resolution = await resolveOutlineStepWithMatcher(
                stepText,
                semanticType,
                (rendered, sem) => this.symbolCache.getStepDefinitions(rendered, sem, document.uri),
                scenario
            );
            const defs = [...resolution.uniqueDefinitions];
            matchingDefinitions = defs;
            
            for (const def of defs) {
                const defUriStr = ResourceIdentity.getCanonicalUriString(def.uri);
                matchingDefIds.push(`${defUriStr}:${def.decoratorRange.start.line}`);
            }
        }

        if (token.isCancellationRequested || matchingDefIds.length === 0) {
            return null;
        }

        const locations: vscode.Location[] = [];
        const seenLocations = new Set<string>();

        const addLocation = (uri: vscode.Uri, range: vscode.Range) => {
            const canonicalUri = ResourceIdentity.getCanonicalUriString(uri);
            const locKey = `${canonicalUri}:${range.start.line}:${range.start.character}:${range.end.line}:${range.end.character}`;
            if (!seenLocations.has(locKey)) {
                seenLocations.add(locKey);
                locations.push(new vscode.Location(uri, range));
            }
        };

        // If includeDeclaration is true, include the exact full Step Definition decorator ranges
        if (context.includeDeclaration) {
            for (const def of matchingDefinitions) {
                addLocation(def.uri, def.decoratorRange);
            }
        }

        // Add all same-workspace usages of the matched definitions with exact UTF-16 step ranges
        const isAllowed = createWorkspaceScopePredicate(document.uri);
        for (const defId of matchingDefIds) {
            const usages = this.workspaceGraph.currentGeneration.getUsages(defId);
            for (const usage of usages) {
                const usageUri = vscode.Uri.parse(usage.uri);
                if (isAllowed && !isAllowed(usageUri)) {
                    continue;
                }
                const lineIndex = toZeroBasedUsageLine(usage);
                const startCol = typeof usage.column === 'number' && usage.column >= 0 ? usage.column : 0;
                const endCol = typeof usage.endColumn === 'number' && usage.endColumn >= startCol ? usage.endColumn : startCol;
                addLocation(
                    usageUri,
                    new vscode.Range(lineIndex, startCol, lineIndex, endCol)
                );
            }
        }

        return locations;
    }
}
