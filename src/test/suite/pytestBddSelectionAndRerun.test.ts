import * as assert from 'assert';
import * as cp from 'child_process';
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
    buildOutlineRowValueKey,
    inspectPytestUserFilters,
    resolvePytestBddRowItems,
    resolvePytestBddSelectionPlan
} from '../../frameworks/pytestBddSelection';
import { buildPytestBddBindingGraph } from '../../frameworks/pytestBddBindings';
import { classifyPytestBddScenarioOrExampleForTree } from '../../frameworks/testExplorerMetadata';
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
                exampleParams: { name: 'alpha', val: '1' },
                nonExampleParamNames: ['env']
            }),
            makeCollectedItem({
                nodeid: 'tests/test_outline.py::test_outline[alpha-1-prod-r1]',
                callspecId: 'alpha-1-prod-r1',
                exampleParams: { name: 'alpha', val: '1' },
                nonExampleParamNames: ['env']
            }),
            makeCollectedItem({
                nodeid: 'tests/test_outline.py::test_outline[beta-2-dev]',
                callspecId: 'beta-2-dev',
                exampleParams: { name: 'beta', val: '2' },
                nonExampleParamNames: ['env']
            }),
            makeCollectedItem({
                nodeid: 'tests/test_outline.py::test_outline[beta-2-prod]',
                callspecId: 'beta-2-prod',
                exampleParams: { name: 'beta', val: '2' },
                nonExampleParamNames: ['env']
            }),
            makeCollectedItem({
                nodeid: 'tests/test_outline.py::test_outline[alpha-1-dev-r2]',
                callspecId: 'alpha-1-dev-r2',
                exampleParams: { name: 'alpha', val: '1' },
                nonExampleParamNames: ['env']
            }),
            makeCollectedItem({
                nodeid: 'tests/test_outline.py::test_outline[alpha-1-prod-r2]',
                callspecId: 'alpha-1-prod-r2',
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
        if (!localProbe.pythonExe || !localProbe.hasPytest) {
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
        if (!localProbe.pythonExe || !localProbe.hasPytest) {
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
});
