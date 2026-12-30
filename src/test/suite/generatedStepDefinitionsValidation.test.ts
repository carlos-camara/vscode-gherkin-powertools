import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
    analyzeOutlineStepForGeneration,
    buildGeneratedStepDefinition,
    batchCreateStepDefinitions,
    createStepDefinition,
    extractGeneratedStepParameters,
    extractOutlineExampleRowsFromFeatureText,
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

function resolveBehavePythonBinary(): string | undefined {
    const envExe = process.env.GHERKIN_PT_BEHAVE_PYTHON?.trim();
    const matrixTier = process.env.GHERKIN_PT_MATRIX_TIER?.trim();
    const candidates = envExe
        ? [envExe]
        : (process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']);
    for (const cmd of candidates) {
        const probe = cp.spawnSync(cmd, ['-c', 'import behave; print(behave.__version__)'], {
            encoding: 'utf8',
            timeout: 8000,
            windowsHide: true,
            shell: false,
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
        });
        if (!probe.error && probe.status === 0) {
            return cmd;
        }
    }
    if (envExe || matrixTier) {
        assert.fail(
            `Provisioned Behave environment requires behave (GHERKIN_PT_BEHAVE_PYTHON=${envExe || '<unset>'}, GHERKIN_PT_MATRIX_TIER=${matrixTier || '<unset>'}).`
        );
    }
    return undefined;
}

function runBehaveInProject(pythonExe: string, projectDir: string, extraArgs: readonly string[] = []): cp.SpawnSyncReturns<string> {
    return cp.spawnSync(
        pythonExe,
        ['-m', 'behave', '--no-color', '--no-capture', '--no-snippets', ...extraArgs],
        {
            cwd: projectDir,
            encoding: 'utf8',
            timeout: 15000,
            windowsHide: true,
            shell: false,
            env: {
                ...process.env,
                PYTHONDONTWRITEBYTECODE: '1',
                PYTHONUTF8: '1',
                PYTHONIOENCODING: 'utf-8'
            }
        }
    );
}

function replacePendingBodyWithPass(code: string): string {
    return code.replace(/^[ \t]*raise NotImplementedError\([^\r\n]*\)/gm, '    pass');
}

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
        tempDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-gen-steps-')));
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

    test('Generated Behave re, parse, and cfparse step definitions register and execute cleanly in real Behave across single, batch, extraction, and literal dollar cases', async function () {
        this.timeout(25_000);
        const behavePython = resolveBehavePythonBinary();

        // 1. Direct buildGeneratedStepDefinition contract for matcherType: 're'
        const payGen = buildGeneratedStepDefinition('I pay £5.50', 'Given', { matcherType: 're' });
        assert.strictEqual(payGen.matcherType, 're');
        assert.ok(!payGen.pattern.startsWith('^'), `Behave re pattern must not start with ^: ${payGen.pattern}`);
        assert.ok(!payGen.pattern.endsWith('$'), `Behave re pattern must not end with $: ${payGen.pattern}`);

        const trailingDollarGen = buildGeneratedStepDefinition('the currency symbol is $', 'Given', { matcherType: 're' });
        assert.ok(!trailingDollarGen.pattern.endsWith('$'), `Trailing literal $ must not end with $: ${trailingDollarGen.pattern}`);

        const numericTrailingDollarGen = buildGeneratedStepDefinition('I pay 10$', 'When', { matcherType: 're' });
        assert.ok(!numericTrailingDollarGen.pattern.endsWith('$'), `Numeric + trailing $ must not end with $: ${numericTrailingDollarGen.pattern}`);

        const reTemplateCases: Array<{ keyword: 'Given' | 'When' | 'Then'; stepText: string; concreteText: string }> = [
            { keyword: 'Given', stepText: 'I pay £5.50', concreteText: 'I pay £5.50' },
            { keyword: 'Given', stepText: 'the currency symbol is $', concreteText: 'the currency symbol is $' },
            { keyword: 'When', stepText: 'I pay 10$', concreteText: 'I pay 10$' },
            { keyword: 'Then', stepText: 'the invoice total is $19.99 (USD)', concreteText: 'the invoice total is $19.99 (USD)' },
            { keyword: 'Given', stepText: '^caret starts the step', concreteText: '^caret starts the step' },
            { keyword: 'When', stepText: 'the customer "Alice" orders 3 items', concreteText: 'the customer "Alice" orders 3 items' },
            { keyword: 'When', stepText: 'user enters "" in field "notes"', concreteText: 'user enters "" in field "notes"' },
            { keyword: 'Then', stepText: 'user says "hello \\"world\\""', concreteText: 'user says "hello \\"world\\""' },
            { keyword: 'Given', stepText: 'user "<user-name>" buys <item> for 25 EUR', concreteText: 'user "bob" buys book for 25 EUR' },
            { keyword: 'When', stepText: "I'm at C:\\temp\\report.csv", concreteText: "I'm at C:\\temp\\report.csv" },
            { keyword: 'Then', stepText: 'price matches [a-z]+ and (group)? literally', concreteText: 'price matches [a-z]+ and (group)? literally' },
            { keyword: 'Given', stepText: 'el usuario recibe café con 2 croissants', concreteText: 'el usuario recibe café con 2 croissants' }
        ];

        // Verify TS matcher still enforces full-line boundaries (exact matches; prefix/suffix rejected)
        const tsReDir = path.join(tempDir, 'ts-re-bounds');
        fs.mkdirSync(tsReDir, { recursive: true });
        const tsReserved = new Set<string>();
        const tsBlocks = ['from behave import given, when, then, step, use_step_matcher', 'use_step_matcher("re")', ''];
        for (const c of reTemplateCases) {
            const gen = buildGeneratedStepDefinition(c.stepText, c.keyword, {
                matcherType: 're',
                reservedFuncNames: tsReserved
            });
            tsReserved.add(gen.funcName);
            assert.ok(!gen.pattern.startsWith('^') && !gen.pattern.endsWith('$'), `Forbidden boundary anchor in: ${gen.pattern}`);
            tsBlocks.push(replacePendingBodyWithPass(gen.code));
        }
        const tsReSource = tsBlocks.join('\n');
        const tsRePath = path.join(tsReDir, 're_steps.py');
        fs.writeFileSync(tsRePath, tsReSource, 'utf8');
        const tsCache = new SymbolCache();
        (tsCache as unknown as { isInitialized: boolean }).isInitialized = true;
        await tsCache.updateFile(vscode.Uri.file(tsRePath));

        for (const c of reTemplateCases) {
            const pyKw = c.keyword.toLowerCase() as 'given' | 'when' | 'then';
            const exact = await tsCache.resolveStep(c.concreteText, pyKw);
            assert.strictEqual(exact.status, 'resolved', `TS cache must resolve exact re step "${c.concreteText}"`);
            const prefix = await tsCache.resolveStep(`prefix ${c.concreteText}`, pyKw);
            assert.strictEqual(prefix.status, 'undefined', `TS cache must reject extra prefix for "${c.concreteText}"`);
            const suffix = await tsCache.resolveStep(`${c.concreteText} suffix`, pyKw);
            assert.strictEqual(suffix.status, 'undefined', `TS cache must reject extra suffix for "${c.concreteText}"`);
        }

        // Duplicate check must also enforce full-step boundaries rather than substring matches
        assert.strictEqual(
            hasExistingStepDefinition(tsReSource, 'I pay £5.50', 'given', 're', 'I pay £5.50'),
            true
        );
        assert.strictEqual(
            hasExistingStepDefinition(tsReSource, 'prefix I pay £5.50', 'given', 're', 'prefix I pay £5.50'),
            false
        );
        assert.strictEqual(
            hasExistingStepDefinition(tsReSource, 'I pay £5.50 suffix', 'given', 're', 'I pay £5.50 suffix'),
            false
        );

        // 2. Exercise createStepDefinition (single), batchCreateStepDefinitions (batch), and extractStep under re, parse, cfparse
        const projectDir = path.join(tempDir, 'behave-live-project');
        const stepsDir = path.join(projectDir, 'features', 'steps');
        fs.mkdirSync(stepsDir, { recursive: true });

        // 2a. Single generation under `re` via createStepDefinition
        const singleRePath = path.join(stepsDir, 'single_re_steps.py');
        const singleReHeader = 'from behave import given, when, then, step, use_step_matcher\nuse_step_matcher("re")\n';
        fs.writeFileSync(singleRePath, singleReHeader, 'utf8');
        const singleReUri = vscode.Uri.file(singleRePath);

        const getStepFilesStub = sandbox.stub(discoveryService, 'getStepFiles').resolves([singleReUri]);
        const applyEditStub = sandbox.stub(vscode.workspace, 'applyEdit').callsFake(async (edit: vscode.WorkspaceEdit) => {
            for (const [uri, edits] of edit.entries()) {
                let text = fs.existsSync(uri.fsPath) ? fs.readFileSync(uri.fsPath, 'utf8') : '';
                for (const te of edits) {
                    text += te.newText;
                }
                fs.writeFileSync(uri.fsPath, text, 'utf8');
            }
            return true;
        });
        const openDocStub = sandbox.stub(vscode.workspace, 'openTextDocument').callsFake(async (uriOrPath: any) => {
            const uri = typeof uriOrPath === 'string' ? vscode.Uri.file(uriOrPath) : (uriOrPath as vscode.Uri);
            const content = fs.existsSync(uri.fsPath) ? fs.readFileSync(uri.fsPath, 'utf8') : '';
            return createMockDoc(content, uri, 1, uri.fsPath.endsWith('.py') ? 'python' : 'feature');
        });
        sandbox.stub(vscode.window, 'showTextDocument').callsFake((async (doc: any) => ({
            document: doc,
            selection: new vscode.Selection(0, 0, 0, 0),
            revealRange: () => undefined
        })) as any);

        const singleUriOut = await createStepDefinition('I pay £5.50', 'Given');
        assert.strictEqual(singleUriOut?.toString(), singleReUri.toString());
        fs.writeFileSync(singleRePath, replacePendingBodyWithPass(fs.readFileSync(singleRePath, 'utf8')), 'utf8');

        // 2b. Batch generation under `re` via batchCreateStepDefinitions (remaining 11 re templates)
        const batchRePath = path.join(stepsDir, 'batch_re_steps.py');
        const batchReHeader = 'from behave import given, when, then, step, use_step_matcher\nuse_step_matcher("re")\n';
        fs.writeFileSync(batchRePath, batchReHeader, 'utf8');
        const batchReUri = vscode.Uri.file(batchRePath);
        getStepFilesStub.resolves([batchReUri]);

        const batchUriOut = await batchCreateStepDefinitions(
            reTemplateCases.slice(1).map(c => ({ text: c.stepText, keyword: c.keyword }))
        );
        assert.strictEqual(batchUriOut?.toString(), batchReUri.toString());
        fs.writeFileSync(batchRePath, replacePendingBodyWithPass(fs.readFileSync(batchRePath, 'utf8')), 'utf8');

        // 2c. Extraction under `re` via StepRefactoringService.extractStep (including trailing literal $)
        const extractRePath = path.join(stepsDir, 'extract_re_steps.py');
        const extractReHeader = [
            'from behave import given, when, then, step, use_step_matcher',
            'use_step_matcher("re")',
            '',
            '@given(r"inner step one")',
            'def step_inner_one(context):',
            '    pass',
            '',
            '@given(r"inner step two")',
            'def step_inner_two(context):',
            '    pass',
            ''
        ].join('\n');
        fs.writeFileSync(extractRePath, extractReHeader, 'utf8');
        const extractReUri = vscode.Uri.file(extractRePath);

        const cacheForExtract = new SymbolCache();
        const graphForExtract = new WorkspaceGraph(cacheForExtract);
        const refactoring = new StepRefactoringService(graphForExtract, cacheForExtract);
        const extractFeatureUri = vscode.Uri.file(path.join(tempDir, 'tmp_extract.feature'));
        const extractFeatureText = [
            'Feature: Extract',
            '  Scenario: Composite',
            '    Given inner step one',
            '    And inner step two'
        ].join('\n');
        const extractFeatureDoc = createMockDoc(extractFeatureText, extractFeatureUri, 1, 'feature');
        const extractRange = new vscode.Range(2, 0, 3, '    And inner step two'.length);

        const extractEdit = await refactoring.extractStep(
            extractFeatureDoc,
            extractRange,
            'composite payment ends with $',
            extractReUri
        );
        assert.ok(extractEdit, 'extractStep under re matcher must produce WorkspaceEdit');
        const extractPyEdits = extractEdit.entries().find(e => e[0].toString() === extractReUri.toString());
        assert.ok(extractPyEdits, 'extractStep must edit target Python file');
        const extractedPySnippet = extractPyEdits[1][0].newText;
        assert.ok(!extractedPySnippet.includes("r'^") && !extractedPySnippet.includes('$")') && !extractedPySnippet.includes("$')"));
        fs.writeFileSync(extractRePath, extractReHeader + extractedPySnippet, 'utf8');

        // 2d. Batch generation under `parse` and `cfparse`
        const parsePath = path.join(stepsDir, 'parse_steps.py');
        fs.writeFileSync(parsePath, 'from behave import given, when, then, step\n', 'utf8');
        getStepFilesStub.resolves([vscode.Uri.file(parsePath)]);
        await batchCreateStepDefinitions([
            { text: 'parse customer "Dana" pays 42.50 $', keyword: 'Given' }
        ]);
        fs.writeFileSync(parsePath, replacePendingBodyWithPass(fs.readFileSync(parsePath, 'utf8')), 'utf8');

        const cfparsePath = path.join(stepsDir, 'cfparse_steps.py');
        fs.writeFileSync(
            cfparsePath,
            'from behave import given, when, then, step, use_step_matcher\nuse_step_matcher("cfparse")\n',
            'utf8'
        );
        getStepFilesStub.resolves([vscode.Uri.file(cfparsePath)]);
        await batchCreateStepDefinitions([
            { text: 'cfparse user "Evan" adds 7 items for $', keyword: 'When' }
        ]);
        fs.writeFileSync(cfparsePath, replacePendingBodyWithPass(fs.readFileSync(cfparsePath, 'utf8')), 'utf8');

        // Keep existing user file untouched check
        const existingUserFilePath = path.join(stepsDir, 'existing_user_steps.py');
        const existingUserContent = 'from behave import then\n\n@then("untouched user step")\ndef step_untouched(context):\n    pass\n';
        fs.writeFileSync(existingUserFilePath, existingUserContent, 'utf8');

        applyEditStub.restore();
        openDocStub.restore();

        if (!behavePython) {
            return;
        }

        // 3. Execute ALL generated steps in real `python -m behave`
        const validFeaturePath = path.join(projectDir, 'features', 'all_generated.feature');
        const validFeatureLines = [
            'Feature: Valid generated Behave steps',
            '  Scenario: Exact matches for re, parse, cfparse, and extracted steps',
            ...reTemplateCases.map(c => `    ${c.keyword} ${c.concreteText}`),
            '    Given composite payment ends with $',
            '    Given parse customer "Dana" pays 42.50 $',
            '    When cfparse user "Evan" adds 7 items for $',
            '    Then untouched user step',
            ''
        ];
        fs.writeFileSync(validFeaturePath, validFeatureLines.join('\n'), 'utf8');

        const passRun = runBehaveInProject(behavePython, projectDir, ['features/all_generated.feature']);
        assert.strictEqual(
            passRun.status,
            0,
            `Real behave must import and pass all generated steps.\nSTDOUT:\n${passRun.stdout}\nSTDERR:\n${passRun.stderr}`
        );
        assert.strictEqual(
            fs.readFileSync(existingUserFilePath, 'utf8'),
            existingUserContent,
            'Existing user step file must remain untouched'
        );

        // 4. Verify boundary enforcement in real Behave: extra prefix or suffix must NOT match
        const boundaryCases = [
            { name: 'extra-prefix-gbp', step: 'Given extra prefix I pay £5.50' },
            { name: 'extra-suffix-gbp', step: 'Given I pay £5.50 extra suffix' },
            { name: 'extra-prefix-dollar', step: 'Given extra the currency symbol is $' },
            { name: 'extra-suffix-dollar', step: 'Given the currency symbol is $ extra' },
            { name: 'extra-suffix-extracted', step: 'Given composite payment ends with $ extra' }
        ];
        for (const bc of boundaryCases) {
            const negRel = `features/neg_${bc.name}.feature`;
            fs.writeFileSync(
                path.join(projectDir, negRel),
                `Feature: Boundary ${bc.name}\n  Scenario: Should not match\n    ${bc.step}\n`,
                'utf8'
            );
            const negRun = runBehaveInProject(behavePython, projectDir, [negRel]);
            assert.notStrictEqual(
                negRun.status,
                0,
                `Boundary case ${bc.name} ("${bc.step}") must NOT match in real behave.\nSTDOUT:\n${negRun.stdout}`
            );
            assert.ok(
                !/AssertionError|ValueError/i.test(`${negRun.stdout}\n${negRun.stderr}`),
                `Boundary failure must be undefined step, not step registration crash:\n${negRun.stdout}\n${negRun.stderr}`
            );
        }
    });

    test('Scenario Outline empty cells, whitespace cells, escaped quotes, and missing columns are distinguished and handled safely across re, parse, and cfparse', async function () {
        this.timeout(25_000);
        const behavePython = resolveBehavePythonBinary();

        const outlineFeatureText = [
            'Feature: Outline empty values',
            '  Scenario Outline: User login variations',
            '    Given the user "<name>" logs in',
            '    Examples: Standard and empty',
            '      | name |',
            '      | |',
            '      | Alice |',
            '      | Alice \\"Bob\\" |',
            ''
        ].join('\n');

        // 1. Distinguish empty cell, whitespace-only cell, escaped quotes, and missing column in Outline analysis
        const directAnalysis = analyzeOutlineStepForGeneration('the user "<name>" with "<missing>" logs in', [
            { line: 6, cells: { name: '' } },
            { line: 7, cells: { name: '   ' } },
            { line: 8, cells: { name: 'Alice' } },
            { line: 9, cells: { name: 'Alice \\"Bob\\"' } }
        ]);
        assert.strictEqual(directAnalysis.isOutline, true);
        assert.strictEqual(directAnalysis.evaluatedRowCount, 4);
        assert.strictEqual(directAnalysis.placeholders.name.hasEmptyValue, true);
        assert.strictEqual(directAnalysis.placeholders.name.hasWhitespaceOnlyValue, true);
        assert.strictEqual(directAnalysis.placeholders.name.hasNonEmptyValue, true);
        assert.strictEqual(directAnalysis.placeholders.name.hasEscapedOrEmbeddedQuote, true);
        assert.strictEqual(directAnalysis.placeholders.name.hasMissingColumn, false);
        assert.deepStrictEqual(directAnalysis.placeholders.name.emptyRowLines, [6]);
        assert.deepStrictEqual(directAnalysis.placeholders.name.whitespaceOnlyRowLines, [7]);
        assert.strictEqual(directAnalysis.placeholders.missing.hasMissingColumn, true);
        assert.strictEqual(directAnalysis.placeholders.missing.hasEmptyValue, false, 'Missing column must NOT be treated as empty');
        assert.deepStrictEqual(directAnalysis.missingColumnPlaceholders, ['missing']);
        assert.strictEqual(directAnalysis.unsupportedEmptyRows.length, 1);
        assert.strictEqual(directAnalysis.unsupportedEmptyRows[0].line, 6);
        assert.strictEqual(directAnalysis.unsupportedEmptyRows[0].placeholder, 'name');
        assert.strictEqual(directAnalysis.unsupportedEmptyRows[0].renderedStepText, 'the user "" with "<missing>" logs in');

        // Whitespace-only cell alone does NOT trigger unavailable converter warning in parse/cfparse
        const whitespaceOnlyGen = buildGeneratedStepDefinition('the user "<name>" logs in', 'Given', {
            matcherType: 'parse',
            outlineExamples: [
                { line: 6, cells: { name: '   ' } },
                { line: 7, cells: { name: 'Alice' } }
            ]
        });
        assert.strictEqual(whitespaceOnlyGen.requiresUnavailableConverter, undefined);
        assert.strictEqual(whitespaceOnlyGen.pattern, 'the user "{name}" logs in');

        // Missing column alone does NOT invent a default value or trigger empty-cell warning
        const missingColGen = buildGeneratedStepDefinition('the user "<missing>" logs in', 'Given', {
            matcherType: 'parse',
            outlineExamples: [{ line: 6, cells: { other: 'val' } }]
        });
        assert.strictEqual(missingColGen.requiresUnavailableConverter, undefined);
        assert.ok(!missingColGen.code.includes('=""'), 'Must never invent default parameter values');

        // Full feature AST extraction for Outline examples
        const extractedRows = await extractOutlineExampleRowsFromFeatureText(outlineFeatureText, 'the user "<name>" logs in');
        assert.strictEqual(extractedRows.length, 3);
        assert.strictEqual(extractedRows[0].cells.name, '');
        assert.strictEqual(extractedRows[1].cells.name, 'Alice');
        assert.strictEqual(extractedRows[2].cells.name, 'Alice \\"Bob\\"');

        // 2. In `parse` / `cfparse`, built-in `{name}` does NOT match `""` in real Behave or TS SymbolCache
        const parseHeader = 'from behave import given, when, then, step\n';
        const parsePath = path.join(tempDir, 'outline_parse_empty_check.py');
        const parseGen = buildGeneratedStepDefinition('the user "<name>" logs in', 'Given', {
            existingContent: parseHeader,
            outlineExamples: extractedRows
        });
        assert.strictEqual(parseGen.requiresUnavailableConverter, true);
        assert.strictEqual(parseGen.unsupportedEmptyOutlineRows?.length, 1);
        assert.ok(parseGen.warnings?.[0]?.includes('<name>'));
        assert.ok(parseGen.previewCode?.includes('register_type'));
        assert.ok(!parseGen.code.includes('=""'), 'Must not invent default parameter values in generated signature');

        // cfparse without registered empty converter also reports requiresUnavailableConverter + preview
        const cfparseGen = buildGeneratedStepDefinition('the user "<name>" logs in', 'Given', {
            matcherType: 'cfparse',
            outlineExamples: extractedRows
        });
        assert.strictEqual(cfparseGen.requiresUnavailableConverter, true);
        assert.ok(cfparseGen.warnings?.[0]?.includes('cfparse'));

        // Rendered empty string in parse generates literal `""` that coexists without ambiguity
        const renderedEmptyParseGen = buildGeneratedStepDefinition('the user "" logs in', 'Given', {
            existingContent: parseHeader
        });
        assert.strictEqual(renderedEmptyParseGen.pattern, 'the user "" logs in');

        fs.writeFileSync(parsePath, `${parseHeader}\n${replacePendingBodyWithPass(parseGen.code)}`, 'utf8');
        const parseCache = new SymbolCache();
        (parseCache as unknown as { isInitialized: boolean }).isInitialized = true;
        await parseCache.updateFile(vscode.Uri.file(parsePath));

        const emptyInParse = await parseCache.resolveStep('the user "" logs in', 'given');
        assert.strictEqual(
            emptyInParse.status,
            'undefined',
            'parse `{name}` requires >= 1 char and must NOT falsely resolve empty quoted string ""'
        );
        const spacesInParse = await parseCache.resolveStep('the user "   " logs in', 'given');
        assert.strictEqual(spacesInParse.status, 'resolved', 'Whitespace-only quoted value "   " has length >= 1 and resolves in parse');

        // Coexistence check in TS SymbolCache: `{name}` + literal `""` must NOT be ambiguous
        const parseCoexistPath = path.join(tempDir, 'outline_parse_coexist.py');
        const renderedEmptyForCoexist = buildGeneratedStepDefinition('the user "" logs in', 'Given', {
            existingContent: `${parseHeader}\n${parseGen.code}`
        });
        fs.writeFileSync(
            parseCoexistPath,
            `${parseHeader}\n${replacePendingBodyWithPass(parseGen.code)}\n${replacePendingBodyWithPass(renderedEmptyForCoexist.code)}`,
            'utf8'
        );
        const coexistCache = new SymbolCache();
        (coexistCache as unknown as { isInitialized: boolean }).isInitialized = true;
        await coexistCache.updateFile(vscode.Uri.file(parseCoexistPath));
        assert.strictEqual((await coexistCache.resolveStep('the user "" logs in', 'given')).status, 'resolved');
        assert.strictEqual((await coexistCache.resolveStep('the user "Alice" logs in', 'given')).status, 'resolved');
        assert.strictEqual((await coexistCache.resolveStep('the user "Alice \\"Bob\\"" logs in', 'given')).status, 'resolved');

        // Rendered empty string in `re` alongside an existing non-empty neighbor must stay literal to avoid ambiguity
        const reNeighborContent = [
            'from behave import given, use_step_matcher',
            'use_step_matcher("re")',
            '@given(r\'the user "(?P<name>[^"]+)" logs in\')',
            'def existing_non_empty(context, name):',
            '    pass',
            ''
        ].join('\n');
        const renderedEmptyReWithNeighbor = buildGeneratedStepDefinition('the user "" logs in', 'Given', {
            matcherType: 're',
            existingContent: reNeighborContent
        });
        assert.strictEqual(
            renderedEmptyReWithNeighbor.pattern,
            'the user "" logs in',
            'Must keep literal "" under re when a neighbor already matches non-empty quoted values to avoid ambiguity'
        );

        // 3. Under `parse` with an empty Outline cell and no custom converter, createStepDefinition and batchCreateStepDefinitions must warn BEFORE writing code
        const parseFeaturePath = path.join(tempDir, 'warn_outline.feature');
        fs.writeFileSync(parseFeaturePath, outlineFeatureText, 'utf8');
        const parseStepsPath = path.join(tempDir, 'warn_parse_steps.py');
        fs.writeFileSync(parseStepsPath, parseHeader, 'utf8');
        const parseFeatureUri = vscode.Uri.file(parseFeaturePath);
        const parseStepsUri = vscode.Uri.file(parseStepsPath);

        sandbox.stub(discoveryService, 'getStepFiles').resolves([parseStepsUri]);
        const applySpy = sandbox.stub(vscode.workspace, 'applyEdit').resolves(true);
        const warnStub = sandbox.stub(vscode.window, 'showWarningMessage').resolves('Cancel' as any);

        const cancelledOut = await createStepDefinition('the user "<name>" logs in', 'Given', parseFeatureUri);
        assert.strictEqual(cancelledOut, undefined, 'Cancelling empty-outline converter warning must abort cleanly');
        assert.strictEqual(warnStub.calledOnce, true, 'Must warn about unsupported empty Outline row before writing parse definition');
        assert.ok(String(warnStub.firstCall.args[0]).includes('Preview:'), 'Warning must include a preview');
        assert.strictEqual(applySpy.called, false, 'Must not write code when user cancels empty-outline warning');

        const cancelledBatch = await batchCreateStepDefinitions(
            [{ text: 'the user "<name>" logs in', keyword: 'Given' }],
            parseFeatureUri
        );
        assert.strictEqual(cancelledBatch, undefined, 'Cancelling batch empty-outline converter warning must abort cleanly');
        assert.strictEqual(warnStub.callCount, 2, 'Batch generation must also warn before writing unsupported empty Outline row');
        assert.strictEqual(applySpy.called, false);

        // 4. Real Behave execution across `re`, `parse` with registered converter, `cfparse` with registered converter, and `parse` coexistence
        if (behavePython) {
            // 4a. `re` matcher: empty, normal, escaped quotes + neighboring step with zero ambiguity
            const reProjectDir = path.join(tempDir, 'behave-outline-re');
            const reStepsDir = path.join(reProjectDir, 'features', 'steps');
            fs.mkdirSync(reStepsDir, { recursive: true });
            const reFeaturePath = path.join(reProjectDir, 'features', 'outline_empty.feature');
            fs.writeFileSync(reFeaturePath, outlineFeatureText, 'utf8');
            const reStepsPath = path.join(reStepsDir, 'steps_re.py');
            const reHeader = [
                'from behave import given, when, then, step, use_step_matcher',
                'use_step_matcher("re")',
                '',
                '@given(r\'the admin "(?P<role>[^"]+)" logs in\')',
                'def step_neighbor_admin(context, role):',
                '    pass',
                ''
            ].join('\n');
            fs.writeFileSync(reStepsPath, reHeader, 'utf8');

            const reStepsUri = vscode.Uri.file(reStepsPath);
            (discoveryService.getStepFiles as sinon.SinonStub).resolves([reStepsUri]);
            warnStub.resetHistory();
            applySpy.callsFake(async (edit: vscode.WorkspaceEdit) => {
                for (const [uri, edits] of edit.entries()) {
                    let content = fs.readFileSync(uri.fsPath, 'utf8');
                    for (const te of edits) {
                        content += te.newText;
                    }
                    fs.writeFileSync(uri.fsPath, content, 'utf8');
                }
                return true;
            });
            sandbox.stub(vscode.workspace, 'openTextDocument').callsFake(async (uriOrPath: any) => {
                const uri = typeof uriOrPath === 'string' ? vscode.Uri.file(uriOrPath) : (uriOrPath as vscode.Uri);
                return createMockDoc(fs.readFileSync(uri.fsPath, 'utf8'), uri, 1, 'python');
            });
            sandbox.stub(vscode.window, 'showTextDocument').callsFake((async (doc: any) => ({
                document: doc,
                selection: new vscode.Selection(0, 0, 0, 0),
                revealRange: () => undefined
            })) as any);

            const reCreated = await createStepDefinition('the user "<name>" logs in', 'Given', vscode.Uri.file(reFeaturePath));
            assert.strictEqual(reCreated?.toString(), reStepsUri.toString());
            assert.strictEqual(warnStub.called, false, 're matcher natively supports empty + escaped quotes without needing a converter warning');
            fs.writeFileSync(reStepsPath, replacePendingBodyWithPass(fs.readFileSync(reStepsPath, 'utf8')), 'utf8');

            const reRun = runBehaveInProject(behavePython, reProjectDir, ['features/outline_empty.feature']);
            assert.strictEqual(
                reRun.status,
                0,
                `Real behave (re) must pass empty, normal, and escaped-quote outline rows.\nSTDOUT:\n${reRun.stdout}\nSTDERR:\n${reRun.stderr}`
            );

            // 4b. `parse` and `cfparse` with a registered empty-capable custom converter resolve all 3 rows natively in real Behave
            for (const mType of ['parse', 'cfparse'] as const) {
                const convDir = path.join(tempDir, `behave-outline-${mType}-conv`);
                const convStepsDir = path.join(convDir, 'features', 'steps');
                fs.mkdirSync(convStepsDir, { recursive: true });
                const convFeaturePath = path.join(convDir, 'features', 'outline_empty.feature');
                fs.writeFileSync(convFeaturePath, outlineFeatureText, 'utf8');

                const convStepsPath = path.join(convStepsDir, `steps_${mType}.py`);
                const convHeader = [
                    'import parse',
                    'from behave import given, register_type, use_step_matcher',
                    `use_step_matcher("${mType}")`,
                    '',
                    '@parse.with_pattern(r\'(?:[^"\\\\]|\\\\.)*\')',
                    'def parse_nullable_quoted(text):',
                    '    return text',
                    '',
                    'register_type(NullableQuoted=parse_nullable_quoted)',
                    '',
                    '@given(u\'the admin "{role}" logs in\')',
                    'def step_neighbor_admin(context, role):',
                    '    pass',
                    ''
                ].join('\n');
                fs.writeFileSync(convStepsPath, convHeader, 'utf8');

                const convStepsUri = vscode.Uri.file(convStepsPath);
                (discoveryService.getStepFiles as sinon.SinonStub).resolves([convStepsUri]);
                warnStub.resetHistory();

                const convCreated = await createStepDefinition(
                    'the user "<name>" logs in',
                    'Given',
                    vscode.Uri.file(convFeaturePath)
                );
                assert.strictEqual(convCreated?.toString(), convStepsUri.toString());
                assert.strictEqual(warnStub.called, false, `${mType} with registered NullableQuoted must generate without warning`);
                const convWritten = fs.readFileSync(convStepsPath, 'utf8');
                assert.ok(convWritten.includes('{name:NullableQuoted}'), `${mType} must use registered NullableQuoted converter`);
                fs.writeFileSync(convStepsPath, replacePendingBodyWithPass(convWritten), 'utf8');

                const convRun = runBehaveInProject(behavePython, convDir, ['features/outline_empty.feature']);
                assert.strictEqual(
                    convRun.status,
                    0,
                    `Real behave (${mType} + NullableQuoted) must pass all outline rows.\nSTDOUT:\n${convRun.stdout}\nSTDERR:\n${convRun.stderr}`
                );
            }

            // 4c. `parse` without custom converter: generated `{name}` + rendered `""` coexist cleanly in real Behave
            const parseLiveDir = path.join(tempDir, 'behave-outline-parse-coexist');
            const parseLiveStepsDir = path.join(parseLiveDir, 'features', 'steps');
            fs.mkdirSync(parseLiveStepsDir, { recursive: true });
            fs.writeFileSync(path.join(parseLiveDir, 'features', 'outline_empty.feature'), outlineFeatureText, 'utf8');
            fs.writeFileSync(
                path.join(parseLiveStepsDir, 'steps.py'),
                `${parseHeader}\n${replacePendingBodyWithPass(parseGen.code)}\n${replacePendingBodyWithPass(renderedEmptyForCoexist.code)}`,
                'utf8'
            );
            const parseLiveRun = runBehaveInProject(behavePython, parseLiveDir, ['features/outline_empty.feature']);
            assert.strictEqual(
                parseLiveRun.status,
                0,
                `Real behave (parse {name} + literal "") must pass all rows without ambiguity.\nSTDOUT:\n${parseLiveRun.stdout}\nSTDERR:\n${parseLiveRun.stderr}`
            );
        }
    });
});
