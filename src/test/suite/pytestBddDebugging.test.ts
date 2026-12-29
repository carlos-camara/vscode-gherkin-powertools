import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import { clearAllExecutionReservations, tryReserveExecution } from '../../execution';
import { ExecutionAdapterRegistry, ExecutionDiagnostic } from '../../executionInspector/adapter';
import { createBehaveExecutionAdapter } from '../../executionInspector/behaveAdapter';
import {
    PytestDebugSessionHarness,
    buildPytestDebugConfiguration,
    checkPythonDebugPrerequisites,
    createPytestBddExecutionAdapter
} from '../../executionInspector/pytestBddAdapter';
import { PYTEST_BDD_EXECUTION_CAPABILITIES } from '../../executionInspector/pytestOutcomes';
import { ExecutionResultStore } from '../../executionInspector/store';
import { CollectionIdentityMap } from '../../frameworks/identities';
import {
    PytestBddCollectedItem,
    PytestBddCollectionReport
} from '../../frameworks/pytestBddCollection';
import { PytestBddEditorIntelligenceService } from '../../frameworks/pytestBddEditorService';
import { GherkinTestController } from '../../testController';
import { canonicalizeResourceUri } from '../../utils/uriCanonicalizer';

const REPO_ROOT = path.resolve(__dirname, '../../../');

interface LocalPytestProbe {
    readonly pythonExe?: string;
    readonly hasPytest: boolean;
}

function probeLocalPytest(): LocalPytestProbe {
    for (const candidate of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
        const res = cp.spawnSync(
            candidate,
            ['-c', 'import importlib.util; print(importlib.util.find_spec("pytest") is not None)'],
            {
                encoding: 'utf8',
                shell: false,
                env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
            }
        );
        if (res.status === 0 && res.stdout.trim() === 'True') {
            return { pythonExe: candidate, hasPytest: true };
        }
    }
    return { hasPytest: false };
}

function makeCollectedItem(
    overrides: Partial<PytestBddCollectedItem> & { nodeid: string }
): PytestBddCollectedItem {
    return {
        nodeid: overrides.nodeid,
        modulePath: overrides.modulePath ?? '/proj/tests/test_dbg.py',
        moduleCanonicalUri: overrides.moduleCanonicalUri ?? 'file:///proj/tests/test_dbg.py',
        moduleRelPath: overrides.moduleRelPath ?? 'tests/test_dbg.py',
        functionName: overrides.functionName ?? 'test_dbg',
        functionLine: overrides.functionLine ?? 10,
        featurePath: overrides.featurePath ?? '/proj/features/dbg.feature',
        featureCanonicalUri: overrides.featureCanonicalUri ?? 'file:///proj/features/dbg.feature',
        featureRelPath: overrides.featureRelPath ?? 'features/dbg.feature',
        featureName: overrides.featureName ?? 'Debug Suite',
        scenarioName: overrides.scenarioName ?? 'Debug scenario',
        scenarioLine: overrides.scenarioLine ?? 2,
        isOutline: overrides.isOutline ?? false,
        tags: overrides.tags ?? [],
        markers: overrides.markers ?? [],
        callspecId: overrides.callspecId,
        exampleParams: overrides.exampleParams,
        nonExampleParamNames: overrides.nonExampleParamNames ?? [],
        dynamicMetadataUnresolved: false,
        unresolvedReasons: []
    };
}

suite('pytest-bdd Debugging Integration', () => {
    const tempDirs: string[] = [];
    const disposables: vscode.Disposable[] = [];
    const localProbe = probeLocalPytest();

    function makeTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    function writeFile(root: string, rel: string, content: string): string {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
        return full;
    }

    function createConfigService(): ConfigurationService {
        const diag = vscode.languages.createDiagnosticCollection('pytest-bdd-debug-test');
        disposables.push(diag);
        return new ConfigurationService(diag, { async load() { return null; } });
    }

    teardown(() => {
        clearAllExecutionReservations();
        while (disposables.length > 0) {
            disposables.pop()?.dispose();
        }
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            try {
                fs.rmSync(dir, { recursive: true, force: true });
            } catch {
                // Ignore transient Windows cleanup locks
            }
        }
    });

    test('builds validated Python debug configuration with exact nodeids, interpreter, cwd, and rejects unsafe or broad arguments', () => {
        const built = buildPytestDebugConfiguration({
            nodeIds: ['tests/test_dbg.py::test_row[case-2]'],
            cwd: '/workspace/proj',
            pythonExecutable: '/workspace/proj/.venv/bin/python',
            reporterAssetsDir: '/ext/assets',
            eventsFilePath: '/tmp/events.ndjson',
            debugSessionId: 'abc123',
            configFile: 'pytest.ini',
            additionalArguments: ['-k', 'case-2'],
            debuggerType: 'debugpy',
            targetLabel: 'Row 2'
        });

        assert.strictEqual(built.ok, true);
        if (built.ok) {
            assert.strictEqual(built.config.type, 'debugpy');
            assert.strictEqual(built.config.request, 'launch');
            assert.strictEqual(built.config.module, 'pytest');
            assert.strictEqual(built.config.cwd, '/workspace/proj');
            assert.strictEqual(built.config.python, '/workspace/proj/.venv/bin/python');
            assert.strictEqual(built.config.justMyCode, true);
            assert.strictEqual(built.config.console, 'internalConsole');
            assert.strictEqual(built.config.__gherkinPowerToolsSessionId, 'abc123');
            assert.strictEqual(built.config.env.GHERKIN_POWERTOOLS_PYTEST_EVENTS, '/tmp/events.ndjson');
            assert.deepStrictEqual(built.config.args, [
                '-p',
                'vscode_pytest_bdd_reporter',
                '--no-header',
                '-c',
                'pytest.ini',
                '-k',
                'case-2',
                '--',
                'tests/test_dbg.py::test_row[case-2]'
            ]);
        }

        // Empty nodeIds refused (never broadens to full pytest)
        assert.strictEqual(
            buildPytestDebugConfiguration({
                nodeIds: [],
                cwd: '/workspace/proj',
                pythonExecutable: 'python',
                reporterAssetsDir: '/ext/assets',
                eventsFilePath: '/tmp/events.ndjson',
                debugSessionId: 'abc123'
            }).ok,
            false
        );

        // Stray positional path in additionalArguments rejected
        assert.strictEqual(
            buildPytestDebugConfiguration({
                nodeIds: ['tests/test_dbg.py::test_row'],
                cwd: '/workspace/proj',
                pythonExecutable: 'python',
                reporterAssetsDir: '/ext/assets',
                eventsFilePath: '/tmp/events.ndjson',
                debugSessionId: 'abc123',
                additionalArguments: ['tests/test_ordinary.py']
            }).ok,
            false
        );

        // Prerequisites check respects explicit override truthfully
        const missing = checkPythonDebugPrerequisites({ isPythonDebuggerAvailableOverride: false });
        assert.strictEqual(missing.available, false);
        assert.ok(missing.reason?.includes('ms-python.debugpy'));

        const present = checkPythonDebugPrerequisites({ isPythonDebuggerAvailableOverride: true });
        assert.strictEqual(present.available, true);
        assert.strictEqual(present.debuggerType, 'debugpy');
    });

    test('disables debugging with actionable reason when Python debugger is unavailable or target is unbound/untrusted while preserving historical runs', async () => {
        const root = makeTempDir('gherkin-pytest-dbg-missing-');
        const rootUri = vscode.Uri.file(root);
        const rootCanon = canonicalizeResourceUri(rootUri.toString());
        writeFile(root, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');
        const featPath = writeFile(
            root,
            'features/dbg.feature',
            [
                'Feature: Debug Guards',
                '  Scenario: Bound case',
                '    Given ready',
                '  Scenario: Unbound case',
                '    Given orphan'
            ].join('\n')
        );
        const featUri = vscode.Uri.file(featPath);
        const featCanon = canonicalizeResourceUri(featUri.toString());
        const pyPath = writeFile(root, 'tests/test_dbg.py', 'def test_bound(): assert True\n');

        const store = new ExecutionResultStore();
        disposables.push(store);
        // Seed a historical run that MUST remain completely untouched when debug is blocked
        store.applyEvent({
            type: 'run_started',
            runId: 'hist-run-1',
            name: 'Previous passing run',
            framework: 'pytest-bdd',
            mode: 'run',
            workspaceId: rootUri.toString(),
            capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
            totalSelected: 1,
            timestamp: 1000
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'hist-run-1',
            scenarioId: `${featCanon}#scenario:2`,
            featureName: 'Debug Guards',
            scenarioName: 'Bound case',
            timestamp: 1001
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'hist-run-1',
            scenarioId: `${featCanon}#scenario:2`,
            status: 'passed',
            durationMs: 12,
            timingSource: 'framework',
            endTime: 1013
        });
        store.applyEvent({ type: 'run_finished', runId: 'hist-run-1', timestamp: 1020 });

        const configService = createConfigService();
        const editorService = new PytestBddEditorIntelligenceService(configService);
        disposables.push(editorService);

        const noDebuggerAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            isWorkspaceTrustedOverride: true,
            isPythonDebuggerAvailableOverride: false
        });
        assert.strictEqual(noDebuggerAdapter.capabilities.debugging, false);

        const registry = new ExecutionAdapterRegistry(createBehaveExecutionAdapter(), [noDebuggerAdapter]);
        const origWarn = vscode.window.showWarningMessage;
        const origGetWs = vscode.workspace.getWorkspaceFolder;
        const warnings: string[] = [];
        (vscode.window as any).showWarningMessage = (m: string) => {
            warnings.push(m);
            return Promise.resolve(undefined);
        };
        (vscode.workspace as any).getWorkspaceFolder = () => ({ uri: rootUri, name: 'dbg-root', index: 0 });

        const controller = new GherkinTestController(
            { subscriptions: [], extensionPath: REPO_ROOT } as unknown as vscode.ExtensionContext,
            configService,
            `gherkin-pytest-dbg-guard-${Date.now()}`,
            store,
            registry,
            editorService
        );
        disposables.push({
            dispose: () => {
                controller.dispose();
                (vscode.window as any).showWarningMessage = origWarn;
                (vscode.workspace as any).getWorkspaceFolder = origGetWs;
            }
        });

        await controller.indexFeatureFile(featUri);
        const report: PytestBddCollectionReport = {
            collectionId: 'col-dbg-guard',
            projectRootCanonicalUri: rootCanon,
            rootPath: root,
            exitCode: 0,
            items: [
                makeCollectedItem({
                    nodeid: 'tests/test_dbg.py::test_bound',
                    modulePath: pyPath,
                    moduleCanonicalUri: canonicalizeResourceUri(vscode.Uri.file(pyPath).toString()),
                    functionName: 'test_bound',
                    featurePath: featPath,
                    featureCanonicalUri: featCanon,
                    featureName: 'Debug Guards',
                    scenarioName: 'Bound case',
                    scenarioLine: 2
                })
            ],
            identityMap: new CollectionIdentityMap('col-dbg-guard', rootCanon, 'pytest-bdd'),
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
        await controller.applyPytestBddCollectionReport(rootUri, report);

        // 1. Missing Python debugger refuses debug cleanly and preserves historical runs
        const noDbgRes = await controller.debugTarget(featUri, 2);
        assert.strictEqual(noDbgRes.executed, false);
        assert.ok(noDbgRes.reason?.includes('ms-python.debugpy'));
        assert.strictEqual(store.getAllRuns().length, 1, 'Historical runs must be preserved untouched');
        assert.strictEqual(store.getLatestRun()?.id, 'hist-run-1');

        // 2. Direct adapter debugTarget refuses untrusted workspace without launching
        const untrustedAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            isWorkspaceTrustedOverride: false,
            isPythonDebuggerAvailableOverride: true
        });
        const diags: ExecutionDiagnostic[] = [];
        const cts = new vscode.CancellationTokenSource();
        disposables.push(cts);
        const untrustedRes = await untrustedAdapter.debugTarget({
            runId: 'dbg-untrusted',
            targetUri: featUri,
            projectRootUri: rootUri,
            targetNodeIds: ['tests/test_dbg.py::test_bound'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {},
            onDiagnostic: d => diags.push(d)
        });
        assert.strictEqual(untrustedRes.abortedBeforeStart, true);
        assert.ok(diags.some(d => d.kind === 'untrusted'));
    });

    test('debugs exact selected Scenario Outline row with live pytest, hits real breakpoint hook in step & fixture, never runs sentinel, and keeps debug lifecycle distinct from run', async function () {
        this.timeout(30000);
        if (!localProbe.pythonExe || !localProbe.hasPytest) {
            return;
        }

        const root = makeTempDir('gherkin-pytest-dbg-live-');
        const rootUri = vscode.Uri.file(root);
        const rootCanon = canonicalizeResourceUri(rootUri.toString());
        const breakpointHitsFile = path.join(root, 'breakpoint_hits.log');
        const sentinelFile = path.join(root, 'ordinary_dbg_sentinel.flag');

        writeFile(root, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');
        const featPath = writeFile(
            root,
            'features/debug_outline.feature',
            [
                'Feature: Debug Outline',
                '  Scenario Outline: Debug row',
                '    Given value <item>',
                '    Examples:',
                '      | item  |',
                '      | first |',
                '      | second |'
            ].join('\n')
        );
        const featUri = vscode.Uri.file(featPath);
        const featCanon = canonicalizeResourceUri(featUri.toString());

        writeFile(
            root,
            'tests/test_ordinary_dbg.py',
            [
                'from pathlib import Path',
                'def test_ordinary_dbg():',
                `    Path(r"${sentinelFile}").write_text("RAN", encoding="utf-8")`,
                '    assert True',
                ''
            ].join('\n')
        );

        const pyPath = writeFile(
            root,
            'tests/test_debug_outline.py',
            [
                'import sys',
                'from pathlib import Path',
                'from types import SimpleNamespace',
                'import pytest',
                '',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", name="Debug Outline")`,
                `BP_LOG = Path(r"${breakpointHitsFile}")`,
                '',
                'def _record_bp(*args, **kwargs):',
                '    frame = sys._getframe(1)',
                '    with BP_LOG.open("a", encoding="utf-8") as fh:',
                '        fh.write(f"{frame.f_code.co_name}:{frame.f_lineno}\\n")',
                '',
                '@pytest.fixture',
                'def debugged_fixture(monkeypatch):',
                '    monkeypatch.setattr(sys, "breakpointhook", _record_bp)',
                '    breakpoint()',
                '    return "fixture-ready"',
                '',
                '@pytest.mark.parametrize("_pytest_bdd_example", [{"item": "first"}, {"item": "second"}], ids=["row-first", "row-second"])',
                'def test_debug_row(_pytest_bdd_example, debugged_fixture):',
                '    breakpoint()',
                '    assert debugged_fixture == "fixture-ready"',
                '    assert _pytest_bdd_example["item"] in ("first", "second")',
                'test_debug_row.__scenario__ = SimpleNamespace(feature=FEATURE, name="Debug row", line_number=2)',
                ''
            ].join('\n')
        );
        const pyCanon = canonicalizeResourceUri(vscode.Uri.file(pyPath).toString());

        const launchedConfigs: vscode.DebugConfiguration[] = [];
        const startEmitter = new vscode.EventEmitter<vscode.DebugSession>();
        const termEmitter = new vscode.EventEmitter<vscode.DebugSession>();
        disposables.push(startEmitter, termEmitter);

        const liveHarness: PytestDebugSessionHarness = {
            debuggerType: 'debugpy',
            startDebugging: async (folder, config) => {
                launchedConfigs.push(config);
                const fakeSession = {
                    id: `dbg-${Date.now()}`,
                    type: config.type,
                    name: config.name,
                    workspaceFolder: folder,
                    configuration: config,
                    customRequest: async () => ({}),
                    getDebugProtocolBreakpoint: async () => undefined
                } as unknown as vscode.DebugSession;
                setImmediate(() => {
                    startEmitter.fire(fakeSession);
                    const child = cp.spawn(config.python, ['-m', config.module, ...(config.args || [])], {
                        cwd: config.cwd,
                        env: { ...process.env, ...(config.env || {}) },
                        shell: false
                    });
                    child.on('close', () => {
                        termEmitter.fire(fakeSession);
                    });
                });
                return true;
            },
            stopDebugging: async () => {},
            onDidStartDebugSession: l => startEmitter.event(l),
            onDidTerminateDebugSession: l => termEmitter.event(l)
        };

        const store = new ExecutionResultStore();
        disposables.push(store);
        const configService = createConfigService();
        const editorService = new PytestBddEditorIntelligenceService(configService);
        disposables.push(editorService);

        const debugAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: localProbe.pythonExe,
            isWorkspaceTrustedOverride: true,
            debugHarness: liveHarness
        });
        assert.strictEqual(debugAdapter.capabilities.debugging, true);

        const registry = new ExecutionAdapterRegistry(createBehaveExecutionAdapter(), [debugAdapter]);
        const origGetWs = vscode.workspace.getWorkspaceFolder;
        (vscode.workspace as any).getWorkspaceFolder = () => ({ uri: rootUri, name: 'dbg-live', index: 0 });

        const controller = new GherkinTestController(
            { subscriptions: [], extensionPath: REPO_ROOT } as unknown as vscode.ExtensionContext,
            configService,
            `gherkin-pytest-dbg-live-${Date.now()}`,
            store,
            registry,
            editorService
        );
        disposables.push({
            dispose: () => {
                controller.dispose();
                (vscode.workspace as any).getWorkspaceFolder = origGetWs;
            }
        });

        await controller.indexFeatureFile(featUri);
        const report: PytestBddCollectionReport = {
            collectionId: 'col-dbg-live',
            projectRootCanonicalUri: rootCanon,
            rootPath: root,
            exitCode: 0,
            items: [
                makeCollectedItem({
                    nodeid: 'tests/test_debug_outline.py::test_debug_row[row-first]',
                    modulePath: pyPath,
                    moduleCanonicalUri: pyCanon,
                    functionName: 'test_debug_row',
                    featurePath: featPath,
                    featureCanonicalUri: featCanon,
                    featureName: 'Debug Outline',
                    scenarioName: 'Debug row',
                    scenarioLine: 2,
                    isOutline: true,
                    callspecId: 'row-first',
                    exampleParams: { item: 'first' }
                }),
                makeCollectedItem({
                    nodeid: 'tests/test_debug_outline.py::test_debug_row[row-second]',
                    modulePath: pyPath,
                    moduleCanonicalUri: pyCanon,
                    functionName: 'test_debug_row',
                    featurePath: featPath,
                    featureCanonicalUri: featCanon,
                    featureName: 'Debug Outline',
                    scenarioName: 'Debug row',
                    scenarioLine: 2,
                    isOutline: true,
                    callspecId: 'row-second',
                    exampleParams: { item: 'second' }
                })
            ],
            identityMap: new CollectionIdentityMap('col-dbg-live', rootCanon, 'pytest-bdd'),
            ordinaryPytestItemCount: 1,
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
        await controller.applyPytestBddCollectionReport(rootUri, report);

        // Debug ONLY Examples row #2 (line 7 -> row-second)
        const dbgRes = await controller.debugTarget(featUri, 7);
        assert.strictEqual(dbgRes.executed, true);
        assert.strictEqual(launchedConfigs.length, 1);
        assert.strictEqual(launchedConfigs[0].module, 'pytest');
        assert.strictEqual(
            process.platform === 'win32'
                ? path.resolve(launchedConfigs[0].cwd).toLowerCase()
                : path.resolve(launchedConfigs[0].cwd),
            process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root)
        );
        assert.ok(launchedConfigs[0].args.includes('tests/test_debug_outline.py::test_debug_row[row-second]'));
        assert.ok(!launchedConfigs[0].args.includes('tests/test_debug_outline.py::test_debug_row[row-first]'));

        // Both fixture breakpoint and scenario step breakpoint hit exactly once for row-second
        assert.ok(fs.existsSync(breakpointHitsFile), 'Breakpoint hook must fire in fixture and step');
        const hits = fs
            .readFileSync(breakpointHitsFile, 'utf8')
            .split(/\r?\n/)
            .map(l => l.trim())
            .filter(Boolean);
        assert.strictEqual(hits.length, 2, 'Expected exactly 1 fixture breakpoint + 1 step breakpoint for the single selected row');
        assert.ok(hits.some(h => h.startsWith('debugged_fixture:')));
        assert.ok(hits.some(h => h.startsWith('test_debug_row:')));
        assert.strictEqual(fs.existsSync(sentinelFile), false, 'Ordinary pytest sentinel must NEVER execute during debug');

        // Inspector run has mode === 'debug' (distinct from 'run') and single passed row
        const dbgRun = store.getLatestRun()!;
        assert.ok(dbgRun);
        assert.strictEqual(dbgRun.mode, 'debug');
        assert.strictEqual(dbgRun.framework, 'pytest-bdd');
        assert.strictEqual(dbgRun.status, 'passed');
        assert.strictEqual(dbgRun.scenarios.length, 1);
        assert.strictEqual(dbgRun.scenarios[0].line, 7);
    });

    test('cancelling an active pytest-bdd debug session stops the debugger and releases reservation cleanly', async () => {
        const root = makeTempDir('gherkin-pytest-dbg-cancel-');
        const rootUri = vscode.Uri.file(root);
        const featPath = writeFile(root, 'features/cancel.feature', 'Feature: Cancel\n  Scenario: S\n    Given wait\n');
        const featUri = vscode.Uri.file(featPath);

        const startEmitter = new vscode.EventEmitter<vscode.DebugSession>();
        const termEmitter = new vscode.EventEmitter<vscode.DebugSession>();
        disposables.push(startEmitter, termEmitter);
        let stoppedSessionCount = 0;

        const cancelHarness: PytestDebugSessionHarness = {
            debuggerType: 'debugpy',
            startDebugging: async (folder, config) => {
                const fakeSession = {
                    id: 'cancel-sess-1',
                    type: config.type,
                    name: config.name,
                    workspaceFolder: folder,
                    configuration: config
                } as unknown as vscode.DebugSession;
                setImmediate(() => startEmitter.fire(fakeSession));
                return true;
            },
            stopDebugging: async session => {
                stoppedSessionCount++;
                if (session) {
                    setImmediate(() => termEmitter.fire(session));
                }
            },
            onDidStartDebugSession: l => startEmitter.event(l),
            onDidTerminateDebugSession: l => termEmitter.event(l)
        };

        const adapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: process.execPath,
            isWorkspaceTrustedOverride: true,
            debugHarness: cancelHarness
        });
        const cts = new vscode.CancellationTokenSource();
        disposables.push(cts);
        setTimeout(() => cts.cancel(), 40);

        const res = await adapter.debugTarget({
            runId: 'dbg-cancel-1',
            targetUri: featUri,
            targetLine: 2,
            projectRootUri: rootUri,
            targetNodeIds: ['tests/test_cancel.py::test_s'],
            configService: createConfigService(),
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {}
        });

        assert.strictEqual(res.exitCode, null);
        assert.strictEqual(stoppedSessionCount, 1, 'Cancellation must invoke stopDebugging on active session');

        // Reservation must be completely released after cancellation
        const reReserve = tryReserveExecution(featUri, 2, 'debug');
        assert.ok(reReserve, 'Debug reservation must be released cleanly on cancel');
        reReserve?.release();
    });

    test('rejects wrapper interpreter prefixArgs and marks missing-session-finish debug crash as non-zero error', async () => {
        const root = makeTempDir('gpt-pytest-dbg-edge-');
        const featPath = path.join(root, 'features', 'edge.feature');
        fs.mkdirSync(path.dirname(featPath), { recursive: true });
        fs.writeFileSync(featPath, 'Feature: Edge\n  Scenario: S\n    Given a\n', 'utf8');
        const featUri = vscode.Uri.file(featPath);
        const rootUri = vscode.Uri.file(root);
        const cts = new vscode.CancellationTokenSource();
        disposables.push(cts);

        // 1. Wrapper interpreter (e.g. poetry run python) is rejected cleanly rather than dropping prefixArgs
        const wrapperDiags: Array<{ kind: string; message: string }> = [];
        const wrapperAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: process.execPath,
            explicitPrefixArgs: ['run', 'python'],
            isWorkspaceTrustedOverride: true,
            debugHarness: {
                debuggerType: 'debugpy',
                startDebugging: async () => false,
                stopDebugging: async () => {},
                onDidStartDebugSession: () => ({ dispose: () => {} }),
                onDidTerminateDebugSession: () => ({ dispose: () => {} })
            }
        });
        const wrapperRes = await wrapperAdapter.debugTarget({
            runId: 'dbg-wrapper-1',
            targetUri: featUri,
            targetLine: 2,
            projectRootUri: rootUri,
            targetNodeIds: ['tests/test_edge.py::test_s'],
            configService: createConfigService(),
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {},
            onDiagnostic: d => wrapperDiags.push(d)
        });
        assert.strictEqual(wrapperRes.abortedBeforeStart, true);
        assert.ok(wrapperDiags.some(d => d.kind === 'invalid_interpreter'));
        const reReserve1 = tryReserveExecution(featUri, 2, 'debug');
        assert.ok(reReserve1, 'Debug reservation must be released when wrapper interpreter is rejected');
        reReserve1?.release();

        // 2. Debug session terminating before session_finish returns non-zero exitCode and missing_events diagnostic
        const startListeners: Array<(session: vscode.DebugSession) => void> = [];
        const terminateListeners: Array<(session: vscode.DebugSession) => void> = [];
        const crashDiags: Array<{ kind: string; message: string }> = [];
        const crashAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: process.execPath,
            isWorkspaceTrustedOverride: true,
            debugHarness: {
                debuggerType: 'debugpy',
                startDebugging: async (_folder, config) => {
                    const fakeSession = {
                        id: 'crash-sess-1',
                        type: config.type,
                        name: config.name,
                        configuration: config,
                        workspaceFolder: undefined,
                        customRequest: async () => undefined,
                        getDebugProtocolBreakpoint: async () => undefined
                    } as unknown as vscode.DebugSession;
                    queueMicrotask(() => {
                        for (const l of startListeners) l(fakeSession);
                        for (const l of terminateListeners) l(fakeSession);
                    });
                    return true;
                },
                stopDebugging: async () => {},
                onDidStartDebugSession: l => {
                    startListeners.push(l);
                    return { dispose: () => {} };
                },
                onDidTerminateDebugSession: l => {
                    terminateListeners.push(l);
                    return { dispose: () => {} };
                }
            }
        });

        const crashRes = await crashAdapter.debugTarget({
            runId: 'dbg-crash-no-events',
            targetUri: featUri,
            targetLine: 2,
            projectRootUri: rootUri,
            targetNodeIds: ['tests/test_edge.py::test_s'],
            configService: createConfigService(),
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {},
            onDiagnostic: d => crashDiags.push(d)
        });
        assert.strictEqual(crashRes.exitCode, 1, 'Debuggee crash without session_finish must not return exitCode 0');
        assert.ok(crashDiags.some(d => d.kind === 'missing_events'));
    });
});
