import * as vscode from 'vscode';
import { SymbolCache, findScenarioForLine, resolveOutlineStepWithMatcher } from './cache';
import { dialectService } from './dialect';
import { EnvironmentIndexService } from './environmentIndex';

export class GherkinDefinitionProvider implements vscode.DefinitionProvider {
    private cache: SymbolCache;
    private environmentIndex?: EnvironmentIndexService;

    constructor(cache: SymbolCache, environmentIndex?: EnvironmentIndexService) {
        this.cache = cache;
        this.environmentIndex = environmentIndex;
    }

    public async provideDefinition(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken
    ): Promise<vscode.Location | vscode.Location[] | null> {

        // Support Go to Definition on `@tag` -> Behave `environment.py` hooks / `@fixture`
        if (this.environmentIndex) {
            const tagRange = document.getWordRangeAtPosition(position, /@[^\s@]+/);
            if (tagRange) {
                const tagName = document.getText(tagRange);
                const envSymbols = await this.environmentIndex.getSymbolsForTag(tagName, document.uri);
                if (!token.isCancellationRequested && envSymbols.length > 0) {
                    return envSymbols.map(sym => new vscode.Location(sym.uri, new vscode.Position(sym.line, 0)));
                }
            }
        }

        const lineText = document.lineAt(position.line).text.trim();
        const dialect = dialectService.getDialect(document);
        
        // Extract the step text by removing the keyword
        const match = lineText.match(dialectService.getStepRegex(dialect));
        
        if (!match) {
            return null; // Not a valid step
        }

        const stepText = match[2].trim();

        if (token.isCancellationRequested) {
            return null;
        }

        const semanticType = dialectService.resolveDocumentLineSemanticType(document, position.line);
        const scenario = stepText.includes('<') ? await findScenarioForLine(document, position.line) : undefined;
        if (token.isCancellationRequested) {
            return null;
        }
        const resolution = await resolveOutlineStepWithMatcher(
            stepText,
            semanticType,
            (rendered, sem) => this.cache.getStepDefinitions(rendered, sem, document.uri),
            scenario
        );
        const matches = resolution.uniqueDefinitions;
        
        if (token.isCancellationRequested || matches.length === 0) {
            return null;
        }

        return matches.map(def => new vscode.Location(def.uri, def.decoratorRange));
    }
}
