import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    ProjectDetectionRequest
} from '../../frameworks/contracts';
import {
    StaticFileReader,
    detectPytestBddStatically,
    inspectIniConfigText,
    inspectPyprojectTomlText,
    inspectPythonSourceForPytestBdd,
    isIgnoredStaticDetectionPath
} from '../../frameworks/pytestBddDetection';
import { createMultiFrameworkRegistry } from '../../executionInspector/defaultAdapters';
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

function createVirtualReader(files: Readonly<Record<string, string>>): StaticFileReader {
    return async (relPath: string) => {
        const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
        if (Object.prototype.hasOwnProperty.call(files, normalized)) {
            return { ok: true, content: files[normalized] };
        }
        return { ok: false, kind: 'missing' };
    };
}

suite('Static pytest-bdd Project Detection Test Suite', () => {
    test('detector performs zero code execution, has zero vscode/child_process imports, and ignores virtualenv/cache paths', () => {
        const src = fs.readFileSync(
            path.join(REPO_ROOT, 'src', 'frameworks', 'pytestBddDetection.ts'),
            'utf8'
        );
        assert.strictEqual(
            /import\s+.*from\s+['"]vscode['"]/.test(src),
            false,
            'Static detector must remain vscode-free'
        );
        assert.strictEqual(
            /\b(?:child_process|spawn|execFile|execSync|eval\s*\(|new\s+Function)\b/.test(src),
            false,
            'Static detector must never spawn processes or execute workspace code'
        );

        assert.strictEqual(isIgnoredStaticDetectionPath('.venv/Lib/site-packages/pytest_bdd/plugin.py'), true);
        assert.strictEqual(isIgnoredStaticDetectionPath('venv/bin/pytest.py'), true);
        assert.strictEqual(isIgnoredStaticDetectionPath('node_modules/foo/test.py'), true);
        assert.strictEqual(isIgnoredStaticDetectionPath('tests/test_login.py'), false);
        assert.strictEqual(isIgnoredStaticDetectionPath('pyproject.toml'), false);
    });

    test('accurately classifies real committed Behave-only and pytest-bdd-only fixtures via createMultiFrameworkRegistry', async () => {
        const registry = createMultiFrameworkRegistry();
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

        // 1. Behave-only real fixture -> detected strictly as Behave; pytest-bdd reports detected=false
        const pytestOnBehave = await detectPytestBddStatically(behaveReq);
        assert.ok(pytestOnBehave);
        assert.strictEqual(pytestOnBehave!.detected, false);
        assert.strictEqual(pytestOnBehave!.confidence, 'none');

        const behaveOwner = await registry.resolveProjectOwnership(
            { projectRootCanonicalUri: behaveRootUri, label: 'behave_project' },
            behaveReq
        );
        assert.strictEqual(behaveOwner.status, 'resolved');
        if (behaveOwner.status === 'resolved') {
            assert.strictEqual(behaveOwner.frameworkId, 'behave');
        }

        // 2. pytest-bdd-only real fixture -> detected with high confidence from pyproject.toml, requirements.txt, and Python imports
        const pytestReport = await detectPytestBddStatically(pytestReq);
        assert.ok(pytestReport);
        assert.strictEqual(pytestReport!.detected, true);
        assert.strictEqual(pytestReport!.confidence, 'high');
        assert.strictEqual(pytestReport!.isPlainPytestOnly, false);
        assert.ok(pytestReport!.strongSignals.some(s => s.file === 'pyproject.toml' && s.kind === 'config'));
        assert.ok(pytestReport!.strongSignals.some(s => s.file === 'requirements.txt' && s.kind === 'dependency'));
        assert.ok(pytestReport!.strongSignals.some(s => s.kind === 'python_import'));

        const pytestOwner = await registry.resolveProjectOwnership(
            { projectRootCanonicalUri: pytestRootUri, label: 'pytest_bdd_project' },
            pytestReq
        );
        assert.strictEqual(pytestOwner.status, 'resolved');
        if (pytestOwner.status === 'resolved') {
            assert.strictEqual(pytestOwner.frameworkId, 'pytest-bdd');
            assert.strictEqual(pytestOwner.source, 'static_evidence');
        }
    });

    test('distinguishes plain pytest projects (including comments/docstrings mentioning pytest_bdd) from real pytest-bdd projects', async () => {
        const plainPytestFiles: Record<string, string> = {
            'pyproject.toml': [
                '[project]',
                'name = "plain-service"',
                'dependencies = [',
                '  "pytest>=8.3.5",',
                '  # "pytest-bdd>=8.1.0" commented out intentionally',
                ']',
                '[tool.pytest.ini_options]',
                'testpaths = ["tests"]',
                'addopts = "-ra"'
            ].join('\n'),
            'pytest.ini': '[pytest]\nmarkers =\n    slow: marks tests as slow\n',
            'conftest.py': 'import pytest\n\n@pytest.fixture\ndef client():\n    return object()\n',
            'tests/test_api.py': [
                'import pytest',
                '"""',
                'Documentation example only (must NOT trigger detection):',
                'from pytest_bdd import scenario, given, when, then',
                '"""',
                '# import pytest_bdd',
                'def test_health(client):',
                '    assert client is not None'
            ].join('\n'),
            // Package inside .venv must be ignored
            '.venv/lib/site-packages/pytest_bdd/plugin.py': 'import pytest_bdd\n'
        };

        const report = await detectPytestBddStatically(
            {
                workspaceRootCanonicalUri: 'file:///workspace/plain-pytest',
                fileScheme: 'file',
                candidateRelativePaths: Object.keys(plainPytestFiles)
            },
            { readFile: createVirtualReader(plainPytestFiles) }
        );

        assert.ok(report);
        assert.strictEqual(report!.detected, false, 'Plain pytest project must never be falsely detected as pytest-bdd');
        assert.strictEqual(report!.confidence, 'none');
        assert.strictEqual(report!.isPlainPytestOnly, true);
        assert.ok(report!.plainPytestSignals.length >= 3);
        assert.strictEqual(report!.strongSignals.length, 0);
    });

    test('detects pytest-bdd with no dependency file via Python imports, and via setup.cfg / pytest.ini / requirements-dev.txt', async () => {
        // 1. No dependency file at all — only static Python import
        const noDepsFiles: Record<string, string> = {
            'features/login.feature': 'Feature: Login\n  Scenario: Ok\n    Given user\n',
            'tests/test_login.py': 'from pytest_bdd import scenarios, given\n\nscenarios("../features/login.feature")\n'
        };
        const noDepsReport = await detectPytestBddStatically(
            {
                workspaceRootCanonicalUri: 'file:///workspace/no-deps',
                fileScheme: 'file',
                candidateRelativePaths: Object.keys(noDepsFiles)
            },
            { readFile: createVirtualReader(noDepsFiles) }
        );
        assert.ok(noDepsReport);
        assert.strictEqual(noDepsReport!.detected, true);
        assert.strictEqual(noDepsReport!.confidence, 'high');
        assert.strictEqual(noDepsReport!.strongSignals[0].kind, 'python_import');

        // 2. setup.cfg (`[tool:pytest]` + `[options.extras_require]`)
        const setupCfgText = [
            '[options]',
            'install_requires =',
            '    requests>=2.31',
            '[options.extras_require]',
            'test =',
            '    pytest>=8.3.5',
            '    pytest-bdd>=8.1.0',
            '[tool:pytest]',
            'bdd_features_base_dir = features/'
        ].join('\n');
        const setupParsed = inspectIniConfigText('setup.cfg', 'setup_cfg', setupCfgText);
        assert.strictEqual(setupParsed.diagnostics.length, 0);
        assert.ok(setupParsed.signals.some(s => s.kind === 'dependency' && s.strength === 'strong'));
        assert.ok(setupParsed.signals.some(s => s.kind === 'config' && s.strength === 'strong'));

        // 3. pytest.ini (`[pytest]` `bdd_features_base_dir`)
        const pytestIniParsed = inspectIniConfigText(
            'pytest.ini',
            'pytest_ini',
            '[pytest]\nbdd_features_base_dir = specs/features\n'
        );
        assert.ok(pytestIniParsed.signals.some(s => s.kind === 'config' && s.strength === 'strong'));

        // 4. requirements-dev.txt
        const reqFiles: Record<string, string> = {
            'requirements-dev.txt': '# dev tooling\npytest==8.3.5\npytest-bdd==8.1.0\n'
        };
        const reqReport = await detectPytestBddStatically(
            {
                workspaceRootCanonicalUri: 'file:///workspace/req-dev',
                fileScheme: 'file',
                candidateRelativePaths: Object.keys(reqFiles)
            },
            { readFile: createVirtualReader(reqFiles) }
        );
        assert.ok(reqReport && reqReport.detected && reqReport.confidence === 'high');
    });

    test('handles malformed pyproject.toml/pytest.ini safely, keeps dynamic evidence uncertain, and marks mixed Behave+pytest-bdd projects ambiguous', async () => {
        // 1. Malformed pyproject.toml & pytest.ini never throw and emit structured MALFORMED_CONFIG diagnostics
        const brokenToml = inspectPyprojectTomlText(
            'pyproject.toml',
            '[tool.pytest.ini_options\nnot-a-valid-line\ndependencies = [\n  "pytest>=8.3.5"\n'
        );
        assert.ok(brokenToml.diagnostics.some(d => d.code === 'MALFORMED_CONFIG'));

        const brokenIni = inspectIniConfigText(
            'pytest.ini',
            'pytest_ini',
            '[pytest\ngarbage without delimiter\n'
        );
        assert.ok(brokenIni.diagnostics.some(d => d.code === 'MALFORMED_CONFIG'));

        // 2. Dynamic evidence (`pytest_plugins = load_plugins()`, `importlib.import_module`) stays uncertain (low confidence -> unknown ownership)
        const dynamicFiles: Record<string, string> = {
            'features/checkout.feature': 'Feature: Checkout\n  Scenario: Ok\n    Given cart\n',
            'conftest.py': 'import importlib\npytest_plugins = load_dynamic_bdd_plugins()\nmod = importlib.import_module("pytest_bdd")\n'
        };
        const dynamicSignals = inspectPythonSourceForPytestBdd('conftest.py', dynamicFiles['conftest.py']);
        assert.ok(dynamicSignals.some(s => s.kind === 'dynamic_plugin' && s.strength === 'uncertain'));

        const dynamicReport = await detectPytestBddStatically(
            {
                workspaceRootCanonicalUri: 'file:///workspace/dynamic-only',
                fileScheme: 'file',
                candidateRelativePaths: Object.keys(dynamicFiles)
            },
            { readFile: createVirtualReader(dynamicFiles) }
        );
        assert.ok(dynamicReport);
        assert.strictEqual(dynamicReport!.confidence, 'low');
        assert.strictEqual(dynamicReport!.hasDynamicOrUncertainEvidence, true);

        const dynRegistry = createMultiFrameworkRegistry(undefined, { readFile: createVirtualReader(dynamicFiles) });
        const dynOwnership = await dynRegistry.resolveProjectOwnership(
            { projectRootCanonicalUri: 'file:///workspace/dynamic-only', label: 'dynamic-only' },
            {
                workspaceRootCanonicalUri: 'file:///workspace/dynamic-only',
                fileScheme: 'file',
                candidateRelativePaths: Object.keys(dynamicFiles)
            }
        );
        assert.strictEqual(
            dynOwnership.status,
            'unknown',
            'Dynamic/uncertain evidence must NOT silently resolve to pytest-bdd or Behave'
        );

        // 3. Mixed project with BOTH Behave and pytest-bdd on disk -> ambiguous (prompts explicit selection, never guesses!)
        const tmpMixed = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-mixed-detect-'));
        try {
            fs.mkdirSync(path.join(tmpMixed, 'features', 'steps'), { recursive: true });
            fs.mkdirSync(path.join(tmpMixed, 'tests'), { recursive: true });
            fs.writeFileSync(path.join(tmpMixed, 'behave.ini'), '[behave]\ncolor = true\n', 'utf8');
            fs.writeFileSync(path.join(tmpMixed, 'features', 'steps', 'steps.py'), 'from behave import given\n', 'utf8');
            fs.writeFileSync(
                path.join(tmpMixed, 'pyproject.toml'),
                '[project]\ndependencies = ["pytest-bdd>=8.1.0"]\n[tool.pytest.ini_options]\nbdd_features_base_dir = "features"\n',
                'utf8'
            );
            fs.writeFileSync(
                path.join(tmpMixed, 'tests', 'test_mixed.py'),
                'from pytest_bdd import scenarios\nscenarios("../features")\n',
                'utf8'
            );

            const mixedRootUri = ResourceIdentity.getCanonicalUriString(vscode.Uri.file(tmpMixed));
            const mixedReq: ProjectDetectionRequest = {
                workspaceRootCanonicalUri: mixedRootUri,
                workspaceRootPath: tmpMixed,
                fileScheme: 'file',
                candidateRelativePaths: collectRelativePaths(tmpMixed)
            };

            const mixedRegistry = createMultiFrameworkRegistry();
            const mixedOwner = await mixedRegistry.resolveProjectOwnership(
                { projectRootCanonicalUri: mixedRootUri, label: 'mixed' },
                mixedReq
            );
            assert.strictEqual(mixedOwner.status, 'ambiguous');
            if (mixedOwner.status === 'ambiguous') {
                assert.strictEqual(mixedOwner.requiresSelection, true);
                assert.deepStrictEqual(mixedOwner.candidateFrameworkIds, ['behave', 'pytest-bdd']);
            }
        } finally {
            try {
                fs.rmSync(tmpMixed, { recursive: true, force: true });
            } catch {
                // Best-effort cleanup
            }
        }
    });

    test('handles adversarial ReDoS inputs for TOML section headers and pytest_plugins in linear time', () => {
        // 1. Adversarial TOML section header (`".` repeated 20k times with trailing invalid char)
        const adversarialToml = `[${'".'.repeat(20_000)}!\n`;
        const tomlStart = Date.now();
        const tomlRes = inspectPyprojectTomlText('pyproject.toml', adversarialToml);
        const tomlElapsedMs = Date.now() - tomlStart;
        assert.ok(tomlElapsedMs < 500, `TOML header inspection must stay linear (took ${tomlElapsedMs}ms)`);
        assert.ok(tomlRes.diagnostics.some(d => d.code === 'MALFORMED_CONFIG'));

        // Mismatched TOML brackets (`[[section]`) must also be flagged as malformed
        const mismatchedToml = inspectPyprojectTomlText('pyproject.toml', '[[tool.pytest]\n');
        assert.ok(mismatchedToml.diagnostics.some(d => d.code === 'MALFORMED_CONFIG'));

        // 2. Adversarial pytest_plugins assignment (`["!" "!" ...]` repeated 20k times)
        const adversarialPlugins = `pytest_plugins = ["!"${' "!"'.repeat(20_000)}]\n`;
        const pyStart = Date.now();
        const pySignals = inspectPythonSourceForPytestBdd('conftest.py', adversarialPlugins);
        const pyElapsedMs = Date.now() - pyStart;
        assert.ok(pyElapsedMs < 500, `pytest_plugins inspection must stay linear (took ${pyElapsedMs}ms)`);
        assert.ok(pySignals.some(s => s.kind === 'dynamic_plugin' && s.strength === 'uncertain'));

        // 3. Valid static pytest_plugins list/tuple/string must NOT be flagged as dynamic
        assert.strictEqual(
            inspectPythonSourceForPytestBdd('conftest.py', 'pytest_plugins = ["my_plugin", "other_plugin",]\n').length,
            0
        );
        assert.strictEqual(
            inspectPythonSourceForPytestBdd('conftest.py', 'pytest_plugins = ("my_plugin", "other_plugin")\n').length,
            0
        );
        assert.strictEqual(
            inspectPythonSourceForPytestBdd('conftest.py', 'pytest_plugins = "my_plugin"\n').length,
            0
        );
    });
});
