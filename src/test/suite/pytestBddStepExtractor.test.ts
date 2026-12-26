import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {
    PytestBddStepIndex,
    extractPytestBddStepDecorators
} from '../../frameworks/pytestBddStepExtractor';
import { TextSpan } from '../../tokenizer';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const PYTEST_BDD_FIXTURE_DIR = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'pytest_bdd_project');

function sliceSpan(source: string, span: TextSpan): string {
    const lines = source.split('\n');
    if (span.startLine === span.endLine) {
        return lines[span.startLine].slice(span.startCol, span.endCol);
    }
    const parts: string[] = [lines[span.startLine].slice(span.startCol)];
    for (let l = span.startLine + 1; l < span.endLine; l++) {
        parts.push(lines[l]);
    }
    parts.push(lines[span.endLine].slice(0, span.endCol));
    return parts.join('\n');
}

suite('pytest-bdd Step Decorator Discovery & Extraction Test Suite', () => {
    test('extracts all step decorators with exact parser kinds, target_fixture, and spans from real pytest_bdd_project fixtures', () => {
        const corePath = path.join(PYTEST_BDD_FIXTURE_DIR, 'tests', 'test_core_parity.py');
        const nestedConftestPath = path.join(PYTEST_BDD_FIXTURE_DIR, 'tests', 'nested', 'conftest.py');
        const nestedTestPath = path.join(PYTEST_BDD_FIXTURE_DIR, 'tests', 'nested', 'test_nested_scope.py');

        const coreSource = fs.readFileSync(corePath, 'utf8');
        const coreResult = extractPytestBddStepDecorators(coreSource);

        assert.strictEqual(coreResult.decorators.length, 12, 'Expected all 12 step decorators from test_core_parity.py');

        const byFn = new Map(coreResult.decorators.map(d => [d.functionName, d]));

        // Plain string literal with braces stays 'literal' in pytest-bdd (NOT 'parse'!)
        const litBraces = byFn.get('step_literal_braces')!;
        assert.strictEqual(litBraces.type, 'given');
        assert.strictEqual(litBraces.parserKind, 'literal');
        assert.strictEqual(litBraces.evaluationStatus, 'static');
        assert.strictEqual(litBraces.pattern, 'a literal step with {raw_braces}');
        assert.ok(litBraces.patternSpan);
        assert.strictEqual(sliceSpan(coreSource, litBraces.patternSpan!), 'a literal step with {raw_braces}');

        // parsers.parse(...)
        const parseUser = byFn.get('step_parse_user')!;
        assert.strictEqual(parseUser.parserKind, 'parse');
        assert.strictEqual(parseUser.pattern, 'a parse user "{name}" with balance {balance:d}');
        assert.deepStrictEqual(parseUser.functionParams, ['ledger', 'name', 'balance']);
        assert.ok(parseUser.parserCallSpan);
        assert.ok(sliceSpan(coreSource, parseUser.parserCallSpan!).startsWith('parsers.parse('));

        // parsers.cfparse(..., extra_types={"Number": parse_number})
        const cfparseItems = byFn.get('step_cfparse_items')!;
        assert.strictEqual(cfparseItems.type, 'when');
        assert.strictEqual(cfparseItems.parserKind, 'cfparse');
        assert.strictEqual(cfparseItems.pattern, 'items {values:Number+} are added using cfparse');
        assert.deepStrictEqual(cfparseItems.extraTypeNames, ['Number']);

        // parsers.re(r'...')
        const reSummary = byFn.get('step_re_summary')!;
        assert.strictEqual(reSummary.type, 'then');
        assert.strictEqual(reSummary.parserKind, 're');
        assert.strictEqual(reSummary.isRawString, true);
        assert.strictEqual(reSummary.pattern, 'the regex summary matches "(?P<expected>[^"]+)"');

        // target_fixture on literal & parsers.parse
        const paramMode = byFn.get('step_parametrized_mode')!;
        assert.strictEqual(paramMode.parserKind, 'literal');
        assert.strictEqual(paramMode.targetFixture, 'active_mode');
        assert.strictEqual(paramMode.pattern, 'a parametrized execution mode is active');

        const outlineAcct = byFn.get('step_outline_account')!;
        assert.strictEqual(outlineAcct.parserKind, 'parse');
        assert.strictEqual(outlineAcct.targetFixture, 'outline_state');
        assert.strictEqual(outlineAcct.pattern, 'outline account "{label}" has quota {quota:d}');

        // Nested conftest.py + test_nested_scope.py
        const nestedConftest = extractPytestBddStepDecorators(fs.readFileSync(nestedConftestPath, 'utf8'));
        assert.strictEqual(nestedConftest.decorators.length, 1);
        assert.strictEqual(nestedConftest.decorators[0].functionName, 'step_resolve_nested_tier');
        assert.strictEqual(nestedConftest.decorators[0].targetFixture, 'resolved_tier');

        const nestedTest = extractPytestBddStepDecorators(fs.readFileSync(nestedTestPath, 'utf8'));
        assert.strictEqual(nestedTest.decorators.length, 1);
        assert.strictEqual(nestedTest.decorators[0].type, 'then');
        assert.strictEqual(nestedTest.decorators[0].parserKind, 'parse');
    });

    test('recognizes aliased imports, duplicate aliases, multiline imports, and qualified module calls', () => {
        const source = [
            'import pytest_bdd',
            'import pytest_bdd as bdd',
            'import pytest_bdd.steps as bdd_steps',
            'from pytest_bdd import (',
            '    given as g1,',
            '    given as g2,',
            '    when as w,',
            '    then as t,',
            '    step as any_step,',
            '    parsers as p,',
            ')',
            'from pytest_bdd.parsers import parse as p_parse, cfparse as p_cfparse, re as p_re, string as p_str',
            '',
            '@g1("alias one")',
            'def fn_one(): pass',
            '',
            '@g2(p_str("duplicate alias two"))',
            'def fn_two(): pass',
            '',
            '@bdd.when(bdd.parsers.cfparse("count {n:d}"))',
            'def fn_three(n): pass',
            '',
            '@pytest_bdd.then(p_parse("total is {amt:d}"))',
            'def fn_four(amt): pass',
            '',
            '@bdd_steps.step(p_re(r"^done (\\d+)$", flags=re.IGNORECASE | re.MULTILINE))',
            'def fn_five(): pass',
            '',
            '@any_step(p.parse("via parser alias {x}"))',
            'def fn_six(x): pass',
            '',
            '@w("via w alias", converters={"x": int})',
            'def fn_seven(): pass',
            '',
            '@t(p_cfparse("via direct cfparse {v:w+}"))',
            'def fn_eight(v): pass'
        ].join('\n');

        const result = extractPytestBddStepDecorators(source);
        assert.strictEqual(result.decorators.length, 8);

        assert.strictEqual(result.decorators[0].type, 'given');
        assert.strictEqual(result.decorators[0].decoratorExpression, 'g1');
        assert.strictEqual(result.decorators[0].parserKind, 'literal');

        assert.strictEqual(result.decorators[1].type, 'given');
        assert.strictEqual(result.decorators[1].decoratorExpression, 'g2');
        assert.strictEqual(result.decorators[1].parserKind, 'literal');
        assert.strictEqual(result.decorators[1].pattern, 'duplicate alias two');

        assert.strictEqual(result.decorators[2].type, 'when');
        assert.strictEqual(result.decorators[2].decoratorExpression, 'bdd.when');
        assert.strictEqual(result.decorators[2].parserKind, 'cfparse');

        assert.strictEqual(result.decorators[3].type, 'then');
        assert.strictEqual(result.decorators[3].decoratorExpression, 'pytest_bdd.then');
        assert.strictEqual(result.decorators[3].parserKind, 'parse');

        assert.strictEqual(result.decorators[4].type, 'step');
        assert.strictEqual(result.decorators[4].decoratorExpression, 'bdd_steps.step');
        assert.strictEqual(result.decorators[4].parserKind, 're');
        assert.strictEqual(result.decorators[4].reFlags, 'im');
        assert.strictEqual(result.decorators[4].isRawString, true);

        assert.strictEqual(result.decorators[5].type, 'step');
        assert.strictEqual(result.decorators[5].parserKind, 'parse');

        assert.strictEqual(result.decorators[6].type, 'when');
        assert.deepStrictEqual(result.decorators[6].converterNames, ['x']);

        assert.strictEqual(result.decorators[7].type, 'then');
        assert.strictEqual(result.decorators[7].parserKind, 'cfparse');
    });

    test('ignores unrelated decorators (Hypothesis, Behave, shadowed names) and decorators in comments or docstrings', () => {
        // 1. Hypothesis @given must NEVER be indexed
        const hypothesisSrc = [
            'from hypothesis import given, strategies as st',
            '@given(st.integers())',
            'def test_prop(x):',
            '    assert isinstance(x, int)'
        ].join('\n');
        assert.strictEqual(extractPytestBddStepDecorators(hypothesisSrc).decorators.length, 0);

        // 2. Behave @given/@when/@then must NEVER be indexed as pytest-bdd
        const behaveSrc = [
            'from behave import given, when, then',
            '@given("behave step")',
            'def step_impl(context): pass'
        ].join('\n');
        assert.strictEqual(extractPytestBddStepDecorators(behaveSrc).decorators.length, 0);

        // 3. Shadowing by subsequent import, local def, or assignment stops indexing that alias
        const shadowedSrc = [
            'from pytest_bdd import given, when',
            '@given("valid before shadow")',
            'def step_before(): pass',
            '',
            'from hypothesis import given',
            '@given("hypothesis after shadow")',
            'def test_shadowed_import(): pass',
            '',
            'def when(x): return x',
            '@when("local def shadow")',
            'def test_shadowed_def(): pass',
            '',
            '"""',
            '@given("inside docstring")',
            'def fake_in_doc(): pass',
            '"""',
            'x = """',
            '@given("inside assigned multiline string")',
            '"""',
            '# @given("inside comment")'
        ].join('\n');

        const res = extractPytestBddStepDecorators(shadowedSrc);
        assert.strictEqual(res.decorators.length, 1);
        assert.strictEqual(res.decorators[0].pattern, 'valid before shadow');
        assert.strictEqual(res.decorators[0].functionName, 'step_before');
    });

    test('handles stacked decorators, multiline/raw/concatenated strings, async def, annotations, and exact ranges', () => {
        const source = [
            'from pytest_bdd import given, when, step, parsers',
            'import pytest',
            '',
            '@given("""line one',
            'line two""")',
            '@pytest.mark.smoke',
            '@when(',
            '    "concatenated "',
            '    "step text"',
            ')',
            '@step(parsers.re(r"raw\\s+regex\\d+"))',
            'async def shared_handler(ledger: dict[str, int], count: int = 1) -> None:',
            '    """Handles stacked steps."""',
            '    pass'
        ].join('\n');

        const result = extractPytestBddStepDecorators(source);
        assert.strictEqual(result.decorators.length, 3);

        // Stacked decorator 0: triple-quoted multiline literal
        const d0 = result.decorators[0];
        assert.strictEqual(d0.type, 'given');
        assert.strictEqual(d0.parserKind, 'literal');
        assert.strictEqual(d0.isMultiline, true);
        assert.strictEqual(d0.pattern, 'line one\nline two');
        assert.strictEqual(d0.quoteDelimiter, '"""');
        assert.strictEqual(d0.stackIndex, 0);
        assert.strictEqual(d0.functionName, 'shared_handler');
        assert.strictEqual(d0.isAsync, true);
        assert.deepStrictEqual(d0.functionParams, ['ledger', 'count']);
        assert.strictEqual(d0.documentation, 'Handles stacked steps.');
        assert.strictEqual(sliceSpan(source, d0.patternSpan!), 'line one\nline two');
        assert.strictEqual(sliceSpan(source, d0.decoratorRange), '@given("""line one\nline two""")');

        // Stacked decorator 1 (stackIndex 2 because @pytest.mark.smoke is at index 1): concatenated string
        const d1 = result.decorators[1];
        assert.strictEqual(d1.type, 'when');
        assert.strictEqual(d1.parserKind, 'literal');
        assert.strictEqual(d1.isConcatenatedLiteral, true);
        assert.strictEqual(d1.isMultiline, true);
        assert.strictEqual(d1.pattern, 'concatenated step text');
        assert.strictEqual(d1.patternSpan, undefined, 'Concatenated multi-part literals must omit single patternSpan');
        assert.ok(d1.literalSpan);
        assert.strictEqual(d1.stackIndex, 2);
        assert.strictEqual(d1.functionName, 'shared_handler');

        // Stacked decorator 2: raw regex string
        const d2 = result.decorators[2];
        assert.strictEqual(d2.type, 'step');
        assert.strictEqual(d2.parserKind, 're');
        assert.strictEqual(d2.isRawString, true);
        assert.strictEqual(d2.pattern, 'raw\\s+regex\\d+');
        assert.strictEqual(d2.stackIndex, 3);
        assert.strictEqual(d2.functionName, 'shared_handler');
        assert.strictEqual(sliceSpan(source, d2.patternSpan!), 'raw\\s+regex\\d+');
        assert.strictEqual(sliceSpan(source, d2.literalSpan!), 'r"raw\\s+regex\\d+"');
    });

    test('keeps dynamic expressions and custom parsers explicitly unknown/dynamic without guessing or executing code', () => {
        const source = [
            'import sys; sys.exit(1)  # Must NEVER be executed during static indexing',
            'from pytest_bdd import given, when, then, parsers',
            '',
            'STEP_CONST = "dynamic"',
            '',
            '@given(STEP_CONST)',
            'def dyn_var(): pass',
            '',
            '@when("prefix " + STEP_CONST)',
            'def dyn_concat(): pass',
            '',
            '@then(f"user {uid} logs in")',
            'def dyn_fstring(): pass',
            '',
            '@given(parsers.parse(STEP_CONST))',
            'def dyn_parser_arg(): pass',
            '',
            '@when(MyCustomParser("custom pattern"))',
            'def custom_parser_step(): pass',
            '',
            '@then(f"static escaped {{braces}}")',
            'def static_escaped_fstring(): pass'
        ].join('\n');

        const result = extractPytestBddStepDecorators(source);
        assert.strictEqual(result.decorators.length, 6);

        const byFn = new Map(result.decorators.map(d => [d.functionName, d]));

        assert.strictEqual(byFn.get('dyn_var')!.evaluationStatus, 'dynamic');
        assert.strictEqual(byFn.get('dyn_var')!.parserKind, 'unknown');
        assert.strictEqual(byFn.get('dyn_var')!.dynamicReason, 'dynamic_expression');
        assert.strictEqual(byFn.get('dyn_var')!.isStringLiteral, false);

        assert.strictEqual(byFn.get('dyn_concat')!.evaluationStatus, 'dynamic');
        assert.strictEqual(byFn.get('dyn_concat')!.parserKind, 'unknown');

        assert.strictEqual(byFn.get('dyn_fstring')!.evaluationStatus, 'dynamic');
        assert.strictEqual(byFn.get('dyn_fstring')!.isInterpolatedFString, true);
        assert.strictEqual(byFn.get('dyn_fstring')!.dynamicReason, 'interpolated_fstring');

        assert.strictEqual(byFn.get('dyn_parser_arg')!.evaluationStatus, 'dynamic');
        assert.strictEqual(byFn.get('dyn_parser_arg')!.parserKind, 'parse');
        assert.strictEqual(byFn.get('dyn_parser_arg')!.dynamicReason, 'dynamic_expression');

        assert.strictEqual(byFn.get('custom_parser_step')!.evaluationStatus, 'custom_parser');
        assert.strictEqual(byFn.get('custom_parser_step')!.parserKind, 'custom');
        assert.strictEqual(byFn.get('custom_parser_step')!.customParserName, 'MyCustomParser');

        // Escaped braces f-string has no runtime interpolation -> static literal
        assert.strictEqual(byFn.get('static_escaped_fstring')!.evaluationStatus, 'static');
        assert.strictEqual(byFn.get('static_escaped_fstring')!.parserKind, 'literal');
    });

    test('PytestBddStepIndex indexes definitions per project root and updates/removes incrementally without cross-project leakage', () => {
        const index = new PytestBddStepIndex();

        index.updateFile(
            'file:///proj-a/tests/test_a.py',
            'from pytest_bdd import given as g\n@g("proj A step")\ndef step_a(): pass\n',
            'file:///proj-a'
        );
        index.updateFile(
            'file:///proj-b/tests/test_b.py',
            'from pytest_bdd import when\n@when("proj B step")\ndef step_b(): pass\n',
            'file:///proj-b'
        );

        assert.strictEqual(index.getAllDefinitions('file:///proj-a').length, 1);
        assert.strictEqual(index.getAllDefinitions('file:///proj-a')[0].pattern, 'proj A step');
        assert.strictEqual(index.getAllDefinitions('file:///proj-b').length, 1);
        assert.strictEqual(index.getAllDefinitions('file:///proj-b')[0].pattern, 'proj B step');
        assert.strictEqual(index.getAllDefinitions().length, 2);

        // Incremental file update replaces old definitions cleanly
        index.updateFile(
            'file:///proj-a/tests/test_a.py',
            'from pytest_bdd import then\n@then("proj A updated")\ndef step_a2(): pass\n',
            'file:///proj-a'
        );
        assert.strictEqual(index.getDefinitionsForFile('file:///proj-a/tests/test_a.py').length, 1);
        assert.strictEqual(index.getDefinitionsForFile('file:///proj-a/tests/test_a.py')[0].pattern, 'proj A updated');

        // Removing project A leaves project B untouched
        assert.strictEqual(index.removeProject('file:///proj-a'), 1);
        assert.strictEqual(index.getAllDefinitions('file:///proj-a').length, 0);
        assert.strictEqual(index.getAllDefinitions('file:///proj-b').length, 1);
    });
});
