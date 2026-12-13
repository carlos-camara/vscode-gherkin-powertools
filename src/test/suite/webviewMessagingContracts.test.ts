import * as assert from 'assert';
import * as vscode from 'vscode';
import {
    WEBVIEW_PROTOCOL_VERSION,
    isPlainRecord,
    isWithinPayloadSizeLimit,
    validateBoundedId,
    validateBoundedLine
} from '../../webview/messagingPrimitives';
import {
    ALLOWED_AUTO_FIX_RULES,
    ALLOWED_HEALTH_DASHBOARD_COMMANDS,
    HEALTH_DASHBOARD_PROTOCOL_VERSION,
    validateHealthDashboardMessage
} from '../../webview/healthDashboardMessaging';
import {
    ALLOWED_INSPECTOR_HOST_COMMANDS,
    ALLOWED_INSPECTOR_MESSAGE_TYPES,
    ExecutionInspectorController,
    INSPECTOR_PROTOCOL_VERSION,
    buildInspectorSnapshot,
    getExecutionInspectorScript,
    validateInspectorHostMessage,
    validateInspectorMessage
} from '../../executionInspector/inspectorPanel';
import { ExecutionResultStore } from '../../executionInspector/store';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import {
    ProjectHealthMetrics,
    getDashboardHtml,
    handleHealthDashboardMessage,
    isAllowedOpenFileUri
} from '../../statistics';

function makeMinimalMetrics(undefinedSteps: any[] = []): ProjectHealthMetrics {
    return {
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
        undefinedSteps,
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
            complexityPenalties: { scenarioLength: 0, largestScenario: 0, backgroundLength: 0, largestFeature: 0 }
        }
    };
}

suite('Typed Webview Messaging Contracts Test Suite', () => {
    test('Normal success case: versioned Execution Inspector and Health Dashboard messages validate and preserve valid navigation', async () => {
        assert.strictEqual(INSPECTOR_PROTOCOL_VERSION, 1);
        assert.strictEqual(HEALTH_DASHBOARD_PROTOCOL_VERSION, 1);
        assert.strictEqual(WEBVIEW_PROTOCOL_VERSION, 1);
        assert.ok(ALLOWED_INSPECTOR_MESSAGE_TYPES.has('selectScenario'));
        assert.strictEqual(ALLOWED_INSPECTOR_HOST_COMMANDS.openTestingView, 'workbench.view.testing.focus');
        assert.ok(ALLOWED_HEALTH_DASHBOARD_COMMANDS.has('openFile'));
        assert.ok(ALLOWED_AUTO_FIX_RULES.has('undefined-steps'));

        // Strict requireProtocolVersion=true passes for versioned messages
        const validTab = validateInspectorMessage(
            { protocolVersion: 1, type: 'selectTab', tab: 'timeline', scenarioId: 'sc-1', stepId: 'st-1' },
            { requireProtocolVersion: true }
        );
        assert.deepStrictEqual(validTab, {
            protocolVersion: 1,
            type: 'selectTab',
            tab: 'timeline',
            scenarioId: 'sc-1',
            stepId: 'st-1'
        });

        const validSource = validateInspectorMessage(
            { protocolVersion: 1, type: 'openSource', uri: 'file:///ws/features/login.feature', line: 12 },
            { requireProtocolVersion: true }
        );
        assert.strictEqual(validSource?.type, 'openSource');
        assert.strictEqual(validSource?.line, 12);

        // Client scripts emit versioned messages and check protocolVersion on host messages
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const fakeSymbolCache = { async getStepDefinitions() { return []; }, async updateFile() {} } as any;
        const rerunCalls: Array<{ uri: string; line?: number }> = [];
        const controller = new ExecutionInspectorController(
            store,
            fakeSymbolCache,
            {
                rerunTarget: async (uri, line) => {
                    rerunCalls.push({ uri: uri.toString(), line });
                    return { executed: true };
                },
                debugTarget: async () => ({ executed: true })
            },
            10
        );

        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'msg-r1',
                name: 'Messaging Suite',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/msg',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'msg-r1',
                scenario: {
                    id: 'file:///ws/msg/a.feature#scenario:4',
                    featureId: 'file:///ws/msg/a.feature',
                    featureName: 'Msg',
                    featureUri: 'file:///ws/msg/a.feature',
                    scenarioId: 'file:///ws/msg/a.feature#scenario:4',
                    scenarioName: 'Valid nav',
                    isOutlineExample: false,
                    line: 4
                }
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'msg-r1',
                scenarioId: 'file:///ws/msg/a.feature#scenario:4',
                status: 'passed',
                durationMs: 15,
                endTime: 1015
            });
            store.applyEvent({ type: 'run_finished', runId: 'msg-r1', timestamp: 1020 });

            const snapshot = buildInspectorSnapshot(store, undefined, true);
            const hostEnvelope = validateInspectorHostMessage({
                protocolVersion: 1,
                type: 'snapshot',
                payload: snapshot
            });
            assert.ok(hostEnvelope, 'Valid versioned Host -> Webview snapshot envelope must validate');

            const inspectorScript = getExecutionInspectorScript(snapshot);
            assert.ok(inspectorScript.includes('const PROTOCOL_VERSION = 1;'));
            assert.ok(inspectorScript.includes('function postToHost(msg)'));
            assert.ok(inspectorScript.includes('msg.protocolVersion !== PROTOCOL_VERSION'));

            // Valid navigation updates store and UI state cleanly
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'selectScenario',
                scenarioId: 'file:///ws/msg/a.feature#scenario:4',
                tab: 'timeline'
            });
            assert.strictEqual(store.getSelection().tab, 'timeline');
            assert.strictEqual(store.getSelection().scenarioId, 'file:///ws/msg/a.feature#scenario:4');

            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'syncUiState',
                uiState: { mapFilter: 'passed', mapSearch: 'Valid' }
            });
            assert.strictEqual(controller.getUiState().mapFilter, 'passed');
            assert.strictEqual(controller.getUiState().mapSearch, 'Valid');

            // Health Dashboard valid navigation & client script version check
            const dashHtml = getDashboardHtml(makeMinimalMetrics(), [], '1.8.9', [], 0);
            assert.ok(dashHtml.includes('DASHBOARD_PROTOCOL_VERSION = 1'));
            assert.ok(dashHtml.includes('postDashboardMessage('));

            const openedFiles: Array<{ uri: string; line?: number }> = [];
            const handledOpen = await handleHealthDashboardMessage(
                { protocolVersion: 1, command: 'openFile', uri: 'file:///ws/msg/a.feature', line: 4 },
                {
                    metrics: makeMinimalMetrics(),
                    symbolCache: fakeSymbolCache,
                    isPanelActive: () => true,
                    openFile: async (uri, line) => {
                        openedFiles.push({ uri: uri.toString(), line });
                    }
                }
            );
            assert.strictEqual(handledOpen, true);
            assert.strictEqual(openedFiles.length, 1);
            assert.strictEqual(openedFiles[0].line, 4);
        } finally {
            controller.dispose();
            store.dispose();
        }
    });

    test('Malformed payloads (types, prototype pollution, oversized payloads, control chars, bad protocol versions) are rejected with zero side effects', () => {
        // Primitive & structure validation
        assert.strictEqual(isPlainRecord(null), false);
        assert.strictEqual(isPlainRecord([]), false);
        assert.strictEqual(isPlainRecord(new Date()), false);
        const protoPolluted = JSON.parse('{"__proto__":{"polluted":true},"type":"ready"}');
        assert.strictEqual(isPlainRecord(protoPolluted), false);
        assert.strictEqual(validateBoundedId('abc\x00def', 64), undefined);
        assert.strictEqual(validateBoundedId('abc\ndef', 64), undefined);
        assert.strictEqual(validateBoundedLine(1.5, 1), undefined);
        assert.strictEqual(validateBoundedLine(Number.NaN, 1), undefined);
        assert.strictEqual(validateBoundedLine(-1, 0), undefined);

        const circular: Record<string, unknown> = { type: 'ready' };
        circular.self = circular;
        assert.strictEqual(isWithinPayloadSizeLimit(circular, 1024), false);

        const malformedInspectorPayloads: unknown[] = [
            null,
            undefined,
            'ready',
            42,
            ['ready'],
            protoPolluted,
            circular,
            { protocolVersion: 2, type: 'ready' },
            { protocolVersion: '1', type: 'ready' },
            { protocolVersion: 0, type: 'ready' },
            { type: 'ready', unexpectedExtraKey: true },
            { type: 'selectRun', runId: '   ' },
            { type: 'selectRun', runId: 'run\x00id' },
            { type: 'selectRun', runId: 'x'.repeat(300) },
            { type: 'selectTab', tab: 'overview', scenarioId: 123 },
            { type: 'selectTab', tab: 'overview', scenarioId: 'bad\nid' },
            { type: 'selectScenario', scenarioId: 'sc-1', tab: 'invalid-tab' },
            { type: 'syncUiState', uiState: { unknownProp: 'evil' } },
            { type: 'syncUiState', uiState: { mapFilter: 'not-a-filter' } },
            { type: 'syncUiState', uiState: { mapSearch: 'a\x00b' } },
            { type: 'openSource', uri: 'file:///ws/a.feature', line: 0 },
            { type: 'openSource', uri: 'file:///ws/a.feature', line: 2.5 },
            { type: 'openSource', uri: 'file:///ws/a.feature\n', line: 1 },
            { type: 'copyText', text: 'x'.repeat(210_000) },
            { type: 'copyText', text: 'ok', label: 'bad\r\nlabel' }
        ];

        for (const payload of malformedInspectorPayloads) {
            assert.strictEqual(
                validateInspectorMessage(payload),
                undefined,
                `Expected malformed inspector payload to be rejected: ${String(payload)}`
            );
        }

        // Host message validator rejects wrong version or malformed shape
        assert.strictEqual(validateInspectorHostMessage({ protocolVersion: 2, type: 'snapshot', payload: { runs: [], selection: {} } }), undefined);
        assert.strictEqual(validateInspectorHostMessage({ protocolVersion: 1, type: 'eval', payload: {} }), undefined);
        assert.strictEqual(validateInspectorHostMessage({ protocolVersion: 1, type: 'snapshot', payload: null }), undefined);

        // Health Dashboard malformed payloads
        const validateUri = (raw: string) => isAllowedOpenFileUri(raw)?.toString();
        const oversizedDashboard = { protocolVersion: 1, command: 'openFile', uri: 'file:///ws/' + 'a'.repeat(20_000) };
        const malformedDashboardPayloads: unknown[] = [
            null,
            [],
            protoPolluted,
            oversizedDashboard,
            { protocolVersion: 99, command: 'refresh' },
            { protocolVersion: 1, command: 'refresh', extra: 1 },
            { protocolVersion: 1, command: 'openFile', uri: 'file:///ws/a.feature', line: -5 },
            { protocolVersion: 1, command: 'openFile', uri: 'file:///ws/a.feature', line: 1.2 },
            { protocolVersion: 1, command: 'openFile', uri: 'file:///ws/a\x00.feature', line: 1 },
            { protocolVersion: 1, command: 'autoFix', ruleId: 'undefined-steps', line: -1 }
        ];

        for (const payload of malformedDashboardPayloads) {
            assert.strictEqual(
                validateHealthDashboardMessage(payload, { validateUri }),
                undefined,
                'Expected malformed dashboard payload to be rejected'
            );
        }
        assert.strictEqual(
            validateHealthDashboardMessage({ command: 'refresh' }, { validateUri, requireProtocolVersion: true }),
            undefined
        );
    });

    test('Unexpected commands and disallowed URI schemes cause zero side effects and leave state intact', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const fakeSymbolCache = { async getStepDefinitions() { return []; }, async updateFile() {} } as any;
        let runnerInvocations = 0;
        const controller = new ExecutionInspectorController(
            store,
            fakeSymbolCache,
            {
                rerunTarget: async () => { runnerInvocations++; return { executed: true }; },
                debugTarget: async () => { runnerInvocations++; return { executed: true }; }
            },
            10
        );

        try {
            const beforeSelection = store.getSelection();
            const beforeUi = controller.getUiState();

            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'executeCommand', command: 'workbench.action.terminal.new' });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'openSource', uri: 'javascript:alert(1)', line: 1 });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'openSource', uri: 'command:workbench.action.files.saveAll', line: 1 });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'openSource', uri: 'https://example.com/a.feature', line: 1 });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'openSource', uri: 'data:text/html,<script>alert(1)</script>', line: 1 });

            assert.deepStrictEqual(store.getSelection(), beforeSelection);
            assert.deepStrictEqual(controller.getUiState(), beforeUi);
            assert.strictEqual(runnerInvocations, 0);

            let dashCommandCalls = 0;
            let dashOpenCalls = 0;
            let dashFixCalls = 0;
            const deps = {
                metrics: makeMinimalMetrics(),
                symbolCache: fakeSymbolCache,
                isPanelActive: () => true,
                openFile: async () => { dashOpenCalls++; },
                batchCreateSteps: async () => { dashFixCalls++; return undefined; },
                executeCommand: async () => { dashCommandCalls++; }
            };

            assert.strictEqual(await handleHealthDashboardMessage({ protocolVersion: 1, command: 'runShell' }, deps), false);
            assert.strictEqual(await handleHealthDashboardMessage({ protocolVersion: 1, command: 'openFile', uri: 'javascript:alert(1)', line: 1 }, deps), false);
            assert.strictEqual(await handleHealthDashboardMessage({ protocolVersion: 1, command: 'openFile', uri: 'https://evil.invalid/x.feature', line: 1 }, deps), false);
            assert.strictEqual(await handleHealthDashboardMessage({ protocolVersion: 1, command: 'autoFix', ruleId: 'delete-all-files' }, deps), false);

            assert.strictEqual(dashCommandCalls, 0);
            assert.strictEqual(dashOpenCalls, 0);
            assert.strictEqual(dashFixCalls, 0);
        } finally {
            controller.dispose();
            store.dispose();
        }
    });

    test('Stale IDs are rejected or safely recovered without leaving inconsistent state', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const fakeSymbolCache = { async getStepDefinitions() { return []; }, async updateFile() {} } as any;
        let runnerInvocations = 0;
        const controller = new ExecutionInspectorController(
            store,
            fakeSymbolCache,
            {
                rerunTarget: async () => { runnerInvocations++; return { executed: true }; },
                debugTarget: async () => { runnerInvocations++; return { executed: true }; }
            },
            10
        );

        try {
            // Stale scenario selection when store has zero runs must NOT record a phantom scenarioId
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'selectScenario',
                scenarioId: 'stale-scenario-from-old-session',
                tab: 'timeline'
            });
            assert.strictEqual(store.getSelection().scenarioId, undefined);
            assert.strictEqual(store.getSelection().tab, 'overview');

            // Populate a real run and test stale run/scenario/step IDs
            store.applyEvent({
                type: 'run_started',
                runId: 'live-r1',
                name: 'Live Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/live',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'live-r1',
                scenario: {
                    id: 'file:///ws/live/a.feature#scenario:3',
                    featureId: 'file:///ws/live/a.feature',
                    featureName: 'Live',
                    featureUri: 'file:///ws/live/a.feature',
                    scenarioId: 'file:///ws/live/a.feature#scenario:3',
                    scenarioName: 'Current scenario',
                    isOutlineExample: false,
                    line: 3
                }
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'live-r1',
                scenarioId: 'file:///ws/live/a.feature#scenario:3',
                status: 'passed',
                durationMs: 10,
                endTime: 1010
            });
            store.applyEvent({ type: 'run_finished', runId: 'live-r1', timestamp: 1015 });

            // Stale scenarioId ignored; valid run remains selected
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'selectScenario',
                scenarioId: 'evicted-scenario-id',
                tab: 'failures'
            });
            assert.strictEqual(store.getSelection().scenarioId, undefined);

            // Stale runId on rerunScenario / debugScenario / resolveStepImpl causes zero runner calls
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'rerunScenario', runId: 'evicted-r0', scenarioId: 'sc-x' });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'debugScenario', runId: 'live-r1', scenarioId: 'missing-sc' });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'resolveStepImpl', runId: 'live-r1', scenarioId: 'missing-sc', stepId: 'missing-st' });
            assert.strictEqual(runnerInvocations, 0);

            // Stale runId on selectRun recovers cleanly to latest retained run
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'selectRun', runId: 'evicted-r0' });
            assert.strictEqual(store.getSelection().runId, 'live-r1');

            // Health Dashboard stale autoFix step location must NOT invoke batchCreateSteps([])
            let batchCalled = false;
            const handledStaleFix = await handleHealthDashboardMessage(
                { protocolVersion: 1, command: 'autoFix', ruleId: 'undefined-steps', uri: 'file:///ws/stale.feature', line: 99 },
                {
                    metrics: makeMinimalMetrics([{ uri: vscode.Uri.parse('file:///ws/live.feature'), line: 4, text: 'step' }]),
                    symbolCache: fakeSymbolCache,
                    isPanelActive: () => true,
                    isWorkspaceTrusted: () => true,
                    batchCreateSteps: async () => { batchCalled = true; return undefined; }
                }
            );
            assert.strictEqual(handledStaleFix, false);
            assert.strictEqual(batchCalled, false);
        } finally {
            controller.dispose();
            store.dispose();
        }
    });

    test('Disposed panel causes zero side effects or unhandled errors on incoming or outgoing messages', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const fakeSymbolCache = { async getStepDefinitions() { return []; }, async updateFile() {} } as any;
        let runnerInvocations = 0;
        const controller = new ExecutionInspectorController(
            store,
            fakeSymbolCache,
            {
                rerunTarget: async () => { runnerInvocations++; return { executed: true }; },
                debugTarget: async () => { runnerInvocations++; return { executed: true }; }
            },
            10
        );

        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'disp-r1',
                name: 'Disposed Test',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/disp',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });
            store.applyEvent({ type: 'run_finished', runId: 'disp-r1', timestamp: 1010 });

            controller.open({ runId: 'disp-r1', tab: 'overview' });
            assert.strictEqual(controller.isOpen(), true);

            // Simulate a disposed/rejecting webview.postMessage on outgoing push
            const fakeDisposedPanel = {
                webview: {
                    postMessage: () => Promise.reject(new Error('Webview is disposed'))
                }
            };
            (controller as any).panel = fakeDisposedPanel;
            assert.doesNotThrow(() => {
                (controller as any).pushUpdateImmediate();
            });

            // Dispose controller completely: incoming messages afterwards must cause zero side effects
            (controller as any).panel = undefined;
            controller.dispose();

            const selectionBefore = store.getSelection();
            const uiBefore = controller.getUiState();
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'selectTab', tab: 'failures' });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'syncUiState', uiState: { mapFilter: 'failed' } });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'rerunRun', runId: 'disp-r1' });

            assert.deepStrictEqual(store.getSelection(), selectionBefore);
            assert.deepStrictEqual(controller.getUiState(), uiBefore);
            assert.strictEqual(runnerInvocations, 0);

            // Health Dashboard disposed panel causes zero side effects
            let opened = false;
            let refreshed = false;
            const handledDisposed = await handleHealthDashboardMessage(
                { protocolVersion: 1, command: 'openFile', uri: 'file:///ws/a.feature', line: 1 },
                {
                    metrics: makeMinimalMetrics(),
                    symbolCache: fakeSymbolCache,
                    isPanelActive: () => false,
                    openFile: async () => { opened = true; },
                    executeCommand: async () => { refreshed = true; }
                }
            );
            assert.strictEqual(handledDisposed, false);
            assert.strictEqual(opened, false);
            assert.strictEqual(refreshed, false);
        } finally {
            controller.dispose();
            store.dispose();
        }
    });
});
