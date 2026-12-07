import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

function collectPatterns(node: any, out: Array<{ field: string; pattern: string }> = []): Array<{ field: string; pattern: string }> {
    if (!node || typeof node !== 'object') {
        return out;
    }
    if (Array.isArray(node)) {
        for (const item of node) {
            collectPatterns(item, out);
        }
        return out;
    }
    for (const field of ['match', 'begin', 'end']) {
        if (typeof node[field] === 'string') {
            out.push({ field, pattern: node[field] });
        }
    }
    for (const value of Object.values(node)) {
        if (value && typeof value === 'object') {
            collectPatterns(value, out);
        }
    }
    return out;
}

function collectLocalIncludes(node: any, out: string[] = []): string[] {
    if (!node || typeof node !== 'object') {
        return out;
    }
    if (Array.isArray(node)) {
        for (const item of node) {
            collectLocalIncludes(item, out);
        }
        return out;
    }
    if (typeof node.include === 'string' && node.include.startsWith('#')) {
        out.push(node.include.slice(1));
    }
    for (const value of Object.values(node)) {
        if (value && typeof value === 'object') {
            collectLocalIncludes(value, out);
        }
    }
    return out;
}

suite('Gherkin TextMate Grammar Test Suite', () => {
    const rootDir = path.resolve(__dirname, '../../..');
    const grammarPath = path.join(rootDir, 'syntaxes', 'gherkin.tmLanguage.json');
    const pkgPath = path.join(rootDir, 'package.json');

    test('package.json wires syntaxes/gherkin.tmLanguage.json with valid schema and repository includes', () => {
        assert.ok(fs.existsSync(grammarPath), 'syntaxes/gherkin.tmLanguage.json must exist');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const grammar = JSON.parse(fs.readFileSync(grammarPath, 'utf8'));

        const entry = (pkg.contributes?.grammars || []).find((g: any) => g.language === 'feature');
        assert.ok(entry, 'package.json must contribute a TextMate grammar for feature');
        assert.strictEqual(entry.scopeName, 'text.gherkin.feature');
        assert.strictEqual(entry.path, './syntaxes/gherkin.tmLanguage.json');
        assert.strictEqual(grammar.scopeName, 'text.gherkin.feature');

        // Verify all local #includes resolve to repository definitions
        const repoKeys = new Set(Object.keys(grammar.repository || {}));
        const includes = collectLocalIncludes(grammar);
        assert.ok(includes.length > 0, 'Grammar should reference repository rules');
        for (const inc of includes) {
            assert.ok(repoKeys.has(inc), `Unresolved grammar include #${inc}`);
        }

        // Verify every regex compiles cleanly
        const regexes = collectPatterns(grammar);
        assert.ok(regexes.length > 10, 'Grammar should define core syntax rules');
        for (const { field, pattern } of regexes) {
            assert.doesNotThrow(() => new RegExp(pattern), `Invalid regex in ${field}: ${pattern}`);
        }
    });

    test('matches comments, language directives, DocStrings (JSON, XML, generic), tags, keywords, strings, placeholders, numbers, and tables', () => {
        const grammar = JSON.parse(fs.readFileSync(grammarPath, 'utf8'));
        const repo = grammar.repository;

        // Language directive & comments
        const langDirective = new RegExp(repo.language_directive.match);
        assert.ok(langDirective.test('# language: es'));
        assert.ok(langDirective.test('  # language: pt-BR'));
        assert.ok(!langDirective.test('# regular comment'));

        const comment = new RegExp(repo.comments.match);
        assert.ok(comment.test('# Header comment (with parentheses)'));
        assert.ok(!comment.test('Feature: Not a comment'));

        // DocStrings (JSON, XML, generic for both """ and ```)
        const dsPatterns = repo.docstrings.patterns;
        assert.ok(new RegExp(dsPatterns[0].begin).test('      """json'));
        assert.strictEqual(dsPatterns[0].patterns[0].include, 'source.json');
        assert.ok(new RegExp(dsPatterns[1].begin).test('      ```json'));
        assert.ok(new RegExp(dsPatterns[2].begin).test('      """xml'));
        assert.strictEqual(dsPatterns[2].patterns[0].include, 'text.xml');
        assert.ok(new RegExp(dsPatterns[3].begin).test('      ```xml'));
        assert.ok(new RegExp(dsPatterns[4].begin).test('      """'));
        assert.ok(new RegExp(dsPatterns[5].begin).test('      ```yaml'));

        // Tags (only on tag lines, never on email steps)
        const tagLine = new RegExp(repo.tags.begin);
        assert.ok(tagLine.test('  @fixture.browser_chrome @smoke'));
        assert.ok(!tagLine.test('    Given email is alice@example.com'));
        const fixtureTag = new RegExp(repo.tags.patterns[0].match);
        assert.ok(fixtureTag.test('@fixture.browser_chrome'));
        assert.ok(!fixtureTag.test('@smoke'));

        // Multi-dialect structural headers (EN, ES, FR, DE, PT)
        const structure = new RegExp(repo.structure_keywords.match);
        for (const line of [
            'Feature: Checkout',
            '  Rule: Pricing',
            '  Background:',
            '  Scenario Outline: Tiers',
            '  Característica: Carrito',
            '  Escenario: Pagar',
            '  Fonctionnalité: Panier',
            '  Funktionalität: Warenkorb',
            '  Funcionalidade: Carrinho'
        ]) {
            assert.ok(structure.test(line), `Structure rule should match "${line}"`);
        }

        // Multi-dialect step keywords
        const step = new RegExp(repo.step_lines.begin);
        for (const line of [
            '    Given a user logs in',
            '    * another step',
            '    Dado que el usuario entra',
            '    Soit un utilisateur connecté',
            '    Angenommen ein Benutzer',
            '    Então o total aparece'
        ]) {
            assert.ok(step.test(line), `Step rule should match "${line}"`);
        }

        // Placeholders, strings (without apostrophe false positives), numbers, table escapes
        const placeholder = new RegExp(repo.placeholders.match);
        assert.ok(placeholder.test('tier "<tier>"'));
        assert.ok(!placeholder.test('a < b and c > d'));

        const singleQuote = new RegExp(repo.single_quoted_strings.match);
        assert.ok(singleQuote.test("Given status is 'active'"));
        assert.ok(!singleQuote.test("Given the user's cart doesn't fail"));

        const num = new RegExp(repo.numbers.match);
        assert.ok(num.test('pays 19.99 EUR'));
        assert.ok(num.test('discount 15%'));
        assert.ok(num.test('total $42'));

        const tableEsc = new RegExp(repo.table_rows.patterns[0].match);
        assert.ok(tableEsc.test('| a \\| b |'));
        assert.ok(tableEsc.test('| line1\\nline2 |'));
    });
});
