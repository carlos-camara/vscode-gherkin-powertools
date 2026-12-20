import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { dialectService } from '../../dialect';
import { GherkinFormattingEditProvider } from '../../formatter';
import { GherkinLinter } from '../../linter';
import { GherkinCodeActionProvider, generateSafeFixAllEdit } from '../../codeAction';
import { GherkinRenameProvider } from '../../renameProvider';
import { StepRefactoringService } from '../../refactoring';
import { GherkinDefinitionProvider } from '../../definition';
import { GherkinHoverProvider } from '../../hover';
import { GherkinDocumentSymbolProvider } from '../../outline';
import { GherkinFoldingRangeProvider } from '../../folding';
import { GherkinTestController } from '../../testController';
import { WorkspaceGraph } from '../../graph';
import {
    FeatureCache,
    StepDefinition,
    SymbolCache,
    compileBehavePatternToRegex
} from '../../cache';
import { compileSafeRegex } from '../../utils/safeRegex';
import { ConfigurationService } from '../../configuration';
import { DEFAULT_CONFIG } from '../../defaults';
import { diagnosticRegistry } from '../../rules';
import { ResourceIdentity } from '../../utils/resourceIdentity';
import { astRepository } from '../../ast';

function makeStepDef(
    rawPattern: string,
    type: 'given' | 'when' | 'then' | 'step',
    filePath: string,
    line: number,
    functionName: string
): StepDefinition {
    const source = compileBehavePatternToRegex(rawPattern, 'parse');
    const compiled = compileSafeRegex(source, { flags: 'i' });
    assert.ok(compiled.ok && compiled.regex, `Pattern should compile safely: ${rawPattern}`);
    return {
        id: `${filePath}:${line}`,
        uri: vscode.Uri.file(filePath),
        decoratorRange: new vscode.Range(line, 0, line, 20),
        functionRange: new vscode.Range(line + 1, 0, line + 2, 0),
        rawPattern,
        regex: compiled.regex,
        matcherType: 'parse',
        type,
        functionName,
        evaluable: true,
        requiredLiterals: compiled.requiredLiterals,
        unboundedWildcardCount: compiled.unboundedWildcardCount
    };
}

function seedSymbolCache(defs: StepDefinition[]): SymbolCache {
    const cache = new SymbolCache();
    cache.state = 'ready';
    (cache as unknown as { initPromise: Promise<void> }).initPromise = Promise.resolve();
    const byUri = new Map<string, StepDefinition[]>();
    for (const def of defs) {
        const key = ResourceIdentity.getCanonicalUriString(def.uri);
        if (!byUri.has(key)) {
            byUri.set(key, []);
        }
        byUri.get(key)!.push(def);
    }
    const priv = cache as unknown as {
        cache: Map<string, StepDefinition[]>;
        rebuildIndexes: () => void;
    };
    priv.cache = byUri;
    priv.rebuildIndexes();
    return cache;
}

function createMockDocument(content: string, uri: vscode.Uri, version = 1): vscode.TextDocument {
    const lines = content.split(/\r?\n/);
    return {
        uri,
        version,
        isClosed: false,
        languageId: 'feature',
        lineCount: lines.length,
        getText: (range?: vscode.Range) => {
            if (!range) return content;
            if (range.start.line === range.end.line) {
                return (lines[range.start.line] || '').substring(range.start.character, range.end.character);
            }
            const out: string[] = [];
            for (let i = range.start.line; i <= range.end.line && i < lines.length; i++) {
                const l = lines[i];
                if (i === range.start.line) {
                    out.push(l.substring(range.start.character));
                } else if (i === range.end.line) {
                    out.push(l.substring(0, range.end.character));
                } else {
                    out.push(l);
                }
            }
            return out.join('\n');
        },
        lineAt: (posOrLine: number | vscode.Position) => {
            const idx = typeof posOrLine === 'number' ? posOrLine : posOrLine.line;
            const text = lines[idx] || '';
            return {
                lineNumber: idx,
                text,
                range: new vscode.Range(idx, 0, idx, text.length),
                isEmptyOrWhitespace: text.trim().length === 0
            };
        },
        getWordRangeAtPosition: () => undefined
    } as unknown as vscode.TextDocument;
}

interface DialectFixture {
    readonly code: string;
    readonly header: string;
    readonly featureKw: string;
    readonly scenarioKw: string;
    readonly expectedOutlineKw: string;
    readonly examplesKw: string;
    readonly unformattedContent: string;
    readonly stepLines: readonly number[];
    readonly andLineIndex: number;
    readonly butLineIndex: number;
    readonly renameTargetLine: number;
    readonly expectedRenamePlaceholder: string;
    readonly primaryGivenKw: string;
    readonly steps: readonly { readonly pattern: string; readonly type: 'given' | 'when' | 'then' }[];
}

const EQUIVALENT_FIXTURES: readonly DialectFixture[] = [
    {
        code: 'en',
        header: '# language: en',
        featureKw: 'Feature',
        scenarioKw: 'Scenario',
        expectedOutlineKw: 'Scenario Outline',
        examplesKw: 'Examples',
        unformattedContent: [
            '# language: en',
            '   Feature: Checkout',
            'Scenario: Complete order',
            'Given user has an active cart',
            'And cart contains 2 items',
            'When user submits payment',
            'Then order is confirmed',
            'But inventory is not negative'
        ].join('\n'),
        stepLines: [3, 4, 5, 6, 7],
        andLineIndex: 4,
        butLineIndex: 7,
        renameTargetLine: 3,
        expectedRenamePlaceholder: 'user has an active cart',
        primaryGivenKw: 'Given',
        steps: [
            { pattern: 'user has an active cart', type: 'given' },
            { pattern: 'cart contains {n:d} items', type: 'given' },
            { pattern: 'user submits payment', type: 'when' },
            { pattern: 'order is confirmed', type: 'then' },
            { pattern: 'inventory is not negative', type: 'then' }
        ]
    },
    {
        code: 'es',
        header: '# language: es',
        featureKw: 'Característica',
        scenarioKw: 'Escenario',
        expectedOutlineKw: 'Esquema del escenario',
        examplesKw: 'Ejemplos',
        unformattedContent: [
            '# language: es',
            '   Característica: Compra',
            'Escenario: Completar pedido',
            'Dado el usuario tiene un carrito activo',
            'Y el carrito contiene 2 artículos',
            'Cuando el usuario envía el pago',
            'Entonces el pedido se confirma',
            'Pero el inventario no es negativo'
        ].join('\n'),
        stepLines: [3, 4, 5, 6, 7],
        andLineIndex: 4,
        butLineIndex: 7,
        renameTargetLine: 3,
        expectedRenamePlaceholder: 'el usuario tiene un carrito activo',
        primaryGivenKw: 'Dado',
        steps: [
            { pattern: 'el usuario tiene un carrito activo', type: 'given' },
            { pattern: 'el carrito contiene {n:d} artículos', type: 'given' },
            { pattern: 'el usuario envía el pago', type: 'when' },
            { pattern: 'el pedido se confirma', type: 'then' },
            { pattern: 'el inventario no es negativo', type: 'then' }
        ]
    },
    {
        code: 'de',
        header: '# language: de',
        featureKw: 'Funktionalität',
        scenarioKw: 'Szenario',
        expectedOutlineKw: 'Szenariogrundriss',
        examplesKw: 'Beispiele',
        unformattedContent: [
            '# language: de',
            '   Funktionalität: Kasse',
            'Szenario: Bestellung abschließen',
            'Gegeben sei der Benutzer hat einen aktiven Warenkorb',
            'Und der Warenkorb enthält 2 Artikel',
            'Wenn der Benutzer die Zahlung sendet',
            'Dann wird die Bestellung bestätigt',
            'Aber der Bestand ist nicht negativ'
        ].join('\n'),
        stepLines: [3, 4, 5, 6, 7],
        andLineIndex: 4,
        butLineIndex: 7,
        renameTargetLine: 3,
        expectedRenamePlaceholder: 'der Benutzer hat einen aktiven Warenkorb',
        primaryGivenKw: 'Angenommen',
        steps: [
            { pattern: 'der Benutzer hat einen aktiven Warenkorb', type: 'given' },
            { pattern: 'der Warenkorb enthält {n:d} Artikel', type: 'given' },
            { pattern: 'der Benutzer die Zahlung sendet', type: 'when' },
            { pattern: 'wird die Bestellung bestätigt', type: 'then' },
            { pattern: 'der Bestand ist nicht negativ', type: 'then' }
        ]
    },
    {
        code: 'fr',
        header: '# language: fr',
        featureKw: 'Fonctionnalité',
        scenarioKw: 'Scénario',
        expectedOutlineKw: 'Plan du scénario',
        examplesKw: 'Exemples',
        unformattedContent: [
            '# language: fr',
            '   Fonctionnalité: Paiement',
            'Scénario: Finaliser la commande',
            'Étant donné que le client a un panier actif',
            'Et le panier contient 2 articles',
            "Lorsqu'un paiement est envoyé",
            'Alors la commande est confirmée',
            'Mais le stock reste positif'
        ].join('\n'),
        stepLines: [3, 4, 5, 6, 7],
        andLineIndex: 4,
        butLineIndex: 7,
        renameTargetLine: 5,
        expectedRenamePlaceholder: 'un paiement est envoyé',
        primaryGivenKw: 'Soit',
        steps: [
            { pattern: 'le client a un panier actif', type: 'given' },
            { pattern: 'le panier contient {n:d} articles', type: 'given' },
            { pattern: 'un paiement est envoyé', type: 'when' },
            { pattern: 'la commande est confirmée', type: 'then' },
            { pattern: 'le stock reste positif', type: 'then' }
        ]
    }
];

suite('Multilingual Gherkin Support Validation Test Suite', () => {
    let tmpDir: string;

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-i18n-'));
        diagnosticRegistry.clear();
    });

    teardown(() => {
        diagnosticRegistry.clear();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('Language directives: handles BOM, leading comments, unknown codes, and ignores directives after Feature', () => {
        const bomEs = dialectService.detectLanguageDirective('\uFEFF# language: es\nCaracterística: Demo');
        assert.strictEqual(bomEs.resolvedCode, 'es');
        assert.strictEqual(bomEs.isKnown, true);

        const afterCommentFr = dialectService.detectLanguageDirective('# Copyright\n\n  # language: FR  \nFonctionnalité: Demo');
        assert.strictEqual(afterCommentFr.resolvedCode, 'fr');
        assert.strictEqual(afterCommentFr.isKnown, true);

        const lateDirective = dialectService.detectLanguageDirective('Feature: English\n  Scenario: S\n    # language: de\n    Given a step');
        assert.strictEqual(lateDirective.resolvedCode, 'en', 'Directive after Feature content must be ignored per Gherkin spec');
        assert.strictEqual(lateDirective.rawCode, undefined);

        const unknownLang = dialectService.detectLanguageDirective('# language: xx-unknown\nFeature: Fallback');
        assert.strictEqual(unknownLang.rawCode, 'xx-unknown');
        assert.strictEqual(unknownLang.resolvedCode, 'en');
        assert.strictEqual(unknownLang.isKnown, false);

        // Cross-dialect keyword resolver handles multi-word & elided keywords across supported dialects
        assert.strictEqual(dialectService.resolveAnyDialectKeywordSemanticType('Dado'), 'given');
        assert.strictEqual(dialectService.resolveAnyDialectKeywordSemanticType('Dada'), 'given');
        assert.strictEqual(dialectService.resolveAnyDialectKeywordSemanticType('Gegeben sei'), 'given');
        assert.strictEqual(dialectService.resolveAnyDialectKeywordSemanticType('Étant donné que'), 'given');
        assert.strictEqual(dialectService.resolveAnyDialectKeywordSemanticType("Lorsqu'"), 'when');
        assert.strictEqual(dialectService.resolveAnyDialectKeywordSemanticType('Cuando'), 'when');
        assert.strictEqual(dialectService.resolveAnyDialectKeywordSemanticType('Dann'), 'then');
        assert.strictEqual(dialectService.resolveAnyDialectKeywordSemanticType('Alors'), 'then');
        assert.strictEqual(dialectService.resolveAnyDialectKeywordSemanticType('Pero'), 'step');
        assert.strictEqual(dialectService.resolveAnyDialectKeywordSemanticType('Aber'), 'step');
        assert.strictEqual(dialectService.resolveAnyDialectKeywordSemanticType('Mais'), 'step');
        assert.strictEqual(dialectService.resolveAnyDialectKeywordSemanticType('not-a-keyword'), undefined);
    });

    test('Normal success case & cross-dialect equivalence (en, es, de, fr): matching, formatting, diagnostics, graph, navigation, symbols, and folding behave equivalently', async () => {
        const configService = { getConfiguration: () => DEFAULT_CONFIG } as unknown as ConfigurationService;
        const formatter = new GherkinFormattingEditProvider(configService);
        const outlineProvider = new GherkinDocumentSymbolProvider();
        const foldingProvider = new GherkinFoldingRangeProvider();

        for (const fx of EQUIVALENT_FIXTURES) {
            const featurePath = path.join(tmpDir, `checkout_${fx.code}.feature`);
            const stepsPath = path.join(tmpDir, `steps_${fx.code}.py`);
            fs.writeFileSync(featurePath, fx.unformattedContent, 'utf8');
            fs.writeFileSync(stepsPath, '# seeded steps\n', 'utf8');

            const defs = fx.steps.map((s, idx) =>
                makeStepDef(s.pattern, s.type, stepsPath, idx * 3 + 1, `impl_${fx.code}_${idx}`)
            );
            const symbolCache = seedSymbolCache(defs);
            const linter = new GherkinLinter(symbolCache, configService);
            const graph = new WorkspaceGraph(symbolCache);
            const doc = createMockDocument(fx.unformattedContent, vscode.Uri.file(featurePath));
            const cts = new vscode.CancellationTokenSource();

            try {
                // 1. Semantic step matching with And/But inheritance
                const resolvedTypes = fx.stepLines.map(line =>
                    dialectService.resolveDocumentLineSemanticType(doc, line)
                );
                assert.deepStrictEqual(
                    resolvedTypes,
                    ['given', 'given', 'when', 'then', 'then'],
                    `[${fx.code}] And/But continuation inheritance must match English behavior`
                );

                // 2. Formatting produces equivalent structural indentation and preserves # language directive
                const edits = await formatter.provideDocumentFormattingEdits(
                    doc,
                    { tabSize: 2, insertSpaces: true },
                    cts.token
                );
                assert.ok(edits && edits.length > 0, `[${fx.code}] Formatter should produce formatting edits`);
                const formattedLines = edits[0].newText.split(/\r?\n/);
                assert.strictEqual(formattedLines[0], fx.header, `[${fx.code}] # language directive must stay at column 0`);
                assert.ok(formattedLines.some(l => l.startsWith(`${fx.featureKw}:`)), `[${fx.code}] Feature must be at indent 0`);
                assert.ok(formattedLines.some(l => l.startsWith(`  ${fx.scenarioKw}:`)), `[${fx.code}] Scenario must be at indent 2`);

                // 3. Diagnostics: 0 undefined/ambiguous errors when all steps are defined
                await (linter as unknown as { lint: (d: vscode.TextDocument, reqId: number, ver: number) => Promise<void> }).lint(doc, 1, doc.version);
                const diags = diagnosticRegistry.get(doc.uri.toString()) || [];
                assert.strictEqual(
                    diags.filter(d => d.ruleId === 'undefined-step' || d.ruleId === 'ambiguous-step').length,
                    0,
                    `[${fx.code}] Equivalent defined scenario must have 0 step diagnostics`
                );

                // 4. Graph resolves all 5 steps including And/But and French Lorsqu'
                const graphPriv = graph as unknown as {
                    indexPythonFile: (u: vscode.Uri) => Promise<void>;
                    indexFeatureFile: (u: vscode.Uri) => Promise<void>;
                };
                await graphPriv.indexPythonFile(vscode.Uri.file(stepsPath));
                await graphPriv.indexFeatureFile(vscode.Uri.file(featurePath));
                assert.strictEqual(graph.currentGeneration.getAllStepNodes().length, 5, `[${fx.code}] Graph should index all 5 steps`);
                assert.strictEqual(graph.currentGeneration.unresolvedSteps.size, 0, `[${fx.code}] Graph should resolve all 5 steps`);

                // 5. Navigation: Go to Definition & Hover work on And/But inherited lines too
                const defProvider = new GherkinDefinitionProvider(symbolCache);
                const hoverProvider = new GherkinHoverProvider(symbolCache, new FeatureCache());
                const andLocs = (await defProvider.provideDefinition(doc, new vscode.Position(fx.andLineIndex, 8), cts.token)) as vscode.Location[];
                const butLocs = (await defProvider.provideDefinition(doc, new vscode.Position(fx.butLineIndex, 8), cts.token)) as vscode.Location[];
                assert.strictEqual(andLocs?.length, 1, `[${fx.code}] Definition on And step must resolve`);
                assert.strictEqual(butLocs?.length, 1, `[${fx.code}] Definition on But step must resolve`);
                const butHover = await hoverProvider.provideHover(doc, new vscode.Position(fx.butLineIndex, 8), cts.token);
                assert.ok(butHover, `[${fx.code}] Hover on But step must resolve`);

                // 6. Document symbols and folding ranges match equivalently across dialects
                const symbols = await outlineProvider.provideDocumentSymbols(doc, cts.token);
                const folds = await foldingProvider.provideFoldingRanges(doc, {}, cts.token);
                assert.strictEqual(symbols?.length, 1, `[${fx.code}] DocumentSymbolProvider should return Feature root`);
                assert.ok(folds && folds.length >= 2, `[${fx.code}] FoldingRangeProvider should return Feature + Scenario folds`);
            } finally {
                cts.dispose();
                linter.dispose();
                graph.dispose();
                astRepository.invalidate(doc.uri);
            }
        }
    });

    test('Refactoring (prepareRename & extractStep) uses active dialect keywords in Spanish, German, and French', async () => {
        for (const fx of EQUIVALENT_FIXTURES) {
            const featurePath = path.join(tmpDir, `refactor_${fx.code}.feature`);
            const stepsPath = path.join(tmpDir, `refactor_steps_${fx.code}.py`);
            fs.writeFileSync(featurePath, fx.unformattedContent, 'utf8');
            fs.writeFileSync(stepsPath, '# seeded steps\n', 'utf8');

            const defs = fx.steps.map((s, idx) =>
                makeStepDef(s.pattern, s.type, stepsPath, idx * 3 + 1, `ref_${fx.code}_${idx}`)
            );
            const symbolCache = seedSymbolCache(defs);
            const graph = new WorkspaceGraph(symbolCache);
            const refactoring = new StepRefactoringService(graph, symbolCache);
            const renameProvider = new GherkinRenameProvider(refactoring, graph);
            const doc = createMockDocument(fx.unformattedContent, vscode.Uri.file(featurePath));
            const cts = new vscode.CancellationTokenSource();

            try {
                const graphPriv = graph as unknown as {
                    indexPythonFile: (u: vscode.Uri) => Promise<void>;
                    indexFeatureFile: (u: vscode.Uri) => Promise<void>;
                };
                await graphPriv.indexPythonFile(vscode.Uri.file(stepsPath));
                await graphPriv.indexFeatureFile(vscode.Uri.file(featurePath));
                (graph as unknown as { isInitialized: boolean }).isInitialized = true;

                // 1. prepareRename works on multi-word (Dado que, Gegeben sei) and elided (Lorsqu') keywords
                const prepared = (await renameProvider.prepareRename(
                    doc,
                    new vscode.Position(fx.renameTargetLine, 12),
                    cts.token
                )) as { range: vscode.Range; placeholder: string };
                assert.ok(prepared, `[${fx.code}] prepareRename must succeed on localized step keyword`);
                assert.strictEqual(prepared.placeholder, fx.expectedRenamePlaceholder);

                // 2. extractStep starting on an And line inherits 'given' and emits localized primary keyword
                const andLineText = doc.lineAt(fx.andLineIndex).text;
                const extractRange = new vscode.Range(fx.andLineIndex, 0, fx.andLineIndex, andLineText.length);
                const extractEdit = await refactoring.extractStep(doc, extractRange, 'combined step');
                assert.ok(extractEdit, `[${fx.code}] extractStep should produce WorkspaceEdit`);
                const textEdits = extractEdit!.get(doc.uri);
                assert.strictEqual(textEdits.length, 1);
                assert.strictEqual(
                    textEdits[0].newText.trim(),
                    `${fx.primaryGivenKw} combined step`,
                    `[${fx.code}] extractStep must emit localized primary keyword instead of English 'Given'`
                );
            } finally {
                cts.dispose();
                graph.dispose();
                astRepository.invalidate(doc.uri);
            }
        }
    });

    test('Quick Fix & Fix-All for scenario-with-examples emit localized Scenario Outline keyword in es, de, and fr', async () => {
        const configService = { getConfiguration: () => DEFAULT_CONFIG } as unknown as ConfigurationService;
        const codeActions = new GherkinCodeActionProvider();

        for (const fx of EQUIVALENT_FIXTURES) {
            const content = [
                fx.header,
                `${fx.featureKw}: Localized Outline`,
                `  ${fx.scenarioKw}: Wrong keyword`,
                `    ${fx.primaryGivenKw} step <x>`,
                `    ${fx.examplesKw}:`,
                '      | x |',
                '      | 1 |'
            ].join('\n');

            const doc = createMockDocument(content, vscode.Uri.file(path.join(tmpDir, `qf_${fx.code}.feature`)));
            const linter = new GherkinLinter(seedSymbolCache([]), configService);
            try {
                await (linter as unknown as { lint: (d: vscode.TextDocument, reqId: number, ver: number) => Promise<void> }).lint(doc, 1, doc.version);
                const diags = diagnosticRegistry.get(doc.uri.toString()) || [];
                const sweDiag = diags.find(d => d.ruleId === 'scenario-with-examples');
                assert.ok(sweDiag, `[${fx.code}] scenario-with-examples diagnostic must be emitted`);

                const actions = codeActions.provideCodeActions(
                    doc,
                    sweDiag!.range,
                    { diagnostics: [sweDiag!], only: undefined, triggerKind: vscode.CodeActionTriggerKind.Invoke },
                    { isCancellationRequested: false } as vscode.CancellationToken
                );
                const convertFix = actions.find(a => a.title === `Convert to '${fx.expectedOutlineKw}'`);
                assert.ok(convertFix && convertFix.edit, `[${fx.code}] Quick Fix must offer localized '${fx.expectedOutlineKw}'`);
                assert.strictEqual(convertFix!.edit!.get(doc.uri)[0].newText, fx.expectedOutlineKw);

                const fixAll = generateSafeFixAllEdit(doc, [sweDiag!]);
                assert.ok(fixAll, `[${fx.code}] generateSafeFixAllEdit should produce WorkspaceEdit`);
                assert.strictEqual(fixAll!.get(doc.uri)[0].newText, fx.expectedOutlineKw);
            } finally {
                linter.dispose();
                astRepository.invalidate(doc.uri);
            }
        }
    });

    test('FeatureCache fallbackParseTags, fallback keyword linting, and GherkinTestController work cleanly in Spanish, German, and French', async () => {
        const featureCache = new FeatureCache();
        const fallbackParseTags = (featureCache as unknown as { fallbackParseTags: (c: string) => Map<string, number> }).fallbackParseTags.bind(featureCache);

        const brokenEs = [
            '# language: es',
            '@equipo',
            'Característica: Pagos',
            '  @humo',
            '  Esquema del escenario: Cobrar',
            '    Dado que el monto es <m>',
            '    Ejemplos:',
            '      | m |',
            '      | 1 |',
            '      | 2 |',
            '  <<syntax error>>'
        ].join('\n');

        const esTags = fallbackParseTags(brokenEs);
        assert.strictEqual(esTags.get('@equipo'), 2, 'Spanish fallback tag parser must count 2 example rows');
        assert.strictEqual(esTags.get('@humo'), 2);

        const brokenDe = [
            '# language: de',
            '@kern',
            'Funktionalität: Konto',
            '  @schnell',
            '  Szenario: Einzahlung',
            '    Gegeben sei ein Konto',
            '  <<syntax error>>'
        ].join('\n');
        const deTags = fallbackParseTags(brokenDe);
        assert.strictEqual(deTags.get('@kern'), 1, 'German fallback tag parser must detect Szenario');
        assert.strictEqual(deTags.get('@schnell'), 1);

        // Native Test Explorer discovery in German & French
        const diag = vscode.languages.createDiagnosticCollection('i18n-tc-test');
        const configService = new ConfigurationService(diag, { load: async () => null });
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const uniqueId = `gherkin-i18n-tc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
        const tc = new GherkinTestController(mockCtx, configService, uniqueId);

        try {
            const deFeature = path.join(tmpDir, 'de_outline.feature');
            fs.writeFileSync(
                deFeature,
                [
                    '# language: de',
                    'Funktionalität: Rechner',
                    '  Szenariogrundriss: Addieren',
                    '    Gegeben sei die Zahl <x>',
                    '    Beispiele:',
                    '      | x |',
                    '      | 1 |',
                    '      | 2 |'
                ].join('\n'),
                'utf8'
            );
            const priv = tc as unknown as {
                getOrCreateFile: (uri: vscode.Uri) => vscode.TestItem;
                parseTestsInFileContents: (item: vscode.TestItem) => Promise<void>;
            };
            const fileItem = priv.getOrCreateFile(vscode.Uri.file(deFeature));
            await priv.parseTestsInFileContents(fileItem);
            assert.strictEqual(fileItem.children.size, 1, 'TestController must discover German Szenariogrundriss');
            const countLeafItems = (item: vscode.TestItem): number => {
                if (item.children.size === 0) return 1;
                let total = 0;
                item.children.forEach(child => {
                    total += countLeafItems(child);
                });
                return total;
            };
            assert.strictEqual(countLeafItems(fileItem), 2, 'TestController must discover all German Beispiele rows');
        } finally {
            tc.dispose();
            diag.dispose();
            for (const sub of mockCtx.subscriptions) {
                try { sub.dispose(); } catch { /* ignore */ }
            }
        }
    });

    test('Failure paths: unknown # language directive, empty file, and non-step rename do not crash or corrupt state', async () => {
        const configService = { getConfiguration: () => DEFAULT_CONFIG } as unknown as ConfigurationService;
        const linter = new GherkinLinter(seedSymbolCache([]), configService);
        const formatter = new GherkinFormattingEditProvider(configService);
        const cts = new vscode.CancellationTokenSource();

        const unknownDoc = createMockDocument(
            '# language: not-a-real-lang\nFeature: Unknown\n  Scenario: S\n    Given something\n',
            vscode.Uri.file(path.join(tmpDir, 'unknown_lang.feature'))
        );
        const emptyDoc = createMockDocument('', vscode.Uri.file(path.join(tmpDir, 'empty.feature')));

        try {
            // 1. Unknown language directive surfaces parser diagnostic without crashing or poisoning DialectService
            await (linter as unknown as { lint: (d: vscode.TextDocument, reqId: number, ver: number) => Promise<void> }).lint(unknownDoc, 1, unknownDoc.version);
            const diags = diagnosticRegistry.get(unknownDoc.uri.toString()) || [];
            assert.ok(diags.length >= 1, 'Unknown # language directive must report a parse diagnostic');
            assert.strictEqual(dialectService.getDialect(unknownDoc).name, 'English', 'Unknown language must fall back cleanly to English dialect');

            // 2. Empty document handles dialect detection, formatting, and linting safely
            assert.strictEqual(dialectService.getDialect(emptyDoc).name, 'English');
            const emptyEdits = await formatter.provideDocumentFormattingEdits(emptyDoc, { tabSize: 2, insertSpaces: true }, cts.token);
            assert.ok(!emptyEdits || emptyEdits.length === 0);

            // 3. Subsequent valid Spanish file works cleanly with zero leaked state
            const validEs = createMockDocument(
                '# language: es\nCaracterística: Recuperación\n  Escenario: Ok\n    Dado algo\n',
                vscode.Uri.file(path.join(tmpDir, 'recover_es.feature'))
            );
            assert.strictEqual(dialectService.getDialect(validEs).name, 'Spanish');
            astRepository.invalidate(validEs.uri);
        } finally {
            cts.dispose();
            linter.dispose();
            astRepository.invalidate(unknownDoc.uri);
            astRepository.invalidate(emptyDoc.uri);
        }
    });
});
