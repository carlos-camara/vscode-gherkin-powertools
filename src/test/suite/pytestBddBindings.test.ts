import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { parseGherkin } from '../../parser';
import {
    extractFeatureIdentitiesFromGherkinDocument,
    ExtractedFeatureScenarioIdentities
} from '../../frameworks/identities';
import { resolveFeatureFrameworkOwnership } from '../../frameworks/ownership';
import {
    buildPytestBddBindingGraph,
    extractPytestBddFeaturesBaseDir,
    extractPytestBddModuleBindings,
    getFeatureBindingState,
    getModuleBindings,
    getScenarioBindings,
    resolveConfiguredFeaturesBaseDir,
    toFeatureFrameworkBindings
} from '../../frameworks/pytestBddBindings';

const REPO_ROOT = path.resolve(__dirname, '../../../');
const PYTEST_BDD_FIXTURE_ROOT = path.join(
    REPO_ROOT,
    'src',
    'test',
    'fixtures',
    'python-bdd',
    'pytest_bdd_project'
);

async function parseFeatureForFixture(
    featureUri: string,
    gherkinText: string
): Promise<readonly ExtractedFeatureScenarioIdentities[]> {
    const parsed = await parseGherkin(gherkinText);
    assert.ok(parsed.document, `Expected Gherkin document to parse cleanly for ${featureUri}`);
    assert.strictEqual(parsed.errors.length, 0, `Expected 0 parse errors for ${featureUri}`);
    return extractFeatureIdentitiesFromGherkinDocument(featureUri, parsed.document);
}

suite('pytest-bdd Scenario Bindings Resolver', () => {
    test('resolves real committed pytest_bdd_project fixtures accurately without code execution', async () => {
        const pyprojectPath = path.join(PYTEST_BDD_FIXTURE_ROOT, 'pyproject.toml');
        const featureRelPaths = [
            'features/core_parity.feature',
            'features/outlines_and_duplicates.feature',
            'features/nested_scope.feature'
        ];
        const moduleRelPaths = [
            'tests/test_core_parity.py',
            'tests/nested/test_nested_scope.py',
            'tests/test_ordinary_sentinel.py'
        ];

        const features = await Promise.all(
            featureRelPaths.map(async rel => {
                const abs = path.join(PYTEST_BDD_FIXTURE_ROOT, rel);
                const text = fs.readFileSync(abs, 'utf8');
                const scenarios = await parseFeatureForFixture(abs, text);
                return { uri: abs, relativePath: rel, scenarios };
            })
        );

        const modules = moduleRelPaths.map(rel => {
            const abs = path.join(PYTEST_BDD_FIXTURE_ROOT, rel);
            return {
                uri: abs,
                relativePath: rel,
                source: fs.readFileSync(abs, 'utf8')
            };
        });

        const graph = buildPytestBddBindingGraph({
            projectRootUri: PYTEST_BDD_FIXTURE_ROOT,
            configFiles: [
                {
                    fileName: 'pyproject.toml',
                    content: fs.readFileSync(pyprojectPath, 'utf8')
                }
            ],
            features,
            modules
        });

        assert.strictEqual(graph.configuredFeaturesBaseDir, 'features');
        assert.strictEqual(graph.configuredFeaturesBaseDirSource, 'pyproject.toml');
        assert.strictEqual(graph.hasDynamicBindings, false);
        assert.strictEqual(graph.dynamicBindings.length, 0);
        assert.strictEqual(graph.diagnostics.length, 0);

        // 1. core_parity.feature: 10 scenarios bulk-bound from tests/test_core_parity.py
        const corePath = path.join(PYTEST_BDD_FIXTURE_ROOT, 'features/core_parity.feature');
        const coreState = getFeatureBindingState(graph, corePath);
        assert.ok(coreState);
        assert.strictEqual(coreState.status, 'bound');
        assert.strictEqual(coreState.runnable, true);
        assert.strictEqual(coreState.mayBeBoundDynamically, false);
        assert.strictEqual(coreState.totalScenarioCount, 10);
        assert.strictEqual(coreState.boundScenarioCount, 10);
        assert.strictEqual(coreState.unboundScenarioCount, 0);
        assert.strictEqual(coreState.logicalCaseCount, 10);
        assert.ok(coreState.bindings.every(b => b.bindingKind === 'scenarios_bulk'));
        assert.ok(coreState.bindings.every(b => b.baseDirSource === 'config'));

        // 2. outlines_and_duplicates.feature: Shared name + 2-block Scenario Outline (5 rows total)
        const outlinesPath = path.join(PYTEST_BDD_FIXTURE_ROOT, 'features/outlines_and_duplicates.feature');
        const outlinesState = getFeatureBindingState(graph, outlinesPath);
        assert.ok(outlinesState);
        assert.strictEqual(outlinesState.status, 'bound');
        assert.strictEqual(outlinesState.runnable, true);
        assert.strictEqual(outlinesState.totalScenarioCount, 2);
        assert.strictEqual(outlinesState.boundScenarioCount, 2);
        // 1 plain scenario ("Shared name") + 5 Examples rows (3 standard + 2 duplicate-value discount rows)
        assert.strictEqual(outlinesState.logicalCaseCount, 6);

        const outlineBindings = getScenarioBindings(
            graph,
            outlinesPath,
            'Multi-block pricing check with duplicate rows'
        );
        assert.strictEqual(outlineBindings.length, 1);
        assert.strictEqual(outlineBindings[0].scenario.isOutline, true);
        assert.strictEqual(outlineBindings[0].exampleRows.length, 5);
        assert.strictEqual(outlineBindings[0].logicalCases.length, 5);
        const outlineLogicalIds = new Set(outlineBindings[0].logicalCases.map(c => c.id));
        assert.strictEqual(
            outlineLogicalIds.size,
            5,
            'Duplicate example row values must retain distinct logical case identities'
        );

        // 3. "Shared name" across two features must stay distinct
        const sharedCore = getScenarioBindings(graph, corePath, 'Shared name');
        const sharedOutlines = getScenarioBindings(graph, outlinesPath, 'Shared name');
        assert.strictEqual(sharedCore.length, 1);
        assert.strictEqual(sharedOutlines.length, 1);
        assert.notStrictEqual(sharedCore[0].scenario.id, sharedOutlines[0].scenario.id);
        assert.notStrictEqual(sharedCore[0].logicalCases[0].id, sharedOutlines[0].logicalCases[0].id);

        // 4. nested_scope.feature: explicitly bound via @scenario to test_nested_fixture_override
        const nestedPath = path.join(PYTEST_BDD_FIXTURE_ROOT, 'features/nested_scope.feature');
        const nestedState = getFeatureBindingState(graph, nestedPath);
        assert.ok(nestedState);
        assert.strictEqual(nestedState.status, 'bound');
        assert.strictEqual(nestedState.runnable, true);
        assert.strictEqual(nestedState.bindings.length, 1);

        const nestedBinding = getScenarioBindings(
            graph,
            nestedPath,
            'Nested conftest overrides root account tier fixture'
        )[0];
        assert.ok(nestedBinding);
        assert.strictEqual(nestedBinding.bindingKind, 'scenario_decorator');
        assert.strictEqual(nestedBinding.functionName, 'test_nested_conftest_override');
        assert.ok(nestedBinding.functionRange);
        assert.strictEqual(nestedBinding.navigationRange.startLine, nestedBinding.functionRange.startLine);
        assert.ok(nestedBinding.declarationRange.startLine < nestedBinding.functionRange.startLine);

        // 5. Ordinary pytest sentinel produces zero BDD bindings
        const sentinelPath = path.join(PYTEST_BDD_FIXTURE_ROOT, 'tests/test_ordinary_sentinel.py');
        const sentinelInfo = getModuleBindings(graph, sentinelPath);
        assert.strictEqual(sentinelInfo.bindings.length, 0);
        assert.strictEqual(sentinelInfo.dynamicBindings.length, 0);
        assert.strictEqual(sentinelInfo.diagnostics.length, 0);
    });

    test('extracts bdd_features_base_dir across pytest config formats and honors precedence', () => {
        assert.strictEqual(
            extractPytestBddFeaturesBaseDir(
                'pyproject.toml',
                `
[tool.pytest.ini_options]
bdd_features_base_dir = "specs/features" # inline comment
`
            ),
            'specs/features'
        );

        assert.strictEqual(
            extractPytestBddFeaturesBaseDir(
                'pyproject.toml',
                `
[tool.pytest]
bdd_features_base_dir = 'bdd_specs'
`
            ),
            'bdd_specs'
        );

        assert.strictEqual(
            extractPytestBddFeaturesBaseDir(
                'pytest.ini',
                `
[pytest]
bdd_features_base_dir = features/ini_root
`
            ),
            'features/ini_root'
        );

        assert.strictEqual(
            extractPytestBddFeaturesBaseDir(
                'setup.cfg',
                `
[tool:pytest]
bdd_features_base_dir = features/setup_root
`
            ),
            'features/setup_root'
        );

        assert.strictEqual(
            extractPytestBddFeaturesBaseDir(
                'tox.ini',
                `
[pytest]
bdd_features_base_dir = features/tox_root
`
            ),
            'features/tox_root'
        );

        // Ignores keys outside pytest sections
        assert.strictEqual(
            extractPytestBddFeaturesBaseDir(
                'pyproject.toml',
                `
[tool.other]
bdd_features_base_dir = "wrong"
`
            ),
            undefined
        );

        const resolved = resolveConfiguredFeaturesBaseDir([
            { fileName: 'setup.cfg', content: '[tool:pytest]\nbdd_features_base_dir = from_setup\n' },
            { fileName: 'pyproject.toml', content: '[tool.pytest.ini_options]\nbdd_features_base_dir = "from_pyproject"\n' },
            { fileName: 'pytest.ini', content: '[pytest]\nbdd_features_base_dir = from_pytest_ini\n' }
        ]);
        assert.deepStrictEqual(resolved, { value: 'from_pytest_ini', sourceFile: 'pytest.ini' });
    });

    test('explicit @scenario precedes bulk scenarios() in same module without suppressing distinct modules', async () => {
        const root = '/workspace/shop';
        const checkoutUri = `${root}/features/checkout.feature`;
        const checkoutScenarios = await parseFeatureForFixture(
            checkoutUri,
            `Feature: Checkout
  Scenario: Express checkout
    Given an express cart
  Scenario: Standard checkout
    Given a standard cart
`
        );

        const modA = `${root}/tests/test_checkout.py`;
        const modB = `${root}/tests/test_checkout_mobile.py`;

        const graph = buildPytestBddBindingGraph({
            projectRootUri: root,
            featuresBaseDir: 'features',
            features: [{ uri: checkoutUri, relativePath: 'features/checkout.feature', scenarios: checkoutScenarios }],
            modules: [
                {
                    uri: modA,
                    relativePath: 'tests/test_checkout.py',
                    source: `from pytest_bdd import scenario, scenarios

@scenario("checkout.feature", "Express checkout")
def test_express_custom():
    pass

scenarios("checkout.feature")
`
                },
                {
                    uri: modB,
                    relativePath: 'tests/test_checkout_mobile.py',
                    source: `from pytest_bdd import scenario

@scenario("checkout.feature", "Express checkout")
def test_express_mobile():
    pass
`
                }
            ]
        });

        assert.strictEqual(graph.suppressedBulkBindingCount, 1);

        const expressBindings = getScenarioBindings(graph, checkoutUri, 'Express checkout');
        assert.strictEqual(
            expressBindings.length,
            2,
            'Expected explicit binding from modA plus explicit binding from modB, with zero duplicate bulk binding from modA'
        );
        assert.ok(expressBindings.every(b => b.bindingKind === 'scenario_decorator'));
        assert.deepStrictEqual(
            expressBindings.map(b => b.functionName).sort(),
            ['test_express_custom', 'test_express_mobile']
        );
        assert.notStrictEqual(expressBindings[0].binding.id, expressBindings[1].binding.id);
        assert.notStrictEqual(expressBindings[0].logicalCases[0].id, expressBindings[1].logicalCases[0].id);

        const standardBindings = getScenarioBindings(graph, checkoutUri, 'Standard checkout');
        assert.strictEqual(standardBindings.length, 1);
        assert.strictEqual(standardBindings[0].bindingKind, 'scenarios_bulk');
        assert.strictEqual(standardBindings[0].moduleRelativePath, 'tests/test_checkout.py');
    });

    test('resolves multiple paths, directory targets, call-level features_base_dir, and module-relative defaults', async () => {
        const root = '/workspace/multi';
        const fAuth = `${root}/specs/auth/login.feature`;
        const fPay1 = `${root}/specs/billing/invoice.feature`;
        const fPay2 = `${root}/specs/billing/refund.feature`;
        const fLocal = `${root}/tests/local/inline.feature`;

        const features = [
            {
                uri: fAuth,
                relativePath: 'specs/auth/login.feature',
                scenarios: await parseFeatureForFixture(fAuth, 'Feature: Auth\n  Scenario: Login\n    Given a user\n')
            },
            {
                uri: fPay1,
                relativePath: 'specs/billing/invoice.feature',
                scenarios: await parseFeatureForFixture(fPay1, 'Feature: Billing\n  Scenario: Invoice\n    Given an order\n')
            },
            {
                uri: fPay2,
                relativePath: 'specs/billing/refund.feature',
                scenarios: await parseFeatureForFixture(fPay2, 'Feature: Refund\n  Scenario: Refund\n    Given a payment\n')
            },
            {
                uri: fLocal,
                relativePath: 'tests/local/inline.feature',
                scenarios: await parseFeatureForFixture(fLocal, 'Feature: Local\n  Scenario: Local run\n    Given local state\n')
            }
        ];

        const graph = buildPytestBddBindingGraph({
            projectRootUri: root,
            features,
            modules: [
                {
                    uri: `${root}/tests/test_all.py`,
                    relativePath: 'tests/test_all.py',
                    source: `from pytest_bdd import scenarios
scenarios("auth/login.feature", "billing", features_base_dir="specs")
`
                },
                {
                    uri: `${root}/tests/local/test_local.py`,
                    relativePath: 'tests/local/test_local.py',
                    source: `from pytest_bdd import scenarios
scenarios("inline.feature")
`
                }
            ]
        });

        assert.strictEqual(graph.diagnostics.length, 0);
        assert.strictEqual(getFeatureBindingState(graph, fAuth)?.status, 'bound');
        assert.strictEqual(getFeatureBindingState(graph, fAuth)?.bindings[0].resolvedFromDirectory, false);
        assert.strictEqual(getFeatureBindingState(graph, fAuth)?.bindings[0].baseDirSource, 'call_argument');

        assert.strictEqual(getFeatureBindingState(graph, fPay1)?.status, 'bound');
        assert.strictEqual(getFeatureBindingState(graph, fPay1)?.bindings[0].resolvedFromDirectory, true);
        assert.strictEqual(getFeatureBindingState(graph, fPay2)?.status, 'bound');
        assert.strictEqual(getFeatureBindingState(graph, fPay2)?.bindings[0].resolvedFromDirectory, true);

        assert.strictEqual(getFeatureBindingState(graph, fLocal)?.status, 'bound');
        assert.strictEqual(getFeatureBindingState(graph, fLocal)?.bindings[0].baseDirSource, 'module_directory');

        // Overlapping file + directory target in same module deduplicates cleanly
        const overlapGraph = buildPytestBddBindingGraph({
            projectRootUri: root,
            featuresBaseDir: 'specs',
            features,
            modules: [
                {
                    uri: `${root}/tests/test_overlap.py`,
                    relativePath: 'tests/test_overlap.py',
                    source: `from pytest_bdd import scenarios
scenarios("billing/invoice.feature", "billing")
`
                }
            ]
        });
        assert.strictEqual(getFeatureBindingState(overlapGraph, fPay1)?.bindings.length, 1);
        assert.strictEqual(getFeatureBindingState(overlapGraph, fPay2)?.bindings.length, 1);
        assert.ok(overlapGraph.diagnostics.some(d => d.code === 'duplicate_bulk_target'));
    });

    test('distinguishes bound, partially bound, and unbound features and flags dynamic bindings explicitly', async () => {
        const root = '/workspace/states';
        const fPartial = `${root}/features/partial.feature`;
        const fUnbound = `${root}/features/unbound.feature`;

        const features = [
            {
                uri: fPartial,
                relativePath: 'features/partial.feature',
                scenarios: await parseFeatureForFixture(
                    fPartial,
                    `Feature: Partial
  Scenario: Bound case
    Given a bound case
  Scenario: Unbound case
    Given an unbound case
`
                )
            },
            {
                uri: fUnbound,
                relativePath: 'features/unbound.feature',
                scenarios: await parseFeatureForFixture(
                    fUnbound,
                    `Feature: Unbound
  Scenario: Orphan scenario
    Given nobody binds me
`
                )
            }
        ];

        // Case A: no dynamic bindings anywhere
        const staticOnlyGraph = buildPytestBddBindingGraph({
            projectRootUri: root,
            featuresBaseDir: 'features',
            features,
            modules: [
                {
                    uri: `${root}/tests/test_partial.py`,
                    relativePath: 'tests/test_partial.py',
                    source: `from pytest_bdd import scenario

@scenario("partial.feature", "Bound case")
def test_bound_case():
    pass
`
                }
            ]
        });

        const partialState = getFeatureBindingState(staticOnlyGraph, fPartial);
        assert.ok(partialState);
        assert.strictEqual(partialState.status, 'partially_bound');
        assert.strictEqual(partialState.runnable, true);
        assert.strictEqual(partialState.boundScenarioCount, 1);
        assert.strictEqual(partialState.unboundScenarioCount, 1);
        assert.strictEqual(partialState.unboundScenarioIds.length, 1);
        assert.strictEqual(partialState.mayBeBoundDynamically, false);

        const unboundState = getFeatureBindingState(staticOnlyGraph, fUnbound);
        assert.ok(unboundState);
        assert.strictEqual(unboundState.status, 'unbound');
        assert.strictEqual(unboundState.runnable, false);
        assert.strictEqual(unboundState.mayBeBoundDynamically, false);

        // Case B: dynamic bindings present -> remain explicitly dynamic and flag unbound features
        const dynamicGraph = buildPytestBddBindingGraph({
            projectRootUri: root,
            featuresBaseDir: 'features',
            features,
            modules: [
                {
                    uri: `${root}/tests/test_dynamic.py`,
                    relativePath: 'tests/test_dynamic.py',
                    source: `from pytest_bdd import scenario, scenarios

FEATURE_VAR = "unbound.feature"
scenarios("partial.feature", FEATURE_VAR, f"{FEATURE_VAR}", *EXTRA_PATHS)
scenarios("partial.feature", features_base_dir=BASE_DIR)

@scenario(FEATURE_VAR, "Orphan scenario")
def test_dyn_feature():
    pass

@scenario("unbound.feature", SCENARIO_NAME)
def test_dyn_name():
    pass
`
                }
            ]
        });

        assert.strictEqual(dynamicGraph.hasDynamicBindings, true);
        // 3 dynamic args in first scenarios(), 1 dynamic features_base_dir, 2 dynamic @scenario decorators
        assert.strictEqual(dynamicGraph.dynamicBindings.length, 6);
        assert.ok(dynamicGraph.dynamicBindings.every(d => d.requiresTrustedCollection === true));
        assert.ok(dynamicGraph.dynamicBindings.some(d => d.reason === 'dynamic_feature_path'));
        assert.ok(dynamicGraph.dynamicBindings.some(d => d.reason === 'interpolated_fstring'));
        assert.ok(dynamicGraph.dynamicBindings.some(d => d.reason === 'starred_argument'));
        assert.ok(dynamicGraph.dynamicBindings.some(d => d.reason === 'dynamic_features_base_dir'));
        assert.ok(dynamicGraph.dynamicBindings.some(d => d.reason === 'dynamic_scenario_name'));

        // Static arg in mixed `scenarios("partial.feature", FEATURE_VAR)` still resolved!
        assert.strictEqual(getFeatureBindingState(dynamicGraph, fPartial)?.status, 'bound');
        // Unbound feature is NOT guessed as bound, but explicitly marks mayBeBoundDynamically
        const dynUnboundState = getFeatureBindingState(dynamicGraph, fUnbound);
        assert.ok(dynUnboundState);
        assert.strictEqual(dynUnboundState.status, 'unbound');
        assert.strictEqual(dynUnboundState.runnable, false);
        assert.strictEqual(dynUnboundState.mayBeBoundDynamically, true);
    });

    test('reports missing feature files, missing scenario names, duplicate scenario names, and path traversal', async () => {
        const root = '/workspace/diagnostics';
        const dupUri = `${root}/features/duplicates.feature`;
        const dupScenarios = await parseFeatureForFixture(
            dupUri,
            `Feature: Duplicate Names
  Scenario: Repeated title
    Given first occurrence
  Scenario: Repeated title
    Given second occurrence
`
        );

        const graph = buildPytestBddBindingGraph({
            projectRootUri: root,
            featuresBaseDir: 'features',
            features: [{ uri: dupUri, relativePath: 'features/duplicates.feature', scenarios: dupScenarios }],
            modules: [
                {
                    uri: `${root}/tests/test_errors.py`,
                    relativePath: 'tests/test_errors.py',
                    source: `from pytest_bdd import scenario, scenarios

@scenario("does_not_exist.feature", "Anything")
def test_missing_file():
    pass

@scenario("duplicates.feature", "Nonexistent scenario")
def test_missing_scenario():
    pass

@scenario("duplicates.feature", "Repeated title")
def test_duplicate_name():
    pass

@scenario("../../outside.feature", "Escape")
def test_escape():
    pass

scenarios("missing_dir", filter_=lambda feature, scenario: True)
`
                }
            ]
        });

        const codes = graph.diagnostics.map(d => d.code);
        assert.ok(codes.includes('missing_feature'));
        assert.ok(codes.includes('missing_scenario'));
        assert.ok(codes.includes('duplicate_scenario_name'));
        assert.ok(codes.includes('path_escapes_project_root'));
        assert.ok(codes.includes('bulk_custom_filter'));

        const dupDiag = graph.diagnostics.find(d => d.code === 'duplicate_scenario_name');
        assert.ok(dupDiag);
        assert.strictEqual(dupDiag.candidateScenarioIds?.length, 2);

        const dupBindings = getScenarioBindings(graph, dupUri, 'Repeated title');
        assert.strictEqual(dupBindings.length, 2);
        assert.strictEqual(dupBindings[0].scenario.scenarioOrdinal, 0);
        assert.strictEqual(dupBindings[1].scenario.scenarioOrdinal, 1);
        assert.ok(dupBindings.every(b => b.hasDuplicateScenarioNameInFeature));
        assert.notStrictEqual(dupBindings[0].logicalCases[0].id, dupBindings[1].logicalCases[0].id);

        // Ordinal lookup disambiguates duplicate scenario names cleanly
        const secondOnly = getScenarioBindings(graph, dupUri, 'Repeated title', 1);
        assert.strictEqual(secondOnly.length, 1);
        assert.strictEqual(secondOnly[0].scenario.scenarioOrdinal, 1);
    });

    test('handles aliases, qualified imports, keyword arguments, stacked decorators, and shadowing safely', () => {
        const extracted = extractPytestBddModuleBindings(`
from pytest_bdd import scenario as sc, scenarios as load_all
import pytest_bdd as bdd
import pytest

@pytest.mark.smoke
@sc(
    scenario_name="First " "scenario",
    feature_name="auth.feature",
    features_base_dir="specs"
)
async def test_aliased():
    pass

@bdd.scenario("auth.feature", "Second scenario")
def test_qualified():
    pass

load_all("bulk_a.feature", "bulk_b.feature")
bdd.scenarios("bulk_dir")

# Shadowing local names must prevent false positives
from other_lib import scenario as sc
scenarios = lambda *args: None

@sc("fake.feature", "Not pytest-bdd")
def test_shadowed():
    pass

scenarios("fake_bulk.feature")
`);

        assert.strictEqual(extracted.scenarioDecorators.length, 2);
        assert.strictEqual(extracted.scenarioDecorators[0].featurePath, 'auth.feature');
        assert.strictEqual(extracted.scenarioDecorators[0].scenarioName, 'First scenario');
        assert.strictEqual(extracted.scenarioDecorators[0].featuresBaseDir, 'specs');
        assert.strictEqual(extracted.scenarioDecorators[0].functionName, 'test_aliased');
        assert.strictEqual(extracted.scenarioDecorators[0].isAsync, true);

        assert.strictEqual(extracted.scenarioDecorators[1].featurePath, 'auth.feature');
        assert.strictEqual(extracted.scenarioDecorators[1].scenarioName, 'Second scenario');
        assert.strictEqual(extracted.scenarioDecorators[1].functionName, 'test_qualified');

        assert.strictEqual(extracted.scenariosCalls.length, 2);
        assert.deepStrictEqual(
            extracted.scenariosCalls[0].pathArgs.map(a => a.featurePath),
            ['bulk_a.feature', 'bulk_b.feature']
        );
        assert.deepStrictEqual(
            extracted.scenariosCalls[1].pathArgs.map(a => a.featurePath),
            ['bulk_dir']
        );
    });

    test('adapts resolved bindings directly into framework ownership resolution', async () => {
        const root = '/workspace/ownership';
        const fBound = `${root}/features/bound.feature`;
        const fUnbound = `${root}/features/unbound.feature`;

        const graph = buildPytestBddBindingGraph({
            projectRootUri: root,
            featuresBaseDir: 'features',
            features: [
                {
                    uri: fBound,
                    relativePath: 'features/bound.feature',
                    scenarios: await parseFeatureForFixture(fBound, 'Feature: Bound\n  Scenario: Ok\n    Given ok\n')
                },
                {
                    uri: fUnbound,
                    relativePath: 'features/unbound.feature',
                    scenarios: await parseFeatureForFixture(fUnbound, 'Feature: Unbound\n  Scenario: Nope\n    Given nope\n')
                }
            ],
            modules: [
                {
                    uri: `${root}/tests/test_bound.py`,
                    relativePath: 'tests/test_bound.py',
                    source: 'from pytest_bdd import scenarios\nscenarios("bound.feature")\n'
                }
            ]
        });

        const ownershipBindings = toFeatureFrameworkBindings(graph);
        assert.strictEqual(ownershipBindings.length, 1);

        const project = {
            projectRootCanonicalUri: root,
            featureBindings: ownershipBindings
        };

        const boundOwnership = resolveFeatureFrameworkOwnership(fBound, [project]);
        assert.strictEqual(boundOwnership.status, 'resolved');
        if (boundOwnership.status === 'resolved') {
            assert.strictEqual(boundOwnership.frameworkId, 'pytest-bdd');
            assert.strictEqual(boundOwnership.source, 'static_binding');
        }

        const unboundOwnership = resolveFeatureFrameworkOwnership(fUnbound, [project]);
        assert.strictEqual(unboundOwnership.status, 'unknown');
    });

    test('resolves mixed-case feature paths on Windows case-insensitive roots while preserving case sensitivity on Linux roots', async () => {
        const winRoot = 'file:///c:/repo';
        const winFeature = `${winRoot}/Features/Login.feature`;
        const winGraph = buildPytestBddBindingGraph({
            projectRootUri: winRoot,
            uriOptions: { platform: 'win32' },
            features: [
                {
                    uri: winFeature,
                    relativePath: 'Features/Login.feature',
                    scenarios: await parseFeatureForFixture(winFeature, 'Feature: Login\n  Scenario: Sign in\n    Given ok\n')
                }
            ],
            modules: [
                {
                    uri: `${winRoot}/tests/test_login.py`,
                    relativePath: 'tests/test_login.py',
                    source: 'from pytest_bdd import scenario\n@scenario("../features/login.feature", "Sign in")\ndef test_sign_in():\n    pass\n'
                }
            ]
        });
        assert.strictEqual(winGraph.bindings.length, 1, 'Windows case-insensitive root must resolve mixed-case @scenario relative path');
        assert.strictEqual(winGraph.diagnostics.filter(d => d.code === 'missing_feature').length, 0);

        const linuxRoot = 'file:///repo';
        const linuxFeature = `${linuxRoot}/Features/Login.feature`;
        const linuxGraph = buildPytestBddBindingGraph({
            projectRootUri: linuxRoot,
            uriOptions: { platform: 'linux' },
            features: [
                {
                    uri: linuxFeature,
                    relativePath: 'Features/Login.feature',
                    scenarios: await parseFeatureForFixture(linuxFeature, 'Feature: Login\n  Scenario: Sign in\n    Given ok\n')
                }
            ],
            modules: [
                {
                    uri: `${linuxRoot}/tests/test_login.py`,
                    relativePath: 'tests/test_login.py',
                    source: 'from pytest_bdd import scenario\n@scenario("../features/login.feature", "Sign in")\ndef test_sign_in():\n    pass\n'
                }
            ]
        });
        assert.strictEqual(linuxGraph.bindings.length, 0, 'Linux case-sensitive root must not collapse distinct-case feature paths');
        assert.strictEqual(linuxGraph.diagnostics.filter(d => d.code === 'missing_feature').length, 1);
    });
});
