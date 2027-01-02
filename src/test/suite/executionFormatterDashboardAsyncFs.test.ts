import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
import * as vscode from 'vscode';
import { ConfigurationService, DEFAULT_CONFIG } from '../../configuration';
import { GherkinFormattingEditProvider } from '../../formatter';
import { GherkinTestController } from '../../testController';
import { SymbolCache } from '../../cache';
import { clearAllExecutionReservations, debugBehave } from '../../execution';
import { clearBehaveProjectConfigCache, getCachedBehaveProjectConfig, loadBehaveProjectConfigAsync } from '../../behaveConfig';
import { BehaveFileDiscoveryService } from '../../discovery';
import { SuppressionEngine } from '../../suppressions';
import { MetricsHistory, clearGitBranchCache, readGitBranchFromRootAsync } from '../../history';
import { ExecutionResultStore } from '../../executionInspector/store';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { buildInspectorSnapshot, probeRunSourceFilesAsync } from '../../executionInspector/webview/viewModels';
import {
    HEALTH_DASHBOARD_PERSISTED_STATE_KEY,
    buildPersistedHealthDashboardViewState,
    loadPersistedHealthDashboardState,
    savePersistedHealthDashboardState
} from '../../webview/statePersistence';
import { validateHealthDashboardMessage } from '../../webview/healthDashboardMessaging';
import { getDashboardHtml, handleHealthDashboardMessage } from '../../statistics';
import type { ProjectHealthMetrics } from '../../healthMetricsTypes';
import type { AntiPattern } from '../../antiPatternEngine';
import { ResourceIdentity } from '../../utils/resourceIdentity';

class InMemoryMemento implements vscode.Memento {
    private readonly data = new Map<string, unknown>();

    public keys(): readonly string[] {
        return Array.from(this.data.keys());
    }

    public get<T>(key: string): T | undefined;
    public get<T>(key: string, defaultValue: T): T;
    public get<T>(key: string, defaultValue?: T): T | undefined {
        return this.data.has(key) ? (this.data.get(key) as T) : defaultValue;
    }

    public async update(key: string, value: unknown): Promise<void> {
        if (value === undefined) {
            this.data.delete(key);
        } else {
            this.data.set(key, value);
        }
    }
}

function createMinimalHealthMetrics(): ProjectHealthMetrics {
    return {
        totalFiles: 1,
        totalFeatures: 1,
        totalScenarios: 2,
        totalBackgrounds: 0,
        totalSteps: 6,
        totalTags: 1,
        averageScenarioLength: 3,
        averageBackgroundLength: 0,
        largestFeatures: [],
        largestScenarios: [],
        undefinedSteps: [],
        parseErrors: [],
        tagFrequencies: [{ name: '@smoke', count: 2, files: [] }],
        stepAnalysis: {
            totalStepDefs: 6,
            unusedSteps: [],
            duplicatedSteps: [],
            ambiguousSteps: []
        },
        scores: {
            maintainability: 92,
            complexity: 90,
            health: 91,
            maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
            complexityPenalties: { scenarioLength: 0, largestScenario: 0, backgroundLength: 0, largestFeature: 0 }
        }
    };
}

function createFakeConfigService(): ConfigurationService {
    return {
        getConfiguration: () => DEFAULT_CONFIG
    } as unknown as ConfigurationService;
}

suite('Execution Reservations, Range Formatting, Dashboard Persistence & Async Host I/O Suite', () => {
    let tmpDir: string;

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-pt-b4-'));
        clearBehaveProjectConfigCache();
        clearGitBranchCache();
        clearAllExecutionReservations();
    });

    teardown(() => {
        clearAllExecutionReservations();
        clearBehaveProjectConfigCache();
        clearGitBranchCache();
        try {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        } catch {
            // Ignore Windows temp handle lag
        }
    });

    test('Synchronous execution reservations prevent orphan TestRuns and concurrent debug races', async () => {
        const configService = createFakeConfigService();
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        const fakeContext = { subscriptions: [] } as unknown as vscode.ExtensionContext;
        const testController = new GherkinTestController(
            fakeContext,
            configService,
            `gherkin-tests-b4-${Date.now()}`,
            store
        );
        const priv = testController as any;

        const existingFeature = path.join(tmpDir, 'sync_reserve.feature');
        fs.writeFileSync(existingFeature, 'Feature: Sync Reserve\n  Scenario: One\n    Given a step\n', 'utf8');
        const deletedFeature = path.join(tmpDir, 'deleted_before_run.feature');

        let createTestRunCount = 0;
        const warnings: string[] = [];
        const originalCreateTestRun = priv.controller.createTestRun.bind(priv.controller);
        const originalShowWarning = vscode.window.showWarningMessage;
        const originalShowError = vscode.window.showErrorMessage;
        const originalGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;

        let resolveFirstRun!: () => void;
        const firstRunGate = new Promise<void>(resolve => { resolveFirstRun = resolve; });

        // Stub adapter to hold the first run open without spawning a real process
        const fakeAdapter = {
            id: 'behave',
            frameworkKey: 'behave',
            displayName: 'Behave',
            capabilities: BEHAVE_CAPABILITIES,
            runTarget: async (_req: unknown) => {
                await firstRunGate;
                return { exitCode: 0, cancelled: false };
            }
        };
        const origResolve = priv.adapterRegistry.resolve.bind(priv.adapterRegistry);
        priv.adapterRegistry.resolve = () => fakeAdapter;

        try {
            (vscode.workspace as any).getWorkspaceFolder = () => ({
                uri: vscode.Uri.file(tmpDir),
                name: 'tmp-b4-ws',
                index: 0
            });
            (vscode.window as any).showWarningMessage = async (msg: string) => {
                warnings.push(msg);
                return undefined;
            };
            (vscode.window as any).showErrorMessage = async (_msg: string) => undefined;

            priv.controller.createTestRun = (req: vscode.TestRunRequest) => {
                createTestRunCount++;
                return originalCreateTestRun(req);
            };

            const existingUri = vscode.Uri.file(existingFeature);
            const existingItem = priv.controller.createTestItem(existingUri.toString(), 'sync_reserve.feature', existingUri);
            priv.controller.items.add(existingItem);

            // 1. Concurrent runHandler invocations on the same target: second rejects synchronously
            //    and creates ZERO orphan TestRun instances.
            const cts1 = new vscode.CancellationTokenSource();
            const cts2 = new vscode.CancellationTokenSource();
            const p1 = priv.runHandler(new vscode.TestRunRequest([existingItem]), cts1.token, 'run');
            const p2 = priv.runHandler(new vscode.TestRunRequest([existingItem]), cts2.token, 'run');

            const secondAccepted = await p2;
            assert.strictEqual(secondAccepted, false, 'Concurrent duplicate runHandler call must be rejected');
            assert.ok(warnings.some(w => w.includes('already running')), 'Duplicate call must warn user');
            assert.ok(createTestRunCount <= 1, 'Rejected duplicate run must never create a second TestRun');

            resolveFirstRun();
            await p1;
            assert.strictEqual(createTestRunCount, 1, 'Exactly one TestRun must be created for the accepted run');
            cts1.dispose();
            cts2.dispose();

            // 2. Deleted feature target: releases reservation cleanly and creates ZERO TestRun
            const deletedUri = vscode.Uri.file(deletedFeature);
            const deletedItem = priv.controller.createTestItem(deletedUri.toString(), 'deleted_before_run.feature', deletedUri);
            priv.controller.items.add(deletedItem);
            const runsBeforeDeleted = createTestRunCount;
            const ctsDeleted = new vscode.CancellationTokenSource();
            const deletedResult = await priv.runHandler(new vscode.TestRunRequest([deletedItem]), ctsDeleted.token, 'run');
            ctsDeleted.dispose();
            assert.strictEqual(deletedResult, false, 'Deleted feature run must return false');
            assert.strictEqual(createTestRunCount, runsBeforeDeleted, 'Deleted feature must not create an orphan TestRun');

            // 3. Concurrent debugBehave calls on the same target race synchronously before async stat check
            const debugTargetUri = vscode.Uri.file(existingFeature);
            const ctsDbg1 = new vscode.CancellationTokenSource();
            const ctsDbg2 = new vscode.CancellationTokenSource();
            // Cancel token 1 right after microtask so debugBehave exits cleanly without needing debugpy
            const dbg1 = debugBehave(debugTargetUri, 2, configService, undefined, ctsDbg1.token);
            const dbg2 = debugBehave(debugTargetUri, 2, configService, undefined, ctsDbg2.token);
            ctsDbg1.cancel();
            const [res1, res2] = await Promise.all([dbg1, dbg2]);
            ctsDbg1.dispose();
            ctsDbg2.dispose();
            assert.strictEqual(res2, false, 'Second concurrent debugBehave must be blocked synchronously');
            assert.strictEqual(res1, false, 'Cancelled first debugBehave must exit cleanly and release reservation');
        } finally {
            priv.adapterRegistry.resolve = origResolve;
            priv.controller.createTestRun = originalCreateTestRun;
            (vscode.workspace as any).getWorkspaceFolder = originalGetWorkspaceFolder;
            vscode.window.showWarningMessage = originalShowWarning;
            vscode.window.showErrorMessage = originalShowError;
            testController.dispose();
            store.dispose();
        }
    });

    test('Range formatting normalizes reversed/EOF ranges, excludes col-0 trailing lines, and formats expanded JSON DocStrings', async () => {
        const configService = createFakeConfigService();
        const formatter = new GherkinFormattingEditProvider(configService);
        const token = new vscode.CancellationTokenSource().token;

        try {
            // 1. Compact 1-line JSON DocString that expands to multi-line pretty JSON
            const docStringContent = [
                'Feature: Range Formatting',
                '  Scenario: Compact JSON payload',
                '    Given the payload is:',
                '      """json',
                '      {"a":1,"b":2}',
                '      """',
                '    Then    it   should   remain   untouched'
            ].join('\n');

            const doc = await vscode.workspace.openTextDocument({ language: 'feature', content: docStringContent });

            // Reversed range targeting inside the compact JSON DocString (lines 5 -> 3)
            const reversedRange = new vscode.Range(new vscode.Position(5, 3), new vscode.Position(3, 0));
            const reversedEdits = await formatter.provideDocumentRangeFormattingEdits(
                doc,
                reversedRange,
                { tabSize: 2, insertSpaces: true },
                token
            );
            assert.strictEqual(reversedEdits.length, 1, 'Reversed range over compact JSON DocString must produce a valid edit');
            assert.ok(reversedEdits[0].newText.includes('"a": 1,'), 'Expanded JSON line 1 must be preserved');
            assert.ok(reversedEdits[0].newText.includes('"b": 2'), 'Expanded JSON line 2 must be preserved');
            assert.ok(reversedEdits[0].newText.trimEnd().endsWith('"""'), 'Closing DocString delimiter must be preserved');
            assert.ok(!reversedEdits[0].newText.includes('remain'), 'Lines outside the DocString range must stay untouched');

            // 2. Multi-line selection ending at column 0 of line 6 must NOT include line 6
            const colZeroContent = [
                'Feature: Col Zero',
                'Scenario: First',
                'Given    unformatted   line',
                'Then    trailing   line   stays   as   is'
            ].join('\n');
            const colZeroDoc = await vscode.workspace.openTextDocument({ language: 'feature', content: colZeroContent });
            const colZeroRange = new vscode.Range(new vscode.Position(2, 0), new vscode.Position(3, 0));
            const colZeroEdits = await formatter.provideDocumentRangeFormattingEdits(
                colZeroDoc,
                colZeroRange,
                { tabSize: 2, insertSpaces: true },
                token
            );
            assert.strictEqual(colZeroEdits.length, 1);
            assert.strictEqual(colZeroEdits[0].range.start.line, 2);
            assert.strictEqual(colZeroEdits[0].range.end.line, 2, 'Col-0 end line must be excluded from replacement range');
            assert.ok(!colZeroEdits[0].newText.includes('trailing'), 'Line at col-0 end boundary must not be rewritten');

            // 3. Out-of-bounds EOF range clamps cleanly without throwing
            const syntheticEofRange = {
                start: new vscode.Position(2, 0),
                end: new vscode.Position(999, 50)
            } as vscode.Range;
            const eofEdits = await formatter.provideDocumentRangeFormattingEdits(
                colZeroDoc,
                syntheticEofRange,
                { tabSize: 2, insertSpaces: true },
                token
            );
            assert.strictEqual(eofEdits.length, 1);
            assert.strictEqual(eofEdits[0].range.end.line, colZeroDoc.lineCount - 1, 'EOF range must clamp to last line');
        } finally {
            // No unmanaged disposables
        }
    });

    test('Project Health Dashboard persists allowlisted view state across close/reopen via workspaceState and VM execution', async () => {
        const memento = new InMemoryMemento();
        const sigA = 'ws:project-a-sig';
        const sigB = 'ws:project-b-sig';
        const metrics = createMinimalHealthMetrics();
        const recommendations: AntiPattern[] = [
            {
                id: 'long-scenario',
                title: 'Long Scenario',
                severity: 'warning',
                category: 'Maintainability',
                explanation: 'Too many steps',
                rationale: 'Hard to read',
                suggestedFix: 'Split scenario',
                affectedFiles: ['file:///ws/a.feature'],
                affectedItems: []
            }
        ];

        // 1. Strict message validation accepts safe saveViewState and rejects malformed/oversized inputs
        const validMsg = validateHealthDashboardMessage(
            { protocolVersion: 1, command: 'saveViewState', expandedPanels: ['panel-complexity'], activeFilterType: 'complexity' },
            { validateUri: (u) => u }
        );
        assert.ok(validMsg && validMsg.command === 'saveViewState');
        assert.strictEqual(
            validateHealthDashboardMessage(
                { protocolVersion: 1, command: 'saveViewState', expandedPanels: ['<script>'], activeFilterType: '' },
                { validateUri: (u) => u }
            ),
            undefined,
            'Unsafe panel IDs must be rejected by validator'
        );
        assert.strictEqual(
            validateHealthDashboardMessage(
                { protocolVersion: 1, command: 'saveViewState', expandedPanels: [], activeFilterType: '', extra: true },
                { validateUri: (u) => u }
            ),
            undefined,
            'Unexpected keys must be rejected by validator'
        );

        // Helper to execute the inline dashboard script inside a minimal DOM VM
        const runDashboardScriptInVm = (
            html: string,
            options: { initialPanelExpanded?: boolean; initialBadgePressed?: boolean }
        ) => {
            const scriptMatch = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/);
            assert.ok(scriptMatch, 'Dashboard HTML must contain an inline script block');

            const postedMessages: unknown[] = [];
            let localWebviewState: unknown = undefined;

            const panelClasses = new Set<string>(options.initialPanelExpanded ? ['metric-panel', 'expanded'] : ['metric-panel']);
            const panelEl = {
                classList: {
                    add: (c: string) => panelClasses.add(c),
                    remove: (c: string) => panelClasses.delete(c),
                    contains: (c: string) => panelClasses.has(c)
                }
            };
            const headerAttrs = new Map<string, string>([
                ['aria-controls', 'panel-maintainability'],
                ['aria-expanded', options.initialPanelExpanded ? 'true' : 'false']
            ]);
            const headerBtn = {
                getAttribute: (k: string) => headerAttrs.get(k) ?? null,
                setAttribute: (k: string, v: string) => headerAttrs.set(k, v),
                closest: () => panelEl
            };
            const badgeAttrs = new Map<string, string>([
                ['data-type', 'complexity'],
                ['aria-pressed', options.initialBadgePressed ? 'true' : 'false']
            ]);
            const badgeEl = {
                getAttribute: (k: string) => badgeAttrs.get(k) ?? null,
                setAttribute: (k: string, v: string) => badgeAttrs.set(k, v),
                classList: { add: () => undefined, remove: () => undefined, toggle: () => undefined }
            };

            let filteredWith: string | undefined;
            const sandbox: Record<string, unknown> = {
                acquireVsCodeApi: () => ({
                    getState: () => localWebviewState,
                    setState: (s: unknown) => { localWebviewState = s; },
                    postMessage: (m: unknown) => { postedMessages.push(m); }
                }),
                document: {
                    querySelectorAll: (sel: string) => {
                        if (sel === '.metric-header[aria-controls]') return [headerBtn];
                        if (sel === '.anti-pattern-badge') return [badgeEl];
                        return [];
                    },
                    querySelector: (sel: string) => {
                        if (sel === '.anti-pattern-badge[aria-pressed="true"]') {
                            return badgeAttrs.get('aria-pressed') === 'true' ? badgeEl : null;
                        }
                        return null;
                    },
                    getElementById: () => null,
                    addEventListener: () => undefined,
                    body: { classList: { contains: () => false } },
                    documentElement: {}
                },
                window: {
                    matchMedia: () => ({ matches: true }),
                    addEventListener: () => undefined,
                    getComputedStyle: () => ({ getPropertyValue: () => '' })
                },
                MutationObserver: class {
                    observe() { /* no-op */ }
                },
                Chart: undefined,
                setTimeout: () => 0,
                clearTimeout: () => undefined
            };

            const ctx = vm.createContext(sandbox);
            // Extract only the persistence functions plus hook filterByType so we test real script logic
            const persistIdx = scriptMatch[1].indexOf('const DASHBOARD_STATE_VERSION');
            const endIdx = scriptMatch[1].indexOf('function getDashboardScrollBehavior');
            assert.ok(persistIdx > -1 && endIdx > persistIdx, 'Expected persistence section in dashboard script');
            const snippet = `
                const vscode = acquireVsCodeApi();
                function filterByType(type, badge) {
                    __filteredType = type;
                    badge.setAttribute('aria-pressed', 'true');
                }
                ${scriptMatch[1].slice(persistIdx, endIdx)}
                this.__persist = persistDashboardViewState;
                this.__restore = restoreDashboardViewState;
            `;
            vm.runInContext(snippet, ctx);
            return {
                ctx,
                postedMessages,
                headerAttrs,
                badgeAttrs,
                panelClasses,
                getFilteredType: () => (ctx as any).__filteredType as string | undefined ?? filteredWith
            };
        };

        // 2. Session 1: user expands panel & activates filter -> persists via host saveViewState to workspaceState
        const html1 = getDashboardHtml(metrics, recommendations, '1.9.0', [], 0, {
            workspaceSignature: sigA
        });
        const vm1 = runDashboardScriptInVm(html1, { initialPanelExpanded: true, initialBadgePressed: true });
        (vm1.ctx as any).__persist();
        assert.strictEqual(vm1.postedMessages.length, 1, 'persistDashboardViewState must post saveViewState to host');

        // Serialize across the V8 VM realm boundary to mirror real VS Code webview IPC cloning
        const wireMessage = JSON.parse(JSON.stringify(vm1.postedMessages[0]));
        const handled = await handleHealthDashboardMessage(wireMessage, {
            metrics,
            symbolCache: new SymbolCache(),
            isPanelActive: () => true,
            saveViewState: async (expandedPanels, activeFilterType) => {
                await savePersistedHealthDashboardState(
                    memento,
                    buildPersistedHealthDashboardViewState(sigA, expandedPanels, activeFilterType)
                );
            }
        });
        assert.strictEqual(handled, true);
        assert.ok(memento.get(HEALTH_DASHBOARD_PERSISTED_STATE_KEY), 'State must be saved under healthDashboard.viewState.v1');

        // 3. Session 2 (close/reopen or reload with empty vscode.getState()): restores from initialViewState
        const restoredForA = loadPersistedHealthDashboardState(memento, sigA);
        assert.ok(restoredForA);
        assert.deepStrictEqual(restoredForA!.expandedPanels, ['panel-maintainability']);
        assert.strictEqual(restoredForA!.activeFilterType, 'complexity');

        const html2 = getDashboardHtml(metrics, recommendations, '1.9.0', [], 0, {
            workspaceSignature: sigA,
            initialViewState: restoredForA
        });
        const vm2 = runDashboardScriptInVm(html2, { initialPanelExpanded: false, initialBadgePressed: false });
        (vm2.ctx as any).__restore();
        assert.strictEqual(vm2.headerAttrs.get('aria-expanded'), 'true', 'Expanded panel must restore across panel reopen');
        assert.strictEqual(vm2.panelClasses.has('expanded'), true);
        assert.strictEqual(vm2.getFilteredType(), 'complexity', 'Active filter must restore across panel reopen');

        // 4. Workspace isolation & corrupted storage safety
        assert.strictEqual(
            loadPersistedHealthDashboardState(memento, sigB),
            undefined,
            'Workspace A dashboard state must never leak into Workspace B'
        );
        await memento.update(HEALTH_DASHBOARD_PERSISTED_STATE_KEY, { version: 99, bad: true });
        assert.strictEqual(loadPersistedHealthDashboardState(memento, sigA), undefined);

        // 5. SECURITY.md documents the new workspaceState key and stays within 400-char line limit
        const securityMd = fs.readFileSync(path.resolve(__dirname, '../../../SECURITY.md'), 'utf8');
        assert.ok(securityMd.includes(HEALTH_DASHBOARD_PERSISTED_STATE_KEY));
        securityMd.split(/\r?\n/).forEach((line, idx) => {
            assert.ok(line.length <= 400, `SECURITY.md:${idx + 1} exceeds 400 chars (${line.length})`);
        });
    });

    test('Extension Host hot paths probe Inspector sources, suppressions, Git branch, and Behave config asynchronously', async () => {
        // 1. Inspector async source probing + buildInspectorSnapshot with precomputed probes (zero sync disk read)
        const featurePath = path.join(tmpDir, 'probe_async.feature');
        const originalText = 'Feature: Async Probe\n  Scenario: S\n    Given a step\n';
        fs.writeFileSync(featurePath, originalText, 'utf8');
        const featureUri = vscode.Uri.file(featurePath);

        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        try {
            const crypto = require('crypto');
            const origHash = crypto.createHash('sha256').update(originalText, 'utf8').digest('hex');
            const canonicalKey = ResourceIdentity.getCanonicalUriString(featureUri);
            store.applyEvent({
                type: 'run_started',
                runId: 'async-probe-run',
                name: 'Async Probe',
                framework: 'Behave',
                mode: 'run',
                workspaceId: vscode.Uri.file(tmpDir).toString(),
                capabilities: BEHAVE_CAPABILITIES,
                sourceSnapshots: {
                    [canonicalKey]: {
                        uri: featureUri.toString(),
                        canonicalUri: canonicalKey,
                        contentHash: origHash,
                        capturedAt: 1000
                    }
                },
                totalSelected: 1,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'scenario_started',
                runId: 'async-probe-run',
                scenarioId: 'sc-1',
                featureId: featureUri.toString(),
                featureName: 'Async Probe',
                featureUri: featureUri.toString(),
                scenarioName: 'S',
                line: 2,
                timestamp: 1010
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'async-probe-run',
                scenarioId: 'sc-1',
                status: 'passed',
                durationMs: 10,
                endTime: 1020
            });
            store.applyEvent({
                type: 'run_finished',
                runId: 'async-probe-run',
                status: 'passed',
                timestamp: 1030
            });

            const run = store.getRun('async-probe-run')!;
            const probesFresh = await probeRunSourceFilesAsync(run);
            const snapFresh = buildInspectorSnapshot(store, undefined, true, undefined, 2000, probesFresh);
            assert.strictEqual(snapFresh.selectedRun?.hasStaleSources, false);
            assert.strictEqual(snapFresh.selectedRun?.hasDeletedSources, false);

            // Modify file on disk -> async probe detects modified freshness
            fs.writeFileSync(featurePath, `${originalText}    Then another step\n`, 'utf8');
            const probesModified = await probeRunSourceFilesAsync(run);
            const snapModified = buildInspectorSnapshot(store, undefined, true, undefined, 2000, probesModified);
            assert.strictEqual(snapModified.selectedRun?.hasStaleSources, true);

            // Delete file on disk -> async probe detects deleted freshness
            fs.unlinkSync(featurePath);
            const probesDeleted = await probeRunSourceFilesAsync(run);
            const snapDeleted = buildInspectorSnapshot(store, undefined, true, undefined, 2000, probesDeleted);
            assert.strictEqual(snapDeleted.selectedRun?.hasDeletedSources, true);
        } finally {
            store.dispose();
        }

        // 2. SuppressionEngine deferred async load reads real .gherkin-pt-suppressions.json
        const suppFile = path.join(tmpDir, '.gherkin-pt-suppressions.json');
        fs.writeFileSync(
            suppFile,
            JSON.stringify([{ ruleId: 'long-scenario', uri: 'features/a.feature', reason: 'approved' }]),
            'utf8'
        );
        const suppEngine = new SuppressionEngine(tmpDir, { deferLoad: true });
        assert.strictEqual(suppEngine.getSuppressedCount(), 0, 'deferLoad must skip synchronous constructor disk read');
        await suppEngine.loadAsync();
        assert.strictEqual(suppEngine.getSuppressedCount(), 1, 'loadAsync must populate suppressions asynchronously');

        // 3. Async Git branch reader supports standard .git directory and worktree .git pointer file
        const repoStd = path.join(tmpDir, 'repo-std');
        fs.mkdirSync(path.join(repoStd, '.git'), { recursive: true });
        fs.writeFileSync(path.join(repoStd, '.git', 'HEAD'), 'ref: refs/heads/release/1.9.0\n', 'utf8');
        assert.strictEqual(await readGitBranchFromRootAsync(repoStd), 'release/1.9.0');

        const repoWt = path.join(tmpDir, 'repo-wt');
        const gitDirTarget = path.join(tmpDir, 'real-gitdir');
        fs.mkdirSync(repoWt, { recursive: true });
        fs.mkdirSync(gitDirTarget, { recursive: true });
        fs.writeFileSync(path.join(repoWt, '.git'), `gitdir: ${gitDirTarget}\n`, 'utf8');
        fs.writeFileSync(path.join(gitDirTarget, 'HEAD'), 'abcdef1234567890abcdef1234567890abcdef12\n', 'utf8');
        assert.strictEqual(await readGitBranchFromRootAsync(repoWt), 'detached-abcdef1');

        const historyCtx = { workspaceState: new InMemoryMemento() } as unknown as vscode.ExtensionContext;
        const history = new MetricsHistory(historyCtx);
        const snaps = await history.addSnapshotAsync(createMinimalHealthMetrics(), vscode.Uri.file(repoStd));
        assert.strictEqual(snaps.length, 1);
        const fetched = await history.getSnapshotsAsync('release/1.9.0', vscode.Uri.file(repoStd));
        assert.strictEqual(fetched.length, 1);

        // 4. Behave project config async pre-warm populates non-blocking cache consumed by DiscoveryService
        const cfgRoot = path.join(tmpDir, 'behave-cfg-root');
        fs.mkdirSync(cfgRoot, { recursive: true });
        fs.writeFileSync(path.join(cfgRoot, 'behave.ini'), '[behave]\npaths = bdd_tests\n', 'utf8');
        assert.strictEqual(getCachedBehaveProjectConfig(cfgRoot).hit, false);
        await loadBehaveProjectConfigAsync(cfgRoot);
        const cached = getCachedBehaveProjectConfig(cfgRoot);
        assert.strictEqual(cached.hit, true);
        assert.deepStrictEqual(cached.config?.paths, ['bdd_tests']);

        const discovery = new BehaveFileDiscoveryService();
        try {
            const origFolders = vscode.workspace.workspaceFolders;
            const fakeFolder: vscode.WorkspaceFolder = {
                uri: vscode.Uri.file(cfgRoot),
                name: 'cfgRoot',
                index: 0
            };
            const origGetFolder = vscode.workspace.getWorkspaceFolder;
            try {
                (vscode.workspace as any).getWorkspaceFolder = () => fakeFolder;
                const globs = discovery.getStepGlobs(fakeFolder.uri);
                assert.ok(globs.includes('bdd_tests/steps/**/*.py'), 'getStepGlobs must read pre-warmed cached behave.ini paths');
            } finally {
                (vscode.workspace as any).getWorkspaceFolder = origGetFolder;
                void origFolders;
            }
        } finally {
            discovery.dispose();
        }
    });
});
