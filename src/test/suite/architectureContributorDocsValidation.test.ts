import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    ExecutionAdapter,
    ExecutionAdapterRegistry,
    ExecutionRunContext,
    ExecutionTargetResult
} from '../../executionInspector/adapter';
import { createDefaultCapabilities } from '../../executionInspector/core';
import { ExecutionResultStore } from '../../executionInspector/store';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { ExtensionLifecycle } from '../../activation/lifecycle';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const reproModule = require('../../../scripts/verify-reproducible-build.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function createSyntheticContributorAdapter(options: {
    id: string;
    matchSubstr: string;
    failOnRun?: boolean;
    throwPredicate?: boolean;
}): ExecutionAdapter {
    return {
        id: options.id,
        displayName: `${options.id} Runner`,
        frameworkKey: options.id.toLowerCase(),
        capabilities: createDefaultCapabilities({
            scenarioStatus: true,
            stepStatus: false,
            stepDurations: false,
            stepTimestamps: false,
            debugging: false,
            outlineExampleGranularity: false
        }),
        supportsWorkspace(uri: vscode.Uri): boolean {
            if (options.throwPredicate) {
                throw new Error('Simulated adapter predicate error');
            }
            return uri.fsPath.includes(options.matchSubstr);
        },
        async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
            if (options.failOnRun) {
                throw new Error('Simulated adapter execution failure');
            }
            const desc = ctx.resolveScenario(ctx.targetLine, 'Synthetic Scenario');
            if (desc) {
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: desc.id,
                    timestamp: 1010
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: desc.id,
                    status: 'passed',
                    endTime: 1040,
                    durationMs: 30
                });
                ctx.onOutput(`[${options.id}] 1 passed\n`);
                return { exitCode: 0, executionEventsEmitted: 2 };
            }
            return { exitCode: 0, executionEventsEmitted: 0 };
        }
    };
}

suite('Architecture & Contributor Documentation Alignment Suite', () => {
    test('Normal success case: docs/architecture.md and CONTRIBUTING.md accurately reference real v1.9.0 modules, scripts, and contracts', () => {
        const archDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'architecture.md'), 'utf8');
        const contribDoc = fs.readFileSync(path.join(REPO_ROOT, 'CONTRIBUTING.md'), 'utf8');
        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
        const scripts = pkg.scripts || {};

        // 1. Every documented `npm run <script>` in CONTRIBUTING.md must exist verbatim in package.json
        const documentedNpmScripts = Array.from(
            new Set(Array.from(contribDoc.matchAll(/\bnpm run ([a-zA-Z0-9:_-]+)\b/g)).map((m) => m[1]))
        );
        assert.ok(documentedNpmScripts.length >= 12, `Expected >=12 npm scripts documented in CONTRIBUTING.md, got ${documentedNpmScripts.length}`);
        const missingScripts = documentedNpmScripts.filter((name) => !Object.prototype.hasOwnProperty.call(scripts, name));
        assert.deepStrictEqual(missingScripts, [], `CONTRIBUTING.md references non-existent npm scripts: ${missingScripts.join(', ')}`);
        assert.ok(documentedNpmScripts.includes('test:python-matrix'), 'CONTRIBUTING.md must document npm run test:python-matrix');
        assert.ok(documentedNpmScripts.includes('test:stable'), 'CONTRIBUTING.md must document npm run test:stable');

        // 2. Every explicit `src/.../*.ts` file path mentioned in docs/architecture.md and CONTRIBUTING.md must exist
        const combinedDocs = `${archDoc}\n${contribDoc}`;
        const srcFileRefs = Array.from(
            new Set(Array.from(combinedDocs.matchAll(/`(src\/[a-zA-Z0-9_/-]+\.ts)`/g)).map((m) => m[1]))
        );
        assert.ok(srcFileRefs.length >= 30, `Expected >=30 verified src/*.ts references, got ${srcFileRefs.length}`);
        const missingSrcFiles = srcFileRefs.filter((rel) => !fs.existsSync(path.join(REPO_ROOT, ...rel.split('/'))));
        assert.deepStrictEqual(missingSrcFiles, [], `Architecture/Contributor docs reference non-existent source files: ${missingSrcFiles.join(', ')}`);

        // 3. Required architecture sections (ownership, multi-framework, event flow, identity, adapter boundary, testing, disposal) exist
        assert.ok(archDoc.includes('## Multi-Framework Architecture (Behave & `pytest-bdd`)'));
        assert.ok(archDoc.includes('src/frameworks/ownership.ts'));
        assert.ok(archDoc.includes('src/executionInspector/pytestBddAdapter.ts'));
        assert.ok(archDoc.includes('src/executionInspector/pytestBddReporter.ts'));
        assert.ok(archDoc.includes('src/pythonRuntime.ts'));
        assert.ok(archDoc.includes('## Subsystem Ownership, Identity & Disposal Reference'));
        assert.ok(archDoc.includes('### End-to-End Event Flow & Teardown Boundary'));
        assert.ok(archDoc.includes('runDeferredOnboarding'));
        assert.ok(archDoc.includes('parameterInsights'));
        assert.ok(contribDoc.includes('### Contributors Deep-Dive: Implementing a Custom `ExecutionAdapter`'));
    });

    test('New contributor follows setup: documented CLI build/help and static quality checks succeed cleanly', () => {
        const nodeExec = reproModule.resolveNodeExecutable();
        const cliBundle = path.join(REPO_ROOT, 'dist', 'cli.js');
        assert.ok(fs.existsSync(cliBundle), 'Expected dist/cli.js built by npm run esbuild');

        // Step documented in CONTRIBUTING.md Local Setup: `node dist/cli.js --help`
        const helpRes = cp.spawnSync(nodeExec, [cliBundle, '--help'], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
        });
        assert.strictEqual(helpRes.status, 0, `Documented local setup command 'node dist/cli.js --help' failed: ${helpRes.stderr}`);
        assert.ok(helpRes.stdout.includes('gherkin-pt'), 'CLI --help output must describe gherkin-pt');

        // Documented policy check scripts run cleanly with exit code 0
        for (const scriptFile of ['check-config-sync.js', 'check-security-version.js', 'test-workflow-policy.js', 'audit-ci-reliability.js']) {
            const res = cp.spawnSync(nodeExec, [path.join(REPO_ROOT, 'scripts', scriptFile)], {
                cwd: REPO_ROOT,
                encoding: 'utf8',
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
            });
            assert.strictEqual(res.status, 0, `Documented contributor check ${scriptFile} failed: ${res.stderr || res.stdout}`);
        }
    });

    test('Adding an ExecutionAdapter fixture: follows CONTRIBUTING.md guide for registration, resolution, normalized event flow, and LIFO disposal', async () => {
        const fallbackAdapter = createSyntheticContributorAdapter({ id: 'DefaultFallback', matchSubstr: 'never-matches' });
        const customAdapter = createSyntheticContributorAdapter({ id: 'CustomRunner', matchSubstr: 'custom-project' });
        const registry = new ExecutionAdapterRegistry(fallbackAdapter);

        const subscriptions: vscode.Disposable[] = [];
        const lifecycle = new ExtensionLifecycle(1, subscriptions);
        const store = new ExecutionResultStore();

        try {
            const registration = registry.register(customAdapter);
            assert.strictEqual(lifecycle.register(registration), true);
            lifecycle.markActive();

            const customUri = vscode.Uri.file(path.join(REPO_ROOT, 'custom-project', 'features', 'login.feature'));
            const otherUri = vscode.Uri.file(path.join(REPO_ROOT, 'other-project', 'features', 'login.feature'));

            assert.strictEqual(registry.resolve(customUri).id, 'CustomRunner');
            assert.strictEqual(registry.resolve(otherUri).id, 'DefaultFallback');

            // Execute adapter following documented ExecutionRunContext -> ExecutionResultStore flow
            const runId = 'run-contributor-adapter-1';
            const scenarioId = 'sc-custom-1';
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'CustomRunner Feature',
                framework: customAdapter.id,
                mode: 'run',
                workspaceId: 'ws-custom',
                workspaceName: 'custom-project',
                totalSelected: 1,
                capabilities: customAdapter.capabilities,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'scenario_enqueued',
                runId,
                scenario: {
                    id: scenarioId,
                    featureId: customUri.toString(),
                    featureName: 'Login',
                    featureUri: customUri.toString(),
                    scenarioId: `${customUri.toString()}::Login`,
                    scenarioName: 'Synthetic Scenario',
                    isOutlineExample: false,
                    line: 3
                }
            });

            const cts = new vscode.CancellationTokenSource();
            let outputCaptured = '';
            try {
                const targetRes = await customAdapter.runTarget({
                    runId,
                    targetUri: customUri,
                    targetLine: 3,
                    configService: {} as any,
                    token: cts.token,
                    resolveScenario: () => ({
                        id: scenarioId,
                        featureId: customUri.toString(),
                        featureName: 'Login',
                        featureUri: customUri.toString(),
                        scenarioId: `${customUri.toString()}::Login`,
                        scenarioName: 'Synthetic Scenario',
                        isOutlineExample: false,
                        line: 3
                    }),
                    onEvent: (ev) => store.applyEvent(ev),
                    onOutput: (txt) => { outputCaptured += txt; }
                });
                assert.strictEqual(targetRes.exitCode, 0);
                assert.strictEqual(targetRes.executionEventsEmitted, 2);
                assert.ok(outputCaptured.includes('[CustomRunner] 1 passed'));
            } finally {
                cts.dispose();
            }

            store.applyEvent({ type: 'run_finished', runId, status: 'passed', timestamp: 1050 });
            const snap = buildInspectorSnapshot(store, undefined, true);
            assert.strictEqual(snap.selectedRun?.framework, 'CustomRunner');
            assert.strictEqual(snap.selectedRun?.status, 'passed');
            assert.strictEqual(snap.selectedRun?.counts.passed, 1);
            assert.strictEqual(snap.selectedRun?.capabilities.debugging, false, 'Custom adapter capability gating must propagate');

            // Disposing lifecycle unregisters custom adapter cleanly and restores fallback resolution
            lifecycle.dispose();
            assert.strictEqual(lifecycle.isDisposed, true);
            assert.strictEqual(registry.resolve(customUri).id, 'DefaultFallback');
            // Late registration after disposal is immediately disposed and rejected
            let lateDisposed = false;
            const accepted = lifecycle.register({ dispose: () => { lateDisposed = true; } });
            assert.strictEqual(accepted, false);
            assert.strictEqual(lateDisposed, true);
        } finally {
            lifecycle.dispose();
            store.dispose();
        }
    });

    test('Failure paths: throwing adapter predicate and failing runTarget preserve fallback resolution and clean terminal state', async () => {
        const fallbackAdapter = createSyntheticContributorAdapter({ id: 'SafeFallback', matchSubstr: 'never' });
        const brokenPredicateAdapter = createSyntheticContributorAdapter({
            id: 'BrokenPredicate',
            matchSubstr: 'any',
            throwPredicate: true
        });
        const failingRunAdapter = createSyntheticContributorAdapter({
            id: 'FailingRunner',
            matchSubstr: 'failing-project',
            failOnRun: true
        });

        const registry = new ExecutionAdapterRegistry(fallbackAdapter);
        const d1 = registry.register(brokenPredicateAdapter);
        const d2 = registry.register(failingRunAdapter);
        const store = new ExecutionResultStore();

        try {
            // Throwing supportsWorkspace predicate must not crash resolution or skip subsequent adapters
            const failingUri = vscode.Uri.file(path.join(REPO_ROOT, 'failing-project', 'a.feature'));
            assert.strictEqual(registry.resolve(failingUri).id, 'FailingRunner');

            const runId = 'run-failing-adapter-1';
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Failing Run',
                framework: failingRunAdapter.id,
                mode: 'run',
                workspaceId: 'ws-fail',
                totalSelected: 1,
                capabilities: failingRunAdapter.capabilities,
                timestamp: 2000
            });

            const cts = new vscode.CancellationTokenSource();
            let caughtMessage = '';
            try {
                await failingRunAdapter.runTarget({
                    runId,
                    targetUri: failingUri,
                    configService: {} as any,
                    token: cts.token,
                    resolveScenario: () => undefined,
                    onEvent: (ev) => store.applyEvent(ev),
                    onOutput: () => {}
                });
            } catch (err) {
                caughtMessage = err instanceof Error ? err.message : String(err);
                store.applyEvent({
                    type: 'run_errored',
                    runId,
                    timestamp: 2010,
                    error: { message: caughtMessage, isHookOrProcessError: true }
                });
            } finally {
                cts.dispose();
            }

            assert.match(caughtMessage, /Simulated adapter execution failure/);
            const run = store.getRun(runId)!;
            assert.strictEqual(run.status, 'errored');
            assert.ok(run.processError?.message.includes('Simulated adapter execution failure'));

            // Idempotent disposal works safely even when invoked twice
            d1.dispose();
            d1.dispose();
            d2.dispose();
            assert.strictEqual(registry.resolve(failingUri).id, 'SafeFallback');
        } finally {
            d1.dispose();
            d2.dispose();
            store.dispose();
        }
    });
});
