import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const baselineVerifier = require('../../../scripts/verify-baseline.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const LIVE_BASELINE_DOC = path.join(REPO_ROOT, 'docs', 'baseline_1_8_9.md');
const LIVE_PACKAGE_JSON = path.join(REPO_ROOT, 'package.json');

suite('Verified v1.8.9 Baseline Snapshot Validation Suite', () => {
    let tmpDir: string;

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-baseline-test-'));
    });

    teardown(() => {
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('live docs/baseline_1_8_9.md passes audit against package.json and available Node runtime', () => {
        const result = baselineVerifier.auditBaselineSnapshot({
            baselineDocPath: LIVE_BASELINE_DOC,
            packageJsonPath: LIVE_PACKAGE_JSON,
            gitPorcelain: '',
            checkResults: [
                { name: 'check:test-quality', exitCode: 0 },
                { name: 'check:release-gate', exitCode: 0 },
                { name: 'check:reproducible-build', exitCode: 0 }
            ],
            requiredRuntimes: [
                { name: 'node', executable: process.execPath, args: ['-v'] }
            ]
        });

        assert.strictEqual(result.ok, true, `Expected live baseline audit to pass, got: ${JSON.stringify(result.errors)}`);
        assert.deepStrictEqual(result.errors, []);
    });

    test('fails with explicit error when baseline tracking file is missing', () => {
        const missingPath = path.join(tmpDir, 'nonexistent_baseline.md');
        const result = baselineVerifier.auditBaselineSnapshot({
            baselineDocPath: missingPath,
            packageJsonPath: LIVE_PACKAGE_JSON
        });

        assert.strictEqual(result.ok, false, 'Missing tracking file must fail baseline audit');
        assert.ok(
            result.errors.some((e: string) => e.startsWith('missing_baseline_doc:')),
            `Expected missing_baseline_doc error, got: ${JSON.stringify(result.errors)}`
        );
    });

    test('detects dirty working tree (modified tracked and untracked files) and fails strict audit', () => {
        const parsed = baselineVerifier.parseGitStatusPorcelain([
            ' M src/extension.ts',
            '?? scratch_temp.txt',
            '?? assets/__pycache__/formatter.pyc'
        ].join('\n'), { ignorePrefixes: ['assets/__pycache__/'] });

        assert.strictEqual(parsed.clean, false);
        assert.strictEqual(parsed.trackedClean, false);
        assert.deepStrictEqual(parsed.dirtyTracked, ['src/extension.ts']);
        assert.deepStrictEqual(parsed.untracked, ['scratch_temp.txt']);

        const audit = baselineVerifier.auditBaselineSnapshot({
            baselineDocPath: LIVE_BASELINE_DOC,
            packageJsonPath: LIVE_PACKAGE_JSON,
            gitPorcelain: ' M src/execution.ts\n'
        });
        assert.strictEqual(audit.ok, false, 'Dirty working tree must fail strict baseline audit');
        assert.ok(
            audit.errors.some((e: string) => e.startsWith('dirty_working_tree:') && e.includes('src/execution.ts')),
            `Expected dirty_working_tree error referencing src/execution.ts, got: ${JSON.stringify(audit.errors)}`
        );
    });

    test('reports failing baseline checks with non-zero exit codes rather than silently passing', () => {
        const evalRes = baselineVerifier.evaluateBaselineChecks([
            { name: 'check:test-quality', exitCode: 0 },
            { name: 'check:release-gate', exitCode: 1, stderr: 'Missing required gate' }
        ]);
        assert.strictEqual(evalRes.ok, false);
        assert.strictEqual(evalRes.failed.length, 1);
        assert.strictEqual(evalRes.failed[0].name, 'check:release-gate');

        const audit = baselineVerifier.auditBaselineSnapshot({
            baselineDocPath: LIVE_BASELINE_DOC,
            packageJsonPath: LIVE_PACKAGE_JSON,
            checkResults: [
                { name: 'check:release-gate', exitCode: 2, stderr: 'Gate mismatch' }
            ]
        });
        assert.strictEqual(audit.ok, false);
        assert.ok(
            audit.errors.some((e: string) => e.startsWith('failing_baseline_check:') && e.includes('exitCode=2')),
            `Expected failing_baseline_check error, got: ${JSON.stringify(audit.errors)}`
        );
    });

    test('detects unavailable runtime executables cleanly and fails runtime readiness check', () => {
        const probe = baselineVerifier.probeRuntime('__definitely_missing_runtime_binary_xyz__', ['--version']);
        assert.strictEqual(probe.available, false);
        assert.ok(probe.reason && probe.reason.length > 0);

        const audit = baselineVerifier.auditBaselineSnapshot({
            baselineDocPath: LIVE_BASELINE_DOC,
            packageJsonPath: LIVE_PACKAGE_JSON,
            requiredRuntimes: [
                { name: 'pytest-bdd', executable: '__definitely_missing_runtime_binary_xyz__', args: ['--version'] }
            ]
        });
        assert.strictEqual(audit.ok, false, 'Unavailable required runtime must fail audit');
        assert.ok(
            audit.errors.some((e: string) => e.startsWith('unavailable_runtime:') && e.includes('pytest-bdd')),
            `Expected unavailable_runtime error, got: ${JSON.stringify(audit.errors)}`
        );
    });

    test('real Behave sample fixture executes cleanly when Python Behave is installed', () => {
        const pyProbe = baselineVerifier.probeRuntime('python', ['-m', 'behave', '--version']);
        if (!pyProbe.available) {
            // Explicitly assert negative probe shape when Behave runtime is absent on a host
            assert.strictEqual(pyProbe.available, false);
            return;
        }

        const fixtureFeature = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'behave', 'features', 'hello.feature');
        const run = cp.spawnSync('python', ['-m', 'behave', fixtureFeature], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            shell: false,
            timeout: 15000
        });
        assert.strictEqual(run.status, 0, `Expected real Behave fixture to pass, stderr=${run.stderr}`);
        assert.ok(
            (run.stdout || '').includes('1 scenario passed'),
            `Expected real Behave output to report 1 scenario passed, got: ${run.stdout}`
        );
    });
});
