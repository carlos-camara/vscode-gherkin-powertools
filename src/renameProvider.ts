import * as vscode from 'vscode';
import type { Step } from '@cucumber/messages';
import { StepRefactoringService, resolveDialectStepTextSpan } from './refactoring';
import { WorkspaceGraph } from './graph';
import { extractStepParameters, StepMatcherType } from './cache';
import { astRepository } from './ast';
import { ResourceIdentity } from './utils/resourceIdentity';
import { dialectService } from './dialect';
import { parsePythonDecorators } from './tokenizer';
import { isPythonResourceUri } from './utils/sourceNavigation';

function findAstStepAtOneBasedLine(gherkinDocument: any, oneBasedLine: number): Step | undefined {
    const feature = gherkinDocument?.feature;
    if (!feature || !Array.isArray(feature.children)) {
        return undefined;
    }
    const scanSteps = (steps: readonly Step[] | undefined): Step | undefined => {
        if (!steps) return undefined;
        return steps.find(s => s.location?.line === oneBasedLine);
    };
    for (const child of feature.children) {
        if (child.background) {
            const found = scanSteps(child.background.steps);
            if (found) return found;
        }
        if (child.scenario) {
            const found = scanSteps(child.scenario.steps);
            if (found) return found;
        }
        if (child.rule && Array.isArray(child.rule.children)) {
            for (const ruleChild of child.rule.children) {
                if (ruleChild.background) {
                    const found = scanSteps(ruleChild.background.steps);
                    if (found) return found;
                }
                if (ruleChild.scenario) {
                    const found = scanSteps(ruleChild.scenario.steps);
                    if (found) return found;
                }
            }
        }
    }
    return undefined;
}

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
            if (stepNode?.resolutionStatus === 'ambiguous') {
                throw new Error('Cannot rename an ambiguous step that matches multiple step definitions.');
            }
            if (stepNode?.resolutionStatus === 'unsupported') {
                throw new Error('Cannot rename a step backed by an unsupported or dynamic matcher.');
            }
            if (stepNode && stepNode.definitionId) {
                const defNode = this.graph.currentGeneration.getAllStepDefNodes().find(n => n.id === stepNode.definitionId);
                if (defNode?.evaluable === false) {
                    throw new Error('Cannot rename a step backed by an unsupported or dynamic matcher.');
                }

                // Prefer live AST step metadata when document text is available so DocStrings/comments
                // are never mistaken for steps and dialect keywords (multi-word, elided, continuation) are exact.
                let astStep: Step | undefined;
                if (typeof document.getText === 'function') {
                    const parsed = await astRepository.getAST(document);
                    if (parsed.document?.feature) {
                        astStep = findAstStepAtOneBasedLine(parsed.document, position.line + 1);
                        if (!astStep) {
                            throw new Error('You cannot rename this element. Only steps and step definitions can be renamed.');
                        }
                    }
                }

                const lineText = document.lineAt(position.line).text;
                const dialect = dialectService.getDialect(document);
                const span = resolveDialectStepTextSpan(
                    lineText,
                    dialect,
                    astStep?.text ?? stepNode.text,
                    astStep?.keyword ?? stepNode.keyword
                );
                if (span) {
                    isValid = true;
                    const defMatcherType = (defNode?.matcherType ?? 'parse') as StepMatcherType;
                    const defParams = defNode?.pattern
                        ? extractStepParameters(defNode.pattern, defMatcherType)
                        : [];
                    // For parameterized or Scenario Outline steps, pre-fill the definition pattern so
                    // renaming from a .feature file preserves `{param}` syntax instead of overwriting it.
                    placeholder = defNode?.pattern && defParams.length > 0 ? defNode.pattern : span.text;
                    range = new vscode.Range(position.line, span.startCol, position.line, span.endCol);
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
        if (_token?.isCancellationRequested || !vscode.workspace.isTrusted) {
            return undefined;
        }
        return this.refactoringService.renameStep(document, position, newName);
    }
}
