import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { StepRefactoringService } from '../../refactoring';
import { GherkinRenameProvider } from '../../renameProvider';
import { WorkspaceGraph, WorkspaceGraphGeneration, StepDefNode, StepNode } from '../../graph';
import { SymbolCache } from '../../cache';
import { discoveryService } from '../../discovery';
import {
    GherkinCodeActionProvider,
    generateSafeFixAllEdit,
    applySafeFixAll,
    createStepDefinition,
    batchCreateStepDefinitions
} from '../../codeAction';
import { diagnosticRegistry, RuleDiagnostic } from '../../rules';
import { ResourceIdentity } from '../../utils/resourceIdentity';
import { registerProductionCommands } from '../../activation/commands';

interface MutableMockDoc {
    doc: vscode.TextDocument;
    setVersion: (version: number) => void;
    setClosed: (closed: boolean) => void;
}

function createMutableMockDoc(uri: vscode.Uri, text: string, languageId: string, initialVersion = 1): MutableMockDoc {
    let version = initialVersion;
    let isClosed = false;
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

    const doc = {
        uri,
        fileName: uri.fsPath,
        isUntitled: false,
        languageId,
        get version() {
            return version;
        },
        isDirty: false,
        get isClosed() {
            return isClosed;
        },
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

    return {
        doc,
        setVersion: (v: number) => { version = v; },
        setClosed: (c: boolean) => { isClosed = c; }
    };
}

function buildLargeUsageGraph(
    pyUri: vscode.Uri,
    usageCount: number,
    generationVersion = 1
): {
    generation: WorkspaceGraphGeneration;
    defNode: StepDefNode;
    featureUris: vscode.Uri[];
} {
    const pyCanon = ResourceIdentity.getCanonicalUriString(pyUri);
    const defId = `${pyCanon}:2`;
    const usageIds: string[] = [];
    const nodes = new Map<string, any>();
    const featureUris: vscode.Uri[] = [];

    for (let i = 0; i < usageCount; i++) {
        const fUri = vscode.Uri.parse(`file:///cancel-ws/features/feature_${i}.feature`);
        featureUris.push(fUri);
        const fCanon = ResourceIdentity.getCanonicalUriString(fUri);
        const stepId = `${fCanon}:3`;
        usageIds.push(stepId);
        const stepNode: StepNode = {
            id: stepId,
            type: 'Step',
            uri: fCanon,
            line: 3,
            text: 'the user opens the dashboard',
            keyword: 'Given ',
            parent: `Scenario_${i}`,
            definitionId: defId,
            resolutionStatus: 'resolved'
        };
        nodes.set(stepId, stepNode);
    }

    const defNode: StepDefNode = {
        id: defId,
        type: 'StepDefinition',
        uri: pyCanon,
        line: 2,
        pattern: 'the user opens the dashboard',
        matcherType: 'parse',
        semanticType: 'given',
        evaluable: true,
        isRawString: false,
        pythonFile: pyCanon,
        usages: usageIds
    };
    nodes.set(defId, defNode);

    const generation = new WorkspaceGraphGeneration(generationVersion, nodes, new Map(), new Set());
    return { generation, defNode, featureUris };
}

suite('Refactoring & Bulk Edit Cancellation Test Suite', () => {
    let tmpDir: string;

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-cancel-'));
    });

    teardown(() => {
        sinon.restore();
        diagnosticRegistry.clear();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('Normal success case: uncancelled token completes prepareRename, provideRenameEdits, extractStep, and applySafeFixAll', async () => {
        const pyUri = vscode.Uri.parse('file:///cancel-ws/steps/dashboard_steps.py');
        const pyText = [
            'from behave import given',
            '',
            '@given("the user opens the dashboard")',
            'def step_open(context):',
            '    pass'
        ].join('\n');
        const featureText = [
            'Feature: Dashboard',
            '  Scenario: Open',
            '    Given the user opens the dashboard'
        ].join('\n');

        const { generation, featureUris } = buildLargeUsageGraph(pyUri, 2);
        const pyMock = createMutableMockDoc(pyUri, pyText, 'python');
        const featureDocs = new Map(
            featureUris.map(u => [ResourceIdentity.getCanonicalUriString(u), createMutableMockDoc(u, featureText, 'feature')])
        );

        const symbolCache = new SymbolCache();
        sinon.stub(symbolCache, 'getAllStepDefinitions').resolves([{
            id: `${ResourceIdentity.getCanonicalUriString(pyUri)}:2`,
            uri: pyUri,
            type: 'given',
            rawPattern: 'the user opens the dashboard',
            matcherType: 'parse',
            evaluable: true,
            isRawString: false,
            decoratorRange: new vscode.Range(2, 0, 2, 38)
        } as any]);

        const graph = new WorkspaceGraph(symbolCache);
        sinon.stub(graph, 'initialize').resolves();
        sinon.stub(graph, 'currentGeneration').get(() => generation);

        sinon.stub(vscode.workspace, 'openTextDocument').callsFake(async (target: any) => {
            const targetUri = target instanceof vscode.Uri ? target : vscode.Uri.parse(String(target));
            const canon = ResourceIdentity.getCanonicalUriString(targetUri);
            if (canon === ResourceIdentity.getCanonicalUriString(pyUri)) {
                return pyMock.doc;
            }
            const found = featureDocs.get(canon);
            if (found) {
                return found.doc;
            }
            throw new Error(`Unexpected openTextDocument: ${targetUri.toString()}`);
        });

        const refactoring = new StepRefactoringService(graph, symbolCache);
        const renameProvider = new GherkinRenameProvider(refactoring, graph);
        const cts = new vscode.CancellationTokenSource();

        const prepared = await renameProvider.prepareRename(pyMock.doc, new vscode.Position(2, 12), cts.token) as {
            range: vscode.Range;
            placeholder: string;
        };
        assert.ok(prepared);
        assert.strictEqual(prepared.placeholder, 'the user opens the dashboard');

        const renameEdit = await renameProvider.provideRenameEdits(
            pyMock.doc,
            new vscode.Position(2, 12),
            'the user visits the dashboard',
            cts.token
        );
        assert.ok(renameEdit, 'Uncancelled rename must return a WorkspaceEdit');
        assert.strictEqual(renameEdit!.entries().length, 3, 'Must include Python def + 2 feature files');

        const firstFeatureDoc = featureDocs.get(ResourceIdentity.getCanonicalUriString(featureUris[0]))!.doc;
        const extractEdit = await refactoring.extractStep(
            firstFeatureDoc,
            new vscode.Range(2, 0, 2, 38),
            'extracted dashboard step',
            pyUri,
            cts.token
        );
        assert.ok(extractEdit, 'Uncancelled extractStep must return a WorkspaceEdit');
        assert.strictEqual(extractEdit!.entries().length, 2);

        const fixUri = vscode.Uri.parse('file:///cancel-ws/features/fix.feature');
        const fixDoc = createMutableMockDoc(fixUri, 'Feature Missing colon\n', 'feature', 1).doc;
        const fixDiag: RuleDiagnostic = {
            ruleId: 'missing-colon',
            message: 'Missing colon',
            severity: vscode.DiagnosticSeverity.Error,
            range: new vscode.Range(0, 0, 0, 7),
            source: 'Gherkin PowerTools',
            documentVersion: 1,
            actionPayload: { replacementText: 'Feature:' }
        } as any;
        const applyStub = sinon.stub(vscode.workspace, 'applyEdit').resolves(true);
        const fixResult = await applySafeFixAll(fixDoc, [fixDiag], { expectedVersion: 1, token: cts.token });
        assert.strictEqual(fixResult.status, 'applied');
        assert.strictEqual(fixResult.editCount, 1);
        assert.strictEqual(applyStub.callCount, 1);
        cts.dispose();
    });

    test('Cancel large workspace search during rename stops opening remaining files and returns no edits', async () => {
        const pyUri = vscode.Uri.parse('file:///cancel-ws/steps/large_steps.py');
        const pyText = [
            'from behave import given',
            '',
            '@given("the user opens the dashboard")',
            'def step_open(context):',
            '    pass'
        ].join('\n');
        const featureText = [
            'Feature: Dashboard',
            '  Scenario: Open',
            '    Given the user opens the dashboard'
        ].join('\n');

        const { generation, featureUris } = buildLargeUsageGraph(pyUri, 150);
        const pyMock = createMutableMockDoc(pyUri, pyText, 'python');
        const featureDocs = new Map(
            featureUris.map(u => [ResourceIdentity.getCanonicalUriString(u), createMutableMockDoc(u, featureText, 'feature')])
        );

        const symbolCache = new SymbolCache();
        sinon.stub(symbolCache, 'getAllStepDefinitions').resolves([{
            id: `${ResourceIdentity.getCanonicalUriString(pyUri)}:2`,
            uri: pyUri,
            type: 'given',
            rawPattern: 'the user opens the dashboard',
            matcherType: 'parse',
            evaluable: true,
            isRawString: false,
            decoratorRange: new vscode.Range(2, 0, 2, 38)
        } as any]);

        const graph = new WorkspaceGraph(symbolCache);
        sinon.stub(graph, 'initialize').resolves();
        sinon.stub(graph, 'currentGeneration').get(() => generation);

        const cts = new vscode.CancellationTokenSource();
        let openedUsageCount = 0;

        sinon.stub(vscode.workspace, 'openTextDocument').callsFake(async (target: any) => {
            const targetUri = target instanceof vscode.Uri ? target : vscode.Uri.parse(String(target));
            const canon = ResourceIdentity.getCanonicalUriString(targetUri);
            if (canon === ResourceIdentity.getCanonicalUriString(pyUri)) {
                return pyMock.doc;
            }
            openedUsageCount++;
            if (openedUsageCount === 5) {
                cts.cancel();
            }
            return featureDocs.get(canon)!.doc;
        });

        const refactoring = new StepRefactoringService(graph, symbolCache);
        const renameProvider = new GherkinRenameProvider(refactoring, graph);

        const cancelledEdit = await renameProvider.provideRenameEdits(
            pyMock.doc,
            new vscode.Position(2, 12),
            'the user visits the dashboard',
            cts.token
        );

        assert.strictEqual(cancelledEdit, undefined, 'Cancelled rename must return undefined (zero unintended edits)');
        assert.strictEqual(openedUsageCount, 5, 'Search loop must halt immediately once cancelled instead of opening all 150 files');

        // Verify failure/cancellation left no inconsistent state: a subsequent uncancelled run succeeds
        const freshCts = new vscode.CancellationTokenSource();
        openedUsageCount = 0;
        const okEdit = await renameProvider.provideRenameEdits(
            pyMock.doc,
            new vscode.Position(2, 12),
            'the user visits the dashboard',
            freshCts.token
        );
        assert.ok(okEdit, 'Subsequent uncancelled rename must succeed cleanly');
        assert.strictEqual(openedUsageCount, 150);
        cts.dispose();
        freshCts.dispose();
    });

    test('prepareRename returns undefined without throwing when cancelled before or during graph initialization', async () => {
        const pyUri = vscode.Uri.parse('file:///cancel-ws/steps/prep_steps.py');
        const pyMock = createMutableMockDoc(pyUri, '@given("step a")\ndef step_a(context):\n    pass', 'python', 1);
        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);
        const refactoring = new StepRefactoringService(graph, symbolCache);
        const renameProvider = new GherkinRenameProvider(refactoring, graph);

        // 1. Pre-cancelled token short-circuits before graph.initialize
        const preCts = new vscode.CancellationTokenSource();
        preCts.cancel();
        const initSpy = sinon.stub(graph, 'initialize').resolves();
        const preRes = await renameProvider.prepareRename(pyMock.doc, new vscode.Position(0, 10), preCts.token);
        assert.strictEqual(preRes, undefined);
        assert.strictEqual(initSpy.callCount, 0, 'Pre-cancelled prepareRename must not trigger graph.initialize');

        // 2. Token cancelled during graph.initialize returns undefined
        const midCts = new vscode.CancellationTokenSource();
        initSpy.callsFake(async (token?: vscode.CancellationToken) => {
            assert.strictEqual(token, midCts.token, 'prepareRename must forward CancellationToken to graph.initialize');
            midCts.cancel();
        });
        const midRes = await renameProvider.prepareRename(pyMock.doc, new vscode.Position(0, 10), midCts.token);
        assert.strictEqual(midRes, undefined);

        // 3. Document changes during graph.initialize abort prepareRename cleanly
        const docChangeCts = new vscode.CancellationTokenSource();
        initSpy.callsFake(async () => {
            pyMock.setVersion(2);
        });
        const staleRes = await renameProvider.prepareRename(pyMock.doc, new vscode.Position(0, 10), docChangeCts.token);
        assert.strictEqual(staleRes, undefined);

        preCts.dispose();
        midCts.dispose();
        docChangeCts.dispose();
    });

    test('Document changes or graph invalidation during rename and extractStep abort with zero partial edits', async () => {
        const pyUri = vscode.Uri.parse('file:///cancel-ws/steps/doc_change_steps.py');
        const pyText = [
            'from behave import given',
            '',
            '@given("the user opens the dashboard")',
            'def step_open(context):',
            '    pass'
        ].join('\n');
        const featureText = [
            'Feature: Dashboard',
            '  Scenario: Open',
            '    Given the user opens the dashboard'
        ].join('\n');

        const { generation, featureUris } = buildLargeUsageGraph(pyUri, 3, 10);
        const pyMock = createMutableMockDoc(pyUri, pyText, 'python', 1);
        const featureMocks = featureUris.map(u => createMutableMockDoc(u, featureText, 'feature', 1));
        const featureByCanon = new Map(
            featureUris.map((u, idx) => [ResourceIdentity.getCanonicalUriString(u), featureMocks[idx]])
        );

        const symbolCache = new SymbolCache();
        sinon.stub(symbolCache, 'getAllStepDefinitions').resolves([{
            id: `${ResourceIdentity.getCanonicalUriString(pyUri)}:2`,
            uri: pyUri,
            type: 'given',
            rawPattern: 'the user opens the dashboard',
            matcherType: 'parse',
            evaluable: true,
            isRawString: false,
            decoratorRange: new vscode.Range(2, 0, 2, 38)
        } as any]);

        const graph = new WorkspaceGraph(symbolCache);
        sinon.stub(graph, 'initialize').resolves();
        let activeGeneration = generation;
        sinon.stub(graph, 'currentGeneration').get(() => activeGeneration);

        const refactoring = new StepRefactoringService(graph, symbolCache);

        // Case 1: Source Python document version changes while opening usage #2
        let openCount = 0;
        const openStub = sinon.stub(vscode.workspace, 'openTextDocument').callsFake(async (target: any) => {
            const targetUri = target instanceof vscode.Uri ? target : vscode.Uri.parse(String(target));
            const canon = ResourceIdentity.getCanonicalUriString(targetUri);
            if (canon === ResourceIdentity.getCanonicalUriString(pyUri)) {
                return pyMock.doc;
            }
            openCount++;
            if (openCount === 2) {
                pyMock.setVersion(2);
            }
            return featureByCanon.get(canon)!.doc;
        });

        const staleSourceEdit = await refactoring.renameStep(pyMock.doc, new vscode.Position(2, 12), 'the user visits home');
        assert.strictEqual(staleSourceEdit, undefined, 'Rename must abort when source document changes mid-search');

        // Case 2: Target feature document changes after being opened
        pyMock.setVersion(2);
        openCount = 0;
        openStub.callsFake(async (target: any) => {
            const targetUri = target instanceof vscode.Uri ? target : vscode.Uri.parse(String(target));
            const canon = ResourceIdentity.getCanonicalUriString(targetUri);
            if (canon === ResourceIdentity.getCanonicalUriString(pyUri)) {
                return pyMock.doc;
            }
            openCount++;
            if (openCount === 3) {
                featureMocks[0].setVersion(99);
            }
            return featureByCanon.get(canon)!.doc;
        });

        const staleTargetEdit = await refactoring.renameStep(pyMock.doc, new vscode.Position(2, 12), 'the user visits home');
        assert.strictEqual(staleTargetEdit, undefined, 'Rename must abort when an already-read usage document changes');

        // Case 3: Graph generation advances mid-search
        featureMocks[0].setVersion(1);
        openCount = 0;
        openStub.callsFake(async (target: any) => {
            const targetUri = target instanceof vscode.Uri ? target : vscode.Uri.parse(String(target));
            const canon = ResourceIdentity.getCanonicalUriString(targetUri);
            if (canon === ResourceIdentity.getCanonicalUriString(pyUri)) {
                return pyMock.doc;
            }
            openCount++;
            if (openCount === 2) {
                activeGeneration = new WorkspaceGraphGeneration(11, generation.nodes, new Map(), new Set());
            }
            return featureByCanon.get(canon)!.doc;
        });

        const staleGraphEdit = await refactoring.renameStep(pyMock.doc, new vscode.Position(2, 12), 'the user visits home');
        assert.strictEqual(staleGraphEdit, undefined, 'Rename must abort when WorkspaceGraph generation advances mid-search');

        // Case 4: Source feature changes while extractStep opens target Python file
        const srcFeature = featureMocks[1];
        openStub.callsFake(async () => {
            srcFeature.setVersion(5);
            return pyMock.doc;
        });
        const staleExtractEdit = await refactoring.extractStep(
            srcFeature.doc,
            new vscode.Range(2, 0, 2, 38),
            'extracted step',
            pyUri
        );
        assert.strictEqual(staleExtractEdit, undefined, 'extractStep must abort when source document changes mid-operation');
    });

    test('Bulk edits (provideCodeActions, Fix All, createStepDefinition, batchCreateStepDefinitions) respect cancellation with zero side effects', async () => {
        const featureUri = vscode.Uri.parse('file:///cancel-ws/features/bulk.feature');
        const featureMock = createMutableMockDoc(
            featureUri,
            'Feature Missing\n  Scenario Missing\n    Given step one\n',
            'feature',
            1
        );

        const diags: RuleDiagnostic[] = [
            {
                ruleId: 'missing-colon',
                message: 'Missing colon 1',
                severity: vscode.DiagnosticSeverity.Error,
                range: new vscode.Range(0, 0, 0, 7),
                source: 'Gherkin PowerTools',
                documentVersion: 1,
                actionPayload: { replacementText: 'Feature:' }
            } as any,
            {
                ruleId: 'missing-colon',
                message: 'Missing colon 2',
                severity: vscode.DiagnosticSeverity.Error,
                range: new vscode.Range(1, 2, 1, 10),
                source: 'Gherkin PowerTools',
                documentVersion: 1,
                actionPayload: { replacementText: 'Scenario:' }
            } as any
        ];

        // 1. generateSafeFixAllEdit and applySafeFixAll honor cancelled token and never call applyEdit
        const cancelCts = new vscode.CancellationTokenSource();
        cancelCts.cancel();

        const cancelledFixEdit = generateSafeFixAllEdit(featureMock.doc, diags, cancelCts.token);
        assert.strictEqual(cancelledFixEdit, undefined);

        const applyStub = sinon.stub(vscode.workspace, 'applyEdit').resolves(true);
        const cancelledFixResult = await applySafeFixAll(featureMock.doc, diags, {
            expectedVersion: 1,
            token: cancelCts.token
        });
        assert.strictEqual(cancelledFixResult.status, 'cancelled');
        assert.strictEqual(cancelledFixResult.editCount, 0);
        assert.strictEqual(applyStub.callCount, 0, 'Cancelled applySafeFixAll must never invoke workspace.applyEdit');

        // 2. provideCodeActions returns [] (never partial actions) when cancelled mid-loop
        diagnosticRegistry.set(featureUri.toString(), diags);
        const codeActionProvider = new GherkinCodeActionProvider();
        let checkCount = 0;
        const midCancelToken = {
            get isCancellationRequested() {
                checkCount++;
                // Allow entry check and first diagnostic, then cancel on second loop check
                return checkCount >= 3;
            },
            onCancellationRequested: () => ({ dispose: () => undefined })
        } as unknown as vscode.CancellationToken;
        const partialCheck = codeActionProvider.provideCodeActions(
            featureMock.doc,
            new vscode.Range(0, 0, 2, 0),
            { diagnostics: [], triggerKind: vscode.CodeActionTriggerKind.Invoke } as any,
            midCancelToken
        );
        assert.deepStrictEqual(partialCheck, [], 'provideCodeActions cancelled mid-loop must return empty list instead of partial actions');

        // 3. createStepDefinition & batchCreateStepDefinitions cancelled during step file discovery
        const pyStepFile = vscode.Uri.file(path.join(tmpDir, 'steps', 'existing_steps.py'));
        fs.mkdirSync(path.dirname(pyStepFile.fsPath), { recursive: true });
        fs.writeFileSync(pyStepFile.fsPath, 'from behave import given\n', 'utf8');

        const discoverCts = new vscode.CancellationTokenSource();
        const findFilesStub = sinon.stub(vscode.workspace, 'findFiles').callsFake(async (_include, _exclude, _max, token) => {
            if (token) {
                discoverCts.cancel();
            }
            return [pyStepFile];
        });
        const infoSpy = sinon.spy(vscode.window, 'showInformationMessage');

        const singleCancel = await createStepDefinition('cancelled step', 'Given', featureUri, discoverCts.token);
        assert.strictEqual(singleCancel, undefined);
        assert.strictEqual(applyStub.callCount, 0, 'Cancelled createStepDefinition must never call applyEdit');
        assert.strictEqual(infoSpy.callCount, 0, 'Cancelled createStepDefinition must not prompt to create new files');

        const batchCts = new vscode.CancellationTokenSource();
        batchCts.cancel();
        const batchCancel = await batchCreateStepDefinitions(
            [{ text: 'step 1', keyword: 'Given' }, { text: 'step 2', keyword: 'When' }],
            featureUri,
            batchCts.token
        );
        assert.strictEqual(batchCancel, undefined);
        assert.strictEqual(applyStub.callCount, 0, 'Cancelled batchCreateStepDefinitions must never call applyEdit');

        // 4. Cancelled discovery probe must not poison BehaveFileDiscoveryService scanCache
        findFilesStub.callsFake(async () => [pyStepFile]);
        const discoveredAfterCancel = await discoveryService.getStepFiles();
        assert.ok(discoveredAfterCancel.length >= 1, 'Subsequent uncancelled getStepFiles() must not receive poisoned empty cache');

        cancelCts.dispose();
        discoverCts.dispose();
        batchCts.dispose();
    });

    test('Command gherkinPowerTools.refactor.extractStep aborts on token cancellation or source document edits without calling applyEdit or save', async () => {
        const callbacks: Record<string, (...args: any[]) => Promise<void>> = {};
        sinon.stub(vscode.commands, 'registerCommand').callsFake((cmd: string, cb: any) => {
            callbacks[cmd] = cb;
            return { dispose: () => undefined } as vscode.Disposable;
        });

        const extractStub = sinon.stub().resolves(new vscode.WorkspaceEdit());
        registerProductionCommands({
            configService: {} as any,
            refactoringService: { extractStep: extractStub } as any,
            symbolCache: {} as any,
            eventBus: {} as any
        });

        const featureUri = vscode.Uri.parse('file:///cancel-ws/features/extract_cmd.feature');
        const pyUri = vscode.Uri.parse('file:///cancel-ws/steps/extract_cmd.py');
        const srcMock = createMutableMockDoc(featureUri, 'Feature: E\n  Scenario: S\n    Given a\n    And b\n', 'feature', 1);
        const saveSpy = sinon.stub().resolves(true);
        (srcMock.doc as any).save = saveSpy;

        sinon.stub(vscode.window, 'activeTextEditor').value({
            document: srcMock.doc,
            selection: new vscode.Selection(2, 0, 3, 9)
        });
        const applySpy = sinon.stub(vscode.workspace, 'applyEdit').resolves(true);
        const warnSpy = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);

        // 1. Cancel during findFiles workspace search
        const cmdCts = new vscode.CancellationTokenSource();
        const inputStub = sinon.stub(vscode.window, 'showInputBox').resolves('combined step');
        const findStub = sinon.stub(vscode.workspace, 'findFiles').callsFake(async (_inc, _exc, _max, token) => {
            assert.strictEqual(token, cmdCts.token, 'extractStep command must forward token to workspace.findFiles');
            cmdCts.cancel();
            return [pyUri];
        });
        const pickStub = sinon.stub(vscode.window, 'showQuickPick').resolves({ label: 'extract_cmd.py', uri: pyUri } as any);

        await callbacks['gherkinPowerTools.refactor.extractStep'](cmdCts.token);
        assert.strictEqual(pickStub.callCount, 0, 'Must not prompt QuickPick after cancellation during findFiles');
        assert.strictEqual(extractStub.callCount, 0);
        assert.strictEqual(applySpy.callCount, 0);
        assert.strictEqual(saveSpy.callCount, 0);

        // 2. Source document changes during showInputBox -> aborts with warning and zero edits
        const activeCts = new vscode.CancellationTokenSource();
        inputStub.callsFake(async () => {
            srcMock.setVersion(2);
            return 'combined step';
        });
        findStub.resolves([pyUri]);

        await callbacks['gherkinPowerTools.refactor.extractStep'](activeCts.token);
        assert.ok(warnSpy.calledWithMatch(sinon.match(/source document changed/i)));
        assert.strictEqual(applySpy.callCount, 0);
        assert.strictEqual(saveSpy.callCount, 0);

        cmdCts.dispose();
        activeCts.dispose();
    });
});
