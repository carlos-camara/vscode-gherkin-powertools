import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { SymbolCache, FeatureCache } from '../../cache';
import { parsePythonDecorators } from '../../tokenizer';
import { GherkinLinter } from '../../linter';
import { GherkinHoverProvider } from '../../hover';
import { WorkspaceGraph } from '../../graph';
import { StepAnalyzer } from '../../stepAnalyzer';
import { AntiPatternEngine } from '../../antiPatternEngine';
import { calculateHealthMetrics } from '../../statistics';
import { DEFAULT_CONFIG } from '../../configuration';
import { discoveryService } from '../../discovery';
import { featureDiscoveryService } from '../../featureDiscovery';
import { astRepository } from '../../ast';
import { diagnosticRegistry } from '../../rules';
import {
    describeUnsupportedMatcher,
    buildFeatureUncertainStepMessage
} from '../../unsupportedMatcherDiagnostics';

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
            range: new vscode.Range(line, 0, line, (lines[line] ?? '').length),
            rangeIncludingLineBreak: new vscode.Range(line, 0, line, (lines[line] ?? '').length),
            firstNonWhitespaceCharacterIndex: (lines[line] ?? '').search(/\S|$/),
            isEmptyOrWhitespace: (lines[line] ?? '').trim().length === 0
        }),
        getWordRangeAtPosition: () => undefined
    } as unknown as vscode.TextDocument;
}

function createStubConfigService(): any {
    return {
        getConfiguration: () => DEFAULT_CONFIG
    };
}

suite('COR-007: Unsupported Matcher Diagnostics Test Suite', () => {
    let tmpDir: string;
    const origGetStepFiles = discoveryService.getStepFiles.bind(discoveryService);
    const origGetFeatureFiles = featureDiscoveryService.getFeatureFiles.bind(featureDiscoveryService);

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-cor007-'));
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

    test('Normal success case: valid static matchers, registered custom types, and uninterpolated f-strings produce zero unsupported diagnostics', async () => {
        const stepsPath = path.join(tmpDir, 'steps_ok.py');
        const featurePath = path.join(tmpDir, 'ok.feature');

        fs.writeFileSync(
            stepsPath,
            [
                'import parse',
                'from behave import given, when, then, register_type',
                '',
                '@parse.with_pattern(r"[A-Z]{2}-\\d{3}")',
                'def parse_order_id(text):',
                '    return text',
                '',
                'register_type(OrderId=parse_order_id)',
                '',
                '@given("order {code:OrderId} exists")',
                'def step_order(context, code): pass',
                '',
                '@when(f"the user confirms payment")',
                'def step_plain_fstring(context): pass',
                '',
                '@then("receipt is printed")',
                'def step_receipt(context): pass'
            ].join('\n'),
            'utf8'
        );

        const featureText = [
            'Feature: Valid Order',
            '  Scenario: Happy path',
            '    Given order AB-123 exists',
            '    When the user confirms payment',
            '    Then receipt is printed'
        ].join('\n');
        fs.writeFileSync(featurePath, featureText, 'utf8');

        const stepUri = vscode.Uri.file(stepsPath);
        const featureUri = vscode.Uri.file(featurePath);
        (discoveryService as any).getStepFiles = async () => [stepUri];
        (featureDiscoveryService as any).getFeatureFiles = async () => [featureUri];

        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);
        const linter = new GherkinLinter(symbolCache, createStubConfigService());
        try {
            await symbolCache.ensureInitialized();
            await graph.initialize();

            const doc = createMockFeatureDoc(featureUri, featureText);
            await linter.lint(doc);
            const diags = diagnosticRegistry.get(featureUri.toString()) || [];
            assert.strictEqual(diags.length, 0, 'Valid static definitions must produce zero diagnostics');

            const metrics = await calculateHealthMetrics(graph, symbolCache);
            const engine = new AntiPatternEngine();
            const patterns = engine.generateAntiPatterns(graph, metrics, { profile: 'default' });
            assert.strictEqual(
                patterns.some(p => p.id === 'unsupported-step-matcher'),
                false,
                'No unsupported-step-matcher anti-pattern should fire for valid static definitions'
            );
            assert.strictEqual(
                patterns.some(p => p.id === 'unused-steps'),
                false,
                'All used static definitions must not be flagged as unused'
            );
        } finally {
            linter.dispose();
            graph.dispose();
            symbolCache.dispose();
        }
    });

    test('Dynamic decorators: variable, concatenation, and interpolated f-strings emit actionable diagnostics and never claim undefined or unused', async () => {
        const pySource = [
            'import re',
            'from behave import given, when',
            '',
            'ROLE = "admin"',
            'DYNAMIC_PAT = "something"',
            '',
            '@given(f"a {ROLE} user logs in")',
            'def step_fstring(context): pass',
            '',
            '@given(DYNAMIC_PAT)',
            'def step_var(context): pass',
            '',
            '@given(re.compile(f"token {ROLE}"))',
            'def step_re_fstring(context): pass',
            '',
            '@when("a admin user logs in")',
            'def step_when_other_kw(context): pass'
        ].join('\n');

        // Verify tokenizer distinguishes interpolated f-strings from static literals
        const decs = parsePythonDecorators(pySource);
        assert.strictEqual(decs.length, 4);
        assert.strictEqual(decs[0].isStringLiteral, false, 'Interpolated f-string must be treated as dynamic');
        assert.strictEqual(decs[0].isInterpolatedFString, true);
        assert.strictEqual(decs[1].isStringLiteral, false, 'Identifier variable must be treated as dynamic');
        assert.strictEqual(decs[2].isStringLiteral, false, 're.compile(f"...") with interpolation must be dynamic');
        assert.strictEqual(decs[2].isInterpolatedFString, true);
        assert.strictEqual(decs[3].isStringLiteral, true, 'Static literal remains evaluable');

        const stepsPath = path.join(tmpDir, 'steps_dynamic.py');
        const featurePath = path.join(tmpDir, 'dynamic.feature');
        fs.writeFileSync(stepsPath, pySource, 'utf8');
        const featureText = [
            'Feature: Dynamic Steps',
            '  Scenario: Dynamic match',
            '    Given a admin user logs in'
        ].join('\n');
        fs.writeFileSync(featurePath, featureText, 'utf8');

        const stepUri = vscode.Uri.file(stepsPath);
        const featureUri = vscode.Uri.file(featurePath);
        (discoveryService as any).getStepFiles = async () => [stepUri];
        (featureDiscoveryService as any).getFeatureFiles = async () => [featureUri];

        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);
        const linter = new GherkinLinter(symbolCache, createStubConfigService());
        try {
            await symbolCache.ensureInitialized();
            await graph.initialize();

            const doc = createMockFeatureDoc(featureUri, featureText);
            await linter.lint(doc);
            const diags = diagnosticRegistry.get(featureUri.toString()) || [];
            assert.strictEqual(diags.length, 1);
            assert.strictEqual(
                diags[0].code,
                'unsupported-step-matcher',
                'Must emit unsupported-step-matcher (never undefined-step) even when @when matches the same text'
            );
            assert.strictEqual(diags[0].severity, vscode.DiagnosticSeverity.Information);
            assert.ok(
                diags[0].message.includes('dynamic f-string decorator'),
                `Expected human-readable f-string label, got: ${diags[0].message}`
            );
            assert.ok(
                diags[0].message.includes('@when'),
                `Expected cross-keyword hint preserved inside uncertain message, got: ${diags[0].message}`
            );
            assert.ok(
                diags[0].relatedInformation && diags[0].relatedInformation.length === 3,
                'Diagnostic must link directly to offending dynamic Python decorators'
            );

            // StepAnalyzer must NOT falsely flag dynamic definitions as unused
            const analyzer = new StepAnalyzer(graph, symbolCache);
            const analysis = await analyzer.analyze();
            assert.strictEqual(
                analysis.unusedSteps.filter(u => u.stepDef.evaluable === false).length,
                0,
                'Non-evaluable dynamic step definitions must never be reported as unused'
            );

            // AntiPatternEngine emits inline Python decorator diagnostics for all 3 dynamic definitions
            const metrics = await calculateHealthMetrics(graph, symbolCache);
            const engine = new AntiPatternEngine();
            const ap = engine.generateAntiPatterns(graph, metrics, { profile: 'default' })
                .find(p => p.id === 'unsupported-step-matcher');
            assert.ok(ap, 'AntiPatternEngine must report unsupported-step-matcher for Python decorators');
            assert.strictEqual(ap!.affectedItems?.length, 3);
            assert.ok(
                ap!.affectedItems!.some(i => i.description?.includes('f-string')),
                'Python diagnostic description must explain f-string interpolation'
            );
        } finally {
            linter.dispose();
            graph.dispose();
            symbolCache.dispose();
        }
    });

    test('Custom types: opaque custom types surface fallback guidance without false undefined, while unsafe custom types emit actionable diagnostics', async () => {
        const stepsPath = path.join(tmpDir, 'steps_custom_types.py');
        const featurePath = path.join(tmpDir, 'custom_types.feature');

        fs.writeFileSync(
            stepsPath,
            [
                'import parse',
                'from behave import given, when, register_type',
                '',
                '@parse.with_pattern(r"(a+)+$")',
                'def parse_unsafe_token(text):',
                '    return text',
                '',
                'register_type(UnsafeTok=parse_unsafe_token)',
                '',
                '@given("account {id:ExternalUuid} is active")',
                'def step_opaque(context, id): pass',
                '',
                '@when("payload {tok:UnsafeTok} arrives")',
                'def step_unsafe_type(context, tok): pass'
            ].join('\n'),
            'utf8'
        );

        const featureText = [
            'Feature: Custom Types',
            '  Scenario: Opaque and unsafe types',
            '    Given account acc-999 is active',
            '    When payload aaaa arrives'
        ].join('\n');
        fs.writeFileSync(featurePath, featureText, 'utf8');

        const stepUri = vscode.Uri.file(stepsPath);
        const featureUri = vscode.Uri.file(featurePath);
        (discoveryService as any).getStepFiles = async () => [stepUri];
        (featureDiscoveryService as any).getFeatureFiles = async () => [featureUri];

        const symbolCache = new SymbolCache();
        const featureCache = new FeatureCache();
        const graph = new WorkspaceGraph(symbolCache);
        const linter = new GherkinLinter(symbolCache, createStubConfigService());
        const hoverProvider = new GherkinHoverProvider(symbolCache, featureCache);
        try {
            await symbolCache.ensureInitialized();
            await graph.initialize();

            const doc = createMockFeatureDoc(featureUri, featureText);
            await linter.lint(doc);
            const diags = diagnosticRegistry.get(featureUri.toString()) || [];

            // Given step uses opaque ExternalUuid -> matches permissively (no undefined-step)
            assert.strictEqual(
                diags.some(d => d.range.start.line === 2 && d.code === 'undefined-step'),
                false,
                'Opaque custom type fallback must not falsely report undefined-step'
            );

            // When step has unsafe custom type in scope -> reports unsupported-step-matcher (not undefined-step)
            const whenDiag = diags.find(d => d.range.start.line === 3);
            assert.ok(whenDiag, 'Expected diagnostic on When step with unsafe custom type');
            assert.strictEqual(whenDiag!.code, 'unsupported-step-matcher');
            assert.ok(whenDiag!.message.includes('invalid or unsafe custom type pattern'));
            assert.ok(whenDiag!.relatedInformation && whenDiag!.relatedInformation.length === 1);

            // Hover on Given step explicitly discloses unverified custom type fallback
            const hover = await hoverProvider.provideHover(
                doc,
                new vscode.Position(2, 12),
                new vscode.CancellationTokenSource().token
            );
            const hoverMd = hover ? (hover.contents[0] as vscode.MarkdownString).value : '';
            assert.ok(hoverMd.includes('Unverified Custom Type'), `Expected unverified custom type notice in hover: ${hoverMd}`);

            // AntiPatternEngine flags both the opaque custom type and unsafe custom type on Python decorators
            const metrics = await calculateHealthMetrics(graph, symbolCache);
            const engine = new AntiPatternEngine();
            const ap = engine.generateAntiPatterns(graph, metrics, { profile: 'default' })
                .find(p => p.id === 'unsupported-step-matcher');
            assert.ok(ap);
            assert.strictEqual(ap!.affectedItems?.length, 2);
            assert.ok(ap!.affectedItems!.some(i => i.description?.includes('ExternalUuid') && i.description?.includes('with_pattern')));
            assert.ok(ap!.affectedItems!.some(i => i.description?.includes('UnsafeTok')));
        } finally {
            linter.dispose();
            graph.dispose();
            featureCache.dispose();
            symbolCache.dispose();
        }
    });

    test('Malformed regex & parse syntax emit clear actionable diagnostics and recover cleanly once fixed', async () => {
        const stepsPath = path.join(tmpDir, 'steps_malformed.py');
        const featurePath = path.join(tmpDir, 'malformed.feature');

        fs.writeFileSync(
            stepsPath,
            [
                'from behave import given, when, use_step_matcher',
                '',
                '@when("user {unclosed placeholder")',
                'def step_bad_parse(context): pass',
                '',
                'use_step_matcher("re")',
                '@given(r"user ([a-z")',
                'def step_bad_regex(context): pass'
            ].join('\n'),
            'utf8'
        );

        const featureText = [
            'Feature: Malformed',
            '  Scenario: Broken patterns',
            '    Given user alice',
            '    When user bob'
        ].join('\n');
        fs.writeFileSync(featurePath, featureText, 'utf8');

        const stepUri = vscode.Uri.file(stepsPath);
        const featureUri = vscode.Uri.file(featurePath);
        (discoveryService as any).getStepFiles = async () => [stepUri];
        (featureDiscoveryService as any).getFeatureFiles = async () => [featureUri];

        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);
        const linter = new GherkinLinter(symbolCache, createStubConfigService());
        try {
            await symbolCache.ensureInitialized();
            await graph.initialize();

            const doc = createMockFeatureDoc(featureUri, featureText, 1);
            await linter.lint(doc);
            const diags = diagnosticRegistry.get(featureUri.toString()) || [];
            assert.strictEqual(diags.length, 2);
            assert.strictEqual(diags[0].code, 'unsupported-step-matcher');
            assert.ok(diags[0].message.includes('malformed regular expression'));
            assert.strictEqual(diags[1].code, 'unsupported-step-matcher');
            assert.ok(diags[1].message.includes('malformed step pattern syntax'));

            // Neither malformed definition may be flagged as unused
            const analyzer = new StepAnalyzer(graph, symbolCache);
            const analysis = await analyzer.analyze();
            assert.strictEqual(analysis.unusedSteps.length, 0);

            // Recovery path: fix both patterns on disk and re-index -> diagnostics clear cleanly
            fs.writeFileSync(
                stepsPath,
                [
                    'from behave import given, when, use_step_matcher',
                    '',
                    '@when("user {name}")',
                    'def step_fixed_parse(context, name): pass',
                    '',
                    'use_step_matcher("re")',
                    '@given(r"user ([a-z]+)")',
                    'def step_fixed_regex(context): pass'
                ].join('\n'),
                'utf8'
            );
            await symbolCache.indexFileImmediately(stepUri);
            await graph.applyFileRenames({ oldRoots: [], newFeatureUris: [featureUri], newStepUris: [stepUri], stepDefinitionsChanged: true });

            const docV2 = createMockFeatureDoc(featureUri, featureText, 2);
            await linter.lint(docV2);
            const diagsAfterFix = diagnosticRegistry.get(featureUri.toString()) || [];
            assert.strictEqual(diagsAfterFix.length, 0, 'Fixing malformed patterns must clear all unsupported-step-matcher diagnostics');

            const metricsAfterFix = await calculateHealthMetrics(graph, symbolCache);
            const engine = new AntiPatternEngine();
            assert.strictEqual(
                engine.generateAntiPatterns(graph, metricsAfterFix, { profile: 'default' }).some(p => p.id === 'unsupported-step-matcher'),
                false
            );
        } finally {
            linter.dispose();
            graph.dispose();
            symbolCache.dispose();
        }
    });

    test('Failure paths: incomplete cache initialization and unsupported custom matchers avoid false undefined-step certainty', async () => {
        const featurePath = path.join(tmpDir, 'incomplete.feature');
        const featureText = [
            'Feature: Incomplete Analysis',
            '  Scenario: Cache failed',
            '    Given service is ready'
        ].join('\n');
        fs.writeFileSync(featurePath, featureText, 'utf8');
        const featureUri = vscode.Uri.file(featurePath);

        const stubFailedCache = {
            state: 'failed',
            getGeneration: () => 0,
            getStepDefinitions: async () => [],
            getUnsupportedStepDefinitions: async () => []
        } as unknown as SymbolCache;

        const linter = new GherkinLinter(stubFailedCache, createStubConfigService());
        try {
            const doc = createMockFeatureDoc(featureUri, featureText);
            await linter.lint(doc);
            const diags = diagnosticRegistry.get(featureUri.toString()) || [];
            assert.strictEqual(diags.length, 1);
            assert.strictEqual(
                diags[0].code,
                'unsupported-step-matcher',
                'Failed/incomplete SymbolCache must not falsely mark steps as undefined-step'
            );
            assert.ok(diags[0].message.includes('indexing is incomplete'));
        } finally {
            linter.dispose();
        }

        // Pure formatter sanity checks for every category
        const customDiag = describeUnsupportedMatcher({
            matcherType: 'custom',
            customMatcherName: 'glob_matcher',
            unsupportedReason: 'unsupported_matcher'
        });
        assert.ok(customDiag.shortLabel.includes('glob_matcher'));
        assert.ok(customDiag.suggestedFix.includes('use_step_matcher'));

        const timeoutDiag = describeUnsupportedMatcher({
            matcherType: 're',
            unsupportedReason: 'runtime_timeout'
        });
        assert.ok(timeoutDiag.shortLabel.includes('runtime budget'));

        const outlineMsg = buildFeatureUncertainStepMessage({
            stepText: 'item <id>',
            unsupportedDefs: [{ matcherType: 're', unsupportedReason: 'unsafe_regex' }],
            outlineSummary: {
                unresolvedRowCount: 2,
                evaluatedRowCount: 2,
                sampleText: 'item 42',
                sampleLine: 8
            }
        });
        assert.ok(outlineMsg.includes('all 2 Examples rows uncertain'));
        assert.ok(outlineMsg.includes('unsafe regular expression'));
    });
});
