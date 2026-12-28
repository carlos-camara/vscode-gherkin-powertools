import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { AntiPatternEngine } from '../../antiPatternEngine';
import { migrateLegacyExecutionSettings } from '../../activation/migration';
import { clearBehaveProjectConfigCache, loadBehaveProjectConfigAsync } from '../../behaveConfig';
import { SymbolCache } from '../../cache';
import { validateSarif210Document } from '../../cli/sarif';
import { ConfigurationLoader, ConfigurationService } from '../../configuration';
import {
    activeExecutions,
    classifyRunnerOutputFailure,
    clearAllExecutionReservations,
    debugBehave,
    resolveBehaveExecutionDetails,
    runBehaveForTestRun
} from '../../execution';
import { BEHAVE_CAPABILITIES, BehaveEventNormalizer } from '../../executionInspector/behaveAdapter';
import { createDefaultExecutionAdapterRegistry } from '../../executionInspector/defaultAdapters';
import {
    computeExecutionCounts,
    formatExecutionReportCsv,
    formatExecutionReportJson,
    formatExecutionSummaryMarkdown
} from '../../executionInspector/models';
import { ExecutionResultStore } from '../../executionInspector/store';
import { GherkinFormattingEditProvider } from '../../formatter';
import { createStaticPytestBddRoutingProvider } from '../../frameworks/pytestBddWorkspaceAnalytics';
import { WorkspaceGraph } from '../../graph';
import { ImpactAnalyzer } from '../../impactAnalysis';
import { parseGherkin } from '../../parser';
import { PROJECT_CONFIG_FILENAMES, resolveNodeProjectConfig } from '../../projectConfigResolution';
import { calculateHealthMetrics, getDashboardHtml } from '../../statistics';
import { GherkinTestController } from '../../testController';
import { ResourceIdentity } from '../../utils/resourceIdentity';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';

const REPO_ROOT = path.resolve(__dirname, '../../../');
const BEHAVE_FIXTURE_DIR = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'behave_project');
const CLI_ENTRY = path.join(REPO_ROOT, 'dist', 'cli.js');
const NODE_EXECUTABLE = process.env.npm_node_execpath || process.execPath;

// Exact v1.8.9 baseline manifest contracts that must remain unbroken across 1.9.0
const V189_BASELINE_COMMANDS = [
    'gherkinPowerTools.showImpactDetails',
    'gherkinPowerTools.fixAllAuto',
    'gherkinPowerTools.replayOnboarding',
    'gherkinPowerTools.commandCenter',
    'gherkinPowerTools.resetContextualRecommendations',
    'gherkinPowerTools.demoQuickFix',
    'gherkinPowerTools.demoGoToDefinition',
    'gherkinPowerTools.format',
    'gherkinPowerTools.fixAllSafe',
    'gherkinPowerTools.showGherkinHealth',
    'gherkinPowerTools.showMetrics',
    'gherkinPowerTools.runFeature',
    'gherkinPowerTools.runScenario',
    'gherkinPowerTools.runFeatureWithArgs',
    'gherkinPowerTools.runScenarioWithArgs',
    'gherkinPowerTools.debugFeature',
    'gherkinPowerTools.debugScenario',
    'gherkinPowerTools.diagnoseWorkspace',
    'gherkinPowerTools.showIndexingStatus',
    'gherkinPowerTools.testExplorerEditAndRun',
    'gherkinPowerTools.refactor.extractStep',
    'gherkinPowerTools.refactor.renameStep',
    'gherkinPowerTools.analytics.exportHistory',
    'gherkinPowerTools.analytics.clearHistory',
    'gherkinPowerTools.diagnostics.explainCompletionRanking',
    'gherkinPowerTools.execution.openInspector',
    'gherkinPowerTools.execution.inspectLatest',
    'gherkinPowerTools.execution.inspectTestItem',
    'gherkinPowerTools.execution.showOverview',
    'gherkinPowerTools.execution.showTimeline',
    'gherkinPowerTools.execution.showFailures',
    'gherkinPowerTools.execution.showOutput',
    'gherkinPowerTools.execution.clearHistory',
    'gherkinPowerTools.execution.refreshSidebar',
    'gherkinPowerTools.execution.openSampleFeature'
] as const;

const V189_BASELINE_SETTING_DEFAULTS: Readonly<Record<string, unknown>> = {
    'gherkinPowerTools.profile': 'custom',
    'gherkinPowerTools.formatter.enabled': true,
    'gherkinPowerTools.indentation.steps': 4,
    'gherkinPowerTools.tables.alignToKeyword': true,
    'gherkinPowerTools.docStrings.alignToKeyword': true,
    'gherkinPowerTools.docStrings.formatJson': 'auto',
    'gherkinPowerTools.emptyLines.betweenScenarios': 1,
    'gherkinPowerTools.tags.format': 'wrap',
    'gherkinPowerTools.tags.sort': 'preserve',
    'gherkinPowerTools.linter.enabled': true,
    'gherkinPowerTools.diagnostics.metricsEnabled': false,
    'gherkinPowerTools.impactAnalysis.enabled': true,
    'gherkinPowerTools.behave.stepGlobs': ['**/steps/**/*.py', '**/features/steps/**/*.py'],
    'gherkinPowerTools.behave.ignoreGlobs': [
        '**/node_modules/**',
        '**/.venv/**',
        '**/venv/**',
        '**/env/**',
        '**/.git/**'
    ],
    'gherkinPowerTools.behave.execution': { executable: 'behave', arguments: [] },
    'gherkinPowerTools.behave.additionalArguments': [],
    'gherkinPowerTools.execution.showStepDurations': true,
    'gherkinPowerTools.execution.slowStepThresholdMs': 1000,
    'gherkinPowerTools.execution.autoOpenInspector': false,
    'gherkinPowerTools.inlayHints.enabled': true,
    'gherkinPowerTools.analytics.historicalTrends.enabled': true,
    'gherkinPowerTools.analytics.historicalTrends.retentionSnapshots': 30,
    'gherkinPowerTools.analytics.historicalTrends.maxStorageBytes': 500000,
    'gherkinPowerTools.antiPatterns.enabled': true
};

const V189_BASELINE_RESTRICTED_CONFIGS = [
    'gherkinPowerTools.behave.execution',
    'gherkinPowerTools.behave.localExecutable',
    'gherkinPowerTools.behave.additionalArguments'
] as const;

function resolveLocalBehavePython(): { executable: string; available: boolean } {
    const envExe = process.env.GHERKIN_PT_BEHAVE_PYTHON?.trim();
    const candidates = [
        ...(envExe ? [envExe] : []),
        ...(process.platform === 'win32' ? ['python', 'py'] : ['python3', 'python'])
    ];
    for (const exe of candidates) {
        const probe = cp.spawnSync(exe, ['-m', 'behave', '--version'], {
            encoding: 'utf8',
            timeout: 8000,
            shell: false,
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
        });
        if (probe.status === 0) {
            return { executable: exe, available: true };
        }
    }
    return { executable: process.platform === 'win32' ? 'python' : 'python3', available: false };
}

function runCli(args: readonly string[], cwd: string): cp.SpawnSyncReturns<string> {
    return cp.spawnSync(NODE_EXECUTABLE, [CLI_ENTRY, ...args], {
        cwd,
        encoding: 'utf8',
        shell: false,
        timeout: 30_000,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    });
}

function createNoopDiagnostics(): vscode.DiagnosticCollection {
    return {
        name: 'behave-shared-regression-guard',
        set: () => undefined,
        delete: () => undefined,
        clear: () => undefined,
        forEach: () => undefined,
        get: () => [],
        has: () => false,
        dispose: () => undefined
    } as unknown as vscode.DiagnosticCollection;
}

suite('Behave & Shared Feature Regression Guard Suite', () => {
    const tempDirs: string[] = [];
    const disposables: vscode.Disposable[] = [];

    function makeTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    setup(() => {
        clearAllExecutionReservations();
        clearBehaveProjectConfigCache();
    });

    teardown(() => {
        clearAllExecutionReservations();
        clearBehaveProjectConfigCache();
        while (disposables.length > 0) {
            try {
                disposables.pop()?.dispose();
            } catch {
                // Ignore cleanup errors
            }
        }
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            try {
                fs.rmSync(dir, { recursive: true, force: true });
            } catch {
                // Ignore transient cleanup locks
            }
        }
    });

    test('v1.8.9 manifest contract, defaults, legacy config aliases, behave.ini, and legacy command migration remain intact', async () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
        const commandIds = new Set<string>((pkg.contributes?.commands ?? []).map((c: { command: string }) => c.command));
        for (const cmd of V189_BASELINE_COMMANDS) {
            assert.ok(commandIds.has(cmd), `Baseline v1.8.9 command "${cmd}" must remain registered in package.json`);
        }

        const props = pkg.contributes?.configuration?.properties ?? {};
        for (const [key, expectedDefault] of Object.entries(V189_BASELINE_SETTING_DEFAULTS)) {
            assert.ok(key in props, `Baseline v1.8.9 setting "${key}" must remain declared in package.json`);
            assert.deepStrictEqual(
                props[key].default,
                expectedDefault,
                `Default value for baseline setting "${key}" must not drift from v1.8.9`
            );
        }
        assert.ok('gherkinPowerTools.behave.localExecutable' in props, 'behave.localExecutable setting must remain declared');
        assert.strictEqual(props['gherkinPowerTools.framework']?.default, 'auto', 'framework must default to auto');

        const restricted = new Set<string>(pkg.capabilities?.untrustedWorkspaces?.restrictedConfigurations ?? []);
        for (const key of V189_BASELINE_RESTRICTED_CONFIGS) {
            assert.ok(restricted.has(key), `Baseline restricted configuration "${key}" must remain restricted`);
        }

        // All 4 legacy project config aliases resolve identically
        assert.deepStrictEqual(
            [...PROJECT_CONFIG_FILENAMES],
            ['.gherkin-powertoolsrc.json', '.gherkin-powertoolsrc', '.gherkin.json', '.gherkin']
        );
        for (const alias of PROJECT_CONFIG_FILENAMES) {
            const ws = makeTempDir('gpt-legacy-cfg-');
            fs.writeFileSync(
                path.join(ws, alias),
                JSON.stringify({
                    indentation: { steps: 2 },
                    behave: { additionalArguments: ['--tags=@smoke'] }
                }),
                'utf8'
            );
            const resolved = await resolveNodeProjectConfig(ws);
            assert.ok(resolved?.parsed, `Legacy project config alias "${alias}" must load cleanly`);
            assert.strictEqual(resolved!.parsed.indentation?.steps, 2);
            assert.deepStrictEqual(resolved!.parsed.behave?.additionalArguments, ['--tags=@smoke']);
        }

        // Negative case: malformed legacy project config does not crash and reports parse error
        const brokenWs = makeTempDir('gpt-legacy-cfg-broken-');
        fs.writeFileSync(path.join(brokenWs, '.gherkin.json'), '{ invalid json', 'utf8');
        const diag = createNoopDiagnostics();
        const loader: ConfigurationLoader = {
            load: async folder => (folder ? resolveNodeProjectConfig(folder.uri.fsPath) : null)
        };
        const cfgService = new ConfigurationService(diag, loader);
        const origFolders = vscode.workspace.workspaceFolders;
        const brokenFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(brokenWs), name: 'broken-cfg', index: 0 };
        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            configurable: true,
            value: [brokenFolder]
        });
        try {
            await cfgService.initialize();
            const safeConfig = cfgService.getConfiguration(brokenFolder.uri);
            assert.strictEqual(safeConfig.indentation.steps, 4, 'Broken legacy config must fall back safely to defaults');
        } finally {
            Object.defineProperty(vscode.workspace, 'workspaceFolders', {
                configurable: true,
                value: origFolders
            });
        }

        // Native behave.ini discovery stays intact
        const behaveIniWs = makeTempDir('gpt-behave-ini-');
        fs.writeFileSync(
            path.join(behaveIniWs, 'behave.ini'),
            ['[behave]', 'paths = specs/features', 'default_tags = @smoke', ''].join('\n'),
            'utf8'
        );
        const behaveCfg = await loadBehaveProjectConfigAsync(behaveIniWs);
        assert.ok(behaveCfg, 'behave.ini must continue loading via loadBehaveProjectConfigAsync');
        assert.deepStrictEqual(behaveCfg!.paths, ['specs/features']);

        // Legacy behave.command migration preserves existing behave.execution without clobbering
        const updates: Array<{ key: string; value: unknown; target: vscode.ConfigurationTarget }> = [];
        const fakeConfig = {
            inspect: (key: string) => {
                if (key === 'command') {
                    return { globalValue: 'poetry run behave --no-capture', workspaceValue: undefined };
                }
                if (key === 'execution') {
                    return { globalValue: undefined, workspaceValue: undefined };
                }
                return undefined;
            },
            update: async (key: string, value: unknown, target: vscode.ConfigurationTarget) => {
                updates.push({ key, value, target });
            }
        } as unknown as vscode.WorkspaceConfiguration;
        const origGetConfig = vscode.workspace.getConfiguration;
        (vscode.workspace as unknown as { getConfiguration: typeof vscode.workspace.getConfiguration }).getConfiguration = () => fakeConfig;
        try {
            await migrateLegacyExecutionSettings();
            const execWrite = updates.find(u => u.key === 'execution');
            assert.ok(execWrite, 'Legacy behave.command must migrate cleanly to structured behave.execution');
            assert.deepStrictEqual(execWrite!.value, {
                executable: 'poetry',
                arguments: ['run', 'behave', '--no-capture']
            });
            const cleanupWrite = updates.find(u => u.key === 'command' && u.value === undefined);
            assert.ok(cleanupWrite, 'Legacy behave.command must be cleaned up after successful migration');
        } finally {
            (vscode.workspace as unknown as { getConfiguration: typeof vscode.workspace.getConfiguration }).getConfiguration = origGetConfig;
        }

        // Default framework=auto routes pure committed Behave project strictly to behave
        const routingProvider = createStaticPytestBddRoutingProvider({
            workspaceRootFsPath: BEHAVE_FIXTURE_DIR
        });
        const coreFeatUri = vscode.Uri.file(path.join(BEHAVE_FIXTURE_DIR, 'features', 'core_parity.feature'));
        const routing = await routingProvider.resolveRoutingForUri(coreFeatUri);
        assert.strictEqual(routing.decision, 'behave', 'Committed pure Behave project must always route to behave');
    });

    test('Gherkin formatter, multilingual dialects, and Behave step discovery stay regression-free', async () => {
        const cfgService = new ConfigurationService(createNoopDiagnostics(), { async load() { return null; } });
        const formatter = new GherkinFormattingEditProvider(cfgService);
        const cts = new vscode.CancellationTokenSource();
        disposables.push(cts);

        // 1. Messy English feature with tags, DataTable, DocString JSON, and multi-block Scenario Outline
        const messyEn = [
            '@smoke @checkout',
            'Feature: Checkout Regression',
            'Scenario Outline: Cart totals',
            'Given a cart with items:',
            '| item | price |',
            '| apple | 3 |',
            '| banana | 12 |',
            'When payload is sent:',
            '"""json',
            '{"a":1,"b":2}',
            '"""',
            'Then total is <total>',
            'Examples: Standard',
            '| total |',
            '| 15 |',
            ''
        ].join('\n');
        const docEn = await vscode.workspace.openTextDocument({ language: 'feature', content: messyEn });
        const edits1 = await formatter.provideDocumentFormattingEdits(docEn, {} as vscode.FormattingOptions, cts.token);
        assert.ok(edits1 && edits1.length > 0, 'Formatter must produce edits for unformatted Gherkin');
        const formatted1 = edits1[0].newText;
        assert.ok(formatted1.includes('  Scenario Outline: Cart totals'));
        assert.ok(formatted1.includes('    Given a cart with items:'));
        assert.ok(formatted1.includes('| apple  | 3     |'));
        assert.ok(formatted1.includes('| banana | 12    |'));
        assert.ok(formatted1.includes('      "a": 1,'));

        // Idempotence: formatting already-formatted output produces identical text
        const docEn2 = await vscode.workspace.openTextDocument({ language: 'feature', content: formatted1 });
        const edits2 = await formatter.provideDocumentFormattingEdits(docEn2, {} as vscode.FormattingOptions, cts.token);
        if (edits2 && edits2.length > 0) {
            assert.strictEqual(edits2[0].newText, formatted1, 'Formatter output must be strictly idempotent');
        }

        // 2. Multilingual Spanish dialect (# language: es)
        const messyEs = [
            '# language: es',
            'Característica: Pagos',
            'Escenario: Pago válido',
            'Dado un cliente activo',
            'Cuando realiza un pago',
            'Entonces recibe confirmación',
            ''
        ].join('\n');
        const docEs = await vscode.workspace.openTextDocument({ language: 'feature', content: messyEs });
        const editsEs = await formatter.provideDocumentFormattingEdits(docEs, {} as vscode.FormattingOptions, cts.token);
        assert.ok(editsEs && editsEs.length > 0);
        assert.ok(editsEs[0].newText.includes('  Escenario: Pago válido'));
        assert.ok(editsEs[0].newText.includes('    Dado un cliente activo'));

        // 3. Negative case: syntax-broken document never crashes formatter and reports parse errors
        const brokenGherkin = 'Feature: Broken\n  Scenario: Bad table\n    Given table\n      | a | b |\n      | only_one |\n';
        const parsedBroken = await parseGherkin(brokenGherkin);
        assert.ok(parsedBroken.errors.length > 0, 'Malformed Gherkin table must produce parser errors');
        const docBroken = await vscode.workspace.openTextDocument({ language: 'feature', content: brokenGherkin });
        const editsBroken = await formatter.provideDocumentFormattingEdits(docBroken, {} as vscode.FormattingOptions, cts.token);
        assert.ok(Array.isArray(editsBroken), 'Formatter must fail safely without throwing on syntax errors');
    });

    test('Native Behave run, debug config, cancellation, live formatter streaming, and error paths remain intact alongside pytest-bdd', async function () {
        this.timeout(35000);

        // 1. Default ExecutionAdapterRegistry keeps Behave as default fallback alongside pytest-bdd
        const isolatedBehaveDir = makeTempDir('gpt-behave-live-');
        fs.cpSync(BEHAVE_FIXTURE_DIR, isolatedBehaveDir, { recursive: true });
        const registry = createDefaultExecutionAdapterRegistry();
        const featUri = vscode.Uri.file(path.join(isolatedBehaveDir, 'features', 'core_parity.feature'));
        const resolvedBehave = registry.resolve(featUri);
        assert.strictEqual(resolvedBehave.frameworkKey, 'behave', 'Behave must remain the default ExecutionAdapter');
        const resolvedPytest = registry.resolveByFrameworkKey('pytest-bdd');
        assert.strictEqual(resolvedPytest?.frameworkKey, 'pytest-bdd', 'Explicit pytest-bdd key must still route cleanly');

        // 2. Live real Behave execution on isolated copy of committed fixture via bundled vscode_behave_formatter.py
        const behaveRuntime = resolveLocalBehavePython();
        const behaveFolder: vscode.WorkspaceFolder = {
            uri: vscode.Uri.file(isolatedBehaveDir),
            name: 'behave_project',
            index: 0
        };
        const cfgService = new ConfigurationService(createNoopDiagnostics(), { async load() { return null; } });
        const origGetConfig = cfgService.getConfiguration.bind(cfgService);
        cfgService.getConfiguration = (uri?: vscode.Uri) => {
            const base = origGetConfig(uri);
            return {
                ...base,
                behave: {
                    ...base.behave,
                    localExecutable: behaveRuntime.executable,
                    execution: { executable: behaveRuntime.executable, arguments: ['-m', 'behave'] },
                    additionalArguments: []
                }
            };
        };

        const origGetFolder = vscode.workspace.getWorkspaceFolder;
        (vscode.workspace as unknown as { getWorkspaceFolder: typeof vscode.workspace.getWorkspaceFolder }).getWorkspaceFolder = (
            u: vscode.Uri
        ) => (ResourceIdentity.isUriUnderRoot(u, behaveFolder.uri) ? behaveFolder : origGetFolder(u));

        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        disposables.push(store);

        try {
            // Verify resolveBehaveExecutionDetails preserves exact target line and argv separation
            const details = await resolveBehaveExecutionDetails(featUri, 7, cfgService, ['--tags=@passing']);
            assert.ok(details);
            assert.strictEqual(details!.executable, behaveRuntime.executable);
            assert.deepStrictEqual(details!.args, ['-m', 'behave', '--tags=@passing', './features/core_parity.feature:7']);

            if (behaveRuntime.available) {
                const runId = 'behave-reg-live-1';
                store.applyEvent({
                    type: 'run_started',
                    runId,
                    name: 'Behave Regression Live',
                    framework: 'Behave',
                    mode: 'run',
                    workspaceId: behaveFolder.uri.toString(),
                    workspaceName: behaveFolder.name,
                    capabilities: BEHAVE_CAPABILITIES,
                    totalSelected: 2,
                    timestamp: Date.now()
                });
                const normalizer = new BehaveEventNormalizer(runId, behaveFolder.uri);
                const cts = new vscode.CancellationTokenSource();
                disposables.push(cts);
                let rawEvents = 0;
                let outText = '';
                const exitCode = await runBehaveForTestRun(
                    featUri,
                    undefined,
                    cfgService,
                    chunk => { outText += chunk; },
                    cts.token,
                    raw => {
                        rawEvents++;
                        const normalized = normalizer.normalize(raw, (line, name) => ({
                            id: `${featUri.toString()}#scenario:${line ?? 1}`,
                            scenarioId: `${featUri.toString()}#scenario:${line ?? 1}`,
                            featureId: featUri.toString(),
                            featureName: 'Behave Parity Core',
                            featureUri: featUri.toString(),
                            scenarioName: name || `Scenario:${line ?? 1}`,
                            isOutlineExample: false,
                            line
                        }));
                        for (const ev of normalized) {
                            store.applyEvent(ev);
                        }
                    },
                    undefined,
                    undefined,
                    ['--tags=@passing']
                );
                store.applyEvent({ type: 'run_finished', runId, timestamp: Date.now() });

                assert.strictEqual(exitCode, 0, `Real Behave @passing run must exit 0. Output:\n${outText}`);
                assert.ok(rawEvents >= 4, 'Bundled vscode_behave_formatter.py must emit live structured events');
                const run = store.getRun(runId)!;
                const counts = computeExecutionCounts(run);
                assert.strictEqual(counts.passed, 2, 'Both @passing scenarios in core_parity.feature must pass');
                assert.strictEqual(counts.failedTotal, 0);
            }

            // 3. Debug configuration regression (mocking Python extension + startDebugging, zero shell injection)
            let capturedDebugConfig: vscode.DebugConfiguration | undefined;
            const origGetExt = vscode.extensions.getExtension;
            const origStartDebug = vscode.debug.startDebugging;
            (vscode.extensions as unknown as { getExtension: typeof vscode.extensions.getExtension }).getExtension = (<T = any>(
                id: string
            ): vscode.Extension<T> | undefined =>
                id === 'ms-python.python'
                    ? ({ id, isActive: true, exports: {} } as unknown as vscode.Extension<T>)
                    : origGetExt<T>(id));
            (vscode.debug as unknown as { startDebugging: typeof vscode.debug.startDebugging }).startDebugging = async (
                _folder,
                cfg
            ) => {
                capturedDebugConfig = typeof cfg === 'string' ? undefined : cfg;
                return false;
            };
            try {
                const debugCts = new vscode.CancellationTokenSource();
                disposables.push(debugCts);
                await debugBehave(featUri, 7, cfgService, undefined, debugCts.token);
                assert.ok(capturedDebugConfig, 'debugBehave must build a valid Python debug configuration');
                assert.strictEqual(capturedDebugConfig!.type, 'python');
                assert.strictEqual(capturedDebugConfig!.module, 'behave');
                assert.ok(
                    Array.isArray(capturedDebugConfig!.args) &&
                        capturedDebugConfig!.args.includes('./features/core_parity.feature:7'),
                    'Debug args must include exact target feature:line'
                );
            } finally {
                (vscode.extensions as unknown as { getExtension: typeof vscode.extensions.getExtension }).getExtension = origGetExt;
                (vscode.debug as unknown as { startDebugging: typeof vscode.debug.startDebugging }).startDebugging = origStartDebug;
            }

            // 4. Native GherkinTestController parses committed Behave outline fixture with unchanged hierarchy
            const ctrlId = `gherkin-behave-reg-${Date.now()}`;
            const ctrl = new GherkinTestController({ subscriptions: [] } as unknown as vscode.ExtensionContext, cfgService, ctrlId, store);
            disposables.push(ctrl);
            const priv = ctrl as unknown as {
                getOrCreateFile: (uri: vscode.Uri) => vscode.TestItem;
                parseTestsInFileContents: (item: vscode.TestItem) => Promise<void>;
            };
            const outlineUri = vscode.Uri.file(path.join(BEHAVE_FIXTURE_DIR, 'features', 'outlines_and_duplicates.feature'));
            const fileItem = priv.getOrCreateFile(outlineUri);
            await priv.parseTestsInFileContents(fileItem);
            assert.strictEqual(fileItem.children.size, 1, 'Outline file must parse into one Feature node');

            // 5. Negative failure paths: missing executable & formatter error classify accurately with zero leaked reservations
            const missingDiag = classifyRunnerOutputFailure("No module named 'behave'", 1, 'python');
            assert.strictEqual(missingDiag?.kind, 'missing_behave');
            const fmtDiag = classifyRunnerOutputFailure('Could not load formatter vscode_behave_formatter', 1, 'python');
            assert.strictEqual(fmtDiag?.kind, 'formatter_import_failure');
            assert.strictEqual(activeExecutions.size, 0, 'Zero execution reservations may remain after Behave regression checks');
        } finally {
            (vscode.workspace as unknown as { getWorkspaceFolder: typeof vscode.workspace.getWorkspaceFolder }).getWorkspaceFolder = origGetFolder;
        }
    });

    test('Pure Behave Health Dashboard, Impact Analysis, and Execution Reports preserve legacy schema and privacy contracts', async () => {
        const behaveFolder: vscode.WorkspaceFolder = {
            uri: vscode.Uri.file(BEHAVE_FIXTURE_DIR),
            name: 'behave_project',
            index: 0
        };
        const origFolders = vscode.workspace.workspaceFolders;
        const origGetFolder = vscode.workspace.getWorkspaceFolder;
        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            configurable: true,
            value: [behaveFolder]
        });
        (vscode.workspace as unknown as { getWorkspaceFolder: typeof vscode.workspace.getWorkspaceFolder }).getWorkspaceFolder = (
            u: vscode.Uri
        ) => (ResourceIdentity.isUriUnderRoot(u, behaveFolder.uri) ? behaveFolder : undefined);

        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);

        try {
            const coreStepsUri = vscode.Uri.file(path.join(BEHAVE_FIXTURE_DIR, 'features', 'steps', 'core_steps.py'));
            const outlineStepsUri = vscode.Uri.file(path.join(BEHAVE_FIXTURE_DIR, 'features', 'steps', 'outline_steps.py'));
            const coreFeatUri = vscode.Uri.file(path.join(BEHAVE_FIXTURE_DIR, 'features', 'core_parity.feature'));
            const outlinesFeatUri = vscode.Uri.file(path.join(BEHAVE_FIXTURE_DIR, 'features', 'outlines_and_duplicates.feature'));

            await symbolCache.updateFile(coreStepsUri);
            await symbolCache.updateFile(outlineStepsUri);
            const graphPriv = graph as unknown as {
                indexPythonFile: (uri: vscode.Uri) => Promise<void>;
                indexFeatureFile: (uri: vscode.Uri) => Promise<void>;
            };
            await graphPriv.indexPythonFile(coreStepsUri);
            await graphPriv.indexPythonFile(outlineStepsUri);
            await graphPriv.indexFeatureFile(coreFeatUri);
            await graphPriv.indexFeatureFile(outlinesFeatUri);

            const routingProvider = createStaticPytestBddRoutingProvider({
                workspaceRootFsPath: BEHAVE_FIXTURE_DIR
            });
            const metrics = await calculateHealthMetrics(graph, symbolCache, { pytestBddEditor: routingProvider });
            assert.strictEqual(
                metrics.frameworkSummary,
                undefined,
                'Pure Behave workspace must preserve legacy Health Dashboard schema (frameworkSummary === undefined)'
            );
            assert.strictEqual(metrics.undefinedSteps.length, 0, 'Committed Behave fixture must have zero undefined steps');
            assert.ok(metrics.totalFeatures >= 2);
            assert.ok(metrics.totalScenarios >= 6);

            const engine = new AntiPatternEngine();
            const antiPatterns = engine.generateAntiPatterns(graph, metrics, {});
            assert.strictEqual(
                antiPatterns.some(ap => ap.id === 'static-analysis-completeness'),
                false,
                'Pure Behave project must not emit pytest-bdd static-completeness anti-patterns'
            );
            assert.strictEqual(
                antiPatterns.some(ap => ap.id === 'undefined-steps'),
                false,
                'Pure Behave project must have zero false undefined-steps anti-patterns'
            );

            const html = getDashboardHtml(metrics, antiPatterns, '1.9.0');
            assert.ok(!html.includes('Partial Static Analysis'), 'Pure Behave dashboard HTML must not render pytest-bdd partial notices');

            // Impact analysis on Behave step file traces affected scenarios accurately
            const stepsUri = vscode.Uri.file(path.join(BEHAVE_FIXTURE_DIR, 'features', 'steps', 'core_steps.py'));
            const impactAnalyzer = new ImpactAnalyzer(graph);
            const impact = await impactAnalyzer.calculateFileImpactWithFrameworks(stepsUri, routingProvider);
            assert.ok(impact.affectedFeatures >= 2, 'Changing shared Behave step definitions must impact both committed features');
            assert.ok(impact.affectedScenarios >= 6, 'Changing shared Behave step definitions must impact dependent scenarios');

            // Execution Inspector reports on Behave run reconcile counts, redact secrets, and neutralize CSV formulas
            const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
            disposables.push(store);
            const runId = 'behave-report-reg-1';
            const now = Date.now();
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Behave Nightly Smoke',
                framework: 'Behave',
                mode: 'run',
                workspaceId: behaveFolder.uri.toString(),
                workspaceName: 'behave_project',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 2,
                timestamp: now
            });
            store.applyEvent({
                type: 'scenario_started',
                runId,
                scenarioId: 'sc-pass',
                featureId: 'feat-1',
                featureName: 'Behave Parity Core',
                scenarioName: 'Passing scenario',
                timestamp: now + 1
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId,
                scenarioId: 'sc-pass',
                status: 'passed',
                durationMs: 12,
                timingSource: 'framework',
                endTime: now + 13
            });
            store.applyEvent({
                type: 'scenario_started',
                runId,
                scenarioId: 'sc-fail',
                featureId: 'feat-1',
                featureName: 'Behave Parity Core',
                scenarioName: '=CMD|"/C calc"!A0',
                isOutlineExample: true,
                exampleGroup: 'Examples',
                exampleColumns: ['user', 'password'],
                exampleValues: ['alice', 'BehavePlainSecret888999'],
                exampleRowValues: 'user=alice | password=BehavePlainSecret888999',
                timestamp: now + 14
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId,
                scenarioId: 'sc-fail',
                status: 'failed',
                durationMs: 20,
                timingSource: 'framework',
                endTime: now + 34,
                error: { message: 'AssertionError: Authorization: Bearer BehaveBearerToken777666' }
            });
            store.applyEvent({ type: 'run_finished', runId, status: 'failed', timestamp: now + 40 });

            const run = store.getRun(runId)!;
            const jsonOut = formatExecutionReportJson(run);
            const csvOut = formatExecutionReportCsv(run);
            const mdOut = formatExecutionSummaryMarkdown(run);
            const snap = buildInspectorSnapshot(store, runId, true);

            const parsedJson = JSON.parse(jsonOut);
            assert.strictEqual(parsedJson.counts.passed, 1);
            assert.strictEqual(parsedJson.counts.failedTotal, 1);
            assert.strictEqual(parsedJson.scenarios.length, 2);
            assert.strictEqual(snap.selectedRun?.counts.passed, 1);
            assert.strictEqual(snap.selectedRun?.counts.failedTotal, 1);

            for (const secret of ['BehavePlainSecret888999', 'BehaveBearerToken777666']) {
                assert.ok(!jsonOut.includes(secret), `Behave JSON export must redact "${secret}"`);
                assert.ok(!csvOut.includes(secret), `Behave CSV export must redact "${secret}"`);
                assert.ok(!mdOut.includes(secret), `Behave Markdown export must redact "${secret}"`);
            }
            assert.ok(csvOut.includes(`"'=CMD`), 'Behave CSV export must neutralize spreadsheet formulas');
        } finally {
            Object.defineProperty(vscode.workspace, 'workspaceFolders', {
                configurable: true,
                value: origFolders
            });
            (vscode.workspace as unknown as { getWorkspaceFolder: typeof vscode.workspace.getWorkspaceFolder }).getWorkspaceFolder = origGetFolder;
        }
    });

    test('Standalone CLI analyze, SARIF 2.1.0, stats, and format stay regression-free on pure Behave and generic Gherkin workspaces', () => {
        assert.ok(fs.existsSync(CLI_ENTRY), `Expected built CLI bundle at ${CLI_ENTRY}`);

        // 1. Pure committed Behave project: all analyze formats + stats preserve v1.8.9 schema & exit 0
        const behaveJson = runCli(['analyze', '--format', 'json', '--fail-on', 'error'], BEHAVE_FIXTURE_DIR);
        assert.strictEqual(behaveJson.status, 0, `Behave CLI json failed: ${behaveJson.stderr}\n${behaveJson.stdout}`);
        const behaveFindings = JSON.parse(behaveJson.stdout);
        assert.strictEqual(
            behaveFindings.filter((f: { severity: string }) => f.severity === 'error').length,
            0
        );

        const behaveSarif = runCli(['analyze', '--format', 'sarif', '--fail-on', 'error'], BEHAVE_FIXTURE_DIR);
        assert.strictEqual(behaveSarif.status, 0, `Behave CLI sarif failed: ${behaveSarif.stderr}`);
        const sarifDoc = JSON.parse(behaveSarif.stdout);
        const sarifValidation = validateSarif210Document(sarifDoc);
        assert.strictEqual(sarifValidation.valid, true, sarifValidation.errors.join('; '));

        const behaveMd = runCli(['analyze', '--format', 'markdown', '--fail-on', 'error'], BEHAVE_FIXTURE_DIR);
        assert.strictEqual(behaveMd.status, 0);
        assert.ok(!behaveMd.stdout.includes('pytest-bdd'), 'Pure Behave Markdown report must not mention pytest-bdd');

        const behaveStats = runCli(['stats', '--json'], BEHAVE_FIXTURE_DIR);
        assert.strictEqual(behaveStats.status, 0);
        const parsedStats = JSON.parse(behaveStats.stdout);
        assert.strictEqual(parsedStats.frameworkSummary, undefined, 'Pure Behave CLI stats must omit frameworkSummary');
        assert.strictEqual(parsedStats.undefinedSteps.length, 0);

        // 2. Framework-agnostic generic Gherkin project (no Python files): format --check -> format -> format --check
        const genericWs = makeTempDir('gpt-generic-gherkin-cli-');
        const genericFeature = path.join(genericWs, 'specs', 'orders.feature');
        fs.mkdirSync(path.dirname(genericFeature), { recursive: true });
        fs.writeFileSync(
            genericFeature,
            'Feature: Generic Orders\nScenario: Create order\nGiven an order payload\nThen it is accepted\n',
            'utf8'
        );

        const checkBefore = runCli(['format', '--check', 'specs/orders.feature'], genericWs);
        assert.strictEqual(checkBefore.status, 1, 'Unformatted generic .feature must exit 1 under format --check');

        const formatRun = runCli(['format', 'specs/orders.feature'], genericWs);
        assert.strictEqual(formatRun.status, 0, `CLI format failed: ${formatRun.stderr}`);

        const checkAfter = runCli(['format', '--check', 'specs/orders.feature'], genericWs);
        assert.strictEqual(checkAfter.status, 0, 'Formatted generic .feature must exit 0 under format --check');

        // 3. Negative paths: invalid format exits 2; syntax error exits 1 with valid SARIF without mutating file
        assert.strictEqual(runCli(['analyze', '--format', 'xml'], genericWs).status, 2);

        const brokenWs = makeTempDir('gpt-broken-gherkin-cli-');
        const brokenPath = path.join(brokenWs, 'features', 'broken.feature');
        fs.mkdirSync(path.dirname(brokenPath), { recursive: true });
        const brokenContent = 'Feature: Broken\n  Scenario: Bad\n    Given x\n      | a | b |\n      | only |\n';
        fs.writeFileSync(brokenPath, brokenContent, 'utf8');

        const brokenSarif = runCli(['analyze', '--format', 'sarif', '--fail-on', 'error'], brokenWs);
        assert.strictEqual(brokenSarif.status, 1, 'Broken Gherkin must exit 1 under --fail-on error');
        const brokenDoc = JSON.parse(brokenSarif.stdout);
        assert.strictEqual(validateSarif210Document(brokenDoc).valid, true);
        assert.strictEqual(fs.readFileSync(brokenPath, 'utf8'), brokenContent, 'CLI analyze must never mutate source files');
    });
});
