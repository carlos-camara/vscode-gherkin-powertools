import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import {
    activeExecutions,
    clearAllExecutionReservations,
    clearMemoryArgs,
    clearWorkspaceSessionArgs,
    setSessionExecutionArgs,
    snapshotExecutionAdditionalArgs
} from '../../execution';
import {
    ExecutionAdapter,
    ExecutionAdapterRegistry,
    ExecutionRunContext,
    ExecutionTargetResult
} from '../../executionInspector/adapter';
import { BEHAVE_CAPABILITIES, createBehaveExecutionAdapter } from '../../executionInspector/behaveAdapter';
import { createDefaultExecutionAdapterRegistry } from '../../executionInspector/defaultAdapters';
import {
    buildPytestExecutionArgv,
    createPytestBddExecutionAdapter
} from '../../executionInspector/pytestBddAdapter';
import { PYTEST_BDD_EXECUTION_CAPABILITIES } from '../../executionInspector/pytestOutcomes';
import { ExecutionResultStore } from '../../executionInspector/store';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { computeExecutionCounts } from '../../executionInspector/models';
import { resolveProjectFrameworkOwnership } from '../../frameworks/ownership';
import { collectPytestBddScenarios } from '../../frameworks/pytestBddCollection';
import { PytestBddEditorIntelligenceService } from '../../frameworks/pytestBddEditorService';
import { probePytestBddRuntimeReadiness } from '../../frameworks/pytestBddReadiness';
import { GherkinTestController } from '../../testController';
import { isCrossPlatformPathMismatch, isRemoteAuthorityUri, isVirtualWorkspaceUri } from '../../utils/remoteEnvironment';
import { ResourceIdentity } from '../../utils/resourceIdentity';
import { evaluateBehaveToolchain, evaluatePytestBddToolchain } from '../../utils/toolchainMatrix';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const FIXTURES_BASE = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd');
const COMMITTED_BEHAVE_DIR = path.join(FIXTURES_BASE, 'behave_project');
const COMMITTED_PYTEST_BDD_DIR = path.join(FIXTURES_BASE, 'pytest_bdd_project');

interface InterpreterProbeResult {
    readonly executable: string;
    readonly available: boolean;
    readonly pythonVersion?: string;
    readonly behaveVersion?: string;
    readonly pytestVersion?: string;
    readonly pytestBddVersion?: string;
}

function resolveCandidateExecutable(envVarName: string): string {
    const configured = process.env[envVarName]?.trim();
    if (configured && fs.existsSync(configured)) {
        return configured;
    }
    for (const candidate of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
        const res = cp.spawnSync(candidate, ['--version'], {
            encoding: 'utf8',
            shell: false,
            windowsHide: true,
            timeout: 8000,
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
        });
        if (res.status === 0) {
            return candidate;
        }
    }
    return process.platform === 'win32' ? 'python' : 'python3';
}

function probeInterpreter(executable: string): InterpreterProbeResult {
    const res = cp.spawnSync(
        executable,
        [
            '-c',
            [
                'import json, platform, importlib.metadata as md',
                'def ver(pkg):',
                '    try: return md.version(pkg)',
                '    except Exception: return None',
                'print(json.dumps({"python": platform.python_version(), "behave": ver("behave"), "pytest": ver("pytest"), "pytest_bdd": ver("pytest-bdd")}))'
            ].join('\n')
        ],
        {
            encoding: 'utf8',
            shell: false,
            windowsHide: true,
            timeout: 8000,
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
        }
    );
    if (res.status !== 0) {
        return { executable, available: false };
    }
    try {
        const parsed = JSON.parse((res.stdout || '').trim()) as {
            python?: string | null;
            behave?: string | null;
            pytest?: string | null;
            pytest_bdd?: string | null;
        };
        return {
            executable,
            available: true,
            pythonVersion: parsed.python || undefined,
            behaveVersion: parsed.behave || undefined,
            pytestVersion: parsed.pytest || undefined,
            pytestBddVersion: parsed.pytest_bdd || undefined
        };
    } catch {
        return { executable, available: false };
    }
}

function createVenvStubPython(rootDir: string, venvName: string): string {
    const exe =
        process.platform === 'win32'
            ? path.join(rootDir, venvName, 'Scripts', 'python.exe')
            : path.join(rootDir, venvName, 'bin', 'python');
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, '#!/usr/bin/env python3\n', 'utf8');
    return exe;
}

function createDeferred(): { readonly promise: Promise<void>; readonly resolve: () => void } {
    let resolve!: () => void;
    const promise = new Promise<void>(r => {
        resolve = r;
    });
    return { promise, resolve };
}

suite('Mixed Workspaces & Cross-Platform Python BDD Matrix Test Suite', () => {
    const tempDirs: string[] = [];
    const disposables: vscode.Disposable[] = [];
    let origFolders: readonly vscode.WorkspaceFolder[] | undefined;
    let origGetFolder: typeof vscode.workspace.getWorkspaceFolder;
    let origGetConfig: typeof vscode.workspace.getConfiguration;
    let origShowWarn: typeof vscode.window.showWarningMessage;
    let origShowError: typeof vscode.window.showErrorMessage;
    let configDiags: vscode.DiagnosticCollection;
    let controllerSeq = 0;

    function makeTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    function writeFile(root: string, relPath: string, content: string): string {
        const full = path.join(root, relPath);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
        return full;
    }

    setup(() => {
        clearAllExecutionReservations();
        clearMemoryArgs();
        origFolders = vscode.workspace.workspaceFolders;
        origGetFolder = vscode.workspace.getWorkspaceFolder;
        origGetConfig = vscode.workspace.getConfiguration;
        origShowWarn = vscode.window.showWarningMessage;
        origShowError = vscode.window.showErrorMessage;
        (vscode.window as unknown as { showWarningMessage: () => Promise<undefined> }).showWarningMessage = async () => undefined;
        (vscode.window as unknown as { showErrorMessage: () => Promise<undefined> }).showErrorMessage = async () => undefined;
        configDiags = vscode.languages.createDiagnosticCollection('mixed-platform-matrix-config');
    });

    teardown(() => {
        while (disposables.length > 0) {
            try {
                disposables.pop()!.dispose();
            } catch {
                // Ignore best-effort disposal errors
            }
        }
        Object.defineProperty(vscode.workspace, 'workspaceFolders', { value: origFolders, configurable: true });
        (vscode.workspace as unknown as { getWorkspaceFolder: typeof origGetFolder }).getWorkspaceFolder = origGetFolder;
        (vscode.workspace as unknown as { getConfiguration: typeof origGetConfig }).getConfiguration = origGetConfig;
        (vscode.window as unknown as { showWarningMessage: typeof origShowWarn }).showWarningMessage = origShowWarn;
        (vscode.window as unknown as { showErrorMessage: typeof origShowError }).showErrorMessage = origShowError;
        configDiags.dispose();
        clearAllExecutionReservations();
        clearMemoryArgs();
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            try {
                fs.rmSync(dir, { recursive: true, force: true });
            } catch {
                // Ignore best-effort cleanup
            }
        }
    });

    function mountDualWorkspace(folderA: vscode.WorkspaceFolder, folderB: vscode.WorkspaceFolder): void {
        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            value: [folderA, folderB],
            configurable: true
        });
        (vscode.workspace as unknown as { getWorkspaceFolder: (u: vscode.Uri) => vscode.WorkspaceFolder | undefined }).getWorkspaceFolder = (
            u: vscode.Uri
        ) => {
            if (ResourceIdentity.isUriUnderRoot(u, folderA.uri)) {
                return folderA;
            }
            if (ResourceIdentity.isUriUnderRoot(u, folderB.uri)) {
                return folderB;
            }
            return undefined;
        };
    }

    function createScopedConfigService(
        folderA: vscode.WorkspaceFolder,
        settingsA: Record<string, unknown>,
        folderB: vscode.WorkspaceFolder,
        settingsB: Record<string, unknown>
    ): ConfigurationService {
        (vscode.workspace as unknown as {
            getConfiguration: (_section?: string, scope?: vscode.ConfigurationScope | null) => unknown;
        }).getConfiguration = (_section?: string, scope?: vscode.ConfigurationScope | null) => {
            const uri =
                scope && typeof scope === 'object' && 'uri' in scope
                    ? (scope as vscode.WorkspaceFolder).uri
                    : (scope as vscode.Uri | undefined);
            const bag =
                uri && ResourceIdentity.isUriUnderRoot(uri, folderB.uri)
                    ? settingsB
                    : uri && ResourceIdentity.isUriUnderRoot(uri, folderA.uri)
                      ? settingsA
                      : {};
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

    test('Mixed Behave + pytest-bdd multi-root workspace isolates interpreters, arguments, ownership, and adapter routing', () => {
        const tmpRoot = makeTempDir('gpt-mixed-isolation-');
        const behaveDir = path.join(tmpRoot, 'behave-service');
        const pytestDir = path.join(tmpRoot, 'pytest-service');
        fs.mkdirSync(path.join(behaveDir, 'features', 'steps'), { recursive: true });
        fs.mkdirSync(path.join(pytestDir, 'features'), { recursive: true });
        fs.mkdirSync(path.join(pytestDir, 'tests'), { recursive: true });

        const behaveFeat = vscode.Uri.file(
            writeFile(behaveDir, 'features/orders.feature', 'Feature: Orders\n  Scenario: Place order\n    Given valid cart\n')
        );
        const pytestFeat = vscode.Uri.file(
            writeFile(pytestDir, 'features/orders.feature', 'Feature: Orders\n  Scenario: Place order\n    Given valid cart\n')
        );
        const behavePy = createVenvStubPython(behaveDir, '.venv-behave');
        const pytestPy = createVenvStubPython(pytestDir, '.venv-pytest');

        const folderBehave: vscode.WorkspaceFolder = { uri: vscode.Uri.file(behaveDir), name: 'behave-service', index: 0 };
        const folderPytest: vscode.WorkspaceFolder = { uri: vscode.Uri.file(pytestDir), name: 'pytest-service', index: 1 };
        mountDualWorkspace(folderBehave, folderPytest);

        const configService = createScopedConfigService(
            folderBehave,
            {
                framework: 'behave',
                'behave.localExecutable': behavePy,
                'behave.additionalArguments': ['--tags=@behave_only', '--no-capture']
            },
            folderPytest,
            {
                framework: 'pytest-bdd',
                'pytest.pythonInterpreter': pytestPy,
                'pytest.additionalArguments': ['-m', 'pytest_only', '-v']
            }
        );

        // Set session args on both roots for distinct frameworks and confirm zero cross-framework leakage
        setSessionExecutionArgs(folderBehave.uri, ['--stage=qa'], 'behave');
        setSessionExecutionArgs(folderPytest.uri, ['-k', 'checkout'], 'pytest-bdd');

        try {
            const behaveOwnership = resolveProjectFrameworkOwnership({
                projectRootCanonicalUri: folderBehave.uri.toString(),
                explicitFramework: 'behave'
            });
            const pytestOwnership = resolveProjectFrameworkOwnership({
                projectRootCanonicalUri: folderPytest.uri.toString(),
                explicitFramework: 'pytest-bdd'
            });
            assert.strictEqual(behaveOwnership.status, 'resolved');
            assert.strictEqual(behaveOwnership.frameworkId, 'behave');
            assert.strictEqual(pytestOwnership.status, 'resolved');
            assert.strictEqual(pytestOwnership.frameworkId, 'pytest-bdd');

            const behaveArgs = snapshotExecutionAdditionalArgs(behaveFeat, configService, 'behave', folderBehave);
            const pytestArgs = snapshotExecutionAdditionalArgs(pytestFeat, configService, 'pytest-bdd', folderPytest);
            assert.deepStrictEqual(behaveArgs, ['--stage=qa']);
            assert.deepStrictEqual(pytestArgs, ['-k', 'checkout']);
            assert.strictEqual(behaveArgs.includes('checkout'), false);
            assert.strictEqual(pytestArgs.includes('--stage=qa'), false);

            const effectivePytest = configService.getEffectivePytestConfig(pytestFeat);
            assert.strictEqual(effectivePytest.pythonInterpreter, pytestPy);
            assert.deepStrictEqual(effectivePytest.additionalArguments, ['-m', 'pytest_only', '-v']);

            const registry = createDefaultExecutionAdapterRegistry({ extensionPath: REPO_ROOT });
            assert.ok(registry.resolveByFrameworkKey('behave'));
            assert.ok(registry.resolveByFrameworkKey('pytest-bdd'));
            assert.notStrictEqual(
                registry.resolveByFrameworkKey('behave')?.id,
                registry.resolveByFrameworkKey('pytest-bdd')?.id
            );
        } finally {
            clearWorkspaceSessionArgs(folderBehave.uri);
            clearWorkspaceSessionArgs(folderPytest.uri);
        }
    });

    test('Simultaneous concurrent Behave + pytest-bdd runs isolate cancellation on one root without disturbing the sibling root', async () => {
        const tmpRoot = makeTempDir('gpt-mixed-concurrent-');
        const behaveDir = path.join(tmpRoot, 'root-behave');
        const pytestDir = path.join(tmpRoot, 'root-pytest');
        const behaveFeat = vscode.Uri.file(
            writeFile(
                behaveDir,
                'features/checkout.feature',
                'Feature: Behave Checkout\n  Scenario: Pay by card\n    Given a valid card\n    Then payment clears\n'
            )
        );
        const pytestFeat = vscode.Uri.file(
            writeFile(
                pytestDir,
                'features/checkout.feature',
                'Feature: Pytest Checkout\n  Scenario: Pay by wallet\n    Given a funded wallet\n    Then wallet payment clears\n'
            )
        );

        const folderBehave: vscode.WorkspaceFolder = { uri: vscode.Uri.file(behaveDir), name: 'root-behave', index: 0 };
        const folderPytest: vscode.WorkspaceFolder = { uri: vscode.Uri.file(pytestDir), name: 'root-pytest', index: 1 };
        mountDualWorkspace(folderBehave, folderPytest);

        const configService = createScopedConfigService(
            folderBehave,
            { framework: 'behave', 'behave.additionalArguments': ['--tags=@behave'] },
            folderPytest,
            { framework: 'pytest-bdd', 'pytest.additionalArguments': ['-m', 'wallet'] }
        );

        const behaveStarted = createDeferred();
        const pytestStarted = createDeferred();
        const allowBehaveFinish = createDeferred();
        let pytestCancelled = false;
        let behaveCancelled = false;
        const observedArgs = new Map<string, readonly string[]>();

        const syntheticBehaveAdapter: ExecutionAdapter = {
            id: 'Behave',
            displayName: 'Behave',
            frameworkKey: 'behave',
            capabilities: BEHAVE_CAPABILITIES,
            supportsWorkspace: uri => ResourceIdentity.isUriUnderRoot(uri, folderBehave.uri),
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                observedArgs.set('behave', ctx.additionalArgs ?? []);
                const sc = ctx.resolveScenario(2, 'Pay by card')!;
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: sc.id,
                    testItemId: sc.testItemId,
                    featureId: sc.featureId,
                    featureName: sc.featureName,
                    featureUri: sc.featureUri,
                    scenarioName: sc.scenarioName,
                    line: sc.line,
                    timestamp: 5000
                });
                ctx.token.onCancellationRequested(() => {
                    behaveCancelled = true;
                });
                behaveStarted.resolve();
                await allowBehaveFinish.promise;
                ctx.onEvent({
                    type: 'step_finished',
                    runId: ctx.runId,
                    scenarioId: sc.id,
                    stepId: `${sc.id}#step:0`,
                    index: 0,
                    keyword: 'Given',
                    text: 'a valid card',
                    status: 'passed',
                    durationMs: 12,
                    endTime: 5012
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: sc.id,
                    status: 'passed',
                    durationMs: 12,
                    endTime: 5012
                });
                return { exitCode: 0, executionEventsEmitted: 3 };
            }
        };

        const syntheticPytestAdapter: ExecutionAdapter = {
            id: 'pytest-bdd',
            displayName: 'pytest-bdd',
            frameworkKey: 'pytest-bdd',
            capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
            supportsWorkspace: uri => ResourceIdentity.isUriUnderRoot(uri, folderPytest.uri),
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                observedArgs.set('pytest-bdd', ctx.additionalArgs ?? []);
                const sc = ctx.resolveScenario(2, 'Pay by wallet')!;
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: sc.id,
                    testItemId: sc.testItemId,
                    featureId: sc.featureId,
                    featureName: sc.featureName,
                    featureUri: sc.featureUri,
                    scenarioName: sc.scenarioName,
                    line: sc.line,
                    timestamp: 5005
                });
                pytestStarted.resolve();
                await new Promise<void>(resolve => {
                    if (ctx.token.isCancellationRequested) {
                        pytestCancelled = true;
                        resolve();
                        return;
                    }
                    ctx.token.onCancellationRequested(() => {
                        pytestCancelled = true;
                        resolve();
                    });
                });
                return { exitCode: null, executionEventsEmitted: 1 };
            }
        };

        const store = new ExecutionResultStore({ maxCompletedRuns: 10 });
        disposables.push(store);
        const registry = new ExecutionAdapterRegistry(syntheticBehaveAdapter, [
            syntheticBehaveAdapter,
            syntheticPytestAdapter
        ]);

        controllerSeq++;
        const ctxSubs: vscode.Disposable[] = [];
        const controller = new GherkinTestController(
            { subscriptions: ctxSubs } as unknown as vscode.ExtensionContext,
            configService,
            `mixed-conc-${Date.now()}-${controllerSeq}`,
            store,
            registry
        );
        disposables.push(controller, ...ctxSubs);

        await controller.indexFeatureFile(behaveFeat);
        await controller.indexFeatureFile(pytestFeat);

        const priv = controller as unknown as {
            controller: vscode.TestController;
            runHandler: (req: vscode.TestRunRequest, token: vscode.CancellationToken, mode: 'run') => Promise<boolean>;
        };
        const behaveFileItem = priv.controller.items.get(ResourceIdentity.getCanonicalUriString(behaveFeat))!;
        const pytestFileItem = priv.controller.items.get(ResourceIdentity.getCanonicalUriString(pytestFeat))!;
        assert.ok(behaveFileItem && pytestFileItem);

        const behaveCts = new vscode.CancellationTokenSource();
        const pytestCts = new vscode.CancellationTokenSource();
        disposables.push(behaveCts, pytestCts);

        const runBehavePromise = priv.runHandler(new vscode.TestRunRequest([behaveFileItem]), behaveCts.token, 'run');
        const runPytestPromise = priv.runHandler(new vscode.TestRunRequest([pytestFileItem]), pytestCts.token, 'run');

        await Promise.all([behaveStarted.promise, pytestStarted.promise]);

        // Cancel ONLY the pytest-bdd run while Behave is still running
        pytestCts.cancel();
        await runPytestPromise;

        assert.strictEqual(pytestCancelled, true, 'Cancelled pytest-bdd run must receive cancellation signal');
        assert.strictEqual(behaveCancelled, false, 'Sibling Behave run must NOT be cancelled');

        // Let Behave complete cleanly
        allowBehaveFinish.resolve();
        await runBehavePromise;

        assert.strictEqual(activeExecutions.size, 0, 'All execution reservations must be released after concurrent runs');
        assert.deepStrictEqual(observedArgs.get('behave'), ['--tags=@behave']);
        assert.deepStrictEqual(observedArgs.get('pytest-bdd'), ['-m', 'wallet']);

        const runs = store.getAllRuns();
        const behaveRun = runs.find(r => r.framework === 'Behave');
        const pytestRun = runs.find(r => r.framework === 'pytest-bdd');
        assert.ok(behaveRun, 'Behave run must be recorded in shared store');
        assert.ok(pytestRun, 'pytest-bdd run must be recorded in shared store');
        assert.strictEqual(behaveRun!.status, 'passed');
        assert.strictEqual(computeExecutionCounts(behaveRun!).passed, 1);
        assert.strictEqual(pytestRun!.status, 'cancelled');
        assert.strictEqual(computeExecutionCounts(pytestRun!).cancelled, 1);
        assert.notStrictEqual(behaveRun!.workspaceId, pytestRun!.workspaceId);
    });

    test('Unicode and space paths work end-to-end across static pytest-bdd indexing, argv construction, and real pytest execution', async function () {
        this.timeout(25000);
        const tmpRoot = makeTempDir('gpt-unicode-matrix-');
        const unicodeRoot = path.join(tmpRoot, 'proyectos', 'módulo café 日本語', 'bdd suite');
        const featureContent = [
            'Feature: Facturación Internacional',
            '  Scenario: Cobro en estación central',
            '    Given un cliente "José" en "東京"',
            '    Then el cobro finaliza',
            ''
        ].join('\r\n');
        const featPath = writeFile(unicodeRoot, 'features/cobro café.feature', featureContent);
        writeFile(unicodeRoot, 'pyproject.toml', '[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n');
        writeFile(
            unicodeRoot,
            'tests/test_unicode_bdd.py',
            [
                'from types import SimpleNamespace',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", name="Facturación Internacional")`,
                'def test_cobro_unicode():',
                '    assert "café" == "café"',
                'test_cobro_unicode.__scenario__ = SimpleNamespace(feature=FEATURE, name="Cobro en estación central", line_number=2)',
                ''
            ].join('\n')
        );
        // Also write a static pytest-bdd module for zero-execution binding/step indexing
        writeFile(
            unicodeRoot,
            'tests/test_static_bindings.py',
            [
                'from pytest_bdd import given, then, scenario',
                '@scenario("../features/cobro café.feature", "Cobro en estación central")',
                'def test_static_unicode():',
                '    pass',
                '@given(\'un cliente "José" en "東京"\')',
                'def step_client():',
                '    pass',
                '@then("el cobro finaliza")',
                'def step_finish():',
                '    pass',
                ''
            ].join('\n')
        );

        const rootUri = vscode.Uri.file(unicodeRoot);
        const featUri = vscode.Uri.file(featPath);
        assert.strictEqual(ResourceIdentity.isUriUnderRoot(featUri, rootUri), true);
        assert.strictEqual(ResourceIdentity.areEqual(featUri, featPath), true);
        assert.strictEqual(
            ResourceIdentity.getRelativePath(featUri, rootUri),
            'features/cobro café.feature'
        );

        // Static zero-execution binding & step resolution on Unicode path
        const editorService = new PytestBddEditorIntelligenceService();
        disposables.push(editorService);
        const state = await editorService.getOrBuildSnapshot(rootUri);
        assert.ok(state, 'Static pytest-bdd project state should build cleanly on Unicode + space paths');
        assert.strictEqual(state!.hasPytestBddEvidence, true, 'Static pytest-bdd evidence must be detected on Unicode paths');
        assert.ok(
            state!.bindingGraph.bindings.length >= 1,
            `Expected static Unicode bindings to be resolved, got ${state!.bindingGraph.bindings.length}`
        );
        assert.ok(
            state!.moduleSourcesByCanonicalUri.size >= 1,
            `Expected static Unicode Python step modules to be indexed, got ${state!.moduleSourcesByCanonicalUri.size}`
        );

        // Argv validation on Unicode nodeid
        const nodeid = 'tests/test_unicode_bdd.py::test_cobro_unicode';
        const argvRes = buildPytestExecutionArgv({ nodeIds: [nodeid] });
        assert.strictEqual(argvRes.ok, true);
        if (argvRes.ok) {
            assert.strictEqual(argvRes.args[argvRes.args.length - 1], nodeid);
        }

        // Live pytest execution on real Unicode host directory when pytest is available
        const pytestExe = resolveCandidateExecutable('GHERKIN_PT_PYTEST_BDD_PYTHON');
        const probe = probeInterpreter(pytestExe);
        if (!probe.available || !probe.pytestVersion) {
            return;
        }

        const adapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: pytestExe,
            isWorkspaceTrustedOverride: true
        });
        const store = new ExecutionResultStore();
        disposables.push(store);
        const runId = 'unicode-pytest-real-1';
        store.applyEvent({
            type: 'run_started',
            runId,
            name: 'Unicode pytest-bdd run',
            framework: 'pytest-bdd',
            mode: 'run',
            workspaceId: rootUri.toString(),
            capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
            totalSelected: 1,
            timestamp: Date.now()
        });

        const cts = new vscode.CancellationTokenSource();
        disposables.push(cts);
        const result = await adapter.runTarget({
            runId,
            targetUri: featUri,
            projectRootUri: rootUri,
            targetNodeIds: [nodeid],
            configService: { getEffectivePytestConfig: () => undefined } as unknown as ConfigurationService,
            token: cts.token,
            resolveScenario: () => undefined,
            resolveNodeId: nid => ({
                id: `${featUri.toString()}#scenario:2`,
                testItemId: `${featUri.toString()}#scenario:2`,
                featureId: `${featUri.toString()}#feature`,
                featureName: 'Facturación Internacional',
                featureUri: featUri.toString(),
                scenarioId: `${featUri.toString()}#scenario:2`,
                scenarioName: 'Cobro en estación central',
                isOutlineExample: false,
                runtimeNodeId: nid,
                line: 2
            }),
            onOutput: text => store.applyEvent({ type: 'output_appended', runId, text }),
            onEventBatch: evs => store.applyEventBatch(evs),
            onEvent: ev => store.applyEvent(ev)
        });
        store.applyEvent({ type: 'run_finished', runId, timestamp: Date.now() });

        assert.strictEqual(result.exitCode, 0, `Expected real pytest exit 0 on Unicode cwd, got ${result.exitCode}`);
        const snap = buildInspectorSnapshot(store);
        assert.strictEqual(snap.selectedRun?.counts.passed, 1);
        assert.strictEqual(snap.selectedRun?.scenarios[0]?.featureUri, featUri.toString());
    });

    test('Missing runtime or broken interpreter fails cleanly with actionable diagnostics without affecting sibling roots', async () => {
        const tmpRoot = makeTempDir('gpt-missing-runtime-');
        const featPath = writeFile(tmpRoot, 'features/smoke.feature', 'Feature: Smoke\n  Scenario: Check\n    Given ok\n');
        const rootUri = vscode.Uri.file(tmpRoot);
        const featUri = vscode.Uri.file(featPath);
        const missingExe = path.join(
            tmpRoot,
            'nonexistent-venv',
            process.platform === 'win32' ? 'Scripts\\python.exe' : 'bin/python'
        );

        // 1. Readiness probe reports missing/invalid interpreter cleanly
        const readiness = await probePytestBddRuntimeReadiness(rootUri, {
            explicitInterpreter: missingExe,
            allowPathFallback: false
        });
        assert.strictEqual(readiness.ready, false);
        assert.ok(readiness.message.length > 0);

        // 2. Collection bridge fails cleanly with zero silent fallback
        const collection = await collectPytestBddScenarios({
            trusted: true,
            projectRootUri: rootUri,
            extensionPath: REPO_ROOT,
            explicitInterpreter: missingExe,
            allowPathFallback: false,
            isWorkspaceTrustedOverride: true
        });
        assert.strictEqual(collection.ok, false);
        assert.strictEqual(collection.report?.items.length ?? 0, 0);

        // 3. Execution adapter aborts cleanly before spawning with structured diagnostic
        const diagnostics: Array<{ kind: string; message: string }> = [];
        const adapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: missingExe,
            allowPathFallback: false,
            isWorkspaceTrustedOverride: true
        });
        const cts = new vscode.CancellationTokenSource();
        disposables.push(cts);
        const execRes = await adapter.runTarget({
            runId: 'missing-runtime-1',
            targetUri: featUri,
            projectRootUri: rootUri,
            targetNodeIds: ['tests/test_smoke.py::test_check'],
            configService: { getEffectivePytestConfig: () => undefined } as unknown as ConfigurationService,
            token: cts.token,
            resolveScenario: () => undefined,
            onOutput: () => {},
            onEvent: () => {},
            onDiagnostic: d => diagnostics.push(d)
        });
        assert.strictEqual(execRes.abortedBeforeStart, true);
        assert.strictEqual(execRes.exitCode, null);
        assert.ok(diagnostics.length >= 1, 'Missing interpreter must emit an actionable startup diagnostic');
        assert.strictEqual(activeExecutions.size, 0);
    });

    test('Remote and virtual workspace boundaries enforce declared support truthfully for both Behave and pytest-bdd', async () => {
        // 1. Manifest truthfully declares workspace host + limited virtual/untrusted, never browser execution
        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
        assert.deepStrictEqual(pkg.extensionKind, ['workspace']);
        assert.strictEqual(pkg.capabilities?.virtualWorkspaces?.supported, 'limited');
        assert.strictEqual(pkg.capabilities?.untrustedWorkspaces?.supported, 'limited');
        assert.strictEqual(pkg.browser, undefined);

        // 2. Virtual workspace (vscode-vfs://) blocks pytest-bdd readiness, collection, run, and debug with 0 spawns
        const vfsRoot = vscode.Uri.parse('vscode-vfs://github/acme/bdd-repo');
        const vfsFeat = vscode.Uri.parse('vscode-vfs://github/acme/bdd-repo/features/auth.feature');
        assert.strictEqual(isVirtualWorkspaceUri(vfsRoot), true);
        assert.strictEqual(isVirtualWorkspaceUri(vfsFeat), true);

        let spawnCount = 0;
        const countingSpawn = (() => {
            spawnCount++;
            throw new Error('Must never spawn process on virtual workspace');
        }) as unknown as typeof cp.spawn;

        const vfsReadiness = await probePytestBddRuntimeReadiness(vfsRoot, {
            spawnFn: countingSpawn
        });
        assert.strictEqual(vfsReadiness.ready, false);
        assert.strictEqual(vfsReadiness.spawnedProcess, false);

        const vfsCollection = await collectPytestBddScenarios({
            trusted: true,
            projectRootUri: vfsRoot,
            extensionPath: REPO_ROOT,
            isWorkspaceTrustedOverride: true,
            spawnFn: countingSpawn
        });
        assert.strictEqual(vfsCollection.ok, false);
        assert.strictEqual(vfsCollection.status, 'unavailable_host');
        assert.strictEqual(vfsCollection.spawnedProcess, false);

        const vfsAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            isWorkspaceTrustedOverride: true,
            isPythonDebuggerAvailableOverride: true,
            spawnFn: countingSpawn
        });
        const cts = new vscode.CancellationTokenSource();
        disposables.push(cts);
        const vfsRun = await vfsAdapter.runTarget({
            runId: 'vfs-run-1',
            targetUri: vfsFeat,
            projectRootUri: vfsRoot,
            targetNodeIds: ['tests/test_auth.py::test_login'],
            configService: { getEffectivePytestConfig: () => undefined } as unknown as ConfigurationService,
            token: cts.token,
            resolveScenario: () => undefined,
            onOutput: () => {},
            onEvent: () => {}
        });
        assert.strictEqual(vfsRun.abortedBeforeStart, true);

        const vfsDebug = await vfsAdapter.debugTarget({
            runId: 'vfs-debug-1',
            targetUri: vfsFeat,
            projectRootUri: vfsRoot,
            targetNodeIds: ['tests/test_auth.py::test_login'],
            configService: { getEffectivePytestConfig: () => undefined } as unknown as ConfigurationService,
            token: cts.token,
            resolveScenario: () => undefined,
            onOutput: () => {},
            onEvent: () => {}
        });
        assert.strictEqual(vfsDebug.abortedBeforeStart, true);
        assert.strictEqual(spawnCount, 0, 'Virtual workspace must never spawn any child process');

        // 3. Remote authorities preserve isolation and reject Windows drive paths targeting POSIX remote URIs
        const sshRootA = vscode.Uri.parse('vscode-remote://ssh-remote+host-a/srv/my%20suite');
        const sshRootB = vscode.Uri.parse('vscode-remote://ssh-remote+host-b/srv/my%20suite');
        const wslFeat = vscode.Uri.parse('vscode-remote://wsl+Ubuntu/home/dev/bdd%20suite/features/login.feature');
        assert.strictEqual(isRemoteAuthorityUri(sshRootA), true);
        assert.strictEqual(isVirtualWorkspaceUri(sshRootA), false);
        assert.strictEqual(ResourceIdentity.areEqual(sshRootA, sshRootB), false);
        assert.strictEqual(
            isCrossPlatformPathMismatch('C:\\Users\\dev\\.venv\\Scripts\\python.exe', wslFeat, 'win32', undefined),
            true
        );
        assert.strictEqual(
            isCrossPlatformPathMismatch('/home/dev/.venv/bin/python', wslFeat, 'linux', 'wsl'),
            false
        );
    });

    test('Live committed fixtures matrix: runs real Behave and pytest-bdd fixtures with isolated interpreters when provisioned', async function () {
        this.timeout(45000);

        const behaveExe = resolveCandidateExecutable('GHERKIN_PT_BEHAVE_PYTHON');
        const pytestExe = resolveCandidateExecutable('GHERKIN_PT_PYTEST_BDD_PYTHON');
        const behaveProbe = probeInterpreter(behaveExe);
        const pytestProbe = probeInterpreter(pytestExe);

        // Verify live toolchain evaluation whenever tools are installed on this host/CI runner
        if (behaveProbe.available && behaveProbe.behaveVersion) {
            const behaveEval = evaluateBehaveToolchain({
                pythonVersion: behaveProbe.pythonVersion,
                behaveVersion: behaveProbe.behaveVersion,
                offline: true
            });
            assert.strictEqual(
                behaveEval.supported,
                true,
                `Installed Behave toolchain must satisfy compatibility matrix (${behaveProbe.pythonVersion} / behave ${behaveProbe.behaveVersion}): ${behaveEval.message}`
            );
        }

        if (pytestProbe.available && pytestProbe.pytestVersion && pytestProbe.pytestBddVersion) {
            const pytestEval = evaluatePytestBddToolchain({
                pythonVersion: pytestProbe.pythonVersion,
                pytestVersion: pytestProbe.pytestVersion,
                pytestBddVersion: pytestProbe.pytestBddVersion,
                offline: true
            });
            assert.strictEqual(
                pytestEval.supported,
                true,
                `Installed pytest-bdd toolchain must satisfy compatibility matrix (${pytestProbe.pythonVersion} / pytest ${pytestProbe.pytestVersion} / pytest-bdd ${pytestProbe.pytestBddVersion}): ${pytestEval.message}`
            );
        }

        const matrixTier = process.env.GHERKIN_PT_MATRIX_TIER?.trim();
        if (matrixTier) {
            // Inside CI matrix jobs, BOTH isolated interpreters MUST be provisioned with matching packages
            assert.ok(
                behaveProbe.available && behaveProbe.behaveVersion,
                `CI matrix tier '${matrixTier}' requires Behave in GHERKIN_PT_BEHAVE_PYTHON (${behaveExe})`
            );
            assert.ok(
                pytestProbe.available && pytestProbe.pytestVersion && pytestProbe.pytestBddVersion,
                `CI matrix tier '${matrixTier}' requires pytest + pytest-bdd in GHERKIN_PT_PYTEST_BDD_PYTHON (${pytestExe})`
            );
            assert.notStrictEqual(
                behaveExe,
                pytestExe,
                'CI matrix jobs must exercise distinct Behave and pytest-bdd interpreter paths'
            );
        }

        const store = new ExecutionResultStore({ maxCompletedRuns: 10 });
        disposables.push(store);

        const runBehaveFixture = async (): Promise<boolean> => {
            if (!behaveProbe.available || !behaveProbe.behaveVersion) {
                return false;
            }
            const behaveRootUri = vscode.Uri.file(COMMITTED_BEHAVE_DIR);
            const behaveFeatUri = vscode.Uri.file(path.join(COMMITTED_BEHAVE_DIR, 'features', 'core_parity.feature'));
            const behaveFolder: vscode.WorkspaceFolder = { uri: behaveRootUri, name: 'behave_project', index: 0 };
            const adapter = createBehaveExecutionAdapter();
            const runId = 'live-matrix-behave-1';
            const cts = new vscode.CancellationTokenSource();
            disposables.push(cts);

            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Live Behave Matrix Fixture',
                framework: 'Behave',
                mode: 'run',
                workspaceId: behaveRootUri.toString(),
                workspaceName: 'behave_project',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: Date.now()
            });

            const behaveConfig = {
                getConfiguration: () => ({
                    behave: {
                        localExecutable: behaveExe,
                        execution: { executable: behaveExe, arguments: ['-m', 'behave'] },
                        additionalArguments: ['--tags=@passing']
                    }
                })
            } as unknown as ConfigurationService;

            const prevGetFolder = vscode.workspace.getWorkspaceFolder;
            const prevAsRel = vscode.workspace.asRelativePath;
            (vscode.workspace as unknown as { getWorkspaceFolder: (u: vscode.Uri) => vscode.WorkspaceFolder | undefined }).getWorkspaceFolder = (
                u: vscode.Uri
            ) => (ResourceIdentity.isUriUnderRoot(u, behaveRootUri) ? behaveFolder : prevGetFolder(u));
            (vscode.workspace as unknown as { asRelativePath: (u: vscode.Uri | string, include?: boolean) => string }).asRelativePath = (
                u: vscode.Uri | string,
                include?: boolean
            ) => {
                if (typeof u !== 'string' && ResourceIdentity.isUriUnderRoot(u, behaveRootUri)) {
                    return path.relative(COMMITTED_BEHAVE_DIR, u.fsPath).replace(/\\/g, '/');
                }
                return prevAsRel(u, include);
            };

            let behaveOut = '';
            try {
                const res = await adapter.runTarget({
                    runId,
                    targetUri: behaveFeatUri,
                    workspaceFolder: behaveFolder,
                    configService: behaveConfig,
                    additionalArgs: ['--tags=@passing'],
                    token: cts.token,
                    resolveScenario: (line, name) => ({
                        id: `${behaveFeatUri.toString()}#scenario:${line ?? 1}`,
                        testItemId: `${behaveFeatUri.toString()}#scenario:${line ?? 1}`,
                        featureId: `${behaveFeatUri.toString()}#feature`,
                        featureName: 'Core BDD Parity',
                        featureUri: behaveFeatUri.toString(),
                        scenarioId: `${behaveFeatUri.toString()}#scenario:${line ?? 1}`,
                        scenarioName: name || 'Behave Scenario',
                        isOutlineExample: false,
                        line
                    }),
                    onOutput: text => {
                        behaveOut += text;
                        store.applyEvent({ type: 'output_appended', runId, text });
                    },
                    onEvent: ev => store.applyEvent(ev)
                });
                store.applyEvent({ type: 'run_finished', runId, timestamp: Date.now() });
                assert.strictEqual(res.exitCode, 0, `Real committed Behave @passing fixture must exit 0. Output:\n${behaveOut}`);
                const run = store.getRun(runId)!;
                assert.ok(computeExecutionCounts(run).passed >= 1, 'Real Behave fixture must record passing scenarios');
                return true;
            } finally {
                (vscode.workspace as unknown as { getWorkspaceFolder: typeof prevGetFolder }).getWorkspaceFolder = prevGetFolder;
                (vscode.workspace as unknown as { asRelativePath: typeof prevAsRel }).asRelativePath = prevAsRel;
            }
        };

        const runPytestBddFixture = async (): Promise<boolean> => {
            if (!pytestProbe.available || !pytestProbe.pytestVersion) {
                return false;
            }
            const pytestRootUri = vscode.Uri.file(COMMITTED_PYTEST_BDD_DIR);
            if (!pytestProbe.pytestBddVersion) {
                // Local host without pytest-bdd installed: assert truthful missing_pytest_bdd readiness
                const readiness = await probePytestBddRuntimeReadiness(pytestRootUri, {
                    explicitInterpreter: pytestExe,
                    allowPathFallback: false
                });
                assert.strictEqual(readiness.ready, false);
                assert.strictEqual(readiness.reasonCode, 'missing_pytest_bdd');
                return false;
            }

            const sentinelDir = makeTempDir('gpt-matrix-sentinel-');
            const sentinelFile = path.join(sentinelDir, 'ordinary_sentinel.flag');
            const prevSentinel = process.env.GPT_ORDINARY_SENTINEL_FILE;
            process.env.GPT_ORDINARY_SENTINEL_FILE = sentinelFile;

            try {
                // 1. Real trusted collection via bundled vscode_pytest_bdd_collector.py
                const collected = await collectPytestBddScenarios({
                    trusted: true,
                    projectRootUri: pytestRootUri,
                    extensionPath: REPO_ROOT,
                    explicitInterpreter: pytestExe,
                    allowPathFallback: false,
                    isWorkspaceTrustedOverride: true
                });
                assert.strictEqual(
                    collected.ok,
                    true,
                    `Real pytest-bdd collection must succeed on committed fixture: ${collected.message}`
                );
                const report = collected.report!;
                assert.ok(report, 'Collection report must be present on ok status');
                assert.ok(report.items.length >= 5, `Expected >=5 collected BDD scenarios, got ${report.items.length}`);
                assert.ok(report.ordinaryPytestItemCount >= 1, 'Ordinary non-BDD pytest sentinel must be counted separately');
                assert.strictEqual(
                    report.items.some(s => s.nodeid.includes('test_ordinary_sentinel')),
                    false,
                    'Ordinary pytest sentinel must never appear in collected BDD inventory'
                );

                // 2. Execute passing subset via PytestBddExecutionAdapter into the shared store
                const passingNodeIds = report.items
                    .filter(s => s.tags.includes('@passing') || s.tags.includes('passing'))
                    .map(s => s.nodeid);
                assert.ok(passingNodeIds.length >= 1, 'Committed pytest-bdd fixture must have @passing scenarios');

                const adapter = createPytestBddExecutionAdapter({
                    extensionPath: REPO_ROOT,
                    explicitInterpreter: pytestExe,
                    allowPathFallback: false,
                    isWorkspaceTrustedOverride: true
                });
                const runId = 'live-matrix-pytest-bdd-1';
                const featUri = vscode.Uri.file(path.join(COMMITTED_PYTEST_BDD_DIR, 'features', 'core_parity.feature'));
                const cts = new vscode.CancellationTokenSource();
                disposables.push(cts);

                store.applyEvent({
                    type: 'run_started',
                    runId,
                    name: 'Live pytest-bdd Matrix Fixture',
                    framework: 'pytest-bdd',
                    mode: 'run',
                    workspaceId: pytestRootUri.toString(),
                    workspaceName: 'pytest_bdd_project',
                    capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
                    totalSelected: passingNodeIds.length,
                    timestamp: Date.now()
                });

                const execRes = await adapter.runTarget({
                    runId,
                    targetUri: featUri,
                    projectRootUri: pytestRootUri,
                    targetNodeIds: passingNodeIds,
                    configService: { getEffectivePytestConfig: () => undefined } as unknown as ConfigurationService,
                    token: cts.token,
                    resolveScenario: () => undefined,
                    resolveNodeId: nid => ({
                        id: `${featUri.toString()}::node:${nid}`,
                        testItemId: `${featUri.toString()}::node:${nid}`,
                        featureId: `${featUri.toString()}#feature`,
                        featureName: 'Core BDD Parity',
                        featureUri: featUri.toString(),
                        scenarioId: `${featUri.toString()}::node:${nid}`,
                        scenarioName: nid,
                        isOutlineExample: false,
                        runtimeNodeId: nid
                    }),
                    onOutput: text => store.applyEvent({ type: 'output_appended', runId, text }),
                    onEventBatch: evs => store.applyEventBatch(evs),
                    onEvent: ev => store.applyEvent(ev)
                });
                store.applyEvent({ type: 'run_finished', runId, timestamp: Date.now() });

                assert.strictEqual(execRes.exitCode, 0, 'Real committed pytest-bdd @passing run must exit 0');
                assert.strictEqual(
                    fs.existsSync(sentinelFile),
                    false,
                    'Ordinary pytest sentinel must NEVER execute during targeted BDD execution'
                );
                const run = store.getRun(runId)!;
                const counts = computeExecutionCounts(run);
                assert.strictEqual(counts.passed, passingNodeIds.length);
                assert.strictEqual(counts.failedTotal, 0);
                return true;
            } finally {
                if (prevSentinel === undefined) {
                    delete process.env.GPT_ORDINARY_SENTINEL_FILE;
                } else {
                    process.env.GPT_ORDINARY_SENTINEL_FILE = prevSentinel;
                }
            }
        };

        // Run both committed framework fixtures simultaneously!
        const [ranBehave, ranPytestBdd] = await Promise.all([runBehaveFixture(), runPytestBddFixture()]);
        if (matrixTier) {
            assert.strictEqual(ranBehave, true, 'Behave live fixture must run in CI matrix');
            assert.strictEqual(ranPytestBdd, true, 'pytest-bdd live fixture must run in CI matrix');
        }
        assert.strictEqual(activeExecutions.size, 0, 'Zero execution reservations may remain after simultaneous live fixture runs');
    });
});
