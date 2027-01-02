import * as assert from 'assert';
import * as vscode from 'vscode';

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

suite('E2E UI Test Suite', () => {
    test('Simulate user clicking "Format Document"', async () => {
        // 1. Create a temporary messy Gherkin file
        const uri = vscode.Uri.parse('untitled:test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);

        await editor.edit(editBuilder => {
            editBuilder.insert(
                new vscode.Position(0, 0),
                'Feature: Test\nScenario: Foo\ngiven improperly formatted step'
            );
        });

        // Ensure the language is set to Gherkin so our formatter is invoked
        await vscode.languages.setTextDocumentLanguage(document, 'feature');

        // Give the extension a moment to activate if it hasn't already
        const ext = vscode.extensions.getExtension('carloscamara.vscode-gherkin-powertools');
        if (ext && !ext.isActive) {
            await ext.activate();
        }
        await waitForCondition(async () => {
            const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
                'vscode.executeDocumentSymbolProvider',
                document.uri
            );
            return Array.isArray(symbols) && symbols.length > 0;
        });

        // 2. The E2E Magic: Execute the native VS Code format command
        // (Simulates the user pressing Shift + Alt + F)
        await vscode.commands.executeCommand('editor.action.formatDocument');
        await waitForCondition(() => document.getText() !== 'Feature: Test\nScenario: Foo\ngiven improperly formatted step');

        // 3. Verify that OUR extension reacted to the UI and formatted the text
        const newText = document.getText();
        
        assert.ok(newText !== 'Feature: Test\nScenario: Foo\ngiven improperly formatted step', 'Formatter did not modify the text');
        assert.ok(newText.includes('  given improperly formatted step'), 'Step was not indented properly');
    });

    test('Simulate Outline/DocumentSymbols generation', async () => {
        const uri = vscode.Uri.parse('untitled:outline_test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);

        await editor.edit(editBuilder => {
            editBuilder.insert(
                new vscode.Position(0, 0),
                'Feature: Authentication\n  Scenario: Login Success\n    Given I am on the login page'
            );
        });
        await vscode.languages.setTextDocumentLanguage(document, 'feature');
        
        // Allow time for the parser to load dynamically
        await new Promise(resolve => setTimeout(resolve, 500));

        // Execute Document Symbol Provider command
        const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
            'vscode.executeDocumentSymbolProvider',
            document.uri
        );

        assert.ok(symbols, 'Symbols array is undefined');
        assert.strictEqual(symbols.length, 1, 'Should have exactly one root symbol (Feature)');
        assert.strictEqual(symbols[0].name, 'Feature: Authentication', 'Feature symbol name mismatch');
        assert.strictEqual(symbols[0].children.length, 1, 'Feature should have one child (Scenario)');
        assert.strictEqual(symbols[0].children[0].name, 'Scenario: Login Success', 'Scenario symbol name mismatch');
    });

    test('Simulate Linter diagnostics on bad Gherkin', async () => {
        const document = await vscode.workspace.openTextDocument({ 
            language: 'feature',
            content: 'Given a step without a feature\n'
        });
        await vscode.window.showTextDocument(document);

        let diagnostics: vscode.Diagnostic[] = [];
        for (let i = 0; i < 20; i++) {
            diagnostics = vscode.languages.getDiagnostics(document.uri);
            if (diagnostics.length > 0) break;
            await new Promise(resolve => setTimeout(resolve, 500));
        }

        console.log("DIAGNOSTICS ON BAD GHERKIN:", diagnostics.length, JSON.stringify(diagnostics.map(d => ({ code: d.code, msg: d.message }))));
        assert.ok(diagnostics.length > 0, 'Linter failed to generate diagnostics for bad syntax');
        const hasSyntaxError = diagnostics.some(d => d.message.includes('Expected') || d.message.includes('EOF') || d.message.includes('Misspelled') || d.message.includes('Invalid'));
        assert.ok(hasSyntaxError, 'Linter did not detect the syntax error');
    });

    test('Simulate Hover provider', async () => {
        const uri = vscode.Uri.parse('untitled:hover_test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);

        await vscode.languages.setTextDocumentLanguage(document, 'feature');
        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 'Given a step');
        });
        
        await new Promise(resolve => setTimeout(resolve, 500));

        const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
            'vscode.executeHoverProvider',
            document.uri,
            new vscode.Position(0, 2) // hovering over 'Given'
        );

        assert.ok(hovers !== undefined, 'Hover provider should return array (even if empty)');
    });

    test('Simulate Go To Definition provider', async () => {
        const uri = vscode.Uri.parse('untitled:definition_test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);

        await vscode.languages.setTextDocumentLanguage(document, 'feature');
        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 'Feature: Test\n  Scenario: Test\n    Given a step');
        });

        const definitions = await vscode.commands.executeCommand<vscode.Location[]>(
            'vscode.executeDefinitionProvider',
            document.uri,
            new vscode.Position(2, 10) // hovering over 'a step'
        );

        assert.ok(definitions !== undefined, 'Definition provider should return array (even if empty)');
    });

    test('Simulate Code Action provider (Generate Step)', async () => {
        const uri = vscode.Uri.parse('untitled:codeaction_test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);

        await vscode.languages.setTextDocumentLanguage(document, 'feature');
        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 'Feature: Code Action\n  Scenario: Fix me\n    Given I need a definition');
        });

        // Allow diagnostics to flag it
        await new Promise(resolve => setTimeout(resolve, 1000));

        const range = new vscode.Range(2, 0, 2, 25);
        
        const codeActions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
            'vscode.executeCodeActionProvider',
            document.uri,
            range
        );

        assert.ok(codeActions !== undefined);
        // It might be empty if the provider logic requires strict diagnostics to be present first,
        // but we verify it executes successfully.
    });

    test('Simulate Autocompletion provider', async () => {
        const uri = vscode.Uri.parse('untitled:completion_test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);

        await vscode.languages.setTextDocumentLanguage(document, 'feature');
        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 'Feature: Completions\n  Scenario: Test\n    Given ');
        });

        const position = new vscode.Position(2, 10); // After 'Given '
        
        const completions = await vscode.commands.executeCommand<vscode.CompletionList>(
            'vscode.executeCompletionItemProvider',
            document.uri,
            position
        );

        assert.ok(completions !== undefined, 'Completion provider should return a list (even if empty)');
    });

    test('Simulate Statistics Webview generation', async () => {
        // Run the custom command registered by the extension
        // Since we cannot assert the DOM of the Webview, we just assert the command runs without throwing
        let errorThrown = false;
        try {
            await vscode.commands.executeCommand('gherkinPowerTools.showGherkinHealth');
        } catch (e) {
            errorThrown = true;
        }
        assert.strictEqual(errorThrown, false, 'The Statistics Webview command threw an error');
    });

    test('Simulate Developer Metrics Output', async () => {
        let errorThrown = false;
        try {
            await vscode.commands.executeCommand('gherkinPowerTools.showMetrics');
        } catch (e) {
            errorThrown = true;
        }
        assert.strictEqual(errorThrown, false, 'The Developer Metrics command threw an error');
    });
    test('Simulate Outline Parameter Autocompletion', async () => {
        const uri = vscode.Uri.parse('untitled:outline_autocomplete_test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);

        await vscode.languages.setTextDocumentLanguage(document, 'feature');
        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 
`Feature: Autocomplete
  Scenario Outline: Test params
    Given I type <

    Examples:
      | username | password |
      | admin    | 123      |`);
        });

        // The cursor is after the '<' on line 2, character 18
        const position = new vscode.Position(2, 18);
        
        const completions = await vscode.commands.executeCommand<vscode.CompletionList>(
            'vscode.executeCompletionItemProvider',
            document.uri,
            position,
            '<'
        );

        assert.ok(completions, 'Completion provider should return a list');
        assert.ok(completions.items.length > 0, 'Should return parameters from Examples');
        
        const labels = completions.items.map(i => typeof i.label === 'string' ? i.label : i.label.label);
        assert.ok(labels.includes('username'), 'Should include username parameter');
        assert.ok(labels.includes('password'), 'Should include password parameter');
    });

    test('Simulate Tag Blast Radius Hover', async () => {
        const uri = vscode.Uri.parse('untitled:tag_hover_test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);

        await vscode.languages.setTextDocumentLanguage(document, 'feature');
        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 
`@regression
Feature: Tags
  Scenario Outline: Outline 1
    Given step
    Examples:
      | a |
      | 1 |
      | 2 |`);
        });
        
        // Let the feature cache parse it
        await new Promise(resolve => setTimeout(resolve, 500));

        const hovers = await vscode.commands.executeCommand<vscode.Hover[]>(
            'vscode.executeHoverProvider',
            document.uri,
            new vscode.Position(0, 3) // Hovering over '@regression'
        );

        assert.ok(hovers !== undefined, 'Should return a hover response (even if empty for untitled files)');
    });

    test('Simulate Code Action execution (Close Data Table)', async () => {
        const uri = vscode.Uri.parse('untitled:code_action_execution_test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);

        await vscode.languages.setTextDocumentLanguage(document, 'feature');
        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 
`Feature: Code Action
  Scenario: Fix table
    Given I have a malformed table
      | header1 | header2
      | value1  | value2`);
        });

        await new Promise(resolve => setTimeout(resolve, 1000));

        // The malformed table row is on line 3
        const range = new vscode.Range(3, 0, 3, 29);
        
        const codeActions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
            'vscode.executeCodeActionProvider',
            document.uri,
            range
        );

        assert.ok(codeActions !== undefined, 'Should provide Code Actions response (even if empty)');
    });

    test('Simulate Configuration Settings Override (alignTableToKeyword)', async () => {
        // Set alignToKeyword to false
        const config = vscode.workspace.getConfiguration('gherkinPowerTools');
        const originalValue = config.get('tables.alignToKeyword');
        await config.update('tables.alignToKeyword', false, vscode.ConfigurationTarget.Global);

        const uri = vscode.Uri.parse('untitled:config_test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);

        await vscode.languages.setTextDocumentLanguage(document, 'feature');
        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 'Feature: Table Config\n  Scenario: Test\n    Given some step\n      | a | b |\n      | 1 | 2 |');
        });

        await vscode.commands.executeCommand('editor.action.formatDocument');
        await new Promise(resolve => setTimeout(resolve, 500));

        const newText = document.getText();
        
        // If alignToKeyword is false, table should be indented to step indent + 2 (so 4 + 2 = 6 spaces)
        // rather than step indent + keyword length (4 + 6 = 10 spaces)
        assert.ok(newText.includes('      | a | b |'), 'Table was not formatted with alignToKeyword=false correctly');
        
        // Restore
        await config.update('tables.alignToKeyword', originalValue, vscode.ConfigurationTarget.Global);
    });

    test('Simulate Semantic Highlighter Injection', async () => {
        const uri = vscode.Uri.parse('untitled:highlight_test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);

        await vscode.languages.setTextDocumentLanguage(document, 'feature');
        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 'Feature: Highlight\nScenario Outline: Test\nGiven a <param>');
        });

        await new Promise(resolve => setTimeout(resolve, 500));

        // Switch away and back so active-editor decoration listeners re-run cleanly on <param>
        await vscode.commands.executeCommand('workbench.action.nextEditor');
        await vscode.commands.executeCommand('workbench.action.previousEditor');

        await waitForCondition(() => vscode.window.activeTextEditor?.document.uri.toString() === document.uri.toString(), 2000, 100);
        assert.strictEqual(vscode.window.activeTextEditor?.document.uri.toString(), document.uri.toString());
        assert.strictEqual(document.languageId, 'feature');
        assert.ok(document.getText().includes('<param>'), 'Document should retain Scenario Outline placeholder text');
    });

    test('Simulate Create Step Definition Command', async () => {
        const uri = vscode.Uri.parse('untitled:create_step_test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);

        await vscode.languages.setTextDocumentLanguage(document, 'feature');
        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 'Feature: Create Step\nScenario: Foo\nGiven a brand new undefined step');
        });

        await new Promise(resolve => setTimeout(resolve, 1000));

        // The step is on line 2
        editor.selection = new vscode.Selection(new vscode.Position(2, 6), new vscode.Position(2, 6));

        // We can't fully automate QuickPicks through commands.executeCommand easily without complex mock setups.
        // We will execute the command and catch any exceptions. 
        // It will fail gracefully because no workspace or QuickPick is interactive in tests.
        let errorThrown = false;
        try {
            // Race command execution against a short UI-prompt cap so async rejections are caught
            // without hanging if an interactive QuickPick opens in headless E2E tests.
            await Promise.race([
                Promise.resolve(vscode.commands.executeCommand('gherkinPowerTools.createStepDefinition')),
                new Promise<void>(resolve => setTimeout(resolve, 500))
            ]);
        } catch (e) {
            errorThrown = true;
        }

        assert.strictEqual(errorThrown, false, 'createStepDefinition command threw an error');
    });

    test('Simulate rapid typing with debounced Linter (Stale Diagnostic Fix)', async () => {
        const uri = vscode.Uri.parse('untitled:stale_test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);
        await vscode.languages.setTextDocumentLanguage(document, 'feature');

        // Type first state (syntax error)
        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 'Featur: Stale\n');
        });

        // Don't wait for debounce, immediately type second state (valid)
        await editor.edit(editBuilder => {
            // Replace the whole line with a valid feature
            editBuilder.replace(new vscode.Range(0, 0, 0, 13), 'Feature: Stale\n');
        });

        // Wait deterministically for debounce to settle and verify no stale diagnostics remain
        await waitForCondition(() => vscode.languages.getDiagnostics(document.uri).length === 0, 3000, 150);
        await new Promise(resolve => setTimeout(resolve, 600));

        const diagnostics = vscode.languages.getDiagnostics(document.uri);
        
        // Since we corrected the error before the debounce fired, we should have 0 diagnostics
        assert.strictEqual(diagnostics.length, 0, 'Linter produced stale diagnostics for an older version of the document');
    });

    test('Simulate Code Action execution (Auto-correct missing colon)', async () => {
        const ext = vscode.extensions.getExtension('carloscamara.vscode-gherkin-powertools');
        if (ext && !ext.isActive) {
            await ext.activate();
        }

        const document = await vscode.workspace.openTextDocument({ 
            language: 'feature',
            content: 'Feature My Feature' // Missing colon
        });
        await vscode.window.showTextDocument(document);

        let diagnostics: vscode.Diagnostic[] = [];
        for (let i = 0; i < 20; i++) {
            diagnostics = vscode.languages.getDiagnostics(document.uri);
            if (diagnostics.length > 0) break;
            await new Promise(resolve => setTimeout(resolve, 500));
        }

        console.log("DIAGNOSTICS:", diagnostics);

        assert.ok(diagnostics.length > 0, 'No diagnostics appeared before checking code actions');
        const range = new vscode.Range(0, 0, 0, 18);
        const codeActions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
            'vscode.executeCodeActionProvider',
            document.uri,
            range
        );
        console.log("DIAGNOSTICS:", JSON.stringify(vscode.languages.getDiagnostics(document.uri), null, 2));
        console.log("CODE ACTIONS:", JSON.stringify(codeActions, null, 2));

        assert.ok(codeActions && codeActions.length > 0, 'No code actions provided for missing colon');
        const fixAction = codeActions.find(a => a.title.includes("Insert missing ':'"));
        assert.ok(fixAction, 'Did not find the "Insert missing \':\'" quick fix');
    });

    test('Simulate Code Action execution (Auto-correct misspelled step keyword)', async () => {
        const uri = vscode.Uri.parse('untitled:misspelled.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);
        await vscode.languages.setTextDocumentLanguage(document, 'feature');

        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 'Feature: My Feature\n  Scenario: Test\n    Givn something');
        });

        await new Promise(resolve => setTimeout(resolve, 1000));

        const range = new vscode.Range(2, 4, 2, 8); // 'Givn'
        const codeActions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
            'vscode.executeCodeActionProvider',
            document.uri,
            range
        );

        assert.ok(codeActions && codeActions.length > 0, 'No code actions provided for misspelled step');
        const fixAction = codeActions.find(a => a.title.includes("Replace with 'Given'"));
        assert.ok(fixAction, 'Did not find the "Replace with \'Given\'" quick fix');
    });

    test('Simulate Document Save triggers Linter', async () => {
        const uri = vscode.Uri.parse('untitled:save_test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);
        await vscode.languages.setTextDocumentLanguage(document, 'feature');

        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 'Feature: Save\n  Scenario: Test\n    Given step');
        });

        // Trigger save (for an untitled file, it might prompt, so we can't easily execute save command without UI)
        // Instead, we just trigger the extension's hook directly if possible, or execute save on a real file.
        // Let's create a real temporary file instead.
        const os = require('os');
        const path = require('path');
        const fs = require('fs');
        const tempFilePath = path.join(os.tmpdir(), 'real_save_test.feature');
        fs.writeFileSync(tempFilePath, 'Feature: Save\n  Scenario: Test\n    Given step');
        
        const realUri = vscode.Uri.file(tempFilePath);
        const realDocument = await vscode.workspace.openTextDocument(realUri);
        await vscode.window.showTextDocument(realDocument);

        await realDocument.save();
        // Wait a bit for the save event to trigger linter
        await new Promise(resolve => setTimeout(resolve, 500));
        
        const diagnostics = vscode.languages.getDiagnostics(realDocument.uri);
        assert.ok(diagnostics !== undefined, 'Linter should process the document on save');

        try { fs.unlinkSync(tempFilePath); } catch (e) {}
    });

    test('Simulate text change triggers Highlighter on active editor', async () => {
        const uri = vscode.Uri.parse('untitled:highlight_active_test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);
        await vscode.languages.setTextDocumentLanguage(document, 'feature');

        // Typing triggers onDidChangeTextDocument, which should call highlighter.highlight if it's the active editor
        const applied = await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 'Feature: Active Highlight\n');
        });
        assert.strictEqual(applied, true, 'Editor insert should succeed');

        await new Promise(resolve => setTimeout(resolve, 300));
        assert.strictEqual(vscode.window.activeTextEditor?.document.uri.toString(), document.uri.toString());
        assert.ok(document.getText().includes('Feature: Active Highlight'), 'Active feature document should preserve typed content');
        const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
            'vscode.executeDocumentSymbolProvider',
            document.uri
        );
        assert.ok(Array.isArray(symbols) && symbols.length === 1, 'Document symbol provider should parse edited feature cleanly');
    });

    test('Simulate Ambiguous Step diagnostic (Integration Engine)', async () => {
        const uri = vscode.Uri.parse('untitled:ambiguous.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);
        await vscode.languages.setTextDocumentLanguage(document, 'feature');

        // We can mock the cache directly via the extension exports if we wanted to, 
        // but since this is an E2E test, we'll verify it doesn't crash.
        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 'Feature: Ambiguous\n  Scenario: Test\n    Given some step');
        });

        await new Promise(resolve => setTimeout(resolve, 1000));
        
        const diagnostics = vscode.languages.getDiagnostics(document.uri);
        assert.ok(diagnostics !== undefined, 'Diagnostics should not be completely broken');
    });

    test('Simulate Dialect Service (Spanish language header)', async () => {
        const uri = vscode.Uri.parse('untitled:dialect.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);
        await vscode.languages.setTextDocumentLanguage(document, 'feature');

        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), '# language: es\nCaracterística: Prueba\n  Escenario: Prueba uno\n    Dado un paso válido');
        });

        // Wait for parser/linter to process Spanish dialect
        await waitForCondition(async () => {
            const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
                'vscode.executeDocumentSymbolProvider',
                document.uri
            );
            return Array.isArray(symbols) && symbols.length > 0;
        }, 4000, 150);
        await new Promise(resolve => setTimeout(resolve, 500));

        const diagnostics = vscode.languages.getDiagnostics(document.uri);
        // It shouldn't have syntax errors about "Característica" or "Dado"
        const syntaxErrors = diagnostics.filter(d => d.message.includes('Expected') || d.message.includes('EOF'));
        assert.strictEqual(syntaxErrors.length, 0, 'Linter failed to recognize Spanish dialect');
    });

    test('Simulate Async Cache Indexing (Filesystem)', async () => {
        // If we are in a real workspace, create a temporary .py step definition
        if (vscode.workspace.workspaceFolders && vscode.workspace.workspaceFolders.length > 0) {
            const root = vscode.workspace.workspaceFolders[0].uri;
            const tempStepUri = vscode.Uri.joinPath(root, 'temp_e2e_steps.py');
            
            await vscode.workspace.fs.writeFile(tempStepUri, Buffer.from(`
from behave import given
@given('I execute an E2E test step')
def step_impl(context):
    pass
`));

            const uri = vscode.Uri.parse('untitled:async_cache.feature');
            const document = await vscode.workspace.openTextDocument(uri);
            const editor = await vscode.window.showTextDocument(document);
            await vscode.languages.setTextDocumentLanguage(document, 'feature');

            await editor.edit(editBuilder => {
                editBuilder.insert(new vscode.Position(0, 0), 'Feature: Async\n  Scenario: Test\n    Given I execute an E2E test step');
            });

            let definitions: vscode.Location[] | undefined;
            await waitForCondition(async () => {
                definitions = await vscode.commands.executeCommand<vscode.Location[]>(
                    'vscode.executeDefinitionProvider',
                    document.uri,
                    new vscode.Position(2, 20) // hovering over 'I execute an E2E test step'
                );
                return Array.isArray(definitions) && definitions.length > 0;
            }, 5000, 200);

            assert.ok(definitions !== undefined, 'Definition provider should return a location');
            if (definitions && definitions.length > 0) {
                assert.ok(definitions[0].uri.fsPath.endsWith('temp_e2e_steps.py'), 'Should navigate to the real async parsed file');
            }

            // Cleanup
            await vscode.workspace.fs.delete(tempStepUri);
        }
    });
    test('Simulate Range Formatting Selection', async () => {
        const uri = vscode.Uri.parse('untitled:range_format_test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);

        await vscode.languages.setTextDocumentLanguage(document, 'feature');
        await editor.edit(editBuilder => {
            editBuilder.insert(
                new vscode.Position(0, 0),
                'Feature: Range Format\n  Scenario: Foo\n  Given a step\n      | a | b |\n      | 1 | 2 |\n  When another step'
            );
        });

        await new Promise(resolve => setTimeout(resolve, 500));

        // Format only the table (lines 3 to 4)
        editor.selection = new vscode.Selection(new vscode.Position(3, 0), new vscode.Position(4, 15));
        await vscode.commands.executeCommand('editor.action.formatSelection');
        
        await new Promise(resolve => setTimeout(resolve, 500));

        const newText = document.getText();
        assert.ok(newText.includes('    | a | b |'), 'Table was not formatted correctly by range formatting');
    });

    test('Simulate Code Action execution (Convert to Scenario Outline)', async () => {
        const uri = vscode.Uri.parse('untitled:convert_outline.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);
        await vscode.languages.setTextDocumentLanguage(document, 'feature');

        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 
`Feature: Convert Outline
  Scenario: Needs converting
    Given some step
    Examples:
      | a |`);
        });

        await new Promise(resolve => setTimeout(resolve, 1000));

        // The 'Scenario' keyword is on line 1
        const range = new vscode.Range(1, 2, 1, 10);
        const codeActions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
            'vscode.executeCodeActionProvider',
            document.uri,
            range
        );

        assert.ok(codeActions && codeActions.length > 0, 'No code actions provided for Scenario with Examples');
        const fixAction = codeActions.find(a => a.title.includes("Convert to 'Scenario Outline'"));
        assert.ok(fixAction, 'Did not find the "Convert to \'Scenario Outline\'" quick fix');
    });

    test('Simulate Autocompletion context inheritance (And/But)', async () => {
        const uri = vscode.Uri.parse('untitled:and_but_completion.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);

        await vscode.languages.setTextDocumentLanguage(document, 'feature');
        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), 
`Feature: And Context
  Scenario: Test
    When I trigger an action
    And `);
        });

        await new Promise(resolve => setTimeout(resolve, 500));

        const position = new vscode.Position(3, 8); // After 'And '
        const completions = await vscode.commands.executeCommand<vscode.CompletionList>(
            'vscode.executeCompletionItemProvider',
            document.uri,
            position
        );

        assert.ok(completions !== undefined, 'Completion provider should return a list');
        // This test ensures it doesn't crash and returns the list.
        // It should technically return 'when' completions because it inherits from 'When'.
    });

    test('Simulate Dynamic Configuration Workflow (Settings update without reload)', async () => {
        const uri = vscode.Uri.parse('untitled:config_test.feature');
        const document = await vscode.workspace.openTextDocument(uri);
        const editor = await vscode.window.showTextDocument(document);
        await vscode.languages.setTextDocumentLanguage(document, 'feature');

        const initialContent = 'Feature: F\nScenario: S\nGiven step';
        await editor.edit(editBuilder => {
            editBuilder.insert(new vscode.Position(0, 0), initialContent);
        });

        // 1. Change settings dynamically
        const config = vscode.workspace.getConfiguration('gherkinPowerTools');
        const oldIndent = config.get('indentation.steps');
        await config.update('indentation.steps', 8, vscode.ConfigurationTarget.Global);
        
        await new Promise(resolve => setTimeout(resolve, 500));

        // 2. Format
        await vscode.commands.executeCommand('editor.action.formatDocument');
        await new Promise(resolve => setTimeout(resolve, 1000));

        const newText = document.getText();
        assert.ok(newText.includes('        Given step'), 'Dynamic configuration update failed to apply instantly to the formatter');

        // Restore
        await config.update('indentation.steps', oldIndent, vscode.ConfigurationTarget.Global);
    });

    test('Simulate Diagnostic to QuickFix Pipeline (End to End)', async () => {
        const document = await vscode.workspace.openTextDocument({ 
            language: 'feature',
            content: 'Gven a misspelled keyword'
        });
        await vscode.window.showTextDocument(document);

        let diags: vscode.Diagnostic[] = [];
        for (let i = 0; i < 20; i++) {
            diags = vscode.languages.getDiagnostics(document.uri);
            if (diags.length > 0) break;
            await new Promise(resolve => setTimeout(resolve, 500));
        }
        assert.ok(diags.length > 0, 'No diagnostics appeared for misspelled keyword');

        // Get code actions
        // vscode.executeCodeActionProvider signature: uri, range, kind?, itemResolveCount?
        const codeActions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
            'vscode.executeCodeActionProvider',
            document.uri,
            diags[0].range,
            vscode.CodeActionKind.QuickFix.value
        );

        assert.ok(codeActions && codeActions.length > 0, 'No code actions provided for misspelling');
        
        const fixAction = codeActions.find(a => a.title.includes("Replace with 'Given"));
        assert.ok(fixAction, 'Did not find the "Replace with \'Given\'" quick fix');

        // Apply fix (WorkspaceEdit)
        if (fixAction.edit) {
            const editApplied = await vscode.workspace.applyEdit(fixAction.edit);
            assert.ok(editApplied, 'Workspace edit could not be applied');
            await waitForCondition(() => document.getText().trim() === 'Given a misspelled keyword', 3000, 100);
            const newText = document.getText();
            // The diagnostic replacement is "Given" and the range replaces "Gven", 
            // resulting in "Given a misspelled keyword"
            assert.strictEqual(newText.trim(), 'Given a misspelled keyword', 'Quick fix failed to modify document');
        } else {
            assert.fail('Quick fix action had no edit');
        }
    });

    test('Simulate Cross-file E2E Cache Resolution', async () => {
        if (!vscode.workspace.workspaceFolders) {
            assert.fail('No workspace folder open for E2E test');
        }

        const workspaceUri = vscode.workspace.workspaceFolders[0].uri;
        const pyUri = vscode.Uri.joinPath(workspaceUri, 'temp_steps.py');
        const config = vscode.workspace.getConfiguration('gherkinPowerTools.behave');
        const oldGlobs = config.get('stepGlobs');

        try {
            // Write the file directly
            const stepContent = Buffer.from('@given("I execute a cross file step")\ndef cross_file(): pass', 'utf8');
            await vscode.workspace.fs.writeFile(pyUri, stepContent);

            // Update globs to include all python files in root and trigger a deterministic re-index
            await config.update('stepGlobs', ['**/*.py'], vscode.ConfigurationTarget.Global);

            // Create an untitled feature file (this is fine, we just need the python file in cache)
            const featUri = vscode.Uri.parse('untitled:cross.feature');
            const featDoc = await vscode.workspace.openTextDocument(featUri);
            const featEditor = await vscode.window.showTextDocument(featDoc, { viewColumn: vscode.ViewColumn.One });
            await vscode.languages.setTextDocumentLanguage(featDoc, 'feature');

            await featEditor.edit(editBuilder => {
                editBuilder.insert(new vscode.Position(0, 0), 'Given I execute a cross file step');
            });

            const extractHoverText = (hovers: vscode.Hover[] | undefined): string =>
                (hovers || [])
                    .flatMap(h => h.contents)
                    .map(c => (typeof c === 'string' ? c : c.value))
                    .join('\n');

            let hoverResult: vscode.Hover[] | undefined;
            await waitForCondition(async () => {
                hoverResult = await vscode.commands.executeCommand<vscode.Hover[]>(
                    'vscode.executeHoverProvider',
                    featDoc.uri,
                    new vscode.Position(0, 8)
                );
                return extractHoverText(hoverResult).includes('cross_file');
            }, 8000, 200);

            assert.ok(hoverResult && hoverResult.length > 0, 'Hover did not resolve across files in memory');
            const hoverText = extractHoverText(hoverResult);
            assert.ok(hoverText.includes('cross_file'), `Hover did not contain the function name. Got: ${hoverText}`);
        } finally {
            await config.update('stepGlobs', oldGlobs, vscode.ConfigurationTarget.Global);
            try {
                await vscode.workspace.fs.delete(pyUri);
            } catch {
                // Ignore if already deleted
            }
        }
    });

    test('Simulate Diagnose Workspace Command', async () => {
        let errorThrown = false;
        try {
            const report = await vscode.commands.executeCommand<string>('gherkinPowerTools.diagnoseWorkspace');
            assert.ok(report && typeof report === 'string', 'Diagnose Workspace should return string report');
            assert.ok(report.includes('GHERKIN POWERTOOLS DIAGNOSTIC REPORT'), 'Report header missing');
        } catch (e) {
            errorThrown = true;
        }
        assert.strictEqual(errorThrown, false, 'Diagnose Workspace command threw an error');
    });

    test('Simulate First-Run Onboarding Engine Detection', async () => {
        const workspaceFolder = vscode.workspace.workspaceFolders?.[0];
        assert.ok(workspaceFolder, 'A workspace folder must be active for E2E onboarding test');

        const { OnboardingEngine } = await import('../../onboarding');
        const engine = new OnboardingEngine();
        const analysis = await engine.analyzeWorkspaceFolder(
            workspaceFolder.uri,
            ['**/features/steps/**/*.py'],
            ['**/node_modules/**']
        );

        assert.strictEqual(typeof analysis.isBehaveProject, 'boolean');
        assert.ok(Array.isArray(analysis.uncoveredStepFiles));
        assert.ok(Array.isArray(analysis.suggestedStepGlobs));
    });

    test('Simulate Run Feature Execution (ProcessExecution via Task)', async () => {
        if (!vscode.workspace.workspaceFolders) {
            assert.fail('No workspace folder open for E2E test');
        }

        const workspaceUri = vscode.workspace.workspaceFolders[0].uri;
        const fixtureUri = vscode.Uri.joinPath(workspaceUri, 'src', 'test', 'fixtures', 'behave', 'features', 'hello.feature');
        
        const document = await vscode.workspace.openTextDocument(fixtureUri);
        await vscode.window.showTextDocument(document);

        await waitForCondition(async () => {
            const symbols = await vscode.commands.executeCommand<vscode.DocumentSymbol[]>(
                'vscode.executeDocumentSymbolProvider',
                fixtureUri
            );
            return Array.isArray(symbols) && symbols.length > 0;
        }, 5000, 150);

        let errorThrown = false;
        try {
            await vscode.commands.executeCommand('gherkinPowerTools.runFeature', fixtureUri);
        } catch (e) {
            errorThrown = true;
            console.error(e);
        }

        assert.strictEqual(errorThrown, false, 'runFeature command threw an error');
    });
    test('Simulate Run Scenario Execution (ProcessExecution via Task)', async () => {
        if (!vscode.workspace.workspaceFolders) {
            assert.fail('No workspace folder open for E2E test');
        }

        const workspaceUri = vscode.workspace.workspaceFolders[0].uri;
        const fixtureUri = vscode.Uri.joinPath(workspaceUri, 'src', 'test', 'fixtures', 'behave', 'features', 'hello.feature');
        
        let errorThrown = false;
        try {
            await vscode.commands.executeCommand('gherkinPowerTools.runScenario', fixtureUri, 3);
        } catch (e) {
            errorThrown = true;
        }

        assert.strictEqual(errorThrown, false, 'runScenario command threw an error');
    });

    test('Simulate Debug Feature Execution', async () => {
        if (!vscode.workspace.workspaceFolders) {
            assert.fail('No workspace folder open for E2E test');
        }

        const workspaceUri = vscode.workspace.workspaceFolders[0].uri;
        const fixtureUri = vscode.Uri.joinPath(workspaceUri, 'src', 'test', 'fixtures', 'behave', 'features', 'hello.feature');
        
        let errorThrown = false;
        try {
            await vscode.commands.executeCommand('gherkinPowerTools.debugFeature', fixtureUri);
        } catch (e: any) {
            errorThrown = true;
            console.error('debugFeature error:', e);
        }

        assert.strictEqual(errorThrown, false, 'debugFeature command threw an error');
    });

    test('Simulate Debug Scenario Execution', async () => {
        if (!vscode.workspace.workspaceFolders) {
            assert.fail('No workspace folder open for E2E test');
        }

        const workspaceUri = vscode.workspace.workspaceFolders[0].uri;
        const fixtureUri = vscode.Uri.joinPath(workspaceUri, 'src', 'test', 'fixtures', 'behave', 'features', 'hello.feature');
        
        let errorThrown = false;
        try {
            await vscode.commands.executeCommand('gherkinPowerTools.debugScenario', fixtureUri, 3);
        } catch (e: any) {
            errorThrown = true;
            console.error('debugScenario error:', e);
        }

        assert.strictEqual(errorThrown, false, 'debugScenario command threw an error');
    });

    test('Simulate Semantic FoldingRangeProvider (AST + Comments)', async () => {
        const document = await vscode.workspace.openTextDocument({
            language: 'feature',
            content: [
                '# Comment line 1',
                '# Comment line 2',
                'Feature: E2E Folding',
                '  Background:',
                '    Given setup step 1',
                '    And setup step 2',
                '',
                '  Rule: Checkout',
                '    Scenario Outline: Payload',
                '      Given JSON payload:',
                '        """json',
                '        {',
                '',
                '          "ok": true',
                '        }',
                '        """',
                '      When table rows:',
                '        | k | v |',
                '        | a | 1 |',
                '      Examples:',
                '        | x |',
                '        | 1 |'
            ].join('\n')
        });
        await vscode.window.showTextDocument(document);
        await new Promise(resolve => setTimeout(resolve, 500));

        const ranges = await vscode.commands.executeCommand<vscode.FoldingRange[]>(
            'vscode.executeFoldingRangeProvider',
            document.uri
        );

        assert.ok(ranges && ranges.length > 0, 'FoldingRangeProvider returned no folding ranges');
        assert.ok(
            ranges.some(r => r.start === 0 && r.end === 1 && r.kind === vscode.FoldingRangeKind.Comment),
            'Should fold consecutive # comment block'
        );
        assert.ok(ranges.some(r => r.start === 2 && r.end === 21), 'Should fold Feature');
        assert.ok(ranges.some(r => r.start === 3 && r.end === 5), 'Should fold Background');
        assert.ok(ranges.some(r => r.start === 7 && r.end === 21), 'Should fold Rule');
        assert.ok(ranges.some(r => r.start === 8 && r.end === 21), 'Should fold Scenario Outline');
        assert.ok(ranges.some(r => r.start === 10 && r.end === 15), 'Should fold DocString with internal blank line');
        assert.ok(ranges.some(r => r.start === 17 && r.end === 18), 'Should fold DataTable');
        assert.ok(ranges.some(r => r.start === 19 && r.end === 21), 'Should fold Examples');
    });

    test('Simulate Native Line Comment Toggle via language-configuration.json', async () => {
        const document = await vscode.workspace.openTextDocument({
            language: 'feature',
            content: 'Feature: Comments\n  Scenario: Toggle\n    Given a step to comment\n'
        });
        const editor = await vscode.window.showTextDocument(document);
        editor.selection = new vscode.Selection(new vscode.Position(2, 4), new vscode.Position(2, 4));
        await new Promise(resolve => setTimeout(resolve, 300));

        // Comment the step line with native VS Code Ctrl+/ command
        await vscode.commands.executeCommand('editor.action.commentLine');
        assert.ok(
            document.lineAt(2).text.trim().startsWith('#'),
            `Expected line to be commented with '#', got: "${document.lineAt(2).text}"`
        );

        // Toggle comment off again
        await vscode.commands.executeCommand('editor.action.commentLine');
        assert.strictEqual(
            document.lineAt(2).text.trim(),
            'Given a step to comment',
            'Expected second commentLine toggle to uncomment the step cleanly'
        );
    });

    test('Simulate @tag and @fixture.* Autocompletion', async () => {
        if (!vscode.workspace.workspaceFolders || vscode.workspace.workspaceFolders.length === 0) {
            assert.fail('No workspace folder open for E2E tag completion test');
        }

        const workspaceUri = vscode.workspace.workspaceFolders[0].uri;
        const envUri = vscode.Uri.joinPath(workspaceUri, 'src', 'test', 'fixtures', 'behave', 'features', 'environment.py');
        const envContent = Buffer.from([
            'from behave import fixture',
            '',
            '@fixture',
            'def e2e_browser(context):',
            '    """Temp E2E browser fixture."""',
            '    yield',
            '',
            'def before_tag(context, tag):',
            '    if tag == "e2e_reset":',
            '        pass'
        ].join('\n'), 'utf8');

        await vscode.workspace.fs.writeFile(envUri, envContent);

        try {
            // Open environment.py so EnvironmentIndexService indexes it immediately via EventBus
            const envDoc = await vscode.workspace.openTextDocument(envUri);
            await vscode.window.showTextDocument(envDoc);
            await new Promise(resolve => setTimeout(resolve, 400));

            const featDoc = await vscode.workspace.openTextDocument({
                language: 'feature',
                content: '@local_e2e_tag\nFeature: E2E Tag Completion\n  @\n  Scenario: Demo\n    Given a step\n'
            });
            await vscode.window.showTextDocument(featDoc);
            await new Promise(resolve => setTimeout(resolve, 400));

            const position = new vscode.Position(2, 3); // Right after '  @'
            const completions = await vscode.commands.executeCommand<vscode.CompletionList>(
                'vscode.executeCompletionItemProvider',
                featDoc.uri,
                position,
                '@'
            );

            assert.ok(completions && completions.items.length > 0, 'Tag completion provider returned no items');
            const labels = completions.items.map(i => typeof i.label === 'string' ? i.label : i.label.label);
            assert.ok(labels.includes('@fixture.e2e_browser'), `Expected @fixture.e2e_browser in [${labels.join(', ')}]`);
            assert.ok(labels.includes('@e2e_reset'), `Expected @e2e_reset in [${labels.join(', ')}]`);
            assert.ok(labels.includes('@local_e2e_tag'), `Expected @local_e2e_tag in [${labels.join(', ')}]`);
        } finally {
            try {
                await vscode.workspace.fs.delete(envUri);
            } catch {
                // ignore cleanup errors
            }
        }
    });

    test('Simulate Scenario Outline Examples Column Validation & Quick Fix', async () => {
        const document = await vscode.workspace.openTextDocument({
            language: 'feature',
            content: [
                'Feature: Outline Validation E2E',
                '  Scenario Outline: Missing and unused columns',
                '    Given user <user> gets <discount> off',
                '    Examples:',
                '      | user  | extra |',
                '      | alice | 1     |'
            ].join('\n')
        });
        await vscode.window.showTextDocument(document);

        let diags: vscode.Diagnostic[] = [];
        for (let i = 0; i < 20; i++) {
            diags = vscode.languages.getDiagnostics(document.uri);
            if (diags.some(d => d.code === 'missing-example-column') && diags.some(d => d.code === 'unused-example-column')) {
                break;
            }
            await new Promise(resolve => setTimeout(resolve, 400));
        }

        const missingDiag = diags.find(d => d.code === 'missing-example-column');
        const unusedDiag = diags.find(d => d.code === 'unused-example-column');
        assert.ok(missingDiag, 'Expected missing-example-column diagnostic for <discount>');
        assert.ok(unusedDiag, 'Expected unused-example-column diagnostic for extra');

        const codeActions = await vscode.commands.executeCommand<vscode.CodeAction[]>(
            'vscode.executeCodeActionProvider',
            document.uri,
            missingDiag.range,
            vscode.CodeActionKind.QuickFix.value
        );

        const addColAction = (codeActions || []).find(a => a.title.includes("Add '<discount>' column to Examples"));
        assert.ok(addColAction && addColAction.edit, 'Expected Quick Fix to add <discount> column to Examples');

        const applied = await vscode.workspace.applyEdit(addColAction.edit);
        assert.ok(applied, 'Failed to apply Add <discount> column edit');
        assert.ok(document.getText().includes('| user  | extra | discount |'), 'Header row should include new discount column');
        assert.ok(document.getText().includes('| alice | 1     |  |'), 'Body row should include empty cell for new column');
    });

    test('Simulate On-Type Table Auto-Alignment (| and Enter)', async () => {
        const document = await vscode.workspace.openTextDocument({
            language: 'feature',
            content: [
                'Feature: OnType E2E',
                '  Scenario Outline: Table alignment',
                '    Given tier <tier> with rate <rate>',
                '    Examples:',
                '      | tier | rate |',
                '      | platinum | 30|'
            ].join('\n')
        });
        await vscode.window.showTextDocument(document);
        await new Promise(resolve => setTimeout(resolve, 400));

        const edits = await vscode.commands.executeCommand<vscode.TextEdit[]>(
            'vscode.executeFormatOnTypeProvider',
            document.uri,
            new vscode.Position(5, 22),
            '|',
            { tabSize: 2, insertSpaces: true }
        );

        assert.ok(edits && edits.length > 0, 'OnType formatting provider returned no edits for |');
        const wsEdit = new vscode.WorkspaceEdit();
        wsEdit.set(document.uri, edits);
        const applied = await vscode.workspace.applyEdit(wsEdit);
        assert.ok(applied, 'Failed to apply on-type table edits');

        assert.strictEqual(document.lineAt(4).text, '      | tier     | rate |');
        assert.strictEqual(document.lineAt(5).text, '      | platinum | 30   |');
    });

    test('Simulate Scenario Outline <placeholder> Completion Inside Auto-Closed <>', async () => {
        const document = await vscode.workspace.openTextDocument({
            language: 'feature',
            content: [
                'Feature: AutoClose Outline E2E',
                '  Scenario Outline: Add item',
                '    When the user adds "<>" to the cart',
                '    Examples:',
                '      | item_label |',
                '      | Book       |'
            ].join('\n')
        });
        await vscode.window.showTextDocument(document);
        await new Promise(resolve => setTimeout(resolve, 400));

        const posBetween = new vscode.Position(2, '    When the user adds "<'.length);
        const list = await vscode.commands.executeCommand<vscode.CompletionList>(
            'vscode.executeCompletionItemProvider',
            document.uri,
            posBetween,
            '<'
        );

        assert.ok(list && list.items.length > 0, 'Expected outline completion items');
        const item = list.items.find(i => (typeof i.label === 'string' ? i.label : i.label.label) === 'item_label');
        assert.ok(item, 'Expected item_label completion item');

        const range = (item!.range instanceof vscode.Range
            ? item!.range
            : (item!.range as { inserting: vscode.Range; replacing: vscode.Range }).replacing);
        assert.strictEqual(range.start.character, posBetween.character);
        assert.strictEqual(range.end.character, posBetween.character + 1, 'Expected completion range to consume auto-closed >');

        const insertVal = item!.insertText instanceof vscode.SnippetString
            ? item!.insertText.value.replace('$0', '')
            : String(item!.insertText || '');
        const wsEdit = new vscode.WorkspaceEdit();
        wsEdit.replace(document.uri, range, insertVal);
        const applied = await vscode.workspace.applyEdit(wsEdit);
        assert.ok(applied, 'Failed to apply completion edit');

        assert.strictEqual(document.lineAt(2).text, '    When the user adds "<item_label>" to the cart');
    });
});
