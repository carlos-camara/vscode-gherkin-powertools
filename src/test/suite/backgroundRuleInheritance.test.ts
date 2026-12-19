import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { parseGherkin } from '../../parser';
import {
    expandFeatureScenarios,
    expandOutlineRowEffectiveSteps
} from '../../scenarioExpansion';
import { buildScenarioOutlineRowPreview } from '../../hover';
import { resolveEditorScenarioLine } from '../../activation/commands';
import { SymbolCache } from '../../cache';
import { WorkspaceGraph } from '../../graph';
import { ImpactAnalyzer } from '../../impactAnalysis';
import { GherkinTestController } from '../../testController';
import { BehaveEventNormalizer, BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { ExecutionResultStore } from '../../executionInspector/store';
import { discoveryService } from '../../discovery';
import { featureDiscoveryService } from '../../featureDiscovery';
import { astRepository } from '../../ast';
import { DEFAULT_CONFIG } from '../../configuration';

suite('Background & Rule Inheritance Validation Suite (COR-004)', () => {
    let tmpDir: string;
    const origGetStepFiles = discoveryService.getStepFiles.bind(discoveryService);
    const origGetFeatureFiles = featureDiscoveryService.getFeatureFiles.bind(featureDiscoveryService);

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-cor004-'));
        astRepository.clear();
    });

    teardown(() => {
        (discoveryService as any).getStepFiles = origGetStepFiles;
        (featureDiscoveryService as any).getFeatureFiles = origGetFeatureFiles;
        astRepository.clear();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('Normal success case: Feature Background + Rule Background + Scenario execute in exact order with distinct origins and multilingual support', async () => {
        const featureText = [
            '@billing',
            'Feature: Order Processing',
            '  Background: Tenant setup',
            '    Given tenant "acme" is active',
            '    And audit logging is enabled',
            '',
            '  Scenario: Top-level health check',
            '    When I ping the billing service',
            '    Then the response status is 200',
            '',
            '  @discounts',
            '  Rule: Promotional pricing',
            '    Background: Active campaign',
            '      Given a 10% summer campaign exists',
            '',
            '    @smoke',
            '    Scenario: Apply discount to cart',
            '      And a cart has 1 item',
            '      When I apply the campaign',
            '      Then the total is reduced by 10%'
        ].join('\n');

        const { document: ast, errors } = await parseGherkin(featureText);
        assert.strictEqual(errors.length, 0);

        const scenarios = expandFeatureScenarios(ast);
        assert.strictEqual(scenarios.length, 2);

        // 1. Top-level scenario: Feature Background -> Authored Scenario (no Rule Background)
        const topSc = scenarios[0];
        assert.strictEqual(topSc.scenarioName, 'Top-level health check');
        assert.strictEqual(topSc.ruleName, undefined);
        assert.deepStrictEqual(topSc.effectiveTags, ['@billing']);
        assert.strictEqual(topSc.featureBackgroundSteps.length, 2);
        assert.strictEqual(topSc.ruleBackgroundSteps.length, 0);
        assert.strictEqual(topSc.authoredSteps.length, 2);
        assert.deepStrictEqual(
            topSc.effectiveSteps.map(s => `${s.origin}:${s.inherited ? 'inh' : 'own'}:${s.text}`),
            [
                'feature_background:inh:tenant "acme" is active',
                'feature_background:inh:audit logging is enabled',
                'scenario:own:I ping the billing service',
                'scenario:own:the response status is 200'
            ]
        );
        assert.strictEqual(topSc.effectiveSteps[1].semanticType, 'given', 'And inside Feature Background inherits Given');

        // 2. Scenario inside Rule: Feature Background -> Rule Background -> Authored Scenario
        const ruleSc = scenarios[1];
        assert.strictEqual(ruleSc.scenarioName, 'Apply discount to cart');
        assert.strictEqual(ruleSc.ruleName, 'Promotional pricing');
        assert.deepStrictEqual(ruleSc.effectiveTags, ['@billing', '@discounts', '@smoke']);
        assert.deepStrictEqual(
            ruleSc.effectiveSteps.map(s => `${s.origin}:${s.inherited ? 'inh' : 'own'}:${s.text}`),
            [
                'feature_background:inh:tenant "acme" is active',
                'feature_background:inh:audit logging is enabled',
                'rule_background:inh:a 10% summer campaign exists',
                'scenario:own:a cart has 1 item',
                'scenario:own:I apply the campaign',
                'scenario:own:the total is reduced by 10%'
            ]
        );
        // Leading `And` in Scenario resets continuation context cleanly (does not bleed across Background boundary)
        assert.strictEqual(ruleSc.authoredSteps[0].semanticType, 'step');
        assert.strictEqual(ruleSc.authoredSteps[1].semanticType, 'when');

        // 3. Multilingual (Spanish) parity (related COR-002)
        const esFeature = [
            '# language: es',
            'Característica: Pedidos',
            '  Antecedentes:',
            '    Dado el sistema está activo',
            '',
            '  Regla: Envíos urgentes',
            '    Antecedentes:',
            '      Dado el transportista exprés está disponible',
            '',
            '    Escenario: Crear envío urgente',
            '      Cuando solicito envío exprés',
            '      Entonces el envío queda programado'
        ].join('\n');
        const { document: esAst, errors: esErrors } = await parseGherkin(esFeature);
        assert.strictEqual(esErrors.length, 0);
        const esExpanded = expandFeatureScenarios(esAst);
        assert.strictEqual(esExpanded.length, 1);
        assert.strictEqual(esExpanded[0].language, 'es');
        assert.deepStrictEqual(
            esExpanded[0].effectiveSteps.map(s => `${s.origin}:${s.semanticType}:${s.text}`),
            [
                'feature_background:given:el sistema está activo',
                'rule_background:given:el transportista exprés está disponible',
                'scenario:when:solicito envío exprés',
                'scenario:then:el envío queda programado'
            ]
        );
    });

    test('Multiple Rules: strictly isolates each Rule Background across expansion, WorkspaceGraph, ImpactAnalyzer, cursor resolution, and tag cleanup', async () => {
        const featurePath = path.join(tmpDir, 'multi_rules.feature');
        const stepsPath = path.join(tmpDir, 'steps_multi.py');

        const featureText = [
            '@feat_tag',
            'Feature: Multi-Rule Isolation',
            '  Background:',
            '    Given shared feature setup',
            '',
            '  @rule_a_tag',
            '  Rule: Rule Alpha',
            '    Background:',
            '      Given rule alpha setup',
            '',
            '    Scenario: Alpha One',
            '      When alpha action 1',
            '',
            '    Scenario: Alpha Two',
            '      When alpha action 2',
            '',
            '  @rule_b_tag',
            '  Rule: Rule Beta',
            '    Background:',
            '      Given rule beta setup',
            '',
            '    Scenario: Beta One',
            '      When beta action 1',
            '',
            '  Rule: Rule Gamma (No Background)',
            '    Scenario: Gamma One',
            '      When gamma action 1'
        ].join('\n');

        fs.writeFileSync(featurePath, featureText, 'utf8');
        fs.writeFileSync(
            stepsPath,
            [
                'from behave import given, when',
                '@given("shared feature setup")',
                'def step_feat_bg(context): pass',
                '@given("rule alpha setup")',
                'def step_alpha_bg(context): pass',
                '@given("rule beta setup")',
                'def step_beta_bg(context): pass',
                '@when("alpha action 1")',
                'def step_a1(context): pass',
                '@when("alpha action 2")',
                'def step_a2(context): pass',
                '@when("beta action 1")',
                'def step_b1(context): pass',
                '@when("gamma action 1")',
                'def step_g1(context): pass'
            ].join('\n'),
            'utf8'
        );

        const featureUri = vscode.Uri.file(featurePath);
        const stepUri = vscode.Uri.file(stepsPath);
        (discoveryService as any).getStepFiles = async () => [stepUri];
        (featureDiscoveryService as any).getFeatureFiles = async () => [featureUri];

        // 1. AST expansion isolates Rule A, Rule B, and Rule C cleanly
        const { document: ast } = await parseGherkin(featureText);
        const expanded = expandFeatureScenarios(ast);
        assert.strictEqual(expanded.length, 4);
        assert.deepStrictEqual(
            expanded.find(s => s.scenarioName === 'Alpha One')!.effectiveSteps.map(s => s.text),
            ['shared feature setup', 'rule alpha setup', 'alpha action 1']
        );
        assert.deepStrictEqual(
            expanded.find(s => s.scenarioName === 'Beta One')!.effectiveSteps.map(s => s.text),
            ['shared feature setup', 'rule beta setup', 'beta action 1']
        );
        assert.deepStrictEqual(
            expanded.find(s => s.scenarioName === 'Gamma One')!.effectiveSteps.map(s => s.text),
            ['shared feature setup', 'gamma action 1']
        );

        // 2. Cursor-to-scenario resolution must NOT cross Rule/Background boundaries!
        // Line indices (0-based): line 17 is `  Rule: Rule Beta`, line 19 is `      Given rule beta setup`, line 21 is `    Scenario: Beta One`
        assert.strictEqual(await resolveEditorScenarioLine(featureText, 3), undefined, 'Cursor in Feature Background must not target a scenario');
        assert.strictEqual(await resolveEditorScenarioLine(featureText, 17), undefined, 'Cursor on Rule Beta header must not target Rule Alpha scenario');
        assert.strictEqual(await resolveEditorScenarioLine(featureText, 19), undefined, 'Cursor in Rule Beta Background must not target Rule Alpha scenario');
        assert.strictEqual(await resolveEditorScenarioLine(featureText, 22), 22, 'Cursor inside Beta One resolves to Beta One (line 22)');

        // 3. WorkspaceGraph effective step sequence + ImpactAnalyzer scope isolation + inherited tag cleanup
        const cache = new SymbolCache();
        const graph = new WorkspaceGraph(cache);
        const impact = new ImpactAnalyzer(graph);
        try {
            await cache.ensureInitialized();
            await graph.initialize();

            const allScenarios = graph.currentGeneration.getAllNodes().filter(n => n.type === 'Scenario');
            assert.strictEqual(allScenarios.length, 4);

            const betaNode = allScenarios.find(n => (n as any).name === 'Beta One')!;
            const gammaNode = allScenarios.find(n => (n as any).name === 'Gamma One')!;

            const betaEff = graph.currentGeneration.getEffectiveScenarioSteps(betaNode.id);
            assert.deepStrictEqual(
                betaEff.map(e => `${e.origin}:${e.inherited ? 'inh' : 'own'}:${e.step.text}`),
                [
                    'feature_background:inh:shared feature setup',
                    'rule_background:inh:rule beta setup',
                    'scenario:own:beta action 1'
                ]
            );

            const gammaEff = graph.currentGeneration.getEffectiveScenarioSteps(gammaNode.id);
            assert.deepStrictEqual(
                gammaEff.map(e => `${e.origin}:${e.inherited ? 'inh' : 'own'}:${e.step.text}`),
                [
                    'feature_background:inh:shared feature setup',
                    'scenario:own:gamma action 1'
                ]
            );

            // ImpactAnalyzer: Feature Background affects all 4 scenarios; Rule Alpha Background affects ONLY Alpha's 2 scenarios
            const allDefs = graph.currentGeneration.getAllStepDefNodes();
            const featBgDef = allDefs.find(d => d.pattern === 'shared feature setup')!;
            const alphaBgDef = allDefs.find(d => d.pattern === 'rule alpha setup')!;
            const betaBgDef = allDefs.find(d => d.pattern === 'rule beta setup')!;

            assert.strictEqual(impact.calculateImpact(featBgDef.id).affectedScenarios, 4);
            assert.strictEqual(impact.calculateImpact(alphaBgDef.id).affectedScenarios, 2);
            assert.strictEqual(impact.calculateImpact(betaBgDef.id).affectedScenarios, 1);

            // Deleting the feature must clean ALL inherited Feature and Rule tag targets (no stale TagNode targets)
            assert.strictEqual(graph.currentGeneration.getImpactedScenarios('@feat_tag').length, 4);
            assert.strictEqual(graph.currentGeneration.getImpactedScenarios('@rule_a_tag').length, 2);
            await (graph as any).removeFileAsync(featureUri.toString());
            assert.strictEqual(graph.currentGeneration.getImpactedScenarios('@feat_tag').length, 0);
            assert.strictEqual(graph.currentGeneration.getImpactedScenarios('@rule_a_tag').length, 0);
            assert.strictEqual(graph.currentGeneration.getImpactedScenarios('@rule_b_tag').length, 0);
        } finally {
            graph.dispose();
            cache.dispose();
        }
    });

    test('Scenario Outline inside Rule: inherits Feature & Rule Backgrounds verbatim while interpolating authored steps and propagating tags/ruleName in TestController', async () => {
        const featurePath = path.join(tmpDir, 'outline_in_rule.feature');
        const featureText = [
            '@checkout',
            'Feature: Tax Calculation',
            '  Background:',
            '    Given tax engine is initialized with <literal_not_interpolated>',
            '',
            '  @eu',
            '  Rule: European VAT',
            '    Background:',
            '      Given EU VAT rates are loaded',
            '',
            '    @vat',
            '    Scenario Outline: Calculate VAT for <country>',
            '      When I compute VAT for "<country>" on <net> EUR',
            '      Then the VAT amount is <vat> EUR',
            '',
            '      @standard',
            '      Examples: Standard rates',
            '        | country | net | vat |',
            '        | ES      | 100 | 21  |',
            '        | DE      | 100 | 19  |'
        ].join('\n');
        fs.writeFileSync(featurePath, featureText, 'utf8');

        const { document: ast, errors } = await parseGherkin(featureText);
        assert.strictEqual(errors.length, 0);

        // Row 1 is 1-based line 19 -> 0-based line 18
        const rowExp = expandOutlineRowEffectiveSteps(ast, 18);
        assert.ok(rowExp);
        assert.strictEqual(rowExp!.ruleName, 'European VAT');
        assert.strictEqual(rowExp!.renderedScenarioName, 'Calculate VAT for ES');
        assert.deepStrictEqual(rowExp!.effectiveTags, ['@checkout', '@eu', '@vat', '@standard']);
        assert.deepStrictEqual(
            rowExp!.effectiveSteps.map(s => `${s.origin}:${s.inherited ? 'inh' : 'own'}:${s.text}`),
            [
                'feature_background:inh:tax engine is initialized with <literal_not_interpolated>',
                'rule_background:inh:EU VAT rates are loaded',
                'scenario:own:I compute VAT for "ES" on 100 EUR',
                'scenario:own:the VAT amount is 21 EUR'
            ]
        );

        // Hover preview renders Feature BG -> Rule BG -> interpolated authored steps cleanly
        const preview = buildScenarioOutlineRowPreview(ast, 18);
        assert.ok(preview);
        assert.strictEqual(preview!.title, 'Scenario Outline Preview — Row 1');
        assert.ok(preview!.rendered.includes('# Rule: European VAT'));
        assert.ok(preview!.rendered.includes('# Inherited from Feature Background'));
        assert.ok(preview!.rendered.includes('# Inherited from Rule Background (European VAT)'));
        assert.ok(preview!.rendered.includes('I compute VAT for "ES" on 100 EUR'));

        // Native TestController builds Feature -> Rule -> Scenario Outline -> Examples -> Example with ruleName & inherited tags
        const mockSubscriptions: vscode.Disposable[] = [];
        const mockContext = {
            subscriptions: mockSubscriptions,
            extensionPath: tmpDir
        } as unknown as vscode.ExtensionContext;
        const stubConfigService = {
            getConfiguration: () => DEFAULT_CONFIG
        } as any;
        const controller = new GherkinTestController(mockContext, stubConfigService, `gherkin-cor004-${Date.now()}`);
        try {
            const uri = vscode.Uri.file(featurePath);
            const fileItem = (controller as any).getOrCreateFile(uri);
            await (controller as any).parseTestsInDocumentContent(fileItem, {
                uri,
                version: 1,
                getText: () => featureText
            });

            const leaves: vscode.TestItem[] = (controller as any).collectExecutableLeafItems([fileItem]);
            assert.strictEqual(leaves.length, 2);
            const desc = (controller as any).describeExecutableItem(leaves[0]);
            assert.strictEqual(desc.ruleName, 'European VAT');
            assert.strictEqual(desc.isOutlineExample, true);
            assert.deepStrictEqual(desc.tags, ['@checkout', '@eu', '@vat', '@standard']);
        } finally {
            controller.dispose();
            for (const sub of mockSubscriptions) {
                try {
                    sub.dispose();
                } catch {
                    // ignore already disposed
                }
            }
        }
    });

    test('Empty Background & failure paths: empty Feature/Rule Backgrounds produce zero inherited steps and malformed ASTs leave consistent state', async () => {
        const emptyBgFeature = [
            'Feature: Empty Backgrounds',
            '  Background: Nothing here yet',
            '',
            '  Rule: Rule with empty background',
            '    Background:',
            '',
            '    Scenario Outline: Clean scenario <x>',
            '      Given step <x>',
            '      Examples:',
            '        | x |',
            '        | 1 |'
        ].join('\n');

        const { document: ast, errors } = await parseGherkin(emptyBgFeature);
        assert.strictEqual(errors.length, 0);

        const expanded = expandFeatureScenarios(ast);
        assert.strictEqual(expanded.length, 1);
        assert.strictEqual(expanded[0].hasEmptyFeatureBackground, true);
        assert.strictEqual(expanded[0].hasEmptyRuleBackground, true);
        assert.strictEqual(expanded[0].featureBackgroundSteps.length, 0);
        assert.strictEqual(expanded[0].ruleBackgroundSteps.length, 0);
        assert.strictEqual(expanded[0].effectiveSteps.length, 1);
        assert.strictEqual(expanded[0].effectiveSteps[0].inherited, false);
        assert.strictEqual(expanded[0].effectiveSteps[0].origin, 'scenario');

        // Row preview for empty Background must NOT render empty Background comment headers
        const preview = buildScenarioOutlineRowPreview(ast, 10);
        assert.ok(preview);
        assert.ok(!preview!.rendered.includes('# Inherited from Feature Background'));
        assert.ok(!preview!.rendered.includes('# Inherited from Rule Background'));

        // Failure paths: null/malformed AST and invalid graph IDs never throw or corrupt state
        assert.deepStrictEqual(expandFeatureScenarios(null), []);
        assert.deepStrictEqual(expandFeatureScenarios({ feature: { children: [null, { rule: {} }] } }), []);
        assert.strictEqual(expandOutlineRowEffectiveSteps(null, 0), null);
        assert.strictEqual(expandOutlineRowEffectiveSteps(ast, 0), null);

        const cache = new SymbolCache();
        const graph = new WorkspaceGraph(cache);
        try {
            assert.deepStrictEqual(graph.currentGeneration.getEffectiveScenarioSteps('non-existent-id'), []);
        } finally {
            graph.dispose();
            cache.dispose();
        }
    });

    test('Execution Inspector propagates Feature/Rule Background step origin distinctly from authored Scenario steps', () => {
        const store = new ExecutionResultStore();
        const normalizer = new BehaveEventNormalizer('run-bg-1', tmpDir);

        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'run-bg-1',
                name: 'Rule Background Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'ws-1',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });

            const featurePath = path.join(tmpDir, 'rule_bg.feature');
            const descriptor = {
                id: 'sc-1',
                testItemId: 'sc-1',
                featureId: 'feat-1',
                featureName: 'Order Processing',
                featureUri: vscode.Uri.file(featurePath).toString(),
                ruleName: 'Promotional pricing',
                scenarioId: 'sc-1',
                scenarioName: 'Apply discount',
                isOutlineExample: false,
                line: 14
            };

            const rawEvents = [
                { event: 'feature', data: { name: 'Order Processing', filename: featurePath, line: 2 } },
                { event: 'scenario', data: { name: 'Apply discount', filename: featurePath, line: 14 } },
                { event: 'step_start', data: { keyword: 'Given', name: 'tenant is active', line: 4, origin: 'feature_background', is_background: true } },
                { event: 'step', data: { keyword: 'Given', name: 'tenant is active', line: 4, status: 'passed', duration: 0.01, origin: 'feature_background', is_background: true } },
                { event: 'step_start', data: { keyword: 'Given', name: 'summer campaign exists', line: 11, origin: 'rule_background', is_background: true } },
                { event: 'step', data: { keyword: 'Given', name: 'summer campaign exists', line: 11, status: 'passed', duration: 0.02, origin: 'rule_background', is_background: true } },
                { event: 'step_start', data: { keyword: 'When', name: 'I apply campaign', line: 15, origin: 'scenario', is_background: false } },
                { event: 'step', data: { keyword: 'When', name: 'I apply campaign', line: 15, status: 'passed', duration: 0.03, origin: 'scenario', is_background: false } },
                { event: 'scenario_result', data: { line: 14, status: 'passed' } }
            ];

            let ts = 1010;
            for (const raw of rawEvents) {
                const normalized = normalizer.normalize(raw, () => descriptor, ts);
                ts += 10;
                for (const ev of normalized) {
                    store.applyEvent(ev);
                }
            }

            const run = store.getRun('run-bg-1')!;
            assert.strictEqual(run.scenarios.length, 1);
            const sc = run.scenarios[0];
            assert.strictEqual(sc.ruleName, 'Promotional pricing');
            assert.deepStrictEqual(
                sc.steps.map(s => `${s.origin}:${s.isBackground ? 'bg' : 'own'}:${s.text}`),
                [
                    'feature_background:bg:tenant is active',
                    'rule_background:bg:summer campaign exists',
                    'scenario:own:I apply campaign'
                ]
            );
        } finally {
            store.dispose();
        }
    });
});
