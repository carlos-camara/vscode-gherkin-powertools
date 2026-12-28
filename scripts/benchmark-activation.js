#!/usr/bin/env node
/**
 * Repeatable Activation & Startup Performance Benchmark.
 *
 * Measures:
 * 1. Cold CJS bundle load (`require(bundlePath)`) in an isolated fresh Node process
 * 2. Cold & warm `activate()` latency across:
 *    - No-Gherkin workspace (0 features, 0 steps)
 *    - Normal workspace (25 features, 10 step files)
 *    - Large workspace (200 features, 50 step files)
 * 3. `vscode.workspace.findFiles` call count during activation + deferred bootstrap
 *    (detecting duplicate workspace scans)
 * 4. Optional Execution Inspector deferral (`webviewPanelsCreated === 0`,
 *    `inspectorControllerCreated === false` when panel is never opened)
 *
 * Usage:
 *   node scripts/benchmark-activation.js
 *   node scripts/benchmark-activation.js --bundle <path/to/dist/extension.js> --json
 */

'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const cp = require('child_process');
const { performance } = require('perf_hooks');

const ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
    const opts = {
        bundlePath: path.join(ROOT, 'dist', 'extension.js'),
        json: false,
        singleProcess: false
    };
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === '--json') {
            opts.json = true;
        } else if (a === '--single-process') {
            opts.singleProcess = true;
        } else if (a === '--bundle' && argv[i + 1]) {
            opts.bundlePath = path.resolve(argv[++i]);
        }
    }
    return opts;
}

function makeBenchUri(fsPath) {
    const normalized = fsPath.replace(/\\/g, '/');
    const urlPath = normalized.startsWith('/') ? normalized : `/${normalized}`;
    return {
        scheme: 'file',
        authority: '',
        path: urlPath,
        query: '',
        fragment: '',
        fsPath,
        toString() { return `file://${urlPath}`; },
        with(change) {
            return makeBenchUri(change && change.path ? change.path : fsPath);
        }
    };
}

function createVscodeShim(workspaceRoot, fileInventory) {
    const counters = {
        findFilesCalls: 0,
        findFilesPatterns: [],
        watchersCreated: 0,
        webviewPanelsCreated: 0,
        treeViewsCreated: 0,
        commandsRegistered: 0,
        providersRegistered: 0,
        testControllersCreated: 0
    };

    class EventEmitter {
        constructor() { this._listeners = new Set(); }
        get event() {
            return (listener) => {
                this._listeners.add(listener);
                return { dispose: () => { this._listeners.delete(listener); } };
            };
        }
        fire(data) {
            for (const l of Array.from(this._listeners)) {
                try { l(data); } catch { /* ignore */ }
            }
        }
        dispose() { this._listeners.clear(); }
    }

    class CancellationTokenSource {
        constructor() {
            this._emitter = new EventEmitter();
            this._cancelled = false;
            this.token = {
                get isCancellationRequested() { return this._cancelled; },
                onCancellationRequested: this._emitter.event
            };
            Object.defineProperty(this.token, 'isCancellationRequested', {
                get: () => this._cancelled
            });
        }
        cancel() {
            if (!this._cancelled) {
                this._cancelled = true;
                this._emitter.fire();
            }
        }
        dispose() { this._emitter.dispose(); }
    }

    class Position {
        constructor(line, character) { this.line = line; this.character = character; }
    }
    class Range {
        constructor(start, end, endLine, endChar) {
            if (typeof start === 'number') {
                this.start = new Position(start, end);
                this.end = new Position(endLine, endChar);
            } else {
                this.start = start;
                this.end = end;
            }
        }
        contains() { return false; }
    }
    class Location {
        constructor(uri, range) { this.uri = uri; this.range = range; }
    }
    class ThemeIcon { constructor(id, color) { this.id = id; this.color = color; } }
    class ThemeColor { constructor(id) { this.id = id; } }
    class MarkdownString {
        constructor(v = '') { this.value = v; }
        appendMarkdown(v) { this.value += v; return this; }
        appendCodeblock(v) { this.value += v; return this; }
    }
    class TreeItem {
        constructor(label, state) { this.label = label; this.collapsibleState = state; }
    }
    class CompletionItem { constructor(label, kind) { this.label = label; this.kind = kind; } }
    class CodeLens { constructor(range, command) { this.range = range; this.command = command; } }
    class InlayHint { constructor(pos, label, kind) { this.position = pos; this.label = label; this.kind = kind; } }
    class DocumentSymbol { constructor(name, detail, kind, range, sel) { this.name = name; this.detail = detail; this.kind = kind; this.range = range; this.selectionRange = sel; this.children = []; } }
    class FoldingRange { constructor(start, end, kind) { this.start = start; this.end = end; this.kind = kind; } }
    class Hover { constructor(contents, range) { this.contents = contents; this.range = range; } }
    class SnippetString { constructor(value = '') { this.value = value; } }
    class WorkspaceEdit { replace() {} insert() {} delete() {} get size() { return 0; } }
    class TextEdit { static replace(r, t) { return { range: r, newText: t }; } static insert(p, t) { return { range: p, newText: t }; } }
    class CodeAction { constructor(title, kind) { this.title = title; this.kind = kind; } }
    class TestMessage { constructor(msg) { this.message = msg; } }
    class TestTag { constructor(id) { this.id = id; } }
    class RelativePattern {
        constructor(base, pattern) {
            this.base = typeof base === 'string' ? base : (base.uri ? base.uri.fsPath : base.fsPath);
            this.pattern = pattern;
        }
    }
    class Diagnostic {
        constructor(range, message, severity = 0) {
            this.range = range;
            this.message = message;
            this.severity = severity;
        }
    }
    class CodeActionKind {
        constructor(v) { this.value = v; }
    }
    CodeActionKind.QuickFix = new CodeActionKind('quickfix');
    CodeActionKind.SourceFixAll = new CodeActionKind('source.fixAll');
    CodeActionKind.RefactorExtract = new CodeActionKind('refactor.extract');
    CodeActionKind.RefactorRewrite = new CodeActionKind('refactor.rewrite');

    const rootUri = makeBenchUri(workspaceRoot);
    const wsFolder = { uri: rootUri, name: path.basename(workspaceRoot), index: 0 };
    const noopEvent = () => ({ dispose() {} });
    const createWatcher = () => {
        counters.watchersCreated++;
        return {
            onDidCreate: noopEvent,
            onDidChange: noopEvent,
            onDidDelete: noopEvent,
            dispose() {}
        };
    };

    const shim = {
        version: '1.93.0',
        Uri: {
            file: makeBenchUri,
            parse: (s) => makeBenchUri(String(s).replace(/^file:\/\//i, '')),
            joinPath: (base, ...segs) => makeBenchUri(path.join(base.fsPath, ...segs))
        },
        Position,
        Range,
        Location,
        ThemeIcon,
        ThemeColor,
        MarkdownString,
        TreeItem,
        CompletionItem,
        CompletionItemKind: { Method: 1, Function: 2, Snippet: 14, Keyword: 13, Value: 11, Property: 9, Reference: 17 },
        CodeLens,
        InlayHint,
        InlayHintKind: { Type: 1, Parameter: 2 },
        DocumentSymbol,
        SymbolKind: { Module: 1, Class: 4, Method: 5, Property: 6, Function: 11, String: 14 },
        FoldingRange,
        FoldingRangeKind: { Comment: 1, Imports: 2, Region: 3 },
        Hover,
        SnippetString,
        WorkspaceEdit,
        TextEdit,
        CodeAction,
        TestMessage,
        TestTag,
        TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
        RelativePattern,
        EventEmitter,
        CancellationTokenSource,
        Diagnostic,
        DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
        DecorationRangeBehavior: {
            OpenOpen: 0,
            ClosedClosed: 1,
            OpenClosed: 2,
            ClosedOpen: 3
        },
        CodeActionKind,
        TestRunProfileKind: { Run: 1, Debug: 2, Coverage: 3 },
        ViewColumn: { One: 1, Beside: -2 },
        StatusBarAlignment: { Left: 1, Right: 2 },
        ConfigurationTarget: { Global: 1, Workspace: 2, WorkspaceFolder: 3 },
        workspace: {
            isTrusted: true,
            workspaceFolders: [wsFolder],
            textDocuments: [],
            getWorkspaceFolder: () => wsFolder,
            asRelativePath: (u) => path.relative(workspaceRoot, typeof u === 'string' ? u : u.fsPath).replace(/\\/g, '/'),
            getConfiguration: () => ({
                get: (_k, def) => def,
                inspect: () => undefined,
                update: async () => {}
            }),
            createFileSystemWatcher: createWatcher,
            findFiles: async (pattern) => {
                counters.findFilesCalls++;
                const pat = typeof pattern === 'string' ? pattern : pattern.pattern;
                counters.findFilesPatterns.push(pat);
                if (pat.includes('.feature')) {
                    return fileInventory.features;
                }
                if (pat.includes('environment.py')) {
                    return fileInventory.environments;
                }
                if (pat.includes('.py')) {
                    return fileInventory.steps;
                }
                return [];
            },
            fs: {
                stat: async (u) => {
                    const st = await fs.promises.stat(u.fsPath);
                    return { type: st.isDirectory() ? 2 : 1, ctime: st.ctimeMs, mtime: st.mtimeMs, size: st.size };
                },
                readFile: async (u) => fs.promises.readFile(u.fsPath)
            },
            onDidChangeConfiguration: noopEvent,
            onDidOpenTextDocument: noopEvent,
            onDidChangeTextDocument: noopEvent,
            onDidCloseTextDocument: noopEvent,
            onDidChangeWorkspaceFolders: noopEvent,
            onDidSaveTextDocument: noopEvent
        },
        window: {
            activeTextEditor: undefined,
            visibleTextEditors: [],
            createOutputChannel: () => ({ appendLine() {}, append() {}, show() {}, clear() {}, dispose() {} }),
            createTextEditorDecorationType: () => ({ dispose() {} }),
            createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
            createTreeView: () => {
                counters.treeViewsCreated++;
                return {
                    visible: false,
                    badge: undefined,
                    onDidChangeVisibility: noopEvent,
                    dispose() {}
                };
            },
            createWebviewPanel: () => {
                counters.webviewPanelsCreated++;
                return {
                    visible: true,
                    webview: { html: '', onDidReceiveMessage: noopEvent, postMessage: async () => true, cspSource: 'test' },
                    onDidDispose: noopEvent,
                    onDidChangeViewState: noopEvent,
                    reveal() {},
                    dispose() {}
                };
            },
            showInformationMessage: async () => undefined,
            showWarningMessage: async () => undefined,
            showErrorMessage: async () => undefined,
            onDidChangeActiveTextEditor: noopEvent,
            onDidChangeVisibleTextEditors: noopEvent,
            onDidChangeTextEditorSelection: noopEvent
        },
        languages: {
            createDiagnosticCollection: () => ({
                set() {}, delete() {}, clear() {}, forEach() {}, dispose() {}
            }),
            registerCodeLensProvider: () => { counters.providersRegistered++; return { dispose() {} }; },
            registerRenameProvider: () => { counters.providersRegistered++; return { dispose() {} }; },
            registerReferenceProvider: () => { counters.providersRegistered++; return { dispose() {} }; },
            registerDocumentFormattingEditProvider: () => { counters.providersRegistered++; return { dispose() {} }; },
            registerDocumentRangeFormattingEditProvider: () => { counters.providersRegistered++; return { dispose() {} }; },
            registerOnTypeFormattingEditProvider: () => { counters.providersRegistered++; return { dispose() {} }; },
            registerDocumentSymbolProvider: () => { counters.providersRegistered++; return { dispose() {} }; },
            registerFoldingRangeProvider: () => { counters.providersRegistered++; return { dispose() {} }; },
            registerDefinitionProvider: () => { counters.providersRegistered++; return { dispose() {} }; },
            registerCompletionItemProvider: () => { counters.providersRegistered++; return { dispose() {} }; },
            registerHoverProvider: () => { counters.providersRegistered++; return { dispose() {} }; },
            registerCodeActionsProvider: () => { counters.providersRegistered++; return { dispose() {} }; },
            registerInlayHintsProvider: () => { counters.providersRegistered++; return { dispose() {} }; }
        },
        commands: {
            registerCommand: () => { counters.commandsRegistered++; return { dispose() {} }; },
            executeCommand: async () => undefined
        },
        tests: {
            createTestController: () => {
                counters.testControllersCreated++;
                const items = new Map();
                return {
                    items: {
                        get: (id) => items.get(id),
                        add: (it) => items.set(it.id, it),
                        delete: (id) => items.delete(id),
                        replace: () => items.clear(),
                        forEach: (cb) => items.forEach(cb),
                        get size() { return items.size; }
                    },
                    createTestItem: (id, label, uri) => ({ id, label, uri, children: { add() {}, replace() {}, forEach() {} } }),
                    createRunProfile: () => ({ dispose() {} }),
                    dispose() {}
                };
            }
        },
        tasks: {
            onDidStartTask: noopEvent,
            onDidEndTask: noopEvent,
            onDidEndTaskProcess: noopEvent
        },
        debug: {
            onDidStartDebugSession: noopEvent,
            onDidTerminateDebugSession: noopEvent
        },
        extensions: {
            getExtension: () => undefined
        }
    };

    return { shim, counters };
}

function generateFixtureWorkspace(baseDir, featureCount, stepCount) {
    fs.mkdirSync(baseDir, { recursive: true });
    const features = [];
    const steps = [];
    if (featureCount > 0) {
        const fDir = path.join(baseDir, 'features');
        fs.mkdirSync(fDir, { recursive: true });
        for (let i = 0; i < featureCount; i++) {
            const p = path.join(fDir, `feat_${i}.feature`);
            fs.writeFileSync(
                p,
                `Feature: Feature ${i}\n  Scenario: Scenario ${i}\n    Given step ${i % Math.max(1, stepCount)} is ready\n`,
                'utf8'
            );
            features.push(makeBenchUri(p));
        }
    }
    if (stepCount > 0) {
        const sDir = path.join(baseDir, 'features', 'steps');
        fs.mkdirSync(sDir, { recursive: true });
        for (let i = 0; i < stepCount; i++) {
            const p = path.join(sDir, `steps_${i}.py`);
            fs.writeFileSync(
                p,
                `from behave import given\n@given("step ${i} is ready")\ndef step_${i}(context): pass\n`,
                'utf8'
            );
            steps.push(makeBenchUri(p));
        }
    }
    return { features, steps, environments: [] };
}

function generateMixedFixtureWorkspace(baseDir, behaveFeatureCount, pytestFeatureCount) {
    fs.mkdirSync(baseDir, { recursive: true });
    const features = [];
    const steps = [];
    // Behave subproject
    const bFeatDir = path.join(baseDir, 'behave_app', 'features');
    const bStepDir = path.join(bFeatDir, 'steps');
    fs.mkdirSync(bStepDir, { recursive: true });
    fs.writeFileSync(path.join(baseDir, 'behave_app', 'behave.ini'), '[behave]\npaths = features\n', 'utf8');
    for (let i = 0; i < behaveFeatureCount; i++) {
        const p = path.join(bFeatDir, `behave_${i}.feature`);
        fs.writeFileSync(p, `Feature: Behave ${i}\n  Scenario: Scenario ${i}\n    Given behave step ${i % 10}\n`, 'utf8');
        features.push(makeBenchUri(p));
    }
    for (let i = 0; i < 10; i++) {
        const p = path.join(bStepDir, `steps_${i}.py`);
        fs.writeFileSync(p, `from behave import given\n@given("behave step ${i}")\ndef step_${i}(context): pass\n`, 'utf8');
        steps.push(makeBenchUri(p));
    }
    // pytest-bdd subproject with nested conftest.py
    const pRoot = path.join(baseDir, 'pytest_app');
    const pFeatDir = path.join(pRoot, 'features');
    const pTestsDir = path.join(pRoot, 'tests', 'nested');
    fs.mkdirSync(pFeatDir, { recursive: true });
    fs.mkdirSync(pTestsDir, { recursive: true });
    fs.writeFileSync(path.join(pRoot, 'pyproject.toml'), '[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n', 'utf8');
    fs.writeFileSync(path.join(pRoot, 'conftest.py'), 'import pytest\nfrom pytest_bdd import given\n@given("root fixture step")\ndef root_step(): pass\n', 'utf8');
    fs.writeFileSync(path.join(pTestsDir, 'conftest.py'), 'import pytest\n@pytest.fixture\ndef nested_fix(): return 1\n', 'utf8');
    for (let i = 0; i < pytestFeatureCount; i++) {
        const p = path.join(pFeatDir, `pytest_${i}.feature`);
        fs.writeFileSync(p, `Feature: Pytest ${i}\n  Scenario: Scenario ${i}\n    Given root fixture step\n`, 'utf8');
        features.push(makeBenchUri(p));
    }
    const testMod = path.join(pTestsDir, 'test_all.py');
    fs.writeFileSync(testMod, 'from pytest_bdd import scenarios\nscenarios("../../features")\n', 'utf8');
    steps.push(makeBenchUri(testMod));
    return { features, steps, environments: [] };
}

function createExtensionContext() {
    const state = new Map();
    return {
        subscriptions: [],
        globalState: {
            get: (k, def) => (state.has(k) ? state.get(k) : def),
            update: async (k, v) => { state.set(k, v); }
        },
        workspaceState: {
            get: (k, def) => (state.has(k) ? state.get(k) : def),
            update: async (k, v) => { state.set(k, v); }
        },
        extensionUri: makeBenchUri(ROOT),
        extensionPath: ROOT
    };
}

async function runSingleProcessMeasurements(bundlePath) {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-act-bench-'));
    const origLoad = Module._load;
    let activeShim = null;
    const vscodeProxy = new Proxy({}, {
        get(_target, prop) {
            return activeShim ? activeShim[prop] : undefined;
        },
        has(_target, prop) {
            return activeShim ? (prop in activeShim) : false;
        },
        ownKeys() {
            return activeShim ? Reflect.ownKeys(activeShim) : [];
        },
        getOwnPropertyDescriptor(_target, prop) {
            return activeShim ? Object.getOwnPropertyDescriptor(activeShim, prop) : undefined;
        }
    });

    Module._load = function (request, parent, isMain) {
        if (request === 'vscode') {
            return vscodeProxy;
        }
        return origLoad.apply(this, arguments);
    };

    try {
        // Prepare 3 fixture workspaces before measuring module load
        const wsEmptyDir = path.join(tmpBase, 'ws-empty');
        const wsNormalDir = path.join(tmpBase, 'ws-normal');
        const wsLargeDir = path.join(tmpBase, 'ws-large');
        const wsMixedDir = path.join(tmpBase, 'ws-mixed');
        const invEmpty = generateFixtureWorkspace(wsEmptyDir, 0, 0);
        const invNormal = generateFixtureWorkspace(wsNormalDir, 25, 10);
        const invLarge = generateFixtureWorkspace(wsLargeDir, 200, 50);
        const invMixed = generateMixedFixtureWorkspace(wsMixedDir, 100, 100);

        const initialEnv = createVscodeShim(wsEmptyDir, invEmpty);
        activeShim = initialEnv.shim;

        // 1. Measure cold CJS require(bundlePath)
        const tReq0 = performance.now();
        const ext = require(bundlePath);
        const moduleLoadMs = performance.now() - tReq0;
        const bundleBytes = fs.statSync(bundlePath).size;

        async function runScenario(label, wsDir, inv, runBootstrap) {
            const { shim, counters } = createVscodeShim(wsDir, inv);
            activeShim = shim;
            const ctx = createExtensionContext();
            // Pretend first-run welcome has already run so interactive dialogs don't skew
            await ctx.globalState.update('gherkinPowerTools.hasRunOnboarding', true);

            const tAct0 = performance.now();
            await ext.activate(ctx, { bootstrapDelayMs: runBootstrap ? 5 : 60_000, skipOnboarding: false });
            const activateMs = performance.now() - tAct0;

            if (runBootstrap) {
                if (typeof ext.getStartupMetrics === 'function') {
                    const deadline = Date.now() + 2000;
                    while (Date.now() < deadline) {
                        const state = ext.getStartupMetrics().deferredBootstrapState;
                        if (state === 'finished' || state === 'disposed') {
                            break;
                        }
                        await new Promise(r => setTimeout(r, 15));
                    }
                    // Allow chained post-bootstrap onboarding microtasks/probes to finish
                    await new Promise(r => setTimeout(r, 80));
                } else {
                    await new Promise(r => setTimeout(r, 350));
                }
            }

            const inspectorInstantiated = typeof ext.getStartupMetrics === 'function'
                ? ext.getStartupMetrics().inspectorInstantiated
                : null;

            const result = {
                label,
                activateMs: Number(activateMs.toFixed(2)),
                findFilesCalls: counters.findFilesCalls,
                watchersCreated: counters.watchersCreated,
                webviewPanelsCreated: counters.webviewPanelsCreated,
                treeViewsCreated: counters.treeViewsCreated,
                inspectorInstantiated
            };

            if (typeof ext.deactivate === 'function') {
                ext.deactivate();
            }
            for (const sub of ctx.subscriptions) {
                try { sub.dispose(); } catch { /* ignore */ }
            }
            return result;
        }

        const coldEmpty = await runScenario('Cold activation (No-Gherkin workspace)', wsEmptyDir, invEmpty, true);
        const warmEmpty = await runScenario('Warm activation (No-Gherkin workspace)', wsEmptyDir, invEmpty, true);
        const normalWs = await runScenario('Activation + Bootstrap (Normal 25F / 10S)', wsNormalDir, invNormal, true);
        const largeWs = await runScenario('Activation + Bootstrap (Large 200F / 50S)', wsLargeDir, invLarge, true);
        const mixedWs = await runScenario('Activation + Bootstrap (Mixed 100B + 100P)', wsMixedDir, invMixed, true);

        return {
            recordedAt: new Date().toISOString(),
            bundlePath,
            bundleKB: Number((bundleBytes / 1024).toFixed(2)),
            moduleLoadMs: Number(moduleLoadMs.toFixed(2)),
            nodeVersion: process.version,
            platform: `${process.platform} ${process.arch}`,
            cpu: os.cpus()[0]?.model || 'unknown',
            scenarios: [coldEmpty, warmEmpty, normalWs, largeWs, mixedWs]
        };
    } finally {
        Module._load = origLoad;
        fs.rmSync(tmpBase, { recursive: true, force: true });
    }
}

async function main() {
    const opts = parseArgs(process.argv.slice(2));
    if (!fs.existsSync(opts.bundlePath)) {
        console.error(`Bundle not found: ${opts.bundlePath}. Run "npm run esbuild -- --production" first.`);
        process.exit(1);
    }

    if (opts.singleProcess) {
        const report = await runSingleProcessMeasurements(opts.bundlePath);
        process.stdout.write(`\n__ACT_BENCH_JSON__${JSON.stringify(report)}\n`);
        return;
    }

    // Run 3 fresh isolated child processes and compute median cold module load & activation
    const runs = [];
    for (let i = 0; i < 3; i++) {
        const raw = cp.execFileSync(
            process.execPath,
            [__filename, '--single-process', '--bundle', opts.bundlePath],
            { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }
        );
        const markerLine = raw.split(/\r?\n/).find(l => l.startsWith('__ACT_BENCH_JSON__'));
        if (!markerLine) {
            throw new Error(`Missing benchmark JSON output marker in child stdout:\n${raw}`);
        }
        runs.push(JSON.parse(markerLine.slice('__ACT_BENCH_JSON__'.length)));
    }

    const median = (arr) => {
        const s = [...arr].sort((a, b) => a - b);
        return s[Math.floor(s.length / 2)];
    };

    const summary = {
        recordedAt: runs[runs.length - 1].recordedAt,
        bundlePath: opts.bundlePath,
        bundleKB: runs[0].bundleKB,
        nodeVersion: runs[0].nodeVersion,
        platform: runs[0].platform,
        cpu: runs[0].cpu,
        moduleLoadMsMedian: median(runs.map(r => r.moduleLoadMs)),
        scenarios: runs[0].scenarios.map((sc, idx) => ({
            label: sc.label,
            activateMsMedian: median(runs.map(r => r.scenarios[idx].activateMs)),
            findFilesCalls: runs[0].scenarios[idx].findFilesCalls,
            watchersCreated: runs[0].scenarios[idx].watchersCreated,
            webviewPanelsCreated: runs[0].scenarios[idx].webviewPanelsCreated,
            inspectorInstantiated: runs[0].scenarios[idx].inspectorInstantiated
        }))
    };

    if (opts.json) {
        console.log(JSON.stringify(summary, null, 2));
        return;
    }

    console.log('### Activation & Startup Benchmark Report\n');
    console.log(`- **Bundle:** \`${path.basename(summary.bundlePath)}\` (${summary.bundleKB} KB)`);
    console.log(`- **Cold Module Load (median of 3):** \`${summary.moduleLoadMsMedian} ms\``);
    console.log(`- **Runtime:** Node \`${summary.nodeVersion}\` on \`${summary.platform}\` (${summary.cpu})\n`);
    console.log('| Scenario | Activate (ms) | `findFiles` Calls | Watchers | Webviews | Inspector Eager? |');
    console.log('|---|---:|---:|---:|---:|:---:|');
    for (const s of summary.scenarios) {
        console.log(
            `| ${s.label} | ${s.activateMsMedian} | ${s.findFilesCalls} | ${s.watchersCreated} | ${s.webviewPanelsCreated} | ${s.inspectorInstantiated === null ? 'n/a' : String(s.inspectorInstantiated)} |`
        );
    }
}

main().catch(err => {
    console.error(err);
    process.exit(1);
});
