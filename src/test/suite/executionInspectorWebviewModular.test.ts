import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ExecutionResultStore } from '../../executionInspector/store';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import {
    ExecutionInspectorController as BarrelController,
    buildInspectorCsp as barrelBuildCsp,
    buildInspectorSnapshot as barrelBuildSnapshot,
    getExecutionInspectorHtml as barrelGetHtml,
    validateInspectorMessage as barrelValidateMessage
} from '../../executionInspector/inspectorPanel';
import { ExecutionInspectorController } from '../../executionInspector/webview/controller';
import { validateInspectorMessage } from '../../executionInspector/webview/messageValidation';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { getExecutionInspectorStyles } from '../../executionInspector/webview/styles';
import {
    buildInspectorCsp,
    getExecutionInspectorHtml,
    getExecutionInspectorScript
} from '../../executionInspector/webview/htmlTemplate';
import { getSharedHelpersScript } from '../../executionInspector/webview/renderers/sharedHelpers';
import { getOverviewViewScript } from '../../executionInspector/webview/renderers/overviewView';
import { getTimelineViewScript } from '../../executionInspector/webview/renderers/timelineView';
import { getFailuresViewScript } from '../../executionInspector/webview/renderers/failuresView';
import { getOutputAndEventsScript } from '../../executionInspector/webview/renderers/outputAndEvents';

suite('Execution Inspector Modular Webview Test Suite', () => {
    test('Barrel exports stay identical to extracted modular implementations (zero duplicated logic)', () => {
        assert.strictEqual(BarrelController, ExecutionInspectorController);
        assert.strictEqual(barrelValidateMessage, validateInspectorMessage);
        assert.strictEqual(barrelBuildSnapshot, buildInspectorSnapshot);
        assert.strictEqual(barrelGetHtml, getExecutionInspectorHtml);
        assert.strictEqual(barrelBuildCsp, buildInspectorCsp);
    });

    test('CSP, styles, and modular renderer scripts compose safely with zero inline handlers or external assets', () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'mod-r1',
                name: 'Modular </script><img onerror=alert(1)> Suite',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/mod',
                workspaceName: 'mod',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'mod-r1',
                scenario: {
                    id: 'file:///ws/mod/a.feature#scenario:4',
                    featureId: 'file:///ws/mod/a.feature',
                    featureName: 'Modular',
                    featureUri: 'file:///ws/mod/a.feature',
                    scenarioId: 'file:///ws/mod/a.feature#scenario:4',
                    scenarioName: 'Renders safely',
                    isOutlineExample: false,
                    line: 4
                }
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'mod-r1',
                scenarioId: 'file:///ws/mod/a.feature#scenario:4',
                status: 'passed',
                durationMs: 25,
                endTime: 1025
            });
            store.applyEvent({ type: 'run_finished', runId: 'mod-r1', timestamp: 1030 });

            // 1. Strict CSP verification
            const csp = buildInspectorCsp('nonceXYZ123', 'vscode-webview://origin');
            assert.ok(csp.includes("default-src 'none'"));
            assert.ok(csp.includes("script-src 'nonce-nonceXYZ123'"));
            assert.ok(csp.includes('img-src vscode-webview://origin;'));
            assert.ok(!csp.includes('img-src vscode-webview://origin data:'));
            assert.ok(!csp.includes('unsafe-eval'));
            assert.ok(!csp.includes('https://'));

            // 2. Stylesheet verification (pure VS Code theme variables, zero external CDNs)
            const styles = getExecutionInspectorStyles();
            assert.ok(styles.includes('--vscode-editor-background'));
            assert.ok(!/https?:\/\/(cdn\.jsdelivr\.net|unpkg\.com|cdnjs\.cloudflare\.com)/i.test(styles));

            // 3. Individual renderer modules are independently inspectable and free of inline handlers
            const rendererChunks = [
                getSharedHelpersScript('{}'),
                getOverviewViewScript(),
                getTimelineViewScript(),
                getFailuresViewScript(),
                getOutputAndEventsScript()
            ];
            for (const chunk of rendererChunks) {
                assert.ok(chunk.length > 100);
                assert.ok(!/(\son(?:click|change|input)\s*=|javascript:void)/i.test(chunk), 'Renderer module must not contain inline handlers');
            }

            // 4. Composed script & full HTML shell parse cleanly and prevent </script> breakout
            const snapshot = buildInspectorSnapshot(store, undefined, true);
            const script = getExecutionInspectorScript(snapshot);
            assert.doesNotThrow(() => {
                // eslint-disable-next-line no-new-func
                new Function(script);
            }, 'Composed modular webview script must be syntactically valid JavaScript');

            const html = getExecutionInspectorHtml({
                nonce: 'nonceXYZ123',
                cspSource: 'vscode-webview://origin',
                initialSnapshot: snapshot
            });
            assert.ok(html.includes('<meta http-equiv="Content-Security-Policy" content="' + csp + '">'));
            assert.ok(html.includes('<style nonce="nonceXYZ123">'));
            assert.ok(html.includes('<script nonce="nonceXYZ123">'));
            assert.ok(!html.includes('</script><img'), 'Serialized snapshot must escape </script> breakout');
        } finally {
            store.dispose();
        }
    });

    test('Single shared panel lifecycle: reopen rotates CSP nonce, preserves single-source state, and handles failure paths cleanly', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const fakeSymbolCache = { async getStepDefinitions() { return []; } } as any;
        const controller = new ExecutionInspectorController(
            store,
            fakeSymbolCache,
            {
                rerunTarget: async () => ({ executed: true }),
                debugTarget: async () => ({ executed: true })
            },
            10
        );

        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'reopen-r1',
                name: 'Reopen Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/reopen',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'reopen-r1',
                scenario: {
                    id: 'file:///ws/reopen/a.feature#scenario:3',
                    featureId: 'file:///ws/reopen/a.feature',
                    featureName: 'Reopen',
                    featureUri: 'file:///ws/reopen/a.feature',
                    scenarioId: 'file:///ws/reopen/a.feature#scenario:3',
                    scenarioName: 'Keeps state',
                    isOutlineExample: false,
                    line: 3
                }
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'reopen-r1',
                scenarioId: 'file:///ws/reopen/a.feature#scenario:3',
                status: 'passed',
                durationMs: 12,
                endTime: 1012
            });
            store.applyEvent({ type: 'run_finished', runId: 'reopen-r1', timestamp: 1020 });

            // Normal open & single-panel reuse
            controller.open({ runId: 'reopen-r1', tab: 'timeline', scenarioId: 'file:///ws/reopen/a.feature#scenario:3' });
            assert.strictEqual(controller.isOpen(), true);
            const firstPanel = (controller as any).panel as vscode.WebviewPanel;
            const firstNonceMatch = firstPanel.webview.html.match(/script-src 'nonce-([^']+)'/);
            assert.ok(firstNonceMatch && firstNonceMatch[1]);

            controller.open({ tab: 'overview' });
            assert.strictEqual((controller as any).panel, firstPanel, 'Repeated open() must reuse the single shared panel');
            assert.strictEqual(store.getSelection().tab, 'overview');

            // Persist filter state via message validator & controller
            await controller.handleWebviewMessage({
                type: 'syncUiState',
                uiState: { mapFilter: 'passed', mapSearch: 'Keeps', timelineSearch: 'Keeps' }
            });

            // Failure path: malformed/malicious message must be ignored without corrupting state
            await controller.handleWebviewMessage({ type: 'openSource', uri: 'javascript:alert(1)', line: 1 });
            await controller.handleWebviewMessage({ type: 'selectTab', tab: 'nonexistent-tab' });
            assert.strictEqual(store.getSelection().tab, 'overview');
            assert.strictEqual(controller.getUiState().mapFilter, 'passed');

            // Close and reopen -> fresh panel with fresh CSP nonce, preserved uiState & store selection
            firstPanel.dispose();
            assert.strictEqual(controller.isOpen(), false);
            assert.strictEqual((controller as any).panel, undefined);

            controller.open();
            assert.strictEqual(controller.isOpen(), true);
            const reopenedPanel = (controller as any).panel as vscode.WebviewPanel;
            assert.notStrictEqual(reopenedPanel, firstPanel);
            const secondNonceMatch = reopenedPanel.webview.html.match(/script-src 'nonce-([^']+)'/);
            assert.ok(secondNonceMatch && secondNonceMatch[1]);
            assert.notStrictEqual(secondNonceMatch[1], firstNonceMatch[1], 'Reopened panel must generate a fresh CSP nonce');
            assert.strictEqual(store.getSelection().runId, 'reopen-r1');
            assert.strictEqual(controller.getUiState().mapFilter, 'passed');
            assert.strictEqual(controller.getUiState().mapSearch, 'Keeps');

            // Dispose controller -> subsequent open() is a clean no-op leaving consistent closed state
            controller.dispose();
            assert.strictEqual(controller.isOpen(), false);
            controller.open({ tab: 'failures' });
            assert.strictEqual(controller.isOpen(), false, 'Disposed controller must not reopen panels');
        } finally {
            controller.dispose();
            store.dispose();
        }
    });

    test('Existing Execution Inspector commands remain registered and build/lint guard covers modular webview files', async () => {
        const expectedCommands = [
            'gherkinPowerTools.execution.openInspector',
            'gherkinPowerTools.execution.inspectLatest',
            'gherkinPowerTools.execution.inspectTestItem',
            'gherkinPowerTools.execution.showOverview',
            'gherkinPowerTools.execution.showTimeline',
            'gherkinPowerTools.execution.showFailures',
            'gherkinPowerTools.execution.showOutput',
            'gherkinPowerTools.execution.clearHistory',
            'gherkinPowerTools.execution.refreshSidebar'
        ];
        const registered = new Set(await vscode.commands.getCommands(true));
        for (const cmd of expectedCommands) {
            assert.ok(registered.has(cmd), `Expected command ${cmd} to remain registered after modularization`);
        }

        // Smoke-execute view switching commands to verify existing command routing works cleanly
        await assert.doesNotReject(async () => {
            await vscode.commands.executeCommand('gherkinPowerTools.execution.showOverview');
            await vscode.commands.executeCommand('gherkinPowerTools.execution.showTimeline');
            await vscode.commands.executeCommand('gherkinPowerTools.execution.showFailures');
            await vscode.commands.executeCommand('gherkinPowerTools.execution.showOutput');
        });

        // Packaging & lint guard verification
        const repoRoot = path.resolve(__dirname, '..', '..', '..');
        const lintScript = fs.readFileSync(path.join(repoRoot, 'scripts', 'lint-ts.js'), 'utf8');
        assert.ok(
            lintScript.includes("relPath.startsWith('src/executionInspector/webview/')"),
            'scripts/lint-ts.js must enforce no-webview-inline-handler across all extracted webview modules'
        );
        const distBundlePath = path.join(repoRoot, 'dist', 'extension.js');
        assert.ok(fs.existsSync(distBundlePath), 'esbuild bundle dist/extension.js must exist for VSIX packaging');
        const bundleText = fs.readFileSync(distBundlePath, 'utf8');
        assert.ok(bundleText.includes('Gherkin Execution Inspector'), 'Modular webview template must be bundled into dist/extension.js');
    });
});
