#!/usr/bin/env node
'use strict';

/**
 * Repeatable GC-stabilized memory recovery benchmark for repeated executions,
 * Execution Inspector panel open/close cycles, cancel loops, huge logs, and
 * workspace folder removal.
 *
 * Usage:
 *   npm run bench:memory
 *   node --expose-gc scripts/benchmark-memory-recovery.js [--json]
 */

const Module = require('module');
const os = require('os');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

function makeUri(fsPath) {
    const normalized = fsPath.replace(/\\/g, '/');
    const uriPath = normalized.startsWith('/') ? normalized : `/${normalized}`;
    const str = `file://${uriPath}`;
    return {
        scheme: 'file',
        authority: '',
        path: uriPath,
        fsPath,
        query: '',
        fragment: '',
        toString: () => str
    };
}

function createVscodeShim() {
    const tracker = {
        activePanelListeners: 0,
        activeTreeListeners: 0,
        panelsCreated: 0,
        panelsDisposed: 0,
        lastPanel: null
    };

    class EventEmitter {
        constructor() {
            this._listeners = new Set();
            this.event = (listener) => {
                this._listeners.add(listener);
                return {
                    dispose: () => {
                        this._listeners.delete(listener);
                    }
                };
            };
        }
        fire(data) {
            for (const l of Array.from(this._listeners)) {
                l(data);
            }
        }
        dispose() {
            this._listeners.clear();
        }
    }

    class ThemeIcon {
        constructor(id, color) {
            this.id = id;
            this.color = color;
        }
    }
    class ThemeColor {
        constructor(id) {
            this.id = id;
        }
    }
    class MarkdownString {
        constructor(value = '') {
            this.value = value;
        }
    }
    class TreeItem {
        constructor(label, collapsibleState) {
            this.label = label;
            this.collapsibleState = collapsibleState;
        }
    }

    class Uri {
        constructor(props) {
            Object.assign(this, props);
        }
        toString() {
            return this._str;
        }
        static file(fsPath) {
            const raw = makeUri(fsPath);
            return new Uri({ ...raw, _str: raw.toString() });
        }
        static parse(s) {
            if (s.startsWith('file://')) {
                const p = decodeURIComponent(s.replace(/^file:\/\/\//, '').replace(/^file:\/\//, ''));
                return Uri.file(p);
            }
            return new Uri({
                scheme: s.split(':')[0] || 'file',
                authority: '',
                path: s,
                fsPath: s,
                query: '',
                fragment: '',
                _str: s
            });
        }
    }

    const shim = {
        Uri,
        EventEmitter,
        ThemeIcon,
        ThemeColor,
        MarkdownString,
        TreeItem,
        TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
        ViewColumn: { Active: -1, Beside: -2, One: 1 },
        window: {
            createWebviewPanel: () => {
                tracker.panelsCreated++;
                const disposeEmitter = new EventEmitter();
                const viewStateEmitter = new EventEmitter();
                const messageEmitter = new EventEmitter();
                let isDisposed = false;

                const wrapEvent = (emitter) => (listener) => {
                    tracker.activePanelListeners++;
                    const sub = emitter.event(listener);
                    let removed = false;
                    return {
                        dispose: () => {
                            if (!removed) {
                                removed = true;
                                tracker.activePanelListeners--;
                                sub.dispose();
                            }
                        }
                    };
                };

                const panel = {
                    visible: true,
                    active: true,
                    viewColumn: 1,
                    webview: {
                        html: '',
                        cspSource: 'vscode-resource:',
                        postMessage: async () => !isDisposed,
                        onDidReceiveMessage: wrapEvent(messageEmitter)
                    },
                    onDidDispose: wrapEvent(disposeEmitter),
                    onDidChangeViewState: wrapEvent(viewStateEmitter),
                    reveal() {},
                    dispose() {
                        if (isDisposed) {
                            return;
                        }
                        isDisposed = true;
                        tracker.panelsDisposed++;
                        disposeEmitter.fire();
                        disposeEmitter.dispose();
                        viewStateEmitter.dispose();
                        messageEmitter.dispose();
                        panel.webview.html = '';
                    }
                };
                tracker.lastPanel = panel;
                return panel;
            },
            createTreeView: () => {
                const visEmitter = new EventEmitter();
                return {
                    visible: false,
                    badge: undefined,
                    onDidChangeVisibility: (listener) => {
                        tracker.activeTreeListeners++;
                        const sub = visEmitter.event(listener);
                        let removed = false;
                        return {
                            dispose: () => {
                                if (!removed) {
                                    removed = true;
                                    tracker.activeTreeListeners--;
                                    sub.dispose();
                                }
                            }
                        };
                    },
                    dispose() {
                        visEmitter.dispose();
                    }
                };
            },
            showInformationMessage: async () => undefined,
            showWarningMessage: async () => undefined,
            showErrorMessage: async () => undefined,
            createOutputChannel: () => ({
                appendLine: () => {},
                append: () => {},
                clear: () => {},
                show: () => {},
                dispose: () => {}
            })
        },
        workspace: {
            isTrusted: true,
            workspaceFolders: [],
            textDocuments: [],
            getConfiguration: () => ({ get: (_k, d) => d }),
            asRelativePath: (u) => (typeof u === 'string' ? u : u.fsPath)
        },
        env: {
            clipboard: { writeText: async () => {} }
        }
    };

    return { shim, tracker };
}

function forceGcAndSampleHeapMB() {
    if (typeof global.gc === 'function') {
        global.gc();
        global.gc();
        global.gc();
    }
    return Number((process.memoryUsage().heapUsed / (1024 * 1024)).toFixed(2));
}

function runSyntheticExecution(store, runId, workspaceId, scenarioCount, stepsPerScenario, logChunkSize, cancelRun) {
    const startTime = Date.now();
    const featureUri = `${workspaceId}/features/suite.feature`;
    store.applyEvent({
        type: 'run_started',
        runId,
        name: `Run ${runId}`,
        framework: 'behave',
        mode: 'run',
        workspaceId,
        workspaceName: path.basename(workspaceId),
        capabilities: {
            stepStatus: true,
            stepTiming: true,
            stepImplementation: true,
            scenarioTiming: true,
            outlineExamples: true,
            outputStreaming: true,
            debug: true,
            rerunTarget: true,
            rerunFailed: true
        },
        totalSelected: scenarioCount,
        timestamp: startTime
    });

    const chunk = logChunkSize > 0 ? 'X'.repeat(logChunkSize) + '\n' : '';
    for (let s = 0; s < scenarioCount; s++) {
        const scenarioId = `${runId}:sc:${s}`;
        store.applyEvent({
            type: 'scenario_started',
            runId,
            scenarioId,
            testItemId: `${featureUri}::sc_${s}`,
            featureId: featureUri,
            featureName: 'Memory Audit Feature',
            featureUri,
            scenarioName: `Scenario ${s}`,
            isOutlineExample: false,
            line: 3 + s * 6,
            timestamp: startTime + s * 5
        });

        for (let k = 0; k < stepsPerScenario; k++) {
            const stepId = `${scenarioId}:st:${k}`;
            const stepText = `step ${k} executes in scenario ${s}`;
            store.applyEvent({
                type: 'step_started',
                runId,
                scenarioId,
                stepId,
                index: k,
                keyword: k === 0 ? 'Given' : 'Then',
                text: stepText,
                location: { uri: featureUri, line: 4 + s * 6 + k },
                timestamp: startTime + s * 5 + k
            });

            if (chunk.length > 0) {
                store.applyEvent({
                    type: 'output_appended',
                    runId,
                    scenarioId,
                    text: chunk
                });
            }

            if (cancelRun && s === 1 && k === 1) {
                store.applyEvent({
                    type: 'run_cancelled',
                    runId,
                    timestamp: startTime + s * 5 + k + 1
                });
                // Emit a late post-cancel event to exercise lateDiagnostics retention bounds
                store.applyEvent({
                    type: 'step_finished',
                    runId,
                    scenarioId,
                    stepId,
                    index: k,
                    keyword: 'Then',
                    text: stepText,
                    status: 'failed',
                    durationMs: 2,
                    endTime: startTime + s * 5 + k + 2
                });
                return;
            }

            store.applyEvent({
                type: 'step_finished',
                runId,
                scenarioId,
                stepId,
                index: k,
                keyword: k === 0 ? 'Given' : 'Then',
                text: stepText,
                status: s % 10 === 0 && k === stepsPerScenario - 1 ? 'failed' : 'passed',
                durationMs: 2 + k,
                output: logChunkSize > 0 ? chunk.slice(0, Math.min(chunk.length, 4096)) : undefined,
                error: s % 10 === 0 && k === stepsPerScenario - 1
                    ? { message: `Assertion failed at scenario ${s}`, exceptionType: 'AssertionError' }
                    : undefined,
                endTime: startTime + s * 5 + k + 1
            });
        }

        store.applyEvent({
            type: 'scenario_finished',
            runId,
            scenarioId,
            status: s % 10 === 0 ? 'failed' : 'passed',
            durationMs: 12,
            endTime: startTime + s * 5 + stepsPerScenario + 1
        });
    }

    store.applyEvent({
        type: 'run_finished',
        runId,
        status: 'failed',
        timestamp: startTime + scenarioCount * 6
    });
}

function runSyntheticPytestOutlineExecution(store, runId, workspaceId, rowCount, logChunkSize) {
    const startTime = Date.now();
    const featureUri = `${workspaceId}/features/large_outline.feature`;
    store.applyEvent({
        type: 'run_started',
        runId,
        name: `pytest-bdd Outline ${runId}`,
        framework: 'pytest-bdd',
        mode: 'run',
        workspaceId,
        workspaceName: path.basename(workspaceId),
        capabilities: {
            stepStatus: true,
            stepDurations: true,
            stepTimestamps: false,
            hookDurations: true,
            structuredAssertionDiff: false,
            executionLogs: true,
            stepOutput: false,
            sourceNavigation: true,
            debugging: true,
            outlineExampleGranularity: true
        },
        totalSelected: rowCount,
        timestamp: startTime
    });

    const chunk = logChunkSize > 0 ? 'P'.repeat(logChunkSize) + '\n' : '';
    const batch = [];
    for (let r = 0; r < rowCount; r++) {
        const scenarioId = `${featureUri}#scenario:${10 + r}`;
        const runtimeNodeId = `tests/test_outline.py::test_large_outline[tier_${r % 4}-row_${r}]`;
        batch.push({
            type: 'scenario_enqueued',
            runId,
            scenario: {
                id: scenarioId,
                testItemId: scenarioId,
                featureId: featureUri,
                featureName: 'Large pytest-bdd Outline',
                featureUri,
                scenarioId: `${featureUri}#scenario:3`,
                scenarioName: 'Evaluate tiered pricing',
                exampleId: scenarioId,
                exampleGroup: `Examples: Block ${(r % 2) + 1}`,
                exampleGroupIndex: r % 2,
                exampleGroupLine: r % 2 === 0 ? 8 : 520,
                exampleRowIndex: r,
                exampleLabel: `tier_${r % 4} | ${r}`,
                exampleRowValues: `tier=tier_${r % 4} | amount=${r}`,
                exampleColumns: ['tier', 'amount'],
                exampleValues: [`tier_${r % 4}`, String(r)],
                isOutlineExample: true,
                runtimeNodeId,
                customParameterId: `tier_${r % 4}-row_${r}`,
                bindingName: 'test_large_outline',
                line: 10 + r
            }
        });
        batch.push({
            type: 'scenario_started',
            runId,
            scenarioId,
            runtimeNodeId,
            timestamp: startTime + r * 2
        });
        batch.push({
            type: 'step_finished',
            runId,
            scenarioId,
            stepId: `${scenarioId}#step:0`,
            index: 0,
            keyword: 'Given',
            text: `tier tier_${r % 4} with amount ${r}`,
            status: r % 50 === 0 ? 'failed' : 'passed',
            durationMs: 2,
            timingSource: 'framework',
            endTime: startTime + r * 2 + 1,
            error: r % 50 === 0 ? { message: `AssertionError: unexpected amount ${r}`, exceptionType: 'AssertionError' } : undefined
        });
        if (chunk.length > 0 && r % 5 === 0) {
            batch.push({
                type: 'output_appended',
                runId,
                scenarioId,
                text: chunk
            });
        }
        batch.push({
            type: 'scenario_finished',
            runId,
            scenarioId,
            status: r % 50 === 0 ? 'failed' : 'passed',
            durationMs: 3,
            timingSource: 'framework',
            endTime: startTime + r * 2 + 2
        });
    }
    store.updateActiveEventOverhead(runId, rowCount * 128);
    store.applyEventBatch(batch);
    store.applyEvent({
        type: 'run_finished',
        runId,
        status: 'failed',
        timestamp: startTime + rowCount * 2 + 10
    });
}

async function main() {
    const jsonOnly = process.argv.includes('--json');
    const origLoad = Module._load;
    const { shim, tracker } = createVscodeShim();
    Module._load = function (request) {
        if (request === 'vscode') {
            return shim;
        }
        return origLoad.apply(this, arguments);
    };

    try {
        const { ExecutionResultStore } = require(path.join(ROOT, 'out', 'executionInspector', 'store.js'));
        const { ExecutionInspectorController } = require(path.join(ROOT, 'out', 'executionInspector', 'webview', 'controller.js'));
        const { GherkinExecutionSidebar } = require(path.join(ROOT, 'out', 'executionInspector', 'sidebarProvider.js'));

        const mockSymbolCache = { getStepDefinitions: async () => [] };
        const mockRunner = {
            rerunTarget: async () => ({ executed: true }),
            rerunTargets: async () => ({ executed: true }),
            debugTarget: async () => ({ executed: true }),
            rerunRun: async () => ({ executed: true })
        };

        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const sidebar = new GherkinExecutionSidebar(store, 20);
        const controller = new ExecutionInspectorController(store, mockSymbolCache, mockRunner, 20, sidebar);

        const scenarios = [];
        const wsA = 'file:///bench/workspace-a';
        const wsB = 'file:///bench/workspace-b';

        // ------------------------------------------------------------------
        // Scenario 1: Repeated Execution + Panel Open/Close Cycles (40 cycles)
        // ------------------------------------------------------------------
        for (let i = 0; i < 5; i++) {
            runSyntheticExecution(store, `warmup-${i}`, wsA, 25, 4, 256, false);
            controller.open({ tab: 'overview' });
            tracker.lastPanel.dispose();
            tracker.lastPanel = null;
        }
        const steadyStartMB = forceGcAndSampleHeapMB();
        for (let i = 0; i < 35; i++) {
            runSyntheticExecution(store, `cycle-${i}`, wsA, 25, 4, 256, false);
            controller.open({ tab: i % 2 === 0 ? 'overview' : 'timeline' });
            tracker.lastPanel.dispose();
            tracker.lastPanel = null;
        }
        const steadyEndMB = forceGcAndSampleHeapMB();
        const afterCyclesStore = store.getInternalResourceCounts();
        const afterCyclesCtrl = controller.getLifecycleResourceCounts();
        const cyclesBudget = store.getMemoryBudgetSnapshot();

        scenarios.push({
            name: 'Repeated execution + open/close (40 cycles)',
            warmupHeapMB: steadyStartMB,
            stabilizedHeapMB: steadyEndMB,
            heapDeltaMB: Number((steadyEndMB - steadyStartMB).toFixed(2)),
            retainedRuns: afterCyclesStore.runsById,
            retainedBytesKB: Number((cyclesBudget.retainedBytes / 1024).toFixed(1)),
            retainedRecords: cyclesBudget.retainedRecords,
            evictedRuns: cyclesBudget.evictedCompletedRuns,
            activePanelListeners: tracker.activePanelListeners,
            panelDisposables: afterCyclesCtrl.panelDisposables,
            withinBudget:
                afterCyclesStore.runsById <= 5 &&
                cyclesBudget.retainedBytes <= cyclesBudget.maxTotalRetainedBytes &&
                tracker.activePanelListeners === 0 &&
                afterCyclesCtrl.panelDisposables === 0
        });

        // ------------------------------------------------------------------
        // Scenario 2: Cancel Loops (40 repeated cancellations)
        // ------------------------------------------------------------------
        const cancelStartMB = forceGcAndSampleHeapMB();
        for (let i = 0; i < 40; i++) {
            runSyntheticExecution(store, `cancel-${i}`, wsA, 10, 3, 512, true);
            if (i % 4 === 0) {
                controller.open({ tab: 'failures' });
                tracker.lastPanel.dispose();
                tracker.lastPanel = null;
            }
        }
        const cancelEndMB = forceGcAndSampleHeapMB();
        const cancelStore = store.getInternalResourceCounts();
        const cancelBudget = store.getMemoryBudgetSnapshot();

        scenarios.push({
            name: 'Cancel loops (40 repeated cancellations)',
            warmupHeapMB: cancelStartMB,
            stabilizedHeapMB: cancelEndMB,
            heapDeltaMB: Number((cancelEndMB - cancelStartMB).toFixed(2)),
            retainedRuns: cancelStore.runsById,
            retainedBytesKB: Number((cancelBudget.retainedBytes / 1024).toFixed(1)),
            retainedRecords: cancelBudget.retainedRecords,
            evictedRuns: cancelBudget.evictedCompletedRuns,
            activePanelListeners: tracker.activePanelListeners,
            panelDisposables: controller.getLifecycleResourceCounts().panelDisposables,
            withinBudget:
                cancelStore.runsById <= 5 &&
                cancelStore.scenarioIndexByRun === cancelStore.runsById &&
                cancelStore.scenarioByTestItemId === cancelStore.runsById &&
                cancelBudget.retainedBytes <= cancelBudget.maxTotalRetainedBytes &&
                tracker.activePanelListeners === 0
        });

        // ------------------------------------------------------------------
        // Scenario 3: Huge Logs Pressure (25 runs x ~3 MB each = ~75 MB input)
        // ------------------------------------------------------------------
        const hugeStartMB = forceGcAndSampleHeapMB();
        for (let i = 0; i < 25; i++) {
            runSyntheticExecution(store, `huge-${i}`, wsA, 12, 4, 65_536, false);
        }
        const hugeEndMB = forceGcAndSampleHeapMB();
        const hugeBudget = store.getMemoryBudgetSnapshot();
        const hugeStore = store.getInternalResourceCounts();

        scenarios.push({
            name: 'Huge logs (~75 MB total across 25 runs)',
            warmupHeapMB: hugeStartMB,
            stabilizedHeapMB: hugeEndMB,
            heapDeltaMB: Number((hugeEndMB - hugeStartMB).toFixed(2)),
            retainedRuns: hugeStore.runsById,
            retainedBytesKB: Number((hugeBudget.retainedBytes / 1024).toFixed(1)),
            retainedRecords: hugeBudget.retainedRecords,
            evictedRuns: hugeBudget.evictedCompletedRuns,
            activePanelListeners: tracker.activePanelListeners,
            panelDisposables: controller.getLifecycleResourceCounts().panelDisposables,
            withinBudget:
                hugeStore.runsById <= 5 &&
                hugeBudget.retainedBytes <= hugeBudget.maxTotalRetainedBytes &&
                hugeBudget.retainedRecords <= hugeBudget.maxTotalRetainedRecords &&
                tracker.activePanelListeners === 0
        });

        // ------------------------------------------------------------------
        // Scenario 4: Repeated pytest-bdd Large Outlines (15 cycles x 300 rows) + Open/Close
        // ------------------------------------------------------------------
        store.clearCompletedHistory();
        for (let i = 0; i < 3; i++) {
            runSyntheticPytestOutlineExecution(store, `pytest-warmup-${i}`, wsA, 300, 1024);
            controller.open({ tab: 'timeline' });
            tracker.lastPanel.dispose();
            tracker.lastPanel = null;
        }
        const pytestStartMB = forceGcAndSampleHeapMB();
        for (let i = 0; i < 12; i++) {
            runSyntheticPytestOutlineExecution(store, `pytest-outline-${i}`, wsA, 300, 1024);
            controller.open({ tab: 'timeline' });
            tracker.lastPanel.dispose();
            tracker.lastPanel = null;
        }
        const pytestEndMB = forceGcAndSampleHeapMB();
        const pytestStore = store.getInternalResourceCounts();
        const pytestBudget = store.getMemoryBudgetSnapshot();
        const pytestCtrl = controller.getLifecycleResourceCounts();

        scenarios.push({
            name: 'pytest-bdd large outlines (15 cycles x 300 rows + open/close)',
            warmupHeapMB: pytestStartMB,
            stabilizedHeapMB: pytestEndMB,
            heapDeltaMB: Number((pytestEndMB - pytestStartMB).toFixed(2)),
            retainedRuns: pytestStore.runsById,
            retainedBytesKB: Number((pytestBudget.retainedBytes / 1024).toFixed(1)),
            retainedRecords: pytestBudget.retainedRecords,
            evictedRuns: pytestBudget.evictedCompletedRuns,
            activePanelListeners: tracker.activePanelListeners,
            panelDisposables: pytestCtrl.panelDisposables,
            withinBudget:
                pytestStore.runsById <= 5 &&
                pytestStore.activeEventOverheadEntries === 0 &&
                pytestStore.activeEventOverheadBytes === 0 &&
                pytestBudget.retainedBytes <= pytestBudget.maxTotalRetainedBytes &&
                pytestBudget.retainedRecords <= pytestBudget.maxTotalRetainedRecords &&
                pytestCtrl.cachedSourceProbes === 0 &&
                tracker.activePanelListeners === 0
        });

        // ------------------------------------------------------------------
        // Scenario 5: Multi-Root Workspace Removal Recovery
        // ------------------------------------------------------------------
        store.clearCompletedHistory();
        const wsBaselineMB = forceGcAndSampleHeapMB();
        for (let i = 0; i < 3; i++) {
            runSyntheticExecution(store, `wsA-${i}`, wsA, 20, 4, 1024, false);
        }
        for (let i = 0; i < 2; i++) {
            runSyntheticExecution(store, `wsB-${i}`, wsB, 20, 4, 1024, false);
        }
        const removedA = store.removeWorkspaceFolder(wsA);
        const remainingAfterA = store.getAllRuns().every(r => r.workspaceId === wsB);
        const removedB = store.removeWorkspaceFolder(wsB);
        const wsAfterClearMB = forceGcAndSampleHeapMB();
        const wsStore = store.getInternalResourceCounts();
        const wsCtrl = controller.getLifecycleResourceCounts();

        scenarios.push({
            name: 'Workspace removal (purge wsA then wsB)',
            warmupHeapMB: wsBaselineMB,
            stabilizedHeapMB: wsAfterClearMB,
            heapDeltaMB: Number((wsAfterClearMB - wsBaselineMB).toFixed(2)),
            retainedRuns: wsStore.runsById,
            retainedBytesKB: Number((wsStore.approxRetainedBytes / 1024).toFixed(1)),
            retainedRecords: wsStore.approxRetainedRecords,
            evictedRuns: wsStore.evictedCompletedRuns,
            activePanelListeners: tracker.activePanelListeners,
            panelDisposables: wsCtrl.panelDisposables,
            withinBudget:
                removedA === 3 &&
                remainingAfterA &&
                removedB === 2 &&
                wsStore.runsById === 0 &&
                wsStore.scenarioIndexByRun === 0 &&
                wsStore.scenarioByTestItemId === 0 &&
                wsStore.lastSelectionByRun === 0 &&
                wsStore.approxRetainedBytes === 0 &&
                !wsCtrl.hasCompareRunId &&
                tracker.activePanelListeners === 0
        });

        controller.dispose();
        sidebar.dispose();
        store.dispose();
        const finalHeapMB = forceGcAndSampleHeapMB();

        const report = {
            recordedAt: new Date().toISOString(),
            gcExposed: typeof global.gc === 'function',
            nodeVersion: process.version,
            platform: `${process.platform} ${process.arch}`,
            cpu: os.cpus()[0]?.model || 'unknown',
            panelsCreated: tracker.panelsCreated,
            panelsDisposed: tracker.panelsDisposed,
            leakedPanelListeners: tracker.activePanelListeners,
            leakedTreeListeners: tracker.activeTreeListeners,
            finalHeapMB,
            allWithinBudget:
                scenarios.every(s => s.withinBudget) &&
                tracker.panelsCreated === tracker.panelsDisposed &&
                tracker.activePanelListeners === 0 &&
                tracker.activeTreeListeners === 0,
            scenarios
        };

        if (jsonOnly) {
            process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        } else {
            console.log('### Execution Memory Recovery Benchmark Report\n');
            console.log(`- **Runtime:** Node \`${report.nodeVersion}\` on \`${report.platform}\` (${report.cpu})`);
            console.log(`- **GC Mode:** \`${report.gcExposed ? '--expose-gc (explicit GC stabilization)' : 'heuristic (no --expose-gc)'}\``);
            console.log(`- **Panel Lifecycle:** created=${report.panelsCreated}, disposed=${report.panelsDisposed}, leakedListeners=${report.leakedPanelListeners}, leakedTreeListeners=${report.leakedTreeListeners}`);
            console.log(`- **Final Stabilized Heap (post-dispose):** \`${report.finalHeapMB} MB\`\n`);
            console.log('| Scenario | Warmup Heap (MB) | Stabilized Heap (MB) | Delta (MB) | Retained Runs | Retained Budget (KB) | Evicted | Active Listeners | Within Budget? |');
            console.log('|---|---:|---:|---:|---:|---:|---:|---:|:---:|');
            for (const s of report.scenarios) {
                console.log(
                    `| ${s.name} | ${s.warmupHeapMB} | ${s.stabilizedHeapMB} | ${s.heapDeltaMB >= 0 ? '+' : ''}${s.heapDeltaMB} | ${s.retainedRuns} | ${s.retainedBytesKB} | ${s.evictedRuns} | ${s.activePanelListeners} | ${s.withinBudget ? 'PASS' : 'FAIL'} |`
                );
            }
        }

        if (!report.allWithinBudget) {
            process.exitCode = 1;
        }
    } finally {
        Module._load = origLoad;
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
