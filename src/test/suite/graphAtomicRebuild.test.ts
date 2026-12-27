import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { WorkspaceGraph, StepDefNode } from '../../graph';
import { SymbolCache, StepDefinition } from '../../cache';
import { WorkspaceEventBus } from '../../eventBus';
import { featureDiscoveryService } from '../../featureDiscovery';
import { astRepository } from '../../ast';
import { compileBehavePatternDetails } from '../../stepMatcher';

function createDeferred<T>(): {
    promise: Promise<T>;
    resolve: (value: T) => void;
    reject: (err: unknown) => void;
} {
    let resolve!: (value: T) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

function makeStepDef(uri: vscode.Uri, line: number, pattern: string, type: 'given' | 'when' | 'then' | 'step' = 'given'): StepDefinition {
    const compiled = compileBehavePatternDetails(pattern, 'parse');
    const regex = compiled.ok && compiled.regexSource
        ? new RegExp(compiled.regexSource, compiled.flags)
        : undefined;
    return {
        id: `${uri.toString()}:${line}`,
        type,
        rawPattern: pattern,
        matcherType: 'parse',
        isRawString: true,
        regex,
        requiredLiterals: [],
        unboundedWildcardCount: 0,
        evaluable: Boolean(regex),
        uri,
        decoratorRange: new vscode.Range(line, 0, line, 20),
        functionName: `step_fn_${line}`
    };
}

suite('WorkspaceGraph Atomic Full Rebuild Test Suite', () => {
    let sandbox: sinon.SinonSandbox;
    let tmpDir: string;
    let symbolCache: SymbolCache;
    let graph: WorkspaceGraph;
    let eventBus: WorkspaceEventBus;

    let featureAUri: vscode.Uri;
    let featureBUri: vscode.Uri;
    let stepsUri: vscode.Uri;
    let initialDefs: StepDefinition[];

    setup(() => {
        sandbox = sinon.createSandbox();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-atomic-graph-'));
        const featuresDir = path.join(tmpDir, 'features');
        const stepsDir = path.join(featuresDir, 'steps');
        fs.mkdirSync(stepsDir, { recursive: true });

        const featureAPath = path.join(featuresDir, 'alpha.feature');
        const featureBPath = path.join(featuresDir, 'beta.feature');
        const stepsPath = path.join(stepsDir, 'common_steps.py');

        fs.writeFileSync(
            featureAPath,
            [
                'Feature: Alpha Feature',
                '  @smoke',
                '  Scenario: Alpha Scenario',
                '    Given alpha is ready'
            ].join('\n'),
            'utf8'
        );
        fs.writeFileSync(
            featureBPath,
            [
                'Feature: Beta Feature',
                '  @regression',
                '  Scenario: Beta Scenario',
                '    Given beta is ready'
            ].join('\n'),
            'utf8'
        );
        fs.writeFileSync(
            stepsPath,
            [
                'from behave import given',
                "@given('alpha is ready')",
                'def step_alpha(context):',
                '    pass',
                "@given('beta is ready')",
                'def step_beta(context):',
                '    pass'
            ].join('\n'),
            'utf8'
        );

        featureAUri = vscode.Uri.file(featureAPath);
        featureBUri = vscode.Uri.file(featureBPath);
        stepsUri = vscode.Uri.file(stepsPath);
        initialDefs = [
            makeStepDef(stepsUri, 1, 'alpha is ready', 'given'),
            makeStepDef(stepsUri, 4, 'beta is ready', 'given')
        ];

        symbolCache = new SymbolCache();
        sandbox.stub(symbolCache, 'getAllStepDefinitions').resolves(initialDefs);
        sandbox.stub(symbolCache, 'getStepDefinitions').callsFake(async (stepText: string) => {
            return initialDefs.filter(d => d.regex?.test(stepText));
        });
        sandbox.stub(symbolCache, 'getUnsupportedStepDefinitions').resolves([]);

        graph = new WorkspaceGraph(symbolCache);
        eventBus = new WorkspaceEventBus();
        graph.setEventBus(eventBus);
    });

    teardown(() => {
        graph.dispose();
        symbolCache.dispose();
        eventBus.dispose();
        astRepository.invalidate(featureAUri);
        astRepository.invalidate(featureBUri);
        sandbox.restore();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('keeps existing valid generation readable while full rebuild constructs replacement and swaps atomically', async () => {
        const discoveryStub = sandbox.stub(featureDiscoveryService, 'getFeatureFiles');
        discoveryStub.onFirstCall().resolves([featureAUri]);

        await graph.initialize();
        const genBefore = graph.currentGeneration;
        assert.strictEqual(genBefore.version, 1);
        assert.strictEqual(genBefore.getAllStepNodes().length, 1);
        assert.strictEqual(genBefore.getAllStepNodes()[0].text, 'alpha is ready');
        assert.strictEqual(graph.isStale, false);
        assert.strictEqual(graph.isRebuilding, false);

        // Pause the second discovery call mid-rebuild to inspect live readable state
        const pausedDiscovery = createDeferred<vscode.Uri[]>();
        discoveryStub.onSecondCall().returns(pausedDiscovery.promise);

        const rebuildPromise = graph.rebuildGraph();
        // Yield once so rebuildGraph enters getFeatureFiles()
        await new Promise(resolve => setImmediate(resolve));

        // Consumers must still see the complete previous generation (never an empty graph)
        assert.strictEqual(graph.isRebuilding, true);
        assert.strictEqual(graph.isStale, false);
        assert.strictEqual(graph.currentGeneration, genBefore, 'currentGeneration must not change before rebuild finishes');
        assert.strictEqual(graph.currentGeneration.getAllStepNodes().length, 1);
        assert.strictEqual(graph.currentGeneration.getAllStepNodes()[0].text, 'alpha is ready');

        // Complete rebuild with only beta.feature (alpha.feature removed)
        pausedDiscovery.resolve([featureBUri]);
        await rebuildPromise;

        assert.strictEqual(graph.isRebuilding, false);
        assert.strictEqual(graph.isStale, false);
        assert.strictEqual(graph.lastRebuildError, undefined);
        assert.strictEqual(graph.currentGeneration.version, genBefore.version + 1);
        assert.strictEqual(graph.currentGeneration.getAllStepNodes().length, 1);
        assert.strictEqual(graph.currentGeneration.getAllStepNodes()[0].text, 'beta is ready');
        assert.strictEqual(
            graph.currentGeneration.getImpactedScenarios('@smoke').length,
            0,
            'Removed feature nodes must not leak into freshly rebuilt generation'
        );
        assert.strictEqual(graph.currentGeneration.getImpactedScenarios('@regression').length, 1);

        // Previous generation snapshot remains immutable
        assert.strictEqual(genBefore.getAllStepNodes()[0].text, 'alpha is ready');
        assert.strictEqual(genBefore.getImpactedScenarios('@smoke').length, 1);
    });

    test('preserves last known-good generation marked stale on rebuild failure and recovers on next successful rebuild', async () => {
        const discoveryStub = sandbox.stub(featureDiscoveryService, 'getFeatureFiles');
        discoveryStub.onFirstCall().resolves([featureAUri]);

        await graph.initialize();
        const genBefore = graph.currentGeneration;
        const nodeCountBefore = genBefore.getAllNodes().length;
        assert.ok(nodeCountBefore > 0);

        // Force full rebuild to fail during feature discovery
        discoveryStub.onSecondCall().rejects(new Error('Disk discovery timeout'));

        await assert.rejects(
            () => graph.rebuildGraph(),
            /Disk discovery timeout/
        );

        // Exact last known-good generation must remain intact and readable, marked stale
        assert.strictEqual(graph.currentGeneration, genBefore, 'Failed rebuild must preserve exact last valid generation');
        assert.strictEqual(graph.currentGeneration.version, genBefore.version);
        assert.strictEqual(graph.currentGeneration.getAllNodes().length, nodeCountBefore);
        assert.strictEqual(graph.currentGeneration.getAllStepNodes()[0].text, 'alpha is ready');
        assert.strictEqual(graph.isRebuilding, false);
        assert.strictEqual(graph.isStale, true);
        assert.strictEqual(graph.lastRebuildError, 'Disk discovery timeout');
        assert.deepStrictEqual(graph.getRebuildStatus(), {
            isRebuilding: false,
            isStale: true,
            lastError: 'Disk discovery timeout',
            currentVersion: genBefore.version
        });

        // Subsequent healthy rebuild swaps atomically and clears stale state
        discoveryStub.onThirdCall().resolves([featureAUri, featureBUri]);
        await graph.rebuildGraph();

        assert.strictEqual(graph.isStale, false);
        assert.strictEqual(graph.lastRebuildError, undefined);
        assert.strictEqual(graph.currentGeneration.version, genBefore.version + 1);
        assert.strictEqual(graph.currentGeneration.getAllStepNodes().length, 2);
    });

    test('aborts atomic swap and preserves last valid generation when candidate validation fails', async () => {
        sandbox.stub(featureDiscoveryService, 'getFeatureFiles').resolves([featureAUri]);
        await graph.initialize();
        const genBefore = graph.currentGeneration;

        // Verify validateGraphTransaction catches real structural invariant violations
        const validate = (graph as unknown as { validateGraphTransaction: (tx: unknown) => void }).validateGraphTransaction.bind(graph);
        assert.throws(() => {
            validate({
                nodes: new Map([['bad-key', { id: 'other-id', type: 'Feature', uri: 'file:///a.feature', line: 1 }]]),
                uriToNodes: new Map(),
                unresolvedSteps: new Set()
            });
        }, /mismatched or missing id/);

        assert.throws(() => {
            validate({
                nodes: new Map(),
                uriToNodes: new Map([['file:///a.feature', new Set(['missing-node'])]]),
                unresolvedSteps: new Set()
            });
        }, /references missing node/);

        assert.throws(() => {
            validate({
                nodes: new Map([['f1', { id: 'f1', type: 'Feature', uri: 'file:///a.feature', line: 1 }]]),
                uriToNodes: new Map([['file:///a.feature', new Set(['f1'])]]),
                unresolvedSteps: new Set(['f1'])
            });
        }, /non-Step or missing node/);

        assert.throws(() => {
            const defNode: StepDefNode = {
                id: 'def1',
                type: 'StepDefinition',
                uri: 'file:///steps.py',
                line: 1,
                pattern: 'x',
                matcherType: 'parse',
                pythonFile: 'file:///steps.py',
                usages: ['dangling-step']
            };
            validate({
                nodes: new Map([['def1', defNode]]),
                uriToNodes: new Map([['file:///steps.py', new Set(['def1'])]]),
                unresolvedSteps: new Set()
            });
        }, /references missing or non-Step usage/);

        // Simulate validation failure during rebuildGraph
        sandbox.stub(graph as unknown as { validateGraphTransaction: (tx: unknown) => void }, 'validateGraphTransaction')
            .throws(new Error('WorkspaceGraph validation failed: synthetic invariant error'));

        await assert.rejects(() => graph.rebuildGraph(), /synthetic invariant error/);
        assert.strictEqual(graph.currentGeneration, genBefore, 'Validation failure must preserve last valid generation');
        assert.strictEqual(graph.isStale, true);
        assert.strictEqual(graph.lastRebuildError, 'WorkspaceGraph validation failed: synthetic invariant error');
    });

    test('cancelled rebuild aborts cleanly without swapping or marking the last valid generation stale', async () => {
        const discoveryStub = sandbox.stub(featureDiscoveryService, 'getFeatureFiles');
        discoveryStub.onFirstCall().resolves([featureAUri]);
        await graph.initialize();
        const genBefore = graph.currentGeneration;

        const pausedDiscovery = createDeferred<vscode.Uri[]>();
        discoveryStub.onSecondCall().returns(pausedDiscovery.promise);

        const cts = new vscode.CancellationTokenSource();
        const rebuildPromise = graph.rebuildGraph(cts.token);
        await new Promise(resolve => setImmediate(resolve));

        cts.cancel();
        pausedDiscovery.resolve([featureBUri]);
        await rebuildPromise;
        cts.dispose();

        assert.strictEqual(graph.currentGeneration, genBefore);
        assert.strictEqual(graph.isStale, false);
        assert.strictEqual(graph.isRebuilding, false);
    });

    test('newer overlapping rebuild supersedes older rebuild even when the older rebuild settles or fails late', async () => {
        const discoveryStub = sandbox.stub(featureDiscoveryService, 'getFeatureFiles');
        discoveryStub.onFirstCall().resolves([featureAUri]);
        await graph.initialize();
        const genBefore = graph.currentGeneration;

        const slowOlderRebuild = createDeferred<vscode.Uri[]>();
        const fastNewerRebuild = createDeferred<vscode.Uri[]>();
        discoveryStub.onSecondCall().returns(slowOlderRebuild.promise);
        discoveryStub.onThirdCall().returns(fastNewerRebuild.promise);

        const p1 = graph.rebuildGraph();
        await new Promise(resolve => setImmediate(resolve));
        const p2 = graph.rebuildGraph();
        await new Promise(resolve => setImmediate(resolve));

        // Newer rebuild completes first with beta.feature
        fastNewerRebuild.resolve([featureBUri]);
        await p2;

        const genAfterNewer = graph.currentGeneration;
        assert.strictEqual(genAfterNewer.version, genBefore.version + 1);
        assert.strictEqual(genAfterNewer.getAllStepNodes()[0].text, 'beta is ready');
        assert.strictEqual(graph.isStale, false);

        // Older superseded rebuild fails later — must NOT overwrite or mark stale
        slowOlderRebuild.reject(new Error('Obsolete rebuild failure'));
        await p1;

        assert.strictEqual(graph.currentGeneration, genAfterNewer);
        assert.strictEqual(graph.isStale, false);
        assert.strictEqual(graph.lastRebuildError, undefined);
    });

    test('full rebuild atomically clears generation when workspace genuinely becomes empty', async () => {
        const discoveryStub = sandbox.stub(featureDiscoveryService, 'getFeatureFiles');
        discoveryStub.onFirstCall().resolves([featureAUri]);
        await graph.initialize();
        const genBefore = graph.currentGeneration;
        assert.ok(genBefore.nodes.size > 0);

        (symbolCache.getAllStepDefinitions as sinon.SinonStub).resolves([]);
        discoveryStub.onSecondCall().resolves([]);

        await graph.rebuildGraph();
        assert.strictEqual(graph.currentGeneration.version, genBefore.version + 1);
        assert.strictEqual(graph.currentGeneration.nodes.size, 0);
        assert.strictEqual(graph.isStale, false);
    });

    test('EventBus /symbolCache/ready rebuild failure preserves last known-good generation without unhandled rejection', async () => {
        const discoveryStub = sandbox.stub(featureDiscoveryService, 'getFeatureFiles');
        discoveryStub.onFirstCall().resolves([featureAUri]);
        await graph.initialize();
        const genBefore = graph.currentGeneration;

        const failedDiscovery = createDeferred<vscode.Uri[]>();
        discoveryStub.onSecondCall().returns(failedDiscovery.promise);

        eventBus.publish({
            type: 'stepDefinitionsUpdated',
            uri: vscode.Uri.file('/symbolCache/ready')
        });
        await new Promise(resolve => setImmediate(resolve));

        assert.strictEqual(graph.isRebuilding, true);
        assert.strictEqual(graph.currentGeneration, genBefore);

        failedDiscovery.reject(new Error('Transient FS failure'));
        // Deterministically wait for the fire-and-forget EventBus rebuild handler to settle
        for (let tick = 0; tick < 50 && graph.isRebuilding; tick++) {
            await new Promise(resolve => setImmediate(resolve));
        }

        assert.strictEqual(graph.isRebuilding, false);
        assert.strictEqual(graph.currentGeneration, genBefore);
        assert.strictEqual(graph.isStale, true);
        assert.strictEqual(graph.lastRebuildError, 'Transient FS failure');
    });

    test('lazy initialize() preserves incrementally pre-indexed feature nodes and re-links step usages while rebuildGraph() builds fresh', async () => {
        // Simulate incremental indexing before lazy initialize() (e.g. GherkinReferenceProvider)
        await (graph as unknown as { indexPythonFile: (u: vscode.Uri) => Promise<void> }).indexPythonFile(stepsUri);
        await (graph as unknown as { indexFeatureFile: (u: vscode.Uri) => Promise<void> }).indexFeatureFile(featureAUri);
        assert.strictEqual(graph.currentGeneration.getAllStepNodes().length, 1);

        // Workspace feature discovery returns [] (temp dir outside workspace), yet initialize() must keep pre-indexed nodes & usages
        sandbox.stub(featureDiscoveryService, 'getFeatureFiles').resolves([]);
        await graph.initialize();

        assert.strictEqual(graph.currentGeneration.getAllStepNodes().length, 1, 'initialize() must preserve pre-indexed feature steps');
        const alphaDef = graph.currentGeneration.getAllStepDefNodes().find(d => d.pattern === 'alpha is ready');
        assert.ok(alphaDef && alphaDef.usages.length === 1, 'initialize() must preserve/re-link step definition usages');

        // Explicit full rebuildGraph() starts from a clean slate and drops files not returned by discovery
        await graph.rebuildGraph();
        assert.strictEqual(graph.currentGeneration.getAllStepNodes().length, 0, 'rebuildGraph() must replace graph cleanly from fresh discovery');
    });
});
