import * as assert from 'assert';
import * as fs from 'fs';
import * as moduleApi from 'module';
import * as path from 'path';
import * as vm from 'vm';
import * as vscode from 'vscode';
import { SymbolCache } from '../../cache';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { GherkinExecutionSidebar } from '../../executionInspector/sidebarProvider';
import { ExecutionResultStore } from '../../executionInspector/store';
import { ExecutionInspectorController } from '../../executionInspector/webview/controller';
import { ExecutionTargetRunner } from '../../executionInspector/webview/types';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { getExecutionInspectorHtml } from '../../executionInspector/webview/htmlTemplate';
import { INSPECTOR_PERSISTED_STATE_KEY } from '../../webview/statePersistence';

function parseSemverCore(raw: string): [number, number, number] {
    const match = String(raw).match(/(\d+)\.(\d+)\.(\d+)/);
    assert.ok(match, `Expected semver version string, received: "${raw}"`);
    return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(a: [number, number, number], b: [number, number, number]): number {
    for (let i = 0; i < 3; i++) {
        if (a[i] !== b[i]) {
            return a[i] - b[i];
        }
    }
    return 0;
}

function createCleanMemoryMemento(): vscode.Memento {
    const map = new Map<string, unknown>();
    return {
        keys: () => Array.from(map.keys()),
        get: <T>(key: string, defaultValue?: T): T => (map.has(key) ? (map.get(key) as T) : (defaultValue as T)),
        update: async (key: string, value: unknown): Promise<void> => {
            if (value === undefined) {
                map.delete(key);
            } else {
                map.set(key, value);
            }
        }
    };
}

function createNoopRunner(): ExecutionTargetRunner {
    return {
        rerunTarget: async () => ({ executed: true }),
        debugTarget: async () => ({ executed: true })
    };
}

suite('Minimum Supported VS Code Compatibility Suite', () => {
    const repoRoot = path.resolve(__dirname, '../../..');
    const pkgPath = path.join(repoRoot, 'package.json');
    const esbuildPath = path.join(repoRoot, 'esbuild.js');
    const vscodeTestConfigPath = path.join(repoRoot, '.vscode-test.js');
    const extensionBundlePath = path.join(repoRoot, 'dist', 'extension.js');
    const cliBundlePath = path.join(repoRoot, 'dist', 'cli.js');

    const origShowInfo = vscode.window.showInformationMessage;
    const origShowWarn = vscode.window.showWarningMessage;

    teardown(() => {
        (vscode.window as unknown as { showInformationMessage: typeof origShowInfo }).showInformationMessage = origShowInfo;
        (vscode.window as unknown as { showWarningMessage: typeof origShowWarn }).showWarningMessage = origShowWarn;
    });

    test('Manifest engines.vscode, @types/vscode, .vscode-test.js, esbuild targets, and running host version align on declared minimum', () => {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const esbuildSource = fs.readFileSync(esbuildPath, 'utf8');
        const testConfigSource = fs.readFileSync(vscodeTestConfigPath, 'utf8');

        const declaredMin = pkg.engines?.vscode;
        const typesVersion = pkg.devDependencies?.['@types/vscode'];
        assert.strictEqual(declaredMin, '^1.93.0', 'Declared minimum engines.vscode must remain ^1.93.0');
        assert.strictEqual(typesVersion, '~1.93.0', '@types/vscode must match declared minimum 1.93.0');
        assert.strictEqual(pkg.enabledApiProposals, undefined, 'Extension must not depend on VS Code proposed APIs');

        // .vscode-test.js pins unitTests, e2eTests, and pythonBddMatrixTests to exact minimum 1.93.0
        const pinnedMatches = testConfigSource.match(/version:\s*['"]1\.93\.0['"]/g) ?? [];
        assert.ok(
            pinnedMatches.length >= 3,
            `Expected unitTests, e2eTests, and pythonBddMatrixTests to run against declared minimum VS Code 1.93.0 (found ${pinnedMatches.length})`
        );

        // esbuild.js pins explicit Node runtime targets compatible with VS Code 1.93.0 (Node 20) and CLI (>=18)
        assert.ok(esbuildSource.includes("target: 'node20'"), 'Extension bundle must target node20 for VS Code 1.93.0 Extension Host');
        assert.ok(esbuildSource.includes("target: 'node18'"), 'CLI bundle must target node18 to honor engines.node >= 18.0.0');

        // Verify live Extension Host version satisfies engines.vscode minimum
        const minSemver = parseSemverCore(declaredMin);
        const hostSemver = parseSemverCore(vscode.version);
        assert.ok(
            compareSemver(hostSemver, minSemver) >= 0,
            `Running VS Code ${vscode.version} must be >= declared minimum ${declaredMin}`
        );

        const nodeMajor = Number(process.versions.node.split('.')[0]);
        assert.ok(nodeMajor >= 20, `VS Code 1.93.0 Extension Host Node runtime must be >= 20, got ${process.versions.node}`);

        // Verify core VS Code 1.93.0 APIs relied upon by the extension exist at runtime
        assert.strictEqual(typeof vscode.tests.createTestController, 'function');
        assert.strictEqual(typeof vscode.window.createTreeView, 'function');
        assert.strictEqual(typeof vscode.window.createWebviewPanel, 'function');
        assert.strictEqual(typeof vscode.workspace.onDidGrantWorkspaceTrust, 'function');
        assert.strictEqual(typeof vscode.languages.registerInlayHintsProvider, 'function');
        assert.strictEqual(typeof vscode.languages.registerOnTypeFormattingEditProvider, 'function');
        assert.strictEqual(typeof vscode.languages.registerRenameProvider, 'function');
    });

    test('Bundled extension and CLI outputs parse cleanly on the minimum Extension Host runtime with zero unbundled third-party requires', () => {
        assert.ok(fs.existsSync(extensionBundlePath), 'dist/extension.js must exist before compatibility audit');
        assert.ok(fs.existsSync(cliBundlePath), 'dist/cli.js must exist before compatibility audit');

        const extCode = fs.readFileSync(extensionBundlePath, 'utf8');
        const cliCode = fs.readFileSync(cliBundlePath, 'utf8');

        // Compile via V8 vm.Script on the actual VS Code 1.93.0 Node runtime to prove syntax compatibility
        assert.doesNotThrow(() => new vm.Script(extCode, { filename: 'dist/extension.js' }));
        assert.doesNotThrow(() => new vm.Script(cliCode, { filename: 'dist/cli.js' }));

        const builtins = new Set(moduleApi.builtinModules.flatMap(m => [m, `node:${m}`]));
        const requirePattern = /\brequire\((['"])([^'"]+)\1\)/g;

        const unexpectedExtRequires: string[] = [];
        let match: RegExpExecArray | null;
        while ((match = requirePattern.exec(extCode)) !== null) {
            const target = match[2];
            if (target !== 'vscode' && !builtins.has(target)) {
                unexpectedExtRequires.push(target);
            }
        }
        assert.deepStrictEqual(
            unexpectedExtRequires,
            [],
            `dist/extension.js must not require unbundled packages: ${unexpectedExtRequires.join(', ')}`
        );

        const unexpectedCliRequires: string[] = [];
        requirePattern.lastIndex = 0;
        while ((match = requirePattern.exec(cliCode)) !== null) {
            const target = match[2];
            if (!builtins.has(target)) {
                unexpectedCliRequires.push(target);
            }
        }
        assert.deepStrictEqual(
            unexpectedCliRequires,
            [],
            `dist/cli.js must not require vscode or unbundled packages: ${unexpectedCliRequires.join(', ')}`
        );
    });

    test('Clean install & activation: extension activates cleanly on minimum VS Code and registers all contributed commands', async () => {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const extensionId = `${pkg.publisher}.${pkg.name}`;
        const ext = vscode.extensions.getExtension(extensionId);
        assert.ok(ext, `Development extension "${extensionId}" must be discovered by VS Code ${vscode.version}`);
        assert.strictEqual(ext.packageJSON.main, './dist/extension.js');
        assert.deepStrictEqual(ext.packageJSON.activationEvents, ['onLanguage:feature']);

        // Activate cleanly (idempotent if already active from earlier suite)
        await ext.activate();
        assert.strictEqual(ext.isActive, true, 'Extension must activate cleanly without error on minimum VS Code');

        // Verify every contributed command is registered in VS Code
        const registered = new Set(await vscode.commands.getCommands(true));
        const contributedCommands: Array<{ command: string }> = pkg.contributes?.commands ?? [];
        assert.ok(contributedCommands.length > 0, 'Manifest must declare contributed commands');

        const missingCommands = contributedCommands
            .map(c => c.command)
            .filter(cmd => !registered.has(cmd));
        assert.deepStrictEqual(
            missingCommands,
            [],
            `All contributed commands must be registered on VS Code ${vscode.version}: missing ${missingCommands.join(', ')}`
        );
    });

    test('Normal success case & Inspector run: native Testing controller, Execution sidebar, and real WebviewPanel work end-to-end on minimum VS Code', async () => {
        const store = new ExecutionResultStore();
        const symCache = new SymbolCache();
        const cleanState = createCleanMemoryMemento();
        const sidebar = new GherkinExecutionSidebar(store);
        const controller = new ExecutionInspectorController(store, symCache, createNoopRunner(), 25, sidebar, cleanState);
        const testController = vscode.tests.createTestController(
            'gherkinMinVscodeCompatProbe',
            'Gherkin Minimum VS Code Compatibility Probe'
        );

        try {
            // Native Testing API smoke check on VS Code 1.93.0
            const sampleUri = vscode.Uri.file(path.join(repoRoot, 'features', 'compat_probe.feature'));
            const item = testController.createTestItem('compat-item-1', 'Compat Scenario', sampleUri);
            testController.items.add(item);
            assert.strictEqual(testController.items.size, 1);

            // Populate a realistic run with passing, failing, and Scenario Outline results
            const runId = 'min-vscode-compat-run-1';
            const baseTs = 1700070000000;
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Minimum VS Code 1.93.0 Inspector Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: vscode.Uri.file(repoRoot).toString(),
                workspaceName: 'vscode-gherkin-powertools',
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 2,
                timestamp: baseTs
            });

            const passId = `${sampleUri.toString()}#sc:1`;
            store.applyEvent({
                type: 'scenario_started',
                runId,
                scenarioId: passId,
                testItemId: passId,
                featureId: `${sampleUri.toString()}#feature`,
                featureName: 'Compatibility Probe',
                featureUri: sampleUri.toString(),
                scenarioName: 'Clean install scenario passes',
                isOutlineExample: false,
                line: 3,
                timestamp: baseTs + 10
            });
            store.applyEvent({
                type: 'step_finished',
                runId,
                scenarioId: passId,
                stepId: `${passId}#st:0`,
                index: 0,
                keyword: 'Given',
                text: 'VS Code 1.93.0 Extension Host is active',
                status: 'passed',
                durationMs: 8,
                timingSource: 'framework'
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId,
                scenarioId: passId,
                status: 'passed',
                durationMs: 8,
                endTime: baseTs + 18
            });

            const failId = `${sampleUri.toString()}#sc:2`;
            store.applyEvent({
                type: 'scenario_started',
                runId,
                scenarioId: failId,
                testItemId: failId,
                featureId: `${sampleUri.toString()}#feature`,
                featureName: 'Compatibility Probe',
                featureUri: sampleUri.toString(),
                scenarioName: 'Failure diagnostic renders cleanly',
                isOutlineExample: false,
                line: 8,
                timestamp: baseTs + 20
            });
            store.applyEvent({
                type: 'step_finished',
                runId,
                scenarioId: failId,
                stepId: `${failId}#st:0`,
                index: 0,
                keyword: 'Then',
                text: 'assertion matches expected value',
                status: 'failed',
                durationMs: 5,
                timingSource: 'framework',
                error: { message: 'AssertionError: expected 200 got 500', exceptionType: 'AssertionError' }
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId,
                scenarioId: failId,
                status: 'failed',
                durationMs: 5,
                endTime: baseTs + 25
            });
            store.applyEvent({ type: 'run_finished', runId, timestamp: baseTs + 30 });

            // Open real Execution Inspector WebviewPanel on VS Code 1.93.0
            controller.open({ runId, tab: 'overview' });
            assert.strictEqual(controller.isOpen(), true, 'Real WebviewPanel must open cleanly on VS Code 1.93.0');

            const snap = buildInspectorSnapshot(store);
            assert.strictEqual(snap.selectedRun?.id, runId);
            assert.strictEqual(snap.selectedRun?.status, 'failed');
            assert.strictEqual(snap.selectedRun?.counts.total, 2);
            assert.strictEqual(snap.selectedRun?.counts.passed, 1);
            assert.strictEqual(snap.selectedRun?.counts.failed, 1);

            const html = getExecutionInspectorHtml({
                nonce: 'a1b2c3d4e5f6a1b2c3d4e5f6',
                cspSource: 'vscode-webview://compat-test',
                initialSnapshot: snap
            });
            assert.ok(html.includes('Content-Security-Policy'));
            assert.ok(html.includes('Minimum VS Code 1.93.0 Inspector Run'));

            // Clean disposal leaves zero leaked resources
            controller.dispose();
            const lifecycle = controller.getLifecycleResourceCounts();
            assert.strictEqual(lifecycle.disposed, true);
            assert.strictEqual(lifecycle.isOpen, false);
            assert.strictEqual(lifecycle.hasUpdateTimer, false);
            assert.strictEqual(lifecycle.panelDisposables, 0);
        } finally {
            testController.dispose();
            controller.dispose();
            sidebar.dispose();
            symCache.dispose();
            store.dispose();
        }
    });

    test('Failure paths: corrupted clean-install state, missing run open, invalid webview message, and process error leave consistent state', async () => {
        (vscode.window as unknown as { showInformationMessage: () => Promise<undefined> }).showInformationMessage = async () => undefined;
        (vscode.window as unknown as { showWarningMessage: () => Promise<undefined> }).showWarningMessage = async () => undefined;

        const store = new ExecutionResultStore();
        const symCache = new SymbolCache();
        const corruptState = createCleanMemoryMemento();
        await corruptState.update(INSPECTOR_PERSISTED_STATE_KEY, {
            version: 999,
            workspaceSignature: 'stale-signature',
            tab: 'nonexistent-tab',
            showOutput: 'invalid-bool',
            uiPreferences: { mapViewMode: 'corrupted' }
        });

        const controller = new ExecutionInspectorController(store, symCache, createNoopRunner(), 25, undefined, corruptState);
        try {
            // Corrupted persisted state falls back to safe defaults without throwing
            assert.strictEqual(store.getSelection().tab, 'overview');
            assert.strictEqual(store.getSelection().showOutput, false);

            // Opening an evicted/nonexistent runId recovers safely without throwing
            assert.doesNotThrow(() => controller.open({ runId: 'does-not-exist', tab: 'failures' }));
            assert.strictEqual(controller.isOpen(), true);

            // Malformed or unauthorized webview message is rejected with zero side effects
            await controller.handleWebviewMessage({ type: 'executeArbitraryCommand', command: 'workbench.action.quit' });
            await controller.handleWebviewMessage(null);
            await controller.handleWebviewMessage({ type: 'selectTab', tab: 'invalid_tab' });

            // Process crash during active run finalizes cleanly with zero stranded active items
            const errRunId = 'compat-fail-run';
            store.applyEvent({
                type: 'run_started',
                runId: errRunId,
                name: 'Process Error Compatibility Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: vscode.Uri.file(repoRoot).toString(),
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1700071000000
            });
            store.applyEvent({
                type: 'scenario_started',
                runId: errRunId,
                scenarioId: `${errRunId}#sc:1`,
                testItemId: `${errRunId}#sc:1`,
                featureId: 'file:///compat/fail.feature#feature',
                featureName: 'Fail Feature',
                featureUri: 'file:///compat/fail.feature',
                scenarioName: 'Interrupted scenario',
                isOutlineExample: false,
                timestamp: 1700071000010
            });
            store.applyEvent({
                type: 'run_errored',
                runId: errRunId,
                timestamp: 1700071000050,
                error: { message: 'ENOENT: behave executable not found', isHookOrProcessError: true }
            });

            const failedRun = store.getRun(errRunId)!;
            assert.strictEqual(failedRun.status, 'errored');
            assert.strictEqual(failedRun.scenarios[0].status, 'errored');
            assert.strictEqual(store.getActiveRuns().length, 0);

            controller.dispose();
            store.dispose();
            const counts = store.getInternalResourceCounts();
            assert.strictEqual(counts.disposed, true);
            assert.strictEqual(counts.runsById, 0);
            assert.strictEqual(controller.getLifecycleResourceCounts().hasUpdateTimer, false);
        } finally {
            controller.dispose();
            symCache.dispose();
            store.dispose();
        }
    });
});
