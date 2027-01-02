import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationService, ConfigurationLoader } from '../../configuration';
import { resolveNodeProjectConfig } from '../../projectConfigResolution';
import { GherkinFormattingEditProvider } from '../../formatter';
import { SymbolCache } from '../../cache';
import { WorkspaceGraph } from '../../graph';
import { AntiPatternEngine } from '../../antiPatternEngine';
import {
    calculateHealthMetrics,
    disposeProjectHealthDashboard,
    getDashboardHtml,
    handleHealthDashboardMessage
} from '../../statistics';
import {
    debugBehave,
    getExecutionResourceCounts,
    runBehaveForTestRun
} from '../../execution';
import {
    BEHAVE_CAPABILITIES,
    BehaveEventNormalizer,
    BehaveExecutionAdapter
} from '../../executionInspector/behaveAdapter';
import { PytestBddExecutionAdapter } from '../../executionInspector/pytestBddAdapter';
import { collectPytestBddScenarios } from '../../frameworks/pytestBddCollection';
import { ExecutionResultStore } from '../../executionInspector/store';
import {
    computeExecutionCounts,
    computeRunAnalytics,
    formatExecutionReportCsv,
    formatExecutionReportJson,
    formatExecutionSummaryMarkdown
} from '../../executionInspector/analytics';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { validateSarif210Document } from '../../cli/sarif';
import { toSafeReportArtifactPath } from '../../cli/security';
import { ensureLocalPytestAvailable, probeLocalPytest } from './helpers/pytestProbe';

function detectPythonBehave(): { executable: string; available: boolean } {
    const envExe = process.env.GHERKIN_PT_BEHAVE_PYTHON?.trim();
    const candidates = [
        ...(envExe ? [envExe] : []),
        ...(process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'])
    ];
    for (const exe of candidates) {
        const probe = cp.spawnSync(exe, ['-m', 'behave', '--version'], { encoding: 'utf8', timeout: 5000 });
        if (probe.status === 0) {
            return { executable: exe, available: true };
        }
    }
    return { executable: 'python', available: false };
}

function createRepresentativeBehaveProject(rootDir: string, options?: { includeSlowScenario?: boolean }): {
    featurePath: string;
    stepsPath: string;
    envPath: string;
} {
    const featuresDir = path.join(rootDir, 'features');
    const stepsDir = path.join(featuresDir, 'steps');
    fs.mkdirSync(stepsDir, { recursive: true });

    const featureLines = [
        '@checkout',
        'Feature: Release Acceptance Checkout',
        '',
        '  @smoke',
        '  Scenario: Successful order',
        '    Given a cart with total 42',
        '    Then the order total should be 42',
        '',
        '  @regression',
        '  Scenario: Failing total mismatch',
        '    Given a cart with total 99',
        '    Then the order total should be 42',
        '',
        '  @skip_me',
        '  Scenario: Deferred workflow',
        '    Given a cart with total 10',
        '    Then the order total should be 10',
        '',
        '  @outline',
        '  Scenario Outline: Parameterized totals',
        '    Given a cart with total <actual>',
        '    Then the order total should be <expected>',
        '',
        '    Examples:',
        '      | actual | expected |',
        '      | 15     | 15       |',
        '      | 20     | 25       |',
        ''
    ];
    if (options?.includeSlowScenario) {
        featureLines.push(
            '  @slow',
            '  Scenario: Long running checkout',
            '    Given a slow operation runs',
            '    Then the order total should be 42',
            ''
        );
    }

    const featurePath = path.join(featuresDir, 'checkout.feature');
    fs.writeFileSync(featurePath, featureLines.join('\n'), 'utf8');

    const stepsPath = path.join(stepsDir, 'checkout_steps.py');
    fs.writeFileSync(
        stepsPath,
        [
            'import time',
            'from behave import given, then',
            '',
            "@given('a cart with total {amount:d}')",
            'def step_set_total(context, amount):',
            '    context.total = amount',
            '',
            "@then('the order total should be {expected:d}')",
            'def step_assert_total(context, expected):',
            '    assert context.total == expected, f"expected total {expected}, got {context.total}"',
            '',
            "@given('a slow operation runs')",
            'def step_slow(context):',
            '    context.total = 42',
            '    time.sleep(10)',
            ''
        ].join('\n'),
        'utf8'
    );

    const envPath = path.join(featuresDir, 'environment.py');
    fs.writeFileSync(
        envPath,
        [
            'def before_scenario(context, scenario):',
            "    if 'skip_me' in scenario.effective_tags:",
            '        scenario.skip("Deferred to next sprint")',
            ''
        ].join('\n'),
        'utf8'
    );

    return { featurePath, stepsPath, envPath };
}

suite('End-to-End Release Acceptance Test Suite', function () {
    this.timeout(30000);

    const cliPath = path.resolve(__dirname, '../../../dist/cli.js');
    const nodeExecutable = process.env.npm_node_execpath || process.execPath;
    const tempDirs: string[] = [];
    const originalFoldersDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders');
    const originalTrustedDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted');
    const originalGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
    const originalFindFiles = vscode.workspace.findFiles;
    const originalStartDebugging = vscode.debug.startDebugging;
    const originalOnDidTerminateDebugSession = vscode.debug.onDidTerminateDebugSession;
    const originalGetExtension = vscode.extensions.getExtension;

    function createTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    function setWorkspaceTrusted(trusted: boolean): void {
        Object.defineProperty(vscode.workspace, 'isTrusted', {
            get: () => trusted,
            configurable: true
        });
    }

    function bindWorkspaceFolders(folders: vscode.WorkspaceFolder[]): void {
        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            get: () => folders,
            configurable: true
        });
        vscode.workspace.getWorkspaceFolder = (uri: vscode.Uri) =>
            folders.find(f => uri.fsPath.toLowerCase().startsWith(f.uri.fsPath.toLowerCase()));
        (vscode.workspace as any).findFiles = async (include: any) => {
            const pattern = typeof include === 'string' ? include : include?.pattern || '';
            const baseDir =
                include && typeof include !== 'string' && include.base
                    ? (typeof include.base === 'string' ? include.base : include.base.uri.fsPath)
                    : undefined;
            const searchRoots = baseDir ? [baseDir] : folders.map(f => f.uri.fsPath);
            const ext = pattern.includes('.py') ? '.py' : pattern.includes('.feature') ? '.feature' : '';
            const results: vscode.Uri[] = [];
            const walk = (dir: string) => {
                if (!fs.existsSync(dir)) return;
                for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                    const full = path.join(dir, entry.name);
                    if (entry.isDirectory()) {
                        walk(full);
                    } else if (!ext || entry.name.endsWith(ext)) {
                        results.push(vscode.Uri.file(full));
                    }
                }
            };
            for (const r of searchRoots) {
                walk(r);
            }
            return results;
        };
    }

    teardown(() => {
        disposeProjectHealthDashboard();
        if (originalFoldersDescriptor) {
            Object.defineProperty(vscode.workspace, 'workspaceFolders', originalFoldersDescriptor);
        }
        if (originalTrustedDescriptor) {
            Object.defineProperty(vscode.workspace, 'isTrusted', originalTrustedDescriptor);
        }
        vscode.workspace.getWorkspaceFolder = originalGetWorkspaceFolder;
        (vscode.workspace as any).findFiles = originalFindFiles;
        vscode.debug.startDebugging = originalStartDebugging;
        (vscode.debug as any).onDidTerminateDebugSession = originalOnDidTerminateDebugSession;
        (vscode.extensions as any).getExtension = originalGetExtension;
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop();
            if (dir && fs.existsSync(dir)) {
                try {
                    fs.rmSync(dir, { recursive: true, force: true });
                } catch {
                    // Best-effort cleanup
                }
            }
        }
    });

    test('Normal success case: representative real Behave project covers discovery, edit, run (pass/fail/skip/outline), debug, Inspector, export, Dashboard, and CLI', async () => {
        setWorkspaceTrusted(true);
        const projectDir = createTempDir('gherkin-release-accept-');
        const { featurePath } = createRepresentativeBehaveProject(projectDir);
        const projectUri = vscode.Uri.file(projectDir);
        const featureUri = vscode.Uri.file(featurePath);
        const folder: vscode.WorkspaceFolder = { uri: projectUri, name: 'checkout-app', index: 0 };
        bindWorkspaceFolders([folder]);

        const behaveRuntime = detectPythonBehave();
        fs.writeFileSync(
            path.join(projectDir, '.gherkin-powertoolsrc.json'),
            JSON.stringify({
                indentation: { steps: 4 },
                behave: {
                    execution: {
                        executable: behaveRuntime.executable,
                        arguments: ['-m', 'behave']
                    }
                }
            }, null, 2),
            'utf8'
        );

        const diagCollection = vscode.languages.createDiagnosticCollection('release-accept');
        const loader: ConfigurationLoader = {
            load: async (f) => (f ? resolveNodeProjectConfig(f.uri.fsPath) : null)
        };
        const configService = new ConfigurationService(diagCollection, loader);
        await configService.initialize();

        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);
        const store = new ExecutionResultStore();

        try {
            // 1. Discovery
            await graph.initialize();
            const allNodes = graph.currentGeneration.getAllNodes();
            assert.ok(allNodes.some(n => n.type === 'Feature'), 'WorkspaceGraph must discover Feature node');
            assert.strictEqual(
                allNodes.filter(n => n.type === 'Scenario').length,
                4,
                'WorkspaceGraph must discover all 4 scenarios (pass, fail, skip, outline)'
            );
            assert.ok(
                allNodes.filter(n => n.type === 'StepDefinition').length >= 2,
                'WorkspaceGraph must discover Python step definitions'
            );

            // 2. Edit (formatter on unformatted feature content)
            const formatter = new GherkinFormattingEditProvider(configService);
            const messyDoc = await vscode.workspace.openTextDocument({
                language: 'feature',
                content: 'Feature: Edit Check\nScenario: Format me\nGiven a cart with total 42\n'
            });
            const tokenSource = new vscode.CancellationTokenSource();
            const edits = await formatter.provideDocumentFormattingEdits(messyDoc, {} as any, tokenSource.token);
            tokenSource.dispose();
            assert.ok(edits && edits.length > 0, 'Formatter must produce edits for unformatted Gherkin');
            assert.ok(edits[0].newText.includes('  Scenario: Format me'));
            assert.ok(edits[0].newText.includes('    Given a cart with total 42'));

            // 3. Run (live python -m behave with bundled assets/vscode_behave_formatter.py when available)
            const runId = 'acceptance-run-1';
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Release Acceptance Checkout',
                framework: 'behave',
                mode: 'run',
                workspaceId: projectUri.toString(),
                workspaceName: folder.name,
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 5,
                timestamp: Date.now()
            });

            const normalizer = new BehaveEventNormalizer(runId, projectUri);
            const resolveScenario = (line: number | undefined, name: string | undefined) => {
                const scenarioId = `${featureUri.toString()}:${line ?? 0}:${name ?? 'scenario'}`;
                return {
                    id: scenarioId,
                    scenarioId,
                    featureId: featureUri.toString(),
                    featureName: 'Release Acceptance Checkout',
                    featureUri: featureUri.toString(),
                    scenarioName: name || `Scenario at line ${line ?? 1}`,
                    isOutlineExample: Boolean(name && name.includes('-- @')),
                    line
                };
            };
            let liveEventCount = 0;

            if (behaveRuntime.available) {
                const runToken = new vscode.CancellationTokenSource();
                const outputs: string[] = [];
                const exitCode = await runBehaveForTestRun(
                    featureUri,
                    undefined,
                    configService,
                    (chunk) => outputs.push(chunk),
                    runToken.token,
                    (rawEvent) => {
                        liveEventCount++;
                        for (const normEvt of normalizer.normalize(rawEvent, resolveScenario)) {
                            store.applyEvent(normEvt);
                        }
                    }
                );
                runToken.dispose();
                assert.strictEqual(exitCode, 1, `Real Behave suite with expected failures must exit 1, output=${outputs.join('')}`);
                assert.ok(liveEventCount > 0, 'Bundled vscode_behave_formatter.py must emit live structured events');
            } else {
                // Deterministic fallback if a minimal CI host lacks python/behave
                const syntheticRawEvents = [
                    { event: 'feature', data: { name: 'Release Acceptance Checkout', filename: featurePath } },
                    { event: 'scenario', data: { name: 'Successful order', line: 5, filename: featurePath } },
                    { event: 'step', data: { keyword: 'Given', name: 'a cart with total 42', status: 'passed', duration: 0.002, line: 6 } },
                    { event: 'scenario_result', data: { name: 'Successful order', status: 'passed', duration: 0.002 } },
                    { event: 'scenario', data: { name: 'Failing total mismatch', line: 10, filename: featurePath } },
                    { event: 'step', data: { keyword: 'Then', name: 'the order total should be 42', status: 'failed', duration: 0.003, line: 12, error_message: 'AssertionError: expected total 42, got 99' } },
                    { event: 'scenario_result', data: { name: 'Failing total mismatch', status: 'failed', duration: 0.003, error_message: 'AssertionError: expected total 42, got 99' } },
                    { event: 'scenario', data: { name: 'Deferred workflow', line: 15, filename: featurePath } },
                    { event: 'scenario_result', data: { name: 'Deferred workflow', status: 'skipped', duration: 0, skip_reason: 'Deferred to next sprint' } },
                    { event: 'scenario', data: { name: 'Parameterized totals -- @1.1 ', line: 26, filename: featurePath } },
                    { event: 'scenario_result', data: { name: 'Parameterized totals -- @1.1 ', status: 'passed', duration: 0.001 } },
                    { event: 'scenario', data: { name: 'Parameterized totals -- @1.2 ', line: 27, filename: featurePath } },
                    { event: 'step', data: { keyword: 'Then', name: 'the order total should be 25', status: 'failed', duration: 0.001, line: 22, error_message: 'AssertionError: expected total 25, got 20' } },
                    { event: 'scenario_result', data: { name: 'Parameterized totals -- @1.2 ', status: 'failed', duration: 0.001, error_message: 'AssertionError: expected total 25, got 20' } }
                ];
                for (const rawEvent of syntheticRawEvents) {
                    for (const normEvt of normalizer.normalize(rawEvent, resolveScenario)) {
                        store.applyEvent(normEvt);
                    }
                }
            }

            store.applyEvent({
                type: 'run_finished',
                runId,
                status: 'failed',
                timestamp: Date.now()
            });

            // Verify pass, fail, skip, and outline rows all recorded in ExecutionResultStore
            const run = store.getRun(runId);
            assert.ok(run, 'Acceptance run must exist in ExecutionResultStore');
            const counts = computeExecutionCounts(run!);
            assert.strictEqual(counts.passed, 2, 'Expected 2 passed executions (1 Scenario + 1 Outline row)');
            assert.strictEqual(counts.failed, 2, 'Expected 2 failed executions (1 Scenario + 1 Outline row)');
            assert.strictEqual(counts.skipped, 1, 'Expected 1 skipped execution');
            assert.strictEqual(getExecutionResourceCounts().activeExecutions, 0, 'Zero active executions may remain after run');

            // 4. Inspector ViewModel & Export (Markdown summary)
            const analytics = computeRunAnalytics(run!);
            assert.ok(analytics.failureClusters.length >= 1, 'Inspector analytics must cluster assertion failures');
            const snapshot = buildInspectorSnapshot(store);
            assert.strictEqual(snapshot.selectedRun?.id, runId);
            assert.strictEqual(snapshot.runs.length, 1);

            const exportedMarkdown = formatExecutionSummaryMarkdown(run!);
            assert.ok(exportedMarkdown.includes('Release Acceptance Checkout'));
            assert.ok(exportedMarkdown.includes('Failed') || exportedMarkdown.includes('failed'));

            // 5. Debug launch & NDJSON event bridge verification
            const debugCalls: Array<{ folder?: vscode.WorkspaceFolder; config: vscode.DebugConfiguration }> = [];
            const debugEventsReceived: any[] = [];
            const terminateEmitter = new vscode.EventEmitter<vscode.DebugSession>();
            (vscode.extensions as any).getExtension = (id: string) =>
                id === 'ms-python.python' ? ({ id: 'ms-python.python' } as vscode.Extension<unknown>) : originalGetExtension(id);
            (vscode.debug as any).onDidTerminateDebugSession = terminateEmitter.event;
            vscode.debug.startDebugging = (async (targetFolder: vscode.WorkspaceFolder | undefined, config: string | vscode.DebugConfiguration) => {
                if (typeof config !== 'string') {
                    debugCalls.push({ folder: targetFolder, config });
                    const eventsFile = config.env?.VSCODE_BEHAVE_EVENTS_FILE;
                    if (typeof eventsFile === 'string') {
                        fs.appendFileSync(
                            eventsFile,
                            JSON.stringify({ event: 'scenario', data: { name: 'Successful order', line: 5 } }) + '\n',
                            'utf8'
                        );
                    }
                    setImmediate(() => {
                        terminateEmitter.fire({
                            id: 'dbg-accept-session',
                            type: 'python',
                            name: config.name,
                            workspaceFolder: targetFolder,
                            configuration: config,
                            customRequest: async () => undefined,
                            getDebugProtocolBreakpoint: async () => undefined
                        });
                    });
                }
                return true;
            }) as any;
            const debugToken = new vscode.CancellationTokenSource();
            const debugStarted = await debugBehave(
                featureUri,
                5,
                configService,
                (rawEvent) => debugEventsReceived.push(rawEvent),
                debugToken.token
            );
            debugToken.dispose();
            terminateEmitter.dispose();
            assert.strictEqual(debugStarted, true, 'debugBehave must launch and settle cleanly');
            assert.strictEqual(debugCalls.length, 1, 'Debug flow must invoke vscode.debug.startDebugging');
            assert.strictEqual(debugCalls[0].folder?.uri.toString(), projectUri.toString());
            assert.strictEqual(debugCalls[0].config.module, 'behave');
            assert.ok(
                Array.isArray(debugCalls[0].config.args) &&
                debugCalls[0].config.args.includes('vscode_behave_formatter:VSCodeFormatter'),
                'Debug config must inject bundled vscode_behave_formatter'
            );
            assert.ok(debugEventsReceived.some(e => e.event === 'scenario'), 'Debug NDJSON bridge must deliver formatter events');
            assert.strictEqual(getExecutionResourceCounts().activeExecutions, 0, 'Debug completion must release execution slot');

            // 6. Health Dashboard (strictly isolated static quality metrics)
            const metrics = await calculateHealthMetrics(graph, symbolCache);
            assert.strictEqual(metrics.totalFiles, 1);
            assert.strictEqual(metrics.totalScenarios, 4);
            const engine = new AntiPatternEngine();
            const recs = engine.generateAntiPatterns(graph, metrics, {});
            const pkgVersion = String(JSON.parse(fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8')).version || '1.9.0');
            const dashboardHtml = getDashboardHtml(metrics, recs, pkgVersion, [], 0);
            assert.ok(dashboardHtml.includes('Gherkin Health'));
            assert.strictEqual(
                dashboardHtml.includes('expected total 42, got 99'),
                false,
                'Runtime assertion failures must never bleed into static Health Dashboard'
            );

            // 7. Standalone CLI (SARIF 2.1.0, Markdown, stats JSON, format --check)
            const cliSarifRes = cp.spawnSync(
                nodeExecutable,
                [cliPath, 'analyze', '--format', 'sarif', '--fail-on', 'none'],
                { cwd: projectDir, encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }
            );
            assert.strictEqual(cliSarifRes.status, 0, `CLI SARIF failed: stderr=${cliSarifRes.stderr}`);
            const sarifDoc = JSON.parse(cliSarifRes.stdout);
            const sarifCheck = validateSarif210Document(sarifDoc);
            assert.strictEqual(sarifCheck.valid, true, `CLI SARIF invalid: ${sarifCheck.errors.join('; ')}`);

            const cliStatsRes = cp.spawnSync(
                nodeExecutable,
                [cliPath, 'stats', '--json'],
                { cwd: projectDir, encoding: 'utf8', env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } }
            );
            assert.strictEqual(cliStatsRes.status, 0);
            const cliStats = JSON.parse(cliStatsRes.stdout);
            assert.strictEqual(cliStats.totalFiles, 1);
            assert.strictEqual(cliStats.totalScenarios, 4);
        } finally {
            store.dispose();
            diagCollection.dispose();
        }
    });

    test('Cancel: mid-run cancellation terminates cleanly and leaves zero stranded reservations', async () => {
        setWorkspaceTrusted(true);
        const projectDir = createTempDir('gherkin-release-cancel-');
        const { featurePath } = createRepresentativeBehaveProject(projectDir, { includeSlowScenario: true });
        const projectUri = vscode.Uri.file(projectDir);
        const featureUri = vscode.Uri.file(featurePath);
        const folder: vscode.WorkspaceFolder = { uri: projectUri, name: 'cancel-app', index: 0 };
        bindWorkspaceFolders([folder]);

        const behaveRuntime = detectPythonBehave();
        fs.writeFileSync(
            path.join(projectDir, '.gherkin-powertoolsrc.json'),
            JSON.stringify({
                behave: {
                    execution: {
                        executable: behaveRuntime.executable,
                        arguments: ['-m', 'behave']
                    }
                }
            }),
            'utf8'
        );

        const diagCollection = vscode.languages.createDiagnosticCollection('release-cancel');
        const loader: ConfigurationLoader = {
            load: async (f) => (f ? resolveNodeProjectConfig(f.uri.fsPath) : null)
        };
        const configService = new ConfigurationService(diagCollection, loader);
        await configService.initialize();

        const store = new ExecutionResultStore();
        try {
            const runId = 'cancel-run-1';
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Slow Checkout',
                framework: 'behave',
                mode: 'run',
                workspaceId: projectUri.toString(),
                workspaceName: folder.name,
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: Date.now()
            });

            const tokenSource = new vscode.CancellationTokenSource();
            if (behaveRuntime.available) {
                const timer = setTimeout(() => tokenSource.cancel(), 350);
                try {
                    await runBehaveForTestRun(
                        featureUri,
                        30,
                        configService,
                        () => {},
                        tokenSource.token
                    );
                } finally {
                    clearTimeout(timer);
                }
            } else {
                tokenSource.cancel();
                await runBehaveForTestRun(featureUri, 30, configService, () => {}, tokenSource.token);
            }
            tokenSource.dispose();

            store.applyEvent({ type: 'run_cancelled', runId, timestamp: Date.now() });
            assert.strictEqual(store.getRun(runId)?.status, 'cancelled');
            assert.strictEqual(getExecutionResourceCounts().activeExecutions, 0, 'Cancelled run must release execution slot');
            assert.strictEqual(getExecutionResourceCounts().reservationTokens, 0, 'Cancelled run must release reservation tokens');
        } finally {
            store.dispose();
            diagCollection.dispose();
        }
    });

    test('Multi-root: two independent Behave workspaces remain strictly isolated across discovery, runs, and metrics', async () => {
        setWorkspaceTrusted(true);
        const rootA = createTempDir('gherkin-accept-alpha-');
        const rootB = createTempDir('gherkin-accept-beta-');
        createRepresentativeBehaveProject(rootA);
        createRepresentativeBehaveProject(rootB);

        const folderA: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootA), name: 'alpha-app', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootB), name: 'beta-app', index: 1 };
        bindWorkspaceFolders([folderA, folderB]);

        const store = new ExecutionResultStore();
        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'run-alpha',
                name: 'Alpha Suite',
                framework: 'behave',
                mode: 'run',
                workspaceId: folderA.uri.toString(),
                workspaceName: 'alpha-app',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'run_started',
                runId: 'run-beta',
                name: 'Beta Suite',
                framework: 'behave',
                mode: 'run',
                workspaceId: folderB.uri.toString(),
                workspaceName: 'beta-app',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1005
            });
            store.applyEvent({ type: 'run_cancelled', runId: 'run-alpha', timestamp: 1020 });
            store.applyEvent({ type: 'run_finished', runId: 'run-beta', status: 'passed', timestamp: 1030 });

            assert.strictEqual(store.getRun('run-alpha')?.status, 'cancelled');
            assert.strictEqual(store.getRun('run-beta')?.status, 'passed');

            // Removing rootA purges only alpha-app history without affecting beta-app
            store.removeWorkspaceFolder(folderA.uri.toString());
            assert.strictEqual(store.getRun('run-alpha'), undefined);
            assert.strictEqual(store.getRun('run-beta')?.status, 'passed');
        } finally {
            store.dispose();
        }
    });

    test('Untrusted workspace: blocks run, debug, and autoFix while preserving read-only Dashboard and Inspector exports', async () => {
        setWorkspaceTrusted(false);
        const projectDir = createTempDir('gherkin-accept-untrusted-');
        const { featurePath } = createRepresentativeBehaveProject(projectDir);
        const projectUri = vscode.Uri.file(projectDir);
        const featureUri = vscode.Uri.file(featurePath);
        const folder: vscode.WorkspaceFolder = { uri: projectUri, name: 'untrusted-app', index: 0 };
        bindWorkspaceFolders([folder]);

        const diagCollection = vscode.languages.createDiagnosticCollection('release-untrusted');
        const loader: ConfigurationLoader = {
            load: async (f) => (f ? resolveNodeProjectConfig(f.uri.fsPath) : null)
        };
        const configService = new ConfigurationService(diagCollection, loader);
        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);

        try {
            // 1. Execution blocked cleanly with ERR_WORKSPACE_UNTRUSTED
            const diagnostics: Array<{ code?: string }> = [];
            const tokenSource = new vscode.CancellationTokenSource();
            const exitCode = await runBehaveForTestRun(
                featureUri,
                undefined,
                configService,
                () => {},
                tokenSource.token,
                undefined,
                undefined,
                (diag) => diagnostics.push(diag)
            );
            tokenSource.dispose();
            assert.strictEqual(exitCode, null);
            assert.strictEqual(diagnostics[0]?.code, 'ERR_WORKSPACE_UNTRUSTED');

            // 2. Debug blocked cleanly
            const debugDiags: Array<{ code?: string }> = [];
            const adapter = new BehaveExecutionAdapter();
            const dbgToken = new vscode.CancellationTokenSource();
            const dbgResult = await adapter.debugTarget({
                runId: 'untrusted-dbg',
                targetUri: featureUri,
                workspaceFolder: folder,
                configService,
                token: dbgToken.token,
                resolveScenario: () => undefined,
                onOutput: () => {},
                onEvent: () => {},
                onDiagnostic: (d) => debugDiags.push(d)
            });
            dbgToken.dispose();
            assert.strictEqual(dbgResult.exitCode, 1);
            assert.strictEqual(dbgResult.abortedBeforeStart, true);
            assert.strictEqual(debugDiags[0]?.code, 'ERR_WORKSPACE_UNTRUSTED');

            // 2b. pytest-bdd collection, run, and debug are also blocked cleanly in untrusted workspaces
            const ptCollect = await collectPytestBddScenarios({
                trusted: false,
                projectRootUri: projectUri,
                extensionPath: path.resolve(__dirname, '../../../'),
                isWorkspaceTrustedOverride: false
            });
            assert.strictEqual(ptCollect.status, 'untrusted');
            assert.strictEqual(ptCollect.spawnedProcess, false);

            const ptAdapter = new PytestBddExecutionAdapter({
                extensionPath: path.resolve(__dirname, '../../../'),
                isWorkspaceTrustedOverride: false
            });
            const ptRunToken = new vscode.CancellationTokenSource();
            const ptRunRes = await ptAdapter.runTarget({
                runId: 'untrusted-pt-run',
                targetUri: featureUri,
                workspaceFolder: folder,
                configService,
                token: ptRunToken.token,
                targetNodeIds: ['tests/test_sample.py::test_ok'],
                resolveScenario: () => undefined,
                onOutput: () => {},
                onEvent: () => {}
            });
            ptRunToken.dispose();
            assert.strictEqual(ptRunRes.abortedBeforeStart, true);

            const ptDbgToken = new vscode.CancellationTokenSource();
            const ptDbgRes = await ptAdapter.debugTarget({
                runId: 'untrusted-pt-dbg',
                targetUri: featureUri,
                workspaceFolder: folder,
                configService,
                token: ptDbgToken.token,
                targetNodeIds: ['tests/test_sample.py::test_ok'],
                resolveScenario: () => undefined,
                onOutput: () => {},
                onEvent: () => {}
            });
            ptDbgToken.dispose();
            assert.strictEqual(ptDbgRes.abortedBeforeStart, true);
            ptAdapter.dispose();

            // 3. Dashboard autoFix blocked while read-only metrics and HTML still work
            await graph.initialize();
            const metrics = await calculateHealthMetrics(graph, symbolCache);
            assert.strictEqual(metrics.totalFiles, 1);
            assert.ok(getDashboardHtml(metrics, [], '1.9.0', [], 0).includes('Gherkin Health'));

            let fixCalled = false;
            const autoFixAllowed = await handleHealthDashboardMessage(
                { command: 'autoFix', ruleId: 'undefined-steps' },
                {
                    metrics,
                    symbolCache,
                    isPanelActive: () => true,
                    isWorkspaceTrusted: () => false,
                    batchCreateSteps: async () => {
                        fixCalled = true;
                        return undefined;
                    }
                }
            );
            assert.strictEqual(autoFixAllowed, false);
            assert.strictEqual(fixCalled, false);
            assert.strictEqual(getExecutionResourceCounts().activeExecutions, 0);
        } finally {
            diagCollection.dispose();
        }
    });

    test('Failure paths: invalid executable fails cleanly without leaked reservations and toSafeReportArtifactPath resolves real paths', async () => {
        setWorkspaceTrusted(true);
        const projectDir = createTempDir('gherkin-accept-fail-');
        const { featurePath } = createRepresentativeBehaveProject(projectDir);
        const projectUri = vscode.Uri.file(projectDir);
        const featureUri = vscode.Uri.file(featurePath);
        const folder: vscode.WorkspaceFolder = { uri: projectUri, name: 'fail-app', index: 0 };
        bindWorkspaceFolders([folder]);

        fs.writeFileSync(
            path.join(projectDir, '.gherkin-powertoolsrc.json'),
            JSON.stringify({
                behave: {
                    execution: {
                        executable: 'nonexistent_behave_binary_xyz_190',
                        arguments: []
                    }
                }
            }),
            'utf8'
        );

        const diagCollection = vscode.languages.createDiagnosticCollection('release-fail');
        const loader: ConfigurationLoader = {
            load: async (f) => (f ? resolveNodeProjectConfig(f.uri.fsPath) : null)
        };
        const configService = new ConfigurationService(diagCollection, loader);
        await configService.initialize();

        try {
            const diagnostics: Array<{ kind: string; code?: string }> = [];
            const tokenSource = new vscode.CancellationTokenSource();
            const exitCode = await runBehaveForTestRun(
                featureUri,
                undefined,
                configService,
                () => {},
                tokenSource.token,
                undefined,
                undefined,
                (diag) => diagnostics.push(diag)
            );
            tokenSource.dispose();

            assert.strictEqual(exitCode, null);
            assert.ok(diagnostics.length > 0, 'Missing executable must emit structured process diagnostic');
            assert.strictEqual(getExecutionResourceCounts().activeExecutions, 0);
            assert.strictEqual(getExecutionResourceCounts().reservationTokens, 0);

            // Verify toSafeReportArtifactPath resolves relative path cleanly on real existing workspace files (including OS symlink roots like macOS /var -> /private/var)
            const realRoot = fs.realpathSync(projectDir);
            const relFromRaw = toSafeReportArtifactPath(featurePath, realRoot);
            assert.strictEqual(relFromRaw, 'features/checkout.feature');
            const relFromUri = toSafeReportArtifactPath(featureUri.toString(), realRoot);
            assert.strictEqual(relFromUri, 'features/checkout.feature');
        } finally {
            diagCollection.dispose();
        }
    });

    test('pytest-bdd end-to-end release acceptance: CLI SARIF, collection, live execution, and Inspector exports', async function () {
        this.timeout(45000);
        setWorkspaceTrusted(true);

        const repoRoot = path.resolve(__dirname, '../../../');
        const pytestFixtureDir = path.join(repoRoot, 'src', 'test', 'fixtures', 'python-bdd', 'pytest_bdd_project');
        const cliEntry = path.join(repoRoot, 'dist', 'cli.js');
        assert.strictEqual(fs.existsSync(pytestFixtureDir), true, 'Committed pytest_bdd_project fixture must exist');

        // 1. Standalone CLI SARIF 2.1.0 acceptance on committed pytest-bdd fixture (zero Python execution)
        const cliRes = cp.spawnSync(
            process.env.npm_node_execpath || process.execPath,
            [cliEntry, 'analyze', '--format', 'sarif', '--fail-on', 'none'],
            {
                cwd: pytestFixtureDir,
                encoding: 'utf8',
                shell: false,
                timeout: 20000,
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
            }
        );
        assert.strictEqual(cliRes.status, 0, `CLI analyze on pytest-bdd fixture failed: ${cliRes.stderr}`);
        const sarif = JSON.parse(cliRes.stdout);
        const sarifValidation = validateSarif210Document(sarif);
        assert.strictEqual(sarifValidation.valid, true, `CLI SARIF invalid: ${sarifValidation.errors.join('; ')}`);

        // 2. Live pytest-bdd collection, execution, Inspector snapshot, and Markdown/JSON/CSV exports when provisioned
        const localPytest = probeLocalPytest();
        if (!ensureLocalPytestAvailable(localPytest, { requirePytestBdd: true, context: 'releaseAcceptanceE2e pytest-bdd' })) {
            return;
        }

        const fixtureUri = vscode.Uri.file(pytestFixtureDir);
        const collection = await collectPytestBddScenarios({
            trusted: true,
            projectRootUri: fixtureUri,
            extensionPath: repoRoot,
            explicitInterpreter: localPytest.pythonExe,
            isWorkspaceTrustedOverride: true
        });
        assert.strictEqual(collection.ok, true, `pytest-bdd collection failed: ${collection.message}`);
        const collectedItems = collection.report?.items ?? [];
        assert.ok(collectedItems.length >= 2, 'Committed pytest_bdd_project fixture must collect BDD scenarios');
        assert.strictEqual(
            collectedItems.some(i => i.nodeid.includes('ordinary')),
            false,
            'Ordinary non-BDD pytest sentinel must remain excluded from BDD collection'
        );

        const targetNodeIds = collectedItems.slice(0, 3).map(i => i.nodeid);
        const diagCol = vscode.languages.createDiagnosticCollection('release-accept-pt');
        const configService = new ConfigurationService(diagCol, {
            load: async () => ({ framework: 'pytest-bdd' } as any)
        });
        const store = new ExecutionResultStore();
        const ptAdapter = new PytestBddExecutionAdapter({
            extensionPath: repoRoot,
            explicitInterpreter: localPytest.pythonExe,
            isWorkspaceTrustedOverride: true
        });
        const cts = new vscode.CancellationTokenSource();

        try {
            const runId = 'accept-pytest-bdd-run';
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'pytest-bdd Acceptance',
                framework: 'pytest-bdd',
                mode: 'run',
                workspaceId: fixtureUri.toString(),
                workspaceName: 'pytest_bdd_project',
                capabilities: ptAdapter.capabilities,
                totalSelected: targetNodeIds.length,
                timestamp: Date.now()
            });

            const res = await ptAdapter.runTarget({
                runId,
                targetUri: vscode.Uri.file(collectedItems[0].featurePath || path.join(pytestFixtureDir, 'features')),
                projectRootUri: fixtureUri,
                workspaceFolder: { uri: fixtureUri, name: 'pytest_bdd_project', index: 0 },
                configService,
                token: cts.token,
                targetNodeIds,
                resolveScenario: () => undefined,
                onOutput: text => store.applyEvent({ type: 'output_appended', runId, text }),
                onEvent: ev => store.applyEvent(ev)
            });
            assert.ok(res.executionEventsEmitted > 0, 'Live pytest-bdd acceptance run must emit normalized events');

            const finishedRun = store.getRun(runId)!;
            assert.ok(finishedRun, 'Store must retain finished pytest-bdd acceptance run');
            assert.ok(finishedRun.scenarios.length > 0, 'Finished pytest-bdd run must contain normalized scenarios');

            const snapshot = buildInspectorSnapshot(store);
            assert.strictEqual(snapshot.selectedRun?.framework, 'pytest-bdd');
            const md = formatExecutionSummaryMarkdown(finishedRun);
            const jsonExport = JSON.parse(formatExecutionReportJson(finishedRun));
            const csvExport = formatExecutionReportCsv(finishedRun);
            assert.ok(md.includes('pytest-bdd'), 'Markdown export must identify pytest-bdd');
            assert.strictEqual(jsonExport.run.framework, 'pytest-bdd');
            assert.ok(csvExport.split('\n').length >= 2, 'CSV export must contain header + scenario rows');
        } finally {
            cts.dispose();
            ptAdapter.dispose();
            store.dispose();
            diagCol.dispose();
        }
    });
});
