import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    activate,
    deactivate,
    getExtensionLifecycleSnapshot,
    getStartupMetrics
} from '../../extension';
import { discoveryService } from '../../discovery';
import { featureDiscoveryService } from '../../featureDiscovery';
import { SymbolCache } from '../../cache';
import { WorkspaceGraph } from '../../graph';
import { BehaveDetector, OnboardingEngine, runDeferredOnboarding } from '../../onboarding';
import { ConfigurationService } from '../../configuration';
import { createDefaultCapabilities } from '../../executionInspector/models';
import { ExecutionResultStore } from '../../executionInspector/store';
import { GherkinExecutionSidebar } from '../../executionInspector/sidebarProvider';

function createMockExtensionContext(subscriptions: vscode.Disposable[]): vscode.ExtensionContext {
    const root = path.resolve(__dirname, '../../..');
    const packageJson = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const globalStore = new Map<string, unknown>([
        ['gherkinPowerTools.hasRunOnboarding', true]
    ]);
    const workspaceStore = new Map<string, unknown>();

    return {
        subscriptions,
        workspaceState: {
            get: <T>(key: string, defaultValue?: T) =>
                (workspaceStore.has(key) ? workspaceStore.get(key) : defaultValue) as T,
            update: (key: string, value: unknown) => {
                workspaceStore.set(key, value);
                return Promise.resolve();
            },
            keys: () => Array.from(workspaceStore.keys())
        },
        globalState: {
            get: <T>(key: string, defaultValue?: T) =>
                (globalStore.has(key) ? globalStore.get(key) : defaultValue) as T,
            update: (key: string, value: unknown) => {
                globalStore.set(key, value);
                return Promise.resolve();
            },
            keys: () => Array.from(globalStore.keys()),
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
            packageJSON: packageJson,
            extensionKind: vscode.ExtensionKind.Workspace,
            exports: undefined,
            activate: () => Promise.resolve()
        } as unknown as vscode.Extension<unknown>,
        asAbsolutePath: (rel: string) => path.join(root, rel),
        storageUri: vscode.Uri.file(path.join(root, 'storage')),
        globalStoragePath: path.join(root, 'globalStorage'),
        logPath: path.join(root, 'log'),
        storagePath: path.join(root, 'storage'),
        secrets: {} as vscode.SecretStorage,
        extensionMode: vscode.ExtensionMode.Test
    } as unknown as vscode.ExtensionContext;
}

async function waitForBootstrapSettlement(timeoutMs = 2000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const state = getStartupMetrics().deferredBootstrapState;
        if (state === 'finished' || state === 'disposed') {
            return state;
        }
        await new Promise(resolve => setTimeout(resolve, 15));
    }
    return getStartupMetrics().deferredBootstrapState;
}

suite('Activation & Startup Performance Audit Test Suite', () => {
    let originalRegisterCommand: typeof vscode.commands.registerCommand | undefined;
    let originalCreateTestController: typeof vscode.tests.createTestController | undefined;
    let originalCreateDiagnosticCollection: typeof vscode.languages.createDiagnosticCollection | undefined;
    let originalCreateFileSystemWatcher: typeof vscode.workspace.createFileSystemWatcher | undefined;
    let originalCreateTreeView: typeof vscode.window.createTreeView | undefined;
    let originalCreateWebviewPanel: typeof vscode.window.createWebviewPanel | undefined;
    let originalFindFiles: typeof vscode.workspace.findFiles | undefined;
    let originalRegisterLanguageProviders: Record<string, unknown> = {};

    let registeredCommands: Map<string, (...args: unknown[]) => unknown>;
    let webviewPanelsCreated = 0;
    let findFilesCalls: string[] = [];

    function stubVsCodeRuntime(options?: {
        findFilesImpl?: (
            include: vscode.GlobPattern,
            exclude?: vscode.GlobPattern | null,
            maxResults?: number
        ) => Promise<vscode.Uri[]>;
    }): void {
        registeredCommands = new Map();
        webviewPanelsCreated = 0;
        findFilesCalls = [];

        originalRegisterCommand = vscode.commands.registerCommand;
        (vscode.commands as unknown as Record<string, unknown>).registerCommand = (
            command: string,
            callback: (...args: unknown[]) => unknown
        ) => {
            registeredCommands.set(command, callback);
            return { dispose: () => {} };
        };

        originalCreateTestController = vscode.tests.createTestController;
        (vscode.tests as unknown as Record<string, unknown>).createTestController = (
            id: string,
            label: string
        ) => ({
            id,
            label,
            items: { get: () => undefined, add: () => {}, replace: () => {}, forEach: () => {} },
            createRunProfile: () => ({ dispose: () => {} }),
            createTestItem: () => ({ children: { replace: () => {} }, canResolveChildren: false }),
            dispose: () => {}
        });

        originalCreateDiagnosticCollection = vscode.languages.createDiagnosticCollection;
        (vscode.languages as unknown as Record<string, unknown>).createDiagnosticCollection = (name?: string) => ({
            name,
            set: () => {},
            delete: () => {},
            clear: () => {},
            forEach: () => {},
            dispose: () => {}
        });

        originalCreateFileSystemWatcher = vscode.workspace.createFileSystemWatcher;
        (vscode.workspace as unknown as Record<string, unknown>).createFileSystemWatcher = () => ({
            ignoreCreateEvents: false,
            ignoreChangeEvents: false,
            ignoreDeleteEvents: false,
            onDidCreate: () => ({ dispose: () => {} }),
            onDidChange: () => ({ dispose: () => {} }),
            onDidDelete: () => ({ dispose: () => {} }),
            dispose: () => {}
        });

        originalCreateTreeView = vscode.window.createTreeView;
        (vscode.window as unknown as Record<string, unknown>).createTreeView = () => ({
            visible: false,
            badge: undefined,
            onDidChangeVisibility: () => ({ dispose: () => {} }),
            dispose: () => {}
        });

        originalCreateWebviewPanel = vscode.window.createWebviewPanel;
        (vscode.window as unknown as Record<string, unknown>).createWebviewPanel = () => {
            webviewPanelsCreated++;
            const onDidDisposeEmitter = new vscode.EventEmitter<void>();
            const onDidReceiveMessageEmitter = new vscode.EventEmitter<unknown>();
            const onDidChangeViewStateEmitter = new vscode.EventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>();
            return {
                visible: true,
                active: true,
                webview: {
                    html: '',
                    cspSource: 'vscode-resource:',
                    postMessage: async () => true,
                    onDidReceiveMessage: onDidReceiveMessageEmitter.event
                },
                onDidDispose: onDidDisposeEmitter.event,
                onDidChangeViewState: onDidChangeViewStateEmitter.event,
                reveal: () => {},
                dispose: () => {
                    onDidDisposeEmitter.fire();
                    onDidDisposeEmitter.dispose();
                    onDidReceiveMessageEmitter.dispose();
                    onDidChangeViewStateEmitter.dispose();
                }
            };
        };

        originalFindFiles = vscode.workspace.findFiles;
        (vscode.workspace as unknown as Record<string, unknown>).findFiles = async (
            include: vscode.GlobPattern,
            exclude?: vscode.GlobPattern | null,
            maxResults?: number
        ) => {
            const pattern = typeof include === 'string' ? include : include.pattern;
            findFilesCalls.push(pattern);
            if (options?.findFilesImpl) {
                return options.findFilesImpl(include, exclude, maxResults);
            }
            return [];
        };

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
            originalRegisterLanguageProviders[method] = (vscode.languages as unknown as Record<string, unknown>)[method];
            (vscode.languages as unknown as Record<string, unknown>)[method] = () => ({ dispose: () => {} });
        }
    }

    function restoreVsCodeRuntime(): void {
        if (originalRegisterCommand) {
            (vscode.commands as unknown as Record<string, unknown>).registerCommand = originalRegisterCommand;
            originalRegisterCommand = undefined;
        }
        if (originalCreateTestController) {
            (vscode.tests as unknown as Record<string, unknown>).createTestController = originalCreateTestController;
            originalCreateTestController = undefined;
        }
        if (originalCreateDiagnosticCollection) {
            (vscode.languages as unknown as Record<string, unknown>).createDiagnosticCollection = originalCreateDiagnosticCollection;
            originalCreateDiagnosticCollection = undefined;
        }
        if (originalCreateFileSystemWatcher) {
            (vscode.workspace as unknown as Record<string, unknown>).createFileSystemWatcher = originalCreateFileSystemWatcher;
            originalCreateFileSystemWatcher = undefined;
        }
        if (originalCreateTreeView) {
            (vscode.window as unknown as Record<string, unknown>).createTreeView = originalCreateTreeView;
            originalCreateTreeView = undefined;
        }
        if (originalCreateWebviewPanel) {
            (vscode.window as unknown as Record<string, unknown>).createWebviewPanel = originalCreateWebviewPanel;
            originalCreateWebviewPanel = undefined;
        }
        if (originalFindFiles) {
            (vscode.workspace as unknown as Record<string, unknown>).findFiles = originalFindFiles;
            originalFindFiles = undefined;
        }
        for (const [method, orig] of Object.entries(originalRegisterLanguageProviders)) {
            (vscode.languages as unknown as Record<string, unknown>)[method] = orig;
        }
        originalRegisterLanguageProviders = {};
    }

    teardown(() => {
        deactivate();
        featureDiscoveryService.invalidateScanCache();
        discoveryService.invalidateScanCache();
        restoreVsCodeRuntime();
    });

    test('package.json keeps activationEvents strictly scoped (no eager wildcard or onStartupFinished)', () => {
        const root = path.resolve(__dirname, '../../..');
        const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as {
            activationEvents?: string[];
        };
        const events = pkg.activationEvents ?? [];

        assert.ok(events.includes('onLanguage:feature'), 'onLanguage:feature must remain present');
        assert.ok(!events.includes('*'), 'activationEvents must never include eager "*"');
        assert.ok(!events.includes('onStartupFinished'), 'activationEvents must not eagerly fire onStartupFinished');
    });

    test('Normal success case & panel never opened: essential commands register while Execution Inspector stays lazy until invoked', async () => {
        stubVsCodeRuntime();
        const subscriptions: vscode.Disposable[] = [];
        const ctx = createMockExtensionContext(subscriptions);

        await activate(ctx, { bootstrapDelayMs: 10, skipOnboarding: true });
        const bootstrapState = await waitForBootstrapSettlement();

        assert.strictEqual(bootstrapState, 'finished', 'DeferredBootstrap should reach finished state');
        assert.ok(registeredCommands.has('gherkinPowerTools.format'), 'Essential formatting command should be registered');
        assert.ok(
            registeredCommands.has('gherkinPowerTools.execution.openInspector'),
            'Execution Inspector command should be registered even before panel instantiation'
        );

        const beforeOpen = getStartupMetrics();
        assert.strictEqual(beforeOpen.inspectorInstantiated, false, 'ExecutionInspectorController must not be eagerly instantiated');
        assert.strictEqual(webviewPanelsCreated, 0, 'No webview panel should be created when panel is never opened');

        // Invoking the command lazily instantiates the Inspector and creates the webview panel
        const openInspector = registeredCommands.get('gherkinPowerTools.execution.openInspector');
        assert.ok(openInspector, 'openInspector command callback should exist');
        openInspector!();

        const afterOpen = getStartupMetrics();
        assert.strictEqual(afterOpen.inspectorInstantiated, true, 'Inspector should be instantiated on first user demand');
        assert.strictEqual(webviewPanelsCreated, 1, 'Webview panel should be created once on demand');

        deactivate();
        assert.strictEqual(
            getStartupMetrics().inspectorInstantiated,
            false,
            'deactivate() should reset lazy Inspector instantiation tracking'
        );
    });

    test('No-Gherkin workspace: skips redundant findFiles scans, avoids Python onboarding crawl, and short-circuits empty WorkspaceGraph', async () => {
        stubVsCodeRuntime({
            findFilesImpl: async () => []
        });
        const subscriptions: vscode.Disposable[] = [];
        const ctx = createMockExtensionContext(subscriptions);

        await activate(ctx, { bootstrapDelayMs: 10, skipOnboarding: false });
        const bootstrapState = await waitForBootstrapSettlement();
        await new Promise(resolve => setTimeout(resolve, 60));

        assert.strictEqual(bootstrapState, 'finished');
        assert.strictEqual(getStartupMetrics().inspectorInstantiated, false);
        assert.strictEqual(webviewPanelsCreated, 0);

        const folderCount = Math.max(1, vscode.workspace.workspaceFolders?.length ?? 1);
        assert.ok(
            findFilesCalls.length <= folderCount * 2,
            `Expected at most ${folderCount * 2} findFiles calls in a No-Gherkin workspace, got ${findFilesCalls.length} (${findFilesCalls.join(', ')})`
        );
        assert.ok(
            !findFilesCalls.includes('**/*.py'),
            `No-Gherkin workspace should skip full **/*.py onboarding scan, saw: ${findFilesCalls.join(', ')}`
        );

        // Verify WorkspaceGraph empty-workspace fast-path skips transaction commit with zero nodes
        const emptySymbolCache = { getAllStepDefinitions: async () => [] } as unknown as SymbolCache;
        const graph = new WorkspaceGraph(emptySymbolCache);
        await graph.initialize();
        assert.strictEqual(graph.currentGeneration.version, 0, 'Empty workspace should short-circuit without committing a new graph generation');
        assert.strictEqual(graph.currentGeneration.getAllNodes().length, 0);
        graph.dispose();
    });

    test('Execution sidebar provider skips TreeView refreshes while hidden and refreshes on visibility change', async () => {
        const store = new ExecutionResultStore();
        const visibilityEmitter = new vscode.EventEmitter<vscode.TreeViewVisibilityChangeEvent>();
        let providerRef: vscode.TreeDataProvider<unknown> | undefined;
        let currentVisible = false;

        const origCreateTreeView = vscode.window.createTreeView;
        (vscode.window as unknown as Record<string, unknown>).createTreeView = (
            _id: string,
            options: { treeDataProvider: vscode.TreeDataProvider<unknown> }
        ) => {
            if (!providerRef) {
                providerRef = options.treeDataProvider;
            }
            return {
                get visible() {
                    return currentVisible;
                },
                badge: undefined,
                onDidChangeVisibility: visibilityEmitter.event,
                dispose: () => {}
            };
        };

        try {
            const sidebar = new GherkinExecutionSidebar(store);
            let treeRefreshEvents = 0;
            assert.ok(providerRef?.onDidChangeTreeData, 'Sidebar should expose TreeDataProvider');
            const sub = providerRef!.onDidChangeTreeData!(() => {
                treeRefreshEvents++;
            });

            // Triggering store updates while sidebar is hidden should not fire TreeData refreshes
            store.applyEvent({
                type: 'run_started',
                runId: 'run-hidden-1',
                name: 'Hidden Run',
                framework: 'behave',
                mode: 'run',
                workspaceId: 'ws-hidden',
                capabilities: createDefaultCapabilities(),
                totalSelected: 1,
                timestamp: Date.now()
            });
            await new Promise(resolve => setTimeout(resolve, 180));
            assert.strictEqual(treeRefreshEvents, 0, 'Hidden execution sidebar should skip TreeView refresh emissions');

            // Becoming visible should emit a catch-up refresh after the 30ms visibility debounce
            currentVisible = true;
            visibilityEmitter.fire({ visible: true });
            await new Promise(resolve => setTimeout(resolve, 80));
            assert.ok(treeRefreshEvents >= 1, 'Sidebar should emit immediate catch-up refresh when becoming visible');

            sub.dispose();
            sidebar.dispose();
            store.dispose();
            visibilityEmitter.dispose();
        } finally {
            (vscode.window as unknown as Record<string, unknown>).createTreeView = origCreateTreeView;
        }
    });

    test('Large workspace & duplicate-scan elimination: concurrent getFeatureFiles/getStepFiles coalesce and invalidate cleanly', async () => {
        const syntheticFeatures = Array.from({ length: 200 }, (_, i) =>
            vscode.Uri.file(path.join(os.tmpdir(), 'large-ws', 'features', `f_${i}.feature`))
        );
        const syntheticSteps = Array.from({ length: 50 }, (_, i) =>
            vscode.Uri.file(path.join(os.tmpdir(), 'large-ws', 'features', 'steps', `s_${i}.py`))
        );

        let featureFindCount = 0;
        let stepFindCount = 0;

        stubVsCodeRuntime({
            findFilesImpl: async (include) => {
                const pattern = typeof include === 'string' ? include : include.pattern;
                await new Promise(resolve => setTimeout(resolve, 10));
                if (pattern.includes('.feature')) {
                    featureFindCount++;
                    return syntheticFeatures;
                }
                if (pattern.includes('.py')) {
                    stepFindCount++;
                    return syntheticSteps;
                }
                return [];
            }
        });

        featureDiscoveryService.invalidateScanCache();
        discoveryService.invalidateScanCache();

        // Concurrent feature scans coalesce into one underlying findFiles per workspace folder
        const [f1, f2, f3] = await Promise.all([
            featureDiscoveryService.getFeatureFiles(),
            featureDiscoveryService.getFeatureFiles(),
            featureDiscoveryService.getFeatureFiles()
        ]);
        const folderCount = Math.max(1, vscode.workspace.workspaceFolders?.length ?? 1);
        assert.strictEqual(f1.length, 200);
        assert.strictEqual(f2.length, 200);
        assert.strictEqual(f3.length, 200);
        assert.strictEqual(
            featureFindCount,
            folderCount,
            `Concurrent feature scans must coalesce into ${folderCount} findFiles call(s)`
        );

        // Concurrent step scans coalesce AND deduplicate subsumed **/features/steps/**/*.py
        const origGetStepGlobs = discoveryService.getStepGlobs.bind(discoveryService);
        const seenStepPatterns: string[] = [];
        discoveryService.getStepGlobs = () => ['**/steps/**/*.py', '**/features/steps/**/*.py'];
        const prevFindFiles = vscode.workspace.findFiles;
        (vscode.workspace as unknown as Record<string, unknown>).findFiles = async (
            include: vscode.GlobPattern,
            exclude?: vscode.GlobPattern | null,
            maxResults?: number
        ) => {
            const pattern = typeof include === 'string' ? include : include.pattern;
            if (pattern.includes('.py')) {
                seenStepPatterns.push(pattern);
            }
            return prevFindFiles(include, exclude ?? undefined, maxResults);
        };
        try {
            discoveryService.invalidateScanCache();
            const [s1, s2] = await Promise.all([
                discoveryService.getStepFiles(),
                discoveryService.getStepFiles()
            ]);
            assert.strictEqual(s1.length, 50);
            assert.strictEqual(s2.length, 50);
            assert.strictEqual(
                stepFindCount,
                folderCount,
                `Concurrent step scans must coalesce and deduplicate subsumed globs into ${folderCount} findFiles call(s)`
            );
            assert.ok(
                seenStepPatterns.length === folderCount && seenStepPatterns.every(p => p === '**/steps/**/*.py'),
                `Expected subsumed **/features/steps/**/*.py to be skipped, saw: ${seenStepPatterns.join(', ')}`
            );

            // Invalidation immediately forces a fresh scan
            featureDiscoveryService.invalidateScanCache();
            discoveryService.invalidateScanCache();
            await featureDiscoveryService.getFeatureFiles();
            await discoveryService.getStepFiles();
            assert.strictEqual(featureFindCount, folderCount * 2, 'invalidateScanCache should trigger fresh feature scan');
            assert.strictEqual(stepFindCount, folderCount * 2, 'invalidateScanCache should trigger fresh step scan');
        } finally {
            discoveryService.getStepGlobs = origGetStepGlobs;
            (vscode.workspace as unknown as Record<string, unknown>).findFiles = prevFindFiles;
        }
    });

    test('OnboardingEngine reuses discovered Python paths without running a duplicate **/*.py scan', async () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-onboard-dedup-'));
        try {
            const stepsDir = path.join(tmpDir, 'custom_steps');
            fs.mkdirSync(stepsDir, { recursive: true });
            const stepFile = path.join(stepsDir, 'auth_steps.py');
            fs.writeFileSync(
                stepFile,
                'from behave import given\n@given("a user")\ndef step_user(ctx): pass\n',
                'utf8'
            );

            let pyGlobCalls = 0;
            stubVsCodeRuntime({
                findFilesImpl: async (include) => {
                    const pattern = typeof include === 'string' ? include : include.pattern;
                    if (pattern === '**/*.py') {
                        pyGlobCalls++;
                        return [vscode.Uri.file(stepFile)];
                    }
                    return [];
                }
            });

            const folderUri = vscode.Uri.file(tmpDir);
            const engine = new OnboardingEngine();
            const analysis = await engine.analyzeWorkspaceFolder(
                folderUri,
                ['**/steps/**/*.py'],
                ['**/node_modules/**', '**/.git/**']
            );

            assert.strictEqual(analysis.isBehaveProject, true);
            assert.strictEqual(
                pyGlobCalls,
                1,
                'analyzeWorkspaceFolder should reuse discoveredPyPaths instead of issuing a second **/*.py findFiles call'
            );
            assert.ok(
                analysis.uncoveredStepFiles.some(rel => rel.endsWith('custom_steps/auth_steps.py')),
                'Coverage check should still identify uncovered step files using preScannedPyPaths'
            );
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('Failure paths: rejected findFiles never poisons scanCache and failed deferred onboarding preserves healthy state', async () => {
        let shouldFail = true;
        const recoveredUri = vscode.Uri.file(path.join(os.tmpdir(), 'recover', 'ok.feature'));

        stubVsCodeRuntime({
            findFilesImpl: async (include) => {
                const pattern = typeof include === 'string' ? include : include.pattern;
                if (shouldFail) {
                    throw new Error('Transient filesystem scan failure');
                }
                if (pattern.includes('.feature')) {
                    return [recoveredUri];
                }
                return [];
            }
        });

        featureDiscoveryService.invalidateScanCache();

        // 1. First probe rejects — must propagate error and NOT poison the scanCache
        await assert.rejects(
            () => featureDiscoveryService.getFeatureFiles(),
            /Transient filesystem scan failure/
        );

        // 2. Subsequent probe after transient error resolves must succeed immediately
        shouldFail = false;
        const recovered = await featureDiscoveryService.getFeatureFiles();
        assert.strictEqual(recovered.length, 1);
        assert.strictEqual(recovered[0].fsPath, recoveredUri.fsPath);

        // 3. Deferred onboarding handles unexpected errors gracefully without leaving inconsistent state
        shouldFail = true;
        const subscriptions: vscode.Disposable[] = [];
        const ctx = createMockExtensionContext(subscriptions);
        const configDiag = vscode.languages.createDiagnosticCollection('activation-perf-test');
        const configService = new ConfigurationService(configDiag, { load: async () => null });
        const cts = new vscode.CancellationTokenSource();

        // Should resolve without throwing even when discovery throws
        await runDeferredOnboarding(ctx, configService, cts.token);

        // Pre-cancelled token exits immediately with zero extra findFiles calls
        const callsBeforeCancelled = findFilesCalls.length;
        cts.cancel();
        await runDeferredOnboarding(ctx, configService, cts.token);
        assert.strictEqual(findFilesCalls.length, callsBeforeCancelled, 'Cancelled onboarding must perform zero scans');
        cts.dispose();
        configDiag.dispose();

        // 4. Deactivating when Inspector was never instantiated leaves lifecycle clean
        shouldFail = false;
        await activate(ctx, { bootstrapDelayMs: 60_000, skipOnboarding: true });
        assert.strictEqual(getStartupMetrics().inspectorInstantiated, false);
        deactivate();
        assert.strictEqual(getStartupMetrics().inspectorInstantiated, false);
        const snapshot = getExtensionLifecycleSnapshot();
        assert.strictEqual(snapshot?.isDisposed, true);

        // Ensure BehaveDetector direct probe also handles rejection without throwing
        shouldFail = true;
        const detectRes = await BehaveDetector.detectBehaveUsage(vscode.Uri.file(path.join(os.tmpdir(), 'nonexistent-behave')));
        assert.strictEqual(detectRes.isBehaveProject, false);
    });
});
