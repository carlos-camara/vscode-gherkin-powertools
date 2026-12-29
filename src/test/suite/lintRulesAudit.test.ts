import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { GherkinLinter } from '../../linter';
import { AntiPatternEngine } from '../../antiPatternEngine';
import { AntiPatternDiagnosticsManager } from '../../antiPatternDiagnostics';
import { SymbolCache } from '../../cache';
import { WorkspaceGraph } from '../../graph';
import { WorkspaceEventBus } from '../../eventBus';
import { StepAnalyzer } from '../../stepAnalyzer';
import { calculateHealthMetrics } from '../../statistics';
import { DEFAULT_CONFIG, ConfigurationService } from '../../configuration';
import { RULES_REGISTRY, RuleConfigValue, RuleDiagnostic, diagnosticRegistry, antiPatternRegistry } from '../../rules';

type LinterConfig = typeof DEFAULT_CONFIG;

class InMemoryDiagnosticCollection implements vscode.DiagnosticCollection {
    public readonly name: string;
    public readonly items = new Map<string, { uri: vscode.Uri; diagnostics: vscode.Diagnostic[] }>();

    constructor(name: string) {
        this.name = name;
    }

    set(uri: vscode.Uri, diagnostics: readonly vscode.Diagnostic[] | undefined): void;
    set(entries: readonly [vscode.Uri, readonly vscode.Diagnostic[] | undefined][]): void;
    set(
        uriOrEntries: vscode.Uri | readonly [vscode.Uri, readonly vscode.Diagnostic[] | undefined][],
        diagnostics?: readonly vscode.Diagnostic[] | undefined
    ): void {
        if (uriOrEntries instanceof vscode.Uri) {
            const key = uriOrEntries.toString();
            if (diagnostics) {
                this.items.set(key, { uri: uriOrEntries, diagnostics: [...diagnostics] });
            } else {
                this.items.delete(key);
            }
            return;
        }
        for (const [entryUri, entryDiags] of uriOrEntries) {
            this.set(entryUri, entryDiags);
        }
    }

    delete(uri: vscode.Uri): void {
        this.items.delete(uri.toString());
    }

    clear(): void {
        this.items.clear();
    }

    *[Symbol.iterator](): Iterator<[vscode.Uri, readonly vscode.Diagnostic[]]> {
        for (const entry of this.items.values()) {
            yield [entry.uri, entry.diagnostics];
        }
    }

    forEach(
        callback: (uri: vscode.Uri, diagnostics: readonly vscode.Diagnostic[], collection: vscode.DiagnosticCollection) => unknown,
        thisArg?: unknown
    ): void {
        for (const entry of this.items.values()) {
            callback.call(thisArg, entry.uri, entry.diagnostics, this);
        }
    }

    get(uri: vscode.Uri): readonly vscode.Diagnostic[] | undefined {
        return this.items.get(uri.toString())?.diagnostics;
    }

    has(uri: vscode.Uri): boolean {
        return this.items.has(uri.toString());
    }

    dispose(): void {
        this.items.clear();
    }
}

function createFakeDoc(uri: vscode.Uri, text: string, version: number = 1): vscode.TextDocument {
    const lines = text.split(/\r?\n/);
    return {
        uri,
        languageId: 'feature',
        version,
        isClosed: false,
        lineCount: lines.length,
        getText: () => text,
        lineAt: (line: number) => ({ text: lines[line] ?? '' })
    } as unknown as vscode.TextDocument;
}

function createStubConfigService(rulesOverride?: Record<string, RuleConfigValue>): {
    service: ConfigurationService;
    setRules(next: Record<string, RuleConfigValue>): void;
} {
    let config: LinterConfig = {
        ...DEFAULT_CONFIG,
        rules: { ...DEFAULT_CONFIG.rules, ...(rulesOverride || {}) }
    };
    const service = {
        getConfiguration: () => config
    } as unknown as ConfigurationService;
    return {
        service,
        setRules(next: Record<string, RuleConfigValue>) {
            config = { ...DEFAULT_CONFIG, rules: next };
        }
    };
}

function makeFakeStepDef(pattern: string, uriStr: string = 'file:///steps.py', line: number = 0, type: 'given' | 'when' | 'then' | 'step' = 'given'): any {
    return {
        type,
        rawPattern: pattern,
        regex: new RegExp(`^${pattern}$`),
        uri: vscode.Uri.parse(uriStr),
        decoratorRange: new vscode.Range(line, 0, line, pattern.length + 10),
        evaluable: true
    };
}

suite('Comprehensive Lint Rules & False-Positive Audit Test Suite', function () {
    this.timeout(10000);

    let sandbox: sinon.SinonSandbox;
    let origCreateDiagnosticCollection: typeof vscode.languages.createDiagnosticCollection;
    let collections: Map<string, InMemoryDiagnosticCollection>;
    let tmpDir: string;

    setup(() => {
        sandbox = sinon.createSandbox();
        diagnosticRegistry.clear();
        antiPatternRegistry.clear();
        collections = new Map();
        origCreateDiagnosticCollection = vscode.languages.createDiagnosticCollection;
        (vscode.languages as unknown as { createDiagnosticCollection: (name?: string) => vscode.DiagnosticCollection }).createDiagnosticCollection = (name?: string) => {
            const key = name || `col-${collections.size}`;
            const col = new InMemoryDiagnosticCollection(key);
            collections.set(key, col);
            return col;
        };
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-lint-audit-'));
    });

    teardown(() => {
        sandbox.restore();
        (vscode.languages as unknown as { createDiagnosticCollection: typeof vscode.languages.createDiagnosticCollection }).createDiagnosticCollection = origCreateDiagnosticCollection;
        diagnosticRegistry.clear();
        antiPatternRegistry.clear();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('All 10 real-time linter rules have positive/negative coverage, exact severities, exact ranges, and alias/off overrides', async () => {
        const cache = new SymbolCache();
        cache.state = 'ready';
        let unsupportedInScope: any[] = [];
        cache.getStepDefinitions = async (stepText) => {
            if (stepText === 'valid step' || stepText === 'value is alpha' || stepText === 'value is beta') {
                return [makeFakeStepDef(stepText)];
            }
            if (stepText === 'ambiguous step') {
                return [makeFakeStepDef('ambiguous (.*)'), makeFakeStepDef('(.*) step')];
            }
            return [];
        };
        cache.getUnsupportedStepDefinitions = async () => unsupportedInScope;

        const { service: configService, setRules } = createStubConfigService();
        const linter = new GherkinLinter(cache, configService);
        const col = collections.get('gherkin')!;

        try {
            // Normal valid baseline passes every rule with zero diagnostics
            const validUri = vscode.Uri.parse('file:///lint-audit/valid.feature');
            const validText = [
                'Feature: Valid Baseline',
                '  Rule: Core behavior',
                '    Background:',
                '      Given valid step',
                '',
                '    Scenario Outline: Parameterized <item>',
                '      Given value is <item>',
                '      Examples:',
                '        | item  |',
                '        | alpha |',
                '        | beta  |'
            ].join('\n');
            await linter.lint(createFakeDoc(validUri, validText, 1));
            assert.strictEqual((col.get(validUri) || []).length, 0, 'Valid baseline must emit 0 diagnostics');

            // 1. syntax-error (cannot be disabled)
            const syntaxUri = vscode.Uri.parse('file:///lint-audit/syntax.feature');
            setRules({ ...DEFAULT_CONFIG.rules, 'syntax-error': 'off' });
            await linter.lint(createFakeDoc(syntaxUri, 'Feature: Broken\n  Scenario: S\n    Given valid step\n    xyzzy_unexpected_token\n', 1));
            const syntaxDiags = col.get(syntaxUri) || [];
            assert.ok(syntaxDiags.some(d => d.code === 'syntax-error' && d.severity === vscode.DiagnosticSeverity.Error), 'syntax-error must remain Error even if configured off');
            setRules({ ...DEFAULT_CONFIG.rules });

            // 2. missing-colon (exact range at end of keyword)
            const colonUri = vscode.Uri.parse('file:///lint-audit/missing-colon.feature');
            await linter.lint(createFakeDoc(colonUri, 'Feature Missing Colon\n  Scenario: S\n    Given valid step\n', 1));
            const colonDiag = (col.get(colonUri) || []).find(d => d.code === 'missing-colon');
            assert.ok(colonDiag, 'Expected missing-colon diagnostic');
            assert.strictEqual(colonDiag.severity, vscode.DiagnosticSeverity.Error);
            assert.strictEqual(colonDiag.range.start.line, 0);
            assert.strictEqual(colonDiag.range.start.character, 7);

            // 3. invalid-keyword (including indented Examples: range fix)
            const kwUri = vscode.Uri.parse('file:///lint-audit/invalid-keyword.feature');
            await linter.lint(createFakeDoc(kwUri, 'Feature: Bad Keyword\n  Examples: Wrong place\n    Given valid step\n', 1));
            const kwDiag = (col.get(kwUri) || []).find(d => d.code === 'invalid-keyword');
            assert.ok(kwDiag, 'Expected invalid-keyword for misplaced Examples:');
            assert.strictEqual(kwDiag.severity, vscode.DiagnosticSeverity.Error);
            assert.strictEqual(kwDiag.range.start.line, 1);
            assert.strictEqual(kwDiag.range.start.character, 2, 'Indented misplaced Examples: must start at column 2 (not 0)');
            assert.strictEqual(kwDiag.range.end.character, 11);

            // 4. scenario-with-examples (default warning per RULES_REGISTRY)
            const sweUri = vscode.Uri.parse('file:///lint-audit/scenario-with-examples.feature');
            await linter.lint(createFakeDoc(sweUri, 'Feature: SWE\n  Scenario: Wrong\n    Given valid step\n    Examples:\n      | a |\n      | 1 |\n', 1));
            const sweDiag = (col.get(sweUri) || []).find(d => d.code === 'scenario-with-examples');
            assert.ok(sweDiag, 'Expected scenario-with-examples diagnostic');
            assert.strictEqual(sweDiag.severity, vscode.DiagnosticSeverity.Warning);
            assert.strictEqual(sweDiag.range.start.line, 1);

            // 5. table-inconsistency
            const tableUri = vscode.Uri.parse('file:///lint-audit/table-inconsistency.feature');
            await linter.lint(createFakeDoc(tableUri, 'Feature: Table\n  Scenario: S\n    Given valid step\n      | a | b |\n      | only_one |\n', 1));
            const tableDiag = (col.get(tableUri) || []).find(d => d.code === 'table-inconsistency');
            assert.ok(tableDiag, 'Expected table-inconsistency diagnostic');
            assert.strictEqual(tableDiag.severity, vscode.DiagnosticSeverity.Error);
            assert.strictEqual(tableDiag.range.start.line, 4);

            // 6 & 7. missing-example-column & unused-example-column
            const outlineUri = vscode.Uri.parse('file:///lint-audit/outline-cols.feature');
            await linter.lint(createFakeDoc(outlineUri, [
                'Feature: Outline',
                '  Scenario Outline: Use <missing>',
                '    Given value is <missing>',
                '    Examples:',
                '      | unused |',
                '      | x      |'
            ].join('\n'), 1));
            const outlineDiags = col.get(outlineUri) || [];
            const missingCol = outlineDiags.find(d => d.code === 'missing-example-column');
            const unusedCol = outlineDiags.find(d => d.code === 'unused-example-column');
            assert.ok(missingCol && missingCol.severity === vscode.DiagnosticSeverity.Error, 'Expected error missing-example-column');
            assert.ok(unusedCol && unusedCol.severity === vscode.DiagnosticSeverity.Warning, 'Expected warning unused-example-column');
            assert.strictEqual(unusedCol.range.start.line, 4);

            // 8. undefined-step + alias override (`undefined-steps: 'off'`)
            const undefUri = vscode.Uri.parse('file:///lint-audit/undefined.feature');
            await linter.lint(createFakeDoc(undefUri, 'Feature: Undef\n  Scenario: S\n    Given unknown step\n', 1));
            const undefDiag = (col.get(undefUri) || []).find(d => d.code === 'undefined-step');
            assert.ok(undefDiag && undefDiag.severity === vscode.DiagnosticSeverity.Error, 'Expected default error undefined-step');
            assert.strictEqual(undefDiag.range.start.line, 2);

            setRules({ 'undefined-steps': 'off' });
            await linter.lint(createFakeDoc(undefUri, 'Feature: Undef\n  Scenario: S\n    Given unknown step\n', 2));
            assert.strictEqual((col.get(undefUri) || []).filter(d => d.code === 'undefined-step').length, 0, 'Rule alias undefined-steps: off must disable undefined-step');
            setRules({ ...DEFAULT_CONFIG.rules });

            // 9. ambiguous-step (no arbitrary winner)
            const ambigUri = vscode.Uri.parse('file:///lint-audit/ambiguous.feature');
            await linter.lint(createFakeDoc(ambigUri, 'Feature: Ambig\n  Scenario: S\n    Given ambiguous step\n', 1));
            const ambigDiag = (col.get(ambigUri) || []).find(d => d.code === 'ambiguous-step');
            assert.ok(ambigDiag && ambigDiag.severity === vscode.DiagnosticSeverity.Error, 'Expected error ambiguous-step');
            assert.strictEqual(ambigDiag.range.start.line, 2);

            // 10. unsupported-step-matcher (no false undefined-step certainty)
            unsupportedInScope = [{
                type: 'given',
                matcherType: 'custom',
                customMatcherName: 'fuzzy',
                unsupportedReason: 'unsupported_matcher',
                rawPattern: 'fuzzy step',
                uri: vscode.Uri.parse('file:///steps_custom.py'),
                decoratorRange: new vscode.Range(3, 0, 3, 20)
            }];
            const unsupUri = vscode.Uri.parse('file:///lint-audit/unsupported.feature');
            await linter.lint(createFakeDoc(unsupUri, 'Feature: Unsup\n  Scenario: S\n    Given unknown step\n', 1));
            const unsupDiags = col.get(unsupUri) || [];
            assert.strictEqual(unsupDiags.filter(d => d.code === 'undefined-step').length, 0, 'Must never report false undefined-step when unsupported matchers are in scope');
            const unsupDiag = unsupDiags.find(d => d.code === 'unsupported-step-matcher');
            assert.ok(unsupDiag && unsupDiag.severity === vscode.DiagnosticSeverity.Information, 'Expected info unsupported-step-matcher');
        } finally {
            linter.dispose();
            cache.dispose();
        }
    });

    test('False-positive regression: valid multilingual prose in Feature, Rule, Background, and Scenario descriptions emits zero errors', async () => {
        const cache = new SymbolCache();
        cache.state = 'ready';
        cache.getStepDefinitions = async () => [makeFakeStepDef('.*')];

        const { service: configService } = createStubConfigService();
        const linter = new GherkinLinter(cache, configService);
        const col = collections.get('gherkin')!;

        const samples: Array<{ name: string; text: string }> = [
            {
                name: 'English narrative prose (The, An, Featured, Buttons, Rules, Background details)',
                text: [
                    'Feature: Checkout Billing',
                    '  The billing module processes customer payments.',
                    '  An operator can issue partial refunds at any time.',
                    '  Featured products receive automatic loyalty discounts.',
                    '  Buttons use the accessible primary palette.',
                    '  Rules for VAT calculation depend on country.',
                    '  Background details about invoicing are documented in Wiki.',
                    '',
                    '  Rule: EU VAT calculation',
                    '    The tax engine applies destination-based rates.',
                    '    Example usage is covered in the scenarios below.',
                    '',
                    '    Background:',
                    '      Given tax rates are loaded',
                    '',
                    '    Scenario: Express card checkout',
                    '      The customer already has a saved payment method.',
                    '      An email receipt is sent after capture.',
                    '      Given a saved card',
                    '      When the customer confirms payment',
                    '      Then the receipt is emailed'
                ].join('\n')
            },
            {
                name: 'Spanish prose (Este, En, El, Reglas without false E/Entonces matches)',
                text: [
                    '# language: es',
                    'Característica: Facturación',
                    '  Este módulo calcula impuestos y totales.',
                    '  En esta pantalla se muestran las facturas emitidas.',
                    '  El usuario puede exportar cada documento en PDF.',
                    '  Reglas fiscales vigentes para Europa.',
                    '',
                    '  Regla: Cálculo de IVA',
                    '    Este cálculo usa el tipo estándar.',
                    '',
                    '    Antecedentes:',
                    '      Dado que existen tipos de IVA configurados',
                    '',
                    '    Escenario: Calcular factura',
                    '      En este caso se usa un importe positivo.',
                    '      Dado un importe de 100',
                    '      Cuando calculo el impuesto',
                    '      Entonces el total es 121'
                ].join('\n')
            },
            {
                name: 'French prose (Les, Un, Pour, Règles)',
                text: [
                    '# language: fr',
                    'Fonctionnalité: Facturation',
                    '  Les factures sont générées automatiquement.',
                    '  Un utilisateur peut télécharger le reçu.',
                    '  Pour chaque commande validée un numéro unique est créé.',
                    '',
                    '  Règle: TVA européenne',
                    '    Contexte:',
                    '      Soit les taux de TVA configurés',
                    '',
                    '    Scénario: Calculer la facture',
                    '      Quand je calcule la facture',
                    '      Alors le total est affiché'
                ].join('\n')
            },
            {
                name: 'German prose (Die, Ein, Regeln, Da)',
                text: [
                    '# language: de',
                    'Funktionalität: Abrechnung',
                    '  Die Berechnung erfolgt automatisch.',
                    '  Ein Benutzer kann Rechnungen prüfen.',
                    '  Da alle Beträge in Euro sind entfällt eine Umrechnung.',
                    '  Regeln für die Steuer gelten europaweit.',
                    '',
                    '  Regel: Mehrwertsteuer',
                    '    Grundlage:',
                    '      Angenommen Steuersätze sind geladen',
                    '',
                    '    Szenario: Rechnung prüfen',
                    '      Wenn ich die Rechnung prüfe',
                    '      Dann ist der Gesamtbetrag korrekt'
                ].join('\n')
            }
        ];

        try {
            for (let i = 0; i < samples.length; i++) {
                const uri = vscode.Uri.parse(`file:///lint-audit/prose-${i}.feature`);
                await linter.lint(createFakeDoc(uri, samples[i].text, 1));
                const diags = col.get(uri) || [];
                assert.strictEqual(
                    diags.length,
                    0,
                    `Expected 0 false positives for "${samples[i].name}", got: ${diags.map(d => `${d.code}@L${d.range.start.line}:${d.message}`).join(' | ')}`
                );
            }
        } finally {
            linter.dispose();
            cache.dispose();
        }
    });

    test('All anti-pattern rules have positive/negative coverage, aligned default severities, exact line ranges, and multi-root isolation', async () => {
        const engine = new AntiPatternEngine();
        const cache = new SymbolCache();
        const graph = new WorkspaceGraph(cache);

        // Verify every rule in RULES_REGISTRY matches DEFAULT_CONFIG.rules
        for (const [ruleId, def] of Object.entries(RULES_REGISTRY)) {
            if (def.enabledByDefault) {
                assert.strictEqual(
                    DEFAULT_CONFIG.rules[ruleId],
                    def.defaultSeverity,
                    `DEFAULT_CONFIG.rules['${ruleId}'] must match RULES_REGISTRY.defaultSeverity`
                );
            }
        }

        // 1. Positive (clean) metrics produce 0 findings across all rules
        const cleanMetrics = await calculateHealthMetrics(graph, cache);
        assert.strictEqual(engine.generateAntiPatterns(graph, cleanMetrics, {}).length, 0);

        // 2. Oversized Feature reports exact Feature line (not 0), Oversized Scenario, Excessive Tags (default info),
        //    Inconsistent Formatting (spaces + tabs, default info, exact step line in affectedItems),
        //    Duplicated Steps, Unused Steps, Ambiguous Step Definition (1-based .feature trigger line), Unsupported Step Matcher
        const featUri = 'file:///lint-audit/ap/heavy.feature';
        const pyUriA = 'file:///lint-audit/ap/steps_a.py';
        const pyUriB = 'file:///lint-audit/ap/steps_b.py';

        graph.setNodeForTest({
            id: 'feat1',
            type: 'Feature',
            uri: featUri,
            line: 5,
            name: 'Heavy Feature',
            tags: ['@t1', '@t2', '@t3', '@t4', '@t5', '@t6'],
            children: ['scen1']
        } as any);
        graph.setNodeForTest({
            id: 'scen1',
            type: 'Scenario',
            uri: featUri,
            line: 8,
            name: 'Heavy Scenario',
            tags: ['@s1', '@s2', '@s3', '@s4', '@s5', '@s6'],
            steps: ['st1'],
            examples: [],
            parent: 'feat1'
        } as any);
        graph.setNodeForTest({
            id: 'st1',
            type: 'Step',
            uri: featUri,
            line: 10,
            keyword: 'Given',
            text: 'trailing tab step\t',
            parent: 'scen1'
        } as any);
        graph.setNodeForTest({
            id: 'def-unsup',
            type: 'StepDefinition',
            uri: pyUriA,
            line: 12,
            pattern: 'DYNAMIC_VAR',
            matcherType: 'parse',
            semanticType: 'given',
            evaluable: false,
            unsupportedReason: 'dynamic_expression',
            usages: []
        } as any);

        const syntheticMetrics = {
            ...cleanMetrics,
            largestFeatures: [{ uri: featUri, name: 'Heavy Feature', size: 55, line: 5 }],
            largestScenarios: [{ uri: featUri, line: 8, name: 'Heavy Scenario', size: 20 }],
            stepAnalysis: {
                totalStepDefs: 4,
                unusedSteps: [{ stepDef: { uri: pyUriA, line: 3, pattern: 'unused step' } as any }],
                duplicatedSteps: [{
                    matcherType: 'parse',
                    pattern: 'dup step',
                    semanticType: 'given' as const,
                    stepDefs: [
                        { uri: pyUriA, line: 6 } as any,
                        { uri: pyUriB, line: 9 } as any
                    ]
                }],
                ambiguousSteps: [{
                    step: { uri: featUri, line: 10, keyword: 'Given', text: 'colliding step' } as any,
                    matchingDefs: [
                        { uri: pyUriA, line: 1, pattern: 'colliding (.*)' } as any,
                        { uri: pyUriB, line: 2, pattern: '(.*) step' } as any
                    ]
                }]
            }
        };

        // Run with empty overrides to verify true rule default severities match RULES_REGISTRY
        const findings = engine.generateAntiPatterns(graph, syntheticMetrics, {});

        const oversizedFeat = findings.find(f => f.id === 'oversized-feature');
        assert.ok(oversizedFeat && oversizedFeat.severity === 'info');
        assert.strictEqual(oversizedFeat.affectedItems?.[0].line, 5, 'OversizedFeatureRule must point to actual Feature line');

        const oversizedScen = findings.find(f => f.id === 'oversized-scenario');
        assert.ok(oversizedScen && oversizedScen.severity === 'warning');
        assert.strictEqual(oversizedScen.affectedItems?.[0].line, 8);

        const tagsFindings = findings.filter(f => f.id === 'excessive-tags');
        assert.strictEqual(tagsFindings.length, 2);
        assert.ok(tagsFindings.every(f => f.severity === 'info'), 'ExcessiveTagsRule defaultSeverity must match RULES_REGISTRY (info)');

        const fmtFinding = findings.find(f => f.id === 'inconsistent-formatting');
        assert.ok(fmtFinding && fmtFinding.severity === 'info', 'InconsistentFormattingRule defaultSeverity must match RULES_REGISTRY (info)');
        assert.strictEqual(fmtFinding.affectedItems?.[0].line, 10, 'InconsistentFormattingRule must report exact offending step line');

        const dupFinding = findings.find(f => f.id === 'duplicated-steps');
        assert.ok(dupFinding && dupFinding.severity === 'error');

        const unusedFinding = findings.find(f => f.id === 'unused-steps');
        assert.ok(unusedFinding && unusedFinding.severity === 'info');

        const ambigDefFinding = findings.find(f => f.id === 'ambiguous-step-definition');
        assert.ok(ambigDefFinding && ambigDefFinding.severity === 'error');
        const triggerSubItem = ambigDefFinding.affectedItems?.[0].subItems?.find(s => s.label.startsWith('[Trigger]'));
        assert.strictEqual(triggerSubItem?.line, 10, '.feature trigger step line must stay 1-indexed without +1 drift');

        const unsupDefFinding = findings.find(f => f.id === 'unsupported-step-matcher');
        assert.ok(unsupDefFinding && unsupDefFinding.severity === 'info');
        assert.strictEqual(unsupDefFinding.affectedItems?.[0].line, 13);

        // 3. Multi-root StepAnalyzer isolation: identical patterns in two workspace roots must NOT report false duplicated-steps or ambiguous-step
        const rootA = path.join(tmpDir, 'root-a');
        const rootB = path.join(tmpDir, 'root-b');
        fs.mkdirSync(rootA, { recursive: true });
        fs.mkdirSync(rootB, { recursive: true });
        const rootAUri = vscode.Uri.file(rootA);
        const rootBUri = vscode.Uri.file(rootB);

        const origFolders = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders');
        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            get: () => [
                { uri: rootAUri, name: 'root-a', index: 0 },
                { uri: rootBUri, name: 'root-b', index: 1 }
            ],
            configurable: true
        });
        try {
            const multiCache = new SymbolCache();
            multiCache.state = 'ready';
            const stepAUri = vscode.Uri.file(path.join(rootA, 'steps', 'common.py'));
            const stepBUri = vscode.Uri.file(path.join(rootB, 'steps', 'common.py'));
            const featAUri = vscode.Uri.file(path.join(rootA, 'features', 'a.feature'));

            multiCache.getStepDefinitions = async (_text, _type, scopeUri) => {
                if (scopeUri && scopeUri.toString().toLowerCase().includes('root-a')) {
                    return [makeFakeStepDef('shared login', stepAUri.toString(), 0)];
                }
                return [
                    makeFakeStepDef('shared login', stepAUri.toString(), 0),
                    makeFakeStepDef('shared login', stepBUri.toString(), 0)
                ];
            };

            const multiGraph = new WorkspaceGraph(multiCache);
            multiGraph.setNodeForTest({
                id: 'def-a', type: 'StepDefinition', uri: stepAUri.toString(), line: 0,
                pattern: 'shared login', matcherType: 'parse', semanticType: 'given', evaluable: true, usages: ['s-a']
            } as any);
            multiGraph.setNodeForTest({
                id: 'def-b', type: 'StepDefinition', uri: stepBUri.toString(), line: 0,
                pattern: 'shared login', matcherType: 'parse', semanticType: 'given', evaluable: true, usages: ['s-b']
            } as any);
            // Two non-evaluable dynamic definitions in the same root must not claim duplicated-steps either
            multiGraph.setNodeForTest({
                id: 'def-dyn-1', type: 'StepDefinition', uri: stepAUri.toString(), line: 5,
                pattern: 'DYNAMIC_EXPR', matcherType: 'parse', semanticType: 'given', evaluable: false, usages: []
            } as any);
            multiGraph.setNodeForTest({
                id: 'def-dyn-2', type: 'StepDefinition', uri: stepAUri.toString(), line: 9,
                pattern: 'DYNAMIC_EXPR', matcherType: 'parse', semanticType: 'given', evaluable: false, usages: []
            } as any);
            multiGraph.setNodeForTest({
                id: 's-a', type: 'Step', uri: featAUri.toString(), line: 3,
                keyword: 'Given', text: 'shared login', semanticType: 'given', definitionId: 'def-a'
            } as any);

            const analysis = await new StepAnalyzer(multiGraph, multiCache).analyze();
            assert.strictEqual(analysis.duplicatedSteps.length, 0, 'Cross-root identical patterns and non-evaluable dynamic decorators must not report duplicated-steps');
            assert.strictEqual(analysis.ambiguousSteps.length, 0, 'StepAnalyzer must pass step scopeUri so cross-root definitions do not cause false ambiguous-step');
            assert.strictEqual(analysis.unusedSteps.length, 0, 'Non-evaluable dynamic definitions must never be flagged as unused-steps');

            multiGraph.dispose();
            multiCache.dispose();
        } finally {
            if (origFolders) {
                Object.defineProperty(vscode.workspace, 'workspaceFolders', origFolders);
            } else {
                delete (vscode.workspace as unknown as { workspaceFolders?: unknown }).workspaceFolders;
            }
            graph.dispose();
            cache.dispose();
        }
    });

    test('Suppression & failure paths: suppressions silence linter and anti-pattern rules except syntax-error, and corrupt suppression files recover cleanly', async () => {
        const wsRoot = path.join(tmpDir, 'sup-ws');
        fs.mkdirSync(wsRoot, { recursive: true });
        const wsRootUri = vscode.Uri.file(wsRoot);
        const featurePath = path.join(wsRoot, 'suppressed.feature');
        const featureUri = vscode.Uri.file(featurePath);
        const suppressionsPath = path.join(wsRoot, '.gherkin-pt-suppressions.json');

        const origFolders = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders');
        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            get: () => [{ uri: wsRootUri, name: 'sup-ws', index: 0 }],
            configurable: true
        });

        const bus = new WorkspaceEventBus();
        const cache = new SymbolCache();
        cache.state = 'ready';
        cache.getStepDefinitions = async () => [];
        const graph = new WorkspaceGraph(cache);
        const { service: configService } = createStubConfigService();

        const linter = new GherkinLinter(cache, configService);
        linter.setEventBus(bus);
        const apManager = new AntiPatternDiagnosticsManager(graph, cache, bus, configService);

        const linterCol = collections.get('gherkin')!;
        const apCol = collections.get('gherkin-antipatterns')!;

        try {
            // 1. Corrupt suppression JSON fails safely without crashing or dropping diagnostics
            fs.writeFileSync(suppressionsPath, '{ invalid json', 'utf8');
            const doc = createFakeDoc(featureUri, 'Feature: Sup\n  Scenario: S\n    Given missing step\n', 1);
            await linter.lint(doc);
            assert.strictEqual((linterCol.get(featureUri) || []).filter(d => d.code === 'undefined-step').length, 1);

            // 2. Valid suppression silences undefined-step on this step and oversized-scenario on anti-patterns,
            //    while syntax-error can NEVER be suppressed
            fs.writeFileSync(suppressionsPath, JSON.stringify([
                { ruleId: 'undefined-step', uri: 'suppressed.feature', scopeType: 'step', scopeValue: 'missing step', reason: 'Intentional test' },
                { ruleId: 'syntax-error', uri: 'suppressed.feature', reason: 'Attempt to suppress syntax error' },
                { ruleId: 'oversized-scenario', uri: 'suppressed.feature', scopeType: 'scenario', scopeValue: 'S', reason: 'Legacy scenario' }
            ], null, 2), 'utf8');
            bus.publish({ type: 'suppressionsChanged' });

            await linter.lint(createFakeDoc(featureUri, 'Feature: Sup\n  Scenario: S\n    Given missing step\n', 2));
            assert.strictEqual(
                (linterCol.get(featureUri) || []).filter(d => d.code === 'undefined-step').length,
                0,
                'Suppressed undefined-step must be silenced by GherkinLinter'
            );

            await linter.lint(createFakeDoc(featureUri, 'Feature: Sup\n  Scenario: S\n    Given missing step\n    xyzzy_unexpected_token\n', 3));
            assert.ok(
                (linterCol.get(featureUri) || []).some(d => d.code === 'syntax-error'),
                'syntax-error must never be suppressed'
            );

            // AntiPatternDiagnosticsManager respects suppression for oversized-scenario
            (apManager as unknown as { engine: { generateAntiPatterns: () => unknown[] } }).engine.generateAntiPatterns = () => [{
                id: 'oversized-scenario',
                title: 'Oversized Scenario',
                category: 'Reliability',
                explanation: 'Too many steps',
                rationale: 'Split',
                suggestedFix: 'Split',
                severity: 'warning',
                affectedFiles: [featureUri.toString()],
                affectedItems: [{ uri: featureUri.toString(), line: 2, scopeType: 'scenario', scopeValue: 'S' }]
            }];
            await (apManager as unknown as { runAnalysis: () => Promise<void> }).runAnalysis();
            assert.strictEqual((apCol.get(featureUri) || []).length, 0, 'Suppressed oversized-scenario must be filtered by AntiPatternDiagnosticsManager');
        } finally {
            apManager.dispose();
            linter.dispose();
            graph.dispose();
            cache.dispose();
            bus.dispose();
            if (origFolders) {
                Object.defineProperty(vscode.workspace, 'workspaceFolders', origFolders);
            } else {
                delete (vscode.workspace as unknown as { workspaceFolders?: unknown }).workspaceFolders;
            }
        }
    });

    test('Multi-word missing-colon ranges cover full keyword, common prose words and non-placeholder angle brackets avoid false positives, and trailing table comments are not mislabeled as missing closing pipe', async () => {
        const cache = new SymbolCache();
        cache.state = 'ready';
        (cache as unknown as { initPromise: Promise<void> }).initPromise = Promise.resolve();
        const col = new InMemoryDiagnosticCollection('lint-audit-extra');
        const linter = new GherkinLinter(cache, createStubConfigService().service);
        (linter as unknown as { diagnosticCollection: vscode.DiagnosticCollection }).diagnosticCollection = col;

        try {
            // 1. Multi-word `Scenario Outline My Test` produces exact replacement covering full keyword
            const multiWordUri = vscode.Uri.parse('file:///lint-audit/multiword-colon.feature');
            await linter.lint(createFakeDoc(multiWordUri, 'Feature: MW\n  Scenario Outline My Test\n    Given a\n', 1));
            const multiDiags = (col.get(multiWordUri) || []) as RuleDiagnostic[];
            const missingColon = multiDiags.find(d => d.code === 'missing-colon');
            assert.ok(missingColon, 'Expected missing-colon on Scenario Outline without colon');
            const lineText = '  Scenario Outline My Test';
            const replaced =
                lineText.slice(0, missingColon.range.start.character) +
                String(missingColon.actionPayload?.replacementText ?? '') +
                lineText.slice(missingColon.range.end.character);
            assert.strictEqual(replaced, '  Scenario Outline: My Test', 'Applying missing-colon fix must not duplicate "Outline"');

            // 2. Common English prose words in descriptions do not trigger false invalid-keyword/missing-colon
            const proseUri = vscode.Uri.parse('file:///lint-audit/common-prose.feature');
            await linter.lint(
                createFakeDoc(
                    proseUri,
                    [
                        'Feature: Prose Check',
                        '  Scenarios in this suite validate payments.',
                        '  They cover normal and failure paths.',
                        '  Role permissions and fixture states are checked.',
                        '  Sample payloads are kept minimal.',
                        '',
                        '  Scenario Outline: Email & Markup',
                        '    Given notify <noreply@example.com> with <b><user></b>',
                        '    Examples:',
                        '      | user  |',
                        '      | alice |',
                        ''
                    ].join('\n'),
                    1
                )
            );
            const proseDiags = col.get(proseUri) || [];
            assert.strictEqual(
                proseDiags.filter(d => d.code === 'invalid-keyword' || d.code === 'missing-colon').length,
                0,
                `Common prose words must not emit keyword errors: ${proseDiags.map(d => d.message).join(' | ')}`
            );
            assert.strictEqual(
                proseDiags.filter(d => d.code === 'missing-example-column' && (d.message.includes('noreply@example.com') || d.message.includes('/b'))).length,
                0,
                'Emails and closing HTML tags in Scenario Outline steps must not emit missing-example-column'
            );

            // 3. Inconsistent table row ending with `| # comment` is not mislabeled as missing closing pipe
            const tableCommentUri = vscode.Uri.parse('file:///lint-audit/table-comment.feature');
            await linter.lint(
                createFakeDoc(
                    tableCommentUri,
                    [
                        'Feature: Table Comment',
                        '  Scenario: S',
                        '    Given items:',
                        '      | a | b |',
                        '      | 1 | # trailing comment',
                        ''
                    ].join('\n'),
                    1
                )
            );
            const tableDiag = (col.get(tableCommentUri) || []).find(d => d.code === 'table-inconsistency');
            assert.ok(tableDiag, 'Expected table-inconsistency diagnostic');
            assert.strictEqual(
                tableDiag.message.includes('missing a closing pipe'),
                false,
                'Row ending with `| # comment` already has a closing pipe and must not be mislabeled'
            );
        } finally {
            linter.dispose();
            cache.dispose();
        }
    });
});
