import * as vscode from 'vscode';
import { SymbolCache } from './cache';
import { EnvironmentIndexService, EnvironmentSymbol } from './environmentIndex';
import { ResourceIdentity } from './utils/resourceIdentity';
import { isLineInsideDocString, isPythonResourceUri } from './utils/sourceNavigation';
import { resolveFeatureStepAtPosition } from './utils/providerStepResolution';
import { PytestBddEditorIntelligenceService } from './frameworks/pytestBddEditorService';

export class GherkinDefinitionProvider implements vscode.DefinitionProvider {
    private cache: SymbolCache;
    private environmentIndex?: EnvironmentIndexService;
    private pytestBddEditor?: PytestBddEditorIntelligenceService;

    constructor(
        cache: SymbolCache,
        environmentIndex?: EnvironmentIndexService,
        pytestBddEditor?: PytestBddEditorIntelligenceService
    ) {
        this.cache = cache;
        this.environmentIndex = environmentIndex;
        this.pytestBddEditor = pytestBddEditor;
    }

    public async provideDefinition(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken
    ): Promise<vscode.Location | vscode.Location[] | null> {
        if (token?.isCancellationRequested) {
            return null;
        }

        const isPython = document.languageId === 'python' || isPythonResourceUri(document.uri);
        if (isPython) {
            if (!this.pytestBddEditor) {
                return null;
            }
            const routing = await this.pytestBddEditor.resolveRoutingForUri(document.uri, token);
            if (token?.isCancellationRequested || routing.decision !== 'pytest-bdd') {
                return null;
            }
            return this.pytestBddEditor.providePythonDefinition(document, position, routing.snapshot, token);
        }

        if (isLineInsideDocString(document, position.line)) {
            return null;
        }

        const routing = this.pytestBddEditor
            ? await this.pytestBddEditor.resolveRoutingForUri(document.uri, token)
            : undefined;
        if (token?.isCancellationRequested) {
            return null;
        }
        if (routing?.decision === 'ambiguous') {
            return null;
        }

        // Support Go to Definition on `@tag` -> Behave `environment.py` hooks / `@fixture`
        // Only consult Behave's environment index for Behave-owned features so pytest-bdd
        // features never jump into an unrelated Behave `environment.py`.
        if (this.environmentIndex && routing?.decision !== 'pytest-bdd') {
            const tagRange = document.getWordRangeAtPosition(position, /@[^\s@]+/);
            if (tagRange) {
                const tagName = document.getText(tagRange);
                let envSymbols: EnvironmentSymbol[] = [];
                try {
                    envSymbols = await this.environmentIndex.getSymbolsForTag(tagName, document.uri);
                } catch {
                    envSymbols = [];
                }
                if (token?.isCancellationRequested) {
                    return null;
                }
                if (envSymbols.length > 0) {
                    const seen = new Set<string>();
                    const sorted = [...envSymbols].sort((a, b) => {
                        const uriA = ResourceIdentity.getCanonicalUriString(a.uri);
                        const uriB = ResourceIdentity.getCanonicalUriString(b.uri);
                        if (uriA !== uriB) return uriA < uriB ? -1 : 1;
                        return a.line - b.line;
                    });
                    const locations: vscode.Location[] = [];
                    for (const sym of sorted) {
                        const key = `${ResourceIdentity.getCanonicalUriString(sym.uri)}:${sym.line}`;
                        if (!seen.has(key)) {
                            seen.add(key);
                            locations.push(new vscode.Location(sym.uri, new vscode.Position(sym.line, 0)));
                        }
                    }
                    return locations;
                }
            }
        }

        if (routing?.decision === 'pytest-bdd' && this.pytestBddEditor) {
            return this.pytestBddEditor.provideDefinition(document, position, routing.snapshot, token);
        }

        const resolved = await resolveFeatureStepAtPosition(document, position, this.cache, token);
        if (!resolved || token?.isCancellationRequested || resolved.uniqueDefinitions.length === 0) {
            return null;
        }

        return resolved.uniqueDefinitions.map(def => new vscode.Location(def.uri, def.decoratorRange));
    }
}
