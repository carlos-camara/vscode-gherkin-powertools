import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { SymbolCache, FeatureCache } from '../../cache';
import { astRepository } from '../../ast';
import { WorkspaceGraph, StepNode, StepDefNode } from '../../graph';
import { WorkspaceEventBus } from '../../eventBus';
import { BehaveFileDiscoveryService } from '../../discovery';
import { FeatureDiscoveryService } from '../../featureDiscovery';
import { EnvironmentIndexService } from '../../environmentIndex';
import { CompletionContextCache } from '../../completion';
import { GherkinTestController, getCanonicalId } from '../../testController';
import { GherkinLinter } from '../../linter';
import { AntiPatternDiagnosticsManager } from '../../antiPatternDiagnostics';
import { FileLifecycleCoordinator } from '../../fileLifecycle';
import { diagnosticRegistry, antiPatternRegistry } from '../../rules';
import { ResourceIdentity } from '../../utils/resourceIdentity';

let controllerCounter = 0;

function createTempDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeContext(): vscode.ExtensionContext {
    return { subscriptions: [] } as unknown as vscode.ExtensionContext;
}

function createStubConfigService(): any {
    return {
        getConfiguration: () => ({
            featureGlobs: ['**/*.feature'],
            behave: {
                stepGlobs: ['**/steps/**/*.py', '**/features/steps/**/*.py'],
                ignoreGlobs: ['**/node_modules/**', '**/.venv/**', '**/venv/**', '**/env/**', '**/.git/**']
            },
            linter: { enabled: true },
            rules: {}
        })
    };
}

function makeFakeFeatureDoc(uri: vscode.Uri, text: string, version: number, isClosed = false): vscode.TextDocument {
    const lines = text.split(/\r?\n/);
    return {
        uri,
        fileName: uri.fsPath,
        languageId: 'feature',
        version,
        isClosed,
        isDirty: false,
        isUntitled: false,
        lineCount: lines.length,
        getText: () => text,
        lineAt: (line: number) => ({
            text: lines[line] ?? '',
            lineNumber: line,
            range: new vscode.Range(line, 0, line, (lines[line] ?? '').length),
            rangeIncludingLineBreak: new vscode.Range(line, 0, line, (lines[line] ?? '').length),
            firstNonWhitespaceCharacterIndex: (lines[line] ?? '').search(/\S|$/),
            isEmptyOrWhitespace: (lines[line] ?? '').trim().length === 0
        })
    } as unknown as vscode.TextDocument;
}

async function waitUntil(
    predicate: () => boolean | Promise<boolean>,
    timeoutMs = 3000,
    intervalMs = 15
): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await predicate()) {
            return true;
        }
        await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
    return Boolean(await predicate());
}

interface TestHarness {
    eventBus: WorkspaceEventBus;
    discoveryService: BehaveFileDiscoveryService;
    featureDiscoveryService: FeatureDiscoveryService;
    symbolCache: SymbolCache;
    featureCache: FeatureCache;
    workspaceGraph: WorkspaceGraph;
    environmentIndex: EnvironmentIndexService;
    completionContextCache: CompletionContextCache;
    testController: GherkinTestController;
    linter: GherkinLinter;
    antiPatternDiagnostics: AntiPatternDiagnosticsManager;
    coordinator: FileLifecycleCoordinator;
    context: vscode.ExtensionContext;
    dispose: () => void;
}

function createHarness(): TestHarness {
    const context = createFakeContext();
    const configService = createStubConfigService();
    const eventBus = new WorkspaceEventBus();

    const discoveryService = new BehaveFileDiscoveryService();
    discoveryService.configService = configService;
    discoveryService.eventBus = eventBus;

    const featureDiscoveryService = new FeatureDiscoveryService();
    featureDiscoveryService.configService = configService;
    featureDiscoveryService.eventBus = eventBus;

    const symbolCache = new SymbolCache();
    symbolCache.setEventBus(eventBus);
    symbolCache.state = 'ready';
    (symbolCache as any).initPromise = Promise.resolve();

    const featureCache = new FeatureCache();
    featureCache.setEventBus(eventBus);
    featureCache.state = 'ready';
    (featureCache as any).initPromise = Promise.resolve();

    const workspaceGraph = new WorkspaceGraph(symbolCache);
    workspaceGraph.setEventBus(eventBus);

    const environmentIndex = new EnvironmentIndexService();
    environmentIndex.setEventBus(eventBus);
    (environmentIndex as any).initialized = true;

    const completionContextCache = new CompletionContextCache();

    const testController = new GherkinTestController(
        context,
        configService,
        `gherkin-lifecycle-test-${Date.now()}-${++controllerCounter}`
    );
    testController.setEventBus(eventBus);

    const linter = new GherkinLinter(symbolCache, configService);
    linter.setWorkspaceGraph(workspaceGraph);
    linter.setEventBus(eventBus);

    const antiPatternDiagnostics = new AntiPatternDiagnosticsManager(
        workspaceGraph,
        symbolCache,
        eventBus,
        configService
    );

    const coordinator = new FileLifecycleCoordinator({
        discoveryService,
        featureDiscoveryService,
        symbolCache,
        featureCache,
        workspaceGraph,
        environmentIndex,
        astRepository,
        completionContextCache,
        testController,
        linter,
        antiPatternDiagnostics,
        eventBus
    });

    const dispose = () => {
        coordinator.dispose();
        antiPatternDiagnostics.dispose();
        linter.dispose();
        testController.dispose();
        completionContextCache.dispose();
        environmentIndex.dispose();
        workspaceGraph.dispose();
        featureCache.dispose();
        symbolCache.dispose();
        featureDiscoveryService.dispose();
        discoveryService.dispose();
        eventBus.dispose();
        for (const sub of context.subscriptions) {
            sub?.dispose();
        }
    };

    return {
        eventBus,
        discoveryService,
        featureDiscoveryService,
        symbolCache,
        featureCache,
        workspaceGraph,
        environmentIndex,
        completionContextCache,
        testController,
        linter,
        antiPatternDiagnostics,
        coordinator,
        context,
        dispose
    };
}

function getControllerItems(testController: GherkinTestController, roots?: readonly vscode.Uri[]): vscode.TestItem[] {
    const items: vscode.TestItem[] = [];
    ((testController as any).controller as vscode.TestController).items.forEach(item => {
        if (!roots || roots.some(r => item.uri && ResourceIdentity.isUriUnderRoot(item.uri, r))) {
            items.push(item);
        }
    });
    return items;
}

function getGraphNodesUnderRoot(graph: WorkspaceGraph, rootUri: vscode.Uri): string[] {
    const matched: string[] = [];
    for (const uriStr of graph.currentGeneration.uriToNodes.keys()) {
        if (ResourceIdentity.isUriUnderRoot(uriStr, rootUri)) {
            matched.push(uriStr);
        }
    }
    return matched;
}

suite('COR-006: File Creation, Deletion & Rename Lifecycle Hardening Test Suite', function () {
    this.timeout(15_000);

    let rootA: string;
    let rootB: string;

    setup(() => {
        rootA = createTempDir('gherkin-lifecycle-rootA-');
        rootB = createTempDir('gherkin-lifecycle-rootB-');
        astRepository.clear();
    });

    teardown(() => {
        astRepository.clear();
        fs.rmSync(rootA, { recursive: true, force: true });
        fs.rmSync(rootB, { recursive: true, force: true });
    });

    test('Normal success case: creating feature, step, and environment files populates caches, graph, and parsed TestItems', async () => {
        const harness = createHarness();
        try {
            const featuresDir = path.join(rootA, 'features');
            const stepsDir = path.join(featuresDir, 'steps');
            fs.mkdirSync(stepsDir, { recursive: true });

            const featurePath = path.join(featuresDir, 'checkout.feature');
            const stepsPath = path.join(stepsDir, 'checkout_steps.py');
            const envPath = path.join(featuresDir, 'environment.py');

            fs.writeFileSync(
                stepsPath,
                '@given("the cart has {count:d} items")\ndef step_cart(context, count):\n    pass\n',
                'utf8'
            );
            fs.writeFileSync(
                featurePath,
                [
                    '@checkout',
                    'Feature: Checkout',
                    '  Scenario Outline: Cart sizes',
                    '    Given the cart has <count> items',
                    '    Examples:',
                    '      | count |',
                    '      | 1     |',
                    '      | 3     |'
                ].join('\n'),
                'utf8'
            );
            fs.writeFileSync(
                envPath,
                'def before_tag(context, tag):\n    if tag == "checkout":\n        pass\n',
                'utf8'
            );

            const featureUri = vscode.Uri.file(featurePath);
            const stepsUri = vscode.Uri.file(stepsPath);
            const envUri = vscode.Uri.file(envPath);

            await harness.coordinator.handleFilesCreated([stepsUri, featureUri, envUri]);

            // SymbolCache & FeatureCache & EnvironmentIndex populated
            const defs = await harness.symbolCache.getStepDefinitions('the cart has 1 items', 'given');
            assert.strictEqual(defs.length, 1);
            assert.strictEqual(await harness.featureCache.getTagBlastRadius('@checkout'), 2);
            assert.strictEqual((await harness.environmentIndex.getSymbolsForTag('checkout')).length, 1);

            // WorkspaceGraph resolved cleanly
            const stepNodes = Array.from(harness.workspaceGraph.currentGeneration.nodes.values())
                .filter((n): n is StepNode => n.type === 'Step');
            assert.strictEqual(stepNodes.length, 1);
            assert.strictEqual(stepNodes[0].resolutionStatus, 'resolved');

            // Native TestController immediately parsed the created feature (not an empty stub)
            const fileItem = ((harness.testController as any).controller as vscode.TestController)
                .items.get(getCanonicalId(featureUri));
            assert.ok(fileItem, 'Created feature file must register a TestItem');
            assert.strictEqual(fileItem!.children.size, 1, 'Feature TestItem must be parsed immediately on create');
            const counts = harness.testController.getInternalResourceCounts();
            assert.strictEqual(counts.exampleMetaById, 2, 'Both Examples rows must have example metadata');
        } finally {
            harness.dispose();
        }
    });

    test('Rename across roots: moving files and directories across roots updates identities atomically with zero ghosts', async () => {
        const harness = createHarness();
        try {
            const origFeaturesDir = path.join(rootA, 'features');
            const origStepsDir = path.join(origFeaturesDir, 'steps');
            fs.mkdirSync(origStepsDir, { recursive: true });

            const oldFeaturePath = path.join(origFeaturesDir, 'orders.feature');
            const oldStepsPath = path.join(origStepsDir, 'orders_steps.py');
            const oldEnvPath = path.join(origFeaturesDir, 'environment.py');

            const featureText = [
                '@orders',
                'Feature: Orders',
                '  Scenario: Place order',
                '    Given an order is submitted'
            ].join('\n');
            fs.writeFileSync(oldFeaturePath, featureText, 'utf8');
            fs.writeFileSync(
                oldStepsPath,
                '@given("an order is submitted")\ndef step_order(context):\n    pass\n',
                'utf8'
            );
            fs.writeFileSync(
                oldEnvPath,
                'def before_tag(context, tag):\n    if tag == "orders":\n        pass\n',
                'utf8'
            );

            const oldFeatureUri = vscode.Uri.file(oldFeaturePath);
            const oldStepsUri = vscode.Uri.file(oldStepsPath);
            const oldEnvUri = vscode.Uri.file(oldEnvPath);

            await harness.coordinator.handleFilesCreated([oldStepsUri, oldFeatureUri, oldEnvUri]);

            // Seed diagnostics on the old feature URI to verify atomic stale diagnostic clearing
            const fakeDoc = makeFakeFeatureDoc(oldFeatureUri, featureText, 1);
            await harness.linter.lint(fakeDoc);
            diagnosticRegistry.set(oldFeatureUri.toString(), [
                new vscode.Diagnostic(new vscode.Range(0, 0, 0, 5), 'stale', vscode.DiagnosticSeverity.Warning) as any
            ]);
            antiPatternRegistry.set(oldFeatureUri.toString(), [
                new vscode.Diagnostic(new vscode.Range(0, 0, 0, 5), 'stale-ap', vscode.DiagnosticSeverity.Warning) as any
            ]);

            // Move the entire `features` directory from rootA into rootB
            const movedFeaturesDir = path.join(rootB, 'features');
            fs.renameSync(origFeaturesDir, movedFeaturesDir);

            const newFeatureUri = vscode.Uri.file(path.join(movedFeaturesDir, 'orders.feature'));
            const newStepsUri = vscode.Uri.file(path.join(movedFeaturesDir, 'steps', 'orders_steps.py'));

            // Queue stale watcher events on old URIs right before rename to ensure they get canceled
            harness.discoveryService.queueEvent(oldStepsUri, 'change', 40);
            harness.featureDiscoveryService.queueEvent(oldFeatureUri, 'change', 40);

            await harness.coordinator.handleFilesRenamed([
                { oldUri: vscode.Uri.file(origFeaturesDir), newUri: vscode.Uri.file(movedFeaturesDir) }
            ]);

            // Wait beyond old watcher debounce to prove no stale watcher resurrected rootA
            await new Promise(resolve => setTimeout(resolve, 100));

            // 1. Zero ghosts under rootA across all indexes & diagnostics
            assert.strictEqual(
                getGraphNodesUnderRoot(harness.workspaceGraph, vscode.Uri.file(rootA)).length,
                0,
                'No WorkspaceGraph nodes may remain under old rootA'
            );
            const allDefs = await harness.symbolCache.getAllStepDefinitions();
            assert.strictEqual(allDefs.length, 1, 'Exactly one canonical step definition must exist (no duplicate)');
            assert.ok(
                ResourceIdentity.areEqual(allDefs[0].uri, newStepsUri),
                'Step definition URI must point to moved rootB file'
            );
            assert.strictEqual(await harness.featureCache.getTagBlastRadius('@orders'), 1);
            assert.strictEqual(harness.featureCache.getFileState(oldFeatureUri), undefined);
            assert.ok(harness.featureCache.getFileState(newFeatureUri));

            // EnvironmentIndex updated to rootB with zero rootA ghosts
            const envSymbols = await harness.environmentIndex.getSymbolsForTag('orders');
            assert.strictEqual(envSymbols.length, 1);
            assert.ok(ResourceIdentity.isUriUnderRoot(envSymbols[0].uri, vscode.Uri.file(rootB)));

            // WorkspaceGraph resolved step points strictly to rootB definition (never ambiguous/undefined)
            const stepNodes = Array.from(harness.workspaceGraph.currentGeneration.nodes.values())
                .filter((n): n is StepNode => n.type === 'Step');
            const defNodes = Array.from(harness.workspaceGraph.currentGeneration.nodes.values())
                .filter((n): n is StepDefNode => n.type === 'StepDefinition');
            assert.strictEqual(stepNodes.length, 1);
            assert.strictEqual(defNodes.length, 1);
            assert.strictEqual(stepNodes[0].resolutionStatus, 'resolved');
            assert.strictEqual(stepNodes[0].definitionId, defNodes[0].id);
            assert.ok(ResourceIdentity.areEqual(defNodes[0].uri, newStepsUri));

            // TestController has TestItem ONLY for rootB (old rootA removed)
            const testRoots = [vscode.Uri.file(rootA), vscode.Uri.file(rootB)];
            const items = getControllerItems(harness.testController, testRoots);
            assert.strictEqual(items.length, 1);
            assert.strictEqual(items[0].id, getCanonicalId(newFeatureUri));
            assert.strictEqual(items[0].children.size, 1);

            // Stale diagnostics cleared for old URI
            assert.strictEqual(diagnosticRegistry.has(oldFeatureUri.toString()), false);
            assert.strictEqual(antiPatternRegistry.has(oldFeatureUri.toString()), false);

            // 2. Renaming the moved feature to an excluded/non-feature name removes it completely
            const backupPath = path.join(movedFeaturesDir, 'orders.feature.bak');
            fs.renameSync(newFeatureUri.fsPath, backupPath);
            await harness.coordinator.handleFilesRenamed([
                { oldUri: newFeatureUri, newUri: vscode.Uri.file(backupPath) }
            ]);
            assert.strictEqual(getControllerItems(harness.testController, testRoots).length, 0);
            assert.strictEqual(await harness.featureCache.getTagBlastRadius('@orders'), 0);
            assert.strictEqual(
                Array.from(harness.workspaceGraph.currentGeneration.nodes.values()).filter(n => n.type === 'Scenario').length,
                0,
                'No ghost scenarios may remain after renaming .feature to .feature.bak'
            );
        } finally {
            harness.dispose();
        }
    });

    test('Delete/recreate: full delete clears all state and recreate restores exact index without dropped watcher deletes', async () => {
        const harness = createHarness();
        try {
            const featuresDir = path.join(rootA, 'features');
            const stepsDir = path.join(featuresDir, 'steps');
            fs.mkdirSync(stepsDir, { recursive: true });

            const featurePath = path.join(featuresDir, 'session.feature');
            const stepsPath = path.join(stepsDir, 'session_steps.py');

            fs.writeFileSync(
                stepsPath,
                '@given("session v1")\ndef step_v1(context):\n    pass\n',
                'utf8'
            );
            fs.writeFileSync(
                featurePath,
                '@v1\nFeature: Session V1\n  Scenario: First\n    Given session v1\n',
                'utf8'
            );

            const featureUri = vscode.Uri.file(featurePath);
            const stepsUri = vscode.Uri.file(stepsPath);

            const testRoots = [vscode.Uri.file(rootA), vscode.Uri.file(rootB)];
            await harness.coordinator.handleFilesCreated([stepsUri, featureUri]);
            assert.strictEqual((await harness.symbolCache.getStepDefinitions('session v1', 'given')).length, 1);
            assert.strictEqual(getControllerItems(harness.testController, testRoots).length, 1);

            // Delete both files via handleFilesDeleted
            fs.unlinkSync(featurePath);
            fs.unlinkSync(stepsPath);
            await harness.coordinator.handleFilesDeleted([featureUri, stepsUri]);

            assert.strictEqual((await harness.symbolCache.getStepDefinitions('session v1', 'given')).length, 0);
            assert.strictEqual(await harness.featureCache.getTagBlastRadius('@v1'), 0);
            assert.strictEqual(harness.workspaceGraph.currentGeneration.nodes.size, 0);
            assert.strictEqual(getControllerItems(harness.testController, testRoots).length, 0);

            // Recreate with v2 content at the exact same URIs
            fs.writeFileSync(
                stepsPath,
                '@given("session v2")\ndef step_v2(context):\n    pass\n',
                'utf8'
            );
            fs.writeFileSync(
                featurePath,
                '@v2\nFeature: Session V2\n  Scenario: Second\n    Given session v2\n',
                'utf8'
            );
            await harness.coordinator.handleFilesCreated([stepsUri, featureUri]);

            assert.strictEqual((await harness.symbolCache.getStepDefinitions('session v1', 'given')).length, 0);
            assert.strictEqual((await harness.symbolCache.getStepDefinitions('session v2', 'given')).length, 1);
            assert.strictEqual(await harness.featureCache.getTagBlastRadius('@v1'), 0);
            assert.strictEqual(await harness.featureCache.getTagBlastRadius('@v2'), 1);
            assert.strictEqual(getControllerItems(harness.testController, testRoots).length, 1);

            // Verify BehaveFileDiscoveryService create+delete burst on an existing indexed file emits stepFileDeleted when missing on disk
            fs.unlinkSync(stepsPath);
            const emitted: string[] = [];
            const sub = harness.eventBus.onEvent(e => emitted.push(e.type));
            try {
                harness.discoveryService.queueEvent(stepsUri, 'create', 20);
                harness.discoveryService.queueEvent(stepsUri, 'delete', 20);
                const gotDelete = await waitUntil(() => emitted.includes('stepFileDeleted'), 1500);
                assert.strictEqual(gotDelete, true, 'create+delete burst when file is absent on disk must emit stepFileDeleted');
            } finally {
                sub.dispose();
            }
        } finally {
            harness.dispose();
        }
    });

    test('Burst changes & TestController timer/generation race: rapid create/rename/delete never resurrects ghost TestItems', async () => {
        const harness = createHarness();
        try {
            const featuresDir = path.join(rootA, 'features');
            fs.mkdirSync(featuresDir, { recursive: true });

            const f1 = path.join(featuresDir, 'burst1.feature');
            const f2 = path.join(featuresDir, 'burst2.feature');
            const f3 = path.join(featuresDir, 'burst3.feature');

            const text1 = '@burst1\nFeature: Burst 1\n  Scenario: S1\n    Given step one\n';
            const text3 = '@burst3\nFeature: Burst 3\n  Scenario: S3\n    Given step three\n';
            fs.writeFileSync(f1, text1, 'utf8');

            const uri1 = vscode.Uri.file(f1);
            const uri2 = vscode.Uri.file(f2);
            const uri3 = vscode.Uri.file(f3);

            // Arm a debounced textDocumentChanged timer on uri1 inside TestController right before deletion
            const fakeDoc1 = makeFakeFeatureDoc(uri1, text1, 1);
            harness.eventBus.publish({
                type: 'textDocumentChanged',
                event: { document: fakeDoc1, contentChanges: [], reason: undefined } as unknown as vscode.TextDocumentChangeEvent
            });
            assert.strictEqual(harness.testController.getInternalResourceCounts().debounceTimers, 1);

            // Execute rapid serialized burst: create f1 -> rename f1->f2 -> delete f2 -> create f3
            const pCreate1 = harness.coordinator.handleFilesCreated([uri1]);
            fs.renameSync(f1, f2);
            const pRename = harness.coordinator.handleFilesRenamed([{ oldUri: uri1, newUri: uri2 }]);
            fs.unlinkSync(f2);
            const pDelete = harness.coordinator.handleFilesDeleted([uri2]);
            fs.writeFileSync(f3, text3, 'utf8');
            const pCreate3 = harness.coordinator.handleFilesCreated([uri3]);

            await Promise.all([pCreate1, pRename, pDelete, pCreate3]);
            await harness.coordinator.waitForIdle();

            // Wait longer than TestController's 400ms edit debounce timer to prove uri1 is never resurrected
            await new Promise(resolve => setTimeout(resolve, 460));

            const testRoots = [vscode.Uri.file(rootA), vscode.Uri.file(rootB)];
            const items = getControllerItems(harness.testController, testRoots);
            assert.strictEqual(items.length, 1, 'Only final surviving burst3.feature TestItem may remain');
            assert.strictEqual(items[0].id, getCanonicalId(uri3));
            assert.strictEqual(harness.testController.getInternalResourceCounts().debounceTimers, 0);

            assert.strictEqual(await harness.featureCache.getTagBlastRadius('@burst1'), 0);
            assert.strictEqual(await harness.featureCache.getTagBlastRadius('@burst3'), 1);

            const scenarioNodes = Array.from(harness.workspaceGraph.currentGeneration.nodes.values())
                .filter(n => n.type === 'Scenario');
            assert.strictEqual(scenarioNodes.length, 1);
            assert.ok(ResourceIdentity.areEqual(scenarioNodes[0].uri, uri3));
        } finally {
            harness.dispose();
        }
    });

    test('Workspace folder removal purges removed root across graph, caches, and TestController without affecting sibling root', async () => {
        const harness = createHarness();
        try {
            const dirA = path.join(rootA, 'features', 'steps');
            const dirB = path.join(rootB, 'features', 'steps');
            fs.mkdirSync(dirA, { recursive: true });
            fs.mkdirSync(dirB, { recursive: true });

            const featA = vscode.Uri.file(path.join(rootA, 'features', 'a.feature'));
            const stepA = vscode.Uri.file(path.join(dirA, 'a_steps.py'));
            const featB = vscode.Uri.file(path.join(rootB, 'features', 'b.feature'));
            const stepB = vscode.Uri.file(path.join(dirB, 'b_steps.py'));

            fs.writeFileSync(stepA.fsPath, '@given("alpha step")\ndef step_a(context):\n    pass\n', 'utf8');
            fs.writeFileSync(featA.fsPath, '@rootA\nFeature: A\n  Scenario: SA\n    Given alpha step\n', 'utf8');
            fs.writeFileSync(stepB.fsPath, '@given("beta step")\ndef step_b(context):\n    pass\n', 'utf8');
            fs.writeFileSync(featB.fsPath, '@rootB\nFeature: B\n  Scenario: SB\n    Given beta step\n', 'utf8');

            const testRoots = [vscode.Uri.file(rootA), vscode.Uri.file(rootB)];
            await harness.coordinator.handleFilesCreated([stepA, featA, stepB, featB]);
            assert.strictEqual(getControllerItems(harness.testController, testRoots).length, 2);

            await harness.coordinator.handleWorkspaceFoldersRemoved([vscode.Uri.file(rootA)]);

            // rootA completely purged everywhere
            assert.strictEqual(getGraphNodesUnderRoot(harness.workspaceGraph, vscode.Uri.file(rootA)).length, 0);
            assert.strictEqual((await harness.symbolCache.getStepDefinitions('alpha step', 'given')).length, 0);
            assert.strictEqual(await harness.featureCache.getTagBlastRadius('@rootA'), 0);

            // rootB remains intact
            assert.ok(getGraphNodesUnderRoot(harness.workspaceGraph, vscode.Uri.file(rootB)).length > 0);
            assert.strictEqual((await harness.symbolCache.getStepDefinitions('beta step', 'given')).length, 1);
            assert.strictEqual(await harness.featureCache.getTagBlastRadius('@rootB'), 1);
            const remainingItems = getControllerItems(harness.testController, testRoots);
            assert.strictEqual(remainingItems.length, 1);
            assert.strictEqual(remainingItems[0].id, getCanonicalId(featB));
        } finally {
            harness.dispose();
        }
    });

    test('Failure paths: missing destination mid-rename and ENOENT reads leave clean consistent state with no ghosts', async () => {
        const harness = createHarness();
        try {
            const featuresDir = path.join(rootA, 'features');
            const stepsDir = path.join(featuresDir, 'steps');
            fs.mkdirSync(stepsDir, { recursive: true });

            const featurePath = path.join(featuresDir, 'ephemeral.feature');
            const stepsPath = path.join(stepsDir, 'ephemeral_steps.py');
            fs.writeFileSync(stepsPath, '@given("ephemeral step")\ndef step_eph(context):\n    pass\n', 'utf8');
            fs.writeFileSync(featurePath, '@ephemeral\nFeature: Ephemeral\n  Scenario: E\n    Given ephemeral step\n', 'utf8');

            const featureUri = vscode.Uri.file(featurePath);
            const stepsUri = vscode.Uri.file(stepsPath);
            await harness.coordinator.handleFilesCreated([stepsUri, featureUri]);

            // 1. Rename where destination does NOT exist on disk (e.g. deleted mid-burst)
            fs.unlinkSync(stepsPath);
            const missingStepsDest = vscode.Uri.file(path.join(rootB, 'features', 'steps', 'vanished_steps.py'));
            await harness.coordinator.handleFilesRenamed([{ oldUri: stepsUri, newUri: missingStepsDest }]);

            assert.strictEqual((await harness.symbolCache.getStepDefinitions('ephemeral step', 'given')).length, 0);
            const stepNodesAfterMissing = Array.from(harness.workspaceGraph.currentGeneration.nodes.values())
                .filter((n): n is StepNode => n.type === 'Step');
            assert.strictEqual(stepNodesAfterMissing.length, 1);
            assert.strictEqual(
                stepNodesAfterMissing[0].resolutionStatus,
                'undefined',
                'Dependent feature step must transition cleanly to undefined when renamed step destination vanishes'
            );

            // 2. TestController encountering ENOENT purges the missing TestItem cleanly,
            // and FeatureCache marks transient read errors stale while explicit delete clears tags
            fs.unlinkSync(featurePath);
            await harness.featureCache.indexFileImmediately(featureUri);
            assert.strictEqual(
                harness.featureCache.getFileState(featureUri)?.status,
                'stale',
                'FeatureCache marks unreadable files stale until explicit deletion'
            );
            await harness.coordinator.handleFilesDeleted([featureUri]);
            assert.strictEqual(
                await harness.featureCache.getTagBlastRadius('@ephemeral'),
                0,
                'Explicit delete removes ghost tag counts completely'
            );

            // Recreate stale TestItem pointing at a missing file and confirm indexFeatureFile purges it on ENOENT
            await harness.testController.indexFeatureFile(featureUri);
            assert.strictEqual(
                ((harness.testController as any).controller as vscode.TestController)
                    .items.get(getCanonicalId(featureUri)),
                undefined,
                'TestController ENOENT must remove the missing feature TestItem cleanly'
            );
        } finally {
            harness.dispose();
        }
    });
});
