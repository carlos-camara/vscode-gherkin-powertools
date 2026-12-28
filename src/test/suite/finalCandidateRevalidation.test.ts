import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { createDefaultExecutionAdapterRegistry, createMultiFrameworkRegistry } from '../../executionInspector/defaultAdapters';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { PYTEST_BDD_EXECUTION_CAPABILITIES } from '../../executionInspector/pytestOutcomes';
import { buildExecutionFingerprint } from '../../executionInspector/core';
import { ExecutionResultStore } from '../../executionInspector/store';
import { computeRunComparisonDelta } from '../../executionInspector/analytics/comparison';
import { evaluatePytestExecutionMode } from '../../frameworks/pytestExecutionModeGuard';
import { okResult } from '../../frameworks/contracts';
import { resolveProjectFrameworkOwnership } from '../../frameworks/ownership';
import { detectPytestBddStatically } from '../../frameworks/pytestBddDetection';
import { MetricsHistory } from '../../history';
import {
    buildPersistedInspectorViewState,
    parsePersistedInspectorViewState
} from '../../webview/statePersistence';
import { createDefaultInspectorUiState } from '../../executionInspector/models';
import { canonicalizeResourceUri } from '../../utils/uriCanonicalizer';
import { PROJECT_CONFIG_FILENAMES, resolveNodeProjectConfig } from '../../projectConfigResolution';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const BEHAVE_FIXTURE_ROOT = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'behave_project');
const PYTEST_FIXTURE_ROOT = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'pytest_bdd_project');
const CLI_PATH = path.join(REPO_ROOT, 'dist', 'cli.js');
const RELEASE_WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');

// eslint-disable-next-line @typescript-eslint/no-require-imports
const releaseNotesValidator = require(path.join(REPO_ROOT, 'scripts', 'verify-release-notes.js'));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const releaseGateModule = require(path.join(REPO_ROOT, 'scripts', 'release-quality-gate.js'));

function createInMemoryMemento(initial: Record<string, unknown> = {}) {
    const store: Record<string, unknown> = { ...initial };
    return {
        store,
        keys: () => Object.keys(store),
        get<T>(key: string, defaultValue?: T): T {
            return (Object.prototype.hasOwnProperty.call(store, key) ? store[key] : defaultValue) as T;
        },
        async update(key: string, value: unknown): Promise<void> {
            if (value === undefined) {
                delete store[key];
            } else {
                store[key] = value;
            }
        }
    };
}

suite('Final 1.9.0 Candidate Revalidation Suite', () => {
    const tempDirs: string[] = [];

    function makeTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    teardown(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('Changed shared contracts & stale references: multi-framework registries preserve Behave defaults and changelog paths resolve cleanly', () => {
        // 1. Default execution adapter registry exposes both Behave and pytest-bdd without replacing Behave fallback
        const execRegistry = createDefaultExecutionAdapterRegistry();
        const behaveExec = execRegistry.resolveByFrameworkKey('behave');
        const pytestExec = execRegistry.resolveByFrameworkKey('pytest-bdd');
        assert.ok(behaveExec && behaveExec.frameworkKey === 'behave', 'Default execution registry must resolve Behave adapter');
        assert.ok(pytestExec && pytestExec.frameworkKey === 'pytest-bdd', 'Default execution registry must resolve pytest-bdd adapter');
        assert.strictEqual(BEHAVE_CAPABILITIES.scenarioStatus, true);
        assert.strictEqual(BEHAVE_CAPABILITIES.stepDurations, true);
        assert.strictEqual(PYTEST_BDD_EXECUTION_CAPABILITIES.scenarioStatus, true);
        assert.strictEqual(PYTEST_BDD_EXECUTION_CAPABILITIES.debugging, true);

        // 2. Multi-framework contract registry registers both Behave and pytest-bdd
        const fwRegistry = createMultiFrameworkRegistry();
        const fwIds = fwRegistry.getAll().map(a => a.id);
        assert.ok(fwIds.includes('behave'), 'Multi-framework registry must include behave');
        assert.ok(fwIds.includes('pytest-bdd'), 'Multi-framework registry must include pytest-bdd');

        // 3. Zero stale source path references in active CHANGELOG.md release notes
        const notesCheck = releaseNotesValidator.validateReleaseNotesAndChangelog({ rootDir: REPO_ROOT });
        assert.strictEqual(
            notesCheck.ok,
            true,
            `Expected zero stale source references in CHANGELOG.md, got: ${JSON.stringify(notesCheck.errors)}`
        );
        assert.ok(
            notesCheck.summary.referencedPathCount >= 150,
            `Expected traceable file paths in 1.9.0 changelog, got ${notesCheck.summary.referencedPathCount}`
        );
    });

    test('Behave-only installation & mixed workspace isolation: ownership, CLI SARIF, and cross-framework comparisons remain strictly separated', async () => {
        const behaveRootUri = canonicalizeResourceUri(`file:///${BEHAVE_FIXTURE_ROOT.replace(/\\/g, '/')}`);
        const pytestRootUri = canonicalizeResourceUri(`file:///${PYTEST_FIXTURE_ROOT.replace(/\\/g, '/')}`);

        // 1. Pure Behave fixture is never misclassified as pytest-bdd
        const behaveDetect = await detectPytestBddStatically({
            workspaceRootCanonicalUri: behaveRootUri,
            workspaceRootPath: BEHAVE_FIXTURE_ROOT,
            fileScheme: 'file',
            candidateRelativePaths: ['behave.ini', 'features/core_parity.feature', 'features/steps/core_steps.py']
        });
        assert.strictEqual(behaveDetect?.detected ?? false, false, 'Pure Behave project must not detect pytest-bdd');

        // 2. Pure pytest-bdd fixture detects pytest-bdd statically without executing workspace code
        const pytestDetect = await detectPytestBddStatically({
            workspaceRootCanonicalUri: pytestRootUri,
            workspaceRootPath: PYTEST_FIXTURE_ROOT,
            fileScheme: 'file',
            candidateRelativePaths: ['pyproject.toml', 'features/core_parity.feature', 'tests/test_core_parity.py']
        });
        assert.strictEqual(pytestDetect?.detected, true, 'pytest-bdd fixture must detect pytest-bdd statically');
        assert.strictEqual(pytestDetect?.isPlainPytestOnly, false);

        // 3. Mixed multi-root ownership resolves independently per root and flags mixed single-root ambiguity
        const behaveOwnership = resolveProjectFrameworkOwnership(
            {
                projectRootCanonicalUri: behaveRootUri,
                staticEvidence: [
                    okResult('behave', { frameworkId: 'behave', detected: true, confidence: 'high', reasons: ['behave.ini'] }),
                    okResult('pytest-bdd', { frameworkId: 'pytest-bdd', detected: false, confidence: 'none', reasons: [] })
                ]
            },
            { knownFrameworkIds: ['behave', 'pytest-bdd'] }
        );
        assert.strictEqual(behaveOwnership.status, 'resolved');
        assert.strictEqual(behaveOwnership.frameworkId, 'behave');

        const pytestOwnership = resolveProjectFrameworkOwnership(
            {
                projectRootCanonicalUri: pytestRootUri,
                staticEvidence: [
                    okResult('behave', { frameworkId: 'behave', detected: false, confidence: 'none', reasons: [] }),
                    okResult('pytest-bdd', { frameworkId: 'pytest-bdd', detected: true, confidence: 'high', reasons: ['pytest-bdd imports'] })
                ]
            },
            { knownFrameworkIds: ['behave', 'pytest-bdd'] }
        );
        assert.strictEqual(pytestOwnership.status, 'resolved');
        assert.strictEqual(pytestOwnership.frameworkId, 'pytest-bdd');

        const mixedAmbiguousOwnership = resolveProjectFrameworkOwnership(
            {
                projectRootCanonicalUri: behaveRootUri,
                staticEvidence: [
                    okResult('behave', { frameworkId: 'behave', detected: true, confidence: 'high', reasons: ['behave.ini'] }),
                    okResult('pytest-bdd', { frameworkId: 'pytest-bdd', detected: true, confidence: 'high', reasons: ['pytest-bdd imports'] })
                ]
            },
            { knownFrameworkIds: ['behave', 'pytest-bdd'] }
        );
        assert.strictEqual(mixedAmbiguousOwnership.status, 'ambiguous', 'Single root with both frameworks must require explicit selection');

        // 4. Standalone CLI emits valid SARIF 2.1.0 on both pure Behave and pure pytest-bdd fixtures without importing Python
        const nodeExec = process.env.npm_node_execpath || process.execPath;
        for (const fixtureDir of [BEHAVE_FIXTURE_ROOT, PYTEST_FIXTURE_ROOT]) {
            const res = cp.spawnSync(nodeExec, [CLI_PATH, 'analyze', '--format', 'sarif', '--fail-on', 'none'], {
                cwd: fixtureDir,
                encoding: 'utf8',
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
            });
            assert.strictEqual(res.status, 0, `CLI SARIF failed in ${fixtureDir}: ${res.stderr}`);
            const parsed = JSON.parse(res.stdout);
            assert.strictEqual(parsed.version, '2.1.0', `Expected SARIF 2.1.0 for ${fixtureDir}`);
        }

        // 5. Cross-framework run comparison defaults to non_comparable rather than emitting false regressions
        const store = new ExecutionResultStore();
        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'reval-behave-1',
                timestamp: 1000,
                framework: 'behave',
                mode: 'run',
                name: 'Behave Run',
                workspaceId: behaveRootUri,
                workspaceName: 'behave_project',
                totalSelected: 1,
                capabilities: BEHAVE_CAPABILITIES
            });
            store.applyEvent({
                type: 'scenario_started',
                runId: 'reval-behave-1',
                scenarioId: 'sc-1',
                timestamp: 1010,
                featureName: 'Core',
                featureUri: `${behaveRootUri}/features/core_parity.feature`,
                scenarioName: 'Shared name',
                line: 13
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'reval-behave-1',
                scenarioId: 'sc-1',
                endTime: 1025,
                durationMs: 15,
                status: 'passed'
            });
            store.applyEvent({ type: 'run_finished', runId: 'reval-behave-1', timestamp: 1030, status: 'passed' });

            store.applyEvent({
                type: 'run_started',
                runId: 'reval-pytest-1',
                timestamp: 2000,
                framework: 'pytest-bdd',
                mode: 'run',
                name: 'pytest-bdd Run',
                workspaceId: pytestRootUri,
                workspaceName: 'pytest_bdd_project',
                totalSelected: 1,
                capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES
            });
            store.applyEvent({
                type: 'scenario_started',
                runId: 'reval-pytest-1',
                scenarioId: 'tests/test_core_parity.py::test_shared_name',
                timestamp: 2010,
                featureName: 'Core',
                featureUri: `${pytestRootUri}/features/core_parity.feature`,
                scenarioName: 'Shared name',
                line: 13
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'reval-pytest-1',
                scenarioId: 'tests/test_core_parity.py::test_shared_name',
                endTime: 2025,
                durationMs: 15,
                status: 'failed'
            });
            store.applyEvent({ type: 'run_finished', runId: 'reval-pytest-1', timestamp: 2030, status: 'failed' });

            const defaultCmp = computeRunComparisonDelta(store.getRun('reval-pytest-1')!, store.getRun('reval-behave-1')!);
            assert.strictEqual(defaultCmp, undefined, 'Default cross-framework comparison must stay suppressed');

            const explicitCmp = computeRunComparisonDelta(
                store.getRun('reval-pytest-1')!,
                store.getRun('reval-behave-1')!,
                { reportIncompatible: true }
            );
            assert.ok(explicitCmp, 'Incompatible comparison should return explicit non_comparable metadata when requested');
            assert.strictEqual(explicitCmp.comparability, 'non_comparable', 'Cross-framework comparison must never emit false regressions');
            assert.strictEqual(explicitCmp.regressionScenarioIds.length, 0);
        } finally {
            store.dispose();
        }
    });

    test('Upgrade continuity (v1.8.9 -> v1.9.0): defaults, legacy config aliases, history, and persisted view state remain backward compatible', async () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
        const props = pkg.contributes?.configuration?.properties || {};
        assert.strictEqual(pkg.version, '1.9.0');
        assert.strictEqual(props['gherkinPowerTools.framework']?.default, 'auto');
        assert.deepStrictEqual(props['gherkinPowerTools.featureRoots']?.default, []);

        // Legacy 4 project config aliases remain intact
        assert.deepStrictEqual(
            [...PROJECT_CONFIG_FILENAMES],
            ['.gherkin-powertoolsrc.json', '.gherkin-powertoolsrc', '.gherkin.json', '.gherkin']
        );
        const upgradeDir = makeTempDir('gpt-reval-upgrade-');
        fs.writeFileSync(
            path.join(upgradeDir, '.gherkin-powertoolsrc.json'),
            JSON.stringify({ profile: 'team', behave: { stepGlobs: ['features/steps/**/*.py'] } }, null, 2),
            'utf8'
        );
        const cfgRes = await resolveNodeProjectConfig(upgradeDir);
        assert.ok(cfgRes, 'Legacy project config file must resolve cleanly');
        assert.strictEqual(cfgRes.errorCategory, undefined);
        assert.strictEqual(cfgRes.parsed?.profile, 'team');

        // Legacy v0 MetricsHistory migrates cleanly without dropping entries
        const memento = createInMemoryMemento({
            'gherkinPowerTools.historicalSnapshots': [
                {
                    timestamp: '2026-01-01T00:00:00.000Z',
                    health: 88,
                    maintainability: 90,
                    complexity: 12,
                    techDebtTotal: 0
                }
            ]
        });
        const history = new MetricsHistory({ workspaceState: memento } as unknown as vscode.ExtensionContext);
        const snapshots = history.getSnapshots();
        assert.strictEqual(snapshots.length, 1, 'Legacy v0 metrics history must migrate intact');
        assert.strictEqual(snapshots[0].health, 88);

        // Inspector persisted view state round-trips cleanly
        const defaultUi = createDefaultInspectorUiState();
        const persisted = buildPersistedInspectorViewState(
            'sig-1.9.0',
            { tab: 'overview', showOutput: false },
            defaultUi
        );
        const restored = parsePersistedInspectorViewState(persisted, 'sig-1.9.0');
        assert.ok(restored, 'Persisted Execution Inspector view state must parse cleanly');
        assert.strictEqual(restored.tab, 'overview');
    });

    test('Prior deferrals & release gate enforcement: xdist stays explicitly blocked, fingerprint stays allowlisted, and release gate cannot be bypassed', () => {
        // 1. Optional pytest-xdist parallel execution remains explicitly rejected (approved deferral)
        const xdistEval = evaluatePytestExecutionMode({
            operation: 'run',
            additionalArguments: ['-n', 'auto']
        });
        assert.strictEqual(xdistEval.supported, false, 'pytest-xdist -n auto must remain explicitly rejected in 1.9.0');
        assert.ok(xdistEval.findings.some(f => f.category === 'parallel_xdist'));

        // Docs honestly reflect serial-only execution and never claim parallel xdist support
        const pytestDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'pytest_bdd.md'), 'utf8');
        assert.ok(pytestDoc.includes('serial execution'), 'docs/pytest_bdd.md must explicitly disclose serial-only mode');

        // 2. Execution fingerprint stays allowlisted with zero raw home-directory path leakage
        const fp = buildExecutionFingerprint({
            framework: 'behave',
            mode: 'run',
            project: '/Users/alice/project',
            additionalArgs: ['-m', 'behave', '--tags=@smoke']
        });
        const serializedFp = JSON.stringify(fp);
        assert.strictEqual(serializedFp.includes('/Users/alice/'), false, 'Fingerprint must redact user home directories');
        assert.strictEqual('gitCommit' in (fp as unknown as Record<string, unknown>), false, 'Deferred git metadata must not leak into fingerprint');

        // 3. Final release quality gate policy passes on live release.yml and rejects skipped mandatory jobs
        const wfContent = fs.readFileSync(RELEASE_WORKFLOW_PATH, 'utf8');
        const wfAudit = releaseGateModule.auditReleaseWorkflowGate(wfContent);
        assert.strictEqual(wfAudit.passed, true, `Live release.yml failed gate audit: ${JSON.stringify(wfAudit.violations)}`);

        const skippedGate = releaseGateModule.evaluateReleaseJobResults(
            ['build-and-validate', 'python-bdd-matrix'],
            { 'build-and-validate': 'success', 'python-bdd-matrix': 'skipped' }
        );
        assert.strictEqual(skippedGate.passed, false, 'Release gate must block skipped mandatory jobs');
    });
});
