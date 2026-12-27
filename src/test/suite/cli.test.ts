import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

suite('CLI Integration Tests', () => {
    const cliPath = path.resolve(__dirname, '../../../dist/cli.js');
    const cwd = path.resolve(__dirname, '../../../src/test/fixtures/behave');
    const execOptions = {
        cwd,
        encoding: 'utf8' as const,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    };
    
    const nodeExecutable = process.env.npm_node_execpath || 'node';

    test('analyze --json should output valid JSON and exit code 1 if issues found', () => {
        try {
            cp.execFileSync(nodeExecutable, [cliPath, 'analyze', '--json'], execOptions);
            assert.fail('Should have exited with code 1');
        } catch (err: any) {
            assert.strictEqual(err.status, 1);
            // Extract the JSON part from the output (it might have console.logs before it)
            const output = err.stdout;
            const jsonStart = output.indexOf('[\n');
            const jsonStr = output.substring(jsonStart, output.lastIndexOf(']') + 1);
            const data = JSON.parse(jsonStr);
            assert.ok(Array.isArray(data));
            assert.ok(data.length > 0);
            const titles = data.map((d: any) => d.title);
            assert.ok(titles.includes('Unused Step Definitions') || titles.includes('Undefined Steps'));
        }
    });

    test('analyze without --json should output human-readable text and exit code 1 if issues found', () => {
        try {
            cp.execFileSync(nodeExecutable, [cliPath, 'analyze'], execOptions);
            assert.fail('Should have exited with code 1');
        } catch (err: any) {
            assert.strictEqual(err.status, 1);
            const output = err.stdout;
            assert.ok(output.includes('Found'));
            assert.ok(output.includes('anti-pattern(s)'));
            assert.ok(output.includes('[ERROR]') || output.includes('[WARNING]') || output.includes('[INFO]'));
        }
    });

    test('stats --json should output project statistics', () => {
        const output = cp.execFileSync(nodeExecutable, [cliPath, 'stats', '--json'], execOptions);
        
        const jsonStr = output.substring(output.indexOf('{'), output.lastIndexOf('}') + 1);
        const data = JSON.parse(jsonStr);
        assert.ok(data.totalFiles !== undefined);
        assert.ok(data.totalFeatures !== undefined);
        assert.ok(data.scores !== undefined);
    });

    test('stats without --json should output human-readable report', () => {
        const output = cp.execFileSync(nodeExecutable, [cliPath, 'stats'], execOptions);
        assert.ok(output.includes('--- Gherkin Project Stats ---'));
        assert.ok(output.includes('Files:'));
        assert.ok(output.includes('Features:'));
        assert.ok(output.includes('--- Health Scores ---'));
        assert.ok(output.includes('Overall Health:'));
    });

    test('format --check should exit with code 1 for unformatted files', () => {
        try {
            cp.execFileSync(nodeExecutable, [cliPath, 'format', '--check'], execOptions);
            assert.fail('Should have exited with code 1');
        } catch (err: any) {
            assert.strictEqual(err.status, 1);
            assert.ok(err.stdout.includes('needs formatting'));
        }
    });

    test('--help should output help text and exit with 0', () => {
        const output = cp.execFileSync(nodeExecutable, [cliPath, '--help'], execOptions);
        assert.ok(output.includes('Usage: gherkin-pt'));
        assert.ok(output.includes('analyze'));
        assert.ok(output.includes('stats'));
        assert.ok(output.includes('format'));
    });

    test('unknown command should exit with code 2', () => {
        try {
            cp.execFileSync(nodeExecutable, [cliPath, 'invalid_command'], { ...execOptions, stdio: 'pipe' });
            assert.fail('Should have exited with code 2');
        } catch (err: any) {
            assert.strictEqual(err.status, 2);
            assert.ok(err.stderr.includes('error: unknown command'));
        }
    });

    test('format --check should exit with code 0 for properly formatted files', () => {
        const formattedPath = path.resolve(__dirname, '../../../src/test/fixtures/behave/features/formatted.feature');
        const output = cp.execFileSync(nodeExecutable, [cliPath, 'format', '--check', formattedPath], execOptions);
        assert.ok(output.includes('All files are properly formatted.'));
    });

    test('format without --check should output formatting complete', () => {
        const formattedPath = path.resolve(__dirname, '../../../src/test/fixtures/behave/features/formatted.feature');
        const output = cp.execFileSync(nodeExecutable, [cliPath, 'format', formattedPath], execOptions);
        assert.ok(output.includes('Formatting complete.'));
    });

    test('format should hit catch block and exit 1 on error', () => {
        try {
            cp.execFileSync(nodeExecutable, [cliPath, 'format', 'does_not_exist.feature'], { ...execOptions, stdio: 'pipe' });
            assert.fail('Should have exited with code 1');
        } catch (err: any) {
            assert.strictEqual(err.status, 1);
            assert.ok(err.stderr.includes('Format failed'));
        }
    });

    test('build:cli emits a zero-dependency npm package that executes cleanly without node_modules', () => {
        const repoRoot = path.resolve(__dirname, '../../..');
        const buildScript = path.join(repoRoot, 'scripts', 'build-npm-cli.js');
        const distCliDir = path.join(repoRoot, 'dist-cli');

        cp.execFileSync(nodeExecutable, [buildScript], {
            cwd: repoRoot,
            encoding: 'utf8',
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
        });

        const cliPkg = JSON.parse(fs.readFileSync(path.join(distCliDir, 'package.json'), 'utf8'));
        assert.strictEqual(cliPkg.name, '@carlos-camara/gherkin-pt');
        assert.strictEqual(cliPkg.dependencies, undefined, 'Bundled dist-cli/package.json must not declare redundant runtime dependencies');
        assert.ok(Array.isArray(cliPkg.files) && cliPkg.files.includes('cli.js'), 'dist-cli/package.json must declare an explicit files allowlist');
        assert.ok(fs.existsSync(path.join(distCliDir, 'LICENSE')), 'dist-cli must include LICENSE');
        assert.ok(fs.existsSync(path.join(distCliDir, 'THIRD_PARTY_NOTICES.txt')), 'dist-cli must include THIRD_PARTY_NOTICES.txt for bundled libraries');

        // Execute a copy of cli.js inside an isolated temp directory with zero node_modules
        const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-pt-standalone-'));
        try {
            const isolatedCli = path.join(tempDir, 'cli.js');
            const featureDir = path.join(tempDir, 'features');
            fs.copyFileSync(path.join(distCliDir, 'cli.js'), isolatedCli);
            fs.mkdirSync(featureDir, { recursive: true });
            fs.writeFileSync(
                path.join(featureDir, 'sample.feature'),
                'Feature: Isolated CLI\n  Scenario: Smoke\n    Given a standalone check\n',
                'utf8'
            );

            const versionOut = cp.execFileSync(nodeExecutable, [isolatedCli, '--version'], {
                cwd: tempDir,
                encoding: 'utf8',
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
            }).trim();
            assert.strictEqual(versionOut, cliPkg.version);

            const statsOut = cp.execFileSync(nodeExecutable, [isolatedCli, 'stats', '--json'], {
                cwd: tempDir,
                encoding: 'utf8',
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
            });
            const stats = JSON.parse(statsOut.substring(statsOut.indexOf('{'), statsOut.lastIndexOf('}') + 1));
            assert.strictEqual(stats.totalFeatures, 1);
            assert.strictEqual(stats.totalScenarios, 1);
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });
});
