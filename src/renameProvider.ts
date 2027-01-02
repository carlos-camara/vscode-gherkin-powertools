import * as vscode from 'vscode';
import type { Step } from '@cucumber/messages';
import {
    StepRefactoringService,
    resolveDialectStepTextSpan,
    resolvePythonPatternAtPosition
} from './refactoring';
import { WorkspaceGraph } from './graph';
import { extractStepParameters, StepMatcherType } from './cache';
import { unescapePythonStringLiteral } from './stepMatcher';
import { astRepository } from './ast';
import { ResourceIdentity } from './utils/resourceIdentity';
import { dialectService } from './dialect';
import { isPythonResourceUri } from './utils/sourceNavigation';
import { PytestBddEditorIntelligenceService } from './frameworks/pytestBddEditorService';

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
    private readonly pytestBddEditor?: PytestBddEditorIntelligenceService;

    constructor(
        refactoringService: StepRefactoringService,
        graph: WorkspaceGraph,
        pytestBddEditor?: PytestBddEditorIntelligenceService
    ) {
        this.refactoringService = refactoringService;
        this.graph = graph;
        this.pytestBddEditor = pytestBddEditor;
    }

    public async prepareRename(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken): Promise<vscode.Range | { range: vscode.Range; placeholder: string } | undefined> {
        if (token?.isCancellationRequested || document.isClosed) {
            return undefined;
        }
        const initialVersion = document.version;
        const isStale = (): boolean =>
            Boolean(token?.isCancellationRequested) ||
            Boolean(document.isClosed) ||
            (initialVersion !== undefined && document.version !== initialVersion);

        if (!vscode.workspace.isTrusted) {
            throw new Error('Renaming steps modifies Python code and requires Workspace Trust.');
        }

        if (this.pytestBddEditor) {
            const routing = await this.pytestBddEditor.resolveRoutingForUri(document.uri, token);
            if (isStale()) {
                return undefined;
            }
            if (routing.decision === 'ambiguous') {
                throw new Error(
                    `Cannot safely rename steps while BDD framework ownership is ambiguous (${routing.candidateFrameworkIds.join(' vs ')}). ${routing.remediation}`
                );
            }
            if (routing.decision === 'pytest-bdd') {
                return this.pytestBddEditor.prepareRename(document, position, routing.snapshot, token);
            }
        }

        await this.graph.initialize(token);
        if (isStale()) {
            return undefined;
        }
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
                    if (isStale()) {
                        return undefined;
                    }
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
                    const effectiveDefPattern = defNode?.pattern
                        ? unescapePythonStringLiteral(defNode.pattern, defNode.isRawString ?? true)
                        : '';
                    const defParams = effectiveDefPattern
                        ? extractStepParameters(effectiveDefPattern, defMatcherType)
                        : [];
                    // For parameterized or Scenario Outline steps, pre-fill the definition pattern so
                    // renaming from a .feature file preserves `{param}` syntax instead of overwriting it.
                    placeholder = effectiveDefPattern && defParams.length > 0 ? effectiveDefPattern : span.text;
                    range = new vscode.Range(position.line, span.startCol, position.line, span.endCol);
                }
            }
        } else if (isPythonResourceUri(document.uri)) {
            const fileDefs = this.graph.currentGeneration
                .getAllStepDefNodes()
                .filter(n => n.uri === uriStr);

            if (typeof document.getText === 'function') {
                const resolved = resolvePythonPatternAtPosition(document.getText(), position);
                if (resolved.kind === 'unsupported') {
                    throw new Error('Cannot rename a step backed by an unsupported or dynamic matcher.');
                }
                if (resolved.kind === 'valid') {
                    const defNode = fileDefs.find(n => n.line === resolved.decorator.startLine);
                    if (defNode) {
                        if (defNode.evaluable === false) {
                            throw new Error('Cannot rename a step backed by an unsupported or dynamic matcher.');
                        }
                        isValid = true;
                        placeholder = resolved.logicalPattern;
                        range = resolved.patternRange;
                    }
                }
            } else {
                // Fallback when a synthetic/mock document omits source text
                const defNode = fileDefs.find(n => n.line === position.line);
                if (defNode) {
                    if (defNode.evaluable === false) {
                        throw new Error('Cannot rename a step backed by an unsupported or dynamic matcher.');
                    }
                    isValid = true;
                    placeholder = unescapePythonStringLiteral(defNode.pattern, defNode.isRawString ?? true);
                    range = document.lineAt(position.line).range;
                }
            }
        }

        if (isStale()) {
            return undefined;
        }

        if (!isValid) {
            throw new Error('You cannot rename this element. Only steps and step definitions can be renamed.');
        }

        return range ? { range, placeholder } : undefined;
    }

    public async provideRenameEdits(document: vscode.TextDocument, position: vscode.Position, newName: string, token: vscode.CancellationToken): Promise<vscode.WorkspaceEdit | undefined> {
        if (token?.isCancellationRequested || !vscode.workspace.isTrusted || document.isClosed) {
            return undefined;
        }
        const initialVersion = document.version;
        if (this.pytestBddEditor) {
            const routing = await this.pytestBddEditor.resolveRoutingForUri(document.uri, token);
            if (token?.isCancellationRequested || document.isClosed || document.version !== initialVersion) {
                return undefined;
            }
            if (routing.decision === 'ambiguous') {
                vscode.window.showWarningMessage(
                    `Cannot safely rename steps while BDD framework ownership is ambiguous (${routing.candidateFrameworkIds.join(' vs ')}). ${routing.remediation}`
                );
                return undefined;
            }
            if (routing.decision === 'pytest-bdd') {
                return this.pytestBddEditor.provideRenameEdits(
                    document,
                    position,
                    newName,
                    routing.snapshot,
                    token
                );
            }
        }
        if (token?.isCancellationRequested || document.isClosed || document.version !== initialVersion) {
            return undefined;
        }
        return this.refactoringService.renameStep(document, position, newName, token);
    }
}
