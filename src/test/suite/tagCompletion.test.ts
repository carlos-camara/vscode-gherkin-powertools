import * as assert from 'assert';
import * as vscode from 'vscode';
import { GherkinCompletionProvider, CompletionContextCache } from '../../completion';
import { FeatureCache, SymbolCache } from '../../cache';
import { EnvironmentIndexService } from '../../environmentIndex';
import { CompletionRankingService } from '../../completionRanking';
import { WorkspaceGraph } from '../../graph';

function createMockDocument(content: string, uriStr = 'file:///workspace/features/tags.feature'): vscode.TextDocument {
    const lines = content.split(/\r?\n/);
    const uri = vscode.Uri.parse(uriStr);
    return {
        uri,
        version: 1,
        languageId: 'feature',
        lineCount: lines.length,
        getText: () => content,
        lineAt: (posOrLine: number | vscode.Position) => {
            const idx = typeof posOrLine === 'number' ? posOrLine : posOrLine.line;
            const text = lines[idx] || '';
            return {
                lineNumber: idx,
                text,
                range: new vscode.Range(idx, 0, idx, text.length),
                isEmptyOrWhitespace: text.trim().length === 0
            };
        }
    } as unknown as vscode.TextDocument;
}

function createProvider(
    tagCounts: Map<string, number>,
    envContent?: string
): { provider: GherkinCompletionProvider; envIndex: EnvironmentIndexService } {
    const symbolCache = new SymbolCache();
    const graph = new WorkspaceGraph(symbolCache);
    const rankingService = new CompletionRankingService(graph);
    const contextCache = new CompletionContextCache();

    const mockFeatureCache = {
        getAllTagCounts: async () => new Map(tagCounts)
    } as unknown as FeatureCache;

    const envIndex = new EnvironmentIndexService();
    (envIndex as any).initialized = true;
    if (envContent) {
        envIndex.updateFromText(vscode.Uri.parse('file:///workspace/features/environment.py'), envContent);
    }

    const provider = new GherkinCompletionProvider(
        symbolCache,
        rankingService,
        contextCache,
        mockFeatureCache,
        envIndex
    );
    return { provider, envIndex };
}

suite('Tag & Fixture Autocompletion Test Suite', () => {
    const token = { isCancellationRequested: false } as vscode.CancellationToken;
    const context = { triggerKind: vscode.CompletionTriggerKind.TriggerCharacter, triggerCharacter: '@' } as vscode.CompletionContext;

    test('suggests @fixture.*, environment.py hook tags, workspace tags by frequency, and local document tags', async () => {
        const envPy = [
            'from behave import fixture',
            '',
            '@fixture',
            'def browser_chrome(context):',
            '    """Starts a headless Chrome browser."""',
            '    yield',
            '',
            'def before_tag(context, tag):',
            '    """Handles database resets and fixtures."""',
            '    if tag == "db_reset":',
            '        pass',
            '    if tag.startswith("fixture."):',
            '        pass'
        ].join('\n');

        const counts = new Map<string, number>([
            ['@smoke', 3],
            ['@regression', 12],
            ['@fixture.browser_chrome', 4],
            ['@db_reset', 2]
        ]);
        const { provider, envIndex } = createProvider(counts, envPy);

        const doc = createMockDocument([
            '@local_only',
            'Feature: Checkout',
            '  @',
            '  Scenario: Pay'
        ].join('\n'));

        const items = (await provider.provideCompletionItems(doc, new vscode.Position(2, 3), token, context)) as vscode.CompletionItem[];
        assert.ok(Array.isArray(items) && items.length === 5, `Expected 5 tag suggestions, got ${items?.length}`);

        const byLabel = new Map(items.map(i => [String(i.label), i]));
        const fixtureItem = byLabel.get('@fixture.browser_chrome')!;
        const hookItem = byLabel.get('@db_reset')!;
        const regressionItem = byLabel.get('@regression')!;
        const smokeItem = byLabel.get('@smoke')!;
        const localItem = byLabel.get('@local_only')!;

        assert.ok(fixtureItem, 'Should suggest @fixture.browser_chrome');
        assert.strictEqual(fixtureItem.kind, vscode.CompletionItemKind.Function);
        assert.strictEqual(fixtureItem.insertText, '@fixture.browser_chrome');
        assert.ok(fixtureItem.detail?.includes('Behave @fixture'), 'Fixture detail should mention Behave @fixture');
        assert.ok(fixtureItem.detail?.includes('4 scenarios'), 'Fixture detail should include usage count');
        const fixtureDoc = (fixtureItem.documentation as vscode.MarkdownString).value;
        assert.ok(fixtureDoc.includes('Starts a headless Chrome browser.'), 'Fixture doc should include Python docstring');
        assert.ok(fixtureDoc.includes('before_tag'), 'Prefix-matching hook should be attached to fixture doc');

        assert.ok(hookItem, 'Should suggest @db_reset from before_tag');
        assert.strictEqual(hookItem.kind, vscode.CompletionItemKind.Event);
        assert.ok(hookItem.detail?.includes('before_tag'), 'Hook detail should mention before_tag');

        assert.ok(regressionItem && smokeItem, 'Should suggest workspace tags');
        assert.strictEqual(regressionItem.kind, vscode.CompletionItemKind.EnumMember);
        assert.ok(regressionItem.detail?.includes('12 scenarios'));
        assert.ok(smokeItem.detail?.includes('3 scenarios'));

        assert.ok(localItem, 'Should suggest local document tag not yet in FeatureCache');
        assert.strictEqual(localItem.detail, 'Document tag');

        // Verify deterministic tier & frequency ordering: fixture < hook < high-freq workspace < low-freq workspace < local
        assert.ok((fixtureItem.sortText || '') < (hookItem.sortText || ''), 'Fixture should sort before hook');
        assert.ok((hookItem.sortText || '') < (regressionItem.sortText || ''), 'Hook should sort before plain workspace tag');
        assert.ok((regressionItem.sortText || '') < (smokeItem.sortText || ''), 'Higher-frequency tag should sort before lower-frequency tag');
        assert.ok((smokeItem.sortText || '') < (localItem.sortText || ''), 'Workspace tag should sort before local-only tag');

        envIndex.dispose();
    });

    test('computes replace range starting at @ to prevent double @@ and excludes tags already on the same line', async () => {
        const counts = new Map<string, number>([
            ['@smoke', 5],
            ['@regression', 8],
            ['@wip', 1]
        ]);
        const { provider, envIndex } = createProvider(counts);

        const doc = createMockDocument('  @smoke @reg\nFeature: Demo\n');
        const pos = new vscode.Position(0, 13); // right after '@reg'
        const items = (await provider.provideCompletionItems(doc, pos, token, context)) as vscode.CompletionItem[];

        const labels = items.map(i => String(i.label));
        assert.ok(!labels.includes('@smoke'), 'Already-present @smoke on the same line must be excluded');
        assert.ok(labels.includes('@regression'), '@regression should be suggested');
        assert.ok(labels.includes('@wip'), '@wip should be suggested');

        const reg = items.find(i => i.label === '@regression')!;
        const range = reg.range as vscode.Range;
        assert.strictEqual(range.start.line, 0);
        assert.strictEqual(range.start.character, 9, 'Replace range must start at the @ character');
        assert.strictEqual(range.end.character, 13);
        assert.strictEqual(reg.insertText, '@regression');

        envIndex.dispose();
    });

    test('does not trigger tag completion inside steps, comments, tables, or DocStrings', async () => {
        const counts = new Map<string, number>([['@smoke', 5]]);
        const { provider, envIndex } = createProvider(counts);

        // 1. Inside a step (e.g. email address)
        const stepDoc = createMockDocument('Feature: Email\n  Scenario: Login\n    Given email is alice@');
        const stepRes = await provider.provideCompletionItems(stepDoc, new vscode.Position(2, 25), token, context);
        assert.ok(
            !Array.isArray(stepRes) || !stepRes.some(i => String(i.label) === '@smoke'),
            'Must not suggest @tags inside step prose'
        );

        // 2. Inside a comment
        const commentDoc = createMockDocument('# @sm\nFeature: C');
        const commentRes = await provider.provideCompletionItems(commentDoc, new vscode.Position(0, 5), token, context);
        assert.strictEqual(commentRes, undefined, 'Must not suggest @tags inside # comments');

        // 3. Inside a DataTable cell
        const tableDoc = createMockDocument('Feature: T\n  Scenario: S\n    Given users:\n      | alice@');
        const tableRes = await provider.provideCompletionItems(tableDoc, new vscode.Position(3, 14), token, context);
        assert.strictEqual(tableRes, undefined, 'Must not suggest @tags inside DataTable rows');

        // 4. Inside a """ DocString (e.g. Python @decorator snippet)
        const docStringDoc = createMockDocument([
            'Feature: Doc',
            '  Scenario: Code sample',
            '    Given Python code:',
            '      """python',
            '      @dec',
            '      """'
        ].join('\n'));
        const dsRes = await provider.provideCompletionItems(docStringDoc, new vscode.Position(4, 10), token, context);
        assert.strictEqual(dsRes, undefined, 'Must not suggest @tags inside """ DocStrings');

        // 5. Inside a ``` DocString
        const backtickDoc = createMockDocument([
            'Feature: Doc',
            '  Scenario: Code sample',
            '    Given code:',
            '      ```python',
            '      @dec',
            '      ```'
        ].join('\n'));
        const btRes = await provider.provideCompletionItems(backtickDoc, new vscode.Position(4, 10), token, context);
        assert.strictEqual(btRes, undefined, 'Must not suggest @tags inside ``` DocStrings');

        envIndex.dispose();
    });

    test('respects cancellation tokens cleanly', async () => {
        const counts = new Map<string, number>([['@smoke', 2]]);
        const { provider, envIndex } = createProvider(counts);
        const doc = createMockDocument('@\nFeature: Cancel');

        const cancelled = { isCancellationRequested: true } as vscode.CancellationToken;
        const res = await provider.provideCompletionItems(doc, new vscode.Position(0, 1), cancelled, context);
        assert.strictEqual(res, undefined);

        envIndex.dispose();
    });

    test('FeatureCache.getAllTagCounts returns only tags with positive counts', async () => {
        const cache = new FeatureCache();
        (cache as any).state = 'ready';
        const uri = vscode.Uri.parse('file:///workspace/features/sample.feature');
        const canonical = (cache as any).getCanonicalUri(uri);

        (cache as any).updateIncrementalTagCounts(
            canonical,
            new Map<string, number>([['@smoke', 2], ['@checkout', 1]]),
            'current'
        );

        const counts = await cache.getAllTagCounts();
        assert.strictEqual(counts.get('@smoke'), 2);
        assert.strictEqual(counts.get('@checkout'), 1);

        cache.removeFile(uri);
        const afterRemove = await cache.getAllTagCounts();
        assert.strictEqual(afterRemove.size, 0, 'Removed file tags with 0 count must be omitted');

        cache.dispose();
    });
});
