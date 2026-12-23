import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import { GherkinTestController } from '../../testController';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    ExecutionAdapter,
    ExecutionAdapterRegistry,
    ExecutionRunContext,
    ExecutionTargetResult
} from '../../executionInspector/adapter';
import { createDefaultExecutionAdapterRegistry } from '../../executionInspector/defaultAdapters';
import { BEHAVE_FRAMEWORK_ID } from '../../executionInspector/behaveAdapter';
import {
    computeExecutionAvailability,
    computeExecutionCounts,
    createDefaultCapabilities,
    formatExecutionSummaryMarkdown
} from '../../executionInspector/models';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { getExecutionInspectorHtml } from '../../executionInspector/webview/htmlTemplate';
import {
    clearWorkspaceSessionArgs,
    hasOverlappingExecution,
    setSessionExecutionArgs
} from '../../execution';
import { ResourceIdentity } from '../../utils/resourceIdentity';

suite('Framework-Independent Execution Contracts Test Suite', () => {
    let tempDir: string;
    let configDiags: vscode.DiagnosticCollection;
    let configService: ConfigurationService;
    const createdControllers: GherkinTestController[] = [];

    setup(() => {
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-exec-contracts-'));
        configDiags = vscode.languages.createDiagnosticCollection('test-exec-contracts');
        configService = new ConfigurationService(configDiags, { load: async () => null });
    });

    teardown(() => {
        while (createdControllers.length > 0) {
            createdControllers.pop()?.dispose();
        }
        configDiags.dispose();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    function createController(
        store: ExecutionResultStore,
        registry: ExecutionAdapterRegistry
    ): { controller: GherkinTestController; priv: any } {
        const mockCtx = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const uniqueId = `gherkin-contracts-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const controller = new GherkinTestController(mockCtx, configService, uniqueId, store, registry);
        createdControllers.push(controller);
        return { controller, priv: controller as any };
    }

    function captureNativeOutcomes(priv: any): Array<{ id: string; label: string; outcome: string; duration?: number }> {
        const outcomes: Array<{ id: string; label: string; outcome: string; duration?: number }> = [];
        const originalCreateTestRun = priv.controller.createTestRun.bind(priv.controller);
        priv.controller.createTestRun = (req: vscode.TestRunRequest) => {
            const run = originalCreateTestRun(req);
            const origPassed = run.passed.bind(run);
            const origFailed = run.failed.bind(run);
            const origErrored = run.errored.bind(run);
            const origSkipped = run.skipped.bind(run);
            run.passed = (item: vscode.TestItem, duration?: number) => {
                outcomes.push({ id: item.id, label: item.label, outcome: 'passed', duration });
                origPassed(item, duration);
            };
            run.failed = (item: vscode.TestItem, msg: any, duration?: number) => {
                outcomes.push({ id: item.id, label: item.label, outcome: 'failed', duration });
                origFailed(item, msg, duration);
            };
            run.errored = (item: vscode.TestItem, msg: any, duration?: number) => {
                outcomes.push({ id: item.id, label: item.label, outcome: 'errored', duration });
                origErrored(item, msg, duration);
            };
            run.skipped = (item: vscode.TestItem) => {
                outcomes.push({ id: item.id, label: item.label, outcome: 'skipped' });
                origSkipped(item);
            };
            return run;
        };
        return outcomes;
    }

    test('Normal success case: synthetic adapter drives native Testing and Inspector without Behave assumptions', async () => {
        // Architecture contract check: controller has zero direct imports of behaveAdapter or runBehaveForTestRun
        const controllerSrc = fs.readFileSync(
            path.resolve(__dirname, '..', '..', '..', 'src', 'testController.ts'),
            'utf8'
        );
        assert.strictEqual(controllerSrc.includes('behaveAdapter'), false, 'testController.ts must not directly import behaveAdapter');
        assert.strictEqual(controllerSrc.includes('runBehaveForTestRun'), false, 'testController.ts must not directly import runBehaveForTestRun');

        const featurePath = path.join(tempDir, 'synthetic_checkout.feature');
        fs.writeFileSync(featurePath, [
            'Feature: Synthetic Checkout',
            '  Scenario: Apply promo code',
            '    Given an active cart',
            '    When promo SAVE10 is applied',
            '    Then total reflects discount',
            '  Scenario: Reject expired code',
            '    Given an active cart',
            '    When promo EXPIRED is applied',
            '    Then an expiration error is shown'
        ].join('\n'));
        const featureUri = vscode.Uri.file(featurePath);

        const syntheticAdapter: ExecutionAdapter = {
            id: 'SyntheticRunner',
            displayName: 'Synthetic Runner',
            frameworkKey: 'synthetic',
            capabilities: createDefaultCapabilities({
                scenarioStatus: true,
                stepStatus: true,
                stepDurations: true,
                stepTimestamps: true,
                executionLogs: true,
                sourceNavigation: true,
                debugging: true,
                outlineExampleGranularity: true
            }),
            resolveEnvironmentId: () => 'synthetic-runtime@2.4.0',
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                const s1 = ctx.resolveScenario(2, 'Apply promo code')!;
                const s2 = ctx.resolveScenario(6, 'Reject expired code')!;
                ctx.onEvent({ type: 'run_metadata_updated', runId: ctx.runId, frameworkVersion: '2.4.0' });
                ctx.onOutput('SyntheticRunner starting...\n');

                // Scenario 1: passed
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    testItemId: s1.testItemId,
                    featureId: s1.featureId,
                    featureName: s1.featureName,
                    featureUri: s1.featureUri,
                    scenarioName: s1.scenarioName,
                    isOutlineExample: false,
                    line: s1.line,
                    timestamp: 1000
                });
                ctx.onEvent({
                    type: 'step_started',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    stepId: `${s1.id}#step:0`,
                    index: 0,
                    keyword: 'Given',
                    text: 'an active cart',
                    location: { uri: featureUri.toString(), line: 3 },
                    timestamp: 1000
                });
                ctx.onEvent({
                    type: 'step_finished',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    stepId: `${s1.id}#step:0`,
                    index: 0,
                    keyword: 'Given',
                    text: 'an active cart',
                    status: 'passed',
                    durationMs: 18,
                    timingSource: 'framework',
                    location: { uri: featureUri.toString(), line: 3 },
                    startTime: 1000,
                    endTime: 1018
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    status: 'passed',
                    durationMs: 18,
                    timingSource: 'framework',
                    endTime: 1018
                });

                // Scenario 2: failed
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: s2.id,
                    testItemId: s2.testItemId,
                    featureId: s2.featureId,
                    featureName: s2.featureName,
                    featureUri: s2.featureUri,
                    scenarioName: s2.scenarioName,
                    isOutlineExample: false,
                    line: s2.line,
                    timestamp: 1020
                });
                ctx.onEvent({
                    type: 'step_finished',
                    runId: ctx.runId,
                    scenarioId: s2.id,
                    stepId: `${s2.id}#step:0`,
                    index: 0,
                    keyword: 'Then',
                    text: 'an expiration error is shown',
                    status: 'failed',
                    durationMs: 25,
                    timingSource: 'framework',
                    location: { uri: featureUri.toString(), line: 9 },
                    error: {
                        message: 'Expected error code EXPIRED_PROMO, got OK',
                        exceptionType: 'PromoAssertionError'
                    }
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: s2.id,
                    status: 'failed',
                    durationMs: 25,
                    timingSource: 'framework',
                    endTime: 1045,
                    error: {
                        message: 'Expected error code EXPIRED_PROMO, got OK',
                        exceptionType: 'PromoAssertionError'
                    }
                });

                return { exitCode: 1, executionEventsEmitted: 6 };
            }
        };

        const store = new ExecutionResultStore();
        const registry = new ExecutionAdapterRegistry(syntheticAdapter);
        const { priv } = createController(store, registry);
        const nativeOutcomes = captureNativeOutcomes(priv);

        const fileItem = priv.getOrCreateFile(featureUri);
        await priv.parseTestsInFileContents(fileItem);

        const cts = new vscode.CancellationTokenSource();
        const ran = await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts.token, 'run');
        cts.dispose();

        assert.strictEqual(ran, true);
        assert.strictEqual(hasOverlappingExecution(featureUri, undefined), false, 'Reservation must be released after synthetic run');

        // Native Testing outcomes agree with normalized events
        assert.strictEqual(nativeOutcomes.find(o => o.label === 'Apply promo code')?.outcome, 'passed');
        assert.strictEqual(nativeOutcomes.find(o => o.label === 'Reject expired code')?.outcome, 'failed');

        // Inspector store, analytics, Markdown export, and Webview HTML consume normalized events without Behave assumptions
        const latest = store.getLatestRun()!;
        assert.ok(latest);
        assert.strictEqual(latest.framework, 'SyntheticRunner');
        assert.strictEqual(latest.fingerprint?.frameworkVersion, '2.4.0');
        assert.strictEqual(latest.selection?.environmentId, 'synthetic-runtime@2.4.0');
        assert.strictEqual(latest.status, 'failed');

        const counts = computeExecutionCounts(latest);
        assert.strictEqual(counts.total, 2);
        assert.strictEqual(counts.passed, 1);
        assert.strictEqual(counts.failed, 1);

        const markdown = formatExecutionSummaryMarkdown(latest);
        assert.ok(markdown.includes('SyntheticRunner'));
        assert.strictEqual(markdown.includes('Behave'), false, 'Markdown export for synthetic adapter must not mention Behave');

        const initialSnapshot = buildInspectorSnapshot(store);
        const html = getExecutionInspectorHtml({
            nonce: 'test-nonce-synthetic',
            cspSource: 'vscode-webview://test',
            initialSnapshot
        });
        assert.ok(html.includes('SyntheticRunner'));
        assert.strictEqual(html.includes('Python <strong>Step Code</strong>'), false, 'Inspector webview must not hardcode Python step-code copy');

        store.dispose();
    });

    test('Unsupported debug and outline-row capabilities are gated cleanly without leaving inconsistent state', async () => {
        const featurePath = path.join(tempDir, 'no_debug.feature');
        fs.writeFileSync(featurePath, [
            'Feature: No Debug Support',
            '  Scenario: Basic check',
            '    Given ready',
            '  Scenario Outline: Tiered check',
            '    Given tier <tier>',
            '    Examples:',
            '      | tier |',
            '      | gold |'
        ].join('\n'));
        const featureUri = vscode.Uri.file(featurePath);

        let runCalls = 0;
        const noDebugAdapter: ExecutionAdapter = {
            id: 'NoDebugRunner',
            displayName: 'NoDebug Runner',
            frameworkKey: 'nodebug',
            capabilities: createDefaultCapabilities({
                scenarioStatus: true,
                stepStatus: false,
                stepDurations: false,
                debugging: false,
                outlineExampleGranularity: false,
                sourceNavigation: true
            }),
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                runCalls++;
                const s1 = ctx.resolveScenario(2, 'Basic check')!;
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    testItemId: s1.testItemId,
                    featureId: s1.featureId,
                    featureName: s1.featureName,
                    featureUri: s1.featureUri,
                    scenarioName: s1.scenarioName,
                    isOutlineExample: false,
                    line: s1.line,
                    timestamp: 2000
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: s1.id,
                    status: 'passed',
                    endTime: 2010
                });
                return { exitCode: 0, executionEventsEmitted: 2 };
            }
        };

        const warnings: string[] = [];
        const originalWarn = vscode.window.showWarningMessage;
        (vscode.window as any).showWarningMessage = (msg: string) => {
            warnings.push(msg);
            return Promise.resolve(undefined);
        };

        const store = new ExecutionResultStore();
        const registry = new ExecutionAdapterRegistry(noDebugAdapter);
        const { controller, priv } = createController(store, registry);

        try {
            const fileItem = priv.getOrCreateFile(featureUri);
            await priv.parseTestsInFileContents(fileItem);

            // 1. debugTarget must refuse cleanly with actionable reason and zero store runs
            const debugRes = await controller.debugTarget(featureUri, 2);
            assert.strictEqual(debugRes.executed, false);
            assert.ok(debugRes.reason?.includes('NoDebug Runner'));
            assert.strictEqual(store.getAllRuns().length, 0, 'Unsupported debug must not create a phantom store run');
            assert.strictEqual(hasOverlappingExecution(featureUri, 2), false);

            // 2. Direct runHandler in debug mode must also gate cleanly
            const ctsDbg = new vscode.CancellationTokenSource();
            const dbgRan = await priv.runHandler(new vscode.TestRunRequest([fileItem]), ctsDbg.token, 'debug');
            ctsDbg.dispose();
            assert.strictEqual(dbgRan, false);
            assert.strictEqual(store.getAllRuns().length, 0);

            // 3. Single Scenario Outline row rerun must gate cleanly when outlineExampleGranularity is false
            const rowRes = await controller.rerunTarget(featureUri, 8);
            assert.strictEqual(rowRes.executed, false);
            assert.ok(rowRes.reason?.includes('outline') || rowRes.reason?.includes('Example') || rowRes.reason?.includes('Scenario Outline'));
            assert.strictEqual(runCalls, 0, 'Unsupported outline row rerun must never invoke adapter.runTarget');

            // 4. Normal scenario run still succeeds cleanly and availability reflects capabilities truthfully
            const okRes = await controller.rerunTarget(featureUri, 2);
            assert.strictEqual(okRes.executed, true);
            assert.strictEqual(runCalls, 1);
            const run = store.getLatestRun()!;
            const availability = computeExecutionAvailability(run);
            assert.strictEqual(availability.debugging, 'unsupported');
            assert.strictEqual(availability.outlineExampleGranularity, 'unsupported');
            assert.strictEqual(availability.steps, 'unsupported');
            assert.ok(warnings.some(w => w.includes('Debugging is not supported')));
        } finally {
            (vscode.window as any).showWarningMessage = originalWarn;
            store.dispose();
        }
    });

    test('Mixed roots: single TestRunRequest partitions targets across root-specific adapters with isolated args and runs', async () => {
        const rootAlphaPath = path.join(tempDir, 'root-alpha');
        const rootBetaPath = path.join(tempDir, 'root-beta');
        fs.mkdirSync(rootAlphaPath, { recursive: true });
        fs.mkdirSync(rootBetaPath, { recursive: true });

        const alphaFeaturePath = path.join(rootAlphaPath, 'alpha.feature');
        const betaFeaturePath = path.join(rootBetaPath, 'beta.feature');
        fs.writeFileSync(alphaFeaturePath, 'Feature: Alpha\n  Scenario: Alpha works\n    Given alpha\n');
        fs.writeFileSync(betaFeaturePath, 'Feature: Beta\n  Scenario: Beta works\n    Given beta\n');

        const rootAlphaUri = vscode.Uri.file(rootAlphaPath);
        const rootBetaUri = vscode.Uri.file(rootBetaPath);
        const alphaUri = vscode.Uri.file(alphaFeaturePath);
        const betaUri = vscode.Uri.file(betaFeaturePath);
        const folderAlpha: vscode.WorkspaceFolder = { uri: rootAlphaUri, name: 'root-alpha', index: 0 };
        const folderBeta: vscode.WorkspaceFolder = { uri: rootBetaUri, name: 'root-beta', index: 1 };

        const capturedCalls: Array<{ adapterId: string; args: readonly string[] | undefined; workspaceName?: string }> = [];

        const makeRootAdapter = (id: string, frameworkKey: string, rootUri: vscode.Uri): ExecutionAdapter => ({
            id,
            displayName: id,
            frameworkKey,
            capabilities: createDefaultCapabilities({
                scenarioStatus: true,
                stepStatus: true,
                stepDurations: true,
                debugging: false,
                outlineExampleGranularity: true
            }),
            supportsWorkspace: (uri) => ResourceIdentity.isUriUnderRoot(uri, rootUri),
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                capturedCalls.push({
                    adapterId: id,
                    args: ctx.additionalArgs,
                    workspaceName: ctx.workspaceFolder?.name
                });
                const desc = ctx.resolveScenario(2, undefined)!;
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: desc.id,
                    testItemId: desc.testItemId,
                    featureId: desc.featureId,
                    featureName: desc.featureName,
                    featureUri: desc.featureUri,
                    scenarioName: desc.scenarioName,
                    isOutlineExample: false,
                    line: desc.line,
                    timestamp: 3000
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: desc.id,
                    status: 'passed',
                    durationMs: 12,
                    timingSource: 'framework',
                    endTime: 3012
                });
                return { exitCode: 0, executionEventsEmitted: 2 };
            }
        });

        const alphaAdapter = makeRootAdapter('AlphaAdapter', 'alpha', rootAlphaUri);
        const betaAdapter = makeRootAdapter('BetaAdapter', 'beta', rootBetaUri);

        const registry = createDefaultExecutionAdapterRegistry();
        const unregAlpha = registry.register(alphaAdapter);
        const unregBeta = registry.register(betaAdapter);

        // Verify registry routes each root to its adapter and falls back to Behave for unknown roots
        assert.strictEqual(registry.resolve(alphaUri, folderAlpha).id, 'AlphaAdapter');
        assert.strictEqual(registry.resolve(betaUri, folderBeta).id, 'BetaAdapter');
        assert.strictEqual(registry.resolve(vscode.Uri.file(path.join(tempDir, 'other.feature'))).id, BEHAVE_FRAMEWORK_ID);

        setSessionExecutionArgs(alphaUri, '--tags=@alphaOnly', 'alpha', folderAlpha);
        setSessionExecutionArgs(betaUri, '--tags=@betaOnly', 'beta', folderBeta);

        const originalGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        (vscode.workspace as any).getWorkspaceFolder = (uri: vscode.Uri) => {
            if (ResourceIdentity.isUriUnderRoot(uri, rootAlphaUri)) return folderAlpha;
            if (ResourceIdentity.isUriUnderRoot(uri, rootBetaUri)) return folderBeta;
            return originalGetWorkspaceFolder.call(vscode.workspace, uri);
        };

        const store = new ExecutionResultStore();
        const { priv } = createController(store, registry);
        const nativeOutcomes = captureNativeOutcomes(priv);

        try {
            const alphaItem = priv.getOrCreateFile(alphaUri);
            const betaItem = priv.getOrCreateFile(betaUri);
            await priv.parseTestsInFileContents(alphaItem);
            await priv.parseTestsInFileContents(betaItem);

            const cts = new vscode.CancellationTokenSource();
            await priv.runHandler(new vscode.TestRunRequest([alphaItem, betaItem]), cts.token, 'run');
            cts.dispose();

            assert.strictEqual(capturedCalls.length, 2);
            assert.deepStrictEqual(capturedCalls[0], {
                adapterId: 'AlphaAdapter',
                args: ['--tags=@alphaOnly'],
                workspaceName: 'root-alpha'
            });
            assert.deepStrictEqual(capturedCalls[1], {
                adapterId: 'BetaAdapter',
                args: ['--tags=@betaOnly'],
                workspaceName: 'root-beta'
            });

            // Store records two strictly isolated runs (one per root/adapter)
            const runs = store.getAllRuns();
            assert.strictEqual(runs.length, 2);
            const alphaRun = runs.find(r => r.framework === 'AlphaAdapter');
            const betaRun = runs.find(r => r.framework === 'BetaAdapter');
            assert.ok(alphaRun && betaRun);
            assert.strictEqual(alphaRun!.workspaceName, 'root-alpha');
            assert.strictEqual(betaRun!.workspaceName, 'root-beta');
            assert.strictEqual(alphaRun!.status, 'passed');
            assert.strictEqual(betaRun!.status, 'passed');

            // Native TestRun marks both scenarios passed
            assert.strictEqual(nativeOutcomes.find(o => o.label === 'Alpha works')?.outcome, 'passed');
            assert.strictEqual(nativeOutcomes.find(o => o.label === 'Beta works')?.outcome, 'passed');

            // Unregistering is idempotent and falls back to Behave
            unregAlpha.dispose();
            unregAlpha.dispose();
            unregBeta.dispose();
            assert.strictEqual(registry.resolve(alphaUri, folderAlpha).id, BEHAVE_FRAMEWORK_ID);
        } finally {
            (vscode.workspace as any).getWorkspaceFolder = originalGetWorkspaceFolder;
            clearWorkspaceSessionArgs(rootAlphaUri);
            clearWorkspaceSessionArgs(rootBetaUri);
            store.dispose();
        }
    });

    test('Failure paths: throwing adapter and zero-event exit 0 never strand locks or infer pass', async () => {
        const featurePath = path.join(tempDir, 'failure_recovery.feature');
        fs.writeFileSync(featurePath, 'Feature: Failure Recovery\n  Scenario: Recovers cleanly\n    Given initial state\n');
        const featureUri = vscode.Uri.file(featurePath);

        let mode: 'throw' | 'zero_events' | 'pass' = 'throw';
        const flakyAdapter: ExecutionAdapter = {
            id: 'FlakySynthetic',
            displayName: 'Flaky Synthetic',
            frameworkKey: 'flaky',
            capabilities: createDefaultCapabilities({
                scenarioStatus: true,
                stepStatus: true,
                debugging: false,
                outlineExampleGranularity: true
            }),
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                if (mode === 'throw') {
                    throw new Error('synthetic transport disconnected');
                }
                if (mode === 'zero_events') {
                    return { exitCode: 0, executionEventsEmitted: 0 };
                }
                const desc = ctx.resolveScenario(2, 'Recovers cleanly')!;
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: desc.id,
                    testItemId: desc.testItemId,
                    featureId: desc.featureId,
                    featureName: desc.featureName,
                    featureUri: desc.featureUri,
                    scenarioName: desc.scenarioName,
                    isOutlineExample: false,
                    line: desc.line,
                    timestamp: 4000
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: desc.id,
                    status: 'passed',
                    durationMs: 9,
                    timingSource: 'framework',
                    endTime: 4009
                });
                return { exitCode: 0, executionEventsEmitted: 2 };
            }
        };

        const store = new ExecutionResultStore();
        const registry = new ExecutionAdapterRegistry(flakyAdapter);
        const { priv } = createController(store, registry);
        const nativeOutcomes = captureNativeOutcomes(priv);

        const fileItem = priv.getOrCreateFile(featureUri);
        await priv.parseTestsInFileContents(fileItem);

        // 1. Adapter throws unexpectedly -> run settles as errored, lock released
        mode = 'throw';
        const cts1 = new vscode.CancellationTokenSource();
        await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts1.token, 'run');
        cts1.dispose();

        assert.strictEqual(hasOverlappingExecution(featureUri, undefined), false, 'Reservation must release when adapter throws');
        const throwRun = store.getLatestRun()!;
        assert.strictEqual(throwRun.status, 'errored');
        assert.ok(throwRun.processError?.message.includes('synthetic transport disconnected'));

        // 2. Adapter exits 0 with zero events -> NEVER inferred as passed
        mode = 'zero_events';
        nativeOutcomes.length = 0;
        const cts2 = new vscode.CancellationTokenSource();
        await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts2.token, 'run');
        cts2.dispose();

        assert.strictEqual(hasOverlappingExecution(featureUri, undefined), false);
        const zeroRun = store.getLatestRun()!;
        assert.strictEqual(zeroRun.status, 'errored');
        assert.strictEqual(zeroRun.scenarios[0].status, 'unknown');
        assert.strictEqual(nativeOutcomes.some(o => o.outcome === 'passed'), false, 'Zero-event exit 0 must never mark native TestItem passed');

        // 3. Subsequent normal run succeeds cleanly with zero stale state
        mode = 'pass';
        nativeOutcomes.length = 0;
        const cts3 = new vscode.CancellationTokenSource();
        await priv.runHandler(new vscode.TestRunRequest([fileItem]), cts3.token, 'run');
        cts3.dispose();

        const recoveredRun = store.getLatestRun()!;
        assert.strictEqual(recoveredRun.status, 'passed');
        assert.strictEqual(nativeOutcomes.find(o => o.label === 'Recovers cleanly')?.outcome, 'passed');

        store.dispose();
    });
});
