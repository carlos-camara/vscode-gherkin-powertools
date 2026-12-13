import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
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
    computeExecutionCounts,
    createDefaultCapabilities,
    extractErrorHeadline,
    extractStackTraceLocations,
    formatExecutionSummaryMarkdown,
    normalizeCanonicalComparisonUri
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
        assert.deepStrictEqual(validateInspectorMessage({ type: 'selectTab', tab: 'timeline', scenarioId: 's1', stepId: 'st1' }), {
            type: 'selectTab',
            tab: 'timeline',
            scenarioId: 's1',
            stepId: 'st1'
        });
        assert.deepStrictEqual(validateInspectorMessage({
            type: 'syncUiState',
            uiState: { mapFilter: 'failed', timelineSearch: 'checkout', invalidField: 'drop', timelineSort: 'evil' }
        }), {
            type: 'syncUiState',
            uiState: { mapFilter: 'failed', timelineSearch: 'checkout' }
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

    test('Sidebar highlights active views cleanly without using TreeView.reveal focus traps', () => {
        const sidebarSourcePath = path.resolve(__dirname, '../../../src/executionInspector/sidebarProvider.ts');
        const sidebarSource = fs.readFileSync(sidebarSourcePath, 'utf8');
        assert.ok(
            !/\.reveal\s*\(/.test(sidebarSource),
            'sidebarProvider.ts must never call TreeView.reveal() so Activity Bar switching is never trapped'
        );

        store.applyEvent({
            type: 'run_started',
            runId: 'highlight-run',
            name: '67 test cases',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///repo',
            workspaceName: 'repo',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 1,
            timestamp: 1000
        });
        store.applyEvent({ type: 'run_finished', runId: 'highlight-run', status: 'passed', timestamp: 1500 });
        store.selectTab('timeline');

        const analysis = new ExecutionAnalysisTreeProvider(store);
        const recent = new RecentExecutionsTreeProvider(store);
        try {
            const analysisItems = analysis.getChildren();
            const timelineItem = analysisItems.find(i => i.id === 'analysis:timeline');
            const overviewItem = analysisItems.find(i => i.id === 'analysis:overview');
            assert.ok(timelineItem, 'Timeline sidebar entry must exist');
            assert.strictEqual(timelineItem!.description, 'Active');
            assert.ok(timelineItem!.iconPath instanceof vscode.ThemeIcon);
            assert.strictEqual(
                ((timelineItem!.iconPath as vscode.ThemeIcon).color as unknown as { id?: string })?.id,
                'textLink.foreground'
            );
            assert.strictEqual(overviewItem?.description, undefined);

            const recentItems = recent.getChildren();
            assert.strictEqual(recentItems.length, 1);
            assert.ok(
                String(recentItems[0].description).startsWith('Inspecting'),
                `Expected leading "Inspecting" marker in Recent Executions description, got: ${recentItems[0].description}`
            );
        } finally {
            analysis.dispose();
            recent.dispose();
        }
    });

    test('Generated Execution Inspector webview includes latest Overview, Timeline, Failures, Output, and Outline controls', () => {
        store.applyEvent({
            type: 'run_started',
            runId: 'ux-run',
            name: 'UX Parity Suite',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///repo',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 1,
            timestamp: 1000
        });
        store.applyEvent({ type: 'run_finished', runId: 'ux-run', status: 'passed', timestamp: 1200 });

        const html = getExecutionInspectorHtml({
            nonce: 'ux-nonce-999',
            cspSource: 'vscode-webview://unit-test',
            initialSnapshot: buildInspectorSnapshot(store)
        });

        // Overview controls & hover/focus popovers
        assert.ok(html.includes('set-failed-summary-view'), 'Overview must support By Cause | Scenarios toggle');
        assert.ok(
            html.includes('formatErrorSnippetHtml') && html.includes('Feature Parse Error (Before Steps Executed)'),
            'Overview/Failures must visually distinguish parse/runner errors from assertions'
        );
        assert.ok(html.includes('rerun-run'), 'Overview must support full-run Rerun action');
        assert.ok(html.includes('Now Running'), 'Overview must render live Now Running strip');
        for (const popoverKey of ['results', 'wallclock', 'latency', 'bottleneck', 'errors', 'perf', 'features', 'timeline']) {
            assert.ok(html.includes(`data-hover-insight="${popoverKey}"`), `Missing insight popover for "${popoverKey}"`);
        }

        // Step Execution Timeline controls & capped Outline Examples
        assert.ok(html.includes('Step Execution Timeline'), 'Timeline card must use clear Step Execution Timeline title');
        assert.ok(html.includes('pickBestDefaultTimelineScenario'), 'Timeline must default smartly to slowest scenario with steps');
        assert.ok(html.includes('timeline-sort'), 'Timeline must expose scenario sort selector');
        assert.ok(html.includes('timeline-jump-slowest'), 'Timeline must expose one-click Slowest jump');
        assert.ok(html.includes('is-instant'), 'Timeline must visibly mark <1ms instant steps');
        assert.ok(html.includes('toggle-siblings-expand'), 'Outline Examples strip must cap rows with +N more / Show less toggle');
        assert.ok(html.includes('siblingsExpanded'), 'Outline Examples strip must track expand/collapse state');

        // Failures & Output Drawer controls
        assert.ok(html.includes('errLocDuplicatesGherkin'), 'Failures header must deduplicate error location button matching Gherkin line');
        assert.ok(html.includes('VS Code Output'), 'Output drawer must clearly label the VS Code Test Results shortcut');
        assert.ok(html.includes('No scenario-scoped output was captured'), 'Selected Scenario output scope must explain empty state clearly');

        // Verify generated script parses cleanly as valid JavaScript
        const scriptMatch = html.match(/<script nonce="ux-nonce-999">([\s\S]*?)<\/script>/);
        assert.ok(scriptMatch && scriptMatch[1], 'Generated HTML must contain nonce script');
        assert.doesNotThrow(() => {
            // eslint-disable-next-line no-new-func
            new Function(scriptMatch[1]);
        }, 'Generated inline script must remain syntactically valid JavaScript');
    });

    test('Dismissing the inspector panel does not forcibly reopen it on the same run, but resets on a new run', () => {
        const visibilityEmitter = new vscode.EventEmitter<boolean>();
        let visible = true;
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
            store.applyEvent({
                type: 'run_started',
                runId: 'dismiss-run-1',
                name: 'Run 1',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///repo',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });
            store.applyEvent({ type: 'run_finished', runId: 'dismiss-run-1', status: 'passed', timestamp: 1100 });

            // First sidebar open auto-opens inspector
            visibilityEmitter.fire(true);
            assert.strictEqual(controller.isOpen(), true);

            // Simulate user closing the tab explicitly via panel disposal
            (controller as any).panel?.dispose();
            assert.strictEqual(controller.isOpen(), false);

            // Toggling sidebar again for the same run respects dismissal
            visibilityEmitter.fire(false);
            visibilityEmitter.fire(true);
            assert.strictEqual(controller.isOpen(), false, 'Should not forcibly reopen inspector after user dismissed it for this run');

            // Starting a new run resets dismissal so clicking the sidebar opens Overview again
            store.applyEvent({
                type: 'run_started',
                runId: 'dismiss-run-2',
                name: 'Run 2',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///repo',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 2000
            });
            visibilityEmitter.fire(true);
            assert.strictEqual(controller.isOpen(), true, 'New run should allow sidebar activation to open Overview again');
        } finally {
            controller.dispose();
            visibilityEmitter.dispose();
        }
    });

    test('Sidebar and webview distinguish Not Executed, Unknown, and Late Diagnostics cleanly', () => {
        store.applyEvent({
            type: 'run_started',
            runId: 'diag-ui-run',
            name: 'Diagnostic UI Suite',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///repo',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 2,
            timestamp: 1000
        });
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'diag-ui-run',
            scenario: { id: 'sc-unk', featureId: 'f', featureName: 'F', scenarioId: 'sc-unk', scenarioName: 'In-flight', isOutlineExample: false }
        });
        store.applyEvent({
            type: 'scenario_enqueued',
            runId: 'diag-ui-run',
            scenario: { id: 'sc-unreached', featureId: 'f', featureName: 'F', scenarioId: 'sc-unreached', scenarioName: 'Unreached', isOutlineExample: false }
        });
        store.applyEvent({ type: 'scenario_started', runId: 'diag-ui-run', scenarioId: 'sc-unk', timestamp: 1010 });
        store.applyEvent({ type: 'run_finished', runId: 'diag-ui-run', timestamp: 1050 });
        // Trigger a late error diagnostic after terminal run
        store.applyEvent({
            type: 'run_errored',
            runId: 'diag-ui-run',
            error: { message: 'Late cleanup error', isHookOrProcessError: true },
            timestamp: 1080
        });

        const current = new CurrentExecutionTreeProvider(store);
        try {
            const items = current.getChildren();
            assert.ok(items.some(i => i.label === 'Not Executed' && i.description === '1'));
            assert.ok(items.some(i => i.label === 'Unknown' && i.description === '1'));
            assert.ok(items.some(i => i.label === 'Late Diagnostics' && i.description === '1'));
        } finally {
            current.dispose();
        }

        const snap = buildInspectorSnapshot(store);
        assert.strictEqual(snap.selectedRun?.counts.notExecuted, 1);
        assert.strictEqual(snap.selectedRun?.counts.unknown, 1);
        assert.strictEqual(snap.selectedRun?.lateDiagnostics?.length, 1);

        const html = getExecutionInspectorHtml({
            nonce: 'diag-nonce-42',
            cspSource: 'vscode-webview://unit-test',
            initialSnapshot: snap
        });
        assert.ok(html.includes('Not Executed'));
        assert.ok(html.includes('Late Diagnostics'));
        const scriptMatch = html.match(/<script nonce="diag-nonce-42">([\s\S]*?)<\/script>/);
        assert.ok(scriptMatch && scriptMatch[1]);
        assert.doesNotThrow(() => {
            // eslint-disable-next-line no-new-func
            new Function(scriptMatch[1]);
        });
    });

    test('Inspector actions gate unsupported outline row rerun, unsupported debug, deleted rerunRun without broadening, and warn on partial skips', async () => {
        const fakeSymbolCache = { getStepDefinitions: async () => [] } as any;
        const warnings: string[] = [];
        const origWarn = vscode.window.showWarningMessage;
        (vscode.window as any).showWarningMessage = async (msg: string) => { warnings.push(msg); };

        // 1. Framework lacking outlineExampleGranularity and debugging gates all unsupported actions cleanly
        store.applyEvent({
            type: 'run_started',
            runId: 'limited-fw-run',
            name: 'Limited Framework',
            framework: 'Cucumber.js',
            mode: 'run',
            workspaceId: 'file:///repo',
            capabilities: {
                ...BEHAVE_CAPABILITIES,
                debugging: false,
                outlineExampleGranularity: false
            },
            totalSelected: 1,
            timestamp: 1000
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'limited-fw-run',
            scenarioId: 'sc-row-1',
            featureId: 'f1',
            featureName: 'Matrix',
            featureUri: 'file:///repo/matrix.feature',
            scenarioName: 'Matrix Outline',
            exampleId: 'row-1',
            exampleLabel: 'x=1',
            isOutlineExample: true,
            line: 10,
            timestamp: 1010
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'limited-fw-run',
            scenarioId: 'sc-row-1',
            status: 'failed',
            endTime: 1050
        });
        store.applyEvent({ type: 'run_finished', runId: 'limited-fw-run', timestamp: 1060 });

        // 2. Deleted-source run + evicted-history run
        store.applyEvent({
            type: 'run_started',
            runId: 'deleted-run',
            name: 'Deleted Feature',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///repo',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 1,
            timestamp: 2000
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'deleted-run',
            scenarioId: 'sc-del',
            featureId: 'f-del',
            featureName: 'Gone',
            featureUri: 'file:///repo/gone.feature',
            scenarioName: 'Gone Scenario',
            isOutlineExample: false,
            line: 4,
            timestamp: 2010
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'deleted-run',
            scenarioId: 'sc-del',
            status: 'failed',
            endTime: 2040
        });
        store.applyEvent({ type: 'run_finished', runId: 'deleted-run', timestamp: 2050 });

        store.applyEvent({
            type: 'run_started',
            runId: 'evicted-run',
            name: 'Evicted Origin Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///repo',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 2,
            timestamp: 3000
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'evicted-run',
            scenarioId: 'sc-e1',
            featureId: 'f-e',
            featureName: 'E',
            featureUri: 'file:///repo/e.feature',
            scenarioName: 'E1',
            isOutlineExample: false,
            line: 2,
            timestamp: 3010
        });
        store.applyEvent({ type: 'scenario_finished', runId: 'evicted-run', scenarioId: 'sc-e1', status: 'failed', endTime: 3020 });
        store.applyEvent({ type: 'run_finished', runId: 'evicted-run', timestamp: 3030 });

        let rerunTargetCalls = 0;
        let rerunTargetsCalls = 0;
        let debugTargetCalls = 0;
        const fakeRunner = {
            async rerunTarget() { rerunTargetCalls++; return { executed: true }; },
            async rerunTargets() {
                rerunTargetsCalls++;
                return { executed: true, resolvedCount: 1, skippedCount: 1 };
            },
            async rerunRun(runId: string) {
                if (runId === 'deleted-run') {
                    return { executed: false, reason: 'Source feature file no longer exists on disk (gone.feature).' };
                }
                return { executed: false, reason: 'Original run targets are no longer retained.' };
            },
            async debugTarget() { debugTargetCalls++; return { executed: true }; }
        };

        const controller = new ExecutionInspectorController(store, fakeSymbolCache, fakeRunner, 10);
        try {
            if (vscode.workspace.isTrusted) {
                // Unsupported outline row rerun & failed rerun & debug -> gated, 0 runner calls
                await controller.handleWebviewMessage({ type: 'rerunScenario', runId: 'limited-fw-run', scenarioId: 'sc-row-1' });
                await controller.handleWebviewMessage({ type: 'rerunFailed', runId: 'limited-fw-run' });
                await controller.handleWebviewMessage({ type: 'debugScenario', runId: 'limited-fw-run', scenarioId: 'sc-row-1' });
                assert.strictEqual(rerunTargetCalls, 0);
                assert.strictEqual(rerunTargetsCalls, 0);
                assert.strictEqual(debugTargetCalls, 0);
                assert.ok(warnings.some(w => w.includes('Outline example')));

                // Deleted-source rerunRun surfaces reason directly and does NOT fall through to rerunTargets
                warnings.length = 0;
                await controller.handleWebviewMessage({ type: 'rerunRun', runId: 'deleted-run' });
                assert.strictEqual(rerunTargetsCalls, 0, 'Deleted-source rerunRun must NOT fall back to rerunTargets');
                assert.ok(warnings.some(w => w.includes('no longer exists')));

                // Evicted-origin rerunRun falls back to rerunTargets and warns about skipped stale targets
                warnings.length = 0;
                await controller.handleWebviewMessage({ type: 'rerunRun', runId: 'evicted-run' });
                assert.strictEqual(rerunTargetsCalls, 1);
                assert.ok(warnings.some(w => w.includes('skipped 1')));
            }
        } finally {
            (vscode.window as any).showWarningMessage = origWarn;
            controller.dispose();
        }
    });

    test('Inspector charts and snapshot expose explicit timing provenance and parallel overlap metadata', () => {
        store.applyEvent({
            type: 'run_started',
            runId: 'prov-ui-run',
            name: 'Provenance UI Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'ws://prov',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 2,
            timestamp: 1000
        });
        store.applyEvent({ type: 'scenario_started', runId: 'prov-ui-run', scenarioId: 'p-s1', featureId: 'f1', featureName: 'F1', scenarioName: 'S1', timestamp: 1000 });
        store.applyEvent({ type: 'step_finished', runId: 'prov-ui-run', scenarioId: 'p-s1', stepId: 'st1', text: 'step 1', status: 'passed', durationMs: 250, timingSource: 'framework' });
        store.applyEvent({ type: 'scenario_finished', runId: 'prov-ui-run', scenarioId: 'p-s1', status: 'passed', durationMs: 250, timingSource: 'framework', endTime: 1250 });
        store.applyEvent({ type: 'scenario_started', runId: 'prov-ui-run', scenarioId: 'p-s2', featureId: 'f1', featureName: 'F1', scenarioName: 'S2', timestamp: 1000 });
        store.applyEvent({ type: 'step_finished', runId: 'prov-ui-run', scenarioId: 'p-s2', stepId: 'st2', text: 'step 2', status: 'passed', durationMs: 250, timingSource: 'framework' });
        store.applyEvent({ type: 'scenario_finished', runId: 'prov-ui-run', scenarioId: 'p-s2', status: 'passed', durationMs: 250, timingSource: 'framework', endTime: 1250 });
        store.applyEvent({ type: 'run_finished', runId: 'prov-ui-run', timestamp: 1250 });

        const snap = buildInspectorSnapshot(store);
        const perf = snap.selectedRun!.performance;
        assert.strictEqual(perf.wallClockDurationMs, 250);
        assert.strictEqual(perf.accumulatedScenarioDurationMs, 500);
        assert.strictEqual(perf.hasParallelOverlap, true);
        assert.strictEqual(perf.wallClockTimingSource, 'observed');
        assert.strictEqual(perf.scenarioTimingSource, 'framework');
        assert.strictEqual(perf.stepTimingSource, 'framework');

        const html = getExecutionInspectorHtml({ nonce: 'testnonce123', cspSource: 'vscode-webview://test', initialSnapshot: snap });
        assert.ok(html.includes('timingProvenanceLabel'), 'Inspector HTML must include timing provenance formatter');
        assert.ok(html.includes('Framework-measured'), 'Inspector HTML must label framework-measured timing');
        assert.ok(html.includes('Timing provenance for this chart'), 'Performance & Bottlenecks chart must expose timing provenance');
        assert.ok(html.includes('Parallel · '), 'Wall-Clock tile must surface parallel accumulated distinction');
    });

    test('Counters and scope reconcile identically across store, sidebar, Overview, Timeline, Failures, and Markdown export', () => {
        const current = new CurrentExecutionTreeProvider(store);
        const analysis = new ExecutionAnalysisTreeProvider(store);
        const recent = new RecentExecutionsTreeProvider(store);

        try {
            // 1. Partial run with hook failure + unknown + skipped + unreported selected cases
            store.applyEvent({
                type: 'run_started',
                runId: 'reconcile-partial',
                name: 'Partial Reconcile Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/reconcile',
                capabilities: BEHAVE_CAPABILITIES,
                selection: { kind: 'partial' },
                totalSelected: 5,
                timestamp: 1000
            });
            store.applyEvent({ type: 'scenario_started', runId: 'reconcile-partial', scenarioId: 'r1', featureId: 'f1', featureName: 'Checkout', scenarioName: 'Ok', timestamp: 1010 });
            store.applyEvent({ type: 'scenario_finished', runId: 'reconcile-partial', scenarioId: 'r1', status: 'passed', durationMs: 100, endTime: 1110 });
            store.applyEvent({ type: 'scenario_started', runId: 'reconcile-partial', scenarioId: 'r2', featureId: 'f1', featureName: 'Checkout', scenarioName: 'Hook boom', timestamp: 1120 });
            store.applyEvent({ type: 'scenario_finished', runId: 'reconcile-partial', scenarioId: 'r2', status: 'errored', error: { message: 'RuntimeError: hook failed', isHookOrProcessError: true }, endTime: 1140 });
            store.applyEvent({ type: 'scenario_started', runId: 'reconcile-partial', scenarioId: 'r3', featureId: 'f1', featureName: 'Checkout', scenarioName: 'Unknown', timestamp: 1150 });
            store.applyEvent({ type: 'scenario_finished', runId: 'reconcile-partial', scenarioId: 'r3', status: 'unknown', endTime: 1160 });
            store.applyEvent({ type: 'run_finished', runId: 'reconcile-partial', timestamp: 1200 });

            const run = store.getRun('reconcile-partial')!;
            const storeCounts = computeExecutionCounts(run);
            const snap = buildInspectorSnapshot(store);
            assert.deepStrictEqual(snap.selectedRun!.counts, storeCounts, 'Inspector snapshot counts must equal store counts');
            assert.strictEqual(snap.selectedRun!.scenarios.length, storeCounts.discovered);

            const sidebarItems = current.getChildren();
            assert.ok(sidebarItems.some(i => i.label === 'Progress' && i.description === '5 / 5 (100%)'));
            assert.ok(sidebarItems.some(i => i.label === 'Executed' && i.description === '2 (3 discovered / 5 selected) · 50% pass'));
            assert.ok(sidebarItems.some(i => i.label === 'Passed' && i.description === '1'));
            assert.ok(sidebarItems.some(i => i.label === 'Failed' && i.description === '1'));
            assert.ok(sidebarItems.some(i => i.label === 'Not Executed' && i.description === '2'));
            assert.ok(sidebarItems.some(i => i.label === 'Unknown' && i.description === '1'));

            const analysisItems = analysis.getChildren();
            assert.strictEqual(analysisItems[2].label, `Failures (${storeCounts.failedTotal})`);

            const recentTip = String((recent.getChildren()[0].tooltip as vscode.MarkdownString).value);
            assert.ok(recentTip.includes('1 passed, 1 failed, 0 skipped, 2 not executed, 1 unknown'));
            assert.ok(recentTip.includes('2 executed · 3 discovered · 5 selected'));

            const md = formatExecutionSummaryMarkdown(run);
            assert.ok(md.includes('50.0%'));
            assert.ok(md.includes('2 executed · 3 discovered · 5 selected'));

            const html = getExecutionInspectorHtml({ nonce: 'reconcileNonce', cspSource: 'vscode-webview://test', initialSnapshot: snap });
            const scriptMatch = html.match(/<script nonce="reconcileNonce">([\s\S]*?)<\/script>/);
            assert.ok(scriptMatch && scriptMatch[1]);
            assert.doesNotThrow(() => {
                // eslint-disable-next-line no-new-func
                new Function(scriptMatch[1]);
            }, 'Generated webview script must remain syntactically valid JavaScript');
            assert.ok(html.includes('unreported of '), 'Execution Map must explicitly display unreported selected count');
            assert.ok(html.includes("'not_executed', 'unknown', 'cancelled'"), 'Timeline status filter must support full taxonomy');
            assert.ok(html.includes('No Test Cases Selected in Run #'), 'Failures view must handle zero-test runs accurately');

            // 2. Empty / No-tests run reconciles cleanly in sidebar & snapshot
            store.applyEvent({
                type: 'run_started',
                runId: 'reconcile-empty',
                name: 'Zero Tests Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/reconcile',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 0,
                timestamp: 2000
            });
            store.applyEvent({ type: 'run_finished', runId: 'reconcile-empty', timestamp: 2010 });

            const emptySnap = buildInspectorSnapshot(store);
            assert.strictEqual(emptySnap.selectedRun!.counts.total, 0);
            assert.strictEqual(emptySnap.selectedRun!.counts.executed, 0);
            assert.strictEqual(emptySnap.selectedRun!.counts.passRatePercent, undefined);
            const emptySidebar = current.getChildren();
            assert.ok(emptySidebar.some(i => i.label === 'Progress' && i.description === '0 / 0'));
            assert.ok(emptySidebar.some(i => i.label === 'Executed' && i.description === '0 / 0'));
        } finally {
            current.dispose();
            analysis.dispose();
            recent.dispose();
        }
    });

    test('Inspector UI exposes versioned failure fingerprints and labels groups as similar failures rather than proven root causes', () => {
        store.applyEvent({
            type: 'run_started',
            runId: 'fp-ui-run',
            name: 'Similar Failures UI Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws/fp-ui',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 2,
            timestamp: 1000
        });
        store.applyEvent({ type: 'scenario_started', runId: 'fp-ui-run', scenarioId: 'f-1', featureId: 'f', featureName: 'Orders', scenarioName: 'Order A', timestamp: 1010 });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'fp-ui-run',
            scenarioId: 'f-1',
            status: 'failed',
            error: { message: 'TimeoutError: Upstream timeout req_11223344', exceptionType: 'TimeoutError' },
            endTime: 1050
        });
        store.applyEvent({ type: 'scenario_started', runId: 'fp-ui-run', scenarioId: 'f-2', featureId: 'f', featureName: 'Orders', scenarioName: 'Order B', timestamp: 1060 });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'fp-ui-run',
            scenarioId: 'f-2',
            status: 'failed',
            error: { message: 'TimeoutError: Upstream timeout req_99887766', exceptionType: 'TimeoutError' },
            endTime: 1100
        });
        store.applyEvent({ type: 'run_finished', runId: 'fp-ui-run', timestamp: 1120 });

        const snap = buildInspectorSnapshot(store);
        assert.strictEqual(snap.selectedRun!.failureClusters.length, 1);
        const cluster = snap.selectedRun!.failureClusters[0];
        assert.strictEqual(cluster.fingerprintVersion, 'v1');
        assert.ok(/^fp:v1:[0-9a-f]{16}$/.test(cluster.fingerprint));
        assert.strictEqual(cluster.count, 2);

        const html = getExecutionInspectorHtml({ nonce: 'fpUiNonce', cspSource: 'vscode-webview://test', initialSnapshot: snap });
        const scriptMatch = html.match(/<script nonce="fpUiNonce">([\s\S]*?)<\/script>/);
        assert.ok(scriptMatch && scriptMatch[1]);
        assert.doesNotThrow(() => {
            // eslint-disable-next-line no-new-func
            new Function(scriptMatch[1]);
        }, 'Webview script must parse cleanly');

        assert.ok(html.includes('Similar failures'), 'UI must label clusters as similar failures');
        assert.ok(html.includes('similar failure groups'), 'UI must use similar-failure group terminology');
        assert.ok(html.includes('not proven root causes'), 'UI must clarify grouping is heuristic, not proven root causes');
        assert.ok(!html.includes('Shared root cause'), 'UI must not claim Shared root cause');
        assert.ok(!html.includes('distinct root causes'), 'UI must not claim distinct root causes');
    });

    test('Inspector Total Cost chart and snapshot disclose step implementation identity, percentiles, sample size, missing durations, and unresolved separation', () => {
        store.applyEvent({
            type: 'run_started',
            runId: 'impl-ui-run',
            name: 'Impl Cost UI Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws/impl-ui',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 1,
            timestamp: 1000
        });
        store.applyEvent({ type: 'scenario_started', runId: 'impl-ui-run', scenarioId: 'sc-1', featureId: 'f', featureName: 'Shop', scenarioName: 'Cart', timestamp: 1000 });
        store.applyEvent({
            type: 'step_finished',
            runId: 'impl-ui-run',
            scenarioId: 'sc-1',
            stepId: 's-1',
            keyword: 'Given',
            text: 'item "book" in cart',
            status: 'passed',
            durationMs: 120,
            implementationLocation: { uri: 'file:///ws/impl-ui/steps/cart.py', line: 8, displayPath: 'cart.py' },
            implementationPattern: 'item "{name}" in cart'
        });
        store.applyEvent({
            type: 'step_finished',
            runId: 'impl-ui-run',
            scenarioId: 'sc-1',
            stepId: 's-2',
            keyword: 'Given',
            text: 'item "pen" in cart',
            status: 'passed',
            durationMs: undefined,
            implementationLocation: { uri: 'file:///ws/impl-ui/steps/cart.py', line: 8, displayPath: 'cart.py' },
            implementationPattern: 'item "{name}" in cart'
        });
        store.applyEvent({
            type: 'step_finished',
            runId: 'impl-ui-run',
            scenarioId: 'sc-1',
            stepId: 's-3',
            keyword: 'Then',
            text: 'unmapped assertion',
            status: 'passed',
            durationMs: 60
        });
        store.applyEvent({ type: 'scenario_finished', runId: 'impl-ui-run', scenarioId: 'sc-1', status: 'passed', durationMs: 200, endTime: 1200 });
        store.applyEvent({ type: 'run_finished', runId: 'impl-ui-run', timestamp: 1220 });

        const snap = buildInspectorSnapshot(store);
        const costs = snap.selectedRun!.cumulativeStepCosts;
        assert.strictEqual(costs.length, 2);
        assert.strictEqual(costs[0].resolutionState, 'resolved');
        assert.strictEqual(costs[0].callCount, 2);
        assert.strictEqual(costs[0].measuredCount, 1);
        assert.strictEqual(costs[0].missingDurationCount, 1);
        assert.strictEqual(costs[0].medianDurationMs, 120);
        assert.strictEqual(costs[0].p95DurationMs, 120);
        assert.strictEqual(costs[0].maxDurationMs, 120);
        assert.strictEqual(costs[1].resolutionState, 'unresolved');

        const html = getExecutionInspectorHtml({ nonce: 'implUiNonce', cspSource: 'vscode-webview://test', initialSnapshot: snap });
        const scriptMatch = html.match(/<script nonce="implUiNonce">([\s\S]*?)<\/script>/);
        assert.ok(scriptMatch && scriptMatch[1]);
        assert.doesNotThrow(() => {
            // eslint-disable-next-line no-new-func
            new Function(scriptMatch[1]);
        }, 'Webview script must parse cleanly');

        assert.ok(html.includes("med ' + fmtPerfMs"), 'Total Cost chart must show median');
        assert.ok(html.includes("p95 ' + fmtPerfMs"), 'Total Cost chart must show P95');
        assert.ok(html.includes("max ' + fmtPerfMs"), 'Total Cost chart must show max');
        assert.ok(html.includes('missing'), 'Total Cost chart must disclose missing durations');
        assert.ok(html.includes('Unresolved'), 'Total Cost chart must badge unresolved steps separately');
        assert.ok(html.includes('Ambiguous'), 'Total Cost chart must badge ambiguous steps separately');
    });

    test('Selection and navigation resilience: close/reopen filter persistence, run switching, eviction fallback, filtered selection preservation, and deleted/stale source navigation', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-sel-nav-'));
        const featurePath = path.join(tmpDir, 'nav.feature');
        const originalLines = Array.from({ length: 14 }, (_, i) =>
            i === 0 ? 'Feature: Nav' : (i === 7 ? '  Scenario: Target Row' : `  # line ${i + 1}`)
        ).join('\n');
        fs.writeFileSync(featurePath, originalLines, 'utf8');
        const featureUri = vscode.Uri.file(featurePath);
        const origHash = crypto.createHash('sha256').update(Buffer.from(originalLines, 'utf8')).digest('hex');

        const boundedStore = new ExecutionResultStore({ maxCompletedRuns: 2 });
        const fakeSymbolCache = { async getStepDefinitions() { return []; } } as any;
        const fakeRunner = {
            async rerunTarget() { return { executed: true }; },
            async debugTarget() { return { executed: true }; }
        };
        const controller = new ExecutionInspectorController(boundedStore, fakeSymbolCache, fakeRunner, 10);

        const origInfo = vscode.window.showInformationMessage;
        const origWarn = vscode.window.showWarningMessage;
        const origOpenDoc = vscode.workspace.openTextDocument;
        const origShowDoc = vscode.window.showTextDocument;
        const infos: string[] = [];
        const warns: string[] = [];
        const navigatedLines: number[] = [];

        (vscode.window as any).showInformationMessage = (msg: string) => { infos.push(msg); return Promise.resolve(undefined); };
        (vscode.window as any).showWarningMessage = (msg: string) => { warns.push(msg); return Promise.resolve(undefined); };

        try {
            const canonicalFeatureUri = normalizeCanonicalComparisonUri(featureUri.toString());
            const seedRun = (runId: string, ts: number) => {
                boundedStore.applyEvent({
                    type: 'run_started',
                    runId,
                    name: `Nav ${runId}`,
                    framework: 'Behave',
                    mode: 'run',
                    workspaceId: vscode.Uri.file(tmpDir).toString(),
                    capabilities: BEHAVE_CAPABILITIES,
                    sourceSnapshots: {
                        [canonicalFeatureUri]: {
                            uri: featureUri.toString(),
                            canonicalUri: canonicalFeatureUri,
                            contentHash: origHash,
                            capturedAt: ts
                        }
                    },
                    totalSelected: 2,
                    timestamp: ts
                });
                for (const idx of [1, 2]) {
                    const rowId = `${featureUri.toString()}#scenario:${idx === 1 ? 8 : 12}`;
                    boundedStore.applyEvent({
                        type: 'scenario_enqueued',
                        runId,
                        scenario: {
                            id: rowId,
                            testItemId: rowId,
                            featureId: featureUri.toString(),
                            featureName: 'Nav',
                            featureUri: featureUri.toString(),
                            scenarioId: `${featureUri.toString()}#scenario:2`,
                            scenarioName: 'Target Row',
                            exampleId: rowId,
                            exampleLabel: `case=${idx}`,
                            isOutlineExample: true,
                            line: idx === 1 ? 8 : 12
                        }
                    });
                    boundedStore.applyEvent({ type: 'scenario_started', runId, scenarioId: rowId, timestamp: ts + idx * 10 });
                    boundedStore.applyEvent({
                        type: 'step_finished',
                        runId,
                        scenarioId: rowId,
                        stepId: `${rowId}#step:0`,
                        keyword: 'Given',
                        text: `step ${idx}`,
                        status: idx === 2 ? 'failed' : 'passed',
                        durationMs: 20
                    });
                    boundedStore.applyEvent({
                        type: 'scenario_finished',
                        runId,
                        scenarioId: rowId,
                        status: idx === 2 ? 'failed' : 'passed',
                        durationMs: 20,
                        endTime: ts + idx * 10 + 20
                    });
                }
                boundedStore.applyEvent({ type: 'run_finished', runId, timestamp: ts + 100 });
            };

            seedRun('nav-r1', 1000);
            seedRun('nav-r2', 2000);

            const row1Id = `${featureUri.toString()}#scenario:8`;
            const row2Id = `${featureUri.toString()}#scenario:12`;

            // 1. Validate syncUiState message sanitization (rejects oversized/invalid inputs)
            assert.strictEqual(validateInspectorMessage({ type: 'syncUiState', uiState: 'bad' }), undefined);
            const validUiMsg = validateInspectorMessage({
                type: 'syncUiState',
                uiState: {
                    mapFilter: 'failed',
                    mapSearch: 'checkout',
                    timelineSearch: 'case=2',
                    timelineStatusFilter: 'failed',
                    failureSearch: 'timeout',
                    selectedStepId: `${row2Id}#step:0`,
                    mapSort: 'invalid-sort'
                }
            }) as any;
            assert.strictEqual(validUiMsg.type, 'syncUiState');
            assert.strictEqual(validUiMsg.uiState.mapFilter, 'failed');
            assert.strictEqual(validUiMsg.uiState.mapSort, undefined, 'Invalid sort value must be stripped');

            // 2. Open, select outline row + step, sync filters, switch tabs, CLOSE & REOPEN -> everything preserved
            controller.open({ runId: 'nav-r1', tab: 'timeline', scenarioId: row2Id, stepId: `${row2Id}#step:0` });
            await controller.handleWebviewMessage(validUiMsg);
            await controller.handleWebviewMessage({ type: 'selectTab', tab: 'overview' });
            await controller.handleWebviewMessage({ type: 'selectTab', tab: 'failures' });
            await controller.handleWebviewMessage({ type: 'selectTab', tab: 'timeline' });

            assert.strictEqual(boundedStore.getSelection().scenarioId, row2Id);
            assert.strictEqual(boundedStore.getSelection().stepId, `${row2Id}#step:0`);

            // Simulate panel close & reopen
            (controller as any).panel.dispose();
            assert.strictEqual(controller.isOpen(), false);
            controller.open();
            assert.strictEqual(controller.isOpen(), true);
            assert.strictEqual(boundedStore.getSelection().runId, 'nav-r1');
            assert.strictEqual(boundedStore.getSelection().scenarioId, row2Id);
            assert.strictEqual(boundedStore.getSelection().stepId, `${row2Id}#step:0`);
            assert.strictEqual(controller.getUiState().mapFilter, 'failed');
            assert.strictEqual(controller.getUiState().mapSearch, 'checkout');
            assert.strictEqual(controller.getUiState().timelineSearch, 'case=2');
            assert.strictEqual(controller.getUiState().failureSearch, 'timeout');

            // 3. Switch runs (nav-r1 -> nav-r2 -> nav-r1) preserves per-run selection
            await controller.handleWebviewMessage({ type: 'selectRun', runId: 'nav-r2' });
            await controller.handleWebviewMessage({ type: 'selectScenario', scenarioId: row1Id, tab: 'timeline', stepId: `${row1Id}#step:0` });
            await controller.handleWebviewMessage({ type: 'selectRun', runId: 'nav-r1' });
            assert.strictEqual(boundedStore.getSelection().scenarioId, row2Id);
            assert.strictEqual(boundedStore.getSelection().stepId, `${row2Id}#step:0`);

            // 4. Evicted run selection falls back gracefully with notice
            await controller.handleWebviewMessage({ type: 'selectRun', runId: 'evicted-run-999' });
            assert.ok(infos.some(m => m.includes('evicted from history')), 'Selecting evicted run must inform user');
            assert.strictEqual(boundedStore.getSelectedRun()?.id, 'nav-r2');

            // 5. Webview HTML preserves filtered selection and parses cleanly
            const snap = buildInspectorSnapshot(boundedStore, undefined, true, controller.getUiState());
            const html = getExecutionInspectorHtml({ nonce: 'selNavNonce', cspSource: 'vscode-webview://test', initialSnapshot: snap });
            const scriptMatch = html.match(/<script nonce="selNavNonce">([\s\S]*?)<\/script>/);
            assert.ok(scriptMatch && scriptMatch[1]);
            assert.doesNotThrow(() => {
                // eslint-disable-next-line no-new-func
                new Function(scriptMatch[1]);
            }, 'Generated webview script must be syntactically valid');
            assert.ok(html.includes('persistUiState'), 'Webview must sync UI filters back to controller');
            assert.ok(html.includes('reset-timeline-filters'), 'Filtered Timeline must provide Clear Filter action');
            assert.ok(html.includes('hidden by the current filter'), 'Filtered Timeline must preserve hidden scenario selection');

            // 6. Source navigation: normal success -> stale edited -> truncated past EOF -> deleted file
            (vscode.workspace as any).openTextDocument = async (u: vscode.Uri) => {
                const lines = fs.readFileSync(u.fsPath, 'utf8').split(/\r?\n/);
                return { uri: u, lineCount: lines.length } as any;
            };
            (vscode.window as any).showTextDocument = async (doc: any) => {
                const fakeEditor: any = {
                    document: doc,
                    selection: undefined,
                    revealRange: (r: vscode.Range) => { navigatedLines.push(r.start.line + 1); }
                };
                return fakeEditor;
            };

            // 6a. Normal current file navigation -> exact line 8, no stale/deleted warnings
            await controller.handleWebviewMessage({ type: 'openSource', uri: featureUri.toString(), line: 8 });
            assert.strictEqual(navigatedLines[navigatedLines.length - 1], 8);
            assert.strictEqual(warns.length, 0);

            // 6b. Edited stale file (still 14 lines) -> navigates to line 8 and notifies about possible shift
            fs.writeFileSync(featurePath, originalLines.replace('Target Row', 'Edited Row'), 'utf8');
            await controller.handleWebviewMessage({ type: 'openSource', uri: featureUri.toString(), line: 8 });
            assert.strictEqual(navigatedLines[navigatedLines.length - 1], 8);
            assert.ok(infos.some(m => m.includes('was edited after Run #')), 'Stale source navigation must inform user');

            // 6c. Truncated file (only 3 lines) -> clamps safely from line 12 to line 3 with warning
            fs.writeFileSync(featurePath, 'Feature: Short\n  Scenario: S\n    Given x', 'utf8');
            await controller.handleWebviewMessage({ type: 'openSource', uri: featureUri.toString(), line: 12 });
            assert.strictEqual(navigatedLines[navigatedLines.length - 1], 3, 'Must clamp out-of-bounds line to EOF');
            assert.ok(warns.some(w => w.includes('beyond the current end')), 'Out-of-bounds line must warn user');

            // 6d. Deleted file -> does NOT open editor, warns cleanly, store state remains consistent
            const navCountBeforeDelete = navigatedLines.length;
            fs.unlinkSync(featurePath);
            await controller.handleWebviewMessage({ type: 'openSource', uri: featureUri.toString(), line: 8 });
            assert.strictEqual(navigatedLines.length, navCountBeforeDelete, 'Deleted file must not open an editor');
            assert.ok(warns.some(w => w.includes('no longer exists on disk')), 'Deleted file must show clear warning');
            assert.strictEqual(boundedStore.getSelectedRun()?.id, 'nav-r2', 'Failed navigation must leave selection intact');
        } finally {
            (vscode.window as any).showInformationMessage = origInfo;
            (vscode.window as any).showWarningMessage = origWarn;
            (vscode.workspace as any).openTextDocument = origOpenDoc;
            (vscode.window as any).showTextDocument = origShowDoc;
            controller.dispose();
            boundedStore.dispose();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('Capability gating and missing/unsupported metadata: minimal synthetic adapter, incomplete run, missing source, and truthful views', async () => {
        const localStore = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const rerunCalls: Array<{ uri: string; line?: number }> = [];
        const debugCalls: Array<{ uri: string; line?: number }> = [];
        let openDocCalls = 0;
        let symbolLookupCalls = 0;

        const fakeSymbolCache = {
            async getStepDefinitions() {
                symbolLookupCalls++;
                return [];
            }
        } as any;

        const controller = new ExecutionInspectorController(
            localStore,
            fakeSymbolCache,
            {
                rerunTarget: async (uri: vscode.Uri, line?: number) => {
                    rerunCalls.push({ uri: uri.toString(), line });
                    return { executed: true };
                },
                debugTarget: async (uri: vscode.Uri, line?: number) => {
                    debugCalls.push({ uri: uri.toString(), line });
                    return { executed: true };
                }
            }
        );

        const infos: string[] = [];
        const warns: string[] = [];
        const origInfo = vscode.window.showInformationMessage;
        const origWarn = vscode.window.showWarningMessage;
        const origOpenDoc = vscode.workspace.openTextDocument;
        (vscode.window as any).showInformationMessage = (msg: string) => { infos.push(msg); return Promise.resolve(undefined); };
        (vscode.window as any).showWarningMessage = (msg: string) => { warns.push(msg); return Promise.resolve(undefined); };
        (vscode.workspace as any).openTextDocument = async () => { openDocCalls++; throw new Error('Should not open'); };

        try {
            // 1. Minimal synthetic adapter run (only scenarioStatus: true; no source, no steps, no timings, no logs, no structured diff)
            localStore.applyEvent({
                type: 'run_started',
                runId: 'synth-min',
                name: 'Synthetic Minimal Runner',
                framework: 'MinimalBDD',
                mode: 'run',
                workspaceId: 'ws://synth',
                capabilities: createDefaultCapabilities(),
                totalSelected: 3,
                timestamp: 1000
            });
            localStore.applyEvent({
                type: 'scenario_started',
                runId: 'synth-min',
                scenarioId: 'sc-fail',
                featureName: 'Payments',
                scenarioName: 'Declined card'
            });
            localStore.applyEvent({
                type: 'scenario_finished',
                runId: 'synth-min',
                scenarioId: 'sc-fail',
                status: 'failed',
                error: {
                    message: 'Payment rejected by gateway',
                    expected: '200',
                    actual: '402'
                }
            });
            // Incomplete: only 1 of 3 selected reported
            localStore.applyEvent({ type: 'run_finished', runId: 'synth-min', timestamp: 1050 });

            const currentProvider = new CurrentExecutionTreeProvider(localStore);
            const analysisProvider = new ExecutionAnalysisTreeProvider(localStore);

            const currentItems = currentProvider.getChildren();
            assert.ok(currentItems.some(i => i.label === 'Unreported' && i.description === '2 of 3'), 'Sidebar must surface unreported selected cases on incomplete run');

            const analysisItems = analysisProvider.getChildren();
            const timelineItem = analysisItems.find(i => i.id === 'analysis:timeline');
            const outputItem = analysisItems.find(i => i.id === 'analysis:output');
            assert.strictEqual(timelineItem?.description, 'Scenarios only', 'Timeline sidebar item must note step details are unsupported');
            assert.strictEqual(outputItem?.description, 'Unsupported', 'Output sidebar item must note logs are unsupported');

            const snap = buildInspectorSnapshot(localStore, undefined, true);
            assert.strictEqual(snap.selectedRun?.availability.steps, 'unsupported');
            assert.strictEqual(snap.selectedRun?.availability.executionLogs, 'unsupported');
            assert.strictEqual(snap.selectedRun?.availability.sourceNavigation, 'unsupported');
            assert.strictEqual(snap.selectedRun?.availability.structuredAssertionDiff, 'unsupported');
            assert.strictEqual(snap.selectedRun?.availability.isIncompleteRun, true);
            assert.strictEqual(snap.selectedRun?.availability.allSourcesMissing, true);
            assert.strictEqual(snap.selectedRun?.availability.hasRerunnableFailures, false);

            // Generated HTML parses cleanly and contains truthful capability-gated messaging (no fake hook / fake axis)
            const html = getExecutionInspectorHtml({ nonce: 'capGateNonce', cspSource: 'vscode-webview://test', initialSnapshot: snap });
            const scriptMatch = html.match(/<script nonce="capGateNonce">([\s\S]*?)<\/script>/);
            assert.ok(scriptMatch && scriptMatch[1]);
            assert.doesNotThrow(() => {
                // eslint-disable-next-line no-new-func
                new Function(scriptMatch[1]);
            }, 'Generated webview script must be syntactically valid');
            assert.ok(html.includes('Step Details Unsupported'));
            assert.ok(html.includes('Execution logs are not supported by this framework.'));
            assert.ok(html.includes('Incomplete execution'));
            assert.ok(html.includes('Source locations unavailable'));
            assert.ok(html.includes('run.capabilities.structuredAssertionDiff'));

            // Host handlers must gate unsupported sourceNavigation, step resolution, rerun, and debug without leaving inconsistent state
            await controller.handleWebviewMessage({ type: 'openSource', uri: 'file:///ws/a.feature', line: 5 });
            assert.strictEqual(openDocCalls, 0, 'openSource must be gated when sourceNavigation is false');
            assert.ok(infos.some(m => m.includes('Source navigation is not supported')));

            await controller.handleWebviewMessage({ type: 'resolveStepImpl', runId: 'synth-min', scenarioId: 'sc-fail', stepId: 'st-0' });
            assert.strictEqual(symbolLookupCalls, 0, 'resolveStepImpl must not query symbols when sourceNavigation is false');

            await controller.handleWebviewMessage({ type: 'rerunFailed', runId: 'synth-min' });
            await controller.handleWebviewMessage({ type: 'rerunScenario', runId: 'synth-min', scenarioId: 'sc-fail' });
            await controller.handleWebviewMessage({ type: 'debugScenario', runId: 'synth-min', scenarioId: 'sc-fail' });
            assert.strictEqual(rerunCalls.length, 0, 'Missing source must not invoke runner.rerunTarget');
            assert.strictEqual(debugCalls.length, 0, 'Unsupported debug/missing source must not invoke runner.debugTarget');
            assert.ok(warns.length >= 3, 'Gated rerun/debug requests must surface clear warnings');
            assert.strictEqual(localStore.getSelectedRun()?.id, 'synth-min', 'Failed/gated actions must leave store state consistent');

            // 2. Incomplete run with 0 failures must NOT render a green checkmark on Failures(0) in sidebar
            localStore.applyEvent({
                type: 'run_started',
                runId: 'synth-inc-zero-fail',
                name: 'Incomplete Zero Fail',
                framework: 'MinimalBDD',
                mode: 'run',
                workspaceId: 'ws://synth',
                capabilities: createDefaultCapabilities({ executionLogs: true }),
                totalSelected: 2,
                timestamp: 2000
            });
            localStore.applyEvent({ type: 'run_finished', runId: 'synth-inc-zero-fail', timestamp: 2050 });
            const incAnalysis = analysisProvider.getChildren();
            const incFailuresItem = incAnalysis.find(i => i.id === 'analysis:failures');
            assert.strictEqual((incFailuresItem?.iconPath as vscode.ThemeIcon)?.id, 'circle-outline', '0-executed incomplete run must not show green pass icon on Failures (0)');
            const incOutputItem = incAnalysis.find(i => i.id === 'analysis:output');
            assert.notStrictEqual(incOutputItem?.description, 'Unsupported', 'Supported empty logs must not be labeled Unsupported');

            currentProvider.dispose();
            analysisProvider.dispose();
        } finally {
            (vscode.window as any).showInformationMessage = origInfo;
            (vscode.window as any).showWarningMessage = origWarn;
            (vscode.workspace as any).openTextDocument = origOpenDoc;
            controller.dispose();
            localStore.dispose();
        }
    });

    test('Execution fingerprint renders safely in sidebar and Inspector snapshot/HTML for dirty, remote, and sensitive-arg runs', () => {
        const localStore = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const currentProvider = new CurrentExecutionTreeProvider(localStore);
        try {
            localStore.applyEvent({
                type: 'run_started',
                runId: 'fp-ui-1',
                name: 'Dirty Local Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///repo/orders',
                workspaceName: 'orders',
                projectName: 'orders',
                capabilities: BEHAVE_CAPABILITIES,
                fingerprint: {
                    version: 'efp:v1',
                    id: 'efp:v1:0000000000000000',
                    framework: 'Behave',
                    frameworkVersion: '1.2.6',
                    project: 'orders',
                    workspaceScheme: 'file',
                    isRemoteRoot: false,
                    gitCommit: 'abcdef123456',
                    gitDirty: 'dirty',
                    profile: 'behave:run',
                    selection: {
                        kind: 'partial',
                        selectedCount: 1,
                        safeFilters: ['--tags=@smoke'],
                        omittedUnsafeArgs: true
                    }
                },
                totalSelected: 1,
                timestamp: 1000
            });
            localStore.applyEvent({ type: 'run_finished', runId: 'fp-ui-1', timestamp: 1100 });

            const sidebarItems = currentProvider.getChildren();
            const fpItem = sidebarItems.find(i => i.label === 'Fingerprint');
            assert.ok(fpItem, 'Sidebar must surface Fingerprint item');
            assert.ok(String(fpItem?.description).includes('abcdef1*'), 'Dirty commit must be clearly indicated in sidebar');
            assert.ok(String(fpItem?.tooltip).includes('Behave 1.2.6'));
            assert.ok(String(fpItem?.tooltip).includes('unsafe/arbitrary args omitted'));

            const snap = buildInspectorSnapshot(localStore, undefined, true);
            assert.ok(snap.selectedRun?.fingerprint?.id.startsWith('efp:v1:'));
            assert.strictEqual(snap.selectedRun?.fingerprint?.gitDirty, 'dirty');
            const html = getExecutionInspectorHtml({ nonce: 'fpUiNonce', cspSource: 'vscode-webview://test', initialSnapshot: snap });
            const scriptMatch = html.match(/<script nonce="fpUiNonce">([\s\S]*?)<\/script>/);
            assert.ok(scriptMatch && scriptMatch[1]);
            assert.doesNotThrow(() => {
                // eslint-disable-next-line no-new-func
                new Function(scriptMatch[1]);
            }, 'Webview script with fingerprint rendering must be syntactically valid');
            assert.ok(html.includes('Execution fingerprint'));
        } finally {
            currentProvider.dispose();
            localStore.dispose();
        }
    });
});
