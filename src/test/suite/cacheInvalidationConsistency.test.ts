import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { SymbolCache, FeatureCache } from '../../cache';
import { astRepository } from '../../ast';
import { EnvironmentIndexService } from '../../environmentIndex';
import { PytestBddDiscoveryService } from '../../frameworks/pytestBddDiscovery';
import { PytestBddEditorIntelligenceService } from '../../frameworks/pytestBddEditorService';
import { ResourceIdentity } from '../../utils/resourceIdentity';
import { clearCaseSensitivityCache, probeFilesystemCaseSensitivity } from '../../utils/uriCanonicalizer';
import { FeatureDiscoveryService } from '../../featureDiscovery';
import { BehaveFileDiscoveryService } from '../../discovery';
import { GherkinLinter } from '../../linter';
import { AntiPatternDiagnosticsManager } from '../../antiPatternDiagnostics';
import { WorkspaceEventBus } from '../../eventBus';
import { WorkspaceGraph } from '../../graph';
import { discoveryService } from '../../discovery';
import { featureDiscoveryService } from '../../featureDiscovery';

function createStubConfigService(): any {
    return {
        getConfiguration: () => ({
            linter: { enabled: true },
            rules: {}
        })
    };
}

function createTempWorkspaceDir(prefix: string): string {
    return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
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

class InMemoryDiagnosticCollection implements vscode.DiagnosticCollection {
    name = 'test-in-memory';
    entries = new Map<string, vscode.Diagnostic[]>();
    set(uri: vscode.Uri, diagnostics: readonly vscode.Diagnostic[] | undefined): void;
    set(entries: readonly [vscode.Uri, readonly vscode.Diagnostic[] | undefined][]): void;
    set(uriOrEntries: any, diagnostics?: readonly vscode.Diagnostic[] | undefined): void {
        if (uriOrEntries instanceof vscode.Uri) {
            if (diagnostics) {
                this.entries.set(uriOrEntries.toString(), [...diagnostics]);
            } else {
                this.entries.delete(uriOrEntries.toString());
            }
        }
    }
    delete(uri: vscode.Uri): void {
        this.entries.delete(uri.toString());
    }
    clear(): void {
        this.entries.clear();
    }
    *[Symbol.iterator](): Iterator<[vscode.Uri, readonly vscode.Diagnostic[]]> {
        for (const [k, v] of this.entries.entries()) {
            yield [vscode.Uri.parse(k), v];
        }
    }
    forEach(cb: (uri: vscode.Uri, diagnostics: readonly vscode.Diagnostic[], collection: vscode.DiagnosticCollection) => any): void {
        for (const [k, v] of this.entries.entries()) {
            cb(vscode.Uri.parse(k), v, this);
        }
    }
    get(uri: vscode.Uri): readonly vscode.Diagnostic[] | undefined {
        return this.entries.get(uri.toString());
    }
    has(uri: vscode.Uri): boolean {
        return this.entries.has(uri.toString());
    }
    dispose(): void {
        this.entries.clear();
    }
}

suite('Cache Invalidation & Index Consistency Test Suite', function () {
    this.timeout(10_000);

    let tmpDir: string;

    setup(() => {
        tmpDir = createTempWorkspaceDir('gherkin-cache-consistency-');
        astRepository.clear();
    });

    teardown(() => {
        astRepository.clear();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('Normal success case: caches index latest workspace files and AST repository reflects disk content changes', async () => {
        const stepsPath = path.join(tmpDir, 'steps_login.py');
        const featurePath = path.join(tmpDir, 'login.feature');
        fs.writeFileSync(
            stepsPath,
            '@given("the user is logged in")\ndef step_login(context):\n    pass\n',
            'utf8'
        );
        fs.writeFileSync(
            featurePath,
            '@smoke\nFeature: Login\n  Scenario: Basic\n    Given the user is logged in\n',
            'utf8'
        );

        const stepsUri = vscode.Uri.file(stepsPath);
        const featureUri = vscode.Uri.file(featurePath);

        const symCache = new SymbolCache();
        const featCache = new FeatureCache();
        symCache.state = 'ready';
        (symCache as any).initPromise = Promise.resolve();
        featCache.state = 'ready';
        (featCache as any).initPromise = Promise.resolve();

        try {
            const genBefore = symCache.getGeneration();
            await symCache.updateFile(stepsUri);
            await featCache.updateFile(featureUri);

            assert.ok(symCache.getGeneration() > genBefore, 'SymbolCache generation must advance on update');
            const defs = await symCache.getStepDefinitions('the user is logged in', 'given');
            assert.strictEqual(defs.length, 1);
            assert.strictEqual(await featCache.getTagBlastRadius('@smoke'), 1);

            // AST repository with version=0 (disk reads) must re-parse when content changes
            const ast1 = await astRepository.getAST({
                uri: featureUri,
                version: 0,
                getText: () => 'Feature: Version One\n  Scenario: A\n    Given x\n'
            });
            const ast2 = await astRepository.getAST({
                uri: featureUri,
                version: 0,
                getText: () => 'Feature: Version Two\n  Scenario: B\n    Given y\n'
            });
            assert.strictEqual(ast1.document?.feature?.name, 'Version One');
            assert.strictEqual(ast2.document?.feature?.name, 'Version Two');
        } finally {
            symCache.dispose();
            featCache.dispose();
        }
    });

    test('Rapid edits: stale async generations are rejected across SymbolCache, FeatureCache, and EnvironmentIndexService', async () => {
        const stepsPath = path.join(tmpDir, 'steps_rapid.py');
        const featurePath = path.join(tmpDir, 'rapid.feature');
        const envPath = path.join(tmpDir, 'environment.py');

        fs.writeFileSync(stepsPath, '@given("final step v3")\ndef step_v3(context):\n    pass\n', 'utf8');
        fs.writeFileSync(featurePath, '@final_tag\nFeature: Final\n  Scenario: S\n    Given final step v3\n', 'utf8');
        fs.writeFileSync(envPath, 'def before_tag(context, tag):\n    if tag == "old_hook":\n        pass\n', 'utf8');

        const stepsUri = vscode.Uri.file(stepsPath);
        const featureUri = vscode.Uri.file(featurePath);
        const envUri = vscode.Uri.file(envPath);

        const symCache = new SymbolCache();
        const featCache = new FeatureCache();
        const envIndex = new EnvironmentIndexService();
        symCache.state = 'ready';
        (symCache as any).initPromise = Promise.resolve();
        featCache.state = 'ready';
        (featCache as any).initPromise = Promise.resolve();
        (envIndex as any).initialized = true;

        try {
            // 1. Trigger a stale SymbolCache processFile directly with an older generation while a newer update wins
            await symCache.updateFile(stepsUri);
            const latestGen = symCache.getFileGeneration(stepsUri);
            assert.ok(latestGen >= 1);

            // Simulate a slow stale write with an outdated file generation (latestGen - 1)
            fs.writeFileSync(stepsPath, '@given("stale step v1")\ndef step_v1(context):\n    pass\n', 'utf8');
            await (symCache as any).processFile(stepsUri, (symCache as any).getCanonicalUri(stepsUri), latestGen - 1, (symCache as any).clearGeneration);

            // Final cache must STILL contain v3 (stale v1 write rejected!)
            const v3Matches = await symCache.getStepDefinitions('final step v3', 'given');
            const v1Matches = await symCache.getStepDefinitions('stale step v1', 'given');
            assert.strictEqual(v3Matches.length, 1, 'Latest generation step definition must remain intact');
            assert.strictEqual(v1Matches.length, 0, 'Stale generation write must be rejected');

            // 2. Rapid debounced FeatureCache edits coalesce and converge cleanly to the final file content
            fs.writeFileSync(featurePath, '@tag_v1\nFeature: Rapid\n  Scenario: S\n    Given a\n', 'utf8');
            const p1 = featCache.updateFile(featureUri);
            fs.writeFileSync(featurePath, '@tag_v2\nFeature: Rapid\n  Scenario: S\n    Given a\n', 'utf8');
            const p2 = featCache.updateFile(featureUri);
            fs.writeFileSync(featurePath, '@tag_v3\nFeature: Rapid\n  Scenario: S\n    Given a\n', 'utf8');
            const p3 = featCache.updateFile(featureUri);
            await Promise.all([p1, p2, p3]);

            assert.strictEqual(await featCache.getTagBlastRadius('@tag_v1'), 0);
            assert.strictEqual(await featCache.getTagBlastRadius('@tag_v2'), 0);
            assert.strictEqual(await featCache.getTagBlastRadius('@tag_v3'), 1);

            // 3. EnvironmentIndexService rejects a slow readFile superseded by a newer in-memory updateFromText
            const slowReadPromise = envIndex.updateFile(envUri);
            envIndex.updateFromText(envUri, 'def before_tag(context, tag):\n    if tag == "fresh_hook":\n        pass\n');
            await slowReadPromise;

            const freshMatches = await envIndex.getSymbolsForTag('fresh_hook');
            const staleMatches = await envIndex.getSymbolsForTag('old_hook');
            assert.strictEqual(freshMatches.length, 1, 'Newer updateFromText must win over slower disk read');
            assert.strictEqual(staleMatches.length, 0, 'Stale disk read must not overwrite newer environment symbols');
        } finally {
            symCache.dispose();
            featCache.dispose();
            envIndex.dispose();
        }
    });

    test('Delete/recreate: discovery coalesces without out-of-order delete and caches never resurrect or corrupt recreated files', async () => {
        const featurePath = path.join(tmpDir, 'recreate.feature');
        const stepsPath = path.join(tmpDir, 'steps_recreate.py');
        fs.writeFileSync(featurePath, '@recreated\nFeature: Recreated\n  Scenario: S\n    Given recreated step\n', 'utf8');
        fs.writeFileSync(stepsPath, '@given("recreated step")\ndef step_rec(context):\n    pass\n', 'utf8');

        const featureUri = vscode.Uri.file(featurePath);
        const stepsUri = vscode.Uri.file(stepsPath);

        const bus = new WorkspaceEventBus();
        const emitted: string[] = [];
        const sub = bus.onEvent(e => emitted.push(`${e.type}:${(e as any).uri?.fsPath ?? ''}`));

        const featDisc = new FeatureDiscoveryService();
        const stepDisc = new BehaveFileDiscoveryService();
        featDisc.eventBus = bus;
        stepDisc.eventBus = bus;

        const symCache = new SymbolCache();
        const featCache = new FeatureCache();
        symCache.setEventBus(bus);
        featCache.setEventBus(bus);
        symCache.state = 'ready';
        (symCache as any).initPromise = Promise.resolve();
        featCache.state = 'ready';
        (featCache as any).initPromise = Promise.resolve();

        try {
            // Simulate rapid delete + create (atomic save / delete-recreate) while file exists on disk
            featDisc.queueEvent(featureUri, 'delete', 20);
            featDisc.queueEvent(featureUri, 'create', 20);
            stepDisc.queueEvent(stepsUri, 'delete', 20);
            stepDisc.queueEvent(stepsUri, 'create', 20);

            await waitUntil(
                () =>
                    emitted.some(e => e.startsWith('featureFileChanged:')) &&
                    emitted.some(e => e.startsWith('stepFileChanged:'))
            );

            // Must coalesce to changed (never emit delete after create!)
            assert.ok(emitted.some(e => e.startsWith('featureFileChanged:')), 'delete+create on existing feature must coalesce to featureFileChanged');
            assert.ok(!emitted.some(e => e.startsWith('featureFileDeleted:')), 'delete+create on existing feature must not emit featureFileDeleted');
            assert.ok(emitted.some(e => e.startsWith('stepFileChanged:')), 'delete+create on existing step file must coalesce to stepFileChanged');
            assert.ok(!emitted.some(e => e.startsWith('stepFileDeleted:')), 'delete+create on existing step file must not emit stepFileDeleted');

            // Wait for cache debounces to settle
            await waitUntil(
                async () =>
                    (await featCache.getTagBlastRadius('@recreated')) === 1 &&
                    (await symCache.getStepDefinitions('recreated step', 'given')).length === 1
            );
            assert.strictEqual(await featCache.getTagBlastRadius('@recreated'), 1);
            assert.strictEqual((await symCache.getStepDefinitions('recreated step', 'given')).length, 1);

            // Now actually delete both files on disk and verify caches clear completely
            fs.unlinkSync(featurePath);
            fs.unlinkSync(stepsPath);
            featDisc.queueEvent(featureUri, 'delete', 20);
            stepDisc.queueEvent(stepsUri, 'delete', 20);
            await waitUntil(
                async () =>
                    (await featCache.getTagBlastRadius('@recreated')) === 0 &&
                    (await symCache.getStepDefinitions('recreated step', 'given')).length === 0
            );

            assert.strictEqual(await featCache.getTagBlastRadius('@recreated'), 0, 'Deleted feature tags must be removed');
            assert.strictEqual((await symCache.getStepDefinitions('recreated step', 'given')).length, 0, 'Deleted step definitions must be removed');
        } finally {
            sub.dispose();
            featDisc.dispose();
            stepDisc.dispose();
            symCache.dispose();
            featCache.dispose();
            bus.dispose();
        }
    });

    test('Rename: old URI entries and diagnostics are removed while new URI is indexed cleanly', async () => {
        const oldFeaturePath = path.join(tmpDir, 'old_name.feature');
        const newFeaturePath = path.join(tmpDir, 'new_name.feature');
        const oldStepsPath = path.join(tmpDir, 'steps_old.py');
        const newStepsPath = path.join(tmpDir, 'steps_new.py');

        fs.writeFileSync(oldFeaturePath, '@renamed_tag\nFeature: Old\n  Scenario: S\n    Given renamed step\n', 'utf8');
        fs.writeFileSync(oldStepsPath, '@given("renamed step")\ndef step_ren(context):\n    pass\n', 'utf8');

        const oldFeatureUri = vscode.Uri.file(oldFeaturePath);
        const newFeatureUri = vscode.Uri.file(newFeaturePath);
        const oldStepsUri = vscode.Uri.file(oldStepsPath);
        const newStepsUri = vscode.Uri.file(newStepsPath);

        const bus = new WorkspaceEventBus();
        const symCache = new SymbolCache();
        const featCache = new FeatureCache();
        symCache.setEventBus(bus);
        featCache.setEventBus(bus);
        symCache.state = 'ready';
        (symCache as any).initPromise = Promise.resolve();
        featCache.state = 'ready';
        (featCache as any).initPromise = Promise.resolve();

        const origCreateDiag = vscode.languages.createDiagnosticCollection;
        const linterDiags = new InMemoryDiagnosticCollection();
        const apDiags = new InMemoryDiagnosticCollection();
        let createCall = 0;
        (vscode.languages as any).createDiagnosticCollection = () => (createCall++ === 0 ? linterDiags : apDiags);

        const configSvc = createStubConfigService();
        const linter = new GherkinLinter(symCache, configSvc);
        linter.setEventBus(bus);

        const graph = new WorkspaceGraph(symCache);
        const apManager = new AntiPatternDiagnosticsManager(graph, symCache, bus, configSvc);

        try {
            await symCache.updateFile(oldStepsUri);
            await featCache.updateFile(oldFeatureUri);

            // Seed diagnostics on oldFeatureUri
            linterDiags.set(oldFeatureUri, [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 5), 'Old lint error')]);
            apDiags.set(oldFeatureUri, [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 5), 'Old anti-pattern')]);
            assert.strictEqual(linterDiags.has(oldFeatureUri), true);
            assert.strictEqual(apDiags.has(oldFeatureUri), true);

            // Perform rename on disk (delete old + create new)
            fs.renameSync(oldFeaturePath, newFeaturePath);
            fs.renameSync(oldStepsPath, newStepsPath);

            bus.publish({ type: 'stepFileDeleted', uri: oldStepsUri });
            bus.publish({ type: 'stepFileCreated', uri: newStepsUri });
            bus.publish({ type: 'featureFileDeleted', uri: oldFeatureUri });
            bus.publish({ type: 'featureFileCreated', uri: newFeatureUri });

            // Stale diagnostics for oldFeatureUri must be cleared immediately
            assert.strictEqual(linterDiags.has(oldFeatureUri), false, 'Renamed/deleted feature must have zero stale linter diagnostics');
            assert.strictEqual(apDiags.has(oldFeatureUri), false, 'Renamed/deleted feature must have zero stale anti-pattern diagnostics');

            await waitUntil(
                async () =>
                    (await featCache.getTagBlastRadius('@renamed_tag')) === 1 &&
                    featCache.getFileState(oldFeatureUri) === undefined &&
                    Boolean(featCache.getFileState(newFeatureUri)) &&
                    (await symCache.getStepDefinitions('renamed step', 'given')).length === 1
            );

            // Tag blast radius must remain exact (1, not 2!) and step definition URI must point to new_steps.py
            assert.strictEqual(await featCache.getTagBlastRadius('@renamed_tag'), 1, 'Renamed feature must not double-count tags');
            assert.strictEqual(featCache.getFileState(oldFeatureUri), undefined);
            assert.ok(featCache.getFileState(newFeatureUri), 'New renamed feature must be tracked');

            const defs = await symCache.getStepDefinitions('renamed step', 'given');
            assert.strictEqual(defs.length, 1);
            assert.strictEqual(defs[0].uri.fsPath.toLowerCase(), newStepsUri.fsPath.toLowerCase());
        } finally {
            (vscode.languages as any).createDiagnosticCollection = origCreateDiag;
            apManager.dispose();
            graph.dispose();
            linter.dispose();
            symCache.dispose();
            featCache.dispose();
            bus.dispose();
        }
    });

    test('Canceled indexing and linter flush coalescing do not leave inconsistent cache state or stale diagnostics', async () => {
        const stepsPath = path.join(tmpDir, 'steps_cancel.py');
        const featurePath = path.join(tmpDir, 'cancel.feature');
        fs.writeFileSync(stepsPath, '@given("cancellable step")\ndef step_cancel(context):\n    pass\n', 'utf8');
        fs.writeFileSync(featurePath, '@cancel_tag\nFeature: Cancel\n  Scenario: S\n    Given cancellable step\n', 'utf8');

        const stepsUri = vscode.Uri.file(stepsPath);
        const featureUri = vscode.Uri.file(featurePath);

        const origGetStepFiles = discoveryService.getStepFiles.bind(discoveryService);
        const origGetFeatureFiles = featureDiscoveryService.getFeatureFiles.bind(featureDiscoveryService);

        const symCache = new SymbolCache();
        const featCache = new FeatureCache();

        const origCreateDiag = vscode.languages.createDiagnosticCollection;
        const linterDiags = new InMemoryDiagnosticCollection();
        (vscode.languages as any).createDiagnosticCollection = () => linterDiags;
        const configSvc = createStubConfigService();
        const linter = new GherkinLinter(symCache, configSvc);

        try {
            // 1. Cancel SymbolCache and FeatureCache mid-initialization
            const cts1 = new vscode.CancellationTokenSource();
            (discoveryService as any).getStepFiles = async () => {
                cts1.cancel();
                return [stepsUri];
            };
            (featureDiscoveryService as any).getFeatureFiles = async () => {
                return [featureUri];
            };

            await symCache.ensureInitialized(cts1.token);
            assert.strictEqual(symCache.state, 'uninitialized', 'Cancelled SymbolCache init must not report ready');

            const cts2 = new vscode.CancellationTokenSource();
            cts2.cancel();
            await featCache.ensureInitialized(cts2.token);
            assert.strictEqual(featCache.state, 'uninitialized', 'Cancelled FeatureCache init must not report ready');

            cts1.dispose();
            cts2.dispose();

            // Recovery: subsequent uncanceled initialization succeeds cleanly with full index
            (discoveryService as any).getStepFiles = async () => [stepsUri];
            (featureDiscoveryService as any).getFeatureFiles = async () => [featureUri];
            await symCache.ensureInitialized();
            await featCache.ensureInitialized();

            assert.strictEqual(symCache.state, 'ready');
            assert.strictEqual(featCache.state, 'ready');
            assert.strictEqual((await symCache.getStepDefinitions('cancellable step', 'given')).length, 1);
            assert.strictEqual(await featCache.getTagBlastRadius('@cancel_tag'), 1);

            // 2. Stale GherkinLinter requestId must not overwrite newer diagnostics, and mid-flush invalidations must drain
            const docV1 = makeFakeFeatureDoc(featureUri, 'Feature: Lint\n  Scenario: S\n    Given undefined step here\n', 1);
            const docV2 = makeFakeFeatureDoc(featureUri, 'Feature: Lint\n  Scenario: S\n    Given cancellable step\n', 2);

            // Trigger v2 first (requestId 2), then simulate a stale v1 lint (requestId 1)
            await linter.lint(docV2, 2, 2);
            const diagsAfterV2 = linterDiags.get(featureUri) || [];
            assert.strictEqual(diagsAfterV2.length, 0, 'Valid v2 document should have 0 diagnostics');

            await linter.lint(docV1, 1, 1);
            const diagsAfterStaleV1 = linterDiags.get(featureUri) || [];
            assert.strictEqual(diagsAfterStaleV1.length, 0, 'Superseded older requestId must never overwrite newer diagnostics');

            // Mid-flush invalidation queueing must drain automatically once active flush finishes
            let lintCalls = 0;
            const origLint = linter.lint.bind(linter);
            (linter as any).lint = async (doc: vscode.TextDocument, reqId?: number, ver?: number) => {
                lintCalls++;
                if (lintCalls === 1) {
                    // Queue a second invalidation while flush #1 is active
                    (linter as any).invalidationQueue.set('manual-follow-up', { type: 'documentChanged', document: docV2 });
                }
                return origLint(doc, reqId, ver);
            };
            (linter as any).invalidationQueue.set('initial', { type: 'documentChanged', document: docV2 });
            await (linter as any).flush();
            await waitUntil(() => lintCalls >= 2);

            assert.ok(lintCalls >= 2, `Expected mid-flush queued invalidation to drain automatically, got ${lintCalls} lint calls`);
        } finally {
            (discoveryService as any).getStepFiles = origGetStepFiles;
            (featureDiscoveryService as any).getFeatureFiles = origGetFeatureFiles;
            (vscode.languages as any).createDiagnosticCollection = origCreateDiag;
            linter.dispose();
            symCache.dispose();
            featCache.dispose();
        }
    });

    test('pytest-bdd watcher ignores passive .py edits in uninitialized Behave workspaces, invalidateAll rejects in-flight cold builds, and case-sensitivity probes cache paths', async () => {
        const bus = new WorkspaceEventBus();
        const behaveRoot = path.join(tmpDir, 'behave-only-root');
        fs.mkdirSync(path.join(behaveRoot, 'features', 'steps'), { recursive: true });
        const stepFile = path.join(behaveRoot, 'features', 'steps', 'auth_steps.py');
        fs.writeFileSync(stepFile, 'from behave import given\n@given("ok")\ndef step_ok(context):\n    pass\n', 'utf8');

        const behaveFolder: vscode.WorkspaceFolder = {
            uri: vscode.Uri.file(behaveRoot),
            name: 'behave-only-root',
            index: 0
        };
        const pytestDiscovery = new PytestBddDiscoveryService();
        pytestDiscovery.eventBus = bus;
        let invalidatedEvents = 0;
        const sub = bus.onEventType('pytestBddScopeInvalidated', () => {
            invalidatedEvents++;
        });

        const pytestEditor = new PytestBddEditorIntelligenceService(undefined, pytestDiscovery, bus);
        try {
            // Passive watcher edit to a Behave step file in an uninitialized workspace must NOT create state or emit pytestBddScopeInvalidated
            const ev = await pytestDiscovery.handleFileUpsert(
                vscode.Uri.file(stepFile),
                'change',
                [behaveFolder],
                { fromWatcher: true }
            );
            assert.strictEqual(ev, undefined, 'Passive watcher .py edit in uninitialized Behave workspace must be ignored');
            assert.strictEqual(invalidatedEvents, 0, 'Must not emit pytestBddScopeInvalidated for Behave-only .py edit');
            assert.strictEqual(pytestDiscovery.getResourceCounts().projects, 0, 'Must not accumulate project state for Behave-only root');

            // cancelPendingUnderRoot must cancel queued watcher debounce timers cleanly
            const queuedTimer = setTimeout(() => {}, 400);
            (pytestDiscovery as any).pendingEvents.set(ResourceIdentity.getCanonicalUriString(vscode.Uri.file(stepFile)), {
                uri: vscode.Uri.file(stepFile),
                folder: behaveFolder,
                type: 'change',
                timer: queuedTimer
            });
            assert.strictEqual(pytestDiscovery.getResourceCounts().pendingTimers, 1);
            pytestDiscovery.cancelPendingUnderRoot(behaveFolder.uri);
            assert.strictEqual(pytestDiscovery.getResourceCounts().pendingTimers, 0);

            // invalidateAll() must bump generation for in-flight cold builds so stale builds never commit
            const rootCanon = ResourceIdentity.getCanonicalUriString(behaveFolder.uri);
            (pytestEditor as any).inFlightByRoot.set(rootCanon, Promise.resolve(undefined));
            assert.strictEqual((pytestEditor as any).generationByRoot.get(rootCanon), undefined);
            pytestEditor.invalidateAll();
            assert.strictEqual(
                (pytestEditor as any).generationByRoot.get(rootCanon),
                1,
                'invalidateAll must bump generationByRoot for keys in inFlightByRoot'
            );

            // probeFilesystemCaseSensitivity caches repeated path queries cleanly
            clearCaseSensitivityCache();
            const firstProbe = probeFilesystemCaseSensitivity(stepFile);
            const secondProbe = probeFilesystemCaseSensitivity(stepFile);
            assert.strictEqual(secondProbe, firstProbe, 'Repeated case-sensitivity probe must return identical cached result');
        } finally {
            sub.dispose();
            pytestEditor.dispose();
            pytestDiscovery.dispose();
            bus.dispose();
        }
    });
});
