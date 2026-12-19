import * as assert from 'assert';
import * as vscode from 'vscode';
import * as sinon from 'sinon';
import { GherkinFormattingEditProvider } from '../../formatter';
import { ConfigurationService } from '../../configuration';
import { parseGherkin } from '../../parser';
import {
    compareSemanticGherkinAst,
    isLosslessJsonForFormatting,
    projectSemanticGherkinAst
} from '../../utils/gherkinSemanticEquivalence';

let nextDocVersion = 1;

function createFakeDoc(text: string, eol: '\n' | '\r\n' = '\n', uriPath = '/edt002/sample.feature'): vscode.TextDocument {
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

function createProvider(overrides?: Partial<{
    stepIndentation: number;
    alignTableToKeyword: boolean;
    formatJson: 'tagged' | 'auto' | 'off';
    tagsFormat: 'wrap' | 'singleLine';
    tagsSort: 'preserve' | 'alphabetical';
    emptyLinesBetweenScenarios: number;
}>): GherkinFormattingEditProvider {
    const configService = {
        getConfiguration: () => ({
            indentation: { steps: overrides?.stepIndentation ?? 4 },
            tables: { alignToKeyword: overrides?.alignTableToKeyword ?? true },
            docStrings: {
                alignToKeyword: true,
                formatJson: overrides?.formatJson ?? 'auto'
            },
            tags: {
                format: overrides?.tagsFormat ?? 'wrap',
                sort: overrides?.tagsSort ?? 'preserve'
            },
            emptyLines: { betweenScenarios: overrides?.emptyLinesBetweenScenarios ?? 1 },
            formatter: { enabled: true }
        })
    } as unknown as ConfigurationService;
    return new GherkinFormattingEditProvider(configService);
}

const ACTIVE_TOKEN = { isCancellationRequested: false } as vscode.CancellationToken;

suite('EDT-002: Formatter Semantic Content Preservation Test Suite', () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
    });

    teardown(() => {
        sandbox.restore();
    });

    test('Normal success case: semantic AST before and after formatting is strictly equivalent (layout-only changes)', async () => {
        const provider = createProvider({ tagsSort: 'preserve', formatJson: 'auto' });
        const input = [
            '# Header comment',
            '@billing @priority',
            'Feature: Invoice Processing',
            '  Generates and validates customer invoices.',
            '  Background:',
            '    Given the ledger is initialized',
            '  # Rule section',
            '  @tax',
            '  Rule: Tax calculation',
            '    Scenario Outline: Regional VAT',
            '      When an invoice is generated for "<region>"',
            '        | field | value |',
            '        | currency | EUR |',
            '      Then the VAT rate is "<rate>"',
            '      Examples:',
            '        | region | rate |',
            '        | ES | 21% |',
            ''
        ].join('\n');

        const doc = createFakeDoc(input);
        const edits = await provider.provideDocumentFormattingEdits(doc, {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        assert.strictEqual(edits.length, 1);
        const formatted = edits[0].newText;

        const beforeAst = await parseGherkin(input);
        const afterAst = await parseGherkin(formatted);
        assert.strictEqual(beforeAst.errors.length, 0);
        assert.strictEqual(afterAst.errors.length, 0);

        const comparison = compareSemanticGherkinAst(beforeAst.document!, afterAst.document!, {
            tagsSort: 'preserve',
            formatJson: 'auto'
        });
        assert.strictEqual(comparison.equivalent, true, `Unexpected semantic drift: ${comparison.reason}`);

        // Second pass returns zero edits
        const pass2 = await provider.provideDocumentFormattingEdits(createFakeDoc(formatted), {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        assert.strictEqual(pass2.length, 0);
    });

    test('Multiline DocStrings preserve exact text, indentation, Markdown hashes/pipes, and unsafe JSON numbers or duplicate keys', async () => {
        const provider = createProvider({ formatJson: 'auto' });

        assert.strictEqual(isLosslessJsonForFormatting('{"ok": true, "count": 42}'), true);
        assert.strictEqual(isLosslessJsonForFormatting('{"id": 9007199254740993}'), false, '64-bit integer must not lose precision');
        assert.strictEqual(isLosslessJsonForFormatting('{"price": 10.00}'), false, 'Trailing decimal zero must be preserved');
        assert.strictEqual(isLosslessJsonForFormatting('{"a": 1, "a": 2}'), false, 'Duplicate JSON keys must not be dropped');

        const input = [
            'Feature: Multiline DocStrings',
            '  Scenario: Preserve payloads',
            '    Given a markdown document:',
            '      """markdown',
            '      # Heading inside DocString',
            '      | not | a | gherkin table |',
            '        indented line',
            '      trailing spaces   ',
            '      """',
            '    And a 64-bit JSON payload:',
            '      """json',
            '      {"id": 9007199254740993, "price": 10.00}',
            '      """',
            '    And a duplicate-key JSON payload:',
            '      """json',
            '      {"a": 1, "a": 2}',
            '      """',
            '    And a normal lossless JSON payload:',
            '      """json',
            '      {"b":2,"a":1}',
            '      """',
            ''
        ].join('\n');

        const edits = await provider.provideDocumentFormattingEdits(createFakeDoc(input), {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        assert.strictEqual(edits.length, 1);
        const formatted = edits[0].newText;

        assert.ok(formatted.includes('9007199254740993'), 'Unsafe 64-bit integer must not be corrupted to ...992');
        assert.ok(formatted.includes('10.00'), 'Decimal literal formatting must be preserved');
        assert.ok(formatted.includes('{"a": 1, "a": 2}'), 'Duplicate JSON keys must not be silently dropped');
        assert.ok(formatted.includes('"b": 2,\n'), 'Normal lossless JSON should still be pretty-printed');

        const beforeAst = await parseGherkin(input);
        const afterAst = await parseGherkin(formatted);
        const check = compareSemanticGherkinAst(beforeAst.document!, afterAst.document!, { formatJson: 'auto' });
        assert.strictEqual(check.equivalent, true, `Multiline DocString semantic mismatch: ${check.reason}`);

        const beforeSteps = projectSemanticGherkinAst(beforeAst.document!, { formatJson: 'off' }).feature!.children[0].scenario!.steps;
        const afterSteps = projectSemanticGherkinAst(afterAst.document!, { formatJson: 'off' }).feature!.children[0].scenario!.steps;
        assert.strictEqual(afterSteps[0].docString!.content, beforeSteps[0].docString!.content, 'Markdown DocString must match verbatim');
        assert.strictEqual(afterSteps[1].docString!.content, beforeSteps[1].docString!.content, '64-bit JSON DocString must match verbatim');
        assert.strictEqual(afterSteps[2].docString!.content, beforeSteps[2].docString!.content, 'Duplicate-key JSON DocString must match verbatim');
    });

    test('Escaped pipes, backslashes, Unicode/CJK/emoji, UTF-8 BOM, and inline tag/table comments are preserved losslessly', async () => {
        const provider = createProvider({ tagsSort: 'preserve' });

        const input = [
            '\uFEFF# language: es',
            '@humo # ticket-101',
            '@regresion # ticket-102',
            'Característica: Internacionalización y Escapes 🌍',
            '  Escenario: Valores Unicode y pipes escapados',
            '    Dado los siguientes registros:',
            '      | clave | valor | icono | # fila de cabecera',
            '      | pipe | a\\|b\\|c | 🚀 | # con pipes escapados',
            '      | ruta | C:\\\\Users\\\\café | 🔥 |',
            '      | salto | línea 1\\nlínea 2 | ✅ |',
            '      | cjk | 日本語テスト | 🧪 |',
            '      | barra_n | foo\\\\nbar | ok |',
            ''
        ].join('\r\n');

        const edits = await provider.provideDocumentFormattingEdits(createFakeDoc(input, '\r\n'), {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        assert.strictEqual(edits.length, 1);
        const formatted = edits[0].newText;

        assert.strictEqual(formatted.startsWith('\uFEFF'), true, 'Leading UTF-8 BOM must be preserved');
        assert.ok(formatted.includes('# ticket-101'), 'Inline comment from first tag line must be preserved');
        assert.ok(formatted.includes('# ticket-102'), 'Inline comment from second tag line must be preserved');
        assert.ok(formatted.includes('# fila de cabecera'), 'Inline comment on table header row must be preserved');
        assert.ok(formatted.includes('# con pipes escapados'), 'Inline comment on table body row must be preserved');

        const beforeAst = await parseGherkin(input);
        const afterAst = await parseGherkin(formatted);
        assert.strictEqual(afterAst.errors.length, 0);
        const check = compareSemanticGherkinAst(beforeAst.document!, afterAst.document!, { tagsSort: 'preserve' });
        assert.strictEqual(check.equivalent, true, `Unicode/escape semantic drift: ${check.reason}`);

        // Verify exact unescaped cell values match before and after
        const beforeRows = beforeAst.document!.feature!.children[0].scenario!.steps[0].dataTable!.rows.map(r => r.cells.map(c => c.value));
        const afterRows = afterAst.document!.feature!.children[0].scenario!.steps[0].dataTable!.rows.map(r => r.cells.map(c => c.value));
        assert.deepStrictEqual(afterRows, beforeRows);

        // Second pass must be strictly idempotent
        const pass2 = await provider.provideDocumentFormattingEdits(createFakeDoc(formatted, '\r\n'), {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        assert.strictEqual(pass2.length, 0, 'Preserved inline comments and BOM must remain idempotent on pass 2');
    });

    test('Failure paths: semantic AST guard detects regressions and aborts non-destructively, and malformed input leaves no inconsistent state', async () => {
        const provider = createProvider();

        // 1. Direct AST semantic mismatch detection
        const docA = (await parseGherkin('Feature: Demo\n  @smoke\n  Scenario: One\n    Given user enters "hello"\n')).document!;
        const docModifiedStep = (await parseGherkin('Feature: Demo\n  @smoke\n  Scenario: One\n    Given user enters "changed"\n')).document!;
        const docDroppedTag = (await parseGherkin('Feature: Demo\n  Scenario: One\n    Given user enters "hello"\n')).document!;
        const docAddedComment = (await parseGherkin('# extra\nFeature: Demo\n  @smoke\n  Scenario: One\n    Given user enters "hello"\n')).document!;

        assert.strictEqual(compareSemanticGherkinAst(docA, docModifiedStep).equivalent, false);
        assert.strictEqual(compareSemanticGherkinAst(docA, docDroppedTag).equivalent, false);
        assert.strictEqual(compareSemanticGherkinAst(docA, docAddedComment).equivalent, false);

        // 2. If semantic verification ever fails, provideDocumentFormattingEdits & range formatting abort non-destructively (return [])
        const verifyStub = sandbox.stub(provider, 'verifyFormattedDocumentSemantics').resolves({
            equivalent: false,
            reason: 'Simulated semantic regression'
        });

        const validMessy = 'Feature: Guard\nScenario: S\nGiven step\n';
        const docGuard = createFakeDoc(validMessy, '\n', '/edt002/guard.feature');
        const abortedDocEdits = await provider.provideDocumentFormattingEdits(docGuard, {} as vscode.FormattingOptions, ACTIVE_TOKEN);
        const abortedRangeEdits = await provider.provideDocumentRangeFormattingEdits(
            docGuard,
            new vscode.Range(0, 0, 2, 10),
            {} as vscode.FormattingOptions,
            ACTIVE_TOKEN
        );
        assert.strictEqual(abortedDocEdits.length, 0, 'Document formatter must abort with 0 edits when semantic guard fails');
        assert.strictEqual(abortedRangeEdits.length, 0, 'Range formatter must abort with 0 edits when semantic guard fails');
        verifyStub.restore();

        // 3. Malformed Gherkin inputs do not trigger destructive recovery and leave clean state for later valid formatting
        const malformedInputs = [
            'Feature Missing Colon\n  Scenario: S\n    Given step\n',
            'Feature: Unclosed\n  Scenario: S\n    Given text:\n      """\n      unterminated',
            'Feature: Broken Table\n  Scenario: S\n    Given data:\n      | a | b |\n      | only_one |\n',
            'Feature: Broken\n  Given orphan step outside scenario\n'
        ];
        for (const bad of malformedInputs) {
            const badDoc = createFakeDoc(bad, '\n', '/edt002/guard.feature');
            const edits = await provider.provideDocumentFormattingEdits(badDoc, {} as vscode.FormattingOptions, ACTIVE_TOKEN);
            assert.strictEqual(edits.length, 0, 'Malformed input must never be destructively rewritten');
        }

        // Valid formatting on the same URI still succeeds cleanly afterwards
        const recoveredEdits = await provider.provideDocumentFormattingEdits(
            createFakeDoc(validMessy, '\n', '/edt002/guard.feature'),
            {} as vscode.FormattingOptions,
            ACTIVE_TOKEN
        );
        assert.strictEqual(recoveredEdits.length, 1);
        assert.strictEqual(recoveredEdits[0].newText, 'Feature: Guard\n\n  Scenario: S\n      Given step\n');
    });
});
