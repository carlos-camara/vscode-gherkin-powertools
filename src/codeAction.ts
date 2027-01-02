import * as vscode from 'vscode';

import { SymbolCache } from './cache';
import { dialectService } from './dialect';
import { discoveryService } from './discovery';
import { diagnosticRegistry, antiPatternRegistry, RULES_REGISTRY, RuleDiagnostic } from './rules';
import { detectActiveStepMatcher } from './tokenizer';
import { SourceLocationPresenter } from './utils/sourceLocationPresenter';
import { createWorkspaceScopePredicate } from './utils/workspaceScope';
import { requireWorkspaceTrust } from './utils/workspaceTrust';
import {
    OutlineExampleRowInput,
    OutlineStepAnalysis,
    UnsupportedEmptyOutlineRow,
    analyzeOutlineStepForGeneration,
    buildGeneratedStepDefinition,
    extractGeneratedStepParameters,
    extractOutlineExampleRowsFromFeatureText,
    generateStepFunctionName,
    hasExistingStepDefinition,
    normalizePythonStepKeyword,
    PYTHON_RESERVED_KEYWORDS,
    resolveUniquePythonFunctionName,
    sanitizePythonParameterName,
    serializeToPythonRegexLiteral,
    serializeToPythonString
} from './utils/stepDefinitionGenerator';

import {
    buildConvertScenarioToOutlineEdit,
    escapeGherkinTableCell,
    extractStepLiterals
} from './utils/scenarioToOutline';
import { buildExtractCommonStepsToBackgroundEdit } from './utils/extractToBackground';
import { buildTableRefactoringActions } from './utils/tableRefactorings';
import {
    PytestBddEditorIntelligenceService,
    buildPytestBddQuickFixStub
} from './frameworks/pytestBddEditorService';
import { planPytestBddStepGeneration } from './frameworks/pytestBddRefactoring';

export {
    buildConvertScenarioToOutlineEdit,
    buildExtractCommonStepsToBackgroundEdit,
    buildTableRefactoringActions,
    escapeGherkinTableCell,
    extractStepLiterals,
    OutlineExampleRowInput,
    OutlineStepAnalysis,
    UnsupportedEmptyOutlineRow,
    analyzeOutlineStepForGeneration,
    buildGeneratedStepDefinition,
    extractGeneratedStepParameters,
    extractOutlineExampleRowsFromFeatureText,
    generateStepFunctionName,
    hasExistingStepDefinition,
    normalizePythonStepKeyword,
    PYTHON_RESERVED_KEYWORDS,
    resolveUniquePythonFunctionName,
    sanitizePythonParameterName,
    serializeToPythonRegexLiteral,
    serializeToPythonString
};

export class GherkinCodeActionProvider implements vscode.CodeActionProvider {
    public static readonly providedCodeActionKinds = [
        vscode.CodeActionKind.QuickFix,
        vscode.CodeActionKind.RefactorExtract,
        vscode.CodeActionKind.RefactorRewrite,
        vscode.CodeActionKind.SourceFixAll
    ];

    private readonly symbolCache?: SymbolCache;
    private readonly pytestBddEditor?: PytestBddEditorIntelligenceService;

    constructor(symbolCache?: SymbolCache, pytestBddEditor?: PytestBddEditorIntelligenceService) {
        this.symbolCache = symbolCache;
        this.pytestBddEditor = pytestBddEditor;
    }

    public provideCodeActions(document: vscode.TextDocument, _range: vscode.Range | vscode.Selection, _context: vscode.CodeActionContext, _token: vscode.CancellationToken): vscode.CodeAction[] {
        if (_token?.isCancellationRequested || document.isClosed) {
            return [];
        }
        const initialVersion = document.version;
        const isCancelledOrStale = (): boolean =>
            Boolean(_token?.isCancellationRequested) ||
            Boolean(document.isClosed) ||
            (initialVersion !== undefined && document.version !== initialVersion);
        const actions: vscode.CodeAction[] = [];

        // 1. Handle rich diagnostics from Linter (has actionPayload)
        const allRichDiagnostics = [
            ...(diagnosticRegistry.get(document.uri.toString()) || []),
            ...(antiPatternRegistry.get(document.uri.toString()) || [])
        ];

        // Fix All
        if (_context.only && _context.only.contains(vscode.CodeActionKind.SourceFixAll)) {
            const fixAllEdit = generateSafeFixAllEdit(document, allRichDiagnostics, _token);
            if (!isCancelledOrStale() && fixAllEdit && fixAllEdit.size > 0) {
                const action = new vscode.CodeAction("Fix All Safe Gherkin Issues", vscode.CodeActionKind.SourceFixAll);
                action.edit = fixAllEdit;
                action.isPreferred = true;
                actions.push(action);
            }
            return isCancelledOrStale() ? [] : actions;
        }

        const relevantRichDiagnostics = allRichDiagnostics.filter(d =>
            d.range.start.line <= _range.end.line && d.range.end.line >= _range.start.line
        );
        let addedBatchUndefinedFix = false;

        for (const diagnostic of relevantRichDiagnostics) {
            if (isCancelledOrStale()) {
                return [];
            }
            // Prevent applying Code Actions for stale diagnostics where line ranges or text may have shifted.
            if (diagnostic.documentVersion !== document.version) {
                continue;
            }

            if (diagnostic.ruleId === 'missing-colon') {
                const replacement = diagnostic.actionPayload?.replacementText || '';
                if (replacement && isValidRangeInDocument(document, diagnostic.range) && getRangeText(document, diagnostic.range) !== replacement) {
                    const action = new vscode.CodeAction("Insert missing ':'", vscode.CodeActionKind.QuickFix);
                    action.edit = new vscode.WorkspaceEdit();
                    action.edit.replace(document.uri, diagnostic.range, replacement);
                    action.diagnostics = [diagnostic];
                    action.isPreferred = true;
                    actions.push(action);
                }
            } else if (diagnostic.ruleId === 'invalid-keyword') {
                const replacement = diagnostic.actionPayload?.replacementText || '';
                if (replacement && isValidRangeInDocument(document, diagnostic.range) && getRangeText(document, diagnostic.range) !== replacement) {
                    const action = new vscode.CodeAction(`Replace with '${replacement}'`, vscode.CodeActionKind.QuickFix);
                    action.edit = new vscode.WorkspaceEdit();
                    action.edit.replace(document.uri, diagnostic.range, replacement);
                    action.diagnostics = [diagnostic];
                    action.isPreferred = true;
                    actions.push(action);
                }
            } else if (diagnostic.ruleId === 'scenario-with-examples') {
                const outlineKeyword =
                    diagnostic.actionPayload?.replacementText ||
                    dialectService.getPrimaryBlockKeyword(dialectService.getDialect(document), 'scenarioOutline');
                if (outlineKeyword && isValidRangeInDocument(document, diagnostic.range) && getRangeText(document, diagnostic.range) !== outlineKeyword) {
                    const action = new vscode.CodeAction(`Convert to '${outlineKeyword}'`, vscode.CodeActionKind.QuickFix);
                    action.edit = new vscode.WorkspaceEdit();
                    action.edit.replace(document.uri, diagnostic.range, outlineKeyword);
                    action.diagnostics = [diagnostic];
                    action.isPreferred = true;
                    actions.push(action);
                }
            } else if (diagnostic.ruleId === 'missing-example-column') {
                const colName = diagnostic.actionPayload?.columnName;
                const tables = diagnostic.actionPayload?.exampleTables || [];
                if (colName && tables.length > 0) {
                    const action = new vscode.CodeAction(`Add '<${colName}>' column to Examples`, vscode.CodeActionKind.QuickFix);
                    action.edit = new vscode.WorkspaceEdit();
                    const editedLines = new Set<number>();

                    for (const table of tables) {
                        if (table.headerLine >= 0 && table.headerLine < document.lineCount && !editedLines.has(table.headerLine)) {
                            const { content: headerContent } = splitTrailingTableComment(document.lineAt(table.headerLine).text);
                            const headerPipes = findUnescapedPipes(headerContent);
                            const lastPipe = headerPipes.length > 0 ? headerPipes[headerPipes.length - 1] : -1;
                            if (lastPipe !== -1) {
                                action.edit.insert(document.uri, new vscode.Position(table.headerLine, lastPipe + 1), ` ${colName} |`);
                                editedLines.add(table.headerLine);
                            }
                        }

                        for (const bodyLine of table.bodyLines) {
                            if (bodyLine >= 0 && bodyLine < document.lineCount && !editedLines.has(bodyLine)) {
                                const { content: rowContent } = splitTrailingTableComment(document.lineAt(bodyLine).text);
                                const rowPipes = findUnescapedPipes(rowContent);
                                const lastPipe = rowPipes.length > 0 ? rowPipes[rowPipes.length - 1] : -1;
                                if (lastPipe !== -1) {
                                    action.edit.insert(document.uri, new vscode.Position(bodyLine, lastPipe + 1), '  |');
                                    editedLines.add(bodyLine);
                                }
                            }
                        }
                    }

                    if (editedLines.size > 0) {
                        action.diagnostics = [diagnostic];
                        action.isPreferred = true;
                        actions.push(action);
                    }
                }
            } else if (diagnostic.ruleId === 'unused-example-column') {
                const colName = diagnostic.actionPayload?.columnName;
                const colIndex = diagnostic.actionPayload?.columnIndex;
                const totalColumns = diagnostic.actionPayload?.totalColumns || 0;
                const tables = diagnostic.actionPayload?.exampleTables || [];
                if (colName && colIndex !== undefined && colIndex >= 0 && totalColumns > 1 && tables.length > 0) {
                    const action = new vscode.CodeAction(`Remove unused column '${colName}'`, vscode.CodeActionKind.QuickFix);
                    action.edit = new vscode.WorkspaceEdit();
                    const editedLines = new Set<number>();
                    let editCount = 0;

                    for (const table of tables) {
                        const rowLines = [table.headerLine, ...table.bodyLines];
                        for (const rowLine of rowLines) {
                            if (rowLine < 0 || rowLine >= document.lineCount || editedLines.has(rowLine)) {
                                continue;
                            }
                            const rowText = document.lineAt(rowLine).text;
                            const pipes = findUnescapedPipes(rowText);
                            if (colIndex + 1 < pipes.length) {
                                const deleteRange = new vscode.Range(rowLine, pipes[colIndex], rowLine, pipes[colIndex + 1]);
                                action.edit.delete(document.uri, deleteRange);
                                editedLines.add(rowLine);
                                editCount++;
                            }
                        }
                    }

                    if (editCount > 0) {
                        action.diagnostics = [diagnostic];
                        actions.push(action);
                    }
                }
            } else if (diagnostic.ruleId === 'table-inconsistency') {
                const lineIndex = diagnostic.range.start.line;
                if (lineIndex < 0 || lineIndex >= document.lineCount) {
                    continue;
                }

                // When every expected cell is already present and only the closing '|' is missing,
                // emit a minimal, semantics-preserving closing-pipe Quick Fix.
                const closingPipeFix = computeSafeMissingClosingPipeEdit(document, lineIndex);
                if (closingPipeFix && isValidRangeInDocument(document, closingPipeFix.range)) {
                    const action = new vscode.CodeAction("Insert missing closing '|'", vscode.CodeActionKind.QuickFix);
                    action.edit = new vscode.WorkspaceEdit();
                    action.edit.replace(document.uri, closingPipeFix.range, closingPipeFix.replacement);
                    action.diagnostics = [diagnostic];
                    action.isPreferred = true;
                    actions.push(action);
                    continue;
                }

                const line = document.lineAt(lineIndex);
                const lineText = line.text;
                const fullLineRange = line.range ?? new vscode.Range(lineIndex, 0, lineIndex, lineText.length);

                // Find the header row to determine expected cell count (skipping intervening `#` comments)
                let headerLineIndex = lineIndex;
                let scanLine = lineIndex;
                while (scanLine > 0) {
                    const prevLineText = document.lineAt(scanLine - 1).text.trim();
                    if (prevLineText.startsWith('|')) {
                        headerLineIndex = scanLine - 1;
                        scanLine--;
                    } else if (prevLineText.startsWith('#')) {
                        scanLine--;
                    } else {
                        break;
                    }
                }

                if (headerLineIndex !== lineIndex) {
                    const headerText = document.lineAt(headerLineIndex).text;
                    const expectedPipes = findUnescapedPipes(headerText);
                    const { content: rowContent, trailingComment } = splitTrailingTableComment(lineText);
                    const currentPipes = findUnescapedPipes(rowContent);

                    if (expectedPipes.length >= 2 && currentPipes.length > expectedPipes.length) {
                        // Extra columns: truncate at the Nth unescaped pipe and preserve any trailing inline # comment
                        const truncateIndex = currentPipes[expectedPipes.length - 1];
                        const action = new vscode.CodeAction("Remove extra cells", vscode.CodeActionKind.QuickFix);
                        action.edit = new vscode.WorkspaceEdit();
                        const fixedText = rowContent.substring(0, truncateIndex + 1) + trailingComment;
                        action.edit.replace(document.uri, fullLineRange, fixedText);
                        action.diagnostics = [diagnostic];
                        action.isPreferred = true;
                        actions.push(action);
                    } else if (expectedPipes.length >= 2 && currentPipes.length < expectedPipes.length) {
                        // Missing columns: count only unescaped pipes and preserve any trailing inline # comment
                        const action = new vscode.CodeAction("Add missing cells", vscode.CodeActionKind.QuickFix);
                        action.edit = new vscode.WorkspaceEdit();

                        const missingPipes = expectedPipes.length - currentPipes.length;
                        let fixedContent = rowContent.trimEnd();

                        if (!fixedContent.endsWith('|') || (currentPipes.length > 0 && currentPipes[currentPipes.length - 1] !== fixedContent.length - 1)) {
                            fixedContent += ' |';
                            for (let i = 0; i < missingPipes - 1; i++) {
                                fixedContent += '   |';
                            }
                        } else {
                            for (let i = 0; i < missingPipes; i++) {
                                fixedContent += '   |';
                            }
                        }

                        action.edit.replace(document.uri, fullLineRange, fixedContent + trailingComment);
                        action.diagnostics = [diagnostic];
                        action.isPreferred = true;
                        actions.push(action);
                    }
                }
            } else if (diagnostic.ruleId === 'undefined-step') {
                const suggestedTypes: Array<'given' | 'when' | 'then'> = Array.isArray(diagnostic.actionPayload?.suggestedStepTypes)
                    ? diagnostic.actionPayload.suggestedStepTypes
                    : [];
                const rawStepKeyword: string = diagnostic.actionPayload?.stepKeyword || '';
                const lineIndex = diagnostic.range.start.line;
                if (lineIndex < 0 || lineIndex >= document.lineCount) {
                    continue;
                }

                if (suggestedTypes.length > 0) {
                    const dialect = dialectService.getDialect(document);
                    const line = document.lineAt(lineIndex);
                    const firstNonWs = line.text.search(/\S/);
                    let kwRange: vscode.Range | undefined;
                    if (firstNonWs !== -1 && rawStepKeyword && line.text.startsWith(rawStepKeyword, firstNonWs)) {
                        kwRange = new vscode.Range(lineIndex, firstNonWs, lineIndex, firstNonWs + rawStepKeyword.length);
                    } else if (firstNonWs !== -1) {
                        const kwMatch = line.text.slice(firstNonWs).match(/^(\S+)/);
                        if (kwMatch) {
                            kwRange = new vscode.Range(lineIndex, firstNonWs, lineIndex, firstNonWs + kwMatch[1].length);
                        }
                    }

                    if (kwRange && isValidRangeInDocument(document, kwRange)) {
                        suggestedTypes.forEach((targetType, idx) => {
                            const targetKeyword = dialectService.getPrimaryKeyword(dialect, targetType);
                            const changeAction = new vscode.CodeAction(
                                `Change keyword to '${targetKeyword}'`,
                                vscode.CodeActionKind.QuickFix
                            );
                            changeAction.edit = new vscode.WorkspaceEdit();
                            changeAction.edit.replace(document.uri, kwRange!, targetKeyword);
                            changeAction.diagnostics = [diagnostic];
                            if (idx === 0) {
                                changeAction.isPreferred = true;
                            }
                            actions.push(changeAction);
                        });
                    }
                }

                const pyKeyword =
                    diagnostic.actionPayload?.effectiveKeyword ||
                    dialectService.resolveDocumentLineSemanticType(document, lineIndex);

                // Extract step text securely without parsing the human-readable message
                const stepText = diagnostic.actionPayload?.stepText || '';

                if (diagnostic.actionPayload?.framework === 'pytest-bdd') {
                    const targetCanonical: string | undefined = diagnostic.actionPayload?.targetModuleUri;
                    const targetRel: string = diagnostic.actionPayload?.targetModuleRelativePath || 'test module';
                    const targetUri = targetCanonical
                        ? (this.pytestBddEditor?.resolveModuleUriFromCanonical(targetCanonical) ??
                              vscode.Uri.parse(targetCanonical))
                        : undefined;
                    if (targetUri && targetCanonical) {
                        const action = new vscode.CodeAction(
                            `Create pytest-bdd step definition in '${targetRel}'`,
                            vscode.CodeActionKind.QuickFix
                        );
                        let skipDuplicateAction = false;
                        if (!vscode.workspace.isTrusted) {
                            // Never attach cross-file Python WorkspaceEdits in Restricted Mode
                            action.disabled = { reason: 'Workspace Trust is required to modify Python code' };
                        } else if (this.pytestBddEditor) {
                            const singleBuilt = this.pytestBddEditor.buildStepGenerationWorkspaceEdit({
                                steps: [{ stepText, semanticType: pyKeyword }],
                                targetModuleCanonicalUri: targetCanonical,
                                targetModuleRelativePath: targetRel
                            });
                            if (singleBuilt?.edit) {
                                action.edit = singleBuilt.edit;
                            } else {
                                // Do not fall back to inserting duplicate/top-of-file stubs when the
                                // planner rejected a duplicate or no safe edit could be constructed.
                                skipDuplicateAction = true;
                            }
                        } else {
                            const openModDoc = vscode.workspace.textDocuments.find(
                                d => !d.isClosed && d.uri.toString() === targetUri.toString()
                            );
                            const existingSource = openModDoc ? openModDoc.getText() : '';
                            const fallbackPlan = planPytestBddStepGeneration({
                                steps: [{ stepText, semanticType: pyKeyword }],
                                targetModuleCanonicalUri: targetCanonical,
                                targetModuleRelativePath: targetRel,
                                targetModuleSource: existingSource
                            });
                            if (fallbackPlan.ok && fallbackPlan.edits.length > 0) {
                                const edit = new vscode.WorkspaceEdit();
                                for (const planned of fallbackPlan.edits) {
                                    edit.replace(
                                        targetUri,
                                        new vscode.Range(
                                            planned.range.startLine,
                                            planned.range.startCol,
                                            planned.range.endLine,
                                            planned.range.endCol
                                        ),
                                        planned.newText,
                                        {
                                            needsConfirmation: planned.needsConfirmation,
                                            label: planned.label
                                        }
                                    );
                                }
                                action.edit = edit;
                            } else if (fallbackPlan.skippedDuplicateCount > 0) {
                                skipDuplicateAction = true;
                            } else {
                                const stub = buildPytestBddQuickFixStub(stepText, pyKeyword, existingSource);
                                const edit = new vscode.WorkspaceEdit();
                                if (stub.importStatement) {
                                    edit.insert(targetUri, new vscode.Position(0, 0), stub.importStatement);
                                }
                                const insertLine = openModDoc ? openModDoc.lineCount : 999999;
                                edit.insert(targetUri, new vscode.Position(insertLine, 0), stub.insertText);
                                action.edit = edit;
                            }
                        }
                        if (!skipDuplicateAction) {
                            action.diagnostics = [diagnostic];
                            if (suggestedTypes.length === 0) {
                                action.isPreferred = true;
                            }
                            actions.push(action);
                        }

                        if (!addedBatchUndefinedFix) {
                            const batchDiagnostics = allRichDiagnostics.filter(
                                d =>
                                    d.ruleId === 'undefined-step' &&
                                    d.documentVersion === document.version &&
                                    d.actionPayload?.framework === 'pytest-bdd' &&
                                    d.actionPayload?.targetModuleUri === targetCanonical &&
                                    typeof d.actionPayload?.stepText === 'string' &&
                                    d.actionPayload.stepText.trim().length > 0
                            );
                            if (batchDiagnostics.length >= 2) {
                                if (!vscode.workspace.isTrusted) {
                                    const batchAction = new vscode.CodeAction(
                                        `Create all ${batchDiagnostics.length} missing pytest-bdd step definitions in '${targetRel}'`,
                                        vscode.CodeActionKind.QuickFix
                                    );
                                    batchAction.disabled = {
                                        reason: 'Workspace Trust is required to modify Python code'
                                    };
                                    batchAction.diagnostics = batchDiagnostics;
                                    actions.push(batchAction);
                                    addedBatchUndefinedFix = true;
                                } else {
                                    const batchSteps = batchDiagnostics.map(d => ({
                                        stepText: String(d.actionPayload?.stepText ?? ''),
                                        semanticType: (d.actionPayload?.effectiveKeyword ||
                                            dialectService.resolveDocumentLineSemanticType(
                                                document,
                                                d.range.start.line
                                            )) as 'given' | 'when' | 'then' | 'step'
                                    }));
                                    const batchBuilt = this.pytestBddEditor?.buildStepGenerationWorkspaceEdit({
                                        steps: batchSteps,
                                        targetModuleCanonicalUri: targetCanonical,
                                        targetModuleRelativePath: targetRel,
                                        needsConfirmation: true
                                    });
                                    if (batchBuilt && batchBuilt.plan.generatedStubs.length >= 2) {
                                        const batchAction = new vscode.CodeAction(
                                            `Create all ${batchBuilt.plan.generatedStubs.length} missing pytest-bdd step definitions in '${targetRel}'`,
                                            vscode.CodeActionKind.QuickFix
                                        );
                                        batchAction.edit = batchBuilt.edit;
                                        batchAction.diagnostics = batchDiagnostics;
                                        actions.push(batchAction);
                                        addedBatchUndefinedFix = true;
                                    }
                                }
                            }
                        }
                    }
                    continue;
                }

                const action = new vscode.CodeAction('Create empty step definition', vscode.CodeActionKind.QuickFix);

                action.command = {
                    command: 'gherkinPowerTools.createStepDefinition',
                    title: 'Create empty step definition',
                    arguments: [stepText, pyKeyword, document.uri]
                };
                if (!vscode.workspace.isTrusted) {
                    action.disabled = { reason: 'Workspace Trust is required to modify Python code' };
                }
                action.diagnostics = [diagnostic];
                if (suggestedTypes.length === 0) {
                    action.isPreferred = true;
                }
                actions.push(action);

                if (!addedBatchUndefinedFix) {
                    const allMissingSteps = collectUndefinedStepsForDocument(document, allRichDiagnostics);
                    if (allMissingSteps.length >= 2) {
                        const batchTitle = `Create all ${allMissingSteps.length} missing step definitions in this file`;
                        const batchAction = new vscode.CodeAction(batchTitle, vscode.CodeActionKind.QuickFix);
                        batchAction.command = {
                            command: 'gherkinPowerTools.createAllMissingStepDefinitions',
                            title: batchTitle,
                            arguments: [allMissingSteps, document.uri]
                        };
                        if (!vscode.workspace.isTrusted) {
                            batchAction.disabled = { reason: 'Workspace Trust is required to modify Python code' };
                        }
                        batchAction.diagnostics = [diagnostic];
                        actions.push(batchAction);
                        addedBatchUndefinedFix = true;
                    }
                }
            }
        }

        // 2. Handle ALL diagnostics in context (including AntiPatterns) for Suppression
        for (const diagnostic of _context.diagnostics) {
            const ruleId = typeof diagnostic.code === 'object' ? diagnostic.code.value : diagnostic.code;
            if (ruleId && typeof ruleId === 'string' && !['syntax-error', 'syntax-errors', 'missing-colon', 'invalid-keyword'].includes(ruleId)) {
                const richDiag = relevantRichDiagnostics.find(d => d.ruleId === ruleId);
                const scopeType = richDiag?.actionPayload?.scopeType ?? (richDiag?.actionPayload?.stepText ? 'step' : undefined);
                const scopeValue = richDiag?.actionPayload?.scopeValue ?? richDiag?.actionPayload?.stepText;

                let title = `Suppress '${ruleId}'`;
                if (scopeType === 'scenario') {
                    title += ` for this Scenario`;
                } else if (scopeType === 'feature') {
                    title += ` for this Feature`;
                } else if (scopeType === 'step') {
                    title += ` for this Step`;
                }

                // Also check if we already pushed a suppress action for this ruleId
                if (!actions.some(a => a.command?.command === 'gherkinPowerTools.suppressFinding' && a.command.arguments?.[0] === ruleId)) {
                    const suppressAction = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix);
                    suppressAction.command = {
                        command: 'gherkinPowerTools.suppressFinding',
                        title: 'Suppress finding',
                        arguments: [ruleId, document.uri.toString(), scopeType, scopeValue]
                    };
                    if (!vscode.workspace.isTrusted) {
                        suppressAction.disabled = { reason: 'Workspace Trust is required to modify workspace suppression files' };
                    }
                    suppressAction.diagnostics = [diagnostic];
                    actions.push(suppressAction);
                }
            }
        }

        const isFeatureDocument =
            document.languageId === 'feature' ||
            document.uri.toString().endsWith('.feature');

        // Add Refactoring actions if the user selects multiple valid lines in a feature file
        const wantsExtractRefactor =
            !_context.only ||
            _context.only.contains(vscode.CodeActionKind.RefactorExtract);

        if (wantsExtractRefactor && !_range.isEmpty && _range.start.line !== _range.end.line && isValidRangeInDocument(document, _range) && isFeatureDocument) {
            const extractAction = new vscode.CodeAction('Extract Steps to new definition', vscode.CodeActionKind.RefactorExtract);
            extractAction.command = {
                command: 'gherkinPowerTools.refactor.extractStep',
                title: 'Extract Step'
            };
            if (!vscode.workspace.isTrusted) {
                extractAction.disabled = { reason: 'Workspace Trust is required to modify Python code' };
            }
            actions.push(extractAction);
        }

        // Extract shared leading Given steps to Background (in-memory edit, safe in Restricted Mode)
        if (
            !isCancelledOrStale() &&
            wantsExtractRefactor &&
            isFeatureDocument &&
            isValidRangeInDocument(document, _range)
        ) {
            const bgExtraction = buildExtractCommonStepsToBackgroundEdit(document, _range);
            if (bgExtraction && !isCancelledOrStale()) {
                const bgAction = new vscode.CodeAction(
                    `Extract common steps to '${bgExtraction.backgroundKeyword}'`,
                    vscode.CodeActionKind.RefactorExtract
                );
                bgAction.edit = bgExtraction.edit;
                actions.push(bgAction);
            }
        }

        // Convert plain Scenario to Scenario Outline (in-memory edit, safe in Restricted Mode)
        const wantsRewriteRefactor =
            !_context.only ||
            _context.only.contains(vscode.CodeActionKind.RefactorRewrite);
        const alreadyHasScenarioWithExamplesFix = actions.some(
            a => a.kind === vscode.CodeActionKind.QuickFix &&
                a.diagnostics?.some(d => (d as RuleDiagnostic).ruleId === 'scenario-with-examples')
        );
        if (
            !isCancelledOrStale() &&
            wantsRewriteRefactor &&
            !alreadyHasScenarioWithExamplesFix &&
            isFeatureDocument &&
            isValidRangeInDocument(document, _range)
        ) {
            const conversion = buildConvertScenarioToOutlineEdit(document, _range, {
                symbolCache: this.symbolCache
            });
            if (conversion && !isCancelledOrStale()) {
                const convertAction = new vscode.CodeAction(
                    `Convert to '${conversion.outlineKeyword}'`,
                    vscode.CodeActionKind.RefactorRewrite
                );
                convertAction.edit = conversion.edit;
                actions.push(convertAction);
            }
        }

        // Table quick refactoring actions (Add/Delete column, Duplicate row, Sort rows; in-memory, safe in Restricted Mode)
        if (
            !isCancelledOrStale() &&
            wantsRewriteRefactor &&
            isFeatureDocument &&
            isValidRangeInDocument(document, _range)
        ) {
            const unusedColumnQuickFixIndices = new Set<number>();
            for (const existingAction of actions) {
                if (existingAction.kind !== vscode.CodeActionKind.QuickFix || !existingAction.diagnostics) {
                    continue;
                }
                for (const diag of existingAction.diagnostics) {
                    const richDiag = diag as RuleDiagnostic;
                    if (
                        richDiag.ruleId === 'unused-example-column' &&
                        typeof richDiag.actionPayload?.columnIndex === 'number'
                    ) {
                        unusedColumnQuickFixIndices.add(richDiag.actionPayload.columnIndex);
                    }
                }
            }
            const tableActions = buildTableRefactoringActions(document, _range, {
                skipDeleteColumnIndices: unusedColumnQuickFixIndices
            });
            for (const ta of tableActions) {
                if (isCancelledOrStale()) {
                    return [];
                }
                const tableAction = new vscode.CodeAction(ta.title, vscode.CodeActionKind.RefactorRewrite);
                tableAction.edit = ta.edit;
                actions.push(tableAction);
            }
        }

        return isCancelledOrStale() ? [] : actions;
    }
}

export interface ApplyFixAllResult {
    readonly status: 'applied' | 'no-edits' | 'stale-document' | 'cancelled' | 'rejected' | 'error';
    readonly editCount: number;
    readonly errorMessage?: string;
}

/**
 * Validates that a VS Code Range lies completely within the bounds of `document`.
 */
export function isValidRangeInDocument(document: vscode.TextDocument, range: vscode.Range | undefined): boolean {
    if (!range || document.lineCount <= 0) {
        return false;
    }
    const { start, end } = range;
    if (
        start.line < 0 ||
        end.line < 0 ||
        start.character < 0 ||
        end.character < 0 ||
        start.line >= document.lineCount ||
        end.line >= document.lineCount ||
        start.isAfter(end)
    ) {
        return false;
    }
    const startLineLen = document.lineAt(start.line).text.length;
    const endLineLen = document.lineAt(end.line).text.length;
    return start.character <= startLineLen && end.character <= endLineLen;
}

function getRangeText(document: vscode.TextDocument, range: vscode.Range): string {
    if (range.start.line === range.end.line) {
        return document.lineAt(range.start.line).text.slice(range.start.character, range.end.character);
    }
    const parts: string[] = [document.lineAt(range.start.line).text.slice(range.start.character)];
    for (let line = range.start.line + 1; line < range.end.line; line++) {
        parts.push(document.lineAt(line).text);
    }
    parts.push(document.lineAt(range.end.line).text.slice(0, range.end.character));
    return parts.join('\n');
}

function rangesOverlapOrTouch(a: vscode.Range, b: vscode.Range): boolean {
    return !a.end.isBefore(b.start) && !b.end.isBefore(a.start);
}

/**
 * Generates a WorkspaceEdit that fixes all safe, deterministic issues in the document.
 * Validates document bounds, deduplicates identical/no-op edits, and resolves overlapping conflicts deterministically.
 */
export function generateSafeFixAllEdit(
    document: vscode.TextDocument,
    diagnostics: readonly RuleDiagnostic[],
    token?: vscode.CancellationToken
): vscode.WorkspaceEdit | undefined {
    if (token?.isCancellationRequested || document.isClosed || document.lineCount <= 0) {
        return undefined;
    }
    const initialVersion = document.version;

    // 1. Filter for safe rules (plus conditionally-safe closing-pipe table fixes), current document version, and valid in-bounds ranges
    const safeDiagnostics = diagnostics.filter(d => {
        if (d.documentVersion !== document.version) return false;
        const ruleDef = RULES_REGISTRY[d.ruleId];
        if (!ruleDef) return false;
        if (ruleDef.safeFix !== true && d.ruleId !== 'table-inconsistency') return false;
        return isValidRangeInDocument(document, d.range);
    });

    if (token?.isCancellationRequested || safeDiagnostics.length === 0) {
        return undefined;
    }

    // 2. Deterministic bottom-to-top, right-to-left ordering for stable conflict resolution
    safeDiagnostics.sort((a, b) =>
        (b.range.start.line - a.range.start.line) ||
        (b.range.start.character - a.range.start.character) ||
        (b.range.end.line - a.range.end.line) ||
        (b.range.end.character - a.range.end.character) ||
        a.ruleId.localeCompare(b.ruleId)
    );

    const edit = new vscode.WorkspaceEdit();
    const acceptedRanges: vscode.Range[] = [];
    const seenEdits = new Set<string>();
    let appliedCount = 0;

    for (const diagnostic of safeDiagnostics) {
        if (
            token?.isCancellationRequested ||
            document.isClosed ||
            (initialVersion !== undefined && document.version !== initialVersion)
        ) {
            return undefined;
        }
        let targetRange = diagnostic.range;
        let replacement: string | undefined;

        if (diagnostic.ruleId === 'missing-colon') {
            replacement = diagnostic.actionPayload?.replacementText || undefined;
        } else if (diagnostic.ruleId === 'invalid-keyword') {
            replacement = diagnostic.actionPayload?.replacementText || undefined;
        } else if (diagnostic.ruleId === 'scenario-with-examples') {
            replacement =
                diagnostic.actionPayload?.replacementText ||
                dialectService.getPrimaryBlockKeyword(dialectService.getDialect(document), 'scenarioOutline');
        } else if (diagnostic.ruleId === 'table-inconsistency') {
            const closingPipeFix = computeSafeMissingClosingPipeEdit(document, diagnostic.range.start.line);
            if (closingPipeFix && isValidRangeInDocument(document, closingPipeFix.range)) {
                targetRange = closingPipeFix.range;
                replacement = closingPipeFix.replacement;
            }
        }

        if (!replacement) {
            continue;
        }

        // Skip no-op replacements that would not change document content
        if (getRangeText(document, targetRange) === replacement) {
            continue;
        }

        // Deduplicate identical (range, replacement) candidates
        const editKey = `${targetRange.start.line}:${targetRange.start.character}-${targetRange.end.line}:${targetRange.end.character}=>${replacement}`;
        if (seenEdits.has(editKey)) {
            continue;
        }

        // Reject edits that overlap or touch any previously accepted edit range
        if (acceptedRanges.some(existing => rangesOverlapOrTouch(existing, targetRange))) {
            continue;
        }

        seenEdits.add(editKey);
        acceptedRanges.push(targetRange);
        edit.replace(document.uri, targetRange, replacement);
        appliedCount++;
    }

    if (
        token?.isCancellationRequested ||
        document.isClosed ||
        (initialVersion !== undefined && document.version !== initialVersion)
    ) {
        return undefined;
    }

    return appliedCount > 0 ? edit : undefined;
}

/**
 * Safely computes and applies a batch Fix All edit, checking cancellation, document freshness,
 * and the boolean result of `vscode.workspace.applyEdit` so cancelled, rejected, or stale edits
 * never report false success or leave inconsistent state.
 */
export async function applySafeFixAll(
    document: vscode.TextDocument,
    diagnostics: readonly RuleDiagnostic[],
    options?: { expectedVersion?: number; token?: vscode.CancellationToken }
): Promise<ApplyFixAllResult> {
    if (options?.token?.isCancellationRequested) {
        return { status: 'cancelled', editCount: 0 };
    }
    if (document.isClosed) {
        return { status: 'stale-document', editCount: 0 };
    }
    if (options?.expectedVersion !== undefined && document.version !== options.expectedVersion) {
        return { status: 'stale-document', editCount: 0 };
    }

    const preVersion = document.version;
    const edit = generateSafeFixAllEdit(document, diagnostics, options?.token);
    if (options?.token?.isCancellationRequested) {
        return { status: 'cancelled', editCount: 0 };
    }
    if (!edit || edit.size === 0) {
        return { status: 'no-edits', editCount: 0 };
    }

    const editCount = edit.entries().reduce((sum, [, textEdits]) => sum + textEdits.length, 0);
    if (editCount === 0) {
        return { status: 'no-edits', editCount: 0 };
    }

    if (options?.token?.isCancellationRequested) {
        return { status: 'cancelled', editCount: 0 };
    }
    if (document.isClosed || document.version !== preVersion) {
        return { status: 'stale-document', editCount: 0 };
    }

    try {
        const applied = await vscode.workspace.applyEdit(edit);
        if (!applied) {
            return { status: 'rejected', editCount: 0 };
        }
        return { status: 'applied', editCount };
    } catch (err) {
        return {
            status: 'error',
            editCount: 0,
            errorMessage: err instanceof Error ? err.message : String(err)
        };
    }
}

/**
 * Resolves the destination for a newly generated step definition file,
 * respecting stepGlobs and workspace architecture.
 */
async function resolveNewStepDestination(
    documentUri: vscode.Uri | undefined,
    promptMessage: string,
    token?: vscode.CancellationToken
): Promise<{ targetUri: vscode.Uri, isNewFile: boolean } | undefined> {
    if (token?.isCancellationRequested) {
        return undefined;
    }
    let workspaceFolder = documentUri ? discoveryService.getBestWorkspaceFolder(documentUri) : undefined;

    if (!workspaceFolder && vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
        if (vscode.workspace.workspaceFolders.length === 1) {
            workspaceFolder = vscode.workspace.workspaceFolders[0];
        } else {
            const items = vscode.workspace.workspaceFolders.map(folder => ({
                label: folder.name,
                description: folder.uri.fsPath,
                folder: folder
            }));
            const selection = await vscode.window.showQuickPick(items, {
                placeHolder: 'Select a workspace folder to create step definitions in'
            });
            if (token?.isCancellationRequested) {
                return undefined;
            }
            if (selection) {
                workspaceFolder = selection.folder;
            } else {
                return undefined;
            }
        }
    }

    if (!workspaceFolder) {
        vscode.window.showErrorMessage("Open a workspace to create step definitions.");
        return undefined;
    }

    const stepGlobs = discoveryService.getStepGlobs(workspaceFolder.uri);

    // Parse globs into concrete relative directories
    const concreteDirs = new Set<string>();
    for (let glob of stepGlobs) {
        let prefix = glob;
        if (prefix.startsWith('**/')) {
            prefix = prefix.substring(3);
        }

        const wildcardIndex = prefix.indexOf('*');
        if (wildcardIndex !== -1) {
            prefix = prefix.substring(0, wildcardIndex);
        }

        if (prefix.endsWith('/')) {
            prefix = prefix.substring(0, prefix.length - 1);
        }

        if (prefix.trim().length > 0) {
            concreteDirs.add(prefix);
        }
    }

    let possibleDirs = Array.from(concreteDirs);
    if (possibleDirs.length === 0) {
        possibleDirs = ['features/steps'];
    }

    let selectedDir = possibleDirs[0];

    if (possibleDirs.length > 1) {
        const items: vscode.QuickPickItem[] = [];
        for (const dir of possibleDirs) {
            if (token?.isCancellationRequested) {
                return undefined;
            }
            const dirUri = vscode.Uri.joinPath(workspaceFolder.uri, dir);
            let exists = false;
            try {
                const stat = await vscode.workspace.fs.stat(dirUri);
                if (stat.type === vscode.FileType.Directory) {
                    exists = true;
                }
            } catch (e) {
                // Doesn't exist
            }
            if (token?.isCancellationRequested) {
                return undefined;
            }

            items.push({
                label: exists ? `$(folder) ${dir} (Recommended)` : `$(folder) ${dir}`,
                description: exists ? 'Existing directory matches configuration' : 'Will be created',
                dir: dir,
                exists: exists
            } as any);
        }

        // Sort so existing (recommended) are at the top
        items.sort((a: any, b: any) => {
            if (a.exists === b.exists) return 0;
            return a.exists ? -1 : 1;
        });

        const selection = await vscode.window.showQuickPick(items, {
            placeHolder: 'Select destination directory for new step definitions'
        });
        if (token?.isCancellationRequested) {
            return undefined;
        }

        if (selection) {
            selectedDir = (selection as any).dir;
        } else {
            return undefined;
        }
    }

    if (token?.isCancellationRequested) {
        return undefined;
    }

    const stepsDirUri = vscode.Uri.joinPath(workspaceFolder.uri, selectedDir);
    const targetUri = vscode.Uri.joinPath(stepsDirUri, 'step_definitions.py');

    let isNewFile = false;
    try {
        await vscode.workspace.fs.stat(targetUri);
    } catch {
        if (token?.isCancellationRequested) {
            return undefined;
        }
        isNewFile = true;

        const createAction = `Create ${selectedDir}/step_definitions.py`;
        const selection = await vscode.window.showInformationMessage(
            promptMessage,
            createAction
        );
        if (token?.isCancellationRequested) {
            return undefined;
        }

        if (selection === createAction) {
            try {
                await vscode.workspace.fs.stat(stepsDirUri);
            } catch {
                if (token?.isCancellationRequested) {
                    return undefined;
                }
                await vscode.workspace.fs.createDirectory(stepsDirUri);
            }
        } else {
            return undefined;
        }
    }

    if (token?.isCancellationRequested) {
        return undefined;
    }

    return { targetUri, isNewFile };
}

async function readFeatureSourceSafely(documentUri?: vscode.Uri): Promise<string | undefined> {
    if (!documentUri) {
        return undefined;
    }
    const openFeature = vscode.workspace.textDocuments.find(d => d.uri.toString() === documentUri.toString());
    if (openFeature) {
        return openFeature.getText();
    }
    try {
        const bytes = await vscode.workspace.fs.readFile(documentUri);
        return Buffer.from(bytes).toString('utf8');
    } catch {
        return undefined;
    }
}

/**
 * Handles the creation of a new Python step definition.
 */
export async function createStepDefinition(
    stepText: string,
    keyword: string,
    documentUri?: vscode.Uri,
    token?: vscode.CancellationToken
): Promise<vscode.Uri | undefined> {
    if (!stepText || token?.isCancellationRequested) return undefined;
    if (!requireWorkspaceTrust('step_generation')) {
        return undefined;
    }

    const pyKeyword = normalizePythonStepKeyword(keyword);

    const allPyFiles = await discoveryService.getStepFiles(token);
    if (token?.isCancellationRequested) {
        return undefined;
    }
    const scopePredicate = createWorkspaceScopePredicate(documentUri);
    const pyFiles = scopePredicate ? allPyFiles.filter(scopePredicate) : allPyFiles;

    let targetUri: vscode.Uri | undefined;
    let isNewFile = false;

    if (pyFiles.length === 0) {
        const resolution = await resolveNewStepDestination(documentUri, "No Python step files found. Would you like to create one?", token);
        if (!resolution || token?.isCancellationRequested) {
            return undefined;
        }
        targetUri = resolution.targetUri;
        isNewFile = resolution.isNewFile;
    } else if (pyFiles.length === 1) {
        targetUri = pyFiles[0];
    } else {
        const items = pyFiles.map(uri => ({
            label: SourceLocationPresenter.formatShort(uri),
            uri: uri
        }));

        const selection = await vscode.window.showQuickPick(items, {
            placeHolder: 'Select a Python file to append the step definition to'
        });
        if (token?.isCancellationRequested) {
            return undefined;
        }

        if (selection) {
            targetUri = selection.uri;
        } else {
            return;
        }
    }

    if (targetUri) {
        let fileContent = '';
        let openDocument: vscode.TextDocument | undefined;
        let openDocVersion: number | undefined;
        if (!isNewFile) {
            openDocument = vscode.workspace.textDocuments.find(d => d.uri.toString() === targetUri!.toString());
            if (openDocument) {
                openDocVersion = openDocument.version;
                fileContent = openDocument.getText();
            } else {
                try {
                    const data = await vscode.workspace.fs.readFile(targetUri);
                    fileContent = Buffer.from(data).toString('utf8');
                } catch (e) {
                    if (token?.isCancellationRequested) {
                        return undefined;
                    }
                    vscode.window.showErrorMessage(`Failed to read target file for step generation: ${SourceLocationPresenter.formatPath(targetUri)}`);
                    return undefined;
                }
            }
        }
        if (token?.isCancellationRequested) {
            return undefined;
        }

        const activeMatcher = detectActiveStepMatcher(fileContent);
        const featureSource = await readFeatureSourceSafely(documentUri);
        const outlineExamples = featureSource
            ? await extractOutlineExampleRowsFromFeatureText(featureSource, stepText)
            : undefined;
        const generated = buildGeneratedStepDefinition(stepText, pyKeyword, {
            matcherType: activeMatcher,
            existingContent: fileContent,
            ...(outlineExamples && outlineExamples.length > 0 ? { outlineExamples } : {})
        });

        if (
            !isNewFile &&
            hasExistingStepDefinition(
                fileContent,
                generated.pattern,
                generated.pyKeyword,
                generated.matcherType,
                stepText
            )
        ) {
            vscode.window.showInformationMessage(
                `A matching @${generated.pyKeyword} step definition already exists in ${SourceLocationPresenter.formatShort(targetUri)}.`
            );
            return undefined;
        }

        if (generated.requiresUnavailableConverter && generated.warnings && generated.warnings.length > 0) {
            const previewText = generated.previewCode ? `\n\nPreview:\n${generated.previewCode}` : '';
            const choice = await vscode.window.showWarningMessage(
                `${generated.warnings[0]}${previewText}`,
                'Generate Anyway',
                'Cancel'
            );
            if (choice !== 'Generate Anyway' || token?.isCancellationRequested) {
                return undefined;
            }
        }

        let snippet = '';
        if (isNewFile) {
            snippet = `from behave import given, when, then, step\n\n`;
        } else {
            snippet = fileContent.length === 0 || fileContent.endsWith('\n') ? '\n' : '\n\n';
        }

        snippet += generated.code;

        if (token?.isCancellationRequested) {
            return undefined;
        }
        if (openDocument && (openDocument.isClosed || openDocument.version !== openDocVersion)) {
            vscode.window.showWarningMessage(`Target file changed before step definition could be inserted: ${SourceLocationPresenter.formatPath(targetUri)}`);
            return undefined;
        }

        const edit = new vscode.WorkspaceEdit();
        if (isNewFile) {
            edit.createFile(targetUri, { overwrite: false, ignoreIfExists: false });
            edit.insert(targetUri, new vscode.Position(0, 0), snippet);
        } else {
            const endPos = computeAppendPosition(fileContent, openDocument);
            edit.insert(targetUri, endPos, snippet);
        }

        let applied = false;
        try {
            applied = await vscode.workspace.applyEdit(edit);
        } catch (err) {
            vscode.window.showErrorMessage(`Failed to apply step definition edit to ${SourceLocationPresenter.formatPath(targetUri)}: ${err instanceof Error ? err.message : String(err)}`);
            return undefined;
        }
        if (!applied) {
            vscode.window.showErrorMessage(`Could not apply step definition edit to ${SourceLocationPresenter.formatPath(targetUri)}. The file may be read-only or have changed.`);
            return undefined;
        }

        const document = await vscode.workspace.openTextDocument(targetUri);
        await document.save();
        
        const editor = await vscode.window.showTextDocument(document);

        const newEndPos = new vscode.Position(editor.document.lineCount - 1, editor.document.lineAt(editor.document.lineCount - 1).text.length);
        editor.selection = new vscode.Selection(newEndPos, newEndPos);
        editor.revealRange(new vscode.Range(newEndPos, newEndPos));

        return targetUri;
    }
    return undefined;
}

/**
 * Collects unique, in-order missing step definitions from current-version `undefined-step`
 * diagnostics for a `.feature` document, resolving dialect continuation keywords (`And`/`But`/`*`)
 * to their semantic Python Behave decorator types (`given`/`when`/`then`/`step`).
 */
export function collectUndefinedStepsForDocument(
    document: vscode.TextDocument,
    diagnostics: readonly RuleDiagnostic[]
): Array<{ text: string; keyword: string }> {
    const candidates = diagnostics
        .filter(
            d =>
                d.ruleId === 'undefined-step' &&
                d.documentVersion === document.version &&
                d.range.start.line >= 0 &&
                d.range.start.line < document.lineCount &&
                Boolean(d.actionPayload?.stepText)
        )
        .sort((a, b) => {
            if (a.range.start.line !== b.range.start.line) {
                return a.range.start.line - b.range.start.line;
            }
            return a.range.start.character - b.range.start.character;
        });

    const uniqueSteps: Array<{ text: string; keyword: string }> = [];
    const seen = new Set<string>();

    for (const diagnostic of candidates) {
        const stepText = diagnostic.actionPayload?.stepText || '';
        if (!stepText) {
            continue;
        }
        const pyKeyword = dialectService.resolveDocumentLineSemanticType(document, diagnostic.range.start.line);
        const dedupeKey = `${pyKeyword}\0${stepText}`;
        if (seen.has(dedupeKey)) {
            continue;
        }
        seen.add(dedupeKey);
        uniqueSteps.push({ text: stepText, keyword: pyKeyword });
    }

    return uniqueSteps;
}

/**
 * Handles batch creation of missing Python step definitions.
 */
export async function batchCreateStepDefinitions(
    steps: {text: string, keyword: string}[],
    documentUri?: vscode.Uri,
    token?: vscode.CancellationToken
): Promise<vscode.Uri | undefined> {
    if (!steps || steps.length === 0 || token?.isCancellationRequested) return undefined;
    if (!requireWorkspaceTrust('step_generation')) {
        return undefined;
    }

    const allPyFiles = await discoveryService.getStepFiles(token);
    if (token?.isCancellationRequested) {
        return undefined;
    }
    const scopePredicate = createWorkspaceScopePredicate(documentUri);
    const pyFiles = scopePredicate ? allPyFiles.filter(scopePredicate) : allPyFiles;
    let targetUri: vscode.Uri | undefined;
    let isNewFile = false;

    if (pyFiles.length === 0) {
        const resolution = await resolveNewStepDestination(documentUri, "No Python step files found. Would you like to create one for all undefined steps?", token);
        if (!resolution || token?.isCancellationRequested) {
            return undefined;
        }
        targetUri = resolution.targetUri;
        isNewFile = resolution.isNewFile;
    } else if (pyFiles.length === 1) {
        targetUri = pyFiles[0];
    } else {
        const items = pyFiles.map(uri => ({
            label: SourceLocationPresenter.formatShort(uri),
            uri: uri
        }));

        const selection = await vscode.window.showQuickPick(items, {
            placeHolder: 'Select a Python file to append the step definitions to'
        });
        if (token?.isCancellationRequested) {
            return undefined;
        }

        if (selection) {
            targetUri = selection.uri;
        } else {
            return;
        }
    }

    if (targetUri) {
        let fileContent = '';
        let openDocument: vscode.TextDocument | undefined;
        let openDocVersion: number | undefined;
        if (!isNewFile) {
            openDocument = vscode.workspace.textDocuments.find(d => d.uri.toString() === targetUri!.toString());
            if (openDocument) {
                openDocVersion = openDocument.version;
                fileContent = openDocument.getText();
            } else {
                try {
                    const data = await vscode.workspace.fs.readFile(targetUri);
                    fileContent = Buffer.from(data).toString('utf8');
                } catch (e) {
                    if (token?.isCancellationRequested) {
                        return undefined;
                    }
                    vscode.window.showErrorMessage(`Failed to read target file for batch step generation: ${SourceLocationPresenter.formatPath(targetUri)}`);
                    return undefined;
                }
            }
        }
        if (token?.isCancellationRequested) {
            return undefined;
        }

        let snippet = '';
        if (isNewFile) {
            snippet = `from behave import given, when, then, step\n\n`;
        } else {
            snippet = fileContent.length === 0 || fileContent.endsWith('\n') ? '\n' : '\n\n';
        }

        const activeMatcher = detectActiveStepMatcher(fileContent);
        const featureSource = await readFeatureSourceSafely(documentUri);
        const generatedKeys = new Set<string>();
        const reservedFuncNames = new Set<string>();
        const converterWarnings: string[] = [];
        const converterPreviews: string[] = [];
        let addedCount = 0;

        for (const step of steps) {
            if (token?.isCancellationRequested) {
                return undefined;
            }
            if (!step.text) {
                continue;
            }
            const outlineExamples = featureSource
                ? await extractOutlineExampleRowsFromFeatureText(featureSource, step.text)
                : undefined;
            const generated = buildGeneratedStepDefinition(step.text, step.keyword, {
                matcherType: activeMatcher,
                existingContent: fileContent,
                reservedFuncNames,
                ...(outlineExamples && outlineExamples.length > 0 ? { outlineExamples } : {})
            });

            // Avoid generating duplicate patterns in the same batch or when a compatible decorator already exists
            const batchKey = `${generated.pyKeyword}\0${generated.pattern}`;
            const genericBatchKey = `step\0${generated.pattern}`;
            if (generatedKeys.has(batchKey) || generatedKeys.has(genericBatchKey)) {
                continue;
            }

            if (
                !isNewFile &&
                hasExistingStepDefinition(
                    fileContent,
                    generated.pattern,
                    generated.pyKeyword,
                    generated.matcherType,
                    step.text
                )
            ) {
                continue;
            }

            generatedKeys.add(batchKey);
            reservedFuncNames.add(generated.funcName);
            if (generated.requiresUnavailableConverter && generated.warnings) {
                converterWarnings.push(...generated.warnings);
                if (generated.previewCode) {
                    converterPreviews.push(generated.previewCode);
                }
            }
            addedCount++;
            snippet += `${generated.code}\n`;
        }

        if (token?.isCancellationRequested) {
            return undefined;
        }

        if (addedCount === 0) {
            vscode.window.showInformationMessage("No new step definitions to generate.");
            return undefined;
        }

        if (converterWarnings.length > 0) {
            const previewBlock = converterPreviews.length > 0 ? `\n\nPreview:\n${converterPreviews[0]}` : '';
            const choice = await vscode.window.showWarningMessage(
                `${converterWarnings.join(' ')}${previewBlock}`,
                'Generate Anyway',
                'Cancel'
            );
            if (choice !== 'Generate Anyway' || token?.isCancellationRequested) {
                return undefined;
            }
        }

        if (openDocument && (openDocument.isClosed || openDocument.version !== openDocVersion)) {
            vscode.window.showWarningMessage(`Target file changed before step definitions could be inserted: ${SourceLocationPresenter.formatPath(targetUri)}`);
            return undefined;
        }

        const edit = new vscode.WorkspaceEdit();
        if (isNewFile) {
            edit.createFile(targetUri, { overwrite: false, ignoreIfExists: false });
            edit.insert(targetUri, new vscode.Position(0, 0), snippet.trimEnd() + '\n');
        } else {
            const endPos = computeAppendPosition(fileContent, openDocument);
            edit.insert(targetUri, endPos, snippet.trimEnd() + '\n');
        }

        let applied = false;
        try {
            applied = await vscode.workspace.applyEdit(edit);
        } catch (err) {
            vscode.window.showErrorMessage(`Failed to apply step definitions edit to ${SourceLocationPresenter.formatPath(targetUri)}: ${err instanceof Error ? err.message : String(err)}`);
            return undefined;
        }
        if (!applied) {
            vscode.window.showErrorMessage(`Could not apply step definitions edit to ${SourceLocationPresenter.formatPath(targetUri)}. The file may be read-only or have changed.`);
            return undefined;
        }

        const document = await vscode.workspace.openTextDocument(targetUri);
        await document.save();
        
        const editor = await vscode.window.showTextDocument(document);

        const newEndPos = new vscode.Position(editor.document.lineCount - 1, editor.document.lineAt(editor.document.lineCount - 1).text.length);
        editor.selection = new vscode.Selection(newEndPos, newEndPos);
        editor.revealRange(new vscode.Range(newEndPos, newEndPos));

        vscode.window.showInformationMessage(`Generated ${addedCount} step definition(s).`);
        return targetUri;
    }
    return undefined;
}

/**
 * Computes a safe append Position at the end of a file, respecting CRLF and open TextDocuments.
 */
function computeAppendPosition(fileContent: string, openDocument?: vscode.TextDocument): vscode.Position {
    if (openDocument && openDocument.lineCount > 0) {
        const lastLine = openDocument.lineCount - 1;
        return new vscode.Position(lastLine, openDocument.lineAt(lastLine).text.length);
    }
    const lines = fileContent.split(/\r?\n/);
    const lastLine = Math.max(0, lines.length - 1);
    const lastLineLength = lines[lastLine]?.length ?? 0;
    return new vscode.Position(lastLine, lastLineLength);
}

export interface SafeClosingPipeEdit {
    readonly range: vscode.Range;
    readonly replacement: string;
}

/**
 * Computes a deterministic, semantics-preserving edit for a Gherkin table body row
 * whose ONLY structural issue is a missing closing `|` delimiter (all expected cells
 * matching the closed table header are already present).
 *
 * Returns `undefined` when cells are missing or extra, when the row is the table header,
 * when the header itself is unclosed/malformed, or when the row already ends with an
 * unescaped `|` (including rows with trailing inline `#` comments after the last pipe).
 */
export function computeSafeMissingClosingPipeEdit(
    document: vscode.TextDocument,
    lineIndex: number
): SafeClosingPipeEdit | undefined {
    if (lineIndex <= 0 || lineIndex >= document.lineCount) {
        return undefined;
    }

    const lineText = document.lineAt(lineIndex).text;
    if (!lineText.trimStart().startsWith('|')) {
        return undefined;
    }

    let headerLineIndex = lineIndex;
    let scanLine = lineIndex;
    while (scanLine > 0) {
        const prevLineText = document.lineAt(scanLine - 1).text.trim();
        if (prevLineText.startsWith('|')) {
            headerLineIndex = scanLine - 1;
            scanLine--;
        } else if (prevLineText.startsWith('#')) {
            scanLine--;
        } else {
            break;
        }
    }

    if (headerLineIndex === lineIndex) {
        return undefined;
    }

    const headerText = document.lineAt(headerLineIndex).text;
    const { content: headerContent } = splitTrailingTableComment(headerText);
    const trimmedHeader = headerContent.trimEnd();
    const expectedPipes = findUnescapedPipes(trimmedHeader);
    if (
        expectedPipes.length < 2 ||
        expectedPipes[expectedPipes.length - 1] !== trimmedHeader.length - 1
    ) {
        return undefined;
    }

    const { content: rowContent } = splitTrailingTableComment(lineText);
    const trimmedContent = rowContent.trimEnd();
    const currentPipes = findUnescapedPipes(trimmedContent);

    if (currentPipes.length !== expectedPipes.length - 1) {
        return undefined;
    }

    const lastPipeIndex = currentPipes[currentPipes.length - 1];
    if (lastPipeIndex === undefined || lastPipeIndex === trimmedContent.length - 1) {
        return undefined;
    }

    const trailingCell = trimmedContent.slice(lastPipeIndex + 1).trim();
    if (trailingCell.length === 0) {
        return undefined;
    }

    return {
        range: new vscode.Range(lineIndex, trimmedContent.length, lineIndex, lineText.length),
        replacement: ' |'
    };
}

/**
 * Splits a Gherkin table row into table content and any trailing inline `#` comment
 * located after the final unescaped `|` pipe delimiter.
 */
function splitTrailingTableComment(lineText: string): { content: string; trailingComment: string } {
    const pipes = findUnescapedPipes(lineText);
    if (pipes.length === 0) {
        return { content: lineText, trailingComment: '' };
    }
    // If the trimmed line ends with an unescaped '|', any '#' inside the line is cell content.
    const trimmedRight = lineText.trimEnd();
    if (pipes[pipes.length - 1] === trimmedRight.length - 1) {
        return { content: lineText, trailingComment: '' };
    }
    // Otherwise locate the first closing pipe (after the opening pipe) followed by a '#' comment,
    // handling inline comments that themselves contain '|' characters (e.g. `| a | # note | extra`).
    for (let k = pipes.length >= 2 ? 1 : 0; k < pipes.length; k++) {
        const afterPipe = lineText.slice(pipes[k] + 1);
        const commentMatch = afterPipe.match(/^(\s*#.*)$/);
        if (commentMatch) {
            return {
                content: lineText.slice(0, pipes[k] + 1),
                trailingComment: commentMatch[1]
            };
        }
    }
    return { content: lineText, trailingComment: '' };
}

/**
 * Returns character indices of all unescaped `|` pipe delimiters in a Gherkin table row.
 */
function findUnescapedPipes(lineText: string): number[] {
    const indices: number[] = [];
    for (let i = 0; i < lineText.length; i++) {
        if (lineText[i] === '|') {
            let backslashes = 0;
            for (let j = i - 1; j >= 0 && lineText[j] === '\\'; j--) {
                backslashes++;
            }
            if (backslashes % 2 === 0) {
                indices.push(i);
            }
        }
    }
    return indices;
}


