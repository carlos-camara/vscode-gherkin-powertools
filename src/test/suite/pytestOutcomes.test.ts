import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    PYTEST_BDD_EXECUTION_CAPABILITIES,
    PYTEST_BDD_FRAMEWORK_CAPABILITIES,
    PYTEST_EXIT_CODE,
    PytestPhaseReport,
    buildNormalizedEventsForPytestCase,
    computeLogicalCaseAttemptSummary,
    normalizePytestCaseOutcome,
    normalizePytestPhaseReport,
    normalizePytestRunOutcome
} from '../../executionInspector/pytestOutcomes';
import { ExecutionResultStore } from '../../executionInspector/store';
import { computeExecutionCounts } from '../../executionInspector/models';
import {
    createExecutionAttemptIdentity,
    createFeatureScenarioIdentity,
    createHistoricalIdentitySnapshot,
    createLogicalCaseIdentity
} from '../../frameworks/identities';

import { probeLocalPytest } from './helpers/pytestProbe';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const PYTHON_CMD = probeLocalPytest().pythonExe || (process.platform === 'win32' ? 'python' : 'python3');

interface CapturedPytestReport {
    nodeid: string;
    when: 'setup' | 'call' | 'teardown';
    outcome: 'passed' | 'failed' | 'skipped';
    wasxfail?: string;
    duration?: number;
    longrepr?: string;
}

suite('Normalized Pytest Outcomes & Capabilities Test Suite', () => {
    test('pytestOutcomes module stays pure (zero vscode) and declares truthful pytest-bdd capabilities', () => {
        const src = fs.readFileSync(
            path.join(REPO_ROOT, 'src', 'executionInspector', 'pytestOutcomes.ts'),
            'utf8'
        );
        assert.strictEqual(
            /import\s+.*from\s+['"]vscode['"]/.test(src),
            false,
            'src/executionInspector/pytestOutcomes.ts must remain vscode-free'
        );
        assert.strictEqual(PYTEST_BDD_EXECUTION_CAPABILITIES.scenarioStatus, true);
        assert.strictEqual(PYTEST_BDD_EXECUTION_CAPABILITIES.hookDurations, true);
        assert.strictEqual(PYTEST_BDD_EXECUTION_CAPABILITIES.outlineExampleGranularity, true);
        assert.strictEqual(PYTEST_BDD_EXECUTION_CAPABILITIES.debugging, true);
        assert.strictEqual(PYTEST_BDD_FRAMEWORK_CAPABILITIES.trustedCollection, true);
        assert.deepStrictEqual(PYTEST_BDD_FRAMEWORK_CAPABILITIES.execution, PYTEST_BDD_EXECUTION_CAPABILITIES);
    });

    test('models setup/call/teardown phases separately and preserves skip, xfail, xpass, strict xpass, deselection, interruption, and unknown durations', () => {
        // 1. Setup error (call never ran) -> errored (setup_error), unknown duration stays undefined
        const setupFail = normalizePytestCaseOutcome({
            reports: [
                {
                    when: 'setup',
                    outcome: 'failed',
                    durationSec: null,
                    error: { message: 'Fixture database unavailable' }
                },
                {
                    when: 'teardown',
                    outcome: 'passed',
                    durationSec: undefined
                }
            ]
        });
        assert.strictEqual(setupFail.status, 'errored');
        assert.strictEqual(setupFail.detail, 'setup_error');
        assert.strictEqual(setupFail.nativeTestState, 'errored');
        assert.strictEqual(setupFail.phases.setup?.status, 'errored');
        assert.strictEqual(setupFail.phases.call, undefined);
        assert.strictEqual(setupFail.durationMs, undefined, 'Unknown durations must stay undefined, never 0');
        assert.strictEqual(setupFail.timingSource, 'unavailable');
        assert.strictEqual(setupFail.timingComplete, false);

        // 2. Passing call + failing teardown -> combined status MUST be errored (never false pass!)
        const teardownFail = normalizePytestCaseOutcome({
            reports: [
                { when: 'setup', outcome: 'passed', durationSec: 0.01 },
                { when: 'call', outcome: 'passed', durationSec: 0.025 },
                {
                    when: 'teardown',
                    outcome: 'failed',
                    durationSec: 0.005,
                    error: { message: 'RuntimeError: failed to close handle' }
                }
            ]
        });
        assert.strictEqual(teardownFail.status, 'errored');
        assert.strictEqual(teardownFail.detail, 'teardown_error');
        assert.strictEqual(teardownFail.nativeTestState, 'errored');
        assert.strictEqual(teardownFail.phases.call?.status, 'passed');
        assert.strictEqual(teardownFail.phases.teardown?.status, 'errored');
        assert.strictEqual(teardownFail.durationMs, 40);
        assert.strictEqual(teardownFail.timingSource, 'framework');
        assert.strictEqual(teardownFail.timingComplete, true);

        // 3. Explicit skip (setup skipped, zero duration stays unavailable)
        const skipped = normalizePytestCaseOutcome({
            reports: [
                { when: 'setup', outcome: 'skipped', durationSec: 0, skipReason: 'Requires feature flag' },
                { when: 'teardown', outcome: 'passed', durationSec: 0 }
            ]
        });
        assert.strictEqual(skipped.status, 'skipped');
        assert.strictEqual(skipped.detail, 'skipped');
        assert.strictEqual(skipped.nativeTestState, 'skipped');
        assert.strictEqual(skipped.isExpectedFailure, false);
        assert.strictEqual(skipped.skipReason, 'Requires feature flag');
        assert.strictEqual(skipped.phases.setup?.durationMs, undefined);

        // 4. xfail (expected failure) -> skipped with isExpectedFailure=true, does NOT fail run
        const xfail = normalizePytestCaseOutcome({
            reports: [
                { when: 'setup', outcome: 'passed', durationSec: 0.002 },
                { when: 'call', outcome: 'skipped', wasxfail: 'known upstream bug #42', durationSec: 0.01 },
                { when: 'teardown', outcome: 'passed', durationSec: 0.001 }
            ]
        });
        assert.strictEqual(xfail.status, 'skipped');
        assert.strictEqual(xfail.detail, 'xfail');
        assert.strictEqual(xfail.nativeTestState, 'skipped');
        assert.strictEqual(xfail.isExpectedFailure, true);
        assert.strictEqual(xfail.isUnexpectedPass, false);
        assert.ok(xfail.skipReason?.includes('xfail: known upstream bug #42'));

        // 5. Non-strict xpass -> passed with isUnexpectedPass=true, isStrictXpass=false
        const xpass = normalizePytestCaseOutcome({
            reports: [
                { when: 'setup', outcome: 'passed', durationSec: 0.001 },
                { when: 'call', outcome: 'passed', wasxfail: 'temporary bug', durationSec: 0.004 },
                { when: 'teardown', outcome: 'passed', durationSec: 0.001 }
            ]
        });
        assert.strictEqual(xpass.status, 'passed');
        assert.strictEqual(xpass.detail, 'xpass');
        assert.strictEqual(xpass.nativeTestState, 'passed');
        assert.strictEqual(xpass.isUnexpectedPass, true);
        assert.strictEqual(xpass.isStrictXpass, false);

        // 6. Strict xpass -> failed with isStrictXpass=true (via [XPASS(strict)] or strictXpass flag)
        const strictXpass = normalizePytestCaseOutcome({
            reports: [
                { when: 'setup', outcome: 'passed', durationSec: 0.001 },
                {
                    when: 'call',
                    outcome: 'failed',
                    durationSec: 0.005,
                    error: { message: '[XPASS(strict)] bug is fixed now' }
                },
                { when: 'teardown', outcome: 'passed', durationSec: 0.001 }
            ]
        });
        assert.strictEqual(strictXpass.status, 'failed');
        assert.strictEqual(strictXpass.detail, 'xpass_strict');
        assert.strictEqual(strictXpass.nativeTestState, 'failed');
        assert.strictEqual(strictXpass.isUnexpectedPass, true);
        assert.strictEqual(strictXpass.isStrictXpass, true);

        // 7. Deselection -> not_executed (never passed or skipped)
        const deselected = normalizePytestCaseOutcome({
            deselected: true,
            deselectionReason: 'Filtered by -k smoke'
        });
        assert.strictEqual(deselected.status, 'not_executed');
        assert.strictEqual(deselected.detail, 'deselected');
        assert.strictEqual(deselected.nativeTestState, 'not_executed');
        assert.strictEqual(deselected.isDeselected, true);

        // 8. Interruption & cancellation -> cancelled
        const interrupted = normalizePytestCaseOutcome({ interrupted: true });
        assert.strictEqual(interrupted.status, 'cancelled');
        assert.strictEqual(interrupted.detail, 'interrupted');
        assert.strictEqual(interrupted.nativeTestState, 'cancelled');

        // 9. Missing call event -> unknown (NEVER a false pass!)
        const missingCall = normalizePytestCaseOutcome({
            reports: [{ when: 'setup', outcome: 'passed', durationSec: 0.002 }]
        });
        assert.strictEqual(missingCall.status, 'unknown');
        assert.strictEqual(missingCall.detail, 'missing_events');
        assert.strictEqual(missingCall.nativeTestState, 'unknown');
        assert.strictEqual(missingCall.hasMissingEvents, true);

        // 10. Negative/NaN duration stays unavailable; observed fallback marked 'observed'
        const observedOnly = normalizePytestPhaseReport({
            when: 'call',
            outcome: 'passed',
            durationSec: Number.NaN,
            observedElapsedMs: 17.4
        });
        assert.strictEqual(observedOnly.durationMs, 17);
        assert.strictEqual(observedOnly.timingSource, 'observed');
    });

    test('reconciles pytest exit codes (0, 1, 2, 3, 4, 5), missing events, collection errors, and late events with ExecutionResultStore without false passes', () => {
        const passingCase = normalizePytestCaseOutcome({
            reports: [
                { when: 'setup', outcome: 'passed', durationSec: 0.005 },
                { when: 'call', outcome: 'passed', durationSec: 0.015 },
                { when: 'teardown', outcome: 'passed', durationSec: 0.002 }
            ]
        });
        const missingCase = normalizePytestCaseOutcome({ reports: [] });

        // Exit 0 with all passing -> passed
        const okRun = normalizePytestRunOutcome({
            exitCode: PYTEST_EXIT_CODE.OK,
            expectedCaseCount: 1,
            cases: [passingCase]
        });
        assert.strictEqual(okRun.runStatus, 'passed');
        assert.strictEqual(okRun.missingEvents, false);

        // Exit 0 with 0 reported cases when 2 were selected -> errored (NO false pass!)
        const zeroEvents = normalizePytestRunOutcome({
            exitCode: PYTEST_EXIT_CODE.OK,
            expectedCaseCount: 2,
            cases: []
        });
        assert.strictEqual(zeroEvents.runStatus, 'errored');
        assert.strictEqual(zeroEvents.exitCodeCategory, 'missing_events');
        assert.strictEqual(zeroEvents.missingEvents, true);

        // Exit 0 with a case missing its call event -> errored (NO false pass!)
        const partialMissing = normalizePytestRunOutcome({
            exitCode: PYTEST_EXIT_CODE.OK,
            expectedCaseCount: 2,
            cases: [passingCase, missingCase]
        });
        assert.strictEqual(partialMissing.runStatus, 'errored');
        assert.strictEqual(partialMissing.missingEvents, true);

        // Exit 5 (NO_TESTS_COLLECTED) -> errored with noTestsCollected=true
        const noTests = normalizePytestRunOutcome({
            exitCode: PYTEST_EXIT_CODE.NO_TESTS_COLLECTED,
            expectedCaseCount: 1,
            cases: [],
            deselectedCount: 1
        });
        assert.strictEqual(noTests.runStatus, 'errored');
        assert.strictEqual(noTests.noTestsCollected, true);
        assert.strictEqual(noTests.exitCodeCategory, 'no_tests_collected');

        // Exit 2 (INTERRUPTED) -> cancelled; exit 2 with collection error -> errored
        const interruptedRun = normalizePytestRunOutcome({
            exitCode: PYTEST_EXIT_CODE.INTERRUPTED,
            expectedCaseCount: 2,
            cases: [passingCase]
        });
        assert.strictEqual(interruptedRun.runStatus, 'cancelled');

        const collectionErrRun = normalizePytestRunOutcome({
            exitCode: PYTEST_EXIT_CODE.INTERRUPTED,
            expectedCaseCount: 1,
            cases: [],
            collectionErrors: [
                {
                    nodeid: 'tests/test_broken.py',
                    outcome: 'failed',
                    error: { message: 'SyntaxError: invalid syntax' }
                }
            ]
        });
        assert.strictEqual(collectionErrRun.runStatus, 'errored');
        assert.strictEqual(collectionErrRun.hasCollectionErrors, true);
        assert.strictEqual(collectionErrRun.exitCodeCategory, 'collection_error');

        // Exit 3 (INTERNAL_ERROR) & Exit 4 (USAGE_ERROR) -> errored
        assert.strictEqual(
            normalizePytestRunOutcome({ exitCode: PYTEST_EXIT_CODE.INTERNAL_ERROR, expectedCaseCount: 1, cases: [] }).runStatus,
            'errored'
        );
        assert.strictEqual(
            normalizePytestRunOutcome({ exitCode: PYTEST_EXIT_CODE.USAGE_ERROR, expectedCaseCount: 1, cases: [] }).runStatus,
            'errored'
        );

        // Late events after terminal run_finished in ExecutionResultStore are rejected and recorded in lateDiagnostics
        const store = new ExecutionResultStore();
        try {
            const teardownFailureCase = normalizePytestCaseOutcome({
                reports: [
                    { when: 'setup', outcome: 'passed', durationSec: 0.005 },
                    { when: 'call', outcome: 'passed', durationSec: 0.01 },
                    { when: 'teardown', outcome: 'failed', durationSec: 0.003, error: { message: 'Teardown boom' } }
                ]
            });

            store.applyEvent({
                type: 'run_started',
                runId: 'pytest-run-1',
                name: 'pytest-bdd Run',
                framework: 'pytest-bdd',
                mode: 'run',
                workspaceId: 'file:///ws/pytest',
                capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'scenario_started',
                runId: 'pytest-run-1',
                scenarioId: 'sc-1',
                featureId: 'f-1',
                featureName: 'Payments',
                scenarioName: 'Charge card',
                timestamp: 1010
            });
            for (const ev of buildNormalizedEventsForPytestCase('pytest-run-1', 'sc-1', teardownFailureCase, 1050)) {
                store.applyEvent(ev);
            }
            const runVerdict = normalizePytestRunOutcome({
                exitCode: PYTEST_EXIT_CODE.TESTS_FAILED,
                expectedCaseCount: 1,
                cases: [teardownFailureCase]
            });
            store.applyEvent({
                type: 'run_finished',
                runId: 'pytest-run-1',
                status: runVerdict.runStatus,
                timestamp: 1060
            });

            // Inject late conflicting event after terminal run finish
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'pytest-run-1',
                scenarioId: 'sc-1',
                status: 'passed',
                endTime: 1090
            });

            const run = store.getRun('pytest-run-1')!;
            assert.strictEqual(run.status, 'failed');
            assert.strictEqual(run.scenarios[0].status, 'errored');
            assert.strictEqual(run.scenarios[0].steps.filter(s => s.isHook).length, 2);
            assert.ok((run.lateDiagnostics?.length ?? 0) >= 1, 'Late event after terminal run must be recorded and ignored');

            const counts = computeExecutionCounts(run);
            assert.strictEqual(counts.total, 1);
            assert.strictEqual(counts.errored, 1);
            assert.strictEqual(counts.passed, 0);
        } finally {
            store.dispose();
        }
    });

    test('keeps logical case counts strictly separate from execution attempt counts across retries', () => {
        const root = 'file:///ws/retries';
        const feat = 'file:///ws/retries/features/flaky.feature';
        const scA = createFeatureScenarioIdentity({ featureUri: feat, scenarioName: 'Flaky payment' }, { platform: 'linux' });
        const scB = createFeatureScenarioIdentity({ featureUri: feat, scenarioName: 'Stable refund' }, { platform: 'linux' });
        const logicalA = createLogicalCaseIdentity({ projectRootUri: root, frameworkId: 'pytest-bdd', scenario: scA }, { platform: 'linux' });
        const logicalB = createLogicalCaseIdentity({ projectRootUri: root, frameworkId: 'pytest-bdd', scenario: scB }, { platform: 'linux' });

        const snapA1 = createHistoricalIdentitySnapshot({
            logicalCase: logicalA,
            attempt: createExecutionAttemptIdentity({ runId: 'r1', logicalCaseId: logicalA.id, attemptNumber: 1 }),
            capturedAt: 100
        });
        const snapA2 = createHistoricalIdentitySnapshot({
            logicalCase: logicalA,
            attempt: createExecutionAttemptIdentity({ runId: 'r1', logicalCaseId: logicalA.id, attemptNumber: 2 }),
            capturedAt: 200
        });
        const snapB1 = createHistoricalIdentitySnapshot({
            logicalCase: logicalB,
            attempt: createExecutionAttemptIdentity({ runId: 'r1', logicalCaseId: logicalB.id, attemptNumber: 1 }),
            capturedAt: 300
        });

        const summary = computeLogicalCaseAttemptSummary([
            { id: 'sc-a-attempt-1', status: 'failed', executionIdentity: snapA1 },
            { id: 'sc-a-attempt-2', status: 'passed', executionIdentity: snapA2 },
            { id: 'sc-b-attempt-1', status: 'failed', executionIdentity: snapB1 }
        ]);

        assert.strictEqual(summary.logicalCaseCount, 2, 'Two logical cases must not be inflated to 3 by retries');
        assert.strictEqual(summary.attemptCount, 3, 'Total attempts must count all 3 executions');
        assert.strictEqual(summary.retriedLogicalCaseCount, 1);
        assert.strictEqual(summary.logicalCounts.passed, 1);
        assert.strictEqual(summary.logicalCounts.failed, 1);
        assert.strictEqual(summary.logicalCounts.passRatePercent, 50);
        assert.strictEqual(summary.attemptCounts.passed, 1);
        assert.strictEqual(summary.attemptCounts.failed, 2);
    });

    test('real pytest runtime outcomes (pass, fail, skip, xfail, xpass, strict xpass, setup/teardown error, deselection, exit 5) match normalized semantics', () => {
        const pytestCheck = cp.spawnSync(PYTHON_CMD, ['-m', 'pytest', '--version'], {
            shell: false,
            encoding: 'utf8',
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
        });
        if (pytestCheck.status !== 0) {
            // Honest negative verification on hosts without pytest installed
            const missingRun = normalizePytestRunOutcome({
                exitCode: pytestCheck.status,
                expectedCaseCount: 1,
                cases: [],
                processError: {
                    message: (pytestCheck.stderr || pytestCheck.stdout || 'pytest unavailable').trim(),
                    isHookOrProcessError: true
                }
            });
            assert.strictEqual(missingRun.runStatus, 'errored');
            return;
        }

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-real-pytest-outcomes-'));
        try {
            const reportJsonPath = path.join(tmpDir, 'reports.json');
            fs.writeFileSync(
                path.join(tmpDir, 'conftest.py'),
                [
                    'import json, os',
                    '_EVENTS = []',
                    '_DESELECTED = []',
                    'def pytest_runtest_logreport(report):',
                    '    entry = {',
                    '        "nodeid": report.nodeid,',
                    '        "when": report.when,',
                    '        "outcome": report.outcome,',
                    '        "duration": report.duration,',
                    '    }',
                    '    if hasattr(report, "wasxfail"):',
                    '        entry["wasxfail"] = str(report.wasxfail)',
                    '    if report.failed and report.longrepr:',
                    '        entry["longrepr"] = str(report.longrepr)',
                    '    _EVENTS.append(entry)',
                    'def pytest_deselected(items):',
                    '    for item in items:',
                    '        _DESELECTED.append(item.nodeid)',
                    'def pytest_sessionfinish(session, exitstatus):',
                    '    out = os.environ["GPT_PYTEST_OUT"]',
                    '    with open(out, "w", encoding="utf-8") as fh:',
                    '        json.dump({"exitstatus": int(exitstatus), "reports": _EVENTS, "deselected": _DESELECTED}, fh)'
                ].join('\n'),
                'utf8'
            );

            fs.writeFileSync(
                path.join(tmpDir, 'test_semantics.py'),
                [
                    'import pytest',
                    '@pytest.fixture',
                    'def broken_setup():',
                    '    raise RuntimeError("setup boom")',
                    '@pytest.fixture',
                    'def broken_teardown():',
                    '    yield "ok"',
                    '    raise RuntimeError("teardown boom")',
                    'def test_pass():',
                    '    assert 1 + 1 == 2',
                    'def test_fail():',
                    '    assert 1 == 2',
                    '@pytest.mark.skip(reason="explicit skip")',
                    'def test_skip():',
                    '    assert True',
                    '@pytest.mark.xfail(reason="expected bug")',
                    'def test_xfail():',
                    '    assert False',
                    '@pytest.mark.xfail(reason="non-strict pass", strict=False)',
                    'def test_xpass_nonstrict():',
                    '    assert True',
                    '@pytest.mark.xfail(reason="strict pass", strict=True)',
                    'def test_xpass_strict():',
                    '    assert True',
                    'def test_setup_error(broken_setup):',
                    '    assert True',
                    'def test_teardown_error(broken_teardown):',
                    '    assert broken_teardown == "ok"'
                ].join('\n'),
                'utf8'
            );

            // 1. Run full matrix with real pytest
            const runFull = cp.spawnSync(PYTHON_CMD, ['-m', 'pytest', '-q', 'test_semantics.py'], {
                cwd: tmpDir,
                shell: false,
                encoding: 'utf8',
                env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', GPT_PYTEST_OUT: reportJsonPath }
            });
            assert.strictEqual(runFull.status, PYTEST_EXIT_CODE.TESTS_FAILED);
            const fullData = JSON.parse(fs.readFileSync(reportJsonPath, 'utf8')) as {
                exitstatus: number;
                reports: CapturedPytestReport[];
                deselected: string[];
            };

            const byNode = new Map<string, PytestPhaseReport[]>();
            for (const r of fullData.reports) {
                const list = byNode.get(r.nodeid) ?? [];
                list.push({
                    when: r.when,
                    outcome: r.outcome,
                    wasxfail: r.wasxfail,
                    durationSec: r.duration,
                    ...(r.longrepr ? { error: { message: r.longrepr } } : {})
                });
                byNode.set(r.nodeid, list);
            }

            const outcomeOf = (fn: string) =>
                normalizePytestCaseOutcome({ reports: byNode.get(`test_semantics.py::${fn}`) });

            assert.strictEqual(outcomeOf('test_pass').status, 'passed');
            assert.strictEqual(outcomeOf('test_pass').detail, 'passed');

            assert.strictEqual(outcomeOf('test_fail').status, 'failed');
            assert.strictEqual(outcomeOf('test_fail').detail, 'failed');

            assert.strictEqual(outcomeOf('test_skip').status, 'skipped');
            assert.strictEqual(outcomeOf('test_skip').detail, 'skipped');

            assert.strictEqual(outcomeOf('test_xfail').status, 'skipped');
            assert.strictEqual(outcomeOf('test_xfail').detail, 'xfail');
            assert.strictEqual(outcomeOf('test_xfail').isExpectedFailure, true);

            assert.strictEqual(outcomeOf('test_xpass_nonstrict').status, 'passed');
            assert.strictEqual(outcomeOf('test_xpass_nonstrict').detail, 'xpass');
            assert.strictEqual(outcomeOf('test_xpass_nonstrict').isUnexpectedPass, true);
            assert.strictEqual(outcomeOf('test_xpass_nonstrict').isStrictXpass, false);

            assert.strictEqual(outcomeOf('test_xpass_strict').status, 'failed');
            assert.strictEqual(outcomeOf('test_xpass_strict').detail, 'xpass_strict');
            assert.strictEqual(outcomeOf('test_xpass_strict').isStrictXpass, true);

            assert.strictEqual(outcomeOf('test_setup_error').status, 'errored');
            assert.strictEqual(outcomeOf('test_setup_error').detail, 'setup_error');

            assert.strictEqual(outcomeOf('test_teardown_error').status, 'errored');
            assert.strictEqual(outcomeOf('test_teardown_error').detail, 'teardown_error');
            assert.strictEqual(outcomeOf('test_teardown_error').phases.call?.status, 'passed');

            const normalizedAll = Array.from(byNode.values()).map(reports =>
                normalizePytestCaseOutcome({ reports })
            );
            const runVerdict = normalizePytestRunOutcome({
                exitCode: runFull.status,
                expectedCaseCount: normalizedAll.length,
                cases: normalizedAll
            });
            assert.strictEqual(runVerdict.runStatus, 'failed');

            // 2. Run passing + xfail + non-strict xpass subset -> real pytest exits 0 and runStatus agrees ('passed')
            const runOk = cp.spawnSync(
                PYTHON_CMD,
                ['-m', 'pytest', '-q', '-k', 'test_pass or test_xfail or test_xpass_nonstrict or test_skip', 'test_semantics.py'],
                {
                    cwd: tmpDir,
                    shell: false,
                    encoding: 'utf8',
                    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', GPT_PYTEST_OUT: reportJsonPath }
                }
            );
            assert.strictEqual(runOk.status, PYTEST_EXIT_CODE.OK);
            const okData = JSON.parse(fs.readFileSync(reportJsonPath, 'utf8')) as {
                exitstatus: number;
                reports: CapturedPytestReport[];
                deselected: string[];
            };
            assert.ok(okData.deselected.length >= 4, 'Real pytest -k filter should report deselected items');

            // 3. Run with filter matching 0 tests -> real pytest exits 5 (NO_TESTS_COLLECTED)
            const runEmpty = cp.spawnSync(
                PYTHON_CMD,
                ['-m', 'pytest', '-q', '-k', 'definitely_matches_nothing', 'test_semantics.py'],
                {
                    cwd: tmpDir,
                    shell: false,
                    encoding: 'utf8',
                    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1', GPT_PYTEST_OUT: reportJsonPath }
                }
            );
            assert.strictEqual(runEmpty.status, PYTEST_EXIT_CODE.NO_TESTS_COLLECTED);
            const emptyVerdict = normalizePytestRunOutcome({
                exitCode: runEmpty.status,
                expectedCaseCount: 0,
                cases: [],
                deselectedCount: 8
            });
            assert.strictEqual(emptyVerdict.runStatus, 'errored');
            assert.strictEqual(emptyVerdict.noTestsCollected, true);
        } finally {
            try {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            } catch {
                // Best-effort cleanup
            }
        }
    });
});
