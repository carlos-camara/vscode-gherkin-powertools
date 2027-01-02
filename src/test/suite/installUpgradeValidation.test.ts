import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { executeMigrations, migrateLegacyExecutionSettings } from '../../activation/migration';
import { ConfigurationService, ConfigurationLoader } from '../../configuration';
import { PROJECT_CONFIG_FILENAMES, resolveNodeProjectConfig } from '../../projectConfigResolution';
import { MetricsHistory } from '../../history';
import { resolveDashboardRules } from '../../statistics';
import {
    INSPECTOR_PERSISTED_STATE_KEY,
    buildPersistedInspectorViewState,
    computeWorkspaceStateSignature,
    loadPersistedInspectorState,
    parsePersistedInspectorViewState,
    savePersistedInspectorState
} from '../../webview/statePersistence';
import { createDefaultInspectorUiState } from '../../executionInspector/models';
import type { ProjectHealthMetrics } from '../../healthMetricsTypes';

interface InMemoryMemento extends vscode.Memento {
    readonly store: Record<string, unknown>;
}

function createInMemoryMemento(initial: Record<string, unknown> = {}): InMemoryMemento {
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

function createSampleMetrics(health: number = 90): ProjectHealthMetrics {
    return {
        totalFiles: 2,
        totalFeatures: 2,
        totalScenarios: 4,
        totalBackgrounds: 0,
        totalSteps: 12,
        totalTags: 2,
        averageScenarioLength: 3,
        averageBackgroundLength: 0,
        largestFeatures: [],
        largestScenarios: [],
        undefinedSteps: [],
        tagFrequencies: [],
        stepAnalysis: {
            totalStepDefs: 4,
            unusedSteps: [],
            duplicatedSteps: [],
            ambiguousSteps: []
        },
        parseErrors: [],
        scores: {
            health,
            maintainability: 92,
            complexity: 12,
            maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 8 },
            complexityPenalties: { scenarioLength: 6, largestScenario: 4, backgroundLength: 0, largestFeature: 2 }
        }
    };
}

// Baseline v1.8.9 supported settings and commands that must remain intact across upgrade to 1.9.0
const V189_SUPPORTED_SETTINGS = [
    'gherkinPowerTools.profile',
    'gherkinPowerTools.formatter.enabled',
    'gherkinPowerTools.indentation.steps',
    'gherkinPowerTools.tables.alignToKeyword',
    'gherkinPowerTools.docStrings.alignToKeyword',
    'gherkinPowerTools.docStrings.formatJson',
    'gherkinPowerTools.emptyLines.betweenScenarios',
    'gherkinPowerTools.tags.format',
    'gherkinPowerTools.tags.sort',
    'gherkinPowerTools.linter.enabled',
    'gherkinPowerTools.diagnostics.metricsEnabled',
    'gherkinPowerTools.impactAnalysis.enabled',
    'gherkinPowerTools.behave.stepGlobs',
    'gherkinPowerTools.behave.ignoreGlobs',
    'gherkinPowerTools.behave.execution',
    'gherkinPowerTools.behave.localExecutable',
    'gherkinPowerTools.behave.additionalArguments',
    'gherkinPowerTools.execution.showStepDurations',
    'gherkinPowerTools.execution.slowStepThresholdMs',
    'gherkinPowerTools.execution.autoOpenInspector',
    'gherkinPowerTools.inlayHints.enabled',
    'gherkinPowerTools.analytics.historicalTrends.enabled',
    'gherkinPowerTools.analytics.historicalTrends.retentionSnapshots',
    'gherkinPowerTools.analytics.historicalTrends.maxStorageBytes',
    'gherkinPowerTools.antiPatterns.enabled',
    'gherkinPowerTools.rules'
] as const;

const V189_SUPPORTED_COMMANDS = [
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

const V190_NEW_PYTEST_SETTINGS = [
    'gherkinPowerTools.framework',
    'gherkinPowerTools.featureRoots',
    'gherkinPowerTools.pytest.rootDir',
    'gherkinPowerTools.pytest.configFile',
    'gherkinPowerTools.pytest.pythonInterpreter',
    'gherkinPowerTools.pytest.additionalArguments'
] as const;

suite('Installation, Upgrade (v1.8.9 -> v1.9.0) & Reinstall Compatibility Suite', () => {
    const tempDirs: string[] = [];
    const originalGetConfiguration = vscode.workspace.getConfiguration;
    const originalGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
    const originalFoldersDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders');
    const originalTrustedDescriptor = Object.getOwnPropertyDescriptor(vscode.workspace, 'isTrusted');

    function setWorkspaceTrusted(value: boolean): void {
        Object.defineProperty(vscode.workspace, 'isTrusted', {
            get: () => value,
            configurable: true
        });
    }

    function setMockWorkspaceFolders(folders: vscode.WorkspaceFolder[]): void {
        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            get: () => folders,
            configurable: true
        });
        vscode.workspace.getWorkspaceFolder = (uri: vscode.Uri) =>
            folders.find(f => uri.toString().toLowerCase().startsWith(f.uri.toString().toLowerCase()));
    }

    function createTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    teardown(() => {
        if (originalTrustedDescriptor) {
            Object.defineProperty(vscode.workspace, 'isTrusted', originalTrustedDescriptor);
        }
        vscode.workspace.getConfiguration = originalGetConfiguration;
        vscode.workspace.getWorkspaceFolder = originalGetWorkspaceFolder;
        if (originalFoldersDescriptor) {
            Object.defineProperty(vscode.workspace, 'workspaceFolders', originalFoldersDescriptor);
        }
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

    test('Normal success case: preserves all prior baseline settings/commands, migrates cleanly, and verifies clean-install state', async () => {
        const pkgPath = path.resolve(__dirname, '../../../package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

        assert.strictEqual(pkg.engines?.vscode, '^1.93.0', 'Minimum VS Code engine must remain ^1.93.0 across upgrade');

        const configProps = pkg.contributes?.configuration?.properties || {};
        const declaredProps = Object.keys(configProps);
        for (const settingKey of V189_SUPPORTED_SETTINGS) {
            assert.ok(
                declaredProps.includes(settingKey),
                `Supported v1.8.9 setting "${settingKey}" must not be removed in ${pkg.version}`
            );
        }

        // Verify 1.9.0 pytest-bdd settings exist with safe backwards-compatible defaults and trust restrictions
        for (const settingKey of V190_NEW_PYTEST_SETTINGS) {
            assert.ok(
                declaredProps.includes(settingKey),
                `New v1.9.0 setting "${settingKey}" must be declared in ${pkg.version}`
            );
        }
        assert.strictEqual(configProps['gherkinPowerTools.framework']?.default, 'auto');
        const restricted = new Set<string>(pkg.capabilities?.untrustedWorkspaces?.restrictedConfigurations || []);
        for (const restrictedPytestKey of [
            'gherkinPowerTools.pytest.rootDir',
            'gherkinPowerTools.pytest.configFile',
            'gherkinPowerTools.pytest.pythonInterpreter',
            'gherkinPowerTools.pytest.additionalArguments'
        ]) {
            assert.ok(
                restricted.has(restrictedPytestKey),
                `Execution-sensitive setting "${restrictedPytestKey}" must be restricted in untrusted workspaces`
            );
        }

        const declaredCommands = new Set<string>(
            (pkg.contributes?.commands || []).map((c: { command: string }) => c.command)
        );
        for (const cmdId of V189_SUPPORTED_COMMANDS) {
            assert.ok(
                declaredCommands.has(cmdId),
                `Supported v1.8.9 command "${cmdId}" must remain declared in ${pkg.version}`
            );
        }

        // Ensure the extension is activated even when this suite runs in isolation via --grep
        const ext = vscode.extensions.getExtension(`${pkg.publisher}.${pkg.name}`);
        if (ext && !ext.isActive) {
            await ext.activate();
        }

        // Verify all v1.8.9 baseline commands are registered live in the Extension Host
        const registeredCommands = new Set(await vscode.commands.getCommands(true));
        for (const cmdId of V189_SUPPORTED_COMMANDS) {
            assert.ok(
                registeredCommands.has(cmdId),
                `Expected v1.8.9 command "${cmdId}" to be registered after activation`
            );
        }

        // Clean install migration run on fresh empty globalState + clean settings produces zero errors or stray keys
        const cleanGlobalState = createInMemoryMemento();
        const cleanContext = { globalState: cleanGlobalState } as unknown as vscode.ExtensionContext;
        const updates: Array<{ key: string; value: unknown; target: vscode.ConfigurationTarget }> = [];
        vscode.workspace.getConfiguration = (() => ({
            inspect: () => ({}),
            get: () => undefined,
            update: async (key: string, value: unknown, target: vscode.ConfigurationTarget) => {
                updates.push({ key, value, target });
            }
        })) as any;

        await executeMigrations(cleanContext);
        assert.strictEqual(updates.length, 0, 'Clean install with no legacy behave.command must perform zero config writes');
        assert.deepStrictEqual(cleanGlobalState.keys(), [], 'Clean install must leave empty globalState untouched');
    });

    test('Legacy config aliases: supports all 4 config filenames, migrates global/workspace/folder behave.command without clobbering behave.execution, and honors legacy antiPatterns.rules', async () => {
        // 1. All 4 legacy project config filenames in precedence order
        assert.deepStrictEqual(
            [...PROJECT_CONFIG_FILENAMES],
            ['.gherkin-powertoolsrc.json', '.gherkin-powertoolsrc', '.gherkin.json', '.gherkin']
        );

        for (const aliasName of ['.gherkin-powertoolsrc', '.gherkin.json', '.gherkin']) {
            const ws = createTempDir('gherkin-upgrade-alias-');
            fs.writeFileSync(
                path.join(ws, aliasName),
                JSON.stringify({ indentation: { steps: 2 }, rules: { 'oversized-scenario': { severity: 'warning', maxSteps: 22 } } }),
                'utf8'
            );
            const resolved = await resolveNodeProjectConfig(ws);
            assert.ok(resolved, `Legacy alias ${aliasName} must load cleanly`);
            assert.strictEqual(resolved!.fileName, aliasName);
            assert.strictEqual(resolved!.parsed?.indentation?.steps, 2);

            const diagCollection = vscode.languages.createDiagnosticCollection('upgrade-alias-test');
            const loader: ConfigurationLoader = {
                load: async (folder) => (folder ? resolveNodeProjectConfig(folder.uri.fsPath) : null)
            };
            const svc = new ConfigurationService(diagCollection, loader);
            const folderUri = vscode.Uri.file(ws);
            setMockWorkspaceFolders([{ uri: folderUri, name: path.basename(ws), index: 0 }]);
            await svc.initialize();
            const cfg = svc.getConfiguration(folderUri);
            assert.strictEqual(cfg.indentation.steps, 2, `ConfigurationService must apply ${aliasName}`);
            assert.deepStrictEqual(cfg.rules['oversized-scenario'], { severity: 'warning', maxSteps: 22 });
            diagCollection.dispose();
        }

        // 2. Shadowing precedence: .gherkin-powertoolsrc.json wins over legacy .gherkin.json and records shadowedUris
        const shadowWs = createTempDir('gherkin-upgrade-shadow-');
        fs.writeFileSync(path.join(shadowWs, '.gherkin-powertoolsrc.json'), JSON.stringify({ indentation: { steps: 6 } }), 'utf8');
        fs.writeFileSync(path.join(shadowWs, '.gherkin.json'), JSON.stringify({ indentation: { steps: 2 } }), 'utf8');
        const shadowResolved = await resolveNodeProjectConfig(shadowWs);
        assert.strictEqual(shadowResolved?.fileName, '.gherkin-powertoolsrc.json');
        assert.strictEqual(shadowResolved?.parsed?.indentation?.steps, 6);
        assert.strictEqual(shadowResolved?.shadowedUris?.length, 1);

        // 3. Legacy behave.command migration across Global, Workspace, and WorkspaceFolder without overwriting existing behave.execution
        setWorkspaceTrusted(true);
        const folderA = { uri: vscode.Uri.file(createTempDir('gherkin-mig-a-')), name: 'proj-a', index: 0 };
        const folderB = { uri: vscode.Uri.file(createTempDir('gherkin-mig-b-')), name: 'proj-b', index: 1 };
        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            get: () => [folderA, folderB],
            configurable: true
        });

        const updates: Array<{ scope: string; key: string; value: unknown; target: vscode.ConfigurationTarget }> = [];
        vscode.workspace.getConfiguration = ((section?: string, resource?: vscode.Uri) => {
            const scope = resource ? path.basename(resource.fsPath) : 'root';
            return {
                inspect: (key: string) => {
                    if (section === 'gherkinPowerTools.behave' && scope === 'root') {
                        if (key === 'command') {
                            return {
                                globalValue: 'poetry run behave --tags=@smoke',
                                workspaceValue: 'pipenv run behave'
                            };
                        }
                        if (key === 'execution') {
                            // Workspace already has explicit behave.execution -> must NOT be overwritten!
                            return {
                                workspaceValue: { executable: '.venv/bin/python', arguments: ['-m', 'behave'] }
                            };
                        }
                    }
                    if (section === 'gherkinPowerTools.behave' && resource?.toString() === folderA.uri.toString()) {
                        if (key === 'command') {
                            return { workspaceFolderValue: 'python -m behave --no-capture' };
                        }
                        if (key === 'execution') {
                            return {};
                        }
                    }
                    if (section === 'gherkinPowerTools.antiPatterns' && key === 'rules') {
                        return { workspaceValue: { 'unused-steps': 'warning', 'oversized-scenario': 'off' } };
                    }
                    if (section === 'gherkinPowerTools' && key === 'rules') {
                        return { workspaceValue: { 'oversized-scenario': 'error' } };
                    }
                    return {};
                },
                get: () => undefined,
                update: async (key: string, value: unknown, target: vscode.ConfigurationTarget) => {
                    updates.push({ scope, key, value, target });
                }
            };
        }) as any;

        await migrateLegacyExecutionSettings();

        // Global migrated command -> execution and cleaned up command
        assert.ok(
            updates.some(
                u =>
                    u.scope === 'root' &&
                    u.key === 'execution' &&
                    u.target === vscode.ConfigurationTarget.Global &&
                    (u.value as any).executable === 'poetry' &&
                    JSON.stringify((u.value as any).arguments) === JSON.stringify(['run', 'behave', '--tags=@smoke'])
            ),
            'Global behave.command must migrate to behave.execution'
        );
        assert.ok(
            updates.some(u => u.scope === 'root' && u.key === 'command' && u.value === undefined && u.target === vscode.ConfigurationTarget.Global)
        );

        // Workspace already had behave.execution -> MUST NOT overwrite execution, only clean up deprecated command
        assert.strictEqual(
            updates.some(u => u.scope === 'root' && u.key === 'execution' && u.target === vscode.ConfigurationTarget.Workspace),
            false,
            'Existing workspace behave.execution must never be overwritten by legacy behave.command'
        );
        assert.ok(
            updates.some(u => u.scope === 'root' && u.key === 'command' && u.value === undefined && u.target === vscode.ConfigurationTarget.Workspace)
        );

        // Multi-root folder A migrated workspaceFolderValue
        assert.ok(
            updates.some(
                u =>
                    u.scope === path.basename(folderA.uri.fsPath) &&
                    u.key === 'execution' &&
                    u.target === vscode.ConfigurationTarget.WorkspaceFolder &&
                    (u.value as any).executable === 'python'
            ),
            'Folder-scoped behave.command must migrate in multi-root workspaces'
        );

        // Legacy antiPatterns.rules preserved while unified gherkinPowerTools.rules takes precedence
        const mergedRules = resolveDashboardRules(undefined, undefined);
        assert.strictEqual(mergedRules['unused-steps'], 'warning');
        assert.strictEqual(mergedRules['oversized-scenario'], 'error');
    });

    test('Old workspace state: migrates v0 history arrays, preserves v1 history, recovers corrupted state, and validates Inspector persisted state', async () => {
        const wsDir = createTempDir('gherkin-upgrade-state-');
        const folderUri = vscode.Uri.file(wsDir);
        const signature = computeWorkspaceStateSignature([folderUri.toString()]);

        // 1. Legacy v0 MetricsHistory array (including a null corrupted entry) migrates safely to v1
        const v0Key = 'gherkinPowerTools.historicalSnapshots';
        const v0State = createInMemoryMemento({
            [v0Key]: [
                { timestamp: '2026-01-01T10:00:00.000Z', health: 72, maintainability: 75, complexity: 32, techDebtTotal: 5 },
                null,
                { timestamp: '2026-01-02T10:00:00.000Z', health: 81, maintainability: 85, complexity: 25 }
            ]
        });
        const v0Context = {
            globalState: createInMemoryMemento({
                'gherkinPowerTools.promptedPeekView': true,
                'gherkinPowerTools.onboarding.dismissed': true
            }),
            workspaceState: v0State
        } as unknown as vscode.ExtensionContext;

        const historyV0 = new MetricsHistory(v0Context);
        const migratedStorage = historyV0.getHistoryStorage();
        assert.strictEqual(migratedStorage.schemaVersion, 1);
        const migratedSnaps = historyV0.getSnapshots();
        assert.strictEqual(migratedSnaps.length, 2, 'Malformed null entries in v0 array must be skipped without crashing');
        assert.strictEqual(migratedSnaps[0].metricsAlgorithmVersion, '1.0.0');
        assert.strictEqual(migratedSnaps[0].health, 72);

        const afterAppend = historyV0.addSnapshot(createSampleMetrics(90));
        assert.strictEqual(afterAppend.length, 3, 'New v1.1.0 snapshot must append cleanly after v0 migration');
        assert.strictEqual(afterAppend[2].metricsAlgorithmVersion, '1.1.0');

        // 2. Partially corrupted v1 history ({ schemaVersion: 1, branches: null }) archives and recovers cleanly
        const corruptedState = createInMemoryMemento({
            [v0Key]: { schemaVersion: 1, workspaceName: 'broken', branches: null }
        });
        const corruptedHistory = new MetricsHistory({ workspaceState: corruptedState } as unknown as vscode.ExtensionContext);
        const recovered = corruptedHistory.getHistoryStorage();
        assert.strictEqual(recovered.schemaVersion, 1);
        assert.deepStrictEqual(recovered.branches, {});
        assert.ok(
            corruptedState.keys().some(k => k.includes('.corrupted_')),
            'Corrupted v1 workspaceState must be archived safely'
        );

        // 3. Execution Inspector persisted state across upgrade from 1.8.8 (absent) -> 1.8.9 (saved/restored) -> outdated schema
        assert.strictEqual(
            loadPersistedInspectorState(v0State, signature),
            undefined,
            'Upgrading from v1.8.8 with no Inspector state must return undefined cleanly'
        );

        const persistedPayload = buildPersistedInspectorViewState(
            signature,
            { tab: 'failures', showOutput: true },
            { ...createDefaultInspectorUiState(), mapFilter: 'failed', regressionsOnly: true }
        );
        await savePersistedInspectorState(v0State, persistedPayload);
        const restored = loadPersistedInspectorState(v0State, signature);
        assert.ok(restored);
        assert.strictEqual(restored!.tab, 'failures');
        assert.strictEqual(restored!.showOutput, true);
        assert.strictEqual(restored!.uiPreferences.mapFilter, 'failed');
        assert.strictEqual(restored!.uiPreferences.regressionsOnly, true);

        // Outdated version or mismatched workspace signature resets cleanly without throwing
        assert.strictEqual(parsePersistedInspectorViewState({ ...persistedPayload, version: 0 }, signature), undefined);
        assert.strictEqual(parsePersistedInspectorViewState(persistedPayload, 'other-workspace-sig'), undefined);

        // 4. executeMigrations cleans obsolete promptedPeekView while preserving unrelated globalState keys
        vscode.workspace.getConfiguration = (() => ({
            inspect: () => ({}),
            get: () => undefined,
            update: async () => {}
        })) as any;
        await executeMigrations(v0Context);
        assert.strictEqual(v0Context.globalState.get('gherkinPowerTools.promptedPeekView'), undefined);
        assert.strictEqual(v0Context.globalState.get('gherkinPowerTools.onboarding.dismissed'), true);
    });

    test('Uninstall / reinstall lifecycle: preserves user workspaceState across deactivation and clean reactivation', async () => {
        const wsDir = createTempDir('gherkin-reinstall-');
        const folderUri = vscode.Uri.file(wsDir);
        const signature = computeWorkspaceStateSignature([folderUri.toString()]);

        // Simulate persistent VS Code workspaceState surviving uninstall -> reinstall
        const persistentWorkspaceState = createInMemoryMemento();
        const persistentContext = {
            globalState: createInMemoryMemento(),
            workspaceState: persistentWorkspaceState
        } as unknown as vscode.ExtensionContext;

        // Install 1: record history and Inspector view preferences
        const historyBefore = new MetricsHistory(persistentContext);
        historyBefore.addSnapshot(createSampleMetrics(84), folderUri);
        await savePersistedInspectorState(
            persistentWorkspaceState,
            buildPersistedInspectorViewState(
                signature,
                { tab: 'timeline', showOutput: false },
                { ...createDefaultInspectorUiState(), timelineSort: 'slowest' }
            )
        );

        // Simulate reinstall: new service instances reading the surviving workspaceState
        const historyAfter = new MetricsHistory(persistentContext);
        const snapsAfter = historyAfter.getSnapshots(undefined, folderUri);
        assert.strictEqual(snapsAfter.length, 1);
        assert.strictEqual(snapsAfter[0].health, 84);

        const inspectorStateAfter = loadPersistedInspectorState(persistentWorkspaceState, signature);
        assert.ok(inspectorStateAfter);
        assert.strictEqual(inspectorStateAfter!.tab, 'timeline');
        assert.strictEqual(inspectorStateAfter!.uiPreferences.timelineSort, 'slowest');
        assert.ok(persistentWorkspaceState.get(INSPECTOR_PERSISTED_STATE_KEY));
    });

    test('Failure paths: failed writes never delete legacy settings, untrusted upgrade defers workspace writes, and broken alias configs fall back safely', async () => {
        // 1. Failing globalState.update does not prevent migrateLegacyExecutionSettings, and failing execution write never deletes behave.command
        setWorkspaceTrusted(true);
        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            get: () => [],
            configurable: true
        });

        let commandDeleted = false;
        let executionAttempted = false;
        vscode.workspace.getConfiguration = ((section?: string) => ({
            inspect: (key: string) => {
                if (section === 'gherkinPowerTools.behave' && key === 'command') {
                    return { globalValue: 'poetry run behave' };
                }
                return {};
            },
            get: () => undefined,
            update: async (key: string, value: unknown) => {
                if (key === 'execution') {
                    executionAttempted = true;
                    throw new Error('EACCES: read-only settings.json');
                }
                if (key === 'command' && value === undefined) {
                    commandDeleted = true;
                }
            }
        })) as any;

        const failingContext = {
            globalState: {
                keys: () => [],
                get: () => undefined,
                update: async () => {
                    throw new Error('Storage unavailable');
                }
            }
        } as unknown as vscode.ExtensionContext;

        await executeMigrations(failingContext);
        assert.strictEqual(executionAttempted, true, 'Execution migration must still run when globalState cleanup fails');
        assert.strictEqual(commandDeleted, false, 'Legacy behave.command must NOT be deleted when writing behave.execution fails');

        // 2. Untrusted workspace defers workspace and folder migrations without mutating workspace settings
        setWorkspaceTrusted(false);
        const untrustedFolder = { uri: vscode.Uri.file(createTempDir('gherkin-untrusted-mig-')), name: 'untrusted', index: 0 };
        Object.defineProperty(vscode.workspace, 'workspaceFolders', {
            get: () => [untrustedFolder],
            configurable: true
        });

        const untrustedUpdates: Array<{ key: string; target: vscode.ConfigurationTarget }> = [];
        vscode.workspace.getConfiguration = ((section?: string, resource?: vscode.Uri) => ({
            inspect: (key: string) => {
                if (section === 'gherkinPowerTools.behave' && key === 'command') {
                    return resource
                        ? { workspaceFolderValue: 'python -m behave' }
                        : { globalValue: 'poetry run behave', workspaceValue: 'pipenv run behave' };
                }
                return {};
            },
            get: () => undefined,
            update: async (key: string, _val: unknown, target: vscode.ConfigurationTarget) => {
                untrustedUpdates.push({ key, target });
            }
        })) as any;

        await migrateLegacyExecutionSettings();
        assert.strictEqual(
            untrustedUpdates.some(u => u.target === vscode.ConfigurationTarget.Workspace || u.target === vscode.ConfigurationTarget.WorkspaceFolder),
            false,
            'Untrusted workspace must never mutate Workspace or WorkspaceFolder settings during upgrade'
        );
        assert.ok(
            untrustedUpdates.some(u => u.key === 'execution' && u.target === vscode.ConfigurationTarget.Global),
            'Global migration still succeeds safely in untrusted workspaces'
        );

        // 3. Corrupted legacy alias (.gherkin.json) reports invalid_json, falls back to defaults, and leaves file intact
        const brokenWs = createTempDir('gherkin-broken-alias-');
        const brokenAliasPath = path.join(brokenWs, '.gherkin.json');
        const rawBroken = '{ "indentation": { "steps": ??? }';
        fs.writeFileSync(brokenAliasPath, rawBroken, 'utf8');

        const diagCollection = vscode.languages.createDiagnosticCollection('broken-alias-test');
        const loader: ConfigurationLoader = {
            load: async (folder) => (folder ? resolveNodeProjectConfig(folder.uri.fsPath) : null)
        };
        const svc = new ConfigurationService(diagCollection, loader);
        const brokenFolderUri = vscode.Uri.file(brokenWs);
        setMockWorkspaceFolders([{ uri: brokenFolderUri, name: path.basename(brokenWs), index: 0 }]);
        await svc.initialize();

        const status = svc.getLoadStatus(brokenFolderUri);
        assert.strictEqual(status.category, 'invalid_json');
        assert.strictEqual(svc.getConfiguration(brokenFolderUri).indentation.steps, 4, 'Must fall back safely to default indentation');
        assert.strictEqual(fs.readFileSync(brokenAliasPath, 'utf8'), rawBroken, 'Broken legacy config file must remain untouched on disk');
        diagCollection.dispose();
    });
});
