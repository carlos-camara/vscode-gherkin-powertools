import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { performance } from 'perf_hooks';
import * as vscode from 'vscode';
import { WorkspaceEventBus } from '../../eventBus';
import { PytestBddDiscoveryService } from '../../frameworks/pytestBddDiscovery';
import { PytestBddEditorIntelligenceService } from '../../frameworks/pytestBddEditorService';
import { ResourceIdentity } from '../../utils/resourceIdentity';

const REPO_ROOT = path.resolve(__dirname, '../../..');
const BEHAVE_FIXTURE_ROOT = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'behave_project');
const PYTEST_BDD_FIXTURE_ROOT = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'pytest_bdd_project');

function createMockTextDocument(fsPath: string, initialText: string): vscode.TextDocument & { setText: (next: string) => void } {
    let content = initialText;
    let version = 1;
    const uri = vscode.Uri.file(fsPath);
    const doc = {
        uri,
        fileName: fsPath,
        isUntitled: false,
        languageId: fsPath.endsWith('.feature') ? 'feature' : 'python',
        get version() {
            return version;
        },
        isDirty: false,
        isClosed: false,
        eol: vscode.EndOfLine.LF,
        get lineCount() {
            return content.split(/\r?\n/).length;
        },
        save: async () => true,
        getText: () => content,
        setText: (next: string) => {
            content = next;
            version++;
        },
        lineAt: (lineOrPos: number | vscode.Position) => {
            const lineNum = typeof lineOrPos === 'number' ? lineOrPos : lineOrPos.line;
            const lines = content.split(/\r?\n/);
            const text = lines[lineNum] ?? '';
            return {
                lineNumber: lineNum,
                text,
                range: new vscode.Range(lineNum, 0, lineNum, text.length),
                rangeIncludingLineBreak: new vscode.Range(lineNum, 0, lineNum, text.length),
                firstNonWhitespaceCharacterIndex: text.search(/\S|$/),
                isEmptyOrWhitespace: text.trim().length === 0
            } as vscode.TextLine;
        },
        offsetAt: () => 0,
        positionAt: () => new vscode.Position(0, 0),
        getWordRangeAtPosition: () => undefined,
        validateRange: (r: vscode.Range) => r,
        validatePosition: (p: vscode.Position) => p
    };
    return doc as unknown as vscode.TextDocument & { setText: (next: string) => void };
}

function createLargeMixedWorkspace(baseDir: string): {
    behaveRoot: string;
    pytestRoot: string;
    pytestFeaturePath: string;
    leafConftestPath: string;
    rootConftestPath: string;
    siblingModulePath: string;
    behaveStepPath: string;
} {
    const behaveRoot = path.join(baseDir, 'behave_root');
    const pytestRoot = path.join(baseDir, 'pytest_root');

    // Behave project
    const behaveStepDir = path.join(behaveRoot, 'features', 'steps');
    fs.mkdirSync(behaveStepDir, { recursive: true });
    fs.writeFileSync(path.join(behaveRoot, 'behave.ini'), '[behave]\npaths = features\n', 'utf8');
    const behaveStepPath = path.join(behaveStepDir, 'steps.py');
    fs.writeFileSync(
        behaveStepPath,
        'from behave import given, then\n@given("behave ready")\ndef g(context): pass\n@then("behave ok")\ndef t(context): pass\n',
        'utf8'
    );
    for (let i = 0; i < 25; i++) {
        fs.writeFileSync(
            path.join(behaveRoot, 'features', `b_${i}.feature`),
            `Feature: Behave ${i}\n  Scenario: S${i}\n    Given behave ready\n    Then behave ok\n`,
            'utf8'
        );
    }

    // pytest-bdd project with nested conftest.py + sibling subtree + excluded noise
    const featDir = path.join(pytestRoot, 'features');
    const leafDir = path.join(pytestRoot, 'tests', 'orders', 'checkout');
    const siblingDir = path.join(pytestRoot, 'tests', 'billing');
    const noiseDir = path.join(pytestRoot, '.venv', 'lib', 'site-packages');
    fs.mkdirSync(featDir, { recursive: true });
    fs.mkdirSync(leafDir, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.mkdirSync(noiseDir, { recursive: true });

    fs.writeFileSync(
        path.join(pytestRoot, 'pyproject.toml'),
        '[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n',
        'utf8'
    );
    const rootConftestPath = path.join(pytestRoot, 'conftest.py');
    fs.writeFileSync(
        rootConftestPath,
        [
            'import pytest',
            'from pytest_bdd import given, then',
            '@pytest.fixture',
            'def api_client(): return object()',
            '@given("system is initialized")',
            'def init_sys(api_client): pass',
            '@then("response status is ok")',
            'def resp_ok(): pass'
        ].join('\n'),
        'utf8'
    );
    const leafConftestPath = path.join(leafDir, 'conftest.py');
    fs.writeFileSync(
        leafConftestPath,
        [
            'import pytest',
            'from pytest_bdd import given',
            '@pytest.fixture',
            'def cart_state(api_client): return {}',
            '@given("checkout cart has items")',
            'def cart_items(cart_state): pass'
        ].join('\n'),
        'utf8'
    );

    const featurePaths: string[] = [];
    for (let i = 0; i < 40; i++) {
        const fp = path.join(featDir, `order_${i}.feature`);
        fs.writeFileSync(
            fp,
            [
                `Feature: Order flow ${i}`,
                `  Scenario: Complete order ${i}`,
                '    Given system is initialized',
                '    And checkout cart has items',
                `    When user submits order ${i}`,
                '    Then response status is ok'
            ].join('\n'),
            'utf8'
        );
        featurePaths.push(fp);
    }

    for (let i = 0; i < 10; i++) {
        fs.writeFileSync(
            path.join(leafDir, `test_checkout_${i}.py`),
            [
                'from pytest_bdd import scenarios, when',
                `scenarios("../../../features/order_${i}.feature")`,
                `@when("user submits order ${i}")`,
                `def submit_${i}(): pass`
            ].join('\n'),
            'utf8'
        );
    }

    const siblingModulePath = path.join(siblingDir, 'test_billing.py');
    fs.writeFileSync(
        siblingModulePath,
        [
            'from pytest_bdd import scenarios, when',
            'scenarios("../../features/order_15.feature")',
            '@when("user submits order 15")',
            'def submit_15(): pass'
        ].join('\n'),
        'utf8'
    );

    // Excluded noise files
    for (let n = 0; n < 30; n++) {
        fs.writeFileSync(path.join(noiseDir, `pkg_${n}.py`), 'from pytest_bdd import given\n', 'utf8');
    }

    return {
        behaveRoot,
        pytestRoot,
        pytestFeaturePath: featurePaths[0],
        leafConftestPath,
        rootConftestPath,
        siblingModulePath,
        behaveStepPath
    };
}

suite('Mixed Python BDD Workspace Indexing, Caching & Completion Benchmark Suite', function () {
    this.timeout(60000);

    const tempDirs: string[] = [];

    function makeTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    teardown(() => {
        while (tempDirs.length > 0) {
            fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
        }
    });

    test('Large mixed workspace: cold/warm indexing, rapid typing edits without full rebuilds, and fast completions', async () => {
        const baseDir = makeTempDir('gpt-mixed-bench-');
        const ws = createLargeMixedWorkspace(baseDir);

        const eventBus = new WorkspaceEventBus();
        const discovery = new PytestBddDiscoveryService();
        discovery.eventBus = eventBus;
        const editorService = new PytestBddEditorIntelligenceService(undefined, discovery, eventBus);

        try {
            const pytestRootUri = vscode.Uri.file(ws.pytestRoot);
            const behaveRootUri = vscode.Uri.file(ws.behaveRoot);
            const mixedFolders: vscode.WorkspaceFolder[] = [
                { uri: behaveRootUri, name: 'behave_root', index: 0 },
                { uri: pytestRootUri, name: 'pytest_root', index: 1 }
            ];

            // 1. Cold discovery skips .venv noise and indexes all 40 pytest features + 2 conftests
            const tCold0 = performance.now();
            const discSnap = await discovery.ensureIndexed(mixedFolders[1], undefined, mixedFolders);
            const routingPytest = await editorService.resolveRoutingForUri(
                vscode.Uri.file(ws.pytestFeaturePath),
                undefined,
                { overrideRootUri: pytestRootUri }
            );
            const coldMs = performance.now() - tCold0;

            assert.strictEqual(routingPytest.decision, 'pytest-bdd');
            assert.strictEqual(discSnap.features.length, 40);
            assert.strictEqual(discSnap.conftests.length, 2);
            assert.ok(
                !discSnap.pythonModules.some((u: vscode.Uri) => u.fsPath.includes('.venv')),
                'Excluded .venv Python files must never enter discovery index'
            );
            assert.ok(coldMs < 5000, `Cold mixed indexing should stay well under budget (<5000ms), got ${coldMs.toFixed(1)}ms`);

            // Behave root resolves cleanly to behave without building pytest-bdd indexes
            const routingBehave = await editorService.resolveRoutingForUri(
                vscode.Uri.file(path.join(ws.behaveRoot, 'features', 'b_0.feature')),
                undefined,
                { overrideRootUri: behaveRootUri }
            );
            assert.strictEqual(routingBehave.decision, 'behave');

            // 2. Rapid typing inside step lines (25 edits) must NOT trigger full project rebuilds
            const doc = createMockTextDocument(ws.pytestFeaturePath, fs.readFileSync(ws.pytestFeaturePath, 'utf8'));
            const buildsBefore = editorService.getPerformanceMetrics().fullBuildCount;
            const completionLatencies: number[] = [];
            const baseText = doc.getText();

            for (let i = 0; i < 25; i++) {
                doc.setText(baseText.replace('Given system is initialized', `Given system is initialized ${i}`));
                eventBus.publish({
                    type: 'textDocumentChanged',
                    event: {
                        document: doc,
                        contentChanges: [],
                        reason: undefined
                    }
                });
                const t0 = performance.now();
                const routed = await editorService.resolveRoutingForUri(doc.uri, undefined, {
                    overrideRootUri: pytestRootUri
                });
                assert.strictEqual(routed.decision, 'pytest-bdd');
                const items = await editorService.provideCompletions(
                    doc,
                    new vscode.Position(2, 10),
                    'given',
                    'system',
                    routed.snapshot
                );
                completionLatencies.push(performance.now() - t0);
                assert.ok(items.length >= 2, 'Completions must include root + leaf conftest steps');
            }

            const metricsAfterRapid = editorService.getPerformanceMetrics();
            assert.strictEqual(
                metricsAfterRapid.fullBuildCount,
                buildsBefore,
                'Typing in step lines must never trigger full project rebuilds'
            );
            assert.ok(
                metricsAfterRapid.incrementalFeatureEdits >= 25,
                `Expected >=25 incremental step edits, got ${metricsAfterRapid.incrementalFeatureEdits}`
            );
            assert.ok(
                metricsAfterRapid.scopeCacheHits >= 20,
                `Expected module visibility scope cache reuse during completions, got ${metricsAfterRapid.scopeCacheHits}`
            );
            const sortedLatencies = [...completionLatencies].sort((a, b) => a - b);
            const p95Ms = sortedLatencies[Math.floor((sortedLatencies.length - 1) * 0.95)];
            assert.ok(p95Ms < 50, `Completion p95 during rapid typing should stay <50ms, got ${p95Ms.toFixed(2)}ms`);

            // 3. Structural header edit (renaming Scenario:) DOES invalidate and re-bind cleanly while reusing AST cache for untouched features
            const astHitsBeforeHeaderEdit = editorService.getPerformanceMetrics().astCacheHits;
            doc.setText(baseText.replace('Scenario: Complete order 0', 'Scenario: Renamed order 0'));
            eventBus.publish({
                type: 'textDocumentChanged',
                event: { document: doc, contentChanges: [], reason: undefined }
            });
            await editorService.resolveRoutingForUri(doc.uri, undefined, { overrideRootUri: pytestRootUri });
            const metricsAfterHeaderEdit = editorService.getPerformanceMetrics();
            assert.strictEqual(
                metricsAfterHeaderEdit.fullBuildCount,
                buildsBefore + 1,
                'Scenario header edit must refresh binding graph'
            );
            assert.ok(
                metricsAfterHeaderEdit.astCacheHits - astHitsBeforeHeaderEdit >= 39,
                'Untouched sibling .feature files must reuse cached ASTs instead of re-parsing'
            );
        } finally {
            editorService.dispose();
            discovery.dispose();
            eventBus.dispose();
        }
    });

    test('Nested conftest.py invalidation isolates subtrees and Behave root edits never invalidate pytest-bdd snapshots', async () => {
        const baseDir = makeTempDir('gpt-nested-conftest-');
        const ws = createLargeMixedWorkspace(baseDir);

        const eventBus = new WorkspaceEventBus();
        const discovery = new PytestBddDiscoveryService();
        discovery.eventBus = eventBus;
        const editorService = new PytestBddEditorIntelligenceService(undefined, discovery, eventBus);

        try {
            const pytestRootUri = vscode.Uri.file(ws.pytestRoot);
            const behaveRootUri = vscode.Uri.file(ws.behaveRoot);
            const mixedFolders: vscode.WorkspaceFolder[] = [
                { uri: behaveRootUri, name: 'behave_root', index: 0 },
                { uri: pytestRootUri, name: 'pytest_root', index: 1 }
            ];
            await discovery.ensureIndexed(mixedFolders[1], undefined, mixedFolders);
            const initialRouting = await editorService.resolveRoutingForUri(
                vscode.Uri.file(ws.pytestFeaturePath),
                undefined,
                { overrideRootUri: pytestRootUri }
            );
            assert.strictEqual(initialRouting.decision, 'pytest-bdd');

            // 1. Behave step update in sibling Behave root must NOT invalidate pytest-bdd snapshot
            const buildsBeforeBehave = editorService.getPerformanceMetrics().fullBuildCount;
            eventBus.publish({
                type: 'stepDefinitionsUpdated',
                uri: vscode.Uri.file(ws.behaveStepPath)
            });
            await editorService.resolveRoutingForUri(vscode.Uri.file(ws.pytestFeaturePath), undefined, {
                overrideRootUri: pytestRootUri
            });
            assert.strictEqual(
                editorService.getPerformanceMetrics().fullBuildCount,
                buildsBeforeBehave,
                'Behave step update in separate root must not invalidate pytest-bdd snapshot'
            );

            // 2. Modifying nested leaf conftest.py invalidates ONLY its fixture subtree (never billing sibling module)
            const siblingCanonical = ResourceIdentity.getCanonicalUriString(vscode.Uri.file(ws.siblingModulePath));
            const leafInv = await discovery.handleFileUpsert(vscode.Uri.file(ws.leafConftestPath), 'change', mixedFolders);
            assert.ok(leafInv);
            assert.strictEqual(leafInv.scope, 'fixture_subtree');
            assert.ok(
                leafInv.invalidatedModuleUris.length === 10,
                `Expected 10 checkout modules invalidated under leaf conftest, got ${leafInv.invalidatedModuleUris.length}`
            );
            assert.ok(
                !leafInv.invalidatedModuleUris.includes(siblingCanonical),
                'Sibling tests/billing/test_billing.py must NOT be invalidated by leaf checkout/conftest.py change'
            );

            // 3. Modifying root conftest.py DOES include both checkout and billing subtrees
            const rootInv = await discovery.handleFileUpsert(vscode.Uri.file(ws.rootConftestPath), 'change', mixedFolders);
            assert.ok(rootInv);
            assert.strictEqual(rootInv.scope, 'fixture_subtree');
            assert.ok(
                rootInv.invalidatedModuleUris.includes(siblingCanonical),
                'Root conftest.py change must propagate to billing sibling module'
            );
            assert.strictEqual(rootInv.invalidatedModuleUris.length, 11);
        } finally {
            editorService.dispose();
            discovery.dispose();
            eventBus.dispose();
        }
    });

    test('Real committed Behave + pytest-bdd fixtures and failure paths (malformed edit + cancellation) stay consistent', async () => {
        const eventBus = new WorkspaceEventBus();
        const discovery = new PytestBddDiscoveryService();
        discovery.eventBus = eventBus;
        const editorService = new PytestBddEditorIntelligenceService(undefined, discovery, eventBus);

        try {
            // 1. Committed fixtures route cleanly and stay isolated
            const behaveRootUri = vscode.Uri.file(BEHAVE_FIXTURE_ROOT);
            const pytestRootUri = vscode.Uri.file(PYTEST_BDD_FIXTURE_ROOT);

            const behaveRouting = await editorService.resolveRoutingForUri(
                vscode.Uri.file(path.join(BEHAVE_FIXTURE_ROOT, 'features', 'core_parity.feature')),
                undefined,
                { overrideRootUri: behaveRootUri }
            );
            assert.strictEqual(behaveRouting.decision, 'behave');

            const pytestFeature = path.join(PYTEST_BDD_FIXTURE_ROOT, 'features', 'core_parity.feature');
            const pytestRouting = await editorService.resolveRoutingForUri(
                vscode.Uri.file(pytestFeature),
                undefined,
                { overrideRootUri: pytestRootUri }
            );
            assert.strictEqual(pytestRouting.decision, 'pytest-bdd');

            // 2. Malformed Gherkin while typing does not throw or corrupt completions
            const malformedDoc = createMockTextDocument(
                pytestFeature,
                'Feature: Broken\n  Scenario: Incomplete\n    Given |\n      | unclosed\n'
            );
            const completions = await editorService.provideCompletions(
                malformedDoc,
                new vscode.Position(2, 10),
                'given',
                '',
                pytestRouting.snapshot
            );
            assert.ok(Array.isArray(completions), 'Malformed feature buffer must degrade cleanly to completion array');

            // 3. Pre-cancelled token aborts getOrBuildSnapshot immediately without poisoning cache
            editorService.invalidateAll();
            const cts = new vscode.CancellationTokenSource();
            cts.cancel();
            const cancelledSnap = await editorService.getOrBuildSnapshot(pytestRootUri, 'auto', cts.token);
            cts.dispose();
            assert.strictEqual(cancelledSnap, undefined);

            const recoveredSnap = await editorService.getOrBuildSnapshot(pytestRootUri, 'auto');
            assert.ok(recoveredSnap && recoveredSnap.hasPytestBddEvidence, 'Cache must recover cleanly after cancelled build');
        } finally {
            editorService.dispose();
            discovery.dispose();
            eventBus.dispose();
        }
    });
});
