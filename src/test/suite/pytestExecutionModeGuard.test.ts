import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import { clearAllExecutionReservations } from '../../execution';
import { ExecutionAdapterRegistry, ExecutionDiagnostic } from '../../executionInspector/adapter';
import { createBehaveExecutionAdapter } from '../../executionInspector/behaveAdapter';
import { createPytestBddExecutionAdapter } from '../../executionInspector/pytestBddAdapter';
import { PYTEST_BDD_EXECUTION_CAPABILITIES } from '../../executionInspector/pytestOutcomes';
import { ExecutionResultStore } from '../../executionInspector/store';
import { CollectionIdentityMap } from '../../frameworks/identities';
import {
    PytestBddCollectedItem,
    PytestBddCollectionReport,
    collectPytestBddScenarios
} from '../../frameworks/pytestBddCollection';
import { PytestBddEditorIntelligenceService } from '../../frameworks/pytestBddEditorService';
import {
    evaluatePytestBddReadinessFromPayload,
    formatPytestBddReadinessSummary
} from '../../frameworks/pytestBddReadiness';
import {
    discoverAndReadPytestConfigAddopts,
    evaluatePytestExecutionMode,
    extractPytestAddoptsFromContent,
    tokenizePytestOptionString
} from '../../frameworks/pytestExecutionModeGuard';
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
        modulePath: overrides.modulePath ?? '/proj/tests/test_mode.py',
        moduleCanonicalUri: overrides.moduleCanonicalUri ?? 'file:///proj/tests/test_mode.py',
        moduleRelPath: overrides.moduleRelPath ?? 'tests/test_mode.py',
        functionName: overrides.functionName ?? 'test_mode',
        functionLine: overrides.functionLine ?? 5,
        featurePath: overrides.featurePath ?? '/proj/features/mode.feature',
        featureCanonicalUri: overrides.featureCanonicalUri ?? 'file:///proj/features/mode.feature',
        featureRelPath: overrides.featureRelPath ?? 'features/mode.feature',
        featureName: overrides.featureName ?? 'Mode Guard',
        scenarioName: overrides.scenarioName ?? 'Serial case',
        scenarioLine: overrides.scenarioLine ?? 2,
        isOutline: overrides.isOutline ?? false,
        tags: overrides.tags ?? [],
        markers: overrides.markers ?? [],
        nonExampleParamNames: [],
        dynamicMetadataUnresolved: false,
        unresolvedReasons: []
    };
}

suite('pytest Plugins & Unsupported Execution Modes Guard', () => {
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
        const diag = vscode.languages.createDiagnosticCollection('pytest-mode-guard-test');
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

    test('tokenizes quoted addopts and extracts addopts across pytest.ini, pyproject.toml, tox.ini, and setup.cfg', () => {
        assert.deepStrictEqual(
            tokenizePytestOptionString(`-n auto -k "not slow and not flaky" --tb='short'`),
            ['-n', 'auto', '-k', 'not slow and not flaky', '--tb=short']
        );

        const iniRes = extractPytestAddoptsFromContent(
            'pytest.ini',
            [
                '[pytest]',
                'addopts =',
                '    -v',
                '    # comment inside multiline addopts',
                '    -n auto',
                '    --reruns 2',
                'testpaths = tests'
            ].join('\n')
        );
        assert.strictEqual(iniRes.foundConfig, true);
        assert.deepStrictEqual(iniRes.tokens, ['-v', '-n', 'auto', '--reruns', '2']);

        const tomlStrRes = extractPytestAddoptsFromContent(
            'pyproject.toml',
            [
                '[tool.pytest.ini_options]',
                'addopts = "-n logical --dist=loadscope" # inline comment'
            ].join('\n')
        );
        assert.strictEqual(tomlStrRes.foundConfig, true);
        assert.deepStrictEqual(tomlStrRes.tokens, ['-n', 'logical', '--dist=loadscope']);

        const tomlArrayRes = extractPytestAddoptsFromContent(
            'pyproject.toml',
            [
                '[tool.pytest]',
                'addopts = [',
                '  "-n",',
                '  "auto",',
                '  "-k",',
                '  "not flaky"',
                ']'
            ].join('\n')
        );
        assert.strictEqual(tomlArrayRes.foundConfig, true);
        assert.deepStrictEqual(tomlArrayRes.tokens, ['-n', 'auto', '-k', 'not flaky']);

        const toxRes = extractPytestAddoptsFromContent('tox.ini', '[pytest]\naddopts = --force-flaky --max-runs=3\n');
        assert.strictEqual(toxRes.foundConfig, true);
        assert.deepStrictEqual(toxRes.tokens, ['--force-flaky', '--max-runs=3']);

        const setupCfgRes = extractPytestAddoptsFromContent('setup.cfg', '[tool:pytest]\naddopts = --lf --forked\n');
        assert.strictEqual(setupCfgRes.foundConfig, true);
        assert.deepStrictEqual(setupCfgRes.tokens, ['--lf', '--forked']);
    });

    test('rejects xdist, forked, retry/rerun/flaky/repeat, and selection-changing flags across CLI, addopts, and PYTEST_ADDOPTS', () => {
        const cases: Array<{ label: string; args?: string[]; addopts?: string; envAddopts?: string; expectedCategory: string }> = [
            { label: 'CLI -n auto', args: ['-n', 'auto'], expectedCategory: 'parallel_xdist' },
            { label: 'CLI -n4 compact', args: ['-n4'], expectedCategory: 'parallel_xdist' },
            { label: 'CLI --numprocesses=2', args: ['--numprocesses=2'], expectedCategory: 'parallel_xdist' },
            { label: 'CLI --dist=loadscope', args: ['--dist=loadscope'], expectedCategory: 'parallel_xdist' },
            { label: 'CLI --forked', args: ['--forked'], expectedCategory: 'parallel_xdist' },
            { label: 'CLI -p xdist', args: ['-p', 'xdist'], expectedCategory: 'parallel_xdist' },
            { label: 'CLI --looponfail', args: ['-f'], expectedCategory: 'parallel_xdist' },
            { label: 'CLI --reruns 2', args: ['--reruns', '2'], expectedCategory: 'retry_rerun' },
            { label: 'CLI --retries=3', args: ['--retries=3'], expectedCategory: 'retry_rerun' },
            { label: 'CLI --force-flaky', args: ['--force-flaky'], expectedCategory: 'retry_rerun' },
            { label: 'CLI --count=2', args: ['--count=2'], expectedCategory: 'retry_rerun' },
            { label: 'CLI --lf', args: ['--lf'], expectedCategory: 'selection_changing' },
            { label: 'CLI --picked', args: ['--picked'], expectedCategory: 'selection_changing' },
            { label: 'CLI --testmon', args: ['--testmon'], expectedCategory: 'selection_changing' },
            { label: 'CLI --shard-id 1', args: ['--shard-id', '1', '--num-shards', '4'], expectedCategory: 'selection_changing' },
            { label: 'CLI --splits 2', args: ['--splits', '2', '--group', '1'], expectedCategory: 'selection_changing' },
            { label: 'config addopts -n auto', addopts: '[pytest]\naddopts = -n auto --tb=short\n', expectedCategory: 'parallel_xdist' },
            { label: 'config addopts --reruns 2', addopts: '[pytest]\naddopts = --reruns 2 --reruns-delay 1\n', expectedCategory: 'retry_rerun' },
            { label: 'env PYTEST_ADDOPTS -n 2', envAddopts: '-n 2', expectedCategory: 'parallel_xdist' },
            { label: 'CLI -o addopts=-n 4', args: ['-o', 'addopts=-n 4'], expectedCategory: 'parallel_xdist' }
        ];

        for (const c of cases) {
            const evalRes = evaluatePytestExecutionMode({
                operation: 'run',
                additionalArguments: c.args,
                env: c.envAddopts ? { PYTEST_ADDOPTS: c.envAddopts } : {},
                ...(c.addopts
                    ? { configContentOverride: { fileName: 'pytest.ini', content: c.addopts } }
                    : {})
            });
            assert.strictEqual(evalRes.supported, false, `Expected rejection for ${c.label}`);
            assert.ok(
                evalRes.findings.some(f => f.category === c.expectedCategory),
                `Expected category ${c.expectedCategory} for ${c.label}, got ${JSON.stringify(evalRes.findings)}`
            );
            assert.ok(evalRes.summaryMessage && evalRes.summaryMessage.includes('serial mode'));
            assert.ok(evalRes.guidance && evalRes.guidance.length > 10);
        }
    });

    test('allows unrelated plugins, standard flags, keyword values mentioning plugin names, and explicit user serial overrides', () => {
        // 1. Unrelated plugins + standard flags + tricky `-k`/`-m` values must NOT trigger false positives
        const benignRes = evaluatePytestExecutionMode({
            operation: 'run',
            configContentOverride: {
                fileName: 'pytest.ini',
                content: '[pytest]\naddopts = -v --tb=short --strict-markers --cov=my_pkg --cov-report=term-missing --timeout=30\n'
            },
            additionalArguments: [
                '-s',
                '-rf',
                '--maxfail=1',
                '-k',
                'not flaky and not xdist and not reruns',
                '-m',
                'smoke',
                '--html=report.html',
                '--junitxml=junit.xml',
                '-p',
                'asyncio',
                '-p',
                'no:cacheprovider'
            ],
            env: {}
        });
        assert.strictEqual(benignRes.supported, true);
        assert.strictEqual(benignRes.findings.length, 0);

        // 2. Explicit user serial opt-out `-n 0` overrides `pytest.ini` `-n auto` without mutating config
        const optOutZero = evaluatePytestExecutionMode({
            operation: 'run',
            configContentOverride: {
                fileName: 'pytest.ini',
                content: '[pytest]\naddopts = -n auto --dist=loadscope\n'
            },
            additionalArguments: ['-n', '0'],
            env: {}
        });
        assert.strictEqual(optOutZero.supported, true);
        assert.ok(optOutZero.explicitUserOverrides.includes('-n 0'));

        // 3. Explicit user `-p no:xdist` and `--reruns=0` clear config addopts
        const optOutPlugin = evaluatePytestExecutionMode({
            operation: 'run',
            configContentOverride: {
                fileName: 'pytest.ini',
                content: '[pytest]\naddopts = -n auto --reruns 2 --reruns-delay 1\n'
            },
            additionalArguments: ['-p', 'no:xdist', '--reruns=0'],
            env: {}
        });
        assert.strictEqual(optOutPlugin.supported, true);

        // 4. Explicit user `-o addopts=-v` overrides config addopts cleanly
        const optOutIni = evaluatePytestExecutionMode({
            operation: 'run',
            configContentOverride: {
                fileName: 'pytest.ini',
                content: '[pytest]\naddopts = -n auto\n'
            },
            additionalArguments: ['-o', 'addopts=-v'],
            env: {}
        });
        assert.strictEqual(optOutIni.supported, true);

        // 5. Official pytest config precedence: root `pytest.ini` (no addopts) wins over `setup.cfg`
        const root = makeTempDir('gherkin-pytest-cfg-prec-');
        writeFile(root, 'pytest.ini', '[pytest]\nmarkers =\n    smoke: smoke tests\n');
        writeFile(root, 'setup.cfg', '[tool:pytest]\naddopts = -n auto\n');
        const discovered = discoverAndReadPytestConfigAddopts({ cwd: root });
        assert.strictEqual(discovered.configFile, 'pytest.ini');
        assert.deepStrictEqual(discovered.tokens, []);
        const precEval = evaluatePytestExecutionMode({ operation: 'run', cwd: root, env: {} });
        assert.strictEqual(precEval.supported, true);
    });

    test('blocks adapter runTarget/debugTarget and TestController on pytest.ini addopts=-n auto without mutating config or polluting historical runs', async () => {
        const root = makeTempDir('gherkin-pytest-mode-block-');
        const rootUri = vscode.Uri.file(root);
        const rootCanon = canonicalizeResourceUri(rootUri.toString());
        const iniContent = '[pytest]\naddopts = -n auto --tb=short\n';
        const iniPath = writeFile(root, 'pytest.ini', iniContent);
        writeFile(root, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');
        const featPath = writeFile(
            root,
            'features/mode.feature',
            'Feature: Mode Guard\n  Scenario: Serial case\n    Given ready\n'
        );
        const featUri = vscode.Uri.file(featPath);
        const featCanon = canonicalizeResourceUri(featUri.toString());
        const pyPath = writeFile(
            root,
            'tests/test_mode.py',
            'from pytest_bdd import scenario\n\n@scenario("../features/mode.feature", "Serial case")\ndef test_mode():\n    pass\n'
        );

        let spawnCalls = 0;
        const adapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: process.execPath,
            isWorkspaceTrustedOverride: true,
            isPythonDebuggerAvailableOverride: true,
            spawnFn: (() => {
                spawnCalls++;
                throw new Error('Must NOT spawn python when unsupported mode is configured');
            }) as unknown as typeof cp.spawn
        });

        const configService = createConfigService();
        const cts = new vscode.CancellationTokenSource();
        disposables.push(cts);

        // 1. Direct adapter.runTarget blocks before spawning and never touches pytest.ini
        const runDiags: ExecutionDiagnostic[] = [];
        const runRes = await adapter.runTarget({
            runId: 'mode-run-1',
            targetUri: featUri,
            projectRootUri: rootUri,
            targetNodeIds: ['tests/test_mode.py::test_mode'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {},
            onDiagnostic: d => runDiags.push(d)
        });
        assert.strictEqual(runRes.abortedBeforeStart, true);
        assert.strictEqual(spawnCalls, 0);
        assert.ok(runDiags.some(d => d.kind === 'unsupported_execution_mode'));
        assert.ok(runRes.classifiedFailureMessage?.includes('-n auto'));
        assert.ok(runRes.classifiedFailureMessage?.includes('pytest.ini'));
        assert.strictEqual(fs.readFileSync(iniPath, 'utf8'), iniContent, 'pytest.ini must NEVER be mutated');

        // 2. Direct adapter.debugTarget also blocks before launching debugger
        const dbgDiags: ExecutionDiagnostic[] = [];
        const dbgRes = await adapter.debugTarget({
            runId: 'mode-dbg-1',
            targetUri: featUri,
            projectRootUri: rootUri,
            targetNodeIds: ['tests/test_mode.py::test_mode'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {},
            onDiagnostic: d => dbgDiags.push(d)
        });
        assert.strictEqual(dbgRes.abortedBeforeStart, true);
        assert.ok(dbgDiags.some(d => d.kind === 'unsupported_execution_mode'));

        // 3. TestController blocks run & debug before creating store runs, preserving historical runs untouched
        const store = new ExecutionResultStore();
        disposables.push(store);
        store.applyEvent({
            type: 'run_started',
            runId: 'hist-serial-1',
            name: 'Historical serial run',
            framework: 'pytest-bdd',
            mode: 'run',
            workspaceId: rootUri.toString(),
            capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
            totalSelected: 1,
            timestamp: 1000
        });
        store.applyEvent({ type: 'run_finished', runId: 'hist-serial-1', timestamp: 1050 });

        const editorService = new PytestBddEditorIntelligenceService(configService);
        disposables.push(editorService);
        const registry = new ExecutionAdapterRegistry(createBehaveExecutionAdapter(), [adapter]);

        const origWarn = vscode.window.showWarningMessage;
        const origGetWs = vscode.workspace.getWorkspaceFolder;
        const warnings: string[] = [];
        (vscode.window as any).showWarningMessage = (m: string) => {
            warnings.push(m);
            return Promise.resolve(undefined);
        };
        (vscode.workspace as any).getWorkspaceFolder = () => ({ uri: rootUri, name: 'mode-root', index: 0 });

        const controller = new GherkinTestController(
            { subscriptions: [], extensionPath: REPO_ROOT } as unknown as vscode.ExtensionContext,
            configService,
            `gherkin-pytest-mode-ctrl-${Date.now()}`,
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
            collectionId: 'col-mode',
            projectRootCanonicalUri: rootCanon,
            rootPath: root,
            exitCode: 0,
            items: [
                makeCollectedItem({
                    nodeid: 'tests/test_mode.py::test_mode',
                    modulePath: pyPath,
                    moduleCanonicalUri: canonicalizeResourceUri(vscode.Uri.file(pyPath).toString()),
                    featurePath: featPath,
                    featureCanonicalUri: featCanon
                })
            ],
            identityMap: new CollectionIdentityMap('col-mode', rootCanon, 'pytest-bdd'),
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

        const ctrlRun = await controller.rerunTarget(featUri, 2);
        assert.strictEqual(ctrlRun.executed, false);
        assert.ok(ctrlRun.reason?.includes('-n auto'));
        assert.strictEqual(store.getAllRuns().length, 1, 'Historical run must stay untouched');
        assert.ok(warnings.some(w => w.includes('-n auto')));

        const ctrlDbg = await controller.debugTarget(featUri, 2);
        assert.strictEqual(ctrlDbg.executed, false);
        assert.ok(ctrlDbg.reason?.includes('-n auto'));
        assert.strictEqual(store.getAllRuns().length, 1, 'Historical run must stay untouched after blocked debug');
    });

    test('guards collection against selection-changing flags and keeps readiness green with advisory note when xdist/rerun plugins are installed', async () => {
        const root = makeTempDir('gherkin-pytest-col-mode-');
        let spawned = false;
        const colRes = await collectPytestBddScenarios({
            trusted: true,
            isWorkspaceTrustedOverride: true,
            projectRootPath: root,
            extensionPath: REPO_ROOT,
            additionalArguments: ['--lf'],
            spawnFn: (() => {
                spawned = true;
                throw new Error('Collection must refuse --lf before spawning');
            }) as unknown as typeof cp.spawn
        });
        assert.strictEqual(colRes.ok, false);
        assert.strictEqual(colRes.reasonCode, 'unsupported_execution_mode');
        assert.strictEqual(colRes.spawnedProcess, false);
        assert.strictEqual(spawned, false);

        // Readiness remains ready:true when pytest-xdist or pytest-rerunfailures is merely installed
        const readiness = evaluatePytestBddReadinessFromPayload(
            {
                pythonVersion: '3.12.4',
                pytestVersion: '9.2.0',
                pytestBddVersion: '9.0.1',
                installedPlugins: [
                    { name: 'pytest-xdist', version: '3.6.1' },
                    { name: 'pytest-rerunfailures', version: '15.0' }
                ]
            },
            { spawnedProcess: false }
        );
        assert.strictEqual(readiness.ready, true);
        const summary = formatPytestBddReadinessSummary(readiness);
        assert.ok(summary.includes('pytest-xdist 3.6.1'));
        assert.ok(summary.includes('serial mode is enforced'));
    });

    test('live pytest runs serially with an unrelated plugin and flags runtime conftest-activated xdist/retry modes', async function () {
        this.timeout(30000);
        if (!localProbe.pythonExe || !localProbe.hasPytest) {
            return;
        }

        // 1. Positive live fixture: serial run WITH an unrelated custom plugin + standard addopts passes cleanly
        const serialRoot = makeTempDir('gherkin-pytest-serial-ok-');
        const serialRootUri = vscode.Uri.file(serialRoot);
        const sentinelFile = path.join(serialRoot, 'ordinary_sentinel.flag');
        const pluginTouchedFile = path.join(serialRoot, 'unrelated_plugin_ran.flag');

        writeFile(serialRoot, 'pytest.ini', '[pytest]\naddopts = -v --tb=short\n');
        writeFile(
            serialRoot,
            'tests/conftest.py',
            [
                'from pathlib import Path',
                'def pytest_configure(config):',
                `    Path(r"${pluginTouchedFile}").write_text("UNRELATED_OK", encoding="utf-8")`,
                ''
            ].join('\n')
        );
        const featPath = writeFile(
            serialRoot,
            'features/serial.feature',
            'Feature: Serial OK\n  Scenario: Passes with unrelated plugin\n    Given ok\n'
        );
        const featUri = vscode.Uri.file(featPath);
        writeFile(
            serialRoot,
            'tests/test_ordinary.py',
            [
                'from pathlib import Path',
                'def test_ordinary():',
                `    Path(r"${sentinelFile}").write_text("RAN", encoding="utf-8")`,
                '    assert True',
                ''
            ].join('\n')
        );
        writeFile(
            serialRoot,
            'tests/test_serial.py',
            [
                'from types import SimpleNamespace',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", name="Serial OK")`,
                'def test_serial_case():',
                '    assert True',
                'test_serial_case.__scenario__ = SimpleNamespace(feature=FEATURE, name="Passes with unrelated plugin", line_number=2)',
                ''
            ].join('\n')
        );

        const adapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: localProbe.pythonExe,
            isWorkspaceTrustedOverride: true
        });
        const configService = createConfigService();
        const cts = new vscode.CancellationTokenSource();
        disposables.push(cts);

        const serialEvents: any[] = [];
        const serialDiags: ExecutionDiagnostic[] = [];
        const serialRes = await adapter.runTarget({
            runId: 'live-serial-1',
            targetUri: featUri,
            projectRootUri: serialRootUri,
            targetNodeIds: ['tests/test_serial.py::test_serial_case'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: e => serialEvents.push(e),
            onOutput: () => {},
            onDiagnostic: d => serialDiags.push(d)
        });

        assert.strictEqual(serialRes.abortedBeforeStart, undefined);
        assert.strictEqual(serialRes.exitCode, 0);
        assert.strictEqual(serialRes.classifiedFailureMessage, undefined);
        assert.strictEqual(serialDiags.filter(d => d.kind === 'unsupported_execution_mode').length, 0);
        assert.ok(fs.existsSync(pluginTouchedFile), 'Unrelated plugin hook must run normally');
        assert.strictEqual(fs.existsSync(sentinelFile), false, 'Ordinary pytest sentinel must NEVER execute');
        assert.ok(serialEvents.some(e => e.type === 'scenario_finished' && e.status === 'passed'));

        // 2. Runtime defense-in-depth: conftest dynamically injects `config.option.reruns = 2`
        const runtimeRoot = makeTempDir('gherkin-pytest-runtime-mode-');
        const runtimeRootUri = vscode.Uri.file(runtimeRoot);
        writeFile(
            runtimeRoot,
            'tests/conftest.py',
            [
                'def pytest_configure(config):',
                '    setattr(config.option, "reruns", 2)',
                ''
            ].join('\n')
        );
        const rtFeatPath = writeFile(
            runtimeRoot,
            'features/rt.feature',
            'Feature: Runtime Mode\n  Scenario: Dynamic retry\n    Given ok\n'
        );
        const rtFeatUri = vscode.Uri.file(rtFeatPath);
        writeFile(
            runtimeRoot,
            'tests/test_rt.py',
            [
                'from types import SimpleNamespace',
                `FEATURE = SimpleNamespace(filename=r"${rtFeatPath}", name="Runtime Mode")`,
                'def test_rt_case():',
                '    assert True',
                'test_rt_case.__scenario__ = SimpleNamespace(feature=FEATURE, name="Dynamic retry", line_number=2)',
                ''
            ].join('\n')
        );

        const rtDiags: ExecutionDiagnostic[] = [];
        const rtRes = await adapter.runTarget({
            runId: 'live-runtime-mode-1',
            targetUri: rtFeatUri,
            projectRootUri: runtimeRootUri,
            targetNodeIds: ['tests/test_rt.py::test_rt_case'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {},
            onDiagnostic: d => rtDiags.push(d)
        });

        assert.ok(
            rtDiags.some(d => d.kind === 'unsupported_execution_mode'),
            'Runtime conftest-injected retry mode must emit unsupported_execution_mode diagnostic'
        );
        assert.ok(
            rtRes.classifiedFailureMessage?.includes('pytest-rerunfailures') &&
                rtRes.classifiedFailureMessage?.includes('--reruns=2'),
            `Expected classifiedFailureMessage mentioning runtime rerunfailures, got: ${rtRes.classifiedFailureMessage}`
        );
    });
});
