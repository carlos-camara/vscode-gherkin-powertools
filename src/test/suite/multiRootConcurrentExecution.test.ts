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
    getComparableRuns
} from '../../executionInspector/models';
import { ResourceIdentity } from '../../utils/resourceIdentity';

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

suite('Multi-Root & Concurrent Execution Integration Suite (REL-008, CFG-004)', () => {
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
            frameworkKey: 'concurrent-synthetic',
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
});
