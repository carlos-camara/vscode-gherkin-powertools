#!/usr/bin/env node
'use strict';

/**
 * Repeatable benchmark harness for pytest-bdd Test Explorer collection indexing
 * and leaf row classification on large Scenario Outlines (500, 1,000, 2,000, 5,000 rows).
 *
 * Measures:
 * - Total classification latency (median & p95 across repeated trials)
 * - Event-loop delay / blocking during classification
 * - Exact nodeid verification across every leaf row
 * - Heap memory before/after index eviction & GC (when launched with --expose-gc)
 *
 * Usage:
 *   npm run compile && node --expose-gc scripts/benchmark-pytest-collection-index.js [--sizes 500,1000,2000,5000] [--trials 5] [--json]
 */

const fs = require('fs');
const path = require('path');
const Module = require('module');
const { performance, monitorEventLoopDelay } = require('perf_hooks');

const repoRoot = path.resolve(__dirname, '..');
const outRoot = path.join(repoRoot, 'out');

if (!fs.existsSync(path.join(outRoot, 'frameworks', 'testExplorerMetadata.js'))) {
    console.error('Compiled output not found in out/. Run `npm run compile` first.');
    process.exit(1);
}

// Minimal `vscode` shim so pure collection/metadata modules run directly in Node.
const originalResolveFilename = Module._resolveFilename;
const vscodeShimId = '__gherkin_collection_bench_vscode_shim__';
Module._resolveFilename = function patchedResolve(request, parent, isMain, options) {
    if (request === 'vscode') {
        return vscodeShimId;
    }
    return originalResolveFilename.call(this, request, parent, isMain, options);
};
require.cache[vscodeShimId] = {
    id: vscodeShimId,
    filename: vscodeShimId,
    loaded: true,
    exports: {
        window: {
            createOutputChannel: () => ({ appendLine: () => undefined, show: () => undefined, dispose: () => undefined })
        },
        workspace: { isTrusted: true, workspaceFolders: [], getWorkspaceFolder: () => undefined },
        Uri: {
            file: (p) => ({ scheme: 'file', fsPath: p, path: p.replace(/\\/g, '/'), toString: () => `file://${p.replace(/\\/g, '/')}` }),
            parse: (u) => ({ scheme: 'file', fsPath: u, path: u, toString: () => u })
        }
    }
};

const {
    classifyPytestBddScenarioOrExampleForTree,
    createPytestBddCollectionReportIndex
} = require(path.join(outRoot, 'frameworks', 'testExplorerMetadata.js'));
const { buildPytestBddBindingGraph } = require(path.join(outRoot, 'frameworks', 'pytestBddBindings.js'));

function parseArgs(argv) {
    let sizes = [500, 1000, 2000, 5000];
    let trials = 5;
    let json = false;
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === '--sizes' && argv[i + 1]) {
            sizes = argv[++i]
                .split(',')
                .map(s => parseInt(s.trim(), 10))
                .filter(n => Number.isFinite(n) && n > 0);
        } else if (argv[i] === '--trials' && argv[i + 1]) {
            trials = Math.max(1, parseInt(argv[++i], 10) || 5);
        } else if (argv[i] === '--json') {
            json = true;
        }
    }
    return { sizes, trials, json };
}

function percentile(sortedValues, p) {
    if (sortedValues.length === 0) {
        return 0;
    }
    const idx = Math.min(sortedValues.length - 1, Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1));
    return sortedValues[idx];
}

function buildSyntheticOutlineDataset(rowCount, runTag) {
    const root = `file:///ws/project-${runTag}`;
    const feat = `${root}/features/large_outline.feature`;
    const pyUri = `${root}/tests/test_large_outline.py`;
    const items = [];
    for (let i = 0; i < rowCount; i++) {
        const idVal = `row-${i}`;
        items.push({
            nodeid: `tests/test_large_outline.py::test_row[${idVal}]`,
            modulePath: `/ws/project-${runTag}/tests/test_large_outline.py`,
            moduleRelPath: 'tests/test_large_outline.py',
            moduleCanonicalUri: pyUri,
            functionName: 'test_row',
            featurePath: `/ws/project-${runTag}/features/large_outline.feature`,
            featureCanonicalUri: feat,
            scenarioName: 'Large Outline',
            scenarioLine: 2,
            isOutline: true,
            callspecId: idVal,
            exampleIndex: i,
            exampleParams: { id: idVal },
            exampleParamsTruncated: false,
            nonExampleParamNames: [],
            dynamicMetadataUnresolved: false
        });
    }
    const report = {
        schemaVersion: 1,
        collectionId: `bench-${runTag}-${rowCount}`,
        projectRootPath: `/ws/project-${runTag}`,
        projectRootCanonicalUri: root,
        exitStatus: 0,
        ordinaryPytestItemCount: 0,
        deselectedBddCount: 0,
        deselectedOrdinaryCount: 0,
        items,
        collectionErrors: [],
        warnings: [],
        truncatedExampleItemCount: 0
    };
    const bindingGraph = buildPytestBddBindingGraph({
        projectRootUri: root,
        features: [],
        modules: []
    });
    return { root, feat, report, bindingGraph };
}

async function runSingleTrial(rowCount, trialIdx) {
    const { root, feat, report, bindingGraph } = buildSyntheticOutlineDataset(rowCount, `t${trialIdx}`);
    const loopMonitor = monitorEventLoopDelay({ resolution: 1 });
    loopMonitor.enable();
    await new Promise(resolve => setTimeout(resolve, 2));

    const t0 = performance.now();
    const collectionIndex =
        typeof createPytestBddCollectionReportIndex === 'function'
            ? createPytestBddCollectionReportIndex(report)
            : undefined;
    for (let i = 0; i < rowCount; i++) {
        const idVal = `row-${i}`;
        const res = classifyPytestBddScenarioOrExampleForTree({
            kind: 'example',
            featureCanonicalUri: feat,
            projectRootCanonicalUri: root,
            scenarioName: 'Large Outline',
            scenarioLine: 2,
            scenarioOrdinal: 0,
            bindingGraph,
            collectionReport: report,
            ...(collectionIndex ? { collectionIndex } : {}),
            exampleRow: {
                columns: ['id'],
                values: [idVal],
                rowIndexInOutline: i,
                totalOutlineRows: rowCount,
                duplicateOccurrenceIndex: 0,
                totalDuplicateOccurrences: 1
            }
        });
        const expected = `tests/test_large_outline.py::test_row[${idVal}]`;
        if (!res.metadata.runnable || res.metadata.collectedNodeIds.length !== 1 || res.metadata.collectedNodeIds[0] !== expected) {
            throw new Error(`Row ${i} mismatch: got ${JSON.stringify(res.metadata.collectedNodeIds)}`);
        }
    }
    const elapsedMs = performance.now() - t0;

    await new Promise(resolve => setTimeout(resolve, 2));
    loopMonitor.disable();
    const maxLoopDelayMs = Number.isFinite(loopMonitor.max) ? loopMonitor.max / 1e6 : 0;
    return {
        elapsedMs: Number(elapsedMs.toFixed(2)),
        maxLoopDelayMs: Number(maxLoopDelayMs.toFixed(2))
    };
}

function populateEvictionCaches(cache, indexCache, rowCount) {
    const { root, report } = buildSyntheticOutlineDataset(rowCount, 'mem');
    cache.set(root, report);
    if (typeof createPytestBddCollectionReportIndex === 'function') {
        indexCache.set(root, createPytestBddCollectionReportIndex(report));
    }
}

function measureEvictionMemory(rowCount) {
    const forceGc = () => {
        if (typeof global.gc === 'function') {
            global.gc();
            global.gc();
        }
    };
    forceGc();
    const heapBeforeMb = process.memoryUsage().heapUsed / (1024 * 1024);
    const cache = new Map();
    const indexCache = new Map();
    populateEvictionCaches(cache, indexCache, rowCount);
    forceGc();
    const heapLoadedMb = process.memoryUsage().heapUsed / (1024 * 1024);

    // Simulate removing the root and releasing report + index references
    cache.clear();
    indexCache.clear();
    forceGc();
    const heapAfterEvictMb = process.memoryUsage().heapUsed / (1024 * 1024);
    return {
        gcExposed: typeof global.gc === 'function',
        heapBeforeMb: Number(heapBeforeMb.toFixed(2)),
        heapLoadedMb: Number(heapLoadedMb.toFixed(2)),
        heapAfterEvictMb: Number(heapAfterEvictMb.toFixed(2)),
        retainedDeltaMb: Number((heapAfterEvictMb - heapBeforeMb).toFixed(2))
    };
}

async function main() {
    const { sizes, trials, json } = parseArgs(process.argv.slice(2));
    const results = [];
    for (const rowCount of sizes) {
        const durations = [];
        const loopDelays = [];
        for (let t = 0; t < trials; t++) {
            const sample = await runSingleTrial(rowCount, t);
            durations.push(sample.elapsedMs);
            loopDelays.push(sample.maxLoopDelayMs);
        }
        const sortedDurations = [...durations].sort((a, b) => a - b);
        const sortedDelays = [...loopDelays].sort((a, b) => a - b);
        results.push({
            rows: rowCount,
            trials,
            medianMs: percentile(sortedDurations, 50),
            p95Ms: percentile(sortedDurations, 95),
            maxEventLoopDelayMs: sortedDelays[sortedDelays.length - 1],
            samplesMs: durations
        });
    }
    const maxSize = sizes[sizes.length - 1] || 5000;
    const memoryAfterRootRemoval = measureEvictionMemory(maxSize);
    const summary = {
        nodeVersion: process.version,
        indexedMode: typeof createPytestBddCollectionReportIndex === 'function',
        results,
        memoryAfterRootRemoval
    };
    if (json) {
        console.log(JSON.stringify(summary, null, 2));
    } else {
        console.log(`Node ${summary.nodeVersion} | indexedMode=${summary.indexedMode}`);
        for (const r of results) {
            console.log(
                `  N=${String(r.rows).padStart(5)} | median=${r.medianMs}ms | p95=${r.p95Ms}ms | maxLoopDelay=${r.maxEventLoopDelayMs}ms`
            );
        }
        console.log(
            `  Memory (N=${maxSize}, gcExposed=${memoryAfterRootRemoval.gcExposed}): ` +
            `before=${memoryAfterRootRemoval.heapBeforeMb}MiB, loaded=${memoryAfterRootRemoval.heapLoadedMb}MiB, ` +
            `afterEvict=${memoryAfterRootRemoval.heapAfterEvictMb}MiB, delta=${memoryAfterRootRemoval.retainedDeltaMb}MiB`
        );
    }
}

main();
