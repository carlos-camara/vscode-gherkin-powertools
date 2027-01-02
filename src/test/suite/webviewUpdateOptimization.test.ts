import * as assert from 'assert';
import * as vm from 'vm';
import * as vscode from 'vscode';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    ExecutionInspectorController,
    InspectorHostMessage,
    LAZY_SCENARIO_DETAIL_THRESHOLD,
    buildInspectorSnapshot,
    getExecutionInspectorScript,
    validateInspectorHostMessage,
    validateInspectorMessage
} from '../../executionInspector/inspectorPanel';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';

interface MockWebviewPanelHarness {
    panel: vscode.WebviewPanel;
    postedMessages: InspectorHostMessage[];
    setVisible(visible: boolean, fireViewState?: boolean): void;
    setPostMessageBehavior(fn: (msg: unknown) => Thenable<boolean> | boolean): void;
    triggerDispose(): void;
    getHtml(): string;
}

function createMockWebviewPanel(): MockWebviewPanelHarness {
    const postedMessages: InspectorHostMessage[] = [];
    const onDidDisposeEmitter = new vscode.EventEmitter<void>();
    const onDidChangeViewStateEmitter = new vscode.EventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>();
    const onDidReceiveMessageEmitter = new vscode.EventEmitter<unknown>();

    let visible = true;
    let html = '';
    let postBehavior: (msg: unknown) => Thenable<boolean> | boolean = (msg) => {
        postedMessages.push(msg as InspectorHostMessage);
        return Promise.resolve(true);
    };

    const webview: vscode.Webview = {
        options: { enableScripts: true },
        get html() {
            return html;
        },
        set html(value: string) {
            html = value;
        },
        onDidReceiveMessage: onDidReceiveMessageEmitter.event,
        postMessage(message: unknown): Thenable<boolean> {
            return Promise.resolve(postBehavior(message));
        },
        asWebviewUri: (uri: vscode.Uri) => uri,
        cspSource: 'vscode-webview://test'
    };

    const panel = {
        viewType: 'gherkinExecutionInspector',
        title: 'Gherkin Execution Inspector',
        webview,
        options: { retainContextWhenHidden: true },
        viewColumn: vscode.ViewColumn.Active,
        get active() {
            return visible;
        },
        get visible() {
            return visible;
        },
        onDidDispose: onDidDisposeEmitter.event,
        onDidChangeViewState: onDidChangeViewStateEmitter.event,
        reveal: () => {
            visible = true;
        },
        dispose: () => {
            onDidDisposeEmitter.fire();
            onDidDisposeEmitter.dispose();
            onDidChangeViewStateEmitter.dispose();
            onDidReceiveMessageEmitter.dispose();
        }
    } as unknown as vscode.WebviewPanel;

    return {
        panel,
        postedMessages,
        setVisible(nextVisible: boolean, fireViewState = true) {
            visible = nextVisible;
            if (fireViewState) {
                onDidChangeViewStateEmitter.fire({ webviewPanel: panel });
            }
        },
        setPostMessageBehavior(fn) {
            postBehavior = fn;
        },
        triggerDispose() {
            panel.dispose();
        },
        getHtml() {
            return html;
        }
    };
}

function createStubDeps() {
    const fakeSymbolCache = {
        async getStepDefinitions() {
            return [];
        },
        async updateFile() {
            // no-op
        }
    } as any;
    const fakeRunner = {
        rerunTarget: async () => ({ executed: true }),
        debugTarget: async () => ({ executed: true })
    };
    return { fakeSymbolCache, fakeRunner };
}

function seedRunWithScenarios(store: ExecutionResultStore, runId: string, count: number, finish = false): void {
    store.applyEvent({
        type: 'run_started',
        runId,
        name: `Suite ${runId}`,
        framework: 'Behave',
        mode: 'run',
        workspaceId: 'file:///ws/perf',
        capabilities: BEHAVE_CAPABILITIES,
        totalSelected: count,
        timestamp: 10_000
    });
    for (let i = 0; i < count; i++) {
        const scId = `file:///ws/perf/f${i % 5}.feature#scenario:${(i + 1) * 3}`;
        store.applyEvent({
            type: 'scenario_enqueued',
            runId,
            scenario: {
                id: scId,
                featureId: `file:///ws/perf/f${i % 5}.feature`,
                featureName: `Feature ${i % 5}`,
                featureUri: `file:///ws/perf/f${i % 5}.feature`,
                scenarioId: scId,
                scenarioName: `Scenario ${i + 1}`,
                isOutlineExample: false,
                line: (i + 1) * 3
            }
        });
        store.applyEvent({
            type: 'scenario_started',
            runId,
            scenarioId: scId,
            timestamp: 10_000 + i * 10
        });
        store.applyEvent({
            type: 'step_started',
            runId,
            scenarioId: scId,
            stepId: `${scId}#step:0`,
            keyword: 'Given',
            text: `step ${i}`,
            timestamp: 10_000 + i * 10
        });
        store.applyEvent({
            type: 'step_finished',
            runId,
            scenarioId: scId,
            stepId: `${scId}#step:0`,
            keyword: 'Given',
            text: `step ${i}`,
            status: 'passed',
            durationMs: 5,
            endTime: 10_005 + i * 10
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId,
            scenarioId: scId,
            status: 'passed',
            durationMs: 5,
            endTime: 10_005 + i * 10
        });
    }
    if (finish) {
        store.applyEvent({
            type: 'run_finished',
            runId,
            timestamp: 10_000 + count * 10 + 50
        });
    }
}

async function delay(ms: number): Promise<void> {
    await new Promise(resolve => setTimeout(resolve, ms));
}

suite('Webview Snapshot & Rendering Update Optimization Test Suite', () => {
    test('Normal success case: incremental selection_patch and output_patch replace full snapshot rebuilds with smaller valid payloads', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const { fakeSymbolCache, fakeRunner } = createStubDeps();
        let sidebarVisible = true;
        const sidebarVisibilityEmitter = new vscode.EventEmitter<boolean>();

        const origCreate = vscode.window.createWebviewPanel;
        const harness = createMockWebviewPanel();
        (vscode.window as any).createWebviewPanel = () => harness.panel;

        const controller = new ExecutionInspectorController(
            store,
            fakeSymbolCache,
            fakeRunner,
            20,
            {
                isVisible: () => sidebarVisible,
                onDidChangeVisibility: sidebarVisibilityEmitter.event
            }
        );

        try {
            seedRunWithScenarios(store, 'run-inc-1', 60, false);
            controller.open({ tab: 'overview' });

            const fullSnapshotSize = Buffer.byteLength(
                JSON.stringify(buildInspectorSnapshot(store, undefined, true)),
                'utf8'
            );

            // Selection changes within the same run should send lightweight selection_patch messages
            store.selectTab('timeline');
            store.selectScenario('file:///ws/perf/f1.feature#scenario:6', 'timeline');
            store.setShowOutput(true);
            sidebarVisible = false;
            sidebarVisibilityEmitter.fire(false);

            assert.strictEqual(harness.postedMessages.length, 4, 'Expected 4 lightweight selection_patch messages');
            for (const msg of harness.postedMessages) {
                assert.strictEqual(msg.type, 'selection_patch');
                assert.ok(validateInspectorHostMessage(msg), 'Each selection_patch must satisfy host protocol validation');
                if (msg.type === 'selection_patch') {
                    assert.strictEqual(msg.selection.runId, 'run-inc-1', 'selection_patch must normalize runId identically to full snapshots');
                }
                const patchBytes = Buffer.byteLength(JSON.stringify(msg), 'utf8');
                assert.ok(
                    patchBytes * 10 < fullSnapshotSize,
                    `selection_patch (${patchBytes}B) should be >10x smaller than full snapshot (${fullSnapshotSize}B)`
                );
            }

            // Streaming output appends should coalesce into a single lightweight ANSI-stripped output_patch
            store.applyEvent({ type: 'output_appended', runId: 'run-inc-1', text: '\x1b[32mline 1\x1b[0m\n' });
            store.applyEvent({ type: 'output_appended', runId: 'run-inc-1', text: 'line 2\n' });
            store.applyEvent({ type: 'output_appended', runId: 'run-inc-1', text: '\x1b[31mline 3\x1b[0m\n' });
            await delay(55);

            const outputPatches = harness.postedMessages.filter(m => m.type === 'output_patch');
            assert.strictEqual(outputPatches.length, 1, '3 rapid output_appended events should coalesce into 1 output_patch');
            const outMsg = outputPatches[0];
            assert.ok(validateInspectorHostMessage(outMsg), 'output_patch must satisfy host protocol validation');
            if (outMsg.type === 'output_patch') {
                assert.strictEqual(outMsg.runId, 'run-inc-1');
                assert.strictEqual(outMsg.outputDelta, 'line 1\nline 2\nline 3\n', 'output_patch must strip ANSI escape codes consistently with full snapshots');
            }

            const metrics = controller.getUpdateMetrics();
            assert.strictEqual(metrics.selectionPatchesSent, 4);
            assert.strictEqual(metrics.outputPatchesSent, 1);
            assert.strictEqual(metrics.incrementalPatchesSent, 5);
            assert.strictEqual(metrics.fullSnapshotsSent, 0, 'No redundant full snapshot rebuild should have occurred');
            assert.ok(metrics.coalescedEvents >= 2);

            // Protocol validation rejects malformed incremental patches
            assert.strictEqual(
                validateInspectorHostMessage({ protocolVersion: 1, type: 'selection_patch', version: 0, selection: { tab: 'overview', showOutput: false } }),
                undefined
            );
            assert.strictEqual(
                validateInspectorHostMessage({ protocolVersion: 1, type: 'selection_patch', version: 2, selection: { tab: 'invalid', showOutput: false } }),
                undefined
            );
            assert.strictEqual(
                validateInspectorHostMessage({ protocolVersion: 1, type: 'output_patch', version: 2, runId: 'bad\nid', outputDelta: 'ok' }),
                undefined
            );
            assert.strictEqual(
                validateInspectorHostMessage({ protocolVersion: 1, type: 'output_patch', version: 2, runId: 'run-1', outputDelta: 'ok', extra: true }),
                undefined
            );
        } finally {
            (vscode.window as any).createWebviewPanel = origCreate;
            controller.dispose();
            sidebarVisibilityEmitter.dispose();
            store.dispose();
        }
    });

    test('Burst events coalesce into minimal snapshot posts with exact final consistency', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const { fakeSymbolCache, fakeRunner } = createStubDeps();

        const origCreate = vscode.window.createWebviewPanel;
        const harness = createMockWebviewPanel();
        (vscode.window as any).createWebviewPanel = () => harness.panel;

        const controller = new ExecutionInspectorController(store, fakeSymbolCache, fakeRunner, 30);

        try {
            controller.open({ tab: 'overview' });

            // Emit 250+ rapid store events synchronously inside a single burst
            seedRunWithScenarios(store, 'run-burst', 50, false);

            // run_started triggers at most 1 immediate leading snapshot (new run selected);
            // all 250 subsequent scenario/step events must stay coalesced behind the throttle timer
            assert.strictEqual(harness.postedMessages.length, 1, 'Only the initial run_started selection snapshot should be sent before throttle elapses');

            await delay(70);

            assert.strictEqual(harness.postedMessages.length, 2, '250+ burst events should coalesce into 1 trailing snapshot post');
            const finalMsg = harness.postedMessages[harness.postedMessages.length - 1];
            assert.strictEqual(finalMsg.type, 'snapshot');
            if (finalMsg.type === 'snapshot') {
                assert.strictEqual(finalMsg.payload.selectedRun?.id, 'run-burst');
                assert.strictEqual(finalMsg.payload.selectedRun?.scenarios.length, 50);
                assert.strictEqual(finalMsg.payload.selectedRun?.counts.passed, 50);
            }

            const metrics = controller.getUpdateMetrics();
            assert.strictEqual(metrics.fullSnapshotsSent, 2);
            assert.ok(metrics.coalescedEvents >= 200, `Expected >=200 coalesced events, got ${metrics.coalescedEvents}`);
        } finally {
            (vscode.window as any).createWebviewPanel = origCreate;
            controller.dispose();
            store.dispose();
        }
    });

    test('Final terminal run events flush immediately without waiting for throttle delay', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const { fakeSymbolCache, fakeRunner } = createStubDeps();

        const origCreate = vscode.window.createWebviewPanel;
        const harness = createMockWebviewPanel();
        (vscode.window as any).createWebviewPanel = () => harness.panel;

        // Deliberately huge throttle (5s) to prove terminal flush bypasses debounce wait
        const controller = new ExecutionInspectorController(store, fakeSymbolCache, fakeRunner, 5000);

        try {
            controller.open({ tab: 'overview' });
            seedRunWithScenarios(store, 'run-term-pass', 3, false);
            // Leading run_started selection snapshot sent once; all 15 non-terminal scenario/step events wait for the 5s throttle
            const countBeforeTerminal = harness.postedMessages.length;
            assert.strictEqual(countBeforeTerminal, 1, 'Non-terminal scenario/step updates should wait for throttle');

            // Terminal run_finished must flush synchronously right away without waiting 5s
            store.applyEvent({ type: 'run_finished', runId: 'run-term-pass', timestamp: 12_000 });
            assert.strictEqual(harness.postedMessages.length, countBeforeTerminal + 1, 'Terminal run_finished must flush immediately');
            const passSnap = harness.postedMessages[harness.postedMessages.length - 1];
            assert.strictEqual(passSnap.type, 'snapshot');
            if (passSnap.type === 'snapshot') {
                assert.strictEqual(passSnap.payload.selectedRun?.status, 'passed');
                assert.strictEqual(passSnap.payload.selectedRun?.isActive, false);
                assert.strictEqual(passSnap.payload.selectedRun?.counts.passed, 3);
            }

            // Terminal run_cancelled also flushes immediately
            store.applyEvent({
                type: 'run_started',
                runId: 'run-term-cancel',
                name: 'Cancel Suite',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/perf',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 13_000
            });
            const countBeforeCancel = harness.postedMessages.length;
            store.applyEvent({ type: 'run_cancelled', runId: 'run-term-cancel', timestamp: 13_100 });
            assert.strictEqual(harness.postedMessages.length, countBeforeCancel + 1, 'Terminal run_cancelled must flush immediately');
            const cancelSnap = harness.postedMessages[harness.postedMessages.length - 1];
            if (cancelSnap.type === 'snapshot') {
                assert.strictEqual(cancelSnap.payload.selectedRun?.id, 'run-term-cancel');
                assert.strictEqual(cancelSnap.payload.selectedRun?.status, 'cancelled');
            }

            assert.strictEqual(controller.getUpdateMetrics().terminalFlushes, 2);
        } finally {
            (vscode.window as any).createWebviewPanel = origCreate;
            controller.dispose();
            store.dispose();
        }
    });

    test('Hidden panel suppresses serialization/postMessage and resyncs accurately on reveal and reopen', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const { fakeSymbolCache, fakeRunner } = createStubDeps();

        const origCreate = vscode.window.createWebviewPanel;
        let activeHarness = createMockWebviewPanel();
        (vscode.window as any).createWebviewPanel = () => activeHarness.panel;

        const controller = new ExecutionInspectorController(store, fakeSymbolCache, fakeRunner, 15);

        try {
            controller.open({ tab: 'overview' });
            activeHarness.setVisible(false, true);

            // Emit a full run + selection change while panel is hidden
            seedRunWithScenarios(store, 'run-hidden', 15, true);
            store.selectTab('timeline');
            await delay(45);

            assert.strictEqual(activeHarness.postedMessages.length, 0, 'Hidden panel must receive 0 postMessage calls');
            assert.ok(controller.getUpdateMetrics().skippedWhileHidden > 0);

            // Reveal panel via view state change -> immediate authoritative full resync
            activeHarness.setVisible(true, true);
            assert.strictEqual(activeHarness.postedMessages.length, 1, 'Revealing hidden dirty panel must resync once');
            const resyncMsg = activeHarness.postedMessages[0];
            assert.strictEqual(resyncMsg.type, 'snapshot');
            if (resyncMsg.type === 'snapshot') {
                assert.strictEqual(resyncMsg.payload.selectedRun?.id, 'run-hidden');
                assert.strictEqual(resyncMsg.payload.selectedRun?.status, 'passed');
                assert.strictEqual(resyncMsg.payload.selectedRun?.counts.passed, 15);
                assert.strictEqual(resyncMsg.payload.selection.tab, 'timeline');
            }
            assert.strictEqual(controller.getUpdateMetrics().resyncsOnRevealOrReopen, 1);

            // Dispose panel, mutate store while closed, then reopen -> initial HTML & ready resync stay consistent
            activeHarness.triggerDispose();
            assert.strictEqual(controller.isOpen(), false);

            seedRunWithScenarios(store, 'run-after-close', 4, true);

            activeHarness = createMockWebviewPanel();
            controller.open({ tab: 'overview' });
            assert.ok(activeHarness.getHtml().includes('run-after-close'), 'Reopened panel HTML must embed latest run');

            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'ready' });
            assert.strictEqual(activeHarness.postedMessages.length, 1);
            const readySnap = activeHarness.postedMessages[0];
            assert.strictEqual(readySnap.type, 'snapshot');
            if (readySnap.type === 'snapshot') {
                assert.strictEqual(readySnap.payload.selectedRun?.id, 'run-after-close');
                assert.strictEqual(readySnap.payload.selectedRun?.counts.passed, 4);
            }
        } finally {
            (vscode.window as any).createWebviewPanel = origCreate;
            controller.dispose();
            store.dispose();
        }
    });

    test('Dropped postMessage deliveries (false return or rejection) recover cleanly without inconsistent state', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const { fakeSymbolCache, fakeRunner } = createStubDeps();

        const origCreate = vscode.window.createWebviewPanel;
        const harness = createMockWebviewPanel();
        (vscode.window as any).createWebviewPanel = () => harness.panel;

        const controller = new ExecutionInspectorController(store, fakeSymbolCache, fakeRunner, 20);

        try {
            seedRunWithScenarios(store, 'run-drop', 5, false);
            controller.open({ tab: 'overview' });

            // Attempt 1 resolves to false (dropped IPC); Attempt 2 succeeds (automatic retry resync)
            let attempts = 0;
            harness.setPostMessageBehavior((msg) => {
                attempts++;
                if (attempts === 1) {
                    return Promise.resolve(false);
                }
                harness.postedMessages.push(msg as InspectorHostMessage);
                return Promise.resolve(true);
            });

            // Trigger a lightweight selection_patch that gets dropped
            store.selectTab('timeline');
            await delay(65);

            assert.ok(controller.getUpdateMetrics().droppedDeliveries >= 1, 'Dropped delivery must be recorded');
            assert.strictEqual(harness.postedMessages.length, 1, 'Automatic retry must deliver a recovery full snapshot');
            const recovered = harness.postedMessages[0];
            assert.strictEqual(recovered.type, 'snapshot', 'Recovery after dropped patch must escalate to full snapshot');
            if (recovered.type === 'snapshot') {
                assert.strictEqual(recovered.payload.selection.tab, 'timeline');
                assert.strictEqual(recovered.payload.selectedRun?.id, 'run-drop');
            }

            // Now simulate a rejected postMessage promise followed by recovery on next event
            let rejectOnce = true;
            harness.setPostMessageBehavior((msg) => {
                if (rejectOnce) {
                    rejectOnce = false;
                    return Promise.reject(new Error('Simulated IPC rejection'));
                }
                harness.postedMessages.push(msg as InspectorHostMessage);
                return Promise.resolve(true);
            });

            store.applyEvent({ type: 'run_finished', runId: 'run-drop', timestamp: 15_000 });
            await delay(65);

            assert.ok(controller.getUpdateMetrics().droppedDeliveries >= 2);
            const lastMsg = harness.postedMessages[harness.postedMessages.length - 1];
            assert.strictEqual(lastMsg.type, 'snapshot');
            if (lastMsg.type === 'snapshot') {
                assert.strictEqual(lastMsg.payload.selectedRun?.status, 'passed');
                assert.strictEqual(lastMsg.payload.selectedRun?.isActive, false);
            }
        } finally {
            (vscode.window as any).createWebviewPanel = origCreate;
            controller.dispose();
            store.dispose();
        }
    });

    test('Client script avoids redundant DOM rebuilds, applies incremental patches, ignores stale versions, and preserves input focus/selection', () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        try {
            seedRunWithScenarios(store, 'run-dom', 5, false);
            store.applyEvent({ type: 'output_appended', runId: 'run-dom', text: 'initial line\n' });
            store.setShowOutput(true);
            const initialSnapshot = buildInspectorSnapshot(store, undefined, true);
            const clientScript = getExecutionInspectorScript(initialSnapshot);

            // Minimal synthetic DOM verifying slot innerHTML write counts, textContent appends, and focus restoration
            const domStats = {
                toolbarWrites: 0,
                mainWrites: 0,
                outputWrites: 0,
                focusRestores: 0,
                restoredSelection: null as [number, number] | null
            };

            const makeElement = (id: string, kind: 'slot' | 'input' | 'pre' | 'generic' = 'generic') => {
                let htmlVal = '';
                let textVal = '';
                const attrs = new Map<string, string>();
                const el: any = {
                    id,
                    scrollTop: 0,
                    scrollHeight: 100,
                    clientHeight: 100,
                    selectionStart: null as number | null,
                    selectionEnd: null as number | null,
                    get innerHTML() {
                        return htmlVal;
                    },
                    set innerHTML(v: string) {
                        htmlVal = v;
                        if (id === 'ei-toolbar-slot') { domStats.toolbarWrites++; }
                        if (id === 'ei-main-content') { domStats.mainWrites++; }
                        if (id === 'ei-output-slot') {
                            domStats.outputWrites++;
                            // Sync synthetic <pre class="output-pre"> textContent whenever output slot rebuilds
                            const match = v.match(/<pre class="output-pre">([\s\S]*?)<\/pre>/);
                            outputPre.textContent = match ? match[1] : '';
                        }
                    },
                    get textContent() {
                        return textVal;
                    },
                    set textContent(v: string) {
                        textVal = v;
                    },
                    getAttribute: (name: string) => attrs.get(name) ?? null,
                    setAttribute: (name: string, val: string) => { attrs.set(name, String(val)); },
                    contains: (child: unknown) => {
                        if (id === 'ei-main-slot' && child === searchInput) { return true; }
                        return child === el;
                    },
                    querySelector: (selector: string) => {
                        if (selector === '.output-pre') { return outputPre; }
                        if (selector === '[data-action="map-search"]') { return searchInput; }
                        if (selector === '[data-action="copy-text"][data-label="Execution output"]') { return copyBtn; }
                        return null;
                    },
                    querySelectorAll: () => [],
                    focus: () => {
                        documentMock.activeElement = el;
                        if (kind === 'input') {
                            domStats.focusRestores++;
                        }
                    },
                    setSelectionRange: (start: number, end: number) => {
                        el.selectionStart = start;
                        el.selectionEnd = end;
                        domStats.restoredSelection = [start, end];
                    },
                    classList: { add() {}, remove() {} }
                };
                if (kind === 'input') {
                    attrs.set('data-action', 'map-search');
                }
                return el;
            };

            const toolbarSlot = makeElement('ei-toolbar-slot', 'slot');
            const mainSlot = makeElement('ei-main-slot', 'slot');
            const mainContent = makeElement('ei-main-content', 'slot');
            const outputSlot = makeElement('ei-output-slot', 'slot');
            const outputPre = makeElement('output-pre', 'pre');
            const copyBtn = makeElement('copy-btn', 'generic');
            const searchInput = makeElement('map-search-input', 'input');
            const appEl = makeElement('app', 'generic');

            let slotsInitialized = false;
            const origAppSet = Object.getOwnPropertyDescriptor(appEl, 'innerHTML')!.set!;
            Object.defineProperty(appEl, 'innerHTML', {
                get: () => '',
                set: (v: string) => {
                    slotsInitialized = v.includes('ei-toolbar-slot');
                    origAppSet.call(appEl, v);
                }
            });

            const messageListeners: Array<(evt: { data: unknown }) => void> = [];
            const postedToHost: unknown[] = [];
            const documentMock: any = {
                activeElement: null,
                getElementById: (id: string) => {
                    if (id === 'app') { return appEl; }
                    if (!slotsInitialized) { return null; }
                    if (id === 'ei-toolbar-slot') { return toolbarSlot; }
                    if (id === 'ei-main-slot') { return mainSlot; }
                    if (id === 'ei-main-content') { return mainContent; }
                    if (id === 'ei-output-slot') { return outputSlot; }
                    return null;
                },
                querySelector: () => null,
                querySelectorAll: () => [],
                addEventListener: () => {}
            };

            const windowMock: any = {
                innerWidth: 1200,
                innerHeight: 800,
                addEventListener: (type: string, fn: (evt: { data: unknown }) => void) => {
                    if (type === 'message') {
                        messageListeners.push(fn);
                    }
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
            assert.strictEqual(domStats.toolbarWrites, 1);
            assert.strictEqual(domStats.mainWrites, 1);
            assert.strictEqual(domStats.outputWrites, 1);
            assert.ok(messageListeners.length === 1, 'Expected webview message listener');

            const dispatch = (data: unknown) => {
                for (const fn of messageListeners) {
                    fn({ data });
                }
            };

            // 1. Identical snapshot (no-op) must cause 0 DOM slot writes
            dispatch({ protocolVersion: 1, type: 'snapshot', version: 2, payload: JSON.parse(JSON.stringify(initialSnapshot)) });
            assert.strictEqual(domStats.toolbarWrites, 1, 'Identical snapshot must not rebuild toolbar');
            assert.strictEqual(domStats.mainWrites, 1, 'Identical snapshot must not rebuild main content');
            assert.strictEqual(domStats.outputWrites, 1, 'Identical snapshot must not rebuild output drawer');

            // 2. Sidebar-only selection_patch updates ONLY toolbar slot, preserving main & output DOM
            dispatch({
                protocolVersion: 1,
                type: 'selection_patch',
                version: 3,
                selection: { ...initialSnapshot.selection },
                isExecutionSidebarVisible: false
            });
            assert.strictEqual(domStats.toolbarWrites, 2, 'Sidebar toggle should update toolbar');
            assert.strictEqual(domStats.mainWrites, 1, 'Sidebar toggle must NOT rebuild main content');
            assert.strictEqual(domStats.outputWrites, 1, 'Sidebar toggle must NOT rebuild output drawer');

            // 3. output_patch appends directly to .output-pre without rebuilding ANY slot
            dispatch({
                protocolVersion: 1,
                type: 'output_patch',
                version: 4,
                runId: 'run-dom',
                outputDelta: 'streamed chunk\n'
            });
            assert.strictEqual(domStats.toolbarWrites, 2);
            assert.strictEqual(domStats.mainWrites, 1);
            assert.strictEqual(domStats.outputWrites, 1, 'Direct output_patch must append textContent without rebuilding output drawer');
            assert.ok(outputPre.textContent.includes('streamed chunk'), 'Output pre must contain appended chunk');

            // 4. Stale/out-of-order patch (version 2 < lastAppliedVersion 4) must be ignored
            dispatch({
                protocolVersion: 1,
                type: 'selection_patch',
                version: 2,
                selection: { ...initialSnapshot.selection, tab: 'failures' }
            });
            assert.strictEqual(domStats.mainWrites, 1, 'Out-of-order older version patch must be ignored');

            // 5. Focus and text selection range [2, 5] in search input survive a main-content update
            documentMock.activeElement = searchInput;
            searchInput.selectionStart = 2;
            searchInput.selectionEnd = 5;
            const changedSnapshot = JSON.parse(JSON.stringify(initialSnapshot));
            changedSnapshot.selectedRun.scenarios[0].scenarioName = 'Updated Scenario Name';
            dispatch({ protocolVersion: 1, type: 'snapshot', version: 5, payload: changedSnapshot });
            assert.strictEqual(domStats.mainWrites, 2, 'Changed main content should update main slot');
            assert.strictEqual(domStats.focusRestores, 1, 'Active search input focus must be restored');
            assert.deepStrictEqual(domStats.restoredSelection, [2, 5], 'Selection range [start, end] must be preserved');

            // 6. Changing scenario via selection_patch without stepId clears stale selectedStepId
            dispatch({
                protocolVersion: 1,
                type: 'selection_patch',
                version: 6,
                selection: {
                    runId: 'run-dom',
                    tab: 'timeline',
                    scenarioId: changedSnapshot.selectedRun.scenarios[0].id,
                    stepId: `${changedSnapshot.selectedRun.scenarios[0].id}#step:0`,
                    showOutput: true
                }
            });
            const postedBeforeSwitch = postedToHost.length;
            dispatch({
                protocolVersion: 1,
                type: 'selection_patch',
                version: 7,
                selection: {
                    runId: 'run-dom',
                    tab: 'timeline',
                    scenarioId: changedSnapshot.selectedRun.scenarios[1].id,
                    showOutput: true
                }
            });
            const lastUiSync = postedToHost
                .slice(postedBeforeSwitch)
                .reverse()
                .find((m: any) => m && m.type === 'syncUiState') as any;
            assert.ok(lastUiSync, 'Expected syncUiState after switching scenario');
            assert.notStrictEqual(
                lastUiSync.uiState.selectedStepId,
                `${changedSnapshot.selectedRun.scenarios[0].id}#step:0`,
                'Switching scenario without stepId must not retain previous scenario selectedStepId'
            );
            assert.strictEqual(
                lastUiSync.uiState.selectedStepId,
                `${changedSnapshot.selectedRun.scenarios[1].id}#step:0`,
                'Timeline should advance selectedStepId to the newly selected scenario step'
            );
        } finally {
            store.dispose();
        }
    });

    test('Large runs defer unselected scenario details and closed run output while keeping small runs eager and counts/clusters exact', () => {
        const smallStore = new ExecutionResultStore({ maxCompletedRuns: 3 });
        const largeStore = new ExecutionResultStore({ maxCompletedRuns: 3 });
        try {
            seedRunWithScenarios(smallStore, 'run-small-100', LAZY_SCENARIO_DETAIL_THRESHOLD, true);
            smallStore.applyEvent({ type: 'output_appended', runId: 'run-small-100', text: 'small run log\n' });
            const smallSnap = buildInspectorSnapshot(smallStore, undefined, true);
            assert.strictEqual(smallSnap.selectedRun?.scenarios.length, LAZY_SCENARIO_DETAIL_THRESHOLD);
            assert.ok(
                smallSnap.selectedRun!.scenarios.every(sc => sc.detailsDeferred !== true && sc.steps.length === 1),
                'Runs at or below LAZY_SCENARIO_DETAIL_THRESHOLD must stay eager with full steps'
            );
            assert.strictEqual(smallSnap.selectedRun?.outputDeferred, undefined);
            assert.ok(smallSnap.selectedRun?.output.includes('small run log'));

            // Seed a large run (> threshold) with failures, stack traces, and run/scenario output
            const largeCount = LAZY_SCENARIO_DETAIL_THRESHOLD + 200;
            const runId = 'run-large-lazy';
            largeStore.applyEvent({
                type: 'run_started',
                runId,
                name: 'Large Lazy Suite',
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws/perf',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: largeCount,
                timestamp: 20_000
            });
            for (let i = 0; i < largeCount; i++) {
                const scId = `file:///ws/perf/f${i % 10}.feature#scenario:${(i + 1) * 4}`;
                const isFail = i % 20 === 0;
                largeStore.applyEvent({
                    type: 'scenario_enqueued',
                    runId,
                    scenario: {
                        id: scId,
                        featureId: `file:///ws/perf/f${i % 10}.feature`,
                        featureName: `Feature ${i % 10}`,
                        featureUri: `file:///ws/perf/f${i % 10}.feature`,
                        scenarioId: scId,
                        scenarioName: `Scenario ${i + 1}`,
                        isOutlineExample: false,
                        tags: ['@regression'],
                        line: (i + 1) * 4
                    }
                });
                for (let s = 0; s < 3; s++) {
                    const failStep = isFail && s === 2;
                    largeStore.applyEvent({
                        type: 'step_finished',
                        runId,
                        scenarioId: scId,
                        stepId: `${scId}#step:${s}`,
                        index: s,
                        keyword: s === 0 ? 'Given' : (s === 1 ? 'When' : 'Then'),
                        text: `step ${s} for scenario ${i + 1} with payload ${'p'.repeat(40)}`,
                        status: failStep ? 'failed' : 'passed',
                        durationMs: 4,
                        error: failStep ? {
                            message: `AssertionError: mismatch on case ${i + 1} token=secret_val_${i}`,
                            exceptionType: 'AssertionError',
                            stackTrace: `Traceback (most recent call last):\n  File "/ws/perf/steps/s.py", line 42, in check\n    assert False\nAssertionError: mismatch on case ${i + 1}`
                        } : undefined,
                        endTime: 20_010 + i * 5 + s
                    });
                }
                largeStore.applyEvent({
                    type: 'output_appended',
                    runId,
                    scenarioId: scId,
                    text: `scenario log ${i} ${'L'.repeat(120)}\n`
                });
                largeStore.applyEvent({
                    type: 'scenario_finished',
                    runId,
                    scenarioId: scId,
                    status: isFail ? 'failed' : 'passed',
                    durationMs: 12,
                    endTime: 20_020 + i * 5
                });
            }
            largeStore.applyEvent({ type: 'run_finished', runId, timestamp: 25_000 });

            // Overview tab with output drawer closed defers unselected scenario steps/output and run output
            largeStore.selectTab('overview');
            largeStore.setShowOutput(false);
            const lazyOverviewSnap = buildInspectorSnapshot(largeStore, undefined, true);
            const detail = lazyOverviewSnap.selectedRun!;
            assert.strictEqual(detail.counts.total, largeCount);
            assert.strictEqual(detail.counts.failed, Math.ceil(largeCount / 20));
            assert.ok(detail.failureClusters.length > 0, 'Failure clusters must remain populated in deferred snapshots');
            assert.strictEqual(detail.outputDeferred, true, 'Closed Output Drawer must defer run.output on large runs');
            assert.strictEqual(detail.output, '');
            assert.strictEqual(detail.hasOutput, true);

            const deferredCount = detail.scenarios.filter(sc => sc.detailsDeferred === true).length;
            assert.strictEqual(deferredCount, largeCount, 'Unselected overview scenarios should all be deferred');
            const firstDeferredFail = detail.scenarios.find(sc => sc.status === 'failed')!;
            assert.strictEqual(firstDeferredFail.steps.length, 0);
            assert.strictEqual(firstDeferredFail.stepCount, 3);
            assert.deepStrictEqual(firstDeferredFail.stepCounts, { passed: 2, failed: 1, skipped: 0 });
            assert.ok(firstDeferredFail.failedStepSummary?.text.includes('step 2'));
            assert.ok(firstDeferredFail.error?.message.includes('AssertionError: mismatch on case 1'));
            assert.strictEqual(firstDeferredFail.error?.stackTrace, undefined, 'Deferred failures must omit full stackTrace until selected');
            assert.strictEqual(firstDeferredFail.output, '');
            assert.strictEqual(firstDeferredFail.hasOutput, true);

            // Opening on Failures tab hydrates the active failed scenario eagerly while keeping other scenarios compact
            largeStore.selectTab('failures');
            const lazyFailuresSnap = buildInspectorSnapshot(largeStore, undefined, true);
            const hydratedFail = lazyFailuresSnap.selectedRun!.scenarios.find(sc => sc.id === firstDeferredFail.id)!;
            assert.strictEqual(hydratedFail.detailsDeferred, false);
            assert.strictEqual(hydratedFail.steps.length, 3);
            assert.ok(hydratedFail.steps[2].error?.stackTrace?.includes('Traceback'));
            const otherDeferred = lazyFailuresSnap.selectedRun!.scenarios.filter(sc => sc.detailsDeferred === true);
            assert.strictEqual(otherDeferred.length, largeCount - 1);

            // Opening Output Drawer eagerly includes run.output without requiring an extra round-trip
            largeStore.setShowOutput(true);
            const openOutputSnap = buildInspectorSnapshot(largeStore, undefined, true);
            assert.strictEqual(openOutputSnap.selectedRun?.outputDeferred, undefined);
            assert.ok(openOutputSnap.selectedRun!.output.includes('scenario log 0'));
        } finally {
            smallStore.dispose();
            largeStore.dispose();
        }
    });

    test('On-demand scenario_detail_patch and run_output_patch hydrate details, redact secrets, validate protocol, and discard stale run/revision requests', async () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const { fakeSymbolCache, fakeRunner } = createStubDeps();
        const origCreate = vscode.window.createWebviewPanel;
        const harness = createMockWebviewPanel();
        (vscode.window as any).createWebviewPanel = () => harness.panel;

        const controller = new ExecutionInspectorController(store, fakeSymbolCache, fakeRunner, 20);
        try {
            const count = LAZY_SCENARIO_DETAIL_THRESHOLD + 40;
            seedRunWithScenarios(store, 'run-lazy-1', count, false);
            const targetSc = store.getRun('run-lazy-1')!.scenarios[15];
            store.applyEvent({
                type: 'output_appended',
                runId: 'run-lazy-1',
                scenarioId: targetSc.id,
                text: '\x1b[33mrun-1 log password=TopSecret999\x1b[0m\n'
            });
            store.applyEvent({ type: 'run_finished', runId: 'run-lazy-1', timestamp: 50_000 });

            controller.open({ tab: 'overview', showOutput: false });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'ready' });

            const readyMsg = harness.postedMessages[harness.postedMessages.length - 1];
            assert.strictEqual(readyMsg.type, 'snapshot');
            const activeRevision = readyMsg.type === 'snapshot' ? readyMsg.payload.revision : undefined;
            assert.ok(typeof activeRevision === 'number' && activeRevision >= 2, 'Snapshot must carry monotonic revision');

            // Protocol validation checks for new client and host messages
            assert.ok(validateInspectorMessage({
                protocolVersion: 1,
                type: 'requestScenarioDetail',
                runId: 'run-lazy-1',
                revision: activeRevision,
                scenarioId: targetSc.id
            }, { requireProtocolVersion: true }));
            assert.strictEqual(validateInspectorMessage({
                protocolVersion: 1,
                type: 'requestScenarioDetail',
                runId: 'run-lazy-1',
                revision: 0,
                scenarioId: targetSc.id
            }), undefined);
            assert.strictEqual(validateInspectorMessage({
                protocolVersion: 1,
                type: 'requestRunOutput',
                runId: 'run-lazy-1',
                revision: activeRevision,
                extra: true
            }), undefined);

            // 1. Valid requestScenarioDetail returns a validated, redacted scenario_detail_patch
            const countBeforeDetail = harness.postedMessages.length;
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'requestScenarioDetail',
                runId: 'run-lazy-1',
                revision: activeRevision!,
                scenarioId: targetSc.id
            });
            assert.strictEqual(harness.postedMessages.length, countBeforeDetail + 1);
            const detailPatch = harness.postedMessages[harness.postedMessages.length - 1];
            assert.strictEqual(detailPatch.type, 'scenario_detail_patch');
            assert.ok(validateInspectorHostMessage(detailPatch), 'scenario_detail_patch must pass host validation');
            if (detailPatch.type === 'scenario_detail_patch') {
                assert.strictEqual(detailPatch.runId, 'run-lazy-1');
                assert.strictEqual(detailPatch.revision, activeRevision);
                assert.strictEqual(detailPatch.scenario.id, targetSc.id);
                assert.strictEqual(detailPatch.scenario.detailsDeferred, false);
                assert.strictEqual(detailPatch.scenario.steps.length, 1);
                assert.ok(!detailPatch.scenario.output.includes('TopSecret999'), 'Hydrated scenario output must redact secrets');
                assert.ok(!detailPatch.scenario.output.includes('\x1b['), 'Hydrated scenario output must strip ANSI codes');
            }

            // 2. Valid requestRunOutput returns a validated, redacted run_output_patch
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'requestRunOutput',
                runId: 'run-lazy-1',
                revision: activeRevision!
            });
            const outPatch = harness.postedMessages[harness.postedMessages.length - 1];
            assert.strictEqual(outPatch.type, 'run_output_patch');
            assert.ok(validateInspectorHostMessage(outPatch), 'run_output_patch must pass host validation');
            if (outPatch.type === 'run_output_patch') {
                assert.strictEqual(outPatch.runId, 'run-lazy-1');
                assert.strictEqual(outPatch.revision, activeRevision);
                assert.ok(!outPatch.output.includes('TopSecret999'), 'Hydrated run output must redact secrets');
                assert.ok(outPatch.output.includes('run-1 log'));
            }
            assert.strictEqual(controller.getUpdateMetrics().detailPatchesSent, 2);

            // 3. Stale revision and wrong runId requests are strictly ignored on the host
            const countBeforeStale = harness.postedMessages.length;
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'requestScenarioDetail',
                runId: 'run-lazy-1',
                revision: activeRevision! - 1,
                scenarioId: targetSc.id
            });
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'requestRunOutput',
                runId: 'run-lazy-other',
                revision: activeRevision!
            });
            assert.strictEqual(harness.postedMessages.length, countBeforeStale, 'Stale detail requests must not post messages');
            assert.strictEqual(controller.getUpdateMetrics().staleDetailRequestsIgnored, 2);

            // 4. Switching runs advances revision and discards requests for the previous run
            seedRunWithScenarios(store, 'run-lazy-2', count, true);
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'selectRun', runId: 'run-lazy-2' });
            const countAfterSwitch = harness.postedMessages.length;
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'requestScenarioDetail',
                runId: 'run-lazy-1',
                revision: activeRevision!,
                scenarioId: targetSc.id
            });
            assert.strictEqual(harness.postedMessages.length, countAfterSwitch, 'Late detail request from previous run must be discarded');
            assert.strictEqual(controller.getUpdateMetrics().staleDetailRequestsIgnored, 3);
        } finally {
            (vscode.window as any).createWebviewPanel = origCreate;
            controller.dispose();
            store.dispose();
        }
    });

    test('Client webview requests deferred scenario/output details on demand and discards late responses after run switch or resync', () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        try {
            const count = LAZY_SCENARIO_DETAIL_THRESHOLD + 25;
            seedRunWithScenarios(store, 'run-client-1', count, true);
            store.applyEvent({ type: 'output_appended', runId: 'run-client-1', text: 'CLIENT_FULL_RUN_LOG\n' });
            store.selectTab('overview');
            store.setShowOutput(false);

            const initialSnap = buildInspectorSnapshot(store, undefined, true, undefined, Date.now(), undefined, 1);
            const targetSc = initialSnap.selectedRun!.scenarios[10];
            assert.strictEqual(targetSc.detailsDeferred, true);
            assert.strictEqual(initialSnap.selectedRun!.outputDeferred, true);

            const clientScript = getExecutionInspectorScript(initialSnap);
            let mainHtml = '';
            let outputHtml = '';
            let slotsReady = false;
            const makeEl = (id: string) => ({
                id,
                scrollTop: 0,
                scrollHeight: 100,
                clientHeight: 100,
                get innerHTML() {
                    if (id === 'ei-main-content') { return mainHtml; }
                    if (id === 'ei-output-slot') { return outputHtml; }
                    return '';
                },
                set innerHTML(v: string) {
                    if (id === 'app') { slotsReady = v.includes('ei-toolbar-slot'); }
                    if (id === 'ei-main-content') { mainHtml = v; }
                    if (id === 'ei-output-slot') { outputHtml = v; }
                },
                textContent: '',
                getAttribute: () => null,
                setAttribute: () => {},
                removeAttribute: () => {},
                contains: () => false,
                querySelector: () => null,
                querySelectorAll: () => [],
                focus: () => {},
                classList: { add() {}, remove() {}, contains: () => false }
            });
            const els = new Map<string, any>([
                ['app', makeEl('app')],
                ['ei-toolbar-slot', makeEl('ei-toolbar-slot')],
                ['ei-main-slot', makeEl('ei-main-slot')],
                ['ei-main-content', makeEl('ei-main-content')],
                ['ei-output-slot', makeEl('ei-output-slot')]
            ]);
            const messageListeners: Array<(evt: { data: unknown }) => void> = [];
            const postedToHost: any[] = [];
            const sandbox = {
                acquireVsCodeApi: () => ({ postMessage: (m: unknown) => postedToHost.push(m) }),
                document: {
                    activeElement: null,
                    getElementById: (id: string) => (id === 'app' || slotsReady ? els.get(id) ?? null : null),
                    querySelector: () => null,
                    querySelectorAll: () => [],
                    addEventListener: () => {}
                },
                window: {
                    innerWidth: 1200,
                    innerHeight: 800,
                    addEventListener: (type: string, fn: (evt: { data: unknown }) => void) => {
                        if (type === 'message') { messageListeners.push(fn); }
                    }
                },
                setInterval: () => 1,
                clearInterval: () => {},
                setTimeout: (fn: () => void) => { fn(); return 1; },
                clearTimeout: () => {},
                Date, Math, Number, String, Boolean, Array, Object, Set, Map, JSON, RegExp, parseInt, decodeURIComponent
            };

            vm.runInNewContext(clientScript, sandbox);
            const dispatch = (data: unknown) => {
                for (const fn of messageListeners) { fn({ data }); }
            };

            // 1. Selecting a deferred scenario in Timeline triggers requestScenarioDetail with runId + revision + scenarioId
            dispatch({
                protocolVersion: 1,
                type: 'selection_patch',
                version: 2,
                selection: {
                    runId: 'run-client-1',
                    tab: 'timeline',
                    scenarioId: targetSc.id,
                    showOutput: false
                }
            });
            assert.ok(mainHtml.includes('Loading step timeline...'), 'Deferred timeline scenario must show loading state until hydrated');
            const reqDetail = postedToHost.find(m => m.type === 'requestScenarioDetail');
            assert.deepStrictEqual(JSON.parse(JSON.stringify(reqDetail)), {
                protocolVersion: 1,
                type: 'requestScenarioDetail',
                runId: 'run-client-1',
                revision: 1,
                scenarioId: targetSc.id
            });

            // 2. Late response from a wrong runId or stale revision is ignored without hydrating
            const hydratedScenarioPayload = {
                ...targetSc,
                detailsDeferred: false,
                steps: [{
                    id: `${targetSc.id}#step:0`,
                    index: 0,
                    keyword: 'Given',
                    text: 'HYDRATED_STEP_SENTINEL',
                    status: 'passed',
                    durationMs: 7
                }]
            };
            dispatch({
                protocolVersion: 1,
                type: 'scenario_detail_patch',
                version: 3,
                runId: 'run-other',
                revision: 1,
                scenario: hydratedScenarioPayload
            });
            assert.ok(!mainHtml.includes('HYDRATED_STEP_SENTINEL'), 'Response for another runId must be discarded');

            dispatch({
                protocolVersion: 1,
                type: 'scenario_detail_patch',
                version: 4,
                runId: 'run-client-1',
                revision: 99,
                scenario: hydratedScenarioPayload
            });
            assert.ok(!mainHtml.includes('HYDRATED_STEP_SENTINEL'), 'Response for mismatched revision must be discarded');

            // 3. Matching (runId, revision) response hydrates steps and replaces loading state
            dispatch({
                protocolVersion: 1,
                type: 'scenario_detail_patch',
                version: 5,
                runId: 'run-client-1',
                revision: 1,
                scenario: hydratedScenarioPayload
            });
            assert.ok(mainHtml.includes('HYDRATED_STEP_SENTINEL'), 'Valid scenario_detail_patch must render hydrated steps');

            // 4. Opening Output Drawer requests run output; stale run_output_patch is rejected, matching one hydrates
            dispatch({
                protocolVersion: 1,
                type: 'selection_patch',
                version: 6,
                selection: {
                    runId: 'run-client-1',
                    tab: 'timeline',
                    scenarioId: targetSc.id,
                    showOutput: true
                }
            });
            assert.ok(outputHtml.includes('Loading execution output...'));
            const reqOut = postedToHost.find(m => m.type === 'requestRunOutput');
            assert.deepStrictEqual(JSON.parse(JSON.stringify(reqOut)), {
                protocolVersion: 1,
                type: 'requestRunOutput',
                runId: 'run-client-1',
                revision: 1
            });

            dispatch({
                protocolVersion: 1,
                type: 'run_output_patch',
                version: 7,
                runId: 'run-client-1',
                revision: 2,
                output: 'STALE_OUTPUT_SHOULD_NOT_RENDER'
            });
            assert.ok(!outputHtml.includes('STALE_OUTPUT_SHOULD_NOT_RENDER'));

            dispatch({
                protocolVersion: 1,
                type: 'run_output_patch',
                version: 8,
                runId: 'run-client-1',
                revision: 1,
                output: 'CLIENT_FULL_RUN_LOG\n'
            });
            assert.ok(outputHtml.includes('CLIENT_FULL_RUN_LOG'));
        } finally {
            store.dispose();
        }
    });
});
