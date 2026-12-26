import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    buildPytestBddFixtureIntelligenceIndex,
    extractPytestBddModuleFixtureMetadata,
    findPytestBddFixtureReferences,
    getFixtureDependencyGraph,
    getModuleFixtureMetadata,
    inspectPositionInPythonModule
} from '../../frameworks/pytestBddFixtures';
import { buildPytestBddVisibilityIndex } from '../../frameworks/pytestBddVisibility';
import { PytestBddEditorIntelligenceService } from '../../frameworks/pytestBddEditorService';

const REPO_ROOT = path.resolve(__dirname, '../../../');
const PYTEST_BDD_FIXTURE_ROOT = path.join(
    REPO_ROOT,
    'src',
    'test',
    'fixtures',
    'python-bdd',
    'pytest_bdd_project'
);

function createMockPythonDoc(filePath: string): vscode.TextDocument {
    const uri = vscode.Uri.file(filePath);
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split(/\r?\n/);
    return {
        uri,
        fileName: uri.fsPath,
        isUntitled: false,
        languageId: 'python',
        version: 1,
        isDirty: false,
        isClosed: false,
        eol: vscode.EndOfLine.LF,
        lineCount: lines.length,
        getText: () => content,
        lineAt: (lineOrPos: number | vscode.Position) => {
            const idx = typeof lineOrPos === 'number' ? lineOrPos : lineOrPos.line;
            const text = lines[idx] ?? '';
            return {
                lineNumber: idx,
                text,
                range: new vscode.Range(idx, 0, idx, text.length),
                rangeIncludingLineBreak: new vscode.Range(idx, 0, idx, text.length),
                firstNonWhitespaceCharacterIndex: Math.max(0, text.search(/\S/)),
                isEmptyOrWhitespace: text.trim().length === 0
            };
        }
    } as unknown as vscode.TextDocument;
}

suite('pytest-bdd Fixture Intelligence & Navigation', () => {
    test('navigates fixture parameters, target_fixture producers, parser arguments, and shadowed references on real pytest_bdd_project', async () => {
        const service = new PytestBddEditorIntelligenceService();
        try {
            const rootUri = vscode.Uri.file(PYTEST_BDD_FIXTURE_ROOT);
            const nestedTestPath = path.join(PYTEST_BDD_FIXTURE_ROOT, 'tests', 'nested', 'test_nested_scope.py');
            const nestedConftestPath = path.join(PYTEST_BDD_FIXTURE_ROOT, 'tests', 'nested', 'conftest.py');
            const rootConftestPath = path.join(PYTEST_BDD_FIXTURE_ROOT, 'conftest.py');

            const nestedTestDoc = createMockPythonDoc(nestedTestPath);
            const nestedConftestDoc = createMockPythonDoc(nestedConftestPath);
            const rootConftestDoc = createMockPythonDoc(rootConftestPath);

            const routing = await service.resolveRoutingForUri(nestedTestDoc.uri, undefined, {
                overrideRootUri: rootUri
            });
            assert.strictEqual(routing.decision, 'pytest-bdd');
            if (routing.decision !== 'pytest-bdd') {
                return;
            }
            const snap = routing.snapshot;

            // 1. In tests/nested/test_nested_scope.py: `def step_check_resolved_tier(resolved_tier, expected):`
            const nestedLines = nestedTestDoc.getText().split(/\r?\n/);
            const stepLineIdx = nestedLines.findIndex(l => l.includes('def step_check_resolved_tier'));
            assert.ok(stepLineIdx >= 0);
            const resolvedTierCol = nestedLines[stepLineIdx].indexOf('(resolved_tier') + 3;
            const expectedCol = nestedLines[stepLineIdx].indexOf('expected') + 2;

            // 1a. `resolved_tier` -> navigates to target_fixture producer in tests/nested/conftest.py
            const tfDefLocs = await service.providePythonDefinition(
                nestedTestDoc,
                new vscode.Position(stepLineIdx, resolvedTierCol),
                snap
            );
            assert.ok(tfDefLocs && tfDefLocs.length === 1);
            assert.ok(tfDefLocs[0].uri.fsPath.replace(/\\/g, '/').endsWith('tests/nested/conftest.py'));

            const tfHover = await service.providePythonHover(
                nestedTestDoc,
                new vscode.Position(stepLineIdx, resolvedTierCol),
                snap
            );
            assert.ok(tfHover);
            const tfHoverMd = (tfHover.contents[0] as vscode.MarkdownString).value;
            assert.ok(tfHoverMd.includes('target_fixture'));
            assert.ok(tfHoverMd.includes('the scoped account tier is resolved'));

            // 1b. `expected` -> classified as parser_argument (NOT a fixture), F12 jumps to @then decorator
            const parserArgDefLocs = await service.providePythonDefinition(
                nestedTestDoc,
                new vscode.Position(stepLineIdx, expectedCol),
                snap
            );
            assert.ok(parserArgDefLocs && parserArgDefLocs.length === 1);
            assert.strictEqual(parserArgDefLocs[0].uri.fsPath, nestedTestDoc.uri.fsPath);
            assert.ok(parserArgDefLocs[0].range.start.line < stepLineIdx);

            const parserArgHover = await service.providePythonHover(
                nestedTestDoc,
                new vscode.Position(stepLineIdx, expectedCol),
                snap
            );
            assert.ok(parserArgHover);
            assert.ok((parserArgHover.contents[0] as vscode.MarkdownString).value.includes('Parser Argument'));

            // 2. Shadowing-aware Find References for `account_tier`:
            // Root conftest.py `account_tier` -> ONLY tests/test_core_parity.py (NOT shadowed nested branch!)
            const rootLines = rootConftestDoc.getText().split(/\r?\n/);
            const rootTierLine = rootLines.findIndex(l => l.includes('def account_tier'));
            const rootTierCol = rootLines[rootTierLine].indexOf('account_tier') + 2;
            const rootRefs = await service.provideReferences(
                rootConftestDoc,
                new vscode.Position(rootTierLine, rootTierCol),
                { includeDeclaration: false },
                snap
            );
            assert.ok(rootRefs && rootRefs.length === 1);
            assert.ok(rootRefs[0].uri.fsPath.replace(/\\/g, '/').endsWith('tests/test_core_parity.py'));

            // Nested conftest.py `account_tier` -> ONLY tests/nested/conftest.py step consumer
            const nestedConfLines = nestedConftestDoc.getText().split(/\r?\n/);
            const nestedTierLine = nestedConfLines.findIndex(l => l.includes('def account_tier'));
            const nestedTierCol = nestedConfLines[nestedTierLine].indexOf('account_tier') + 2;
            const nestedRefs = await service.provideReferences(
                nestedConftestDoc,
                new vscode.Position(nestedTierLine, nestedTierCol),
                { includeDeclaration: false },
                snap
            );
            assert.ok(nestedRefs && nestedRefs.length === 1);
            assert.ok(nestedRefs[0].uri.fsPath.replace(/\\/g, '/').endsWith('tests/nested/conftest.py'));

            // 3. Structural metadata on root conftest.py (`yield` teardown + parametrized without values)
            const rootMeta = extractPytestBddModuleFixtureMetadata(rootConftestDoc.getText());
            const teardownFx = rootMeta.fixtures.find(f => f.name === 'broken_teardown');
            const paramFx = rootMeta.fixtures.find(f => f.name === 'execution_mode');
            assert.ok(teardownFx && teardownFx.isYieldFixture === true);
            assert.ok(paramFx && paramFx.isParametrized === true && paramFx.isYieldFixture === false);
        } finally {
            service.dispose();
        }
    });

    test('models fixture alias, autouse, yield vs nested yield, scope mismatch, and dependency graph cycles', () => {
        const root = '/workspace/fx-meta';
        const conftestSrc = `import pytest

@pytest.fixture(name="api_client", scope="module", autouse=True)
def _build_client(db_conn):
    def _helper():
        yield "nested_not_fixture_teardown"
    return _helper

@pytest.fixture(scope="function")
def db_conn():
    yield "conn"

@pytest.fixture(scope="session")
def bad_session_fx(db_conn):
    return db_conn

@pytest.fixture
def cycle_a(cycle_b):
    return cycle_b

@pytest.fixture
def cycle_b(cycle_a):
    return cycle_a

@pytest.fixture(scope=get_dynamic_scope)
def dyn_scope_fx():
    return None
`;
        const testSrc = `import pytest
from pytest_bdd import given, when, parsers

@pytest.mark.usefixtures("api_client")
@when(parsers.re(r"apply (?P<discount>\\d+)%"), converters={"discount": int})
def step_apply(discount, datatable, docstring, api_client):
    pass
`;

        const modules = [
            { uri: `${root}/conftest.py`, relativePath: 'conftest.py', source: conftestSrc },
            { uri: `${root}/tests/test_meta.py`, relativePath: 'tests/test_meta.py', source: testSrc }
        ];
        const vis = buildPytestBddVisibilityIndex({ projectRootUri: root, modules });
        const fxIndex = buildPytestBddFixtureIntelligenceIndex(
            vis,
            new Map(modules.map(m => [m.uri, m.source]))
        );

        const confMeta = getModuleFixtureMetadata(fxIndex, `${root}/conftest.py`)!;
        const apiClient = confMeta.fixtures.find(f => f.name === 'api_client')!;
        assert.strictEqual(apiClient.aliasName, 'api_client');
        assert.strictEqual(apiClient.functionName, '_build_client');
        assert.strictEqual(apiClient.scope, 'module');
        assert.strictEqual(apiClient.autouse, true);
        assert.strictEqual(apiClient.isYieldFixture, false, 'Yield inside nested helper def must not mark outer fixture as yield fixture');

        const dbConn = confMeta.fixtures.find(f => f.name === 'db_conn')!;
        assert.strictEqual(dbConn.isYieldFixture, true);

        const dynScope = confMeta.fixtures.find(f => f.name === 'dyn_scope_fx')!;
        assert.strictEqual(dynScope.scope, 'dynamic');

        // Scope mismatch warning: session fixture depending on function-scoped db_conn
        const badSessionLine = conftestSrc.split(/\r?\n/).findIndex(l => l.includes('def bad_session_fx'));
        const badSessionCol = conftestSrc.split(/\r?\n/)[badSessionLine].indexOf('db_conn') + 1;
        const badInspection = inspectPositionInPythonModule(fxIndex, `${root}/conftest.py`, badSessionLine, badSessionCol);
        assert.ok(badInspection && badInspection.kind === 'parameter');
        assert.strictEqual(badInspection.classification.role, 'fixture');
        if (badInspection.classification.role === 'fixture' && badInspection.classification.status === 'resolved') {
            assert.ok(badInspection.classification.scopeMismatchWarning?.includes('ScopeMismatch'));
        }

        // Strict separation of parser_argument, datatable, docstring, and fixture in step_apply
        const testLines = testSrc.split(/\r?\n/);
        const applyLine = testLines.findIndex(l => l.includes('def step_apply'));

        const discountInsp = inspectPositionInPythonModule(fxIndex, `${root}/tests/test_meta.py`, applyLine, testLines[applyLine].indexOf('discount') + 1);
        assert.ok(discountInsp?.kind === 'parameter' && discountInsp.classification.role === 'parser_argument');
        if (discountInsp.classification.role === 'parser_argument') {
            assert.strictEqual(discountInsp.classification.converter?.kind, 'int');
        }

        const dtInsp = inspectPositionInPythonModule(fxIndex, `${root}/tests/test_meta.py`, applyLine, testLines[applyLine].indexOf('datatable') + 1);
        assert.ok(dtInsp?.kind === 'parameter' && dtInsp.classification.role === 'gherkin_special');

        const dsInsp = inspectPositionInPythonModule(fxIndex, `${root}/tests/test_meta.py`, applyLine, testLines[applyLine].indexOf('docstring') + 1);
        assert.ok(dsInsp?.kind === 'parameter' && dsInsp.classification.role === 'gherkin_special');

        const fxInsp = inspectPositionInPythonModule(fxIndex, `${root}/tests/test_meta.py`, applyLine, testLines[applyLine].indexOf('api_client') + 1);
        assert.ok(fxInsp?.kind === 'parameter' && fxInsp.classification.role === 'fixture' && fxInsp.classification.status === 'resolved');

        // `@pytest.mark.usefixtures("api_client")` + parameter consumer both show up in Find References
        const apiRefs = findPytestBddFixtureReferences(fxIndex, 'api_client', `${root}/conftest.py`, true);
        assert.ok(apiRefs.some(r => r.kind === 'declaration'));
        assert.ok(apiRefs.some(r => r.kind === 'parameter_consumer'));
        assert.ok(apiRefs.some(r => r.kind === 'usefixtures_consumer'));

        // Dependency graph terminates cleanly on cyclic fixtures and flags cycleDetected
        const cycleGraph = getFixtureDependencyGraph(fxIndex, `${root}/conftest.py`, 'cycle_a');
        assert.strictEqual(cycleGraph.length, 2);
        assert.ok(cycleGraph.some(n => n.cycleDetected === true));
    });

    test('surfaces uncertainty for dynamic injection, custom parsers, and external plugins while never capturing fixture values (SEC-006)', () => {
        const root = '/workspace/sec-dyn';
        const secretParam = 'sk-live-SUPERSECRET-VALUE-999';
        const secretReturn = 'ghp_DO_NOT_CAPTURE_RETURN_888';
        const secretDefault = 'Bearer_DO_NOT_CAPTURE_DEFAULT_777';

        const conftestSrc = `import pytest
pytest_plugins = ["pytest_mock"]

@pytest.fixture(params=["${secretParam}"])
def secret_fixture(request):
    dyn = request.getfixturevalue("runtime_secret")
    return "${secretReturn}"
`;
        const testSrc = `from pytest_bdd import given

@given(MyCustomParser("step %x%"))
def step_custom(injected_by_parser, mocker, secret_fixture="${secretDefault}"):
    pass
`;

        const modules = [
            { uri: `${root}/conftest.py`, relativePath: 'conftest.py', source: conftestSrc },
            { uri: `${root}/tests/test_sec.py`, relativePath: 'tests/test_sec.py', source: testSrc }
        ];
        const vis = buildPytestBddVisibilityIndex({ projectRootUri: root, modules });
        const fxIndex = buildPytestBddFixtureIntelligenceIndex(
            vis,
            new Map(modules.map(m => [m.uri, m.source]))
        );

        // SEC-006: Serialized index MUST NEVER contain fixture param, return, or default secret values!
        const serialized = JSON.stringify(fxIndex);
        assert.ok(!serialized.includes(secretParam), 'Fixture params values must never be captured');
        assert.ok(!serialized.includes(secretReturn), 'Fixture return values must never be captured');
        assert.ok(!serialized.includes(secretDefault), 'Parameter default values must never be captured');

        // Dynamic injection detected on secret_fixture
        const secretMeta = getModuleFixtureMetadata(fxIndex, `${root}/conftest.py`)!.fixtures[0];
        assert.strictEqual(secretMeta.isParametrized, true);
        assert.strictEqual(secretMeta.hasDynamicInjection, true);

        // Parameter in custom-parser step with external plugin -> unknown_plugin_fixture + mayBeParserArgument
        const testLines = testSrc.split(/\r?\n/);
        const fnLine = testLines.findIndex(l => l.includes('def step_custom'));
        const mockerInsp = inspectPositionInPythonModule(
            fxIndex,
            `${root}/tests/test_sec.py`,
            fnLine,
            testLines[fnLine].indexOf('mocker') + 1
        );
        assert.ok(mockerInsp?.kind === 'parameter' && mockerInsp.classification.role === 'fixture');
        if (mockerInsp.classification.role === 'fixture') {
            assert.strictEqual(mockerInsp.classification.status, 'unknown_plugin_fixture');
            assert.strictEqual(mockerInsp.classification.mayBeParserArgument, true);
        }
    });
});
