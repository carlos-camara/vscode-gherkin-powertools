import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { GherkinHoverProvider } from '../../hover';
import { GherkinDefinitionProvider } from '../../definition';
import { GherkinReferenceProvider } from '../../references';
import { SymbolCache, FeatureCache } from '../../cache';
import { EnvironmentIndexService } from '../../environmentIndex';
import { WorkspaceGraph } from '../../graph';
import { formatDecoratorPreview } from '../../utils/providerStepResolution';

function createMockDoc(uri: vscode.Uri, text: string, languageId: string): vscode.TextDocument {
    const lines = text.split('\n');
    return {
        uri,
        fileName: uri.fsPath,
        languageId,
        version: 1,
        isClosed: false,
        lineCount: lines.length,
        getText: (range?: vscode.Range) => {
            if (!range) {
                return text;
            }
            if (range.start.line === range.end.line) {
                return (lines[range.start.line] ?? '').slice(range.start.character, range.end.character);
            }
            return text;
        },
        getWordRangeAtPosition: (pos: vscode.Position, regex?: RegExp) => {
            const line = lines[pos.line] ?? '';
            const re = regex ? new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : regex.flags + 'g') : /\S+/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(line)) !== null) {
                const start = m.index;
                const end = start + m[0].length;
                if (pos.character >= start && pos.character <= end) {
                    return new vscode.Range(pos.line, start, pos.line, end);
                }
            }
            return undefined;
        },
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

suite('Hover, Definition & Reference Providers Validation Test Suite', () => {
    let tmpDir: string;
    const activeToken = { isCancellationRequested: false } as vscode.CancellationToken;

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-navprov-'));
    });

    teardown(() => {
        sinon.restore();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('Normal success case: Hover, Definition, and References agree on exact ranges, raw prefixes, and environment.py fixtures', async () => {
        const stepsDir = path.join(tmpDir, 'features', 'steps');
        fs.mkdirSync(stepsDir, { recursive: true });
        const pyPath = path.join(stepsDir, 'auth_steps.py');
        const featPath = path.join(tmpDir, 'features', 'auth.feature');
        const envPath = path.join(tmpDir, 'features', 'environment.py');

        const pyText = [
            'from behave import given, use_step_matcher',
            'use_step_matcher("re")',
            '@given(r"user (\\w+) logs in")',
            'def step_login(context, user):',
            '    """Authenticates the user."""',
            '    pass'
        ].join('\n');
        const featText = [
            '@fixture.browser',
            'Feature: Auth',
            '  Scenario: Sign in',
            '    Given user alice logs in'
        ].join('\n');

        fs.writeFileSync(pyPath, pyText, 'utf8');
        fs.writeFileSync(featPath, featText, 'utf8');

        const pyUri = vscode.Uri.file(pyPath);
        const featUri = vscode.Uri.file(featPath);
        const envUri = vscode.Uri.file(envPath);

        const symbolCache = new SymbolCache();
        symbolCache.state = 'ready';
        (symbolCache as any).initPromise = Promise.resolve();
        await symbolCache.updateFile(pyUri);

        const featureCache = new FeatureCache();
        featureCache.state = 'ready';
        (featureCache as any).initPromise = Promise.resolve();
        await featureCache.updateFile(featUri);

        const envIndex = new EnvironmentIndexService();
        (envIndex as any).initialized = true;
        envIndex.updateFromText(envUri, '@fixture\ndef browser(context):\n    """Opens browser."""\n    yield\n');

        const graph = new WorkspaceGraph(symbolCache);
        (graph as any).isInitialized = true;
        await graph.applyFileRenames({
            oldRoots: [],
            newFeatureUris: [featUri],
            newStepUris: [pyUri],
            stepDefinitionsChanged: true
        });

        const hoverProvider = new GherkinHoverProvider(symbolCache, featureCache, envIndex);
        const defProvider = new GherkinDefinitionProvider(symbolCache, envIndex);
        const refProvider = new GherkinReferenceProvider(graph, symbolCache);

        const featDoc = createMockDoc(featUri, featText, 'feature');

        // 1. Step Hover returns exact stepRange and raw `r` prefix in preview
        const stepHover = await hoverProvider.provideHover(featDoc, new vscode.Position(3, 12), activeToken);
        assert.ok(stepHover, 'Step hover must be returned');
        assert.deepStrictEqual(stepHover!.range, new vscode.Range(3, 10, 3, 28), 'Hover range must cover exact step text');
        const stepMd = (stepHover!.contents[0] as vscode.MarkdownString).value;
        assert.ok(stepMd.includes(`@given(r"user (\\w+) logs in")`) || stepMd.includes(`@given(r'user (\\w+) logs in')`), 'Raw string prefix must be preserved in hover preview');
        assert.ok(stepMd.includes('Authenticates the user.'));

        // 2. Tag Hover & Definition return exact tagRange and environment.py fixture location
        const tagHover = await hoverProvider.provideHover(featDoc, new vscode.Position(0, 4), activeToken);
        assert.ok(tagHover);
        assert.deepStrictEqual(tagHover!.range, new vscode.Range(0, 0, 0, 16));
        assert.ok((tagHover!.contents[0] as vscode.MarkdownString).value.includes('browser'));

        const tagDefs = await defProvider.provideDefinition(featDoc, new vscode.Position(0, 4), activeToken) as vscode.Location[];
        assert.strictEqual(tagDefs.length, 1);
        assert.strictEqual(tagDefs[0].uri.fsPath.toLowerCase(), envUri.fsPath.toLowerCase());
        assert.strictEqual(tagDefs[0].range.start.line, 1);

        // 3. Step Definition and References agree on decorator range and usage
        const stepDefs = await defProvider.provideDefinition(featDoc, new vscode.Position(3, 12), activeToken) as vscode.Location[];
        assert.strictEqual(stepDefs.length, 1);
        assert.strictEqual(stepDefs[0].range.start.line, 2);

        const refs = await refProvider.provideReferences(featDoc, new vscode.Position(3, 12), { includeDeclaration: true }, activeToken);
        assert.ok(refs && refs.length === 2, 'Must include declaration + 1 feature usage');
        assert.strictEqual(refs![0].uri.fsPath.toLowerCase(), pyUri.fsPath.toLowerCase());
        assert.strictEqual(refs![1].uri.fsPath.toLowerCase(), featUri.fsPath.toLowerCase());

        envIndex.dispose();
        graph.dispose();
        featureCache.dispose();
        symbolCache.dispose();
    });

    test('Ambiguous match: Hover, Definition, and References honestly represent all candidates in deterministic order', async () => {
        const stepsDir = path.join(tmpDir, 'features', 'steps');
        fs.mkdirSync(stepsDir, { recursive: true });
        const pyAPath = path.join(stepsDir, 'a_steps.py');
        const pyBPath = path.join(stepsDir, 'b_steps.py');
        const featPath = path.join(tmpDir, 'features', 'amb.feature');

        fs.writeFileSync(pyAPath, 'from behave import given\n@given("shared step")\ndef step_a(context): pass\n', 'utf8');
        fs.writeFileSync(pyBPath, 'from behave import given\n@given("shared step")\ndef step_b(context): pass\n', 'utf8');
        const featText = 'Feature: Amb\n  Scenario: S\n    Given shared step\n';
        fs.writeFileSync(featPath, featText, 'utf8');

        const pyAUri = vscode.Uri.file(pyAPath);
        const pyBUri = vscode.Uri.file(pyBPath);
        const featUri = vscode.Uri.file(featPath);

        const symbolCache = new SymbolCache();
        symbolCache.state = 'ready';
        (symbolCache as any).initPromise = Promise.resolve();
        // Index B before A to verify deterministic output ordering
        await symbolCache.updateFile(pyBUri);
        await symbolCache.updateFile(pyAUri);

        const featureCache = new FeatureCache();
        const graph = new WorkspaceGraph(symbolCache);
        (graph as any).isInitialized = true;
        await graph.applyFileRenames({
            oldRoots: [],
            newFeatureUris: [featUri],
            newStepUris: [pyBUri, pyAUri],
            stepDefinitionsChanged: true
        });

        const hoverProvider = new GherkinHoverProvider(symbolCache, featureCache);
        const defProvider = new GherkinDefinitionProvider(symbolCache);
        const refProvider = new GherkinReferenceProvider(graph, symbolCache);
        const featDoc = createMockDoc(featUri, featText, 'feature');

        // Hover honestly discloses ambiguity and orders a_steps.py before b_steps.py
        const hover = await hoverProvider.provideHover(featDoc, new vscode.Position(2, 12), activeToken);
        assert.ok(hover);
        const md = (hover!.contents[0] as vscode.MarkdownString).value;
        assert.ok(md.includes('Ambiguous Step') && md.includes('**2** overlapping definitions'));
        assert.ok(md.indexOf('a_steps.py') < md.indexOf('b_steps.py'), 'Hover candidates must be deterministically ordered');

        // Definition returns both locations in deterministic order
        const defs = await defProvider.provideDefinition(featDoc, new vscode.Position(2, 12), activeToken) as vscode.Location[];
        assert.strictEqual(defs.length, 2);
        assert.ok(defs[0].uri.fsPath.endsWith('a_steps.py'));
        assert.ok(defs[1].uri.fsPath.endsWith('b_steps.py'));

        // References includes both declarations plus the feature usage
        const refs = await refProvider.provideReferences(featDoc, new vscode.Position(2, 12), { includeDeclaration: true }, activeToken);
        assert.ok(refs && refs.length === 3, `Expected 2 declarations + 1 usage, got ${refs?.length}`);
        assert.ok(refs![0].uri.fsPath.endsWith('a_steps.py'));
        assert.ok(refs![1].uri.fsPath.endsWith('b_steps.py'));
        assert.ok(refs![2].uri.fsPath.endsWith('amb.feature'));

        graph.dispose();
        featureCache.dispose();
        symbolCache.dispose();
    });

    test('Deleted definition leaves no ghost hover, definition, or reference results', async () => {
        const stepsDir = path.join(tmpDir, 'features', 'steps');
        fs.mkdirSync(stepsDir, { recursive: true });
        const pyPath = path.join(stepsDir, 'ephemeral_steps.py');
        const featPath = path.join(tmpDir, 'features', 'ephemeral.feature');

        fs.writeFileSync(pyPath, 'from behave import given\n@given("temporary step")\ndef step_temp(context): pass\n', 'utf8');
        const featText = 'Feature: Ephemeral\n  Scenario: S\n    Given temporary step\n';
        fs.writeFileSync(featPath, featText, 'utf8');

        const pyUri = vscode.Uri.file(pyPath);
        const featUri = vscode.Uri.file(featPath);

        const symbolCache = new SymbolCache();
        symbolCache.state = 'ready';
        (symbolCache as any).initPromise = Promise.resolve();
        await symbolCache.updateFile(pyUri);

        const featureCache = new FeatureCache();
        const graph = new WorkspaceGraph(symbolCache);
        (graph as any).isInitialized = true;
        await graph.applyFileRenames({
            oldRoots: [],
            newFeatureUris: [featUri],
            newStepUris: [pyUri],
            stepDefinitionsChanged: true
        });

        const hoverProvider = new GherkinHoverProvider(symbolCache, featureCache);
        const defProvider = new GherkinDefinitionProvider(symbolCache);
        const refProvider = new GherkinReferenceProvider(graph, symbolCache);
        const featDoc = createMockDoc(featUri, featText, 'feature');

        // Before deletion: all three resolve
        assert.ok(await hoverProvider.provideHover(featDoc, new vscode.Position(2, 12), activeToken));
        assert.strictEqual(((await defProvider.provideDefinition(featDoc, new vscode.Position(2, 12), activeToken)) as vscode.Location[]).length, 1);
        assert.strictEqual(((await refProvider.provideReferences(featDoc, new vscode.Position(2, 12), { includeDeclaration: true }, activeToken)) as vscode.Location[]).length, 2);

        // Delete the Python definition file and invalidate caches/graph
        fs.unlinkSync(pyPath);
        symbolCache.removeFile(pyUri);
        await graph.applyFileRenames({
            oldRoots: [pyUri],
            newFeatureUris: [],
            newStepUris: [],
            stepDefinitionsChanged: true
        });

        // After deletion: zero ghost hover, definition, or references
        assert.strictEqual(await hoverProvider.provideHover(featDoc, new vscode.Position(2, 12), activeToken), undefined);
        assert.strictEqual(await defProvider.provideDefinition(featDoc, new vscode.Position(2, 12), activeToken), null);
        assert.strictEqual(await refProvider.provideReferences(featDoc, new vscode.Position(2, 12), { includeDeclaration: true }, activeToken), null);

        graph.dispose();
        featureCache.dispose();
        symbolCache.dispose();
    });

    test('Multiline decorator and multiline pattern report full decorator ranges and truthful hover previews', async () => {
        const stepsDir = path.join(tmpDir, 'features', 'steps');
        fs.mkdirSync(stepsDir, { recursive: true });
        const pyPath = path.join(stepsDir, 'multiline_steps.py');
        const featPath = path.join(tmpDir, 'features', 'multiline.feature');

        const pyText = [
            'from behave import given',
            '',
            '@given(',
            '    # decorator comment',
            '    "user opens settings"',
            ')',
            'def step_settings(context):',
            '    """Opens settings panel."""',
            '    pass'
        ].join('\n');
        const featText = 'Feature: Multiline\n  Scenario: Settings\n    Given user opens settings\n';

        fs.writeFileSync(pyPath, pyText, 'utf8');
        fs.writeFileSync(featPath, featText, 'utf8');

        const pyUri = vscode.Uri.file(pyPath);
        const featUri = vscode.Uri.file(featPath);

        const symbolCache = new SymbolCache();
        symbolCache.state = 'ready';
        (symbolCache as any).initPromise = Promise.resolve();
        await symbolCache.updateFile(pyUri);

        const featureCache = new FeatureCache();
        const graph = new WorkspaceGraph(symbolCache);
        (graph as any).isInitialized = true;
        await graph.applyFileRenames({
            oldRoots: [],
            newFeatureUris: [featUri],
            newStepUris: [pyUri],
            stepDefinitionsChanged: true
        });

        const hoverProvider = new GherkinHoverProvider(symbolCache, featureCache);
        const defProvider = new GherkinDefinitionProvider(symbolCache);
        const refProvider = new GherkinReferenceProvider(graph, symbolCache);

        const featDoc = createMockDoc(featUri, featText, 'feature');
        const pyDoc = createMockDoc(pyUri, pyText, 'python');

        // Hover reports multiline span (lines 3-6)
        const hover = await hoverProvider.provideHover(featDoc, new vscode.Position(2, 12), activeToken);
        assert.ok(hover);
        const hoverMd = (hover!.contents[0] as vscode.MarkdownString).value;
        assert.ok(hoverMd.includes('(lines 3-6)'), `Expected multiline decorator span note, got: ${hoverMd}`);

        // Definition returns full lines 2..5 (0-based)
        const defs = await defProvider.provideDefinition(featDoc, new vscode.Position(2, 12), activeToken) as vscode.Location[];
        assert.strictEqual(defs.length, 1);
        assert.strictEqual(defs[0].range.start.line, 2);
        assert.strictEqual(defs[0].range.end.line, 5);

        // References invoked from middle line of multiline decorator (line 4) resolves both declaration and feature usage
        const refs = await refProvider.provideReferences(pyDoc, new vscode.Position(4, 10), { includeDeclaration: true }, activeToken);
        assert.ok(refs && refs.length === 2);
        assert.strictEqual(refs![0].range.start.line, 2);
        assert.strictEqual(refs![0].range.end.line, 5);
        assert.strictEqual(refs![1].uri.fsPath.toLowerCase(), featUri.fsPath.toLowerCase());

        // formatDecoratorPreview chooses safe triple quotes for multiline patterns containing """
        const triplePreview = formatDecoratorPreview({
            type: 'when',
            rawPattern: 'line 1\nwith """ inside',
            isRawString: true,
            functionName: 'step_multi'
        } as any);
        assert.ok(triplePreview.startsWith("@when(r'''line 1\nwith \"\"\" inside''')"));

        graph.dispose();
        featureCache.dispose();
        symbolCache.dispose();
    });

    test('DocString suppression, multi-root isolation, missing/failing index, and cancellation leave no inconsistent state', async () => {
        const rootA = path.join(tmpDir, 'rootA');
        const rootB = path.join(tmpDir, 'rootB');
        fs.mkdirSync(path.join(rootA, 'features', 'steps'), { recursive: true });
        fs.mkdirSync(path.join(rootB, 'features', 'steps'), { recursive: true });

        const pyA = vscode.Uri.file(path.join(rootA, 'features', 'steps', 'a.py'));
        const pyB = vscode.Uri.file(path.join(rootB, 'features', 'steps', 'b.py'));
        const featA = vscode.Uri.file(path.join(rootA, 'features', 'a.feature'));
        const featB = vscode.Uri.file(path.join(rootB, 'features', 'b.feature'));

        fs.writeFileSync(pyA.fsPath, 'from behave import given\n@given("alpha step")\ndef step_a(context): pass\n', 'utf8');
        fs.writeFileSync(pyB.fsPath, 'from behave import given\n@given(BETA_DYNAMIC)\ndef step_b(context): pass\n', 'utf8');
        const featAText = '@shared_tag\nFeature: A\n  Scenario: S\n    Given alpha step\n      """\n      @shared_tag\n      Given alpha step\n      """\n    Given unmatched step\n';
        const featBText = '@shared_tag\nFeature: B\n  Scenario: S1\n    Given x\n  Scenario: S2\n    Given y\n';
        fs.writeFileSync(featA.fsPath, featAText, 'utf8');
        fs.writeFileSync(featB.fsPath, featBText, 'utf8');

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

        const graph = new WorkspaceGraph(symbolCache);
        (graph as any).isInitialized = true;
        await graph.applyFileRenames({
            oldRoots: [],
            newFeatureUris: [featA, featB],
            newStepUris: [pyA, pyB],
            stepDefinitionsChanged: true
        });

        const hoverProvider = new GherkinHoverProvider(symbolCache, featureCache);
        const defProvider = new GherkinDefinitionProvider(symbolCache);
        const refProvider = new GherkinReferenceProvider(graph, symbolCache);
        const docA = createMockDoc(featA, featAText, 'feature');

        // 1. Multi-root tag hover counts ONLY rootA (1 scenario), not rootB (2 scenarios)
        const tagHoverA = await hoverProvider.provideHover(docA, new vscode.Position(0, 3), activeToken);
        assert.ok(tagHoverA);
        assert.ok((tagHoverA!.contents[0] as vscode.MarkdownString).value.includes('**1** scenarios'), 'Tag hover must be scoped to rootA only');

        // 2. Multi-root unsupported hover on unmatched step in rootA must NOT surface rootB's BETA_DYNAMIC
        const unmatchedHoverA = await hoverProvider.provideHover(docA, new vscode.Position(8, 12), activeToken);
        assert.strictEqual(unmatchedHoverA, undefined, 'Unsupported definitions from rootB must not leak into rootA hover');

        // 3. DocString suppression across all three providers (line 5 = @shared_tag, line 6 = Given alpha step inside """)
        assert.strictEqual(await hoverProvider.provideHover(docA, new vscode.Position(5, 10), activeToken), undefined);
        assert.strictEqual(await hoverProvider.provideHover(docA, new vscode.Position(6, 12), activeToken), undefined);
        assert.strictEqual(await defProvider.provideDefinition(docA, new vscode.Position(6, 12), activeToken), null);
        assert.strictEqual(await refProvider.provideReferences(docA, new vscode.Position(6, 12), { includeDeclaration: true }, activeToken), null);

        // 4. Cancellation returns undefined/null without invoking cache queries
        const cancelledToken = { isCancellationRequested: true } as vscode.CancellationToken;
        assert.strictEqual(await hoverProvider.provideHover(docA, new vscode.Position(0, 3), cancelledToken), undefined);
        assert.strictEqual(await defProvider.provideDefinition(docA, new vscode.Position(3, 12), cancelledToken), null);
        assert.strictEqual(await refProvider.provideReferences(docA, new vscode.Position(3, 12), { includeDeclaration: true }, cancelledToken), null);

        // 5. Missing/failing index degrades gracefully and recovers without leaving inconsistent state
        const failingCache = {
            getStepDefinitions: async () => { throw new Error('index unavailable'); },
            getAllStepDefinitions: async () => { throw new Error('index unavailable'); }
        } as unknown as SymbolCache;
        const failingFeatureCache = {
            getTagBlastRadius: async () => { throw new Error('feature cache failed'); },
            hasStaleOrPartialFilesForTag: async () => false
        } as unknown as FeatureCache;
        const lazyGraph = {
            isInitialized: false,
            initialize: sinon.stub().rejects(new Error('graph init failed')),
            currentGeneration: undefined
        } as unknown as WorkspaceGraph;

        const failHover = new GherkinHoverProvider(failingCache, failingFeatureCache);
        const failDef = new GherkinDefinitionProvider(failingCache);
        const failRef = new GherkinReferenceProvider(lazyGraph, failingCache);

        const degradedTagHover = await failHover.provideHover(docA, new vscode.Position(0, 3), activeToken);
        assert.ok(degradedTagHover && (degradedTagHover.contents[0] as vscode.MarkdownString).value.includes('Warning'));
        assert.strictEqual(await failHover.provideHover(docA, new vscode.Position(3, 12), activeToken), undefined);
        assert.strictEqual(await failDef.provideDefinition(docA, new vscode.Position(3, 12), activeToken), null);
        assert.strictEqual(await failRef.provideReferences(docA, new vscode.Position(3, 12), { includeDeclaration: true }, activeToken), null);

        // 6. Uninitialized WorkspaceGraph is initialized lazily with forwarded token by ReferenceProvider
        const uninitGraph = new WorkspaceGraph(symbolCache);
        const initStub = sinon.stub(uninitGraph, 'initialize').callsFake(async (tok?: vscode.CancellationToken) => {
            assert.strictEqual(tok, activeToken, 'ReferenceProvider must forward cancellation token to graph.initialize');
            (uninitGraph as any).isInitialized = true;
        });
        const lazyRefProvider = new GherkinReferenceProvider(uninitGraph, symbolCache);
        await lazyRefProvider.provideReferences(docA, new vscode.Position(3, 12), { includeDeclaration: true }, activeToken);
        assert.strictEqual(initStub.callCount, 1);

        uninitGraph.dispose();
        graph.dispose();
        featureCache.dispose();
        symbolCache.dispose();
    });
});
