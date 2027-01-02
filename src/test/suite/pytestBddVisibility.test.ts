import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { parseGherkin } from '../../parser';
import { extractFeatureIdentitiesFromGherkinDocument } from '../../frameworks/identities';
import { buildPytestBddBindingGraph } from '../../frameworks/pytestBddBindings';
import {
    buildPytestBddVisibilityIndex,
    extractPytestBddModuleVisibilityInfo,
    resolveBoundScenarioStepsInVisibility,
    resolveEffectiveGherkinStepKeywords,
    resolveFixtureInScope,
    resolveModuleVisibilityScope,
    resolveStepInScope
} from '../../frameworks/pytestBddVisibility';

const REPO_ROOT = path.resolve(__dirname, '../../../');
const PYTEST_BDD_FIXTURE_ROOT = path.join(
    REPO_ROOT,
    'src',
    'test',
    'fixtures',
    'python-bdd',
    'pytest_bdd_project'
);

suite('pytest-bdd Fixture Visibility & Step Precedence', () => {
    test('resolves nested conftest overrides, target_fixture, and sibling isolation on real pytest_bdd_project fixture', async () => {
        const moduleRelPaths = [
            'conftest.py',
            'tests/test_core_parity.py',
            'tests/test_ordinary_sentinel.py',
            'tests/nested/conftest.py',
            'tests/nested/test_nested_scope.py'
        ];

        const modules = moduleRelPaths.map(rel => {
            const abs = path.join(PYTEST_BDD_FIXTURE_ROOT, rel);
            return {
                uri: abs,
                relativePath: rel,
                source: fs.readFileSync(abs, 'utf8')
            };
        });

        const index = buildPytestBddVisibilityIndex({
            projectRootUri: PYTEST_BDD_FIXTURE_ROOT,
            modules
        });

        const nestedModPath = path.join(PYTEST_BDD_FIXTURE_ROOT, 'tests/nested/test_nested_scope.py');
        const nestedScope = resolveModuleVisibilityScope(index, nestedModPath);

        // 1. Ancestor conftests ordered nearest-first: tests/nested/conftest.py then root conftest.py
        assert.strictEqual(nestedScope.ancestorConftestUris.length, 2);
        assert.ok(nestedScope.ancestorConftestUris[0].endsWith('/tests/nested/conftest.py'));
        assert.ok(nestedScope.ancestorConftestUris[1].endsWith('/conftest.py'));

        // 2. account_tier in nested scope is overridden by tests/nested/conftest.py shadowing root conftest.py
        const nestedTier = resolveFixtureInScope(nestedScope, 'account_tier');
        assert.strictEqual(nestedTier.status, 'resolved');
        if (nestedTier.status === 'resolved') {
            assert.strictEqual(nestedTier.fixture.sourceRelativePath, 'tests/nested/conftest.py');
            assert.strictEqual(nestedTier.shadowedDefinitions.length, 1);
            assert.strictEqual(nestedTier.shadowedDefinitions[0].sourceRelativePath, 'conftest.py');
        }

        // 3. resolved_tier comes from target_fixture on step in tests/nested/conftest.py
        const resolvedTier = resolveFixtureInScope(nestedScope, 'resolved_tier');
        assert.strictEqual(resolvedTier.status, 'resolved');
        if (resolvedTier.status === 'resolved') {
            assert.strictEqual(resolvedTier.fixture.origin, 'step_target_fixture');
            assert.strictEqual(resolvedTier.fixture.sourceRelativePath, 'tests/nested/conftest.py');
        }

        // 4. ledger is inherited from root conftest.py
        const inheritedLedger = resolveFixtureInScope(nestedScope, 'ledger');
        assert.strictEqual(inheritedLedger.status, 'resolved');
        if (inheritedLedger.status === 'resolved') {
            assert.strictEqual(inheritedLedger.fixture.sourceRelativePath, 'conftest.py');
        }

        // 5. End-to-end bound scenario step resolution for features/nested_scope.feature
        const nestedFeaturePath = path.join(PYTEST_BDD_FIXTURE_ROOT, 'features/nested_scope.feature');
        const nestedFeatureText = fs.readFileSync(nestedFeaturePath, 'utf8');
        const parsedNested = await parseGherkin(nestedFeatureText);
        assert.ok(parsedNested.document?.feature);
        const nestedScenarioNode = parsedNested.document.feature.children[0].scenario!;

        const bindingGraph = buildPytestBddBindingGraph({
            projectRootUri: PYTEST_BDD_FIXTURE_ROOT,
            configFiles: [
                {
                    fileName: 'pyproject.toml',
                    content: fs.readFileSync(path.join(PYTEST_BDD_FIXTURE_ROOT, 'pyproject.toml'), 'utf8')
                }
            ],
            features: [
                {
                    uri: nestedFeaturePath,
                    relativePath: 'features/nested_scope.feature',
                    scenarios: extractFeatureIdentitiesFromGherkinDocument(nestedFeaturePath, parsedNested.document)
                }
            ],
            modules
        });

        const boundRes = resolveBoundScenarioStepsInVisibility(
            index,
            bindingGraph,
            nestedFeaturePath,
            nestedScenarioNode.name,
            nestedScenarioNode.steps.map(s => ({
                keyword: s.keyword,
                text: s.text,
                keywordType: s.keywordType
            }))
        );
        assert.strictEqual(boundRes.length, 1);
        assert.strictEqual(boundRes[0].moduleRelativePath, 'tests/nested/test_nested_scope.py');
        assert.strictEqual(boundRes[0].steps.length, 2);
        assert.strictEqual(boundRes[0].steps[0].resolution.status, 'resolved');
        assert.strictEqual(
            boundRes[0].steps[0].resolution.winner?.definition.sourceRelativePath,
            'tests/nested/conftest.py'
        );
        assert.strictEqual(boundRes[0].steps[1].resolution.status, 'resolved');
        assert.strictEqual(
            boundRes[0].steps[1].resolution.winner?.definition.sourceRelativePath,
            'tests/nested/test_nested_scope.py'
        );
        assert.deepStrictEqual(boundRes[0].steps[1].resolution.winner?.captures, { expected: 'nested' });

        // 6. Sibling isolation: tests/nested/test_nested_scope.py MUST NOT see steps from tests/test_core_parity.py
        const leakedStep = resolveStepInScope(nestedScope, 'given', 'the parity ledger is initialized');
        assert.strictEqual(leakedStep.status, 'undefined');

        // 7. Parent-level tests/test_core_parity.py MUST NOT see tests/nested/conftest.py overrides or steps
        const coreModPath = path.join(PYTEST_BDD_FIXTURE_ROOT, 'tests/test_core_parity.py');
        const coreScope = resolveModuleVisibilityScope(index, coreModPath);
        const coreTier = resolveFixtureInScope(coreScope, 'account_tier');
        assert.strictEqual(coreTier.status, 'resolved');
        if (coreTier.status === 'resolved') {
            assert.strictEqual(coreTier.fixture.sourceRelativePath, 'conftest.py');
            assert.strictEqual(coreTier.shadowedDefinitions.length, 0);
        }
        assert.strictEqual(resolveFixtureInScope(coreScope, 'resolved_tier').status, 'absent');
        assert.strictEqual(
            resolveStepInScope(coreScope, 'given', 'the scoped account tier is resolved').status,
            'undefined'
        );
    });

    test('isolates sibling conftest directories and sibling test modules sharing identical step text without false ambiguity', () => {
        const root = '/workspace/shop';
        const index = buildPytestBddVisibilityIndex({
            projectRootUri: root,
            modules: [
                {
                    uri: `${root}/tests/payments/conftest.py`,
                    relativePath: 'tests/payments/conftest.py',
                    source: `import pytest
from pytest_bdd import given

@pytest.fixture
def service_client():
    return "payments"

@given("the service is ready")
def step_payments_ready():
    pass
`
                },
                {
                    uri: `${root}/tests/payments/test_payments.py`,
                    relativePath: 'tests/payments/test_payments.py',
                    source: `from pytest_bdd import when

@when("the cart is checked out")
def step_checkout_payments():
    pass
`
                },
                {
                    uri: `${root}/tests/shipping/conftest.py`,
                    relativePath: 'tests/shipping/conftest.py',
                    source: `import pytest
from pytest_bdd import given

@pytest.fixture
def service_client():
    return "shipping"

@given("the service is ready")
def step_shipping_ready():
    pass
`
                },
                {
                    uri: `${root}/tests/shipping/test_shipping.py`,
                    relativePath: 'tests/shipping/test_shipping.py',
                    source: `from pytest_bdd import when

@when("the cart is checked out")
def step_checkout_shipping():
    pass
`
                }
            ]
        });

        const payScope = resolveModuleVisibilityScope(index, `${root}/tests/payments/test_payments.py`);
        const shipScope = resolveModuleVisibilityScope(index, `${root}/tests/shipping/test_shipping.py`);

        // Same conftest step text in sibling branches -> zero false ambiguity
        const payReady = resolveStepInScope(payScope, 'given', 'the service is ready');
        assert.strictEqual(payReady.status, 'resolved');
        assert.strictEqual(payReady.winner?.definition.sourceRelativePath, 'tests/payments/conftest.py');

        const shipReady = resolveStepInScope(shipScope, 'given', 'the service is ready');
        assert.strictEqual(shipReady.status, 'resolved');
        assert.strictEqual(shipReady.winner?.definition.sourceRelativePath, 'tests/shipping/conftest.py');

        // Same test-module step text in two modules -> zero false ambiguity
        const payCheckout = resolveStepInScope(payScope, 'when', 'the cart is checked out');
        assert.strictEqual(payCheckout.status, 'resolved');
        assert.strictEqual(payCheckout.winner?.definition.sourceRelativePath, 'tests/payments/test_payments.py');

        const shipCheckout = resolveStepInScope(shipScope, 'when', 'the cart is checked out');
        assert.strictEqual(shipCheckout.status, 'resolved');
        assert.strictEqual(shipCheckout.winner?.definition.sourceRelativePath, 'tests/shipping/test_shipping.py');

        // Same fixture name in sibling conftests -> isolated
        const payClient = resolveFixtureInScope(payScope, 'service_client');
        assert.strictEqual(payClient.status, 'resolved');
        if (payClient.status === 'resolved') {
            assert.strictEqual(payClient.fixture.sourceRelativePath, 'tests/payments/conftest.py');
            assert.strictEqual(payClient.shadowedDefinitions.length, 0);
        }
    });

    test('enforces nearer-scope shadowing precedence while reporting true same-tier ambiguity', () => {
        const root = '/workspace/precedence';
        const index = buildPytestBddVisibilityIndex({
            projectRootUri: root,
            modules: [
                {
                    uri: `${root}/conftest.py`,
                    relativePath: 'conftest.py',
                    source: `from pytest_bdd import given

@given("the account is active")
def step_root_active():
    pass
`
                },
                {
                    uri: `${root}/tests/nested/conftest.py`,
                    relativePath: 'tests/nested/conftest.py',
                    source: `from pytest_bdd import given

@given("the account is active")
def step_nested_active():
    pass
`
                },
                {
                    uri: `${root}/tests/nested/test_override.py`,
                    relativePath: 'tests/nested/test_override.py',
                    source: `from pytest_bdd import given

@given("the account is active")
def step_local_active():
    pass
`
                },
                {
                    uri: `${root}/tests/nested/test_inherit.py`,
                    relativePath: 'tests/nested/test_inherit.py',
                    source: `from pytest_bdd import then, parsers

@then(parsers.parse("balance is {n:d}"))
def step_bal_a(n):
    pass

@then(parsers.re(r"balance is (?P<n>\\d+)"))
def step_bal_b(n):
    pass
`
                }
            ]
        });

        // 1. Test module shadows both nested conftest and root conftest (no false ambiguity)
        const overrideScope = resolveModuleVisibilityScope(index, `${root}/tests/nested/test_override.py`);
        const overrideRes = resolveStepInScope(overrideScope, 'given', 'the account is active');
        assert.strictEqual(overrideRes.status, 'resolved');
        assert.strictEqual(overrideRes.winner?.definition.sourceRelativePath, 'tests/nested/test_override.py');
        assert.strictEqual(overrideRes.shadowedMatches.length, 2);
        assert.strictEqual(overrideRes.shadowedMatches[0].definition.sourceRelativePath, 'tests/nested/conftest.py');
        assert.strictEqual(overrideRes.shadowedMatches[1].definition.sourceRelativePath, 'conftest.py');

        // 2. Nested conftest shadows root conftest when test module has no override
        const inheritScope = resolveModuleVisibilityScope(index, `${root}/tests/nested/test_inherit.py`);
        const inheritRes = resolveStepInScope(inheritScope, 'given', 'the account is active');
        assert.strictEqual(inheritRes.status, 'resolved');
        assert.strictEqual(inheritRes.winner?.definition.sourceRelativePath, 'tests/nested/conftest.py');
        assert.strictEqual(inheritRes.shadowedMatches.length, 1);
        assert.strictEqual(inheritRes.shadowedMatches[0].definition.sourceRelativePath, 'conftest.py');

        // 3. Same-tier overlapping definitions in the same test module -> true 'ambiguous'
        const ambigRes = resolveStepInScope(inheritScope, 'then', 'balance is 50');
        assert.strictEqual(ambigRes.status, 'ambiguous');
        assert.strictEqual(ambigRes.matches.length, 2);
    });

    test('resolves imported fixtures and steps (star, named, aliased, relative) with cycle protection', () => {
        const root = '/workspace/imports';
        const index = buildPytestBddVisibilityIndex({
            projectRootUri: root,
            modules: [
                {
                    uri: `${root}/tests/common/shared_steps.py`,
                    relativePath: 'tests/common/shared_steps.py',
                    source: `import pytest
from pytest_bdd import given, when
from .cyclic_b import *

@pytest.fixture(name="custom_auth")
def _auth_impl():
    return "tok"

@pytest.fixture
def helper_token():
    return "abc"

@given("shared login step")
def step_shared_login():
    pass

@when("shared action step")
def step_shared_action():
    pass
`
                },
                {
                    uri: `${root}/tests/common/cyclic_b.py`,
                    relativePath: 'tests/common/cyclic_b.py',
                    source: `from .shared_steps import *
from pytest_bdd import then

@then("transitive star step")
def step_transitive():
    pass
`
                },
                {
                    uri: `${root}/tests/feature_a/test_star.py`,
                    relativePath: 'tests/feature_a/test_star.py',
                    source: `from ..common.shared_steps import *
`
                },
                {
                    uri: `${root}/tests/feature_b/test_named.py`,
                    relativePath: 'tests/feature_b/test_named.py',
                    source: `from tests.common.shared_steps import step_shared_login, helper_token as my_token, _auth_impl
`
                },
                {
                    uri: `${root}/tests/feature_c/test_isolated.py`,
                    relativePath: 'tests/feature_c/test_isolated.py',
                    source: `from ....outside import *
`
                }
            ]
        });

        // 1. Star import pulls steps + fixtures + transitive star import without infinite loop
        const starScope = resolveModuleVisibilityScope(index, `${root}/tests/feature_a/test_star.py`);
        assert.strictEqual(resolveStepInScope(starScope, 'given', 'shared login step').status, 'resolved');
        assert.strictEqual(resolveStepInScope(starScope, 'when', 'shared action step').status, 'resolved');
        assert.strictEqual(resolveStepInScope(starScope, 'then', 'transitive star step').status, 'resolved');
        assert.strictEqual(resolveFixtureInScope(starScope, 'custom_auth').status, 'resolved');
        assert.strictEqual(resolveFixtureInScope(starScope, 'helper_token').status, 'resolved');

        // 2. Named import pulls only the imported step/fixtures and preserves aliases + explicit fixture name
        const namedScope = resolveModuleVisibilityScope(index, `${root}/tests/feature_b/test_named.py`);
        const namedLogin = resolveStepInScope(namedScope, 'given', 'shared login step');
        assert.strictEqual(namedLogin.status, 'resolved');
        assert.strictEqual(namedLogin.winner?.definition.viaNamedImport, true);
        assert.strictEqual(resolveStepInScope(namedScope, 'when', 'shared action step').status, 'undefined');
        assert.strictEqual(resolveFixtureInScope(namedScope, 'my_token').status, 'resolved');
        assert.strictEqual(resolveFixtureInScope(namedScope, 'custom_auth').status, 'resolved');

        // 3. Unrelated module (and escaping relative import above root) sees none of them
        const isolatedScope = resolveModuleVisibilityScope(index, `${root}/tests/feature_c/test_isolated.py`);
        assert.strictEqual(resolveStepInScope(isolatedScope, 'given', 'shared login step').status, 'undefined');
        assert.strictEqual(resolveFixtureInScope(isolatedScope, 'helper_token').status, 'absent');
    });

    test('resolves local pytest_plugins and distinguishes unknown/dynamic plugin fixtures from absent ones', () => {
        const root = '/workspace/plugins';
        const index = buildPytestBddVisibilityIndex({
            projectRootUri: root,
            modules: [
                {
                    uri: `${root}/tests/plugins/audit_steps.py`,
                    relativePath: 'tests/plugins/audit_steps.py',
                    source: `import pytest
from pytest_bdd import then

@pytest.fixture
def audit_log():
    return []

@then("an audit record exists")
def step_audit_exists(audit_log):
    pass
`
                },
                {
                    uri: `${root}/tests/static_suite/conftest.py`,
                    relativePath: 'tests/static_suite/conftest.py',
                    source: `pytest_plugins = ["tests.plugins.audit_steps"]
`
                },
                {
                    uri: `${root}/tests/static_suite/test_static_plugin.py`,
                    relativePath: 'tests/static_suite/test_static_plugin.py',
                    source: `from pytest_bdd import scenarios
scenarios("audit.feature")
`
                },
                {
                    uri: `${root}/tests/external_suite/conftest.py`,
                    relativePath: 'tests/external_suite/conftest.py',
                    source: `pytest_plugins = ["pytest_mock", "company_bdd_plugin"]
`
                },
                {
                    uri: `${root}/tests/external_suite/test_external.py`,
                    relativePath: 'tests/external_suite/test_external.py',
                    source: ``
                },
                {
                    uri: `${root}/tests/dynamic_suite/conftest.py`,
                    relativePath: 'tests/dynamic_suite/conftest.py',
                    source: `pytest_plugins = discover_plugins()
`
                },
                {
                    uri: `${root}/tests/dynamic_suite/test_dynamic.py`,
                    relativePath: 'tests/dynamic_suite/test_dynamic.py',
                    source: ``
                }
            ]
        });

        // 1. Static local plugin resolves cleanly; unknown fixture is strictly 'absent', built-ins resolve
        const staticScope = resolveModuleVisibilityScope(index, `${root}/tests/static_suite/test_static_plugin.py`);
        assert.strictEqual(staticScope.hasUnknownOrDynamicPlugins, false);
        assert.strictEqual(resolveStepInScope(staticScope, 'then', 'an audit record exists').status, 'resolved');
        const auditFx = resolveFixtureInScope(staticScope, 'audit_log');
        assert.strictEqual(auditFx.status, 'resolved');
        if (auditFx.status === 'resolved') {
            assert.strictEqual(auditFx.fixture.origin, 'pytest_plugin_local');
        }
        assert.strictEqual(resolveFixtureInScope(staticScope, 'tmp_path').status, 'resolved');
        assert.strictEqual(resolveFixtureInScope(staticScope, 'datatable').status, 'resolved');
        assert.strictEqual(resolveFixtureInScope(staticScope, 'missing_fixture').status, 'absent');
        assert.strictEqual(resolveStepInScope(staticScope, 'given', 'nonexistent step').status, 'undefined');

        // 2. External unknown plugin distinguishes unknown_plugin_fixture from absent and uncertain from undefined
        const extScope = resolveModuleVisibilityScope(index, `${root}/tests/external_suite/test_external.py`);
        assert.strictEqual(extScope.hasUnknownOrDynamicPlugins, true);
        assert.deepStrictEqual(extScope.unknownPlugins, ['company_bdd_plugin', 'pytest_mock']);
        const mockerLookup = resolveFixtureInScope(extScope, 'mocker');
        assert.strictEqual(mockerLookup.status, 'unknown_plugin_fixture');
        const extStep = resolveStepInScope(extScope, 'given', 'a plugin provided step');
        assert.strictEqual(extStep.status, 'uncertain');

        // 3. Dynamic pytest_plugins is explicitly flagged dynamic/uncertain
        const dynScope = resolveModuleVisibilityScope(index, `${root}/tests/dynamic_suite/test_dynamic.py`);
        assert.strictEqual(dynScope.hasUnknownOrDynamicPlugins, true);
        assert.strictEqual(dynScope.dynamicPluginDeclarations.length, 1);
        assert.strictEqual(resolveFixtureInScope(dynScope, 'dyn_fx').status, 'unknown_plugin_fixture');
        assert.strictEqual(resolveStepInScope(dynScope, 'when', 'a dynamic plugin step').status, 'uncertain');
    });

    test('extracts fixture aliases and resolves English and localized Gherkin keyword inheritance', async () => {
        const extracted = extractPytestBddModuleVisibilityInfo(`
from pytest import fixture as fx
import pytest as pt

@fx(scope="session", autouse=True)
def global_setup():
    pass

@pt.fixture(name="renamed_client")
async def _client_factory(tmp_path):
    pass

pytest_plugins = ("tests.shared_a", f"tests.{ENV}")
`);
        assert.strictEqual(extracted.fixtures.length, 2);
        assert.strictEqual(extracted.fixtures[0].name, 'global_setup');
        assert.strictEqual(extracted.fixtures[0].scope, 'session');
        assert.strictEqual(extracted.fixtures[0].autouse, true);
        assert.strictEqual(extracted.fixtures[1].name, 'renamed_client');
        assert.strictEqual(extracted.fixtures[1].isAsync, true);
        assert.deepStrictEqual(extracted.fixtures[1].functionParams, ['tmp_path']);

        assert.strictEqual(extracted.pytestPlugins.length, 1);
        assert.strictEqual(extracted.pytestPlugins[0].evaluationStatus, 'dynamic');
        assert.strictEqual(extracted.pytestPlugins[0].reason, 'interpolated_fstring');
        assert.deepStrictEqual(extracted.pytestPlugins[0].pluginModules, ['tests.shared_a']);

        // English continuation inheritance (including leading And -> given)
        const englishResolved = resolveEffectiveGherkinStepKeywords([
            { keyword: 'And ', text: 'leading continuation' },
            { keyword: 'Given ', text: 'initial state' },
            { keyword: 'And ', text: 'second precondition' },
            { keyword: 'When ', text: 'action occurs' },
            { keyword: 'But ', text: 'negated action' },
            { keyword: 'Then ', text: 'expected result' },
            { keyword: '* ', text: 'bullet assertion' }
        ]);
        assert.deepStrictEqual(
            englishResolved.map(r => r.effectiveKeyword),
            ['given', 'given', 'given', 'when', 'when', 'then', 'then']
        );

        // Localized Spanish Gherkin AST keywordType inheritance
        const esParsed = await parseGherkin(`# language: es
Característica: Carrito
  Escenario: Agregar producto
    Dado un carrito vacío
    Y un producto disponible
    Cuando agrego el producto
    Entonces el carrito tiene 1 producto
    Y el total es positivo
`);
        assert.ok(esParsed.document?.feature);
        const esSteps = esParsed.document.feature.children[0].scenario!.steps;
        const esResolved = resolveEffectiveGherkinStepKeywords(
            esSteps.map(s => ({ keyword: s.keyword, text: s.text, keywordType: s.keywordType }))
        );
        assert.deepStrictEqual(
            esResolved.map(r => r.effectiveKeyword),
            ['given', 'given', 'when', 'then', 'then']
        );
    });
});
