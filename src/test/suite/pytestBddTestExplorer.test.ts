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
import {
    collectPytestBddScenarios,
    normalizePytestBddCollectionPayload
} from '../../frameworks/pytestBddCollection';
import { buildPytestBddBindingGraph } from '../../frameworks/pytestBddBindings';
import {
    classifyPytestBddFeatureForTree,
    classifyPytestBddScenarioOrExampleForTree,
    createAmbiguousItemMetadata
} from '../../frameworks/testExplorerMetadata';
import { ensureLocalPytestAvailable, probeLocalPytest } from './helpers/pytestProbe';

const REPO_ROOT = path.resolve(__dirname, '../../../');
const BEHAVE_HELLO_PATH = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'behave', 'features', 'hello.feature');
const PYTEST_BDD_ROOT = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'pytest_bdd_project');
const PYTEST_CORE_FEATURE = path.join(PYTEST_BDD_ROOT, 'features', 'core_parity.feature');
const PYTEST_NESTED_FEATURE = path.join(PYTEST_BDD_ROOT, 'features', 'nested_scope.feature');
const PYTEST_OUTLINES_FEATURE = path.join(PYTEST_BDD_ROOT, 'features', 'outlines_and_duplicates.feature');

suite('Framework-Aware Native Test Explorer Integration', () => {
    const tempDirs: string[] = [];
    const disposables: vscode.Disposable[] = [];
    const localProbe = probeLocalPytest();

    function makeTempProject(prefix: string): string {
        const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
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

    test('separates pytest-bdd wrapper locations from verified user binding locations across @scenario and scenarios() under an external venv', async function () {
        this.timeout(25_000);
        if (!ensureLocalPytestAvailable(localProbe, { requirePytestBdd: true, context: 'pytestBddTestExplorer wrapper separation' })) {
            return;
        }

        const result = await collectPytestBddScenarios({
            trusted: true,
            trigger: 'test_refresh',
            projectRootPath: PYTEST_BDD_ROOT,
            projectRootUri: vscode.Uri.file(PYTEST_BDD_ROOT),
            explicitInterpreter: localProbe.pythonExe,
            allowPathFallback: false,
            isWorkspaceTrustedOverride: true
        });
        assert.strictEqual(result.ok, true, `Expected collection to succeed: ${result.message}`);
        assert.ok(result.report, 'Expected collection report');
        const report = result.report!;

        // 1. @scenario fixture (`tests/nested/test_nested_scope.py::test_nested_conftest_override`)
        const nestedItem = report.items.find(
            i => i.nodeid === 'tests/nested/test_nested_scope.py::test_nested_conftest_override'
        );
        assert.ok(nestedItem, 'Expected test_nested_conftest_override in collected items');
        assert.strictEqual(
            nestedItem.moduleRelPath,
            'tests/nested/test_nested_scope.py',
            `moduleRelPath must come from the user module, not pytest-bdd wrapper (got ${nestedItem.moduleRelPath})`
        );
        assert.ok(
            !nestedItem.moduleRelPath.includes('site-packages') && !nestedItem.moduleRelPath.includes('pytest_bdd'),
            'moduleRelPath must never point into site-packages/pytest_bdd'
        );
        assert.ok(nestedItem.modulePath, 'modulePath must be populated');
        const nestedSourceLines = fs.readFileSync(nestedItem.modulePath!, 'utf8').split(/\r?\n/);
        assert.ok(
            nestedItem.functionLine !== undefined &&
                nestedItem.functionLine >= 1 &&
                nestedItem.functionLine <= nestedSourceLines.length,
            `Expected verified functionLine within test_nested_scope.py (1..${nestedSourceLines.length}), got ${String(nestedItem.functionLine)}`
        );
        const nestedWindow = nestedSourceLines
            .slice(Math.max(0, nestedItem.functionLine! - 1), Math.min(nestedSourceLines.length, nestedItem.functionLine! + 2))
            .join('\n');
        assert.ok(
            nestedWindow.includes('test_nested_conftest_override') || nestedWindow.includes('@scenario'),
            `Expected proposed line ${nestedItem.functionLine} in test_nested_scope.py to belong to test_nested_conftest_override, got:\n${nestedWindow}`
        );
        assert.strictEqual(nestedItem.bindingLocationKind, 'user_function');
        assert.strictEqual(nestedItem.bindingIdentity?.sourceLine, nestedItem.functionLine);
        assert.ok(
            nestedItem.wrapperPath && nestedItem.wrapperPath.replace(/\\/g, '/').includes('pytest_bdd/scenario.py'),
            `Expected internal pytest-bdd wrapperPath diagnostic, got: ${String(nestedItem.wrapperPath)}`
        );
        assert.ok(
            typeof nestedItem.wrapperLine === 'number' && nestedItem.wrapperLine > nestedSourceLines.length,
            `Expected wrapperLine to remain separated in diagnostics (got ${String(nestedItem.wrapperLine)})`
        );

        // 2. scenarios() fixture (`tests/test_core_parity.py`)
        const coreItem = report.items.find(
            i => i.nodeid === 'tests/test_core_parity.py::test_literal_braces_parse_cfparse_and_re_parsers_all_match_deterministically'
        );
        assert.ok(coreItem, 'Expected scenarios()-bound test in test_core_parity.py');
        assert.strictEqual(
            coreItem.moduleRelPath,
            'tests/test_core_parity.py',
            `moduleRelPath for scenarios() must come from user module (got ${coreItem.moduleRelPath})`
        );
        assert.ok(coreItem.modulePath, 'modulePath must be populated for scenarios() item');
        const coreSourceLines = fs.readFileSync(coreItem.modulePath!, 'utf8').split(/\r?\n/);
        assert.strictEqual(coreItem.bindingLocationKind, 'scenarios_call');
        assert.ok(
            coreItem.functionLine !== undefined &&
                coreItem.functionLine >= 1 &&
                coreItem.functionLine <= coreSourceLines.length,
            `Proposed scenarios() line ${String(coreItem.functionLine)} must exist in test_core_parity.py (1..${coreSourceLines.length})`
        );
        assert.ok(
            coreSourceLines[coreItem.functionLine! - 1].includes('scenarios('),
            `Proposed scenarios() line ${coreItem.functionLine} must point to scenarios() call, got: ${coreSourceLines[coreItem.functionLine! - 1]}`
        );
        assert.ok(
            coreItem.wrapperPath && coreItem.wrapperPath.replace(/\\/g, '/').includes('pytest_bdd/scenario.py'),
            `Expected separated wrapperPath diagnostic for scenarios() item, got: ${String(coreItem.wrapperPath)}`
        );

        // 3. When static metadata is unavailable (empty binding graph), Test Explorer labels and
        // navigation locations must point to the user project modules, NEVER to site-packages/pytest_bdd/scenario.py.
        const emptyGraph = buildPytestBddBindingGraph({
            projectRootUri: vscode.Uri.file(PYTEST_BDD_ROOT).toString(),
            features: [],
            modules: []
        });
        const nestedFeatureCls = classifyPytestBddFeatureForTree({
            fileName: 'nested_scope.feature',
            featureCanonicalUri: vscode.Uri.file(PYTEST_NESTED_FEATURE).toString(),
            projectRootCanonicalUri: vscode.Uri.file(PYTEST_BDD_ROOT).toString(),
            bindingGraph: emptyGraph,
            collectionReport: report
        });
        assert.ok(
            nestedFeatureCls.fileDescription.includes('test_nested_scope.py'),
            `Expected fileDescription to reference test_nested_scope.py, got: ${nestedFeatureCls.fileDescription}`
        );
        assert.ok(
            !nestedFeatureCls.fileDescription.includes('scenario.py'),
            `fileDescription must never leak internal pytest-bdd scenario.py: ${nestedFeatureCls.fileDescription}`
        );
        assert.deepStrictEqual(nestedFeatureCls.metadata.bindingModuleRelativePaths, [
            'tests/nested/test_nested_scope.py'
        ]);

        const nestedScenarioCls = classifyPytestBddScenarioOrExampleForTree({
            kind: 'scenario',
            featureCanonicalUri: vscode.Uri.file(PYTEST_NESTED_FEATURE).toString(),
            projectRootCanonicalUri: vscode.Uri.file(PYTEST_BDD_ROOT).toString(),
            scenarioName: nestedItem.scenarioName!,
            scenarioLine: nestedItem.scenarioLine!,
            scenarioOrdinal: 0,
            bindingGraph: emptyGraph,
            collectionReport: report
        });
        assert.ok(
            nestedScenarioCls.description.includes('test_nested_scope.py'),
            `Expected scenario description to reference test_nested_scope.py, got: ${nestedScenarioCls.description}`
        );
        assert.ok(
            !nestedScenarioCls.description.includes('scenario.py'),
            `Scenario description must never leak internal pytest-bdd scenario.py: ${nestedScenarioCls.description}`
        );
        assert.strictEqual(nestedScenarioCls.metadata.bindingLocations?.length, 1);
        const nestedLoc = nestedScenarioCls.metadata.bindingLocations![0];
        assert.strictEqual(nestedLoc.source, 'collected');
        assert.strictEqual(nestedLoc.kind, 'user_function');
        assert.strictEqual(nestedLoc.moduleRelativePath, 'tests/nested/test_nested_scope.py');
        assert.strictEqual(nestedLoc.line, nestedItem.functionLine);
        assert.strictEqual(nestedLoc.lineUnavailable, undefined);

        const coreScenarioCls = classifyPytestBddScenarioOrExampleForTree({
            kind: 'scenario',
            featureCanonicalUri: vscode.Uri.file(PYTEST_CORE_FEATURE).toString(),
            projectRootCanonicalUri: vscode.Uri.file(PYTEST_BDD_ROOT).toString(),
            scenarioName: coreItem.scenarioName!,
            scenarioLine: coreItem.scenarioLine!,
            scenarioOrdinal: 0,
            bindingGraph: emptyGraph,
            collectionReport: report
        });
        assert.ok(coreScenarioCls.description.includes('test_core_parity.py'));
        assert.ok(!coreScenarioCls.description.includes('scenario.py'));
        assert.strictEqual(coreScenarioCls.metadata.bindingLocations?.length, 1);
        assert.strictEqual(coreScenarioCls.metadata.bindingLocations![0].kind, 'scenarios_call');
        assert.strictEqual(coreScenarioCls.metadata.bindingLocations![0].line, coreItem.functionLine);
    });

    test('handles dynamic @scenario, single dynamic scenarios(), and ambiguous multi-scenarios() bindings without cross-origin file/line leaks', async function () {
        this.timeout(25_000);
        if (!ensureLocalPytestAvailable(localProbe, { requirePytestBdd: true, context: 'pytestBddTestExplorer dynamic bindings' })) {
            return;
        }

        const root = makeTempProject('gherkin-te-dyn-loc-');
        writeFile(root, 'pyproject.toml', '[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n');
        const featAlpha = writeFile(
            root,
            'features/alpha.feature',
            'Feature: Alpha\n  Scenario: Alpha dynamic scenario\n    Given alpha step\n'
        );
        const featBeta = writeFile(
            root,
            'features/beta.feature',
            'Feature: Beta\n  Scenario: Beta single bulk\n    Given beta step\n'
        );
        const featGamma = writeFile(
            root,
            'features/gamma.feature',
            'Feature: Gamma\n  Scenario: Gamma first bulk\n    Given gamma step\n'
        );
        const featDelta = writeFile(
            root,
            'features/delta.feature',
            'Feature: Delta\n  Scenario: Delta second bulk\n    Given delta step\n'
        );

        const modDynScenario = writeFile(
            root,
            'tests/test_dynamic_scenario.py',
            [
                'from pytest_bdd import given, scenario',
                '',
                'FEAT_NAME = "alpha.feature"',
                'SCEN_NAME = "Alpha dynamic scenario"',
                '',
                '@scenario(FEAT_NAME, SCEN_NAME)',
                'def test_alpha_dynamic():',
                '    pass',
                '',
                '@given("alpha step")',
                'def step_alpha():',
                '    pass',
                ''
            ].join('\n')
        );
        const modSingleBulk = writeFile(
            root,
            'tests/test_dynamic_single_bulk.py',
            [
                'from pytest_bdd import given, scenarios',
                '',
                'TARGET_FEATURE = "beta.feature"',
                '',
                'scenarios(TARGET_FEATURE)',
                '',
                '@given("beta step")',
                'def step_beta():',
                '    pass',
                ''
            ].join('\n')
        );
        writeFile(
            root,
            'tests/test_dynamic_multi_bulk.py',
            [
                'from pytest_bdd import given, scenarios',
                '',
                'FIRST_TARGET = "gamma.feature"',
                'SECOND_TARGET = "delta.feature"',
                '',
                'scenarios(FIRST_TARGET)',
                'scenarios(SECOND_TARGET)',
                '',
                '@given("gamma step")',
                'def step_gamma():',
                '    pass',
                '',
                '@given("delta step")',
                'def step_delta():',
                '    pass',
                ''
            ].join('\n')
        );

        const result = await collectPytestBddScenarios({
            trusted: true,
            trigger: 'test_refresh',
            projectRootPath: root,
            projectRootUri: vscode.Uri.file(root),
            explicitInterpreter: localProbe.pythonExe,
            allowPathFallback: false,
            isWorkspaceTrustedOverride: true
        });
        assert.strictEqual(result.ok, true, `Dynamic collection failed: ${result.message}`);
        assert.ok(result.report);
        const report = result.report!;
        const rootUri = vscode.Uri.file(root).toString();
        const emptyGraph = buildPytestBddBindingGraph({
            projectRootUri: rootUri,
            features: [],
            modules: []
        });

        // 1. Dynamic @scenario: verified user function line inside test_dynamic_scenario.py
        const alphaItem = report.items.find(i => i.nodeid === 'tests/test_dynamic_scenario.py::test_alpha_dynamic');
        assert.ok(alphaItem, 'Expected dynamic @scenario item');
        assert.strictEqual(alphaItem.moduleRelPath, 'tests/test_dynamic_scenario.py');
        assert.strictEqual(alphaItem.bindingLocationKind, 'user_function');
        const alphaLines = fs.readFileSync(modDynScenario, 'utf8').split(/\r?\n/);
        assert.ok(
            alphaItem.functionLine !== undefined &&
                alphaItem.functionLine >= 1 &&
                alphaItem.functionLine <= alphaLines.length
        );
        const alphaSnippet = alphaLines.slice(alphaItem.functionLine! - 1, alphaItem.functionLine! + 1).join('\n');
        assert.ok(alphaSnippet.includes('@scenario') || alphaSnippet.includes('def test_alpha_dynamic'));
        assert.ok(alphaItem.wrapperPath?.replace(/\\/g, '/').includes('pytest_bdd/scenario.py'));

        const alphaCls = classifyPytestBddScenarioOrExampleForTree({
            kind: 'scenario',
            featureCanonicalUri: vscode.Uri.file(featAlpha).toString(),
            projectRootCanonicalUri: rootUri,
            scenarioName: 'Alpha dynamic scenario',
            scenarioLine: 2,
            scenarioOrdinal: 0,
            bindingGraph: emptyGraph,
            collectionReport: report
        });
        assert.ok(alphaCls.description.includes('test_dynamic_scenario.py'));
        assert.ok(!alphaCls.description.includes('line unavailable'));
        assert.strictEqual(alphaCls.metadata.bindingLocations?.[0]?.line, alphaItem.functionLine);

        // 2. Dynamic single scenarios(TARGET_FEATURE): proven single call line inside test_dynamic_single_bulk.py
        const betaItem = report.items.find(i => i.nodeid === 'tests/test_dynamic_single_bulk.py::test_beta_single_bulk');
        assert.ok(betaItem, 'Expected single dynamic scenarios() item');
        assert.strictEqual(betaItem.moduleRelPath, 'tests/test_dynamic_single_bulk.py');
        assert.strictEqual(betaItem.bindingLocationKind, 'scenarios_call');
        const betaLines = fs.readFileSync(modSingleBulk, 'utf8').split(/\r?\n/);
        assert.strictEqual(betaItem.functionLine, 5);
        assert.ok(betaLines[betaItem.functionLine! - 1].includes('scenarios(TARGET_FEATURE)'));

        const betaCls = classifyPytestBddScenarioOrExampleForTree({
            kind: 'scenario',
            featureCanonicalUri: vscode.Uri.file(featBeta).toString(),
            projectRootCanonicalUri: rootUri,
            scenarioName: 'Beta single bulk',
            scenarioLine: 2,
            scenarioOrdinal: 0,
            bindingGraph: emptyGraph,
            collectionReport: report
        });
        assert.ok(betaCls.description.includes('test_dynamic_single_bulk.py'));
        assert.ok(!betaCls.description.includes('line unavailable'));
        assert.strictEqual(betaCls.metadata.bindingLocations?.[0]?.kind, 'scenarios_call');
        assert.strictEqual(betaCls.metadata.bindingLocations?.[0]?.line, 5);

        // 3. Dynamic multi-scenarios(): cannot prove which call bound which feature -> module-only + explicit line unavailable
        const gammaItem = report.items.find(i => i.nodeid === 'tests/test_dynamic_multi_bulk.py::test_gamma_first_bulk');
        const deltaItem = report.items.find(i => i.nodeid === 'tests/test_dynamic_multi_bulk.py::test_delta_second_bulk');
        assert.ok(gammaItem && deltaItem, 'Expected both multi-scenarios() items');
        for (const multiItem of [gammaItem, deltaItem]) {
            assert.strictEqual(multiItem.moduleRelPath, 'tests/test_dynamic_multi_bulk.py');
            assert.strictEqual(multiItem.functionLine, undefined, 'Ambiguous multi-scenarios() must not fabricate a line');
            assert.strictEqual(multiItem.bindingLocationKind, 'module_only');
            assert.strictEqual(multiItem.bindingIdentity?.sourceLine, undefined);
            assert.ok(multiItem.wrapperPath?.replace(/\\/g, '/').includes('pytest_bdd/scenario.py'));
            assert.ok(typeof multiItem.wrapperLine === 'number' && multiItem.wrapperLine > 0);
        }

        const gammaCls = classifyPytestBddScenarioOrExampleForTree({
            kind: 'scenario',
            featureCanonicalUri: vscode.Uri.file(featGamma).toString(),
            projectRootCanonicalUri: rootUri,
            scenarioName: 'Gamma first bulk',
            scenarioLine: 2,
            scenarioOrdinal: 0,
            bindingGraph: emptyGraph,
            collectionReport: report
        });
        assert.ok(gammaCls.description.includes('test_dynamic_multi_bulk.py'));
        assert.ok(gammaCls.description.includes('line unavailable'));
        assert.ok(!gammaCls.description.includes('scenario.py'));
        assert.strictEqual(gammaCls.metadata.bindingLocations?.length, 1);
        assert.strictEqual(gammaCls.metadata.bindingLocations![0].kind, 'module_only');
        assert.strictEqual(gammaCls.metadata.bindingLocations![0].line, undefined);
        assert.strictEqual(gammaCls.metadata.bindingLocations![0].lineUnavailable, true);

        const deltaCls = classifyPytestBddScenarioOrExampleForTree({
            kind: 'scenario',
            featureCanonicalUri: vscode.Uri.file(featDelta).toString(),
            projectRootCanonicalUri: rootUri,
            scenarioName: 'Delta second bulk',
            scenarioLine: 2,
            scenarioOrdinal: 0,
            bindingGraph: emptyGraph,
            collectionReport: report
        });
        assert.ok(deltaCls.description.includes('test_dynamic_multi_bulk.py'));
        assert.ok(deltaCls.description.includes('line unavailable'));
        assert.strictEqual(deltaCls.metadata.bindingLocations![0].lineUnavailable, true);
    });

    test('normalizes legacy mismatched wrapper moduleRelPath and functionLine without combining cross-origin file and line', () => {
        const root = makeTempProject('gherkin-te-legacy-wrapper-');
        const featPath = writeFile(
            root,
            'features/auth.feature',
            'Feature: Auth\n  Scenario: Login works\n    Given a user\n'
        );
        const modPath = writeFile(
            root,
            'tests/nested/test_auth.py',
            'from pytest_bdd import scenario\n\n@scenario("auth.feature", "Login works")\ndef test_login():\n    pass\n'
        );
        const rootUri = vscode.Uri.file(root).toString();
        const featUri = vscode.Uri.file(featPath).toString();

        const normalized = normalizePytestBddCollectionPayload(
            {
                schemaVersion: 1,
                exitStatus: 0,
                rootPath: root,
                ordinaryPytestItemCount: 0,
                deselectedBddCount: 0,
                deselectedOrdinaryCount: 0,
                bddItems: [
                    {
                        nodeid: 'tests/nested/test_auth.py::test_login',
                        modulePath: modPath,
                        moduleRelPath: '../../../../external-venv/lib/site-packages/pytest_bdd/scenario.py',
                        functionName: 'test_login',
                        functionLine: 303,
                        featurePath: featPath,
                        scenarioName: 'Login works',
                        scenarioLine: 2,
                        isOutline: false
                    }
                ]
            },
            {
                projectRootPath: root,
                projectRootCanonicalUri: rootUri
            }
        );
        assert.strictEqual(normalized.ok, true);
        if (!normalized.ok) {
            return;
        }
        const item = normalized.report.items[0];
        assert.strictEqual(item.moduleRelPath, 'tests/nested/test_auth.py');
        assert.strictEqual(item.functionLine, undefined, 'Cross-origin wrapper line 303 must be rejected');
        assert.strictEqual(item.bindingLocationKind, 'module_only');
        assert.strictEqual(item.bindingIdentity?.sourceLine, undefined, 'bindingIdentity must not pair user module with wrapper line');
        assert.ok(item.wrapperPath?.replace(/\\/g, '/').includes('site-packages/pytest_bdd/scenario.py'));
        assert.strictEqual(item.wrapperLine, 303);

        const emptyGraph = buildPytestBddBindingGraph({
            projectRootUri: rootUri,
            features: [],
            modules: []
        });
        const scenarioCls = classifyPytestBddScenarioOrExampleForTree({
            kind: 'scenario',
            featureCanonicalUri: featUri,
            projectRootCanonicalUri: rootUri,
            scenarioName: 'Login works',
            scenarioLine: 2,
            scenarioOrdinal: 0,
            bindingGraph: emptyGraph,
            collectionReport: normalized.report
        });
        assert.ok(scenarioCls.description.includes('test_auth.py'));
        assert.ok(scenarioCls.description.includes('line unavailable'));
        assert.ok(!scenarioCls.description.includes('scenario.py'));
        assert.strictEqual(scenarioCls.metadata.bindingLocations?.[0]?.line, undefined);
        assert.strictEqual(scenarioCls.metadata.bindingLocations?.[0]?.lineUnavailable, true);
        assert.strictEqual(scenarioCls.metadata.bindingLocations?.[0]?.moduleRelativePath, 'tests/nested/test_auth.py');
    });

    test('rejects stale same-line scenario matches on rename/replacement across Run and Debug while preserving duplicate Rule names, Outline templates, and undo/recollection convergence', async () => {
        const root = makeTempProject('gherkin-te-same-line-');
        const featPath = writeFile(
            root,
            'features/a.feature',
            'Feature: Checkout\n  Scenario: Old\n    Given a cart\n'
        );
        const pyPath = writeFile(
            root,
            'tests/test_file.py',
            'from pytest_bdd import scenarios\nscenarios("a.feature")\n'
        );
        writeFile(root, 'pyproject.toml', '[tool.pytest.ini_options]\ntestpaths = ["tests"]\nbdd_features_base_dir = "features"\n');

        const rootUri = vscode.Uri.file(root);
        const featUri = vscode.Uri.file(featPath);
        const rootCanon = rootUri.toString();
        const featCanon = featUri.toString();
        const emptyGraph = buildPytestBddBindingGraph({
            projectRootUri: rootCanon,
            features: [],
            modules: []
        });

        const makeReport = (
            collectionId: string,
            bddItems: Array<{
                nodeid: string;
                functionName: string;
                scenarioName: string;
                scenarioLine: number;
                isOutline?: boolean;
                exampleParams?: Record<string, string>;
            }>
        ) => {
            const norm = normalizePytestBddCollectionPayload(
                {
                    schemaVersion: 1,
                    exitStatus: 0,
                    rootPath: root,
                    ordinaryPytestItemCount: 0,
                    deselectedBddCount: 0,
                    deselectedOrdinaryCount: 0,
                    bddItems: bddItems.map(item => ({
                        nodeid: item.nodeid,
                        modulePath: pyPath,
                        functionName: item.functionName,
                        featurePath: featPath,
                        scenarioName: item.scenarioName,
                        scenarioLine: item.scenarioLine,
                        isOutline: Boolean(item.isOutline),
                        ...(item.exampleParams ? { exampleParams: item.exampleParams } : {}),
                        nonExampleParamNames: []
                    }))
                },
                { projectRootPath: root, projectRootCanonicalUri: rootCanon, collectionId }
            );
            assert.strictEqual(norm.ok, true);
            return (norm as { ok: true; report: ReturnType<typeof normalizePytestBddCollectionPayload> extends infer _ ? any : never }).report;
        };

        // 1. Direct classifier check: Scenario "New" on line 2 with report containing only "Old" on line 2 (even with isCollectionStale=false)
        const oldOnlyReport = makeReport('col-old', [
            {
                nodeid: 'tests/test_file.py::test_old',
                functionName: 'test_old',
                scenarioName: 'Old',
                scenarioLine: 2
            }
        ]);
        const mismatchedCls = classifyPytestBddScenarioOrExampleForTree({
            kind: 'scenario',
            featureCanonicalUri: featCanon,
            projectRootCanonicalUri: rootCanon,
            scenarioName: 'New',
            scenarioLine: 2,
            scenarioOrdinal: 0,
            bindingGraph: emptyGraph,
            collectionReport: oldOnlyReport,
            isCollectionStale: false
        });
        assert.strictEqual(mismatchedCls.metadata.runnable, false, 'Replaced scenario on same line must NOT be runnable');
        assert.deepStrictEqual(mismatchedCls.metadata.collectedNodeIds, [], 'Replaced scenario must NOT inherit test_old nodeid');
        assert.strictEqual(mismatchedCls.metadata.stale, true, 'Contradictory same-line metadata must mark item stale for recollection');
        assert.notStrictEqual(mismatchedCls.metadata.state, 'collected');

        // 2. Duplicate scenario names in different Rules + valid Outline template parametrization continue to match
        const rulesAndOutlineReport = makeReport('col-rules-outline', [
            {
                nodeid: 'tests/test_file.py::test_rule_a_same',
                functionName: 'test_rule_a_same',
                scenarioName: 'Shared Name',
                scenarioLine: 4
            },
            {
                nodeid: 'tests/test_file.py::test_rule_b_same',
                functionName: 'test_rule_b_same',
                scenarioName: 'Shared Name',
                scenarioLine: 9
            },
            {
                nodeid: 'tests/test_file.py::test_pay[10]',
                functionName: 'test_pay',
                scenarioName: 'Pay 10',
                scenarioLine: 14,
                isOutline: true,
                exampleParams: { amount: '10' }
            },
            {
                nodeid: 'tests/test_file.py::test_pay[25]',
                functionName: 'test_pay',
                scenarioName: 'Pay 25',
                scenarioLine: 14,
                isOutline: true,
                exampleParams: { amount: '25' }
            }
        ]);
        const ruleACls = classifyPytestBddScenarioOrExampleForTree({
            kind: 'scenario',
            featureCanonicalUri: featCanon,
            projectRootCanonicalUri: rootCanon,
            scenarioName: 'Shared Name',
            scenarioLine: 4,
            scenarioOrdinal: 0,
            bindingGraph: emptyGraph,
            collectionReport: rulesAndOutlineReport
        });
        const ruleBCls = classifyPytestBddScenarioOrExampleForTree({
            kind: 'scenario',
            featureCanonicalUri: featCanon,
            projectRootCanonicalUri: rootCanon,
            scenarioName: 'Shared Name',
            scenarioLine: 9,
            scenarioOrdinal: 0,
            bindingGraph: emptyGraph,
            collectionReport: rulesAndOutlineReport
        });
        assert.deepStrictEqual(ruleACls.metadata.collectedNodeIds, ['tests/test_file.py::test_rule_a_same']);
        assert.deepStrictEqual(ruleBCls.metadata.collectedNodeIds, ['tests/test_file.py::test_rule_b_same']);

        const outlineCls = classifyPytestBddScenarioOrExampleForTree({
            kind: 'outline',
            featureCanonicalUri: featCanon,
            projectRootCanonicalUri: rootCanon,
            scenarioName: 'Pay <amount>',
            scenarioLine: 14,
            scenarioOrdinal: 0,
            bindingGraph: emptyGraph,
            collectionReport: rulesAndOutlineReport
        });
        assert.strictEqual(outlineCls.metadata.runnable, true, 'Legitimate Outline template name variation must stay runnable');
        assert.deepStrictEqual(outlineCls.metadata.collectedNodeIds, [
            'tests/test_file.py::test_pay[10]',
            'tests/test_file.py::test_pay[25]'
        ]);

        const outlineRowCls = classifyPytestBddScenarioOrExampleForTree({
            kind: 'example',
            featureCanonicalUri: featCanon,
            projectRootCanonicalUri: rootCanon,
            scenarioName: 'Pay <amount>',
            scenarioLine: 14,
            scenarioOrdinal: 0,
            bindingGraph: emptyGraph,
            collectionReport: rulesAndOutlineReport,
            exampleRow: {
                columns: ['amount'],
                values: ['25'],
                rowIndexInOutline: 1,
                totalOutlineRows: 2
            }
        });
        assert.strictEqual(outlineRowCls.metadata.runnable, true);
        assert.deepStrictEqual(outlineRowCls.metadata.collectedNodeIds, ['tests/test_file.py::test_pay[25]']);

        // 3. End-to-end GherkinTestController lifecycle: before edit -> replace in place -> Run & Debug refuse test_old ->
        //    insert above + undo -> fresh recollection converges and executes ONLY new nodeid
        const launchedRuns: Array<{ mode: 'run' | 'debug'; nodeIds: readonly string[] }> = [];
        const behaveAdapter = createTrackingAdapter('behave', 'behave', 'Python Behave', []);
        const pytestAdapter: ExecutionAdapter = {
            id: 'pytest-bdd',
            frameworkKey: 'pytest-bdd',
            displayName: 'pytest-bdd',
            capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
            async runTarget(ctx) {
                launchedRuns.push({ mode: 'run', nodeIds: [...(ctx.targetNodeIds ?? [])] });
                return { exitCode: 0, executionEventsEmitted: 1 };
            },
            async debugTarget(ctx) {
                launchedRuns.push({ mode: 'debug', nodeIds: [...(ctx.targetNodeIds ?? [])] });
                return { exitCode: 0, executionEventsEmitted: 1 };
            }
        };
        const registry = new ExecutionAdapterRegistry(behaveAdapter);
        registry.register(pytestAdapter);

        const configService = createConfigService();
        const editorService = new PytestBddEditorIntelligenceService(configService);
        disposables.push(editorService);

        const origGetWsFolder = vscode.workspace.getWorkspaceFolder;
        const origShowWarn = vscode.window.showWarningMessage;
        const warnings: string[] = [];
        (vscode.workspace as any).getWorkspaceFolder = () => ({
            uri: rootUri,
            name: 'same-line-root',
            index: 0
        });
        (vscode.window as any).showWarningMessage = (msg: string) => {
            warnings.push(msg);
            return Promise.resolve(undefined);
        };

        let nextCollectorReport = oldOnlyReport;
        let collectorCalls = 0;
        const controller = new GherkinTestController(
            createMockContext(),
            configService,
            `same-line-e2e-${Date.now()}`,
            undefined,
            registry,
            editorService,
            async () => {
                collectorCalls++;
                return {
                    ok: true,
                    framework: 'pytest-bdd',
                    status: 'ok',
                    reasonCode: 'ok',
                    spawnedProcess: true,
                    message: 'Collected',
                    report: nextCollectorReport
                };
            }
        );
        disposables.push(controller);

        const findScenarioAtLine = (line: number): vscode.TestItem => {
            const found = collectAllItems(controller).find(i => i.id.endsWith(`#scenario:${line}`));
            assert.ok(found, `Expected scenario TestItem at line ${line}`);
            return found!;
        };

        try {
            // Initial healthy state: Scenario "Old" at line 2 -> collected & runnable with test_old
            await controller.indexFeatureFile(featUri);
            await controller.applyPytestBddCollectionReport(rootUri, oldOnlyReport);
            const initialOldMeta = controller.getTestItemFrameworkMetadata(findScenarioAtLine(2));
            assert.strictEqual(initialOldMeta?.frameworkId, 'pytest-bdd', 'Expected pytest-bdd routing for temp fixture');
            assert.strictEqual(initialOldMeta?.runnable, true);
            assert.deepStrictEqual(initialOldMeta?.collectedNodeIds, ['tests/test_file.py::test_old']);

            // Replace Scenario "Old" -> "New" at the SAME line 2 without marking root stale first
            writeFile(root, 'features/a.feature', 'Feature: Checkout\n  Scenario: New\n    Given a cart\n');
            await controller.indexFeatureFile(featUri);
            const replacedMeta = controller.getTestItemFrameworkMetadata(findScenarioAtLine(2));
            assert.strictEqual(replacedMeta?.runnable, false, 'Replaced scenario at line 2 must not be runnable before recollection');
            assert.deepStrictEqual(replacedMeta?.collectedNodeIds, [], 'Replaced scenario must not carry test_old');
            assert.strictEqual(replacedMeta?.stale, true);
            const featureItemAfterReplace = collectAllItems(controller).find(i => i.id.endsWith('#feature'));
            assert.ok(featureItemAfterReplace, 'Expected parent feature item');
            const featureMetaAfterReplace = controller.getTestItemFrameworkMetadata(featureItemAfterReplace!);
            assert.strictEqual(featureMetaAfterReplace?.runnable, false, 'Feature with contradictory collected scenario must not be runnable before recollection');
            assert.deepStrictEqual(featureMetaAfterReplace?.collectedNodeIds, [], 'Feature must not expose stale test_old nodeid');

            // Both Run and Debug trigger recollection; if collector still only knows "Old", NEITHER executes test_old!
            launchedRuns.length = 0;
            const runWhileUnbound = await controller.rerunTarget(featUri, 2);
            assert.strictEqual(runWhileUnbound.executed, false, 'Run must refuse when recollected report only has Old');
            const debugWhileUnbound = await controller.debugTarget(featUri, 2);
            assert.strictEqual(debugWhileUnbound.executed, false, 'Debug must refuse when recollected report only has Old');
            assert.strictEqual(launchedRuns.length, 0, 'test_old must NEVER be launched by Run or Debug');
            assert.ok(collectorCalls >= 2, 'Both Run and Debug must trigger fresh recollection for contradictory item');
            assert.ok(warnings.length >= 2, 'Refused Run and Debug must surface clear warning');

            // Insert a new scenario above (shifting New to line 5), then undo back to line 2
            writeFile(
                root,
                'features/a.feature',
                'Feature: Checkout\n  Scenario: Inserted\n    Given setup\n\n  Scenario: New\n    Given a cart\n'
            );
            await controller.indexFeatureFile(featUri);
            assert.strictEqual(controller.getTestItemFrameworkMetadata(findScenarioAtLine(2))?.runnable, false);
            assert.deepStrictEqual(controller.getTestItemFrameworkMetadata(findScenarioAtLine(2))?.collectedNodeIds, []);
            assert.strictEqual(controller.getTestItemFrameworkMetadata(findScenarioAtLine(5))?.runnable, false);

            // Undo insertion (back to Scenario: New at line 2) and simulate updated pytest collection with test_new
            writeFile(root, 'features/a.feature', 'Feature: Checkout\n  Scenario: New\n    Given a cart\n');
            await controller.indexFeatureFile(featUri);
            nextCollectorReport = makeReport('col-new', [
                {
                    nodeid: 'tests/test_file.py::test_new',
                    functionName: 'test_new',
                    scenarioName: 'New',
                    scenarioLine: 2
                }
            ]);

            // Run & Debug now converge cleanly and execute ONLY test_new
            launchedRuns.length = 0;
            const runAfterRecollect = await controller.rerunTarget(featUri, 2);
            assert.strictEqual(runAfterRecollect.executed, true, 'Run should succeed after valid recollection binds New');
            const debugAfterRecollect = await controller.debugTarget(featUri, 2);
            assert.strictEqual(debugAfterRecollect.executed, true, 'Debug should succeed after valid recollection binds New');

            const convergedMeta = controller.getTestItemFrameworkMetadata(findScenarioAtLine(2));
            assert.strictEqual(convergedMeta?.runnable, true);
            assert.deepStrictEqual(convergedMeta?.collectedNodeIds, ['tests/test_file.py::test_new']);
            assert.deepStrictEqual(launchedRuns, [
                { mode: 'run', nodeIds: ['tests/test_file.py::test_new'] },
                { mode: 'debug', nodeIds: ['tests/test_file.py::test_new'] }
            ]);
        } finally {
            (vscode.workspace as any).getWorkspaceFolder = origGetWsFolder;
            (vscode.window as any).showWarningMessage = origShowWarn;
        }
    });
});
