import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import { GherkinTestController, extractLineFromId } from '../../testController';
import { clearAllExecutionReservations } from '../../execution';
import {
    BEHAVE_CAPABILITIES,
    BehaveEventNormalizer,
    BehaveScenarioDescriptor
} from '../../executionInspector/behaveAdapter';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    buildDeduplicatedScenarioOutlineResults,
    buildScenarioOutlineResults,
    computeExecutionCounts,
    computeOutlineParameterInsights,
    computeRunAnalytics,
    extractOutlineParameterColumns
} from '../../executionInspector/models';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { getSharedHelpersScript } from '../../executionInspector/webview/renderers/sharedHelpers';
import { ExecutionInspectorController } from '../../executionInspector/webview/controller';
import { SymbolCache } from '../../cache';

interface OutlineUiHarness {
    ui: Record<string, unknown>;
    getActiveOutlineView(run: unknown, selected: unknown): { key: string; view: Record<string, unknown> } | null;
    getOutlineSiblings(run: unknown, sc: unknown): Array<{ id: string }>;
    renderOutlineResultsCard(run: unknown, selected: unknown): string;
    renderSiblingStrip(run: unknown, sc: unknown, targetTab: string): string;
}

function loadOutlineUiHarness(initialSnapshot: unknown): OutlineUiHarness {
    const raw = getSharedHelpersScript(JSON.stringify(initialSnapshot));
    const scriptBody = raw
        .replace(/^\(function \(\) \{\s*/, '')
        .concat(
            '\nglobalThis.__outlineHarness = { ui, getActiveOutlineView, getOutlineSiblings, renderOutlineResultsCard, renderSiblingStrip };'
        );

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
    return sandbox.__outlineHarness as OutlineUiHarness;
}

function collectLeafItems(root: vscode.TestItem): vscode.TestItem[] {
    const leaves: vscode.TestItem[] = [];
    const visit = (item: vscode.TestItem) => {
        if (item.children.size === 0) {
            if (item.description === 'Example' || item.description === 'Scenario') {
                leaves.push(item);
            }
            return;
        }
        item.children.forEach(child => visit(child));
    };
    visit(root);
    return leaves;
}

suite('Scenario Outline Results End-to-End Regression Suite', () => {
    let tempRoot: string;
    let configDiagnostics: vscode.DiagnosticCollection;
    let configService: ConfigurationService;
    let origGetWorkspaceFolder: typeof vscode.workspace.getWorkspaceFolder;
    let controllerSeq = 0;

    setup(() => {
        clearAllExecutionReservations();
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-outline-reg-'));
        configDiagnostics = vscode.languages.createDiagnosticCollection('gherkin-outline-reg-config');
        const dummyLoader = { async load() { return null; } };
        configService = new ConfigurationService(configDiagnostics, dummyLoader);
        origGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
    });

    teardown(() => {
        (vscode.workspace as unknown as { getWorkspaceFolder: typeof vscode.workspace.getWorkspaceFolder }).getWorkspaceFolder = origGetWorkspaceFolder;
        configDiagnostics.dispose();
        clearAllExecutionReservations();
        try {
            fs.rmSync(tempRoot, { recursive: true, force: true });
        } catch {
            // Best-effort cleanup of temp directory on Windows
        }
    });

    function createScopedWorkspace(name: string): { rootPath: string; folder: vscode.WorkspaceFolder } {
        const rootPath = path.join(tempRoot, name);
        fs.mkdirSync(rootPath, { recursive: true });
        const folder: vscode.WorkspaceFolder = {
            uri: vscode.Uri.file(rootPath),
            name,
            index: 0
        };
        (vscode.workspace as unknown as { getWorkspaceFolder: () => vscode.WorkspaceFolder }).getWorkspaceFolder = () => folder;
        return { rootPath, folder };
    }

    function createController(store: ExecutionResultStore): {
        controller: GherkinTestController;
        dispose: () => void;
    } {
        controllerSeq++;
        const disposables: vscode.Disposable[] = [];
        const mockCtx = { subscriptions: disposables } as unknown as vscode.ExtensionContext;
        const controller = new GherkinTestController(
            mockCtx,
            configService,
            `gherkin-tests-outline-reg-${Date.now()}-${controllerSeq}`,
            store
        );
        return {
            controller,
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

    test('Normal success case: end-to-end parser, adapter, store, analytics, parameter insights, and webview preserve exact block/row identity and counts', async () => {
        const { rootPath, folder } = createScopedWorkspace('normal-e2e');
        const featureUri = vscode.Uri.file(path.join(rootPath, 'checkout.feature'));
        fs.writeFileSync(featureUri.fsPath, [
            '@billing',                                                     // 1
            'Feature: Checkout Pricing',                                    // 2
            '  Rule: Standard Orders',                                      // 3
            '    @pricing',                                                 // 4
            '    Scenario Outline: Calculate total',                        // 5
            '      Given a cart in <region> with <tier> plan',              // 6
            '      Then the final price is <total>',                        // 7
            '      @primary',                                               // 8
            '      Examples: Primary',                                      // 9
            '        | region | tier   | total |',                          // 10
            '        | eu     | gold   | 100   |',                          // 11
            '        | us     | silver | 120   |',                          // 12
            '      @secondary',                                             // 13
            '      Examples: Secondary',                                    // 14
            '        | region | tier   | total |',                          // 15
            '        | apac   | gold   | 110   |',                          // 16
            '        | eu     | bronze | 90    |'                           // 17
        ].join('\n'), 'utf8');

        const store = new ExecutionResultStore();
        const { controller, dispose } = createController(store);
        try {
            const priv = controller as unknown as {
                getOrCreateFile(uri: vscode.Uri): vscode.TestItem;
                parseTestsInFileContents(fileItem: vscode.TestItem): Promise<void>;
                describeExecutableItem(item: vscode.TestItem): BehaveScenarioDescriptor;
                captureSourceFileSnapshot(uri: vscode.Uri): Promise<{
                    uri: string;
                    canonicalUri: string;
                    contentHash: string;
                    byteLength: number;
                    capturedAt: number;
                } | undefined>;
            };

            // Layer 1: Gherkin AST -> GherkinTestController tree & metadata
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);

            const leaves = collectLeafItems(fileItem);
            assert.strictEqual(leaves.length, 4, 'Parser must expand all 4 Examples rows across both blocks');
            const descriptorsByLine = new Map<number, BehaveScenarioDescriptor>();
            for (const leaf of leaves) {
                const desc = priv.describeExecutableItem(leaf);
                assert.strictEqual(desc.isOutlineExample, true);
                assert.strictEqual(desc.ruleName, 'Standard Orders');
                assert.strictEqual(desc.scenarioName, 'Calculate total');
                assert.ok(desc.scenarioId.endsWith('#scenario:5'), `Parent outline scenarioId must point to line 5, got ${desc.scenarioId}`);
                assert.ok(desc.line !== undefined);
                descriptorsByLine.set(desc.line!, desc);
            }
            assert.deepStrictEqual(Array.from(descriptorsByLine.keys()).sort((a, b) => a - b), [11, 12, 16, 17]);
            assert.strictEqual(descriptorsByLine.get(11)!.exampleGroup, 'Primary');
            assert.strictEqual(descriptorsByLine.get(11)!.exampleGroupIndex, 0);
            assert.strictEqual(descriptorsByLine.get(11)!.exampleGroupLine, 9);
            assert.strictEqual(descriptorsByLine.get(11)!.exampleRowIndex, 0);
            assert.strictEqual(descriptorsByLine.get(16)!.exampleGroup, 'Secondary');
            assert.strictEqual(descriptorsByLine.get(16)!.exampleGroupIndex, 1);
            assert.strictEqual(descriptorsByLine.get(16)!.exampleGroupLine, 14);
            assert.strictEqual(descriptorsByLine.get(16)!.exampleRowIndex, 0);

            // Layer 2 & 3: BehaveEventNormalizer -> ExecutionResultStore
            const runId = 'e2e-normal-run';
            const snap = await priv.captureSourceFileSnapshot(featureUri);
            assert.ok(snap, 'Source snapshot must be captured for live file');

            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Checkout Pricing',
                framework: 'Behave',
                mode: 'run',
                workspaceId: folder.uri.toString(),
                workspaceName: folder.name,
                capabilities: BEHAVE_CAPABILITIES,
                selection: { kind: 'full' },
                sourceSnapshots: { [snap!.canonicalUri]: snap! },
                totalSelected: leaves.length,
                timestamp: 1000
            });
            for (const leaf of leaves) {
                store.applyEvent({
                    type: 'scenario_enqueued',
                    runId,
                    scenario: priv.describeExecutableItem(leaf)
                });
            }

            const normalizer = new BehaveEventNormalizer(runId, folder.uri);
            const resolveScenario = (line?: number) => (line !== undefined ? descriptorsByLine.get(line) : undefined);

            const scriptedOutcomes: Array<{ line: number; status: 'passed' | 'failed' | 'skipped'; durSec?: number; err?: string }> = [
                { line: 11, status: 'passed', durSec: 0.02 },
                { line: 12, status: 'failed', durSec: 0.05, err: 'AssertionError: expected 120 got 125' },
                { line: 16, status: 'passed', durSec: 0.03 },
                { line: 17, status: 'skipped' }
            ];

            let t = 1010;
            for (const ev of normalizer.normalize({ event: 'feature', data: { name: 'Checkout Pricing', filename: featureUri.fsPath } }, resolveScenario, t)) {
                store.applyEvent(ev);
            }
            for (const outcome of scriptedOutcomes) {
                t += 10;
                for (const ev of normalizer.normalize({ event: 'scenario', data: { line: outcome.line, name: 'Calculate total' } }, resolveScenario, t)) {
                    store.applyEvent(ev);
                }
                if (outcome.status !== 'skipped') {
                    for (const ev of normalizer.normalize({
                        event: 'step',
                        data: {
                            line: 7,
                            keyword: 'Then',
                            name: 'the final price is checked',
                            status: outcome.status,
                            duration: outcome.durSec,
                            error_message: outcome.err
                        }
                    }, resolveScenario, t + 5)) {
                        store.applyEvent(ev);
                    }
                }
                for (const ev of normalizer.normalize({
                    event: 'scenario_result',
                    data: {
                        line: outcome.line,
                        status: outcome.status,
                        error_message: outcome.err
                    }
                }, resolveScenario, t + 10)) {
                    store.applyEvent(ev);
                }
            }
            store.applyEvent({ type: 'run_finished', runId, timestamp: t + 20 });

            // Layer 4: Store + Analytics + Parameter Insights reconciliation
            const run = store.getRun(runId)!;
            const counts = computeExecutionCounts(run);
            assert.strictEqual(counts.selected, 4);
            assert.strictEqual(counts.discovered, 4);
            assert.strictEqual(counts.passed, 2);
            assert.strictEqual(counts.failedTotal, 1);
            assert.strictEqual(counts.skipped, 1);

            const dedup = buildDeduplicatedScenarioOutlineResults(run, { isWorkspaceTrusted: true });
            assert.strictEqual(Object.keys(dedup.byKey).length, 1, 'All 4 rows belong to 1 distinct Scenario Outline');
            assert.strictEqual(dedup.totalRows, 4);

            const analytics = computeRunAnalytics(run, { outlineOptions: { isWorkspaceTrusted: true } });
            assert.strictEqual(analytics.outlineTotalRows, 4);
            const outlineKey = analytics.outlineKeyByScenarioId[descriptorsByLine.get(11)!.id];
            assert.ok(outlineKey);
            const view = analytics.outlineResultsByKey[outlineKey];
            assert.strictEqual(view.totalRows, 4);
            assert.strictEqual(view.isPartialSelection, false);
            assert.strictEqual(view.blocks.length, 2);
            assert.strictEqual(view.blocks[0].groupName, 'Primary');
            assert.strictEqual(view.blocks[0].groupLine, 9);
            assert.strictEqual(view.blocks[0].passedCount, 1);
            assert.strictEqual(view.blocks[0].failedCount, 1);
            assert.deepStrictEqual(view.blocks[0].rows.map(r => r.line), [11, 12]);
            assert.strictEqual(view.blocks[1].groupName, 'Secondary');
            assert.strictEqual(view.blocks[1].groupLine, 14);
            assert.strictEqual(view.blocks[1].passedCount, 1);
            assert.strictEqual(view.blocks[1].skippedCount, 1);
            assert.deepStrictEqual(view.blocks[1].rows.map(r => r.line), [16, 17]);

            assert.deepStrictEqual(extractOutlineParameterColumns(view), ['region', 'tier', 'total']);
            const regionInsights = computeOutlineParameterInsights(view, { parameterName: 'region' });
            assert.strictEqual(regionInsights.totalRows, 4);
            assert.strictEqual(regionInsights.coveredRowCount, 4);
            assert.strictEqual(regionInsights.missingRowCount, 0);
            const euBucket = regionInsights.buckets.find(b => b.value === 'eu')!;
            assert.strictEqual(euBucket.total, 2);
            assert.strictEqual(euBucket.passed, 1);
            assert.strictEqual(euBucket.skipped, 1);
            assert.deepStrictEqual(
                euBucket.scenarioIds,
                [descriptorsByLine.get(11)!.id, descriptorsByLine.get(17)!.id]
            );

            // Layer 5: Inspector Snapshot + Webview UI rendering
            store.selectScenario(descriptorsByLine.get(12)!.id, 'timeline');
            const snapshot = await buildInspectorSnapshot(store);
            assert.ok(snapshot.selectedRun);
            assert.strictEqual(snapshot.selectedRun!.hasStaleSources, false);
            assert.strictEqual(snapshot.selectedRun!.hasDeletedSources, false);

            const harness = loadOutlineUiHarness(snapshot);
            const selectedSc = snapshot.selectedRun!.scenarios.find(s => s.line === 12)!;
            const siblings = harness.getOutlineSiblings(snapshot.selectedRun!, selectedSc);
            assert.strictEqual(siblings.length, 4);

            const cardHtml = harness.renderOutlineResultsCard(snapshot.selectedRun!, selectedSc);
            assert.ok(cardHtml.includes('4 rows · 2 Examples blocks'));
            assert.ok(cardHtml.includes('Primary'));
            assert.ok(cardHtml.includes('Secondary'));
            for (const line of [11, 12, 16, 17]) {
                const expectedId = descriptorsByLine.get(line)!.id;
                assert.ok(cardHtml.includes(`data-scenario-id="${expectedId}"`), `Rendered table must preserve exact scenarioId for line ${line}`);
                assert.ok(cardHtml.includes(`data-line="${line}"`), `Rendered navigation button must preserve exact line ${line}`);
            }
        } finally {
            dispose();
        }
    });

    test('Duplicate rows and same-named outlines: preserves distinct row identity without collapsing across blocks or leaking siblings', async () => {
        const { rootPath, folder } = createScopedWorkspace('duplicates-and-same-name');
        const featureUri = vscode.Uri.file(path.join(rootPath, 'duplicates.feature'));
        fs.writeFileSync(featureUri.fsPath, [
            'Feature: Duplicate Matrix & Same-Named Outlines',              // 1
            '  Rule: First Context',                                        // 2
            '    Scenario Outline: Validate limit',                         // 3
            '      Given quota <plan> with <limit>',                        // 4
            '      Examples: Batch A',                                      // 5
            '        | plan | limit |',                                     // 6
            '        | pro  | 100   |',                                     // 7 (duplicate 1)
            '        | pro  | 100   |',                                     // 8 (duplicate 2 in same block)
            '      Examples: Batch B',                                      // 9
            '        | plan | limit |',                                     // 10
            '        | pro  | 100   |',                                     // 11 (duplicate 3 in second block)
            '  Rule: Second Context',                                       // 12
            '    Scenario Outline: Validate limit',                         // 13 (same outline name under different Rule!)
            '      Given quota <plan> with <limit>',                        // 14
            '      Examples: Isolated',                                     // 15
            '        | plan | limit |',                                     // 16
            '        | pro  | 100   |'                                      // 17 (same cell values in second outline)
        ].join('\n'), 'utf8');

        const store = new ExecutionResultStore();
        const { controller, dispose } = createController(store);
        try {
            const priv = controller as unknown as {
                getOrCreateFile(uri: vscode.Uri): vscode.TestItem;
                parseTestsInFileContents(fileItem: vscode.TestItem): Promise<void>;
                describeExecutableItem(item: vscode.TestItem): BehaveScenarioDescriptor;
            };

            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);

            const leaves = collectLeafItems(fileItem);
            assert.strictEqual(leaves.length, 4, 'All 4 identical-value rows must remain distinct TestItems');
            const descByLine = new Map<number, BehaveScenarioDescriptor>();
            for (const leaf of leaves) {
                const desc = priv.describeExecutableItem(leaf);
                descByLine.set(desc.line!, desc);
            }
            assert.deepStrictEqual(Array.from(descByLine.keys()).sort((a, b) => a - b), [7, 8, 11, 17]);
            assert.notStrictEqual(descByLine.get(7)!.id, descByLine.get(8)!.id);
            assert.notStrictEqual(descByLine.get(7)!.scenarioId, descByLine.get(17)!.scenarioId);

            // Feed via BehaveEventNormalizer WITHOUT scenario_enqueued to verify outlineScenarioId propagation on scenario_started
            const runId = 'dup-dynamic-run';
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Duplicate & Same-Named Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: folder.uri.toString(),
                capabilities: BEHAVE_CAPABILITIES,
                selection: { kind: 'full' },
                totalSelected: 4,
                timestamp: 2000
            });

            const normalizer = new BehaveEventNormalizer(runId, folder.uri);
            const resolveScenario = (line?: number) => (line !== undefined ? descByLine.get(line) : undefined);

            const outcomes: Array<{ line: number; status: 'passed' | 'failed' | 'skipped' }> = [
                { line: 7, status: 'passed' },
                { line: 8, status: 'failed' },
                { line: 11, status: 'skipped' },
                { line: 17, status: 'passed' }
            ];
            let ts = 2010;
            for (const item of outcomes) {
                ts += 10;
                const startEvents = normalizer.normalize(
                    { event: 'scenario', data: { line: item.line, name: 'Validate limit' } },
                    resolveScenario,
                    ts
                );
                assert.strictEqual(startEvents.length, 1);
                assert.strictEqual(startEvents[0].type, 'scenario_started');
                if (startEvents[0].type === 'scenario_started') {
                    assert.strictEqual(
                        startEvents[0].outlineScenarioId,
                        descByLine.get(item.line)!.scenarioId,
                        `BehaveEventNormalizer must propagate parent outlineScenarioId for line ${item.line}`
                    );
                }
                for (const ev of startEvents) {
                    store.applyEvent(ev);
                }
                for (const ev of normalizer.normalize(
                    { event: 'scenario_result', data: { line: item.line, status: item.status } },
                    resolveScenario,
                    ts + 5
                )) {
                    store.applyEvent(ev);
                }
            }
            store.applyEvent({ type: 'run_finished', runId, timestamp: ts + 20 });

            const run = store.getRun(runId)!;
            assert.strictEqual(run.scenarios.length, 4, 'Zero duplicate rows may be collapsed in store');
            assert.strictEqual(run.scenarios.find(s => s.line === 7)!.scenarioId, descByLine.get(7)!.scenarioId);
            assert.strictEqual(run.scenarios.find(s => s.line === 17)!.scenarioId, descByLine.get(17)!.scenarioId);

            const dedup = buildDeduplicatedScenarioOutlineResults(run, { isWorkspaceTrusted: true });
            assert.strictEqual(Object.keys(dedup.byKey).length, 2, 'Two distinct same-named Scenario Outlines must stay strictly separated');
            assert.strictEqual(dedup.totalRows, 4);

            const keyFirst = dedup.keyByScenarioId[descByLine.get(7)!.id];
            const keySecond = dedup.keyByScenarioId[descByLine.get(17)!.id];
            assert.notStrictEqual(keyFirst, keySecond);

            const firstView = dedup.byKey[keyFirst];
            assert.strictEqual(firstView.totalRows, 3);
            assert.strictEqual(firstView.blocks.length, 2);
            assert.strictEqual(firstView.blocks[0].groupName, 'Batch A');
            assert.strictEqual(firstView.blocks[0].rows.length, 2);
            assert.strictEqual(firstView.blocks[0].passedCount, 1);
            assert.strictEqual(firstView.blocks[0].failedCount, 1);
            assert.deepStrictEqual(firstView.blocks[0].rows.map(r => r.line), [7, 8]);
            assert.strictEqual(firstView.blocks[1].groupName, 'Batch B');
            assert.strictEqual(firstView.blocks[1].rows.length, 1);
            assert.strictEqual(firstView.blocks[1].skippedCount, 1);
            assert.strictEqual(firstView.blocks[1].rows[0].line, 11);

            const secondView = dedup.byKey[keySecond];
            assert.strictEqual(secondView.totalRows, 1);
            assert.strictEqual(secondView.blocks.length, 1);
            assert.strictEqual(secondView.blocks[0].groupName, 'Isolated');
            assert.strictEqual(secondView.blocks[0].rows[0].line, 17);

            // Parameter insights on first outline must count all 3 duplicate rows without dropping any
            const insights = computeOutlineParameterInsights(firstView, { parameterName: 'plan' });
            assert.strictEqual(insights.totalRows, 3);
            assert.strictEqual(insights.buckets.length, 1);
            assert.strictEqual(insights.buckets[0].value, 'pro');
            assert.strictEqual(insights.buckets[0].total, 3);
            assert.strictEqual(insights.buckets[0].hasDuplicateValues, true);
            assert.strictEqual(insights.buckets[0].passed, 1);
            assert.strictEqual(insights.buckets[0].failedTotal, 1);
            assert.strictEqual(insights.buckets[0].skipped, 1);
            assert.deepStrictEqual(
                insights.buckets[0].scenarioIds,
                [descByLine.get(7)!.id, descByLine.get(8)!.id, descByLine.get(11)!.id]
            );

            // Webview sibling strip & outline card must NOT leak row 17 into outline 1 (or rows 7/8/11 into outline 2)
            store.selectScenario(descByLine.get(7)!.id, 'timeline');
            const snapshot = await buildInspectorSnapshot(store);
            const harness = loadOutlineUiHarness(snapshot);
            const scFirst = snapshot.selectedRun!.scenarios.find(s => s.line === 7)!;
            const scSecond = snapshot.selectedRun!.scenarios.find(s => s.line === 17)!;

            const siblingsFirst = harness.getOutlineSiblings(snapshot.selectedRun!, scFirst);
            const siblingsSecond = harness.getOutlineSiblings(snapshot.selectedRun!, scSecond);
            assert.strictEqual(siblingsFirst.length, 3, 'First outline sibling strip must contain only its 3 rows');
            assert.strictEqual(siblingsSecond.length, 1, 'Second outline sibling strip must contain only its 1 row');
            assert.ok(!siblingsFirst.some(s => s.id === scSecond.id));

            const stripFirstHtml = harness.renderSiblingStrip(snapshot.selectedRun!, scFirst, 'timeline');
            assert.ok(stripFirstHtml.includes('Outline Examples (3 · 1 failed):'));
            const cardFirstHtml = harness.renderOutlineResultsCard(snapshot.selectedRun!, scFirst);
            assert.ok(cardFirstHtml.includes('3 rows · 2 Examples blocks'));
            assert.ok(cardFirstHtml.includes('class="outline-toolbar"'), 'Mixed-status outline must surface filter toolbar even for <= 10 rows');
            assert.ok(cardFirstHtml.includes('<colgroup>'), 'Outline tables must emit cross-block colgroup alignment');
            assert.ok(cardFirstHtml.includes('outline-row is-failed'), 'Failed outline rows must be visually accented');
            assert.ok(cardFirstHtml.includes('data-action="open-failure-scenario"'), 'Failed outline rows must include quick Inspect Failure action');
            assert.ok(
                cardFirstHtml.includes('All (3)') &&
                cardFirstHtml.includes('Passed (1)') &&
                cardFirstHtml.includes('Failed (1)') &&
                cardFirstHtml.includes('Skipped (1)') &&
                !cardFirstHtml.includes('value="not_executed"') &&
                !cardFirstHtml.includes('value="cancelled"'),
                'Outline status dropdown must list only statuses present with counts'
            );
            assert.ok(!cardFirstHtml.includes(`data-scenario-id="${scSecond.id}"`));
        } finally {
            dispose();
        }
    });

    test('Escaped values: Gherkin escaped pipes, backslashes, newlines, quotes, Unicode, HTML payloads, and blank cells survive cleanly and render safely', async () => {
        const { rootPath, folder } = createScopedWorkspace('escaped-values');
        const featureUri = vscode.Uri.file(path.join(rootPath, 'escaped.feature'));
        fs.writeFileSync(featureUri.fsPath, [
            'Feature: Escaped Table Values',                                        // 1
            '  Scenario Outline: Handle special characters',                        // 2
            '    Given raw <payload> with <label>',                                 // 3
            '    Examples: Special <Cases> & "Quotes"',                             // 4
            '      | payload                      | label                  |',      // 5
            '      | a\\|b\\\\c                   | line1\\nline2          |',      // 6
            '      | <script>alert("xss")</script>| café ☕ "quoted"        |',      // 7
            '      |                              | empty-first-cell       |'       // 8
        ].join('\n'), 'utf8');

        const store = new ExecutionResultStore();
        const { controller, dispose } = createController(store);
        try {
            const priv = controller as unknown as {
                getOrCreateFile(uri: vscode.Uri): vscode.TestItem;
                parseTestsInFileContents(fileItem: vscode.TestItem): Promise<void>;
                describeExecutableItem(item: vscode.TestItem): BehaveScenarioDescriptor;
            };

            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);
            const leaves = collectLeafItems(fileItem);
            assert.strictEqual(leaves.length, 3);

            const descByLine = new Map<number, BehaveScenarioDescriptor>();
            for (const leaf of leaves) {
                const desc = priv.describeExecutableItem(leaf);
                descByLine.set(desc.line!, desc);
            }

            // Verify exact @cucumber/gherkin unescaping in AST metadata
            assert.deepStrictEqual(descByLine.get(6)!.exampleColumns, ['payload', 'label']);
            assert.deepStrictEqual(descByLine.get(6)!.exampleValues, ['a|b\\c', 'line1\nline2']);
            assert.deepStrictEqual(descByLine.get(7)!.exampleValues, ['<script>alert("xss")</script>', 'café ☕ "quoted"']);
            assert.deepStrictEqual(descByLine.get(8)!.exampleValues, ['', 'empty-first-cell']);

            const runId = 'escaped-run';
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Escaped Values Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: folder.uri.toString(),
                capabilities: BEHAVE_CAPABILITIES,
                selection: { kind: 'full' },
                totalSelected: 3,
                timestamp: 3000
            });

            const normalizer = new BehaveEventNormalizer(runId, folder.uri);
            const resolveScenario = (line?: number) => (line !== undefined ? descByLine.get(line) : undefined);
            for (const line of [6, 7, 8]) {
                for (const ev of normalizer.normalize({ event: 'scenario', data: { line, name: 'Handle special characters' } }, resolveScenario, 3000 + line)) {
                    store.applyEvent(ev);
                }
                for (const ev of normalizer.normalize({ event: 'scenario_result', data: { line, status: line === 7 ? 'failed' : 'passed' } }, resolveScenario, 3010 + line)) {
                    store.applyEvent(ev);
                }
            }
            store.applyEvent({ type: 'run_finished', runId, timestamp: 3050 });

            const run = store.getRun(runId)!;
            const row6 = run.scenarios.find(s => s.line === 6)!;
            const view = buildScenarioOutlineResults(run, row6, { isWorkspaceTrusted: true })!;
            assert.strictEqual(view.blocks.length, 1);
            assert.strictEqual(view.blocks[0].groupName, 'Special <Cases> & "Quotes"');
            assert.deepStrictEqual(view.blocks[0].rows[0].values, ['a|b\\c', 'line1\nline2']);
            assert.deepStrictEqual(view.blocks[0].rows[1].values, ['<script>alert("xss")</script>', 'café ☕ "quoted"']);
            assert.deepStrictEqual(view.blocks[0].rows[2].values, ['', 'empty-first-cell']);

            // Parameter insights must count blank cell as empty/missing rather than fabricating a fake value
            const payloadInsights = computeOutlineParameterInsights(view, { parameterName: 'payload' });
            assert.strictEqual(payloadInsights.totalRows, 3);
            assert.strictEqual(payloadInsights.coveredRowCount, 2);
            assert.strictEqual(payloadInsights.missingRowCount, 1);
            assert.strictEqual(payloadInsights.emptyValueRowCount, 1);
            assert.ok(payloadInsights.buckets.some(b => b.value === 'a|b\\c'));
            assert.ok(payloadInsights.buckets.some(b => b.value === '<script>alert("xss")</script>'));

            // Webview rendering must escape HTML/script payloads and attributes strictly
            store.selectScenario(row6.id, 'timeline');
            const snapshot = await buildInspectorSnapshot(store);
            const harness = loadOutlineUiHarness(snapshot);
            const selectedSc = snapshot.selectedRun!.scenarios.find(s => s.line === 6)!;
            const html = harness.renderOutlineResultsCard(snapshot.selectedRun!, selectedSc);

            assert.ok(!html.includes('<script>alert('), 'Rendered HTML must never contain unescaped <script> tags');
            assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'), 'Script cell must render inertly escaped');
            assert.ok(html.includes('Special &lt;Cases&gt; &amp; &quot;Quotes&quot;'), 'Block title with HTML chars must be escaped');
            assert.ok(html.includes('a|b\\c'), 'Unescaped pipe and backslash values must appear accurately in table cells');
            assert.ok(html.includes('café ☕ &quot;quoted&quot;'), 'Unicode and escaped quotes must render intact');
        } finally {
            dispose();
        }
    });

    test('Partial selection: single-row include and request.exclude keep exact row scope, counts, and isPartialSelection across native Testing, store, and UI', async () => {
        const { rootPath } = createScopedWorkspace('partial-selection');
        const featureUri = vscode.Uri.file(path.join(rootPath, 'partial.feature'));
        fs.writeFileSync(featureUri.fsPath, [
            'Feature: Partial Selection Matrix',                            // 1
            '  Scenario Outline: Ship package',                             // 2
            '    Given destination <country>',                              // 3
            '    Examples: Europe',                                         // 4
            '      | country |',                                            // 5
            '      | ES      |',                                            // 6
            '      | FR      |',                                            // 7
            '      | DE      |'                                             // 8
        ].join('\n'), 'utf8');

        const store = new ExecutionResultStore();
        const { controller, dispose } = createController(store);
        const cp = require('child_process');
        const originalSpawn = cp.spawn;
        const EventEmitter = require('events');

        const nativeByLine = new Map<number, string>();
        const spawnedTargets: string[] = [];

        try {
            const priv = controller as any;
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);

            const origCreate = priv.controller.createTestRun;
            priv.controller.createTestRun = (req: vscode.TestRunRequest) => {
                const run = origCreate.call(priv.controller, req);
                const record = (it: vscode.TestItem, st: string) => {
                    const ln = extractLineFromId(it.id);
                    if (ln !== undefined) {
                        nativeByLine.set(ln, st);
                    }
                };
                run.passed = (it: vscode.TestItem) => record(it, 'passed');
                run.failed = (it: vscode.TestItem) => record(it, 'failed');
                run.errored = (it: vscode.TestItem) => record(it, 'errored');
                run.skipped = (it: vscode.TestItem) => record(it, 'skipped');
                return run;
            };

            cp.spawn = (cmd: string, args?: string[], opts?: unknown) => {
                if (!Array.isArray(args) || !args.includes('vscode_behave_formatter:VSCodeFormatter')) {
                    return originalSpawn(cmd, args, opts);
                }
                const targetArg = args[args.length - 1] || '';
                spawnedTargets.push(targetArg);
                const lineMatch = targetArg.match(/:(\d+)$/);
                const targetLine = lineMatch ? parseInt(lineMatch[1], 10) : 6;
                const child: any = new EventEmitter();
                child.stdout = new EventEmitter();
                child.stderr = new EventEmitter();
                child.kill = () => undefined;
                setTimeout(() => {
                    child.stdout.emit('data', Buffer.from(`##VSCODE_BEHAVE_EVENT:{"event":"scenario","data":{"line":${targetLine},"name":"Ship package"}}\n`));
                    child.stdout.emit('data', Buffer.from(`##VSCODE_BEHAVE_EVENT:{"event":"step","data":{"line":3,"keyword":"Given","name":"destination checked","status":"passed","duration":0.01}}\n`));
                    child.stdout.emit('data', Buffer.from(`##VSCODE_BEHAVE_EVENT:{"event":"scenario_result","data":{"line":${targetLine},"status":"passed"}}\n`));
                    child.emit('close', 0);
                }, 10);
                return child;
            };

            const row6 = priv.findItemByLineRecursive(fileItem, 6) as vscode.TestItem;
            const row7 = priv.findItemByLineRecursive(fileItem, 7) as vscode.TestItem;
            const outlineItem = priv.findItemByLineRecursive(fileItem, 2) as vscode.TestItem;
            assert.ok(row6 && row7 && outlineItem);

            // Case A: Single-row include (line 7 only)
            const ctsSingle = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([row7]), ctsSingle.token, 'run');
            ctsSingle.dispose();

            const singleRun = store.getLatestRun()!;
            assert.strictEqual(singleRun.selection?.kind, 'partial');
            assert.strictEqual(singleRun.scenarios.length, 1);
            assert.strictEqual(singleRun.scenarios[0].line, 7);
            assert.strictEqual(nativeByLine.get(7), 'passed');
            assert.strictEqual(nativeByLine.has(6), false);
            assert.strictEqual(nativeByLine.has(8), false);

            const singleView = buildScenarioOutlineResults(singleRun, singleRun.scenarios[0], { isWorkspaceTrusted: true })!;
            assert.strictEqual(singleView.isPartialSelection, true);
            assert.strictEqual(singleView.totalRows, 1);
            assert.deepStrictEqual(singleView.blocks[0].rows.map(r => r.line), [7]);

            store.selectScenario(singleRun.scenarios[0].id, 'timeline');
            const singleSnap = await buildInspectorSnapshot(store);
            const singleHarness = loadOutlineUiHarness(singleSnap);
            const singleHtml = singleHarness.renderOutlineResultsCard(singleSnap.selectedRun!, singleSnap.selectedRun!.scenarios[0]);
            assert.ok(singleHtml.includes('Partial selection'), 'Webview must surface Partial selection badge');
            assert.ok(singleHtml.includes('1 row · 1 Examples block'));

            // Case B: Outline run with request.exclude removing row 7 -> only rows 6 and 8 execute
            nativeByLine.clear();
            spawnedTargets.length = 0;
            const ctsExclude = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([outlineItem], [row7]), ctsExclude.token, 'run');
            ctsExclude.dispose();

            const excludeRun = store.getLatestRun()!;
            assert.strictEqual(excludeRun.selection?.kind, 'partial');
            assert.deepStrictEqual(excludeRun.scenarios.map(s => s.line).sort((a, b) => (a ?? 0) - (b ?? 0)), [6, 8]);
            assert.strictEqual(nativeByLine.get(6), 'passed');
            assert.strictEqual(nativeByLine.get(8), 'passed');
            assert.strictEqual(nativeByLine.has(7), false, 'Excluded row 7 must not execute or finalize');

            const excludeView = buildScenarioOutlineResults(excludeRun, excludeRun.scenarios[0], { isWorkspaceTrusted: true })!;
            assert.strictEqual(excludeView.isPartialSelection, true);
            assert.strictEqual(excludeView.totalRows, 2);
            assert.deepStrictEqual(excludeView.blocks[0].rows.map(r => r.line), [6, 8]);
            assert.strictEqual(spawnedTargets.length, 2);
            assert.ok(spawnedTargets.every(t => t.endsWith(':6') || t.endsWith(':8')));
        } finally {
            cp.spawn = originalSpawn;
            dispose();
        }
    });

    test('Edited and deleted source: preserves immutable historical snapshots, marks stale/deleted freshness, clamps navigation, and blocks broadened reruns', async () => {
        const { rootPath, folder } = createScopedWorkspace('edited-deleted-source');
        const featureUri = vscode.Uri.file(path.join(rootPath, 'history.feature'));
        const originalContent = [
            'Feature: Historical Outline',                                  // 1
            '  Scenario Outline: Keep immutable snapshot',                  // 2
            '    Given item <sku> priced <price>',                          // 3
            '    Examples: Original',                                       // 4
            '      | sku   | price |',                                      // 5
            '      | SKU-1 | 10    |',                                      // 6
            '      | SKU-2 | 20    |',                                      // 7
            '      | SKU-3 | 30    |'                                       // 8
        ].join('\n');
        fs.writeFileSync(featureUri.fsPath, originalContent, 'utf8');

        const store = new ExecutionResultStore();
        const { controller, dispose } = createController(store);
        const symbolCache = new SymbolCache();
        const inspectorController = new ExecutionInspectorController(
            store,
            symbolCache,
            {
                rerunTarget: async () => ({ executed: false }),
                rerunTargets: async () => ({ executed: false, resolvedCount: 0, skippedCount: 0 }),
                rerunRun: async () => ({ executed: false }),
                debugTarget: async () => ({ executed: false })
            }
        );

        const origShowInfo = vscode.window.showInformationMessage;
        const origShowWarn = vscode.window.showWarningMessage;
        const origShowTextDoc = vscode.window.showTextDocument;
        const origOpenTextDoc = vscode.workspace.openTextDocument;
        const infoMessages: string[] = [];
        const warnMessages: string[] = [];

        try {
            (vscode.window as any).showInformationMessage = async (msg: string) => {
                infoMessages.push(msg);
                return undefined;
            };
            (vscode.window as any).showWarningMessage = async (msg: string) => {
                warnMessages.push(msg);
                return undefined;
            };
            (vscode.workspace as any).openTextDocument = async (target: vscode.Uri | string) => {
                const targetUri = typeof target === 'string' ? vscode.Uri.file(target) : target;
                const raw = fs.readFileSync(targetUri.fsPath, 'utf8');
                const lines = raw.split(/\r?\n/);
                return {
                    uri: targetUri,
                    lineCount: lines.length,
                    getText: () => raw
                } as unknown as vscode.TextDocument;
            };

            const priv = controller as any;
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);
            const leaves = collectLeafItems(fileItem);
            const snap = await priv.captureSourceFileSnapshot(featureUri);
            assert.ok(snap);

            const runId = 'historical-run-1';
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Historical Outline',
                framework: 'Behave',
                mode: 'run',
                workspaceId: folder.uri.toString(),
                capabilities: BEHAVE_CAPABILITIES,
                selection: { kind: 'full' },
                sourceSnapshots: { [snap.canonicalUri]: snap },
                totalSelected: leaves.length,
                timestamp: 4000
            });
            for (const leaf of leaves) {
                const desc = priv.describeExecutableItem(leaf) as BehaveScenarioDescriptor;
                store.applyEvent({ type: 'scenario_enqueued', runId, scenario: desc });
                store.applyEvent({
                    type: 'scenario_started',
                    runId,
                    scenarioId: desc.id,
                    outlineScenarioId: desc.scenarioId,
                    timestamp: 4010
                });
                store.applyEvent({
                    type: 'scenario_finished',
                    runId,
                    scenarioId: desc.id,
                    status: desc.line === 8 ? 'failed' : 'passed',
                    durationMs: 15,
                    endTime: 4025
                });
            }
            store.applyEvent({ type: 'run_finished', runId, timestamp: 4050 });
            const row8Id = store.getRun(runId)!.scenarios.find(s => s.line === 8)!.id;
            store.selectScenario(row8Id, 'timeline');

            // 1. Fresh disk state before edits
            const freshSnap = await buildInspectorSnapshot(store);
            assert.strictEqual(freshSnap.selectedRun!.hasStaleSources, false);
            assert.strictEqual(freshSnap.selectedRun!.hasDeletedSources, false);

            // 2. Edit source on disk: shift lines and modify cell values
            const editedContent = [
                '# Added comment 1',
                '# Added comment 2',
                'Feature: Historical Outline (Edited)',
                '  Scenario Outline: Keep immutable snapshot',
                '    Given item <sku> priced <price>',
                '    Examples: Renamed After Run',
                '      | sku   | price |',
                '      | MUT-1 | 999   |'
            ].join('\n');
            fs.writeFileSync(featureUri.fsPath, editedContent, 'utf8');

            const staleSnap = await buildInspectorSnapshot(store);
            assert.strictEqual(staleSnap.selectedRun!.hasStaleSources, true, 'Edited file must flag hasStaleSources');
            assert.strictEqual(staleSnap.selectedRun!.hasDeletedSources, false);

            const staleOutlineKey = staleSnap.selectedRun!.outlineKeyByScenarioId![row8Id];
            const staleView = staleSnap.selectedRun!.outlineResultsByKey![staleOutlineKey];
            assert.strictEqual(staleView.blocks[0].groupName, 'Original', 'Historical block name must stay immutable after disk edits');
            assert.deepStrictEqual(
                staleView.blocks[0].rows.map(r => r.values),
                [['SKU-1', '10'], ['SKU-2', '20'], ['SKU-3', '30']],
                'Historical row cell values must never be rewritten from edited disk file'
            );
            assert.strictEqual(staleView.blocks[0].rows[2].sourceFreshness?.state, 'modified');
            assert.strictEqual(staleView.blocks[0].rows[2].isStaleNavigation, true);
            assert.strictEqual(staleView.blocks[0].rows[2].canNavigate, true);

            const staleHarness = loadOutlineUiHarness(staleSnap);
            const staleHtml = staleHarness.renderOutlineResultsCard(
                staleSnap.selectedRun!,
                staleSnap.selectedRun!.scenarios.find(s => s.id === row8Id)!
            );
            assert.ok(staleHtml.includes('recorded line 8 may be stale'), 'Webview tooltip must warn about stale navigation');

            // Navigation on edited file at valid line 6 opens file and emits stale-line info notice
            let lastSelectionLine = -1;
            const fakeEditor: any = {
                selection: new vscode.Selection(0, 0, 0, 0),
                revealRange: () => undefined
            };
            (vscode.window as any).showTextDocument = async () => fakeEditor;

            await (inspectorController as any).openSourceUri(featureUri.toString(), 6);
            lastSelectionLine = fakeEditor.selection.active.line + 1;
            assert.strictEqual(lastSelectionLine, 6);
            assert.ok(
                infoMessages.some(m => m.includes('was edited after Run #1') && m.includes('line 6')),
                'Navigating to a stale historical line must inform the user that lines may have shifted'
            );

            // 3. Truncate file to 3 lines so recorded line 8 is out of bounds -> navigation clamps safely to line 3
            fs.writeFileSync(featureUri.fsPath, 'Feature: Truncated\n  Scenario: Short\n    Given ok', 'utf8');
            warnMessages.length = 0;
            await (inspectorController as any).openSourceUri(featureUri.toString(), 8);
            assert.strictEqual(fakeEditor.selection.active.line + 1, 3, 'Navigation must clamp recorded line 8 to document end without throwing');
            assert.ok(
                warnMessages.some(m => m.includes('Recorded line 8 is beyond the current end')),
                'Clamped out-of-bounds navigation must emit a clear warning'
            );

            // Rerun targeting shifted/missing line 8 must refuse to broaden scope
            const rerunRes = await controller.rerunTarget(featureUri, 8);
            assert.strictEqual(rerunRes.executed, false);
            assert.ok(rerunRes.reason && rerunRes.reason.includes('Refusing to broaden execution scope'));

            // 4. Delete source file on disk -> historical results stay intact, navigation & rerun disabled cleanly
            fs.unlinkSync(featureUri.fsPath);
            const deletedSnap = await buildInspectorSnapshot(store);
            assert.strictEqual(deletedSnap.selectedRun!.hasDeletedSources, true);
            const deletedView = deletedSnap.selectedRun!.outlineResultsByKey![deletedSnap.selectedRun!.outlineKeyByScenarioId![row8Id]];
            assert.strictEqual(deletedView.totalRows, 3, 'Historical rows remain preserved after file deletion');
            assert.strictEqual(deletedView.blocks[0].rows[2].sourceFreshness?.state, 'deleted');
            assert.strictEqual(deletedView.blocks[0].rows[2].canNavigate, false);
            assert.strictEqual(deletedView.blocks[0].rows[2].canRerun, false);
            assert.strictEqual(deletedView.blocks[0].rows[2].canDebug, false);

            warnMessages.length = 0;
            let showTextDocCalledOnDeleted = false;
            (vscode.window as any).showTextDocument = async () => {
                showTextDocCalledOnDeleted = true;
                return fakeEditor;
            };
            await (inspectorController as any).openSourceUri(featureUri.toString(), 8);
            assert.strictEqual(showTextDocCalledOnDeleted, false, 'Deleted file navigation must not call showTextDocument');
            assert.ok(
                warnMessages.some(m => m.includes('no longer exists') && m.includes('Historical execution results remain preserved')),
                'Deleted file navigation must warn without mutating historical state'
            );
        } finally {
            (vscode.window as any).showInformationMessage = origShowInfo;
            (vscode.window as any).showWarningMessage = origShowWarn;
            (vscode.window as any).showTextDocument = origShowTextDoc;
            (vscode.workspace as any).openTextDocument = origOpenTextDoc;
            inspectorController.dispose();
            dispose();
        }
    });

    test('Failure paths: empty Examples table, unmatched normalizer events, and missing row metadata degrade cleanly without corrupting later runs', async () => {
        const { rootPath, folder } = createScopedWorkspace('failure-paths');
        const featureUri = vscode.Uri.file(path.join(rootPath, 'empty_and_malformed.feature'));
        fs.writeFileSync(featureUri.fsPath, [
            'Feature: Edge & Failure Paths',                                // 1
            '  Scenario Outline: Header Only Outline',                      // 2
            '    Given value <x>',                                          // 3
            '    Examples: Empty Block',                                    // 4
            '      | x |'                                                   // 5
        ].join('\n'), 'utf8');

        const store = new ExecutionResultStore();
        const { controller, dispose } = createController(store);
        try {
            const priv = controller as any;
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);

            // Empty Examples outline produces zero executable leaves and must refuse to start a stranded run
            assert.strictEqual(collectLeafItems(fileItem).length, 0);
            const outlineItem = priv.findItemByLineRecursive(fileItem, 2) as vscode.TestItem;
            const cts = new vscode.CancellationTokenSource();
            const ran = await priv.runHandler(new vscode.TestRunRequest([outlineItem]), cts.token, 'run');
            cts.dispose();
            assert.strictEqual(ran, false);
            assert.strictEqual(store.getAllRuns().length, 0, 'Refused empty outline run must not leave an empty or active run in store');

            // Unmatched & metadata-missing outline events degrade gracefully without throwing
            const runId = 'degraded-outline-run';
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Degraded Metadata Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: folder.uri.toString(),
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 5000
            });
            const normalizer = new BehaveEventNormalizer(runId, folder.uri);
            assert.deepStrictEqual(normalizer.normalize(null as any, () => undefined, 5005), []);
            assert.deepStrictEqual(normalizer.normalize({ event: 'step', data: { name: 'orphan step' } }, () => undefined, 5006), []);

            // Emit an outline row missing exampleColumns/exampleValues/exampleGroup
            store.applyEvent({
                type: 'scenario_started',
                runId,
                scenarioId: 'file:///ws/degraded.feature#scenario:20',
                outlineScenarioId: 'file:///ws/degraded.feature#scenario:10',
                featureId: 'file:///ws/degraded.feature#feature',
                featureName: 'Degraded',
                scenarioName: 'Missing Metadata Outline',
                isOutlineExample: true,
                line: 20,
                timestamp: 5010
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId,
                scenarioId: 'file:///ws/degraded.feature#scenario:20',
                status: 'failed',
                durationMs: 12,
                endTime: 5022
            });
            store.applyEvent({ type: 'run_finished', runId, timestamp: 5030 });

            const degradedRun = store.getRun(runId)!;
            const degradedView = buildScenarioOutlineResults(degradedRun, degradedRun.scenarios[0], { isWorkspaceTrusted: true })!;
            assert.strictEqual(degradedView.blocks.length, 1);
            assert.strictEqual(degradedView.blocks[0].groupName, 'Unknown Examples');
            assert.deepStrictEqual(degradedView.blocks[0].columns, ['Example']);
            assert.deepStrictEqual(degradedView.blocks[0].rows[0].values, ['Unknown']);
            assert.strictEqual(degradedView.blocks[0].rows[0].hasMissingMetadata, true);
            assert.strictEqual(degradedView.blocks[0].rows[0].canNavigate, false, 'Missing featureUri must disable navigation safely');

            const degradedInsights = computeOutlineParameterInsights(degradedView);
            assert.deepStrictEqual(degradedInsights.availableParameters, [], 'Synthetic fallback Example column must not appear as a real parameter');
            assert.strictEqual(degradedInsights.missingRowCount, 1);

            // Subsequent valid run in the same store remains completely clean
            const healthyRunId = 'healthy-followup-run';
            store.applyEvent({
                type: 'run_started',
                runId: healthyRunId,
                name: 'Healthy Followup',
                framework: 'Behave',
                mode: 'run',
                workspaceId: folder.uri.toString(),
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 6000
            });
            store.applyEvent({
                type: 'scenario_started',
                runId: healthyRunId,
                scenarioId: 'file:///ws/healthy.feature#scenario:8',
                outlineScenarioId: 'file:///ws/healthy.feature#scenario:3',
                featureId: 'file:///ws/healthy.feature#feature',
                featureName: 'Healthy',
                featureUri: 'file:///ws/healthy.feature',
                scenarioName: 'Valid Outline',
                exampleGroup: 'Valid',
                exampleGroupIndex: 0,
                exampleGroupLine: 5,
                exampleRowIndex: 0,
                exampleColumns: ['env'],
                exampleValues: ['staging'],
                isOutlineExample: true,
                line: 8,
                timestamp: 6010
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: healthyRunId,
                scenarioId: 'file:///ws/healthy.feature#scenario:8',
                status: 'passed',
                durationMs: 10,
                endTime: 6020
            });
            store.applyEvent({ type: 'run_finished', runId: healthyRunId, timestamp: 6030 });

            const healthyRun = store.getRun(healthyRunId)!;
            assert.strictEqual(healthyRun.status, 'passed');
            const healthyView = buildScenarioOutlineResults(healthyRun, healthyRun.scenarios[0], { isWorkspaceTrusted: true })!;
            assert.strictEqual(healthyView.totalRows, 1);
            assert.deepStrictEqual(healthyView.blocks[0].columns, ['env']);
            assert.deepStrictEqual(healthyView.blocks[0].rows[0].values, ['staging']);
        } finally {
            dispose();
        }
    });
});
