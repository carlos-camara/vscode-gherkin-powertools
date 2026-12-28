#!/usr/bin/env node
'use strict';

/**
 * Repeatable benchmark harness for large Gherkin Execution Inspector datasets.
 *
 * Generates deterministic 100, 1,000, and 5,000-case execution datasets plus targeted edge-case
 * workloads (large Scenario Outlines, long logs, high failure density, and burst events),
 * then measures real ExecutionResultStore ingestion, pure analytics computation, webview
 * snapshot projection/serialization size, HTML rendering latency, and heap delta.
 *
 * Usage:
 *   npm run bench:execution
 *   node scripts/benchmark-execution-datasets.js [--json] [--write-report <path>]
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const { performance } = require('perf_hooks');

const repoRoot = path.resolve(__dirname, '..');
const outRoot = path.join(repoRoot, 'out');

if (!fs.existsSync(path.join(outRoot, 'executionInspector', 'store.js'))) {
    console.error('Compiled output not found in out/. Run `npm run compile` first.');
    process.exit(1);
}

// Install a minimal deterministic `vscode` shim so the benchmark runs directly in pure Node
// against the exact compiled production modules (`out/executionInspector/*`) without VS Code UI overhead.
const originalResolveFilename = Module._resolveFilename;
const vscodeShimId = '__gherkin_bench_vscode_shim__';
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

class BenchUri {
    constructor(scheme, authority, p) {
        this.scheme = scheme;
        this.authority = authority;
        this.path = p;
        this.fsPath = p;
    }
    toString() {
        return `${this.scheme}://${this.authority}${this.path}`;
    }
    static parse(raw) {
        const m = String(raw).match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/]*)(.*)$/);
        if (m) {
            return new BenchUri(m[1], m[2], m[3] || '/');
        }
        return new BenchUri('file', '', String(raw));
    }
    static file(fsPath) {
        const normalized = String(fsPath).replace(/\\/g, '/');
        const withSlash = normalized.startsWith('/') ? normalized : `/${normalized}`;
        return new BenchUri('file', '', withSlash);
    }
}

const vscodeShim = {
    EventEmitter: BenchEventEmitter,
    Uri: BenchUri,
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
        workspaceFolders: [{ uri: BenchUri.file('/bench-workspace'), name: 'bench-workspace', index: 0 }],
        textDocuments: []
    }
};

require.cache[vscodeShimId] = {
    id: vscodeShimId,
    filename: vscodeShimId,
    loaded: true,
    exports: vscodeShim
};

const { ExecutionResultStore } = require(path.join(outRoot, 'executionInspector', 'store.js'));
const { BEHAVE_CAPABILITIES } = require(path.join(outRoot, 'executionInspector', 'behaveAdapter.js'));
const { PYTEST_BDD_EXECUTION_CAPABILITIES } = require(path.join(outRoot, 'executionInspector', 'pytestOutcomes.js'));
const { computeRunAnalytics, computeExecutionCounts } = require(path.join(outRoot, 'executionInspector', 'models.js'));
const { buildInspectorSnapshot } = require(path.join(outRoot, 'executionInspector', 'webview', 'viewModels.js'));
const { getExecutionInspectorHtml } = require(path.join(outRoot, 'executionInspector', 'webview', 'htmlTemplate.js'));

/**
 * Deterministic PRNG (Mulberry32) so every fixture and latency run is 100% repeatable.
 */
function createPrng(seed) {
    let a = seed >>> 0;
    return () => {
        a = (a + 0x6D2B79F5) >>> 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * Generates a deterministic normalized execution event stream for a given scenario count and workload profile.
 */
function generateDeterministicExecutionEvents(options) {
    const {
        runId,
        scenarioCount,
        stepsPerScenario = 3,
        failureRatio = 0.08,
        skipRatio = 0.04,
        outlineRatio = 0.25,
        logLineLength = 80,
        logLinesPerScenario = 1,
        framework = 'Behave',
        seed = 42,
        baseTime = 1700000000000
    } = options;

    const isPytestBdd = framework === 'pytest-bdd';
    const rand = createPrng(seed);
    const events = [];
    const featureCount = Math.max(1, Math.min(50, Math.ceil(scenarioCount / 20)));
    const workspaceId = 'file:///bench-workspace';
    let clock = baseTime;

    events.push({
        type: 'run_started',
        runId,
        name: `Benchmark ${scenarioCount} cases`,
        framework,
        mode: 'run',
        workspaceId,
        workspaceName: 'bench-workspace',
        projectName: 'bench-workspace',
        capabilities: isPytestBdd ? PYTEST_BDD_EXECUTION_CAPABILITIES : BEHAVE_CAPABILITIES,
        selection: { kind: 'full' },
        totalSelected: scenarioCount,
        timestamp: clock
    });

    const stepTemplates = [
        { kw: 'Given', pattern: 'an authenticated user {role}', implName: 'step_auth_user', implLine: 12 },
        { kw: 'When', pattern: 'request {endpoint} executes with payload {id}', implName: 'step_call_api', implLine: 34 },
        { kw: 'Then', pattern: 'response status is {code}', implName: 'step_assert_status', implLine: 68 },
        { kw: 'And', pattern: 'audit log contains entry {token}', implName: 'step_assert_audit', implLine: 95 }
    ];

    const failureKinds = [
        { type: 'AssertionError', msg: 'AssertionError: expected status 200 but received 500 for request id=req-' },
        { type: 'TimeoutError', msg: 'TimeoutError: upstream service timed out after 3000ms for correlation=corr-' },
        { type: 'ValueError', msg: 'ValueError: invalid schema payload in checkout pipeline item=' },
        { type: 'KeyError', msg: 'KeyError: missing required field "authorization" in headers for trace=' }
    ];

    const logBody = 'L'.repeat(Math.max(10, logLineLength));

    for (let i = 0; i < scenarioCount; i++) {
        const featureIdx = i % featureCount;
        const featureUri = `file:///bench-workspace/features/domain_${featureIdx}.feature`;
        const featureId = `${featureUri}#feature`;
        const featureName = `Domain Feature ${featureIdx}`;
        const line = 4 + Math.floor(i / featureCount) * 8;
        const isOutline = rand() < outlineRatio;
        const scId = `${featureUri}#scenario:${line}`;
        const scenarioName = isOutline ? `Parameterized Checkout ${featureIdx}` : `Scenario Case ${i}`;
        const exampleGroupIndex = isOutline ? (i % 2) : undefined;
        const exampleRowIndex = isOutline ? Math.floor(i / 2) : undefined;
        const exampleColumns = isOutline ? ['tier', 'currency', 'amount'] : undefined;
        const exampleValues = isOutline ? [['standard', 'gold', 'vip'][i % 3], ['USD', 'EUR'][i % 2], String(10 + (i % 90))] : undefined;
        const tags = [`@domain_${featureIdx}`, i % 5 === 0 ? '@smoke' : '@regression'];

        events.push({
            type: 'scenario_enqueued',
            runId,
            scenario: {
                id: scId,
                testItemId: scId,
                featureId,
                featureName,
                featureUri,
                scenarioId: isOutline ? `${featureUri}#scenario:${featureIdx * 2 + 2}` : scId,
                scenarioName,
                exampleId: isOutline ? scId : undefined,
                exampleGroup: isOutline ? `Tier Group ${exampleGroupIndex}` : undefined,
                exampleGroupIndex,
                exampleGroupLine: isOutline ? line - 2 : undefined,
                exampleRowIndex,
                exampleLabel: isOutline ? `${exampleValues.join(' | ')}` : undefined,
                exampleRowValues: isOutline ? exampleValues.join(' | ') : undefined,
                exampleColumns,
                exampleValues,
                isOutlineExample: isOutline,
                ...(isPytestBdd ? {
                    runtimeNodeId: `tests/test_domain_${featureIdx}.py::test_case_${featureIdx}[row_${i}]`,
                    customParameterId: `row_${i}`,
                    bindingName: `test_case_${featureIdx}`
                } : {}),
                tags,
                line
            }
        });
    }

    for (let i = 0; i < scenarioCount; i++) {
        const featureIdx = i % featureCount;
        const featureUri = `file:///bench-workspace/features/domain_${featureIdx}.feature`;
        const featureId = `${featureUri}#feature`;
        const featureName = `Domain Feature ${featureIdx}`;
        const line = 4 + Math.floor(i / featureCount) * 8;
        const scId = `${featureUri}#scenario:${line}`;
        const r = rand();
        const willFail = r < failureRatio;
        const willSkip = !willFail && r < failureRatio + skipRatio;

        clock += 2;
        events.push({
            type: 'scenario_started',
            runId,
            scenarioId: scId,
            testItemId: scId,
            featureId,
            featureName,
            featureUri,
            scenarioName: `Scenario Case ${i}`,
            isOutlineExample: false,
            line,
            timestamp: clock
        });

        let totalDurMs = 0;
        let scenarioError;

        for (let s = 0; s < stepsPerScenario; s++) {
            const tpl = stepTemplates[s % stepTemplates.length];
            const stepId = `${scId}#step:${s}`;
            const stepDur = willSkip ? undefined : Math.max(1, Math.round(rand() * 45));
            const stepFails = willFail && s === stepsPerScenario - 1;
            const stepStatus = willSkip ? 'skipped' : (stepFails ? 'failed' : 'passed');

            clock += 1;
            events.push({
                type: 'step_started',
                runId,
                scenarioId: scId,
                stepId,
                index: s,
                keyword: tpl.kw,
                text: tpl.pattern.replace(/\{[^}]+\}/g, `val_${i}_${s}`),
                location: { uri: featureUri, line: line + s + 1 },
                timestamp: clock
            });

            if (stepDur !== undefined) {
                clock += stepDur;
                totalDurMs += stepDur;
            }

            let stepError;
            if (stepFails) {
                const fk = failureKinds[i % failureKinds.length];
                stepError = {
                    message: `${fk.msg}${1000 + i}`,
                    exceptionType: fk.type,
                    stackTrace: `Traceback (most recent call last):\n  File "/bench-workspace/features/steps/domain_${featureIdx}.py", line ${tpl.implLine}, in ${tpl.implName}\n    assert actual == expected\n${fk.msg}${1000 + i}`,
                    location: { uri: `file:///bench-workspace/features/steps/domain_${featureIdx}.py`, line: tpl.implLine }
                };
                scenarioError = stepError;
            }

            events.push({
                type: 'step_finished',
                runId,
                scenarioId: scId,
                stepId,
                index: s,
                keyword: tpl.kw,
                text: tpl.pattern.replace(/\{[^}]+\}/g, `val_${i}_${s}`),
                status: stepStatus,
                durationMs: stepDur,
                timingSource: stepDur !== undefined ? 'framework' : 'unavailable',
                startTime: stepDur !== undefined ? clock - stepDur : undefined,
                endTime: clock,
                location: { uri: featureUri, line: line + s + 1 },
                implementationLocation: {
                    uri: `file:///bench-workspace/features/steps/domain_${featureIdx}.py`,
                    line: tpl.implLine,
                    displayPath: `domain_${featureIdx}.py`
                },
                implementationName: tpl.implName,
                implementationPattern: tpl.pattern,
                error: stepError
            });
        }

        for (let l = 0; l < logLinesPerScenario; l++) {
            events.push({
                type: 'output_appended',
                runId,
                scenarioId: scId,
                text: `[${i}:${l}] ${logBody}\n`
            });
        }

        events.push({
            type: 'scenario_finished',
            runId,
            scenarioId: scId,
            status: willSkip ? 'skipped' : (willFail ? 'failed' : 'passed'),
            durationMs: willSkip ? undefined : totalDurMs,
            timingSource: willSkip ? 'unavailable' : 'framework',
            endTime: clock,
            error: scenarioError
        });
    }

    clock += 5;
    events.push({
        type: 'run_finished',
        runId,
        timestamp: clock
    });

    return events;
}

function percentile(sorted, p) {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.floor(sorted.length * p));
    return sorted[idx];
}

function measureWorkload(spec) {
    const events = generateDeterministicExecutionEvents(spec);
    const store = new ExecutionResultStore({ maxCompletedRuns: 5 });

    // Optional baseline previous run for comparison delta benchmark on the main tiers
    if (spec.includeBaselineComparison) {
        const baselineEvents = generateDeterministicExecutionEvents({
            ...spec,
            runId: `${spec.runId}-baseline`,
            seed: (spec.seed || 42) + 7,
            baseTime: (spec.baseTime || 1700000000000) - 600000
        });
        for (const ev of baselineEvents) {
            store.applyEvent(ev);
        }
    }

    if (typeof global.gc === 'function') {
        global.gc();
    }
    const heapBefore = process.memoryUsage().heapUsed;

    // 1. Measure store ingestion
    const sampleEventLatenciesUs = [];
    const sampleStride = Math.max(1, Math.floor(events.length / 2000));
    const ingestStart = performance.now();
    for (let i = 0; i < events.length; i++) {
        if (i % sampleStride === 0) {
            const t0 = performance.now();
            store.applyEvent(events[i]);
            sampleEventLatenciesUs.push((performance.now() - t0) * 1000);
        } else {
            store.applyEvent(events[i]);
        }
    }
    const storeIngestMs = performance.now() - ingestStart;
    sampleEventLatenciesUs.sort((a, b) => a - b);

    const run = store.getRun(spec.runId);
    const allRuns = store.getAllRuns();
    const counts = computeExecutionCounts(run);

    // 2. Measure pure analytics computation (3 iterations median)
    const analyticsTimes = [];
    for (let k = 0; k < 3; k++) {
        const t0 = performance.now();
        computeRunAnalytics(run, { allRuns, topN: 6 });
        analyticsTimes.push(performance.now() - t0);
    }
    analyticsTimes.sort((a, b) => a - b);
    const analyticsMs = analyticsTimes[1];

    // 3. Measure Inspector snapshot build + JSON serialization
    const snapStart = performance.now();
    const snapshot = buildInspectorSnapshot(store);
    const snapshotBuildMs = performance.now() - snapStart;

    const serStart = performance.now();
    const snapshotJson = JSON.stringify(snapshot);
    const snapshotSerializeMs = performance.now() - serStart;
    const snapshotJsonBytes = Buffer.byteLength(snapshotJson, 'utf8');

    // 4. Measure Webview HTML rendering
    const htmlStart = performance.now();
    const html = getExecutionInspectorHtml({
        nonce: 'bench-nonce-fixed',
        cspSource: 'vscode-webview://bench',
        initialSnapshot: snapshot
    });
    const htmlRenderMs = performance.now() - htmlStart;
    const htmlBytes = Buffer.byteLength(html, 'utf8');

    const heapAfter = process.memoryUsage().heapUsed;
    const heapDeltaMB = (heapAfter - heapBefore) / (1024 * 1024);

    store.dispose();

    return {
        name: spec.label,
        scenarioCount: spec.scenarioCount,
        eventsApplied: events.length,
        counts: {
            total: counts.total,
            passed: counts.passed,
            failed: counts.failed,
            skipped: counts.skipped
        },
        storeIngestMs: Number(storeIngestMs.toFixed(2)),
        eventsPerSec: Math.round(events.length / Math.max(0.001, storeIngestMs / 1000)),
        p50EventUs: Number(percentile(sampleEventLatenciesUs, 0.5).toFixed(2)),
        p95EventUs: Number(percentile(sampleEventLatenciesUs, 0.95).toFixed(2)),
        analyticsMs: Number(analyticsMs.toFixed(2)),
        snapshotBuildMs: Number(snapshotBuildMs.toFixed(2)),
        snapshotSerializeMs: Number(snapshotSerializeMs.toFixed(2)),
        snapshotJsonKB: Number((snapshotJsonBytes / 1024).toFixed(1)),
        htmlRenderMs: Number(htmlRenderMs.toFixed(2)),
        htmlKB: Number((htmlBytes / 1024).toFixed(1)),
        outputTruncated: Boolean(run.outputTruncated),
        heapDeltaMB: Number(heapDeltaMB.toFixed(2)),
        thresholds: spec.thresholds,
        passedThresholds:
            storeIngestMs <= spec.thresholds.maxStoreIngestMs &&
            analyticsMs <= spec.thresholds.maxAnalyticsMs &&
            snapshotBuildMs <= spec.thresholds.maxSnapshotBuildMs &&
            htmlRenderMs <= spec.thresholds.maxHtmlRenderMs
    };
}

function collectEnvironmentMetadata() {
    const cpus = os.cpus();
    return {
        timestampUtc: new Date().toISOString(),
        nodeVersion: process.version,
        v8Version: process.versions.v8,
        platform: `${os.platform()} ${os.release()} (${os.arch()})`,
        cpuModel: cpus[0]?.model?.trim() || 'unknown',
        cpuCores: cpus.length,
        totalMemoryGB: Number((os.totalmem() / (1024 ** 3)).toFixed(1))
    };
}

function runAllBenchmarks() {
    const workloads = [
        {
            label: '100 cases (standard + comparison)',
            runId: 'bench-100',
            scenarioCount: 100,
            stepsPerScenario: 3,
            failureRatio: 0.08,
            outlineRatio: 0.25,
            includeBaselineComparison: true,
            thresholds: { maxStoreIngestMs: 250, maxAnalyticsMs: 50, maxSnapshotBuildMs: 100, maxHtmlRenderMs: 100 }
        },
        {
            label: '1,000 cases (standard + comparison)',
            runId: 'bench-1000',
            scenarioCount: 1000,
            stepsPerScenario: 3,
            failureRatio: 0.08,
            outlineRatio: 0.25,
            includeBaselineComparison: true,
            thresholds: { maxStoreIngestMs: 1000, maxAnalyticsMs: 250, maxSnapshotBuildMs: 400, maxHtmlRenderMs: 400 }
        },
        {
            label: '5,000 cases (enterprise scale)',
            runId: 'bench-5000',
            scenarioCount: 5000,
            stepsPerScenario: 3,
            failureRatio: 0.05,
            outlineRatio: 0.25,
            includeBaselineComparison: false,
            thresholds: { maxStoreIngestMs: 4000, maxAnalyticsMs: 1200, maxSnapshotBuildMs: 2000, maxHtmlRenderMs: 2000 }
        },
        {
            label: 'Large Outline (1,000 outline rows)',
            runId: 'bench-outline-1000',
            scenarioCount: 1000,
            stepsPerScenario: 3,
            failureRatio: 0.05,
            outlineRatio: 1.0,
            includeBaselineComparison: false,
            thresholds: { maxStoreIngestMs: 1000, maxAnalyticsMs: 350, maxSnapshotBuildMs: 500, maxHtmlRenderMs: 500 }
        },
        {
            label: 'Long Logs (500 cases × 2KB logs)',
            runId: 'bench-long-logs',
            scenarioCount: 500,
            stepsPerScenario: 2,
            failureRatio: 0.05,
            outlineRatio: 0.1,
            logLineLength: 1000,
            logLinesPerScenario: 2,
            includeBaselineComparison: false,
            thresholds: { maxStoreIngestMs: 1000, maxAnalyticsMs: 200, maxSnapshotBuildMs: 400, maxHtmlRenderMs: 400 }
        },
        {
            label: 'High Failures (1,000 cases, 50% fail)',
            runId: 'bench-high-failures',
            scenarioCount: 1000,
            stepsPerScenario: 3,
            failureRatio: 0.5,
            outlineRatio: 0.2,
            includeBaselineComparison: false,
            thresholds: { maxStoreIngestMs: 1200, maxAnalyticsMs: 400, maxSnapshotBuildMs: 600, maxHtmlRenderMs: 600 }
        },
        {
            label: 'Burst Events (2,000 cases × 5 steps)',
            runId: 'bench-burst-events',
            scenarioCount: 2000,
            stepsPerScenario: 5,
            failureRatio: 0.05,
            outlineRatio: 0.15,
            logLineLength: 120,
            logLinesPerScenario: 2,
            includeBaselineComparison: false,
            thresholds: { maxStoreIngestMs: 2500, maxAnalyticsMs: 700, maxSnapshotBuildMs: 1000, maxHtmlRenderMs: 1000 }
        },
        {
            label: 'pytest-bdd Large Outline (1,200 outline rows)',
            runId: 'bench-pytest-outline-1200',
            framework: 'pytest-bdd',
            scenarioCount: 1200,
            stepsPerScenario: 3,
            failureRatio: 0.05,
            outlineRatio: 1.0,
            logLineLength: 160,
            logLinesPerScenario: 1,
            includeBaselineComparison: false,
            thresholds: { maxStoreIngestMs: 1500, maxAnalyticsMs: 450, maxSnapshotBuildMs: 600, maxHtmlRenderMs: 600 }
        }
    ];

    // Warm-up JIT with a tiny 20-case run
    measureWorkload({
        label: 'warmup',
        runId: 'bench-warmup',
        scenarioCount: 20,
        stepsPerScenario: 2,
        thresholds: { maxStoreIngestMs: 1000, maxAnalyticsMs: 1000, maxSnapshotBuildMs: 1000, maxHtmlRenderMs: 1000 }
    });

    const environment = collectEnvironmentMetadata();
    const results = workloads.map(measureWorkload);
    return { environment, results };
}

function formatMarkdownReport(report) {
    const env = report.environment;
    const lines = [
        '### Execution Dataset Benchmark Report',
        '',
        `- **Recorded:** \`${env.timestampUtc}\``,
        `- **Runtime:** Node \`${env.nodeVersion}\` (V8 \`${env.v8Version}\`)`,
        `- **Machine:** ${env.cpuModel} (${env.cpuCores} logical cores, ${env.totalMemoryGB} GB RAM) on \`${env.platform}\``,
        '',
        '| Workload | Events | Store Ingest (ms) | Throughput (ev/s) | Analytics (ms) | Snapshot Build (ms) | Snapshot JSON (KB) | HTML Render (ms) | HTML (KB) | Truncated | Thresholds |',
        '|---|---:|---:|---:|---:|---:|---:|---:|---:|:---:|:---:|'
    ];
    for (const r of report.results) {
        lines.push(
            `| ${r.name} | ${r.eventsApplied.toLocaleString('en-US')} | ${r.storeIngestMs} | ${r.eventsPerSec.toLocaleString('en-US')} | ${r.analyticsMs} | ${r.snapshotBuildMs} | ${r.snapshotJsonKB} | ${r.htmlRenderMs} | ${r.htmlKB} | ${r.outputTruncated ? 'Yes' : 'No'} | ${r.passedThresholds ? 'PASS' : 'FAIL'} |`
        );
    }
    return lines.join('\n');
}

if (require.main === module) {
    const args = process.argv.slice(2);
    const asJson = args.includes('--json');
    const report = runAllBenchmarks();
    if (asJson) {
        console.log(JSON.stringify(report, null, 2));
    } else {
        console.log(formatMarkdownReport(report));
    }
    const allPassed = report.results.every(r => r.passedThresholds);
    if (!allPassed) {
        console.error('\nOne or more benchmark thresholds were exceeded.');
        process.exit(1);
    }
}

module.exports = {
    generateDeterministicExecutionEvents,
    measureWorkload,
    runAllBenchmarks,
    formatMarkdownReport
};
