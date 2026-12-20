import * as assert from 'assert';
import { ExecutionResultStore } from '../../executionInspector/store';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { CurrentExecutionTreeProvider } from '../../executionInspector/sidebarProvider';
import {
    ExecutionInspectorController,
    buildInspectorSnapshot
} from '../../executionInspector/inspectorPanel';
import {
    computeRunAnalytics,
    formatExecutionSummaryMarkdown
} from '../../executionInspector/analytics';

suite('Execution Analytics UI, Sidebar & Export Parity Test Suite', () => {
    test('UI snapshot, Sidebar, pure analytics service, and Markdown export agree identically including custom compareRunId baseline', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const sidebar = new CurrentExecutionTreeProvider(store);
        const fakeSymbolCache = { async getStepDefinitions() { return []; } } as any;
        const controller = new ExecutionInspectorController(
            store,
            fakeSymbolCache,
            {
                rerunTarget: async () => ({ executed: true }),
                debugTarget: async () => ({ executed: true })
            },
            10
        );

        try {
            // Run #1: passed (baseline A)
            store.applyEvent({
                type: 'run_started',
                runId: 'parity-r1',
                name: 'Parity Suite',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/parity',
                workspaceName: 'parity',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 2,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'parity-r1',
                scenario: {
                    id: 'file:///ws/parity/a.feature#scenario:3',
                    featureId: 'file:///ws/parity/a.feature',
                    featureName: 'Parity',
                    featureUri: 'file:///ws/parity/a.feature',
                    scenarioId: 'file:///ws/parity/a.feature#scenario:3',
                    scenarioName: 'Alpha',
                    isOutlineExample: false,
                    line: 3
                }
            });
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'parity-r1',
                scenario: {
                    id: 'file:///ws/parity/a.feature#scenario:8',
                    featureId: 'file:///ws/parity/a.feature',
                    featureName: 'Parity',
                    featureUri: 'file:///ws/parity/a.feature',
                    scenarioId: 'file:///ws/parity/a.feature#scenario:8',
                    scenarioName: 'Beta',
                    isOutlineExample: false,
                    line: 8
                }
            });
            store.applyEvent({ type: 'scenario_finished', runId: 'parity-r1', scenarioId: 'file:///ws/parity/a.feature#scenario:3', status: 'passed', durationMs: 30, endTime: 1030 });
            store.applyEvent({ type: 'scenario_finished', runId: 'parity-r1', scenarioId: 'file:///ws/parity/a.feature#scenario:8', status: 'passed', durationMs: 40, endTime: 1070 });
            store.applyEvent({ type: 'run_finished', runId: 'parity-r1', timestamp: 1100 });

            // Run #2: both failed (immediate previous run)
            store.applyEvent({
                type: 'run_started',
                runId: 'parity-r2',
                name: 'Parity Suite',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/parity',
                workspaceName: 'parity',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 2,
                timestamp: 2000
            });
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'parity-r2',
                scenario: {
                    id: 'file:///ws/parity/a.feature#scenario:3',
                    featureId: 'file:///ws/parity/a.feature',
                    featureName: 'Parity',
                    featureUri: 'file:///ws/parity/a.feature',
                    scenarioId: 'file:///ws/parity/a.feature#scenario:3',
                    scenarioName: 'Alpha',
                    isOutlineExample: false,
                    line: 3
                }
            });
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'parity-r2',
                scenario: {
                    id: 'file:///ws/parity/a.feature#scenario:8',
                    featureId: 'file:///ws/parity/a.feature',
                    featureName: 'Parity',
                    featureUri: 'file:///ws/parity/a.feature',
                    scenarioId: 'file:///ws/parity/a.feature#scenario:8',
                    scenarioName: 'Beta',
                    isOutlineExample: false,
                    line: 8
                }
            });
            store.applyEvent({ type: 'scenario_finished', runId: 'parity-r2', scenarioId: 'file:///ws/parity/a.feature#scenario:3', status: 'failed', durationMs: 25, endTime: 2025, error: { message: 'AssertionError: alpha broken' } });
            store.applyEvent({ type: 'scenario_finished', runId: 'parity-r2', scenarioId: 'file:///ws/parity/a.feature#scenario:8', status: 'failed', durationMs: 35, endTime: 2060, error: { message: 'AssertionError: beta broken' } });
            store.applyEvent({ type: 'run_finished', runId: 'parity-r2', timestamp: 2100 });

            // Run #3: Alpha passed, Beta failed
            store.applyEvent({
                type: 'run_started',
                runId: 'parity-r3',
                name: 'Parity Suite',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/parity',
                workspaceName: 'parity',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 2,
                timestamp: 3000
            });
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'parity-r3',
                scenario: {
                    id: 'file:///ws/parity/a.feature#scenario:3',
                    featureId: 'file:///ws/parity/a.feature',
                    featureName: 'Parity',
                    featureUri: 'file:///ws/parity/a.feature',
                    scenarioId: 'file:///ws/parity/a.feature#scenario:3',
                    scenarioName: 'Alpha',
                    isOutlineExample: false,
                    line: 3
                }
            });
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: 'parity-r3',
                scenario: {
                    id: 'file:///ws/parity/a.feature#scenario:8',
                    featureId: 'file:///ws/parity/a.feature',
                    featureName: 'Parity',
                    featureUri: 'file:///ws/parity/a.feature',
                    scenarioId: 'file:///ws/parity/a.feature#scenario:8',
                    scenarioName: 'Beta',
                    isOutlineExample: false,
                    line: 8
                }
            });
            store.applyEvent({ type: 'scenario_finished', runId: 'parity-r3', scenarioId: 'file:///ws/parity/a.feature#scenario:3', status: 'passed', durationMs: 20, endTime: 3020 });
            store.applyEvent({ type: 'scenario_finished', runId: 'parity-r3', scenarioId: 'file:///ws/parity/a.feature#scenario:8', status: 'failed', durationMs: 30, endTime: 3050, error: { message: 'AssertionError: beta broken' } });
            store.applyEvent({ type: 'run_finished', runId: 'parity-r3', timestamp: 3100 });

            const run3 = store.getRun('parity-r3')!;
            const pureWithCustomBase = computeRunAnalytics(run3, {
                allRuns: store.getAllRuns(),
                compareRunId: 'parity-r1',
                nowMs: 4000
            });
            const snapshot = buildInspectorSnapshot(store, 'parity-r1', true, undefined, 4000);
            assert.ok(snapshot.selectedRun);

            // UI snapshot matches pure analytics service identically
            assert.deepStrictEqual(snapshot.selectedRun.counts, pureWithCustomBase.counts);
            assert.deepStrictEqual(snapshot.selectedRun.performance, pureWithCustomBase.performance);
            assert.deepStrictEqual(snapshot.selectedRun.failureClusters, pureWithCustomBase.failureClusters);
            assert.deepStrictEqual(snapshot.selectedRun.featureBreakdown, pureWithCustomBase.featureBreakdown);
            assert.deepStrictEqual(snapshot.selectedRun.tagBreakdown, pureWithCustomBase.tagBreakdown);
            assert.deepStrictEqual(snapshot.selectedRun.comparisonDelta, pureWithCustomBase.comparisonDelta);
            assert.strictEqual(snapshot.selectedRun.comparisonDelta?.previousRunId, 'parity-r1');
            assert.strictEqual(snapshot.selectedRun.comparisonDelta?.regressionScenarioIds.length, 1);

            // Sidebar items reflect the exact same counts
            const sidebarItems = sidebar.getChildren();
            const passedItem = sidebarItems.find(i => i.label === 'Passed');
            const failedItem = sidebarItems.find(i => i.label === 'Failed');
            assert.strictEqual(passedItem?.description, String(pureWithCustomBase.counts.passed));
            assert.strictEqual(failedItem?.description, String(pureWithCustomBase.counts.failedTotal));

            // Controller buildMarkdownExport (backing exportMarkdown) must honor the user's
            // selected compareRunId (parity-r1), matching the exact Markdown generated by
            // the pure analytics service.
            await controller.handleWebviewMessage({ type: 'selectCompareRun', compareRunId: 'parity-r1' });
            const exportedCustom = controller.buildMarkdownExport('parity-r3');

            const expectedMarkdown = formatExecutionSummaryMarkdown(run3, pureWithCustomBase.comparisonDelta);
            assert.strictEqual(exportedCustom, expectedMarkdown);
            assert.ok(exportedCustom && exportedCustom.includes('vs Run #1'));
            assert.ok(exportedCustom && exportedCustom.includes('1 new regression(s)'));

            // Failure path: selecting a nonexistent compareRunId resets cleanly to previous completed run (Run #2)
            await controller.handleWebviewMessage({ type: 'selectCompareRun', compareRunId: 'evicted-run' });
            const exportedFallback = controller.buildMarkdownExport('parity-r3');
            assert.ok(exportedFallback && exportedFallback.includes('vs Run #2'));
            assert.ok(exportedFallback && exportedFallback.includes('1 fixed'));
            assert.strictEqual(controller.buildMarkdownExport('does-not-exist'), undefined);
        } finally {
            controller.dispose();
            sidebar.dispose();
            store.dispose();
        }
    });
});
