import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
    ExecutionCapabilities,
    NormalizedExecutionEvent
} from '../../executionInspector/models';
import { SymbolCache } from '../../cache';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    CurrentExecutionTreeProvider,
    ExecutionAnalysisTreeProvider,
    RecentExecutionsTreeProvider
} from '../../executionInspector/sidebarProvider';
import {
    buildInspectorSnapshot,
    ExecutionInspectorController
} from '../../executionInspector/inspectorPanel';
import {
    classifyFailuresState,
    classifyOverviewState,
    classifySidebarAnalysisState,
    classifyTimelineState,
    normalizeRunMetadataText
} from '../../executionInspector/webview/emptyErrorStates';
import { getExecutionInspectorHtml } from '../../executionInspector/webview/htmlTemplate';
import {
    ALLOWED_INSPECTOR_HOST_COMMANDS,
    INSPECTOR_PROTOCOL_VERSION,
    validateInspectorMessage
} from '../../executionInspector/webview/messageValidation';
import { generateWebviewNonce } from '../../webview/security';
import { InspectorSnapshot } from '../../executionInspector/webview/types';

const DEFAULT_CAPS: ExecutionCapabilities = {
    scenarioStatus: true,
    stepStatus: true,
    stepDurations: true,
    stepTimestamps: true,
    hookDurations: false,
    structuredAssertionDiff: true,
    executionLogs: true,
    stepOutput: false,
    sourceNavigation: true,
    debugging: true,
    outlineExampleGranularity: true
};

function makeRunStartEvent(overrides: Partial<Extract<NormalizedExecutionEvent, { type: 'run_started' }>> = {}): Extract<NormalizedExecutionEvent, { type: 'run_started' }> {
    return {
        type: 'run_started',
        runId: overrides.runId || `run-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: overrides.timestamp ?? 1000,
        name: overrides.name !== undefined ? overrides.name : 'Smoke Suite',
        framework: overrides.framework !== undefined ? overrides.framework : 'behave',
        mode: overrides.mode ?? 'run',
        workspaceId: overrides.workspaceId ?? 'file:///ws',
        workspaceName: overrides.workspaceName,
        totalSelected: overrides.totalSelected ?? 0,
        capabilities: overrides.capabilities ?? DEFAULT_CAPS
    };
}

suite('Execution Inspector Empty, Unsupported, Cancelled & Error States Suite', () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
    });

    teardown(() => {
        sandbox.restore();
    });

    test('Normal success case: distinguishes no-run, no-selection, no-results, unsupported, process-error, and ready states with verified actions', () => {
        const store = new ExecutionResultStore();
        try {
            // 1. no-run (before first run)
            const noRunSnapshot: InspectorSnapshot = {
                ...buildInspectorSnapshot(store),
                isWorkspaceTrusted: true,
                hasWorkspaceFolders: true
            };
            const noRun = classifyOverviewState(noRunSnapshot);
            assert.strictEqual(noRun.kind, 'no-run');
            assert.ok(noRun.actions.some(a => a.action === 'open-testing-view'));
            assert.ok(noRun.actions.some(a => a.action === 'open-diagnostics'));

            // 2. unsupported (Restricted Mode)
            const restrictedSnapshot: InspectorSnapshot = {
                ...noRunSnapshot,
                isWorkspaceTrusted: false
            };
            const restricted = classifyOverviewState(restrictedSnapshot);
            assert.strictEqual(restricted.kind, 'unsupported');
            assert.ok(restricted.title.includes('Restricted Mode'));
            assert.ok(restricted.actions.some(a => a.action === 'open-manage-trust'));

            // 3. no-selection (runs exist but selectedRun is absent)
            store.applyEvent(makeRunStartEvent({ runId: 'r-sel', totalSelected: 1 }));
            store.applyEvent({ type: 'run_finished', runId: 'r-sel', timestamp: 1200, status: 'passed' });
            const populatedSnapshot = buildInspectorSnapshot(store);
            const noSelSnapshot: InspectorSnapshot = {
                ...populatedSnapshot,
                selectedRun: undefined
            };
            const noSelection = classifyOverviewState(noSelSnapshot);
            assert.strictEqual(noSelection.kind, 'no-selection');
            assert.ok(noSelection.actions.some(a => a.action === 'select-run-button' && a.runId === 'r-sel'));

            // 4. no-results (completed run with 0 reported scenarios)
            const noResultsState = classifyOverviewState(populatedSnapshot);
            assert.strictEqual(noResultsState.kind, 'no-results');
            assert.ok(noResultsState.actions.some(a => a.action === 'toggle-output'));
            assert.strictEqual(classifyTimelineState(populatedSnapshot).kind, 'no-results');
            assert.strictEqual(classifyFailuresState(populatedSnapshot).kind, 'no-results');

            // 5. process-error (runner exited with error before any scenarios)
            store.applyEvent(makeRunStartEvent({ runId: 'r-err', totalSelected: 2 }));
            store.applyEvent({
                type: 'run_errored',
                runId: 'r-err',
                timestamp: 1500,
                error: { message: 'ModuleNotFoundError: No module named behave' }
            });
            store.selectRun('r-err');
            const errSnapshot = buildInspectorSnapshot(store);
            const errOverview = classifyOverviewState(errSnapshot);
            const errTimeline = classifyTimelineState(errSnapshot);
            const errFailures = classifyFailuresState(errSnapshot);
            assert.strictEqual(errOverview.kind, 'process-error');
            assert.strictEqual(errTimeline.kind, 'process-error');
            assert.strictEqual(errFailures.kind, 'process-error');
            assert.ok(errFailures.actions.some(a => a.action === 'open-diagnostics'));
            assert.ok(errFailures.actions.some(a => a.action === 'open-execution-settings'));

            // Verify generated webview HTML embeds all state markers and delegated handlers
            const html = getExecutionInspectorHtml({
                nonce: generateWebviewNonce(),
                cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
                initialSnapshot: errSnapshot
            });
            assert.ok(html.includes('data-state-kind="process-error"'));
            assert.ok(html.includes('data-state-kind="cancelled"'));
            assert.ok(html.includes('data-state-kind="no-results"'));
            assert.ok(html.includes('data-state-kind="unsupported"'));
            assert.ok(html.includes("case 'open-manage-trust':"));
            assert.ok(html.includes("case 'open-diagnostics':"));
            assert.ok(html.includes("case 'open-execution-settings':"));
            assert.ok(html.includes("case 'select-run-button':"));
        } finally {
            store.dispose();
        }
    });

    test('Canceled run: distinguishes cancelled-before-results and mid-run cancellation from passed or blank states', () => {
        const store = new ExecutionResultStore();
        try {
            // Cancelled before any scenarios reported
            store.applyEvent(makeRunStartEvent({ runId: 'r-cancel-empty', totalSelected: 3 }));
            store.applyEvent({ type: 'run_cancelled', runId: 'r-cancel-empty', timestamp: 1300 });
            const emptyCancelSnap = buildInspectorSnapshot(store);
            assert.strictEqual(classifyOverviewState(emptyCancelSnap).kind, 'cancelled');
            assert.strictEqual(classifyTimelineState(emptyCancelSnap).kind, 'cancelled');
            assert.strictEqual(classifyFailuresState(emptyCancelSnap).kind, 'cancelled');

            const sidebarEmptyCancel = classifySidebarAnalysisState(store.getSelectedRun(), true);
            assert.strictEqual(sidebarEmptyCancel.failuresIconKind, 'neutral');
            assert.strictEqual(sidebarEmptyCancel.failuresDescription, 'Cancelled');

            // Cancelled mid-run after 1 passing scenario
            store.applyEvent(makeRunStartEvent({ runId: 'r-cancel-mid', totalSelected: 2 }));
            store.applyEvent({
                type: 'scenario_started',
                runId: 'r-cancel-mid',
                timestamp: 1400,
                scenarioId: 'sc-1',
                featureName: 'Auth',
                featureUri: 'file:///ws/auth.feature',
                scenarioName: 'Login',
                line: 3
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'r-cancel-mid',
                endTime: 1450,
                scenarioId: 'sc-1',
                status: 'passed',
                durationMs: 50
            });
            store.applyEvent({ type: 'run_cancelled', runId: 'r-cancel-mid', timestamp: 1500 });
            store.selectRun('r-cancel-mid');

            const midCancelSnap = buildInspectorSnapshot(store);
            const midFailState = classifyFailuresState(midCancelSnap);
            assert.strictEqual(midFailState.kind, 'cancelled');
            assert.ok(midFailState.description.includes('1 executed scenario'));
            assert.ok(midFailState.actions.some(a => a.action === 'toggle-output'));
        } finally {
            store.dispose();
        }
    });

    test('No failures & sidebar truthfulness: never shows green pass before first run, on process error, or on empty run; shows pass on clean run', () => {
        const store = new ExecutionResultStore();
        const analysis = new ExecutionAnalysisTreeProvider(store);
        const recent = new RecentExecutionsTreeProvider(store);
        try {
            // Before first run: Failures (0) MUST NOT show green pass icon
            const initialItems = analysis.getChildren();
            const initialFailures = initialItems.find(i => String(i.label).startsWith('Failures'));
            assert.ok(initialFailures, 'Failures item must exist');
            assert.strictEqual((initialFailures!.iconPath as vscode.ThemeIcon).id, 'circle-outline');
            assert.strictEqual(initialFailures!.description, 'No run yet');

            // Recent executions empty state must be actionable (opens Testing View)
            const recentItems = recent.getChildren();
            assert.strictEqual(recentItems[0].label, 'No recent executions');
            assert.strictEqual(recentItems[0].command?.command, 'workbench.view.testing.focus');

            // Clean passing run -> no-failures state and green pass icon
            store.applyEvent(makeRunStartEvent({ runId: 'r-pass', totalSelected: 1 }));
            store.applyEvent({
                type: 'scenario_started',
                runId: 'r-pass',
                timestamp: 2000,
                scenarioId: 'sc-ok',
                featureName: 'Cart',
                featureUri: 'file:///ws/cart.feature',
                scenarioName: 'Add item',
                line: 3
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'r-pass',
                endTime: 2050,
                scenarioId: 'sc-ok',
                status: 'passed',
                durationMs: 50
            });
            store.applyEvent({ type: 'run_finished', runId: 'r-pass', timestamp: 2060, status: 'passed' });

            const passSnap = buildInspectorSnapshot(store);
            const passFailures = classifyFailuresState(passSnap);
            assert.strictEqual(passFailures.kind, 'no-failures');
            assert.ok(passFailures.title.includes('Zero Failures'));
            assert.ok(passFailures.actions.some(a => a.action === 'select-tab' && a.tab === 'overview'));

            const passSidebar = analysis.getChildren().find(i => String(i.label).startsWith('Failures'));
            assert.strictEqual((passSidebar!.iconPath as vscode.ThemeIcon).id, 'pass');
        } finally {
            analysis.dispose();
            recent.dispose();
            store.dispose();
        }
    });

    test('Missing metadata & unsupported step granularity: falls back safely without blank labels or thrown errors', () => {
        const store = new ExecutionResultStore();
        const current = new CurrentExecutionTreeProvider(store);
        const recent = new RecentExecutionsTreeProvider(store);
        try {
            assert.strictEqual(normalizeRunMetadataText('', 'Fallback'), 'Fallback');
            assert.strictEqual(normalizeRunMetadataText('   ', 'Fallback'), 'Fallback');
            assert.strictEqual(normalizeRunMetadataText(undefined, 'Fallback'), 'Fallback');

            const noStepsCaps: ExecutionCapabilities = {
                scenarioStatus: true,
                stepStatus: false,
                stepDurations: false,
                stepTimestamps: false,
                hookDurations: false,
                structuredAssertionDiff: false,
                executionLogs: false,
                stepOutput: false,
                sourceNavigation: false,
                debugging: false,
                outlineExampleGranularity: false
            };
            store.applyEvent(makeRunStartEvent({
                runId: 'r-missing-meta',
                name: '   ',
                framework: '',
                workspaceName: undefined,
                capabilities: noStepsCaps
            }));
            store.applyEvent({
                type: 'scenario_started',
                runId: 'r-missing-meta',
                timestamp: 3000,
                scenarioId: 'sc-meta',
                featureName: '',
                featureUri: '',
                scenarioName: 'Minimal scenario',
                line: 1
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'r-missing-meta',
                endTime: 3020,
                scenarioId: 'sc-meta',
                status: 'passed'
            });
            store.applyEvent({
                type: 'run_errored',
                runId: 'r-missing-meta',
                timestamp: 3030,
                error: { message: '   ' }
            });

            const snap = buildInspectorSnapshot(store);
            const overviewErr = classifyOverviewState(snap);
            assert.strictEqual(overviewErr.kind, 'process-error');
            assert.ok(overviewErr.description.includes('without diagnostic output'));

            const timelineUnsupported = classifyTimelineState(snap);
            assert.strictEqual(timelineUnsupported.kind, 'unsupported');
            assert.ok(timelineUnsupported.description.includes('Unknown'));

            const currentItems = current.getChildren();
            assert.ok(
                typeof currentItems[0].label === 'string' && currentItems[0].label.trim().length > 0,
                `Expected non-blank fallback run title, got ${String(currentItems[0].label)}`
            );
            assert.ok(currentItems.some(i => i.label === 'Process Error' && i.command?.command === 'gherkinPowerTools.execution.showFailures'));
            assert.ok(currentItems.some(i => i.label === 'Diagnose Workspace' && i.command?.command === 'gherkinPowerTools.diagnoseWorkspace'));

            const recentItems = recent.getChildren();
            assert.ok(
                typeof recentItems[0].description === 'string' && recentItems[0].description.trim().length > 0,
                'Recent run description must never be blank when metadata is missing'
            );
        } finally {
            current.dispose();
            recent.dispose();
            store.dispose();
        }
    });

    test('Actionable commands & failure paths: allowlisted commands execute cleanly, invalid payloads reject, and clearHistory recovers cleanly', async () => {
        const store = new ExecutionResultStore();
        const symbolCache = new SymbolCache();
        const runner = {
            rerunTarget: async () => ({ executed: true }),
            debugTarget: async () => ({ executed: true })
        };
        const controller = new ExecutionInspectorController(store, symbolCache, runner);
        const execCmdSpy = sandbox.stub(vscode.commands, 'executeCommand').resolves(undefined);

        try {
            // Validate all new allowlisted commands via messageValidation
            for (const msgType of ['openManageTrust', 'openDiagnostics', 'openExecutionSettings'] as const) {
                const validated = validateInspectorMessage({ protocolVersion: INSPECTOR_PROTOCOL_VERSION, type: msgType });
                assert.ok(validated && validated.type === msgType, `${msgType} must pass validation`);

                // Extra unexpected properties must be rejected
                const tampered = validateInspectorMessage({ protocolVersion: INSPECTOR_PROTOCOL_VERSION, type: msgType, args: ['--evil'] });
                assert.strictEqual(tampered, undefined, `${msgType} with unexpected keys must be rejected`);
            }

            const handleMessage = (controller as unknown as {
                handleWebviewMessage: (raw: unknown) => Promise<void>;
            }).handleWebviewMessage.bind(controller);

            await handleMessage({ protocolVersion: INSPECTOR_PROTOCOL_VERSION, type: 'openManageTrust' });
            assert.ok(execCmdSpy.calledWithExactly(ALLOWED_INSPECTOR_HOST_COMMANDS.openManageTrust));

            await handleMessage({ protocolVersion: INSPECTOR_PROTOCOL_VERSION, type: 'openDiagnostics' });
            assert.ok(execCmdSpy.calledWithExactly(ALLOWED_INSPECTOR_HOST_COMMANDS.openDiagnostics));

            await handleMessage({ protocolVersion: INSPECTOR_PROTOCOL_VERSION, type: 'openExecutionSettings' });
            assert.ok(execCmdSpy.calledWithExactly(
                ALLOWED_INSPECTOR_HOST_COMMANDS.openExecutionSettings,
                '@ext:carloscamara.vscode-gherkin-powertools behave.execution'
            ));

            // Disallowed arbitrary command message produces zero command executions
            const callsBefore = execCmdSpy.callCount;
            await handleMessage({ protocolVersion: INSPECTOR_PROTOCOL_VERSION, type: 'executeCommand', command: 'workbench.action.terminal.new' });
            assert.strictEqual(execCmdSpy.callCount, callsBefore);

            // Clearing history after a process error leaves clean no-run state with no stale error
            store.applyEvent(makeRunStartEvent({ runId: 'r-fail-recover' }));
            store.applyEvent({ type: 'run_errored', runId: 'r-fail-recover', timestamp: 4000, error: { message: 'spawn ENOENT' } });
            assert.strictEqual(classifyOverviewState(buildInspectorSnapshot(store)).kind, 'process-error');

            store.clearCompletedHistory();
            const afterClear = buildInspectorSnapshot(store);
            assert.strictEqual(afterClear.selectedRun, undefined);
            assert.strictEqual(classifyOverviewState({ ...afterClear, isWorkspaceTrusted: true, hasWorkspaceFolders: true }).kind, 'no-run');

            // Failures view preserves runner processError banner alongside scenario failures, and Overview Similar Failures tile is actionable
            const failuresJs = require('../../executionInspector/webview/renderers/failuresView').getFailuresViewScript();
            assert.ok(
                failuresJs.includes('role="alert" data-state-kind="process-error"') && failuresJs.includes('Runner Process Error:'),
                'Failures view must surface runner processError alert banner even when scenario failures also exist'
            );
            const overviewJs = require('../../executionInspector/webview/renderers/overviewView').getOverviewViewScript();
            assert.ok(
                overviewJs.includes('<button type="button" class="insight-tile" data-hover-insight="errors" data-action="select-tab" data-tab="failures"'),
                'Overview Similar Failures tile must render as an actionable button when failures exist'
            );
        } finally {
            controller.dispose();
            symbolCache.dispose();
            store.dispose();
        }
    });
});
