import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import { GherkinTestController } from '../../testController';
import {
    InvalidExecutionExecutableError,
    activeExecutions,
    clearAllExecutionReservations,
    clearWorkspaceSessionArgs,
    getExecutionResourceCounts,
    getSessionExecutionArgs,
    registerExecutionListeners,
    resolveBehaveExecutionDetails,
    setSessionExecutionArgs
} from '../../execution';
import {
    ExecutionAdapter,
    ExecutionAdapterRegistry,
    ExecutionRunContext,
    ExecutionTargetResult
} from '../../executionInspector/adapter';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    computeExecutionCounts,
    computeRunComparisonDelta,
    createDefaultCapabilities,
    getComparableRuns,
    getScenarioComparisonKey
} from '../../executionInspector/models';
import { CollectionIdentityMap } from '../../frameworks/identities';
import {
    PytestBddCollectedItem,
    PytestBddCollectionReport
} from '../../frameworks/pytestBddCollection';
import { PytestBddEditorIntelligenceService } from '../../frameworks/pytestBddEditorService';
import {
    buildScopedPytestNodeKey,
    resolvePytestBddSelectionPlan
} from '../../frameworks/pytestBddSelection';
import { buildPytestExecutionArgv } from '../../executionInspector/pytestBddAdapter';
import { ResourceIdentity } from '../../utils/resourceIdentity';
import { canonicalizeResourceUri } from '../../utils/uriCanonicalizer';

interface DualSameNameRoots {
    tmpRoot: string;
    folderA: vscode.WorkspaceFolder;
    folderB: vscode.WorkspaceFolder;
    featA: vscode.Uri;
    featB: vscode.Uri;
}

function createIdenticalNameProjects(prefix: string): DualSameNameRoots {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    // Two independent projects with IDENTICAL folder names ('service') and IDENTICAL relative paths
    const rootADir = path.join(tmpRoot, 'team-a', 'service');
    const rootBDir = path.join(tmpRoot, 'team-b', 'service');
    fs.mkdirSync(path.join(rootADir, 'features'), { recursive: true });
    fs.mkdirSync(path.join(rootBDir, 'features'), { recursive: true });

    const sharedFeatureContent = [
        'Feature: Checkout',
        '  Scenario: Complete payment',
        '    Given a valid cart',
        '    Then payment succeeds',
        '  Scenario: Refund payment',
        '    Given a completed order',
        '    Then refund succeeds'
    ].join('\n');

    const featA = vscode.Uri.file(path.join(rootADir, 'features', 'checkout.feature'));
    const featB = vscode.Uri.file(path.join(rootBDir, 'features', 'checkout.feature'));
    fs.writeFileSync(featA.fsPath, sharedFeatureContent, 'utf8');
    fs.writeFileSync(featB.fsPath, sharedFeatureContent, 'utf8');

    const folderA: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootADir), name: 'service', index: 0 };
    const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootBDir), name: 'service', index: 1 };
    return { tmpRoot, folderA, folderB, featA, featB };
}

function createVenvPythonFile(rootDir: string): string {
    const exePath = process.platform === 'win32'
        ? path.join(rootDir, '.venv', 'Scripts', 'python.exe')
        : path.join(rootDir, '.venv', 'bin', 'python');
    fs.mkdirSync(path.dirname(exePath), { recursive: true });
    fs.writeFileSync(exePath, 'stub-python', 'utf8');
    return exePath;
}

function createDeferred(): { promise: Promise<void>; resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>(r => {
        resolve = r;
    });
    return { promise, resolve };
}

suite('Multi-Root & Concurrent Execution Integration Suite', () => {
    let origFolders: readonly vscode.WorkspaceFolder[] | undefined;
    let origGetFolder: typeof vscode.workspace.getWorkspaceFolder;
    let origGetConfig: typeof vscode.workspace.getConfiguration;
    let origShowWarn: typeof vscode.window.showWarningMessage;
    let origOnDidChangeFolders: typeof vscode.workspace.onDidChangeWorkspaceFolders;
    let configDiags: vscode.DiagnosticCollection;
    let controllerSeq = 0;

    setup(() => {
        clearAllExecutionReservations();
        origFolders = vscode.workspace.workspaceFolders;
        origGetFolder = vscode.workspace.getWorkspaceFolder;
        origGetConfig = vscode.workspace.getConfiguration;
        origShowWarn = vscode.window.showWarningMessage;
        origOnDidChangeFolders = vscode.workspace.onDidChangeWorkspaceFolders;
        configDiags = vscode.languages.createDiagnosticCollection('multi-root-conc-config');
    });

    teardown(() => {
        Object.defineProperty(vscode.workspace, 'workspaceFolders', { value: origFolders, configurable: true });
        (vscode.workspace as any).getWorkspaceFolder = origGetFolder;
        (vscode.workspace as any).getConfiguration = origGetConfig;
        (vscode.window as any).showWarningMessage = origShowWarn;
        (vscode.workspace as any).onDidChangeWorkspaceFolders = origOnDidChangeFolders;
        configDiags.dispose();
        clearAllExecutionReservations();
    });

    function mountDualWorkspace(folderA: vscode.WorkspaceFolder, folderB: vscode.WorkspaceFolder): void {
        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            value: [folderA, folderB],
            configurable: true
        });
        (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) => {
            if (ResourceIdentity.isUriUnderRoot(u, folderA.uri)) { return folderA; }
            if (ResourceIdentity.isUriUnderRoot(u, folderB.uri)) { return folderB; }
            return undefined;
        };
    }

    function createConfigServiceForDualRoots(
        folderA: vscode.WorkspaceFolder,
        settingsA: Record<string, unknown>,
        folderB: vscode.WorkspaceFolder,
        settingsB: Record<string, unknown>
    ): ConfigurationService {
        (vscode.workspace as any).getConfiguration = (_section?: string, scope?: vscode.ConfigurationScope | null) => {
            const uri = scope && typeof scope === 'object' && 'uri' in scope
                ? (scope as vscode.WorkspaceFolder).uri
                : (scope as vscode.Uri | undefined);
            const bag = uri && ResourceIdentity.isUriUnderRoot(uri, folderB.uri)
                ? settingsB
                : (uri && ResourceIdentity.isUriUnderRoot(uri, folderA.uri) ? settingsA : {});
            return {
                get<T>(key: string, defaultValue?: T): T {
                    return Object.prototype.hasOwnProperty.call(bag, key)
                        ? (bag[key] as T)
                        : (defaultValue as T);
                },
                inspect(key: string) {
                    if (Object.prototype.hasOwnProperty.call(bag, key)) {
                        return { workspaceFolderValue: bag[key] };
                    }
                    return undefined;
                }
            };
        };
        return new ConfigurationService(configDiags, { async load() { return null; } });
    }

    function createController(
        configService: ConfigurationService,
        store: ExecutionResultStore,
        adapter: ExecutionAdapter
    ): { controller: GherkinTestController; priv: any; dispose: () => void } {
        controllerSeq++;
        const disposables: vscode.Disposable[] = [];
        const mockCtx = { subscriptions: disposables } as unknown as vscode.ExtensionContext;
        const registry = new ExecutionAdapterRegistry(adapter);
        const controller = new GherkinTestController(
            mockCtx,
            configService,
            `multi-root-conc-${Date.now()}-${controllerSeq}`,
            store,
            registry
        );
        return {
            controller,
            priv: controller as any,
            dispose: () => {
                controller.dispose();
                for (const d of disposables) {
                    try {
                        d.dispose();
                    } catch {
                        // Ignore duplicate disposal
                    }
                }
            }
        };
    }

    test('Normal success case: two identically named projects with different settings interleave concurrent events and cancelling one run leaves the sibling intact', async () => {
        const { tmpRoot, folderA, folderB, featA, featB } = createIdenticalNameProjects('mr-interleave-');
        mountDualWorkspace(folderA, folderB);

        const configService = createConfigServiceForDualRoots(
            folderA,
            { 'behave.additionalArguments': ['--tags=@alpha'] },
            folderB,
            { 'behave.additionalArguments': ['--tags=@beta'] }
        );

        const aStep1Done = createDeferred();
        const bStep1Done = createDeferred();
        const allowBFinish = createDeferred();
        const observedArgsByRoot = new Map<string, readonly string[]>();
        let aCancelledInAdapter = false;
        let bCancelledInAdapter = false;

        const interleavedAdapter: ExecutionAdapter = {
            id: 'ConcurrentSynthetic',
            displayName: 'Concurrent Synthetic',
            frameworkKey: 'behave',
            capabilities: createDefaultCapabilities({
                scenarioStatus: true,
                stepStatus: true,
                stepDurations: true,
                executionLogs: true,
                sourceNavigation: true
            }),
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                const isA = ResourceIdentity.isUriUnderRoot(ctx.targetUri, folderA.uri);
                observedArgsByRoot.set(isA ? 'A' : 'B', ctx.additionalArgs ?? []);
                const sc1 = ctx.resolveScenario(2, 'Complete payment')!;
                const sc2 = ctx.resolveScenario(5, 'Refund payment')!;

                ctx.onOutput(`${isA ? 'ALPHA' : 'BETA'} started\n`);
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: sc1.id,
                    testItemId: sc1.testItemId,
                    featureId: sc1.featureId,
                    featureName: sc1.featureName,
                    featureUri: sc1.featureUri,
                    scenarioName: sc1.scenarioName,
                    line: sc1.line,
                    timestamp: 1000
                });
                ctx.onEvent({
                    type: 'step_finished',
                    runId: ctx.runId,
                    scenarioId: sc1.id,
                    stepId: `${sc1.id}#step:0`,
                    index: 0,
                    keyword: 'Given',
                    text: 'a valid cart',
                    status: 'passed',
                    durationMs: isA ? 15 : 25,
                    endTime: isA ? 1015 : 1025
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: sc1.id,
                    status: 'passed',
                    durationMs: isA ? 15 : 25,
                    endTime: isA ? 1015 : 1025
                });

                // Start scenario 2 on both roots before cancelling Run A
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: sc2.id,
                    testItemId: sc2.testItemId,
                    featureId: sc2.featureId,
                    featureName: sc2.featureName,
                    featureUri: sc2.featureUri,
                    scenarioName: sc2.scenarioName,
                    line: sc2.line,
                    timestamp: 1030
                });

                if (isA) {
                    aStep1Done.resolve();
                    await new Promise<void>(resolve => {
                        if (ctx.token.isCancellationRequested) {
                            aCancelledInAdapter = true;
                            resolve();
                            return;
                        }
                        ctx.token.onCancellationRequested(() => {
                            aCancelledInAdapter = true;
                            resolve();
                        });
                    });
                    return { exitCode: null, executionEventsEmitted: 4 };
                }

                ctx.token.onCancellationRequested(() => {
                    bCancelledInAdapter = true;
                });
                bStep1Done.resolve();
                await allowBFinish.promise;

                ctx.onEvent({
                    type: 'step_finished',
                    runId: ctx.runId,
                    scenarioId: sc2.id,
                    stepId: `${sc2.id}#step:0`,
                    index: 0,
                    keyword: 'Then',
                    text: 'refund succeeds',
                    status: 'passed',
                    durationMs: 20,
                    endTime: 1060
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: sc2.id,
                    status: 'passed',
                    durationMs: 20,
                    endTime: 1060
                });
                ctx.onOutput('BETA completed cleanly\n');
                return { exitCode: 0, executionEventsEmitted: 6 };
            }
        };

        const store = new ExecutionResultStore({ maxCompletedRuns: 10 });
        const { priv, dispose } = createController(configService, store, interleavedAdapter);

        try {
            const fileItemA = priv.getOrCreateFile(featA);
            const fileItemB = priv.getOrCreateFile(featB);
            await priv.parseTestsInFileContents(fileItemA);
            await priv.parseTestsInFileContents(fileItemB);

            const nativeById = new Map<string, string>();
            const origCreate = priv.controller.createTestRun.bind(priv.controller);
            priv.controller.createTestRun = (req: vscode.TestRunRequest) => {
                const run = origCreate(req);
                run.passed = (it: vscode.TestItem) => nativeById.set(it.id, 'passed');
                run.failed = (it: vscode.TestItem) => nativeById.set(it.id, 'failed');
                run.errored = (it: vscode.TestItem) => nativeById.set(it.id, 'errored');
                run.skipped = (it: vscode.TestItem) => nativeById.set(it.id, 'skipped');
                return run;
            };

            const ctsA = new vscode.CancellationTokenSource();
            const ctsB = new vscode.CancellationTokenSource();
            const runAPromise = priv.runHandler(new vscode.TestRunRequest([fileItemA]), ctsA.token, 'run');
            const runBPromise = priv.runHandler(new vscode.TestRunRequest([fileItemB]), ctsB.token, 'run');

            await Promise.all([aStep1Done.promise, bStep1Done.promise]);

            // Cancel ONLY Run A while Run B is mid-flight
            ctsA.cancel();
            await runAPromise;
            assert.strictEqual(aCancelledInAdapter, true);
            assert.strictEqual(bCancelledInAdapter, false, 'Cancelling Run A must never cancel concurrent Run B');

            // Let Run B finish cleanly
            allowBFinish.resolve();
            await runBPromise;
            ctsA.dispose();
            ctsB.dispose();

            assert.deepStrictEqual(observedArgsByRoot.get('A'), ['--tags=@alpha']);
            assert.deepStrictEqual(observedArgsByRoot.get('B'), ['--tags=@beta']);

            const runs = store.getAllRuns();
            assert.strictEqual(runs.length, 2);
            const runA = runs.find(r => ResourceIdentity.areEqual(r.workspaceId, folderA.uri))!;
            const runB = runs.find(r => ResourceIdentity.areEqual(r.workspaceId, folderB.uri))!;
            assert.ok(runA && runB);
            assert.strictEqual(runA.workspaceName, 'service');
            assert.strictEqual(runB.workspaceName, 'service');
            assert.notStrictEqual(runA.workspaceId, runB.workspaceId);

            // Verify zero cross-project state mutation across status, logs, counts, and native outcomes
            assert.strictEqual(runA.status, 'cancelled');
            assert.strictEqual(runB.status, 'passed');
            assert.ok(runA.output.includes('ALPHA started') && !runA.output.includes('BETA'));
            assert.ok(runB.output.includes('BETA completed cleanly') && !runB.output.includes('ALPHA'));

            const countsA = computeExecutionCounts(runA);
            const countsB = computeExecutionCounts(runB);
            assert.strictEqual(countsA.passed, 1);
            assert.strictEqual(countsA.cancelled, 1);
            assert.strictEqual(countsB.passed, 2);
            assert.strictEqual(countsB.cancelled, 0);

            assert.strictEqual(nativeById.get(`${ResourceIdentity.getCanonicalUriString(featB)}#scenario:2`), 'passed');
            assert.strictEqual(nativeById.get(`${ResourceIdentity.getCanonicalUriString(featB)}#scenario:5`), 'passed');

            // Identical workspaceName ('service') must NEVER make Run A & Run B comparable
            assert.strictEqual(getComparableRuns(runs, runB).length, 0);
            assert.strictEqual(
                computeRunComparisonDelta(runB, runA),
                undefined,
                'Runs from distinct workspace URIs with identical folder names must never produce a comparison delta'
            );
        } finally {
            dispose();
            store.dispose();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('Different interpreters per identically named root: resolves distinct local venv and explicit executable without cache bleed or cross-root failure', async () => {
        const { tmpRoot, folderA, folderB, featA, featB } = createIdenticalNameProjects('mr-interp-');
        mountDualWorkspace(folderA, folderB);

        const venvPythonA = createVenvPythonFile(folderA.uri.fsPath);
        const customBinB = path.join(folderB.uri.fsPath, 'custom-env', process.platform === 'win32' ? 'python-b.exe' : 'python-b');
        fs.mkdirSync(path.dirname(customBinB), { recursive: true });
        fs.writeFileSync(customBinB, 'stub-python-b', 'utf8');

        const configService = createConfigServiceForDualRoots(
            folderA,
            { 'behave.additionalArguments': ['--tags=@venv-a'] },
            folderB,
            {
                'behave.localExecutable': customBinB,
                'behave.additionalArguments': ['--tags=@explicit-b']
            }
        );

        try {
            const [detailsA, detailsB] = await Promise.all([
                resolveBehaveExecutionDetails(featA, 2, configService),
                resolveBehaveExecutionDetails(featB, 2, configService)
            ]);

            assert.ok(detailsA && detailsB);
            assert.strictEqual(detailsA!.source, 'localVenv');
            assert.strictEqual(detailsA!.executable, venvPythonA);
            assert.ok(detailsA!.args.includes('--tags=@venv-a') && !detailsA!.args.includes('--tags=@explicit-b'));

            assert.strictEqual(detailsB!.source, 'localExecutable');
            assert.strictEqual(detailsB!.executable, customBinB);
            assert.ok(detailsB!.args.includes('--tags=@explicit-b') && !detailsB!.args.includes('--tags=@venv-a'));

            // Failure path: Root A configured with missing explicit executable must NOT corrupt Root B resolution
            const brokenConfig = createConfigServiceForDualRoots(
                folderA,
                { 'behave.localExecutable': path.join(folderA.uri.fsPath, 'missing-python.exe') },
                folderB,
                { 'behave.localExecutable': customBinB }
            );
            await assert.rejects(
                () => resolveBehaveExecutionDetails(featA, 2, brokenConfig),
                (err: unknown) => err instanceof InvalidExecutionExecutableError
            );
            const stillHealthyB = await resolveBehaveExecutionDetails(featB, 2, brokenConfig);
            assert.strictEqual(stillHealthyB?.executable, customBinB);
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('Duplicate request: rejects exact and overlapping runs on Root A without disturbing active Run A while allowing identically named Root B concurrently', async () => {
        const { tmpRoot, folderA, folderB, featA, featB } = createIdenticalNameProjects('mr-dup-');
        mountDualWorkspace(folderA, folderB);

        const configService = createConfigServiceForDualRoots(folderA, {}, folderB, {});
        const aStarted = createDeferred();
        const bStarted = createDeferred();
        const releaseA = createDeferred();
        const releaseB = createDeferred();
        let spawnCountA = 0;
        let spawnCountB = 0;

        const gatingAdapter: ExecutionAdapter = {
            id: 'DupGuardAdapter',
            displayName: 'Dup Guard Adapter',
            frameworkKey: 'dup-guard',
            capabilities: createDefaultCapabilities({ scenarioStatus: true, stepStatus: true }),
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                const isA = ResourceIdentity.isUriUnderRoot(ctx.targetUri, folderA.uri);
                if (isA) {
                    spawnCountA++;
                    aStarted.resolve();
                    await releaseA.promise;
                } else {
                    spawnCountB++;
                    bStarted.resolve();
                    await releaseB.promise;
                }
                const sc = ctx.resolveScenario(2, 'Complete payment')!;
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: sc.id,
                    testItemId: sc.testItemId,
                    featureId: sc.featureId,
                    featureName: sc.featureName,
                    featureUri: sc.featureUri,
                    scenarioName: sc.scenarioName,
                    line: sc.line
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: sc.id,
                    status: 'passed'
                });
                return { exitCode: 0, executionEventsEmitted: 2 };
            }
        };

        const warnings: string[] = [];
        (vscode.window as any).showWarningMessage = async (msg: string) => {
            warnings.push(msg);
            return undefined;
        };

        const store = new ExecutionResultStore({ maxCompletedRuns: 10 });
        const { priv, dispose } = createController(configService, store, gatingAdapter);

        try {
            const fileItemA = priv.getOrCreateFile(featA);
            const fileItemB = priv.getOrCreateFile(featB);
            await priv.parseTestsInFileContents(fileItemA);
            await priv.parseTestsInFileContents(fileItemB);
            const scenarioA = priv.findItemByLineRecursive(fileItemA, 2) as vscode.TestItem;
            assert.ok(scenarioA);

            const ctsA = new vscode.CancellationTokenSource();
            const runAPromise = priv.runHandler(new vscode.TestRunRequest([fileItemA]), ctsA.token, 'run');
            await aStarted.promise;

            // 1. Exact duplicate file-level request on Root A -> rejected cleanly
            const ctsDupFile = new vscode.CancellationTokenSource();
            const dupFileRes = await priv.runHandler(new vscode.TestRunRequest([fileItemA]), ctsDupFile.token, 'run');
            ctsDupFile.dispose();
            assert.strictEqual(dupFileRes, false);
            assert.strictEqual(spawnCountA, 1);

            // 2. Overlapping scenario-level request inside running Root A file -> rejected cleanly
            const ctsDupSc = new vscode.CancellationTokenSource();
            const dupScRes = await priv.runHandler(new vscode.TestRunRequest([scenarioA]), ctsDupSc.token, 'run');
            ctsDupSc.dispose();
            assert.strictEqual(dupScRes, false);
            assert.strictEqual(spawnCountA, 1);
            assert.ok(warnings.filter(w => w.includes('already running')).length >= 2);

            // 3. Identically named Root B file -> allowed concurrently!
            const ctsB = new vscode.CancellationTokenSource();
            const runBPromise = priv.runHandler(new vscode.TestRunRequest([fileItemB]), ctsB.token, 'run');
            await bStarted.promise;
            assert.strictEqual(spawnCountB, 1);
            assert.strictEqual(activeExecutions.size, 2);

            releaseA.resolve();
            releaseB.resolve();
            await Promise.all([runAPromise, runBPromise]);
            ctsA.dispose();
            ctsB.dispose();

            assert.strictEqual(activeExecutions.size, 0, 'All execution reservations must be released after completion');
            assert.strictEqual(store.getAllRuns().length, 2, 'Duplicate rejected requests must never create extra store runs');
        } finally {
            dispose();
            store.dispose();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('Root removed during execution: evicts removed root venv cache, session args, TestItems, and store run while sibling root finishes cleanly', async () => {
        const { tmpRoot, folderA, folderB, featA, featB } = createIdenticalNameProjects('mr-remove-');
        mountDualWorkspace(folderA, folderB);

        const venvA = createVenvPythonFile(folderA.uri.fsPath);
        const venvB = createVenvPythonFile(folderB.uri.fsPath);
        const configService = createConfigServiceForDualRoots(folderA, {}, folderB, {});

        // Wire real execution workspace-folder listener
        const folderChangeEmitter = new vscode.EventEmitter<vscode.WorkspaceFoldersChangeEvent>();
        (vscode.workspace as any).onDidChangeWorkspaceFolders = folderChangeEmitter.event;
        const execListeners = registerExecutionListeners();

        const aStarted = createDeferred();
        const bStarted = createDeferred();
        const releaseB = createDeferred();
        let aCancelled = false;
        let bCancelled = false;

        const adapter: ExecutionAdapter = {
            id: 'RootRemovalAdapter',
            displayName: 'Root Removal Adapter',
            frameworkKey: 'behave',
            capabilities: createDefaultCapabilities({ scenarioStatus: true, stepStatus: true }),
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                const isA = ResourceIdentity.isUriUnderRoot(ctx.targetUri, folderA.uri);
                if (isA) {
                    aStarted.resolve();
                    await new Promise<void>(resolve => {
                        if (ctx.token.isCancellationRequested) {
                            aCancelled = true;
                            resolve();
                            return;
                        }
                        ctx.token.onCancellationRequested(() => {
                            aCancelled = true;
                            resolve();
                        });
                    });
                    return { exitCode: null, executionEventsEmitted: 0 };
                }
                ctx.token.onCancellationRequested(() => {
                    bCancelled = true;
                });
                bStarted.resolve();
                await releaseB.promise;
                const sc = ctx.resolveScenario(2, 'Complete payment')!;
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: sc.id,
                    testItemId: sc.testItemId,
                    featureId: sc.featureId,
                    featureName: sc.featureName,
                    featureUri: sc.featureUri,
                    scenarioName: sc.scenarioName,
                    line: sc.line
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: sc.id,
                    status: 'passed'
                });
                return { exitCode: 0, executionEventsEmitted: 2 };
            }
        };

        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const { controller, priv, dispose } = createController(configService, store, adapter);

        try {
            // Populate localVenvProbeCache & session args for BOTH identically named roots
            const detA = await resolveBehaveExecutionDetails(featA, undefined, configService);
            const detB = await resolveBehaveExecutionDetails(featB, undefined, configService);
            assert.strictEqual(detA?.executable, venvA);
            assert.strictEqual(detB?.executable, venvB);
            assert.strictEqual(getExecutionResourceCounts().localVenvProbeCacheSize, 2);

            setSessionExecutionArgs(featA, ['--tags=@session-a'], 'behave', folderA);
            setSessionExecutionArgs(featB, ['--tags=@session-b'], 'behave', folderB);

            const fileItemA = priv.getOrCreateFile(featA);
            const fileItemB = priv.getOrCreateFile(featB);
            await priv.parseTestsInFileContents(fileItemA);
            await priv.parseTestsInFileContents(fileItemB);

            const ctsA = new vscode.CancellationTokenSource();
            const ctsB = new vscode.CancellationTokenSource();
            const runAPromise = priv.runHandler(new vscode.TestRunRequest([fileItemA]), ctsA.token, 'run');
            const runBPromise = priv.runHandler(new vscode.TestRunRequest([fileItemB]), ctsB.token, 'run');
            await Promise.all([aStarted.promise, bStarted.promise]);

            // Remove Root A while both runs are active
            folderChangeEmitter.fire({ added: [], removed: [folderA] });
            controller.removeUnderRoot(folderA.uri);
            store.removeWorkspaceFolder(folderA.uri);

            await runAPromise;
            assert.strictEqual(aCancelled, true);
            assert.strictEqual(bCancelled, false);

            // Verify canonical URI invalidation evicted ONLY Root A's venv probe cache & session args
            assert.strictEqual(getExecutionResourceCounts().localVenvProbeCacheSize, 1, 'Removing Root A must evict its canonical venv probe cache entry');
            assert.strictEqual(getSessionExecutionArgs(featA, 'behave', folderA), undefined);
            assert.deepStrictEqual(getSessionExecutionArgs(featB, 'behave', folderB), ['--tags=@session-b']);

            // Root B completes normally
            releaseB.resolve();
            await runBPromise;
            ctsA.dispose();
            ctsB.dispose();

            const remainingRuns = store.getAllRuns();
            assert.strictEqual(remainingRuns.length, 1);
            assert.strictEqual(remainingRuns[0].status, 'passed');
            assert.strictEqual(ResourceIdentity.areEqual(remainingRuns[0].workspaceId, folderB.uri), true);
            assert.strictEqual(controller.getInternalResourceCounts().activeCancellationSources, 0);
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            clearWorkspaceSessionArgs(folderA.uri);
            clearWorkspaceSessionArgs(folderB.uri);
            for (const d of execListeners) {
                d.dispose();
            }
            folderChangeEmitter.dispose();
            dispose();
            store.dispose();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('Failure path during concurrent runs: adapter crash in Root A leaves Root B healthy and releases Root A slot for immediate rerun', async () => {
        const { tmpRoot, folderA, folderB, featA, featB } = createIdenticalNameProjects('mr-fail-');
        mountDualWorkspace(folderA, folderB);

        const configService = createConfigServiceForDualRoots(folderA, {}, folderB, {});
        let failRootA = true;
        const aEntered = createDeferred();
        const releaseB = createDeferred();

        const flakyRootAAdapter: ExecutionAdapter = {
            id: 'CrashIsolationAdapter',
            displayName: 'Crash Isolation Adapter',
            frameworkKey: 'crash-iso',
            capabilities: createDefaultCapabilities({ scenarioStatus: true, stepStatus: true }),
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                const isA = ResourceIdentity.isUriUnderRoot(ctx.targetUri, folderA.uri);
                if (isA && failRootA) {
                    aEntered.resolve();
                    throw new Error('Root A runner crashed unexpectedly');
                }
                if (!isA) {
                    await aEntered.promise;
                    await releaseB.promise;
                }
                const sc = ctx.resolveScenario(2, 'Complete payment')!;
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: sc.id,
                    testItemId: sc.testItemId,
                    featureId: sc.featureId,
                    featureName: sc.featureName,
                    featureUri: sc.featureUri,
                    scenarioName: sc.scenarioName,
                    line: sc.line
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: sc.id,
                    status: 'passed'
                });
                return { exitCode: 0, executionEventsEmitted: 2 };
            }
        };

        const store = new ExecutionResultStore({ maxCompletedRuns: 10 });
        const { priv, dispose } = createController(configService, store, flakyRootAAdapter);

        try {
            const fileItemA = priv.getOrCreateFile(featA);
            const fileItemB = priv.getOrCreateFile(featB);
            await priv.parseTestsInFileContents(fileItemA);
            await priv.parseTestsInFileContents(fileItemB);

            const ctsA = new vscode.CancellationTokenSource();
            const ctsB = new vscode.CancellationTokenSource();
            const runAPromise = priv.runHandler(new vscode.TestRunRequest([fileItemA]), ctsA.token, 'run');
            const runBPromise = priv.runHandler(new vscode.TestRunRequest([fileItemB]), ctsB.token, 'run');

            await runAPromise;
            releaseB.resolve();
            await runBPromise;
            ctsA.dispose();
            ctsB.dispose();

            const runs = store.getAllRuns();
            const runA = runs.find(r => ResourceIdentity.areEqual(r.workspaceId, folderA.uri))!;
            const runB = runs.find(r => ResourceIdentity.areEqual(r.workspaceId, folderB.uri))!;
            assert.strictEqual(runA.status, 'errored');
            assert.ok(runA.processError?.message.includes('Root A runner crashed unexpectedly'));
            assert.strictEqual(runB.status, 'passed');
            assert.strictEqual(runB.processError, undefined, 'Root A crash must never attach processError to Root B');
            assert.strictEqual(activeExecutions.size, 0, 'Crashed Root A must release its execution reservation');

            // Immediate recovery rerun on Root A succeeds cleanly
            failRootA = false;
            const ctsRecovery = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItemA]), ctsRecovery.token, 'run');
            ctsRecovery.dispose();

            const recoveredRun = store.getLatestRun()!;
            assert.strictEqual(ResourceIdentity.areEqual(recoveredRun.workspaceId, folderA.uri), true);
            assert.strictEqual(recoveredRun.status, 'passed');
        } finally {
            dispose();
            store.dispose();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('pytest-bdd exclusions, deduplication, process roots, and Inspector result keys stay isolated across separate roots, sibling roots in one folder, Behave coexistence, and reruns', async () => {
        // 1. Direct plan-level reproduction: identical relative nodeid in A and B
        const targetA = {
            id: 'file:///A/features/login.feature#scenario:2',
            label: 'Login (A)',
            frameworkId: 'pytest-bdd' as const,
            projectRootCanonicalUri: 'file:///A',
            state: 'collected' as const,
            runnable: true,
            collectedNodeIds: ['tests/test_login.py::test_login']
        };
        const targetB = {
            id: 'file:///B/features/login.feature#scenario:2',
            label: 'Login (B)',
            frameworkId: 'pytest-bdd' as const,
            projectRootCanonicalUri: 'file:///B',
            state: 'collected' as const,
            runnable: true,
            collectedNodeIds: ['tests/test_login.py::test_login']
        };

        const includeBExcludeA = resolvePytestBddSelectionPlan({
            includedTargets: [targetB],
            excludedTargets: [targetA]
        });
        assert.strictEqual(includeBExcludeA.ok, true, 'Excluding A must not block B with the same relative nodeid');
        if (includeBExcludeA.ok) {
            assert.deepStrictEqual(includeBExcludeA.nodeIds, ['tests/test_login.py::test_login']);
            assert.deepStrictEqual(includeBExcludeA.excludedNodeIds, []);
        }

        const includeAExcludeB = resolvePytestBddSelectionPlan({
            includedTargets: [targetA],
            excludedTargets: [targetB]
        });
        assert.strictEqual(includeAExcludeB.ok, true, 'Excluding B must not block A with the same relative nodeid');
        if (includeAExcludeB.ok) {
            assert.deepStrictEqual(includeAExcludeB.nodeIds, ['tests/test_login.py::test_login']);
            assert.deepStrictEqual(includeAExcludeB.excludedNodeIds, []);
        }

        const includeBExcludeB = resolvePytestBddSelectionPlan({
            includedTargets: [targetB],
            excludedTargets: [targetB]
        });
        assert.strictEqual(includeBExcludeB.ok, false, 'Excluding B in B must remove it');
        if (!includeBExcludeB.ok) {
            assert.strictEqual(includeBExcludeB.reasonCode, 'exclude_conflict');
        }

        // Deduplication is project-scoped: duplicates within B collapse to 1, while distinct roots A and B do not collide
        assert.notStrictEqual(
            buildScopedPytestNodeKey('file:///A', 'tests/test_login.py::test_login'),
            buildScopedPytestNodeKey('file:///B', 'tests/test_login.py::test_login')
        );
        const dedupeSameRoot = resolvePytestBddSelectionPlan({
            includedTargets: [targetB, targetB]
        });
        assert.strictEqual(dedupeSameRoot.ok, true);
        if (dedupeSameRoot.ok) {
            assert.deepStrictEqual(dedupeSameRoot.nodeIds, ['tests/test_login.py::test_login']);
        }
        const includeBothRoots = resolvePytestBddSelectionPlan({
            includedTargets: [targetA, targetB]
        });
        assert.strictEqual(includeBothRoots.ok, true);
        if (includeBothRoots.ok) {
            assert.deepStrictEqual(includeBothRoots.nodeIds, [
                'tests/test_login.py::test_login',
                'tests/test_login.py::test_login'
            ]);
        }
        const argvCheck = buildPytestExecutionArgv({
            nodeIds: includeBExcludeA.ok ? includeBExcludeA.nodeIds : []
        });
        assert.strictEqual(argvCheck.ok, true);
        if (argvCheck.ok) {
            const sepIdx = argvCheck.args.indexOf('--');
            assert.deepStrictEqual(
                argvCheck.args.slice(sepIdx + 1),
                ['tests/test_login.py::test_login'],
                'Final pytest CLI target after -- must preserve the exact original nodeid'
            );
        }

        // 2. End-to-end controller + Inspector isolation across:
        //    - Two separate VS Code folders (folderA, folderB) with identical relative pytest modules
        //    - Two sibling pytest-bdd roots inside one VS Code folder (monoFolder/project-a, monoFolder/project-b)
        //    - A coexisting Behave folder (folderBehave)
        const tmpRoot = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'mr-pytest-scope-')));
        const dirA = path.join(tmpRoot, 'proj-a');
        const dirB = path.join(tmpRoot, 'proj-b');
        const dirMono = path.join(tmpRoot, 'mono');
        const dirMonoA = path.join(dirMono, 'project-a');
        const dirMonoB = path.join(dirMono, 'project-b');
        const dirBehave = path.join(tmpRoot, 'behave-proj');

        const loginFeature = [
            'Feature: Auth',
            '  Scenario: User logs in',
            '    Given a registered user',
            '    Then login succeeds',
            '  Scenario: User logs out',
            '    Given an active session',
            '    Then logout succeeds',
            ''
        ].join('\n');

        const setupPytestRoot = (rootDir: string): { featUri: vscode.Uri; pyUri: vscode.Uri; report: PytestBddCollectionReport } => {
            fs.mkdirSync(path.join(rootDir, 'features'), { recursive: true });
            fs.mkdirSync(path.join(rootDir, 'tests'), { recursive: true });
            fs.writeFileSync(path.join(rootDir, 'pyproject.toml'), '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n', 'utf8');
            const featPath = path.join(rootDir, 'features', 'login.feature');
            const pyPath = path.join(rootDir, 'tests', 'test_login.py');
            fs.writeFileSync(featPath, loginFeature, 'utf8');
            fs.writeFileSync(
                pyPath,
                [
                    'from pytest_bdd import scenarios',
                    'scenarios("../features/login.feature")',
                    ''
                ].join('\n'),
                'utf8'
            );
            const rootUri = vscode.Uri.file(rootDir);
            const featUri = vscode.Uri.file(featPath);
            const pyUri = vscode.Uri.file(pyPath);
            const rootCanon = canonicalizeResourceUri(rootUri.toString());
            const featCanon = canonicalizeResourceUri(featUri.toString());
            const pyCanon = canonicalizeResourceUri(pyUri.toString());
            const makeItem = (name: string, line: number, fn: string): PytestBddCollectedItem => ({
                nodeid: `tests/test_login.py::${fn}`,
                modulePath: pyPath,
                moduleCanonicalUri: pyCanon,
                moduleRelPath: 'tests/test_login.py',
                functionName: fn,
                functionLine: 1,
                featurePath: featPath,
                featureCanonicalUri: featCanon,
                featureRelPath: 'features/login.feature',
                featureName: 'Auth',
                scenarioName: name,
                scenarioLine: line,
                isOutline: false,
                tags: [],
                markers: [],
                nonExampleParamNames: [],
                dynamicMetadataUnresolved: false,
                unresolvedReasons: []
            });
            const report: PytestBddCollectionReport = {
                collectionId: `col-${path.basename(rootDir)}`,
                projectRootCanonicalUri: rootCanon,
                rootPath: rootDir,
                exitCode: 0,
                items: [
                    makeItem('User logs in', 2, 'test_login'),
                    makeItem('User logs out', 5, 'test_logout')
                ],
                identityMap: new CollectionIdentityMap(`col-${path.basename(rootDir)}`, rootCanon, 'pytest-bdd'),
                ordinaryPytestItemCount: 0,
                deselectedBddCount: 0,
                deselectedOrdinaryCount: 0,
                deselectedBddNodeIds: [],
                collectionErrors: [],
                unresolvedItemCount: 0,
                warnings: [],
                inventory: { frameworkId: 'pytest-bdd', cases: [], warnings: [] },
                stdout: '',
                stderr: ''
            };
            return { featUri, pyUri, report };
        };

        const rootA = setupPytestRoot(dirA);
        const rootB = setupPytestRoot(dirB);
        const rootMonoA = setupPytestRoot(dirMonoA);
        const rootMonoB = setupPytestRoot(dirMonoB);

        fs.mkdirSync(path.join(dirBehave, 'features', 'steps'), { recursive: true });
        const behaveFeatPath = path.join(dirBehave, 'features', 'login.feature');
        fs.writeFileSync(behaveFeatPath, loginFeature, 'utf8');
        fs.writeFileSync(path.join(dirBehave, 'behave.ini'), '[behave]\n', 'utf8');
        const behaveFeatUri = vscode.Uri.file(behaveFeatPath);

        const folderA: vscode.WorkspaceFolder = { uri: vscode.Uri.file(dirA), name: 'service', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(dirB), name: 'service', index: 1 };
        const folderMono: vscode.WorkspaceFolder = { uri: vscode.Uri.file(dirMono), name: 'monorepo', index: 2 };
        const folderBehave: vscode.WorkspaceFolder = { uri: vscode.Uri.file(dirBehave), name: 'behave-service', index: 3 };

        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            value: [folderA, folderB, folderMono, folderBehave],
            configurable: true
        });
        (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) => {
            if (ResourceIdentity.isUriUnderRoot(u, folderA.uri)) { return folderA; }
            if (ResourceIdentity.isUriUnderRoot(u, folderB.uri)) { return folderB; }
            if (ResourceIdentity.isUriUnderRoot(u, folderMono.uri)) { return folderMono; }
            if (ResourceIdentity.isUriUnderRoot(u, folderBehave.uri)) { return folderBehave; }
            return undefined;
        };

        const configService = new ConfigurationService(configDiags, { async load() { return null; } });
        const editorService = new PytestBddEditorIntelligenceService(configService);
        const store = new ExecutionResultStore({ maxCompletedRuns: 20 });

        const pytestCalls: Array<{
            projectRootUri?: string;
            targetUri: string;
            targetNodeIds?: readonly string[];
            resolvedScenarioIds: string[];
        }> = [];
        const behaveCalls: Array<{ targetUri: string }> = [];

        const stubBehaveAdapter: ExecutionAdapter = {
            id: 'behave',
            displayName: 'Behave',
            frameworkKey: 'behave',
            capabilities: createDefaultCapabilities({ scenarioStatus: true, stepStatus: true }),
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                behaveCalls.push({ targetUri: canonicalizeResourceUri(ctx.targetUri.toString()) });
                const sc = ctx.resolveScenario(ctx.targetLine ?? 2, 'User logs in')!;
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: sc.id,
                    testItemId: sc.testItemId,
                    featureId: sc.featureId,
                    featureName: sc.featureName,
                    featureUri: sc.featureUri,
                    scenarioName: sc.scenarioName,
                    line: sc.line
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: sc.id,
                    status: 'passed'
                });
                return { exitCode: 0, executionEventsEmitted: 2 };
            }
        };

        const stubPytestAdapter: ExecutionAdapter = {
            id: 'pytest-bdd',
            displayName: 'pytest-bdd',
            frameworkKey: 'pytest-bdd',
            capabilities: createDefaultCapabilities({ scenarioStatus: true, stepStatus: true, outlineExampleGranularity: true }),
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                const resolvedScenarioIds: string[] = [];
                const nodeIds = ctx.targetNodeIds ?? [];
                let emitted = 0;
                for (const nid of nodeIds) {
                    const desc = ctx.resolveNodeId?.(nid);
                    assert.ok(desc, `Expected resolveNodeId to resolve '${nid}' within its own root`);
                    resolvedScenarioIds.push(desc.id);
                    ctx.onEvent({
                        type: 'scenario_started',
                        runId: ctx.runId,
                        scenarioId: desc.id,
                        testItemId: desc.testItemId,
                        featureId: desc.featureId,
                        featureName: desc.featureName,
                        featureUri: desc.featureUri,
                        scenarioName: desc.scenarioName,
                        line: desc.line,
                        runtimeNodeId: desc.runtimeNodeId
                    });
                    ctx.onEvent({
                        type: 'scenario_finished',
                        runId: ctx.runId,
                        scenarioId: desc.id,
                        status: 'passed'
                    });
                    emitted += 2;
                }
                pytestCalls.push({
                    projectRootUri: ctx.projectRootUri
                        ? canonicalizeResourceUri(ctx.projectRootUri.toString())
                        : undefined,
                    targetUri: canonicalizeResourceUri(ctx.targetUri.toString()),
                    targetNodeIds: [...nodeIds],
                    resolvedScenarioIds
                });
                return { exitCode: 0, executionEventsEmitted: emitted };
            }
        };

        controllerSeq++;
        const disposables: vscode.Disposable[] = [];
        const adapterRegistry = new ExecutionAdapterRegistry(stubBehaveAdapter, [stubPytestAdapter]);
        const controller = new GherkinTestController(
            { subscriptions: disposables } as unknown as vscode.ExtensionContext,
            configService,
            `multi-root-pytest-scope-${Date.now()}-${controllerSeq}`,
            store,
            adapterRegistry,
            editorService
        );
        const priv = controller as any;

        try {
            await controller.indexFeatureFile(rootA.featUri);
            await controller.indexFeatureFile(rootB.featUri);
            await controller.indexFeatureFile(rootMonoA.featUri);
            await controller.indexFeatureFile(rootMonoB.featUri);
            await controller.indexFeatureFile(behaveFeatUri);

            await controller.applyPytestBddCollectionReport(folderA.uri, rootA.report);
            await controller.applyPytestBddCollectionReport(folderB.uri, rootB.report);
            await controller.applyPytestBddCollectionReport(vscode.Uri.file(dirMonoA), rootMonoA.report);
            await controller.applyPytestBddCollectionReport(vscode.Uri.file(dirMonoB), rootMonoB.report);

            const findScenario = (featUri: vscode.Uri, line: number): vscode.TestItem => {
                const fileItem = priv.controller.items.get(canonicalizeResourceUri(featUri.toString()));
                assert.ok(fileItem, `Expected file TestItem for ${featUri.fsPath}`);
                const item = priv.findItemByLineRecursive(fileItem, line);
                assert.ok(item, `Expected scenario TestItem at line ${line} in ${featUri.fsPath}`);
                return item;
            };

            const fileItemB = priv.controller.items.get(canonicalizeResourceUri(rootB.featUri.toString())) as vscode.TestItem;
            const scenA = findScenario(rootA.featUri, 2);
            const scenB = findScenario(rootB.featUri, 2);
            const scenBLogout = findScenario(rootB.featUri, 5);
            const scenMonoA = findScenario(rootMonoA.featUri, 2);
            const scenMonoB = findScenario(rootMonoB.featUri, 2);
            const scenBehave = findScenario(behaveFeatUri, 2);

            // 2a. Include B + Behave, Exclude A (same relative nodeid tests/test_login.py::test_login)
            const cts1 = new vscode.CancellationTokenSource();
            const ran1 = await priv.runHandler(new vscode.TestRunRequest([scenB, scenBehave], [scenA]), cts1.token, 'run');
            cts1.dispose();
            assert.strictEqual(ran1, true, 'Including B + Behave while excluding A must succeed');
            assert.strictEqual(pytestCalls.length, 1, 'Only B pytest target should run');
            assert.strictEqual(pytestCalls[0].projectRootUri, canonicalizeResourceUri(folderB.uri.toString()));
            assert.deepStrictEqual(pytestCalls[0].targetNodeIds, ['tests/test_login.py::test_login']);
            assert.strictEqual(behaveCalls.length, 1, 'Coexisting Behave target should run independently');
            assert.strictEqual(behaveCalls[0].targetUri, canonicalizeResourceUri(behaveFeatUri.toString()));

            const runB = store.getAllRuns().find(r => r.framework === 'pytest-bdd' && ResourceIdentity.areEqual(r.workspaceId, folderB.uri));
            assert.ok(runB, 'Inspector must record a pytest-bdd run scoped strictly to Root B');
            assert.strictEqual(runB.scenarios.length, 1);
            assert.strictEqual(
                canonicalizeResourceUri(runB.scenarios[0].featureUri ?? ''),
                canonicalizeResourceUri(rootB.featUri.toString())
            );
            assert.strictEqual(runB.scenarios[0].runtimeNodeId, 'tests/test_login.py::test_login');
            assert.strictEqual(
                store.getAllRuns().some(r => ResourceIdentity.areEqual(r.workspaceId, folderA.uri)),
                false,
                'Excluded Root A must have zero Inspector runs'
            );

            // 2b. Symmetry: Include A, Exclude B
            pytestCalls.length = 0;
            const cts2 = new vscode.CancellationTokenSource();
            const ran2 = await priv.runHandler(new vscode.TestRunRequest([scenA], [scenB]), cts2.token, 'run');
            cts2.dispose();
            assert.strictEqual(ran2, true, 'Including A while excluding B must succeed');
            assert.strictEqual(pytestCalls.length, 1);
            assert.strictEqual(pytestCalls[0].projectRootUri, canonicalizeResourceUri(folderA.uri.toString()));
            assert.deepStrictEqual(pytestCalls[0].targetNodeIds, ['tests/test_login.py::test_login']);

            const runA = store.getAllRuns().find(r => r.framework === 'pytest-bdd' && ResourceIdentity.areEqual(r.workspaceId, folderA.uri));
            assert.ok(runA, 'Inspector must record a pytest-bdd run scoped strictly to Root A');
            assert.notStrictEqual(
                getScenarioComparisonKey(runA.scenarios[0], runA),
                getScenarioComparisonKey(runB.scenarios[0], runB),
                'Inspector comparison keys must distinguish identical relative nodeids across Root A and Root B'
            );

            // 2c. Two sibling pytest-bdd projects inside ONE VS Code folder (mono/project-a and mono/project-b):
            //     Include mono/project-b while excluding mono/project-a, then run both and verify separate Inspector runs/keys
            pytestCalls.length = 0;
            const cts3 = new vscode.CancellationTokenSource();
            const ran3 = await priv.runHandler(new vscode.TestRunRequest([scenMonoB], [scenMonoA]), cts3.token, 'run');
            cts3.dispose();
            assert.strictEqual(ran3, true, 'Excluding sibling project-a inside one VS Code folder must leave project-b intact');
            assert.strictEqual(pytestCalls.length, 1);
            assert.strictEqual(pytestCalls[0].projectRootUri, canonicalizeResourceUri(vscode.Uri.file(dirMonoB).toString()));
            assert.deepStrictEqual(pytestCalls[0].targetNodeIds, ['tests/test_login.py::test_login']);

            pytestCalls.length = 0;
            const cts4 = new vscode.CancellationTokenSource();
            const ran4 = await priv.runHandler(new vscode.TestRunRequest([scenMonoA, scenMonoB]), cts4.token, 'run');
            cts4.dispose();
            assert.strictEqual(ran4, true);
            assert.strictEqual(pytestCalls.length, 2);
            const monoARootCanon = canonicalizeResourceUri(vscode.Uri.file(dirMonoA).toString());
            const monoBRootCanon = canonicalizeResourceUri(vscode.Uri.file(dirMonoB).toString());
            const runMonoA = store.getAllRuns().find(r => r.framework === 'pytest-bdd' && ResourceIdentity.areEqual(r.workspaceId, monoARootCanon));
            const runMonoB = store.getAllRuns().find(r => r.framework === 'pytest-bdd' && ResourceIdentity.areEqual(r.workspaceId, monoBRootCanon));
            assert.ok(runMonoA, 'Sibling mono/project-a must have its own project-scoped Inspector run');
            assert.ok(runMonoB, 'Sibling mono/project-b must have its own project-scoped Inspector run');
            assert.notStrictEqual(runMonoA.id, runMonoB.id, 'Sibling pytest projects in one VS Code folder must not merge into one batch');
            assert.notStrictEqual(
                getScenarioComparisonKey(runMonoA.scenarios[0], runMonoA),
                getScenarioComparisonKey(runMonoB.scenarios[0], runMonoB),
                'Sibling pytest projects in one VS Code folder must have distinct Inspector comparison keys'
            );
            assert.strictEqual(
                getComparableRuns(store.getAllRuns(), runMonoA).some(c => c.id === runMonoB.id),
                false,
                'Runs from sibling pytest roots in one VS Code folder must not be cross-compared'
            );

            // 2d. Exclusions inside B remove the excluded scenario and never reappear on rerunRun
            //     (and cross-project exclusions from A are never leaked into B's runOriginItems)
            pytestCalls.length = 0;
            const cts5 = new vscode.CancellationTokenSource();
            const ran5 = await priv.runHandler(new vscode.TestRunRequest([fileItemB], [scenA, scenBLogout]), cts5.token, 'run');
            cts5.dispose();
            assert.strictEqual(ran5, true);
            assert.strictEqual(pytestCalls.length, 1);
            assert.deepStrictEqual(pytestCalls[0].targetNodeIds, ['tests/test_login.py::test_login']);
            const excludedRunId = store.getLatestRun()!.id;
            const savedOrigin = priv.runOriginItems.get(excludedRunId);
            assert.ok(savedOrigin, 'Expected saved runOriginItems for Root B');
            assert.strictEqual(savedOrigin.excludedIds.has(scenBLogout.id), true, 'Root B exclusion must be retained for rerun');
            assert.strictEqual(savedOrigin.excludedIds.has(scenA.id), false, 'Root A exclusion must not leak into Root B runOriginItems');

            pytestCalls.length = 0;
            const rerunRes = await controller.rerunRun(excludedRunId);
            assert.strictEqual(rerunRes.executed, true);
            assert.strictEqual(pytestCalls.length, 1);
            assert.deepStrictEqual(
                pytestCalls[0].targetNodeIds,
                ['tests/test_login.py::test_login'],
                'Excluded scenario in Root B must not reappear when repeating the run'
            );
        } finally {
            controller.dispose();
            editorService.dispose();
            for (const d of disposables) {
                try { d.dispose(); } catch { /* ignore */ }
            }
            store.dispose();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
