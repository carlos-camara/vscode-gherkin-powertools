import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ExecutionResultStore } from '../../executionInspector/store';
import { ExecutionInspectorController } from '../../executionInspector/webview/controller';
import { GherkinExecutionSidebar } from '../../executionInspector/sidebarProvider';
import { createDefaultCapabilities, isTerminalRunStatus, isTerminalScenarioStatus } from '../../executionInspector/models';
import { SymbolCache } from '../../cache';
import { ConfigurationService } from '../../configuration';
import { GherkinTestController } from '../../testController';
import {
    clearAllExecutionReservations,
    clearWorkspaceSessionArgs,
    disposeAllActiveExecutions,
    getExecutionResourceCounts,
    getSessionExecutionArgs,
    setSessionExecutionArgs
} from '../../execution';
import { ResourceIdentity } from '../../utils/resourceIdentity';

interface MockWebviewTracker {
    activePanelListeners: number;
    panelsCreated: number;
    panelsDisposed: number;
    lastPanel: { dispose: () => void; webview: { html: string; postMessage: (msg: unknown) => Promise<boolean> } } | undefined;
}

function installWebviewPanelStub(options?: {
    throwOnHtmlSetOnce?: boolean;
    rejectPostMessage?: boolean;
}): { tracker: MockWebviewTracker; restore: () => void } {
    const tracker: MockWebviewTracker = {
        activePanelListeners: 0,
        panelsCreated: 0,
        panelsDisposed: 0,
        lastPanel: undefined
    };

    let shouldThrowHtml = Boolean(options?.throwOnHtmlSetOnce);
    const origCreateWebviewPanel = vscode.window.createWebviewPanel;

    (vscode.window as unknown as Record<string, unknown>).createWebviewPanel = () => {
        tracker.panelsCreated++;
        const onDidDisposeEmitter = new vscode.EventEmitter<void>();
        const onDidViewStateEmitter = new vscode.EventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>();
        const onDidReceiveEmitter = new vscode.EventEmitter<unknown>();
        let disposed = false;
        let htmlValue = '';

        const trackEvent = <T>(emitter: vscode.EventEmitter<T>): vscode.Event<T> => {
            return (listener: (e: T) => unknown, thisArgs?: unknown, disposables?: vscode.Disposable[]) => {
                tracker.activePanelListeners++;
                const sub = emitter.event(listener, thisArgs, disposables);
                let removed = false;
                return {
                    dispose: () => {
                        if (!removed) {
                            removed = true;
                            tracker.activePanelListeners--;
                            sub.dispose();
                        }
                    }
                };
            };
        };

        const webview = {
            get html(): string {
                return htmlValue;
            },
            set html(value: string) {
                if (shouldThrowHtml) {
                    shouldThrowHtml = false;
                    throw new Error('Simulated webview HTML initialization failure');
                }
                htmlValue = value;
            },
            cspSource: 'vscode-resource:',
            postMessage: async () => {
                if (options?.rejectPostMessage) {
                    throw new Error('Simulated postMessage failure');
                }
                return !disposed;
            },
            onDidReceiveMessage: trackEvent(onDidReceiveEmitter)
        };

        const panel = {
            visible: true,
            active: true,
            viewColumn: vscode.ViewColumn.One,
            webview,
            onDidDispose: trackEvent(onDidDisposeEmitter),
            onDidChangeViewState: trackEvent(onDidViewStateEmitter),
            reveal: () => {},
            dispose: () => {
                if (disposed) {
                    return;
                }
                disposed = true;
                tracker.panelsDisposed++;
                onDidDisposeEmitter.fire();
                onDidDisposeEmitter.dispose();
                onDidViewStateEmitter.dispose();
                onDidReceiveEmitter.dispose();
                htmlValue = '';
            }
        };

        tracker.lastPanel = panel;
        return panel;
    };

    return {
        tracker,
        restore: () => {
            (vscode.window as unknown as Record<string, unknown>).createWebviewPanel = origCreateWebviewPanel;
        }
    };
}

function populateSyntheticRun(
    store: ExecutionResultStore,
    runId: string,
    workspaceId: string,
    options?: {
        scenarios?: number;
        stepsPerScenario?: number;
        logChunk?: string;
        failFirst?: boolean;
    }
): void {
    const scenarios = options?.scenarios ?? 6;
    const stepsPerScenario = options?.stepsPerScenario ?? 3;
    const logChunk = options?.logChunk ?? '';
    const start = Date.now();
    const featureUri = `${workspaceId}/features/recovery.feature`;

    store.applyEvent({
        type: 'run_started',
        runId,
        name: `Run ${runId}`,
        framework: 'behave',
        mode: 'run',
        workspaceId,
        capabilities: createDefaultCapabilities(),
        totalSelected: scenarios,
        timestamp: start
    });

    for (let s = 0; s < scenarios; s++) {
        const scenarioId = `${runId}:sc:${s}`;
        const shouldFail = Boolean(options?.failFirst && s === 0);
        store.applyEvent({
            type: 'scenario_started',
            runId,
            scenarioId,
            testItemId: `${featureUri}::sc_${s}`,
            featureId: featureUri,
            featureName: 'Recovery Feature',
            featureUri,
            scenarioName: `Scenario ${s}`,
            isOutlineExample: false,
            line: 2 + s * 5,
            timestamp: start + s * 2
        });

        for (let k = 0; k < stepsPerScenario; k++) {
            const stepId = `${scenarioId}:st:${k}`;
            const stepText = `step ${k}`;
            store.applyEvent({
                type: 'step_started',
                runId,
                scenarioId,
                stepId,
                index: k,
                keyword: k === 0 ? 'Given' : 'Then',
                text: stepText,
                location: { uri: featureUri, line: 3 + s * 5 + k },
                timestamp: start + s * 2 + k
            });

            if (logChunk.length > 0) {
                store.applyEvent({
                    type: 'output_appended',
                    runId,
                    scenarioId,
                    text: logChunk
                });
            }

            const isFailStep = shouldFail && k === stepsPerScenario - 1;
            store.applyEvent({
                type: 'step_finished',
                runId,
                scenarioId,
                stepId,
                index: k,
                keyword: k === 0 ? 'Given' : 'Then',
                text: stepText,
                status: isFailStep ? 'failed' : 'passed',
                durationMs: 2,
                output: logChunk.length > 0 ? logChunk.slice(0, Math.min(logChunk.length, 4096)) : undefined,
                error: isFailStep ? { message: `AssertionError in ${runId}`, exceptionType: 'AssertionError' } : undefined,
                endTime: start + s * 2 + k + 1
            });
        }

        store.applyEvent({
            type: 'scenario_finished',
            runId,
            scenarioId,
            status: shouldFail ? 'failed' : 'passed',
            durationMs: 6,
            endTime: start + s * 2 + stepsPerScenario + 1
        });
    }

    store.applyEvent({
        type: 'run_finished',
        runId,
        status: options?.failFirst ? 'failed' : 'passed',
        timestamp: start + scenarios * 4
    });
}

suite('Memory Recovery After Repeated Executions Test Suite', () => {
    const mockSymbolCache = { getStepDefinitions: async () => [] } as unknown as SymbolCache;
    const mockRunner = {
        rerunTarget: async () => ({ executed: true }),
        rerunTargets: async () => ({ executed: true, resolvedCount: 1, skippedCount: 0 }),
        debugTarget: async () => ({ executed: true }),
        rerunRun: async () => ({ executed: true })
    };

    teardown(() => {
        clearAllExecutionReservations();
    });

    test('Normal success case: 25 repeated execution + Inspector open/close cycles keep history bounded with zero leaked listeners or map orphans', () => {
        const { tracker, restore } = installWebviewPanelStub();
        const origCreateTreeView = vscode.window.createTreeView;
        (vscode.window as unknown as Record<string, unknown>).createTreeView = () => ({
            visible: false,
            badge: undefined,
            onDidChangeVisibility: () => ({ dispose: () => {} }),
            dispose: () => {}
        });

        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const sidebar = new GherkinExecutionSidebar(store, 20);
        const controller = new ExecutionInspectorController(store, mockSymbolCache, mockRunner, 20, sidebar);

        try {
            const wsId = 'file:///mem-recovery/ws-normal';
            for (let i = 0; i < 25; i++) {
                const runId = `normal-run-${i}`;
                populateSyntheticRun(store, runId, wsId, {
                    scenarios: 10,
                    stepsPerScenario: 3,
                    logChunk: `log line for cycle ${i}\n`,
                    failFirst: i % 5 === 0
                });
                controller.open({ tab: i % 3 === 0 ? 'overview' : i % 3 === 1 ? 'timeline' : 'failures' });
                assert.strictEqual(controller.isOpen(), true);
                tracker.lastPanel?.dispose();
                tracker.lastPanel = undefined;
                assert.strictEqual(controller.isOpen(), false);
            }

            const storeCounts = store.getInternalResourceCounts();
            const budget = store.getMemoryBudgetSnapshot();
            const ctrlCounts = controller.getLifecycleResourceCounts();

            assert.strictEqual(storeCounts.runsById, 5, 'Expected history window capped at maxCompletedRuns (5)');
            assert.strictEqual(storeCounts.runOrder, 5);
            assert.strictEqual(storeCounts.scenarioIndexByRun, 5, 'scenarioIndexByRun must not retain evicted runs');
            assert.strictEqual(storeCounts.scenarioByTestItemId, 5, 'scenarioByTestItemId must not retain evicted runs');
            assert.ok(storeCounts.lastSelectionByRun <= 5, 'lastSelectionByRun must not retain evicted runs');
            assert.strictEqual(storeCounts.evictedCompletedRuns, 20);
            assert.strictEqual(
                storeCounts.approxRetainedBytes,
                budget.retainedBytes,
                'approxRetainedBytes must stay synchronized after pruneCompletedRuns without drift'
            );
            assert.strictEqual(
                storeCounts.approxRetainedRecords,
                budget.retainedRecords,
                'approxRetainedRecords must stay synchronized after pruneCompletedRuns without drift'
            );
            assert.ok(budget.retainedBytes <= budget.maxTotalRetainedBytes);

            assert.strictEqual(tracker.panelsCreated, 25);
            assert.strictEqual(tracker.panelsDisposed, 25);
            assert.strictEqual(tracker.activePanelListeners, 0, 'Zero panel listeners should remain after close cycles');
            assert.strictEqual(ctrlCounts.panelDisposables, 0);
            assert.strictEqual(ctrlCounts.hasUpdateTimer, false);
            assert.strictEqual(ctrlCounts.hasPendingOutputPatch, false);

            // Clearing retained history must reclaim all remaining store maps to baseline zero
            const cleared = store.clearCompletedHistory();
            assert.strictEqual(cleared, 5);
            const afterClear = store.getInternalResourceCounts();
            assert.strictEqual(afterClear.runsById, 0);
            assert.strictEqual(afterClear.runOrder, 0);
            assert.strictEqual(afterClear.scenarioIndexByRun, 0);
            assert.strictEqual(afterClear.scenarioByTestItemId, 0);
            assert.strictEqual(afterClear.lastSelectionByRun, 0);
            assert.strictEqual(afterClear.approxRetainedBytes, 0);
            assert.strictEqual(afterClear.approxRetainedRecords, 0);
        } finally {
            controller.dispose();
            sidebar.dispose();
            store.dispose();
            restore();
            (vscode.window as unknown as Record<string, unknown>).createTreeView = origCreateTreeView;
        }
    });

    test('Cancel loops: 15 repeated cancellation runs in GherkinTestController leak zero execution handles, timers, decorations, or active runs', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-cancel-loop-'));
        const featureUri = vscode.Uri.file(path.join(tmpDir, 'cancel_loop.feature'));
        fs.writeFileSync(
            featureUri.fsPath,
            [
                'Feature: Cancel Loop Recovery',
                '  Scenario: First scenario',
                '    Given step one',
                '  Scenario: Second scenario',
                '    Given step two'
            ].join('\n'),
            'utf8'
        );

        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const diag = vscode.languages.createDiagnosticCollection('mem-recovery-cancel');
        const configService = new ConfigurationService(diag, { load: async () => null });
        const uniqueId = `gherkin-mem-cancel-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const testController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const originalGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        (vscode.workspace as unknown as Record<string, unknown>).getWorkspaceFolder = () => ({
            uri: vscode.Uri.file(tmpDir),
            name: 'cancel-loop-ws',
            index: 0
        });
        const { EventEmitter } = require('events');

        try {
            const priv = testController as unknown as {
                controller: vscode.TestController;
                getOrCreateFile: (uri: vscode.Uri) => vscode.TestItem;
                parseTestsInFileContents: (item: vscode.TestItem) => Promise<void>;
                runHandler: (req: vscode.TestRunRequest, token: vscode.CancellationToken, mode: 'run' | 'debug') => Promise<void>;
            };

            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);

            const origCreateRun = priv.controller.createTestRun;
            priv.controller.createTestRun = (req: vscode.TestRunRequest) => {
                const run = origCreateRun.call(priv.controller, req);
                run.passed = () => {};
                run.failed = () => {};
                run.errored = () => {};
                run.skipped = () => {};
                run.end = () => {};
                return run;
            };

            for (let i = 0; i < 15; i++) {
                const cts = new vscode.CancellationTokenSource();
                cp.spawn = () => {
                    const child = new EventEmitter();
                    child.stdout = new EventEmitter();
                    child.stderr = new EventEmitter();
                    child.kill = () => {
                        child.stdout.emit(
                            'data',
                            Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":3,"keyword":"Given","name":"step one","status":"failed","duration":0.01}}\n')
                        );
                        child.emit('close', 1);
                    };
                    setTimeout(() => {
                        child.stdout.emit(
                            'data',
                            Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":2,"name":"First scenario"}}\n')
                        );
                        child.stdout.emit(
                            'data',
                            Buffer.from('##VSCODE_BEHAVE_EVENT:{"event":"step_start","data":{"line":3,"keyword":"Given","name":"step one"}}\n')
                        );
                        cts.cancel();
                    }, 5);
                    return child;
                };

                await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts.token, 'run');
                cts.dispose();
            }

            const execCounts = getExecutionResourceCounts();
            const tcCounts = testController.getInternalResourceCounts();
            const storeCounts = store.getInternalResourceCounts();

            assert.strictEqual(execCounts.activeExecutions, 0, 'No active execution handles may leak after cancel loops');
            assert.strictEqual(execCounts.reservationTokens, 0, 'No reservation tokens may leak after cancel loops');
            assert.strictEqual(execCounts.reservationMeta, 0, 'No reservation metadata may leak after cancel loops');
            assert.strictEqual(tcCounts.activeStepByUri, 0, 'Active step decorations must clear on every cancelled run');
            assert.strictEqual(tcCounts.activeCancellationSources, 0, 'No internal CancellationTokenSource may leak');
            assert.strictEqual(storeCounts.runsById, 5, 'Store history must remain bounded at maxCompletedRuns');
            assert.strictEqual(storeCounts.scenarioIndexByRun, 5);
            assert.strictEqual(storeCounts.scenarioByTestItemId, 5);
            assert.strictEqual(storeCounts.evictedCompletedRuns, 10);

            for (const run of store.getAllRuns()) {
                assert.strictEqual(run.status, 'cancelled', 'Retained cancelled runs must stay in terminal cancelled state');
                assert.strictEqual(isTerminalRunStatus(run.status), true);
                assert.strictEqual(run.scenarios.every(sc => isTerminalScenarioStatus(sc.status)), true);
            }
        } finally {
            (vscode.workspace as unknown as Record<string, unknown>).getWorkspaceFolder = originalGetWorkspaceFolder;
            cp.spawn = originalSpawn;
            testController.dispose();
            store.dispose();
            diag.dispose();
            for (const sub of mockCtx.subscriptions) {
                try { sub.dispose(); } catch { /* ignore */ }
            }
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('Huge logs: 20 high-volume runs remain strictly within aggregate memory budget and recover completely on clear', () => {
        const store = new ExecutionResultStore({
            maxCompletedRuns: 5,
            maxRunOutputChars: 64 * 1024,
            maxScenarioOutputChars: 16 * 1024,
            maxStepOutputChars: 4 * 1024,
            maxTotalRetainedBytes: 256 * 1024,
            maxTotalRetainedRecords: 2000
        });

        try {
            const hugeChunk = 'L'.repeat(32 * 1024) + '\n';
            for (let i = 0; i < 20; i++) {
                populateSyntheticRun(store, `huge-${i}`, 'file:///mem-recovery/ws-huge', {
                    scenarios: 8,
                    stepsPerScenario: 3,
                    logChunk: hugeChunk,
                    failFirst: true
                });

                const snap = store.getMemoryBudgetSnapshot();
                assert.ok(
                    snap.retainedBytes <= snap.maxTotalRetainedBytes,
                    `Retained bytes (${snap.retainedBytes}) exceeded budget (${snap.maxTotalRetainedBytes}) on run ${i}`
                );
                assert.ok(
                    snap.retainedRecords <= snap.maxTotalRetainedRecords,
                    `Retained records (${snap.retainedRecords}) exceeded cap (${snap.maxTotalRetainedRecords}) on run ${i}`
                );
            }

            const counts = store.getInternalResourceCounts();
            const budget = store.getMemoryBudgetSnapshot();
            assert.ok(counts.runsById >= 1 && counts.runsById <= 5);
            assert.strictEqual(counts.scenarioIndexByRun, counts.runsById);
            assert.strictEqual(counts.scenarioByTestItemId, counts.runsById);
            assert.ok(counts.lastSelectionByRun <= counts.runsById);
            assert.ok(budget.evictedCompletedRuns >= 15, 'Older huge-log runs must be evicted deterministically');
            assert.ok(
                store.getAllRuns().some(r => r.outputTruncated || r.memoryTrimmed),
                'Truncation or trimming indicator must remain visible under huge log pressure'
            );
            // Failing scenario error details remain preserved on retained runs
            const latest = store.getLatestRun();
            assert.ok(latest?.scenarios[0]?.error?.message.includes('AssertionError'));

            store.clearCompletedHistory();
            const cleared = store.getInternalResourceCounts();
            assert.strictEqual(cleared.runsById, 0);
            assert.strictEqual(cleared.approxRetainedBytes, 0);
            assert.strictEqual(cleared.approxRetainedRecords, 0);
        } finally {
            store.dispose();
        }
    });

    test('Workspace removal: purges store runs, stale Inspector references, TestController origin items, and session args only for the removed root', async () => {
        const tmpRootA = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-ws-rem-a-'));
        const tmpRootB = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-ws-rem-b-'));
        const wsAUri = vscode.Uri.file(tmpRootA);
        const wsBUri = vscode.Uri.file(tmpRootB);
        const wsAId = ResourceIdentity.getCanonicalUriString(wsAUri);
        const wsBId = ResourceIdentity.getCanonicalUriString(wsBUri);

        const featAUri = vscode.Uri.file(path.join(tmpRootA, 'a.feature'));
        const featBUri = vscode.Uri.file(path.join(tmpRootB, 'b.feature'));
        fs.writeFileSync(featAUri.fsPath, 'Feature: Root A\n  Scenario: S1\n    Given a\n', 'utf8');
        fs.writeFileSync(featBUri.fsPath, 'Feature: Root B\n  Scenario: S2\n    Given b\n', 'utf8');

        const { restore } = installWebviewPanelStub();
        const store = new ExecutionResultStore({ maxCompletedRuns: 10 });
        const controller = new ExecutionInspectorController(store, mockSymbolCache, mockRunner, 20);
        const diag = vscode.languages.createDiagnosticCollection('mem-recovery-ws');
        const configService = new ConfigurationService(diag, { load: async () => null });
        const uniqueId = `gherkin-mem-ws-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const testController = new GherkinTestController(mockCtx, configService, uniqueId, store);

        try {
            // Seed runs for both workspaces
            populateSyntheticRun(store, 'wsA-run-1', wsAId, { scenarios: 4, stepsPerScenario: 2, logChunk: 'A1\n' });
            populateSyntheticRun(store, 'wsA-run-2', wsAId, { scenarios: 4, stepsPerScenario: 2, logChunk: 'A2\n' });
            populateSyntheticRun(store, 'wsB-run-1', wsBId, { scenarios: 4, stepsPerScenario: 2, logChunk: 'B1\n' });

            // Point Inspector comparison/selection to wsA before removing wsA
            store.selectRun('wsA-run-2');
            (controller as unknown as { compareRunId?: string }).compareRunId = 'wsA-run-1';

            // Seed session args and TestController items/origin items for both roots
            setSessionExecutionArgs(wsAUri, ['--tags=@a'], 'behave', { uri: wsAUri, name: 'wsA', index: 0 });
            setSessionExecutionArgs(wsBUri, ['--tags=@b'], 'behave', { uri: wsBUri, name: 'wsB', index: 1 });

            const priv = testController as unknown as {
                getOrCreateFile: (uri: vscode.Uri) => vscode.TestItem;
                parseTestsInFileContents: (item: vscode.TestItem) => Promise<void>;
                runOriginItems: Map<string, { targets: ReadonlyArray<{ uri: vscode.Uri; line?: number }>; excludedIds: ReadonlySet<string> }>;
            };
            await priv.parseTestsInFileContents(priv.getOrCreateFile(featAUri));
            await priv.parseTestsInFileContents(priv.getOrCreateFile(featBUri));
            priv.runOriginItems.set('wsA-run-1', { targets: [{ uri: featAUri, line: 2 }], excludedIds: new Set() });
            priv.runOriginItems.set('wsB-run-1', { targets: [{ uri: featBUri, line: 2 }], excludedIds: new Set() });

            // Remove Workspace A
            const removedRuns = store.removeWorkspaceFolder(wsAUri);
            testController.removeWorkspaceFolder(wsAUri);
            clearWorkspaceSessionArgs(wsAUri);

            assert.strictEqual(removedRuns, 2, 'Both runs belonging to Workspace A must be removed');
            assert.strictEqual(store.getAllRuns().length, 1);
            assert.strictEqual(store.getAllRuns()[0].id, 'wsB-run-1', 'Workspace B runs must remain intact');
            assert.strictEqual(store.getSelection().runId, 'wsB-run-1', 'Store selection must recover to remaining workspace run');
            assert.strictEqual(
                controller.getLifecycleResourceCounts().hasCompareRunId,
                false,
                'Inspector must drop stale compareRunId pointing to removed workspace'
            );
            assert.strictEqual(getSessionExecutionArgs(wsAUri, 'behave', { uri: wsAUri, name: 'wsA', index: 0 }), undefined);
            assert.deepStrictEqual(getSessionExecutionArgs(wsBUri, 'behave', { uri: wsBUri, name: 'wsB', index: 1 }), ['--tags=@b']);

            const tcAfterA = testController.getInternalResourceCounts();
            assert.strictEqual(tcAfterA.testItems, 1, 'Only Workspace B test file should remain');
            assert.strictEqual(tcAfterA.runOriginItems, 1, 'Workspace A runOriginItems must be purged');

            // Remove Workspace B -> complete recovery to zero
            assert.strictEqual(store.removeWorkspaceFolder(wsBUri), 1);
            testController.removeWorkspaceFolder(wsBUri);
            clearWorkspaceSessionArgs(wsBUri);

            const storeAfterB = store.getInternalResourceCounts();
            assert.strictEqual(storeAfterB.runsById, 0);
            assert.strictEqual(storeAfterB.approxRetainedBytes, 0);
            assert.strictEqual(store.getSelection().runId, undefined);
            assert.strictEqual(testController.getInternalResourceCounts().testItems, 0);
            assert.strictEqual(testController.getInternalResourceCounts().runOriginItems, 0);
        } finally {
            controller.dispose();
            testController.dispose();
            store.dispose();
            diag.dispose();
            disposeAllActiveExecutions();
            restore();
            for (const sub of mockCtx.subscriptions) {
                try { sub.dispose(); } catch { /* ignore */ }
            }
            fs.rmSync(tmpRootA, { recursive: true, force: true });
            fs.rmSync(tmpRootB, { recursive: true, force: true });
        }
    });

    test('Failure paths: panel init failure, rejected postMessage, and post-dispose calls leave consistent state without leaked panels or listeners', async () => {
        const { tracker, restore } = installWebviewPanelStub({
            throwOnHtmlSetOnce: true,
            rejectPostMessage: true
        });

        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const controller = new ExecutionInspectorController(store, mockSymbolCache, mockRunner, 10);

        try {
            populateSyntheticRun(store, 'fail-path-1', 'file:///mem-recovery/ws-fail', { scenarios: 3, stepsPerScenario: 2 });

            // 1. First open() fails during webview HTML setup -> must dispose panel and leave zero leaked state
            assert.throws(() => controller.open({ tab: 'overview' }), /Simulated webview HTML initialization failure/);
            assert.strictEqual(controller.isOpen(), false, 'Panel reference must be cleared after init failure');
            assert.strictEqual(tracker.panelsCreated, 1);
            assert.strictEqual(tracker.panelsDisposed, 1, 'Failed panel must be disposed immediately');
            assert.strictEqual(tracker.activePanelListeners, 0);
            assert.strictEqual(controller.getLifecycleResourceCounts().panelDisposables, 0);

            // 2. Subsequent open() succeeds cleanly even when postMessage rejects
            controller.open({ tab: 'overview' });
            assert.strictEqual(controller.isOpen(), true);
            populateSyntheticRun(store, 'fail-path-2', 'file:///mem-recovery/ws-fail', { scenarios: 3, stepsPerScenario: 2 });
            await new Promise(resolve => setTimeout(resolve, 40));

            // Closing panel cleanly releases all panel disposables and timers
            tracker.lastPanel?.dispose();
            tracker.lastPanel = undefined;
            assert.strictEqual(controller.isOpen(), false);
            assert.strictEqual(tracker.activePanelListeners, 0);
            assert.strictEqual(controller.getLifecycleResourceCounts().panelDisposables, 0);
            assert.strictEqual(controller.getLifecycleResourceCounts().hasUpdateTimer, false);

            // 3. Disposing controller and store clears selection and rejects further mutations safely
            controller.dispose();
            store.dispose();
            controller.open({ tab: 'overview' }); // no-op after dispose
            populateSyntheticRun(store, 'post-dispose-run', 'file:///mem-recovery/ws-fail'); // no-op after dispose
            assert.strictEqual(store.removeWorkspaceFolder('file:///mem-recovery/ws-fail'), 0);

            const finalStore = store.getInternalResourceCounts();
            const finalCtrl = controller.getLifecycleResourceCounts();
            assert.strictEqual(finalStore.disposed, true);
            assert.strictEqual(finalStore.runsById, 0);
            assert.strictEqual(finalStore.approxRetainedBytes, 0);
            assert.strictEqual(store.getSelection().runId, undefined);
            assert.strictEqual(finalCtrl.disposed, true);
            assert.strictEqual(finalCtrl.isOpen, false);
            assert.strictEqual(finalCtrl.controllerDisposables, 0);
            assert.strictEqual(tracker.panelsCreated, 2);
            assert.strictEqual(tracker.panelsDisposed, 2);
            assert.strictEqual(tracker.activePanelListeners, 0);
        } finally {
            controller.dispose();
            store.dispose();
            restore();
        }
    });
});
