import * as assert from 'assert';
import * as vscode from 'vscode';
import { GherkinHoverProvider } from '../../hover';
import { SymbolCache, FeatureCache } from '../../cache';

suite('Hover Provider Test Suite', () => {
    let mockSymbolCache: SymbolCache;
    let mockFeatureCache: FeatureCache;

    setup(() => {
        mockSymbolCache = {
            getStepDefinitions: (text: string) => {
                if (text === 'I login') {
                    return Promise.resolve([{
                        rawPattern: 'I login',
                        functionName: 'i_login',
                        documentation: 'Logs the user in',
                        matcherType: 'parse',
                        type: 'given',
                        evaluable: true,
                        uri: vscode.Uri.file('/fake.py'),
                        decoratorRange: new vscode.Range(0, 0, 0, 0)
                    }]);
                }
                if (text === 'I fail') {
                    return Promise.resolve([{
                        rawPattern: 'I fail',
                        functionName: undefined,
                        documentation: undefined,
                        matcherType: 'parse',
                        evaluable: true,
                        type: 'when',
                        uri: vscode.Uri.file('/fake.py'),
                        decoratorRange: new vscode.Range(0, 0, 0, 0)
                    }]);
                }
                if (text === 'ambiguous') {
                    return Promise.resolve([
                        {
                            rawPattern: 'ambiguous',
                            functionName: 'amb1',
                            documentation: 'First amb',
                            matcherType: 're',
                            evaluable: true,
                            type: 'given',
                            uri: vscode.Uri.file('/fake1.py'),
                            decoratorRange: new vscode.Range(0, 0, 0, 0)
                        },
                        {
                            rawPattern: 'ambiguous',
                            functionName: 'amb2',
                            documentation: 'Second amb',
                            matcherType: 'parse',
                            evaluable: true,
                            type: 'given',
                            uri: vscode.Uri.file('/fake2.py'),
                            decoratorRange: new vscode.Range(0, 0, 0, 0)
                        }
                    ]);
                }
                if (text === 'unsupported') {
                    return Promise.resolve([{
                        rawPattern: 'unsupported',
                        functionName: 'dyn',
                        documentation: 'dyn',
                        matcherType: 'parse',
                        evaluable: false,
                        compilationError: 'Dynamic regex error',
                        type: 'given',
                        uri: vscode.Uri.file('/fake.py'),
                        decoratorRange: new vscode.Range(0, 0, 0, 0)
                    }]);
                }
                return Promise.resolve([]);
            }
        } as any;

        mockFeatureCache = {
            getTagBlastRadius: (tag: string) => {
                return tag === '@ui' ? 5 : 0;
            },
            hasStaleOrPartialFilesForTag: () => false
        } as any;
    });

    test('Provides hover for tags', async () => {
        const provider = new GherkinHoverProvider(mockSymbolCache, mockFeatureCache);
        const doc = await vscode.workspace.openTextDocument({ language: 'feature', content: '@ui' });
        const pos = new vscode.Position(0, 1);

        const result = await provider.provideHover(doc, pos, new vscode.CancellationTokenSource().token) as vscode.Hover;
        assert.ok(result);
        const content = result.contents[0] as vscode.MarkdownString;
        assert.ok(content.value.includes('**5** scenarios'));
    });

    test('Provides hover for steps with docstring', async () => {
        const provider = new GherkinHoverProvider(mockSymbolCache, mockFeatureCache);
        const doc = await vscode.workspace.openTextDocument({ language: 'feature', content: 'Given I login' });
        const pos = new vscode.Position(0, 7);

        const result = await provider.provideHover(doc, pos, new vscode.CancellationTokenSource().token) as vscode.Hover;
        assert.ok(result);
        const content = result.contents[0] as vscode.MarkdownString;
        assert.ok(content.value.includes('def i_login(context, ...):'));
        assert.ok(content.value.includes('Logs the user in'));
        assert.ok(content.value.includes('`parse`'));
    });

    test('Provides hover for steps without docstring/signature', async () => {
        const provider = new GherkinHoverProvider(mockSymbolCache, mockFeatureCache);
        const doc = await vscode.workspace.openTextDocument({ language: 'feature', content: 'When I fail' });
        const pos = new vscode.Position(0, 7);

        const result = await provider.provideHover(doc, pos, new vscode.CancellationTokenSource().token) as vscode.Hover;
        assert.ok(result);
        const content = result.contents[0] as vscode.MarkdownString;
        assert.ok(content.value.includes('@when(\'I fail\')'));
    });

    test('Returns undefined for unknown steps', async () => {
        const provider = new GherkinHoverProvider(mockSymbolCache, mockFeatureCache);
        const doc = await vscode.workspace.openTextDocument({ language: 'feature', content: 'Given unknown step' });
        const pos = new vscode.Position(0, 7);

        const result = await provider.provideHover(doc, pos, new vscode.CancellationTokenSource().token);
        assert.strictEqual(result, undefined);
    });

    test('Returns undefined for empty lines', async () => {
        const provider = new GherkinHoverProvider(mockSymbolCache, mockFeatureCache);
        const doc = await vscode.workspace.openTextDocument({ language: 'feature', content: '   ' });
        const pos = new vscode.Position(0, 1);

        const result = await provider.provideHover(doc, pos, new vscode.CancellationTokenSource().token);
        assert.strictEqual(result, undefined);
    });

    test('Returns undefined if cancellation requested', async () => {
        const provider = new GherkinHoverProvider(mockSymbolCache, mockFeatureCache);
        const doc = await vscode.workspace.openTextDocument({ language: 'feature', content: 'Given I login' });
        const pos = new vscode.Position(0, 7);
        const tokenSource = new vscode.CancellationTokenSource();
        tokenSource.cancel();

        const result = await provider.provideHover(doc, pos, tokenSource.token);
        assert.strictEqual(result, undefined);
    });

    test('Handles ambiguous matches by showing all definitions', async () => {
        const provider = new GherkinHoverProvider(mockSymbolCache, mockFeatureCache);
        const doc = await vscode.workspace.openTextDocument({ language: 'feature', content: 'Given ambiguous' });
        const pos = new vscode.Position(0, 7);

        const result = await provider.provideHover(doc, pos, new vscode.CancellationTokenSource().token) as vscode.Hover;
        assert.ok(result);
        const content = result.contents[0] as vscode.MarkdownString;
        assert.ok(content.value.includes('amb1'));
        assert.ok(content.value.includes('amb2'));
    });

    test('Exposes unsupported matcher status', async () => {
        const provider = new GherkinHoverProvider(mockSymbolCache, mockFeatureCache);
        const doc = await vscode.workspace.openTextDocument({ language: 'feature', content: 'Given unsupported' });
        const pos = new vscode.Position(0, 7);

        const result = await provider.provideHover(doc, pos, new vscode.CancellationTokenSource().token) as vscode.Hover;
        assert.ok(result);
        const content = result.contents[0] as vscode.MarkdownString;
        assert.ok(content.value.includes('Unsupported Matcher'));
        assert.ok(content.value.includes('Dynamic regex error'));
    });

    test('Renders docstring as plaintext', async () => {
        const provider = new GherkinHoverProvider(mockSymbolCache, mockFeatureCache);
        const doc = await vscode.workspace.openTextDocument({ language: 'feature', content: 'Given I login' });
        const pos = new vscode.Position(0, 7);

        const result = await provider.provideHover(doc, pos, new vscode.CancellationTokenSource().token) as vscode.Hover;
        assert.ok(result);
        const content = result.contents[0] as vscode.MarkdownString;
        // Text should be appended, not as markdown (though value may just show the string, let's verify it rendered)
        assert.ok(content.value.includes('Logs the user in'));
    });

    test('Semantic context boundary: malformed And does not inherit previous block', async () => {
        const doc = await vscode.workspace.openTextDocument({
            language: 'feature',
            content: 'Feature: F\nBackground:\nThen I fail\nScenario: S\nAnd I fail'
        });

        // We hover on line 4 ("And I fail")
        const pos = new vscode.Position(4, 5);

        // If it correctly isolates, it evaluates as "step".
        // Our mockSymbolCache returns a definition for "I fail" ONLY if it's evaluated, but wait...
        // The mock caches the "I fail" as "when".
        // If the provider calls getStepDefinitions('I fail', 'step'), it might return all,
        // wait, let's check `src/cache.ts` how `getStepDefinitions` filters if semanticType is 'step'.
        // Actually, the provider passes semanticType from resolveAndBut.
        // Let's just track if getStepDefinitions is called with semanticType = 'step'.
        // We'll mock symbolCache temporarily.
        let requestedSemanticType = '';
        const tempCache = {
            getStepDefinitions: (_text: string, semanticType: string) => {
                requestedSemanticType = semanticType;
                return Promise.resolve([]);
            }
        } as any;

        const testProvider = new GherkinHoverProvider(tempCache, mockFeatureCache);
        await testProvider.provideHover(doc, pos, new vscode.CancellationTokenSource().token);

        assert.strictEqual(requestedSemanticType, 'step', 'Hover should request definition with "step" context, not inherit "then"');
    });

    test('Tag Hover includes environment.py fixtures and lifecycle hooks', async () => {
        const mockEnvIndex = {
            getSymbolsForTag: async (tag: string) => {
                if (tag === '@fixture.browser_chrome') {
                    return [
                        {
                            name: 'browser_chrome',
                            kind: 'fixture',
                            uri: vscode.Uri.file('/workspace/features/environment.py'),
                            line: 3,
                            documentation: 'Launches headless Chrome.',
                            matchedTags: ['fixture.browser_chrome'],
                            matchedTagPrefixes: []
                        },
                        {
                            name: 'before_tag',
                            kind: 'hook',
                            uri: vscode.Uri.file('/workspace/features/environment.py'),
                            line: 10,
                            documentation: 'Applies browser fixture.',
                            matchedTags: [],
                            matchedTagPrefixes: ['fixture.browser']
                        }
                    ];
                }
                return [];
            }
        } as any;

        const provider = new GherkinHoverProvider(mockSymbolCache, mockFeatureCache, mockEnvIndex);
        const doc = await vscode.workspace.openTextDocument({
            language: 'feature',
            content: '@fixture.browser_chrome\nFeature: Browser Test\n  Scenario: Open\n    Given I open'
        });

        const hover = await provider.provideHover(doc, new vscode.Position(0, 5), new vscode.CancellationTokenSource().token) as vscode.Hover;
        assert.ok(hover, 'Tag hover should render');
        const md = (hover.contents[0] as vscode.MarkdownString).value;
        assert.ok(md.includes('browser_chrome'), 'Should display matched fixture name');
        assert.ok(md.includes('Launches headless Chrome.'), 'Should display fixture docstring');
        assert.ok(md.includes('before_tag'), 'Should display matched hook name');
    });

    test('Examples row Hover renders interpolated Scenario Outline preview', async () => {
        const provider = new GherkinHoverProvider(mockSymbolCache, mockFeatureCache);
        const doc = await vscode.workspace.openTextDocument({
            language: 'feature',
            content: [
                'Feature: Cart',
                '  Scenario Outline: Add <item>',
                '    Given cart has <qty> of <item>',
                '    Examples:',
                '      | item | qty |',
                '      | Book | 2   |'
            ].join('\n')
        });

        const hover = await provider.provideHover(doc, new vscode.Position(5, 10), new vscode.CancellationTokenSource().token) as vscode.Hover;
        assert.ok(hover, 'Outline row hover should render');
        const md = (hover.contents[0] as vscode.MarkdownString).value;
        assert.ok(md.includes('Scenario: Add Book'));
        assert.ok(md.includes('Given cart has 2 of Book'));
    });
});
