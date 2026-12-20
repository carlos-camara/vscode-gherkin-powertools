import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { SymbolCache } from '../../cache';
import { createDefaultCapabilities } from '../../executionInspector/models';
import { ExecutionResultStore } from '../../executionInspector/store';
import { ExecutionInspectorController } from '../../executionInspector/webview/controller';
import {
    ALLOWED_INSPECTOR_HOST_COMMANDS,
    MAX_INSPECTOR_PAYLOAD_BYTES,
    validateInspectorMessage
} from '../../executionInspector/webview/messageValidation';
import {
    handleHealthDashboardMessage,
    isAllowedDashboardSourceUri,
    ProjectHealthMetrics
} from '../../statistics';
import {
    MAX_HEALTH_DASHBOARD_PAYLOAD_BYTES,
    validateHealthDashboardMessage
} from '../../webview/healthDashboardMessaging';
import { isAllowedOpenFileUri } from '../../webview/security';

function makeMetrics(featureUri: vscode.Uri, undefinedSteps: any[] = []): ProjectHealthMetrics {
    return {
        totalFiles: 1,
        totalFeatures: 1,
        totalScenarios: 1,
        totalBackgrounds: 0,
        totalSteps: 2,
        totalTags: 1,
        averageScenarioLength: 2,
        averageBackgroundLength: 0,
        largestFeatures: [{ uri: featureUri.toString(), name: 'Valid Feature', size: 2 }],
        largestScenarios: [{ uri: featureUri.toString(), line: 3, name: 'Valid Scenario', size: 2 }],
        undefinedSteps,
        tagFrequencies: [{ name: '@smoke', count: 1, files: [featureUri.toString()] }],
        stepAnalysis: { totalStepDefs: 1, unusedSteps: [], duplicatedSteps: [], ambiguousSteps: [] },
        parseErrors: [],
        scores: {
            complexity: 10,
            maintainability: 95,
            health: 92,
            maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
            complexityPenalties: { scenarioLength: 2, largestScenario: 2, backgroundLength: 0, largestFeature: 1 }
        }
    };
}

function seedRunWithSteps(store: ExecutionResultStore, workspaceDir: string, featureUri: vscode.Uri): string {
    const runId = 'sec003-r1';
    const scenarioId = `${featureUri.toString()}#scenario:3`;
    const now = Date.now();
    store.applyEvent({
        type: 'run_started',
        runId,
        name: 'SEC-003 Run',
        mode: 'run',
        workspaceId: vscode.Uri.file(workspaceDir).toString(),
        framework: 'Behave',
        totalSelected: 1,
        timestamp: now - 500,
        capabilities: createDefaultCapabilities({ debugging: true, sourceNavigation: true, outlineExampleGranularity: true })
    });
    store.applyEvent({
        type: 'scenario_started',
        runId,
        scenarioId,
        scenarioName: 'Login',
        featureId: featureUri.toString(),
        featureName: 'Auth',
        featureUri: featureUri.toString(),
        line: 3,
        timestamp: now - 400
    });
    store.applyEvent({
        type: 'step_started',
        runId,
        scenarioId,
        stepId: `${scenarioId}#step:0`,
        keyword: 'Given',
        text: 'a valid user',
        timestamp: now - 350
    });
    store.applyEvent({
        type: 'step_finished',
        runId,
        scenarioId,
        stepId: `${scenarioId}#step:0`,
        text: 'a valid user',
        status: 'passed',
        durationMs: 20,
        timingSource: 'framework',
        endTime: now - 330
    });
    store.applyEvent({
        type: 'scenario_finished',
        runId,
        scenarioId,
        status: 'passed',
        durationMs: 50,
        timingSource: 'framework',
        endTime: now - 200
    });
    store.applyEvent({ type: 'run_finished', runId, status: 'passed', timestamp: now });
    store.selectRun(runId);
    return runId;
}

suite('SEC-003: Webview Message & Command Validation Suite', () => {
    let sandbox: sinon.SinonSandbox;
    let tempDir: string;

    setup(() => {
        sandbox = sinon.createSandbox();
        tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-sec003-'));
    });

    teardown(() => {
        sandbox.restore();
        fs.rmSync(tempDir, { recursive: true, force: true });
    });

    test('Normal success: valid Inspector and Health Dashboard messages execute allowlisted actions cleanly', async () => {
        const featurePath = path.join(tempDir, 'auth.feature');
        fs.writeFileSync(featurePath, 'Feature: Auth\n  Scenario: Login\n    Given a valid user\n', 'utf8');
        const featureUri = vscode.Uri.file(featurePath);
        const wsFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(tempDir), name: 'ws', index: 0 };

        const store = new ExecutionResultStore();
        const runId = seedRunWithSteps(store, tempDir, featureUri);
        const scenarioId = `${featureUri.toString()}#scenario:3`;
        const stepId = `${scenarioId}#step:0`;

        const rerunCalls: Array<{ uri: string; line?: number }> = [];
        const runner = {
            rerunRun: sandbox.stub().resolves({ executed: true }),
            rerunTargets: sandbox.stub().resolves({ executed: true, resolvedCount: 1, skippedCount: 0 }),
            rerunTarget: async (uri: vscode.Uri, line?: number) => {
                rerunCalls.push({ uri: uri.toString(), line });
                return { executed: true };
            },
            debugTarget: sandbox.stub().resolves({ executed: true })
        };
        const execCmdSpy = sandbox.stub(vscode.commands, 'executeCommand').resolves(undefined);
        const controller = new ExecutionInspectorController(store, new SymbolCache(), runner);

        try {
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'selectScenario', scenarioId, tab: 'timeline', stepId });
            assert.strictEqual(store.getSelection().tab, 'timeline');
            assert.strictEqual(store.getSelection().scenarioId, scenarioId);
            assert.strictEqual(store.getSelection().stepId, stepId);

            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'openTestingView' });
            assert.ok(execCmdSpy.calledOnceWithExactly(ALLOWED_INSPECTOR_HOST_COMMANDS.openTestingView));

            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'rerunScenario', runId, scenarioId });
            assert.strictEqual(rerunCalls.length, 1);
            assert.strictEqual(rerunCalls[0].uri, featureUri.toString());
            assert.strictEqual(rerunCalls[0].line, 3);

            // Health Dashboard valid workspace-scoped openFile and uri-scoped autoFix
            const createdBatches: Array<{ count: number; scopeUri?: string }> = [];
            const metrics = makeMetrics(featureUri, [
                { uri: featureUri, line: 3, text: 'a valid user', keyword: 'Given' }
            ]);
            assert.strictEqual(isAllowedDashboardSourceUri(featureUri, metrics, [wsFolder]), true);

            let openedUri = '';
            const openOk = await handleHealthDashboardMessage(
                { protocolVersion: 1, command: 'openFile', uri: featureUri.toString(), line: 3 },
                {
                    metrics,
                    symbolCache: new SymbolCache(),
                    isPanelActive: () => true,
                    enforceSourceScope: true,
                    workspaceFolders: [wsFolder],
                    openFile: async (uri) => { openedUri = uri.toString(); }
                }
            );
            assert.strictEqual(openOk, true);
            assert.strictEqual(openedUri, featureUri.toString());

            const fixOk = await handleHealthDashboardMessage(
                { protocolVersion: 1, command: 'autoFix', ruleId: 'undefined-steps', uri: featureUri.toString() },
                {
                    metrics,
                    symbolCache: new SymbolCache(),
                    isPanelActive: () => true,
                    isWorkspaceTrusted: () => true,
                    batchCreateSteps: async (steps, docUri) => {
                        createdBatches.push({ count: steps.length, scopeUri: docUri?.toString() });
                        return undefined;
                    }
                }
            );
            assert.strictEqual(fixOk, true);
            assert.deepStrictEqual(createdBatches, [{ count: 1, scopeUri: featureUri.toString() }]);
        } finally {
            controller.dispose();
            store.dispose();
        }
    });

    test('Arbitrary commands and prototype-key names are rejected with zero side effects', async () => {
        const store = new ExecutionResultStore();
        const execCmdSpy = sandbox.stub(vscode.commands, 'executeCommand').resolves(undefined);
        const runner = {
            rerunRun: sandbox.stub().resolves({ executed: true }),
            rerunTargets: sandbox.stub().resolves({ executed: true, resolvedCount: 0, skippedCount: 0 }),
            rerunTarget: sandbox.stub().resolves({ executed: true }),
            debugTarget: sandbox.stub().resolves({ executed: true })
        };
        const controller = new ExecutionInspectorController(store, new SymbolCache(), runner);

        try {
            const arbitraryInspectorMessages: unknown[] = [
                { protocolVersion: 1, type: 'executeCommand', command: 'workbench.action.terminal.new' },
                { protocolVersion: 1, type: 'workbench.action.terminal.new' },
                { protocolVersion: 1, type: 'toString' },
                { protocolVersion: 1, type: 'constructor' },
                { protocolVersion: 1, type: '__proto__' },
                { protocolVersion: 1, type: 'openTestingView', command: 'workbench.action.tasks.runTask' }
            ];
            for (const msg of arbitraryInspectorMessages) {
                assert.strictEqual(validateInspectorMessage(msg), undefined);
                await controller.handleWebviewMessage(msg);
            }

            const dashExecSpy = sandbox.stub().resolves(undefined);
            const dashFixSpy = sandbox.stub().resolves(undefined);
            const dashDeps = {
                metrics: makeMetrics(vscode.Uri.file(path.join(tempDir, 'a.feature'))),
                symbolCache: new SymbolCache(),
                isPanelActive: () => true,
                isWorkspaceTrusted: () => true,
                executeCommand: dashExecSpy,
                batchCreateSteps: dashFixSpy
            };

            const arbitraryDashboardMessages: unknown[] = [
                { protocolVersion: 1, command: 'workbench.action.terminal.new' },
                { protocolVersion: 1, command: 'vscode.open', uri: 'https://evil.example' },
                { protocolVersion: 1, command: 'toString' },
                { protocolVersion: 1, command: 'autoFix', ruleId: 'execute-shell' },
                { protocolVersion: 1, command: 'refresh', cmd: 'workbench.action.terminal.new' }
            ];
            for (const msg of arbitraryDashboardMessages) {
                const handled = await handleHealthDashboardMessage(msg, dashDeps);
                assert.strictEqual(handled, false);
            }

            assert.strictEqual(execCmdSpy.called, false);
            assert.strictEqual(dashExecSpy.called, false);
            assert.strictEqual(dashFixSpy.called, false);
            assert.strictEqual(runner.rerunTarget.called, false);
        } finally {
            controller.dispose();
            store.dispose();
        }
    });

    test('Invalid URIs, schemeless strings, path traversal, and out-of-workspace targets are blocked', async () => {
        const invalidUris = [
            '',
            '   ',
            'not-a-uri',
            '/etc/passwd',
            'C:\\Windows\\System32\\drivers\\etc\\hosts',
            'file://',
            'file:///',
            'file:///ws/../../etc/passwd',
            'file:///ws/%2e%2e/secret.feature',
            'file:///ws/.%2e/secret.feature',
            'file:///ws/a\x00.feature',
            `file:///ws/${'a'.repeat(2100)}.feature`,
            'javascript:alert(1)',
            'command:workbench.action.files.saveAll',
            'https://evil.example/a.feature',
            'http://localhost:8000/a.feature',
            'data:text/plain,hello'
        ];

        for (const badUri of invalidUris) {
            assert.strictEqual(isAllowedOpenFileUri(badUri), undefined, `isAllowedOpenFileUri must reject "${badUri}"`);
            assert.strictEqual(
                validateInspectorMessage({ protocolVersion: 1, type: 'openSource', uri: badUri, line: 1 }),
                undefined
            );
            assert.strictEqual(
                validateHealthDashboardMessage(
                    { protocolVersion: 1, command: 'openFile', uri: badUri, line: 1 },
                    { validateUri: (raw) => isAllowedOpenFileUri(raw)?.toString() }
                ),
                undefined
            );
        }

        // Out-of-workspace file URI on Health Dashboard must be rejected without probing or opening
        const wsFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(tempDir), name: 'ws', index: 0 };
        const insideUri = vscode.Uri.file(path.join(tempDir, 'inside.feature'));
        const outsideUri = vscode.Uri.file(path.join(os.tmpdir(), 'outside-secret-file.txt'));
        const metrics = makeMetrics(insideUri);

        assert.strictEqual(isAllowedDashboardSourceUri(outsideUri, metrics, [wsFolder]), false);
        assert.strictEqual(isAllowedDashboardSourceUri(insideUri, metrics, [wsFolder]), true);

        const openDocSpy = sandbox.stub(vscode.workspace, 'openTextDocument');
        const warnSpy = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
        const probeSpy = sandbox.stub().resolves({ exists: true, isStale: false });

        const blocked = await handleHealthDashboardMessage(
            { protocolVersion: 1, command: 'openFile', uri: outsideUri.toString(), line: 1 },
            {
                metrics,
                symbolCache: new SymbolCache(),
                isPanelActive: () => true,
                workspaceFolders: [wsFolder],
                probeTarget: probeSpy
            }
        );

        assert.strictEqual(blocked, false);
        assert.strictEqual(probeSpy.called, false, 'Out-of-workspace openFile must reject before probing disk');
        assert.strictEqual(openDocSpy.called, false, 'Out-of-workspace openFile must never open document');
        assert.ok(warnSpy.calledOnce);
    });

    test('Stale run, scenario, step IDs, and malformed autoFix scopes leave state consistent with zero broadening', async () => {
        const featurePath = path.join(tempDir, 'stale.feature');
        fs.writeFileSync(featurePath, 'Feature: Stale\n  Scenario: Login\n    Given a valid user\n', 'utf8');
        const featureUri = vscode.Uri.file(featurePath);

        const store = new ExecutionResultStore();
        const runId = seedRunWithSteps(store, tempDir, featureUri);
        const validScenarioId = `${featureUri.toString()}#scenario:3`;
        const validStepId = `${validScenarioId}#step:0`;

        const runner = {
            rerunRun: sandbox.stub().resolves({ executed: true }),
            rerunTargets: sandbox.stub().resolves({ executed: true, resolvedCount: 0, skippedCount: 0 }),
            rerunTarget: sandbox.stub().resolves({ executed: true }),
            debugTarget: sandbox.stub().resolves({ executed: true })
        };
        const warnSpy = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
        const errorSpy = sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);
        const controller = new ExecutionInspectorController(store, new SymbolCache(), runner);

        try {
            // Establish known valid selection first
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'selectScenario',
                scenarioId: validScenarioId,
                tab: 'timeline',
                stepId: validStepId
            });
            const beforeSel = { ...store.getSelection() };

            // Stale scenarioId on selectScenario and selectTab must NOT mutate tab, scenarioId, or stepId
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'selectScenario',
                scenarioId: 'stale-nonexistent-scenario',
                tab: 'failures'
            });
            await controller.handleWebviewMessage({
                protocolVersion: 1,
                type: 'selectTab',
                tab: 'failures',
                scenarioId: 'stale-nonexistent-scenario'
            });
            assert.deepStrictEqual(store.getSelection(), beforeSel, 'Stale scenarioId must leave selection completely unchanged');

            // Stale runId on execution/debug/export/step resolution produces zero runner calls
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'rerunRun', runId: 'evicted-run' });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'rerunFailed', runId: 'evicted-run' });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'rerunScenario', runId: 'evicted-run', scenarioId: validScenarioId });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'debugScenario', runId: 'evicted-run', scenarioId: validScenarioId });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'exportMarkdown', runId: 'evicted-run' });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'openStepImplementation', runId: 'evicted-run', scenarioId: validScenarioId, stepId: validStepId });

            assert.strictEqual(runner.rerunRun.called, false);
            assert.strictEqual(runner.rerunTargets.called, false);
            assert.strictEqual(runner.rerunTarget.called, false);
            assert.strictEqual(runner.debugTarget.called, false);
            assert.ok(warnSpy.called);

            // Health Dashboard autoFix with unknown uri (even without line) or line without uri must NOT broaden
            const batchSpy = sandbox.stub().resolves(undefined);
            const metrics = makeMetrics(featureUri, [
                { uri: featureUri, line: 3, text: 'a valid user', keyword: 'Given' }
            ]);
            const dashDeps = {
                metrics,
                symbolCache: new SymbolCache(),
                isPanelActive: () => true,
                isWorkspaceTrusted: () => true,
                batchCreateSteps: batchSpy
            };

            const unknownUriFix = await handleHealthDashboardMessage(
                { protocolVersion: 1, command: 'autoFix', ruleId: 'undefined-steps', uri: vscode.Uri.file(path.join(tempDir, 'other.feature')).toString() },
                dashDeps
            );
            const lineOnlyFix = await handleHealthDashboardMessage(
                { protocolVersion: 1, command: 'autoFix', ruleId: 'undefined-steps', line: 3 },
                dashDeps
            );

            assert.strictEqual(unknownUriFix, false);
            assert.strictEqual(lineOnlyFix, false);
            assert.strictEqual(batchSpy.called, false, 'Scoped autoFix with missing target must never broaden to all steps');
            assert.ok(errorSpy.calledOnce);
            assert.strictEqual(store.getSelection().runId, runId);
        } finally {
            controller.dispose();
            store.dispose();
        }
    });

    test('Wrong types, oversized payloads, and untrusted workspaces are rejected server-side', async () => {
        const wrongTypeInspectorPayloads: unknown[] = [
            { protocolVersion: 1, type: 'selectRun', runId: 12345 },
            { protocolVersion: 1, type: 'toggleOutput', showOutput: 'true' },
            { protocolVersion: 1, type: 'openSource', uri: 'file:///ws/a.feature', line: '10' },
            { protocolVersion: 1, type: 'copyText', text: { nested: true } },
            { protocolVersion: 1, type: 'syncUiState', uiState: ['not', 'record'] },
            { protocolVersion: 1, type: 'copyText', text: 'a'.repeat(MAX_INSPECTOR_PAYLOAD_BYTES + 100) }
        ];
        for (const bad of wrongTypeInspectorPayloads) {
            assert.strictEqual(validateInspectorMessage(bad), undefined);
        }

        const validateUri = (raw: string) => isAllowedOpenFileUri(raw)?.toString();
        const wrongTypeDashboardPayloads: unknown[] = [
            { protocolVersion: 1, command: 'openFile', uri: 123, line: 1 },
            { protocolVersion: 1, command: 'openFile', uri: 'file:///ws/a.feature', line: '5' },
            { protocolVersion: 1, command: 'autoFix', ruleId: null },
            { protocolVersion: 1, command: 'openFile', uri: `file:///ws/${'b'.repeat(MAX_HEALTH_DASHBOARD_PAYLOAD_BYTES)}` }
        ];
        for (const bad of wrongTypeDashboardPayloads) {
            assert.strictEqual(validateHealthDashboardMessage(bad, { validateUri }), undefined);
        }

        // Server-side Workspace Trust enforcement on valid payloads
        sandbox.stub(vscode.workspace, 'isTrusted').value(false);
        sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);

        const featurePath = path.join(tempDir, 'trust.feature');
        fs.writeFileSync(featurePath, 'Feature: Trust\n  Scenario: Check\n    Given step\n', 'utf8');
        const featureUri = vscode.Uri.file(featurePath);

        const store = new ExecutionResultStore();
        const runId = seedRunWithSteps(store, tempDir, featureUri);
        const scenarioId = `${featureUri.toString()}#scenario:3`;
        const runner = {
            rerunRun: sandbox.stub().resolves({ executed: true }),
            rerunTargets: sandbox.stub().resolves({ executed: true, resolvedCount: 0, skippedCount: 0 }),
            rerunTarget: sandbox.stub().resolves({ executed: true }),
            debugTarget: sandbox.stub().resolves({ executed: true })
        };
        const controller = new ExecutionInspectorController(store, new SymbolCache(), runner);

        try {
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'rerunScenario', runId, scenarioId });
            await controller.handleWebviewMessage({ protocolVersion: 1, type: 'debugScenario', runId, scenarioId });
            assert.strictEqual(runner.rerunTarget.called, false);
            assert.strictEqual(runner.debugTarget.called, false);

            const batchSpy = sandbox.stub().resolves(undefined);
            const fixRes = await handleHealthDashboardMessage(
                { protocolVersion: 1, command: 'autoFix', ruleId: 'undefined-steps' },
                {
                    metrics: makeMetrics(featureUri, [{ uri: featureUri, line: 3, text: 'step', keyword: 'Given' }]),
                    symbolCache: new SymbolCache(),
                    isPanelActive: () => true,
                    batchCreateSteps: batchSpy
                }
            );
            assert.strictEqual(fixRes, false);
            assert.strictEqual(batchSpy.called, false);
        } finally {
            controller.dispose();
            store.dispose();
        }
    });
});
