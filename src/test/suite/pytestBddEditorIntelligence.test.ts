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
import { GherkinDefinitionProvider } from '../../definition';
import { GherkinHoverProvider } from '../../hover';
import { GherkinCompletionProvider, CompletionContextCache } from '../../completion';
import { CompletionRankingService } from '../../completionRanking';
import { SymbolCache, FeatureCache } from '../../cache';
import { WorkspaceGraph } from '../../graph';
import {
    PytestBddEditorIntelligenceService,
    buildPytestBddQuickFixStub
} from '../../frameworks/pytestBddEditorService';
import { resolveEffectiveGherkinStepKeywords } from '../../frameworks/pytestBddVisibility';
import { preparePytestBddStepRename } from '../../frameworks/pytestBddRefactoring';
import { buildPytestBddBindingGraph } from '../../frameworks/pytestBddBindings';
import { buildPytestBddVisibilityIndex } from '../../frameworks/pytestBddVisibility';
import { extractFeatureIdentitiesFromGherkinDocument } from '../../frameworks/identities';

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
            getWordRangeAtPosition: (pos: vscode.Position, regex?: RegExp) => {
                const lineStr = lines[pos.line] ?? '';
                const pattern = regex
                    ? new RegExp(regex.source, regex.flags.includes('g') ? regex.flags : `${regex.flags}g`)
                    : /\w+/g;
                let m: RegExpExecArray | null;
                while ((m = pattern.exec(lineStr)) !== null) {
                    const start = m.index;
                    const end = start + m[0].length;
                    if (pos.character >= start && pos.character <= end) {
                        return new vscode.Range(pos.line, start, pos.line, end);
                    }
                    if (m[0].length === 0) {
                        pattern.lastIndex++;
                    }
                }
                return undefined;
            },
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

    test('Scenario Outline expands all Examples blocks in Hover, Definition, References, and Diagnostics, flags missing placeholders and row caps', async () => {
        const root = makeTempProject('pytest-bdd-outline-full-');
        writeFile(root, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');

        const manyRows = Array.from({ length: 105 }, (_, i) => `      | row-${i} |`).join('\n');
        const featurePath = writeFile(
            root,
            'features/outlines.feature',
            `Feature: Outlines
  Scenario Outline: Multi-block outline
    Given item <name>
    When checking <missing_col>
    Then mixed <kind>

    Examples: First block
      | name  | kind |
      | alpha | dup  |

    Examples: Second block
      | kind | name |
      | miss | beta |

  Scenario Outline: Huge outline
    Given item <name>

    Examples: Many rows
      | name |
${manyRows}
`
        );
        writeFile(
            root,
            'tests/test_outlines.py',
            `from pytest_bdd import given, then, parsers, scenarios

scenarios("../features/outlines.feature")

@given("item alpha")
def step_alpha():
    pass

@given("item beta")
def step_beta():
    pass

@given(parsers.parse("item {name}"))
def step_any_row(name):
    pass

@then("mixed dup")
def step_dup_one():
    pass

@then(parsers.re(r"mixed (?:dup)"))
def step_dup_two():
    pass
`
        );

        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);
        const rootUri = vscode.Uri.file(root);
        const featureDoc = openFixtureDoc(featurePath, 'feature');

        const routing = await service.resolveRoutingForUri(featureDoc.uri, undefined, {
            overrideRootUri: rootUri
        });
        assert.strictEqual(routing.decision, 'pytest-bdd');
        if (routing.decision !== 'pytest-bdd') {
            return;
        }

        // 1. Hover and Go to Definition on `Given item <name>` resolve definitions matching all Examples blocks
        const hover = await service.provideHover(featureDoc, new vscode.Position(2, 10), routing.snapshot);
        assert.ok(hover, 'Hover must resolve expanded Scenario Outline rows');
        const hoverText = (hover.contents[0] as vscode.MarkdownString).value;
        assert.ok(hoverText.includes('step_alpha') && hoverText.includes('step_beta'), 'Hover must include defs across both Examples blocks');

        const defs = await service.provideDefinition(featureDoc, new vscode.Position(2, 10), routing.snapshot);
        assert.ok(defs && defs.length >= 2, 'Go to Definition must resolve definitions for expanded outline rows');

        // 2. Find References from Python `@given("item beta")` finds the Scenario Outline step
        const pyDoc = openFixtureDoc(path.join(root, 'tests/test_outlines.py'), 'python');
        const refs = await service.provideReferences(
            pyDoc,
            new vscode.Position(8, 10),
            { includeDeclaration: false },
            routing.snapshot
        );
        assert.ok(
            refs &&
                refs.some(
                    loc =>
                        loc.uri.fsPath.toLowerCase() === featurePath.toLowerCase() &&
                        loc.range.start.line === 2
                ),
            'Find References from @given("item beta") must locate the Scenario Outline step line'
        );

        // 3. Diagnostics flag missing placeholder, BOTH ambiguous + undefined on mixed rows, and incomplete-outline-analysis for >100 rows
        const parsed = await parseGherkin(featureDoc.getText());
        assert.ok(parsed.document);
        const diags: vscode.Diagnostic[] = [];
        await service.provideStepDiagnostics(featureDoc, parsed.document, routing, diags);

        const missingPlaceholderDiag = diags.find(
            d => d.range.start.line === 3 && d.code === 'undefined-step'
        );
        assert.ok(missingPlaceholderDiag, 'Missing Examples column placeholder must emit undefined-step');
        assert.ok(missingPlaceholderDiag.message.includes('missing Examples column placeholder'));

        const mixedLineDiags = diags.filter(d => d.range.start.line === 4);
        assert.ok(mixedLineDiags.some(d => d.code === 'ambiguous-step'), 'Ambiguous row must emit ambiguous-step');
        assert.ok(mixedLineDiags.some(d => d.code === 'undefined-step'), 'Undefined row must not be hidden by ambiguous row');

        const incompleteOutlineDiag = diags.find(d => d.code === 'incomplete-outline-analysis');
        assert.ok(incompleteOutlineDiag, 'Outline exceeding 100 rows must emit incomplete-outline-analysis');
        assert.strictEqual(incompleteOutlineDiag.severity, vscode.DiagnosticSeverity.Information);
    });

    test('Unsafe regex emits unsupported-step-matcher with relatedInformation (not undefined-step), and multilingual helpers work without keywordType or short headers', async () => {
        const root = makeTempProject('pytest-bdd-unsafe-matcher-');
        writeFile(root, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');
        const featurePath = writeFile(
            root,
            'features/unsafe.feature',
            `Feature: Unsafe matcher
  Scenario: ReDoS decorator
    Given complex input aaaaa
`
        );
        writeFile(
            root,
            'tests/test_unsafe.py',
            `from pytest_bdd import given, parsers, scenarios

scenarios("../features/unsafe.feature")

@given(parsers.re(r"complex input (a+)+$"))
def step_unsafe():
    pass
`
        );

        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);
        const rootUri = vscode.Uri.file(root);
        const featureDoc = openFixtureDoc(featurePath, 'feature');

        const routing = await service.resolveRoutingForUri(featureDoc.uri, undefined, {
            overrideRootUri: rootUri
        });
        assert.strictEqual(routing.decision, 'pytest-bdd');
        if (routing.decision !== 'pytest-bdd') {
            return;
        }

        const parsed = await parseGherkin(featureDoc.getText());
        assert.ok(parsed.document);
        const diags: vscode.Diagnostic[] = [];
        await service.provideStepDiagnostics(featureDoc, parsed.document, routing, diags);

        assert.strictEqual(
            diags.some(d => d.code === 'undefined-step'),
            false,
            'Unsafe regex definition must never produce false definitive undefined-step'
        );
        const uncertainDiag = diags.find(d => d.code === 'unsupported-step-matcher');
        assert.ok(uncertainDiag, 'Unsafe regex must produce unsupported-step-matcher');
        assert.ok(
            uncertainDiag.relatedInformation && uncertainDiag.relatedInformation.length >= 1,
            'unsupported-step-matcher must attach DiagnosticRelatedInformation pointing to the Python decorator'
        );
        assert.strictEqual(uncertainDiag.relatedInformation![0].location.range.start.line, 4);

        // Multilingual resolveEffectiveGherkinStepKeywords fallback without keywordType
        const esSteps = resolveEffectiveGherkinStepKeywords([
            { keyword: 'Dado ', text: 'un estado' },
            { keyword: 'Y ', text: 'otro estado' },
            { keyword: 'Cuando ', text: 'actuo' },
            { keyword: 'Entonces ', text: 'verifico' }
        ]);
        assert.deepStrictEqual(
            esSteps.map(s => s.effectiveKeyword),
            ['given', 'given', 'when', 'then'],
            'Multilingual keywords must resolve without keywordType'
        );

        // BOM + >20 leading comment lines before `# language: es` in preparePytestBddStepRename
        const longHeader = '\uFEFF' + Array.from({ length: 24 }, (_, i) => `# header ${i}`).join('\n');
        const esFeatureSource = `${longHeader}\n# language: es\nCaracterística: Larga\n  Escenario: Prueba\n    Dado paso inicial\n`;
        const esParsed = await parseGherkin(esFeatureSource);
        assert.ok(esParsed.document);
        const esUri = 'file:///ws/features/es_long.feature';
        const pyUri = 'file:///ws/tests/test_es_long.py';
        const pySource = 'from pytest_bdd import scenarios, given\nscenarios("../features/es_long.feature")\n@given("paso inicial")\ndef step_init():\n    pass\n';
        const ids = extractFeatureIdentitiesFromGherkinDocument(esUri, esParsed.document);
        const graph = buildPytestBddBindingGraph({
            projectRootUri: 'file:///ws',
            features: [{ uri: esUri, relativePath: 'features/es_long.feature', scenarios: ids }],
            modules: [{ uri: pyUri, relativePath: 'tests/test_es_long.py', source: pySource }],
            configFiles: []
        });
        const vis = buildPytestBddVisibilityIndex({
            projectRootUri: 'file:///ws',
            modules: [{ uri: pyUri, relativePath: 'tests/test_es_long.py', source: pySource }]
        });
        const prep = preparePytestBddStepRename(
            {
                bindingGraph: graph,
                visibilityIndex: vis,
                featureSourcesByCanonicalUri: new Map([[esUri, esFeatureSource]]),
                featureAstByCanonicalUri: new Map([[esUri, esParsed.document]]),
                moduleSourcesByCanonicalUri: new Map([[pyUri, pySource]])
            },
            esUri,
            'feature',
            27,
            10
        );
        assert.strictEqual(prep.ok, true, 'BOM + >20-line header Spanish feature must prepare step rename cleanly');
    });

    test('Rule Background stays scoped to its enclosing Rule and pytest-bdd @tags never leak Behave environment.py hooks', async () => {
        const root = makeTempProject('pytest-bdd-rule-bg-tag-');
        writeFile(root, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');
        const featurePath = writeFile(
            root,
            'features/rules.feature',
            `@smoke
Feature: Rule isolation
  Rule: Alpha
    Background:
      Given alpha setup

    Scenario: Same name
      Then alpha ok

  Rule: Beta
    Background:
      Given beta setup

    Scenario: Same name
      Then beta ok
`
        );
        writeFile(
            root,
            'tests/test_alpha.py',
            `from pytest_bdd import scenario, given, then

@scenario("../features/rules.feature", "Same name")
def test_alpha():
    pass

@given("alpha setup")
def step_alpha_setup():
    pass

@then("alpha ok")
def step_alpha_ok():
    pass
`
        );
        writeFile(
            root,
            'tests/test_beta.py',
            `from pytest_bdd import scenario, given, then

@scenario("../features/rules.feature", "Same name")
def test_beta():
    pass

@given("beta setup")
def step_beta_setup():
    pass

@then("beta ok")
def step_beta_ok():
    pass
`
        );

        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);
        const rootUri = vscode.Uri.file(root);
        const featureDoc = openFixtureDoc(featurePath, 'feature');

        const routing = await service.resolveRoutingForUri(featureDoc.uri, undefined, {
            overrideRootUri: rootUri
        });
        assert.strictEqual(routing.decision, 'pytest-bdd');
        if (routing.decision !== 'pytest-bdd') {
            return;
        }

        // 1. Rule Alpha Background resolves context strictly within Rule Alpha's scenarios
        const alphaBgCtx = await service.resolveContextForFeatureLine(featureDoc, 4, routing.snapshot);
        assert.strictEqual(alphaBgCtx.isInBackground, true);
        assert.strictEqual(alphaBgCtx.ruleName, 'Alpha');

        // 2. Definition & Hover on `@smoke` tag in a pytest-bdd feature must NOT leak Behave environment.py
        const fakeEnvUri = vscode.Uri.file(path.join(root, 'environment.py'));
        const fakeEnvIndex = {
            getSymbolsForTag: async () => [
                {
                    name: 'before_tag',
                    kind: 'hook',
                    uri: fakeEnvUri,
                    line: 3,
                    documentation: 'Behave hook'
                }
            ]
        } as any;
        const fakeSymbolCache = new SymbolCache();
        const fakeFeatureCache = {
            getTagBlastRadius: async () => 2,
            hasStaleOrPartialFilesForTag: async () => false
        } as unknown as FeatureCache;
        const serviceStub = {
            resolveRoutingForUri: async () => routing,
            provideDefinition: (doc: vscode.TextDocument, pos: vscode.Position, snap: any, tok: any) =>
                service.provideDefinition(doc, pos, snap, tok),
            provideHover: (doc: vscode.TextDocument, pos: vscode.Position, snap: any, tok: any) =>
                service.provideHover(doc, pos, snap, tok)
        } as unknown as PytestBddEditorIntelligenceService;

        const defProvider = new GherkinDefinitionProvider(fakeSymbolCache, fakeEnvIndex, serviceStub);
        const tagDefs = await defProvider.provideDefinition(
            featureDoc,
            new vscode.Position(0, 2),
            new vscode.CancellationTokenSource().token
        );
        assert.strictEqual(tagDefs, null, 'Go to Definition on @tag in pytest-bdd feature must not open Behave environment.py');

        const hoverProvider = new GherkinHoverProvider(fakeSymbolCache, fakeFeatureCache, fakeEnvIndex, serviceStub);
        const tagHover = await hoverProvider.provideHover(
            featureDoc,
            new vscode.Position(0, 2),
            new vscode.CancellationTokenSource().token
        );
        assert.ok(tagHover, 'Tag blast-radius hover should still display');
        const tagHoverMd = (tagHover.contents[0] as vscode.MarkdownString).value;
        assert.strictEqual(
            tagHoverMd.includes('environment.py'),
            false,
            'Tag hover on pytest-bdd feature must never display Behave environment.py hooks'
        );

        // 3. Tag completion on pytest-bdd feature must NOT leak Behave environment.py @fixture hooks
        const compProvider = new GherkinCompletionProvider(
            fakeSymbolCache,
            new CompletionRankingService(new WorkspaceGraph(fakeSymbolCache)),
            new CompletionContextCache(),
            fakeFeatureCache,
            {
                getAllSymbols: async () => [
                    {
                        name: 'db_session',
                        kind: 'fixture',
                        uri: fakeEnvUri,
                        line: 1,
                        matchedTags: [],
                        matchedTagPrefixes: []
                    }
                ]
            } as any,
            serviceStub
        );
        const tagLineDoc = createTextDocument(featureDoc.uri, 'feature', '@\nFeature: T\n');
        const tagComps = await compProvider.provideCompletionItems(
            tagLineDoc,
            new vscode.Position(0, 1),
            new vscode.CancellationTokenSource().token,
            {} as vscode.CompletionContext
        );
        const compItems = Array.isArray(tagComps) ? tagComps : tagComps?.items ?? [];
        assert.strictEqual(
            compItems.some(i => String(i.label).includes('@fixture.db_session')),
            false,
            'Tag completions on pytest-bdd feature must never leak Behave environment.py @fixture items'
        );
    });

    test('pytest-bdd completions disclose same-tier ambiguity, hover reports exact unique ambiguous count on Outlines, and references ignore DocStrings', async () => {
        const root = makeTempProject('pytest-bdd-edt-intel-');
        writeFile(root, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');
        const featurePath = writeFile(
            root,
            'features/intel.feature',
            `Feature: Intel
  Scenario Outline: Repeated rows
    Given dup <v>
      """
      Given dup a
      """

    Examples:
      | v |
      | a |
      | b |
`
        );
        writeFile(
            root,
            'tests/test_intel.py',
            `from pytest_bdd import given, parsers, scenarios

scenarios("../features/intel.feature")

@given(parsers.parse("dup {v}"))
def step_dup_one(v):
    pass

@given(parsers.parse("dup {v}"))
def step_dup_two(v):
    pass
`
        );

        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);
        const rootUri = vscode.Uri.file(root);
        const featureDoc = openFixtureDoc(featurePath, 'feature');

        const routing = await service.resolveRoutingForUri(featureDoc.uri, undefined, {
            overrideRootUri: rootUri
        });
        assert.strictEqual(routing.decision, 'pytest-bdd');
        if (routing.decision !== 'pytest-bdd') {
            return;
        }

        // 1. Completions preserve same-tier ambiguity disclosure instead of silently hiding duplicate defs
        const compItems = await service.provideCompletions(
            featureDoc,
            new vscode.Position(2, 13),
            'given',
            'dup',
            routing.snapshot
        );
        const dupItem = compItems.find(i => String(i.label).includes('dup'));
        assert.ok(dupItem, 'Expected completion item for dup step');
        assert.ok(
            String(dupItem.detail).includes('Ambiguous (2 definitions)'),
            `Expected ambiguity disclosure in completion detail, got: ${dupItem.detail}`
        );

        // 2. Hover on Scenario Outline step reports 2 unique definitions (not 2 * 2 rows = 4)
        const hover = await service.provideHover(featureDoc, new vscode.Position(2, 12), routing.snapshot);
        assert.ok(hover);
        const hoverMd = (hover.contents[0] as vscode.MarkdownString).value;
        assert.ok(
            hoverMd.includes('Matches **2** overlapping definitions'),
            `Expected exact unique count 2 in ambiguity banner, got: ${hoverMd}`
        );

        // 3. Find References inside a DocString returns null
        const docStringRefs = await service.provideReferences(
            featureDoc,
            new vscode.Position(4, 10),
            { includeDeclaration: true },
            routing.snapshot
        );
        assert.strictEqual(docStringRefs, null, 'Find References inside a DocString must return null');
    });

    test('resolves Unicode word/digit steps in Definition, Hover, Diagnostics, and blocks auto-creation on uncertain regexes', async () => {
        const root = makeTempProject('gherkin-pytest-unicode-classes-');
        writeFile(root, 'pyproject.toml', '[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n');
        const featurePath = writeFile(
            root,
            'features/unicode_steps.feature',
            [
                'Feature: Unicode step classes',
                '  Scenario: Unicode matching and uncertainty',
                '    Given Testing mañana',
                '    And Testing 東京',
                '    When Number ١٢٣',
                '    Then Symbols ---',
                '    And Decomposed e\u0301'
            ].join('\n') + '\n'
        );
        const testPyPath = writeFile(
            root,
            'tests/test_unicode_steps.py',
            [
                'import re',
                'from pytest_bdd import given, when, then, parsers, scenarios',
                '',
                'scenarios("../features/unicode_steps.feature")',
                '',
                '@given(parsers.re(r"Testing (?P<word>\\w+)"))',
                'def step_word(word):',
                '    pass',
                '',
                '@when(parsers.re(r"Number (?P<num>\\d+)"))',
                'def step_digits(num):',
                '    pass',
                '',
                '@then(parsers.parse("Symbols {sym:W}"))',
                'def step_non_word(sym):',
                '    pass',
                '',
                '@then(parsers.re(r"Decomposed (?P<val>[^\\W_]+)"))',
                'def step_uncertain_negated(val):',
                '    pass'
            ].join('\n') + '\n'
        );

        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);
        const rootUri = vscode.Uri.file(root);
        const featureDoc = openFixtureDoc(featurePath, 'feature');

        const routing = await service.resolveRoutingForUri(featureDoc.uri, undefined, {
            overrideRootUri: rootUri
        });
        assert.strictEqual(routing.decision, 'pytest-bdd');
        if (routing.decision !== 'pytest-bdd') {
            return;
        }

        // 1. Go-to-Definition resolves Spanish, Japanese, Arabic-Indic digits, and non-word symbols
        for (const [lineIdx, expectedDefLine] of [
            [2, 5],
            [3, 5],
            [4, 9],
            [5, 13]
        ] as const) {
            const defResult = await service.provideDefinition(
                featureDoc,
                new vscode.Position(lineIdx, 12),
                routing.snapshot
            );
            assert.ok(defResult, `Expected definition at feature line ${lineIdx}`);
            const locs = Array.isArray(defResult) ? defResult : [defResult];
            assert.strictEqual(locs.length, 1);
            const loc = locs[0] as vscode.Location;
            assert.strictEqual(loc.uri.fsPath, vscode.Uri.file(testPyPath).fsPath);
            assert.strictEqual(loc.range.start.line, expectedDefLine);
        }

        // 2. Hover resolves Unicode steps and reports Uncertain on untranslatable negated \\W class
        const hoverJp = await service.provideHover(featureDoc, new vscode.Position(3, 12), routing.snapshot);
        assert.ok(hoverJp, 'Expected hover on Japanese step');
        assert.ok((hoverJp.contents[0] as vscode.MarkdownString).value.includes('step_word'));

        const hoverUncertain = await service.provideHover(featureDoc, new vscode.Position(6, 12), routing.snapshot);
        assert.ok(hoverUncertain, 'Expected hover on uncertain step');
        assert.ok(
            (hoverUncertain.contents[0] as vscode.MarkdownString).value.includes('Uncertain'),
            'Untranslatable regex must surface Uncertain hover'
        );

        // 3. Diagnostics: zero undefined-step errors; untranslatable regex emits unsupported-step-matcher (Info)
        const parsed = await parseGherkin(featureDoc.getText());
        assert.ok(parsed.document);
        const diags: vscode.Diagnostic[] = [];
        await service.provideStepDiagnostics(featureDoc, parsed.document, routing, diags);

        assert.strictEqual(
            diags.some(d => d.code === 'undefined-step'),
            false,
            `Expected zero undefined-step diagnostics, got: ${diags.map(d => `${d.code}:${d.message}`).join('; ')}`
        );
        const uncertainDiag = diags.find(d => d.code === 'unsupported-step-matcher');
        assert.ok(uncertainDiag, 'Expected unsupported-step-matcher diagnostic on untranslatable negated \\W step');
        assert.strictEqual(uncertainDiag.range.start.line, 6);

        // 4. Automatic step generation must skip steps whose visible scope is uncertain
        const testCanonical = Object.keys(routing.snapshot.visibilityIndex.modulesByUri)[0];
        const editPlan = service.buildStepGenerationWorkspaceEdit({
            steps: [{ stepText: 'Decomposed e\u0301', semanticType: 'then' }],
            targetModuleCanonicalUri: testCanonical,
            targetModuleRelativePath: 'tests/test_unicode_steps.py'
        });
        assert.strictEqual(
            editPlan,
            undefined,
            'Automatic step creation must not generate duplicate step definitions when scope resolution is uncertain'
        );
    });

    test('enforces parse numeric format semantics in Go-to-Definition and Diagnostics without false undefined on unknown modifiers', async () => {
        const root = makeTempProject('gherkin-pytest-numeric-specs-');
        writeFile(root, 'pyproject.toml', '[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n');
        const featurePath = writeFile(
            root,
            'features/numeric.feature',
            [
                'Feature: Numeric parse specs',
                '  Scenario: Supported formats and diagnostics',
                '    Given Float value 1.2',
                '    And Float value 100',
                '    When Grouped 1,200',
                '    And Binary 0b11',
                '    And HexInt 0xffff',
                '    Then AltHex 0xffff'
            ].join('\n') + '\n'
        );
        const testPyPath = writeFile(
            root,
            'tests/test_numeric.py',
            [
                'from pytest_bdd import given, when, then, parsers, scenarios',
                '',
                'scenarios("../features/numeric.feature")',
                '',
                '@given(parsers.parse("Float value {x:f}"))',
                'def step_float(x): pass',
                '',
                '@when(parsers.parse("Grouped {x:n}"))',
                'def step_grouped(x): pass',
                '',
                '@when(parsers.parse("Binary {x:b}"))',
                'def step_binary(x): pass',
                '',
                '@when(parsers.parse("HexInt {x:d}"))',
                'def step_hex_int(x): pass',
                '',
                '@then(parsers.parse("AltHex {x:#x}"))',
                'def step_alt_hex(x): pass'
            ].join('\n') + '\n'
        );

        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);
        const rootUri = vscode.Uri.file(root);
        const featureDoc = openFixtureDoc(featurePath, 'feature');

        const routing = await service.resolveRoutingForUri(featureDoc.uri, undefined, {
            overrideRootUri: rootUri
        });
        assert.strictEqual(routing.decision, 'pytest-bdd');
        if (routing.decision !== 'pytest-bdd') {
            return;
        }

        // Valid numeric steps resolve to their exact Python decorators
        for (const [lineIdx, expectedDefLine] of [
            [2, 4],
            [4, 7],
            [5, 10],
            [6, 13]
        ] as const) {
            const defResult = await service.provideDefinition(
                featureDoc,
                new vscode.Position(lineIdx, 12),
                routing.snapshot
            );
            assert.ok(defResult, `Expected definition at feature line ${lineIdx}`);
            const locs = Array.isArray(defResult) ? defResult : [defResult];
            assert.strictEqual(locs.length, 1);
            const loc = locs[0] as vscode.Location;
            assert.strictEqual(loc.uri.fsPath, vscode.Uri.file(testPyPath).fsPath);
            assert.strictEqual(loc.range.start.line, expectedDefLine);
        }

        // `Float value 100` must NOT resolve to `{x:f}`
        const invalidFloatDef = await service.provideDefinition(
            featureDoc,
            new vscode.Position(3, 12),
            routing.snapshot
        );
        assert.strictEqual(invalidFloatDef, null, '{x:f} must reject integer "100"');

        // Diagnostics: line 3 is undefined-step; line 7 (`{x:#x}`) is unsupported-step-matcher (never undefined-step)
        const parsed = await parseGherkin(featureDoc.getText());
        assert.ok(parsed.document);
        const diags: vscode.Diagnostic[] = [];
        await service.provideStepDiagnostics(featureDoc, parsed.document, routing, diags);

        const undefinedLines = diags.filter(d => d.code === 'undefined-step').map(d => d.range.start.line);
        assert.deepStrictEqual(undefinedLines, [3], 'Only "Float value 100" should be flagged undefined-step');

        const uncertainDiag = diags.find(d => d.code === 'unsupported-step-matcher');
        assert.ok(uncertainDiag, 'Unknown modifier {x:#x} must emit unsupported-step-matcher');
        assert.strictEqual(uncertainDiag.range.start.line, 7);
    });

    test('interpolates Feature and Rule Background placeholders across Diagnostics, Definition, and Hover while preserving consumer scopes', async () => {
        const root = makeTempProject('gherkin-pytest-bg-editor-');
        writeFile(root, 'pyproject.toml', '[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n');
        const featurePath = writeFile(
            root,
            'features/bg_outline.feature',
            [
                'Feature: Background editor intelligence',
                '  Background:',
                '    Given item <a>',
                '    And literal <not_expanded> step',
                '',
                '  Scenario: Plain scenario',
                '    Then plain done',
                '',
                '  Rule: First rule',
                '    Background:',
                '      Given item <b>',
                '',
                '    Scenario Outline: First outline',
                '      Given item <a> / <b>',
                '',
                '      Examples:',
                '        | a | b |',
                '        | X | Y |',
                '',
                '  Rule: Second rule',
                '    Background:',
                '      Given item <c>',
                '',
                '    Scenario Outline: Second outline',
                '      Given item <a> / <c>',
                '',
                '      Examples:',
                '        | a | c |',
                '        | P | Q |'
            ].join('\n') + '\n'
        );
        const testPyPath = writeFile(
            root,
            'tests/test_bg_outline.py',
            [
                'from pytest_bdd import scenarios, given, then',
                '',
                'scenarios("../features/bg_outline.feature")',
                '',
                '@given("item <a>")',
                'def g_a_lit(): pass',
                '',
                '@given("literal <not_expanded> step")',
                'def g_not_exp(): pass',
                '',
                '@then("plain done")',
                'def t_plain(): pass',
                '',
                '@given("item X")',
                'def g_x(): pass',
                '',
                '@given("item Y")',
                'def g_y(): pass',
                '',
                '@given("item X / Y")',
                'def g_xy(): pass',
                '',
                '@given("item P")',
                'def g_p(): pass',
                '',
                '@given("item Q")',
                'def g_q(): pass',
                '',
                '@given("item P / Q")',
                'def g_pq(): pass'
            ].join('\n') + '\n'
        );

        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);
        const rootUri = vscode.Uri.file(root);
        const featureDoc = openFixtureDoc(featurePath, 'feature');

        const routing = await service.resolveRoutingForUri(featureDoc.uri, undefined, {
            overrideRootUri: rootUri
        });
        assert.strictEqual(routing.decision, 'pytest-bdd');
        if (routing.decision !== 'pytest-bdd') {
            return;
        }

        // 1. Zero undefined-step diagnostics when all Background + Outline definitions exist
        const parsed = await parseGherkin(featureDoc.getText());
        assert.ok(parsed.document);
        const diags: vscode.Diagnostic[] = [];
        await service.provideStepDiagnostics(featureDoc, parsed.document, routing, diags);
        assert.strictEqual(
            diags.filter(d => d.code === 'undefined-step').length,
            0,
            `Expected zero undefined-step diagnostics, got: ${diags.map(d => `${d.code}@${d.range.start.line}:${d.message}`).join('; ')}`
        );

        // 2. Go-to-Definition on Feature Background `Given item <a>` (line 2) resolves all 3 consumer definitions (g_a_lit, g_x, g_p)
        const featureBgDefs = await service.provideDefinition(
            featureDoc,
            new vscode.Position(2, 10),
            routing.snapshot
        );
        assert.ok(featureBgDefs && featureBgDefs.length === 3, `Expected 3 definitions for Feature Background 'item <a>', got ${featureBgDefs?.length}`);
        assert.deepStrictEqual(
            featureBgDefs.map(l => l.range.start.line).sort((a, b) => a - b),
            [4, 13, 22]
        );

        // 3. Go-to-Definition on Rule 1 Background `Given item <b>` (line 10) resolves ONLY g_y (line 16)
        const rule1BgDefs = await service.provideDefinition(
            featureDoc,
            new vscode.Position(10, 12),
            routing.snapshot
        );
        assert.ok(rule1BgDefs && rule1BgDefs.length === 1);
        assert.strictEqual(rule1BgDefs[0].uri.fsPath, vscode.Uri.file(testPyPath).fsPath);
        assert.strictEqual(rule1BgDefs[0].range.start.line, 16);

        // 4. Hover on Rule 1 Background `Given item <b>` shows g_y
        const rule1Hover = await service.provideHover(
            featureDoc,
            new vscode.Position(10, 12),
            routing.snapshot
        );
        assert.ok(rule1Hover);
        assert.ok((rule1Hover.contents[0] as vscode.MarkdownString).value.includes('g_y'));

        // 5. Removing `@given("item Y")` causes an undefined-step diagnostic specifically on Rule 1 Background line 10
        const updatedPy = fs
            .readFileSync(testPyPath, 'utf8')
            .replace('@given("item Y")\ndef g_y(): pass\n', '');
        fs.writeFileSync(testPyPath, updatedPy, 'utf8');
        service.invalidateProject(routing.snapshot.projectRootCanonicalUri);

        const routingAfter = await service.resolveRoutingForUri(featureDoc.uri, undefined, {
            overrideRootUri: rootUri
        });
        assert.strictEqual(routingAfter.decision, 'pytest-bdd');
        if (routingAfter.decision !== 'pytest-bdd') {
            return;
        }
        const diagsAfter: vscode.Diagnostic[] = [];
        await service.provideStepDiagnostics(featureDoc, parsed.document, routingAfter, diagsAfter);
        const undefLines = diagsAfter.filter(d => d.code === 'undefined-step').map(d => d.range.start.line);
        assert.deepStrictEqual(undefLines, [10], 'Removing item Y must flag Rule 1 Background line 10');
    });
});
