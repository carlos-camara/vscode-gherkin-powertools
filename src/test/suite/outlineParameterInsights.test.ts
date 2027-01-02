import * as assert from 'assert';
import * as vm from 'vm';
import {
    ExecutionRun,
    ExecutionStatus,
    OUTLINE_SMALL_SAMPLE_THRESHOLD,
    ScenarioExecution,
    ScenarioOutlineResultsView,
    buildScenarioOutlineResults,
    computeOutlineParameterInsights,
    extractOutlineParameterColumns,
    filterScenarioOutlineRows
} from '../../executionInspector/models';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { ExecutionResultStore } from '../../executionInspector/store';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { getExecutionInspectorHtml } from '../../executionInspector/webview/htmlTemplate';
import { getSharedHelpersScript } from '../../executionInspector/webview/renderers/sharedHelpers';

const CAUSAL_CLAIM_PATTERN = /\b(causes?|caused|causing|responsible for|root cause|proves?|triggers?)\b/i;

function makeOutlineScenario(
    index: number,
    opts: {
        status: ExecutionStatus;
        columns?: string[];
        values?: string[];
        groupName?: string;
        groupIndex?: number;
        groupLine?: number;
        exampleLabel?: string;
        line?: number;
    }
): ScenarioExecution {
    const id = `file:///workspace/shop/features/pricing.feature#scenario:10#row:${index}`;
    return {
        id,
        scenarioId: 'file:///workspace/shop/features/pricing.feature#scenario:10',
        workspaceId: 'file:///workspace/shop',
        framework: 'Behave',
        featureId: 'file:///workspace/shop/features/pricing.feature',
        featureName: 'Pricing Matrix',
        featureUri: 'file:///workspace/shop/features/pricing.feature',
        line: opts.line ?? (14 + index),
        scenarioName: 'Calculate checkout total',
        isOutlineExample: true,
        exampleGroup: opts.groupName ?? 'Standard',
        exampleGroupIndex: opts.groupIndex ?? 0,
        exampleGroupLine: opts.groupLine ?? 12,
        exampleRowIndex: index,
        exampleColumns: opts.columns,
        exampleValues: opts.values,
        exampleLabel: opts.exampleLabel ?? (opts.values ? opts.values.join(' | ') : undefined),
        status: opts.status,
        durationMs: opts.status === 'skipped' || opts.status === 'not_executed' ? undefined : 45 + index,
        timingComplete: opts.status === 'passed' || opts.status === 'failed' || opts.status === 'errored',
        steps: [],
        tags: ['@pricing'],
        output: '',
        outputTruncated: false
    };
}

function makeOutlineRun(scenarios: ScenarioExecution[]): ExecutionRun {
    return {
        id: 'outline-insights-run-1',
        sequenceNumber: 1,
        name: 'Pricing Outline Suite',
        framework: 'Behave',
        mode: 'run',
        status: scenarios.some(s => s.status === 'failed' || s.status === 'errored') ? 'failed' : 'passed',
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_001_000,
        durationMs: 1000,
        workspaceId: 'file:///workspace/shop',
        workspaceName: 'shop',
        capabilities: BEHAVE_CAPABILITIES,
        totalSelected: scenarios.length,
        scenarios,
        output: '',
        outputTruncated: false
    };
}

interface OutlineWebviewHarness {
    ui: Record<string, unknown>;
    renderOutlineResultsCard(run: unknown, selected: unknown): string;
    computeClientOutlineParameterInsights(view: unknown, filteredEntries: unknown[]): Record<string, unknown>;
    getFilteredOutlineEntries(view: unknown, outlineKey: string): unknown[];
}

function loadOutlineWebviewHarness(initialSnapshot: unknown): OutlineWebviewHarness {
    const raw = getSharedHelpersScript(JSON.stringify(initialSnapshot));
    const scriptBody = raw
        .replace(/^\(function \(\) \{\s*/, '')
        .concat('\nglobalThis.__harness = { ui, renderOutlineResultsCard, computeClientOutlineParameterInsights, getFilteredOutlineEntries };');

    const sandbox: Record<string, unknown> = {
        acquireVsCodeApi: () => ({ postMessage: () => undefined }),
        window: { innerWidth: 1200, matchMedia: () => ({ matches: false }) },
        document: { getElementById: () => null },
        Date,
        Map,
        Set,
        WeakMap,
        Array,
        Object,
        String,
        Number,
        Boolean,
        Math,
        JSON,
        RegExp,
        setTimeout,
        clearTimeout
    };
    sandbox.globalThis = sandbox;
    vm.runInNewContext(scriptBody, sandbox, { timeout: 1500 });
    return sandbox.__harness as OutlineWebviewHarness;
}

suite('Scenario Outline Parameter Insights', () => {
    test('Normal success case: descriptive counts by parameter reconcile strictly with rows without causal claims', () => {
        const scenarios = [
            makeOutlineScenario(0, { status: 'passed', columns: ['region', 'tier'], values: ['eu', 'gold'] }),
            makeOutlineScenario(1, { status: 'passed', columns: ['region', 'tier'], values: ['eu', 'silver'] }),
            makeOutlineScenario(2, { status: 'passed', columns: ['region', 'tier'], values: ['eu', 'bronze'] }),
            makeOutlineScenario(3, { status: 'failed', columns: ['region', 'tier'], values: ['us', 'gold'] }),
            makeOutlineScenario(4, { status: 'errored', columns: ['region', 'tier'], values: ['us', 'silver'] }),
            makeOutlineScenario(5, { status: 'skipped', columns: ['region', 'tier'], values: ['us', 'bronze'] }),
            makeOutlineScenario(6, { status: 'not_executed', columns: ['region', 'tier'], values: ['apac', 'gold'] }),
            makeOutlineScenario(7, { status: 'unknown', columns: ['region', 'tier'], values: ['apac', 'silver'] }),
            makeOutlineScenario(8, { status: 'passed', columns: ['region', 'tier'], values: ['apac', 'bronze'] })
        ];
        const run = makeOutlineRun(scenarios);
        const view = buildScenarioOutlineResults(run, scenarios[0])!;
        assert.ok(view);

        assert.deepStrictEqual(extractOutlineParameterColumns(view), ['region', 'tier']);

        const insights = computeOutlineParameterInsights(view, { parameterName: 'region' });
        assert.strictEqual(insights.selectedParameter, 'region');
        assert.strictEqual(insights.parameterFound, true);
        assert.strictEqual(insights.totalRows, 9);
        assert.strictEqual(insights.unfilteredTotalRows, 9);
        assert.strictEqual(insights.isFiltered, false);
        assert.strictEqual(insights.coveredRowCount, 9);
        assert.strictEqual(insights.missingRowCount, 0);
        assert.strictEqual(insights.hasSmallSample, false, 'Every bucket has n = 3 >= 3');
        assert.strictEqual(CAUSAL_CLAIM_PATTERN.test(insights.descriptiveNotice), false, 'Notice must never make causal claims');
        assert.ok(insights.descriptiveNotice.toLowerCase().includes('not causal'));

        // Deterministic ordering: failedTotal desc -> us (2 failures) first, then apac (0, alpha), then eu (0, alpha)
        assert.deepStrictEqual(insights.buckets.map(b => b.value), ['us', 'apac', 'eu']);

        const us = insights.buckets[0];
        assert.strictEqual(us.total, 3);
        assert.strictEqual(us.failed, 1);
        assert.strictEqual(us.errored, 1);
        assert.strictEqual(us.failedTotal, 2);
        assert.strictEqual(us.skipped, 1);
        assert.strictEqual(us.executed, 2);
        assert.strictEqual(us.passRatePercent, 0);
        assert.strictEqual(us.failRatePercent, 100);
        assert.strictEqual(us.isSmallSample, false);

        const apac = insights.buckets[1];
        assert.strictEqual(apac.total, 3);
        assert.strictEqual(apac.passed, 1);
        assert.strictEqual(apac.notExecuted, 1);
        assert.strictEqual(apac.unknown, 1);
        assert.strictEqual(apac.executed, 1);
        assert.strictEqual(apac.passRatePercent, 100);

        const eu = insights.buckets[2];
        assert.strictEqual(eu.total, 3);
        assert.strictEqual(eu.passed, 3);
        assert.strictEqual(eu.failedTotal, 0);
        assert.strictEqual(eu.passRatePercent, 100);

        // Exact reconciliation invariant
        const bucketTotalSum = insights.buckets.reduce((acc, b) => acc + b.total, 0);
        assert.strictEqual(bucketTotalSum + insights.missingRowCount, insights.totalRows);
        for (const b of insights.buckets) {
            assert.strictEqual(
                b.passed + b.failedTotal + b.skipped + b.notExecuted + b.unknown + b.cancelled + b.running + b.pending,
                b.total
            );
        }
    });

    test('Reuses existing row filters (outlineSearch and outlineStatusFilter) and reconciles strictly with filtered rows', () => {
        const scenarios = [
            makeOutlineScenario(0, { status: 'passed', columns: ['region', 'tier'], values: ['eu', 'gold'] }),
            makeOutlineScenario(1, { status: 'failed', columns: ['region', 'tier'], values: ['eu', 'silver'] }),
            makeOutlineScenario(2, { status: 'failed', columns: ['region', 'tier'], values: ['us', 'gold'] }),
            makeOutlineScenario(3, { status: 'passed', columns: ['region', 'tier'], values: ['us', 'silver'] }),
            makeOutlineScenario(4, { status: 'skipped', columns: ['region', 'tier'], values: ['us', 'bronze'] })
        ];
        const run = makeOutlineRun(scenarios);
        const view = buildScenarioOutlineResults(run, scenarios[0])!;

        const failedOnly = computeOutlineParameterInsights(view, {
            parameterName: 'region',
            filter: { statusFilter: 'failed' }
        });
        assert.strictEqual(failedOnly.isFiltered, true);
        assert.strictEqual(failedOnly.totalRows, 2);
        assert.strictEqual(failedOnly.unfilteredTotalRows, 5);
        assert.strictEqual(failedOnly.buckets.reduce((s, b) => s + b.total, 0), 2);
        assert.deepStrictEqual(failedOnly.buckets.map(b => [b.value, b.failedTotal]), [['eu', 1], ['us', 1]]);

        const searchGold = computeOutlineParameterInsights(view, {
            parameterName: 'region',
            filter: { search: 'gold' }
        });
        assert.strictEqual(searchGold.isFiltered, true);
        assert.strictEqual(searchGold.totalRows, 2);
        assert.strictEqual(searchGold.buckets.find(b => b.value === 'eu')?.passed, 1);
        assert.strictEqual(searchGold.buckets.find(b => b.value === 'us')?.failedTotal, 1);

        // Verify parity with filterScenarioOutlineRows
        const directFilter = filterScenarioOutlineRows(view, { search: 'gold', statusFilter: 'failed' });
        const combinedInsights = computeOutlineParameterInsights(view, {
            parameterName: 'region',
            filter: { search: 'gold', statusFilter: 'failed' }
        });
        assert.strictEqual(combinedInsights.totalRows, directFilter.totalRows);
        assert.strictEqual(combinedInsights.totalRows, 1);
        assert.strictEqual(combinedInsights.buckets[0].value, 'us');
    });

    test('Small sample edge case: flags n < 3 explicitly without causal overclaiming', () => {
        const scenarios = [
            makeOutlineScenario(0, { status: 'failed', columns: ['payment'], values: ['crypto'] }),
            makeOutlineScenario(1, { status: 'passed', columns: ['payment'], values: ['card'] })
        ];
        const run = makeOutlineRun(scenarios);
        const view = buildScenarioOutlineResults(run, scenarios[0])!;

        const insights = computeOutlineParameterInsights(view, { parameterName: 'payment' });
        assert.strictEqual(insights.totalRows, 2);
        assert.strictEqual(insights.hasSmallSample, true);
        assert.ok(insights.buckets.every(b => b.isSmallSample && b.total < OUTLINE_SMALL_SAMPLE_THRESHOLD));
        assert.ok(insights.descriptiveNotice.includes(`n < ${OUTLINE_SMALL_SAMPLE_THRESHOLD}`));
        assert.strictEqual(CAUSAL_CLAIM_PATTERN.test(insights.descriptiveNotice), false);
    });

    test('Duplicate values edge case: preserves and counts every duplicate row independently', () => {
        const scenarios = [
            makeOutlineScenario(0, { status: 'passed', columns: ['region', 'tier'], values: ['eu', 'gold'] }),
            makeOutlineScenario(1, { status: 'passed', columns: ['region', 'tier'], values: ['eu', 'gold'] }),
            makeOutlineScenario(2, { status: 'failed', columns: ['region', 'tier'], values: ['eu', 'gold'] }),
            makeOutlineScenario(3, { status: 'skipped', columns: ['region', 'tier'], values: ['eu', 'gold'] })
        ];
        const run = makeOutlineRun(scenarios);
        const view = buildScenarioOutlineResults(run, scenarios[0])!;

        const insights = computeOutlineParameterInsights(view, { parameterName: 'tier' });
        assert.strictEqual(insights.totalRows, 4);
        assert.strictEqual(insights.distinctValueCount, 1);
        assert.strictEqual(insights.buckets.length, 1);
        const gold = insights.buckets[0];
        assert.strictEqual(gold.value, 'gold');
        assert.strictEqual(gold.total, 4);
        assert.strictEqual(gold.hasDuplicateValues, true);
        assert.strictEqual(gold.passed, 2);
        assert.strictEqual(gold.failedTotal, 1);
        assert.strictEqual(gold.skipped, 1);
        assert.strictEqual(gold.executed, 3);
        assert.strictEqual(gold.passRatePercent, 66.7);
        assert.strictEqual(gold.scenarioIds.length, 4);
    });

    test('Missing parameter edge cases: distinguishes missing columns, truncated values, literal Unknown, blank cells, and missing metadata', () => {
        // 1. Multi-block outline where Block 1 has ['region', 'discount'] (with literal 'Unknown', truncated value, and blank cell)
        //    and Block 2 only has ['region'] (missing 'discount' column entirely)
        const scenarios = [
            makeOutlineScenario(0, { status: 'passed', columns: ['region', 'discount'], values: ['eu', '10%'], groupName: 'Promo', groupIndex: 0, groupLine: 12 }),
            makeOutlineScenario(1, { status: 'failed', columns: ['region', 'discount'], values: ['eu', 'Unknown'], groupName: 'Promo', groupIndex: 0, groupLine: 12 }),
            makeOutlineScenario(2, { status: 'passed', columns: ['region', 'discount'], values: ['us'], groupName: 'Promo', groupIndex: 0, groupLine: 12 }),
            makeOutlineScenario(3, { status: 'passed', columns: ['region', 'discount'], values: ['us', '   '], groupName: 'Promo', groupIndex: 0, groupLine: 12 }),
            makeOutlineScenario(4, { status: 'failed', columns: ['region'], values: ['apac'], groupName: 'No Promo', groupIndex: 1, groupLine: 22 })
        ];
        const run = makeOutlineRun(scenarios);
        const view = buildScenarioOutlineResults(run, scenarios[0])!;

        const discountInsights = computeOutlineParameterInsights(view, { parameterName: 'discount' });
        assert.strictEqual(discountInsights.parameterFound, true);
        assert.strictEqual(discountInsights.totalRows, 5);
        assert.strictEqual(discountInsights.coveredRowCount, 2, 'Only 10% and literal Unknown are present values');
        assert.strictEqual(discountInsights.missingRowCount, 3, 'Truncated row + blank cell + Block 2 missing column');
        assert.strictEqual(discountInsights.emptyValueRowCount, 1, 'Exactly one blank cell');
        assert.strictEqual(
            discountInsights.buckets.reduce((s, b) => s + b.total, 0) + discountInsights.missingRowCount,
            discountInsights.totalRows
        );
        assert.ok(discountInsights.buckets.some(b => b.value === 'Unknown' && b.total === 1), 'Literal Unknown cell must remain a real value');
        assert.ok(discountInsights.buckets.some(b => b.value === '10%' && b.total === 1));

        // 2. Nonexistent parameter name does not throw and reports parameterFound=false cleanly
        const nonexistent = computeOutlineParameterInsights(view, { parameterName: 'nonexistent_col' });
        assert.strictEqual(nonexistent.parameterFound, false);
        assert.strictEqual(nonexistent.buckets.length, 0);
        assert.strictEqual(nonexistent.missingRowCount, 5);

        // 3. Synthetic fallback-only outline (no structured columns/values recorded)
        const unstructScenarios = [
            makeOutlineScenario(0, { status: 'passed', columns: undefined, values: undefined, exampleLabel: undefined }),
            makeOutlineScenario(1, { status: 'failed', columns: undefined, values: undefined, exampleLabel: undefined })
        ];
        const unstructView = buildScenarioOutlineResults(makeOutlineRun(unstructScenarios), unstructScenarios[0])!;
        const unstructInsights = computeOutlineParameterInsights(unstructView);
        assert.deepStrictEqual(unstructInsights.availableParameters, []);
        assert.strictEqual(unstructInsights.parameterFound, false);
        assert.strictEqual(unstructInsights.missingRowCount, 2);
        assert.ok(unstructInsights.descriptiveNotice.includes('Structured parameter metadata was not recorded'));
    });

    test('Webview integration & failure paths: renders safe escaped parameter breakdown, reuses outlineSearch filter, and handles malformed input safely', () => {
        // Malformed / null inputs never throw
        const nullRes = computeOutlineParameterInsights(null);
        assert.strictEqual(nullRes.totalRows, 0);
        assert.deepStrictEqual(nullRes.buckets, []);

        const malformedView = { blocks: [null, { columns: ['a'], rows: [null] }] } as unknown as ScenarioOutlineResultsView;
        const malRes = computeOutlineParameterInsights(malformedView, { parameterName: 'a' });
        assert.strictEqual(malRes.totalRows, 0);
        assert.deepStrictEqual(malRes.buckets, []);

        // Full store -> snapshot -> HTML -> client webview render with XSS-like parameter value
        const store = new ExecutionResultStore();
        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'param-ui-run',
                name: 'Param UI Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///workspace/shop',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 3,
                timestamp: 1000
            });
            const rows = [
                { id: 'r1', vals: ['eu', '<img src=x onerror=alert(1)>'], status: 'failed' as const },
                { id: 'r2', vals: ['eu', 'gold'], status: 'passed' as const },
                { id: 'r3', vals: ['us', 'gold'], status: 'passed' as const }
            ];
            rows.forEach((r, idx) => {
                store.applyEvent({
                    type: 'scenario_started',
                    runId: 'param-ui-run',
                    scenarioId: `file:///workspace/shop/p.feature#scenario:5#row:${idx}`,
                    featureId: 'file:///workspace/shop/p.feature',
                    featureName: 'Pricing',
                    featureUri: 'file:///workspace/shop/p.feature',
                    line: 10 + idx,
                    scenarioName: 'Check price',
                    isOutlineExample: true,
                    exampleGroup: 'Rates',
                    exampleGroupIndex: 0,
                    exampleGroupLine: 8,
                    exampleRowIndex: idx,
                    exampleColumns: ['region', 'tier'],
                    exampleValues: r.vals,
                    exampleLabel: r.vals.join(' | '),
                    timestamp: 1010 + idx
                });
                store.applyEvent({
                    type: 'scenario_finished',
                    runId: 'param-ui-run',
                    scenarioId: `file:///workspace/shop/p.feature#scenario:5#row:${idx}`,
                    status: r.status,
                    durationMs: 20,
                    endTime: 1030 + idx
                });
            });
            store.applyEvent({ type: 'run_finished', runId: 'param-ui-run', status: 'failed', timestamp: 1100 });
            store.selectTab('timeline', 'file:///workspace/shop/p.feature#scenario:5#row:0');

            const snapshot = buildInspectorSnapshot(store);
            const fullHtml = getExecutionInspectorHtml({
                nonce: 'paramtestnonce123',
                cspSource: 'vscode-webview:',
                initialSnapshot: snapshot
            });
            assert.ok(fullHtml.includes('outline-param-select'));

            const harness = loadOutlineWebviewHarness(snapshot);
            const run = snapshot.selectedRun!;
            const selected = run.scenarios[0];

            // Default render shows Parameter Breakdown with n=3, Small sample (n < 3), and escaped XSS payload
            const initialHtml = harness.renderOutlineResultsCard(run, selected);
            assert.ok(initialHtml.includes('Parameter Breakdown'));
            assert.ok(initialHtml.includes('n = 3'));
            assert.ok(initialHtml.includes('Small sample (n &lt; 3)'));
            assert.ok(initialHtml.includes('descriptive only, not causal'));
            assert.strictEqual(CAUSAL_CLAIM_PATTERN.test(initialHtml), false);

            // Switch selected parameter to 'tier' and confirm hostile HTML payload is strictly escaped
            harness.ui.outlineInsightParam = 'tier';
            const tierHtml = harness.renderOutlineResultsCard(run, selected);
            assert.strictEqual(tierHtml.includes('<img src=x'), false, 'Raw HTML parameter value must be escaped');
            assert.ok(tierHtml.includes('&lt;img src=x onerror=alert(1)&gt;'));

            // Reusing existing outlineSearch filter narrows both table and parameter counts cleanly
            harness.ui.outlineSearch = 'gold';
            const filteredHtml = harness.renderOutlineResultsCard(run, selected);
            assert.ok(filteredHtml.includes('n = 2 of 3'));
            assert.ok(filteredHtml.includes('aria-pressed="true"'));

            // Zero-match filter degrades cleanly and clearing restores full counts
            harness.ui.outlineSearch = 'no-such-row-value';
            const emptyFilterHtml = harness.renderOutlineResultsCard(run, selected);
            assert.ok(emptyFilterHtml.includes('No Examples rows match the active filter.'));
            assert.ok(emptyFilterHtml.includes('n = 0 of 3'));

            harness.ui.outlineSearch = '';
            const restoredHtml = harness.renderOutlineResultsCard(run, selected);
            assert.ok(restoredHtml.includes('n = 3'));

            // Dedicated outlineParamFilter keeps Group by stable, retains sibling value cards for 1-click switching, and updates block header counts
            harness.ui.outlineInsightParam = '';
            harness.ui.outlineParamFilter = { param: 'region', value: 'eu' };
            const paramFilteredHtml = harness.renderOutlineResultsCard(run, selected);
            assert.ok(paramFilteredHtml.includes('region = eu'), 'Active parameter filter pill must be visible');
            assert.ok(paramFilteredHtml.includes('data-param-name="region" data-param-value="eu" aria-pressed="true"'), 'Selected param card must stay active under region');
            assert.ok(paramFilteredHtml.includes('data-param-name="region" data-param-value="us"'), 'Sibling value card must stay visible for 1-click switching');
            assert.ok(paramFilteredHtml.includes('2 of 3 rows'), 'Examples block header must reflect filtered row count');

            // Switching Group by to another parameter drills down inside the active param filter
            harness.ui.outlineInsightParam = 'tier';
            const crossDimHtml = harness.renderOutlineResultsCard(run, selected);
            assert.ok(crossDimHtml.includes('n = 2 of 3'), 'Cross-dimension Group by must scope counts to active parameter filter');
            harness.ui.outlineParamFilter = null;
            harness.ui.outlineInsightParam = '';
        } finally {
            store.dispose();
        }
    });

    test('Parameter filter reconciles mixed-case values exactly with parameter bucket counts', () => {
        const store = new ExecutionResultStore();
        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'case-param-run',
                framework: 'behave',
                mode: 'run',
                name: 'Case Sensitivity Suite',
                workspaceId: 'file:///workspace/shop',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 3,
                timestamp: 1000
            });
            const rows = [
                { vals: ['Gold'], status: 'failed' as const },
                { vals: ['gold'], status: 'passed' as const },
                { vals: ['gold'], status: 'passed' as const }
            ];
            rows.forEach((r, idx) => {
                store.applyEvent({
                    type: 'scenario_started',
                    runId: 'case-param-run',
                    scenarioId: `file:///workspace/shop/c.feature#scenario:5#row:${idx}`,
                    featureId: 'file:///workspace/shop/c.feature',
                    featureName: 'Tiers',
                    featureUri: 'file:///workspace/shop/c.feature',
                    line: 10 + idx,
                    scenarioName: 'Check tier',
                    isOutlineExample: true,
                    exampleGroup: 'Tiers',
                    exampleGroupIndex: 0,
                    exampleGroupLine: 8,
                    exampleRowIndex: idx,
                    exampleColumns: ['tier'],
                    exampleValues: r.vals,
                    exampleLabel: r.vals[0],
                    timestamp: 1010 + idx
                });
                store.applyEvent({
                    type: 'scenario_finished',
                    runId: 'case-param-run',
                    scenarioId: `file:///workspace/shop/c.feature#scenario:5#row:${idx}`,
                    status: r.status,
                    durationMs: 15,
                    endTime: 1030 + idx
                });
            });
            store.applyEvent({ type: 'run_finished', runId: 'case-param-run', status: 'failed', timestamp: 1100 });
            store.selectTab('timeline', 'file:///workspace/shop/c.feature#scenario:5#row:0');

            const snapshot = buildInspectorSnapshot(store);
            const harness = loadOutlineWebviewHarness(snapshot);
            const run = snapshot.selectedRun!;
            const selected = run.scenarios[0];

            // Mount initial outline key before applying parameter filter
            harness.renderOutlineResultsCard(run, selected);

            harness.ui.outlineInsightParam = 'tier';
            harness.ui.outlineParamFilter = { param: 'tier', value: 'Gold' };
            const html = harness.renderOutlineResultsCard(run, selected);
            assert.ok(html.includes('1 of 3 rows'), 'Filtering for "Gold" must match only the 1 exact-case row, not lowercase "gold"');
            assert.ok(html.includes('data-param-name="tier" data-param-value="Gold" aria-pressed="true"'));
            assert.ok(html.includes('data-param-name="tier" data-param-value="gold" aria-pressed="false"'));
        } finally {
            store.dispose();
        }
    });
});
