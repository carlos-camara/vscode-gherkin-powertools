#!/usr/bin/env node
'use strict';

/**
 * Repeatable bounded stress test harness for large workspaces and heavy execution
 * workloads.
 *
 * Intentionally separated from the fast unit test suite (`npm test`) so heavy
 * multi-root indexing, 5,000-row Scenario Outlines, 30,000-record event bursts,
 * 40+ MB long-log streaming, and mid-burst crash/eviction scenarios can run with
 * deterministic seeded inputs and explicit GC stabilization (`--expose-gc`).
 *
 * Usage:
 *   npm run test:stress
 *   node --expose-gc scripts/stress-large-workspace-execution.js [--json] [--write-report <path>]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { performance, monitorEventLoopDelay } = require('perf_hooks');

const args = process.argv.slice(2);
const jsonMode = args.includes('--json');
const writeReportIdx = args.indexOf('--write-report');
const reportOutPath = writeReportIdx >= 0 && args[writeReportIdx + 1]
    ? path.resolve(args[writeReportIdx + 1])
    : undefined;

const repoRoot = path.resolve(__dirname, '..');
const outRoot = path.join(repoRoot, 'out');

if (
    !fs.existsSync(path.join(outRoot, 'executionInspector', 'store.js')) ||
    !fs.existsSync(path.join(outRoot, 'graph.js'))
) {
    console.error('Compiled output not found in out/. Run `npm run compile` first.');
    process.exit(1);
}

// Install a minimal deterministic `vscode` shim wired to real filesystem reads and
// a tracked mock webview panel so stress scenarios execute exact compiled production
// modules in pure Node with explicit V8 GC telemetry.
const originalResolveFilename = Module._resolveFilename;
const vscodeShimId = '__gherkin_stress_vscode_shim__';
Module._resolveFilename = function patchedResolve(request, parent, isMain, options) {
    if (request === 'vscode') {
        return vscodeShimId;
    }
    return originalResolveFilename.call(this, request, parent, isMain, options);
};

class StressEventEmitter {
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

class StressPosition {
    constructor(line, character) {
        this.line = line;
        this.character = character;
    }
}

class StressRange {
    constructor(startLine, startChar, endLine, endChar) {
        if (startLine instanceof StressPosition) {
            this.start = startLine;
            this.end = startChar;
        } else {
            this.start = new StressPosition(startLine, startChar);
            this.end = new StressPosition(endLine, endChar);
        }
    }
}

class StressUri {
    constructor(scheme, authority, p, fsPathOverride) {
        this.scheme = scheme;
        this.authority = authority;
        this.path = p;
        this.fsPath = fsPathOverride || p;
        this.query = '';
        this.fragment = '';
    }
    toString() {
        return `${this.scheme}://${this.authority}${this.path}`;
    }
    with(change) {
        return new StressUri(
            change.scheme !== undefined ? change.scheme : this.scheme,
            change.authority !== undefined ? change.authority : this.authority,
            change.path !== undefined ? change.path : this.path,
            this.fsPath
        );
    }
    static parse(raw) {
        const str = String(raw);
        const m = str.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/]*)(.*)$/);
        if (m) {
            const scheme = m[1];
            const authority = m[2];
            const p = m[3] || '/';
            let fsP = decodeURIComponent(p);
            if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(fsP)) {
                fsP = fsP.slice(1).replace(/\//g, '\\');
            }
            return new StressUri(scheme, authority, p, fsP);
        }
        return StressUri.file(str);
    }
    static file(fsPath) {
        const resolved = path.resolve(String(fsPath));
        const normalized = resolved.replace(/\\/g, '/');
        const withSlash = normalized.startsWith('/') ? normalized : `/${normalized}`;
        const encoded = withSlash.replace(/^\/([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}%3A`);
        return new StressUri('file', '', encoded, resolved);
    }
}

class StressRelativePattern {
    constructor(base, pattern) {
        this.baseUri = base && base.uri ? base.uri : base;
        this.base = this.baseUri ? this.baseUri.fsPath : String(base);
        this.pattern = pattern;
    }
}

let activeWorkspaceRoots = [];
const panelTracker = {
    panelsCreated: 0,
    panelsDisposed: 0,
    activePanelListeners: 0,
    postedMessages: [],
    dropNextPostCount: 0,
    lastPanel: null
};

function walkDirRecursive(dir, results = []) {
    let entries;
    try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
        return results;
    }
    for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            walkDirRecursive(full, results);
        } else if (entry.isFile()) {
            results.push(full);
        }
    }
    return results;
}

function matchesSimpleGlob(relPosix, pattern) {
    if (pattern.endsWith('.feature')) {
        return relPosix.endsWith('.feature');
    }
    if (pattern.includes('steps') && pattern.endsWith('.py')) {
        return /(?:^|\/)steps\/.*\.py$/i.test(relPosix);
    }
    if (pattern.endsWith('.py')) {
        return relPosix.endsWith('.py');
    }
    return false;
}

class StressDiagnostic {
    constructor(range, message, severity = 0) {
        this.range = range;
        this.message = message;
        this.severity = severity;
    }
}

const vscodeShim = {
    EventEmitter: StressEventEmitter,
    Position: StressPosition,
    Range: StressRange,
    Diagnostic: StressDiagnostic,
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    Uri: StressUri,
    RelativePattern: StressRelativePattern,
    ViewColumn: { Active: -1, Beside: -2, One: 1 },
    window: {
        createOutputChannel: () => ({
            appendLine: () => {},
            append: () => {},
            clear: () => {},
            show: () => {},
            dispose: () => {}
        }),
        createWebviewPanel: () => {
            panelTracker.panelsCreated++;
            const disposeEmitter = new StressEventEmitter();
            const viewStateEmitter = new StressEventEmitter();
            const messageEmitter = new StressEventEmitter();
            let isDisposed = false;

            const wrapEvent = (emitter) => (listener) => {
                panelTracker.activePanelListeners++;
                const sub = emitter.event(listener);
                let removed = false;
                return {
                    dispose: () => {
                        if (!removed) {
                            removed = true;
                            panelTracker.activePanelListeners--;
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
                    postMessage: async (msg) => {
                        if (isDisposed) {
                            return false;
                        }
                        if (panelTracker.dropNextPostCount > 0) {
                            panelTracker.dropNextPostCount--;
                            return false;
                        }
                        panelTracker.postedMessages.push(msg);
                        return true;
                    },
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
                    panelTracker.panelsDisposed++;
                    disposeEmitter.fire();
                    disposeEmitter.dispose();
                    viewStateEmitter.dispose();
                    messageEmitter.dispose();
                    panel.webview.html = '';
                }
            };
            panelTracker.lastPanel = panel;
            return panel;
        },
        showInformationMessage: async () => undefined,
        showWarningMessage: async () => undefined,
        showErrorMessage: async () => undefined
    },
    workspace: {
        isTrusted: true,
        get workspaceFolders() {
            return activeWorkspaceRoots.map((rootDir, index) => ({
                uri: StressUri.file(rootDir),
                name: path.basename(rootDir),
                index
            }));
        },
        textDocuments: [],
        getConfiguration: () => ({
            get: (_key, defaultVal) => defaultVal
        }),
        getWorkspaceFolder: (uri) => {
            if (!uri) {
                return undefined;
            }
            const targetNorm = path.resolve(uri.fsPath || '').toLowerCase();
            for (let index = 0; index < activeWorkspaceRoots.length; index++) {
                const rootDir = activeWorkspaceRoots[index];
                const rootNorm = path.resolve(rootDir).toLowerCase();
                if (targetNorm.startsWith(rootNorm)) {
                    return { uri: StressUri.file(rootDir), name: path.basename(rootDir), index };
                }
            }
            return undefined;
        },
        asRelativePath: (uriOrPath) => {
            const p = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.fsPath;
            for (const rootDir of activeWorkspaceRoots) {
                if (path.resolve(p).toLowerCase().startsWith(path.resolve(rootDir).toLowerCase())) {
                    return path.relative(rootDir, p).replace(/\\/g, '/');
                }
            }
            return p;
        },
        fs: {
            readFile: async (uri) => fs.promises.readFile(uri.fsPath),
            stat: async (uri) => {
                const st = await fs.promises.stat(uri.fsPath);
                return { type: st.isDirectory() ? 2 : 1, ctime: st.ctimeMs, mtime: st.mtimeMs, size: st.size };
            }
        },
        findFiles: async (include) => {
            const baseDir = include instanceof StressRelativePattern
                ? include.base
                : (activeWorkspaceRoots[0] || '');
            const pattern = include instanceof StressRelativePattern ? include.pattern : String(include);
            if (!baseDir) {
                return [];
            }
            const allFiles = walkDirRecursive(baseDir);
            const matched = [];
            for (const full of allFiles) {
                const rel = path.relative(baseDir, full).replace(/\\/g, '/');
                if (matchesSimpleGlob(rel, pattern)) {
                    matched.push(StressUri.file(full));
                }
            }
            return matched;
        }
    },
    env: {
        clipboard: { writeText: async () => {} }
    }
};

require.cache[vscodeShimId] = {
    id: vscodeShimId,
    filename: vscodeShimId,
    loaded: true,
    exports: vscodeShim
};

const { SymbolCache, FeatureCache } = require(path.join(outRoot, 'cache.js'));
const { astRepository } = require(path.join(outRoot, 'ast.js'));
const { discoveryService } = require(path.join(outRoot, 'discovery.js'));
const { featureDiscoveryService } = require(path.join(outRoot, 'featureDiscovery.js'));
const { WorkspaceGraph } = require(path.join(outRoot, 'graph.js'));
const { ExecutionResultStore } = require(path.join(outRoot, 'executionInspector', 'store.js'));
const { BEHAVE_CAPABILITIES } = require(path.join(outRoot, 'executionInspector', 'behaveAdapter.js'));
const {
    computeExecutionCounts,
    computeOutlineParameterInsights,
    computeRunAnalytics,
    isTerminalRunStatus,
    isTerminalScenarioStatus,
    isTerminalStepStatus
} = require(path.join(outRoot, 'executionInspector', 'models.js'));
const { buildInspectorSnapshot } = require(path.join(outRoot, 'executionInspector', 'webview', 'viewModels.js'));
const { ExecutionInspectorController } = require(path.join(outRoot, 'executionInspector', 'webview', 'controller.js'));

function createPrng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function round(n, digits = 2) {
    const f = Math.pow(10, digits);
    return Math.round(n * f) / f;
}

function forceGcAndSampleMemoryMB() {
    if (typeof global.gc === 'function') {
        global.gc();
        global.gc();
        global.gc();
    }
    const mem = process.memoryUsage();
    return {
        heapUsedMB: round(mem.heapUsed / (1024 * 1024)),
        rssMB: round(mem.rss / (1024 * 1024))
    };
}

function assertCondition(condition, message) {
    if (!condition) {
        throw new Error(`Stress invariant failed: ${message}`);
    }
}

function waitMs(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function generateMultiRootWorkspaceFixture(baseDir, rootsCount, featuresPerRoot, scenariosPerFeature) {
    const roots = [];
    let totalFeatureFiles = 0;
    let totalStepFiles = 0;
    let totalGeneratedScenarios = 0;

    for (let r = 0; r < rootsCount; r++) {
        const rootDir = path.join(baseDir, `project_${r}`);
        const featuresDir = path.join(rootDir, 'features');
        const stepsDir = path.join(featuresDir, 'steps');
        const ignoredDir = path.join(rootDir, '.venv', 'lib', 'steps');
        fs.mkdirSync(stepsDir, { recursive: true });
        fs.mkdirSync(ignoredDir, { recursive: true });

        // Excluded-folder noise that must never leak into discovery
        for (let n = 0; n < 20; n++) {
            fs.writeFileSync(
                path.join(ignoredDir, `ignored_${n}.py`),
                '@given("ignored noise step")\ndef step_ignored(context):\n    pass\n',
                'utf8'
            );
        }

        // Python step files
        const stepFileCount = 6;
        for (let s = 0; s < stepFileCount; s++) {
            const pyLines = ['from behave import given, when, then', ''];
            for (let p = 0; p < 8; p++) {
                const idx = s * 8 + p;
                pyLines.push(`@given("root ${r} domain ${idx} account {acc:d} is active")`);
                pyLines.push(`def step_given_${r}_${idx}(context, acc):`);
                pyLines.push('    pass', '');
                pyLines.push(`@when("root ${r} domain ${idx} executes {action} in {region}")`);
                pyLines.push(`def step_when_${r}_${idx}(context, action, region):`);
                pyLines.push('    pass', '');
                pyLines.push(`@then("root ${r} domain ${idx} returns status {code}")`);
                pyLines.push(`def step_then_${r}_${idx}(context, code):`);
                pyLines.push('    pass', '');
            }
            fs.writeFileSync(path.join(stepsDir, `steps_${String(s).padStart(2, '0')}.py`), pyLines.join('\n'), 'utf8');
            totalStepFiles++;
        }

        // Feature files including multi-block Scenario Outlines
        for (let f = 0; f < featuresPerRoot; f++) {
            const pIdx = f % 48;
            const lines = [
                `@root_${r} @domain_${f % 8}`,
                `Feature: Root ${r} Feature ${f}`,
                ''
            ];
            let localCases = 0;

            // 15-row multi-block Scenario Outline per feature
            lines.push(`  @outline`);
            lines.push(`  Scenario Outline: Parameterized matrix ${f}`);
            lines.push(`    Given root ${r} domain ${pIdx} account <acc> is active`);
            lines.push(`    When root ${r} domain ${pIdx} executes <action> in <region>`);
            lines.push(`    Then root ${r} domain ${pIdx} returns status <code>`);
            lines.push('');
            lines.push('    Examples: US Tier');
            lines.push('      | acc | action | region | code |');
            for (let row = 0; row < 8; row++) {
                lines.push(`      | ${100 + row} | checkout | us-east | 200 |`);
            }
            lines.push('');
            lines.push('    Examples: EU Tier');
            lines.push('      | acc | action | region | code |');
            for (let row = 0; row < 7; row++) {
                lines.push(`      | ${200 + row} | refund | eu-west | 200 |`);
            }
            lines.push('');
            localCases += 15;
            totalGeneratedScenarios += 15;

            let scIdx = 0;
            while (localCases < scenariosPerFeature) {
                const sp = (f * 3 + scIdx) % 48;
                lines.push(`  Scenario: Root ${r} F${f} Case ${scIdx}`);
                lines.push(`    Given root ${r} domain ${sp} account ${scIdx + 1} is active`);
                lines.push(`    When root ${r} domain ${sp} executes submit in us-east`);
                lines.push(`    Then root ${r} domain ${sp} returns status 200`);
                lines.push('');
                localCases++;
                totalGeneratedScenarios++;
                scIdx++;
            }

            const subDir = path.join(featuresDir, `group_${f % 5}`);
            fs.mkdirSync(subDir, { recursive: true });
            fs.writeFileSync(path.join(subDir, `suite_${String(f).padStart(3, '0')}.feature`), lines.join('\n'), 'utf8');
            totalFeatureFiles++;
        }

        roots.push(rootDir);
    }

    return { roots, totalFeatureFiles, totalStepFiles, totalGeneratedScenarios };
}

/**
 * Scenario 1: Large multi-root workspace discovery, cold indexing, and incremental edit burst.
 */
async function runLargeWorkspaceStress() {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-stress-ws-'));
    const loopMonitor = monitorEventLoopDelay({ resolution: 10 });
    const symCache = new SymbolCache();
    const featCache = new FeatureCache();
    const graph = new WorkspaceGraph(symCache);

    try {
        // 2 roots x 30 features x 45 cases = 2,700 scenarios (including 900 outline rows) + 40 excluded noise files
        const fixture = generateMultiRootWorkspaceFixture(tmpBase, 2, 30, 45);
        activeWorkspaceRoots = fixture.roots;
        astRepository.clear();

        const beforeMem = forceGcAndSampleMemoryMB();
        loopMonitor.enable();

        const t0 = performance.now();
        const discoveredFeatures = await featureDiscoveryService.getFeatureFiles();
        const discoveredSteps = await discoveryService.getStepFiles();
        const discoveryMs = round(performance.now() - t0);

        const leakedIgnored = discoveredSteps.filter((u) => u.fsPath.includes('.venv'));
        assertCondition(leakedIgnored.length === 0, `Excluded .venv files leaked: ${leakedIgnored.length}`);
        assertCondition(
            discoveredFeatures.length === fixture.totalFeatureFiles,
            `Expected ${fixture.totalFeatureFiles} features, discovered ${discoveredFeatures.length}`
        );
        assertCondition(
            discoveredSteps.length === fixture.totalStepFiles,
            `Expected ${fixture.totalStepFiles} step files, discovered ${discoveredSteps.length}`
        );

        const tCold = performance.now();
        await symCache.ensureInitialized();
        await featCache.ensureInitialized();
        await graph.initialize();
        const coldIndexMs = round(performance.now() - tCold);

        const gen = graph.currentGeneration;
        const stepDefNodes = gen.getAllStepDefNodes();
        const stepNodes = gen.getAllStepNodes();
        assertCondition(stepDefNodes.length > 0, 'Expected indexed step definitions in workspace graph');
        assertCondition(stepNodes.length > 0, 'Expected indexed Gherkin step nodes in workspace graph');

        // Incremental edit burst on 10 feature files
        const tIncr = performance.now();
        const pendingUpdates = [];
        for (let i = 0; i < 10; i++) {
            const targetUri = discoveredFeatures[i];
            const original = fs.readFileSync(targetUri.fsPath, 'utf8');
            const updatedText = `${original}\n# stress-edit-${i}\n`;
            fs.writeFileSync(targetUri.fsPath, updatedText, 'utf8');
            astRepository.invalidate(targetUri);
            pendingUpdates.push(featCache.updateFile(targetUri));
            pendingUpdates.push(astRepository.getAST({ uri: targetUri, version: 0, getText: () => updatedText }));
        }
        await Promise.all(pendingUpdates);
        const incrementalBurstMs = round(performance.now() - tIncr);

        loopMonitor.disable();
        const maxLoopLagMs = round(loopMonitor.max / 1e6);
        const afterMem = forceGcAndSampleMemoryMB();

        assertCondition(coldIndexMs <= 45_000, `Cold index exceeded 45,000ms ceiling: ${coldIndexMs}ms`);
        assertCondition(incrementalBurstMs <= 10_000, `Incremental burst exceeded 10,000ms ceiling: ${incrementalBurstMs}ms`);

        return {
            name: 'Large multi-root workspace (2,700 cases + 10-file edit burst)',
            passed: true,
            latencyMs: round(discoveryMs + coldIndexMs + incrementalBurstMs),
            details: {
                discoveryMs,
                coldIndexMs,
                incrementalBurstMs,
                maxLoopLagMs,
                featureFiles: discoveredFeatures.length,
                stepFiles: discoveredSteps.length,
                graphNodes: gen.nodes.size,
                stepNodes: stepNodes.length,
                stepDefNodes: stepDefNodes.length,
                heapBeforeMB: beforeMem.heapUsedMB,
                heapAfterMB: afterMem.heapUsedMB,
                heapDeltaMB: round(afterMem.heapUsedMB - beforeMem.heapUsedMB)
            }
        };
    } finally {
        loopMonitor.disable();
        graph.dispose();
        featCache.dispose();
        symCache.dispose();
        astRepository.clear();
        activeWorkspaceRoots = [];
        try {
            fs.rmSync(tmpBase, { recursive: true, force: true });
        } catch {
            // Best-effort cleanup
        }
    }
}

/**
 * Scenario 2: Large Scenario Outline stress (5,000 rows across 4 Examples blocks).
 */
async function runLargeOutlineStress() {
    const store = new ExecutionResultStore({
        maxCompletedRuns: 5,
        maxTotalRetainedBytes: 16 * 1024 * 1024,
        maxTotalRetainedRecords: 30_000
    });
    const rand = createPrng(202601);
    const totalRows = 5_000;
    const blockCount = 4;
    const rowsPerBlock = totalRows / blockCount;
    const regions = ['us-east', 'eu-west', 'ap-south', 'sa-east'];
    const tiers = ['free', 'pro', 'enterprise'];
    const featureUri = 'file:///stress-ws/features/large_outline.feature';
    const outlineId = `${featureUri}#scenario:4`;
    const runId = 'stress-outline-5000';

    try {
        const beforeMem = forceGcAndSampleMemoryMB();
        const tStart = performance.now();
        let clock = 1700000000000;

        store.applyEvent({
            type: 'run_started',
            runId,
            name: 'Large Outline 5,000 Rows',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///stress-ws',
            workspaceName: 'stress-ws',
            capabilities: BEHAVE_CAPABILITIES,
            selection: { kind: 'full' },
            totalSelected: totalRows,
            timestamp: clock
        });

        let expectedPassed = 0;
        let expectedFailed = 0;
        let expectedSkipped = 0;

        for (let b = 0; b < blockCount; b++) {
            for (let r = 0; r < rowsPerBlock; r++) {
                const idx = b * rowsPerBlock + r;
                const scId = `${featureUri}#example:${b}:${r}`;
                const region = regions[b];
                const tier = tiers[idx % tiers.length];
                const amount = String(10 + (idx % 500));
                const line = 12 + b * (rowsPerBlock + 4) + r;

                store.applyEvent({
                    type: 'scenario_enqueued',
                    runId,
                    scenario: {
                        id: scId,
                        testItemId: scId,
                        featureId: `${featureUri}#feature`,
                        featureName: 'Large Outline Stress',
                        featureUri,
                        scenarioId: outlineId,
                        scenarioName: 'High Volume Checkout Matrix',
                        exampleId: scId,
                        exampleGroup: `Region ${region}`,
                        exampleGroupIndex: b,
                        exampleGroupLine: 10 + b * (rowsPerBlock + 4),
                        exampleRowIndex: r,
                        exampleLabel: `${region} | ${tier} | ${amount}`,
                        exampleRowValues: `${region} | ${tier} | ${amount}`,
                        exampleColumns: ['region', 'tier', 'amount'],
                        exampleValues: [region, tier, amount],
                        isOutlineExample: true,
                        tags: ['@outline', `@${region}`],
                        line
                    }
                });
            }
        }

        // Verify scenario_enqueued accurately updated incremental budget counters immediately
        const afterEnqueueCounts = store.getInternalResourceCounts();
        assertCondition(
            afterEnqueueCounts.approxRetainedRecords >= totalRows,
            `Expected approxRetainedRecords >= ${totalRows} after enqueue, got ${afterEnqueueCounts.approxRetainedRecords}`
        );

        for (let b = 0; b < blockCount; b++) {
            for (let r = 0; r < rowsPerBlock; r++) {
                const idx = b * rowsPerBlock + r;
                const scId = `${featureUri}#example:${b}:${r}`;
                const roll = rand();
                const status = roll < 0.08 ? 'failed' : (roll < 0.12 ? 'skipped' : 'passed');
                if (status === 'passed') expectedPassed++;
                else if (status === 'failed') expectedFailed++;
                else expectedSkipped++;

                clock += 2;
                store.applyEvent({
                    type: 'scenario_started',
                    runId,
                    scenarioId: scId,
                    testItemId: scId,
                    outlineScenarioId: outlineId,
                    featureId: `${featureUri}#feature`,
                    featureName: 'Large Outline Stress',
                    featureUri,
                    scenarioName: 'High Volume Checkout Matrix',
                    isOutlineExample: true,
                    timestamp: clock
                });

                for (let st = 0; st < 3; st++) {
                    const stepStatus = status === 'failed' && st === 2
                        ? 'failed'
                        : (status === 'skipped' ? 'skipped' : 'passed');
                    store.applyEvent({
                        type: 'step_finished',
                        runId,
                        scenarioId: scId,
                        stepId: `${scId}#st:${st}`,
                        index: st,
                        keyword: st === 0 ? 'Given' : (st === 1 ? 'When' : 'Then'),
                        text: `outline step ${st}`,
                        status: stepStatus,
                        durationMs: stepStatus === 'skipped' ? undefined : 3,
                        timingSource: stepStatus === 'skipped' ? 'unavailable' : 'framework',
                        error: stepStatus === 'failed' ? { message: `AssertionError: mismatch on row ${idx}` } : undefined
                    });
                }

                store.applyEvent({
                    type: 'scenario_finished',
                    runId,
                    scenarioId: scId,
                    status,
                    durationMs: status === 'skipped' ? undefined : 9,
                    endTime: clock + 9
                });
            }
        }

        store.applyEvent({ type: 'run_finished', runId, timestamp: clock + 20 });
        const ingestMs = round(performance.now() - tStart);

        const tAnalytics = performance.now();
        const run = store.getRun(runId);
        const analytics = computeRunAnalytics(run);
        const outlineKeys = Object.keys(analytics.outlineResultsByKey);
        assertCondition(outlineKeys.length === 1, `Expected 1 deduplicated outline group, got ${outlineKeys.length}`);
        const outlineView = analytics.outlineResultsByKey[outlineKeys[0]];
        assertCondition(outlineView.blocks.length === blockCount, `Expected ${blockCount} Examples blocks, got ${outlineView.blocks.length}`);
        assertCondition(outlineView.totalRows === totalRows, `Expected ${totalRows} outline rows, got ${outlineView.totalRows}`);
        const sumPassed = outlineView.blocks.reduce((acc, blk) => acc + blk.passedCount, 0);
        const sumFailed = outlineView.blocks.reduce((acc, blk) => acc + blk.failedCount, 0);
        const sumSkipped = outlineView.blocks.reduce((acc, blk) => acc + blk.skippedCount, 0);
        assertCondition(sumPassed === expectedPassed, `Passed mismatch: ${sumPassed} vs ${expectedPassed}`);
        assertCondition(sumFailed === expectedFailed, `Failed mismatch: ${sumFailed} vs ${expectedFailed}`);
        assertCondition(sumSkipped === expectedSkipped, `Skipped mismatch: ${sumSkipped} vs ${expectedSkipped}`);

        const paramInsights = computeOutlineParameterInsights(outlineView, { parameterName: 'region' });
        const bucketTotal = paramInsights.buckets.reduce((sum, b) => sum + b.total, 0);
        assertCondition(
            bucketTotal + paramInsights.missingRowCount === totalRows,
            `Parameter insights mismatch: ${bucketTotal} + ${paramInsights.missingRowCount} !== ${totalRows}`
        );
        const analyticsMs = round(performance.now() - tAnalytics);

        const tSnap = performance.now();
        const snapshot = buildInspectorSnapshot(store);
        const snapshotJsonBytes = Buffer.byteLength(JSON.stringify(snapshot), 'utf8');
        const snapshotMs = round(performance.now() - tSnap);

        assertCondition(
            Object.keys(snapshot.selectedRun.outlineResultsByKey || {}).length === 1,
            'Snapshot must keep O(R) deduplicated outlineResultsByKey'
        );
        assertCondition(snapshot.selectedRun.status === 'failed', `Expected failed terminal status, got ${snapshot.selectedRun.status}`);

        const afterMem = forceGcAndSampleMemoryMB();
        assertCondition(ingestMs <= 5_000, `Outline ingest exceeded 5,000ms: ${ingestMs}ms`);
        assertCondition(analyticsMs <= 1_500, `Outline analytics exceeded 1,500ms: ${analyticsMs}ms`);
        assertCondition(snapshotMs <= 2_500, `Outline snapshot exceeded 2,500ms: ${snapshotMs}ms`);

        return {
            name: 'Large Scenario Outline (5,000 rows x 4 Examples blocks)',
            passed: true,
            latencyMs: round(ingestMs + analyticsMs + snapshotMs),
            details: {
                ingestMs,
                analyticsMs,
                snapshotMs,
                rows: totalRows,
                blocks: blockCount,
                passed: expectedPassed,
                failed: expectedFailed,
                skipped: expectedSkipped,
                snapshotJsonKB: round(snapshotJsonBytes / 1024),
                heapBeforeMB: beforeMem.heapUsedMB,
                heapAfterMB: afterMem.heapUsedMB,
                heapDeltaMB: round(afterMem.heapUsedMB - beforeMem.heapUsedMB)
            }
        };
    } finally {
        store.dispose();
    }
}

/**
 * Scenario 3: High-frequency event burst exceeding global record cap (30,000 records)
 * plus ExecutionInspectorController coalescing, dropped-delivery recovery, and terminal flush.
 */
async function runEventBurstStress() {
    const store = new ExecutionResultStore({
        maxCompletedRuns: 5,
        maxTotalRetainedBytes: 8 * 1024 * 1024,
        maxTotalRetainedRecords: 20_000
    });
    const symCache = new SymbolCache();
    const runner = {
        rerunTarget: async () => {},
        rerunFailed: async () => {},
        debugTarget: async () => {},
        cancelRun: () => {}
    };
    panelTracker.postedMessages.length = 0;
    panelTracker.dropNextPostCount = 0;

    const controller = new ExecutionInspectorController(store, symCache, runner, 40);
    const scenarioCount = 6_000; // 6,000 scenarios x (1 + 4 steps) = 30,000 records (> 20,000 cap!)
    const runId = 'stress-burst-30k';

    try {
        const beforeMem = forceGcAndSampleMemoryMB();
        controller.open({ tab: 'overview' });

        const tStart = performance.now();
        let clock = 1700001000000;
        let eventsApplied = 0;

        store.applyEvent({
            type: 'run_started',
            runId,
            name: 'Burst 30,000 Records',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///stress-ws',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: scenarioCount,
            timestamp: clock
        });
        eventsApplied++;

        let expectedFailed = 0;
        for (let i = 0; i < scenarioCount; i++) {
            const scId = `${runId}#sc:${i}`;
            const willFail = i % 100 === 0;
            if (willFail) expectedFailed++;

            store.applyEvent({
                type: 'scenario_started',
                runId,
                scenarioId: scId,
                testItemId: scId,
                featureId: 'file:///stress-ws/features/burst.feature#feature',
                featureName: 'Event Burst Feature',
                featureUri: 'file:///stress-ws/features/burst.feature',
                scenarioName: `Burst Scenario ${i}`,
                isOutlineExample: false,
                line: 5 + i,
                timestamp: clock + i
            });
            eventsApplied++;

            for (let st = 0; st < 4; st++) {
                const stFailed = willFail && st === 3;
                store.applyEvent({
                    type: 'step_finished',
                    runId,
                    scenarioId: scId,
                    stepId: `${scId}#st:${st}`,
                    index: st,
                    keyword: st === 0 ? 'Given' : (st === 1 ? 'When' : 'Then'),
                    text: `burst step ${st}`,
                    status: stFailed ? 'failed' : 'passed',
                    durationMs: 1,
                    timingSource: 'framework',
                    error: stFailed ? { message: `AssertionError: burst fail ${i}` } : undefined
                });
                eventsApplied++;
            }

            if (i % 10 === 0) {
                store.applyEvent({
                    type: 'output_appended',
                    runId,
                    scenarioId: scId,
                    text: `[burst] scenario ${i} completed\n`
                });
                eventsApplied++;
            }

            store.applyEvent({
                type: 'scenario_finished',
                runId,
                scenarioId: scId,
                status: willFail ? 'failed' : 'passed',
                durationMs: 4,
                endTime: clock + i + 4
            });
            eventsApplied++;
        }

        // Simulate a dropped postMessage right on the terminal flush to prove recovery still delivers final state
        panelTracker.dropNextPostCount = 1;
        store.applyEvent({ type: 'run_finished', runId, timestamp: clock + scenarioCount + 10 });
        eventsApplied++;
        const burstIngestMs = round(performance.now() - tStart);

        // Wait briefly for the controller's dropped-delivery recovery retry timer (40ms throttle)
        await waitMs(120);

        const metrics = controller.getUpdateMetrics();
        const snapshots = panelTracker.postedMessages.filter((m) => m.type === 'snapshot');
        assertCondition(snapshots.length > 0, 'Expected at least one authoritative snapshot after dropped-delivery recovery');
        const finalSnap = snapshots[snapshots.length - 1];
        assertCondition(finalSnap.payload.selectedRun.id === runId, 'Final snapshot must reference burst run');
        assertCondition(finalSnap.payload.selectedRun.status === 'failed', `Expected final status 'failed', got '${finalSnap.payload.selectedRun.status}'`);
        assertCondition(finalSnap.payload.selectedRun.counts.total === scenarioCount, `Expected ${scenarioCount} scenarios in final snapshot`);
        assertCondition(finalSnap.payload.selectedRun.counts.failed === expectedFailed, `Expected ${expectedFailed} failures in final snapshot`);
        assertCondition(metrics.coalescedEvents > 10_000, `Expected aggressive coalescing (>10,000), got ${metrics.coalescedEvents}`);
        assertCondition(metrics.droppedDeliveries >= 1, `Expected dropped delivery recovery counter >= 1, got ${metrics.droppedDeliveries}`);
        assertCondition(panelTracker.postedMessages.length < 25, `Expected bounded host messages (<25), sent ${panelTracker.postedMessages.length}`);
        assertCondition(burstIngestMs <= 4_000, `30,000-record burst exceeded 4,000ms (O(N^2) regression guard): ${burstIngestMs}ms`);

        const afterMem = forceGcAndSampleMemoryMB();

        return {
            name: 'Event burst + active-floor scaling (36,602 events / 30,000 records)',
            passed: true,
            latencyMs: burstIngestMs,
            details: {
                eventsApplied,
                burstIngestMs,
                throughputEvPerSec: Math.round(eventsApplied / Math.max(0.001, burstIngestMs / 1000)),
                coalescedEvents: metrics.coalescedEvents,
                hostMessagesSent: panelTracker.postedMessages.length,
                droppedDeliveriesRecovered: metrics.droppedDeliveries,
                terminalFlushes: metrics.terminalFlushes,
                finalStatus: finalSnap.payload.selectedRun.status,
                heapBeforeMB: beforeMem.heapUsedMB,
                heapAfterMB: afterMem.heapUsedMB,
                heapDeltaMB: round(afterMem.heapUsedMB - beforeMem.heapUsedMB)
            }
        };
    } finally {
        controller.dispose();
        symCache.dispose();
        store.dispose();
    }
}

/**
 * Scenario 4: Sustained long logs (~40 MB streamed across 15 runs) under strict byte budget.
 */
async function runLongLogsStress() {
    const maxBytes = 4 * 1024 * 1024;
    const store = new ExecutionResultStore({
        maxCompletedRuns: 5,
        maxRunOutputChars: 256 * 1024,
        maxScenarioOutputChars: 32 * 1024,
        maxStepOutputChars: 8 * 1024,
        maxTotalRetainedBytes: maxBytes,
        maxTotalRetainedRecords: 20_000
    });

    try {
        const beforeMem = forceGcAndSampleMemoryMB();
        const tStart = performance.now();
        const bigChunk = 'LOG_PAYLOAD_0123456789ABCDEF_'.repeat(3500) + '\n'; // ~101 KB per chunk
        const hugeSingleChunk = 'H'.repeat(1_024 * 1_024); // 1 MB single chunk
        let totalStreamedChars = 0;

        for (let r = 0; r < 15; r++) {
            const runId = `stress-logs-${r}`;
            const ts = 1700002000000 + r * 1000;
            store.applyEvent({
                type: 'run_started',
                runId,
                name: `Long Logs Run ${r}`,
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///stress-ws',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 12,
                timestamp: ts
            });

            // Failing scenario whose error diagnostic must survive verbose log trimming
            const failId = `${runId}#sc:fail`;
            store.applyEvent({
                type: 'scenario_started',
                runId,
                scenarioId: failId,
                testItemId: failId,
                featureId: 'file:///stress-ws/features/logs.feature#feature',
                featureName: 'Long Logs Feature',
                featureUri: 'file:///stress-ws/features/logs.feature',
                scenarioName: `Critical Failure ${r}`,
                isOutlineExample: false,
                timestamp: ts + 5
            });
            store.applyEvent({
                type: 'step_finished',
                runId,
                scenarioId: failId,
                stepId: `${failId}#st:0`,
                index: 0,
                keyword: 'Then',
                text: 'critical assertion holds',
                status: 'failed',
                durationMs: 10,
                error: {
                    message: `AssertionError: critical marker run=${r}`,
                    exceptionType: 'AssertionError'
                }
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId,
                scenarioId: failId,
                status: 'failed',
                durationMs: 10,
                endTime: ts + 15
            });

            // 1 MB huge single chunk
            store.applyEvent({ type: 'output_appended', runId, text: hugeSingleChunk });
            totalStreamedChars += hugeSingleChunk.length;

            // 11 noisy passing scenarios streaming ~1.7 MB per run
            for (let s = 0; s < 11; s++) {
                const scId = `${runId}#sc:pass:${s}`;
                store.applyEvent({
                    type: 'scenario_started',
                    runId,
                    scenarioId: scId,
                    testItemId: scId,
                    featureId: 'file:///stress-ws/features/logs.feature#feature',
                    featureName: 'Long Logs Feature',
                    featureUri: 'file:///stress-ws/features/logs.feature',
                    scenarioName: `Verbose Pass ${s}`,
                    isOutlineExample: false,
                    timestamp: ts + 20 + s
                });
                store.applyEvent({
                    type: 'output_appended',
                    runId,
                    scenarioId: scId,
                    text: bigChunk
                });
                totalStreamedChars += bigChunk.length;
                store.applyEvent({
                    type: 'step_finished',
                    runId,
                    scenarioId: scId,
                    stepId: `${scId}#st:0`,
                    index: 0,
                    keyword: 'Given',
                    text: `noisy step ${s}`,
                    status: 'passed',
                    durationMs: 2,
                    output: bigChunk.slice(0, 16_000)
                });
                totalStreamedChars += 16_000;
                store.applyEvent({
                    type: 'scenario_finished',
                    runId,
                    scenarioId: scId,
                    status: 'passed',
                    durationMs: 2,
                    endTime: ts + 22 + s
                });
            }

            store.applyEvent({ type: 'run_finished', runId, timestamp: ts + 100 });
        }

        const elapsedMs = round(performance.now() - tStart);
        const budget = store.getMemoryBudgetSnapshot();
        const latestRun = store.getLatestRun();
        const latestCounts = computeExecutionCounts(latestRun);
        const latestFail = latestRun.scenarios.find((s) => s.id === `${latestRun.id}#sc:fail`);

        assertCondition(
            budget.retainedBytes <= maxBytes,
            `Retained bytes (${budget.retainedBytes}) exceeded global budget (${maxBytes})`
        );
        assertCondition(budget.completedRuns <= 5, `Expected <= 5 retained completed runs, got ${budget.completedRuns}`);
        assertCondition(budget.evictedCompletedRuns >= 10, `Expected >= 10 evicted runs, got ${budget.evictedCompletedRuns}`);
        assertCondition(budget.truncatedBuffers > 0, 'Expected visible truncation markers on long logs');
        assertCondition(latestRun.outputTruncated === true, 'Latest run must report outputTruncated=true');
        assertCondition((latestRun.outputOmittedChars || 0) > 1_000_000, 'Latest run must report omittedChars > 1,000,000');
        assertCondition(latestRun.status === 'failed', `Expected latest run status 'failed', got '${latestRun.status}'`);
        assertCondition(latestCounts.total === 12 && latestCounts.failed === 1 && latestCounts.passed === 11, 'Counts must remain exact under trimming');
        assertCondition(
            latestFail && latestFail.error && latestFail.error.message.includes('critical marker run=14'),
            'Failing scenario error must survive verbose log trimming'
        );

        const afterMem = forceGcAndSampleMemoryMB();
        assertCondition(
            afterMem.heapUsedMB - beforeMem.heapUsedMB <= 25,
            `Heap growth after GC exceeded 25 MB ceiling: ${round(afterMem.heapUsedMB - beforeMem.heapUsedMB)} MB`
        );

        return {
            name: `Sustained long logs (~${round(totalStreamedChars / (1024 * 1024), 1)} MB across 15 runs)`,
            passed: true,
            latencyMs: elapsedMs,
            details: {
                streamedMB: round(totalStreamedChars / (1024 * 1024), 2),
                retainedKB: round(budget.retainedBytes / 1024, 1),
                maxBudgetKB: round(maxBytes / 1024, 1),
                retainedRuns: budget.retainedRuns,
                evictedRuns: budget.evictedCompletedRuns,
                truncatedBuffers: budget.truncatedBuffers,
                heapBeforeMB: beforeMem.heapUsedMB,
                heapAfterMB: afterMem.heapUsedMB,
                heapDeltaMB: round(afterMem.heapUsedMB - beforeMem.heapUsedMB)
            }
        };
    } finally {
        store.dispose();
    }
}

/**
 * Scenario 5: Failure paths under stress (mid-burst process crash, late event flood,
 * evicted-run selection recovery, and workspace removal purge).
 */
async function runFailurePathsStress() {
    const store = new ExecutionResultStore({
        maxCompletedRuns: 2,
        maxTotalRetainedBytes: 2 * 1024 * 1024,
        maxTotalRetainedRecords: 5_000
    });
    const symCache = new SymbolCache();
    const runner = {
        rerunTarget: async () => {},
        rerunFailed: async () => {},
        debugTarget: async () => {},
        cancelRun: () => {}
    };
    const controller = new ExecutionInspectorController(store, symCache, runner, 25);

    try {
        const beforeMem = forceGcAndSampleMemoryMB();
        const tStart = performance.now();
        controller.open({ tab: 'overview' });

        // 1. Mid-burst crash with 1,000 enqueued/running scenarios
        const crashRunId = 'stress-crash-1000';
        store.applyEvent({
            type: 'run_started',
            runId: crashRunId,
            name: 'Mid-Burst Crash Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: 'file:///ws-alpha',
            capabilities: BEHAVE_CAPABILITIES,
            totalSelected: 1000,
            timestamp: 1700003000000
        });
        for (let i = 0; i < 1000; i++) {
            const scId = `${crashRunId}#sc:${i}`;
            store.applyEvent({
                type: 'scenario_enqueued',
                runId: crashRunId,
                scenario: {
                    id: scId,
                    testItemId: scId,
                    featureId: 'file:///ws-alpha/crash.feature#feature',
                    featureName: 'Crash Feature',
                    featureUri: 'file:///ws-alpha/crash.feature',
                    scenarioId: scId,
                    scenarioName: `Crash Scenario ${i}`,
                    isOutlineExample: false
                }
            });
            if (i < 200) {
                store.applyEvent({
                    type: 'scenario_started',
                    runId: crashRunId,
                    scenarioId: scId,
                    testItemId: scId,
                    featureId: 'file:///ws-alpha/crash.feature#feature',
                    featureName: 'Crash Feature',
                    featureUri: 'file:///ws-alpha/crash.feature',
                    scenarioName: `Crash Scenario ${i}`,
                    isOutlineExample: false,
                    timestamp: 1700003000010 + i
                });
                store.applyEvent({
                    type: 'step_started',
                    runId: crashRunId,
                    scenarioId: scId,
                    stepId: `${scId}#st:0`,
                    index: 0,
                    keyword: 'Given',
                    text: 'in-flight step',
                    timestamp: 1700003000010 + i
                });
            }
        }

        // Crash mid-burst
        store.applyEvent({
            type: 'run_errored',
            runId: crashRunId,
            timestamp: 1700003005000,
            error: { message: 'SIGKILL: Behave worker terminated abruptly', isHookOrProcessError: true }
        });

        // Flood 200 late/out-of-order events after terminal crash
        for (let i = 0; i < 200; i++) {
            store.applyEvent({
                type: 'scenario_finished',
                runId: crashRunId,
                scenarioId: `${crashRunId}#sc:${i}`,
                status: 'passed',
                durationMs: 1,
                endTime: 1700003006000 + i
            });
        }
        store.applyEvent({ type: 'run_finished', runId: crashRunId, status: 'passed', timestamp: 1700003007000 });

        const crashedRun = store.getRun(crashRunId);
        assertCondition(crashedRun.status === 'errored', `Terminal crash status must stay 'errored', got '${crashedRun.status}'`);
        assertCondition(
            crashedRun.scenarios.every((sc) => isTerminalScenarioStatus(sc.status)),
            'Zero pending/running scenarios may remain after mid-burst crash'
        );
        assertCondition(
            crashedRun.scenarios.every((sc) => sc.steps.every((st) => isTerminalStepStatus(st.status))),
            'Zero pending/running steps may remain after mid-burst crash'
        );
        assertCondition(
            (crashedRun.lateDiagnostics || []).length <= 50,
            `lateDiagnostics must stay capped at 50, got ${(crashedRun.lateDiagnostics || []).length}`
        );

        // 2. Evict crashedRun while user is inspecting it via 3 newer runs in ws-beta
        store.selectRun(crashRunId);
        for (let r = 0; r < 3; r++) {
            const nextId = `stress-beta-${r}`;
            store.applyEvent({
                type: 'run_started',
                runId: nextId,
                name: `Beta Run ${r}`,
                framework: 'Behave',
                mode: 'run',
                workspaceId: 'file:///ws-beta',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1700003010000 + r * 100
            });
            store.applyEvent({ type: 'run_finished', runId: nextId, status: 'passed', timestamp: 1700003010050 + r * 100 });
        }

        assertCondition(!store.getRun(crashRunId), 'Old crashed run must be evicted after 3 newer completed runs');
        assertCondition(
            store.getSelectedRun() && store.getSelectedRun().id !== crashRunId,
            'Selection must recover cleanly when inspected run is evicted'
        );

        // 3. Remove ws-beta workspace root and verify 100% purge & zero leaks
        const purged = store.removeWorkspaceFolder('file:///ws-beta');
        assertCondition(purged === 2, `Expected 2 ws-beta runs purged, got ${purged}`);
        const countsAfterPurge = store.getInternalResourceCounts();
        assertCondition(countsAfterPurge.runsById === 0 && countsAfterPurge.approxRetainedBytes === 0, 'Store must be empty after workspace purge');
        assertCondition(store.getSelectedRun() === undefined, 'Selected run must be undefined after purging all roots');

        controller.dispose();
        const ctrlCounts = controller.getLifecycleResourceCounts();
        assertCondition(ctrlCounts.disposed === true && !ctrlCounts.hasUpdateTimer && ctrlCounts.panelDisposables === 0, 'Controller disposal must leave zero leaked timers or disposables');
        assertCondition(panelTracker.activePanelListeners === 0, `Expected 0 leaked panel listeners, got ${panelTracker.activePanelListeners}`);

        const elapsedMs = round(performance.now() - tStart);
        const afterMem = forceGcAndSampleMemoryMB();

        return {
            name: 'Failure paths (mid-burst crash, late flood, eviction, ws purge)',
            passed: true,
            latencyMs: elapsedMs,
            details: {
                crashedScenariosFinalized: 1000,
                lateDiagnosticsCappedAt: (crashedRun.lateDiagnostics || []).length,
                purgedWorkspaceRuns: purged,
                activePanelListeners: panelTracker.activePanelListeners,
                heapBeforeMB: beforeMem.heapUsedMB,
                heapAfterMB: afterMem.heapUsedMB,
                heapDeltaMB: round(afterMem.heapUsedMB - beforeMem.heapUsedMB)
            }
        };
    } finally {
        controller.dispose();
        symCache.dispose();
        store.dispose();
    }
}

async function main() {
    const startedAt = new Date().toISOString();
    const overallStart = performance.now();
    const results = [];

    const scenarios = [
        runLargeWorkspaceStress,
        runLargeOutlineStress,
        runEventBurstStress,
        runLongLogsStress,
        runFailurePathsStress
    ];

    let allPassed = true;
    for (const runScenario of scenarios) {
        try {
            const result = await runScenario();
            results.push(result);
        } catch (err) {
            allPassed = false;
            results.push({
                name: runScenario.name,
                passed: false,
                error: err && err.message ? err.message : String(err)
            });
        }
    }

    const totalMs = round(performance.now() - overallStart);
    const finalMem = forceGcAndSampleMemoryMB();

    const report = {
        suite: 'large-workspace-and-execution-stress',
        recordedAt: startedAt,
        gcExposed: typeof global.gc === 'function',
        nodeVersion: process.version,
        platform: `${process.platform} ${os.release()} (${process.arch})`,
        totalMs,
        finalMemoryMB: finalMem,
        allPassed,
        scenarios: results
    };

    if (reportOutPath) {
        fs.mkdirSync(path.dirname(reportOutPath), { recursive: true });
        fs.writeFileSync(reportOutPath, JSON.stringify(report, null, 2), 'utf8');
    }

    if (jsonMode) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        console.log('\n=== Large Workspace & Execution Stress Suite ===');
        console.log(`Node ${report.nodeVersion} | ${report.platform} | --expose-gc: ${report.gcExposed ? 'yes' : 'no'}\n`);
        for (const r of results) {
            if (r.passed) {
                console.log(`[PASS] ${r.name} (${r.latencyMs} ms)`);
                console.log(`       ${JSON.stringify(r.details)}`);
            } else {
                console.error(`[FAIL] ${r.name}: ${r.error}`);
            }
        }
        console.log(`\nTotal elapsed: ${totalMs} ms | Final heapUsed: ${finalMem.heapUsedMB} MB | RSS: ${finalMem.rssMB} MB`);
        console.log(`Overall result: ${allPassed ? 'PASS' : 'FAIL'}\n`);
    }

    if (!allPassed) {
        process.exit(1);
    }
}

main().catch((err) => {
    console.error(err);
    process.exit(1);
});
