import * as vscode from 'vscode';
import { WorkspaceGraph } from './graph';
import { SymbolCache, StepDefinition } from './cache';
import { ResourceIdentity } from './utils/resourceIdentity';
import {
    isPythonResourceUri,
    toZeroBasedUsageLine
} from './utils/sourceNavigation';
import { createWorkspaceScopePredicate } from './utils/workspaceScope';
import {
    normalizeStepDefinitionCandidates,
    resolveFeatureStepAtPosition
} from './utils/providerStepResolution';
import { PytestBddEditorIntelligenceService } from './frameworks/pytestBddEditorService';

export class GherkinReferenceProvider implements vscode.ReferenceProvider {
    private workspaceGraph: WorkspaceGraph;
    private symbolCache: SymbolCache;
    private pytestBddEditor?: PytestBddEditorIntelligenceService;

    constructor(
        workspaceGraph: WorkspaceGraph,
        symbolCache: SymbolCache,
        pytestBddEditor?: PytestBddEditorIntelligenceService
    ) {
        this.workspaceGraph = workspaceGraph;
        this.symbolCache = symbolCache;
        this.pytestBddEditor = pytestBddEditor;
    }

    public async provideReferences(
        document: vscode.TextDocument,
        position: vscode.Position,
        context: vscode.ReferenceContext,
        token: vscode.CancellationToken
    ): Promise<vscode.Location[] | null> {
        if (token?.isCancellationRequested) {
            return null;
        }

        if (this.pytestBddEditor) {
            const routing = await this.pytestBddEditor.resolveRoutingForUri(document.uri, token);
            if (token?.isCancellationRequested) {
                return null;
            }
            if (routing.decision === 'pytest-bdd') {
                return this.pytestBddEditor.provideReferences(document, position, context, routing.snapshot, token);
            }
            if (routing.decision === 'ambiguous') {
                return null;
            }
        }

        const isPython = document.languageId === 'python' || isPythonResourceUri(document.uri);
        let matchingDefinitions: StepDefinition[] = [];

        if (isPython) {
            // Check if cursor is on a step definition decorator or function
            const uriStr = ResourceIdentity.getCanonicalUriString(document.uri);
            let allDefs: StepDefinition[] = [];
            try {
                allDefs = await this.symbolCache.getAllStepDefinitions(undefined, document.uri, token);
            } catch {
                return null;
            }
            if (token?.isCancellationRequested) {
                return null;
            }
            const fileDefs = allDefs.filter(d => ResourceIdentity.getCanonicalUriString(d.uri) === uriStr);
            const matched: StepDefinition[] = [];
            for (const def of fileDefs) {
                if (
                    def.decoratorRange.contains(position) ||
                    (def.functionRange && def.functionRange.contains(position))
                ) {
                    matched.push(def);
                }
            }
            matchingDefinitions = normalizeStepDefinitionCandidates(matched);
        } else {
            // Feature file step via shared dialect-aware resolver
            const resolved = await resolveFeatureStepAtPosition(document, position, this.symbolCache, token);
            if (!resolved || token?.isCancellationRequested) {
                return null;
            }
            matchingDefinitions = [...resolved.uniqueDefinitions];
        }

        if (token?.isCancellationRequested || matchingDefinitions.length === 0) {
            return null;
        }

        const matchingDefIds = matchingDefinitions.map(def => {
            const defUriStr = ResourceIdentity.getCanonicalUriString(def.uri);
            return `${defUriStr}:${def.decoratorRange.start.line}`;
        });

        // Initialize WorkspaceGraph lazily if it exists and has not been initialized yet
        if (
            this.workspaceGraph &&
            typeof this.workspaceGraph.initialize === 'function' &&
            !(this.workspaceGraph as unknown as { isInitialized?: boolean }).isInitialized
        ) {
            try {
                await this.workspaceGraph.initialize(token);
            } catch {
                // Degrade gracefully when graph index cannot be built
            }
        }
        if (token?.isCancellationRequested) {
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
        const generation = this.workspaceGraph?.currentGeneration;
        if (generation && typeof generation.getUsages === 'function') {
            const isAllowed = createWorkspaceScopePredicate(document.uri);
            const collectedUsages: Array<{ uri: vscode.Uri; canonicalUri: string; range: vscode.Range }> = [];
            for (const defId of matchingDefIds) {
                if (token?.isCancellationRequested) {
                    return null;
                }
                const usages = generation.getUsages(defId);
                for (const usage of usages) {
                    const usageUri = vscode.Uri.parse(usage.uri);
                    if (isAllowed && !isAllowed(usageUri)) {
                        continue;
                    }
                    const lineIndex = toZeroBasedUsageLine(usage);
                    const startCol = typeof usage.column === 'number' && usage.column >= 0 ? usage.column : 0;
                    const endCol = typeof usage.endColumn === 'number' && usage.endColumn >= startCol ? usage.endColumn : startCol;
                    collectedUsages.push({
                        uri: usageUri,
                        canonicalUri: ResourceIdentity.getCanonicalUriString(usageUri),
                        range: new vscode.Range(lineIndex, startCol, lineIndex, endCol)
                    });
                }
            }
            collectedUsages.sort((a, b) =>
                (a.canonicalUri < b.canonicalUri ? -1 : a.canonicalUri > b.canonicalUri ? 1 : 0) ||
                (a.range.start.line - b.range.start.line) ||
                (a.range.start.character - b.range.start.character)
            );
            for (const item of collectedUsages) {
                addLocation(item.uri, item.range);
            }
        }

        if (token?.isCancellationRequested) {
            return null;
        }

        return locations;
    }
}
