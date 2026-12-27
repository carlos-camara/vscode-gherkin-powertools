import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { parseGherkin } from '../../parser';
import { ConfigurationService } from '../../configuration';
import { GherkinFormattingEditProvider } from '../../formatter';
import { GherkinCodeActionProvider } from '../../codeAction';
import { diagnosticRegistry, RuleDiagnostic } from '../../rules';
import {
    PytestBddEditorIntelligenceService,
    buildPytestBddQuickFixStub
} from '../../frameworks/pytestBddEditorService';

const REPO_ROOT = path.resolve(__dirname, '../../../');
const PYTEST_BDD_FIXTURE_ROOT = path.join(
    REPO_ROOT,
    'src',
    'test',
    'fixtures',
    'python-bdd',
    'pytest_bdd_project'
);

suite('pytest-bdd Editor Intelligence & Diagnostics Integration', () => {
    const tempDirs: string[] = [];
    const disposables: vscode.Disposable[] = [];

    function makeTempProject(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    function writeFile(root: string, rel: string, content: string): string {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
        return full;
    }

    function createTextDocument(
        uri: vscode.Uri,
        languageId: string,
        content: string
    ): vscode.TextDocument {
        const lines = content.split(/\r?\n/);
        return {
            uri,
            fileName: uri.fsPath,
            isUntitled: false,
            languageId,
            version: 1,
            isDirty: false,
            isClosed: false,
            eol: vscode.EndOfLine.LF,
            lineCount: lines.length,
            getText(range?: vscode.Range): string {
                if (!range) {
                    return content;
                }
                const startLine = Math.max(0, Math.min(range.start.line, lines.length - 1));
                const endLine = Math.max(startLine, Math.min(range.end.line, lines.length - 1));
                if (startLine === endLine) {
                    return lines[startLine].slice(range.start.character, range.end.character);
                }
                const middle = lines.slice(startLine + 1, endLine);
                return [
                    lines[startLine].slice(range.start.character),
                    ...middle,
                    lines[endLine].slice(0, range.end.character)
                ].join('\n');
            },
            lineAt(lineOrPos: number | vscode.Position): vscode.TextLine {
                const idx = typeof lineOrPos === 'number' ? lineOrPos : lineOrPos.line;
                const text = lines[idx] ?? '';
                const firstNonWs = text.search(/\S/);
                return {
                    lineNumber: idx,
                    text,
                    range: new vscode.Range(idx, 0, idx, text.length),
                    rangeIncludingLineBreak: new vscode.Range(idx, 0, idx, text.length),
                    firstNonWhitespaceCharacterIndex: firstNonWs === -1 ? text.length : firstNonWs,
                    isEmptyOrWhitespace: firstNonWs === -1
                };
            },
            offsetAt(pos: vscode.Position): number {
                let offset = 0;
                for (let i = 0; i < pos.line && i < lines.length; i++) {
                    offset += lines[i].length + 1;
                }
                return offset + pos.character;
            },
            positionAt(offset: number): vscode.Position {
                let rem = offset;
                for (let i = 0; i < lines.length; i++) {
                    if (rem <= lines[i].length) {
                        return new vscode.Position(i, rem);
                    }
                    rem -= lines[i].length + 1;
                }
                const last = Math.max(0, lines.length - 1);
                return new vscode.Position(last, (lines[last] ?? '').length);
            },
            validateRange: (r: vscode.Range) => r,
            validatePosition: (p: vscode.Position) => p,
            getWordRangeAtPosition: () => undefined,
            save: async () => true
        } as unknown as vscode.TextDocument;
    }

    function openFixtureDoc(filePath: string, languageId: string): vscode.TextDocument {
        return createTextDocument(
            vscode.Uri.file(filePath),
            languageId,
            fs.readFileSync(filePath, 'utf8')
        );
    }

    teardown(() => {
        while (disposables.length > 0) {
            disposables.pop()!.dispose();
        }
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('provides completion, hover, definition, references, and zero false diagnostics on real pytest_bdd_project fixture', async () => {
        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);

        const rootUri = vscode.Uri.file(PYTEST_BDD_FIXTURE_ROOT);
        const nestedFeatureUri = vscode.Uri.file(
            path.join(PYTEST_BDD_FIXTURE_ROOT, 'features', 'nested_scope.feature')
        );
        const coreFeatureUri = vscode.Uri.file(
            path.join(PYTEST_BDD_FIXTURE_ROOT, 'features', 'core_parity.feature')
        );
        const outlinesFeatureUri = vscode.Uri.file(
            path.join(PYTEST_BDD_FIXTURE_ROOT, 'features', 'outlines_and_duplicates.feature')
        );

        // 1. Routing detects pytest-bdd statically with high confidence
        const routing = await service.resolveRoutingForUri(nestedFeatureUri, undefined, {
            overrideRootUri: rootUri
        });
        assert.strictEqual(routing.decision, 'pytest-bdd');
        if (routing.decision !== 'pytest-bdd') {
            return;
        }
        assert.strictEqual(routing.confidence, 'high');

        const nestedDoc = openFixtureDoc(nestedFeatureUri.fsPath, 'feature');
        const coreDoc = openFixtureDoc(coreFeatureUri.fsPath, 'feature');
        const outlinesDoc = openFixtureDoc(outlinesFeatureUri.fsPath, 'feature');

        // 2. Completion in nested_scope.feature sees ONLY nested conftest Given step (no sibling core_parity leak!)
        const nestedGivenItems = await service.provideCompletions(
            nestedDoc,
            new vscode.Position(4, 10),
            'given',
            '',
            routing.snapshot
        );
        const nestedLabels = nestedGivenItems.map(i => String(i.label));
        assert.ok(nestedLabels.includes('the scoped account tier is resolved'));
        assert.ok(
            !nestedLabels.includes('the parity ledger is initialized'),
            'Sibling test_core_parity.py steps must NOT leak into nested_scope.feature completion'
        );

        // 3. Completion in core_parity.feature preserves literal `{raw_braces}` verbatim and builds parse snippets
        const coreGivenItems = await service.provideCompletions(
            coreDoc,
            new vscode.Position(7, 10),
            'given',
            '',
            routing.snapshot
        );
        const literalItem = coreGivenItems.find(i => String(i.label) === 'a literal step with {raw_braces}');
        assert.ok(literalItem, 'Expected literal step with {raw_braces} in completion');
        assert.strictEqual(literalItem.insertText, 'a literal step with {raw_braces}');
        assert.ok(String(literalItem.detail).includes('pytest-bdd · literal'));

        const parseItem = coreGivenItems.find(i => String(i.label).includes('a parse user "<name>"'));
        assert.ok(parseItem, 'Expected parsers.parse snippet in completion');
        assert.ok(parseItem.insertText instanceof vscode.SnippetString);
        assert.ok(String(parseItem.detail).includes('pytest-bdd · parse'));

        // 4. Hover on Scenario header + Given step + Then step in nested_scope.feature
        const scenarioHeaderHover = await service.provideHover(
            nestedDoc,
            new vscode.Position(3, 12),
            routing.snapshot
        );
        assert.ok(scenarioHeaderHover);
        const scenarioHoverText = (scenarioHeaderHover.contents[0] as vscode.MarkdownString).value;
        assert.ok(scenarioHoverText.includes('test_nested_conftest_override'));

        const givenHover = await service.provideHover(
            nestedDoc,
            new vscode.Position(4, 15),
            routing.snapshot
        );
        assert.ok(givenHover);
        const givenHoverText = (givenHover.contents[0] as vscode.MarkdownString).value;
        assert.ok(givenHoverText.includes('step_resolve_nested_tier'));
        assert.ok(givenHoverText.includes('resolved_tier'));

        const thenHover = await service.provideHover(
            nestedDoc,
            new vscode.Position(5, 15),
            routing.snapshot
        );
        assert.ok(thenHover);
        const thenHoverText = (thenHover.contents[0] as vscode.MarkdownString).value;
        assert.ok(thenHoverText.includes('step_check_resolved_tier'));
        assert.ok(thenHoverText.includes('pytest-bdd · parse'));

        // 5. Go to Definition on Scenario header and steps
        const scenarioDefLocs = await service.provideDefinition(
            nestedDoc,
            new vscode.Position(3, 12),
            routing.snapshot
        );
        assert.ok(scenarioDefLocs && scenarioDefLocs.length === 1);
        assert.ok(scenarioDefLocs[0].uri.fsPath.replace(/\\/g, '/').endsWith('tests/nested/test_nested_scope.py'));

        const givenDefLocs = await service.provideDefinition(
            nestedDoc,
            new vscode.Position(4, 15),
            routing.snapshot
        );
        assert.ok(givenDefLocs && givenDefLocs.length === 1);
        assert.ok(givenDefLocs[0].uri.fsPath.replace(/\\/g, '/').endsWith('tests/nested/conftest.py'));

        // 6. Find References from Python conftest.py step decorator -> finds nested_scope.feature usage
        const nestedConftestDoc = openFixtureDoc(
            path.join(PYTEST_BDD_FIXTURE_ROOT, 'tests', 'nested', 'conftest.py'),
            'python'
        );
        const pyRefs = await service.provideReferences(
            nestedConftestDoc,
            new vscode.Position(9, 10),
            { includeDeclaration: true },
            routing.snapshot
        );
        assert.ok(pyRefs && pyRefs.length === 2);
        assert.ok(pyRefs.some(loc => loc.uri.fsPath.replace(/\\/g, '/').endsWith('tests/nested/conftest.py')));
        assert.ok(pyRefs.some(loc => loc.uri.fsPath.replace(/\\/g, '/').endsWith('features/nested_scope.feature')));

        // 7. Diagnostics across all 3 committed features: zero undefined-step and zero ambiguous-step
        for (const doc of [nestedDoc, coreDoc, outlinesDoc]) {
            const parsed = await parseGherkin(doc.getText());
            assert.ok(parsed.document);
            const diags: vscode.Diagnostic[] = [];
            await service.provideStepDiagnostics(doc, parsed.document, routing, diags);
            const stepIssues = diags.filter(
                d => d instanceof RuleDiagnostic && (d.ruleId === 'undefined-step' || d.ruleId === 'ambiguous-step')
            );
            assert.strictEqual(
                stepIssues.length,
                0,
                `Expected 0 step errors in ${path.basename(doc.uri.fsPath)}, got: ${stepIssues.map(d => d.message).join('; ')}`
            );
        }
    });

    test('handles same feature in mixed Behave and pytest-bdd project via ownership ambiguity and explicit overrides', async () => {
        const root = makeTempProject('gherkin-mixed-fw-');
        writeFile(root, 'behave.ini', '[behave]\npaths = features\n');
        writeFile(root, 'pyproject.toml', '[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n');
        const featPath = writeFile(
            root,
            'features/shared.feature',
            'Feature: Shared\n  Scenario: Dual run\n    Given a shared step\n'
        );
        writeFile(
            root,
            'features/steps/behave_steps.py',
            'from behave import given\n@given("a shared step")\ndef step_impl(context): pass\n'
        );
        writeFile(
            root,
            'tests/test_shared.py',
            'from pytest_bdd import given, scenarios\nscenarios("shared.feature")\n@given("a shared step")\ndef step_py(): pass\n'
        );

        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);
        const rootUri = vscode.Uri.file(root);
        const featUri = vscode.Uri.file(featPath);
        const featDoc = openFixtureDoc(featPath, 'feature');

        // 1. Auto mode with both frameworks present -> ambiguous, NEVER silently falls back to false Behave errors
        const autoRouting = await service.resolveRoutingForUri(featUri, undefined, {
            overrideRootUri: rootUri,
            explicitFrameworkOverride: 'auto'
        });
        assert.strictEqual(autoRouting.decision, 'ambiguous');
        if (autoRouting.decision === 'ambiguous') {
            const parsed = await parseGherkin(featDoc.getText());
            const diags: vscode.Diagnostic[] = [];
            await service.provideStepDiagnostics(featDoc, parsed.document!, autoRouting, diags);
            assert.strictEqual(diags.length, 1);
            assert.strictEqual((diags[0] as RuleDiagnostic).ruleId, 'framework-ownership-ambiguous');
            assert.strictEqual(diags[0].severity, vscode.DiagnosticSeverity.Information);
        }

        // 2. Explicit Behave override routes cleanly to Behave
        const behaveRouting = await service.resolveRoutingForUri(featUri, undefined, {
            overrideRootUri: rootUri,
            explicitFrameworkOverride: 'behave'
        });
        assert.strictEqual(behaveRouting.decision, 'behave');

        // 3. Explicit pytest-bdd override routes cleanly to pytest-bdd
        const pytestRouting = await service.resolveRoutingForUri(featUri, undefined, {
            overrideRootUri: rootUri,
            explicitFrameworkOverride: 'pytest-bdd'
        });
        assert.strictEqual(pytestRouting.decision, 'pytest-bdd');
    });

    test('never emits false definitive undefined diagnostics for unbound features or custom/dynamic parsers, and offers pytest-bdd quick fixes', async () => {
        const root = makeTempProject('gherkin-pytest-uncertain-');
        writeFile(root, 'pyproject.toml', '[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n');
        const unboundPath = writeFile(
            root,
            'features/orphan.feature',
            'Feature: Orphan\n  Scenario: Unbound case\n    Given an orphan step\n'
        );
        const customPath = writeFile(
            root,
            'features/custom_parser.feature',
            'Feature: Custom\n  Scenario: Custom step\n    Given handled by custom parser\n'
        );
        const missingPath = writeFile(
            root,
            'features/missing_step.feature',
            'Feature: Missing\n  Scenario: Real missing\n    When this step truly does not exist\n'
        );
        const testCustomPath = writeFile(
            root,
            'tests/test_custom.py',
            `from pytest_bdd import given, scenarios
scenarios("custom_parser.feature")

@given(MyCustomParser("handled by %x%"))
def step_custom():
    pass
`
        );
        const testMissingPath = writeFile(
            root,
            'tests/test_missing.py',
            `from pytest_bdd import scenarios
scenarios("missing_step.feature")
`
        );
        assert.ok(testCustomPath && testMissingPath);

        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);
        const rootUri = vscode.Uri.file(root);

        // 1. Unbound feature -> single Information diagnostic, zero undefined-step warnings
        const unboundDoc = openFixtureDoc(unboundPath, 'feature');
        const unboundRouting = await service.resolveRoutingForUri(unboundDoc.uri, undefined, {
            overrideRootUri: rootUri,
            explicitFrameworkOverride: 'pytest-bdd'
        });
        assert.strictEqual(unboundRouting.decision, 'pytest-bdd');
        if (unboundRouting.decision === 'pytest-bdd') {
            const parsed = await parseGherkin(unboundDoc.getText());
            const diags: vscode.Diagnostic[] = [];
            await service.provideStepDiagnostics(unboundDoc, parsed.document!, unboundRouting, diags);
            assert.strictEqual(diags.length, 1);
            assert.strictEqual((diags[0] as RuleDiagnostic).ruleId, 'pytest-bdd-unbound-feature');
            assert.strictEqual(diags[0].severity, vscode.DiagnosticSeverity.Information);
        }

        // 2. Bound feature with custom parser -> Information unsupported-step-matcher (NEVER undefined-step)
        const customDoc = openFixtureDoc(customPath, 'feature');
        if (unboundRouting.decision === 'pytest-bdd') {
            const parsed = await parseGherkin(customDoc.getText());
            const diags: vscode.Diagnostic[] = [];
            await service.provideStepDiagnostics(customDoc, parsed.document!, unboundRouting, diags);
            assert.strictEqual(diags.length, 1);
            assert.strictEqual((diags[0] as RuleDiagnostic).ruleId, 'unsupported-step-matcher');
            assert.strictEqual(diags[0].severity, vscode.DiagnosticSeverity.Information);

            const customHover = await service.provideHover(
                customDoc,
                new vscode.Position(2, 12),
                unboundRouting.snapshot
            );
            assert.ok(customHover);
            assert.ok((customHover.contents[0] as vscode.MarkdownString).value.includes('Uncertain'));
        }

        // 3. Bound feature with truly missing step -> undefined-step + pytest-bdd Quick Fix targeting test_missing.py
        const missingDoc = openFixtureDoc(missingPath, 'feature');
        if (unboundRouting.decision === 'pytest-bdd') {
            const parsed = await parseGherkin(missingDoc.getText());
            const diags: vscode.Diagnostic[] = [];
            await service.provideStepDiagnostics(missingDoc, parsed.document!, unboundRouting, diags);
            assert.strictEqual(diags.length, 1);
            const undef = diags[0] as RuleDiagnostic;
            assert.strictEqual(undef.ruleId, 'undefined-step');
            assert.strictEqual(undef.actionPayload?.framework, 'pytest-bdd');
            assert.strictEqual(undef.actionPayload?.targetModuleRelativePath, 'tests/test_missing.py');

            diagnosticRegistry.set(missingDoc.uri.toString(), [undef]);
            try {
                const codeActions = new GherkinCodeActionProvider(undefined, service);
                const actions = codeActions.provideCodeActions(
                    missingDoc,
                    undef.range,
                    { diagnostics: [undef], triggerKind: vscode.CodeActionTriggerKind.Invoke, only: undefined },
                    new vscode.CancellationTokenSource().token
                );
                const pyFix = actions.find(a => a.title.includes("Create pytest-bdd step definition in 'tests/test_missing.py'"));
                assert.ok(pyFix, 'Expected pytest-bdd Quick Fix targeting bound test module');
                assert.ok(pyFix.edit && pyFix.edit.size > 0);
            } finally {
                diagnosticRegistry.delete(missingDoc.uri.toString());
            }

            const stub = buildPytestBddQuickFixStub('user enters <email>', 'when', 'from pytest_bdd import scenarios\n');
            assert.strictEqual(stub.importStatement, 'from pytest_bdd import when, parsers\n');
            assert.ok(
                stub.insertText.includes("@when(parsers.parse('user enters {email}'))") ||
                    stub.insertText.includes('@when(parsers.parse("user enters {email}"))')
            );
            assert.ok(stub.insertText.includes('def user_enters_email(email):'));
        }
    });

    test('supports multilingual Gherkin steps and preserves shared Gherkin formatting in pytest-bdd projects', async () => {
        const root = makeTempProject('gherkin-pytest-i18n-');
        writeFile(root, 'pyproject.toml', '[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n');
        const esPath = writeFile(
            root,
            'features/carrito.feature',
            `# language: es
Característica: Carrito
Escenario: Añadir artículo
Dado un carrito vacío
Y un producto "libro"
Cuando añado el producto
Entonces el carrito tiene 1 artículo
`
        );
        writeFile(
            root,
            'tests/test_carrito.py',
            `from pytest_bdd import given, when, then, parsers, scenarios

scenarios("carrito.feature")

@given("un carrito vacío")
def step_empty():
    pass

@given(parsers.parse('un producto "{nombre}"'))
def step_product(nombre):
    pass

@when("añado el producto")
def step_add():
    pass

@then(parsers.parse("el carrito tiene {cantidad:d} artículo"))
def step_count(cantidad):
    pass
`
        );

        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);
        const rootUri = vscode.Uri.file(root);
        const esDoc = openFixtureDoc(esPath, 'feature');

        const routing = await service.resolveRoutingForUri(esDoc.uri, undefined, {
            overrideRootUri: rootUri
        });
        assert.strictEqual(routing.decision, 'pytest-bdd');
        if (routing.decision !== 'pytest-bdd') {
            return;
        }

        // 1. All Spanish steps (including continuation `Y`) resolve with zero diagnostics
        const parsed = await parseGherkin(esDoc.getText());
        assert.ok(parsed.document);
        const diags: vscode.Diagnostic[] = [];
        await service.provideStepDiagnostics(esDoc, parsed.document, routing, diags);
        assert.strictEqual(diags.length, 0);

        // 2. Go to Definition works on Spanish continuation step `Y un producto "libro"`
        const defLocs = await service.provideDefinition(esDoc, new vscode.Position(4, 5), routing.snapshot);
        assert.ok(defLocs && defLocs.length === 1);
        assert.ok(defLocs[0].uri.fsPath.replace(/\\/g, '/').endsWith('tests/test_carrito.py'));

        // 3. Shared Gherkin formatter continues formatting pytest-bdd features cleanly
        const fmtDiags = vscode.languages.createDiagnosticCollection('pytest-bdd-fmt-test');
        disposables.push(fmtDiags);
        const cfg = new ConfigurationService(fmtDiags, { async load() { return null; } });
        const formatter = new GherkinFormattingEditProvider(cfg);
        const edits = await formatter.provideDocumentFormattingEdits(
            esDoc,
            { tabSize: 2, insertSpaces: true },
            new vscode.CancellationTokenSource().token
        );
        assert.ok(Array.isArray(edits) && edits.length > 0);
        const formatted = edits[0].newText;
        assert.ok(formatted.includes('  Escenario: Añadir artículo'));
        assert.ok(formatted.includes('    Dado un carrito vacío'));
    });
});
