import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    FrameworkCapabilities,
    ProjectDetectionRequest,
    createDefaultFrameworkCapabilities,
    okResult,
    unknownResult
} from '../../frameworks/contracts';
import { FrameworkAdapter } from '../../frameworks/registry';
import {
    ExecutionAdapter,
    ExecutionRunContext,
    ExecutionTargetResult
} from '../../executionInspector/adapter';
import { BEHAVE_FRAMEWORK_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { createDefaultFrameworkRegistry } from '../../executionInspector/defaultAdapters';
import { ExecutionResultStore } from '../../executionInspector/store';
import { createDefaultCapabilities } from '../../executionInspector/models';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { ResourceIdentity } from '../../utils/resourceIdentity';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const BEHAVE_FIXTURE_DIR = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'behave_project');
const PYTEST_BDD_FIXTURE_DIR = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'pytest_bdd_project');

function collectRelativePaths(rootDir: string, baseDir: string = rootDir): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
        if (entry.name === '__pycache__' || entry.name === '.pytest_cache') {
            continue;
        }
        const full = path.join(rootDir, entry.name);
        if (entry.isDirectory()) {
            out.push(...collectRelativePaths(full, baseDir));
        } else if (entry.isFile()) {
            out.push(path.relative(baseDir, full).replace(/\\/g, '/'));
        }
    }
    return out.sort();
}

suite('Extended Shared Framework Contracts Test Suite', () => {
    test('generic framework contracts and execution adapter interfaces contain zero Python or framework-specific dependencies', () => {
        const genericFiles = [
            'src/frameworks/contracts.ts',
            'src/frameworks/registry.ts',
            'src/executionInspector/adapter.ts',
            'src/executionInspector/core.ts'
        ];

        for (const relPath of genericFiles) {
            const content = fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
            assert.strictEqual(
                /from\s+['"][^'"]*(?:behave|pytest|python|tokenizer|stepMatcher|environmentIndex)[^'"]*['"]/i.test(content),
                false,
                `Generic contract file ${relPath} must not import Python/Behave/pytest modules`
            );
        }

        // contracts.ts must remain pure (zero vscode runtime import) so CLI and pure tests can reuse it
        const contractsSrc = fs.readFileSync(path.join(REPO_ROOT, 'src/frameworks/contracts.ts'), 'utf8');
        assert.strictEqual(/import\s+.*from\s+['"]vscode['"]/.test(contractsSrc), false);
    });

    test('default FrameworkRegistry wraps Behave without rewriting execution and evaluates real Behave vs pytest-bdd fixtures accurately', async () => {
        const registry = createDefaultFrameworkRegistry();
        const execRegistry = registry.createExecutionAdapterRegistry();

        const behave = registry.resolveById('behave');
        assert.ok(behave, 'Default Behave framework adapter must be registered');
        assert.strictEqual(behave.id, 'behave');
        assert.deepStrictEqual(behave.capabilities, BEHAVE_FRAMEWORK_CAPABILITIES);
        assert.strictEqual(execRegistry.resolveByFrameworkKey('behave'), behave.execution);
        assert.strictEqual(execRegistry.resolveByFrameworkKey('nonexistent'), undefined);

        // Positive: real committed Behave fixture is detected with high confidence
        const behaveReq: ProjectDetectionRequest = {
            workspaceRootCanonicalUri: ResourceIdentity.getCanonicalUriString(vscode.Uri.file(BEHAVE_FIXTURE_DIR)),
            workspaceRootPath: BEHAVE_FIXTURE_DIR,
            fileScheme: 'file',
            candidateRelativePaths: collectRelativePaths(BEHAVE_FIXTURE_DIR)
        };
        const behaveDetect = await registry.detectProject('behave', behaveReq);
        assert.strictEqual(behaveDetect.kind, 'ok');
        if (behaveDetect.kind === 'ok') {
            assert.strictEqual(behaveDetect.value.detected, true);
            assert.strictEqual(behaveDetect.value.confidence, 'high');
            assert.ok(behaveDetect.value.reasons.some(r => r.includes('behave.ini')));
        }

        // Negative: real committed pytest-bdd fixture is NOT falsely claimed as Behave
        const pytestBddReq: ProjectDetectionRequest = {
            workspaceRootCanonicalUri: ResourceIdentity.getCanonicalUriString(vscode.Uri.file(PYTEST_BDD_FIXTURE_DIR)),
            workspaceRootPath: PYTEST_BDD_FIXTURE_DIR,
            fileScheme: 'file',
            candidateRelativePaths: collectRelativePaths(PYTEST_BDD_FIXTURE_DIR)
        };
        const behaveOnPytestBdd = await registry.detectProject('behave', pytestBddReq);
        assert.strictEqual(behaveOnPytestBdd.kind, 'ok');
        if (behaveOnPytestBdd.kind === 'ok') {
            assert.strictEqual(behaveOnPytestBdd.value.detected, false);
            assert.strictEqual(behaveOnPytestBdd.value.confidence, 'none');
        }

        // Explicit unknown result when no candidate inventory is supplied
        const unknownDetect = await registry.detectProject('behave', {
            workspaceRootCanonicalUri: behaveReq.workspaceRootCanonicalUri,
            fileScheme: 'file'
        });
        assert.strictEqual(unknownDetect.kind, 'unknown');

        // Explicit unsupported result for Behave trusted runtime collection (Behave uses AST discovery)
        const collectResult = await registry.collectCases('behave', {
            workspaceRootCanonicalUri: behaveReq.workspaceRootCanonicalUri,
            trusted: true
        });
        assert.strictEqual(collectResult.kind, 'unsupported');
        if (collectResult.kind === 'unsupported') {
            assert.strictEqual(collectResult.capability, 'trustedCollection');
        }
    });

    test('fake non-Python adapter registers cleanly, synchronizes with single ExecutionAdapterRegistry, and drives Inspector without UI conditionals', async () => {
        const registry = createDefaultFrameworkRegistry();
        const execRegistry = registry.createExecutionAdapterRegistry();
        const rubyRootUri = vscode.Uri.file(path.join(REPO_ROOT, 'synthetic-ruby-root'));
        const rubyFeatureUri = vscode.Uri.file(path.join(REPO_ROOT, 'synthetic-ruby-root', 'features', 'cart.feature'));
        const rubyRootCanonical = ResourceIdentity.getCanonicalUriString(rubyRootUri);

        const fakeExecution: ExecutionAdapter = {
            id: 'FakeRubyBDD',
            displayName: 'Fake Ruby BDD',
            frameworkKey: 'fake-ruby-bdd',
            capabilities: createDefaultCapabilities({
                scenarioStatus: true,
                stepStatus: true,
                stepDurations: false,
                debugging: false
            }),
            supportsWorkspace(uri: vscode.Uri): boolean {
                return ResourceIdentity.getCanonicalUriString(uri).startsWith(rubyRootCanonical);
            },
            async runTarget(ctx: ExecutionRunContext): Promise<ExecutionTargetResult> {
                const now = Date.now();
                ctx.onEvent({
                    type: 'scenario_started',
                    runId: ctx.runId,
                    scenarioId: `${ctx.targetUri.toString()}#scenario:2`,
                    featureId: ctx.targetUri.toString(),
                    featureName: 'Cart',
                    featureUri: ctx.targetUri.toString(),
                    scenarioName: 'Add item',
                    isOutlineExample: false,
                    line: 2,
                    timestamp: now
                });
                ctx.onEvent({
                    type: 'scenario_finished',
                    runId: ctx.runId,
                    scenarioId: `${ctx.targetUri.toString()}#scenario:2`,
                    status: 'passed',
                    endTime: now + 5
                });
                return { exitCode: 0, executionEventsEmitted: 2 };
            }
        };

        const fakeCaps: FrameworkCapabilities = createDefaultFrameworkCapabilities({
            staticDetection: true,
            staticStepAnalysis: true,
            trustedCollection: true,
            execution: fakeExecution.capabilities
        });

        const fakeAdapter: FrameworkAdapter = {
            id: 'fake-ruby-bdd',
            displayName: 'Fake Ruby BDD',
            capabilities: fakeCaps,
            detection: {
                async detectProject(req) {
                    const hasGemfile = (req.candidateRelativePaths || []).includes('Gemfile');
                    return okResult('fake-ruby-bdd', {
                        frameworkId: 'fake-ruby-bdd',
                        detected: hasGemfile,
                        confidence: hasGemfile ? 'high' : 'none',
                        reasons: hasGemfile ? ['Found Gemfile'] : []
                    });
                }
            },
            staticAnalysis: {
                async analyzeWorkspace() {
                    return okResult('fake-ruby-bdd', {
                        frameworkId: 'fake-ruby-bdd',
                        indexedDefinitionCount: 2,
                        resolvedBindingCount: 1,
                        completeness: 'complete',
                        unknownReasons: []
                    });
                }
            },
            collection: {
                async collectRunnableCases() {
                    return okResult('fake-ruby-bdd', {
                        frameworkId: 'fake-ruby-bdd',
                        cases: [
                            {
                                id: 'ruby::cart::add-item',
                                featureCanonicalUri: ResourceIdentity.getCanonicalUriString(rubyFeatureUri),
                                scenarioName: 'Add item',
                                line: 2
                            }
                        ],
                        excludedNonBddCount: 0
                    });
                }
            },
            execution: fakeExecution
        };

        const registration = registry.register(fakeAdapter);
        assert.strictEqual(registry.getAll().length, 2);
        assert.strictEqual(execRegistry.resolve(rubyFeatureUri), fakeExecution);
        assert.strictEqual(execRegistry.resolve(vscode.Uri.file(path.join(BEHAVE_FIXTURE_DIR, 'features', 'core_parity.feature')))?.frameworkKey, 'behave');

        // Untrusted collection must be blocked explicitly before invoking adapter
        const untrustedCollect = await registry.collectCases('fake-ruby-bdd', {
            workspaceRootCanonicalUri: rubyRootCanonical,
            trusted: false
        });
        assert.strictEqual(untrustedCollect.kind, 'unsupported');

        // Trusted collection returns structured inventory
        const trustedCollect = await registry.collectCases('fake-ruby-bdd', {
            workspaceRootCanonicalUri: rubyRootCanonical,
            trusted: true
        });
        assert.strictEqual(trustedCollect.kind, 'ok');
        if (trustedCollect.kind === 'ok') {
            assert.strictEqual(trustedCollect.value.cases.length, 1);
        }

        // Normalized events drive shared ExecutionResultStore and Inspector viewModel with zero UI framework conditionals
        const store = new ExecutionResultStore();
        try {
            const runId = 'fake-ruby-run';
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Fake Ruby Run',
                framework: fakeExecution.id,
                mode: 'run',
                workspaceId: rubyRootCanonical,
                capabilities: fakeExecution.capabilities,
                selection: { kind: 'full' },
                totalSelected: 1,
                timestamp: 100
            });
            const res = await fakeExecution.runTarget({
                runId,
                targetUri: rubyFeatureUri,
                configService: undefined as unknown as ExecutionRunContext['configService'],
                token: { isCancellationRequested: false, onCancellationRequested: () => ({ dispose: () => undefined }) },
                resolveScenario: () => undefined,
                onEvent: ev => store.applyEvent(ev),
                onOutput: () => undefined
            });
            assert.strictEqual(res.exitCode, 0);
            store.applyEvent({ type: 'run_finished', runId, timestamp: 110 });

            const snap = buildInspectorSnapshot(store, runId, true);
            assert.strictEqual(snap.runs.length, 1);
            assert.strictEqual(snap.selectedRun?.framework, 'FakeRubyBDD');
            assert.strictEqual(snap.selectedRun?.counts.passed, 1);
        } finally {
            store.dispose();
        }

        // Idempotent disposal unregisters cleanly from both FrameworkRegistry and ExecutionAdapterRegistry
        registration.dispose();
        registration.dispose();
        assert.strictEqual(registry.resolveById('fake-ruby-bdd'), undefined);
        assert.strictEqual(execRegistry.resolve(rubyFeatureUri)?.frameworkKey, 'behave');
    });

    test('handles pytest-bdd contract registration, missing capabilities, unknown frameworks, and adapter errors safely', async () => {
        const registry = createDefaultFrameworkRegistry();

        const pytestBddStub: FrameworkAdapter = {
            id: 'pytest-bdd',
            displayName: 'pytest-bdd',
            capabilities: createDefaultFrameworkCapabilities({
                staticDetection: true,
                staticStepAnalysis: false,
                trustedCollection: false
            }),
            detection: {
                async detectProject(req) {
                    const hasPyproject = (req.candidateRelativePaths || []).includes('pyproject.toml');
                    const hasConftest = (req.candidateRelativePaths || []).includes('conftest.py');
                    return okResult('pytest-bdd', {
                        frameworkId: 'pytest-bdd',
                        detected: hasPyproject && hasConftest,
                        confidence: hasPyproject && hasConftest ? 'high' : 'none',
                        reasons: hasPyproject && hasConftest ? ['Found pyproject.toml and conftest.py'] : []
                    });
                }
            }
        };

        const throwingAdapter: FrameworkAdapter = {
            id: 'broken-adapter',
            displayName: 'Broken Adapter',
            capabilities: createDefaultFrameworkCapabilities({ staticDetection: true }),
            detection: {
                async detectProject() {
                    throw new Error('Simulated detection crash');
                }
            }
        };

        const d1 = registry.register(pytestBddStub);
        const d2 = registry.register(throwingAdapter);
        try {
            const pytestBddReq: ProjectDetectionRequest = {
                workspaceRootCanonicalUri: ResourceIdentity.getCanonicalUriString(vscode.Uri.file(PYTEST_BDD_FIXTURE_DIR)),
                workspaceRootPath: PYTEST_BDD_FIXTURE_DIR,
                fileScheme: 'file',
                candidateRelativePaths: collectRelativePaths(PYTEST_BDD_FIXTURE_DIR)
            };

            // detectAllProjects isolates throwing adapter and still returns accurate results for Behave + pytest-bdd
            const allDetections = await registry.detectAllProjects(pytestBddReq);
            assert.strictEqual(allDetections.length, 3);
            const behaveRes = allDetections.find(r => r.frameworkId === 'behave');
            const bddRes = allDetections.find(r => r.frameworkId === 'pytest-bdd');
            const brokenRes = allDetections.find(r => r.frameworkId === 'broken-adapter');

            assert.ok(behaveRes && behaveRes.kind === 'ok' && behaveRes.value.detected === false);
            assert.ok(bddRes && bddRes.kind === 'ok' && bddRes.value.detected === true);
            assert.ok(brokenRes && brokenRes.kind === 'error' && brokenRes.code === 'DETECTION_ERROR');

            // Missing capability returns explicit unsupported result
            const unsupAnalysis = await registry.analyzeStatic('pytest-bdd', {
                workspaceRootCanonicalUri: pytestBddReq.workspaceRootCanonicalUri
            });
            assert.strictEqual(unsupAnalysis.kind, 'unsupported');
            if (unsupAnalysis.kind === 'unsupported') {
                assert.strictEqual(unsupAnalysis.capability, 'staticStepAnalysis');
            }

            // Unknown framework ID returns explicit unknown result across all operations
            const unknownDet = await registry.detectProject('nonexistent-fw', pytestBddReq);
            const unknownAna = await registry.analyzeStatic('nonexistent-fw', {
                workspaceRootCanonicalUri: pytestBddReq.workspaceRootCanonicalUri
            });
            const unknownCol = await registry.collectCases('nonexistent-fw', {
                workspaceRootCanonicalUri: pytestBddReq.workspaceRootCanonicalUri,
                trusted: true
            });
            assert.strictEqual(unknownDet.kind, 'unknown');
            assert.strictEqual(unknownAna.kind, 'unknown');
            assert.strictEqual(unknownCol.kind, 'unknown');

            // Explicit unknownResult helper retains optional details
            const customUnknown = unknownResult('pytest-bdd', 'Dynamic binding', 'scenarios() called with variable');
            assert.strictEqual(customUnknown.kind, 'unknown');
            if (customUnknown.kind === 'unknown') {
                assert.strictEqual(customUnknown.details, 'scenarios() called with variable');
            }
        } finally {
            d1.dispose();
            d2.dispose();
        }
    });
});
