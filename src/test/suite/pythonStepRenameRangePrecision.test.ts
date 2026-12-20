import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as sinon from 'sinon';
import { parsePythonDecorators } from '../../tokenizer';
import {
    StepRefactoringService,
    encodePythonPatternForLiteral,
    resolvePythonPatternAtPosition
} from '../../refactoring';
import { GherkinRenameProvider } from '../../renameProvider';
import { WorkspaceGraph } from '../../graph';
import { SymbolCache } from '../../cache';
import { ResourceIdentity } from '../../utils/resourceIdentity';

function createMockTextDocument(uri: vscode.Uri, text: string, languageId: string): vscode.TextDocument {
    const lines = text.split('\n');
    const lineStarts: number[] = [];
    let offset = 0;
    for (const line of lines) {
        lineStarts.push(offset);
        offset += line.length + 1;
    }

    const offsetAt = (pos: vscode.Position): number => {
        const lineIdx = Math.max(0, Math.min(pos.line, lines.length - 1));
        const charIdx = Math.max(0, Math.min(pos.character, lines[lineIdx].length));
        return lineStarts[lineIdx] + charIdx;
    };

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
        getText: (range?: vscode.Range) => {
            if (!range) {
                return text;
            }
            return text.slice(offsetAt(range.start), offsetAt(range.end));
        },
        lineAt: (lineOrPos: number | vscode.Position) => {
            const lineIdx = typeof lineOrPos === 'number' ? lineOrPos : lineOrPos.line;
            const lineText = lines[lineIdx] ?? '';
            const firstNonWs = lineText.search(/\S/);
            return {
                lineNumber: lineIdx,
                text: lineText,
                range: new vscode.Range(lineIdx, 0, lineIdx, lineText.length),
                rangeIncludingLineBreak: new vscode.Range(lineIdx, 0, lineIdx, lineText.length),
                firstNonWhitespaceCharacterIndex: firstNonWs === -1 ? lineText.length : firstNonWs,
                isEmptyOrWhitespace: lineText.trim().length === 0
            };
        },
        offsetAt,
        positionAt: (targetOffset: number) => {
            const clamped = Math.max(0, Math.min(targetOffset, text.length));
            for (let idx = lines.length - 1; idx >= 0; idx--) {
                if (clamped >= lineStarts[idx]) {
                    return new vscode.Position(idx, clamped - lineStarts[idx]);
                }
            }
            return new vscode.Position(0, 0);
        }
    } as unknown as vscode.TextDocument;
}

function applyTextEdits(text: string, edits: readonly vscode.TextEdit[]): string {
    const doc = createMockTextDocument(vscode.Uri.parse('file:///apply.tmp'), text, 'plaintext');
    const sorted = [...edits].sort((a, b) => doc.offsetAt(b.range.start) - doc.offsetAt(a.range.start));
    let output = text;
    for (const edit of sorted) {
        output = output.slice(0, doc.offsetAt(edit.range.start)) + edit.newText + output.slice(doc.offsetAt(edit.range.end));
    }
    return output;
}

async function setupWorkspaceFixture(
    tmpDir: string,
    pyText: string,
    featureText: string
): Promise<{
    pyUri: vscode.Uri;
    featureUri: vscode.Uri;
    symbolCache: SymbolCache;
    graph: WorkspaceGraph;
    refactoring: StepRefactoringService;
    renameProvider: GherkinRenameProvider;
    pyDoc: vscode.TextDocument;
    featureDoc: vscode.TextDocument;
}> {
    const stepsDir = path.join(tmpDir, 'steps');
    const featuresDir = path.join(tmpDir, 'features');
    fs.mkdirSync(stepsDir, { recursive: true });
    fs.mkdirSync(featuresDir, { recursive: true });
    const pyPath = path.join(stepsDir, 'test_steps.py');
    const featurePath = path.join(featuresDir, 'test.feature');
    fs.writeFileSync(pyPath, pyText, 'utf8');
    fs.writeFileSync(featurePath, featureText, 'utf8');

    const pyUri = vscode.Uri.file(pyPath);
    const featureUri = vscode.Uri.file(featurePath);
    const pyDoc = createMockTextDocument(pyUri, pyText, 'python');
    const featureDoc = createMockTextDocument(featureUri, featureText, 'feature');

    const symbolCache = new SymbolCache();
    symbolCache.state = 'ready';
    (symbolCache as unknown as { initPromise: Promise<void> }).initPromise = Promise.resolve();
    await symbolCache.updateFile(pyUri);

    const graph = new WorkspaceGraph(symbolCache);
    sinon.stub(graph, 'initialize').resolves();
    await graph.applyFileRenames({
        oldRoots: [],
        newFeatureUris: [featureUri],
        newStepUris: [pyUri],
        stepDefinitionsChanged: true
    });

    const pyCanonical = ResourceIdentity.getCanonicalUriString(pyUri);
    const featureCanonical = ResourceIdentity.getCanonicalUriString(featureUri);

    sinon.stub(vscode.workspace, 'openTextDocument').callsFake(async (target: any) => {
        const targetUri = target instanceof vscode.Uri ? target : vscode.Uri.file(String(target));
        const targetCanon = ResourceIdentity.getCanonicalUriString(targetUri);
        if (targetCanon === pyCanonical) {
            return pyDoc;
        }
        if (targetCanon === featureCanonical) {
            return featureDoc;
        }
        throw new Error(`Unexpected openTextDocument call for ${targetUri.toString()}`);
    });

    const refactoring = new StepRefactoringService(graph, symbolCache);
    const renameProvider = new GherkinRenameProvider(refactoring, graph);
    return { pyUri, featureUri, symbolCache, graph, refactoring, renameProvider, pyDoc, featureDoc };
}

suite('Python Step Rename Range Precision Test Suite (EDT-007)', () => {
    let tmpDir: string;

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-edt007-'));
    });

    teardown(() => {
        sinon.restore();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('parsePythonDecorators records exact pattern/literal spans, quotes, prefixes, multiline, escaped, raw, and dynamic states', () => {
        const content = [
            '@behave.given("user logs in")  # inline comment',
            `@when('user\\'s \\\\ path')`,
            '@then(r"amount (\\d+) EUR")',
            '@step(',
            '    re.compile(',
            '        R"""first line',
            'second line""",  # multiline raw triple',
            '        re.IGNORECASE,',
            '    )',
            ')',
            '@given(DYNAMIC_CONST)',
            '@when("part " + "two")',
            '@then("part " "two")',
            '@step(f"user {uid} logs in")'
        ].join('\n');

        const decs = parsePythonDecorators(content);
        assert.strictEqual(decs.length, 8);

        // 0: module-qualified double-quoted literal
        assert.strictEqual(decs[0].isStringLiteral, true);
        assert.strictEqual(decs[0].quoteDelimiter, '"');
        assert.strictEqual(decs[0].stringPrefix, '');
        assert.deepStrictEqual(decs[0].patternSpan, { startLine: 0, startCol: 15, endLine: 0, endCol: 27 });
        assert.deepStrictEqual(decs[0].literalSpan, { startLine: 0, startCol: 14, endLine: 0, endCol: 28 });

        // 1: escaped single-quoted literal
        assert.strictEqual(decs[1].isStringLiteral, true);
        assert.strictEqual(decs[1].quoteDelimiter, "'");
        assert.strictEqual(decs[1].isRawString, false);
        assert.deepStrictEqual(decs[1].patternSpan, { startLine: 1, startCol: 7, endLine: 1, endCol: 22 });

        // 2: raw double-quoted literal
        assert.strictEqual(decs[2].isStringLiteral, true);
        assert.strictEqual(decs[2].quoteDelimiter, '"');
        assert.strictEqual(decs[2].stringPrefix, 'r');
        assert.strictEqual(decs[2].isRawString, true);
        assert.deepStrictEqual(decs[2].patternSpan, { startLine: 2, startCol: 8, endLine: 2, endCol: 24 });
        assert.deepStrictEqual(decs[2].literalSpan, { startLine: 2, startCol: 6, endLine: 2, endCol: 25 });

        // 3: multiline re.compile with uppercase R prefix, triple quotes, inline comment, and trailing comma
        assert.strictEqual(decs[3].isStringLiteral, true);
        assert.strictEqual(decs[3].quoteDelimiter, '"""');
        assert.strictEqual(decs[3].stringPrefix, 'R');
        assert.strictEqual(decs[3].isRawString, true);
        assert.strictEqual(decs[3].reFlags, 'i');
        assert.deepStrictEqual(decs[3].patternSpan, { startLine: 5, startCol: 12, endLine: 6, endCol: 11 });
        assert.deepStrictEqual(decs[3].literalSpan, { startLine: 5, startCol: 8, endLine: 6, endCol: 14 });

        // 4..7: dynamic expressions and interpolated f-strings must have no patternSpan
        for (const idx of [4, 5, 6, 7]) {
            assert.strictEqual(decs[idx].isStringLiteral, false, `Decorator ${idx} must be non-literal`);
            assert.strictEqual(decs[idx].patternSpan, undefined, `Decorator ${idx} must not expose patternSpan`);
        }
        assert.strictEqual(decs[7].isInterpolatedFString, true);

        // Unterminated string literal must not be marked isStringLiteral
        const unterminated = parsePythonDecorators('@given("unterminated step');
        assert.strictEqual(unterminated.length, 0);
    });

    test('encodePythonPatternForLiteral preserves quotes, prefixes, escapes, multiline triple quotes, and raw string rules', () => {
        // Double quotes preserve apostrophes unescaped and escape embedded double quotes
        assert.deepStrictEqual(
            encodePythonPatternForLiteral(`user's "vip" cart`, { prefix: '', quoteDelimiter: '"', isRaw: false }),
            { mode: 'inner', text: `user's \\"vip\\" cart` }
        );

        // Single quotes preserve double quotes unescaped and escape embedded apostrophes and backslashes
        assert.deepStrictEqual(
            encodePythonPatternForLiteral(`user's "vip" \\path`, { prefix: 'u', quoteDelimiter: "'", isRaw: false }),
            { mode: 'inner', text: `user\\'s "vip" \\\\path` }
        );

        // Triple-quoted non-raw string preserves literal newlines and escapes trailing quote collision
        assert.deepStrictEqual(
            encodePythonPatternForLiteral('first line\nsecond "quoted"', { prefix: '', quoteDelimiter: '"""', isRaw: false }),
            { mode: 'inner', text: 'first line\nsecond "quoted\\"' }
        );

        // Raw string keeps backslashes verbatim in inner mode when delimiter does not collide
        assert.deepStrictEqual(
            encodePythonPatternForLiteral('path C:\\var\\log (\\d+)', { prefix: 'R', quoteDelimiter: "'", isRaw: true }),
            { mode: 'inner', text: 'path C:\\var\\log (\\d+)' }
        );

        // Raw string containing its own quote switches delimiter in literal mode while keeping raw prefix
        assert.deepStrictEqual(
            encodePythonPatternForLiteral(`user's (\\d+) cart`, { prefix: 'r', quoteDelimiter: "'", isRaw: true }),
            { mode: 'literal', text: `r"user's (\\d+) cart"` }
        );

        // Raw string ending with odd trailing backslash falls back to valid non-raw escaped literal
        assert.deepStrictEqual(
            encodePythonPatternForLiteral('ends with\\', { prefix: 'r', quoteDelimiter: "'", isRaw: true }),
            { mode: 'literal', text: "'ends with\\\\'" }
        );
    });

    test('Normal success case: exact pattern range preserves module qualifier, quotes, comments, and updates feature references', async () => {
        const pyText = [
            'import behave',
            '',
            '@behave.given("user logs in")  # ticket 123',
            'def step_login(context):',
            '    pass'
        ].join('\n');

        const featureText = [
            'Feature: Auth',
            '  Scenario: Login',
            '    Given user logs in'
        ].join('\n');

        const { pyUri, featureUri, refactoring, renameProvider, pyDoc } = await setupWorkspaceFixture(tmpDir, pyText, featureText);
        const token = new vscode.CancellationTokenSource().token;

        const prepared = await renameProvider.prepareRename(pyDoc, new vscode.Position(2, 18), token) as {
            range: vscode.Range;
            placeholder: string;
        };
        assert.strictEqual(prepared.placeholder, 'user logs in');
        assert.deepStrictEqual(prepared.range, new vscode.Range(2, 15, 2, 27));
        assert.strictEqual(pyDoc.getText(prepared.range), 'user logs in');

        const edit = await refactoring.renameStep(pyDoc, new vscode.Position(2, 18), 'user signs in');
        assert.ok(edit, 'WorkspaceEdit must be created');

        const pyEdits = edit!.get(pyUri);
        assert.strictEqual(pyEdits.length, 1);
        assert.deepStrictEqual(pyEdits[0].range, new vscode.Range(2, 15, 2, 27));
        assert.strictEqual(pyEdits[0].newText, 'user signs in');

        const updatedPy = applyTextEdits(pyText, pyEdits);
        assert.strictEqual(
            updatedPy.split('\n')[2],
            '@behave.given("user signs in")  # ticket 123',
            'Module qualifier, double quotes, and inline comment must remain untouched'
        );

        const updatedFeature = applyTextEdits(featureText, edit!.get(featureUri));
        assert.strictEqual(updatedFeature.split('\n')[2], '    Given user signs in');
    });

    test('Stacked decorators: only the intended pattern and its references change; sibling decorator and def line remain untouched', async () => {
        const pyText = [
            'from behave import when',
            '',
            '@when("first stacked step")',
            `@when('second stacked step')  # keep comment`,
            'def step_stacked(context):',
            '    pass'
        ].join('\n');

        const featureText = [
            'Feature: Stacked',
            '  Scenario: Both aliases',
            '    When first stacked step',
            '    And second stacked step'
        ].join('\n');

        const { pyUri, featureUri, refactoring, renameProvider, pyDoc } = await setupWorkspaceFixture(tmpDir, pyText, featureText);
        const token = new vscode.CancellationTokenSource().token;

        // Prepare on second stacked decorator returns exact range on line 3 only
        const prepared = await renameProvider.prepareRename(pyDoc, new vscode.Position(3, 12), token) as {
            range: vscode.Range;
            placeholder: string;
        };
        assert.strictEqual(prepared.placeholder, 'second stacked step');
        assert.deepStrictEqual(prepared.range, new vscode.Range(3, 7, 3, 26));

        // Rename second stacked decorator to a value containing an apostrophe
        const edit = await refactoring.renameStep(pyDoc, new vscode.Position(3, 12), `second's updated step`);
        assert.ok(edit);

        const updatedPy = applyTextEdits(pyText, edit!.get(pyUri));
        const pyLines = updatedPy.split('\n');
        assert.strictEqual(pyLines[2], '@when("first stacked step")', 'First stacked decorator must be unchanged');
        assert.strictEqual(
            pyLines[3],
            `@when('second\\'s updated step')  # keep comment`,
            'Second stacked decorator must preserve single quotes, escape apostrophe, and keep comment'
        );
        assert.strictEqual(pyLines[4], 'def step_stacked(context):');

        const updatedFeature = applyTextEdits(featureText, edit!.get(featureUri));
        const featLines = updatedFeature.split('\n');
        assert.strictEqual(featLines[2], '    When first stacked step', 'First step usage must remain unchanged');
        assert.strictEqual(featLines[3], `    And second's updated step`, 'Second step usage must be unescaped Gherkin text');

        // Cursor on def line of stacked decorators must be rejected without creating any edits
        await assert.rejects(
            () => renameProvider.prepareRename(pyDoc, new vscode.Position(4, 6), token),
            /cannot rename/i
        );
        const defEdit = await refactoring.renameStep(pyDoc, new vscode.Position(4, 6), 'should fail');
        assert.strictEqual(defEdit, undefined);
    });

    test('Adjacent lines and cursor positions outside the valid pattern are rejected with zero side effects', async () => {
        const pyText = [
            'from behave import given',
            '# comment directly above',
            '@given("valid step")  # trailing comment',
            'def step_valid(context):',
            '    return True',
            '',
            '@given(',
            '    # inner comment',
            '    "multiline step",',
            ')',
            'def step_multi(context):',
            '    pass'
        ].join('\n');

        const featureText = [
            'Feature: Adjacent',
            '  Scenario: Check',
            '    Given valid step',
            '    And multiline step'
        ].join('\n');

        const { refactoring, renameProvider, pyDoc } = await setupWorkspaceFixture(tmpDir, pyText, featureText);
        const token = new vscode.CancellationTokenSource().token;

        const invalidPositions = [
            new vscode.Position(1, 5),  // comment line immediately above decorator
            new vscode.Position(2, 0),  // '@' before decorator
            new vscode.Position(2, 3),  // inside 'given' keyword
            new vscode.Position(2, 7),  // before opening quote '"'
            new vscode.Position(2, 19), // after closing quote '"', before ')'
            new vscode.Position(2, 28), // inside trailing inline comment
            new vscode.Position(3, 4),  // adjacent 'def' line
            new vscode.Position(4, 6),  // function body
            new vscode.Position(5, 0),  // blank line between functions
            new vscode.Position(6, 2),  // '@given(' header of multiline decorator
            new vscode.Position(7, 8),  // '# inner comment' inside multiline decorator
            new vscode.Position(8, 21), // trailing comma after closing quote
            new vscode.Position(9, 0),  // closing ')' line
            new vscode.Position(10, 4)  // adjacent 'def' line below multiline decorator
        ];

        for (const pos of invalidPositions) {
            await assert.rejects(
                () => renameProvider.prepareRename(pyDoc, pos, token),
                /cannot rename/i,
                `prepareRename must reject cursor at ${pos.line}:${pos.character}`
            );
            const edit = await refactoring.renameStep(pyDoc, pos, 'new name');
            assert.strictEqual(edit, undefined, `renameStep must return undefined at ${pos.line}:${pos.character}`);
        }

        // Exact boundary positions inside the quotes (start = col 8, end = col 18) must succeed
        for (const boundaryCol of [8, 12, 18]) {
            const prepared = await renameProvider.prepareRename(pyDoc, new vscode.Position(2, boundaryCol), token) as {
                range: vscode.Range;
                placeholder: string;
            };
            assert.deepStrictEqual(prepared.range, new vscode.Range(2, 8, 2, 18));
            assert.strictEqual(prepared.placeholder, 'valid step');
        }
    });

    test('Multiline and escaped parameterized strings preserve quotes, escapes, and concrete feature arguments', async () => {
        const pyText = [
            'from behave import given, when',
            '',
            `@given('user\\'s {item} is ready')`,
            'def step_escaped(context, item):',
            '    pass',
            '',
            '@when("""first line',
            'second line""")',
            'def step_triple(context):',
            '    pass'
        ].join('\n');

        const featureText = [
            'Feature: Escaped',
            '  Scenario: Ready item',
            `    Given user's laptop is ready`
        ].join('\n');

        const { pyUri, featureUri, refactoring, renameProvider, pyDoc } = await setupWorkspaceFixture(tmpDir, pyText, featureText);
        const token = new vscode.CancellationTokenSource().token;

        // 1. Escaped single-quoted parameterized step
        const prepared = await renameProvider.prepareRename(pyDoc, new vscode.Position(2, 14), token) as {
            range: vscode.Range;
            placeholder: string;
        };
        assert.strictEqual(prepared.placeholder, `user's {item} is ready`);
        assert.deepStrictEqual(prepared.range, new vscode.Range(2, 8, 2, 31));

        const edit = await refactoring.renameStep(pyDoc, new vscode.Position(2, 14), `user's {item} is delivered`);
        assert.ok(edit, 'Rename must succeed for escaped parameterized step');

        const updatedPy = applyTextEdits(pyText, edit!.get(pyUri));
        assert.strictEqual(updatedPy.split('\n')[2], `@given('user\\'s {item} is delivered')`);

        const updatedFeature = applyTextEdits(featureText, edit!.get(featureUri));
        assert.strictEqual(updatedFeature.split('\n')[2], `    Given user's laptop is delivered`);

        // 2. Triple-quoted multiline pattern: cursor on either line inside """...""" returns exact multiline inner range
        const triplePrep = await renameProvider.prepareRename(pyDoc, new vscode.Position(7, 4), token) as {
            range: vscode.Range;
            placeholder: string;
        };
        assert.deepStrictEqual(triplePrep.range, new vscode.Range(6, 9, 7, 11));
        assert.strictEqual(triplePrep.placeholder, 'first line\nsecond line');

        const tripleEdit = await refactoring.renameStep(pyDoc, new vscode.Position(7, 4), 'updated first\nupdated second');
        assert.ok(tripleEdit);
        const updatedTriplePy = applyTextEdits(pyText, tripleEdit!.get(pyUri));
        assert.strictEqual(updatedTriplePy.split('\n')[6], '@when("""updated first');
        assert.strictEqual(updatedTriplePy.split('\n')[7], 'updated second""")');
    });

    test('Raw strings and re.compile preserve prefix, flags, and adapt quote delimiters cleanly when required', async () => {
        const pyText = [
            'import re',
            'from behave import given, when',
            '',
            `@given(r'path C:\\tmp\\data')  # keep raw`,
            'def step_raw_path(context):',
            '    pass',
            '',
            '@when(re.compile(r"exact match", re.IGNORECASE))',
            'def step_re_compile(context):',
            '    pass'
        ].join('\n');

        const featureText = [
            'Feature: Raw',
            '  Scenario: Paths and regex',
            '    Given path C:\\tmp\\data',
            '    When exact match'
        ].join('\n');

        const { pyUri, featureUri, refactoring, renameProvider, pyDoc } = await setupWorkspaceFixture(tmpDir, pyText, featureText);
        const token = new vscode.CancellationTokenSource().token;

        // 1. Raw string inner rename preserves r'...' prefix, single quotes, backslashes, and trailing comment
        const rawPrep = await renameProvider.prepareRename(pyDoc, new vscode.Position(3, 14), token) as {
            range: vscode.Range;
            placeholder: string;
        };
        assert.deepStrictEqual(rawPrep.range, new vscode.Range(3, 9, 3, 25));
        assert.strictEqual(rawPrep.placeholder, 'path C:\\tmp\\data');

        const rawEdit = await refactoring.renameStep(pyDoc, new vscode.Position(3, 14), 'path C:\\var\\log');
        assert.ok(rawEdit);
        assert.strictEqual(
            applyTextEdits(pyText, rawEdit!.get(pyUri)).split('\n')[3],
            `@given(r'path C:\\var\\log')  # keep raw`
        );
        assert.strictEqual(
            applyTextEdits(featureText, rawEdit!.get(featureUri)).split('\n')[2],
            '    Given path C:\\var\\log'
        );

        // 2. Introducing apostrophe into raw single-quoted string switches literal delimiter to r"..." cleanly
        const rawQuoteSwitch = await refactoring.renameStep(pyDoc, new vscode.Position(3, 14), `user's C:\\var\\log`);
        assert.ok(rawQuoteSwitch);
        assert.strictEqual(
            applyTextEdits(pyText, rawQuoteSwitch!.get(pyUri)).split('\n')[3],
            `@given(r"user's C:\\var\\log")  # keep raw`
        );

        // 3. re.compile with flags preserves re.compile, r"...", and re.IGNORECASE; cursor on re.IGNORECASE is rejected
        const rePrep = await renameProvider.prepareRename(pyDoc, new vscode.Position(7, 22), token) as {
            range: vscode.Range;
            placeholder: string;
        };
        assert.deepStrictEqual(rePrep.range, new vscode.Range(7, 19, 7, 30));
        assert.strictEqual(rePrep.placeholder, 'exact match');

        await assert.rejects(
            () => renameProvider.prepareRename(pyDoc, new vscode.Position(7, 36), token),
            /cannot rename/i,
            'Cursor on re.IGNORECASE flag must be rejected'
        );

        const reEdit = await refactoring.renameStep(pyDoc, new vscode.Position(7, 22), 'updated match');
        assert.ok(reEdit);
        assert.strictEqual(
            applyTextEdits(pyText, reEdit!.get(pyUri)).split('\n')[7],
            '@when(re.compile(r"updated match", re.IGNORECASE))'
        );
        assert.strictEqual(
            applyTextEdits(featureText, reEdit!.get(featureUri)).split('\n')[3],
            '    When updated match'
        );
    });

    test('Dynamic expressions and failure paths abort cleanly without leaving partial or inconsistent edits', async () => {
        const pyText = [
            'from behave import given, when, then, step',
            'STEP_CONST = "const step"',
            '',
            '@given(STEP_CONST)',
            'def step_const(context):',
            '    pass',
            '',
            '@when("part " + "two")',
            'def step_concat(context):',
            '    pass',
            '',
            '@then(f"user {uid} logs in")',
            'def step_fstring(context):',
            '    pass',
            '',
            '@step("user {name} transfers {amount:d}")',
            'def step_param(context, name, amount):',
            '    pass'
        ].join('\n');

        const featureText = [
            'Feature: Dynamic & Failures',
            '  Scenario: Param',
            '    Given user alice transfers 42'
        ].join('\n');

        const { pyUri, refactoring, renameProvider, pyDoc, featureDoc } = await setupWorkspaceFixture(
            tmpDir,
            pyText,
            featureText
        );
        const token = new vscode.CancellationTokenSource().token;
        const warnStub = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);

        // 1. Dynamic constant, binary concatenation, and interpolated f-string are explicitly rejected
        for (const dynPos of [
            new vscode.Position(3, 10),  // STEP_CONST
            new vscode.Position(7, 10),  // "part " + "two"
            new vscode.Position(11, 12)  // f"user {uid} logs in"
        ]) {
            await assert.rejects(
                () => renameProvider.prepareRename(pyDoc, dynPos, token),
                /unsupported or dynamic matcher/i,
                `prepareRename must reject dynamic decorator at line ${dynPos.line}`
            );
            const dynEdit = await refactoring.renameStep(pyDoc, dynPos, 'static replacement');
            assert.strictEqual(dynEdit, undefined, `renameStep must return undefined for dynamic decorator at line ${dynPos.line}`);
        }

        // 2. Failure path: introducing an unknown placeholder aborts atomically (no partial Python or feature edits)
        const badPlaceholderEdit = await refactoring.renameStep(
            pyDoc,
            new vscode.Position(15, 10),
            'user {unknown} transfers {amount:d}'
        );
        assert.strictEqual(badPlaceholderEdit, undefined, 'Unsafe placeholder rename must abort with undefined');
        assert.ok(warnStub.called, 'Warning should be surfaced on aborted rename');

        // 3. Failure path: stale Python file whose decorator became dynamic before renameStep runs from .feature
        const stalePyDoc = createMockTextDocument(
            pyUri,
            pyText.replace('@step("user {name} transfers {amount:d}")', '@step(NOW_DYNAMIC)'),
            'python'
        );
        const pyCanonical = ResourceIdentity.getCanonicalUriString(pyUri);
        (vscode.workspace.openTextDocument as sinon.SinonStub).callsFake(async (target: any) => {
            const targetUri = target instanceof vscode.Uri ? target : vscode.Uri.file(String(target));
            if (ResourceIdentity.getCanonicalUriString(targetUri) === pyCanonical) {
                return stalePyDoc;
            }
            return featureDoc;
        });

        const staleEdit = await refactoring.renameStep(
            featureDoc,
            new vscode.Position(2, 12),
            'account {name} sends {amount:d}'
        );
        assert.strictEqual(staleEdit, undefined, 'Rename must abort cleanly when live Python decorator is no longer a static literal');

        // Confirm resolver helper classifies all three kinds deterministically
        assert.strictEqual(resolvePythonPatternAtPosition(pyText, new vscode.Position(15, 10)).kind, 'valid');
        assert.strictEqual(resolvePythonPatternAtPosition(pyText, new vscode.Position(3, 10)).kind, 'unsupported');
        assert.strictEqual(resolvePythonPatternAtPosition(pyText, new vscode.Position(16, 4)).kind, 'outside');
    });
});
