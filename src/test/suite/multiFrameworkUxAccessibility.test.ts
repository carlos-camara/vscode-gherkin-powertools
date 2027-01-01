import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { buildInspectorSnapshot, getExecutionInspectorHtml, getExecutionInspectorScript } from '../../executionInspector/inspectorPanel';
import { createDefaultInspectorUiState } from '../../executionInspector/models';
import { PYTEST_BDD_EXECUTION_CAPABILITIES } from '../../executionInspector/pytestOutcomes';
import { ExecutionResultStore } from '../../executionInspector/store';
import { classifyOverviewState, classifyTimelineState } from '../../executionInspector/webview/emptyErrorStates';
import { getExecutionInspectorStyles } from '../../executionInspector/webview/styles';
import { buildPytestBddBindingGraph } from '../../frameworks/pytestBddBindings';
import { normalizePytestBddCollectionPayload } from '../../frameworks/pytestBddCollection';
import { extractFeatureIdentitiesFromGherkinDocument } from '../../frameworks/identities';
import { classifyPytestBddFeatureForTree } from '../../frameworks/testExplorerMetadata';
import { parseGherkin } from '../../parser';
import { canonicalizeResourceUri } from '../../utils/uriCanonicalizer';
import { evaluatePytestBddToolchain } from '../../utils/toolchainMatrix';
import { getDashboardHtml, ProjectHealthMetrics } from '../../statistics';
import { GherkinTestController } from '../../testController';
import {
    computeRovingIndex,
    computeResponsiveViewportTier,
    createRestrainedAnnouncer,
    getOutlineCellCharBudget
} from '../../webview/accessibility';
import { generateWebviewNonce } from '../../webview/security';
import {
    buildPersistedInspectorViewState,
    computeWorkspaceStateSignature,
    loadPersistedInspectorState,
    parsePersistedInspectorViewState,
    savePersistedInspectorState
} from '../../webview/statePersistence';
import {
    THEME_FALLBACK_PALETTES,
    WebviewThemeKind,
    computeContrastRatio,
    getSharedWebviewThemeStyles,
    resolveThemeKindFromBodyClass
} from '../../webview/themeTokens';
import type { AntiPattern } from '../../antiPatternEngine';

const REPO_ROOT = path.resolve(__dirname, '../../../');
const BEHAVE_FEATURE_PATH = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'behave_project', 'features', 'core_parity.feature');
const PYTEST_FEATURE_PATH = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'pytest_bdd_project', 'features', 'core_parity.feature');

interface MockElement {
    tagName: string;
    id: string;
    innerHTML: string;
    textContent: string;
    attrs: Record<string, string>;
    style: Record<string, string>;
    disabled: boolean;
    focused: boolean;
    focus: () => void;
    getAttribute: (name: string) => string | null;
    setAttribute: (name: string, val: string) => void;
    removeAttribute: (name: string) => void;
    closest: (selector: string) => MockElement | null;
    contains: (child: unknown) => boolean;
    querySelector: (selector: string) => MockElement | null;
    querySelectorAll: (selector: string) => MockElement[];
    scrollIntoView: () => void;
    classList: {
        add: (...cls: string[]) => void;
        remove: (...cls: string[]) => void;
        contains: (cls: string) => boolean;
    };
}

function createInMemoryMemento(initial: Record<string, unknown> = {}): vscode.Memento & { store: Record<string, unknown> } {
    const store: Record<string, unknown> = { ...initial };
    return {
        store,
        keys: () => Object.keys(store),
        get<T>(key: string, defaultValue?: T): T {
            return (Object.prototype.hasOwnProperty.call(store, key) ? store[key] : defaultValue) as T;
        },
        async update(key: string, value: unknown): Promise<void> {
            if (value === undefined) {
                delete store[key];
            } else {
                store[key] = value;
            }
        }
    };
}

function createNoopDiagnostics(): vscode.DiagnosticCollection {
    return {
        name: 'multi-framework-ux-a11y',
        set: () => undefined,
        delete: () => undefined,
        clear: () => undefined,
        forEach: () => undefined,
        get: () => [],
        has: () => false,
        dispose: () => undefined
    } as unknown as vscode.DiagnosticCollection;
}

function buildMixedMultiRunStore(): ExecutionResultStore {
    const store = new ExecutionResultStore({ maxCompletedRuns: 10 });
    const now = 1_700_000_000_000;

    // Run #1: Behave passing run
    store.applyEvent({
        type: 'run_started',
        runId: 'ux-behave-1',
        name: 'Behave Core Parity',
        framework: 'Behave',
        mode: 'run',
        workspaceId: vscode.Uri.file(path.dirname(path.dirname(BEHAVE_FEATURE_PATH))).toString(),
        workspaceName: 'behave_project',
        capabilities: BEHAVE_CAPABILITIES,
        totalSelected: 1,
        timestamp: now
    });
    store.applyEvent({
        type: 'scenario_started',
        runId: 'ux-behave-1',
        scenarioId: 'behave-sc-1',
        featureId: 'behave-feat-1',
        featureName: 'Behave Parity Core',
        featureUri: vscode.Uri.file(BEHAVE_FEATURE_PATH).toString(),
        scenarioName: 'Parser types match deterministically',
        line: 7,
        timestamp: now + 5
    });
    store.applyEvent({
        type: 'step_finished',
        runId: 'ux-behave-1',
        scenarioId: 'behave-sc-1',
        stepId: 'behave-sc-1#step:0',
        keyword: 'Given',
        text: 'the parity ledger is initialized',
        status: 'passed',
        durationMs: 4,
        timingSource: 'framework',
        endTime: now + 10
    });
    store.applyEvent({
        type: 'scenario_finished',
        runId: 'ux-behave-1',
        scenarioId: 'behave-sc-1',
        status: 'passed',
        durationMs: 12,
        timingSource: 'framework',
        endTime: now + 20
    });
    store.applyEvent({ type: 'run_finished', runId: 'ux-behave-1', status: 'passed', timestamp: now + 25 });

    // Run #2: pytest-bdd run with setup failure, xfail, and outline row
    const longNodeId = `tests/test_core_parity.py::test_multi_block_pricing_check[${'very_long_param_segment_'.repeat(6)}]`;
    store.applyEvent({
        type: 'run_started',
        runId: 'ux-pytest-2',
        name: 'pytest-bdd Core Parity',
        framework: 'pytest-bdd',
        mode: 'run',
        workspaceId: vscode.Uri.file(path.dirname(path.dirname(PYTEST_FEATURE_PATH))).toString(),
        workspaceName: 'pytest_bdd_project',
        capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
        totalSelected: 3,
        timestamp: now + 100
    });
    store.applyEvent({
        type: 'scenario_started',
        runId: 'ux-pytest-2',
        scenarioId: 'pytest-sc-setup',
        featureId: 'pytest-feat-1',
        featureName: 'pytest-bdd Parity Core',
        featureUri: vscode.Uri.file(PYTEST_FEATURE_PATH).toString(),
        scenarioName: 'Fixture setup failure',
        bindingName: 'tests/test_core_parity.py::test_fixture_setup_failure',
        runtimeNodeId: 'tests/test_core_parity.py::test_fixture_setup_failure',
        line: 44,
        timestamp: now + 105
    });
    store.applyEvent({
        type: 'step_finished',
        runId: 'ux-pytest-2',
        scenarioId: 'pytest-sc-setup',
        stepId: 'pytest-sc-setup#hook:setup',
        keyword: 'Setup',
        text: 'pytest fixture setup',
        status: 'errored',
        isHook: true,
        timingSource: 'unavailable',
        endTime: now + 115,
        error: {
            message: 'RuntimeError: Deterministic pytest fixture setup failure',
            phase: 'setup',
            failureOrigin: 'setup',
            isHookOrProcessError: true
        }
    });
    store.applyEvent({
        type: 'scenario_finished',
        runId: 'ux-pytest-2',
        scenarioId: 'pytest-sc-setup',
        status: 'errored',
        failureOrigin: 'setup',
        failurePhase: 'setup',
        durationMs: 10,
        timingSource: 'framework',
        endTime: now + 120,
        error: {
            message: 'RuntimeError: Deterministic pytest fixture setup failure',
            phase: 'setup',
            failureOrigin: 'setup',
            isHookOrProcessError: true
        }
    });
    store.applyEvent({
        type: 'scenario_started',
        runId: 'ux-pytest-2',
        scenarioId: 'pytest-sc-xfail',
        featureId: 'pytest-feat-1',
        featureName: 'pytest-bdd Parity Core',
        featureUri: vscode.Uri.file(PYTEST_FEATURE_PATH).toString(),
        scenarioName: 'Expected failure via xfail marker',
        line: 29,
        timestamp: now + 125
    });
    store.applyEvent({
        type: 'scenario_finished',
        runId: 'ux-pytest-2',
        scenarioId: 'pytest-sc-xfail',
        status: 'skipped',
        outcomeAnnotation: 'xfail',
        skipReason: 'Deterministic expected failure',
        durationMs: 5,
        timingSource: 'framework',
        endTime: now + 130
    });
    store.applyEvent({
        type: 'scenario_started',
        runId: 'ux-pytest-2',
        scenarioId: 'pytest-sc-outline',
        featureId: 'pytest-feat-1',
        featureName: 'pytest-bdd Parity Core',
        featureUri: vscode.Uri.file(PYTEST_FEATURE_PATH).toString(),
        scenarioName: 'Multi-block pricing check with duplicate rows',
        isOutlineExample: true,
        exampleGroup: 'Standard tier',
        exampleGroupIndex: 0,
        exampleGroupLine: 14,
        exampleRowIndex: 0,
        exampleLabel: 'Standard tier #1',
        exampleColumns: ['label', 'quota', 'limit'],
        exampleValues: ['alice_' + 'x'.repeat(180), '10', '20'],
        exampleRowValues: `label=alice_${'x'.repeat(180)} | quota=10 | limit=20`,
        runtimeNodeId: longNodeId,
        customParameterId: 'custom_standard_row_1',
        line: 16,
        timestamp: now + 135
    });
    store.applyEvent({
        type: 'step_finished',
        runId: 'ux-pytest-2',
        scenarioId: 'pytest-sc-outline',
        stepId: 'pytest-sc-outline#step:0',
        keyword: 'Given',
        text: 'outline account has quota 10',
        status: 'passed',
        durationMs: 3,
        timingSource: 'framework',
        endTime: now + 140
    });
    store.applyEvent({
        type: 'scenario_finished',
        runId: 'ux-pytest-2',
        scenarioId: 'pytest-sc-outline',
        status: 'passed',
        durationMs: 8,
        timingSource: 'framework',
        endTime: now + 145
    });
    store.applyEvent({ type: 'run_finished', runId: 'ux-pytest-2', status: 'failed', timestamp: now + 150 });
    return store;
}

function makeMixedDashboardMetrics(): ProjectHealthMetrics {
    return {
        totalFiles: 4,
        totalFeatures: 4,
        totalScenarios: 12,
        totalBackgrounds: 2,
        totalSteps: 36,
        totalTags: 8,
        averageScenarioLength: 3,
        averageBackgroundLength: 1,
        largestFeatures: [{ uri: vscode.Uri.file(PYTEST_FEATURE_PATH).toString(), name: 'pytest-bdd Parity Core', size: 10, line: 1 }],
        largestScenarios: [{ uri: vscode.Uri.file(PYTEST_FEATURE_PATH).toString(), name: 'Fixture setup failure', size: 2, line: 44 }],
        undefinedSteps: [],
        tagFrequencies: [{ name: '@passing', count: 5, files: [vscode.Uri.file(PYTEST_FEATURE_PATH).toString()] }],
        stepAnalysis: {
            totalStepDefs: 14,
            unusedSteps: [],
            duplicatedSteps: [],
            ambiguousSteps: []
        },
        parseErrors: [],
        frameworkSummary: {
            frameworksDetected: ['behave', 'pytest-bdd'],
            featureCountsByFramework: { behave: 2, pytestBdd: 2, ambiguous: 0 },
            staticCompleteness: 'partial',
            uncertainStepCount: 2,
            unboundFeatureCount: 1,
            dynamicBindingCount: 1,
            uncertainties: [
                {
                    kind: 'dynamic_binding',
                    uri: 'file:///ws/tests/test_dynamic.py',
                    line: 4,
                    message: 'Dynamic scenarios() target cannot be resolved statically.'
                }
            ]
        },
        scores: {
            health: 91,
            maintainability: 94,
            complexity: 14,
            maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
            complexityPenalties: { scenarioLength: 6, largestScenario: 4, backgroundLength: 2, largestFeature: 2 }
        }
    };
}

suite('Multi-Framework VS Code UX, Split Layout & Accessibility Suite', () => {
    const disposables: vscode.Disposable[] = [];

    teardown(async () => {
        while (disposables.length > 0) {
            try {
                disposables.pop()?.dispose();
            } catch {
                // Ignore cleanup errors
            }
        }
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    });

    test('Real Extension Host: activates cleanly, opens Behave + pytest-bdd fixtures in live split editors, and surfaces accessible Test Explorer states', async () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
        const ext = vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`);
        assert.ok(ext, 'Extension must be discoverable in the live VS Code Extension Host');
        if (!ext.isActive) {
            await ext.activate();
        }
        assert.strictEqual(ext.isActive, true);

        // Live split-editor layout: reset any prior workbench editors and open real Behave and pytest-bdd feature files side-by-side
        await vscode.commands.executeCommand('workbench.action.closeAllEditors');
        const behaveDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(BEHAVE_FEATURE_PATH));
        const pytestDoc = await vscode.workspace.openTextDocument(vscode.Uri.file(PYTEST_FEATURE_PATH));
        const editorLeft = await vscode.window.showTextDocument(behaveDoc, {
            viewColumn: vscode.ViewColumn.One,
            preview: false
        });
        const editorRight = await vscode.window.showTextDocument(pytestDoc, {
            viewColumn: vscode.ViewColumn.Two,
            preview: false
        });

        assert.strictEqual(editorLeft.viewColumn, vscode.ViewColumn.One, 'Behave fixture should open in ViewColumn.One');
        assert.strictEqual(editorRight.viewColumn, vscode.ViewColumn.Two, 'pytest-bdd fixture should open side-by-side in ViewColumn.Two');

        const tabGroups = vscode.window.tabGroups.all;
        assert.ok(tabGroups.length >= 2, `Expected at least 2 split editor groups, got ${tabGroups.length}`);
        const groupOne = tabGroups.find(g => g.viewColumn === vscode.ViewColumn.One);
        const groupTwo = tabGroups.find(g => g.viewColumn === vscode.ViewColumn.Two);
        assert.ok(groupOne, 'Split editor ViewColumn.One group must exist');
        assert.ok(groupTwo, 'Split editor ViewColumn.Two group must exist');
        const hasUriInGroup = (group: vscode.TabGroup, expectedUri: vscode.Uri) =>
            group.tabs.some(tab => tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === expectedUri.toString());
        assert.ok(hasUriInGroup(groupOne, behaveDoc.uri), 'Behave fixture tab must be open in split group 1');
        assert.ok(hasUriInGroup(groupTwo, pytestDoc.uri), 'pytest-bdd fixture tab must be open in split group 2');

        // Focus-switching back to ViewColumn.One preserves both split groups
        const refocusedEditor = await vscode.window.showTextDocument(behaveDoc, {
            viewColumn: vscode.ViewColumn.One,
            preview: false,
            preserveFocus: false
        });
        assert.strictEqual(
            refocusedEditor.document.uri.toString(),
            behaveDoc.uri.toString(),
            'Focusing split group 1 should target the Behave feature editor'
        );
        assert.strictEqual(
            refocusedEditor.viewColumn,
            vscode.ViewColumn.One,
            'Refocused Behave editor should remain in ViewColumn.One'
        );
        const refreshedGroupOne = vscode.window.tabGroups.all.find(g => g.viewColumn === vscode.ViewColumn.One);
        assert.ok(
            refreshedGroupOne?.activeTab?.input instanceof vscode.TabInputText &&
            refreshedGroupOne.activeTab.input.uri.toString() === behaveDoc.uri.toString(),
            'ViewColumn.One active tab should remain the Behave feature'
        );
        assert.ok(vscode.window.tabGroups.all.length >= 2, 'Switching focus between split editors must preserve both groups');

        // Test Explorer multi-framework state labels convey text status without relying on color alone
        const pytestProjectRoot = path.dirname(path.dirname(PYTEST_FEATURE_PATH));
        const pytestRootCanon = canonicalizeResourceUri(vscode.Uri.file(pytestProjectRoot).toString());
        const pytestFeatCanon = canonicalizeResourceUri(vscode.Uri.file(PYTEST_FEATURE_PATH).toString());
        const parsedPytestFeat = await parseGherkin(fs.readFileSync(PYTEST_FEATURE_PATH, 'utf8'));
        assert.ok(parsedPytestFeat.document);
        const extractedScenarios = extractFeatureIdentitiesFromGherkinDocument(pytestFeatCanon, parsedPytestFeat.document!);
        const testCorePyPath = path.join(pytestProjectRoot, 'tests', 'test_core_parity.py');

        const boundGraph = buildPytestBddBindingGraph({
            projectRootUri: pytestRootCanon,
            configFiles: [{ fileName: 'pyproject.toml', content: fs.readFileSync(path.join(pytestProjectRoot, 'pyproject.toml'), 'utf8') }],
            features: [{ uri: pytestFeatCanon, relativePath: 'features/core_parity.feature', scenarios: extractedScenarios }],
            modules: [{ uri: canonicalizeResourceUri(vscode.Uri.file(testCorePyPath).toString()), relativePath: 'tests/test_core_parity.py', source: fs.readFileSync(testCorePyPath, 'utf8') }]
        });
        const unboundGraph = buildPytestBddBindingGraph({
            projectRootUri: pytestRootCanon,
            configFiles: [],
            features: [{ uri: pytestFeatCanon, relativePath: 'features/core_parity.feature', scenarios: extractedScenarios }],
            modules: []
        });

        const uncollectedMeta = classifyPytestBddFeatureForTree({
            fileName: 'core_parity.feature',
            featureCanonicalUri: pytestFeatCanon,
            projectRootCanonicalUri: pytestRootCanon,
            bindingGraph: boundGraph
        });
        const unboundMeta = classifyPytestBddFeatureForTree({
            fileName: 'core_parity.feature',
            featureCanonicalUri: pytestFeatCanon,
            projectRootCanonicalUri: pytestRootCanon,
            bindingGraph: unboundGraph
        });
        const normalizedErrCol = normalizePytestBddCollectionPayload(
            {
                schemaVersion: 1,
                exitStatus: 2,
                rootPath: pytestProjectRoot,
                bddItems: [],
                ordinaryPytestItemCount: 0,
                deselectedBddCount: 0,
                deselectedOrdinaryCount: 0,
                collectionErrors: [{ nodeid: 'conftest.py', message: 'broken conftest.py' }]
            },
            {
                projectRootPath: pytestProjectRoot,
                projectRootCanonicalUri: pytestRootCanon,
                collectionId: 'col-err-1'
            }
        );
        assert.strictEqual(normalizedErrCol.ok, true);
        const errorMeta = classifyPytestBddFeatureForTree({
            fileName: 'core_parity.feature',
            featureCanonicalUri: pytestFeatCanon,
            projectRootCanonicalUri: pytestRootCanon,
            bindingGraph: boundGraph,
            collectionReport: normalizedErrCol.ok ? normalizedErrCol.report : undefined
        });

        assert.strictEqual(uncollectedMeta.metadata.state, 'static_uncollected');
        assert.strictEqual(uncollectedMeta.metadata.runnable, false, 'Static uncollected pytest-bdd item must disable Run until collected');
        assert.ok(uncollectedMeta.featureDescription.includes('pytest-bdd'), 'TestItem description must identify framework');
        assert.strictEqual(unboundMeta.metadata.state, 'unbound');
        assert.ok(unboundMeta.featureDescription.toLowerCase().includes('unbound'));
        assert.strictEqual(errorMeta.metadata.state, 'collection_error');
        assert.ok((errorMeta.errorMessage || '').includes('conftest.py'));

        // Live GherkinTestController parses real committed pytest-bdd feature into native tree
        const cfgService = new ConfigurationService(createNoopDiagnostics(), { async load() { return null; } });
        const ctrl = new GherkinTestController(
            { subscriptions: [] } as unknown as vscode.ExtensionContext,
            cfgService,
            `ux-a11y-ctrl-${Date.now()}`
        );
        disposables.push(ctrl);
        const priv = ctrl as unknown as {
            getOrCreateFile: (uri: vscode.Uri) => vscode.TestItem;
            parseTestsInFileContents: (item: vscode.TestItem) => Promise<void>;
        };
        const fileItem = priv.getOrCreateFile(vscode.Uri.file(PYTEST_FEATURE_PATH));
        await priv.parseTestsInFileContents(fileItem);
        assert.strictEqual(fileItem.children.size, 1, 'Committed pytest-bdd feature should populate native Testing tree');
    });

    test('Keyboard navigation and ARIA semantics work across mixed Behave/pytest-bdd Execution Inspector and Health Dashboard', () => {
        const store = buildMixedMultiRunStore();
        disposables.push(store);
        store.selectRun('ux-pytest-2');
        store.selectTab('overview');
        const snap = buildInspectorSnapshot(store, 'ux-pytest-2', true);
        const nonce = generateWebviewNonce();
        const inspectorHtml = getExecutionInspectorHtml({
            initialSnapshot: snap,
            nonce,
            cspSource: 'vscode-webview://ux-test'
        });

        // Structural ARIA landmarks, tablist, keyboard-accessible controls, and live region
        assert.ok(inspectorHtml.includes('id="ei-live-region"'), 'Inspector must expose an aria-live region');
        assert.ok(inspectorHtml.includes('aria-live="polite"'), 'Live region must be polite so screen readers are not flooded');
        assert.ok(inspectorHtml.includes('role="main"') || inspectorHtml.includes('<main'), 'Inspector must expose main landmark');

        // Roving tabindex math and restrained announcer behavior
        assert.strictEqual(computeRovingIndex(0, 4, 'ArrowRight', { wrap: true }), 1);
        assert.strictEqual(computeRovingIndex(3, 4, 'ArrowRight', { wrap: true }), 0);
        assert.strictEqual(computeRovingIndex(0, 4, 'End', { wrap: true }), 3);
        assert.strictEqual(computeRovingIndex(2, 4, 'Home', { wrap: true }), 0);

        let fakeNow = 1000;
        const announcer = createRestrainedAnnouncer({ minIntervalMs: 250, now: () => fakeNow });
        assert.strictEqual(announcer.announce('Selected pytest-bdd run'), 'Selected pytest-bdd run');
        fakeNow = 1050;
        assert.strictEqual(announcer.announce('Selected pytest-bdd run'), null, 'Restrained announcer must suppress duplicate spam bursts');
        fakeNow = 1400;
        assert.strictEqual(announcer.announce('Switched to Failures tab'), 'Switched to Failures tab');

        // Mount Inspector client script in VM and exercise real keyboard tab switching & Escape
        const script = getExecutionInspectorScript(snap);
        const listeners: Record<string, Array<(ev: any) => void>> = {};
        const posted: unknown[] = [];
        let activeEl: MockElement | null = null;

        const makeEl = (tag: string, id: string, attrs: Record<string, string> = {}): MockElement => {
            const classes = new Set<string>();
            const el: MockElement = {
                tagName: tag.toUpperCase(),
                id,
                innerHTML: '',
                textContent: '',
                attrs: { ...attrs },
                style: {},
                disabled: false,
                focused: false,
                focus: () => {
                    activeEl = el;
                    el.focused = true;
                },
                getAttribute: (name: string) => (name in el.attrs ? el.attrs[name] : null),
                setAttribute: (name: string, val: string) => { el.attrs[name] = val; },
                removeAttribute: (name: string) => { delete el.attrs[name]; },
                closest: (sel: string) => {
                    if (sel === '[role="tab"]' && el.attrs.role === 'tab') return el;
                    return null;
                },
                contains: () => false,
                querySelector: () => null,
                querySelectorAll: () => [],
                scrollIntoView: () => undefined,
                classList: {
                    add: (...c: string[]) => c.forEach(x => classes.add(x)),
                    remove: (...c: string[]) => c.forEach(x => classes.delete(x)),
                    contains: (c: string) => classes.has(c)
                }
            };
            return el;
        };

        const tabOverview = makeEl('button', 'tab-overview', { role: 'tab', 'data-action': 'select-tab', 'data-tab': 'overview', tabindex: '0' });
        const tabTimeline = makeEl('button', 'tab-timeline', { role: 'tab', 'data-action': 'select-tab', 'data-tab': 'timeline', tabindex: '-1' });
        const tabFailures = makeEl('button', 'tab-failures', { role: 'tab', 'data-action': 'select-tab', 'data-tab': 'failures', tabindex: '-1' });
        const tabOutput = makeEl('button', 'tab-output', { role: 'tab', 'data-action': 'select-tab', 'data-tab': 'output', tabindex: '-1' });
        const allTabs = [tabOverview, tabTimeline, tabFailures, tabOutput];

        const toolbarSlot = makeEl('div', 'ei-toolbar-slot');
        toolbarSlot.contains = (child: unknown) => allTabs.includes(child as MockElement);
        const mainSlot = makeEl('main', 'ei-main-slot');
        const mainContent = makeEl('div', 'ei-main-content');
        const outputSlot = makeEl('div', 'ei-output-slot');
        const liveRegion = makeEl('div', 'ei-live-region');
        const mapPopover = makeEl('div', 'map-popover');
        const app = makeEl('div', 'app');
        app.querySelectorAll = (sel: string) => (sel === '[role="tab"]' ? allTabs : []);

        const byId: Record<string, MockElement> = {
            app,
            'ei-toolbar-slot': toolbarSlot,
            'ei-main-slot': mainSlot,
            'ei-main-content': mainContent,
            'ei-output-slot': outputSlot,
            'ei-live-region': liveRegion,
            'map-popover': mapPopover,
            'tab-overview': tabOverview,
            'tab-timeline': tabTimeline,
            'tab-failures': tabFailures
        };

        vm.runInNewContext(script, {
            acquireVsCodeApi: () => ({
                postMessage: (m: unknown) => posted.push(m),
                getState: () => undefined,
                setState: () => undefined
            }),
            document: {
                get activeElement() { return activeEl; },
                getElementById: (id: string) => byId[id] || null,
                querySelector: (sel: string) => (sel === '[role="tablist"]' ? app : null),
                querySelectorAll: (sel: string) => (sel === '[role="tab"]' ? allTabs : []),
                addEventListener: (type: string, fn: (ev: any) => void) => {
                    if (!listeners[type]) listeners[type] = [];
                    listeners[type].push(fn);
                }
            },
            window: {
                innerWidth: 1100,
                innerHeight: 800,
                matchMedia: () => ({ matches: false }),
                addEventListener: () => undefined
            },
            Date,
            setTimeout,
            clearTimeout,
            setInterval,
            clearInterval,
            Map,
            Set,
            WeakMap
        });

        // Verify Overview rendered pytest-bdd run + setup failure + xfail metadata cleanly
        const renderedMain = mainContent.innerHTML || mainSlot.innerHTML;
        assert.ok(renderedMain.includes('pytest-bdd'), 'Inspector overview must display pytest-bdd framework identity');
        assert.ok(toolbarSlot.innerHTML.includes('role="tablist"'), 'Inspector toolbar must render accessible tablist');

        // ArrowRight from Overview tab moves focus to Timeline tab and notifies host
        let prevented = false;
        (listeners['keydown'] || []).forEach(fn => fn({
            key: 'ArrowRight',
            target: tabOverview,
            ctrlKey: false,
            metaKey: false,
            altKey: false,
            preventDefault: () => { prevented = true; }
        }));
        assert.strictEqual(prevented, true, 'ArrowRight on tablist must be handled by roving focus');
        assert.strictEqual(activeEl, tabTimeline, 'ArrowRight on Overview tab must focus Timeline tab');
        assert.ok(
            posted.some(m => (m as { type?: string; tab?: string }).type === 'selectTab' && (m as { tab?: string }).tab === 'timeline'),
            'Keyboard tab navigation must emit selectTab(timeline) message'
        );

        // End jumps to Failures tab; Home returns to Overview tab
        let endPrevented = false;
        (listeners['keydown'] || []).forEach(fn => fn({
            key: 'End',
            target: tabTimeline,
            ctrlKey: false,
            metaKey: false,
            altKey: false,
            preventDefault: () => { endPrevented = true; }
        }));
        assert.strictEqual(endPrevented, true, 'End on tablist must be handled by roving focus');
        assert.strictEqual(activeEl, tabFailures, 'End key on tablist must focus Failures tab');

        let homePrevented = false;
        (listeners['keydown'] || []).forEach(fn => fn({
            key: 'Home',
            target: tabFailures,
            ctrlKey: false,
            metaKey: false,
            altKey: false,
            preventDefault: () => { homePrevented = true; }
        }));
        assert.strictEqual(homePrevented, true, 'Home on tablist must be handled by roving focus');
        assert.strictEqual(activeEl, tabOverview, 'Home key on tablist must return focus to Overview tab');

        // Multi-framework Health Dashboard accessibility checks
        const dashMetrics = makeMixedDashboardMetrics();
        const dashRecs: AntiPattern[] = [
            {
                id: 'static-analysis-completeness',
                title: 'Partial Static BDD Analysis',
                category: 'Reliability',
                severity: 'info',
                explanation: 'Static analysis is partial (1 uncertainty notice).',
                rationale: 'Dynamic bindings require trusted pytest collection.',
                suggestedFix: 'Use static @scenario/scenarios() bindings.',
                affectedFiles: ['file:///ws/tests/test_dynamic.py']
            }
        ];
        const dashHtml = getDashboardHtml(dashMetrics, dashRecs, '1.9.0', [], 0, {
            nonce,
            cspSource: 'vscode-webview://ux-test'
        });
        assert.ok(
            dashHtml.includes('aria-label="Detected BDD frameworks: behave, pytest-bdd"'),
            'Mixed Dashboard framework badge must expose descriptive aria-label'
        );
        assert.ok(
            dashHtml.includes('tabindex="0" role="status"') && dashHtml.includes('Partial Static Analysis (1)'),
            'Partial Static Analysis badge must be keyboard-focusable with role="status"'
        );
        assert.ok(dashHtml.includes('aria-label="Refresh Dashboard"'), 'Dashboard refresh button must have aria-label');
        assert.ok(dashHtml.includes('<main'), 'Dashboard must expose a <main> landmark');
    });

    test('Light, Dark, High Contrast Dark, High Contrast Light, and Forced Colors cover multi-framework Inspector and Dashboard elements', () => {
        // Live VS Code activeColorTheme API & subscription
        const validKinds = new Set<vscode.ColorThemeKind>([
            vscode.ColorThemeKind.Light,
            vscode.ColorThemeKind.Dark,
            vscode.ColorThemeKind.HighContrast,
            vscode.ColorThemeKind.HighContrastLight
        ]);
        assert.ok(validKinds.has(vscode.window.activeColorTheme.kind));
        const themeSub = vscode.window.onDidChangeActiveColorTheme(() => undefined);
        themeSub.dispose();

        // All 4 body classes resolve accurately and fallback palettes satisfy WCAG AA (>= 4.5:1)
        assert.strictEqual(resolveThemeKindFromBodyClass('vscode-dark'), 'dark');
        assert.strictEqual(resolveThemeKindFromBodyClass('vscode-light'), 'light');
        assert.strictEqual(resolveThemeKindFromBodyClass('vscode-high-contrast'), 'high-contrast-dark');
        assert.strictEqual(resolveThemeKindFromBodyClass('vscode-high-contrast-light'), 'high-contrast-light');

        const kinds: WebviewThemeKind[] = ['dark', 'light', 'high-contrast-dark', 'high-contrast-light'];
        for (const kind of kinds) {
            const p = THEME_FALLBACK_PALETTES[kind];
            assert.ok((computeContrastRatio(p.fg, p.bg) ?? 0) >= 4.5, `${kind} fg/bg must meet WCAG AA`);
            assert.ok((computeContrastRatio(p.fg, p.card) ?? 0) >= 4.5, `${kind} fg/card must meet WCAG AA`);
            assert.ok((computeContrastRatio(p.muted, p.bg) ?? 0) >= 4.5, `${kind} muted/bg must meet WCAG AA`);
        }

        // High contrast + forced-colors border rules cover multi-framework pills, banners, and dashboard badges
        const sharedCss = getSharedWebviewThemeStyles();
        const inspectorCss = getExecutionInspectorStyles();
        assert.ok(sharedCss.includes('body.vscode-high-contrast'));
        assert.ok(sharedCss.includes('body.vscode-high-contrast-light'));
        assert.ok(sharedCss.includes('@media (forced-colors: active)'));
        assert.ok(inspectorCss.includes('body.vscode-high-contrast .meta-pill'), 'Inspector high-contrast must border .meta-pill');
        assert.ok(inspectorCss.includes('body.vscode-high-contrast .banner'), 'Inspector high-contrast must border .banner');
        assert.ok(inspectorCss.includes('.map-cell, .meta-pill, .banner'), 'Forced-colors must border pills and banners');

        const dashHtml = getDashboardHtml(makeMixedDashboardMetrics(), [], '1.9.0', [], 0, {
            nonce: generateWebviewNonce(),
            cspSource: 'vscode-webview://ux-test'
        });
        assert.ok(dashHtml.includes('body.vscode-high-contrast .header .badge'), 'Dashboard high-contrast must border header badges');
        assert.ok(dashHtml.includes('body.vscode-high-contrast .badge-suppressed'), 'Dashboard high-contrast must border partial/suppressed badges');
    });

    test('Responsive split tiers, missing packages, process errors, cancellation, untrusted mode, and reload state persistence behave safely', async () => {
        // 1. Responsive viewport tiers & outline cell character budgets scale for split panes
        assert.strictEqual(computeResponsiveViewportTier(360), 'compact');
        assert.strictEqual(computeResponsiveViewportTier(720), 'medium');
        assert.strictEqual(computeResponsiveViewportTier(1280), 'wide');
        assert.ok(
            getOutlineCellCharBudget('compact') < getOutlineCellCharBudget('wide'),
            'Compact split editor must enforce a tighter outline cell character budget than wide viewports'
        );

        // 2. Missing pytest-bdd package produces clear, actionable offline guidance without fabricating support
        const missingPkg = evaluatePytestBddToolchain({
            pythonVersion: '3.13.17',
            pytestVersion: '9.2.0',
            pytestBddVersion: undefined,
            offline: true
        });
        assert.strictEqual(missingPkg.supported, false);
        assert.strictEqual(missingPkg.reasonCode, 'missing_pytest_bdd');
        assert.ok(missingPkg.message.toLowerCase().includes('pytest-bdd'));

        // 3. Empty/error/cancelled/untrusted state classification produces actionable, truthful descriptors
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        disposables.push(store);

        // Untrusted workspace empty state
        const untrustedSnap = {
            ...buildInspectorSnapshot(store, undefined, true),
            isWorkspaceTrusted: false,
            hasWorkspaceFolders: true
        };
        const untrustedDesc = classifyOverviewState(untrustedSnap);
        assert.strictEqual(untrustedDesc.kind, 'unsupported');
        assert.ok(untrustedDesc.actions.some(a => a.action === 'open-manage-trust'));

        // Process error state (e.g. missing pytest-bdd runtime or broken conftest)
        store.applyEvent({
            type: 'run_started',
            runId: 'ux-err-run',
            name: 'pytest-bdd Broken Conftest',
            framework: 'pytest-bdd',
            mode: 'run',
            workspaceId: 'file:///ws',
            capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
            totalSelected: 1,
            timestamp: Date.now()
        });
        store.applyEvent({
            type: 'run_errored',
            runId: 'ux-err-run',
            timestamp: Date.now() + 5,
            error: {
                message: 'ModuleNotFoundError: No module named pytest_bdd',
                isHookOrProcessError: true
            }
        });
        store.applyEvent({
            type: 'run_finished',
            runId: 'ux-err-run',
            status: 'errored',
            timestamp: Date.now() + 10
        });
        const errSnap = buildInspectorSnapshot(store, 'ux-err-run', true);
        const errDesc = classifyOverviewState(errSnap);
        assert.strictEqual(errDesc.kind, 'process-error');
        assert.ok(errDesc.description.includes('pytest_bdd'));
        assert.ok(errDesc.actions.some(a => a.action === 'open-diagnostics'));
        assert.ok(errDesc.actions.some(a => a.action === 'open-execution-settings'));

        // Cancelled before results state
        store.applyEvent({
            type: 'run_started',
            runId: 'ux-cancel-run',
            name: 'pytest-bdd Cancelled Run',
            framework: 'pytest-bdd',
            mode: 'run',
            workspaceId: 'file:///ws',
            capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
            totalSelected: 3,
            timestamp: Date.now() + 20
        });
        store.applyEvent({
            type: 'run_finished',
            runId: 'ux-cancel-run',
            status: 'cancelled',
            timestamp: Date.now() + 30
        });
        const cancelSnap = buildInspectorSnapshot(store, 'ux-cancel-run', true);
        assert.strictEqual(classifyOverviewState(cancelSnap).kind, 'cancelled');
        assert.strictEqual(classifyTimelineState(cancelSnap).kind, 'cancelled');

        // 4. Reload persistence: save, restore cleanly across simulated reload, and recover from corrupted payload
        const memento = createInMemoryMemento();
        const wsSig = computeWorkspaceStateSignature([vscode.Uri.file(REPO_ROOT).toString()]);
        const saved = buildPersistedInspectorViewState(
            wsSig,
            { tab: 'failures', showOutput: true },
            { ...createDefaultInspectorUiState(), mapFilter: 'failed' }
        );
        await savePersistedInspectorState(memento, saved);
        const restored = loadPersistedInspectorState(memento, wsSig);
        assert.ok(restored, 'Persisted Inspector view state must restore cleanly after simulated reload');
        assert.strictEqual(restored!.tab, 'failures');
        assert.strictEqual(restored!.showOutput, true);
        assert.strictEqual(restored!.uiPreferences.mapFilter, 'failed');

        // Corrupted or future-version payload degrades safely to undefined without throwing
        assert.strictEqual(parsePersistedInspectorViewState({ version: 999, tab: 'bogus' }, wsSig), undefined);
        assert.strictEqual(parsePersistedInspectorViewState('not-an-object', wsSig), undefined);
    });

    test('Execution Inspector progress bar and contextual help controls expose valid ARIA roles, accessible names, Escape dismissal, and focus return in Overview and Timeline', () => {
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        disposables.push(store);

        const baseTs = 1_700_000_000_000;
        const runId = 'a11y-18-cases';
        store.applyEvent({
            type: 'run_started',
            runId,
            name: 'Checkout Regression Suite',
            framework: 'pytest-bdd',
            mode: 'run',
            workspaceId: 'file:///ws/project',
            workspaceName: 'project',
            capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
            totalSelected: 18,
            timestamp: baseTs
        });
        for (let i = 1; i <= 18; i++) {
            const scId = `sc-${i}`;
            const feat = i <= 9 ? 'Checkout' : 'Inventory';
            const featUri = `file:///ws/project/features/${feat.toLowerCase()}.feature`;
            store.applyEvent({
                type: 'scenario_started',
                runId,
                scenarioId: scId,
                scenarioName: `Case ${i}`,
                featureName: feat,
                featureUri: featUri,
                line: i * 4,
                timestamp: baseTs + i * 10
            });
            store.applyEvent({
                type: 'step_started',
                runId,
                scenarioId: scId,
                stepId: `${scId}-st-1`,
                keyword: 'Given',
                text: `precondition ${i}`,
                location: { uri: featUri, line: i * 4 + 1 },
                timestamp: baseTs + i * 10 + 1
            });
            store.applyEvent({
                type: 'step_finished',
                runId,
                scenarioId: scId,
                stepId: `${scId}-st-1`,
                text: `precondition ${i}`,
                status: i === 18 ? 'failed' : 'passed',
                durationMs: 12 + i,
                error: i === 18 ? { message: 'AssertionError: expected 200' } : undefined,
                endTime: baseTs + i * 10 + 5
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId,
                scenarioId: scId,
                status: i === 18 ? 'failed' : 'passed',
                durationMs: 15 + i,
                endTime: baseTs + i * 10 + 6
            });
        }
        store.applyEvent({
            type: 'run_finished',
            runId,
            status: 'failed',
            timestamp: baseTs + 500
        });

        const assertNoProhibitedAriaLabel = (html: string, viewLabel: string) => {
            const allowedNamedRoles = new Set([
                'region', 'group', 'img', 'status', 'progressbar', 'listbox', 'navigation',
                'tablist', 'tab', 'dialog', 'alertdialog', 'tooltip', 'table', 'grid',
                'treegrid', 'application', 'article', 'complementary', 'contentinfo',
                'form', 'main', 'search', 'banner', 'button', 'checkbox', 'combobox',
                'link', 'menuitem', 'option', 'radio', 'slider', 'spinbutton', 'switch', 'textbox'
            ]);
            const genericTagRe = /<(span|div)\b([^>]*)>/gi;
            let m: RegExpExecArray | null;
            while ((m = genericTagRe.exec(html)) !== null) {
                const tag = m[1].toLowerCase();
                const attrs = m[2];
                if (!/\baria-label(?:ledby)?\s*=/.test(attrs)) {
                    continue;
                }
                const roleMatch = attrs.match(/\brole\s*=\s*"([^"]+)"/i);
                const role = roleMatch ? roleMatch[1].trim().toLowerCase() : '';
                assert.ok(
                    role && allowedNamedRoles.has(role),
                    `${viewLabel}: <${tag}> with aria-label/aria-labelledby must have a naming-permitted ARIA role (found role="${role}" in <${tag}${attrs}>)`
                );
            }
        };

        const runInspectorView = (tab: 'overview' | 'timeline' | 'failures') => {
            if (tab === 'timeline') {
                store.selectScenario('sc-1', 'timeline');
            } else if (tab === 'failures') {
                store.selectScenario('sc-18', 'failures');
            } else {
                store.selectTab('overview');
            }
            const snap = buildInspectorSnapshot(store, runId, true);
            const script = getExecutionInspectorScript(snap);

            const listeners: Record<string, Array<(ev: any) => void>> = {};
            let activeEl: any = null;
            let liveAnnouncementCount = 0;

            const makeEl = (tag: string, id = '', initialAttrs: Record<string, string> = {}) => {
                const attrs: Record<string, string> = { ...initialAttrs };
                const classes = new Set<string>((attrs.class || '').split(/\s+/).filter(Boolean));
                let htmlVal = '';
                let textVal = '';
                const el: any = {
                    tagName: tag.toUpperCase(),
                    id,
                    attrs,
                    style: {} as Record<string, string>,
                    offsetHeight: 90,
                    offsetWidth: 260,
                    get innerHTML() { return htmlVal; },
                    set innerHTML(v: string) { htmlVal = v; },
                    get textContent() { return textVal; },
                    set textContent(v: string) {
                        textVal = v;
                        if (id === 'ei-live-region' && v) liveAnnouncementCount++;
                    },
                    focus: () => { activeEl = el; },
                    getBoundingClientRect: () => ({ top: 40, bottom: 60, left: 20, right: 40, width: 20, height: 20 }),
                    getAttribute: (k: string) => (k in attrs ? attrs[k] : null),
                    setAttribute: (k: string, v: string) => { attrs[k] = String(v); },
                    removeAttribute: (k: string) => { delete attrs[k]; },
                    hasAttribute: (k: string) => k in attrs,
                    closest: (sel: string) => {
                        if (sel === '[data-action]' && attrs['data-action']) return el;
                        if (sel === '[data-hover-insight]' && attrs['data-hover-insight']) return el;
                        if (sel === '[data-hover-scenario], [data-hover-insight]' && attrs['data-hover-insight']) return el;
                        return null;
                    },
                    contains: () => false,
                    querySelector: () => null,
                    querySelectorAll: () => [],
                    classList: {
                        add: (...c: string[]) => c.forEach(x => classes.add(x)),
                        remove: (...c: string[]) => c.forEach(x => classes.delete(x)),
                        contains: (c: string) => classes.has(c)
                    }
                };
                return el;
            };

            const toolbarSlot = makeEl('div', 'ei-toolbar-slot');
            const mainSlot = makeEl('main', 'ei-main-slot');
            const mainContent = makeEl('div', 'ei-main-content');
            const outputSlot = makeEl('div', 'ei-output-slot');
            const liveRegion = makeEl('div', 'ei-live-region');
            const mapPopover = makeEl('div', 'map-popover', { role: 'tooltip', 'aria-hidden': 'true' });
            const app = makeEl('div', 'app');

            const byId: Record<string, any> = {
                app,
                'ei-toolbar-slot': toolbarSlot,
                'ei-main-slot': mainSlot,
                'ei-main-content': mainContent,
                'ei-output-slot': outputSlot,
                'ei-live-region': liveRegion,
                'map-popover': mapPopover
            };

            vm.runInNewContext(script, {
                acquireVsCodeApi: () => ({
                    postMessage: () => undefined,
                    getState: () => undefined,
                    setState: () => undefined
                }),
                document: {
                    get activeElement() { return activeEl; },
                    getElementById: (id: string) => byId[id] || null,
                    querySelector: () => null,
                    querySelectorAll: () => [],
                    addEventListener: (type: string, fn: (ev: any) => void) => {
                        if (!listeners[type]) listeners[type] = [];
                        listeners[type].push(fn);
                    }
                },
                window: {
                    innerWidth: 1100,
                    innerHeight: 800,
                    matchMedia: () => ({ matches: false }),
                    addEventListener: () => undefined
                },
                Date,
                setTimeout,
                clearTimeout,
                setInterval,
                clearInterval,
                Map,
                Set,
                WeakMap
            });

            return {
                toolbarHtml: toolbarSlot.innerHTML as string,
                mainHtml: (mainContent.innerHTML || mainSlot.innerHTML) as string,
                mapPopover,
                listeners,
                makeEl,
                getActiveEl: () => activeEl,
                getLiveAnnouncementCount: () => liveAnnouncementCount
            };
        };

        // 1. Overview: named progressbar with unit, real <button> contextual helps, zero prohibited aria-label, Escape returns focus
        const overview = runInspectorView('overview');
        assert.ok(
            overview.mainHtml.includes('id="ei-hero-run-title"'),
            'Overview hero title must expose id="ei-hero-run-title" for progressbar aria-labelledby'
        );
        const progressMatch = overview.mainHtml.match(/<div class="progress-track"[^>]*role="progressbar"[^>]*>/);
        assert.ok(progressMatch, 'Expected Overview progressbar element');
        assert.ok(
            progressMatch![0].includes('aria-labelledby="ei-hero-run-title"'),
            `Progressbar must be labelled by visible hero title, got: ${progressMatch![0]}`
        );
        assert.ok(
            /aria-valuetext="18 of 18 scenarios completed \(100%\)"/.test(progressMatch![0]),
            `Progressbar must expose aria-valuetext with clear unit, got: ${progressMatch![0]}`
        );

        // Contextual helps in Overview must be real <button type="button">, never <span tabindex="0">
        assert.strictEqual(overview.mainHtml.includes('<span class="section-info-btn"'), false, 'Overview contextual helps must not use generic <span>');
        assert.ok(
            overview.mainHtml.includes('<button type="button" class="section-info-btn" data-action="toggle-insight" data-hover-insight="features" aria-label="About Feature Breakdown" aria-expanded="false">'),
            'Overview Feature Breakdown help must be an accessible native button'
        );
        assert.ok(
            overview.mainHtml.includes('<button type="button" class="section-info-btn" data-action="toggle-insight" data-hover-insight="perf" aria-label="About Performance & Bottlenecks" aria-expanded="false">'),
            'Overview Performance help must be an accessible native button'
        );
        assertNoProhibitedAriaLabel(overview.toolbarHtml + overview.mainHtml, 'Overview');

        // Keyboard open via click/Enter + Escape dismissal returns focus and avoids live-region spam
        const overviewHelpBtn = overview.makeEl('button', 'btn-help-features', {
            class: 'section-info-btn',
            'data-action': 'toggle-insight',
            'data-hover-insight': 'features',
            'aria-expanded': 'false'
        });
        overviewHelpBtn.focus();
        (overview.listeners['click'] || []).forEach(fn => fn({ target: overviewHelpBtn, preventDefault: () => undefined }));
        assert.strictEqual(overview.mapPopover.classList.contains('visible'), true, 'Activating help button must open tooltip popover');
        assert.strictEqual(overview.mapPopover.getAttribute('aria-hidden'), 'false');
        assert.strictEqual(overviewHelpBtn.getAttribute('aria-expanded'), 'true');
        assert.strictEqual(overviewHelpBtn.getAttribute('aria-describedby'), 'map-popover');
        assert.strictEqual(overview.getLiveAnnouncementCount(), 0, 'Opening tooltip must not spam live-region announcements');

        // Simulate focus drifting away, then press Escape -> closes popover and returns focus to triggering help button
        overview.makeEl('div', 'other').focus();
        let escPrevented = false;
        (overview.listeners['keydown'] || []).forEach(fn => fn({
            key: 'Escape',
            target: overview.getActiveEl(),
            preventDefault: () => { escPrevented = true; }
        }));
        assert.strictEqual(escPrevented, true, 'Escape must dismiss visible help popover');
        assert.strictEqual(overview.mapPopover.classList.contains('visible'), false);
        assert.strictEqual(overview.mapPopover.getAttribute('aria-hidden'), 'true');
        assert.strictEqual(overviewHelpBtn.getAttribute('aria-expanded'), 'false');
        assert.strictEqual(overviewHelpBtn.getAttribute('aria-describedby'), null);
        assert.strictEqual(overview.getActiveEl(), overviewHelpBtn, 'Escape must return focus to the help button');

        // 2. Timeline: real <button> contextual help, zero prohibited aria-label, Escape returns focus
        const timeline = runInspectorView('timeline');
        assert.strictEqual(timeline.mainHtml.includes('<span class="section-info-btn"'), false, 'Timeline contextual help must not use generic <span>');
        assert.ok(
            timeline.mainHtml.includes('<button type="button" class="section-info-btn" data-action="toggle-insight" data-hover-insight="timeline" aria-label="How to read Step Execution Timeline" aria-expanded="false">'),
            'Timeline contextual help must be an accessible native button'
        );
        assertNoProhibitedAriaLabel(timeline.toolbarHtml + timeline.mainHtml, 'Timeline');

        const timelineHelpBtn = timeline.makeEl('button', 'btn-help-timeline', {
            class: 'section-info-btn',
            'data-action': 'toggle-insight',
            'data-hover-insight': 'timeline',
            'aria-expanded': 'false'
        });
        timelineHelpBtn.focus();
        (timeline.listeners['click'] || []).forEach(fn => fn({ target: timelineHelpBtn, preventDefault: () => undefined }));
        assert.strictEqual(timeline.mapPopover.classList.contains('visible'), true);
        assert.strictEqual(timelineHelpBtn.getAttribute('aria-expanded'), 'true');
        assert.strictEqual(timelineHelpBtn.getAttribute('aria-describedby'), 'map-popover');

        (timeline.listeners['keydown'] || []).forEach(fn => fn({
            key: 'Escape',
            target: timelineHelpBtn,
            preventDefault: () => undefined
        }));
        assert.strictEqual(timeline.mapPopover.classList.contains('visible'), false);
        assert.strictEqual(timelineHelpBtn.getAttribute('aria-expanded'), 'false');
        assert.strictEqual(timeline.getActiveEl(), timelineHelpBtn, 'Escape in Timeline must return focus to help button');

        // 3. Failures view also has zero prohibited aria-label on generic elements
        const failures = runInspectorView('failures');
        assertNoProhibitedAriaLabel(failures.toolbarHtml + failures.mainHtml, 'Failures');
        assert.ok(
            failures.mainHtml.includes('<section class="section-card" aria-label="Failure details">'),
            'Failures detail pane must use semantic <section> instead of generic <div> with aria-label'
        );

        // 4. CSS preserves native button reset + crisp focus-visible + high-contrast rules for .section-info-btn and .progress-track
        const inspectorCss = getExecutionInspectorStyles();
        assert.ok(
            inspectorCss.includes('.section-info-btn') && inspectorCss.includes('background: transparent;'),
            '.section-info-btn must reset native button background to preserve visual density'
        );
        assert.ok(
            inspectorCss.includes('body.vscode-high-contrast .progress-track'),
            'High-contrast styles must border .progress-track'
        );
        assert.ok(
            inspectorCss.includes('.section-info-btn:focus-visible'),
            'Contextual help buttons must expose an explicit :focus-visible outline'
        );
    });
});
