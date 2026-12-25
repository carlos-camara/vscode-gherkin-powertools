import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    ProjectDetectionRequest,
    createDefaultFrameworkCapabilities,
    errorResult,
    okResult
} from '../../frameworks/contracts';
import {
    FrameworkProjectDescriptor,
    ScopedProjectFrameworkCache,
    ScopedProjectFrameworkSettings,
    buildFrameworkRoutingDiagnostic,
    buildProjectFrameworkScopeKey,
    formatFrameworkRoutingDiagnostics,
    normalizeFrameworkOverride,
    resolveFeatureFrameworkOwnership,
    resolveOwningProjectDescriptor,
    resolveProjectFrameworkOwnership
} from '../../frameworks/ownership';
import { FrameworkAdapter } from '../../frameworks/registry';
import { createDefaultFrameworkRegistry } from '../../executionInspector/defaultAdapters';
import {
    clearSessionExecutionArgs,
    getSessionExecutionArgs,
    setSessionExecutionArgs
} from '../../execution';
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

function createStaticPytestBddDetectorAdapter(): FrameworkAdapter {
    return {
        id: 'pytest-bdd',
        displayName: 'pytest-bdd',
        capabilities: createDefaultFrameworkCapabilities({
            staticDetection: true
        }),
        detection: {
            async detectProject(request) {
                const override = request.explicitFrameworkOverride?.trim().toLowerCase();
                if (override === 'pytest-bdd') {
                    return okResult('pytest-bdd', {
                        frameworkId: 'pytest-bdd',
                        detected: true,
                        confidence: 'explicit',
                        reasons: ['Explicit framework override set to pytest-bdd']
                    });
                }
                const relPaths = request.candidateRelativePaths ?? [];
                const hasPyproject = relPaths.some(p => /(?:^|\/)pyproject\.toml$/i.test(p));
                const hasConftest = relPaths.some(p => /(?:^|\/)conftest\.py$/i.test(p));
                const hasTests = relPaths.some(p => /(?:^|\/)tests\/test_[^/]+\.py$/i.test(p));
                if (hasPyproject && (hasConftest || hasTests)) {
                    return okResult('pytest-bdd', {
                        frameworkId: 'pytest-bdd',
                        detected: true,
                        confidence: 'high',
                        reasons: ['Found pyproject.toml with pytest-bdd test/conftest modules']
                    });
                }
                return okResult('pytest-bdd', {
                    frameworkId: 'pytest-bdd',
                    detected: false,
                    confidence: 'none',
                    reasons: []
                });
            }
        }
    };
}

suite('Framework Ownership Resolution Test Suite', () => {
    test('ownership engine stays pure with zero vscode or Python/framework-specific imports', () => {
        const ownershipSrc = fs.readFileSync(
            path.join(REPO_ROOT, 'src', 'frameworks', 'ownership.ts'),
            'utf8'
        );
        assert.strictEqual(
            /import\s+.*from\s+['"]vscode['"]/.test(ownershipSrc),
            false,
            'src/frameworks/ownership.ts must stay vscode-free'
        );
        assert.strictEqual(
            /from\s+['"][^'"]*(?:behave|pytest|python|tokenizer|stepMatcher|environmentIndex)[^'"]*['"]/i.test(ownershipSrc),
            false,
            'src/frameworks/ownership.ts must not import Python or framework-specific modules'
        );
        assert.strictEqual(normalizeFrameworkOverride('auto'), undefined);
        assert.strictEqual(normalizeFrameworkOverride('  AUTO  '), undefined);
        assert.strictEqual(normalizeFrameworkOverride(''), undefined);
        assert.strictEqual(normalizeFrameworkOverride(' PyTest-BDD '), 'pytest-bdd');
    });

    test('mixed real Behave and pytest-bdd fixture roots resolve deterministically without cross-project contamination', async () => {
        const registry = createDefaultFrameworkRegistry();
        const execRegistry = registry.createExecutionAdapterRegistry();
        const pytestBddDisp = registry.register(createStaticPytestBddDetectorAdapter());

        try {
            const behaveRootUri = ResourceIdentity.getCanonicalUriString(vscode.Uri.file(BEHAVE_FIXTURE_DIR));
            const pytestRootUri = ResourceIdentity.getCanonicalUriString(vscode.Uri.file(PYTEST_BDD_FIXTURE_DIR));

            const behaveReq: ProjectDetectionRequest = {
                workspaceRootCanonicalUri: behaveRootUri,
                workspaceRootPath: BEHAVE_FIXTURE_DIR,
                fileScheme: 'file',
                candidateRelativePaths: collectRelativePaths(BEHAVE_FIXTURE_DIR)
            };
            const pytestReq: ProjectDetectionRequest = {
                workspaceRootCanonicalUri: pytestRootUri,
                workspaceRootPath: PYTEST_BDD_FIXTURE_DIR,
                fileScheme: 'file',
                candidateRelativePaths: collectRelativePaths(PYTEST_BDD_FIXTURE_DIR)
            };

            const behaveProject: FrameworkProjectDescriptor = {
                projectRootCanonicalUri: behaveRootUri,
                label: 'behave_project'
            };
            const pytestProject: FrameworkProjectDescriptor = {
                projectRootCanonicalUri: pytestRootUri,
                label: 'pytest_bdd_project'
            };

            const behaveOwnership = await registry.resolveProjectOwnership(behaveProject, behaveReq);
            const pytestOwnership = await registry.resolveProjectOwnership(pytestProject, pytestReq);

            assert.strictEqual(behaveOwnership.status, 'resolved');
            if (behaveOwnership.status === 'resolved') {
                assert.strictEqual(behaveOwnership.frameworkId, 'behave');
                assert.strictEqual(behaveOwnership.source, 'static_evidence');
                assert.strictEqual(behaveOwnership.confidence, 'high');
            }

            assert.strictEqual(pytestOwnership.status, 'resolved');
            if (pytestOwnership.status === 'resolved') {
                assert.strictEqual(pytestOwnership.frameworkId, 'pytest-bdd');
                assert.strictEqual(pytestOwnership.source, 'static_evidence');
                assert.strictEqual(pytestOwnership.confidence, 'high');
            }

            // Feature routing uses cached per-project evidence without contaminating the sibling root
            const behaveFeature = ResourceIdentity.getCanonicalUriString(
                vscode.Uri.file(path.join(BEHAVE_FIXTURE_DIR, 'features', 'core_parity.feature'))
            );
            const pytestFeature = ResourceIdentity.getCanonicalUriString(
                vscode.Uri.file(path.join(PYTEST_BDD_FIXTURE_DIR, 'features', 'core_parsers.feature'))
            );
            const projects = [behaveProject, pytestProject];

            const behaveFeatureOwner = registry.resolveFeatureOwnership(behaveFeature, projects);
            const pytestFeatureOwner = registry.resolveFeatureOwnership(pytestFeature, projects);

            assert.strictEqual(behaveFeatureOwner.status, 'resolved');
            if (behaveFeatureOwner.status === 'resolved') {
                assert.strictEqual(behaveFeatureOwner.frameworkId, 'behave');
            }
            assert.strictEqual(pytestFeatureOwner.status, 'resolved');
            if (pytestFeatureOwner.status === 'resolved') {
                assert.strictEqual(pytestFeatureOwner.frameworkId, 'pytest-bdd');
            }

            // ExecutionAdapterRegistry.resolveForOwnership resolves Behave cleanly AND refuses to fall back to Behave for pytest-bdd
            const behaveExec = execRegistry.resolveForOwnership(behaveFeatureOwner);
            assert.strictEqual(behaveExec.kind, 'resolved');
            if (behaveExec.kind === 'resolved') {
                assert.strictEqual(behaveExec.adapter.frameworkKey, 'behave');
            }

            const pytestExec = execRegistry.resolveForOwnership(pytestFeatureOwner);
            assert.strictEqual(
                pytestExec.kind,
                'unregistered_framework',
                'pytest-bdd ownership must never silently fall back to Behave when no pytest-bdd execution adapter is registered'
            );
            if (pytestExec.kind === 'unregistered_framework') {
                assert.strictEqual(pytestExec.frameworkId, 'pytest-bdd');
                assert.ok(pytestExec.message.includes('will not fall back to Behave'));
            }

            // Routing diagnostics surface clear, deterministic mixed-root output
            const diagnostics = registry.inspectRoutingDiagnostics(projects, [behaveFeature, pytestFeature]);
            assert.strictEqual(diagnostics.length, 4);
            const formatted = formatFrameworkRoutingDiagnostics(diagnostics);
            assert.ok(formatted.includes('[RESOLVED] behave_project -> behave'));
            assert.ok(formatted.includes('[RESOLVED] pytest_bdd_project -> pytest-bdd'));
        } finally {
            pytestBddDisp.dispose();
        }
    });

    test('both frameworks installed in one project requires explicit selection and never silently falls back to Behave', async () => {
        const registry = createDefaultFrameworkRegistry();
        const execRegistry = registry.createExecutionAdapterRegistry();
        const pytestBddDisp = registry.register(createStaticPytestBddDetectorAdapter());

        try {
            const combinedRoot = 'file:///workspace/hybrid-project';
            const hybridReq: ProjectDetectionRequest = {
                workspaceRootCanonicalUri: combinedRoot,
                fileScheme: 'file',
                candidateRelativePaths: [
                    'behave.ini',
                    'features/steps/common.py',
                    'pyproject.toml',
                    'conftest.py',
                    'tests/test_hybrid.py'
                ]
            };

            // 1. Without explicit configuration -> ambiguous (requires selection)
            const ambiguous = await registry.resolveProjectOwnership(
                { projectRootCanonicalUri: combinedRoot, label: 'hybrid' },
                hybridReq
            );
            assert.strictEqual(ambiguous.status, 'ambiguous');
            if (ambiguous.status === 'ambiguous') {
                assert.strictEqual(ambiguous.code, 'MULTIPLE_STATIC_FRAMEWORKS');
                assert.strictEqual(ambiguous.requiresSelection, true);
                assert.deepStrictEqual(ambiguous.candidateFrameworkIds, ['behave', 'pytest-bdd']);
            }

            // Ambiguous project must NOT fall back to Behave
            const ambiguousExec = execRegistry.resolveForOwnership(ambiguous);
            assert.strictEqual(ambiguousExec.kind, 'ambiguous');

            // 2. Explicit pytest-bdd override wins over Behave markers and never falls back to Behave
            const explicitPytest = await registry.resolveProjectOwnership(
                {
                    projectRootCanonicalUri: combinedRoot,
                    label: 'hybrid',
                    explicitFramework: 'pytest-bdd'
                },
                hybridReq
            );
            assert.strictEqual(explicitPytest.status, 'resolved');
            if (explicitPytest.status === 'resolved') {
                assert.strictEqual(explicitPytest.frameworkId, 'pytest-bdd');
                assert.strictEqual(explicitPytest.source, 'explicit_project_override');
                assert.strictEqual(explicitPytest.confidence, 'explicit');
            }

            const explicitPytestExec = execRegistry.resolveForOwnership(explicitPytest);
            assert.strictEqual(explicitPytestExec.kind, 'unregistered_framework');
            if (explicitPytestExec.kind === 'unregistered_framework') {
                assert.strictEqual(explicitPytestExec.frameworkId, 'pytest-bdd');
            }

            // 3. Explicit behave override wins cleanly
            const explicitBehave = await registry.resolveProjectOwnership(
                {
                    projectRootCanonicalUri: combinedRoot,
                    label: 'hybrid',
                    explicitFramework: 'behave'
                },
                hybridReq
            );
            assert.strictEqual(explicitBehave.status, 'resolved');
            if (explicitBehave.status === 'resolved') {
                assert.strictEqual(explicitBehave.frameworkId, 'behave');
                assert.strictEqual(explicitBehave.source, 'explicit_project_override');
            }
            const explicitBehaveExec = execRegistry.resolveForOwnership(explicitBehave);
            assert.strictEqual(explicitBehaveExec.kind, 'resolved');
        } finally {
            pytestBddDisp.dispose();
        }
    });

    test('nested roots and sibling prefix boundaries resolve to the deepest owning project across platforms', () => {
        const linuxOpts = { platform: 'linux' as NodeJS.Platform };
        const projects: FrameworkProjectDescriptor[] = [
            {
                projectRootCanonicalUri: 'file:///monorepo',
                label: 'monorepo-root',
                explicitFramework: 'behave'
            },
            {
                projectRootCanonicalUri: 'file:///monorepo/services/payments',
                label: 'payments-pytest-bdd',
                explicitFramework: 'pytest-bdd'
            },
            {
                projectRootCanonicalUri: 'file:///monorepo-extra',
                label: 'monorepo-extra',
                staticEvidence: []
            }
        ];

        const outerFeat = 'file:///monorepo/features/login.feature';
        const nestedFeat = 'file:///monorepo/services/payments/features/refund.feature';
        const siblingPrefixFeat = 'file:///monorepo-extra/features/other.feature';
        const outsideFeat = 'file:///standalone/scratch.feature';

        assert.strictEqual(
            resolveOwningProjectDescriptor(nestedFeat, projects, linuxOpts)?.label,
            'payments-pytest-bdd'
        );
        assert.strictEqual(
            resolveOwningProjectDescriptor(outerFeat, projects, linuxOpts)?.label,
            'monorepo-root'
        );
        assert.strictEqual(
            resolveOwningProjectDescriptor(siblingPrefixFeat, projects, linuxOpts)?.label,
            'monorepo-extra'
        );
        assert.strictEqual(resolveOwningProjectDescriptor(outsideFeat, projects, linuxOpts), undefined);

        const outerOwner = resolveFeatureFrameworkOwnership(outerFeat, projects, { uriOptions: linuxOpts });
        const nestedOwner = resolveFeatureFrameworkOwnership(nestedFeat, projects, { uriOptions: linuxOpts });
        const siblingOwner = resolveFeatureFrameworkOwnership(siblingPrefixFeat, projects, { uriOptions: linuxOpts });
        const outsideOwner = resolveFeatureFrameworkOwnership(outsideFeat, projects, { uriOptions: linuxOpts });

        assert.strictEqual(outerOwner.status, 'resolved');
        if (outerOwner.status === 'resolved') {
            assert.strictEqual(outerOwner.frameworkId, 'behave');
        }
        assert.strictEqual(nestedOwner.status, 'resolved');
        if (nestedOwner.status === 'resolved') {
            assert.strictEqual(nestedOwner.frameworkId, 'pytest-bdd');
            assert.strictEqual(nestedOwner.projectRootCanonicalUri, 'file:///monorepo/services/payments');
        }
        assert.strictEqual(siblingOwner.status, 'unknown');
        if (siblingOwner.status === 'unknown') {
            assert.strictEqual(siblingOwner.code, 'MISSING_CONFIGURATION');
        }
        assert.strictEqual(outsideOwner.status, 'unknown');
        if (outsideOwner.status === 'unknown') {
            assert.strictEqual(outsideOwner.code, 'NO_OWNING_PROJECT');
        }

        // Cross-platform Windows drive casing & remote URI authority isolation
        const winOpts = { platform: 'win32' as NodeJS.Platform };
        const winProjects: FrameworkProjectDescriptor[] = [
            { projectRootCanonicalUri: 'C:\\Work\\Monorepo', explicitFramework: 'behave' },
            { projectRootCanonicalUri: 'c:/work/monorepo/sub-pytest', explicitFramework: 'pytest-bdd' },
            { projectRootCanonicalUri: 'vscode-remote://ssh-remote+HostA/repo', explicitFramework: 'pytest-bdd' }
        ];
        const winNested = resolveFeatureFrameworkOwnership(
            'file:///C%3A/WORK/MONOREPO/SUB-PYTEST/features/checkout.feature',
            winProjects,
            { uriOptions: winOpts }
        );
        assert.strictEqual(winNested.status, 'resolved');
        if (winNested.status === 'resolved') {
            assert.strictEqual(winNested.frameworkId, 'pytest-bdd');
        }
        const wrongRemoteHost = resolveFeatureFrameworkOwnership(
            'vscode-remote://ssh-remote+HostB/repo/features/checkout.feature',
            winProjects,
            { uriOptions: winOpts }
        );
        assert.strictEqual(wrongRemoteHost.status, 'unknown');
    });

    test('same feature referenced by two bindings handles both multi-framework conflicts and same-framework multi-bindings accurately', () => {
        const linuxOpts = { platform: 'linux' as NodeJS.Platform };
        const sharedFeature = 'file:///repo/features/shared.feature';
        const otherFeature = 'file:///repo/features/other.feature';

        // 1. Same feature referenced by two bindings from DIFFERENT frameworks -> ambiguous
        const crossFrameworkProject: FrameworkProjectDescriptor = {
            projectRootCanonicalUri: 'file:///repo',
            staticEvidence: [
                okResult('behave', { frameworkId: 'behave', detected: false, confidence: 'none', reasons: [] }),
                okResult('pytest-bdd', { frameworkId: 'pytest-bdd', detected: false, confidence: 'none', reasons: [] })
            ],
            featureBindings: [
                {
                    featureCanonicalUri: sharedFeature,
                    frameworkId: 'behave',
                    bindingId: 'behave::features/shared.feature'
                },
                {
                    featureCanonicalUri: sharedFeature,
                    frameworkId: 'pytest-bdd',
                    bindingId: 'tests/test_shared.py::test_shared_scenario'
                }
            ]
        };

        const conflict = resolveFeatureFrameworkOwnership(
            sharedFeature,
            [crossFrameworkProject],
            { uriOptions: linuxOpts }
        );
        assert.strictEqual(conflict.status, 'ambiguous');
        if (conflict.status === 'ambiguous') {
            assert.strictEqual(conflict.code, 'CONFLICTING_FEATURE_BINDINGS');
            assert.strictEqual(conflict.requiresSelection, true);
            assert.deepStrictEqual(conflict.candidateFrameworkIds, ['behave', 'pytest-bdd']);
            assert.strictEqual(conflict.bindingIds.length, 2);
        }

        // Explicit per-feature override (using relative path) resolves ONLY that feature cleanly
        const overriddenProject: FrameworkProjectDescriptor = {
            ...crossFrameworkProject,
            featureFrameworkOverrides: {
                'features/shared.feature': 'pytest-bdd'
            }
        };
        const resolvedOverride = resolveFeatureFrameworkOwnership(
            sharedFeature,
            [overriddenProject],
            { uriOptions: linuxOpts }
        );
        assert.strictEqual(resolvedOverride.status, 'resolved');
        if (resolvedOverride.status === 'resolved') {
            assert.strictEqual(resolvedOverride.frameworkId, 'pytest-bdd');
            assert.strictEqual(resolvedOverride.source, 'explicit_feature_override');
            assert.deepStrictEqual(resolvedOverride.bindingIds, ['tests/test_shared.py::test_shared_scenario']);
        }
        const untouchedSibling = resolveFeatureFrameworkOwnership(
            otherFeature,
            [overriddenProject],
            { uriOptions: linuxOpts }
        );
        assert.strictEqual(untouchedSibling.status, 'unknown');

        // 2. Same feature referenced by TWO bindings within the SAME framework (pytest-bdd) -> resolved with multi-binding metadata
        const multiBindingSameFramework: FrameworkProjectDescriptor = {
            projectRootCanonicalUri: 'file:///repo',
            staticEvidence: [
                okResult('pytest-bdd', { frameworkId: 'pytest-bdd', detected: true, confidence: 'high', reasons: ['Found pyproject.toml'] })
            ],
            featureBindings: [
                {
                    featureCanonicalUri: sharedFeature,
                    frameworkId: 'pytest-bdd',
                    bindingId: 'tests/test_alpha.py::test_checkout'
                },
                {
                    featureCanonicalUri: sharedFeature,
                    frameworkId: 'pytest-bdd',
                    bindingId: 'tests/test_beta.py::test_checkout_admin'
                }
            ]
        };
        const sameFwResolved = resolveFeatureFrameworkOwnership(
            sharedFeature,
            [multiBindingSameFramework],
            { uriOptions: linuxOpts }
        );
        assert.strictEqual(sameFwResolved.status, 'resolved');
        if (sameFwResolved.status === 'resolved') {
            assert.strictEqual(sameFwResolved.frameworkId, 'pytest-bdd');
            assert.strictEqual(sameFwResolved.source, 'static_binding');
            assert.strictEqual(sameFwResolved.hasMultipleBindings, true);
            assert.deepStrictEqual(sameFwResolved.bindingIds, [
                'tests/test_alpha.py::test_checkout',
                'tests/test_beta.py::test_checkout_admin'
            ]);
            assert.ok(sameFwResolved.notes.some(n => n.includes('2 \'pytest-bdd\' bindings')));
        }

        // 3. Project static evidence says Behave, but feature has a pytest-bdd binding -> ambiguous PROJECT_FEATURE_CONFLICT
        const projectVsFeatureConflict: FrameworkProjectDescriptor = {
            projectRootCanonicalUri: 'file:///repo',
            staticEvidence: [
                okResult('behave', { frameworkId: 'behave', detected: true, confidence: 'high', reasons: ['Found behave.ini'] })
            ],
            featureBindings: [
                {
                    featureCanonicalUri: sharedFeature,
                    frameworkId: 'pytest-bdd',
                    bindingId: 'tests/test_shared.py::test_shared'
                }
            ]
        };
        const mismatch = resolveFeatureFrameworkOwnership(
            sharedFeature,
            [projectVsFeatureConflict],
            { uriOptions: linuxOpts }
        );
        assert.strictEqual(mismatch.status, 'ambiguous');
        if (mismatch.status === 'ambiguous') {
            assert.strictEqual(mismatch.code, 'PROJECT_FEATURE_CONFLICT');
            assert.deepStrictEqual(mismatch.candidateFrameworkIds, ['behave', 'pytest-bdd']);
        }
    });

    test('missing configuration, low-confidence evidence, invalid explicit override, and detector errors produce distinct outcomes', () => {
        const known = ['behave', 'pytest-bdd'];
        const execRegistry = createDefaultFrameworkRegistry().createExecutionAdapterRegistry();

        // Missing configuration & no static evidence -> unknown (MISSING_CONFIGURATION)
        const missing = resolveProjectFrameworkOwnership(
            { projectRootCanonicalUri: 'file:///repo/empty' },
            { knownFrameworkIds: known }
        );
        assert.strictEqual(missing.status, 'unknown');
        if (missing.status === 'unknown') {
            assert.strictEqual(missing.code, 'MISSING_CONFIGURATION');
        }
        assert.strictEqual(execRegistry.resolveForOwnership(missing).kind, 'unknown');

        // Probed with zero markers -> unknown (NO_STATIC_EVIDENCE)
        const noEvidence = resolveProjectFrameworkOwnership(
            {
                projectRootCanonicalUri: 'file:///repo/plain',
                staticEvidence: [
                    okResult('behave', { frameworkId: 'behave', detected: false, confidence: 'none', reasons: [] }),
                    okResult('pytest-bdd', { frameworkId: 'pytest-bdd', detected: false, confidence: 'none', reasons: [] })
                ]
            },
            { knownFrameworkIds: known }
        );
        assert.strictEqual(noEvidence.status, 'unknown');
        if (noEvidence.status === 'unknown') {
            assert.strictEqual(noEvidence.code, 'NO_STATIC_EVIDENCE');
        }

        // Low-confidence only -> unknown (INSUFFICIENT_STATIC_EVIDENCE), not silent guess
        const lowConf = resolveProjectFrameworkOwnership(
            {
                projectRootCanonicalUri: 'file:///repo/weak',
                staticEvidence: [
                    okResult('pytest-bdd', {
                        frameworkId: 'pytest-bdd',
                        detected: true,
                        confidence: 'low',
                        reasons: ['Found generic pytest.ini without pytest-bdd marker']
                    })
                ]
            },
            { knownFrameworkIds: known }
        );
        assert.strictEqual(lowConf.status, 'unknown');
        if (lowConf.status === 'unknown') {
            assert.strictEqual(lowConf.code, 'INSUFFICIENT_STATIC_EVIDENCE');
            assert.deepStrictEqual(lowConf.candidateFrameworkIds, ['pytest-bdd']);
        }

        // Invalid explicit override -> error (INVALID_EXPLICIT_FRAMEWORK)
        const invalidOverride = resolveProjectFrameworkOwnership(
            {
                projectRootCanonicalUri: 'file:///repo/typo',
                explicitFramework: 'behave-typo'
            },
            { knownFrameworkIds: known }
        );
        assert.strictEqual(invalidOverride.status, 'error');
        if (invalidOverride.status === 'error') {
            assert.strictEqual(invalidOverride.code, 'INVALID_EXPLICIT_FRAMEWORK');
            assert.strictEqual(invalidOverride.invalidFrameworkId, 'behave-typo');
        }
        assert.strictEqual(execRegistry.resolveForOwnership(invalidOverride).kind, 'error');

        // Detector error -> error (DETECTION_ERROR), distinct from unknown & ambiguous
        const detectErr = resolveProjectFrameworkOwnership(
            {
                projectRootCanonicalUri: 'file:///repo/broken',
                staticEvidence: [
                    okResult('behave', { frameworkId: 'behave', detected: true, confidence: 'high', reasons: ['behave.ini'] }),
                    errorResult('pytest-bdd', 'DETECTION_ERROR', 'Simulated unreadable pyproject.toml')
                ]
            },
            { knownFrameworkIds: known }
        );
        assert.strictEqual(detectErr.status, 'error');
        if (detectErr.status === 'error') {
            assert.strictEqual(detectErr.code, 'DETECTION_ERROR');
            assert.strictEqual(detectErr.errors.length, 1);
        }

        // Explicit override recovers cleanly even when a detector errored
        const recovered = resolveProjectFrameworkOwnership(
            {
                projectRootCanonicalUri: 'file:///repo/broken',
                explicitFramework: 'pytest-bdd',
                staticEvidence: [
                    errorResult('pytest-bdd', 'DETECTION_ERROR', 'Simulated unreadable pyproject.toml')
                ]
            },
            { knownFrameworkIds: known }
        );
        assert.strictEqual(recovered.status, 'resolved');
        if (recovered.status === 'resolved') {
            assert.strictEqual(recovered.frameworkId, 'pytest-bdd');
            assert.strictEqual(recovered.source, 'explicit_project_override');
        }

        // Diagnostic builder formats every distinct status cleanly
        const formattedAll = formatFrameworkRoutingDiagnostics([
            buildFrameworkRoutingDiagnostic(recovered, 'broken-recovered'),
            buildFrameworkRoutingDiagnostic(missing, 'empty'),
            buildFrameworkRoutingDiagnostic(invalidOverride, 'typo'),
            buildFrameworkRoutingDiagnostic(detectErr, 'broken')
        ]);
        assert.ok(formattedAll.includes('[RESOLVED] broken-recovered -> pytest-bdd'));
        assert.ok(formattedAll.includes('[UNKNOWN:MISSING_CONFIGURATION] empty'));
        assert.ok(formattedAll.includes('[ERROR:INVALID_EXPLICIT_FRAMEWORK] typo'));
        assert.ok(formattedAll.includes('[ERROR:DETECTION_ERROR] broken'));
    });

    test('scoped caches, settings, and nested-root session execution arguments remain isolated by project and framework', () => {
        const linuxOpts = { platform: 'linux' as NodeJS.Platform };
        const cache = new ScopedProjectFrameworkCache<string>(linuxOpts);

        const rootOuter = 'file:///monorepo';
        const rootNested = 'file:///monorepo/services/payments';
        const rootOther = 'file:///other-service';

        assert.notStrictEqual(
            buildProjectFrameworkScopeKey(rootOuter, 'behave', linuxOpts),
            buildProjectFrameworkScopeKey(rootOuter, 'pytest-bdd', linuxOpts)
        );
        assert.notStrictEqual(
            buildProjectFrameworkScopeKey(rootOuter, 'behave', linuxOpts),
            buildProjectFrameworkScopeKey(rootNested, 'behave', linuxOpts)
        );

        cache.set(rootOuter, 'behave', 'outer-behave-data');
        cache.set(rootOuter, 'pytest-bdd', 'outer-pytest-data');
        cache.set(rootNested, 'pytest-bdd', 'nested-pytest-data');
        cache.set(rootOther, 'behave', 'other-behave-data');
        assert.strictEqual(cache.size, 4);

        // Invalidating outer project evicts ONLY outer project entries, preserving nested and sibling projects
        const removedOuter = cache.invalidateProject(rootOuter);
        assert.strictEqual(removedOuter, 2);
        assert.strictEqual(cache.get(rootOuter, 'behave'), undefined);
        assert.strictEqual(cache.get(rootOuter, 'pytest-bdd'), undefined);
        assert.strictEqual(cache.get(rootNested, 'pytest-bdd'), 'nested-pytest-data');
        assert.strictEqual(cache.get(rootOther, 'behave'), 'other-behave-data');

        // Invalidating a single framework evicts ONLY that framework across projects
        const removedBehave = cache.invalidateFramework('behave');
        assert.strictEqual(removedBehave, 1);
        assert.strictEqual(cache.get(rootOther, 'behave'), undefined);
        assert.strictEqual(cache.get(rootNested, 'pytest-bdd'), 'nested-pytest-data');
        assert.deepStrictEqual(cache.listScopes(), [
            { projectRootCanonicalUri: rootNested, frameworkId: 'pytest-bdd' }
        ]);

        // Scoped settings merge defaults cleanly without leaking across projects or frameworks
        interface RunnerSettings extends Record<string, unknown> {
            executable: string;
            timeoutMs: number;
        }
        const defaults: RunnerSettings = { executable: 'python', timeoutMs: 30000 };
        const settings = new ScopedProjectFrameworkSettings<RunnerSettings>(linuxOpts);
        settings.set(rootOuter, 'behave', { executable: '.venv-behave/bin/behave' });
        settings.set(rootNested, 'pytest-bdd', { executable: '.venv-pytest/bin/pytest', timeoutMs: 60000 });

        assert.deepStrictEqual(settings.getEffective(rootOuter, 'behave', defaults), {
            executable: '.venv-behave/bin/behave',
            timeoutMs: 30000
        });
        assert.deepStrictEqual(settings.getEffective(rootOuter, 'pytest-bdd', defaults), defaults);
        assert.deepStrictEqual(settings.getEffective(rootNested, 'pytest-bdd', defaults), {
            executable: '.venv-pytest/bin/pytest',
            timeoutMs: 60000
        });
        assert.deepStrictEqual(settings.getEffective(rootNested, 'behave', defaults), defaults);

        // Execution session args isolate nested roots and frameworks cleanly via deepest workspace root
        const folderOuter: vscode.WorkspaceFolder = { uri: vscode.Uri.parse(rootOuter), name: 'monorepo', index: 0 };
        const folderNested: vscode.WorkspaceFolder = { uri: vscode.Uri.parse(rootNested), name: 'payments', index: 1 };
        const origFolders = vscode.workspace.workspaceFolders;
        const outerFeat = vscode.Uri.parse('file:///monorepo/features/a.feature');
        const nestedFeat = vscode.Uri.parse('file:///monorepo/services/payments/features/b.feature');

        try {
            Object.defineProperty(vscode.workspace, 'workspaceFolders', {
                value: [folderOuter, folderNested],
                configurable: true
            });
            setSessionExecutionArgs(outerFeat, ['--tags=@outer'], 'behave');
            setSessionExecutionArgs(nestedFeat, ['-k', 'payments'], 'pytest-bdd');

            assert.deepStrictEqual(getSessionExecutionArgs(outerFeat, 'behave'), ['--tags=@outer']);
            assert.strictEqual(getSessionExecutionArgs(outerFeat, 'pytest-bdd'), undefined);
            assert.deepStrictEqual(getSessionExecutionArgs(nestedFeat, 'pytest-bdd'), ['-k', 'payments']);
            assert.strictEqual(getSessionExecutionArgs(nestedFeat, 'behave'), undefined);
        } finally {
            clearSessionExecutionArgs(outerFeat, 'behave');
            clearSessionExecutionArgs(nestedFeat, 'pytest-bdd');
            Object.defineProperty(vscode.workspace, 'workspaceFolders', {
                value: origFolders,
                configurable: true
            });
        }
    });
});
