import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
    buildGeneratedStepDefinition,
    batchCreateStepDefinitions,
    createStepDefinition,
    extractGeneratedStepParameters,
    generateStepFunctionName,
    hasExistingStepDefinition,
    PYTHON_RESERVED_KEYWORDS,
    sanitizePythonParameterName,
    serializeToPythonRegexLiteral,
    serializeToPythonString
} from '../../codeAction';
import { SymbolCache } from '../../cache';
import { discoveryService } from '../../discovery';
import { WorkspaceGraph } from '../../graph';
import { StepRefactoringService, formatPythonStringLiteral } from '../../refactoring';
import { detectActiveStepMatcher } from '../../tokenizer';
import { resolveUniquePythonFunctionName } from '../../utils/stepDefinitionGenerator';
import { buildPytestBddQuickFixStub } from '../../frameworks/pytestBddEditorService';

function findPythonBinary(): string | undefined {
    const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
    for (const cmd of candidates) {
        const probe = cp.spawnSync(cmd, ['--version'], { encoding: 'utf8', timeout: 5000 });
        if (!probe.error && probe.status === 0) {
            return cmd;
        }
    }
    return undefined;
}

const PYTHON_BIN = findPythonBinary();

function assertValidPythonSyntax(source: string, label: string): void {
    if (!PYTHON_BIN) {
        return;
    }
    const result = cp.spawnSync(
        PYTHON_BIN,
        ['-c', 'import ast, sys; ast.parse(sys.stdin.buffer.read())'],
        { input: Buffer.from(source, 'utf8'), encoding: 'utf8', timeout: 5000 }
    );
    assert.strictEqual(
        result.status,
        0,
        `Expected syntactically valid Python for ${label}, but ast.parse failed:\n${result.stderr}\n--- SOURCE ---\n${source}`
    );
}

function createMockDoc(text: string, uri: vscode.Uri, version: number = 1, languageId: string = 'feature'): vscode.TextDocument {
    const lines = text.split('\n');
    return {
        uri,
        version,
        isClosed: false,
        languageId,
        getText: (range?: vscode.Range) => {
            if (!range) {
                return text;
            }
            const startOffset = lines.slice(0, range.start.line).reduce((acc, l) => acc + l.length + 1, 0) + range.start.character;
            const endOffset = lines.slice(0, range.end.line).reduce((acc, l) => acc + l.length + 1, 0) + range.end.character;
            return text.slice(startOffset, endOffset);
        },
        lineCount: lines.length,
        lineAt: (line: number) => ({
            text: lines[line] ?? '',
            range: new vscode.Range(line, 0, line, (lines[line] ?? '').length)
        }),
        save: async () => true
    } as unknown as vscode.TextDocument;
}

suite('Generated Step Definitions Validation Suite', () => {
    let tempDir: string;
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-gen-steps-'));
    });

    teardown(() => {
        sandbox.restore();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('Normal success: generated parse, cfparse, and re step definitions parse as valid Python and resolve intended steps', async () => {
        const cases: Array<{
            matcher: 'parse' | 'cfparse' | 're';
            header: string;
            stepText: string;
            concreteText: string;
            keyword: 'given' | 'when' | 'then';
        }> = [
            {
                matcher: 'parse',
                header: 'from behave import given, when, then, step\n',
                stepText: 'the customer "Alice" deposits 250.50 EUR',
                concreteText: 'the customer "Alice" deposits 250.50 EUR',
                keyword: 'given'
            },
            {
                matcher: 'cfparse',
                header: 'from behave import given, when, then, step, use_step_matcher\nuse_step_matcher("cfparse")\n',
                stepText: 'the user <user-name> orders 3 items',
                concreteText: 'the user Bob orders 3 items',
                keyword: 'when'
            },
            {
                matcher: 're',
                header: 'from behave import given, when, then, step, use_step_matcher\nuse_step_matcher("re")\n',
                stepText: 'the invoice total is $19.99 (USD) for "Acme Corp"',
                concreteText: 'the invoice total is $19.99 (USD) for "Acme Corp"',
                keyword: 'then'
            }
        ];

        for (let idx = 0; idx < cases.length; idx++) {
            const c = cases[idx];
            assert.strictEqual(detectActiveStepMatcher(c.header), c.matcher, `Should detect active matcher ${c.matcher}`);

            const generated = buildGeneratedStepDefinition(c.stepText, c.keyword, { existingContent: c.header });
            assert.strictEqual(generated.matcherType, c.matcher);

            const fullPython = `${c.header}\n${generated.code}`;
            assertValidPythonSyntax(fullPython, `${c.matcher} generated step`);

            const pyPath = path.join(tempDir, `steps_${c.matcher}_${idx}.py`);
            fs.writeFileSync(pyPath, fullPython, 'utf8');
            const pyUri = vscode.Uri.file(pyPath);

            const cache = new SymbolCache();
            (cache as unknown as { isInitialized: boolean }).isInitialized = true;
            await cache.updateFile(pyUri);

            const resolution = await cache.resolveStep(c.concreteText, c.keyword);
            assert.strictEqual(
                resolution.status,
                'resolved',
                `Generated ${c.matcher} step should resolve "${c.concreteText}", got ${resolution.status}`
            );
            assert.strictEqual(resolution.matches.length, 1);
            assert.strictEqual(resolution.matches[0].functionName, generated.funcName);
        }
    });

    test('Quotes, backslashes, literal braces, empty quotes, and control characters escape safely and resolve', async () => {
        const edgeSteps: Array<{ matcher: 'parse' | 're'; stepText: string; keyword: 'given' | 'when' | 'then' }> = [
            { matcher: 'parse', stepText: "I'm on Windows at C:\\Users\\demo\\file.txt", keyword: 'given' },
            { matcher: 'parse', stepText: 'the payload is {"ok": true} with {raw} braces', keyword: 'when' },
            { matcher: 'parse', stepText: 'user enters "" in field "notes"', keyword: 'when' },
            { matcher: 'parse', stepText: 'user says "hello \\"world\\"" on 15" display', keyword: 'then' },
            { matcher: 're', stepText: "I'm at C:\\temp\\report.csv", keyword: 'given' },
            { matcher: 're', stepText: 'I\'m saying "hi" at C:\\temp', keyword: 'when' },
            { matcher: 're', stepText: 'user enters "" and says "hello \\"world\\""', keyword: 'then' }
        ];

        for (let idx = 0; idx < edgeSteps.length; idx++) {
            const c = edgeSteps[idx];
            const header = c.matcher === 're'
                ? 'from behave import given, when, then, step, use_step_matcher\nuse_step_matcher("re")\n'
                : 'from behave import given, when, then, step\n';

            const generated = buildGeneratedStepDefinition(c.stepText, c.keyword, { existingContent: header });
            const fullPython = `${header}\n${generated.code}`;
            assertValidPythonSyntax(fullPython, `edge case ${idx} (${c.matcher})`);

            const pyPath = path.join(tempDir, `edge_${c.matcher}_${idx}.py`);
            fs.writeFileSync(pyPath, fullPython, 'utf8');

            const cache = new SymbolCache();
            (cache as unknown as { isInitialized: boolean }).isInitialized = true;
            await cache.updateFile(vscode.Uri.file(pyPath));

            const resolution = await cache.resolveStep(c.stepText, c.keyword);
            assert.strictEqual(
                resolution.status,
                'resolved',
                `Edge case ${idx} (${c.matcher}) failed to resolve "${c.stepText}": pattern=${generated.pattern}`
            );
        }

        // Control chars and odd trailing backslashes must also produce syntactically valid Python literals
        assertValidPythonSyntax(`x = ${serializeToPythonString('line1\nline2\r\t\x00\u2028')}\n`, 'control chars u-string');
        assertValidPythonSyntax(`x = ${serializeToPythonRegexLiteral('^trailing\\\\\\')}\n`, 'odd trailing backslash re literal');
        assertValidPythonSyntax(`x = ${formatPythonStringLiteral("path\\to\\file\ninjected'\"line", false)}\n`, 'formatPythonStringLiteral non-raw');
        assertValidPythonSyntax(`x = ${formatPythonStringLiteral('trailing\\', true)}\n`, 'formatPythonStringLiteral raw fallback');
    });

    test('Unicode step text and Python reserved keywords always generate valid identifiers and resolve', async () => {
        for (const kw of ['class', 'return', 'async', 'await', 'import', 'lambda', 'for', 'from', 'def', 'yield']) {
            const fnName = generateStepFunctionName(kw);
            assert.strictEqual(fnName, `step_${kw}`, `Keyword '${kw}' must be prefixed`);
            assert.ok(!PYTHON_RESERVED_KEYWORDS.has(fnName));
        }

        // Unicode-only and digit-prefixed step texts
        assert.strictEqual(generateStepFunctionName('日本語のステップ'), 'step_impl');
        assert.strictEqual(generateStepFunctionName('🚀✨'), 'step_impl');
        assert.strictEqual(generateStepFunctionName('404 error'), 'step_404_error');

        const unicodeSteps = [
            'el usuario recibe café con leche y 2 croissants',
            'der Kunde prüft die Größe für "München"',
            '日本語のステップで "テスト" を確認する',
            'class'
        ];

        const header = 'from behave import given, when, then, step\n';
        const reserved = new Set<string>();
        const blocks: string[] = [header];
        const generatedList: Array<{ stepText: string; funcName: string }> = [];

        for (const stepText of unicodeSteps) {
            const gen = buildGeneratedStepDefinition(stepText, 'given', {
                existingContent: header,
                reservedFuncNames: reserved
            });
            reserved.add(gen.funcName);
            blocks.push(gen.code);
            generatedList.push({ stepText, funcName: gen.funcName });
        }

        const fullPython = blocks.join('\n');
        assertValidPythonSyntax(fullPython, 'unicode and reserved keyword step definitions');

        const pyPath = path.join(tempDir, 'unicode_steps.py');
        fs.writeFileSync(pyPath, fullPython, 'utf8');

        const cache = new SymbolCache();
        (cache as unknown as { isInitialized: boolean }).isInitialized = true;
        await cache.updateFile(vscode.Uri.file(pyPath));

        for (const item of generatedList) {
            const res = await cache.resolveStep(item.stepText, 'given');
            assert.strictEqual(res.status, 'resolved', `Unicode/keyword step "${item.stepText}" must resolve`);
            assert.strictEqual(res.matches[0].functionName, item.funcName);
        }
    });

    test('Scenario Outline placeholders sanitize reserved, duplicate, and context names across parse and re matchers', async () => {
        const outlineStep = 'user "<user-name>" moves <class> and <class> into <context> with <1st-slot>';

        for (const matcher of ['parse', 're'] as const) {
            const header = matcher === 're'
                ? 'from behave import given, when, then, step, use_step_matcher\nuse_step_matcher("re")\n'
                : 'from behave import given, when, then, step\n';

            const extracted = extractGeneratedStepParameters(outlineStep, matcher);
            assert.deepStrictEqual(extracted.funcArgs, ['user_name', 'param_class', 'param_class_2', 'param_context', 'param_1st_slot']);

            const gen = buildGeneratedStepDefinition(outlineStep, 'when', { existingContent: header });
            const fullPython = `${header}\n${gen.code}`;
            assertValidPythonSyntax(fullPython, `outline placeholders (${matcher})`);

            if (matcher === 'parse') {
                const pyPath = path.join(tempDir, `outline_${matcher}.py`);
                fs.writeFileSync(pyPath, fullPython, 'utf8');

                const cache = new SymbolCache();
                (cache as unknown as { isInitialized: boolean }).isInitialized = true;
                await cache.updateFile(vscode.Uri.file(pyPath));

                const concrete = 'user "alice" moves gold and silver into vault with slotA';
                const res = await cache.resolveStep(concrete, 'when');
                assert.strictEqual(res.status, 'resolved', 'Concrete outline step must resolve against generated parse stub');
            }
        }

        // Verify re matcher with <= 3 broad captures resolves cleanly under safeRegex strictWildcards
        const reOutlineStep = 'user "<user-name>" buys <item> for 10 EUR';
        const reHeader = 'from behave import when, use_step_matcher\nuse_step_matcher("re")\n';
        const reGen = buildGeneratedStepDefinition(reOutlineStep, 'when', { existingContent: reHeader });
        const reFull = `${reHeader}\n${reGen.code}`;
        assertValidPythonSyntax(reFull, 're outline step');
        const rePath = path.join(tempDir, 'outline_re_resolve.py');
        fs.writeFileSync(rePath, reFull, 'utf8');

        const reCache = new SymbolCache();
        (reCache as unknown as { isInitialized: boolean }).isInitialized = true;
        await reCache.updateFile(vscode.Uri.file(rePath));

        const reRes = await reCache.resolveStep('user "alice" buys laptop for 25 EUR', 'when');
        assert.strictEqual(reRes.status, 'resolved', 'Concrete outline step must resolve against generated re stub');

        // Direct parameter sanitizer check
        const used = new Set<string>(['context']);
        assert.strictEqual(sanitizePythonParameterName('context', used), 'param_context');
        assert.strictEqual(sanitizePythonParameterName('return', used), 'param_return');
        assert.strictEqual(sanitizePythonParameterName('return', used), 'param_return_2');
        assert.strictEqual(sanitizePythonParameterName('!!!', used), 'param');
        assert.strictEqual(sanitizePythonParameterName('!!!', used), 'param_2');
    });

    test('Existing definition detection prevents duplicates across quote styles, prefixes, @step, and parameterized matches', async () => {
        const existingPy = [
            'from behave import given, when, then, step',
            '',
            "@given('user logs in')",
            'def user_logs_in(context):',
            '    pass',
            '',
            '@when("customer pays {amount}")',
            'def customer_pays(context, amount):',
            '    pass',
            '',
            '@step(r"shared check")',
            'def shared_check(context):',
            '    pass',
            ''
        ].join('\n');

        // Exact single-quoted decorator blocks duplicate even when generator emits u'...'
        assert.strictEqual(hasExistingStepDefinition(existingPy, 'user logs in', 'given', 'parse', 'user logs in'), true);
        // Existing parameterized decorator semantically matches concrete step text
        assert.strictEqual(hasExistingStepDefinition(existingPy, 'customer pays {arg1}', 'when', 'parse', 'customer pays 42'), true);
        // Generic @step covers @then
        assert.strictEqual(hasExistingStepDefinition(existingPy, 'shared check', 'then', 'parse', 'shared check'), true);
        // Different keyword (@then vs existing @given) is NOT a duplicate
        assert.strictEqual(hasExistingStepDefinition(existingPy, 'user logs in', 'then', 'parse', 'user logs in'), false);

        const pyPath = path.join(tempDir, 'existing_steps.py');
        fs.writeFileSync(pyPath, existingPy, 'utf8');
        const pyUri = vscode.Uri.file(pyPath);

        sandbox.stub(discoveryService, 'getStepFiles').resolves([pyUri]);
        const applyEditSpy = sandbox.stub(vscode.workspace, 'applyEdit').resolves(true);
        const infoSpy = sandbox.stub(vscode.window, 'showInformationMessage').resolves(undefined);

        // Single creation must abort without calling applyEdit
        const singleRes = await createStepDefinition('user logs in', 'Given');
        assert.strictEqual(singleRes, undefined);
        assert.strictEqual(applyEditSpy.called, false, 'createStepDefinition must not edit when definition already exists');
        assert.ok(infoSpy.calledOnce);

        // Batch creation must skip all 3 already-covered steps and only emit the genuinely new step
        let batchInserted = '';
        applyEditSpy.callsFake(async (edit: vscode.WorkspaceEdit) => {
            batchInserted = edit.entries()[0][1][0].newText;
            return true;
        });
        sandbox.stub(vscode.workspace, 'openTextDocument').resolves(createMockDoc(existingPy, pyUri, 1, 'python'));
        sandbox.stub(vscode.window, 'showTextDocument').resolves({
            document: createMockDoc(existingPy + '\n', pyUri, 2, 'python'),
            selection: new vscode.Selection(0, 0, 0, 0),
            revealRange: () => undefined
        } as unknown as vscode.TextEditor);

        const batchRes = await batchCreateStepDefinitions([
            { text: 'user logs in', keyword: 'Given' },
            { text: 'customer pays 99', keyword: 'When' },
            { text: 'shared check', keyword: 'Then' },
            { text: 'user logs in', keyword: 'Then' },
            { text: 'brand new step', keyword: 'Then' }
        ]);

        assert.strictEqual(batchRes?.toString(), pyUri.toString());
        assert.strictEqual(applyEditSpy.callCount, 1);
        assert.ok(!batchInserted.includes('@given('), 'Existing @given must not be duplicated');
        assert.ok(!batchInserted.includes('@when('), 'Existing parameterized @when must not be duplicated');
        assert.ok(!batchInserted.includes('shared check'), 'Existing @step must not be duplicated');
        assert.ok(batchInserted.includes("@then(u'user logs in')"), 'Distinct keyword @then should still be generated');
        assert.ok(batchInserted.includes("@then(u'brand new step')"), 'New step should be generated');
        assertValidPythonSyntax(`${existingPy}\n${batchInserted}`, 'existing file plus batch generated steps');
    });

    test('Multi-root scoping keeps createStepDefinition and batchCreateStepDefinitions isolated to active workspace root', async () => {
        const rootA = path.join(tempDir, 'root-a');
        const rootB = path.join(tempDir, 'root-b');
        fs.mkdirSync(path.join(rootA, 'features', 'steps'), { recursive: true });
        fs.mkdirSync(path.join(rootB, 'features', 'steps'), { recursive: true });

        const pyA = path.join(rootA, 'features', 'steps', 'steps.py');
        const pyB = path.join(rootB, 'features', 'steps', 'steps.py');
        fs.writeFileSync(pyA, 'from behave import given\n', 'utf8');
        fs.writeFileSync(pyB, 'from behave import given\n', 'utf8');

        const uriA = vscode.Uri.file(pyA);
        const uriB = vscode.Uri.file(pyB);
        const featureA = vscode.Uri.file(path.join(rootA, 'features', 'login.feature'));

        sandbox.stub(vscode.workspace, 'workspaceFolders').value([
            { uri: vscode.Uri.file(rootA), name: 'root-a', index: 0 },
            { uri: vscode.Uri.file(rootB), name: 'root-b', index: 1 }
        ]);
        sandbox.stub(discoveryService, 'getStepFiles').resolves([uriA, uriB]);

        let targetedUri: vscode.Uri | undefined;
        sandbox.stub(vscode.workspace, 'applyEdit').callsFake(async (edit: vscode.WorkspaceEdit) => {
            targetedUri = edit.entries()[0][0];
            return true;
        });
        sandbox.stub(vscode.workspace, 'openTextDocument').resolves(createMockDoc('from behave import given\n', uriA, 1, 'python'));
        sandbox.stub(vscode.window, 'showTextDocument').resolves({
            document: createMockDoc('from behave import given\n', uriA, 2, 'python'),
            selection: new vscode.Selection(0, 0, 0, 0),
            revealRange: () => undefined
        } as unknown as vscode.TextEditor);
        const quickPickSpy = sandbox.stub(vscode.window, 'showQuickPick').resolves(undefined);

        const result = await createStepDefinition('scoped root step', 'Given', featureA);
        assert.strictEqual(result?.toString(), uriA.toString());
        assert.strictEqual(targetedUri?.toString(), uriA.toString());
        assert.strictEqual(quickPickSpy.called, false, 'With root-b filtered out, only root-a remains so no cross-root picker is shown');
    });

    test('extractStep escapes quotes, backslashes, triple quotes, avoids duplicates, and enforces Workspace Trust', async () => {
        const cache = new SymbolCache();
        const graph = new WorkspaceGraph(cache);
        const refactoring = new StepRefactoringService(graph, cache);

        const featureUri = vscode.Uri.file(path.join(tempDir, 'extract.feature'));
        const pyUri = vscode.Uri.file(path.join(tempDir, 'extract_steps.py'));

        const featureText = [
            'Feature: Extraction',
            '  Scenario: Quotes and triple quotes',
            "    Given I enter '''dangerous''' and C:\\temp\\",
            "    And I finish with '"
        ].join('\n');
        const featureDoc = createMockDoc(featureText, featureUri, 1, 'feature');
        const extractRange = new vscode.Range(2, 0, 3, "    And I finish with '".length);

        const pyHeader = 'from behave import given, when, then, step\n';
        const pyDoc = createMockDoc(pyHeader, pyUri, 1, 'python');
        sandbox.stub(vscode.workspace, 'openTextDocument').resolves(pyDoc);

        // 1. Untrusted workspace must block extractStep directly
        const trustStub = sandbox.stub(vscode.workspace, 'isTrusted').value(false);
        const warnSpy = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);

        const untrustedEdit = await refactoring.extractStep(featureDoc, extractRange, 'safe extracted step', pyUri);
        assert.strictEqual(untrustedEdit, undefined, 'extractStep must reject untrusted workspaces');
        assert.ok(warnSpy.calledOnce);

        // Restore trust
        trustStub.restore();

        // 2. Hostile step name (single quote + newline injection + backslash) and triple-quote body produce valid Python
        const hostileName = "user's path C:\\temp\nimport os # injected";
        const safeEdit = await refactoring.extractStep(featureDoc, extractRange, hostileName, pyUri);
        assert.ok(safeEdit, 'extractStep should produce a valid WorkspaceEdit when trusted');

        const pyEntries = safeEdit.entries().find(e => e[0].toString() === pyUri.toString());
        assert.ok(pyEntries, 'Python file edit must be present');
        const generatedPython = `${pyHeader}${pyEntries[1][0].newText}`;
        assertValidPythonSyntax(generatedPython, 'extractStep with hostile quotes, backslashes, and triple quotes');
        assert.ok(!generatedPython.includes('\nimport os'), 'Newline injection must not break out of Python string literal');

        // Verify the extracted Python definition actually resolves the sanitized feature step
        const featureEntries = safeEdit.entries().find(e => e[0].toString() === featureUri.toString());
        assert.ok(featureEntries);
        const extractedFeatureStep = featureEntries[1][0].newText.trim().replace(/^Given\s+/, '');

        fs.writeFileSync(pyUri.fsPath, generatedPython, 'utf8');
        (cache as unknown as { isInitialized: boolean }).isInitialized = true;
        await cache.updateFile(pyUri);
        const resolved = await cache.resolveStep(extractedFeatureStep, 'given');
        assert.strictEqual(resolved.status, 'resolved', 'Extracted step definition must resolve the new feature step');

        // 3. Duplicate detection in extractStep aborts without partial feature edit
        const existingPyDoc = createMockDoc(generatedPython, pyUri, 2, 'python');
        (vscode.workspace.openTextDocument as sinon.SinonStub).resolves(existingPyDoc);
        const dupEdit = await refactoring.extractStep(featureDoc, extractRange, extractedFeatureStep, pyUri);
        assert.strictEqual(dupEdit, undefined, 'extractStep must abort cleanly if matching definition already exists');
    });

    test('Failure paths (untrusted workspace, rejected applyEdit, throwing applyEdit, stale open file) leave no inconsistent state', async () => {
        const pyPath = path.join(tempDir, 'failure_steps.py');
        const initialContent = 'from behave import given\n';
        fs.writeFileSync(pyPath, initialContent, 'utf8');
        const pyUri = vscode.Uri.file(pyPath);

        sandbox.stub(discoveryService, 'getStepFiles').resolves([pyUri]);
        const openDocSpy = sandbox.stub(vscode.workspace, 'openTextDocument');
        const errorSpy = sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        const warnSpy = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);

        // 1. Untrusted workspace blocks createStepDefinition and batchCreateStepDefinitions
        const trustStub = sandbox.stub(vscode.workspace, 'isTrusted').value(false);
        const applyStub = sandbox.stub(vscode.workspace, 'applyEdit').resolves(true);

        assert.strictEqual(await createStepDefinition('untrusted step', 'Given'), undefined);
        assert.strictEqual(await batchCreateStepDefinitions([{ text: 'untrusted step', keyword: 'Given' }]), undefined);
        assert.strictEqual(applyStub.called, false);
        assert.strictEqual(warnSpy.callCount, 2);
        trustStub.restore();

        // 2. applyEdit returns false -> returns undefined, never opens/saves document, file untouched
        applyStub.resolves(false);
        assert.strictEqual(await createStepDefinition('rejected step', 'Given'), undefined);
        assert.strictEqual(openDocSpy.called, false);
        assert.strictEqual(errorSpy.callCount, 1);
        assert.strictEqual(fs.readFileSync(pyPath, 'utf8'), initialContent);

        // 3. applyEdit throws -> caught cleanly, returns undefined, file untouched
        applyStub.rejects(new Error('EACCES: read-only file'));
        assert.strictEqual(await batchCreateStepDefinitions([{ text: 'throwing step', keyword: 'When' }]), undefined);
        assert.strictEqual(openDocSpy.called, false);
        assert.strictEqual(errorSpy.callCount, 2);
        assert.strictEqual(fs.readFileSync(pyPath, 'utf8'), initialContent);

        // 4. Cancelled token aborts before touching filesystem or applyEdit
        applyStub.resetHistory();
        const cts = new vscode.CancellationTokenSource();
        cts.cancel();
        assert.strictEqual(await createStepDefinition('cancelled step', 'Then', undefined, cts.token), undefined);
        assert.strictEqual(await batchCreateStepDefinitions([{ text: 'cancelled step', keyword: 'Then' }], undefined, cts.token), undefined);
        assert.strictEqual(applyStub.called, false);
        cts.dispose();
    });

    test('resolveUniquePythonFunctionName avoids async def collisions and buildPytestBddQuickFixStub generates valid Python 3 for keyword placeholders, braces, control chars, and multiline imports', () => {
        const asyncSource = [
            'from pytest_bdd import (',
            '    given,',
            '    parsers,',
            ')',
            '',
            'async def step_user_ready():',
            '    pass',
            ''
        ].join('\n');

        assert.strictEqual(
            resolveUniquePythonFunctionName('step_user_ready', asyncSource),
            'step_user_ready_1',
            'Must avoid colliding with existing async def function'
        );

        const stub = buildPytestBddQuickFixStub(
            'payload {raw} for <class> and <user-name>\u0007',
            'given',
            asyncSource
        );
        assert.strictEqual(
            stub.importStatement,
            undefined,
            'Multiline parenthesized from pytest_bdd import (given, parsers) must be detected'
        );
        assert.ok(stub.insertText.includes('{{raw}}'), 'Literal braces must be escaped inside parsers.parse');
        assert.ok(stub.insertText.includes('param_class'), 'Python keyword placeholder <class> must be sanitized');
        assert.ok(stub.insertText.includes('user_name'), 'Hyphenated placeholder <user-name> must be sanitized');
        assert.ok(stub.insertText.includes('\\x07'), 'Control characters must be safely escaped');
        assertValidPythonSyntax(`${asyncSource}\n${stub.insertText}`, 'pytest-bdd quick fix stub with keyword placeholder and braces');
    });
});
