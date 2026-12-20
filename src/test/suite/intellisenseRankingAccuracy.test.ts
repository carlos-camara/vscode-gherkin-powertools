import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
    GherkinCompletionProvider,
    CompletionContextCache,
    buildStepCompletionRegex,
    buildParseSnippetAndLabel
} from '../../completion';
import {
    CompletionRankingService,
    TextMatchQuality,
    SemanticMatchQuality
} from '../../completionRanking';
import { explainCompletionRanking } from '../../completionDiagnostics';
import { SymbolCache, FeatureCache, StepDefinition } from '../../cache';
import { EnvironmentIndexService } from '../../environmentIndex';
import { WorkspaceGraph } from '../../graph';

function createMockDoc(uri: vscode.Uri, text: string, version = 1): vscode.TextDocument {
    const lines = text.split('\n');
    return {
        uri,
        fileName: uri.fsPath,
        languageId: 'feature',
        version,
        isClosed: false,
        lineCount: lines.length,
        getText: () => text,
        lineAt: (lineOrPos: number | vscode.Position) => {
            const idx = typeof lineOrPos === 'number' ? lineOrPos : lineOrPos.line;
            const lineText = lines[idx] ?? '';
            return {
                lineNumber: idx,
                text: lineText,
                range: new vscode.Range(idx, 0, idx, lineText.length),
                isEmptyOrWhitespace: lineText.trim().length === 0
            };
        }
    } as unknown as vscode.TextDocument;
}

function asItems(result: vscode.CompletionItem[] | vscode.CompletionList | undefined): vscode.CompletionItem[] {
    if (!result) {
        return [];
    }
    return Array.isArray(result) ? result : result.items;
}

suite('IntelliSense Ranking & Completion Accuracy Test Suite', () => {
    let tmpDir: string;
    const activeToken = { isCancellationRequested: false } as vscode.CancellationToken;
    const invokeCtx = { triggerKind: vscode.CompletionTriggerKind.Invoke } as vscode.CompletionContext;

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-intel-'));
    });

    teardown(() => {
        sinon.restore();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('Normal success case: exact literal, exact parameterized, literal prefix, parameterized prefix, partial, and unrelated rank deterministically with accurate snippets', async () => {
        const pyPath = path.join(tmpDir, 'steps', 'transfer_steps.py');
        fs.mkdirSync(path.dirname(pyPath), { recursive: true });
        fs.writeFileSync(pyPath, [
            'from behave import given',
            '',
            '@given("user alice transfers 50 EUR")',
            'def step_exact_literal(context): pass',
            '',
            '@given("user {name} transfers {amount:d} EUR")',
            'def step_exact_param(context, name, amount): pass',
            '',
            '@given("user alice transfers 50 EUR today")',
            'def step_literal_prefix(context): pass',
            '',
            '@given("user {name} transfers funds to savings")',
            'def step_param_prefix(context, name): pass',
            '',
            '@given("audit user alice transfers 50 EUR log")',
            'def step_partial(context): pass',
            '',
            '@given("system boots cleanly")',
            'def step_unrelated(context): pass',
            '',
            `@given('user\\'s bill is $10 for {{key}} {item}')`,
            'def step_escaped_dollar(context, item): pass'
        ].join('\n'), 'utf8');

        const pyUri = vscode.Uri.file(pyPath);
        const featureUri = vscode.Uri.file(path.join(tmpDir, 'features', 'transfer.feature'));

        const cache = new SymbolCache();
        cache.state = 'ready';
        (cache as any).initPromise = Promise.resolve();
        await cache.updateFile(pyUri);

        const graph = new WorkspaceGraph(cache);
        const ranking = new CompletionRankingService(graph);
        const ctxCache = new CompletionContextCache();
        const provider = new GherkinCompletionProvider(cache, ranking, ctxCache);

        const doc = createMockDoc(
            featureUri,
            'Feature: Transfers\n  Scenario: Send\n    Given user alice transfers 50 EUR'
        );
        const pos = new vscode.Position(2, 37);
        const result = await provider.provideCompletionItems(doc, pos, activeToken, invokeCtx);
        const items = asItems(result);
        const labels = items.map(i => String(i.label));

        const idxExactLiteral = labels.indexOf('user alice transfers 50 EUR');
        const idxExactParam = labels.indexOf('user <name> transfers <amount> EUR');
        const idxLiteralPrefix = labels.indexOf('user alice transfers 50 EUR today');
        const idxParamPrefix = labels.indexOf('user <name> transfers funds to savings');
        const idxPartial = labels.indexOf('audit user alice transfers 50 EUR log');
        const idxUnrelated = labels.indexOf('system boots cleanly');

        assert.ok(idxExactLiteral !== -1 && idxExactParam !== -1 && idxLiteralPrefix !== -1 && idxParamPrefix !== -1 && idxPartial !== -1 && idxUnrelated !== -1);
        assert.ok(idxExactLiteral < idxExactParam, 'Exact literal must rank ahead of exact parameterized match');
        assert.ok(idxExactParam < idxLiteralPrefix, 'Exact parameterized match must rank ahead of longer literal prefix');
        assert.ok(idxLiteralPrefix < idxParamPrefix, 'Literal prefix must rank ahead of parameterized prefix');
        assert.ok(idxParamPrefix < idxPartial, 'Parameterized prefix must rank ahead of partial substring');
        assert.ok(idxPartial < idxUnrelated, 'Partial match must rank ahead of unrelated step');

        // Verify escaped apostrophe, literal $10, escaped {{key}} braces, and placeholder insertion
        const specialItem = items.find(i => String(i.label) === `user's bill is $10 for {key} <item>`);
        assert.ok(specialItem, 'Non-raw escaped string with $10 and {{key}} must produce clean readable label');
        assert.ok(specialItem!.insertText instanceof vscode.SnippetString);
        assert.strictEqual(
            (specialItem!.insertText as vscode.SnippetString).value,
            `user's bill is \\$10 for {key\\} \${1:<item>}`
        );

        // Verify DocString and comment suppression
        const docStringDoc = createMockDoc(
            featureUri,
            'Feature: Docs\n  Scenario: S\n    Given a payload\n      """\n      Given user alice\n      """\n    # Given <col'
        );
        const insideDocString = await provider.provideCompletionItems(docStringDoc, new vscode.Position(4, 22), activeToken, invokeCtx);
        assert.strictEqual(insideDocString, undefined, 'Step completions must not trigger inside DocStrings');

        const insideComment = await provider.provideCompletionItems(docStringDoc, new vscode.Position(6, 16), activeToken, invokeCtx);
        assert.strictEqual(insideComment, undefined, 'Completions must not trigger on comment lines');

        ctxCache.dispose();
        graph.dispose();
        cache.dispose();
    });

    test('Duplicate definitions sharing def step_impl in the same file are preserved and grouped deterministically', async () => {
        const pyPathA = path.join(tmpDir, 'steps', 'a_steps.py');
        const pyPathB = path.join(tmpDir, 'steps', 'b_steps.py');
        fs.mkdirSync(path.dirname(pyPathA), { recursive: true });
        fs.writeFileSync(pyPathA, [
            'from behave import given',
            '',
            '@given("duplicate step")',
            'def step_impl(context):',
            '    pass',
            '',
            '@given("duplicate step")',
            'def step_impl(context):',
            '    pass'
        ].join('\n'), 'utf8');
        fs.writeFileSync(pyPathB, [
            'from behave import step',
            '',
            '@step("duplicate step")',
            'def step_impl(context):',
            '    pass'
        ].join('\n'), 'utf8');

        const cache = new SymbolCache();
        cache.state = 'ready';
        (cache as any).initPromise = Promise.resolve();
        await cache.updateFile(vscode.Uri.file(pyPathB));
        await cache.updateFile(vscode.Uri.file(pyPathA));

        const graph = new WorkspaceGraph(cache);
        const ranking = new CompletionRankingService(graph);
        const ctxCache = new CompletionContextCache();
        const provider = new GherkinCompletionProvider(cache, ranking, ctxCache);

        const doc = createMockDoc(
            vscode.Uri.file(path.join(tmpDir, 'features', 'dup.feature')),
            'Feature: Dup\n  Scenario: S\n    Given dup'
        );
        const items = asItems(await provider.provideCompletionItems(doc, new vscode.Position(2, 13), activeToken, invokeCtx));
        const dupItems = items.filter(i => String(i.label) === 'duplicate step');
        assert.strictEqual(dupItems.length, 1, 'Duplicate definitions must be grouped into one completion item');

        const item = dupItems[0];
        assert.strictEqual(item.detail, '(behave) @given/@step (3 matching definitions)');
        const md = (item.documentation as vscode.MarkdownString).value;
        assert.ok(md.includes('Ambiguous Definitions (3)'), 'All 3 occurrences (including same-file step_impl duplicates) must be listed');
        assert.ok(md.indexOf('a_steps.py') < md.indexOf('b_steps.py'), 'Grouped ambiguity entries must be deterministically ordered by URI/line');

        ctxCache.dispose();
        graph.dispose();
        cache.dispose();
    });

    test('Multi-root isolation: zero cross-root leakage across steps, tags, environment.py fixtures, and completion diagnostics', async () => {
        const rootA = path.join(tmpDir, 'rootA');
        const rootB = path.join(tmpDir, 'rootB');
        fs.mkdirSync(path.join(rootA, 'features', 'steps'), { recursive: true });
        fs.mkdirSync(path.join(rootB, 'features', 'steps'), { recursive: true });

        const pyA = vscode.Uri.file(path.join(rootA, 'features', 'steps', 'a.py'));
        const pyB = vscode.Uri.file(path.join(rootB, 'features', 'steps', 'b.py'));
        const featA = vscode.Uri.file(path.join(rootA, 'features', 'a.feature'));
        const featB = vscode.Uri.file(path.join(rootB, 'features', 'b.feature'));
        const envA = vscode.Uri.file(path.join(rootA, 'features', 'environment.py'));
        const envB = vscode.Uri.file(path.join(rootB, 'features', 'environment.py'));

        fs.writeFileSync(pyA.fsPath, 'from behave import given\n@given("alpha root step")\ndef step_a(context): pass\n', 'utf8');
        fs.writeFileSync(pyB.fsPath, 'from behave import given\n@given("beta root step")\ndef step_b(context): pass\n', 'utf8');
        fs.writeFileSync(featA.fsPath, '@alpha_tag\nFeature: A\n  Scenario: S\n    Given alpha\n', 'utf8');
        fs.writeFileSync(featB.fsPath, '@beta_tag\nFeature: B\n  Scenario: S\n    Given beta\n', 'utf8');

        const folderA: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootA), name: 'rootA', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootB), name: 'rootB', index: 1 };
        sinon.stub(vscode.workspace, 'workspaceFolders').value([folderA, folderB]);
        sinon.stub(vscode.workspace, 'getWorkspaceFolder').callsFake((uri: vscode.Uri) => {
            const p = uri.fsPath.toLowerCase();
            if (p.startsWith(rootA.toLowerCase())) return folderA;
            if (p.startsWith(rootB.toLowerCase())) return folderB;
            return undefined;
        });

        const symbolCache = new SymbolCache();
        symbolCache.state = 'ready';
        (symbolCache as any).initPromise = Promise.resolve();
        await symbolCache.updateFile(pyA);
        await symbolCache.updateFile(pyB);

        const featureCache = new FeatureCache();
        featureCache.state = 'ready';
        (featureCache as any).initPromise = Promise.resolve();
        await featureCache.updateFile(featA);
        await featureCache.updateFile(featB);

        const envIndex = new EnvironmentIndexService();
        (envIndex as any).initialized = true;
        envIndex.updateFromText(envA, '@fixture\ndef alpha_fixture(context): yield\n');
        envIndex.updateFromText(envB, '@fixture\ndef beta_fixture(context): yield\n');

        const graph = new WorkspaceGraph(symbolCache);
        const ranking = new CompletionRankingService(graph);
        const ctxCache = new CompletionContextCache();
        const provider = new GherkinCompletionProvider(symbolCache, ranking, ctxCache, featureCache, envIndex);

        // 1. Step completions in rootA must never leak rootB steps
        const stepDocA = createMockDoc(featA, 'Feature: A\n  Scenario: S\n    Given ');
        const stepItemsA = asItems(await provider.provideCompletionItems(stepDocA, new vscode.Position(2, 10), activeToken, invokeCtx));
        const stepLabelsA = stepItemsA.map(i => String(i.label));
        assert.ok(stepLabelsA.includes('alpha root step'), 'Root A step must be present');
        assert.ok(!stepLabelsA.includes('beta root step'), 'Root B step must never leak into Root A completions');

        // 2. Tag and environment.py completions in rootA must never leak rootB tags or fixtures
        const tagDocA = createMockDoc(featA, '@\nFeature: A\n');
        const tagItemsA = asItems(await provider.provideCompletionItems(tagDocA, new vscode.Position(0, 1), activeToken, invokeCtx));
        const tagLabelsA = tagItemsA.map(i => String(i.label));
        assert.ok(tagLabelsA.includes('@alpha_tag'), 'Root A workspace tag must be present');
        assert.ok(tagLabelsA.includes('@fixture.alpha_fixture'), 'Root A fixture must be present');
        assert.ok(!tagLabelsA.includes('@beta_tag'), 'Root B tag must never leak into Root A');
        assert.ok(!tagLabelsA.includes('@fixture.beta_fixture'), 'Root B fixture must never leak into Root A');

        // 3. explainCompletionRanking in rootA must also stay strictly scoped to rootA
        sinon.stub(vscode.window, 'activeTextEditor').value({
            document: stepDocA,
            selection: new vscode.Selection(2, 10, 2, 10)
        });
        let diagnosticLabels: string[] = [];
        sinon.stub(vscode.window, 'showQuickPick').callsFake(async (qpItems: any) => {
            diagnosticLabels = (qpItems as any[]).map(x => x.label);
            return undefined;
        });
        await explainCompletionRanking(symbolCache, ranking, ctxCache);
        assert.ok(diagnosticLabels.includes('alpha root step'));
        assert.ok(!diagnosticLabels.includes('beta root step'), 'Completion ranking diagnostics must not leak cross-root definitions');

        envIndex.dispose();
        ctxCache.dispose();
        graph.dispose();
        featureCache.dispose();
        symbolCache.dispose();
    });

    test('Multilingual dialects preserve multi-word, tab-separated, and elided keyword insertion ranges', async () => {
        const pyPath = path.join(tmpDir, 'steps', 'i18n_steps.py');
        fs.mkdirSync(path.dirname(pyPath), { recursive: true });
        fs.writeFileSync(pyPath, [
            'from behave import given, when',
            '@given("el usuario accede al portal")',
            'def step_es(context): pass',
            '@given("der Benutzer öffnet das Portal")',
            'def step_de(context): pass',
            '@when("l\'utilisateur valide le panier")',
            'def step_fr(context): pass'
        ].join('\n'), 'utf8');

        const cache = new SymbolCache();
        cache.state = 'ready';
        (cache as any).initPromise = Promise.resolve();
        await cache.updateFile(vscode.Uri.file(pyPath));

        const graph = new WorkspaceGraph(cache);
        const ranking = new CompletionRankingService(graph);
        const ctxCache = new CompletionContextCache();
        const provider = new GherkinCompletionProvider(cache, ranking, ctxCache);

        // Spanish keyword with extra spaces
        const esDoc = createMockDoc(
            vscode.Uri.file(path.join(tmpDir, 'features', 'es.feature')),
            '# language: es\nCaracterística: Portal\n  Escenario: Acceso\n    Dado   el usu'
        );
        const esItems = asItems(await provider.provideCompletionItems(esDoc, new vscode.Position(3, 17), activeToken, invokeCtx));
        const esMatch = esItems.find(i => String(i.label) === 'el usuario accede al portal');
        assert.ok(esMatch, 'Spanish Dado with extra spaces must match');
        assert.deepStrictEqual(esMatch!.range, new vscode.Range(3, 11, 3, 17), 'Replace range must start after extra spaces following Dado');

        // German multi-word keyword with tab separator
        const deDoc = createMockDoc(
            vscode.Uri.file(path.join(tmpDir, 'features', 'de.feature')),
            '# language: de\nFunktionalität: Portal\n  Szenario: Start\n    Gegeben sei\tder Ben'
        );
        const deItems = asItems(await provider.provideCompletionItems(deDoc, new vscode.Position(3, 23), activeToken, invokeCtx));
        const deMatch = deItems.find(i => String(i.label) === 'der Benutzer öffnet das Portal');
        assert.ok(deMatch, 'German tab-separated Gegeben sei must match');
        assert.deepStrictEqual(deMatch!.range, new vscode.Range(3, 16, 3, 23), 'Replace range must preserve tab after Gegeben sei');

        // French multi-word keyword with extra spaces + elided apostrophe keyword
        const frDoc = createMockDoc(
            vscode.Uri.file(path.join(tmpDir, 'features', 'fr.feature')),
            "# language: fr\nFonctionnalité: Panier\n  Scénario: Valider\n    Étant donné que   el usu\n    Lorsqu'l'util"
        );
        const frMultiItems = asItems(await provider.provideCompletionItems(frDoc, new vscode.Position(3, 28), activeToken, invokeCtx));
        const frMultiMatch = frMultiItems.find(i => String(i.label) === 'el usuario accede al portal');
        assert.ok(frMultiMatch, 'French multi-word Étant donné que must match');
        assert.deepStrictEqual(frMultiMatch!.range, new vscode.Range(3, 22, 3, 28), 'Replace range must start after extra spaces following Étant donné que');

        const frItems = asItems(await provider.provideCompletionItems(frDoc, new vscode.Position(4, 17), activeToken, invokeCtx));
        const frMatch = frItems.find(i => String(i.label) === "l'utilisateur valide le panier");
        assert.ok(frMatch, "French elided Lorsqu' must match");
        assert.deepStrictEqual(frMatch!.range, new vscode.Range(4, 11, 4, 17), "Replace range must start immediately after Lorsqu'");

        assert.ok(buildStepCompletionRegex(require('../../dialect').dialectService.getDialectByLanguageCode('en')).test('  Given   hello'));
        const built = buildParseSnippetAndLabel('pay $10 for {{raw}} {item:w}');
        assert.strictEqual(built.label, 'pay $10 for {raw} <item>');

        ctxCache.dispose();
        graph.dispose();
        cache.dispose();
    });

    test('Custom matchers and unsupported definitions rank below valid matchers and preserve literal text safely', async () => {
        const pyPath = path.join(tmpDir, 'steps', 'custom_steps.py');
        fs.mkdirSync(path.dirname(pyPath), { recursive: true });
        fs.writeFileSync(pyPath, [
            'from behave import given, use_step_matcher',
            '',
            '@given("account balance is {amount:d}")',
            'def step_parse(context, amount): pass',
            '',
            'use_step_matcher("my_custom_matcher")',
            '@given("account balance is $amount")',
            'def step_custom(context): pass',
            '',
            '@given(DYNAMIC_STEP_CONST)',
            'def step_dynamic(context): pass'
        ].join('\n'), 'utf8');

        const cache = new SymbolCache();
        cache.state = 'ready';
        (cache as any).initPromise = Promise.resolve();
        await cache.updateFile(vscode.Uri.file(pyPath));

        const graph = new WorkspaceGraph(cache);
        const ranking = new CompletionRankingService(graph);
        const ctxCache = new CompletionContextCache();
        const provider = new GherkinCompletionProvider(cache, ranking, ctxCache);

        const doc = createMockDoc(
            vscode.Uri.file(path.join(tmpDir, 'features', 'custom.feature')),
            'Feature: Custom\n  Scenario: S\n    Given account balance'
        );
        const items = asItems(await provider.provideCompletionItems(doc, new vscode.Position(2, 25), activeToken, invokeCtx));

        const parseItem = items.find(i => String(i.label) === 'account balance is <amount>');
        const customItem = items.find(i => String(i.label) === 'account balance is $amount');
        const dynamicItem = items.find(i => String(i.label) === 'DYNAMIC_STEP_CONST');

        assert.ok(parseItem && customItem && dynamicItem);
        assert.ok((parseItem!.sortText ?? '') < (customItem!.sortText ?? ''), 'Valid parse matcher must outrank custom matcher');
        assert.strictEqual(customItem!.insertText, 'account balance is $amount', 'Custom matcher must insert plain literal text without snippet mangling');
        assert.ok(customItem!.detail?.includes('[custom: my_custom_matcher]'));
        assert.ok(dynamicItem!.detail?.includes('[unsupported]'));

        const allDefs = await cache.getAllStepDefinitions('given');
        const customDef = allDefs.find(d => d.matcherType === 'custom')!;
        const customScore = ranking.scoreItem(customDef, {
            semanticType: 'given',
            typedText: 'account balance',
            currentTags: [],
            currentFeatureStepTexts: []
        });
        assert.strictEqual(customScore.semanticMatch, SemanticMatchQuality.EXACT);
        assert.strictEqual(customScore.textMatch, TextMatchQuality.EXACT_PREFIX);
        assert.strictEqual(customScore.matcherQuality, 0, 'Custom matcher must receive lowest matcherQuality (0)');

        ctxCache.dispose();
        graph.dispose();
        cache.dispose();
    });

    test('Index building, cache errors, and cancellation degrade cleanly with isIncomplete and no inconsistent state', async () => {
        const featureUri = vscode.Uri.file(path.join(tmpDir, 'features', 'idx.feature'));
        const doc = createMockDoc(featureUri, '@local_tag\nFeature: Index\n  Scenario: S\n    Given step ');

        const cache = new SymbolCache();
        const graph = new WorkspaceGraph(cache);
        const ranking = new CompletionRankingService(graph);
        const ctxCache = new CompletionContextCache();

        const def: StepDefinition = {
            id: 'idx:given:parse:step ready:s.py:fn',
            type: 'given',
            rawPattern: 'step ready',
            matcherType: 'parse',
            evaluable: true,
            decoratorRange: new vscode.Range(0, 0, 0, 20),
            uri: vscode.Uri.file(path.join(tmpDir, 'steps', 's.py'))
        };

        // 1. Index still building (`state === 'initializing'`) returns CompletionList with isIncomplete = true
        cache.state = 'initializing';
        const getAllStub = sinon.stub(cache, 'getAllStepDefinitions').resolves([def]);
        const provider = new GherkinCompletionProvider(cache, ranking, ctxCache);

        const buildingRes = await provider.provideCompletionItems(doc, new vscode.Position(3, 15), activeToken, invokeCtx);
        assert.ok(buildingRes instanceof vscode.CompletionList, 'Indexing state must return CompletionList');
        assert.strictEqual((buildingRes as vscode.CompletionList).isIncomplete, true);
        assert.strictEqual((buildingRes as vscode.CompletionList).items.length, 1);

        // 2. Failure path: getAllStepDefinitions throws -> returns empty incomplete CompletionList without throwing
        getAllStub.rejects(new Error('disk read failure'));
        const failedRes = await provider.provideCompletionItems(doc, new vscode.Position(3, 15), activeToken, invokeCtx);
        assert.ok(failedRes instanceof vscode.CompletionList);
        assert.strictEqual((failedRes as vscode.CompletionList).isIncomplete, true);
        assert.strictEqual((failedRes as vscode.CompletionList).items.length, 0);

        // 3. Recovery after failure: once index is ready, completions work cleanly
        cache.state = 'ready';
        getAllStub.resolves([def]);
        const recoveredRes = await provider.provideCompletionItems(doc, new vscode.Position(3, 15), activeToken, invokeCtx);
        assert.ok(Array.isArray(recoveredRes), 'Ready state returns standard completion array');
        assert.strictEqual((recoveredRes as vscode.CompletionItem[]).length, 1);

        // 4. Tag completion resilience when FeatureCache and EnvironmentIndex throw -> preserves local document tags as incomplete list
        const failingFeatureCache = {
            state: 'failed',
            getAllTagCounts: async () => { throw new Error('cache error'); }
        } as unknown as FeatureCache;
        const failingEnvIndex = {
            getAllSymbols: async () => { throw new Error('env error'); }
        } as unknown as EnvironmentIndexService;
        const resilientProvider = new GherkinCompletionProvider(cache, ranking, ctxCache, failingFeatureCache, failingEnvIndex);
        const tagDoc = createMockDoc(featureUri, '@local_tag\nFeature: Index\n  @\n  Scenario: S\n');
        const tagRes = await resilientProvider.provideCompletionItems(tagDoc, new vscode.Position(2, 3), activeToken, invokeCtx);
        assert.ok(tagRes instanceof vscode.CompletionList);
        assert.strictEqual((tagRes as vscode.CompletionList).isIncomplete, true);
        assert.ok((tagRes as vscode.CompletionList).items.some(i => String(i.label) === '@local_tag'));

        // 5. Cancellation returns undefined cleanly
        const cancelledToken = { isCancellationRequested: true } as vscode.CancellationToken;
        const cancelledRes = await provider.provideCompletionItems(doc, new vscode.Position(3, 15), cancelledToken, invokeCtx);
        assert.strictEqual(cancelledRes, undefined);

        ctxCache.dispose();
        graph.dispose();
        cache.dispose();
    });
});
