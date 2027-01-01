import * as vscode from 'vscode';
import { GherkinPowerToolsCommands } from '../commands';
import { ConfigurationService } from '../configuration';
import { StepRefactoringService } from '../refactoring';
import { SymbolCache } from '../cache';
import { WorkspaceEventBus } from '../eventBus';
import {
    runBehave,
    promptExecutionArgs,
    debugBehave,
    isDeletedWorkspaceFeatureFile
} from '../execution';
import type { GherkinTestController } from '../testController';
import type { PytestBddEditorIntelligenceService } from '../frameworks/pytestBddEditorService';
import {
    createStepDefinition,
    batchCreateStepDefinitions,
    collectUndefinedStepsForDocument
} from '../codeAction';
import { diagnosticRegistry } from '../rules';
import { SourceLocationPresenter } from '../utils/sourceLocationPresenter';
import { ImpactReport } from '../impactAnalysis';
import { parseGherkin } from '../parser';
import { getUriBaseName, isFeatureResourceUri, probeNavigationTarget, toZeroBasedUsageLine } from '../utils/sourceNavigation';
import { createWorkspaceScopePredicate } from '../utils/workspaceScope';
import { requireWorkspaceTrust, WorkspaceTrustAction } from '../utils/workspaceTrust';

/**
 * Resolves the exact 1-based Behave target line (Scenario, Scenario Outline, or
 * specific Examples data row) corresponding to a 0-based cursor line in a Gherkin
 * document. Returns `undefined` when the cursor is outside any executable scenario
 * so commands never silently broaden to the entire feature.
 */
export async function resolveEditorScenarioLine(documentText: string, zeroBasedLine: number): Promise<number | undefined> {
    const cursorOneBased = zeroBasedLine + 1;
    const { document: ast } = await parseGherkin(documentText);
    const feature = ast?.feature;
    if (!feature?.children) {
        return undefined;
    }

    interface ScenarioSpan {
        kind: 'scenario' | 'boundary';
        startLine: number;
        exampleRowLines: number[];
    }
    const spans: ScenarioSpan[] = [];

    const collectScenario = (sc: any) => {
        if (!sc?.location?.line) {
            return;
        }
        const rowLines: number[] = [];
        if (Array.isArray(sc.examples)) {
            for (const ex of sc.examples) {
                if (Array.isArray(ex.tableBody)) {
                    for (const row of ex.tableBody) {
                        if (typeof row?.location?.line === 'number') {
                            rowLines.push(row.location.line);
                        }
                    }
                }
            }
        }
        spans.push({ kind: 'scenario', startLine: sc.location.line, exampleRowLines: rowLines });
    };
    const collectBoundary = (block: any) => {
        if (typeof block?.location?.line === 'number') {
            spans.push({ kind: 'boundary', startLine: block.location.line, exampleRowLines: [] });
        }
    };

    for (const child of feature.children) {
        if (child.background) {
            collectBoundary(child.background);
        } else if (child.scenario) {
            collectScenario(child.scenario);
        } else if (child.rule && Array.isArray(child.rule.children)) {
            collectBoundary(child.rule);
            for (const rc of child.rule.children) {
                if (rc.background) {
                    collectBoundary(rc.background);
                } else if (rc.scenario) {
                    collectScenario(rc.scenario);
                }
            }
        }
    }

    spans.sort((a, b) => a.startLine - b.startLine);

    for (let i = 0; i < spans.length; i++) {
        const span = spans[i];
        const nextStart = i + 1 < spans.length ? spans[i + 1].startLine : Number.MAX_SAFE_INTEGER;
        if (cursorOneBased >= span.startLine && cursorOneBased < nextStart) {
            if (span.kind !== 'scenario') {
                return undefined;
            }
            if (span.exampleRowLines.includes(cursorOneBased)) {
                return cursorOneBased;
            }
            return span.startLine;
        }
    }

    return undefined;
}

interface CommandServices {
    configService: ConfigurationService;
    refactoringService: StepRefactoringService;
    symbolCache: SymbolCache;
    eventBus: WorkspaceEventBus;
    testController?: GherkinTestController;
    pytestBddEditor?: PytestBddEditorIntelligenceService;
}

async function resolveCommandFrameworkForUri(
    uri: vscode.Uri,
    configService: ConfigurationService,
    pytestBddEditor?: PytestBddEditorIntelligenceService
): Promise<'behave' | 'pytest-bdd' | 'ambiguous'> {
    const configured = configService.getConfiguration(uri).framework;
    if (configured === 'pytest-bdd') {
        return 'pytest-bdd';
    }
    if (configured === 'behave') {
        return 'behave';
    }
    if (pytestBddEditor) {
        try {
            const routing = await pytestBddEditor.resolveRoutingForUri(uri);
            if (routing.decision === 'pytest-bdd') {
                return 'pytest-bdd';
            }
            if (routing.decision === 'ambiguous') {
                return 'ambiguous';
            }
        } catch {
            // Fall back safely to behave when static routing is unavailable
        }
    }
    return 'behave';
}

function resolveWorkspaceFolderForTarget(uri: vscode.Uri): vscode.WorkspaceFolder | undefined {
    const direct = vscode.workspace.getWorkspaceFolder(uri);
    if (direct) {
        return direct;
    }
    const folders = vscode.workspace.workspaceFolders;
    if (!folders || folders.length === 0) {
        return undefined;
    }
    const targetStr = uri.toString();
    return folders.find(folder => {
        const folderStr = folder.uri.toString();
        const prefix = folderStr.endsWith('/') ? folderStr : `${folderStr}/`;
        return targetStr === folderStr || targetStr.startsWith(prefix);
    });
}

function formatFrameworkDisplayName(framework: 'behave' | 'pytest-bdd' | 'ambiguous'): string {
    if (framework === 'pytest-bdd') {
        return 'pytest-bdd';
    }
    if (framework === 'ambiguous') {
        return 'Ambiguous framework';
    }
    return 'Behave';
}

interface EditArgsTargetResolution {
    readonly uri: vscode.Uri;
    readonly workspaceFolder?: vscode.WorkspaceFolder;
}

async function resolveEditArgsTarget(
    explicitUri: vscode.Uri | undefined,
    configService: ConfigurationService,
    pytestBddEditor?: PytestBddEditorIntelligenceService
): Promise<EditArgsTargetResolution | undefined> {
    if (explicitUri) {
        return {
            uri: explicitUri,
            workspaceFolder: resolveWorkspaceFolderForTarget(explicitUri)
        };
    }

    const activeEditor = vscode.window.activeTextEditor;
    const activeUri = activeEditor?.document.uri;
    if (activeUri) {
        if (activeEditor.document.languageId === 'feature' || isFeatureResourceUri(activeUri)) {
            return {
                uri: activeUri,
                workspaceFolder: resolveWorkspaceFolderForTarget(activeUri)
            };
        }
        const activeFolder = resolveWorkspaceFolderForTarget(activeUri);
        if (activeFolder) {
            return {
                uri: activeFolder.uri,
                workspaceFolder: activeFolder
            };
        }
    }

    const folders = vscode.workspace.workspaceFolders ?? [];
    if (folders.length === 0) {
        vscode.window.showWarningMessage('Open a .feature file or workspace folder to edit test arguments.');
        return undefined;
    }
    if (folders.length === 1) {
        return {
            uri: folders[0].uri,
            workspaceFolder: folders[0]
        };
    }

    interface WorkspaceFolderPickItem extends vscode.QuickPickItem {
        readonly folder: vscode.WorkspaceFolder;
    }
    const items: WorkspaceFolderPickItem[] = await Promise.all(
        folders.map(async (folder) => {
            const fw = await resolveCommandFrameworkForUri(folder.uri, configService, pytestBddEditor);
            return {
                label: folder.name,
                description: formatFrameworkDisplayName(fw),
                detail: folder.uri.fsPath || folder.uri.toString(),
                folder
            };
        })
    );
    const picked = await vscode.window.showQuickPick(items, {
        title: GherkinPowerToolsCommands.testExplorerEditAndRun.title,
        placeHolder: 'Select a workspace folder to edit test arguments'
    });
    if (!picked) {
        return undefined;
    }
    return {
        uri: picked.folder.uri,
        workspaceFolder: picked.folder
    };
}

async function editExecutionArgsForTarget(
    explicitUri: vscode.Uri | undefined,
    configService: ConfigurationService,
    pytestBddEditor?: PytestBddEditorIntelligenceService
): Promise<void> {
    if (!checkWorkspaceTrust()) return;
    const target = await resolveEditArgsTarget(explicitUri, configService, pytestBddEditor);
    if (!target) return;
    const fw = await resolveCommandFrameworkForUri(target.uri, configService, pytestBddEditor);
    if (fw === 'ambiguous') {
        vscode.window.showWarningMessage('Framework ownership is ambiguous for this workspace. Set "gherkinPowerTools.framework" explicitly before editing execution arguments.');
        return;
    }
    await promptExecutionArgs(target.uri, configService, fw, target.workspaceFolder);
}

/**
 * Utility function to enforce Workspace Trust before executing commands.
 */
function checkWorkspaceTrust(action: WorkspaceTrustAction = 'execution'): boolean {
    return requireWorkspaceTrust(action);
}

/**
 * Registers production user-facing commands that provide custom UX (QuickPicks, InputBoxes, etc).
 */
export function registerProductionCommands(services: CommandServices): vscode.Disposable[] {
    const { configService, refactoringService, symbolCache, eventBus, testController, pytestBddEditor } = services;

    return [
        // Register Impact Analysis details command
        vscode.commands.registerCommand(GherkinPowerToolsCommands.showImpactDetails.id, async (report: ImpactReport) => {
            if (!report || (report.affectedScenarios === 0 && !report.isIncomplete)) {
                vscode.window.showInformationMessage("This step definition is not used in any scenario.");
                return;
            }
            if (report.affectedScenarios === 0 && report.isIncomplete) {
                const reason = report.unsupportedDependencies?.[0]?.message
                    || 'Impact cannot be statically determined because this step definition uses an unsupported or dynamic matcher.';
                vscode.window.showInformationMessage(`Impact analysis incomplete: ${reason}`);
                return;
            }
            const items = report.usages.map(usage => {
                const parsedUri = vscode.Uri.parse(usage.uri);
                const zeroLine = toZeroBasedUsageLine(usage);
                const description = `${SourceLocationPresenter.formatShort(parsedUri)}:${zeroLine + 1}`;
                let icon = 'symbol-event';
                if (usage.semanticType === 'when') icon = 'symbol-method';
                else if (usage.semanticType === 'then') icon = 'symbol-constant';

                return {
                    label: `$(${icon}) ${usage.keyword.trim()} ${usage.text}`,
                    description,
                    node: usage
                };
            });
            const caveats: string[] = [];
            if (report.affectedOutlineRows > 0) {
                caveats.push(`${report.affectedOutlineRows} outline row${report.affectedOutlineRows === 1 ? '' : 's'}`);
            }
            if (report.sharedStepDefs && report.sharedStepDefs.length > 0) {
                caveats.push(`via ${report.sharedStepDefs.length} shared step${report.sharedStepDefs.length === 1 ? '' : 's'}`);
            }
            if (report.isIncomplete) {
                caveats.push('incomplete — unsupported dependencies present');
            }
            const suffix = caveats.length > 0 ? ` · ${caveats.join(', ')}` : '';
            const selection = await vscode.window.showQuickPick(items, {
                placeHolder: `Select a step to navigate to (Impact: ${report.severity}${suffix})`
            });
            if (selection) {
                const uri = vscode.Uri.parse(selection.node.uri);
                const probe = await probeNavigationTarget(uri);
                if (!probe.exists) {
                    vscode.window.showWarningMessage(`Source file no longer exists or is unreadable: ${getUriBaseName(uri)}.`);
                    return;
                }
                try {
                    const doc = await vscode.workspace.openTextDocument(uri);
                    const editor = await vscode.window.showTextDocument(doc);
                    const zeroLine = toZeroBasedUsageLine(selection.node);
                    const clampedLine = Math.min(zeroLine, Math.max(0, doc.lineCount - 1));
                    const lineLen = doc.lineAt(clampedLine).text.length;
                    const startCol = typeof selection.node.column === 'number' && selection.node.column >= 0
                        ? Math.min(selection.node.column, lineLen)
                        : 0;
                    const endCol = typeof selection.node.endColumn === 'number' && selection.node.endColumn >= startCol
                        ? Math.min(selection.node.endColumn, lineLen)
                        : startCol;
                    const startPos = new vscode.Position(clampedLine, startCol);
                    const endPos = new vscode.Position(clampedLine, endCol);
                    editor.selection = new vscode.Selection(startPos, endPos);
                    editor.revealRange(new vscode.Range(startPos, endPos), vscode.TextEditorRevealType.InCenter);
                } catch {
                    vscode.window.showWarningMessage(`Could not open ${getUriBaseName(uri)} (the file may have been deleted or moved).`);
                }
            }
        }),
        
        // Wrapper for impact details backward compatibility or alternate namespace
        vscode.commands.registerCommand('gherkin-powertools.showImpactDetails', async (...args) => {
            return vscode.commands.executeCommand(GherkinPowerToolsCommands.showImpactDetails.id, ...args);
        }),

        // Custom command for creating step definitions
        vscode.commands.registerCommand('gherkinPowerTools.createStepDefinition', async (...args) => {
            if (!checkWorkspaceTrust('step_generation')) return;
            let stepText = typeof args[0] === 'string' ? args[0] : '';
            let keyword = typeof args[1] === 'string' ? args[1] : '';
            let documentUri = args[2] as vscode.Uri | undefined;
            const token = args[3] as vscode.CancellationToken | undefined;

            if (!stepText) {
                const activeEditor = vscode.window.activeTextEditor;
                const activeDoc = activeEditor?.document;
                if (
                    !activeEditor ||
                    !activeDoc ||
                    (activeDoc.languageId !== 'feature' && !isFeatureResourceUri(activeDoc.uri))
                ) {
                    vscode.window.showInformationMessage('Open a .feature file and place the cursor on a Gherkin step to create a step definition.');
                    return;
                }
                const cursorLine = activeEditor.selection.active.line;
                const diagnostics = diagnosticRegistry.get(activeDoc.uri.toString()) || [];
                const diagOnLine = diagnostics.find(
                    d => d.ruleId === 'undefined-step' && d.range.start.line <= cursorLine && d.range.end.line >= cursorLine
                );
                if (diagOnLine?.actionPayload?.stepText) {
                    stepText = diagOnLine.actionPayload.stepText;
                    keyword = diagOnLine.actionPayload.effectiveKeyword || diagOnLine.actionPayload.stepKeyword || 'Given';
                    documentUri = activeDoc.uri;
                } else {
                    const { document: ast } = await parseGherkin(activeDoc.getText());
                    const targetOneBased = cursorLine + 1;
                    let matchedStep: { text: string; keyword: string } | undefined;
                    const inspectSteps = (steps: readonly { keyword: string; text: string; location: { line: number } }[] | undefined) => {
                        if (!steps || matchedStep) { return; }
                        let lastPrimary = 'Given';
                        for (const s of steps) {
                            const kw = s.keyword.trim();
                            if (/^(Given|When|Then)$/i.test(kw)) {
                                lastPrimary = kw;
                            }
                            if (s.location.line === targetOneBased) {
                                matchedStep = { text: s.text, keyword: /^(And|But|\*)$/i.test(kw) ? lastPrimary : kw };
                                return;
                            }
                        }
                    };
                    for (const child of ast?.feature?.children || []) {
                        inspectSteps(child.background?.steps);
                        inspectSteps(child.scenario?.steps);
                        for (const ruleChild of child.rule?.children || []) {
                            inspectSteps(ruleChild.background?.steps);
                            inspectSteps(ruleChild.scenario?.steps);
                        }
                    }
                    if (!matchedStep) {
                        vscode.window.showInformationMessage('Place the cursor on a Gherkin step line to create a step definition.');
                        return;
                    }
                    stepText = matchedStep.text;
                    keyword = matchedStep.keyword;
                    documentUri = activeDoc.uri;
                }
            }

            const uri = await createStepDefinition(stepText, keyword, documentUri, token);
            if (uri) {
                await symbolCache.updateFile(uri);
                eventBus.publish({ type: 'stepFileChanged', uri });
            }
        }),

        // Batch command for generating all missing step definitions in the active feature file
        vscode.commands.registerCommand('gherkinPowerTools.createAllMissingStepDefinitions', async (
            stepsArg?: Array<{ text: string; keyword: string }>,
            documentUriArg?: vscode.Uri,
            token?: vscode.CancellationToken
        ) => {
            if (!checkWorkspaceTrust('step_generation')) return;
            if (token?.isCancellationRequested) return;

            let stepsToCreate: Array<{ text: string; keyword: string }> | undefined =
                Array.isArray(stepsArg) ? stepsArg : undefined;
            let targetDocUri = documentUriArg;

            if (!stepsToCreate) {
                const activeEditor = vscode.window.activeTextEditor;
                const activeDoc = activeEditor?.document;
                if (
                    !activeDoc ||
                    (activeDoc.languageId !== 'feature' && !isFeatureResourceUri(activeDoc.uri))
                ) {
                    vscode.window.showInformationMessage('Open a .feature file to create missing step definitions.');
                    return;
                }
                targetDocUri = activeDoc.uri;
                const diagnostics = diagnosticRegistry.get(activeDoc.uri.toString()) || [];
                stepsToCreate = collectUndefinedStepsForDocument(activeDoc, diagnostics);
            }

            if (!stepsToCreate || stepsToCreate.length === 0) {
                vscode.window.showInformationMessage('No missing step definitions found in the active feature file.');
                return;
            }

            if (targetDocUri) {
                const fw = await resolveCommandFrameworkForUri(targetDocUri, configService, pytestBddEditor);
                if (token?.isCancellationRequested) return;
                if (fw === 'ambiguous') {
                    vscode.window.showWarningMessage(
                        'Framework ownership is ambiguous for this feature. Set "gherkinPowerTools.framework" explicitly before generating step definitions.'
                    );
                    return;
                }
                if (fw === 'pytest-bdd') {
                    if (!pytestBddEditor) {
                        vscode.window.showWarningMessage('pytest-bdd editor intelligence is not available to generate step definitions.');
                        return;
                    }
                    const richDiags = diagnosticRegistry.get(targetDocUri.toString()) || [];
                    const grouped = new Map<
                        string,
                        {
                            targetRel: string;
                            steps: Array<{ stepText: string; semanticType: 'given' | 'when' | 'then' }>;
                        }
                    >();
                    for (const d of richDiags) {
                        if (
                            d.ruleId === 'undefined-step' &&
                            d.actionPayload?.framework === 'pytest-bdd' &&
                            typeof d.actionPayload?.targetModuleUri === 'string' &&
                            typeof d.actionPayload?.stepText === 'string' &&
                            d.actionPayload.stepText.trim().length > 0
                        ) {
                            const modUri: string = d.actionPayload.targetModuleUri;
                            const entry = grouped.get(modUri) ?? {
                                targetRel: d.actionPayload.targetModuleRelativePath || 'test module',
                                steps: []
                            };
                            const kw =
                                d.actionPayload.effectiveKeyword === 'when' || d.actionPayload.effectiveKeyword === 'then'
                                    ? d.actionPayload.effectiveKeyword
                                    : 'given';
                            entry.steps.push({ stepText: d.actionPayload.stepText, semanticType: kw });
                            grouped.set(modUri, entry);
                        }
                    }
                    if (grouped.size === 0) {
                        vscode.window.showInformationMessage(
                            'No statically bound pytest-bdd target module was found for the missing steps in this feature.'
                        );
                        return;
                    }
                    let totalAdded = 0;
                    for (const [targetCanonical, group] of grouped.entries()) {
                        if (token?.isCancellationRequested) return;
                        const built = pytestBddEditor.buildStepGenerationWorkspaceEdit({
                            steps: group.steps,
                            targetModuleCanonicalUri: targetCanonical,
                            targetModuleRelativePath: group.targetRel
                        });
                        if (built?.edit) {
                            const applied = await vscode.workspace.applyEdit(built.edit);
                            if (applied) {
                                totalAdded += built.plan.generatedStubs.length;
                            }
                        }
                    }
                    if (totalAdded > 0) {
                        vscode.window.showInformationMessage(
                            `Created ${totalAdded} pytest-bdd step definition${totalAdded === 1 ? '' : 's'}.`
                        );
                    } else {
                        vscode.window.showInformationMessage('All missing pytest-bdd step definitions already exist or could not be applied.');
                    }
                    return;
                }
            }

            const uri = await batchCreateStepDefinitions(stepsToCreate, targetDocUri, token);
            if (uri) {
                await symbolCache.updateFile(uri);
                eventBus.publish({ type: 'stepFileChanged', uri });
            }
        }),

        // Framework-aware execution commands (never silently fall back from pytest-bdd/ambiguous to Behave)
        vscode.commands.registerCommand('gherkinPowerTools.runFeature', async (uri?: vscode.Uri) => {
            if (!checkWorkspaceTrust()) return;
            const finalUri = uri || vscode.window.activeTextEditor?.document.uri;
            if (!finalUri || !isFeatureResourceUri(finalUri)) {
                vscode.window.showInformationMessage("Open a .feature file to run it.");
                return;
            }
            if (await isDeletedWorkspaceFeatureFile(finalUri)) {
                vscode.window.showWarningMessage(`Source feature file no longer exists on disk: ${getUriBaseName(finalUri)}.`);
                return;
            }
            const fw = await resolveCommandFrameworkForUri(finalUri, configService, pytestBddEditor);
            if (fw !== 'behave') {
                if (testController) {
                    const res = await testController.rerunTarget(finalUri, undefined);
                    if (!res.executed && res.reason) {
                        vscode.window.showWarningMessage(res.reason);
                    }
                    return;
                }
                vscode.window.showWarningMessage(
                    fw === 'ambiguous'
                        ? 'Framework ownership is ambiguous for this feature. Set "gherkinPowerTools.framework" explicitly before running.'
                        : 'pytest-bdd execution requires the Test Explorer controller. Run this feature from the Testing view.'
                );
                return;
            }
            return runBehave(finalUri, undefined, configService);
        }),

        vscode.commands.registerCommand('gherkinPowerTools.runScenario', async (uri?: vscode.Uri, line?: number) => {
            if (!checkWorkspaceTrust()) return;
            const activeEditor = vscode.window.activeTextEditor;
            const finalUri = uri || activeEditor?.document.uri;
            if (!finalUri || !isFeatureResourceUri(finalUri)) {
                vscode.window.showInformationMessage("Open a .feature file to run a scenario.");
                return;
            }
            if (await isDeletedWorkspaceFeatureFile(finalUri)) {
                vscode.window.showWarningMessage(`Source feature file no longer exists on disk: ${getUriBaseName(finalUri)}.`);
                return;
            }
            let finalLine = line;
            if (finalLine === undefined && activeEditor && activeEditor.document.uri.toString() === finalUri.toString()) {
                finalLine = await resolveEditorScenarioLine(activeEditor.document.getText(), activeEditor.selection.active.line);
            }
            if (finalLine === undefined) {
                vscode.window.showWarningMessage("Place the cursor inside a Scenario or Scenario Outline example row to run it.");
                return;
            }
            const fw = await resolveCommandFrameworkForUri(finalUri, configService, pytestBddEditor);
            if (fw !== 'behave') {
                if (testController) {
                    const res = await testController.rerunTarget(finalUri, finalLine);
                    if (!res.executed && res.reason) {
                        vscode.window.showWarningMessage(res.reason);
                    }
                    return;
                }
                vscode.window.showWarningMessage(
                    fw === 'ambiguous'
                        ? 'Framework ownership is ambiguous for this feature. Set "gherkinPowerTools.framework" explicitly before running.'
                        : 'pytest-bdd execution requires the Test Explorer controller. Run this scenario from the Testing view.'
                );
                return;
            }
            return runBehave(finalUri, finalLine, configService);
        }),

        vscode.commands.registerCommand('gherkinPowerTools.runFeatureWithArgs', async (uri?: vscode.Uri) => {
            await editExecutionArgsForTarget(uri, configService, pytestBddEditor);
        }),

        vscode.commands.registerCommand('gherkinPowerTools.runScenarioWithArgs', async (uri?: vscode.Uri, _line?: number) => {
            await editExecutionArgsForTarget(uri, configService, pytestBddEditor);
        }),

        vscode.commands.registerCommand('gherkinPowerTools.debugScenario', async (uri?: vscode.Uri, line?: number, onEvent?: (event: any) => void, token?: vscode.CancellationToken, preSnapshottedAdditionalArgs?: readonly string[]) => {
            if (!checkWorkspaceTrust('debug')) return false;
            const activeEditor = vscode.window.activeTextEditor;
            const finalUri = uri || activeEditor?.document.uri;
            if (!finalUri || !isFeatureResourceUri(finalUri)) {
                vscode.window.showInformationMessage("Open a .feature file to debug a scenario.");
                return false;
            }
            if (await isDeletedWorkspaceFeatureFile(finalUri)) {
                vscode.window.showWarningMessage(`Source feature file no longer exists on disk: ${getUriBaseName(finalUri)}.`);
                return false;
            }
            let finalLine = line;
            if (finalLine === undefined && activeEditor && activeEditor.document.uri.toString() === finalUri.toString()) {
                finalLine = await resolveEditorScenarioLine(activeEditor.document.getText(), activeEditor.selection.active.line);
            }
            if (finalLine === undefined) {
                vscode.window.showWarningMessage("Place the cursor inside a Scenario or Scenario Outline example row to debug it.");
                return false;
            }
            // Internal BehaveExecutionAdapter.debugTarget calls pass onEvent directly
            if (!onEvent) {
                const fw = await resolveCommandFrameworkForUri(finalUri, configService, pytestBddEditor);
                if (fw !== 'behave') {
                    if (testController) {
                        const res = await testController.debugTarget(finalUri, finalLine);
                        if (!res.executed && res.reason) {
                            vscode.window.showWarningMessage(res.reason);
                        }
                        return res.executed;
                    }
                    vscode.window.showWarningMessage(
                        fw === 'ambiguous'
                            ? 'Framework ownership is ambiguous for this feature. Set "gherkinPowerTools.framework" explicitly before debugging.'
                            : 'pytest-bdd debugging requires the Test Explorer controller. Debug this scenario from the Testing view.'
                    );
                    return false;
                }
            }
            return debugBehave(finalUri, finalLine, configService, onEvent, token, preSnapshottedAdditionalArgs);
        }),

        vscode.commands.registerCommand('gherkinPowerTools.debugFeature', async (uri?: vscode.Uri, _line?: number, onEvent?: (event: any) => void, token?: vscode.CancellationToken, preSnapshottedAdditionalArgs?: readonly string[]) => {
            if (!checkWorkspaceTrust('debug')) return false;
            const finalUri = uri || vscode.window.activeTextEditor?.document.uri;
            if (!finalUri || !isFeatureResourceUri(finalUri)) {
                vscode.window.showInformationMessage("Open a .feature file to debug it.");
                return false;
            }
            if (await isDeletedWorkspaceFeatureFile(finalUri)) {
                vscode.window.showWarningMessage(`Source feature file no longer exists on disk: ${getUriBaseName(finalUri)}.`);
                return false;
            }
            if (!onEvent) {
                const fw = await resolveCommandFrameworkForUri(finalUri, configService, pytestBddEditor);
                if (fw !== 'behave') {
                    if (testController) {
                        const res = await testController.debugTarget(finalUri, undefined);
                        if (!res.executed && res.reason) {
                            vscode.window.showWarningMessage(res.reason);
                        }
                        return res.executed;
                    }
                    vscode.window.showWarningMessage(
                        fw === 'ambiguous'
                            ? 'Framework ownership is ambiguous for this feature. Set "gherkinPowerTools.framework" explicitly before debugging.'
                            : 'pytest-bdd debugging requires the Test Explorer controller. Debug this feature from the Testing view.'
                    );
                    return false;
                }
            }
            return debugBehave(finalUri, undefined, configService, onEvent, token, preSnapshottedAdditionalArgs);
        }),

        // "Edit Test Arguments…" button in the Testing panel toolbar (edit-only, never triggers a run)
        vscode.commands.registerCommand('gherkinPowerTools.testExplorerEditAndRun', async () => {
            await editExecutionArgsForTarget(undefined, configService, pytestBddEditor);
        }),

        // Refactoring commands
        vscode.commands.registerCommand('gherkinPowerTools.refactor.extractStep', async (token?: vscode.CancellationToken) => {
            if (token?.isCancellationRequested) return;
            if (!checkWorkspaceTrust('refactoring')) return;
            const editor = vscode.window.activeTextEditor;
            if (!editor) return;
            const sourceDoc = editor.document;
            const initialDocVersion = sourceDoc.version;
            const initialSelection = editor.selection;
            const isStaleOrCancelled = (): boolean =>
                Boolean(token?.isCancellationRequested) ||
                Boolean(sourceDoc.isClosed) ||
                (initialDocVersion !== undefined && sourceDoc.version !== initialDocVersion);

            // Provide a basic UX via prompts, real implementations would use QuickPicks or input boxes.
            const newName = await vscode.window.showInputBox({ prompt: 'Enter new step name (without Given/When/Then)' });
            if (!newName || token?.isCancellationRequested) return;
            if (sourceDoc.isClosed || (initialDocVersion !== undefined && sourceDoc.version !== initialDocVersion)) {
                vscode.window.showWarningMessage('Step extraction aborted because the source document changed.');
                return;
            }

            const foundTargetUris = token
                ? await vscode.workspace.findFiles('**/steps/*.py', '**/node_modules/**', undefined, token)
                : await vscode.workspace.findFiles('**/steps/*.py', '**/node_modules/**');
            const scopePredicate = createWorkspaceScopePredicate(sourceDoc.uri);
            const targetUris = scopePredicate ? foundTargetUris.filter(scopePredicate) : foundTargetUris;
            if (token?.isCancellationRequested) return;
            if (sourceDoc.isClosed || (initialDocVersion !== undefined && sourceDoc.version !== initialDocVersion)) {
                vscode.window.showWarningMessage('Step extraction aborted because the source document changed.');
                return;
            }
            if (targetUris.length === 0) {
                vscode.window.showErrorMessage('No Python step definition files found.');
                return;
            }
            const targetOptions = targetUris.map(uri => ({ label: SourceLocationPresenter.formatShort(uri), uri }));
            const selectedTarget = await vscode.window.showQuickPick(targetOptions, { placeHolder: 'Select target file' });
            if (!selectedTarget || token?.isCancellationRequested) return;
            if (sourceDoc.isClosed || (initialDocVersion !== undefined && sourceDoc.version !== initialDocVersion)) {
                vscode.window.showWarningMessage('Step extraction aborted because the source document changed.');
                return;
            }

            const edit = await refactoringService.extractStep(sourceDoc, initialSelection, newName, selectedTarget.uri, token);
            if (!edit || isStaleOrCancelled()) {
                if (!token?.isCancellationRequested && (sourceDoc.isClosed || (initialDocVersion !== undefined && sourceDoc.version !== initialDocVersion))) {
                    vscode.window.showWarningMessage('Step extraction aborted because the source document changed.');
                }
                return;
            }

            let applied = false;
            try {
                applied = await vscode.workspace.applyEdit(edit);
            } catch (err) {
                vscode.window.showErrorMessage(`Failed to apply step extraction edit: ${err instanceof Error ? err.message : String(err)}`);
                return;
            }
            if (applied) {
                await sourceDoc.save();
                const targetDoc = await vscode.workspace.openTextDocument(selectedTarget.uri);
                await targetDoc.save();
                if (typeof symbolCache?.updateFile === 'function') {
                    await symbolCache.updateFile(selectedTarget.uri);
                }
                if (typeof eventBus?.publish === 'function') {
                    eventBus.publish({ type: 'stepFileChanged', uri: selectedTarget.uri });
                }
            } else {
                vscode.window.showWarningMessage('Could not apply step extraction edit. The document may be read-only or have changed.');
            }
        }),

        vscode.commands.registerCommand('gherkinPowerTools.refactor.renameStep', async () => {
            if (!checkWorkspaceTrust('refactoring')) return;
            await vscode.commands.executeCommand('editor.action.rename');
        })
    ];
}
