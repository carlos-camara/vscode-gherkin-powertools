import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { AntiPatternEngine } from '../../antiPatternEngine';
import { SymbolCache } from '../../cache';
import { validateSarif210Document } from '../../cli/sarif';
import { WorkspaceGraph } from '../../graph';
import { ImpactAnalyzer } from '../../impactAnalysis';
import { calculateHealthMetrics, getDashboardHtml } from '../../statistics';
import {
    analyzePytestBddFileImpact,
    analyzePytestBddProjectHealth,
    createStaticPytestBddRoutingProvider,
    extractAnalyzedFeatureFromGherkinDocument
} from '../../frameworks/pytestBddWorkspaceAnalytics';
import { buildPytestBddBindingGraph } from '../../frameworks/pytestBddBindings';
import { buildPytestBddFixtureIntelligenceIndex } from '../../frameworks/pytestBddFixtures';
import { buildPytestBddVisibilityIndex } from '../../frameworks/pytestBddVisibility';
import { extractFeatureIdentitiesFromGherkinDocument } from '../../frameworks/identities';
import { parseGherkin } from '../../parser';

const REPO_ROOT = path.resolve(__dirname, '../../../');
const CLI_ENTRY = path.join(REPO_ROOT, 'dist', 'cli.js');
const PYTHON_BDD_FIXTURES_ROOT = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd');

function runCli(args: readonly string[], cwd: string): { status: number | null; stdout: string; stderr: string } {
    const res = cp.spawnSync(process.execPath, [CLI_ENTRY, ...args], {
        cwd,
        encoding: 'utf8',
        shell: false,
        timeout: 30_000
    });
    return {
        status: res.status,
        stdout: res.stdout || '',
        stderr: res.stderr || ''
    };
}

suite('pytest-bdd Dashboard, Impact Analysis & CLI Analytics', () => {
    const tempDirs: string[] = [];

    function makeTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    function writeFile(root: string, rel: string, content: string): string {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
        return full;
    }

    teardown(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            try {
                fs.rmSync(dir, { recursive: true, force: true });
            } catch {
                // Ignore transient Windows cleanup locks
            }
        }
    });

    test('traces scoped conftest fixture chains, autouse subtrees, shadowing, and partial-graph uncertainty in ImpactAnalyzer', async () => {
        const root = makeTempDir('gherkin-pt-impact-');
        writeFile(root, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');

        const featA = writeFile(
            root,
            'features/checkout.feature',
            [
                'Feature: Checkout',
                '  Scenario Outline: Pay order',
                '    Given db ready',
                '    When paying <amount>',
                '    Examples:',
                '      | amount |',
                '      | 10     |',
                '      | 25     |'
            ].join('\n')
        );
        const featB = writeFile(
            root,
            'features/isolated.feature',
            [
                'Feature: Isolated Sibling',
                '  Scenario: Shadowed db',
                '    Given db ready'
            ].join('\n')
        );

        const rootConftest = writeFile(
            root,
            'tests/conftest.py',
            [
                'import pytest',
                '',
                '@pytest.fixture',
                'def db_conn():',
                '    return "root-conn"',
                '',
                '@pytest.fixture',
                'def user_repo(db_conn):',
                '    return {"conn": db_conn}',
                ''
            ].join('\n')
        );

        const checkoutTest = writeFile(
            root,
            'tests/checkout/test_checkout.py',
            [
                'from pytest_bdd import scenarios, given, when, parsers',
                '',
                'scenarios("../../features/checkout.feature")',
                '',
                '@given("db ready")',
                'def step_db_ready(user_repo):',
                '    assert user_repo',
                '',
                '@when(parsers.parse("paying {amount:d}"))',
                'def step_pay(amount):',
                '    assert amount > 0',
                ''
            ].join('\n')
        );

        // Sibling directory shadows `db_conn` with its OWN conftest.py — editing rootConftest
        // MUST NOT falsely report `isolated.feature` as affected!
        const siblingConftest = writeFile(
            root,
            'tests/isolated/conftest.py',
            [
                'import pytest',
                '',
                '@pytest.fixture',
                'def db_conn():',
                '    return "sibling-override"',
                '',
                '@pytest.fixture(autouse=True)',
                'def sibling_autouse():',
                '    return True',
                ''
            ].join('\n')
        );
        writeFile(
            root,
            'tests/isolated/test_isolated.py',
            [
                'from pytest_bdd import scenarios, given',
                '',
                'scenarios("../../features/isolated.feature")',
                '',
                '@given("db ready")',
                'def step_isolated_db(db_conn):',
                '    assert db_conn',
                ''
            ].join('\n')
        );

        const routingProvider = createStaticPytestBddRoutingProvider({ workspaceRootFsPath: root });
        const graph = new WorkspaceGraph(new SymbolCache());
        const impactAnalyzer = new ImpactAnalyzer(graph);

        // 1. Editing root `tests/conftest.py` (`db_conn` -> `user_repo` -> `step_db_ready`)
        //    impacts ONLY `checkout.feature` (2 outline rows), NOT `isolated.feature` (shadowed!)
        const rootFxImpact = await impactAnalyzer.calculateFileImpactWithFrameworks(
            vscode.Uri.file(rootConftest),
            routingProvider
        );
        assert.strictEqual(rootFxImpact.affectedFeatures, 1);
        assert.strictEqual(rootFxImpact.affectedScenarios, 1);
        assert.strictEqual(rootFxImpact.affectedOutlineRows, 2);
        assert.ok(rootFxImpact.affectedFixtures?.includes('db_conn'));
        assert.ok(rootFxImpact.affectedFixtures?.includes('user_repo'));
        assert.ok(rootFxImpact.affectedCases.every(c => c.viaFixture === true));
        assert.ok(rootFxImpact.affectedCases.every(c => c.uri.toLowerCase().includes('checkout.feature')));
        assert.strictEqual(rootFxImpact.isIncomplete, false);
        assert.strictEqual(rootFxImpact.staticCompleteness, 'complete');

        // 2. Editing `tests/isolated/conftest.py` (`autouse=True` + shadowed `db_conn`)
        //    impacts ONLY `isolated.feature`, NOT `checkout.feature`
        const siblingImpact = await impactAnalyzer.calculateFileImpactWithFrameworks(
            vscode.Uri.file(siblingConftest),
            routingProvider
        );
        assert.strictEqual(siblingImpact.affectedFeatures, 1);
        assert.strictEqual(siblingImpact.affectedScenarios, 1);
        assert.ok(siblingImpact.affectedCases.every(c => c.uri.toLowerCase().includes('isolated.feature')));

        // 3. Partial graph uncertainty: add dynamic binding + dynamic fixture injection
        writeFile(
            root,
            'tests/checkout/test_dynamic.py',
            [
                'import pytest',
                'from pytest_bdd import scenarios',
                'TARGET = "../../features/checkout.feature"',
                'scenarios(TARGET)',
                '',
                '@pytest.fixture',
                'def dyn_fx(request):',
                '    return request.getfixturevalue("db_conn")',
                ''
            ].join('\n')
        );
        const partialProvider = createStaticPytestBddRoutingProvider({ workspaceRootFsPath: root });
        const partialImpact = await impactAnalyzer.calculateFileImpactWithFrameworks(
            vscode.Uri.file(checkoutTest),
            partialProvider
        );
        assert.strictEqual(partialImpact.isIncomplete, true);
        assert.strictEqual(partialImpact.staticCompleteness, 'partial');
        assert.ok(partialImpact.unsupportedDependencies.some(d => d.kind === 'dynamic_binding'));
        // Sanity check that valid URIs were kept clean
        assert.ok(featA && featB);
    });

    test('computes framework-aware Health Dashboard metrics, partial completeness notices, and HTML badges without false undefined steps', async () => {
        const root = makeTempDir('gherkin-pt-health-');
        writeFile(root, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');

        const boundFeat = writeFile(
            root,
            'features/bound.feature',
            [
                'Feature: Bound Health',
                '  Scenario: Mixed steps',
                '    Given a defined literal step',
                '    When a genuinely missing step'
            ].join('\n')
        );
        const unboundFeat = writeFile(
            root,
            'features/unbound.feature',
            [
                'Feature: Unbound Feature',
                '  Scenario: Orphan scenario',
                '    Given orphan step not bound yet'
            ].join('\n')
        );
        writeFile(
            root,
            'tests/test_bound.py',
            [
                'from pytest_bdd import scenarios, given',
                'scenarios("../features/bound.feature")',
                '',
                '@given("a defined literal step")',
                'def step_defined():',
                '    pass',
                ''
            ].join('\n')
        );

        const symbolCache = new SymbolCache();
        const graph = new WorkspaceGraph(symbolCache);
        await (graph as any).indexFeatureFile(vscode.Uri.file(boundFeat));
        await (graph as any).indexFeatureFile(vscode.Uri.file(unboundFeat));

        const routingProvider = createStaticPytestBddRoutingProvider({ workspaceRootFsPath: root });
        const metrics = await calculateHealthMetrics(graph, symbolCache, {
            pytestBddEditor: routingProvider
        });

        // ONLY the genuinely missing step in `bound.feature` is reported as undefined;
        // the defined pytest-bdd step is matched and the unbound feature step is uncertain (NOT false undefined!)
        assert.strictEqual(metrics.undefinedSteps.length, 1);
        assert.strictEqual(metrics.undefinedSteps[0].text, 'a genuinely missing step');
        assert.ok(metrics.frameworkSummary);
        assert.deepStrictEqual(metrics.frameworkSummary!.frameworksDetected, ['pytest-bdd']);
        assert.strictEqual(metrics.frameworkSummary!.staticCompleteness, 'partial');
        assert.strictEqual(metrics.frameworkSummary!.unboundFeatureCount, 1);
        assert.strictEqual(metrics.frameworkSummary!.uncertainStepCount, 1);

        const engine = new AntiPatternEngine();
        const antiPatterns = engine.generateAntiPatterns(graph, metrics, {});
        assert.ok(antiPatterns.some(ap => ap.id === 'undefined-steps' && ap.severity === 'error'));
        assert.ok(antiPatterns.some(ap => ap.id === 'static-analysis-completeness' && ap.severity === 'info'));

        const html = getDashboardHtml(metrics, antiPatterns, '1.9.0');
        assert.ok(html.includes('pytest-bdd'));
        assert.ok(html.includes('Partial Static Analysis'));
    });

    test('CLI analyze, SARIF 2.1.0, stats, and exit codes handle mixed Behave + pytest-bdd fixtures statically without executing workspace Python', () => {
        if (!fs.existsSync(CLI_ENTRY)) {
            assert.fail(`Expected built CLI bundle at ${CLI_ENTRY}`);
        }

        // 1. Committed mixed workspace (`behave_project` + `pytest_bdd_project`):
        //    zero false errors, exit code 0, valid SARIF 2.1.0, both frameworks reported
        const mixedJson = runCli(['analyze', '--format', 'json', '--fail-on', 'error'], PYTHON_BDD_FIXTURES_ROOT);
        assert.strictEqual(mixedJson.status, 0, `Mixed analyze failed: ${mixedJson.stderr}\n${mixedJson.stdout}`);
        const mixedFindings = JSON.parse(mixedJson.stdout);
        assert.strictEqual(
            mixedFindings.filter((f: { severity: string }) => f.severity === 'error').length,
            0,
            `Expected 0 error findings on committed mixed fixture, got ${JSON.stringify(mixedFindings)}`
        );

        const mixedSarif = runCli(['analyze', '--format', 'sarif', '--fail-on', 'error'], PYTHON_BDD_FIXTURES_ROOT);
        assert.strictEqual(mixedSarif.status, 0);
        const sarifDoc = JSON.parse(mixedSarif.stdout);
        const sarifValidation = validateSarif210Document(sarifDoc);
        assert.strictEqual(sarifValidation.valid, true, sarifValidation.errors.join('; '));

        const mixedStats = runCli(['stats', '--json'], PYTHON_BDD_FIXTURES_ROOT);
        assert.strictEqual(mixedStats.status, 0);
        const parsedStats = JSON.parse(mixedStats.stdout);
        assert.deepStrictEqual(parsedStats.frameworkSummary.frameworksDetected, ['behave', 'pytest-bdd']);
        assert.strictEqual(parsedStats.frameworkSummary.staticCompleteness, 'complete');
        assert.strictEqual(parsedStats.undefinedSteps.length, 0);

        // 2. Pure committed Behave fixture preserves legacy Behave output contract
        const behaveStats = runCli(['stats', '--json'], path.join(PYTHON_BDD_FIXTURES_ROOT, 'behave_project'));
        assert.strictEqual(behaveStats.status, 0);
        const parsedBehave = JSON.parse(behaveStats.stdout);
        assert.strictEqual(parsedBehave.frameworkSummary, undefined);
        assert.strictEqual(parsedBehave.undefinedSteps.length, 0);

        // 3. Temp pytest-bdd workspace with Python code-execution trap + undefined step + unbound feature
        const trapRoot = makeTempDir('gherkin-pt-cli-trap-');
        const trapSentinel = path.join(trapRoot, 'PYTHON_IMPORTED.flag');
        writeFile(trapRoot, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');
        writeFile(
            trapRoot,
            'tests/conftest.py',
            `from pathlib import Path\nPath(r"${trapSentinel}").write_text("EXECUTED", encoding="utf-8")\n`
        );
        writeFile(
            trapRoot,
            'features/bound.feature',
            'Feature: CLI Bound\n  Scenario: Missing one step\n    Given defined step\n    Then missing step\n'
        );
        writeFile(
            trapRoot,
            'features/orphan.feature',
            'Feature: CLI Orphan\n  Scenario: Unbound\n    Given never bound\n'
        );
        writeFile(
            trapRoot,
            'tests/test_cli.py',
            [
                'from pytest_bdd import scenarios, given',
                'scenarios("../features/bound.feature")',
                '@given("defined step")',
                'def step_ok():',
                '    pass',
                ''
            ].join('\n')
        );

        const trapSarif = runCli(['analyze', '--format', 'sarif', '--fail-on', 'error'], trapRoot);
        assert.strictEqual(trapSarif.status, 1, 'Expected exit code 1 when a genuine undefined step exists');
        assert.strictEqual(fs.existsSync(trapSentinel), false, 'CLI must NEVER execute or import workspace Python');
        const trapDoc = JSON.parse(trapSarif.stdout);
        const trapVal = validateSarif210Document(trapDoc);
        assert.strictEqual(trapVal.valid, true, trapVal.errors.join('; '));
        const results = trapDoc.runs[0].results as Array<{
            ruleId: string;
            level: string;
            message: { text: string };
            locations?: Array<{
                physicalLocation?: {
                    artifactLocation?: { uri?: string };
                    region?: { startLine?: number };
                };
            }>;
        }>;
        const undefResults = results.filter(r => r.ruleId === 'undefined-steps');
        assert.strictEqual(undefResults.length, 1, 'Only the bound missing step should be an undefined-steps error');
        assert.strictEqual(undefResults[0].level, 'error');
        assert.strictEqual(
            undefResults[0].locations?.[0]?.physicalLocation?.artifactLocation?.uri,
            'features/bound.feature'
        );
        assert.strictEqual(undefResults[0].locations?.[0]?.physicalLocation?.region?.startLine, 4);
        assert.ok(results.some(r => r.ruleId === 'static-analysis-completeness' && r.level === 'note'));

        // 4. Partial-only workspace (no errors): exits 0 on --fail-on error, exits 1 on --fail-on info
        const partialRoot = makeTempDir('gherkin-pt-cli-partial-');
        writeFile(partialRoot, 'pyproject.toml', '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n');
        writeFile(partialRoot, 'features/only_unbound.feature', 'Feature: Only Unbound\n  Scenario: S\n    Given x\n');
        assert.strictEqual(runCli(['analyze', '--format', 'json', '--fail-on', 'error'], partialRoot).status, 0);
        assert.strictEqual(runCli(['analyze', '--format', 'json', '--fail-on', 'info'], partialRoot).status, 1);

        // 5. Invalid CLI format option preserves exit code 2
        assert.strictEqual(runCli(['analyze', '--format', 'bogus'], partialRoot).status, 2);
    });

    test('static routing resolves nested pytest_bdd_project even when URI casing differs on case-insensitive hosts', async () => {
        const provider = createStaticPytestBddRoutingProvider({
            workspaceRootFsPath: PYTHON_BDD_FIXTURES_ROOT
        });
        const coreFeatPath = path.join(PYTHON_BDD_FIXTURES_ROOT, 'pytest_bdd_project', 'features', 'core_parity.feature');
        const routingExact = await provider.resolveRoutingForUri(vscode.Uri.file(coreFeatPath));
        assert.strictEqual(routingExact.decision, 'pytest-bdd');

        if (process.platform === 'win32' || process.platform === 'darwin') {
            const routingLower = await provider.resolveRoutingForUri(vscode.Uri.file(coreFeatPath.toLowerCase()));
            assert.strictEqual(
                routingLower.decision,
                'pytest-bdd',
                'Lowercased canonical URI must still resolve nested pytest_bdd_project on case-insensitive filesystems'
            );
        }
    });

    test('analytics honors multi-block Examples column order, transitive target_fixture chains, unsafe regex uncertainty, Background literals, and bounded outline impact', async () => {
        const featureUri = 'file:///ws/features/complex.feature';
        const pyUri = 'file:///ws/tests/test_complex.py';
        const conftestUri = 'file:///ws/tests/conftest.py';

        const extraRows = Array.from({ length: 105 }, (_, i) => `      | row-${i} |`).join('\n');
        const featureSource = `Feature: Complex Analytics
  Background:
    Given literal <not_expanded> step

  Scenario Outline: Multi-block columns
    Given pair <a> and <b>

    Examples: Block 1
      | a  | b  |
      | x1 | y1 |

    Examples: Block 2
      | b  | a  |
      | y2 | x2 |

  Scenario: Transitive target fixture
    Given produce mid fixture
    Then consume leaf fixture

  Scenario Outline: Huge outline impact
    Given big <val>

    Examples: Rows
      | val |
${extraRows}
`;
        const conftestSource = `from pytest_bdd import given

@given("produce mid fixture", target_fixture="mid_fx")
def step_produce():
    return 1
`;
        const pySource = `import pytest
from pytest_bdd import scenarios, given, then, parsers

scenarios("../features/complex.feature")

@pytest.fixture
def leaf_fx(mid_fx):
    return mid_fx

@given("literal <not_expanded> step")
def step_bg_literal():
    pass

@given("pair x1 and y1")
def step_pair_1():
    pass

@given("pair x2 and y2")
def step_pair_2():
    pass

@then("consume leaf fixture")
def step_consume(leaf_fx):
    assert leaf_fx == 1

@given("big row-0")
def step_big_zero():
    pass

@given(parsers.re(r"big (a+)+$"))
def step_unsafe_big():
    pass
`;

        const parsed = await parseGherkin(featureSource);
        assert.ok(parsed.document);
        const ids = extractFeatureIdentitiesFromGherkinDocument(featureUri, parsed.document);
        const analyzedFeature = extractAnalyzedFeatureFromGherkinDocument(
            featureUri,
            parsed.document
        );
        assert.ok(analyzedFeature);

        const modules = [
            { uri: conftestUri, relativePath: 'tests/conftest.py', source: conftestSource },
            { uri: pyUri, relativePath: 'tests/test_complex.py', source: pySource }
        ];
        const bindingGraph = buildPytestBddBindingGraph({
            projectRootUri: 'file:///ws',
            features: [{ uri: featureUri, relativePath: 'features/complex.feature', scenarios: ids }],
            modules,
            configFiles: []
        });
        const visibilityIndex = buildPytestBddVisibilityIndex({
            projectRootUri: 'file:///ws',
            modules
        });
        const fixtureIndex = buildPytestBddFixtureIntelligenceIndex(
            visibilityIndex,
            new Map([
                [conftestUri, conftestSource],
                [pyUri, pySource]
            ])
        );
        const analyticsInput = {
            projectRootCanonicalUri: 'file:///ws',
            bindingGraph,
            visibilityIndex,
            fixtureIndex,
            features: [analyzedFeature]
        };

        // 1. Health analysis: Background literal not interpolated, reversed block 2 columns resolve, unsafe regex not falsely marked unused
        const health = analyzePytestBddProjectHealth(analyticsInput);
        assert.strictEqual(
            health.undefinedSteps.some(u => u.text === 'pair <a> and <b>'),
            false,
            'Multi-block reversed column order must resolve both rows cleanly'
        );
        assert.strictEqual(
            health.undefinedSteps.some(u => u.text === 'literal <not_expanded> step'),
            false,
            'Background step containing <...> must not be interpolated as an outline placeholder'
        );
        assert.strictEqual(
            health.unusedStepDefs.some(u => u.compiled.decorator.functionName === 'step_unsafe_big'),
            false,
            'Invalid/unsafe regex step decorator must not be falsely flagged as unused'
        );
        assert.ok(
            health.uncertainties.some(
                u =>
                    u.kind === 'custom_parser' &&
                    /backtracking|quantifier|unsafe|statically/i.test(u.message)
            ),
            'Invalid/unsafe regex must be recorded in uncertainties'
        );

        // 2. Impact analysis: modifying conftest.py propagates through target_fixture="mid_fx" -> leaf_fx -> step_consume,
        // and modifying test_complex.py impacts the outline and records bounded_outline_expansion
        const conftestImpact = analyzePytestBddFileImpact(analyticsInput, [conftestUri]);
        assert.ok(
            conftestImpact.affectedCases.some(c => c.scenarioName === 'Transitive target fixture'),
            'Transitive step -> target_fixture -> fixture -> step chain must propagate impact'
        );
        assert.ok(
            conftestImpact.affectedFixtures.includes('mid_fx') && conftestImpact.affectedFixtures.includes('leaf_fx'),
            'Both target_fixture and downstream fixture must be marked impacted'
        );

        const pyImpact = analyzePytestBddFileImpact(analyticsInput, [pyUri]);
        assert.ok(
            pyImpact.unsupportedDependencies.some(u => u.kind === 'bounded_outline_expansion'),
            'Outline exceeding row cap must surface bounded_outline_expansion uncertainty'
        );
    });

    test('CLI/workspace health analytics resolves Unicode step classes and marks untranslatable regexes uncertain', async () => {
        const featureUri = 'file:///ws/features/unicode_cli.feature';
        const pyUri = 'file:///ws/tests/test_unicode_cli.py';
        const featureSource = [
            'Feature: Unicode CLI analytics',
            '  Scenario: Unicode and uncertain patterns',
            '    Given Testing mañana',
            '    And Testing 東京',
            '    When Digits ١٢٣',
            '    Then NonWord ---',
            '    And Complex token'
        ].join('\n');
        const pySource = [
            'import re',
            'from pytest_bdd import scenarios, given, when, then, parsers',
            '',
            'scenarios("../features/unicode_cli.feature")',
            '',
            '@given(parsers.re(r"Testing (?P<w>\\w+)"))',
            'def step_w(w): pass',
            '',
            '@when(parsers.re(r"Digits (?P<d>\\d+)"))',
            'def step_d(d): pass',
            '',
            '@then(parsers.parse("NonWord {x:W}"))',
            'def step_nw(x): pass',
            '',
            '@then(parsers.re(r"Complex (?P<x>\\w+)", flags=re.VERBOSE))',
            'def step_verbose(x): pass'
        ].join('\n');

        const parsed = await parseGherkin(featureSource);
        assert.ok(parsed.document);
        const ids = extractFeatureIdentitiesFromGherkinDocument(featureUri, parsed.document);
        const analyzedFeature = extractAnalyzedFeatureFromGherkinDocument(featureUri, parsed.document);
        assert.ok(analyzedFeature);

        const modules = [{ uri: pyUri, relativePath: 'tests/test_unicode_cli.py', source: pySource }];
        const bindingGraph = buildPytestBddBindingGraph({
            projectRootUri: 'file:///ws',
            features: [{ uri: featureUri, relativePath: 'features/unicode_cli.feature', scenarios: ids }],
            modules,
            configFiles: []
        });
        const visibilityIndex = buildPytestBddVisibilityIndex({
            projectRootUri: 'file:///ws',
            modules
        });
        const fixtureIndex = buildPytestBddFixtureIntelligenceIndex(
            visibilityIndex,
            new Map([[pyUri, pySource]])
        );

        const health = analyzePytestBddProjectHealth({
            projectRootCanonicalUri: 'file:///ws',
            bindingGraph,
            visibilityIndex,
            fixtureIndex,
            features: [analyzedFeature]
        });

        assert.strictEqual(
            health.undefinedSteps.length,
            0,
            `Expected zero undefined steps, got: ${health.undefinedSteps.map(s => s.text).join(', ')}`
        );
        assert.strictEqual(health.matchedStepCount, 4, 'Expected all 4 Unicode/digit/non-word steps to match');
        assert.strictEqual(health.uncertainSteps.length, 1, 'Expected 1 uncertain step from re.VERBOSE');
        assert.strictEqual(health.uncertainSteps[0].step.text, 'Complex token');
        assert.strictEqual(health.staticCompleteness, 'partial');
    });

    test('resolves Feature and Rule Background outline placeholders across CLI SARIF, pytest parity, sibling Rules, shared plain Scenarios, and bounded expansion', async () => {
        // 1. Live pytest vs CLI SARIF parity on exact Feature Background + Rule Background + Outline case
        const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-pytest-bg-sarif-'));
        tempDirs.push(tempRoot);

        fs.writeFileSync(
            path.join(tempRoot, 'pytest.ini'),
            '[pytest]\nbdd_features_base_dir = .\n',
            'utf8'
        );
        fs.writeFileSync(
            path.join(tempRoot, 'a.feature'),
            [
                'Feature: Background Outline Parity',
                '  Background:',
                '    Given item <a>',
                '',
                '  Rule: First rule',
                '    Background:',
                '      Given item <b>',
                '',
                '    Scenario Outline: Combined items',
                '      Given item <a> / <b>',
                '',
                '      Examples:',
                '        | a | b |',
                '        | X | Y |'
            ].join('\n') + '\n',
            'utf8'
        );
        const fullPySource = [
            'from pytest_bdd import scenarios, given',
            '',
            'scenarios("a.feature")',
            '',
            '@given("item X")',
            'def step_item_x():',
            '    pass',
            '',
            '@given("item Y")',
            'def step_item_y():',
            '    pass',
            '',
            '@given("item X / Y")',
            'def step_item_xy():',
            '    pass'
        ].join('\n') + '\n';
        fs.writeFileSync(path.join(tempRoot, 'test_a.py'), fullPySource, 'utf8');

        // Run live python -m pytest -q when pytest-bdd is installed
        const pythonCandidates = [
            process.env.GHERKIN_PT_PYTEST_BDD_PYTHON?.trim(),
            ...(process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'])
        ].filter((v): v is string => Boolean(v));
        const pythonBin = pythonCandidates.find(cand => {
            const probe = cp.spawnSync(cand, ['-c', 'import pytest_bdd'], {
                encoding: 'utf8',
                shell: false,
                windowsHide: true,
                env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
            });
            return probe.status === 0;
        });

        if (pythonBin) {
            const pyRun = cp.spawnSync(pythonBin, ['-m', 'pytest', '-q'], {
                cwd: tempRoot,
                encoding: 'utf8',
                shell: false,
                windowsHide: true,
                timeout: 30_000,
                env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
            });
            assert.strictEqual(
                pyRun.status,
                0,
                `Expected real pytest-bdd run to pass on Feature/Rule Background outline interpolation.\nSTDOUT:\n${pyRun.stdout}\nSTDERR:\n${pyRun.stderr}`
            );
        }

        // Run CLI analyze --format sarif --fail-on error from temp folder
        const sarifPass = runCli(['analyze', '--format', 'sarif', '--fail-on', 'error'], tempRoot);
        assert.strictEqual(
            sarifPass.status,
            0,
            `Expected CLI SARIF exit 0 for valid Background outline project.\nSTDOUT:\n${sarifPass.stdout}\nSTDERR:\n${sarifPass.stderr}`
        );
        const sarifDocPass = JSON.parse(sarifPass.stdout);
        assert.strictEqual(validateSarif210Document(sarifDocPass).valid, true);
        const passResults: Array<{ ruleId?: string }> = sarifDocPass.runs?.[0]?.results ?? [];
        assert.strictEqual(
            passResults.filter(r => r.ruleId === 'undefined-steps').length,
            0,
            `Expected 0 undefined-steps in valid SARIF, got: ${JSON.stringify(passResults)}`
        );
        assert.strictEqual(
            passResults.filter(r => r.ruleId === 'unused-steps').length,
            0,
            `Expected 0 unused-steps in valid SARIF, got: ${JSON.stringify(passResults)}`
        );

        // Removing ONLY `@given("item Y")` must detect the unresolved Rule Background usage
        const missingYPySource = [
            'from pytest_bdd import scenarios, given',
            '',
            'scenarios("a.feature")',
            '',
            '@given("item X")',
            'def step_item_x():',
            '    pass',
            '',
            '@given("item X / Y")',
            'def step_item_xy():',
            '    pass'
        ].join('\n') + '\n';
        fs.writeFileSync(path.join(tempRoot, 'test_a.py'), missingYPySource, 'utf8');

        const sarifMissingY = runCli(['analyze', '--format', 'sarif', '--fail-on', 'error'], tempRoot);
        assert.strictEqual(
            sarifMissingY.status,
            1,
            `Expected CLI SARIF exit 1 after removing item Y.\nSTDOUT:\n${sarifMissingY.stdout}`
        );
        const sarifDocMissingY = JSON.parse(sarifMissingY.stdout);
        const missingYResults: Array<{
            ruleId?: string;
            locations?: Array<{ physicalLocation?: { region?: { startLine?: number } } }>;
        }> = sarifDocMissingY.runs?.[0]?.results ?? [];
        assert.ok(
            missingYResults.some(
                r =>
                    r.ruleId === 'undefined-steps' &&
                    r.locations?.[0]?.physicalLocation?.region?.startLine === 7
            ),
            `Expected undefined-steps finding for Rule Background line 7 ('item <b>'), got: ${JSON.stringify(missingYResults)}`
        );

        // 2. Sibling Rules with different tables + shared normal Scenario + literal <not_expanded> + Impact Analysis
        const siblingFeatureUri = 'file:///ws/features/sibling_bg.feature';
        const siblingPyUri = 'file:///ws/tests/test_sibling_bg.py';
        const siblingFeatureSource = [
            'Feature: Sibling Rules and Shared Background',
            '  Background:',
            '    Given shared <a>',
            '    And literal <not_expanded> step',
            '',
            '  Scenario: Plain scenario sharing Background',
            '    Then plain outcome',
            '',
            '  Rule: Rule Alpha',
            '    Background:',
            '      Given alpha <b>',
            '',
            '    Scenario Outline: Outline Alpha',
            '      Then alpha result <a>-<b>',
            '',
            '      Examples:',
            '        | a | b |',
            '        | X | Y |',
            '',
            '  Rule: Rule Beta',
            '    Background:',
            '      Given beta <c>',
            '',
            '    Scenario Outline: Outline Beta',
            '      Then beta result <a>-<c>',
            '',
            '      Examples:',
            '        | a | c |',
            '        | P | Q |'
        ].join('\n');
        const siblingPySource = [
            'from pytest_bdd import scenarios, given, then',
            'scenarios("../features/sibling_bg.feature")',
            '@given("shared <a>")',
            'def g_shared_literal(): pass',
            '@given("literal <not_expanded> step")',
            'def g_not_expanded(): pass',
            '@then("plain outcome")',
            'def t_plain(): pass',
            '@given("shared X")',
            'def g_shared_x(): pass',
            '@given("alpha Y")',
            'def g_alpha_y(): pass',
            '@then("alpha result X-Y")',
            'def t_alpha_xy(): pass',
            '@given("shared P")',
            'def g_shared_p(): pass',
            '@given("beta Q")',
            'def g_beta_q(): pass',
            '@then("beta result P-Q")',
            'def t_beta_pq(): pass'
        ].join('\n');

        const parsedSibling = await parseGherkin(siblingFeatureSource);
        assert.ok(parsedSibling.document);
        const siblingIds = extractFeatureIdentitiesFromGherkinDocument(siblingFeatureUri, parsedSibling.document);
        const siblingAnalyzed = extractAnalyzedFeatureFromGherkinDocument(siblingFeatureUri, parsedSibling.document);
        assert.ok(siblingAnalyzed);
        const siblingModules = [
            { uri: siblingPyUri, relativePath: 'tests/test_sibling_bg.py', source: siblingPySource }
        ];
        const siblingBinding = buildPytestBddBindingGraph({
            projectRootUri: 'file:///ws',
            features: [{ uri: siblingFeatureUri, relativePath: 'features/sibling_bg.feature', scenarios: siblingIds }],
            modules: siblingModules,
            configFiles: []
        });
        const siblingVis = buildPytestBddVisibilityIndex({
            projectRootUri: 'file:///ws',
            modules: siblingModules
        });
        const siblingFx = buildPytestBddFixtureIntelligenceIndex(
            siblingVis,
            new Map([[siblingPyUri, siblingPySource]])
        );
        const siblingHealth = analyzePytestBddProjectHealth({
            projectRootCanonicalUri: 'file:///ws',
            bindingGraph: siblingBinding,
            visibilityIndex: siblingVis,
            fixtureIndex: siblingFx,
            features: [siblingAnalyzed]
        });
        assert.strictEqual(
            siblingHealth.undefinedSteps.length,
            0,
            `Expected 0 undefined steps across sibling Rules + shared plain Scenario, got: ${siblingHealth.undefinedSteps.map(s => s.text).join(', ')}`
        );
        assert.strictEqual(
            siblingHealth.unusedStepDefs.length,
            0,
            `Expected 0 unused step defs across sibling Rules + shared plain Scenario, got: ${siblingHealth.unusedStepDefs.map(d => d.compiled.decorator.pattern).join(', ')}`
        );
        assert.strictEqual(siblingHealth.staticCompleteness, 'complete');

        // Removing `shared <a>` (used ONLY by plain Scenario) must still be reported undefined even though Outline Alpha/Beta match `shared X`/`shared P`
        const siblingMissingPlainPy = siblingPySource.replace('@given("shared <a>")\ndef g_shared_literal(): pass\n', '');
        const siblingMissingModules = [
            { uri: siblingPyUri, relativePath: 'tests/test_sibling_bg.py', source: siblingMissingPlainPy }
        ];
        const siblingMissingVis = buildPytestBddVisibilityIndex({
            projectRootUri: 'file:///ws',
            modules: siblingMissingModules
        });
        const siblingMissingHealth = analyzePytestBddProjectHealth({
            projectRootCanonicalUri: 'file:///ws',
            bindingGraph: buildPytestBddBindingGraph({
                projectRootUri: 'file:///ws',
                features: [{ uri: siblingFeatureUri, relativePath: 'features/sibling_bg.feature', scenarios: siblingIds }],
                modules: siblingMissingModules,
                configFiles: []
            }),
            visibilityIndex: siblingMissingVis,
            fixtureIndex: buildPytestBddFixtureIntelligenceIndex(
                siblingMissingVis,
                new Map([[siblingPyUri, siblingMissingPlainPy]])
            ),
            features: [siblingAnalyzed]
        });
        assert.ok(
            siblingMissingHealth.undefinedSteps.some(s => s.text === 'shared <a>'),
            'Missing literal Background definition required by plain Scenario must not be masked by matching Outlines'
        );

        // Impact analysis: changing test_sibling_bg.py propagates through Rule Background interpolation
        const siblingImpact = analyzePytestBddFileImpact(
            {
                projectRootCanonicalUri: 'file:///ws',
                bindingGraph: siblingBinding,
                visibilityIndex: siblingVis,
                fixtureIndex: siblingFx,
                features: [siblingAnalyzed]
            },
            [siblingPyUri]
        );
        assert.ok(
            siblingImpact.affectedCases.some(c => c.scenarioName === 'Outline Alpha' && c.viaBackground),
            'Impact analysis must trace Rule Background outline interpolation viaBackground'
        );

        // 3. Over-limit Examples rows (> 100): partial expansion must suppress unusedStepDefs recommendations
        const hugeRows = Array.from({ length: 105 }, (_, i) => `      | item-${i} |`).join('\n');
        const boundedFeatureUri = 'file:///ws/features/bounded_bg.feature';
        const boundedPyUri = 'file:///ws/tests/test_bounded_bg.py';
        const boundedFeatureSource = [
            'Feature: Bounded Background Outline',
            '  Background:',
            '    Given setup <val>',
            '',
            '  Scenario Outline: Many rows',
            '    Then verify <val>',
            '',
            '    Examples:',
            '      | val |',
            hugeRows
        ].join('\n');
        const boundedPySource = [
            'from pytest_bdd import scenarios, given, then, parsers',
            'scenarios("../features/bounded_bg.feature")',
            '@given(parsers.parse("setup {val}"))',
            'def g_setup(val): pass',
            '@then(parsers.parse("verify {val}"))',
            'def t_verify(val): pass',
            '@given("setup item-104")',
            'def g_setup_tail_row(): pass'
        ].join('\n');
        const parsedBounded = await parseGherkin(boundedFeatureSource);
        assert.ok(parsedBounded.document);
        const boundedIds = extractFeatureIdentitiesFromGherkinDocument(boundedFeatureUri, parsedBounded.document);
        const boundedAnalyzed = extractAnalyzedFeatureFromGherkinDocument(boundedFeatureUri, parsedBounded.document);
        assert.ok(boundedAnalyzed);
        const boundedModules = [
            { uri: boundedPyUri, relativePath: 'tests/test_bounded_bg.py', source: boundedPySource }
        ];
        const boundedVis = buildPytestBddVisibilityIndex({
            projectRootUri: 'file:///ws',
            modules: boundedModules
        });
        const boundedHealth = analyzePytestBddProjectHealth({
            projectRootCanonicalUri: 'file:///ws',
            bindingGraph: buildPytestBddBindingGraph({
                projectRootUri: 'file:///ws',
                features: [{ uri: boundedFeatureUri, relativePath: 'features/bounded_bg.feature', scenarios: boundedIds }],
                modules: boundedModules,
                configFiles: []
            }),
            visibilityIndex: boundedVis,
            fixtureIndex: buildPytestBddFixtureIntelligenceIndex(
                boundedVis,
                new Map([[boundedPyUri, boundedPySource]])
            ),
            features: [boundedAnalyzed]
        });
        assert.strictEqual(boundedHealth.staticCompleteness, 'partial');
        assert.ok(
            boundedHealth.uncertainties.some(u => u.kind === 'bounded_outline_expansion'),
            'Over-limit Background outline rows must record bounded_outline_expansion uncertainty'
        );
        assert.strictEqual(
            boundedHealth.unusedStepDefs.length,
            0,
            'Partial outline expansion must suppress unusedStepDefs deletion recommendations'
        );
    });
});
