import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    CurrentExecutionTreeProvider,
    ExecutionAnalysisTreeProvider,
    RecentExecutionsTreeProvider
} from '../../executionInspector/sidebarProvider';
import {
    ExecutionInspectorController,
    buildInspectorSnapshot,
    getExecutionInspectorHtml,
    validateInspectorMessage
} from '../../executionInspector/inspectorPanel';
import {
    createDefaultCapabilities,
    extractErrorHeadline,
    extractStackTraceLocations
} from '../../executionInspector/models';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';

suite('Execution Inspector Sidebar, Webview & Security Test Suite', () => {
    let store: ExecutionResultStore;

    setup(() => {
        store = new ExecutionResultStore({ maxCompletedRuns: 5 });
    });

    teardown(() => {
        store.dispose();
    });

    test('Activity Bar container, views, welcome view, and SVG icon are validly declared in manifest', () => {
        const pkgPath = path.resolve(__dirname, '../../../package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

        const containers = pkg.contributes?.viewsContainers?.activitybar || [];
        const execContainer = containers.find((c: any) => c.id === 'gherkinExecution');
        assert.ok(execContainer, 'Activity Bar container gherkinExecution must be declared');
        assert.strictEqual(execContainer.title, 'Gherkin Execution');
        assert.strictEqual(execContainer.icon, 'assets/execution-inspector.svg');

        const svgPath = path.resolve(__dirname, '../../../assets/execution-inspector.svg');
        assert.ok(fs.existsSync(svgPath), 'Activity Bar SVG icon must exist on disk');
        const svgContent = fs.readFileSync(svgPath, 'utf8');
        assert.ok(svgContent.includes('currentColor'), 'SVG icon must use currentColor for theme adaptation');

        const views = pkg.contributes?.views?.gherkinExecution || [];
        const viewIds = views.map((v: any) => v.id);
        assert.deepStrictEqual(viewIds, [
            'gherkinPowerTools.views.currentExecution',
            'gherkinPowerTools.views.executionAnalysis',
            'gherkinPowerTools.views.recentExecutions'
        ]);

        const welcome = (pkg.contributes?.viewsWelcome || []).find((w: any) => w.view === 'gherkinPowerTools.views.currentExecution');
        assert.ok(welcome, 'Current Execution view should provide an empty onboarding welcome view');
    });

    test('Sidebar providers render empty onboarding, live metrics, failure badge count, and recent runs', () => {
        const current = new CurrentExecutionTreeProvider(store);
        const analysis = new ExecutionAnalysisTreeProvider(store);
        const recent = new RecentExecutionsTreeProvider(store);

        try {
            // Empty state
            assert.strictEqual(current.getChildren().length, 0, 'Empty state delegates to viewsWelcome');
            assert.strictEqual(analysis.getChildren().length, 4);
            assert.strictEqual(analysis.getChildren()[2].label, 'Failures (0)');
            assert.strictEqual(recent.getChildren()[0].label, 'No recent executions');

            // Populate a run with 1 pass and 1 fail
            store.applyEvent({
                type: 'run_started',
                runId: 'run-1',
                name: 'Authentication regression',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///repo',
                workspaceName: 'repo',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 2,
                timestamp: Date.now() - 5000
            });
            store.applyEvent({
                type: 'scenario_started',
                runId: 'run-1',
                scenarioId: 'sc-pass',
                featureName: 'Auth',
                scenarioName: 'Valid login',
                timestamp: Date.now() - 4000
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'run-1',
                scenarioId: 'sc-pass',
                status: 'passed',
                durationMs: 250,
                endTime: Date.now() - 3750
            });
            store.applyEvent({
                type: 'scenario_started',
                runId: 'run-1',
                scenarioId: 'sc-fail',
                featureName: 'Auth',
                scenarioName: 'Expired token',
                timestamp: Date.now() - 3500
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'run-1',
                scenarioId: 'sc-fail',
                status: 'failed',
                durationMs: 410,
                endTime: Date.now() - 3090,
                error: { message: 'AssertionError: 401 != 200' }
            });
            store.applyEvent({ type: 'run_finished', runId: 'run-1', timestamp: Date.now() - 3000 });

            const currentItems = current.getChildren();
            assert.ok(currentItems.some(i => i.label === 'Authentication regression'));
            assert.ok(currentItems.some(i => i.label === 'Passed' && i.description === '1'));
            assert.ok(currentItems.some(i => i.label === 'Failed' && i.description === '1'));

            store.selectTab('failures');
            const analysisItems = analysis.getChildren();
            assert.strictEqual(analysisItems[2].label, 'Failures (1)');
            assert.strictEqual(analysisItems[2].description, 'Active');

            const recentItems = recent.getChildren();
            assert.strictEqual(recentItems.length, 1);
            assert.ok(String(recentItems[0].label).includes('Run #1'));
            assert.ok(String(recentItems[0].description).includes('Inspecting'));
        } finally {
            current.dispose();
            analysis.dispose();
            recent.dispose();
        }
    });

    test('Webview HTML enforces strict nonce CSP, zero inline handlers, and safe escaping of untrusted payloads', () => {
        store.applyEvent({
            type: 'run_started',
            runId: 'xss-run',
            name: '</script><img src=x onerror=alert(1)>',
            framework: 'Cucumber.js',
            mode: 'run',
            workspaceId: 'ws://xss',
            capabilities: createDefaultCapabilities({ scenarioStatus: true, stepStatus: true }),
            totalSelected: 1,
            timestamp: 1000
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'xss-run',
            scenarioId: 'xss-sc',
            featureName: '<script>evil()</script>',
            scenarioName: '<b>Injected</b>',
            timestamp: 1010
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'xss-run',
            scenarioId: 'xss-sc',
            status: 'failed',
            error: { message: 'Error: </script><svg onload=alert(2)>' },
            endTime: 1050
        });

        const snapshot = buildInspectorSnapshot(store);
        const html = getExecutionInspectorHtml({
            nonce: 'test-nonce-12345',
            cspSource: 'vscode-webview://unit-test',
            initialSnapshot: snapshot
        });

        assert.ok(html.includes("default-src 'none'"), 'CSP must deny by default');
        assert.ok(html.includes("script-src 'nonce-test-nonce-12345'"), 'CSP must require script nonce');
        assert.ok(html.includes("style-src 'unsafe-inline'"), 'CSP must allow inline styles for dynamic chart bars');
        assert.ok(!/\son(?:click|change|input)\s*=/i.test(html), 'Webview HTML must not contain inline event handlers');
        assert.ok(!html.includes('</script><img'), 'Untrusted </script> must be escaped inside inline JSON');
        assert.ok(!html.includes('</script><svg'), 'Untrusted error payload must be escaped inside inline JSON');

        // Verify generated inline webview <script> parses cleanly as valid JavaScript
        const scriptMatch = html.match(/<script nonce="test-nonce-12345">([\s\S]*?)<\/script>/);
        assert.ok(scriptMatch && scriptMatch[1], 'Webview HTML must contain a nonce-guarded inline script');
        assert.doesNotThrow(() => {
            // eslint-disable-next-line no-new-func
            new Function(scriptMatch[1]);
        }, 'Generated webview inline script must be syntactically valid JavaScript');
    });

    test('validateInspectorMessage accepts valid payloads and blocks malicious or malformed messages', () => {
        assert.deepStrictEqual(validateInspectorMessage({ type: 'ready' }), { type: 'ready' });
        assert.deepStrictEqual(validateInspectorMessage({ type: 'openExecutionSidebar' }), { type: 'openExecutionSidebar' });
        assert.deepStrictEqual(validateInspectorMessage({ type: 'selectCompareRun', compareRunId: 'r0' }), { type: 'selectCompareRun', compareRunId: 'r0' });
        assert.deepStrictEqual(validateInspectorMessage({ type: 'rerunFailed', runId: 'r1' }), { type: 'rerunFailed', runId: 'r1' });
        assert.deepStrictEqual(validateInspectorMessage({ type: 'rerunRun', runId: 'r1' }), { type: 'rerunRun', runId: 'r1' });
        assert.strictEqual(validateInspectorMessage({ type: 'rerunRun', runId: '   ' }), undefined);
        assert.deepStrictEqual(validateInspectorMessage({ type: 'exportMarkdown', runId: 'r1' }), { type: 'exportMarkdown', runId: 'r1' });
        assert.deepStrictEqual(validateInspectorMessage({ type: 'openStepImplementation', runId: 'r1', scenarioId: 's1', stepId: 'st1' }), {
            type: 'openStepImplementation',
            runId: 'r1',
            scenarioId: 's1',
            stepId: 'st1'
        });
        assert.deepStrictEqual(validateInspectorMessage({ type: 'selectTab', tab: 'timeline' }), {
            type: 'selectTab',
            tab: 'timeline',
            scenarioId: undefined
        });
        assert.ok(validateInspectorMessage({ type: 'openSource', uri: 'file:///c:/repo/a.feature', line: 12 }));

        // Invalid / untrusted inputs rejected
        assert.strictEqual(validateInspectorMessage(null), undefined);
        assert.strictEqual(validateInspectorMessage({ type: 'unknownCommand' }), undefined);
        assert.strictEqual(validateInspectorMessage({ type: 'selectTab', tab: 'admin' }), undefined);
        assert.strictEqual(validateInspectorMessage({ type: 'openSource', uri: 'javascript:alert(1)', line: 1 }), undefined);
        assert.strictEqual(validateInspectorMessage({ type: 'openSource', uri: 'https://evil.example/a.feature', line: 1 }), undefined);
        assert.strictEqual(validateInspectorMessage({ type: 'openSource', uri: 'file:///a.feature', line: -5 }), undefined);
        assert.strictEqual(validateInspectorMessage({ type: 'copyText', text: 'a'.repeat(250_000) }), undefined);
    });

    test('ExecutionInspectorController reuses runner, caches step implementation resolution, and cleans up on dispose', async () => {
        const rerunCalls: Array<{ uri: string; line?: number }> = [];
        const batchRerunCalls: Array<Array<{ uri: string; line?: number }>> = [];
        const rerunRunCalls: string[] = [];
        const debugCalls: Array<{ uri: string; line?: number }> = [];
        let symbolLookupCount = 0;

        const fakeSymbolCache = {
            async getStepDefinitions() {
                symbolLookupCount++;
                return [
                    {
                        uri: vscode.Uri.file('/repo/features/steps/login_steps.py'),
                        decoratorRange: new vscode.Range(9, 0, 9, 25)
                    }
                ];
            }
        } as any;

        const fakeRunner = {
            async rerunTarget(uri: vscode.Uri, line?: number) {
                rerunCalls.push({ uri: uri.toString(), line });
                return { executed: true };
            },
            async rerunTargets(targets: Array<{ uri: vscode.Uri; line?: number }>) {
                batchRerunCalls.push(targets.map(t => ({ uri: t.uri.toString(), line: t.line })));
                return { executed: true, resolvedCount: targets.length, skippedCount: 0 };
            },
            async rerunRun(runId: string) {
                rerunRunCalls.push(runId);
                return { executed: true };
            },
            async debugTarget(uri: vscode.Uri, line?: number) {
                debugCalls.push({ uri: uri.toString(), line });
                return { executed: true };
            }
        };

        store.applyEvent({
            type: 'run_started',
            runId: 'ctrl-run',
            name: 'Login Feature',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///repo',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 1,
            timestamp: 1000
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'ctrl-run',
            scenarioId: 'sc-login',
            featureName: 'Login',
            featureUri: vscode.Uri.file('/repo/features/login.feature').toString(),
            scenarioName: 'Invalid credentials',
            line: 12,
            timestamp: 1010
        });
        store.applyEvent({
            type: 'step_finished',
            runId: 'ctrl-run',
            scenarioId: 'sc-login',
            stepId: 'st-1',
            keyword: 'When',
            text: 'I submit invalid credentials',
            status: 'failed',
            durationMs: 85
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'ctrl-run',
            scenarioId: 'sc-login',
            status: 'failed',
            durationMs: 90,
            endTime: 1100
        });
        store.applyEvent({ type: 'run_finished', runId: 'ctrl-run', timestamp: 1150 });

        const controller = new ExecutionInspectorController(store, fakeSymbolCache, fakeRunner, 10);
        try {
            // Open, close, and reopen without losing retained state
            controller.open({ runId: 'ctrl-run', tab: 'timeline' });
            assert.strictEqual(controller.isOpen(), true);
            assert.strictEqual(store.getSelection().tab, 'timeline');

            // Lazy step implementation resolution caches on the step
            await controller.handleWebviewMessage({
                type: 'resolveStepImpl',
                runId: 'ctrl-run',
                scenarioId: 'sc-login',
                stepId: 'st-1'
            });
            await controller.handleWebviewMessage({
                type: 'resolveStepImpl',
                runId: 'ctrl-run',
                scenarioId: 'sc-login',
                stepId: 'st-1'
            });
            assert.strictEqual(symbolLookupCount, 1, 'Resolved step implementation must be cached to avoid repeated matching');
            assert.strictEqual(store.getRun('ctrl-run')!.scenarios[0].steps[0].implementationLocation?.line, 10);

            // Rerun, batch rerunFailed, rerunRun, and debug messages delegate to single runner
            await controller.handleWebviewMessage({ type: 'rerunScenario', runId: 'ctrl-run', scenarioId: 'sc-login' });
            await controller.handleWebviewMessage({ type: 'rerunFailed', runId: 'ctrl-run' });
            await controller.handleWebviewMessage({ type: 'rerunRun', runId: 'ctrl-run' });
            await controller.handleWebviewMessage({ type: 'debugScenario', runId: 'ctrl-run', scenarioId: 'sc-login' });

            if (vscode.workspace.isTrusted) {
                assert.strictEqual(rerunCalls.length, 1);
                assert.strictEqual(rerunCalls[0].line, 12);
                assert.strictEqual(batchRerunCalls.length, 1);
                assert.strictEqual(batchRerunCalls[0].length, 1);
                assert.strictEqual(batchRerunCalls[0][0].line, 12);
                assert.deepStrictEqual(rerunRunCalls, ['ctrl-run']);
                assert.strictEqual(debugCalls.length, 1);
                assert.strictEqual(debugCalls[0].line, 12);
            }
        } finally {
            controller.dispose();
            assert.strictEqual(controller.isOpen(), false);
        }

        // State remains retained in store after closing/disposing panel
        assert.ok(store.getRun('ctrl-run'));
    });

    test('ParserError messages strip runner preamble, extract file:line location, and form clean failure clusters', () => {
        const parseErrMsg = [
            'USING RUNNER: behave.runner:Runner',
            'ParserError: Failed to parse "c:\\Users\\user\\repo\\features\\12_on_type_table_formatting.feature":',
            'Parser failure in state-steps at line 53: "```"'
        ].join('\n');

        const headline = extractErrorHeadline({ message: parseErrMsg });
        assert.ok(!headline.includes('USING RUNNER'), 'Error headline must skip runner preamble');
        assert.ok(headline.includes('12_on_type_table_formatting.feature:53'), `Expected concise file:line in headline, got: ${headline}`);

        const locs = extractStackTraceLocations(parseErrMsg);
        assert.strictEqual(locs.length, 1);
        assert.strictEqual(locs[0].line, 53);
        assert.ok(locs[0].filePath.endsWith('12_on_type_table_formatting.feature'));

        const relLocs = extractStackTraceLocations('ParserError: Malformed table row at features/broken.feature:17');
        assert.strictEqual(relLocs.length, 1);
        assert.strictEqual(relLocs[0].line, 17);

        store.applyEvent({
            type: 'run_started',
            runId: 'parse-run',
            name: 'Parse Suite',
            framework: 'Behave',
            mode: 'run',
            workspaceId: vscode.Uri.file('/repo').toString(),
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 2,
            timestamp: 1000
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'parse-run',
            scenarioId: 'sc-parse-1',
            featureName: '12 - On-Type Table Auto-Alignment',
            scenarioName: '1 - Data Table live alignment',
            timestamp: 1010
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'parse-run',
            scenarioId: 'sc-parse-1',
            status: 'errored',
            error: { message: parseErrMsg, isHookOrProcessError: true },
            endTime: 1050
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'parse-run',
            scenarioId: 'sc-assert-1',
            featureName: '01 - Checkout',
            scenarioName: 'Failing scenario',
            timestamp: 1055
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'parse-run',
            scenarioId: 'sc-assert-1',
            status: 'failed',
            error: {
                message: 'ASSERT FAILED: Checkout mismatch for user alice: expected 999.99, got 15.0',
                exceptionType: 'AssertionError'
            },
            endTime: 1060
        });
        store.applyEvent({ type: 'run_finished', runId: 'parse-run', timestamp: 1100 });

        const snap = buildInspectorSnapshot(store);
        const run = snap.selectedRun!;
        const scParse = run.scenarios.find(s => s.id === 'sc-parse-1')!;
        assert.ok(!scParse.error?.message.includes('USING RUNNER'), 'Snapshot error message must strip USING RUNNER preamble');
        assert.strictEqual(scParse.error?.exceptionType, 'ParserError');
        assert.strictEqual(scParse.error?.location?.line, 53);
        assert.strictEqual(scParse.error?.location?.displayPath, '12_on_type_table_formatting.feature');

        const assertCluster = run.failureClusters.find(c => c.scenarioIds.includes('sc-assert-1'));
        assert.ok(assertCluster, 'Assertion failure cluster should exist');
        assert.ok(!assertCluster!.signature.startsWith('AssertionError: ASSERT FAILED:'), 'Should not double-prefix AssertionError before ASSERT FAILED');
    });

    test('Opening the Gherkin Execution sidebar defaults to Overview and resets tab on new executions', () => {
        const visibilityEmitter = new vscode.EventEmitter<boolean>();
        let visible = false;
        const fakeSidebarVisibility = {
            isVisible: () => visible,
            onDidChangeVisibility: visibilityEmitter.event
        };
        const fakeSymbolCache = { async getStepDefinitions() { return []; } } as any;
        const fakeRunner = {
            async rerunTarget() { return { executed: true }; },
            async debugTarget() { return { executed: true }; }
        };

        const controller = new ExecutionInspectorController(store, fakeSymbolCache, fakeRunner, 10, fakeSidebarVisibility);
        try {
            // Start run 1 and navigate to Failures
            store.applyEvent({
                type: 'run_started',
                runId: 'run-1',
                name: 'Run 1',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///repo',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });
            store.applyEvent({ type: 'run_finished', runId: 'run-1', timestamp: 1100 });
            store.selectTab('failures');
            assert.strictEqual(store.getSelection().tab, 'failures');

            // New execution resets active tab back to Overview by default and updates Recent Executions selection
            const recentProvider = new RecentExecutionsTreeProvider(store);
            try {
                assert.strictEqual(recentProvider.getSelectedItem()?.id, 'recent-run:run-1');
                store.applyEvent({
                    type: 'run_started',
                    runId: 'run-2',
                    name: 'Run 2',
                    framework: 'Behave',
                    mode: 'run',
                    workspaceId: 'file:///repo',
                    capabilities: BEHAVE_CAPABILITIES,
                    totalSelected: 1,
                    timestamp: 2000
                });
                assert.strictEqual(store.getSelection().runId, 'run-2');
                assert.strictEqual(store.getSelection().tab, 'overview');
                assert.strictEqual(recentProvider.getSelectedItem()?.id, 'recent-run:run-2');
                assert.strictEqual(controller.isOpen(), false, 'Starting a run must not auto-open inspector by default');
            } finally {
                recentProvider.dispose();
            }

            // Clicking the Gherkin Execution Activity Bar icon opens Overview automatically
            visible = true;
            visibilityEmitter.fire(true);
            assert.strictEqual(controller.isOpen(), true);
            assert.strictEqual(store.getSelection().tab, 'overview');
        } finally {
            controller.dispose();
            visibilityEmitter.dispose();
        }
    });
});
