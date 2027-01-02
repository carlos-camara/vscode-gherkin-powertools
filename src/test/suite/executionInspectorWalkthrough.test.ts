import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
    EXECUTION_INSPECTOR_SAMPLE_FEATURE,
    EXECUTION_INSPECTOR_SAMPLE_STEPS,
    openExecutionInspectorSampleFeature
} from '../../activation/walkthrough';
import { parseGherkin } from '../../parser';
import { classifyRunnerOutputFailure, classifySpawnError } from '../../execution';
import { ExecutionCapabilities } from '../../executionInspector/models';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    CurrentExecutionTreeProvider,
    RecentExecutionsTreeProvider
} from '../../executionInspector/sidebarProvider';
import {
    ExecutionInspectorController,
    buildInspectorSnapshot
} from '../../executionInspector/inspectorPanel';
import {
    classifyOverviewState,
    classifyTimelineState
} from '../../executionInspector/webview/emptyErrorStates';
import { ExecutionTargetRunner, InspectorSnapshot } from '../../executionInspector/webview/types';
import { SymbolCache } from '../../cache';

const NOOP_RUNNER: ExecutionTargetRunner = {
    rerunTarget: async () => ({ executed: false }),
    rerunRun: async () => ({ executed: false }),
    debugTarget: async () => ({ executed: false })
};

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

interface WalkthroughStepManifest {
    id: string;
    title: string;
    description: string;
    media?: { markdown?: string };
    completionEvents?: string[];
}

interface WalkthroughManifest {
    id: string;
    title: string;
    description: string;
    steps: WalkthroughStepManifest[];
}

function loadPackageJson(): any {
    return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
}

suite('Execution Inspector Walkthrough Suite', () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
    });

    teardown(() => {
        sandbox.restore();
    });

    test('Normal success case: dedicated Execution Inspector walkthrough uses real commands, valid sample feature, and zero automatic execution or forced panel opening', async () => {
        const pkg = loadPackageJson();
        const walkthroughs: WalkthroughManifest[] = pkg.contributes?.walkthroughs || [];
        const walkthrough = walkthroughs.find(w => w.id === 'gherkinPowerTools.walkthrough.executionInspector');
        assert.ok(walkthrough, 'Dedicated Execution Inspector walkthrough must exist in package.json');
        assert.strictEqual(walkthrough!.title, 'Gherkin PowerTools: Execution Inspector');
        assert.strictEqual(walkthrough!.steps.length, 4, 'Walkthrough should stay concise with 4 focused steps');

        const expectedStepIds = [
            'previewSampleFeature',
            'runFromNativeTesting',
            'exploreOverviewAndTimeline',
            'triageFailuresAndLimits'
        ];
        assert.deepStrictEqual(
            walkthrough!.steps.map(s => s.id),
            expectedStepIds
        );

        // Ensure the extension is active before checking contributed commands (supports isolated --grep runs)
        const ext = vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`);
        if (ext && !ext.isActive) {
            await ext.activate();
        }

        // Verify all commands referenced by the walkthrough are registered in VS Code
        const registeredCommands = new Set(await vscode.commands.getCommands(true));
        const builtinCommands = new Set([
            'workbench.view.testing.focus',
            'workbench.action.openSettings'
        ]);
        const referencedCommands = new Set<string>();

        for (const step of walkthrough!.steps) {
            assert.ok(step.title.trim().length > 0, `Step ${step.id} must have a non-empty title`);
            assert.ok(step.description.trim().length > 0, `Step ${step.id} must have a non-empty description`);
            const mdRelative = step.media?.markdown;
            assert.ok(mdRelative, `Step ${step.id} must define media.markdown`);
            const mdFullPath = path.join(REPO_ROOT, mdRelative!);
            assert.strictEqual(fs.existsSync(mdFullPath), true, `Walkthrough markdown missing: ${mdRelative}`);
            const mdContent = fs.readFileSync(mdFullPath, 'utf8');
            assert.ok(mdContent.trim().length >= 100, `Walkthrough markdown too short: ${mdRelative}`);
            assert.strictEqual(mdContent.includes('!!!'), false, `Walkthrough markdown must not use MkDocs-only admonitions: ${mdRelative}`);

            const linkRegex = /\]\(command:([^?)]+)(\?[^)]+)?\)/g;
            let match: RegExpExecArray | null;
            while ((match = linkRegex.exec(step.description)) !== null) {
                referencedCommands.add(match[1]);
            }
            for (const event of step.completionEvents || []) {
                if (event.startsWith('onCommand:')) {
                    referencedCommands.add(event.slice('onCommand:'.length));
                }
            }
        }

        assert.ok(referencedCommands.has('gherkinPowerTools.execution.openSampleFeature'));
        assert.ok(referencedCommands.has('workbench.view.testing.focus'));
        assert.ok(referencedCommands.has('gherkinPowerTools.execution.openInspector'));
        assert.ok(referencedCommands.has('gherkinPowerTools.execution.showTimeline'));
        assert.ok(referencedCommands.has('gherkinPowerTools.execution.showFailures'));
        assert.ok(referencedCommands.has('gherkinPowerTools.execution.showOutput'));
        assert.ok(referencedCommands.has('gherkinPowerTools.diagnoseWorkspace'));

        for (const cmdId of referencedCommands) {
            if (!builtinCommands.has(cmdId)) {
                assert.ok(
                    registeredCommands.has(cmdId),
                    `Walkthrough command '${cmdId}' must be registered in the Extension Host`
                );
            }
        }

        // Verify scripts/verify-vsix.js dynamically tracks all 4 new walkthrough markdown files
        const { getManifestWalkthroughFiles } = require(path.join(REPO_ROOT, 'scripts', 'verify-vsix.js'));
        const packagedWalkthroughFiles: string[] = getManifestWalkthroughFiles(pkg);
        for (const mdFile of [
            'extension/assets/walkthrough/16_inspector_sample.md',
            'extension/assets/walkthrough/17_inspector_run.md',
            'extension/assets/walkthrough/18_inspector_views.md',
            'extension/assets/walkthrough/19_inspector_failures.md'
        ]) {
            assert.ok(
                packagedWalkthroughFiles.includes(mdFile),
                `verify-vsix.js must include ${mdFile}`
            );
        }

        // Verify the sample feature parses cleanly with zero syntax errors and includes a Scenario Outline
        const parsed = await parseGherkin(EXECUTION_INSPECTOR_SAMPLE_FEATURE);
        assert.deepStrictEqual(parsed.errors, [], 'Sample feature must parse cleanly with zero errors');
        assert.ok(parsed.document?.feature, 'Sample feature must contain a Feature block');
        const scenarios = parsed.document!.feature!.children
            .map(c => c.scenario)
            .filter((s): s is NonNullable<typeof s> => Boolean(s));
        assert.strictEqual(scenarios.length, 2, 'Sample feature should contain 1 Scenario and 1 Scenario Outline');
        const outline = scenarios.find(s => (s.examples?.length || 0) > 0);
        assert.ok(outline, 'Sample feature must include a Scenario Outline with Examples');
        assert.strictEqual(outline!.examples![0].tableBody.length, 3, 'Sample Scenario Outline should include 3 example rows');
        assert.ok(EXECUTION_INSPECTOR_SAMPLE_STEPS.includes('from behave import given, when, then'));
        assert.ok(
            EXECUTION_INSPECTOR_SAMPLE_STEPS.includes('@given(\'a "{tier}" customer with cart subtotal {subtotal:d} {currency}\')'),
            'Sample steps should define the Scenario Outline Given step'
        );
        assert.ok(
            EXECUTION_INSPECTOR_SAMPLE_STEPS.includes('@when("checkout pricing is evaluated")'),
            'Sample steps should define the Scenario Outline When step'
        );
        assert.ok(
            EXECUTION_INSPECTOR_SAMPLE_STEPS.includes('@then("the final total should be {expected:d} {currency}")'),
            'Sample steps should define the Scenario Outline Then step'
        );

        // Verify opening the sample feature never runs tests or forces the Execution Inspector panel open
        const fakeDoc = { languageId: 'feature', getText: () => EXECUTION_INSPECTOR_SAMPLE_FEATURE } as unknown as vscode.TextDocument;
        const fakeEditor = { document: fakeDoc } as unknown as vscode.TextEditor;
        const openDocStub = sandbox.stub(vscode.workspace, 'openTextDocument').resolves(fakeDoc);
        const showDocStub = sandbox.stub(vscode.window, 'showTextDocument').resolves(fakeEditor);
        const executeSpy = sandbox.spy(vscode.commands, 'executeCommand');

        const editor = await openExecutionInspectorSampleFeature();
        assert.strictEqual(editor, fakeEditor);
        assert.strictEqual(openDocStub.calledOnce, true);
        const openArg = openDocStub.firstCall.args[0] as { language?: string; content?: string } | undefined;
        assert.strictEqual(openArg?.language, 'feature');
        assert.strictEqual(openArg?.content, EXECUTION_INSPECTOR_SAMPLE_FEATURE);
        assert.strictEqual(showDocStub.calledOnce, true);
        assert.strictEqual(executeSpy.callCount, 0, 'Opening the sample feature must not trigger automatic execution or forced panels');

        // Confirm autoOpenInspector remains false by default
        assert.strictEqual(
            pkg.contributes.configuration.properties['gherkinPowerTools.execution.autoOpenInspector'].default,
            false,
            'autoOpenInspector must remain false by default'
        );
    });

    test('Fresh install: zero runs, no forced Inspector panel, and explicit no-run guidance matching walkthrough actions', async () => {
        const store = new ExecutionResultStore();
        const symbolCache = new SymbolCache();
        const currentTree = new CurrentExecutionTreeProvider(store);
        const recentTree = new RecentExecutionsTreeProvider(store);
        const controller = new ExecutionInspectorController(store, symbolCache, NOOP_RUNNER);

        try {
            assert.strictEqual(store.getAllRuns().length, 0);
            assert.strictEqual(controller.isOpen(), false, 'Fresh install must never force the Execution Inspector open');

            // Opening the sample feature leaves store and Inspector completely untouched
            const fakeDoc = { languageId: 'feature' } as unknown as vscode.TextDocument;
            const fakeEditor = { document: fakeDoc } as unknown as vscode.TextEditor;
            sandbox.stub(vscode.workspace, 'openTextDocument').resolves(fakeDoc);
            sandbox.stub(vscode.window, 'showTextDocument').resolves(fakeEditor);
            const opened = await openExecutionInspectorSampleFeature();
            assert.ok(opened);
            assert.strictEqual(store.getAllRuns().length, 0, 'Sample preview must not inject synthetic runs into the store');
            assert.strictEqual(controller.isOpen(), false, 'Sample preview must not open the Inspector panel');

            const snapshot: InspectorSnapshot = {
                ...buildInspectorSnapshot(store),
                isWorkspaceTrusted: true,
                hasWorkspaceFolders: true
            };
            const overviewState = classifyOverviewState(snapshot);
            assert.strictEqual(overviewState.kind, 'no-run');
            assert.ok(overviewState.actions.some(a => a.action === 'open-testing-view'));
            assert.ok(overviewState.actions.some(a => a.action === 'open-diagnostics'));

            const recentItems = recentTree.getChildren();
            assert.strictEqual(recentItems[0].label, 'No recent executions');
            assert.strictEqual(recentItems[0].command?.command, 'workbench.view.testing.focus');
        } finally {
            controller.dispose();
            currentTree.dispose();
            recentTree.dispose();
            symbolCache.dispose();
            store.dispose();
        }
    });

    test('No runner: missing executable, missing behave module, empty window, and process-error runs stay actionable without inconsistent state', async () => {
        const enoent = Object.assign(new Error('spawn behave ENOENT'), { code: 'ENOENT' });
        const spawnDiag = classifySpawnError(enoent, 'behave');
        assert.strictEqual(spawnDiag.kind, 'missing_executable');
        assert.match(spawnDiag.message, /behave/i);

        const missingModuleDiag = classifyRunnerOutputFailure("ModuleNotFoundError: No module named 'behave'", 1, 'python');
        assert.ok(missingModuleDiag);
        assert.strictEqual(missingModuleDiag!.kind, 'missing_behave');
        assert.match(missingModuleDiag!.message, /pip install behave/i);

        const store = new ExecutionResultStore();
        try {
            // Empty window without workspace folder
            const noFolderSnapshot: InspectorSnapshot = {
                ...buildInspectorSnapshot(store),
                isWorkspaceTrusted: true,
                hasWorkspaceFolders: false
            };
            const emptyWindowState = classifyOverviewState(noFolderSnapshot);
            assert.strictEqual(emptyWindowState.kind, 'unsupported');
            assert.strictEqual(emptyWindowState.title, 'No Workspace Folder Open');
            assert.ok(emptyWindowState.actions.some(a => a.action === 'open-testing-view'));
            assert.ok(emptyWindowState.actions.some(a => a.action === 'open-diagnostics'));

            // Simulated no-runner process error
            store.applyEvent({
                type: 'run_started',
                runId: 'no-runner-run',
                timestamp: 1000,
                framework: 'behave',
                mode: 'run',
                name: 'Missing Runner Test',
                workspaceId: 'file:///ws',
                workspaceName: 'ws',
                totalSelected: 1,
                capabilities: BEHAVE_CAPABILITIES
            });
            store.applyEvent({
                type: 'run_errored',
                runId: 'no-runner-run',
                timestamp: 1020,
                error: {
                    message: spawnDiag.message
                }
            });

            const erroredRun = store.getRun('no-runner-run');
            assert.strictEqual(erroredRun?.status, 'errored');
            const errSnapshot: InspectorSnapshot = {
                ...buildInspectorSnapshot(store),
                isWorkspaceTrusted: true,
                hasWorkspaceFolders: true
            };
            const errState = classifyOverviewState(errSnapshot);
            assert.strictEqual(errState.kind, 'process-error');
            assert.ok(errState.actions.some(a => a.action === 'toggle-output'));
            assert.ok(errState.actions.some(a => a.action === 'open-diagnostics'));
            assert.ok(errState.actions.some(a => a.action === 'open-execution-settings'));
        } finally {
            store.dispose();
        }
    });

    test('Unsupported capability: partial adapter run surfaces explicit capability limits cleanly without fabricating step telemetry', () => {
        const minimalCapabilities: ExecutionCapabilities = {
            scenarioStatus: true,
            stepStatus: false,
            stepDurations: false,
            stepTimestamps: false,
            hookDurations: false,
            structuredAssertionDiff: false,
            executionLogs: false,
            stepOutput: false,
            sourceNavigation: true,
            debugging: false,
            outlineExampleGranularity: false
        };

        const store = new ExecutionResultStore();
        const currentTree = new CurrentExecutionTreeProvider(store);
        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'minimal-adapter-run',
                timestamp: 2000,
                framework: 'MinimalSyntheticAdapter',
                mode: 'run',
                name: 'Minimal Capability Run',
                workspaceId: 'file:///ws',
                workspaceName: 'ws',
                totalSelected: 1,
                capabilities: minimalCapabilities
            });
            store.applyEvent({
                type: 'scenario_started',
                runId: 'minimal-adapter-run',
                scenarioId: 'sc-min-1',
                timestamp: 2010,
                featureName: 'Checkout',
                featureUri: 'file:///ws/features/checkout.feature',
                scenarioName: 'Apply standard shipping to an order',
                line: 9
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'minimal-adapter-run',
                scenarioId: 'sc-min-1',
                status: 'passed',
                durationMs: 42,
                endTime: 2052
            });
            store.applyEvent({
                type: 'run_finished',
                runId: 'minimal-adapter-run',
                status: 'passed',
                timestamp: 2060
            });

            const items = currentTree.getChildren();
            const notice = items.find(i => i.contextValue === 'limitedCapabilitiesNotice');
            assert.ok(notice, 'Sidebar must show Capabilities: Limited when adapter omits step/debug telemetry');
            assert.strictEqual(notice?.description, 'Limited');
            assert.strictEqual(notice?.command?.command, 'gherkinPowerTools.diagnoseWorkspace');

            const snapshot: InspectorSnapshot = {
                ...buildInspectorSnapshot(store),
                isWorkspaceTrusted: true,
                hasWorkspaceFolders: true
            };
            assert.strictEqual(classifyOverviewState(snapshot).kind, 'ready');
            const timelineState = classifyTimelineState(snapshot);
            assert.strictEqual(timelineState.kind, 'unsupported');
            assert.strictEqual(store.getRun('minimal-adapter-run')?.scenarios[0].steps.length, 0);
        } finally {
            currentTree.dispose();
            store.dispose();
        }
    });

    test('Failure paths: editor open/show failures and Restricted Mode never leave inconsistent state or start executions', async () => {
        const store = new ExecutionResultStore();
        const symbolCache = new SymbolCache();
        const controller = new ExecutionInspectorController(store, symbolCache, NOOP_RUNNER);

        try {
            // 1. openTextDocument failure
            const openStub = sandbox.stub(vscode.workspace, 'openTextDocument').rejects(new Error('Disk unavailable'));
            const showDocStub = sandbox.stub(vscode.window, 'showTextDocument');
            const warnStub = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
            const execSpy = sandbox.spy(vscode.commands, 'executeCommand');

            const res1 = await openExecutionInspectorSampleFeature();
            assert.strictEqual(res1, undefined);
            assert.strictEqual(openStub.calledOnce, true);
            assert.strictEqual(showDocStub.notCalled, true, 'showTextDocument must not be called if openTextDocument fails');
            assert.strictEqual(warnStub.calledOnce, true);
            assert.match(String(warnStub.firstCall.args[0]), /Disk unavailable/);
            assert.strictEqual(execSpy.callCount, 0);
            assert.strictEqual(store.getAllRuns().length, 0);
            assert.strictEqual(controller.isOpen(), false);

            // 2. showTextDocument failure after openTextDocument succeeds
            openStub.reset();
            openStub.resolves({ languageId: 'feature' } as unknown as vscode.TextDocument);
            showDocStub.rejects(new Error('Editor column closed'));
            warnStub.resetHistory();

            const res2 = await openExecutionInspectorSampleFeature();
            assert.strictEqual(res2, undefined);
            assert.strictEqual(warnStub.calledOnce, true);
            assert.match(String(warnStub.firstCall.args[0]), /Editor column closed/);
            assert.strictEqual(execSpy.callCount, 0);
            assert.strictEqual(store.getAllRuns().length, 0);
            assert.strictEqual(controller.isOpen(), false);

            // 3. Restricted Mode keeps execution blocked cleanly with Manage Workspace Trust shortcut
            const untrustedSnapshot: InspectorSnapshot = {
                ...buildInspectorSnapshot(store),
                isWorkspaceTrusted: false,
                hasWorkspaceFolders: true
            };
            const untrustedState = classifyOverviewState(untrustedSnapshot);
            assert.strictEqual(untrustedState.kind, 'unsupported');
            assert.ok(untrustedState.actions.some(a => a.action === 'open-manage-trust'));
        } finally {
            controller.dispose();
            symbolCache.dispose();
            store.dispose();
        }
    });
});
