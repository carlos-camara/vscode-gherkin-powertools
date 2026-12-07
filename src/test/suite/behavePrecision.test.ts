import * as assert from 'assert';
import { parsePythonDecorators } from '../../tokenizer';
import { compileBehavePatternToRegex, extractStepParameters, interpolateOutlineStepText } from '../../cache';
import { parseBehaveIniContent, parsePyprojectBehaveContent } from '../../behaveConfig';

suite('Behave Engine Precision & Native Config Suite', () => {
    test('parsePythonDecorators tracks use_step_matcher across a file', () => {
        const py = [
            'from behave import given, when, then, use_step_matcher',
            'use_step_matcher("re")',
            '@given(r"the user (\\d+) logs in")',
            'def step_login(context, uid): pass',
            '',
            'use_step_matcher("cfparse")',
            '@when("I add {count:d?} items")',
            'def step_add(context, count): pass',
            '',
            'use_step_matcher("parse")',
            '@then("total is {amount:f}")',
            'def step_total(context, amount): pass'
        ].join('\n');

        const decs = parsePythonDecorators(py);
        assert.strictEqual(decs.length, 3);
        assert.strictEqual(decs[0].matcherHint, 're');
        assert.strictEqual(decs[0].type, 'given');
        assert.strictEqual(decs[1].matcherHint, 'cfparse');
        assert.strictEqual(decs[1].type, 'when');
        assert.strictEqual(decs[2].matcherHint, 'parse');
        assert.strictEqual(decs[2].type, 'then');
    });

    test('parsePythonDecorators supports module-qualified decorators and ignores comments/docstrings', () => {
        const py = [
            '# @given("commented out step")',
            '"""',
            '@when("inside module docstring")',
            '"""',
            '@behave.given("an authenticated session")',
            'def step_auth(context):',
            '    """',
            '    Example: @then("inside function docstring")',
            '    """',
            '    msg = "@step(\'inside string literal\')"',
            '    return msg',
            '',
            '@behave.then("the dashboard is visible")',
            'def step_dash(context): pass'
        ].join('\n');

        const decs = parsePythonDecorators(py);
        assert.strictEqual(decs.length, 2);
        assert.strictEqual(decs[0].type, 'given');
        assert.strictEqual(decs[0].argumentText, 'an authenticated session');
        assert.strictEqual(decs[1].type, 'then');
        assert.strictEqual(decs[1].argumentText, 'the dashboard is visible');
    });

    test('compileBehavePatternToRegex respects typed parse and cfparse specifiers', () => {
        const intRegex = new RegExp('^' + compileBehavePatternToRegex('I have {count:d} apples', 'parse') + '$', 'i');
        assert.ok(intRegex.test('I have 42 apples'));
        assert.ok(intRegex.test('I have -3 apples'));
        assert.ok(!intRegex.test('I have green apples'));

        const floatRegex = new RegExp('^' + compileBehavePatternToRegex('the price is {price:f} EUR', 'parse') + '$', 'i');
        assert.ok(floatRegex.test('the price is 19.99 EUR'));
        assert.ok(!floatRegex.test('the price is free EUR'));

        const wordRegex = new RegExp('^' + compileBehavePatternToRegex('user {name:w} exists', 'parse') + '$', 'i');
        assert.ok(wordRegex.test('user alice_1 exists'));
        assert.ok(!wordRegex.test('user alice smith exists'));

        const optRegex = new RegExp('^' + compileBehavePatternToRegex('I wait {sec:d?}s', 'cfparse') + '$', 'i');
        assert.ok(optRegex.test('I wait 5s'));
        assert.ok(optRegex.test('I wait s'));

        // Scenario Outline <placeholder> tokens match typed specifiers statically
        assert.ok(intRegex.test('I have <count> apples'));
        assert.ok(floatRegex.test('the price is <price> EUR'));
        assert.ok(wordRegex.test('user <name> exists'));
        assert.ok(optRegex.test('I wait <sec>s'));

        const numberRegex = new RegExp('^' + compileBehavePatternToRegex('total is {val:Number}', 'parse') + '$', 'i');
        assert.ok(numberRegex.test('total is 200'));
        assert.ok(numberRegex.test('total is 19.99'));
        assert.ok(numberRegex.test('total is <subtotal>'));
        assert.ok(!numberRegex.test('total is free'));
    });

    test('interpolateOutlineStepText resolves Scenario Outline placeholders from first Examples row', () => {
        const scenario = {
            examples: [
                {
                    tableHeader: { cells: [{ value: 'units' }, { value: 'discount' }, { value: 'sku' }] },
                    tableBody: [{ cells: [{ value: '10' }, { value: '12.5' }, { value: 'BOOK-01' }] }]
                }
            ]
        };

        assert.strictEqual(
            interpolateOutlineStepText('a discount of <discount>% on <units> of <sku>', scenario),
            'a discount of 12.5% on 10 of BOOK-01'
        );
        assert.strictEqual(
            interpolateOutlineStepText('no placeholders here', scenario),
            'no placeholders here'
        );
        assert.strictEqual(
            interpolateOutlineStepText('the warehouse has <units> units', undefined),
            'the warehouse has <units> units'
        );
    });

    test('extractStepParameters extracts names and types for parse, cfparse, and re', () => {
        const parseParams = extractStepParameters('I transfer {amount:d} {currency:w}', 'parse');
        assert.deepStrictEqual(parseParams, [
            { name: 'amount', typeHint: 'd', optional: false },
            { name: 'currency', typeHint: 'w', optional: false }
        ]);

        const cfParams = extractStepParameters('I buy {qty:d?} items', 'cfparse');
        assert.deepStrictEqual(cfParams, [
            { name: 'qty', typeHint: 'd', optional: true }
        ]);

        const reParams = extractStepParameters('user (?P<username>\\w+) has (?P<points>\\d+) pts', 're');
        assert.deepStrictEqual(reParams, [
            { name: 'username' },
            { name: 'points' }
        ]);
    });

    test('parseBehaveIniContent parses paths, lang, default_tags, and userdata', () => {
        const ini = [
            '[behave]',
            'paths = tests/bdd',
            '        tests/integration/features',
            'lang = es',
            'default_tags = -@wip',
            '',
            '[behave.userdata]',
            'env = staging',
            'headless = true'
        ].join('\n');

        const cfg = parseBehaveIniContent(ini, 'behave.ini');
        assert.ok(cfg);
        assert.deepStrictEqual(cfg!.paths, ['tests/bdd', 'tests/integration/features']);
        assert.strictEqual(cfg!.lang, 'es');
        assert.strictEqual(cfg!.defaultTags, '-@wip');
        assert.deepStrictEqual(cfg!.userdata, { env: 'staging', headless: 'true' });
    });

    test('parsePyprojectBehaveContent parses [tool.behave] and [tool.behave.userdata]', () => {
        const toml = [
            '[project]',
            'name = "demo"',
            '',
            '[tool.behave]',
            'paths = ["bdd/features", "extra/features"]',
            'lang = "en"',
            'default_tags = "@smoke"',
            '',
            '[tool.behave.userdata]',
            'browser = "chromium"'
        ].join('\n');

        const cfg = parsePyprojectBehaveContent(toml, 'pyproject.toml');
        assert.ok(cfg);
        assert.deepStrictEqual(cfg!.paths, ['bdd/features', 'extra/features']);
        assert.strictEqual(cfg!.lang, 'en');
        assert.strictEqual(cfg!.defaultTags, '@smoke');
        assert.deepStrictEqual(cfg!.userdata, { browser: 'chromium' });
    });
});
