import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
    GherkinCodeActionProvider,
    collectUndefinedStepsForDocument
} from '../../codeAction';
import { registerProductionCommands } from '../../activation/commands';
import { ConfigurationService } from '../../configuration';
import { discoveryService } from '../../discovery';
import { SymbolCache } from '../../cache';
import { WorkspaceEventBus } from '../../eventBus';
import { RuleDiagnostic, diagnosticRegistry } from '../../rules';

function createMockDocument(
    text: string,
    uri: vscode.Uri,
    version: number = 1,
    languageId: string = 'feature'
): vscode.TextDocument {
    const lines = text.split(/\r?\n/);
    return {
        languageId,
        uri,
        version,
        isClosed: false,
        lineCount: lines.length,
        getText: () => text,
        lineAt: (line: number) => ({
            text: lines[line],
            range: new vscode.Range(line, 0, line, lines[line].length)
        })
    } as unknown as vscode.TextDocument;
}

suite('Batch Create Missing Step Definitions Quick Fix & Command Test Suite', () => {
    let sandbox: sinon.SinonSandbox;
    let tmpDir: string;

    setup(() => {
        sandbox = sinon.createSandbox();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-batch-steps-'));
        diagnosticRegistry.clear();
    });

    teardown(() => {
        diagnosticRegistry.clear();
        sandbox.restore();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('collectUndefinedStepsForDocument resolves dialect continuations, sorts in document order, deduplicates, and ignores stale entries', () => {
        const uri = vscode.Uri.file(path.join(tmpDir, 'order_es.feature'));
        const content = [
            '# language: es',
            'Característica: Pedidos',
            '  Escenario: Flujo completo',
            '    Dado un carrito vacío',
            '    Y un cupón "VIP"',
            '    Cuando el usuario paga 20',
            '    Entonces un carrito vacío',
            '    Y el recibo se envía',
            '  Escenario: Repetición',
            '    Dado un carrito vacío'
        ].join('\n');
        const doc = createMockDocument(content, uri, 2);

        const diags: RuleDiagnostic[] = [
            // Out-of-order diagnostics + duplicate + stale version + unrelated rule
            new RuleDiagnostic(new vscode.Range(7, 6, 7, 25), 'Undefined', vscode.DiagnosticSeverity.Error, 'undefined-step', 2, { stepText: 'el recibo se envía', stepKeyword: 'Y' }),
            new RuleDiagnostic(new vscode.Range(3, 9, 3, 25), 'Undefined', vscode.DiagnosticSeverity.Error, 'undefined-step', 2, { stepText: 'un carrito vacío', stepKeyword: 'Dado' }),
            new RuleDiagnostic(new vscode.Range(4, 6, 4, 21), 'Undefined', vscode.DiagnosticSeverity.Error, 'undefined-step', 2, { stepText: 'un cupón "VIP"', stepKeyword: 'Y' }),
            new RuleDiagnostic(new vscode.Range(5, 11, 5, 30), 'Undefined', vscode.DiagnosticSeverity.Error, 'undefined-step', 2, { stepText: 'el usuario paga 20', stepKeyword: 'Cuando' }),
            new RuleDiagnostic(new vscode.Range(6, 13, 6, 29), 'Undefined', vscode.DiagnosticSeverity.Error, 'undefined-step', 2, { stepText: 'un carrito vacío', stepKeyword: 'Entonces' }),
            // Duplicate of line 3 (same semantic keyword `given` and same text)
            new RuleDiagnostic(new vscode.Range(9, 9, 9, 25), 'Undefined', vscode.DiagnosticSeverity.Error, 'undefined-step', 2, { stepText: 'un carrito vacío', stepKeyword: 'Dado' }),
            // Stale version 1 -> must be ignored
            new RuleDiagnostic(new vscode.Range(3, 9, 3, 25), 'Stale', vscode.DiagnosticSeverity.Error, 'undefined-step', 1, { stepText: 'stale step', stepKeyword: 'Dado' }),
            // Different rule -> must be ignored
            new RuleDiagnostic(new vscode.Range(1, 0, 1, 14), 'Missing colon', vscode.DiagnosticSeverity.Error, 'missing-colon', 2, { replacementText: ':' })
        ];

        const collected = collectUndefinedStepsForDocument(doc, diags);
        assert.deepStrictEqual(collected, [
            { text: 'un carrito vacío', keyword: 'given' },
            { text: 'un cupón "VIP"', keyword: 'given' },
            { text: 'el usuario paga 20', keyword: 'when' },
            { text: 'un carrito vacío', keyword: 'then' },
            { text: 'el recibo se envía', keyword: 'then' }
        ]);
    });

    test('GherkinCodeActionProvider offers batch Quick Fix only for >= 2 unique undefined steps and disables it in Restricted Mode', () => {
        const provider = new GherkinCodeActionProvider();
        const uri = vscode.Uri.file(path.join(tmpDir, 'multi_undefined.feature'));
        const content = [
            'Feature: Onboarding',
            '  Scenario: New flow',
            '    Given a new account',
            '    And a welcome email',
            '    When the user confirms',
            '  Scenario: Duplicate single step',
            '    Given a new account'
        ].join('\n');
        const doc = createMockDocument(content, uri, 1);

        // Only 1 unique undefined step repeated twice -> batch Quick Fix must NOT appear
        const dupSingle = [
            new RuleDiagnostic(new vscode.Range(2, 10, 2, 23), 'Undefined', vscode.DiagnosticSeverity.Error, 'undefined-step', 1, { stepText: 'a new account', stepKeyword: 'Given' }),
            new RuleDiagnostic(new vscode.Range(6, 10, 6, 23), 'Undefined', vscode.DiagnosticSeverity.Error, 'undefined-step', 1, { stepText: 'a new account', stepKeyword: 'Given' })
        ];
        diagnosticRegistry.set(uri.toString(), dupSingle);

        const singleActions = provider.provideCodeActions(
            doc,
            new vscode.Range(2, 10, 2, 15),
            { diagnostics: [], only: undefined, triggerKind: vscode.CodeActionTriggerKind.Invoke },
            { isCancellationRequested: false } as vscode.CancellationToken
        );
        assert.strictEqual(
            singleActions.some(a => a.command?.command === 'gherkinPowerTools.createAllMissingStepDefinitions'),
            false,
            'Batch Quick Fix must not appear when only 1 unique missing step exists'
        );

        // 3 unique undefined steps -> batch Quick Fix appears exactly once even across multi-line selection
        const multiDiags = [
            new RuleDiagnostic(new vscode.Range(2, 10, 2, 23), 'Undefined', vscode.DiagnosticSeverity.Error, 'undefined-step', 1, { stepText: 'a new account', stepKeyword: 'Given' }),
            new RuleDiagnostic(new vscode.Range(3, 8, 3, 23), 'Undefined', vscode.DiagnosticSeverity.Error, 'undefined-step', 1, { stepText: 'a welcome email', stepKeyword: 'And' }),
            new RuleDiagnostic(new vscode.Range(4, 9, 4, 26), 'Undefined', vscode.DiagnosticSeverity.Error, 'undefined-step', 1, { stepText: 'the user confirms', stepKeyword: 'When' }),
            new RuleDiagnostic(new vscode.Range(6, 10, 6, 23), 'Undefined', vscode.DiagnosticSeverity.Error, 'undefined-step', 1, { stepText: 'a new account', stepKeyword: 'Given' })
        ];
        diagnosticRegistry.set(uri.toString(), multiDiags);

        const actions = provider.provideCodeActions(
            doc,
            new vscode.Range(2, 10, 4, 20),
            { diagnostics: [], only: undefined, triggerKind: vscode.CodeActionTriggerKind.Invoke },
            { isCancellationRequested: false } as vscode.CancellationToken
        );
        const batchActions = actions.filter(
            a => a.command?.command === 'gherkinPowerTools.createAllMissingStepDefinitions'
        );
        assert.strictEqual(batchActions.length, 1, 'Batch Quick Fix should appear exactly once');
        assert.strictEqual(batchActions[0].title, 'Create all 3 missing step definitions in this file');
        assert.strictEqual(batchActions[0].kind?.value, vscode.CodeActionKind.QuickFix.value);
        assert.ok(!batchActions[0].isPreferred, 'Batch Quick Fix should not override single-step preferred action');
        assert.strictEqual(batchActions[0].disabled, undefined);
        assert.deepStrictEqual(batchActions[0].command?.arguments, [
            [
                { text: 'a new account', keyword: 'given' },
                { text: 'a welcome email', keyword: 'given' },
                { text: 'the user confirms', keyword: 'when' }
            ],
            uri
        ]);

        // Restricted Mode disables the batch Quick Fix cleanly
        const origIsTrusted = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted');
        Object.defineProperty(vscode.workspace, 'isTrusted', { get: () => false, configurable: true });
        try {
            const untrustedActions = provider.provideCodeActions(
                doc,
                new vscode.Range(2, 10, 2, 15),
                { diagnostics: [], only: undefined, triggerKind: vscode.CodeActionTriggerKind.Invoke },
                { isCancellationRequested: false } as vscode.CancellationToken
            );
            const untrustedBatch = untrustedActions.find(
                a => a.command?.command === 'gherkinPowerTools.createAllMissingStepDefinitions'
            );
            assert.ok(untrustedBatch?.disabled, 'Batch Quick Fix must be disabled in Restricted Mode');
        } finally {
            if (origIsTrusted) {
                Object.defineProperty(vscode.workspace, 'isTrusted', origIsTrusted);
            } else {
                Object.defineProperty(vscode.workspace, 'isTrusted', { get: () => true, configurable: true });
            }
        }
    });

    test('Command Palette command generates all missing steps, refreshes SymbolCache, publishes stepFileChanged, and respects Workspace Trust', async () => {
        const callbacks: Record<string, (...args: any[]) => Promise<any>> = {};
        sandbox.stub(vscode.commands, 'registerCommand').callsFake((id: string, cb: (...args: any[]) => any) => {
            callbacks[id] = cb;
            return { dispose: () => undefined };
        });

        const diagCollection = vscode.languages.createDiagnosticCollection('batch-cmd-test');
        const configService = new ConfigurationService(diagCollection, { load: async () => null });
        const eventBus = new WorkspaceEventBus();
        const symbolCache = new SymbolCache();

        const stepsDir = path.join(tmpDir, 'steps');
        fs.mkdirSync(stepsDir, { recursive: true });
        const stepFilePath = path.join(stepsDir, 'generated_steps.py');
        fs.writeFileSync(stepFilePath, 'from behave import given, when, then\n', 'utf8');
        const stepFileUri = vscode.Uri.file(stepFilePath);
        const featureUri = vscode.Uri.file(path.join(tmpDir, 'checkout.feature'));

        const featureDoc = createMockDocument(
            [
                'Feature: Checkout',
                '  Scenario: Pay',
                '    Given user "alice" has a cart',
                '    When user pays 50'
            ].join('\n'),
            featureUri,
            1
        );

        const updateFileStub = sandbox.stub(symbolCache, 'updateFile').resolves();
        const publishSpy = sandbox.spy(eventBus, 'publish');
        sandbox.stub(discoveryService, 'getStepFiles').resolves([stepFileUri]);
        let capturedEdit: vscode.WorkspaceEdit | undefined;
        sandbox.stub(vscode.workspace, 'applyEdit').callsFake(async (edit: vscode.WorkspaceEdit) => {
            capturedEdit = edit;
            return true;
        });
        sandbox.stub(vscode.workspace, 'openTextDocument').resolves({
            uri: stepFileUri,
            lineCount: 1,
            lineAt: () => ({ text: 'from behave import given, when, then' }),
            save: async () => true
        } as unknown as vscode.TextDocument);
        sandbox.stub(vscode.window, 'showTextDocument').resolves({
            document: {
                lineCount: 1,
                lineAt: () => ({ text: '' })
            },
            selection: new vscode.Selection(0, 0, 0, 0),
            revealRange: () => undefined
        } as unknown as vscode.TextEditor);
        const infoStub = sandbox.stub(vscode.window, 'showInformationMessage').resolves(undefined);

        const origActiveEditor = Object.getOwnPropertyDescriptor(vscode.window, 'activeTextEditor');
        try {
            registerProductionCommands({
                configService,
                refactoringService: {} as any,
                symbolCache,
                eventBus
            });

            const handler = callbacks['gherkinPowerTools.createAllMissingStepDefinitions'];
            assert.ok(handler, 'gherkinPowerTools.createAllMissingStepDefinitions must be registered');

            // 1. Command Palette with no active .feature editor -> clean info message
            Object.defineProperty(vscode.window, 'activeTextEditor', { get: () => undefined, configurable: true });
            await handler();
            assert.ok(infoStub.calledWithMatch(sinon.match(/Open a \.feature file/)));

            // 2. Command Palette with active .feature editor but 0 undefined steps -> clean info message
            Object.defineProperty(vscode.window, 'activeTextEditor', {
                get: () => ({ document: featureDoc }),
                configurable: true
            });
            diagnosticRegistry.set(featureUri.toString(), []);
            await handler();
            assert.ok(infoStub.calledWithMatch(sinon.match(/No missing step definitions found/)));

            // 3. Command Palette with 2 undefined steps -> generates both stubs, updates SymbolCache & EventBus
            diagnosticRegistry.set(featureUri.toString(), [
                new RuleDiagnostic(new vscode.Range(2, 10, 2, 33), 'Undefined', vscode.DiagnosticSeverity.Error, 'undefined-step', 1, { stepText: 'user "alice" has a cart', stepKeyword: 'Given' }),
                new RuleDiagnostic(new vscode.Range(3, 9, 3, 21), 'Undefined', vscode.DiagnosticSeverity.Error, 'undefined-step', 1, { stepText: 'user pays 50', stepKeyword: 'When' })
            ]);
            await handler();

            assert.ok(capturedEdit, 'Expected WorkspaceEdit to be applied to step file');
            const insertedText = capturedEdit!.get(stepFileUri).map(e => e.newText).join('');
            assert.ok(insertedText.includes('@given('), 'Should generate @given stub');
            assert.ok(insertedText.includes('@when('), 'Should generate @when stub');
            assert.strictEqual(updateFileStub.callCount, 1, 'Should refresh SymbolCache for updated Python file');
            assert.ok(
                publishSpy.calledWithMatch({ type: 'stepFileChanged', uri: stepFileUri }),
                'Should publish stepFileChanged event on WorkspaceEventBus'
            );

            // 4. Restricted Mode blocks direct command invocation
            const origIsTrusted = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted');
            const warnStub = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
            Object.defineProperty(vscode.workspace, 'isTrusted', { get: () => false, configurable: true });
            try {
                await handler([{ text: 'blocked step', keyword: 'given' }], featureUri);
                assert.strictEqual(warnStub.callCount, 1, 'Untrusted workspace must warn and block batch step creation');
                assert.strictEqual(updateFileStub.callCount, 1, 'Untrusted workspace must not update SymbolCache');
            } finally {
                if (origIsTrusted) {
                    Object.defineProperty(vscode.workspace, 'isTrusted', origIsTrusted);
                } else {
                    Object.defineProperty(vscode.workspace, 'isTrusted', { get: () => true, configurable: true });
                }
            }
        } finally {
            if (origActiveEditor) {
                Object.defineProperty(vscode.window, 'activeTextEditor', origActiveEditor);
            }
            diagCollection.dispose();
            symbolCache.dispose();
            eventBus.dispose();
        }
    });
});
