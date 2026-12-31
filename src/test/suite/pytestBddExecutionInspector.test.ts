import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import {
    buildExecutionFingerprint,
    buildSanitizedExecutionReport,
    computeExecutionCounts,
    computeFailureClusters,
    extractErrorHeadline
} from '../../executionInspector/models';
import { createPytestBddExecutionAdapter } from '../../executionInspector/pytestBddAdapter';
import { PYTEST_EVENTS_CHANNEL_ENV, PytestBddEventNormalizer } from '../../executionInspector/pytestBddReporter';
import { PYTEST_BDD_EXECUTION_CAPABILITIES } from '../../executionInspector/pytestOutcomes';
import { ExecutionResultStore } from '../../executionInspector/store';
import { ExecutionInspectorController } from '../../executionInspector/webview/controller';
import { getExecutionInspectorScript } from '../../executionInspector/webview/htmlTemplate';
import { buildInspectorSnapshot, resolveSelectionForRun } from '../../executionInspector/webview/viewModels';
import { SymbolCache } from '../../cache';
import { isAllowedOpenFileUri } from '../../webview/security';

import { ensureLocalPytestAvailable, probeLocalPytest } from './helpers/pytestProbe';

const REPO_ROOT = path.resolve(__dirname, '../../../');

suite('pytest-bdd Execution Inspector Integration', () => {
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
        const diag = vscode.languages.createDiagnosticCollection('pytest-bdd-inspector-test');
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

    test('real pytest execution projects framework, setup/teardown/body failures, xfail/xpass, source links, and distinct failure clusters into Execution Inspector', async function () {
        this.timeout(30000);
        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytestBddExecutionInspector' })) {
            return;
        }

        const root = makeTempDir('gherkin-pytest-inspector-real-');
        const rootUri = vscode.Uri.file(root);
        const featPath = writeFile(
            root,
            'features/inspector.feature',
            [
                'Feature: Inspector Parity',
                '  Scenario: Pass',
                '    Given ok',
                '  Scenario: Body fail',
                '    Given fail body',
                '  Scenario: Setup fixture error',
                '    Given broken setup',
                '  Scenario: Teardown fixture error',
                '    Given broken teardown',
                '  Scenario: Expected failure',
                '    Given xfail step',
                '  Scenario: Strict xpass',
                '    Given strict xpass step',
                '  Scenario: Non-strict xpass',
                '    Given non-strict xpass step'
            ].join('\n')
        );
        const featUri = vscode.Uri.file(featPath).toString();

        writeFile(
            root,
            'tests/conftest.py',
            [
                'import pytest',
                '',
                '@pytest.fixture',
                'def broken_setup():',
                '    raise RuntimeError("shared fixture failure")',
                '',
                '@pytest.fixture',
                'def broken_teardown():',
                '    yield "ok"',
                '    raise RuntimeError("shared fixture failure")',
                ''
            ].join('\n')
        );

        writeFile(
            root,
            'tests/test_inspector.py',
            [
                'from types import SimpleNamespace',
                'import pytest',
                '',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", name="Inspector Parity")`,
                '',
                'def test_pass():',
                '    assert True',
                'test_pass.__scenario__ = SimpleNamespace(feature=FEATURE, name="Pass", line_number=2)',
                '',
                'def test_body_fail():',
                '    raise RuntimeError("shared fixture failure")',
                'test_body_fail.__scenario__ = SimpleNamespace(feature=FEATURE, name="Body fail", line_number=4)',
                '',
                'def test_setup_error(broken_setup):',
                '    assert broken_setup',
                'test_setup_error.__scenario__ = SimpleNamespace(feature=FEATURE, name="Setup fixture error", line_number=6)',
                '',
                'def test_teardown_error(broken_teardown):',
                '    assert broken_teardown == "ok"',
                'test_teardown_error.__scenario__ = SimpleNamespace(feature=FEATURE, name="Teardown fixture error", line_number=8)',
                '',
                '@pytest.mark.xfail(reason="Known issue #42")',
                'def test_xfail_case():',
                '    assert False',
                'test_xfail_case.__scenario__ = SimpleNamespace(feature=FEATURE, name="Expected failure", line_number=10)',
                '',
                '@pytest.mark.xfail(strict=True, reason="Must fail strictly")',
                'def test_strict_xpass():',
                '    assert True',
                'test_strict_xpass.__scenario__ = SimpleNamespace(feature=FEATURE, name="Strict xpass", line_number=12)',
                '',
                '@pytest.mark.xfail(strict=False, reason="May pass")',
                'def test_nonstrict_xpass():',
                '    assert True',
                'test_nonstrict_xpass.__scenario__ = SimpleNamespace(feature=FEATURE, name="Non-strict xpass", line_number=14)',
                ''
            ].join('\n')
        );

        const nodeIds = [
            'tests/test_inspector.py::test_pass',
            'tests/test_inspector.py::test_body_fail',
            'tests/test_inspector.py::test_setup_error',
            'tests/test_inspector.py::test_teardown_error',
            'tests/test_inspector.py::test_xfail_case',
            'tests/test_inspector.py::test_strict_xpass',
            'tests/test_inspector.py::test_nonstrict_xpass'
        ];

        const store = new ExecutionResultStore();
        disposables.push(store);
        const runId = 'pytest-inspector-real-1';
        store.applyEvent({
            type: 'run_started',
            runId,
            name: 'pytest-bdd Inspector run',
            framework: 'pytest-bdd',
            mode: 'run',
            workspaceId: rootUri.toString(),
            workspaceName: 'inspector-root',
            capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
            totalSelected: nodeIds.length,
            timestamp: Date.now()
        });

        const adapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: localProbe.pythonExe,
            isWorkspaceTrustedOverride: true
        });
        const cts = new vscode.CancellationTokenSource();
        disposables.push(cts);

        const result = await adapter.runTarget({
            runId,
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: rootUri,
            targetNodeIds: nodeIds,
            configService: createConfigService(),
            token: cts.token,
            resolveScenario: () => undefined,
            resolveNodeId: nid => ({
                id: `sc:${nid}`,
                featureId: featUri,
                featureName: 'Inspector Parity',
                featureUri: featUri,
                scenarioId: `sc:${nid}`,
                scenarioName: nid.split('::')[1] || nid,
                isOutlineExample: false
            }),
            onEvent: ev => store.applyEvent(ev),
            onOutput: text => store.applyEvent({ type: 'output_appended', runId, text })
        });
        store.applyEvent({ type: 'run_finished', runId, timestamp: Date.now() });

        assert.strictEqual(result.exitCode, 1);
        store.selectRun(runId);

        const snapshot = buildInspectorSnapshot(store);
        assert.ok(snapshot.selectedRun);
        const run = snapshot.selectedRun;
        assert.strictEqual(run.framework, 'pytest-bdd');
        assert.strictEqual(run.scenarios.length, 7);

        // Verify normalized statuses, annotations, and failure origins
        const byName = new Map(run.scenarios.map(s => [s.scenarioName, s]));
        assert.strictEqual(byName.get('test_pass')?.status, 'passed');
        assert.strictEqual(byName.get('test_pass')?.timingSource, 'framework');

        const bodyFail = byName.get('test_body_fail')!;
        assert.strictEqual(bodyFail.status, 'failed');
        assert.strictEqual(bodyFail.failurePhase, 'call');
        assert.strictEqual(bodyFail.failureOrigin, 'scenario_body');
        assert.ok(bodyFail.error && bodyFail.error.stackLinks.length > 0, 'Body failure must resolve clickable pytest source links');
        assert.ok(bodyFail.error.stackLinks.some(l => l.displayPath === 'test_inspector.py'));

        const setupErr = byName.get('test_setup_error')!;
        assert.strictEqual(setupErr.status, 'errored');
        assert.strictEqual(setupErr.failurePhase, 'setup');
        assert.strictEqual(setupErr.failureOrigin, 'setup');
        assert.ok(setupErr.error && setupErr.error.stackLinks.some(l => l.displayPath === 'conftest.py'));

        const teardownErr = byName.get('test_teardown_error')!;
        assert.strictEqual(teardownErr.status, 'errored');
        assert.strictEqual(teardownErr.failurePhase, 'teardown');
        assert.strictEqual(teardownErr.failureOrigin, 'teardown');
        assert.ok(teardownErr.error && teardownErr.error.stackLinks.some(l => l.displayPath === 'conftest.py'));

        const xfailSc = byName.get('test_xfail_case')!;
        assert.strictEqual(xfailSc.status, 'skipped');
        assert.strictEqual(xfailSc.outcomeAnnotation, 'xfail');

        const strictXpass = byName.get('test_strict_xpass')!;
        assert.strictEqual(strictXpass.status, 'failed');
        assert.strictEqual(strictXpass.outcomeAnnotation, 'strict_xpass');

        const nonStrictXpass = byName.get('test_nonstrict_xpass')!;
        assert.strictEqual(nonStrictXpass.status, 'passed');
        assert.strictEqual(nonStrictXpass.outcomeAnnotation, 'xpass');

        // Counter consistency: passed (pass + non-strict xpass) = 2, failed = 2 (body + strict xpass), errored = 2 (setup + teardown), skipped = 1 (xfail)
        assert.strictEqual(run.counts.passed, 2);
        assert.strictEqual(run.counts.failed, 2);
        assert.strictEqual(run.counts.errored, 2);
        assert.strictEqual(run.counts.failedTotal, 4);
        assert.strictEqual(run.counts.skipped, 1);
        assert.strictEqual(run.counts.total, 7);

        // Failure grouping: setup, teardown, and scenario_body raising identical RuntimeError stay in DISTINCT clusters
        const rawRun = store.getRun(runId)!;
        const clusters = computeFailureClusters(rawRun);
        const clusterMembers = clusters.reduce((acc, c) => acc + c.count, 0);
        assert.strictEqual(clusterMembers, computeExecutionCounts(rawRun).failedTotal);
        const setupCluster = clusters.find(c => c.scenarioIds.includes(setupErr.id));
        const teardownCluster = clusters.find(c => c.scenarioIds.includes(teardownErr.id));
        const bodyCluster = clusters.find(c => c.scenarioIds.includes(bodyFail.id));
        assert.ok(setupCluster && teardownCluster && bodyCluster);
        assert.notStrictEqual(setupCluster.id, teardownCluster.id, 'Setup and teardown errors must not merge into one cluster');
        assert.notStrictEqual(setupCluster.id, bodyCluster.id, 'Setup error and scenario_body failure must not merge');
        assert.ok(
            !setupCluster.sourceFrame?.includes('_pytest') && !setupCluster.sourceFrame?.includes('vscode_pytest_bdd_reporter'),
            'Fingerprints must ignore internal pytest/reporter frames'
        );
    });

    test('preserves unavailable timing without fake 0ms, skipped steps, step vs teardown distinction, late events, selection preservation, and valid webview script', () => {
        const root = makeTempDir('gherkin-pytest-inspector-edge-');
        const featPath = writeFile(root, 'features/edge.feature', 'Feature: Edge\n  Scenario: S\n    Given a\n');
        const stepFilePath = writeFile(root, 'tests/steps_edge.py', 'def step_a(): pass\n');

        const store = new ExecutionResultStore();
        disposables.push(store);
        const runId = 'pytest-edge-1';
        store.applyEvent({
            type: 'run_started',
            runId,
            name: 'pytest-bdd edge run',
            framework: 'pytest-bdd',
            mode: 'run',
            workspaceId: vscode.Uri.file(root).toString(),
            capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
            totalSelected: 3,
            timestamp: 1000
        });

        const normalizer = new PytestBddEventNormalizer({ runId, expectedCaseCount: 3 });
        const feedLine = (obj: Record<string, unknown>) => {
            const events = normalizer.feedChunk(JSON.stringify(obj) + '\n');
            for (const ev of events) {
                store.applyEvent(ev);
            }
        };

        // 1. Missing duration on both step and phase report + skipped step -> NO fake timing fabricated!
        feedLine({
            schemaVersion: 1,
            event: 'bdd_scenario_start',
            ts: 1100,
            data: { nodeid: 'tests/t.py::test_missing_dur', featurePath: featPath, featureName: 'Edge', scenarioName: 'Missing duration', scenarioLine: 2 }
        });
        feedLine({
            schemaVersion: 1,
            event: 'bdd_step_start',
            ts: 1110,
            data: { nodeid: 'tests/t.py::test_missing_dur', stepIndex: 0, keyword: 'Given', stepText: 'step without duration', stepLine: 3 }
        });
        feedLine({
            schemaVersion: 1,
            event: 'bdd_step_end',
            ts: 1200,
            data: {
                nodeid: 'tests/t.py::test_missing_dur',
                stepIndex: 0,
                keyword: 'Given',
                stepText: 'step without duration',
                stepLine: 3,
                status: 'passed',
                implFile: stepFilePath,
                implLine: 1
            }
        });
        feedLine({
            schemaVersion: 1,
            event: 'bdd_step_end',
            ts: 1250,
            data: {
                nodeid: 'tests/t.py::test_missing_dur',
                stepIndex: 1,
                keyword: 'When',
                stepText: 'skipped step',
                stepLine: 4,
                status: 'skipped'
            }
        });
        feedLine({
            schemaVersion: 1,
            event: 'phase_report',
            ts: 1300,
            data: { nodeid: 'tests/t.py::test_missing_dur', when: 'call', outcome: 'passed', isBdd: true }
        });
        feedLine({
            schemaVersion: 1,
            event: 'phase_report',
            ts: 1310,
            data: { nodeid: 'tests/t.py::test_missing_dur', when: 'teardown', outcome: 'passed', isBdd: true }
        });

        // 2. Step failure -> failureOrigin === 'step' with valid file:// implLocation
        feedLine({
            schemaVersion: 1,
            event: 'bdd_scenario_start',
            ts: 1400,
            data: { nodeid: 'tests/t.py::test_step_fail', featurePath: featPath, featureName: 'Edge', scenarioName: 'Step fail', scenarioLine: 2 }
        });
        feedLine({
            schemaVersion: 1,
            event: 'bdd_step_end',
            ts: 1450,
            data: {
                nodeid: 'tests/t.py::test_step_fail',
                stepIndex: 0,
                keyword: 'Given',
                stepText: 'failing step',
                stepLine: 3,
                status: 'failed',
                durationSec: 0.05,
                implFile: stepFilePath,
                implLine: 1,
                error: { message: 'AssertionError: bad value', exceptionType: 'AssertionError' }
            }
        });
        feedLine({
            schemaVersion: 1,
            event: 'phase_report',
            ts: 1460,
            data: {
                nodeid: 'tests/t.py::test_step_fail',
                when: 'call',
                outcome: 'failed',
                durationSec: 0.05,
                isBdd: true,
                error: { message: 'AssertionError: bad value', exceptionType: 'AssertionError' }
            }
        });
        feedLine({
            schemaVersion: 1,
            event: 'phase_report',
            ts: 1470,
            data: { nodeid: 'tests/t.py::test_step_fail', when: 'teardown', outcome: 'passed', durationSec: 0.01, isBdd: true }
        });

        // 3. Teardown failure after passing step -> failureOrigin === 'teardown'
        feedLine({
            schemaVersion: 1,
            event: 'bdd_scenario_start',
            ts: 1500,
            data: { nodeid: 'tests/t.py::test_td_after_pass', featurePath: featPath, featureName: 'Edge', scenarioName: 'Teardown after pass', scenarioLine: 2 }
        });
        feedLine({
            schemaVersion: 1,
            event: 'bdd_step_end',
            ts: 1520,
            data: {
                nodeid: 'tests/t.py::test_td_after_pass',
                stepIndex: 0,
                keyword: 'Given',
                stepText: 'passing step',
                stepLine: 3,
                status: 'passed',
                durationSec: 0.02
            }
        });
        feedLine({
            schemaVersion: 1,
            event: 'phase_report',
            ts: 1530,
            data: { nodeid: 'tests/t.py::test_td_after_pass', when: 'call', outcome: 'passed', durationSec: 0.02, isBdd: true }
        });
        feedLine({
            schemaVersion: 1,
            event: 'phase_report',
            ts: 1540,
            data: {
                nodeid: 'tests/t.py::test_td_after_pass',
                when: 'teardown',
                outcome: 'failed',
                durationSec: 0.01,
                isBdd: true,
                error: { message: 'RuntimeError: cleanup failed', exceptionType: 'RuntimeError' }
            }
        });

        store.applyEvent({ type: 'run_finished', runId, timestamp: 1600 });

        // Late post-terminal event MUST NOT override authoritative status and MUST be recorded in lateDiagnostics
        store.applyEvent({
            type: 'scenario_finished',
            runId,
            scenarioId: 'tests/t.py::test_td_after_pass',
            status: 'passed',
            endTime: 1700
        });

        store.selectRun(runId);
        store.selectScenario('tests/t.py::test_td_after_pass');

        const snap = buildInspectorSnapshot(store);
        assert.ok(snap.selectedRun);
        const missingDurSc = snap.selectedRun.scenarios.find(s => s.id === 'tests/t.py::test_missing_dur')!;
        assert.strictEqual(missingDurSc.durationMs, undefined, 'Missing framework duration must stay undefined (never fabricated)');
        assert.strictEqual(missingDurSc.timingSource, 'unavailable');
        assert.strictEqual(missingDurSc.steps[0].durationMs, undefined, 'Step with missing duration must stay undefined');
        assert.strictEqual(missingDurSc.steps[0].timingSource, 'unavailable');
        assert.ok(
            missingDurSc.steps[0].implementationLocation &&
                isAllowedOpenFileUri(missingDurSc.steps[0].implementationLocation.uri),
            'Step implFile must convert to an allowed file:// URI for Inspector navigation'
        );
        assert.strictEqual(missingDurSc.steps[1].status, 'skipped', 'Skipped step must preserve skipped status');

        const stepFailSc = snap.selectedRun.scenarios.find(s => s.id === 'tests/t.py::test_step_fail')!;
        assert.strictEqual(stepFailSc.failureOrigin, 'step');

        const tdSc = snap.selectedRun.scenarios.find(s => s.id === 'tests/t.py::test_td_after_pass')!;
        assert.strictEqual(tdSc.status, 'errored');
        assert.strictEqual(tdSc.failureOrigin, 'teardown');
        assert.strictEqual(tdSc.steps[0].status, 'passed');

        // Late diagnostic captured cleanly without mutating terminal teardown error
        assert.ok(snap.selectedRun.lateDiagnostics && snap.selectedRun.lateDiagnostics.length >= 1);

        // Selection preservation across snapshot projection
        const resolvedSel = resolveSelectionForRun(store.getSelection(), store.getRun(runId));
        assert.strictEqual(resolvedSel.runId, runId);
        assert.strictEqual(resolvedSel.scenarioId, 'tests/t.py::test_td_after_pass');

        // Generated webview script compiles cleanly and contains the new outcome/phase helpers
        const script = getExecutionInspectorScript(snap);
        assert.ok(script.length > 1000, 'Inspector client script must be non-empty');
        assert.doesNotThrow(() => new Function(script), 'Inspector client script must be syntactically valid JS');
        assert.ok(script.includes('Setup / Fixture Error'));
        assert.ok(script.includes('Strict XPASS'));
        assert.ok(script.includes('Timing unavailable'));
    });

    test('preserves pytest-bdd fingerprint version/filters, excludes hook steps from step costs, propagates timingComplete, and redacts sensitive Examples in UI failure clusters', () => {
        const store = new ExecutionResultStore();
        try {
            const runId = 'pytest-ins-audit-fixes';
            const fp = buildExecutionFingerprint({
                framework: 'pytest-bdd',
                mode: 'run',
                project: 'shop',
                selectionKind: 'partial',
                selectedCount: 1,
                additionalArgs: ['-m', 'smoke', '-k', 'checkout', '-x']
            });
            assert.ok(fp.selection.safeFilters.includes('-m=smoke'));
            assert.ok(fp.selection.safeFilters.includes('-k=checkout'));
            assert.ok(fp.selection.safeFilters.includes('-x'));
            assert.strictEqual(fp.selection.omittedUnsafeArgs, false);

            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'pytest-bdd Inspector Audit',
                framework: 'pytest-bdd',
                mode: 'run',
                workspaceId: 'file:///ws',
                capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
                fingerprint: fp,
                totalSelected: 2,
                timestamp: 2000
            });

            const normalizer = new PytestBddEventNormalizer({ runId });
            let seq = 0;
            const feed = (obj: Record<string, unknown>) => {
                for (const ev of normalizer.processEnvelope({ seq: ++seq, ...obj } as any)) {
                    store.applyEvent(ev);
                }
            };

            // 1. session_start version with spaces and '/' must survive SAFE_VERSION_PATTERN
            feed({
                schemaVersion: 1,
                event: 'session_start',
                ts: 2010,
                data: { pytestVersion: '9.2.0', pytestBddVersion: '9.0.1' }
            });

            // 2. Setup hook failure must NOT pollute cumulativeStepCosts
            feed({
                schemaVersion: 1,
                event: 'phase_report',
                ts: 2020,
                data: {
                    nodeid: 'tests/test_hook.py::test_setup_err',
                    when: 'setup',
                    outcome: 'failed',
                    durationSec: 0.05,
                    isBdd: true,
                    error: { message: 'RuntimeError: fixture boom', exceptionType: 'RuntimeError' }
                }
            });
            feed({
                schemaVersion: 1,
                event: 'phase_report',
                ts: 2030,
                data: {
                    nodeid: 'tests/test_hook.py::test_setup_err',
                    when: 'teardown',
                    outcome: 'passed',
                    durationSec: 0.01,
                    isBdd: true
                }
            });

            // 3. Incomplete phase timing (setup missing durationSec, call has durationSec) propagates timingComplete=false
            feed({
                schemaVersion: 1,
                event: 'phase_report',
                ts: 2040,
                data: {
                    nodeid: 'tests/test_partial_timing.py::test_incomplete_phase',
                    when: 'setup',
                    outcome: 'passed',
                    isBdd: true
                }
            });
            feed({
                schemaVersion: 1,
                event: 'phase_report',
                ts: 2050,
                data: {
                    nodeid: 'tests/test_partial_timing.py::test_incomplete_phase',
                    when: 'call',
                    outcome: 'passed',
                    durationSec: 0.04,
                    isBdd: true
                }
            });
            feed({
                schemaVersion: 1,
                event: 'phase_report',
                ts: 2060,
                data: {
                    nodeid: 'tests/test_partial_timing.py::test_incomplete_phase',
                    when: 'teardown',
                    outcome: 'passed',
                    durationSec: 0.01,
                    isBdd: true
                }
            });

            // 4. Sensitive Examples column secret inside failure error must be redacted in UI clusters & error views
            store.applyEvent({
                type: 'scenario_enqueued',
                runId,
                scenario: {
                    id: 'sc-secret-ex',
                    scenarioId: 'sc-secret-ex',
                    featureId: 'file:///ws/features/auth.feature',
                    featureName: 'Auth',
                    featureUri: 'file:///ws/features/auth.feature',
                    scenarioName: 'Login',
                    isOutlineExample: true,
                    exampleColumns: ['user', 'password'],
                    exampleValues: ['alice', 'UltraSecretPass42!'],
                    exampleLabel: 'alice | UltraSecretPass42!',
                    line: 10
                }
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId,
                scenarioId: 'sc-secret-ex',
                status: 'failed',
                endTime: 2070,
                error: {
                    message: 'AssertionError: login failed for UltraSecretPass42!',
                    exceptionType: 'AssertionError'
                }
            });

            store.applyEvent({ type: 'run_finished', runId, timestamp: 2100 });
            store.selectRun(runId);

            const run = store.getRun(runId)!;
            assert.strictEqual(
                run.fingerprint?.frameworkVersion,
                'pytest-bdd 9.0.1 / pytest 9.2.0',
                'pytest-bdd session_start version must populate run.fingerprint.frameworkVersion'
            );

            const partialSc = run.scenarios.find(s => s.id === 'tests/test_partial_timing.py::test_incomplete_phase')!;
            assert.strictEqual(partialSc.timingComplete, false, 'Missing setup phase duration must propagate timingComplete=false');

            const snap = buildInspectorSnapshot(store);
            assert.ok(snap.selectedRun);
            assert.strictEqual(
                snap.selectedRun.cumulativeStepCosts.some(c => /Fixture (setup|teardown)/i.test(c.displayLabel)),
                false,
                'Synthetic fixture hook steps must be excluded from cumulativeStepCosts'
            );

            const serializedClusters = JSON.stringify(snap.selectedRun.failureClusters);
            const secretScView = snap.selectedRun.scenarios.find(s => s.id === 'sc-secret-ex')!;
            assert.strictEqual(serializedClusters.includes('UltraSecretPass42!'), false, 'Failure clusters must redact sensitive Examples values');
            assert.strictEqual((secretScView.error?.message ?? '').includes('UltraSecretPass42!'), false, 'Error view must redact sensitive Examples values');
        } finally {
            store.dispose();
        }
    });

    test('Inspector webview renderers and controller preserve stale freshness, overhead guards, framework neutrality, and post-await disposal safety', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const symbolCache = new SymbolCache();
        let symbolLookupCalls = 0;
        symbolCache.getStepDefinitions = (async () => {
            symbolLookupCalls++;
            return [];
        }) as unknown as SymbolCache['getStepDefinitions'];

        const controller = new ExecutionInspectorController(
            store,
            symbolCache,
            {
                rerunTarget: async () => ({ executed: true }),
                debugTarget: async () => ({ executed: true })
            },
            10
        );

        try {
            const script = getExecutionInspectorScript(buildInspectorSnapshot(store));

            // Failures renderer checks 'modified' (not 'stale') for stale source state and uses framework-neutral setup/teardown text for non-pytest runs
            assert.ok(script.includes("selected.sourceFreshness.state === 'modified'"), 'Failures view must match assessHistoricalSourceFreshness state "modified"');
            assert.strictEqual(script.includes("selected.sourceFreshness.state === 'stale'"), false, 'Failures view must not check non-existent "stale" state');
            assert.ok(script.includes('A setup hook or test fixture raised an error'), 'Failures view must provide framework-neutral setup error text for non-pytest runs');
            assert.ok(script.includes('A teardown hook or test fixture failed'), 'Failures view must provide framework-neutral teardown error text for non-pytest runs');

            // Wall-Clock popover guards overheadMs against parallel overlap and incomplete timing
            assert.ok(script.includes('!perf.hasParallelOverlap'), 'Wall-Clock popover must guard overheadMs against parallel overlap');
            assert.ok(script.includes('!perf.timingIncomplete'), 'Wall-Clock popover must guard overheadMs against incomplete timing');

            // Outline parameter insights uses nearest-rank P50 matching analytics/statistics
            assert.ok(script.includes('Math.ceil(0.5 * allOutlineDurs.length) - 1'), 'Outline median duration must use nearest-rank P50 matching analytics/statistics');

            const runId = 'fw-neutral-run';
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'pytest-bdd Run',
                framework: 'pytest-bdd',
                mode: 'run',
                workspaceId: 'file:///ws/mixed',
                capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'scenario_enqueued',
                runId,
                scenario: {
                    id: 'sc-1',
                    scenarioId: 'sc-1',
                    featureId: 'file:///ws/mixed/features/a.feature',
                    featureName: 'A',
                    featureUri: 'file:///ws/mixed/features/a.feature',
                    scenarioName: 'Login',
                    isOutlineExample: false,
                    line: 3
                }
            });
            store.applyEvent({
                type: 'step_finished',
                runId,
                scenarioId: 'sc-1',
                stepId: 'st-1',
                index: 0,
                keyword: 'Given',
                text: 'a user exists',
                status: 'passed',
                durationMs: 5
            });
            store.applyEvent({ type: 'scenario_finished', runId, scenarioId: 'sc-1', status: 'passed', endTime: 1010 });
            store.applyEvent({ type: 'run_finished', runId, timestamp: 1020 });
            store.selectRun(runId);

            // resolveStepImpl on a pytest-bdd run must never cross-query Behave SymbolCache
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'resolveStepImpl',
                runId,
                scenarioId: 'sc-1',
                stepId: 'st-1'
            });
            assert.strictEqual(symbolLookupCalls, 0, 'pytest-bdd run must not query Behave SymbolCache for step implementations');

            // selectTab must keep uiState.selectedStepId synced with store selection
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'selectTab',
                tab: 'timeline',
                scenarioId: 'sc-1',
                stepId: 'st-1'
            });
            assert.strictEqual((controller as any).uiState.selectedStepId, 'st-1', 'selectTab must sync uiState.selectedStepId');

            // Rejected stale scenarioId must leave store selection intact while resyncing open webview
            const beforeSel = store.getSelection();
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'selectScenario',
                scenarioId: 'sc-nonexistent',
                tab: 'failures'
            });
            assert.deepStrictEqual(store.getSelection(), beforeSel, 'Stale scenarioId must not mutate store selection');

            // Post-await disposal safety: disposing controller mid-handleWebviewMessage prevents post-await side effects
            controller.dispose();
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'openSource',
                uri: 'file:///ws/mixed/features/a.feature',
                line: 3
            });
            assert.strictEqual(controller.isOpen(), false);
        } finally {
            controller.dispose();
            symbolCache.dispose();
            store.dispose();
        }
    });

    test('surfaces meaningful assertion summaries instead of diff pointer guides across fixture failure, --tb=short, cards, clusters, and export', async function () {
        this.timeout(30000);
        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytestBddExecutionInspector.failureSummaries', requirePytestBdd: true })) {
            return;
        }

        const assetsDir = path.join(REPO_ROOT, 'assets');
        const pyPath = process.env.PYTHONPATH
            ? `${assetsDir}${path.delimiter}${process.env.PYTHONPATH}`
            : assetsDir;
        const diffGuideOnlyRe = /^(?:\?\s*[\^~+\-\s]+|[\^~+\-=?|]+(?:\s+[\^~+\-=?|]+)*)$/;

        // 1. Official fixture test_deliberate_assertion_failure must surface the real assertion cause, not "?       ^"
        {
            const fixtureDir = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'pytest_bdd_project');
            const outDir = makeTempDir('gherkin-pytest-delib-fail-');
            const evFile = path.join(outDir, 'events-delib.ndjson');
            const runRes: cp.SpawnSyncReturns<string> = cp.spawnSync(
                localProbe.pythonExe!,
                ['-m', 'pytest', '-q', '-p', 'vscode_pytest_bdd_reporter', '-k', 'test_deliberate_assertion_failure', fixtureDir],
                {
                    cwd: fixtureDir,
                    encoding: 'utf8',
                    shell: false,
                    env: {
                        ...process.env,
                        PYTHONDONTWRITEBYTECODE: '1',
                        PYTHONPATH: pyPath,
                        [PYTEST_EVENTS_CHANNEL_ENV]: evFile
                    }
                }
            );
            assert.strictEqual(runRes.status, 1, `Expected deliberate failure exit 1, got ${runRes.status}\n${runRes.stdout}\n${runRes.stderr}`);

            const runId = 'delib-fail-run';
            const store = new ExecutionResultStore();
            disposables.push(store);
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Deliberate failure fixture run',
                framework: 'pytest-bdd',
                mode: 'run',
                workspaceId: vscode.Uri.file(fixtureDir).toString(),
                capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
                totalSelected: 1,
                timestamp: Date.now()
            });

            const normalizer = new PytestBddEventNormalizer({ runId, expectedCaseCount: 1 });
            const rawNdjson = fs.readFileSync(evFile, 'utf8');
            const events = [
                ...normalizer.feedChunk(rawNdjson),
                ...normalizer.finalizeSession({ exitCode: runRes.status }).events
            ];
            for (const ev of events) {
                store.applyEvent(ev);
            }
            store.applyEvent({ type: 'run_finished', runId, timestamp: Date.now() });
            store.selectRun(runId);

            const scenarioFinished = events.find(e => e.type === 'scenario_finished');
            assert.ok(scenarioFinished && scenarioFinished.type === 'scenario_finished' && scenarioFinished.error, 'scenario_finished must carry an error');
            assert.strictEqual(
                diffGuideOnlyRe.test(scenarioFinished.error.message.trim()),
                false,
                `scenario_finished error message must not be a visual diff pointer, got: ${JSON.stringify(scenarioFinished.error.message)}`
            );
            assert.ok(
                scenarioFinished.error.message.includes("Expected 'carol:999:0::root' but got 'carol:5:0::root'"),
                `Expected readable assertion cause in scenario_finished.error.message, got: ${scenarioFinished.error.message}`
            );
            assert.ok(
                scenarioFinished.error.stackTrace &&
                    scenarioFinished.error.stackTrace.includes('carol:999:0::root') &&
                    scenarioFinished.error.stackTrace.includes('carol:5:0::root'),
                'Detailed traceback with assertion diff must be preserved'
            );

            // Must not duplicate step failure and call phase failure
            const snap = buildInspectorSnapshot(store);
            assert.ok(snap.selectedRun);
            assert.strictEqual(snap.selectedRun.counts.failedTotal, 1);
            assert.strictEqual(snap.selectedRun.failureClusters.length, 1);
            assert.strictEqual(snap.selectedRun.failureClusters[0].count, 1);
            const sc = snap.selectedRun.scenarios[0];
            assert.strictEqual(sc.steps.filter(s => s.status === 'failed' || s.status === 'errored').length, 1, 'Exactly one failing step must be recorded');
            assert.strictEqual(sc.steps.some(s => s.isHook), false, 'Call phase step failure must not emit a duplicate hook step');

            const exported = buildSanitizedExecutionReport(store.getRun(runId)!);
            assert.ok(
                exported.scenarios[0].failureMessage &&
                    exported.scenarios[0].failureMessage.includes("Expected 'carol:999:0::root'"),
                `Exported failureMessage must carry the assertion cause, got: ${exported.scenarios[0].failureMessage}`
            );
        }

        // 2. Two distinct string diffs sharing the exact same diff pointer ("?       ^"), simple assert, fixture error with secret, across default and --tb=short
        const root = makeTempDir('gherkin-pytest-failure-modes-');
        writeFile(root, 'pytest.ini', '[pytest]\n');
        const featPath = writeFile(
            root,
            'features/summaries.feature',
            [
                'Feature: Failure Summaries',
                '  Scenario: Order diff',
                '    Given order string assertion fails',
                '  Scenario: Invoice diff',
                '    Given invoice string assertion fails',
                '  Scenario: Simple numeric assert',
                '    Given numeric assertion fails',
                '  Scenario: Fixture setup exception',
                '    Given failing setup fixture is used'
            ].join('\n')
        );
        writeFile(
            root,
            'tests/test_summaries.py',
            [
                'import pytest',
                'from pytest_bdd import given, scenarios',
                '',
                `scenarios(r"${featPath}")`,
                '',
                '@pytest.fixture',
                'def failing_dep():',
                '    raise RuntimeError("dependency auth failed: Bearer topsecretvalue99999")',
                '',
                '@given("order string assertion fails")',
                'def step_order_diff():',
                '    assert "order_1_tail" == "order_2_tail"',
                '',
                '@given("invoice string assertion fails")',
                'def step_invoice_diff():',
                '    assert "invoi_1_tail" == "invoi_2_tail"',
                '',
                '@given("numeric assertion fails")',
                'def step_numeric_assert():',
                '    count = 1',
                '    assert count == 2',
                '',
                '@given("failing setup fixture is used")',
                'def step_fixture_fail(failing_dep):',
                '    assert failing_dep is not None',
                ''
            ].join('\n')
        );

        for (const tbMode of ['auto', 'short'] as const) {
            const evFile = path.join(root, `events-${tbMode}.ndjson`);
            const runRes: cp.SpawnSyncReturns<string> = cp.spawnSync(
                localProbe.pythonExe!,
                ['-m', 'pytest', '-q', `--tb=${tbMode}`, '-p', 'vscode_pytest_bdd_reporter', root],
                {
                    cwd: root,
                    encoding: 'utf8',
                    shell: false,
                    env: {
                        ...process.env,
                        PYTHONDONTWRITEBYTECODE: '1',
                        PYTHONPATH: pyPath,
                        [PYTEST_EVENTS_CHANNEL_ENV]: evFile
                    }
                }
            );
            assert.strictEqual(runRes.status, 1, `tb=${tbMode}: expected exit 1, got ${runRes.status}\n${runRes.stdout}\n${runRes.stderr}`);

            const runId = `summary-modes-${tbMode}`;
            const store = new ExecutionResultStore();
            disposables.push(store);
            store.applyEvent({
                type: 'run_started',
                runId,
                name: `Summary modes (${tbMode})`,
                framework: 'pytest-bdd',
                mode: 'run',
                workspaceId: vscode.Uri.file(root).toString(),
                capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
                totalSelected: 4,
                timestamp: Date.now()
            });

            const normalizer = new PytestBddEventNormalizer({
                runId,
                expectedCaseCount: 4,
                resolveNodeId: nid => {
                    const scenarioNameMap: Record<string, string> = {
                        test_order_diff: 'Order diff',
                        test_invoice_diff: 'Invoice diff',
                        test_simple_numeric_assert: 'Simple numeric assert',
                        test_fixture_setup_exception: 'Fixture setup exception'
                    };
                    const fnName = nid.split('::').pop() || nid;
                    return {
                        id: nid,
                        featureId: vscode.Uri.file(featPath).toString(),
                        featureName: 'Failure Summaries',
                        featureUri: vscode.Uri.file(featPath).toString(),
                        scenarioId: nid,
                        scenarioName: scenarioNameMap[fnName] || fnName,
                        isOutlineExample: false
                    };
                }
            });
            const rawNdjson = fs.readFileSync(evFile, 'utf8');
            const events = [
                ...normalizer.feedChunk(rawNdjson),
                ...normalizer.finalizeSession({ exitCode: runRes.status }).events
            ];
            for (const ev of events) {
                store.applyEvent(ev);
            }
            store.applyEvent({ type: 'run_finished', runId, timestamp: Date.now() });
            store.selectRun(runId);

            const rawRun = store.getRun(runId)!;
            const snap = buildInspectorSnapshot(store);
            assert.ok(snap.selectedRun);
            const runView = snap.selectedRun;
            assert.strictEqual(runView.counts.failedTotal, 4, `tb=${tbMode}: expected 4 failed/errored scenarios`);

            const byName = new Map(runView.scenarios.map(s => [s.scenarioName, s]));
            const orderSc = byName.get('Order diff')!;
            const invoiceSc = byName.get('Invoice diff')!;
            const numericSc = byName.get('Simple numeric assert')!;
            const fixtureSc = byName.get('Fixture setup exception')!;
            assert.ok(orderSc && invoiceSc && numericSc && fixtureSc, `tb=${tbMode}: all 4 scenarios must be present`);

            for (const sc of [orderSc, invoiceSc, numericSc, fixtureSc]) {
                assert.ok(sc.error && sc.error.message, `tb=${tbMode}: ${sc.scenarioName} must have an error message`);
                assert.strictEqual(
                    diffGuideOnlyRe.test(sc.error.message.trim()),
                    false,
                    `tb=${tbMode}: ${sc.scenarioName} card message must not be a diff pointer, got: ${sc.error.message}`
                );
                const headline = extractErrorHeadline(sc.error);
                assert.strictEqual(
                    diffGuideOnlyRe.test(headline.trim()),
                    false,
                    `tb=${tbMode}: ${sc.scenarioName} headline must not be a diff pointer, got: ${headline}`
                );
            }

            assert.ok(orderSc.error!.message.includes('order_1_tail'), `tb=${tbMode}: order diff summary must show order assertion, got: ${orderSc.error!.message}`);
            assert.ok(invoiceSc.error!.message.includes('invoi_1_tail'), `tb=${tbMode}: invoice diff summary must show invoice assertion, got: ${invoiceSc.error!.message}`);
            assert.ok(numericSc.error!.message.includes('assert 1 == 2'), `tb=${tbMode}: simple assert summary must show 'assert 1 == 2', got: ${numericSc.error!.message}`);
            assert.ok(fixtureSc.error!.message.includes('dependency auth failed'), `tb=${tbMode}: fixture error must show cause, got: ${fixtureSc.error!.message}`);
            assert.strictEqual(fixtureSc.error!.message.includes('topsecretvalue99999'), false, `tb=${tbMode}: fixture error summary must redact Bearer token before sending`);
            assert.strictEqual((fixtureSc.error!.stackTrace || '').includes('topsecretvalue99999'), false, `tb=${tbMode}: fixture traceback must redact Bearer token`);

            // Two distinct string diffs with identical "?       ^" guide must produce distinct clusters
            const clusters = computeFailureClusters(rawRun);
            assert.strictEqual(clusters.length, 4, `tb=${tbMode}: all 4 distinct failures must stay in 4 distinct clusters, got ${clusters.map(c => c.signature).join(' | ')}`);
            const orderCluster = clusters.find(c => c.scenarioIds.includes(orderSc.id))!;
            const invoiceCluster = clusters.find(c => c.scenarioIds.includes(invoiceSc.id))!;
            assert.ok(orderCluster && invoiceCluster);
            assert.notStrictEqual(orderCluster.id, invoiceCluster.id, `tb=${tbMode}: distinct string diffs with identical diff pointer must not merge`);
            assert.ok(orderCluster.signature.includes('order_1_tail'), `tb=${tbMode}: order cluster signature must match first readable cause`);
            assert.ok(invoiceCluster.signature.includes('invoi_1_tail'), `tb=${tbMode}: invoice cluster signature must match first readable cause`);

            // Export must match readable causes and never leak raw diff pointers or secrets
            const report = buildSanitizedExecutionReport(rawRun);
            assert.strictEqual(report.failureClusters.length, 4);
            for (const row of report.scenarios) {
                assert.ok(row.failureMessage && !diffGuideOnlyRe.test(row.failureMessage.trim()), `tb=${tbMode}: exported failureMessage must be meaningful, got: ${row.failureMessage}`);
                assert.strictEqual(row.failureMessage.includes('topsecretvalue99999'), false);
            }
            const orderRow = report.scenarios.find(r => r.scenarioName === 'Order diff')!;
            const invoiceRow = report.scenarios.find(r => r.scenarioName === 'Invoice diff')!;
            assert.ok(orderRow.failureMessage!.includes('order_1_tail'));
            assert.ok(invoiceRow.failureMessage!.includes('invoi_1_tail'));
        }

        // 3. Normalizer fallback: legacy/degraded phase_report whose message is "?       ^" recovers readable cause from traceback or failing step
        {
            const runId = 'legacy-diff-pointer-fallback';
            const normalizer = new PytestBddEventNormalizer({ runId, expectedCaseCount: 2 });
            let seq = 1;
            const feed = (event: string, data: Record<string, unknown>) =>
                normalizer.processEnvelope({ schemaVersion: 1, seq: seq++, ts: 1000 + seq, event, data } as any);

            // Case A: step failure + degraded phase_report message "?       ^"
            const evsA = [
                ...feed('bdd_scenario_start', { nodeid: 'tests/t.py::test_a', scenarioName: 'A' }),
                ...feed('bdd_step_end', {
                    nodeid: 'tests/t.py::test_a',
                    stepIndex: 0,
                    keyword: 'Then',
                    stepText: 'balance matches',
                    status: 'failed',
                    error: {
                        exceptionType: 'AssertionError',
                        message: "Expected 'a1' but got 'a2'\nassert 'a2' == 'a1'\n  - a1\n  ?  ^\n  + a2\n  ?  ^"
                    }
                }),
                ...feed('phase_report', {
                    nodeid: 'tests/t.py::test_a',
                    when: 'call',
                    outcome: 'failed',
                    isBdd: true,
                    error: {
                        message: '?       ^',
                        traceback: "E       AssertionError: Expected 'a1' but got 'a2'\nE       assert 'a2' == 'a1'\nE         - a1\nE         ?       ^\nE         + a2\nE         ?       ^"
                    }
                }),
                ...feed('phase_report', { nodeid: 'tests/t.py::test_a', when: 'teardown', outcome: 'passed', isBdd: true })
            ];
            const finA = evsA.find(e => e.type === 'scenario_finished');
            assert.ok(finA && finA.type === 'scenario_finished' && finA.error);
            assert.strictEqual(diffGuideOnlyRe.test(finA.error.message.trim()), false);
            assert.ok(finA.error.message.includes("Expected 'a1' but got 'a2'"));

            // Case B: phase_report only (no bdd_step_end) with degraded message "?       ^" recovers from traceback E-lines
            const evsB = [
                ...feed('phase_report', {
                    nodeid: 'tests/t.py::test_b',
                    when: 'call',
                    outcome: 'failed',
                    isBdd: true,
                    error: {
                        message: '?       ^',
                        traceback: "tests/t.py:12: in test_b\n    assert 'b1' == 'b2'\nE       AssertionError: assert 'b1' == 'b2'\nE         - b2\nE         ?       ^\nE         + b1\nE         ?       ^"
                    }
                }),
                ...feed('phase_report', { nodeid: 'tests/t.py::test_b', when: 'teardown', outcome: 'passed', isBdd: true })
            ];
            const finB = evsB.find(e => e.type === 'scenario_finished');
            assert.ok(finB && finB.type === 'scenario_finished' && finB.error);
            assert.strictEqual(diffGuideOnlyRe.test(finB.error.message.trim()), false);
            assert.ok(finB.error.message.includes("assert 'b1' == 'b2'"));
        }
    });
});
