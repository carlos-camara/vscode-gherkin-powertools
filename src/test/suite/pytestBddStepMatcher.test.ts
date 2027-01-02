import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { parseGherkin } from '../../parser';
import { extractPytestBddStepDecorators } from '../../frameworks/pytestBddStepExtractor';
import {
    compilePytestBddStepPattern,
    extractPytestBddModuleExtraTypes,
    matchPytestBddStep,
    resolvePytestBddStep
} from '../../frameworks/pytestBddStepMatcher';

const REPO_ROOT = path.resolve(__dirname, '../../../');
const PYTEST_BDD_FIXTURE_ROOT = path.join(
    REPO_ROOT,
    'src',
    'test',
    'fixtures',
    'python-bdd',
    'pytest_bdd_project'
);

function compileModule(
    source: string,
    options?: { allowOutlinePlaceholders?: boolean }
) {
    const extracted = extractPytestBddStepDecorators(source);
    const moduleExtraTypes = extractPytestBddModuleExtraTypes(source);
    return extracted.decorators.map(dec =>
        compilePytestBddStepPattern(dec, {
            moduleExtraTypes,
            allowOutlinePlaceholders: options?.allowOutlinePlaceholders
        })
    );
}

suite('pytest-bdd Parser & Step Matching Semantics', () => {
    test('achieves full step-resolution parity on real committed pytest_bdd_project fixtures', async () => {
        const testCoreSrc = fs.readFileSync(
            path.join(PYTEST_BDD_FIXTURE_ROOT, 'tests', 'test_core_parity.py'),
            'utf8'
        );
        const compiledConcrete = compileModule(testCoreSrc, { allowOutlinePlaceholders: false });
        const compiledOutline = compileModule(testCoreSrc, { allowOutlinePlaceholders: true });

        // Verify parse_number.pattern = r"\d+" was extracted statically and resolved in cfparse
        const cfparseCompiled = compiledConcrete.find(c => c.parserKind === 'cfparse');
        assert.ok(cfparseCompiled);
        assert.strictEqual(cfparseCompiled.ok, true);
        assert.deepStrictEqual(cfparseCompiled.resolvedExtraTypes, ['Number']);
        assert.deepStrictEqual(cfparseCompiled.opaqueExtraTypes, []);

        // Resolve every step in features/core_parity.feature
        const coreFeatureText = fs.readFileSync(
            path.join(PYTEST_BDD_FIXTURE_ROOT, 'features', 'core_parity.feature'),
            'utf8'
        );
        const coreParsed = await parseGherkin(coreFeatureText);
        assert.ok(coreParsed.document?.feature);

        let checkedSteps = 0;
        for (const child of coreParsed.document.feature.children) {
            const container = child.background ?? child.scenario;
            if (!container) {
                continue;
            }
            let effectiveKw: 'given' | 'when' | 'then' = 'given';
            for (const step of container.steps) {
                const kw = step.keyword.trim().toLowerCase();
                if (kw === 'given' || kw === 'when' || kw === 'then') {
                    effectiveKw = kw;
                }
                const res = resolvePytestBddStep(effectiveKw, step.text, compiledConcrete);
                assert.strictEqual(
                    res.status,
                    'resolved',
                    `Expected step '${effectiveKw} ${step.text}' in core_parity.feature to resolve cleanly, got '${res.status}'`
                );
                assert.strictEqual(res.matches.length, 1);
                checkedSteps++;
            }
        }
        assert.ok(checkedSteps >= 20, `Expected at least 20 resolved fixture steps, got ${checkedSteps}`);

        // Verify concrete captures on all 4 parser types from test_core_parity.py
        const literalRes = resolvePytestBddStep('given', 'a literal step with {raw_braces}', compiledConcrete);
        assert.strictEqual(literalRes.status, 'resolved');
        assert.deepStrictEqual(literalRes.matches[0].captures, {});

        const literalMismatch = resolvePytestBddStep('given', 'a literal step with interpolated_value', compiledConcrete);
        assert.strictEqual(literalMismatch.status, 'undefined');

        const parseRes = resolvePytestBddStep('given', 'a parse user "alice" with balance 42', compiledConcrete);
        assert.strictEqual(parseRes.status, 'resolved');
        assert.deepStrictEqual(parseRes.matches[0].captures, { name: 'alice', balance: '42' });

        const cfparseRes = resolvePytestBddStep('when', 'items 10, 20, 30 are added using cfparse', compiledConcrete);
        assert.strictEqual(cfparseRes.status, 'resolved');
        assert.deepStrictEqual(cfparseRes.matches[0].captures, { values: '10, 20, 30' });

        const cfparseInvalid = resolvePytestBddStep('when', 'items ten, twenty are added using cfparse', compiledConcrete);
        assert.strictEqual(cfparseInvalid.status, 'undefined');

        const reRes = resolvePytestBddStep('then', 'the regex summary matches "alice:42:3:{raw_braces}:root"', compiledConcrete);
        assert.strictEqual(reRes.status, 'resolved');
        assert.deepStrictEqual(reRes.matches[0].captures, { expected: 'alice:42:3:{raw_braces}:root' });

        // Verify outline template steps resolve when allowOutlinePlaceholders is enabled,
        // while concrete unexpanded "<quota>" fails strict concrete matching
        const outlineStrict = resolvePytestBddStep('given', 'outline account "<label>" has quota <quota>', compiledConcrete);
        assert.strictEqual(outlineStrict.status, 'undefined');

        const outlineTemplate = resolvePytestBddStep('given', 'outline account "<label>" has quota <quota>', compiledOutline);
        assert.strictEqual(outlineTemplate.status, 'resolved');
        assert.deepStrictEqual(outlineTemplate.matches[0].captures, { label: '<label>', quota: '<quota>' });
    });

    test('enforces strict case-sensitive literal matching by default and for parsers.string', () => {
        const compiled = compileModule(`
from pytest_bdd import given, parsers

@given("a literal step with {raw_braces} and [meta](1+2)*3?")
def step_default_literal():
    pass

@given(parsers.string("Explicit String Step"))
def step_explicit_string():
    pass
`);
        assert.strictEqual(compiled.length, 2);
        assert.strictEqual(compiled[0].parserKind, 'literal');
        assert.strictEqual(compiled[1].parserKind, 'literal');

        assert.strictEqual(
            matchPytestBddStep(compiled[0], 'a literal step with {raw_braces} and [meta](1+2)*3?').matched,
            true
        );
        assert.strictEqual(
            matchPytestBddStep(compiled[0], 'a literal step with value and [meta](1+2)*3?').matched,
            false
        );
        assert.strictEqual(
            matchPytestBddStep(compiled[0], 'A Literal Step With {raw_braces} and [meta](1+2)*3?').matched,
            false,
            'Default literal matching must be case-sensitive'
        );

        assert.strictEqual(matchPytestBddStep(compiled[1], 'Explicit String Step').matched, true);
        assert.strictEqual(matchPytestBddStep(compiled[1], 'explicit string step').matched, false);
    });

    test('implements parsers.parse escaped braces, typed specifiers, case sensitivity, and no cardinality', () => {
        const compiled = compileModule(`
from pytest_bdd import given, parsers

@given(parsers.parse("payload {{{{json}}}} has {count:d} items at {price:f} in {code:x}"))
def step_parse_types(count, price, code):
    pass

@given(parsers.parse("Case Sensitive {user}", case_sensitive=True))
def step_case_sensitive(user):
    pass

@given(parsers.parse("strict parse {nums:d+}"))
def step_parse_plus_not_cardinality(nums):
    pass

@given(parsers.parse("broken {unclosed"))
def step_invalid_syntax():
    pass
`);

        // 1. Escaped braces (`{{` -> `{`) and typed numeric/hex specifiers
        const m1 = matchPytestBddStep(compiled[0], 'PAYLOAD {{json}} has -12 items at 19.95 in 1aF');
        assert.strictEqual(m1.matched, true);
        assert.deepStrictEqual(m1.captures, { count: '-12', price: '19.95', code: '1aF' });

        assert.strictEqual(
            matchPytestBddStep(compiled[0], 'payload {{json}} has twelve items at 19.95 in 1aF').matched,
            false
        );
        assert.strictEqual(
            matchPytestBddStep(compiled[0], 'payload {{json}} has 12 items at 19.95 in ZZZ').matched,
            false
        );

        // 2. Explicit case_sensitive=True
        assert.strictEqual(compiled[1].caseSensitive, true);
        assert.strictEqual(matchPytestBddStep(compiled[1], 'Case Sensitive alice').matched, true);
        assert.strictEqual(matchPytestBddStep(compiled[1], 'case sensitive alice').matched, false);

        // 3. In parsers.parse (not cfparse), `d+` is NOT parsed as cardinality '+'
        assert.strictEqual(compiled[2].parameters[0].typeHint, 'd+');
        assert.strictEqual(compiled[2].parameters[0].optional, undefined);
        assert.deepStrictEqual(compiled[2].opaqueExtraTypes, ['d+']);

        // 4. Unbalanced brace returns invalid_syntax
        assert.strictEqual(compiled[3].ok, false);
        assert.strictEqual(compiled[3].status, 'invalid');
        assert.strictEqual(compiled[3].reason, 'invalid_syntax');
    });

    test('implements parsers.cfparse cardinality (?, +, *) and static extra_types resolution', () => {
        const compiled = compileModule(`
from pytest_bdd import given, when, parsers
import parse
from parse_type import TypeBuilder

@parse.with_pattern(r"[A-Z]{2}-\\d{3}")
def parse_sku(text):
    return text

ChoiceColor = TypeBuilder.make_choice(["red", "green", "blue"])

@given(parsers.cfparse("SKUs {skus:Sku+} in {color:Color?}", extra_types={"Sku": parse_sku, "Color": ChoiceColor}))
def step_skus(skus, color):
    pass

@when(parsers.cfparse("nums {vals:Num*}", extra_types=dict(Num=int)))
def step_nums_star(vals):
    pass

@when(parsers.cfparse("status {state:State}", extra_types={"State": TypeBuilder.make_choice(["open", "closed"])}))
def step_inline_choice(state):
    pass

@when(parsers.cfparse("external {item:OpaqueType}", extra_types={"OpaqueType": unknown_fn}))
def step_opaque(item):
    pass

bad_type = parse.with_pattern(r"(a+)+$")(lambda s: s)

@when(parsers.cfparse("bad {x:Bad}", extra_types={"Bad": bad_type}))
def step_unsafe_extra(x):
    pass
`);

        // 1. Sku+ and optional Color?
        assert.deepStrictEqual(compiled[0].resolvedExtraTypes, ['Sku', 'Color']);
        const mSingle = matchPytestBddStep(compiled[0], 'SKUs AB-123 in red');
        assert.strictEqual(mSingle.matched, true);
        assert.deepStrictEqual(mSingle.captures, { skus: 'AB-123', color: 'red' });

        const mMulti = matchPytestBddStep(compiled[0], 'SKUs AB-123, CD-456, EF-789 in blue');
        assert.strictEqual(mMulti.matched, true);
        assert.deepStrictEqual(mMulti.captures, { skus: 'AB-123, CD-456, EF-789', color: 'blue' });

        const mOptEmpty = matchPytestBddStep(compiled[0], 'SKUs AB-123 in ');
        assert.strictEqual(mOptEmpty.matched, true);
        assert.strictEqual(mOptEmpty.captures.skus, 'AB-123');
        assert.strictEqual(mOptEmpty.captures.color, '');

        assert.strictEqual(matchPytestBddStep(compiled[0], 'SKUs AB-123 in yellow').matched, false);
        assert.strictEqual(matchPytestBddStep(compiled[0], 'SKUs bad-1 in red').matched, false);

        // 2. dict(Num=int) with `*` cardinality (0, 1, or many)
        assert.strictEqual(matchPytestBddStep(compiled[1], 'nums ').matched, true);
        assert.strictEqual(matchPytestBddStep(compiled[1], 'nums 7').matched, true);
        assert.strictEqual(matchPytestBddStep(compiled[1], 'nums 1, -2, 3').matched, true);
        assert.strictEqual(matchPytestBddStep(compiled[1], 'nums one, two').matched, false);

        // 3. Inline TypeBuilder.make_choice
        assert.strictEqual(matchPytestBddStep(compiled[2], 'status open').matched, true);
        assert.strictEqual(matchPytestBddStep(compiled[2], 'status pending').matched, false);

        // 4. Opaque extra_type matches permissively and surfaces hasOpaqueExtraTypes
        const mOpaque = matchPytestBddStep(compiled[3], 'external anything-here');
        assert.strictEqual(mOpaque.matched, true);
        assert.strictEqual(mOpaque.hasOpaqueExtraTypes, true);

        // 5. Unsafe ReDoS extra_type pattern rejected cleanly
        assert.strictEqual(compiled[4].ok, false);
        assert.strictEqual(compiled[4].reason, 'unsafe_extra_type');
    });

    test('implements parsers.re fullmatch anchoring, flags, named-only captures, and named backreferences', () => {
        const compiled = compileModule(`
import re
from pytest_bdd import given, then, parsers

@given(parsers.re(r"I have (?P<count>\\d+) (apple|apples)"))
def step_re_named_and_unnamed(count):
    pass

@then(parsers.re(r"status is (?P<status>ok|fail)", flags=re.IGNORECASE))
def step_re_flag_kw(status):
    pass

@then(parsers.re(r"(?i)echo (?P<word>\\w+) == (?P=word)"))
def step_re_inline_flag_backref(word):
    pass
`);

        // 1. fullmatch: trailing text must NOT match!
        const mExact = matchPytestBddStep(compiled[0], 'I have 5 apples');
        assert.strictEqual(mExact.matched, true);
        assert.deepStrictEqual(mExact.captures, { count: '5' });
        assert.deepStrictEqual(compiled[0].parameters.map(p => p.name), ['count']);

        assert.strictEqual(
            matchPytestBddStep(compiled[0], 'I have 5 apples and 2 pears').matched,
            false,
            'parsers.re must use fullmatch semantics'
        );
        assert.strictEqual(
            matchPytestBddStep(compiled[0], 'i have 5 apples').matched,
            false,
            'parsers.re must be case-sensitive by default'
        );

        // 2. flags=re.IGNORECASE
        const mFlag = matchPytestBddStep(compiled[1], 'STATUS IS OK');
        assert.strictEqual(mFlag.matched, true);
        assert.deepStrictEqual(mFlag.captures, { status: 'OK' });

        // 3. Inline (?i) and named backreference (?P=word)
        const mBackref = matchPytestBddStep(compiled[2], 'ECHO hello == HELLO');
        assert.strictEqual(mBackref.matched, true);
        assert.deepStrictEqual(mBackref.captures, { word: 'hello' });
        assert.strictEqual(matchPytestBddStep(compiled[2], 'echo hello == world').matched, false);
    });

    test('classifies and validates static converters without altering parser matching semantics', () => {
        const compiled = compileModule(`
from decimal import Decimal
from pytest_bdd import when, parsers

@when(
    parsers.re(r"transfer (?P<amount>\\S+) units as (?P<rate>\\S+) note (?P<note>.+)"),
    converters={"amount": int, "rate": Decimal, "note": custom_norm}
)
def step_transfer(amount, rate, note):
    pass
`);

        assert.strictEqual(compiled.length, 1);
        assert.deepStrictEqual(
            compiled[0].converters.map(c => ({ param: c.paramName, kind: c.kind })),
            [
                { param: 'amount', kind: 'int' },
                { param: 'rate', kind: 'decimal' },
                { param: 'note', kind: 'custom' }
            ]
        );

        const validMatch = matchPytestBddStep(compiled[0], 'transfer 42 units as 3.14 note hello');
        assert.strictEqual(validMatch.matched, true);
        assert.strictEqual(validMatch.converterChecks.find(c => c.paramName === 'amount')?.status, 'valid');
        assert.strictEqual(validMatch.converterChecks.find(c => c.paramName === 'rate')?.status, 'valid');
        assert.strictEqual(validMatch.converterChecks.find(c => c.paramName === 'note')?.status, 'opaque');

        // Parser still matches `"forty"`, while static converter check flags invalid int value
        const invalidConv = matchPytestBddStep(compiled[0], 'transfer forty units as nope note hello');
        assert.strictEqual(invalidConv.matched, true);
        assert.strictEqual(invalidConv.converterChecks.find(c => c.paramName === 'amount')?.status, 'invalid_value');
        assert.strictEqual(invalidConv.converterChecks.find(c => c.paramName === 'rate')?.status, 'invalid_value');
    });

    test('handles @step wildcard keyword, ambiguity detection, and custom-parser uncertainty without false undefined', () => {
        const compiled = compileModule(`
from pytest_bdd import given, when, then, step, parsers

@given(parsers.parse("user {name} signs in"))
def step_user_a(name):
    pass

@step(parsers.re(r"user (?P<who>\\w+) signs in"))
def step_user_b(who):
    pass

@then(MyCustomParser("some custom %expr%"))
def step_custom():
    pass

DYNAMIC_TEXT = "dynamic"

@when(DYNAMIC_TEXT)
def step_dynamic():
    pass
`);

        // 1. Ambiguity detection across @given and @step
        const ambig = resolvePytestBddStep('given', 'user alice signs in', compiled);
        assert.strictEqual(ambig.status, 'ambiguous');
        assert.strictEqual(ambig.matches.length, 2);

        // 2. @step matches 'then' when no @then matches statically, but 'then' has custom parser -> still resolved if 1 static matches
        const stepOnly = resolvePytestBddStep('then', 'user bob signs in', compiled);
        assert.strictEqual(stepOnly.status, 'resolved');
        assert.strictEqual(stepOnly.matches[0].compiled.decorator.functionName, 'step_user_b');

        // 3. Unmatched 'then' step with keyword-compatible CustomParser -> 'uncertain' (NOT definitive 'undefined'!)
        const customUncertain = resolvePytestBddStep('then', 'completely unrecognized custom step', compiled);
        assert.strictEqual(customUncertain.status, 'uncertain');
        assert.strictEqual(customUncertain.uncertainDefinitions.length, 1);
        assert.strictEqual(customUncertain.uncertainDefinitions[0].reason, 'custom_parser');

        // 4. Unmatched 'when' step with dynamic @when expression -> 'uncertain' (NOT definitive 'undefined'!)
        const dynUncertain = resolvePytestBddStep('when', 'maybe dynamic step', compiled);
        assert.strictEqual(dynUncertain.status, 'uncertain');
        assert.strictEqual(dynUncertain.uncertainDefinitions[0].reason, 'dynamic_expression');

        // 5. Unmatched 'given' step where NO custom/dynamic given or @step exists -> definitive 'undefined'
        const defUndefined = resolvePytestBddStep('given', 'totally unknown given step', compiled);
        assert.strictEqual(defUndefined.status, 'undefined');
    });

    test('blocks ReDoS patterns and bounds adversarial inputs cleanly', () => {
        const compiled = compileModule(`
from pytest_bdd import given, parsers

@given(parsers.re(r"(a+)+$"))
def step_redos_nested():
    pass

@given(parsers.re(r"(a|a)+$"))
def step_redos_alternation():
    pass

@given(parsers.re(r"start (?P<x>[^\\s]+) end"))
def step_safe_re(x):
    pass
`);

        assert.strictEqual(compiled[0].ok, false);
        assert.strictEqual(compiled[0].status, 'invalid');
        assert.strictEqual(compiled[0].reason, 'unsafe_regex');

        assert.strictEqual(compiled[1].ok, false);
        assert.strictEqual(compiled[1].status, 'invalid');
        assert.strictEqual(compiled[1].reason, 'unsafe_regex');

        assert.strictEqual(compiled[2].ok, true);

        // Oversize adversarial input must abort cleanly without matching or hanging
        const hugeInput = 'start ' + 'a'.repeat(5000) + ' end';
        const started = Date.now();
        const aborted = matchPytestBddStep(compiled[2], hugeInput, { maxInputLength: 1024 });
        const elapsedMs = Date.now() - started;
        assert.strictEqual(aborted.matched, false);
        assert.strictEqual(aborted.abortedReason, 'input_too_long');
        assert.ok(elapsedMs < 500, `Expected bounded abort in < 500ms, took ${elapsedMs}ms`);

        const resolution = resolvePytestBddStep('given', hugeInput, [compiled[2]], { maxInputLength: 1024 });
        assert.strictEqual(resolution.status, 'uncertain');
        assert.strictEqual(resolution.abortedDefinitions.length, 1);
        assert.strictEqual(resolution.abortedDefinitions[0].reason, 'input_too_long');
    });

    test('matches differential corpus against pinned pytest-bdd runtime when installed and reference oracle offline', () => {
        interface DiffCase {
            readonly label: string;
            readonly parserKind: 'literal' | 'parse' | 'cfparse' | 're';
            readonly pythonSource: string;
            readonly pyParserExpr: string;
            readonly stepText: string;
            readonly expectedMatched: boolean;
            readonly expectedKeys: readonly string[];
        }

        const cases: readonly DiffCase[] = [
            {
                label: 'literal braces exact match',
                parserKind: 'literal',
                pythonSource: 'from pytest_bdd import given\n@given("literal {x}")\ndef s(): pass\n',
                pyParserExpr: 'parsers.string("literal {x}")',
                stepText: 'literal {x}',
                expectedMatched: true,
                expectedKeys: []
            },
            {
                label: 'literal braces reject substitution',
                parserKind: 'literal',
                pythonSource: 'from pytest_bdd import given\n@given("literal {x}")\ndef s(): pass\n',
                pyParserExpr: 'parsers.string("literal {x}")',
                stepText: 'literal 42',
                expectedMatched: false,
                expectedKeys: []
            },
            {
                label: 'parse typed int match',
                parserKind: 'parse',
                pythonSource: 'from pytest_bdd import given, parsers\n@given(parsers.parse("count is {n:d}"))\ndef s(n): pass\n',
                pyParserExpr: 'parsers.parse("count is {n:d}")',
                stepText: 'count is 99',
                expectedMatched: true,
                expectedKeys: ['n']
            },
            {
                label: 'parse typed int rejects alpha',
                parserKind: 'parse',
                pythonSource: 'from pytest_bdd import given, parsers\n@given(parsers.parse("count is {n:d}"))\ndef s(n): pass\n',
                pyParserExpr: 'parsers.parse("count is {n:d}")',
                stepText: 'count is abc',
                expectedMatched: false,
                expectedKeys: []
            },
            {
                label: 'cfparse plus cardinality list',
                parserKind: 'cfparse',
                pythonSource: 'from pytest_bdd import given, parsers\n@given(parsers.cfparse("ids {ids:d+}"))\ndef s(ids): pass\n',
                pyParserExpr: 'parsers.cfparse("ids {ids:d+}")',
                stepText: 'ids 1, 2, 3',
                expectedMatched: true,
                expectedKeys: ['ids']
            },
            {
                label: 're fullmatch rejects trailing text',
                parserKind: 're',
                pythonSource: 'from pytest_bdd import given, parsers\n@given(parsers.re(r"item (?P<id>\\d+)"))\ndef s(id): pass\n',
                pyParserExpr: 'parsers.re(r"item (?P<id>\\d+)")',
                stepText: 'item 42 extra',
                expectedMatched: false,
                expectedKeys: []
            },
            {
                label: 're named group excludes unnamed group',
                parserKind: 're',
                pythonSource: 'from pytest_bdd import given, parsers\n@given(parsers.re(r"(one|two) (?P<item>\\w+)"))\ndef s(item): pass\n',
                pyParserExpr: 'parsers.re(r"(one|two) (?P<item>\\w+)")',
                stepText: 'two apples',
                expectedMatched: true,
                expectedKeys: ['item']
            }
        ];

        // Optional live differential check against actual installed pytest-bdd
        const pythonCandidates = [
            process.env.GHERKIN_PT_PYTEST_BDD_PYTHON?.trim(),
            ...(process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'])
        ].filter((v): v is string => Boolean(v));
        const pythonBin =
            pythonCandidates.find(cand => {
                const probe = cp.spawnSync(cand, ['-c', 'import pytest_bdd'], {
                    encoding: 'utf8',
                    shell: false,
                    windowsHide: true,
                    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
                });
                return probe.status === 0;
            }) ?? 'python';
        let livePyResults: Array<{ matched: boolean; keys: string[] }> | undefined;
        const pyProbe = cp.spawnSync(
            pythonBin,
            [
                '-c',
                [
                    'import json, sys',
                    'from pytest_bdd import parsers',
                    'cases = json.loads(sys.argv[1])',
                    'out = []',
                    'for expr, text in cases:',
                    '    p = eval(expr, {"parsers": parsers})',
                    '    m = bool(p.is_matching(text))',
                    '    keys = sorted((p.parse_arguments(text) or {}).keys()) if m else []',
                    '    out.append({"matched": m, "keys": keys})',
                    'print(json.dumps(out))'
                ].join('\n'),
                JSON.stringify(cases.map(c => [c.pyParserExpr, c.stepText]))
            ],
            {
                encoding: 'utf8',
                shell: false,
                windowsHide: true,
                env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
            }
        );
        if (pyProbe.status === 0 && pyProbe.stdout.trim()) {
            livePyResults = JSON.parse(pyProbe.stdout.trim()) as Array<{ matched: boolean; keys: string[] }>;
            assert.strictEqual(livePyResults.length, cases.length);
        }

        for (let idx = 0; idx < cases.length; idx++) {
            const c = cases[idx];
            const compiled = compileModule(c.pythonSource)[0];
            assert.ok(compiled && compiled.ok, `Case '${c.label}' must compile`);
            const actual = matchPytestBddStep(compiled, c.stepText);
            const actualKeys = Object.keys(actual.captures).sort();

            assert.strictEqual(actual.matched, c.expectedMatched, `Oracle match mismatch on '${c.label}'`);
            assert.deepStrictEqual(actualKeys, [...c.expectedKeys].sort(), `Oracle keys mismatch on '${c.label}'`);

            if (livePyResults) {
                assert.strictEqual(
                    actual.matched,
                    livePyResults[idx].matched,
                    `Live pytest-bdd differential match mismatch on '${c.label}'`
                );
                assert.deepStrictEqual(
                    actualKeys,
                    livePyResults[idx].keys,
                    `Live pytest-bdd differential keys mismatch on '${c.label}'`
                );
            }
        }
    });

    test('aligns Unicode word, digit, complement, and explicit ASCII classes differentially across re, parse, and cfparse', () => {
        const prefix = 'Testing ';
        const samples = [
            'hello_1',
            'mañana',
            '東京',
            '١٢٣',
            '123',
            '___',
            'e\u0301',
            'man\u0303ana',
            '---',
            '!!!',
            '   '
        ] as const;

        interface UnicodeDiffSpec {
            readonly label: string;
            readonly pythonSource: string;
            readonly pyParserExpr: string;
            readonly expectedMatches: readonly string[];
        }

        const specs: readonly UnicodeDiffSpec[] = [
            {
                label: 're \\w+ Unicode default',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.re(r"Testing (?P<x>\\w+)"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.re(r"Testing (?P<x>\\w+)")',
                expectedMatches: ['hello_1', 'mañana', '東京', '١٢٣', '123', '___']
            },
            {
                label: 're \\W+ Unicode default',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.re(r"Testing (?P<x>\\W+)"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.re(r"Testing (?P<x>\\W+)")',
                expectedMatches: ['---', '!!!', '   ']
            },
            {
                label: 're \\d+ Unicode default',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.re(r"Testing (?P<x>\\d+)"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.re(r"Testing (?P<x>\\d+)")',
                expectedMatches: ['١٢٣', '123']
            },
            {
                label: 're \\D+ Unicode default',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.re(r"Testing (?P<x>\\D+)"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.re(r"Testing (?P<x>\\D+)")',
                expectedMatches: ['mañana', '東京', '___', 'e\u0301', 'man\u0303ana', '---', '!!!', '   ']
            },
            {
                label: 're negated [^\\w-]+ Unicode class',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.re(r"Testing (?P<x>[^\\w-]+)"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.re(r"Testing (?P<x>[^\\w-]+)")',
                expectedMatches: ['!!!', '   ']
            },
            {
                label: 're negated [^\\W]+ single-class complement',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.re(r"Testing (?P<x>[^\\W]+)"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.re(r"Testing (?P<x>[^\\W]+)")',
                expectedMatches: ['hello_1', 'mañana', '東京', '١٢٣', '123', '___']
            },
            {
                label: 're positive [\\W_]+ union class',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.re(r"Testing (?P<x>[\\W_]+)"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.re(r"Testing (?P<x>[\\W_]+)")',
                expectedMatches: ['___', '---', '!!!', '   ']
            },
            {
                label: 're negated [^\\D0]+ Unicode digit minus literal',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.re(r"Testing (?P<x>[^\\D0]+)"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.re(r"Testing (?P<x>[^\\D0]+)")',
                expectedMatches: ['١٢٣', '123']
            },
            {
                label: 're \\w+ with flags=re.ASCII',
                pythonSource:
                    'import re\nfrom pytest_bdd import given, parsers\n@given(parsers.re(r"Testing (?P<x>\\w+)", flags=re.ASCII))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.re(r"Testing (?P<x>\\w+)", flags=re.ASCII)',
                expectedMatches: ['hello_1', '123', '___']
            },
            {
                label: 're \\d+ with flags=re.A',
                pythonSource:
                    'import re\nfrom pytest_bdd import given, parsers\n@given(parsers.re(r"Testing (?P<x>\\d+)", flags=re.A))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.re(r"Testing (?P<x>\\d+)", flags=re.A)',
                expectedMatches: ['123']
            },
            {
                label: 're \\w+ with leading inline (?a)',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.re(r"(?a)Testing (?P<x>\\w+)"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.re(r"(?a)Testing (?P<x>\\w+)")',
                expectedMatches: ['hello_1', '123', '___']
            },
            {
                label: 're \\w+ with scoped inline (?a:...)',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.re(r"Testing (?a:(?P<x>\\w+))"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.re(r"Testing (?a:(?P<x>\\w+))")',
                expectedMatches: ['hello_1', '123', '___']
            },
            {
                label: 're \\w+ with escaped non-syntax punctuation under /u',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.re(r"Testing\\:(?P<x>\\w+)"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.re(r"Testing\\:(?P<x>\\w+)")',
                expectedMatches: []
            },
            {
                label: 'parse {x:w} Unicode word',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.parse("Testing {x:w}"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.parse("Testing {x:w}")',
                expectedMatches: ['hello_1', 'mañana', '東京', '١٢٣', '123', '___']
            },
            {
                label: 'parse {x:W} Unicode non-word',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.parse("Testing {x:W}"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.parse("Testing {x:W}")',
                expectedMatches: ['---', '!!!', '   ']
            },
            {
                label: 'parse {x:d} ASCII integer only',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.parse("Testing {x:d}"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.parse("Testing {x:d}")',
                expectedMatches: ['123']
            },
            {
                label: 'parse {x:D} Unicode non-digit',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.parse("Testing {x:D}"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.parse("Testing {x:D}")',
                expectedMatches: ['mañana', '東京', '___', 'e\u0301', 'man\u0303ana', '---', '!!!', '   ']
            },
            {
                label: 'parse {x:g} general number accepts Unicode digits',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.parse("Testing {x:g}"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.parse("Testing {x:g}")',
                expectedMatches: ['١٢٣', '123']
            },
            {
                label: 'cfparse {x:w} Unicode word',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.cfparse("Testing {x:w}"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.cfparse("Testing {x:w}")',
                expectedMatches: ['hello_1', 'mañana', '東京', '١٢٣', '123', '___']
            },
            {
                label: 'cfparse {x:W} Unicode non-word',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.cfparse("Testing {x:W}"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.cfparse("Testing {x:W}")',
                expectedMatches: ['---', '!!!', '   ']
            },
            {
                label: 'cfparse {x:D} Unicode non-digit',
                pythonSource:
                    'from pytest_bdd import given, parsers\n@given(parsers.cfparse("Testing {x:D}"))\ndef s(x): pass\n',
                pyParserExpr: 'parsers.cfparse("Testing {x:D}")',
                expectedMatches: ['mañana', '東京', '___', 'e\u0301', 'man\u0303ana', '---', '!!!', '   ']
            },
            {
                label: 'cfparse custom extra_types with \\w+ Unicode pattern',
                pythonSource: [
                    'from pytest_bdd import given, parsers',
                    'def parse_word(text):',
                    '    return text',
                    'parse_word.pattern = r"\\w+"',
                    '@given(parsers.cfparse("Testing {x:Word}", extra_types={"Word": parse_word}))',
                    'def s(x): pass'
                ].join('\n'),
                pyParserExpr:
                    'parsers.cfparse("Testing {x:Word}", extra_types={"Word": (lambda fn: (setattr(fn, "pattern", r"\\w+"), fn)[1])(lambda s: s)})',
                expectedMatches: ['hello_1', 'mañana', '東京', '١٢٣', '123', '___']
            }
        ];

        // Resolve live Python interpreter (matrix venv when set, else local python)
        const pythonCandidates = [
            process.env.GHERKIN_PT_PYTEST_BDD_PYTHON?.trim(),
            ...(process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'])
        ].filter((v): v is string => Boolean(v));
        const pythonBin = pythonCandidates.find(cand => {
            const probe = cp.spawnSync(cand, ['-c', 'import pytest_bdd'], {
                encoding: 'utf8',
                shell: false,
                windowsHide: true,
                env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
            });
            return probe.status === 0;
        });

        let liveMatrix: boolean[][] | undefined;
        if (pythonBin) {
            const pyProbe = cp.spawnSync(
                pythonBin,
                [
                    '-c',
                    [
                        'import json, re, sys',
                        'from pytest_bdd import parsers',
                        'payload = json.loads(sys.argv[1])',
                        'exprs = payload["exprs"]',
                        'texts = payload["texts"]',
                        'matrix = []',
                        'for expr in exprs:',
                        '    p = eval(expr, {"parsers": parsers, "re": re})',
                        '    matrix.append([bool(p.is_matching(t)) for t in texts])',
                        'print(json.dumps(matrix))'
                    ].join('\n'),
                    JSON.stringify({
                        exprs: specs.map(s => s.pyParserExpr),
                        texts: samples.map(s => `${prefix}${s}`)
                    })
                ],
                {
                    encoding: 'utf8',
                    shell: false,
                    windowsHide: true,
                    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
                }
            );
            assert.strictEqual(
                pyProbe.status,
                0,
                `Live pytest-bdd differential probe failed: ${pyProbe.stderr}`
            );
            liveMatrix = JSON.parse(pyProbe.stdout.trim()) as boolean[][];
            assert.strictEqual(liveMatrix.length, specs.length);
        }

        for (let specIdx = 0; specIdx < specs.length; specIdx++) {
            const spec = specs[specIdx];
            const compiled = compileModule(spec.pythonSource, {
                allowOutlinePlaceholders: false
            })[0];
            assert.ok(compiled && compiled.ok, `Expected '${spec.label}' to compile cleanly, got: ${compiled?.error}`);
            const expectedSet = new Set(spec.expectedMatches);

            for (let sampleIdx = 0; sampleIdx < samples.length; sampleIdx++) {
                const sample = samples[sampleIdx];
                const stepText = `${prefix}${sample}`;
                const actual = matchPytestBddStep(compiled, stepText);
                const expectedMatched = expectedSet.has(sample);

                assert.strictEqual(
                    actual.matched,
                    expectedMatched,
                    `Oracle mismatch for '${spec.label}' on sample '${sample}'`
                );

                if (liveMatrix) {
                    assert.strictEqual(
                        actual.matched,
                        liveMatrix[specIdx][sampleIdx],
                        `Live pytest-bdd differential mismatch for '${spec.label}' on sample '${sample}'`
                    );
                }
            }
        }

        // Also check escaped colon matches literal ':' cleanly under /u
        const colonCompiled = compileModule(
            'from pytest_bdd import given, parsers\n@given(parsers.re(r"Testing\\:(?P<x>\\w+)"))\ndef s(x): pass\n',
            { allowOutlinePlaceholders: false }
        )[0];
        assert.ok(colonCompiled.ok);
        assert.strictEqual(matchPytestBddStep(colonCompiled, 'Testing:mañana').matched, true);
        assert.strictEqual(matchPytestBddStep(colonCompiled, 'Testing:東京').matched, true);
    });

    test('returns explicit uncertain status for untranslatable regex features and flags without false undefined', () => {
        const cases = [
            {
                label: 'negated \\W with additional element',
                source: 'from pytest_bdd import given, parsers\n@given(parsers.re(r"Testing (?P<x>[^\\W_]+)"))\ndef s(x): pass\n'
            },
            {
                label: 're.VERBOSE flag',
                source: 'import re\nfrom pytest_bdd import given, parsers\n@given(parsers.re(r"Testing (?P<x>\\w+)", flags=re.VERBOSE))\ndef s(x): pass\n'
            },
            {
                label: 're.LOCALE flag',
                source: 'import re\nfrom pytest_bdd import given, parsers\n@given(parsers.re(r"Testing (?P<x>\\w+)", flags=re.LOCALE))\ndef s(x): pass\n'
            },
            {
                label: 'dynamic flags variable',
                source: 'from pytest_bdd import given, parsers\n@given(parsers.re(r"Testing (?P<x>\\w+)", flags=CUSTOM_FLAGS))\ndef s(x): pass\n'
            },
            {
                label: 'leading inline (?x) verbose flag',
                source: 'from pytest_bdd import given, parsers\n@given(parsers.re(r"(?x)Testing (?P<x>\\w+)"))\ndef s(x): pass\n'
            },
            {
                label: 'scoped inline (?i:...) flag',
                source: 'from pytest_bdd import given, parsers\n@given(parsers.re(r"Testing (?i:(?P<x>\\w+))"))\ndef s(x): pass\n'
            },
            {
                label: 'Unicode word boundary \\b',
                source: 'from pytest_bdd import given, parsers\n@given(parsers.re(r"Testing \\b(?P<x>\\w+)\\b"))\ndef s(x): pass\n'
            }
        ];

        for (const c of cases) {
            const compiled = compileModule(c.source, { allowOutlinePlaceholders: false });
            assert.strictEqual(compiled.length, 1, `Expected 1 decorator for ${c.label}`);
            assert.strictEqual(compiled[0].ok, false, `Expected '${c.label}' not to compile statically`);
            assert.strictEqual(compiled[0].status, 'uncertain', `Expected '${c.label}' status='uncertain'`);
            assert.strictEqual(compiled[0].canMatchUnknownSteps, true, `Expected '${c.label}' canMatchUnknownSteps=true`);

            const res = resolvePytestBddStep('given', 'Testing mañana', compiled);
            assert.strictEqual(
                res.status,
                'uncertain',
                `Expected resolvePytestBddStep to return 'uncertain' (never 'undefined') for '${c.label}'`
            );
        }

        // Contrast: explicit ASCII mode \\b IS faithful in JS and compiles normally
        const asciiBoundary = compileModule(
            'import re\nfrom pytest_bdd import given, parsers\n@given(parsers.re(r"Testing \\b(?P<x>\\w+)\\b", flags=re.ASCII))\ndef s(x): pass\n',
            { allowOutlinePlaceholders: false }
        )[0];
        assert.strictEqual(asciiBoundary.ok, true, 'ASCII-mode \\b should compile cleanly');
        assert.strictEqual(matchPytestBddStep(asciiBoundary, 'Testing hello_1').matched, true);
        assert.strictEqual(matchPytestBddStep(asciiBoundary, 'Testing mañana').matched, false);
    });

    test('matches parse and cfparse numeric format specifications differentially across base, sign, grouping, fraction, exponent, and width', () => {
        const prefix = 'Testing ';
        const samples = [
            '100',
            '-23',
            '+12',
            '1,200',
            '1_200',
            '1e-2',
            '1.2',
            '1.2e-2',
            '0xffff',
            '0b11',
            '0o17',
            '',
            '١٢٣',
            '١٢.٣٤',
            'nan',
            '-nan',
            'inf',
            '-inf',
            ' 100',
            '  12',
            '12  ',
            '1',
            '-1',
            '1234',
            '12345',
            ',',
            '50%',
            '***12',
            '-00012'
        ] as const;

        interface NumericSpecCase {
            readonly field: string;
            readonly expectedMatches: readonly string[];
        }

        const specCases: readonly NumericSpecCase[] = [
            {
                field: '{x}',
                expectedMatches: samples.filter(s => s.length > 0)
            },
            {
                field: '{x:d}',
                expectedMatches: [
                    '100',
                    '-23',
                    '+12',
                    '0xffff',
                    '0b11',
                    '0o17',
                    ' 100',
                    '  12',
                    '1',
                    '-1',
                    '1234',
                    '12345',
                    '-00012'
                ]
            },
            {
                field: '{x:f}',
                expectedMatches: ['1.2', '١٢.٣٤', 'nan', '-nan', 'inf', '-inf']
            },
            {
                field: '{x:F}',
                expectedMatches: ['1.2', '١٢.٣٤', 'nan', '-nan', 'inf', '-inf']
            },
            {
                field: '{x:.0f}',
                expectedMatches: [
                    '100',
                    '-23',
                    '+12',
                    '١٢٣',
                    'nan',
                    '-nan',
                    'inf',
                    '-inf',
                    ' 100',
                    '1',
                    '-1',
                    '1234',
                    '12345',
                    '-00012'
                ]
            },
            {
                field: '{x:n}',
                expectedMatches: ['100', '-23', '+12', '1,200', ' 100', '1', '-1']
            },
            {
                field: '{x:b}',
                expectedMatches: ['100', '0b11', ' 100', '1', '-1']
            },
            {
                field: '{x:x}',
                expectedMatches: [
                    '100',
                    '-23',
                    '+12',
                    '0xffff',
                    '0b11',
                    ' 100',
                    '1',
                    '-1',
                    '1234',
                    '12345',
                    '-00012'
                ]
            },
            {
                field: '{x:X}',
                expectedMatches: [
                    '100',
                    '-23',
                    '+12',
                    '0xffff',
                    '0b11',
                    ' 100',
                    '1',
                    '-1',
                    '1234',
                    '12345',
                    '-00012'
                ]
            },
            {
                field: '{x:o}',
                expectedMatches: [
                    '100',
                    '-23',
                    '+12',
                    '0o17',
                    ' 100',
                    '1',
                    '-1',
                    '1234',
                    '12345',
                    '-00012'
                ]
            },
            {
                field: '{x:g}',
                expectedMatches: [
                    '100',
                    '-23',
                    '+12',
                    '1e-2',
                    '1.2',
                    '1.2e-2',
                    '١٢٣',
                    '١٢.٣٤',
                    'nan',
                    'inf',
                    '-inf',
                    ' 100',
                    '1',
                    '-1',
                    '1234',
                    '12345',
                    '-00012'
                ]
            },
            {
                field: '{x:G}',
                expectedMatches: [
                    '100',
                    '-23',
                    '+12',
                    '1e-2',
                    '1.2',
                    '1.2e-2',
                    '١٢٣',
                    '١٢.٣٤',
                    'nan',
                    'inf',
                    '-inf',
                    ' 100',
                    '1',
                    '-1',
                    '1234',
                    '12345',
                    '-00012'
                ]
            },
            {
                field: '{x:e}',
                expectedMatches: ['1.2e-2', 'nan', 'inf', '-inf']
            },
            {
                field: '{x:E}',
                expectedMatches: ['1.2e-2', 'nan', 'inf', '-inf']
            },
            {
                field: '{x:01d}',
                expectedMatches: ['1', '-1']
            },
            {
                field: '{x:4d}',
                expectedMatches: [
                    '100',
                    '-23',
                    '+12',
                    '0xffff',
                    '0b11',
                    '0o17',
                    ' 100',
                    '  12',
                    '1',
                    '-1',
                    '1234'
                ]
            },
            {
                field: '{x:<4d}',
                expectedMatches: [
                    '100',
                    '-23',
                    '+12',
                    '0xffff',
                    '0b11',
                    '0o17',
                    ' 100',
                    '  12',
                    '12  ',
                    '1',
                    '-1',
                    '1234'
                ]
            },
            {
                field: '{x:,d}',
                expectedMatches: [
                    '100',
                    '-23',
                    '+12',
                    '1,200',
                    '0xffff',
                    '0b11',
                    '0o17',
                    ' 100',
                    '  12',
                    '1',
                    '-1',
                    '1234',
                    '12345',
                    '-00012'
                ]
            },
            {
                field: '{x:_d}',
                expectedMatches: [
                    '100',
                    '-23',
                    '+12',
                    '1_200',
                    '0xffff',
                    '0b11',
                    '0o17',
                    ' 100',
                    '  12',
                    '1',
                    '-1',
                    '1234',
                    '12345',
                    '-00012'
                ]
            },
            {
                field: '{x:%}',
                expectedMatches: ['50%']
            },
            {
                field: '{x:*>5d}',
                expectedMatches: [
                    '100',
                    '-23',
                    '+12',
                    '0xffff',
                    '0b11',
                    '0o17',
                    ' 100',
                    '  12',
                    '1',
                    '-1',
                    '1234',
                    '12345',
                    '***12',
                    '-00012'
                ]
            },
            {
                field: '{x:=+6d}',
                expectedMatches: [
                    '100',
                    '-23',
                    '+12',
                    '0xffff',
                    '0b11',
                    '0o17',
                    ' 100',
                    '  12',
                    '1',
                    '-1',
                    '1234',
                    '12345',
                    '-00012'
                ]
            }
        ];

        const modes = ['parse', 'cfparse'] as const;
        const expandedCases = modes.flatMap(mode =>
            specCases.map(sc => ({
                mode,
                field: sc.field,
                expectedMatches: sc.expectedMatches,
                pythonSource: `from pytest_bdd import given, parsers\n@given(parsers.${mode}("Testing ${sc.field}"))\ndef s(x): pass\n`,
                pyParserExpr: `parsers.${mode}("Testing ${sc.field}")`
            }))
        );

        const pythonCandidates = [
            process.env.GHERKIN_PT_PYTEST_BDD_PYTHON?.trim(),
            ...(process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'])
        ].filter((v): v is string => Boolean(v));
        const pythonBin = pythonCandidates.find(cand => {
            const probe = cp.spawnSync(cand, ['-c', 'import pytest_bdd'], {
                encoding: 'utf8',
                shell: false,
                windowsHide: true,
                env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
            });
            return probe.status === 0;
        });

        let liveMatrix: boolean[][] | undefined;
        if (pythonBin) {
            const pyProbe = cp.spawnSync(
                pythonBin,
                [
                    '-c',
                    [
                        'import json, sys',
                        'from pytest_bdd import parsers',
                        'payload = json.loads(sys.argv[1])',
                        'matrix = []',
                        'for expr in payload["exprs"]:',
                        '    p = eval(expr, {"parsers": parsers})',
                        '    matrix.append([bool(p.is_matching(t)) for t in payload["texts"]])',
                        'print(json.dumps(matrix))'
                    ].join('\n'),
                    JSON.stringify({
                        exprs: expandedCases.map(c => c.pyParserExpr),
                        texts: samples.map(s => `${prefix}${s}`)
                    })
                ],
                {
                    encoding: 'utf8',
                    shell: false,
                    windowsHide: true,
                    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
                }
            );
            assert.strictEqual(
                pyProbe.status,
                0,
                `Live pytest-bdd numeric differential probe failed: ${pyProbe.stderr}`
            );
            liveMatrix = JSON.parse(pyProbe.stdout.trim()) as boolean[][];
            assert.strictEqual(liveMatrix.length, expandedCases.length);
        }

        for (let caseIdx = 0; caseIdx < expandedCases.length; caseIdx++) {
            const c = expandedCases[caseIdx];
            const compiled = compileModule(c.pythonSource, {
                allowOutlinePlaceholders: false
            })[0];
            assert.ok(
                compiled && compiled.ok,
                `Expected ${c.mode} "${c.field}" to compile cleanly, got: ${compiled?.error}`
            );
            const expectedSet = new Set(c.expectedMatches);

            for (let sampleIdx = 0; sampleIdx < samples.length; sampleIdx++) {
                const sample = samples[sampleIdx];
                const stepText = `${prefix}${sample}`;
                const actual = matchPytestBddStep(compiled, stepText);
                const expectedMatched = expectedSet.has(sample);

                assert.strictEqual(
                    actual.matched,
                    expectedMatched,
                    `Oracle mismatch for ${c.mode} "${c.field}" on sample "${sample}"`
                );

                if (liveMatrix) {
                    assert.strictEqual(
                        actual.matched,
                        liveMatrix[caseIdx][sampleIdx],
                        `Live pytest-bdd differential mismatch for ${c.mode} "${c.field}" on sample "${sample}"`
                    );
                }
            }
        }
    });

    test('preserves outline placeholder behavior, extra_types precedence over built-ins, and uncertain status for unknown modifiers', () => {
        // 1. Outline placeholders: rejected when allowOutlinePlaceholders=false, accepted when true
        for (const field of ['{x:f}', '{x:d}', '{x:n}', '{x:b}', '{x:01d}', '{x:4d}']) {
            const src = `from pytest_bdd import given, parsers\n@given(parsers.parse("Testing ${field}"))\ndef s(x): pass\n`;
            const strictCompiled = compileModule(src, { allowOutlinePlaceholders: false })[0];
            const outlineCompiled = compileModule(src, { allowOutlinePlaceholders: true })[0];
            assert.ok(strictCompiled.ok && outlineCompiled.ok, `Expected ${field} to compile`);
            assert.strictEqual(
                matchPytestBddStep(strictCompiled, 'Testing <amount>').matched,
                false,
                `Concrete mode must reject unexpanded placeholder for ${field}`
            );
            const outlineMatch = matchPytestBddStep(outlineCompiled, 'Testing <amount>');
            assert.strictEqual(
                outlineMatch.matched,
                true,
                `Outline placeholder mode must accept <amount> for ${field}`
            );
            assert.strictEqual(outlineMatch.captures.x, '<amount>');
        }

        // 2. extra_types takes precedence over built-in numeric types (`d` and `f`) in parse & cfparse
        for (const mode of ['parse', 'cfparse'] as const) {
            const overrideSource = [
                'from pytest_bdd import given, parsers',
                'def custom_d(text):',
                '    return text',
                'custom_d.pattern = r"custom-\\d+"',
                `@given(parsers.${mode}("Testing {x:d}", extra_types={"d": custom_d}))`,
                'def step_custom_d(x): pass'
            ].join('\n');
            const compiled = compileModule(overrideSource, { allowOutlinePlaceholders: false })[0];
            assert.ok(compiled.ok, `Expected ${mode} extra_types override for 'd' to compile`);
            assert.deepStrictEqual(compiled.resolvedExtraTypes, ['d']);
            assert.strictEqual(matchPytestBddStep(compiled, 'Testing custom-42').matched, true);
            assert.strictEqual(matchPytestBddStep(compiled, 'Testing -custom-42').matched, true);
            assert.strictEqual(
                matchPytestBddStep(compiled, 'Testing 100').matched,
                false,
                `extra_types override for 'd' in ${mode} must suppress built-in integer matching`
            );
        }

        // 3. Unknown modifiers, unmodeled datetime formats, and out-of-bounds widths return uncertain (never definite mismatch)
        const uncertainSpecs = [
            { label: 'unknown alternate-form # modifier', field: '{x:#x}' },
            { label: 'built-in ISO datetime ti', field: '{x:ti}' },
            { label: 'built-in strftime datetime %Y-%m-%d', field: '{x:%Y-%m-%d}' },
            { label: 'excessive width exceeding safety cap', field: '{x:99999d}' }
        ];
        for (const item of uncertainSpecs) {
            const src = `from pytest_bdd import given, parsers\n@given(parsers.parse("Testing ${item.field}"))\ndef s(x): pass\n`;
            const compiled = compileModule(src, { allowOutlinePlaceholders: false });
            assert.strictEqual(compiled[0].ok, false, `Expected '${item.label}' not to compile as definite matcher`);
            assert.strictEqual(compiled[0].status, 'uncertain', `Expected '${item.label}' status='uncertain'`);
            assert.strictEqual(compiled[0].canMatchUnknownSteps, true);

            const res = resolvePytestBddStep('given', 'Testing 0xffff', compiled);
            assert.strictEqual(
                res.status,
                'uncertain',
                `Expected '${item.label}' to resolve as 'uncertain', never 'undefined'`
            );
        }
    });
});
