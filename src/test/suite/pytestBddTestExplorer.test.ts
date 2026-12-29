import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { registerProductionCommands } from '../../activation/commands';
import { ConfigurationService } from '../../configuration';
import { GherkinTestController, getCanonicalId } from '../../testController';
import { ExecutionAdapter, ExecutionAdapterRegistry } from '../../executionInspector/adapter';
import { createDefaultCapabilities } from '../../executionInspector/models';
import { PYTEST_BDD_EXECUTION_CAPABILITIES } from '../../executionInspector/pytestOutcomes';
import { PytestBddEditorIntelligenceService } from '../../frameworks/pytestBddEditorService';
import { normalizePytestBddCollectionPayload } from '../../frameworks/pytestBddCollection';
import {
    classifyPytestBddFeatureForTree,
    classifyPytestBddScenarioOrExampleForTree,
    createAmbiguousItemMetadata
} from '../../frameworks/testExplorerMetadata';

const REPO_ROOT = path.resolve(__dirname, '../../../');
const BEHAVE_HELLO_PATH = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'behave', 'features', 'hello.feature');
const PYTEST_BDD_ROOT = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'pytest_bdd_project');
const PYTEST_CORE_FEATURE = path.join(PYTEST_BDD_ROOT, 'features', 'core_parity.feature');
const PYTEST_OUTLINES_FEATURE = path.join(PYTEST_BDD_ROOT, 'features', 'outlines_and_duplicates.feature');

suite('Framework-Aware Native Test Explorer Integration', () => {
    const tempDirs: string[] = [];
    const disposables: vscode.Disposable[] = [];

    function makeTempProject(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    function writeFile(root: string, rel: string, content: string): string {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
        return full;
    }

    function createMockContext(): vscode.ExtensionContext {
        return {
            subscriptions: []
        } as unknown as vscode.ExtensionContext;
    }

    function createConfigService(): ConfigurationService {
        const diag = vscode.languages.createDiagnosticCollection('pytest-bdd-test-explorer-test');
        disposables.push(diag);
        return new ConfigurationService(diag, { async load() { return null; } });
    }

    function createTrackingAdapter(
        id: string,
        frameworkKey: string,
        displayName: string,
        calls: Array<{ adapterId: string; uri: string; line?: number }>,
        capabilities = createDefaultCapabilities({ debugging: frameworkKey === 'behave' })
    ): ExecutionAdapter {
        return {
            id,
            frameworkKey,
            displayName,
            capabilities,
            async runTarget(ctx) {
                calls.push({ adapterId: id, uri: ctx.targetUri.toString(), line: ctx.targetLine });
                return { exitCode: 0, executionEventsEmitted: 1 };
            },
            ...(capabilities.debugging
                ? {
                      async debugTarget(ctx) {
                          calls.push({ adapterId: `${id}:debug`, uri: ctx.targetUri.toString(), line: ctx.targetLine });
                          return { exitCode: 0, executionEventsEmitted: 1 };
                      }
                  }
                : {})
        };
    }

    function collectAllItems(controller: GherkinTestController): vscode.TestItem[] {
        const out: vscode.TestItem[] = [];
        const raw = (controller as any).controller as vscode.TestController;
        const visit = (item: vscode.TestItem) => {
            out.push(item);
            item.children.forEach(visit);
        };
        raw.items.forEach(visit);
        return out;
    }

    teardown(() => {
        while (disposables.length > 0) {
            disposables.pop()?.dispose();
        }
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            try {
                fs.rmSync(dir, { recursive: true, force: true });
            } catch {
                // Ignore transient Windows cleanup locks
            }
        }
    });

    test('reuses one TestController for mixed Behave and pytest-bdd fixtures, preserves Behave hierarchy, and blocks uncollected pytest-bdd runs', async () => {
        const calls: Array<{ adapterId: string; uri: string; line?: number }> = [];
        const behaveAdapter = createTrackingAdapter('behave', 'behave', 'Python Behave', calls);
        const registry = new ExecutionAdapterRegistry(behaveAdapter);
        const editorService = new PytestBddEditorIntelligenceService();
        disposables.push(editorService);

        const ctx = createMockContext();
        const configService = createConfigService();
        const controller = new GherkinTestController(
            ctx,
            configService,
            `gherkin-tests-mixed-${Date.now()}`,
            undefined,
            registry,
            editorService
        );
        disposables.push(controller);

        const behaveUri = vscode.Uri.file(BEHAVE_HELLO_PATH);
        const pytestUri = vscode.Uri.file(PYTEST_CORE_FEATURE);

        await controller.indexFeatureFile(behaveUri);
        await controller.indexFeatureFile(pytestUri);

        const items = collectAllItems(controller);
        const behaveFileItem = items.find(i => i.id === getCanonicalId(behaveUri));
        const pytestFileItem = items.find(i => i.id === getCanonicalId(pytestUri));
        assert.ok(behaveFileItem, 'Behave feature file must be indexed');
        assert.ok(pytestFileItem, 'pytest-bdd feature file must be indexed');

        // 1. Behave hierarchy & descriptions are 100% preserved
        assert.strictEqual(behaveFileItem.description, 'hello.feature');
        const behaveFeatureItem = items.find(i => i.id === `${getCanonicalId(behaveUri)}#feature`);
        assert.strictEqual(behaveFeatureItem?.description, 'Feature');
        const behaveScenarioItem = items.find(i => i.id.startsWith(`${getCanonicalId(behaveUri)}#scenario:`));
        assert.strictEqual(behaveScenarioItem?.description, 'Scenario');
        assert.strictEqual(controller.getTestItemFrameworkMetadata(behaveScenarioItem!)?.frameworkId, 'behave');
        assert.strictEqual(controller.getTestItemFrameworkMetadata(behaveScenarioItem!)?.runnable, true);

        // 2. pytest-bdd static nodes show framework + binding + uncollected state and preserve source ranges
        assert.ok(pytestFileItem.description?.includes('pytest-bdd'));
        assert.ok(pytestFileItem.description?.includes('uncollected'));
        assert.ok(pytestFileItem.description?.includes('test_core_parity.py'));
        const pytestScenarioItem = items.find(
            i =>
                i.id.startsWith(`${getCanonicalId(pytestUri)}#scenario:`) &&
                i.label.includes('Literal braces')
        );
        assert.ok(pytestScenarioItem && pytestScenarioItem.range, 'pytest-bdd scenario must retain exact source range');
        const pytestMeta = controller.getTestItemFrameworkMetadata(pytestScenarioItem);
        assert.ok(pytestMeta);
        assert.strictEqual(pytestMeta.frameworkId, 'pytest-bdd');
        assert.strictEqual(pytestMeta.state, 'static_uncollected');
        assert.strictEqual(pytestMeta.runnable, false);
        assert.ok(pytestMeta.bindingModuleRelativePaths.some(p => p.endsWith('test_core_parity.py')));

        // 3. Attempting to run an uncollected pytest-bdd scenario refuses cleanly without falling back to Behave
        const uncollectedRun = await controller.rerunTarget(pytestUri, pytestScenarioItem.range.start.line + 1);
        assert.strictEqual(uncollectedRun.executed, false);
        assert.ok(uncollectedRun.reason?.includes('collected'));
        assert.strictEqual(calls.length, 0, 'Uncollected pytest-bdd target must NEVER fall back to Behave');

        // 4. Behave scenario in the same shared controller executes normally through Behave
        const behaveRun = await controller.rerunTarget(behaveUri, behaveScenarioItem!.range!.start.line + 1);
        assert.strictEqual(behaveRun.executed, true);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].adapterId, 'behave');
    });

    test('transitions pytest-bdd nodes to collected state on report, excludes ordinary pytest tests, and gates debug/run by capability', async () => {
        const calls: Array<{ adapterId: string; uri: string; line?: number }> = [];
        const behaveAdapter = createTrackingAdapter('behave', 'behave', 'Python Behave', calls);
        const registry = new ExecutionAdapterRegistry(behaveAdapter);
        const editorService = new PytestBddEditorIntelligenceService();
        disposables.push(editorService);

        const controller = new GherkinTestController(
            createMockContext(),
            createConfigService(),
            `gherkin-tests-collected-${Date.now()}`,
            undefined,
            registry,
            editorService
        );
        disposables.push(controller);

        const coreUri = vscode.Uri.file(PYTEST_CORE_FEATURE);
        const outlineUri = vscode.Uri.file(PYTEST_OUTLINES_FEATURE);
        await controller.indexFeatureFile(coreUri);
        await controller.indexFeatureFile(outlineUri);

        // Locate exact 1-based line numbers in the real fixtures
        const coreLines = fs.readFileSync(PYTEST_CORE_FEATURE, 'utf8').split(/\r?\n/);
        const literalLine1 = coreLines.findIndex(l => l.includes('Scenario: Literal braces')) + 1;
        const outlineLines = fs.readFileSync(PYTEST_OUTLINES_FEATURE, 'utf8').split(/\r?\n/);
        const outlineLine1 = outlineLines.findIndex(l => l.includes('Scenario Outline:')) + 1;

        const normalized = normalizePytestBddCollectionPayload(
            {
                schemaVersion: 1,
                exitStatus: 0,
                rootPath: PYTEST_BDD_ROOT,
                ordinaryPytestItemCount: 2,
                deselectedBddCount: 0,
                deselectedOrdinaryCount: 0,
                bddItems: [
                    {
                        nodeid: 'tests/test_core_parity.py::test_literal_braces_parse_cfparse_and_re',
                        modulePath: path.join(PYTEST_BDD_ROOT, 'tests', 'test_core_parity.py'),
                        moduleRelPath: 'tests/test_core_parity.py',
                        functionName: 'test_literal_braces_parse_cfparse_and_re',
                        functionLine: 4,
                        featurePath: PYTEST_CORE_FEATURE,
                        scenarioName: 'Literal braces, parse, cfparse, and re parsers all match deterministically',
                        scenarioLine: literalLine1,
                        isOutline: false,
                        callspecId: 'root-case'
                    },
                    {
                        nodeid: 'tests/test_core_parity.py::test_outline[alpha-10-20]',
                        modulePath: path.join(PYTEST_BDD_ROOT, 'tests', 'test_core_parity.py'),
                        moduleRelPath: 'tests/test_core_parity.py',
                        functionName: 'test_outline',
                        functionLine: 4,
                        featurePath: PYTEST_OUTLINES_FEATURE,
                        scenarioName: outlineLines[outlineLine1 - 1].replace(/^.*Scenario Outline:\s*/i, '').trim(),
                        scenarioLine: outlineLine1,
                        isOutline: true,
                        callspecId: 'alpha-10-20',
                        exampleParams: { label: 'alpha', quota: '10', limit: '20' }
                    }
                ]
            },
            {
                projectRootPath: PYTEST_BDD_ROOT,
                projectRootCanonicalUri: vscode.Uri.file(PYTEST_BDD_ROOT).toString()
            }
        );
        assert.strictEqual(normalized.ok, true);
        if (!normalized.ok) {
            return;
        }

        await controller.applyPytestBddCollectionReport(vscode.Uri.file(PYTEST_BDD_ROOT), normalized.report);

        const items = collectAllItems(controller);
        // Ordinary pytest tests owned by Python extension must NEVER appear in our TestController
        assert.ok(
            items.every(i => !i.id.includes('test_ordinary_sentinel')),
            'Ordinary pytest sentinel must never be duplicated in GherkinTestController'
        );

        const literalItem = items.find(i => i.id === `${getCanonicalId(coreUri)}#scenario:${literalLine1}`);
        assert.ok(literalItem);
        const litMeta = controller.getTestItemFrameworkMetadata(literalItem);
        assert.ok(litMeta);
        assert.strictEqual(litMeta.state, 'collected');
        assert.strictEqual(litMeta.runnable, true);
        assert.deepStrictEqual(litMeta.collectedNodeIds, [
            'tests/test_core_parity.py::test_literal_braces_parse_cfparse_and_re'
        ]);
        assert.ok(literalItem.description?.includes('[root-case]'));

        // 1. Debug is refused cleanly by capability gate (no Behave fallback!)
        const debugAttempt = await controller.debugTarget(coreUri, literalLine1);
        assert.strictEqual(debugAttempt.executed, false);
        assert.ok(debugAttempt.reason?.toLowerCase().includes('debugging is not supported for pytest-bdd'));
        assert.strictEqual(calls.length, 0);

        // 2. Run without a registered pytest-bdd adapter refuses cleanly (NEVER falls back to Behave!)
        const runWithoutAdapter = await controller.rerunTarget(coreUri, literalLine1);
        assert.strictEqual(runWithoutAdapter.executed, false);
        assert.ok(runWithoutAdapter.reason?.includes('Refusing to fall back to Behave'));
        assert.strictEqual(calls.length, 0);

        // 3. Once a pytest-bdd adapter IS registered, Run routes strictly to pytest-bdd (zero Behave calls!)
        const pytestAdapter = createTrackingAdapter(
            'pytest-bdd',
            'pytest-bdd',
            'pytest-bdd',
            calls,
            PYTEST_BDD_EXECUTION_CAPABILITIES
        );
        const regDisp = registry.register(pytestAdapter);
        disposables.push(regDisp);

        const runWithAdapter = await controller.rerunTarget(coreUri, literalLine1);
        assert.strictEqual(runWithAdapter.executed, true);
        assert.strictEqual(calls.length, 1);
        assert.strictEqual(calls[0].adapterId, 'pytest-bdd');
    });

    test('distinguishes unbound features, ambiguous roots, collection errors, and isolates root removal', async () => {
        const calls: Array<{ adapterId: string; uri: string; line?: number }> = [];
        const behaveAdapter = createTrackingAdapter('behave', 'behave', 'Python Behave', calls);
        const registry = new ExecutionAdapterRegistry(behaveAdapter);
        const editorService = new PytestBddEditorIntelligenceService();
        disposables.push(editorService);

        const controller = new GherkinTestController(
            createMockContext(),
            createConfigService(),
            `gherkin-tests-edge-${Date.now()}`,
            undefined,
            registry,
            editorService
        );
        disposables.push(controller);

        // 1. Unbound pytest-bdd feature
        const pytestRoot = makeTempProject('gherkin-te-unbound-');
        writeFile(pytestRoot, 'pyproject.toml', '[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n');
        writeFile(pytestRoot, 'tests/test_other.py', 'from pytest_bdd import given\n@given("x")\ndef x(): pass\n');
        const unboundFeature = writeFile(
            pytestRoot,
            'features/orphan.feature',
            'Feature: Orphan\n  Scenario: Never bound\n    Given something\n'
        );
        const unboundUri = vscode.Uri.file(unboundFeature);
        const snap = await editorService.getOrBuildSnapshot(vscode.Uri.file(pytestRoot), 'pytest-bdd');
        assert.ok(snap);

        // Verify pure unbound classification (feature + scenario)
        const unboundFeatureCls = classifyPytestBddFeatureForTree({
            fileName: 'orphan.feature',
            featureCanonicalUri: unboundUri.toString(),
            projectRootCanonicalUri: vscode.Uri.file(pytestRoot).toString(),
            bindingGraph: snap.bindingGraph
        });
        assert.strictEqual(unboundFeatureCls.metadata.state, 'unbound');
        assert.strictEqual(unboundFeatureCls.metadata.runnable, false);
        assert.ok(unboundFeatureCls.fileDescription.includes('unbound'));

        const unboundScenarioCls = classifyPytestBddScenarioOrExampleForTree({
            kind: 'scenario',
            featureCanonicalUri: unboundUri.toString(),
            projectRootCanonicalUri: vscode.Uri.file(pytestRoot).toString(),
            scenarioName: 'Never bound',
            scenarioLine: 2,
            scenarioOrdinal: 0,
            bindingGraph: snap.bindingGraph
        });
        assert.strictEqual(unboundScenarioCls.metadata.state, 'unbound');
        assert.strictEqual(unboundScenarioCls.metadata.runnable, false);

        // Verify ambiguous ownership classification refuses execution cleanly
        const ambMeta = createAmbiguousItemMetadata(
            ['behave', 'pytest-bdd'],
            'Set gherkinPowerTools.framework explicitly.'
        );
        assert.strictEqual(ambMeta.frameworkId, 'ambiguous');
        assert.strictEqual(ambMeta.runnable, false);
        assert.ok(ambMeta.nonRunnableReason?.includes('ambiguous'));

        // Verify collection_error classification surfaces errorMessage
        const errReport = normalizePytestBddCollectionPayload(
            {
                schemaVersion: 1,
                exitStatus: 2,
                rootPath: pytestRoot,
                ordinaryPytestItemCount: 0,
                deselectedBddCount: 0,
                deselectedOrdinaryCount: 0,
                bddItems: [],
                collectionErrors: [
                    { nodeid: 'tests/conftest.py', message: 'SyntaxError: invalid conftest syntax' }
                ]
            },
            {
                projectRootPath: pytestRoot,
                projectRootCanonicalUri: vscode.Uri.file(pytestRoot).toString()
            }
        );
        assert.strictEqual(errReport.ok, true);
        if (errReport.ok) {
            const errCls = classifyPytestBddFeatureForTree({
                fileName: 'orphan.feature',
                featureCanonicalUri: unboundUri.toString(),
                projectRootCanonicalUri: vscode.Uri.file(pytestRoot).toString(),
                bindingGraph: snap.bindingGraph,
                collectionReport: errReport.report
            });
            assert.strictEqual(errCls.metadata.state, 'collection_error');
            assert.strictEqual(errCls.metadata.runnable, false);
            assert.ok(errCls.errorMessage?.includes('invalid conftest syntax'));
        }

        // Verify multi-root removal isolates Behave root from pytest-bdd root
        const behaveUri = vscode.Uri.file(BEHAVE_HELLO_PATH);
        const pytestCoreUri = vscode.Uri.file(PYTEST_CORE_FEATURE);
        await controller.indexFeatureFile(behaveUri);
        await controller.indexFeatureFile(pytestCoreUri);

        controller.removeUnderRoot(vscode.Uri.file(PYTEST_BDD_ROOT));
        const remaining = collectAllItems(controller);
        assert.ok(remaining.some(i => i.id === getCanonicalId(behaveUri)), 'Behave root must remain intact');
        assert.ok(!remaining.some(i => i.id === getCanonicalId(pytestCoreUri)), 'Removed pytest-bdd root must be purged');
        assert.strictEqual(controller.getTestItemFrameworkMetadata(getCanonicalId(pytestCoreUri)), undefined);
    });

    test('editor and palette execution commands route pytest-bdd and ambiguous features through TestController without falling back to Behave', async () => {
        const registered = new Map<string, (...args: any[]) => any>();
        const origRegister = vscode.commands.registerCommand;
        const origExecuteTask = vscode.tasks.executeTask;
        const origStartDebugging = vscode.debug.startDebugging;
        const origWarn = vscode.window.showWarningMessage;

        let behaveTaskLaunched = false;
        let behaveDebugLaunched = false;
        const routedCalls: Array<{ mode: 'run' | 'debug'; uri: string; line?: number }> = [];
        const warnings: string[] = [];

        (vscode.commands as any).registerCommand = (id: string, cb: (...args: any[]) => any) => {
            registered.set(id, cb);
            return { dispose: () => registered.delete(id) };
        };
        (vscode.tasks as any).executeTask = async () => {
            behaveTaskLaunched = true;
            throw new Error('must not launch Behave task for pytest-bdd');
        };
        (vscode.debug as any).startDebugging = async () => {
            behaveDebugLaunched = true;
            return false;
        };
        (vscode.window as any).showWarningMessage = async (msg: string) => {
            warnings.push(msg);
            return undefined;
        };

        const mockConfigService = {
            getConfiguration: () => ({ framework: 'pytest-bdd', behave: { additionalArguments: [] }, pytest: { additionalArguments: [] } })
        } as unknown as ConfigurationService;
        const mockTestController = {
            rerunTarget: async (uri: vscode.Uri, line?: number) => {
                routedCalls.push({ mode: 'run', uri: uri.toString(), line });
                return { executed: true };
            },
            debugTarget: async (uri: vscode.Uri, line?: number) => {
                routedCalls.push({ mode: 'debug', uri: uri.toString(), line });
                return { executed: true };
            }
        } as unknown as GherkinTestController;

        const cmdDisposables = registerProductionCommands({
            configService: mockConfigService,
            refactoringService: {} as any,
            symbolCache: {} as any,
            eventBus: {} as any,
            testController: mockTestController
        });
        try {
            const featUri = vscode.Uri.file(PYTEST_CORE_FEATURE);
            await registered.get('gherkinPowerTools.runFeature')!(featUri);
            await registered.get('gherkinPowerTools.runScenario')!(featUri, 13);
            await registered.get('gherkinPowerTools.debugFeature')!(featUri);
            await registered.get('gherkinPowerTools.debugScenario')!(featUri, 13);

            assert.strictEqual(behaveTaskLaunched, false, 'pytest-bdd runFeature/runScenario must never fall back to Behave task');
            assert.strictEqual(behaveDebugLaunched, false, 'pytest-bdd debugFeature/debugScenario must never fall back to debugBehave');
            assert.strictEqual(routedCalls.length, 4, 'All 4 editor execution commands must route through TestController');
            assert.strictEqual(routedCalls[0].mode, 'run');
            assert.strictEqual(routedCalls[0].line, undefined);
            assert.strictEqual(routedCalls[1].mode, 'run');
            assert.strictEqual(routedCalls[1].line, 13);
            assert.strictEqual(routedCalls[2].mode, 'debug');
            assert.strictEqual(routedCalls[2].line, undefined);
            assert.strictEqual(routedCalls[3].mode, 'debug');
            assert.strictEqual(routedCalls[3].line, 13);
            assert.strictEqual(warnings.length, 0);
        } finally {
            cmdDisposables.forEach(d => d.dispose());
            (vscode.commands as any).registerCommand = origRegister;
            (vscode.tasks as any).executeTask = origExecuteTask;
            (vscode.debug as any).startDebugging = origStartDebugging;
            (vscode.window as any).showWarningMessage = origWarn;
        }
    });
});
