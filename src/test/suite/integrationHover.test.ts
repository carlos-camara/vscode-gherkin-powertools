import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';

suite('Integration Test Suite', () => {
    test('Hover and Definition handle colonless feature files cleanly without throwing or leaking temp fixtures', async () => {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0].uri.fsPath;
        if (!workspaceFolder) {
            throw new Error('No workspace folder');
        }

        const featurePath = path.join(workspaceFolder, 'test_no_colon.feature');
        const pyPath = path.join(workspaceFolder, 'test_steps.py');

        try {
            fs.writeFileSync(
                featurePath,
                'Feature Linter testing\nScenario Missing colon\nGiven a step\nAnd another step\n',
                'utf8'
            );
            fs.writeFileSync(
                pyPath,
                "from behave import given\n@given('a step')\ndef step_impl(context):\n    pass\n@given('another step')\ndef step_impl_2(context):\n    pass\n",
                'utf8'
            );

            const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(featurePath));
            await vscode.window.showTextDocument(doc);

            const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
                'vscode.executeHoverProvider',
                doc.uri,
                new vscode.Position(2, 6)
            );
            const defs = await vscode.commands.executeCommand<vscode.Location[]>(
                'vscode.executeDefinitionProvider',
                doc.uri,
                new vscode.Position(2, 6)
            );

            assert.ok(Array.isArray(hovers), 'Hover provider must return an array even for colonless feature syntax');
            assert.ok(Array.isArray(defs), 'Definition provider must return an array even for colonless feature syntax');
            assert.strictEqual(doc.lineAt(2).text, 'Given a step');
        } finally {
            if (fs.existsSync(featurePath)) {
                fs.unlinkSync(featurePath);
            }
            if (fs.existsSync(pyPath)) {
                fs.unlinkSync(pyPath);
            }
        }
    }).timeout(10000);
});
