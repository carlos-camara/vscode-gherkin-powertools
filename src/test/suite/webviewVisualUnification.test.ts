import * as assert from 'assert';
import {
    SHARED_THEME_TOKEN_NAMES,
    getSharedStatusStateStyles,
    getSharedWebviewThemeStyles
} from '../../webview/themeTokens';
import { getExecutionInspectorStyles } from '../../executionInspector/webview/styles';
import { getExecutionInspectorHtml } from '../../executionInspector/webview/htmlTemplate';
import { ExecutionResultStore } from '../../executionInspector/store';
import { buildInspectorSnapshot } from '../../executionInspector/inspectorPanel';
import { generateWebviewNonce } from '../../webview/security';
import {
    getDashboardErrorHtml,
    getDashboardHtml,
    getLoadingHtml,
    ProjectHealthMetrics
} from '../../statistics';
import type { AntiPattern } from '../../antiPatternEngine';
import type { VersionedSnapshot } from '../../history';

function extractStyleBlocks(html: string): string {
    const matches = html.match(/<style\b[^>]*>([\s\S]*?)<\/style>/gi) || [];
    return matches.map(block => block.replace(/^<style\b[^>]*>/i, '').replace(/<\/style>$/i, '')).join('\n');
}

function makeSampleMetrics(): ProjectHealthMetrics {
    return {
        totalFiles: 2,
        totalFeatures: 2,
        totalScenarios: 5,
        totalBackgrounds: 1,
        totalSteps: 18,
        totalTags: 3,
        averageScenarioLength: 3.6,
        averageBackgroundLength: 2,
        largestFeatures: [{ uri: 'file:///ws/features/auth.feature', name: 'Auth', size: 10, line: 1 }],
        largestScenarios: [{ uri: 'file:///ws/features/auth.feature', line: 3, name: 'Login', size: 5 }],
        undefinedSteps: [],
        tagFrequencies: [{ name: '@smoke', count: 3, files: ['file:///ws/features/auth.feature'] }],
        stepAnalysis: {
            totalStepDefs: 6,
            unusedSteps: [],
            duplicatedSteps: [],
            ambiguousSteps: []
        },
        parseErrors: [],
        scores: {
            health: 92,
            maintainability: 100,
            complexity: 0,
            maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
            complexityPenalties: { scenarioLength: 0, largestScenario: 0, backgroundLength: 0, largestFeature: 0 }
        }
    };
}

suite('Webview Visual Style Unification & Theme Adaptation Suite', () => {
    test('Normal success case: Dashboard and Execution Inspector share all canonical VS Code theme tokens and consistent status styling', () => {
        const sharedCss = getSharedWebviewThemeStyles();
        const inspectorCss = getExecutionInspectorStyles();
        const store = new ExecutionResultStore();
        const inspectorHtml = getExecutionInspectorHtml({
            nonce: generateWebviewNonce(),
            cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
            initialSnapshot: buildInspectorSnapshot(store)
        });
        store.dispose();
        const snapshots: VersionedSnapshot[] = [
            { timestamp: '2026-12-19T10:00:00Z', health: 80, maintainability: 85, complexity: 20, techDebtTotal: 5, metricsAlgorithmVersion: '2.0' },
            { timestamp: '2026-12-20T10:00:00Z', health: 92, maintainability: 100, complexity: 0, techDebtTotal: 1, metricsAlgorithmVersion: '2.0' }
        ];
        const recs: AntiPattern[] = [
            {
                id: 'undefined-step',
                title: 'Undefined Step',
                category: 'Correctness',
                severity: 'error',
                explanation: 'Missing step implementation.',
                rationale: 'Tests fail when steps are undefined.',
                suggestedFix: 'Generate step definition.',
                affectedFiles: ['file:///ws/features/auth.feature']
            }
        ];
        const dashboardHtml = getDashboardHtml(makeSampleMetrics(), recs, '1.8.9', snapshots, 2, {
            cspSource: 'https://file+.vscode-resource.vscode-cdn.net'
        });
        const dashboardCss = extractStyleBlocks(dashboardHtml);

        for (const token of SHARED_THEME_TOKEN_NAMES) {
            assert.ok(sharedCss.includes(`${token}:`), `Shared stylesheet missing token ${token}`);
            assert.ok(inspectorCss.includes(`${token}:`), `Execution Inspector missing shared token ${token}`);
            assert.ok(dashboardCss.includes(`${token}:`), `Health Dashboard missing shared token ${token}`);
        }

        // Verify both webviews bind base typography and surfaces to VS Code variables
        assert.ok(inspectorHtml.includes('var(--gpt-font-family)'), 'Inspector must use shared VS Code font family token');
        assert.ok(dashboardCss.includes('font-family: var(--gpt-font-family)'), 'Dashboard must use shared VS Code font family token');
        assert.ok(dashboardCss.includes('font-size: var(--gpt-font-size)'), 'Dashboard must use shared VS Code font size token');

        // Verify Inspector aliases map cleanly onto shared tokens without hardcoded badge foregrounds
        assert.ok(inspectorCss.includes('--ei-bg: var(--gpt-bg);'));
        assert.ok(inspectorCss.includes('--ei-passed: var(--gpt-status-passed);'));
        assert.ok(inspectorCss.includes('color: var(--gpt-badge-on-solid);'));
        assert.ok(inspectorCss.includes('color: var(--gpt-badge-on-warning);'));
        assert.strictEqual(inspectorCss.includes('color: #ffffff;'), false, 'Inspector must not hardcode #ffffff badge text');
        assert.strictEqual(inspectorCss.includes('color: #111111;'), false, 'Inspector must not hardcode #111111 cancelled text');

        // Verify Dashboard removes hardcoded theme-hostile status hex colors
        assert.strictEqual(dashboardHtml.includes('#10b981'), false, 'Dashboard must use --gpt-status-passed instead of #10b981');
        assert.strictEqual(dashboardHtml.includes('#ef4444'), false, 'Dashboard must use --gpt-status-failed instead of #ef4444');
        assert.strictEqual(dashboardHtml.includes('#ff3b30'), false, 'Dashboard must use --gpt-status-failed instead of #ff3b30');
        assert.strictEqual(dashboardHtml.includes('#ff9500'), false, 'Dashboard must use --gpt-status-warning instead of #ff9500');
        assert.strictEqual(dashboardHtml.includes('#007aff'), false, 'Dashboard must use --gpt-status-info instead of #007aff');
        assert.strictEqual(dashboardHtml.includes('#34c759'), false, 'Dashboard must use --gpt-status-passed instead of #34c759');
        assert.ok(dashboardHtml.includes('delta-pill delta-good'), 'Dashboard deltas must use themed CSS classes');
        assert.ok(dashboardHtml.includes('badge-suppressed'), 'Suppressed badge must use themed CSS class');
        assert.ok(dashboardHtml.includes("readToken('--gpt-status-passed'"), 'Chart.js must read computed theme tokens');
    });

    test('Dark, light, and high-contrast themes: both webviews define light calibration, HC borders, forced-colors, focus-visible, and reduced motion', () => {
        const inspectorCss = getExecutionInspectorStyles();
        const dashboardCss = extractStyleBlocks(getDashboardHtml(makeSampleMetrics(), [], '1.8.9'));

        for (const [label, css] of [['Execution Inspector', inspectorCss], ['Health Dashboard', dashboardCss]] as const) {
            assert.ok(css.includes('body.vscode-light'), `${label} must calibrate light theme tokens`);
            assert.ok(css.includes('body.vscode-high-contrast'), `${label} must support dark high-contrast theme`);
            assert.ok(css.includes('body.vscode-high-contrast-light'), `${label} must support light high-contrast theme`);
            assert.ok(css.includes('var(--vscode-contrastBorder, currentColor)'), `${label} must enforce contrastBorder in high-contrast themes`);
            assert.ok(css.includes('backdrop-filter: none !important;'), `${label} must disable translucent backdrop-filter in high-contrast themes`);
            assert.ok(css.includes('@media (forced-colors: active)'), `${label} must support forced-colors mode`);
            assert.ok(css.includes('@media (prefers-reduced-motion: reduce)'), `${label} must respect prefers-reduced-motion`);
            assert.ok(css.includes(':focus-visible'), `${label} must provide visible keyboard focus outlines`);
        }
    });

    test('Narrow panel responsiveness: both webviews avoid fixed wide min-widths and collapse grids cleanly at narrow breakpoints', () => {
        const inspectorCss = getExecutionInspectorStyles();
        const dashboardCss = extractStyleBlocks(getDashboardHtml(makeSampleMetrics(), [], '1.8.9'));

        // Dashboard narrow-panel protections
        assert.ok(dashboardCss.includes('overflow-x: hidden;'), 'Dashboard body must prevent horizontal scroll overflow');
        assert.ok(dashboardCss.includes('minmax(min(100%, 240px), 1fr)'), 'Scores grid must clamp min column width to 100%');
        assert.ok(dashboardCss.includes('minmax(min(100%, 320px), 1fr)'), 'Charts grid must clamp min column width to 100%');
        assert.ok(dashboardCss.includes('minmax(min(100%, 340px), 1fr)'), 'Anti-pattern grid must clamp min column width to 100%');
        assert.ok(dashboardCss.includes('minmax(min(100%, 300px), 1fr)'), 'Metrics grid must clamp min column width to 100%');
        assert.strictEqual(dashboardCss.includes('minmax(400px, 1fr)'), false, 'Dashboard must not use fixed 400px grid minimum');
        assert.ok(dashboardCss.includes('@media (max-width: 720px)'), 'Dashboard must define medium narrow-panel breakpoint');
        assert.ok(dashboardCss.includes('@media (max-width: 480px)'), 'Dashboard must define narrow-panel single-column breakpoint');
        assert.ok(dashboardCss.includes('grid-template-columns: 1fr;'), 'Dashboard narrow breakpoint must collapse grids to 1 column');

        // Execution Inspector narrow-panel protections
        assert.ok(inspectorCss.includes('@media (max-width: 820px)'), 'Inspector must keep 820px toolbar breakpoint');
        assert.ok(inspectorCss.includes('@media (max-width: 520px)'), 'Inspector must keep 520px breakpoint');
        assert.ok(inspectorCss.includes('@media (max-width: 420px)'), 'Inspector must define <=420px narrow-panel safeguard');
    });

    test('Failure paths & fallback states: loading/error HTML use shared theme tokens under strict CSP and invalid nonces fail cleanly without corrupting state', () => {
        const stateStyles = getSharedStatusStateStyles();
        assert.ok(stateStyles.includes('--gpt-bg:'), 'Status state stylesheet must include shared theme tokens');
        assert.ok(stateStyles.includes('body.vscode-high-contrast'), 'Status state stylesheet must support high-contrast mode');
        assert.ok(stateStyles.includes('@media (max-width: 480px)'), 'Status state stylesheet must adapt to narrow panels');

        const loadingHtml = getLoadingHtml();
        const errorHtml = getDashboardErrorHtml(new Error('Simulated failure'));

        for (const [label, html] of [['loading', loadingHtml], ['error', errorHtml]] as const) {
            assert.ok(html.includes('var(--gpt-bg)'), `${label} view must use VS Code background token`);
            assert.ok(html.includes('var(--gpt-font-family)'), `${label} view must use VS Code font family token`);
            assert.ok(html.includes('gpt-state-shell'), `${label} view must render themed state shell`);
            assert.ok(html.includes("script-src 'none'"), `${label} view must keep strict scriptless CSP`);
            assert.strictEqual(/\sstyle="/i.test(html), false, `${label} view must not use inline style attributes`);
        }

        // Invalid nonce rejects cleanly and leaves subsequent renders completely healthy
        assert.throws(() => getLoadingHtml({ nonce: 'bad nonce!' }));
        assert.throws(() => getDashboardErrorHtml(new Error('x'), { nonce: '' }));
        assert.throws(() => getDashboardHtml(makeSampleMetrics(), [], '1.8.9', [], 0, { nonce: '<script>' }));

        const recoveredHtml = getDashboardHtml(makeSampleMetrics(), [], '1.8.9');
        assert.ok(recoveredHtml.includes('--gpt-status-passed:'), 'Subsequent valid render must succeed cleanly');

        // CSP compatibility & token completeness across Inspector and Dashboard CSS
        const inspectorCss = getExecutionInspectorStyles();
        assert.strictEqual(inspectorCss.includes('url("data:image/svg+xml'), false, 'Inspector CSS must not rely on data:image/svg+xml URLs blocked by strict CSP');
        assert.ok(inspectorCss.includes('--ei-font: var(--gpt-font-family);'), 'Inspector must declare --ei-font token');
        assert.ok(inspectorCss.includes('--ei-surface-elevated: var(--gpt-surface);'), 'Inspector must declare --ei-surface-elevated token');
        assert.ok(inspectorCss.includes('--ei-surface-2: var(--gpt-card);'), 'Inspector must declare --ei-surface-2 token');
        assert.strictEqual(inspectorCss.includes('rgba(0, 0, 0, 0.28)'), false, 'Inspector popovers must use shared shadow tokens instead of hardcoded rgba');
        assert.strictEqual(recoveredHtml.includes('rgba(128,128,128,0.12)'), false, 'Dashboard pills must use shared theme tokens instead of hardcoded neutral rgba');
    });
});
