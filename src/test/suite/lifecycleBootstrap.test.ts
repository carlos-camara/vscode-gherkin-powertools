import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { BootstrapComponents, DeferredBootstrap } from '../../bootstrap';
import { WorkspaceEvent } from '../../eventBus';
import { ExtensionLifecycle } from '../../activation/lifecycle';
import { activate, deactivate, getExtensionLifecycleSnapshot } from '../../extension';

function createMockExtensionContext(subscriptions: vscode.Disposable[]): vscode.ExtensionContext {
    const root = path.resolve(__dirname, '../../..');
    const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    return {
        subscriptions,
        workspaceState: {
            get: () => undefined,
            update: () => Promise.resolve(),
            keys: () => []
        },
        globalState: {
            get: () => undefined,
            update: () => Promise.resolve(),
            keys: () => [],
            setKeysForSync: () => {}
        },
        extensionPath: root,
        globalStorageUri: vscode.Uri.file(path.join(root, 'globalStorage')),
        logUri: vscode.Uri.file(path.join(root, 'log')),
        extensionUri: vscode.Uri.file(root),
        environmentVariableCollection: {} as any,
        extension: {
            id: 'carloscamara.vscode-gherkin-powertools',
            extensionUri: vscode.Uri.file(root),
            extensionPath: root,
            isActive: true,
            packageJSON: packageJson,
            extensionKind: vscode.ExtensionKind.Workspace,
            exports: undefined,
            activate: () => Promise.resolve()
        },
        asAbsolutePath: (rel: string) => path.join(root, rel),
        storageUri: vscode.Uri.file(path.join(root, 'storage')),
        globalStoragePath: path.join(root, 'globalStorage'),
        logPath: path.join(root, 'log'),
        storagePath: path.join(root, 'storage'),
        secrets: {} as any,
        extensionMode: vscode.ExtensionMode.Test
    } as unknown as vscode.ExtensionContext;
}

suite('Bootstrap Cancellation & Lifecycle Management Test Suite', () => {
    let originalRegisterCommand: any;
    let originalCreateTestController: any;
    let originalCreateDiagnosticCollection: any;
    let originalCreateFileSystemWatcher: any;
    let originalRegisterLanguageProviders: Record<string, any> = {};

    function stubVsCodeRegistries(onCommand?: (id: string) => void) {
        originalRegisterCommand = vscode.commands.registerCommand;
        (vscode.commands as any).registerCommand = (command: string) => {
            onCommand?.(command);
            return { dispose: () => {} };
        };

        originalCreateTestController = vscode.tests.createTestController;
        (vscode.tests as any).createTestController = (id: string, label: string) => ({
            id,
            label,
            items: { get: () => undefined, add: () => {}, replace: () => {} },
            createRunProfile: () => ({ dispose: () => {} }),
            createTestItem: () => ({ children: { replace: () => {} }, canResolveChildren: false }),
            dispose: () => {}
        });

        originalCreateDiagnosticCollection = vscode.languages.createDiagnosticCollection;
        (vscode.languages as any).createDiagnosticCollection = (name?: string) => ({
            name,
            set: () => {},
            delete: () => {},
            clear: () => {},
            dispose: () => {}
        });

        originalCreateFileSystemWatcher = vscode.workspace.createFileSystemWatcher;
        (vscode.workspace as any).createFileSystemWatcher = () => ({
            ignoreCreateEvents: false,
            ignoreChangeEvents: false,
            ignoreDeleteEvents: false,
            onDidCreate: () => ({ dispose: () => {} }),
            onDidChange: () => ({ dispose: () => {} }),
            onDidDelete: () => ({ dispose: () => {} }),
            dispose: () => {}
        });

        originalRegisterLanguageProviders = {};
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
            originalRegisterLanguageProviders[method] = (vscode.languages as any)[method];
            (vscode.languages as any)[method] = () => ({ dispose: () => {} });
        }
    }

    function restoreVsCodeRegistries() {
        if (originalRegisterCommand) {
            (vscode.commands as any).registerCommand = originalRegisterCommand;
            originalRegisterCommand = undefined;
        }
        if (originalCreateTestController) {
            (vscode.tests as any).createTestController = originalCreateTestController;
            originalCreateTestController = undefined;
        }
        if (originalCreateDiagnosticCollection) {
            (vscode.languages as any).createDiagnosticCollection = originalCreateDiagnosticCollection;
            originalCreateDiagnosticCollection = undefined;
        }
        if (originalCreateFileSystemWatcher) {
            (vscode.workspace as any).createFileSystemWatcher = originalCreateFileSystemWatcher;
            originalCreateFileSystemWatcher = undefined;
        }
        for (const [method, orig] of Object.entries(originalRegisterLanguageProviders)) {
            (vscode.languages as any)[method] = orig;
        }
        originalRegisterLanguageProviders = {};
    }

    teardown(() => {
        deactivate();
        restoreVsCodeRegistries();
    });

    test('Normal success case: DeferredBootstrap and ExtensionLifecycle reach healthy state and dispose cleanly in LIFO order', async () => {
        const disposedOrder: string[] = [];
        const contextSubs: vscode.Disposable[] = [];
        const lifecycle = new ExtensionLifecycle(1, contextSubs);

        assert.strictEqual(lifecycle.register({ dispose: () => disposedOrder.push('first') }), true);
        assert.strictEqual(lifecycle.register({ dispose: () => disposedOrder.push('second') }), true);

        let tokenReceived = false;
        const components: BootstrapComponents = {
            symbolCache: {
                ensureInitialized: async (token) => {
                    tokenReceived = Boolean(token && !token.isCancellationRequested);
                }
            },
            featureCache: { ensureInitialized: async () => {} },
            workspaceGraph: { initialize: async () => {} },
            impactCodeLensProvider: { refresh: () => {} },
            eventBus: { onEvent: () => ({ dispose: () => disposedOrder.push('eventBusSub') }), publish: () => {} },
            discoveryService: { setupWatchers: () => [{ dispose: () => disposedOrder.push('stepWatcher') }] },
            featureDiscoveryService: { setupWatchers: () => [{ dispose: () => disposedOrder.push('featureWatcher') }] }
        };

        const bootstrap = new DeferredBootstrap(components, 5, { cancellationToken: lifecycle.token });
        lifecycle.register(bootstrap);
        bootstrap.start();
        await bootstrap.whenFinished();
        lifecycle.markActive();

        assert.strictEqual(tokenReceived, true, 'Cooperative CancellationToken must propagate to initialized services');
        const health = bootstrap.getHealthSummary();
        assert.strictEqual(health.health, 'healthy');
        assert.strictEqual(health.isDegraded, false);
        assert.strictEqual(lifecycle.getSnapshot().phase, 'active');
        assert.strictEqual(lifecycle.getSnapshot().isDegraded, false);

        lifecycle.dispose();
        assert.strictEqual(lifecycle.getSnapshot().phase, 'disposed');
        assert.strictEqual(bootstrap.state, 'disposed');
        // Late registration after disposal must be immediately disposed and never pushed
        let lateDisposed = false;
        const registered = lifecycle.register({ dispose: () => { lateDisposed = true; } });
        assert.strictEqual(registered, false);
        assert.strictEqual(lateDisposed, true);
        assert.strictEqual(disposedOrder.includes('stepWatcher'), true);
        assert.strictEqual(disposedOrder.includes('featureWatcher'), true);
        assert.strictEqual(disposedOrder.includes('eventBusSub'), true);
        assert.ok(disposedOrder.indexOf('second') < disposedOrder.indexOf('first'), 'Disposal must run in LIFO order');
    });

    test('Deactivate during initialization cancels cooperative token, disposes partial services, and prevents late registrations', async () => {
        const registeredCommands: string[] = [];
        stubVsCodeRegistries((cmd) => registeredCommands.push(cmd));

        const subs: vscode.Disposable[] = [];
        const ctx = createMockExtensionContext(subs);

        let observedCancelled = false;
        let resolveGate!: () => void;
        const gate = new Promise<void>(resolve => { resolveGate = resolve; });

        const activationPromise = activate(ctx, {
            bootstrapDelayMs: 5,
            skipOnboarding: true,
            beforeConfigInit: async (token) => {
                token.onCancellationRequested(() => {
                    observedCancelled = true;
                    resolveGate();
                });
                await gate;
            }
        });

        // Allow activate() to enter beforeConfigInit(), then deactivate mid-initialization
        await new Promise(resolve => setTimeout(resolve, 15));
        deactivate();
        await activationPromise;

        assert.strictEqual(observedCancelled, true, 'Deactivate during init must cancel the cooperative token');
        assert.strictEqual(registeredCommands.length, 0, 'No late commands may be registered after deactivation');
        assert.strictEqual(subs.length, 0, 'No late disposables may be pushed into context.subscriptions after deactivation');
        const snap = getExtensionLifecycleSnapshot();
        assert.strictEqual(snap?.phase, 'cancelled');
        assert.strictEqual(snap?.isDisposed, true);
    });

    test('DeferredBootstrap prevents late watcher/listener leaks when disposed mid-setup or during retry backoff', async () => {
        let lateWatcherDisposed = false;
        let lateListenerDisposed = false;
        let refreshCalls = 0;
        let capturedBusHandler: ((e: WorkspaceEvent) => void) | undefined;

        const parentCts = new vscode.CancellationTokenSource();
        const components: BootstrapComponents = {
            symbolCache: {
                ensureInitialized: async () => {
                    throw new Error('transient');
                }
            },
            featureCache: { ensureInitialized: async () => {} },
            workspaceGraph: { initialize: async () => {} },
            impactCodeLensProvider: { refresh: () => { refreshCalls++; } },
            eventBus: {
                onEvent: (handler) => {
                    capturedBusHandler = handler;
                    return { dispose: () => { lateListenerDisposed = true; } };
                },
                publish: () => {}
            },
            discoveryService: {
                setupWatchers: () => {
                    // Simulate concurrent disposal during watcher setup
                    parentCts.cancel();
                    return [{ dispose: () => { lateWatcherDisposed = true; } }];
                }
            },
            featureDiscoveryService: { setupWatchers: () => [] }
        };

        const bootstrap = new DeferredBootstrap(components, 5, { cancellationToken: parentCts.token });
        bootstrap.start();
        await bootstrap.whenFinished();

        assert.strictEqual(bootstrap.state, 'disposed');
        assert.strictEqual(lateWatcherDisposed, true, 'Watchers created concurrently with disposal must be immediately disposed');
        assert.strictEqual(bootstrap.getHealthSummary().health, 'cancelled');

        // Even if an event fires on a lingering handler reference, it must be a clean no-op
        capturedBusHandler?.({ type: 'featureFileChanged', uri: vscode.Uri.file('/late.feature') });
        assert.strictEqual(refreshCalls, 0);
        assert.strictEqual(lateListenerDisposed, false);
        parentCts.dispose();
    });

    test('Optional service failure tracks degraded state without halting essential services or showing essential errors', async () => {
        let essentialNotified = false;
        let degradedNotified = false;

        const components: BootstrapComponents = {
            symbolCache: { ensureInitialized: async () => {} },
            featureCache: {
                ensureInitialized: async () => {
                    throw new Error('Optional tag scan failed');
                }
            },
            workspaceGraph: { initialize: async () => {} },
            impactCodeLensProvider: { refresh: () => {} },
            eventBus: { onEvent: () => ({ dispose: () => {} }), publish: () => {} },
            discoveryService: { setupWatchers: () => [] },
            featureDiscoveryService: { setupWatchers: () => [] }
        };

        const bootstrap = new DeferredBootstrap(components, 5, {
            onDegraded: () => { degradedNotified = true; },
            onEssentialFailure: () => { essentialNotified = true; }
        });

        bootstrap.start();
        await bootstrap.whenFinished();

        const summary = bootstrap.getHealthSummary();
        assert.strictEqual(summary.health, 'degraded');
        assert.strictEqual(summary.isDegraded, true);
        assert.strictEqual(summary.failedEssential.length, 0);
        assert.strictEqual(summary.failedOptional.length, 1);
        assert.strictEqual(summary.failedOptional[0].id, 'featureCache');
        assert.strictEqual(degradedNotified, true);
        assert.strictEqual(essentialNotified, false);
        bootstrap.dispose();
    });

    test('Essential failure surfaces visible notification, disposes partial services even if one throws, and allows clean recovery', async () => {
        const essentialErrors: string[] = [];
        const disposedServices: string[] = [];
        const subs: vscode.Disposable[] = [];
        const lifecycle = new ExtensionLifecycle(10, subs, {
            onEssentialErrorNotification: (msg) => essentialErrors.push(msg)
        });

        lifecycle.register(
            { dispose: () => disposedServices.push('svcA') },
            { dispose: () => { throw new Error('broken dispose'); } },
            { dispose: () => disposedServices.push('svcC') }
        );

        lifecycle.reportEssentialFailure('symbolCache', new Error('Fatal index corruption'), true);

        assert.strictEqual(essentialErrors.length, 1);
        assert.ok(essentialErrors[0].includes('symbolCache'));
        assert.ok(essentialErrors[0].includes('Fatal index corruption'));
        assert.deepStrictEqual(disposedServices, ['svcC', 'svcA'], 'Throwing disposable must not block cleanup of remaining partial services');
        assert.strictEqual(lifecycle.getSnapshot().phase, 'failed');
        assert.strictEqual(lifecycle.getSnapshot().isDisposed, true);

        // Verify essential failure in activate() surfaces visibly and cleans up, and subsequent activation succeeds
        stubVsCodeRegistries();
        const failedSubs: vscode.Disposable[] = [];
        const failedNotifications: string[] = [];
        await assert.rejects(
            () => activate(createMockExtensionContext(failedSubs), {
                skipOnboarding: true,
                bootstrapDelayMs: 5000,
                onEssentialErrorNotification: (m) => failedNotifications.push(m),
                beforeConfigInit: async () => {
                    throw new Error('Simulated essential startup failure');
                }
            }),
            /Simulated essential startup failure/
        );
        assert.strictEqual(failedNotifications.length, 1);
        assert.strictEqual(getExtensionLifecycleSnapshot()?.phase, 'failed');

        // Recovery: subsequent valid activation succeeds cleanly
        const okSubs: vscode.Disposable[] = [];
        await activate(createMockExtensionContext(okSubs), {
            skipOnboarding: true,
            bootstrapDelayMs: 5000
        });
        assert.strictEqual(getExtensionLifecycleSnapshot()?.phase, 'active');
        assert.ok(okSubs.length > 0);
    });

    test('Repeated activation cleanly disposes prior lifecycle generation without leaking subscriptions', async () => {
        stubVsCodeRegistries();
        const subs1: vscode.Disposable[] = [];
        const subs2: vscode.Disposable[] = [];

        await activate(createMockExtensionContext(subs1), {
            skipOnboarding: true,
            bootstrapDelayMs: 5000
        });
        const snap1 = getExtensionLifecycleSnapshot()!;
        assert.strictEqual(snap1.phase, 'active');

        // Track a sentinel disposable on generation 1 via context.subscriptions
        let gen1BootstrapDisposed = false;
        const origBootstrap = subs1.find(d => d instanceof DeferredBootstrap) as DeferredBootstrap | undefined;
        assert.ok(origBootstrap, 'Generation 1 must register DeferredBootstrap');

        // Repeated activate() must cleanly dispose generation 1 before creating generation 2
        await activate(createMockExtensionContext(subs2), {
            skipOnboarding: true,
            bootstrapDelayMs: 5000
        });
        gen1BootstrapDisposed = origBootstrap!.state === 'disposed';

        const snap2 = getExtensionLifecycleSnapshot()!;
        assert.strictEqual(gen1BootstrapDisposed, true, 'Prior generation DeferredBootstrap must be disposed on repeated activation');
        assert.ok(snap2.generation > snap1.generation);
        assert.strictEqual(snap2.phase, 'active');
        assert.strictEqual(snap2.isDisposed, false);
    });
});
