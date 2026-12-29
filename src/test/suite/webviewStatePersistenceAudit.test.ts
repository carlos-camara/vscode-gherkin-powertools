import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
    INSPECTOR_PERSISTED_STATE_KEY,
    INSPECTOR_PERSISTED_STATE_VERSION,
    buildPersistedInspectorViewState,
    computeWorkspaceStateSignature,
    getCurrentWorkspaceStateSignature,
    loadPersistedInspectorState,
    parsePersistedInspectorViewState,
    reconcileInspectorUiStateForRun,
    savePersistedInspectorState
} from '../../webview/statePersistence';
import { ExecutionResultStore } from '../../executionInspector/store';
import { ExecutionInspectorController } from '../../executionInspector/webview/controller';
import { ExecutionCapabilities, createDefaultInspectorUiState } from '../../executionInspector/models';
import { SymbolCache } from '../../cache';
import { getDashboardHtml, ProjectHealthMetrics } from '../../statistics';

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

class InMemoryMemento implements vscode.Memento {
    private readonly data = new Map<string, unknown>();
    public get<T>(key: string, defaultValue?: T): T {
        return (this.data.has(key) ? this.data.get(key) : defaultValue) as T;
    }
    public async update(key: string, value: unknown): Promise<void> {
        if (value === undefined) {
            this.data.delete(key);
        } else {
            this.data.set(key, value);
        }
    }
    public keys(): readonly string[] {
        return Array.from(this.data.keys());
    }
}

function recordCompletedRun(
    store: ExecutionResultStore,
    runId: string,
    opts: { name?: string; status?: 'passed' | 'failed'; output?: string; workspaceId?: string } = {}
): void {
    const scenarioId = `${runId}-sc-1`;
    const stepId = `${runId}-st-1`;
    store.applyEvent({
        type: 'run_started',
        runId,
        timestamp: 1000,
        framework: 'behave',
        mode: 'run',
        name: opts.name || `Run ${runId}`,
        workspaceId: opts.workspaceId || 'file:///ws-a',
        workspaceName: 'ws-a',
        totalSelected: 1,
        capabilities: DEFAULT_CAPS
    });
    store.applyEvent({
        type: 'scenario_started',
        runId,
        scenarioId,
        timestamp: 1010,
        featureName: 'Auth',
        featureUri: 'file:///ws-a/features/auth.feature',
        scenarioName: 'Login flow',
        line: 3
    });
    store.applyEvent({
        type: 'step_started',
        runId,
        scenarioId,
        stepId,
        keyword: 'Given',
        text: 'a valid user',
        timestamp: 1015
    });
    store.applyEvent({
        type: 'step_finished',
        runId,
        scenarioId,
        stepId,
        text: 'a valid user',
        status: opts.status || 'failed',
        durationMs: 20,
        endTime: 1035
    });
    if (opts.output) {
        store.applyEvent({
            type: 'output_appended',
            runId,
            scenarioId,
            text: opts.output
        });
    }
    store.applyEvent({
        type: 'scenario_finished',
        runId,
        scenarioId,
        status: opts.status || 'failed',
        durationMs: 40,
        endTime: 1050,
        error: (opts.status || 'failed') === 'failed' ? { message: 'Assertion failed' } : undefined
    });
    store.applyEvent({
        type: 'run_finished',
        runId,
        status: opts.status || 'failed',
        timestamp: 1060
    });
}

function makeSampleMetrics(): ProjectHealthMetrics {
    return {
        totalFiles: 1,
        totalFeatures: 1,
        totalScenarios: 2,
        totalBackgrounds: 0,
        totalSteps: 6,
        totalTags: 1,
        averageScenarioLength: 3,
        averageBackgroundLength: 0,
        largestFeatures: [{ uri: 'file:///ws/features/auth.feature', name: 'Auth', size: 6, line: 1 }],
        largestScenarios: [{ uri: 'file:///ws/features/auth.feature', line: 3, name: 'Login', size: 3 }],
        undefinedSteps: [],
        tagFrequencies: [{ name: '@smoke', count: 1, files: ['file:///ws/features/auth.feature'] }],
        stepAnalysis: {
            totalStepDefs: 2,
            unusedSteps: [],
            duplicatedSteps: [],
            ambiguousSteps: []
        },
        parseErrors: [],
        scores: {
            health: 90,
            maintainability: 95,
            complexity: 10,
            maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
            complexityPenalties: { scenarioLength: 0, largestScenario: 0, backgroundLength: 0, largestFeature: 0 }
        }
    };
}

suite('Webview State Persistence Across Navigation Audit Suite', () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
    });

    teardown(() => {
        sandbox.restore();
    });

    test('Normal success case: preserves run selection, active view, and filters across reopen without persisting sensitive logs or free-text queries', async () => {
        const memento = new InMemoryMemento();
        const store = new ExecutionResultStore();
        const symbolCache = new SymbolCache();
        const runner = {
            rerunTarget: async () => ({ executed: true }),
            debugTarget: async () => ({ executed: true })
        };

        const secretLog = 'Authorization: Bearer sk_live_SUPER_SECRET_TOKEN_999';
        recordCompletedRun(store, 'run-secret', { output: secretLog });

        const controller = new ExecutionInspectorController(store, symbolCache, runner, 10, undefined, memento);
        try {
            // Update active view, output toggle, and filters via webview messages
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'selectTab', tab: 'failures' });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'toggleOutput', showOutput: true });
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'syncUiState',
                uiState: {
                    mapFilter: 'failed',
                    mapViewMode: 'grid',
                    mapSort: 'slowest',
                    regressionsOnly: true,
                    outputScope: 'scenario',
                    outputSearch: 'sk_live_SUPER_SECRET_TOKEN_999',
                    mapSearch: 'sensitive_customer_id_42',
                    selectedStepId: 'run-secret-st-1'
                }
            });

            // Open, close, and reopen panel within the same session
            controller.open();
            assert.strictEqual(controller.isOpen(), true);
            assert.strictEqual(store.getSelection().tab, 'failures');
            assert.strictEqual(store.getSelection().showOutput, true);
            assert.strictEqual(controller.getUiState().mapFilter, 'failed');
            assert.strictEqual(controller.getUiState().mapViewMode, 'grid');
            assert.strictEqual(controller.getUiState().regressionsOnly, true);

            // Inspect persisted workspaceState payload for privacy guarantees
            const persisted = memento.get<unknown>(INSPECTOR_PERSISTED_STATE_KEY);
            assert.ok(persisted, 'Sanitized view preferences must be persisted in workspaceState');
            const serialized = JSON.stringify(persisted);
            assert.strictEqual(serialized.includes('sk_live_SUPER_SECRET_TOKEN_999'), false, 'Persisted state must never store sensitive log output or outputSearch');
            assert.strictEqual(serialized.includes('sensitive_customer_id_42'), false, 'Persisted state must never store free-text search queries');
            assert.strictEqual(serialized.includes('run-secret'), false, 'Persisted state must never store ephemeral in-memory run IDs');
            assert.strictEqual(serialized.includes('Authorization:'), false, 'Persisted state must never store raw log lines');
            assert.ok(serialized.includes('"tab":"failures"'));
            assert.ok(serialized.includes('"showOutput":true'));
            assert.ok(serialized.includes('"mapFilter":"failed"'));
            assert.ok(serialized.includes('"mapViewMode":"grid"'));
        } finally {
            controller.dispose();
            store.dispose();
            symbolCache.dispose();
        }
    });

    test('Window reload: fresh store and re-instantiated controller restore valid persisted view/filters with clean run-scoped defaults', async () => {
        const memento = new InMemoryMemento();
        const symbolCache = new SymbolCache();
        const runner = {
            rerunTarget: async () => ({ executed: true }),
            debugTarget: async () => ({ executed: true })
        };

        // Session 1 saves user preferences
        const store1 = new ExecutionResultStore();
        const controller1 = new ExecutionInspectorController(store1, symbolCache, runner, 10, undefined, memento);
        await controller1.handleWebviewMessage({ protocolVersion: 1, type: 'selectTab', tab: 'timeline' });
        await controller1.handleWebviewMessage({ protocolVersion: 1, type: 'toggleOutput', showOutput: true });
        await controller1.handleWebviewMessage({
            protocolVersion: 1,
            type: 'syncUiState',
            uiState: {
                timelineSort: 'slowest',
                timelineStatusFilter: 'failed',
                outlineStatusFilter: 'passed',
                perfView: 'steps',
                outputSearch: 'ephemeral-search'
            }
        });
        controller1.dispose();
        store1.dispose();

        // Session 2 (simulated window reload: brand new empty store, same workspaceState)
        const store2 = new ExecutionResultStore();
        const controller2 = new ExecutionInspectorController(store2, symbolCache, runner, 10, undefined, memento);
        try {
            assert.strictEqual(store2.getSelection().tab, 'timeline', 'Active tab should restore across reload');
            assert.strictEqual(store2.getSelection().showOutput, true, 'Output drawer preference should restore across reload');
            const restoredUi = controller2.getUiState();
            assert.strictEqual(restoredUi.timelineSort, 'slowest');
            assert.strictEqual(restoredUi.timelineStatusFilter, 'failed');
            assert.strictEqual(restoredUi.outlineStatusFilter, 'passed');
            assert.strictEqual(restoredUi.perfView, 'steps');
            // Ephemeral run-scoped fields start clean after reload
            assert.strictEqual(restoredUi.outputSearch, '');
            assert.strictEqual(restoredUi.selectedStepId, undefined);
            assert.strictEqual(restoredUi.failureClusterId, 'all');
        } finally {
            controller2.dispose();
            store2.dispose();
            symbolCache.dispose();
        }
    });

    test('Evicted run: resets stale run/step/cluster/outputSearch references while preserving stable view preferences', async () => {
        const memento = new InMemoryMemento();
        const store = new ExecutionResultStore({ maxCompletedRuns: 1 });
        const symbolCache = new SymbolCache();
        const runner = {
            rerunTarget: async () => ({ executed: true }),
            debugTarget: async () => ({ executed: true })
        };
        const infoStub = sandbox.stub(vscode.window, 'showInformationMessage').resolves(undefined);

        recordCompletedRun(store, 'run-old', { name: 'Old Run' });
        const controller = new ExecutionInspectorController(store, symbolCache, runner, 10, undefined, memento);
        try {
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'syncUiState',
                uiState: {
                    mapFilter: 'failed',
                    mapViewMode: 'list',
                    selectedStepId: 'run-old-st-1',
                    failureClusterId: 'cluster-old',
                    outputSearch: 'old error text'
                }
            });
            assert.strictEqual(controller.getUiState().selectedStepId, 'run-old-st-1');

            // Recording a second run evicts run-old (maxCompletedRuns = 1)
            recordCompletedRun(store, 'run-new', { name: 'New Run', status: 'passed' });
            assert.strictEqual(store.getRun('run-old'), undefined, 'run-old should be evicted');

            // Run-bound stale UI fields are reset while stable preferences stay intact
            const reconciled = controller.getUiState();
            assert.strictEqual(reconciled.selectedStepId, undefined, 'Stale step ID from evicted run must be cleared');
            assert.strictEqual(reconciled.failureClusterId, 'all', 'Stale failure cluster from evicted run must reset');
            assert.strictEqual(reconciled.outputSearch, '', 'Stale output search from evicted run must reset');
            assert.strictEqual(reconciled.mapFilter, 'failed', 'User mapFilter preference must be preserved');
            assert.strictEqual(reconciled.mapViewMode, 'list', 'User mapViewMode preference must be preserved');

            // Attempting to select evicted run falls back cleanly to latest run with informative notice
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'selectRun', runId: 'run-old' });
            assert.strictEqual(store.getSelectedRun()?.id, 'run-new');
            assert.ok(infoStub.calledOnce, 'Selecting an evicted run should notify the user cleanly');
        } finally {
            controller.dispose();
            store.dispose();
            symbolCache.dispose();
        }
    });

    test('Changed workspace: state from Workspace A never leaks into Workspace B in Inspector or Project Health Dashboard', () => {
        const sigA = computeWorkspaceStateSignature(['file:///workspace-a']);
        const sigB = computeWorkspaceStateSignature(['file:///workspace-b']);
        assert.notStrictEqual(sigA, sigB);
        assert.strictEqual(sigA.includes('workspace-a'), false, 'Workspace signature must be hashed rather than exposing raw paths');

        const savedForA = buildPersistedInspectorViewState(
            sigA,
            { tab: 'failures', showOutput: true },
            { ...createDefaultInspectorUiState(), mapFilter: 'failed', regressionsOnly: true }
        );

        // Restoring inside Workspace A succeeds
        const restoredInA = parsePersistedInspectorViewState(savedForA, sigA);
        assert.ok(restoredInA);
        assert.strictEqual(restoredInA?.tab, 'failures');
        assert.strictEqual(restoredInA?.uiPreferences.mapFilter, 'failed');

        // Restoring inside Workspace B rejects Workspace A's state cleanly
        const restoredInB = parsePersistedInspectorViewState(savedForA, sigB);
        assert.strictEqual(restoredInB, undefined, 'State from Workspace A must not restore in Workspace B');

        // Project Health Dashboard embeds workspaceSignature and validates it in restoreDashboardViewState()
        const dashHtmlA = getDashboardHtml(makeSampleMetrics(), [], '1.8.9', [], 0, {
            cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
            workspaceSignature: sigA
        });
        assert.ok(dashHtmlA.includes(`const DASHBOARD_WORKSPACE_SIGNATURE = "${sigA}";`));
        assert.ok(dashHtmlA.includes('saved.workspaceSignature !== DASHBOARD_WORKSPACE_SIGNATURE'));
        assert.ok(dashHtmlA.includes('vscode.setState(undefined)'));
    });

    test('Failure paths: corrupted persisted payloads, wrong versions, throwing storage, and missing runs degrade safely without inconsistent state', async () => {
        const sig = getCurrentWorkspaceStateSignature();

        // Corrupted / invalid payloads return undefined without throwing
        assert.strictEqual(parsePersistedInspectorViewState(null, sig), undefined);
        assert.strictEqual(parsePersistedInspectorViewState('corrupt', sig), undefined);
        assert.strictEqual(parsePersistedInspectorViewState([], sig), undefined);
        assert.strictEqual(parsePersistedInspectorViewState({ version: 999, workspaceSignature: sig }, sig), undefined);
        assert.strictEqual(
            parsePersistedInspectorViewState({ version: INSPECTOR_PERSISTED_STATE_VERSION, workspaceSignature: 'wrong' }, sig),
            undefined
        );

        // Invalid enum values inside valid version+signature fall back cleanly to safe defaults
        const sanitized = parsePersistedInspectorViewState({
            version: INSPECTOR_PERSISTED_STATE_VERSION,
            workspaceSignature: sig,
            tab: 'evil-tab',
            showOutput: 'yes',
            uiPreferences: {
                mapFilter: 'invalid-filter',
                mapViewMode: 'invalid-mode',
                regressionsOnly: 'nope'
            }
        }, sig);
        assert.ok(sanitized);
        assert.strictEqual(sanitized?.tab, 'overview');
        assert.strictEqual(sanitized?.showOutput, false);
        assert.strictEqual(sanitized?.uiPreferences.mapFilter, 'all');
        assert.strictEqual(sanitized?.uiPreferences.mapViewMode, 'auto');
        assert.strictEqual(sanitized?.uiPreferences.regressionsOnly, false);

        // Reconciling when no run exists resets all run-bound fields cleanly
        const noRunUi = reconcileInspectorUiStateForRun(
            { ...createDefaultInspectorUiState(), selectedStepId: 'stale', failureClusterId: 'c1', outputSearch: 'secret' },
            'run-1',
            undefined
        );
        assert.strictEqual(noRunUi.selectedStepId, undefined);
        assert.strictEqual(noRunUi.failureClusterId, 'all');
        assert.strictEqual(noRunUi.outputSearch, '');

        // Throwing Memento never crashes load/save or controller navigation
        const throwingMemento: vscode.Memento = {
            get: () => { throw new Error('disk read failure'); },
            update: async () => { throw new Error('disk write failure'); },
            keys: () => []
        };
        assert.strictEqual(loadPersistedInspectorState(throwingMemento, sig), undefined);
        assert.strictEqual(await savePersistedInspectorState(throwingMemento, sanitized), false);

        const store = new ExecutionResultStore();
        const symbolCache = new SymbolCache();
        const controller = new ExecutionInspectorController(
            store,
            symbolCache,
            { rerunTarget: async () => ({ executed: true }), debugTarget: async () => ({ executed: true }) },
            10,
            undefined,
            throwingMemento
        );
        try {
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'selectTab', tab: 'failures' });
            assert.strictEqual(store.getSelection().tab, 'failures', 'In-memory navigation must stay consistent even if workspaceState storage fails');
        } finally {
            controller.dispose();
            store.dispose();
            symbolCache.dispose();
        }
    });

    test('Persists Inspector collapsedSections and space-separated Dashboard anti-pattern filter titles safely', () => {
        const sig = computeWorkspaceStateSignature(['file:///workspace/demo']);

        // Inspector collapsedSections persists and sanitizes invalid types
        const built = buildPersistedInspectorViewState(
            sig,
            { tab: 'overview', showOutput: false },
            {
                ...createDefaultInspectorUiState(),
                collapsedSections: { map: true, failed: false, features: true, perf: false }
            }
        );
        const restored = parsePersistedInspectorViewState(built, sig);
        assert.ok(restored);
        assert.deepStrictEqual(restored?.uiPreferences.collapsedSections, {
            map: true,
            failed: false,
            features: true,
            perf: false
        });

        // Message validator accepts valid collapsedSections booleans and ignores invalid entries
        const { validateInspectorMessage } = require('../../executionInspector/webview/messageValidation');
        const validSync = validateInspectorMessage({
            protocolVersion: 1,
            type: 'syncUiState',
            uiState: { collapsedSections: { map: true, perf: true, extra: true } }
        });
        assert.ok(validSync && validSync.type === 'syncUiState');
        assert.deepStrictEqual(validSync.uiState.collapsedSections, { map: true, perf: true });

        // Dashboard space-separated anti-pattern titles survive messaging and state persistence while rejecting hostile input
        const { validateHealthDashboardMessage } = require('../../webview/healthDashboardMessaging');
        const { buildPersistedHealthDashboardViewState, parsePersistedHealthDashboardViewState } = require('../../webview/statePersistence');
        const validDashMsg = validateHealthDashboardMessage({
            command: 'saveViewState',
            expandedPanels: ['scenarios'],
            activeFilterType: 'Undefined Steps'
        }, { validateUri: () => undefined });
        assert.ok(validDashMsg && validDashMsg.command === 'saveViewState');
        assert.strictEqual(validDashMsg.activeFilterType, 'Undefined Steps');

        const persistedDash = buildPersistedHealthDashboardViewState(
            sig,
            ['scenarios'],
            'Excessive Tags on Feature'
        );
        const parsedDash = parsePersistedHealthDashboardViewState(persistedDash, sig);
        assert.strictEqual(parsedDash?.activeFilterType, 'Excessive Tags on Feature');

        const hostileDashMsg = validateHealthDashboardMessage({
            command: 'saveViewState',
            expandedPanels: [],
            activeFilterType: '<script>alert(1)</script>'
        }, { validateUri: () => undefined });
        assert.strictEqual(hostileDashMsg, undefined, 'Hostile Dashboard filter payload must be rejected');
    });
});
