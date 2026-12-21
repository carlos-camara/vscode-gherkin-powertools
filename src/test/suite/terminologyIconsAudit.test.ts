import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import * as vscode from 'vscode';
import {
    CANONICAL_EXECUTION_STATUS_VOCABULARY,
    CANONICAL_RUN_STATUS_VOCABULARY,
    ExecutionRun,
    ExecutionRunStatus,
    ExecutionStatus,
    formatActionableErrorMessage,
    formatBoundedDisplayLabel,
    formatExecutionSummaryMarkdown,
    formatScenarioDisplayTitle,
    getExecutionStatusSpec,
    getRunStatusDescription,
    getRunStatusLabel,
    getRunStatusSpec,
    getRunStatusSymbol,
    getStatusDescription,
    getStatusLabel,
    getStatusSymbol,
    isKnownExecutionStatus,
    isKnownRunStatus
} from '../../executionInspector/models';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    CurrentExecutionTreeProvider,
    RecentExecutionsTreeProvider
} from '../../executionInspector/sidebarProvider';
import { classifySidebarAnalysisState } from '../../executionInspector/webview/emptyErrorStates';
import { getSharedHelpersScript } from '../../executionInspector/webview/renderers/sharedHelpers';
import { getOverviewViewScript } from '../../executionInspector/webview/renderers/overviewView';
import { getFailuresViewScript } from '../../executionInspector/webview/renderers/failuresView';
import { getTimelineViewScript } from '../../executionInspector/webview/renderers/timelineView';
import { getExecutionInspectorHtml } from '../../executionInspector/webview/htmlTemplate';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';

interface WebviewHelperApi {
    statusSymbol(status: unknown): string;
    statusLabel(status: unknown): string;
    runStatusLabel(status: unknown): string;
    statusDescription(status: unknown): string;
    formatScenarioTitle(sc: unknown): string;
    formatBoundedCellText(val: unknown, maxChars: number): string;
    formatBoundedTooltip(val: unknown): string;
}

/**
 * Evaluates the real client-side helper functions from `getSharedHelpersScript` in an
 * isolated VM context so webview parity is tested directly rather than via regexes alone.
 */
function loadWebviewHelpers(): WebviewHelperApi {
    const raw = getSharedHelpersScript('{}');
    const exposed = raw.replace(
        /\}\s*$/,
        '\n;globalThis.__helpers = { statusSymbol, statusLabel, runStatusLabel, statusDescription, formatScenarioTitle, formatBoundedCellText, formatBoundedTooltip };\n})();'
    );
    // Strip the leading IIFE wrapper close mismatch by evaluating the body inside a wrapper
    const scriptBody = raw
        .replace(/^\(function \(\) \{\s*/, '')
        .concat('\nglobalThis.__helpers = { statusSymbol, statusLabel, runStatusLabel, statusDescription, formatScenarioTitle, formatBoundedCellText, formatBoundedTooltip };');
    void exposed;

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
    vm.runInNewContext(scriptBody, sandbox, { timeout: 1000 });
    return sandbox.__helpers as WebviewHelperApi;
}

function hasLoneSurrogate(text: string): boolean {
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code >= 0xd800 && code <= 0xdbff) {
            const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
            if (next < 0xdc00 || next > 0xdfff) {
                return true;
            }
            i++;
        } else if (code >= 0xdc00 && code <= 0xdfff) {
            return true;
        }
    }
    return false;
}

function makeTestRun(overrides: Partial<ExecutionRun> = {}): ExecutionRun {
    return {
        id: 'vocab-run-1',
        sequenceNumber: 1,
        name: 'Checkout Suite',
        framework: 'Behave',
        mode: 'run',
        status: 'passed',
        startTime: 1_700_000_000_000,
        endTime: 1_700_000_001_200,
        durationMs: 1200,
        workspaceId: 'file:///workspace/shop',
        workspaceName: 'shop',
        capabilities: BEHAVE_CAPABILITIES,
        totalSelected: 1,
        scenarios: [
            {
                id: 'file:///workspace/shop/features/checkout.feature#scenario:3',
                scenarioId: 'file:///workspace/shop/features/checkout.feature#scenario:3',
                workspaceId: 'file:///workspace/shop',
                framework: 'Behave',
                isOutlineExample: false,
                timingComplete: true,
                featureId: 'file:///workspace/shop/features/checkout.feature',
                featureName: 'Checkout',
                featureUri: 'file:///workspace/shop/features/checkout.feature',
                line: 3,
                scenarioName: 'Complete payment',
                status: 'passed',
                durationMs: 120,
                steps: [
                    {
                        id: 'step-1',
                        index: 0,
                        keyword: 'Given',
                        text: 'a cart with items',
                        status: 'passed',
                        durationMs: 40
                    }
                ],
                tags: ['@smoke'],
                output: '',
                outputTruncated: false
            }
        ],
        output: '',
        outputTruncated: false,
        ...overrides
    };
}

suite('Terminology, Icons & User-Facing Messages Audit (INS-006)', () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');

    test('Normal success case: canonical vocabulary has exact parity across vocabulary.ts, webview helpers, sidebar, and Markdown export', () => {
        const helpers = loadWebviewHelpers();
        const allStatuses: ExecutionStatus[] = [
            'passed',
            'failed',
            'errored',
            'running',
            'pending',
            'skipped',
            'not_executed',
            'unknown',
            'cancelled',
            'undefined',
            'ambiguous'
        ];
        const allRunStatuses: ExecutionRunStatus[] = [
            'starting',
            'running',
            'passed',
            'failed',
            'errored',
            'cancelled'
        ];

        for (const st of allStatuses) {
            assert.strictEqual(isKnownExecutionStatus(st), true, `Expected ${st} to be a known execution status`);
            const spec = CANONICAL_EXECUTION_STATUS_VOCABULARY[st];
            assert.strictEqual(getStatusSymbol(st), spec.symbol);
            assert.strictEqual(getStatusLabel(st), spec.label);
            assert.strictEqual(getStatusDescription(st), spec.description);
            assert.strictEqual(helpers.statusSymbol(st), spec.symbol, `Webview statusSymbol mismatch for ${st}`);
            assert.strictEqual(helpers.statusLabel(st), spec.label, `Webview statusLabel mismatch for ${st}`);
            assert.strictEqual(helpers.statusDescription(st), spec.description, `Webview statusDescription mismatch for ${st}`);
        }

        for (const rst of allRunStatuses) {
            assert.strictEqual(isKnownRunStatus(rst), true, `Expected ${rst} to be a known run status`);
            const spec = CANONICAL_RUN_STATUS_VOCABULARY[rst];
            assert.strictEqual(getRunStatusSymbol(rst), spec.symbol);
            assert.strictEqual(getRunStatusLabel(rst), spec.label);
            assert.strictEqual(getRunStatusDescription(rst), spec.description);
            assert.strictEqual(helpers.statusSymbol(rst), spec.symbol, `Webview symbol mismatch for run status ${rst}`);
            assert.strictEqual(helpers.runStatusLabel(rst), spec.label, `Webview runStatusLabel mismatch for ${rst}`);
        }

        const run = makeTestRun({ status: 'errored', processError: { message: 'ModuleNotFoundError: No module named behave' } });
        const md = formatExecutionSummaryMarkdown(run);
        assert.ok(md.includes('! Process Error'), `Markdown export must use canonical Process Error status, got:\n${md}`);

        const actionable = formatActionableErrorMessage('Target scenario source location is unavailable', 'Open the feature file directly');
        assert.strictEqual(actionable, 'Target scenario source location is unavailable. Open the feature file directly.');
    });

    test('Unknown status edge cases: unrecognized, blank, null, and non-string tokens normalize safely to Unknown without throwing', () => {
        const helpers = loadWebviewHelpers();
        const invalidInputs: unknown[] = [
            'unknown',
            'UNKNOWN',
            'custom_weird_state',
            'flaky_retry',
            '',
            '   ',
            null,
            undefined,
            42,
            { status: 'passed' }
        ];

        for (const input of invalidInputs) {
            assert.strictEqual(getStatusLabel(input), 'Unknown', `getStatusLabel(${String(input)}) must return Unknown`);
            assert.strictEqual(getStatusSymbol(input), '◌', `getStatusSymbol(${String(input)}) must return ◌`);
            assert.strictEqual(getRunStatusLabel(input), 'Unknown', `getRunStatusLabel(${String(input)}) must return Unknown`);
            assert.strictEqual(getRunStatusSymbol(input), '◌', `getRunStatusSymbol(${String(input)}) must return ◌`);
            assert.strictEqual(getExecutionStatusSpec(input).codicon, 'question');
            assert.strictEqual(getRunStatusSpec(input).codicon, 'question');

            assert.strictEqual(helpers.statusLabel(input), 'Unknown', `Webview statusLabel(${String(input)}) must return Unknown`);
            assert.strictEqual(helpers.statusSymbol(input), '◌', `Webview statusSymbol(${String(input)}) must return ◌`);
            assert.strictEqual(helpers.runStatusLabel(input), 'Unknown', `Webview runStatusLabel(${String(input)}) must return Unknown`);
        }

        // Sidebar and Markdown export must handle a synthetic run carrying an unrecognized status cleanly
        const store = new ExecutionResultStore();
        const currentProvider = new CurrentExecutionTreeProvider(store);
        const recentProvider = new RecentExecutionsTreeProvider(store);
        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'unknown-status-run',
                name: 'Malformed Status Run',
                framework: 'CustomRunner',
                mode: 'run',
                workspaceId: 'file:///workspace/app',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });
            const storedRun = store.getRun('unknown-status-run')!;
            (storedRun as unknown as { status: string }).status = 'unexpected_runner_state';

            const currentItems = currentProvider.getChildren();
            assert.strictEqual(currentItems[0].description, 'Unknown');
            assert.strictEqual((currentItems[0].iconPath as vscode.ThemeIcon).id, 'question');

            const recentItems = recentProvider.getChildren();
            assert.ok(String(recentItems[0].label).startsWith('◌ Run #1'), `Expected ◌ prefix, got ${String(recentItems[0].label)}`);
            assert.strictEqual((recentItems[0].iconPath as vscode.ThemeIcon).id, 'question');
            const recentTooltip = (recentItems[0].tooltip as vscode.MarkdownString).value;
            assert.ok(recentTooltip.includes('- **Status:** Unknown'));

            const md = formatExecutionSummaryMarkdown(storedRun);
            assert.ok(md.includes('◌ Unknown'), `Markdown export must normalize unknown run status, got:\n${md}`);
        } finally {
            currentProvider.dispose();
            recentProvider.dispose();
            store.dispose();
        }
    });

    test('Skipped vs Not Executed vs Unknown vs Cancelled vs Process Error remain strictly distinct across sidebar, webview, and Markdown', () => {
        const distinctStates: ExecutionStatus[] = ['skipped', 'not_executed', 'unknown', 'cancelled', 'pending', 'failed', 'errored'];
        const symbols = new Set(distinctStates.map(s => getStatusSymbol(s)));
        const labels = new Set(distinctStates.map(s => getStatusLabel(s)));
        const descriptions = new Set(distinctStates.map(s => getStatusDescription(s)));
        assert.strictEqual(symbols.size, distinctStates.length, 'Every non-pass status must have a unique Unicode symbol');
        assert.strictEqual(labels.size, distinctStates.length, 'Every non-pass status must have a unique label');
        assert.strictEqual(descriptions.size, distinctStates.length, 'Every non-pass status must have a distinct explanation');

        // Process Error (errored run) must use a distinct symbol and icon from Failed (failed run)
        assert.notStrictEqual(getRunStatusSymbol('errored'), getRunStatusSymbol('failed'));
        assert.notStrictEqual(getRunStatusSpec('errored').codicon, getRunStatusSpec('failed').codicon);
        assert.strictEqual(getRunStatusLabel('errored'), 'Process Error');

        // Sidebar Current Execution must expose distinct icons and explanatory tooltips
        const store = new ExecutionResultStore();
        const currentProvider = new CurrentExecutionTreeProvider(store);
        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'distinct-states-run',
                name: 'Mixed States Suite',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///workspace/app',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 4,
                timestamp: 1000
            });
            const cases: Array<{ id: string; name: string; status: ExecutionStatus }> = [
                { id: 'sc-skip', name: 'Tagged skip scenario', status: 'skipped' },
                { id: 'sc-not-exec', name: 'Never reached scenario', status: 'not_executed' },
                { id: 'sc-unknown', name: 'Unconfirmed scenario', status: 'unknown' },
                { id: 'sc-cancelled', name: 'Cancelled scenario', status: 'cancelled' }
            ];
            for (const c of cases) {
                store.applyEvent({
                    type: 'scenario_started',
                    runId: 'distinct-states-run',
                    scenarioId: c.id,
                    featureId: 'file:///workspace/app/f.feature',
                    featureName: 'States Feature',
                    scenarioName: c.name,
                    timestamp: 1010
                });
                store.applyEvent({
                    type: 'scenario_finished',
                    runId: 'distinct-states-run',
                    scenarioId: c.id,
                    status: c.status,
                    endTime: 1020
                });
            }
            store.applyEvent({
                type: 'run_finished',
                runId: 'distinct-states-run',
                status: 'cancelled',
                timestamp: 1100
            });

            const items = currentProvider.getChildren();
            const skippedItem = items.find(i => i.label === 'Skipped');
            const notExecutedItem = items.find(i => i.label === 'Not Executed');
            const unknownItem = items.find(i => i.label === 'Unknown');
            const cancelledItem = items.find(i => i.label === 'Cancelled');

            assert.ok(skippedItem && notExecutedItem && unknownItem && cancelledItem);
            assert.strictEqual((skippedItem!.iconPath as vscode.ThemeIcon).id, 'debug-step-over');
            assert.strictEqual((notExecutedItem!.iconPath as vscode.ThemeIcon).id, 'circle-outline');
            assert.strictEqual((unknownItem!.iconPath as vscode.ThemeIcon).id, 'question');
            assert.strictEqual((cancelledItem!.iconPath as vscode.ThemeIcon).id, 'circle-slash');
            assert.ok(String(skippedItem!.tooltip).includes('Explicitly skipped'));
            assert.ok(String(notExecutedItem!.tooltip).includes('never reached'));
            assert.ok(String(unknownItem!.tooltip).includes('could not be confirmed'));
            assert.ok(String(cancelledItem!.tooltip).includes('cancelled'));

            // Sidebar analysis Process Error description uses consistent Title Case
            const errRun = makeTestRun({ status: 'errored', processError: { message: 'ENOENT' }, scenarios: [] });
            const analysis = classifySidebarAnalysisState(errRun, true);
            assert.strictEqual(analysis.failuresDescription, 'Process Error');

            // Webview renderers use canonical statusSymbol/statusLabel helpers instead of drifting literals
            const overviewSrc = getOverviewViewScript();
            assert.ok(overviewSrc.includes("statusSymbol('not_executed')"), 'Feature Breakdown must use canonical not_executed symbol');
            assert.ok(overviewSrc.includes("statusSymbol('unknown')"), 'Feature Breakdown must use canonical unknown symbol');
            assert.strictEqual(overviewSrc.includes('title="Not executed">\' + f.notExecuted + \' ○'), false);
            assert.strictEqual(overviewSrc.includes('title="Unknown outcome">\' + f.unknown + \' ?'), false);

            const failuresSrc = getFailuresViewScript();
            assert.ok(failuresSrc.includes("statusSymbol('unknown')"), 'Failures empty state must use canonical unknown symbol');
            assert.strictEqual(failuresSrc.includes("'Not executed'"), false, 'Failures step trail must use canonical Title Case statusLabel');

            const timelineSrc = getTimelineViewScript();
            assert.strictEqual(timelineSrc.includes("st.status === 'not_executed' ? 'not executed'"), false, 'Timeline must use canonical statusLabel for non-timed steps');
        } finally {
            currentProvider.dispose();
            store.dispose();
        }
    });

    test('Long labels & Unicode edge cases: safely truncates without splitting surrogate pairs or breaking Markdown/sidebar', () => {
        const helpers = loadWebviewHelpers();
        const longAscii = 'VeryLongScenarioNameSegment_'.repeat(80);
        const longEmoji = '🚀🧪✅'.repeat(120);
        const multilineControl = 'Line one\r\nLine two\x07\twith   tabs';

        const boundedAscii = formatBoundedDisplayLabel(longAscii, 72, 'Fallback');
        assert.ok(Array.from(boundedAscii).length <= 72);
        assert.ok(boundedAscii.endsWith('…'));

        const boundedEmoji = formatBoundedDisplayLabel(longEmoji, 25, 'Fallback');
        assert.ok(Array.from(boundedEmoji).length <= 25);
        assert.strictEqual(hasLoneSurrogate(boundedEmoji), false, 'Emoji truncation must never produce lone UTF-16 surrogates');

        const boundedWebviewEmoji = helpers.formatBoundedCellText(longEmoji, 25);
        assert.ok(Array.from(boundedWebviewEmoji).length <= 25);
        assert.strictEqual(hasLoneSurrogate(boundedWebviewEmoji), false, 'Webview truncation must never produce lone UTF-16 surrogates');

        const cleanedControl = formatBoundedDisplayLabel(multilineControl, 120, 'Fallback');
        assert.strictEqual(cleanedControl, 'Line one Line two with tabs');

        const longScenarioTitle = formatScenarioDisplayTitle(longAscii, 'region=eu-west-1, currency=EUR, tier=enterprise-plus-ultra', 120);
        assert.ok(Array.from(longScenarioTitle).length <= 120);
        assert.ok(longScenarioTitle.includes('[region=eu-west-1'));

        assert.strictEqual(formatScenarioDisplayTitle('   ', undefined), 'Unnamed Scenario');
        assert.strictEqual(helpers.formatScenarioTitle(null), 'Unnamed Scenario');
        assert.strictEqual(helpers.formatScenarioTitle({ scenarioName: '  \n\t  ', exampleLabel: '' }), 'Unnamed Scenario');

        // Sidebar and Markdown keep long/multiline run names bounded and single-line in headers
        const store = new ExecutionResultStore();
        const currentProvider = new CurrentExecutionTreeProvider(store);
        const recentProvider = new RecentExecutionsTreeProvider(store);
        try {
            const hugeName = `Checkout ${'🚀'.repeat(40)}\nInjected Heading #2 ${'X'.repeat(400)}`;
            store.applyEvent({
                type: 'run_started',
                runId: 'long-label-run',
                name: hugeName,
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///workspace/huge',
                workspaceName: 'workspace-'.repeat(20),
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'run_finished',
                runId: 'long-label-run',
                status: 'passed',
                timestamp: 1200
            });

            const currentItems = currentProvider.getChildren();
            assert.ok(Array.from(String(currentItems[0].label)).length <= 72);
            assert.strictEqual(String(currentItems[0].label).includes('\n'), false);
            assert.strictEqual(hasLoneSurrogate(String(currentItems[0].label)), false);

            const recentItems = recentProvider.getChildren();
            assert.strictEqual(String(recentItems[0].description).includes('\n'), false);
            assert.strictEqual(hasLoneSurrogate(String(recentItems[0].description)), false);

            const md = formatExecutionSummaryMarkdown(store.getRun('long-label-run')!);
            const headingLine = md.split('\n')[0];
            assert.ok(headingLine.startsWith('## Gherkin Execution Summary: Run #1 ('));
            assert.strictEqual(headingLine.includes('Injected Heading'), true);
            assert.ok(Array.from(headingLine).length <= 200, 'Markdown heading line must stay bounded');
            assert.strictEqual(hasLoneSurrogate(headingLine), false);
        } finally {
            currentProvider.dispose();
            recentProvider.dispose();
            store.dispose();
        }
    });

    test('Localization preservation & failure paths: preserves localized Gherkin keywords and degrades safely on malformed runs', () => {
        const localizedRun = makeTestRun({
            id: 'i18n-run-1',
            name: 'Pruebas de Carrito',
            scenarios: [
                {
                    id: 'file:///ws/carrito.feature#scenario:4',
                    scenarioId: 'file:///ws/carrito.feature#scenario:4',
                    workspaceId: 'file:///workspace/shop',
                    framework: 'Behave',
                    isOutlineExample: false,
                    timingComplete: true,
                    featureId: 'file:///ws/carrito.feature',
                    featureName: 'Carrito de Compras',
                    featureUri: 'file:///ws/carrito.feature',
                    line: 4,
                    scenarioName: 'Agregar artículo con descuento',
                    status: 'passed',
                    durationMs: 250,
                    steps: [
                        { id: 's1', index: 0, keyword: 'Dado', text: 'que el carrito está vacío', status: 'passed', durationMs: 50 },
                        { id: 's2', index: 1, keyword: 'Cuando', text: 'agrego un producto', status: 'passed', durationMs: 120 },
                        { id: 's3', index: 2, keyword: 'Entonces', text: 'el total refleja el descuento', status: 'passed', durationMs: 80 }
                    ],
                    tags: ['@es'],
                    output: '',
                    outputTruncated: false
                }
            ]
        });

        const md = formatExecutionSummaryMarkdown(localizedRun);
        assert.ok(md.includes('Pruebas de Carrito'));
        assert.ok(md.includes('Cuando agrego un producto'), 'Localized Gherkin keyword must be preserved verbatim');

        // Failure path: malformed/partial run with blank fields does not throw or corrupt store/HTML generation
        const store = new ExecutionResultStore();
        const currentProvider = new CurrentExecutionTreeProvider(store);
        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'malformed-run',
                name: '   ',
                framework: '',
                mode: 'run',
                workspaceId: 'file:///ws/bad',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 0,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'run_errored',
                runId: 'malformed-run',
                error: { message: '   ' },
                timestamp: 1050
            });

            const items = currentProvider.getChildren();
            assert.ok(items.length >= 2);
            assert.strictEqual(items[0].description, 'Process Error');
            const procErrItem = items.find(i => i.label === 'Process Error');
            assert.ok(procErrItem);
            assert.ok(String(procErrItem!.tooltip).includes('Open Failures or Execution Output'));

            const snapshot = buildInspectorSnapshot(store);
            const html = getExecutionInspectorHtml({ nonce: 'testnonce123456', cspSource: 'vscode-webview:', initialSnapshot: snapshot });
            assert.ok(html.includes('Process Error'));

            // Recovery path: subsequent valid run leaves store and sidebar completely clean
            store.applyEvent({
                type: 'run_started',
                runId: 'recovery-run',
                name: 'Healthy Recovery Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/good',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 2000
            });
            store.applyEvent({
                type: 'run_finished',
                runId: 'recovery-run',
                status: 'passed',
                timestamp: 2100
            });
            const recoveredItems = currentProvider.getChildren();
            assert.strictEqual(recoveredItems[0].label, 'Healthy Recovery Run');
            assert.strictEqual(recoveredItems[0].description, 'Passed');
        } finally {
            currentProvider.dispose();
            store.dispose();
        }
    });

    test('Manifest and documentation consistency: walkthrough and docs match canonical Execution Inspector terminology', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
        const behaveWalkthrough = (pkg.contributes.walkthroughs as Array<{ id: string; steps: Array<{ id: string; description: string }> }>)
            .find(w => w.id === 'gherkinPowerTools.walkthrough.behave');
        assert.ok(behaveWalkthrough);
        const execStep = behaveWalkthrough!.steps.find(s => s.id === 'execution');
        assert.ok(execStep);
        assert.strictEqual(execStep!.description.includes('Run and Edit'), false, 'Walkthrough step must say Run and Debug, not Run and Edit');
        assert.ok(execStep!.description.includes('Run and Debug'));

        const runAndDebugDoc = fs.readFileSync(path.join(repoRoot, 'docs', 'run_and_debug.md'), 'utf8');
        for (const requiredTerm of ['Process Error', 'Skipped', 'Not Executed', 'Unknown', 'Cancelled']) {
            assert.ok(
                runAndDebugDoc.includes(requiredTerm),
                `docs/run_and_debug.md must document canonical status term "${requiredTerm}"`
            );
        }
    });
});
