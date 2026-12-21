import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { ExecutionCapabilities } from '../../executionInspector/models';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    CurrentExecutionTreeProvider,
    ExecutionAnalysisTreeProvider,
    RecentExecutionsTreeProvider
} from '../../executionInspector/sidebarProvider';
import { buildInspectorSnapshot } from '../../executionInspector/inspectorPanel';
import {
    classifyOverviewState,
    classifyTimelineState
} from '../../executionInspector/webview/emptyErrorStates';
import { InspectorSnapshot } from '../../executionInspector/webview/types';

function loadPackageJson(): any {
    const pkgPath = path.resolve(__dirname, '../../../package.json');
    return JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
}

suite('Execution Inspector Discoverability Audit Suite (DEV-007)', () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
    });

    teardown(() => {
        sandbox.restore();
    });

    test('Normal success case: exposes Inspector in native menus, palette, and walkthrough without duplicate icons or controllers', () => {
        const pkg = loadPackageJson();
        const contributes = pkg.contributes;

        // Exactly one Activity Bar container (no duplicate icons)
        const activityContainers = contributes.viewsContainers?.activitybar || [];
        assert.strictEqual(activityContainers.length, 1, 'Extension must contribute only one Activity Bar container');
        assert.strictEqual(activityContainers[0].id, 'gherkinExecution');

        // Native Testing view title bar has exactly one Inspector button (no duplicate buttons)
        const testingTitleEntries = (contributes.menus?.['view/title'] || []).filter(
            (m: any) => m.when === 'view == workbench.view.testing' && m.command === 'gherkinPowerTools.execution.openInspector'
        );
        assert.strictEqual(testingTitleEntries.length, 1, 'Testing view title must expose exactly one Open Execution Inspector action');

        // Feature editor context submenu exposes Open Execution Inspector cleanly
        const submenuEntries = contributes.menus?.['gherkinPowerTools.submenu'] || [];
        assert.ok(
            submenuEntries.some((m: any) => m.command === 'gherkinPowerTools.execution.openInspector'),
            'Feature context submenu must expose Open Execution Inspector'
        );

        // Command Palette hides context-only commands while keeping direct Inspector commands visible
        const declaredCommandIds = new Set<string>((contributes.commands || []).map((c: any) => c.command));
        assert.strictEqual(
            declaredCommandIds.has('gherkinPowerTools.internal.recordCompletion'),
            false,
            'Internal completion recorder must not be contributed to Command Palette'
        );
        const paletteMenu = contributes.menus?.commandPalette || [];
        for (const entry of paletteMenu) {
            assert.ok(
                declaredCommandIds.has(entry.command),
                `commandPalette menu item ${entry.command} must reference a contributed command`
            );
        }
        for (const hiddenCmd of [
            'gherkinPowerTools.execution.inspectTestItem',
            'gherkinPowerTools.testExplorerEditAndRun'
        ]) {
            assert.ok(
                paletteMenu.some((m: any) => m.command === hiddenCmd && m.when === 'false'),
                `Context-only command ${hiddenCmd} must be hidden from Command Palette`
            );
        }
        for (const publicCmd of [
            'gherkinPowerTools.execution.openInspector',
            'gherkinPowerTools.execution.inspectLatest',
            'gherkinPowerTools.execution.showOverview',
            'gherkinPowerTools.execution.showTimeline',
            'gherkinPowerTools.execution.showFailures',
            'gherkinPowerTools.execution.showOutput'
        ]) {
            assert.strictEqual(
                paletteMenu.some((m: any) => m.command === publicCmd && m.when === 'false'),
                false,
                `Public Inspector command ${publicCmd} must remain discoverable in Command Palette`
            );
        }

        // Dedicated Execution Inspector walkthrough step exists and points to a valid markdown file
        const behaveWalkthrough = (contributes.walkthroughs || []).find((w: any) => w.id === 'gherkinPowerTools.walkthrough.behave');
        assert.ok(behaveWalkthrough, 'Behave walkthrough must exist');
        const inspectorStep = (behaveWalkthrough.steps || []).find((s: any) => s.id === 'executionInspector');
        assert.ok(inspectorStep, 'Behave walkthrough must include dedicated executionInspector step');
        assert.strictEqual(inspectorStep.media?.markdown, 'assets/walkthrough/15_execution_inspector.md');
        assert.ok(inspectorStep.description.includes('command:gherkinPowerTools.execution.openInspector'));
        const mdPath = path.resolve(__dirname, '../../../', inspectorStep.media.markdown);
        assert.strictEqual(fs.existsSync(mdPath), true, 'Walkthrough markdown file must exist on disk');
    });

    test('Fresh install: first-run viewsWelcome, sidebar items, and Overview empty state explain how to run and inspect tests', () => {
        const pkg = loadPackageJson();
        const welcomeEntries = (pkg.contributes.viewsWelcome || []).filter(
            (w: any) => w.view === 'gherkinPowerTools.views.currentExecution'
        );
        const withWorkspaceWelcome = welcomeEntries.find((w: any) => w.when === 'workspaceFolderCount > 0');
        assert.ok(withWorkspaceWelcome, 'Current Execution view must provide fresh-install welcome for open workspaces');
        assert.ok(withWorkspaceWelcome.contents.includes('command:workbench.view.testing.focus'));
        assert.ok(withWorkspaceWelcome.contents.includes('command:gherkinPowerTools.execution.openInspector'));
        assert.ok(withWorkspaceWelcome.contents.includes('command:gherkinPowerTools.diagnoseWorkspace'));

        const store = new ExecutionResultStore();
        const currentTree = new CurrentExecutionTreeProvider(store);
        const recentTree = new RecentExecutionsTreeProvider(store);
        try {
            // Empty children lets VS Code display the native viewsWelcome onboarding panel
            if (vscode.workspace.isTrusted) {
                assert.deepStrictEqual(currentTree.getChildren(), []);
            }
            const recentItems = recentTree.getChildren();
            assert.strictEqual(recentItems[0].label, 'No recent executions');
            assert.strictEqual(recentItems[0].command?.command, 'workbench.view.testing.focus');

            const freshSnapshot: InspectorSnapshot = {
                ...buildInspectorSnapshot(store),
                isWorkspaceTrusted: true,
                hasWorkspaceFolders: true
            };
            const overviewState = classifyOverviewState(freshSnapshot);
            assert.strictEqual(overviewState.kind, 'no-run');
            assert.ok(overviewState.actions.some(a => a.action === 'open-testing-view'));
            assert.ok(overviewState.actions.some(a => a.action === 'open-diagnostics'));
        } finally {
            currentTree.dispose();
            recentTree.dispose();
            store.dispose();
        }
    });

    test('No project: empty window displays folder-open guidance in viewsWelcome and Overview without misleading run errors', () => {
        const pkg = loadPackageJson();
        const welcomeEntries = (pkg.contributes.viewsWelcome || []).filter(
            (w: any) => w.view === 'gherkinPowerTools.views.currentExecution'
        );
        const noFolderWelcome = welcomeEntries.find((w: any) => w.when === 'workspaceFolderCount == 0');
        assert.ok(noFolderWelcome, 'Current Execution view must provide dedicated welcome when no workspace folder is open');
        assert.ok(noFolderWelcome.contents.includes('command:workbench.action.files.openFolder'));
        assert.ok(noFolderWelcome.contents.includes('command:gherkinPowerTools.execution.openInspector'));

        const store = new ExecutionResultStore();
        try {
            const noFolderSnapshot: InspectorSnapshot = {
                ...buildInspectorSnapshot(store),
                isWorkspaceTrusted: true,
                hasWorkspaceFolders: false
            };
            const state = classifyOverviewState(noFolderSnapshot);
            assert.strictEqual(state.kind, 'unsupported');
            assert.strictEqual(state.title, 'No Workspace Folder Open');
            assert.ok(state.actions.some(a => a.action === 'open-testing-view'));
            assert.ok(state.actions.some(a => a.action === 'open-diagnostics'));
        } finally {
            store.dispose();
        }
    });

    test('Unsupported or partial framework: sidebar and Timeline communicate capability limits honestly without duplicate controllers', () => {
        const limitedCaps: ExecutionCapabilities = {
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
                runId: 'limited-fw-run',
                timestamp: 1000,
                framework: 'CustomCucumberAdapter',
                mode: 'run',
                name: 'Custom Suite',
                workspaceId: 'file:///ws',
                workspaceName: 'ws',
                totalSelected: 1,
                capabilities: limitedCaps
            });
            store.applyEvent({
                type: 'scenario_started',
                runId: 'limited-fw-run',
                scenarioId: 'sc-1',
                timestamp: 1010,
                featureName: 'Billing',
                featureUri: 'file:///ws/features/billing.feature',
                scenarioName: 'Charge card',
                line: 4
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'limited-fw-run',
                scenarioId: 'sc-1',
                status: 'passed',
                durationMs: 35,
                endTime: 1045
            });
            store.applyEvent({
                type: 'run_finished',
                runId: 'limited-fw-run',
                status: 'passed',
                timestamp: 1050
            });

            const items = currentTree.getChildren();
            const capItem = items.find(i => i.contextValue === 'limitedCapabilitiesNotice');
            assert.ok(capItem, 'Sidebar must surface limited framework capabilities honestly');
            assert.strictEqual(capItem?.label, 'Capabilities');
            assert.strictEqual(capItem?.description, 'Limited');
            assert.strictEqual(capItem?.command?.command, 'gherkinPowerTools.diagnoseWorkspace');
            assert.ok(String(capItem?.tooltip).includes('step-level status'));
            assert.ok(String(capItem?.tooltip).includes('execution logs'));
            assert.ok(String(capItem?.tooltip).includes('debugging'));

            const snapshot: InspectorSnapshot = {
                ...buildInspectorSnapshot(store),
                isWorkspaceTrusted: true,
                hasWorkspaceFolders: true
            };
            assert.strictEqual(classifyOverviewState(snapshot).kind, 'ready', 'Overview should remain usable with scenario-level results');
            assert.strictEqual(classifyTimelineState(snapshot).kind, 'unsupported', 'Timeline should report unsupported step-level telemetry cleanly');
        } finally {
            currentTree.dispose();
            store.dispose();
        }
    });

    test('Failure paths: invalid testItem lookup, Restricted Mode, and empty/error runs keep sidebar and Inspector state consistent', () => {
        const store = new ExecutionResultStore();
        const analysisTree = new ExecutionAnalysisTreeProvider(store);
        try {
            // Missing or unknown testItem lookup never throws or mutates store selection
            assert.strictEqual(store.findScenarioByTestItemId(''), undefined);
            assert.strictEqual(store.findScenarioByTestItemId('file:///missing.feature#scenario:999'), undefined);
            assert.strictEqual(store.getSelection().runId, undefined);

            // Restricted Mode produces safe guidance without allowing execution
            const untrustedSnapshot: InspectorSnapshot = {
                ...buildInspectorSnapshot(store),
                isWorkspaceTrusted: false,
                hasWorkspaceFolders: true
            };
            const untrustedState = classifyOverviewState(untrustedSnapshot);
            assert.strictEqual(untrustedState.kind, 'unsupported');
            assert.ok(untrustedState.actions.some(a => a.action === 'open-manage-trust'));

            // Execution Analysis tree never displays green pass checkmark before first run
            const items = analysisTree.getChildren();
            const failuresItem = items.find(i => String(i.label).startsWith('Failures'));
            assert.ok(failuresItem);
            assert.strictEqual((failuresItem?.iconPath as vscode.ThemeIcon).id, 'circle-outline');
        } finally {
            analysisTree.dispose();
            store.dispose();
        }
    });
});
