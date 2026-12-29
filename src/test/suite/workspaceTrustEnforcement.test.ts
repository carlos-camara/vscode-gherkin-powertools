import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { registerProductionCommands } from '../../activation/commands';
import { migrateLegacyExecutionSettings } from '../../activation/migration';
import { SymbolCache } from '../../cache';
import { applySafeFixAll } from '../../codeAction';
import { ConfigurationService, ProjectConfiguration, validateAndMergeConfig } from '../../configuration';
import { WorkspaceEventBus } from '../../eventBus';
import {
    debugBehave,
    getExecutionResourceCounts,
    runBehave,
    runBehaveForTestRun,
    runBehaveWithPrompt
} from '../../execution';
import { createBehaveExecutionAdapter } from '../../executionInspector/behaveAdapter';
import { createDefaultCapabilities } from '../../executionInspector/models';
import { ExecutionResultStore } from '../../executionInspector/store';
import { ExecutionInspectorController } from '../../executionInspector/webview/controller';
import { GherkinFormattingEditProvider } from '../../formatter';
import { showOnboardingNotificationIfNeeded } from '../../onboarding';
import { RuleDiagnostic } from '../../rules';
import { handleHealthDashboardMessage } from '../../statistics';
import { SuppressionEngine } from '../../suppressions';
import {
    isWorkspaceTrusted,
    requireWorkspaceTrust,
    WorkspaceTrustRequiredError
} from '../../utils/workspaceTrust';

function stubWorkspaceTrust(sandbox: sinon.SinonSandbox, trusted: boolean): { setTrusted: (next: boolean) => void } {
    let current = trusted;
    sandbox.stub(vscode.workspace, 'isTrusted').get(() => current);
    return {
        setTrusted(next: boolean) {
            current = next;
        }
    };
}

function seedSampleRun(store: ExecutionResultStore, featureUri: vscode.Uri): string {
    const runId = 'run-trust-1';
    const now = Date.now();
    store.applyEvent({
        type: 'run_started',
        runId,
        name: 'Trust check run',
        mode: 'run',
        workspaceId: 'ws-trust',
        framework: 'Behave',
        totalSelected: 1,
        timestamp: now - 1000,
        capabilities: createDefaultCapabilities({
            debugging: true,
            sourceNavigation: true,
            outlineExampleGranularity: true
        })
    });
    store.applyEvent({
        type: 'scenario_started',
        runId,
        scenarioId: 'sc-trust-1',
        scenarioName: 'Verify checkout',
        featureId: featureUri.toString(),
        featureName: 'Checkout',
        featureUri: featureUri.toString(),
        line: 3,
        timestamp: now - 500
    });
    store.applyEvent({
        type: 'scenario_finished',
        runId,
        scenarioId: 'sc-trust-1',
        status: 'failed',
        durationMs: 200,
        timingSource: 'framework',
        endTime: now - 300
    });
    store.applyEvent({
        type: 'run_finished',
        runId,
        status: 'failed',
        timestamp: now
    });
    store.selectRun(runId);
    return runId;
}

suite('Workspace Trust Enforcement Audit Suite', () => {
    let sandbox: sinon.SinonSandbox;
    let tempDir: string;

    setup(() => {
        sandbox = sinon.createSandbox();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-trust-'));
    });

    teardown(() => {
        sandbox.restore();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('Manifest declares limited untrustedWorkspaces and restricts execution configuration keys', () => {
        const pkgPath = path.resolve(__dirname, '../../../package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const untrusted = pkg.capabilities?.untrustedWorkspaces;

        assert.strictEqual(untrusted?.supported, 'limited');
        assert.ok(Array.isArray(untrusted?.restrictedConfigurations), 'restrictedConfigurations must be declared');
        assert.ok(untrusted.restrictedConfigurations.includes('gherkinPowerTools.behave.execution'));
        assert.ok(untrusted.restrictedConfigurations.includes('gherkinPowerTools.behave.localExecutable'));
        assert.ok(untrusted.restrictedConfigurations.includes('gherkinPowerTools.behave.additionalArguments'));
    });

    test('Untrusted backend execution, debug, adapter, suppression, migration, and onboarding refuse side effects', async () => {
        stubWorkspaceTrust(sandbox, false);
        assert.strictEqual(isWorkspaceTrusted(), false);

        const featurePath = path.join(tempDir, 'checkout.feature');
        fs.writeFileSync(featurePath, 'Feature: Checkout\n  Scenario: Pay\n    Given a cart\n', 'utf8');
        const featureUri = vscode.Uri.file(featurePath);
        const workspaceFolder: vscode.WorkspaceFolder = {
            uri: vscode.Uri.file(tempDir),
            name: 'untrusted-root',
            index: 0
        };

        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').returns(workspaceFolder);
        const warnSpy = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
        const executeTaskSpy = sandbox.stub(vscode.tasks, 'executeTask');
        const startDebugSpy = sandbox.stub(vscode.debug, 'startDebugging');
        const inputBoxSpy = sandbox.stub(vscode.window, 'showInputBox');

        const diagCollection = vscode.languages.createDiagnosticCollection('trust-test-config');
        const configService = new ConfigurationService(diagCollection, { load: async () => null });
        try {
            const baselineExecCount = getExecutionResourceCounts().activeExecutions;

            // 1. Direct backend execution functions must all block without spawning or reserving slots
            await runBehave(featureUri, 2, configService);
            await runBehaveWithPrompt(featureUri, 2, configService);
            const debugStarted = await debugBehave(featureUri, 2, configService);

            let outputLog = '';
            let diagCode: string | undefined;
            const cts = new vscode.CancellationTokenSource();
            const exitCode = await runBehaveForTestRun(
                featureUri,
                2,
                configService,
                (chunk) => { outputLog += chunk; },
                cts.token,
                undefined,
                undefined,
                (diag) => { diagCode = diag.code; }
            );
            cts.dispose();

            assert.strictEqual(debugStarted, false);
            assert.strictEqual(exitCode, null);
            assert.strictEqual(diagCode, 'ERR_WORKSPACE_UNTRUSTED');
            assert.ok(outputLog.includes('untrusted workspace'));
            assert.strictEqual(executeTaskSpy.called, false);
            assert.strictEqual(startDebugSpy.called, false);
            assert.strictEqual(inputBoxSpy.called, false);
            assert.strictEqual(
                getExecutionResourceCounts().activeExecutions,
                baselineExecCount,
                'Untrusted backend blocks must leave zero stranded reservations'
            );

            // 2. BehaveExecutionAdapter backend methods must also enforce trust directly
            const adapter = createBehaveExecutionAdapter();
            const adapterCts = new vscode.CancellationTokenSource();
            const adapterDiags: string[] = [];
            const runTargetRes = await adapter.runTarget({
                runId: 'r-untrusted',
                targetUri: featureUri,
                targetLine: 2,
                workspaceFolder,
                configService,
                token: adapterCts.token,
                resolveScenario: () => undefined,
                onOutput: () => undefined,
                onEvent: () => undefined,
                onDiagnostic: (d) => { if (d.code) adapterDiags.push(d.code); }
            });
            const debugTargetRes = await adapter.debugTarget!({
                runId: 'r-untrusted',
                targetUri: featureUri,
                targetLine: 2,
                workspaceFolder,
                configService,
                token: adapterCts.token,
                resolveScenario: () => undefined,
                onOutput: () => undefined,
                onEvent: () => undefined,
                onDiagnostic: (d) => { if (d.code) adapterDiags.push(d.code); }
            });
            adapterCts.dispose();

            assert.strictEqual(runTargetRes.abortedBeforeStart, true);
            assert.strictEqual(debugTargetRes.abortedBeforeStart, true);
            assert.deepStrictEqual(adapterDiags, ['ERR_WORKSPACE_UNTRUSTED', 'ERR_WORKSPACE_UNTRUSTED']);

            // 3. SuppressionEngine backend refuses disk & in-memory mutation when untrusted
            const suppressionEngine = new SuppressionEngine(tempDir);
            assert.throws(
                () => suppressionEngine.addSuppression({ ruleId: 'oversized-scenario', reason: 'test' }),
                (err: unknown) => err instanceof WorkspaceTrustRequiredError && err.code === 'ERR_WORKSPACE_UNTRUSTED'
            );
            assert.strictEqual(suppressionEngine.getSuppressedCount(), 0);
            assert.strictEqual(fs.existsSync(path.join(tempDir, '.gherkin-pt-suppressions.json')), false);

            // 4. Startup legacy settings migration skips Workspace target when untrusted (only migrates Global)
            const updateCalls: Array<{ key: string; target: vscode.ConfigurationTarget }> = [];
            const getConfigStub = sandbox.stub(vscode.workspace, 'getConfiguration').returns({
                inspect: () => ({ globalValue: 'poetry run behave', workspaceValue: 'custom-untrusted-cmd' }),
                update: async (key: string, _val: unknown, target: vscode.ConfigurationTarget) => {
                    updateCalls.push({ key, target });
                }
            } as unknown as vscode.WorkspaceConfiguration);
            await migrateLegacyExecutionSettings();
            getConfigStub.restore();
            assert.ok(
                updateCalls.every(c => c.target === vscode.ConfigurationTarget.Global),
                'Migration must never mutate ConfigurationTarget.Workspace in an untrusted workspace'
            );

            // 5. Onboarding checkStepGlobsCoverage withholds Settings/Config write buttons and never writes to disk
            const customStepDir = path.join(tempDir, 'custom_steps');
            fs.mkdirSync(customStepDir, { recursive: true });
            fs.writeFileSync(path.join(tempDir, 'behave.ini'), '[behave]\n', 'utf8');
            fs.writeFileSync(path.join(customStepDir, 'my_steps.py'), "@given('a')\ndef step_a(context):\n    pass\n", 'utf8');

            sandbox.stub(vscode.workspace, 'workspaceFolders').value([workspaceFolder]);
            let offeredButtons: string[] | undefined;
            sandbox.stub(vscode.window, 'showInformationMessage').callsFake((async (msg: string, ...items: string[]) => {
                // Ignore unrelated ambient extension activation toasts (e.g. FirstRunExperience welcome prompt)
                if (!msg.includes('outside stepGlobs')) {
                    return undefined;
                }
                offeredButtons = items;
                // Simulate a forced bypass returning '⚙️ Settings' even though not offered
                return '⚙️ Settings';
            }) as unknown as typeof vscode.window.showInformationMessage);

            const fakeContext = {
                globalState: { get: () => false, update: async () => undefined }
            } as unknown as vscode.ExtensionContext;

            await showOnboardingNotificationIfNeeded(fakeContext, configService);
            await new Promise(resolve => setTimeout(resolve, 20));
            assert.deepStrictEqual(offeredButtons, ['🩺 Diagnostics']);
            assert.strictEqual(fs.existsSync(path.join(tempDir, '.vscode', 'settings.json')), false);
            assert.strictEqual(fs.existsSync(path.join(tempDir, '.gherkin-powertoolsrc.json')), false);
            assert.ok(warnSpy.called);
        } finally {
            diagCollection.dispose();
        }
    });

    test('Direct command invocations block execution, debug, and refactoring in untrusted workspaces and offer Manage Workspace Trust', async () => {
        stubWorkspaceTrust(sandbox, false);

        const callbacks: Record<string, (...args: any[]) => any> = {};
        sandbox.stub(vscode.commands, 'registerCommand').callsFake((id: string, cb: (...args: any[]) => any) => {
            callbacks[id] = cb;
            return { dispose: () => undefined };
        });

        const executeCommandSpy = sandbox.stub(vscode.commands, 'executeCommand').resolves(undefined);
        const warnSpy = sandbox.stub(vscode.window, 'showWarningMessage').resolves('Manage Workspace Trust' as any);
        const executeTaskSpy = sandbox.stub(vscode.tasks, 'executeTask');
        const startDebugSpy = sandbox.stub(vscode.debug, 'startDebugging');

        const diagCollection = vscode.languages.createDiagnosticCollection('trust-cmd-test');
        const configService = new ConfigurationService(diagCollection, { load: async () => null });
        const eventBus = new WorkspaceEventBus();
        const symbolCache = new SymbolCache();

        try {
            registerProductionCommands({
                configService,
                refactoringService: {} as any,
                symbolCache,
                eventBus
            });

            const featureUri = vscode.Uri.file(path.join(tempDir, 'direct.feature'));
            await callbacks['gherkinPowerTools.createStepDefinition']('a step', 'given', featureUri);
            await callbacks['gherkinPowerTools.runFeature'](featureUri);
            await callbacks['gherkinPowerTools.runScenario'](featureUri, 2);
            await callbacks['gherkinPowerTools.runFeatureWithArgs'](featureUri);
            await callbacks['gherkinPowerTools.runScenarioWithArgs'](featureUri, 2);
            const dbgScenario = await callbacks['gherkinPowerTools.debugScenario'](featureUri, 2);
            const dbgFeature = await callbacks['gherkinPowerTools.debugFeature'](featureUri);
            await callbacks['gherkinPowerTools.testExplorerEditAndRun']();
            await callbacks['gherkinPowerTools.refactor.extractStep']();
            await callbacks['gherkinPowerTools.refactor.renameStep']();

            // Wait one microtask turn for the Manage Workspace Trust button handler
            await new Promise(resolve => setImmediate(resolve));

            assert.strictEqual(dbgScenario, false);
            assert.strictEqual(dbgFeature, false);
            assert.strictEqual(executeTaskSpy.called, false);
            assert.strictEqual(startDebugSpy.called, false);
            assert.strictEqual(warnSpy.callCount, 10, 'Every direct mutating/execution command must surface a trust warning');
            assert.ok(
                executeCommandSpy.calledWith('workbench.trust.manage'),
                'Selecting Manage Workspace Trust must invoke workbench.trust.manage'
            );
            assert.strictEqual(
                executeCommandSpy.calledWith('editor.action.rename'),
                false,
                'Direct refactor.renameStep invocation must not trigger editor.action.rename while untrusted'
            );
        } finally {
            diagCollection.dispose();
            eventBus.dispose();
        }
    });

    test('Webview bypass attempts are blocked in untrusted workspaces while read-only webview actions continue working', async () => {
        stubWorkspaceTrust(sandbox, false);

        const featurePath = path.join(tempDir, 'webview.feature');
        fs.writeFileSync(featurePath, 'Feature: Webview\n  Scenario: Check\n    Given ok\n', 'utf8');
        const featureUri = vscode.Uri.file(featurePath);

        const store = new ExecutionResultStore();
        const runId = seedSampleRun(store, featureUri);

        const runner = {
            rerunRun: sandbox.stub().resolves({ executed: true }),
            rerunTargets: sandbox.stub().resolves({ executed: true, resolvedCount: 1, skippedCount: 0 }),
            rerunTarget: sandbox.stub().resolves({ executed: true }),
            debugTarget: sandbox.stub().resolves({ executed: true })
        };

        const warnSpy = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
        const infoSpy = sandbox.stub(vscode.window, 'showInformationMessage').resolves(undefined);
        const controller = new ExecutionInspectorController(store, new SymbolCache(), runner);

        try {
            // 1. Forged/direct Execution Inspector webview execution & debug messages must be rejected
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'rerunRun', runId });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'rerunFailed', runId });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'rerunScenario', runId, scenarioId: 'sc-trust-1' });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'debugScenario', runId, scenarioId: 'sc-trust-1' });

            assert.strictEqual(runner.rerunRun.called, false);
            assert.strictEqual(runner.rerunTargets.called, false);
            assert.strictEqual(runner.rerunTarget.called, false);
            assert.strictEqual(runner.debugTarget.called, false);
            assert.strictEqual(warnSpy.callCount, 4);

            // 2. Read-only Inspector actions (tab switching, markdown export) remain functional
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'selectTab', tab: 'failures' });
            assert.strictEqual(store.getSelection().tab, 'failures');

            // 3. Forged/direct Health Dashboard webview `autoFix` must be blocked while read-only `refresh` works
            const batchCreateSpy = sandbox.stub().resolves(undefined);
            const execCmdSpy = sandbox.stub().resolves(undefined);
            const healthDeps = {
                metrics: {
                    undefinedSteps: [{ text: 'missing', keyword: 'Given', uri: featureUri, line: 3 }]
                } as any,
                symbolCache: new SymbolCache(),
                isPanelActive: () => true,
                batchCreateSteps: batchCreateSpy,
                executeCommand: execCmdSpy
            };

            const autoFixAllowed = await handleHealthDashboardMessage(
                { protocolVersion: 1, command: 'autoFix', ruleId: 'undefined-steps' },
                healthDeps
            );
            const refreshAllowed = await handleHealthDashboardMessage(
                { protocolVersion: 1, command: 'refresh' },
                healthDeps
            );

            assert.strictEqual(autoFixAllowed, false);
            assert.strictEqual(batchCreateSpy.called, false);
            assert.strictEqual(refreshAllowed, true);
            assert.ok(execCmdSpy.calledWith('gherkinPowerTools.showGherkinHealth'));
            assert.strictEqual(infoSpy.called, false);
        } finally {
            controller.dispose();
            store.dispose();
        }
    });

    test('Safe read-only and single-buffer editing features remain functional in untrusted workspaces', async () => {
        stubWorkspaceTrust(sandbox, false);

        const rawFeature = 'Feature:  Untrusted Formatting\nScenario: Missing indent\nGiven something\n';
        const featureUri = vscode.Uri.file(path.join(tempDir, 'readonly.feature'));
        const mockDoc = {
            uri: featureUri,
            version: 1,
            isClosed: false,
            languageId: 'feature',
            getText: () => rawFeature,
            lineCount: 4,
            lineAt: (line: number) => {
                const lines = rawFeature.split('\n');
                const text = lines[line] ?? '';
                return { text, range: new vscode.Range(line, 0, line, text.length) };
            }
        } as unknown as vscode.TextDocument;

        const diagCollection = vscode.languages.createDiagnosticCollection('trust-readonly-test');
        const configService = new ConfigurationService(diagCollection, { load: async () => null });
        try {
            // 1. Formatter works in Restricted Mode
            const formatter = new GherkinFormattingEditProvider(configService);
            const cts = new vscode.CancellationTokenSource();
            const edits = await formatter.provideDocumentFormattingEdits(mockDoc, { insertSpaces: true, tabSize: 4 }, cts.token);
            cts.dispose();
            assert.ok(edits && edits.length > 0, 'Formatting must remain enabled in untrusted workspaces');

            // 2. Single-document safe in-memory Fix All works without disk mutation
            const applyStub = sandbox.stub(vscode.workspace, 'applyEdit').resolves(true);
            const safeDiag = new RuleDiagnostic(
                new vscode.Range(0, 0, 0, 7),
                'Missing colon',
                vscode.DiagnosticSeverity.Error,
                'missing-colon',
                1,
                { replacementText: 'Feature:' }
            );
            const fixRes = await applySafeFixAll(mockDoc, [safeDiag]);
            assert.strictEqual(fixRes.status, 'applied');
            assert.strictEqual(applyStub.calledOnce, true);

            // 3. Read-only suppression evaluation works in Restricted Mode
            fs.writeFileSync(
                path.join(tempDir, '.gherkin-pt-suppressions.json'),
                JSON.stringify([{ ruleId: 'oversized-scenario', uri: '*' }]),
                'utf8'
            );
            const suppressionEngine = new SuppressionEngine(tempDir);
            assert.strictEqual(suppressionEngine.isSuppressed('oversized-scenario', featureUri), true);
        } finally {
            diagCollection.dispose();
        }
    });

    test('Dynamic Workspace Trust transition unlocks restricted project config, Inspector UI state, and backend actions', async () => {
        const trustControl = stubWorkspaceTrust(sandbox, false);
        const trustEmitter = new vscode.EventEmitter<void>();
        sandbox.stub(vscode.workspace, 'onDidGrantWorkspaceTrust').value(trustEmitter.event);

        const featurePath = path.join(tempDir, 'transition.feature');
        fs.writeFileSync(featurePath, 'Feature: Trust\n  Scenario: Unlock\n    Given ok\n', 'utf8');
        const featureUri = vscode.Uri.file(featurePath);
        const workspaceFolder: vscode.WorkspaceFolder = {
            uri: vscode.Uri.file(tempDir),
            name: 'trust-transition',
            index: 0
        };

        // 1. Project configuration withholds behave.execution/additionalArguments while untrusted
        const untrustedMerge = validateAndMergeConfig(
            {
                indentation: { steps: 2 },
                behave: {
                    execution: { executable: '/untrusted/malicious-behave', arguments: ['--evil'] },
                    additionalArguments: ['--tags=@evil']
                }
            },
            undefined,
            { allowExecutionOverrides: false }
        );
        assert.strictEqual(untrustedMerge.errors.length, 0);
        assert.strictEqual(untrustedMerge.config.indentation.steps, 2, 'Safe formatting override remains active');
        assert.strictEqual(untrustedMerge.config.behave.execution.executable, 'behave', 'Untrusted executable override must be withheld');
        assert.deepStrictEqual(untrustedMerge.config.behave.additionalArguments, [], 'Untrusted additionalArguments must be withheld');

        const rawProjectJson = {
            indentation: { steps: 2 },
            behave: {
                execution: { executable: '/trusted/behave', arguments: ['-m', 'behave'] },
                additionalArguments: ['--tags=@smoke']
            }
        };
        const projectCfg: ProjectConfiguration = {
            uri: vscode.Uri.file(path.join(tempDir, '.gherkin-powertoolsrc.json')),
            fileName: '.gherkin-powertoolsrc.json',
            content: JSON.stringify(rawProjectJson),
            parsed: rawProjectJson
        };
        sandbox.stub(vscode.workspace, 'workspaceFolders').value([workspaceFolder]);
        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').returns(workspaceFolder);

        const diagCollection = vscode.languages.createDiagnosticCollection('trust-transition-cfg');
        const configService = new ConfigurationService(diagCollection, {
            load: async () => projectCfg
        });
        await configService.initialize();

        const beforeConfig = configService.getConfiguration(featureUri);
        assert.strictEqual(beforeConfig.indentation.steps, 2);
        assert.strictEqual(beforeConfig.behave.execution.executable, 'behave');
        assert.deepStrictEqual(beforeConfig.behave.additionalArguments, []);

        // 2. Open ExecutionInspector panel observes live trust update on onDidGrantWorkspaceTrust
        const store = new ExecutionResultStore();
        const runId = seedSampleRun(store, featureUri);

        const postedMessages: any[] = [];
        const disposeEmitter = new vscode.EventEmitter<void>();
        const viewStateEmitter = new vscode.EventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>();
        const msgEmitter = new vscode.EventEmitter<any>();
        const mockPanel = {
            visible: true,
            viewColumn: vscode.ViewColumn.One,
            reveal: () => undefined,
            dispose: () => { disposeEmitter.fire(); },
            onDidDispose: disposeEmitter.event,
            onDidChangeViewState: viewStateEmitter.event,
            webview: {
                cspSource: 'vscode-webview:',
                html: '',
                postMessage: async (msg: any) => { postedMessages.push(msg); return true; },
                onDidReceiveMessage: msgEmitter.event
            }
        } as unknown as vscode.WebviewPanel;
        sandbox.stub(vscode.window, 'createWebviewPanel').returns(mockPanel);

        const runner = {
            rerunRun: sandbox.stub().resolves({ executed: true }),
            rerunTargets: sandbox.stub().resolves({ executed: true, resolvedCount: 1, skippedCount: 0 }),
            rerunTarget: sandbox.stub().resolves({ executed: true }),
            debugTarget: sandbox.stub().resolves({ executed: true })
        };
        const controller = new ExecutionInspectorController(store, new SymbolCache(), runner);

        try {
            controller.open({ runId });
            assert.ok(mockPanel.webview.html.includes('"isWorkspaceTrusted":false'));

            // Grant Workspace Trust dynamically
            trustControl.setTrusted(true);
            assert.strictEqual(requireWorkspaceTrust('execution', { notify: false }), true);
            trustEmitter.fire();
            configService.invalidateCache();

            const afterConfig = configService.getConfiguration(featureUri);
            assert.strictEqual(afterConfig.behave.execution.executable, '/trusted/behave');
            assert.deepStrictEqual(afterConfig.behave.additionalArguments, ['--tags=@smoke']);

            const snapshotMsg = postedMessages.find(m => m?.type === 'snapshot');
            assert.ok(snapshotMsg, 'Granting Workspace Trust must push an updated Inspector snapshot');
            assert.strictEqual(snapshotMsg.payload.isWorkspaceTrusted, true);

            // Normal trusted success: rerunScenario and addSuppression now succeed cleanly
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'rerunScenario', runId, scenarioId: 'sc-trust-1' });
            assert.strictEqual(runner.rerunTarget.calledOnce, true);

            const suppressionEngine = new SuppressionEngine(tempDir);
            suppressionEngine.addSuppression({ ruleId: 'oversized-scenario', reason: 'trusted now' });
            assert.strictEqual(suppressionEngine.getSuppressedCount(), 1);
            assert.strictEqual(fs.existsSync(path.join(tempDir, '.gherkin-pt-suppressions.json')), true);
        } finally {
            controller.dispose();
            store.dispose();
            diagCollection.dispose();
            trustEmitter.dispose();
            disposeEmitter.dispose();
            viewStateEmitter.dispose();
            msgEmitter.dispose();
        }
    });

    test('Manage Workspace Trust command IDs and SuppressionEngine.saveAsync enforce trust strictly', async () => {
        stubWorkspaceTrust(sandbox, false);

        // 1. Both Execution Sidebar and Inspector host command allowlist use VS Code's real `workbench.trust.manage` command
        const { CurrentExecutionTreeProvider } = await import('../../executionInspector/sidebarProvider');
        const { ALLOWED_INSPECTOR_HOST_COMMANDS } = await import('../../executionInspector/webview/messageValidation');
        assert.strictEqual(ALLOWED_INSPECTOR_HOST_COMMANDS.openManageTrust, 'workbench.trust.manage');

        const store = new ExecutionResultStore();
        const sidebarProvider = new CurrentExecutionTreeProvider(store);
        try {
            const items = sidebarProvider.getChildren();
            assert.strictEqual(items.length, 1);
            assert.strictEqual(items[0].command?.command, 'workbench.trust.manage');
        } finally {
            sidebarProvider.dispose();
            store.dispose();
        }

        // 2. Direct programmatic SuppressionEngine.saveAsync() must refuse writing in Restricted Mode
        const suppressionEngine = new SuppressionEngine(tempDir);
        await assert.rejects(
            () => suppressionEngine.saveAsync(),
            (err: unknown) => err instanceof WorkspaceTrustRequiredError
        );
        assert.strictEqual(fs.existsSync(path.join(tempDir, '.gherkin-pt-suppressions.json')), false);
    });
});
