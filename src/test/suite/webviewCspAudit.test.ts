import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { SymbolCache } from '../../cache';
import { createDefaultCapabilities } from '../../executionInspector/models';
import { ExecutionResultStore } from '../../executionInspector/store';
import { ExecutionInspectorController } from '../../executionInspector/webview/controller';
import { buildInspectorCsp, getExecutionInspectorHtml } from '../../executionInspector/webview/htmlTemplate';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import {
    getDashboardErrorHtml,
    getDashboardHtml,
    getLoadingHtml,
    ProjectHealthMetrics
} from '../../statistics';
import {
    assertValidWebviewNonce,
    buildWebviewCsp,
    generateWebviewNonce,
    isAllowedLocalWebviewAssetUri,
    sanitizeCspSource
} from '../../webview/security';

function extractCspContent(html: string): string {
    const match = html.match(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"\s*>/i);
    assert.ok(match, 'Webview HTML must declare a Content-Security-Policy meta tag');
    return match[1];
}

function extractScriptTags(html: string): Array<{ attrs: string; nonce?: string; src?: string }> {
    const tags: Array<{ attrs: string; nonce?: string; src?: string }> = [];
    const re = /<script\b([^>]*)>/gi;
    let m: RegExpExecArray | null;
    while ((m = re.exec(html)) !== null) {
        const attrs = m[1] || '';
        const nonce = attrs.match(/\bnonce="([^"]*)"/i)?.[1];
        const src = attrs.match(/\bsrc="([^"]*)"/i)?.[1];
        tags.push({ attrs, nonce, src });
    }
    return tags;
}

function makeMetrics(overrides?: Partial<ProjectHealthMetrics>): ProjectHealthMetrics {
    return {
        totalFiles: 1,
        totalFeatures: 1,
        totalScenarios: 1,
        totalBackgrounds: 0,
        totalSteps: 2,
        totalTags: 1,
        averageScenarioLength: 2,
        averageBackgroundLength: 0,
        largestFeatures: [{ uri: 'file:///ws/a.feature', name: 'Normal Feature', size: 2 }],
        largestScenarios: [{ uri: 'file:///ws/a.feature', line: 3, name: 'Normal Scenario', size: 2 }],
        undefinedSteps: [],
        tagFrequencies: [{ name: '@smoke', count: 1, files: ['file:///ws/a.feature'] }],
        stepAnalysis: { totalStepDefs: 1, unusedSteps: [], duplicatedSteps: [], ambiguousSteps: [] },
        parseErrors: [],
        scores: {
            complexity: 10,
            maintainability: 95,
            health: 92,
            maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
            complexityPenalties: { scenarioLength: 2, largestScenario: 2, backgroundLength: 0, largestFeature: 1 }
        },
        ...overrides
    };
}

suite('Webview Content Security Policy Audit Suite', () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
    });

    teardown(() => {
        sandbox.restore();
    });

    test('Normal success: all webview HTML surfaces enforce strict nonce CSP with zero eval or remote scripts', () => {
        // 1. Execution Inspector webview
        const store = new ExecutionResultStore();
        const now = Date.now();
        store.applyEvent({
            type: 'run_started',
            runId: 'csp-run-1',
            name: 'CSP Normal Run',
            mode: 'run',
            workspaceId: 'ws-csp',
            framework: 'Behave',
            totalSelected: 1,
            timestamp: now - 500,
            capabilities: createDefaultCapabilities({ debugging: true, sourceNavigation: true })
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'csp-run-1',
            scenarioId: 'sc-1',
            scenarioName: 'Valid login',
            featureId: 'file:///ws/login.feature',
            featureName: 'Login',
            featureUri: 'file:///ws/login.feature',
            line: 3,
            timestamp: now - 400
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'csp-run-1',
            scenarioId: 'sc-1',
            status: 'passed',
            durationMs: 120,
            timingSource: 'framework',
            endTime: now - 200
        });
        store.applyEvent({ type: 'run_finished', runId: 'csp-run-1', status: 'passed', timestamp: now });
        store.selectRun('csp-run-1');

        try {
            const inspectorNonce = generateWebviewNonce();
            const inspectorHtml = getExecutionInspectorHtml({
                nonce: inspectorNonce,
                cspSource: 'vscode-webview://inspector-origin',
                initialSnapshot: buildInspectorSnapshot(store, undefined, true)
            });
            const inspectorCsp = extractCspContent(inspectorHtml);
            assert.ok(inspectorCsp.includes("default-src 'none'"));
            assert.ok(inspectorCsp.includes("base-uri 'none'"));
            assert.ok(inspectorCsp.includes("form-action 'none'"));
            assert.ok(inspectorCsp.includes("object-src 'none'"));
            assert.ok(inspectorCsp.includes(`script-src 'nonce-${inspectorNonce}'`));
            assert.ok(!inspectorCsp.includes('unsafe-eval'));
            assert.ok(!/script-src[^;]*'unsafe-inline'/.test(inspectorCsp));
            assert.ok(!/script-src[^;]*https?:/i.test(inspectorCsp));

            const inspectorScripts = extractScriptTags(inspectorHtml);
            assert.strictEqual(inspectorScripts.length, 1);
            assert.strictEqual(inspectorScripts[0].nonce, inspectorNonce);
            assert.strictEqual(inspectorScripts[0].src, undefined);

            // 2. Project Health Dashboard webview
            const dashboardHtml = getDashboardHtml(makeMetrics(), [], '1.8.9', [], 0, {
                chartJsSrc: 'https://file+.vscode-resource.vscode-cdn.net/ext/assets/vendor/chart.umd.min.js',
                cspSource: 'https://*.vscode-cdn.net'
            });
            const dashCsp = extractCspContent(dashboardHtml);
            const dashNonce = dashCsp.match(/script-src 'nonce-([^']+)'/)?.[1];
            assert.ok(dashNonce && dashNonce.length >= 32, 'Dashboard must use a 128-bit cryptographic nonce');
            assert.ok(dashCsp.includes("default-src 'none'"));
            assert.ok(dashCsp.includes("base-uri 'none'"));
            assert.ok(dashCsp.includes("form-action 'none'"));
            assert.ok(dashCsp.includes("object-src 'none'"));
            assert.ok(!dashCsp.includes('unsafe-eval'));
            assert.ok(!/script-src[^;]*'unsafe-inline'/.test(dashCsp));

            const dashScripts = extractScriptTags(dashboardHtml);
            assert.ok(dashScripts.length >= 2, 'Dashboard should include vendored Chart.js and inline controller scripts');
            for (const tag of dashScripts) {
                assert.strictEqual(tag.nonce, dashNonce, 'Every dashboard <script> tag must carry the active CSP nonce');
            }
            assert.strictEqual(
                dashScripts.filter(t => t.src).map(t => t.src).length,
                1,
                'Exactly one local vendored Chart.js script should be loaded'
            );

            // 3. Scriptless Loading & Error shells lock down scripts completely and avoid unsafe-inline styles
            for (const [label, html] of [
                ['getLoadingHtml', getLoadingHtml()],
                ['getDashboardErrorHtml', getDashboardErrorHtml(new Error('boom'))]
            ] as const) {
                const csp = extractCspContent(html);
                assert.ok(csp.includes("default-src 'none'"), `${label} must set default-src 'none'`);
                assert.ok(csp.includes("base-uri 'none'"), `${label} must set base-uri 'none'`);
                assert.ok(csp.includes("form-action 'none'"), `${label} must set form-action 'none'`);
                assert.ok(csp.includes("object-src 'none'"), `${label} must set object-src 'none'`);
                assert.ok(csp.includes("script-src 'none'"), `${label} must forbid all scripts`);
                assert.ok(!csp.includes('unsafe-inline'), `${label} must not allow unsafe-inline styles`);
                assert.ok(/style-src 'nonce-[0-9a-f]{32}'/.test(csp), `${label} must nonce-lock its stylesheet`);
                assert.strictEqual(extractScriptTags(html).length, 0, `${label} must contain zero <script> tags`);
            }
        } finally {
            store.dispose();
        }
    });

    test('Injected script text, remote CDN URIs, and hostile cspSource tokens are neutralized cleanly', () => {
        const xssPayload = '</script><script>alert("xss")</script><img src=x onerror=alert(1)>';
        const lineSepPayload = 'safe\u2028alert(1)\u2029end';

        // 1. Execution Inspector resists </script> breakout and hostile cspSource
        const store = new ExecutionResultStore();
        const now = Date.now();
        store.applyEvent({
            type: 'run_started',
            runId: 'xss-run',
            name: xssPayload,
            mode: 'run',
            workspaceId: 'ws-xss',
            framework: 'Behave',
            totalSelected: 1,
            timestamp: now - 500,
            capabilities: createDefaultCapabilities()
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'xss-run',
            scenarioId: 'sc-xss',
            scenarioName: `${xssPayload} ${lineSepPayload}`,
            featureId: 'file:///ws/xss.feature',
            featureName: xssPayload,
            featureUri: 'file:///ws/xss.feature',
            line: 2,
            timestamp: now - 400
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'xss-run',
            scenarioId: 'sc-xss',
            status: 'failed',
            durationMs: 10,
            timingSource: 'framework',
            error: { message: xssPayload, stackTrace: lineSepPayload },
            endTime: now - 200
        });
        store.applyEvent({ type: 'run_finished', runId: 'xss-run', status: 'failed', timestamp: now });
        store.selectRun('xss-run');

        try {
            const nonce = generateWebviewNonce();
            const hostileCspSource = "vscode-webview://safe 'unsafe-inline'; script-src 'unsafe-eval' https://evil.example";
            const html = getExecutionInspectorHtml({
                nonce,
                cspSource: hostileCspSource,
                initialSnapshot: buildInspectorSnapshot(store, undefined, true)
            });

            const csp = extractCspContent(html);
            assert.ok(!csp.includes('unsafe-eval'), 'Hostile cspSource must not inject unsafe-eval');
            assert.ok(!csp.includes('evil.example'), 'Hostile cspSource directives after semicolon must be stripped');
            assert.ok(csp.includes('img-src vscode-webview://safe;'));
            assert.ok(!csp.includes('img-src vscode-webview://safe data:'), 'Execution Inspector must not allow unused data: images');
            assert.strictEqual(extractScriptTags(html).length, 1, 'Injected </script><script> must not create an extra script tag');
            assert.ok(!html.includes('<script>alert("xss")</script>'));
            assert.ok(!html.includes('<img src=x onerror=alert(1)>'));
            assert.ok(!html.includes('\u2028') && !html.includes('\u2029'), 'Line separators must be escaped in inline JSON');
        } finally {
            store.dispose();
        }

        // 2. Dashboard rejects remote CDNs / dangerous script URLs and escapes injected version/scenario/error text
        const hostileMetrics = makeMetrics({
            largestFeatures: [{ uri: 'file:///ws/a.feature', name: xssPayload, size: 5 }],
            largestScenarios: [{ uri: 'file:///ws/a.feature', line: 3, name: xssPayload, size: 5 }],
            tagFrequencies: [{ name: `@tag${xssPayload}`, count: 2, files: ['file:///ws/a.feature'] }]
        });
        for (const badSrc of [
            'https://cdn.jsdelivr.net/npm/chart.js',
            'http://localhost:8080/chart.js',
            'javascript:alert(1)',
            'data:text/javascript,alert(1)',
            'file:///etc/passwd',
            'vscode-resource://ok" onload="alert(1)'
        ]) {
            assert.strictEqual(isAllowedLocalWebviewAssetUri(badSrc, 'https://*.vscode-cdn.net'), false, `Must reject ${badSrc}`);
        }

        const dashHtml = getDashboardHtml(hostileMetrics, [], `1.8.9${xssPayload}`, [], 0, {
            chartJsSrc: 'https://cdn.jsdelivr.net/npm/chart.js@4/dist/chart.umd.min.js',
            cspSource: "https://*.vscode-cdn.net; script-src 'unsafe-inline'"
        });
        const dashCsp = extractCspContent(dashHtml);
        assert.ok(!/script-src[^;]*'unsafe-inline'/.test(dashCsp));
        assert.strictEqual(
            extractScriptTags(dashHtml).filter(t => t.src).length,
            0,
            'Remote CDN chartJsSrc must never be emitted as a <script src> tag'
        );
        assert.ok(!dashHtml.includes('<script>alert("xss")</script>'));
        assert.ok(!dashHtml.includes('<img src=x onerror=alert(1)>'));

        const errHtml = getDashboardErrorHtml(new Error(xssPayload));
        assert.strictEqual(extractScriptTags(errHtml).length, 0);
        assert.ok(errHtml.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));

        // sanitizeCspSource strips unsafe keywords, directive injections after ';', and control characters
        assert.strictEqual(
            sanitizeCspSource("  vscode-webview://ok 'unsafe-eval' * https://*.vscode-cdn.net ; script-src https://evil.example "),
            'vscode-webview://ok https://*.vscode-cdn.net'
        );
    });

    test('Missing or malformed nonces fail fast and controller failure path leaves clean state', () => {
        const badNonces: unknown[] = [
            undefined,
            null,
            '',
            '   ',
            'short',
            "validnonce' 'unsafe-inline'",
            'validnonce; script-src *',
            'validnonce"><script>',
            'nonce with spaces'
        ];

        for (const bad of badNonces) {
            assert.throws(() => assertValidWebviewNonce(bad), /Invalid or missing webview CSP nonce/);
            assert.throws(
                () => buildWebviewCsp({ nonce: bad as string, allowScripts: true }),
                /Invalid or missing webview CSP nonce/
            );
            assert.throws(
                () => buildInspectorCsp(bad as string, 'vscode-webview://origin'),
                /Invalid or missing webview CSP nonce/
            );
            assert.throws(
                () => getLoadingHtml({ nonce: bad as string }),
                /Invalid or missing webview CSP nonce/
            );
            assert.throws(
                () => getDashboardErrorHtml(new Error('x'), { nonce: bad as string }),
                /Invalid or missing webview CSP nonce/
            );
            assert.throws(
                () => getDashboardHtml(makeMetrics(), [], '1.8.9', [], 0, { nonce: bad as string }),
                /Invalid or missing webview CSP nonce/
            );
        }

        // Failure path: if setting webview.html throws during open(), controller disposes panel with zero leaks
        const store = new ExecutionResultStore();
        const runner = {
            rerunRun: sandbox.stub().resolves({ executed: true }),
            rerunTargets: sandbox.stub().resolves({ executed: true, resolvedCount: 0, skippedCount: 0 }),
            rerunTarget: sandbox.stub().resolves({ executed: true }),
            debugTarget: sandbox.stub().resolves({ executed: true })
        };
        const controller = new ExecutionInspectorController(store, new SymbolCache(), runner);

        let disposedBrokenPanel = false;
        const brokenPanel = {
            visible: true,
            viewColumn: vscode.ViewColumn.One,
            reveal: () => undefined,
            dispose: () => { disposedBrokenPanel = true; },
            onDidDispose: new vscode.EventEmitter<void>().event,
            onDidChangeViewState: new vscode.EventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>().event,
            webview: {
                cspSource: 'vscode-webview://origin',
                set html(_value: string) {
                    throw new Error('Simulated CSP HTML assignment failure');
                },
                postMessage: async () => true,
                onDidReceiveMessage: new vscode.EventEmitter<any>().event
            }
        } as unknown as vscode.WebviewPanel;

        sandbox.stub(vscode.window, 'createWebviewPanel').returns(brokenPanel);
        try {
            assert.throws(() => controller.open(), /Simulated CSP HTML assignment failure/);
            assert.strictEqual(disposedBrokenPanel, true, 'Broken panel must be disposed on HTML failure');
            assert.strictEqual(controller.isOpen(), false, 'Controller must not remain open after failed init');
            assert.strictEqual(controller.getLifecycleResourceCounts().panelDisposables, 0);
        } finally {
            controller.dispose();
            store.dispose();
        }
    });

    test('Reload and reopen rotate nonces cleanly while preserving strict CSP', () => {
        // 1. Dashboard & Loading reloads rotate nonces
        const load1 = extractCspContent(getLoadingHtml());
        const load2 = extractCspContent(getLoadingHtml());
        assert.notStrictEqual(load1, load2, 'Reloading loading shell must rotate style nonce');

        const dash1 = getDashboardHtml(makeMetrics(), [], '1.8.9');
        const dash2 = getDashboardHtml(makeMetrics(), [], '1.8.9');
        const dashNonce1 = extractCspContent(dash1).match(/script-src 'nonce-([^']+)'/)?.[1];
        const dashNonce2 = extractCspContent(dash2).match(/script-src 'nonce-([^']+)'/)?.[1];
        assert.ok(dashNonce1 && dashNonce2);
        assert.notStrictEqual(dashNonce1, dashNonce2, 'Reloading dashboard must rotate CSP nonce');

        // 2. Execution Inspector close/reopen rotates nonce cleanly
        const store = new ExecutionResultStore();
        const runner = {
            rerunRun: sandbox.stub().resolves({ executed: true }),
            rerunTargets: sandbox.stub().resolves({ executed: true, resolvedCount: 0, skippedCount: 0 }),
            rerunTarget: sandbox.stub().resolves({ executed: true }),
            debugTarget: sandbox.stub().resolves({ executed: true })
        };
        const controller = new ExecutionInspectorController(store, new SymbolCache(), runner);

        const createdPanels: Array<{ html: string; localResourceRoots: readonly vscode.Uri[] | undefined; dispose: () => void }> = [];
        sandbox.stub(vscode.window, 'createWebviewPanel').callsFake((_id, _title, _col, opts) => {
            const disposeEmitter = new vscode.EventEmitter<void>();
            const viewEmitter = new vscode.EventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>();
            const msgEmitter = new vscode.EventEmitter<any>();
            const record = {
                html: '',
                localResourceRoots: opts?.localResourceRoots,
                dispose: () => {
                    disposeEmitter.fire();
                    disposeEmitter.dispose();
                    viewEmitter.dispose();
                    msgEmitter.dispose();
                }
            };
            createdPanels.push(record);
            return {
                visible: true,
                viewColumn: vscode.ViewColumn.One,
                reveal: () => undefined,
                dispose: record.dispose,
                onDidDispose: disposeEmitter.event,
                onDidChangeViewState: viewEmitter.event,
                webview: {
                    cspSource: 'vscode-webview://inspector',
                    get html() { return record.html; },
                    set html(v: string) { record.html = v; },
                    postMessage: async () => true,
                    onDidReceiveMessage: msgEmitter.event
                }
            } as unknown as vscode.WebviewPanel;
        });

        try {
            controller.open();
            const firstPanel = createdPanels[0];
            assert.deepStrictEqual(firstPanel.localResourceRoots, [], 'Execution Inspector must keep localResourceRoots empty');
            const firstNonce = extractCspContent(firstPanel.html).match(/script-src 'nonce-([^']+)'/)?.[1];
            assert.ok(firstNonce && firstNonce.length >= 32);

            firstPanel.dispose();
            assert.strictEqual(controller.isOpen(), false);

            controller.open();
            const secondPanel = createdPanels[1];
            const secondNonce = extractCspContent(secondPanel.html).match(/script-src 'nonce-([^']+)'/)?.[1];
            assert.ok(secondNonce && secondNonce.length >= 32);
            assert.notStrictEqual(firstNonce, secondNonce, 'Reopening Execution Inspector must rotate CSP nonce');
        } finally {
            controller.dispose();
            store.dispose();
        }
    });

    test('Packaged vendored webview asset (chart.umd.min.js) exists locally, is required in VSIX verification, and avoids eval', () => {
        const repoRoot = path.resolve(__dirname, '../../..');
        const chartAssetPath = path.join(repoRoot, 'assets', 'vendor', 'chart.umd.min.js');
        assert.ok(fs.existsSync(chartAssetPath), 'Vendored chart.umd.min.js asset must exist on disk');

        const chartSource = fs.readFileSync(chartAssetPath, 'utf8');
        assert.ok(chartSource.length > 50_000, 'Vendored chart.umd.min.js should be non-empty');
        assert.ok(!/\beval\s*\(/.test(chartSource), 'Vendored chart.umd.min.js must not call eval()');
        assert.ok(!/\bnew\s+Function\s*\(/.test(chartSource), 'Vendored chart.umd.min.js must not call new Function()');

        const verifyVsixSource = fs.readFileSync(path.join(repoRoot, 'scripts', 'verify-vsix.js'), 'utf8');
        assert.ok(
            verifyVsixSource.includes('extension/assets/vendor/chart.umd.min.js'),
            'verify-vsix.js must require extension/assets/vendor/chart.umd.min.js in packaged VSIX'
        );

        const vscodeIgnore = fs.readFileSync(path.join(repoRoot, '.vscodeignore'), 'utf8');
        assert.ok(
            !/^\s*assets\/vendor\b/m.test(vscodeIgnore) && !/^\s*assets\/\*\*/m.test(vscodeIgnore),
            '.vscodeignore must not exclude vendored webview assets'
        );
    });
});
