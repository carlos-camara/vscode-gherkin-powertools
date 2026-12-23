import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { performance } from 'perf_hooks';
import { SymbolCache, StepDefinition, compileBehavePatternToRegex } from '../../cache';
import { computeStepInlayHints } from '../../inlayHints';
import { generateSafeRegexSnippet, validateSnippetAgainstRegex } from '../../completion';
import { rewriteStepUsageForRename } from '../../refactoring';
import { discoveryService } from '../../discovery';
import { featureDiscoveryService } from '../../featureDiscovery';
import { DiagnosticEngine } from '../../diagnostics';
import { WorkspaceGraph } from '../../graph';
import { astRepository } from '../../ast';
import {
    SAFE_REGEX_LIMITS,
    analyzeRegexSafety,
    compileSafeRegex,
    safeRegexTest,
    safeRegexExec
} from '../../utils/safeRegex';

suite('Regex Performance Hardening & ReDoS Protection Suite', () => {
    let tmpDir: string;
    const origGetStepFiles = discoveryService.getStepFiles.bind(discoveryService);
    const origGetFeatureFiles = featureDiscoveryService.getFeatureFiles.bind(featureDiscoveryService);

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-regex-hardening-'));
        astRepository.clear();
    });

    teardown(() => {
        (discoveryService as any).getStepFiles = origGetStepFiles;
        (featureDiscoveryService as any).getFeatureFiles = origGetFeatureFiles;
        astRepository.clear();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('Normal success case: valid parse, cfparse, and re step definitions compile, match, provide inlay hints, and support rename', async () => {
        const stepsPath = path.join(tmpDir, 'steps_valid.py');
        fs.writeFileSync(
            stepsPath,
            [
                'from behave import given, when, then, use_step_matcher',
                '',
                '@given("the cart has {count:d} items costing {price:f} EUR")',
                'def step_cart(context, count, price): pass',
                '',
                'use_step_matcher("cfparse")',
                '@when("I tag the order with {tags:w+}")',
                'def step_tags(context, tags): pass',
                '',
                'use_step_matcher("re")',
                '@then(r"receipt (?P<id>[0-9a-f]{8}-[0-9a-f]{4}) is (?P<status>paid|pending)")',
                'def step_receipt(context, id, status): pass'
            ].join('\n'),
            'utf8'
        );

        const stepUri = vscode.Uri.file(stepsPath);
        (discoveryService as any).getStepFiles = async () => [stepUri];

        const cache = new SymbolCache();
        try {
            await cache.ensureInitialized();

            const cartMatches = await cache.getStepDefinitions('the cart has 3 items costing 19.99 EUR', 'given');
            assert.strictEqual(cartMatches.length, 1);
            assert.strictEqual(cartMatches[0].evaluable, true);
            assert.strictEqual(cartMatches[0].compilationError, undefined);

            const tagMatches = await cache.getStepDefinitions('I tag the order with vip, urgent, eu', 'when');
            assert.strictEqual(tagMatches.length, 1);
            assert.strictEqual(tagMatches[0].matcherType, 'cfparse');

            const receiptMatches = await cache.getStepDefinitions('receipt deadbeef-1234 is paid', 'then');
            assert.strictEqual(receiptMatches.length, 1);
            assert.strictEqual(receiptMatches[0].matcherType, 're');

            const nonMatch = await cache.getStepDefinitions('receipt deadbeef-1234 is refunded', 'then');
            assert.strictEqual(nonMatch.length, 0);

            // Inlay hints still work accurately for safe `re` and `parse` patterns
            const reHints = computeStepInlayHints(
                '    Then receipt deadbeef-1234 is paid',
                10,
                9,
                'receipt deadbeef-1234 is paid',
                receiptMatches[0]
            );
            assert.strictEqual(reHints.length, 2);
            assert.strictEqual(reHints[0].label, 'id:');
            assert.strictEqual(reHints[1].label, 'status:');

            // Refactoring rename preserves parameter mapping cleanly
            const rewritten = rewriteStepUsageForRename(
                'the cart has {count:d} items costing {price:f} EUR',
                'the basket holds {count:d} products totaling {price:f} EUR',
                'parse',
                'the cart has 3 items costing 19.99 EUR'
            );
            assert.strictEqual(rewritten, 'the basket holds 3 products totaling 19.99 EUR');
            assert.strictEqual((await cache.getUnsupportedStepDefinitions()).length, 0);
        } finally {
            cache.dispose();
        }
    });

    test('Valid complex regexes preserve full matcher semantics without false-positive rejections', () => {
        const validCases: Array<{
            name: string;
            pattern: string;
            matcherType: 're' | 'cfparse';
            positives: string[];
            negatives: string[];
        }> = [
            {
                name: 'email with named capture group',
                pattern: 'user (?P<email>[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}) signs in',
                matcherType: 're',
                positives: ['user alice.smith+qa@sub.example.co.uk signs in'],
                negatives: ['user not-an-email signs in', 'user alice@localhost signs in']
            },
            {
                name: 'UUID v4 with disjoint alternation',
                pattern: 'order (?P<id>[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) is (?:created|updated|deleted)',
                matcherType: 're',
                positives: ['order 550e8400-e29b-41d4-a716-446655440000 is updated'],
                negatives: ['order 550e8400-e29b-41d4-a716-446655440000 is archived']
            },
            {
                name: 'ISO-8601 timestamp with optional fractional seconds',
                pattern: 'audit recorded at (?P<ts>\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{1,3})?Z)',
                matcherType: 're',
                positives: ['audit recorded at 2026-12-14T18:15:00Z', 'audit recorded at 2026-12-14T18:15:00.250Z'],
                negatives: ['audit recorded at 2026-12-14 18:15:00']
            },
            {
                name: 'delimiter-separated domain labels',
                pattern: 'endpoint (?P<host>(?:[a-z0-9-]+\\.)+[a-z]{2,6}) returns (?P<code>\\d{3})',
                matcherType: 're',
                positives: ['endpoint api.v2.service.example.com returns 200'],
                negatives: ['endpoint localhost returns 200']
            },
            {
                name: 'disjoint literal alternation under repetition',
                pattern: 'sequence (?:create|cancel|retry)+ finishes',
                matcherType: 're',
                positives: ['sequence createcancelretry finishes'],
                negatives: ['sequence createabort finishes']
            },
            {
                name: 'negative lookahead word matcher',
                pattern: 'status is (?P<status>(?!error)\\w+)',
                matcherType: 're',
                positives: ['status is healthy', 'status is degraded'],
                negatives: ['status is error']
            },
            {
                name: 'cfparse comma-separated list',
                pattern: 'I select {items:w+} from the list',
                matcherType: 'cfparse',
                positives: ['I select alpha, beta, gamma from the list', 'I select <item_list> from the list'],
                negatives: ['I select  from the list']
            }
        ];

        for (const tc of validCases) {
            const source = compileBehavePatternToRegex(tc.pattern, tc.matcherType);
            const compiled = compileSafeRegex(source, {
                flags: 'i',
                anchorFullMatch: true,
                strictWildcards: tc.matcherType === 're'
            });
            assert.strictEqual(
                compiled.ok,
                true,
                `Expected valid complex regex "${tc.name}" to compile safely, got: ${compiled.issue?.code} (${compiled.issue?.message})`
            );
            for (const pos of tc.positives) {
                const res = safeRegexTest(compiled.regex!, pos, {
                    requiredLiterals: compiled.requiredLiterals,
                    unboundedWildcardCount: compiled.unboundedWildcardCount
                });
                assert.strictEqual(res.matched, true, `Expected "${tc.name}" to match "${pos}"`);
                assert.strictEqual(res.timedOut, false);
            }
            for (const neg of tc.negatives) {
                const res = safeRegexTest(compiled.regex!, neg, {
                    requiredLiterals: compiled.requiredLiterals,
                    unboundedWildcardCount: compiled.unboundedWildcardCount
                });
                assert.strictEqual(res.matched, false, `Expected "${tc.name}" NOT to match "${neg}"`);
                assert.strictEqual(res.timedOut, false);
            }
        }
    });

    test('Nested quantifiers and catastrophic backtracking patterns are statically rejected quickly with zero false matches', () => {
        const pathologicalCases: Array<{ pattern: string; expectedCode: string }> = [
            { pattern: '(a+)+', expectedCode: 'nested_quantifier' },
            { pattern: '([a-zA-Z]+)*', expectedCode: 'nested_quantifier' },
            { pattern: '((\\w+)\\s*)+', expectedCode: 'nested_quantifier' },
            { pattern: '(a+b?)+', expectedCode: 'nested_quantifier' },
            { pattern: '(\\w+,\\w+)+', expectedCode: 'nested_quantifier' },
            { pattern: '(a*)+', expectedCode: 'nullable_quantifier' },
            { pattern: '(a?)+', expectedCode: 'nullable_quantifier' },
            { pattern: '(a|aa)+', expectedCode: 'overlapping_alternation' },
            { pattern: '(a|ab)+', expectedCode: 'overlapping_alternation' },
            { pattern: '(\\w|[a-z])+', expectedCode: 'overlapping_alternation' },
            { pattern: '(foo|foobar)+', expectedCode: 'overlapping_alternation' },
            { pattern: '(a+)\\1+', expectedCode: 'quantified_backreference' },
            { pattern: 'a+a+b', expectedCode: 'adjacent_overlapping_quantifiers' },
            { pattern: '\\w+\\s*\\w+x', expectedCode: 'adjacent_overlapping_quantifiers' },
            { pattern: '.*a.*a.*a.*a.*b', expectedCode: 'excessive_wildcards' },
            { pattern: 'a'.repeat(SAFE_REGEX_LIMITS.maxPatternLength + 10), expectedCode: 'pattern_too_long' },
            { pattern: '('.repeat(25) + 'a' + ')'.repeat(25), expectedCode: 'excessive_nesting' },
            { pattern: 'a{0,5000}', expectedCode: 'excessive_repetition_bound' }
        ];

        const t0 = performance.now();
        for (const tc of pathologicalCases) {
            const analysis = analyzeRegexSafety(tc.pattern, { ignoreCase: true, strictWildcards: true });
            assert.strictEqual(analysis.safe, false, `Pathological pattern "${tc.pattern.slice(0, 40)}" must be rejected`);
            assert.strictEqual(
                analysis.issue?.code,
                tc.expectedCode,
                `Expected code "${tc.expectedCode}" for "${tc.pattern.slice(0, 40)}", got "${analysis.issue?.code}"`
            );

            const compiled = compileSafeRegex(tc.pattern, { flags: 'i', anchorFullMatch: true, strictWildcards: true });
            assert.strictEqual(compiled.ok, false);
            assert.strictEqual(compiled.regex, undefined);
        }
        const elapsedMs = performance.now() - t0;
        assert.ok(elapsedMs < 100, `Static ReDoS analysis of ${pathologicalCases.length} pathological patterns should be fast (<100ms), got ${elapsedMs.toFixed(1)}ms`);

        // Inlay hints must also refuse pathological patterns even if passed an evaluable-looking stub
        const stubDef: StepDefinition = {
            id: 'unsafe-stub',
            type: 'given',
            rawPattern: 'user (?P<name>(a+)+) logs in',
            matcherType: 're',
            evaluable: true,
            decoratorRange: new vscode.Range(0, 0, 0, 10),
            uri: vscode.Uri.file(path.join(tmpDir, 'steps.py'))
        };
        const tHints0 = performance.now();
        const hints = computeStepInlayHints(
            '    Given user ' + 'a'.repeat(40) + '! logs in',
            0,
            10,
            'user ' + 'a'.repeat(40) + '! logs in',
            stubDef
        );
        const hintsMs = performance.now() - tHints0;
        assert.deepStrictEqual(hints, []);
        assert.ok(hintsMs < 50, `Inlay hints must reject pathological pattern immediately (<50ms), got ${hintsMs.toFixed(1)}ms`);
    });

    test('Long non-matching text remains fast (<100ms) across parse, re, completion, refactoring, and glob matchers with zero false matches', async () => {
        const stepsPath = path.join(tmpDir, 'steps_long.py');
        fs.writeFileSync(
            stepsPath,
            [
                'from behave import given, when, use_step_matcher',
                '@given("I transfer {amount} from {source} to {dest} with note {note} via {channel}")',
                'def step_transfer(context, amount, source, dest, note, channel): pass',
                'use_step_matcher("re")',
                '@when(r"payload (?P<prefix>[a-z0-9_-]+) contains (?P<token>[A-Z0-9]{4,32}) end")',
                'def step_payload(context, prefix, token): pass'
            ].join('\n'),
            'utf8'
        );

        const stepUri = vscode.Uri.file(stepsPath);
        (discoveryService as any).getStepFiles = async () => [stepUri];

        const cache = new SymbolCache();
        try {
            await cache.ensureInitialized();

            const longSpaces = 'I transfer ' + ' '.repeat(25_000) + '!';
            const longPayload = 'payload ' + 'a'.repeat(25_000) + ' contains ' + 'B'.repeat(25_000) + '!';
            const hugeInput = 'I transfer ' + 'x'.repeat(SAFE_REGEX_LIMITS.maxInputLength + 5000);

            const t0 = performance.now();
            const m1 = await cache.getStepDefinitions(longSpaces, 'given');
            const m2 = await cache.getStepDefinitions(longPayload, 'when');
            const m3 = await cache.getStepDefinitions(hugeInput, 'given');

            // Refactoring against long non-matching text
            const r1 = rewriteStepUsageForRename(
                'I transfer {amount} from {source} to {dest} with note {note} via {channel}',
                'I wire {amount} from {source} to {dest} with note {note} via {channel}',
                'parse',
                longSpaces
            );

            // Completion snippet validation against long text
            const safeRegex = compileSafeRegex('payload [a-z0-9_-]+ end', { flags: 'i', anchorFullMatch: true }).regex!;
            const validLong = validateSnippetAgainstRegex('payload ' + 'a'.repeat(25_000) + '!', safeRegex);
            const snippet = generateSafeRegexSnippet('('.repeat(60) + 'a|b' + ')'.repeat(60));

            // Pathological multi-star ignore glob against long path
            const longPathUri = vscode.Uri.file(path.join(tmpDir, 'a'.repeat(200) + '_features', 'b'.repeat(200) + '.feature'));
            const ignoredStep = discoveryService.isIgnored(longPathUri, ['**/**/**/**/**/*a*a*a*a*a*b']);
            const ignoredFeat = featureDiscoveryService.isIgnored(longPathUri, ['**/**/**/**/**/*a*a*a*a*a*b']);

            const elapsedMs = performance.now() - t0;

            assert.strictEqual(m1.length, 0, 'Long non-matching spaces text must not falsely match');
            assert.strictEqual(m2.length, 0, 'Long non-matching payload must not falsely match');
            assert.strictEqual(m3.length, 0, 'Oversized input (>65536 chars) must not falsely match');
            assert.strictEqual(r1, null);
            assert.strictEqual(validLong, false);
            assert.ok(snippet === null || typeof snippet === 'string');
            assert.strictEqual(ignoredStep, false);
            assert.strictEqual(ignoredFeat, false);
            assert.ok(elapsedMs < 150, `All long non-matching evaluations should finish promptly (<150ms), got ${elapsedMs.toFixed(1)}ms`);

            // Direct input_too_long check
            const oversizeRes = safeRegexTest(safeRegex, hugeInput);
            assert.strictEqual(oversizeRes.matched, false);
            assert.strictEqual(oversizeRes.abortedReason, 'input_too_long');
        } finally {
            cache.dispose();
        }
    });

    test('Isolated VM timeout aborts catastrophic backtracking cleanly and SymbolCache circuit-breaker preserves healthy state', async () => {
        // Build intentional ReDoS test fixtures dynamically to exercise runtime timeout isolation
        const buildTestBacktrackingRegex = (prefix = '', suffix = '', flags = ''): RegExp =>
            new RegExp(['^', prefix, '(a', '+)', '+', suffix, '$'].join(''), flags);

        // 1. Direct bounded VM isolation on an intentionally unguarded catastrophic regex
        const evilRegex = buildTestBacktrackingRegex();
        const attack = 'a'.repeat(40) + '!';

        const t0 = performance.now();
        const testRes = safeRegexTest(evilRegex, attack, { timeoutMs: 20, forceIsolation: true });
        const testElapsed = performance.now() - t0;

        assert.strictEqual(testRes.matched, false, 'Timed-out regex must never produce a silent false match');
        assert.strictEqual(testRes.timedOut, true);
        assert.strictEqual(testRes.abortedReason, 'runtime_timeout');
        assert.ok(testElapsed < 250, `VM timeout should abort catastrophic regex quickly (<250ms), got ${testElapsed.toFixed(1)}ms`);

        const t1 = performance.now();
        const execRes = safeRegexExec(evilRegex, attack, { timeoutMs: 20, forceIsolation: true });
        const execElapsed = performance.now() - t1;
        assert.strictEqual(execRes.matched, false);
        assert.strictEqual(execRes.value, null);
        assert.strictEqual(execRes.timedOut, true);
        assert.ok(execElapsed < 250, `VM exec timeout should abort quickly (<250ms), got ${execElapsed.toFixed(1)}ms`);

        // Shared VM context must remain completely usable after timeout interruption
        const recovery = safeRegexExec(/^(?<word>\w+) (?<num>\d+)$/id, 'hello 42', { forceIsolation: true });
        assert.strictEqual(recovery.matched, true);
        assert.strictEqual(recovery.timedOut, false);
        assert.strictEqual(recovery.value?.groups?.word, 'hello');
        assert.strictEqual(recovery.value?.groups?.num, '42');

        // 2. End-to-end SymbolCache + WorkspaceGraph + DiagnosticEngine failure-path consistency
        const mixedStepsPath = path.join(tmpDir, 'steps_mixed.py');
        fs.writeFileSync(
            mixedStepsPath,
            [
                'from behave import given, use_step_matcher',
                'use_step_matcher("re")',
                '@given(r"healthy user (?P<name>\\w+) logs in")',
                'def step_healthy(context, name): pass',
                '@given(r"evil (?P<x>(a+)+) step")',
                'def step_evil(context, x): pass',
                '@given(r"broken [unclosed group")',
                'def step_broken(context): pass',
                '@given(DYNAMIC_PATTERN)',
                'def step_dynamic(context): pass'
            ].join('\n'),
            'utf8'
        );
        const featurePath = path.join(tmpDir, 'mixed.feature');
        fs.writeFileSync(
            featurePath,
            [
                'Feature: Mixed regex safety',
                '  Scenario: Healthy step still resolves',
                '    Given healthy user alice logs in',
                '    Given evil ' + 'a'.repeat(35) + '! step'
            ].join('\n'),
            'utf8'
        );

        const stepUri = vscode.Uri.file(mixedStepsPath);
        const featUri = vscode.Uri.file(featurePath);
        (discoveryService as any).getStepFiles = async () => [stepUri];
        (featureDiscoveryService as any).getFeatureFiles = async () => [featUri];

        const cache = new SymbolCache();
        const graph = new WorkspaceGraph(cache);
        try {
            await cache.ensureInitialized();
            await graph.initialize();

            const allDefs = await cache.getAllStepDefinitions();
            assert.strictEqual(allDefs.length, 4);

            const healthyDef = allDefs.find(d => d.functionName === 'step_healthy')!;
            const evilDef = allDefs.find(d => d.functionName === 'step_evil')!;
            const brokenDef = allDefs.find(d => d.functionName === 'step_broken')!;
            const dynamicDef = allDefs.find(d => d.functionName === 'step_dynamic')!;

            assert.strictEqual(healthyDef.evaluable, true);
            assert.strictEqual(evilDef.evaluable, false);
            assert.strictEqual(evilDef.regex, undefined);
            assert.strictEqual(evilDef.regexSafetyIssue?.code, 'nested_quantifier');
            assert.ok(evilDef.compilationError?.includes('nested_quantifier'));

            assert.strictEqual(brokenDef.evaluable, false);
            assert.strictEqual(brokenDef.regexSafetyIssue?.code, 'syntax_error');
            assert.strictEqual(dynamicDef.evaluable, false);

            const unsupported = await cache.getUnsupportedStepDefinitions();
            assert.strictEqual(unsupported.length, 3);

            // Healthy sibling step matches cleanly; evil step does not hang or falsely match
            const healthyMatches = await cache.getStepDefinitions('healthy user alice logs in', 'given');
            assert.strictEqual(healthyMatches.length, 1);
            assert.strictEqual(healthyMatches[0].functionName, 'step_healthy');

            const tEvil0 = performance.now();
            const evilMatches = await cache.getStepDefinitions('evil ' + 'a'.repeat(35) + '! step', 'given');
            assert.strictEqual(evilMatches.length, 0);
            assert.ok(performance.now() - tEvil0 < 50);

            // WorkspaceGraph resolves healthy step and tracks evil step as unresolved without crashing
            assert.strictEqual(graph.currentGeneration.getAllStepNodes().length, 2);
            assert.strictEqual(graph.currentGeneration.unresolvedSteps.size, 1);

            // DiagnosticEngine surfaces the rejected unsafe regex clearly
            const diagEngine = new DiagnosticEngine();
            const report = await diagEngine.collectDiagnostics(cache);
            assert.strictEqual(report.unsupportedDefinitionsCount, 3);
            assert.strictEqual(report.unsafeRegexDefinitionsCount, 1);
            assert.ok(report.warnings.some(w => w.includes('ReDoS regex safety guard')));
            const reportText = diagEngine.generateReportMarkdown(report);
            assert.ok(reportText.includes('Unsupported Matchers    : 3 (1 rejected for regex safety)'));

            // Runtime circuit-breaker: simulate a slow regex slipping into cache, verify auto-disable on timeout
            const slowDef = allDefs.find(d => d.functionName === 'step_evil')!;
            slowDef.evaluable = true;
            slowDef.regex = buildTestBacktrackingRegex('evil ', ' step', 'i');
            slowDef.regexSafetyIssue = undefined;
            slowDef.compilationError = undefined;
            slowDef.requiredLiterals = undefined;
            slowDef.unboundedWildcardCount = 2; // trigger isolated execution even under 512 chars

            const cbInput = 'evil ' + 'a'.repeat(130) + '! step';
            const tCb0 = performance.now();
            const cbMatches = await cache.getStepDefinitions(cbInput, 'given');
            const cbElapsed = performance.now() - tCb0;

            assert.strictEqual(cbMatches.length, 0, 'Circuit-broken regex must never falsely match');
            assert.ok(cbElapsed < 250, `Circuit breaker should abort promptly (<250ms), got ${cbElapsed.toFixed(1)}ms`);
            const refreshedSlowDef = (await cache.getAllStepDefinitions()).find(d => d.functionName === 'step_evil')!;
            assert.strictEqual(refreshedSlowDef.evaluable, false, 'Timed-out definition must be permanently disabled until edited');
            assert.strictEqual(refreshedSlowDef.regex, undefined);
            assert.strictEqual(refreshedSlowDef.regexSafetyIssue?.code, 'runtime_timeout');

            // Recovery path: editing the file to replace the unsafe pattern restores evaluable matching cleanly
            fs.writeFileSync(
                mixedStepsPath,
                [
                    'from behave import given, use_step_matcher',
                    'use_step_matcher("re")',
                    '@given(r"healthy user (?P<name>\\w+) logs in")',
                    'def step_healthy(context, name): pass',
                    '@given(r"safe (?P<x>[a-z]+) step")',
                    'def step_evil(context, x): pass'
                ].join('\n'),
                'utf8'
            );
            await cache.updateFile(stepUri);
            const recovered = await cache.getStepDefinitions('safe alpha step', 'given');
            assert.strictEqual(recovered.length, 1);
            assert.strictEqual(recovered[0].evaluable, true);
            assert.strictEqual((await cache.getUnsupportedStepDefinitions()).length, 0);
        } finally {
            graph.dispose();
            cache.dispose();
        }
    });
});
