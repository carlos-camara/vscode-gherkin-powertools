import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { performance } from 'perf_hooks';
import { SymbolCache, FeatureCache } from '../../cache';
import { astRepository } from '../../ast';
import { discoveryService } from '../../discovery';
import { featureDiscoveryService } from '../../featureDiscovery';
import { WorkspaceGraph } from '../../graph';

interface FixtureOptions {
    caseCount: number;
    scenariosPerFeature?: number;
    stepFileCount?: number;
    excludedNoiseFiles?: number;
}

function generateDeterministicWorkspace(rootDir: string, options: FixtureOptions): {
    featureUris: vscode.Uri[];
    stepUris: vscode.Uri[];
    noiseUris: vscode.Uri[];
    generatedCases: number;
} {
    const scenariosPerFeature = options.scenariosPerFeature ?? 50;
    const stepFileCount = options.stepFileCount ?? Math.max(2, Math.min(25, Math.ceil(options.caseCount / 250)));
    const featuresDir = path.join(rootDir, 'features');
    const stepsDir = path.join(featuresDir, 'steps');
    fs.mkdirSync(stepsDir, { recursive: true });

    const totalPatterns = Math.max(10, Math.min(200, Math.ceil(options.caseCount / 25)));
    const patternsPerFile = Math.ceil(totalPatterns / stepFileCount);
    const stepUris: vscode.Uri[] = [];

    for (let f = 0; f < stepFileCount; f++) {
        const startIdx = f * patternsPerFile;
        const endIdx = Math.min(totalPatterns, startIdx + patternsPerFile);
        if (startIdx >= endIdx) {
            break;
        }
        const lines = ['from behave import given, when, then', ''];
        for (let p = startIdx; p < endIdx; p++) {
            lines.push(`@given("ws ${p} item {id:d} exists")`);
            lines.push(`def step_g_${p}(context, id): pass`, '');
            lines.push(`@when("ws ${p} runs action {name}")`);
            lines.push(`def step_w_${p}(context, name): pass`, '');
            lines.push(`@then("ws ${p} returns {status}")`);
            lines.push(`def step_t_${p}(context, status): pass`, '');
        }
        const filePath = path.join(stepsDir, `steps_${String(f).padStart(3, '0')}.py`);
        fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
        stepUris.push(vscode.Uri.file(filePath));
    }

    const featureUris: vscode.Uri[] = [];
    const featureCount = Math.max(1, Math.ceil(options.caseCount / scenariosPerFeature));
    let remaining = options.caseCount;
    let generatedCases = 0;

    for (let f = 0; f < featureCount && remaining > 0; f++) {
        const localTarget = Math.min(remaining, scenariosPerFeature);
        const lines = [`@mod_${f % 5}`, `Feature: Module ${f + 1}`, ''];
        let localCases = 0;
        let idx = 0;
        while (localCases < localTarget) {
            const pIdx = (f * 5 + idx) % totalPatterns;
            lines.push(`  @case_${idx % 4}`);
            lines.push(`  Scenario: Case ${f + 1}-${idx + 1}`);
            lines.push(`    Given ws ${pIdx} item ${idx + 1} exists`);
            lines.push(`    When ws ${pIdx} runs action op_${idx}`);
            lines.push(`    Then ws ${pIdx} returns ok`);
            lines.push('');
            localCases++;
            generatedCases++;
            idx++;
        }
        const filePath = path.join(featuresDir, `mod_${String(f).padStart(4, '0')}.feature`);
        fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
        featureUris.push(vscode.Uri.file(filePath));
        remaining -= localCases;
    }

    const noiseUris: vscode.Uri[] = [];
    const excludedCount = options.excludedNoiseFiles ?? 0;
    if (excludedCount > 0) {
        const noiseRoots = [
            path.join(rootDir, 'node_modules', 'pkg', 'features', 'steps'),
            path.join(rootDir, '.venv', 'lib', 'site-packages', 'steps'),
            path.join(rootDir, 'venv', 'lib', 'features'),
            path.join(rootDir, 'env', 'features'),
            path.join(rootDir, '.git', 'hooks', 'steps')
        ];
        for (const nr of noiseRoots) {
            fs.mkdirSync(nr, { recursive: true });
        }
        for (let i = 0; i < excludedCount; i++) {
            const nr = noiseRoots[i % noiseRoots.length];
            const isFeature = i % 2 === 0;
            const filePath = path.join(nr, isFeature ? `ignored_${i}.feature` : `ignored_steps_${i}.py`);
            fs.writeFileSync(
                filePath,
                isFeature
                    ? 'Feature: Ignored\n  Scenario: S\n    Given ignored\n'
                    : '@given("ignored step")\ndef step_ign(context): pass\n',
                'utf8'
            );
            noiseUris.push(vscode.Uri.file(filePath));
        }
    }

    return { featureUris, stepUris, noiseUris, generatedCases };
}

suite('Workspace Indexing Performance & Consistency Benchmark Suite', function () {
    this.timeout(60_000);

    let tmpDir: string;
    const origGetStepFiles = discoveryService.getStepFiles.bind(discoveryService);
    const origGetFeatureFiles = featureDiscoveryService.getFeatureFiles.bind(featureDiscoveryService);

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-ws-bench-test-'));
        astRepository.clear();
    });

    teardown(() => {
        (discoveryService as any).getStepFiles = origGetStepFiles;
        (featureDiscoveryService as any).getFeatureFiles = origGetFeatureFiles;
        astRepository.clear();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('Normal success case & scaling: cold, warm, and incremental indexing stay within regression budgets from 100 to 10,000 cases', async () => {
        // 100-case baseline
        const dir100 = path.join(tmpDir, 'ws100');
        const fx100 = generateDeterministicWorkspace(dir100, { caseCount: 100, scenariosPerFeature: 20, stepFileCount: 5 });
        (discoveryService as any).getStepFiles = async () => fx100.stepUris;
        (featureDiscoveryService as any).getFeatureFiles = async () => fx100.featureUris;

        const sym100 = new SymbolCache();
        const feat100 = new FeatureCache();
        const graph100 = new WorkspaceGraph(sym100);
        try {
            const tCold0 = performance.now();
            await sym100.ensureInitialized();
            await feat100.ensureInitialized();
            await graph100.initialize();
            const cold100Ms = performance.now() - tCold0;

            assert.strictEqual(sym100.state, 'ready');
            assert.strictEqual(feat100.state, 'ready');
            assert.strictEqual(graph100.currentGeneration.getAllStepNodes().length, 300);
            assert.strictEqual(graph100.currentGeneration.unresolvedSteps.size, 0);
            assert.ok(cold100Ms < 2000, `100-case cold indexing should stay under 2000ms (got ${cold100Ms.toFixed(1)}ms)`);

            // Warm AST re-read
            const tWarm0 = performance.now();
            for (const fUri of fx100.featureUris) {
                const text = fs.readFileSync(fUri.fsPath, 'utf8');
                await astRepository.getAST({ uri: fUri, version: 0, getText: () => text });
            }
            const warm100Ms = performance.now() - tWarm0;
            assert.ok(warm100Ms < 200, `100-case warm pass should stay under 200ms (got ${warm100Ms.toFixed(1)}ms)`);
        } finally {
            graph100.dispose();
            feat100.dispose();
            sym100.dispose();
        }

        // 10,000-case enterprise-scale cold + incremental benchmark
        astRepository.clear();
        const dir10k = path.join(tmpDir, 'ws10k');
        const fx10k = generateDeterministicWorkspace(dir10k, { caseCount: 10_000, scenariosPerFeature: 100, stepFileCount: 25 });
        (discoveryService as any).getStepFiles = async () => fx10k.stepUris;
        (featureDiscoveryService as any).getFeatureFiles = async () => fx10k.featureUris;

        const sym10k = new SymbolCache();
        const feat10k = new FeatureCache();
        const graph10k = new WorkspaceGraph(sym10k);
        try {
            const tCold0 = performance.now();
            await sym10k.ensureInitialized();
            await feat10k.ensureInitialized();
            await graph10k.initialize();
            const cold10kMs = performance.now() - tCold0;

            assert.strictEqual(fx10k.generatedCases, 10_000);
            assert.strictEqual(graph10k.currentGeneration.getAllStepNodes().length, 30_000);
            assert.strictEqual(graph10k.currentGeneration.unresolvedSteps.size, 0);
            assert.ok(cold10kMs < 40_000, `10,000-case cold indexing should stay under 40s budget (got ${cold10kMs.toFixed(1)}ms)`);

            // Incremental edit of 1 feature file inside a 10,000-case workspace
            const editedUri = fx10k.featureUris[0];
            fs.writeFileSync(
                editedUri.fsPath,
                '@inc_10k\nFeature: Edited\n  Scenario: Single\n    Given ws 0 item 1 exists\n',
                'utf8'
            );
            astRepository.invalidate(editedUri);
            const tInc0 = performance.now();
            await feat10k.updateFile(editedUri);
            const incMs = performance.now() - tInc0;
            assert.strictEqual(await feat10k.getTagBlastRadius('@inc_10k'), 1);
            assert.ok(incMs < 1500, `Incremental update in 10k workspace should stay under 1500ms (got ${incMs.toFixed(1)}ms)`);
        } finally {
            graph10k.dispose();
            feat10k.dispose();
            sym10k.dispose();
        }
    });

    test('Excluded folders (node_modules, .venv, venv, env, .git) are completely filtered out across both discovery services', () => {
        const dirExcl = path.join(tmpDir, 'ws-excluded');
        const fx = generateDeterministicWorkspace(dirExcl, {
            caseCount: 100,
            scenariosPerFeature: 20,
            stepFileCount: 4,
            excludedNoiseFiles: 200
        });

        // Every noise URI must be rejected by both discovery services' default ignore globs
        let leakedSteps = 0;
        let leakedFeatures = 0;
        for (const nUri of fx.noiseUris) {
            if (nUri.fsPath.endsWith('.py') && !discoveryService.isIgnored(nUri)) {
                leakedSteps++;
            }
            if (nUri.fsPath.endsWith('.feature') && !featureDiscoveryService.isIgnored(nUri)) {
                leakedFeatures++;
            }
        }
        assert.strictEqual(leakedSteps, 0, 'Zero Python step files inside excluded folders may leak into SymbolCache');
        assert.strictEqual(leakedFeatures, 0, 'Zero feature files inside excluded folders may leak into FeatureCache');

        // Real workspace files must never be falsely ignored
        for (const fUri of fx.featureUris) {
            assert.strictEqual(featureDiscoveryService.isIgnored(fUri), false);
        }
        for (const sUri of fx.stepUris) {
            assert.strictEqual(discoveryService.isIgnored(sUri), false);
        }
    });

    test('Rapid changes coalesce cleanly to final workspace state without stale tags or definitions', async () => {
        const dirRapid = path.join(tmpDir, 'ws-rapid');
        const fx = generateDeterministicWorkspace(dirRapid, { caseCount: 100, scenariosPerFeature: 20, stepFileCount: 4 });
        (discoveryService as any).getStepFiles = async () => fx.stepUris;
        (featureDiscoveryService as any).getFeatureFiles = async () => fx.featureUris;

        const symCache = new SymbolCache();
        const featCache = new FeatureCache();
        try {
            await symCache.ensureInitialized();
            await featCache.ensureInitialized();

            const targetFeature = fx.featureUris[0];
            const targetStep = fx.stepUris[0];
            const updates: Array<Promise<void>> = [];

            const t0 = performance.now();
            for (let i = 0; i < 20; i++) {
                fs.writeFileSync(
                    targetFeature.fsPath,
                    `@burst_${i}\nFeature: Burst ${i}\n  Scenario: S\n    Given burst step ${i}\n`,
                    'utf8'
                );
                astRepository.invalidate(targetFeature);
                updates.push(featCache.updateFile(targetFeature));
                fs.writeFileSync(
                    targetStep.fsPath,
                    `@given("burst step ${i}")\ndef step_burst_${i}(context): pass\n`,
                    'utf8'
                );
                updates.push(symCache.updateFile(targetStep));
            }
            await Promise.all(updates);
            const elapsedMs = performance.now() - t0;

            assert.strictEqual(await featCache.getTagBlastRadius('@burst_0'), 0, 'Superseded burst tags must not linger');
            assert.strictEqual(await featCache.getTagBlastRadius('@burst_19'), 1, 'Final burst tag must be indexed');
            assert.strictEqual((await symCache.getStepDefinitions('burst step 0', 'given')).length, 0);
            assert.strictEqual((await symCache.getStepDefinitions('burst step 19', 'given')).length, 1);
            assert.ok(elapsedMs < 2000, `20-edit coalesced burst should complete quickly (<2000ms), got ${elapsedMs.toFixed(1)}ms`);
        } finally {
            featCache.dispose();
            symCache.dispose();
        }
    });

    test('Failure paths (malformed feature syntax, missing files, and canceled cold indexing) leave consistent state and recover cleanly', async () => {
        const dirFail = path.join(tmpDir, 'ws-failure');
        const fx = generateDeterministicWorkspace(dirFail, { caseCount: 40, scenariosPerFeature: 20, stepFileCount: 2 });

        // Add one malformed .feature file and one non-existent URI alongside valid workspace files
        const brokenFeaturePath = path.join(dirFail, 'features', 'broken.feature');
        fs.writeFileSync(
            brokenFeaturePath,
            'Given orphan step outside any feature\n  | col1 | col2 |\n  | only_one |\n',
            'utf8'
        );
        const brokenUri = vscode.Uri.file(brokenFeaturePath);
        const missingUri = vscode.Uri.file(path.join(dirFail, 'features', 'does_not_exist.feature'));

        (discoveryService as any).getStepFiles = async () => fx.stepUris;
        (featureDiscoveryService as any).getFeatureFiles = async () => [...fx.featureUris, brokenUri, missingUri];

        const symCache = new SymbolCache();
        const featCache = new FeatureCache();
        const graph = new WorkspaceGraph(symCache);
        try {
            // 1. Canceled cold start must leave clean uninitialized state (never half-ready)
            const cts = new vscode.CancellationTokenSource();
            cts.cancel();
            await symCache.ensureInitialized(cts.token);
            await featCache.ensureInitialized(cts.token);
            await graph.initialize(cts.token);
            cts.dispose();

            assert.strictEqual(symCache.state, 'uninitialized');
            assert.strictEqual(featCache.state, 'uninitialized');
            assert.strictEqual(graph.currentGeneration.nodes.size, 0);

            // 2. Subsequent healthy cold start succeeds despite broken/missing files without corrupting valid nodes
            await symCache.ensureInitialized();
            await featCache.ensureInitialized();
            await graph.initialize();

            assert.strictEqual(symCache.state, 'ready');
            assert.strictEqual(featCache.state, 'ready');
            // All 40 valid scenarios × 3 steps = 120 valid step nodes must still be resolved cleanly
            assert.strictEqual(graph.currentGeneration.getAllStepNodes().length, 120);
            assert.strictEqual(graph.currentGeneration.unresolvedSteps.size, 0);
            assert.ok(graph.currentGeneration.parseErrors.size >= 1, 'Broken feature parse errors must be recorded separately');
        } finally {
            graph.dispose();
            featCache.dispose();
            symCache.dispose();
        }
    });
});
