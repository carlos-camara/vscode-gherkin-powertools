import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { GherkinRenameProvider } from '../../renameProvider';
import {
    StepRefactoringService,
    resolveDialectStepTextSpan,
    rewriteStepUsageForRename
} from '../../refactoring';
import { WorkspaceGraph } from '../../graph';
import { SymbolCache } from '../../cache';
import { dialectService } from '../../dialect';
import { parseExecuteSteps } from '../../tokenizer';
import { resolvePytestBddPatternAtPosition } from '../../frameworks/pytestBddRefactoring';
import { GherkinContextService } from '../../activation/contextService';

function createInMemoryDoc(uri: vscode.Uri, text: string, languageId: string): vscode.TextDocument {
    const lines = text.split(/\r?\n/);
    return {
        uri,
        languageId,
        version: 1,
        isClosed: false,
        lineCount: lines.length,
        getText: () => text,
        lineAt: (line: number) => ({
            text: lines[line] ?? '',
            range: new vscode.Range(line, 0, line, (lines[line] ?? '').length)
        })
    } as unknown as vscode.TextDocument;
}

function stubOpenTextDocumentForMap(
    sandbox: sinon.SinonSandbox,
    docsByPath: ReadonlyMap<string, vscode.TextDocument>
): void {
    const origOpen = vscode.workspace.openTextDocument.bind(vscode.workspace);
    sandbox.stub(vscode.workspace, 'openTextDocument').callsFake(async (target: any) => {
        const uri = target instanceof vscode.Uri ? target : (typeof target === 'string' ? vscode.Uri.file(target) : undefined);
        if (uri) {
            const found = docsByPath.get(uri.fsPath.toLowerCase());
            if (found) {
                return found;
            }
        }
        return origOpen(target);
    });
}

function applyTextEdits(text: string, edits: readonly vscode.TextEdit[]): string {
    const lines = text.split('\n');
    const lineStarts: number[] = [];
    let offset = 0;
    for (const line of lines) {
        lineStarts.push(offset);
        offset += line.length + 1;
    }
    const toOffset = (pos: vscode.Position): number => (lineStarts[pos.line] ?? text.length) + pos.character;
    const sorted = [...edits].sort((a, b) => toOffset(b.range.start) - toOffset(a.range.start));
    let out = text;
    for (const e of sorted) {
        out = out.slice(0, toOffset(e.range.start)) + e.newText + out.slice(toOffset(e.range.end));
    }
    return out;
}

suite('Multilingual Step Rename & Outline Placeholder Preservation Test Suite', function () {
    this.timeout(15000);

    let sandbox: sinon.SinonSandbox;
    let tmpDir: string;

    setup(() => {
        sandbox = sinon.createSandbox();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-step-rename-'));
    });

    teardown(() => {
        sandbox.restore();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('resolveDialectStepTextSpan preserves multi-word, elided apostrophe, and continuation keywords with extra spacing', () => {
        const es = dialectService.getDialectByLanguageCode('es');
        const de = dialectService.getDialectByLanguageCode('de');
        const fr = dialectService.getDialectByLanguageCode('fr');
        const en = dialectService.getDialectByLanguageCode('en');

        const esSpan = resolveDialectStepTextSpan('    Dado   el usuario inicia sesión', es);
        assert.ok(esSpan);
        assert.strictEqual(esSpan.keyword, 'Dado');
        assert.strictEqual(esSpan.text, 'el usuario inicia sesión');
        assert.strictEqual(esSpan.startCol, 11);

        const deMultiSpan = resolveDialectStepTextSpan('    Gegeben sei   der Benutzer ist eingeloggt', de);
        assert.ok(deMultiSpan);
        assert.strictEqual(deMultiSpan.keyword, 'Gegeben sei');
        assert.strictEqual(deMultiSpan.text, 'der Benutzer ist eingeloggt');
        assert.strictEqual(deMultiSpan.startCol, 18);

        const deSpan = resolveDialectStepTextSpan('    Wenn\tder Benutzer klickt', de);
        assert.ok(deSpan);
        assert.strictEqual(deSpan.keyword, 'Wenn');
        assert.strictEqual(deSpan.text, 'der Benutzer klickt');
        assert.strictEqual(deSpan.startCol, 9);

        const frSpan = resolveDialectStepTextSpan("    Lorsqu'un client valide le panier", fr);
        assert.ok(frSpan);
        assert.strictEqual(frSpan.keyword, "Lorsqu'");
        assert.strictEqual(frSpan.text, 'un client valide le panier');
        assert.strictEqual(frSpan.startCol, 11);

        const enAndSpan = resolveDialectStepTextSpan('    And  the cart is ready', en);
        assert.ok(enAndSpan);
        assert.strictEqual(enAndSpan.keyword, 'And');
        assert.strictEqual(enAndSpan.text, 'the cart is ready');
        assert.strictEqual(enAndSpan.startCol, 9);
    });

    test('Normal success case: renames multilingual Dado, Wenn, Lorsqu\', Y, Und, and And steps across dialects preserving every keyword and indentation', async () => {
        const stepsPath = path.join(tmpDir, 'steps_i18n.py');
        const esPath = path.join(tmpDir, 'es.feature');
        const dePath = path.join(tmpDir, 'de.feature');
        const frPath = path.join(tmpDir, 'fr.feature');
        const enPath = path.join(tmpDir, 'en.feature');

        const stepsContent = [
            'from behave import given, when, step',
            '',
            "@step('the account is active')",
            'def step_account_active(context):',
            '    pass',
            '',
            "@when('the user submits the form')",
            'def step_submit(context):',
            '    pass',
            ''
        ].join('\n');

        const esContent = [
            '# language: es',
            'Característica: Cuentas',
            '  Escenario: Acceso',
            '    Dado the account is active',
            '    Y   the account is active',
            '    Cuando the user submits the form',
            ''
        ].join('\n');

        const deContent = [
            '# language: de',
            'Funktionalität: Konten',
            '  Szenario: Anmeldung',
            '    Angenommen the account is active',
            '    Und the account is active',
            '    Wenn the user submits the form',
            ''
        ].join('\n');

        const frContent = [
            '# language: fr',
            'Fonctionnalité: Comptes',
            '  Scénario: Connexion',
            "    Soit the account is active",
            "    Et the account is active",
            "    Lorsqu'the user submits the form",
            ''
        ].join('\n');

        const enContent = [
            'Feature: Accounts',
            '  Scenario: Access',
            '    Given the account is active',
            '    And the account is active',
            '    When the user submits the form',
            ''
        ].join('\n');

        fs.writeFileSync(stepsPath, stepsContent, 'utf8');
        fs.writeFileSync(esPath, esContent, 'utf8');
        fs.writeFileSync(dePath, deContent, 'utf8');
        fs.writeFileSync(frPath, frContent, 'utf8');
        fs.writeFileSync(enPath, enContent, 'utf8');

        const stepsUri = vscode.Uri.file(stepsPath);
        const esUri = vscode.Uri.file(esPath);
        const deUri = vscode.Uri.file(dePath);
        const frUri = vscode.Uri.file(frPath);
        const enUri = vscode.Uri.file(enPath);

        const cache = new SymbolCache();
        cache.state = 'ready';
        (cache as unknown as { initPromise: Promise<void> }).initPromise = Promise.resolve();
        await cache.updateFile(stepsUri);

        const graph = new WorkspaceGraph(cache);
        sandbox.stub(graph, 'initialize').resolves();
        await graph.applyFileRenames({
            oldRoots: [],
            newFeatureUris: [esUri, deUri, frUri, enUri],
            newStepUris: [stepsUri],
            stepDefinitionsChanged: true
        });

        const refactoring = new StepRefactoringService(graph, cache);
        const renameProvider = new GherkinRenameProvider(refactoring, graph);

        const esDoc = createInMemoryDoc(esUri, esContent, 'feature');
        const deDoc = createInMemoryDoc(deUri, deContent, 'feature');
        const frDoc = createInMemoryDoc(frUri, frContent, 'feature');
        const enDoc = createInMemoryDoc(enUri, enContent, 'feature');
        const stepsDoc = createInMemoryDoc(stepsUri, stepsContent, 'python');
        stubOpenTextDocumentForMap(sandbox, new Map([
            [esUri.fsPath.toLowerCase(), esDoc],
            [deUri.fsPath.toLowerCase(), deDoc],
            [frUri.fsPath.toLowerCase(), frDoc],
            [enUri.fsPath.toLowerCase(), enDoc],
            [stepsUri.fsPath.toLowerCase(), stepsDoc]
        ]));

        try {
            // 1. prepareRename from Spanish `Dado` and `Y` lines returns exact text ranges without touching keywords
            const prepDado = await renameProvider.prepareRename(esDoc, new vscode.Position(3, 12), {} as vscode.CancellationToken) as { range: vscode.Range; placeholder: string };
            assert.strictEqual(prepDado.placeholder, 'the account is active');
            assert.strictEqual(prepDado.range.start.character, 9);
            assert.strictEqual(prepDado.range.end.character, 30);

            const prepY = await renameProvider.prepareRename(esDoc, new vscode.Position(4, 10), {} as vscode.CancellationToken) as { range: vscode.Range; placeholder: string };
            assert.strictEqual(prepY.placeholder, 'the account is active');
            assert.strictEqual(prepY.range.start.character, 8); // preserves '    Y   '

            // 2. Rename triggered from Spanish `Dado` updates Python + ES + DE + FR + EN cleanly
            const edit = await renameProvider.provideRenameEdits(esDoc, new vscode.Position(3, 12), 'the customer profile is active', {} as vscode.CancellationToken);
            assert.ok(edit, 'Expected WorkspaceEdit for multilingual rename');

            const getUpdated = (uri: vscode.Uri, original: string): string => {
                const entry = edit.entries().find(([u]) => u.fsPath.toLowerCase() === uri.fsPath.toLowerCase());
                assert.ok(entry, `Expected edit entry for ${uri.fsPath}`);
                return applyTextEdits(original, entry[1]);
            };

            const updatedSteps = getUpdated(stepsUri, stepsContent);
            assert.ok(updatedSteps.includes("@step('the customer profile is active')"));
            assert.ok(updatedSteps.includes("@when('the user submits the form')"), 'Unrelated step definition must remain untouched');

            const updatedEs = getUpdated(esUri, esContent);
            assert.ok(updatedEs.includes('    Dado the customer profile is active'));
            assert.ok(updatedEs.includes('    Y   the customer profile is active'));
            assert.ok(updatedEs.includes('    Cuando the user submits the form'), 'Unrelated step must remain untouched');

            const updatedDe = getUpdated(deUri, deContent);
            assert.ok(updatedDe.includes('    Angenommen the customer profile is active'));
            assert.ok(updatedDe.includes('    Und the customer profile is active'));
            assert.ok(updatedDe.includes('    Wenn the user submits the form'));

            const updatedFr = getUpdated(frUri, frContent);
            assert.ok(updatedFr.includes('    Soit the customer profile is active'));
            assert.ok(updatedFr.includes('    Et the customer profile is active'));
            assert.ok(updatedFr.includes("    Lorsqu'the user submits the form"));

            const updatedEn = getUpdated(enUri, enContent);
            assert.ok(updatedEn.includes('    Given the customer profile is active'));
            assert.ok(updatedEn.includes('    And the customer profile is active'));

            // 3. Rename triggered from German `Wenn` updates French `Lorsqu'` without corrupting the apostrophe keyword
            const prepWenn = await renameProvider.prepareRename(deDoc, new vscode.Position(5, 12), {} as vscode.CancellationToken) as { range: vscode.Range; placeholder: string };
            assert.strictEqual(prepWenn.placeholder, 'the user submits the form');
            assert.strictEqual(prepWenn.range.start.character, 9);

            const whenEdit = await renameProvider.provideRenameEdits(deDoc, new vscode.Position(5, 12), 'the user confirms the form', {} as vscode.CancellationToken);
            assert.ok(whenEdit);
            const frWhenEntry = whenEdit.entries().find(([u]) => u.fsPath.toLowerCase() === frUri.fsPath.toLowerCase());
            assert.ok(frWhenEntry);
            const updatedFrWhen = applyTextEdits(frContent, frWhenEntry[1]);
            assert.ok(updatedFrWhen.includes("    Lorsqu'the user confirms the form"), "French elided keyword Lorsqu' must be preserved intact");
        } finally {
            graph.dispose();
            cache.dispose();
        }
    });

    test('Scenario Outline placeholders (<param>) and typed {param:d} syntax are preserved across multilingual rename', async () => {
        // Direct unit check on rewriteStepUsageForRename with typed parse specifiers + outline `<placeholders>`
        const rewrittenOutline = rewriteStepUsageForRename(
            'el usuario {nombre} compra {cantidad:d} artículos',
            'el cliente {nombre} adquiere {cantidad:d} productos',
            'parse',
            'el usuario <cliente> compra <unidades> artículos'
        );
        assert.strictEqual(rewrittenOutline, 'el cliente <cliente> adquiere <unidades> productos');

        const rewrittenMixed = rewriteStepUsageForRename(
            'el usuario {nombre} compra {cantidad:d} artículos',
            'el cliente {nombre} adquiere {cantidad:d} productos',
            'parse',
            'el usuario <cliente> compra 5 artículos'
        );
        assert.strictEqual(rewrittenMixed, 'el cliente <cliente> adquiere 5 productos');

        // Full WorkspaceGraph + RenameProvider integration test
        const stepsPath = path.join(tmpDir, 'steps_outline.py');
        const featurePath = path.join(tmpDir, 'outline_es.feature');

        const stepsContent = [
            'from behave import given',
            '',
            "@given('el usuario {nombre} compra {cantidad:d} artículos')",
            'def step_buy(context, nombre, cantidad):',
            '    pass',
            ''
        ].join('\n');

        const featureContent = [
            '# language: es',
            'Característica: Compras',
            '  Escenario: Compra directa',
            '    Dado el usuario Ana compra 3 artículos',
            '',
            '  Esquema del escenario: Compra parametrizada',
            '    Dado el usuario <cliente> compra <unidades> artículos',
            '    Y el usuario <cliente> compra 5 artículos',
            '    Ejemplos:',
            '      | cliente | unidades |',
            '      | Luis    | 2        |',
            '      | Marta   | 4        |',
            ''
        ].join('\n');

        fs.writeFileSync(stepsPath, stepsContent, 'utf8');
        fs.writeFileSync(featurePath, featureContent, 'utf8');

        const stepsUri = vscode.Uri.file(stepsPath);
        const featureUri = vscode.Uri.file(featurePath);

        const cache = new SymbolCache();
        cache.state = 'ready';
        (cache as unknown as { initPromise: Promise<void> }).initPromise = Promise.resolve();
        await cache.updateFile(stepsUri);

        const graph = new WorkspaceGraph(cache);
        sandbox.stub(graph, 'initialize').resolves();
        await graph.applyFileRenames({
            oldRoots: [],
            newFeatureUris: [featureUri],
            newStepUris: [stepsUri],
            stepDefinitionsChanged: true
        });

        const refactoring = new StepRefactoringService(graph, cache);
        const renameProvider = new GherkinRenameProvider(refactoring, graph);

        const featureDoc = createInMemoryDoc(featureUri, featureContent, 'feature');
        const stepsDoc = createInMemoryDoc(stepsUri, stepsContent, 'python');
        stubOpenTextDocumentForMap(sandbox, new Map([
            [featureUri.fsPath.toLowerCase(), featureDoc],
            [stepsUri.fsPath.toLowerCase(), stepsDoc]
        ]));

        try {
            // prepareRename on Scenario Outline step pre-fills the parameterized definition pattern
            const prep = await renameProvider.prepareRename(featureDoc, new vscode.Position(6, 15), {} as vscode.CancellationToken) as { range: vscode.Range; placeholder: string };
            assert.strictEqual(prep.placeholder, 'el usuario {nombre} compra {cantidad:d} artículos');
            assert.strictEqual(prep.range.start.character, 9);

            const edit = await renameProvider.provideRenameEdits(
                featureDoc,
                new vscode.Position(6, 15),
                'el cliente {nombre} adquiere {cantidad:d} productos',
                {} as vscode.CancellationToken
            );
            assert.ok(edit, 'Scenario Outline rename must succeed without aborting on typed <placeholders>');

            const stepsEntry = edit.entries().find(([u]) => u.fsPath.toLowerCase() === stepsUri.fsPath.toLowerCase());
            const featEntry = edit.entries().find(([u]) => u.fsPath.toLowerCase() === featureUri.fsPath.toLowerCase());
            assert.ok(stepsEntry && featEntry);

            const updatedSteps = applyTextEdits(stepsContent, stepsEntry[1]);
            assert.ok(updatedSteps.includes("@given('el cliente {nombre} adquiere {cantidad:d} productos')"));

            const updatedFeature = applyTextEdits(featureContent, featEntry[1]);
            assert.ok(updatedFeature.includes('    Dado el cliente Ana adquiere 3 productos'));
            assert.ok(updatedFeature.includes('    Dado el cliente <cliente> adquiere <unidades> productos'));
            assert.ok(updatedFeature.includes('    Y el cliente <cliente> adquiere 5 productos'));
            assert.ok(updatedFeature.includes('      | Luis    | 2        |'), 'Examples table must remain untouched');
        } finally {
            graph.dispose();
            cache.dispose();
        }
    });

    test('Failure paths: empty rename, unknown parameter, DocString false step, ambiguous/unsupported step, and untrusted workspace leave no inconsistent state', async () => {
        const stepsPath = path.join(tmpDir, 'steps_fail.py');
        const featurePath = path.join(tmpDir, 'fail_es.feature');

        const stepsContent = [
            'from behave import given, use_step_matcher',
            'use_step_matcher("re")',
            "@given(r'step regex plain')",
            'def step_re_plain(context):',
            '    pass',
            ''
        ].join('\n');

        const featureContent = [
            '# language: es',
            'Característica: Fallos',
            '  Escenario: DocString',
            '    Dado step regex plain',
            '      """',
            '      Dado esto es texto dentro de un docstring',
            '      """',
            ''
        ].join('\n');

        fs.writeFileSync(stepsPath, stepsContent, 'utf8');
        fs.writeFileSync(featurePath, featureContent, 'utf8');

        const stepsUri = vscode.Uri.file(stepsPath);
        const featureUri = vscode.Uri.file(featurePath);

        const cache = new SymbolCache();
        cache.state = 'ready';
        (cache as unknown as { initPromise: Promise<void> }).initPromise = Promise.resolve();
        await cache.updateFile(stepsUri);

        const graph = new WorkspaceGraph(cache);
        sandbox.stub(graph, 'initialize').resolves();
        await graph.applyFileRenames({
            oldRoots: [],
            newFeatureUris: [featureUri],
            newStepUris: [stepsUri],
            stepDefinitionsChanged: true
        });

        const refactoring = new StepRefactoringService(graph, cache);
        const renameProvider = new GherkinRenameProvider(refactoring, graph);
        const warnStub = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);

        const featureDoc = createInMemoryDoc(featureUri, featureContent, 'feature');
        const stepsDoc = createInMemoryDoc(stepsUri, stepsContent, 'python');
        stubOpenTextDocumentForMap(sandbox, new Map([
            [featureUri.fsPath.toLowerCase(), featureDoc],
            [stepsUri.fsPath.toLowerCase(), stepsDoc]
        ]));

        try {
            // 1. Raw regex decorator without re.compile stays raw string (no spurious re.compile injection)
            const reEdit = await renameProvider.provideRenameEdits(featureDoc, new vscode.Position(3, 12), 'step regex renamed', {} as vscode.CancellationToken);
            assert.ok(reEdit);
            const pyEntry = reEdit.entries().find(([u]) => u.fsPath.toLowerCase() === stepsUri.fsPath.toLowerCase());
            assert.ok(pyEntry);
            const updatedPy = applyTextEdits(stepsContent, pyEntry[1]);
            assert.ok(updatedPy.includes("@given(r'step regex renamed')"), `Expected raw regex string without re.compile, got: ${updatedPy}`);
            assert.ok(!updatedPy.includes('re.compile('));

            // 2. Empty/whitespace newName aborts cleanly with warning
            const emptyEdit = await renameProvider.provideRenameEdits(featureDoc, new vscode.Position(3, 12), '   ', {} as vscode.CancellationToken);
            assert.strictEqual(emptyEdit, undefined);
            assert.ok(warnStub.called);

            // 3. Cursor inside a DocString line starting with `Dado ` must be rejected by prepareRename
            await assert.rejects(
                renameProvider.prepareRename(featureDoc, new vscode.Position(5, 12), {} as vscode.CancellationToken),
                /You cannot rename this element/
            );

            // 4. Ambiguous and unsupported step nodes fail with clear errors and return undefined edits
            const origGetStepNodes = graph.currentGeneration.getAllStepNodes.bind(graph.currentGeneration);
            const stepStub = sandbox.stub(graph.currentGeneration, 'getAllStepNodes').callsFake(() => [
                {
                    id: `${featureUri.toString().toLowerCase()}:4`,
                    uri: featureUri.toString(),
                    line: 4,
                    text: 'step regex plain',
                    keyword: 'Dado ',
                    resolutionStatus: 'ambiguous'
                } as any
            ]);
            // Use canonical key matching
            stepStub.callsFake(() => {
                const real = origGetStepNodes();
                return real.map(n => ({ ...n, resolutionStatus: 'ambiguous' as const }));
            });
            await assert.rejects(
                renameProvider.prepareRename(featureDoc, new vscode.Position(3, 12), {} as vscode.CancellationToken),
                /ambiguous/i
            );
            assert.strictEqual(
                await renameProvider.provideRenameEdits(featureDoc, new vscode.Position(3, 12), 'anything', {} as vscode.CancellationToken),
                undefined
            );

            stepStub.callsFake(() => {
                const real = origGetStepNodes();
                return real.map(n => ({ ...n, resolutionStatus: 'unsupported' as const }));
            });
            await assert.rejects(
                renameProvider.prepareRename(featureDoc, new vscode.Position(3, 12), {} as vscode.CancellationToken),
                /unsupported|dynamic/i
            );
            stepStub.restore();

            // 5. Untrusted workspace blocks provideRenameEdits directly
            const origTrusted = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted');
            Object.defineProperty(vscode.workspace, 'isTrusted', { get: () => false, configurable: true });
            try {
                const untrustedEdit = await renameProvider.provideRenameEdits(featureDoc, new vscode.Position(3, 12), 'blocked', {} as vscode.CancellationToken);
                assert.strictEqual(untrustedEdit, undefined);
            } finally {
                if (origTrusted) {
                    Object.defineProperty(vscode.workspace, 'isTrusted', origTrusted);
                } else {
                    Object.defineProperty(vscode.workspace, 'isTrusted', { get: () => true, configurable: true });
                }
            }
        } finally {
            graph.dispose();
            cache.dispose();
        }
    });

    test('parseExecuteSteps handles localized and * steps, GherkinContextService enables context menu on localized steps, and pytest-bdd prepareRename rejects cursor outside pattern string', () => {
        // 1. parseExecuteSteps supports Spanish, German, French, and `*` steps
        const pyWithExecute = [
            'def step_combo(context):',
            '    context.execute_steps("""',
            '        Dado un carrito vacío',
            '        Wenn ich bezahle',
            '        * un paso comodín',
            '    """)',
            ''
        ].join('\n');
        const blocks = parseExecuteSteps(pyWithExecute);
        assert.strictEqual(blocks.length, 1);
        assert.deepStrictEqual(
            blocks[0].map(s => [s.keyword, s.text]),
            [
                ['Dado', 'un carrito vacío'],
                ['Wenn', 'ich bezahle'],
                ['*', 'un paso comodín']
            ]
        );

        // 2. GherkinContextService sets isCursorOnStep=true for localized Spanish steps
        const execStub = sandbox.stub(vscode.commands, 'executeCommand').resolves(undefined);
        const ctxService = new GherkinContextService();
        try {
            const esDoc = createInMemoryDoc(
                vscode.Uri.file(path.join(tmpDir, 'menu_es.feature')),
                '# language: es\nCaracterística: C\n  Escenario: E\n    Dado un paso\n',
                'feature'
            );
            (ctxService as unknown as { updateCursorContext: (e: vscode.TextEditor) => void }).updateCursorContext({
                document: esDoc,
                selection: new vscode.Selection(3, 8, 3, 8)
            } as unknown as vscode.TextEditor);
            assert.ok(
                execStub.calledWith('setContext', 'gherkinPowerTools.isCursorOnStep', true),
                'Context menu key isCursorOnStep must be true on localized Dado step'
            );
        } finally {
            ctxService.dispose();
        }

        // 3. resolvePytestBddPatternAtPosition rejects cursor on @given(, parsers.parse(, or target_fixture=
        const pyMod = [
            'from pytest_bdd import given, parsers',
            '@given(parsers.parse("user {name}"), target_fixture="active_user")',
            'def step_user(name):',
            '    return name',
            ''
        ].join('\n');
        assert.strictEqual(resolvePytestBddPatternAtPosition(pyMod, 1, 2).kind, 'outside', 'Cursor on @given must be rejected');
        assert.strictEqual(resolvePytestBddPatternAtPosition(pyMod, 1, 10).kind, 'outside', 'Cursor on parsers.parse must be rejected');
        assert.strictEqual(
            resolvePytestBddPatternAtPosition(pyMod, 1, pyMod.split('\n')[1].indexOf('active_user') + 2).kind,
            'outside',
            'Cursor on target_fixture value must not hijack step pattern rename'
        );
        assert.strictEqual(
            resolvePytestBddPatternAtPosition(pyMod, 1, pyMod.split('\n')[1].indexOf('user {name}') + 2).kind,
            'valid',
            'Cursor inside pattern string must succeed'
        );
    });
});
