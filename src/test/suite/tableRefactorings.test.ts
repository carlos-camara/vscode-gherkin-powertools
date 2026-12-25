import * as assert from 'assert';
import * as vscode from 'vscode';
import {
    GherkinCodeActionProvider,
    buildTableRefactoringActions
} from '../../codeAction';
import { parseGherkin } from '../../parser';
import { diagnosticRegistry } from '../../rules';

function createMockDocument(
    text: string,
    uriStr: string = 'file:///table-refactor.feature',
    options?: { readonly eol?: vscode.EndOfLine; readonly languageId?: string; readonly version?: number }
): vscode.TextDocument {
    const eol = options?.eol ?? (text.includes('\r\n') ? vscode.EndOfLine.CRLF : vscode.EndOfLine.LF);
    const lines = text.split(/\r?\n/);
    return {
        languageId: options?.languageId ?? 'feature',
        uri: vscode.Uri.parse(uriStr),
        version: options?.version ?? 1,
        eol,
        isClosed: false,
        lineCount: lines.length,
        getText: () => text,
        lineAt: (line: number) => ({
            text: lines[line],
            range: new vscode.Range(line, 0, line, lines[line].length)
        })
    } as unknown as vscode.TextDocument;
}

function applyWorkspaceEditToText(text: string, uri: vscode.Uri, edit: vscode.WorkspaceEdit): string {
    const textEdits = edit.get(uri);
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    const lines = text.split(/\r?\n/);

    const sorted = [...textEdits].sort((a, b) => {
        if (a.range.start.line !== b.range.start.line) {
            return b.range.start.line - a.range.start.line;
        }
        return b.range.start.character - a.range.start.character;
    });

    for (const te of sorted) {
        const startLine = lines[te.range.start.line];
        const endLine = lines[te.range.end.line];
        const prefix = startLine.slice(0, te.range.start.character);
        const suffix = endLine.slice(te.range.end.character);
        const replacementLines = (prefix + te.newText + suffix).split(/\r?\n/);
        lines.splice(te.range.start.line, te.range.end.line - te.range.start.line + 1, ...replacementLines);
    }

    return lines.join(eol);
}

suite('Gherkin Table Quick Refactoring Actions Test Suite', () => {
    setup(() => {
        diagnosticRegistry.clear();
    });

    test('Add column inserts aligned column after active column preserving escaped pipes and inline comments', async () => {
        const content = [
            'Feature: Products',
            '  Scenario Outline: Catalog',
            '    Given item "<item>" costs <price>',
            '    Examples:',
            '      | item | price | # header note',
            '      | Book \\| Hardback | 25 | # first',
            '      | Mug | 10 |'
        ].join('\n');

        const doc = createMockDocument(content);
        // Cursor inside "item" column on header row
        const actions = buildTableRefactoringActions(doc, new vscode.Range(4, 10, 4, 10));
        const addCol = actions.find(a => a.kind === 'add-column');
        assert.ok(addCol, 'Expected Add column action');
        assert.strictEqual(addCol.title, "Add column after 'item'");

        const updated = applyWorkspaceEditToText(content, doc.uri, addCol.edit);
        assert.strictEqual(
            updated,
            [
                'Feature: Products',
                '  Scenario Outline: Catalog',
                '    Given item "<item>" costs <price>',
                '    Examples:',
                '      | item             | new_col | price | # header note',
                '      | Book \\| Hardback |         | 25    | # first',
                '      | Mug              |         | 10    |'
            ].join('\n')
        );

        const parsed = await parseGherkin(updated);
        assert.strictEqual(parsed.errors.length, 0);

        // Adding another column allocates new_col_2 without colliding with new_col
        const doc2 = createMockDocument(updated);
        const actions2 = buildTableRefactoringActions(doc2, new vscode.Range(4, 28, 4, 28));
        const addCol2 = actions2.find(a => a.kind === 'add-column');
        assert.ok(addCol2);
        const updated2 = applyWorkspaceEditToText(updated, doc2.uri, addCol2.edit);
        assert.ok(updated2.includes('| new_col | new_col_2 |'));
    });

    test('Duplicate table row duplicates body row cleanly and skips header row on multi-row tables', async () => {
        const content = [
            'Feature: Users',
            '  Scenario: Seed users',
            '    Given users:',
            '      | name | role |',
            '      | Alice \\| Admin | owner | # keep comment on original',
            '      | Bob | viewer |'
        ].join('\n');

        const doc = createMockDocument(content);

        // Header row in multi-row table should not offer Duplicate table row
        const headerActions = buildTableRefactoringActions(doc, new vscode.Range(3, 8, 3, 8));
        assert.strictEqual(headerActions.some(a => a.kind === 'duplicate-row'), false);

        // Body row offers Duplicate table row and keeps alignment + escaped pipe
        const rowActions = buildTableRefactoringActions(doc, new vscode.Range(4, 10, 4, 10));
        const dupRow = rowActions.find(a => a.kind === 'duplicate-row');
        assert.ok(dupRow, 'Expected Duplicate table row action on body row');
        assert.strictEqual(dupRow.title, 'Duplicate table row');

        const updated = applyWorkspaceEditToText(content, doc.uri, dupRow.edit);
        assert.strictEqual(
            updated,
            [
                'Feature: Users',
                '  Scenario: Seed users',
                '    Given users:',
                '      | name           | role   |',
                '      | Alice \\| Admin | owner  | # keep comment on original',
                '      | Alice \\| Admin | owner  |',
                '      | Bob            | viewer |'
            ].join('\n')
        );

        const parsed = await parseGherkin(updated);
        assert.strictEqual(parsed.errors.length, 0);
    });

    test('Delete column removes active column cleanly, preserves escaped pipes, and refuses deleting the sole column', async () => {
        const content = [
            'Feature: Orders',
            '  Scenario: Items',
            '    Given items:',
            '      | sku | label | qty |',
            '      | A1  | Pen \\| Blue | 5 | # note',
            '      | B2  | Book | 10 |'
        ].join('\n');

        const doc = createMockDocument(content);
        // Cursor inside "sku" column on row 5
        const actions = buildTableRefactoringActions(doc, new vscode.Range(5, 9, 5, 9));
        const delCol = actions.find(a => a.kind === 'delete-column');
        assert.ok(delCol, 'Expected Delete column action');
        assert.strictEqual(delCol.title, "Delete column 'sku'");

        const updated = applyWorkspaceEditToText(content, doc.uri, delCol.edit);
        assert.strictEqual(
            updated,
            [
                'Feature: Orders',
                '  Scenario: Items',
                '    Given items:',
                '      | label       | qty |',
                '      | Pen \\| Blue | 5   | # note',
                '      | Book        | 10  |'
            ].join('\n')
        );

        const parsed = await parseGherkin(updated);
        assert.strictEqual(parsed.errors.length, 0);

        // Single-column table must NOT offer Delete column
        const soleColDoc = createMockDocument([
            'Feature: Single col',
            '  Scenario: One',
            '    Given items:',
            '      | item  |',
            '      | apple |'
        ].join('\n'));
        const soleActions = buildTableRefactoringActions(soleColDoc, new vscode.Range(3, 9, 3, 9));
        assert.strictEqual(soleActions.some(a => a.kind === 'delete-column'), false);
    });

    test('Sort table rows supports numeric and case-insensitive text sorting while preserving escaped pipes and comments', async () => {
        const numericContent = [
            'Feature: Pricing',
            '  Scenario Outline: Tiers',
            '    Given plan "<name>" costs <price>',
            '    Examples:',
            '      | name       | price  |',
            '      | Enterprise | $100   | # top',
            '      | Starter    | $2     |',
            '      | Pro \\| AI  | $19.99 |'
        ].join('\n');

        const numDoc = createMockDocument(numericContent);
        // Cursor inside "price" column
        const priceActions = buildTableRefactoringActions(numDoc, new vscode.Range(4, 24, 4, 24));
        const sortAsc = priceActions.find(a => a.kind === 'sort-asc');
        const sortDesc = priceActions.find(a => a.kind === 'sort-desc');
        assert.ok(sortAsc && sortAsc.title === "Sort table by 'price' (A→Z)");
        assert.ok(sortDesc && sortDesc.title === "Sort table by 'price' (Z→A)");

        const sortedAsc = applyWorkspaceEditToText(numericContent, numDoc.uri, sortAsc.edit);
        assert.strictEqual(
            sortedAsc,
            [
                'Feature: Pricing',
                '  Scenario Outline: Tiers',
                '    Given plan "<name>" costs <price>',
                '    Examples:',
                '      | name       | price  |',
                '      | Starter    | $2     |',
                '      | Pro \\| AI  | $19.99 |',
                '      | Enterprise | $100   | # top'
            ].join('\n')
        );

        const parsed = await parseGherkin(sortedAsc);
        assert.strictEqual(parsed.errors.length, 0);

        // Already sorted ascending -> no-op A→Z is omitted, Z→A remains offered
        const alreadySortedDoc = createMockDocument(sortedAsc);
        const alreadySortedActions = buildTableRefactoringActions(alreadySortedDoc, new vscode.Range(4, 24, 4, 24));
        assert.strictEqual(alreadySortedActions.some(a => a.kind === 'sort-asc'), false);
        assert.strictEqual(alreadySortedActions.some(a => a.kind === 'sort-desc'), true);

        // Text sort on "name" column
        const nameActions = buildTableRefactoringActions(numDoc, new vscode.Range(4, 10, 4, 10));
        const sortNameDesc = nameActions.find(a => a.kind === 'sort-desc');
        assert.ok(sortNameDesc);
        const sortedNameDesc = applyWorkspaceEditToText(numericContent, numDoc.uri, sortNameDesc.edit);
        const lines = sortedNameDesc.split('\n');
        assert.ok(lines[5].includes('Starter'));
        assert.ok(lines[6].includes('Pro \\| AI'));
        assert.ok(lines[7].includes('Enterprise'));
    });

    test('skips DocStrings, malformed tables, and suppresses sort when comments appear between rows', () => {
        // Table inside DocString -> no actions
        const docStringDoc = createMockDocument([
            'Feature: DocString',
            '  Scenario: Markdown payload',
            '    Given text:',
            '      """',
            '      | col_a | col_b |',
            '      | 1     | 2     |',
            '      """'
        ].join('\n'));
        assert.deepStrictEqual(buildTableRefactoringActions(docStringDoc, new vscode.Range(4, 8, 4, 8)), []);

        // Malformed / unclosed table -> no actions (defer to table-inconsistency Quick Fixes)
        const malformedDoc = createMockDocument([
            'Feature: Broken',
            '  Scenario: Unclosed',
            '    Given data:',
            '      | a | b |',
            '      | 1 | 2'
        ].join('\n'));
        assert.deepStrictEqual(buildTableRefactoringActions(malformedDoc, new vscode.Range(3, 8, 3, 8)), []);

        // Intervening `#` comment between body rows -> Add/Delete/Duplicate allowed, Sort suppressed
        const commentedDoc = createMockDocument([
            'Feature: Commented',
            '  Scenario: Rows with comments',
            '    Given data:',
            '      | k | v |',
            '      | b | 2 |',
            '      # group 2',
            '      | a | 1 |'
        ].join('\n'));
        const commentedActions = buildTableRefactoringActions(commentedDoc, new vscode.Range(4, 8, 4, 8));
        assert.ok(commentedActions.some(a => a.kind === 'add-column'));
        assert.ok(commentedActions.some(a => a.kind === 'delete-column'));
        assert.ok(commentedActions.some(a => a.kind === 'duplicate-row'));
        assert.strictEqual(commentedActions.some(a => a.kind === 'sort-asc' || a.kind === 'sort-desc'), false);
    });

    test('GherkinCodeActionProvider exposes table RefactorRewrite actions in Restricted Mode and respects context.only', () => {
        const origIsTrusted = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted');
        Object.defineProperty(vscode.workspace, 'isTrusted', {
            get: () => false,
            configurable: true
        });

        try {
            const provider = new GherkinCodeActionProvider();
            const doc = createMockDocument([
                'Feature: Table',
                '  Scenario: Data',
                '    Given data:',
                '      | name | score |',
                '      | bob  | 20    |',
                '      | ana  | 10    |'
            ].join('\n'), 'untitled:Untitled-1', { languageId: 'feature' });

            const actions = provider.provideCodeActions(
                doc,
                new vscode.Range(4, 9, 4, 9),
                { diagnostics: [], only: undefined, triggerKind: vscode.CodeActionTriggerKind.Invoke },
                { isCancellationRequested: false } as vscode.CancellationToken
            );

            const addCol = actions.find(a => a.title === "Add column after 'name'");
            const dupRow = actions.find(a => a.title === 'Duplicate table row');
            const delCol = actions.find(a => a.title === "Delete column 'name'");
            const sortAsc = actions.find(a => a.title === "Sort table by 'name' (A→Z)");

            assert.ok(addCol && addCol.disabled === undefined && addCol.kind?.value === vscode.CodeActionKind.RefactorRewrite.value);
            assert.ok(dupRow && dupRow.disabled === undefined);
            assert.ok(delCol && delCol.disabled === undefined);
            assert.ok(sortAsc && sortAsc.disabled === undefined);

            // context.only = QuickFix excludes all table RefactorRewrite actions
            const quickFixOnly = provider.provideCodeActions(
                doc,
                new vscode.Range(4, 9, 4, 9),
                { diagnostics: [], only: vscode.CodeActionKind.QuickFix, triggerKind: vscode.CodeActionTriggerKind.Invoke },
                { isCancellationRequested: false } as vscode.CancellationToken
            );
            assert.strictEqual(quickFixOnly.length, 0);
        } finally {
            if (origIsTrusted) {
                Object.defineProperty(vscode.workspace, 'isTrusted', origIsTrusted);
            } else {
                Object.defineProperty(vscode.workspace, 'isTrusted', { get: () => true, configurable: true });
            }
        }
    });

    test('GherkinCodeActionProvider suppresses Delete column only on the specific column covered by unused-example-column Quick Fix', () => {
        const provider = new GherkinCodeActionProvider();
        const doc = createMockDocument([
            'Feature: Examples column dedupe',
            '  Scenario Outline: Buy item',
            '    Given item "<used>"',
            '    Examples:',
            '      | used  | unused |',
            '      | apple | extra  |'
        ].join('\n'), 'file:///unused-col-dedupe.feature');

        const unusedDiag = new vscode.Diagnostic(
            new vscode.Range(4, 16, 4, 22),
            "Unused Examples column 'unused'",
            vscode.DiagnosticSeverity.Hint
        ) as vscode.Diagnostic & {
            ruleId: string;
            documentVersion: number;
            actionPayload: Record<string, unknown>;
        };
        unusedDiag.ruleId = 'unused-example-column';
        unusedDiag.documentVersion = 1;
        unusedDiag.actionPayload = {
            columnName: 'unused',
            columnIndex: 1,
            totalColumns: 2,
            exampleTables: [{ headerLine: 4, bodyLines: [5] }]
        };
        diagnosticRegistry.set(doc.uri.toString(), [unusedDiag]);

        // Cursor on sibling used column (col 0) -> still offers Delete column 'used'
        const usedColActions = provider.provideCodeActions(
            doc,
            new vscode.Range(4, 9, 4, 9),
            { diagnostics: [], only: undefined, triggerKind: vscode.CodeActionTriggerKind.Invoke },
            { isCancellationRequested: false } as vscode.CancellationToken
        );
        assert.ok(
            usedColActions.some(a => a.title === "Delete column 'used'"),
            "Expected Delete column 'used' to remain available when unused-example-column targets column 1"
        );
        assert.ok(usedColActions.some(a => a.title === "Remove unused column 'unused'"));

        // Cursor on the unused column itself (col 1) -> skips duplicate Delete column 'unused'
        const unusedColActions = provider.provideCodeActions(
            doc,
            new vscode.Range(4, 18, 4, 18),
            { diagnostics: [], only: undefined, triggerKind: vscode.CodeActionTriggerKind.Invoke },
            { isCancellationRequested: false } as vscode.CancellationToken
        );
        assert.strictEqual(
            unusedColActions.some(a => a.title === "Delete column 'unused'"),
            false,
            "Expected duplicate Delete column 'unused' to be suppressed when Remove unused column Quick Fix is present"
        );
        assert.ok(unusedColActions.some(a => a.title === "Remove unused column 'unused'"));
    });
});
