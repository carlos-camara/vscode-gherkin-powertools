import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
    EDITOR_RUNTIME_CONTRACT,
    PYTHON_BDD_TOOLCHAIN_MATRIX,
    UPSTREAM_TOOLCHAIN_LICENSES,
    compareSemVer,
    evaluateBehaveToolchain,
    evaluatePytestBddToolchain,
    parsePinnedRequirements,
    parseToolchainVersion
} from '../../utils/toolchainMatrix';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const FIXTURE_ROOT = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'toolchain-matrix');

function readFixturePins(fixtureDirName: string): ReadonlyMap<string, string> {
    const reqPath = path.join(FIXTURE_ROOT, fixtureDirName, 'requirements.txt');
    assert.ok(fs.existsSync(reqPath), `Missing committed matrix fixture: ${reqPath}`);
    return parsePinnedRequirements(fs.readFileSync(reqPath, 'utf8'));
}

suite('Supported Python BDD & Toolchain Matrix Test Suite', () => {
    test('pinned offline fixtures match minimum and current compatible combinations for Behave and pytest-bdd', () => {
        const behaveMinPins = readFixturePins('behave-minimum');
        const behaveMinResult = evaluateBehaveToolchain({
            pythonVersion: 'Python 3.10.14',
            behaveVersion: `behave ${behaveMinPins.get('behave')}`,
            offline: true
        });
        assert.strictEqual(behaveMinResult.status, 'supported');
        assert.strictEqual(behaveMinResult.supported, true);
        assert.strictEqual(behaveMinResult.detected, true);
        assert.strictEqual(behaveMinResult.tier, 'minimum');
        assert.strictEqual(behaveMinResult.matchedPairId, 'behave-min');
        assert.strictEqual(behaveMinResult.reasonCode, 'matched_minimum_pair');

        const behaveCurrentPins = readFixturePins('behave-current');
        const behaveCurrentResult = evaluateBehaveToolchain({
            pythonVersion: 'Python 3.13.17',
            behaveVersion: `behave ${behaveCurrentPins.get('behave')}`,
            offline: true
        });
        assert.strictEqual(behaveCurrentResult.status, 'supported');
        assert.strictEqual(behaveCurrentResult.tier, 'current');
        assert.strictEqual(behaveCurrentResult.matchedPairId, 'behave-current');
        assert.strictEqual(behaveCurrentResult.implementationStage, 'active');

        const bddMinPins = readFixturePins('pytest-bdd-minimum');
        const bddMinResult = evaluatePytestBddToolchain({
            pythonVersion: 'Python 3.10.14',
            pytestVersion: `pytest ${bddMinPins.get('pytest')}`,
            pytestBddVersion: bddMinPins.get('pytest-bdd'),
            offline: true
        });
        assert.strictEqual(bddMinResult.status, 'supported');
        assert.strictEqual(bddMinResult.tier, 'minimum');
        assert.strictEqual(bddMinResult.matchedPairId, 'pytest-bdd-min');
        assert.strictEqual(bddMinResult.implementationStage, 'contract_pinned');

        const bddCurrentPins = readFixturePins('pytest-bdd-current');
        const bddCurrentResult = evaluatePytestBddToolchain({
            pythonVersion: 'Python 3.13.17',
            pytestVersion: `pytest ${bddCurrentPins.get('pytest')}`,
            pytestBddVersion: bddCurrentPins.get('pytest-bdd'),
            offline: true
        });
        assert.strictEqual(bddCurrentResult.status, 'supported');
        assert.strictEqual(bddCurrentResult.tier, 'current');
        assert.strictEqual(bddCurrentResult.matchedPairId, 'pytest-bdd-current');
        assert.strictEqual(bddCurrentResult.implementationStage, 'contract_pinned');
    });

    test('real local Python and Behave toolchain validates cleanly against the Behave contract when installed', () => {
        const pyProbe = cp.spawnSync('python', ['--version'], { encoding: 'utf8', shell: false });
        const behaveProbe = cp.spawnSync('python', ['-m', 'behave', '--version'], { encoding: 'utf8', shell: false });

        if (pyProbe.status === 0 && behaveProbe.status === 0) {
            const pyOut = `${pyProbe.stdout || ''}${pyProbe.stderr || ''}`.trim();
            const behaveOut = `${behaveProbe.stdout || ''}${behaveProbe.stderr || ''}`.trim();
            const liveResult = evaluateBehaveToolchain({
                pythonVersion: pyOut,
                behaveVersion: behaveOut
            });
            assert.strictEqual(liveResult.status, 'supported', `Expected local Python/Behave to be supported, got: ${liveResult.message}`);
            assert.strictEqual(liveResult.supported, true);
            assert.strictEqual(liveResult.missingTools.length, 0);
        } else {
            // Even on machines without Python/Behave installed, missing tools must produce explicit negative outcomes
            const missingResult = evaluateBehaveToolchain({
                pythonVersion: pyProbe.status === 0 ? `${pyProbe.stdout || ''}${pyProbe.stderr || ''}`.trim() : undefined,
                behaveVersion: undefined
            });
            assert.strictEqual(missingResult.status, 'missing_tool');
            assert.strictEqual(missingResult.supported, false);
            assert.ok(missingResult.missingTools.length > 0);
        }
    });

    test('rejects unsupported Python, Behave, pytest, and pytest-bdd versions while preserving detection truth', () => {
        const oldPythonBehave = evaluateBehaveToolchain({ pythonVersion: '3.7.17', behaveVersion: '1.2.6' });
        assert.strictEqual(oldPythonBehave.status, 'detected_unsupported');
        assert.strictEqual(oldPythonBehave.detected, true);
        assert.strictEqual(oldPythonBehave.supported, false);
        assert.strictEqual(oldPythonBehave.reasonCode, 'unsupported_python_version');

        const oldBehave = evaluateBehaveToolchain({ pythonVersion: '3.12.4', behaveVersion: '1.2.5' });
        assert.strictEqual(oldBehave.status, 'detected_unsupported');
        assert.strictEqual(oldBehave.detected, true);
        assert.strictEqual(oldBehave.supported, false);
        assert.strictEqual(oldBehave.reasonCode, 'unsupported_behave_version');

        const eolPythonBdd9 = evaluatePytestBddToolchain({
            pythonVersion: '3.9.20',
            pytestVersion: '9.2.0',
            pytestBddVersion: '9.0.1'
        });
        assert.strictEqual(eolPythonBdd9.status, 'detected_unsupported');
        assert.strictEqual(eolPythonBdd9.detected, true);
        assert.strictEqual(eolPythonBdd9.supported, false);
        assert.strictEqual(eolPythonBdd9.reasonCode, 'unsupported_python_version');

        const oldPytest = evaluatePytestBddToolchain({
            pythonVersion: '3.12.0',
            pytestVersion: '7.4.4',
            pytestBddVersion: '8.1.0'
        });
        assert.strictEqual(oldPytest.status, 'detected_unsupported');
        assert.strictEqual(oldPytest.reasonCode, 'unsupported_pytest_version');

        const oldPytestBdd = evaluatePytestBddToolchain({
            pythonVersion: '3.12.0',
            pytestVersion: '8.3.5',
            pytestBddVersion: '7.3.0'
        });
        assert.strictEqual(oldPytestBdd.status, 'detected_unsupported');
        assert.strictEqual(oldPytestBdd.reasonCode, 'unsupported_pytest_bdd_version');

        const futurePytestBdd = evaluatePytestBddToolchain({
            pythonVersion: '3.13.17',
            pytestVersion: '9.2.0',
            pytestBddVersion: '10.0.0'
        });
        assert.strictEqual(futurePytestBdd.status, 'detected_unsupported');
        assert.strictEqual(futurePytestBdd.supported, false);
        assert.strictEqual(futurePytestBdd.reasonCode, 'unsupported_pytest_bdd_version');
    });

    test('distinguishes missing tools, plain pytest without pytest-bdd, and offline wheelhouse guidance', () => {
        const missingPython = evaluateBehaveToolchain({ pythonVersion: undefined, behaveVersion: undefined, offline: true });
        assert.strictEqual(missingPython.status, 'missing_tool');
        assert.strictEqual(missingPython.supported, false);
        assert.deepStrictEqual(missingPython.missingTools, ['python']);
        assert.ok(missingPython.guidance.includes('--no-index'), 'Offline guidance must mention offline wheelhouse install');
        assert.ok(missingPython.guidance.includes('never auto-installs'));

        const missingBehave = evaluateBehaveToolchain({ pythonVersion: '3.13.17', behaveVersion: '' });
        assert.strictEqual(missingBehave.status, 'missing_tool');
        assert.deepStrictEqual(missingBehave.missingTools, ['behave']);
        assert.strictEqual(missingBehave.detected, false);

        const missingPytest = evaluatePytestBddToolchain({ pythonVersion: '3.13.17', pytestVersion: undefined, pytestBddVersion: undefined });
        assert.strictEqual(missingPytest.status, 'missing_tool');
        assert.deepStrictEqual(missingPytest.missingTools, ['pytest', 'pytest-bdd']);

        // Committed plain-pytest-only fixture must NOT be mistaken for pytest-bdd
        const plainPytestPins = readFixturePins('plain-pytest-only');
        const plainPytestResult = evaluatePytestBddToolchain({
            pythonVersion: '3.13.17',
            pytestVersion: plainPytestPins.get('pytest'),
            pytestBddVersion: plainPytestPins.get('pytest-bdd'),
            offline: true
        });
        assert.strictEqual(plainPytestResult.status, 'missing_tool');
        assert.strictEqual(plainPytestResult.detected, false);
        assert.strictEqual(plainPytestResult.supported, false);
        assert.strictEqual(plainPytestResult.reasonCode, 'missing_pytest_bdd');
        assert.deepStrictEqual(plainPytestResult.missingTools, ['pytest-bdd']);
        assert.ok(plainPytestResult.guidance.includes('--no-index'));
    });

    test('rejects incompatible pytest/pytest-bdd pairs, conflicting plugins, and unparseable version strings', () => {
        const incompatiblePins = readFixturePins('incompatible-pair');
        const mismatchResult = evaluatePytestBddToolchain({
            pythonVersion: '3.13.17',
            pytestVersion: incompatiblePins.get('pytest'),
            pytestBddVersion: incompatiblePins.get('pytest-bdd')
        });
        assert.strictEqual(mismatchResult.status, 'incompatible_pair');
        assert.strictEqual(mismatchResult.detected, true);
        assert.strictEqual(mismatchResult.supported, false);
        assert.strictEqual(mismatchResult.reasonCode, 'incompatible_pytest_pair');

        const reverseMismatch = evaluatePytestBddToolchain({
            pythonVersion: '3.12.0',
            pytestVersion: '8.3.5',
            pytestBddVersion: '9.0.1'
        });
        assert.strictEqual(reverseMismatch.status, 'incompatible_pair');
        assert.strictEqual(reverseMismatch.reasonCode, 'incompatible_pytest_pair');

        const conflictingPlugin = evaluatePytestBddToolchain({
            pythonVersion: '3.13.17',
            pytestVersion: '9.2.0',
            pytestBddVersion: '9.0.1',
            installedPlugins: [{ name: 'pytest-gherkin', version: '0.2.0' }]
        });
        assert.strictEqual(conflictingPlugin.status, 'incompatible_pair');
        assert.strictEqual(conflictingPlugin.supported, false);
        assert.strictEqual(conflictingPlugin.reasonCode, 'incompatible_pytest_plugin');
        assert.ok(conflictingPlugin.guidance.includes('pytest-gherkin'));

        const malformedBehave = evaluateBehaveToolchain({ pythonVersion: '3.13.17', behaveVersion: 'dev-snapshot' });
        assert.strictEqual(malformedBehave.status, 'unknown');
        assert.strictEqual(malformedBehave.supported, false);
        assert.strictEqual(malformedBehave.reasonCode, 'unparseable_version');

        const malformedPytest = evaluatePytestBddToolchain({ pythonVersion: 'not-a-version', pytestVersion: '9.2.0', pytestBddVersion: '9.0.1' });
        assert.strictEqual(malformedPytest.status, 'unknown');
        assert.strictEqual(malformedPytest.supported, false);
        assert.strictEqual(malformedPytest.reasonCode, 'unparseable_version');

        const v1 = parseToolchainVersion('1.2.6');
        const v2 = parseToolchainVersion('1.3.3');
        assert.ok(v1 && v2 && compareSemVer(v1, v2) < 0);
    });

    test('docs/compatibility.md, package.json, and matrix constants stay aligned with zero blanket support claims', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
        const compatDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'compatibility.md'), 'utf8');

        assert.strictEqual(pkg.engines?.vscode, EDITOR_RUNTIME_CONTRACT.minVscodeEngineRange);
        assert.ok(compatDoc.includes(EDITOR_RUNTIME_CONTRACT.minVscodeEngineRange));
        assert.ok(compatDoc.includes('Detection vs. Support'), 'Compatibility docs must explicitly distinguish detection from support');
        assert.ok(compatDoc.includes('never auto-installs Python packages'));

        for (const pair of [...PYTHON_BDD_TOOLCHAIN_MATRIX.behave.pairs, ...PYTHON_BDD_TOOLCHAIN_MATRIX.pytestBdd.pairs]) {
            assert.ok(compatDoc.includes(pair.python), `docs/compatibility.md missing pinned Python ${pair.python}`);
            if (pair.behave) {
                assert.ok(compatDoc.includes(`behave==${pair.behave}`), `docs/compatibility.md missing behave==${pair.behave}`);
            }
            if (pair.pytest) {
                assert.ok(compatDoc.includes(`pytest==${pair.pytest}`), `docs/compatibility.md missing pytest==${pair.pytest}`);
            }
            if (pair.pytestBdd) {
                assert.ok(compatDoc.includes(`pytest-bdd==${pair.pytestBdd}`), `docs/compatibility.md missing pytest-bdd==${pair.pytestBdd}`);
            }
        }

        for (const lic of UPSTREAM_TOOLCHAIN_LICENSES) {
            assert.ok(compatDoc.includes(lic.component), `docs/compatibility.md missing upstream component ${lic.component}`);
            assert.ok(compatDoc.includes(lic.license), `docs/compatibility.md missing license ${lic.license} for ${lic.component}`);
        }
    });
});
