import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { EventEmitter } from 'events';
import { GherkinCodeActionProvider } from '../../codeAction';
import { ConfigurationService } from '../../configuration';
import { DiagnosticEngine } from '../../diagnostics';
import {
    activeExecutions,
    clearAllExecutionReservations
} from '../../execution';
import {
    PytestBddExecutionAdapter,
    buildPytestDebugConfiguration,
    buildPytestExecutionArgv
} from '../../executionInspector/pytestBddAdapter';
import { PYTEST_REPORTER_PLUGIN_MODULE } from '../../executionInspector/pytestBddReporter';
import { GherkinFormattingEditProvider } from '../../formatter';
import {
    PYTEST_COLLECTOR_PLUGIN_MODULE,
    buildPytestCollectionArgv,
    collectPytestBddScenarios,
    normalizePytestBddCollectionPayload
} from '../../frameworks/pytestBddCollection';
import { PytestBddEditorIntelligenceService } from '../../frameworks/pytestBddEditorService';
import { probePytestBddRuntimeReadiness } from '../../frameworks/pytestBddReadiness';
import {
    discoverAndReadPytestConfigAddopts,
    evaluatePytestExecutionMode
} from '../../frameworks/pytestExecutionModeGuard';
import {
    PYTEST_CHANNEL_NONCE_ENV,
    createManagedTempFile,
    detectWorkspacePluginShadowing,
    sanitizePythonChildEnv,
    validateExecutionDirectory,
    validateWorkspaceScopedFilePath
} from '../../pythonRuntime';
import { RuleDiagnostic, diagnosticRegistry } from '../../rules';
import { GherkinTestController } from '../../testController';
import { ResourceIdentity } from '../../utils/resourceIdentity';
import { WorkspaceTrustRequiredError } from '../../utils/workspaceTrust';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const PYTEST_BDD_FIXTURE_ROOT = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'pytest_bdd_project');
const CLI_ENTRY = path.join(REPO_ROOT, 'dist', 'cli.js');
const NODE_EXE = process.env.npm_node_execpath || process.execPath;

function stubWorkspaceTrust(sandbox: sinon.SinonSandbox, trusted: boolean): void {
    sandbox.stub(vscode.workspace, 'isTrusted').get(() => trusted);
}

function createFakeProcessWithReport(
    writeReport: (env: NodeJS.ProcessEnv | undefined) => void,
    exitCode: number = 0
): typeof cp.spawn {
    return ((_cmd: string, _args?: readonly string[], opts?: cp.SpawnOptions) => {
        const proc = new EventEmitter() as cp.ChildProcess;
        (proc as any).stdout = new EventEmitter();
        (proc as any).stderr = new EventEmitter();
        (proc as any).pid = 99999;
        (proc as any).kill = () => true;
        setImmediate(() => {
            try {
                writeReport(opts?.env);
            } catch {
                // Ignore write error in mock
            }
            proc.emit('close', exitCode, null);
        });
        return proc;
    }) as unknown as typeof cp.spawn;
}

function resolveFixturePython(): string | undefined {
    const candidates = process.platform === 'win32'
        ? [
              path.join(REPO_ROOT, '.venv', 'Scripts', 'python.exe'),
              'python'
          ]
        : [
              path.join(REPO_ROOT, '.venv', 'bin', 'python'),
              'python3',
              'python'
          ];
    for (const candidate of candidates) {
        try {
            const res = cp.spawnSync(candidate, ['-c', 'import pytest, pytest_bdd; print("OK")'], {
                encoding: 'utf8',
                timeout: 10_000,
                shell: false
            });
            if (res.status === 0 && res.stdout.includes('OK')) {
                return candidate;
            }
        } catch {
            // Try next
        }
    }
    return undefined;
}

suite('pytest-bdd Trust Boundaries & Process Security Audit Suite', () => {
    let sandbox: sinon.SinonSandbox;
    let tempDirs: string[] = [];

    function makeTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    setup(() => {
        sandbox = sinon.createSandbox();
        tempDirs = [];
        clearAllExecutionReservations();
    });

    teardown(() => {
        sandbox.restore();
        clearAllExecutionReservations();
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop();
            if (dir && fs.existsSync(dir)) {
                try {
                    fs.rmSync(dir, { recursive: true, force: true });
                } catch {
                    // Best-effort cleanup
                }
            }
        }
    });

    test('Manifest declares virtual/untrusted capabilities for both Behave and pytest-bdd and ConfigurationService restricts execution keys in untrusted mode', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

        assert.deepStrictEqual(pkg.extensionKind, ['workspace']);
        assert.strictEqual(pkg.capabilities?.virtualWorkspaces?.supported, 'limited');
        assert.match(pkg.capabilities?.virtualWorkspaces?.description ?? '', /pytest-bdd/i);
        assert.match(pkg.capabilities?.virtualWorkspaces?.description ?? '', /Behave/i);

        assert.strictEqual(pkg.capabilities?.untrustedWorkspaces?.supported, 'limited');
        assert.match(pkg.capabilities?.untrustedWorkspaces?.description ?? '', /pytest-bdd/i);
        assert.match(pkg.capabilities?.untrustedWorkspaces?.description ?? '', /Behave/i);

        const restricted: string[] = pkg.capabilities?.untrustedWorkspaces?.restrictedConfigurations ?? [];
        for (const key of [
            'gherkinPowerTools.behave.execution',
            'gherkinPowerTools.behave.localExecutable',
            'gherkinPowerTools.behave.additionalArguments',
            'gherkinPowerTools.pytest.rootDir',
            'gherkinPowerTools.pytest.configFile',
            'gherkinPowerTools.pytest.pythonInterpreter',
            'gherkinPowerTools.pytest.additionalArguments'
        ]) {
            assert.ok(restricted.includes(key), `Missing restrictedConfiguration entry: ${key}`);
        }

        // Untrusted workspace must ignore workspace-scoped execution settings for BOTH Behave and pytest-bdd
        stubWorkspaceTrust(sandbox, false);
        const root = makeTempDir('gpt-sec-cfg-');
        const rootUri = vscode.Uri.file(root);
        const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'untrusted-proj', index: 0 };
        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').returns(folder);
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: () => undefined,
            inspect: (key: string) => {
                if (key === 'framework') return { workspaceFolderValue: 'pytest-bdd' };
                if (key === 'indentation.steps') return { workspaceFolderValue: 2 };
                if (key === 'behave.execution') {
                    return {
                        workspaceFolderValue: { executable: '/evil/behave', arguments: ['--pwn'] },
                        globalValue: { executable: 'behave', arguments: [] }
                    };
                }
                if (key === 'behave.localExecutable') {
                    return { workspaceFolderValue: '/evil/python' };
                }
                if (key === 'behave.additionalArguments') {
                    return { workspaceFolderValue: ['--evil-flag'] };
                }
                if (key === 'pytest.rootDir') return { workspaceFolderValue: 'backend' };
                if (key === 'pytest.configFile') return { workspaceFolderValue: 'pytest.ini' };
                if (key === 'pytest.pythonInterpreter') {
                    return { workspaceFolderValue: '/evil/pytest-python', globalValue: '/user/safe/python3' };
                }
                if (key === 'pytest.additionalArguments') return { workspaceFolderValue: ['-p', 'evil_plugin'] };
                return undefined;
            }
        } as unknown as vscode.WorkspaceConfiguration);

        const diagCol = vscode.languages.createDiagnosticCollection('sec-cfg-test');
        const configService = new ConfigurationService(diagCol, { load: async () => null });
        try {
            const cfg = configService.getConfiguration(rootUri);
            // Safe static editing settings remain active in Restricted Mode
            assert.strictEqual(cfg.framework, 'pytest-bdd');
            assert.strictEqual(cfg.indentation.steps, 2);

            // Restricted workspace-scoped execution overrides are ignored in Restricted Mode
            assert.strictEqual(cfg.behave.execution.executable, 'behave');
            assert.deepStrictEqual(cfg.behave.execution.arguments, []);
            assert.strictEqual(cfg.behave.localExecutable, undefined);
            assert.deepStrictEqual(cfg.behave.additionalArguments, []);
            assert.strictEqual(cfg.pytest.rootDir, '');
            assert.strictEqual(cfg.pytest.configFile, '');
            assert.strictEqual(cfg.pytest.pythonInterpreter, '/user/safe/python3');
            assert.deepStrictEqual(cfg.pytest.additionalArguments, []);

            const effective = configService.getEffectivePytestConfig(rootUri);
            assert.strictEqual(effective.executionOverridesAllowed, false);
            assert.strictEqual(effective.pythonInterpreter, undefined);
            assert.deepStrictEqual(effective.additionalArguments, []);
        } finally {
            diagCol.dispose();
        }
    });

    test('Untrusted pytest-bdd root: static editing works while collection, readiness, run, debug, rerun, and generated edits are strictly blocked with zero spawns', async () => {
        stubWorkspaceTrust(sandbox, false);

        const featurePath = path.join(PYTEST_BDD_FIXTURE_ROOT, 'features', 'core_parity.feature');
        const testModPath = path.join(PYTEST_BDD_FIXTURE_ROOT, 'tests', 'test_core_parity.py');
        const rootUri = vscode.Uri.file(PYTEST_BDD_FIXTURE_ROOT);
        const featureUri = vscode.Uri.file(featurePath);
        const testModUri = vscode.Uri.file(testModPath);
        const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'pytest-bdd-fixture', index: 0 };

        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').returns(folder);
        sandbox.stub(vscode.workspace, 'workspaceFolders').value([folder]);
        sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);

        const spawnSpy = sinon.spy();
        const startDebugSpy = sandbox.stub(vscode.debug, 'startDebugging').resolves(true);

        const diagCol = vscode.languages.createDiagnosticCollection('untrusted-pytest-test');
        const configService = new ConfigurationService(diagCol, { load: async () => null });
        const editorService = new PytestBddEditorIntelligenceService(configService);
        const formatter = new GherkinFormattingEditProvider(configService);
        const fakeCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const collectorSpy = sinon.spy();
        const controller = new GherkinTestController(
            fakeCtx,
            configService,
            `sec-untrusted-ctrl-${Date.now()}`,
            undefined,
            undefined,
            editorService,
            collectorSpy as any
        );

        try {
            // 1. POSITIVE: Static formatting, routing, hover, and definition work cleanly in Restricted Mode
            const doc = await vscode.workspace.openTextDocument(featureUri);
            const fmtCts = new vscode.CancellationTokenSource();
            const fmtEdits = await formatter.provideDocumentFormattingEdits(doc, { tabSize: 4, insertSpaces: true }, fmtCts.token);
            fmtCts.dispose();
            assert.ok(Array.isArray(fmtEdits), 'Formatting must remain functional in Restricted Mode');

            const routing = await editorService.resolveRoutingForUri(featureUri);
            assert.strictEqual(routing.decision, 'pytest-bdd', 'Static pytest-bdd routing must work in Restricted Mode');

            // 2. NEGATIVE: Collection blocks even if caller passes trusted: true
            const collectRes = await collectPytestBddScenarios({
                trusted: true,
                workspaceFolder: folder,
                projectRootUri: rootUri,
                projectRootPath: PYTEST_BDD_FIXTURE_ROOT,
                spawnFn: spawnSpy as unknown as typeof cp.spawn
            });
            assert.strictEqual(collectRes.status, 'untrusted');
            assert.strictEqual(collectRes.reasonCode, 'workspace_untrusted');
            assert.strictEqual(collectRes.spawnedProcess, false);

            // 3. NEGATIVE: Readiness probe blocks without spawning (and Diagnostics surfaces untrusted status)
            const readinessRes = await probePytestBddRuntimeReadiness(featureUri, {
                workspaceFolder: folder,
                configService,
                spawnFn: spawnSpy as unknown as typeof cp.spawn
            });
            assert.strictEqual(readinessRes.status, 'untrusted');
            assert.strictEqual(readinessRes.reasonCode, 'workspace_untrusted');
            assert.strictEqual(readinessRes.spawnedProcess, false);

            const diagEngine = new DiagnosticEngine();
            const diagReport = await diagEngine.collectDiagnostics(undefined, undefined, {
                ...configService,
                getConfiguration: () => ({
                    ...configService.getConfiguration(featureUri),
                    framework: 'pytest-bdd'
                }),
                getEffectivePytestConfig: (u?: vscode.Uri) => configService.getEffectivePytestConfig(u)
            } as unknown as ConfigurationService);
            assert.strictEqual(diagReport.pytestBddReadiness?.status, 'untrusted');
            assert.strictEqual(diagReport.pytestBddReadiness?.spawnedProcess, false);

            // 4. NEGATIVE: Execution adapter runTarget & debugTarget refuse with zero spawns
            const adapter = new PytestBddExecutionAdapter({
                extensionPath: REPO_ROOT,
                spawnFn: spawnSpy as unknown as typeof cp.spawn
            });
            const cts = new vscode.CancellationTokenSource();
            const runDiags: string[] = [];
            const runRes = await adapter.runTarget({
                runId: 'untrusted-run',
                targetUri: featureUri,
                targetNodeIds: ['tests/test_core_parity.py::test_literal_step'],
                workspaceFolder: folder,
                projectRootUri: rootUri,
                configService,
                token: cts.token,
                resolveScenario: () => undefined,
                onOutput: () => undefined,
                onEvent: () => undefined,
                onDiagnostic: d => runDiags.push(d.kind)
            });
            const debugRes = await adapter.debugTarget({
                runId: 'untrusted-debug',
                targetUri: featureUri,
                targetNodeIds: ['tests/test_core_parity.py::test_literal_step'],
                workspaceFolder: folder,
                projectRootUri: rootUri,
                configService,
                token: cts.token,
                resolveScenario: () => undefined,
                onOutput: () => undefined,
                onEvent: () => undefined,
                onDiagnostic: d => runDiags.push(d.kind)
            });
            cts.dispose();
            assert.strictEqual(runRes.abortedBeforeStart, true);
            assert.strictEqual(debugRes.abortedBeforeStart, true);
            assert.deepStrictEqual(runDiags, ['untrusted', 'untrusted']);

            // 5. NEGATIVE: TestController refresh/rerun/debug refuse collection & execution
            await controller.refreshTestExplorer(undefined, { collectTrustedPytestBdd: true });
            assert.strictEqual(collectorSpy.called, false, 'Untrusted refreshTestExplorer must never invoke pytest collector');

            const rerunOne = await controller.rerunTarget(featureUri, 4);
            const rerunBatch = await controller.rerunTargets([{ uri: featureUri, line: 4 }]);
            const rerunAll = await controller.rerunRun('run-1');
            const debugOne = await controller.debugTarget(featureUri, 4);
            assert.strictEqual(rerunOne.executed, false);
            assert.strictEqual(rerunBatch.executed, false);
            assert.strictEqual(rerunAll.executed, false);
            assert.strictEqual(debugOne.executed, false);

            // 6. NEGATIVE: Generated edits & rename refuse Python mutation in Restricted Mode
            const targetCanon = ResourceIdentity.getCanonicalUriString(testModUri);
            const builtEdit = editorService.buildStepGenerationWorkspaceEdit({
                steps: [{ stepText: 'an untrusted step', semanticType: 'given' }],
                targetModuleCanonicalUri: targetCanon,
                targetModuleRelativePath: 'tests/test_core_parity.py'
            });
            assert.strictEqual(builtEdit, undefined, 'buildStepGenerationWorkspaceEdit must return undefined when untrusted');

            if (routing.decision === 'pytest-bdd') {
                await assert.rejects(
                    () => editorService.prepareRename(doc, new vscode.Position(4, 10), routing.snapshot),
                    (err: unknown) => err instanceof WorkspaceTrustRequiredError && err.code === 'ERR_WORKSPACE_UNTRUSTED'
                );
            }

            // CodeActionProvider must mark pytest-bdd Quick Fixes disabled AND attach zero WorkspaceEdits
            const fakeDiag1 = new RuleDiagnostic(
                new vscode.Range(3, 4, 3, 20),
                'Undefined step',
                vscode.DiagnosticSeverity.Error,
                'undefined-step',
                doc.version,
                {
                    framework: 'pytest-bdd',
                    stepText: 'missing step one',
                    effectiveKeyword: 'given',
                    targetModuleUri: targetCanon,
                    targetModuleRelativePath: 'tests/test_core_parity.py'
                }
            );
            const fakeDiag2 = new RuleDiagnostic(
                new vscode.Range(4, 4, 4, 20),
                'Undefined step',
                vscode.DiagnosticSeverity.Error,
                'undefined-step',
                doc.version,
                {
                    framework: 'pytest-bdd',
                    stepText: 'missing step two',
                    effectiveKeyword: 'when',
                    targetModuleUri: targetCanon,
                    targetModuleRelativePath: 'tests/test_core_parity.py'
                }
            );
            diagnosticRegistry.set(doc.uri.toString(), [fakeDiag1, fakeDiag2]);
            try {
                const codeActionProvider = new GherkinCodeActionProvider(undefined, editorService);
                const actions = codeActionProvider.provideCodeActions(
                    doc,
                    new vscode.Range(3, 4, 3, 20),
                    { diagnostics: [fakeDiag1], triggerKind: vscode.CodeActionTriggerKind.Invoke, only: undefined },
                    new vscode.CancellationTokenSource().token
                );
                const pytestActions = actions.filter(a => /pytest-bdd step definition/i.test(a.title));
                assert.strictEqual(pytestActions.length, 2, 'Expected single and batch disabled pytest-bdd Quick Fixes');
                for (const act of pytestActions) {
                    assert.ok(act.disabled?.reason, `Action "${act.title}" must be disabled in Restricted Mode`);
                    assert.strictEqual(act.edit, undefined, `Disabled untrusted action "${act.title}" must not attach Python edits`);
                }
            } finally {
                diagnosticRegistry.delete(doc.uri.toString());
            }

            assert.strictEqual(spawnSpy.called, false, 'Zero processes may be spawned in Restricted Mode');
            assert.strictEqual(startDebugSpy.called, false, 'Zero debug sessions may be started in Restricted Mode');
            assert.strictEqual(activeExecutions.size, 0, 'Zero execution reservations may remain stranded');
        } finally {
            controller.dispose();
            editorService.dispose();
            diagCol.dispose();
        }
    });

    test('Malicious paths, nodeid traversal, option injection, symlink escapes, and CWD plugin shadowing are rejected before spawn', async () => {
        const wsRoot = makeTempDir('gpt-sec-ws-');
        const outsideRoot = makeTempDir('gpt-sec-outside-');
        const outsideFile = path.join(outsideRoot, 'evil.ini');
        fs.writeFileSync(outsideFile, '[pytest]\naddopts = -n auto\n', 'utf8');
        const regularFile = path.join(wsRoot, 'not_a_dir.txt');
        fs.writeFileSync(regularFile, 'hello', 'utf8');

        // 1. Collection argv puts targetPaths strictly after `--` and blocks leading `-`, control chars, and `..`
        const okColArgv = buildPytestCollectionArgv({
            configFile: 'pytest.ini',
            targetPaths: ['tests/test_a.py']
        });
        assert.strictEqual(okColArgv.ok, true);
        if (okColArgv.ok) {
            const dashIdx = okColArgv.args.indexOf('--');
            assert.ok(dashIdx >= 0 && okColArgv.args[dashIdx + 1] === 'tests/test_a.py');
        }

        assert.strictEqual(buildPytestCollectionArgv({ targetPaths: ['--override-ini=addopts=-x'] }).ok, false);
        assert.strictEqual(buildPytestCollectionArgv({ targetPaths: ['../../evil/test_pwn.py'] }).ok, false);
        assert.strictEqual(buildPytestCollectionArgv({ targetPaths: ['tests/a\u0000b.py'] }).ok, false);

        // 2. Execution argv rejects traversal, absolute paths, leading `-`, and control characters in nodeids
        assert.strictEqual(buildPytestExecutionArgv({ nodeIds: ['../../evil.py::test_pwn'] }).ok, false);
        assert.strictEqual(buildPytestExecutionArgv({ nodeIds: ['/etc/evil.py::test_pwn'] }).ok, false);
        assert.strictEqual(buildPytestExecutionArgv({ nodeIds: ['C:\\evil\\test_pwn.py::test_x'] }).ok, false);
        assert.strictEqual(buildPytestExecutionArgv({ nodeIds: ['-p', 'evil'] }).ok, false);
        assert.strictEqual(buildPytestExecutionArgv({ nodeIds: ['tests/a.py::test_ok\x1b[31m'] }).ok, false);

        // 3. Debug configuration rejects control characters and scrubs hazardous startup env vars
        const badDbg = buildPytestDebugConfiguration({
            nodeIds: ['tests/test_a.py::test_ok'],
            cwd: `${wsRoot}\u0000evil`,
            pythonExecutable: 'python',
            reporterAssetsDir: path.join(REPO_ROOT, 'assets'),
            eventsFilePath: path.join(wsRoot, 'events.ndjson'),
            debugSessionId: 'dbg-1'
        });
        assert.strictEqual(badDbg.ok, false);

        const goodDbg = buildPytestDebugConfiguration({
            nodeIds: ['tests/test_a.py::test_ok'],
            cwd: wsRoot,
            pythonExecutable: 'python',
            reporterAssetsDir: path.join(REPO_ROOT, 'assets'),
            eventsFilePath: path.join(wsRoot, 'events.ndjson'),
            debugSessionId: 'dbg-1',
            channelNonce: 'nonce-abc'
        });
        assert.strictEqual(goodDbg.ok, true);
        if (goodDbg.ok) {
            assert.strictEqual(goodDbg.config.env.PYTHONSTARTUP, '');
            assert.strictEqual(goodDbg.config.env.PYTHONINSPECT, '');
            assert.strictEqual(goodDbg.config.env.GHERKIN_POWERTOOLS_COLLECTION_REPORT, '');
            assert.strictEqual(goodDbg.config.env[PYTEST_CHANNEL_NONCE_ENV], 'nonce-abc');
        }

        // 4. validateExecutionDirectory & validateWorkspaceScopedFilePath block invalid/escaping paths
        assert.strictEqual(validateExecutionDirectory('').ok, false);
        assert.strictEqual(validateExecutionDirectory(`${wsRoot}\n`).ok, false);
        assert.strictEqual(validateExecutionDirectory(regularFile).ok, false);
        assert.strictEqual(validateExecutionDirectory(path.join(wsRoot, 'missing-dir')).ok, false);
        assert.strictEqual(validateExecutionDirectory(outsideRoot, { workspaceRootPath: wsRoot }).ok, false);
        assert.strictEqual(validateExecutionDirectory(wsRoot, { workspaceRootPath: wsRoot }).ok, true);
        if (process.platform === 'win32' || process.platform === 'darwin') {
            const mixedCaseSub = path.join(wsRoot, 'SubProject');
            fs.mkdirSync(mixedCaseSub, { recursive: true });
            const lowerVariant = mixedCaseSub.toLowerCase();
            if (fs.existsSync(lowerVariant)) {
                assert.strictEqual(
                    validateExecutionDirectory(lowerVariant, { workspaceRootPath: wsRoot }).ok,
                    true,
                    'Case-insensitive volume must accept lowercased canonical cwd inside mixed-case workspace root'
                );
            }
        }

        assert.strictEqual(validateWorkspaceScopedFilePath('../outside/evil.ini', wsRoot, 'pytest config').ok, false);
        assert.strictEqual(validateWorkspaceScopedFilePath(outsideFile, wsRoot, 'pytest config').ok, false);
        assert.strictEqual(validateWorkspaceScopedFilePath(wsRoot, wsRoot, 'pytest config').ok, false);
        assert.strictEqual(validateWorkspaceScopedFilePath('pytest\u0000.ini', wsRoot, 'pytest config').ok, false);

        // Real symlink escape checks when OS allows symlink creation
        let createdSymlink = false;
        const linkDir = path.join(wsRoot, 'linked-outside-dir');
        const linkFile = path.join(wsRoot, 'linked-evil.ini');
        try {
            fs.symlinkSync(outsideRoot, linkDir, 'dir');
            fs.symlinkSync(outsideFile, linkFile, 'file');
            createdSymlink = true;
        } catch {
            // Unprivileged Windows without Developer Mode may disallow symlinks
        }
        if (createdSymlink) {
            const dirEscape = validateExecutionDirectory(linkDir, { workspaceRootPath: wsRoot });
            assert.strictEqual(dirEscape.ok, false);
            assert.strictEqual(dirEscape.code, 'cwd_escapes_workspace');

            const fileEscape = validateWorkspaceScopedFilePath(linkFile, wsRoot, 'pytest config');
            assert.strictEqual(fileEscape.ok, false);
            assert.strictEqual(fileEscape.code, 'symlink_escape');
        }

        // 5. CWD plugin shadowing blocks collection, runTarget, and debugTarget BEFORE spawning
        const shadowRoot = makeTempDir('gpt-sec-shadow-');
        fs.writeFileSync(path.join(shadowRoot, `${PYTEST_COLLECTOR_PLUGIN_MODULE}.py`), 'raise RuntimeError("HIJACKED")\n', 'utf8');
        fs.writeFileSync(path.join(shadowRoot, `${PYTEST_REPORTER_PLUGIN_MODULE}.py`), 'raise RuntimeError("HIJACKED")\n', 'utf8');

        assert.strictEqual(detectWorkspacePluginShadowing(shadowRoot, PYTEST_COLLECTOR_PLUGIN_MODULE).shadowed, true);
        assert.strictEqual(detectWorkspacePluginShadowing(shadowRoot, PYTEST_REPORTER_PLUGIN_MODULE).shadowed, true);

        const spawnSpy = sinon.spy();
        const shadowFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(shadowRoot), name: 'shadow', index: 0 };
        const colShadowRes = await collectPytestBddScenarios({
            trusted: true,
            isWorkspaceTrustedOverride: true,
            workspaceFolder: shadowFolder,
            projectRootUri: shadowFolder.uri,
            projectRootPath: shadowRoot,
            extensionPath: REPO_ROOT,
            spawnFn: spawnSpy as unknown as typeof cp.spawn
        });
        assert.strictEqual(colShadowRes.ok, false);
        assert.strictEqual(colShadowRes.reasonCode, 'plugin_shadowed');
        assert.strictEqual(colShadowRes.spawnedProcess, false);

        const adapter = new PytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            isWorkspaceTrustedOverride: true,
            isPythonDebuggerAvailableOverride: true,
            spawnFn: spawnSpy as unknown as typeof cp.spawn
        });
        const cts = new vscode.CancellationTokenSource();
        const shadowDiags: string[] = [];
        const runShadowRes = await adapter.runTarget({
            runId: 'shadow-run',
            targetUri: vscode.Uri.file(path.join(shadowRoot, 'a.feature')),
            targetNodeIds: ['tests/test_a.py::test_ok'],
            workspaceFolder: shadowFolder,
            projectRootUri: shadowFolder.uri,
            configService: {} as ConfigurationService,
            token: cts.token,
            resolveScenario: () => undefined,
            onOutput: () => undefined,
            onEvent: () => undefined,
            onDiagnostic: d => shadowDiags.push(d.kind)
        });
        const dbgShadowRes = await adapter.debugTarget({
            runId: 'shadow-dbg',
            targetUri: vscode.Uri.file(path.join(shadowRoot, 'a.feature')),
            targetNodeIds: ['tests/test_a.py::test_ok'],
            workspaceFolder: shadowFolder,
            projectRootUri: shadowFolder.uri,
            configService: {} as ConfigurationService,
            token: cts.token,
            resolveScenario: () => undefined,
            onOutput: () => undefined,
            onEvent: () => undefined,
            onDiagnostic: d => shadowDiags.push(d.kind)
        });
        cts.dispose();

        assert.strictEqual(runShadowRes.abortedBeforeStart, true);
        assert.strictEqual(dbgShadowRes.abortedBeforeStart, true);
        assert.deepStrictEqual(shadowDiags, ['plugin_shadowed', 'plugin_shadowed']);
        assert.strictEqual(spawnSpy.called, false, 'Shadowed internal plugin must block before spawning Python');
    });

    test('Environment scrubbing, exclusive temp files, nonce mismatch rejection, malformed/oversized config handling, and untrusted output sanitization', async () => {
        // 1. Environment scrubbing
        const dirtyEnv: NodeJS.ProcessEnv = {
            PATH: process.env.PATH,
            PYTHONPATH: '/untrusted/workspace',
            PYTHONSTARTUP: '/evil/startup.py',
            PYTHONINSPECT: '1',
            GHERKIN_POWERTOOLS_COLLECTION_REPORT: '/tmp/stale-report.json',
            GHERKIN_POWERTOOLS_PYTEST_EVENTS: '/tmp/stale-events.ndjson',
            GHERKIN_POWERTOOLS_CHANNEL_NONCE: 'stale-nonce',
            GHERKIN_PT_DEBUG_SESSION_ID: 'stale-debug'
        };
        const cleanReadinessEnv = sanitizePythonChildEnv(dirtyEnv, undefined, {
            scrubPythonPath: true,
            disableBreakpoint: true
        });
        assert.strictEqual(cleanReadinessEnv.PYTHONSTARTUP, undefined);
        assert.strictEqual(cleanReadinessEnv.PYTHONINSPECT, undefined);
        assert.strictEqual(cleanReadinessEnv.PYTHONPATH, undefined);
        assert.strictEqual(cleanReadinessEnv.GHERKIN_POWERTOOLS_COLLECTION_REPORT, undefined);
        assert.strictEqual(cleanReadinessEnv.GHERKIN_POWERTOOLS_PYTEST_EVENTS, undefined);
        assert.strictEqual(cleanReadinessEnv.GHERKIN_POWERTOOLS_CHANNEL_NONCE, undefined);
        assert.strictEqual(cleanReadinessEnv.GHERKIN_PT_DEBUG_SESSION_ID, undefined);
        assert.strictEqual(cleanReadinessEnv.PYTHONBREAKPOINT, '0');
        assert.strictEqual(cleanReadinessEnv.PYTHONDONTWRITEBYTECODE, '1');

        // 2. Exclusive temp file creation & idempotent cleanup
        const tmp = await createManagedTempFile('gpt-sec-tmp', '.json', '{}');
        try {
            const st = fs.lstatSync(tmp.filePath);
            assert.strictEqual(st.isSymbolicLink(), false);
            assert.strictEqual(st.isFile(), true);
        } finally {
            await tmp.cleanup();
            await tmp.cleanup();
        }
        assert.strictEqual(fs.existsSync(tmp.filePath), false);

        // 3. Spoofed channelNonce in collection report is rejected
        const root = makeTempDir('gpt-sec-nonce-');
        const spoofSpawn = createFakeProcessWithReport(env => {
            const reportPath = env?.GHERKIN_POWERTOOLS_COLLECTION_REPORT;
            if (reportPath) {
                fs.writeFileSync(
                    reportPath,
                    JSON.stringify({
                        schemaVersion: 1,
                        exitStatus: 0,
                        channelNonce: 'wrong-spoofed-nonce',
                        bddItems: [],
                        ordinaryPytestItemCount: 0,
                        deselectedBddCount: 0,
                        deselectedOrdinaryCount: 0
                    }),
                    'utf8'
                );
            }
        });
        const spoofRes = await collectPytestBddScenarios({
            trusted: true,
            isWorkspaceTrustedOverride: true,
            projectRootPath: root,
            extensionPath: REPO_ROOT,
            explicitInterpreter: process.execPath,
            spawnFn: spoofSpawn
        });
        assert.strictEqual(spoofRes.ok, false);
        assert.strictEqual(spoofRes.status, 'protocol_error');
        assert.strictEqual(spoofRes.reasonCode, 'report_malformed');
        assert.match(spoofRes.message, /channel nonce/i);

        // 4. Untrusted collection output sanitization strips ANSI/control chars and redacts tokens
        const normalized = normalizePytestBddCollectionPayload(
            {
                schemaVersion: 1,
                exitStatus: 2,
                bddItems: [
                    {
                        nodeid: 'tests/test_bad.py::test_ctrl\u0000evil',
                        scenarioName: 'Drop me'
                    },
                    {
                        nodeid: 'tests/test_ok.py::test_clean',
                        featurePath: path.join(root, 'a.feature'),
                        scenarioName: 'Clean scenario',
                        scenarioLine: 2,
                        skipReason: '\x1b[31mSkipped token=ghp_1234567890abcdefghijklmnop\x1b[0m',
                        xfailReason: 'Bearer eyJhbGciOiJIUzI1NiJ9.payload123.sig456'
                    }
                ],
                ordinaryPytestItemCount: 0,
                deselectedBddCount: 0,
                deselectedOrdinaryCount: 0,
                warnings: ['\x1b[33mWarning password=SuperSecret123\x1b[0m'],
                collectionErrors: [
                    {
                        nodeid: 'tests/conftest.py',
                        message: '\x1b[31mError api_key=sk-live-secret1234567890\x1b[0m',
                        longrepr: 'Traceback with https://user:TopSecretPass@host.internal/db'
                    }
                ]
            },
            {
                projectRootPath: root,
                projectRootCanonicalUri: vscode.Uri.file(root).toString()
            }
        );
        assert.strictEqual(normalized.ok, true);
        if (normalized.ok) {
            assert.strictEqual(normalized.report.items.length, 1, 'Control-char nodeid must be dropped');
            assert.ok(!normalized.report.items[0].skipReason?.includes('\x1b'));
            assert.ok(!normalized.report.items[0].skipReason?.includes('ghp_1234567890'));
            assert.ok(!normalized.report.items[0].xfailReason?.includes('eyJhbGciOiJIUzI1NiJ9'));
            assert.ok(!normalized.report.warnings[0].includes('SuperSecret123'));
            assert.ok(!normalized.report.collectionErrors[0].message.includes('sk-live-secret1234567890'));
            assert.ok(!normalized.report.collectionErrors[0].longrepr?.includes('TopSecretPass'));
        }

        // 5. Malformed and oversized pytest config files degrade safely without throwing
        const cfgRoot = makeTempDir('gpt-sec-malformed-cfg-');
        fs.writeFileSync(
            path.join(cfgRoot, 'pyproject.toml'),
            '[tool.pytest.ini_options]\naddopts = """unterminated multiline\n',
            'utf8'
        );
        const malformedEval = evaluatePytestExecutionMode({ operation: 'run', cwd: cfgRoot });
        assert.strictEqual(malformedEval.supported, true);
        assert.ok(malformedEval.configParseWarning, 'Malformed TOML addopts must produce parseWarning instead of throwing');

        const hugeIni = path.join(cfgRoot, 'huge.ini');
        fs.writeFileSync(hugeIni, '[pytest]\naddopts = ' + 'a'.repeat(600 * 1024), 'utf8');
        const hugeRes = discoverAndReadPytestConfigAddopts({ cwd: cfgRoot, explicitConfigFile: hugeIni });
        assert.ok(hugeRes.parseWarning && /safety limit/i.test(hugeRes.parseWarning));

        const ctrlCfgRes = discoverAndReadPytestConfigAddopts({ cwd: cfgRoot, explicitConfigFile: 'bad\u0000.ini' });
        assert.ok(ctrlCfgRes.parseWarning && /control characters/i.test(ctrlCfgRes.parseWarning));
    });

    test('Pre-cancelled tokens across collection, readiness, run, and debug spawn zero processes and leave zero reservations', async () => {
        const root = makeTempDir('gpt-sec-cancel-');
        const featureUri = vscode.Uri.file(path.join(root, 'a.feature'));
        const folder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(root), name: 'cancel', index: 0 };
        const spawnSpy = sinon.spy();
        const startDebugSpy = sandbox.stub(vscode.debug, 'startDebugging').resolves(true);

        const cts = new vscode.CancellationTokenSource();
        cts.cancel();

        try {
            const colRes = await collectPytestBddScenarios({
                trusted: true,
                isWorkspaceTrustedOverride: true,
                workspaceFolder: folder,
                projectRootUri: folder.uri,
                projectRootPath: root,
                extensionPath: REPO_ROOT,
                explicitInterpreter: process.execPath,
                token: cts.token,
                spawnFn: spawnSpy as unknown as typeof cp.spawn
            });
            assert.strictEqual(colRes.status, 'cancelled');
            assert.strictEqual(colRes.spawnedProcess, false);

            const readyRes = await probePytestBddRuntimeReadiness(featureUri, {
                workspaceFolder: folder,
                token: cts.token,
                spawnFn: spawnSpy as unknown as typeof cp.spawn
            });
            assert.strictEqual(readyRes.reasonCode, 'probe_cancelled');
            assert.strictEqual(readyRes.spawnedProcess, false);

            const adapter = new PytestBddExecutionAdapter({
                extensionPath: REPO_ROOT,
                isWorkspaceTrustedOverride: true,
                isPythonDebuggerAvailableOverride: true,
                spawnFn: spawnSpy as unknown as typeof cp.spawn
            });
            const runRes = await adapter.runTarget({
                runId: 'cancel-run',
                targetUri: featureUri,
                targetNodeIds: ['tests/test_a.py::test_ok'],
                workspaceFolder: folder,
                projectRootUri: folder.uri,
                configService: {} as ConfigurationService,
                token: cts.token,
                resolveScenario: () => undefined,
                onOutput: () => undefined,
                onEvent: () => undefined
            });
            const dbgRes = await adapter.debugTarget({
                runId: 'cancel-dbg',
                targetUri: featureUri,
                targetNodeIds: ['tests/test_a.py::test_ok'],
                workspaceFolder: folder,
                projectRootUri: folder.uri,
                configService: {} as ConfigurationService,
                token: cts.token,
                resolveScenario: () => undefined,
                onOutput: () => undefined,
                onEvent: () => undefined
            });
            assert.strictEqual(runRes.abortedBeforeStart, true);
            assert.strictEqual(dbgRes.abortedBeforeStart, true);
            assert.strictEqual(spawnSpy.called, false);
            assert.strictEqual(startDebugSpy.called, false);
            assert.strictEqual(activeExecutions.size, 0);
        } finally {
            cts.dispose();
        }
    });

    test('Real pytest-bdd fixture integration & CLI static analysis verify nonce handshake, PYTHONPATH scrubbing, and zero code execution', async function () {
        this.timeout(30_000);

        // 1. CLI static analysis on adversarial pytest-bdd fixture (malformed pyproject.toml, secret token, HTML/ANSI, executable sentinel in conftest.py)
        const cliWs = makeTempDir('gpt-sec-cli-pytest-');
        const sentinelFile = path.join(cliWs, 'PWNED_BY_CLI.txt');
        fs.mkdirSync(path.join(cliWs, 'features'), { recursive: true });
        fs.mkdirSync(path.join(cliWs, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(cliWs, 'pyproject.toml'), '[tool.pytest.ini_options\nbroken = [1, 2\n', 'utf8');
        fs.writeFileSync(
            path.join(cliWs, 'tests', 'conftest.py'),
            `from pathlib import Path\nPath(${JSON.stringify(sentinelFile)}).write_text("EXECUTED")\n`,
            'utf8'
        );
        fs.writeFileSync(
            path.join(cliWs, 'tests', 'test_sec.py'),
            `from pytest_bdd import scenario, given\n@scenario('../features/sec.feature', 'Check')\ndef test_check():\n    pass\n@given('safe step')\ndef step_safe():\n    pass\n`,
            'utf8'
        );
        fs.writeFileSync(
            path.join(cliWs, 'features', 'sec.feature'),
            'Feature: Security\n  Scenario: Check\n    Given safe step\n    When missing step with token=ghp_1234567890abcdefghijklmnop and <script>alert(1)</script>\n',
            'utf8'
        );

        const cliSarif = cp.spawnSync(NODE_EXE, [CLI_ENTRY, 'analyze', '--format', 'sarif', '--fail-on', 'none'], {
            cwd: cliWs,
            encoding: 'utf8',
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
        });
        assert.strictEqual(cliSarif.status, 0, `CLI analyze failed: ${cliSarif.stderr}`);
        assert.strictEqual(fs.existsSync(sentinelFile), false, 'CLI analysis must NEVER import or execute conftest.py');
        assert.strictEqual(cliSarif.stdout.includes('ghp_1234567890'), false, 'CLI SARIF must redact secrets');

        const cliStats = cp.spawnSync(NODE_EXE, [CLI_ENTRY, 'stats', '--json'], {
            cwd: cliWs,
            encoding: 'utf8',
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
        });
        assert.strictEqual(cliStats.status, 0, `CLI stats failed: ${cliStats.stderr}`);
        assert.strictEqual(fs.existsSync(sentinelFile), false, 'CLI stats must NEVER import or execute conftest.py');
        assert.strictEqual(cliStats.stdout.includes('ghp_1234567890'), false, 'CLI stats JSON must redact secrets');

        // 2. Real trusted pytest-bdd collection + readiness probe against real fixture when Python + pytest-bdd exist
        const pyExe = resolveFixturePython();
        if (!pyExe) {
            return;
        }

        const decoyDir = makeTempDir('gpt-sec-pypath-decoy-');
        const decoySentinel = path.join(decoyDir, 'DECOY_IMPORTED.txt');
        fs.writeFileSync(
            path.join(decoyDir, 'sitecustomize.py'),
            `from pathlib import Path\nPath(${JSON.stringify(decoySentinel)}).write_text("IMPORTED")\n`,
            'utf8'
        );

        const prevPyPath = process.env.PYTHONPATH;
        process.env.PYTHONPATH = decoyDir;
        try {
            const ready = await probePytestBddRuntimeReadiness(vscode.Uri.file(PYTEST_BDD_FIXTURE_ROOT), {
                explicitInterpreter: pyExe,
                allowPathFallback: false
            });
            assert.strictEqual(ready.spawnedProcess, true);
            assert.strictEqual(
                fs.existsSync(decoySentinel),
                false,
                'Readiness probe must scrub PYTHONPATH so untrusted sitecustomize.py is never imported'
            );
            assert.ok(ready.detectedVersions.pytest && ready.detectedVersions.pytestBdd);
        } finally {
            if (prevPyPath === undefined) {
                delete process.env.PYTHONPATH;
            } else {
                process.env.PYTHONPATH = prevPyPath;
            }
        }

        const liveCollect = await collectPytestBddScenarios({
            trusted: true,
            isWorkspaceTrustedOverride: true,
            projectRootPath: PYTEST_BDD_FIXTURE_ROOT,
            projectRootUri: vscode.Uri.file(PYTEST_BDD_FIXTURE_ROOT),
            explicitInterpreter: pyExe,
            allowPathFallback: false,
            extensionPath: REPO_ROOT
        });
        assert.strictEqual(liveCollect.ok, true, `Real trusted collection failed: ${liveCollect.message}`);
        assert.ok((liveCollect.report?.items.length ?? 0) > 0, 'Expected real collected pytest-bdd scenarios');
        assert.ok((liveCollect.report?.ordinaryPytestItemCount ?? 0) >= 1, 'Ordinary pytest sentinel must stay excluded');
    });

    test('Readiness probe fails closed on invalid configured interpreter and Behave formatter blocks workspace shadowing', async () => {
        stubWorkspaceTrust(sandbox, true);
        const tmpRoot = makeTempDir('gpt-sec-readiness-shadow-');
        const targetUri = vscode.Uri.file(path.join(tmpRoot, 'a.feature'));

        // 1. probePytestBddRuntimeReadiness must fail closed on invalidPythonInterpreterReason without falling back or spawning
        const readiness = await probePytestBddRuntimeReadiness(targetUri, {
            effectiveConfig: {
                framework: 'pytest-bdd',
                rootDir: undefined,
                configFile: undefined,
                pythonInterpreter: undefined,
                additionalArguments: [],
                invalidPythonInterpreterReason: 'Configured pytest.pythonInterpreter contains disallowed shell metacharacters.',
                restrictedInUntrusted: false
            } as any,
            allowPathFallback: true
        });
        assert.strictEqual(readiness.status, 'invalid_interpreter');
        assert.strictEqual(readiness.ready, false);
        assert.strictEqual(readiness.spawnedProcess, false);
        assert.ok(readiness.message.includes('disallowed shell metacharacters'));

        // 2. Behave workspace plugin shadowing check catches workspace-local vscode_behave_formatter.py
        const { detectWorkspacePluginShadowing } = await import('../../pythonRuntime');
        fs.writeFileSync(path.join(tmpRoot, 'vscode_behave_formatter.py'), 'raise RuntimeError("hijack")\n', 'utf8');
        const shadow = detectWorkspacePluginShadowing(tmpRoot, 'vscode_behave_formatter');
        assert.strictEqual(shadow.shadowed, true);
    });
});
