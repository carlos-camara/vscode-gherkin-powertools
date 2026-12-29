import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    calculateHealthMetrics,
    disposeProjectHealthDashboard,
    getDashboardHtml,
    handleHealthDashboardMessage,
    isAllowedDashboardSourceUri,
    isProjectHealthDashboardOpen,
    showProjectHealthDashboard
} from '../../statistics';
import { AntiPatternEngine } from '../../antiPatternEngine';
import { WorkspaceGraph, WorkspaceGraphGeneration, FeatureNode, ScenarioNode, StepNode, StepDefNode, TagNode } from '../../graph';
import { SymbolCache } from '../../cache';
import { ExecutionResultStore } from '../../executionInspector/store';
import type { ExecutionCapabilities } from '../../executionInspector/models';

interface MockPanelHarness {
    panel: vscode.WebviewPanel;
    getHtmlHistory: () => string[];
    getLatestHtml: () => string;
    getMessageListenerCount: () => number;
    emitMessage: (message: unknown) => Promise<void>;
    dispose: () => void;
    revealCount: () => number;
}

function createMockPanelHarness(): MockPanelHarness {
    const htmlHistory: string[] = [];
    const disposeListeners: Array<() => void> = [];
    let messageListener: ((msg: unknown) => Promise<void> | void) | undefined;
    let activeMessageListeners = 0;
    let reveals = 0;
    let disposed = false;

    const panel = {
        webview: {
            cspSource: 'https://*.vscode-cdn.net',
            asWebviewUri: (uri: vscode.Uri) => vscode.Uri.parse(`https://file+.vscode-resource.vscode-cdn.net${uri.path}`),
            get html(): string {
                return htmlHistory[htmlHistory.length - 1] ?? '';
            },
            set html(value: string) {
                if (disposed) {
                    throw new Error('Cannot write HTML to a disposed WebviewPanel');
                }
                htmlHistory.push(value);
            },
            onDidReceiveMessage: (cb: (msg: unknown) => Promise<void> | void) => {
                messageListener = cb;
                activeMessageListeners++;
                return {
                    dispose: () => {
                        if (messageListener === cb) {
                            messageListener = undefined;
                        }
                        activeMessageListeners = Math.max(0, activeMessageListeners - 1);
                    }
                };
            }
        },
        reveal: () => {
            reveals++;
        },
        onDidDispose: (cb: () => void) => {
            disposeListeners.push(cb);
            return { dispose: () => {} };
        },
        dispose: () => {
            if (disposed) return;
            disposed = true;
            for (const cb of [...disposeListeners]) {
                cb();
            }
        }
    } as unknown as vscode.WebviewPanel;

    return {
        panel,
        getHtmlHistory: () => htmlHistory,
        getLatestHtml: () => htmlHistory[htmlHistory.length - 1] ?? '',
        getMessageListenerCount: () => activeMessageListeners,
        emitMessage: async (message: unknown) => {
            if (messageListener) {
                await messageListener(message);
            }
        },
        dispose: () => panel.dispose(),
        revealCount: () => reveals
    };
}

function createMockContext(version: string = '1.9.0'): vscode.ExtensionContext {
    const store: Record<string, unknown> = {};
    return {
        extensionUri: vscode.Uri.file(path.resolve(__dirname, '../../..')),
        extension: {
            packageJSON: { version }
        },
        workspaceState: {
            get: <T>(key: string, defaultValue?: T) => (store[key] !== undefined ? (store[key] as T) : defaultValue),
            update: async (key: string, value: unknown) => {
                if (value === undefined) {
                    delete store[key];
                } else {
                    store[key] = value;
                }
            }
        }
    } as unknown as vscode.ExtensionContext;
}

function buildGraphGeneration(options: {
    featureCount: number;
    scenariosPerFeature: number;
    stepsPerScenario: number;
    undefinedEveryNSteps?: number;
    tagCount?: number;
    unusedStepDefs?: number;
    rootPrefix?: string;
}): WorkspaceGraphGeneration {
    const nodes = new Map<string, any>();
    const uriToNodes = new Map<string, Set<string>>();
    const unresolvedSteps = new Set<string>();
    const rootPrefix = options.rootPrefix ?? 'file:///workspace/project';

    const addNode = (node: any) => {
        nodes.set(node.id, node);
        if (node.uri) {
            if (!uriToNodes.has(node.uri)) {
                uriToNodes.set(node.uri, new Set());
            }
            uriToNodes.get(node.uri)!.add(node.id);
        }
    };

    const pyUri = `${rootPrefix}/features/steps/shared_steps.py`;
    const resolvedDefId = `${pyUri}:2`;
    const resolvedDef: StepDefNode = {
        id: resolvedDefId,
        type: 'StepDefinition',
        uri: pyUri,
        line: 2,
        pattern: 'a defined step',
        matcherType: 'parse',
        semanticType: 'given',
        pythonFile: pyUri,
        usages: []
    };
    addNode(resolvedDef);

    const unusedCount = options.unusedStepDefs ?? 0;
    for (let u = 0; u < unusedCount; u++) {
        const defId = `${pyUri}:${10 + u * 3}`;
        addNode({
            id: defId,
            type: 'StepDefinition',
            uri: pyUri,
            line: 10 + u * 3,
            pattern: `unused step pattern ${u}`,
            matcherType: 'parse',
            semanticType: 'then',
            pythonFile: pyUri,
            usages: []
        } as StepDefNode);
    }

    const tagCount = options.tagCount ?? 0;
    const tagNodes: TagNode[] = [];
    for (let t = 0; t < tagCount; t++) {
        const tagNode: TagNode = {
            id: `Tag:@tag_${t}`,
            type: 'Tag',
            uri: '',
            line: 0,
            name: `@tag_${t}`,
            targets: []
        };
        tagNodes.push(tagNode);
        nodes.set(tagNode.id, tagNode);
    }

    let globalStepIndex = 0;
    for (let f = 0; f < options.featureCount; f++) {
        const featureUri = `${rootPrefix}/features/feature_${f}.feature`;
        const featureId = `${featureUri}:1`;
        const featureTags = tagNodes.length > 0 ? [tagNodes[f % tagNodes.length].name] : [];
        const featureNode: FeatureNode = {
            id: featureId,
            type: 'Feature',
            uri: featureUri,
            line: 1,
            name: `Feature ${f}`,
            tags: featureTags,
            children: []
        };

        for (let s = 0; s < options.scenariosPerFeature; s++) {
            const scLine = 3 + s * (options.stepsPerScenario + 2);
            const scId = `${featureUri}:${scLine}`;
            const stepIds: string[] = [];

            for (let k = 0; k < options.stepsPerScenario; k++) {
                globalStepIndex++;
                const stepLine = scLine + 1 + k;
                const stepId = `${featureUri}:${stepLine}`;
                const isUndefined = Boolean(
                    options.undefinedEveryNSteps && globalStepIndex % options.undefinedEveryNSteps === 0
                );
                const stepNode: StepNode = {
                    id: stepId,
                    type: 'Step',
                    uri: featureUri,
                    line: stepLine,
                    keyword: k === 0 ? 'Given' : 'When',
                    text: isUndefined ? `an undefined step ${globalStepIndex}` : 'a defined step',
                    parent: scId,
                    definitionId: isUndefined ? undefined : resolvedDefId,
                    resolutionStatus: isUndefined ? 'undefined' : 'resolved'
                };
                addNode(stepNode);
                stepIds.push(stepId);
                if (isUndefined) {
                    unresolvedSteps.add(stepId);
                } else {
                    resolvedDef.usages.push(stepId);
                }
            }

            const scNode: ScenarioNode = {
                id: scId,
                type: 'Scenario',
                uri: featureUri,
                line: scLine,
                name: `Scenario ${f}-${s}`,
                tags: [],
                parent: featureId,
                steps: stepIds,
                examples: []
            };
            addNode(scNode);
            featureNode.children.push(scId);

            if (tagNodes.length > 0) {
                const assignedTag = tagNodes[f % tagNodes.length];
                assignedTag.targets.push(scId);
            }
        }

        addNode(featureNode);
    }

    return new WorkspaceGraphGeneration(1, nodes, uriToNodes, unresolvedSteps, new Map());
}

suite('Health Dashboard Regression Scenarios Suite', () => {
    const originalCreateWebviewPanel = vscode.window.createWebviewPanel;
    const originalWithProgress = vscode.window.withProgress;

    teardown(() => {
        disposeProjectHealthDashboard();
        vscode.window.createWebviewPanel = originalCreateWebviewPanel;
        vscode.window.withProgress = originalWithProgress;
    });

    test('Normal success case: metrics, filters, navigation, and refresh remain isolated before, during, and after runtime execution', async () => {
        // 1. Static architecture boundary: statistics.ts never imports runtime execution modules
        const statisticsSource = fs.readFileSync(path.resolve(__dirname, '../../../src/statistics.ts'), 'utf8');
        assert.strictEqual(
            /from\s+['"].*(executionInspector|testController|\/execution)['"]/.test(statisticsSource),
            false,
            'Health Dashboard (statistics.ts) must never import runtime execution modules'
        );

        const harness = createMockPanelHarness();
        const context = createMockContext('1.9.0');
        const symbolCache = new SymbolCache();
        const generation = buildGraphGeneration({
            featureCount: 2,
            scenariosPerFeature: 2,
            stepsPerScenario: 3,
            undefinedEveryNSteps: 6,
            tagCount: 2,
            unusedStepDefs: 1
        });
        const fakeGraph = {
            initialize: async () => {},
            currentGeneration: generation
        } as unknown as WorkspaceGraph;

        vscode.window.createWebviewPanel = () => harness.panel;
        vscode.window.withProgress = async (_opts: any, task: any) =>
            task({ report: () => {} } as any, { isCancellationRequested: false } as any);

        // Runtime execution store completely separate from static quality metrics
        const executionStore = new ExecutionResultStore();
        try {
            // Phase A: Before execution
            await showProjectHealthDashboard(context, fakeGraph, symbolCache);
            assert.strictEqual(isProjectHealthDashboardOpen(), true);
            const metricsBefore = await calculateHealthMetrics(fakeGraph, symbolCache);
            const htmlBefore = harness.getLatestHtml();

            assert.strictEqual(metricsBefore.totalFiles, 2);
            assert.strictEqual(metricsBefore.totalFeatures, 2);
            assert.strictEqual(metricsBefore.totalScenarios, 4);
            assert.strictEqual(metricsBefore.totalSteps, 12);
            assert.strictEqual(metricsBefore.undefinedSteps.length, 2);
            assert.strictEqual(metricsBefore.stepAnalysis.unusedSteps.length, 1);
            // Verify tagFrequencies[].files preserves canonical file:// URIs (not truncated split(':')[1])
            assert.strictEqual(metricsBefore.tagFrequencies[0].files[0], 'file:///workspace/project/features/feature_0.feature');
            assert.ok(htmlBefore.includes('Health Balance'));
            assert.ok(htmlBefore.includes('id="feature-filter"'));
            assert.ok(htmlBefore.includes('data-action="filter-type"'));
            assert.ok(htmlBefore.includes('data-action="refresh"'));
            assert.ok(htmlBefore.includes('data-action="open-file"'));

            // Phase B: During active execution with runtime failures in ExecutionResultStore
            const runId = 'exec-run-isolation-1';
            const capabilities: ExecutionCapabilities = {
                scenarioStatus: true,
                stepStatus: true,
                stepDurations: true,
                stepTimestamps: true,
                hookDurations: true,
                structuredAssertionDiff: true,
                executionLogs: true,
                stepOutput: true,
                sourceNavigation: true,
                debugging: true,
                outlineExampleGranularity: true
            };
            executionStore.applyEvent({
                type: 'run_started',
                runId,
                name: 'All Features',
                framework: 'behave',
                mode: 'run',
                workspaceId: 'ws-1',
                workspaceName: 'project',
                capabilities,
                totalSelected: 1,
                timestamp: 1000
            });
            executionStore.applyEvent({
                type: 'scenario_started',
                runId,
                scenarioId: 'sc-runtime-1',
                featureName: 'Feature 0',
                featureUri: 'file:///workspace/project/features/feature_0.feature',
                scenarioName: 'Scenario 0-0',
                line: 3,
                timestamp: 1010
            });
            executionStore.applyEvent({
                type: 'scenario_finished',
                runId,
                scenarioId: 'sc-runtime-1',
                status: 'failed',
                durationMs: 40,
                endTime: 1050,
                error: { message: 'AssertionError: runtime failure only' }
            });

            // Refresh Dashboard while execution is still running
            await showProjectHealthDashboard(context, fakeGraph, symbolCache);
            const metricsDuring = await calculateHealthMetrics(fakeGraph, symbolCache);
            const htmlDuring = harness.getLatestHtml();

            assert.deepStrictEqual(metricsDuring.scores, metricsBefore.scores, 'Active runtime failures must not alter static health scores');
            assert.strictEqual(htmlDuring.includes('AssertionError: runtime failure only'), false, 'Runtime error text must never leak into static Health Dashboard');
            const activeRun = executionStore.getRun(runId);
            assert.strictEqual(activeRun?.status, 'running', 'Dashboard refresh must not mutate active ExecutionResultStore run');
            assert.strictEqual(activeRun?.scenarios.filter(s => s.status === 'failed').length, 1);

            // Navigation and refresh message handling during active execution
            const openedTargets: Array<{ uri: string; line?: number }> = [];
            const executedCommands: string[] = [];
            const navOk = await handleHealthDashboardMessage(
                {
                    command: 'openFile',
                    uri: 'file:///workspace/project/features/feature_0.feature',
                    line: 3
                },
                {
                    metrics: metricsDuring,
                    symbolCache,
                    isPanelActive: () => true,
                    openFile: async (uri, line) => {
                        openedTargets.push({ uri: uri.toString(), line });
                    }
                }
            );
            assert.strictEqual(navOk, true);
            assert.strictEqual(openedTargets.length, 1);
            assert.strictEqual(openedTargets[0].line, 3);

            const refreshOk = await handleHealthDashboardMessage(
                { command: 'refresh' },
                {
                    metrics: metricsDuring,
                    symbolCache,
                    isPanelActive: () => true,
                    executeCommand: async (cmd) => {
                        executedCommands.push(cmd);
                    }
                }
            );
            assert.strictEqual(refreshOk, true);
            assert.deepStrictEqual(executedCommands, ['gherkinPowerTools.showGherkinHealth']);

            // Phase C: After execution finishes
            executionStore.applyEvent({
                type: 'run_finished',
                runId,
                timestamp: 1100,
                status: 'failed'
            });
            await showProjectHealthDashboard(context, fakeGraph, symbolCache);
            const metricsAfter = await calculateHealthMetrics(fakeGraph, symbolCache);
            assert.deepStrictEqual(metricsAfter.scores, metricsBefore.scores);
            assert.strictEqual(executionStore.getRun(runId)?.status, 'failed');
            assert.strictEqual(harness.revealCount(), 2, 'Refreshing an open dashboard should reveal the existing panel rather than spawning duplicates');
        } finally {
            executionStore.dispose();
        }
    });

    test('Index refresh & stale concurrent refresh race: newer refresh wins and late slower refresh never overwrites HTML or errors', async () => {
        const harness = createMockPanelHarness();
        const context = createMockContext('1.9.0');
        const symbolCache = new SymbolCache();

        const initialGen = buildGraphGeneration({
            featureCount: 1,
            scenariosPerFeature: 1,
            stepsPerScenario: 2,
            undefinedEveryNSteps: 2
        });
        const refreshedGen = buildGraphGeneration({
            featureCount: 3,
            scenariosPerFeature: 2,
            stepsPerScenario: 2,
            undefinedEveryNSteps: 0
        });

        let activeGen = initialGen;
        let resolveSlowInit: (() => void) | undefined;
        let rejectSlowInit: ((err: Error) => void) | undefined;
        let initCalls = 0;

        const racyGraph = {
            initialize: async () => {
                initCalls++;
                if (initCalls === 1) {
                    // First refresh stalls while a newer refresh completes
                    await new Promise<void>((resolve, reject) => {
                        resolveSlowInit = resolve;
                        rejectSlowInit = reject;
                    });
                    activeGen = initialGen;
                    return;
                }
                if (initCalls === 2) {
                    activeGen = refreshedGen;
                    return;
                }
                if (initCalls === 3) {
                    // Third call will fail AFTER a fourth call succeeds
                    await new Promise<void>((_, reject) => {
                        rejectSlowInit = reject;
                    });
                }
                activeGen = refreshedGen;
            },
            get currentGeneration() {
                return activeGen;
            }
        } as unknown as WorkspaceGraph;

        vscode.window.createWebviewPanel = () => harness.panel;
        vscode.window.withProgress = async (_opts: any, task: any) =>
            task({ report: () => {} } as any, { isCancellationRequested: false } as any);

        // Start slow refresh #1, then immediately start fast refresh #2
        const slowRefresh1 = showProjectHealthDashboard(context, racyGraph, symbolCache);
        const fastRefresh2 = showProjectHealthDashboard(context, racyGraph, symbolCache);
        await fastRefresh2;

        const htmlAfterFast = harness.getLatestHtml();
        assert.ok(htmlAfterFast.includes('No anti-patterns found'), 'Fast refreshed index (0 undefined steps) must render clean dashboard');

        // Now complete slow refresh #1 (with stale initialGen that had undefined steps)
        resolveSlowInit!();
        await slowRefresh1;

        assert.strictEqual(
            harness.getLatestHtml(),
            htmlAfterFast,
            'Late stale refresh must not overwrite newer Dashboard HTML'
        );

        // Now start refresh #3 that will throw, superseded by healthy refresh #4
        const failingRefresh3 = showProjectHealthDashboard(context, racyGraph, symbolCache);
        const healthyRefresh4 = showProjectHealthDashboard(context, racyGraph, symbolCache);
        await healthyRefresh4;
        const htmlAfterHealthy4 = harness.getLatestHtml();

        rejectSlowInit!(new Error('Stale index failure'));
        await failingRefresh3;

        assert.strictEqual(
            harness.getLatestHtml(),
            htmlAfterHealthy4,
            'Late rejected refresh must not clobber newer healthy Dashboard with an error screen'
        );
        assert.strictEqual(harness.getMessageListenerCount(), 1, 'Exactly one active message listener must remain attached');
    });

    test('No project (0 workspace folders & empty graph): renders cleanly with balanced DOM and blocks out-of-scope navigation', async () => {
        const harness = createMockPanelHarness();
        // Minimal context without context.extension to verify defensive fallback
        const minimalContext = {
            workspaceState: {
                get: () => undefined,
                update: async () => {}
            }
        } as unknown as vscode.ExtensionContext;
        const symbolCache = new SymbolCache();
        const emptyGraph = {
            initialize: async () => {},
            currentGeneration: new WorkspaceGraphGeneration(0, new Map(), new Map(), new Set(), new Map())
        } as unknown as WorkspaceGraph;

        const originalFoldersDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders');
        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            get: () => [],
            configurable: true
        });

        vscode.window.createWebviewPanel = () => harness.panel;
        vscode.window.withProgress = async (_opts: any, task: any) =>
            task({ report: () => {} } as any, { isCancellationRequested: false } as any);

        try {
            await showProjectHealthDashboard(minimalContext, emptyGraph, symbolCache);
            assert.strictEqual(isProjectHealthDashboardOpen(), true);
            const html = harness.getLatestHtml();

            assert.ok(html.includes('Gherkin Health'));
            assert.ok(html.includes('v1.9.0'));
            assert.ok(html.includes('No anti-patterns found'));
            assert.ok(html.includes('No scenarios found.'));
            assert.ok(html.includes('No features found.'));
            // Verify balanced hide-on-search open/close structure
            const hideOpenCount = (html.match(/<div class="hide-on-search">/g) || []).length;
            assert.strictEqual(hideOpenCount, 2);

            const emptyMetrics = await calculateHealthMetrics(emptyGraph, symbolCache);
            assert.strictEqual(emptyMetrics.totalFiles, 0);
            assert.strictEqual(emptyMetrics.totalFeatures, 0);
            assert.strictEqual(emptyMetrics.totalScenarios, 0);
            assert.strictEqual(emptyMetrics.totalSteps, 0);

            // Navigation to an arbitrary host file when no project is open must be rejected
            const navBlocked = await handleHealthDashboardMessage(
                { command: 'openFile', uri: 'file:///etc/passwd', line: 1 },
                {
                    metrics: emptyMetrics,
                    symbolCache,
                    workspaceFolders: [],
                    enforceSourceScope: true,
                    isPanelActive: () => true
                }
            );
            assert.strictEqual(navBlocked, false, 'Out-of-scope navigation must be blocked when no project is open');
        } finally {
            if (originalFoldersDescriptor) {
                Object.defineProperty(vscode.workspace, 'workspaceFolders', originalFoldersDescriptor);
            }
        }
    });

    test('Large graph: O(F+S) metrics stay fast and Dashboard HTML bounds DOM items and inline script payloads', async () => {
        const symbolCache = new SymbolCache();
        const largeGen = buildGraphGeneration({
            featureCount: 300,
            scenariosPerFeature: 5,
            stepsPerScenario: 6,
            undefinedEveryNSteps: 15,
            tagCount: 250,
            unusedStepDefs: 20
        });
        const largeGraph = {
            initialize: async () => {},
            currentGeneration: largeGen
        } as unknown as WorkspaceGraph;

        const startMs = Date.now();
        const metrics = await calculateHealthMetrics(largeGraph, symbolCache);
        const calcElapsedMs = Date.now() - startMs;

        assert.strictEqual(metrics.totalFiles, 300);
        assert.strictEqual(metrics.totalFeatures, 300);
        assert.strictEqual(metrics.totalScenarios, 1500);
        assert.strictEqual(metrics.totalSteps, 9000);
        assert.strictEqual(metrics.undefinedSteps.length, 600);
        assert.strictEqual(metrics.largestFeatures.length, 10);
        assert.strictEqual(metrics.largestScenarios.length, 10);
        assert.strictEqual(metrics.tagFrequencies.length, 250);
        assert.ok(
            calcElapsedMs < 2000,
            `Large graph (300 features / 9,000 steps) calculateHealthMetrics should stay well under 2000ms, took ${calcElapsedMs}ms`
        );

        const engine = new AntiPatternEngine();
        const recs = engine.generateAntiPatterns(largeGraph, metrics, {});
        const html = getDashboardHtml(metrics, recs, '1.9.0', [], 0);

        // Verify DOM truncation bounds on large anti-pattern lists (MAX_FILES = 30)
        assert.ok(
            html.includes('more files not shown'),
            'Large anti-pattern file lists must cap rendered DOM files at MAX_FILES (30)'
        );
        // Verify huge raw `metrics` / `recs` JSON blobs are no longer embedded into the inline script
        assert.strictEqual(html.includes('const metrics = '), false, 'Inline script must not serialize full ProjectHealthMetrics blob');
        assert.strictEqual(html.includes('const recs = '), false, 'Inline script must not serialize full AntiPattern[] blob');
        assert.ok(html.includes(`const recommendationCount = ${recs.length};`));
        // Verify tagsData is bounded to <= 200 entries even when 250 tags exist
        const tagsDataMatch = html.match(/const tagsData = (\[[\s\S]*?\]);/);
        assert.ok(tagsDataMatch, 'Expected bounded tagsData inline JSON');
        const parsedTagsData = JSON.parse(tagsDataMatch![1]);
        assert.strictEqual(parsedTagsData.length, 200, 'Inline tagsData must be capped at 200 entries');
        assert.ok(html.length < 500_000, `Bounded large-graph Dashboard HTML should stay under 500 KB, got ${html.length} bytes`);
    });

    test('Failure paths: error recovery, mid-refresh disposal, untrusted autoFix, and malformed messages leave no inconsistent state', async () => {
        const harness = createMockPanelHarness();
        const context = createMockContext('1.9.0');
        const symbolCache = new SymbolCache();

        let shouldFail = true;
        let resolveMidDispose: (() => void) | undefined;
        let pauseForDispose = false;

        const flakyGraph = {
            initialize: async () => {
                if (pauseForDispose) {
                    await new Promise<void>(resolve => {
                        resolveMidDispose = resolve;
                    });
                    return;
                }
                if (shouldFail) {
                    throw new Error('Simulated graph failure <script>alert(1)</script>');
                }
            },
            currentGeneration: buildGraphGeneration({
                featureCount: 1,
                scenariosPerFeature: 1,
                stepsPerScenario: 2
            })
        } as unknown as WorkspaceGraph;

        vscode.window.createWebviewPanel = () => harness.panel;
        vscode.window.withProgress = async (_opts: any, task: any) =>
            task({ report: () => {} } as any, { isCancellationRequested: false } as any);

        // 1. Calculation failure renders escaped error HTML (no XSS) and keeps panel recoverable
        await showProjectHealthDashboard(context, flakyGraph, symbolCache);
        const errorHtml = harness.getLatestHtml();
        assert.ok(errorHtml.includes('Error generating dashboard'));
        assert.ok(errorHtml.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
        assert.strictEqual(errorHtml.includes('<script>alert(1)</script>'), false);

        // 2. Subsequent refresh recovers cleanly on the same panel
        shouldFail = false;
        await showProjectHealthDashboard(context, flakyGraph, symbolCache);
        assert.ok(harness.getLatestHtml().includes('Health Balance'));
        assert.strictEqual(harness.getMessageListenerCount(), 1);

        // 3. Untrusted workspace blocks autoFix without invoking step generation
        const healthyMetrics = await calculateHealthMetrics(flakyGraph, symbolCache);
        let createStepsCalled = false;
        const autoFixBlocked = await handleHealthDashboardMessage(
            { command: 'autoFix', ruleId: 'undefined-steps' },
            {
                metrics: healthyMetrics,
                symbolCache,
                isPanelActive: () => true,
                isWorkspaceTrusted: () => false,
                batchCreateSteps: async () => {
                    createStepsCalled = true;
                    return undefined;
                }
            }
        );
        assert.strictEqual(autoFixBlocked, false);
        assert.strictEqual(createStepsCalled, false);

        // 4. Malformed / hostile messages are rejected cleanly
        assert.strictEqual(
            await handleHealthDashboardMessage(
                { command: 'openFile', uri: 'javascript:alert(1)', line: 1 },
                { metrics: healthyMetrics, symbolCache, isPanelActive: () => true }
            ),
            false
        );
        assert.strictEqual(
            await handleHealthDashboardMessage(
                { command: 'unknownEvilCommand' },
                { metrics: healthyMetrics, symbolCache, isPanelActive: () => true }
            ),
            false
        );

        // 5. Panel disposed mid-refresh does not write to disposed panel or retain listeners
        pauseForDispose = true;
        const pendingRefresh = showProjectHealthDashboard(context, flakyGraph, symbolCache);
        harness.dispose();
        assert.strictEqual(isProjectHealthDashboardOpen(), false);
        assert.strictEqual(harness.getMessageListenerCount(), 0);

        resolveMidDispose!();
        await pendingRefresh;
        assert.strictEqual(isProjectHealthDashboardOpen(), false);
        assert.strictEqual(harness.getMessageListenerCount(), 0);
    });

    test('Framework-aware Dashboard: allows frameworkSummary uncertainty URIs while blocking out-of-scope paths and keeping pytest-bdd runtime runs isolated', async () => {
        const harness = createMockPanelHarness();
        const context = createMockContext('1.9.0');
        const symbolCache = new SymbolCache();
        const generation = buildGraphGeneration({
            featureCount: 1,
            scenariosPerFeature: 1,
            stepsPerScenario: 2
        });
        const fakeGraph = {
            initialize: async () => {},
            currentGeneration: generation
        } as unknown as WorkspaceGraph;

        vscode.window.createWebviewPanel = () => harness.panel;
        vscode.window.withProgress = async (_opts: any, task: any) =>
            task({ report: () => {} } as any, { isCancellationRequested: false } as any);

        const baseMetrics = await calculateHealthMetrics(fakeGraph, symbolCache);
        const uncertaintyUri = vscode.Uri.file('/external-symlink/pytest_root/tests/test_dynamic.py');
        const metricsWithUncertainty = {
            ...baseMetrics,
            frameworkSummary: {
                frameworksDetected: ['behave', 'pytest-bdd'] as const,
                featureCountsByFramework: {
                    behave: 1,
                    pytestBdd: 1,
                    ambiguous: 0
                },
                staticCompleteness: 'partial' as const,
                uncertainStepCount: 1,
                unboundFeatureCount: 0,
                dynamicBindingCount: 1,
                uncertainties: [
                    {
                        kind: 'dynamic_binding',
                        uri: uncertaintyUri.toString(),
                        line: 12,
                        message: 'Static analysis cannot resolve dynamic path expressions.'
                    }
                ]
            }
        };

        assert.strictEqual(
            isAllowedDashboardSourceUri(uncertaintyUri, metricsWithUncertainty, []),
            true,
            'Dashboard source URI allowlist must allow frameworkSummary uncertainty URIs'
        );
        assert.strictEqual(
            isAllowedDashboardSourceUri(vscode.Uri.file('/etc/shadow'), metricsWithUncertainty, []),
            false,
            'Dashboard source URI allowlist must still reject unrelated host files'
        );

        const opened: string[] = [];
        const navOk = await handleHealthDashboardMessage(
            { command: 'openFile', uri: uncertaintyUri.toString(), line: 12 },
            {
                metrics: metricsWithUncertainty,
                symbolCache,
                workspaceFolders: [],
                enforceSourceScope: true,
                isPanelActive: () => true,
                openFile: async (u) => { opened.push(u.toString()); }
            }
        );
        assert.strictEqual(navOk, true);
        assert.strictEqual(opened.length, 1);

        // Active pytest-bdd execution in ExecutionResultStore must remain isolated from Dashboard refresh
        const store = new ExecutionResultStore();
        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'pytest-dash-isolation',
                name: 'pytest-bdd run',
                framework: 'pytest-bdd',
                mode: 'run',
                workspaceId: 'ws-pytest',
                capabilities: {
                    scenarioStatus: true,
                    stepStatus: true,
                    stepDurations: false,
                    stepTimestamps: false,
                    hookDurations: true,
                    structuredAssertionDiff: true,
                    executionLogs: true,
                    stepOutput: false,
                    sourceNavigation: true,
                    debugging: true,
                    outlineExampleGranularity: true
                },
                totalSelected: 1,
                timestamp: 1000
            });
            await showProjectHealthDashboard(context, fakeGraph, symbolCache);
            assert.strictEqual(store.getRun('pytest-dash-isolation')?.status, 'running');
            assert.strictEqual(harness.getLatestHtml().includes('pytest-dash-isolation'), false);
        } finally {
            store.dispose();
        }
    });
});
