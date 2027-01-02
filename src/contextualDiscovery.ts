import * as vscode from 'vscode';
import { GherkinPowerToolsCommands } from './commands';
import { WorkspaceGraph } from './graph';
import { logger } from './logger';
import { RULES_REGISTRY } from './rules';
import { ResourceIdentity } from './utils/resourceIdentity';
import { isWorkspaceTrusted, requireWorkspaceTrust } from './utils/workspaceTrust';

const EXTENSION_UNDEFINED_STEP_SOURCES = new Set<string>([
    'Gherkin Definition',
    'Gherkin PowerTools'
]);

const EXTENSION_FORMAT_SOURCES = new Set<string>([
    'Gherkin PowerTools',
    'Gherkin Semantic',
    'Gherkin Parser'
]);

const UNDEFINED_STEP_CODES = new Set<string>(
    ['undefined-step', ...(RULES_REGISTRY['undefined-step']?.aliases ?? [])].map(code => code.toLowerCase())
);

const FORMAT_RULE_CODES = new Set<string>(
    ['inconsistent-formatting', ...(RULES_REGISTRY['inconsistent-formatting']?.aliases ?? [])].map(code => code.toLowerCase())
);

export interface DocumentRecommendationOrigin {
    readonly uri: vscode.Uri;
    readonly version: number;
    readonly range: vscode.Range;
    readonly ruleCode: string;
}

export type DocumentContextValidationResult =
    | { readonly status: 'valid'; readonly document: vscode.TextDocument; readonly editor: vscode.TextEditor }
    | { readonly status: 'different-editor'; readonly document: vscode.TextDocument }
    | { readonly status: 'modified'; readonly document: vscode.TextDocument }
    | { readonly status: 'closed' };

/**
 * Extracts a stable string rule identifier from all VS Code `Diagnostic.code`
 * shapes supported by this extension (`string`, `number`, or `{ value, target }`).
 */
export function extractDiagnosticCode(code: vscode.Diagnostic['code']): string | undefined {
    if (typeof code === 'string') {
        const trimmed = code.trim();
        return trimmed.length > 0 ? trimmed : undefined;
    }
    if (typeof code === 'number') {
        return String(code);
    }
    if (code && typeof code === 'object' && 'value' in code) {
        const raw = (code as { value?: unknown }).value;
        if (typeof raw === 'string') {
            const trimmed = raw.trim();
            return trimmed.length > 0 ? trimmed : undefined;
        }
        if (typeof raw === 'number') {
            return String(raw);
        }
    }
    return undefined;
}

/**
 * Returns true only for undefined-step diagnostics emitted by this extension
 * with a stable rule code (independent of localized or formatted message text).
 */
export function isUndefinedStepDiagnostic(diagnostic: vscode.Diagnostic): boolean {
    if (typeof diagnostic.source !== 'string' || !EXTENSION_UNDEFINED_STEP_SOURCES.has(diagnostic.source)) {
        return false;
    }
    const code = extractDiagnosticCode(diagnostic.code);
    return code !== undefined && UNDEFINED_STEP_CODES.has(code.toLowerCase());
}

/**
 * Returns true only for formatting diagnostics emitted by this extension
 * with a stable formatting rule code (ignoring diagnostics from other extensions
 * or unrelated extension rules).
 */
export function isFormattingDiagnostic(diagnostic: vscode.Diagnostic): boolean {
    if (typeof diagnostic.source !== 'string' || !EXTENSION_FORMAT_SOURCES.has(diagnostic.source)) {
        return false;
    }
    const code = extractDiagnosticCode(diagnostic.code);
    return code !== undefined && FORMAT_RULE_CODES.has(code.toLowerCase());
}

function hasExplicitSingleStepArgs(args: unknown[] | undefined): boolean {
    return Array.isArray(args) && typeof args[0] === 'string' && args[0].trim().length > 0;
}

function hasExplicitBatchStepArgs(args: unknown[] | undefined): boolean {
    return Array.isArray(args) && Array.isArray(args[0]) && args[0].length > 0;
}

function isRawCommandItem(item: vscode.CodeAction | vscode.Command): item is vscode.Command {
    return typeof item === 'object' && item !== null && 'command' in item && typeof item.command === 'string';
}

export interface SelectedStepGenerationAction {
    readonly title: string;
    readonly edit?: vscode.WorkspaceEdit;
    readonly command?: vscode.Command;
    readonly disabled?: { readonly reason: string };
}

/**
 * Selects a real step-generation Quick Fix returned by VS Code's Code Action
 * provider for either Behave or pytest-bdd. Never selects suppressions,
 * keyword rewrites, or parameterless step-creation commands that would guess
 * from the active cursor.
 */
export function selectStepGenerationCodeAction(
    actions: ReadonlyArray<vscode.CodeAction | vscode.Command> | undefined
): SelectedStepGenerationAction | undefined {
    if (!Array.isArray(actions) || actions.length === 0) {
        return undefined;
    }

    const candidates: Array<{ action: SelectedStepGenerationAction; priority: number }> = [];

    for (const item of actions) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        if (isRawCommandItem(item)) {
            if (
                item.command === GherkinPowerToolsCommands.createStepDefinition.id &&
                hasExplicitSingleStepArgs(item.arguments)
            ) {
                candidates.push({ action: { title: item.title, command: item }, priority: 1 });
                continue;
            }
            if (
                item.command === GherkinPowerToolsCommands.createAllMissingStepDefinitions.id &&
                hasExplicitBatchStepArgs(item.arguments)
            ) {
                candidates.push({ action: { title: item.title, command: item }, priority: 2 });
            }
            continue;
        }

        const cmd = item.command;
        const title = item.title || '';

        if (title.startsWith('Create pytest-bdd step definition') && (item.edit || item.disabled)) {
            candidates.push({ action: item, priority: 1 });
            continue;
        }
        if (
            cmd?.command === GherkinPowerToolsCommands.createStepDefinition.id &&
            hasExplicitSingleStepArgs(cmd.arguments)
        ) {
            candidates.push({ action: item, priority: 1 });
            continue;
        }
        if (
            title.startsWith('Create all ') &&
            title.includes('pytest-bdd step definitions') &&
            (item.edit || item.disabled)
        ) {
            candidates.push({ action: item, priority: 2 });
            continue;
        }
        if (
            cmd?.command === GherkinPowerToolsCommands.createAllMissingStepDefinitions.id &&
            hasExplicitBatchStepArgs(cmd.arguments)
        ) {
            candidates.push({ action: item, priority: 2 });
        }
    }

    if (candidates.length === 0) {
        return undefined;
    }

    candidates.sort((a, b) => {
        const aDisabled = a.action.disabled ? 1 : 0;
        const bDisabled = b.action.disabled ? 1 : 0;
        if (aDisabled !== bDisabled) {
            return aDisabled - bDisabled;
        }
        return a.priority - b.priority;
    });

    return candidates[0].action;
}

function cloneRange(range: vscode.Range | undefined): vscode.Range {
    if (!range || !range.start || !range.end) {
        return new vscode.Range(0, 0, 0, 0);
    }
    return new vscode.Range(
        Math.max(0, range.start.line),
        Math.max(0, range.start.character),
        Math.max(0, range.end.line),
        Math.max(0, range.end.character)
    );
}

function clampRangeToDocument(document: vscode.TextDocument, range: vscode.Range): vscode.Range {
    if (typeof document.lineCount !== 'number' || document.lineCount <= 0) {
        return new vscode.Range(0, 0, 0, 0);
    }
    const maxLine = document.lineCount - 1;
    const startLine = Math.min(Math.max(0, range.start.line), maxLine);
    const endLine = Math.min(Math.max(startLine, range.end.line), maxLine);
    const startLineLen = typeof document.lineAt === 'function' ? document.lineAt(startLine).text.length : range.start.character;
    const endLineLen = typeof document.lineAt === 'function' ? document.lineAt(endLine).text.length : range.end.character;
    const startChar = Math.min(Math.max(0, range.start.character), startLineLen);
    const endChar = Math.min(Math.max(0, range.end.character), endLineLen);
    return new vscode.Range(startLine, startChar, endLine, endChar);
}

function getDisplayFileName(uri: vscode.Uri): string {
    const raw = uri.path || uri.fsPath || uri.toString();
    const parts = raw.split(/[\\/]/).filter(Boolean);
    return parts.length > 0 ? parts[parts.length - 1] : raw;
}

export class ContextualFeatureDiscoveryService implements vscode.Disposable {
    private context: vscode.ExtensionContext;
    private graph: WorkspaceGraph;

    // Lifecycle management
    private disposables: vscode.Disposable[] = [];
    private disposeCts = new vscode.CancellationTokenSource();

    // In-memory set to prevent spamming within the same session if they don't click "Don't show again"
    private sessionDismissed = new Set<string>();

    constructor(context: vscode.ExtensionContext, graph: WorkspaceGraph) {
        this.context = context;
        this.graph = graph;

        this.disposables.push(
            vscode.workspace.onDidSaveTextDocument(this.onDidSaveTextDocument.bind(this)),
            vscode.window.onDidChangeActiveTextEditor(this.onDidChangeActiveTextEditor.bind(this))
        );
    }

    public dispose() {
        this.disposeCts.cancel();
        this.disposeCts.dispose();
        this.disposables.forEach(d => d.dispose());
        this.disposables = [];
    }

    public async reset() {
        this.sessionDismissed.clear();
        const ruleIds = ['formatterRule', 'generateStepRule', 'dashboardRule', 'commandCenterRule'];
        for (const ruleId of ruleIds) {
            await this.context.globalState.update(`discovery.${ruleId}.dismissed`, undefined);
        }
    }

    private isGherkinDocument(document: vscode.TextDocument): boolean {
        return document.languageId === 'feature' || document.languageId === 'gherkin';
    }

    private hasBeenShown(ruleId: string): boolean {
        if (this.sessionDismissed.has(ruleId)) {
            return true;
        }
        return this.context.globalState.get<boolean>(`discovery.${ruleId}.dismissed`, false);
    }

    private findOpenDocument(uri: vscode.Uri): vscode.TextDocument | undefined {
        const docs = vscode.workspace.textDocuments || [];
        const fromWorkspace = docs.find(doc => !doc.isClosed && ResourceIdentity.areEqual(doc.uri, uri));
        if (fromWorkspace) {
            return fromWorkspace;
        }
        const activeDoc = vscode.window.activeTextEditor?.document;
        if (activeDoc && !activeDoc.isClosed && ResourceIdentity.areEqual(activeDoc.uri, uri)) {
            return activeDoc;
        }
        return undefined;
    }

    private validateDocumentOrigin(origin: DocumentRecommendationOrigin): DocumentContextValidationResult {
        const openDoc = this.findOpenDocument(origin.uri);
        if (!openDoc) {
            return { status: 'closed' };
        }
        if (typeof openDoc.version === 'number' && openDoc.version !== origin.version) {
            return { status: 'modified', document: openDoc };
        }
        const activeEditor = vscode.window.activeTextEditor;
        if (!activeEditor || activeEditor.document.isClosed || !ResourceIdentity.areEqual(activeEditor.document.uri, origin.uri)) {
            return { status: 'different-editor', document: openDoc };
        }
        if (typeof activeEditor.document.version === 'number' && activeEditor.document.version !== origin.version) {
            return { status: 'modified', document: activeEditor.document };
        }
        return { status: 'valid', document: activeEditor.document, editor: activeEditor };
    }

    private async handleStaleDocumentContext(
        actionTitle: string,
        origin: DocumentRecommendationOrigin,
        validation: Exclude<DocumentContextValidationResult, { status: 'valid' }>
    ): Promise<void> {
        const fileName = getDisplayFileName(origin.uri);
        const lineNumber = origin.range.start.line + 1;
        let message: string;
        let returnButton: string;

        if (validation.status === 'closed') {
            message = `"${actionTitle}" applies to "${fileName}" (line ${lineNumber}), which is no longer open.`;
            returnButton = `Reopen ${fileName}`;
        } else if (validation.status === 'modified') {
            message = `"${actionTitle}" applies to an earlier version of "${fileName}" (line ${lineNumber}) that has since been edited.`;
            returnButton = `Return to ${fileName}`;
        } else {
            message = `"${actionTitle}" applies to "${fileName}" (line ${lineNumber}), which is no longer the active editor.`;
            returnButton = `Return to ${fileName}`;
        }

        const choice = await vscode.window.showInformationMessage(message, returnButton, 'Cancel');
        if (this.disposeCts.token.isCancellationRequested || choice !== returnButton) {
            return;
        }

        try {
            const docToReveal =
                validation.status === 'closed'
                    ? await vscode.workspace.openTextDocument(origin.uri)
                    : validation.document;
            if (this.disposeCts.token.isCancellationRequested) {
                return;
            }
            const safeRange = clampRangeToDocument(docToReveal, origin.range);
            await vscode.window.showTextDocument(docToReveal, {
                selection: safeRange,
                preserveFocus: false
            });
        } catch (err) {
            const detail = err instanceof Error ? err.message : String(err);
            logger.warn(`ContextualFeatureDiscoveryService: failed to navigate to "${origin.uri.toString()}": ${detail}`);
            if (!this.disposeCts.token.isCancellationRequested) {
                void vscode.window.showWarningMessage(`Could not open "${fileName}": ${detail}`);
            }
        }
    }

    private async promptRecommendation(
        ruleId: string,
        message: string,
        actionTitle: string,
        onAccept: () => Promise<void>
    ): Promise<void> {
        if (this.hasBeenShown(ruleId)) {
            return;
        }

        // Add to session dismissed immediately so we don't show it twice concurrently
        this.sessionDismissed.add(ruleId);

        const tryIt = `Try it (${actionTitle})`;
        const dontShowAgain = "Don't show again";

        const selection = await vscode.window.showInformationMessage(message, tryIt, dontShowAgain);

        if (this.disposeCts.token.isCancellationRequested) {
            return;
        }

        if (selection === tryIt) {
            try {
                await onAccept();
            } catch (err) {
                const detail = err instanceof Error ? err.message : String(err);
                logger.warn(
                    `ContextualFeatureDiscoveryService: failed to execute action "${actionTitle}": ${detail}`
                );
                if (!this.disposeCts.token.isCancellationRequested) {
                    void vscode.window.showWarningMessage(
                        `Could not open "${actionTitle}": ${detail}`
                    );
                }
            }
        } else if (selection === dontShowAgain) {
            await this.context.globalState.update(`discovery.${ruleId}.dismissed`, true);
        }
    }

    private async showRecommendation(ruleId: string, message: string, actionTitle: string, commandId: string, args?: any[]) {
        await this.promptRecommendation(ruleId, message, actionTitle, async () => {
            if (args) {
                await vscode.commands.executeCommand(commandId, ...args);
            } else {
                await vscode.commands.executeCommand(commandId);
            }
        });
    }

    private async showDocumentRecommendation(
        ruleId: string,
        message: string,
        actionTitle: string,
        origin: DocumentRecommendationOrigin,
        onValidContext: (document: vscode.TextDocument) => Promise<void>
    ): Promise<void> {
        await this.promptRecommendation(ruleId, message, actionTitle, async () => {
            const validation = this.validateDocumentOrigin(origin);
            if (validation.status !== 'valid') {
                await this.handleStaleDocumentContext(actionTitle, origin, validation);
                return;
            }
            await onValidContext(validation.document);
        });
    }

    private async executeFormatForDocument(
        document: vscode.TextDocument,
        origin: DocumentRecommendationOrigin
    ): Promise<void> {
        if (this.disposeCts.token.isCancellationRequested || document.isClosed || document.version !== origin.version) {
            return;
        }
        await vscode.commands.executeCommand('editor.action.formatDocument');
    }

    private async executeGenerateStepForDocument(
        document: vscode.TextDocument,
        origin: DocumentRecommendationOrigin
    ): Promise<void> {
        if (!requireWorkspaceTrust('step_generation')) {
            return;
        }

        const safeRange = clampRangeToDocument(document, origin.range);
        const rawActions = await vscode.commands.executeCommand<Array<vscode.CodeAction | vscode.Command>>(
            'vscode.executeCodeActionProvider',
            document.uri,
            safeRange,
            vscode.CodeActionKind.QuickFix.value
        );

        if (this.disposeCts.token.isCancellationRequested) {
            return;
        }

        // Re-verify document identity and version after awaiting provider resolution
        const postValidation = this.validateDocumentOrigin(origin);
        if (postValidation.status !== 'valid') {
            await this.handleStaleDocumentContext('Generate Step', origin, postValidation);
            return;
        }

        const selectedAction = selectStepGenerationCodeAction(rawActions);
        const fileName = getDisplayFileName(origin.uri);
        const lineNumber = origin.range.start.line + 1;

        if (!selectedAction) {
            void vscode.window.showWarningMessage(
                `No step-generation Quick Fix is available for "${fileName}" at line ${lineNumber}. Check the step diagnostic or open Quick Fix (Ctrl+.).`
            );
            return;
        }

        if (selectedAction.disabled) {
            void vscode.window.showWarningMessage(
                selectedAction.disabled.reason || `Step generation is currently disabled for "${fileName}".`
            );
            return;
        }

        if (!requireWorkspaceTrust('step_generation')) {
            return;
        }

        if (selectedAction.edit) {
            const applied = await vscode.workspace.applyEdit(selectedAction.edit);
            if (!applied && !this.disposeCts.token.isCancellationRequested) {
                void vscode.window.showWarningMessage(
                    `Could not apply step-generation edits for "${fileName}".`
                );
                return;
            }
        }

        if (selectedAction.command) {
            const cmdId = selectedAction.command.command;
            const cmdArgs = selectedAction.command.arguments;
            if (cmdId === GherkinPowerToolsCommands.createStepDefinition.id && !hasExplicitSingleStepArgs(cmdArgs)) {
                void vscode.window.showWarningMessage(
                    `Skipped step generation for "${fileName}" because the Quick Fix did not provide an explicit step target.`
                );
                return;
            }
            if (cmdArgs && cmdArgs.length > 0) {
                await vscode.commands.executeCommand(cmdId, ...cmdArgs);
            } else {
                await vscode.commands.executeCommand(cmdId);
            }
        }
    }

    private onDidSaveTextDocument(document: vscode.TextDocument) {
        if (!this.isGherkinDocument(document)) { return; }

        this.checkFormatterRule(document);
        this.checkGenerateStepRule(document);
    }

    private onDidChangeActiveTextEditor(editor: vscode.TextEditor | undefined) {
        if (!editor) { return; }
        if (!this.isGherkinDocument(editor.document)) { return; }

        this.checkDashboardRule();
        this.checkCommandCenterRule();
    }

    private checkFormatterRule(document: vscode.TextDocument) {
        const ruleId = 'formatterRule';
        if (this.hasBeenShown(ruleId)) { return; }

        const diagnostics = vscode.languages.getDiagnostics(document.uri);
        const formatRelatedDiagnostics = diagnostics.filter(isFormattingDiagnostic);

        if (formatRelatedDiagnostics.length >= 3) {
            const firstDiag = formatRelatedDiagnostics[0];
            const origin: DocumentRecommendationOrigin = {
                uri: document.uri,
                version: document.version,
                range: cloneRange(firstDiag.range),
                ruleCode: extractDiagnosticCode(firstDiag.code) ?? 'inconsistent-formatting'
            };
            void this.showDocumentRecommendation(
                ruleId,
                "Tip: You can automatically format Gherkin files to fix spacing and indentation.",
                "Format Document",
                origin,
                targetDoc => this.executeFormatForDocument(targetDoc, origin)
            );
        }
    }

    private checkGenerateStepRule(document: vscode.TextDocument) {
        const ruleId = 'generateStepRule';
        if (this.hasBeenShown(ruleId)) { return; }
        if (!isWorkspaceTrusted()) { return; }

        const diagnostics = vscode.languages.getDiagnostics(document.uri);
        const undefinedSteps = diagnostics.filter(isUndefinedStepDiagnostic);

        if (undefinedSteps.length >= 2) {
            const firstDiag = undefinedSteps[0];
            const origin: DocumentRecommendationOrigin = {
                uri: document.uri,
                version: document.version,
                range: cloneRange(firstDiag.range),
                ruleCode: extractDiagnosticCode(firstDiag.code) ?? 'undefined-step'
            };
            void this.showDocumentRecommendation(
                ruleId,
                "Tip: You can automatically generate Python step definitions using Quick Fix (Code Actions) or from the Command Palette.",
                "Generate Step",
                origin,
                targetDoc => this.executeGenerateStepForDocument(targetDoc, origin)
            );
        }
    }

    private checkDashboardRule() {
        const ruleId = 'dashboardRule';
        if (this.hasBeenShown(ruleId)) { return; }

        const nodes = this.graph.currentGeneration.getAllNodes();
        const features = nodes.filter(n => n.type === 'Feature');

        if (features.length >= 5) {
            void this.showRecommendation(
                ruleId,
                "Tip: View metrics and unused steps for your project in the Gherkin PowerTools Dashboard.",
                "Open Dashboard",
                GherkinPowerToolsCommands.showGherkinHealth.id
            );
        }
    }

    private checkCommandCenterRule() {
        const ruleId = 'commandCenterRule';
        if (this.hasBeenShown(ruleId)) { return; }

        // Trigger on first open of a Gherkin file if they haven't seen it
        void this.showRecommendation(
            ruleId,
            "Tip: Access all Gherkin PowerTools features quickly from the Command Center.",
            "Open Command Center",
            GherkinPowerToolsCommands.commandCenter.id
        );
    }
}
