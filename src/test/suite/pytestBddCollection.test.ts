import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    PYTEST_COLLECTOR_PLUGIN_MODULE,
    PytestBddCollectionOptions,
    PytestBddCollectionReport,
    PytestBddCollectionResult,
    PytestBddTestCollectionAdapter,
    buildPytestCollectionArgv,
    collectPytestBddScenarios,
    normalizePytestBddCollectionPayload,
    resolveBundledPytestCollectorPath
} from '../../frameworks/pytestBddCollection';
import { buildPytestBddBindingGraph } from '../../frameworks/pytestBddBindings';
import { resolvePytestBddRowItems } from '../../frameworks/pytestBddSelection';
import { classifyPytestBddScenarioOrExampleForTree } from '../../frameworks/testExplorerMetadata';
import { ConfigurationService } from '../../configuration';
import { WorkspaceEventBus } from '../../eventBus';
import { featureDiscoveryService } from '../../featureDiscovery';
import { PytestBddEditorIntelligenceService } from '../../frameworks/pytestBddEditorService';
import { GherkinTestController } from '../../testController';
import { canonicalizeResourceUri } from '../../utils/uriCanonicalizer';
import { ResourceIdentity } from '../../utils/resourceIdentity';

import { ensureLocalPytestAvailable, probeLocalPytest } from './helpers/pytestProbe';

const REPO_ROOT = path.resolve(__dirname, '../../../');
const PYTEST_BDD_FIXTURE_ROOT = path.join(
    REPO_ROOT,
    'src',
    'test',
    'fixtures',
    'python-bdd',
    'pytest_bdd_project'
);

suite('Trusted pytest-bdd Collection Bridge', () => {
    const tempDirs: string[] = [];
    const localProbe = probeLocalPytest();

    function makeTempProject(prefix: string): string {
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
    // 1. Trust Enforcement, Virtual Host Gate & Argv Validation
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

        // Sensitive token in collection error message is redacted
        assert.ok(!rep.collectionErrors[0].message.includes('sk-1234567890abcdef'));
        assert.ok(rep.collectionErrors[0].message.includes('<redacted>'));
    });

    // -----------------------------------------------------------------------
    // 2. Real `python -m pytest --collect-only` Integration Tests
    // -----------------------------------------------------------------------

    test('real pytest collection separates ordinary tests from BDD items, preserves custom IDs, and handles deselection', async function () {
        this.timeout(25000);
        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytestBddCollection' })) {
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

        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytestBddCollection' })) {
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

        if (!ensureLocalPytestAvailable(localProbe, { requirePytestBdd: true, context: 'pytestBddCollection fixture' })) {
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

    test('propagates explicit truncation metadata for 49/50/51 columns and 499/500/501-char cells, uses reliable exampleIndex when present, and handles legacy reports safely', async function () {
        this.timeout(30000);

        const root = makeTempProject('gherkin-pytest-trunc-');
        const rootUri = vscode.Uri.file(root);
        const rootCanon = canonicalizeResourceUri(rootUri.toString());
        const featPath = path.join(root, 'features', 'wide.feature');
        const featCanon = canonicalizeResourceUri(vscode.Uri.file(featPath).toString());
        const pyPath = path.join(root, 'tests', 'test_wide.py');
        const shared500 = 'x'.repeat(500);
        const cols51 = ['a', ...Array.from({ length: 50 }, (_, i) => `c${i}`)]; // a, c0..c49 (51 cols)
        const vals51Row0 = ['X', ...Array.from({ length: 49 }, (_, i) => String(i)), 'FIRST'];
        const vals51Row1 = ['X', ...Array.from({ length: 49 }, (_, i) => String(i)), 'SECOND'];
        const legacyFirst50: Record<string, string> = {};
        for (let i = 0; i < 50; i++) {
            legacyFirst50[cols51[i]] = vals51Row0[i];
        }

        // 1. Legacy previous-version report (schemaVersion 1 WITHOUT exampleParamsTruncated / exampleIndex):
        //    a) Two 501-char cells sharing their first 500 chars -> consumer infers truncation and disables only row run
        const legacy501Normalized = normalizePytestBddCollectionPayload(
            {
                schemaVersion: 1,
                exitStatus: 0,
                rootPath: root,
                ordinaryPytestItemCount: 0,
                deselectedBddCount: 0,
                deselectedOrdinaryCount: 0,
                bddItems: [
                    {
                        nodeid: 'tests/test_wide.py::test_long[row0]',
                        modulePath: pyPath,
                        moduleRelPath: 'tests/test_wide.py',
                        functionName: 'test_long',
                        featurePath: featPath,
                        featureRelPath: 'features/wide.feature',
                        featureName: 'Wide',
                        scenarioName: 'Long cells',
                        scenarioLine: 2,
                        isOutline: true,
                        callspecId: 'row0',
                        exampleParams: { payload: `${shared500}... [truncated]` },
                        nonExampleParamNames: []
                    },
                    {
                        nodeid: 'tests/test_wide.py::test_long[row1]',
                        modulePath: pyPath,
                        moduleRelPath: 'tests/test_wide.py',
                        functionName: 'test_long',
                        featurePath: featPath,
                        featureRelPath: 'features/wide.feature',
                        featureName: 'Wide',
                        scenarioName: 'Long cells',
                        scenarioLine: 2,
                        isOutline: true,
                        callspecId: 'row1',
                        exampleParams: { payload: `${shared500}... [truncated]` },
                        nonExampleParamNames: []
                    }
                ]
            },
            { projectRootPath: root, projectRootCanonicalUri: rootCanon, collectionId: 'col-legacy-501' }
        );
        assert.strictEqual(legacy501Normalized.ok, true);
        if (legacy501Normalized.ok) {
            const rep = legacy501Normalized.report;
            assert.strictEqual(rep.items[0].exampleParamsTruncated, true, 'Legacy "... [truncated]" value must be flagged truncated');
            assert.strictEqual(rep.items[0].exampleParamsTruncation?.valuesTruncated, true);
            assert.strictEqual(rep.items[0].exampleParamsTruncation?.inferredFromLegacyPayload, true);
            assert.deepStrictEqual(rep.items[0].exampleParamsTruncation?.truncatedValueColumns, ['payload']);

            const rowRes = resolvePytestBddRowItems(rep.items, {
                columns: ['payload'],
                values: [`${shared500}A`],
                rowIndexInOutline: 0,
                totalOutlineRows: 2
            });
            assert.strictEqual(rowRes.status, 'ambiguous', 'Legacy truncated 501-char rows without exampleIndex must be ambiguous');
            assert.deepStrictEqual(rowRes.items, []);
            assert.ok(/truncat|500/i.test(rowRes.reason ?? ''), `Expected truncation reason, got: ${rowRes.reason}`);

            const emptyGraph = buildPytestBddBindingGraph({ projectRootUri: rootCanon, features: [], modules: [] });
            const rowTree = classifyPytestBddScenarioOrExampleForTree({
                kind: 'example',
                featureCanonicalUri: featCanon,
                projectRootCanonicalUri: rootCanon,
                scenarioName: 'Long cells',
                scenarioLine: 2,
                scenarioOrdinal: 0,
                bindingGraph: emptyGraph,
                collectionReport: rep,
                exampleRow: { columns: ['payload'], values: [`${shared500}A`], rowIndexInOutline: 0, totalOutlineRows: 2 }
            });
            assert.strictEqual(rowTree.metadata.runnable, false, 'Imprecise truncated row must be non-runnable');
            assert.ok(/truncat|500/i.test(rowTree.metadata.nonRunnableReason ?? ''));

            const outlineTree = classifyPytestBddScenarioOrExampleForTree({
                kind: 'outline',
                featureCanonicalUri: featCanon,
                projectRootCanonicalUri: rootCanon,
                scenarioName: 'Long cells',
                scenarioLine: 2,
                scenarioOrdinal: 0,
                bindingGraph: emptyGraph,
                collectionReport: rep
            });
            assert.strictEqual(outlineTree.metadata.runnable, true, 'Parent Scenario Outline must stay runnable when only row precision is lost');
            assert.strictEqual(outlineTree.metadata.collectedNodeIds.length, 2);
        }

        //    b) Legacy 51-column report (old collector silently capped at 50 keys with no truncation field)
        const legacy51Normalized = normalizePytestBddCollectionPayload(
            {
                schemaVersion: 1,
                exitStatus: 0,
                rootPath: root,
                ordinaryPytestItemCount: 0,
                deselectedBddCount: 0,
                deselectedOrdinaryCount: 0,
                bddItems: [
                    {
                        nodeid: 'tests/test_wide.py::test_51[r0]',
                        modulePath: pyPath,
                        functionName: 'test_51',
                        featurePath: featPath,
                        scenarioName: 'Wide 51',
                        scenarioLine: 10,
                        isOutline: true,
                        exampleParams: { ...legacyFirst50 },
                        nonExampleParamNames: []
                    },
                    {
                        nodeid: 'tests/test_wide.py::test_51[r1]',
                        modulePath: pyPath,
                        functionName: 'test_51',
                        featurePath: featPath,
                        scenarioName: 'Wide 51',
                        scenarioLine: 10,
                        isOutline: true,
                        exampleParams: { ...legacyFirst50 },
                        nonExampleParamNames: []
                    }
                ]
            },
            { projectRootPath: root, projectRootCanonicalUri: rootCanon, collectionId: 'col-legacy-51' }
        );
        assert.strictEqual(legacy51Normalized.ok, true);
        if (legacy51Normalized.ok) {
            const row51Legacy = resolvePytestBddRowItems(legacy51Normalized.report.items, {
                columns: cols51,
                values: vals51Row0,
                rowIndexInOutline: 0,
                totalOutlineRows: 2
            });
            assert.strictEqual(row51Legacy.status, 'ambiguous', 'Legacy 50-key capped item for 51-col outline must be ambiguous');
            assert.deepStrictEqual(row51Legacy.items, []);
            assert.ok(/50|column|truncat/i.test(row51Legacy.reason ?? ''), `Expected 50-column truncation reason, got: ${row51Legacy.reason}`);
        }

        //    c) Explicit exampleParamsTruncated=false in new report avoids false positives on literal "... [truncated]" text
        const literalSuffixRes = normalizePytestBddCollectionPayload(
            {
                schemaVersion: 1,
                exitStatus: 0,
                rootPath: root,
                ordinaryPytestItemCount: 0,
                deselectedBddCount: 0,
                deselectedOrdinaryCount: 0,
                bddItems: [
                    {
                        nodeid: 'tests/test_wide.py::test_lit[0]',
                        modulePath: pyPath,
                        functionName: 'test_lit',
                        featurePath: featPath,
                        scenarioName: 'Literal',
                        scenarioLine: 20,
                        isOutline: true,
                        exampleParams: { msg: 'hello... [truncated]' },
                        exampleParamsTruncated: false,
                        nonExampleParamNames: []
                    }
                ]
            },
            { projectRootPath: root, projectRootCanonicalUri: rootCanon, collectionId: 'col-literal' }
        );
        assert.strictEqual(literalSuffixRes.ok, true);
        if (literalSuffixRes.ok) {
            assert.strictEqual(literalSuffixRes.report.items[0].exampleParamsTruncated, false);
        }

        // 2. Real Python collector tests for 49/50/51 columns and 499/500/501-character values
        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytestBddCollection truncation bounds' })) {
            return;
        }

        writeFile(root, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');
        writeFile(root, 'features/wide.feature', 'Feature: Wide\n  Scenario Outline: Boundaries\n    Given <a>\n');
        writeFile(
            root,
            'tests/test_wide.py',
            [
                'from types import SimpleNamespace',
                'import pytest',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", rel_filename="features/wide.feature", name="Wide", tags=set())`,
                '',
                'def _make_row(n_cols, last_val):',
                '    d = {"a": "X"}',
                '    for i in range(n_cols - 2):',
                '        d[f"c{i}"] = str(i)',
                '    d[f"c{n_cols - 2}"] = last_val',
                '    return d',
                '',
                '@pytest.mark.parametrize("_pytest_bdd_example", [_make_row(49, "FIRST"), _make_row(49, "SECOND")], ids=["r0", "r1"])',
                'def test_cols_49(_pytest_bdd_example): pass',
                'test_cols_49.__scenario__ = SimpleNamespace(feature=FEATURE, name="Cols 49", line_number=2, templated=True, tags=set())',
                '',
                '@pytest.mark.parametrize("_pytest_bdd_example", [_make_row(50, "FIRST"), _make_row(50, "SECOND")], ids=["r0", "r1"])',
                'def test_cols_50(_pytest_bdd_example): pass',
                'test_cols_50.__scenario__ = SimpleNamespace(feature=FEATURE, name="Cols 50", line_number=10, templated=True, tags=set())',
                '',
                '@pytest.mark.parametrize("_pytest_bdd_example", [_make_row(51, "FIRST"), _make_row(51, "SECOND")], ids=["r0", "r1"])',
                'def test_cols_51(_pytest_bdd_example): pass',
                'test_cols_51.__scenario__ = SimpleNamespace(feature=FEATURE, name="Cols 51", line_number=20, templated=True, tags=set())',
                '',
                'P498 = "x" * 498',
                'P499 = "x" * 499',
                'P500 = "x" * 500',
                '@pytest.mark.parametrize("_pytest_bdd_example", [{"payload": P498 + "A"}, {"payload": P498 + "B"}], ids=["r0", "r1"])',
                'def test_len_499(_pytest_bdd_example): pass',
                'test_len_499.__scenario__ = SimpleNamespace(feature=FEATURE, name="Len 499", line_number=30, templated=True, tags=set())',
                '',
                '@pytest.mark.parametrize("_pytest_bdd_example", [{"payload": P499 + "A"}, {"payload": P499 + "B"}], ids=["r0", "r1"])',
                'def test_len_500(_pytest_bdd_example): pass',
                'test_len_500.__scenario__ = SimpleNamespace(feature=FEATURE, name="Len 500", line_number=40, templated=True, tags=set())',
                '',
                '@pytest.mark.parametrize("_pytest_bdd_example", [{"payload": P500 + "A"}, {"payload": P500 + "B"}], ids=["r0", "r1"])',
                'def test_len_501(_pytest_bdd_example): pass',
                'test_len_501.__scenario__ = SimpleNamespace(feature=FEATURE, name="Len 501", line_number=50, templated=True, tags=set())',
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
        const rep = colRes.report!;

        const byFn = (fn: string) => rep.items.filter(i => i.functionName === fn);

        // 49 and 50 columns: NOT truncated
        for (const [fn, expectedCols] of [['test_cols_49', 49], ['test_cols_50', 50]] as const) {
            const items = byFn(fn);
            assert.strictEqual(items.length, 2);
            for (const it of items) {
                assert.strictEqual(it.exampleParamsTruncated, false, `${fn} must not be truncated`);
                assert.strictEqual(it.exampleParamsTruncation, undefined);
                assert.strictEqual(Object.keys(it.exampleParams!).length, expectedCols);
            }
        }

        // 51 columns: explicitly truncated, collector stays bounded at 50 keys (c49 NOT dumped!)
        const items51 = byFn('test_cols_51');
        assert.strictEqual(items51.length, 2);
        for (const it of items51) {
            assert.strictEqual(it.exampleParamsTruncated, true, '51-column outline must set exampleParamsTruncated=true');
            assert.strictEqual(it.exampleParamsTruncation?.columnsTruncated, true);
            assert.strictEqual(it.exampleParamsTruncation?.totalColumnCount, 51);
            assert.strictEqual(it.exampleParamsTruncation?.retainedColumnCount, 50);
            assert.strictEqual(Object.keys(it.exampleParams!).length, 50, 'Collector must remain bounded at 50 columns');
            assert.strictEqual(Object.prototype.hasOwnProperty.call(it.exampleParams, 'c49'), false, 'Dropped column c49 must not be recorded');
        }

        // With verifiable exampleIndex from live collector, Row 0 resolves to ONLY r0 and Row 1 to ONLY r1
        const resolved51Row0 = resolvePytestBddRowItems(items51, {
            columns: cols51,
            values: vals51Row0,
            rowIndexInOutline: 0,
            totalOutlineRows: 2
        });
        assert.strictEqual(resolved51Row0.status, 'resolved');
        assert.deepStrictEqual(resolved51Row0.items.map(i => i.nodeid), ['tests/test_wide.py::test_cols_51[r0]']);

        const resolved51Row1 = resolvePytestBddRowItems(items51, {
            columns: cols51,
            values: vals51Row1,
            rowIndexInOutline: 1,
            totalOutlineRows: 2
        });
        assert.strictEqual(resolved51Row1.status, 'resolved');
        assert.deepStrictEqual(resolved51Row1.items.map(i => i.nodeid), ['tests/test_wide.py::test_cols_51[r1]']);

        // Without exampleIndex, 51-column truncated items MUST return ambiguous (never both nodeids!)
        const items51NoIdx = items51.map(i => ({ ...i, exampleIndex: undefined }));
        const amb51 = resolvePytestBddRowItems(items51NoIdx, {
            columns: cols51,
            values: vals51Row0,
            rowIndexInOutline: 0,
            totalOutlineRows: 2
        });
        assert.strictEqual(amb51.status, 'ambiguous');
        assert.deepStrictEqual(amb51.items, []);
        assert.ok(/51/.test(amb51.reason ?? '') && /50/.test(amb51.reason ?? ''), `Expected 51/50 truncation cause, got: ${amb51.reason}`);

        // 499 and 500 chars: NOT truncated
        for (const [fn, expectedLen] of [['test_len_499', 499], ['test_len_500', 500]] as const) {
            const items = byFn(fn);
            assert.strictEqual(items.length, 2);
            for (const it of items) {
                assert.strictEqual(it.exampleParamsTruncated, false, `${fn} must not be truncated`);
                assert.strictEqual(it.exampleParamsTruncation, undefined);
                assert.strictEqual(it.exampleParams!.payload.length, expectedLen);
            }
        }

        // 501 chars: explicitly truncated, collector stays bounded (500 + "... [truncated]"), char 501 NOT dumped!
        const items501 = byFn('test_len_501');
        assert.strictEqual(items501.length, 2);
        for (const it of items501) {
            assert.strictEqual(it.exampleParamsTruncated, true, '501-char cell must set exampleParamsTruncated=true');
            assert.strictEqual(it.exampleParamsTruncation?.valuesTruncated, true);
            assert.deepStrictEqual(it.exampleParamsTruncation?.truncatedValueColumns, ['payload']);
            assert.strictEqual(it.exampleParams!.payload, `${shared500}... [truncated]`);
        }

        // With verifiable exampleIndex, 501-char Row 0 resolves to ONLY r0 and Row 1 to ONLY r1
        const resolved501Row0 = resolvePytestBddRowItems(items501, {
            columns: ['payload'],
            values: [`${shared500}A`],
            rowIndexInOutline: 0,
            totalOutlineRows: 2
        });
        assert.strictEqual(resolved501Row0.status, 'resolved');
        assert.deepStrictEqual(resolved501Row0.items.map(i => i.nodeid), ['tests/test_wide.py::test_len_501[r0]']);

        const resolved501Row1 = resolvePytestBddRowItems(items501, {
            columns: ['payload'],
            values: [`${shared500}B`],
            rowIndexInOutline: 1,
            totalOutlineRows: 2
        });
        assert.strictEqual(resolved501Row1.status, 'resolved');
        assert.deepStrictEqual(resolved501Row1.items.map(i => i.nodeid), ['tests/test_wide.py::test_len_501[r1]']);

        // Without exampleIndex, 501-char truncated items MUST return ambiguous with explicit 500-char cause
        const items501NoIdx = items501.map(i => ({ ...i, exampleIndex: undefined }));
        const amb501 = resolvePytestBddRowItems(items501NoIdx, {
            columns: ['payload'],
            values: [`${shared500}A`],
            rowIndexInOutline: 0,
            totalOutlineRows: 2
        });
        assert.strictEqual(amb501.status, 'ambiguous');
        assert.deepStrictEqual(amb501.items, []);
        assert.ok(/500|payload/i.test(amb501.reason ?? ''), `Expected 500-char truncation cause, got: ${amb501.reason}`);

        // Report-level truncation count and warning reflect exactly the 4 truncated items (2 from 51-col + 2 from 501-char)
        assert.strictEqual(rep.truncatedExampleItemCount, 4);
        assert.ok(
            rep.warnings.some(w => /4 collected pytest-bdd outline item\(s\) had truncated Examples/i.test(w)),
            `Expected report truncation warning, got: ${JSON.stringify(rep.warnings)}`
        );

        // A truncated 51-column item without exampleIndex must NEVER falsely match a 50-column block row
        const cols50 = cols51.slice(0, 50);
        const vals50 = vals51Row0.slice(0, 50);
        const nonTrunc50Item = byFn('test_cols_50')[0];
        const mixed50And51 = [
            { ...nonTrunc50Item, exampleIndex: undefined, exampleParams: { ...legacyFirst50 } },
            { ...items51[0], functionName: nonTrunc50Item.functionName, exampleIndex: undefined }
        ];
        const resolved50InMixed = resolvePytestBddRowItems(mixed50And51, {
            columns: cols50,
            values: vals50,
            rowIndexInOutline: 0,
            totalOutlineRows: 2
        });
        assert.strictEqual(resolved50InMixed.status, 'resolved');
        assert.deepStrictEqual(
            resolved50InMixed.items.map(i => i.nodeid),
            [nonTrunc50Item.nodeid],
            '51-column truncated item must never match a 50-column Examples block row'
        );
    });

    // -----------------------------------------------------------------------
    // 10. Deterministic Refresh Generation & Lifecycle Isolation (Barrier Races)
    // -----------------------------------------------------------------------

    test('prevents late, invalidated, cancelled, removed, or failed collections from overwriting newer reports while keeping sibling roots independent', async () => {
        interface Deferred<T> {
            readonly promise: Promise<T>;
            readonly resolve: (value: T) => void;
        }
        function createDeferred<T>(): Deferred<T> {
            let resolveFn!: (value: T) => void;
            const promise = new Promise<T>((resolve) => {
                resolveFn = resolve;
            });
            return { promise, resolve: resolveFn };
        }

        const rootADir = makeTempProject('pytest-col-race-a-');
        const rootBDir = makeTempProject('pytest-col-race-b-');
        const featAPath = writeFile(
            rootADir,
            'features/checkout.feature',
            'Feature: Checkout\n  Scenario: Pay\n    Given a cart\n'
        );
        const pyAPath = writeFile(
            rootADir,
            'tests/test_checkout.py',
            'from pytest_bdd import scenarios\nscenarios("../features/checkout.feature")\n'
        );
        writeFile(rootADir, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');

        const featBPath = writeFile(
            rootBDir,
            'features/billing.feature',
            'Feature: Billing\n  Scenario: Invoice\n    Given an invoice\n'
        );
        const pyBPath = writeFile(
            rootBDir,
            'tests/test_billing.py',
            'from pytest_bdd import scenarios\nscenarios("../features/billing.feature")\n'
        );
        writeFile(rootBDir, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');

        const rootAUri = vscode.Uri.file(rootADir);
        const rootBUri = vscode.Uri.file(rootBDir);
        const featAUri = vscode.Uri.file(featAPath);
        const featBUri = vscode.Uri.file(featBPath);
        const rootACanon = canonicalizeResourceUri(ResourceIdentity.getCanonicalUriString(rootAUri));
        const rootBCanon = canonicalizeResourceUri(ResourceIdentity.getCanonicalUriString(rootBUri));

        const makeReport = (
            rootDir: string,
            rootCanon: string,
            featPath: string,
            pyPath: string,
            collectionId: string,
            nodeid: string,
            collectionErrors: Array<{ nodeid?: string; location?: string; message: string }> = []
        ): PytestBddCollectionReport => {
            const normalized = normalizePytestBddCollectionPayload(
                {
                    schemaVersion: 1,
                    exitStatus: collectionErrors.length > 0 ? 2 : 0,
                    rootPath: rootDir,
                    ordinaryPytestItemCount: 0,
                    deselectedBddCount: 0,
                    deselectedOrdinaryCount: 0,
                    bddItems: [
                        {
                            nodeid,
                            modulePath: pyPath,
                            functionName: nodeid.split('::').pop() || 'test_case',
                            featurePath: featPath,
                            scenarioName: featPath.includes('billing') ? 'Invoice' : 'Pay',
                            scenarioLine: 2,
                            isOutline: false,
                            nonExampleParamNames: []
                        }
                    ],
                    collectionErrors
                },
                {
                    projectRootPath: rootDir,
                    projectRootCanonicalUri: rootCanon,
                    collectionId
                }
            );
            assert.strictEqual(normalized.ok, true);
            return (normalized as { ok: true; report: PytestBddCollectionReport }).report;
        };

        const activeFeatureFiles: vscode.Uri[] = [featAUri];
        const origGetFeatureFiles = featureDiscoveryService.getFeatureFiles;
        (featureDiscoveryService as any).getFeatureFiles = async () => [...activeFeatureFiles];

        const diag = vscode.languages.createDiagnosticCollection('col-race-test');
        const configService = new ConfigurationService(diag, { async load() { return null; } });
        const eventBus = new WorkspaceEventBus();
        const editorService = new PytestBddEditorIntelligenceService();
        const graphA = buildPytestBddBindingGraph({
            projectRootUri: rootACanon,
            features: [],
            modules: []
        });
        const graphB = buildPytestBddBindingGraph({
            projectRootUri: rootBCanon,
            features: [],
            modules: []
        });
        const mockEditorRouting = {
            invalidateAll: () => undefined,
            resolveRoutingForUri: async (uri: vscode.Uri) => {
                const isB = ResourceIdentity.isUriUnderRoot(uri, rootBCanon);
                return {
                    decision: 'pytest-bdd' as const,
                    snapshot: {
                        projectRootUri: isB ? rootBUri : rootAUri,
                        projectRootCanonicalUri: isB ? rootBCanon : rootACanon,
                        bindingGraph: isB ? graphB : graphA,
                        diagnostics: []
                    }
                };
            }
        } as unknown as PytestBddEditorIntelligenceService;

        const makeCollectionResult = (
            report: PytestBddCollectionReport | undefined,
            overrides?: Partial<PytestBddCollectionResult>
        ): PytestBddCollectionResult => ({
            ok: overrides?.ok ?? Boolean(report),
            framework: 'pytest-bdd',
            status: overrides?.status ?? (report ? 'ok' : 'collection_failed'),
            reasonCode: overrides?.reasonCode ?? (report ? 'ok' : 'collection_errors'),
            spawnedProcess: true,
            message: overrides?.message ?? (report ? 'Collected' : 'Collection failed'),
            report
        });

        let collectorImpl: (opts: PytestBddCollectionOptions) => Promise<PytestBddCollectionResult> = async () =>
            makeCollectionResult(undefined, { ok: false, message: 'unconfigured' });

        const controller = new GherkinTestController(
            { subscriptions: [] } as unknown as vscode.ExtensionContext,
            configService,
            `col-race-${Date.now()}`,
            undefined,
            undefined,
            mockEditorRouting,
            (opts) => collectorImpl(opts)
        );
        controller.setEventBus(eventBus);

        const priv = controller as any;
        const cachedReports = priv.pytestBddCollectionReportsByRoot as Map<string, PytestBddCollectionReport>;

        let treeRebuildCount = 0;
        const origDiscover = priv.discoverAllFilesInWorkspace.bind(controller);
        priv.discoverAllFilesInWorkspace = async (...args: any[]) => {
            treeRebuildCount++;
            return origDiscover(...args);
        };

        const getScenarioNodeIds = (featUri: vscode.Uri): string[] => {
            const rawCtrl = priv.controller as vscode.TestController;
            const fileItem = rawCtrl.items.get(ResourceIdentity.getCanonicalUriString(featUri));
            if (!fileItem) {
                return [];
            }
            const ids = new Set<string>();
            const visit = (item: vscode.TestItem) => {
                const meta = controller.getTestItemFrameworkMetadata(item);
                if (meta?.collectedNodeIds && meta.collectedNodeIds.length > 0) {
                    for (const nid of meta.collectedNodeIds) {
                        ids.add(nid);
                    }
                }
                item.children.forEach(visit);
            };
            visit(fileItem);
            return Array.from(ids);
        };

        try {
            // 1. Out-of-order refreshes: start A then B for rootA; resolve B (new) first, then A (old)
            const startedA1 = createDeferred<void>();
            const startedB1 = createDeferred<void>();
            const gateA1 = createDeferred<PytestBddCollectionResult>();
            const gateB1 = createDeferred<PytestBddCollectionResult>();
            let callIdx = 0;
            collectorImpl = async () => {
                callIdx++;
                if (callIdx === 1) {
                    startedA1.resolve();
                    return gateA1.promise;
                }
                startedB1.resolve();
                return gateB1.promise;
            };

            treeRebuildCount = 0;
            const runA1 = controller.refreshTestExplorer(undefined, { collectTrustedPytestBdd: true });
            await startedA1.promise;
            const runB1 = controller.refreshTestExplorer(undefined, { collectTrustedPytestBdd: true });
            await startedB1.promise;

            gateB1.resolve(
                makeCollectionResult(
                    makeReport(rootADir, rootACanon, featAPath, pyAPath, 'new', 'tests/test_checkout.py::test_pay_new')
                )
            );
            await runB1;
            assert.strictEqual(cachedReports.get(rootACanon)?.collectionId, 'new');
            assert.strictEqual(controller.isPytestBddRootStale(rootAUri), false);
            assert.strictEqual(treeRebuildCount, 1, 'B should trigger one tree rebuild');

            gateA1.resolve(
                makeCollectionResult(
                    makeReport(rootADir, rootACanon, featAPath, pyAPath, 'old', 'tests/test_checkout.py::test_pay_old')
                )
            );
            await runA1;

            assert.strictEqual(
                cachedReports.get(rootACanon)?.collectionId,
                'new',
                'Out-of-order older refresh A must NOT overwrite newer report B'
            );
            assert.strictEqual(controller.isPytestBddRootStale(rootAUri), false);
            assert.strictEqual(treeRebuildCount, 1, 'Superseded older refresh A must NOT trigger a stale tree rebuild');
            assert.deepStrictEqual(getScenarioNodeIds(featAUri), ['tests/test_checkout.py::test_pay_new']);

            // 2. Reverse resolution order while overlapping: A starts, B starts, A resolves first, then B resolves
            const startedA2 = createDeferred<void>();
            const startedB2 = createDeferred<void>();
            const gateA2 = createDeferred<PytestBddCollectionResult>();
            const gateB2 = createDeferred<PytestBddCollectionResult>();
            let callIdx2 = 0;
            collectorImpl = async () => {
                callIdx2++;
                if (callIdx2 === 1) {
                    startedA2.resolve();
                    return gateA2.promise;
                }
                startedB2.resolve();
                return gateB2.promise;
            };

            treeRebuildCount = 0;
            const runA2 = controller.refreshTestExplorer(undefined, { collectTrustedPytestBdd: true });
            await startedA2.promise;
            const runB2 = controller.refreshTestExplorer(undefined, { collectTrustedPytestBdd: true });
            await startedB2.promise;

            gateA2.resolve(
                makeCollectionResult(
                    makeReport(rootADir, rootACanon, featAPath, pyAPath, 'old-2', 'tests/test_checkout.py::test_pay_old_2')
                )
            );
            await runA2;
            assert.strictEqual(
                cachedReports.get(rootACanon)?.collectionId,
                'new',
                'Already-superseded A resolving before B must NOT overwrite cache with old-2'
            );
            assert.strictEqual(treeRebuildCount, 0, 'Already-superseded A must NOT rebuild tree before B finishes');

            gateB2.resolve(
                makeCollectionResult(
                    makeReport(rootADir, rootACanon, featAPath, pyAPath, 'new-2', 'tests/test_checkout.py::test_pay_new_2')
                )
            );
            await runB2;
            assert.strictEqual(cachedReports.get(rootACanon)?.collectionId, 'new-2');
            assert.strictEqual(controller.isPytestBddRootStale(rootAUri), false);
            assert.strictEqual(treeRebuildCount, 1);
            assert.deepStrictEqual(getScenarioNodeIds(featAUri), ['tests/test_checkout.py::test_pay_new_2']);

            // 3. conftest.py invalidation while A is in-flight preserves stale flag and prevents write
            const startedInv = createDeferred<void>();
            const gateInv = createDeferred<PytestBddCollectionResult>();
            collectorImpl = async () => {
                startedInv.resolve();
                return gateInv.promise;
            };

            treeRebuildCount = 0;
            const runInv = controller.refreshTestExplorer(undefined, { collectTrustedPytestBdd: true });
            await startedInv.promise;

            eventBus.publish({
                type: 'pytestBddScopeInvalidated',
                projectRootCanonicalUri: rootACanon,
                reason: 'conftest_changed',
                scope: 'project',
                invalidatedFeatureUris: [],
                invalidatedModuleUris: [],
                invalidatedConftestUris: []
            });
            assert.strictEqual(controller.isPytestBddRootStale(rootAUri), true);

            gateInv.resolve(
                makeCollectionResult(
                    makeReport(rootADir, rootACanon, featAPath, pyAPath, 'pre-conftest', 'tests/test_checkout.py::test_pre_conftest')
                )
            );
            await runInv;

            assert.strictEqual(
                cachedReports.get(rootACanon),
                undefined,
                'Collection started before conftest.py change must NOT write stale report'
            );
            assert.strictEqual(
                controller.isPytestBddRootStale(rootAUri),
                true,
                'conftest.py invalidation during collection must preserve stale flag'
            );
            assert.strictEqual(treeRebuildCount, 0);

            // 4. Cancellation before collector returns must NOT write an active report or clear stale flag
            const startedCancel = createDeferred<void>();
            const gateCancel = createDeferred<PytestBddCollectionResult>();
            collectorImpl = async () => {
                startedCancel.resolve();
                return gateCancel.promise;
            };

            const cts = new vscode.CancellationTokenSource();
            treeRebuildCount = 0;
            const runCancel = controller.refreshTestExplorer(cts.token, { collectTrustedPytestBdd: true });
            await startedCancel.promise;
            cts.cancel();
            gateCancel.resolve(
                makeCollectionResult(
                    makeReport(rootADir, rootACanon, featAPath, pyAPath, 'cancelled-late', 'tests/test_checkout.py::test_cancelled')
                )
            );
            await runCancel;
            cts.dispose();

            assert.strictEqual(cachedReports.get(rootACanon), undefined, 'Cancelled collection must NOT leave an active report');
            assert.strictEqual(controller.isPytestBddRootStale(rootAUri), true, 'Cancelled collection must NOT clear stale flag');
            assert.strictEqual(treeRebuildCount, 0);

            // 5. Valid refresh failing without report invalidates previous inventory; partial report with collectionErrors stays visible
            collectorImpl = async () =>
                makeCollectionResult(
                    makeReport(rootADir, rootACanon, featAPath, pyAPath, 'good-before-fail', 'tests/test_checkout.py::test_good')
                );
            await controller.refreshTestExplorer(undefined, { collectTrustedPytestBdd: true });
            assert.strictEqual(cachedReports.get(rootACanon)?.collectionId, 'good-before-fail');
            assert.strictEqual(controller.isPytestBddRootStale(rootAUri), false);

            collectorImpl = async () =>
                makeCollectionResult(undefined, {
                    ok: false,
                    message: 'pytest exited with syntax error and no report'
                });
            await controller.refreshTestExplorer(undefined, { collectTrustedPytestBdd: true });
            assert.strictEqual(
                cachedReports.get(rootACanon),
                undefined,
                'Collector returning no report on a valid refresh must clear previous cached inventory'
            );
            assert.strictEqual(
                controller.isPytestBddRootStale(rootAUri),
                true,
                'Collector returning no report on a valid refresh must mark root stale'
            );
            assert.deepStrictEqual(getScenarioNodeIds(featAUri), [], 'Cleared inventory must not revive old nodeids in tree');

            // Partial report with collectionErrors remains stored and visible
            collectorImpl = async () =>
                makeCollectionResult(
                    makeReport(
                        rootADir,
                        rootACanon,
                        featAPath,
                        pyAPath,
                        'partial-with-err',
                        'tests/test_checkout.py::test_partial_ok',
                        [{ location: 'tests/test_broken.py', message: 'ImportError: missing dep' }]
                    ),
                    { ok: false, message: 'Partial collection errors' }
                );
            await controller.refreshTestExplorer(undefined, { collectTrustedPytestBdd: true });
            assert.strictEqual(cachedReports.get(rootACanon)?.collectionId, 'partial-with-err');
            assert.strictEqual(cachedReports.get(rootACanon)?.collectionErrors.length, 1);

            // 6. Removed root A while in-flight must NOT revive old IDs, while sibling root B completes independently
            activeFeatureFiles.splice(0, activeFeatureFiles.length, featAUri, featBUri);
            const startedRootA = createDeferred<void>();
            const gateRootA = createDeferred<PytestBddCollectionResult>();
            const gateRootB = createDeferred<PytestBddCollectionResult>();
            collectorImpl = async (opts) => {
                const rootStr = opts.projectRootUri
                    ? canonicalizeResourceUri(ResourceIdentity.getCanonicalUriString(opts.projectRootUri))
                    : '';
                if (rootStr === rootACanon) {
                    startedRootA.resolve();
                    return gateRootA.promise;
                }
                return gateRootB.promise;
            };

            const multiRun = controller.refreshTestExplorer(undefined, { collectTrustedPytestBdd: true });
            await startedRootA.promise;

            // Remove root A while root A's collector is still blocked; root B succeeds independently
            activeFeatureFiles.splice(0, activeFeatureFiles.length, featBUri);
            controller.removeUnderRoot(rootAUri);
            gateRootB.resolve(
                makeCollectionResult(
                    makeReport(rootBDir, rootBCanon, featBPath, pyBPath, 'root-b-ok', 'tests/test_billing.py::test_invoice')
                )
            );
            gateRootA.resolve(
                makeCollectionResult(
                    makeReport(rootADir, rootACanon, featAPath, pyAPath, 'root-a-revived', 'tests/test_checkout.py::test_revived')
                )
            );
            await multiRun;

            assert.strictEqual(cachedReports.get(rootACanon), undefined, 'Removed root A must NEVER be revived by late collector');
            assert.deepStrictEqual(getScenarioNodeIds(featAUri), [], 'Removed root A must NOT reappear in Test Explorer');
            assert.strictEqual(cachedReports.get(rootBCanon)?.collectionId, 'root-b-ok', 'Sibling root B must complete independently');
            assert.strictEqual(controller.isPytestBddRootStale(rootBUri), false);
            assert.deepStrictEqual(getScenarioNodeIds(featBUri), ['tests/test_billing.py::test_invoice']);

            // 7. Invalidation during recollectStalePytestBddItems rejects late report and refuses stale launch
            controller.markPytestBddRootStale(rootBUri);
            const rawCtrl = priv.controller as vscode.TestController;
            const fileItemB = rawCtrl.items.get(ResourceIdentity.getCanonicalUriString(featBUri));
            assert.ok(fileItemB, 'Expected root B file TestItem');
            const startedRecollect = createDeferred<void>();
            const gateRecollect = createDeferred<PytestBddCollectionResult>();
            collectorImpl = async () => {
                startedRecollect.resolve();
                return gateRecollect.promise;
            };
            const recollectPromise = priv.recollectStalePytestBddItems([fileItemB]) as Promise<{ ok: boolean; reason?: string }>;
            await startedRecollect.promise;
            eventBus.publish({
                type: 'pytestBddScopeInvalidated',
                projectRootCanonicalUri: rootBCanon,
                reason: 'conftest_changed',
                scope: 'project',
                invalidatedFeatureUris: [],
                invalidatedModuleUris: [],
                invalidatedConftestUris: []
            });
            gateRecollect.resolve(
                makeCollectionResult(
                    makeReport(rootBDir, rootBCanon, featBPath, pyBPath, 'stale-recollect', 'tests/test_billing.py::test_stale_recollect')
                )
            );
            const recollectOutcome = await recollectPromise;
            assert.strictEqual(recollectOutcome.ok, false, 'Superseded recollection must refuse execution');
            assert.strictEqual(controller.getPytestBddCollectionReport(rootBUri), undefined, 'Superseded recollection must not write report');
            assert.strictEqual(controller.isPytestBddRootStale(rootBUri), true, 'Superseded recollection must keep stale flag');
        } finally {
            (featureDiscoveryService as any).getFeatureFiles = origGetFeatureFiles;
            controller.dispose();
            editorService.dispose();
            eventBus.dispose();
            diag.dispose();
        }
    });
});
