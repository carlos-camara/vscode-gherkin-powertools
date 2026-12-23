import * as assert from 'assert';
import * as vscode from 'vscode';
import { WorkspaceEventBus } from '../../eventBus';
import { SymbolCache, FeatureCache } from '../../cache';
import { WorkspaceGraph } from '../../graph';
import { EnvironmentIndexService } from '../../environmentIndex';
import { CompletionContextCache } from '../../completion';
import { GherkinLinter } from '../../linter';
import { AntiPatternDiagnosticsManager } from '../../antiPatternDiagnostics';
import { ConfigurationService } from '../../configuration';
import { BehaveFileDiscoveryService, discoveryService } from '../../discovery';
import { FeatureDiscoveryService, featureDiscoveryService } from '../../featureDiscovery';
import { ExecutionResultStore } from '../../executionInspector/store';
import { ExecutionInspectorController } from '../../executionInspector/inspectorPanel';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { antiPatternRegistry, diagnosticRegistry } from '../../rules';
import {
    clearWorkspaceSessionArgs,
    disposeAllActiveExecutions,
    getSessionExecutionArgs,
    hasOverlappingExecution,
    setSessionExecutionArgs,
    tryReserveExecution
} from '../../execution';
import {
    disposeProjectHealthDashboard,
    isProjectHealthDashboardOpen
} from '../../statistics';
import { disposeDiagnosticsChannel } from '../../diagnostics';
import { disposeCompletionDiagnosticsChannel } from '../../completionDiagnostics';
import { deactivate } from '../../extension';

suite('Service Disposal, Subscriptions & Resource Baseline Audit Test Suite', () => {
    teardown(() => {
        disposeAllActiveExecutions();
        disposeProjectHealthDashboard();
        disposeDiagnosticsChannel();
        disposeCompletionDiagnosticsChannel();
    });

    test('Normal success case: all services return resource counts to exact baseline 0 on idempotent dispose', () => {
        const eventBus = new WorkspaceEventBus();
        const configDiags = vscode.languages.createDiagnosticCollection('test-disposal-config');
        const configService = new ConfigurationService(configDiags, { load: async () => null });
        const symbolCache = new SymbolCache();
        const featureCache = new FeatureCache();
        const graph = new WorkspaceGraph(symbolCache);
        const envIndex = new EnvironmentIndexService();
        const completionCache = new CompletionContextCache();
        const linter = new GherkinLinter(symbolCache, configService);
        const antiPattern = new AntiPatternDiagnosticsManager(graph, symbolCache, eventBus, configService);

        const localDiscovery = new BehaveFileDiscoveryService();
        const localFeatureDiscovery = new FeatureDiscoveryService();

        symbolCache.setEventBus(eventBus);
        featureCache.setEventBus(eventBus);
        graph.setEventBus(eventBus);
        envIndex.setEventBus(eventBus);
        envIndex.startWatcher();
        linter.setEventBus(eventBus);
        localDiscovery.eventBus = eventBus;
        localFeatureDiscovery.eventBus = eventBus;
        localDiscovery.setupWatchers();
        localFeatureDiscovery.setupWatchers();

        // Confirm resources are active before teardown
        assert.ok(eventBus.listenerCount >= 6, 'Expected active Event Bus subscriptions');
        assert.ok(envIndex.activeSubscriptionCount >= 4, 'Expected watcher + 3 watcher listeners + eventBus sub');
        assert.ok(localDiscovery.getResourceCounts().watchers > 0);
        assert.ok(localDiscovery.getResourceCounts().subscriptions > 0);
        assert.ok(localFeatureDiscovery.getResourceCounts().watchers > 0);
        assert.ok(localFeatureDiscovery.getResourceCounts().subscriptions > 0);

        // Idempotent double-dispose of every service must never throw and must return counts to baseline 0
        const services: vscode.Disposable[] = [
            antiPattern,
            linter,
            completionCache,
            envIndex,
            graph,
            featureCache,
            symbolCache,
            localDiscovery,
            localFeatureDiscovery,
            configDiags,
            eventBus
        ];
        for (const svc of services) {
            assert.doesNotThrow(() => {
                svc.dispose();
                svc.dispose();
            });
        }

        assert.strictEqual(eventBus.listenerCount, 0);
        assert.strictEqual(eventBus.isDisposed, true);
        assert.strictEqual(envIndex.activeSubscriptionCount, 0);
        assert.strictEqual(envIndex.cacheSize, 0);
        assert.strictEqual(completionCache.size, 0);
        assert.strictEqual(diagnosticRegistry.size, 0);
        assert.strictEqual(antiPatternRegistry.size, 0);
        assert.deepStrictEqual(localDiscovery.getResourceCounts(), { watchers: 0, subscriptions: 0, pendingTimers: 0 });
        assert.deepStrictEqual(localFeatureDiscovery.getResourceCounts(), { watchers: 0, subscriptions: 0, pendingTimers: 0 });
    });

    test('Repeated open/close of panels and bounded caches never leak disposables or exceed cache caps', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const symbolCache = new SymbolCache();
        const controller = new ExecutionInspectorController(
            store,
            symbolCache,
            {
                rerunTarget: async () => ({ executed: true }),
                debugTarget: async () => ({ executed: true })
            },
            10
        );

        try {
            for (let i = 0; i < 4; i++) {
                controller.open({ tab: i % 2 === 0 ? 'overview' : 'timeline' });
                assert.strictEqual(controller.isOpen(), true);
                const panel = (controller as any).panel as vscode.WebviewPanel;
                assert.ok(panel);
                panel.dispose();
                assert.strictEqual(controller.isOpen(), false);
                assert.strictEqual((controller as any).panelDisposables.length, 0, 'Closed panel must leave zero retained panelDisposables');
            }
        } finally {
            controller.dispose();
            symbolCache.dispose();
            store.dispose();
        }

        // Health Dashboard repeated dispose is idempotent and leaves closed state
        disposeProjectHealthDashboard();
        disposeProjectHealthDashboard();
        assert.strictEqual(isProjectHealthDashboardOpen(), false);

        // Bounded cache verification: EnvironmentIndexService caps at 100 entries
        const envIndex = new EnvironmentIndexService();
        for (let i = 0; i < 130; i++) {
            envIndex.updateFromText(vscode.Uri.file(`/ws/pkg${i}/environment.py`), `def before_tag(context, tag):\n    pass\n`);
        }
        assert.ok(envIndex.cacheSize <= 100, `EnvironmentIndexService cache must remain bounded (<= 100), got ${envIndex.cacheSize}`);
        envIndex.dispose();
        assert.strictEqual(envIndex.cacheSize, 0);

        // Bounded cache verification: CompletionContextCache caps at 10 entries
        const completionCache = new CompletionContextCache();
        const stepRegex = /^(Given|When|Then|And|But|\*)\s+/i;
        for (let i = 0; i < 15; i++) {
            const fakeDoc = {
                uri: vscode.Uri.file(`/ws/doc_${i}.feature`),
                version: 1,
                lineCount: 1,
                getText: () => `@tag${i}\nGiven step ${i}`,
                lineAt: () => ({ text: `Given step ${i}` })
            } as unknown as vscode.TextDocument;
            await completionCache.getSnapshot(fakeDoc, stepRegex);
        }
        assert.ok(completionCache.size <= 10, `CompletionContextCache must remain bounded (<= 10), got ${completionCache.size}`);
        completionCache.dispose();
        assert.strictEqual(completionCache.size, 0);
    });

    test('Workspace folder removal evicts removed root caches, timers, and session args without affecting sibling roots', async () => {
        const rootA = vscode.Uri.file('/ws/root-a');
        const rootB = vscode.Uri.file('/ws/root-b');
        const wsFolderA: vscode.WorkspaceFolder = { uri: rootA, name: 'root-a', index: 0 };
        const wsFolderB: vscode.WorkspaceFolder = { uri: rootB, name: 'root-b', index: 1 };
        const fileA = vscode.Uri.file('/ws/root-a/features/environment.py');
        const fileB = vscode.Uri.file('/ws/root-b/features/environment.py');
        const featureA = vscode.Uri.file('/ws/root-a/features/a.feature');
        const featureB = vscode.Uri.file('/ws/root-b/features/b.feature');

        const envIndex = new EnvironmentIndexService();
        envIndex.updateFromText(fileA, 'def before_all(context):\n    pass\n');
        envIndex.updateFromText(fileB, 'def before_all(context):\n    pass\n');
        assert.strictEqual(envIndex.cacheSize, 2);

        const completionCache = new CompletionContextCache();
        const stepRegex = /^(Given|When|Then|And|But|\*)\s+/i;
        const mkDoc = (uri: vscode.Uri) => ({
            uri,
            version: 1,
            lineCount: 1,
            getText: () => 'Given a step',
            lineAt: () => ({ text: 'Given a step' })
        } as unknown as vscode.TextDocument);
        await completionCache.getSnapshot(mkDoc(featureA), stepRegex);
        await completionCache.getSnapshot(mkDoc(featureB), stepRegex);
        assert.strictEqual(completionCache.size, 2);

        setSessionExecutionArgs(featureA, '--tags=@rootA', 'behave', wsFolderA);
        setSessionExecutionArgs(featureB, '--tags=@rootB', 'behave', wsFolderB);

        const localDiscovery = new BehaveFileDiscoveryService();
        const localFeatureDiscovery = new FeatureDiscoveryService();

        // Queue pending debounce timers under both roots
        localFeatureDiscovery.debounceEvent(`change:${featureA.toString()}`, () => {}, 5000);
        localFeatureDiscovery.debounceEvent(`change:${featureB.toString()}`, () => {}, 5000);
        assert.strictEqual(localFeatureDiscovery.getResourceCounts().pendingTimers, 2);

        // Remove rootA -> rootA state evicted, rootB untouched
        envIndex.removeWorkspaceFolder(rootA);
        completionCache.removeWorkspaceFolder(rootA);
        clearWorkspaceSessionArgs(rootA);
        localFeatureDiscovery.removeWorkspaceFolder(rootA);
        localDiscovery.removeWorkspaceFolder(rootA);

        assert.strictEqual(envIndex.cacheSize, 1);
        assert.strictEqual(completionCache.size, 1);
        assert.strictEqual(getSessionExecutionArgs(featureA, 'behave', wsFolderA), undefined);
        assert.deepStrictEqual(getSessionExecutionArgs(featureB, 'behave', wsFolderB), ['--tags=@rootB']);
        assert.strictEqual(localFeatureDiscovery.getResourceCounts().pendingTimers, 1);

        // Clean up remaining rootB state
        clearWorkspaceSessionArgs(rootB);
        envIndex.dispose();
        completionCache.dispose();
        localFeatureDiscovery.dispose();
        localDiscovery.dispose();
        assert.strictEqual(localFeatureDiscovery.getResourceCounts().pendingTimers, 0);
    });

    test('Deactivate during active run releases execution reservations, watchers, and panels cleanly and allows recovery', () => {
        const wsFolder: vscode.WorkspaceFolder = {
            uri: vscode.Uri.file('/ws/deact-run'),
            name: 'deact-run',
            index: 0
        };
        const featureUri = vscode.Uri.file('/ws/deact-run/features/login.feature');

        const reservation = tryReserveExecution(featureUri, 4, 'testrun', wsFolder);
        assert.ok(reservation, 'Initial execution reservation must succeed');
        assert.strictEqual(hasOverlappingExecution(featureUri, 4, wsFolder), true);

        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        store.applyEvent({
            type: 'run_started',
            runId: 'deact-r1',
            name: 'Active Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: wsFolder.uri.toString(),
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 1,
            timestamp: 1000
        });

        discoveryService.setupWatchers();
        featureDiscoveryService.setupWatchers();
        assert.ok(discoveryService.getResourceCounts().watchers > 0);
        assert.ok(featureDiscoveryService.getResourceCounts().watchers > 0);

        // Deactivate mid-run: must release reservations, watchers, output channels, and dashboard cleanly
        assert.doesNotThrow(() => deactivate());
        assert.strictEqual(hasOverlappingExecution(featureUri, 4, wsFolder), false, 'Deactivate during run must release active execution reservations');
        assert.deepStrictEqual(discoveryService.getResourceCounts(), { watchers: 0, subscriptions: 0, pendingTimers: 0 });
        assert.deepStrictEqual(featureDiscoveryService.getResourceCounts(), { watchers: 0, subscriptions: 0, pendingTimers: 0 });
        assert.strictEqual(isProjectHealthDashboardOpen(), false);

        // Recovery: subsequent reservation succeeds cleanly without stranded locks
        const nextReservation = tryReserveExecution(featureUri, 4, 'testrun', wsFolder);
        assert.ok(nextReservation, 'Subsequent reservation after deactivate must succeed cleanly');
        nextReservation.release();
        assert.strictEqual(hasOverlappingExecution(featureUri, 4, wsFolder), false);

        store.dispose();
    });
});
