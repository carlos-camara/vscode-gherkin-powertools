import * as assert from 'assert';
import * as vscode from 'vscode';
import { GherkinFormattingEditProvider } from '../../formatter';
import { ConfigurationService } from '../../configuration';
import { DEFAULT_CONFIG } from '../../defaults';

function createMockDocument(content: string, uriStr = 'file:///ontype-table.feature'): vscode.TextDocument {
    const lines = content.split(/\r?\n/);
    const uri = vscode.Uri.parse(uriStr);
    return {
        uri,
        version: 1,
        languageId: 'feature',
        lineCount: lines.length,
        eol: vscode.EndOfLine.LF,
        getText: () => content,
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

function applyTextEdits(content: string, edits: vscode.TextEdit[]): string {
    const lines = content.split(/\r?\n/);
    const sorted = [...edits].sort((a, b) => {
        if (b.range.start.line !== a.range.start.line) {
            return b.range.start.line - a.range.start.line;
        }
        return b.range.start.character - a.range.start.character;
    });
    for (const edit of sorted) {
        const line = lines[edit.range.start.line] || '';
        lines[edit.range.start.line] =
            line.substring(0, edit.range.start.character) +
            edit.newText +
            line.substring(edit.range.end.character);
    }
    return lines.join('\n');
}

suite('On-Type Table Formatting Test Suite', () => {
    const fmtOptions: vscode.FormattingOptions = { tabSize: 2, insertSpaces: true };
    const token = { isCancellationRequested: false } as vscode.CancellationToken;

    function createProvider(formatterEnabled = true): GherkinFormattingEditProvider {
        const mockConfig = {
            getConfiguration: () => ({
                ...DEFAULT_CONFIG,
                formatter: { enabled: formatterEnabled }
            })
        } as unknown as ConfigurationService;
        return new GherkinFormattingEditProvider(mockConfig);
    }

    test('aligns contiguous table columns when closing a cell with | (including partial new rows)', () => {
        const provider = createProvider(true);
        const content = [
            'Feature: Checkout',
            '  Scenario Outline: Tiers',
            '    Given tier <tier> with <rate>',
            '    Examples:',
            '      | tier | rate |',
            '      | bronze | 5 |',
            '      | platinum|'
        ].join('\n');

        const doc = createMockDocument(content);
        // Cursor is right after '|' on line 6 (`      | platinum|`, length 17)
        const edits = provider.provideOnTypeFormattingEdits(doc, new vscode.Position(6, 17), '|', fmtOptions, token);
        assert.ok(edits.length > 0, 'Should produce alignment edits');

        const result = applyTextEdits(content, edits).split('\n');
        assert.strictEqual(result[4], '      | tier     | rate |');
        assert.strictEqual(result[5], '      | bronze   | 5    |');
        assert.strictEqual(result[6], '      | platinum |');
    });

    test('aligns table on Enter (\\n) and aligns indentation of the newly inserted line', () => {
        const provider = createProvider(true);
        const content = [
            'Feature: Table',
            '  Scenario: Enter align',
            '    Given items:',
            '      | item | qty |',
            '      | Notebook | 12 |',
            '  '
        ].join('\n');

        const doc = createMockDocument(content);
        // Enter just created line 5 (currently only 2 spaces); table row is line 4
        const edits = provider.provideOnTypeFormattingEdits(doc, new vscode.Position(5, 2), '\n', fmtOptions, token);
        assert.ok(edits.length > 0, 'Should align table above and new line indent');

        const result = applyTextEdits(content, edits).split('\n');
        assert.strictEqual(result[3], '      | item     | qty |');
        assert.strictEqual(result[4], '      | Notebook | 12  |');
        assert.strictEqual(result[5], '      ');
    });

    test('ignores escaped pipes (\\|) and aligns cells containing escaped pipes cleanly', () => {
        const provider = createProvider(true);
        const midEscaped = [
            '      | expr | ok |',
            '      | a \\|'
        ].join('\n');
        const docEsc = createMockDocument(midEscaped);
        const escEdits = provider.provideOnTypeFormattingEdits(docEsc, new vscode.Position(1, 12), '|', fmtOptions, token);
        assert.strictEqual(escEdits.length, 0, 'Escaped \\| must not trigger alignment');

        const closedEscaped = [
            '      | expr | ok |',
            '      | a \\| b | yes|'
        ].join('\n');
        const docClosed = createMockDocument(closedEscaped);
        const closedEdits = provider.provideOnTypeFormattingEdits(docClosed, new vscode.Position(1, 21), '|', fmtOptions, token);
        const result = applyTextEdits(closedEscaped, closedEdits).split('\n');
        assert.strictEqual(result[0], '      | expr   | ok  |');
        assert.strictEqual(result[1], '      | a \\| b | yes |');
    });

    test('works locally even when other parts of the file have syntax errors and preserves trailing unclosed text', () => {
        const provider = createProvider(true);
        const content = [
            'Feature Missing Colon',
            '  Scenario: Draft',
            '    Given data:',
            '      | k | v |',
            '      | longkey| pending'
        ].join('\n');

        const doc = createMockDocument(content);
        const edits = provider.provideOnTypeFormattingEdits(doc, new vscode.Position(4, 16), '|', fmtOptions, token);
        const result = applyTextEdits(content, edits).split('\n');
        assert.strictEqual(result[3], '      | k       | v |');
        assert.strictEqual(result[4], '      | longkey | pending');
    });

    test('returns empty edits when already aligned, opening first pipe, inside DocStrings, disabled, or cancelled', () => {
        const provider = createProvider(true);

        // 1. Already aligned -> idempotent no-op
        const aligned = '      | a | b |\n      | 1 | 2 |';
        assert.deepStrictEqual(
            provider.provideOnTypeFormattingEdits(createMockDocument(aligned), new vscode.Position(1, 15), '|', fmtOptions, token),
            []
        );

        // 2. First opening pipe only (`      |`)
        const opening = '      | a | b |\n      |';
        assert.deepStrictEqual(
            provider.provideOnTypeFormattingEdits(createMockDocument(opening), new vscode.Position(1, 7), '|', fmtOptions, token),
            []
        );

        // 3. Inside """ DocString
        const docString = [
            'Feature: DS',
            '  Scenario: Markdown table inside DocString',
            '    Given text:',
            '      """markdown',
            '      | col | val |',
            '      | longer | 1|',
            '      """'
        ].join('\n');
        assert.deepStrictEqual(
            provider.provideOnTypeFormattingEdits(createMockDocument(docString), new vscode.Position(5, 19), '|', fmtOptions, token),
            [],
            'Must not format pipe lines inside """ DocStrings'
        );

        // 4. Inside ``` DocString
        const btDocString = docString.replace('"""markdown', '```markdown').replace('"""', '```');
        assert.deepStrictEqual(
            provider.provideOnTypeFormattingEdits(createMockDocument(btDocString), new vscode.Position(5, 19), '|', fmtOptions, token),
            [],
            'Must not format pipe lines inside ``` DocStrings'
        );

        // 5. Formatter disabled in config
        const disabledProvider = createProvider(false);
        const messy = '      | a | b |\n      | longer | 1|';
        assert.deepStrictEqual(
            disabledProvider.provideOnTypeFormattingEdits(createMockDocument(messy), new vscode.Position(1, 19), '|', fmtOptions, token),
            []
        );

        // 6. Cancelled token
        const cancelled = { isCancellationRequested: true } as vscode.CancellationToken;
        assert.deepStrictEqual(
            provider.provideOnTypeFormattingEdits(createMockDocument(messy), new vscode.Position(1, 19), '|', fmtOptions, cancelled),
            []
        );
    });

    test('enforces strict DocString closing delimiters (trimmed === openDelimiter)', () => {
        const provider = createProvider(true);

        // Nested ```ts line inside a ```markdown DocString must NOT prematurely close the DocString
        const nestedBacktick = [
            'Feature: Strict closing',
            '  Scenario: Markdown snippet',
            '    Given docs:',
            '      ```markdown',
            '      ```ts',
            '      | col | val |',
            '      | longer | 1|',
            '      ```',
            '    Then a real table:',
            '      | a | b |',
            '      | longer | 1|'
        ].join('\n');

        assert.deepStrictEqual(
            provider.provideOnTypeFormattingEdits(createMockDocument(nestedBacktick), new vscode.Position(6, 19), '|', fmtOptions, token),
            [],
            'Line after nested ```ts inside ``` DocString must remain protected'
        );

        const afterCloseEdits = provider.provideOnTypeFormattingEdits(createMockDocument(nestedBacktick), new vscode.Position(10, 19), '|', fmtOptions, token);
        assert.ok(afterCloseEdits.length > 0, 'Table after the real closing ``` delimiter should format normally');

        // Trailing text after """ inside a """ DocString must NOT prematurely close the DocString
        const nonClosingQuotes = [
            'Feature: Strict closing quotes',
            '  Scenario: Quote snippet',
            '    Given docs:',
            '      """',
            '      """extra-text',
            '      | col | val |',
            '      | longer | 1|',
            '      """'
        ].join('\n');

        assert.deepStrictEqual(
            provider.provideOnTypeFormattingEdits(createMockDocument(nonClosingQuotes), new vscode.Position(6, 19), '|', fmtOptions, token),
            [],
            'Line after """extra-text inside """ DocString must remain protected'
        );
    });
});
