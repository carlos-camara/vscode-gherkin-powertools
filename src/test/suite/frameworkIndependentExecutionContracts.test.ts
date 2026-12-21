import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import { GherkinTestController } from '../../testController';
import { clearAllExecutionReservations } from '../../execution';
import {
    ExecutionAdapter,
    ExecutionAdapterRegistry,
    ExecutionRunContext,
    ExecutionTargetResult
} from '../../executionInspector/adapter';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    buildScenarioOutlineResults,
    computeCumulativeStepCosts,
    computeExecutionAvailability,
    computeExecutionCounts,
    computePerformanceSummary,
    createDefaultCapabilities,
    formatExecutionSummaryMarkdown,
    isTerminalRunStatus,
    isTerminalScenarioStatus,
    isTerminalStepStatus
} from '../../executionInspector/models';
import {
    CurrentExecutionTreeProvider,
    ExecutionAnalysisTreeProvider,
    RecentExecutionsTreeProvider
} from '../../executionInspector/sidebarProvider';
import {
    ExecutionInspectorController,
    buildInspectorSnapshot,
    getExecutionInspectorScript
} from '../../executionInspector/inspectorPanel';
import { SymbolCache } from '../../cache';

interface InspectorRenderedViews {
    overviewHtml: string;
    timelineHtml: string;
    failuresHtml: string;
    outputHtml: string;
}

/**
 * Executes the real client renderer bundle against a built `InspectorSnapshot`
 * for a given run so presentation assertions verify actual rendered output
 * across Overview, Timeline, Failures, and Output Drawer without Behave assumptions.
 */
function renderInspectorViews(store: ExecutionResultStore, tabScenarioId?: string): InspectorRenderedViews {
    const renderTab = (tab: 'overview' | 'timeline' | 'failures', showOutput: boolean): string => {
        store.selectTab(tab, tabScenarioId);
        store.setShowOutput(showOutput);
        const snapshot = buildInspectorSnapshot(store, undefined, true);
        const script = getExecutionInspectorScript(snapshot);

        const slotHtml = { toolbar: '', main: '', output: '' };
        let slotsCreated = false;
        const makeNode = (slotKey?: 'toolbar' | 'main' | 'output') => {
            let val = '';
            return {
                scrollTop: 0,
                scrollHeight: 100,
                clientHeight: 100,
                get innerHTML() {
                    return val;
                },
                set innerHTML(next: string) {
                    val = String(next ?? '');
                    if (slotKey) {
                        slotHtml[slotKey] = val;
                    }
                    if (!slotKey && val.includes('ei-toolbar-slot')) {
                        slotsCreated = true;
                    }
                },
                getAttribute: () => null,
                setAttribute: () => undefined,
                contains: () => false,
                querySelector: () => null,
                querySelectorAll: () => [],
                classList: { add() {}, remove() {}, contains: () => false }
            };
        };

        const appEl = makeNode();
        const toolbarEl = makeNode('toolbar');
        const mainSlotEl = makeNode();
        const mainContentEl = makeNode('main');
        const outputEl = makeNode('output');

        const sandbox: Record<string, unknown> = {
            acquireVsCodeApi: () => ({ postMessage: () => undefined }),
            document: {
                activeElement: null,
                getElementById: (id: string) => {
                    if (id === 'app') { return appEl; }
                    if (!slotsCreated) { return null; }
                    if (id === 'ei-toolbar-slot') { return toolbarEl; }
                    if (id === 'ei-main-slot') { return mainSlotEl; }
                    if (id === 'ei-main-content') { return mainContentEl; }
                    if (id === 'ei-output-slot') { return outputEl; }
                    return null;
                },
                querySelector: () => null,
                querySelectorAll: () => [],
                addEventListener: () => undefined
            },
            window: {
                innerWidth: 1200,
                innerHeight: 800,
                matchMedia: () => ({ matches: false }),
                addEventListener: () => undefined
            },
            setInterval: () => 1,
            clearInterval: () => undefined,
            setTimeout: () => 1,
            clearTimeout: () => undefined,
            Date,
            Math,
            Number,
            String,
            Boolean,
            Array,
            Object,
            Set,
            Map,
            WeakMap,
            JSON,
            RegExp,
            parseInt
        };
        sandbox.globalThis = sandbox;
        vm.runInNewContext(script, sandbox, { timeout: 2000 });
        return showOutput ? slotHtml.output : slotHtml.main;
    };

    const overviewHtml = renderTab('overview', false);
    const timelineHtml = renderTab('timeline', false);
    const failuresHtml = renderTab('failures', false);
    const outputHtml = renderTab('overview', true);
    return { overviewHtml, timelineHtml, failuresHtml, outputHtml };
}

suite('Framework-Independent Execution Contract Suite (ARC-008)', () => {
    let tempDir: string;
    let configDiags: vscode.DiagnosticCollection;
    let configService: ConfigurationService;
    let origGetWorkspaceFolder: typeof vscode.workspace.getWorkspaceFolder;
    let controllerSeq = 0;

    setup(() => {
        clearAllExecutionReservations();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-fw-contract-'));
        configDiags = vscode.languages.createDiagnosticCollection('fw-contract-config');
        configService = new ConfigurationService(configDiags, { async load() { return null; } });
        origGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
    });

    teardown(() => {
        (vscode.workspace as unknown as { getWorkspaceFolder: typeof vscode.workspace.getWorkspaceFolder }).getWorkspaceFolder = origGetWorkspaceFolder;
        configDiags.dispose();
        clearAllExecutionReservations();
        try {
            fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
            // Best-effort temp cleanup
        }
    });

    function createScopedFixture(name: string, lines: string[]): {
        folder: vscode.WorkspaceFolder;
        featureUri: vscode.Uri;
    } {
        const wsPath = path.join(tempDir, name);
        fs.mkdirSync(wsPath, { recursive: true });
        const featurePath = path.join(wsPath, `${name}.feature`);
        fs.writeFileSync(featurePath, lines.join('\n'), 'utf8');
        const folder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(wsPath), name, index: 0 };
        (vscode.workspace as unknown as { getWorkspaceFolder: () => vscode.WorkspaceFolder }).getWorkspaceFolder = () => folder;
        return { folder, featureUri: vscode.Uri.file(featurePath) };
    }

    function createControllerWithAdapter(
        store: ExecutionResultStore,
        adapter: ExecutionAdapter,
        extraAdapters: readonly ExecutionAdapter[] = []
    ): { controller: GherkinTestController; priv: any; dispose: () => void } {
        controllerSeq++;
        const disposables: vscode.Disposable[] = [];
        const mockCtx = { subscriptions: disposables } as unknown as vscode.ExtensionContext;
        const registry = new ExecutionAdapterRegistry(adapter, extraAdapters);
        const controller = new GherkinTestController(
            mockCtx,
            configService,
            `gherkin-fw-contract-${Date.now()}-${controllerSeq}`,
            store,
            registry
        );
        return {
            controller,
            priv: controller as any,
            dispose: () => {
                controller.dispose();
                for (const d of disposables) {
                    try {
                        d.dispose();
                    } catch {
                        // Ignore duplicate disposal
                    }
                }
            }
        };
    }

    test('Normal success case: full-featured non-Behave synthetic adapter (Cucumber.js) renders structured diffs, hook timings, and step output without Behave leakage', async () => {
        const { featureUri } = createScopedFixture('cucumber_full', [
            'Feature: Orders API',
            '  Scenario: Create order',
            '    Given an authenticated client',
            '    Then the order is persisted',
            '  Scenario: Reject invalid currency',
            '    Given an authenticated client',
            '    Then currency validation rejects XYZ'
        ]);

        const cucumberAdapter: ExecutionAdapter = {
            id: 'Cucumber.js',
            displayName: 'Cucumber.js',
            frameworkKey: 'cucumber-js',
            errorCodeFenceLanguage: 'text',
            capabilities: createDefaultCapabilities({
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
            }),
            resolveEnvironmentId: () => 'node@20.11',
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                const s1 = ctx.resolveScenario(2, 'Create order')!;
                const s2 = ctx.resolveScenario(5, 'Reject invalid currency')!;
                ctx.onEvent({ type: 'run_metadata_updated', runId: ctx.runId, frameworkVersion: '11.2.0' });
                ctx.onOutput('Cucumber.js 11.2.0 executing 2 scenarios\n');

                // Scenario 1: includes hook timing + step output + passed step
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    testItemId: s1.testItemId,
                    featureId: s1.featureId,
                    featureName: s1.featureName,
                    featureUri: s1.featureUri,
                    scenarioName: s1.scenarioName,
                    line: s1.line,
                    timestamp: 1000
                });
                ctx.onEvent({
                    type: 'step_finished',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    stepId: `${s1.id}#hook:before`,
                    index: 0,
                    text: 'before_scenario_hook',
                    status: 'passed',
                    isHook: true,
                    hookKind: 'before',
                    durationMs: 12,
                    timingSource: 'framework',
                    startTime: 1000,
                    endTime: 1012
                });
                ctx.onEvent({
                    type: 'step_finished',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    stepId: `${s1.id}#step:1`,
                    index: 1,
                    keyword: 'Then',
                    text: 'the order is persisted',
                    status: 'passed',
                    durationMs: 45,
                    timingSource: 'framework',
                    startTime: 1012,
                    endTime: 1057,
                    output: 'POST /orders -> 201 Created'
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    status: 'passed',
                    durationMs: 57,
                    timingSource: 'framework',
                    endTime: 1057
                });

                // Scenario 2: fails with structured Expected vs Actual assertion diff
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: s2.id,
                    testItemId: s2.testItemId,
                    featureId: s2.featureId,
                    featureName: s2.featureName,
                    featureUri: s2.featureUri,
                    scenarioName: s2.scenarioName,
                    line: s2.line,
                    timestamp: 1060
                });
                ctx.onEvent({
                    type: 'step_finished',
                    runId: ctx.runId,
                    scenarioId: s2.id,
                    stepId: `${s2.id}#step:0`,
                    index: 0,
                    keyword: 'Then',
                    text: 'currency validation rejects XYZ',
                    status: 'failed',
                    durationMs: 22,
                    timingSource: 'framework',
                    startTime: 1060,
                    endTime: 1082,
                    error: {
                        exceptionType: 'AssertionError',
                        message: 'AssertionError: HTTP status mismatch',
                        expected: '400 Bad Request',
                        actual: '500 Internal Server Error'
                    }
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: s2.id,
                    status: 'failed',
                    durationMs: 22,
                    timingSource: 'framework',
                    endTime: 1082
                });
                return { exitCode: 1, executionEventsEmitted: 6 };
            }
        };

        const store = new ExecutionResultStore();
        const currentTree = new CurrentExecutionTreeProvider(store);
        const analysisTree = new ExecutionAnalysisTreeProvider(store);
        const recentTree = new RecentExecutionsTreeProvider(store);
        const { priv, dispose } = createControllerWithAdapter(store, cucumberAdapter);

        try {
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);
            const cts = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts.token, 'run');
            cts.dispose();

            const run = store.getLatestRun()!;
            assert.strictEqual(run.framework, 'Cucumber.js');
            assert.strictEqual(run.fingerprint?.frameworkVersion, '11.2.0');
            assert.strictEqual(run.status, 'failed');

            const counts = computeExecutionCounts(run);
            assert.strictEqual(counts.passed, 1);
            assert.strictEqual(counts.failedTotal, 1);
            assert.strictEqual(counts.passRatePercent, 50);

            const avail = computeExecutionAvailability(run);
            assert.strictEqual(avail.structuredAssertionDiff, 'available');
            assert.strictEqual(avail.hookDurations, 'available');
            assert.strictEqual(avail.stepOutput, 'available');

            const sidebarItems = currentTree.getChildren();
            assert.ok(sidebarItems.some(i => i.label === 'Framework' && i.description === 'Cucumber.js'));
            assert.ok(!sidebarItems.some(i => i.label === 'Capabilities'), 'Full-featured adapter must not show Limited Capabilities warning');
            assert.strictEqual(analysisTree.getChildren()[2].label, 'Failures (1)');
            assert.strictEqual(recentTree.getChildren().length, 1);

            const views = renderInspectorViews(store, run.scenarios[1].id);
            assert.ok(views.overviewHtml.includes('Cucumber.js 11.2.0'));
            assert.ok(!views.overviewHtml.includes('Behave'), 'Non-Behave run Overview must contain zero Behave references');
            assert.ok(views.failuresHtml.includes('Assertion Comparison'), 'structuredAssertionDiff capability must unlock Expected/Actual grid');
            assert.ok(views.failuresHtml.includes('400 Bad Request') && views.failuresHtml.includes('500 Internal Server Error'));
            assert.ok(views.outputHtml.includes('Cucumber.js 11.2.0 executing 2 scenarios'));

            const s1Views = renderInspectorViews(store, run.scenarios[0].id);
            assert.ok(s1Views.timelineHtml.includes('Hook: before'), 'Hook step with hookDurations must render cleanly');

            const md = formatExecutionSummaryMarkdown(run);
            assert.ok(md.includes('Cucumber.js'));
            assert.ok(!md.includes('Behave'));
        } finally {
            currentTree.dispose();
            analysisTree.dispose();
            recentTree.dispose();
            dispose();
            store.dispose();
        }
    });

    test('Minimal supported contract (scenarioStatus only): Inspector, sidebar, analytics, and Markdown stay accurate with zero Behave assumptions', async () => {
        const { featureUri } = createScopedFixture('minimal_runner', [
            'Feature: Minimal Contract Suite',
            '  Scenario: Health check passes',
            '    Given service is reachable',
            '  Scenario: Auth check fails',
            '    Given token is expired'
        ]);

        const minimalAdapter: ExecutionAdapter = {
            id: 'MinimalRunner',
            displayName: 'Minimal Runner',
            frameworkKey: 'minimal-runner',
            // ONLY scenarioStatus is supported; every other capability defaults to false
            capabilities: createDefaultCapabilities({
                scenarioStatus: true
            }),
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                const s1 = ctx.resolveScenario(2, 'Health check passes')!;
                const s2 = ctx.resolveScenario(4, 'Auth check fails')!;
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    testItemId: s1.testItemId,
                    featureId: s1.featureId,
                    featureName: s1.featureName,
                    scenarioName: s1.scenarioName
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    status: 'passed'
                });
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: s2.id,
                    testItemId: s2.testItemId,
                    featureId: s2.featureId,
                    featureName: s2.featureName,
                    scenarioName: s2.scenarioName
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: s2.id,
                    status: 'failed',
                    error: { message: 'HTTP 401 Unauthorized' }
                });
                return { exitCode: 1, executionEventsEmitted: 4 };
            }
        };

        const store = new ExecutionResultStore();
        const currentTree = new CurrentExecutionTreeProvider(store);
        const { priv, dispose } = createControllerWithAdapter(store, minimalAdapter);

        try {
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);
            const cts = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts.token, 'run');
            cts.dispose();

            const run = store.getLatestRun()!;
            assert.strictEqual(run.framework, 'MinimalRunner');
            assert.strictEqual(run.status, 'failed');

            const counts = computeExecutionCounts(run);
            assert.strictEqual(counts.total, 2);
            assert.strictEqual(counts.passed, 1);
            assert.strictEqual(counts.failedTotal, 1);
            assert.strictEqual(counts.passRatePercent, 50);

            const avail = computeExecutionAvailability(run);
            assert.strictEqual(avail.steps, 'unsupported');
            assert.strictEqual(avail.stepDurations, 'unsupported');
            assert.strictEqual(avail.stepTimestamps, 'unsupported');
            assert.strictEqual(avail.executionLogs, 'unsupported');
            assert.strictEqual(avail.sourceNavigation, 'unsupported');
            assert.strictEqual(avail.debugging, 'unsupported');
            assert.strictEqual(avail.outlineExampleGranularity, 'unsupported');

            const sidebarItems = currentTree.getChildren();
            assert.ok(sidebarItems.some(i => i.label === 'Framework' && i.description === 'MinimalRunner'));
            assert.ok(sidebarItems.some(i => i.label === 'Capabilities' && i.description === 'Limited'));
            for (const item of sidebarItems) {
                assert.ok(!String(item.tooltip || '').includes('Behave'), 'MinimalRunner sidebar tooltips must not mention Behave');
            }

            const views = renderInspectorViews(store, run.scenarios[1].id);
            // Overview: no NaN/undefined, timing unsupported, no Behave, no open-source buttons
            assert.ok(!views.overviewHtml.includes('NaN'));
            assert.ok(!views.overviewHtml.includes('undefined'));
            assert.ok(!views.overviewHtml.includes('Behave'));
            assert.ok(views.overviewHtml.includes('Timing unsupported'));
            assert.ok(!views.overviewHtml.includes('data-action="open-source"'), 'sourceNavigation=false must suppress open-source buttons');
            assert.ok(!views.overviewHtml.includes('data-action="debug-scenario"'), 'debugging=false must suppress Overview debug buttons');

            // Timeline: unsupportedStepsBanner MUST be rendered even when steps.length === 0!
            assert.ok(
                views.timelineHtml.includes('Step-level timeline unsupported:') && views.timelineHtml.includes('MinimalRunner'),
                'Minimal adapter with stepStatus=false must render the unsupported steps banner on Timeline'
            );
            assert.ok(views.timelineHtml.includes('Step Details Unsupported'));

            // Failures: error shown, step details marked unsupported, Debug disabled
            assert.ok(views.failuresHtml.includes('HTTP 401 Unauthorized'));
            assert.ok(views.failuresHtml.includes('Step Details Unsupported'));
            assert.ok(views.failuresHtml.includes('Debugging is not supported by this framework'));

            // Output drawer explains logs are unsupported
            assert.ok(views.outputHtml.includes('Execution logs are not supported by this framework.'));

            const md = formatExecutionSummaryMarkdown(run);
            assert.ok(md.includes('MinimalRunner'));
            assert.ok(md.includes('50.0%'));
            assert.ok(!md.includes('Behave'));
        } finally {
            currentTree.dispose();
            dispose();
            store.dispose();
        }
    });

    test('No step timing (stepStatus=true, stepDurations=false, stepTimestamps=false): never fabricates 0ms bars, axes, or bottleneck metrics', async () => {
        const { featureUri } = createScopedFixture('no_step_timing', [
            'Feature: Reqnroll Untimed Steps',
            '  Scenario: Place reservation',
            '    Given inventory has 5 seats',
            '    When guest reserves 2 seats',
            '    Then 3 seats remain'
        ]);

        const untimedAdapter: ExecutionAdapter = {
            id: 'Reqnroll',
            displayName: 'Reqnroll',
            frameworkKey: 'reqnroll',
            capabilities: createDefaultCapabilities({
                scenarioStatus: true,
                stepStatus: true,
                stepDurations: false,
                stepTimestamps: false,
                executionLogs: true,
                sourceNavigation: true,
                debugging: false
            }),
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                const s1 = ctx.resolveScenario(2, 'Place reservation')!;
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    testItemId: s1.testItemId,
                    featureId: s1.featureId,
                    featureName: s1.featureName,
                    featureUri: s1.featureUri,
                    scenarioName: s1.scenarioName,
                    line: s1.line
                });
                const stepTexts = ['inventory has 5 seats', 'guest reserves 2 seats', '3 seats remain'];
                const keywords = ['Given', 'When', 'Then'];
                for (let i = 0; i < stepTexts.length; i++) {
                    const stepId = `${s1.id}#step:${i}`;
                    ctx.onEvent({
                        type: 'step_started',
                        runId: ctx.runId,
                        scenarioId: s1.id,
                        stepId,
                        index: i,
                        keyword: keywords[i],
                        text: stepTexts[i]
                    });
                    ctx.onEvent({
                        type: 'step_finished',
                        runId: ctx.runId,
                        scenarioId: s1.id,
                        stepId,
                        index: i,
                        keyword: keywords[i],
                        text: stepTexts[i],
                        status: 'passed'
                    });
                }
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    status: 'passed'
                });
                return { exitCode: 0, executionEventsEmitted: 8 };
            }
        };

        const store = new ExecutionResultStore();
        const { priv, dispose } = createControllerWithAdapter(store, untimedAdapter);

        try {
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);
            const cts = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts.token, 'run');
            cts.dispose();

            const run = store.getLatestRun()!;
            assert.strictEqual(run.status, 'passed');
            const sc = run.scenarios[0];
            assert.strictEqual(sc.steps.length, 3);
            for (const st of sc.steps) {
                assert.strictEqual(st.durationMs, undefined, 'Untimed step must keep durationMs undefined');
                assert.strictEqual(st.timingSource, 'unavailable');
            }

            const perf = computePerformanceSummary(run);
            assert.strictEqual(perf.measuredSteps, 0);
            assert.strictEqual(perf.slowestSteps.length, 0);
            assert.strictEqual(computeCumulativeStepCosts(run).length, 0);

            const views = renderInspectorViews(store, sc.id);
            assert.ok(views.timelineHtml.includes('Step timing unsupported'));
            assert.ok(views.timelineHtml.includes('Step durations are not provided by this framework.'));
            assert.ok(!views.timelineHtml.includes('class="waterfall-bar'), 'Untimed steps must not fabricate waterfall duration bars');
            assert.ok(!views.timelineHtml.includes('class="timeline-axis"'), 'Untimed steps must not fabricate a 0ms timeline axis');
            assert.ok(views.timelineHtml.includes('Unsupported by framework'));
            assert.ok(!views.overviewHtml.includes('Top Bottleneck'), 'Overview must not show a fabricated Top Bottleneck without step timings');
        } finally {
            dispose();
            store.dispose();
        }
    });

    test('No debug capability (debugging=false, debugTarget omitted): blocks debug across TestController, Inspector messages, and Outline UI while keeping rerun working', async () => {
        const { featureUri } = createScopedFixture('no_debug', [
            'Feature: No Debug Support',
            '  Scenario Outline: Verify rate',
            '    Given tier <tier>',
            '    Examples: Tiers',
            '      | tier |',
            '      | free |',
            '      | pro  |'
        ]);

        let runTargetCalls = 0;
        const noDebugAdapter: ExecutionAdapter = {
            id: 'NoDebugRunner',
            displayName: 'NoDebugRunner',
            frameworkKey: 'no-debug',
            capabilities: createDefaultCapabilities({
                scenarioStatus: true,
                stepStatus: true,
                stepDurations: true,
                sourceNavigation: true,
                debugging: false,
                outlineExampleGranularity: true
            }),
            // Intentionally omits debugTarget
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                runTargetCalls++;
                for (const ln of [6, 7]) {
                    const desc = ctx.resolveScenario(ln, 'Verify rate');
                    if (!desc) { continue; }
                    ctx.onEvent({
                        type: 'scenario_started',
                        runId: ctx.runId,
                        scenarioId: desc.id,
                        outlineScenarioId: desc.scenarioId,
                        testItemId: desc.testItemId,
                        featureId: desc.featureId,
                        featureName: desc.featureName,
                        featureUri: desc.featureUri,
                        scenarioName: desc.scenarioName,
                        exampleGroup: desc.exampleGroup,
                        exampleGroupIndex: desc.exampleGroupIndex,
                        exampleGroupLine: desc.exampleGroupLine,
                        exampleRowIndex: desc.exampleRowIndex,
                        exampleColumns: desc.exampleColumns,
                        exampleValues: desc.exampleValues,
                        isOutlineExample: true,
                        line: desc.line,
                        timestamp: 2000 + ln
                    });
                    ctx.onEvent({
                        type: 'scenario_finished',
                        runId: ctx.runId,
                        scenarioId: desc.id,
                        status: ln === 7 ? 'failed' : 'passed',
                        durationMs: 14,
                        endTime: 2014 + ln,
                        error: ln === 7 ? { message: 'Pro tier rate mismatch' } : undefined
                    });
                }
                return { exitCode: 1, executionEventsEmitted: 4 };
            }
        };

        const store = new ExecutionResultStore();
        const { priv, dispose } = createControllerWithAdapter(store, noDebugAdapter);
        let debugRunnerInvoked = false;
        const inspectorController = new ExecutionInspectorController(store, new SymbolCache(), {
            rerunTarget: async () => ({ executed: true }),
            debugTarget: async () => {
                debugRunnerInvoked = true;
                return { executed: true };
            }
        });

        const origShowWarn = vscode.window.showWarningMessage;
        const warnings: string[] = [];
        try {
            (vscode.window as any).showWarningMessage = async (msg: string) => {
                warnings.push(msg);
                return undefined;
            };

            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);

            // 1. Direct debug invocation in TestController is refused cleanly without creating a stranded run
            const ctsDbg = new vscode.CancellationTokenSource();
            const dbgOk = await priv.runHandler(new vscode.TestRunRequest([fileItem]), ctsDbg.token, 'debug');
            ctsDbg.dispose();
            assert.strictEqual(dbgOk, false);
            assert.strictEqual(store.getAllRuns().length, 0, 'Refused debug session must not create a run in store');
            assert.ok(warnings.some(w => w.includes('Debugging is not supported') && w.includes('NoDebugRunner')));

            // 2. Normal run succeeds cleanly and disables debug actions across Outline view + Inspector messages
            const ctsRun = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), ctsRun.token, 'run');
            ctsRun.dispose();
            assert.strictEqual(runTargetCalls, 1);

            const run = store.getLatestRun()!;
            const failedRow = run.scenarios.find(s => s.status === 'failed')!;
            const outlineView = buildScenarioOutlineResults(run, failedRow, { isWorkspaceTrusted: true })!;
            assert.strictEqual(outlineView.blocks[0].rows[0].canRerun, true);
            assert.strictEqual(outlineView.blocks[0].rows[0].canDebug, false, 'Outline row canDebug must be false when debugging=false');

            warnings.length = 0;
            await inspectorController.handleWebviewMessage({
                protocolVersion: 1,
                type: 'debugScenario',
                runId: run.id,
                scenarioId: failedRow.id
            });
            assert.strictEqual(debugRunnerInvoked, false, 'Host must block debugScenario when capabilities.debugging=false');
            assert.ok(warnings.some(w => w.includes('Debugging is not supported for this framework')));

            const views = renderInspectorViews(store, failedRow.id);
            assert.ok(!views.overviewHtml.includes('data-action="debug-scenario"'));
            assert.ok(views.failuresHtml.includes('Debugging is not supported by this framework'));
        } finally {
            (vscode.window as any).showWarningMessage = origShowWarn;
            inspectorController.dispose();
            dispose();
            store.dispose();
        }
    });

    test('Partial events: direct step_finished without step_started, mid-flight crash without scenario_finished, and unreported leaves settle consistently', async () => {
        const { featureUri } = createScopedFixture('partial_events', [
            'Feature: Partial Event Stream',
            '  Scenario: Completes with step_finished only',
            '    Given setup works',
            '  Scenario: Crashes mid-step',
            '    Given slow external call',
            '  Scenario: Never reached',
            '    Given skipped tail'
        ]);

        const partialAdapter: ExecutionAdapter = {
            id: 'PartialStreamRunner',
            displayName: 'Partial Stream Runner',
            frameworkKey: 'partial-stream',
            capabilities: createDefaultCapabilities({
                scenarioStatus: true,
                stepStatus: true,
                stepDurations: true,
                executionLogs: true,
                sourceNavigation: true
            }),
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                const s1 = ctx.resolveScenario(2, 'Completes with step_finished only')!;
                const s2 = ctx.resolveScenario(4, 'Crashes mid-step')!;

                // Scenario 1: emits step_finished directly without step_started, then finishes passed
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    testItemId: s1.testItemId,
                    featureId: s1.featureId,
                    featureName: s1.featureName,
                    featureUri: s1.featureUri,
                    scenarioName: s1.scenarioName,
                    line: s1.line,
                    timestamp: 3000
                });
                ctx.onEvent({
                    type: 'step_finished',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    stepId: `${s1.id}#step:0`,
                    index: 0,
                    keyword: 'Given',
                    text: 'setup works',
                    status: 'passed',
                    durationMs: 11,
                    endTime: 3011
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    status: 'passed',
                    durationMs: 11,
                    endTime: 3011
                });

                // Scenario 2: starts scenario + step, then crashes without step_finished or scenario_finished
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: s2.id,
                    testItemId: s2.testItemId,
                    featureId: s2.featureId,
                    featureName: s2.featureName,
                    featureUri: s2.featureUri,
                    scenarioName: s2.scenarioName,
                    line: s2.line,
                    timestamp: 3020
                });
                ctx.onEvent({
                    type: 'step_started',
                    runId: ctx.runId,
                    scenarioId: s2.id,
                    stepId: `${s2.id}#step:0`,
                    index: 0,
                    keyword: 'Given',
                    text: 'slow external call',
                    timestamp: 3020
                });
                ctx.onDiagnostic?.({
                    kind: 'truncated_stream',
                    message: 'Runner stream terminated mid-scenario',
                    priority: 'stream'
                });
                // Scenario 3 never emitted at all
                return { exitCode: 137, executionEventsEmitted: 5 };
            }
        };

        const store = new ExecutionResultStore();
        const { priv, dispose } = createControllerWithAdapter(store, partialAdapter);

        try {
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);
            const cts = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts.token, 'run');
            cts.dispose();

            const run = store.getLatestRun()!;
            assert.strictEqual(isTerminalRunStatus(run.status), true);
            assert.strictEqual(run.status, 'errored');
            assert.ok(run.processError?.message.includes('terminated mid-scenario'));

            // Zero stranded active scenarios or steps anywhere in the run
            for (const sc of run.scenarios) {
                assert.strictEqual(isTerminalScenarioStatus(sc.status), true, `Scenario ${sc.scenarioName} must be terminal, got ${sc.status}`);
                for (const st of sc.steps) {
                    assert.strictEqual(isTerminalStepStatus(st.status), true, `Step ${st.text} must be terminal, got ${st.status}`);
                }
            }

            const s1 = run.scenarios.find(s => s.line === 2)!;
            const s2 = run.scenarios.find(s => s.line === 4)!;
            const s3 = run.scenarios.find(s => s.line === 6)!;
            assert.strictEqual(s1.status, 'passed');
            assert.strictEqual(s1.steps.length, 1);
            assert.strictEqual(s1.steps[0].status, 'passed');
            assert.strictEqual(s2.status, 'errored');
            assert.strictEqual(s2.steps[0].status, 'errored');
            assert.strictEqual(s3.status, 'not_executed');

            const counts = computeExecutionCounts(run);
            assert.strictEqual(counts.total, 3);
            assert.strictEqual(counts.passed, 1);
            assert.strictEqual(counts.errored, 1);
            assert.strictEqual(counts.notExecuted, 1);
            assert.strictEqual(counts.running + counts.pending, 0);

            const views = renderInspectorViews(store, s2.id);
            assert.ok(!views.overviewHtml.includes('NaN'));
            assert.ok(views.overviewHtml.includes('Execution process error:'));
        } finally {
            dispose();
            store.dispose();
        }
    });

    test('Failure paths: throwing adapter and zero-event exitCode=0 fail safely without Behave wording and leave state clean for subsequent runs', async () => {
        const { featureUri } = createScopedFixture('failure_recovery', [
            'Feature: Adapter Failure Recovery',
            '  Scenario: Verify recovery',
            '    Given system is ready'
        ]);

        let mode: 'throw' | 'zero_events' | 'healthy' = 'throw';
        const togglingAdapter: ExecutionAdapter = {
            id: 'CustomPytestBdd',
            displayName: 'CustomPytestBdd',
            frameworkKey: 'custom-pytest-bdd',
            capabilities: createDefaultCapabilities({
                scenarioStatus: true,
                stepStatus: true,
                sourceNavigation: true
            }),
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                if (mode === 'throw') {
                    throw new Error('CustomPytestBdd plugin failed to load');
                }
                if (mode === 'zero_events') {
                    return {
                        exitCode: 0,
                        executionEventsEmitted: 0,
                        missingEventsMessage: 'CustomPytestBdd exited 0 with no collected tests'
                    };
                }
                const s1 = ctx.resolveScenario(2, 'Verify recovery')!;
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    testItemId: s1.testItemId,
                    featureId: s1.featureId,
                    featureName: s1.featureName,
                    featureUri: s1.featureUri,
                    scenarioName: s1.scenarioName,
                    line: s1.line
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    status: 'passed'
                });
                return { exitCode: 0, executionEventsEmitted: 2 };
            }
        };

        const store = new ExecutionResultStore();
        const currentTree = new CurrentExecutionTreeProvider(store);
        const { priv, dispose } = createControllerWithAdapter(store, togglingAdapter);

        try {
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);

            // 1. Adapter throws -> run finishes cleanly as errored, sidebar tooltip names CustomPytestBdd (NOT Behave)
            mode = 'throw';
            const cts1 = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts1.token, 'run');
            cts1.dispose();

            const thrownRun = store.getLatestRun()!;
            assert.strictEqual(thrownRun.status, 'errored');
            assert.ok(thrownRun.processError?.message.includes('CustomPytestBdd plugin failed to load'));
            const diagItem = currentTree.getChildren().find(i => i.label === 'Diagnose Workspace');
            assert.ok(diagItem, 'Process error must surface Diagnose Workspace sidebar item');
            assert.ok(
                String(diagItem!.tooltip).includes('CustomPytestBdd') && !String(diagItem!.tooltip).includes('Behave'),
                `Sidebar process-error diagnostics tooltip must not leak Behave wording: ${String(diagItem!.tooltip)}`
            );

            // 2. exitCode=0 with 0 events -> never inferred as passed
            mode = 'zero_events';
            const cts2 = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts2.token, 'run');
            cts2.dispose();

            const silentRun = store.getLatestRun()!;
            assert.strictEqual(silentRun.status, 'errored');
            assert.strictEqual(silentRun.scenarios[0].status, 'unknown', 'Zero-event exit 0 must mark scenario unknown, never passed');

            // 3. Subsequent healthy run in the same controller & store recovers cleanly
            mode = 'healthy';
            const cts3 = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts3.token, 'run');
            cts3.dispose();

            const healthyRun = store.getLatestRun()!;
            assert.strictEqual(healthyRun.status, 'passed');
            assert.strictEqual(healthyRun.scenarios[0].status, 'passed');
            assert.strictEqual(store.getAllRuns().length, 3);
        } finally {
            currentTree.dispose();
            dispose();
            store.dispose();
        }
    });
});
