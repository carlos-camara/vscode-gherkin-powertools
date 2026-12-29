import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    areInSameWorkspaceRoot,
    createWorkspaceScopePredicate,
    isInWorkspaceScope,
    resolveWorkspaceRootForUri
} from '../../utils/workspaceScope';
import { FeatureCache, SymbolCache } from '../../cache';
import { EnvironmentIndexService } from '../../environmentIndex';
import { WorkspaceGraph } from '../../graph';
import { GherkinDefinitionProvider } from '../../definition';
import { GherkinReferenceProvider } from '../../references';
import { ConfigurationService } from '../../configuration';
import { resolveVsCodeProjectConfig } from '../../projectConfigResolution';
import {
    activeExecutions,
    cancelExecutionsUnderRoot,
    clearAllExecutionReservations,
    clearWorkspaceSessionArgs,
    getSessionExecutionArgs,
    resolveBehaveExecutionDetails,
    setSessionExecutionArgs,
    tryReserveExecution
} from '../../execution';
import { MetricsHistory } from '../../history';
import { ExecutionResultStore } from '../../executionInspector/store';
import { createDefaultCapabilities } from '../../executionInspector/models';
import { ExecutionAdapter, ExecutionAdapterRegistry } from '../../executionInspector/adapter';
import { GherkinTestController } from '../../testController';
import { parseGherkin } from '../../parser';
import { ResourceIdentity } from '../../utils/resourceIdentity';

function createFakeDoc(uri: vscode.Uri, text: string, languageId: string): vscode.TextDocument {
    const lines = text.split(/\r?\n/);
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
            if (!range) { return text; }
            return (lines[range.start.line] ?? '').slice(range.start.character, range.end.character);
        },
        lineAt: (lineOrPos: number | vscode.Position) => {
            const idx = typeof lineOrPos === 'number' ? lineOrPos : lineOrPos.line;
            const t = lines[idx] ?? '';
            return {
                lineNumber: idx,
                text: t,
                range: new vscode.Range(idx, 0, idx, t.length),
                rangeIncludingLineBreak: new vscode.Range(idx, 0, idx, t.length),
                firstNonWhitespaceCharacterIndex: Math.max(0, t.search(/\S/)),
                isEmptyOrWhitespace: t.trim().length === 0
            };
        },
        getWordRangeAtPosition: (pos: vscode.Position, regex?: RegExp) => {
            const t = lines[pos.line] ?? '';
            const r = regex ? new RegExp(regex.source, 'g') : /\S+/g;
            let m: RegExpExecArray | null;
            while ((m = r.exec(t)) !== null) {
                if (pos.character >= m.index && pos.character <= m.index + m[0].length) {
                    return new vscode.Range(pos.line, m.index, pos.line, m.index + m[0].length);
                }
            }
            return undefined;
        }
    } as unknown as vscode.TextDocument;
}

function createNoopDiagnostics(): vscode.DiagnosticCollection {
    return {
        name: 'multiroot-test',
        set: () => undefined,
        delete: () => undefined,
        clear: () => undefined,
        forEach: () => undefined,
        get: () => [],
        has: () => false,
        dispose: () => undefined
    } as unknown as vscode.DiagnosticCollection;
}

suite('Multi-Root Workspace Isolation Test Suite', () => {
    teardown(() => {
        clearAllExecutionReservations();
    });

    test('Cross-root navigation policy isolates distinct and nested roots while preserving standalone files', () => {
        const rootOuter = vscode.Uri.parse('file:///monorepo');
        const rootNested = vscode.Uri.parse('file:///monorepo/services/billing');
        const rootOther = vscode.Uri.parse('file:///other-project');
        const folders: vscode.WorkspaceFolder[] = [
            { uri: rootOuter, name: 'monorepo', index: 0 },
            { uri: rootNested, name: 'billing', index: 1 },
            { uri: rootOther, name: 'other', index: 2 }
        ];

        const outerFile = vscode.Uri.parse('file:///monorepo/features/login.feature');
        const nestedFile = vscode.Uri.parse('file:///monorepo/services/billing/features/login.feature');
        const otherFile = vscode.Uri.parse('file:///other-project/features/login.feature');
        const standaloneFile = vscode.Uri.parse('file:///tmp/scratch.feature');

        assert.strictEqual(resolveWorkspaceRootForUri(outerFile, folders)?.toString(), rootOuter.toString());
        assert.strictEqual(resolveWorkspaceRootForUri(nestedFile, folders)?.toString(), rootNested.toString());
        assert.strictEqual(resolveWorkspaceRootForUri(otherFile, folders)?.toString(), rootOther.toString());

        assert.strictEqual(isInWorkspaceScope(nestedFile, outerFile, folders), false, 'Nested root must not leak into outer root');
        assert.strictEqual(isInWorkspaceScope(otherFile, outerFile, folders), false, 'Other root must not leak into outer root');
        assert.strictEqual(isInWorkspaceScope(outerFile, outerFile, folders), true);
        assert.strictEqual(areInSameWorkspaceRoot(outerFile, otherFile, folders), false);
        assert.strictEqual(isInWorkspaceScope(otherFile, standaloneFile, folders), true, 'Standalone file outside workspace stays unscoped');

        const outerPred = createWorkspaceScopePredicate(outerFile, folders);
        assert.ok(outerPred, 'Multi-root scope predicate should be created for workspace file');
        assert.strictEqual(outerPred!(outerFile), true);
        assert.strictEqual(outerPred!(nestedFile), false, 'Precomputed predicate must exclude nested root');
        assert.strictEqual(outerPred!(otherFile), false, 'Precomputed predicate must exclude sibling root');

        assert.strictEqual(
            createWorkspaceScopePredicate(outerFile, [folders[0]]),
            undefined,
            'Single-root workspaces should take the zero-overhead fast path'
        );
        assert.strictEqual(
            createWorkspaceScopePredicate(standaloneFile, folders),
            undefined,
            'Standalone files outside workspace folders should remain unscoped'
        );
    });

    test('Same filenames across two roots: index, tags, environment hooks, Go to Definition, References, and Graph stay strictly isolated', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multiroot-samefiles-'));
        const rootADir = path.join(tmpRoot, 'project-a');
        const rootBDir = path.join(tmpRoot, 'project-b');
        fs.mkdirSync(path.join(rootADir, 'features', 'steps'), { recursive: true });
        fs.mkdirSync(path.join(rootBDir, 'features', 'steps'), { recursive: true });

        const featureTextA = '@smoke @fixture.browser\nFeature: Auth A\n  Scenario: Login A\n    Given user logs in\n';
        const featureTextB = '@smoke @fixture.browser\nFeature: Auth B\n  Scenario: Login B\n    Given user logs in\n  Scenario: Extra B\n    Given user logs in\n';
        const stepText = 'from behave import given\n\n@given("user logs in")\ndef step_login(context):\n    pass\n';
        const envText = 'from behave import fixture\n\n@fixture\ndef browser(context):\n    yield\n';

        const featA = vscode.Uri.file(path.join(rootADir, 'features', 'login.feature'));
        const featB = vscode.Uri.file(path.join(rootBDir, 'features', 'login.feature'));
        const stepA = vscode.Uri.file(path.join(rootADir, 'features', 'steps', 'auth_steps.py'));
        const stepB = vscode.Uri.file(path.join(rootBDir, 'features', 'steps', 'auth_steps.py'));
        const envA = vscode.Uri.file(path.join(rootADir, 'features', 'environment.py'));
        const envB = vscode.Uri.file(path.join(rootBDir, 'features', 'environment.py'));

        fs.writeFileSync(featA.fsPath, featureTextA, 'utf8');
        fs.writeFileSync(featB.fsPath, featureTextB, 'utf8');
        fs.writeFileSync(stepA.fsPath, stepText, 'utf8');
        fs.writeFileSync(stepB.fsPath, stepText, 'utf8');
        fs.writeFileSync(envA.fsPath, envText, 'utf8');
        fs.writeFileSync(envB.fsPath, envText, 'utf8');

        const folderA: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootADir), name: 'project-a', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootBDir), name: 'project-b', index: 1 };

        const origFolders = vscode.workspace.workspaceFolders;
        const origGetFolder = vscode.workspace.getWorkspaceFolder;

        const symbolCache = new SymbolCache();
        const featureCache = new FeatureCache();
        const envIndex = new EnvironmentIndexService();
        const graph = new WorkspaceGraph(symbolCache);

        try {
            Object.defineProperty(vscode.workspace, 'workspaceFolders', {
                value: [folderA, folderB],
                configurable: true
            });
            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) => {
                if (ResourceIdentity.isUriUnderRoot(u, folderA.uri)) { return folderA; }
                if (ResourceIdentity.isUriUnderRoot(u, folderB.uri)) { return folderB; }
                return undefined;
            };

            (symbolCache as any).isInitialized = true;
            await symbolCache.updateFile(stepA);
            await symbolCache.updateFile(stepB);

            (featureCache as any).isInitialized = true;
            await featureCache.updateFile(featA);
            await featureCache.updateFile(featB);

            (envIndex as any).initialized = true;
            envIndex.updateFromText(envA, envText);
            envIndex.updateFromText(envB, envText);

            // 1. SymbolCache resolves strictly within each root (NO false 'ambiguous' across roots!)
            const resA = await symbolCache.resolveStep('user logs in', 'given', featA);
            const resB = await symbolCache.resolveStep('user logs in', 'given', featB);
            assert.strictEqual(resA.status, 'resolved', 'Root A step must resolve uniquely without cross-root ambiguity');
            assert.strictEqual(resB.status, 'resolved', 'Root B step must resolve uniquely without cross-root ambiguity');
            assert.strictEqual(ResourceIdentity.areEqual(resA.matches[0].uri, stepA), true);
            assert.strictEqual(ResourceIdentity.areEqual(resB.matches[0].uri, stepB), true);

            // 2. EnvironmentIndexService & FeatureCache isolate hooks and tag counts per root
            const envSymsA = await envIndex.getSymbolsForTag('@fixture.browser', featA);
            const envSymsB = await envIndex.getSymbolsForTag('@fixture.browser', featB);
            assert.strictEqual(envSymsA.length, 1);
            assert.strictEqual(ResourceIdentity.areEqual(envSymsA[0].uri, envA), true);
            assert.strictEqual(envSymsB.length, 1);
            assert.strictEqual(ResourceIdentity.areEqual(envSymsB[0].uri, envB), true);

            assert.strictEqual(await featureCache.getTagBlastRadius('@smoke', featA), 1);
            assert.strictEqual(await featureCache.getTagBlastRadius('@smoke', featB), 2);

            // 3. WorkspaceGraph links steps strictly within their own root
            (graph as any).isInitialized = true;
            const canonFeatA = ResourceIdentity.getCanonicalUriString(featA);
            const canonFeatB = ResourceIdentity.getCanonicalUriString(featB);
            const canonStepA = ResourceIdentity.getCanonicalUriString(stepA);
            const canonStepB = ResourceIdentity.getCanonicalUriString(stepB);
            const allDefsA = await symbolCache.getAllStepDefinitions(undefined, featA);
            const allDefsB = await symbolCache.getAllStepDefinitions(undefined, featB);

            (graph as any).updateRequests.set(canonFeatA, 1);
            await (graph as any).executeTransaction(1, canonFeatA, async (tx: any) => {
                (graph as any).applyPythonFileToTx(tx, canonStepA, allDefsA, stepText);
                (graph as any).applyPythonFileToTx(tx, canonStepB, allDefsB, stepText);
                await (graph as any).applyFeatureFileToTx(tx, canonFeatA, featureTextA, await parseGherkin(featureTextA));
                await (graph as any).applyFeatureFileToTx(tx, canonFeatB, featureTextB, await parseGherkin(featureTextB));
                await (graph as any).resolveImpactedStepsTx(tx, true);
            });

            // 4. Go to Definition & Find References never leak across roots
            const docA = createFakeDoc(featA, featureTextA, 'feature');
            const docB = createFakeDoc(featB, featureTextB, 'feature');
            const defProvider = new GherkinDefinitionProvider(symbolCache, envIndex);
            const refProvider = new GherkinReferenceProvider(graph, symbolCache);
            const tok = new vscode.CancellationTokenSource().token;

            const defsA = await defProvider.provideDefinition(docA, new vscode.Position(3, 10), tok) as vscode.Location[];
            assert.strictEqual(defsA.length, 1);
            assert.strictEqual(ResourceIdentity.areEqual(defsA[0].uri, stepA), true);

            const tagDefsA = await defProvider.provideDefinition(docA, new vscode.Position(0, 12), tok) as vscode.Location[];
            assert.strictEqual(tagDefsA.length, 1);
            assert.strictEqual(ResourceIdentity.areEqual(tagDefsA[0].uri, envA), true);

            const refsA = await refProvider.provideReferences(docA, new vscode.Position(3, 10), { includeDeclaration: true }, tok);
            assert.ok(refsA && refsA.length === 2, `Root A should only see its own declaration + 1 usage, got ${refsA?.length}`);
            assert.ok(refsA!.every(r => ResourceIdentity.isUriUnderRoot(r.uri, folderA.uri)), 'No Root B reference may leak into Root A');

            const refsB = await refProvider.provideReferences(docB, new vscode.Position(3, 10), { includeDeclaration: true }, tok);
            assert.ok(refsB && refsB.length === 3, `Root B should see its own declaration + 2 usages, got ${refsB?.length}`);
            assert.ok(refsB!.every(r => ResourceIdentity.isUriUnderRoot(r.uri, folderB.uri)), 'No Root A reference may leak into Root B');
        } finally {
            Object.defineProperty(vscode.workspace, 'workspaceFolders', { value: origFolders, configurable: true });
            (vscode.workspace as any).getWorkspaceFolder = origGetFolder;
            symbolCache.dispose();
            featureCache.dispose();
            envIndex.dispose();
            graph.dispose();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('Different interpreters, configurations, session arguments, and history remain isolated per project root', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multiroot-interp-'));
        const rootADir = path.join(tmpRoot, 'proj-a');
        const rootBDir = path.join(tmpRoot, 'proj-b');
        fs.mkdirSync(path.join(rootADir, 'features'), { recursive: true });
        fs.mkdirSync(path.join(rootBDir, 'features'), { recursive: true });
        fs.mkdirSync(path.join(rootADir, '.git'), { recursive: true });
        fs.mkdirSync(path.join(rootBDir, '.git'), { recursive: true });
        fs.writeFileSync(path.join(rootADir, '.git', 'HEAD'), 'ref: refs/heads/branch-a\n', 'utf8');
        fs.writeFileSync(path.join(rootBDir, '.git', 'HEAD'), 'ref: refs/heads/branch-b\n', 'utf8');

        const pyA = path.join(rootADir, process.platform === 'win32' ? 'python-a.exe' : 'python-a');
        const pyB = path.join(rootBDir, process.platform === 'win32' ? 'python-b.exe' : 'python-b');
        fs.writeFileSync(pyA, '', 'utf8');
        fs.writeFileSync(pyB, '', 'utf8');

        fs.writeFileSync(path.join(rootADir, '.gherkin-powertoolsrc.json'), JSON.stringify({
            indentation: { steps: 2 },
            behave: { execution: { executable: pyA, arguments: ['-m', 'behave'] } }
        }), 'utf8');
        fs.writeFileSync(path.join(rootBDir, '.gherkin-powertoolsrc.json'), JSON.stringify({
            indentation: { steps: 6 },
            behave: { execution: { executable: pyB, arguments: ['-m', 'behave'] } }
        }), 'utf8');

        const folderA: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootADir), name: 'proj-a', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootBDir), name: 'proj-b', index: 1 };
        const featA = vscode.Uri.file(path.join(rootADir, 'features', 'login.feature'));
        const featB = vscode.Uri.file(path.join(rootBDir, 'features', 'login.feature'));

        const origFolders = vscode.workspace.workspaceFolders;
        const origGetFolder = vscode.workspace.getWorkspaceFolder;
        const origGetConfig = vscode.workspace.getConfiguration;

        try {
            Object.defineProperty(vscode.workspace, 'workspaceFolders', { value: [folderA, folderB], configurable: true });
            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
                ResourceIdentity.isUriUnderRoot(u, folderA.uri) ? folderA : (ResourceIdentity.isUriUnderRoot(u, folderB.uri) ? folderB : undefined);
            (vscode.workspace as any).getConfiguration = () => ({
                get: (_k: string, def?: unknown) => def,
                inspect: () => undefined
            });

            const configService = new ConfigurationService(createNoopDiagnostics(), {
                load: async (wf) => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
            });
            await configService.initialize();

            assert.strictEqual(configService.getConfiguration(featA).indentation.steps, 2);
            assert.strictEqual(configService.getConfiguration(featB).indentation.steps, 6);

            const execA = await resolveBehaveExecutionDetails(featA, undefined, configService);
            const execB = await resolveBehaveExecutionDetails(featB, undefined, configService);
            assert.ok(execA && execB);
            assert.strictEqual(execA!.executable, pyA, 'Root A must resolve its own interpreter');
            assert.strictEqual(execB!.executable, pyB, 'Root B must resolve its own interpreter');

            // Session arguments isolated per root
            setSessionExecutionArgs(featA, '--tags=@only-a', 'behave', folderA);
            setSessionExecutionArgs(featB, '--tags=@only-b', 'behave', folderB);
            assert.deepStrictEqual(getSessionExecutionArgs(featA, 'behave', folderA), ['--tags=@only-a']);
            assert.deepStrictEqual(getSessionExecutionArgs(featB, 'behave', folderB), ['--tags=@only-b']);

            // MetricsHistory scoped by project root + independent Git branch
            const stateStore = new Map<string, unknown>();
            const mockContext = {
                workspaceState: {
                    get: (k: string) => stateStore.get(k),
                    update: (k: string, v: unknown) => {
                        if (v === undefined) { stateStore.delete(k); } else { stateStore.set(k, v); }
                        return Promise.resolve();
                    }
                }
            } as unknown as vscode.ExtensionContext;

            const history = new MetricsHistory(mockContext);
            history.addSnapshot({ scores: { health: 90, maintainability: 85, complexity: 10 }, undefinedSteps: [] } as any, folderA.uri);
            history.addSnapshot({ scores: { health: 60, maintainability: 55, complexity: 40 }, undefinedSteps: [] } as any, folderB.uri);

            assert.strictEqual(history.getSnapshots(undefined, folderA.uri)[0].health, 90);
            assert.strictEqual(history.getSnapshots(undefined, folderB.uri)[0].health, 60);
            assert.ok(history.getHistoryStorage(folderA.uri).branches['branch-a']);
            assert.ok(history.getHistoryStorage(folderB.uri).branches['branch-b']);

            // Removing Root A purges Root A's args & history while leaving Root B completely intact
            clearWorkspaceSessionArgs(folderA.uri);
            history.removeWorkspaceFolder(folderA.uri);
            assert.strictEqual(getSessionExecutionArgs(featA, 'behave', folderA), undefined);
            assert.deepStrictEqual(getSessionExecutionArgs(featB, 'behave', folderB), ['--tags=@only-b']);
            assert.strictEqual(history.getSnapshots(undefined, folderA.uri).length, 0);
            assert.strictEqual(history.getSnapshots(undefined, folderB.uri).length, 1);
        } finally {
            clearWorkspaceSessionArgs(folderA.uri);
            clearWorkspaceSessionArgs(folderB.uri);
            Object.defineProperty(vscode.workspace, 'workspaceFolders', { value: origFolders, configurable: true });
            (vscode.workspace as any).getWorkspaceFolder = origGetFolder;
            (vscode.workspace as any).getConfiguration = origGetConfig;
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('Remove root during active execution cancels only removed root runs and preserves sibling root runs cleanly', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'multiroot-removerun-'));
        const rootADir = path.join(tmpRoot, 'run-root-a');
        const rootBDir = path.join(tmpRoot, 'run-root-b');
        fs.mkdirSync(path.join(rootADir, 'features'), { recursive: true });
        fs.mkdirSync(path.join(rootBDir, 'features'), { recursive: true });

        const featA = vscode.Uri.file(path.join(rootADir, 'features', 'login.feature'));
        const featB = vscode.Uri.file(path.join(rootBDir, 'features', 'login.feature'));
        fs.writeFileSync(featA.fsPath, 'Feature: A\n  Scenario: S1\n    Given a\n', 'utf8');
        fs.writeFileSync(featB.fsPath, 'Feature: B\n  Scenario: S1\n    Given b\n', 'utf8');

        const folderA: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootADir), name: 'run-root-a', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootBDir), name: 'run-root-b', index: 1 };

        // 1. Execution reservation / process layer: cancelExecutionsUnderRoot terminates ONLY Root A
        let killedA = 0;
        let killedB = 0;
        const resA = tryReserveExecution(featA, undefined, 'testrun', folderA);
        const resB = tryReserveExecution(featB, undefined, 'testrun', folderB);
        assert.ok(resA && resB);
        resA!.bind({ pid: undefined, kill: () => { killedA++; return true; } } as any);
        resB!.bind({ pid: undefined, kill: () => { killedB++; return true; } } as any);

        const cancelledCount = cancelExecutionsUnderRoot(folderA.uri);
        assert.strictEqual(cancelledCount, 1);
        assert.strictEqual(killedA, 1, 'Root A process must be terminated on root removal');
        assert.strictEqual(killedB, 0, 'Root B process must NOT be terminated when Root A is removed');
        assert.strictEqual(activeExecutions.size, 1, 'Root B reservation must remain intact');
        resB!.release();
        assert.strictEqual(activeExecutions.size, 0);

        // 2. Native TestController + ExecutionResultStore layer: removing Root A mid-run cancels Root A only
        const origFolders = vscode.workspace.workspaceFolders;
        const origGetFolder = vscode.workspace.getWorkspaceFolder;

        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const configService = new ConfigurationService(createNoopDiagnostics(), { load: async () => null });

        let releaseRunB!: () => void;
        const runBGate = new Promise<void>(r => { releaseRunB = r; });
        let runAStarted!: () => void;
        const runAStartedPromise = new Promise<void>(r => { runAStarted = r; });
        let runACancelledObserved = false;
        let runBCancelledObserved = false;

        const syntheticAdapter: ExecutionAdapter = {
            id: 'synthetic',
            frameworkKey: 'synthetic',
            displayName: 'Synthetic',
            capabilities: createDefaultCapabilities({ scenarioStatus: true, stepStatus: true }),
            runTarget: async (ctx) => {
                const isRootA = ResourceIdentity.isUriUnderRoot(ctx.targetUri, folderA.uri);
                if (isRootA) {
                    runAStarted();
                    await new Promise<void>(resolve => {
                        if (ctx.token.isCancellationRequested) {
                            runACancelledObserved = true;
                            resolve();
                            return;
                        }
                        ctx.token.onCancellationRequested(() => {
                            runACancelledObserved = true;
                            resolve();
                        });
                    });
                    return { exitCode: null, executionEventsEmitted: 0 };
                }
                ctx.token.onCancellationRequested(() => {
                    runBCancelledObserved = true;
                });
                await runBGate;
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: 'sc-b',
                    featureName: 'B',
                    featureUri: featB.toString(),
                    scenarioName: 'S1',
                    line: 2,
                    timestamp: Date.now()
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: 'sc-b',
                    status: 'passed',
                    endTime: Date.now()
                });
                return { exitCode: 0, executionEventsEmitted: 2 };
            }
        };

        const registry = new ExecutionAdapterRegistry(syntheticAdapter);
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const testController = new GherkinTestController(
            mockCtx,
            configService,
            `multiroot-ctrl-${Date.now()}`,
            store,
            registry
        );

        try {
            Object.defineProperty(vscode.workspace, 'workspaceFolders', { value: [folderA, folderB], configurable: true });
            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
                ResourceIdentity.isUriUnderRoot(u, folderA.uri) ? folderA : (ResourceIdentity.isUriUnderRoot(u, folderB.uri) ? folderB : undefined);

            await testController.indexFeatureFile(featA);
            await testController.indexFeatureFile(featB);

            const runAPromise = testController.rerunTarget(featA);
            const runBPromise = testController.rerunTarget(featB);
            await runAStartedPromise;

            // Remove Root A while BOTH runs are actively in flight!
            testController.removeUnderRoot(folderA.uri);
            store.removeWorkspaceFolder(folderA.uri);

            const resultA = await runAPromise;
            assert.strictEqual(resultA.executed, true);
            assert.strictEqual(runACancelledObserved, true, 'Removing Root A must cancel Root A active run');
            assert.strictEqual(runBCancelledObserved, false, 'Removing Root A must NOT cancel Root B active run');

            // Complete Root B normally
            releaseRunB();
            const resultB = await runBPromise;
            assert.strictEqual(resultB.executed, true);

            const runs = store.getAllRuns();
            assert.strictEqual(runs.length, 1, 'Only Root B run should remain in store after Root A purge');
            assert.strictEqual(runs[0].status, 'passed');
            assert.strictEqual(ResourceIdentity.areEqual(runs[0].workspaceId, folderB.uri), true);
            assert.strictEqual(testController.getInternalResourceCounts().activeCancellationSources, 0);
        } finally {
            Object.defineProperty(vscode.workspace, 'workspaceFolders', { value: origFolders, configurable: true });
            (vscode.workspace as any).getWorkspaceFolder = origGetFolder;
            testController.dispose();
            store.dispose();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('FeatureCache tag staleness, SymbolCache custom-type scope transitions, and WorkspaceGraph duplicate implementations stay strictly isolated per root', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-multiroot-leak-'));
        const dirA = path.join(tmpRoot, 'root-a');
        const dirB = path.join(tmpRoot, 'root-b');
        fs.mkdirSync(path.join(dirA, 'features', 'steps'), { recursive: true });
        fs.mkdirSync(path.join(dirB, 'features', 'steps'), { recursive: true });

        const featA = vscode.Uri.file(path.join(dirA, 'features', 'a.feature'));
        const featB = vscode.Uri.file(path.join(dirB, 'features', 'b.feature'));
        const stepA = vscode.Uri.file(path.join(dirA, 'features', 'steps', 'steps.py'));
        const stepB = vscode.Uri.file(path.join(dirB, 'features', 'steps', 'steps.py'));

        fs.writeFileSync(featA.fsPath, '@smoke\nFeature: A\n  Scenario: S1\n    Given common step\n', 'utf8');
        fs.writeFileSync(featB.fsPath, '@smoke\nFeature: B\n  Scenario: S2\n    Given common step\n', 'utf8');
        fs.writeFileSync(
            stepA.fsPath,
            'from behave import given, register_type\ndef parse_id(t): return t\nparse_id.pattern = r"A-\\d+"\nregister_type(ItemId=parse_id)\n@given("common step")\ndef step_a(context): pass\n',
            'utf8'
        );
        fs.writeFileSync(
            stepB.fsPath,
            '@given("common step")\ndef step_b(context): pass\n',
            'utf8'
        );

        const folderA: vscode.WorkspaceFolder = { uri: vscode.Uri.file(dirA), name: 'root-a', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(dirB), name: 'root-b', index: 1 };
        const origFolders = vscode.workspace.workspaceFolders;
        const origGetFolder = vscode.workspace.getWorkspaceFolder;

        try {
            // 1. Start single-root, index stepA custom type, then transition to multi-root and call refreshWorkspaceScopes()
            Object.defineProperty(vscode.workspace, 'workspaceFolders', { value: [folderA], configurable: true });
            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
                ResourceIdentity.isUriUnderRoot(u, folderA.uri) ? folderA : undefined;

            const symbolCache = new SymbolCache();
            symbolCache.state = 'ready';
            await symbolCache.updateFile(stepA);
            assert.ok(symbolCache.getCustomTypes(featA).has('ItemId'));

            Object.defineProperty(vscode.workspace, 'workspaceFolders', { value: [folderA, folderB], configurable: true });
            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
                ResourceIdentity.isUriUnderRoot(u, folderA.uri)
                    ? folderA
                    : ResourceIdentity.isUriUnderRoot(u, folderB.uri)
                      ? folderB
                      : undefined;

            symbolCache.refreshWorkspaceScopes();
            await symbolCache.updateFile(stepB);
            assert.strictEqual(symbolCache.getCustomTypes(featA).has('ItemId'), true, 'Root A must keep its custom type');
            assert.strictEqual(symbolCache.getCustomTypes(featB).has('ItemId'), false, 'Root B must not inherit Root A custom type after multi-root transition');

            // 2. FeatureCache.hasStaleOrPartialFilesForTag(tag, scopeUri) isolates stale files by root
            const featureCache = new FeatureCache();
            (featureCache as any).state = 'ready';
            (featureCache as any).initPromise = Promise.resolve();
            (featureCache as any).fileTagCounts.set(ResourceIdentity.getCanonicalUriString(featA), {
                status: 'fresh',
                counts: new Map([['@smoke', 1]])
            });
            (featureCache as any).fileTagCounts.set(ResourceIdentity.getCanonicalUriString(featB), {
                status: 'stale',
                counts: new Map([['@smoke', 1]])
            });
            assert.strictEqual(
                await featureCache.hasStaleOrPartialFilesForTag('@smoke', featA),
                false,
                'Stale @smoke file in Root B must not warn Root A'
            );
            assert.strictEqual(
                await featureCache.hasStaleOrPartialFilesForTag('@smoke', featB),
                true,
                'Stale @smoke file in Root B must still warn Root B'
            );

            // 3. WorkspaceGraphGeneration.getDuplicateImplementations isolates identical step patterns across distinct roots
            const graph = new WorkspaceGraph(symbolCache);
            await (graph as any).indexPythonFile(stepA);
            await (graph as any).indexPythonFile(stepB);
            assert.deepStrictEqual(
                graph.currentGeneration.getDuplicateImplementations(),
                [],
                'Identical step patterns in different workspace roots must not be flagged as duplicate implementations'
            );
        } finally {
            Object.defineProperty(vscode.workspace, 'workspaceFolders', { value: origFolders, configurable: true });
            (vscode.workspace as any).getWorkspaceFolder = origGetFolder;
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
