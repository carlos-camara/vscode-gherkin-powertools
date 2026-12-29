import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ExtensionLifecycle } from '../../activation/lifecycle';
import { BootstrapComponents, DeferredBootstrap } from '../../bootstrap';
import { SymbolCache } from '../../cache';
import { discoveryService } from '../../discovery';
import { WorkspaceEventBus } from '../../eventBus';
import {
    disposeAllActiveExecutions,
    getExecutionResourceCounts,
    tryReserveExecution
} from '../../execution';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { GherkinExecutionSidebar } from '../../executionInspector/sidebarProvider';
import { ExecutionResultStore } from '../../executionInspector/store';
import { ExecutionInspectorController } from '../../executionInspector/webview/controller';
import { ExecutionTargetRunner } from '../../executionInspector/webview/types';
import {
    activate,
    deactivate,
    getExtensionLifecycleSnapshot,
    getStartupMetrics
} from '../../extension';
import { featureDiscoveryService } from '../../featureDiscovery';
import { IndexingFeedbackController } from '../../indexingFeedback';

interface RegistryCounters {
    activeCommands: number;
    activeWatchers: number;
    activeDiagnostics: number;
    activeTestControllers: number;
    activeTreeViews: number;
    activeStatusBars: number;
    activeProviders: number;
    activePanelListeners: number;
    panelsCreated: number;
    panelsDisposed: number;
    postMessagesSent: number;
    registeredHandlers: Map<string, (...args: unknown[]) => unknown>;
    lastPanel: { dispose: () => void } | undefined;
}

function createMockContext(subscriptions: vscode.Disposable[]): vscode.ExtensionContext {
    const root = path.resolve(__dirname, '../../..');
    const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const state = new Map<string, unknown>();
    return {
        subscriptions,
        workspaceState: {
            get: <T>(k: string, d?: T) => (state.has(k) ? (state.get(k) as T) : (d as T)),
            update: async (k: string, v: unknown) => {
                if (v === undefined) state.delete(k);
                else state.set(k, v);
            },
            keys: () => Array.from(state.keys())
        },
        globalState: {
            get: () => undefined,
            update: async () => {},
            keys: () => [],
            setKeysForSync: () => {}
        },
        extensionPath: root,
        globalStorageUri: vscode.Uri.file(path.join(root, 'globalStorage')),
        logUri: vscode.Uri.file(path.join(root, 'log')),
        extensionUri: vscode.Uri.file(root),
        environmentVariableCollection: {} as vscode.GlobalEnvironmentVariableCollection,
        extension: {
            id: 'carloscamara.vscode-gherkin-powertools',
            extensionUri: vscode.Uri.file(root),
            extensionPath: root,
            isActive: true,
            packageJSON: pkg,
            extensionKind: vscode.ExtensionKind.Workspace,
            exports: undefined,
            activate: async () => {}
        },
        asAbsolutePath: (rel: string) => path.join(root, rel),
        storageUri: vscode.Uri.file(path.join(root, 'storage')),
        globalStoragePath: path.join(root, 'globalStorage'),
        logPath: path.join(root, 'log'),
        storagePath: path.join(root, 'storage'),
        secrets: {} as vscode.SecretStorage,
        extensionMode: vscode.ExtensionMode.Test
    } as unknown as vscode.ExtensionContext;
}

function installInstrumentedRegistries(options?: { throwOnHtmlSetOnce?: boolean }): {
    counters: RegistryCounters;
    restore: () => void;
} {
    const counters: RegistryCounters = {
        activeCommands: 0,
        activeWatchers: 0,
        activeDiagnostics: 0,
        activeTestControllers: 0,
        activeTreeViews: 0,
        activeStatusBars: 0,
        activeProviders: 0,
        activePanelListeners: 0,
        panelsCreated: 0,
        panelsDisposed: 0,
        postMessagesSent: 0,
        registeredHandlers: new Map(),
        lastPanel: undefined
    };

    let throwHtml = Boolean(options?.throwOnHtmlSetOnce);
    const makeTrackedDisposable = (onDispose: () => void): vscode.Disposable => {
        let done = false;
        return {
            dispose: () => {
                if (!done) {
                    done = true;
                    onDispose();
                }
            }
        };
    };

    const orig = {
        registerCommand: vscode.commands.registerCommand,
        createTestController: vscode.tests.createTestController,
        createDiagnosticCollection: vscode.languages.createDiagnosticCollection,
        createFileSystemWatcher: vscode.workspace.createFileSystemWatcher,
        createTreeView: vscode.window.createTreeView,
        createStatusBarItem: vscode.window.createStatusBarItem,
        createWebviewPanel: vscode.window.createWebviewPanel,
        showErrorMessage: vscode.window.showErrorMessage,
        showInformationMessage: vscode.window.showInformationMessage,
        providers: {} as Record<string, unknown>
    };

    (vscode.commands as unknown as Record<string, unknown>).registerCommand = (
        cmd: string,
        handler: (...args: unknown[]) => unknown
    ) => {
        counters.activeCommands++;
        counters.registeredHandlers.set(cmd, handler);
        return makeTrackedDisposable(() => {
            counters.activeCommands--;
        });
    };

    (vscode.tests as unknown as Record<string, unknown>).createTestController = (id: string, label: string) => {
        counters.activeTestControllers++;
        let disposed = false;
        return {
            id,
            label,
            items: { get: () => undefined, add: () => {}, replace: () => {}, forEach: () => {}, size: 0 },
            createRunProfile: () => ({ dispose: () => {} }),
            createTestItem: () => ({ children: { replace: () => {} }, canResolveChildren: false }),
            dispose: () => {
                if (!disposed) {
                    disposed = true;
                    counters.activeTestControllers--;
                }
            }
        };
    };

    (vscode.languages as unknown as Record<string, unknown>).createDiagnosticCollection = (name?: string) => {
        counters.activeDiagnostics++;
        let disposed = false;
        return {
            name,
            set: () => {},
            delete: () => {},
            clear: () => {},
            forEach: () => {},
            get: () => [],
            has: () => false,
            dispose: () => {
                if (!disposed) {
                    disposed = true;
                    counters.activeDiagnostics--;
                }
            }
        };
    };

    (vscode.workspace as unknown as Record<string, unknown>).createFileSystemWatcher = () => {
        counters.activeWatchers++;
        let disposed = false;
        return {
            onDidCreate: () => ({ dispose: () => {} }),
            onDidChange: () => ({ dispose: () => {} }),
            onDidDelete: () => ({ dispose: () => {} }),
            dispose: () => {
                if (!disposed) {
                    disposed = true;
                    counters.activeWatchers--;
                }
            }
        };
    };

    (vscode.window as unknown as Record<string, unknown>).createTreeView = () => {
        counters.activeTreeViews++;
        let disposed = false;
        const visEmitter = new vscode.EventEmitter<vscode.TreeViewVisibilityChangeEvent>();
        return {
            visible: false,
            badge: undefined,
            onDidChangeVisibility: visEmitter.event,
            dispose: () => {
                if (!disposed) {
                    disposed = true;
                    counters.activeTreeViews--;
                    visEmitter.dispose();
                }
            }
        };
    };

    (vscode.window as unknown as Record<string, unknown>).createStatusBarItem = () => {
        counters.activeStatusBars++;
        let disposed = false;
        return {
            name: '',
            text: '',
            tooltip: '',
            command: undefined,
            backgroundColor: undefined,
            show: () => {},
            hide: () => {},
            dispose: () => {
                if (!disposed) {
                    disposed = true;
                    counters.activeStatusBars--;
                }
            }
        };
    };

    (vscode.window as unknown as Record<string, unknown>).createWebviewPanel = () => {
        counters.panelsCreated++;
        const disposeEmitter = new vscode.EventEmitter<void>();
        const viewStateEmitter = new vscode.EventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>();
        const messageEmitter = new vscode.EventEmitter<unknown>();
        let disposed = false;
        let htmlVal = '';

        const wrapEvent = <T>(emitter: vscode.EventEmitter<T>): vscode.Event<T> => (listener, thisArgs, disposables) => {
            counters.activePanelListeners++;
            const sub = emitter.event(listener, thisArgs, disposables);
            let done = false;
            return {
                dispose: () => {
                    if (!done) {
                        done = true;
                        counters.activePanelListeners--;
                        sub.dispose();
                    }
                }
            };
        };

        const panel = {
            visible: true,
            active: true,
            viewColumn: vscode.ViewColumn.One,
            webview: {
                get html(): string {
                    return htmlVal;
                },
                set html(value: string) {
                    if (throwHtml) {
                        throwHtml = false;
                        throw new Error('Simulated webview HTML init failure');
                    }
                    htmlVal = value;
                },
                cspSource: 'vscode-resource:',
                postMessage: async () => {
                    if (disposed) {
                        return false;
                    }
                    counters.postMessagesSent++;
                    return true;
                },
                onDidReceiveMessage: wrapEvent(messageEmitter)
            },
            onDidDispose: wrapEvent(disposeEmitter),
            onDidChangeViewState: wrapEvent(viewStateEmitter),
            reveal: () => {},
            dispose: () => {
                if (disposed) {
                    return;
                }
                disposed = true;
                counters.panelsDisposed++;
                disposeEmitter.fire();
                disposeEmitter.dispose();
                viewStateEmitter.dispose();
                messageEmitter.dispose();
                htmlVal = '';
            }
        };
        counters.lastPanel = panel;
        return panel;
    };

    (vscode.window as unknown as Record<string, unknown>).showErrorMessage = async () => undefined;
    (vscode.window as unknown as Record<string, unknown>).showInformationMessage = async () => undefined;

    const providerMethods = [
        'registerCodeLensProvider',
        'registerRenameProvider',
        'registerReferenceProvider',
        'registerDocumentFormattingEditProvider',
        'registerDocumentRangeFormattingEditProvider',
        'registerOnTypeFormattingEditProvider',
        'registerDocumentSymbolProvider',
        'registerFoldingRangeProvider',
        'registerDefinitionProvider',
        'registerCompletionItemProvider',
        'registerHoverProvider',
        'registerCodeActionsProvider',
        'registerInlayHintsProvider'
    ];
    for (const method of providerMethods) {
        orig.providers[method] = (vscode.languages as unknown as Record<string, unknown>)[method];
        (vscode.languages as unknown as Record<string, unknown>)[method] = () => {
            counters.activeProviders++;
            return makeTrackedDisposable(() => {
                counters.activeProviders--;
            });
        };
    }

    return {
        counters,
        restore: () => {
            (vscode.commands as unknown as Record<string, unknown>).registerCommand = orig.registerCommand;
            (vscode.tests as unknown as Record<string, unknown>).createTestController = orig.createTestController;
            (vscode.languages as unknown as Record<string, unknown>).createDiagnosticCollection = orig.createDiagnosticCollection;
            (vscode.workspace as unknown as Record<string, unknown>).createFileSystemWatcher = orig.createFileSystemWatcher;
            (vscode.window as unknown as Record<string, unknown>).createTreeView = orig.createTreeView;
            (vscode.window as unknown as Record<string, unknown>).createStatusBarItem = orig.createStatusBarItem;
            (vscode.window as unknown as Record<string, unknown>).createWebviewPanel = orig.createWebviewPanel;
            (vscode.window as unknown as Record<string, unknown>).showErrorMessage = orig.showErrorMessage;
            (vscode.window as unknown as Record<string, unknown>).showInformationMessage = orig.showInformationMessage;
            for (const [method, fn] of Object.entries(orig.providers)) {
                (vscode.languages as unknown as Record<string, unknown>)[method] = fn;
            }
        }
    };
}

function createNoopRunner(): ExecutionTargetRunner {
    return {
        rerunTarget: async () => ({ executed: true }),
        debugTarget: async () => ({ executed: true })
    };
}

suite('Extension Lifecycle & Resource Leak Test Suite', () => {
    let cleanupRegistry: (() => void) | undefined;

    teardown(() => {
        try {
            deactivate();
        } finally {
            disposeAllActiveExecutions();
            cleanupRegistry?.();
            cleanupRegistry = undefined;
        }
    });

    test('Normal success case: single activate/deactivate owns and releases every registered resource cleanly', async () => {
        const { counters, restore } = installInstrumentedRegistries();
        cleanupRegistry = restore;

        const subscriptions: vscode.Disposable[] = [];
        await activate(createMockContext(subscriptions), {
            bootstrapDelayMs: 60_000,
            skipOnboarding: true
        });

        const activeSnap = getExtensionLifecycleSnapshot()!;
        assert.strictEqual(activeSnap.phase, 'active');
        assert.strictEqual(activeSnap.isDisposed, false);
        assert.ok(activeSnap.ownedDisposableCount > 0, 'Active lifecycle must own registered disposables');
        assert.ok(counters.activeCommands > 0);
        assert.ok(counters.activeWatchers > 0);
        assert.ok(counters.activeProviders > 0);
        assert.strictEqual(counters.activeTestControllers, 1);
        assert.strictEqual(counters.activeTreeViews, 3);
        assert.strictEqual(counters.activeStatusBars, 1);

        deactivate();

        const disposedSnap = getExtensionLifecycleSnapshot()!;
        assert.strictEqual(disposedSnap.phase, 'disposed');
        assert.strictEqual(disposedSnap.isDisposed, true);
        assert.strictEqual(disposedSnap.ownedDisposableCount, 0, 'Every owned disposable must be released on deactivate');
        assert.strictEqual(counters.activeCommands, 0, 'Zero leaked commands after deactivate');
        assert.strictEqual(counters.activeWatchers, 0, 'Zero leaked file watchers after deactivate');
        assert.strictEqual(counters.activeDiagnostics, 0, 'Zero leaked diagnostic collections after deactivate');
        assert.strictEqual(counters.activeTestControllers, 0, 'Zero leaked test controllers after deactivate');
        assert.strictEqual(counters.activeTreeViews, 0, 'Zero leaked tree views after deactivate');
        assert.strictEqual(counters.activeStatusBars, 0, 'Zero leaked status bar items after deactivate');
        assert.strictEqual(counters.activeProviders, 0, 'Zero leaked language providers after deactivate');
        assert.strictEqual(discoveryService.getResourceCounts().watchers, 0);
        assert.strictEqual(featureDiscoveryService.getResourceCounts().watchers, 0);
        assert.strictEqual(getExecutionResourceCounts().activeExecutions, 0);
    });

    test('Repeated activation/deactivation cycles and back-to-back reactivations maintain bounded resource counts with zero zombie Inspector', async () => {
        const { counters, restore } = installInstrumentedRegistries();
        cleanupRegistry = restore;

        let prevGeneration = 0;
        let baselineCommands = 0;
        let baselineProviders = 0;

        for (let cycle = 0; cycle < 5; cycle++) {
            const subs: vscode.Disposable[] = [];
            await activate(createMockContext(subs), {
                bootstrapDelayMs: 60_000,
                skipOnboarding: true
            });
            const snap = getExtensionLifecycleSnapshot()!;
            assert.ok(snap.generation > prevGeneration, 'Each activation must advance generation monotonically');
            prevGeneration = snap.generation;

            if (cycle === 0) {
                baselineCommands = counters.activeCommands;
                baselineProviders = counters.activeProviders;
            } else {
                assert.strictEqual(counters.activeCommands, baselineCommands, 'Command count must not grow across cycles');
                assert.strictEqual(counters.activeProviders, baselineProviders, 'Provider count must not grow across cycles');
            }

            deactivate();
            assert.strictEqual(counters.activeCommands, 0);
            assert.strictEqual(counters.activeProviders, 0);
            assert.strictEqual(counters.activeTreeViews, 0);
            assert.strictEqual(counters.activeStatusBars, 0);
        }

        // Back-to-back activate() without explicit deactivate() must cleanly dispose prior generation
        await activate(createMockContext([]), { bootstrapDelayMs: 60_000, skipOnboarding: true });
        await activate(createMockContext([]), { bootstrapDelayMs: 60_000, skipOnboarding: true });
        assert.strictEqual(counters.activeCommands, baselineCommands);
        assert.strictEqual(counters.activeProviders, baselineProviders);
        assert.strictEqual(counters.activeTestControllers, 1);
        assert.strictEqual(counters.activeTreeViews, 3);

        // Capture openInspector command handler, deactivate, and invoke it late to verify zero zombie instantiation
        const openInspectorHandler = counters.registeredHandlers.get('gherkinPowerTools.execution.openInspector');
        assert.ok(openInspectorHandler, 'openInspector command must be registered');
        deactivate();
        openInspectorHandler?.({ tab: 'overview' });
        assert.strictEqual(
            getStartupMetrics().inspectorInstantiated,
            false,
            'Late openInspector command after deactivate must not instantiate a zombie ExecutionInspectorController'
        );
        assert.strictEqual(counters.panelsCreated, 0, 'Late openInspector command after deactivate must not create a panel');
    });

    test('Deactivate during active indexing cancels DeferredBootstrap, clears IndexingFeedbackController timers, and prevents late updates', async () => {
        const { counters, restore } = installInstrumentedRegistries();
        cleanupRegistry = restore;

        // 1. Deactivate while activate() is awaiting beforeConfigInit
        let releaseInit: (() => void) | undefined;
        const initGate = new Promise<void>(resolve => {
            releaseInit = resolve;
        });
        const pendingActivate = activate(createMockContext([]), {
            bootstrapDelayMs: 0,
            skipOnboarding: true,
            beforeConfigInit: async () => {
                await initGate;
            }
        });
        await new Promise(resolve => setTimeout(resolve, 20));
        deactivate();
        releaseInit?.();
        await pendingActivate;

        assert.strictEqual(getExtensionLifecycleSnapshot()?.phase, 'cancelled');
        assert.strictEqual(counters.activeCommands, 0, 'Cancelled activation must register zero commands');
        assert.strictEqual(counters.activeWatchers, 0, 'Cancelled activation must register zero watchers');

        // 2. Deactivate mid-indexing inside DeferredBootstrap + IndexingFeedbackController
        let releaseSymbolIndex: (() => void) | undefined;
        let graphCalled = false;
        let codeLensRefreshed = false;
        let statusBarShows = 0;
        let statusBarDisposed = false;
        const eventBus = new WorkspaceEventBus();

        const components: BootstrapComponents = {
            symbolCache: {
                ensureInitialized: async () => {
                    await new Promise<void>(resolve => {
                        releaseSymbolIndex = resolve;
                    });
                }
            },
            featureCache: { ensureInitialized: async () => {} },
            workspaceGraph: {
                initialize: async () => {
                    graphCalled = true;
                }
            },
            impactCodeLensProvider: {
                refresh: () => {
                    codeLensRefreshed = true;
                }
            },
            eventBus,
            discoveryService: { setupWatchers: () => [] },
            featureDiscoveryService: { setupWatchers: () => [] },
            pytestBddDiscovery: { setupWatchers: () => [] }
        };

        const bootstrap = new DeferredBootstrap(components, 0);
        const feedback = new IndexingFeedbackController(bootstrap, {
            slowIndexThresholdMs: 15,
            readyDisplayMs: 500,
            createStatusBarItem: () => ({
                name: '',
                text: '',
                tooltip: '',
                command: undefined,
                backgroundColor: undefined,
                show: () => { statusBarShows++; },
                hide: () => {},
                dispose: () => { statusBarDisposed = true; }
            } as unknown as vscode.StatusBarItem)
        });

        try {
            bootstrap.start();
            await new Promise(resolve => setTimeout(resolve, 40));
            assert.strictEqual(bootstrap.state, 'running', 'Bootstrap must be actively indexing before disposal');

            // Dispose mid-indexing before symbolCache resolves
            feedback.dispose();
            bootstrap.dispose();
            const showsAtDispose = statusBarShows;

            // Resolve the in-flight promise AFTER disposal and verify zero late updates
            releaseSymbolIndex?.();
            await bootstrap.whenFinished();
            await new Promise(resolve => setTimeout(resolve, 40));

            assert.strictEqual(bootstrap.state, 'disposed');
            assert.strictEqual(graphCalled, false, 'Dependent workspaceGraph must not start after mid-index disposal');
            assert.strictEqual(codeLensRefreshed, false, 'Dependent CodeLens must not refresh after mid-index disposal');
            assert.strictEqual(statusBarDisposed, true);
            assert.strictEqual(statusBarShows, showsAtDispose, 'Disposed IndexingFeedbackController must not emit late status bar updates');
        } finally {
            feedback.dispose();
            bootstrap.dispose();
            eventBus.dispose();
        }
    });

    test('Deactivate during active execution run clears reservations, timers, sidebar refreshes, and blocks late panel updates', async () => {
        const { counters, restore } = installInstrumentedRegistries();
        cleanupRegistry = restore;

        const store = new ExecutionResultStore();
        const symCache = new SymbolCache();
        const sidebar = new GherkinExecutionSidebar(store, 50);
        const controller = new ExecutionInspectorController(store, symCache, createNoopRunner(), 50, sidebar);

        try {
            const targetUri = vscode.Uri.file(path.join(path.resolve(__dirname, '../../..'), 'features', 'active.feature'));
            const reservation = tryReserveExecution(targetUri, 5, 'testrun');
            assert.ok(reservation, 'Execution reservation must succeed');
            assert.strictEqual(getExecutionResourceCounts().activeExecutions, 1);

            const runId = 'active-run-mid-deactivate';
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'In-Flight Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws-leak',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 2,
                timestamp: 1700090000000
            });
            controller.open({ runId, tab: 'overview' });
            assert.strictEqual(controller.isOpen(), true);

            // Queue pending throttled updates on both controller and sidebar
            store.applyEvent({
                type: 'output_appended',
                runId,
                text: 'streaming line before deactivate\n'
            });
            assert.strictEqual(controller.getLifecycleResourceCounts().hasUpdateTimer, true);

            // Simulate deactivation mid-run
            const postsBeforeDispose = counters.postMessagesSent;
            controller.dispose();
            sidebar.dispose();
            store.dispose();
            disposeAllActiveExecutions();

            // Verify every timer, disposable, and reservation is immediately cleared
            assert.strictEqual(getExecutionResourceCounts().activeExecutions, 0);
            assert.strictEqual(getExecutionResourceCounts().reservationTokens, 0);
            assert.strictEqual(getExecutionResourceCounts().reservationMeta, 0);

            const sidebarCounts = sidebar.getLifecycleResourceCounts();
            assert.strictEqual(sidebarCounts.disposed, true);
            assert.strictEqual(sidebarCounts.hasRefreshTimer, false);
            assert.strictEqual(sidebarCounts.hasVisibilityTimer, false);
            assert.strictEqual(sidebarCounts.activeDisposables, 0);

            const ctrlCounts = controller.getLifecycleResourceCounts();
            assert.strictEqual(ctrlCounts.disposed, true);
            assert.strictEqual(ctrlCounts.isOpen, false);
            assert.strictEqual(ctrlCounts.hasUpdateTimer, false);
            assert.strictEqual(ctrlCounts.panelDisposables, 0);
            assert.strictEqual(ctrlCounts.controllerDisposables, 0);

            // Attempt late calls after disposal -> must be strict no-ops with zero timers or postMessages
            sidebar.refreshImmediate();
            assert.strictEqual(sidebar.getLifecycleResourceCounts().hasRefreshTimer, false);
            store.applyEvent({ type: 'output_appended', runId, text: 'late output after dispose\n' });
            await controller.handleWebviewMessage({ type: 'selectTab', tab: 'failures' });
            await new Promise(resolve => setTimeout(resolve, 90));

            assert.strictEqual(
                counters.postMessagesSent,
                postsBeforeDispose,
                'Zero late postMessage calls may fire after controller disposal'
            );
            assert.strictEqual(counters.activePanelListeners, 0);
        } finally {
            controller.dispose();
            sidebar.dispose();
            symCache.dispose();
            store.dispose();
            disposeAllActiveExecutions();
        }
    });

    test('Repeated panel open/close cycles (25 cycles) release all webview listeners and timers with zero late deliveries', async () => {
        const { counters, restore } = installInstrumentedRegistries();
        cleanupRegistry = restore;

        const store = new ExecutionResultStore();
        const symCache = new SymbolCache();
        const controller = new ExecutionInspectorController(store, symCache, createNoopRunner(), 30);

        try {
            const runId = 'panel-churn-run';
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Panel Churn Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws-churn',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 25,
                timestamp: 1700091000000
            });

            for (let i = 0; i < 25; i++) {
                controller.open({ runId, tab: i % 2 === 0 ? 'overview' : 'failures' });
                assert.strictEqual(controller.isOpen(), true);

                // Emit streaming output while panel is open, then close immediately before throttle fires
                store.applyEvent({
                    type: 'output_appended',
                    runId,
                    text: `cycle-${i}\n`
                });
                const postsBeforeClose = counters.postMessagesSent;
                counters.lastPanel?.dispose();

                assert.strictEqual(controller.isOpen(), false);
                assert.strictEqual(controller.getLifecycleResourceCounts().hasUpdateTimer, false);
                assert.strictEqual(controller.getLifecycleResourceCounts().panelDisposables, 0);
                assert.strictEqual(counters.activePanelListeners, 0, `Panel listeners leaked on cycle ${i}`);
                assert.strictEqual(counters.postMessagesSent, postsBeforeClose);
            }

            // Wait past throttle window and confirm no stray timer fires after final close
            const postsAfterAllClosed = counters.postMessagesSent;
            await new Promise(resolve => setTimeout(resolve, 60));
            assert.strictEqual(counters.postMessagesSent, postsAfterAllClosed);
            assert.strictEqual(counters.panelsCreated, 25);
            assert.strictEqual(counters.panelsDisposed, 25);
            assert.strictEqual(counters.activePanelListeners, 0);
        } finally {
            controller.dispose();
            symCache.dispose();
            store.dispose();
        }
    });

    test('Failure paths: throwing disposables, webview HTML init errors, and essential activation failure clean up completely and recover', async () => {
        // 1. Throwing disposable never blocks remaining LIFO cleanup in ExtensionLifecycle
        const disposedOrder: string[] = [];
        const lifecycle = new ExtensionLifecycle(999, []);
        lifecycle.register(
            { dispose: () => { disposedOrder.push('first'); } },
            { dispose: () => { disposedOrder.push('throws'); throw new Error('Simulated disposal error'); } },
            { dispose: () => { disposedOrder.push('last'); } }
        );
        assert.doesNotThrow(() => lifecycle.dispose());
        assert.deepStrictEqual(disposedOrder, ['last', 'throws', 'first']);
        assert.strictEqual(lifecycle.getSnapshot().ownedDisposableCount, 0);
        // Late registration after dispose immediately disposes the item and returns false
        let lateDisposed = false;
        assert.strictEqual(lifecycle.register({ dispose: () => { lateDisposed = true; } }), false);
        assert.strictEqual(lateDisposed, true);

        // 2. Webview HTML initialization error disposes the failed panel with zero leaked listeners and recovers on next open
        const { counters, restore } = installInstrumentedRegistries({ throwOnHtmlSetOnce: true });
        cleanupRegistry = restore;

        const store = new ExecutionResultStore();
        const symCache = new SymbolCache();
        const controller = new ExecutionInspectorController(store, symCache, createNoopRunner(), 25);
        try {
            assert.throws(() => controller.open({ tab: 'overview' }), /Simulated webview HTML init failure/);
            assert.strictEqual(controller.isOpen(), false);
            assert.strictEqual(counters.panelsCreated, 1);
            assert.strictEqual(counters.panelsDisposed, 1);
            assert.strictEqual(counters.activePanelListeners, 0);

            // Subsequent open recovers cleanly
            controller.open({ tab: 'overview' });
            assert.strictEqual(controller.isOpen(), true);
            controller.dispose();
            assert.strictEqual(counters.panelsDisposed, 2);
            assert.strictEqual(counters.activePanelListeners, 0);
        } finally {
            controller.dispose();
            symCache.dispose();
            store.dispose();
        }

        // 3. Essential failure during activate() disposes all partial state and allows clean recovery
        const essentialErrors: string[] = [];
        await assert.rejects(
            () => activate(createMockContext([]), {
                bootstrapDelayMs: 60_000,
                skipOnboarding: true,
                onEssentialErrorNotification: msg => essentialErrors.push(msg),
                beforeConfigInit: async () => {
                    throw new Error('Simulated fatal config bootstrap crash');
                }
            }),
            /Simulated fatal config bootstrap crash/
        );
        assert.strictEqual(essentialErrors.length, 1);
        assert.strictEqual(getExtensionLifecycleSnapshot()?.phase, 'failed');
        assert.strictEqual(getExtensionLifecycleSnapshot()?.ownedDisposableCount, 0);
        assert.strictEqual(counters.activeCommands, 0);
        assert.strictEqual(counters.activeWatchers, 0);

        // Subsequent activation recovers to healthy active state
        await activate(createMockContext([]), { bootstrapDelayMs: 60_000, skipOnboarding: true });
        assert.strictEqual(getExtensionLifecycleSnapshot()?.phase, 'active');
        deactivate();
        assert.strictEqual(counters.activeCommands, 0);
        assert.strictEqual(counters.activeWatchers, 0);
    });
});
