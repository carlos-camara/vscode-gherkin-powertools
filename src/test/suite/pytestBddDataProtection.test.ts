import * as assert from 'assert';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    MAX_PYTEST_EVENT_LINE_BYTES,
    MAX_PYTEST_STREAM_DIAGNOSTICS,
    PYTEST_EVENTS_CHANNEL_ENV,
    PytestBddEventNormalizer,
    resolveBundledPytestReporterPath
} from '../../executionInspector/pytestBddReporter';
import { PYTEST_BDD_EXECUTION_CAPABILITIES } from '../../executionInspector/pytestOutcomes';
import {
    buildScenarioOutlineResults,
    computeExecutionCounts,
    formatExecutionReportCsv,
    formatExecutionReportJson,
    formatExecutionSummaryMarkdown,
    formatRedactedExampleRowSummary,
    isSensitiveExampleColumn,
    neutralizeSpreadsheetFormula,
    redactExampleCellValue,
    redactExampleRowValues,
    redactSensitiveFailureText
} from '../../executionInspector/models';
import { ExecutionResultStore, ExecutionStoreChangeEvent } from '../../executionInspector/store';
import {
    buildInspectorSnapshot,
    getExecutionInspectorHtml
} from '../../executionInspector/inspectorPanel';
import { validateInspectorMessage } from '../../executionInspector/webview/messageValidation';
import { validateHealthDashboardMessage } from '../../webview/healthDashboardMessaging';
import { isAllowedOpenFileUri } from '../../webview/security';
import { getDashboardHtml, ProjectHealthMetrics } from '../../statistics';
import {
    PYTEST_COLLECTION_REPORT_ENV,
    resolveBundledPytestCollectorPath
} from '../../frameworks/pytestBddCollection';
import { PYTEST_CHANNEL_NONCE_ENV } from '../../pythonRuntime';

function findPythonWithPytestBdd(): string | undefined {
    const candidates = process.platform === 'win32'
        ? ['python', 'py']
        : ['python3', 'python'];
    for (const exe of candidates) {
        const prefixArgs = exe === 'py' ? ['-3'] : [];
        const probe = cp.spawnSync(
            exe,
            [...prefixArgs, '-c', 'import pytest, pytest_bdd; print("OK")'],
            { encoding: 'utf8', timeout: 10000, shell: false }
        );
        if (probe.status === 0 && (probe.stdout || '').includes('OK')) {
            return exe;
        }
    }
    return undefined;
}

function makeEnvelope(seq: number, event: string, data: Record<string, unknown>, ts: number = 1000 + seq): string {
    return `${JSON.stringify({ schemaVersion: 1, seq, ts, event, data })}\n`;
}

suite('pytest-bdd Data Protection, Event Bounds, Fixture Privacy & Export Security', function () {
    this.timeout(60000);

    test('Validates event schema, channel nonce, nodeids, source URIs, and bounds diagnostics/frames', () => {
        const expectedNonce = 'nonce-abc-123456';
        const normalizer = new PytestBddEventNormalizer({
            runId: 'sec-run-1',
            expectedChannelNonce: expectedNonce,
            expectedCaseCount: 1
        });

        // 1. Mismatched channel nonce on session_start must be flagged
        normalizer.feedChunk(
            makeEnvelope(1, 'session_start', {
                channelNonce: 'tampered-nonce-999',
                pytestVersion: '9.0.0',
                pytestBddVersion: '9.0.1'
            })
        );

        // 2. Invalid nodeids (traversal, control chars) must be rejected cleanly
        const traversalEvs = normalizer.feedChunk(
            makeEnvelope(2, 'bdd_scenario_start', {
                nodeid: '../../etc/passwd::test_evil',
                featureName: 'Auth',
                scenarioName: 'Evil'
            })
        );
        assert.strictEqual(traversalEvs.length, 0, 'Traversal nodeid must not emit scenario events');

        const ctrlNodeEvs = normalizer.feedChunk(
            makeEnvelope(3, 'bdd_scenario_start', {
                nodeid: 'tests/test_a.py::test_ctrl\u0000injected',
                featureName: 'Auth',
                scenarioName: 'Ctrl'
            })
        );
        assert.strictEqual(ctrlNodeEvs.length, 0, 'Control-char nodeid must be rejected');

        // 3. Oversized event line (> MAX_PYTEST_EVENT_LINE_BYTES) must be dropped without crashing
        const oversizedEvs = normalizer.feedChunk(
            makeEnvelope(4, 'bdd_step_start', {
                nodeid: 'tests/test_a.py::test_ok',
                stepText: 'x'.repeat(MAX_PYTEST_EVENT_LINE_BYTES + 2048)
            })
        );
        assert.strictEqual(oversizedEvs.length, 0, 'Oversized event frame must be dropped');

        // 4. Subsequent valid scenario with hostile URIs and embedded secrets must sanitize paths & secrets
        const validStart = normalizer.feedChunk(
            makeEnvelope(5, 'bdd_scenario_start', {
                nodeid: 'tests/test_auth.py::test_login',
                featurePath: 'javascript:alert(1)',
                featureName: 'Auth sk-live-FeatureSecretToken999999',
                scenarioName: 'Login with Authorization: Bearer ScenBearerSecret111',
                scenarioLine: 10,
                tags: ['smoke', 'token=TagSecretValue222']
            })
        );
        const scStarted = validStart.find(e => e.type === 'scenario_started');
        assert.ok(scStarted && scStarted.type === 'scenario_started');
        assert.strictEqual(scStarted.featureUri, undefined, 'javascript: featurePath must be rejected');
        assert.ok(!(scStarted.featureName || '').includes('FeatureSecretToken999999'));
        assert.ok(!(scStarted.scenarioName || '').includes('ScenBearerSecret111'));
        assert.ok(!(scStarted.tags || []).some(t => t.includes('TagSecretValue222')));

        const hostileStep = normalizer.feedChunk(
            makeEnvelope(6, 'bdd_step_end', {
                nodeid: 'tests/test_auth.py::test_login',
                keyword: 'When',
                stepText: "I send db_password = 'StepInlineSecret333'",
                status: 'failed',
                implFile: 'command:workbench.action.terminal.new',
                implLine: 5,
                error: {
                    message: 'AssertionError: Cookie: sid=ErrCookieSecret444; path=/',
                    exceptionType: 'AssertionError'
                }
            })
        );
        const stFinished = hostileStep.find(e => e.type === 'step_finished');
        assert.ok(stFinished && stFinished.type === 'step_finished');
        assert.strictEqual(stFinished.implementationLocation, undefined, 'command: implFile must be rejected');
        assert.ok(!stFinished.text.includes('StepInlineSecret333'));
        assert.ok(!stFinished.error?.message.includes('ErrCookieSecret444'));

        // Traversal file URI in implFile must also be rejected
        const traversalImpl = normalizer.feedChunk(
            makeEnvelope(7, 'bdd_step_end', {
                nodeid: 'tests/test_auth.py::test_login',
                keyword: 'Then',
                stepText: 'step two',
                status: 'passed',
                implFile: 'file:///workspace/tests/../../etc/passwd',
                implLine: 1
            })
        );
        const st2 = traversalImpl.find(e => e.type === 'step_finished');
        assert.ok(st2 && st2.type === 'step_finished');
        assert.strictEqual(st2.implementationLocation, undefined, 'Traversal file:// URI must be rejected');

        // 5. Diagnostic flood (> MAX_PYTEST_STREAM_DIAGNOSTICS) must bound retained diagnostics
        let floodChunk = '';
        for (let i = 0; i < MAX_PYTEST_STREAM_DIAGNOSTICS + 120; i++) {
            floodChunk += `{not-valid-json-${i}\n`;
        }
        normalizer.feedChunk(floodChunk);

        const finalized = normalizer.finalizeSession({ exitCode: 1 });
        assert.strictEqual(finalized.summary.channelNonceValid, false, 'Mismatched nonce must set channelNonceValid=false');
        assert.ok(
            finalized.summary.streamDiagnostics.some(d => d.code === 'channel_nonce_mismatch'),
            'Must record channel_nonce_mismatch diagnostic'
        );
        assert.ok(
            finalized.summary.streamDiagnostics.some(d => d.code === 'invalid_nodeid'),
            'Must record invalid_nodeid diagnostic'
        );
        assert.ok(
            finalized.summary.streamDiagnostics.length <= MAX_PYTEST_STREAM_DIAGNOSTICS,
            `Retained diagnostics (${finalized.summary.streamDiagnostics.length}) must stay bounded to <= ${MAX_PYTEST_STREAM_DIAGNOSTICS}`
        );
        assert.ok(
            finalized.summary.malformedEventCount >= MAX_PYTEST_STREAM_DIAGNOSTICS + 120,
            'Total malformed count must remain accurate even when retained diagnostic samples are capped'
        );
    });

    test('Column-aware Examples redaction and compound secret redaction avoid false positives', () => {
        // Positive sensitive column headers
        for (const col of [
            'password',
            'user_password',
            'dbPassword',
            'passwd',
            'pwd',
            'api_key',
            'apiKey',
            'auth_token',
            'accessToken',
            'client_secret',
            'private_key',
            'authorization',
            'cookie',
            'jwt',
            'credential'
        ]) {
            assert.strictEqual(isSensitiveExampleColumn(col), true, `Expected "${col}" to be classified as sensitive`);
            assert.strictEqual(redactExampleCellValue(col, 'plain-value-123'), '<redacted>');
        }

        // Negative non-sensitive column headers (no false positives)
        for (const col of [
            'username',
            'email',
            'status',
            'amount',
            'currency',
            'token_count',
            'max_tokens',
            'prompt_tokens',
            'expected_message'
        ]) {
            assert.strictEqual(isSensitiveExampleColumn(col), false, `Expected "${col}" NOT to be classified as sensitive`);
            assert.strictEqual(redactExampleCellValue(col, 'ordinary-value'), 'ordinary-value');
        }

        // Empty cells remain empty rather than becoming '<redacted>'
        assert.strictEqual(redactExampleCellValue('password', ''), '');

        // Row redaction masks sensitive columns AND inline tokens in non-sensitive columns
        const redactedRow = redactExampleRowValues(
            ['username', 'password', 'notes'],
            ['alice', 'Hunter2PlainPass', 'uses Bearer eyJ12345678.eyJ12345678.sig12345678']
        );
        assert.deepStrictEqual(redactedRow, ['alice', '<redacted>', 'uses Bearer <redacted>']);

        const summary = formatRedactedExampleRowSummary(
            ['username', 'password'],
            ['alice', 'Hunter2PlainPass']
        );
        assert.strictEqual(summary, 'username=alice | password=<redacted>');

        // Compound secret variable names (e.g. pytest --showlocals frames)
        const localsFrame = [
            "db_password = 'Super Secret Pass 42'",
            'user_api_key = "sk-live-1234567890abcdef12345"',
            'max_tokens = 256',
            'username = "alice"'
        ].join('\n');
        const redactedLocals = redactSensitiveFailureText(localsFrame);
        assert.ok(!redactedLocals.includes('Super Secret Pass 42'));
        assert.ok(!redactedLocals.includes('sk-live-1234567890abcdef12345'));
        assert.ok(redactedLocals.includes('max_tokens = 256'), 'Non-secret numeric variable must stay intact');
        assert.ok(redactedLocals.includes('username = "alice"'), 'Non-secret username must stay intact');
    });

    test('Protects webview snapshots, CSP, HTML escaping, message validation, and CSV/JSON/Markdown exports against XSS, formula injection, and secret leakage', () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const emittedEvents: ExecutionStoreChangeEvent[] = [];
        const sub = store.onDidChange(ev => emittedEvents.push(ev));

        try {
            const xssName = '<script>alert("xss")</script><img src=x onerror=alert(1)>';
            const formulaName = "=CMD|'/C calc'!A0";

            store.applyEvent({
                type: 'run_started',
                runId: 'sec-export-1',
                name: `pytest-bdd ${xssName} Authorization: Bearer RunHeaderSecret001`,
                framework: 'pytest-bdd',
                mode: 'run',
                workspaceId: 'file:///C:/Users/alice/project',
                workspaceName: 'C:\\Users\\alice\\project',
                capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
                totalSelected: 2,
                timestamp: 2000
            });

            store.applyEvent({
                type: 'scenario_started',
                runId: 'sec-export-1',
                scenarioId: 'sc-outline-1',
                featureId: 'feat-auth',
                featureName: `Auth ${xssName}`,
                featureUri: 'file:///C:/Users/alice/project/features/auth.feature',
                scenarioName: `${formulaName} ${xssName}`,
                line: 14,
                isOutlineExample: true,
                exampleGroup: 'Credentials',
                exampleGroupIndex: 0,
                exampleGroupLine: 11,
                exampleRowIndex: 0,
                exampleColumns: ['username', 'password', 'formula_col'],
                exampleValues: ['alice', 'PlainSecretPass987', '+1+1'],
                exampleLabel: 'username=alice | password=PlainSecretPass987 | formula_col=+1+1',
                exampleRowValues: 'username=alice | password=PlainSecretPass987 | formula_col=+1+1',
                bindingName: '@SUM(A1:A5) <svg onload=alert(1)>',
                customParameterId: 'id-sk-live-CustomParamSecret555555',
                runtimeNodeId: 'tests/test_auth.py::test_login[alice-PlainSecretPass987]',
                timestamp: 2010
            });

            store.applyEvent({
                type: 'output_appended',
                runId: 'sec-export-1',
                scenarioId: 'sc-outline-1',
                text: "DEBUG db_password = 'OutputSecretPass111' Bearer OutBearerSecret222 <script>alert(9)</script>\n"
            });

            store.applyEvent({
                type: 'scenario_finished',
                runId: 'sec-export-1',
                scenarioId: 'sc-outline-1',
                status: 'failed',
                failureOrigin: 'setup',
                durationMs: 120,
                error: {
                    message: '-2+3 AssertionError: token=ErrorSecretToken333 <img src=x onerror=alert(2)>',
                    stackTrace: "tests/conftest.py:9: in auth_fixture\n    db_password = 'StackSecretPass444'",
                    exceptionType: 'AssertionError',
                    failureOrigin: 'setup'
                },
                endTime: 2130
            });

            store.applyEvent({
                type: 'scenario_started',
                runId: 'sec-export-1',
                scenarioId: 'sc-xfail-2',
                featureId: 'feat-auth',
                featureName: 'Auth',
                featureUri: 'file:///C:/Users/alice/project/features/auth.feature',
                scenarioName: '\t=HYPERLINK("http://evil.test","click")',
                line: 25,
                timestamp: 2140
            });

            store.applyEvent({
                type: 'scenario_finished',
                runId: 'sec-export-1',
                scenarioId: 'sc-xfail-2',
                status: 'skipped',
                outcomeAnnotation: 'xfail',
                skipReason: 'known bug api_key=SkipSecret555',
                durationMs: 10,
                endTime: 2150
            });

            store.applyEvent({
                type: 'run_finished',
                runId: 'sec-export-1',
                status: 'failed',
                timestamp: 2200
            });

            const run = store.getRun('sec-export-1')!;
            const counts = computeExecutionCounts(run);
            assert.strictEqual(counts.discovered, 2);

            // 1. ExecutionResultStore output_appended redacts secrets immediately on ingestion & outputDelta
            assert.ok(!run.output.includes('OutputSecretPass111'), 'Store run.output must redact secret assignments');
            assert.ok(!run.output.includes('OutBearerSecret222'), 'Store run.output must redact Bearer tokens');
            const outDeltaEv = emittedEvents.find(e => e.reason === 'output_appended');
            assert.ok(outDeltaEv?.outputDelta && !outDeltaEv.outputDelta.includes('OutputSecretPass111'));

            // 2. Scenario Outline Results redacts sensitive Examples column values
            const outlineView = buildScenarioOutlineResults(run, run.scenarios[0]);
            assert.ok(outlineView);
            const row = outlineView.blocks[0].rows[0];
            assert.deepStrictEqual(row.values, ['alice', '<redacted>', '+1+1']);
            assert.ok(!row.exampleLabel?.includes('PlainSecretPass987'));
            assert.ok(!row.customParameterId?.includes('CustomParamSecret555555'));

            // 3. Webview snapshot redacts Examples, errors, stackTraces, skipReason, and output
            const snapshot = buildInspectorSnapshot(store, undefined, true);
            const scSnap = snapshot.selectedRun!.scenarios[0];
            for (const leaked of [
                'PlainSecretPass987',
                'OutputSecretPass111',
                'OutBearerSecret222',
                'ErrorSecretToken333',
                'StackSecretPass444',
                'SkipSecret555',
                'CustomParamSecret555555'
            ]) {
                assert.ok(!JSON.stringify(scSnap.exampleValues).includes(leaked));
                assert.ok(!(scSnap.exampleRowValues || '').includes(leaked));
                assert.ok(!(scSnap.exampleLabel || '').includes(leaked));
                assert.ok(!(scSnap.customParameterId || '').includes(leaked));
                assert.ok(!(scSnap.error?.message || '').includes(leaked));
                assert.ok(!(scSnap.error?.stackTrace || '').includes(leaked));
                assert.ok(!scSnap.output.includes(leaked));
                assert.ok(!(snapshot.selectedRun!.scenarios[1].skipReason || '').includes(leaked));
            }

            // 4. Webview HTML enforces strict nonce CSP and contains zero raw hostile tags
            const nonce = '0123456789abcdef0123456789abcdef';
            const inspectorHtml = getExecutionInspectorHtml({
                nonce,
                cspSource: 'vscode-webview://test',
                initialSnapshot: snapshot
            });
            assert.ok(inspectorHtml.includes(`script-src 'nonce-${nonce}'`));
            assert.ok(inspectorHtml.includes("default-src 'none'"));
            assert.ok(inspectorHtml.includes("object-src 'none'"));
            assert.ok(inspectorHtml.includes("base-uri 'none'"));
            assert.ok(inspectorHtml.includes("form-action 'none'"));
            assert.ok(!inspectorHtml.includes('unsafe-eval'));
            assert.ok(!inspectorHtml.includes('<script>alert("xss")</script>'), 'Raw <script> payload must not appear in HTML');
            assert.ok(!inspectorHtml.includes('<img src=x onerror=alert(1)>'), 'Raw <img> payload must not appear in HTML');
            assert.ok(!inspectorHtml.includes('<svg onload=alert(1)>'), 'Raw <svg> payload must not appear in HTML');

            // 5. Health Dashboard HTML escapes hostile pytest-bdd frameworkSummary and keeps strict CSP
            const metrics: ProjectHealthMetrics = {
                totalFiles: 1,
                totalFeatures: 1,
                totalScenarios: 1,
                totalBackgrounds: 0,
                totalSteps: 1,
                totalTags: 0,
                averageScenarioLength: 1,
                averageBackgroundLength: 0,
                largestFeatures: [],
                largestScenarios: [],
                undefinedSteps: [],
                tagFrequencies: [],
                stepAnalysis: {
                    totalStepDefs: 1,
                    unusedSteps: [],
                    duplicatedSteps: [],
                    ambiguousSteps: []
                },
                parseErrors: [],
                scores: {
                    complexity: 100,
                    maintainability: 100,
                    health: 100,
                    maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
                    complexityPenalties: {
                        scenarioLength: 0,
                        largestScenario: 0,
                        backgroundLength: 0,
                        largestFeature: 0
                    }
                },
                frameworkSummary: {
                    frameworksDetected: ['pytest-bdd'],
                    featureCountsByFramework: { behave: 0, pytestBdd: 1, ambiguous: 0 },
                    staticCompleteness: 'partial',
                    uncertainStepCount: 1,
                    unboundFeatureCount: 1,
                    dynamicBindingCount: 1,
                    uncertainties: [
                        {
                            kind: 'dynamic_binding',
                            uri: 'file:///ws/tests/test_dyn.py',
                            line: 4,
                            message: '<script>alert("dash")</script><img src=x onerror=alert(1)>'
                        }
                    ]
                }
            };
            const dashHtml = getDashboardHtml(metrics, [], '1.9.0', [], 0, {
                nonce,
                cspSource: 'vscode-webview://test'
            });
            assert.ok(dashHtml.includes(`script-src 'nonce-${nonce}'`));
            assert.ok(!dashHtml.includes('<script>alert("dash")</script>'));
            assert.ok(!dashHtml.includes('<img src=x onerror=alert(1)>'));

            // 6. Webview message validation blocks unsafe URIs and unknown commands
            assert.strictEqual(
                validateInspectorMessage({ type: 'openSource', uri: 'javascript:alert(1)', line: 1 }),
                undefined
            );
            assert.strictEqual(
                validateInspectorMessage({ type: 'openSource', uri: 'file:///ws/../../etc/passwd', line: 1 }),
                undefined
            );
            assert.strictEqual(
                validateInspectorMessage({ type: 'openSource', uri: 'https://evil.test/a.py', line: 1 }),
                undefined
            );
            assert.ok(
                validateInspectorMessage({ type: 'openSource', uri: 'file:///ws/tests/test_a.py', line: 12 }),
                'Legitimate file:// URI must pass message validation'
            );
            assert.strictEqual(
                validateHealthDashboardMessage(
                    { command: 'openFile', uri: 'javascript:alert(1)', line: 1 },
                    { validateUri: raw => (isAllowedOpenFileUri(raw) ? raw : undefined) }
                ),
                undefined
            );

            // 7. Sanitized JSON, CSV, and Markdown exports redact ALL secrets & neutralize CSV formulas
            const jsonText = formatExecutionReportJson(run);
            const csvText = formatExecutionReportCsv(run);
            const mdText = formatExecutionSummaryMarkdown(run);

            for (const leaked of [
                'RunHeaderSecret001',
                'PlainSecretPass987',
                'OutputSecretPass111',
                'OutBearerSecret222',
                'ErrorSecretToken333',
                'StackSecretPass444',
                'SkipSecret555',
                'CustomParamSecret555555'
            ]) {
                assert.ok(!jsonText.includes(leaked), `JSON export must not leak "${leaked}"`);
                assert.ok(!csvText.includes(leaked), `CSV export must not leak "${leaked}"`);
                assert.ok(!mdText.includes(leaked), `Markdown export must not leak "${leaked}"`);
            }

            // Reconciled counts in JSON and CSV
            const parsedJson = JSON.parse(jsonText);
            assert.strictEqual(parsedJson.counts.discovered, 2);
            assert.strictEqual(parsedJson.scenarios.length, 2);
            assert.strictEqual(parsedJson.pytestOutcomes.setupFailures, 1);
            assert.strictEqual(parsedJson.pytestOutcomes.xfail, 1);

            const csvLines = csvText.split('\n');
            assert.strictEqual(csvLines.length, 3, 'CSV must contain 1 header + 2 scenario rows');
            assert.ok(csvLines[1].includes(`"'=CMD`), 'Leading = formula in scenarioName must be neutralized with leading quote');
            assert.ok(csvLines[1].includes(`"'@SUM`), 'Leading @ formula in bindingName must be neutralized');
            assert.ok(csvLines[1].includes(`"'-2+3`), 'Leading - formula in failureMessage must be neutralized');
            assert.ok(csvLines[2].includes(`"'=HYPERLINK`), 'Tab-prefixed formula in scenarioName must be trimmed and neutralized with leading quote');
            assert.strictEqual(neutralizeSpreadsheetFormula('\t=1+1'), "'\t=1+1", 'Direct formula neutralizer must guard leading tab');
            assert.strictEqual(neutralizeSpreadsheetFormula('\r+2+2'), "'\r+2+2", 'Direct formula neutralizer must guard leading CR');
            assert.ok(!mdText.includes('<script>alert("xss")</script>'), 'Markdown export must escape raw HTML');

            // 8. Regression: sensitive Examples cell values embedded in pytest nodeids or rendered step text must never leak
            const regNow = Date.now();
            const nodeIdPassSecret = 'NodeIdEmbeddedPlainPass999111';
            const nodeIdRunId = 'sec-nodeid-example-run';
            store.applyEvent({
                type: 'run_started',
                runId: nodeIdRunId,
                name: 'NodeId Secret Redaction Regression',
                framework: 'pytest-bdd',
                mode: 'run',
                workspaceId: 'file:///ws',
                capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
                totalSelected: 1,
                timestamp: regNow + 100
            });
            const nodeIdNormalizer = new PytestBddEventNormalizer({
                runId: nodeIdRunId,
                resolveNodeId: nid => ({
                    scenarioId: `sc::${nid}`,
                    featureId: 'feat-sec-nodeid',
                    featureName: 'Secret handling',
                    featureUri: 'file:///ws/secret.feature',
                    scenarioName: 'Login fails safely',
                    line: 10,
                    isOutlineExample: true,
                    exampleGroup: 'Examples',
                    exampleGroupIndex: 0,
                    exampleGroupLine: 8,
                    exampleRowIndex: 0,
                    exampleColumns: ['username', 'password'],
                    exampleValues: ['alice', nodeIdPassSecret],
                    exampleRowValues: `username=alice | password=${nodeIdPassSecret}`,
                    runtimeNodeId: nid
                })
            });
            const syntheticNodeId = `test_secret.py::test_login_fails_safely[alice-${nodeIdPassSecret}]`;
            const syntheticStream = [
                JSON.stringify({
                    schemaVersion: 1,
                    seq: 1,
                    ts: regNow + 101,
                    event: 'bdd_step_start',
                    data: {
                        nodeid: syntheticNodeId,
                        stepIndex: 0,
                        keyword: 'When',
                        stepText: `user "alice" authenticates with "${nodeIdPassSecret}"`,
                        stepLine: 5
                    }
                }),
                JSON.stringify({
                    schemaVersion: 1,
                    seq: 2,
                    ts: regNow + 102,
                    event: 'bdd_step_end',
                    data: {
                        nodeid: syntheticNodeId,
                        stepIndex: 0,
                        keyword: 'When',
                        stepText: `user "alice" authenticates with "${nodeIdPassSecret}"`,
                        stepLine: 5,
                        status: 'passed',
                        durationSec: 0.015
                    }
                }),
                JSON.stringify({
                    schemaVersion: 1,
                    seq: 3,
                    ts: regNow + 103,
                    event: 'phase_report',
                    data: { nodeid: syntheticNodeId, when: 'setup', outcome: 'passed', durationSec: 0.001, isBdd: true }
                }),
                JSON.stringify({
                    schemaVersion: 1,
                    seq: 4,
                    ts: regNow + 104,
                    event: 'phase_report',
                    data: { nodeid: syntheticNodeId, when: 'call', outcome: 'passed', durationSec: 0.015, isBdd: true }
                }),
                JSON.stringify({
                    schemaVersion: 1,
                    seq: 5,
                    ts: regNow + 105,
                    event: 'phase_report',
                    data: { nodeid: syntheticNodeId, when: 'teardown', outcome: 'passed', durationSec: 0.001, isBdd: true }
                })
            ].join('\n') + '\n';
            for (const ev of nodeIdNormalizer.feedChunk(syntheticStream)) {
                store.applyEvent(ev);
            }
            for (const ev of nodeIdNormalizer.finalizeSession({ exitCode: 0 }).events) {
                store.applyEvent(ev);
            }
            const nodeIdRun = store.getRun(nodeIdRunId)!;
            const nodeIdJson = formatExecutionReportJson(nodeIdRun);
            const nodeIdCsv = formatExecutionReportCsv(nodeIdRun);
            const nodeIdMd = formatExecutionSummaryMarkdown(nodeIdRun);
            const nodeIdSnap = buildInspectorSnapshot(store, nodeIdRunId, true);
            assert.ok(!nodeIdJson.includes(nodeIdPassSecret), 'JSON export must redact sensitive example value embedded in pytest nodeid');
            assert.ok(!nodeIdCsv.includes(nodeIdPassSecret), 'CSV export must redact sensitive example value embedded in pytest nodeid');
            assert.ok(!nodeIdMd.includes(nodeIdPassSecret), 'Markdown export must redact sensitive example value embedded in step text');
            assert.ok(
                !nodeIdSnap.selectedRun!.scenarios[0].steps[0].text.includes(nodeIdPassSecret),
                'Inspector snapshot step text must redact sensitive example value'
            );
        } finally {
            sub.dispose();
            store.dispose();
        }
    });

    test('Real pytest-bdd execution captures zero fixture values/locals/env secrets and verifies nonce on committed fixture', () => {
        const reporterPath = resolveBundledPytestReporterPath();
        const collectorPath = resolveBundledPytestCollectorPath();
        assert.ok(reporterPath && collectorPath, 'Bundled pytest-bdd plugins must exist');
        const reporterSource = fs.readFileSync(reporterPath, 'utf8');
        assert.ok(!reporterSource.includes('os.environ.items'), 'Reporter must never serialize os.environ');
        assert.ok(!reporterSource.includes('repr(step_func_args)'), 'Reporter must never capture repr(step_func_args)');
        assert.ok(!reporterSource.includes('"stepFuncArgs"'), 'Reporter must never emit stepFuncArgs in event payloads');

        const pythonExe = findPythonWithPytestBdd();
        if (!pythonExe) {
            return;
        }
        const prefixArgs = pythonExe === 'py' ? ['-3'] : [];
        const assetsDir = path.dirname(reporterPath);

        const fixtureSentinel = 'sk-live-FixtureReprSecret9999999999';
        const localsSentinel = 'LocalShowLocalsSecret8888888';
        const bearerSentinel = 'LiveErrorBearerToken7777777';
        const envSentinel = 'EnvDumpSentinelValue6666666';
        const examplePassSentinel = 'ExampleTablePlainPass555555';

        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-data-prot-'));
        const eventsFile = path.join(tempDir, 'events.ndjson');
        const nonce = crypto.randomBytes(12).toString('hex');

        try {
            fs.writeFileSync(
                path.join(tempDir, 'secret.feature'),
                [
                    'Feature: Secret handling',
                    '',
                    '  Scenario Outline: Login fails safely',
                    '    Given a secret fixture is loaded',
                    '    When user "<username>" authenticates with "<password>"',
                    '    Then login assertion fails safely',
                    '',
                    '    Examples:',
                    '      | username | password |',
                    `      | alice    | ${examplePassSentinel} |`
                ].join('\n'),
                'utf8'
            );

            fs.writeFileSync(
                path.join(tempDir, 'test_secret.py'),
                [
                    'import pytest',
                    'from pytest_bdd import given, when, then, scenarios, parsers',
                    '',
                    'scenarios("secret.feature")',
                    '',
                    '@pytest.fixture',
                    'def secret_api_key():',
                    `    return "${fixtureSentinel}"`,
                    '',
                    '@given("a secret fixture is loaded")',
                    'def load_secret(secret_api_key):',
                    '    assert len(secret_api_key) > 5',
                    '',
                    '@when(parsers.parse(\'user "{username}" authenticates with "{password}"\'))',
                    'def auth_step(username, password):',
                    '    assert username == "alice"',
                    '',
                    '@then("login assertion fails safely")',
                    'def fail_step(secret_api_key):',
                    `    db_password = "${localsSentinel}"`,
                    `    raise AssertionError(f"Auth rejected Authorization: Bearer ${bearerSentinel}")`
                ].join('\n'),
                'utf8'
            );

            const existingPyPath = process.env.PYTHONPATH || '';
            const pyPath = existingPyPath ? `${assetsDir}${path.delimiter}${existingPyPath}` : assetsDir;

            const run = cp.spawnSync(
                pythonExe,
                [
                    ...prefixArgs,
                    '-m',
                    'pytest',
                    '--showlocals',
                    '-p',
                    'vscode_pytest_bdd_reporter',
                    'test_secret.py'
                ],
                {
                    cwd: tempDir,
                    encoding: 'utf8',
                    timeout: 30000,
                    shell: false,
                    env: {
                        ...process.env,
                        PYTHONDONTWRITEBYTECODE: '1',
                        PYTHONPATH: pyPath,
                        [PYTEST_EVENTS_CHANNEL_ENV]: eventsFile,
                        [PYTEST_CHANNEL_NONCE_ENV]: nonce,
                        GHERKIN_SECRET_ENV_SENTINEL: envSentinel
                    }
                }
            );

            assert.strictEqual(run.status, 1, `Expected failing test exit code 1, got ${run.status}: ${run.stderr}`);
            const rawNdjson = fs.readFileSync(eventsFile, 'utf8');
            assert.ok(rawNdjson.trim().length > 0, 'Reporter must emit NDJSON events');

            // Raw NDJSON channel must NEVER contain fixture repr, --showlocals secret, bearer secret, or env dump
            for (const leaked of [fixtureSentinel, localsSentinel, bearerSentinel, envSentinel]) {
                assert.ok(
                    !rawNdjson.includes(leaked),
                    `Raw NDJSON reporter channel must never leak "${leaked}"`
                );
            }

            // Feed real NDJSON into PytestBddEventNormalizer + ExecutionResultStore with column metadata
            const normalizer = new PytestBddEventNormalizer({
                runId: 'real-sec-run',
                expectedChannelNonce: nonce,
                resolveNodeId: nodeid => ({
                    scenarioId: `sc::${nodeid}`,
                    featureId: 'feat-secret',
                    featureName: 'Secret handling',
                    featureUri: vscode.Uri.file(path.join(tempDir, 'secret.feature')).toString(),
                    scenarioName: 'Login fails safely',
                    line: 10,
                    isOutlineExample: true,
                    exampleGroup: 'Examples',
                    exampleGroupIndex: 0,
                    exampleGroupLine: 8,
                    exampleRowIndex: 0,
                    exampleColumns: ['username', 'password'],
                    exampleValues: ['alice', examplePassSentinel],
                    exampleRowValues: `username=alice | password=${examplePassSentinel}`,
                    runtimeNodeId: nodeid
                })
            });

            const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
            try {
                store.applyEvent({
                    type: 'run_started',
                    runId: 'real-sec-run',
                    name: 'Real pytest-bdd security run',
                    framework: 'pytest-bdd',
                    mode: 'run',
                    workspaceId: vscode.Uri.file(tempDir).toString(),
                    capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
                    totalSelected: 1,
                    timestamp: Date.now()
                });
                for (const ev of normalizer.feedChunk(rawNdjson)) {
                    store.applyEvent(ev);
                }
                const finalized = normalizer.finalizeSession({ exitCode: run.status });
                for (const ev of finalized.events) {
                    store.applyEvent(ev);
                }

                assert.strictEqual(finalized.summary.channelNonceValid, true, 'Real plugin nonce handshake must succeed');
                assert.strictEqual(finalized.summary.malformedEventCount, 0);

                const storedRun = store.getRun('real-sec-run')!;
                const snapshot = buildInspectorSnapshot(store, undefined, true);
                const jsonOut = formatExecutionReportJson(storedRun);
                const csvOut = formatExecutionReportCsv(storedRun);
                const mdOut = formatExecutionSummaryMarkdown(storedRun);

                for (const leaked of [
                    fixtureSentinel,
                    localsSentinel,
                    bearerSentinel,
                    envSentinel,
                    examplePassSentinel
                ]) {
                    assert.ok(!jsonOut.includes(leaked), `JSON report must not leak "${leaked}"`);
                    assert.ok(!csvOut.includes(leaked), `CSV report must not leak "${leaked}"`);
                    assert.ok(!mdOut.includes(leaked), `Markdown report must not leak "${leaked}"`);
                    const scSnap = snapshot.selectedRun!.scenarios[0];
                    assert.ok(!JSON.stringify(scSnap.exampleValues).includes(leaked));
                    assert.ok(!(scSnap.error?.message || '').includes(leaked));
                }
            } finally {
                store.dispose();
            }

            // Regression check on the real committed pytest_bdd_project fixture (collector + reporter)
            const fixtureDir = path.resolve(__dirname, '../../../src/test/fixtures/python-bdd/pytest_bdd_project');
            assert.ok(fs.existsSync(fixtureDir), 'Committed pytest_bdd_project fixture must exist');

            const collectReport = path.join(tempDir, 'collect.json');
            const collectNonce = crypto.randomBytes(12).toString('hex');
            const collectRun = cp.spawnSync(
                pythonExe,
                [
                    ...prefixArgs,
                    '-m',
                    'pytest',
                    '--collect-only',
                    '-q',
                    '-p',
                    'vscode_pytest_bdd_collector'
                ],
                {
                    cwd: fixtureDir,
                    encoding: 'utf8',
                    timeout: 30000,
                    shell: false,
                    env: {
                        ...process.env,
                        PYTHONDONTWRITEBYTECODE: '1',
                        PYTHONPATH: pyPath,
                        [PYTEST_COLLECTION_REPORT_ENV]: collectReport,
                        [PYTEST_CHANNEL_NONCE_ENV]: collectNonce
                    }
                }
            );
            assert.strictEqual(collectRun.status, 0, `Collector failed on committed fixture: ${collectRun.stderr}`);
            const collected = JSON.parse(fs.readFileSync(collectReport, 'utf8'));
            assert.strictEqual(collected.channelNonce, collectNonce);
            assert.ok(Array.isArray(collected.bddItems) && collected.bddItems.length > 0);
            assert.ok(collected.ordinaryPytestItemCount >= 1, 'Ordinary pytest sentinel must stay separated from BDD items');
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
});
