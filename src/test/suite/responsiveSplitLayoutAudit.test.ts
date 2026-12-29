import * as assert from 'assert';
import * as vm from 'vm';
import {
    computeResponsiveViewportTier,
    getOutlineCellCharBudget
} from '../../webview/accessibility';
import { getExecutionInspectorStyles } from '../../executionInspector/webview/styles';
import { getExecutionInspectorHtml, getExecutionInspectorScript } from '../../executionInspector/webview/htmlTemplate';
import { ExecutionResultStore } from '../../executionInspector/store';
import { buildInspectorSnapshot } from '../../executionInspector/inspectorPanel';
import { ExecutionCapabilities } from '../../executionInspector/models';
import { generateWebviewNonce } from '../../webview/security';
import { getDashboardHtml, ProjectHealthMetrics } from '../../statistics';
import type { AntiPattern } from '../../antiPatternEngine';

const DEFAULT_CAPS: ExecutionCapabilities = {
    scenarioStatus: true,
    stepStatus: true,
    stepDurations: true,
    stepTimestamps: true,
    hookDurations: false,
    structuredAssertionDiff: true,
    executionLogs: true,
    stepOutput: false,
    sourceNavigation: true,
    debugging: true,
    outlineExampleGranularity: true
};

function buildActiveOutlineRunSnapshot(longToken: string) {
    const store = new ExecutionResultStore();
    try {
        store.applyEvent({
            type: 'run_started',
            runId: 'run-live-resize',
            timestamp: 1000,
            framework: 'behave',
            mode: 'run',
            name: `Live Split Run ${longToken.slice(0, 120)}`,
            workspaceId: 'file:///ws',
            workspaceName: 'ws',
            totalSelected: 2,
            capabilities: DEFAULT_CAPS
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'run-live-resize',
            scenarioId: 'sc-live-1',
            timestamp: 1050,
            featureName: `Feature_${longToken.slice(0, 120)}`,
            featureUri: 'file:///ws/features/responsive.feature',
            scenarioName: 'Long unbroken scenario payload',
            line: 10,
            isOutlineExample: true,
            exampleId: 'ex:0:0',
            exampleGroup: 'Examples: Stress',
            exampleGroupIndex: 0,
            exampleGroupLine: 8,
            exampleRowIndex: 0,
            exampleLabel: longToken.slice(0, 80),
            exampleColumns: ['payload', 'endpoint', 'token', 'expected'],
            exampleValues: [longToken, `https://api.example.invalid/${longToken.slice(0, 200)}`, 'abc123', '200 OK']
        });
        store.applyEvent({
            type: 'step_started',
            runId: 'run-live-resize',
            scenarioId: 'sc-live-1',
            stepId: 'st-1',
            keyword: 'Given',
            text: `a very long unbroken argument ${longToken.slice(0, 150)}`,
            location: { uri: 'file:///ws/features/responsive.feature', line: 6 },
            timestamp: 1060
        });
        store.selectRun('run-live-resize');
        store.selectTab('timeline');
        store.selectScenario('sc-live-1');
        return {
            ...buildInspectorSnapshot(store),
            isWorkspaceTrusted: true,
            hasWorkspaceFolders: true
        };
    } finally {
        store.dispose();
    }
}

function makeLongTextMetrics(longToken: string): ProjectHealthMetrics {
    return {
        totalFiles: 1,
        totalFeatures: 1,
        totalScenarios: 1,
        totalBackgrounds: 0,
        totalSteps: 5,
        totalTags: 1,
        averageScenarioLength: 5,
        averageBackgroundLength: 0,
        largestFeatures: [{ uri: 'file:///ws/features/long.feature', name: `Feature_${longToken.slice(0, 140)}`, size: 5, line: 1 }],
        largestScenarios: [{ uri: 'file:///ws/features/long.feature', line: 3, name: `Scenario_${longToken.slice(0, 140)}`, size: 5 }],
        undefinedSteps: [],
        tagFrequencies: [{ name: `@tag_${longToken.slice(0, 80)}`, count: 1, files: ['file:///ws/features/long.feature'] }],
        stepAnalysis: {
            totalStepDefs: 2,
            unusedSteps: [],
            duplicatedSteps: [],
            ambiguousSteps: []
        },
        parseErrors: [],
        scores: {
            health: 85,
            maintainability: 90,
            complexity: 15,
            maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
            complexityPenalties: { scenarioLength: 0, largestScenario: 0, backgroundLength: 0, largestFeature: 0 }
        }
    };
}

suite('Responsive & Split Editor Layout Validation Suite', () => {
    test('Normal success case: Inspector and Dashboard define responsive breakpoints, overflow-safe grids, and intentional keyboard-scrollable tables', () => {
        const inspectorCss = getExecutionInspectorStyles();

        // Split-editor and narrow-panel breakpoints exist across every major layout region
        for (const bp of ['@media (max-width: 1040px)', '@media (max-width: 980px)', '@media (max-width: 960px)', '@media (max-width: 820px)', '@media (max-width: 760px)', '@media (max-width: 720px)', '@media (max-width: 580px)', '@media (max-width: 520px)', '@media (max-width: 480px)', '@media (max-width: 420px)']) {
            assert.ok(inspectorCss.includes(bp), `Inspector CSS must define breakpoint ${bp}`);
        }

        // Grids clamp min tracks to 100% so split editors and zoom never cause unintended page overflow
        assert.ok(inspectorCss.includes('minmax(min(100%, 230px), 1fr)'), 'map-list-grid must clamp min column width to 100%');
        assert.ok(inspectorCss.includes('minmax(min(100%, 210px), 1fr)'), 'assertion-grid must clamp min column width to 100%');
        assert.ok(inspectorCss.includes('minmax(min(100%, 250px), 320px) minmax(0, 1fr)'), 'failures-layout must bound both columns');
        assert.ok(inspectorCss.includes('.insights-bento {\n        grid-template-columns: 1fr;'), 'insights-bento must collapse to 1 column at <=480px');
        assert.ok(inspectorCss.includes('.detail-kv {\n        grid-template-columns: 1fr;'), 'detail-kv must collapse to 1 column at <=480px');

        // Intentional horizontal table scrolling stays isolated inside .outline-table-wrap
        assert.ok(inspectorCss.includes('.outline-results-card,\n.outline-block {\n    min-width: 0;'), 'Outline containers must enforce min-width: 0');
        assert.ok(inspectorCss.includes('overflow-x: auto;') && inspectorCss.includes('overscroll-behavior-x: contain;'), 'Outline table wrapper must allow intentional contained horizontal scroll');
        assert.ok(inspectorCss.includes('.outline-table-wrap:focus-visible'), 'Scrollable table wrapper must show keyboard focus outline');

        const snapshot = buildActiveOutlineRunSnapshot('short');
        const html = getExecutionInspectorHtml({
            nonce: generateWebviewNonce(),
            cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
            initialSnapshot: snapshot
        });
        assert.ok(
            html.includes('class="outline-table-wrap" tabindex="0" role="region" aria-label="\' + escAttr(\'Scrollable table: '),
            'Outline table wrapper must be keyboard focusable with region semantics'
        );
    });

    test('Split editor & zoom levels: viewport tier classification, cell char budgets, and wrapping critical action bars work at narrow effective widths', () => {
        // Full editor (100% zoom)
        assert.strictEqual(computeResponsiveViewportTier(1280), 'wide');
        assert.strictEqual(getOutlineCellCharBudget('wide'), 160);

        // 50/50 split editor or ~150% zoom
        assert.strictEqual(computeResponsiveViewportTier(720), 'medium');
        assert.strictEqual(getOutlineCellCharBudget('medium'), 96);

        // Narrow split editor or ~200% zoom (effective CSS width 360px - 480px)
        assert.strictEqual(computeResponsiveViewportTier(480), 'compact');
        assert.strictEqual(computeResponsiveViewportTier(360), 'compact');
        assert.strictEqual(getOutlineCellCharBudget('compact'), 56);

        const inspectorCss = getExecutionInspectorStyles();
        // Critical action containers wrap cleanly instead of clipping off-screen at <=520px
        assert.ok(
            inspectorCss.includes('.segmented-control,\n    .bar-right,\n    .hero-cta-row,\n    .failures-top-actions {\n        flex-wrap: wrap;'),
            'Critical toolbar and hero/failure action groups must wrap in narrow split editors'
        );
        // Scenario selector and search wrap must not enforce rigid wide minimums
        assert.ok(!/\.scenario-select\s*\{[^}]*min-width:\s*220px/i.test(inspectorCss), 'scenario-select must not enforce rigid 220px min-width');
        assert.ok(inspectorCss.includes('.search-wrap {\n        min-width: 0;\n        max-width: 100%;\n        width: 100%;'), 'search-wrap must adapt to narrow viewports');
    });

    test('Long unbroken text: Inspector and Dashboard wrap unbroken tokens safely and bound table cell previews', () => {
        const longToken = 'UNBROKEN_PAYLOAD_'.repeat(300); // 5,100 chars without whitespace
        const snapshot = buildActiveOutlineRunSnapshot(longToken);
        const inspectorCss = getExecutionInspectorStyles();

        assert.ok(inspectorCss.includes('.assertion-box {') && inspectorCss.includes('overflow-wrap: anywhere;'));
        assert.ok(inspectorCss.includes('.detail-kv > * {') && inspectorCss.includes('overflow-wrap: anywhere;'));
        assert.ok(inspectorCss.includes('.link-btn {') && inspectorCss.includes('overflow-wrap: anywhere;'));
        assert.ok(inspectorCss.includes('.hero-title {\n        overflow-wrap: anywhere;'));

        const recs: AntiPattern[] = [
            {
                id: 'long-unbroken',
                title: `Long Scenario: ${longToken.slice(0, 200)}`,
                category: 'Maintainability',
                severity: 'warning',
                explanation: `Explanation_${longToken.slice(0, 400)}`,
                rationale: 'Long text must wrap without horizontal clipping.',
                suggestedFix: `Fix_${longToken.slice(0, 400)}`,
                affectedFiles: ['file:///ws/features/long.feature']
            }
        ];
        const dashboardHtml = getDashboardHtml(makeLongTextMetrics(longToken), recs, '1.8.9', [], 0, {
            cspSource: 'https://file+.vscode-resource.vscode-cdn.net'
        });

        assert.ok(dashboardHtml.includes('overflow-x: hidden;'), 'Dashboard body must suppress page-level horizontal overflow');
        assert.ok(dashboardHtml.includes('.rec-explanation {') && dashboardHtml.includes('overflow-wrap: anywhere;'));
        assert.ok(dashboardHtml.includes('.rec-fix {') && dashboardHtml.includes('overflow-wrap: anywhere;'));
        const innerItemCss = dashboardHtml.match(/\.inner-item\s*\{[^}]*\}/)?.[0] || '';
        assert.ok(
            innerItemCss.includes('min-width: 0;') &&
            innerItemCss.includes('overflow-wrap: anywhere;') &&
            innerItemCss.includes('word-break: break-word;'),
            `Dashboard .inner-item must wrap unbroken tokens safely, got: ${innerItemCss}`
        );
        assert.ok(dashboardHtml.includes('display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px;'));
        assert.ok(snapshot.selectedRun && snapshot.selectedRun.isActive === true);
    });

    test('Resize during active run: debounces resize bursts, dismisses stale popovers, updates viewport tier class, and preserves active run & selection state', () => {
        const longToken = 'ACTIVE_RUN_CELL_'.repeat(20); // 320 chars
        const snapshot = buildActiveOutlineRunSnapshot(longToken);
        const script = getExecutionInspectorScript(snapshot);

        const winListeners: Record<string, Array<() => void>> = {};
        const timers: Array<{ id: number; fn: () => void; ms: number; cleared: boolean }> = [];
        let nextTimerId = 1;
        let currentWidth = 1200;
        let mainRenderCount = 0;
        let lastMainHtml = '';
        const postedMessages: any[] = [];

        const appClassSet = new Set<string>();
        const popoverClassSet = new Set<string>(['visible']);
        const popoverAttrs: Record<string, string> = { 'aria-hidden': 'false' };

        const makeSlot = (id: string, isMainContent = false) => ({
            id,
            scrollTop: 42,
            classList: {
                add: (c: string) => appClassSet.add(c),
                remove: (c: string) => appClassSet.delete(c),
                contains: (c: string) => appClassSet.has(c)
            },
            set innerHTML(val: string) {
                if (isMainContent) {
                    mainRenderCount++;
                    lastMainHtml = val;
                }
            },
            get innerHTML() {
                return isMainContent ? lastMainHtml : '';
            },
            setAttribute: () => undefined,
            getAttribute: () => null,
            contains: () => false,
            querySelector: () => null,
            querySelectorAll: () => []
        });

        const app = makeSlot('app');
        const toolbarSlot = makeSlot('ei-toolbar-slot');
        const mainSlot = makeSlot('ei-main-slot');
        const mainContent = makeSlot('ei-main-content', true);
        const outputSlot = makeSlot('ei-output-slot');
        const liveRegion = makeSlot('ei-live-region');
        const mapPopover = {
            id: 'map-popover',
            classList: {
                add: (c: string) => popoverClassSet.add(c),
                remove: (c: string) => popoverClassSet.delete(c),
                contains: (c: string) => popoverClassSet.has(c)
            },
            setAttribute: (k: string, v: string) => { popoverAttrs[k] = v; },
            getAttribute: (k: string) => popoverAttrs[k] ?? null
        };

        const byId: Record<string, any> = {
            app,
            'ei-toolbar-slot': toolbarSlot,
            'ei-main-slot': mainSlot,
            'ei-main-content': mainContent,
            'ei-output-slot': outputSlot,
            'ei-live-region': liveRegion,
            'map-popover': mapPopover
        };

        const sandbox: Record<string, unknown> = {
            acquireVsCodeApi: () => ({
                postMessage: (m: unknown) => postedMessages.push(m),
                getState: () => undefined,
                setState: () => undefined
            }),
            document: {
                activeElement: null,
                getElementById: (id: string) => byId[id] || null,
                querySelector: () => null,
                querySelectorAll: () => [],
                addEventListener: () => undefined
            },
            window: {
                get innerWidth() { return currentWidth; },
                innerHeight: 760,
                matchMedia: () => ({ matches: false }),
                addEventListener: (type: string, fn: () => void) => {
                    if (!winListeners[type]) winListeners[type] = [];
                    winListeners[type].push(fn);
                }
            },
            Date,
            setTimeout: (fn: () => void, ms: number) => {
                const entry = { id: nextTimerId++, fn, ms, cleared: false };
                timers.push(entry);
                return entry.id;
            },
            clearTimeout: (id: number) => {
                const found = timers.find(t => t.id === id);
                if (found) found.cleared = true;
            },
            setInterval: () => 999,
            clearInterval: () => undefined,
            Map,
            Set,
            WeakMap
        };

        vm.runInNewContext(script, sandbox);

        assert.strictEqual(appClassSet.has('layout-wide'), true, 'Initial active run should start in layout-wide');
        const initialRenderCount = mainRenderCount;
        const initialMsgCount = postedMessages.length;

        // Simulate user having scrolled the active run view before resizing
        mainSlot.scrollTop = 42;

        // Burst resize during active run: 1200 -> 780 -> 440 (split editor + zoom)
        currentWidth = 780;
        (winListeners['resize'] || []).forEach(fn => fn());
        assert.strictEqual(popoverClassSet.has('visible'), false, 'Resize must immediately hide stale popover');
        assert.strictEqual(popoverAttrs['aria-hidden'], 'true');

        currentWidth = 440;
        (winListeners['resize'] || []).forEach(fn => fn());

        // Only the latest debounced resize timer remains active
        const activeTimers = timers.filter(t => !t.cleared);
        assert.strictEqual(activeTimers.length, 1, 'Rapid resize bursts should debounce into a single timer');
        activeTimers[0].fn();

        assert.strictEqual(appClassSet.has('layout-compact'), true, 'Narrow split width must switch shell to layout-compact');
        assert.strictEqual(appClassSet.has('layout-wide'), false);
        assert.strictEqual(mainRenderCount, initialRenderCount + 1, 'Main slot should re-render once for tier transition');
        assert.strictEqual(postedMessages.length, initialMsgCount, 'Resize must not emit redundant host messages or reset selection');
        // Verify compact cell truncation applied (~56 chars visible inside .outline-cell-val with ellipsis)
        const cellMatch = /class="outline-cell-val"[^>]*>([^<]+)<\/span>/.exec(lastMainHtml);
        assert.ok(cellMatch, 'Compact layout should render .outline-cell-val preview');
        assert.ok(cellMatch![1].length <= 56, `Compact cell preview must be bounded to <= 56 chars (got ${cellMatch![1].length})`);
        assert.ok(cellMatch![1].endsWith('…'), 'Compact cell preview should end with ellipsis');
        assert.ok(cellMatch![1].startsWith('ACTIVE_RUN_CELL_'), 'Truncated preview must retain leading cell text');
        assert.strictEqual(mainSlot.scrollTop, 42, 'Scroll position must be preserved across resize during active run');
    });

    test('Failure paths: zero, negative, NaN, and missing viewport widths preserve previous tier without spurious re-renders or crashes', () => {
        assert.strictEqual(computeResponsiveViewportTier(0, 'medium'), 'medium');
        assert.strictEqual(computeResponsiveViewportTier(-300, 'wide'), 'wide');
        assert.strictEqual(computeResponsiveViewportTier(Number.NaN, 'compact'), 'compact');
        assert.strictEqual(computeResponsiveViewportTier(Number.POSITIVE_INFINITY, 'wide'), 'wide');
        assert.strictEqual(computeResponsiveViewportTier(undefined, 'medium'), 'medium');
        assert.strictEqual(computeResponsiveViewportTier(null, 'wide'), 'wide');

        // Simulate hidden webview resize firing innerWidth = 0 in the inspector harness
        const snapshot = buildActiveOutlineRunSnapshot('sample');
        const script = getExecutionInspectorScript(snapshot);
        const winListeners: Record<string, Array<() => void>> = {};
        const timers: Array<{ id: number; fn: () => void; cleared: boolean }> = [];
        let nextTimerId = 1;
        let currentWidth = 1100;
        let renderCalls = 0;
        const appClasses = new Set<string>();

        const makeSlot = (id: string, track = false) => ({
            id,
            scrollTop: 0,
            classList: {
                add: (c: string) => appClasses.add(c),
                remove: (c: string) => appClasses.delete(c),
                contains: (c: string) => appClasses.has(c)
            },
            set innerHTML(_v: string) { if (track) renderCalls++; },
            get innerHTML() { return ''; },
            setAttribute: () => undefined,
            getAttribute: () => null,
            contains: () => false,
            querySelector: () => null,
            querySelectorAll: () => []
        });

        const byId: Record<string, any> = {
            app: makeSlot('app'),
            'ei-toolbar-slot': makeSlot('ei-toolbar-slot'),
            'ei-main-slot': makeSlot('ei-main-slot'),
            'ei-main-content': makeSlot('ei-main-content', true),
            'ei-output-slot': makeSlot('ei-output-slot'),
            'ei-live-region': makeSlot('ei-live-region')
        };

        vm.runInNewContext(script, {
            acquireVsCodeApi: () => ({ postMessage: () => undefined, getState: () => undefined, setState: () => undefined }),
            document: {
                activeElement: null,
                getElementById: (id: string) => byId[id] || null,
                querySelector: () => null,
                querySelectorAll: () => [],
                addEventListener: () => undefined
            },
            window: {
                get innerWidth() { return currentWidth; },
                innerHeight: 700,
                matchMedia: () => ({ matches: false }),
                addEventListener: (type: string, fn: () => void) => {
                    if (!winListeners[type]) winListeners[type] = [];
                    winListeners[type].push(fn);
                }
            },
            Date,
            setTimeout: (fn: () => void) => {
                const entry = { id: nextTimerId++, fn, cleared: false };
                timers.push(entry);
                return entry.id;
            },
            clearTimeout: (id: number) => {
                const found = timers.find(t => t.id === id);
                if (found) found.cleared = true;
            },
            setInterval: () => 1,
            clearInterval: () => undefined,
            Map,
            Set,
            WeakMap
        });

        const baselineRenders = renderCalls;
        assert.strictEqual(appClasses.has('layout-wide'), true);

        // Hidden tab emits innerWidth = 0 and NaN -> must NOT degrade to compact or re-render
        for (const badWidth of [0, -1, Number.NaN]) {
            currentWidth = badWidth;
            assert.doesNotThrow(() => {
                (winListeners['resize'] || []).forEach(fn => fn());
                timers.filter(t => !t.cleared).forEach(t => {
                    t.cleared = true;
                    t.fn();
                });
            });
        }
        assert.strictEqual(appClasses.has('layout-wide'), true, 'Invalid zero/NaN widths must keep previous layout-wide tier');
        assert.strictEqual(appClasses.has('layout-compact'), false);
        assert.strictEqual(renderCalls, baselineRenders, 'Zero/NaN widths must not trigger spurious re-renders');

        // Verify responsive CSS primitives for narrow split panes, output drawer wrapping, and popover clamping
        const inspectorCss = require('../../executionInspector/webview/styles').getExecutionInspectorStyles();
        assert.ok(inspectorCss.includes('.output-drawer-actions {') && inspectorCss.includes('flex-wrap: wrap;'), 'Output drawer actions must wrap cleanly on narrow panels');
        assert.ok(inspectorCss.includes('.outline-search-wrap {'), 'Outline search input must use responsive CSS class instead of fixed inline min-width');
        assert.ok(inspectorCss.includes('max-width: min(315px, calc(100vw - 16px));'), 'Map popover must clamp width to narrow viewport');
        assert.ok(inspectorCss.includes('.hero-bento { grid-template-columns: minmax(0, 1fr); }'), 'Single-column responsive grids must use minmax(0, 1fr) to prevent overflow');
    });
});
