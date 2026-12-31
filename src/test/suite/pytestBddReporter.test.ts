import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
import * as vscode from 'vscode';
import {
    MAX_PYTEST_EVENT_LINE_BYTES,
    PYTEST_EVENTS_CHANNEL_ENV,
    PYTEST_REPORTER_PLUGIN_MODULE,
    PytestBddEventNormalizer,
    PytestBddEventStreamParser,
    resolveBundledPytestReporterPath
} from '../../executionInspector/pytestBddReporter';
import { BehaveEventNormalizer } from '../../executionInspector/behaveAdapter';
import {
    PytestBddExecutionAdapter,
    buildPytestDebugConfiguration,
    buildPytestExecutionArgv
} from '../../executionInspector/pytestBddAdapter';
import { PYTEST_BDD_EXECUTION_CAPABILITIES } from '../../executionInspector/pytestOutcomes';
import { ExecutionResultStore } from '../../executionInspector/store';
import { getExecutionInspectorScript } from '../../executionInspector/webview/htmlTemplate';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { collectPytestBddScenarios } from '../../frameworks/pytestBddCollection';
import { resolvePytestBddSelectionPlan } from '../../frameworks/pytestBddSelection';
import { buildPytestBddBindingGraph } from '../../frameworks/pytestBddBindings';
import { classifyPytestBddScenarioOrExampleForTree } from '../../frameworks/testExplorerMetadata';
import { canonicalizeResourceUri } from '../../utils/uriCanonicalizer';

import { ensureLocalPytestAvailable, probeLocalPytest } from './helpers/pytestProbe';

const REPO_ROOT = path.resolve(__dirname, '../../../');
const ASSETS_DIR = path.join(REPO_ROOT, 'assets');
const PYTEST_BDD_FIXTURE_ROOT = path.join(
    REPO_ROOT,
    'src',
    'test',
    'fixtures',
    'python-bdd',
    'pytest_bdd_project'
);

suite('Structured pytest-bdd Reporting Plugin & Event Normalizer', () => {
    const tempDirs: string[] = [];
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

    test('resolves bundled reporter plugin and handles malformed, wrong-schema, oversized, and truncated NDJSON frames safely', () => {
        const reporterPath = resolveBundledPytestReporterPath(REPO_ROOT);
        assert.ok(reporterPath && fs.existsSync(reporterPath), 'Bundled vscode_pytest_bdd_reporter.py must exist');

        const parser = new PytestBddEventStreamParser(2048);
        const oversizedLine = JSON.stringify({
            schemaVersion: 1,
            seq: 2,
            ts: 1000,
            event: 'session_start',
            data: { blob: 'x'.repeat(3000) }
        });

        const validStart = JSON.stringify({
            schemaVersion: 1,
            seq: 1,
            ts: 1000,
            event: 'session_start',
            data: { pytestVersion: '9.2.0', pytestBddVersion: '9.0.1' }
        });
        const wrongSchema = JSON.stringify({
            schemaVersion: 99,
            seq: 3,
            ts: 1001,
            event: 'session_start',
            data: {}
        });
        const unknownEvent = JSON.stringify({
            schemaVersion: 1,
            seq: 4,
            ts: 1002,
            event: 'fabricated_event',
            data: {}
        });
        const validFinish = JSON.stringify({
            schemaVersion: 1,
            seq: 5,
            ts: 1005,
            event: 'session_finish',
            data: { exitStatus: 0 }
        });

        const streamChunk = [
            validStart,
            'not valid json at all',
            oversizedLine,
            wrongSchema,
            unknownEvent,
            validFinish,
            '{"schemaVersion":1,"seq":6,"event":"phase_report"' // truncated trailing line
        ].join('\n');

        const parsed = parser.feedChunk(streamChunk);
        const flushed = parser.flush();
        assert.strictEqual(parsed.length, 2, 'Only the two valid envelopes should be parsed');
        assert.strictEqual(flushed.length, 0);
        assert.strictEqual(parsed[0].event, 'session_start');
        assert.strictEqual(parsed[1].event, 'session_finish');

        const diags = parser.getDiagnostics();
        const codes = diags.map(d => d.code);
        assert.ok(codes.includes('malformed_json'));
        assert.ok(codes.includes('oversized_event'));
        assert.ok(codes.includes('unsupported_schema'));
        assert.ok(codes.includes('invalid_envelope'));
        assert.ok(codes.includes('truncated_trailing_line'));
    });

    test('reconciles missing step, setup/teardown failures, xfail/xpass, missing events, and ExecutionResultStore counters accurately', () => {
        const normalizer = new PytestBddEventNormalizer({
            runId: 'run-unit-1',
            expectedCaseCount: 5,
            resolveNodeId: nodeid => ({
                scenarioId: `sc:${nodeid}`,
                featureName: 'Core',
                scenarioName: nodeid
            })
        });

        const store = new ExecutionResultStore();
        const emitAll = (lines: Array<Record<string, unknown>>) => {
            const chunk = lines.map((l, idx) => JSON.stringify({ schemaVersion: 1, seq: idx + 1, ts: 1000 + idx * 10, ...l })).join('\n') + '\n';
            const events = normalizer.feedChunk(chunk);
            for (const ev of events) {
                store.applyEvent(ev);
            }
            return events;
        };

        store.applyEvent({
            type: 'run_started',
            runId: 'run-unit-1',
            name: 'pytest-bdd suite',
            framework: 'pytest-bdd',
            mode: 'run',
            workspaceId: 'file:///proj',
            capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
            totalSelected: 5,
            timestamp: 900
        });

        // 1. Missing step definition (`bdd_step_missing` -> timingSource 'unavailable', never fabricated 0ms)
        const missingEvents = emitAll([
            { event: 'bdd_scenario_start', data: { nodeid: 'tests/t.py::test_missing', scenarioName: 'Missing step' } },
            {
                event: 'bdd_step_missing',
                data: {
                    nodeid: 'tests/t.py::test_missing',
                    stepIndex: 0,
                    keyword: 'Given',
                    stepText: 'an unimplemented step',
                    stepLine: 5,
                    durationSec: null,
                    timingSource: 'unavailable',
                    error: { exceptionType: 'StepDefinitionNotFoundError', message: 'Step definition not found' }
                }
            },
            { event: 'phase_report', data: { nodeid: 'tests/t.py::test_missing', when: 'setup', outcome: 'passed', durationSec: 0.002, isBdd: true } },
            {
                event: 'phase_report',
                data: {
                    nodeid: 'tests/t.py::test_missing',
                    when: 'call',
                    outcome: 'failed',
                    durationSec: 0.004,
                    isBdd: true,
                    error: { exceptionType: 'StepDefinitionNotFoundError', message: 'Step definition not found' }
                }
            },
            { event: 'phase_report', data: { nodeid: 'tests/t.py::test_missing', when: 'teardown', outcome: 'passed', durationSec: 0.001, isBdd: true } }
        ]);
        const missingStepEv = missingEvents.find(e => e.type === 'step_finished');
        assert.ok(missingStepEv && missingStepEv.type === 'step_finished');
        assert.strictEqual(missingStepEv.status, 'errored');
        assert.strictEqual(missingStepEv.durationMs, undefined, 'Missing step must NOT fabricate 0ms');
        assert.strictEqual(missingStepEv.timingSource, 'unavailable');

        // 2. Teardown failure AFTER passing call -> MUST NOT emit false passed!
        emitAll([
            { event: 'phase_report', data: { nodeid: 'tests/t.py::test_teardown_boom', when: 'setup', outcome: 'passed', durationSec: 0.01, isBdd: true } },
            { event: 'phase_report', data: { nodeid: 'tests/t.py::test_teardown_boom', when: 'call', outcome: 'passed', durationSec: 0.02, isBdd: true } },
            {
                event: 'phase_report',
                data: {
                    nodeid: 'tests/t.py::test_teardown_boom',
                    when: 'teardown',
                    outcome: 'failed',
                    durationSec: 0.005,
                    isBdd: true,
                    error: { exceptionType: 'RuntimeError', message: 'teardown leaked secret password=topsecret123' }
                }
            }
        ]);

        // 3. Setup failure -> errored with setup hook step
        emitAll([
            {
                event: 'phase_report',
                data: {
                    nodeid: 'tests/t.py::test_setup_boom',
                    when: 'setup',
                    outcome: 'failed',
                    durationSec: 0.003,
                    isBdd: true,
                    error: { exceptionType: 'RuntimeError', message: 'setup failed' }
                }
            },
            { event: 'phase_report', data: { nodeid: 'tests/t.py::test_setup_boom', when: 'teardown', outcome: 'passed', durationSec: 0.001, isBdd: true } }
        ]);

        // 4. Strict XPASS -> failed
        emitAll([
            { event: 'phase_report', data: { nodeid: 'tests/t.py::test_xpass_strict', when: 'setup', outcome: 'passed', durationSec: 0.001, isBdd: true } },
            {
                event: 'phase_report',
                data: {
                    nodeid: 'tests/t.py::test_xpass_strict',
                    when: 'call',
                    outcome: 'failed',
                    durationSec: 0.005,
                    isBdd: true,
                    wasxfail: 'expected to fail',
                    strictXpass: true,
                    error: { message: '[XPASS(strict)] expected to fail' }
                }
            },
            { event: 'phase_report', data: { nodeid: 'tests/t.py::test_xpass_strict', when: 'teardown', outcome: 'passed', durationSec: 0.001, isBdd: true } }
        ]);

        // 5. Missing call/teardown events (interrupted/dropped) -> MUST become 'unknown', NEVER 'passed'!
        emitAll([
            { event: 'phase_report', data: { nodeid: 'tests/t.py::test_missing_phases', when: 'setup', outcome: 'passed', durationSec: 0.001, isBdd: true } }
        ]);

        const final = normalizer.finalizeSession({ exitCode: 1 });
        for (const ev of final.events) {
            store.applyEvent(ev);
        }

        assert.strictEqual(final.summary.caseOutcomesByNodeId['tests/t.py::test_teardown_boom'].status, 'errored');
        assert.strictEqual(final.summary.caseOutcomesByNodeId['tests/t.py::test_teardown_boom'].detail, 'teardown_error');
        assert.ok(
            !final.summary.caseOutcomesByNodeId['tests/t.py::test_teardown_boom'].error?.message.includes('topsecret123'),
            'Secret in teardown error must be redacted'
        );
        assert.strictEqual(final.summary.caseOutcomesByNodeId['tests/t.py::test_setup_boom'].detail, 'setup_error');
        assert.strictEqual(final.summary.caseOutcomesByNodeId['tests/t.py::test_xpass_strict'].detail, 'xpass_strict');
        assert.strictEqual(final.summary.caseOutcomesByNodeId['tests/t.py::test_missing_phases'].status, 'unknown');
        assert.strictEqual(final.summary.caseOutcomesByNodeId['tests/t.py::test_missing_phases'].hasMissingEvents, true);

        const run = store.getRun('run-unit-1');
        assert.ok(run);
        assert.strictEqual(run.scenarios.length, 5);
        store.dispose();
    });

    test('real pytest execution streams structured events on dedicated channel immune to stdout noise and leaks zero secrets/fixture values', function () {
        this.timeout(25000);
        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytestBddReporter' })) {
            return;
        }

        const root = makeTempDir('gherkin-pytest-reporter-real-');
        const eventsFile = path.join(root, 'events.ndjson');
        const secretFixtureToken = 'ghp_1234567890ABCDEFGHIJKLMNOPQRST';
        const secretEnvMarker = 'SECRET_ENV_SHOULD_NEVER_APPEAR_999';

        // Ordinary pytest sentinel (excluded from BDD scenarios)
        writeFile(
            root,
            'tests/test_ordinary.py',
            'def test_ordinary_unit():\n    assert 2 + 2 == 4\n'
        );

        // Real pytest tests simulating BDD items with stdout noise, setup error, teardown error, xfail, strict xpass, and hook calls
        writeFile(
            root,
            'tests/test_bdd_reporting.py',
            [
                'import sys',
                'from types import SimpleNamespace',
                'import pytest',
                '',
                'FEATURE = SimpleNamespace(filename="features/demo.feature", name="Demo")',
                '',
                '@pytest.fixture',
                'def broken_setup_fx():',
                '    raise RuntimeError("boom in setup fixture")',
                '',
                '@pytest.fixture',
                'def broken_teardown_fx():',
                '    yield "ok"',
                '    raise RuntimeError("boom in teardown fixture")',
                '',
                '@pytest.fixture',
                'def secret_fixture():',
                `    return "${secretFixtureToken}"`,
                '',
                'def test_pass_with_stdout_noise(secret_fixture, request):',
                '    # Heavy misleading stdout & stderr noise must NEVER corrupt dedicated events channel',
                '    print(\'{"schemaVersion":1,"event":"phase_report","data":{"outcome":"failed"}}\')',
                '    print("FAILED ERROR traceback fake output", file=sys.stderr)',
                '    # Also invoke reporter plugin BDD hooks directly with secret step_func_args to verify zero value capture',
                '    plugin = request.config.pluginmanager.get_plugin("gherkin_powertools_pytest_bdd_reporter")',
                '    assert plugin is not None',
                '    sc = SimpleNamespace(name="Pass with noise", line_number=3, tags={"smoke"})',
                '    st = SimpleNamespace(keyword="Given", name="a noisy step", line_number=4, background=False)',
                '    def impl_fn(): pass',
                '    plugin.pytest_bdd_before_scenario(request, FEATURE, sc)',
                '    plugin.pytest_bdd_before_step(request, FEATURE, sc, st, impl_fn)',
                '    plugin.pytest_bdd_after_step(request, FEATURE, sc, st, impl_fn, {"secret": secret_fixture})',
                '    plugin.pytest_bdd_after_scenario(request, FEATURE, sc)',
                'test_pass_with_stdout_noise.__scenario__ = SimpleNamespace(feature=FEATURE, name="Pass with noise", line_number=3)',
                '',
                'def test_fail_with_secret_in_assertion():',
                `    raise AssertionError("Authorization: Bearer ${secretFixtureToken} rejected")`,
                'test_fail_with_secret_in_assertion.__scenario__ = SimpleNamespace(feature=FEATURE, name="Fail redacted", line_number=8)',
                '',
                'def test_setup_failure(broken_setup_fx):',
                '    assert True',
                'test_setup_failure.__scenario__ = SimpleNamespace(feature=FEATURE, name="Setup fail", line_number=12)',
                '',
                'def test_teardown_failure(broken_teardown_fx):',
                '    assert broken_teardown_fx == "ok"',
                'test_teardown_failure.__scenario__ = SimpleNamespace(feature=FEATURE, name="Teardown fail", line_number=16)',
                '',
                '@pytest.mark.xfail(reason="expected issue")',
                'def test_expected_xfail():',
                '    assert False',
                'test_expected_xfail.__scenario__ = SimpleNamespace(feature=FEATURE, name="XFail case", line_number=20)',
                '',
                '@pytest.mark.xfail(reason="must fail", strict=True)',
                'def test_strict_xpass():',
                '    assert True',
                'test_strict_xpass.__scenario__ = SimpleNamespace(feature=FEATURE, name="Strict XPass", line_number=24)',
                ''
            ].join('\n')
        );

        const pyPath = process.env.PYTHONPATH
            ? `${ASSETS_DIR}${path.delimiter}${process.env.PYTHONPATH}`
            : ASSETS_DIR;

        const res = cp.spawnSync(
            localProbe.pythonExe,
            ['-m', 'pytest', '-p', PYTEST_REPORTER_PLUGIN_MODULE, '-s'],
            {
                cwd: root,
                encoding: 'utf8',
                shell: false,
                env: {
                    ...process.env,
                    PYTHONDONTWRITEBYTECODE: '1',
                    PYTHONPATH: pyPath,
                    [PYTEST_EVENTS_CHANNEL_ENV]: eventsFile,
                    GPT_TEST_SECRET_ENV: secretEnvMarker
                }
            }
        );

        assert.strictEqual(res.status, 1, `Expected pytest exit 1 due to intentional failures, got ${res.status}\nSTDERR:\n${res.stderr}`);
        assert.ok(fs.existsSync(eventsFile), 'Dedicated NDJSON events channel file must be created');

        const rawNdjson = fs.readFileSync(eventsFile, 'utf8');
        // Privacy invariant: neither secret fixture value nor secret env var may appear anywhere in the NDJSON channel!
        assert.ok(!rawNdjson.includes(secretFixtureToken), 'Secret token/fixture value must NEVER appear in NDJSON channel');
        assert.ok(!rawNdjson.includes(secretEnvMarker), 'Environment variable value must NEVER appear in NDJSON channel');
        assert.ok(!rawNdjson.includes('fake output'), 'stdout/stderr noise must NEVER pollute dedicated NDJSON channel');

        const normalizer = new PytestBddEventNormalizer({
            runId: 'real-pytest-run',
            expectedCaseCount: 6
        });
        const emitted = normalizer.feedChunk(rawNdjson);
        const { summary } = normalizer.finalizeSession({ exitCode: res.status });

        assert.strictEqual(summary.malformedEventCount, 0, `Unexpected stream diagnostics: ${JSON.stringify(summary.streamDiagnostics)}`);
        assert.strictEqual(summary.sessionFinishedSeen, true);
        assert.strictEqual(summary.ordinaryItemCount, 1, 'Ordinary pytest test must be excluded from BDD scenarios');
        assert.strictEqual(summary.bddCaseCount, 6);

        const byNode = summary.caseOutcomesByNodeId;
        const passKey = Object.keys(byNode).find(k => k.includes('test_pass_with_stdout_noise'))!;
        const failKey = Object.keys(byNode).find(k => k.includes('test_fail_with_secret_in_assertion'))!;
        const setupKey = Object.keys(byNode).find(k => k.includes('test_setup_failure'))!;
        const teardownKey = Object.keys(byNode).find(k => k.includes('test_teardown_failure'))!;
        const xfailKey = Object.keys(byNode).find(k => k.includes('test_expected_xfail'))!;
        const xpassKey = Object.keys(byNode).find(k => k.includes('test_strict_xpass'))!;

        assert.strictEqual(byNode[passKey].status, 'passed');
        assert.strictEqual(byNode[passKey].timingSource, 'framework');
        assert.strictEqual(byNode[failKey].status, 'failed');
        assert.ok(byNode[failKey].error?.message.includes('<redacted>'));
        assert.strictEqual(byNode[setupKey].status, 'errored');
        assert.strictEqual(byNode[setupKey].detail, 'setup_error');
        assert.strictEqual(byNode[teardownKey].status, 'errored');
        assert.strictEqual(byNode[teardownKey].detail, 'teardown_error');
        assert.strictEqual(byNode[xfailKey].status, 'skipped');
        assert.strictEqual(byNode[xfailKey].isExpectedFailure, true);
        assert.strictEqual(byNode[xpassKey].status, 'failed');
        assert.strictEqual(byNode[xpassKey].isStrictXpass, true);

        // Verify BDD step lifecycle event was emitted with framework timing provenance
        const stepDone = emitted.find(
            e => e.type === 'step_finished' && e.text === 'a noisy step'
        );
        assert.ok(stepDone && stepDone.type === 'step_finished');
        assert.strictEqual(stepDone.status, 'passed');
        assert.strictEqual(stepDone.timingSource, 'framework');
        assert.ok(typeof stepDone.durationMs === 'number' && stepDone.durationMs >= 0);

        // Optional live check on real committed `pytest_bdd_project` when `pytest-bdd` is installed
        if (localProbe.hasPytestBdd) {
            const liveEvents = path.join(root, 'live-bdd-events.ndjson');
            const liveRun = cp.spawnSync(
                localProbe.pythonExe,
                ['-m', 'pytest', '-p', PYTEST_REPORTER_PLUGIN_MODULE, '-q'],
                {
                    cwd: PYTEST_BDD_FIXTURE_ROOT,
                    encoding: 'utf8',
                    shell: false,
                    env: {
                        ...process.env,
                        PYTHONDONTWRITEBYTECODE: '1',
                        PYTHONPATH: pyPath,
                        [PYTEST_EVENTS_CHANNEL_ENV]: liveEvents
                    }
                }
            );
            assert.ok(fs.existsSync(liveEvents));
            const liveNorm = new PytestBddEventNormalizer({ runId: 'live-bdd' });
            liveNorm.feedChunk(fs.readFileSync(liveEvents, 'utf8'));
            const liveFinal = liveNorm.finalizeSession({ exitCode: liveRun.status });
            assert.strictEqual(liveFinal.summary.malformedEventCount, 0);
            assert.strictEqual(liveFinal.summary.ordinaryItemCount, 1);
            assert.ok(liveFinal.summary.bddCaseCount >= 5);
        }
    });

    test('maintains consistent nodeid acceptance across collection, selection, argv, debug, reporting, and rerun for 1023/1024/1025/1108-char, shared-prefix, Unicode, and unrepresentable IDs', async function () {
        this.timeout(30000);
        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytestBddReporter unified nodeid contract' })) {
            return;
        }

        const root = makeTempDir('gherkin-pytest-nodeid-');
        const rootUri = vscode.Uri.file(root);
        const rootCanon = canonicalizeResourceUri(rootUri.toString());
        const featPath = writeFile(
            root,
            'features/long_ids.feature',
            [
                'Feature: Long Node IDs',
                '  Scenario Outline: Long cases',
                '    Given payload <a>',
                ''
            ].join('\n')
        );
        const featCanon = canonicalizeResourceUri(vscode.Uri.file(featPath).toString());

        // Exact prefix: "tests/test_long.py::test_case[" (30 chars) + "]" (1 char) = 31 overhead chars
        // Target exact total nodeid lengths: 1023, 1024, 1025, 1108 (3 x 360 cols), two shared-prefix >1050 IDs, and Unicode
        const overhead = 'tests/test_long.py::test_case[]'.length; // 31
        const id1023 = 'a'.repeat(1023 - overhead);
        const id1024 = 'b'.repeat(1024 - overhead);
        const id1025 = 'c'.repeat(1025 - overhead);
        const id1108 = `${'x'.repeat(360)}-${'y'.repeat(360)}-${'z'.repeat(355)}`; // 360+1+360+1+355 = 1077 -> +31 = 1108!
        const commonPrefix = 'p'.repeat(1060);
        const idSharedA = `${commonPrefix}-alpha`;
        const idSharedB = `${commonPrefix}-beta`;
        const idUnicode = `${'ñáéíóú测试🚀'.repeat(110)}-end`; // >1100 chars & >2400 UTF-8 bytes
        const secretUnrepMarker = 'PRIVATE_USER_PAYLOAD_DO_NOT_LEAK';
        const idUnrepresentable = `${secretUnrepMarker}_${'u'.repeat(4200)}`; // > 4096 chars

        writeFile(
            root,
            'pyproject.toml',
            [
                '[project]',
                'dependencies = ["pytest-bdd>=8.1.0"]',
                '[tool.pytest.ini_options]',
                'disable_test_id_escaping_and_forfeit_all_rights_to_community_support = true',
                ''
            ].join('\n')
        );
        writeFile(
            root,
            'tests/test_long.py',
            [
                'from types import SimpleNamespace',
                'import pytest',
                '',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", rel_filename="features/long_ids.feature", name="Long Node IDs", tags=set())`,
                '',
                'CASES = [',
                `    ("${id1023}", {"a": "1023"}),`,
                `    ("${id1024}", {"a": "1024"}),`,
                `    ("${id1025}", {"a": "1025"}),`,
                `    ("${id1108}", {"a": "1108"}),`,
                `    ("${idSharedA}", {"a": "sharedA"}),`,
                `    ("${idSharedB}", {"a": "sharedB"}),`,
                `    ("${idUnicode}", {"a": "unicode"}),`,
                ']',
                '',
                '@pytest.mark.parametrize("_pytest_bdd_example", [c[1] for c in CASES], ids=[c[0] for c in CASES])',
                'def test_case(_pytest_bdd_example):',
                '    assert _pytest_bdd_example["a"] != "sharedB"',
                'test_case.__scenario__ = SimpleNamespace(feature=FEATURE, name="Long cases", line_number=2, templated=True, tags=set())',
                '',
                `@pytest.mark.parametrize("_pytest_bdd_example", [{"a": "huge"}], ids=["${idUnrepresentable}"])`,
                'def test_unrep(_pytest_bdd_example):',
                '    assert True',
                'test_unrep.__scenario__ = SimpleNamespace(feature=FEATURE, name="Huge case", line_number=6, templated=True, tags=set())',
                ''
            ].join('\n')
        );

        // 1. Collect via real Python collector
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

        const representableItems = report.items.filter(i => i.functionName === 'test_case');
        assert.strictEqual(representableItems.length, 7, 'All 7 representable long/Unicode nodeids must be collected');

        const expectedLengths = [1023, 1024, 1025, 1108];
        for (const expectedLen of expectedLengths) {
            assert.ok(
                representableItems.some(i => i.nodeid.length === expectedLen),
                `Expected collected nodeid with exact length ${expectedLen}`
            );
        }
        const sharedAItem = representableItems.find(i => i.nodeid.endsWith('-alpha]'))!;
        const sharedBItem = representableItems.find(i => i.nodeid.endsWith('-beta]'))!;
        const unicodeItem = representableItems.find(i => i.nodeid.includes('ñáéíóú测试🚀'))!;
        assert.ok(sharedAItem && sharedBItem && unicodeItem, 'Expected shared-prefix and Unicode items');
        assert.notStrictEqual(sharedAItem.nodeid, sharedBItem.nodeid);
        assert.ok(Buffer.byteLength(unicodeItem.nodeid, 'utf8') > unicodeItem.nodeid.length, 'Unicode nodeid must have UTF-8 bytes > char length');

        const collectedNodeIds = representableItems.map(i => i.nodeid);

        // 2. Selection, Run argv, and Debug config accept ALL 7 representable nodeids verbatim without cutting
        const selPlan = resolvePytestBddSelectionPlan({
            includedTargets: [
                {
                    id: `${featCanon}#scenario:2`,
                    label: 'Long cases',
                    frameworkId: 'pytest-bdd',
                    projectRootCanonicalUri: rootCanon,
                    state: 'collected',
                    runnable: true,
                    collectedNodeIds
                }
            ]
        });
        assert.strictEqual(selPlan.ok, true, 'Selection plan must accept all 7 representable nodeids');
        if (selPlan.ok) {
            assert.deepStrictEqual(selPlan.nodeIds, collectedNodeIds, 'Selection plan must preserve exact original nodeids');
        }

        const argvRes = buildPytestExecutionArgv({ nodeIds: collectedNodeIds });
        assert.strictEqual(argvRes.ok, true, 'buildPytestExecutionArgv must accept all 7 representable nodeids');
        if (argvRes.ok) {
            const sepIdx = argvRes.args.indexOf('--');
            assert.deepStrictEqual(
                argvRes.args.slice(sepIdx + 1),
                collectedNodeIds,
                'Exact original nodeids must be delivered to pytest without truncation'
            );
        }

        const dbgCfgRes = buildPytestDebugConfiguration({
            nodeIds: collectedNodeIds,
            cwd: root,
            pythonExecutable: localProbe.pythonExe,
            reporterAssetsDir: ASSETS_DIR,
            eventsFilePath: path.join(root, 'dbg-events.ndjson'),
            debugSessionId: 'dbg-long-ids'
        });
        assert.strictEqual(dbgCfgRes.ok, true, 'Debug configuration must accept the exact same nodeid contract');
        if (dbgCfgRes.ok) {
            const dbgArgs = dbgCfgRes.config.args as string[];
            const sepIdx = dbgArgs.indexOf('--');
            assert.deepStrictEqual(dbgArgs.slice(sepIdx + 1), collectedNodeIds);
        }

        // 3. Execute real pytest with exact argv and verify PytestBddEventNormalizer reconciles ALL 7 cases cleanly
        const eventsFile = path.join(root, 'long-events.ndjson');
        const pyPath = process.env.PYTHONPATH
            ? `${ASSETS_DIR}${path.delimiter}${process.env.PYTHONPATH}`
            : ASSETS_DIR;
        const runRes = cp.spawnSync(
            localProbe.pythonExe,
            ['-m', 'pytest', ...(argvRes.ok ? argvRes.args : [])],
            {
                cwd: root,
                encoding: 'utf8',
                shell: false,
                env: {
                    ...process.env,
                    PYTHONDONTWRITEBYTECODE: '1',
                    PYTHONPATH: pyPath,
                    [PYTEST_EVENTS_CHANNEL_ENV]: eventsFile
                }
            }
        );
        assert.strictEqual(runRes.status, 1, `Expected exit 1 (6 pass + 1 intentional sharedB fail), got ${runRes.status}\n${runRes.stderr}`);
        assert.ok(fs.existsSync(eventsFile));

        const normalizer = new PytestBddEventNormalizer({
            runId: 'long-nodeid-run',
            expectedCaseCount: collectedNodeIds.length,
            resolveNodeId: nid => ({
                scenarioId: `sc:${nid}`,
                featureName: 'Long Node IDs',
                scenarioName: 'Long cases',
                runtimeNodeId: nid
            })
        });
        normalizer.feedChunk(fs.readFileSync(eventsFile, 'utf8'));
        const { summary } = normalizer.finalizeSession({ exitCode: runRes.status });

        assert.strictEqual(summary.malformedEventCount, 0, `Unexpected diagnostics: ${JSON.stringify(summary.streamDiagnostics)}`);
        assert.strictEqual(summary.bddCaseCount, 7, 'All 7 representable cases must reconcile (zero dropped as invalid_nodeid)');
        assert.strictEqual(summary.runOutcome.missingEvents, false, 'Passing/failing long nodeids must never become missingEvents');
        for (const nid of collectedNodeIds) {
            const outcome = summary.caseOutcomesByNodeId[nid];
            assert.ok(outcome, `Expected reconciled outcome keyed by exact original nodeid (len=${nid.length})`);
            const expectedStatus = nid === sharedBItem.nodeid ? 'failed' : 'passed';
            assert.strictEqual(outcome.status, expectedStatus, `Expected ${expectedStatus} for nodeid len=${nid.length}`);
        }

        // 4. Unrepresentable nodeid (> 4096 chars / > 8192 bytes) is caught BEFORE process spawn with char+byte counts and ZERO leaked user text
        const unrepItems = report.items.filter(i => i.functionName === 'test_unrep');
        assert.strictEqual(unrepItems.length, 1);
        assert.strictEqual((unrepItems[0] as any).nodeidUnrepresentable, true, 'Collector/reader must mark unrepresentable nodeid');
        assert.ok(
            !JSON.stringify(unrepItems[0]).includes(secretUnrepMarker),
            'Unrepresentable nodeid metadata must never dump raw user data'
        );

        const emptyGraph = buildPytestBddBindingGraph({ projectRootUri: rootCanon, features: [], modules: [] });
        const unrepTree = classifyPytestBddScenarioOrExampleForTree({
            kind: 'outline',
            featureCanonicalUri: featCanon,
            projectRootCanonicalUri: rootCanon,
            scenarioName: 'Huge case',
            scenarioLine: 6,
            scenarioOrdinal: 0,
            bindingGraph: emptyGraph,
            collectionReport: report
        });
        assert.strictEqual(unrepTree.metadata.runnable, false, 'Unrepresentable case must be marked non-runnable before launch');
        assert.ok(/chars/i.test(unrepTree.metadata.nonRunnableReason ?? '') && /bytes/i.test(unrepTree.metadata.nonRunnableReason ?? ''));
        assert.ok(!(unrepTree.metadata.nonRunnableReason ?? '').includes(secretUnrepMarker));

        const hugeRawNodeId = `tests/test_long.py::test_unrep[${idUnrepresentable}]`;
        const hugePlan = resolvePytestBddSelectionPlan({
            includedTargets: [
                {
                    id: `${featCanon}#scenario:6`,
                    label: 'Huge case',
                    frameworkId: 'pytest-bdd',
                    projectRootCanonicalUri: rootCanon,
                    state: 'collected',
                    runnable: true,
                    collectedNodeIds: [hugeRawNodeId]
                }
            ]
        });
        assert.strictEqual(hugePlan.ok, false, 'Selection plan must reject unrepresentable nodeid before launch');
        if (!hugePlan.ok) {
            assert.ok(/chars/i.test(hugePlan.reason) && /bytes/i.test(hugePlan.reason));
            assert.ok(!hugePlan.reason.includes(secretUnrepMarker), 'Selection error must never dump user data');
        }

        const hugeArgv = buildPytestExecutionArgv({ nodeIds: [hugeRawNodeId] });
        assert.strictEqual(hugeArgv.ok, false, 'buildPytestExecutionArgv must reject unrepresentable nodeid before launch');
        if (!hugeArgv.ok) {
            assert.ok(/chars/i.test(hugeArgv.error) && /bytes/i.test(hugeArgv.error));
            assert.ok(!hugeArgv.error.includes(secretUnrepMarker), 'Argv error must never dump user data');
        }

        let spawnCalled = 0;
        const adapter = new PytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: localProbe.pythonExe,
            isWorkspaceTrustedOverride: true,
            spawnFn: (() => {
                spawnCalled++;
                throw new Error('must not spawn for unrepresentable nodeid');
            }) as unknown as typeof cp.spawn
        });
        const cts = new vscode.CancellationTokenSource();
        const blockedRun = await adapter.runTarget({
            runId: 'unrep-block-run',
            targetUri: vscode.Uri.file(featPath),
            projectRootUri: rootUri,
            configService: undefined as any,
            targetNodeIds: [hugeRawNodeId],
            token: cts.token,
            resolveScenario: () => undefined,
            onOutput: () => {},
            onEvent: () => {}
        });
        cts.dispose();
        assert.strictEqual(spawnCalled, 0, 'Unrepresentable nodeid must block BEFORE spawning any process');
        assert.strictEqual(blockedRun.abortedBeforeStart, true);
        assert.ok(/chars/i.test(blockedRun.classifiedFailureMessage ?? '') && /bytes/i.test(blockedRun.classifiedFailureMessage ?? ''));
        assert.ok(!(blockedRun.classifiedFailureMessage ?? '').includes(secretUnrepMarker));
    });

    test('Massive deselections (2,150 long BDD examples + ordinary test with -m missing) keep bounded NDJSON lines and exact totals', async function () {
        this.timeout(30000);
        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytestBddReporter.massiveDeselection', requirePytestBdd: true })) {
            return;
        }

        const root = makeTempDir('gpt-desel-2150-');
        writeFile(root, 'pytest.ini', '[pytest]\nmarkers =\n    missing: never applied marker\n');
        const rowCount = 2150;
        const rows = Array.from({ length: rowCount }, (_, i) => `      | lorem-ipsum-long-value-${i} |`).join('\n');
        const featPath = writeFile(
            root,
            'features/desel.feature',
            [
                'Feature: Massive Deselection',
                '  Scenario Outline: Filtered items',
                '    Given value "<val>"',
                '    Examples:',
                '      | val |',
                rows,
                ''
            ].join('\n')
        );
        const testFile = writeFile(
            root,
            'tests/test_desel.py',
            [
                'from pytest_bdd import given, parsers, scenarios',
                "scenarios('../features/desel.feature')",
                "@given(parsers.parse('value \"{val}\"'))",
                'def step_val(val):',
                '    assert val',
                'def test_ordinary_sentinel():',
                '    assert True',
                ''
            ].join('\n')
        );

        const eventsFile = path.join(root, 'desel-events.ndjson');
        const pyPath = process.env.PYTHONPATH
            ? `${ASSETS_DIR}${path.delimiter}${process.env.PYTHONPATH}`
            : ASSETS_DIR;

        // 1. Direct real pytest invocation with -m missing: compare serialized line bytes, pytest stdout, and normalizer totals
        const runRes = cp.spawnSync(
            localProbe.pythonExe!,
            ['-m', 'pytest', '-q', '-m', 'missing', '-p', PYTEST_REPORTER_PLUGIN_MODULE, testFile],
            {
                cwd: root,
                encoding: 'utf8',
                shell: false,
                env: {
                    ...process.env,
                    PYTHONDONTWRITEBYTECODE: '1',
                    PYTHONPATH: pyPath,
                    [PYTEST_EVENTS_CHANNEL_ENV]: eventsFile
                }
            }
        );
        assert.strictEqual(runRes.status, 5, `Expected pytest exit 5 (NO_TESTS_COLLECTED), got ${runRes.status}\n${runRes.stdout}\n${runRes.stderr}`);
        assert.ok(
            /\b2151 deselected\b/.test(runRes.stdout),
            `Expected real pytest output to report 2151 deselected, got:\n${runRes.stdout}`
        );

        const rawContent = fs.readFileSync(eventsFile, 'utf8');
        const rawLines = rawContent.split(/\r?\n/).filter(l => l.length > 0);
        assert.ok(rawLines.length >= 2, 'Expected session_start, deselected, and session_finish frames');

        let deselectedPayload: Record<string, unknown> | undefined;
        for (const line of rawLines) {
            const lineBytes = Buffer.byteLength(line + '\n', 'utf8');
            assert.ok(
                lineBytes <= 32768,
                `Every serialized NDJSON event line must stay <= 32,768 UTF-8 bytes, got ${lineBytes} bytes`
            );
            assert.ok(
                lineBytes <= MAX_PYTEST_EVENT_LINE_BYTES,
                `Every serialized NDJSON event line must stay <= ${MAX_PYTEST_EVENT_LINE_BYTES} UTF-8 bytes, got ${lineBytes} bytes`
            );
            const parsed = JSON.parse(line) as { event: string; data: Record<string, unknown> };
            if (parsed.event === 'deselected') {
                deselectedPayload = parsed.data;
            }
        }

        assert.ok(deselectedPayload, 'Expected deselected event in channel');
        assert.strictEqual(deselectedPayload!.bddCount, 2150, 'deselected.bddCount must report exact 2,150 total, not capped sample length');
        assert.strictEqual(deselectedPayload!.ordinaryCount, 1, 'deselected.ordinaryCount must count ordinary pytest sentinel separately');
        assert.strictEqual(deselectedPayload!.count, 2151, 'deselected.count must equal exact total (2,150 BDD + 1 ordinary)');
        assert.strictEqual(deselectedPayload!.bddSampleTruncated, true, 'Truncated sample must explicitly set bddSampleTruncated=true');
        assert.ok(Array.isArray(deselectedPayload!.bddNodeIds), 'bddNodeIds sample must be an array');
        assert.strictEqual(
            deselectedPayload!.bddSampleCount,
            (deselectedPayload!.bddNodeIds as unknown[]).length,
            'bddSampleCount must match bddNodeIds.length'
        );
        assert.ok(
            (deselectedPayload!.bddNodeIds as unknown[]).length < 2150,
            'Sample must be capped below full 2,150 entries to stay within UTF-8 byte budget'
        );

        const normalizer = new PytestBddEventNormalizer({
            runId: 'desel-2150-run',
            expectedCaseCount: 2150
        });
        normalizer.feedChunk(rawContent);
        const { summary } = normalizer.finalizeSession({ exitCode: runRes.status });

        assert.strictEqual(summary.malformedEventCount, 0, `Unexpected diagnostics: ${JSON.stringify(summary.streamDiagnostics)}`);
        assert.strictEqual(summary.bddCaseCount, 0);
        assert.strictEqual(summary.deselectedBddCount, 2150, 'Normalizer must preserve exact 2,150 BDD deselection total');
        assert.strictEqual(summary.deselectedOrdinaryCount, 1, 'Normalizer must preserve exact 1 ordinary deselection total');
        assert.strictEqual(summary.runOutcome.noTestsCollected, true);
        assert.strictEqual(summary.runOutcome.deselectedCount, 2150);
        assert.ok(
            summary.runOutcome.summaryMessage.includes('2150 deselected'),
            `Expected runOutcome.summaryMessage to explain 2150 deselected, got: ${summary.runOutcome.summaryMessage}`
        );

        // 2. End-to-end adapter runTarget with -m missing explains filter conflict with 2,150 deselected and never broadens
        const adapter = new PytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: localProbe.pythonExe!,
            isWorkspaceTrustedOverride: true
        });
        const cts = new vscode.CancellationTokenSource();
        const diags: Array<{ kind: string; message: string }> = [];
        try {
            const res = await adapter.runTarget({
                runId: 'desel-adapter-run',
                targetUri: vscode.Uri.file(featPath),
                projectRootUri: vscode.Uri.file(root),
                configService: { getEffectivePytestConfig: () => undefined } as any,
                targetNodeIds: ['tests/test_desel.py::test_filtered_items'],
                additionalArgs: ['-m', 'missing'],
                token: cts.token,
                resolveScenario: () => undefined,
                onOutput: () => {},
                onDiagnostic: d => diags.push({ kind: d.kind, message: d.message }),
                onEvent: () => {}
            });
            assert.strictEqual(res.exitCode, 5, `Adapter must preserve exit 5 without broadening empty selection (msg=${res.classifiedFailureMessage ?? ''})`);
            assert.strictEqual(res.executionEventsEmitted, 0, 'Empty selection must emit zero executed scenario events');
            const filterDiag = diags.find(d => d.kind === 'filter_conflict');
            assert.ok(filterDiag, `Expected filter_conflict diagnostic, got: ${JSON.stringify(diags)}`);
            assert.ok(
                filterDiag!.message.includes('2150 deselected') && filterDiag!.message.includes('-m'),
                `Filter conflict message must cite 2150 deselected and -m filter, got: ${filterDiag!.message}`
            );
        } finally {
            cts.dispose();
            adapter.dispose();
        }
    });

    test('Deselection boundary counts (0, 1, 1999, 2000, 2001, 2150), long/multibyte IDs, multi-event reconciliation, and legacy payloads', function () {
        this.timeout(20000);
        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytestBddReporter.deselectionBoundaries' })) {
            return;
        }

        // 1. Exercise Python reporter pytest_deselected directly across exact boundary counts and multibyte/long IDs
        const script = [
            'import json, os, sys, tempfile',
            'from types import SimpleNamespace',
            `sys.path.insert(0, ${JSON.stringify(ASSETS_DIR)})`,
            'import vscode_pytest_bdd_reporter as rep',
            'def run_case(bdd_ids, ordinary_count):',
            '    with tempfile.TemporaryDirectory() as td:',
            '        ev_path = os.path.join(td, "ev.ndjson")',
            '        r = rep._GherkinPowerToolsPytestReporter(ev_path)',
            '        r._open_channel()',
            '        items = [SimpleNamespace(nodeid=nid, _pytest_bdd_scenario=object()) for nid in bdd_ids]',
            '        items += [SimpleNamespace(nodeid=f"tests/test_ord.py::test_ord_{i}") for i in range(ordinary_count)]',
            '        r.pytest_deselected(items)',
            '        r._close_channel()',
            '        raw = open(ev_path, "rb").read()',
            '        lines = [ln for ln in raw.splitlines(True) if ln.strip()]',
            '        assert len(lines) == 1, f"expected 1 line, got {len(lines)}"',
            '        line_bytes = len(lines[0])',
            '        env = json.loads(lines[0].decode("utf-8"))',
            '        return {"lineBytes": line_bytes, "data": env["data"]}',
            'results = {}',
            'for n in [0, 1, 1999, 2000, 2001, 2150]:',
            '    ids = [f"t.py::x[{i}]" for i in range(n)]',
            '    results[f"short_{n}"] = run_case(ids, 2 if n > 0 else 0)',
            '# Long + multibyte UTF-8 nodeids (4-byte emoji + 3-byte CJK + 2-byte Spanish)',
            'pad_a = "あ" * 120',
            'mb_ids = [f"tests/test_mb.py::test_row[東京-mañana-🚀-{pad_a}-{i}]" for i in range(120)]',
            'results["multibyte_120"] = run_case(mb_ids, 3)',
            '# Single near-max 3,500-char multibyte nodeid (>10 KiB each, 5 items -> >50 KiB if uncapped)',
            'pad_h = "漢" * 2000',
            'huge_mb = [f"tests/test_huge.py::test_h[{pad_h}-{i}]" for i in range(5)]',
            'results["huge_multibyte_5"] = run_case(huge_mb, 1)',
            'print(json.dumps(results, ensure_ascii=True))'
        ].join('\n');

        const pyRes = cp.spawnSync(localProbe.pythonExe!, ['-B', '-c', script], {
            encoding: 'utf8',
            shell: false,
            env: {
                ...process.env,
                PYTHONUTF8: '1'
            }
        });
        assert.strictEqual(pyRes.status, 0, `Python boundary harness failed: ${pyRes.stderr}`);
        const cases = JSON.parse(pyRes.stdout.trim()) as Record<string, { lineBytes: number; data: Record<string, unknown> }>;

        for (const n of [0, 1, 1999, 2000, 2001, 2150]) {
            const c = cases[`short_${n}`];
            const expectedOrd = n > 0 ? 2 : 0;
            assert.ok(c.lineBytes <= 32768, `short_${n}: lineBytes ${c.lineBytes} exceeded 32,768`);
            assert.strictEqual(c.data.bddCount, n, `short_${n}: exact bddCount must be ${n}`);
            assert.strictEqual(c.data.ordinaryCount, expectedOrd, `short_${n}: exact ordinaryCount must be ${expectedOrd}`);
            assert.strictEqual(c.data.count, n + expectedOrd, `short_${n}: total count mismatch`);
            const sampleLen = (c.data.bddNodeIds as string[]).length;
            assert.strictEqual(c.data.bddSampleCount, sampleLen);
            assert.strictEqual(c.data.bddSampleTruncated, sampleLen < n, `short_${n}: bddSampleTruncated flag mismatch`);

            // Feed into TS normalizer and verify exact count survives
            const norm = new PytestBddEventNormalizer({ runId: `norm-${n}`, expectedCaseCount: n });
            norm.feedChunk(
                JSON.stringify({ schemaVersion: 1, seq: 1, ts: 1000, event: 'session_start', data: {} }) + '\n' +
                JSON.stringify({ schemaVersion: 1, seq: 2, ts: 1001, event: 'deselected', data: c.data }) + '\n' +
                JSON.stringify({ schemaVersion: 1, seq: 3, ts: 1002, event: 'session_finish', data: { exitStatus: 5 } }) + '\n'
            );
            const { summary } = norm.finalizeSession({ exitCode: 5 });
            assert.strictEqual(summary.malformedEventCount, 0, `short_${n}: zero malformed events`);
            assert.strictEqual(summary.deselectedBddCount, n, `short_${n}: normalizer must report exact ${n}`);
            assert.strictEqual(summary.deselectedOrdinaryCount, expectedOrd);
            norm.dispose();
        }

        // Multibyte cases: must stay <= 32,768 UTF-8 bytes while preserving exact totals
        for (const [key, expectedBdd, expectedOrd] of [
            ['multibyte_120', 120, 3],
            ['huge_multibyte_5', 5, 1]
        ] as const) {
            const c = cases[key];
            assert.ok(c.lineBytes <= 32768, `${key}: multibyte UTF-8 lineBytes ${c.lineBytes} exceeded 32,768`);
            assert.strictEqual(c.data.bddCount, expectedBdd, `${key}: exact bddCount must be ${expectedBdd}`);
            assert.strictEqual(c.data.ordinaryCount, expectedOrd);
            assert.strictEqual(c.data.bddSampleTruncated, true, `${key}: multibyte sample must be marked truncated`);
            const norm = new PytestBddEventNormalizer({ runId: `norm-${key}`, expectedCaseCount: expectedBdd });
            norm.feedChunk(
                JSON.stringify({ schemaVersion: 1, seq: 1, ts: 1000, event: 'session_start', data: {} }) + '\n' +
                JSON.stringify({ schemaVersion: 1, seq: 2, ts: 1001, event: 'deselected', data: c.data }) + '\n' +
                JSON.stringify({ schemaVersion: 1, seq: 3, ts: 1002, event: 'session_finish', data: { exitStatus: 5 } }) + '\n'
            );
            const { summary } = norm.finalizeSession({ exitCode: 5 });
            assert.strictEqual(summary.malformedEventCount, 0);
            assert.strictEqual(summary.deselectedBddCount, expectedBdd);
            assert.strictEqual(summary.deselectedOrdinaryCount, expectedOrd);
            norm.dispose();
        }

        // 2. Multiple deselected events + duplicate replay + legacy payloads (no double counting)
        {
            const norm = new PytestBddEventNormalizer({ runId: 'multi-desel', expectedCaseCount: 2150 });
            norm.feedChunk(
                JSON.stringify({ schemaVersion: 1, seq: 1, ts: 1000, event: 'session_start', data: {} }) + '\n' +
                // Event 1: 1,500 deselected by -k (sampled to 2 IDs)
                JSON.stringify({
                    schemaVersion: 1,
                    seq: 2,
                    ts: 1001,
                    event: 'deselected',
                    data: {
                        count: 1502,
                        bddCount: 1500,
                        ordinaryCount: 2,
                        bddNodeIds: ['tests/test_a.py::test_1', 'tests/test_a.py::test_2'],
                        bddSampleCount: 2,
                        bddSampleTruncated: true
                    }
                }) + '\n' +
                // Event 2: 650 additional deselected by -m (disjoint sample IDs)
                JSON.stringify({
                    schemaVersion: 1,
                    seq: 3,
                    ts: 1002,
                    event: 'deselected',
                    data: {
                        count: 651,
                        bddCount: 650,
                        ordinaryCount: 1,
                        bddNodeIds: ['tests/test_b.py::test_3', 'tests/test_b.py::test_4'],
                        bddSampleCount: 2,
                        bddSampleTruncated: true
                    }
                }) + '\n' +
                // Event 3: Duplicate un-truncated event repeating already-counted IDs -> must add 0!
                JSON.stringify({
                    schemaVersion: 1,
                    seq: 4,
                    ts: 1003,
                    event: 'deselected',
                    data: {
                        count: 2,
                        bddCount: 2,
                        ordinaryCount: 0,
                        bddNodeIds: ['tests/test_a.py::test_1', 'tests/test_b.py::test_3'],
                        bddSampleCount: 2,
                        bddSampleTruncated: false
                    }
                }) + '\n' +
                JSON.stringify({ schemaVersion: 1, seq: 5, ts: 1004, event: 'session_finish', data: { exitStatus: 5 } }) + '\n'
            );
            const { summary } = norm.finalizeSession({ exitCode: 5 });
            assert.strictEqual(summary.deselectedBddCount, 2150, 'Multi-event deselection must total 1500 + 650 without double counting duplicates');
            assert.strictEqual(summary.deselectedOrdinaryCount, 3);
            norm.dispose();
        }

        // 3. Legacy payload without bddCount / bddSampleTruncated (only bddNodeIds array)
        {
            const norm = new PytestBddEventNormalizer({ runId: 'legacy-desel', expectedCaseCount: 2 });
            norm.feedChunk(
                JSON.stringify({ schemaVersion: 1, seq: 1, ts: 1000, event: 'session_start', data: {} }) + '\n' +
                JSON.stringify({
                    schemaVersion: 1,
                    seq: 2,
                    ts: 1001,
                    event: 'deselected',
                    data: {
                        bddNodeIds: ['tests/test_legacy.py::test_1', 'tests/test_legacy.py::test_2']
                    }
                }) + '\n' +
                JSON.stringify({
                    schemaVersion: 1,
                    seq: 3,
                    ts: 1002,
                    event: 'deselected',
                    data: {
                        bddNodeIds: ['tests/test_legacy.py::test_2', 'tests/test_legacy.py::test_3']
                    }
                }) + '\n' +
                JSON.stringify({ schemaVersion: 1, seq: 4, ts: 1003, event: 'session_finish', data: { exitStatus: 5 } }) + '\n'
            );
            const { summary } = norm.finalizeSession({ exitCode: 5 });
            assert.strictEqual(summary.deselectedBddCount, 3, 'Legacy payloads must deduplicate overlapping bddNodeIds across events');
            norm.dispose();
        }
    });

    test('Preserves feature_background, rule_background, scenario, and explicit unknown step origins across reporter, normalizer, store, and Timeline HTML', function () {
        this.timeout(30000);
        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytestBddReporter.backgroundStepOrigins', requirePytestBdd: true })) {
            return;
        }

        const renderTimelineHtmlForScenario = (store: ExecutionResultStore, runId: string, scenarioId: string): string => {
            store.selectRun(runId);
            store.selectScenario(scenarioId, 'timeline');
            const snapshot = buildInspectorSnapshot(store);
            const script = getExecutionInspectorScript(snapshot);
            const elements: Record<string, { innerHTML: string; textContent: string; dataset: Record<string, string>; classList: { toggle: () => void; add: () => void; remove: () => void; contains: () => boolean }; style: Record<string, string>; setAttribute: () => void; removeAttribute: () => void; getAttribute: () => null; querySelectorAll: () => unknown[]; querySelector: () => null; addEventListener: () => void; focus: () => void; scrollTop: number; scrollHeight: number; clientHeight: number }> = {};
            const getEl = (id: string) => {
                if (!elements[id]) {
                    elements[id] = {
                        innerHTML: '',
                        textContent: '',
                        dataset: {},
                        classList: { toggle: () => {}, add: () => {}, remove: () => {}, contains: () => false },
                        style: {},
                        setAttribute: () => {},
                        removeAttribute: () => {},
                        getAttribute: () => null,
                        querySelectorAll: () => [],
                        querySelector: () => null,
                        addEventListener: () => {},
                        focus: () => {},
                        scrollTop: 0,
                        scrollHeight: 0,
                        clientHeight: 0
                    };
                }
                return elements[id];
            };
            const sandbox = {
                acquireVsCodeApi: () => ({ postMessage: () => {}, getState: () => ({}), setState: () => {} }),
                window: {
                    innerWidth: 1200,
                    addEventListener: () => {},
                    matchMedia: () => ({ matches: false })
                },
                document: {
                    getElementById: (id: string) => getEl(id),
                    addEventListener: () => {},
                    querySelector: () => null,
                    querySelectorAll: () => [],
                    activeElement: null,
                    body: getEl('body')
                },
                navigator: { clipboard: { writeText: async () => {} } },
                setTimeout: () => 0,
                clearTimeout: () => {},
                setInterval: () => 0,
                clearInterval: () => {},
                requestAnimationFrame: (cb: () => void) => cb(),
                Date,
                Math,
                JSON,
                Array,
                Object,
                Map,
                Set,
                RegExp,
                Number,
                String,
                Boolean,
                Error,
                encodeURIComponent,
                decodeURIComponent
            };
            vm.runInNewContext(script, sandbox, { timeout: 2000 });
            return elements['ei-main-content']?.innerHTML ?? '';
        };

        // 1. Real pytest-bdd run: Feature BG line 3, Rule BG line 6, Scenario Outline step line 8 (duplicate text, 2 rows),
        //    failing step, missing scenario step (no bdd_step_start), second Rule without Background, and missing Feature BG step
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-bg-origins-'));
        try {
            fs.writeFileSync(path.join(root, 'pytest.ini'), '[pytest]\n', 'utf8');
            const featPath = path.join(root, 'features', 'origins.feature');
            const missingBgFeatPath = path.join(root, 'features', 'missing_bg.feature');
            fs.mkdirSync(path.dirname(featPath), { recursive: true });
            // Exact line numbers: 3 = Feature BG, 6 = Rule BG, 8 = Outline step (duplicate text with line 3)
            fs.writeFileSync(
                featPath,
                [
                    'Feature: Inherited Step Origins',
                    '  Background:',
                    '    Given shared step <a>',
                    '  Rule: Rule With BG',
                    '    Background:',
                    '      Given shared step <b>',
                    '    Scenario Outline: Outline in Rule 1',
                    '      Given shared step <a>',
                    '      Examples:',
                    '        | a  | b  |',
                    '        | X1 | Y1 |',
                    '        | X2 | Y2 |',
                    '    Scenario: Failing step in Rule 1',
                    '      When failing scenario step runs',
                    '    Scenario: Missing step in Rule 1',
                    '      When undefined scenario step runs',
                    '  Rule: Rule Without BG',
                    '    Scenario: Plain in Rule 2',
                    '      Given shared step X1'
                ].join('\n') + '\n',
                'utf8'
            );
            fs.writeFileSync(
                missingBgFeatPath,
                [
                    'Feature: Missing Feature Background Step',
                    '  Background:',
                    '    Given undefined background step',
                    '  Scenario: Blocked by missing BG',
                    '    Then never reached'
                ].join('\n') + '\n',
                'utf8'
            );
            fs.mkdirSync(path.join(root, 'tests'), { recursive: true });
            fs.writeFileSync(
                path.join(root, 'tests', 'test_origins.py'),
                [
                    'from pytest_bdd import given, parsers, scenarios, then, when',
                    '',
                    'scenarios("../features/origins.feature", "../features/missing_bg.feature")',
                    '',
                    '@given(parsers.parse("shared step {val}"))',
                    'def step_shared(val):',
                    '    assert val != ""',
                    '',
                    '@when("failing scenario step runs")',
                    'def step_fail():',
                    '    assert False, "intentional step failure"',
                    '',
                    '@then("never reached")',
                    'def step_never():',
                    '    assert True',
                    ''
                ].join('\n'),
                'utf8'
            );

            const eventsFile = path.join(root, 'events.ndjson');
            const pyPath = process.env.PYTHONPATH
                ? `${ASSETS_DIR}${path.delimiter}${process.env.PYTHONPATH}`
                : ASSETS_DIR;
            const runRes: cp.SpawnSyncReturns<string> = cp.spawnSync(
                localProbe.pythonExe!,
                ['-m', 'pytest', '-q', '-p', PYTEST_REPORTER_PLUGIN_MODULE, root],
                {
                    cwd: root,
                    encoding: 'utf8',
                    shell: false,
                    env: {
                        ...process.env,
                        PYTHONDONTWRITEBYTECODE: '1',
                        PYTHONPATH: pyPath,
                        [PYTEST_EVENTS_CHANNEL_ENV]: eventsFile
                    }
                }
            );
            assert.strictEqual(runRes.status, 1, `Expected exit 1 (failing + missing scenarios), got ${runRes.status}\n${runRes.stdout}\n${runRes.stderr}`);

            const rawNdjson = fs.readFileSync(eventsFile, 'utf8');
            const rawEnvelopes = rawNdjson
                .split(/\r?\n/)
                .filter(Boolean)
                .map(line => JSON.parse(line) as { event: string; data: Record<string, unknown> });

            // Verify raw reporter NDJSON for Outline rows (2 rows x 3 steps = 6 bdd_step_start and 6 bdd_step_end)
            const outlineStarts = rawEnvelopes.filter(
                e => e.event === 'bdd_step_start' && String(e.data.nodeid || '').includes('test_outline_in_rule_1')
            );
            const outlineEnds = rawEnvelopes.filter(
                e => e.event === 'bdd_step_end' && String(e.data.nodeid || '').includes('test_outline_in_rule_1')
            );
            assert.strictEqual(outlineStarts.length, 6, 'Two outline rows must emit 6 bdd_step_start events');
            assert.strictEqual(outlineEnds.length, 6, 'Two outline rows must emit 6 bdd_step_end events');
            for (const evList of [outlineStarts, outlineEnds]) {
                for (const ev of evList) {
                    const line = ev.data.stepLine;
                    if (line === 3) {
                        assert.strictEqual(ev.data.origin, 'feature_background', 'Line 3 must be feature_background');
                        assert.strictEqual(ev.data.isBackground, true, 'Line 3 must set isBackground=true');
                    } else if (line === 6) {
                        assert.strictEqual(ev.data.origin, 'rule_background', 'Line 6 must be rule_background');
                        assert.strictEqual(ev.data.isBackground, true, 'Line 6 must set isBackground=true');
                    } else if (line === 8) {
                        assert.strictEqual(ev.data.origin, 'scenario', 'Line 8 (duplicate text) must be scenario');
                        assert.strictEqual(ev.data.isBackground, false, 'Line 8 must set isBackground=false');
                    } else {
                        assert.fail(`Unexpected outline stepLine: ${String(line)}`);
                    }
                }
            }

            // Verify missing steps (bdd_step_missing without prior bdd_step_start) preserve origin & isBackground
            const missingScenarioEv = rawEnvelopes.find(
                e => e.event === 'bdd_step_missing' && String(e.data.nodeid || '').includes('test_missing_step_in_rule_1')
            );
            assert.ok(missingScenarioEv, 'Expected bdd_step_missing for undefined scenario step');
            assert.strictEqual(missingScenarioEv!.data.origin, 'scenario');
            assert.strictEqual(missingScenarioEv!.data.isBackground, false);

            const missingBgEv = rawEnvelopes.find(
                e => e.event === 'bdd_step_missing' && String(e.data.nodeid || '').includes('test_blocked_by_missing_bg')
            );
            assert.ok(missingBgEv, 'Expected bdd_step_missing for undefined Feature Background step');
            assert.strictEqual(missingBgEv!.data.origin, 'feature_background');
            assert.strictEqual(missingBgEv!.data.isBackground, true);
            const missingBgStarts = rawEnvelopes.filter(
                e => e.event === 'bdd_step_start' && String(e.data.nodeid || '').includes('test_blocked_by_missing_bg')
            );
            assert.strictEqual(missingBgStarts.length, 0, 'Undefined Feature Background step must occur without prior bdd_step_start');

            // Verify failing step event preserves origin & isBackground
            const failingEndEv = rawEnvelopes.find(
                e =>
                    e.event === 'bdd_step_end' &&
                    String(e.data.nodeid || '').includes('test_failing_step_in_rule_1') &&
                    e.data.status === 'failed'
            );
            assert.ok(failingEndEv, 'Expected failed bdd_step_end');
            assert.strictEqual(failingEndEv!.data.origin, 'scenario');
            assert.strictEqual(failingEndEv!.data.isBackground, false);

            // Feed through PytestBddEventNormalizer -> ExecutionResultStore -> Timeline HTML
            const runId = 'bg-origins-real-run';
            const store = new ExecutionResultStore();
            try {
                store.applyEvent({
                    type: 'run_started',
                    runId,
                    name: 'BG Origins Run',
                    framework: 'pytest-bdd',
                    mode: 'run',
                    workspaceId: vscode.Uri.file(root).toString(),
                    capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
                    totalSelected: 6,
                    timestamp: Date.now()
                });
                const normalizer = new PytestBddEventNormalizer({ runId, expectedCaseCount: 6 });
                const normalizedEvents = [
                    ...normalizer.feedChunk(rawNdjson),
                    ...normalizer.finalizeSession({ exitCode: runRes.status }).events
                ];
                for (const ev of normalizedEvents) {
                    store.applyEvent(ev);
                }
                store.applyEvent({ type: 'run_finished', runId, timestamp: Date.now() });

                // Normalizer event check for both outline rows (6 started + 6 finished)
                const normOutlineStarted = normalizedEvents.filter(
                    e => e.type === 'step_started' && e.scenarioId.includes('test_outline_in_rule_1')
                );
                assert.strictEqual(normOutlineStarted.length, 6);
                for (const ev of normOutlineStarted) {
                    if (ev.type === 'step_started') {
                        const ln = ev.location?.line;
                        if (ln === 3) {
                            assert.strictEqual(ev.origin, 'feature_background');
                            assert.strictEqual(ev.isBackground, true);
                        } else if (ln === 6) {
                            assert.strictEqual(ev.origin, 'rule_background');
                            assert.strictEqual(ev.isBackground, true);
                        } else if (ln === 8) {
                            assert.strictEqual(ev.origin, 'scenario');
                            assert.strictEqual(ev.isBackground, false);
                        }
                    }
                }

                const run = store.getRun(runId)!;
                const outlineRow1 = run.scenarios.find(s => s.id.includes('test_outline_in_rule_1') && s.id.includes('X1'))!;
                const outlineRow2 = run.scenarios.find(s => s.id.includes('test_outline_in_rule_1') && s.id.includes('X2'))!;
                const rule2Plain = run.scenarios.find(s => s.id.includes('test_plain_in_rule_2'))!;
                const missingBgSc = run.scenarios.find(s => s.id.includes('test_blocked_by_missing_bg'))!;
                const failingSc = run.scenarios.find(s => s.id.includes('test_failing_step_in_rule_1'))!;
                assert.ok(outlineRow1 && outlineRow2 && rule2Plain && missingBgSc && failingSc);

                // Both outline rows: lines 3, 6, 8 -> feature_background, rule_background, scenario (even with duplicate text "shared step X1")
                for (const rowSc of [outlineRow1, outlineRow2]) {
                    assert.strictEqual(rowSc.steps.length, 3);
                    assert.strictEqual(rowSc.steps[0].location?.line, 3);
                    assert.strictEqual(rowSc.steps[0].origin, 'feature_background');
                    assert.strictEqual(rowSc.steps[0].isBackground, true);
                    assert.strictEqual(rowSc.steps[1].location?.line, 6);
                    assert.strictEqual(rowSc.steps[1].origin, 'rule_background');
                    assert.strictEqual(rowSc.steps[1].isBackground, true);
                    assert.strictEqual(rowSc.steps[2].location?.line, 8);
                    assert.strictEqual(rowSc.steps[2].origin, 'scenario');
                    assert.strictEqual(rowSc.steps[2].isBackground, false);
                }
                assert.strictEqual(outlineRow1.steps[0].text, outlineRow1.steps[2].text, 'Control check: duplicate step text between line 3 and line 8');

                // Second Rule without Background: Feature BG + Scenario only, zero rule_background
                assert.strictEqual(rule2Plain.steps.length, 2);
                assert.strictEqual(rule2Plain.steps[0].origin, 'feature_background');
                assert.strictEqual(rule2Plain.steps[0].isBackground, true);
                assert.strictEqual(rule2Plain.steps[1].origin, 'scenario');
                assert.strictEqual(rule2Plain.steps[1].isBackground, false);

                // Missing Feature Background step (no prior step_started) in store
                assert.strictEqual(missingBgSc.steps.length, 1);
                assert.strictEqual(missingBgSc.steps[0].status, 'errored');
                assert.strictEqual(missingBgSc.steps[0].origin, 'feature_background');
                assert.strictEqual(missingBgSc.steps[0].isBackground, true);

                // Failing scenario step in store
                const failedStep = failingSc.steps.find(s => s.status === 'failed')!;
                assert.ok(failedStep);
                assert.strictEqual(failedStep.origin, 'scenario');
                assert.strictEqual(failedStep.isBackground, false);

                // Verify actual rendered Timeline HTML badges for Outline row 1 and Rule 2 without Background
                const row1Html = renderTimelineHtmlForScenario(store, runId, outlineRow1.id);
                assert.ok(row1Html.includes('Inherited from Feature Background') && row1Html.includes('>Feature BG<'), 'Timeline HTML must render Feature BG badge for line 3');
                assert.ok(row1Html.includes('Inherited from Rule Background') && row1Html.includes('>Rule BG<'), 'Timeline HTML must render Rule BG badge for line 6');
                const row1Buttons = row1Html.match(/<button type="button" class="waterfall-row[\s\S]*?<\/button>/g) ?? [];
                assert.strictEqual(row1Buttons.length, 3, 'Outline row 1 Timeline must render 3 step rows');
                assert.ok(row1Buttons[0].includes('>Feature BG<'));
                assert.ok(row1Buttons[1].includes('>Rule BG<'));
                assert.strictEqual(row1Buttons[2].includes('>Feature BG<') || row1Buttons[2].includes('>Rule BG<') || row1Buttons[2].includes('>BG<'), false, 'Line 8 scenario step with duplicate text must not receive a Background badge');

                const rule2Html = renderTimelineHtmlForScenario(store, runId, rule2Plain.id);
                assert.ok(rule2Html.includes('>Feature BG<'), 'Rule without Background must still render Feature BG badge');
                assert.strictEqual(rule2Html.includes('>Rule BG<'), false, 'Rule without Background must not render Rule BG badge');
            } finally {
                store.dispose();
            }
        } finally {
            fs.rmSync(root, { recursive: true, force: true });
        }

        // 2. Missing metadata in Python reporter keeps unknown origin explicit (never forces isBackground=false)
        {
            const script = [
                'import json, os, sys, tempfile',
                'from types import SimpleNamespace',
                `sys.path.insert(0, ${JSON.stringify(ASSETS_DIR)})`,
                'import vscode_pytest_bdd_reporter as rep',
                'with tempfile.TemporaryDirectory() as td:',
                '    ev_path = os.path.join(td, "ev.ndjson")',
                '    r = rep._GherkinPowerToolsPytestReporter(ev_path)',
                '    r._open_channel()',
                '    req = SimpleNamespace(node=SimpleNamespace(nodeid="tests/t.py::test_unknown_meta"))',
                '    feat = SimpleNamespace(filename="f.feature", name="F", background=None, scenarios={})',
                '    sc = SimpleNamespace(name="S", line_number=None, rule=None)',
                '    st = SimpleNamespace(name="Given mystery step", keyword="Given", type="given", line_number=None, background=None)',
                '    r.pytest_bdd_before_step(req, feat, sc, st, lambda: None)',
                '    r.pytest_bdd_after_step(req, feat, sc, st, lambda: None, {})',
                '    r._close_channel()',
                '    lines = [json.loads(ln) for ln in open(ev_path, "r", encoding="utf-8") if ln.strip()]',
                '    print(json.dumps(lines, ensure_ascii=True))'
            ].join('\n');
            const pyRes = cp.spawnSync(localProbe.pythonExe!, ['-B', '-c', script], {
                encoding: 'utf8',
                shell: false,
                env: { ...process.env, PYTHONUTF8: '1' }
            });
            assert.strictEqual(pyRes.status, 0, `Python missing-metadata harness failed: ${pyRes.stderr}`);
            const emitted = JSON.parse(pyRes.stdout.trim()) as Array<{ event: string; data: Record<string, unknown> }>;
            assert.strictEqual(emitted.length, 2);
            for (const ev of emitted) {
                assert.strictEqual(ev.data.origin, 'unknown', `${ev.event} without verifiable line/template metadata must emit origin="unknown"`);
                assert.strictEqual(ev.data.isBackground, undefined, `${ev.event} without verifiable metadata must not emit definite isBackground=false`);
            }
        }

        // 3. Normalizer & store compatibility: explicit unknown, legacy isBackground-only messages, and Behave unchanged
        {
            const runId = 'compat-origins-run';
            const store = new ExecutionResultStore();
            try {
                store.applyEvent({
                    type: 'run_started',
                    runId,
                    name: 'Compat Run',
                    framework: 'pytest-bdd',
                    mode: 'run',
                    workspaceId: 'file:///ws',
                    capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
                    totalSelected: 1,
                    timestamp: 1000
                });
                const norm = new PytestBddEventNormalizer({ runId, expectedCaseCount: 1 });
                const evs = norm.feedChunk(
                    JSON.stringify({ schemaVersion: 1, seq: 1, ts: 1001, event: 'bdd_scenario_start', data: { nodeid: 'tests/t.py::test_compat', scenarioName: 'Compat' } }) + '\n' +
                    // Missing origin & isBackground -> explicit unknown
                    JSON.stringify({ schemaVersion: 1, seq: 2, ts: 1002, event: 'bdd_step_start', data: { nodeid: 'tests/t.py::test_compat', stepIndex: 0, keyword: 'Given', stepText: 'unknown meta step' } }) + '\n' +
                    JSON.stringify({ schemaVersion: 1, seq: 3, ts: 1003, event: 'bdd_step_end', data: { nodeid: 'tests/t.py::test_compat', stepIndex: 0, keyword: 'Given', stepText: 'unknown meta step', status: 'passed' } }) + '\n' +
                    // Legacy message without origin, with isBackground: true -> preserves isBackground=true and renders generic BG badge
                    JSON.stringify({ schemaVersion: 1, seq: 4, ts: 1004, event: 'bdd_step_start', data: { nodeid: 'tests/t.py::test_compat', stepIndex: 1, keyword: 'Given', stepText: 'legacy bg step', isBackground: true } }) + '\n' +
                    JSON.stringify({ schemaVersion: 1, seq: 5, ts: 1005, event: 'bdd_step_end', data: { nodeid: 'tests/t.py::test_compat', stepIndex: 1, keyword: 'Given', stepText: 'legacy bg step', status: 'passed' } }) + '\n' +
                    // Unknown on start upgraded to verified rule_background on end
                    JSON.stringify({ schemaVersion: 1, seq: 6, ts: 1006, event: 'bdd_step_start', data: { nodeid: 'tests/t.py::test_compat', stepIndex: 2, keyword: 'Given', stepText: 'refined on end', origin: 'unknown' } }) + '\n' +
                    JSON.stringify({ schemaVersion: 1, seq: 7, ts: 1007, event: 'bdd_step_end', data: { nodeid: 'tests/t.py::test_compat', stepIndex: 2, keyword: 'Given', stepText: 'refined on end', status: 'passed', origin: 'rule_background', isBackground: true } }) + '\n'
                );
                for (const ev of evs) {
                    store.applyEvent(ev);
                }
                const sc = store.getRun(runId)!.scenarios[0];
                assert.strictEqual(sc.steps[0].origin, 'unknown');
                assert.strictEqual(sc.steps[0].isBackground, undefined);
                assert.strictEqual(sc.steps[1].isBackground, true);
                assert.strictEqual(sc.steps[2].origin, 'rule_background');
                assert.strictEqual(sc.steps[2].isBackground, true);

                const compatHtml = renderTimelineHtmlForScenario(store, runId, sc.id);
                assert.ok(compatHtml.includes('>BG<') && compatHtml.includes('Inherited from Background'), 'Legacy isBackground=true without origin must render generic BG badge');
                assert.ok(compatHtml.includes('>Rule BG<'), 'Upgraded rule_background origin on step_finished must render Rule BG badge');
            } finally {
                store.dispose();
            }

            // BehaveEventNormalizer retains its existing feature_background / rule_background / scenario behavior
            const behaveNorm = new BehaveEventNormalizer('behave-origin-check', 'file:///ws');
            const resolveBehave = () => undefined;
            behaveNorm.normalize({ event: 'feature', data: { name: 'F', filename: 'f.feature', line: 1 } }, resolveBehave, 1000);
            behaveNorm.normalize({ event: 'scenario', data: { name: 'S', line: 7 } }, resolveBehave, 1001);
            const bEvs = [
                ...behaveNorm.normalize({ event: 'step_start', data: { name: 'bg1', keyword: 'Given', line: 3, origin: 'feature_background', is_background: true } }, resolveBehave, 1002),
                ...behaveNorm.normalize({ event: 'step', data: { name: 'bg1', keyword: 'Given', line: 3, status: 'passed', origin: 'feature_background', is_background: true } }, resolveBehave, 1003),
                ...behaveNorm.normalize({ event: 'step_start', data: { name: 'bg2', keyword: 'Given', line: 6, origin: 'rule_background', is_background: true } }, resolveBehave, 1004),
                ...behaveNorm.normalize({ event: 'step', data: { name: 'bg2', keyword: 'Given', line: 6, status: 'passed', origin: 'rule_background', is_background: true } }, resolveBehave, 1005),
                ...behaveNorm.normalize({ event: 'step_start', data: { name: 'own', keyword: 'Given', line: 8, origin: 'scenario', is_background: false } }, resolveBehave, 1006),
                ...behaveNorm.normalize({ event: 'step', data: { name: 'own', keyword: 'Given', line: 8, status: 'passed', origin: 'scenario', is_background: false } }, resolveBehave, 1007)
            ];
            const bFinished = bEvs.filter(e => e.type === 'step_finished');
            assert.strictEqual(bFinished.length, 3);
            assert.strictEqual(bFinished[0].type === 'step_finished' ? bFinished[0].origin : undefined, 'feature_background');
            assert.strictEqual(bFinished[1].type === 'step_finished' ? bFinished[1].origin : undefined, 'rule_background');
            assert.strictEqual(bFinished[2].type === 'step_finished' ? bFinished[2].origin : undefined, 'scenario');
        }
    });
});
