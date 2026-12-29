import * as assert from 'assert';
import * as vscode from 'vscode';
import { GherkinFormattingEditProvider } from '../../formatter';
import { ConfigurationService } from '../../configuration';
import { parseGherkin } from '../../parser';

interface MockFormatterConfig {
    indentation: { steps: number };
    tables: { alignToKeyword: boolean };
    docStrings: { alignToKeyword: boolean; formatJson: 'tagged' | 'auto' | 'off' };
    tags: { format: 'wrap' | 'singleLine'; sort: 'preserve' | 'alphabetical' };
    emptyLines: { betweenScenarios: number };
    formatter: { enabled: boolean };
}

let nextDocVersion = 1;

function createFakeDocument(text: string, eol: '\n' | '\r\n' = '\n', uriPath = '/fmt-idemp/test.feature'): vscode.TextDocument {
    const lines = text.split(/\r?\n/);
    return {
        uri: vscode.Uri.file(uriPath),
        version: nextDocVersion++,
        eol: eol === '\r\n' ? vscode.EndOfLine.CRLF : vscode.EndOfLine.LF,
        lineCount: lines.length,
        getText: (range?: vscode.Range) => {
            if (!range) {
                return text;
            }
            const sliced = lines.slice(range.start.line, range.end.line + 1);
            if (sliced.length === 1) {
                return sliced[0].slice(range.start.character, range.end.character);
            }
            sliced[0] = sliced[0].slice(range.start.character);
            sliced[sliced.length - 1] = sliced[sliced.length - 1].slice(0, range.end.character);
            return sliced.join(eol);
        },
        lineAt: (lineOrPos: number | vscode.Position) => {
            const idx = typeof lineOrPos === 'number' ? lineOrPos : lineOrPos.line;
            const lineText = lines[idx] ?? '';
            return {
                lineNumber: idx,
                text: lineText,
                range: new vscode.Range(idx, 0, idx, lineText.length),
                rangeIncludingLineBreak: new vscode.Range(idx, 0, idx, lineText.length),
                firstNonWhitespaceCharacterIndex: Math.max(0, lineText.search(/\S/)),
                isEmptyOrWhitespace: lineText.trim().length === 0
            };
        }
    } as unknown as vscode.TextDocument;
}

function applyEditsToText(text: string, edits: readonly vscode.TextEdit[], eol: '\n' | '\r\n'): string {
    const sorted = [...edits].sort((a, b) => {
        if (a.range.start.line !== b.range.start.line) {
            return b.range.start.line - a.range.start.line;
        }
        return b.range.start.character - a.range.start.character;
    });
    let current = text;
    for (const edit of sorted) {
        const lines = current.split(/\r?\n/);
        const before = lines.slice(0, edit.range.start.line);
        const after = lines.slice(edit.range.end.line + 1);
        const prefix = (lines[edit.range.start.line] ?? '').slice(0, edit.range.start.character);
        const suffix = (lines[edit.range.end.line] ?? '').slice(edit.range.end.character);
        const replaced = (prefix + edit.newText + suffix).split(/\r?\n/);
        current = [...before, ...replaced, ...after].join(eol);
    }
    return current;
}

function createProvider(cfg: MockFormatterConfig): GherkinFormattingEditProvider {
    const configService = {
        getConfiguration: () => cfg
    } as unknown as ConfigurationService;
    return new GherkinFormattingEditProvider(configService);
}

const TOKEN_ACTIVE = { isCancellationRequested: false } as vscode.CancellationToken;
const TOKEN_CANCELLED = { isCancellationRequested: true } as vscode.CancellationToken;

const SETTING_MATRIX: ReadonlyArray<{ name: string; cfg: MockFormatterConfig }> = [
    {
        name: 'custom-default',
        cfg: {
            indentation: { steps: 4 },
            tables: { alignToKeyword: true },
            docStrings: { alignToKeyword: true, formatJson: 'auto' },
            tags: { format: 'wrap', sort: 'preserve' },
            emptyLines: { betweenScenarios: 1 },
            formatter: { enabled: true }
        }
    },
    {
        name: 'strict-sorted-tagged',
        cfg: {
            indentation: { steps: 4 },
            tables: { alignToKeyword: true },
            docStrings: { alignToKeyword: true, formatJson: 'tagged' },
            tags: { format: 'wrap', sort: 'alphabetical' },
            emptyLines: { betweenScenarios: 1 },
            formatter: { enabled: true }
        }
    },
    {
        name: 'minimal-zero-blanks',
        cfg: {
            indentation: { steps: 2 },
            tables: { alignToKeyword: false },
            docStrings: { alignToKeyword: false, formatJson: 'off' },
            tags: { format: 'singleLine', sort: 'preserve' },
            emptyLines: { betweenScenarios: 0 },
            formatter: { enabled: true }
        }
    },
    {
        name: 'two-blanks-singleline-sorted',
        cfg: {
            indentation: { steps: 2 },
            tables: { alignToKeyword: false },
            docStrings: { alignToKeyword: true, formatJson: 'auto' },
            tags: { format: 'singleLine', sort: 'alphabetical' },
            emptyLines: { betweenScenarios: 2 },
            formatter: { enabled: true }
        }
    }
];

async function assertIdempotentDocumentFormat(
    provider: GherkinFormattingEditProvider,
    input: string,
    eol: '\n' | '\r\n',
    label: string
): Promise<string> {
    const doc1 = createFakeDocument(input, eol);
    const edits1 = await provider.provideDocumentFormattingEdits(doc1, {} as vscode.FormattingOptions, TOKEN_ACTIVE);
    const pass1 = edits1.length > 0 ? edits1[0].newText : input;

    // Formatted output must always remain valid Gherkin with zero syntax errors
    const parsedPass1 = await parseGherkin(pass1);
    assert.strictEqual(
        parsedPass1.errors.length,
        0,
        `${label}: pass 1 produced invalid Gherkin syntax: ${parsedPass1.errors.map(e => e.message).join('; ')}`
    );

    // Second pass must produce zero edits and identical text
    const doc2 = createFakeDocument(pass1, eol);
    const edits2 = await provider.provideDocumentFormattingEdits(doc2, {} as vscode.FormattingOptions, TOKEN_ACTIVE);
    assert.strictEqual(
        edits2.length,
        0,
        `${label}: expected 0 second-pass edits, got ${edits2.length}\nPASS 1:\n${JSON.stringify(pass1)}\nPASS 2:\n${JSON.stringify(edits2[0]?.newText)}`
    );

    if (eol === '\r\n' && pass1.includes('\n')) {
        assert.strictEqual(
            pass1.replace(/\r\n/g, '').includes('\n'),
            false,
            `${label}: CRLF document must not introduce bare LF line endings`
        );
    }

    return pass1;
}

suite('Formatter Idempotence Test Suite', () => {
    test('Normal success case & matrix: format(format(x)) === format(x) across settings profiles, Rules, Tables, Comments, CRLF, and multilingual dialects', async () => {
        const fixtures: ReadonlyArray<{ name: string; text: string; eol: '\n' | '\r\n' }> = [
            {
                name: 'english-rules-background-tables-comments-crlf',
                eol: '\r\n',
                text: [
                    '# File header comment',
                    '@zeta @alpha',
                    'Feature: Billing Engine',
                    '  Feature description line 1',
                    '',
                    '  Feature description line 2',
                    '  Background:',
                    '    Given billing service is running',
                    '  # Rule comment',
                    '  @ruleB @ruleA',
                    '  Rule: Promotional discounts',
                    '    Rule description',
                    '    Background:',
                    '      Given promotion engine is active',
                    '    # Scenario comment',
                    '    @smoke @checkout',
                    '    Scenario Outline: Apply coupon',
                    '      When I submit order "<item>" with table:',
                    '        | key | value |',
                    '        | pipe | a\\|b |',
                    '        | slash | c:\\\\dir |',
                    '        | newline | line1\\nline2 |',
                    '      Then total is "<total>"',
                    '      @ex1',
                    '      Examples: Active codes',
                    '        | item | total |',
                    '        | book | 15 |',
                    ''
                ].join('\r\n')
            },
            {
                name: 'spanish-dialect-rules-tables',
                eol: '\n',
                text: [
                    '# language: es',
                    '@humo @pagos',
                    'Característica: Pagos',
                    '  Antecedentes:',
                    '    Dado un usuario autenticado',
                    '  Regla: Descuentos',
                    '    Esquema del escenario: Cupón válido',
                    '      Cuando aplica el cupón "<codigo>"',
                    '        | campo | valor |',
                    '        | moneda | EUR |',
                    '      Entonces el total es "<total>"',
                    '      Ejemplos:',
                    '        | codigo | total |',
                    '        | VIP20 | 80 |',
                    ''
                ].join('\n')
            },
            {
                name: 'german-dialect-crlf-no-trailing-eof',
                eol: '\r\n',
                text: [
                    '# language: de',
                    'Funktionalität: Anmeldung',
                    '  Regel: Passwort',
                    '    Szenario: Erfolgreich',
                    '      Angenommen der Benutzer existiert',
                    '      Wenn er sich anmeldet',
                    '      Dann sieht er das Dashboard'
                ].join('\r\n')
            },
            {
                name: 'french-dialect-json-docstring',
                eol: '\n',
                text: [
                    '# language: fr',
                    'Fonctionnalité: API',
                    '  Scénario: Réponse JSON',
                    '    Soit une charge utile:',
                    '      """json',
                    '      {"b":2,"a":1}',
                    '      """',
                    '    Alors le statut est 200',
                    ''
                ].join('\n')
            }
        ];

        for (const entry of SETTING_MATRIX) {
            const provider = createProvider(entry.cfg);
            for (const fx of fixtures) {
                await assertIdempotentDocumentFormat(provider, fx.text, fx.eol, `${entry.name}/${fx.name}`);
            }
        }
    });

    test('Regression: empty DocStrings and escaped DocString delimiters preserve semantics, stay valid Gherkin, and remain idempotent', async () => {
        const provider = createProvider(SETTING_MATRIX[0].cfg);

        // 1. Empty DocString must not insert a phantom blank line or swallow the comment/step after it
        const emptyDocInput = [
            'Feature: Empty DocStrings',
            '  Scenario: Empty block',
            '    Given an empty payload:',
            '      """',
            '      """',
            '    # comment right after empty docstring',
            '    When I submit it',
            ''
        ].join('\n');

        const emptyFormatted = await assertIdempotentDocumentFormat(provider, emptyDocInput, '\n', 'empty-docstring');
        assert.ok(emptyFormatted.includes('# comment right after empty docstring'), 'Comment after empty DocString must be preserved');
        assert.ok(emptyFormatted.includes('When I submit it'), 'Step after empty DocString must be preserved');
        assert.strictEqual(
            /"""\n\n\s*"""/.test(emptyFormatted),
            false,
            'Empty DocString must not gain a phantom blank line'
        );

        // 2. Escaped triple-quote and triple-backtick delimiters on their own lines must stay escaped and parse cleanly
        const escapedQuotesInput = [
            'Feature: Escaped DocString Delimiters',
            '  Scenario: Triple quotes',
            '    Given a markdown snippet:',
            '      """',
            '      \\"\\"\\"',
            '      hello \\"\\"\\" world',
            '      """',
            '    And a backtick snippet:',
            '      ```',
            '      \\`\\`\\`',
            '      ```',
            '    Then both parse cleanly',
            ''
        ].join('\n');

        const escapedFormatted = await assertIdempotentDocumentFormat(provider, escapedQuotesInput, '\n', 'escaped-delimiters');
        const origAst = await parseGherkin(escapedQuotesInput);
        const formattedAst = await parseGherkin(escapedFormatted);
        const origContents = origAst.document!.feature!.children[0].scenario!.steps.slice(0, 2).map(s => s.docString!.content);
        const formattedContents = formattedAst.document!.feature!.children[0].scenario!.steps.slice(0, 2).map(s => s.docString!.content);
        assert.deepStrictEqual(formattedContents, origContents, 'Escaped DocString semantics must remain identical after formatting');
    });

    test('Regression: tables with intervening comments align unified column widths, comment-only files stay at column 0, and blank lines between tags collapse', async () => {
        const provider = createProvider(SETTING_MATRIX[0].cfg);

        // 1. DataTable and Examples with comments between rows share unified column widths
        const tableCommentInput = [
            'Feature: Table Comments',
            '  Scenario Outline: Users',
            '    Given users:',
            '      | name | role |',
            '      # admins',
            '      | alexander | administrator |',
            '      | bob | user |',
            '    Then "<name>" has access',
            '    Examples:',
            '      | name |',
            '      # sample row',
            '      | alexander |',
            ''
        ].join('\n');

        const tableFormatted = await assertIdempotentDocumentFormat(provider, tableCommentInput, '\n', 'table-comments');
        assert.ok(tableFormatted.includes('| name      | role          |'), 'Header row before comment must align with wider rows after comment');
        assert.ok(tableFormatted.includes('| alexander | administrator |'));
        assert.ok(tableFormatted.includes('# admins'), 'Intervening table comment must be preserved');
        assert.ok(tableFormatted.includes('| name      |\n'), 'Examples header must align across intervening comment');

        // 2. Comment-only file must stay at column 0 (never misclassified as indented description)
        const commentOnlyInput = '# Header note\r\n# Second note\r\n';
        const commentOnlyFormatted = await assertIdempotentDocumentFormat(provider, commentOnlyInput, '\r\n', 'comment-only');
        assert.strictEqual(commentOnlyFormatted, '# Header note\r\n# Second note\r\n');

        // 3. Blank lines between multi-line tags must collapse so no stray blank line separates tags from Scenario
        const splitTagsInput = [
            'Feature: Split Tags',
            '  @tagA',
            '',
            '  @tagB',
            '  Scenario: Tagged',
            '    Given ready',
            ''
        ].join('\n');
        const splitTagsFormatted = await assertIdempotentDocumentFormat(provider, splitTagsInput, '\n', 'split-tags');
        assert.ok(
            splitTagsFormatted.includes('  @tagA @tagB\n  Scenario: Tagged'),
            `Merged tags should sit directly above Scenario without a stray blank line, got:\n${splitTagsFormatted}`
        );
    });

    test('Range formatting and on-type table formatting are idempotent (including tables with comments and CRLF)', async () => {
        const provider = createProvider(SETTING_MATRIX[1].cfg);

        const source = [
            'Feature: Range Idempotence',
            '  Scenario: Table with comment',
            '    Given users:',
            '      | id | role |',
            '      # privileged',
            '      | 1000 | administrator |',
            '    Then ok',
            ''
        ].join('\r\n');

        // Select only line 5 (row after comment) — range must expand across comment to include header on line 3
        const doc1 = createFakeDocument(source, '\r\n');
        const range1 = new vscode.Range(5, 0, 5, doc1.lineAt(5).text.length);
        const edits1 = await provider.provideDocumentRangeFormattingEdits(doc1, range1, {} as vscode.FormattingOptions, TOKEN_ACTIVE);
        assert.strictEqual(edits1.length, 1);
        assert.strictEqual(edits1[0].range.start.line, 3, 'Table group range should expand across intervening comment to header row');
        const afterRange1 = applyEditsToText(source, edits1, '\r\n');

        const doc2 = createFakeDocument(afterRange1, '\r\n');
        const range2 = new vscode.Range(5, 0, 5, doc2.lineAt(5).text.length);
        const edits2 = await provider.provideDocumentRangeFormattingEdits(doc2, range2, {} as vscode.FormattingOptions, TOKEN_ACTIVE);
        assert.strictEqual(edits2.length, 0, 'Second-pass range formatting on same table must produce 0 edits');

        // On-type table formatting idempotence
        const onTypeSource = [
            'Feature: OnType',
            '  Scenario: S',
            '    Given table:',
            '      | a | b |',
            '      | longvalue | x |',
            ''
        ].join('\n');
        const otDoc1 = createFakeDocument(onTypeSource, '\n');
        const otEdits1 = provider.provideOnTypeFormattingEdits(
            otDoc1,
            new vscode.Position(4, otDoc1.lineAt(4).text.length),
            '|',
            {} as vscode.FormattingOptions,
            TOKEN_ACTIVE
        );
        assert.ok(otEdits1.length > 0, 'First on-type pass should align header row');
        const afterOt1 = applyEditsToText(onTypeSource, otEdits1, '\n');

        const otDoc2 = createFakeDocument(afterOt1, '\n');
        const otEdits2 = provider.provideOnTypeFormattingEdits(
            otDoc2,
            new vscode.Position(4, otDoc2.lineAt(4).text.length),
            '|',
            {} as vscode.FormattingOptions,
            TOKEN_ACTIVE
        );
        assert.strictEqual(otEdits2.length, 0, 'Second on-type pass on aligned table must produce 0 edits');
    });

    test('Failure paths: incomplete or invalid Gherkin and cancellation return zero edits without corrupting subsequent valid formatting', async () => {
        const provider = createProvider(SETTING_MATRIX[0].cfg);

        const brokenSamples = [
            'Feature Missing Colon\n  Scenario: S\n    Given a\n',
            'Feature: Unclosed DocString\n  Scenario: S\n    Given payload:\n      """\n      still typing\n',
            'Feature: Uneven Table\n  Scenario: S\n    Given table:\n      | a | b |\n      | only-one |\n',
            '   Given orphan step without feature\n'
        ];

        for (const broken of brokenSamples) {
            const doc = createFakeDocument(broken, '\n', '/fmt-idemp/shared.feature');
            const docEdits = await provider.provideDocumentFormattingEdits(doc, {} as vscode.FormattingOptions, TOKEN_ACTIVE);
            const rangeEdits = await provider.provideDocumentRangeFormattingEdits(
                doc,
                new vscode.Range(0, 0, doc.lineCount - 1, doc.lineAt(doc.lineCount - 1).text.length),
                {} as vscode.FormattingOptions,
                TOKEN_ACTIVE
            );
            assert.strictEqual(docEdits.length, 0, 'Incomplete/invalid input must not produce document edits');
            assert.strictEqual(rangeEdits.length, 0, 'Incomplete/invalid input must not produce range edits');
        }

        // Cancelled token returns [] cleanly
        const validDoc = createFakeDocument('Feature: Valid\nScenario: S\nGiven a\n', '\n', '/fmt-idemp/shared.feature');
        const cancelledEdits = await provider.provideDocumentFormattingEdits(validDoc, {} as vscode.FormattingOptions, TOKEN_CANCELLED);
        assert.strictEqual(cancelledEdits.length, 0, 'Cancelled format request must return zero edits');

        // Subsequent valid format on the exact same URI recovers cleanly and is idempotent
        const recovered = await assertIdempotentDocumentFormat(
            provider,
            'Feature: Valid\nScenario: S\nGiven a\n',
            '\n',
            'post-failure-recovery'
        );
        assert.strictEqual(recovered, 'Feature: Valid\n\n  Scenario: S\n      Given a\n');
    });

    test('Range formatting stays idempotent with emptyLines.betweenScenarios >= 2, expands intervening comments inside tables/tags, and formats 4-quote DocStrings', async () => {
        const provider = createProvider({
            ...SETTING_MATRIX[0].cfg,
            emptyLines: { betweenScenarios: 2 }
        });

        // 1. Repeated single-line range format on Scenario preceded by 2 blank lines must produce 0 edits (never grow blank lines)
        const spacedDocText = [
            'Feature: Spaced Scenarios',
            '',
            '  Scenario: First',
            '    Given one',
            '',
            '',
            '  Scenario: Second',
            '    Given two',
            ''
        ].join('\n');
        const spacedDoc = createFakeDocument(spacedDocText, '\n');
        const scenarioTwoRange = new vscode.Range(6, 0, 6, spacedDoc.lineAt(6).text.length);
        const editsPass1 = await provider.provideDocumentRangeFormattingEdits(spacedDoc, scenarioTwoRange, {} as vscode.FormattingOptions, TOKEN_ACTIVE);
        assert.strictEqual(editsPass1.length, 0, 'Already-formatted Scenario with 2 blank lines must produce 0 range edits');

        // 2. Selection starting on an intervening # comment inside a table expands to the whole table
        const commentedTable = [
            'Feature: Table Comment Boundary',
            '  Scenario: S',
            '    Given table:',
            '      | id | name |',
            '      # middle comment',
            '      | 1000 | long-name |',
            ''
        ].join('\n');
        const tableDoc = createFakeDocument(commentedTable, '\n');
        const commentToRowRange = new vscode.Range(4, 0, 5, tableDoc.lineAt(5).text.length);
        const tableRangeEdits = await provider.provideDocumentRangeFormattingEdits(tableDoc, commentToRowRange, {} as vscode.FormattingOptions, TOKEN_ACTIVE);
        assert.strictEqual(tableRangeEdits.length, 1);
        assert.strictEqual(tableRangeEdits[0].range.start.line, 3, 'Range starting on intervening table comment must expand up to table header');

        // 3. 4-quote DocString closing fence (`""""`) formats cleanly and is idempotent
        const fourQuoteDoc = [
            'Feature: Four Quotes',
            '  Scenario: S',
            '    Given text:',
            '      """"',
            '      hello',
            '      """"',
            ''
        ].join('\n');
        const formattedFourQuote = await assertIdempotentDocumentFormat(provider, fourQuoteDoc, '\n', 'four-quote-docstring');
        assert.ok(formattedFourQuote.includes('hello'));
    });
});
