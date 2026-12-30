import * as assert from 'assert';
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
    PytestBddCollectionReport,
    collectPytestBddScenarios
} from '../../frameworks/pytestBddCollection';
import { resolvePytestBddRowItems } from '../../frameworks/pytestBddSelection';
import { PytestBddEditorIntelligenceService } from '../../frameworks/pytestBddEditorService';
import { GherkinTestController } from '../../testController';
import { canonicalizeResourceUri } from '../../utils/uriCanonicalizer';

import { ensureLocalPytestAvailable, probeLocalPytest } from './helpers/pytestProbe';

const REPO_ROOT = path.resolve(__dirname, '../../../');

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
        const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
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
        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytestBddOutlineResults' })) {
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
        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytestBddOutlineResults' })) {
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

    test('preserves duplicate Examples row identity across module-scoped parametrized fixtures, reordered reports, custom IDs, -k filters, and rerun', async function () {
        this.timeout(60000);
        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytestBddOutlineResults fixture-ordered duplicates' })) {
            return;
        }

        const root = makeTempDir('gherkin-pytest-outline-modfix-');
        const rootUri = vscode.Uri.file(root);
        const invocationsFile = path.join(root, 'modfix_invocations.log');

        writeFile(root, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');
        const featPath = writeFile(
            root,
            'features/colors.feature',
            [
                'Feature: Duplicate Rows With Module Fixture',
                '  Scenario Outline: Paint item',
                '    Given item <item>',
                '    Examples:',
                '      | item |',
                '      | X    |',
                '      | X    |',
                ''
            ].join('\n')
        );
        const featUri = vscode.Uri.file(featPath);

        writeFile(
            root,
            'tests/test_color_dup.py',
            [
                'from pathlib import Path',
                'from types import SimpleNamespace',
                'import pytest',
                '',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", name="Duplicate Rows With Module Fixture")`,
                `LOG = Path(r"${invocationsFile}")`,
                '',
                '@pytest.fixture(scope="module", params=["red", "blue"], autouse=True)',
                'def color(request):',
                '    return request.param',
                '',
                '@pytest.mark.parametrize("_pytest_bdd_example", [{"item": "X"}, {"item": "X"}], ids=["first-case", "second-case"])',
                'def test_dup(_pytest_bdd_example, request):',
                '    with LOG.open("a", encoding="utf-8") as fh:',
                '        fh.write(request.node.nodeid + "\\n")',
                '    assert _pytest_bdd_example["item"] == "X"',
                'test_dup.__scenario__ = SimpleNamespace(feature=FEATURE, name="Paint item", line_number=2)',
                ''
            ].join('\n')
        );

        const colRes = await collectPytestBddScenarios({
            trusted: true,
            trigger: 'explicit_command',
            projectRootPath: root,
            projectRootUri: rootUri,
            explicitInterpreter: localProbe.pythonExe,
            extensionPath: REPO_ROOT,
            isWorkspaceTrustedOverride: true
        });
        assert.strictEqual(colRes.ok, true, `Collection failed: ${colRes.message}`);
        const report = colRes.report!;
        assert.strictEqual(report.items.length, 4, 'Expected 2 duplicate rows x 2 module fixture colors');

        // Confirm pytest really grouped by module fixture scope (red-first, red-second, blue-first, blue-second)
        assert.deepStrictEqual(
            report.items.map(i => i.nodeid),
            [
                'tests/test_color_dup.py::test_dup[red-first-case]',
                'tests/test_color_dup.py::test_dup[red-second-case]',
                'tests/test_color_dup.py::test_dup[blue-first-case]',
                'tests/test_color_dup.py::test_dup[blue-second-case]'
            ]
        );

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
        (vscode.workspace as any).getWorkspaceFolder = () => ({ uri: rootUri, name: 'modfix-root', index: 0 });
        const controller = new GherkinTestController(
            { subscriptions: [], extensionPath: REPO_ROOT } as unknown as vscode.ExtensionContext,
            configService,
            `gherkin-pytest-modfix-${Date.now()}`,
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

        const getRowNodeIdsSorted = (lineNum: number): string[] => {
            const priv = controller as any;
            const fileItem =
                priv.controller.items.get(canonicalizeResourceUri(featUri.toString())) ??
                Array.from(priv.controller.items as Iterable<[string, vscode.TestItem]>)[0]?.[1];
            const rowItem = priv.findItemByLineRecursive(fileItem, lineNum) as vscode.TestItem;
            assert.ok(rowItem, `Expected TestItem at line ${lineNum}`);
            const meta = controller.getTestItemFrameworkMetadata(rowItem);
            assert.ok(meta, `Expected framework metadata at line ${lineNum}`);
            return [...meta.collectedNodeIds].sort();
        };

        const row0Before = getRowNodeIdsSorted(6);
        const row1Before = getRowNodeIdsSorted(7);
        assert.deepStrictEqual(row0Before, [
            'tests/test_color_dup.py::test_dup[blue-first-case]',
            'tests/test_color_dup.py::test_dup[red-first-case]'
        ]);
        assert.deepStrictEqual(row1Before, [
            'tests/test_color_dup.py::test_dup[blue-second-case]',
            'tests/test_color_dup.py::test_dup[red-second-case]'
        ]);

        // Reorder collected report items arbitrarily and confirm each row preserves its exact sorted ID set
        const reorderedReport: PytestBddCollectionReport = {
            ...report,
            collectionId: 'col-reordered',
            items: [report.items[3], report.items[0], report.items[2], report.items[1]]
        };
        await controller.applyPytestBddCollectionReport(rootUri, reorderedReport);
        const row0After = getRowNodeIdsSorted(6);
        const row1After = getRowNodeIdsSorted(7);
        assert.deepStrictEqual(row0After, row0Before, 'Reordering collection report must preserve Row 0 nodeid set');
        assert.deepStrictEqual(row1After, row1Before, 'Reordering collection report must preserve Row 1 nodeid set');

        // Rerun Row 0 (line 6) executes ONLY red-first-case and blue-first-case, never second-case
        if (fs.existsSync(invocationsFile)) {
            fs.unlinkSync(invocationsFile);
        }
        const rerunRow0 = await controller.rerunTarget(featUri, 6);
        assert.strictEqual(rerunRow0.executed, true);
        const loggedRow0 = fs
            .readFileSync(invocationsFile, 'utf8')
            .split(/\r?\n/)
            .map(l => l.trim())
            .filter(Boolean)
            .sort();
        assert.deepStrictEqual(loggedRow0, [
            'tests/test_color_dup.py::test_dup[blue-first-case]',
            'tests/test_color_dup.py::test_dup[red-first-case]'
        ]);

        // Filtering one fixture parameter (-k red) preserves row 0 -> red-first-case and row 1 -> red-second-case
        const redOnlyCol = await collectPytestBddScenarios({
            trusted: true,
            trigger: 'explicit_command',
            projectRootPath: root,
            projectRootUri: rootUri,
            explicitInterpreter: localProbe.pythonExe,
            extensionPath: REPO_ROOT,
            additionalArguments: ['-k', 'red'],
            isWorkspaceTrustedOverride: true
        });
        assert.strictEqual(redOnlyCol.ok, true);
        await controller.applyPytestBddCollectionReport(rootUri, redOnlyCol.report!);
        assert.deepStrictEqual(getRowNodeIdsSorted(6), ['tests/test_color_dup.py::test_dup[red-first-case]']);
        assert.deepStrictEqual(getRowNodeIdsSorted(7), ['tests/test_color_dup.py::test_dup[red-second-case]']);

        // Filtering to only second-case leaves Row 0 unrunnable (never steals Row 1) and keeps Row 1 exact
        const secondOnlyCol = await collectPytestBddScenarios({
            trusted: true,
            trigger: 'explicit_command',
            projectRootPath: root,
            projectRootUri: rootUri,
            explicitInterpreter: localProbe.pythonExe,
            extensionPath: REPO_ROOT,
            additionalArguments: ['-k', 'second-case'],
            isWorkspaceTrustedOverride: true
        });
        assert.strictEqual(secondOnlyCol.ok, true);
        await controller.applyPytestBddCollectionReport(rootUri, secondOnlyCol.report!);
        assert.deepStrictEqual(getRowNodeIdsSorted(6), []);
        assert.deepStrictEqual(getRowNodeIdsSorted(7), [
            'tests/test_color_dup.py::test_dup[blue-second-case]',
            'tests/test_color_dup.py::test_dup[red-second-case]'
        ]);

        // Without a verifiable exampleIndex (even when nodeid suffixes look like X0/X1), duplicate rows
        // multiplied by parametrized fixtures MUST return ambiguous with recollection guidance instead of guessing.
        const noIndexItems: PytestBddCollectedItem[] = [
            makeCollectedOutlineItem({
                nodeid: 'tests/test_color_dup.py::test_dup[red-X0]',
                callspecId: 'red-X0',
                exampleParams: { item: 'X' },
                nonExampleParamNames: ['color']
            }),
            makeCollectedOutlineItem({
                nodeid: 'tests/test_color_dup.py::test_dup[red-X1]',
                callspecId: 'red-X1',
                exampleParams: { item: 'X' },
                nonExampleParamNames: ['color']
            }),
            makeCollectedOutlineItem({
                nodeid: 'tests/test_color_dup.py::test_dup[blue-X0]',
                callspecId: 'blue-X0',
                exampleParams: { item: 'X' },
                nonExampleParamNames: ['color']
            }),
            makeCollectedOutlineItem({
                nodeid: 'tests/test_color_dup.py::test_dup[blue-X1]',
                callspecId: 'blue-X1',
                exampleParams: { item: 'X' },
                nonExampleParamNames: ['color']
            })
        ];
        const ambigNoIndex = resolvePytestBddRowItems(noIndexItems, {
            columns: ['item'],
            values: ['X'],
            rowIndexInOutline: 0,
            totalOutlineRows: 2,
            duplicateOccurrenceIndex: 0,
            totalDuplicateOccurrences: 2
        });
        assert.strictEqual(ambigNoIndex.status, 'ambiguous');
        assert.deepStrictEqual(ambigNoIndex.items, []);
        assert.ok(
            ambigNoIndex.reason?.toLowerCase().includes('refresh') ||
                ambigNoIndex.reason?.toLowerCase().includes('recollect'),
            `Expected recollection guidance in ambiguous reason, got: ${ambigNoIndex.reason}`
        );

        // Verify metafunc.parametrize path (used by pytest_generate_tests hooks) also emits verifiable exampleIndex
        const metaRoot = makeTempDir('gherkin-pytest-outline-meta-');
        writeFile(metaRoot, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=9.0.1"]\n');
        const metaFeatPath = writeFile(
            metaRoot,
            'features/meta.feature',
            'Feature: Meta\n  Scenario Outline: Dynamic\n    Given item <item>\n    Examples:\n      | item |\n      | X |\n      | X |\n'
        );
        writeFile(
            metaRoot,
            'tests/conftest.py',
            [
                'import pytest',
                '@pytest.fixture(scope="module", params=["red", "blue"], autouse=True)',
                'def color(request):',
                '    return request.param',
                'def pytest_generate_tests(metafunc):',
                '    if metafunc.function.__name__ == "test_meta_dup":',
                '        metafunc.parametrize("_pytest_bdd_example", [{"item": "X"}, {"item": "X"}], ids=["m-first", "m-second"])',
                ''
            ].join('\n')
        );
        writeFile(
            metaRoot,
            'tests/test_meta_dup.py',
            [
                'from types import SimpleNamespace',
                `FEATURE = SimpleNamespace(filename=r"${metaFeatPath}", name="Meta")`,
                'def test_meta_dup(_pytest_bdd_example):',
                '    assert _pytest_bdd_example["item"] == "X"',
                'test_meta_dup.__scenario__ = SimpleNamespace(feature=FEATURE, name="Dynamic", line_number=2)',
                ''
            ].join('\n')
        );
        const metaCol = await collectPytestBddScenarios({
            trusted: true,
            trigger: 'explicit_command',
            projectRootPath: metaRoot,
            projectRootUri: vscode.Uri.file(metaRoot),
            explicitInterpreter: localProbe.pythonExe,
            extensionPath: REPO_ROOT,
            isWorkspaceTrustedOverride: true
        });
        assert.strictEqual(metaCol.ok, true, `Meta collection failed: ${metaCol.message}`);
        const metaRow0 = resolvePytestBddRowItems(metaCol.report!.items, {
            columns: ['item'],
            values: ['X'],
            rowIndexInOutline: 0,
            totalOutlineRows: 2,
            duplicateOccurrenceIndex: 0,
            totalDuplicateOccurrences: 2
        });
        const metaRow1 = resolvePytestBddRowItems(metaCol.report!.items, {
            columns: ['item'],
            values: ['X'],
            rowIndexInOutline: 1,
            totalOutlineRows: 2,
            duplicateOccurrenceIndex: 1,
            totalDuplicateOccurrences: 2
        });
        assert.strictEqual(metaRow0.status, 'resolved');
        assert.strictEqual(metaRow1.status, 'resolved');
        assert.deepStrictEqual(
            metaRow0.items.map(i => i.nodeid).sort(),
            ['tests/test_meta_dup.py::test_meta_dup[blue-m-first]', 'tests/test_meta_dup.py::test_meta_dup[red-m-first]']
        );
        assert.deepStrictEqual(
            metaRow1.items.map(i => i.nodeid).sort(),
            ['tests/test_meta_dup.py::test_meta_dup[blue-m-second]', 'tests/test_meta_dup.py::test_meta_dup[red-m-second]']
        );
    });
});
