import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vm from 'vm';
import * as vscode from 'vscode';
import { SymbolCache } from '../../cache';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { GherkinExecutionSidebar } from '../../executionInspector/sidebarProvider';
import { ExecutionResultStore } from '../../executionInspector/store';
import { ExecutionInspectorController } from '../../executionInspector/webview/controller';
import { getExecutionInspectorHtml } from '../../executionInspector/webview/htmlTemplate';
import { ExecutionTargetRunner } from '../../executionInspector/webview/types';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { getSharedWebviewThemeStyles, resolveThemeKindFromBodyClass } from '../../webview/themeTokens';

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

function createNoopRunner(): ExecutionTargetRunner {
    return {
        rerunTarget: async () => ({ executed: true }),
        debugTarget: async () => ({ executed: true })
    };
}

suite('Current Stable VS Code Compatibility Suite (TST-009)', () => {
    const repoRoot = path.resolve(__dirname, '../../..');
    const pkgPath = path.join(repoRoot, 'package.json');
    const vscodeTestConfigPath = path.join(repoRoot, '.vscode-test.js');
    const extensionBundlePath = path.join(repoRoot, 'dist', 'extension.js');

    test('Normal success case: records live host version, verifies stable profile config, and activates cleanly', async () => {
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const testConfigSource = fs.readFileSync(vscodeTestConfigPath, 'utf8');

        // Verify stable compatibility profile exists in .vscode-test.js and package.json
        assert.ok(testConfigSource.includes("label: 'stableCompatTests'"), '.vscode-test.js must define stableCompatTests profile');
        assert.ok(testConfigSource.includes("version: 'stable'"), 'stableCompatTests must target current stable VS Code');
        assert.ok(typeof pkg.scripts?.['test:stable'] === 'string', 'package.json must expose test:stable script');

        // Record exact live runtime metadata for test evidence
        const minSemver = parseSemverCore(pkg.engines.vscode);
        const hostSemver = parseSemverCore(vscode.version);
        assert.ok(
            compareSemver(hostSemver, minSemver) >= 0,
            `Live VS Code ${vscode.version} must be >= declared minimum ${pkg.engines.vscode}`
        );
        console.log(
            `[stable-compat] VS Code=${vscode.version} | Node=${process.versions.node} | Electron=${process.versions.electron ?? 'n/a'} | Platform=${process.platform}/${process.arch}`
        );

        // Extension activates cleanly and registers contributed commands on this host
        const extensionId = `${pkg.publisher}.${pkg.name}`;
        const ext = vscode.extensions.getExtension(extensionId);
        assert.ok(ext, `Extension ${extensionId} must be discoverable on VS Code ${vscode.version}`);
        await ext.activate();
        assert.strictEqual(ext.isActive, true);

        const registered = new Set(await vscode.commands.getCommands(true));
        const expectedCommands = [
            'gherkinPowerTools.commandCenter',
            'gherkinPowerTools.execution.openInspector',
            'gherkinPowerTools.diagnoseWorkspace',
            'gherkinPowerTools.showGherkinHealth',
            'gherkinPowerTools.showIndexingStatus'
        ];
        for (const cmd of expectedCommands) {
            assert.ok(registered.has(cmd), `Command "${cmd}" must be registered on VS Code ${vscode.version}`);
        }

        // Bundled dist/extension.js parses cleanly on the live host V8 runtime
        const extBundle = fs.readFileSync(extensionBundlePath, 'utf8');
        assert.doesNotThrow(() => new vm.Script(extBundle, { filename: 'dist/extension.js' }));
    });

    test('Theme changes: activeColorTheme, onDidChangeActiveColorTheme, and shared webview tokens work across all four VS Code theme kinds', () => {
        const validKinds = new Set<vscode.ColorThemeKind>([
            vscode.ColorThemeKind.Light,
            vscode.ColorThemeKind.Dark,
            vscode.ColorThemeKind.HighContrast,
            vscode.ColorThemeKind.HighContrastLight
        ]);
        assert.ok(
            validKinds.has(vscode.window.activeColorTheme.kind),
            `Unexpected activeColorTheme.kind on VS Code ${vscode.version}: ${vscode.window.activeColorTheme.kind}`
        );

        // Verify onDidChangeActiveColorTheme subscription lifecycle
        const observedThemes: vscode.ColorThemeKind[] = [];
        const sub = vscode.window.onDidChangeActiveColorTheme((theme) => {
            observedThemes.push(theme.kind);
        });
        assert.strictEqual(typeof sub.dispose, 'function');
        sub.dispose();

        // Verify all 4 VS Code body class mappings and theme-native CSS tokens
        assert.strictEqual(resolveThemeKindFromBodyClass('vscode-dark'), 'dark');
        assert.strictEqual(resolveThemeKindFromBodyClass('vscode-light'), 'light');
        assert.strictEqual(resolveThemeKindFromBodyClass('vscode-high-contrast'), 'high-contrast-dark');
        assert.strictEqual(resolveThemeKindFromBodyClass('vscode-high-contrast-light'), 'high-contrast-light');

        const sharedStyles = getSharedWebviewThemeStyles();
        assert.ok(sharedStyles.includes('body.vscode-light'));
        assert.ok(sharedStyles.includes('body.vscode-high-contrast'));
        assert.ok(sharedStyles.includes('body.vscode-high-contrast-light'));
        assert.ok(sharedStyles.includes('--vscode-editor-background'));
        assert.ok(sharedStyles.includes('@media (forced-colors: active)'));
    });

    test('Native Testing & Inspector integration: full TestRun lifecycle reconciles with ExecutionResultStore and live WebviewPanel', () => {
        const controllerId = 'gherkinStableCompatNativeTestingProbe';
        const testCtrl = vscode.tests.createTestController(controllerId, 'Gherkin Stable Compat Probe');
        const store = new ExecutionResultStore();
        const symCache = new SymbolCache();
        const sidebar = new GherkinExecutionSidebar(store);
        const inspector = new ExecutionInspectorController(store, symCache, createNoopRunner(), 25, sidebar);

        try {
            const runProfile = testCtrl.createRunProfile('Run', vscode.TestRunProfileKind.Run, () => {}, false);
            const debugProfile = testCtrl.createRunProfile('Debug', vscode.TestRunProfileKind.Debug, () => {}, false);
            assert.strictEqual(runProfile.kind, vscode.TestRunProfileKind.Run);
            assert.strictEqual(debugProfile.kind, vscode.TestRunProfileKind.Debug);

            const featureUri = vscode.Uri.file(path.join(repoRoot, 'features', 'stable_compat.feature'));
            const passItem = testCtrl.createTestItem('stable-pass', 'Passing scenario', featureUri);
            const failItem = testCtrl.createTestItem('stable-fail', 'Failing scenario', featureUri);
            const skipItem = testCtrl.createTestItem('stable-skip', 'Skipped scenario', featureUri);
            passItem.range = new vscode.Range(2, 0, 2, 20);
            failItem.range = new vscode.Range(6, 0, 6, 20);
            skipItem.range = new vscode.Range(10, 0, 10, 20);
            testCtrl.items.add(passItem);
            testCtrl.items.add(failItem);
            testCtrl.items.add(skipItem);
            assert.strictEqual(testCtrl.items.size, 3);

            const request = new vscode.TestRunRequest([passItem, failItem, skipItem]);
            const nativeRun = testCtrl.createTestRun(request, `Stable VS Code ${vscode.version} Probe`);
            const runId = 'stable-compat-run-1';
            const ts = 1700080000000;

            store.applyEvent({
                type: 'run_started',
                runId,
                name: `VS Code ${vscode.version} Native Testing Run`,
                framework: 'Behave',
                mode: 'run',
                workspaceId: vscode.Uri.file(repoRoot).toString(),
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 3,
                timestamp: ts
            });

            nativeRun.enqueued(passItem);
            nativeRun.started(passItem);
            nativeRun.passed(passItem, 14);
            store.applyEvent({
                type: 'scenario_started',
                runId,
                scenarioId: passItem.id,
                testItemId: passItem.id,
                featureId: `${featureUri.toString()}#feature`,
                featureName: 'Stable Compat Feature',
                featureUri: featureUri.toString(),
                scenarioName: passItem.label,
                isOutlineExample: false,
                line: 3,
                timestamp: ts + 10
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId,
                scenarioId: passItem.id,
                status: 'passed',
                durationMs: 14,
                endTime: ts + 24
            });

            nativeRun.enqueued(failItem);
            nativeRun.started(failItem);
            const failureMsg = new vscode.TestMessage('AssertionError: expected 200 got 503');
            failureMsg.location = new vscode.Location(featureUri, failItem.range);
            nativeRun.failed(failItem, failureMsg, 22);
            store.applyEvent({
                type: 'scenario_started',
                runId,
                scenarioId: failItem.id,
                testItemId: failItem.id,
                featureId: `${featureUri.toString()}#feature`,
                featureName: 'Stable Compat Feature',
                featureUri: featureUri.toString(),
                scenarioName: failItem.label,
                isOutlineExample: false,
                line: 7,
                timestamp: ts + 30
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId,
                scenarioId: failItem.id,
                status: 'failed',
                durationMs: 22,
                endTime: ts + 52,
                error: { message: 'AssertionError: expected 200 got 503', exceptionType: 'AssertionError' }
            });

            nativeRun.enqueued(skipItem);
            nativeRun.skipped(skipItem);
            store.applyEvent({
                type: 'scenario_started',
                runId,
                scenarioId: skipItem.id,
                testItemId: skipItem.id,
                featureId: `${featureUri.toString()}#feature`,
                featureName: 'Stable Compat Feature',
                featureUri: featureUri.toString(),
                scenarioName: skipItem.label,
                isOutlineExample: false,
                line: 11,
                timestamp: ts + 60
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId,
                scenarioId: skipItem.id,
                status: 'skipped',
                endTime: ts + 60
            });

            nativeRun.end();
            store.applyEvent({ type: 'run_finished', runId, timestamp: ts + 70 });

            inspector.open({ runId, tab: 'overview' });
            assert.strictEqual(inspector.isOpen(), true);
            const snap = buildInspectorSnapshot(store);
            assert.strictEqual(snap.selectedRun?.status, 'failed');
            assert.strictEqual(snap.selectedRun?.counts.total, 3);
            assert.strictEqual(snap.selectedRun?.counts.passed, 1);
            assert.strictEqual(snap.selectedRun?.counts.failed, 1);
            assert.strictEqual(snap.selectedRun?.counts.skipped, 1);

            const html = getExecutionInspectorHtml({
                nonce: '0123456789abcdef01234567',
                cspSource: 'vscode-webview://stable-compat',
                initialSnapshot: snap
            });
            assert.ok(html.includes('Content-Security-Policy'));
            assert.ok(html.includes('AssertionError: expected 200 got 503'));

            runProfile.dispose();
            debugProfile.dispose();
        } finally {
            inspector.dispose();
            sidebar.dispose();
            symCache.dispose();
            store.dispose();
            testCtrl.dispose();
        }
    });

    test('Extension API stability: strict URI parsing, async workspace.fs, trust, TreeView badge, and provider registrations remain intact', async () => {
        // Strict URI parsing contract
        const parsed = vscode.Uri.parse('vscode-remote://ssh-remote+host/srv/app/login.feature', true);
        assert.strictEqual(parsed.scheme, 'vscode-remote');
        assert.strictEqual(parsed.authority, 'ssh-remote+host');

        // Async workspace.fs contract on package.json
        const pkgStat = await vscode.workspace.fs.stat(vscode.Uri.file(pkgPath));
        assert.strictEqual(pkgStat.type, vscode.FileType.File);
        assert.ok(pkgStat.size > 0);

        // Workspace trust APIs
        assert.strictEqual(typeof vscode.workspace.isTrusted, 'boolean');
        assert.strictEqual(typeof vscode.workspace.onDidGrantWorkspaceTrust, 'function');

        // Language provider & enum stability
        assert.strictEqual(typeof vscode.languages.registerInlayHintsProvider, 'function');
        assert.strictEqual(typeof vscode.languages.registerOnTypeFormattingEditProvider, 'function');
        assert.strictEqual(typeof vscode.languages.registerRenameProvider, 'function');
        assert.strictEqual(typeof vscode.languages.registerFoldingRangeProvider, 'function');
        assert.ok(vscode.CodeActionKind.QuickFix);
        assert.ok(vscode.CodeActionKind.SourceFixAll);
        assert.strictEqual(vscode.QuickPickItemKind.Separator, -1);
    });

    test('Failure paths: malformed strict URI, errored native TestRun, and disposed panel messages leave zero inconsistent state', async () => {
        // 1. Strict Uri.parse rejects malformed input predictably
        assert.throws(() => vscode.Uri.parse('not-a-valid-uri', true));

        // 2. Errored native TestRun + Inspector panel disposed mid-session leaves zero leaked state
        const testCtrl = vscode.tests.createTestController('gherkinStableFailProbe', 'Stable Fail Probe');
        const store = new ExecutionResultStore();
        const symCache = new SymbolCache();
        const inspector = new ExecutionInspectorController(store, symCache, createNoopRunner(), 25);

        try {
            const item = testCtrl.createTestItem('fail-item-1', 'Errored scenario');
            testCtrl.items.add(item);
            const nativeRun = testCtrl.createTestRun(new vscode.TestRunRequest([item]), 'Errored Run');
            const runId = 'stable-fail-run-1';

            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Errored Stable Compat Run',
                framework: 'Behave',
                mode: 'run',
                workspaceId: vscode.Uri.file(repoRoot).toString(),
                capabilities: BEHAVE_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1700081000000
            });
            nativeRun.started(item);
            store.applyEvent({
                type: 'scenario_started',
                runId,
                scenarioId: item.id,
                testItemId: item.id,
                featureId: 'file:///stable/fail.feature#feature',
                featureName: 'Fail Feature',
                featureUri: 'file:///stable/fail.feature',
                scenarioName: item.label,
                isOutlineExample: false,
                timestamp: 1700081000010
            });

            nativeRun.errored(item, new vscode.TestMessage('Worker crashed unexpectedly'));
            nativeRun.end();
            store.applyEvent({
                type: 'run_errored',
                runId,
                timestamp: 1700081000050,
                error: { message: 'Worker crashed unexpectedly', isHookOrProcessError: true }
            });

            const run = store.getRun(runId)!;
            assert.strictEqual(run.status, 'errored');
            assert.strictEqual(run.scenarios[0].status, 'errored');
            assert.strictEqual(store.getActiveRuns().length, 0);

            // Open and immediately dispose panel, then send a message to verify clean no-op
            inspector.open({ runId, tab: 'failures' });
            inspector.dispose();
            await inspector.handleWebviewMessage({ type: 'selectTab', tab: 'overview' });

            const ctrlCounts = inspector.getLifecycleResourceCounts();
            assert.strictEqual(ctrlCounts.disposed, true);
            assert.strictEqual(ctrlCounts.isOpen, false);
            assert.strictEqual(ctrlCounts.hasUpdateTimer, false);
            assert.strictEqual(ctrlCounts.panelDisposables, 0);
        } finally {
            inspector.dispose();
            symCache.dispose();
            store.dispose();
            testCtrl.dispose();
        }
    });
});
