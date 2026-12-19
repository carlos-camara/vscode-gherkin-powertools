import * as vscode from 'vscode';
import { StepRefactoringService } from './refactoring';
import { WorkspaceGraph } from './graph';
import { ResourceIdentity } from './utils/resourceIdentity';
import { dialectService } from './dialect';
import { parsePythonDecorators } from './tokenizer';
import { isPythonResourceUri } from './utils/sourceNavigation';

export class GherkinRenameProvider implements vscode.RenameProvider {
    private refactoringService: StepRefactoringService;
    private graph: WorkspaceGraph;

    constructor(refactoringService: StepRefactoringService, graph: WorkspaceGraph) {
        this.refactoringService = refactoringService;
        this.graph = graph;
    }

    public async prepareRename(document: vscode.TextDocument, position: vscode.Position, _token: vscode.CancellationToken): Promise<vscode.Range | { range: vscode.Range; placeholder: string } | undefined> {
        if (!vscode.workspace.isTrusted) {
            throw new Error('Renaming steps modifies Python code and requires Workspace Trust.');
        }
        await this.graph.initialize();
        const uriStr = ResourceIdentity.getCanonicalUriString(document.uri);
        const lowerPath = (document.uri.path || document.uri.fsPath || '').toLowerCase();

        let isValid = false;
        let placeholder = '';
        let range: vscode.Range | undefined;

        if (lowerPath.endsWith('.feature')) {
            const stepId = `${uriStr}:${position.line + 1}`;
            const stepNode = this.graph.currentGeneration.getAllStepNodes().find(n => n.id === stepId);
            if (stepNode && stepNode.definitionId) {
                isValid = true;
                const lineText = document.lineAt(position.line).text;
                const dialect = dialectService.getDialect(document);
                const match = lineText.match(dialectService.getStepRegex(dialect));
                if (match) {
                    const rawStepText = match[2];
                    const leadingWsMatch = lineText.match(/^\s*/);
                    const leadingWsLen = leadingWsMatch ? leadingWsMatch[0].length : 0;
                    const startIdx = leadingWsLen + match[1].length;
                    placeholder = rawStepText;
                    range = new vscode.Range(position.line, startIdx, position.line, startIdx + rawStepText.length);
                }
            }
        } else if (isPythonResourceUri(document.uri)) {
            const fileDefs = this.graph.currentGeneration
                .getAllStepDefNodes()
                .filter(n => n.uri === uriStr);
            const decorators = typeof document.getText === 'function'
                ? parsePythonDecorators(document.getText())
                : [];

            // 1. Exact multiline or single-line decorator span containing the cursor
            const spanningDec = decorators.find(
                d => position.line >= d.startLine && position.line <= d.endLine
            );
            if (spanningDec) {
                const defNode = fileDefs.find(n => n.line === spanningDec.startLine);
                if (defNode) {
                    isValid = true;
                    placeholder = defNode.pattern;
                    const startCol = position.line === spanningDec.startLine
                        ? Math.min(spanningDec.startCol, position.character)
                        : spanningDec.startCol;
                    const endCol = position.line === spanningDec.endLine
                        ? Math.max(spanningDec.endCol, position.character)
                        : spanningDec.endCol;
                    range = new vscode.Range(spanningDec.startLine, startCol, spanningDec.endLine, endCol);
                }
            }

            // 2. Cursor on the Python `def ...` line directly following a decorator block
            if (!isValid) {
                const lineText = document.lineAt(position.line).text;
                if (/^\s*(?:async\s+)?def\s+/.test(lineText)) {
                    const preceding = decorators
                        .filter(d => d.endLine < position.line)
                        .sort((a, b) => b.endLine - a.endLine)[0];
                    if (preceding) {
                        let onlyDecoratorHeaderBetween = true;
                        for (let l = preceding.endLine + 1; l < position.line; l++) {
                            const trimmed = document.lineAt(l).text.trim();
                            if (trimmed.length === 0 || trimmed.startsWith('#') || trimmed.startsWith('@')) {
                                continue;
                            }
                            onlyDecoratorHeaderBetween = false;
                            break;
                        }
                        if (onlyDecoratorHeaderBetween) {
                            const defNode = fileDefs.find(n => n.line === preceding.startLine);
                            if (defNode) {
                                isValid = true;
                                placeholder = defNode.pattern;
                                range = document.lineAt(position.line).range;
                            }
                        }
                    }
                }
            }

            // 3. Fallback when a synthetic/mock document omits decorator source text
            if (!isValid && decorators.length === 0) {
                const defNode = fileDefs.find(n => n.line === position.line);
                if (defNode) {
                    isValid = true;
                    placeholder = defNode.pattern;
                    range = document.lineAt(position.line).range;
                }
            }
        }

        if (!isValid) {
            throw new Error('You cannot rename this element. Only steps and step definitions can be renamed.');
        }

        return range ? { range, placeholder } : undefined;
    }

    public async provideRenameEdits(document: vscode.TextDocument, position: vscode.Position, newName: string, _token: vscode.CancellationToken): Promise<vscode.WorkspaceEdit | undefined> {
        return this.refactoringService.renameStep(document, position, newName);
    }
}
