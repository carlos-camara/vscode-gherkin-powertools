import * as assert from 'assert';
import * as vscode from 'vscode';
import {
    GherkinCodeActionProvider,
    buildExtractCommonStepsToBackgroundEdit
} from '../../codeAction';
import { parseGherkin } from '../../parser';
import { diagnosticRegistry } from '../../rules';

function createMockDocument(
    text: string,
    uriStr: string = 'file:///extract-bg.feature',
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

suite('Extract Common Steps to Background Test Suite', () => {
    setup(() => {
        diagnosticRegistry.clear();
    });

    test('extracts shared Given prefix into a new Background above tagged first scenario and promotes remaining And to Given', async () => {
        const content = [
            'Feature: Store checkout',
            '',
            '  @smoke',
            '  Scenario: Buy laptop',
            '    Given the store is open',
            '    And the user "alice" is logged in',
            '    And the cart contains "Laptop"',
            '    When the user checks out',
            '    Then the order is confirmed',
            '',
            '  Scenario: Empty cart checkout',
            '    Given the store is open',
            '    And the user "alice" is logged in',
            '    When the user checks out',
            '    Then an empty cart warning is shown'
        ].join('\n');

        const doc = createMockDocument(content);
        const result = buildExtractCommonStepsToBackgroundEdit(doc, new vscode.Range(4, 4, 4, 4));
        assert.ok(result, 'Expected extraction result when cursor is on shared Given step');
        assert.strictEqual(result.backgroundKeyword, 'Background');
        assert.strictEqual(result.extractedStepCount, 2);
        assert.strictEqual(result.scenarioCount, 2);
        assert.strictEqual(result.appendedToExisting, false);
        assert.strictEqual(result.scopeKind, 'feature');

        const updated = applyWorkspaceEditToText(content, doc.uri, result.edit);
        assert.strictEqual(
            updated,
            [
                'Feature: Store checkout',
                '',
                '  Background:',
                '    Given the store is open',
                '    And the user "alice" is logged in',
                '',
                '  @smoke',
                '  Scenario: Buy laptop',
                '    Given the cart contains "Laptop"',
                '    When the user checks out',
                '    Then the order is confirmed',
                '',
                '  Scenario: Empty cart checkout',
                '    When the user checks out',
                '    Then an empty cart warning is shown'
            ].join('\n')
        );

        const parsed = await parseGherkin(updated);
        assert.strictEqual(parsed.errors.length, 0, 'Extracted Background must parse with zero errors');
        const bgSteps = parsed.document?.feature?.children[0]?.background?.steps.map(s => s.text);
        assert.deepStrictEqual(bgSteps, ['the store is open', 'the user "alice" is logged in']);
    });

    test('appends shared Given steps cleanly to an existing Background block using And', async () => {
        const content = [
            'Feature: Account settings',
            '',
            '  Background:',
            '    Given the database is seeded',
            '',
            '  Scenario: Update email',
            '    Given the user is signed in',
            '    When the user changes email',
            '',
            '  Scenario: Update password',
            '    Given the user is signed in',
            '    When the user changes password'
        ].join('\n');

        const doc = createMockDocument(content);
        const result = buildExtractCommonStepsToBackgroundEdit(doc, new vscode.Range(6, 4, 6, 4));
        assert.ok(result);
        assert.strictEqual(result.appendedToExisting, true);
        assert.strictEqual(result.extractedStepCount, 1);

        const updated = applyWorkspaceEditToText(content, doc.uri, result.edit);
        assert.strictEqual(
            updated,
            [
                'Feature: Account settings',
                '',
                '  Background:',
                '    Given the database is seeded',
                '    And the user is signed in',
                '',
                '  Scenario: Update email',
                '    When the user changes email',
                '',
                '  Scenario: Update password',
                '    When the user changes password'
            ].join('\n')
        );

        const parsed = await parseGherkin(updated);
        assert.strictEqual(parsed.errors.length, 0);
    });

    test('isolates Rule-scoped Background extraction without affecting sibling Rules', async () => {
        const content = [
            'Feature: Discounts',
            '',
            '  Rule: VIP customers',
            '    Scenario: VIP 10% off',
            '      Given a VIP customer account',
            '      When they place an order',
            '',
            '    Scenario: VIP free shipping',
            '      Given a VIP customer account',
            '      When they choose express delivery',
            '',
            '  Rule: Guest customers',
            '    Scenario: Guest checkout',
            '      Given a guest session',
            '      When they place an order'
        ].join('\n');

        const doc = createMockDocument(content);

        // Cursor on Feature header -> undefined because Rule 2 does NOT share VIP precondition
        assert.strictEqual(buildExtractCommonStepsToBackgroundEdit(doc, new vscode.Range(0, 0, 0, 0)), undefined);
        // Cursor in Rule 2 (only 1 scenario) -> undefined
        assert.strictEqual(buildExtractCommonStepsToBackgroundEdit(doc, new vscode.Range(13, 6, 13, 6)), undefined);

        // Cursor on shared step inside Rule 1 -> creates Rule-level Background strictly inside Rule 1
        const result = buildExtractCommonStepsToBackgroundEdit(doc, new vscode.Range(4, 6, 4, 6));
        assert.ok(result);
        assert.strictEqual(result.scopeKind, 'rule');
        assert.strictEqual(result.scenarioCount, 2);

        const updated = applyWorkspaceEditToText(content, doc.uri, result.edit);
        assert.strictEqual(
            updated,
            [
                'Feature: Discounts',
                '',
                '  Rule: VIP customers',
                '    Background:',
                '      Given a VIP customer account',
                '',
                '    Scenario: VIP 10% off',
                '      When they place an order',
                '',
                '    Scenario: VIP free shipping',
                '      When they choose express delivery',
                '',
                '  Rule: Guest customers',
                '    Scenario: Guest checkout',
                '      Given a guest session',
                '      When they place an order'
            ].join('\n')
        );

        const parsed = await parseGherkin(updated);
        assert.strictEqual(parsed.errors.length, 0);
    });

    test('moves identical attached Data Tables cleanly and stops when Data Table content differs', async () => {
        const matchingContent = [
            'Feature: Catalog',
            '  Scenario: Search',
            '    Given the following products exist:',
            '      | name   | price |',
            '      | Laptop | 999   |',
            '    When the user searches "Laptop"',
            '',
            '  Scenario: Filter',
            '    Given the following products exist:',
            '      | name   | price |',
            '      | Laptop | 999   |',
            '    When the user filters under 1000'
        ].join('\n');

        const matchingDoc = createMockDocument(matchingContent);
        const result = buildExtractCommonStepsToBackgroundEdit(matchingDoc, new vscode.Range(2, 4, 2, 4));
        assert.ok(result);
        const updated = applyWorkspaceEditToText(matchingContent, matchingDoc.uri, result.edit);
        const parsed = await parseGherkin(updated);
        assert.strictEqual(parsed.errors.length, 0);
        assert.ok(updated.includes('  Background:\n    Given the following products exist:\n      | name   | price |\n      | Laptop | 999   |'));

        const differingContent = matchingContent.replace('| Laptop | 999   |\n    When the user filters', '| Mouse  | 25    |\n    When the user filters');
        const diffDoc = createMockDocument(differingContent);
        assert.strictEqual(
            buildExtractCommonStepsToBackgroundEdit(diffDoc, new vscode.Range(2, 4, 2, 4)),
            undefined,
            'Steps with different attached Data Tables must not be extracted as common'
        );
    });

    test('moves identical attached DocStrings cleanly and preserves empty lines without trailing spaces', async () => {
        const content = [
            'Feature: Payload setup',
            '  Scenario: First request',
            '    Given the request body is:',
            '      """json',
            '      {"a": 1}',
            '',
            '      {"b": 2}',
            '      """',
            '    When the client sends POST',
            '',
            '  Scenario: Second request',
            '    Given the request body is:',
            '      """json',
            '      {"a": 1}',
            '',
            '      {"b": 2}',
            '      """',
            '    When the client sends PUT'
        ].join('\n');

        const doc = createMockDocument(content);
        const result = buildExtractCommonStepsToBackgroundEdit(doc, new vscode.Range(2, 4, 2, 4));
        assert.ok(result, 'Expected extraction result for identical DocString step');
        const updated = applyWorkspaceEditToText(content, doc.uri, result.edit);

        assert.strictEqual(
            updated,
            [
                'Feature: Payload setup',
                '  Background:',
                '    Given the request body is:',
                '      """json',
                '      {"a": 1}',
                '',
                '      {"b": 2}',
                '      """',
                '',
                '  Scenario: First request',
                '    When the client sends POST',
                '',
                '  Scenario: Second request',
                '    When the client sends PUT'
            ].join('\n')
        );

        const parsed = await parseGherkin(updated);
        assert.strictEqual(parsed.errors.length, 0, 'Extracted DocString Background must parse with zero errors');
    });

    test('never extracts Scenario Outline <placeholder> steps into Background', async () => {
        const content = [
            'Feature: Outline safety',
            '  Scenario Outline: First outline',
            '    Given the system is online',
            '    And the user "<name>" is loaded',
            '    When they click submit',
            '    Examples:',
            '      | name  |',
            '      | alice |',
            '',
            '  Scenario Outline: Second outline',
            '    Given the system is online',
            '    And the user "<name>" is loaded',
            '    When they click cancel',
            '    Examples:',
            '      | name |',
            '      | bob  |'
        ].join('\n');

        const doc = createMockDocument(content);
        const result = buildExtractCommonStepsToBackgroundEdit(doc, new vscode.Range(2, 4, 2, 4));
        assert.ok(result);
        assert.strictEqual(result.extractedStepCount, 1, 'Only non-placeholder step should be extracted');

        const updated = applyWorkspaceEditToText(content, doc.uri, result.edit);
        assert.ok(updated.includes('  Background:\n    Given the system is online'));
        assert.ok(updated.includes('  Scenario Outline: First outline\n    Given the user "<name>" is loaded'));
        assert.ok(updated.includes('  Scenario Outline: Second outline\n    Given the user "<name>" is loaded'));

        const parsed = await parseGherkin(updated);
        assert.strictEqual(parsed.errors.length, 0);
    });

    test('supports localized Gherkin dialects (Spanish, French, German)', async () => {
        const fixtures = [
            {
                code: 'es',
                content: [
                    '# language: es',
                    'Característica: Pedidos',
                    '  Escenario: Primero',
                    '    Dado la tienda está abierta',
                    '    Y el usuario está conectado',
                    '    Cuando compra un artículo',
                    '',
                    '  Escenario: Segundo',
                    '    Dado la tienda está abierta',
                    '    Cuando cierra sesión'
                ].join('\n'),
                expectedBg: 'Antecedentes:',
                expectedPromoted: '    Dado el usuario está conectado'
            },
            {
                code: 'fr',
                content: [
                    '# language: fr',
                    'Fonctionnalité: Boutique',
                    '  Scénario: Premier',
                    '    Soit la boutique ouverte',
                    '    Et le client connecté',
                    '    Quand il paie',
                    '',
                    '  Scénario: Second',
                    '    Soit la boutique ouverte',
                    '    Quand il quitte'
                ].join('\n'),
                expectedBg: 'Contexte:',
                expectedPromoted: '    Soit le client connecté'
            },
            {
                code: 'de',
                content: [
                    '# language: de',
                    'Funktionalität: Laden',
                    '  Szenario: Erster',
                    '    Angenommen der Laden ist offen',
                    '    Und der Benutzer ist angemeldet',
                    '    Wenn er bezahlt',
                    '',
                    '  Szenario: Zweiter',
                    '    Angenommen der Laden ist offen',
                    '    Wenn er geht'
                ].join('\n'),
                expectedBg: 'Grundlage:',
                expectedPromoted: '    Angenommen der Benutzer ist angemeldet'
            }
        ];

        for (const fx of fixtures) {
            const doc = createMockDocument(fx.content, `file:///extract_bg_${fx.code}.feature`);
            const result = buildExtractCommonStepsToBackgroundEdit(doc, new vscode.Range(3, 4, 3, 4));
            assert.ok(result, `[${fx.code}] expected extraction result`);

            const updated = applyWorkspaceEditToText(fx.content, doc.uri, result.edit);
            assert.ok(updated.includes(fx.expectedBg), `[${fx.code}] missing localized ${fx.expectedBg}`);
            assert.ok(updated.includes(fx.expectedPromoted), `[${fx.code}] remaining continuation must be promoted to primary Given`);

            const parsed = await parseGherkin(updated);
            assert.strictEqual(parsed.errors.length, 0, `[${fx.code}] extracted file must parse with zero errors`);
        }
    });

    test('rejects single scenario, non-Given common steps, and cursor outside shared prefix', () => {
        const nonGivenDoc = createMockDocument([
            'Feature: Actions',
            '  Scenario: One',
            '    When the user clicks save',
            '    Then result is ok',
            '  Scenario: Two',
            '    When the user clicks save',
            '    Then toast is shown'
        ].join('\n'));
        assert.strictEqual(buildExtractCommonStepsToBackgroundEdit(nonGivenDoc, new vscode.Range(2, 4, 2, 4)), undefined);

        const singleScenarioDoc = createMockDocument([
            'Feature: Single',
            '  Scenario: Only one',
            '    Given system is ready',
            '    Then ok'
        ].join('\n'));
        assert.strictEqual(buildExtractCommonStepsToBackgroundEdit(singleScenarioDoc, new vscode.Range(2, 4, 2, 4)), undefined);

        const outsideCursorDoc = createMockDocument([
            'Feature: Cursor filter',
            '  Scenario: A',
            '    Given system is ready',
            '    Then A works',
            '  Scenario: B',
            '    Given system is ready',
            '    Then B works'
        ].join('\n'));
        assert.strictEqual(
            buildExtractCommonStepsToBackgroundEdit(outsideCursorDoc, new vscode.Range(3, 4, 3, 4)),
            undefined,
            'Cursor on non-prefix Then step should not trigger Extract to Background'
        );
    });

    test('GherkinCodeActionProvider exposes RefactorExtract, respects context.only, and stays enabled in Restricted Mode', () => {
        const origIsTrusted = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted');
        Object.defineProperty(vscode.workspace, 'isTrusted', {
            get: () => false,
            configurable: true
        });

        try {
            const provider = new GherkinCodeActionProvider();
            const doc = createMockDocument([
                '# language: es',
                'Característica: Tienda',
                '  Escenario: Uno',
                '    Dado usuario conectado',
                '    Cuando compra',
                '  Escenario: Dos',
                '    Dado usuario conectado',
                '    Cuando cancela'
            ].join('\n'), 'file:///restricted-bg.feature');

            const actions = provider.provideCodeActions(
                doc,
                new vscode.Range(3, 4, 3, 10),
                { diagnostics: [], only: undefined, triggerKind: vscode.CodeActionTriggerKind.Invoke },
                { isCancellationRequested: false } as vscode.CancellationToken
            );

            const bgAction = actions.find(a => a.title === "Extract common steps to 'Antecedentes'");
            assert.ok(bgAction, 'Expected localized Extract common steps to Antecedentes action');
            assert.strictEqual(bgAction.kind?.value, vscode.CodeActionKind.RefactorExtract.value);
            assert.strictEqual(bgAction.disabled, undefined, 'In-memory .feature refactor must remain enabled in Restricted Mode');
            assert.ok(bgAction.edit && bgAction.edit.size > 0);

            // context.only = RefactorExtract includes it
            const extractOnly = provider.provideCodeActions(
                doc,
                new vscode.Range(3, 4, 3, 10),
                { diagnostics: [], only: vscode.CodeActionKind.RefactorExtract, triggerKind: vscode.CodeActionTriggerKind.Invoke },
                { isCancellationRequested: false } as vscode.CancellationToken
            );
            assert.ok(extractOnly.some(a => a.title === "Extract common steps to 'Antecedentes'"));

            // context.only = QuickFix excludes it
            const quickFixOnly = provider.provideCodeActions(
                doc,
                new vscode.Range(3, 4, 3, 10),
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
