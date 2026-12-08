import * as assert from 'assert';
import * as vscode from 'vscode';
import { GherkinLinter } from '../../linter';
import { GherkinCodeActionProvider } from '../../codeAction';
import { SymbolCache } from '../../cache';
import { ConfigurationService } from '../../configuration';
import { DEFAULT_CONFIG } from '../../defaults';
import { diagnosticRegistry, RuleConfigValue } from '../../rules';

function createMockDocument(content: string, uriStr: string, version = 1): vscode.TextDocument {
    const lines = content.split(/\r?\n/);
    const uri = vscode.Uri.parse(uriStr);
    return {
        uri,
        version,
        isClosed: false,
        languageId: 'feature',
        lineCount: lines.length,
        getText: (range?: vscode.Range) => {
            if (!range) return content;
            if (range.start.line === range.end.line) {
                return (lines[range.start.line] || '').substring(range.start.character, range.end.character);
            }
            return content;
        },
        lineAt: (posOrLine: number | vscode.Position) => {
            const idx = typeof posOrLine === 'number' ? posOrLine : posOrLine.line;
            const text = lines[idx] || '';
            return {
                lineNumber: idx,
                text,
                range: new vscode.Range(idx, 0, idx, text.length),
                isEmptyOrWhitespace: text.trim().length === 0
            };
        }
    } as unknown as vscode.TextDocument;
}

function applyWorkspaceEditToText(content: string, uri: vscode.Uri, edit: vscode.WorkspaceEdit): string {
    const lines = content.split(/\r?\n/);
    const textEdits = edit.get(uri) || [];
    // Apply edits from bottom-right to top-left so earlier offsets stay valid
    const sorted = [...textEdits].sort((a, b) => {
        if (b.range.start.line !== a.range.start.line) {
            return b.range.start.line - a.range.start.line;
        }
        return b.range.start.character - a.range.start.character;
    });
    for (const te of sorted) {
        const line = lines[te.range.start.line] || '';
        lines[te.range.start.line] =
            line.substring(0, te.range.start.character) +
            te.newText +
            line.substring(te.range.end.character);
    }
    return lines.join('\n');
}

suite('Scenario Outline Examples Column Validation & Quick Fix Test Suite', () => {
    let linter: GherkinLinter;
    let codeActions: GherkinCodeActionProvider;
    let rulesOverride: Record<string, RuleConfigValue>;

    setup(() => {
        rulesOverride = { ...DEFAULT_CONFIG.rules };
        const symbolCache = new SymbolCache();
        const mockConfigService = {
            getConfiguration: () => ({
                ...DEFAULT_CONFIG,
                rules: rulesOverride
            })
        } as unknown as ConfigurationService;

        linter = new GherkinLinter(symbolCache, mockConfigService);
        codeActions = new GherkinCodeActionProvider();
    });

    teardown(() => {
        linter.dispose();
        diagnosticRegistry.clear();
    });

    test('flags missing-example-column on <discount> and Quick Fix appends column to header and all body rows', async () => {
        const content = [
            'Feature: Checkout',
            '  Scenario Outline: Apply coupon',
            '    Given customer <tier> applies <discount> off',
            '    Examples:',
            '      | tier |',
            '      | gold |',
            '      | vip  |'
        ].join('\n');

        const doc = createMockDocument(content, 'file:///outline-missing-col.feature');
        await (linter as any).lint(doc, 1, doc.version);

        const diags = diagnosticRegistry.get(doc.uri.toString()) || [];
        const missing = diags.filter(d => d.ruleId === 'missing-example-column');
        assert.strictEqual(missing.length, 1, 'Should emit exactly 1 missing-example-column diagnostic');
        assert.strictEqual(doc.getText(missing[0].range), '<discount>');
        assert.strictEqual(missing[0].severity, vscode.DiagnosticSeverity.Error);

        const actions = codeActions.provideCodeActions(
            doc,
            missing[0].range,
            { diagnostics: [missing[0]], only: undefined, triggerKind: vscode.CodeActionTriggerKind.Invoke },
            { isCancellationRequested: false } as vscode.CancellationToken
        );

        const addColFix = actions.find(a => a.title === "Add '<discount>' column to Examples");
        assert.ok(addColFix && addColFix.edit, 'Should offer Add <discount> column Quick Fix');
        assert.strictEqual(addColFix.isPreferred, true);

        const updated = applyWorkspaceEditToText(content, doc.uri, addColFix.edit);
        const updatedLines = updated.split('\n');
        assert.strictEqual(updatedLines[4], '      | tier | discount |');
        assert.strictEqual(updatedLines[5], '      | gold |  |');
        assert.strictEqual(updatedLines[6], '      | vip  |  |');
    });

    test('flags unused-example-column with Unnecessary tag and Quick Fix cleanly removes column preserving escaped pipes', async () => {
        const content = [
            'Feature: Pricing',
            '  Scenario Outline: Show price',
            '    Given item <item> costs <price>',
            '    Examples:',
            '      | item    | legacy | price |',
            '      | a \\| b  | old1   | 10    |',
            '      | mug     | old2   | 20    |'
        ].join('\n');

        const doc = createMockDocument(content, 'file:///outline-unused-col.feature');
        await (linter as any).lint(doc, 1, doc.version);

        const diags = diagnosticRegistry.get(doc.uri.toString()) || [];
        const unused = diags.filter(d => d.ruleId === 'unused-example-column');
        assert.strictEqual(unused.length, 1, 'Should emit exactly 1 unused-example-column diagnostic');
        assert.strictEqual(doc.getText(unused[0].range), 'legacy');
        assert.strictEqual(unused[0].severity, vscode.DiagnosticSeverity.Warning);
        assert.ok(unused[0].tags?.includes(vscode.DiagnosticTag.Unnecessary), 'Should tag unused column as Unnecessary');

        const actions = codeActions.provideCodeActions(
            doc,
            unused[0].range,
            { diagnostics: [unused[0]], only: undefined, triggerKind: vscode.CodeActionTriggerKind.Invoke },
            { isCancellationRequested: false } as vscode.CancellationToken
        );

        const removeFix = actions.find(a => a.title === "Remove unused column 'legacy'");
        assert.ok(removeFix && removeFix.edit, 'Should offer Remove unused column Quick Fix');

        const updated = applyWorkspaceEditToText(content, doc.uri, removeFix.edit);
        const updatedLines = updated.split('\n');
        assert.strictEqual(updatedLines[4], '      | item    | price |');
        assert.strictEqual(updatedLines[5], '      | a \\| b  | 10    |');
        assert.strictEqual(updatedLines[6], '      | mug     | 20    |');
    });

    test('does not offer remove Quick Fix when unused column is the sole column in Examples', async () => {
        const content = [
            'Feature: Sole column',
            '  Scenario Outline: No placeholder',
            '    Given a static step',
            '    Examples:',
            '      | lonely |',
            '      | val    |'
        ].join('\n');

        const doc = createMockDocument(content, 'file:///outline-sole-unused.feature');
        await (linter as any).lint(doc, 1, doc.version);

        const diags = diagnosticRegistry.get(doc.uri.toString()) || [];
        const unused = diags.filter(d => d.ruleId === 'unused-example-column');
        assert.strictEqual(unused.length, 1);

        const actions = codeActions.provideCodeActions(
            doc,
            unused[0].range,
            { diagnostics: [unused[0]], only: undefined, triggerKind: vscode.CodeActionTriggerKind.Invoke },
            { isCancellationRequested: false } as vscode.CancellationToken
        );
        assert.ok(!actions.some(a => a.title.startsWith('Remove unused column')), 'Must not delete sole column');
    });

    test('handles multiple Examples tables and adds missing column only to tables lacking it', async () => {
        const content = [
            'Feature: Tiers',
            '  Scenario Outline: Check tier',
            '    Given tier <tier> with <discount>',
            '    Examples: Standard',
            '      | tier   | discount |',
            '      | bronze | 5        |',
            '    Examples: VIP',
            '      | tier |',
            '      | gold |'
        ].join('\n');

        const doc = createMockDocument(content, 'file:///outline-multi-examples.feature');
        await (linter as any).lint(doc, 1, doc.version);

        const diags = diagnosticRegistry.get(doc.uri.toString()) || [];
        const missing = diags.filter(d => d.ruleId === 'missing-example-column');
        assert.strictEqual(missing.length, 1);
        assert.ok(missing[0].message.includes('VIP'), `Expected message to name missing table VIP, got: ${missing[0].message}`);

        const actions = codeActions.provideCodeActions(
            doc,
            missing[0].range,
            { diagnostics: [missing[0]], only: undefined, triggerKind: vscode.CodeActionTriggerKind.Invoke },
            { isCancellationRequested: false } as vscode.CancellationToken
        );
        const fix = actions.find(a => a.title === "Add '<discount>' column to Examples")!;
        const updated = applyWorkspaceEditToText(content, doc.uri, fix.edit!);
        const lines = updated.split('\n');

        // Standard table must remain untouched; VIP table gets discount column
        assert.strictEqual(lines[4], '      | tier   | discount |');
        assert.strictEqual(lines[7], '      | tier | discount |');
        assert.strictEqual(lines[8], '      | gold |  |');
    });

    test('recognizes placeholders in Outline title, step DataTables, and DocStrings without flagging XML tags', async () => {
        const content = [
            'Feature: Rich outlines',
            '  Scenario Outline: Order for <customer>',
            '    Given items:',
            '      | sku   |',
            '      | <sku> |',
            '    And payload:',
            '      """xml',
            '      <root><token><auth_token></token></root>',
            '      """',
            '    Examples:',
            '      | customer | sku | auth_token |',
            '      | alice    | A1  | tok_123    |'
        ].join('\n');

        const doc = createMockDocument(content, 'file:///outline-rich-refs.feature');
        await (linter as any).lint(doc, 1, doc.version);

        const diags = diagnosticRegistry.get(doc.uri.toString()) || [];
        const relevant = diags.filter(
            d => d.ruleId === 'missing-example-column' || d.ruleId === 'unused-example-column'
        );
        assert.strictEqual(relevant.length, 0, `Expected 0 missing/unused diagnostics, got: ${relevant.map(d => d.message).join('; ')}`);
    });

    test('supports localized Spanish outlines and rule severity overrides', async () => {
        const content = [
            '# language: es',
            'Característica: Descuentos',
            '  Esquema del escenario: Aplicar cupón',
            '    Dado el usuario <usuario> aplica <descuento>',
            '    Ejemplos:',
            '      | usuario | sobra |',
            '      | ana     | x     |'
        ].join('\n');

        rulesOverride['unused-example-column'] = 'hint';
        rulesOverride['missing-example-column'] = 'warning';

        const doc = createMockDocument(content, 'file:///outline-es-rules.feature');
        await (linter as any).lint(doc, 1, doc.version);

        const diags = diagnosticRegistry.get(doc.uri.toString()) || [];
        const missing = diags.find(d => d.ruleId === 'missing-example-column');
        const unused = diags.find(d => d.ruleId === 'unused-example-column');

        assert.ok(missing, 'Should detect missing <descuento> in Spanish outline');
        assert.strictEqual(missing.severity, vscode.DiagnosticSeverity.Warning);
        assert.ok(unused, 'Should detect unused sobra column in Spanish outline');
        assert.strictEqual(unused.severity, vscode.DiagnosticSeverity.Hint);

        // Turn both rules off
        rulesOverride['missing-example-column'] = 'off';
        rulesOverride['unused-example-column'] = 'off';
        await (linter as any).lint(doc, 1, doc.version);
        const afterOff = (diagnosticRegistry.get(doc.uri.toString()) || []).filter(
            d => d.ruleId === 'missing-example-column' || d.ruleId === 'unused-example-column'
        );
        assert.strictEqual(afterOff.length, 0, 'Disabled rules must emit no diagnostics');
    });
});
