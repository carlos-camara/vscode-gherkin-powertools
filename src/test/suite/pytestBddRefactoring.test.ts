import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { parseGherkin } from '../../parser';
import { GherkinCodeActionProvider } from '../../codeAction';
import { diagnosticRegistry } from '../../rules';
import {
    PytestBddEditorIntelligenceService
} from '../../frameworks/pytestBddEditorService';
import {
    applyPlannedEditsToText,
    detectPythonFileStyle,
    encodePytestBddPatternForLiteral,
    planPytestBddStepGeneration,
    planPytestBddStepRename,
    preparePytestBddStepRename,
    resolvePureDialectStepTextSpan,
    resolvePytestBddGenerationDestination,
    resolvePytestBddPatternAtPosition,
    rewritePytestBddStepUsageForRename
} from '../../frameworks/pytestBddRefactoring';
import { ResourceIdentity } from '../../utils/resourceIdentity';

const REPO_ROOT = path.resolve(__dirname, '../../../');
const PYTEST_BDD_FIXTURE_ROOT = path.join(
    REPO_ROOT,
    'src',
    'test',
    'fixtures',
    'python-bdd',
    'pytest_bdd_project'
);

function findPythonExecutable(): string | undefined {
    for (const candidate of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
        const probe = cp.spawnSync(candidate, ['-c', 'import sys; print(sys.version_info[0])'], {
            encoding: 'utf8',
            shell: false,
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
        });
        if (probe.status === 0 && probe.stdout.trim() === '3') {
            return candidate;
        }
    }
    return undefined;
}

function assertValidPython3Syntax(pyExe: string | undefined, source: string, label: string): void {
    if (!pyExe) {
        return;
    }
    const res = cp.spawnSync(
        pyExe,
        ['-c', 'import sys; compile(sys.stdin.read(), "<generated>", "exec")'],
        {
            input: source,
            encoding: 'utf8',
            shell: false,
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
        }
    );
    assert.strictEqual(
        res.status,
        0,
        `Generated Python for '${label}' failed Python 3 compile(): ${res.stderr}`
    );
}

suite('pytest-bdd Step Generation & Safe Refactoring', () => {
    const tempDirs: string[] = [];
    const disposables: vscode.Disposable[] = [];
    const pyExe = findPythonExecutable();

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
        content: string,
        version: number = 1
    ): vscode.TextDocument {
        const lines = content.split(/\r?\n/);
        return {
            uri,
            fileName: uri.fsPath,
            isUntitled: false,
            languageId,
            version,
            isDirty: false,
            isClosed: false,
            eol: content.includes('\r\n') ? vscode.EndOfLine.CRLF : vscode.EndOfLine.LF,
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
                    isEmptyOrWhitespace: text.trim().length === 0
                };
            },
            offsetAt(): number {
                return 0;
            },
            positionAt(): vscode.Position {
                return new vscode.Position(0, 0);
            },
            save: async () => true,
            validateRange: (r: vscode.Range) => r,
            validatePosition: (p: vscode.Position) => p,
            getWordRangeAtPosition: () => undefined
        } as unknown as vscode.TextDocument;
    }

    function applyWorkspaceEditToText(
        source: string,
        edit: vscode.WorkspaceEdit,
        targetUri: vscode.Uri
    ): string {
        const edits = edit.get(targetUri);
        if (!edits || edits.length === 0) {
            return source;
        }
        const planned = edits.map(e => ({
            fileCanonicalUri: targetUri.toString(),
            range: {
                startLine: e.range.start.line,
                startCol: e.range.start.character,
                endLine: e.range.end.line,
                endCol: e.range.end.character
            },
            newText: e.newText,
            label: 'test',
            needsConfirmation: false
        }));
        return applyPlannedEditsToText(source, planned);
    }

    teardown(() => {
        while (disposables.length > 0) {
            disposables.pop()?.dispose();
        }
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            try {
                fs.rmSync(dir, { recursive: true, force: true });
            } catch {
                // Ignore transient Windows cleanup locks
            }
        }
    });

    // -----------------------------------------------------------------------
    // 1. Style Detection, Import Merging & Step Generation
    // -----------------------------------------------------------------------

    test('merges missing pytest_bdd imports cleanly into single-line and parenthesized imports while preserving style', () => {
        // Single-line import with single quotes, CRLF, and trailing comment
        const singleQuoteCrlf = [
            '"""Module docstring."""',
            'from __future__ import annotations',
            'from pytest_bdd import scenarios, given  # existing',
            '',
            "scenarios('checkout.feature')",
            '',
            "@given('an empty cart')",
            'def empty_cart():',
            '  pass',
            ''
        ].join('\r\n');

        const style = detectPythonFileStyle(singleQuoteCrlf);
        assert.strictEqual(style.eol, '\r\n');
        assert.strictEqual(style.quote, "'");
        assert.strictEqual(style.indent, '  ');
        assert.strictEqual(style.stepKeywordAliases.given, 'given');
        assert.ok(style.existingFromImportSpan);

        const plan = planPytestBddStepGeneration({
            steps: [
                { stepText: 'the user adds <item> with {raw_braces}', semanticType: 'when' },
                { stepText: 'the cart has 1 item', semanticType: 'then' }
            ],
            targetModuleCanonicalUri: 'file:///proj/tests/test_checkout.py',
            targetModuleRelativePath: 'tests/test_checkout.py',
            targetModuleSource: singleQuoteCrlf
        });

        assert.strictEqual(plan.ok, true);
        assert.strictEqual(plan.generatedStubs.length, 2);
        // Existing import merged in-place with NO duplicate `from pytest_bdd import` line
        const importLines = plan.previewSource
            .split('\r\n')
            .filter(l => l.startsWith('from pytest_bdd import'));
        assert.strictEqual(importLines.length, 1);
        assert.strictEqual(
            importLines[0],
            'from pytest_bdd import scenarios, given, when, parsers, then  # existing'
        );
        // Preserves single quotes, 2-space indent, CRLF, NO Behave `context`
        assert.ok(plan.previewSource.includes("@when(parsers.parse('the user adds {item} with {{raw_braces}}'))"));
        assert.ok(plan.previewSource.includes('def the_user_adds_item_with_raw_braces(item):'));
        assert.ok(!plan.previewSource.includes('(context'));
        assert.ok(plan.previewSource.includes("\r\n  raise NotImplementedError('Step not implemented: the cart has 1 item')"));
        assertValidPython3Syntax(pyExe, plan.previewSource, 'single-line merged import');

        // Parenthesized multiline import preservation
        const parenSource = [
            'from pytest_bdd import (',
            '    given,',
            '    scenarios,',
            ')',
            '',
            'scenarios("demo.feature")',
            ''
        ].join('\n');
        const parenPlan = planPytestBddStepGeneration({
            steps: [{ stepText: 'the user clicks submit', semanticType: 'when' }],
            targetModuleCanonicalUri: 'file:///proj/tests/test_demo.py',
            targetModuleSource: parenSource
        });
        assert.strictEqual(parenPlan.ok, true);
        assert.ok(parenPlan.previewSource.includes('from pytest_bdd import (\n    given,\n    scenarios,\n    when,\n)'));
        assertValidPython3Syntax(pyExe, parenPlan.previewSource, 'parenthesized merged import');
    });

    test('respects module alias (import pytest_bdd as bdd), Unicode text, reserved names, and function name collisions', () => {
        const aliasedSource = [
            'import pytest_bdd as bdd',
            '',
            'bdd.scenarios("cafe.feature")',
            '',
            'def el_usuario_a_ade_caf_5():',
            '    return True',
            ''
        ].join('\n');

        const plan = planPytestBddStepGeneration({
            steps: [
                { stepText: 'el usuario añade café €5', semanticType: 'when' },
                { stepText: 'class', semanticType: 'then' },
                { stepText: 'step with "quotes" and \\backslash\\', semanticType: 'given' }
            ],
            targetModuleCanonicalUri: 'file:///proj/tests/test_cafe.py',
            targetModuleSource: aliasedSource
        });

        assert.strictEqual(plan.ok, true);
        // Uses `bdd.when`, `bdd.then`, `bdd.given` without adding redundant `from pytest_bdd import`
        assert.ok(!plan.previewSource.includes('from pytest_bdd import'));
        assert.ok(plan.previewSource.includes('@bdd.when("el usuario añade café €5")'));
        // Avoids collision with existing function `el_usuario_a_ade_caf_5`
        assert.strictEqual(plan.generatedStubs[0].functionName, 'el_usuario_a_ade_caf_5_1');
        // Avoids Python reserved keyword `class`
        assert.strictEqual(plan.generatedStubs[1].functionName, 'step_class');
        // Valid escaped Python 3 string with NO `u'...'` prefix and NO `context`
        assert.ok(!plan.previewSource.includes("u'"));
        assert.ok(!plan.previewSource.includes('(context'));
        assertValidPython3Syntax(pyExe, plan.previewSource, 'aliased unicode and escaping');
    });

    test('resolves binding-aware destination (bound module, shared conftest, and rejects unbound features)', async () => {
        const root = makeTempProject('gherkin-pytest-dest-');
        writeFile(root, 'pyproject.toml', '[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n');
        const sharedFeature = writeFile(
            root,
            'features/shared.feature',
            'Feature: Shared\n  Scenario: Common flow\n    Given a shared missing step\n'
        );
        const unboundFeature = writeFile(
            root,
            'features/unbound.feature',
            'Feature: Unbound\n  Scenario: Orphan\n    Given an orphan step\n'
        );
        const sharedConftest = writeFile(
            root,
            'tests/conftest.py',
            'from pytest_bdd import given\n\n@given("existing conftest step")\ndef existing():\n    pass\n'
        );
        writeFile(root, 'tests/a/test_a.py', 'from pytest_bdd import scenarios\nscenarios("shared.feature")\n');
        writeFile(root, 'tests/b/test_b.py', 'from pytest_bdd import scenarios\nscenarios("shared.feature")\n');

        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);
        const snapshot = await service.getOrBuildSnapshot(vscode.Uri.file(root), 'pytest-bdd');
        assert.ok(snapshot);

        // Multiple bound modules sharing `tests/conftest.py` -> resolves to shared ancestor conftest.py
        const sharedDest = resolvePytestBddGenerationDestination(
            snapshot.bindingGraph,
            snapshot.visibilityIndex,
            ResourceIdentity.getCanonicalUriString(vscode.Uri.file(sharedFeature)),
            { scenarioName: 'Common flow', scenarioOrdinal: 0 }
        );
        assert.strictEqual(sharedDest.status, 'resolved');
        if (sharedDest.status === 'resolved') {
            assert.strictEqual(sharedDest.target.kind, 'shared_conftest');
            assert.strictEqual(
                path.normalize(vscode.Uri.parse(sharedDest.target.canonicalUri).fsPath).toLowerCase(),
                path.normalize(sharedConftest).toLowerCase()
            );
        }

        // Unbound feature -> explicitly rejected (never falls back to Behave features/steps/)
        const unboundDest = resolvePytestBddGenerationDestination(
            snapshot.bindingGraph,
            snapshot.visibilityIndex,
            ResourceIdentity.getCanonicalUriString(vscode.Uri.file(unboundFeature))
        );
        assert.strictEqual(unboundDest.status, 'unbound');
        if (unboundDest.status === 'unbound') {
            assert.ok(unboundDest.reason.includes('@scenario'));
            assert.ok(!unboundDest.reason.toLowerCase().includes('features/steps'));
        }
    });

    test('generated pytest-bdd step definitions parse, compile, resolve cleanly, and execute when pytest-bdd is installed', async function () {
        this.timeout(20000);
        const root = makeTempProject('gherkin-pytest-realgen-');
        writeFile(root, 'pyproject.toml', '[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n');
        const featPath = writeFile(
            root,
            'features/generated.feature',
            [
                'Feature: Generated Steps',
                '  Scenario Outline: Run generated steps',
                '    Given a literal step with {raw_braces}',
                '    When the user enters <username>',
                '    Then the greeting is ready',
                '',
                '    Examples:',
                '      | username |',
                '      | alice    |',
                ''
            ].join('\n')
        );
        const modPath = writeFile(
            root,
            'tests/test_generated.py',
            'from pytest_bdd import scenarios\n\nscenarios("generated.feature")\n'
        );

        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);
        const featUri = vscode.Uri.file(featPath);
        const modUri = vscode.Uri.file(modPath);
        const featDoc = createTextDocument(featUri, 'feature', fs.readFileSync(featPath, 'utf8'));

        const routing = await service.resolveRoutingForUri(featUri, undefined, {
            overrideRootUri: vscode.Uri.file(root)
        });
        assert.strictEqual(routing.decision, 'pytest-bdd');
        if (routing.decision !== 'pytest-bdd') {
            return;
        }

        const parsed = await parseGherkin(featDoc.getText());
        assert.ok(parsed.document);
        const diags: vscode.Diagnostic[] = [];
        await service.provideStepDiagnostics(featDoc, parsed.document, routing, diags);
        assert.strictEqual(diags.length, 3);

        // Provide Quick Fixes including batch generation via GherkinCodeActionProvider
        diagnosticRegistry.set(featDoc.uri.toString(), diags as any);
        try {
            const provider = new GherkinCodeActionProvider(undefined, service);
            const actions = provider.provideCodeActions(
                featDoc,
                diags[0].range,
                { diagnostics: diags, triggerKind: vscode.CodeActionTriggerKind.Invoke, only: undefined },
                new vscode.CancellationTokenSource().token
            );
            const batchAction = actions.find(a =>
                a.title.includes('Create all 3 missing pytest-bdd step definitions')
            );
            assert.ok(batchAction && batchAction.edit, 'Expected batch pytest-bdd Quick Fix action');

            const updatedSource = applyWorkspaceEditToText(
                fs.readFileSync(modPath, 'utf8'),
                batchAction.edit,
                modUri
            );
            assertValidPython3Syntax(pyExe, updatedSource, 'real pytest-bdd batch generated');

            // Write generated code back, invalidate snapshot, and confirm zero undefined-step diagnostics remain
            const runnableSource = updatedSource.replace(/raise NotImplementedError\([^)]*\)/g, 'pass');
            fs.writeFileSync(modPath, runnableSource, 'utf8');
            service.invalidateAll();
            const routingAfter = await service.resolveRoutingForUri(featUri, undefined, {
                overrideRootUri: vscode.Uri.file(root)
            });
            assert.strictEqual(routingAfter.decision, 'pytest-bdd');
            if (routingAfter.decision === 'pytest-bdd') {
                const diagsAfter: vscode.Diagnostic[] = [];
                await service.provideStepDiagnostics(featDoc, parsed.document, routingAfter, diagsAfter);
                assert.strictEqual(
                    diagsAfter.length,
                    0,
                    `Expected zero diagnostics after step generation, got: ${diagsAfter.map(d => d.message).join('; ')}`
                );
            }

            // When pytest + pytest_bdd are installed in the local Python environment, execute real pytest-bdd!
            if (pyExe) {
                const hasPytestBdd = cp.spawnSync(pyExe, ['-c', 'import pytest, pytest_bdd'], {
                    encoding: 'utf8',
                    shell: false,
                    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
                });
                if (hasPytestBdd.status === 0) {
                    const run = cp.spawnSync(pyExe, ['-m', 'pytest', '-q'], {
                        cwd: root,
                        encoding: 'utf8',
                        shell: false,
                        env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
                    });
                    assert.strictEqual(
                        run.status,
                        0,
                        `Real pytest-bdd run failed after step generation:\nSTDOUT:\n${run.stdout}\nSTDERR:\n${run.stderr}`
                    );
                    assert.ok(run.stdout.includes('1 passed'), `Expected 1 passed, got:\n${run.stdout}`);
                }
            }
        } finally {
            diagnosticRegistry.delete(featDoc.uri.toString());
        }
    });

    // -----------------------------------------------------------------------
    // 2. Safe Step Rename (Real Fixture, Multilingual, Multiline, Shadowing, Refusals)
    // -----------------------------------------------------------------------

    test('renames literal and parsers.parse steps safely across real pytest_bdd_project fixtures with zero unrelated edits', async () => {
        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);
        const rootUri = vscode.Uri.file(PYTEST_BDD_FIXTURE_ROOT);
        const snapshot = await service.getOrBuildSnapshot(rootUri, 'pytest-bdd');
        assert.ok(snapshot);

        const coreFeaturePath = path.join(PYTEST_BDD_FIXTURE_ROOT, 'features', 'core_parity.feature');
        const corePyPath = path.join(PYTEST_BDD_FIXTURE_ROOT, 'tests', 'test_core_parity.py');
        const coreFeatureUri = vscode.Uri.file(coreFeaturePath);
        const corePyUri = vscode.Uri.file(corePyPath);
        const coreFeatureSource = fs.readFileSync(coreFeaturePath, 'utf8');
        const corePySource = fs.readFileSync(corePyPath, 'utf8');
        const coreFeatureDoc = createTextDocument(coreFeatureUri, 'feature', coreFeatureSource);
        const corePyDoc = createTextDocument(corePyUri, 'python', corePySource);

        // 1. Rename literal step containing `{raw_braces}` from `.feature`
        const litLine = coreFeatureSource
            .split(/\r?\n/)
            .findIndex(l => l.includes('a literal step with {raw_braces}'));
        assert.ok(litLine >= 0);

        const preparedLit = await service.prepareRename(
            coreFeatureDoc,
            new vscode.Position(litLine, 12),
            snapshot
        );
        assert.ok(preparedLit);
        assert.strictEqual(preparedLit.placeholder, 'a literal step with {raw_braces}');

        const litEdit = await service.provideRenameEdits(
            coreFeatureDoc,
            new vscode.Position(litLine, 12),
            'a renamed literal with {raw_braces}',
            snapshot
        );
        assert.ok(litEdit);
        assert.strictEqual(litEdit.size, 2, 'Should touch exactly the Python definition and bound feature');

        const updatedFeature = applyWorkspaceEditToText(coreFeatureSource, litEdit, coreFeatureUri);
        const updatedPy = applyWorkspaceEditToText(corePySource, litEdit, corePyUri);
        assert.ok(updatedFeature.includes('Given a renamed literal with {raw_braces}'));
        assert.ok(!updatedFeature.includes('Given a literal step with {raw_braces}'));
        assert.ok(updatedPy.includes('@given("a renamed literal with {raw_braces}")'));
        assertValidPython3Syntax(pyExe, updatedPy, 'renamed literal decorator');

        // 2. Rename parameterized `parsers.parse` step from `.py`, preserving ALL concrete `.feature` values!
        const parseLine = corePySource
            .split(/\r?\n/)
            .findIndex(l => l.includes('a parse user "{name}" with balance {balance:d}'));
        assert.ok(parseLine >= 0);

        const parseCol = corePySource.split(/\r?\n/)[parseLine].indexOf('a parse user');
        const preparedParse = await service.prepareRename(
            corePyDoc,
            new vscode.Position(parseLine, parseCol + 3),
            snapshot
        );
        assert.ok(preparedParse);
        assert.strictEqual(preparedParse.placeholder, 'a parse user "{name}" with balance {balance:d}');

        const parseEdit = await service.provideRenameEdits(
            corePyDoc,
            new vscode.Position(parseLine, parseCol + 3),
            'an active user "{name}" holding {balance:d}',
            snapshot
        );
        assert.ok(parseEdit);
        const updatedParseFeature = applyWorkspaceEditToText(coreFeatureSource, parseEdit, coreFeatureUri);
        const updatedParsePy = applyWorkspaceEditToText(corePySource, parseEdit, corePyUri);
        assert.ok(updatedParseFeature.includes('And an active user "alice" holding 42'));
        assert.ok(updatedParseFeature.includes('Given an active user "bob" holding 10'));
        assert.ok(updatedParseFeature.includes('Given an active user "carol" holding 5'));
        assert.ok(updatedParsePy.includes('parsers.parse(\'an active user "{name}" holding {balance:d}\')'));
        assertValidPython3Syntax(pyExe, updatedParsePy, 'renamed parsers.parse decorator');
    });

    test('preserves multilingual Gherkin keywords (EDT-007), multiline/raw Python delimiters (EDT-008), and isolates shadowed sibling scopes', async () => {
        const root = makeTempProject('gherkin-pytest-rename-scope-');
        writeFile(root, 'pyproject.toml', '[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n');

        // German multi-word keyword (`Gegeben sei `) + Spanish (`Dado`/`Y`) + multiline triple-quoted & raw decorators
        const esFeatPath = writeFile(
            root,
            'features/pagos.feature',
            [
                '# language: es',
                'Característica: Pagos',
                '  Escenario: Cobrar pedido',
                '    Dado el usuario inicia sesión',
                '    Y confirma el pago "EUR"',
                ''
            ].join('\n')
        );
        const esPyPath = writeFile(
            root,
            'tests/pagos/test_pagos.py',
            [
                'from pytest_bdd import given, parsers, scenarios',
                '',
                'scenarios("pagos.feature")',
                '',
                '@given("""el usuario inicia sesión""")',
                'def step_login():',
                '    pass',
                '',
                '@given(parsers.parse(r\'confirma el pago "{moneda}"\'))',
                'def step_confirm(moneda):',
                '    pass',
                ''
            ].join('\n')
        );

        // Sibling project subtree with the EXACT SAME step text (must NEVER be touched!)
        const siblingFeatPath = writeFile(
            root,
            'features/envios.feature',
            [
                '# language: es',
                'Característica: Envíos',
                '  Escenario: Enviar pedido',
                '    Dado el usuario inicia sesión',
                ''
            ].join('\n')
        );
        const siblingPyPath = writeFile(
            root,
            'tests/envios/test_envios.py',
            [
                'from pytest_bdd import given, scenarios',
                '',
                'scenarios("envios.feature")',
                '',
                '@given("el usuario inicia sesión")',
                'def step_login_envios():',
                '    pass',
                ''
            ].join('\n')
        );

        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);
        const snapshot = await service.getOrBuildSnapshot(vscode.Uri.file(root), 'pytest-bdd');
        assert.ok(snapshot);

        const esFeatUri = vscode.Uri.file(esFeatPath);
        const esPyUri = vscode.Uri.file(esPyPath);
        const siblingFeatUri = vscode.Uri.file(siblingFeatPath);
        const siblingPyUri = vscode.Uri.file(siblingPyPath);
        const esFeatSource = fs.readFileSync(esFeatPath, 'utf8');
        const esPySource = fs.readFileSync(esPyPath, 'utf8');
        const esFeatDoc = createTextDocument(esFeatUri, 'feature', esFeatSource);

        // 1. Rename Spanish `Dado ` step backed by triple-quoted decorator
        const edit1 = await service.provideRenameEdits(
            esFeatDoc,
            new vscode.Position(3, 12),
            'el cliente accede al portal',
            snapshot
        );
        assert.ok(edit1);
        assert.strictEqual(edit1.get(siblingFeatUri).length, 0, 'Sibling feature must NEVER be modified');
        assert.strictEqual(edit1.get(siblingPyUri).length, 0, 'Sibling Python module must NEVER be modified');

        const updatedEsFeat = applyWorkspaceEditToText(esFeatSource, edit1, esFeatUri);
        const updatedEsPy = applyWorkspaceEditToText(esPySource, edit1, esPyUri);
        assert.ok(updatedEsFeat.includes('    Dado el cliente accede al portal'));
        assert.ok(updatedEsPy.includes('@given("""el cliente accede al portal""")'));
        assertValidPython3Syntax(pyExe, updatedEsPy, 'triple-quoted Spanish rename');

        // 2. Rename raw-string decorator with an apostrophe (switches raw quote delimiter safely!)
        const edit2 = await service.provideRenameEdits(
            esFeatDoc,
            new vscode.Position(4, 10),
            "confirma el pago en '{moneda}'",
            snapshot
        );
        assert.ok(edit2);
        const updatedEsPy2 = applyWorkspaceEditToText(esPySource, edit2, esPyUri);
        const updatedEsFeat2 = applyWorkspaceEditToText(esFeatSource, edit2, esFeatUri);
        assert.ok(updatedEsFeat2.includes("    Y confirma el pago en 'EUR'"));
        assertValidPython3Syntax(pyExe, updatedEsPy2, 'raw string apostrophe switch');

        // 3. Multi-word German dialect span (`Gegeben sei `) preserves multi-word keyword intact
        const deSpan = resolvePureDialectStepTextSpan(
            '# language: de\nFunktionalität: Konto\n  Szenario: Guthaben\n    Gegeben sei ein aktives Konto\n',
            3
        );
        assert.ok(deSpan);
        assert.strictEqual(deSpan.keyword, 'Gegeben sei');
        assert.strictEqual(deSpan.text, 'ein aktives Konto');
    });

    test('refuses ambiguous, custom-parser, dynamic, concatenated-literal, colliding, unbound, and cancelled renames cleanly', async () => {
        const root = makeTempProject('gherkin-pytest-rename-refuse-');
        writeFile(root, 'pyproject.toml', '[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n');
        const featPath = writeFile(
            root,
            'features/guards.feature',
            [
                'Feature: Rename Guards',
                '  Scenario: Guarded cases',
                '    Given duplicate step',
                '    And a valid step',
                '    And another step',
                '    And custom step',
                '    And concat step',
                ''
            ].join('\n')
        );
        const unboundPath = writeFile(
            root,
            'features/orphan.feature',
            'Feature: Orphan\n  Scenario: None\n    Given orphan step\n'
        );
        const pyPath = writeFile(
            root,
            'tests/test_guards.py',
            [
                'from pytest_bdd import given, scenarios',
                'from pytest_bdd.parsers import StepParser',
                '',
                'scenarios("guards.feature")',
                '',
                'class MyParser(StepParser):',
                '    pass',
                '',
                '@given("duplicate step")',
                'def dup_a():',
                '    pass',
                '',
                '@given("duplicate step")',
                'def dup_b():',
                '    pass',
                '',
                '@given("a valid step")',
                'def valid_a():',
                '    pass',
                '',
                '@given("another step")',
                'def valid_b():',
                '    pass',
                '',
                '@given(MyParser("custom step"))',
                'def custom_s():',
                '    pass',
                '',
                '@given("concat " "step")',
                'def concat_s():',
                '    pass',
                '',
                'DYN = "dynamic"',
                '@given(DYN)',
                'def dyn_s():',
                '    pass',
                ''
            ].join('\n')
        );

        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);
        const snapshot = await service.getOrBuildSnapshot(vscode.Uri.file(root), 'pytest-bdd');
        assert.ok(snapshot);

        const featUri = vscode.Uri.file(featPath);
        const unboundUri = vscode.Uri.file(unboundPath);
        const pyUri = vscode.Uri.file(pyPath);
        const ctx = {
            bindingGraph: snapshot.bindingGraph,
            visibilityIndex: snapshot.visibilityIndex,
            featureAstByCanonicalUri: snapshot.featureAstByCanonicalUri,
            featureSourcesByCanonicalUri: snapshot.featureSourcesByCanonicalUri,
            moduleSourcesByCanonicalUri: snapshot.moduleSourcesByCanonicalUri
        };
        const featCanonical = ResourceIdentity.getCanonicalUriString(featUri);
        const unboundCanonical = ResourceIdentity.getCanonicalUriString(unboundUri);
        const pyCanonical = ResourceIdentity.getCanonicalUriString(pyUri);

        // 1. Ambiguous step refused
        const amb = preparePytestBddStepRename(ctx, featCanonical, 'feature', 2, 12);
        assert.strictEqual(amb.ok, false);
        if (!amb.ok) {
            assert.strictEqual(amb.code, 'ambiguous_step');
        }

        // 2. Unbound feature refused
        const unb = preparePytestBddStepRename(ctx, unboundCanonical, 'feature', 2, 12);
        assert.strictEqual(unb.ok, false);
        if (!unb.ok) {
            assert.strictEqual(unb.code, 'unbound_feature');
        }

        // 3. Custom parser decorator refused
        const customLine = fs.readFileSync(pyPath, 'utf8').split(/\r?\n/).findIndex(l => l.includes('@given(MyParser'));
        const cust = preparePytestBddStepRename(ctx, pyCanonical, 'python', customLine, 10);
        assert.strictEqual(cust.ok, false);
        if (!cust.ok) {
            assert.strictEqual(cust.code, 'unsupported_parser');
        }

        // 4. Concatenated literal decorator refused
        const concatLine = fs.readFileSync(pyPath, 'utf8').split(/\r?\n/).findIndex(l => l.includes('"concat " "step"'));
        const conc = preparePytestBddStepRename(ctx, pyCanonical, 'python', concatLine, 10);
        assert.strictEqual(conc.ok, false);
        if (!conc.ok) {
            assert.strictEqual(conc.code, 'concatenated_literal');
        }

        // 5. Dynamic decorator refused
        const dynLine = fs.readFileSync(pyPath, 'utf8').split(/\r?\n/).findIndex(l => l.includes('@given(DYN)'));
        const dyn = preparePytestBddStepRename(ctx, pyCanonical, 'python', dynLine, 8);
        assert.strictEqual(dyn.ok, false);
        if (!dyn.ok) {
            assert.strictEqual(dyn.code, 'dynamic_decorator');
        }

        // 6. Collision with existing visible step refused (renaming "a valid step" -> "another step")
        const coll = planPytestBddStepRename(ctx, featCanonical, 'feature', 3, 10, 'another step');
        assert.strictEqual(coll.ok, false);
        if (!coll.ok) {
            assert.strictEqual(coll.code, 'name_collision');
        }

        // 7. Cancelled token returns cancelled with zero edits
        const cancelled = planPytestBddStepRename(
            { ...ctx, isCancelled: () => true },
            featCanonical,
            'feature',
            3,
            10,
            'renamed valid step'
        );
        assert.strictEqual(cancelled.ok, false);
        if (!cancelled.ok) {
            assert.strictEqual(cancelled.code, 'cancelled');
        }

        // 8. Pure helper checks: dialect span, raw backslash fallback, and invalid new placeholder rejection
        const frSpan = resolvePureDialectStepTextSpan(
            "# language: fr\nFonctionnalité: Demo\n  Scénario: Test\n    Lorsqu'il clique\n",
            3
        );
        assert.ok(frSpan);
        assert.strictEqual(frSpan.keyword, "Lorsqu'");
        assert.strictEqual(frSpan.text, 'il clique');

        const rawFallback = encodePytestBddPatternForLiteral('ends with \\', {
            prefix: 'r',
            quoteDelimiter: "'",
            isRaw: true
        });
        assert.strictEqual(rawFallback.mode, 'literal');
        assert.strictEqual(rawFallback.text, "'ends with \\\\'");

        const badRewrite = rewritePytestBddStepUsageForRename(
            'item {id:d}',
            'item {id:d} by {new_param}',
            'parse',
            'item 42',
            false
        );
        assert.strictEqual(badRewrite, null);

        const posOutside = resolvePytestBddPatternAtPosition('def plain():\n    pass\n', 0, 4);
        assert.strictEqual(posOutside.kind, 'outside');
    });

    test('isolates nested Behave and pytest-bdd subprojects inside the same workspace without false ambiguity', async () => {
        const service = new PytestBddEditorIntelligenceService();
        disposables.push(service);

        const behaveHelloUri = vscode.Uri.file(
            path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'behave', 'features', 'hello.feature')
        );
        const pytestCoreUri = vscode.Uri.file(
            path.join(PYTEST_BDD_FIXTURE_ROOT, 'features', 'core_parity.feature')
        );

        // Resolving WITHOUT overrideRootUri inside the monorepo must route each nested fixture cleanly
        const behaveRouting = await service.resolveRoutingForUri(behaveHelloUri);
        assert.strictEqual(
            behaveRouting.decision,
            'behave',
            'Nested Behave fixture inside monorepo must route to behave, not ambiguous'
        );

        const pytestRouting = await service.resolveRoutingForUri(pytestCoreUri);
        assert.strictEqual(
            pytestRouting.decision,
            'pytest-bdd',
            'Nested pytest-bdd fixture inside monorepo must route to pytest-bdd, not ambiguous'
        );
    });
});
