import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    formatExecutionSummaryMarkdown,
    redactSensitiveFailureText
} from '../../executionInspector/models';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { ExecutionResultStore } from '../../executionInspector/store';
import { ExecutionInspectorController } from '../../executionInspector/webview/controller';
import {
    containsSensitiveExecutionArg,
    redactCommandLogText
} from '../../execution';
import { logger } from '../../logger';

suite('Execution Privacy Redaction & Markdown Export Hardening Test Suite', () => {
    test('Redacts multiline PEM private keys and HTTP auth/session headers in failure and command logs without false positives', () => {
        const pemBlock = [
            '-----BEGIN RSA PRIVATE KEY-----',
            'MIIEowIBAAKCAQEAsuperSecretKeyLineOne1234567890',
            'SecondLineOfSecretPrivateKeyMaterial9876543210==',
            '-----END RSA PRIVATE KEY-----'
        ].join('\n');

        const openSshPem = [
            '-----BEGIN OPENSSH PRIVATE KEY-----',
            'b3BlbnNzaC1rZXktdjEAAAAACmFlc2tleXNlY3JldA==',
            '-----END OPENSSH PRIVATE KEY-----'
        ].join('\n');

        const rawFailure = [
            'HTTPError: Request rejected',
            `Authorization: Bearer tok_live_bearer_secret_999 failed with 401`,
            `Proxy-Authorization: Basic dXNlcjpzdXBlcnNlY3JldA==`,
            `Authorization: opaqueRawTokenValue777`,
            `"Authorization": "Token jsonScopedSecret42"`,
            `X-API-Key: apiKeyHeaderSecret12345`,
            `X-Auth-Token: authHeaderSecret67890`,
            `X-Access-Token: accessHeaderSecret54321`,
            `Cookie: session_id=sess_secret_aaa; csrf=csrf_secret_bbb; theme=dark`,
            `Set-Cookie: sid=set_cookie_secret_ccc; Path=/; HttpOnly`,
            `Host: api.example.com`,
            pemBlock,
            openSshPem
        ].join('\n');

        const redactedFailure = redactSensitiveFailureText(rawFailure);
        assert.ok(!redactedFailure.includes('superSecretKeyLineOne'), 'PEM body must be redacted in failure text');
        assert.ok(!redactedFailure.includes('b3BlbnNzaC1rZXktdjE'), 'OpenSSH PEM body must be redacted in failure text');
        assert.ok(!redactedFailure.includes('tok_live_bearer_secret_999'), 'Authorization Bearer token must be redacted');
        assert.ok(!redactedFailure.includes('dXNlcjpzdXBlcnNlY3JldA=='), 'Proxy-Authorization Basic token must be redacted');
        assert.ok(!redactedFailure.includes('opaqueRawTokenValue777'), 'Opaque Authorization value must be redacted');
        assert.ok(!redactedFailure.includes('jsonScopedSecret42'), 'JSON Authorization token must be redacted');
        assert.ok(!redactedFailure.includes('apiKeyHeaderSecret12345'), 'X-API-Key header must be redacted');
        assert.ok(!redactedFailure.includes('authHeaderSecret67890'), 'X-Auth-Token header must be redacted');
        assert.ok(!redactedFailure.includes('accessHeaderSecret54321'), 'X-Access-Token header must be redacted');
        assert.ok(!redactedFailure.includes('sess_secret_aaa'), 'First Cookie pair must be redacted');
        assert.ok(!redactedFailure.includes('csrf_secret_bbb'), 'Subsequent Cookie pair must be redacted');
        assert.ok(!redactedFailure.includes('set_cookie_secret_ccc'), 'Set-Cookie value must be redacted');
        assert.ok(redactedFailure.includes('<redacted-private-key>'), 'PEM block should be replaced with private-key marker');
        assert.ok(redactedFailure.includes('Authorization: Bearer <redacted> failed with 401'), 'Trailing diagnostic text on Authorization line must be preserved');
        assert.ok(redactedFailure.includes('Host: api.example.com'), 'Non-sensitive subsequent header lines must remain intact');

        const redactedCmd = redactCommandLogText(rawFailure);
        assert.ok(!redactedCmd.includes('superSecretKeyLineOne'), 'PEM body must be redacted in command logs');
        assert.ok(!redactedCmd.includes('tok_live_bearer_secret_999'), 'Authorization header must be redacted in command logs');
        assert.ok(!redactedCmd.includes('apiKeyHeaderSecret12345'), 'X-API-Key header must be redacted in command logs');
        assert.ok(!redactedCmd.includes('sess_secret_aaa') && !redactedCmd.includes('csrf_secret_bbb'), 'Cookie header must be redacted in command logs');
        assert.ok(!redactedCmd.includes('set_cookie_secret_ccc'), 'Set-Cookie header must be redacted in command logs');
        assert.ok(redactedCmd.includes('<redacted-private-key>'));

        // containsSensitiveExecutionArg detects PEM keys, JWTs, and HTTP auth/cookie headers
        assert.strictEqual(containsSensitiveExecutionArg(['-D', `key=${pemBlock}`]), true);
        assert.strictEqual(containsSensitiveExecutionArg(['-D', 'header=Authorization: Bearer abc123456']), true);
        assert.strictEqual(containsSensitiveExecutionArg(['-D', 'X-API-Key=secret999']), true);
        assert.strictEqual(containsSensitiveExecutionArg(['-D', 'Cookie: sid=abc123; csrf=xyz']), true);
        assert.strictEqual(
            containsSensitiveExecutionArg(['-D', 'jwt=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.sig987654321']),
            true
        );

        // False-positive guard: regular Gherkin prose and normal Behave flags must remain untouched
        assert.strictEqual(containsSensitiveExecutionArg(['--tags=@smoke', '-D', 'env=staging', '--no-capture']), false);
        assert.strictEqual(
            redactSensitiveFailureText('Given a Cookie banner is visible on checkout'),
            'Given a Cookie banner is visible on checkout'
        );
        assert.strictEqual(
            redactCommandLogText('safe --tags=@smoke -D env=staging'),
            'safe --tags=@smoke -D env=staging'
        );
    });

    test('formatExecutionSummaryMarkdown redacts secrets and escapes Markdown/HTML across every dynamic field', () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        try {
            const pemInline = '-----BEGIN PRIVATE KEY-----\nMIIEvAIBADANsecretPemPayload\n-----END PRIVATE KEY-----';
            const rawError = 'AssertionError: failed with `backtick` and ``double`` <script>alert(1)</script> Cookie: sid=cookieSecret999 X-API-Key: keySecret888';

            store.applyEvent({
                type: 'run_started',
                runId: 'sec-md-1',
                name: 'Run <script>alert(1)</script> [phish](https://evil.test) Authorization: Bearer runNameSecret111',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/sec',
                workspaceName: 'C:\\Users\\alice\\repo *bold* <img src=x onerror=alert(1)>',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'scenario_started',
                runId: 'sec-md-1',
                scenarioId: 'sc-1',
                featureId: 'f1',
                featureName: 'Security',
                scenarioName: 'Scenario *italic* | pipe | <svg onload=alert(1)> Cookie: sid=scCookieSecret222',
                timestamp: 1010
            });
            store.applyEvent({
                type: 'step_finished',
                runId: 'sec-md-1',
                scenarioId: 'sc-1',
                stepId: 'st-1',
                keyword: 'When',
                text: `user sends \`raw\` header X-API-Key: stepSecret333 and ${pemInline}`,
                status: 'failed',
                durationMs: 420,
                implementationLocation: {
                    uri: 'file:///C:/Users/alice/steps/auth_steps.py',
                    line: 12,
                    displayPath: 'C:\\Users\\alice\\steps\\auth_steps.py <script>x</script>'
                },
                error: {
                    message: rawError,
                    exceptionType: 'AssertionError'
                }
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'sec-md-1',
                scenarioId: 'sc-1',
                status: 'failed',
                durationMs: 450,
                error: {
                    message: rawError,
                    exceptionType: 'AssertionError'
                },
                endTime: 1460
            });
            store.applyEvent({
                type: 'run_finished',
                runId: 'sec-md-1',
                status: 'failed',
                timestamp: 1500
            });

            const run = store.getRun('sec-md-1')!;
            const md = formatExecutionSummaryMarkdown(run);

            // Secrets & local usernames must never appear anywhere in the exported Markdown
            for (const leaked of [
                'runNameSecret111',
                'scCookieSecret222',
                'stepSecret333',
                'cookieSecret999',
                'keySecret888',
                'MIIEvAIBADANsecretPemPayload',
                'alice'
            ]) {
                assert.ok(!md.includes(leaked), `Exported Markdown must not contain sensitive value "${leaked}"`);
            }

            // Prose fields must escape HTML tags and Markdown link/formatting injection
            const headingLine = md.split('\n')[0];
            assert.ok(!headingLine.includes('<script>'), 'Run name in heading must escape HTML tags');
            assert.ok(headingLine.includes('&lt;script&gt;'), 'Run name must HTML-escape angle brackets');
            assert.ok(headingLine.includes('\\[phish\\]\\(https://evil.test\\)'), 'Run name must escape Markdown links');

            const statusLine = md.split('\n').find(l => l.startsWith('- **Status:**')) || '';
            assert.ok(!statusLine.includes('<img'), 'Workspace name must escape raw HTML');
            assert.ok(statusLine.includes('&lt;img'), 'Workspace name must HTML-escape angle brackets');
            assert.ok(statusLine.includes('\\*bold\\*'), 'Workspace name must escape emphasis asterisks');

            const failureLine = md.split('\n').find(l => l.startsWith('- **(1×)**')) || '';
            // Signature contains ``double``, so CommonMark inline code fence must be at least 3 backticks
            assert.ok(failureLine.includes('```'), 'Failure signature with double backticks must use a >=3 backtick fence');
            assert.ok(!failureLine.includes('<script>x</script>'), 'Source frame in failure line must escape HTML');
            assert.ok(failureLine.includes('&lt;script&gt;x&lt;/script&gt;'), 'Source frame must HTML-escape angle brackets');

            const slowestLine = md.split('\n').find(l => l.startsWith('- **420ms**')) || '';
            // Step text contains single backticks, so CommonMark inline code fence must be double backticks
            assert.ok(slowestLine.includes('``'), 'Step text with backticks must use a multi-backtick fence');
            assert.ok(!slowestLine.includes('<svg'), 'Scenario name in slowest steps must escape raw HTML');
            assert.ok(slowestLine.includes('&lt;svg'), 'Scenario name must HTML-escape angle brackets');
            assert.ok(slowestLine.includes('\\*italic\\*'), 'Scenario name must escape emphasis markers');
            assert.ok(slowestLine.includes('\\| pipe \\|'), 'Scenario name must escape table pipes');

            // Local raw ExecutionRun error must stay unmutated for in-IDE debugging
            assert.strictEqual(run.scenarios[0].error?.message, rawError);
        } finally {
            store.dispose();
        }
    });

    test('ExecutionInspectorController handles clipboard write failures cleanly for copyText and exportMarkdown', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const fakeSymbolCache = { async getStepDefinitions() { return []; } } as any;
        const fakeRunner = {
            rerunTarget: async () => ({ executed: true }),
            debugTarget: async () => ({ executed: true }),
            rerunFailed: async () => ({ executed: true }),
            cancelRun: async () => ({ executed: true })
        };

        const infoMessages: string[] = [];
        const errorMessages: string[] = [];
        const warnLogs: string[] = [];

        const originalShowInfo = vscode.window.showInformationMessage;
        const originalShowError = vscode.window.showErrorMessage;
        const originalWarn = logger.warn;

        const clipboardError = new Error('Clipboard daemon unavailable Authorization: Bearer clipSecret777');
        let shouldFailClipboard = true;
        let lastCopiedText: string | undefined;

        const controller = new ExecutionInspectorController(
            store,
            fakeSymbolCache,
            fakeRunner,
            0,
            undefined,
            undefined,
            async (text: string) => {
                if (shouldFailClipboard) {
                    throw clipboardError;
                }
                lastCopiedText = text;
            }
        );

        try {
            (vscode.window as any).showInformationMessage = async (msg: string) => {
                infoMessages.push(msg);
                return undefined;
            };
            (vscode.window as any).showErrorMessage = async (msg: string) => {
                errorMessages.push(msg);
                return undefined;
            };
            logger.warn = (msg: string) => {
                warnLogs.push(msg);
            };

            store.applyEvent({
                type: 'run_started',
                runId: 'clip-run-1',
                name: 'Clipboard Test Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/clip',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'scenario_started',
                runId: 'clip-run-1',
                scenarioId: 'sc-1',
                featureId: 'f1',
                featureName: 'Clipboard',
                scenarioName: 'Pass',
                timestamp: 1010
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'clip-run-1',
                scenarioId: 'sc-1',
                status: 'passed',
                durationMs: 20,
                endTime: 1030
            });
            store.applyEvent({
                type: 'run_finished',
                runId: 'clip-run-1',
                status: 'passed',
                timestamp: 1050
            });

            // 1. Failure path: copyText rejects -> no throw, actionable error toast, redacted warning log
            await controller.handleWebviewMessage({
                type: 'copyText',
                text: 'Traceback sample',
                label: 'Stack trace'
            });
            assert.strictEqual(infoMessages.length, 0, 'Must not show success toast when copyText fails');
            assert.strictEqual(errorMessages.length, 1);
            assert.ok(errorMessages[0].includes('Failed to copy stack trace to clipboard'));
            assert.strictEqual(warnLogs.length, 1);
            assert.ok(!warnLogs[0].includes('clipSecret777'), 'Clipboard error log must redact secrets');
            assert.ok(warnLogs[0].includes('Bearer <redacted>'));

            // 2. Failure path: exportMarkdown rejects -> no throw, actionable error toast, redacted warning log
            await controller.handleWebviewMessage({
                type: 'exportMarkdown',
                runId: 'clip-run-1'
            });
            assert.strictEqual(infoMessages.length, 0, 'Must not show success toast when exportMarkdown fails');
            assert.strictEqual(errorMessages.length, 2);
            assert.ok(errorMessages[1].includes('Failed to copy execution summary for Run #1 to clipboard'));
            assert.strictEqual(warnLogs.length, 2);
            assert.ok(!warnLogs[1].includes('clipSecret777'), 'Markdown export error log must redact secrets');

            // 3. Success path: clipboard write succeeds -> copies exact Markdown and notifies user
            shouldFailClipboard = false;
            await controller.handleWebviewMessage({
                type: 'exportMarkdown',
                runId: 'clip-run-1'
            });
            assert.strictEqual(infoMessages.length, 1);
            assert.ok(infoMessages[0].includes('copied as Markdown'));
            assert.strictEqual(lastCopiedText, controller.buildMarkdownExport('clip-run-1'));
        } finally {
            vscode.window.showInformationMessage = originalShowInfo;
            vscode.window.showErrorMessage = originalShowError;
            logger.warn = originalWarn;
            controller.dispose();
            store.dispose();
        }
    });

    test('SECURITY.md and docs/run_and_debug.md document redaction boundaries, inspector workspaceState, and stay within line limits', () => {
        const repoRoot = path.resolve(__dirname, '../../../');
        const securityMd = fs.readFileSync(path.join(repoRoot, 'SECURITY.md'), 'utf8');
        const runAndDebugMd = fs.readFileSync(path.join(repoRoot, 'docs/run_and_debug.md'), 'utf8');

        assert.ok(
            securityMd.includes('gherkinPowerTools.executionInspector.viewState.v1'),
            'SECURITY.md must inventory the Execution Inspector workspaceState key'
        );
        assert.ok(
            securityMd.includes('Execution Data Privacy & Redaction Boundaries'),
            'SECURITY.md must document execution redaction boundaries'
        );
        assert.ok(
            securityMd.includes('PEM private key') && securityMd.includes('Cookie') && securityMd.toLowerCase().includes('best-effort'),
            'SECURITY.md must list redacted secret classes and honest best-effort pattern limits'
        );
        assert.ok(
            !runAndDebugMd.includes('Known Limitations (v1.8.9)'),
            'docs/run_and_debug.md must not keep a stale v1.8.9 Known Limitations heading'
        );
        assert.ok(
            runAndDebugMd.includes('Known Limitations:'),
            'docs/run_and_debug.md must keep the version-agnostic Known Limitations section'
        );

        for (const [label, content] of [['SECURITY.md', securityMd], ['docs/run_and_debug.md', runAndDebugMd]] as const) {
            const lines = content.split(/\r?\n/);
            lines.forEach((line, idx) => {
                assert.ok(
                    line.length <= 400,
                    `${label}:${idx + 1} exceeds 400-character markdownlint limit (${line.length} chars)`
                );
            });
        }
    });
});
