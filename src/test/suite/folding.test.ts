import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { GherkinFoldingRangeProvider } from '../../folding';

function createMockDocument(content: string, uriStr: string): vscode.TextDocument {
    const lines = content.split(/\r?\n/);
    const uri = vscode.Uri.parse(uriStr);
    return {
        uri,
        version: 1,
        languageId: 'feature',
        lineCount: lines.length,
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

function hasRange(
    ranges: vscode.FoldingRange[],
    start: number,
    end: number,
    kind?: vscode.FoldingRangeKind
): boolean {
    return ranges.some(r => r.start === start && r.end === end && (kind === undefined || r.kind === kind));
}

suite('Gherkin Folding & Language Configuration Test Suite', () => {
    const provider = new GherkinFoldingRangeProvider();
    const token = { isCancellationRequested: false } as vscode.CancellationToken;

    test('folds Feature, Background, Rule (with nested Background), Scenario, Examples, DataTable, DocString, and comment blocks', async () => {
        const content = [
            '# Header comment line 1',          // 0
            '# Header comment line 2',          // 1
            'Feature: Checkout',                // 2
            '  Background:',                    // 3
            '    Given catalog is loaded',      // 4
            '    And prices are synced',        // 5
            '',                                 // 6
            '  Scenario: JSON DocString and table', // 7
            '    Given the payload is:',        // 8
            '      """json',                    // 9
            '      {',                          // 10
            '',                                 // 11 (blank line inside DocString)
            '        "id": 1',                  // 12
            '      }',                          // 13
            '      """',                        // 14
            '    When items are added:',        // 15
            '      | item | qty |',             // 16
            '      | Book | 2   |',             // 17
            '      | Mug  | 1   |',             // 18
            '',                                 // 19
            '  Rule: Discounts',                // 20
            '    Background:',                  // 21
            '      Given promo engine is up',   // 22
            '      And tax rules are loaded',   // 23
            '',                                 // 24
            '    Scenario Outline: Tiers',      // 25
            '      Given tier <tier>',          // 26
            '      Examples: Standard',         // 27
            '        | tier |',                 // 28
            '        | gold |',                 // 29
            '        | vip  |'                  // 30
        ].join('\n');

        const doc = createMockDocument(content, 'file:///folding-full.feature');
        const ranges = await provider.provideFoldingRanges(doc, {}, token);

        assert.ok(hasRange(ranges, 0, 1, vscode.FoldingRangeKind.Comment), 'Header comment block should fold');
        assert.ok(hasRange(ranges, 2, 30, vscode.FoldingRangeKind.Region), 'Feature should fold');
        assert.ok(hasRange(ranges, 3, 5, vscode.FoldingRangeKind.Region), 'Feature Background should fold');
        assert.ok(hasRange(ranges, 7, 18, vscode.FoldingRangeKind.Region), 'Scenario should fold through trailing table');
        assert.ok(hasRange(ranges, 9, 14, vscode.FoldingRangeKind.Region), 'DocString with blank line should fold cleanly');
        assert.ok(hasRange(ranges, 16, 18, vscode.FoldingRangeKind.Region), 'DataTable should fold');
        assert.ok(hasRange(ranges, 20, 30, vscode.FoldingRangeKind.Region), 'Rule should fold through nested outline');
        assert.ok(hasRange(ranges, 21, 23, vscode.FoldingRangeKind.Region), 'Rule Background should fold');
        assert.ok(hasRange(ranges, 25, 30, vscode.FoldingRangeKind.Region), 'Scenario Outline should fold through Examples');
        assert.ok(hasRange(ranges, 27, 30, vscode.FoldingRangeKind.Region), 'Examples block should fold');
    });

    test('folds backtick (```) DocStrings with blank lines and multiple Examples tables', async () => {
        const content = [
            'Feature: Templates',               // 0
            '  Scenario Template: XML payloads',// 1
            '    Given body <kind>:',           // 2
            '      ```xml',                     // 3
            '      <root>',                     // 4
            '',                                 // 5
            '        <item/>',                  // 6
            '      </root>',                    // 7
            '      ```',                        // 8
            '    Examples: First batch',        // 9
            '      | kind |',                   // 10
            '      | a    |',                   // 11
            '    Examples: Header only',        // 12
            '      | kind |'                    // 13
        ].join('\n');

        const doc = createMockDocument(content, 'file:///folding-backtick-multi-ex.feature');
        const ranges = await provider.provideFoldingRanges(doc, {}, token);

        assert.ok(hasRange(ranges, 0, 13, vscode.FoldingRangeKind.Region), 'Feature should fold');
        assert.ok(hasRange(ranges, 1, 13, vscode.FoldingRangeKind.Region), 'Scenario Template should fold');
        assert.ok(hasRange(ranges, 3, 8, vscode.FoldingRangeKind.Region), 'Backtick DocString should fold');
        assert.ok(hasRange(ranges, 9, 11, vscode.FoldingRangeKind.Region), 'First Examples table should fold');
        assert.ok(hasRange(ranges, 12, 13, vscode.FoldingRangeKind.Region), 'Header-only Examples table should fold');
    });

    test('folds multiple comment blocks including trailing EOF comments and ignores single comment lines', async () => {
        const content = [
            '# Standalone single comment',      // 0 (must NOT fold)
            'Feature: Comments',                // 1
            '  # Mid-file note 1',              // 2
            '  # Mid-file note 2',              // 3
            '  # Mid-file note 3',              // 4
            '  Scenario: One',                  // 5
            '    Given something',              // 6
            '# Trailing comment 1',             // 7
            '# Trailing comment 2'              // 8
        ].join('\n');

        const doc = createMockDocument(content, 'file:///folding-comments-eof.feature');
        const ranges = await provider.provideFoldingRanges(doc, {}, token);

        assert.ok(!ranges.some(r => r.start === 0), 'Single comment line must not produce a folding range');
        assert.ok(hasRange(ranges, 2, 4, vscode.FoldingRangeKind.Comment), 'Mid-file comment block should fold');
        assert.ok(hasRange(ranges, 7, 8, vscode.FoldingRangeKind.Comment), 'Trailing EOF comment block should fold');
        assert.ok(hasRange(ranges, 1, 8, vscode.FoldingRangeKind.Region), 'Feature should fold through EOF');
    });

    test('trims trailing blank lines from Feature folding range and handles empty single-line constructs', async () => {
        const content = [
            'Feature: Minimal',                 // 0
            '  Scenario: Empty scenario',       // 1
            '  Scenario: Single-row table',     // 2
            '    Given one row:',               // 3
            '      | only |',                   // 4
            '',                                 // 5
            '   '                               // 6
        ].join('\n');

        const doc = createMockDocument(content, 'file:///folding-trailing-blanks.feature');
        const ranges = await provider.provideFoldingRanges(doc, {}, token);

        assert.ok(hasRange(ranges, 0, 4, vscode.FoldingRangeKind.Region), 'Feature should stop at last non-empty line');
        assert.ok(!ranges.some(r => r.start === 1 && r.end === 1), 'Empty scenario must not create a 1-line fold');
        assert.ok(hasRange(ranges, 2, 4, vscode.FoldingRangeKind.Region), 'Scenario with single-row table should fold');
        assert.ok(!ranges.some(r => r.start === 4), 'Single-row DataTable must not create a folding range');
    });

    test('supports localized Gherkin dialects (Spanish, French, German, Portuguese)', async () => {
        const dialects = [
            {
                uri: 'file:///folding-es.feature',
                content: [
                    '# language: es',
                    'Característica: Carrito',
                    '  Regla: Totales',
                    '    Escenario: Agregar producto',
                    '      Dado que el usuario entra',
                    '      Entonces ve el total'
                ].join('\n')
            },
            {
                uri: 'file:///folding-fr.feature',
                content: [
                    '# language: fr',
                    'Fonctionnalité: Panier',
                    '  Règle: Totaux',
                    '    Scénario: Ajouter un article',
                    '      Soit un utilisateur connecté',
                    '      Alors le total est affiché'
                ].join('\n')
            },
            {
                uri: 'file:///folding-de.feature',
                content: [
                    '# language: de',
                    'Funktionalität: Warenkorb',
                    '  Regel: Summen',
                    '    Szenario: Artikel hinzufügen',
                    '      Angenommen ein Benutzer ist angemeldet',
                    '      Dann wird die Summe angezeigt'
                ].join('\n')
            },
            {
                uri: 'file:///folding-pt.feature',
                content: [
                    '# language: pt',
                    'Funcionalidade: Carrinho',
                    '  Regra: Totais',
                    '    Cenário: Adicionar item',
                    '      Dado que o usuário está logado',
                    '      Então o total aparece'
                ].join('\n')
            }
        ];

        for (const d of dialects) {
            const doc = createMockDocument(d.content, d.uri);
            const ranges = await provider.provideFoldingRanges(doc, {}, token);

            assert.ok(hasRange(ranges, 1, 5, vscode.FoldingRangeKind.Region), `Feature should fold for ${d.uri}`);
            assert.ok(hasRange(ranges, 2, 5, vscode.FoldingRangeKind.Region), `Rule should fold for ${d.uri}`);
            assert.ok(hasRange(ranges, 3, 5, vscode.FoldingRangeKind.Region), `Scenario should fold for ${d.uri}`);
        }
    });

    test('gracefully returns comment ranges even when Gherkin AST has syntax errors', async () => {
        const content = [
            '# Comment 1',
            '# Comment 2',
            'Feature Missing Colon',
            '  Givn broken step'
        ].join('\n');

        const doc = createMockDocument(content, 'file:///folding-broken.feature');
        const ranges = await provider.provideFoldingRanges(doc, {}, token);

        assert.strictEqual(ranges.length, 1);
        assert.strictEqual(ranges[0].start, 0);
        assert.strictEqual(ranges[0].end, 1);
        assert.strictEqual(ranges[0].kind, vscode.FoldingRangeKind.Comment);
    });

    test('handles whitespace-only documents and deduplicates identical spans cleanly', async () => {
        const blankDoc = createMockDocument('\n   \n\t\n', 'file:///folding-blank.feature');
        assert.deepStrictEqual(await provider.provideFoldingRanges(blankDoc, {}, token), []);

        const singleFeatureDoc = createMockDocument(
            ['Feature: Single', '  Scenario: Only child', '    Given one step'].join('\n'),
            'file:///folding-dedup.feature'
        );
        const ranges = await provider.provideFoldingRanges(singleFeatureDoc, {}, token);
        const keys = ranges.map(r => `${r.start}:${r.end}`);
        assert.strictEqual(new Set(keys).size, keys.length, 'Folding ranges must never contain duplicate start:end pairs');
    });

    test('returns safely when cancelled before or during folding computation and on 1-line docs', async () => {
        const shortDoc = createMockDocument('Feature: Single line', 'file:///folding-short.feature');
        assert.deepStrictEqual(await provider.provideFoldingRanges(shortDoc, {}, token), []);

        const doc = createMockDocument('# c1\n# c2\nFeature: A\n  Scenario: B\n    Given c', 'file:///folding-cancel.feature');
        const cancelledBefore = { isCancellationRequested: true } as vscode.CancellationToken;
        assert.deepStrictEqual(await provider.provideFoldingRanges(doc, {}, cancelledBefore), []);

        // Simulate cancellation triggered right after comment scanning (second read returns true)
        let checks = 0;
        const cancelledMidway = {
            get isCancellationRequested() {
                checks++;
                return checks >= 2;
            }
        } as vscode.CancellationToken;
        const partial = await provider.provideFoldingRanges(doc, {}, cancelledMidway);
        assert.strictEqual(partial.length, 1, 'Should return already-collected comment range when cancelled mid-way');
        assert.strictEqual(partial[0].kind, vscode.FoldingRangeKind.Comment);
    });

    test('internal helpers gracefully handle missing closing DocString delimiter and all-blank ranges', () => {
        const doc = createMockDocument('    """\n    unclosed line', 'file:///folding-unclosed.feature');
        const closingLine = (provider as any).findClosingDelimiterLine(doc, 0, '"""');
        assert.strictEqual(closingLine, 0, 'Unclosed DocString should fall back to opening line');

        const emptyDoc = createMockDocument('   \n\t\n', 'file:///folding-empty-lines.feature');
        const lastNonEmpty = (provider as any).findLastNonEmptyLine(emptyDoc, 2);
        assert.strictEqual(lastNonEmpty, 0, 'All-blank document should fall back to line 0');
    });

    test('language-configuration.json defines complete comments, brackets, pairs, wordPattern, and multi-dialect indentation rules', () => {
        const rootDir = path.resolve(__dirname, '../../..');
        const configPath = path.join(rootDir, 'language-configuration.json');
        const pkgPath = path.join(rootDir, 'package.json');

        assert.ok(fs.existsSync(configPath), 'language-configuration.json must exist at repository root');
        const langConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

        const featureLang = pkg.contributes.languages.find((l: any) => l.id === 'feature');
        assert.strictEqual(featureLang?.configuration, './language-configuration.json');

        // Comments
        assert.strictEqual(langConfig.comments?.lineComment, '#');

        // Brackets
        const bracketKeys = (langConfig.brackets || []).map((b: [string, string]) => `${b[0]}${b[1]}`);
        for (const expected of ['<>', '()', '[]', '{}']) {
            assert.ok(bracketKeys.includes(expected), `Missing bracket pair ${expected}`);
        }

        // Auto-closing pairs
        const autoPairs: Array<{ open: string; close: string; notIn?: string[] }> = langConfig.autoClosingPairs || [];
        for (const open of ['"""', '```', '"', "'", '<']) {
            const pair = autoPairs.find(p => p.open === open);
            assert.ok(pair, `Missing autoClosingPair for ${open}`);
            assert.ok(pair.notIn?.includes('comment'), `autoClosingPair ${open} should exclude comments`);
        }
        for (const [open, close] of [['(', ')'], ['[', ']'], ['{', '}']]) {
            assert.ok(autoPairs.some(p => p.open === open && p.close === close), `Missing autoClosingPair ${open}${close}`);
        }

        // Surrounding pairs (including Gherkin table pipes)
        const surroundKeys = (langConfig.surroundingPairs || []).map((p: [string, string]) => `${p[0]}${p[1]}`);
        for (const expected of ['""', "''", '<>', '()', '[]', '{}', '||']) {
            assert.ok(surroundKeys.includes(expected), `Missing surroundingPair ${expected}`);
        }

        // Multi-dialect indentation rules (EN, ES, FR, DE, PT)
        const incRegex = new RegExp(langConfig.indentationRules.increaseIndentPattern);
        const decRegex = new RegExp(langConfig.indentationRules.decreaseIndentPattern);

        const featureHeaders = [
            'Feature: Checkout',
            'Característica: Carrito',
            'Fonctionnalité: Panier',
            'Funktionalität: Warenkorb',
            'Funcionalidade: Carrinho'
        ];
        for (const header of featureHeaders) {
            assert.ok(incRegex.test(header), `increaseIndentPattern should match "${header}"`);
            assert.ok(!decRegex.test(header), `decreaseIndentPattern must NOT match root header "${header}"`);
        }

        const nestedHeaders = [
            '  Rule: Pricing',
            '  Background:',
            '  Scenario: Login',
            '  Scenario Outline: Tiers',
            '  Scenario Template: Tiers',
            '  Examples: Standard',
            '  Regla: Precios',
            '  Antecedentes:',
            '  Escenario: Prueba',
            '  Esquema del escenario: Niveles',
            '  Ejemplos:',
            '  Règle: Prix',
            '  Contexte:',
            '  Scénario: Connexion',
            '  Plan du scénario: Niveaux',
            '  Exemples:',
            '  Regel: Preise',
            '  Grundlage:',
            '  Szenario: Anmeldung',
            '  Szenariogrundriss: Stufen',
            '  Beispiele:',
            '  Regra: Preços',
            '  Contexto:',
            '  Cenário: Login',
            '  Esquema do Cenário: Níveis',
            '  Exemplos:'
        ];
        for (const header of nestedHeaders) {
            assert.ok(incRegex.test(header), `increaseIndentPattern should match "${header}"`);
            assert.ok(decRegex.test(header), `decreaseIndentPattern should match "${header}"`);
        }

        const nonHeaders = [
            '    Given a user logs in',
            '    When clicking submit',
            '    Then total is 42',
            '    Dado que el usuario entra',
            '    | item | qty |',
            '    # Scenario: commented out'
        ];
        for (const line of nonHeaders) {
            assert.ok(!incRegex.test(line), `increaseIndentPattern must NOT match "${line}"`);
            assert.ok(!decRegex.test(line), `decreaseIndentPattern must NOT match "${line}"`);
        }

        // wordPattern compiles and tokenizes words cleanly
        const wordRegex = new RegExp(langConfig.wordPattern, 'g');
        const matches: string[] = 'Given <user_id> pays 12.50 | active |'.match(wordRegex) || [];
        assert.ok(matches.includes('Given'));
        assert.ok(matches.includes('user_id'));
        assert.ok(matches.includes('12.50'));
        assert.ok(matches.includes('active'));
        assert.ok(!matches.includes('|'));
    });
});
