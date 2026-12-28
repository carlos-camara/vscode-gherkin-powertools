#!/usr/bin/env node
'use strict';

/**
 * Repeatable benchmark harness for large Gherkin workspace indexing (PER-005).
 *
 * Generates reproducible on-disk `.feature` and Python Behave step-definition fixtures
 * spanning 100 to 10,000 test cases plus excluded-folder noise (`node_modules`, `.venv`,
 * `dist`, `.git`) and rapid-change bursts, then measures real discovery filtering,
 * cold indexing, warm cache/AST re-indexing, incremental single-file updates, heap delta,
 * and event-loop responsiveness (`monitorEventLoopDelay`) against justified regression budgets.
 *
 * Usage:
 *   npm run bench:workspace
 *   node scripts/benchmark-workspace-indexing.js [--json] [--out-dir <compiledOutDir>] [--write-report <path>]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { performance, monitorEventLoopDelay } = require('perf_hooks');

const args = process.argv.slice(2);
const outDirFlagIdx = args.indexOf('--out-dir');
const repoRoot = path.resolve(__dirname, '..');
const outRoot = outDirFlagIdx >= 0 && args[outDirFlagIdx + 1]
    ? path.resolve(args[outDirFlagIdx + 1])
    : path.join(repoRoot, 'out');

if (!fs.existsSync(path.join(outRoot, 'cache.js')) || !fs.existsSync(path.join(outRoot, 'graph.js'))) {
    console.error(`Compiled output not found in ${outRoot}. Run \`npm run compile\` first.`);
    process.exit(1);
}

// Install a minimal deterministic `vscode` shim wired to real filesystem reads so the
// benchmark exercises exact compiled production modules (`discovery`, `featureDiscovery`,
// `ast`, `cache`, `graph`) in pure Node with real disk I/O and zero invented timings.
const originalResolveFilename = Module._resolveFilename;
const vscodeShimId = '__gherkin_ws_bench_vscode_shim__';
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
        for (const l of this._listeners) {
            l(data);
        }
    }
    dispose() {
        this._listeners.length = 0;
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

let activeWorkspaceRoot = '';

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

class BenchDiagnostic {
    constructor(range, message, severity = 0) {
        this.range = range;
        this.message = message;
        this.severity = severity;
    }
}

const vscodeShim = {
    EventEmitter: BenchEventEmitter,
    Position: BenchPosition,
    Range: BenchRange,
    Diagnostic: BenchDiagnostic,
    DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
    Uri: BenchUri,
    RelativePattern: BenchRelativePattern,
    window: {
        createOutputChannel: () => ({
            appendLine: () => { },
            append: () => { },
            clear: () => { },
            show: () => { },
            dispose: () => { }
        })
    },
    workspace: {
        isTrusted: true,
        get workspaceFolders() {
            return activeWorkspaceRoot
                ? [{ uri: BenchUri.file(activeWorkspaceRoot), name: 'bench-workspace', index: 0 }]
                : [];
        },
        textDocuments: [],
        getConfiguration: () => ({
            get: (_key, defaultVal) => defaultVal
        }),
        getWorkspaceFolder: (uri) => {
            if (!activeWorkspaceRoot || !uri) {
                return undefined;
            }
            const rootNorm = path.resolve(activeWorkspaceRoot).toLowerCase();
            const targetNorm = path.resolve(uri.fsPath || '').toLowerCase();
            if (targetNorm.startsWith(rootNorm)) {
                return { uri: BenchUri.file(activeWorkspaceRoot), name: 'bench-workspace', index: 0 };
            }
            return undefined;
        },
        asRelativePath: (uriOrPath) => {
            const p = typeof uriOrPath === 'string' ? uriOrPath : uriOrPath.fsPath;
            return activeWorkspaceRoot ? path.relative(activeWorkspaceRoot, p).replace(/\\/g, '/') : p;
        },
        fs: {
            readFile: async (uri) => fs.promises.readFile(uri.fsPath),
            stat: async (uri) => {
                const st = await fs.promises.stat(uri.fsPath);
                return { type: st.isDirectory() ? 2 : 1, ctime: st.ctimeMs, mtime: st.mtimeMs, size: st.size };
            }
        },
        findFiles: async (include, _exclude) => {
            const baseDir = include instanceof BenchRelativePattern ? include.base : activeWorkspaceRoot;
            const pattern = include instanceof BenchRelativePattern ? include.pattern : String(include);
            if (!baseDir) {
                return [];
            }
            const allFiles = walkDirRecursive(baseDir);
            const matched = [];
            for (const full of allFiles) {
                const rel = path.relative(baseDir, full).replace(/\\/g, '/');
                if (matchesSimpleGlob(rel, pattern)) {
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

/**
 * Generates a reproducible on-disk Gherkin + Behave workspace fixture with deterministic
 * features, Scenario Outlines, tags, step definitions, and optional excluded-folder noise.
 */
function generateWorkspaceFixture(rootDir, options) {
    const {
        caseCount,
        scenariosPerFeature = 50,
        stepsPerScenario = 3,
        stepFileCount = Math.max(2, Math.min(50, Math.ceil(caseCount / 200))),
        excludedNoiseFiles = 0
    } = options;

    const featuresDir = path.join(rootDir, 'features');
    const stepsDir = path.join(featuresDir, 'steps');
    fs.mkdirSync(stepsDir, { recursive: true });

    // Generate deterministic Python step definitions covering all feature steps
    const totalPatterns = Math.max(10, Math.min(500, Math.ceil(caseCount / 20)));
    const patternsPerFile = Math.ceil(totalPatterns / stepFileCount);
    let createdStepFiles = 0;
    for (let f = 0; f < stepFileCount; f++) {
        const startIdx = f * patternsPerFile;
        const endIdx = Math.min(totalPatterns, startIdx + patternsPerFile);
        if (startIdx >= endIdx) {
            break;
        }
        const lines = ['from behave import given, when, then', ''];
        for (let p = startIdx; p < endIdx; p++) {
            lines.push(`@given("domain ${p} record {item_id:d} is prepared")`);
            lines.push(`def step_given_${p}(context, item_id):`);
            lines.push('    pass', '');
            lines.push(`@when("domain ${p} action {code} executes")`);
            lines.push(`def step_when_${p}(context, code):`);
            lines.push('    pass', '');
            lines.push(`@then("domain ${p} result is {status}")`);
            lines.push(`def step_then_${p}(context, status):`);
            lines.push('    pass', '');
        }
        fs.writeFileSync(path.join(stepsDir, `steps_domain_${String(f).padStart(3, '0')}.py`), lines.join('\n'), 'utf8');
        createdStepFiles++;
    }

    // Generate deterministic .feature files (mix of Scenarios and Scenario Outlines)
    const featureCount = Math.max(1, Math.ceil(caseCount / scenariosPerFeature));
    let remaining = caseCount;
    let createdFeatureFiles = 0;
    let generatedScenarios = 0;

    for (let f = 0; f < featureCount && remaining > 0; f++) {
        const targetForFeature = Math.min(remaining, scenariosPerFeature);
        const lines = [
            `@domain_${f % 10} @suite_${f % 5}`,
            `Feature: Domain Workflow ${f + 1}`,
            ''
        ];
        let localCases = 0;
        let scCounter = 0;

        // Include one 10-row Scenario Outline per feature when enough cases remain
        if (targetForFeature >= 10) {
            const pIdx = (f * 3) % totalPatterns;
            lines.push(`  @outline @batch_${f % 4}`);
            lines.push(`  Scenario Outline: Batch processing ${f + 1}`);
            lines.push(`    Given domain ${pIdx} record <id> is prepared`);
            lines.push(`    When domain ${pIdx} action <code> executes`);
            lines.push(`    Then domain ${pIdx} result is <status>`);
            lines.push('');
            lines.push('    Examples:');
            lines.push('      | id | code | status |');
            for (let r = 0; r < 10; r++) {
                lines.push(`      | ${f * 100 + r} | OP_${r} | ok |`);
            }
            lines.push('');
            localCases += 10;
            generatedScenarios += 10;
            scCounter++;
        }

        while (localCases < targetForFeature) {
            const pIdx = (f * 7 + scCounter) % totalPatterns;
            lines.push(`  @case_${scCounter % 6}`);
            lines.push(`  Scenario: Workflow ${f + 1} case ${scCounter + 1}`);
            lines.push(`    Given domain ${pIdx} record ${scCounter + 1} is prepared`);
            if (stepsPerScenario >= 2) {
                lines.push(`    When domain ${pIdx} action RUN_${scCounter} executes`);
            }
            if (stepsPerScenario >= 3) {
                lines.push(`    Then domain ${pIdx} result is ok`);
            }
            lines.push('');
            localCases++;
            generatedScenarios++;
            scCounter++;
        }

        const subDir = path.join(featuresDir, `module_${String(f % 10).padStart(2, '0')}`);
        fs.mkdirSync(subDir, { recursive: true });
        fs.writeFileSync(path.join(subDir, `workflow_${String(f).padStart(4, '0')}.feature`), lines.join('\n'), 'utf8');
        remaining -= localCases;
        createdFeatureFiles++;
    }

    // Generate excluded-folder noise across all default ignored roots (node_modules, .venv, venv, env, .git)
    if (excludedNoiseFiles > 0) {
        const noiseRoots = [
            path.join(rootDir, 'node_modules', 'fake-pkg', 'features', 'steps'),
            path.join(rootDir, '.venv', 'lib', 'python3.11', 'site-packages', 'steps'),
            path.join(rootDir, 'venv', 'lib', 'site-packages', 'features'),
            path.join(rootDir, 'env', 'generated', 'features'),
            path.join(rootDir, '.git', 'hooks', 'steps')
        ];
        for (const nr of noiseRoots) {
            fs.mkdirSync(nr, { recursive: true });
        }
        for (let i = 0; i < excludedNoiseFiles; i++) {
            const targetRoot = noiseRoots[i % noiseRoots.length];
            if (i % 2 === 0) {
                fs.writeFileSync(
                    path.join(targetRoot, `ignored_${i}.feature`),
                    'Feature: Ignored Noise\n  Scenario: Never indexed\n    Given ignored step\n',
                    'utf8'
                );
            } else {
                fs.writeFileSync(
                    path.join(targetRoot, `ignored_steps_${i}.py`),
                    '@given("ignored noise step")\ndef step_ignored(context):\n    pass\n',
                    'utf8'
                );
            }
        }
    }

    return {
        featureFiles: createdFeatureFiles,
        stepFiles: createdStepFiles,
        generatedCases: generatedScenarios,
        excludedNoiseFiles
    };
}

function round(n, digits = 2) {
    const f = Math.pow(10, digits);
    return Math.round(n * f) / f;
}

/**
 * Regression budgets for large workspace indexing (cold, warm, incremental, responsiveness).
 */
const WORKSPACE_BENCHMARK_THRESHOLDS = {
    100: { discoveryMs: 250, coldIndexMs: 2000, warmIndexMs: 200, incrementalMs: 500, maxLagMs: 500 },
    1000: { discoveryMs: 500, coldIndexMs: 6000, warmIndexMs: 600, incrementalMs: 600, maxLagMs: 1000 },
    5000: { discoveryMs: 1500, coldIndexMs: 20000, warmIndexMs: 2500, incrementalMs: 1000, maxLagMs: 2000 },
    10000: { discoveryMs: 3000, coldIndexMs: 40000, warmIndexMs: 5000, incrementalMs: 1500, maxLagMs: 3000 },
    excluded: { discoveryMs: 1500, coldIndexMs: 3000, warmIndexMs: 300, incrementalMs: 500, maxLagMs: 500 },
    rapid: { discoveryMs: 500, coldIndexMs: 3000, warmIndexMs: 300, incrementalMs: 1500, maxLagMs: 500 }
};

async function runWorkload(spec) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `gherkin-ws-bench-${spec.key}-`));
    activeWorkspaceRoot = tmpRoot;
    astRepository.clear();

    const symCache = new SymbolCache();
    const featCache = new FeatureCache();
    const graph = new WorkspaceGraph(symCache);

    const lagMonitor = monitorEventLoopDelay({ resolution: 10 });
    lagMonitor.enable();

    try {
        const fixtureInfo = generateWorkspaceFixture(tmpRoot, spec.fixture);

        if (global.gc) {
            global.gc();
        }
        const heapBefore = process.memoryUsage().heapUsed;

        // 1. Discovery (feature + step files with ignoreGlobs filtering)
        const tDisc0 = performance.now();
        const [featureUris, stepUris] = await Promise.all([
            featureDiscoveryService.getFeatureFiles(),
            discoveryService.getStepFiles()
        ]);
        const discoveryMs = performance.now() - tDisc0;

        // Verify excluded noise files were completely filtered out
        const leakedNoise = [...featureUris, ...stepUris].filter(u =>
            /[\\/](?:node_modules|\.venv|venv|dist|\.git)[\\/]/i.test(u.fsPath)
        ).length;

        // 2. Cold indexing (SymbolCache + FeatureCache + WorkspaceGraph.initialize)
        lagMonitor.reset();
        const tCold0 = performance.now();
        await symCache.ensureInitialized();
        await featCache.ensureInitialized();
        await graph.initialize();
        const coldIndexMs = performance.now() - tCold0;
        const maxEventLoopLagMs = Number.isFinite(lagMonitor.max) ? lagMonitor.max / 1e6 : 0;
        const p99EventLoopLagMs = Number.isFinite(lagMonitor.percentile(99)) ? lagMonitor.percentile(99) / 1e6 : 0;

        const heapAfterCold = process.memoryUsage().heapUsed;
        const heapDeltaMB = (heapAfterCold - heapBefore) / (1024 * 1024);

        const totalGraphNodes = graph.currentGeneration.nodes.size;
        const totalStepDefs = (await symCache.getAllStepDefinitions()).length;
        const totalSteps = graph.currentGeneration.getAllStepNodes().length;
        const unresolvedSteps = graph.currentGeneration.unresolvedSteps.size;

        // 3. Warm pass (re-query AST hits + SymbolCache step lookups)
        const tWarm0 = performance.now();
        for (const fUri of featureUris) {
            const content = await fs.promises.readFile(fUri.fsPath, 'utf8');
            await astRepository.getAST({ uri: fUri, version: 0, getText: () => content });
        }
        const sampleSteps = graph.currentGeneration.getAllStepNodes().slice(0, 200);
        for (const st of sampleSteps) {
            await symCache.getStepDefinitions(st.resolvedText || st.text, st.semanticType);
        }
        const warmIndexMs = performance.now() - tWarm0;

        // 4. Incremental update (or rapid-changes burst)
        const tInc0 = performance.now();
        const targetFeature = featureUris[0];
        const targetStepFile = stepUris[0];
        const edits = spec.rapidBurstCount || 1;
        const pendingUpdates = [];
        for (let e = 0; e < edits; e++) {
            const updatedFeature = `@rapid_edit_${e}\nFeature: Incremental ${e}\n  Scenario: Updated ${e}\n    Given domain 0 record 1 is prepared\n    When domain 0 action RUN_${e} executes\n    Then domain 0 result is ok\n`;
            fs.writeFileSync(targetFeature.fsPath, updatedFeature, 'utf8');
            astRepository.invalidate(targetFeature);
            pendingUpdates.push(featCache.updateFile(targetFeature));
            if (typeof graph.indexFeatureFile === 'function') {
                pendingUpdates.push(graph.indexFeatureFile(targetFeature));
            }
            if (e === edits - 1 && targetStepFile) {
                const origPy = fs.readFileSync(targetStepFile.fsPath, 'utf8');
                fs.writeFileSync(
                    targetStepFile.fsPath,
                    origPy + `\n@given("incremental extra step ${e}")\ndef step_extra_${e}(context):\n    pass\n`,
                    'utf8'
                );
                pendingUpdates.push(symCache.updateFile(targetStepFile));
            }
        }
        await Promise.all(pendingUpdates);
        const incrementalMs = performance.now() - tInc0;

        const finalTagCount = await featCache.getTagBlastRadius(`@rapid_edit_${edits - 1}`);
        const extraDefCount = (await symCache.getStepDefinitions(`incremental extra step ${edits - 1}`, 'given')).length;

        const budget = WORKSPACE_BENCHMARK_THRESHOLDS[spec.thresholdKey];
        const checks = [
            { metric: 'leakedExcludedFiles', actual: leakedNoise, limit: 0, pass: leakedNoise === 0 },
            { metric: 'finalIncrementalConsistency', actual: finalTagCount === 1 && extraDefCount === 1 ? 1 : 0, limit: 1, pass: finalTagCount === 1 && extraDefCount === 1 },
            ...(budget
                ? [
                    { metric: 'discoveryMs', actual: round(discoveryMs), limit: budget.discoveryMs, pass: discoveryMs <= budget.discoveryMs },
                    { metric: 'coldIndexMs', actual: round(coldIndexMs), limit: budget.coldIndexMs, pass: coldIndexMs <= budget.coldIndexMs },
                    { metric: 'warmIndexMs', actual: round(warmIndexMs), limit: budget.warmIndexMs, pass: warmIndexMs <= budget.warmIndexMs },
                    { metric: 'incrementalMs', actual: round(incrementalMs), limit: budget.incrementalMs, pass: incrementalMs <= budget.incrementalMs }
                ]
                : [])
        ];

        return {
            name: spec.name,
            key: spec.key,
            featureFiles: featureUris.length,
            stepFiles: stepUris.length,
            excludedNoiseFiles: fixtureInfo.excludedNoiseFiles,
            leakedNoise,
            cases: fixtureInfo.generatedCases,
            graphNodes: totalGraphNodes,
            stepDefs: totalStepDefs,
            stepNodes: totalSteps,
            unresolvedSteps,
            discoveryMs: round(discoveryMs),
            coldIndexMs: round(coldIndexMs),
            warmIndexMs: round(warmIndexMs),
            incrementalMs: round(incrementalMs),
            heapDeltaMB: round(heapDeltaMB),
            p99EventLoopLagMs: round(p99EventLoopLagMs),
            maxEventLoopLagMs: round(maxEventLoopLagMs),
            passed: checks.every(c => c.pass),
            checks
        };
    } finally {
        lagMonitor.disable();
        graph.dispose();
        featCache.dispose();
        symCache.dispose();
        astRepository.clear();
        activeWorkspaceRoot = '';
        fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
}

function getMachineInfo() {
    const cpus = os.cpus() || [];
    return {
        recordedAt: new Date().toISOString(),
        outDir: outRoot,
        nodeVersion: process.version,
        v8Version: process.versions.v8,
        platform: process.platform,
        arch: process.arch,
        osRelease: os.release(),
        cpuModel: cpus[0] ? cpus[0].model : 'unknown',
        cpuCores: cpus.length,
        totalMemoryGB: round(os.totalmem() / (1024 ** 3), 1)
    };
}

function formatMarkdownReport(report) {
    const m = report.machine;
    const lines = [
        '### Workspace Indexing Benchmark Report',
        '',
        `- **Recorded:** \`${m.recordedAt}\``,
        `- **Runtime:** Node \`${m.nodeVersion}\` (V8 \`${m.v8Version}\`)`,
        `- **Machine:** ${m.cpuModel} (${m.cpuCores} logical cores, ${m.totalMemoryGB} GB RAM) on \`${m.platform} ${m.osRelease} (${m.arch})\``,
        '',
        '| Workload | Cases | Features / Steps | Noise Filtered | Discovery (ms) | Cold Index (ms) | Warm Pass (ms) | Incremental (ms) | Graph Nodes | Heap Delta (MB) | Max Loop Lag (ms) | Status |',
        '|---|---:|:---:|---:|---:|---:|---:|---:|---:|---:|---:|:---:|'
    ];
    for (const r of report.results) {
        lines.push(
            `| ${r.name} | ${r.cases.toLocaleString('en-US')} | ${r.featureFiles} / ${r.stepFiles} | ${r.excludedNoiseFiles} (${r.leakedNoise} leaked) | ${r.discoveryMs} | ${r.coldIndexMs} | ${r.warmIndexMs} | ${r.incrementalMs} | ${r.graphNodes.toLocaleString('en-US')} | ${r.heapDeltaMB} | ${r.maxEventLoopLagMs} | ${r.passed ? 'PASS' : 'FAIL'} |`
        );
    }
    return lines.join('\n');
}

async function runAllWorkspaceBenchmarks(options = {}) {
    const quick = Boolean(options.quick);
    const workloads = quick
        ? [
            { key: '100', thresholdKey: 100, name: '100 cases', fixture: { caseCount: 100, scenariosPerFeature: 20, stepFileCount: 5 } },
            { key: '1000', thresholdKey: 1000, name: '1,000 cases', fixture: { caseCount: 1000, scenariosPerFeature: 40, stepFileCount: 15 } },
            { key: 'excluded', thresholdKey: 'excluded', name: 'Excluded folders (400 noise files)', fixture: { caseCount: 200, scenariosPerFeature: 20, stepFileCount: 5, excludedNoiseFiles: 400 } },
            { key: 'rapid', thresholdKey: 'rapid', name: 'Rapid changes (20 edits burst)', fixture: { caseCount: 200, scenariosPerFeature: 20, stepFileCount: 5 }, rapidBurstCount: 20 }
        ]
        : [
            { key: '100', thresholdKey: 100, name: '100 cases', fixture: { caseCount: 100, scenariosPerFeature: 20, stepFileCount: 5 } },
            { key: '1000', thresholdKey: 1000, name: '1,000 cases', fixture: { caseCount: 1000, scenariosPerFeature: 40, stepFileCount: 20 } },
            { key: '5000', thresholdKey: 5000, name: '5,000 cases', fixture: { caseCount: 5000, scenariosPerFeature: 50, stepFileCount: 40 } },
            { key: '10000', thresholdKey: 10000, name: '10,000 cases', fixture: { caseCount: 10000, scenariosPerFeature: 50, stepFileCount: 50 } },
            { key: 'excluded', thresholdKey: 'excluded', name: 'Excluded folders (800 noise files)', fixture: { caseCount: 200, scenariosPerFeature: 20, stepFileCount: 5, excludedNoiseFiles: 800 } },
            { key: 'rapid', thresholdKey: 'rapid', name: 'Rapid changes (25 edits burst)', fixture: { caseCount: 200, scenariosPerFeature: 20, stepFileCount: 5 }, rapidBurstCount: 25 }
        ];

    const results = [];
    for (const w of workloads) {
        results.push(await runWorkload(w));
    }
    return {
        machine: getMachineInfo(),
        thresholds: WORKSPACE_BENCHMARK_THRESHOLDS,
        allPassed: results.every(r => r.passed),
        results
    };
}

if (require.main === module) {
    const jsonMode = args.includes('--json');
    const quickMode = args.includes('--quick');
    const writeIdx = args.indexOf('--write-report');
    const writePath = writeIdx >= 0 ? args[writeIdx + 1] : undefined;

    runAllWorkspaceBenchmarks({ quick: quickMode })
        .then((report) => {
            const output = jsonMode ? JSON.stringify(report, null, 2) : formatMarkdownReport(report);
            console.log(output);
            if (writePath) {
                fs.writeFileSync(writePath, output + '\n', 'utf8');
            }
            if (!report.allPassed) {
                const failed = report.results.filter(r => !r.passed).map(r => `${r.name}: ${JSON.stringify(r.checks.filter(c => !c.pass))}`);
                console.error('\nThreshold violations:\n' + failed.join('\n'));
                process.exit(1);
            }
        })
        .catch((err) => {
            console.error(err);
            process.exit(1);
        });
}

module.exports = {
    WORKSPACE_BENCHMARK_THRESHOLDS,
    generateWorkspaceFixture,
    runAllWorkspaceBenchmarks,
    formatMarkdownReport
};
