import * as assert from 'assert';
import { calculateHealthMetrics, getDashboardHtml, getLoadingHtml, escapeHtml, isAllowedOpenFileUri, safeJsonForInlineScript, showProjectHealthDashboard, resolveDashboardRules, formatRelativeTime, ProjectHealthMetrics } from '../../statistics';
import { WorkspaceGraph } from '../../graph';
import { SymbolCache } from '../../cache';
import * as vscode from 'vscode';

suite('Statistics Security (XSS & Escaping) Test Suite', () => {

    test('escapeHtml: Escapes <script> tags', () => {
        const input = '<script>alert(1)</script>';
        const expected = '&lt;script&gt;alert(1)&lt;/script&gt;';
        assert.strictEqual(escapeHtml(input), expected);
    });

    test('escapeHtml: Handles complex SVG payload', () => {
        const input = '<svg onload="alert(1)"></svg>';
        const expected = '&lt;svg onload=&quot;alert(1)&quot;&gt;&lt;/svg&gt;';
        assert.strictEqual(escapeHtml(input), expected);
    });

    test('safeJsonForInlineScript: Prevents </script> breakout and HTML injection', () => {
        const payload = { tag: '@</script><img src=x onerror=alert(1)>', sep: 'a\u2028b\u2029c' };
        const serialized = safeJsonForInlineScript(payload);
        assert.ok(!serialized.includes('</script>'), 'Must escape closing script tags');
        assert.ok(!serialized.includes('<img'), 'Must escape < characters');
        assert.ok(!serialized.includes('\u2028') && !serialized.includes('\u2029'), 'Must escape JS line separators');
        assert.deepStrictEqual(JSON.parse(serialized), payload);
    });

    test('isAllowedOpenFileUri: Enforces strict safe scheme allowlist', () => {
        assert.ok(isAllowedOpenFileUri('file:///workspace/features/login.feature'), 'file: URIs must be allowed');
        assert.ok(isAllowedOpenFileUri('untitled:Untitled-1'), 'untitled: URIs must be allowed');
        assert.ok(isAllowedOpenFileUri('vscode-remote://wsl+ubuntu/workspace/a.feature'), 'vscode-remote: URIs must be allowed');
        assert.strictEqual(isAllowedOpenFileUri('javascript:alert(1)'), undefined, 'javascript: URIs must be blocked');
        assert.strictEqual(isAllowedOpenFileUri('vbscript:msgbox(1)'), undefined, 'vbscript: URIs must be blocked');
        assert.strictEqual(isAllowedOpenFileUri('data:text/html,<script>alert(1)</script>'), undefined, 'data: URIs must be blocked');
        assert.strictEqual(isAllowedOpenFileUri('https://example.com/evil'), undefined, 'http/https URIs must be blocked');
        assert.strictEqual(isAllowedOpenFileUri(''), undefined, 'empty URIs must be blocked');
    });
});

function extractScriptSrcs(html: string): string[] {
    const srcs: string[] = [];
    const re = /<script\b[^>]*\bsrc="([^"]+)"/gi;
    let match: RegExpExecArray | null;
    while ((match = re.exec(html)) !== null) {
        srcs.push(match[1]);
    }
    return srcs;
}

suite('Project Health Dashboard Test Suite', () => {
    let symbolCache: SymbolCache;
    let graph: WorkspaceGraph;

    setup(() => {
        symbolCache = new SymbolCache();
        graph = new WorkspaceGraph(symbolCache);
    });

    test('getLoadingHtml: Returns valid HTML', () => {
        const html = getLoadingHtml();
        assert.ok(html.includes('Analyzing Project Health'));
    });

    test('getDashboardHtml: Renders metrics correctly', () => {
        const dummyMetrics: ProjectHealthMetrics = {
            totalFiles: 1,
            totalFeatures: 1,
            totalScenarios: 2,
            totalBackgrounds: 1,
            totalSteps: 10,
            totalTags: 5,
            averageScenarioLength: 5,
            averageBackgroundLength: 2,
            largestFeatures: [{ uri: 'file:///test.feature', name: 'Test Feature', size: 10 }],
            largestScenarios: [{ uri: 'file:///test.feature', line: 5, name: 'Very long scenario with <script>', size: 5 }],
            undefinedSteps: [],
            tagFrequencies: [{ name: '@smoke', count: 3, files: [] }],
            stepAnalysis: { totalStepDefs: 1, unusedSteps: [], duplicatedSteps: [], ambiguousSteps: [] },
            parseErrors: [],
            scores: {
                complexity: 20,
                maintainability: 95,
                health: 88,
                maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
                complexityPenalties: { scenarioLength: 0, largestScenario: 0, backgroundLength: 0, largestFeature: 0 }
            }
        };

        const dummySnapshots = [
            { timestamp: new Date(Date.now() - 10000).toISOString(), health: 80, maintainability: 90, complexity: 10, techDebtTotal: 0, metricsAlgorithmVersion: '1.0.0' },
            { timestamp: new Date().toISOString(), health: 88, maintainability: 95, complexity: 20, techDebtTotal: 0, metricsAlgorithmVersion: '1.0.0' }
        ];

        const html = getDashboardHtml(dummyMetrics, [], '1.8.0', dummySnapshots, 0, {
            chartJsSrc: 'vscode-resource://test/assets/vendor/chart.umd.min.js',
            cspSource: 'https://*.vscode-cdn.net'
        });

        assert.ok(html.includes('Very long scenario with &lt;script&gt;'));
        assert.ok(html.includes('@smoke'));
        assert.ok(html.includes('88')); // health score
        assert.ok(html.includes('since a moment ago'), 'Delta label should render in English');
        assert.ok(!html.includes('Sin cambios') && !html.includes('desde hace'), 'Dashboard HTML must not contain residual Spanish strings');
        assert.ok(html.includes('Chart.defaults.color')); // verify script block was included

        // Strict CSP & Offline Chart.js guarantees
        const scriptSrcs = extractScriptSrcs(html);
        assert.deepStrictEqual(
            scriptSrcs,
            ['vscode-resource://test/assets/vendor/chart.umd.min.js'],
            'Dashboard must only load the vendored local Chart.js script'
        );
        assert.ok(!/script-src[^;]*'unsafe-inline'/.test(html), 'CSP script-src must not allow unsafe-inline');
        assert.ok(!/script-src[^;]*https?:/i.test(html), 'CSP script-src must not allow external HTTP/HTTPS origins');
        assert.ok(/script-src 'nonce-[A-Za-z0-9+/=]+'/.test(html), 'CSP script-src must enforce a cryptographic nonce');
        assert.ok(!/\son(click|change|input)=/i.test(html), 'Dashboard HTML must not contain inline event handler attributes');
        assert.ok(!html.includes('javascript:void'), 'Dashboard HTML must not contain javascript: links');
    });

    test('getDashboardHtml: Generates unique cryptographic nonce per render', () => {
        const emptyMetrics = {
            totalFiles: 0, totalFeatures: 0, totalScenarios: 0, totalBackgrounds: 0, totalSteps: 0, totalTags: 0,
            averageScenarioLength: 0, averageBackgroundLength: 0,
            largestFeatures: [], largestScenarios: [], undefinedSteps: [], tagFrequencies: [],
            stepAnalysis: { totalStepDefs: 0, unusedSteps: [], duplicatedSteps: [], ambiguousSteps: [] },
            parseErrors: [],
            scores: {
                complexity: 0, maintainability: 100, health: 100,
                maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
                complexityPenalties: { scenarioLength: 0, largestScenario: 0, backgroundLength: 0, largestFeature: 0 }
            }
        } as ProjectHealthMetrics;

        const html1 = getDashboardHtml(emptyMetrics, [], '1.8.7');
        const html2 = getDashboardHtml(emptyMetrics, [], '1.8.7');
        const nonce1 = html1.match(/script-src 'nonce-([^']+)'/)?.[1];
        const nonce2 = html2.match(/script-src 'nonce-([^']+)'/)?.[1];
        assert.ok(nonce1 && nonce1.length >= 16, 'First render should contain a strong nonce');
        assert.ok(nonce2 && nonce2.length >= 16, 'Second render should contain a strong nonce');
        assert.notStrictEqual(nonce1, nonce2, 'Each render must generate a fresh nonce');
    });

    test('calculateHealthMetrics: Handles empty graph gracefully', async () => {
        const metrics = await calculateHealthMetrics(graph, symbolCache);
        assert.strictEqual(metrics.totalFeatures, 0);
        assert.strictEqual(metrics.totalSteps, 0);
        assert.strictEqual(metrics.scores.complexity, 0);
        assert.strictEqual(metrics.scores.maintainability, 100);
        assert.strictEqual(metrics.scores.health, 100);
    });

    test('showProjectHealthDashboard: creates webview and calculates stats', async () => {
        let webviewHtml = '';
        let webviewOptions: any;
        let onDisposeCb: (() => void) | undefined;

        let store: any = {};
        const mockContext = {
            extension: {
                packageJSON: { version: '2.0.0' }
            },
            workspaceState: {
                get: (key: string, def: any) => store[key] !== undefined ? store[key] : def,
                update: (key: string, val: any) => { store[key] = val; return Promise.resolve(); }
            }
        } as any;

        const originalCreateWebviewPanel = vscode.window.createWebviewPanel;
        const originalWithProgress = vscode.window.withProgress;

        vscode.window.createWebviewPanel = (_viewType, _title, _showOptions, options) => {
            webviewOptions = options;
            return {
                webview: {
                    set html(value: string) { webviewHtml = value; },
                    onDidReceiveMessage: () => {}
                },
                onDidDispose: (cb: () => void) => { onDisposeCb = cb; },
                dispose: () => { if (onDisposeCb) { onDisposeCb(); } }
            } as any;
        };

        vscode.window.withProgress = async (_options: any, task: any) => {
            return task({ report: () => {} } as any, { isCancellationRequested: false } as any);
        };

        try {
            await showProjectHealthDashboard(mockContext, graph, symbolCache);

            assert.ok(webviewHtml.includes('Gherkin Health'), 'Dashboard HTML should be set');
            assert.ok(webviewOptions, 'Webview options should be passed');
            assert.deepStrictEqual(webviewOptions.localResourceRoots, [], 'localResourceRoots should be empty when extensionUri is absent');
        } finally {
            if (onDisposeCb) { onDisposeCb(); }
            vscode.window.createWebviewPanel = originalCreateWebviewPanel;
            vscode.window.withProgress = originalWithProgress;
        }
    });

    test('showProjectHealthDashboard: scopes localResourceRoots strictly to assets/vendor and embeds local Chart.js', async () => {
        let webviewHtml = '';
        let webviewOptions: any;
        let onDisposeCb: (() => void) | undefined;

        let store: any = {};
        const extensionUri = vscode.Uri.file('/mock/extension');
        const mockContext = {
            extensionUri,
            extension: {
                packageJSON: { version: '2.0.0' }
            },
            workspaceState: {
                get: (key: string, def: any) => store[key] !== undefined ? store[key] : def,
                update: (key: string, val: any) => { store[key] = val; return Promise.resolve(); }
            }
        } as any;

        const originalCreateWebviewPanel = vscode.window.createWebviewPanel;
        const originalWithProgress = vscode.window.withProgress;

        vscode.window.createWebviewPanel = (_viewType, _title, _showOptions, options) => {
            webviewOptions = options;
            return {
                webview: {
                    cspSource: 'https://*.vscode-cdn.net',
                    asWebviewUri: (uri: vscode.Uri) => vscode.Uri.parse(`https://file+.vscode-resource.vscode-cdn.net${uri.path}`),
                    set html(value: string) { webviewHtml = value; },
                    onDidReceiveMessage: () => {}
                },
                onDidDispose: (cb: () => void) => { onDisposeCb = cb; },
                dispose: () => { if (onDisposeCb) { onDisposeCb(); } }
            } as any;
        };

        vscode.window.withProgress = async (_options: any, task: any) => {
            return task({ report: () => {} } as any, { isCancellationRequested: false } as any);
        };

        try {
            await showProjectHealthDashboard(mockContext, graph, symbolCache);

            const expectedVendorUri = vscode.Uri.joinPath(extensionUri, 'assets', 'vendor');
            assert.strictEqual(webviewOptions.localResourceRoots.length, 1, 'Should expose exactly one localResourceRoot');
            assert.strictEqual(
                webviewOptions.localResourceRoots[0].toString(),
                expectedVendorUri.toString(),
                'localResourceRoots must be strictly restricted to assets/vendor'
            );
            const scriptSrcs = extractScriptSrcs(webviewHtml);
            assert.strictEqual(scriptSrcs.length, 1, 'Rendered HTML should contain exactly one external script tag');
            const parsedSrc = new URL(scriptSrcs[0]);
            assert.strictEqual(
                parsedSrc.hostname,
                'file+.vscode-resource.vscode-cdn.net',
                'Script must be served exclusively from the VS Code webview resource origin'
            );
            assert.ok(
                parsedSrc.pathname.endsWith('/assets/vendor/chart.umd.min.js'),
                'Rendered HTML should reference the vendored chart.umd.min.js script'
            );
        } finally {
            if (onDisposeCb) { onDisposeCb(); }
            vscode.window.createWebviewPanel = originalCreateWebviewPanel;
            vscode.window.withProgress = originalWithProgress;
        }
    });

    test('calculateHealthMetrics: Calculates scores correctly for a populated graph', async () => {
        const dummyStep = (id: string, uri: string, definitionId?: string) => ({
            id, type: 'Step', uri, line: 1, text: 'step', keyword: 'Given', parent: 'parent', definitionId
        });

        const f1Steps = [
            dummyStep('s1', 'file:///f1.feature', 'def1'),
            dummyStep('s2', 'file:///f1.feature', undefined), // undefined
            dummyStep('s3', 'file:///f1.feature', 'def2'),
            dummyStep('s4', 'file:///f1.feature', 'def2'),
            dummyStep('s5', 'file:///f1.feature', 'def1')
        ];

        const allNodes = [
            { type: 'Feature', uri: 'file:///f1.feature', name: 'Feature 1' },
            { type: 'Scenario', uri: 'file:///f1.feature', line: 10, name: 'Scenario 1', steps: ['s1', 's2'] },
            { type: 'Scenario', uri: 'file:///f1.feature', line: 20, name: 'Scenario 2', steps: ['s3', 's4'] },
            { type: 'Background', uri: 'file:///f1.feature', line: 5, steps: ['s5'] },
            ...f1Steps,
            { type: 'Tag', name: '@smoke', targets: ['target1', 'target2'] }
        ];

        const mockGraph: any = {
            currentGeneration: {
                getAllNodes: () => allNodes,
                getAllStepDefNodes: () => [
                    { id: 'def1', pattern: 'step 1', usages: ['s1', 's5'] },
                    { id: 'def2', pattern: 'step 2', usages: ['s3', 's4'] },
                    { id: 'def3', pattern: 'unused step', usages: [] } // unused
                ],
                getAllStepNodes: () => f1Steps,
                parseErrors: new Map()
            }
        };

        const mockSymbolCache: any = {
            getStepDefinitions: async () => []
        };

        const metrics = await calculateHealthMetrics(mockGraph as WorkspaceGraph, mockSymbolCache as SymbolCache);

        // Verification of Mathematics
        // Scenarios = 2, totalSteps = 5, averageScenarioLength = 2, largestScenario = 2
        // averageBackgroundLength = 1, largestFeature = 5
        // complexity = (2/20)*40 + (2/30)*30 + (1/5)*10 + (5/100)*20 = 4 + 2 + 2 + 1 = 9
        assert.strictEqual(metrics.scores.complexity, 9, 'Complexity should be calculated precisely');

        // Step Analysis: totalStepDefs = 3, unusedSteps = 1 (33.333% capped at 30), undefinedSteps = 1 (1 out of 5 = 20%)
        // Maintainability = 100 - (30 + 20) = 50
        assert.strictEqual(metrics.scores.maintainability, 50, 'Maintainability should be calculated precisely');

        // Health = (50 * 0.6) + ((100 - 9) * 0.4) = 30 + 36.4 = 66.4 => 66
        assert.strictEqual(metrics.scores.health, 66, 'Health score should be weighted correctly');
    });

    test('calculateHealthMetrics: Enforces maximum penalty caps for maintainability', async () => {
        // To test penalty caps, we need 100% unused, 100% duplicate, 100% undefined.
        // Maintainability should drop by 30 (unused) + 40 (duplicate) + 30 (undefined) = 100 points -> score 0.
        const mockGraph: any = {
            currentGeneration: {
                getAllNodes: () => [
                    { type: 'Scenario', steps: [ { definitionId: undefined, keyword: 'Given' } ] },
                    { type: 'Scenario', steps: [ { definitionId: undefined, keyword: 'When' } ] },
                    { type: 'Scenario', steps: [ { definitionId: undefined, keyword: 'Then' } ] },
                    { type: 'Scenario', steps: [ { definitionId: undefined, keyword: 'Given' } ] },
                    { type: 'Scenario', steps: [ { definitionId: undefined, keyword: 'When' } ] },
                    { type: 'Scenario', steps: [ { definitionId: undefined, keyword: 'Then' } ] },
                    { type: 'Scenario', steps: [ { definitionId: undefined, keyword: 'Given' } ] },
                    { type: 'Scenario', steps: [ { definitionId: undefined, keyword: 'When' } ] },
                    { type: 'Scenario', steps: [ { definitionId: undefined, keyword: 'Then' } ] },
                    { type: 'Scenario', steps: [ { definitionId: undefined, keyword: 'Given' } ] },
                    ...new Array(10).fill({ type: 'Step', definitionId: undefined })
                ],
                getAllStepDefNodes: () => [],
                getAllStepNodes: () => [],
                parseErrors: new Map()
            }
        };

        const mockSymbolCache: any = { getStepDefinitions: async () => [] };
        
        // Mock the StepAnalyzer to return catastrophic results
        const originalAnalyzer = require('../../stepAnalyzer').StepAnalyzer;
        require('../../stepAnalyzer').StepAnalyzer = class {
            constructor() {}
            async analyze() {
                return {
                    totalStepDefs: 10,
                    unusedSteps: new Array(10), // 100% unused -> 30 penalty
                    duplicatedSteps: new Array(10), // 100% duplicate -> 40 penalty
                    ambiguousSteps: []
                };
            }
        };

        // Mock steps for 100% undefined -> 30 penalty
        mockGraph.currentGeneration.getAllStepNodes = () => new Array(10).fill({ type: 'Step', definitionId: undefined });

        try {
            const metrics = await calculateHealthMetrics(mockGraph as WorkspaceGraph, mockSymbolCache as SymbolCache);
            assert.strictEqual(metrics.scores.maintainability, 0, `Maintainability should hit 0, but was ${metrics.scores.maintainability}. Penalties: ${JSON.stringify(metrics.scores.maintainabilityPenalties)}`);
        } finally {
            require('../../stepAnalyzer').StepAnalyzer = originalAnalyzer;
        }
    });

    test('showProjectHealthDashboard: honors unified configService maxSteps thresholds', async () => {
        let webviewHtml = '';
        let onDisposeCb: (() => void) | undefined;

        const store: Record<string, unknown> = {};
        const mockContext = {
            extension: { packageJSON: { version: '2.0.0' } },
            workspaceState: {
                get: (key: string, def: any) => store[key] !== undefined ? store[key] : def,
                update: (key: string, val: any) => { store[key] = val; return Promise.resolve(); }
            }
        } as any;

        const steps = Array.from({ length: 18 }, (_, i) => ({
            id: `step-${i}`,
            type: 'Step',
            uri: 'file:///oversized.feature',
            line: i + 3,
            keyword: 'Given',
            text: `step ${i}`,
            definitionId: 'def-1'
        }));
        const fakeGraph = {
            initialize: async () => {},
            currentGeneration: {
                getAllNodes: () => [
                    { id: 'f1', type: 'Feature', uri: 'file:///oversized.feature', line: 1, name: 'F1', tags: [] },
                    { id: 's1', type: 'Scenario', uri: 'file:///oversized.feature', line: 2, name: 'Long Flow', tags: [], steps },
                    ...steps
                ],
                getAllStepDefNodes: () => [],
                getAllStepNodes: () => steps,
                parseErrors: new Map()
            }
        } as unknown as WorkspaceGraph;

        const fakeConfigService = {
            getConfiguration: () => ({
                rules: {
                    'oversized-scenario': { severity: 'warning', maxSteps: 20 },
                    'oversized-feature': { severity: 'info', maxSteps: 50 }
                }
            })
        } as any;

        const originalCreateWebviewPanel = vscode.window.createWebviewPanel;
        const originalWithProgress = vscode.window.withProgress;

        vscode.window.createWebviewPanel = () => ({
            webview: {
                set html(value: string) { webviewHtml = value; },
                onDidReceiveMessage: () => {}
            },
            onDidDispose: (cb: () => void) => { onDisposeCb = cb; },
            dispose: () => { if (onDisposeCb) { onDisposeCb(); } }
        } as any);

        vscode.window.withProgress = async (_options: any, task: any) => task({ report: () => {} } as any, { isCancellationRequested: false } as any);

        try {
            await showProjectHealthDashboard(mockContext, fakeGraph, symbolCache, fakeConfigService);
            assert.ok(!webviewHtml.includes('Oversized Scenario'), '18-step scenario should not be flagged when maxSteps is 20');
        } finally {
            if (onDisposeCb) { onDisposeCb(); }
            vscode.window.createWebviewPanel = originalCreateWebviewPanel;
            vscode.window.withProgress = originalWithProgress;
        }
    });

    test('resolveDashboardRules: prefers gherkinPowerTools.rules over legacy antiPatterns.rules', () => {
        const originalGetConfig = vscode.workspace.getConfiguration;
        vscode.workspace.getConfiguration = ((section?: string) => ({
            inspect: (key: string) => {
                if (section === 'gherkinPowerTools.antiPatterns' && key === 'rules') {
                    return { workspaceValue: { 'oversized-scenario': 'off', 'unused-steps': 'warning' } };
                }
                if (section === 'gherkinPowerTools' && key === 'rules') {
                    return { workspaceValue: { 'oversized-scenario': { severity: 'error', maxSteps: 20 } } };
                }
                return undefined;
            },
            get: () => undefined
        })) as any;

        try {
            const rules = resolveDashboardRules(undefined, undefined);
            assert.deepStrictEqual(rules['oversized-scenario'], { severity: 'error', maxSteps: 20 });
            assert.strictEqual(rules['unused-steps'], 'warning');
        } finally {
            vscode.workspace.getConfiguration = originalGetConfig;
        }
    });

    test('formatRelativeTime: formats all relative time intervals in English', () => {
        const now = Date.UTC(2026, 11, 8, 12, 0, 0);
        const isoOffset = (ms: number) => new Date(now - ms).toISOString();
        const MINUTE = 60 * 1000;
        const HOUR = 60 * MINUTE;
        const DAY = 24 * HOUR;

        assert.strictEqual(formatRelativeTime(isoOffset(30 * 1000), now), 'a moment ago');
        assert.strictEqual(formatRelativeTime(isoOffset(5 * MINUTE), now), '5 min ago');
        assert.strictEqual(formatRelativeTime(isoOffset(3 * HOUR), now), '3h ago');
        assert.strictEqual(formatRelativeTime(isoOffset(1 * DAY), now), 'yesterday');
        assert.strictEqual(formatRelativeTime(isoOffset(4 * DAY), now), '4 days ago');
        assert.strictEqual(formatRelativeTime(isoOffset(10 * DAY), now), 'last week');
        assert.strictEqual(formatRelativeTime(isoOffset(18 * DAY), now), '2 weeks ago');
        assert.strictEqual(formatRelativeTime(isoOffset(35 * DAY), now), 'last month');
        assert.strictEqual(formatRelativeTime(isoOffset(90 * DAY), now), '3 months ago');
        assert.strictEqual(formatRelativeTime('not-a-date', now), 'last analysis');
    });

    test('getDashboardHtml: renders English "= No change" when score deltas are zero', () => {
        const unchangedMetrics: ProjectHealthMetrics = {
            totalFiles: 1,
            totalFeatures: 1,
            totalScenarios: 1,
            totalBackgrounds: 0,
            totalSteps: 3,
            totalTags: 0,
            averageScenarioLength: 3,
            averageBackgroundLength: 0,
            largestFeatures: [],
            largestScenarios: [],
            undefinedSteps: [],
            tagFrequencies: [],
            stepAnalysis: { totalStepDefs: 1, unusedSteps: [], duplicatedSteps: [], ambiguousSteps: [] },
            parseErrors: [],
            scores: {
                complexity: 10,
                maintainability: 90,
                health: 85,
                maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
                complexityPenalties: { scenarioLength: 0, largestScenario: 0, backgroundLength: 0, largestFeature: 0 }
            }
        };
        const snapshots = [
            { timestamp: new Date(Date.now() - 3600_000).toISOString(), health: 85, maintainability: 90, complexity: 10, techDebtTotal: 0, metricsAlgorithmVersion: '1.0.0' },
            { timestamp: new Date().toISOString(), health: 85, maintainability: 90, complexity: 10, techDebtTotal: 0, metricsAlgorithmVersion: '1.0.0' }
        ];
        const html = getDashboardHtml(unchangedMetrics, [], '1.8.9', snapshots, 0);
        assert.ok(html.includes('= No change'), 'Zero delta should render "= No change"');
        assert.ok(!html.includes('Sin cambios'), 'Dashboard HTML must not render Spanish "Sin cambios"');
    });
});
