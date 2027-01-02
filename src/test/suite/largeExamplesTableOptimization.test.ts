import * as assert from 'assert';
import * as vm from 'vm';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    InspectorSnapshot,
    buildInspectorSnapshot,
    getExecutionInspectorScript,
    validateInspectorMessage
} from '../../executionInspector/inspectorPanel';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';

function buildLargeOutlineStore(rowCount: number, options?: { longCellChars?: number; failEvery?: number }): ExecutionResultStore {
    const store = new ExecutionResultStore({
        maxCompletedRuns: 2,
        maxTotalRetainedBytes: 64 * 1024 * 1024,
        maxTotalRetainedRecords: 50_000
    });
    const runId = 'run-large-outline';
    const featureUri = 'file:///ws/features/large_outline.feature';
    const longPad = options?.longCellChars ? 'X'.repeat(options.longCellChars) : '';
    const failEvery = options?.failEvery ?? 10;

    store.applyEvent({
        type: 'run_started',
        runId,
        name: `Large Outline (${rowCount} rows)`,
        framework: 'Behave',
        mode: 'run',
        workspaceId: 'file:///ws',
        capabilities: BEHAVE_CAPABILITIES,
        totalSelected: rowCount,
        timestamp: 100_000
    });

    const half = Math.floor(rowCount / 2);
    for (let i = 0; i < rowCount; i++) {
        const blockIdx = i < half ? 0 : 1;
        const rowInBlock = i < half ? i : (i - half);
        const line = 10 + blockIdx * (half + 5) + rowInBlock;
        const scId = `${featureUri}#scenario:${line}`;
        const isFail = failEvery > 0 && i % failEvery === 0;
        const isSkip = !isFail && i % 25 === 1;
        const status = isFail ? 'failed' : (isSkip ? 'skipped' : 'passed');
        const payloadCell = longPad
            ? `row-${i}-<script>${longPad}</script>`
            : `payload-value-${i}`;
        const tokenCell = `token-${i}`;

        store.applyEvent({
            type: 'scenario_enqueued',
            runId,
            scenario: {
                id: scId,
                featureId: featureUri,
                featureName: 'Large Outline Feature',
                featureUri,
                scenarioId: scId,
                scenarioName: 'Process batch records',
                exampleId: `ex:${blockIdx}:${rowInBlock}`,
                exampleGroup: blockIdx === 0 ? 'Examples: Primary Batch' : 'Examples: Secondary Batch',
                exampleGroupIndex: blockIdx,
                exampleGroupLine: blockIdx === 0 ? 8 : (12 + half),
                exampleRowIndex: rowInBlock,
                exampleLabel: `${tokenCell} | ${payloadCell.slice(0, 24)}`,
                exampleColumns: ['record_id', 'payload'],
                exampleValues: [tokenCell, payloadCell],
                exampleRowValues: `record_id=${tokenCell} | payload=${payloadCell}`,
                isOutlineExample: true,
                line
            }
        });
        store.applyEvent({
            type: 'step_finished',
            runId,
            scenarioId: scId,
            stepId: `${scId}#step:0`,
            keyword: 'Given',
            text: `record ${tokenCell}`,
            status,
            durationMs: 2 + (i % 7),
            endTime: 100_005 + i,
            error: isFail ? { message: `AssertionError: mismatch on ${tokenCell}` } : undefined
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId,
            scenarioId: scId,
            status,
            durationMs: 2 + (i % 7),
            endTime: 100_005 + i,
            error: isFail ? { message: `AssertionError: mismatch on ${tokenCell}` } : undefined
        });
    }

    store.applyEvent({
        type: 'run_finished',
        runId,
        timestamp: 100_000 + rowCount + 50
    });

    return store;
}

interface SyntheticDomHarness {
    appClasses: Set<string>;
    getMainHtml(): string;
    getToolbarHtml(): string;
    getOutputHtml(): string;
    postedToHost: any[];
    focusedRowKeys: string[];
    setInnerWidth(width: number): void;
    dispatchWindowEvent(type: string, event?: any): void;
    dispatchDocumentEvent(type: string, event: any): void;
    flushTimers(): void;
}

function mountInspectorClientInSandbox(initialSnapshot: InspectorSnapshot, initialWidth = 1200): SyntheticDomHarness {
    const clientScript = getExecutionInspectorScript(initialSnapshot);
    const appClasses = new Set<string>();
    const postedToHost: any[] = [];
    const focusedRowKeys: string[] = [];
    const docListeners = new Map<string, Array<(e: any) => void>>();
    const winListeners = new Map<string, Array<(e: any) => void>>();
    const pendingTimers = new Map<number, () => void>();
    let nextTimerId = 1;

    let toolbarHtml = '';
    let mainHtml = '';
    let outputHtml = '';
    let slotsReady = false;

    const parseRowKeyElements = (html: string): any[] => {
        const elems: any[] = [];
        const regex = /data-row-key="([^"]+)"/g;
        let m: RegExpExecArray | null;
        while ((m = regex.exec(html)) !== null) {
            const rk = m[1];
            elems.push({
                getAttribute: (name: string) => (name === 'data-row-key' ? rk : null),
                focus: () => {
                    focusedRowKeys.push(rk);
                }
            });
        }
        return elems;
    };

    const makeSlot = (id: string) => ({
        id,
        scrollTop: 0,
        get innerHTML() {
            if (id === 'ei-toolbar-slot') { return toolbarHtml; }
            if (id === 'ei-main-content') { return mainHtml; }
            if (id === 'ei-output-slot') { return outputHtml; }
            return '';
        },
        set innerHTML(v: string) {
            if (id === 'ei-toolbar-slot') { toolbarHtml = v; }
            else if (id === 'ei-main-content') { mainHtml = v; }
            else if (id === 'ei-output-slot') { outputHtml = v; }
        },
        contains: () => false,
        querySelector: () => null,
        querySelectorAll: (sel: string) => (sel === '[data-row-key]' ? parseRowKeyElements(mainHtml) : [])
    });

    const toolbarSlot = makeSlot('ei-toolbar-slot');
    const mainSlot = makeSlot('ei-main-slot');
    const mainContent = makeSlot('ei-main-content');
    const outputSlot = makeSlot('ei-output-slot');

    const appEl: any = {
        id: 'app',
        classList: {
            add: (c: string) => appClasses.add(c),
            remove: (c: string) => appClasses.delete(c)
        },
        get innerHTML() {
            return '';
        },
        set innerHTML(v: string) {
            slotsReady = v.includes('ei-toolbar-slot');
        },
        querySelector: () => null,
        querySelectorAll: (sel: string) => {
            if (sel === '[data-row-key]') {
                return parseRowKeyElements(mainHtml);
            }
            return [];
        }
    };

    const documentMock: any = {
        activeElement: null,
        getElementById: (id: string) => {
            if (id === 'app') { return appEl; }
            if (!slotsReady) { return null; }
            if (id === 'ei-toolbar-slot') { return toolbarSlot; }
            if (id === 'ei-main-slot') { return mainSlot; }
            if (id === 'ei-main-content') { return mainContent; }
            if (id === 'ei-output-slot') { return outputSlot; }
            return null;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: (type: string, fn: (e: any) => void) => {
            if (!docListeners.has(type)) { docListeners.set(type, []); }
            docListeners.get(type)!.push(fn);
        }
    };

    const windowMock: any = {
        innerWidth: initialWidth,
        innerHeight: 800,
        addEventListener: (type: string, fn: (e: any) => void) => {
            if (!winListeners.has(type)) { winListeners.set(type, []); }
            winListeners.get(type)!.push(fn);
        }
    };

    const sandbox = {
        acquireVsCodeApi: () => ({
            postMessage: (m: unknown) => postedToHost.push(m)
        }),
        document: documentMock,
        window: windowMock,
        setInterval: () => 1,
        clearInterval: () => {},
        setTimeout: (fn: () => void) => {
            const id = nextTimerId++;
            pendingTimers.set(id, fn);
            return id;
        },
        clearTimeout: (id: number) => {
            pendingTimers.delete(id);
        },
        Date,
        Math,
        Number,
        String,
        Boolean,
        Array,
        Object,
        Set,
        Map,
        JSON,
        RegExp,
        parseInt
    };

    vm.runInNewContext(clientScript, sandbox);

    return {
        appClasses,
        getMainHtml: () => mainHtml,
        getToolbarHtml: () => toolbarHtml,
        getOutputHtml: () => outputHtml,
        postedToHost,
        focusedRowKeys,
        setInnerWidth(width: number) {
            windowMock.innerWidth = width;
        },
        dispatchWindowEvent(type: string, event: any = {}) {
            for (const fn of winListeners.get(type) || []) {
                fn(event);
            }
        },
        dispatchDocumentEvent(type: string, event: any) {
            for (const fn of docListeners.get(type) || []) {
                fn(event);
            }
        },
        flushTimers() {
            const entries = Array.from(pendingTimers.entries());
            pendingTimers.clear();
            for (const [, fn] of entries) {
                fn();
            }
        }
    };
}

function makeFakeActionTarget(attrs: Record<string, string>, extra: Record<string, any> = {}): any {
    const target: any = {
        tagName: extra.tagName || 'BUTTON',
        value: extra.value ?? '',
        getAttribute: (name: string) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
        closest: (selector: string) => {
            if (selector === '[data-action]' && attrs['data-action']) { return target; }
            if (selector === '[data-outline-nav-row="1"]' && attrs['data-outline-nav-row'] === '1') { return target; }
            if (selector === '[data-map-nav-item="1"]' && attrs['data-map-nav-item'] === '1') { return target; }
            return null;
        },
        focus: extra.focus || (() => {})
    };
    return target;
}

suite('Large Examples & Scenario Table Optimization Test Suite', () => {
    test('5,000-row Scenario Outline stays DOM-bounded across Timeline table, Timeline select, Failures list, and Overview Features view with fast rendering', () => {
        const store = buildLargeOutlineStore(5000, { failEvery: 10 });
        try {
            // 1. Timeline tab on 5,000-row Scenario Outline
            const targetRowIdx = 1234;
            const targetSc = store.getSelectedRun()!.scenarios[targetRowIdx];
            store.selectScenario(targetSc.id, 'timeline');
            const timelineSnap = buildInspectorSnapshot(store, undefined, true);

            const t0 = performance.now();
            const harness = mountInspectorClientInSandbox(timelineSnap, 1280);
            const renderMs = performance.now() - t0;

            // V8 coverage instrumentation (c8 / NODE_V8_COVERAGE) and shared CI runners add cold VM overhead
            const maxRenderMs = (process.env.NODE_V8_COVERAGE || process.env.CI) ? 1500 : 500;
            assert.ok(
                renderMs < maxRenderMs,
                `5,000-row Timeline mount + render should be responsive (<${maxRenderMs}ms), got ${renderMs.toFixed(1)}ms`
            );

            const mainHtml = harness.getMainHtml();
            const renderedOutlineRows = (mainHtml.match(/<tr class="outline-row/g) || []).length;
            assert.strictEqual(renderedOutlineRows, 50, 'Scenario Outline table must bound DOM to default 50 rows per page');

            // Selected row #1234 must be auto-opened on its page (page 25) with exact stable key & aria-selected="true"
            assert.ok(mainHtml.includes(`data-scenario-id="${targetSc.id}"`), 'Auto-paged outline view must include selected row #1234');
            assert.ok(mainHtml.includes('aria-selected="true"'), 'Selected outline row must carry aria-selected="true"');
            assert.ok(mainHtml.includes('role="grid"'), 'Outline table must declare ARIA grid role');
            assert.ok(mainHtml.includes('aria-rowcount="5001"'), 'Outline table must disclose full row count via aria-rowcount');

            // Stable keys must be unique across all rendered rows
            const keys = Array.from(mainHtml.matchAll(/data-row-key="([^"]+)"/g)).map(m => m[1]);
            assert.strictEqual(keys.length, 50);
            assert.strictEqual(new Set(keys).size, 50, 'Every rendered row must have a unique stable data-row-key');

            // Timeline scenario <select> must be windowed (<= 202 options instead of 5,000)
            const selectMatch = mainHtml.match(/<select class="scenario-select"[\s\S]*?<\/select>/);
            assert.ok(selectMatch, 'Expected timeline scenario-select element');
            const optionCount = (selectMatch![0].match(/<option\b/g) || []).length;
            assert.ok(optionCount <= 202, `Timeline scenario select must be windowed (<=202 options), got ${optionCount}`);
            assert.ok(selectMatch![0].includes(`value="${targetSc.id}"`), 'Windowed scenario select must include selected scenario');

            // 2. Failures tab with 500 failed rows must paginate to 50 items per page
            store.selectTab('failures');
            const failSnap = buildInspectorSnapshot(store, undefined, true);
            const failHarness = mountInspectorClientInSandbox(failSnap, 1280);
            const failHtml = failHarness.getMainHtml();
            const renderedFailItems = (failHtml.match(/class="failure-nav-item/g) || []).length;
            assert.strictEqual(renderedFailItems, 50, 'Failures list must paginate to 50 rows per page');
            assert.ok(failHtml.includes('Showing 1–50 of 500 failures'));

            // 3. Overview Execution Map in Features mode caps per-feature cells at 200 (not 5,000)
            store.selectTab('overview');
            const ovSnap = buildInspectorSnapshot(store, undefined, true, {
                mapViewMode: 'features'
            } as any);
            const ovHarness = mountInspectorClientInSandbox(ovSnap, 1280);
            const ovHtml = ovHarness.getMainHtml();
            const renderedFeatureCells = (ovHtml.match(/class="map-cell /g) || []).length;
            assert.strictEqual(renderedFeatureCells, 200, 'Overview Features view must bound per-feature cells to 200');
            assert.ok(ovHtml.includes('Browse All 5000 (Paginated)'));
        } finally {
            store.dispose();
        }
    });

    test('Long cell values (8,000 chars) are safely truncated and escaped so rendered HTML stays compact', () => {
        const store = buildLargeOutlineStore(120, { longCellChars: 8000, failEvery: 0 });
        try {
            const firstSc = store.getSelectedRun()!.scenarios[0];
            store.selectScenario(firstSc.id, 'timeline');
            const snap = buildInspectorSnapshot(store, undefined, true);
            const harness = mountInspectorClientInSandbox(snap, 1280);

            const mainHtml = harness.getMainHtml();
            // 50 rows × 2 columns of 8KB cells uncompressed (rendered + title) would be > 1.6 MB; bounded rendering stays compact
            assert.ok(
                mainHtml.length < 250_000,
                `Bounded long-cell table HTML should stay compact (<250KB), got ${mainHtml.length} chars`
            );
            const cellSpans = Array.from(mainHtml.matchAll(/<span class="outline-cell-val"[^>]*>([^<]+)<\/span>/g));
            assert.ok(cellSpans.length > 0, 'Expected rendered outline-cell-val elements');
            assert.ok(
                cellSpans.every(m => m[1].length <= 200),
                'Every rendered outline cell span must remain bounded'
            );
            assert.ok(!mainHtml.includes('<script>'), 'Long cell HTML must escape <script> safely');
            assert.ok(mainHtml.includes('&lt;script&gt;'), 'Escaped cell text must remain visible');
            assert.ok(mainHtml.includes('…'), 'Long cell values must show truncation ellipsis');
            assert.ok(mainHtml.includes('chars)'), 'Bounded tooltip must disclose full character length');
        } finally {
            store.dispose();
        }
    });

    test('Selected row is preserved across table filters, with clear hidden-selection notice and recovery on reset', () => {
        const store = buildLargeOutlineStore(150, { failEvery: 15 });
        try {
            const selectedSc = store.getSelectedRun()!.scenarios[80]; // Page 2 (row 81)
            store.selectScenario(selectedSc.id, 'timeline');
            const snap = buildInspectorSnapshot(store, undefined, true);
            const harness = mountInspectorClientInSandbox(snap, 1280);

            assert.ok(harness.getMainHtml().includes('Showing 51–100 of 150 rows'), 'Auto-paged to page 2 containing row 81');
            assert.ok(harness.getMainHtml().includes(`data-scenario-id="${selectedSc.id}"`));

            // Filter table to a query that excludes row 80 -> selection must NOT be overwritten!
            harness.dispatchDocumentEvent('input', {
                target: makeFakeActionTarget({ 'data-action': 'outline-search' }, { tagName: 'INPUT', value: 'token-5' })
            });

            const filteredHtml = harness.getMainHtml();
            assert.ok(
                filteredHtml.includes('is hidden by the table filter. Selection and step timeline remain preserved.'),
                'Hidden-selection banner must explain that selection is preserved'
            );
            // Step timeline header must still show selectedSc (token-80), NOT token-5!
            assert.ok(filteredHtml.includes('token-80'), 'Step timeline must retain selected row token-80 while filtered');
            const selectMessages = harness.postedToHost.filter(m => m.type === 'selectScenario');
            assert.strictEqual(selectMessages.length, 0, 'Filtering must never silently emit selectScenario for another row');

            // Reset table filter -> selected row token-80 reappears selected on its exact page
            harness.dispatchDocumentEvent('click', {
                target: makeFakeActionTarget({ 'data-action': 'reset-outline-filters' })
            });
            const restoredHtml = harness.getMainHtml();
            assert.ok(restoredHtml.includes(`data-scenario-id="${selectedSc.id}"`));
            assert.ok(restoredHtml.includes('Showing 51–100 of 150 rows'));
        } finally {
            store.dispose();
        }
    });

    test('Accessible keyboard navigation (ArrowDown, PageDown, End, Home, ArrowUp) traverses pages and preserves focus via stable row keys', () => {
        const store = buildLargeOutlineStore(220, { failEvery: 0 });
        try {
            const scenarios = store.getSelectedRun()!.scenarios;
            store.selectScenario(scenarios[0].id, 'timeline');
            const snap = buildInspectorSnapshot(store, undefined, true);
            const harness = mountInspectorClientInSandbox(snap, 1280);

            const dispatchOutlineKey = (key: string, currentIndex: number) => {
                let prevented = false;
                harness.dispatchDocumentEvent('keydown', {
                    key,
                    ctrlKey: false,
                    metaKey: false,
                    altKey: false,
                    preventDefault: () => { prevented = true; },
                    target: makeFakeActionTarget(
                        {
                            'data-outline-nav-row': '1',
                            'data-outline-index': String(currentIndex),
                            'data-scenario-id': scenarios[currentIndex].id
                        },
                        { tagName: 'TR' }
                    )
                });
                return prevented;
            };

            // ArrowDown: row 0 -> row 1
            assert.strictEqual(dispatchOutlineKey('ArrowDown', 0), true);
            let lastSelect = harness.postedToHost.filter(m => m.type === 'selectScenario').pop();
            assert.strictEqual(lastSelect.scenarioId, scenarios[1].id);
            assert.ok(harness.focusedRowKeys.pop()?.includes(scenarios[1].id));

            // PageDown: row 1 -> row 51 (crosses onto page 2!)
            assert.strictEqual(dispatchOutlineKey('PageDown', 1), true);
            lastSelect = harness.postedToHost.filter(m => m.type === 'selectScenario').pop();
            assert.strictEqual(lastSelect.scenarioId, scenarios[51].id);
            assert.ok(harness.getMainHtml().includes('Showing 51–100 of 220 rows'));
            assert.ok(harness.focusedRowKeys.pop()?.includes(scenarios[51].id));

            // End: jumps to final row 219 (page 5)
            assert.strictEqual(dispatchOutlineKey('End', 51), true);
            lastSelect = harness.postedToHost.filter(m => m.type === 'selectScenario').pop();
            assert.strictEqual(lastSelect.scenarioId, scenarios[219].id);
            assert.ok(harness.getMainHtml().includes('Showing 201–220 of 220 rows'));

            // Home: returns to row 0 (page 1)
            assert.strictEqual(dispatchOutlineKey('Home', 219), true);
            lastSelect = harness.postedToHost.filter(m => m.type === 'selectScenario').pop();
            assert.strictEqual(lastSelect.scenarioId, scenarios[0].id);
            assert.ok(harness.getMainHtml().includes('Showing 1–50 of 220 rows'));

            // PageUp from row 0 clamps cleanly at row 0 without out-of-bounds crash
            assert.strictEqual(dispatchOutlineKey('PageUp', 0), true);
            lastSelect = harness.postedToHost.filter(m => m.type === 'selectScenario').pop();
            assert.strictEqual(lastSelect.scenarioId, scenarios[0].id);
        } finally {
            store.dispose();
        }
    });

    test('Resize updates layout tier and cell truncation cleanly, and failure paths (bad pages/sizes/payloads/unload) leave consistent state', () => {
        const store = buildLargeOutlineStore(80, { longCellChars: 300, failEvery: 0 });
        try {
            const selectedSc = store.getSelectedRun()!.scenarios[10];
            store.selectScenario(selectedSc.id, 'timeline');
            const snap = buildInspectorSnapshot(store, undefined, true);
            const harness = mountInspectorClientInSandbox(snap, 1280);

            assert.ok(harness.appClasses.has('layout-wide'));
            const wideCellMatches = Array.from(harness.getMainHtml().matchAll(/<span class="outline-cell-val"[^>]*>([^<]+)<\/span>/g));
            const maxWideLen = Math.max(...wideCellMatches.map(m => m[1].length));

            // Resize down to compact narrow pane (< 640px)
            harness.setInnerWidth(520);
            harness.dispatchWindowEvent('resize');
            harness.flushTimers();

            assert.ok(harness.appClasses.has('layout-compact'), 'Narrow resize must switch app shell to layout-compact');
            const compactCellMatches = Array.from(harness.getMainHtml().matchAll(/<span class="outline-cell-val"[^>]*>([^<]+)<\/span>/g));
            const maxCompactLen = Math.max(...compactCellMatches.map(m => m[1].length));
            assert.ok(maxCompactLen < maxWideLen, `Compact viewport should shorten rendered cell text (${maxCompactLen} < ${maxWideLen})`);
            assert.ok(harness.getMainHtml().includes(`data-scenario-id="${selectedSc.id}"`), 'Resize must preserve selected row');

            // Failure paths: out-of-range page, NaN page, oversized page size must clamp safely without crashing
            harness.dispatchDocumentEvent('click', {
                target: makeFakeActionTarget({ 'data-action': 'outline-page', 'data-page': '99999' })
            });
            assert.ok(harness.getMainHtml().includes('Showing 51–80 of 80 rows'), 'Out-of-range page must clamp to last valid page');

            harness.dispatchDocumentEvent('click', {
                target: makeFakeActionTarget({ 'data-action': 'outline-page', 'data-page': 'not-a-number' })
            });
            assert.ok(harness.getMainHtml().includes('Showing 51–80 of 80 rows'), 'Malformed page value must not corrupt state');

            harness.dispatchDocumentEvent('change', {
                target: makeFakeActionTarget({ 'data-action': 'outline-page-size' }, { tagName: 'SELECT', value: '999999' })
            });
            assert.strictEqual((harness.getMainHtml().match(/<tr class="outline-row/g) || []).length, 30, 'Invalid oversized page size must be ignored');

            // Protocol validation accepts valid outlineSearch/outlineStatusFilter and rejects malformed ones
            const validUiMsg = validateInspectorMessage({
                protocolVersion: 1,
                type: 'syncUiState',
                uiState: { outlineSearch: 'token-10', outlineStatusFilter: 'failed' }
            });
            assert.ok(validUiMsg && validUiMsg.type === 'syncUiState');
            assert.strictEqual(
                validateInspectorMessage({
                    protocolVersion: 1,
                    type: 'syncUiState',
                    uiState: { outlineSearch: 'bad\x00value' }
                }),
                undefined
            );
            assert.strictEqual(
                validateInspectorMessage({
                    protocolVersion: 1,
                    type: 'syncUiState',
                    uiState: { outlineStatusFilter: 'bogus_status' }
                }),
                undefined
            );

            // Unload clears any pending resize timer cleanly
            harness.setInnerWidth(1100);
            harness.dispatchWindowEvent('resize');
            harness.dispatchWindowEvent('unload');
            harness.flushTimers();
            assert.ok(harness.appClasses.has('layout-compact'), 'Unload must clear pending debounced resize timer');
        } finally {
            store.dispose();
        }
    });

    test('Failures keyboard navigation focuses the newly selected row across pages and Output Drawer copy avoids HTML data-text duplication', () => {
        const store = buildLargeOutlineStore(60, { failEvery: 1 });
        try {
            const run = store.getSelectedRun()!;
            store.applyEvent({
                type: 'output_appended',
                runId: run.id,
                text: 'STREAM_OUTPUT_SENTINEL_LINE_1\n'
            });
            store.setShowOutput(true);
            // Select last failure on page 1 (index 49 -> 0-based 49 of 60)
            const row49 = run.scenarios[49];
            const row50 = run.scenarios[50];
            store.selectScenario(row49.id, 'failures');

            const snap = buildInspectorSnapshot(store, undefined, true);
            const harness = mountInspectorClientInSandbox(snap, 1280);

            // Output Drawer Copy button uses lazy data-copy-source instead of duplicating raw output in data-text
            const outHtml = harness.getOutputHtml();
            assert.ok(outHtml.includes('data-copy-source="execution-output"'), 'Output Drawer Copy button must use lazy data-copy-source');
            assert.strictEqual(outHtml.includes('data-text="STREAM_OUTPUT_SENTINEL_LINE_1'), false, 'Output Drawer must not duplicate raw output into data-text attribute');

            // Clicking lazy Copy button resolves live run.output
            const copyTarget = Object.assign(
                makeFakeActionTarget({
                    'data-action': 'copy-text',
                    'data-label': 'Execution output',
                    'data-copy-source': 'execution-output'
                }),
                { classList: { add: () => {}, remove: () => {} } }
            );
            harness.dispatchDocumentEvent('click', {
                target: copyTarget
            });
            const copyMsg = harness.postedToHost.filter(m => m.type === 'copyText').pop();
            assert.ok(copyMsg && typeof copyMsg.text === 'string' && copyMsg.text.includes('STREAM_OUTPUT_SENTINEL_LINE_1'));

            // ArrowDown from failure #50 (page 1) moves to failure #51 (page 2) and focuses its row key
            harness.focusedRowKeys.length = 0;
            let prevented = false;
            harness.dispatchDocumentEvent('keydown', {
                key: 'ArrowDown',
                target: { tagName: 'BUTTON', isContentEditable: false, closest: () => null },
                preventDefault: () => { prevented = true; }
            });
            assert.strictEqual(prevented, true);
            const lastSelect = harness.postedToHost.filter(m => m.type === 'selectScenario').pop();
            assert.strictEqual(lastSelect.scenarioId, row50.id);
            assert.strictEqual(
                harness.focusedRowKeys.pop(),
                row50.id,
                'Failures ArrowDown navigation must focus the newly selected failure row across page boundary'
            );
        } finally {
            store.dispose();
        }
    });
});
