import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { SymbolCache } from '../../cache';
import { WorkspaceGraph, StepDefNode } from '../../graph';
import { ImpactAnalyzer } from '../../impactAnalysis';
import { ImpactCodeLensProvider } from '../../impactCodeLens';
import { discoveryService } from '../../discovery';
import { featureDiscoveryService } from '../../featureDiscovery';
import { astRepository } from '../../ast';
import { ResourceIdentity } from '../../utils/resourceIdentity';

suite('COR-008: Impact Analysis Completeness Test Suite', () => {
    let tmpDir: string;
    const origGetStepFiles = discoveryService.getStepFiles.bind(discoveryService);
    const origGetFeatureFiles = featureDiscoveryService.getFeatureFiles.bind(featureDiscoveryService);

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-cor008-'));
        astRepository.clear();
    });

    teardown(() => {
        (discoveryService as any).getStepFiles = origGetStepFiles;
        (featureDiscoveryService as any).getFeatureFiles = origGetFeatureFiles;
        astRepository.clear();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    function findDefByPattern(graph: WorkspaceGraph, pattern: string): StepDefNode {
        const found = graph.currentGeneration.getAllStepDefNodes().find(d => d.pattern === pattern);
        assert.ok(found, `Expected StepDefNode with pattern "${pattern}"`);
        return found!;
    }

    test('Normal success case: Feature Background, Rule Background, Rules, and exact Outline rows are included and deduplicated', async () => {
        const stepsPath = path.join(tmpDir, 'steps_checkout.py');
        const featurePath = path.join(tmpDir, 'checkout.feature');

        fs.writeFileSync(
            stepsPath,
            [
                'from behave import given, when, then',
                '',
                '@given("the store is open")',
                'def step_store_open(context): pass',
                '',
                '@given("rule alpha is active")',
                'def step_rule_alpha(context): pass',
                '',
                '@when("user checks out as admin")',
                'def step_checkout_admin(context): pass',
                '',
                '@when("user checks out as guest")',
                'def step_checkout_guest(context): pass',
                '',
                '@then("receipt is shown")',
                'def step_receipt(context): pass'
            ].join('\n'),
            'utf8'
        );

        fs.writeFileSync(
            featurePath,
            [
                'Feature: Checkout',
                '  Background:',
                '    Given the store is open',
                '',
                '  Rule: Alpha',
                '    Background:',
                '      Given rule alpha is active',
                '',
                '    Scenario: Simple purchase',
                '      Given the store is open',
                '      Then receipt is shown',
                '',
                '    Scenario Outline: Role checkout',
                '      When user checks out as <role>',
                '      Then receipt is shown',
                '',
                '      Examples: Staff',
                '        | role  |',
                '        | admin |',
                '        | admin |',
                '',
                '      Examples: Guests',
                '        | role  |',
                '        | guest |',
                '',
                '  Rule: Beta',
                '    Scenario: Beta purchase',
                '      Then receipt is shown'
            ].join('\n'),
            'utf8'
        );

        const stepUri = vscode.Uri.file(stepsPath);
        const featureUri = vscode.Uri.file(featurePath);
        (discoveryService as any).getStepFiles = async () => [stepUri];
        (featureDiscoveryService as any).getFeatureFiles = async () => [featureUri];

        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);
        const analyzer = new ImpactAnalyzer(graph);
        try {
            await symbolCache.ensureInitialized();
            await graph.initialize();

            // Feature Background step affects all 3 scenarios (Simple + Role Outline (3 rows) + Beta) = 5 deduplicated executable cases
            // Even though Simple purchase also calls "the store is open" directly, it must be deduplicated!
            const storeDef = findDefByPattern(graph, 'the store is open');
            const storeImpact = analyzer.calculateImpact(storeDef.id);
            assert.strictEqual(storeImpact.affectedFeatures, 1);
            assert.strictEqual(storeImpact.affectedScenarios, 3);
            assert.strictEqual(storeImpact.affectedOutlineRows, 3);
            assert.strictEqual(storeImpact.affectedCases.length, 5);
            assert.strictEqual(storeImpact.isIncomplete, false);

            // Rule Alpha Background affects ONLY Alpha's 2 scenarios (Simple + 3 Outline rows = 4 cases), NOT Beta
            const alphaDef = findDefByPattern(graph, 'rule alpha is active');
            const alphaImpact = analyzer.calculateImpact(alphaDef.id);
            assert.strictEqual(alphaImpact.affectedScenarios, 2);
            assert.strictEqual(alphaImpact.affectedOutlineRows, 3);
            assert.strictEqual(alphaImpact.affectedCases.length, 4);

            // Outline-interpolated admin step affects ONLY the 2 admin rows (lines 19 and 20), NOT guest row (line 24)
            const adminDef = findDefByPattern(graph, 'user checks out as admin');
            const adminImpact = analyzer.calculateImpact(adminDef.id);
            assert.strictEqual(adminImpact.affectedScenarios, 1);
            assert.strictEqual(adminImpact.affectedOutlineRows, 2);
            assert.deepStrictEqual(
                adminImpact.affectedCases.map(c => c.line),
                [19, 20]
            );

            // Outline-interpolated guest step affects ONLY the 1 guest row (line 24)
            const guestDef = findDefByPattern(graph, 'user checks out as guest');
            const guestImpact = analyzer.calculateImpact(guestDef.id);
            assert.strictEqual(guestImpact.affectedScenarios, 1);
            assert.strictEqual(guestImpact.affectedOutlineRows, 1);
            assert.deepStrictEqual(
                guestImpact.affectedCases.map(c => c.line),
                [24]
            );
        } finally {
            graph.dispose();
            symbolCache.dispose();
        }
    });

    test('Shared definition across features: includes direct usages, transitive context.execute_steps() callers, and guards cycles', async () => {
        const stepsPath = path.join(tmpDir, 'steps_shared.py');
        const featAPath = path.join(tmpDir, 'feature_a.feature');
        const featBPath = path.join(tmpDir, 'feature_b.feature');
        const featCPath = path.join(tmpDir, 'feature_c.feature');

        fs.writeFileSync(
            stepsPath,
            [
                'from behave import given, when',
                '',
                '@given("base auth token exists")',
                'def step_base_auth(context):',
                '    pass',
                '',
                '@given("user is signed in via helper")',
                'def step_helper_signin(context):',
                '    context.execute_steps("Given base auth token exists")',
                '',
                '@when("cycle step A runs")',
                'def step_cycle_a(context):',
                '    context.execute_steps("When cycle step B runs")',
                '',
                '@when("cycle step B runs")',
                'def step_cycle_b(context):',
                '    context.execute_steps("When cycle step A runs")'
            ].join('\n'),
            'utf8'
        );

        fs.writeFileSync(
            featAPath,
            'Feature: Feature A\n  Scenario: Direct auth\n    Given base auth token exists\n',
            'utf8'
        );
        fs.writeFileSync(
            featBPath,
            [
                'Feature: Feature B',
                '  Rule: Protected',
                '    Background:',
                '      Given user is signed in via helper',
                '    Scenario: View dashboard',
                '      Given base auth token exists',
                '    Scenario: Edit profile',
                '      When cycle step A runs'
            ].join('\n'),
            'utf8'
        );
        fs.writeFileSync(
            featCPath,
            [
                'Feature: Feature C',
                '  Scenario Outline: API access',
                '    Given user is signed in via helper',
                '    Examples:',
                '      | scope |',
                '      | read  |',
                '      | write |'
            ].join('\n'),
            'utf8'
        );

        const stepUri = vscode.Uri.file(stepsPath);
        const featAUri = vscode.Uri.file(featAPath);
        const featBUri = vscode.Uri.file(featBPath);
        const featCUri = vscode.Uri.file(featCPath);
        (discoveryService as any).getStepFiles = async () => [stepUri];
        (featureDiscoveryService as any).getFeatureFiles = async () => [featAUri, featBUri, featCUri];

        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);
        const analyzer = new ImpactAnalyzer(graph);
        try {
            await symbolCache.ensureInitialized();
            await graph.initialize();

            // `base auth token exists` reaches:
            // - Feature A (Direct auth)
            // - Feature B (View dashboard + Edit profile via Rule Background -> helper)
            // - Feature C (API access Outline with 2 rows via helper)
            const baseDef = findDefByPattern(graph, 'base auth token exists');
            const impact = analyzer.calculateImpact(baseDef.id);
            assert.strictEqual(impact.affectedFeatures, 3, 'Must span all 3 features');
            assert.strictEqual(impact.affectedScenarios, 4, 'Must deduplicate View dashboard (direct + Background) and include all 4 scenarios');
            assert.strictEqual(impact.affectedOutlineRows, 2, 'Must include both rows of Feature C outline');
            assert.strictEqual(impact.affectedCases.length, 5, '3 regular scenarios + 2 outline rows = 5 deduplicated cases');
            assert.strictEqual(impact.sharedStepDefs.length, 1);
            assert.strictEqual(impact.sharedStepDefs[0].pattern, 'user is signed in via helper');
            assert.ok(impact.affectedCases.some(c => c.viaSharedStep && c.viaBackground));

            // Mutual recursion cycle terminates cleanly and finds Feature B's Edit profile
            const cycleADef = findDefByPattern(graph, 'cycle step A runs');
            const cycleImpact = analyzer.calculateImpact(cycleADef.id);
            assert.strictEqual(cycleImpact.affectedScenarios, 1);
            assert.strictEqual(cycleImpact.sharedStepDefs.length, 1);

            // Changed-file mapping deduplicates all cases across the entire shared step file
            const fileImpact = analyzer.calculateFileImpact([stepUri, featAUri]);
            assert.strictEqual(fileImpact.affectedFeatures, 3);
            assert.strictEqual(fileImpact.affectedScenarios, 4);
            assert.strictEqual(fileImpact.affectedCases.length, 5);
        } finally {
            graph.dispose();
            symbolCache.dispose();
        }
    });

    test('Deleted file: removing a feature drops ghost scenarios and changed-file mapping labels missing files cleanly', async () => {
        const stepsPath = path.join(tmpDir, 'steps_del.py');
        const feat1Path = path.join(tmpDir, 'keep.feature');
        const feat2Path = path.join(tmpDir, 'remove_me.feature');

        fs.writeFileSync(stepsPath, '@given("shared step")\ndef step_shared(context): pass\n', 'utf8');
        fs.writeFileSync(feat1Path, 'Feature: Keep\n  Scenario: Kept\n    Given shared step\n', 'utf8');
        fs.writeFileSync(feat2Path, 'Feature: Remove\n  Scenario: Gone\n    Given shared step\n', 'utf8');

        const stepUri = vscode.Uri.file(stepsPath);
        const feat1Uri = vscode.Uri.file(feat1Path);
        const feat2Uri = vscode.Uri.file(feat2Path);
        (discoveryService as any).getStepFiles = async () => [stepUri];
        (featureDiscoveryService as any).getFeatureFiles = async () => [feat1Uri, feat2Uri];

        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);
        const analyzer = new ImpactAnalyzer(graph);
        try {
            await symbolCache.ensureInitialized();
            await graph.initialize();

            const def = findDefByPattern(graph, 'shared step');
            assert.strictEqual(analyzer.calculateImpact(def.id).affectedScenarios, 2);

            // Delete feat2 from graph -> cached impact invalidates and drops feat2 cleanly
            fs.unlinkSync(feat2Path);
            await graph.removeSubtrees([feat2Uri]);

            const afterDelete = analyzer.calculateImpact(def.id);
            assert.strictEqual(afterDelete.affectedFeatures, 1);
            assert.strictEqual(afterDelete.affectedScenarios, 1);
            assert.ok(ResourceIdentity.areEqual(afterDelete.scenarios[0].uri, feat1Uri));

            // Changed-file impact on deleted URI does not crash and explicitly flags missing_or_deleted_file
            const deletedFileImpact = analyzer.calculateFileImpact(feat2Uri);
            assert.strictEqual(deletedFileImpact.affectedScenarios, 0);
            assert.strictEqual(deletedFileImpact.isIncomplete, true);
            assert.ok(deletedFileImpact.unsupportedDependencies.some(d => d.kind === 'missing_or_deleted_file'));
        } finally {
            graph.dispose();
            symbolCache.dispose();
        }
    });

    test('Ambiguous match: flags ambiguous impact across analyzer, affectedCases, and ImpactCodeLensProvider', async () => {
        const stepsPath = path.join(tmpDir, 'steps_ambiguous.py');
        const featurePath = path.join(tmpDir, 'ambiguous.feature');

        const pyContent = [
            'from behave import given',
            '',
            '@given("user {name} opens portal")',
            'def step_generic(context, name): pass',
            '',
            '@given("user admin opens portal")',
            'def step_specific(context): pass'
        ].join('\n');
        fs.writeFileSync(stepsPath, pyContent, 'utf8');
        fs.writeFileSync(
            featurePath,
            'Feature: Portal\n  Scenario: Admin login\n    Given user admin opens portal\n',
            'utf8'
        );

        const stepUri = vscode.Uri.file(stepsPath);
        const featureUri = vscode.Uri.file(featurePath);
        (discoveryService as any).getStepFiles = async () => [stepUri];
        (featureDiscoveryService as any).getFeatureFiles = async () => [featureUri];

        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);
        const analyzer = new ImpactAnalyzer(graph);
        const provider = new ImpactCodeLensProvider(graph);
        try {
            await symbolCache.ensureInitialized();
            await graph.initialize();

            const specificDef = findDefByPattern(graph, 'user admin opens portal');
            const report = analyzer.calculateImpact(specificDef.id);
            assert.strictEqual(report.isAmbiguous, true);
            assert.strictEqual(report.affectedScenarios, 1);
            assert.strictEqual(report.affectedCases[0].isAmbiguous, true);
            assert.ok(report.unsupportedDependencies.some(d => d.kind === 'ambiguous_match'));

            const doc = await vscode.workspace.openTextDocument(stepUri);
            const lenses = provider.provideCodeLenses(doc, new vscode.CancellationTokenSource().token);
            const specificLens = lenses.find(l => l.range.start.line === 5);
            assert.ok(specificLens);
            const resolved = provider.resolveCodeLens(specificLens!, new vscode.CancellationTokenSource().token);
            assert.ok(resolved?.command?.title.startsWith('Impact: Ambiguous (1 Scenario)'));
        } finally {
            graph.dispose();
            symbolCache.dispose();
        }
    });

    test('Failure and unsupported paths: dynamic decorators, environment.py, top-level execute_steps, and parse errors are labeled explicitly without claiming Unused', async () => {
        const stepsPath = path.join(tmpDir, 'steps_unsupported.py');
        const envPath = path.join(tmpDir, 'environment.py');
        const brokenFeaturePath = path.join(tmpDir, 'broken.feature');

        const pyContent = [
            'from behave import given',
            '',
            'DYNAMIC_EXPR = "something"',
            '@given(DYNAMIC_EXPR)',
            'def step_dyn(context): pass',
            '',
            '@given("known step")',
            'def step_known(context): pass',
            '',
            'def helper_outside_decorator(context):',
            '    context.execute_steps("Given known step")'
        ].join('\n');
        fs.writeFileSync(stepsPath, pyContent, 'utf8');
        fs.writeFileSync(envPath, 'def before_all(context): pass\n', 'utf8');
        fs.writeFileSync(brokenFeaturePath, 'Feature Broken without colon\n  Scenario: S\n    Given x\n', 'utf8');

        const stepUri = vscode.Uri.file(stepsPath);
        const envUri = vscode.Uri.file(envPath);
        const brokenUri = vscode.Uri.file(brokenFeaturePath);
        (discoveryService as any).getStepFiles = async () => [stepUri];
        (featureDiscoveryService as any).getFeatureFiles = async () => [brokenUri];

        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);
        const analyzer = new ImpactAnalyzer(graph);
        const provider = new ImpactCodeLensProvider(graph);
        try {
            await symbolCache.ensureInitialized();
            await graph.initialize();

            // 1. Dynamic decorator: CodeLens must show Uncertain (not Unused!)
            const dynDef = findDefByPattern(graph, 'DYNAMIC_EXPR');
            const dynReport = analyzer.calculateImpact(dynDef.id);
            assert.strictEqual(dynReport.affectedScenarios, 0);
            assert.strictEqual(dynReport.isIncomplete, true);
            assert.ok(dynReport.unsupportedDependencies.some(d => d.kind === 'unsupported_step_definition'));

            const doc = await vscode.workspace.openTextDocument(stepUri);
            const lenses = provider.provideCodeLenses(doc, new vscode.CancellationTokenSource().token);
            const dynLens = lenses.find(l => l.range.start.line === 3);
            assert.ok(dynLens);
            const resolvedDyn = provider.resolveCodeLens(dynLens!, new vscode.CancellationTokenSource().token);
            assert.strictEqual(resolvedDyn?.command?.title, 'Impact: Uncertain (Unsupported Matcher)');

            // 2. Top-level execute_steps outside decorator labels untracked_python_caller
            const knownDef = findDefByPattern(graph, 'known step');
            const knownReport = analyzer.calculateImpact(knownDef.id);
            assert.strictEqual(knownReport.isIncomplete, true);
            assert.ok(knownReport.unsupportedDependencies.some(d => d.kind === 'untracked_python_caller'));

            // 3. environment.py hooks & broken .feature parse errors are labeled explicitly in calculateFileImpact
            const mixedReport = analyzer.calculateFileImpact([envUri, brokenUri]);
            assert.strictEqual(mixedReport.isIncomplete, true);
            assert.ok(mixedReport.unsupportedDependencies.some(d => d.kind === 'environment_hooks'));
            assert.ok(mixedReport.unsupportedDependencies.some(d => d.kind === 'parse_error'));
        } finally {
            graph.dispose();
            symbolCache.dispose();
        }
    });
});
