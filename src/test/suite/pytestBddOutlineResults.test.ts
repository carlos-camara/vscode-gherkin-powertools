import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import { ExecutionAdapterRegistry } from '../../executionInspector/adapter';
import { createBehaveExecutionAdapter } from '../../executionInspector/behaveAdapter';
import {
    buildScenarioOutlineResults,
    computeExecutionCounts
} from '../../executionInspector/models';
import { createPytestBddExecutionAdapter } from '../../executionInspector/pytestBddAdapter';
import { ExecutionResultStore } from '../../executionInspector/store';
import { getExecutionInspectorScript } from '../../executionInspector/webview/htmlTemplate';
import { buildInspectorSnapshot, resolveSelectionForRun } from '../../executionInspector/webview/viewModels';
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

function makeCollectedOutlineItem(
    overrides: Partial<PytestBddCollectedItem> & { nodeid: string }
): PytestBddCollectedItem {
    return {
        nodeid: overrides.nodeid,
        modulePath: overrides.modulePath ?? '/proj/tests/test_outline.py',
        moduleCanonicalUri: overrides.moduleCanonicalUri ?? 'file:///proj/tests/test_outline.py',
        moduleRelPath: overrides.moduleRelPath ?? 'tests/test_outline.py',
        functionName: overrides.functionName ?? 'test_outline',
        functionLine: overrides.functionLine ?? 10,
        featurePath: overrides.featurePath ?? '/proj/features/outline.feature',
        featureCanonicalUri: overrides.featureCanonicalUri ?? 'file:///proj/features/outline.feature',
        featureRelPath: overrides.featureRelPath ?? 'features/outline.feature',
        featureName: overrides.featureName ?? 'Outline Suite',
        scenarioName: overrides.scenarioName ?? 'Process items',
        scenarioLine: overrides.scenarioLine ?? 2,
        isOutline: true,
        tags: overrides.tags ?? [],
        markers: overrides.markers ?? [],
        callspecId: overrides.callspecId,
        exampleParams: overrides.exampleParams,
        nonExampleParamNames: overrides.nonExampleParamNames ?? [],
        dynamicMetadataUnresolved: false,
        unresolvedReasons: []
    };
}

suite('pytest-bdd Scenario Outline Results Integration', () => {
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
        const diag = vscode.languages.createDiagnosticCollection('pytest-bdd-outline-results-test');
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
                // Ignore transient Windows lock on cleanup
            }
        }
    });

    test('real pytest multi-block Scenario Outline preserves blocks, duplicate rows, empty cells, redaction, custom IDs, exact navigation, and partial selection without double counting', async function () {
        this.timeout(30000);
        if (!localProbe.pythonExe || !localProbe.hasPytest) {
            return;
        }

        const root = makeTempDir('gherkin-pytest-outline-blocks-');
        const rootUri = vscode.Uri.file(root);
        const rootCanon = canonicalizeResourceUri(rootUri.toString());

        writeFile(root, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');
        const featPath = writeFile(
            root,
            'features/outline.feature',
            [
                'Feature: Outline Results',
                '  Scenario Outline: Process items',
                '    Given item <label> with amount <amount>',
                '    Examples: Standard',
                '      | label | amount |',
                '      | alpha | 10     |',
                '      | alpha | 10     |',
                '    Examples: Edge Cases',
                '      | label                      | amount |',
                '      |                            | 0      |',
                '      | Bearer supersecret12345678 | 99     |'
            ].join('\n')
        );
        const featUri = vscode.Uri.file(featPath);
        const featCanon = canonicalizeResourceUri(featUri.toString());

        const pyPath = writeFile(
            root,
            'tests/test_outline.py',
            [
                'from types import SimpleNamespace',
                'import pytest',
                '',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", name="Outline Results")`,
                '',
                '@pytest.mark.parametrize("_pytest_bdd_example", [',
                '    {"label": "alpha", "amount": "10"},',
                '    {"label": "alpha", "amount": "10"},',
                '    {"label": "", "amount": "0"},',
                '    {"label": "Bearer supersecret12345678", "amount": "99"},',
                '], ids=["std-alpha-1", "std-alpha-2", "edge-empty", "edge-secret"])',
                'def test_process_items(_pytest_bdd_example):',
                '    if _pytest_bdd_example["amount"] == "99":',
                '        assert False, "amount 99 rejected"',
                '    assert True',
                'test_process_items.__scenario__ = SimpleNamespace(feature=FEATURE, name="Process items", line_number=2)',
                ''
            ].join('\n')
        );
        const pyCanon = canonicalizeResourceUri(vscode.Uri.file(pyPath).toString());

        const report: PytestBddCollectionReport = {
            collectionId: 'col-outline-blocks',
            projectRootCanonicalUri: rootCanon,
            rootPath: root,
            exitCode: 0,
            items: [
                makeCollectedOutlineItem({
                    nodeid: 'tests/test_outline.py::test_process_items[std-alpha-1]',
                    modulePath: pyPath,
                    moduleCanonicalUri: pyCanon,
                    moduleRelPath: 'tests/test_outline.py',
                    functionName: 'test_process_items',
                    featurePath: featPath,
                    featureCanonicalUri: featCanon,
                    featureName: 'Outline Results',
                    scenarioName: 'Process items',
                    scenarioLine: 2,
                    callspecId: 'std-alpha-1',
                    exampleParams: { label: 'alpha', amount: '10' }
                }),
                makeCollectedOutlineItem({
                    nodeid: 'tests/test_outline.py::test_process_items[std-alpha-2]',
                    modulePath: pyPath,
                    moduleCanonicalUri: pyCanon,
                    moduleRelPath: 'tests/test_outline.py',
                    functionName: 'test_process_items',
                    featurePath: featPath,
                    featureCanonicalUri: featCanon,
                    featureName: 'Outline Results',
                    scenarioName: 'Process items',
                    scenarioLine: 2,
                    callspecId: 'std-alpha-2',
                    exampleParams: { label: 'alpha', amount: '10' }
                }),
                makeCollectedOutlineItem({
                    nodeid: 'tests/test_outline.py::test_process_items[edge-empty]',
                    modulePath: pyPath,
                    moduleCanonicalUri: pyCanon,
                    moduleRelPath: 'tests/test_outline.py',
                    functionName: 'test_process_items',
                    featurePath: featPath,
                    featureCanonicalUri: featCanon,
                    featureName: 'Outline Results',
                    scenarioName: 'Process items',
                    scenarioLine: 2,
                    callspecId: 'edge-empty',
                    exampleParams: { label: '', amount: '0' }
                }),
                makeCollectedOutlineItem({
                    nodeid: 'tests/test_outline.py::test_process_items[edge-secret]',
                    modulePath: pyPath,
                    moduleCanonicalUri: pyCanon,
                    moduleRelPath: 'tests/test_outline.py',
                    functionName: 'test_process_items',
                    featurePath: featPath,
                    featureCanonicalUri: featCanon,
                    featureName: 'Outline Results',
                    scenarioName: 'Process items',
                    scenarioLine: 2,
                    callspecId: 'edge-secret',
                    exampleParams: { label: 'Bearer supersecret12345678', amount: '99' }
                })
            ],
            identityMap: new CollectionIdentityMap('col-outline-blocks', rootCanon, 'pytest-bdd'),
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

        const configService = createConfigService();
        const store = new ExecutionResultStore();
        disposables.push(store);
        const editorService = new PytestBddEditorIntelligenceService(configService);
        disposables.push(editorService);

        const adapterRegistry = new ExecutionAdapterRegistry(createBehaveExecutionAdapter(), [
            createPytestBddExecutionAdapter({
                extensionPath: REPO_ROOT,
                explicitInterpreter: localProbe.pythonExe,
                isWorkspaceTrustedOverride: true
            })
        ]);

        const origGetWsFolder = vscode.workspace.getWorkspaceFolder;
        (vscode.workspace as any).getWorkspaceFolder = () => ({ uri: rootUri, name: 'outline-root', index: 0 });
        const controller = new GherkinTestController(
            { subscriptions: [], extensionPath: REPO_ROOT } as unknown as vscode.ExtensionContext,
            configService,
            `gherkin-pytest-outline-${Date.now()}`,
            store,
            adapterRegistry,
            editorService
        );
        disposables.push({
            dispose: () => {
                controller.dispose();
                (vscode.workspace as any).getWorkspaceFolder = origGetWsFolder;
            }
        });

        await controller.indexFeatureFile(featUri);
        await controller.applyPytestBddCollectionReport(rootUri, report);

        // 1. Run entire Scenario Outline (line 2): 2 blocks, 4 rows, exact counts, zero double counting
        const fullRunRes = await controller.rerunTarget(featUri, 2);
        assert.strictEqual(fullRunRes.executed, true);

        const fullRun = store.getLatestRun()!;
        assert.ok(fullRun);
        const fullCounts = computeExecutionCounts(fullRun);
        assert.strictEqual(fullCounts.total, 4, 'Exact row count with zero double counting');
        assert.strictEqual(fullCounts.passed, 3);
        assert.strictEqual(fullCounts.failed, 1);

        const snap = buildInspectorSnapshot(store);
        assert.ok(snap.selectedRun);
        const row6 = fullRun.scenarios.find(s => s.line === 6)!;
        assert.ok(row6);
        const view = buildScenarioOutlineResults(fullRun, row6, { isWorkspaceTrusted: true })!;
        assert.ok(view);
        assert.strictEqual(view.blocks.length, 2);
        assert.strictEqual(view.totalRows, 4);
        assert.strictEqual(view.distinctSourceRowCount, 4);
        assert.strictEqual(view.blocks[0].groupName, 'Standard');
        assert.strictEqual(view.blocks[0].groupLine, 4);
        assert.deepStrictEqual(view.blocks[0].columns, ['label', 'amount']);
        assert.strictEqual(view.blocks[0].rows.length, 2);
        assert.deepStrictEqual(
            view.blocks[0].rows.map(r => r.line),
            [6, 7],
            'Duplicate rows preserve distinct source lines'
        );
        assert.deepStrictEqual(
            view.blocks[0].rows.map(r => r.customParameterId),
            ['std-alpha-1', 'std-alpha-2']
        );

        assert.strictEqual(view.blocks[1].groupName, 'Edge Cases');
        assert.strictEqual(view.blocks[1].groupLine, 8);
        assert.strictEqual(view.blocks[1].rows.length, 2);
        // Empty cell preserved distinctly as "" (not "Unknown")
        assert.deepStrictEqual(view.blocks[1].rows[0].values, ['', '0']);
        assert.strictEqual(view.blocks[1].rows[0].hasMissingMetadata, false);
        assert.strictEqual(view.blocks[1].rows[0].customParameterId, 'edge-empty');
        // Secret-bearing cell value MUST be redacted!
        assert.ok(!view.blocks[1].rows[1].values[0].includes('supersecret12345678'), 'Secret in Examples cell must be redacted');
        assert.ok(view.blocks[1].rows[1].values[0].includes('<redacted>'));
        assert.strictEqual(view.blocks[1].rows[1].status, 'failed');

        // Exact row drill-down selection resolves cleanly
        store.selectRun(fullRun.id);
        store.selectScenario(view.blocks[1].rows[1].scenarioId);
        const sel = resolveSelectionForRun(store.getSelection(), fullRun);
        assert.strictEqual(sel.scenarioId, view.blocks[1].rows[1].scenarioId);

        // 2. Partial run of single duplicate row #2 (line 7): exact single row, no double counting
        const partialRes = await controller.rerunTarget(featUri, 7);
        assert.strictEqual(partialRes.executed, true);
        const partialRun = store.getLatestRun()!;
        assert.strictEqual(computeExecutionCounts(partialRun).total, 1);
        const partialView = buildScenarioOutlineResults(partialRun, partialRun.scenarios[0], { isWorkspaceTrusted: true })!;
        assert.strictEqual(partialView.isPartialSelection, true);
        assert.strictEqual(partialView.totalRows, 1);
        assert.strictEqual(partialView.blocks[0].rows[0].line, 7);
        assert.strictEqual(partialView.blocks[0].rows[0].customParameterId, 'std-alpha-2');

        // Verify webview script compiles and includes empty-cell & custom-ID rendering
        const script = getExecutionInspectorScript(snap);
        assert.doesNotThrow(() => new Function(script));
        assert.ok(script.includes('(empty)'));
        assert.ok(script.includes('customParameterId'));
    });

    test('multiple invocations per Examples row (parametrized fixture pass + fail and multiple bindings) never aggregate variants into a false pass or double count', async function () {
        this.timeout(30000);
        if (!localProbe.pythonExe || !localProbe.hasPytest) {
            return;
        }

        const root = makeTempDir('gherkin-pytest-outline-multi-');
        const rootUri = vscode.Uri.file(root);
        const rootCanon = canonicalizeResourceUri(rootUri.toString());

        writeFile(root, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');
        const featPath = writeFile(
            root,
            'features/multi.feature',
            [
                'Feature: Multi Invocation Outline',
                '  Scenario Outline: Deploy service',
                '    Given target <service>',
                '    Examples:',
                '      | service |',
                '      | api     |'
            ].join('\n')
        );
        const featUri = vscode.Uri.file(featPath);
        const featCanon = canonicalizeResourceUri(featUri.toString());

        const pyAPath = writeFile(
            root,
            'tests/test_binding_a.py',
            [
                'from types import SimpleNamespace',
                'import pytest',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", name="Multi Invocation Outline")`,
                '@pytest.mark.parametrize("_pytest_bdd_example", [{"service": "api"}], ids=["api-pass-binding"])',
                'def test_deploy_a(_pytest_bdd_example):',
                '    assert _pytest_bdd_example["service"] == "api"',
                'test_deploy_a.__scenario__ = SimpleNamespace(feature=FEATURE, name="Deploy service", line_number=2)',
                ''
            ].join('\n')
        );
        const pyBPath = writeFile(
            root,
            'tests/test_binding_b.py',
            [
                'from types import SimpleNamespace',
                'import pytest',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", name="Multi Invocation Outline")`,
                '@pytest.mark.parametrize("_pytest_bdd_example", [{"service": "api"}], ids=["api-fail-binding"])',
                'def test_deploy_b(_pytest_bdd_example):',
                '    assert False, "second binding failed in prod"',
                'test_deploy_b.__scenario__ = SimpleNamespace(feature=FEATURE, name="Deploy service", line_number=2)',
                ''
            ].join('\n')
        );

        const report: PytestBddCollectionReport = {
            collectionId: 'col-outline-multi',
            projectRootCanonicalUri: rootCanon,
            rootPath: root,
            exitCode: 0,
            items: [
                makeCollectedOutlineItem({
                    nodeid: 'tests/test_binding_a.py::test_deploy_a[api-pass-binding]',
                    modulePath: pyAPath,
                    moduleCanonicalUri: canonicalizeResourceUri(vscode.Uri.file(pyAPath).toString()),
                    moduleRelPath: 'tests/test_binding_a.py',
                    functionName: 'test_deploy_a',
                    featurePath: featPath,
                    featureCanonicalUri: featCanon,
                    featureName: 'Multi Invocation Outline',
                    scenarioName: 'Deploy service',
                    scenarioLine: 2,
                    callspecId: 'api-pass-binding',
                    exampleParams: { service: 'api' }
                }),
                makeCollectedOutlineItem({
                    nodeid: 'tests/test_binding_b.py::test_deploy_b[api-fail-binding]',
                    modulePath: pyBPath,
                    moduleCanonicalUri: canonicalizeResourceUri(vscode.Uri.file(pyBPath).toString()),
                    moduleRelPath: 'tests/test_binding_b.py',
                    functionName: 'test_deploy_b',
                    featurePath: featPath,
                    featureCanonicalUri: featCanon,
                    featureName: 'Multi Invocation Outline',
                    scenarioName: 'Deploy service',
                    scenarioLine: 2,
                    callspecId: 'api-fail-binding',
                    exampleParams: { service: 'api' }
                })
            ],
            identityMap: new CollectionIdentityMap('col-outline-multi', rootCanon, 'pytest-bdd'),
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

        const configService = createConfigService();
        const store = new ExecutionResultStore();
        disposables.push(store);
        const editorService = new PytestBddEditorIntelligenceService(configService);
        disposables.push(editorService);

        const adapterRegistry = new ExecutionAdapterRegistry(createBehaveExecutionAdapter(), [
            createPytestBddExecutionAdapter({
                extensionPath: REPO_ROOT,
                explicitInterpreter: localProbe.pythonExe,
                isWorkspaceTrustedOverride: true
            })
        ]);

        const origGetWsFolder = vscode.workspace.getWorkspaceFolder;
        (vscode.workspace as any).getWorkspaceFolder = () => ({ uri: rootUri, name: 'multi-root', index: 0 });
        const controller = new GherkinTestController(
            { subscriptions: [], extensionPath: REPO_ROOT } as unknown as vscode.ExtensionContext,
            configService,
            `gherkin-pytest-multi-${Date.now()}`,
            store,
            adapterRegistry,
            editorService
        );
        disposables.push({
            dispose: () => {
                controller.dispose();
                (vscode.workspace as any).getWorkspaceFolder = origGetWsFolder;
            }
        });

        await controller.indexFeatureFile(featUri);
        await controller.applyPytestBddCollectionReport(rootUri, report);

        // Capture native Testing outcomes to verify pass+fail variants NEVER aggregate to native 'passed'
        const priv = controller as any;
        const nativeOutcomes: Array<{ id: string; outcome: string }> = [];
        const origCreate = priv.controller.createTestRun;
        priv.controller.createTestRun = (req: vscode.TestRunRequest) => {
            const tr = origCreate.call(priv.controller, req);
            const origPassed = tr.passed.bind(tr);
            const origFailed = tr.failed.bind(tr);
            tr.passed = (it: vscode.TestItem, dur?: number) => {
                nativeOutcomes.push({ id: it.id, outcome: 'passed' });
                origPassed(it, dur);
            };
            tr.failed = (it: vscode.TestItem, msg: vscode.TestMessage | readonly vscode.TestMessage[], dur?: number) => {
                nativeOutcomes.push({ id: it.id, outcome: 'failed' });
                origFailed(it, msg, dur);
            };
            return tr;
        };

        const res = await controller.rerunTarget(featUri, 6);
        assert.strictEqual(res.executed, true);

        // Native Testing MUST mark the row FAILED (never passed!) when binding A passed and binding B failed
        assert.strictEqual(
            nativeOutcomes.some(o => o.outcome === 'passed'),
            false,
            'Passing first binding must NEVER prematurely mark multi-invocation row passed'
        );
        assert.strictEqual(
            nativeOutcomes.some(o => o.outcome === 'failed'),
            true,
            'Failing second binding must mark native row failed'
        );

        const run = store.getLatestRun()!;
        assert.ok(run);
        assert.strictEqual(run.status, 'failed');
        const counts = computeExecutionCounts(run);
        assert.strictEqual(counts.total, 2, 'Exact 2 invocation results with zero phantom double-counting');
        assert.strictEqual(counts.passed, 1);
        assert.strictEqual(counts.failed, 1);

        const outlineView = buildScenarioOutlineResults(run, run.scenarios[0], { isWorkspaceTrusted: true })!;
        assert.ok(outlineView);
        assert.strictEqual(outlineView.totalRows, 2);
        assert.strictEqual(outlineView.distinctSourceRowCount, 1);
        assert.strictEqual(outlineView.hasMultipleInvocationsPerRow, true);
        assert.strictEqual(outlineView.hasMultipleBindings, true);

        const rows = outlineView.blocks[0].rows;
        assert.strictEqual(rows.length, 2);
        assert.notStrictEqual(rows[0].scenarioId, rows[1].scenarioId, 'Each invocation must have a distinct drill-down scenarioId');
        assert.deepStrictEqual(
            rows.map(r => r.customParameterId).sort(),
            ['api-fail-binding', 'api-pass-binding']
        );
        assert.deepStrictEqual(
            rows.map(r => r.bindingName).sort(),
            ['test_binding_a.py::test_deploy_a', 'test_binding_b.py::test_deploy_b']
        );
        assert.deepStrictEqual(
            rows.map(r => r.status).sort(),
            ['failed', 'passed']
        );
    });
});
