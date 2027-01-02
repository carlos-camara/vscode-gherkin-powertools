import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import {
    THEME_FALLBACK_PALETTES,
    WebviewThemeKind,
    computeContrastRatio,
    computeRelativeLuminance,
    getSharedWebviewThemeStyles,
    parseHexColor,
    resolveThemeKindFromBodyClass
} from '../../webview/themeTokens';
import { getExecutionInspectorStyles } from '../../executionInspector/webview/styles';
import { getExecutionInspectorHtml } from '../../executionInspector/webview/htmlTemplate';
import { getSharedHelpersScript } from '../../executionInspector/webview/renderers/sharedHelpers';
import { getOverviewViewScript } from '../../executionInspector/webview/renderers/overviewView';
import { ExecutionResultStore } from '../../executionInspector/store';
import { buildInspectorSnapshot } from '../../executionInspector/inspectorPanel';
import { ExecutionCapabilities } from '../../executionInspector/models';
import { InspectorSnapshot } from '../../executionInspector/webview/types';
import { generateWebviewNonce } from '../../webview/security';
import { getDashboardHtml, ProjectHealthMetrics } from '../../statistics';
import type { AntiPattern } from '../../antiPatternEngine';
import type { VersionedSnapshot } from '../../history';

function makeSampleMetrics(): ProjectHealthMetrics {
    return {
        totalFiles: 2,
        totalFeatures: 2,
        totalScenarios: 4,
        totalBackgrounds: 1,
        totalSteps: 12,
        totalTags: 2,
        averageScenarioLength: 3,
        averageBackgroundLength: 2,
        largestFeatures: [{ uri: 'file:///ws/features/checkout.feature', name: 'Checkout', size: 8, line: 1 }],
        largestScenarios: [{ uri: 'file:///ws/features/checkout.feature', line: 3, name: 'Pay with card', size: 4 }],
        undefinedSteps: [],
        tagFrequencies: [{ name: '@smoke', count: 2, files: ['file:///ws/features/checkout.feature'] }],
        stepAnalysis: {
            totalStepDefs: 4,
            unusedSteps: [],
            duplicatedSteps: [],
            ambiguousSteps: []
        },
        parseErrors: [],
        scores: {
            health: 88,
            maintainability: 94,
            complexity: 12,
            maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
            complexityPenalties: { scenarioLength: 0, largestScenario: 0, backgroundLength: 0, largestFeature: 0 }
        }
    };
}

function makeSampleSnapshots(): VersionedSnapshot[] {
    return [
        { timestamp: '2026-12-19T09:00:00Z', health: 78, maintainability: 82, complexity: 24, techDebtTotal: 4, metricsAlgorithmVersion: '2.0' },
        { timestamp: '2026-12-20T09:00:00Z', health: 88, maintainability: 94, complexity: 12, techDebtTotal: 2, metricsAlgorithmVersion: '2.0' }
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
            rationale: 'Undefined steps fail runs.',
            suggestedFix: 'Generate step definition.',
            affectedFiles: ['file:///ws/features/checkout.feature']
        },
        {
            id: 'long-scenario',
            title: 'Long Scenario: Checkout',
            category: 'Maintainability',
            severity: 'warning',
            explanation: 'Scenario exceeds recommended step count.',
            rationale: 'Long scenarios are harder to diagnose.',
            suggestedFix: 'Split scenario into focused cases.',
            affectedFiles: ['file:///ws/features/checkout.feature']
        },
        {
            id: 'info-note',
            title: 'Info Recommendation: Tag hygiene',
            category: 'Style',
            severity: 'info',
            explanation: 'Informational tag advice.',
            rationale: 'Consistent tags improve filtering.',
            suggestedFix: 'Normalize tag prefixes.',
            affectedFiles: ['file:///ws/features/checkout.feature']
        }
    ];
}

function extractInlineScriptBlocks(html: string): string[] {
    const blocks: string[] = [];
    const regex = /<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(html)) !== null) {
        blocks.push(match[1]);
    }
    return blocks;
}

suite('Light, Dark & High Contrast Theme Validation Suite', () => {
    test('Normal success case: all four VS Code theme fallback palettes meet WCAG AA contrast and Activity Bar SVG uses currentColor', () => {
        const themeKinds: WebviewThemeKind[] = ['dark', 'light', 'high-contrast-dark', 'high-contrast-light'];

        for (const kind of themeKinds) {
            const palette = THEME_FALLBACK_PALETTES[kind];
            assert.strictEqual(palette.kind, kind);

            // Text foreground, muted text, link, and disabled text must meet >= 4.5:1 on both bg and card
            for (const surface of [palette.bg, palette.card]) {
                const fgRatio = computeContrastRatio(palette.fg, surface);
                const mutedRatio = computeContrastRatio(palette.muted, surface);
                const linkRatio = computeContrastRatio(palette.link, surface);
                const disabledRatio = computeContrastRatio(palette.disabledFg, surface);

                assert.ok(fgRatio !== undefined && fgRatio >= 4.5, `${kind} fg contrast ${fgRatio} below 4.5:1 on ${surface}`);
                assert.ok(mutedRatio !== undefined && mutedRatio >= 4.5, `${kind} muted contrast ${mutedRatio} below 4.5:1 on ${surface}`);
                assert.ok(linkRatio !== undefined && linkRatio >= 4.5, `${kind} link contrast ${linkRatio} below 4.5:1 on ${surface}`);
                assert.ok(disabledRatio !== undefined && disabledRatio >= 4.5, `${kind} disabledFg contrast ${disabledRatio} below 4.5:1 on ${surface}`);

                // Focus indicator and semantic statuses must meet >= 3.0:1 (UI graphics / accents) and >= 7.0:1 in High Contrast
                const minStatusContrast = kind.startsWith('high-contrast') ? 7.0 : 4.5;
                for (const [label, color] of [
                    ['focus', palette.focus],
                    ['statusPassed', palette.statusPassed],
                    ['statusFailed', palette.statusFailed],
                    ['statusErrored', palette.statusErrored],
                    ['statusWarning', palette.statusWarning],
                    ['statusInfo', palette.statusInfo]
                ] as const) {
                    const ratio = computeContrastRatio(color, surface);
                    assert.ok(
                        ratio !== undefined && ratio >= minStatusContrast,
                        `${kind} ${label} contrast ${ratio} below ${minStatusContrast}:1 on ${surface}`
                    );
                }

                const borderRatio = computeContrastRatio(palette.border, surface);
                assert.ok(borderRatio !== undefined && borderRatio >= 3.0, `${kind} border contrast ${borderRatio} below 3.0:1 on ${surface}`);
            }

            if (kind.startsWith('high-contrast')) {
                const hcFg = computeContrastRatio(palette.fg, palette.bg);
                assert.ok(hcFg !== undefined && hcFg >= 20, `${kind} primary foreground should achieve maximal HC contrast (got ${hcFg})`);
            }
        }

        // Verify Activity Bar SVG icon adapts purely via currentColor with no hardcoded palette colors
        const svgPath = path.resolve(__dirname, '../../../assets/execution-inspector.svg');
        const svgContent = fs.readFileSync(svgPath, 'utf8');
        assert.ok(svgContent.includes('stroke="currentColor"'), 'Activity Bar icon must use stroke="currentColor"');
        assert.ok(svgContent.includes('fill="currentColor"'), 'Activity Bar icon must use fill="currentColor"');
        assert.ok(!/#[0-9a-fA-F]{3,6}\b/.test(svgContent), 'Activity Bar SVG must not hardcode hex colors');
        assert.ok(!/\brgba?\s*\(/i.test(svgContent), 'Activity Bar SVG must not hardcode rgb/rgba colors');
    });

    test('Live theme switch: Dashboard Chart.js instance updates colors on live Dark -> Light -> HC Dark -> HC Light transitions and cleans up observer', () => {
        const html = getDashboardHtml(
            makeSampleMetrics(),
            makeSampleRecommendations(),
            '1.8.9',
            makeSampleSnapshots(),
            2,
            { cspSource: 'https://file+.vscode-resource.vscode-cdn.net' }
        );

        const scripts = extractInlineScriptBlocks(html);
        const chartScript = scripts.find(s => s.includes('applyDashboardThemeToCharts'));
        assert.ok(chartScript, 'Dashboard must emit live theme-sync script for Chart.js');

        // Build an in-memory harness simulating VS Code body class/CSS token mutations
        const themeTokensMap: Record<WebviewThemeKind, Record<string, string>> = {
            dark: {
                '--gpt-fg': THEME_FALLBACK_PALETTES.dark.fg,
                '--gpt-border-strong': THEME_FALLBACK_PALETTES.dark.border,
                '--gpt-font-family': 'Segoe UI',
                '--gpt-status-passed': THEME_FALLBACK_PALETTES.dark.statusPassed,
                '--gpt-status-errored': THEME_FALLBACK_PALETTES.dark.statusErrored,
                '--gpt-status-failed': THEME_FALLBACK_PALETTES.dark.statusFailed
            },
            light: {
                '--gpt-fg': THEME_FALLBACK_PALETTES.light.fg,
                '--gpt-border-strong': THEME_FALLBACK_PALETTES.light.border,
                '--gpt-font-family': 'Segoe UI',
                '--gpt-status-passed': THEME_FALLBACK_PALETTES.light.statusPassed,
                '--gpt-status-errored': THEME_FALLBACK_PALETTES.light.statusErrored,
                '--gpt-status-failed': THEME_FALLBACK_PALETTES.light.statusFailed
            },
            'high-contrast-dark': {
                '--gpt-fg': THEME_FALLBACK_PALETTES['high-contrast-dark'].fg,
                '--gpt-border-strong': THEME_FALLBACK_PALETTES['high-contrast-dark'].border,
                '--gpt-font-family': 'Segoe UI',
                '--gpt-status-passed': THEME_FALLBACK_PALETTES['high-contrast-dark'].statusPassed,
                '--gpt-status-errored': THEME_FALLBACK_PALETTES['high-contrast-dark'].statusErrored,
                '--gpt-status-failed': THEME_FALLBACK_PALETTES['high-contrast-dark'].statusFailed
            },
            'high-contrast-light': {
                '--gpt-fg': THEME_FALLBACK_PALETTES['high-contrast-light'].fg,
                '--gpt-border-strong': THEME_FALLBACK_PALETTES['high-contrast-light'].border,
                '--gpt-font-family': 'Segoe UI',
                '--gpt-status-passed': THEME_FALLBACK_PALETTES['high-contrast-light'].statusPassed,
                '--gpt-status-errored': THEME_FALLBACK_PALETTES['high-contrast-light'].statusErrored,
                '--gpt-status-failed': THEME_FALLBACK_PALETTES['high-contrast-light'].statusFailed
            }
        };

        let currentBodyClass = 'vscode-dark';
        const chartUpdateModes: string[] = [];
        let createdChartConfig: any = null;
        let observerCallback: (() => void) | null = null;
        let observerDisconnected = false;
        const windowListeners: Record<string, Array<() => void>> = {};

        class MockChart {
            static defaults: any = { color: '', font: { family: '' } };
            data: any;
            options: any;
            constructor(_ctx: unknown, config: any) {
                this.data = config.data;
                this.options = config.options;
                createdChartConfig = this;
            }
            update(mode: string) {
                chartUpdateModes.push(mode);
            }
        }

        class MockMutationObserver {
            constructor(cb: () => void) {
                observerCallback = cb;
            }
            observe(_target: unknown, opts: any) {
                assert.strictEqual(opts.attributes, true);
                assert.ok(Array.isArray(opts.attributeFilter) && opts.attributeFilter.includes('class'));
            }
            disconnect() {
                observerDisconnected = true;
            }
        }

        const mockBody = {
            get className() { return currentBodyClass; },
            set className(val: string) { currentBodyClass = val; }
        };

        const sandbox: Record<string, unknown> = {
            Chart: MockChart,
            MutationObserver: MockMutationObserver,
            filterFeatures: () => undefined,
            getComputedStyle: () => ({
                getPropertyValue: (prop: string) => {
                    const kind = resolveThemeKindFromBodyClass(currentBodyClass);
                    return themeTokensMap[kind][prop] || '';
                }
            }),
            document: {
                body: mockBody,
                documentElement: {},
                getElementById: (id: string) => {
                    if (id === 'trendsChart') {
                        return { getContext: () => ({}) };
                    }
                    if (id === 'antipatterns-header') {
                        return { textContent: '' };
                    }
                    return null;
                },
                querySelectorAll: () => []
            },
            window: {
                addEventListener: (event: string, fn: () => void) => {
                    if (!windowListeners[event]) windowListeners[event] = [];
                    windowListeners[event].push(fn);
                }
            },
            Date,
            setTimeout
        };

        vm.runInNewContext(chartScript, sandbox);

        assert.ok(createdChartConfig, 'Trends chart instance should be initialized');
        assert.ok(observerCallback, 'MutationObserver should be registered on document.body');
        assert.strictEqual(MockChart.defaults.color, THEME_FALLBACK_PALETTES.dark.fg);
        assert.strictEqual(createdChartConfig.data.datasets[0].borderColor, THEME_FALLBACK_PALETTES.dark.statusPassed);

        // Non-color series differentiation: distinct borderDash and pointStyle per series
        assert.deepStrictEqual(Array.from(createdChartConfig.data.datasets[0].borderDash), []);
        assert.deepStrictEqual(Array.from(createdChartConfig.data.datasets[1].borderDash), [6, 3]);
        assert.deepStrictEqual(Array.from(createdChartConfig.data.datasets[2].borderDash), [2, 2]);
        assert.strictEqual(createdChartConfig.data.datasets[0].pointStyle[0], 'circle');
        assert.strictEqual(createdChartConfig.data.datasets[1].pointStyle[0], 'triangle');
        assert.strictEqual(createdChartConfig.data.datasets[2].pointStyle[0], 'rect');

        // Simulate live VS Code theme switches across all four modes
        const transitions: Array<{ bodyClass: string; kind: WebviewThemeKind }> = [
            { bodyClass: 'vscode-light', kind: 'light' },
            { bodyClass: 'vscode-high-contrast', kind: 'high-contrast-dark' },
            { bodyClass: 'vscode-high-contrast-light', kind: 'high-contrast-light' },
            { bodyClass: 'vscode-dark', kind: 'dark' }
        ];

        for (const step of transitions) {
            currentBodyClass = step.bodyClass;
            (observerCallback as () => void)();
            const expected = THEME_FALLBACK_PALETTES[step.kind];
            assert.strictEqual(MockChart.defaults.color, expected.fg, `Chart default text color should match ${step.kind}`);
            assert.strictEqual(createdChartConfig.data.datasets[0].borderColor, expected.statusPassed);
            assert.strictEqual(createdChartConfig.data.datasets[1].borderColor, expected.statusErrored);
            assert.strictEqual(createdChartConfig.data.datasets[2].borderColor, expected.statusFailed);
            assert.strictEqual(createdChartConfig.options.scales.y.grid.color, expected.border);
            assert.strictEqual(createdChartConfig.options.scales.y.ticks.color, expected.fg);
            assert.strictEqual(createdChartConfig.options.plugins.legend.labels.color, expected.fg);
            assert.ok(createdChartConfig.options.plugins.tooltip, 'Chart tooltip options must be themed');
            assert.strictEqual(createdChartConfig.options.plugins.tooltip.bodyColor, expected.fg);
            assert.strictEqual(createdChartConfig.options.plugins.tooltip.borderColor, expected.border);
        }

        assert.deepStrictEqual(chartUpdateModes, ['none', 'none', 'none', 'none'], 'Each live theme transition should repaint chart via update("none")');

        // Verify observer disconnects cleanly on pagehide
        assert.ok(windowListeners['pagehide'] && windowListeners['pagehide'].length > 0, 'pagehide listener should disconnect observer');
        windowListeners['pagehide'].forEach(fn => fn());
        assert.strictEqual(observerDisconnected, true, 'MutationObserver should be disconnected on pagehide');
    });

    test('High contrast and status distinctions without color alone: symbols, border patterns, ARIA labels, and visible keyboard focus', () => {
        const dashboardHtml = getDashboardHtml(
            makeSampleMetrics(),
            makeSampleRecommendations(),
            '1.8.9',
            makeSampleSnapshots(),
            2,
            { cspSource: 'https://file+.vscode-resource.vscode-cdn.net' }
        );

        // Severity badges carry non-color symbols + explicit text + aria-label + distinct border styles
        assert.ok(dashboardHtml.includes('aria-label="Severity: error"><span aria-hidden="true">✗</span><span>error</span>'));
        assert.ok(dashboardHtml.includes('aria-label="Severity: warning"><span aria-hidden="true">⚠</span><span>warning</span>'));
        assert.ok(dashboardHtml.includes('aria-label="Severity: info"><span aria-hidden="true">ℹ</span><span>info</span>'));
        assert.ok(dashboardHtml.includes('.severity-error {') && dashboardHtml.includes('border-style: solid;'));
        assert.ok(dashboardHtml.includes('.severity-warning {') && dashboardHtml.includes('border-style: dashed;'));
        assert.ok(dashboardHtml.includes('.severity-info {') && dashboardHtml.includes('border-style: dotted;'));

        // Keyboard focus must not be stripped via outline: none on summary, search input, or select
        assert.ok(!/summary\s*\{[^}]*outline:\s*none/i.test(dashboardHtml), 'summary must preserve visible focus outline');
        assert.ok(!/id="feature-filter"[^>]*outline:\s*none/i.test(dashboardHtml), 'feature-filter select must preserve visible focus outline');
        assert.ok(dashboardHtml.includes('.spotlight-search:focus-visible'), 'spotlight-search must define explicit focus-visible ring');

        // Execution Inspector: run-dot uses statusSymbol + aria-label; ring SVG uses role="img" + aria-label
        const sharedHelpersJs = getSharedHelpersScript('{}');
        const overviewJs = getOverviewViewScript();
        assert.ok(sharedHelpersJs.includes("statusSymbol(r.status)"), 'Run picker items must display non-color status symbols');
        assert.ok(sharedHelpersJs.includes("statusSymbol(run.status)"), 'Run picker trigger must display non-color status symbol');
        assert.ok(sharedHelpersJs.includes('aria-label="Status: '), 'Run picker status badge must provide accessible label');
        assert.ok(overviewJs.includes('class="ring-svg" width="96" height="96" viewBox="0 0 96 96" role="img" aria-label="'), 'Overview donut chart must expose role=img and descriptive aria-label');

        // High contrast CSS differentiates statuses via border-style in addition to color
        const inspectorCss = getExecutionInspectorStyles();
        assert.ok(inspectorCss.includes('body.vscode-high-contrast .map-cell.skipped'));
        assert.ok(inspectorCss.includes('body.vscode-high-contrast-light .map-cell.cancelled'));
        assert.ok(inspectorCss.includes('body.vscode-high-contrast .map-cell.pending'));
        assert.ok(inspectorCss.includes('body.vscode-high-contrast .map-popover'));
        assert.ok(inspectorCss.includes('border-style: dashed;'));
        assert.ok(inspectorCss.includes('border-style: dotted;'));
        assert.ok(dashboardHtml.includes('body.vscode-high-contrast .anti-pattern-badge'), 'Dashboard anti-pattern badges must define explicit High Contrast borders');
    });

    test('Disabled controls: accessible contrast, dashed border, cursor:not-allowed, and High Contrast / forced-colors rules', () => {
        const sharedCss = getSharedWebviewThemeStyles();
        const inspectorCss = getExecutionInspectorStyles();

        // Shared theme tokens define explicit disabled control variables and High Contrast / forced-colors overrides
        assert.ok(sharedCss.includes('--gpt-disabled-fg: var(--vscode-disabledForeground'));
        assert.ok(sharedCss.includes('--gpt-disabled-border:'));
        assert.ok(sharedCss.includes('button:disabled,') && sharedCss.includes('[aria-disabled="true"]'));
        assert.ok(sharedCss.includes('body.vscode-high-contrast button:disabled'));
        assert.ok(sharedCss.includes('body.vscode-high-contrast-light button:disabled'));
        assert.ok(sharedCss.includes('color: GrayText;') && sharedCss.includes('border: 1px dashed GrayText;'));

        // Inspector buttons, chips, and pagination disabled states avoid illegible ultra-low opacity in HC
        assert.ok(inspectorCss.includes('.btn:disabled {') && inspectorCss.includes('color: var(--gpt-disabled-fg);'));
        assert.ok(inspectorCss.includes('.chip:disabled {') && inspectorCss.includes('border-style: dashed;'));
        assert.ok(inspectorCss.includes('.page-btn:disabled {') && inspectorCss.includes('border-style: dashed;'));
        assert.ok(inspectorCss.includes('body.vscode-high-contrast .btn:disabled'));
        assert.ok(inspectorCss.includes('body.vscode-high-contrast-light .page-btn:disabled'));

        // Verify disabled action button renders with explicit disabled reason when workspace is untrusted
        const caps: ExecutionCapabilities = {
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
        const store = new ExecutionResultStore();
        store.applyEvent({
            type: 'run_started',
            runId: 'untrusted-run',
            timestamp: 1000,
            framework: 'behave',
            mode: 'run',
            name: 'Untrusted run',
            workspaceName: 'ws',
            workspaceId: 'file:///ws',
            totalSelected: 1,
            capabilities: caps
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'untrusted-run',
            scenarioId: 'sc-1',
            timestamp: 1050,
            scenarioName: 'Failing scenario',
            featureName: 'Auth',
            featureUri: 'file:///ws/features/auth.feature',
            line: 3
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'untrusted-run',
            scenarioId: 'sc-1',
            endTime: 1170,
            status: 'failed',
            durationMs: 120,
            error: { message: 'boom' }
        });
        store.applyEvent({
            type: 'run_finished',
            runId: 'untrusted-run',
            timestamp: 1200,
            status: 'failed'
        });

        const snapshot: InspectorSnapshot = {
            ...buildInspectorSnapshot(store),
            isWorkspaceTrusted: false
        };
        const html = getExecutionInspectorHtml({
            nonce: generateWebviewNonce(),
            cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
            initialSnapshot: snapshot
        });
        store.dispose();

        assert.ok(html.includes('"isWorkspaceTrusted":false'), 'Initial snapshot should carry untrusted flag');
        assert.ok(html.includes('Disabled in untrusted workspace'), 'Disabled rerun button should communicate untrusted reason');
    });

    test('Failure paths: malformed colors, invalid theme classes, missing Chart/MutationObserver, and throwing getComputedStyle do not crash or corrupt state', () => {
        // Malformed hex colors return undefined safely
        assert.strictEqual(parseHexColor(''), undefined);
        assert.strictEqual(parseHexColor('rgb(255, 0, 0)'), undefined);
        assert.strictEqual(parseHexColor('#12345'), undefined);
        assert.strictEqual(parseHexColor('#gggggg'), undefined);
        assert.strictEqual(parseHexColor(null), undefined);
        assert.strictEqual(parseHexColor(undefined), undefined);

        assert.strictEqual(computeContrastRatio('invalid', '#ffffff'), undefined);
        assert.strictEqual(computeContrastRatio('#000000', 'invalid'), undefined);

        // Short 3-digit hex and boundary clamping work reliably
        assert.deepStrictEqual(parseHexColor('#fff'), { r: 255, g: 255, b: 255 });
        assert.strictEqual(computeRelativeLuminance({ r: 0, g: 0, b: 0 }), 0);
        assert.strictEqual(computeRelativeLuminance({ r: 255, g: 255, b: 255 }), 1);
        assert.strictEqual(computeContrastRatio('#ffffff', '#000000'), 21);

        // Unknown / empty theme body classes fall back safely to dark; HC Light takes precedence over light
        assert.strictEqual(resolveThemeKindFromBodyClass(undefined), 'dark');
        assert.strictEqual(resolveThemeKindFromBodyClass(null), 'dark');
        assert.strictEqual(resolveThemeKindFromBodyClass(''), 'dark');
        assert.strictEqual(resolveThemeKindFromBodyClass('unknown-theme'), 'dark');
        assert.strictEqual(resolveThemeKindFromBodyClass('vscode-light vscode-high-contrast-light'), 'high-contrast-light');
        assert.strictEqual(resolveThemeKindFromBodyClass('vscode-dark vscode-high-contrast'), 'high-contrast-dark');

        // Dashboard script degrades cleanly when Chart and MutationObserver are unavailable or getComputedStyle throws
        const html = getDashboardHtml(
            makeSampleMetrics(),
            makeSampleRecommendations(),
            '1.8.9',
            makeSampleSnapshots(),
            2,
            { cspSource: 'https://file+.vscode-resource.vscode-cdn.net' }
        );
        const chartScript = extractInlineScriptBlocks(html).find(s => s.includes('applyDashboardThemeToCharts'));
        assert.ok(chartScript);

        assert.doesNotThrow(() => {
            vm.runInNewContext(chartScript, {
                Chart: undefined,
                MutationObserver: undefined,
                filterFeatures: () => undefined,
                getComputedStyle: () => { throw new Error('style engine unavailable'); },
                document: {
                    body: {},
                    documentElement: {},
                    getElementById: () => null,
                    querySelectorAll: () => []
                },
                window: { addEventListener: () => undefined },
                Date,
                setTimeout
            });
        }, 'Dashboard script must not throw when Chart, MutationObserver, or getComputedStyle fail');
    });
});
