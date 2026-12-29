import * as assert from 'assert';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import { ExecutionDiagnostic } from '../../executionInspector/adapter';
import { BEHAVE_FRAMEWORK_ID } from '../../executionInspector/behaveAdapter';
import { createDefaultExecutionAdapterRegistry } from '../../executionInspector/defaultAdapters';
import { NormalizedExecutionEvent } from '../../executionInspector/models';
import {
    PytestBddExecutionAdapter,
    buildPytestExecutionArgv,
    createPytestBddExecutionAdapter
} from '../../executionInspector/pytestBddAdapter';
import { PYTEST_BDD_EXECUTION_CAPABILITIES } from '../../executionInspector/pytestOutcomes';
import { ExecutionResultStore } from '../../executionInspector/store';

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

suite('pytest-bdd Execution Adapter & Lifecycle Isolation', () => {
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
        const diag = vscode.languages.createDiagnosticCollection('pytest-bdd-adapter-test');
        disposables.push(diag);
        return new ConfigurationService(diag, { async load() { return null; } });
    }

    teardown(() => {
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

    test('registers in default ExecutionAdapterRegistry without replacing Behave fallback and validates argv strictly', () => {
        const registry = createDefaultExecutionAdapterRegistry({
            extensionPath: REPO_ROOT,
            isPythonDebuggerAvailableOverride: false
        });
        const pytestAdapter = registry.resolveByFrameworkKey('pytest-bdd');
        assert.ok(pytestAdapter instanceof PytestBddExecutionAdapter);
        assert.strictEqual(pytestAdapter.frameworkKey, 'pytest-bdd');
        assert.strictEqual(pytestAdapter.capabilities.debugging, false);

        const debugEnabledAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            isPythonDebuggerAvailableOverride: true
        });
        assert.strictEqual(debugEnabledAdapter.capabilities.debugging, true);

        // Default Behave fallback remains untouched for generic/Behave URIs
        const fallback = registry.resolve(vscode.Uri.file(path.join(REPO_ROOT, 'features', 'sample.feature')));
        assert.strictEqual(fallback.id, BEHAVE_FRAMEWORK_ID);

        // Argv validation rejects empty nodeIds (no broad pytest fallback), flag-like nodeids, plugin disable, and --collect-only
        assert.strictEqual(buildPytestExecutionArgv({ nodeIds: [] }).ok, false);
        assert.strictEqual(buildPytestExecutionArgv({ nodeIds: ['--all'] }).ok, false);
        assert.strictEqual(
            buildPytestExecutionArgv({
                nodeIds: ['tests/t.py::test_a'],
                additionalArguments: ['-p', 'no:vscode_pytest_bdd_reporter']
            }).ok,
            false
        );
        assert.strictEqual(
            buildPytestExecutionArgv({
                nodeIds: ['tests/t.py::test_a'],
                additionalArguments: ['--collect-only']
            }).ok,
            false
        );

        const good = buildPytestExecutionArgv({
            nodeIds: ['tests/t.py::test_a', 'tests/t.py::test_b'],
            configFile: 'pytest.ini',
            additionalArguments: ['-v']
        });
        assert.strictEqual(good.ok, true);
        if (good.ok) {
            assert.deepStrictEqual(good.args, [
                '-p',
                'vscode_pytest_bdd_reporter',
                '--no-header',
                '-c',
                'pytest.ini',
                '-v',
                '--',
                'tests/t.py::test_a',
                'tests/t.py::test_b'
            ]);
        }
    });

    test('blocks untrusted workspaces, empty nodeids, and missing interpreter before spawning any process', async () => {
        let spawns = 0;
        const fakeSpawn = (() => {
            spawns++;
            throw new Error('must not spawn');
        }) as unknown as typeof cp.spawn;

        const root = makeTempDir('gherkin-pytest-exec-guards-');
        const featPath = writeFile(root, 'features/demo.feature', 'Feature: Demo\n  Scenario: S\n    Given a\n');
        const configService = createConfigService();
        const cts = new vscode.CancellationTokenSource();
        disposables.push(cts);

        // 1. Untrusted workspace
        const untrustedAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            isWorkspaceTrustedOverride: false,
            spawnFn: fakeSpawn
        });
        const untrustedDiags: ExecutionDiagnostic[] = [];
        const untrustedRes = await untrustedAdapter.runTarget({
            runId: 'run-untrusted',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_x.py::test_s'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {},
            onDiagnostic: d => untrustedDiags.push(d)
        });
        assert.strictEqual(untrustedRes.abortedBeforeStart, true);
        assert.strictEqual(spawns, 0);
        assert.ok(untrustedDiags.some(d => d.kind === 'untrusted'));

        // 2. Empty nodeIds refused without spawning broad pytest
        const trustedAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            isWorkspaceTrustedOverride: true,
            spawnFn: fakeSpawn
        });
        const noNodesRes = await trustedAdapter.runTarget({
            runId: 'run-nonodes',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: [],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {}
        });
        assert.strictEqual(noNodesRes.abortedBeforeStart, true);
        assert.ok(noNodesRes.classifiedFailureMessage?.includes('exact collected'));
        assert.strictEqual(spawns, 0);

        // 3. Invalid explicit interpreter fails cleanly before spawn
        const badInterpAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: path.join(root, 'missing_python.exe'),
            isWorkspaceTrustedOverride: true,
            spawnFn: fakeSpawn
        });
        const badInterpRes = await badInterpAdapter.runTarget({
            runId: 'run-badinterp',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_x.py::test_s'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {}
        });
        assert.strictEqual(badInterpRes.abortedBeforeStart, true);
        assert.strictEqual(spawns, 0);
    });

    test('executes exact collected BDD nodeids (pass + fail), never runs ordinary sentinel, and never mutates user config', async function () {
        this.timeout(25000);
        if (!localProbe.pythonExe || !localProbe.hasPytest) {
            return;
        }

        const root = makeTempDir('gherkin-pytest-exec-real-');
        const sentinelFlag = path.join(root, 'sentinel_ran.flag');
        const pyprojectPath = writeFile(
            root,
            'pyproject.toml',
            '[tool.pytest.ini_options]\naddopts = "-q"\n'
        );
        const beforeHash = crypto.createHash('sha256').update(fs.readFileSync(pyprojectPath)).digest('hex');

        const featPath = writeFile(
            root,
            'features/exec.feature',
            'Feature: Exec\n  Scenario: Pass\n    Given ok\n  Scenario: Fail\n    Given boom\n'
        );
        writeFile(
            root,
            'tests/test_ordinary_sentinel.py',
            [
                'from pathlib import Path',
                'def test_ordinary_sentinel():',
                `    Path(r"${sentinelFlag}").write_text("RAN", encoding="utf-8")`,
                '    assert True',
                ''
            ].join('\n')
        );
        writeFile(
            root,
            'tests/test_bdd_exec.py',
            [
                'from types import SimpleNamespace',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", name="Exec")`,
                'def test_passing_scenario():',
                '    assert 2 + 2 == 4',
                'test_passing_scenario.__scenario__ = SimpleNamespace(feature=FEATURE, name="Pass", line_number=2)',
                '',
                'def test_failing_scenario():',
                '    assert 2 + 2 == 5, "Expected 4 but got 5"',
                'test_failing_scenario.__scenario__ = SimpleNamespace(feature=FEATURE, name="Fail", line_number=4)',
                ''
            ].join('\n')
        );

        const adapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: localProbe.pythonExe,
            isWorkspaceTrustedOverride: true
        });

        const store = new ExecutionResultStore();
        disposables.push(store);
        const runId = 'pytest-real-exec-1';
        store.applyEvent({
            type: 'run_started',
            runId,
            name: 'pytest-bdd real run',
            framework: 'pytest-bdd',
            mode: 'run',
            workspaceId: vscode.Uri.file(root).toString(),
            capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
            totalSelected: 2,
            timestamp: Date.now()
        });

        const events: NormalizedExecutionEvent[] = [];
        const cts = new vscode.CancellationTokenSource();
        disposables.push(cts);

        const result = await adapter.runTarget({
            runId,
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: [
                'tests/test_bdd_exec.py::test_passing_scenario',
                'tests/test_bdd_exec.py::test_failing_scenario'
            ],
            configService: createConfigService(),
            token: cts.token,
            resolveScenario: () => undefined,
            resolveNodeId: nodeid => ({
                id: `sc:${nodeid}`,
                featureId: 'feat:exec',
                featureName: 'Exec',
                featureUri: vscode.Uri.file(featPath).toString(),
                scenarioId: `sc:${nodeid}`,
                scenarioName: nodeid.includes('passing') ? 'Pass' : 'Fail',
                isOutlineExample: false
            }),
            onEvent: ev => {
                events.push(ev);
                store.applyEvent(ev);
            },
            onOutput: () => {}
        });

        assert.strictEqual(result.exitCode, 1);
        assert.ok(result.executionEventsEmitted >= 4);
        // Ordinary sentinel MUST NEVER have executed!
        assert.strictEqual(fs.existsSync(sentinelFlag), false, 'Ordinary pytest sentinel must NEVER execute');
        // User pyproject.toml MUST NOT be mutated!
        const afterHash = crypto.createHash('sha256').update(fs.readFileSync(pyprojectPath)).digest('hex');
        assert.strictEqual(afterHash, beforeHash, 'User pyproject.toml must remain completely untouched');

        const run = store.getRun(runId);
        assert.ok(run);
        assert.strictEqual(run.scenarios.length, 2);
        const passSc = run.scenarios.find(s => s.scenarioName === 'Pass');
        const failSc = run.scenarios.find(s => s.scenarioName === 'Fail');
        assert.strictEqual(passSc?.status, 'passed');
        assert.strictEqual(failSc?.status, 'failed');

        // Non-existent nodeid returns clean non-zero failure without false pass
        const badNodeRes = await adapter.runTarget({
            runId: 'pytest-bad-node',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_bdd_exec.py::test_does_not_exist'],
            configService: createConfigService(),
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {}
        });
        assert.ok(badNodeRes.exitCode !== 0 && badNodeRes.exitCode !== null);
        assert.ok(badNodeRes.classifiedFailureMessage);
    });

    test('handles mid-run cancellation cleanly and stays isolated during concurrent Behave and pytest-bdd runs', async function () {
        this.timeout(25000);
        if (!localProbe.pythonExe || !localProbe.hasPytest) {
            return;
        }

        const root = makeTempDir('gherkin-pytest-cancel-concurrent-');
        const featPath = writeFile(root, 'features/slow.feature', 'Feature: Slow\n  Scenario: Slow\n    Given sleep\n');
        writeFile(
            root,
            'tests/test_slow.py',
            [
                'import time',
                'from types import SimpleNamespace',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", name="Slow")`,
                'def test_slow_bdd():',
                '    time.sleep(10)',
                'test_slow_bdd.__scenario__ = SimpleNamespace(feature=FEATURE, name="Slow", line_number=2)',
                '',
                'def test_fast_bdd():',
                '    assert True',
                'test_fast_bdd.__scenario__ = SimpleNamespace(feature=FEATURE, name="Fast", line_number=4)',
                ''
            ].join('\n')
        );

        const adapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: localProbe.pythonExe,
            isWorkspaceTrustedOverride: true
        });
        const configService = createConfigService();

        // 1. Mid-run cancellation terminates process cleanly and never marks scenario passed
        const cancelCts = new vscode.CancellationTokenSource();
        disposables.push(cancelCts);
        const cancelEvents: NormalizedExecutionEvent[] = [];
        setTimeout(() => cancelCts.cancel(), 700);

        const cancelRes = await adapter.runTarget({
            runId: 'pytest-cancel-run',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_slow.py::test_slow_bdd'],
            configService,
            token: cancelCts.token,
            resolveScenario: () => undefined,
            onEvent: ev => cancelEvents.push(ev),
            onOutput: () => {}
        });
        assert.strictEqual(cancelRes.exitCode, null, 'Cancelled run must settle with null exitCode');
        assert.ok(
            !cancelEvents.some(e => e.type === 'scenario_finished' && e.status === 'passed'),
            'Cancelled run must NEVER emit a passed scenario'
        );

        // 2. Concurrent execution isolation: real pytest-bdd run alongside a simultaneous Behave-style run in shared ExecutionResultStore
        const store = new ExecutionResultStore();
        disposables.push(store);
        const pytestRunId = 'concurrent-pytest';
        const behaveRunId = 'concurrent-behave';

        store.applyEvent({
            type: 'run_started',
            runId: pytestRunId,
            name: 'Concurrent pytest-bdd',
            framework: 'pytest-bdd',
            mode: 'run',
            workspaceId: vscode.Uri.file(root).toString(),
            capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
            totalSelected: 1,
            timestamp: Date.now()
        });
        store.applyEvent({
            type: 'run_started',
            runId: behaveRunId,
            name: 'Concurrent Behave',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///behave-sibling-root',
            capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
            totalSelected: 1,
            timestamp: Date.now()
        });

        const runCts = new vscode.CancellationTokenSource();
        disposables.push(runCts);

        const behaveSimulated = (async () => {
            store.applyEvent({
                type: 'scenario_started',
                runId: behaveRunId,
                scenarioId: 'behave#scenario:2',
                featureName: 'Behave Sibling',
                scenarioName: 'Behave Pass',
                timestamp: Date.now()
            });
            await new Promise(resolve => setTimeout(resolve, 150));
            store.applyEvent({
                type: 'scenario_finished',
                runId: behaveRunId,
                scenarioId: 'behave#scenario:2',
                status: 'passed',
                durationMs: 150,
                timingSource: 'framework',
                endTime: Date.now()
            });
            store.applyEvent({
                type: 'run_finished',
                runId: behaveRunId,
                status: 'passed',
                timestamp: Date.now()
            });
        })();

        const pytestLive = adapter.runTarget({
            runId: pytestRunId,
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_slow.py::test_fast_bdd'],
            configService,
            token: runCts.token,
            resolveScenario: () => undefined,
            onEvent: ev => store.applyEvent(ev),
            onOutput: () => {}
        }).then(res => {
            store.applyEvent({
                type: 'run_finished',
                runId: pytestRunId,
                status: res.exitCode === 0 ? 'passed' : 'failed',
                timestamp: Date.now()
            });
            return res;
        });

        const [pytestResult] = await Promise.all([pytestLive, behaveSimulated]);
        assert.strictEqual(pytestResult.exitCode, 0);

        const pytestRun = store.getRun(pytestRunId);
        const behaveRun = store.getRun(behaveRunId);
        assert.ok(pytestRun && behaveRun);
        assert.strictEqual(pytestRun.status, 'passed');
        assert.strictEqual(pytestRun.scenarios.length, 1);
        assert.strictEqual(behaveRun.status, 'passed');
        assert.strictEqual(behaveRun.scenarios.length, 1);
        assert.notStrictEqual(pytestRun.scenarios[0].id, behaveRun.scenarios[0].id);
    });

    test('classifies missing plugin, missing pytest, exit code 5 (no tests), and zero-event exit 0 without false pass', async () => {
        const root = makeTempDir('gherkin-pytest-exec-errors-');
        const featPath = writeFile(root, 'features/err.feature', 'Feature: Err\n  Scenario: S\n    Given a\n');
        const configService = createConfigService();
        const cts = new vscode.CancellationTokenSource();
        disposables.push(cts);

        const makeSyntheticSpawn = (stderrText: string, exitCode: number): typeof cp.spawn =>
            ((() => {
                const child = Object.assign(new EventEmitter(), {
                    stdout: new EventEmitter(),
                    stderr: new EventEmitter(),
                    kill: () => true
                });
                setImmediate(() => {
                    if (stderrText) {
                        child.stderr.emit('data', Buffer.from(stderrText, 'utf8'));
                    }
                    child.emit('close', exitCode, null);
                });
                return child;
            }) as unknown) as typeof cp.spawn;

        // 1. Missing reporting plugin at runtime
        const missingPluginDiags: ExecutionDiagnostic[] = [];
        const missingPluginAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: process.execPath,
            isWorkspaceTrustedOverride: true,
            spawnFn: makeSyntheticSpawn("ERROR: ModuleNotFoundError: No module named 'vscode_pytest_bdd_reporter'\n", 4)
        });
        const missingPluginRes = await missingPluginAdapter.runTarget({
            runId: 'run-missing-plugin',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_a.py::test_s'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {},
            onDiagnostic: d => missingPluginDiags.push(d)
        });
        assert.strictEqual(missingPluginRes.exitCode, 4);
        assert.ok(missingPluginDiags.some(d => d.kind === 'missing_plugin'));
        assert.ok(missingPluginRes.classifiedFailureMessage?.includes('vscode_pytest_bdd_reporter'));

        // 2. Missing pytest module
        const missingPytestDiags: ExecutionDiagnostic[] = [];
        const missingPytestAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: process.execPath,
            isWorkspaceTrustedOverride: true,
            spawnFn: makeSyntheticSpawn("No module named pytest\n", 1)
        });
        const missingPytestRes = await missingPytestAdapter.runTarget({
            runId: 'run-missing-pytest',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_a.py::test_s'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {},
            onDiagnostic: d => missingPytestDiags.push(d)
        });
        assert.strictEqual(missingPytestRes.exitCode, 1);
        assert.ok(missingPytestDiags.some(d => d.kind === 'missing_pytest'));

        // 3. Exit code 5 (no tests collected) surfaces classified failure
        const noTestsAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: process.execPath,
            isWorkspaceTrustedOverride: true,
            spawnFn: makeSyntheticSpawn('', 5)
        });
        const noTestsRes = await noTestsAdapter.runTarget({
            runId: 'run-no-tests',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_a.py::test_s'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {}
        });
        assert.strictEqual(noTestsRes.exitCode, 5);
        assert.ok(noTestsRes.classifiedFailureMessage);

        // 4. Exit code 0 with zero structured events never fabricates a pass
        const silentZeroAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: process.execPath,
            isWorkspaceTrustedOverride: true,
            spawnFn: makeSyntheticSpawn('', 0)
        });
        const silentZeroRes = await silentZeroAdapter.runTarget({
            runId: 'run-silent-zero',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_a.py::test_s'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {}
        });
        assert.strictEqual(silentZeroRes.exitCode, 0);
        assert.strictEqual(silentZeroRes.executionEventsEmitted, 0);
        assert.ok(silentZeroRes.missingEventsMessage, 'Zero-event exit 0 must surface missingEventsMessage');
    });

    test('acquires synchronous fallback reservation on direct runTarget and rejects invalid configured pytest.pythonInterpreter loudly', async () => {
        const root = makeTempDir('gpt-pytest-adapter-res-');
        const featPath = path.join(root, 'features', 'res.feature');
        fs.mkdirSync(path.dirname(featPath), { recursive: true });
        fs.writeFileSync(featPath, 'Feature: Res\n  Scenario: S\n    Given a\n', 'utf8');

        // 1. Direct runTarget without context.reservation blocks overlapping duplicate direct call
        let releaseChild: (() => void) | undefined;
        let spawnCount = 0;
        const holdingSpawn = (() => {
            spawnCount++;
            const child = new EventEmitter() as any;
            child.stdout = new EventEmitter();
            child.stderr = new EventEmitter();
            child.pid = 77000 + spawnCount;
            child.killed = false;
            child.kill = () => {
                child.killed = true;
                return true;
            };
            releaseChild = () => child.emit('close', 0, null);
            return child;
        }) as unknown as typeof cp.spawn;

        const adapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: process.execPath,
            isWorkspaceTrustedOverride: true,
            spawnFn: holdingSpawn
        });
        const configService = createConfigService();
        const cts = new vscode.CancellationTokenSource();
        disposables.push(cts);

        const firstPromise = adapter.runTarget({
            runId: 'run-direct-1',
            targetUri: vscode.Uri.file(featPath),
            targetLine: 2,
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_res.py::test_s'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {}
        });

        const dupDiags: ExecutionDiagnostic[] = [];
        const dupRes = await adapter.runTarget({
            runId: 'run-direct-2',
            targetUri: vscode.Uri.file(featPath),
            targetLine: 2,
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_res.py::test_s'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {},
            onDiagnostic: d => dupDiags.push(d)
        });
        assert.strictEqual(dupRes.abortedBeforeStart, true, 'Duplicate direct runTarget must abort before start');
        assert.ok(dupDiags.some(d => d.kind === 'already_running'));

        // Wait for the first run to reach process spawn (event-driven, then release)
        while (!releaseChild) {
            await new Promise<void>(r => setImmediate(r));
        }
        assert.strictEqual(spawnCount, 1, 'Duplicate direct runTarget must not spawn a second process');

        releaseChild();
        await firstPromise;

        // 2. Invalid configured pytest.pythonInterpreter fails loudly instead of falling back
        const invalidCfgService = {
            getEffectivePytestConfig: () => ({
                configuredFramework: 'pytest-bdd',
                frameworkOverride: 'pytest-bdd',
                featureRoots: [],
                effectiveFeatureGlobs: ['**/*.feature'],
                rootDir: '',
                resolvedRootDir: root,
                configFile: '',
                resolvedConfigFile: undefined,
                pythonInterpreter: undefined,
                invalidPythonInterpreterReason: 'Configured "gherkinPowerTools.pytest.pythonInterpreter" contains disallowed shell metacharacters.',
                additionalArguments: [],
                executionOverridesAllowed: true
            })
        } as unknown as ConfigurationService;

        let spawnedInvalid = false;
        const invalidAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            isWorkspaceTrustedOverride: true,
            spawnFn: (() => {
                spawnedInvalid = true;
                throw new Error('must not spawn');
            }) as unknown as typeof cp.spawn
        });
        const invalidDiags: ExecutionDiagnostic[] = [];
        const invalidRes = await invalidAdapter.runTarget({
            runId: 'run-invalid-interp',
            targetUri: vscode.Uri.file(featPath),
            targetLine: 2,
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_res.py::test_s'],
            configService: invalidCfgService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {},
            onDiagnostic: d => invalidDiags.push(d)
        });
        assert.strictEqual(spawnedInvalid, false);
        assert.strictEqual(invalidRes.abortedBeforeStart, true);
        assert.ok(invalidDiags.some(d => d.kind === 'invalid_interpreter'));
    });
});
