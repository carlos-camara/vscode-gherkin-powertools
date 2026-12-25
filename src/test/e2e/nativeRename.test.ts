import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';

async function waitForCondition(
    predicate: () => boolean | Promise<boolean>,
    timeoutMs: number = 6000,
    intervalMs: number = 150
): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await predicate()) {
            return true;
        }
        await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
    return Boolean(await predicate());
}

suite('Native Rename E2E Test Suite', () => {
    let document: vscode.TextDocument;

    setup(async () => {
        // Open a feature file to trigger activation and initialize caches
        const featureUri = vscode.Uri.file(path.join(__dirname, '../../../src/test/fixtures/behave/features/hello.feature'));
        document = await vscode.workspace.openTextDocument(featureUri);
        await vscode.window.showTextDocument(document);

        // Wait deterministically until step definition indexing resolves line 2 of hello.feature
        await waitForCondition(async () => {
            const defs = await vscode.commands.executeCommand<vscode.Location[]>(
                'vscode.executeDefinitionProvider',
                document.uri,
                new vscode.Position(2, 12)
            );
            return Array.isArray(defs) && defs.length > 0;
        });
    });

    test('native rename command (vscode.executeDocumentRenameProvider) returns WorkspaceEdit for a valid step', async () => {
        const position = new vscode.Position(2, 12);
        const newName = 'I have a hardened execution environment';

        const edit = await vscode.commands.executeCommand<vscode.WorkspaceEdit>(
            'vscode.executeDocumentRenameProvider',
            document.uri,
            position,
            newName
        );

        assert.ok(edit, 'A WorkspaceEdit should be returned by the native rename provider');
        assert.ok(edit.entries().length > 0, 'WorkspaceEdit should contain concrete edits for feature and step definition');
    });
});
