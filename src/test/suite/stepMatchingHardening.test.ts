import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    SymbolCache,
    FeatureCache,
    compileBehavePatternDetails,
    extractStepParameters,
    computeStaticPrefix,
    parsePythonCustomTypes,
    tokenizeParsePattern
} from '../../cache';
import { parsePythonDecorators } from '../../tokenizer';
import { GherkinLinter } from '../../linter';
import { GherkinHoverProvider } from '../../hover';
import { GherkinDefinitionProvider } from '../../definition';
import { computeStepInlayHints, GherkinInlayHintsProvider } from '../../inlayHints';
import { rewriteStepUsageForRename } from '../../refactoring';
import { WorkspaceGraph } from '../../graph';
import { WorkspaceEventBus } from '../../eventBus';
import { calculateHealthMetrics } from '../../statistics';
import { DEFAULT_CONFIG } from '../../configuration';
import { discoveryService } from '../../discovery';
import { featureDiscoveryService } from '../../featureDiscovery';
import { astRepository } from '../../ast';
import { diagnosticRegistry } from '../../rules';

function createMockFeatureDoc(uri: vscode.Uri, text: string, version = 1): vscode.TextDocument {
    const lines = text.split(/\r?\n/);
    return {
        uri,
        fileName: uri.fsPath,
        languageId: 'feature',
        version,
        isClosed: false,
        lineCount: lines.length,
        getText: () => text,
        lineAt: (line: number) => ({
            text: lines[line] ?? '',
            lineNumber: line,
            range: new vscode.Range(line, 0, line, (lines[line] ?? '').length)
        }),
        getWordRangeAtPosition: () => undefined
    } as unknown as vscode.TextDocument;
}

function createStubConfigService(): any {
    return {
        getConfiguration: () => DEFAULT_CONFIG
    };
}

suite('Step Matching & Ambiguity Detection Hardening Suite', () => {
    let tmpDir: string;
    const origGetStepFiles = discoveryService.getStepFiles.bind(discoveryService);
    const origGetFeatureFiles = featureDiscoveryService.getFeatureFiles.bind(featureDiscoveryService);

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-step-match-'));
        astRepository.clear();
        diagnosticRegistry.clear();
    });

    teardown(() => {
        (discoveryService as any).getStepFiles = origGetStepFiles;
        (featureDiscoveryService as any).getFeatureFiles = origGetFeatureFiles;
        astRepository.clear();
        diagnosticRegistry.clear();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('Normal success case: parse, cfparse, re (case-sensitive + IGNORECASE), and keyword inheritance resolve deterministically', async () => {
        const stepsPath = path.join(tmpDir, 'steps_core.py');
        fs.writeFileSync(
            stepsPath,
            [
                'import re',
                'from behave import given, when, then, step, use_step_matcher',
                '',
                '@given("the account balance is {amount:f} EUR")',
                'def step_balance(context, amount): pass',
                '',
                '@step("audit trail is active")',
                'def step_audit(context): pass',
                '',
                'use_step_matcher("cfparse")',
                '@when("I apply {codes:w+} coupon")',
                'def step_coupons(context, codes): pass',
                '',
                'use_step_matcher("re")',
                '@then(r"confirmation ID (?P<id>[A-Z]{3}-\\d{4}) is shown")',
                'def step_confirm_exact(context, id): pass',
                '',
                '@then(re.compile(r"email sent to (?P<addr>\\S+)", re.IGNORECASE))',
                'def step_email_ci(context, addr): pass',
                '',
                '@then(r"(?i)sms sent to (?P<phone>\\d+)")',
                'def step_sms_ci(context, phone): pass'
            ].join('\n'),
            'utf8'
        );

        const featurePath = path.join(tmpDir, 'checkout.feature');
        const featureText = [
            'Feature: Checkout',
            '  Scenario: Apply coupons and verify notifications',
            '    Given the account balance is 42.50 EUR',
            '    And audit trail is active',
            '    When I apply SAVE10, VIP20 coupon',
            '    Then confirmation ID ABC-1234 is shown',
            '    And EMAIL SENT TO alice@example.com',
            '    But SMS SENT TO 5551234'
        ].join('\n');
        fs.writeFileSync(featurePath, featureText, 'utf8');

        const stepUri = vscode.Uri.file(stepsPath);
        const featureUri = vscode.Uri.file(featurePath);
        (discoveryService as any).getStepFiles = async () => [stepUri];
        (featureDiscoveryService as any).getFeatureFiles = async () => [featureUri];

        const cache = new SymbolCache();
        const linter = new GherkinLinter(cache, createStubConfigService());
        try {
            await cache.ensureInitialized();

            // Exact `re` case sensitivity preserved when no (?i) / re.IGNORECASE is set
            const exactOk = await cache.resolveStep('confirmation ID ABC-1234 is shown', 'then');
            assert.strictEqual(exactOk.status, 'resolved');
            assert.strictEqual(exactOk.matches[0].functionName, 'step_confirm_exact');

            const wrongCase = await cache.resolveStep('confirmation ID abc-1234 is shown', 'then');
            assert.strictEqual(wrongCase.status, 'undefined');

            // `re.compile(..., re.IGNORECASE)` and inline `(?i)` match case-insensitively
            const emailRes = await cache.resolveStep('EMAIL SENT TO alice@example.com', 'then');
            assert.strictEqual(emailRes.status, 'resolved');
            assert.strictEqual(emailRes.matches[0].functionName, 'step_email_ci');

            const smsRes = await cache.resolveStep('SMS SENT TO 5551234', 'then');
            assert.strictEqual(smsRes.status, 'resolved');
            assert.strictEqual(smsRes.matches[0].functionName, 'step_sms_ci');

            // Keyword inheritance (`And` after `Given` -> `given`; `@step` matches any semantic type)
            const auditAsGiven = await cache.resolveStep('audit trail is active', 'given');
            assert.strictEqual(auditAsGiven.status, 'resolved');
            const auditAsThen = await cache.resolveStep('audit trail is active', 'then');
            assert.strictEqual(auditAsThen.status, 'resolved');

            // Wrong semantic keyword does NOT match `@given`
            const wrongKeyword = await cache.resolveStep('the account balance is 42.50 EUR', 'then');
            assert.strictEqual(wrongKeyword.status, 'undefined');

            // Linter produces zero diagnostics on the valid feature
            const doc = createMockFeatureDoc(featureUri, featureText);
            await linter.lint(doc);
            const diags = diagnosticRegistry.get(featureUri.toString()) || [];
            assert.strictEqual(diags.length, 0, `Expected 0 diagnostics, got: ${diags.map(d => `${d.ruleId}:${d.message}`).join('; ')}`);
        } finally {
            linter.dispose();
            cache.dispose();
        }
    });

    test('Overlapping definitions: detects ambiguity deterministically without arbitrary winner, including prefix quantifiers/alternations and incremental graph edits', async () => {
        const stepsAPath = path.join(tmpDir, 'steps_a.py');
        const stepsBPath = path.join(tmpDir, 'steps_b.py');
        const featurePath = path.join(tmpDir, 'overlap.feature');

        fs.writeFileSync(
            stepsAPath,
            [
                'from behave import given, when, use_step_matcher',
                '@given("user{s?} logs in")',
                'def step_parse_plural(context, s): pass',
                '',
                'use_step_matcher("re")',
                '@when(r"users? submits? form")',
                'def step_re_quantifier(context): pass',
                '',
                '@when(r"alpha|beta action")',
                'def step_re_alt(context): pass'
            ].join('\n'),
            'utf8'
        );

        const featureText = [
            'Feature: Overlap',
            '  Scenario: Overlapping steps',
            '    Given users logs in',
            '    When user submit form',
            '    And beta action'
        ].join('\n');
        fs.writeFileSync(featurePath, featureText, 'utf8');

        const stepAUri = vscode.Uri.file(stepsAPath);
        const stepBUri = vscode.Uri.file(stepsBPath);
        const featureUri = vscode.Uri.file(featurePath);

        // Sound staticPrefix check: prefix quantifiers, alternations, and adjacent placeholders must not bucket narrowly
        assert.strictEqual(computeStaticPrefix('user{s?} logs in', 'cfparse'), undefined);
        assert.strictEqual(computeStaticPrefix('users? submits? form', 're'), undefined);
        assert.strictEqual(computeStaticPrefix('alpha|beta action', 're'), undefined);
        assert.strictEqual(computeStaticPrefix('user {name} logs in', 'parse'), 'user');
        assert.strictEqual(computeStaticPrefix('^order (?P<id>\\d+) ready$', 're'), 'order');

        (discoveryService as any).getStepFiles = async () => [stepAUri];
        (featureDiscoveryService as any).getFeatureFiles = async () => [featureUri];

        const cache = new SymbolCache();
        const featureCache = new FeatureCache();
        const bus = new WorkspaceEventBus();
        const graph = new WorkspaceGraph(cache);
        const linter = new GherkinLinter(cache, createStubConfigService());
        const hoverProvider = new GherkinHoverProvider(cache, featureCache);
        const defProvider = new GherkinDefinitionProvider(cache);
        const inlayProvider = new GherkinInlayHintsProvider(cache);

        try {
            await cache.ensureInitialized();
            await graph.initialize();

            // Before overlap: all 3 steps resolve uniquely (none dropped by prefix bucket!)
            assert.strictEqual((await cache.resolveStep('users logs in', 'given')).status, 'resolved');
            assert.strictEqual((await cache.resolveStep('user submit form', 'when')).status, 'resolved');
            assert.strictEqual((await cache.resolveStep('beta action', 'when')).status, 'resolved');

            const initialSteps = graph.currentGeneration.getAllStepNodes();
            assert.strictEqual(initialSteps.length, 3);
            assert.ok(initialSteps.every(s => s.resolutionStatus === 'resolved' && Boolean(s.definitionId)));

            // Now add steps_b.py with overlapping definitions (@step overlaps @given, and literal overlaps regex)
            fs.writeFileSync(
                stepsBPath,
                [
                    'from behave import step, when',
                    '@step("users logs in")',
                    'def step_generic_overlap(context): pass',
                    '',
                    '@when("beta action")',
                    'def step_beta_exact(context): pass'
                ].join('\n'),
                'utf8'
            );

            await cache.updateFile(stepBUri);
            await (graph as any).indexPythonFile(stepBUri);

            // Resolution must report `ambiguous` with deterministic order (no arbitrary winner)
            const res1 = await cache.resolveStep('users logs in', 'given');
            assert.strictEqual(res1.status, 'ambiguous');
            assert.strictEqual(res1.matches.length, 2);
            assert.deepStrictEqual(
                res1.matches.map(m => m.functionName),
                ['step_parse_plural', 'step_generic_overlap']
            );

            // Incremental WorkspaceGraph update must flip previously resolved steps to ambiguous!
            const updatedSteps = graph.currentGeneration.getAllStepNodes();
            const givenStep = updatedSteps.find(s => s.text === 'users logs in')!;
            const betaStep = updatedSteps.find(s => s.text === 'beta action')!;
            const whenSingleStep = updatedSteps.find(s => s.text === 'user submit form')!;

            assert.strictEqual(givenStep.resolutionStatus, 'ambiguous');
            assert.strictEqual(givenStep.definitionId, undefined, 'Ambiguous step must not retain an arbitrary winner definitionId');
            assert.strictEqual(givenStep.ambiguousCandidates?.length, 2);

            assert.strictEqual(betaStep.resolutionStatus, 'ambiguous');
            assert.strictEqual(betaStep.definitionId, undefined);
            assert.strictEqual(betaStep.ambiguousCandidates?.length, 2);

            assert.strictEqual(whenSingleStep.resolutionStatus, 'resolved');
            assert.ok(whenSingleStep.definitionId);

            // Health metrics must NOT miscount ambiguous steps as undefinedSteps
            const metrics = await calculateHealthMetrics(graph, cache);
            assert.strictEqual(metrics.undefinedSteps.length, 0, 'Ambiguous steps must not be counted as undefined');
            assert.strictEqual(metrics.stepAnalysis.ambiguousSteps.length, 2);

            // Linter flags `ambiguous-step` (not `undefined-step`)
            const doc = createMockFeatureDoc(featureUri, featureText);
            await linter.lint(doc);
            const diags = diagnosticRegistry.get(featureUri.toString()) || [];
            assert.strictEqual(diags.filter(d => d.ruleId === 'undefined-step').length, 0);
            assert.strictEqual(diags.filter(d => d.ruleId === 'ambiguous-step').length, 2);

            // Hover warns explicitly about ambiguity and lists both definitions
            const token = new vscode.CancellationTokenSource().token;
            const hover = await hoverProvider.provideHover(doc, new vscode.Position(2, 10), token);
            assert.ok(hover);
            const hoverMd = (hover!.contents[0] as vscode.MarkdownString).value;
            assert.ok(hoverMd.includes('Ambiguous Step'), `Expected Ambiguous Step banner, got: ${hoverMd}`);
            assert.ok(hoverMd.includes('step_parse_plural') && hoverMd.includes('step_generic_overlap'));

            // Go to Definition returns BOTH locations (never silently picks 1 winner)
            const defs = await defProvider.provideDefinition(doc, new vscode.Position(2, 10), token);
            assert.ok(Array.isArray(defs) && defs.length === 2);

            // Inlay hints must NOT pick an arbitrary winner on ambiguous step
            const hints = await inlayProvider.provideInlayHints(doc, new vscode.Range(0, 0, 4, 30), token);
            assert.strictEqual(hints.length, 0);

            // Deleting steps_b.py recovers WorkspaceGraph back to uniquely resolved with zero stale state
            cache.removeFile(stepBUri);
            await (graph as any).removeFileAsync(stepBUri.toString());
            const recoveredSteps = graph.currentGeneration.getAllStepNodes();
            assert.ok(recoveredSteps.every(s => s.resolutionStatus === 'resolved' && Boolean(s.definitionId)));
            assert.ok(recoveredSteps.every(s => s.ambiguousCandidates === undefined));
        } finally {
            linter.dispose();
            graph.dispose();
            bus.dispose();
            featureCache.dispose();
            cache.dispose();
        }
    });

    test('Escaped literals: parse/cfparse {{ }} brace literals and Python string escapes preserve exact semantics and reject unbalanced braces', async () => {
        // Pure tokenizer & compilation checks
        const tok = tokenizeParsePattern('payload {{"key": "{value}"}} and literal }}', 'parse');
        assert.strictEqual(tok.ok, true);
        if (tok.ok) {
            assert.deepStrictEqual(
                tok.tokens.map(t => (t.kind === 'literal' ? `L:${t.text}` : `P:${t.name}`)),
                ['L:payload {"key": "', 'P:value', 'L:"} and literal }']
            );
        }

        const params = extractStepParameters('payload {{"key": "{value:w}"}}', 'parse');
        assert.deepStrictEqual(params, [{ name: 'value', typeHint: 'w', optional: false }]);

        const compiled = compileBehavePatternDetails('payload {{"key": "{value:w}"}}', 'parse');
        assert.strictEqual(compiled.ok, true);
        const re = new RegExp(`^${compiled.regexSource}$`, compiled.flags);
        assert.strictEqual(re.test('payload {"key": "alpha_1"}'), true);
        assert.strictEqual(re.test('payload anything else}'), false, 'Escaped {{ }} must never compile into wildcard');

        // Unbalanced braces must fail compilation cleanly (invalid_syntax) instead of silent wildcard
        const brokenOpen = compileBehavePatternDetails('broken {unclosed placeholder', 'parse');
        assert.strictEqual(brokenOpen.ok, false);
        assert.strictEqual(brokenOpen.unsupportedReason, 'invalid_syntax');

        const brokenClose = compileBehavePatternDetails('stray } closing brace', 'parse');
        assert.strictEqual(brokenClose.ok, false);
        assert.strictEqual(brokenClose.unsupportedReason, 'invalid_syntax');

        // Refactoring rename preserves escaped brace literals accurately
        const renamed = rewriteStepUsageForRename(
            'payload {{"key": "{value:w}"}}',
            'body {{"id": "{value:w}"}}',
            'parse',
            'payload {"key": "order_42"}'
        );
        assert.strictEqual(renamed, 'body {"id": "order_42"}');

        // Full SymbolCache + InlayHints test with escaped Python quotes and escaped braces
        const stepsPath = path.join(tmpDir, 'steps_escaped.py');
        fs.writeFileSync(
            stepsPath,
            [
                'from behave import given, when, use_step_matcher',
                '@given(\'the JSON payload is {{"key": "{val:w}"}}\')',
                'def step_json(context, val): pass',
                '',
                '@when("the user clicks \\"Submit\\" on it\'s modal")',
                'def step_quotes(context): pass',
                '',
                'use_step_matcher("re")',
                '@when(r"price is \\$10\\.50")',
                'def step_raw_re(context): pass'
            ].join('\n'),
            'utf8'
        );

        const stepUri = vscode.Uri.file(stepsPath);
        (discoveryService as any).getStepFiles = async () => [stepUri];

        const cache = new SymbolCache();
        try {
            await cache.ensureInitialized();

            const jsonMatch = await cache.resolveStep('the JSON payload is {"key": "token_9"}', 'given');
            assert.strictEqual(jsonMatch.status, 'resolved');
            assert.strictEqual(jsonMatch.matches[0].functionName, 'step_json');

            const jsonMiss = await cache.resolveStep('the JSON payload is "not-braced"', 'given');
            assert.strictEqual(jsonMiss.status, 'undefined');

            const hints = computeStepInlayHints(
                '    Given the JSON payload is {"key": "token_9"}',
                3,
                10,
                'the JSON payload is {"key": "token_9"}',
                jsonMatch.matches[0]
            );
            assert.strictEqual(hints.length, 1);
            assert.strictEqual(hints[0].label, 'val (w):');

            const quotesMatch = await cache.resolveStep('the user clicks "Submit" on it\'s modal', 'when');
            assert.strictEqual(quotesMatch.status, 'resolved');
            assert.strictEqual(quotesMatch.matches[0].functionName, 'step_quotes');

            const rawReMatch = await cache.resolveStep('price is $10.50', 'when');
            assert.strictEqual(rawReMatch.status, 'resolved');
            const rawReMiss = await cache.resolveStep('price is $10X50', 'when');
            assert.strictEqual(rawReMiss.status, 'undefined');
        } finally {
            cache.dispose();
        }
    });

    test('Custom types: resolves register_type patterns across files, surfaces opaque types, and rejects unsafe/dynamic custom types', async () => {
        const typesPath = path.join(tmpDir, 'steps_types.py');
        const ordersPath = path.join(tmpDir, 'steps_orders.py');

        const typesContent = [
            'from behave import register_type',
            'import parse',
            'from parse_type import TypeBuilder',
            '',
            '@parse.with_pattern(r"USD|EUR|GBP")',
            'def parse_currency(text):',
            '    return text',
            '',
            'def parse_sku(text):',
            '    return text',
            'parse_sku.pattern = r"SKU-\\d{4}"',
            '',
            'parse_status = TypeBuilder.make_choice(["open", "closed", "pending"])',
            '',
            '@parse.with_pattern(r"(a+)+")',
            'def parse_redos(text):',
            '    return text',
            '',
            'def parse_opaque(text):',
            '    return text',
            '',
            'register_type(',
            '    Currency=parse_currency,',
            '    Sku=parse_sku,',
            '    OrderStatus=parse_status,',
            '    Dangerous=parse_redos,',
            '    OpaqueCode=parse_opaque',
            ')'
        ].join('\n');

        // Verify pure parser extraction
        const parsedTypes = parsePythonCustomTypes(typesContent);
        const byName = new Map(parsedTypes.map(t => [t.name, t]));
        assert.strictEqual(byName.get('Currency')?.pattern, 'USD|EUR|GBP');
        assert.strictEqual(byName.get('Sku')?.pattern, 'SKU-\\d{4}');
        assert.strictEqual(byName.get('OrderStatus')?.pattern, 'pending|closed|open');
        assert.strictEqual(byName.get('OpaqueCode')?.opaque, true);

        fs.writeFileSync(typesPath, typesContent, 'utf8');
        fs.writeFileSync(
            ordersPath,
            [
                'from behave import given, when, then',
                '@given("order value is {code:Currency}")',
                'def step_by_currency(context, code): pass',
                '',
                '@given("order value is {status:OrderStatus}")',
                'def step_by_status(context, status): pass',
                '',
                '@when("product {sku:Sku} is scanned")',
                'def step_sku(context, sku): pass',
                '',
                '@then("opaque token is {tok:OpaqueCode}")',
                'def step_opaque(context, tok): pass',
                '',
                '@then("dangerous pattern {bad:Dangerous}")',
                'def step_dangerous(context, bad): pass'
            ].join('\n'),
            'utf8'
        );

        const typesUri = vscode.Uri.file(typesPath);
        const ordersUri = vscode.Uri.file(ordersPath);
        // Deliberately list ordersPath BEFORE typesPath to verify file-order independence!
        (discoveryService as any).getStepFiles = async () => [ordersUri, typesUri];

        const cache = new SymbolCache();
        try {
            await cache.ensureInitialized();

            // Currency and OrderStatus do NOT falsely collide!
            const usdRes = await cache.resolveStep('order value is EUR', 'given');
            assert.strictEqual(usdRes.status, 'resolved');
            assert.strictEqual(usdRes.matches[0].functionName, 'step_by_currency');
            assert.deepStrictEqual(usdRes.matches[0].resolvedCustomTypes, ['Currency']);

            const statusRes = await cache.resolveStep('order value is pending', 'given');
            assert.strictEqual(statusRes.status, 'resolved');
            assert.strictEqual(statusRes.matches[0].functionName, 'step_by_status');

            // Value matching neither custom type is cleanly undefined
            const invalidRes = await cache.resolveStep('order value is JPY', 'given');
            assert.strictEqual(invalidRes.status, 'undefined');

            // Attribute `.pattern` works
            const skuOk = await cache.resolveStep('product SKU-9001 is scanned', 'when');
            assert.strictEqual(skuOk.status, 'resolved');
            const skuMiss = await cache.resolveStep('product INVALID is scanned', 'when');
            assert.strictEqual(skuMiss.status, 'undefined');

            // Opaque custom type matches permissively while explicitly flagging uncertainty
            const opaqueRes = await cache.resolveStep('opaque token is xyz-123', 'then');
            assert.strictEqual(opaqueRes.status, 'resolved');
            assert.deepStrictEqual(opaqueRes.uncertainCustomTypes, ['OpaqueCode']);

            // Unsafe ReDoS custom type is rejected cleanly as `unsafe_custom_type` (ReDoS protection preserved)
            const unsupported = await cache.getUnsupportedStepDefinitions('then');
            assert.strictEqual(unsupported.length, 1);
            assert.strictEqual(unsupported[0].functionName, 'step_dangerous');
            assert.strictEqual(unsupported[0].unsupportedReason, 'unsafe_custom_type');
            assert.strictEqual(unsupported[0].evaluable, false);

            // Removing typesPath cleanly recompiles dependent definitions (no stale narrowed pattern retained)
            cache.removeFile(typesUri);
            const afterRemoval = await cache.resolveStep('order value is JPY', 'given');
            // Without typesPath, both Currency and OrderStatus degrade to opaque -> ambiguous, not stale USD|EUR|GBP
            assert.strictEqual(afterRemoval.status, 'ambiguous');
            assert.ok(afterRemoval.uncertainCustomTypes.includes('Currency'));
            assert.ok(afterRemoval.uncertainCustomTypes.includes('OrderStatus'));
        } finally {
            cache.dispose();
        }
    });

    test('Unsupported matcher: distinguishes unsupported from undefined across cache, linter, graph, hover, statistics, and recovers cleanly on failure paths', async () => {
        const customStepsPath = path.join(tmpDir, 'steps_custom.py');
        const validStepsPath = path.join(tmpDir, 'steps_valid.py');
        const featurePath = path.join(tmpDir, 'custom.feature');

        const customPy = [
            'from behave import given, when, then, use_step_matcher',
            '',
            'use_step_matcher("my_custom_glob")',
            '@given("custom syntax [[user]] logs in")',
            'def step_custom_matcher(context): pass',
            '',
            'use_step_matcher(DYNAMIC_MATCHER_VAR)',
            '@when("dynamic matcher step")',
            'def step_dynamic_matcher(context): pass',
            '',
            'use_step_matcher("parse")',
            '@given("a standard parse step")',
            'def step_standard(context): pass'
        ].join('\n');

        // Tokenizer must track custom/dynamic matchers AND switch back to parse cleanly
        const decs = parsePythonDecorators(customPy);
        assert.strictEqual(decs.length, 3);
        assert.strictEqual(decs[0].matcherHint, 'custom');
        assert.strictEqual(decs[0].customMatcherName, 'my_custom_glob');
        assert.strictEqual(decs[1].matcherHint, 'custom');
        assert.strictEqual(decs[1].customMatcherName, 'DYNAMIC_MATCHER_VAR');
        assert.strictEqual(decs[2].matcherHint, 'parse');
        assert.strictEqual(decs[2].customMatcherName, undefined);

        fs.writeFileSync(customStepsPath, customPy, 'utf8');
        fs.writeFileSync(
            validStepsPath,
            [
                'from behave import then',
                '@then("a valid then step")',
                'def step_valid_then(context): pass'
            ].join('\n'),
            'utf8'
        );

        const featureText = [
            'Feature: Custom Matcher',
            '  Scenario: Mixed supported, unsupported, and undefined',
            '    Given a standard parse step',
            '    And custom syntax alice logs in',
            '    Then a valid then step',
            '    And a genuinely missing then step'
        ].join('\n');
        fs.writeFileSync(featurePath, featureText, 'utf8');

        const customUri = vscode.Uri.file(customStepsPath);
        const validUri = vscode.Uri.file(validStepsPath);
        const featureUri = vscode.Uri.file(featurePath);

        (discoveryService as any).getStepFiles = async () => [customUri, validUri];
        (featureDiscoveryService as any).getFeatureFiles = async () => [featureUri];

        const cache = new SymbolCache();
        const featureCache = new FeatureCache();
        const graph = new WorkspaceGraph(cache);
        const linter = new GherkinLinter(cache, createStubConfigService());
        const hoverProvider = new GherkinHoverProvider(cache, featureCache);

        try {
            await cache.ensureInitialized();
            await graph.initialize();

            // Standard parse step after switching back from custom matcher works cleanly
            const stdRes = await cache.resolveStep('a standard parse step', 'given');
            assert.strictEqual(stdRes.status, 'resolved');
            assert.strictEqual(stdRes.matches[0].functionName, 'step_standard');

            // Unmatched `Given` step in scope of `@given` custom matcher -> `unsupported` (NOT `undefined`)
            const unsupRes = await cache.resolveStep('custom syntax alice logs in', 'given');
            assert.strictEqual(unsupRes.status, 'unsupported');
            assert.strictEqual(unsupRes.unsupportedDefinitions.length, 1);
            assert.strictEqual(unsupRes.unsupportedDefinitions[0].matcherType, 'custom');
            assert.strictEqual(unsupRes.unsupportedDefinitions[0].unsupportedReason, 'unsupported_matcher');

            // Unmatched `Then` step has NO unsupported `@then` or `@step` definitions in scope -> `undefined`
            const undefRes = await cache.resolveStep('a genuinely missing then step', 'then');
            assert.strictEqual(undefRes.status, 'undefined');

            // Linter distinguishes `unsupported-step-matcher` (Info) vs `undefined-step` (Warning)
            const doc = createMockFeatureDoc(featureUri, featureText);
            await linter.lint(doc);
            const diags = diagnosticRegistry.get(featureUri.toString()) || [];
            const unsupDiags = diags.filter(d => d.ruleId === 'unsupported-step-matcher');
            const undefDiags = diags.filter(d => d.ruleId === 'undefined-step');
            assert.strictEqual(unsupDiags.length, 1, `Expected 1 unsupported-step-matcher diag, got: ${diags.map(d => d.ruleId).join(',')}`);
            assert.strictEqual(unsupDiags[0].severity, vscode.DiagnosticSeverity.Information);
            assert.ok(unsupDiags[0].message.includes('my_custom_glob'));
            assert.strictEqual(undefDiags.length, 1, 'Missing Then step must remain undefined-step');
            assert.ok(undefDiags[0].message.includes('a genuinely missing then step'));

            // Hover surfaces explicit uncertainty instead of silent undefined
            const token = new vscode.CancellationTokenSource().token;
            const hover = await hoverProvider.provideHover(doc, new vscode.Position(3, 10), token);
            assert.ok(hover, 'Hover should surface unsupported-matcher uncertainty');
            const hoverText = (hover!.contents[0] as vscode.MarkdownString).value;
            assert.ok(hoverText.includes('Step Match Uncertain'));
            assert.ok(hoverText.includes('my_custom_glob'));

            // Hover escapes backslashes before brackets in unsupported matcher explanations
            const origGetUnsupported = cache.getUnsupportedStepDefinitions.bind(cache);
            cache.getUnsupportedStepDefinitions = async () => [
                {
                    ...(unsupRes.unsupportedDefinitions[0]),
                    customMatcherName: 'bad\\[link](https://evil.example)'
                }
            ];
            try {
                const escapedHover = await hoverProvider.provideHover(doc, new vscode.Position(3, 10), token);
                assert.ok(escapedHover, 'Hover should still render escaped unsupported-matcher explanation');
                const escapedHoverText = (escapedHover!.contents[0] as vscode.MarkdownString).value;
                assert.ok(
                    escapedHoverText.includes('bad\\\\\\[link\\]'),
                    `Backslash before bracket must be escaped in hover explanation, got: ${escapedHoverText}`
                );
            } finally {
                cache.getUnsupportedStepDefinitions = origGetUnsupported;
            }

            // WorkspaceGraph & Health Metrics distinguish `unsupported` from `undefined`
            const graphSteps = graph.currentGeneration.getAllStepNodes();
            const customGraphStep = graphSteps.find(s => s.text === 'custom syntax alice logs in')!;
            const missingGraphStep = graphSteps.find(s => s.text === 'a genuinely missing then step')!;
            assert.strictEqual(customGraphStep.resolutionStatus, 'unsupported');
            assert.strictEqual(customGraphStep.unsupportedCandidates?.length, 1);
            assert.strictEqual(missingGraphStep.resolutionStatus, 'undefined');

            const metrics = await calculateHealthMetrics(graph, cache);
            assert.deepStrictEqual(
                metrics.undefinedSteps.map(s => s.text),
                ['a genuinely missing then step'],
                'Unsupported-matcher steps must not be miscounted as undefinedSteps'
            );

            // Refactoring refuses custom matcher cleanly without corrupting steps
            assert.strictEqual(
                rewriteStepUsageForRename('custom [[x]]', 'new [[x]]', 'custom', 'custom foo'),
                null
            );

            // Removing the unsupported file transitions the step cleanly to `undefined` without leaving stale state
            cache.removeFile(customUri);
            await (graph as any).removeFileAsync(customUri.toString());
            const afterRemoveRes = await cache.resolveStep('custom syntax alice logs in', 'given');
            assert.strictEqual(afterRemoveRes.status, 'undefined');
            const afterGraphStep = graph.currentGeneration.getAllStepNodes().find(s => s.text === 'custom syntax alice logs in')!;
            assert.strictEqual(afterGraphStep.resolutionStatus, 'undefined');
            assert.strictEqual(afterGraphStep.unsupportedCandidates, undefined);
        } finally {
            linter.dispose();
            graph.dispose();
            featureCache.dispose();
            cache.dispose();
        }
    });
});
