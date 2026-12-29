import * as assert from 'assert';
import * as vm from 'vm';
import {
    computeRovingIndex,
    createRestrainedAnnouncer,
    normalizeAccessibleName,
    resolveScrollBehavior
} from '../../webview/accessibility';
import { getSharedWebviewThemeStyles } from '../../webview/themeTokens';
import { getExecutionInspectorHtml, getExecutionInspectorScript } from '../../executionInspector/webview/htmlTemplate';
import { ExecutionResultStore } from '../../executionInspector/store';
import { buildInspectorSnapshot } from '../../executionInspector/inspectorPanel';
import { ExecutionCapabilities } from '../../executionInspector/models';
import { generateWebviewNonce } from '../../webview/security';
import { getDashboardHtml, ProjectHealthMetrics } from '../../statistics';
import type { AntiPattern } from '../../antiPatternEngine';
import type { VersionedSnapshot } from '../../history';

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

function makeSampleMetrics(): ProjectHealthMetrics {
    return {
        totalFiles: 2,
        totalFeatures: 2,
        totalScenarios: 4,
        totalBackgrounds: 1,
        totalSteps: 14,
        totalTags: 2,
        averageScenarioLength: 3.5,
        averageBackgroundLength: 2,
        largestFeatures: [{ uri: 'file:///ws/features/login.feature', name: 'Login', size: 10, line: 1 }],
        largestScenarios: [{ uri: 'file:///ws/features/login.feature', line: 3, name: 'Sign in', size: 5 }],
        undefinedSteps: [],
        tagFrequencies: [{ name: '@smoke', count: 2, files: ['file:///ws/features/login.feature'] }],
        stepAnalysis: {
            totalStepDefs: 6,
            unusedSteps: [],
            duplicatedSteps: [],
            ambiguousSteps: []
        },
        parseErrors: [],
        scores: {
            health: 90,
            maintainability: 95,
            complexity: 10,
            maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
            complexityPenalties: { scenarioLength: 0, largestScenario: 0, backgroundLength: 0, largestFeature: 0 }
        }
    };
}

function makeSampleSnapshots(): VersionedSnapshot[] {
    return [
        { timestamp: '2026-12-19T09:00:00Z', health: 84, maintainability: 88, complexity: 16, techDebtTotal: 3, metricsAlgorithmVersion: '2.0' },
        { timestamp: '2026-12-20T09:00:00Z', health: 90, maintainability: 95, complexity: 10, techDebtTotal: 1, metricsAlgorithmVersion: '2.0' }
    ];
}

function makeSampleRecommendations(): AntiPattern[] {
    return [
        {
            id: 'undefined-steps',
            title: 'Undefined Steps: Missing glue',
            category: 'Correctness',
            severity: 'error',
            explanation: '1 undefined step found.',
            rationale: 'Undefined steps break execution.',
            suggestedFix: 'Generate step definition.',
            affectedFiles: ['file:///ws/features/login.feature'],
            affectedItems: [{ uri: 'file:///ws/features/login.feature', line: 5, label: 'Given a pending user' }]
        }
    ];
}

function buildMultiRunOutlineSnapshot() {
    const store = new ExecutionResultStore();
    try {
        // Older completed run
        store.applyEvent({
            type: 'run_started',
            runId: 'run-1',
            timestamp: 1000,
            framework: 'behave',
            mode: 'run',
            name: 'Earlier Run',
            workspaceId: 'file:///ws',
            workspaceName: 'ws',
            totalSelected: 1,
            capabilities: DEFAULT_CAPS
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'run-1',
            scenarioId: 'r1-s1',
            timestamp: 1010,
            featureName: 'Login',
            featureUri: 'file:///ws/features/login.feature',
            scenarioName: 'Basic login',
            line: 3
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'run-1',
            scenarioId: 'r1-s1',
            endTime: 1050,
            status: 'passed',
            durationMs: 40
        });
        store.applyEvent({ type: 'run_finished', runId: 'run-1', timestamp: 1060, status: 'passed' });

        // Latest run with a 3-row Scenario Outline
        store.applyEvent({
            type: 'run_started',
            runId: 'run-2',
            timestamp: 2000,
            framework: 'behave',
            mode: 'run',
            name: 'Outline Suite',
            workspaceId: 'file:///ws',
            workspaceName: 'ws',
            totalSelected: 3,
            capabilities: DEFAULT_CAPS
        });
        const rows = [
            { id: 'row-1', role: 'admin', status: 'passed' as const, line: 12, dur: 25 },
            { id: 'row-2', role: 'editor', status: 'failed' as const, line: 13, dur: 45 },
            { id: 'row-3', role: 'viewer', status: 'passed' as const, line: 14, dur: 18 }
        ];
        rows.forEach((r, idx) => {
            store.applyEvent({
                type: 'scenario_started',
                runId: 'run-2',
                scenarioId: r.id,
                timestamp: 2010 + idx * 60,
                featureName: 'Auth',
                featureUri: 'file:///ws/features/auth.feature',
                scenarioName: 'Access control',
                line: r.line,
                isOutlineExample: true,
                exampleId: `ex:0:${idx}`,
                exampleGroup: 'Examples: Roles',
                exampleGroupIndex: 0,
                exampleGroupLine: 10,
                exampleRowIndex: idx,
                exampleLabel: r.role,
                exampleColumns: ['role'],
                exampleValues: [r.role]
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'run-2',
                scenarioId: r.id,
                endTime: 2010 + idx * 60 + r.dur,
                status: r.status,
                durationMs: r.dur,
                error: r.status === 'failed' ? { message: 'Expected 200 got 403' } : undefined
            });
        });
        store.applyEvent({ type: 'run_finished', runId: 'run-2', timestamp: 2400, status: 'failed' });
        store.selectRun('run-2');
        store.selectTab('timeline');
        store.selectScenario('row-1');
        return {
            ...buildInspectorSnapshot(store),
            isWorkspaceTrusted: true,
            hasWorkspaceFolders: true
        };
    } finally {
        store.dispose();
    }
}

interface MockElement {
    id: string;
    tagName: string;
    disabled: boolean;
    textContent: string;
    innerHTML: string;
    scrollTop: number;
    scrollHeight: number;
    clientHeight: number;
    attributes: Record<string, string>;
    classSet: Set<string>;
    classList: {
        add: (c: string) => void;
        remove: (c: string) => void;
        contains: (c: string) => boolean;
    };
    style: Record<string, string>;
    getAttribute: (name: string) => string | null;
    setAttribute: (name: string, val: string) => void;
    focus: (opts?: unknown) => void;
    closest: (selector: string) => MockElement | null;
    contains: (other: unknown) => boolean;
    querySelector: (selector: string) => MockElement | null;
    querySelectorAll: (selector: string) => MockElement[];
    getBoundingClientRect: () => { top: number; bottom: number; left: number; right: number; width: number; height: number };
}

function createMockElement(
    tagName: string,
    opts: {
        id?: string;
        attrs?: Record<string, string>;
        classes?: string[];
        disabled?: boolean;
        onFocus?: (el: MockElement) => void;
        closestMap?: Record<string, MockElement | null>;
        queryMap?: Record<string, MockElement | null>;
        queryAllMap?: Record<string, MockElement[]>;
    } = {}
): MockElement {
    const attributes: Record<string, string> = { ...(opts.attrs || {}) };
    if (opts.id) {
        attributes.id = opts.id;
    }
    const classSet = new Set(opts.classes || []);
    const el: MockElement = {
        id: opts.id || '',
        tagName: tagName.toUpperCase(),
        disabled: Boolean(opts.disabled),
        textContent: '',
        innerHTML: '',
        scrollTop: 0,
        scrollHeight: 100,
        clientHeight: 100,
        attributes,
        classSet,
        classList: {
            add: (c: string) => { classSet.add(c); },
            remove: (c: string) => { classSet.delete(c); },
            contains: (c: string) => classSet.has(c)
        },
        style: {},
        getAttribute: (name: string) => (Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name] : null),
        setAttribute: (name: string, val: string) => {
            attributes[name] = String(val);
            if (name === 'id') { el.id = String(val); }
        },
        focus: () => {
            if (opts.onFocus) { opts.onFocus(el); }
        },
        closest: (selector: string) => {
            if (opts.closestMap && Object.prototype.hasOwnProperty.call(opts.closestMap, selector)) {
                return opts.closestMap[selector];
            }
            return null;
        },
        contains: (other: unknown) => other === el,
        querySelector: (selector: string) => {
            if (opts.queryMap && Object.prototype.hasOwnProperty.call(opts.queryMap, selector)) {
                return opts.queryMap[selector];
            }
            return null;
        },
        querySelectorAll: (selector: string) => {
            if (opts.queryAllMap && Object.prototype.hasOwnProperty.call(opts.queryAllMap, selector)) {
                return opts.queryAllMap[selector];
            }
            return [];
        },
        getBoundingClientRect: () => ({ top: 100, bottom: 130, left: 40, right: 160, width: 120, height: 30 })
    };
    return el;
}

suite('Keyboard Navigation & Accessibility Audit Suite', () => {
    test('Normal success case: Inspector and Dashboard provide semantic landmarks, skip links, accessible names, logical tab order, and reduced-motion rules', () => {
        const sharedCss = getSharedWebviewThemeStyles();
        assert.ok(sharedCss.includes('.gpt-sr-only'), 'Shared theme styles must provide screen-reader-only utility class');
        assert.ok(sharedCss.includes('.gpt-skip-link'), 'Shared theme styles must provide keyboard skip-link styles');
        assert.ok(sharedCss.includes('@media (prefers-reduced-motion: reduce)'), 'Shared theme styles must honor prefers-reduced-motion');

        // Execution Inspector HTML shell and template semantics
        const snapshot = buildMultiRunOutlineSnapshot();
        const inspectorHtml = getExecutionInspectorHtml({
            nonce: generateWebviewNonce(),
            cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
            initialSnapshot: snapshot
        });
        assert.strictEqual(inspectorHtml.includes('role="application"'), false, 'Inspector must not use role="application" which blocks screen-reader browsing');
        assert.ok(inspectorHtml.includes('href="#ei-main-slot" class="gpt-skip-link">Skip to main content</a>'), 'Inspector must include skip link to main content');
        assert.ok(inspectorHtml.includes('id="ei-live-region" class="gpt-sr-only" role="status" aria-live="polite" aria-atomic="true"'), 'Inspector must include polite live region');
        assert.ok(inspectorHtml.includes('<main id="ei-main-slot" class="main-content" tabindex="-1"><div id="ei-main-content" class="content-wrap" role="tabpanel" aria-labelledby="tab-overview"></div></main>'), 'Inspector must keep <main> as a pure landmark and bind tabpanel semantics to #ei-main-content');
        assert.ok(inspectorHtml.includes('role="tablist" aria-label="Execution Inspector views"'), 'Inspector tablist must have an accessible name');
        assert.ok(inspectorHtml.includes('aria-controls="ei-main-content"'), 'Inspector tabs must bind aria-controls to tabpanel');
        assert.ok(inspectorHtml.includes('role="listbox" aria-label="Execution map"'), 'Execution map must use valid listbox semantics');
        assert.ok(inspectorHtml.includes('role="option" data-map-nav-item="1"'), 'Execution map items must use valid option role');
        assert.ok(inspectorHtml.includes('aria-pressed="\' + (resolvedMapView === \'list\''), 'Execution map view toggles must expose aria-pressed');
        assert.ok(inspectorHtml.includes('data-step-key="\' + escAttr(st.id) + \'" aria-current="\' + (isSel ? \'step\' : \'false\') + \'" tabindex="\' + (isSel ? \'0\' : \'-1\')'), 'Timeline waterfall rows must expose roving tabindex and aria-current');
        assert.ok(inspectorHtml.includes('aria-label="\' + escAttr(\'Open source for row #'), 'Outline row Open Source icon button must have explicit aria-label');
        assert.ok(inspectorHtml.includes('aria-label="\' + escAttr(\'Rerun row #'), 'Outline row Rerun icon button must have explicit aria-label');
        assert.ok(inspectorHtml.includes('aria-label="\' + escAttr(\'Debug row #'), 'Outline row Debug icon button must have explicit aria-label');

        // Project Health Dashboard HTML semantics and keyboard controls
        const dashboardHtml = getDashboardHtml(
            makeSampleMetrics(),
            makeSampleRecommendations(),
            '1.8.9',
            makeSampleSnapshots(),
            1,
            { cspSource: 'https://file+.vscode-resource.vscode-cdn.net' }
        );
        assert.ok(dashboardHtml.includes('href="#dashboard-main" class="gpt-skip-link">Skip to main content</a>'), 'Dashboard must include skip link');
        assert.ok(dashboardHtml.includes('<header class="header">'), 'Dashboard must use semantic header landmark');
        assert.ok(dashboardHtml.includes('<main id="dashboard-main" tabindex="-1">'), 'Dashboard must use semantic main landmark');
        assert.ok(dashboardHtml.includes('class="search-container" role="search"'), 'Dashboard search container must declare search landmark');
        assert.ok(dashboardHtml.includes('id="search-input" class="spotlight-search" aria-label="Search features, files, or anti-patterns"'), 'Dashboard search input must have accessible name');
        assert.ok(dashboardHtml.includes('class="refresh-btn" title="Refresh Dashboard" aria-label="Refresh Dashboard"'), 'Dashboard refresh button must have aria-label');
        assert.ok(dashboardHtml.includes('id="trendsChart" width="1000" height="250" role="img" aria-label="Historical quality trends chart"'), 'Trends canvas must expose role=img and aria-label');
        assert.ok(dashboardHtml.includes('<button type="button" class="anti-pattern-badge" aria-pressed="false"'), 'Anti-pattern filter badges must be real keyboard-focusable buttons with aria-pressed');
        assert.ok(dashboardHtml.includes('<button type="button" class="metric-header" aria-expanded="false" aria-controls="metric-body-scenarios"'), 'Accordion headers must be semantic buttons with aria-expanded and aria-controls');
        assert.ok(dashboardHtml.includes('aria-label="Open file at line 5"'), 'Icon link to open file must have descriptive aria-label');
        assert.ok(dashboardHtml.includes('aria-label="Fix step automatically at line 5"'), 'Icon link to auto-fix step must have descriptive aria-label');
        assert.ok(dashboardHtml.includes('getDashboardScrollBehavior()'), 'Dashboard smooth scrolling must honor prefers-reduced-motion');
        assert.ok(dashboardHtml.includes('.metric-body {') && dashboardHtml.includes('visibility: hidden;'), 'Collapsed Dashboard accordion bodies must use visibility:hidden so hidden links are not focusable');
        assert.ok(dashboardHtml.includes('.metric-panel.expanded .metric-body {') && dashboardHtml.includes('visibility: visible;'), 'Expanded Dashboard accordion bodies must restore visibility:visible');
        assert.strictEqual(dashboardHtml.includes('style="animation-delay: 0.2s; opacity: 0;"'), false, 'Dashboard animated subtitles must not use inline opacity:0 that hides content under prefers-reduced-motion');
    });

    test('Keyboard-only table navigation: navigates outline rows, moves into row action buttons with ArrowRight, and does not hijack Enter/Space on action buttons', () => {
        const snapshot = buildMultiRunOutlineSnapshot();
        const script = getExecutionInspectorScript(snapshot);

        const listeners: Record<string, Array<(e: any) => void>> = {};
        const postedMessages: any[] = [];
        let focusedElement: MockElement | null = null;
        const onFocus = (el: MockElement) => { focusedElement = el; };

        const rerunBtn = createMockElement('button', {
            id: 'btn-rerun-row-1',
            attrs: { 'data-action': 'rerun-scenario', 'data-run-id': 'run-2', 'data-scenario-id': 'row-1' },
            onFocus
        });
        const openBtn = createMockElement('button', {
            id: 'btn-open-row-1',
            attrs: { 'data-action': 'open-source', 'data-uri': 'file:///ws/features/auth.feature', 'data-line': '12' },
            onFocus
        });
        const outlineKey = snapshot.selectedRun?.outlineKeyByScenarioId?.['row-1'] || 'file:///ws/features/auth.feature::Access control';
        const row1 = createMockElement('tr', {
            id: 'row-1-el',
            attrs: {
                'data-outline-nav-row': '1',
                'data-outline-index': '0',
                'data-row-key': `${outlineKey}::b0::r0::row-1`
            },
            onFocus,
            queryMap: { '.outline-row-actions button:not(:disabled)': openBtn },
            queryAllMap: { '.outline-row-actions button:not(:disabled)': [openBtn, rerunBtn] }
        });
        const row2 = createMockElement('tr', {
            id: 'row-2-el',
            attrs: {
                'data-outline-nav-row': '1',
                'data-outline-index': '1',
                'data-row-key': `${outlineKey}::b0::r1::row-2`
            },
            onFocus
        });
        // Wire closest relationships
        row1.closest = (sel: string) => sel === '[data-outline-nav-row="1"]' ? row1 : null;
        openBtn.closest = (sel: string) => {
            if (sel === '[data-outline-nav-row="1"]') return row1;
            if (sel === '.outline-row-actions button') return openBtn;
            return null;
        };
        rerunBtn.closest = (sel: string) => {
            if (sel === '[data-outline-nav-row="1"]') return row1;
            if (sel === '.outline-row-actions button') return rerunBtn;
            return null;
        };

        const toolbarSlot = createMockElement('div', { id: 'ei-toolbar-slot' });
        const mainSlot = createMockElement('main', { id: 'ei-main-slot' });
        const mainContent = createMockElement('div', { id: 'ei-main-content' });
        const outputSlot = createMockElement('div', { id: 'ei-output-slot' });
        const liveRegion = createMockElement('div', { id: 'ei-live-region' });
        const mapPopover = createMockElement('div', { id: 'map-popover' });
        const app = createMockElement('div', {
            id: 'app',
            queryAllMap: { '[data-row-key]': [row1, row2] }
        });

        const byId: Record<string, MockElement> = {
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
                get activeElement() { return focusedElement; },
                getElementById: (id: string) => byId[id] || null,
                querySelector: () => null,
                querySelectorAll: () => [],
                addEventListener: (type: string, fn: (e: any) => void) => {
                    if (!listeners[type]) listeners[type] = [];
                    listeners[type].push(fn);
                }
            },
            window: {
                innerWidth: 1200,
                innerHeight: 800,
                matchMedia: () => ({ matches: true }),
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
        };

        vm.runInNewContext(script, sandbox);

        const dispatchKey = (key: string, target: MockElement) => {
            let prevented = false;
            const ev = {
                key,
                target,
                ctrlKey: false,
                metaKey: false,
                altKey: false,
                preventDefault: () => { prevented = true; }
            };
            (listeners['keydown'] || []).forEach(fn => fn(ev));
            return prevented;
        };

        // 1. ArrowRight from row moves focus into first enabled action button
        assert.strictEqual(dispatchKey('ArrowRight', row1), true);
        assert.strictEqual(focusedElement, openBtn, 'ArrowRight on outline row should focus first enabled action button');

        // 2. ArrowRight from first button moves to second button; Enter on action button is NOT hijacked
        assert.strictEqual(dispatchKey('ArrowRight', openBtn), true);
        assert.strictEqual(focusedElement, rerunBtn, 'ArrowRight between row action buttons should advance focus');
        assert.strictEqual(dispatchKey('Enter', rerunBtn), false, 'Enter on row action button must remain native (not hijacked by row handler)');
        assert.strictEqual(dispatchKey(' ', rerunBtn), false, 'Space on row action button must remain native (not hijacked by row handler)');

        // 3. Escape from row action button returns focus cleanly to the parent row
        assert.strictEqual(dispatchKey('Escape', rerunBtn), true);
        assert.strictEqual(focusedElement, row1, 'Escape on row action button should return focus to parent row');

        // 4. ArrowDown on row1 advances selection to row-2 and moves focus to row2
        assert.strictEqual(dispatchKey('ArrowDown', row1), true);
        assert.strictEqual(focusedElement, row2, 'ArrowDown on outline row should focus next row');
        assert.ok(
            postedMessages.some(m => m.type === 'selectScenario' && m.scenarioId === 'row-2'),
            'ArrowDown should notify host of selected row-2'
        );
    });

    test('Screen reader & restrained live announcements: deduplicates, throttles rapid updates, and supports Home/End tablist keys', () => {
        // Pure announcer contract tests
        let clock = 1000;
        const announcer = createRestrainedAnnouncer({ minIntervalMs: 250, now: () => clock });
        assert.strictEqual(announcer.announce('  Switched to   Timeline\n tab  '), 'Switched to Timeline tab');
        // Rapid burst within 250ms is suppressed
        clock = 1100;
        assert.strictEqual(announcer.announce('Switched to Failures tab'), null);
        // After cooldown, different message is announced
        clock = 1300;
        assert.strictEqual(announcer.announce('Switched to Failures tab'), 'Switched to Failures tab');
        // Exact duplicate within 1000ms is suppressed
        clock = 1800;
        assert.strictEqual(announcer.announce('Switched to Failures tab'), null);
        // After 1000ms, repeating same status is allowed again
        clock = 2400;
        assert.strictEqual(announcer.announce('Switched to Failures tab'), 'Switched to Failures tab');

        assert.strictEqual(resolveScrollBehavior(true), 'auto');
        assert.strictEqual(resolveScrollBehavior(false), 'smooth');
        assert.strictEqual(computeRovingIndex(0, 3, 'End'), 2);
        assert.strictEqual(computeRovingIndex(2, 3, 'Home'), 0);
        assert.strictEqual(computeRovingIndex(2, 3, 'ArrowRight', { wrap: true }), 0);
        assert.strictEqual(computeRovingIndex(0, 3, 'ArrowLeft', { wrap: true }), 2);
    });

    test('Modal / popover / drawer focus management: run-picker opens onto active option, navigates with arrows, restores focus on Escape, closes cleanly on Tab without focus trap', () => {
        const snapshot = buildMultiRunOutlineSnapshot();
        snapshot.selection.showOutput = true;
        const script = getExecutionInspectorScript(snapshot);

        const listeners: Record<string, Array<(e: any) => void>> = {};
        const postedMessages: any[] = [];
        let focusedElement: MockElement | null = null;
        const onFocus = (el: MockElement) => { focusedElement = el; };

        const triggerBtn = createMockElement('button', {
            id: 'run-picker-trigger',
            attrs: { 'data-action': 'toggle-run-picker' },
            onFocus
        });
        const opt1 = createMockElement('button', {
            id: 'opt-run-2',
            attrs: { role: 'option', 'aria-selected': 'true', tabindex: '0', 'data-action': 'choose-run', 'data-run-id': 'run-2' },
            onFocus
        });
        const opt2 = createMockElement('button', {
            id: 'opt-run-1',
            attrs: { role: 'option', 'aria-selected': 'false', tabindex: '-1', 'data-action': 'choose-run', 'data-run-id': 'run-1' },
            onFocus
        });
        const listbox = createMockElement('div', {
            id: 'run-picker-listbox',
            queryAllMap: { '[role="option"]': [opt1, opt2] }
        });
        const outputToggleBtn = createMockElement('button', {
            id: 'btn-toggle-output',
            attrs: { 'data-action': 'toggle-output' },
            onFocus
        });
        const outputSearchInput = createMockElement('input', {
            id: 'output-search-input',
            attrs: { 'data-action': 'output-search' },
            onFocus
        });
        const outputDrawer = createMockElement('section', { id: 'output-drawer-el', classes: ['output-drawer'] });
        outputSearchInput.closest = (sel: string) => sel === '.output-drawer' ? outputDrawer : null;
        triggerBtn.closest = (sel: string) => {
            if (sel === '[data-action]') return triggerBtn;
            if (sel === '.run-picker-wrap') return triggerBtn;
            return null;
        };

        const toolbarSlot = createMockElement('div', { id: 'ei-toolbar-slot' });
        const mainSlot = createMockElement('main', { id: 'ei-main-slot' });
        const mainContent = createMockElement('div', { id: 'ei-main-content' });
        const outputSlot = createMockElement('div', { id: 'ei-output-slot' });
        const liveRegion = createMockElement('div', { id: 'ei-live-region' });
        const mapPopover = createMockElement('div', { id: 'map-popover' });
        const tabOverview = createMockElement('button', { id: 'tab-overview', attrs: { role: 'tab', 'data-tab': 'overview' }, onFocus });
        const tabFailures = createMockElement('button', { id: 'tab-failures', attrs: { role: 'tab', 'data-tab': 'failures' }, onFocus });
        const app = createMockElement('div', { id: 'app' });

        const byId: Record<string, MockElement> = {
            app,
            'ei-toolbar-slot': toolbarSlot,
            'ei-main-slot': mainSlot,
            'ei-main-content': mainContent,
            'ei-output-slot': outputSlot,
            'ei-live-region': liveRegion,
            'map-popover': mapPopover,
            'run-picker-trigger': triggerBtn,
            'run-picker-listbox': listbox,
            'tab-overview': tabOverview,
            'tab-failures': tabFailures
        };

        let mockNow = 10000;
        const sandbox: Record<string, unknown> = {
            acquireVsCodeApi: () => ({
                postMessage: (m: unknown) => postedMessages.push(m),
                getState: () => undefined,
                setState: () => undefined
            }),
            document: {
                get activeElement() { return focusedElement; },
                getElementById: (id: string) => byId[id] || null,
                querySelector: (sel: string) => {
                    if (sel === '#run-picker-listbox [role="option"][aria-selected="true"]') return opt1;
                    if (sel === '#run-picker-listbox [role="option"]') return opt1;
                    if (sel === '#ei-toolbar-slot [data-action="toggle-output"]') return outputToggleBtn;
                    return null;
                },
                querySelectorAll: () => [],
                addEventListener: (type: string, fn: (e: any) => void) => {
                    if (!listeners[type]) listeners[type] = [];
                    listeners[type].push(fn);
                }
            },
            window: {
                innerWidth: 1200,
                innerHeight: 800,
                matchMedia: () => ({ matches: false }),
                addEventListener: () => undefined
            },
            Date: Object.assign(Date, { now: () => mockNow }),
            setTimeout,
            clearTimeout,
            setInterval,
            clearInterval,
            Map,
            Set,
            WeakMap
        };

        vm.runInNewContext(script, sandbox);

        const dispatchClick = (target: MockElement) => {
            (listeners['click'] || []).forEach(fn => fn({ target, preventDefault: () => undefined }));
        };
        const dispatchKey = (key: string, target: MockElement) => {
            let prevented = false;
            (listeners['keydown'] || []).forEach(fn => fn({
                key,
                target,
                ctrlKey: false,
                metaKey: false,
                altKey: false,
                preventDefault: () => { prevented = true; }
            }));
            return prevented;
        };

        // 1. Opening run-picker focuses selected option and announces opening
        dispatchClick(triggerBtn);
        assert.strictEqual(focusedElement, opt1, 'Opening run-picker must move focus to selected option');
        assert.strictEqual(liveRegion.textContent, 'Execution history menu opened');

        // 2. ArrowDown navigates listbox options and updates roving tabindex
        assert.strictEqual(dispatchKey('ArrowDown', opt1), true);
        assert.strictEqual(focusedElement, opt2, 'ArrowDown inside listbox should focus second run option');
        assert.strictEqual(opt1.getAttribute('tabindex'), '-1');
        assert.strictEqual(opt2.getAttribute('tabindex'), '0');

        // 3. Escape closes listbox and restores focus to trigger button
        mockNow += 500;
        assert.strictEqual(dispatchKey('Escape', opt2), true);
        assert.strictEqual(focusedElement, triggerBtn, 'Escape in run-picker must return focus to trigger');
        assert.strictEqual(liveRegion.textContent, 'Execution history menu closed');

        // 4. Re-open and press Tab: menu closes without preventDefault (zero focus trap)
        mockNow += 500;
        dispatchClick(triggerBtn);
        assert.strictEqual(focusedElement, opt1);
        assert.strictEqual(dispatchKey('Tab', opt1), false, 'Tab must not be trapped inside run-picker menu');

        // 5. Escape dismisses visible tooltip popover without stealing focus
        mapPopover.classList.add('visible');
        mapPopover.setAttribute('aria-hidden', 'false');
        assert.strictEqual(dispatchKey('Escape', tabOverview), true);
        assert.strictEqual(mapPopover.classList.contains('visible'), false, 'Escape must dismiss visible tooltip popover');
        assert.strictEqual(mapPopover.getAttribute('aria-hidden'), 'true');

        // 6. Escape inside open Output Drawer closes drawer and returns focus to toolbar Output toggle
        mockNow += 500;
        assert.strictEqual(dispatchKey('Escape', outputSearchInput), true);
        assert.strictEqual(focusedElement, outputToggleBtn, 'Escape inside output drawer must return focus to Output button');
        assert.ok(postedMessages.some(m => m.type === 'toggleOutput' && m.showOutput === false));

        // 7. End key on tablist jumps to Failures tab and focuses it
        mockNow += 500;
        assert.strictEqual(dispatchKey('End', tabOverview), true);
        assert.strictEqual(focusedElement, tabFailures, 'End key on tablist should move focus to Failures tab');
        assert.strictEqual(liveRegion.textContent, 'Switched to failures tab');
    });

    test('Failure paths: malformed labels, invalid bounds, missing live region, and throwing matchMedia degrade safely without inconsistent state', () => {
        // Pure helper defensive checks
        assert.strictEqual(normalizeAccessibleName(undefined, 'Fallback'), 'Fallback');
        assert.strictEqual(normalizeAccessibleName(null, 'Fallback'), 'Fallback');
        assert.strictEqual(normalizeAccessibleName('   \u0000\u0007  ', 'Fallback'), 'Fallback');
        assert.strictEqual(computeRovingIndex(0, 0, 'ArrowDown'), -1);
        assert.strictEqual(computeRovingIndex(0, -5, 'ArrowUp'), -1);
        assert.strictEqual(computeRovingIndex(Number.NaN, 4, 'Home'), 0);
        assert.strictEqual(computeRovingIndex(99, 4, 'UnknownKey'), 3);

        const safeAnnouncer = createRestrainedAnnouncer({ minIntervalMs: -10 });
        assert.strictEqual(safeAnnouncer.announce(''), null);
        assert.strictEqual(safeAnnouncer.announce(null), null);
        assert.strictEqual(safeAnnouncer.announce('Ready'), 'Ready');
        safeAnnouncer.reset();
        assert.strictEqual(safeAnnouncer.announce('Ready'), 'Ready');

        // Missing DOM nodes and throwing matchMedia must never crash inspector keyboard handlers
        const snapshot = buildMultiRunOutlineSnapshot();
        const script = getExecutionInspectorScript(snapshot);
        const listeners: Record<string, Array<(e: any) => void>> = {};

        assert.doesNotThrow(() => {
            vm.runInNewContext(script, {
                acquireVsCodeApi: () => ({
                    postMessage: () => undefined,
                    getState: () => undefined,
                    setState: () => undefined
                }),
                document: {
                    activeElement: null,
                    getElementById: () => null,
                    querySelector: () => null,
                    querySelectorAll: () => [],
                    addEventListener: (type: string, fn: (e: any) => void) => {
                        if (!listeners[type]) listeners[type] = [];
                        listeners[type].push(fn);
                    }
                },
                window: {
                    innerWidth: 800,
                    innerHeight: 600,
                    matchMedia: () => { throw new Error('matchMedia unsupported'); },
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

            // Dispatch Escape and Arrow keys with null/minimal targets
            (listeners['keydown'] || []).forEach(fn => {
                fn({ key: 'Escape', target: null, preventDefault: () => undefined });
                fn({ key: 'ArrowDown', target: { tagName: 'DIV', getAttribute: () => null }, preventDefault: () => undefined });
            });
        }, 'Keyboard and accessibility handlers must degrade gracefully when DOM nodes or matchMedia are unavailable');
    });
});
