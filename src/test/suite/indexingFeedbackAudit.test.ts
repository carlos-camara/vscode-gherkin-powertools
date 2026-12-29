import * as assert from 'assert';
import * as vscode from 'vscode';
import { BootstrapComponents, DeferredBootstrap } from '../../bootstrap';
import { WorkspaceEventBus } from '../../eventBus';
import {
    buildIndexingFeedbackViewModel,
    IndexingFeedbackController
} from '../../indexingFeedback';
import { ExtensionLifecycle } from '../../activation/lifecycle';

interface MockStatusBar {
    item: vscode.StatusBarItem;
    shownCount: number;
    hiddenCount: number;
    disposed: boolean;
    visible: boolean;
}

function createMockStatusBar(): MockStatusBar {
    const state: MockStatusBar = {
        shownCount: 0,
        hiddenCount: 0,
        disposed: false,
        visible: false,
        item: null as unknown as vscode.StatusBarItem
    };
    state.item = {
        id: 'mock-indexing-status',
        alignment: vscode.StatusBarAlignment.Left,
        priority: 50,
        name: '',
        text: '',
        tooltip: '',
        color: undefined,
        backgroundColor: undefined,
        command: undefined,
        accessibilityInformation: undefined,
        show: () => {
            state.shownCount++;
            state.visible = true;
        },
        hide: () => {
            state.hiddenCount++;
            state.visible = false;
        },
        dispose: () => {
            state.disposed = true;
            state.visible = false;
        }
    };
    return state;
}

function createMockComponents(overrides: Partial<{
    symbolInit: (token?: vscode.CancellationToken) => Promise<void>;
    featureInit: (token?: vscode.CancellationToken) => Promise<void>;
    graphInit: (token?: vscode.CancellationToken) => Promise<void>;
    impactRefresh: () => void;
}> = {}): {
    components: BootstrapComponents;
    eventBus: WorkspaceEventBus;
    counts: { symbol: number; feature: number; graph: number; impact: number };
} {
    const eventBus = new WorkspaceEventBus();
    const counts = { symbol: 0, feature: 0, graph: 0, impact: 0 };
    const components: BootstrapComponents = {
        symbolCache: {
            ensureInitialized: async (token?: vscode.CancellationToken) => {
                counts.symbol++;
                if (overrides.symbolInit) {
                    await overrides.symbolInit(token);
                }
            }
        },
        featureCache: {
            ensureInitialized: async (token?: vscode.CancellationToken) => {
                counts.feature++;
                if (overrides.featureInit) {
                    await overrides.featureInit(token);
                }
            }
        },
        workspaceGraph: {
            initialize: async (token?: vscode.CancellationToken) => {
                counts.graph++;
                if (overrides.graphInit) {
                    await overrides.graphInit(token);
                }
            }
        },
        impactCodeLensProvider: {
            refresh: () => {
                counts.impact++;
                if (overrides.impactRefresh) {
                    overrides.impactRefresh();
                }
            }
        },
        eventBus,
        discoveryService: { setupWatchers: () => [{ dispose: () => undefined }] },
        featureDiscoveryService: { setupWatchers: () => [{ dispose: () => undefined }] }
    };
    return { components, eventBus, counts };
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate() && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
    }
}

suite('Loading & Indexing Feedback Audit Suite', () => {
    test('Normal success case: fast healthy startup avoids spinner flicker, reports truthful readiness, and omits retry when healthy', async () => {
        const { components, eventBus } = createMockComponents();
        const mockBar = createMockStatusBar();
        let capturedItems: readonly vscode.QuickPickItem[] = [];

        const bootstrap = new DeferredBootstrap(components, 5);
        const controller = new IndexingFeedbackController(bootstrap, {
            slowIndexThresholdMs: 250,
            readyDisplayMs: 100,
            createStatusBarItem: () => mockBar.item,
            showQuickPick: async (items) => {
                capturedItems = items;
                return undefined;
            }
        });

        try {
            bootstrap.start();
            await bootstrap.whenFinished();

            const vm = controller.getCurrentViewModel();
            assert.strictEqual(vm.kind, 'ready');
            assert.strictEqual(vm.readyCount, 6);
            assert.strictEqual(vm.totalCount, 6);
            assert.strictEqual(vm.canRetry, false, 'Retry must not be offered when all services are healthy');
            assert.strictEqual(vm.actions.includes('retry'), false);
            assert.strictEqual(vm.statusBarText.includes('%'), false, 'Status feedback must not fabricate percentage progress');
            assert.strictEqual(mockBar.shownCount, 0, 'Fast healthy startup should stay quiet without flickering the status bar');

            await controller.showStatusQuickPick();
            assert.strictEqual(
                capturedItems.some(i => i.label.includes('Retry Failed Indexing Services')),
                false,
                'QuickPick must not offer retry when indexing is healthy'
            );
            assert.ok(capturedItems.some(i => i.label.includes('Open Workspace Diagnostics')));
            assert.ok(capturedItems.some(i => i.label.includes('Step Definitions Index')));
        } finally {
            controller.dispose();
            bootstrap.dispose();
            eventBus.dispose();
        }
    });

    test('Slow index: surfaces non-blocking indexing indicator without fabricated percentages and transitions cleanly to Ready then hides', async () => {
        let releaseSymbolInit: (() => void) | undefined;
        const { components, eventBus } = createMockComponents({
            symbolInit: () => new Promise<void>(resolve => { releaseSymbolInit = resolve; })
        });
        const mockBar = createMockStatusBar();
        const bootstrap = new DeferredBootstrap(components, 5);
        const controller = new IndexingFeedbackController(bootstrap, {
            slowIndexThresholdMs: 25,
            readyDisplayMs: 60,
            createStatusBarItem: () => mockBar.item
        });

        try {
            bootstrap.start();
            // Wait deterministically until bootstrap enters indexing and slow-index spinner is shown
            await waitForCondition(() => controller.getCurrentViewModel().kind === 'indexing' && mockBar.visible);

            const indexingVm = controller.getCurrentViewModel();
            assert.strictEqual(indexingVm.kind, 'indexing');
            assert.strictEqual(indexingVm.canRetry, false, 'Retry must not be offered while indexing is running');
            assert.ok(indexingVm.runningCapabilities.includes('symbolCache'), 'Active running capability should be reported truthfully');
            assert.strictEqual(mockBar.visible, true, 'Slow indexing must reveal non-blocking status bar indicator');
            assert.strictEqual(mockBar.item.text, '$(sync~spin) Gherkin: Indexing');
            assert.strictEqual(mockBar.item.text.includes('%'), false, 'Slow indexing indicator must never fabricate percentage progress');
            assert.ok(String(mockBar.item.tooltip).includes('Step Definitions Index'));
            assert.ok(String(mockBar.item.tooltip).includes('editor remains fully usable'));

            // Complete slow indexing
            releaseSymbolInit?.();
            await bootstrap.whenFinished();

            assert.strictEqual(controller.getCurrentViewModel().kind, 'ready');
            assert.strictEqual(mockBar.visible, true, 'Status bar should briefly confirm Ready after slow indexing');
            assert.strictEqual(mockBar.item.text, '$(check) Gherkin: Ready');

            // Auto-hides cleanly after readyDisplayMs
            await waitForCondition(() => !mockBar.visible);
            assert.strictEqual(mockBar.visible, false, 'Ready indicator should auto-hide cleanly after display window');
        } finally {
            controller.dispose();
            bootstrap.dispose();
            eventBus.dispose();
        }
    });

    test('Optional service failure: reports degraded state, exposes safe retry only for failed service, and reconciles lifecycle on recovery', async () => {
        let failFeatureCache = true;
        const { components, eventBus, counts } = createMockComponents({
            featureInit: async () => {
                if (failFeatureCache) {
                    throw new Error('Disk timeout reading feature index');
                }
            }
        });
        const mockBar = createMockStatusBar();
        const lifecycle = new ExtensionLifecycle(1, []);
        const bootstrap = new DeferredBootstrap(components, 5, {
            cancellationToken: lifecycle.token,
            onDegraded: (summary) => {
                for (const failed of [...summary.failedOptional, ...summary.failedDependent]) {
                    lifecycle.recordDegraded(failed.id, failed.criticality, failed.error || 'Failed');
                }
            },
            onRecovered: () => {
                const readyIds = bootstrap.getDiagnostics().filter(c => c.state === 'ready').map(c => c.id);
                lifecycle.clearRecoveredComponents(readyIds);
            }
        });
        lifecycle.markActive();

        let offeredRetry = false;
        const controller = new IndexingFeedbackController(bootstrap, {
            slowIndexThresholdMs: 250,
            readyDisplayMs: 0,
            createStatusBarItem: () => mockBar.item,
            showQuickPick: async (items) => {
                const retryItem = items.find(i => i.label.includes('Retry Failed Indexing Services'));
                offeredRetry = Boolean(retryItem);
                return retryItem;
            }
        });

        try {
            bootstrap.start();
            await bootstrap.whenFinished();

            const degradedVm = controller.getCurrentViewModel();
            assert.strictEqual(degradedVm.kind, 'degraded');
            assert.strictEqual(degradedVm.canRetry, true, 'Degraded optional failure must allow retry');
            assert.deepStrictEqual(degradedVm.failedCapabilities.map(c => c.id), ['featureCache']);
            assert.strictEqual(mockBar.visible, true, 'Degraded status must remain visibly surfaced');
            assert.strictEqual(mockBar.item.text, '$(warning) Gherkin: Degraded');
            assert.ok(String(mockBar.item.tooltip).includes('Feature Index'));
            assert.strictEqual(lifecycle.getSnapshot().phase, 'degraded');

            const symbolCallsBeforeRetry = counts.symbol;
            const graphCallsBeforeRetry = counts.graph;

            // Recover optional service and trigger retry via QuickPick
            failFeatureCache = false;
            await controller.showStatusQuickPick();

            assert.strictEqual(offeredRetry, true, 'QuickPick must offer retry for failed optional service');
            assert.strictEqual(counts.symbol, symbolCallsBeforeRetry, 'Retry must not re-run already healthy symbolCache');
            assert.strictEqual(counts.graph, graphCallsBeforeRetry, 'Retry must not re-run already healthy workspaceGraph');
            assert.strictEqual(controller.getCurrentViewModel().kind, 'ready');
            assert.strictEqual(controller.getCurrentViewModel().canRetry, false);
            assert.strictEqual(bootstrap.getHealthSummary().health, 'healthy');
            assert.strictEqual(lifecycle.getSnapshot().phase, 'active', 'Lifecycle phase should return to active after full recovery');
            assert.strictEqual(lifecycle.getSnapshot().degradedComponents.length, 0);
        } finally {
            controller.dispose();
            bootstrap.dispose();
            lifecycle.dispose();
            eventBus.dispose();
        }
    });

    test('Cancellation: cancelling mid-index clears spinner, forbids retry, and leaves no inconsistent state', async () => {
        const parentCts = new vscode.CancellationTokenSource();
        const { components, eventBus } = createMockComponents({
            symbolInit: (token) => new Promise<void>(resolve => {
                if (token?.isCancellationRequested) {
                    resolve();
                    return;
                }
                token?.onCancellationRequested(() => resolve());
            })
        });
        const mockBar = createMockStatusBar();
        const bootstrap = new DeferredBootstrap(components, 5, {
            cancellationToken: parentCts.token
        });
        const controller = new IndexingFeedbackController(bootstrap, {
            slowIndexThresholdMs: 15,
            createStatusBarItem: () => mockBar.item
        });

        try {
            bootstrap.start();
            await waitForCondition(() => controller.getCurrentViewModel().kind === 'indexing' && mockBar.visible);
            assert.strictEqual(controller.getCurrentViewModel().kind, 'indexing');
            assert.strictEqual(mockBar.visible, true);

            // Cancel mid-indexing
            parentCts.cancel();
            await bootstrap.whenFinished();

            const cancelledVm = controller.getCurrentViewModel();
            assert.strictEqual(cancelledVm.kind, 'cancelled');
            assert.strictEqual(cancelledVm.canRetry, false, 'Cancelled bootstrap must not claim retry is supported');
            assert.strictEqual(mockBar.visible, false, 'Cancellation must clear any active indexing spinner');

            // Calling retryFailedCapabilities after cancellation is a safe no-op
            const retrySummary = await bootstrap.retryFailedCapabilities();
            assert.strictEqual(retrySummary.health, 'cancelled');
            assert.strictEqual(bootstrap.canRetry(), false);
        } finally {
            controller.dispose();
            bootstrap.dispose();
            parentCts.dispose();
            eventBus.dispose();
        }
    });

    test('Failure paths: essential failure, repeated failed retries, concurrent retry coalescing, and disposed controller stay consistent', async () => {
        const { components, eventBus, counts } = createMockComponents({
            symbolInit: async () => {
                throw new Error('Permission denied scanning steps');
            }
        });
        const mockBar = createMockStatusBar();
        const bootstrap = new DeferredBootstrap(components, 5);
        const controller = new IndexingFeedbackController(bootstrap, {
            slowIndexThresholdMs: 250,
            createStatusBarItem: () => mockBar.item
        });

        try {
            bootstrap.start();
            await bootstrap.whenFinished();

            const failedVm = controller.getCurrentViewModel();
            assert.strictEqual(failedVm.kind, 'failed');
            assert.strictEqual(failedVm.severity, 'error');
            assert.strictEqual(failedVm.canRetry, true);
            assert.strictEqual(mockBar.visible, true);
            assert.strictEqual(mockBar.item.text, '$(error) Gherkin: Index Failed');

            // Concurrent retry calls coalesce into a single retry pass and preserve consistent failed state
            const callsBefore = counts.symbol;
            const [resA, resB] = await Promise.all([
                bootstrap.retryFailedCapabilities(),
                bootstrap.retryFailedCapabilities()
            ]);
            assert.strictEqual(resA.health, 'failed');
            assert.strictEqual(resB.health, 'failed');
            assert.strictEqual(counts.symbol - callsBefore, 3, 'Concurrent retries should coalesce into one bounded retry cycle');
            assert.strictEqual(bootstrap.canRetry(), true);

            // Pure view-model handles empty capabilities safely
            const emptyVm = buildIndexingFeedbackViewModel(
                { state: 'idle', health: 'pending', isDegraded: false, failedEssential: [], failedOptional: [], failedDependent: [], cancelled: [] },
                []
            );
            assert.strictEqual(emptyVm.kind, 'idle');
            assert.strictEqual(emptyVm.canRetry, false);

            // Idempotent disposal prevents late mutations or throws
            controller.dispose();
            controller.dispose();
            assert.strictEqual(mockBar.disposed, true);
            assert.doesNotThrow(() => controller.syncFromBootstrap());
            await controller.showStatusQuickPick();
        } finally {
            controller.dispose();
            bootstrap.dispose();
            eventBus.dispose();
        }
    });

    test('Post-bootstrap stale or rebuilding WorkspaceGraph surfaces truthful status and supports safe rebuild retry', async () => {
        const { components, eventBus } = createMockComponents();
        const mockBar = createMockStatusBar();
        const bootstrap = new DeferredBootstrap(components, 5);
        let stale = true;
        let rebuilding = false;
        let rebuildCalls = 0;

        const mockGraph = {
            getRebuildStatus: () => ({
                isRebuilding: rebuilding,
                isStale: stale,
                lastError: stale ? 'Disk I/O timeout during incremental rebuild' : undefined,
                currentVersion: 4
            }),
            rebuildGraph: async () => {
                rebuildCalls++;
                stale = false;
            }
        };

        let quickPickInvoked = false;
        const controller = new IndexingFeedbackController(bootstrap, {
            slowIndexThresholdMs: 0,
            readyDisplayMs: 0,
            workspaceGraph: mockGraph,
            createStatusBarItem: () => mockBar.item,
            showQuickPick: async (items) => {
                quickPickInvoked = true;
                return items.find(i => (i as { action?: string }).action === 'retry');
            }
        });

        try {
            bootstrap.start();
            await bootstrap.whenFinished();

            const staleVm = controller.getCurrentViewModel();
            assert.strictEqual(staleVm.kind, 'degraded');
            assert.strictEqual(staleVm.severity, 'warning');
            assert.strictEqual(staleVm.canRetry, true);
            assert.strictEqual(staleVm.statusBarText, '$(warning) Gherkin: Stale Index');
            assert.ok(staleVm.tooltip.includes('Disk I/O timeout'));

            // Active post-bootstrap rebuild surfaces non-blocking rebuilding state without fabricated percentage
            rebuilding = true;
            controller.syncFromBootstrap();
            const rebuildingVm = controller.getCurrentViewModel();
            assert.strictEqual(rebuildingVm.kind, 'indexing');
            assert.strictEqual(rebuildingVm.statusBarText, '$(sync~spin) Gherkin: Rebuilding Index');

            // Picking Retry invokes workspaceGraph.rebuildGraph() and returns cleanly to Ready
            rebuilding = false;
            controller.syncFromBootstrap();
            await controller.showStatusQuickPick();
            assert.strictEqual(quickPickInvoked, true);
            assert.strictEqual(rebuildCalls, 1);
            assert.strictEqual(controller.getCurrentViewModel().kind, 'ready');
            assert.strictEqual(controller.getCurrentViewModel().canRetry, false);
        } finally {
            controller.dispose();
            bootstrap.dispose();
            eventBus.dispose();
        }
    });
});
