import * as vscode from 'vscode';
import { dialectService } from './dialect';
import { WorkspaceEventBus } from './eventBus';

/**
 * Custom Syntax Highlighter for Gherkin documents.
 * Dynamically detects the language and highlights keywords with custom colors.
 */
export class GherkinHighlighter {
    private eventBus?: WorkspaceEventBus;
    private eventBusDisposable?: vscode.Disposable;

    /**
     * Subscribes to the Workspace Event Bus to receive file system and editor changes.
     * This service relies on the Event Bus for lifecycle updates rather than direct API calls.
     */
    public setEventBus(eventBus: WorkspaceEventBus) {
        this.eventBus = eventBus;
        this.eventBusDisposable?.dispose();
        this.eventBusDisposable = this.eventBus.onEvent(e => {
            if (e.type === 'activeEditorChanged' && e.editor) {
                this.highlight(e.editor);
            } else if (e.type === 'textDocumentChanged') {
                this.highlightVisibleEditorsForDocument(e.event.document);
            }
        });
    }

    /**
     * Re-highlights every visible editor displaying `document` (falling back to the active
     * editor when `visibleEditors` does not list it). Prevents stale keyword decorations in
     * unfocused split panes after cross-file edits such as Rename Step.
     */
    public highlightVisibleEditorsForDocument(
        document: vscode.TextDocument,
        visibleEditors: readonly vscode.TextEditor[] = vscode.window.visibleTextEditors,
        activeEditor: vscode.TextEditor | undefined = vscode.window.activeTextEditor
    ): void {
        const changedUri = document.uri.toString();
        const matchingEditors = visibleEditors.filter(
            editor => editor.document === document || editor.document.uri.toString() === changedUri
        );
        if (matchingEditors.length > 0) {
            for (const editor of matchingEditors) {
                this.highlight(editor);
            }
            return;
        }
        if (activeEditor && (activeEditor.document === document || activeEditor.document.uri.toString() === changedUri)) {
            this.highlight(activeEditor);
        }
    }

    private structureDecoration: vscode.TextEditorDecorationType;
    private actionDecoration: vscode.TextEditorDecorationType;
    private tagDecoration: vscode.TextEditorDecorationType;

    constructor() {
        // ClosedClosed prevents decorations from stretching into adjacent text during cross-file edits (e.g. Rename Step).
        // Professional VS Code Native Purple for Structure
        this.structureDecoration = vscode.window.createTextEditorDecorationType({
            color: '#C586C0',
            fontWeight: 'bold',
            rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
        });

        // Professional VS Code Native Blue for Actions
        this.actionDecoration = vscode.window.createTextEditorDecorationType({
            color: '#569CD6',
            fontWeight: 'bold',
            rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
        });

        // Professional VS Code Native Cyan for Tags
        this.tagDecoration = vscode.window.createTextEditorDecorationType({
            color: '#4EC9B0',
            fontStyle: 'italic',
            rangeBehavior: vscode.DecorationRangeBehavior.ClosedClosed
        });
    }

    /**
     * Highlights the active text editor.
     * @param editor The VS Code text editor to highlight.
     */
    public highlight(editor: vscode.TextEditor | undefined) {
        if (!editor || !editor.document) {
            return;
        }

        const document = editor.document;
        if (document.languageId !== 'feature' && document.languageId !== 'gherkin') {
            return;
        }

        const dialect = dialectService.getDialect(document);
        const structureRegex = dialectService.getStructureRegex(dialect);
        const actionRegex = dialectService.getStepRegex(dialect);

        const structureRanges: vscode.Range[] = [];
        const actionRanges: vscode.Range[] = [];
        const tagRanges: vscode.Range[] = [];

        const text = document.getText();
        const lines = text.split(/\r?\n/);

        for (let i = 0; i < lines.length; i++) {
            const line = lines[i];
            const trimmedLine = line.trim();

            if (trimmedLine === '') continue;

            // Check Tags
            if (trimmedLine.startsWith('@')) {
                const words = line.split(/\s+/);
                let currentPos = 0;
                for (const word of words) {
                    if (word.startsWith('@')) {
                        const start = line.indexOf(word, currentPos);
                        const end = start + word.length;
                        tagRanges.push(new vscode.Range(i, start, i, end));
                        currentPos = end;
                    }
                }
                continue; // Tags line won't have keywords
            }

            // Check Structure Keywords
            const structureMatch = trimmedLine.match(structureRegex);
            if (structureMatch) {
                const keyword = structureMatch[1];
                const start = line.indexOf(keyword);
                const end = start + keyword.length;
                structureRanges.push(new vscode.Range(i, start, i, end));
                continue;
            }

            // Check Action Keywords
            const actionMatch = trimmedLine.match(actionRegex);
            if (actionMatch) {
                const keyword = actionMatch[1].trimEnd(); // Just the word, not the trailing space
                const start = line.indexOf(keyword);
                const end = start + keyword.length;
                actionRanges.push(new vscode.Range(i, start, i, end));
            }
        }

        editor.setDecorations(this.structureDecoration, structureRanges);
        editor.setDecorations(this.actionDecoration, actionRanges);
        editor.setDecorations(this.tagDecoration, tagRanges);
    }

    /**
     * Disposes the decorations to prevent memory leaks.
     */
    public dispose() {
        this.eventBusDisposable?.dispose();
        this.structureDecoration.dispose();
        this.actionDecoration.dispose();
        this.tagDecoration.dispose();
    }
}
