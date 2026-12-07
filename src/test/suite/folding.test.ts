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

suite('Gherkin Folding & Language Configuration Test Suite', () => {
    const provider = new GherkinFoldingRangeProvider();
    const token = { isCancellationRequested: false } as vscode.CancellationToken;

    test('folds Feature, Background, Rule, Scenario, Examples, DataTable, DocString, and comment blocks', async () => {
        const content = [
            '# Header comment line 1',       // 0
            '# Header comment line 2',       // 1
            'Feature: Checkout',             // 2
            '  Background:',                 // 3
            '    Given catalog is loaded',   // 4
            '    And prices are synced',     // 5
            '',                              // 6
            '  Scenario: JSON DocString and table', // 7
            '    Given the payload is:',     // 8
            '      """json',                 // 9
            '      {',                       // 10
            '',                              // 11 (blank line inside DocString!)
            '        "id": 1',               // 12
            '      }',                       // 13
            '      """',                     // 14
            '    When items are added:',     // 15
            '      | item | qty |',          // 16
            '      | Book | 2   |',          // 17
            '      | Mug  | 1   |',          // 18
            '',                              // 19
            '  Rule: Discounts',             // 20
            '    Scenario Outline: Tiers',   // 21
            '      Given tier <tier>',       // 22
            '      Examples: Standard',      // 23
            '        | tier |',              // 24
            '        | gold |',              // 25
            '        | vip  |'               // 26
        ].join('\n');

        const doc = createMockDocument(content, 'file:///folding-full.feature');
        const ranges = await provider.provideFoldingRanges(doc, {}, token);

        const hasRange = (start: number, end: number, kind?: vscode.FoldingRangeKind) =>
            ranges.some(r => r.start === start && r.end === end && (kind === undefined || r.kind === kind));

        assert.ok(hasRange(0, 1, vscode.FoldingRangeKind.Comment), 'Comment block should fold');
        assert.ok(hasRange(2, 26, vscode.FoldingRangeKind.Region), 'Feature should fold');
        assert.ok(hasRange(3, 5, vscode.FoldingRangeKind.Region), 'Background should fold');
        assert.ok(hasRange(7, 18, vscode.FoldingRangeKind.Region), 'Scenario should fold through trailing table');
        assert.ok(hasRange(9, 14, vscode.FoldingRangeKind.Region), 'DocString with blank line should fold cleanly');
        assert.ok(hasRange(16, 18, vscode.FoldingRangeKind.Region), 'DataTable should fold');
        assert.ok(hasRange(20, 26, vscode.FoldingRangeKind.Region), 'Rule should fold through nested outline');
        assert.ok(hasRange(21, 26, vscode.FoldingRangeKind.Region), 'Scenario Outline should fold through Examples');
        assert.ok(hasRange(23, 26, vscode.FoldingRangeKind.Region), 'Examples block should fold');
    });

    test('supports localized Gherkin dialects (Spanish)', async () => {
        const content = [
            '# language: es',                 // 0
            'Característica: Carrito',        // 1
            '  Escenario: Agregar producto',  // 2
            '    Dado que el usuario entra',  // 3
            '    Entonces ve el total'        // 4
        ].join('\n');

        const doc = createMockDocument(content, 'file:///folding-es.feature');
        const ranges = await provider.provideFoldingRanges(doc, {}, token);

        assert.ok(ranges.some(r => r.start === 1 && r.end === 4), 'Spanish Feature should fold');
        assert.ok(ranges.some(r => r.start === 2 && r.end === 4), 'Spanish Scenario should fold');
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

    test('returns empty array when cancelled or document has fewer than 2 lines', async () => {
        const shortDoc = createMockDocument('Feature: Single line', 'file:///folding-short.feature');
        assert.deepStrictEqual(await provider.provideFoldingRanges(shortDoc, {}, token), []);

        const doc = createMockDocument('Feature: A\n  Scenario: B\n    Given c', 'file:///folding-cancel.feature');
        const cancelled = { isCancellationRequested: true } as vscode.CancellationToken;
        assert.deepStrictEqual(await provider.provideFoldingRanges(doc, {}, cancelled), []);
    });

    test('language-configuration.json defines valid comments, pairs, and indentation rules', () => {
        const rootDir = path.resolve(__dirname, '../../..');
        const configPath = path.join(rootDir, 'language-configuration.json');
        const pkgPath = path.join(rootDir, 'package.json');

        assert.ok(fs.existsSync(configPath), 'language-configuration.json must exist at repository root');
        const langConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

        const featureLang = pkg.contributes.languages.find((l: any) => l.id === 'feature');
        assert.strictEqual(featureLang?.configuration, './language-configuration.json');
        assert.strictEqual(langConfig.comments?.lineComment, '#');
        assert.ok(Array.isArray(langConfig.autoClosingPairs) && langConfig.autoClosingPairs.some((p: any) => p.open === '"""'));
        assert.ok(Array.isArray(langConfig.surroundingPairs) && langConfig.surroundingPairs.some((p: any) => p[0] === '"'));

        const incRegex = new RegExp(langConfig.indentationRules.increaseIndentPattern);
        assert.ok(incRegex.test('  Scenario: Login'));
        assert.ok(incRegex.test('  Examples: Books'));
        assert.ok(incRegex.test('  Escenario: Prueba'));
        assert.ok(!incRegex.test('    Given a user logs in'));
    });
});
