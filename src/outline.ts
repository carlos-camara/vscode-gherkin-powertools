import * as vscode from 'vscode';
import { astRepository } from './ast';
import type { Scenario, Background } from '@cucumber/messages';
import { dialectService } from './dialect';
import { codePointColumnToUtf16 } from './utils/sourceNavigation';

/**
 * Provides a Document Symbol tree (Outline) for Gherkin feature files.
 * Uses the official @cucumber/gherkin AST for 100% accuracy.
 */
export class GherkinDocumentSymbolProvider implements vscode.DocumentSymbolProvider {

    public async provideDocumentSymbols(
        document: vscode.TextDocument,
        _token: vscode.CancellationToken
    ): Promise<vscode.DocumentSymbol[]> {
        const { document: gherkinDocument } = await astRepository.getAST(document);

        if (!gherkinDocument || !gherkinDocument.feature) {
            return [];
        }

        const symbols: vscode.DocumentSymbol[] = [];
        const text = document.getText();
        const feature = gherkinDocument.feature;
        const dialect = dialectService.getDialect(document);

        const featureSymbol = this.createSymbol(
            feature.keyword + ': ' + feature.name,
            feature.description || '',
            vscode.SymbolKind.Class,
            this.getRange(feature.location, document, text),
            this.getRange(feature.location, document, text, true)
        );

        if (feature.children) {
            for (const child of feature.children) {
                if (child.rule) {
                    const ruleSymbol = this.createSymbol(
                        child.rule.keyword + ': ' + child.rule.name,
                        child.rule.description || '',
                        vscode.SymbolKind.Namespace,
                        this.getRange(child.rule.location, document, text),
                        this.getRange(child.rule.location, document, text, true)
                    );
                    
                    if (child.rule.children) {
                        for (const ruleChild of child.rule.children) {
                            if (ruleChild.background) {
                                ruleSymbol.children.push(this.buildScenarioSymbol(ruleChild.background, document, text, dialect));
                            } else if (ruleChild.scenario) {
                                ruleSymbol.children.push(this.buildScenarioSymbol(ruleChild.scenario, document, text, dialect));
                            }
                        }
                    }
                    featureSymbol.children.push(ruleSymbol);
                } else if (child.background) {
                    featureSymbol.children.push(this.buildScenarioSymbol(child.background, document, text, dialect));
                } else if (child.scenario) {
                    featureSymbol.children.push(this.buildScenarioSymbol(child.scenario, document, text, dialect));
                }
            }
        }

        symbols.push(featureSymbol);
        return symbols;
    }

    private buildScenarioSymbol(node: Scenario | Background, document: vscode.TextDocument, text: string, dialect: any): vscode.DocumentSymbol {
        const symbol = this.createSymbol(
            (node.keyword || 'Background') + ': ' + (node.name || ''),
            node.description || '',
            vscode.SymbolKind.Module,
            this.getRange(node.location, document, text),
            this.getRange(node.location, document, text, true)
        );

        if (node.steps) {
            let currentContext: 'given' | 'when' | 'then' | 'step' = 'step';
            for (const step of node.steps) {
                const kw = step.keyword.trim();
                currentContext = dialectService.resolveKeywordSemanticType(kw, dialect, currentContext);
                
                let kind = vscode.SymbolKind.String;
                if (currentContext === 'given') kind = vscode.SymbolKind.Event;
                else if (currentContext === 'when') kind = vscode.SymbolKind.Method;
                else if (currentContext === 'then') kind = vscode.SymbolKind.Constant;

                const stepSymbol = this.createSymbol(
                    step.keyword + step.text,
                    '',
                    kind,
                    this.getRange(step.location, document, text),
                    this.getRange(step.location, document, text, true)
                );
                symbol.children.push(stepSymbol);
            }
        }

        return symbol;
    }

    private createSymbol(name: string, detail: string, kind: vscode.SymbolKind, range: vscode.Range, selectionRange: vscode.Range): vscode.DocumentSymbol {
        return new vscode.DocumentSymbol(name.trim() || 'Unnamed', detail.trim(), kind, range, selectionRange);
    }

    private getRange(location: { line: number; column?: number }, document: vscode.TextDocument, _text: string, isSelection: boolean = false): vscode.Range {
        const maxLine = Math.max(0, document.lineCount - 1);
        const line = Math.min(Math.max(0, location.line - 1), maxLine);
        const lineText = document.lineCount > 0 ? document.lineAt(line).text : '';
        const lineLength = lineText.length;
        const col = location.column ? codePointColumnToUtf16(lineText, location.column) : 0;

        if (isSelection) {
            return new vscode.Range(line, col, line, lineLength);
        }
        return new vscode.Range(line, 0, line, lineLength);
    }
}
