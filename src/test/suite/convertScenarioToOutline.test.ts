import * as assert from 'assert';
import * as vscode from 'vscode';
import {
    GherkinCodeActionProvider,
    buildConvertScenarioToOutlineEdit,
    escapeGherkinTableCell,
    extractStepLiterals
} from '../../codeAction';
import { SymbolCache, StepDefinition } from '../../cache';
import { compileBehavePatternDetails } from '../../stepMatcher';
import { parseGherkin } from '../../parser';
import { diagnosticRegistry } from '../../rules';

function createMockDocument(
    text: string,
    uriStr: string = 'file:///convert-outline.feature',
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
        getText: (range?: vscode.Range) => {
            if (!range) {
                return text;
            }
            if (range.start.line === range.end.line) {
                return lines[range.start.line].slice(range.start.character, range.end.character);
            }
            const out: string[] = [lines[range.start.line].slice(range.start.character)];
            for (let i = range.start.line + 1; i < range.end.line; i++) {
                out.push(lines[i]);
            }
            out.push(lines[range.end.line].slice(0, range.end.character));
            return out.join(eol === vscode.EndOfLine.CRLF ? '\r\n' : '\n');
        },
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

function createSeededSymbolCache(defs: Array<{ type: 'given' | 'when' | 'then' | 'step'; pattern: string; matcherType?: 'parse' | 'cfparse' | 're' }>): SymbolCache {
    const cache = new SymbolCache();
    const uri = vscode.Uri.file('/workspace/steps/store_steps.py');
    const stepDefs: StepDefinition[] = defs.map((d, idx) => {
        const matcherType = d.matcherType ?? 'parse';
        const compiled = compileBehavePatternDetails(d.pattern, matcherType);
        const regex = compiled.ok && compiled.regexSource
            ? new RegExp(compiled.regexSource, compiled.flags)
            : undefined;
        return {
            id: `${uri.toString()}:${idx * 3}`,
            type: d.type,
            rawPattern: d.pattern,
            matcherType,
            isRawString: true,
            regex,
            requiredLiterals: [],
            unboundedWildcardCount: 0,
            evaluable: Boolean(regex),
            uri,
            location: new vscode.Location(uri, new vscode.Position(idx * 3, 0)),
            decoratorRange: new vscode.Range(idx * 3, 0, idx * 3, 30),
            functionName: `step_${idx}`
        };
    });

    const internal = cache as unknown as {
        state: string;
        wildcardBucket: StepDefinition[];
    };
    internal.state = 'ready';
    internal.wildcardBucket = stepDefs;
    return cache;
}

suite('Convert Scenario to Scenario Outline Test Suite', () => {
    setup(() => {
        diagnosticRegistry.clear();
    });

    test('extractStepLiterals extracts quoted strings and standalone numbers while ignoring contractions and non-numeric tokens', () => {
        const step = 'the user\'s "alice" buys \'gold\' v2 item_1 on 2026-12-24 (v1.2.3) at 10:30 for $19.99 with -5% and 42 units and "  padded  "';
        const extracted = extractStepLiterals(step);

        assert.deepStrictEqual(
            extracted.map(e => ({ kind: e.kind, value: e.value })),
            [
                { kind: 'double-quoted', value: 'alice' },
                { kind: 'single-quoted', value: 'gold' },
                { kind: 'number', value: '19.99' },
                { kind: 'number', value: '-5' },
                { kind: 'number', value: '42' }
            ]
        );
    });

    test('converts a plain English Scenario with strings and numbers into a valid Scenario Outline', async () => {
        const content = [
            'Feature: Store checkout',
            '',
            '  Scenario: Purchase items',
            '    Given the user "alice" is logged into the store',
            '    When the user adds "Laptop" with quantity 2 to the cart',
            '    Then the cart total should be 1999.98'
        ].join('\n');

        const doc = createMockDocument(content);
        const result = buildConvertScenarioToOutlineEdit(doc, new vscode.Range(3, 10, 3, 10));
        assert.ok(result, 'Expected a conversion edit from inside a step line');
        assert.strictEqual(result.outlineKeyword, 'Scenario Outline');
        assert.strictEqual(result.examplesKeyword, 'Examples');
        assert.strictEqual(result.extractedLiteralCount, 4);

        const updated = applyWorkspaceEditToText(content, doc.uri, result.edit);
        assert.strictEqual(
            updated,
            [
                'Feature: Store checkout',
                '',
                '  Scenario Outline: Purchase items',
                '    Given the user "<param1>" is logged into the store',
                '    When the user adds "<param2>" with quantity <param3> to the cart',
                '    Then the cart total should be <param4>',
                '',
                '    Examples:',
                '      | param1 | param2 | param3 | param4  |',
                '      | alice  | Laptop | 2      | 1999.98 |'
            ].join('\n')
        );

        const parsed = await parseGherkin(updated);
        assert.strictEqual(parsed.errors.length, 0, 'Converted outline must parse cleanly with zero errors');
        const scenario = parsed.document?.feature?.children[0]?.scenario;
        assert.strictEqual(scenario?.keyword, 'Scenario Outline');
        assert.strictEqual(scenario?.examples.length, 1);
        assert.deepStrictEqual(
            scenario?.examples[0].tableHeader?.cells.map(c => c.value),
            ['param1', 'param2', 'param3', 'param4']
        );
        assert.deepStrictEqual(
            scenario?.examples[0].tableBody[0].cells.map(c => c.value),
            ['alice', 'Laptop', '2', '1999.98']
        );
    });

    test('reuses identical literals and avoids colliding with existing placeholders', async () => {
        const content = [
            'Feature: Reuse',
            '  Scenario: Repeat literal with <param1>',
            '    Given the user "alice" logs in',
            '    Then the user "alice" sees <param2> notifications and 3 alerts'
        ].join('\n');

        const doc = createMockDocument(content);
        const result = buildConvertScenarioToOutlineEdit(doc, new vscode.Range(2, 0, 2, 0));
        assert.ok(result);

        const updated = applyWorkspaceEditToText(content, doc.uri, result.edit);
        assert.strictEqual(
            updated,
            [
                'Feature: Reuse',
                '  Scenario Outline: Repeat literal with <param1>',
                '    Given the user "<param3>" logs in',
                '    Then the user "<param3>" sees <param2> notifications and <param4> alerts',
                '',
                '    Examples:',
                '      | param3 | param4 |',
                '      | alice  | 3      |'
            ].join('\n')
        );

        const parsed = await parseGherkin(updated);
        assert.strictEqual(parsed.errors.length, 0);
    });

    test('escapes pipes and backslashes in Examples cells with lossless Gherkin round-trip', async () => {
        assert.strictEqual(escapeGherkinTableCell('Book | Hardback'), 'Book \\| Hardback');
        assert.strictEqual(escapeGherkinTableCell('C:\\temp\\file'), 'C:\\\\temp\\\\file');

        const content = [
            'Feature: Escaping',
            '  Scenario: Special characters',
            '    Given the product "Book | Hardback" is stored at "C:\\temp\\a"'
        ].join('\n');

        const doc = createMockDocument(content);
        const result = buildConvertScenarioToOutlineEdit(doc, new vscode.Range(1, 2, 1, 2));
        assert.ok(result);

        const updated = applyWorkspaceEditToText(content, doc.uri, result.edit);
        const parsed = await parseGherkin(updated);
        assert.strictEqual(parsed.errors.length, 0, 'Escaped table cells must parse cleanly');
        const rowCells = parsed.document?.feature?.children[0]?.scenario?.examples[0]?.tableBody[0]?.cells.map(c => c.value);
        assert.deepStrictEqual(rowCells, ['Book | Hardback', 'C:\\temp\\a']);
    });

    test('preserves DataTables, DocStrings, Rule indentation, and following tagged scenarios', async () => {
        const content = [
            'Feature: Complex structure',
            '',
            '  Rule: Checkout rules',
            '    Scenario: Payload with docstring and table',
            '      Given the user "alice" submits payload',
            '        """json',
            '        { "note": "Scenario: fake header inside docstring", "count": 99 }',
            '        """',
            '      And the cart contains 2 items',
            '        | sku  | qty |',
            '        | A100 | 2   |',
            '',
            '    @smoke',
            '    Scenario: Next scenario',
            '      Given the user "bob" logs out'
        ].join('\n');

        const doc = createMockDocument(content);
        const result = buildConvertScenarioToOutlineEdit(doc, new vscode.Range(4, 10, 4, 10));
        assert.ok(result);

        const updated = applyWorkspaceEditToText(content, doc.uri, result.edit);
        assert.strictEqual(
            updated,
            [
                'Feature: Complex structure',
                '',
                '  Rule: Checkout rules',
                '    Scenario Outline: Payload with docstring and table',
                '      Given the user "<param1>" submits payload',
                '        """json',
                '        { "note": "Scenario: fake header inside docstring", "count": 99 }',
                '        """',
                '      And the cart contains <param2> items',
                '        | sku  | qty |',
                '        | A100 | 2   |',
                '',
                '      Examples:',
                '        | param1 | param2 |',
                '        | alice  | 2      |',
                '',
                '    @smoke',
                '    Scenario: Next scenario',
                '      Given the user "bob" logs out'
            ].join('\n')
        );

        const parsed = await parseGherkin(updated);
        assert.strictEqual(parsed.errors.length, 0);
    });

    test('infers meaningful parameter names from matching Python step definitions in SymbolCache', async () => {
        const symbolCache = createSeededSymbolCache([
            { type: 'given', pattern: 'the user "{username}" is logged into the store' },
            { type: 'when', pattern: 'the user adds "{item}" with quantity {qty:d} to the cart' },
            { type: 'then', pattern: 'the cart total should be {expected:f}' }
        ]);

        const content = [
            'Feature: Smart naming',
            '  Scenario: Buy two items',
            '    Given the user "alice" is logged into the store',
            '    When the user adds "Laptop" with quantity 1 to the cart',
            '    And the user adds "Mouse" with quantity 2 to the cart',
            '    Then the cart total should be 1025.50'
        ].join('\n');

        const doc = createMockDocument(content);
        const result = buildConvertScenarioToOutlineEdit(doc, new vscode.Range(1, 2, 1, 2), { symbolCache });
        assert.ok(result);

        const updated = applyWorkspaceEditToText(content, doc.uri, result.edit);
        assert.strictEqual(
            updated,
            [
                'Feature: Smart naming',
                '  Scenario Outline: Buy two items',
                '    Given the user "<username>" is logged into the store',
                '    When the user adds "<item>" with quantity <qty> to the cart',
                '    And the user adds "<item_2>" with quantity <qty_2> to the cart',
                '    Then the cart total should be <expected>',
                '',
                '    Examples:',
                '      | username | item   | qty | item_2 | qty_2 | expected |',
                '      | alice    | Laptop | 1   | Mouse  | 2     | 1025.50  |'
            ].join('\n')
        );

        const parsed = await parseGherkin(updated);
        assert.strictEqual(parsed.errors.length, 0);
    });

    test('supports localized Gherkin dialects (Spanish, French, German)', async () => {
        const fixtures = [
            {
                code: 'es',
                content: [
                    '# language: es',
                    'Característica: Tienda',
                    '  Escenario: Comprar producto',
                    '    Dado el usuario "ana" inicia sesión',
                    '    Entonces el total es 25.5'
                ].join('\n'),
                expectedOutline: 'Esquema del escenario',
                expectedExamples: 'Ejemplos'
            },
            {
                code: 'fr',
                content: [
                    '# language: fr',
                    'Fonctionnalité: Boutique',
                    '  Scénario: Acheter un article',
                    '    Soit l\'utilisateur "claire" connecté',
                    '    Alors le total vaut 40'
                ].join('\n'),
                expectedOutline: 'Plan du scénario',
                expectedExamples: 'Exemples'
            },
            {
                code: 'de',
                content: [
                    '# language: de',
                    'Funktionalität: Laden',
                    '  Szenario: Artikel kaufen',
                    '    Angenommen der Benutzer "max" ist angemeldet',
                    '    Dann beträgt die Summe 99.95'
                ].join('\n'),
                expectedOutline: 'Szenariogrundriss',
                expectedExamples: 'Beispiele'
            }
        ];

        for (const fx of fixtures) {
            const doc = createMockDocument(fx.content, `file:///convert_${fx.code}.feature`);
            const result = buildConvertScenarioToOutlineEdit(doc, new vscode.Range(3, 5, 3, 5));
            assert.ok(result, `[${fx.code}] expected conversion result`);
            assert.strictEqual(result.outlineKeyword, fx.expectedOutline);
            assert.strictEqual(result.examplesKeyword, fx.expectedExamples);

            const updated = applyWorkspaceEditToText(fx.content, doc.uri, result.edit);
            assert.ok(updated.includes(`${fx.expectedOutline}:`), `[${fx.code}] missing localized outline keyword`);
            assert.ok(updated.includes(`${fx.expectedExamples}:`), `[${fx.code}] missing localized examples keyword`);

            const parsed = await parseGherkin(updated);
            assert.strictEqual(parsed.errors.length, 0, `[${fx.code}] converted file must parse with zero errors`);
        }
    });

    test('handles zero-literal scenarios on header only and rejects non-convertible blocks', async () => {
        const zeroLiteralDoc = createMockDocument([
            'Feature: Plain',
            '  Background:',
            '    Given system is ready',
            '  Scenario: No literals yet',
            '    Given the user is logged in',
            '    Then the dashboard is visible',
            '  Scenario Outline: Already an outline',
            '    Given the user "<name>" exists',
            '    Examples:',
            '      | name  |',
            '      | alice |',
            '  Scenario: Already has examples',
            '    Given item "book"',
            '    Examples:',
            '      | x |',
            '      | 1 |'
        ].join('\n'));

        // Feature header -> undefined
        assert.strictEqual(buildConvertScenarioToOutlineEdit(zeroLiteralDoc, new vscode.Range(0, 0, 0, 0)), undefined);
        // Background -> undefined
        assert.strictEqual(buildConvertScenarioToOutlineEdit(zeroLiteralDoc, new vscode.Range(2, 4, 2, 4)), undefined);
        // Zero-literal step line -> undefined (no noisy lightbulb on steps with nothing to extract)
        assert.strictEqual(buildConvertScenarioToOutlineEdit(zeroLiteralDoc, new vscode.Range(4, 4, 4, 4)), undefined);
        // Zero-literal Scenario header -> allowed, scaffolds starter Examples table
        const headerScaffold = buildConvertScenarioToOutlineEdit(zeroLiteralDoc, new vscode.Range(3, 2, 3, 2));
        assert.ok(headerScaffold, 'Header line of zero-literal scenario should allow scaffolding Scenario Outline');
        assert.strictEqual(headerScaffold.extractedLiteralCount, 0);
        const scaffoldedText = applyWorkspaceEditToText(zeroLiteralDoc.getText(), zeroLiteralDoc.uri, headerScaffold.edit);
        assert.ok(scaffoldedText.includes('Scenario Outline: No literals yet'));
        assert.ok(scaffoldedText.includes('| param1 |'));
        assert.ok(scaffoldedText.includes('| value  |'));

        // Existing Scenario Outline -> undefined
        assert.strictEqual(buildConvertScenarioToOutlineEdit(zeroLiteralDoc, new vscode.Range(6, 2, 6, 2)), undefined);
        // Plain Scenario that already has Examples: -> undefined (handled by scenario-with-examples Quick Fix)
        assert.strictEqual(buildConvertScenarioToOutlineEdit(zeroLiteralDoc, new vscode.Range(11, 2, 11, 2)), undefined);
        // Multi-scenario selection spanning two blocks -> undefined
        assert.strictEqual(buildConvertScenarioToOutlineEdit(zeroLiteralDoc, new vscode.Range(3, 0, 7, 0)), undefined);
    });

    test('GherkinCodeActionProvider exposes RefactorRewrite, honors context.only, and stays enabled in Restricted Mode', () => {
        const origIsTrusted = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted');
        Object.defineProperty(vscode.workspace, 'isTrusted', {
            get: () => false,
            configurable: true
        });

        try {
            const symbolCache = createSeededSymbolCache([
                { type: 'given', pattern: 'the user "{username}" logs in' }
            ]);
            const provider = new GherkinCodeActionProvider(symbolCache);
            const doc = createMockDocument(
                'Feature: Auth\n  Scenario: Login\n    Given the user "alice" logs in',
                'untitled:Untitled-1',
                { languageId: 'feature' }
            );

            // Default invocation returns RefactorRewrite and is enabled even when workspace is untrusted
            const actions = provider.provideCodeActions(
                doc,
                new vscode.Range(2, 10, 2, 10),
                { diagnostics: [], only: undefined, triggerKind: vscode.CodeActionTriggerKind.Invoke },
                { isCancellationRequested: false } as vscode.CancellationToken
            );
            const rewriteAction = actions.find(a => a.kind?.value === vscode.CodeActionKind.RefactorRewrite.value);
            assert.ok(rewriteAction, 'Expected Convert to Scenario Outline RefactorRewrite action');
            assert.strictEqual(rewriteAction.title, "Convert to 'Scenario Outline'");
            assert.strictEqual(rewriteAction.disabled, undefined, 'In-memory .feature refactor must remain enabled in Restricted Mode');
            assert.ok(rewriteAction.edit && rewriteAction.edit.size > 0);

            // context.only = Refactor includes it
            const refactorOnly = provider.provideCodeActions(
                doc,
                new vscode.Range(2, 10, 2, 10),
                { diagnostics: [], only: vscode.CodeActionKind.Refactor, triggerKind: vscode.CodeActionTriggerKind.Invoke },
                { isCancellationRequested: false } as vscode.CancellationToken
            );
            assert.ok(refactorOnly.some(a => a.kind?.value === vscode.CodeActionKind.RefactorRewrite.value));

            // context.only = QuickFix excludes it
            const quickFixOnly = provider.provideCodeActions(
                doc,
                new vscode.Range(2, 10, 2, 10),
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
});
