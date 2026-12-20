import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
    GherkinCodeActionProvider,
    generateSafeFixAllEdit,
    applySafeFixAll,
    isValidRangeInDocument,
    createStepDefinition,
    batchCreateStepDefinitions
} from '../../codeAction';
import { discoveryService } from '../../discovery';
import { RuleDiagnostic, diagnosticRegistry, antiPatternRegistry } from '../../rules';
import { parseGherkin } from '../../parser';

function createFakeDoc(text: string, uriStr: string, version: number = 1, isClosed: boolean = false): vscode.TextDocument {
    const lines = text.split(/\r?\n/);
    return {
        uri: vscode.Uri.parse(uriStr),
        languageId: 'feature',
        version,
        isClosed,
        lineCount: lines.length,
        getText: () => text,
        lineAt: (line: number) => ({
            text: lines[line] ?? '',
            range: new vscode.Range(line, 0, line, (lines[line] ?? '').length)
        })
    } as unknown as vscode.TextDocument;
}

function applyTextEditsToString(text: string, edits: readonly vscode.TextEdit[]): string {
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

suite('EDT-005: Quick Fix & Fix All Validation Test Suite', function () {
    this.timeout(10000);

    let sandbox: sinon.SinonSandbox;
    let provider: GherkinCodeActionProvider;

    setup(() => {
        sandbox = sinon.createSandbox();
        provider = new GherkinCodeActionProvider();
        diagnosticRegistry.clear();
        antiPatternRegistry.clear();
    });

    teardown(() => {
        sandbox.restore();
        diagnosticRegistry.clear();
        antiPatternRegistry.clear();
    });

    test('Normal success case: applySafeFixAll applies non-overlapping fixes cleanly and preserves semantic content', async () => {
        const original = [
            'Feature Checkout',
            '  Scenario: Apply <discount>',
            '    Givn a cart with "<discount>"',
            '    Examples:',
            '      | discount |',
            '      | 10%      |'
        ].join('\n');
        const doc = createFakeDoc(original, 'file:///edt005/normal.feature', 1);

        const diags = [
            new RuleDiagnostic(new vscode.Range(0, 7, 0, 7), "Missing colon", vscode.DiagnosticSeverity.Error, 'missing-colon', 1, { replacementText: ':' }),
            new RuleDiagnostic(new vscode.Range(1, 2, 1, 10), "Use Scenario Outline", vscode.DiagnosticSeverity.Warning, 'scenario-with-examples', 1, { replacementText: 'Scenario Outline' }),
            new RuleDiagnostic(new vscode.Range(2, 4, 2, 8), "Misspelled keyword", vscode.DiagnosticSeverity.Error, 'invalid-keyword', 1, { replacementText: 'Given' })
        ];

        let capturedEdits: vscode.TextEdit[] = [];
        sandbox.stub(vscode.workspace, 'applyEdit').callsFake(async (edit: vscode.WorkspaceEdit) => {
            capturedEdits = edit.entries()[0]?.[1] ?? [];
            return true;
        });

        const result = await applySafeFixAll(doc, diags, { expectedVersion: 1 });
        assert.strictEqual(result.status, 'applied');
        assert.strictEqual(result.editCount, 3);

        const updated = applyTextEditsToString(original, capturedEdits);
        const parsed = await parseGherkin(updated);
        assert.strictEqual(parsed.errors.length, 0, `Fixed document must parse cleanly, got: ${JSON.stringify(parsed.errors)}`);
        assert.strictEqual(parsed.document?.feature?.name, 'Checkout');
        const scenario = parsed.document?.feature?.children[0]?.scenario;
        assert.strictEqual(scenario?.keyword.trim(), 'Scenario Outline');
        assert.strictEqual(scenario?.steps[0]?.text, 'a cart with "<discount>"');
        assert.strictEqual(scenario?.examples[0]?.tableBody[0]?.cells[0]?.value, '10%');
    });

    test('Table Quick Fixes preserve escaped pipes (\\|) and trailing inline # comments without destructive truncation', () => {
        // Row 2 has an escaped pipe `a \| b` inside cell 1 plus one extra cell `| extra |` and an inline `# note`
        const text = [
            'Feature: Escaped Table',
            '  Scenario: Cells',
            '    Given data:',
            '      | col1   | col2 |',
            '      | a \\| b | ok   | extra | # keep comment'
        ].join('\n');
        const doc = createFakeDoc(text, 'file:///edt005/escaped-table.feature', 1);
        const diag = new RuleDiagnostic(
            new vscode.Range(4, 6, 4, 46),
            'Inconsistent table row',
            vscode.DiagnosticSeverity.Error,
            'table-inconsistency',
            1
        );
        diagnosticRegistry.set(doc.uri.toString(), [diag]);

        const actions = provider.provideCodeActions(doc, new vscode.Range(4, 6, 4, 10), { diagnostics: [] } as unknown as vscode.CodeActionContext, {} as vscode.CancellationToken);
        const removeExtra = actions.find(a => a.title === 'Remove extra cells');
        assert.ok(removeExtra && removeExtra.edit, 'Expected Remove extra cells Quick Fix');

        const textEdit = removeExtra.edit.entries()[0][1][0];
        assert.strictEqual(
            textEdit.newText,
            '      | a \\| b | ok   | # keep comment',
            'Escaped pipe inside cell and trailing inline # comment must be preserved intact'
        );

        // Missing cells row with escaped pipe must compute missing count using unescaped pipes only
        const missingText = [
            'Feature: Escaped Table',
            '  Scenario: Cells',
            '    Given data:',
            '      | col1 | col2 | col3 |',
            '      | a \\| b | # keep note'
        ].join('\n');
        const missingDoc = createFakeDoc(missingText, 'file:///edt005/escaped-missing.feature', 1);
        const missingDiag = new RuleDiagnostic(
            new vscode.Range(4, 6, 4, 28),
            'Inconsistent table row',
            vscode.DiagnosticSeverity.Error,
            'table-inconsistency',
            1
        );
        diagnosticRegistry.set(missingDoc.uri.toString(), [missingDiag]);

        const missingActions = provider.provideCodeActions(missingDoc, new vscode.Range(4, 6, 4, 10), { diagnostics: [] } as unknown as vscode.CodeActionContext, {} as vscode.CancellationToken);
        const addMissing = missingActions.find(a => a.title === 'Add missing cells');
        assert.ok(addMissing && addMissing.edit, 'Expected Add missing cells Quick Fix');
        assert.strictEqual(
            addMissing.edit.entries()[0][1][0].newText,
            '      | a \\| b |   |   | # keep note',
            'Missing pipe count must ignore escaped \\| and keep trailing inline # comment'
        );
    });

    test('Conflicting fixes, touching ranges, duplicate/no-op edits, and out-of-bounds ranges are validated and deduplicated safely', () => {
        const doc = createFakeDoc('Givn step\nScenario: Keep', 'file:///edt005/conflicts.feature', 1);

        // Range bounds helper
        assert.strictEqual(isValidRangeInDocument(doc, new vscode.Range(0, 0, 0, 4)), true);
        assert.strictEqual(isValidRangeInDocument(doc, new vscode.Range(0, 0, 0, 99)), false);
        assert.strictEqual(isValidRangeInDocument(doc, new vscode.Range(5, 0, 5, 1)), false);

        const diags = [
            // Exact duplicate of invalid-keyword on (0,0)-(0,4)
            new RuleDiagnostic(new vscode.Range(0, 0, 0, 4), 'Typo A', vscode.DiagnosticSeverity.Error, 'invalid-keyword', 1, { replacementText: 'Given' }),
            new RuleDiagnostic(new vscode.Range(0, 0, 0, 4), 'Typo B', vscode.DiagnosticSeverity.Error, 'invalid-keyword', 1, { replacementText: 'Given' }),
            // Touching boundary edit at (0,4)-(0,4) on the same token
            new RuleDiagnostic(new vscode.Range(0, 4, 0, 4), 'Touching colon', vscode.DiagnosticSeverity.Error, 'missing-colon', 1, { replacementText: ':' }),
            // Out-of-bounds line and character ranges
            new RuleDiagnostic(new vscode.Range(99, 0, 99, 3), 'OOB line', vscode.DiagnosticSeverity.Error, 'invalid-keyword', 1, { replacementText: 'Given' }),
            new RuleDiagnostic(new vscode.Range(1, 0, 1, 99), 'OOB char', vscode.DiagnosticSeverity.Error, 'invalid-keyword', 1, { replacementText: 'Scenario' }),
            // No-op edit (text already equals replacementText)
            new RuleDiagnostic(new vscode.Range(1, 0, 1, 8), 'No-op', vscode.DiagnosticSeverity.Error, 'invalid-keyword', 1, { replacementText: 'Scenario' })
        ];

        const edit = generateSafeFixAllEdit(doc, diags);
        assert.ok(edit, 'Expected one valid surviving edit');
        const applied = edit.entries()[0][1];
        assert.strictEqual(applied.length, 1, 'Duplicates, touching conflicts, OOB ranges, and no-ops must all be filtered');

        // When every candidate is invalid/no-op, generateSafeFixAllEdit must return undefined (never an empty WorkspaceEdit)
        const emptyEdit = generateSafeFixAllEdit(doc, diags.slice(3));
        assert.strictEqual(emptyEdit, undefined, 'Must return undefined when zero edits are valid');

        // Out-of-bounds Quick Fix ranges in provideCodeActions must not throw or emit invalid edits
        diagnosticRegistry.set(doc.uri.toString(), [diags[3], diags[4]]);
        const actions = provider.provideCodeActions(doc, new vscode.Range(1, 0, 1, 5), { diagnostics: [] } as unknown as vscode.CodeActionContext, {} as vscode.CancellationToken);
        assert.strictEqual(actions.length, 0);
        const oobActions = provider.provideCodeActions(doc, new vscode.Range(0, 0, 99, 5), { diagnostics: [] } as unknown as vscode.CodeActionContext, {} as vscode.CancellationToken);
        assert.strictEqual(oobActions.length, 0);
    });

    test('Changed document, closed document, cancellation, and rejected/throwing applyEdit never report false success', async () => {
        const doc = createFakeDoc('Feature Missing\n  Scenario: S\n    Given ok', 'file:///edt005/reject.feature', 2);
        const diag = new RuleDiagnostic(new vscode.Range(0, 7, 0, 7), 'Missing colon', vscode.DiagnosticSeverity.Error, 'missing-colon', 2, { replacementText: ':' });

        // 1. Stale expectedVersion aborts before calling applyEdit
        const applyStub = sandbox.stub(vscode.workspace, 'applyEdit');
        const staleRes = await applySafeFixAll(doc, [diag], { expectedVersion: 1 });
        assert.strictEqual(staleRes.status, 'stale-document');
        assert.strictEqual(applyStub.called, false);

        // 2. Closed document aborts before calling applyEdit
        const closedDoc = createFakeDoc('Feature Missing', 'file:///edt005/closed.feature', 2, true);
        const closedRes = await applySafeFixAll(closedDoc, [diag]);
        assert.strictEqual(closedRes.status, 'stale-document');
        assert.strictEqual(applyStub.called, false);

        // 3. Cancelled token in provideCodeActions returns empty array immediately
        const cts = new vscode.CancellationTokenSource();
        cts.cancel();
        diagnosticRegistry.set(doc.uri.toString(), [diag]);
        assert.strictEqual(
            provider.provideCodeActions(doc, new vscode.Range(0, 0, 0, 7), { diagnostics: [] } as unknown as vscode.CodeActionContext, cts.token).length,
            0
        );
        cts.dispose();

        // 4. applyEdit returning false -> status 'rejected', editCount 0
        applyStub.resolves(false);
        const rejectedRes = await applySafeFixAll(doc, [diag], { expectedVersion: 2 });
        assert.strictEqual(rejectedRes.status, 'rejected');
        assert.strictEqual(rejectedRes.editCount, 0);

        // 5. applyEdit throwing -> status 'error', editCount 0
        applyStub.rejects(new Error('Read-only filesystem'));
        const errorRes = await applySafeFixAll(doc, [diag], { expectedVersion: 2 });
        assert.strictEqual(errorRes.status, 'error');
        assert.strictEqual(errorRes.editCount, 0);
        assert.ok(errorRes.errorMessage?.includes('Read-only filesystem'));

        // 6. createStepDefinition & batchCreateStepDefinitions when applyEdit returns false:
        //    must show error, must NOT open/save document, must NOT show success message, and must return undefined
        const stepFileUri = vscode.Uri.file('/edt005/steps.py');
        sandbox.stub(discoveryService, 'getStepFiles').resolves([stepFileUri]);
        const origFs = vscode.workspace.fs;
        Object.defineProperty(vscode.workspace, 'fs', {
            get: () => ({
                ...origFs,
                readFile: async () => Buffer.from('from behave import given\n')
            }),
            configurable: true
        });
        const openStub = sandbox.stub(vscode.workspace, 'openTextDocument');
        const infoStub = sandbox.stub(vscode.window, 'showInformationMessage').resolves(undefined);
        const errStub = sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        applyStub.resolves(false);

        try {
            const singleRes = await createStepDefinition('user logs in', 'Given');
            assert.strictEqual(singleRes, undefined, 'createStepDefinition must return undefined when applyEdit returns false');
            assert.strictEqual(openStub.called, false, 'Must not open or save file after rejected applyEdit');
            assert.strictEqual(errStub.callCount, 1);

            const batchRes = await batchCreateStepDefinitions([{ text: 'user logs out', keyword: 'When' }]);
            assert.strictEqual(batchRes, undefined, 'batchCreateStepDefinitions must return undefined when applyEdit returns false');
            assert.strictEqual(openStub.called, false, 'Must not open or save file after rejected batch applyEdit');
            assert.strictEqual(infoStub.called, false, 'Must NEVER show false "Generated N step definition(s)" message when applyEdit fails');
            assert.strictEqual(errStub.callCount, 2);
        } finally {
            Object.defineProperty(vscode.workspace, 'fs', { get: () => origFs, configurable: true });
        }
    });

    test('Workspace Trust (SEC-001): untrusted workspaces disable disk-writing Quick Fixes and block Python/suppression writes', async () => {
        const origIsTrusted = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted');
        Object.defineProperty(vscode.workspace, 'isTrusted', {
            get: () => false,
            configurable: true
        });

        const warnStub = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
        const applyStub = sandbox.stub(vscode.workspace, 'applyEdit').resolves(true);
        const getFilesStub = sandbox.stub(discoveryService, 'getStepFiles').resolves([vscode.Uri.file('/edt005/untrusted.py')]);

        try {
            // 1. Direct calls to createStepDefinition and batchCreateStepDefinitions are blocked with warning
            const singleRes = await createStepDefinition('untrusted step', 'Given');
            const batchRes = await batchCreateStepDefinitions([{ text: 'untrusted step', keyword: 'Given' }]);
            assert.strictEqual(singleRes, undefined);
            assert.strictEqual(batchRes, undefined);
            assert.strictEqual(applyStub.called, false, 'Untrusted workspace must never call applyEdit on Python files');
            assert.strictEqual(getFilesStub.called, false, 'Untrusted workspace must abort before scanning step files');
            assert.strictEqual(warnStub.callCount, 2);

            // 2. GherkinCodeActionProvider disables disk-writing actions (create step, suppress, extract)
            //    while keeping safe in-memory Gherkin edits available
            const doc = createFakeDoc('Feature Missing\n  Scenario: S\n    Given missing step\n    When another step', 'file:///edt005/untrusted.feature', 1);
            const missingColonDiag = new RuleDiagnostic(new vscode.Range(0, 7, 0, 7), 'Missing colon', vscode.DiagnosticSeverity.Error, 'missing-colon', 1, { replacementText: ':' });
            const undefDiag = new RuleDiagnostic(new vscode.Range(2, 10, 2, 22), 'Undefined step', vscode.DiagnosticSeverity.Error, 'undefined-step', 1, { stepText: 'missing step', stepKeyword: 'Given' });
            diagnosticRegistry.set(doc.uri.toString(), [missingColonDiag, undefDiag]);

            const actions = provider.provideCodeActions(
                doc,
                new vscode.Range(0, 0, 3, 10),
                { diagnostics: [undefDiag] } as unknown as vscode.CodeActionContext,
                {} as vscode.CancellationToken
            );

            const colonAction = actions.find(a => a.title === "Insert missing ':'");
            const createAction = actions.find(a => a.title === 'Create empty step definition');
            const suppressAction = actions.find(a => a.title.startsWith("Suppress 'undefined-step'"));
            const extractAction = actions.find(a => a.title === 'Extract Steps to new definition');

            assert.ok(colonAction && !colonAction.disabled, 'In-memory Gherkin Quick Fix remains enabled in untrusted workspace');
            assert.ok(createAction?.disabled, 'Create step definition must be disabled in untrusted workspace');
            assert.ok(suppressAction?.disabled, 'Suppress finding must be disabled in untrusted workspace');
            assert.ok(extractAction?.disabled, 'Extract step refactoring must be disabled in untrusted workspace');
        } finally {
            if (origIsTrusted) {
                Object.defineProperty(vscode.workspace, 'isTrusted', origIsTrusted);
            } else {
                Object.defineProperty(vscode.workspace, 'isTrusted', { get: () => true, configurable: true });
            }
        }
    });
});
