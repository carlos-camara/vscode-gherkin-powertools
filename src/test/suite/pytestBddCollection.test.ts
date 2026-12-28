import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    PYTEST_COLLECTOR_PLUGIN_MODULE,
    PytestBddTestCollectionAdapter,
    buildPytestCollectionArgv,
    collectPytestBddScenarios,
    normalizePytestBddCollectionPayload,
    resolveBundledPytestCollectorPath
} from '../../frameworks/pytestBddCollection';

const REPO_ROOT = path.resolve(__dirname, '../../../');
const PYTEST_BDD_FIXTURE_ROOT = path.join(
    REPO_ROOT,
    'src',
    'test',
    'fixtures',
    'python-bdd',
    'pytest_bdd_project'
);

interface LocalPytestProbe {
    readonly pythonExe?: string;
    readonly hasPytest: boolean;
    readonly hasPytestBdd: boolean;
}

function probeLocalPytest(): LocalPytestProbe {
    for (const candidate of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
        const res = cp.spawnSync(
            candidate,
            [
                '-c',
                'import importlib.util, json; print(json.dumps({"pytest": importlib.util.find_spec("pytest") is not None, "pytest_bdd": importlib.util.find_spec("pytest_bdd") is not None}))'
            ],
            {
                encoding: 'utf8',
                shell: false,
                env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
            }
        );
        if (res.status === 0 && res.stdout.trim()) {
            try {
                const parsed = JSON.parse(res.stdout.trim()) as { pytest?: boolean; pytest_bdd?: boolean };
                return {
                    pythonExe: candidate,
                    hasPytest: Boolean(parsed.pytest),
                    hasPytestBdd: Boolean(parsed.pytest_bdd)
                };
            } catch {
                // Continue probing
            }
        }
    }
    return { hasPytest: false, hasPytestBdd: false };
}

suite('Trusted pytest-bdd Collection Bridge', () => {
    const tempDirs: string[] = [];
    const localProbe = probeLocalPytest();

    function makeTempProject(prefix: string): string {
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

    teardown(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            try {
                fs.rmSync(dir, { recursive: true, force: true });
            } catch {
                // Ignore transient Windows cleanup locks
            }
        }
    });

    // -----------------------------------------------------------------------
    // 1. Trust Enforcement, Virtual Host Gate & Argv Validation (`SEC-001`, `SEC-005`)
    // -----------------------------------------------------------------------

    test('enforces Workspace Trust and virtual-host boundaries with zero process spawns', async () => {
        let spawnCount = 0;
        const fakeSpawn = (() => {
            spawnCount++;
            throw new Error('spawn must not be called when untrusted or virtual');
        }) as unknown as typeof cp.spawn;

        const root = makeTempProject('gherkin-pytest-trust-');

        // 1. Explicit `trusted: false` refused immediately
        const untrustedFlag = await collectPytestBddScenarios({
            trusted: false,
            projectRootPath: root,
            projectRootUri: vscode.Uri.file(root),
            isWorkspaceTrustedOverride: true,
            spawnFn: fakeSpawn
        });
        assert.strictEqual(untrustedFlag.ok, false);
        assert.strictEqual(untrustedFlag.status, 'untrusted');
        assert.strictEqual(untrustedFlag.reasonCode, 'workspace_untrusted');
        assert.strictEqual(untrustedFlag.spawnedProcess, false);
        assert.strictEqual(spawnCount, 0);

        // 2. Restricted Mode (`isWorkspaceTrustedOverride: false`) refused even if caller passed `trusted: true`
        const restrictedMode = await collectPytestBddScenarios({
            trusted: true,
            projectRootPath: root,
            projectRootUri: vscode.Uri.file(root),
            isWorkspaceTrustedOverride: false,
            spawnFn: fakeSpawn
        });
        assert.strictEqual(restrictedMode.ok, false);
        assert.strictEqual(restrictedMode.status, 'untrusted');
        assert.strictEqual(restrictedMode.reasonCode, 'workspace_untrusted');
        assert.strictEqual(restrictedMode.spawnedProcess, false);
        assert.strictEqual(spawnCount, 0);

        // 3. Virtual workspace refused without spawning
        const virtualRes = await collectPytestBddScenarios({
            trusted: true,
            projectRootUri: vscode.Uri.parse('vscode-vfs://github/owner/repo'),
            isWorkspaceTrustedOverride: true,
            spawnFn: fakeSpawn
        });
        assert.strictEqual(virtualRes.ok, false);
        assert.strictEqual(virtualRes.status, 'unavailable_host');
        assert.strictEqual(virtualRes.reasonCode, 'virtual_workspace');
        assert.strictEqual(virtualRes.spawnedProcess, false);
        assert.strictEqual(spawnCount, 0);

        // 4. TestCollectionContract adapter returns unsupportedResult when untrusted
        const adapter = new PytestBddTestCollectionAdapter({ spawnFn: fakeSpawn });
        const contractRes = await adapter.collectRunnableCases({
            workspaceRootCanonicalUri: vscode.Uri.file(root).toString(),
            trusted: false
        });
        assert.strictEqual(contractRes.kind, 'unsupported');
        assert.strictEqual(spawnCount, 0);
    });

    test('validates pytest collection argv, resolves bundled collector plugin, and rejects collector unloading or NUL bytes', () => {
        const pluginPath = resolveBundledPytestCollectorPath(REPO_ROOT);
        assert.ok(pluginPath && fs.existsSync(pluginPath), 'Bundled vscode_pytest_bdd_collector.py must exist');

        // Normal argv deduplicates --collect-only and injects -p vscode_pytest_bdd_collector and -c
        const good = buildPytestCollectionArgv({
            configFile: 'pytest.ini',
            additionalArguments: ['--collect-only', '-k', 'smoke', '-m', 'not slow'],
            targetPaths: ['tests/test_bdd.py']
        });
        assert.strictEqual(good.ok, true);
        if (good.ok) {
            assert.deepStrictEqual(good.args, [
                '--collect-only',
                '--no-header',
                '-p',
                PYTEST_COLLECTOR_PLUGIN_MODULE,
                '-c',
                'pytest.ini',
                '-k',
                'smoke',
                '-m',
                'not slow',
                '--',
                'tests/test_bdd.py'
            ]);
        }

        // Rejects attempts to disable our required collector plugin
        const blockedPlugin = buildPytestCollectionArgv({
            additionalArguments: ['-p', `no:${PYTEST_COLLECTOR_PLUGIN_MODULE}`]
        });
        assert.strictEqual(blockedPlugin.ok, false);

        // Rejects NUL bytes / control injection in argv
        const badArgv = buildPytestCollectionArgv({
            additionalArguments: ['-k', 'foo\0bar']
        });
        assert.strictEqual(badArgv.ok, false);
    });

    test('normalizes raw payloads with duplicate scenario names, custom IDs, unresolved dynamic metadata, and redacts secrets in errors', () => {
        const rootPath = path.join(os.tmpdir(), 'gpt-norm-test');
        const rootUri = vscode.Uri.file(rootPath).toString();
        const featPath = path.join(rootPath, 'features', 'dup.feature');
        const modPath = path.join(rootPath, 'tests', 'test_dup.py');

        const normalized = normalizePytestBddCollectionPayload(
            {
                schemaVersion: 1,
                exitStatus: 0,
                rootPath,
                pytestVersion: '9.2.0',
                pytestBddVersion: '9.0.1',
                ordinaryPytestItemCount: 3,
                deselectedBddCount: 1,
                deselectedOrdinaryCount: 2,
                deselectedBddNodeIds: ['tests/test_dup.py::test_filtered_out'],
                collectionErrors: [
                    {
                        nodeid: 'tests/broken/conftest.py',
                        message: 'RuntimeError: Authorization: Bearer sk-1234567890abcdef failed'
                    }
                ],
                bddItems: [
                    {
                        nodeid: 'tests/test_dup.py::test_shared_first[custom-a]',
                        modulePath: modPath,
                        functionName: 'test_shared_first',
                        functionLine: 10,
                        featurePath: featPath,
                        scenarioName: 'Shared name',
                        scenarioLine: 4,
                        isOutline: false,
                        tags: ['smoke'],
                        markers: ['smoke'],
                        callspecId: 'custom-a',
                        nonExampleParamNames: ['execution_mode'],
                        dynamicMetadataUnresolved: false,
                        unresolvedReasons: []
                    },
                    {
                        nodeid: 'tests/test_dup.py::test_shared_second[custom-b]',
                        modulePath: modPath,
                        functionName: 'test_shared_second',
                        functionLine: 18,
                        featurePath: featPath,
                        scenarioName: 'Shared name',
                        scenarioLine: 12,
                        isOutline: false,
                        tags: ['smoke'],
                        markers: ['smoke'],
                        callspecId: 'custom-b',
                        nonExampleParamNames: ['execution_mode'],
                        dynamicMetadataUnresolved: false,
                        unresolvedReasons: []
                    },
                    {
                        nodeid: 'tests/test_dup.py::test_dynamic_unresolved',
                        modulePath: modPath,
                        functionName: 'test_dynamic_unresolved',
                        functionLine: 25,
                        featurePath: null,
                        scenarioName: null,
                        scenarioLine: null,
                        isOutline: true,
                        dynamicMetadataUnresolved: true,
                        unresolvedReasons: ['feature_path_unavailable', 'scenario_name_unavailable']
                    }
                ]
            },
            {
                projectRootPath: rootPath,
                projectRootCanonicalUri: rootUri
            }
        );

        assert.strictEqual(normalized.ok, true);
        if (!normalized.ok) {
            return;
        }
        const rep = normalized.report;
        assert.strictEqual(rep.items.length, 3);
        assert.strictEqual(rep.ordinaryPytestItemCount, 3);
        assert.strictEqual(rep.inventory.excludedNonBddCount, 3);
        assert.strictEqual(rep.inventory.cases.length, 2, 'Unresolved item without feature/scenario stays out of resolved inventory cases');
        assert.strictEqual(rep.unresolvedItemCount, 1);

        // Duplicate scenario names at lines 4 and 12 receive distinct ordinals and distinct LogicalCaseIds
        assert.strictEqual(rep.items[0].scenarioIdentity?.scenarioOrdinal, 0);
        assert.strictEqual(rep.items[1].scenarioIdentity?.scenarioOrdinal, 1);
        assert.notStrictEqual(rep.items[0].logicalCase?.id, rep.items[1].logicalCase?.id);

        // Exact CollectionIdentityMap nodeid resolution preserves custom IDs without display-name guessing
        const resolvedA = rep.identityMap.resolveRuntimeNodeId('tests/test_dup.py::test_shared_first[custom-a]');
        assert.strictEqual(resolvedA.status, 'resolved');
        if (resolvedA.status === 'resolved') {
            assert.strictEqual(resolvedA.collectionNode.customParameterId, 'custom-a');
        }
        const unknownNode = rep.identityMap.resolveRuntimeNodeId('tests/test_dup.py::nonexistent');
        assert.strictEqual(unknownNode.status, 'unresolved');

        // Sensitive token in collection error message is redacted (`SEC-006`)
        assert.ok(!rep.collectionErrors[0].message.includes('sk-1234567890abcdef'));
        assert.ok(rep.collectionErrors[0].message.includes('<redacted>'));
    });

    // -----------------------------------------------------------------------
    // 2. Real `python -m pytest --collect-only` Integration Tests
    // -----------------------------------------------------------------------

    test('real pytest collection separates ordinary tests from BDD items, preserves custom IDs, and handles deselection', async function () {
        this.timeout(25000);
        if (!localProbe.pythonExe || !localProbe.hasPytest) {
            // Pure fallback check when pytest is absent from host environment
            const badSchema = normalizePytestBddCollectionPayload(
                { schemaVersion: 99, bddItems: [] },
                { projectRootPath: REPO_ROOT, projectRootCanonicalUri: vscode.Uri.file(REPO_ROOT).toString() }
            );
            assert.strictEqual(badSchema.ok, false);
            return;
        }

        const root = makeTempProject('gherkin-pytest-collect-real-');
        const featPath = writeFile(
            root,
            'features/checkout.feature',
            [
                'Feature: Checkout',
                '  @smoke',
                '  Scenario: Apply promo code',
                '    Given a cart',
                '  Scenario Outline: Tier discounts',
                '    Given tier <tier>',
                '    Examples:',
                '      | tier |',
                '      | gold |',
                ''
            ].join('\n')
        );

        // Ordinary pytest sentinel (must NEVER be listed as BDD)
        writeFile(
            root,
            'tests/test_ordinary_sentinel.py',
            [
                'import pytest',
                '',
                'def test_plain_unit_sentinel():',
                '    assert 1 + 1 == 2',
                '',
                '@pytest.mark.parametrize("x", [1, 2], ids=["one", "two"])',
                'def test_plain_parametrized(x):',
                '    assert x > 0',
                ''
            ].join('\n')
        );

        // BDD-bound tests using real pytest hooks + custom IDs + outline example + unresolved dynamic item
        writeFile(
            root,
            'tests/test_bdd_suite.py',
            [
                'from types import SimpleNamespace',
                'import pytest',
                '',
                `FEATURE_FILE = r"${featPath}"`,
                'FEATURE = SimpleNamespace(filename=FEATURE_FILE, rel_filename="features/checkout.feature", name="Checkout", tags={"feature_tag"})',
                '',
                '@pytest.mark.smoke',
                '@pytest.mark.parametrize("mode", ["fast", "strict"], ids=["custom-fast", "custom-strict"])',
                'def test_apply_promo(mode):',
                '    pass',
                '',
                'test_apply_promo.__scenario__ = SimpleNamespace(',
                '    feature=FEATURE,',
                '    name="Apply promo code",',
                '    line_number=3,',
                '    templated=False,',
                '    tags={"smoke"},',
                ')',
                '',
                '@pytest.mark.xfail(reason="known bug", strict=True)',
                '@pytest.mark.parametrize("_pytest_bdd_example", [{"tier": "gold"}], ids=["gold-row"])',
                'def test_tier_discounts(_pytest_bdd_example):',
                '    pass',
                '',
                'test_tier_discounts.__scenario__ = SimpleNamespace(',
                '    feature=FEATURE,',
                '    name="Tier discounts",',
                '    line_number=5,',
                '    templated=True,',
                '    tags=set(),',
                ')',
                '',
                '@pytest.mark.parametrize("_pytest_bdd_example", [{"dyn": "val"}])',
                'def test_dynamic_missing_scenario(_pytest_bdd_example):',
                '    pass',
                ''
            ].join('\n')
        );

        // 1. Full collection
        const full = await collectPytestBddScenarios({
            trusted: true,
            trigger: 'explicit_command',
            projectRootPath: root,
            projectRootUri: vscode.Uri.file(root),
            explicitInterpreter: localProbe.pythonExe,
            extensionPath: REPO_ROOT,
            isWorkspaceTrustedOverride: true
        });

        assert.strictEqual(full.ok, true, `Expected ok collection, got: ${full.message}\n${full.stderr ?? ''}`);
        assert.strictEqual(full.status, 'ok');
        assert.strictEqual(full.exitCode, 0);
        assert.ok(full.report);

        // Ordinary pytest tests (1 + 2 parametrized = 3) are completely excluded from BDD items!
        assert.strictEqual(full.report.ordinaryPytestItemCount, 3);
        assert.strictEqual(full.report.inventory.excludedNonBddCount, 3);
        assert.ok(
            full.report.items.every(i => !i.nodeid.includes('test_ordinary_sentinel.py')),
            'Ordinary pytest sentinel must NEVER appear in BDD items'
        );

        // 2 custom-id items + 1 outline item + 1 unresolved dynamic item = 4 BDD items
        assert.strictEqual(full.report.items.length, 4);
        const fastItem = full.report.items.find(i => i.callspecId === 'custom-fast');
        const strictItem = full.report.items.find(i => i.callspecId === 'custom-strict');
        const outlineItem = full.report.items.find(i => i.callspecId === 'gold-row');
        const dynamicItem = full.report.items.find(i => i.nodeid.includes('test_dynamic_missing_scenario'));

        assert.ok(fastItem && strictItem, 'Custom parameter IDs must be captured');
        assert.strictEqual(fastItem.scenarioName, 'Apply promo code');
        assert.strictEqual(fastItem.scenarioLine, 3);
        assert.deepStrictEqual(fastItem.nonExampleParamNames, ['mode']);
        assert.ok(fastItem.tags.includes('smoke') && fastItem.tags.includes('feature_tag'));

        assert.ok(outlineItem);
        assert.strictEqual(outlineItem.isOutline, true);
        assert.deepStrictEqual(outlineItem.exampleParams, { tier: 'gold' });
        assert.strictEqual(outlineItem.xfailReason, 'known bug');
        assert.strictEqual(outlineItem.xfailStrict, true);

        assert.ok(dynamicItem);
        assert.strictEqual(dynamicItem.dynamicMetadataUnresolved, true);
        assert.ok(dynamicItem.unresolvedReasons.includes('feature_path_unavailable'));

        // Exact identity map resolution
        const lookupFast = full.report.identityMap.resolveRuntimeNodeId(fastItem.nodeid);
        assert.strictEqual(lookupFast.status, 'resolved');

        // 2. Deselection with `-k custom-fast`
        const filtered = await collectPytestBddScenarios({
            trusted: true,
            trigger: 'explicit_command',
            projectRootPath: root,
            projectRootUri: vscode.Uri.file(root),
            explicitInterpreter: localProbe.pythonExe,
            additionalArguments: ['-k', 'custom-fast'],
            extensionPath: REPO_ROOT,
            isWorkspaceTrustedOverride: true
        });
        assert.strictEqual(filtered.ok, true);
        assert.ok(filtered.report);
        assert.strictEqual(filtered.report.items.length, 1);
        assert.strictEqual(filtered.report.items[0].callspecId, 'custom-fast');
        assert.strictEqual(filtered.report.deselectedBddCount, 3);
        assert.strictEqual(filtered.report.deselectedOrdinaryCount, 3);

        // 3. No tests collected (`exitCode === 5`) handled cleanly without error
        const empty = await collectPytestBddScenarios({
            trusted: true,
            trigger: 'explicit_command',
            projectRootPath: root,
            projectRootUri: vscode.Uri.file(root),
            explicitInterpreter: localProbe.pythonExe,
            additionalArguments: ['-k', 'definitely_matches_nothing_xyz'],
            extensionPath: REPO_ROOT,
            isWorkspaceTrustedOverride: true
        });
        assert.strictEqual(empty.ok, true);
        assert.strictEqual(empty.status, 'ok');
        assert.strictEqual(empty.reasonCode, 'no_tests_collected');
        assert.strictEqual(empty.exitCode, 5);
        assert.strictEqual(empty.report?.items.length, 0);
    });

    test('handles broken conftest.py collection errors, timeouts, cancellation, and missing interpreter cleanly', async function () {
        this.timeout(25000);
        const root = makeTempProject('gherkin-pytest-errors-');

        // 1. Pre-cancelled token spawns zero processes
        const cancelSrc = new vscode.CancellationTokenSource();
        cancelSrc.cancel();
        const cancelled = await collectPytestBddScenarios({
            trusted: true,
            projectRootPath: root,
            projectRootUri: vscode.Uri.file(root),
            explicitInterpreter: localProbe.pythonExe || 'python',
            extensionPath: REPO_ROOT,
            token: cancelSrc.token,
            isWorkspaceTrustedOverride: true
        });
        cancelSrc.dispose();
        assert.strictEqual(cancelled.ok, false);
        assert.strictEqual(cancelled.status, 'cancelled');
        assert.strictEqual(cancelled.spawnedProcess, false);

        // 2. Non-existent explicit interpreter fails fast with startup_error
        const missingInterp = await collectPytestBddScenarios({
            trusted: true,
            projectRootPath: root,
            projectRootUri: vscode.Uri.file(root),
            explicitInterpreter: path.join(root, 'does_not_exist_python.exe'),
            extensionPath: REPO_ROOT,
            isWorkspaceTrustedOverride: true
        });
        assert.strictEqual(missingInterp.ok, false);
        assert.strictEqual(missingInterp.status, 'startup_error');
        assert.strictEqual(missingInterp.spawnedProcess, false);

        if (!localProbe.pythonExe || !localProbe.hasPytest) {
            return;
        }

        // 3. Broken nested conftest.py produces structured collectionErrors alongside healthy BDD module
        const featPath = writeFile(root, 'features/ok.feature', 'Feature: OK\n  Scenario: Healthy\n    Given ok\n');
        writeFile(
            root,
            'tests/healthy/test_ok.py',
            [
                'from types import SimpleNamespace',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", rel_filename="features/ok.feature", name="OK", tags=set())`,
                'def test_healthy():',
                '    pass',
                'test_healthy.__scenario__ = SimpleNamespace(feature=FEATURE, name="Healthy", line_number=2, templated=False, tags=set())',
                ''
            ].join('\n')
        );
        writeFile(
            root,
            'tests/broken/conftest.py',
            'raise RuntimeError("intentional broken conftest boom")\n'
        );
        writeFile(root, 'tests/broken/test_never.py', 'def test_never():\n    pass\n');

        const brokenRes = await collectPytestBddScenarios({
            trusted: true,
            trigger: 'explicit_command',
            projectRootPath: root,
            projectRootUri: vscode.Uri.file(root),
            explicitInterpreter: localProbe.pythonExe,
            extensionPath: REPO_ROOT,
            isWorkspaceTrustedOverride: true
        });
        assert.strictEqual(brokenRes.ok, false);
        assert.strictEqual(brokenRes.status, 'partial_with_errors');
        assert.strictEqual(brokenRes.reasonCode, 'partial_collection_errors');
        assert.ok(brokenRes.report);
        assert.strictEqual(brokenRes.report.items.length, 1);
        assert.strictEqual(brokenRes.report.items[0].scenarioName, 'Healthy');
        assert.ok(brokenRes.report.collectionErrors.length >= 1);
        assert.ok(
            brokenRes.report.collectionErrors.some(e => e.message.includes('intentional broken conftest boom')),
            `Expected broken conftest message, got: ${JSON.stringify(brokenRes.report.collectionErrors)}`
        );

        // 4. Collection timeout terminates slow hanging import cleanly
        const slowRoot = makeTempProject('gherkin-pytest-timeout-');
        writeFile(
            slowRoot,
            'tests/test_hang.py',
            'import time\ntime.sleep(15)\ndef test_never_reached():\n    pass\n'
        );
        const timedOut = await collectPytestBddScenarios({
            trusted: true,
            trigger: 'explicit_command',
            projectRootPath: slowRoot,
            projectRootUri: vscode.Uri.file(slowRoot),
            explicitInterpreter: localProbe.pythonExe,
            extensionPath: REPO_ROOT,
            timeoutMs: 900,
            isWorkspaceTrustedOverride: true
        });
        assert.strictEqual(timedOut.ok, false);
        assert.strictEqual(timedOut.status, 'timeout');
        assert.strictEqual(timedOut.reasonCode, 'collection_timeout');
    });

    test('collects real committed pytest_bdd_project fixture when pytest-bdd is installed and excludes ordinary sentinel', async function () {
        this.timeout(25000);
        const adapter = new PytestBddTestCollectionAdapter({
            explicitInterpreter: localProbe.pythonExe,
            extensionPath: REPO_ROOT,
            isWorkspaceTrustedOverride: true
        });

        if (!localProbe.pythonExe || !localProbe.hasPytest || !localProbe.hasPytestBdd) {
            // Even without pytest-bdd installed, collecting against pytest_bdd_project must
            // fail cleanly with structured collection errors (never hang or list ordinary sentinel as BDD)
            if (localProbe.pythonExe && localProbe.hasPytest) {
                const probe = await collectPytestBddScenarios({
                    trusted: true,
                    projectRootPath: PYTEST_BDD_FIXTURE_ROOT,
                    projectRootUri: vscode.Uri.file(PYTEST_BDD_FIXTURE_ROOT),
                    explicitInterpreter: localProbe.pythonExe,
                    extensionPath: REPO_ROOT,
                    isWorkspaceTrustedOverride: true
                });
                assert.strictEqual(probe.ok, false);
                assert.ok(probe.report);
                assert.strictEqual(probe.report.items.length, 0);
                assert.strictEqual(probe.report.ordinaryPytestItemCount, 1);
                assert.ok(probe.report.collectionErrors.length >= 1);
            }
            return;
        }

        const res = await adapter.collectRunnableCases({
            workspaceRootCanonicalUri: vscode.Uri.file(PYTEST_BDD_FIXTURE_ROOT).toString(),
            trusted: true
        });
        assert.strictEqual(res.kind, 'ok', `Expected ok collection on pytest_bdd_project, got: ${JSON.stringify(res)}`);
        if (res.kind === 'ok') {
            assert.ok(res.value.cases.length >= 10, `Expected >= 10 BDD cases, got ${res.value.cases.length}`);
            assert.strictEqual(res.value.excludedNonBddCount, 1, 'Ordinary pytest sentinel must be excluded');
            assert.ok(
                res.value.cases.every(c => !c.id.includes('test_ordinary_sentinel.py')),
                'Ordinary sentinel must never appear in runnable BDD cases'
            );
        }
    });
});
