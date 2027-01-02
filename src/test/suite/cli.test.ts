import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { validateSarif210Document } from '../../cli/sarif';
import { ParserInfrastructureError, createAstIdGenerator, parseGherkin } from '../../parser';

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

    test('dist-cli honors declared Node >=18.0.0 runtime contract without globalThis.crypto across stats, analyze, format --check, and invalid-feature control', () => {
        const repoRoot = path.resolve(__dirname, '../../..');
        const buildScript = path.join(repoRoot, 'scripts', 'build-npm-cli.js');
        const distCliDir = path.join(repoRoot, 'dist-cli');
        const fixtureSrc = path.join(repoRoot, 'src', 'test', 'fixtures', 'python-bdd', 'pytest_bdd_project');

        cp.execFileSync(nodeExecutable, [buildScript], {
            cwd: repoRoot,
            encoding: 'utf8',
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
        });

        const cliPkg = JSON.parse(fs.readFileSync(path.join(distCliDir, 'package.json'), 'utf8'));
        assert.strictEqual(cliPkg.engines?.node, '>=18.0.0', 'Published CLI package.json must declare engines.node >=18.0.0');

        const tempDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-pt-node18-')));
        try {
            const isolatedCli = path.join(tempDir, 'cli.js');
            const projectCopy = path.join(tempDir, 'pytest_bdd_project');
            const noGlobalCryptoPreload = path.join(tempDir, 'no_global_crypto.cjs');
            fs.copyFileSync(path.join(distCliDir, 'cli.js'), isolatedCli);
            fs.cpSync(fixtureSrc, projectCopy, { recursive: true });
            // Simulate Node 18.0.0-18.20.8 where globalThis.crypto is undefined without experimental flags
            fs.writeFileSync(
                noGlobalCryptoPreload,
                "Object.defineProperty(globalThis, 'crypto', { get() { throw new ReferenceError('crypto is not defined'); }, configurable: true });\n",
                'utf8'
            );

            const runCli = (args: string[], simulateNode18: boolean): cp.SpawnSyncReturns<string> => {
                const nodeArgs = simulateNode18
                    ? ['-r', noGlobalCryptoPreload, isolatedCli, ...args]
                    : [isolatedCli, ...args];
                return cp.spawnSync(nodeExecutable, nodeArgs, {
                    cwd: projectCopy,
                    encoding: 'utf8',
                    shell: false,
                    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
                });
            };

            // Verify both simulated Node 18 (no globalThis.crypto) and current host Node runtime
            for (const simulateNode18 of [true, false]) {
                const modeLabel = simulateNode18 ? 'Node18-no-global-crypto' : 'current-node';

                const statsRes = runCli(['stats', '--json'], simulateNode18);
                assert.strictEqual(statsRes.status, 0, `${modeLabel} stats --json failed: ${statsRes.stderr}`);
                const stats = JSON.parse(statsRes.stdout);
                assert.strictEqual(stats.totalFiles, 3, `${modeLabel}: expected 3 files in healthy pytest_bdd_project, got ${stats.totalFiles} (parseErrors=${JSON.stringify(stats.parseErrors)})`);
                assert.strictEqual(stats.totalFeatures, 3, `${modeLabel}: expected 3 features`);
                assert.strictEqual(stats.totalScenarios, 13, `${modeLabel}: expected 13 scenarios`);
                assert.strictEqual(stats.parseErrors.length, 0, `${modeLabel}: healthy fixture must have zero parseErrors, got ${JSON.stringify(stats.parseErrors)}`);

                const sarifRes = runCli(['analyze', '--format', 'sarif', '--fail-on', 'none'], simulateNode18);
                assert.strictEqual(sarifRes.status, 0, `${modeLabel} analyze --format sarif failed: ${sarifRes.stderr}`);
                const sarif = JSON.parse(sarifRes.stdout);
                const sarifValidation = validateSarif210Document(sarif);
                assert.strictEqual(sarifValidation.valid, true, `${modeLabel} SARIF invalid: ${sarifValidation.errors.join('; ')}`);
                assert.strictEqual(
                    sarif.runs[0].results.some((r: { ruleId?: string; message?: { text?: string } }) =>
                        r.ruleId === 'parse-error' || String(r.message?.text || '').includes('crypto is not defined')
                    ),
                    false,
                    `${modeLabel}: healthy fixture must produce zero parse-error / crypto findings`
                );

                const formatCheckRes = runCli(['format', '--check'], simulateNode18);
                assert.ok(
                    formatCheckRes.status === 0 || formatCheckRes.status === 1,
                    `${modeLabel}: format --check must exit 0 or 1 without runtime crash, got ${formatCheckRes.status} stderr=${formatCheckRes.stderr}`
                );
                assert.strictEqual(
                    formatCheckRes.stderr.includes('crypto is not defined'),
                    false,
                    `${modeLabel}: format --check must never fail with crypto is not defined`
                );
            }

            // Control case: add a genuinely invalid Gherkin feature and confirm it is reported as a real user syntax error while the 3 valid features stay intact
            const brokenFeaturePath = path.join(projectCopy, 'features', 'broken_control.feature');
            fs.writeFileSync(brokenFeaturePath, 'Given an orphan step without a Feature header\n', 'utf8');
            const controlStatsRes = runCli(['stats', '--json'], true);
            assert.strictEqual(controlStatsRes.status, 0, `control stats failed: ${controlStatsRes.stderr}`);
            const controlStats = JSON.parse(controlStatsRes.stdout);
            assert.strictEqual(controlStats.totalFiles, 3, 'The 3 valid fixture files must still be counted alongside 1 broken control file');
            assert.strictEqual(controlStats.totalScenarios, 13, 'The 13 valid scenarios must still be counted');
            assert.strictEqual(controlStats.parseErrors.length, 1, 'Exactly the 1 invalid control feature must appear in parseErrors');
            assert.ok(
                String(controlStats.parseErrors[0].uri).endsWith('broken_control.feature'),
                `Expected broken_control.feature in parseErrors, got ${controlStats.parseErrors[0].uri}`
            );
            assert.strictEqual(
                controlStats.parseErrors[0].errors[0].source,
                'parser',
                `User syntax error must keep parser source, got ${JSON.stringify(controlStats.parseErrors[0].errors[0])}`
            );
        } finally {
            fs.rmSync(tempDir, { recursive: true, force: true });
        }
    });

    test('parseGherkin uses node:crypto UUID generator without mutating globalThis and distinguishes infrastructure failures from user Gherkin syntax errors', async () => {
        const beforeCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
        const idGen = createAstIdGenerator();
        const id1 = idGen();
        const id2 = idGen();
        assert.match(id1, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i);
        assert.notStrictEqual(id1, id2);

        const okParsed = await parseGherkin('Feature: Healthy\n  Scenario: Works\n    Given a step\n');
        assert.strictEqual(okParsed.errors.length, 0);
        assert.ok(okParsed.document?.feature);

        // Infrastructure error (e.g., ReferenceError inside ID generator) must reject as ParserInfrastructureError, never masquerade as PARSE_ERROR
        let caught: unknown;
        try {
            await parseGherkin('Feature: Healthy\n  Scenario: Works\n    Given a step\n', {
                idGenerator: () => {
                    throw new ReferenceError('crypto is not defined');
                }
            });
        } catch (err) {
            caught = err;
        }
        assert.ok(caught instanceof ParserInfrastructureError, `Expected ParserInfrastructureError, got ${String(caught)}`);
        assert.strictEqual((caught as ParserInfrastructureError).code, 'PARSER_INFRASTRUCTURE_ERROR');
        assert.strictEqual((caught as ParserInfrastructureError).source, 'runtime');

        // Real user Gherkin syntax error must still return structured parser error instead of throwing
        const syntaxParsed = await parseGherkin('Given orphan step without feature\n');
        assert.ok(syntaxParsed.errors.length > 0);
        assert.strictEqual(syntaxParsed.errors[0].source, 'parser');
        assert.notStrictEqual(syntaxParsed.errors[0].code, 'PARSER_INFRASTRUCTURE_ERROR');

        // Verify globalThis.crypto was never mutated
        const afterCryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
        assert.deepStrictEqual(afterCryptoDescriptor, beforeCryptoDescriptor, 'Parser must never mutate globalThis.crypto');
    });
});
