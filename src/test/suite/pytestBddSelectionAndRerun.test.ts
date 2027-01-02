import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import {
    ExecutionAdapterRegistry,
    ExecutionDiagnostic
} from '../../executionInspector/adapter';
import { createBehaveExecutionAdapter } from '../../executionInspector/behaveAdapter';
import {
    buildPytestExecutionArgv,
    createPytestBddExecutionAdapter
} from '../../executionInspector/pytestBddAdapter';
import { ExecutionResultStore } from '../../executionInspector/store';
import { CollectionIdentityMap } from '../../frameworks/identities';
import {
    PytestBddCollectedItem,
    PytestBddCollectionOptions,
    PytestBddCollectionReport,
    PytestBddCollectionResult
} from '../../frameworks/pytestBddCollection';
import { PytestBddEditorIntelligenceService } from '../../frameworks/pytestBddEditorService';
import {
    PytestBddIndexingMetrics,
    buildOutlineRowValueKey,
    exampleParamsMatchOutlineRow,
    inspectPytestUserFilters,
    resolvePytestBddRowItems,
    resolvePytestBddSelectionPlan
} from '../../frameworks/pytestBddSelection';
import { buildPytestBddBindingGraph } from '../../frameworks/pytestBddBindings';
import {
    classifyPytestBddScenarioOrExampleForTree,
    createPytestBddCollectionReportIndex
} from '../../frameworks/testExplorerMetadata';
import { GherkinTestController } from '../../testController';
import { canonicalizeResourceUri } from '../../utils/uriCanonicalizer';

import { ensureLocalPytestAvailable, probeLocalPytest } from './helpers/pytestProbe';

const REPO_ROOT = path.resolve(__dirname, '../../../');

function makeCollectedItem(overrides: Partial<PytestBddCollectedItem> & { nodeid: string }): PytestBddCollectedItem {
    return {
        nodeid: overrides.nodeid,
        modulePath: overrides.modulePath ?? '/proj/tests/test_outline.py',
        moduleCanonicalUri: overrides.moduleCanonicalUri ?? 'file:///proj/tests/test_outline.py',
        moduleRelPath: overrides.moduleRelPath ?? 'tests/test_outline.py',
        functionName: overrides.functionName ?? 'test_outline',
        functionLine: overrides.functionLine ?? 10,
        featurePath: overrides.featurePath ?? '/proj/features/calc.feature',
        featureCanonicalUri: overrides.featureCanonicalUri ?? 'file:///proj/features/calc.feature',
        featureRelPath: overrides.featureRelPath ?? 'features/calc.feature',
        featureName: overrides.featureName ?? 'Calc',
        scenarioName: overrides.scenarioName ?? 'Add values',
        scenarioLine: overrides.scenarioLine ?? 2,
        isOutline: overrides.isOutline ?? true,
        tags: overrides.tags ?? [],
        markers: overrides.markers ?? [],
        callspecId: overrides.callspecId,
        exampleIndex: overrides.exampleIndex,
        exampleParams: overrides.exampleParams,
        nonExampleParamNames: overrides.nonExampleParamNames ?? [],
        dynamicMetadataUnresolved: overrides.dynamicMetadataUnresolved ?? false,
        unresolvedReasons: overrides.unresolvedReasons ?? []
    };
}

suite('pytest-bdd Exact Selection, Filter Conflicts & Rerun', () => {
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
        const diag = vscode.languages.createDiagnosticCollection('pytest-bdd-selection-test');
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
                // Ignore transient Windows lock on temp cleanup
            }
        }
    });

    test('maps duplicate Examples rows, duplicate bindings, custom parameter IDs, and parametrized fixtures while refusing ambiguous multiplicity', () => {
        // 1. Duplicate Examples rows (alpha/1 twice + beta/2 once) with parametrized fixture env=[dev, prod]
        const fixtureMultiplied: PytestBddCollectedItem[] = [
            makeCollectedItem({
                nodeid: 'tests/test_outline.py::test_outline[alpha-1-dev-r1]',
                callspecId: 'alpha-1-dev-r1',
                exampleIndex: 0,
                exampleParams: { name: 'alpha', val: '1' },
                nonExampleParamNames: ['env']
            }),
            makeCollectedItem({
                nodeid: 'tests/test_outline.py::test_outline[alpha-1-prod-r1]',
                callspecId: 'alpha-1-prod-r1',
                exampleIndex: 0,
                exampleParams: { name: 'alpha', val: '1' },
                nonExampleParamNames: ['env']
            }),
            makeCollectedItem({
                nodeid: 'tests/test_outline.py::test_outline[beta-2-dev]',
                callspecId: 'beta-2-dev',
                exampleIndex: 1,
                exampleParams: { name: 'beta', val: '2' },
                nonExampleParamNames: ['env']
            }),
            makeCollectedItem({
                nodeid: 'tests/test_outline.py::test_outline[beta-2-prod]',
                callspecId: 'beta-2-prod',
                exampleIndex: 1,
                exampleParams: { name: 'beta', val: '2' },
                nonExampleParamNames: ['env']
            }),
            makeCollectedItem({
                nodeid: 'tests/test_outline.py::test_outline[alpha-1-dev-r2]',
                callspecId: 'alpha-1-dev-r2',
                exampleIndex: 2,
                exampleParams: { name: 'alpha', val: '1' },
                nonExampleParamNames: ['env']
            }),
            makeCollectedItem({
                nodeid: 'tests/test_outline.py::test_outline[alpha-1-prod-r2]',
                callspecId: 'alpha-1-prod-r2',
                exampleIndex: 2,
                exampleParams: { name: 'alpha', val: '1' },
                nonExampleParamNames: ['env']
            })
        ];

        const dupRow1 = resolvePytestBddRowItems(fixtureMultiplied, {
            columns: ['name', 'val'],
            values: ['alpha', '1'],
            rowIndexInOutline: 0,
            totalOutlineRows: 3,
            duplicateOccurrenceIndex: 0,
            totalDuplicateOccurrences: 2
        });
        assert.strictEqual(dupRow1.status, 'resolved');
        assert.strictEqual(dupRow1.fixtureMultiplicationFactor, 2);
        assert.strictEqual(dupRow1.multipliedByFixtures, true);
        assert.deepStrictEqual(
            dupRow1.items.map(i => i.nodeid),
            [
                'tests/test_outline.py::test_outline[alpha-1-dev-r1]',
                'tests/test_outline.py::test_outline[alpha-1-prod-r1]'
            ]
        );

        const dupRow2 = resolvePytestBddRowItems(fixtureMultiplied, {
            columns: ['name', 'val'],
            values: ['alpha', '1'],
            rowIndexInOutline: 2,
            totalOutlineRows: 3,
            duplicateOccurrenceIndex: 1,
            totalDuplicateOccurrences: 2
        });
        assert.strictEqual(dupRow2.status, 'resolved');
        assert.deepStrictEqual(
            dupRow2.items.map(i => i.nodeid),
            [
                'tests/test_outline.py::test_outline[alpha-1-dev-r2]',
                'tests/test_outline.py::test_outline[alpha-1-prod-r2]'
            ]
        );

        // 2. Duplicate Python bindings binding the exact same Scenario Outline
        const duplicateBindings: PytestBddCollectedItem[] = [
            makeCollectedItem({
                nodeid: 'tests/test_a.py::test_bound_a[custom-alpha-2]',
                moduleCanonicalUri: 'file:///proj/tests/test_a.py',
                functionName: 'test_bound_a',
                callspecId: 'custom-alpha-2',
                exampleParams: { name: 'alpha', val: '1' }
            }),
            makeCollectedItem({
                nodeid: 'tests/test_a.py::test_bound_a[custom-alpha-2-dup]',
                moduleCanonicalUri: 'file:///proj/tests/test_a.py',
                functionName: 'test_bound_a',
                callspecId: 'custom-alpha-2-dup',
                exampleParams: { name: 'alpha', val: '1' }
            }),
            makeCollectedItem({
                nodeid: 'tests/test_b.py::test_bound_b[custom-alpha-2]',
                moduleCanonicalUri: 'file:///proj/tests/test_b.py',
                functionName: 'test_bound_b',
                callspecId: 'custom-alpha-2',
                exampleParams: { name: 'alpha', val: '1' }
            }),
            makeCollectedItem({
                nodeid: 'tests/test_b.py::test_bound_b[custom-alpha-2-dup]',
                moduleCanonicalUri: 'file:///proj/tests/test_b.py',
                functionName: 'test_bound_b',
                callspecId: 'custom-alpha-2-dup',
                exampleParams: { name: 'alpha', val: '1' }
            })
        ];
        const acrossBindings = resolvePytestBddRowItems(duplicateBindings, {
            columns: ['name', 'val'],
            values: ['alpha', '1'],
            rowIndexInOutline: 1,
            totalOutlineRows: 2,
            duplicateOccurrenceIndex: 1,
            totalDuplicateOccurrences: 2
        });
        assert.strictEqual(acrossBindings.status, 'resolved');
        assert.strictEqual(acrossBindings.bindingCount, 2);
        assert.deepStrictEqual(
            acrossBindings.items.map(i => i.nodeid),
            [
                'tests/test_a.py::test_bound_a[custom-alpha-2-dup]',
                'tests/test_b.py::test_bound_b[custom-alpha-2-dup]'
            ]
        );

        // 3. Ambiguous duplicate multiplicity (3 collected items for 2 duplicate rows) MUST be refused, never guessed
        const ambiguousItems = fixtureMultiplied.slice(0, 3).map((_item, idx) =>
            makeCollectedItem({
                nodeid: `tests/test_outline.py::test_outline[ambig-${idx}]`,
                exampleParams: { name: 'alpha', val: '1' }
            })
        );
        const ambigRes = resolvePytestBddRowItems(ambiguousItems, {
            columns: ['name', 'val'],
            values: ['alpha', '1'],
            rowIndexInOutline: 1,
            totalOutlineRows: 2,
            duplicateOccurrenceIndex: 1,
            totalDuplicateOccurrences: 2
        });
        assert.strictEqual(ambigRes.status, 'ambiguous');
        assert.strictEqual(ambigRes.items.length, 0);
        assert.ok(ambigRes.reason?.includes('Cannot unambiguously map duplicate Examples row'));

        // Tree classifier also marks ambiguous row non-runnable
        const ambigTree = classifyPytestBddScenarioOrExampleForTree({
            kind: 'example',
            featureCanonicalUri: 'file:///proj/features/calc.feature',
            projectRootCanonicalUri: 'file:///proj',
            scenarioName: 'Add values',
            scenarioLine: 2,
            scenarioOrdinal: 0,
            bindingGraph: buildPytestBddBindingGraph({
                projectRootUri: 'file:///proj',
                features: [],
                modules: []
            }),
            collectionReport: {
                collectionId: 'col-ambig',
                projectRootCanonicalUri: 'file:///proj',
                rootPath: '/proj',
                exitCode: 0,
                items: ambiguousItems,
                identityMap: new CollectionIdentityMap('col-ambig', 'file:///proj', 'pytest-bdd'),
                ordinaryPytestItemCount: 0,
                deselectedBddCount: 0,
                deselectedOrdinaryCount: 0,
                deselectedBddNodeIds: [],
                collectionErrors: [],
                unresolvedItemCount: 0,
                warnings: [],
                inventory: {
                    frameworkId: 'pytest-bdd',
                    cases: [],
                    warnings: []
                },
                stdout: '',
                stderr: ''
            },
            exampleRow: {
                columns: ['name', 'val'],
                values: ['alpha', '1'],
                rowIndexInOutline: 1,
                totalOutlineRows: 2,
                duplicateOccurrenceIndex: 1,
                totalDuplicateOccurrences: 2
            }
        });
        assert.strictEqual(ambigTree.metadata.runnable, false);
        assert.strictEqual(ambigTree.metadata.collectedNodeIds.length, 0);
        assert.ok(ambigTree.description.includes('ambiguous'));

        assert.strictEqual(
            buildOutlineRowValueKey(['a', 'b'], ['1', '2']),
            buildOutlineRowValueKey(['a', 'b'], ['1', '2'])
        );
    });

    test('enforces include/exclude, stale/unbound blocking, user -k/-m filter inspection, and rejects positional broadening in argv', () => {
        // 1. Include minus exclude preserves only non-excluded nodeids
        const plan = resolvePytestBddSelectionPlan({
            includedTargets: [
                {
                    id: 'feat#scenario:2',
                    label: 'Row 1',
                    frameworkId: 'pytest-bdd',
                    projectRootCanonicalUri: 'file:///proj',
                    state: 'collected',
                    runnable: true,
                    collectedNodeIds: ['tests/t.py::test_a[r1]', 'tests/t.py::test_a[r2]']
                }
            ],
            excludedTargets: [
                {
                    id: 'feat#scenario:6',
                    label: 'Row 2',
                    frameworkId: 'pytest-bdd',
                    projectRootCanonicalUri: 'file:///proj',
                    state: 'collected',
                    runnable: true,
                    collectedNodeIds: ['tests/t.py::test_a[r2]']
                }
            ]
        });
        assert.strictEqual(plan.ok, true);
        if (plan.ok) {
            assert.deepStrictEqual(plan.nodeIds, ['tests/t.py::test_a[r1]']);
            assert.deepStrictEqual(plan.excludedNodeIds, ['tests/t.py::test_a[r2]']);
        }

        // 2. Stale root refuses execution until recollected
        const stalePlan = resolvePytestBddSelectionPlan({
            includedTargets: [
                {
                    id: 'feat#scenario:2',
                    label: 'Row 1',
                    frameworkId: 'pytest-bdd',
                    projectRootCanonicalUri: 'file:///proj',
                    state: 'collected',
                    runnable: true,
                    collectedNodeIds: ['tests/t.py::test_a[r1]'],
                    stale: true
                }
            ]
        });
        assert.strictEqual(stalePlan.ok, false);
        if (!stalePlan.ok) {
            assert.strictEqual(stalePlan.reasonCode, 'stale');
            assert.deepStrictEqual(stalePlan.staleRootCanonicalUris, ['file:///proj']);
        }

        // 3. Unbound target refuses execution rather than broadening
        const unboundPlan = resolvePytestBddSelectionPlan({
            includedTargets: [
                {
                    id: 'feat#scenario:10',
                    label: 'Unbound scenario',
                    frameworkId: 'pytest-bdd',
                    projectRootCanonicalUri: 'file:///proj',
                    state: 'unbound',
                    runnable: false,
                    nonRunnableReason: 'Not bound by @scenario',
                    collectedNodeIds: []
                }
            ]
        });
        assert.strictEqual(unboundPlan.ok, false);
        if (!unboundPlan.ok) {
            assert.strictEqual(unboundPlan.reasonCode, 'unbound');
        }

        // 4. User -k / -m filters are preserved while static conflicts and stray positional paths are caught
        const collected = [
            makeCollectedItem({
                nodeid: 'tests/t.py::test_login[valid]',
                callspecId: 'valid',
                markers: ['auth']
            })
        ];
        const filterCheck = inspectPytestUserFilters(
            ['-m', 'smoke', '-k', 'checkout', '-v'],
            collected,
            ['tests/t.py::test_login[valid]']
        );
        assert.strictEqual(filterCheck.activeFilters.length, 2);
        assert.strictEqual(filterCheck.strayPositionalArgs.length, 0);
        assert.strictEqual(filterCheck.staticConflicts.length, 2);

        // buildPytestExecutionArgv preserves -k / -m and rejects stray positional test paths!
        const preservedArgv = buildPytestExecutionArgv({
            nodeIds: ['tests/t.py::test_login[valid]'],
            additionalArguments: ['-m', 'auth', '-k', 'valid']
        });
        assert.strictEqual(preservedArgv.ok, true);
        if (preservedArgv.ok) {
            assert.ok(preservedArgv.args.includes('-m') && preservedArgv.args.includes('auth'));
            assert.ok(preservedArgv.args.includes('-k') && preservedArgv.args.includes('valid'));
        }

        const broadeningArgv = buildPytestExecutionArgv({
            nodeIds: ['tests/t.py::test_login[valid]'],
            additionalArguments: ['tests/test_ordinary.py']
        });
        assert.strictEqual(broadeningArgv.ok, false);
        if (!broadeningArgv.ok) {
            assert.ok(broadeningArgv.error.includes('positional test path'));
        }
    });

    test('real pytest fixture sentinel verifies exact single duplicate row, fixture multiplication, exact rerun, -k/-m filter conflict, and stale nodeid refusal', async function () {
        this.timeout(30000);
        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytestBddSelectionAndRerun' })) {
            return;
        }

        const root = makeTempDir('gherkin-pytest-exact-selection-');
        const invocationsFile = path.join(root, 'invocations.log');
        const sentinelFile = path.join(root, 'ordinary_sentinel.flag');
        const featPath = writeFile(
            root,
            'features/selection.feature',
            [
                'Feature: Exact Selection',
                '  Scenario Outline: Duplicate rows',
                '    Given value <name>',
                '    Examples:',
                '      | name  |',
                '      | alpha |',
                '      | beta  |',
                '      | alpha |',
                '',
                '  Scenario: Failing case',
                '    Given boom'
            ].join('\n')
        );

        writeFile(
            root,
            'tests/test_ordinary_sentinel.py',
            [
                'from pathlib import Path',
                'def test_ordinary_sentinel():',
                `    Path(r"${sentinelFile}").write_text("RAN", encoding="utf-8")`,
                '    assert True',
                ''
            ].join('\n')
        );

        writeFile(
            root,
            'tests/test_selection.py',
            [
                'from pathlib import Path',
                'from types import SimpleNamespace',
                'import pytest',
                '',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", name="Exact Selection")`,
                `LOG = Path(r"${invocationsFile}")`,
                '',
                'def _record(request):',
                '    with LOG.open("a", encoding="utf-8") as fh:',
                '        fh.write(request.node.nodeid + "\\n")',
                '',
                '@pytest.mark.bdd_row',
                '@pytest.mark.parametrize("_pytest_bdd_example", [{"name": "alpha"}, {"name": "beta"}, {"name": "alpha"}], ids=["alpha-first", "beta-only", "alpha-second"])',
                'def test_outline(_pytest_bdd_example, request):',
                '    _record(request)',
                '    assert _pytest_bdd_example["name"] in ("alpha", "beta")',
                'test_outline.__scenario__ = SimpleNamespace(feature=FEATURE, name="Duplicate rows", line_number=2)',
                '',
                '@pytest.fixture(params=["dev", "prod"])',
                'def env(request):',
                '    return request.param',
                '',
                '@pytest.mark.parametrize("_pytest_bdd_example", [{"name": "alpha"}, {"name": "beta"}], ids=["row-alpha", "row-beta"])',
                'def test_multiplied(_pytest_bdd_example, env, request):',
                '    _record(request)',
                '    assert env in ("dev", "prod")',
                'test_multiplied.__scenario__ = SimpleNamespace(feature=FEATURE, name="Duplicate rows", line_number=2)',
                '',
                'def test_failing_case(request):',
                '    _record(request)',
                '    assert 1 == 2, "Intentional failure for exact rerun"',
                'test_failing_case.__scenario__ = SimpleNamespace(feature=FEATURE, name="Failing case", line_number=10)',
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

        const readLog = (): string[] =>
            fs.existsSync(invocationsFile)
                ? fs
                      .readFileSync(invocationsFile, 'utf8')
                      .split(/\r?\n/)
                      .map(l => l.trim())
                      .filter(Boolean)
                : [];
        const clearLog = () => {
            if (fs.existsSync(invocationsFile)) {
                fs.unlinkSync(invocationsFile);
            }
        };

        // 1. Run ONLY duplicate row #2 (alpha-second): exact invocation count = 1
        clearLog();
        const dup2Res = await adapter.runTarget({
            runId: 'sel-dup-2',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_selection.py::test_outline[alpha-second]'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {}
        });
        assert.strictEqual(dup2Res.exitCode, 0);
        assert.deepStrictEqual(readLog(), ['tests/test_selection.py::test_outline[alpha-second]']);
        assert.strictEqual(fs.existsSync(sentinelFile), false, 'Ordinary sentinel must never run');

        // 2. Single row multiplied by parametrized fixture env=[dev, prod]: exact count = 2
        clearLog();
        const multRes = await adapter.runTarget({
            runId: 'sel-mult-1',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: [
                'tests/test_selection.py::test_multiplied[dev-row-alpha]',
                'tests/test_selection.py::test_multiplied[prod-row-alpha]'
            ],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {}
        });
        assert.strictEqual(multRes.exitCode, 0);
        assert.strictEqual(readLog().length, 2);
        assert.ok(readLog().every(n => n.includes('row-alpha')));
        assert.strictEqual(fs.existsSync(sentinelFile), false);

        // 3. Run failing scenario and rerun ONLY that failure: exact invocation count = 1 each time
        clearLog();
        const failRes = await adapter.runTarget({
            runId: 'sel-fail-1',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_selection.py::test_failing_case'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {}
        });
        assert.strictEqual(failRes.exitCode, 1);
        assert.deepStrictEqual(readLog(), ['tests/test_selection.py::test_failing_case']);

        // 4. Conflicting -m filter preserves user filter, executes 0 tests, and reports filter_conflict
        clearLog();
        const conflictDiags: ExecutionDiagnostic[] = [];
        const conflictRes = await adapter.runTarget({
            runId: 'sel-conflict-m',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_selection.py::test_outline[alpha-second]'],
            additionalArgs: ['-m', 'nonexistent_marker'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {},
            onDiagnostic: d => conflictDiags.push(d)
        });
        assert.strictEqual(conflictRes.exitCode, 5);
        assert.strictEqual(readLog().length, 0);
        assert.ok(conflictDiags.some(d => d.kind === 'filter_conflict'));
        assert.ok(conflictRes.classifiedFailureMessage?.includes('-m'));

        // 5. Stale nodeid reports stale_nodeid and NEVER broadens execution
        clearLog();
        const staleDiags: ExecutionDiagnostic[] = [];
        const staleRes = await adapter.runTarget({
            runId: 'sel-stale-nodeid',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: vscode.Uri.file(root),
            targetNodeIds: ['tests/test_selection.py::test_removed_after_edit'],
            configService,
            token: cts.token,
            resolveScenario: () => undefined,
            onEvent: () => {},
            onOutput: () => {},
            onDiagnostic: d => staleDiags.push(d)
        });
        assert.strictEqual(staleRes.exitCode, 4);
        assert.strictEqual(readLog().length, 0);
        assert.ok(staleDiags.some(d => d.kind === 'stale_nodeid'));
        assert.strictEqual(fs.existsSync(sentinelFile), false);
    });

    test('GherkinTestController recollects stale pytest-bdd roots automatically on rerun, honors exclusions, and refuses unbound or vanished targets', async function () {
        this.timeout(30000);
        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytestBddSelectionAndRerun' })) {
            return;
        }

        const root = makeTempDir('gherkin-ctrl-pytest-selection-');
        const rootUri = vscode.Uri.file(root);
        const rootCanon = canonicalizeResourceUri(rootUri.toString());
        const invocationsFile = path.join(root, 'ctrl_invocations.log');
        const sentinelFile = path.join(root, 'ctrl_sentinel.flag');

        writeFile(root, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');
        const featPath = writeFile(
            root,
            'features/orders.feature',
            [
                'Feature: Orders',
                '  Scenario Outline: Place order',
                '    Given item <sku>',
                '    Examples:',
                '      | sku   |',
                '      | apple |',
                '      | pear  |',
                '      | apple |',
                '',
                '  Scenario: Unbound draft',
                '    Given something unbound'
            ].join('\n')
        );
        const featUri = vscode.Uri.file(featPath);
        const featCanon = canonicalizeResourceUri(featUri.toString());

        writeFile(
            root,
            'tests/test_ordinary_ctrl.py',
            [
                'from pathlib import Path',
                'def test_ordinary_ctrl():',
                `    Path(r"${sentinelFile}").write_text("RAN", encoding="utf-8")`,
                '    assert True',
                ''
            ].join('\n')
        );

        const pyTestPath = writeFile(
            root,
            'tests/test_orders.py',
            [
                'from pathlib import Path',
                'from types import SimpleNamespace',
                'import pytest',
                'try:',
                '    from pytest_bdd import scenario  # noqa: F401',
                'except ImportError:',
                '    scenario = None',
                '',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", name="Orders")`,
                `LOG = Path(r"${invocationsFile}")`,
                '',
                '@pytest.mark.parametrize("_pytest_bdd_example", [{"sku": "apple"}, {"sku": "pear"}, {"sku": "apple"}], ids=["apple-1", "pear-1", "apple-2"])',
                'def test_place_order(_pytest_bdd_example, request):',
                '    with LOG.open("a", encoding="utf-8") as fh:',
                '        fh.write(request.node.nodeid + "\\n")',
                '    assert _pytest_bdd_example["sku"] in ("apple", "pear")',
                'test_place_order.__scenario__ = SimpleNamespace(feature=FEATURE, name="Place order", line_number=2)',
                ''
            ].join('\n')
        );
        const pyTestCanon = canonicalizeResourceUri(vscode.Uri.file(pyTestPath).toString());

        const makeReport = (collectionId: string, includeApple2 = true): PytestBddCollectionReport => {
            const items: PytestBddCollectedItem[] = [
                makeCollectedItem({
                    nodeid: 'tests/test_orders.py::test_place_order[apple-1]',
                    modulePath: pyTestPath,
                    moduleCanonicalUri: pyTestCanon,
                    moduleRelPath: 'tests/test_orders.py',
                    functionName: 'test_place_order',
                    featurePath: featPath,
                    featureCanonicalUri: featCanon,
                    featureRelPath: 'features/orders.feature',
                    featureName: 'Orders',
                    scenarioName: 'Place order',
                    scenarioLine: 2,
                    callspecId: 'apple-1',
                    exampleParams: { sku: 'apple' }
                }),
                makeCollectedItem({
                    nodeid: 'tests/test_orders.py::test_place_order[pear-1]',
                    modulePath: pyTestPath,
                    moduleCanonicalUri: pyTestCanon,
                    moduleRelPath: 'tests/test_orders.py',
                    functionName: 'test_place_order',
                    featurePath: featPath,
                    featureCanonicalUri: featCanon,
                    featureRelPath: 'features/orders.feature',
                    featureName: 'Orders',
                    scenarioName: 'Place order',
                    scenarioLine: 2,
                    callspecId: 'pear-1',
                    exampleParams: { sku: 'pear' }
                })
            ];
            if (includeApple2) {
                items.push(
                    makeCollectedItem({
                        nodeid: 'tests/test_orders.py::test_place_order[apple-2]',
                        modulePath: pyTestPath,
                        moduleCanonicalUri: pyTestCanon,
                        moduleRelPath: 'tests/test_orders.py',
                        functionName: 'test_place_order',
                        featurePath: featPath,
                        featureCanonicalUri: featCanon,
                        featureRelPath: 'features/orders.feature',
                        featureName: 'Orders',
                        scenarioName: 'Place order',
                        scenarioLine: 2,
                        callspecId: 'apple-2',
                        exampleParams: { sku: 'apple' }
                    })
                );
            }
            const identityMap = new CollectionIdentityMap(collectionId, rootCanon, 'pytest-bdd');
            return {
                collectionId,
                projectRootCanonicalUri: rootCanon,
                rootPath: root,
                exitCode: 0,
                items,
                identityMap,
                ordinaryPytestItemCount: 1,
                deselectedBddCount: 0,
                deselectedOrdinaryCount: 0,
                deselectedBddNodeIds: [],
                collectionErrors: [],
                unresolvedItemCount: 0,
                warnings: [],
                inventory: {
                    frameworkId: 'pytest-bdd',
                    cases: [],
                    warnings: []
                },
                stdout: '',
                stderr: ''
            };
        };

        let recollectCalls = 0;
        let nextReportIncludeApple2 = true;
        const mockCollector = async (
            _options: PytestBddCollectionOptions
        ): Promise<PytestBddCollectionResult> => {
            recollectCalls++;
            const report = makeReport(`recol-${recollectCalls}`, nextReportIncludeApple2);
            return {
                framework: 'pytest-bdd',
                status: 'ok',
                ok: true,
                reasonCode: 'ok',
                spawnedProcess: false,
                exitCode: 0,
                message: 'ok',
                report
            };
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

        const origShowWarn = vscode.window.showWarningMessage;
        const origGetWsFolder = vscode.workspace.getWorkspaceFolder;
        const warnings: string[] = [];
        (vscode.window as any).showWarningMessage = (msg: string) => {
            warnings.push(msg);
            return Promise.resolve(undefined);
        };
        (vscode.workspace as any).getWorkspaceFolder = () => ({
            uri: rootUri,
            name: 'orders-root',
            index: 0
        });

        const controller = new GherkinTestController(
            { subscriptions: [], extensionPath: REPO_ROOT } as unknown as vscode.ExtensionContext,
            configService,
            `gherkin-pytest-sel-${Date.now()}`,
            store,
            adapterRegistry,
            editorService,
            mockCollector
        );
        disposables.push({
            dispose: () => {
                controller.dispose();
                (vscode.window as any).showWarningMessage = origShowWarn;
                (vscode.workspace as any).getWorkspaceFolder = origGetWsFolder;
            }
        });

        const readLog = (): string[] =>
            fs.existsSync(invocationsFile)
                ? fs
                      .readFileSync(invocationsFile, 'utf8')
                      .split(/\r?\n/)
                      .map(l => l.trim())
                      .filter(Boolean)
                : [];
        const clearLog = () => {
            if (fs.existsSync(invocationsFile)) {
                fs.unlinkSync(invocationsFile);
            }
        };

        // Parse & apply initial collection
        await controller.indexFeatureFile(featUri);
        await controller.applyPytestBddCollectionReport(rootUri, makeReport('initial-1', true));

        // 1. Unbound scenario at line 10 MUST be refused without spawning pytest
        clearLog();
        const unboundRes = await controller.rerunTarget(featUri, 10);
        assert.strictEqual(unboundRes.executed, false);
        assert.ok(unboundRes.reason?.toLowerCase().includes('not bound'));
        assert.strictEqual(readLog().length, 0);

        // 2. Run ONLY duplicate row #2 (line 8 -> apple-2): exact invocation count = 1
        clearLog();
        const dup2Run = await controller.rerunTarget(featUri, 8);
        assert.strictEqual(dup2Run.executed, true);
        assert.deepStrictEqual(readLog(), ['tests/test_orders.py::test_place_order[apple-2]']);
        assert.strictEqual(recollectCalls, 0);
        const latestRun = store.getLatestRun();
        assert.ok(latestRun);
        assert.strictEqual(latestRun.status, 'passed');

        // 3. Mark root stale -> rerunRun(latestRun.id) MUST trigger automatic recollection and execute ONLY apple-2
        clearLog();
        controller.markPytestBddRootStale(rootUri);
        assert.strictEqual(controller.isPytestBddRootStale(rootUri), true);
        const rerunAfterStale = await controller.rerunRun(latestRun.id);
        assert.strictEqual(rerunAfterStale.executed, true);
        assert.strictEqual(recollectCalls, 1, 'Stale pytest-bdd root must trigger exact recollection before rerun');
        assert.strictEqual(controller.isPytestBddRootStale(rootUri), false);
        assert.deepStrictEqual(readLog(), ['tests/test_orders.py::test_place_order[apple-2]']);
        assert.strictEqual(fs.existsSync(sentinelFile), false);

        // 4. Running Scenario Outline with request.exclude excludes duplicate row #1 strictly
        clearLog();
        const priv = controller as any;
        const fileItem = priv.controller.items.get(canonicalizeResourceUri(featUri.toString())) ??
            Array.from(priv.controller.items as Iterable<[string, vscode.TestItem]>)[0]?.[1];
        assert.ok(fileItem);
        const outlineItem = priv.findItemByLineRecursive(fileItem, 2) as vscode.TestItem;
        const dupRow1Item = priv.findItemByLineRecursive(fileItem, 6) as vscode.TestItem;
        assert.ok(outlineItem && dupRow1Item);
        const excludeCts = new vscode.CancellationTokenSource();
        disposables.push(excludeCts);
        const excludeRan = await priv.runHandler(
            new vscode.TestRunRequest([outlineItem], [dupRow1Item]),
            excludeCts.token,
            'run'
        );
        assert.strictEqual(excludeRan, true);
        assert.deepStrictEqual(
            readLog().sort(),
            [
                'tests/test_orders.py::test_place_order[apple-2]',
                'tests/test_orders.py::test_place_order[pear-1]'
            ],
            'Excluded duplicate row #1 (apple-1) must never execute'
        );
        assert.strictEqual(fs.existsSync(sentinelFile), false);

        // 5. If recollection shows duplicate row #2 can no longer map unambiguously, refuse rather than broadening!
        clearLog();
        nextReportIncludeApple2 = false;
        controller.markPytestBddRootStale(rootUri);
        const refusedStale = await controller.rerunTarget(featUri, 8);
        assert.strictEqual(refusedStale.executed, false);
        assert.strictEqual(recollectCalls, 2);
        assert.strictEqual(readLog().length, 0, 'Unresolved duplicate row after recollection must NEVER broaden');
        assert.ok(warnings.length > 0);
    });

    test('matches full Examples schema across intersecting blocks, preserves reversed-column semantics, and rejects malformed or partial metadata', () => {
        // 1. Intersecting schemas: Examples [a, b] = [X, Y] and Examples [a, c] = [X, Z]
        const intersectingItems: PytestBddCollectedItem[] = [
            makeCollectedItem({
                nodeid: 'tests/test_schema.py::test_item[X-Y]',
                callspecId: 'X-Y',
                exampleParams: { a: 'X', b: 'Y' }
            }),
            makeCollectedItem({
                nodeid: 'tests/test_schema.py::test_item[X-Z]',
                callspecId: 'X-Z',
                exampleParams: { a: 'X', c: 'Z' }
            })
        ];

        const rowAB = resolvePytestBddRowItems(intersectingItems, {
            columns: ['a', 'b'],
            values: ['X', 'Y'],
            rowIndexInOutline: 0,
            totalOutlineRows: 2,
            duplicateOccurrenceIndex: 0,
            totalDuplicateOccurrences: 1
        });
        assert.strictEqual(rowAB.status, 'resolved');
        assert.strictEqual(rowAB.items.length, 1, 'Row [a,b]=[X,Y] must resolve to a single nodeid');
        assert.deepStrictEqual(
            rowAB.items.map(i => i.nodeid),
            ['tests/test_schema.py::test_item[X-Y]']
        );

        const rowAC = resolvePytestBddRowItems(intersectingItems, {
            columns: ['a', 'c'],
            values: ['X', 'Z'],
            rowIndexInOutline: 1,
            totalOutlineRows: 2,
            duplicateOccurrenceIndex: 0,
            totalDuplicateOccurrences: 1
        });
        assert.strictEqual(rowAC.status, 'resolved');
        assert.strictEqual(rowAC.items.length, 1, 'Row [a,c]=[X,Z] must resolve to a single nodeid');
        assert.deepStrictEqual(
            rowAC.items.map(i => i.nodeid),
            ['tests/test_schema.py::test_item[X-Z]']
        );

        const unionNodeIds = Array.from(new Set([...rowAB.items, ...rowAC.items].map(i => i.nodeid)));
        assert.strictEqual(unionNodeIds.length, 2);
        assert.deepStrictEqual(unionNodeIds, [
            'tests/test_schema.py::test_item[X-Y]',
            'tests/test_schema.py::test_item[X-Z]'
        ]);

        // 2. Control table with identical keys in reversed order preserves column->value semantics
        assert.strictEqual(
            exampleParamsMatchOutlineRow({ a: 'X', b: 'Y' }, ['b', 'a'], ['Y', 'X']),
            true,
            'Same column->value pairs in reversed column order must match'
        );
        assert.strictEqual(
            exampleParamsMatchOutlineRow({ a: 'X', b: 'Y' }, ['b', 'a'], ['X', 'Y']),
            false,
            'Swapped values for reversed columns must not match'
        );
        assert.strictEqual(
            buildOutlineRowValueKey(['a', 'b'], ['X', 'Y']),
            buildOutlineRowValueKey(['b', 'a'], ['Y', 'X']),
            'Canonical row value key must preserve semantic column->value identity regardless of column order'
        );

        const reversedControlItems: PytestBddCollectedItem[] = [
            makeCollectedItem({
                nodeid: 'tests/test_schema.py::test_rev[X-Y]',
                callspecId: 'X-Y',
                exampleParams: { a: 'X', b: 'Y' }
            }),
            makeCollectedItem({
                nodeid: 'tests/test_schema.py::test_rev[Y-X]',
                callspecId: 'Y-X',
                exampleParams: { b: 'Y', a: 'X' }
            })
        ];
        const revRow0 = resolvePytestBddRowItems(reversedControlItems, {
            columns: ['a', 'b'],
            values: ['X', 'Y'],
            rowIndexInOutline: 0,
            totalOutlineRows: 2,
            duplicateOccurrenceIndex: 0,
            totalDuplicateOccurrences: 2
        });
        const revRow1 = resolvePytestBddRowItems(reversedControlItems, {
            columns: ['b', 'a'],
            values: ['Y', 'X'],
            rowIndexInOutline: 1,
            totalOutlineRows: 2,
            duplicateOccurrenceIndex: 1,
            totalDuplicateOccurrences: 2
        });
        assert.strictEqual(revRow0.status, 'resolved');
        assert.deepStrictEqual(revRow0.items.map(i => i.nodeid), ['tests/test_schema.py::test_rev[X-Y]']);
        assert.strictEqual(revRow1.status, 'resolved');
        assert.deepStrictEqual(revRow1.items.map(i => i.nodeid), ['tests/test_schema.py::test_rev[Y-X]']);

        // 3. Own-property check, missing key, extra key, truncated values, duplicate or incomplete headers
        assert.strictEqual(
            exampleParamsMatchOutlineRow({ a: 'X' }, ['a', 'toString'], ['X', Object.prototype.toString.toString()]),
            false,
            'Inherited prototype properties must never satisfy exampleParams lookup'
        );
        const missingKeyRes = resolvePytestBddRowItems(
            [makeCollectedItem({ nodeid: 'tests/test_schema.py::test_partial[X]', exampleParams: { a: 'X' } })],
            { columns: ['a', 'b'], values: ['X', 'Y'], rowIndexInOutline: 0, totalOutlineRows: 1 }
        );
        assert.strictEqual(missingKeyRes.status, 'unmatched');
        assert.deepStrictEqual(missingKeyRes.items, []);

        const truncatedRowRes = resolvePytestBddRowItems(intersectingItems, {
            columns: ['a', 'b'],
            values: ['X'],
            rowIndexInOutline: 0,
            totalOutlineRows: 2
        });
        assert.strictEqual(truncatedRowRes.status, 'ambiguous');
        assert.deepStrictEqual(truncatedRowRes.items, []);

        const extraValRowRes = resolvePytestBddRowItems(intersectingItems, {
            columns: ['a'],
            values: ['X', 'Y'],
            rowIndexInOutline: 0,
            totalOutlineRows: 2
        });
        assert.strictEqual(extraValRowRes.status, 'ambiguous');
        assert.deepStrictEqual(extraValRowRes.items, []);

        const dupHeaderRes = resolvePytestBddRowItems(intersectingItems, {
            columns: ['a', 'a'],
            values: ['X', 'X'],
            rowIndexInOutline: 0,
            totalOutlineRows: 2
        });
        assert.strictEqual(dupHeaderRes.status, 'ambiguous');
        assert.deepStrictEqual(dupHeaderRes.items, []);

        const emptyHeaderRes = resolvePytestBddRowItems(intersectingItems, {
            columns: ['a', ''],
            values: ['X', 'Y'],
            rowIndexInOutline: 0,
            totalOutlineRows: 2
        });
        assert.strictEqual(emptyHeaderRes.status, 'ambiguous');
        assert.deepStrictEqual(emptyHeaderRes.items, []);

        const noHeadersRes = resolvePytestBddRowItems(intersectingItems, {
            columns: [],
            values: ['X', 'Y'],
            rowIndexInOutline: 0,
            totalOutlineRows: 2
        });
        assert.strictEqual(noHeadersRes.status, 'ambiguous');
        assert.deepStrictEqual(noHeadersRes.items, []);

        // 4. Positional fallback route: exact when totalOutlineRows aligns, ambiguous on missing total/partial metadata/bad index/bad headers
        const noParamItems: PytestBddCollectedItem[] = [
            makeCollectedItem({ nodeid: 'tests/test_schema.py::test_pos[0]', exampleParams: undefined }),
            makeCollectedItem({ nodeid: 'tests/test_schema.py::test_pos[1]', exampleParams: undefined })
        ];
        const posOk0 = resolvePytestBddRowItems(noParamItems, {
            columns: ['a', 'b'],
            values: ['X', 'Y'],
            rowIndexInOutline: 0,
            totalOutlineRows: 2
        });
        assert.strictEqual(posOk0.status, 'resolved');
        assert.deepStrictEqual(posOk0.items.map(i => i.nodeid), ['tests/test_schema.py::test_pos[0]']);

        const posMissingTotal = resolvePytestBddRowItems(noParamItems, {
            columns: ['a', 'b'],
            values: ['X', 'Y'],
            rowIndexInOutline: 0
        });
        assert.strictEqual(posMissingTotal.status, 'ambiguous');
        assert.deepStrictEqual(posMissingTotal.items, []);

        const posOutOfRange = resolvePytestBddRowItems(noParamItems, {
            columns: ['a', 'b'],
            values: ['X', 'Y'],
            rowIndexInOutline: -1,
            totalOutlineRows: 2
        });
        assert.strictEqual(posOutOfRange.status, 'ambiguous');
        assert.deepStrictEqual(posOutOfRange.items, []);

        const posBadHeader = resolvePytestBddRowItems(noParamItems, {
            columns: ['a', 'a'],
            values: ['X', 'X'],
            rowIndexInOutline: 0,
            totalOutlineRows: 2
        });
        assert.strictEqual(posBadHeader.status, 'ambiguous');
        assert.deepStrictEqual(posBadHeader.items, []);

        const partialMetadataItems: PytestBddCollectedItem[] = [
            makeCollectedItem({ nodeid: 'tests/test_schema.py::test_mix[0]', exampleParams: { a: 'X', b: 'Y' } }),
            makeCollectedItem({ nodeid: 'tests/test_schema.py::test_mix[1]', exampleParams: undefined })
        ];
        const partialMetaRes = resolvePytestBddRowItems(partialMetadataItems, {
            columns: ['a', 'b'],
            values: ['X', 'Y'],
            rowIndexInOutline: 0,
            totalOutlineRows: 2
        });
        assert.strictEqual(partialMetaRes.status, 'ambiguous');
        assert.deepStrictEqual(partialMetaRes.items, []);

        // Tree classifier surfaces explicit unresolved state when row metadata is partial/unmatched
        const featureCanon = 'file:///proj/features/calc.feature';
        const bindingGraph = buildPytestBddBindingGraph({
            projectRootUri: 'file:///proj',
            features: [],
            modules: []
        });
        const unresolvedTree = classifyPytestBddScenarioOrExampleForTree({
            kind: 'example',
            featureCanonicalUri: featureCanon,
            projectRootCanonicalUri: 'file:///proj',
            scenarioName: 'Add values',
            scenarioLine: 2,
            scenarioOrdinal: 0,
            bindingGraph,
            collectionReport: {
                collectionId: 'col-partial',
                projectRootCanonicalUri: 'file:///proj',
                rootPath: '/proj',
                exitCode: 0,
                items: [
                    makeCollectedItem({
                        nodeid: 'tests/test_schema.py::test_partial[X]',
                        featureCanonicalUri: featureCanon,
                        scenarioName: 'Add values',
                        scenarioLine: 2,
                        exampleParams: { a: 'X' }
                    })
                ],
                identityMap: new CollectionIdentityMap('col-partial', 'file:///proj', 'pytest-bdd'),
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
            },
            exampleRow: {
                columns: ['a', 'b'],
                values: ['X', 'Y'],
                rowIndexInOutline: 0,
                totalOutlineRows: 1
            }
        });
        assert.strictEqual(unresolvedTree.metadata.runnable, false);
        assert.deepStrictEqual(unresolvedTree.metadata.collectedNodeIds, []);
        assert.ok(unresolvedTree.description.includes('unresolved'));
    });

    test('GherkinTestController isolates intersecting Examples schemas across Run, Debug, Rerun, full Outline, and ordinary sentinel', async function () {
        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytest-bdd intersecting Examples schema test' })) {
            return;
        }
        this.timeout(60000);

        const root = makeTempDir('gpt-pytest-schema-ctrl-');
        const rootUri = vscode.Uri.file(root);
        const rootCanon = canonicalizeResourceUri(rootUri.toString());
        const invocationsFile = path.join(root, 'invocations.log');
        const sentinelFile = path.join(root, 'ordinary_sentinel.ran');

        writeFile(root, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');
        const featPath = writeFile(
            root,
            'features/schema.feature',
            [
                'Feature: Intersecting Schemas',
                '  Scenario Outline: Check item',
                '    Given item <a>',
                '',
                '    Examples: First schema',
                '      | a | b |',
                '      | X | Y |',
                '',
                '    Examples: Second schema',
                '      | a | c |',
                '      | X | Z |',
                ''
            ].join('\n')
        );
        const featUri = vscode.Uri.file(featPath);
        const featCanon = canonicalizeResourceUri(featUri.toString());

        // Ordinary non-BDD pytest sentinel that must NEVER run
        writeFile(
            root,
            'tests/test_ordinary_sentinel.py',
            [
                'from pathlib import Path',
                'def test_ordinary_must_not_run():',
                `    Path(r"${sentinelFile}").write_text("RAN", encoding="utf-8")`,
                '    assert True',
                ''
            ].join('\n')
        );

        const pyTestPath = writeFile(
            root,
            'tests/test_schema.py',
            [
                'from pathlib import Path',
                'from types import SimpleNamespace',
                'import pytest',
                'try:',
                '    from pytest_bdd import scenario  # noqa: F401',
                'except ImportError:',
                '    scenario = None',
                '',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", name="Intersecting Schemas")`,
                `LOG = Path(r"${invocationsFile}")`,
                '',
                '@pytest.mark.parametrize("_pytest_bdd_example", [{"a": "X", "b": "Y"}, {"a": "X", "c": "Z"}], ids=["X-Y", "X-Z"])',
                'def test_item(_pytest_bdd_example, request):',
                '    with LOG.open("a", encoding="utf-8") as fh:',
                '        fh.write(request.node.nodeid + "\\n")',
                '    assert _pytest_bdd_example["a"] == "X"',
                'test_item.__scenario__ = SimpleNamespace(feature=FEATURE, name="Check item", line_number=2)',
                ''
            ].join('\n')
        );
        const pyTestCanon = canonicalizeResourceUri(vscode.Uri.file(pyTestPath).toString());

        const makeReport = (collectionId: string, partial = false): PytestBddCollectionReport => {
            const items: PytestBddCollectedItem[] = partial
                ? [
                      makeCollectedItem({
                          nodeid: 'tests/test_schema.py::test_item[X-Y]',
                          modulePath: pyTestPath,
                          moduleCanonicalUri: pyTestCanon,
                          moduleRelPath: 'tests/test_schema.py',
                          functionName: 'test_item',
                          featurePath: featPath,
                          featureCanonicalUri: featCanon,
                          featureRelPath: 'features/schema.feature',
                          featureName: 'Intersecting Schemas',
                          scenarioName: 'Check item',
                          scenarioLine: 2,
                          callspecId: 'X-Y',
                          exampleParams: { a: 'X' }
                      })
                  ]
                : [
                      makeCollectedItem({
                          nodeid: 'tests/test_schema.py::test_item[X-Y]',
                          modulePath: pyTestPath,
                          moduleCanonicalUri: pyTestCanon,
                          moduleRelPath: 'tests/test_schema.py',
                          functionName: 'test_item',
                          featurePath: featPath,
                          featureCanonicalUri: featCanon,
                          featureRelPath: 'features/schema.feature',
                          featureName: 'Intersecting Schemas',
                          scenarioName: 'Check item',
                          scenarioLine: 2,
                          callspecId: 'X-Y',
                          exampleParams: { a: 'X', b: 'Y' }
                      }),
                      makeCollectedItem({
                          nodeid: 'tests/test_schema.py::test_item[X-Z]',
                          modulePath: pyTestPath,
                          moduleCanonicalUri: pyTestCanon,
                          moduleRelPath: 'tests/test_schema.py',
                          functionName: 'test_item',
                          featurePath: featPath,
                          featureCanonicalUri: featCanon,
                          featureRelPath: 'features/schema.feature',
                          featureName: 'Intersecting Schemas',
                          scenarioName: 'Check item',
                          scenarioLine: 2,
                          callspecId: 'X-Z',
                          exampleParams: { a: 'X', c: 'Z' }
                      })
                  ];
            return {
                collectionId,
                projectRootCanonicalUri: rootCanon,
                rootPath: root,
                exitCode: 0,
                items,
                identityMap: new CollectionIdentityMap(collectionId, rootCanon, 'pytest-bdd'),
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
        };

        const configService = createConfigService();
        const store = new ExecutionResultStore();
        disposables.push(store);
        const editorService = new PytestBddEditorIntelligenceService(configService);
        disposables.push(editorService);

        const debugCapturedNodeIds: Array<readonly string[] | undefined> = [];
        const basePytestAdapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: localProbe.pythonExe,
            isWorkspaceTrustedOverride: true
        });
        const spyPytestAdapter = {
            id: basePytestAdapter.id,
            displayName: basePytestAdapter.displayName,
            frameworkKey: basePytestAdapter.frameworkKey,
            errorCodeFenceLanguage: basePytestAdapter.errorCodeFenceLanguage,
            capabilities: { ...basePytestAdapter.capabilities, debugging: true },
            supportsWorkspace: () => true,
            runTarget: (ctx: Parameters<typeof basePytestAdapter.runTarget>[0]) =>
                basePytestAdapter.runTarget(ctx),
            debugTarget: async (ctx: Parameters<NonNullable<typeof basePytestAdapter.debugTarget>>[0]) => {
                debugCapturedNodeIds.push(ctx.targetNodeIds);
                return { exitCode: 0, executionEventsEmitted: 0 };
            },
            dispose: () => basePytestAdapter.dispose?.()
        };

        const adapterRegistry = new ExecutionAdapterRegistry(createBehaveExecutionAdapter(), [spyPytestAdapter]);

        const origShowWarn = vscode.window.showWarningMessage;
        const origGetWsFolder = vscode.workspace.getWorkspaceFolder;
        (vscode.window as any).showWarningMessage = () => Promise.resolve(undefined);
        (vscode.workspace as any).getWorkspaceFolder = () => ({
            uri: rootUri,
            name: 'schema-root',
            index: 0
        });

        const controller = new GherkinTestController(
            { subscriptions: [], extensionPath: REPO_ROOT } as unknown as vscode.ExtensionContext,
            configService,
            `gherkin-pytest-schema-${Date.now()}`,
            store,
            adapterRegistry,
            editorService
        );
        disposables.push({
            dispose: () => {
                controller.dispose();
                (vscode.window as any).showWarningMessage = origShowWarn;
                (vscode.workspace as any).getWorkspaceFolder = origGetWsFolder;
            }
        });

        const readLog = (): string[] =>
            fs.existsSync(invocationsFile)
                ? fs
                      .readFileSync(invocationsFile, 'utf8')
                      .split(/\r?\n/)
                      .map(l => l.trim())
                      .filter(Boolean)
                : [];
        const clearLog = () => {
            if (fs.existsSync(invocationsFile)) {
                fs.unlinkSync(invocationsFile);
            }
        };

        await controller.indexFeatureFile(featUri);
        await controller.applyPytestBddCollectionReport(rootUri, makeReport('schema-1'));

        // 1. Run row 1 (line 7 -> [a,b]=[X,Y]): ONLY X-Y executes
        clearLog();
        const runRow1 = await controller.rerunTarget(featUri, 7);
        assert.strictEqual(runRow1.executed, true);
        assert.deepStrictEqual(readLog(), ['tests/test_schema.py::test_item[X-Y]']);
        assert.strictEqual(fs.existsSync(sentinelFile), false);
        const row1RunId = store.getLatestRun()!.id;

        // 2. Run row 2 (line 11 -> [a,c]=[X,Z]): ONLY X-Z executes
        clearLog();
        const runRow2 = await controller.rerunTarget(featUri, 11);
        assert.strictEqual(runRow2.executed, true);
        assert.deepStrictEqual(readLog(), ['tests/test_schema.py::test_item[X-Z]']);
        assert.strictEqual(fs.existsSync(sentinelFile), false);

        // 3. Rerun row 1 via rerunRun: ONLY X-Y executes
        clearLog();
        const rerunRow1 = await controller.rerunRun(row1RunId);
        assert.strictEqual(rerunRow1.executed, true);
        assert.deepStrictEqual(readLog(), ['tests/test_schema.py::test_item[X-Y]']);
        assert.strictEqual(fs.existsSync(sentinelFile), false);

        // 4. Debug row 1 (line 7) and row 2 (line 11): each receives its exact single nodeid
        const dbgRow1 = await controller.debugTarget(featUri, 7);
        assert.strictEqual(dbgRow1.executed, true);
        const dbgRow2 = await controller.debugTarget(featUri, 11);
        assert.strictEqual(dbgRow2.executed, true);
        assert.deepStrictEqual(debugCapturedNodeIds, [
            ['tests/test_schema.py::test_item[X-Y]'],
            ['tests/test_schema.py::test_item[X-Z]']
        ]);

        // 5. Full Scenario Outline execution runs both rows, maps each result to its distinct row line, and excludes ordinary sentinel
        clearLog();
        const priv = controller as any;
        const fileItem =
            priv.controller.items.get(canonicalizeResourceUri(featUri.toString())) ??
            Array.from(priv.controller.items as Iterable<[string, vscode.TestItem]>)[0]?.[1];
        assert.ok(fileItem);
        const outlineItem = priv.findItemByLineRecursive(fileItem, 2) as vscode.TestItem;
        assert.ok(outlineItem);
        const fullCts = new vscode.CancellationTokenSource();
        disposables.push(fullCts);
        const fullRan = await priv.runHandler(new vscode.TestRunRequest([outlineItem]), fullCts.token, 'run');
        assert.strictEqual(fullRan, true);
        assert.deepStrictEqual(readLog().sort(), [
            'tests/test_schema.py::test_item[X-Y]',
            'tests/test_schema.py::test_item[X-Z]'
        ]);
        const fullRun = store.getLatestRun()!;
        const passedLines = fullRun.scenarios
            .filter(s => s.status === 'passed')
            .map(s => s.line)
            .filter((l): l is number => typeof l === 'number')
            .sort((a, b) => a - b);
        assert.deepStrictEqual(passedLines, [7, 11], 'Each Examples row must receive its own passed result');
        assert.strictEqual(fs.existsSync(sentinelFile), false);

        // 6. Partial metadata ({a: "X"} missing "b") blocks Run, Debug, and Rerun instead of broadening
        await controller.applyPytestBddCollectionReport(rootUri, makeReport('schema-partial', true));
        clearLog();
        const blockedRun = await controller.rerunTarget(featUri, 7);
        assert.strictEqual(blockedRun.executed, false);
        assert.strictEqual(readLog().length, 0);
        const blockedDebug = await controller.debugTarget(featUri, 7);
        assert.strictEqual(blockedDebug.executed, false);
        assert.strictEqual(debugCapturedNodeIds.length, 2, 'Blocked debug must not invoke debugTarget');
    });

    test('indexes a pytest-bdd collection once with linear O(N) scans, O(1) URI canonicalizations, single binding-group build, cancellation, and root eviction', async () => {
        const rootUri = 'file:///ws/perf-root';
        const featUri = 'file:///ws/perf-root/features/large.feature';
        const bindingGraph = buildPytestBddBindingGraph({
            projectRootUri: rootUri,
            features: [],
            modules: []
        });

        const buildOutlineReport = (rowCount: number, tag: string): PytestBddCollectionReport => {
            const items: PytestBddCollectedItem[] = [];
            for (let i = 0; i < rowCount; i++) {
                const idVal = `id-${i}`;
                items.push(
                    makeCollectedItem({
                        nodeid: `tests/test_large.py::test_row[${idVal}]`,
                        modulePath: '/ws/perf-root/tests/test_large.py',
                        moduleCanonicalUri: 'file:///ws/perf-root/tests/test_large.py',
                        functionName: 'test_row',
                        featurePath: '/ws/perf-root/features/large.feature',
                        featureCanonicalUri: featUri,
                        scenarioName: 'Large Outline',
                        scenarioLine: 2,
                        isOutline: true,
                        callspecId: idVal,
                        exampleIndex: i,
                        exampleParams: { id: idVal },
                        exampleParamsTruncated: false
                    })
                );
            }
            const colId = `idx-${tag}-${rowCount}`;
            return {
                collectionId: colId,
                projectRootCanonicalUri: rootUri,
                rootPath: '/ws/perf-root',
                exitCode: 0,
                items,
                identityMap: new CollectionIdentityMap(colId, rootUri, 'pytest-bdd'),
                ordinaryPytestItemCount: 0,
                deselectedBddCount: 0,
                deselectedOrdinaryCount: 0,
                deselectedBddNodeIds: [],
                collectionErrors: [],
                unresolvedItemCount: 0,
                warnings: [],
                truncatedExampleItemCount: 0,
                inventory: {
                    frameworkId: 'pytest-bdd',
                    cases: [],
                    warnings: []
                },
                stdout: '',
                stderr: ''
            };
        };

        // 1. Stable hardware-independent cost metrics across N = 500, 1,000, and 2,000 rows
        const scansByN = new Map<number, number>();
        for (const n of [500, 1000, 2000]) {
            const report = buildOutlineReport(n, `linear-${n}`);
            const metrics: PytestBddIndexingMetrics = {
                reportItemScans: 0,
                uriCanonicalizations: 0,
                bindingGroupBuilds: 0,
                indexBuilds: 0
            };

            for (let i = 0; i < n; i++) {
                const idVal = `id-${i}`;
                const cls = classifyPytestBddScenarioOrExampleForTree({
                    kind: 'example',
                    featureCanonicalUri: featUri,
                    projectRootCanonicalUri: rootUri,
                    scenarioName: 'Large Outline',
                    scenarioLine: 2,
                    scenarioOrdinal: 0,
                    bindingGraph,
                    collectionReport: report,
                    metrics,
                    exampleRow: {
                        columns: ['id'],
                        values: [idVal],
                        rowIndexInOutline: i,
                        totalOutlineRows: n,
                        duplicateOccurrenceIndex: 0,
                        totalDuplicateOccurrences: 1
                    }
                });
                assert.strictEqual(cls.metadata.runnable, true, `Row ${i} of ${n} must be runnable`);
                assert.deepStrictEqual(cls.metadata.collectedNodeIds, [`tests/test_large.py::test_row[${idVal}]`]);
            }

            scansByN.set(n, metrics.reportItemScans);
            assert.strictEqual(metrics.indexBuilds, 1, `N=${n}: report must be indexed exactly once`);
            assert.strictEqual(metrics.reportItemScans, n, `N=${n}: report items must be scanned linearly once (O(N), never O(N^2))`);
            assert.strictEqual(metrics.uriCanonicalizations, 1, `N=${n}: shared feature URI must be canonicalized once`);
            assert.strictEqual(metrics.bindingGroupBuilds, 1, `N=${n}: outline binding groups must be built once`);
        }

        // Doubling N from 1,000 -> 2,000 keeps total report scans strictly linear (2x, never 4x)
        assert.strictEqual(scansByN.get(2000)! / scansByN.get(1000)!, 2);
        assert.strictEqual(scansByN.get(1000)! / scansByN.get(500)!, 2);

        // 2. Incomplete/truncated identities must NEVER be reused for speed; duplicates preserve exact occurrence order
        const edgeReport: PytestBddCollectionReport = {
            ...buildOutlineReport(0, 'edge'),
            items: [
                makeCollectedItem({
                    nodeid: 'tests/test_edge.py::test_dup[same-0]',
                    featureCanonicalUri: featUri,
                    scenarioName: 'Dup Outline',
                    scenarioLine: 10,
                    isOutline: true,
                    exampleParams: { item: 'same' },
                    exampleParamsTruncated: false
                }),
                makeCollectedItem({
                    nodeid: 'tests/test_edge.py::test_dup[same-1]',
                    featureCanonicalUri: featUri,
                    scenarioName: 'Dup Outline',
                    scenarioLine: 10,
                    isOutline: true,
                    exampleParams: { item: 'same' },
                    exampleParamsTruncated: false
                }),
                makeCollectedItem({
                    nodeid: 'tests/test_edge.py::test_trunc[0]',
                    featureCanonicalUri: featUri,
                    scenarioName: 'Truncated Outline',
                    scenarioLine: 20,
                    isOutline: true,
                    exampleParams: { payload: `${'a'.repeat(500)}... [truncated]` },
                    exampleParamsTruncated: true,
                    exampleParamsTruncation: {
                        truncated: true,
                        columnsTruncated: false,
                        valuesTruncated: true,
                        keysTruncated: false,
                        totalColumnCount: 1,
                        retainedColumnCount: 1,
                        maxColumns: 50,
                        maxCellChars: 500,
                        truncatedValueColumns: ['payload']
                    }
                })
            ]
        };
        const edgeIndex = createPytestBddCollectionReportIndex(edgeReport);
        assert.ok(edgeIndex, 'Expected valid immutable collection index');

        const dup0 = classifyPytestBddScenarioOrExampleForTree({
            kind: 'example',
            featureCanonicalUri: featUri,
            projectRootCanonicalUri: rootUri,
            scenarioName: 'Dup Outline',
            scenarioLine: 10,
            scenarioOrdinal: 0,
            bindingGraph,
            collectionReport: edgeReport,
            collectionIndex: edgeIndex,
            exampleRow: {
                columns: ['item'],
                values: ['same'],
                rowIndexInOutline: 0,
                totalOutlineRows: 2,
                duplicateOccurrenceIndex: 0,
                totalDuplicateOccurrences: 2
            }
        });
        const dup1 = classifyPytestBddScenarioOrExampleForTree({
            kind: 'example',
            featureCanonicalUri: featUri,
            projectRootCanonicalUri: rootUri,
            scenarioName: 'Dup Outline',
            scenarioLine: 10,
            scenarioOrdinal: 0,
            bindingGraph,
            collectionReport: edgeReport,
            collectionIndex: edgeIndex,
            exampleRow: {
                columns: ['item'],
                values: ['same'],
                rowIndexInOutline: 1,
                totalOutlineRows: 2,
                duplicateOccurrenceIndex: 1,
                totalDuplicateOccurrences: 2
            }
        });
        assert.deepStrictEqual(dup0.metadata.collectedNodeIds, ['tests/test_edge.py::test_dup[same-0]']);
        assert.deepStrictEqual(dup1.metadata.collectedNodeIds, ['tests/test_edge.py::test_dup[same-1]']);

        const truncBlocked = classifyPytestBddScenarioOrExampleForTree({
            kind: 'example',
            featureCanonicalUri: featUri,
            projectRootCanonicalUri: rootUri,
            scenarioName: 'Truncated Outline',
            scenarioLine: 20,
            scenarioOrdinal: 0,
            bindingGraph,
            collectionReport: edgeReport,
            collectionIndex: edgeIndex,
            exampleRow: {
                columns: ['payload'],
                values: [`${'a'.repeat(500)}Z`],
                rowIndexInOutline: 0,
                totalOutlineRows: 1,
                duplicateOccurrenceIndex: 0,
                totalDuplicateOccurrences: 1
            }
        });
        assert.strictEqual(truncBlocked.metadata.runnable, false, 'Truncated item without exampleIndex must remain blocked even when indexed');
        assert.deepStrictEqual(truncBlocked.metadata.collectedNodeIds, []);

        // 3. Index builder respects cancellation token cleanly
        const cancelledIndex = createPytestBddCollectionReportIndex(buildOutlineReport(500, 'cancel'), {
            token: { isCancellationRequested: true }
        });
        assert.strictEqual(cancelledIndex, undefined, 'Cancelled index build must abort cleanly and return undefined');

        // 4. GherkinTestController manages index per root/generation and releases it on root removal
        const cfg = createConfigService();
        const ctrl = new GherkinTestController(
            { subscriptions: [], extensionPath: REPO_ROOT } as unknown as vscode.ExtensionContext,
            cfg,
            `col-index-lifecycle-${Date.now()}`
        );
        disposables.push(ctrl);

        const vsRootUri = vscode.Uri.parse(rootUri);
        await ctrl.applyPytestBddCollectionReport(vsRootUri, buildOutlineReport(20, 'gen1'));
        assert.strictEqual(ctrl.getInternalResourceCounts().pytestBddCollectionReportsByRoot, 1);
        assert.strictEqual(ctrl.getInternalResourceCounts().pytestBddCollectionIndexByRoot, 1);

        await ctrl.applyPytestBddCollectionReport(vsRootUri, buildOutlineReport(20, 'gen2'));
        assert.strictEqual(ctrl.getInternalResourceCounts().pytestBddCollectionIndexByRoot, 1);
        assert.strictEqual(ctrl.getPytestBddCollectionReport(vsRootUri)?.collectionId, 'idx-gen2-20');

        ctrl.removeUnderRoot(vsRootUri);
        assert.strictEqual(ctrl.getInternalResourceCounts().pytestBddCollectionReportsByRoot, 0);
        assert.strictEqual(ctrl.getInternalResourceCounts().pytestBddCollectionIndexByRoot, 0, 'Removing root must release its collection index');
    });
});
