import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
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

    interface DomNode {
        tagName: string;
        attrs: Map<string, string>;
        style: Record<string, string>;
        children: DomNode[];
        text: string;
        parentElement: DomNode | null;
        value: string;
        open: boolean;
        listeners: Map<string, Array<(ev: any) => void>>;
        id: string;
        className: string;
        classList: {
            add: (...cls: string[]) => void;
            remove: (...cls: string[]) => void;
            toggle: (cls: string) => boolean;
            contains: (cls: string) => boolean;
        };
        getAttribute: (name: string) => string | null;
        setAttribute: (name: string, val: string) => void;
        hasAttribute: (name: string) => boolean;
        appendChild: (child: DomNode) => DomNode;
        addEventListener: (type: string, cb: (ev: any) => void) => void;
        dispatchEvent: (ev: any) => boolean;
        click: () => void;
        focus: () => void;
        select: () => void;
        scrollIntoView: () => void;
        getBoundingClientRect: () => { top: number; left: number; width: number; height: number };
        querySelector: (selector: string) => DomNode | null;
        querySelectorAll: (selector: string) => DomNode[];
        closest: (selector: string) => DomNode | null;
        readonly nextElementSibling: DomNode | null;
        readonly previousElementSibling: DomNode | null;
        textContent: string;
    }

    function decodeHtmlEntities(input: string): string {
        return input
            .replace(/&quot;/g, '"')
            .replace(/&#39;/g, "'")
            .replace(/&lt;/g, '<')
            .replace(/&gt;/g, '>')
            .replace(/&amp;/g, '&');
    }

    function matchesSimpleSelector(el: DomNode, selector: string): boolean {
        if (el.tagName === '#text' || el.tagName === '#root') return false;
        const trimmed = selector.trim();
        if (!trimmed) return false;
        const attrRegex = /\[([^\]=]+)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\]/g;
        let base = trimmed;
        let m: RegExpExecArray | null;
        while ((m = attrRegex.exec(trimmed)) !== null) {
            const attrName = m[1].trim();
            const expected = m[2] ?? m[3] ?? m[4];
            if (expected === undefined) {
                if (!el.hasAttribute(attrName)) return false;
            } else if (el.getAttribute(attrName) !== expected) {
                return false;
            }
        }
        base = base.replace(attrRegex, '');
        const idMatch = base.match(/#([A-Za-z0-9_-]+)/);
        if (idMatch && el.id !== idMatch[1]) return false;
        base = base.replace(/#[A-Za-z0-9_-]+/g, '');
        const classes = base.match(/\.([A-Za-z0-9_-]+)/g) || [];
        for (const c of classes) {
            if (!el.classList.contains(c.slice(1))) return false;
        }
        const tagPart = base.replace(/\.[A-Za-z0-9_-]+/g, '').trim();
        if (tagPart && tagPart !== '*' && el.tagName.toLowerCase() !== tagPart.toLowerCase()) {
            return false;
        }
        return true;
    }

    function splitSelectorTokens(part: string): string[] {
        const tokens: string[] = [];
        let cur = '';
        let bracketDepth = 0;
        let quote: string | null = null;
        for (let i = 0; i < part.length; i++) {
            const ch = part[i];
            if (quote) {
                cur += ch;
                if (ch === quote) quote = null;
            } else if (ch === '"' || ch === "'") {
                quote = ch;
                cur += ch;
            } else if (ch === '[') {
                bracketDepth++;
                cur += ch;
            } else if (ch === ']') {
                bracketDepth = Math.max(0, bracketDepth - 1);
                cur += ch;
            } else if (/\s/.test(ch) && bracketDepth === 0) {
                if (cur) {
                    tokens.push(cur);
                    cur = '';
                }
            } else {
                cur += ch;
            }
        }
        if (cur) tokens.push(cur);
        return tokens;
    }

    function matchesSelector(el: DomNode, selector: string): boolean {
        return selector.split(',').some(part => {
            const tokens = splitSelectorTokens(part.trim());
            if (tokens.length === 0) return false;
            if (!matchesSimpleSelector(el, tokens[tokens.length - 1])) return false;
            let cur = el.parentElement;
            for (let idx = tokens.length - 2; idx >= 0; idx--) {
                let found = false;
                while (cur) {
                    if (matchesSimpleSelector(cur, tokens[idx])) {
                        found = true;
                        cur = cur.parentElement;
                        break;
                    }
                    cur = cur.parentElement;
                }
                if (!found) return false;
            }
            return true;
        });
    }

    function scanScriptElements(html: string): { htmlWithoutScripts: string; inlineScripts: string[] } {
        const lower = html.toLowerCase();
        const inlineScripts: string[] = [];
        const chunks: string[] = [];
        let cursor = 0;

        while (cursor < html.length) {
            const openIdx = lower.indexOf('<script', cursor);
            if (openIdx === -1) {
                chunks.push(html.slice(cursor));
                break;
            }
            const afterOpen = lower[openIdx + 7];
            if (afterOpen && !/[\s/>]/.test(afterOpen)) {
                chunks.push(html.slice(cursor, openIdx + 7));
                cursor = openIdx + 7;
                continue;
            }
            chunks.push(html.slice(cursor, openIdx));
            const openEnd = html.indexOf('>', openIdx + 7);
            if (openEnd === -1) {
                break;
            }
            const openAttrs = html.slice(openIdx + 7, openEnd);
            const contentStart = openEnd + 1;

            let closeIdx = lower.indexOf('</script', contentStart);
            let closeEnd = -1;
            while (closeIdx !== -1) {
                const afterClose = lower[closeIdx + 8];
                if (!afterClose || /[\s>]/.test(afterClose)) {
                    closeEnd = html.indexOf('>', closeIdx + 8);
                    break;
                }
                closeIdx = lower.indexOf('</script', closeIdx + 8);
            }
            if (closeIdx === -1 || closeEnd === -1) {
                break;
            }
            if (!/\bsrc\s*=/.test(openAttrs)) {
                inlineScripts.push(html.slice(contentStart, closeIdx));
            }
            cursor = closeEnd + 1;
        }

        return {
            htmlWithoutScripts: chunks.join(''),
            inlineScripts
        };
    }

    function runDashboardInDom(html: string, initialState?: unknown) {
        let activeElement: DomNode | null = null;
        const postedMessages: any[] = [];
        let savedState: unknown = initialState;
        const docListeners = new Map<string, Array<(ev: any) => void>>();
        const winListeners = new Map<string, Array<(ev: any) => void>>();

        const createNode = (tagName: string, attrs = new Map<string, string>(), text = ''): DomNode => {
            const styleObj: Record<string, string> = {};
            const rawStyle = attrs.get('style') || '';
            for (const decl of rawStyle.split(';')) {
                const colonIdx = decl.indexOf(':');
                if (colonIdx > 0) {
                    const prop = decl.slice(0, colonIdx).trim().replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
                    styleObj[prop] = decl.slice(colonIdx + 1).trim();
                }
            }
            const getClasses = () => (attrs.get('class') || '').split(/\s+/).filter(Boolean);
            const setClasses = (list: string[]) => attrs.set('class', Array.from(new Set(list)).join(' '));

            const node: DomNode = {
                tagName: tagName.toUpperCase(),
                attrs,
                style: styleObj,
                children: [],
                text,
                parentElement: null,
                value: attrs.get('value') || '',
                open: attrs.has('open'),
                listeners: new Map(),
                get id() { return attrs.get('id') || ''; },
                set id(val: string) { attrs.set('id', val); },
                get className() { return attrs.get('class') || ''; },
                set className(val: string) { attrs.set('class', val); },
                classList: {
                    add: (...cls: string[]) => setClasses([...getClasses(), ...cls]),
                    remove: (...cls: string[]) => setClasses(getClasses().filter(c => !cls.includes(c))),
                    toggle: (cls: string) => {
                        const cur = getClasses();
                        if (cur.includes(cls)) {
                            setClasses(cur.filter(c => c !== cls));
                            return false;
                        }
                        setClasses([...cur, cls]);
                        return true;
                    },
                    contains: (cls: string) => getClasses().includes(cls)
                },
                getAttribute: (name: string) => (attrs.has(name) ? attrs.get(name)! : null),
                setAttribute: (name: string, val: string) => {
                    attrs.set(name, String(val));
                    if (name === 'value') node.value = String(val);
                },
                hasAttribute: (name: string) => attrs.has(name),
                appendChild: (child: DomNode) => {
                    child.parentElement = node;
                    node.children.push(child);
                    return child;
                },
                addEventListener: (type: string, cb: (ev: any) => void) => {
                    if (!node.listeners.has(type)) node.listeners.set(type, []);
                    node.listeners.get(type)!.push(cb);
                },
                dispatchEvent: (ev: any) => {
                    const eventObj = {
                        type: ev.type,
                        target: ev.target ?? node,
                        currentTarget: node,
                        key: ev.key,
                        ctrlKey: Boolean(ev.ctrlKey),
                        metaKey: Boolean(ev.metaKey),
                        altKey: Boolean(ev.altKey),
                        defaultPrevented: false,
                        preventDefault() { this.defaultPrevented = true; }
                    };
                    for (const cb of node.listeners.get(ev.type) || []) {
                        cb.call(node, eventObj);
                    }
                    if (ev.bubbles !== false) {
                        let ancestor = node.parentElement;
                        while (ancestor) {
                            for (const cb of ancestor.listeners.get(ev.type) || []) {
                                cb.call(ancestor, eventObj);
                            }
                            ancestor = ancestor.parentElement;
                        }
                        for (const cb of docListeners.get(ev.type) || []) {
                            cb.call(mockDocument, eventObj);
                        }
                    }
                    return !eventObj.defaultPrevented;
                },
                click: () => { node.dispatchEvent({ type: 'click', target: node, bubbles: true }); },
                focus: () => { activeElement = node; },
                select: () => {},
                scrollIntoView: () => {},
                getBoundingClientRect: () => ({ top: 0, left: 0, width: 100, height: 24 }),
                querySelector: (sel: string) => node.querySelectorAll(sel)[0] ?? null,
                querySelectorAll: (sel: string) => {
                    const found: DomNode[] = [];
                    const walk = (n: DomNode) => {
                        for (const child of n.children) {
                            if (matchesSelector(child, sel)) found.push(child);
                            walk(child);
                        }
                    };
                    walk(node);
                    return found;
                },
                closest: (sel: string) => {
                    let cur: DomNode | null = node;
                    while (cur) {
                        if (matchesSelector(cur, sel)) return cur;
                        cur = cur.parentElement;
                    }
                    return null;
                },
                get nextElementSibling(): DomNode | null {
                    if (!node.parentElement) return null;
                    const siblings = node.parentElement.children.filter(c => c.tagName !== '#TEXT');
                    const idx = siblings.indexOf(node);
                    return idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;
                },
                get previousElementSibling(): DomNode | null {
                    if (!node.parentElement) return null;
                    const siblings = node.parentElement.children.filter(c => c.tagName !== '#TEXT');
                    const idx = siblings.indexOf(node);
                    return idx > 0 ? siblings[idx - 1] : null;
                },
                get textContent(): string {
                    if (node.tagName === '#TEXT') return node.text;
                    return node.children.map(c => c.textContent).join('');
                },
                set textContent(val: string) {
                    node.children = [];
                    if (val) {
                        node.appendChild(createNode('#text', new Map(), String(val)));
                    }
                }
            };
            return node;
        };

        const root = createNode('#root');
        const bodyMatch = html.match(/<body[^>]*>([\s\S]*?)<\/body>/i);
        const bodyHtml = bodyMatch ? bodyMatch[1] : html;
        const bodyNode = createNode('body');
        root.appendChild(bodyNode);

        // Parse body HTML without inline script contents into DOM tree
        const { htmlWithoutScripts } = scanScriptElements(bodyHtml);
        const voidTags = new Set(['input', 'br', 'hr', 'img', 'meta', 'link', 'path', 'source', 'area', 'base', 'col', 'embed', 'param', 'track', 'wbr']);
        const stack: DomNode[] = [bodyNode];
        const tokenRegex = /<!--[\s\S]*?-->|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*?)\s*(\/?)>|([^<]+)/g;
        let token: RegExpExecArray | null;
        while ((token = tokenRegex.exec(htmlWithoutScripts)) !== null) {
            const [, closeTag, openTag, rawAttrs, selfClose, textChunk] = token;
            if (closeTag) {
                const target = closeTag.toUpperCase();
                for (let i = stack.length - 1; i > 0; i--) {
                    if (stack[i].tagName === target) {
                        stack.length = i;
                        break;
                    }
                }
            } else if (openTag) {
                const attrs = new Map<string, string>();
                const attrRe = /([a-zA-Z0-9_:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
                let am: RegExpExecArray | null;
                while ((am = attrRe.exec(rawAttrs || '')) !== null) {
                    const aVal = am[2] ?? am[3] ?? am[4] ?? '';
                    attrs.set(am[1], decodeHtmlEntities(aVal));
                }
                const el = createNode(openTag, attrs);
                stack[stack.length - 1].appendChild(el);
                if (!selfClose && !voidTags.has(openTag.toLowerCase())) {
                    stack.push(el);
                }
            } else if (textChunk) {
                stack[stack.length - 1].appendChild(createNode('#text', new Map(), decodeHtmlEntities(textChunk)));
            }
        }

        let readyState: 'loading' | 'complete' = 'loading';
        const mockDocument = {
            get readyState() { return readyState; },
            get activeElement() { return activeElement; },
            body: bodyNode,
            documentElement: root,
            getElementById: (id: string) => root.querySelector(`#${id}`),
            querySelector: (sel: string) => root.querySelector(sel),
            querySelectorAll: (sel: string) => root.querySelectorAll(sel),
            createElement: (tag: string) => createNode(tag),
            addEventListener: (type: string, cb: (ev: any) => void) => {
                if (!docListeners.has(type)) docListeners.set(type, []);
                docListeners.get(type)!.push(cb);
            },
            dispatchEvent: (ev: any) => {
                for (const cb of docListeners.get(ev.type) || []) {
                    cb.call(mockDocument, ev);
                }
                return true;
            }
        };

        const mockWindow = {
            addEventListener: (type: string, cb: (ev: any) => void) => {
                if (!winListeners.has(type)) winListeners.set(type, []);
                winListeners.get(type)!.push(cb);
            },
            scrollBy: () => {},
            matchMedia: () => ({ matches: true })
        };

        const sandbox: Record<string, any> = {
            document: mockDocument,
            window: mockWindow,
            acquireVsCodeApi: () => ({
                postMessage: (msg: unknown) => { postedMessages.push(msg); },
                getState: () => savedState,
                setState: (next: unknown) => { savedState = next; }
            }),
            getComputedStyle: () => ({ getPropertyValue: () => '' }),
            setTimeout: (fn: () => void) => { fn(); return 0; },
            clearTimeout: () => {},
            console
        };

        const { inlineScripts } = scanScriptElements(html);
        assert.ok(inlineScripts.length >= 2, 'Expected Dashboard inline head and body scripts');

        const context = vm.createContext(sandbox);
        for (const scriptBody of inlineScripts) {
            vm.runInContext(scriptBody, context, { timeout: 2000 });
        }
        readyState = 'complete';
        mockDocument.dispatchEvent({ type: 'DOMContentLoaded' });

        return {
            document: mockDocument,
            postedMessages,
            getSavedState: () => savedState,
            getActiveElement: () => activeElement,
            callInitAgain: () => {
                if (typeof context.initDashboard === 'function') {
                    context.initDashboard();
                }
            }
        };
    }

    test('Clean Dashboard, all-suppressed state, and refresh transition to real recommendations execute embedded scripts without exceptions', async () => {

        // 1. Clean workspace (0 recommendations, 0 suppressions) inside Extension Host
        const harness = createMockPanelHarness();
        const context = createMockContext('1.9.0');
        const symbolCache = new SymbolCache();
        let activeGeneration = buildGraphGeneration({
            featureCount: 1,
            scenariosPerFeature: 1,
            stepsPerScenario: 2,
            tagCount: 1
        });
        const fakeGraph = {
            initialize: async () => {},
            get currentGeneration() { return activeGeneration; }
        } as unknown as WorkspaceGraph;

        vscode.window.createWebviewPanel = () => harness.panel;
        vscode.window.withProgress = async (_opts: any, task: any) =>
            task({ report: () => {} } as any, { isCancellationRequested: false } as any);

        await showProjectHealthDashboard(context, fakeGraph, symbolCache);
        const cleanHtml = harness.getLatestHtml();

        // Execute embedded scripts on clean Dashboard -> must initialize with zero exceptions
        const cleanDom = runDashboardInDom(cleanHtml);
        assert.strictEqual(cleanDom.document.querySelectorAll('.rec-card').length, 0, 'Clean state must not share actionable .rec-card selector');
        const cleanStateCard = cleanDom.document.getElementById('rec-clean-state');
        assert.ok(cleanStateCard, 'Clean Dashboard must render dedicated #rec-clean-state container');
        assert.strictEqual(cleanDom.document.getElementById('rec-empty-filter-state'), null, 'Clean state must remain distinct from empty filter-match state');

        // Heading hierarchy must follow h1 -> h2 -> h3 without skipping h2
        const apHeader = cleanDom.document.getElementById('antipatterns-header');
        assert.ok(apHeader);
        assert.strictEqual(apHeader.tagName, 'H2', 'Actionable Anti-patterns section header must remain h2 in clean state');
        assert.strictEqual(apHeader.textContent, 'Actionable Anti-patterns (0)');
        const cleanHeading = cleanStateCard.querySelector('h3');
        assert.ok(cleanHeading, 'Clean state card heading must be h3 beneath h2 section heading');

        // Initialization must be idempotent (calling initDashboard twice must not double-fire refresh)
        cleanDom.callInitAgain();
        const refreshBtn = cleanDom.document.querySelector('button[data-action="refresh"]');
        assert.ok(refreshBtn, 'Refresh button must exist on clean Dashboard');
        refreshBtn.click();
        const refreshMsgs = cleanDom.postedMessages.filter(m => m.command === 'refresh');
        assert.strictEqual(refreshMsgs.length, 1, 'Idempotent initDashboard must emit refresh exactly once per click');

        // Navigation links inside Architecture & Size remain operational on clean Dashboard
        const openLink = cleanDom.document.querySelector('[data-action="open-file"]');
        assert.ok(openLink, 'Expected source navigation link in clean Dashboard');
        openLink.click();
        const openMsgs = cleanDom.postedMessages.filter(m => m.command === 'openFile');
        assert.strictEqual(openMsgs.length, 1, 'Navigation link must emit openFile once');

        // Clicking a tag in Top Tags on clean Dashboard must stay safe and announce status cleanly
        const tagBtn = cleanDom.document.querySelector('[data-action="filter-tag"]');
        assert.ok(tagBtn, 'Expected rendered top tag button');
        tagBtn.click();
        assert.strictEqual(apHeader.textContent, 'Actionable Anti-patterns (0)', 'Tag click on clean Dashboard must not fabricate (0 of 0) filter state');
        const liveRegion = cleanDom.document.getElementById('dashboard-live-region');
        assert.ok(liveRegion && liveRegion.textContent.length > 0, 'Accessible live region must announce status cleanly');

        // 2. All recommendations suppressed (0 active recommendations, 3 suppressed)
        const baseCleanMetrics = await calculateHealthMetrics(fakeGraph, symbolCache);
        const suppressedHtml = getDashboardHtml(baseCleanMetrics, [], '1.9.0', [], 3, {
            cspSource: 'https://*.vscode-cdn.net',
            suppressionsUri: 'file:///workspace/project/.gherkin-pt-suppressions.json'
        });
        const suppressedDom = runDashboardInDom(suppressedHtml);
        const suppressedCard = suppressedDom.document.getElementById('rec-clean-state');
        assert.ok(suppressedCard, 'All-suppressed state must render #rec-clean-state cleanly');
        assert.ok(
            suppressedCard.textContent.includes('3 suppressed'),
            `All-suppressed state must unambiguously indicate suppressed count, got: ${suppressedCard.textContent}`
        );
        assert.strictEqual(
            suppressedCard.textContent.includes('No anti-patterns found.'),
            false,
            'All-suppressed state must not claim zero anti-patterns exist'
        );
        const suppressedBadgeBtn = suppressedDom.document.querySelector('button.badge-suppressed[data-action="open-file"]');
        assert.ok(suppressedBadgeBtn, 'Suppressed badge button must be interactive');
        suppressedBadgeBtn.click();
        assert.strictEqual(
            suppressedDom.postedMessages.filter(m => m.command === 'openFile' && m.uri.endsWith('.gherkin-pt-suppressions.json')).length,
            1,
            'Clicking suppressed badge must navigate to suppressions file'
        );

        // 3. Refresh transition from clean Dashboard -> real recommendation (driven by the Refresh button message)
        activeGeneration = buildGraphGeneration({
            featureCount: 1,
            scenariosPerFeature: 1,
            stepsPerScenario: 2,
            undefinedEveryNSteps: 2,
            tagCount: 1
        });
        // Simulate VS Code webview structured-clone message delivery to the Extension Host
        const clonedRefreshMsg = JSON.parse(JSON.stringify(refreshMsgs[0]));
        const refreshHandled = await handleHealthDashboardMessage(clonedRefreshMsg, {
            metrics: baseCleanMetrics,
            symbolCache,
            isPanelActive: () => true,
            executeCommand: async (cmd: string) => {
                assert.strictEqual(cmd, 'gherkinPowerTools.showGherkinHealth');
                await showProjectHealthDashboard(context, fakeGraph, symbolCache);
            }
        });
        assert.strictEqual(refreshHandled, true, 'Refresh message from clean Dashboard must be accepted');
        const populatedHtml = harness.getLatestHtml();
        const populatedDom = runDashboardInDom(populatedHtml);

        const recCards = populatedDom.document.querySelectorAll('.rec-card[data-rec-card="true"]');
        assert.ok(recCards.length >= 1, 'Refreshed Dashboard must render real actionable recommendation card(s)');
        assert.strictEqual(populatedDom.document.getElementById('rec-clean-state'), null, 'Populated Dashboard must not render clean-state card');

        // Filter to non-matching query -> shows distinct #rec-empty-filter-state
        const searchInput = populatedDom.document.getElementById('search-input');
        assert.ok(searchInput);
        searchInput.value = 'definitely-no-matching-antipattern-xyz';
        searchInput.dispatchEvent({ type: 'input', target: searchInput });
        const emptyFilterEl = populatedDom.document.getElementById('rec-empty-filter-state');
        assert.ok(emptyFilterEl && emptyFilterEl.style.display !== 'none', 'Non-matching filter must reveal #rec-empty-filter-state');

        // Clicking Clear Filters restores cards and recovers focus to search input
        const clearBtn = emptyFilterEl.querySelector('[data-action="clear-filters"]');
        assert.ok(clearBtn);
        clearBtn.click();
        assert.strictEqual(emptyFilterEl.style.display, 'none', 'Clear Filters must hide empty-filter banner');
        assert.strictEqual(recCards[0].style.display, '', 'Clear Filters must restore visible recommendation cards');
        assert.strictEqual(populatedDom.getActiveElement(), searchInput, 'Focus must recover cleanly to #search-input after clearing filters');
    });

    test('Logical Dashboard totals and search stay exact across 120 files (1,440 items) and 29/30/31 file & 49/50/51 item boundaries with bounded DOM', async () => {
        const makeMetrics = (files: string[], tags: Array<{ name: string; count: number; files: string[] }>) => ({
            totalFiles: files.length,
            totalFeatures: files.length,
            totalScenarios: files.length,
            totalBackgrounds: 0,
            totalSteps: files.length * 12,
            totalTags: tags.length,
            averageScenarioLength: 4,
            averageBackgroundLength: 0,
            largestScenarios: [],
            largestFeatures: [],
            tagFrequencies: tags,
            undefinedSteps: [],
            parseErrors: [],
            stepAnalysis: { totalStepDefs: 10, unusedSteps: [], duplicatedSteps: [], ambiguousSteps: [] },
            scores: {
                health: 80,
                maintainability: 75,
                complexity: 15,
                maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 25 },
                complexityPenalties: { scenarioLength: 0, largestScenario: 0, backgroundLength: 0, largestFeature: 0 }
            }
        });

        // 1. Main reproduction: 1,440 affectedItems across 120 files (12 items per file)
        const files120: string[] = [];
        const items1440: Array<{ label: string; uri: string; line: number }> = [];
        for (let f = 0; f < 120; f++) {
            const uri = `file:///workspace/features/sample_${f}.feature`;
            files120.push(uri);
            for (let k = 1; k <= 12; k++) {
                items1440.push({
                    label: `Given step ${k} in sample_${f}`,
                    uri,
                    line: 10 + k
                });
            }
        }
        const explanationText = 'Found 1440 undefined steps across 120 feature files.';
        const rec1440 = [{
            id: 'undefined-steps',
            category: 'Correctness' as const,
            title: 'Undefined Steps',
            severity: 'error' as const,
            explanation: explanationText,
            rationale: 'Undefined steps cannot execute.',
            suggestedFix: 'Generate missing step definitions.',
            affectedFiles: files120,
            affectedItems: items1440
        }];
        const tags120 = [
            { name: '@tag_99', count: 12, files: ['file:///workspace/features/sample_99.feature'] },
            { name: '@tag_0', count: 12, files: ['file:///workspace/features/sample_0.feature'] }
        ];

        const html1440 = getDashboardHtml(makeMetrics(files120, tags120), rec1440, '1.9.0', [], 0, {
            cspSource: 'https://*.vscode-cdn.net'
        });
        assert.ok(html1440.includes('more files not shown'), 'Static HTML must still advertise file window bound');
        assert.strictEqual(html1440.includes('const metrics = '), false);
        assert.strictEqual(html1440.includes('const recs = '), false);

        const dom1440 = runDashboardInDom(html1440);
        const badgeCountEl = dom1440.document.querySelector('.anti-pattern-badge[data-type="Undefined Steps"] .badge-count');
        const summaryCountEl = dom1440.document.querySelector('.rec-card[data-rec-card="true"] .summary-count');
        const explanationEl = dom1440.document.querySelector('.rec-card[data-rec-card="true"] .rec-explanation');
        const windowStatusEl = dom1440.document.querySelector('.rec-card[data-rec-card="true"] .rec-window-status');

        assert.ok(badgeCountEl && summaryCountEl && explanationEl, 'Expected badge, summary, and explanation elements');
        assert.strictEqual(badgeCountEl.textContent, '1440', 'Initial badge must keep exact logical total 1440 (not 360)');
        assert.strictEqual(summaryCountEl.textContent, '1440', 'Initial summary must keep exact logical total 1440 (not 360)');
        assert.strictEqual(explanationEl.textContent, explanationText, 'Explanation prose must never be mutated with rendered-window numbers');
        assert.ok(
            windowStatusEl && windowStatusEl.textContent.includes('1440 total') && windowStatusEl.textContent.includes('of 120 files'),
            `Expected distinct logical total and displayed file window, got: ${windowStatusEl?.textContent}`
        );
        // DOM stays strictly bounded (<= 30 file blocks initially)
        const initialDomFiles = dom1440.document.querySelectorAll('.rec-card[data-rec-card="true"] .filterable-item');
        assert.ok(initialDomFiles.length <= 30, `Rendered DOM files must remain bounded, got ${initialDomFiles.length}`);

        // Search for sample_99.feature (outside the initial 30 rendered files!) -> must find all 12 matches
        const searchInput = dom1440.document.getElementById('search-input');
        assert.ok(searchInput);
        searchInput.value = 'sample_99.feature';
        searchInput.dispatchEvent({ type: 'input', target: searchInput });

        assert.strictEqual(badgeCountEl.textContent, '12', 'Searching sample_99.feature must show 12 matched items on badge');
        assert.strictEqual(summaryCountEl.textContent, '12', 'Searching sample_99.feature must show 12 matched items on summary');
        assert.strictEqual(explanationEl.textContent, explanationText, 'Filtering must not rewrite digits inside free-form explanation text');
        const matchedFileNodes = dom1440.document.querySelectorAll('.rec-card[data-rec-card="true"] .filterable-item');
        assert.strictEqual(matchedFileNodes.length, 1, 'Filtered DOM must materialize sample_99.feature even though it is beyond file #30');
        assert.strictEqual(matchedFileNodes[0].getAttribute('data-file'), 'file:///workspace/features/sample_99.feature');
        // Paginate inside sample_99.feature to reach its 12th item (line 22) and navigate
        const innerMoreBtn = dom1440.document.querySelector('.load-more-inner-btn');
        if (innerMoreBtn && innerMoreBtn.style.display !== 'none') {
            innerMoreBtn.click();
        }
        const line22Link = dom1440.document.querySelector('a[data-action="open-file"][data-uri="file:///workspace/features/sample_99.feature"][data-line="22"]');
        assert.ok(line22Link, 'Must be able to reach and click the last line (L22) of sample_99.feature');
        line22Link.click();
        assert.strictEqual(
            dom1440.postedMessages.filter(m => m.command === 'openFile' && m.uri === 'file:///workspace/features/sample_99.feature' && m.line === 22).length,
            1
        );

        // Tag search for @tag_99 -> also resolves sample_99.feature with 12 matches
        searchInput.value = '@tag_99';
        searchInput.dispatchEvent({ type: 'input', target: searchInput });
        assert.strictEqual(badgeCountEl.textContent, '12', 'Tag search @tag_99 must match all 12 items in sample_99.feature');
        assert.strictEqual(summaryCountEl.textContent, '12');

        // Clear Filters -> recovers exact 1,440 total without accumulating DOM nodes
        const clearAllBtn = dom1440.document.getElementById('clear-all-filters-btn');
        assert.ok(clearAllBtn);
        clearAllBtn.click();
        assert.strictEqual(badgeCountEl.textContent, '1440', 'Clearing filters must restore 1440 on badge (not 360)');
        assert.strictEqual(summaryCountEl.textContent, '1440', 'Clearing filters must restore 1440 on summary (not 360)');
        assert.strictEqual(explanationEl.textContent, explanationText);
        const restoredDomFiles = dom1440.document.querySelectorAll('.rec-card[data-rec-card="true"] .filterable-item');
        assert.ok(restoredDomFiles.length <= 30, `Clearing filters must reset to bounded DOM window, got ${restoredDomFiles.length}`);

        // 2. Boundary checks: 29, 30, and 31 files
        for (const fileCount of [29, 30, 31]) {
            const bFiles: string[] = [];
            const bItems: Array<{ label: string; uri: string; line: number }> = [];
            for (let i = 0; i < fileCount; i++) {
                const u = `file:///workspace/features/b_${i}.feature`;
                bFiles.push(u);
                bItems.push({ label: `Given boundary step ${i}`, uri: u, line: 5 + i });
            }
            const bHtml = getDashboardHtml(makeMetrics(bFiles, []), [{
                id: 'undefined-steps',
                category: 'Correctness' as const,
                title: 'Undefined Steps',
                severity: 'error',
                explanation: `Found ${fileCount} items.`,
                rationale: 'Undefined steps cannot execute.',
                suggestedFix: 'Fix.',
                affectedFiles: bFiles,
                affectedItems: bItems
            }], '1.9.0', [], 0, { cspSource: 'https://*.vscode-cdn.net' });

            const bBodyHtml = scanScriptElements(bHtml).htmlWithoutScripts;
            assert.strictEqual(
                bBodyHtml.includes('more files not shown'),
                fileCount > 30,
                `Static file truncation notice for ${fileCount} files`
            );
            const bDom = runDashboardInDom(bHtml);
            assert.strictEqual(
                bDom.document.querySelector('.anti-pattern-badge .badge-count')?.textContent,
                String(fileCount),
                `Logical badge count for ${fileCount} files`
            );
            const bSearch = bDom.document.getElementById('search-input')!;
            bSearch.value = `b_${fileCount - 1}.feature`;
            bSearch.dispatchEvent({ type: 'input', target: bSearch });
            assert.strictEqual(bDom.document.querySelector('.summary-count')?.textContent, '1', `Must find last file b_${fileCount - 1}.feature`);
        }

        // 3. Boundary checks: 49, 50, and 51 items in a single file (including pagination to last line 51)
        for (const itemCount of [49, 50, 51]) {
            const singleUri = 'file:///workspace/features/dense.feature';
            const dItems = Array.from({ length: itemCount }, (_, idx) => ({
                label: `Given dense step #${idx + 1}`,
                uri: singleUri,
                line: idx + 1
            }));
            const dHtml = getDashboardHtml(makeMetrics([singleUri], []), [{
                id: 'undefined-steps',
                category: 'Correctness' as const,
                title: 'Undefined Steps',
                severity: 'error',
                explanation: `Found ${itemCount} dense steps.`,
                rationale: 'Undefined steps cannot execute.',
                suggestedFix: 'Fix.',
                affectedFiles: [singleUri],
                affectedItems: dItems
            }], '1.9.0', [], 0, { cspSource: 'https://*.vscode-cdn.net' });

            const dBodyHtml = scanScriptElements(dHtml).htmlWithoutScripts;
            assert.strictEqual(
                dBodyHtml.includes('more items not shown'),
                itemCount > 50,
                `Static item truncation notice for ${itemCount} items`
            );
            const dDom = runDashboardInDom(dHtml);
            assert.strictEqual(
                dDom.document.querySelector('.anti-pattern-badge .badge-count')?.textContent,
                String(itemCount),
                `Logical badge count for ${itemCount} items`
            );
            assert.strictEqual(
                dDom.document.querySelector('.summary-count')?.textContent,
                String(itemCount),
                `Logical summary count for ${itemCount} items`
            );

            // Paginate inner items until the last line is rendered and navigate to it
            let guard = 0;
            while (guard < 10) {
                const moreInner = dDom.document.querySelector('.load-more-inner-btn');
                if (!moreInner || moreInner.style.display === 'none') break;
                moreInner.click();
                guard++;
            }
            const lastLineLink = dDom.document.querySelector(`a[data-action="open-file"][data-uri="${singleUri}"][data-line="${itemCount}"]`);
            assert.ok(lastLineLink, `Pagination must reach the last line (${itemCount}) in a ${itemCount}-item file`);
            lastLineLink.click();
            assert.strictEqual(
                dDom.postedMessages.filter(m => m.command === 'openFile' && m.uri === singleUri && m.line === itemCount).length,
                1,
                `Clicking last line (${itemCount}) must emit openFile`
            );
        }
    });
});
