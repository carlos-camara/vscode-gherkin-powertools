import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    codePointColumnToUtf16,
    getUriBaseName,
    isAllowedRunSourceUri,
    isPythonResourceUri,
    probeNavigationTarget,
    resolveLineTokenRange,
    toZeroBasedUsageLine
} from '../../utils/sourceNavigation';
import { WorkspaceGraph } from '../../graph';
import { SymbolCache, StepDefinition } from '../../cache';
import { GherkinDefinitionProvider } from '../../definition';
import { GherkinReferenceProvider } from '../../references';
import { GherkinDocumentSymbolProvider } from '../../outline';
import { GherkinRenameProvider } from '../../renameProvider';
import { StepRefactoringService } from '../../refactoring';
import { ExecutionResultStore } from '../../executionInspector/store';
import { ExecutionInspectorController } from '../../executionInspector/webview/controller';
import {
    createDefaultCapabilities,
    normalizeCanonicalComparisonUri
} from '../../executionInspector/models';
import { handleHealthDashboardMessage } from '../../statistics';
import { ResourceIdentity } from '../../utils/resourceIdentity';
import { parseGherkin } from '../../parser';

function createFakeTextDocument(uri: vscode.Uri, text: string, languageId: string): vscode.TextDocument {
    const lines = text.split(/\r?\n/);
    return {
        uri,
        fileName: uri.fsPath,
        isUntitled: uri.scheme === 'untitled',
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
            if (range.start.line === range.end.line) {
                return (lines[range.start.line] ?? '').slice(range.start.character, range.end.character);
            }
            const out: string[] = [];
            for (let l = range.start.line; l <= range.end.line; l++) {
                const lineText = lines[l] ?? '';
                if (l === range.start.line) {
                    out.push(lineText.slice(range.start.character));
                } else if (l === range.end.line) {
                    out.push(lineText.slice(0, range.end.character));
                } else {
                    out.push(lineText);
                }
            }
            return out.join('\n');
        },
        lineAt: (lineOrPos: number | vscode.Position) => {
            const lineNum = typeof lineOrPos === 'number' ? lineOrPos : lineOrPos.line;
            const lineText = lines[lineNum] ?? '';
            const firstNonWs = lineText.search(/\S/);
            return {
                lineNumber: lineNum,
                text: lineText,
                range: new vscode.Range(lineNum, 0, lineNum, lineText.length),
                rangeIncludingLineBreak: new vscode.Range(lineNum, 0, lineNum, lineText.length),
                firstNonWhitespaceCharacterIndex: firstNonWs === -1 ? lineText.length : firstNonWs,
                isEmptyOrWhitespace: lineText.trim().length === 0
            };
        },
        offsetAt: () => 0,
        positionAt: () => new vscode.Position(0, 0),
        save: async () => true,
        validateRange: (r: vscode.Range) => r,
        validatePosition: (p: vscode.Position) => p,
        getWordRangeAtPosition: () => undefined
    } as unknown as vscode.TextDocument;
}

suite('Source Navigation Accuracy Test Suite', () => {
    test('Unicode code-point to UTF-16 conversion and line token range resolution', () => {
        // Astral-plane emoji '🚀' occupies 2 UTF-16 code units but 1 Unicode code point
        const tagLine = '@🚀 @café';
        // Code point 1='@', 2='🚀', 3=' ', 4='@' => UTF-16 index 4 (NOT 3)
        assert.strictEqual(codePointColumnToUtf16(tagLine, 4), 4);
        assert.strictEqual(tagLine.slice(codePointColumnToUtf16(tagLine, 4)), '@café');

        // Multiple emojis + CJK + accented characters
        const stepLine = '    Given 🚀✨ user 日本語 visits café';
        const range = resolveLineTokenRange(stepLine, 7, 'Given 🚀✨ user 日本語 visits café', 5);
        assert.strictEqual(range.start.line, 7);
        assert.strictEqual(range.end.line, 7);
        assert.strictEqual(
            stepLine.slice(range.start.character, range.end.character),
            'Given 🚀✨ user 日本語 visits café'
        );

        // Table cell with raw UTF-16 column hint
        const rowLine = '      | 🚀 | café |';
        const cellRange = resolveLineTokenRange(rowLine, 10, 'café', 14);
        assert.strictEqual(rowLine.slice(cellRange.start.character, cellRange.end.character), 'café');

        // Bounds safety for out-of-range or non-finite columns
        assert.strictEqual(codePointColumnToUtf16('abc', 0), 0);
        assert.strictEqual(codePointColumnToUtf16('abc', Number.NaN), 0);
        assert.strictEqual(codePointColumnToUtf16('abc', 999), 3);
    });

    test('Outline provider computes exact UTF-16 ranges with astral emojis, CJK, and accents', async () => {
        const featureText = [
            'Feature: 🚀 Checkout 日本語 café',
            '  Rule: 💳 Payment rules',
            '    Background: 🔧 Setup',
            '      Given 🚀 user 日本語 opens café',
            '    Scenario: 🎯 Buy espresso',
            '      When 🚀 user pays €5 at café',
            '      Then ✅ receipt shows 日本語'
        ].join('\n');

        const uri = vscode.Uri.parse('file:///unicode-outline/checkout.feature');
        const doc = createFakeTextDocument(uri, featureText, 'feature');
        const provider = new GherkinDocumentSymbolProvider();
        const symbols = await provider.provideDocumentSymbols(doc, new vscode.CancellationTokenSource().token);

        assert.strictEqual(symbols.length, 1);
        const featureSym = symbols[0];
        assert.ok(featureSym.name.includes('🚀 Checkout 日本語 café'));
        assert.strictEqual(featureSym.range.start.line, 0);
        assert.strictEqual(featureSym.selectionRange.start.character, 0);

        const ruleSym = featureSym.children.find(c => c.name.includes('💳 Payment rules'));
        assert.ok(ruleSym, 'Rule symbol must be present');
        assert.strictEqual(ruleSym!.range.start.line, 1);
        assert.strictEqual(ruleSym!.selectionRange.start.character, 2);

        const bgSym = ruleSym!.children.find(c => c.name.includes('🔧 Setup'));
        assert.ok(bgSym, 'Background symbol must be present');
        const bgStep = bgSym!.children[0];
        assert.strictEqual(
            doc.lineAt(bgStep.range.start.line).text.slice(bgStep.selectionRange.start.character, bgStep.selectionRange.end.character),
            'Given 🚀 user 日本語 opens café'
        );

        const scenarioSym = ruleSym!.children.find(c => c.name.includes('🎯 Buy espresso'));
        assert.ok(scenarioSym, 'Scenario symbol must be present');
        const whenStep = scenarioSym!.children[0];
        assert.strictEqual(
            doc.lineAt(whenStep.range.start.line).text.slice(whenStep.selectionRange.start.character, whenStep.selectionRange.end.character),
            'When 🚀 user pays €5 at café'
        );
    });

    test('Definition, References, and Rename providers resolve exact multiline decorator and UTF-16 usage ranges', async () => {
        const pyUri = vscode.Uri.parse('file:///nav-multiline/steps/nav_steps.py');
        const featureUri = vscode.Uri.parse('file:///nav-multiline/features/nav.feature');

        const pyText = [
            'from behave import given, when',
            '',
            '# Unrelated comment above decorator',
            '@given(',
            '    # Multiline comment inside decorator',
            '    "user 🚀 opens café page"',
            ')',
            'def step_open_cafe(context):',
            '    context.execute_steps("""',
            '        Given user 🚀 opens café page',
            '    """)',
            '',
            '@when("first stacked step")',
            '@when("second stacked step")',
            'def step_stacked(context):',
            '    pass'
        ].join('\n');

        const featureText = [
            'Feature: Multiline navigation',
            '  Scenario: Open café',
            '    Given user 🚀 opens café page'
        ].join('\n');

        const pyDoc = createFakeTextDocument(pyUri, pyText, 'python');
        const featureDoc = createFakeTextDocument(featureUri, featureText, 'feature');

        const symbolCache = new SymbolCache();
        const pyCanonical = ResourceIdentity.getCanonicalUriString(pyUri);
        const multilineDef: StepDefinition = {
            id: `${pyCanonical}:3`,
            evaluable: true,
            type: 'given',
            rawPattern: 'user 🚀 opens café page',
            matcherType: 'parse',
            regex: /^user 🚀 opens café page$/i,
            uri: pyUri,
            decoratorRange: new vscode.Range(3, 0, 6, 1),
            functionRange: new vscode.Range(7, 0, 10, 8),
            functionName: 'step_open_cafe'
        };
        const stackedDef1: StepDefinition = {
            id: `${pyCanonical}:12`,
            evaluable: true,
            type: 'when',
            rawPattern: 'first stacked step',
            matcherType: 'parse',
            regex: /^first stacked step$/i,
            uri: pyUri,
            decoratorRange: new vscode.Range(12, 0, 12, 27),
            functionRange: new vscode.Range(14, 0, 15, 8),
            functionName: 'step_stacked'
        };
        const stackedDef2: StepDefinition = {
            id: `${pyCanonical}:13`,
            evaluable: true,
            type: 'when',
            rawPattern: 'second stacked step',
            matcherType: 'parse',
            regex: /^second stacked step$/i,
            uri: pyUri,
            decoratorRange: new vscode.Range(13, 0, 13, 28),
            functionRange: new vscode.Range(14, 0, 15, 8),
            functionName: 'step_stacked'
        };

        const matchByText = (text: string): StepDefinition[] => {
            if (text === 'user 🚀 opens café page') {
                return [multilineDef];
            }
            if (text === 'first stacked step') {
                return [stackedDef1];
            }
            if (text === 'second stacked step') {
                return [stackedDef2];
            }
            return [];
        };
        (symbolCache as any).getAllStepDefinitions = async () => [multilineDef, stackedDef1, stackedDef2];
        (symbolCache as any).getStepDefinitions = async (text: string) => matchByText(text);
        (symbolCache as any).resolveStep = async (text: string) => {
            const matches = matchByText(text);
            return matches.length === 1
                ? { status: 'resolved', matches, unsupportedDefinitions: [], opaqueCustomTypeMatches: [] }
                : { status: 'undefined', matches: [], unsupportedDefinitions: [], opaqueCustomTypeMatches: [] };
        };

        const graph = new WorkspaceGraph(symbolCache);
        (graph as any).isInitialized = true;
        const featureCanonical = ResourceIdentity.getCanonicalUriString(featureUri);
        const parseResult = await parseGherkin(featureText);
        (graph as any).updateRequests.set(featureCanonical, 1);
        await (graph as any).executeTransaction(1, featureCanonical, async (tx: any) => {
            (graph as any).applyPythonFileToTx(tx, pyCanonical, [multilineDef, stackedDef1, stackedDef2], pyText);
            await (graph as any).applyFeatureFileToTx(tx, featureCanonical, featureText, parseResult);
            await (graph as any).resolveImpactedStepsTx(tx, true);
        });

        // 1. Go to Definition returns full multiline decorator range (lines 3..6), not a zero-width point
        const defProvider = new GherkinDefinitionProvider(symbolCache);
        const defs = await defProvider.provideDefinition(
            featureDoc,
            new vscode.Position(2, 10),
            new vscode.CancellationTokenSource().token
        );
        assert.ok(Array.isArray(defs) && defs.length === 1);
        const defLoc = defs[0] as vscode.Location;
        assert.strictEqual(defLoc.uri.toString(), pyUri.toString());
        assert.strictEqual(defLoc.range.start.line, 3);
        assert.strictEqual(defLoc.range.start.character, 0);
        assert.strictEqual(defLoc.range.end.line, 6);
        assert.strictEqual(defLoc.range.end.character, 1);

        // 2. Find References returns full multiline decorator declaration + exact UTF-16 ranges for both feature and Python execute_steps
        const refProvider = new GherkinReferenceProvider(graph, symbolCache);
        const refs = await refProvider.provideReferences(
            featureDoc,
            new vscode.Position(2, 12),
            { includeDeclaration: true },
            new vscode.CancellationTokenSource().token
        );
        assert.ok(refs && refs.length === 3, `Expected 3 references (declaration + feature + execute_steps), got ${refs?.length}`);

        const declRef = refs.find(r => r.uri.toString() === pyUri.toString() && r.range.start.line === 3);
        assert.ok(declRef, 'Declaration reference must cover full multiline decorator');
        assert.strictEqual(declRef!.range.end.line, 6);

        const featureRef = refs.find(r => r.uri.toString() === featureUri.toString());
        assert.ok(featureRef, 'Feature usage reference must exist');
        assert.strictEqual(featureRef!.range.start.line, 2);
        assert.strictEqual(
            featureDoc.lineAt(2).text.slice(featureRef!.range.start.character, featureRef!.range.end.character),
            'user 🚀 opens café page'
        );

        const pyExecRef = refs.find(r => r.uri.toString() === pyUri.toString() && r.range.start.line === 9);
        assert.ok(pyExecRef, 'Python execute_steps usage must resolve to exact 0-based line 9 (not off-by-1)');
        assert.strictEqual(
            pyDoc.lineAt(9).text.slice(pyExecRef!.range.start.character, pyExecRef!.range.end.character),
            'user 🚀 opens café page'
        );

        // 3. RenameProvider.prepareRename returns the exact inner pattern range inside a multiline decorator
        //    and rejects cursor positions outside the static pattern literal (comment, @given, ), def line)
        const refactoring = new StepRefactoringService(graph, symbolCache);
        const renameProvider = new GherkinRenameProvider(refactoring, graph);
        const token = new vscode.CancellationTokenSource().token;

        const prepared = await renameProvider.prepareRename(pyDoc, new vscode.Position(5, 8), token) as { range: vscode.Range; placeholder: string };
        assert.ok(prepared, 'prepareRename must succeed inside the pattern string literal');
        assert.strictEqual(prepared.placeholder, 'user 🚀 opens café page');
        assert.strictEqual(prepared.range.start.line, 5);
        assert.strictEqual(prepared.range.start.character, 5);
        assert.strictEqual(prepared.range.end.line, 5);
        assert.strictEqual(prepared.range.end.character, 28);
        assert.strictEqual(
            pyDoc.lineAt(5).text.slice(prepared.range.start.character, prepared.range.end.character),
            'user 🚀 opens café page'
        );

        for (const outsidePos of [
            new vscode.Position(2, 5), // # Unrelated comment above decorator
            new vscode.Position(3, 2), // @given(
            new vscode.Position(4, 6), // # Multiline comment inside decorator
            new vscode.Position(6, 0), // )
            new vscode.Position(7, 4)  // def step_open_cafe(context):
        ]) {
            await assert.rejects(
                () => renameProvider.prepareRename(pyDoc, outsidePos, token),
                /cannot rename/i,
                `Cursor outside valid pattern at line ${outsidePos.line}:${outsidePos.character} must be rejected`
            );
        }

        // 4. Stacked single-line decorators: refactoring targets exact pattern literal under cursor (line 13 => second stacked step)
        const origOpenDoc = vscode.workspace.openTextDocument;
        try {
            (vscode.workspace as any).openTextDocument = async (u: vscode.Uri) => {
                if (u.toString() === pyUri.toString()) {
                    return pyDoc;
                }
                return featureDoc;
            };
            const edit = await refactoring.renameStep(pyDoc, new vscode.Position(13, 10), 'updated second step');
            assert.ok(edit, 'WorkspaceEdit must be created for stacked decorator');
            const pyEdits = edit!.get(pyUri);
            assert.strictEqual(pyEdits.length, 1);
            assert.strictEqual(pyEdits[0].range.start.line, 13, 'Must edit decorator on line 13, not line 12');
            assert.strictEqual(pyEdits[0].range.start.character, 7, 'Must start right after opening quote');
            assert.strictEqual(pyEdits[0].range.end.character, 26, 'Must end right before closing quote');
            assert.strictEqual(pyEdits[0].newText, 'updated second step');
        } finally {
            (vscode.workspace as any).openTextDocument = origOpenDoc;
        }
    });

    test('Usage line conversion distinguishes 1-based .feature lines from 0-based .py execute_steps lines', () => {
        assert.strictEqual(isPythonResourceUri('vscode-remote://ssh-remote+host/srv/steps/auth.py'), true);
        assert.strictEqual(isPythonResourceUri('vscode-remote://ssh-remote+host/srv/features/auth.feature'), false);
        assert.strictEqual(toZeroBasedUsageLine({ uri: 'file:///ws/a.feature', line: 12 }), 11);
        assert.strictEqual(toZeroBasedUsageLine({ uri: 'file:///ws/steps/a.py', line: 12 }), 12);
        assert.strictEqual(toZeroBasedUsageLine({ uri: 'vscode-remote://ssh-remote+box/app/steps/a.py', line: 0 }), 0);
    });

    test('Remote URIs preserve scheme/authority identity, safe basenames, and staleness/missing detection', async () => {
        const remoteA = vscode.Uri.parse('vscode-remote://ssh-remote+host-a/srv/app/features/login%20flow.feature');
        const remoteB = vscode.Uri.parse('vscode-remote://ssh-remote+host-b/srv/app/features/login%20flow.feature');
        const vfsUri = vscode.Uri.parse('vscode-vfs://github/org/repo/features/checkout.feature');

        assert.strictEqual(getUriBaseName(remoteA), 'login flow.feature');
        assert.strictEqual(getUriBaseName(vfsUri), 'checkout.feature');
        assert.notStrictEqual(
            ResourceIdentity.getCanonicalUriString(remoteA),
            ResourceIdentity.getCanonicalUriString(remoteB),
            'Distinct remote authorities with identical paths must never collide'
        );

        const origContent = 'Feature: Remote\n  Scenario: S\n    Given remote step\n';
        const origHash = crypto.createHash('sha256').update(Buffer.from(origContent, 'utf8')).digest('hex');

        // Mock vscode.workspace.fs for remote URI probing
        const origFs = vscode.workspace.fs;
        let remoteState: 'same' | 'edited' | 'missing' | 'unreadable' = 'same';
        const fakeFs = {
            ...origFs,
            readFile: async (u: vscode.Uri) => {
                if (u.toString() === remoteA.toString()) {
                    if (remoteState === 'same') {
                        return Buffer.from(origContent, 'utf8');
                    }
                    if (remoteState === 'edited') {
                        return Buffer.from(origContent + '    And edited line\n', 'utf8');
                    }
                    if (remoteState === 'missing') {
                        throw vscode.FileSystemError.FileNotFound(u);
                    }
                    throw vscode.FileSystemError.NoPermissions(u);
                }
                throw vscode.FileSystemError.FileNotFound(u);
            },
            stat: async (u: vscode.Uri) => {
                if (u.toString() === remoteA.toString() && (remoteState === 'same' || remoteState === 'edited')) {
                    return { type: vscode.FileType.File, ctime: 0, mtime: 0, size: origContent.length };
                }
                if (remoteState === 'unreadable') {
                    throw vscode.FileSystemError.NoPermissions(u);
                }
                throw vscode.FileSystemError.FileNotFound(u);
            }
        };

        const fsPropDesc = Object.getOwnPropertyDescriptor(vscode.workspace, 'fs');
        let canPatchFs = true;
        try {
            Object.defineProperty(vscode.workspace, 'fs', { value: fakeFs, configurable: true });
        } catch {
            canPatchFs = false;
        }

        if (canPatchFs) {
            try {
                // 1. Unchanged remote file
                remoteState = 'same';
                const pSame = await probeNavigationTarget(remoteA, { contentHash: origHash });
                assert.deepStrictEqual(pSame, { exists: true, isStale: false });

                // 2. Modified remote file detected as stale against historical SHA-256
                remoteState = 'edited';
                const pEdited = await probeNavigationTarget(remoteA, { contentHash: origHash });
                assert.deepStrictEqual(pEdited, { exists: true, isStale: true });

                // 3. Renamed/deleted remote file detected as missing
                remoteState = 'missing';
                const pMissing = await probeNavigationTarget(remoteA, { contentHash: origHash });
                assert.deepStrictEqual(pMissing, { exists: false, isStale: false, errorKind: 'missing' });

                // 4. Permission error detected as unreadable
                remoteState = 'unreadable';
                const pUnreadable = await probeNavigationTarget(remoteA, { contentHash: origHash });
                assert.deepStrictEqual(pUnreadable, { exists: false, isStale: false, errorKind: 'unreadable' });
            } finally {
                if (fsPropDesc) {
                    Object.defineProperty(vscode.workspace, 'fs', fsPropDesc);
                } else {
                    Object.defineProperty(vscode.workspace, 'fs', { value: origFs, configurable: true });
                }
            }
        }
    });

    test('Execution Inspector blocks unrelated files, validates remote staleness, and reports renamed/deleted files without opening lookalikes', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'src-nav-'));
        const runDir = path.join(tmpRoot, 'project-a', 'features');
        const otherDir = path.join(tmpRoot, 'unrelated-project', 'features');
        fs.mkdirSync(runDir, { recursive: true });
        fs.mkdirSync(otherDir, { recursive: true });

        const originalFeaturePath = path.join(runDir, 'auth.feature');
        const renamedFeaturePath = path.join(runDir, 'auth_renamed.feature');
        const unrelatedSameBasenamePath = path.join(otherDir, 'auth.feature');

        const featureContent = 'Feature: Auth\n  Scenario: Login\n    Given user logs in\n';
        fs.writeFileSync(originalFeaturePath, featureContent, 'utf8');
        fs.writeFileSync(unrelatedSameBasenamePath, 'Feature: Unrelated\n  Scenario: Other\n    Given unrelated\n', 'utf8');

        const originalUri = vscode.Uri.file(originalFeaturePath);
        const unrelatedUri = vscode.Uri.file(unrelatedSameBasenamePath);
        const origHash = crypto.createHash('sha256').update(Buffer.from(featureContent, 'utf8')).digest('hex');

        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const cache = new SymbolCache();
        const runner = {
            rerunTarget: async () => ({ executed: false }),
            debugTarget: async () => ({ executed: false }),
            cancelRun: async () => false
        };

        const runId = 'src-nav-run-1';
        store.applyEvent({
            type: 'run_started',
            runId,
            name: 'Auth Run',
            framework: 'behave',
            mode: 'run',
            workspaceId: vscode.Uri.file(path.join(tmpRoot, 'project-a')).toString(),
            capabilities: createDefaultCapabilities({ sourceNavigation: true }),
            totalSelected: 1,
            timestamp: 1000,
            sourceSnapshots: {
                [normalizeCanonicalComparisonUri(originalUri.toString())]: {
                    uri: originalUri.toString(),
                    canonicalUri: normalizeCanonicalComparisonUri(originalUri.toString()),
                    contentHash: origHash,
                    capturedAt: 1000
                }
            }
        });
        store.applyEvent({
            type: 'scenario_started',
            runId,
            scenarioId: 'sc-1',
            scenarioName: 'Login',
            featureName: 'Auth',
            featureUri: originalUri.toString(),
            line: 2,
            timestamp: 1005
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId,
            scenarioId: 'sc-1',
            status: 'passed',
            endTime: 1010
        });
        store.applyEvent({
            type: 'run_finished',
            runId,
            status: 'passed',
            timestamp: 1020
        });

        const controller = new ExecutionInspectorController(store, cache, runner);
        const warns: string[] = [];
        const openedUris: string[] = [];

        const origWarn = vscode.window.showWarningMessage;
        const origOpenDoc = vscode.workspace.openTextDocument;
        const origShowDoc = vscode.window.showTextDocument;

        try {
            (vscode.window as any).showWarningMessage = (msg: string) => {
                warns.push(msg);
                return Promise.resolve(undefined);
            };
            (vscode.workspace as any).openTextDocument = async (u: vscode.Uri) => {
                openedUris.push(u.toString());
                return createFakeTextDocument(u, featureContent, 'feature');
            };
            (vscode.window as any).showTextDocument = async (doc: vscode.TextDocument) => ({
                document: doc,
                selection: undefined,
                revealRange: () => undefined
            });

            // 1. Unrelated file outside workspace & run (even with the same basename 'auth.feature') is rejected cleanly
            assert.strictEqual(
                isAllowedRunSourceUri(unrelatedUri, store.getSelectedRun(), []),
                false,
                'Unrelated file outside workspace and run must be rejected'
            );
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'openSource',
                uri: unrelatedUri.toString(),
                line: 2
            });
            assert.strictEqual(openedUris.length, 0, 'Unrelated file must never be opened');
            assert.ok(
                warns.some(w => w.includes('outside the current workspace or selected execution run')),
                'Must warn user when blocking unrelated file navigation'
            );

            // 2. Normal recorded file opens successfully
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'openSource',
                uri: originalUri.toString(),
                line: 2
            });
            assert.strictEqual(openedUris.length, 1);
            assert.strictEqual(openedUris[0], originalUri.toString());

            // 3. Rename original file -> navigation reports missing reference and does NOT fall back to unrelated auth.feature
            fs.renameSync(originalFeaturePath, renamedFeaturePath);
            warns.length = 0;
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'openSource',
                uri: originalUri.toString(),
                line: 2
            });
            assert.strictEqual(openedUris.length, 1, 'Renamed file must not open an unrelated lookalike');
            assert.ok(warns.some(w => w.includes('no longer exists on disk')), 'Must report stale/renamed file');
            assert.strictEqual(store.getSelectedRun()?.id, runId, 'Store selection must remain consistent after failed navigation');
        } finally {
            (vscode.window as any).showWarningMessage = origWarn;
            (vscode.workspace as any).openTextDocument = origOpenDoc;
            (vscode.window as any).showTextDocument = origShowDoc;
            controller.dispose();
            store.dispose();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('Project Health Dashboard openFile rejects missing/renamed target cleanly without side effects', async () => {
        const warns: string[] = [];
        let openCalls = 0;
        const origWarn = vscode.window.showWarningMessage;
        try {
            (vscode.window as any).showWarningMessage = (msg: string) => {
                warns.push(msg);
                return Promise.resolve(undefined);
            };

            const handled = await handleHealthDashboardMessage(
                {
                    protocolVersion: 1,
                    command: 'openFile',
                    uri: 'vscode-remote://ssh-remote+prod/srv/features/deleted.feature',
                    line: 4
                },
                {
                    metrics: {} as any,
                    symbolCache: new SymbolCache(),
                    isPanelActive: () => true,
                    probeTarget: async () => ({ exists: false, isStale: false, errorKind: 'missing' }),
                    openFile: async () => {
                        openCalls++;
                    }
                }
            );

            assert.strictEqual(handled, false, 'Missing remote target must not succeed');
            assert.strictEqual(openCalls, 0, 'Must not invoke openFile when target is missing');
            assert.ok(warns.some(w => w.includes('deleted.feature')), 'Warning must display scheme-safe remote basename');
        } finally {
            (vscode.window as any).showWarningMessage = origWarn;
        }
    });

    test('ExecutionInspectorController scopes Behave step definition lookup to the scenario featureUri', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const cache = new SymbolCache();
        const capturedScopeUris: Array<vscode.Uri | undefined> = [];
        (cache as any).getStepDefinitions = async (
            _text: string,
            _semanticType?: string,
            scopeUri?: vscode.Uri
        ) => {
            capturedScopeUris.push(scopeUri);
            return [];
        };
        const controller = new ExecutionInspectorController(store, cache, {
            rerunTarget: async () => ({ executed: false }),
            debugTarget: async () => ({ executed: false })
        });
        try {
            const featureUri = vscode.Uri.file(path.join(os.tmpdir(), 'root-a', 'features', 'login.feature')).toString();
            await (controller as any).resolveStepImplementation(
                { keyword: 'Given ', text: 'a shared step', status: 'passed' },
                { id: 'sc-1', name: 'Login', featureUri },
                true,
                'behave'
            );
            assert.strictEqual(capturedScopeUris.length, 1);
            assert.strictEqual(
                capturedScopeUris[0]?.toString(),
                vscode.Uri.parse(featureUri).toString(),
                'Step definition resolution must pass scenario.featureUri as scopeUri for multi-root isolation'
            );
        } finally {
            controller.dispose();
            store.dispose();
        }
    });
});
