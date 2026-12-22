import * as assert from 'assert';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { GherkinLinter } from '../../linter';
import { AntiPatternDiagnosticsManager } from '../../antiPatternDiagnostics';
import { SymbolCache } from '../../cache';
import { WorkspaceGraph } from '../../graph';
import { WorkspaceEventBus } from '../../eventBus';
import { DEFAULT_CONFIG, ConfigurationService } from '../../configuration';
import { astRepository } from '../../ast';
import { diagnosticRegistry, antiPatternRegistry } from '../../rules';
import { StepAnalyzer } from '../../stepAnalyzer';

class InMemoryDiagnosticCollection implements vscode.DiagnosticCollection {
    public readonly name: string;
    public readonly items = new Map<string, { uri: vscode.Uri; diagnostics: vscode.Diagnostic[] }>();
    public readonly setHistory: Array<{ uri: string; count: number; codes: string[] }> = [];

    constructor(name: string) {
        this.name = name;
    }

    set(uri: vscode.Uri, diagnostics: readonly vscode.Diagnostic[] | undefined): void;
    set(entries: readonly [vscode.Uri, readonly vscode.Diagnostic[] | undefined][]): void;
    set(uriOrEntries: vscode.Uri | readonly [vscode.Uri, readonly vscode.Diagnostic[] | undefined][], diagnostics?: readonly vscode.Diagnostic[] | undefined): void {
        if (uriOrEntries instanceof vscode.Uri) {
            const key = uriOrEntries.toString();
            if (diagnostics) {
                const copy = [...diagnostics];
                this.items.set(key, { uri: uriOrEntries, diagnostics: copy });
                this.setHistory.push({
                    uri: key,
                    count: copy.length,
                    codes: copy.map(d => String(d.code ?? ''))
                });
            } else {
                this.items.delete(key);
            }
            return;
        }
        for (const [entryUri, entryDiags] of uriOrEntries) {
            this.set(entryUri, entryDiags);
        }
    }

    delete(uri: vscode.Uri): void {
        this.items.delete(uri.toString());
    }

    clear(): void {
        this.items.clear();
    }

    *[Symbol.iterator](): Iterator<[vscode.Uri, readonly vscode.Diagnostic[]]> {
        for (const entry of this.items.values()) {
            yield [entry.uri, entry.diagnostics];
        }
    }

    forEach(callback: (uri: vscode.Uri, diagnostics: readonly vscode.Diagnostic[], collection: vscode.DiagnosticCollection) => unknown, thisArg?: unknown): void {
        for (const entry of this.items.values()) {
            callback.call(thisArg, entry.uri, entry.diagnostics, this);
        }
    }

    get(uri: vscode.Uri): readonly vscode.Diagnostic[] | undefined {
        return this.items.get(uri.toString())?.diagnostics;
    }

    has(uri: vscode.Uri): boolean {
        return this.items.has(uri.toString());
    }

    dispose(): void {
        this.items.clear();
    }
}

interface MutableFakeDocument {
    uri: vscode.Uri;
    languageId: string;
    version: number;
    isClosed: boolean;
    text: string;
    readonly lineCount: number;
    getText(): string;
    lineAt(line: number): { text: string };
}

function createMutableFeatureDoc(uri: vscode.Uri, text: string, version: number = 1): MutableFakeDocument {
    const doc: MutableFakeDocument = {
        uri,
        languageId: 'feature',
        version,
        isClosed: false,
        text,
        get lineCount(): number {
            return doc.text.split(/\r?\n/).length;
        },
        getText(): string {
            return doc.text;
        },
        lineAt(line: number): { text: string } {
            const lines = doc.text.split(/\r?\n/);
            return { text: lines[line] ?? '' };
        }
    };
    return doc;
}

type LinterConfig = typeof DEFAULT_CONFIG;

function createStubConfigService(initial: LinterConfig = DEFAULT_CONFIG): {
    service: ConfigurationService;
    setConfig(next: LinterConfig): void;
} {
    let current = initial;
    const service = {
        getConfiguration: () => current
    } as unknown as ConfigurationService;
    return {
        service,
        setConfig(next: LinterConfig) {
            current = next;
        }
    };
}

async function waitUntil(predicate: () => boolean, timeoutMs: number = 3000, intervalMs: number = 15): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) {
            return;
        }
        await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for expected diagnostic state`);
}

suite('Stale Lint Diagnostics Elimination Test Suite', function () {
    this.timeout(10000);

    let sandbox: sinon.SinonSandbox;
    let origCreateDiagnosticCollection: typeof vscode.languages.createDiagnosticCollection;
    let collections: Map<string, InMemoryDiagnosticCollection>;

    setup(() => {
        sandbox = sinon.createSandbox();
        diagnosticRegistry.clear();
        antiPatternRegistry.clear();
        collections = new Map();
        origCreateDiagnosticCollection = vscode.languages.createDiagnosticCollection;
        (vscode.languages as unknown as { createDiagnosticCollection: (name?: string) => vscode.DiagnosticCollection }).createDiagnosticCollection = (name?: string) => {
            const key = name || `collection-${collections.size}`;
            const col = new InMemoryDiagnosticCollection(key);
            collections.set(key, col);
            return col;
        };
    });

    teardown(() => {
        sandbox.restore();
        (vscode.languages as unknown as { createDiagnosticCollection: typeof vscode.languages.createDiagnosticCollection }).createDiagnosticCollection = origCreateDiagnosticCollection;
        diagnosticRegistry.clear();
        antiPatternRegistry.clear();
    });

    test('Normal success case: latest document version wins, regressed version is rejected, and close/reopen resets version tracking', async () => {
        const bus = new WorkspaceEventBus();
        const cache = new SymbolCache();
        cache.state = 'ready';
        cache.getStepDefinitions = async (stepText) =>
            stepText === 'a known step'
                ? [{ type: 'given', rawPattern: stepText, regex: /^a known step$/, uri: vscode.Uri.parse('file:///steps.py'), decoratorRange: new vscode.Range(0, 0, 0, 1) } as any]
                : [];
        const { service: configService } = createStubConfigService();
        const linter = new GherkinLinter(cache, configService);
        linter.setEventBus(bus);

        const uri = vscode.Uri.parse('file:///stale-lint/normal.feature');
        const col = collections.get('gherkin')!;

        try {
            const docV1 = createMutableFeatureDoc(uri, 'Feature: Normal\n  Scenario: S\n    Givn a known step\n', 1);
            await linter.lint(docV1 as unknown as vscode.TextDocument);
            assert.strictEqual((col.get(uri) || []).length, 1);
            assert.strictEqual((col.get(uri) || [])[0].code, 'invalid-keyword');
            assert.strictEqual(diagnosticRegistry.get(uri.toString())?.[0].documentVersion, 1);

            const docV2 = createMutableFeatureDoc(uri, 'Feature: Normal\n  Scenario: S\n    Given a known step\n', 2);
            await linter.lint(docV2 as unknown as vscode.TextDocument);
            assert.strictEqual((col.get(uri) || []).length, 0);
            assert.strictEqual((diagnosticRegistry.get(uri.toString()) || []).length, 0);

            // A delayed call referencing older version 1 (even with a larger requestId) must be discarded
            await linter.lint(docV1 as unknown as vscode.TextDocument, 999, 1);
            assert.strictEqual((col.get(uri) || []).length, 0, 'Older document version must never overwrite newer diagnostics');

            // Closing clears diagnostics and resets version tracking so reopening at version 1 succeeds
            docV2.isClosed = true;
            bus.publish({ type: 'textDocumentClosed', document: docV2 as unknown as vscode.TextDocument });
            assert.strictEqual(col.has(uri), false);

            const reopenedDocV1 = createMutableFeatureDoc(uri, 'Feature: Reopened\n  Scenario: S\n    Givn a known step\n', 1);
            bus.publish({ type: 'textDocumentOpened', document: reopenedDocV1 as unknown as vscode.TextDocument });
            await waitUntil(() => (col.get(uri) || []).length === 1);
            assert.strictEqual((col.get(uri) || [])[0].code, 'invalid-keyword');
        } finally {
            linter.dispose();
            cache.dispose();
            bus.dispose();
        }
    });

    test('Rapid edits: debounce coalesces bursts and cancels in-flight older analysis so only final version publishes', async () => {
        const bus = new WorkspaceEventBus();
        const cache = new SymbolCache();
        cache.state = 'ready';

        let releaseSlowV1!: () => void;
        const slowV1Gate = new Promise<void>(resolve => {
            releaseSlowV1 = resolve;
        });

        let v1StepStarted = false;
        cache.getStepDefinitions = async (stepText) => {
            if (stepText === 'slow v1 step') {
                v1StepStarted = true;
                await slowV1Gate;
                return [];
            }
            if (stepText === 'final valid step') {
                return [{ type: 'given', rawPattern: stepText, regex: /^final valid step$/, uri: vscode.Uri.parse('file:///steps.py'), decoratorRange: new vscode.Range(0, 0, 0, 1) } as any];
            }
            return [];
        };

        const { service: configService } = createStubConfigService();
        const linter = new GherkinLinter(cache, configService);
        linter.setEventBus(bus);

        const uri = vscode.Uri.parse('file:///stale-lint/rapid.feature');
        const col = collections.get('gherkin')!;

        try {
            const liveDoc = createMutableFeatureDoc(uri, 'Feature: Rapid\n  Scenario: S\n    Given slow v1 step\n', 1);
            const v1Promise = linter.lint(liveDoc as unknown as vscode.TextDocument);
            await waitUntil(() => v1StepStarted);

            // Simulate rapid sequential user edits while v1 is still waiting on async step lookup
            const edits = [
                { version: 2, text: 'Feature: Rapid\n  Scenario: S\n    Givn intermediate 2\n' },
                { version: 3, text: 'Feature: Rapid\n  Scenario: S\n    Whn intermediate 3\n' },
                { version: 4, text: 'Feature: Rapid\n  Scenario: S\n    Thn intermediate 4\n' },
                { version: 5, text: 'Feature: Rapid\n  Scenario: S\n    Given final valid step\n' }
            ];
            for (const edit of edits) {
                liveDoc.version = edit.version;
                liveDoc.text = edit.text;
                bus.publish({
                    type: 'textDocumentChanged',
                    event: { document: liveDoc as unknown as vscode.TextDocument, contentChanges: [], reason: undefined }
                });
            }

            // Unblock the slow v1 pass during the 250ms debounce window; it must NOT publish stale errors
            releaseSlowV1();
            await v1Promise;
            assert.strictEqual(col.setHistory.length, 0, 'Cancelled slow v1 pass must not publish during debounce window');

            // Wait for debounced flush of final v5
            await waitUntil(() => col.setHistory.length >= 1);
            assert.strictEqual((col.get(uri) || []).length, 0, 'Final valid v5 diagnostics must win');
            assert.strictEqual(col.setHistory.length, 1, 'Rapid edits should coalesce into one final publication');
        } finally {
            releaseSlowV1?.();
            linter.dispose();
            cache.dispose();
            bus.dispose();
        }
    });

    test('Slow analysis: stale SymbolCache and config changes discard outdated diagnostics and converge cleanly', async () => {
        const bus = new WorkspaceEventBus();
        const cache = new SymbolCache();
        cache.state = 'ready';

        let currentGen = 1;
        sandbox.stub(cache, 'getGeneration').callsFake(() => currentGen);

        let releaseLookup!: () => void;
        const lookupGate = new Promise<void>(resolve => {
            releaseLookup = resolve;
        });

        let firstCall = true;
        cache.getStepDefinitions = async () => {
            if (firstCall) {
                firstCall = false;
                await lookupGate;
                // First pass ran against gen 1 before step definition existed
                return [];
            }
            // Subsequent converging pass sees the newly indexed definition
            return [{ type: 'given', rawPattern: 'eventually defined', regex: /^eventually defined$/, uri: vscode.Uri.parse('file:///steps.py'), decoratorRange: new vscode.Range(0, 0, 0, 1) } as any];
        };

        const { service: configService, setConfig } = createStubConfigService();
        const linter = new GherkinLinter(cache, configService);
        linter.setEventBus(bus);

        const uri = vscode.Uri.parse('file:///stale-lint/slow-cache.feature');
        const col = collections.get('gherkin')!;

        try {
            const doc = createMutableFeatureDoc(uri, 'Feature: SlowCache\n  Scenario: S\n    Given eventually defined\n', 1);
            const firstPass = linter.lint(doc as unknown as vscode.TextDocument);

            // Advance SymbolCache generation while firstPass is still in flight
            currentGen = 2;
            releaseLookup();
            await firstPass;

            // Outdated undefined-step diagnostic from gen 1 must never have been flashed
            assert.strictEqual(col.setHistory.length, 0, 'Outdated SymbolCache generation must not flash stale diagnostics');

            // Converging re-check runs after debounce and publishes clean 0-diagnostic result
            await waitUntil(() => col.setHistory.length === 1);
            assert.strictEqual((col.get(uri) || []).length, 0);

            // Verify config change during a slow lint invalidates the in-flight pass before debounce finishes
            let releaseConfigPass!: () => void;
            const configPassGate = new Promise<void>(resolve => {
                releaseConfigPass = resolve;
            });
            let configPassStarted = false;
            cache.getStepDefinitions = async () => {
                if (!configPassStarted) {
                    configPassStarted = true;
                    await configPassGate;
                }
                return [];
            };

            const origTextDocs = Object.getOwnPropertyDescriptor(vscode.workspace, 'textDocuments');
            Object.defineProperty(vscode.workspace, 'textDocuments', {
                get: () => [doc as unknown as vscode.TextDocument],
                configurable: true
            });
            try {
                const slowConfigPass = linter.lint(doc as unknown as vscode.TextDocument);
                await waitUntil(() => configPassStarted);

                // User turns off undefined-step rule while slow pass is still running
                setConfig({
                    ...DEFAULT_CONFIG,
                    rules: { ...DEFAULT_CONFIG.rules, 'undefined-step': 'off' }
                });
                bus.publish({ type: 'diagnosticsConfigChanged' });

                releaseConfigPass();
                await slowConfigPass;

                // Old pass with previous config must be discarded; debounced pass publishes 0 diagnostics
                await waitUntil(() => col.setHistory.length >= 2);
                assert.strictEqual((col.get(uri) || []).length, 0, 'Latest configuration must win without flashing old rule diagnostics');
                assert.ok(
                    col.setHistory.every(entry => !entry.codes.includes('undefined-step')),
                    'Stale undefined-step diagnostic from pre-config pass must never publish'
                );
            } finally {
                if (origTextDocs) {
                    Object.defineProperty(vscode.workspace, 'textDocuments', origTextDocs);
                } else {
                    delete (vscode.workspace as unknown as { textDocuments?: unknown }).textDocuments;
                }
            }
        } finally {
            releaseLookup?.();
            linter.dispose();
            cache.dispose();
            bus.dispose();
        }
    });

    test('Rename, deletion, closure, and AntiPattern slow-analysis resurrection prevention', async () => {
        const bus = new WorkspaceEventBus();
        const cache = new SymbolCache();
        cache.state = 'ready';
        cache.getStepDefinitions = async () => [];
        const graph = new WorkspaceGraph(cache);
        const { service: configService } = createStubConfigService();

        const linter = new GherkinLinter(cache, configService);
        linter.setEventBus(bus);
        const apManager = new AntiPatternDiagnosticsManager(graph, cache, bus, configService);

        const linterCol = collections.get('gherkin')!;
        const apCol = collections.get('gherkin-antipatterns')!;

        const oldUri = vscode.Uri.parse('file:///stale-lint/rename/old.feature');
        const newUri = vscode.Uri.parse('file:///stale-lint/rename/new.feature');

        try {
            // 1. Seed linter diagnostics on oldUri, then simulate rename to newUri
            const oldDoc = createMutableFeatureDoc(oldUri, 'Feature: Rename\n  Scenario: S\n    Givn typo\n', 1);
            await linter.lint(oldDoc as unknown as vscode.TextDocument);
            assert.strictEqual((linterCol.get(oldUri) || []).length, 1);
            assert.strictEqual((diagnosticRegistry.get(oldUri.toString()) || []).length, 1);

            const newDoc = createMutableFeatureDoc(newUri, 'Feature: Rename\n  Scenario: S\n    Givn typo\n', 1);
            const origTextDocs = Object.getOwnPropertyDescriptor(vscode.workspace, 'textDocuments');
            Object.defineProperty(vscode.workspace, 'textDocuments', {
                get: () => [newDoc as unknown as vscode.TextDocument],
                configurable: true
            });
            try {
                oldDoc.isClosed = true;
                bus.publish({ type: 'filesRenamed', files: [{ oldUri, newUri }] });

                // Old URI is cleared immediately from both collection and registry
                assert.strictEqual(linterCol.has(oldUri), false, 'Renamed old URI must be cleared immediately');
                assert.strictEqual(diagnosticRegistry.has(oldUri.toString()), false);

                // New URI receives fresh diagnostics after debounced re-lint
                await waitUntil(() => (linterCol.get(newUri) || []).length === 1);
                assert.strictEqual((linterCol.get(newUri) || [])[0].code, 'invalid-keyword');
                assert.strictEqual(linterCol.has(oldUri), false, 'Old URI must remain cleared after re-lint');

                // Deleting newUri clears both collection and registry immediately
                bus.publish({ type: 'featureFileDeleted', uri: newUri });
                assert.strictEqual(linterCol.has(newUri), false);
                assert.strictEqual(diagnosticRegistry.has(newUri.toString()), false);
            } finally {
                if (origTextDocs) {
                    Object.defineProperty(vscode.workspace, 'textDocuments', origTextDocs);
                } else {
                    delete (vscode.workspace as unknown as { textDocuments?: unknown }).textDocuments;
                }
            }

            // 2. AntiPatternDiagnosticsManager: slow runAnalysis must NOT resurrect deleted/renamed file diagnostics
            let releaseMetrics!: () => void;
            const metricsGate = new Promise<void>(resolve => {
                releaseMetrics = resolve;
            });
            let metricsStarted = false;
            let returnDeletedFinding = true;

            // Delay calculateHealthMetrics deterministically inside StepAnalyzer.analyze()
            const origAnalyze = StepAnalyzer.prototype.analyze;
            sandbox.stub(StepAnalyzer.prototype, 'analyze').callsFake(async function (this: StepAnalyzer) {
                if (!metricsStarted) {
                    metricsStarted = true;
                    await metricsGate;
                }
                return origAnalyze.call(this);
            });
            (apManager as unknown as { engine: { generateAntiPatterns: () => unknown[] } }).engine.generateAntiPatterns = () =>
                returnDeletedFinding
                    ? [
                        {
                            id: 'oversized-scenario',
                            title: 'Oversized Scenario',
                            category: 'Maintainability',
                            explanation: 'Too many steps',
                            rationale: 'Keep scenarios focused',
                            suggestedFix: 'Split scenario',
                            severity: 'warning',
                            affectedItems: [{ uri: oldUri.toString(), line: 2 }]
                        }
                    ]
                    : [];

            // Seed old anti-pattern diagnostic
            apCol.set(oldUri, [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 5), 'Old anti-pattern')]);
            antiPatternRegistry.set(oldUri.toString(), [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 5), 'Old anti-pattern') as any]);

            const slowApPromise = (apManager as unknown as { runAnalysis: () => Promise<void> }).runAnalysis();
            await waitUntil(() => metricsStarted);

            // Delete oldUri while slowApPromise is still awaiting metrics
            returnDeletedFinding = false;
            bus.publish({ type: 'filesDeleted', files: [oldUri] });

            assert.strictEqual(apCol.has(oldUri), false, 'Deleted file anti-pattern diagnostics must clear immediately');
            assert.strictEqual(antiPatternRegistry.has(oldUri.toString()), false);

            // Release the stale in-flight anti-pattern pass during the 500ms debounce window
            releaseMetrics();
            await slowApPromise;

            assert.strictEqual(apCol.has(oldUri), false, 'Stale in-flight anti-pattern pass must never resurrect deleted file diagnostics');
            assert.strictEqual(antiPatternRegistry.has(oldUri.toString()), false);

            // 3. Disabling antiPatterns.enabled clears both diagnosticCollection and antiPatternRegistry
            apCol.set(newUri, [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 5), 'Active finding')]);
            antiPatternRegistry.set(newUri.toString(), [new vscode.Diagnostic(new vscode.Range(0, 0, 0, 5), 'Active finding') as any]);

            const origGetConfig = vscode.workspace.getConfiguration;
            sandbox.stub(vscode.workspace, 'getConfiguration').callsFake((section?: string, scope?: vscode.ConfigurationScope | null) => {
                if (section === 'gherkinPowerTools.antiPatterns') {
                    return { get: (_k: string, _d?: unknown) => false } as unknown as vscode.WorkspaceConfiguration;
                }
                return origGetConfig.call(vscode.workspace, section, scope);
            });

            await (apManager as unknown as { runAnalysis: () => Promise<void> }).runAnalysis();
            assert.strictEqual(apCol.has(newUri), false, 'Disabling anti-patterns must clear diagnosticCollection');
            assert.strictEqual(antiPatternRegistry.size, 0, 'Disabling anti-patterns must also clear antiPatternRegistry');
        } finally {
            apManager.dispose();
            graph.dispose();
            linter.dispose();
            cache.dispose();
            bus.dispose();
        }
    });

    test('Cancellation and failure paths: explicit cancellation and AST/cache errors leave consistent recoverable state', async () => {
        const bus = new WorkspaceEventBus();
        const cache = new SymbolCache();
        cache.state = 'ready';
        cache.getStepDefinitions = async () => [];
        const { service: configService } = createStubConfigService();
        const linter = new GherkinLinter(cache, configService);
        linter.setEventBus(bus);

        const col = collections.get('gherkin')!;
        const uriA = vscode.Uri.parse('file:///stale-lint/cancel-a.feature');
        const uriB = vscode.Uri.parse('file:///stale-lint/healthy-b.feature');

        try {
            // 1. Pre-cancelled token produces zero diagnostics
            const preCancelled = new vscode.CancellationTokenSource();
            preCancelled.cancel();
            const docA = createMutableFeatureDoc(uriA, 'Feature: Cancel\n  Scenario: S\n    Givn typo\n', 1);
            await linter.lint(docA as unknown as vscode.TextDocument, undefined, docA.version, false, preCancelled.token);
            assert.strictEqual(col.has(uriA), false, 'Pre-cancelled lint must not publish diagnostics');
            preCancelled.dispose();

            // 2. Mid-flight cancellation aborts cleanly before publishing
            let releaseAst!: () => void;
            const astGate = new Promise<void>(resolve => {
                releaseAst = resolve;
            });
            const origGetAst = astRepository.getAST.bind(astRepository);
            const getAstStub = sandbox.stub(astRepository, 'getAST').callsFake(async (doc) => {
                if (doc.uri.toString() === uriA.toString() && doc.version === 2) {
                    await astGate;
                }
                return origGetAst(doc);
            });

            const midCts = new vscode.CancellationTokenSource();
            docA.version = 2;
            const midFlightPromise = linter.lint(docA as unknown as vscode.TextDocument, undefined, 2, false, midCts.token);
            midCts.cancel();
            releaseAst();
            await midFlightPromise;
            assert.strictEqual(col.has(uriA), false, 'Mid-flight cancelled lint must discard results');
            midCts.dispose();

            // 3. Failure isolation in flush(): one failing document must not block sibling docs or stick isFlushing
            getAstStub.callsFake(async (doc) => {
                if (doc.uri.toString() === uriA.toString() && doc.version === 3) {
                    throw new Error('Simulated AST parser crash');
                }
                return origGetAst(doc);
            });

            const failingDoc = createMutableFeatureDoc(uriA, 'Feature: Fail\n  Scenario: S\n    Givn broken\n', 3);
            const healthyDoc = createMutableFeatureDoc(uriB, 'Feature: Healthy\n  Scenario: S\n    Givn typo\n', 1);

            linter.scheduleLint(failingDoc as unknown as vscode.TextDocument);
            linter.scheduleLint(healthyDoc as unknown as vscode.TextDocument);

            await waitUntil(() => (col.get(uriB) || []).length === 1);
            assert.strictEqual((col.get(uriB) || [])[0].code, 'invalid-keyword', 'Healthy sibling document must still be linted when another document fails');
            assert.strictEqual((linter as unknown as { isFlushing: boolean }).isFlushing, false, 'isFlushing must reset cleanly after per-document failure');

            // Recovery: subsequent valid edit on uriA succeeds cleanly
            failingDoc.version = 4;
            failingDoc.text = 'Feature: Recovered\n  Scenario: S\n    Givn typo\n';
            linter.immediateLint(failingDoc as unknown as vscode.TextDocument);
            await waitUntil(() => (col.get(uriA) || []).length === 1);
            assert.strictEqual((col.get(uriA) || [])[0].code, 'invalid-keyword');
        } finally {
            linter.dispose();
            cache.dispose();
            bus.dispose();
        }
    });
});
