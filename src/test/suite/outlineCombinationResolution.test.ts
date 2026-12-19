import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    SymbolCache,
    StepDefinition,
    compileBehavePatternToRegex,
    expandOutlineStepCombinations,
    findScenarioForLine,
    resolveOutlineStepWithMatcher
} from '../../cache';
import { compileSafeRegex } from '../../utils/safeRegex';
import { GherkinLinter } from '../../linter';
import { ConfigurationService } from '../../configuration';
import { DEFAULT_CONFIG } from '../../defaults';
import { diagnosticRegistry } from '../../rules';
import { WorkspaceGraph, StepNode } from '../../graph';
import { GherkinDefinitionProvider } from '../../definition';
import { GherkinHoverProvider } from '../../hover';
import { GherkinReferenceProvider } from '../../references';
import { StepAnalyzer } from '../../stepAnalyzer';
import { FeatureCache } from '../../cache';
import { astRepository } from '../../ast';
import { ResourceIdentity } from '../../utils/resourceIdentity';

function makeStepDef(
    rawPattern: string,
    matcherType: 'parse' | 'cfparse' | 're',
    type: 'given' | 'when' | 'then' | 'step',
    filePath: string,
    line: number,
    functionName: string
): StepDefinition {
    const source = compileBehavePatternToRegex(rawPattern, matcherType);
    const compiled = compileSafeRegex(source, { flags: 'i' });
    assert.ok(compiled.ok && compiled.regex, `Pattern should compile safely: ${rawPattern}`);
    return {
        id: `${filePath}:${line}`,
        uri: vscode.Uri.file(filePath),
        decoratorRange: new vscode.Range(line, 0, line, 20),
        functionRange: new vscode.Range(line + 1, 0, line + 2, 0),
        rawPattern,
        regex: compiled.regex,
        matcherType,
        type,
        functionName,
        evaluable: true,
        requiredLiterals: compiled.requiredLiterals,
        unboundedWildcardCount: compiled.unboundedWildcardCount
    };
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
            return content;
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

async function indexGraphFiles(graph: WorkspaceGraph, stepsUri: vscode.Uri, featureUri: vscode.Uri): Promise<void> {
    if (!fs.existsSync(stepsUri.fsPath)) {
        fs.writeFileSync(stepsUri.fsPath, '# seeded step definitions\n', 'utf8');
    }
    const priv = graph as unknown as {
        indexPythonFile: (uri: vscode.Uri) => Promise<void>;
        indexFeatureFile: (uri: vscode.Uri) => Promise<void>;
    };
    await priv.indexPythonFile(stepsUri);
    await priv.indexFeatureFile(featureUri);
}

suite('Scenario Outline Multi-Row Combination Resolution Test Suite', () => {
    let tmpDir: string;

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-outline-combo-'));
        diagnosticRegistry.clear();
    });

    teardown(() => {
        diagnosticRegistry.clear();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('Normal success case: multiple Examples blocks matching distinct definitions resolve cleanly across diagnostics, graph, definition, hover, and references', async () => {
        const stepsPath = path.join(tmpDir, 'steps.py');
        const featurePath = path.join(tmpDir, 'payments.feature');
        const defInt = makeStepDef('I pay {amount:d} dollars', 'parse', 'given', stepsPath, 1, 'pay_dollars');
        const defFree = makeStepDef('I pay nothing today', 'parse', 'given', stepsPath, 5, 'pay_nothing');

        const content = [
            'Feature: Payments',
            '  Scenario Outline: Complete payment',
            '    Given I pay <payment>',
            '    Examples: Numeric',
            '      | payment    |',
            '      | 10 dollars |',
            '      | 25 dollars |',
            '    Examples: Zero',
            '      | payment       |',
            '      | nothing today |'
        ].join('\n');
        fs.writeFileSync(featurePath, content, 'utf8');

        const symbolCache = seedSymbolCache([defInt, defFree]);
        const configService = { getConfiguration: () => DEFAULT_CONFIG } as unknown as ConfigurationService;
        const linter = new GherkinLinter(symbolCache, configService);
        const doc = createMockDocument(content, vscode.Uri.file(featurePath));

        try {
            // 1. Diagnostics: 0 undefined or ambiguous warnings across all rows & blocks
            await (linter as unknown as { lint: (d: vscode.TextDocument, reqId: number, ver: number) => Promise<void> }).lint(doc, 1, doc.version);
            const diags = diagnosticRegistry.get(doc.uri.toString()) || [];
            assert.strictEqual(diags.filter(d => d.ruleId === 'undefined-step' || d.ruleId === 'ambiguous-step').length, 0);

            // 2. Graph: step resolves cleanly and links BOTH step definitions (no lost usages!)
            const graph = new WorkspaceGraph(symbolCache);
            await indexGraphFiles(graph, vscode.Uri.file(stepsPath), vscode.Uri.file(featurePath));
            const stepNode = graph.currentGeneration.getAllStepNodes()[0] as StepNode;
            assert.ok(stepNode);
            assert.strictEqual(graph.currentGeneration.unresolvedSteps.has(stepNode.id), false, 'Fully resolved outline step must not be unresolved');
            assert.ok(stepNode.definitionId, 'Primary definitionId must be set');
            assert.strictEqual(graph.currentGeneration.getAllReferences(stepNode.id).length, 2, 'Graph must link both definitions across both Examples blocks');
            for (const defNode of graph.currentGeneration.getAllStepDefNodes()) {
                assert.strictEqual(defNode.usages.length, 1, `Definition ${defNode.pattern} must record outline step usage`);
            }

            // 3. Go to Definition returns BOTH matching definitions across the Examples blocks
            const defProvider = new GherkinDefinitionProvider(symbolCache);
            const cts = new vscode.CancellationTokenSource();
            const locations = (await defProvider.provideDefinition(doc, new vscode.Position(2, 12), cts.token)) as vscode.Location[];
            assert.ok(Array.isArray(locations));
            assert.strictEqual(locations.length, 2, 'Go to Definition must return definitions matched by all Examples blocks');

            // 4. Hover renders both definitions with multi-definition summary
            const featureCache = new FeatureCache();
            const hoverProvider = new GherkinHoverProvider(symbolCache, featureCache);
            const hover = await hoverProvider.provideHover(doc, new vscode.Position(2, 12), cts.token);
            assert.ok(hover);
            const hoverMd = (hover.contents[0] as vscode.MarkdownString).value;
            assert.ok(hoverMd.includes('pay_dollars') && hoverMd.includes('pay_nothing'));
            assert.ok(hoverMd.includes('3/3 rows resolved'));

            // 5. References from the outline step includes both declarations
            const refProvider = new GherkinReferenceProvider(graph, symbolCache);
            const refs = await refProvider.provideReferences(doc, new vscode.Position(2, 12), { includeDeclaration: true }, cts.token);
            assert.ok(refs && refs.length >= 3, 'References must include both declarations plus the outline step usage');

            cts.dispose();
            graph.dispose();
        } finally {
            linter.dispose();
            astRepository.invalidate(doc.uri);
        }
    });

    test('First row matches but second does not: diagnostics, graph, and hover refuse to generalize row 1', async () => {
        const stepsPath = path.join(tmpDir, 'typed_steps.py');
        const featurePath = path.join(tmpDir, 'partial_match.feature');
        const defTyped = makeStepDef('I transfer {amount:d} EUR', 'parse', 'when', stepsPath, 2, 'transfer_eur');

        const content = [
            'Feature: Transfers',
            '  Scenario Outline: Transfer money',
            '    When I transfer <amount> EUR',
            '    Examples:',
            '      | amount  |',
            '      | 500     |',
            '      | invalid |'
        ].join('\n');
        fs.writeFileSync(featurePath, content, 'utf8');

        const symbolCache = seedSymbolCache([defTyped]);
        const configService = { getConfiguration: () => DEFAULT_CONFIG } as unknown as ConfigurationService;
        const linter = new GherkinLinter(symbolCache, configService);
        const doc = createMockDocument(content, vscode.Uri.file(featurePath));

        try {
            // 1. Direct resolver reports exact row-level outcomes
            const scenario = await findScenarioForLine(doc, 2);
            const resolution = await symbolCache.resolveOutlineStep('I transfer <amount> EUR', 'when', scenario);
            assert.strictEqual(resolution.status, 'partial');
            assert.strictEqual(resolution.resolvedRowCount, 1);
            assert.strictEqual(resolution.unresolvedRowCount, 1);
            assert.strictEqual(resolution.rowOutcomes[0].status, 'resolved');
            assert.strictEqual(resolution.rowOutcomes[1].status, 'unresolved');
            assert.strictEqual(resolution.rowOutcomes[1].renderedText, 'I transfer invalid EUR');

            // 2. Diagnostics emit undefined-step calling out row 2 specifically
            await (linter as unknown as { lint: (d: vscode.TextDocument, reqId: number, ver: number) => Promise<void> }).lint(doc, 1, doc.version);
            const diags = diagnosticRegistry.get(doc.uri.toString()) || [];
            const undefDiags = diags.filter(d => d.ruleId === 'undefined-step');
            assert.strictEqual(undefDiags.length, 1, 'Linter must flag partial outline failure instead of generalizing row 1');
            assert.ok(undefDiags[0].message.includes('1 of 2 Examples rows unresolved'));
            assert.ok(undefDiags[0].message.includes('I transfer invalid EUR'));

            // 3. Graph marks the step unresolved while retaining row 1's valid definition link
            const graph = new WorkspaceGraph(symbolCache);
            await indexGraphFiles(graph, vscode.Uri.file(stepsPath), vscode.Uri.file(featurePath));
            const stepNode = graph.currentGeneration.getAllStepNodes()[0] as StepNode;
            assert.strictEqual(stepNode.definitionId, undefined, 'Partially failing outline step must not have definitionId set');
            assert.strictEqual(graph.currentGeneration.unresolvedSteps.has(stepNode.id), true);
            assert.strictEqual(stepNode.outlineExpansion?.unresolvedRowCount, 1);
            assert.strictEqual(graph.currentGeneration.getAllReferences(stepNode.id).length, 1);

            // 4. Hover reports the 1 unresolved row explicitly alongside row 1's definition
            const hoverProvider = new GherkinHoverProvider(symbolCache, new FeatureCache());
            const cts = new vscode.CancellationTokenSource();
            const hover = await hoverProvider.provideHover(doc, new vscode.Position(2, 10), cts.token);
            assert.ok(hover);
            const md = (hover.contents[0] as vscode.MarkdownString).value;
            assert.ok(md.includes('1 unresolved'));
            assert.ok(md.includes('I transfer invalid EUR'));
            assert.ok(md.includes('transfer_eur'));

            cts.dispose();
            graph.dispose();
        } finally {
            linter.dispose();
            astRepository.invalidate(doc.uri);
        }
    });

    test('Duplicate rows: deduplicates rendered texts before matching while preserving row-level outcomes', async () => {
        const stepsPath = path.join(tmpDir, 'dup_steps.py');
        const defValid = makeStepDef('user selects {item:l}', 'parse', 'given', stepsPath, 1, 'select_item');
        const symbolCache = seedSymbolCache([defValid]);

        const scenario = {
            examples: [
                {
                    name: 'Repeated values',
                    tableHeader: { cells: [{ value: 'item' }, { value: 'note' }] },
                    tableBody: [
                        { location: { line: 6 }, cells: [{ value: 'apple' }, { value: 'row-1' }] },
                        { location: { line: 7 }, cells: [{ value: 'apple' }, { value: 'row-2' }] },
                        { location: { line: 8 }, cells: [{ value: 'apple' }, { value: 'row-3' }] },
                        { location: { line: 9 }, cells: [{ value: 'apple' }, { value: 'row-4' }] },
                        { location: { line: 10 }, cells: [{ value: '12345' }, { value: 'row-5' }] },
                        { location: { line: 11 }, cells: [{ value: '12345' }, { value: 'row-6' }] }
                    ]
                }
            ]
        };

        const invokedTexts: string[] = [];
        const resolution = await resolveOutlineStepWithMatcher(
            'user selects <item>',
            'given',
            async (text, sem) => {
                invokedTexts.push(text);
                return symbolCache.getStepDefinitions(text, sem);
            },
            scenario
        );

        assert.deepStrictEqual(
            invokedTexts,
            ['user selects apple', 'user selects 12345'],
            'Duplicate rendered rows must only invoke the matcher once per unique text'
        );
        assert.strictEqual(resolution.expansion.uniqueCombinations.length, 2);
        assert.strictEqual(resolution.rowOutcomes.length, 6, 'All 6 row outcomes must be preserved');
        assert.strictEqual(resolution.resolvedRowCount, 4);
        assert.strictEqual(resolution.unresolvedRowCount, 2);
        assert.deepStrictEqual(
            resolution.rowOutcomes.filter(o => o.status === 'unresolved').map(o => o.row.line),
            [10, 11]
        );
    });

    test('Multiple Examples blocks: catches ambiguity and undefined rows occurring only in the second block', async () => {
        const stepsPath = path.join(tmpDir, 'multi_block_steps.py');
        const featurePath = path.join(tmpDir, 'multi_block.feature');
        const defExact = makeStepDef('status is {code:d}', 'parse', 'then', stepsPath, 1, 'status_int');
        const defAmbig = makeStepDef('status is 500', 'parse', 'then', stepsPath, 5, 'status_500');

        const content = [
            'Feature: HTTP Status',
            '  Scenario Outline: Check response',
            '    Then status is <code>',
            '    Examples: Healthy codes',
            '      | code |',
            '      | 200  |',
            '      | 201  |',
            '    Examples: Failure codes',
            '      | code |',
            '      | 500  |',
            '      | err  |'
        ].join('\n');
        fs.writeFileSync(featurePath, content, 'utf8');

        const symbolCache = seedSymbolCache([defExact, defAmbig]);
        const configService = { getConfiguration: () => DEFAULT_CONFIG } as unknown as ConfigurationService;
        const linter = new GherkinLinter(symbolCache, configService);
        const doc = createMockDocument(content, vscode.Uri.file(featurePath));

        try {
            await (linter as unknown as { lint: (d: vscode.TextDocument, reqId: number, ver: number) => Promise<void> }).lint(doc, 1, doc.version);
            const diags = diagnosticRegistry.get(doc.uri.toString()) || [];
            assert.strictEqual(diags.filter(d => d.ruleId === 'undefined-step').length, 1, 'Must flag unresolved row in block #2');
            assert.strictEqual(diags.filter(d => d.ruleId === 'ambiguous-step').length, 1, 'Must flag ambiguous row in block #2');

            const graph = new WorkspaceGraph(symbolCache);
            await indexGraphFiles(graph, vscode.Uri.file(stepsPath), vscode.Uri.file(featurePath));
            const stepNode = graph.currentGeneration.getAllStepNodes()[0] as StepNode;
            assert.strictEqual(stepNode.definitionId, undefined);
            assert.strictEqual(stepNode.outlineExpansion?.unresolvedRowCount, 1);
            assert.strictEqual(stepNode.outlineExpansion?.ambiguousRowCount, 1);

            const analyzer = new StepAnalyzer(graph, symbolCache);
            const analysis = await analyzer.analyze();
            assert.strictEqual(
                analysis.ambiguousSteps.length,
                1,
                'StepAnalyzer must detect ambiguity in block #2 even when block #1 row 1 is unambiguous'
            );

            graph.dispose();
        } finally {
            linter.dispose();
            astRepository.invalidate(doc.uri);
        }
    });

    test('Missing placeholders: marks rows explicitly as missing_placeholder instead of false-matching typed regex fallback', async () => {
        const stepsPath = path.join(tmpDir, 'missing_ph_steps.py');
        const featurePath = path.join(tmpDir, 'missing_ph.feature');
        const defTyped = makeStepDef('user {name} deposits {amount:d}', 'parse', 'given', stepsPath, 1, 'deposit');

        const content = [
            'Feature: Deposits',
            '  Scenario Outline: Deposit funds',
            '    Given user <name> deposits <amount>',
            '    Examples: Complete',
            '      | name  | amount |',
            '      | alice | 100    |',
            '    Examples: Missing amount column',
            '      | name |',
            '      | bob  |'
        ].join('\n');
        fs.writeFileSync(featurePath, content, 'utf8');

        const symbolCache = seedSymbolCache([defTyped]);
        const doc = createMockDocument(content, vscode.Uri.file(featurePath));

        try {
            const scenario = await findScenarioForLine(doc, 2);
            const resolution = await symbolCache.resolveOutlineStep('user <name> deposits <amount>', 'given', scenario);
            assert.strictEqual(resolution.resolvedRowCount, 1);
            assert.strictEqual(resolution.missingPlaceholderRowCount, 1);
            assert.strictEqual(resolution.status, 'partial');
            const missingRow = resolution.rowOutcomes.find(o => o.status === 'missing_placeholder');
            assert.ok(missingRow, 'Row missing <amount> column must be classified as missing_placeholder');
            assert.deepStrictEqual(missingRow.missingPlaceholders, ['amount']);
            assert.strictEqual(missingRow.definitions.length, 0, 'Missing placeholder row must never silently match typed fallback');

            const graph = new WorkspaceGraph(symbolCache);
            await indexGraphFiles(graph, vscode.Uri.file(stepsPath), vscode.Uri.file(featurePath));
            const stepNode = graph.currentGeneration.getAllStepNodes()[0] as StepNode;
            assert.strictEqual(stepNode.definitionId, undefined, 'Step with missing-placeholder block must remain unresolved in graph');
            assert.strictEqual(stepNode.outlineExpansion?.missingPlaceholderRowCount, 1);

            graph.dispose();
        } finally {
            astRepository.invalidate(doc.uri);
        }
    });

    test('Bounded expansion: marks incomplete analysis explicitly when unique combinations or row caps are exceeded', async () => {
        const stepsPath = path.join(tmpDir, 'bounded_steps.py');
        const featurePath = path.join(tmpDir, 'bounded.feature');
        const defCount = makeStepDef('count reaches {n:d}', 'parse', 'given', stepsPath, 1, 'count_reaches');

        const rows = Array.from({ length: 130 }, (_, i) => `      | ${i + 1} |`);
        const content = [
            'Feature: Large Outline',
            '  Scenario Outline: Count',
            '    Given count reaches <n>',
            '    Examples:',
            '      | n |',
            ...rows
        ].join('\n');
        fs.writeFileSync(featurePath, content, 'utf8');

        const symbolCache = seedSymbolCache([defCount]);
        const configService = { getConfiguration: () => DEFAULT_CONFIG } as unknown as ConfigurationService;
        const linter = new GherkinLinter(symbolCache, configService);
        const doc = createMockDocument(content, vscode.Uri.file(featurePath));

        try {
            // 1. Unique combinations cap (default 100) marks analysis incomplete cleanly
            const scenario = await findScenarioForLine(doc, 2);
            const resolution = await symbolCache.resolveOutlineStep('count reaches <n>', 'given', scenario);
            assert.strictEqual(resolution.expansion.totalRowCount, 130);
            assert.strictEqual(resolution.expansion.evaluatedRowCount, 100);
            assert.strictEqual(resolution.expansion.skippedRowCount, 30);
            assert.strictEqual(resolution.expansion.isIncomplete, true);
            assert.strictEqual(resolution.expansion.incompleteReason, 'max_unique_combinations_exceeded');
            assert.strictEqual(resolution.status, 'incomplete');

            // 2. Row cap with duplicates triggers max_rows_exceeded explicitly
            const dupRows = Array.from({ length: 30 }, (_, i) => ({ location: { line: 5 + i }, cells: [{ value: '1' }] }));
            const rowCapped = expandOutlineStepCombinations(
                'count reaches <n>',
                { examples: [{ tableHeader: { cells: [{ value: 'n' }] }, tableBody: dupRows }] },
                { maxRows: 10, maxUniqueTexts: 50 }
            );
            assert.strictEqual(rowCapped.isIncomplete, true);
            assert.strictEqual(rowCapped.incompleteReason, 'max_rows_exceeded');
            assert.strictEqual(rowCapped.evaluatedRowCount, 10);
            assert.strictEqual(rowCapped.skippedRowCount, 20);

            // 3. Linter surfaces explicit Information diagnostic for bounded outline analysis
            await (linter as unknown as { lint: (d: vscode.TextDocument, reqId: number, ver: number) => Promise<void> }).lint(doc, 1, doc.version);
            const diags = diagnosticRegistry.get(doc.uri.toString()) || [];
            const boundedDiags = diags.filter(d => d.ruleId === 'incomplete-outline-analysis');
            assert.strictEqual(boundedDiags.length, 1);
            assert.strictEqual(boundedDiags[0].severity, vscode.DiagnosticSeverity.Information);
            assert.ok(boundedDiags[0].message.includes('evaluated 100 of 130 Examples rows (30 skipped)'));

            // 4. Graph preserves explicit incomplete metadata on StepNode
            const graph = new WorkspaceGraph(symbolCache);
            await indexGraphFiles(graph, vscode.Uri.file(stepsPath), vscode.Uri.file(featurePath));
            const stepNode = graph.currentGeneration.getAllStepNodes()[0] as StepNode;
            assert.strictEqual(stepNode.outlineExpansion?.isIncomplete, true);
            assert.strictEqual(stepNode.outlineExpansion?.skippedRowCount, 30);

            graph.dispose();
        } finally {
            linter.dispose();
            astRepository.invalidate(doc.uri);
        }
    });

    test('Failure paths: empty Examples, truncated rows, malformed documents, and matcher rejection leave consistent state', async () => {
        // 1. Empty Examples table falls back cleanly without throwing
        const emptyExp = expandOutlineStepCombinations('step <x>', {
            examples: [{ tableHeader: { cells: [{ value: 'x' }] }, tableBody: [] }]
        });
        assert.strictEqual(emptyExp.isOutlineStep, true);
        assert.strictEqual(emptyExp.hasEmptyExamples, true);
        assert.strictEqual(emptyExp.totalRowCount, 0);

        // 2. Truncated row missing a cell marks placeholder missing without crashing
        const truncExp = expandOutlineStepCombinations('step <a> and <b>', {
            examples: [{
                tableHeader: { cells: [{ value: 'a' }, { value: 'b' }] },
                tableBody: [{ location: { line: 8 }, cells: [{ value: 'ok' }] }]
            }]
        });
        assert.strictEqual(truncExp.uniqueCombinations.length, 1);
        assert.deepStrictEqual(truncExp.uniqueCombinations[0].missingPlaceholders, ['b']);

        // 3. Malformed feature document in findScenarioForLine returns undefined safely
        const badDoc = createMockDocument('Not valid gherkin ::: <<<', vscode.Uri.file(path.join(tmpDir, 'bad.feature')));
        const badScenario = await findScenarioForLine(badDoc, 0);
        assert.strictEqual(badScenario, undefined);
        astRepository.invalidate(badDoc.uri);

        // 4. Matcher rejection propagates cleanly without mutating or leaving inconsistent state
        let failOnce = true;
        const okScenario = {
            examples: [{
                tableHeader: { cells: [{ value: 'v' }] },
                tableBody: [{ location: { line: 5 }, cells: [{ value: '1' }] }]
            }]
        };
        const defOk = makeStepDef('val {v:d}', 'parse', 'given', path.join(tmpDir, 'ok.py'), 1, 'val_ok');
        await assert.rejects(
            () => resolveOutlineStepWithMatcher(
                'val <v>',
                'given',
                async () => {
                    if (failOnce) {
                        failOnce = false;
                        throw new Error('Transient matcher failure');
                    }
                    return [defOk];
                },
                okScenario
            ),
            /Transient matcher failure/
        );

        // Subsequent call recovers cleanly with exact result
        const recovered = await resolveOutlineStepWithMatcher(
            'val <v>',
            'given',
            async () => [defOk],
            okScenario
        );
        assert.strictEqual(recovered.status, 'resolved');
        assert.strictEqual(recovered.resolvedRowCount, 1);
    });
});
