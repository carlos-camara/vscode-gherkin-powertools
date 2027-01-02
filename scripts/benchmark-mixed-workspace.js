#!/usr/bin/env node
'use strict';

/**
 * Repeatable benchmark harness comparing Behave-only baseline vs mixed
 * Behave + pytest-bdd workspaces (with nested conftest.py hierarchies,
 * excluded-folder noise, rapid typing edits, completion hot paths, and
 * real committed fixtures) on the same machine.
 *
 * Reports exact distributions (min / p50 / p95 / max), cache hit counts,
 * invalidation scope isolation, and dataset specifications.
 *
 * Usage:
 *   npm run bench:mixed
 *   node scripts/benchmark-mixed-workspace.js [--json] [--out-dir <compiledOutDir>]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { performance } = require('perf_hooks');

const args = process.argv.slice(2);
const jsonMode = args.includes('--json');
const outDirFlagIdx = args.indexOf('--out-dir');
const repoRoot = path.resolve(__dirname, '..');
const outRoot = outDirFlagIdx >= 0 && args[outDirFlagIdx + 1]
    ? path.resolve(args[outDirFlagIdx + 1])
    : path.join(repoRoot, 'out');

if (
    !fs.existsSync(path.join(outRoot, 'frameworks', 'pytestBddEditorService.js')) ||
    !fs.existsSync(path.join(outRoot, 'frameworks', 'pytestBddDiscovery.js'))
) {
    console.error(`Compiled output not found in ${outRoot}. Run \`npm run compile\` first.`);
    process.exit(1);
}

// Install minimal deterministic `vscode` shim backed by real disk I/O
const originalResolveFilename = Module._resolveFilename;
const vscodeShimId = '__gherkin_mixed_bench_vscode_shim__';
Module._resolveFilename = function patchedResolve(request, parent, isMain, options) {
    if (request === 'vscode') {
        return vscodeShimId;
    }
    return originalResolveFilename.call(this, request, parent, isMain, options);
};

class BenchEventEmitter {
    constructor() {
        this._listeners = [];
        this.event = (listener) => {
            this._listeners.push(listener);
            return {
                dispose: () => {
                    const idx = this._listeners.indexOf(listener);
                    if (idx >= 0) {
                        this._listeners.splice(idx, 1);
                    }
                }
            };
        };
    }
    fire(data) {
        for (const l of [...this._listeners]) {
            l(data);
        }
    }
    dispose() {
        this._listeners.length = 0;
    }
}

class BenchCancellationTokenSource {
    constructor() {
        this._emitter = new BenchEventEmitter();
        this._cancelled = false;
        this.token = {
            get isCancellationRequested() {
                return false;
            },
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
    dispose() {
        this._emitter.dispose();
    }
}

class BenchPosition {
    constructor(line, character) {
        this.line = line;
        this.character = character;
    }
}

class BenchRange {
    constructor(startLine, startChar, endLine, endChar) {
        if (startLine instanceof BenchPosition) {
            this.start = startLine;
            this.end = startChar;
        } else {
            this.start = new BenchPosition(startLine, startChar);
            this.end = new BenchPosition(endLine, endChar);
        }
    }
}

class BenchDiagnostic {
    constructor(range, message, severity = 0) {
        this.range = range;
        this.message = message;
        this.severity = severity;
    }
}

class BenchCompletionItem {
    constructor(label, kind) {
        this.label = label;
        this.kind = kind;
    }
}

class BenchSnippetString {
    constructor(value = '') {
        this.value = value;
    }
    appendText(t) {
        this.value += t;
        return this;
    }
    appendPlaceholder(t, n) {
        this.value += `\${${n}:${t}}`;
        return this;
    }
}

class BenchMarkdownString {
    constructor(value = '') {
        this.value = value;
    }
    appendMarkdown(v) {
        this.value += v;
        return this;
    }
    appendCodeblock(v) {
        this.value += `\n\`\`\`\n${v}\n\`\`\`\n`;
        return this;
    }
}

class BenchUri {
    constructor(scheme, authority, p, fsPathOverride) {
        this.scheme = scheme;
        this.authority = authority;
        this.path = p;
        this.fsPath = fsPathOverride || p;
    }
    toString() {
        return `${this.scheme}://${this.authority}${this.path}`;
    }
    with(change) {
        return new BenchUri(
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
            return new BenchUri(scheme, authority, p, fsP);
        }
        return BenchUri.file(str);
    }
    static file(fsPath) {
        const resolved = path.resolve(String(fsPath));
        const normalized = resolved.replace(/\\/g, '/');
        const withSlash = normalized.startsWith('/') ? normalized : `/${normalized}`;
        const encoded = withSlash.replace(/^\/([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}%3A`);
        return new BenchUri('file', '', encoded, resolved);
    }
}

class BenchRelativePattern {
    constructor(base, pattern) {
        this.baseUri = base && base.uri ? base.uri : base;
        this.base = this.baseUri ? this.baseUri.fsPath : String(base);
        this.pattern = pattern;
    }
}

let activeWorkspaceFolders = [];
let activeTextDocuments = [];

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

const vscodeShim = {
    EventEmitter: BenchEventEmitter,
    CancellationTokenSource: BenchCancellationTokenSource,
    Position: BenchPosition,
    Range: BenchRange,
    Diagnostic: BenchDiagnostic,
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    CompletionItem: BenchCompletionItem,
    CompletionItemKind: { Method: 1, Function: 2, Snippet: 14, Keyword: 13, Value: 11, Property: 9, Reference: 17 },
    SnippetString: BenchSnippetString,
    MarkdownString: BenchMarkdownString,
    Uri: BenchUri,
    RelativePattern: BenchRelativePattern,
    window: {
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
        get workspaceFolders() {
            return activeWorkspaceFolders;
        },
        get textDocuments() {
            return activeTextDocuments;
        },
        getConfiguration: () => ({
            get: (_key, defaultVal) => defaultVal
        }),
        getWorkspaceFolder: (uri) => {
            if (!uri) {
                return undefined;
            }
            const targetNorm = path.resolve(uri.fsPath || '').toLowerCase();
            let best;
            for (const folder of activeWorkspaceFolders) {
                const rootNorm = path.resolve(folder.uri.fsPath).toLowerCase();
                if (targetNorm === rootNorm || targetNorm.startsWith(rootNorm + path.sep)) {
                    if (!best || rootNorm.length > path.resolve(best.uri.fsPath).length) {
                        best = folder;
                    }
                }
            }
            return best;
        },
        asRelativePath: (uriOrPath) => {
            const p = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.fsPath;
            const folder = activeWorkspaceFolders[0];
            return folder ? path.relative(folder.uri.fsPath, p).replace(/\\/g, '/') : p;
        },
        fs: {
            readFile: async (uri) => fs.promises.readFile(uri.fsPath),
            stat: async (uri) => {
                const st = await fs.promises.stat(uri.fsPath);
                return { type: st.isDirectory() ? 2 : 1, ctime: st.ctimeMs, mtime: st.mtimeMs, size: st.size };
            }
        },
        findFiles: async (include) => {
            const baseDir = include instanceof BenchRelativePattern ? include.base : activeWorkspaceFolders[0]?.uri.fsPath;
            const pattern = include instanceof BenchRelativePattern ? include.pattern : String(include);
            if (!baseDir) {
                return [];
            }
            const allFiles = walkDirRecursive(baseDir);
            const matched = [];
            for (const full of allFiles) {
                const rel = path.relative(baseDir, full).replace(/\\/g, '/');
                if (pattern.endsWith('.feature') && rel.endsWith('.feature')) {
                    matched.push(BenchUri.file(full));
                } else if (pattern.includes('steps') && pattern.endsWith('.py') && /(?:^|\/)steps\/.*\.py$/i.test(rel)) {
                    matched.push(BenchUri.file(full));
                } else if (pattern.endsWith('.py') && rel.endsWith('.py')) {
                    matched.push(BenchUri.file(full));
                }
            }
            return matched;
        }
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
const { WorkspaceEventBus } = require(path.join(outRoot, 'eventBus.js'));
const { PytestBddDiscoveryService } = require(path.join(outRoot, 'frameworks', 'pytestBddDiscovery.js'));
const { PytestBddEditorIntelligenceService } = require(path.join(outRoot, 'frameworks', 'pytestBddEditorService.js'));

function computeDistribution(samples) {
    if (!samples.length) {
        return { count: 0, minMs: 0, p50Ms: 0, p95Ms: 0, maxMs: 0 };
    }
    const sorted = [...samples].sort((a, b) => a - b);
    const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
    return {
        count: sorted.length,
        minMs: Number(sorted[0].toFixed(3)),
        p50Ms: Number(pick(0.5).toFixed(3)),
        p95Ms: Number(pick(0.95).toFixed(3)),
        maxMs: Number(sorted[sorted.length - 1].toFixed(3))
    };
}

function makeMockDocument(fsPath, initialText) {
    let text = initialText;
    let version = 1;
    const uri = BenchUri.file(fsPath);
    return {
        uri,
        fileName: fsPath,
        languageId: fsPath.endsWith('.feature') ? 'feature' : 'python',
        isClosed: false,
        get version() {
            return version;
        },
        getText() {
            return text;
        },
        setText(next) {
            text = next;
            version++;
        },
        lineAt(line) {
            const lines = text.split(/\r?\n/);
            return { text: lines[line] || '' };
        }
    };
}

function generateBehaveProject(rootDir, featureCount, stepModuleCount) {
    const featDir = path.join(rootDir, 'features');
    const stepDir = path.join(featDir, 'steps');
    fs.mkdirSync(stepDir, { recursive: true });
    fs.writeFileSync(path.join(rootDir, 'behave.ini'), '[behave]\npaths = features\n', 'utf8');

    for (let s = 0; s < stepModuleCount; s++) {
        const lines = ['from behave import given, when, then', ''];
        for (let k = 0; k < 5; k++) {
            lines.push(`@given("behave precondition ${s}_${k}")`);
            lines.push(`def step_g_${s}_${k}(context): pass`);
            lines.push(`@when("behave action ${s}_${k} with {value}")`);
            lines.push(`def step_w_${s}_${k}(context, value): pass`);
            lines.push(`@then("behave outcome ${s}_${k}")`);
            lines.push(`def step_t_${s}_${k}(context): pass`);
        }
        fs.writeFileSync(path.join(stepDir, `steps_${s}.py`), lines.join('\n'), 'utf8');
    }

    const featurePaths = [];
    for (let f = 0; f < featureCount; f++) {
        const mod = f % stepModuleCount;
        const lines = [`Feature: Behave Domain ${f}`, ''];
        for (let sc = 0; sc < 3; sc++) {
            const k = sc % 5;
            lines.push(`  @smoke @behave_${f}`);
            lines.push(`  Scenario: Behave workflow ${f}-${sc}`);
            lines.push(`    Given behave precondition ${mod}_${k}`);
            lines.push(`    When behave action ${mod}_${k} with "val-${sc}"`);
            lines.push(`    Then behave outcome ${mod}_${k}`);
            lines.push('');
        }
        const fp = path.join(featDir, `domain_${f}.feature`);
        fs.writeFileSync(fp, lines.join('\n'), 'utf8');
        featurePaths.push(fp);
    }

    return { featurePaths };
}

function generatePytestBddProject(rootDir, featureCount, moduleCount, noiseCount) {
    const featDir = path.join(rootDir, 'features');
    const testsDir = path.join(rootDir, 'tests');
    const subADir = path.join(testsDir, 'area_a');
    const subBDir = path.join(testsDir, 'area_b');
    const nestedLeafDir = path.join(subADir, 'deep_leaf');
    fs.mkdirSync(featDir, { recursive: true });
    fs.mkdirSync(nestedLeafDir, { recursive: true });
    fs.mkdirSync(subBDir, { recursive: true });

    fs.writeFileSync(
        path.join(rootDir, 'pyproject.toml'),
        '[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n',
        'utf8'
    );
    const rootConftestPath = path.join(rootDir, 'conftest.py');
    fs.writeFileSync(
        rootConftestPath,
        [
            'import pytest',
            'from pytest_bdd import given, when, then, parsers',
            '',
            '@pytest.fixture',
            'def shared_client():',
            '    return object()',
            '',
            '@given("pytest shared environment is ready")',
            'def shared_env(shared_client):',
            '    pass',
            '',
            '@then(parsers.parse("pytest audit log records {count:d} entries"))',
            'def audit_log(count):',
            '    pass'
        ].join('\n'),
        'utf8'
    );

    const leafConftestPath = path.join(nestedLeafDir, 'conftest.py');
    fs.writeFileSync(
        leafConftestPath,
        [
            'import pytest',
            'from pytest_bdd import given',
            '',
            '@pytest.fixture',
            'def leaf_override(shared_client):',
            '    return shared_client',
            '',
            '@given("deep leaf override fixture is active")',
            'def leaf_step(leaf_override):',
            '    pass'
        ].join('\n'),
        'utf8'
    );

    const siblingConftestPath = path.join(subBDir, 'conftest.py');
    fs.writeFileSync(
        siblingConftestPath,
        [
            'import pytest',
            'from pytest_bdd import given',
            '',
            '@given("sibling area_b step is active")',
            'def sibling_step():',
            '    pass'
        ].join('\n'),
        'utf8'
    );

    const featurePaths = [];
    for (let f = 0; f < featureCount; f++) {
        const area = f % 2 === 0 ? 'a' : 'b';
        const lines = [`Feature: Pytest Domain ${f}`, ''];
        for (let sc = 0; sc < 3; sc++) {
            lines.push(`  @pytest @domain_${f}`);
            lines.push(`  Scenario: Pytest workflow ${f}-${sc}`);
            lines.push('    Given pytest shared environment is ready');
            if (area === 'a') {
                lines.push('    And deep leaf override fixture is active');
            } else {
                lines.push('    And sibling area_b step is active');
            }
            lines.push(`    When pytest action ${f % moduleCount} runs with "${sc}"`);
            lines.push(`    Then pytest audit log records ${sc + 1} entries`);
            lines.push('');
        }
        const fp = path.join(featDir, `pytest_domain_${f}.feature`);
        fs.writeFileSync(fp, lines.join('\n'), 'utf8');
        featurePaths.push(fp);
    }

    for (let m = 0; m < moduleCount; m++) {
        const isLeaf = m % 2 === 0;
        const targetDir = isLeaf ? nestedLeafDir : subBDir;
        const relToFeatures = isLeaf ? '../../../features' : '../../features';
        const boundFeatIdx = m;
        const modLines = [
            'from pytest_bdd import scenarios, when, parsers',
            '',
            `scenarios("${relToFeatures}/pytest_domain_${boundFeatIdx}.feature")`,
            '',
            `@when(parsers.parse('pytest action ${m} runs with "{val}"'))`,
            `def run_action_${m}(val):`,
            '    pass'
        ];
        fs.writeFileSync(path.join(targetDir, `test_mod_${m}.py`), modLines.join('\n'), 'utf8');
    }

    // Add excluded-folder noise (.venv, __pycache__, node_modules)
    if (noiseCount > 0) {
        const dirs = [
            path.join(rootDir, '.venv', 'lib', 'site-packages'),
            path.join(rootDir, '__pycache__'),
            path.join(rootDir, 'node_modules', 'pkg')
        ];
        for (const d of dirs) {
            fs.mkdirSync(d, { recursive: true });
        }
        for (let i = 0; i < noiseCount; i++) {
            const d = dirs[i % dirs.length];
            fs.writeFileSync(path.join(d, `noise_${i}.py`), 'from pytest_bdd import given\n', 'utf8');
        }
    }

    return { featurePaths, rootConftestPath, leafConftestPath, siblingConftestPath };
}

async function runBenchmarks() {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-mixed-bench-'));
    try {
        // 1. Baseline: Behave-only workspace (60 features, 180 scenarios, 12 step modules)
        const behaveOnlyRoot = path.join(tmpBase, 'baseline-behave');
        generateBehaveProject(behaveOnlyRoot, 60, 12);
        activeWorkspaceFolders = [{ uri: BenchUri.file(behaveOnlyRoot), name: 'baseline-behave', index: 0 }];
        activeTextDocuments = [];

        const baseSymCache = new SymbolCache();
        const baseFeatCache = new FeatureCache();
        const baseGraph = new WorkspaceGraph(baseSymCache, baseFeatCache);

        const tBaseCold0 = performance.now();
        await baseGraph.initialize();
        const baselineColdMs = performance.now() - tBaseCold0;

        const baseWarmSamples = [];
        for (let i = 0; i < 30; i++) {
            const t0 = performance.now();
            await baseSymCache.getStepDefinitions('behave precondition 0_0', 'given');
            await baseSymCache.getAllStepDefinitions();
            baseWarmSamples.push(performance.now() - t0);
        }

        baseGraph.dispose();
        baseSymCache.dispose();
        baseFeatCache.dispose();
        discoveryService.invalidateScanCache();
        featureDiscoveryService.invalidateScanCache();
        astRepository.clear();

        // 2. Mixed workspace: Behave root (60F) + pytest-bdd root (60F, 20 modules, nested conftest.py, 200 noise files)
        const mixedBehaveRoot = path.join(tmpBase, 'mixed-behave');
        const mixedPytestRoot = path.join(tmpBase, 'mixed-pytest');
        const behaveData = generateBehaveProject(mixedBehaveRoot, 60, 12);
        const pytestData = generatePytestBddProject(mixedPytestRoot, 60, 20, 200);

        activeWorkspaceFolders = [
            { uri: BenchUri.file(mixedBehaveRoot), name: 'mixed-behave', index: 0 },
            { uri: BenchUri.file(mixedPytestRoot), name: 'mixed-pytest', index: 1 }
        ];

        const eventBus = new WorkspaceEventBus();
        const discovery = new PytestBddDiscoveryService();
        discovery.eventBus = eventBus;
        const editorService = new PytestBddEditorIntelligenceService(undefined, discovery, eventBus);
        const mixSymCache = new SymbolCache();
        const mixFeatCache = new FeatureCache();
        const mixGraph = new WorkspaceGraph(mixSymCache, mixFeatCache);

        const pytestRootUri = BenchUri.file(mixedPytestRoot);
        const pytestFolder = activeWorkspaceFolders[1];
        const samplePytestFeature = pytestData.featurePaths[0];
        const sampleDoc = makeMockDocument(samplePytestFeature, fs.readFileSync(samplePytestFeature, 'utf8'));
        activeTextDocuments = [sampleDoc];

        // 2a. Cold mixed indexing (broken down by Behave graph, pytest-bdd discovery, and pytest-bdd snapshot)
        const tMixCold0 = performance.now();
        await mixGraph.initialize();
        const tAfterBehaveGraph = performance.now();
        const discSnap = await discovery.ensureIndexed(pytestFolder, undefined, activeWorkspaceFolders);
        const tAfterPytestDisc = performance.now();
        const routingCold = await editorService.resolveRoutingForUri(sampleDoc.uri);
        const tAfterPytestSnap = performance.now();
        const mixedColdMs = tAfterPytestSnap - tMixCold0;
        const mixedColdBreakdown = {
            behaveGraphMs: Number((tAfterBehaveGraph - tMixCold0).toFixed(2)),
            pytestDiscoveryMs: Number((tAfterPytestDisc - tAfterBehaveGraph).toFixed(2)),
            pytestSnapshotMs: Number((tAfterPytestSnap - tAfterPytestDisc).toFixed(2))
        };

        if (routingCold.decision !== 'pytest-bdd') {
            throw new Error(`Expected pytest-bdd routing for mixed fixture, got ${routingCold.decision}`);
        }
        const leakedNoise = discSnap.pythonModules.filter(u =>
            u.fsPath.includes('.venv') || u.fsPath.includes('__pycache__') || u.fsPath.includes('node_modules')
        );

        // 2b. Warm routing + snapshot cache hit distribution
        const warmSamples = [];
        for (let i = 0; i < 30; i++) {
            const t0 = performance.now();
            await editorService.resolveRoutingForUri(sampleDoc.uri);
            warmSamples.push(performance.now() - t0);
        }

        // 2c. Completion hot-path distribution (50 iterations)
        const completionSamples = [];
        let lastCompletionCount = 0;
        for (let i = 0; i < 50; i++) {
            const t0 = performance.now();
            const items = await editorService.provideCompletions(
                sampleDoc,
                new BenchPosition(4, 10),
                'given',
                'pytest',
                routingCold.snapshot
            );
            completionSamples.push(performance.now() - t0);
            lastCompletionCount = items.length;
        }

        // 2d. Rapid step edits (30 consecutive textDocumentChanged events — must stay incremental with 0 full rebuilds)
        const buildsBeforeRapid = editorService.getPerformanceMetrics().fullBuildCount;
        const rapidEditSamples = [];
        const baseFeatureContent = sampleDoc.getText();
        for (let i = 0; i < 30; i++) {
            const edited = baseFeatureContent.replace(
                'Given pytest shared environment is ready',
                `Given pytest shared environment is ready ${i}`
            );
            sampleDoc.setText(edited);
            const t0 = performance.now();
            eventBus.publish({
                type: 'textDocumentChanged',
                event: { document: sampleDoc, contentChanges: [], reason: undefined }
            });
            const routed = await editorService.resolveRoutingForUri(sampleDoc.uri);
            if (routed.decision === 'pytest-bdd') {
                await editorService.provideCompletions(
                    sampleDoc,
                    new BenchPosition(4, 10),
                    'given',
                    'pytest',
                    routed.snapshot
                );
            }
            rapidEditSamples.push(performance.now() - t0);
        }
        const buildsAfterRapid = editorService.getPerformanceMetrics().fullBuildCount;

        // 2e. Nested leaf conftest.py invalidation (subtree isolation + AST cache reuse)
        const metricsBeforeConftest = editorService.getPerformanceMetrics();
        const tLeafInv0 = performance.now();
        const leafInvEvent = await discovery.handleFileUpsert(
            BenchUri.file(pytestData.leafConftestPath),
            'change',
            activeWorkspaceFolders
        );
        const routedAfterLeaf = await editorService.resolveRoutingForUri(sampleDoc.uri);
        const leafInvalidationMs = performance.now() - tLeafInv0;
        const metricsAfterConftest = editorService.getPerformanceMetrics();
        const astCacheHitsDuringRebuild = metricsAfterConftest.astCacheHits - metricsBeforeConftest.astCacheHits;

        // 2f. Cross-root Behave edit must NOT invalidate pytest-bdd snapshot
        const buildsBeforeBehaveStep = editorService.getPerformanceMetrics().fullBuildCount;
        eventBus.publish({
            type: 'stepDefinitionsUpdated',
            uri: BenchUri.file(path.join(mixedBehaveRoot, 'features', 'steps', 'steps_0.py'))
        });
        await editorService.resolveRoutingForUri(sampleDoc.uri);
        const buildsAfterBehaveStep = editorService.getPerformanceMetrics().fullBuildCount;

        // 3. Real committed fixtures parity check
        const realFixtureRoot = path.join(repoRoot, 'src', 'test', 'fixtures', 'python-bdd', 'pytest_bdd_project');
        const realFeature = path.join(realFixtureRoot, 'features', 'core_parity.feature');
        let realFixtureColdMs = 0;
        let realFixtureDecision = 'skipped';
        if (fs.existsSync(realFeature)) {
            const realRootUri = BenchUri.file(realFixtureRoot);
            activeWorkspaceFolders = [{ uri: realRootUri, name: 'pytest_bdd_project', index: 0 }];
            const tReal0 = performance.now();
            const realRouting = await editorService.resolveRoutingForUri(BenchUri.file(realFeature), undefined, {
                overrideRootUri: realRootUri
            });
            realFixtureColdMs = performance.now() - tReal0;
            realFixtureDecision = realRouting.decision;
        }

        const metricsFinal = editorService.getPerformanceMetrics();
        const result = {
            recordedAt: new Date().toISOString(),
            runtime: `Node ${process.version}`,
            machine: `${os.cpus()[0]?.model || 'unknown'} (${os.cpus().length} cores, ${(os.totalmem() / (1024 ** 3)).toFixed(1)} GB RAM) on ${process.platform} ${process.arch}`,
            dataset: {
                baselineBehave: { features: 60, scenarios: 180, stepModules: 12 },
                mixedWorkspace: {
                    behaveFeatures: behaveData.featurePaths.length,
                    pytestFeatures: pytestData.featurePaths.length,
                    pytestModules: 20,
                    nestedConftestLevels: 3,
                    excludedNoiseFiles: 200
                }
            },
            baseline: {
                coldIndexMs: Number(baselineColdMs.toFixed(2)),
                warmQuery: computeDistribution(baseWarmSamples)
            },
            mixed: {
                coldIndexMs: Number(mixedColdMs.toFixed(2)),
                coldBreakdown: mixedColdBreakdown,
                noiseLeaked: leakedNoise.length,
                warmRouting: computeDistribution(warmSamples),
                completionHotPath: {
                    ...computeDistribution(completionSamples),
                    itemCount: lastCompletionCount
                },
                rapidStepEdits: {
                    ...computeDistribution(rapidEditSamples),
                    fullRebuildsDuring30Edits: buildsAfterRapid - buildsBeforeRapid,
                    incrementalEditsHandled: metricsFinal.incrementalFeatureEdits
                },
                nestedLeafConftestInvalidation: {
                    durationMs: Number(leafInvalidationMs.toFixed(2)),
                    scope: leafInvEvent?.scope ?? 'none',
                    invalidatedModules: leafInvEvent?.invalidatedModuleUris.length ?? 0,
                    siblingModulesPreserved: !(leafInvEvent?.invalidatedModuleUris || []).some(u => u.includes('area_b')),
                    astCacheHitsReused: astCacheHitsDuringRebuild
                },
                behaveCrossRootIsolation: {
                    spuriousPytestRebuilds: buildsAfterBehaveStep - buildsBeforeBehaveStep
                },
                realFixture: {
                    decision: realFixtureDecision,
                    coldMs: Number(realFixtureColdMs.toFixed(2))
                },
                metrics: metricsFinal
            }
        };

        const passed =
            result.mixed.noiseLeaked === 0 &&
            result.mixed.rapidStepEdits.fullRebuildsDuring30Edits === 0 &&
            result.mixed.nestedLeafConftestInvalidation.scope === 'fixture_subtree' &&
            result.mixed.nestedLeafConftestInvalidation.siblingModulesPreserved &&
            result.mixed.nestedLeafConftestInvalidation.astCacheHitsReused >= 59 &&
            result.mixed.behaveCrossRootIsolation.spuriousPytestRebuilds === 0 &&
            result.mixed.completionHotPath.p95Ms < 50 &&
            result.mixed.rapidStepEdits.p95Ms < 50 &&
            result.mixed.warmRouting.p95Ms < 10 &&
            result.mixed.realFixture.decision === 'pytest-bdd' &&
            routedAfterLeaf.decision === 'pytest-bdd';

        result.passed = passed;

        editorService.dispose();
        discovery.dispose();
        eventBus.dispose();
        mixGraph.dispose();
        mixSymCache.dispose();
        mixFeatCache.dispose();

        if (jsonMode) {
            console.log(JSON.stringify(result, null, 2));
        } else {
            console.log('### Mixed Python BDD Workspace Indexing Benchmark Report\n');
            console.log(`- **Recorded:** \`${result.recordedAt}\``);
            console.log(`- **Runtime:** ${result.runtime}`);
            console.log(`- **Machine:** ${result.machine}`);
            console.log(`- **Dataset:** Baseline (60F / 180S / 12 Behave step files) vs Mixed (60F Behave + 60F pytest-bdd / 20 modules / 3-level nested conftest / 200 noise files)\n`);
            console.log('| Metric | Value / Distribution (min / p50 / p95 / max ms) | Status |');
            console.log('|---|---|:---:|');
            console.log(`| Baseline Behave Cold Index | ${result.baseline.coldIndexMs} ms (warm p50=${result.baseline.warmQuery.p50Ms} ms, p95=${result.baseline.warmQuery.p95Ms} ms) | PASS |`);
            console.log(`| Mixed Cold Index (Behave + pytest-bdd) | ${result.mixed.coldIndexMs} ms (graph=${result.mixed.coldBreakdown.behaveGraphMs} ms, discovery=${result.mixed.coldBreakdown.pytestDiscoveryMs} ms, snapshot=${result.mixed.coldBreakdown.pytestSnapshotMs} ms; noise leaked: ${result.mixed.noiseLeaked}) | ${result.mixed.noiseLeaked === 0 ? 'PASS' : 'FAIL'} |`);
            console.log(`| Mixed Warm Routing (30x) | ${result.mixed.warmRouting.minMs} / ${result.mixed.warmRouting.p50Ms} / ${result.mixed.warmRouting.p95Ms} / ${result.mixed.warmRouting.maxMs} ms | ${result.mixed.warmRouting.p95Ms < 10 ? 'PASS' : 'FAIL'} |`);
            console.log(`| pytest-bdd Completion Hot Path (50x, ${result.mixed.completionHotPath.itemCount} items) | ${result.mixed.completionHotPath.minMs} / ${result.mixed.completionHotPath.p50Ms} / ${result.mixed.completionHotPath.p95Ms} / ${result.mixed.completionHotPath.maxMs} ms | ${result.mixed.completionHotPath.p95Ms < 50 ? 'PASS' : 'FAIL'} |`);
            console.log(`| Rapid Step Edits (30x burst) | ${result.mixed.rapidStepEdits.minMs} / ${result.mixed.rapidStepEdits.p50Ms} / ${result.mixed.rapidStepEdits.p95Ms} / ${result.mixed.rapidStepEdits.maxMs} ms (full rebuilds: ${result.mixed.rapidStepEdits.fullRebuildsDuring30Edits}) | ${result.mixed.rapidStepEdits.fullRebuildsDuring30Edits === 0 ? 'PASS' : 'FAIL'} |`);
            console.log(`| Nested Leaf conftest.py Invalidation | ${result.mixed.nestedLeafConftestInvalidation.durationMs} ms (scope=${result.mixed.nestedLeafConftestInvalidation.scope}, AST hits=${result.mixed.nestedLeafConftestInvalidation.astCacheHitsReused}, sibling isolated=${result.mixed.nestedLeafConftestInvalidation.siblingModulesPreserved}) | ${result.mixed.nestedLeafConftestInvalidation.siblingModulesPreserved && result.mixed.nestedLeafConftestInvalidation.astCacheHitsReused >= 59 ? 'PASS' : 'FAIL'} |`);
            console.log(`| Cross-Root Behave Isolation | spurious pytest rebuilds: ${result.mixed.behaveCrossRootIsolation.spuriousPytestRebuilds} | ${result.mixed.behaveCrossRootIsolation.spuriousPytestRebuilds === 0 ? 'PASS' : 'FAIL'} |`);
            console.log(`| Committed pytest_bdd_project Fixture | decision=${result.mixed.realFixture.decision}, cold=${result.mixed.realFixture.coldMs} ms | ${result.mixed.realFixture.decision === 'pytest-bdd' ? 'PASS' : 'FAIL'} |`);
        }

        if (!passed) {
            process.exitCode = 1;
        }
    } finally {
        fs.rmSync(tmpBase, { recursive: true, force: true });
    }
}

runBenchmarks().catch((err) => {
    console.error('[Mixed Benchmark Error]', err);
    process.exit(1);
});
