import * as vscode from 'vscode';

import { dialectService } from '../dialect';
import { logger } from '../logger';

/**
 * Manages the state of VS Code context keys (e.g. for menu enablement).
 */
export class GherkinContextService implements vscode.Disposable {
    private disposables: vscode.Disposable[] = [];

    constructor() {
        this.disposables.push(
            vscode.window.onDidChangeActiveTextEditor(editor => {
                this.updateCursorContext(editor);
            }),
            vscode.window.onDidChangeTextEditorSelection(e => {
                this.updateCursorContext(e.textEditor);
            })
        );

        if (vscode.window.activeTextEditor) {
            this.updateCursorContext(vscode.window.activeTextEditor);
        }
    }

    private updateCursorContext(editor: vscode.TextEditor | undefined) {
        try {
            if (!editor || (editor.document.languageId !== 'feature' && editor.document.languageId !== 'gherkin')) {
                vscode.commands.executeCommand('setContext', 'gherkinPowerTools.isCursorOnStep', false);
                return;
            }
            if (!editor.selection || !editor.selection.active) return;
            const rawLine = editor.document.lineAt(editor.selection.active.line).text;
            const dialect = dialectService.getDialect(editor.document);
            const isStep = dialectService.getStepRegex(dialect).test(rawLine);
            vscode.commands.executeCommand('setContext', 'gherkinPowerTools.isCursorOnStep', isStep);
        } catch (e) {
            logger.debug(`Error updating cursor context: ${e}`);
        }
    }

    dispose() {
        this.disposables.forEach(d => d.dispose());
    }
}
