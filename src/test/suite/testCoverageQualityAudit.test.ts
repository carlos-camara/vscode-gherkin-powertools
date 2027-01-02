import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { GherkinContextService } from '../../activation/contextService';

const {
    auditRepositoryTestQuality,
    auditTestSource
} = require('../../../scripts/audit-test-quality');

suite('Test Coverage & Test Quality Audit', () => {
    const repoRoot = path.resolve(__dirname, '..', '..', '..');

    test('Normal success case: repository test suites and coverage policies pass quality audit with zero violations', () => {
        const result = auditRepositoryTestQuality(repoRoot);
        assert.strictEqual(
            result.passed,
            true,
            `Expected repository test quality audit to pass, violations: ${JSON.stringify(result.violations, null, 2)}`
        );
        assert.ok(result.filesScanned >= 60, `Expected >= 60 test suite files, got ${result.filesScanned}`);
        assert.ok(result.totalTests >= 900, `Expected >= 900 declared tests, got ${result.totalTests}`);
        assert.ok(result.totalAssertions >= result.totalTests, 'Repository assertions must exceed declared test count');
        assert.strictEqual(result.allowlistedSkips, 1, 'Only benchmark.perf.test.ts opt-in RUN_BENCHMARKS skip should be allowlisted');
        const scannedFiles = new Set(result.fileReports.map((r: { file: string }) => r.file));
        assert.ok(scannedFiles.has('src/test/e2e/extension.test.ts'), 'Test quality audit must include src/test/e2e/extension.test.ts');
        assert.ok(scannedFiles.has('src/test/e2e/nativeRename.test.ts'), 'Test quality audit must include src/test/e2e/nativeRename.test.ts');

        const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
        assert.ok(
            typeof pkg.scripts?.compile === 'string' && pkg.scripts.compile.includes('rmSync') && pkg.scripts.compile.includes("'out'"),
            'scripts.compile must clean stale out/ artifacts before running tsc'
        );
    });

    test('Skipped tests fixture: detects unallowlisted skips while distinguishing opt-in benchmark allowlist', () => {
        const skippedFixture = [
            "import * as assert from 'assert';",
            "suite('Sample', () => {",
            `    ${'test'}.skip('forgotten skipped test', () => { assert.strictEqual(1, 1); });`,
            `    ${'suite'}.skip('forgotten skipped suite', () => {});`,
            "    test('runtime skip', function () { this." + "skip(); assert.strictEqual(1, 1); });",
            '});'
        ].join('\n');

        const report = auditTestSource(skippedFixture, 'src/test/suite/syntheticSkipped.test.ts');
        const skipKinds = report.findings.filter((f: { kind: string }) => f.kind === 'skipped-test');
        assert.strictEqual(skipKinds.length, 3, 'Must report all 3 unallowlisted skip forms');
        assert.strictEqual(report.allowlistedSkips, 0);

        // Allowlisted opt-in benchmark path is tracked explicitly as allowlisted rather than a failure
        const allowlistedBenchmark = [
            "import * as assert from 'assert';",
            `const suiteOrSkip = process.env.RUN_BENCHMARKS === 'true' ? suite : ${'suite'}.skip;`,
            "suiteOrSkip('Bench', () => { test('t', () => { assert.strictEqual(1, 1); }); });"
        ].join('\n');
        const benchReport = auditTestSource(allowlistedBenchmark, 'src/test/suite/benchmark.perf.test.ts');
        assert.strictEqual(benchReport.findings.length, 0);
        assert.strictEqual(benchReport.allowlistedSkips, 1);
    });

    test('Mock-only tests & weak assertion fixture: detects vacuous assertions, swallowed catches, zero-assertion suites, and mock-only traps', () => {
        const mockOnlyWeakFixture = [
            "import * as assert from 'assert';",
            "import * as sinon from 'sinon';",
            "suite('MockOnly', () => {",
            "    test('swallows errors and asserts true', async () => {",
            "        sinon.stub(obj, 'a'); sinon.stub(obj, 'b'); sinon.stub(obj, 'c');",
            "        sinon.stub(obj, 'd'); sinon.stub(obj, 'e'); sinon.stub(obj, 'f');",
            "        try { await obj.run(); } catch (e) {}",
            `        ${'assert'}.ok(true);`,
            '    });',
            '});'
        ].join('\n');

        const report = auditTestSource(mockOnlyWeakFixture, 'src/test/suite/syntheticMockOnly.test.ts');
        const kinds = new Set(report.findings.map((f: { kind: string }) => f.kind));
        assert.ok(kinds.has('vacuous-assertion'), 'Must flag vacuous assert.ok(true)');
        assert.ok(kinds.has('swallowed-failure-assertion'), 'Must flag empty catch paired with vacuous assertion');
        assert.ok(kinds.has('mock-only-weak-suite'), 'Must flag mock-heavy suite with weak/vacuous assertions');

        const zeroAssertFixture = [
            "suite('ZeroAssert', () => {",
            "    test('logs only', () => { console.log('ran'); });",
            '});'
        ].join('\n');
        const zeroReport = auditTestSource(zeroAssertFixture, 'src/test/suite/syntheticZero.test.ts');
        assert.ok(zeroReport.findings.some((f: { kind: string }) => f.kind === 'zero-assertion-suite'));
    });

    test('Flaky tests fixture: detects hardcoded multi-second wall-clock sleeps and unseeded randomness while ignoring comments', () => {
        const flakyFixture = [
            "import * as assert from 'assert';",
            "suite('Flaky', () => {",
            `    // Mentioning ${'set' + 'Timeout'}(r, 5000) and ${'Math' + '.random'}() in a comment must not trigger false positives`,
            "    test('blind sleep and random value', async () => {",
            `        await new Promise(r => ${'set' + 'Timeout'}(r, 2500));`,
            `        const v = ${'Math' + '.random'}();`,
            '        assert.ok(v >= 0);',
            '    });',
            '});'
        ].join('\n');

        const report = auditTestSource(flakyFixture, 'src/test/suite/syntheticFlaky.test.ts');
        const kinds = report.findings.map((f: { kind: string }) => f.kind);
        assert.strictEqual(kinds.filter((k: string) => k === 'flaky-long-sleep').length, 1);
        assert.strictEqual(kinds.filter((k: string) => k === 'flaky-randomness').length, 1);
    });

    test('Failure paths: missing root, invalid package.json, and non-string source degrade cleanly without inconsistent state', () => {
        const badSource = auditTestSource(null as unknown as string, 'src/test/suite/bad.test.ts');
        assert.ok(badSource.findings.some((f: { kind: string }) => f.kind === 'invalid-source'));

        const missingRoot = auditRepositoryTestQuality(path.join(os.tmpdir(), `nonexistent-audit-root-${Date.now()}`));
        assert.strictEqual(missingRoot.passed, false);
        assert.ok(missingRoot.violations.some((v: { kind: string }) => v.kind === 'missing-root'));

        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-audit-bad-pkg-'));
        try {
            fs.writeFileSync(path.join(tmpDir, 'package.json'), '{ invalid json', 'utf8');
            const corruptRes = auditRepositoryTestQuality(tmpDir);
            assert.strictEqual(corruptRes.passed, false);
            assert.ok(corruptRes.violations.some((v: { kind: string }) => v.kind === 'invalid-config'));
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }

        // Subsequent valid audit remains unaffected and passes cleanly
        const healthyRes = auditRepositoryTestQuality(repoRoot);
        assert.strictEqual(healthyRes.passed, true);
    });

    suite('Critical Coverage Gap Closure: GherkinContextService (src/activation/contextService.ts)', () => {
        let sandbox: sinon.SinonSandbox;

        setup(() => {
            sandbox = sinon.createSandbox();
        });

        teardown(() => {
            sandbox.restore();
        });

        test('Updates gherkinPowerTools.isCursorOnStep across step lines, non-step lines, non-feature editors, errors, and disposal', () => {
            let activeEditorListener: ((editor: vscode.TextEditor | undefined) => void) | undefined;
            let selectionListener: ((event: vscode.TextEditorSelectionChangeEvent) => void) | undefined;
            const activeDispose = sinon.spy();
            const selectionDispose = sinon.spy();

            sandbox.stub(vscode.window, 'onDidChangeActiveTextEditor').callsFake((cb: (e: vscode.TextEditor | undefined) => void) => {
                activeEditorListener = cb;
                return { dispose: activeDispose };
            });
            sandbox.stub(vscode.window, 'onDidChangeTextEditorSelection').callsFake((cb: (e: vscode.TextEditorSelectionChangeEvent) => void) => {
                selectionListener = cb;
                return { dispose: selectionDispose };
            });
            sandbox.stub(vscode.window, 'activeTextEditor').value(undefined);
            const execStub = sandbox.stub(vscode.commands, 'executeCommand').resolves();

            const service = new GherkinContextService();
            try {
                assert.ok(activeEditorListener && selectionListener);

                // 1. Undefined editor sets context to false
                activeEditorListener!(undefined);
                assert.ok(execStub.calledWith('setContext', 'gherkinPowerTools.isCursorOnStep', false));
                execStub.resetHistory();

                // 2. Non-feature editor sets context to false
                activeEditorListener!({
                    document: { languageId: 'python' }
                } as unknown as vscode.TextEditor);
                assert.ok(execStub.calledWith('setContext', 'gherkinPowerTools.isCursorOnStep', false));
                execStub.resetHistory();

                // 3. Feature editor on step keyword line sets context to true
                const makeFeatureEditor = (lineText: string, hasSelection: boolean = true) => ({
                    document: {
                        languageId: 'feature',
                        lineAt: () => ({ text: lineText })
                    },
                    selection: hasSelection ? { active: { line: 2 } } : undefined
                }) as unknown as vscode.TextEditor;

                for (const line of ['    Given a cart', '    When checkout starts', '    Then order succeeds', '    And receipt is emailed', '    But tax is zero', '    * wildcard step']) {
                    selectionListener!({ textEditor: makeFeatureEditor(line) } as unknown as vscode.TextEditorSelectionChangeEvent);
                    assert.ok(
                        execStub.calledWith('setContext', 'gherkinPowerTools.isCursorOnStep', true),
                        `Expected "${line}" to set isCursorOnStep=true`
                    );
                    execStub.resetHistory();
                }

                // 4. Feature editor on non-step line sets context to false
                for (const line of ['Feature: Shop', '  Scenario: Pay', '    # comment line', '   ']) {
                    selectionListener!({ textEditor: makeFeatureEditor(line) } as unknown as vscode.TextEditorSelectionChangeEvent);
                    assert.ok(
                        execStub.calledWith('setContext', 'gherkinPowerTools.isCursorOnStep', false),
                        `Expected "${line}" to set isCursorOnStep=false`
                    );
                    execStub.resetHistory();
                }

                // 5. Missing selection exits safely without calling setContext
                activeEditorListener!(makeFeatureEditor('    Given a step', false));
                assert.strictEqual(execStub.called, false);

                // 6. Failure path: throwing lineAt is caught cleanly and does not break subsequent updates
                const throwingEditor = {
                    document: {
                        languageId: 'feature',
                        lineAt: () => { throw new Error('Invalid line range'); }
                    },
                    selection: { active: { line: 999 } }
                } as unknown as vscode.TextEditor;
                assert.doesNotThrow(() => activeEditorListener!(throwingEditor));
                assert.strictEqual(execStub.called, false);

                // Subsequent valid update still succeeds cleanly
                activeEditorListener!(makeFeatureEditor('    Given recovered step'));
                assert.ok(execStub.calledWith('setContext', 'gherkinPowerTools.isCursorOnStep', true));
            } finally {
                service.dispose();
            }

            assert.strictEqual(activeDispose.calledOnce, true, 'dispose() must release active editor listener');
            assert.strictEqual(selectionDispose.calledOnce, true, 'dispose() must release selection listener');
        });
    });

    suite('Coverage Post-Processor Validation (scripts/filter-lcov.js)', () => {
        const filterScriptPath = path.join(repoRoot, 'scripts', 'filter-lcov.js');

        function runFilterInTempDir(setupFn: (tmpDir: string) => void): {
            tmpDir: string;
            result: cp.SpawnSyncReturns<string>;
            cleanup: () => void;
        } {
            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-filter-lcov-'));
            fs.mkdirSync(path.join(tmpDir, 'coverage'), { recursive: true });
            setupFn(tmpDir);
            const result = cp.spawnSync(process.execPath, [filterScriptPath], {
                cwd: tmpDir,
                encoding: 'utf8'
            });
            return {
                tmpDir,
                result,
                cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true })
            };
        }

        function buildLcovRecord(
            filePath: string,
            linesTotal: number,
            linesCovered: number,
            branchesTotal: number = 0,
            branchesCovered: number = 0,
            functionsTotal: number = 1,
            functionsCovered: number = 1
        ): string {
            const out = ['TN:', `SF:${filePath}`];
            for (let i = 1; i <= functionsTotal; i++) {
                out.push(`FN:${i},fn_${i}`);
                out.push(`FNDA:${i <= functionsCovered ? 1 : 0},fn_${i}`);
            }
            out.push(`FNF:${functionsTotal}`);
            out.push(`FNH:${functionsCovered}`);
            for (let i = 1; i <= linesTotal; i++) {
                out.push(`DA:${i},${i <= linesCovered ? 1 : 0}`);
            }
            out.push(`LF:${linesTotal}`);
            out.push(`LH:${linesCovered}`);
            out.push(`BRF:${branchesTotal}`);
            out.push(`BRH:${branchesCovered}`);
            out.push('end_of_record');
            return out.join('\n') + '\n';
        }

        function buildSummaryEntry(
            linesTotal: number,
            linesCovered: number,
            branchesTotal: number = 0,
            branchesCovered: number = 0,
            functionsTotal: number = 1,
            functionsCovered: number = 1
        ) {
            const pct = (covered: number, total: number) =>
                total > 0 ? Number(((covered / total) * 100).toFixed(2)) : 100;
            return {
                lines: { total: linesTotal, covered: linesCovered, skipped: 0, pct: pct(linesCovered, linesTotal) },
                statements: { total: linesTotal, covered: linesCovered, skipped: 0, pct: pct(linesCovered, linesTotal) },
                functions: { total: functionsTotal, covered: functionsCovered, skipped: 0, pct: pct(functionsCovered, functionsTotal) },
                branches: { total: branchesTotal, covered: branchesCovered, skipped: 0, pct: pct(branchesCovered, branchesTotal) }
            };
        }

        function parseRetainedLcovMetrics(lcovContent: string): {
            sources: string[];
            linesTotal: number;
            linesCovered: number;
        } {
            const sources: string[] = [];
            let linesTotal = 0;
            let linesCovered = 0;
            for (const rawLine of lcovContent.replace(/\r\n/g, '\n').split('\n')) {
                if (rawLine.startsWith('SF:')) {
                    const normalized = rawLine.slice(3).replace(/\\/g, '/');
                    const match = normalized.match(/(?:^|\/)(src\/.+)$/);
                    sources.push(match ? match[1] : normalized);
                } else if (rawLine.startsWith('LF:')) {
                    linesTotal += Number(rawLine.slice(3));
                } else if (rawLine.startsWith('LH:')) {
                    linesCovered += Number(rawLine.slice(3));
                }
            }
            return { sources: sources.sort(), linesTotal, linesCovered };
        }

        test('Rejects empty coverage, test-only coverage, missing summary, inconsistent LCOV, zero measurable lines, and missing source maps without overwriting inputs', () => {
            // 1. Exact reproduction: empty LCOV (`TN:`) and empty summary (`{"total":{}}`)
            {
                const origLcov = 'TN:\n';
                const origSummary = JSON.stringify({ total: {} });
                const run = runFilterInTempDir(dir => {
                    fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), origLcov, 'utf8');
                    fs.writeFileSync(path.join(dir, 'coverage', 'coverage-summary.json'), origSummary, 'utf8');
                });
                try {
                    assert.notStrictEqual(run.result.status, 0, 'Empty coverage report must fail instead of fabricating 100%');
                    assert.strictEqual(
                        fs.readFileSync(path.join(run.tmpDir, 'coverage', 'lcov.info'), 'utf8'),
                        origLcov,
                        'Original lcov.info must not be overwritten on validation failure'
                    );
                    assert.strictEqual(
                        fs.readFileSync(path.join(run.tmpDir, 'coverage', 'coverage-summary.json'), 'utf8'),
                        origSummary,
                        'Original coverage-summary.json must not be overwritten on validation failure'
                    );
                } finally {
                    run.cleanup();
                }
            }

            // 2. Test-only & script-only files (all sources discarded)
            {
                const origLcov =
                    buildLcovRecord('C:\\repo\\src\\test\\suite\\parser.test.ts', 12, 12, 2, 2) +
                    buildLcovRecord('/repo/scripts/helper.js', 5, 5, 0, 0);
                const origSummary = JSON.stringify({
                    total: {},
                    'C:\\repo\\src\\test\\suite\\parser.test.ts': buildSummaryEntry(12, 12, 2, 2),
                    '/repo/scripts/helper.js': buildSummaryEntry(5, 5, 0, 0)
                });
                const run = runFilterInTempDir(dir => {
                    fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), origLcov, 'utf8');
                    fs.writeFileSync(path.join(dir, 'coverage', 'coverage-summary.json'), origSummary, 'utf8');
                });
                try {
                    assert.notStrictEqual(run.result.status, 0, 'Test-only coverage must fail when no production sources remain');
                    assert.ok(
                        run.result.stderr.includes('discarded') || run.result.stderr.includes('production'),
                        'Error output must report discarded-file diagnostics'
                    );
                    assert.strictEqual(fs.readFileSync(path.join(run.tmpDir, 'coverage', 'coverage-summary.json'), 'utf8'), origSummary);
                } finally {
                    run.cleanup();
                }
            }

            // 3. Missing coverage-summary.json
            {
                const origLcov = buildLcovRecord('/repo/src/parser.ts', 10, 9, 2, 2);
                const run = runFilterInTempDir(dir => {
                    fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), origLcov, 'utf8');
                });
                try {
                    assert.notStrictEqual(run.result.status, 0, 'Missing coverage-summary.json must fail');
                    assert.strictEqual(fs.readFileSync(path.join(run.tmpDir, 'coverage', 'lcov.info'), 'utf8'), origLcov);
                } finally {
                    run.cleanup();
                }
            }

            // 4. Inconsistent LCOV: truncated record missing end_of_record
            {
                const origLcov = 'TN:\nSF:/repo/src/parser.ts\nDA:1,1\nLF:1\nLH:1\n';
                const origSummary = JSON.stringify({
                    total: {},
                    '/repo/src/parser.ts': buildSummaryEntry(1, 1, 0, 0)
                });
                const run = runFilterInTempDir(dir => {
                    fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), origLcov, 'utf8');
                    fs.writeFileSync(path.join(dir, 'coverage', 'coverage-summary.json'), origSummary, 'utf8');
                });
                try {
                    assert.notStrictEqual(run.result.status, 0, 'Unterminated LCOV record must fail');
                    assert.strictEqual(fs.readFileSync(path.join(run.tmpDir, 'coverage', 'lcov.info'), 'utf8'), origLcov);
                } finally {
                    run.cleanup();
                }
            }

            // 5. Inconsistent LCOV vs JSON: mismatched source set and mismatched line denominators
            {
                const origLcov = buildLcovRecord('/repo/src/parser.ts', 10, 8, 2, 2);
                const origSummary = JSON.stringify({
                    total: {},
                    '/repo/src/parser.ts': buildSummaryEntry(4, 4, 2, 2)
                });
                const run = runFilterInTempDir(dir => {
                    fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), origLcov, 'utf8');
                    fs.writeFileSync(path.join(dir, 'coverage', 'coverage-summary.json'), origSummary, 'utf8');
                });
                try {
                    assert.notStrictEqual(run.result.status, 0, 'LCOV/JSON denominator mismatch must fail');
                    assert.strictEqual(fs.readFileSync(path.join(run.tmpDir, 'coverage', 'coverage-summary.json'), 'utf8'), origSummary);
                } finally {
                    run.cleanup();
                }
            }

            // 6. Retained production file with zero measurable lines (`LF:0` / `lines.total: 0`)
            {
                const origLcov = buildLcovRecord('/repo/src/typesOnly.ts', 0, 0, 0, 0, 0, 0);
                const origSummary = JSON.stringify({
                    total: {},
                    '/repo/src/typesOnly.ts': buildSummaryEntry(0, 0, 0, 0, 0, 0)
                });
                const run = runFilterInTempDir(dir => {
                    fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), origLcov, 'utf8');
                    fs.writeFileSync(path.join(dir, 'coverage', 'coverage-summary.json'), origSummary, 'utf8');
                });
                try {
                    assert.notStrictEqual(run.result.status, 0, 'Zero measurable lines must fail validation');
                } finally {
                    run.cleanup();
                }
            }

            // 7. Disabled or missing source maps in project directory
            {
                const origLcov = buildLcovRecord('/repo/src/parser.ts', 5, 5, 2, 2);
                const origSummary = JSON.stringify({
                    total: {},
                    '/repo/src/parser.ts': buildSummaryEntry(5, 5, 2, 2)
                });
                const run = runFilterInTempDir(dir => {
                    fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), origLcov, 'utf8');
                    fs.writeFileSync(path.join(dir, 'coverage', 'coverage-summary.json'), origSummary, 'utf8');
                    fs.writeFileSync(
                        path.join(dir, 'tsconfig.json'),
                        JSON.stringify({ compilerOptions: { outDir: 'out', sourceMap: false } }),
                        'utf8'
                    );
                });
                try {
                    assert.notStrictEqual(run.result.status, 0, 'Disabled sourceMap in tsconfig.json must fail validation');
                    assert.ok(run.result.stderr.toLowerCase().includes('source map'), 'Stderr must explain disabled source maps');
                } finally {
                    run.cleanup();
                }
            }

            // 8. Compiled out/ JS file missing its sibling .js.map
            {
                const origLcov = buildLcovRecord('/repo/src/parser.ts', 5, 5, 2, 2);
                const origSummary = JSON.stringify({
                    total: {},
                    '/repo/src/parser.ts': buildSummaryEntry(5, 5, 2, 2)
                });
                const run = runFilterInTempDir(dir => {
                    fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), origLcov, 'utf8');
                    fs.writeFileSync(path.join(dir, 'coverage', 'coverage-summary.json'), origSummary, 'utf8');
                    fs.writeFileSync(
                        path.join(dir, 'tsconfig.json'),
                        JSON.stringify({ compilerOptions: { outDir: 'out', sourceMap: true } }),
                        'utf8'
                    );
                    fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
                    fs.writeFileSync(path.join(dir, 'out', 'parser.js'), 'exports.parse = () => {};\n', 'utf8');
                });
                try {
                    assert.notStrictEqual(run.result.status, 0, 'Missing .js.map for compiled production JS must fail validation');
                    assert.ok(run.result.stderr.includes('without source maps'), 'Stderr must identify missing source maps');
                } finally {
                    run.cleanup();
                }
            }

            // 9. Mismatched retained source file sets between LCOV and JSON summary
            {
                const origLcov = buildLcovRecord('/repo/src/alpha.ts', 5, 5, 0, 0);
                const origSummary = JSON.stringify({
                    total: {},
                    '/repo/src/beta.ts': buildSummaryEntry(5, 5, 0, 0)
                });
                const run = runFilterInTempDir(dir => {
                    fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), origLcov, 'utf8');
                    fs.writeFileSync(path.join(dir, 'coverage', 'coverage-summary.json'), origSummary, 'utf8');
                });
                try {
                    assert.notStrictEqual(run.result.status, 0, 'Mismatched source sets between LCOV and JSON must fail');
                    assert.strictEqual(fs.readFileSync(path.join(run.tmpDir, 'coverage', 'lcov.info'), 'utf8'), origLcov);
                } finally {
                    run.cleanup();
                }
            }

            // 10. Invalid JSON in coverage-summary.json
            {
                const origLcov = buildLcovRecord('/repo/src/alpha.ts', 5, 5, 0, 0);
                const origSummary = '{ broken json';
                const run = runFilterInTempDir(dir => {
                    fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), origLcov, 'utf8');
                    fs.writeFileSync(path.join(dir, 'coverage', 'coverage-summary.json'), origSummary, 'utf8');
                });
                try {
                    assert.notStrictEqual(run.result.status, 0, 'Malformed coverage-summary.json must fail');
                    assert.strictEqual(fs.readFileSync(path.join(run.tmpDir, 'coverage', 'coverage-summary.json'), 'utf8'), origSummary);
                } finally {
                    run.cleanup();
                }
            }
        });

        test('Preserves Windows and Unix production paths, genuine 100% coverage, branchless no-data semantics, source map checks, and discarded diagnostics', () => {
            // 1. Mixed Windows & Unix paths with discarded test/build/dependency/script files
            {
                const lcov =
                    buildLcovRecord('C:\\repo\\src\\parser.ts', 10, 8, 4, 3, 2, 2) +
                    buildLcovRecord('/repo/src/utils/helper.ts', 6, 6, 2, 2, 1, 1) +
                    buildLcovRecord('C:\\repo\\src\\test\\suite\\parser.test.ts', 20, 20, 4, 4, 3, 3) +
                    buildLcovRecord('/repo/node_modules/pkg/src/index.ts', 5, 5, 0, 0, 1, 1) +
                    buildLcovRecord('C:\\repo\\out\\parser.js', 10, 8, 4, 3, 2, 2) +
                    buildLcovRecord('/repo/scripts/filter-lcov.js', 8, 8, 2, 2, 1, 1);
                const summaryInput = {
                    total: {},
                    'C:\\repo\\src\\parser.ts': buildSummaryEntry(10, 8, 4, 3, 2, 2),
                    '/repo/src/utils/helper.ts': buildSummaryEntry(6, 6, 2, 2, 1, 1),
                    'C:\\repo\\src\\test\\suite\\parser.test.ts': buildSummaryEntry(20, 20, 4, 4, 3, 3),
                    '/repo/node_modules/pkg/src/index.ts': buildSummaryEntry(5, 5, 0, 0, 1, 1),
                    'C:\\repo\\out\\parser.js': buildSummaryEntry(10, 8, 4, 3, 2, 2),
                    '/repo/scripts/filter-lcov.js': buildSummaryEntry(8, 8, 2, 2, 1, 1)
                };
                const run = runFilterInTempDir(dir => {
                    fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), lcov, 'utf8');
                    fs.writeFileSync(path.join(dir, 'coverage', 'coverage-summary.json'), JSON.stringify(summaryInput), 'utf8');
                });
                try {
                    assert.strictEqual(run.result.status, 0, `Expected exit 0, stderr: ${run.result.stderr}`);
                    const outLcov = fs.readFileSync(path.join(run.tmpDir, 'coverage', 'lcov.info'), 'utf8');
                    const outSummary = JSON.parse(fs.readFileSync(path.join(run.tmpDir, 'coverage', 'coverage-summary.json'), 'utf8'));

                    const lcovMetrics = parseRetainedLcovMetrics(outLcov);
                    const summaryKeys = Object.keys(outSummary)
                        .filter(k => k !== 'total')
                        .map(k => {
                            const norm = k.replace(/\\/g, '/');
                            const m = norm.match(/(?:^|\/)(src\/.+)$/);
                            return m ? m[1] : norm;
                        })
                        .sort();
                    assert.deepStrictEqual(lcovMetrics.sources, ['src/parser.ts', 'src/utils/helper.ts']);
                    assert.deepStrictEqual(summaryKeys, lcovMetrics.sources);
                    assert.strictEqual(outSummary.total.lines.total, lcovMetrics.linesTotal);
                    assert.strictEqual(outSummary.total.lines.covered, lcovMetrics.linesCovered);
                    assert.strictEqual(outSummary.total.lines.pct, 87.5);
                    assert.strictEqual(outSummary.total.lines.status, 'measured');
                    assert.strictEqual(outSummary.total.branches.total, 6);
                    assert.strictEqual(outSummary.total.branches.covered, 5);
                    assert.strictEqual(outSummary.total.branches.pct, 83.33);
                    assert.strictEqual(outSummary.total.metadata.retainedSourceCount, 2);
                    assert.strictEqual(outSummary.total.metadata.discardedSourceCount, 4);
                    assert.deepStrictEqual(outSummary.total.metadata.denominators.lines, { covered: 14, total: 16 });
                    assert.deepStrictEqual(outSummary.total.metadata.lcovDenominators.lines, { covered: 14, total: 16 });
                    assert.strictEqual(outSummary.total.metadata.discardedByReason['test-file'], 1);
                    assert.strictEqual(outSummary.total.metadata.discardedByReason['dependency'], 1);
                    assert.strictEqual(outSummary.total.metadata.discardedByReason['build-output'], 1);
                    assert.strictEqual(outSummary.total.metadata.discardedByReason['script-file'], 1);
                } finally {
                    run.cleanup();
                }
            }

            // 2. Genuine 100% coverage across all four metrics
            {
                const lcov = buildLcovRecord('/repo/src/full.ts', 12, 12, 4, 4, 3, 3);
                const summaryInput = {
                    total: {},
                    '/repo/src/full.ts': buildSummaryEntry(12, 12, 4, 4, 3, 3)
                };
                const run = runFilterInTempDir(dir => {
                    fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), lcov, 'utf8');
                    fs.writeFileSync(path.join(dir, 'coverage', 'coverage-summary.json'), JSON.stringify(summaryInput), 'utf8');
                });
                try {
                    assert.strictEqual(run.result.status, 0, `Expected exit 0, stderr: ${run.result.stderr}`);
                    const outSummary = JSON.parse(fs.readFileSync(path.join(run.tmpDir, 'coverage', 'coverage-summary.json'), 'utf8'));
                    assert.strictEqual(outSummary.total.lines.pct, 100);
                    assert.strictEqual(outSummary.total.statements.pct, 100);
                    assert.strictEqual(outSummary.total.functions.pct, 100);
                    assert.strictEqual(outSummary.total.branches.pct, 100);
                    assert.strictEqual(outSummary.total.branches.status, 'measured');
                    assert.strictEqual(outSummary.total.metadata.retainedSourceCount, 1);
                } finally {
                    run.cleanup();
                }
            }

            // 3. Valid straight-line production file with zero branches + verified source maps
            {
                const lcov = buildLcovRecord('C:\\repo\\src\\constants.ts', 8, 8, 0, 0, 2, 2);
                const summaryInput = {
                    total: {},
                    'C:\\repo\\src\\constants.ts': buildSummaryEntry(8, 8, 0, 0, 2, 2)
                };
                const run = runFilterInTempDir(dir => {
                    fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), lcov, 'utf8');
                    fs.writeFileSync(path.join(dir, 'coverage', 'coverage-summary.json'), JSON.stringify(summaryInput), 'utf8');
                    fs.writeFileSync(
                        path.join(dir, 'tsconfig.json'),
                        JSON.stringify({ compilerOptions: { outDir: 'out', sourceMap: true } }),
                        'utf8'
                    );
                    fs.mkdirSync(path.join(dir, 'out'), { recursive: true });
                    fs.writeFileSync(path.join(dir, 'out', 'constants.js'), 'exports.A = 1;\n//# sourceMappingURL=constants.js.map\n', 'utf8');
                    fs.writeFileSync(path.join(dir, 'out', 'constants.js.map'), '{"version":3,"sources":["../src/constants.ts"]}', 'utf8');
                });
                try {
                    assert.strictEqual(run.result.status, 0, `Expected exit 0 for branchless file, stderr: ${run.result.stderr}`);
                    const outSummary = JSON.parse(fs.readFileSync(path.join(run.tmpDir, 'coverage', 'coverage-summary.json'), 'utf8'));
                    assert.strictEqual(outSummary.total.lines.pct, 100);
                    assert.strictEqual(outSummary.total.lines.status, 'measured');
                    assert.strictEqual(outSummary.total.branches.total, 0);
                    assert.strictEqual(outSummary.total.branches.pct, null, 'Zero-branch denominator must report null (no_data) instead of invented 100%');
                    assert.strictEqual(outSummary.total.branches.status, 'no_data');
                    assert.strictEqual(outSummary.total.branches.reason, 'zero_denominator');
                    assert.strictEqual(outSummary['C:\\repo\\src\\constants.ts'].branches.pct, null);
                    assert.strictEqual(outSummary.total.metadata.sourceMaps.status, 'ok');
                    assert.strictEqual(outSummary.total.metadata.sourceMaps.compiledJsCount, 1);
                    assert.strictEqual(outSummary.total.metadata.sourceMaps.missingSourceMapCount, 0);
                } finally {
                    run.cleanup();
                }
            }
        });
    });

    suite('Coverage Threshold Gate Validation (.github/scripts/report-coverage.sh)', () => {
        const reportShPath = path.join(repoRoot, '.github', 'scripts', 'report-coverage.sh');
        const reportJsPath = path.join(repoRoot, 'scripts', 'report-coverage.js');

        function findWorkingBash(): string | undefined {
            const candidates = process.platform === 'win32'
                ? ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe', 'bash']
                : ['bash', '/usr/bin/bash', '/bin/bash'];
            for (const candidate of candidates) {
                if (candidate.includes(path.sep) && !fs.existsSync(candidate)) {
                    continue;
                }
                const probe = cp.spawnSync(candidate, ['-c', 'exit 0'], { encoding: 'utf8' });
                if (probe.status === 0 && !probe.error) {
                    return candidate;
                }
            }
            return undefined;
        }

        function writeTempSummary(payload: unknown): { filePath: string; cleanup: () => void } {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-report-cov-'));
            const filePath = path.join(dir, 'coverage-summary.json');
            fs.writeFileSync(
                filePath,
                typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2),
                'utf8'
            );
            return {
                filePath,
                cleanup: () => fs.rmSync(dir, { recursive: true, force: true })
            };
        }

        function makeSummaryPayload(options: {
            linesPct: unknown;
            branchesPct: unknown;
            linesTotal?: number;
            linesCovered?: number;
            branchesTotal?: number;
            branchesCovered?: number;
            retainedSourceCount?: number;
        }) {
            const linesTotal = options.linesTotal ?? 10000;
            const linesCovered = options.linesCovered ?? (typeof options.linesPct === 'number' ? Math.round((options.linesPct / 100) * linesTotal) : 0);
            const branchesTotal = options.branchesTotal ?? 10000;
            const branchesCovered = options.branchesCovered ?? (typeof options.branchesPct === 'number' ? Math.round((options.branchesPct / 100) * branchesTotal) : 0);
            return {
                total: {
                    lines: { total: linesTotal, covered: linesCovered, skipped: 0, pct: options.linesPct },
                    statements: { total: linesTotal, covered: linesCovered, skipped: 0, pct: options.linesPct },
                    functions: { total: 100, covered: 90, skipped: 0, pct: 90 },
                    branches: { total: branchesTotal, covered: branchesCovered, skipped: 0, pct: options.branchesPct },
                    metadata: {
                        retainedSourceCount: options.retainedSourceCount ?? 1,
                        discardedSourceCount: 0
                    }
                },
                'src/parser.ts': {
                    lines: { total: linesTotal, covered: linesCovered, skipped: 0, pct: options.linesPct },
                    statements: { total: linesTotal, covered: linesCovered, skipped: 0, pct: options.linesPct },
                    functions: { total: 100, covered: 90, skipped: 0, pct: 90 },
                    branches: { total: branchesTotal, covered: branchesCovered, skipped: 0, pct: options.branchesPct }
                }
            };
        }

        function runReportSh(
            bashExe: string,
            coverageFile: string,
            envOverrides: Record<string, string | undefined> = {}
        ): cp.SpawnSyncReturns<string> {
            const env: NodeJS.ProcessEnv = {
                ...process.env,
                COVERAGE_FILE: coverageFile,
                IS_SAME_REPO_PR: 'false',
                MIN_COVERAGE: '70.0',
                MIN_BRANCH_COVERAGE: '75.0',
                ...envOverrides
            };
            delete env.PR_NUMBER;
            delete env.GITHUB_TOKEN;
            return cp.spawnSync(bashExe, [reportShPath], {
                cwd: repoRoot,
                encoding: 'utf8',
                env
            });
        }

        test('Deterministic Node validator enforces exact thresholds (69.99/70, 74.99/75, equality, both low) and rejects null, missing, non-numeric, and out-of-range inputs', () => {
            assert.ok(fs.existsSync(reportJsPath), 'scripts/report-coverage.js validator must exist');

            const runNodeGate = (
                coverageFile: string,
                extraEnv: Record<string, string> = {}
            ) => {
                const env: NodeJS.ProcessEnv = {
                    ...process.env,
                    COVERAGE_FILE: coverageFile,
                    MIN_COVERAGE: '70.0',
                    MIN_BRANCH_COVERAGE: '75.0',
                    ...extraEnv
                };
                delete env.PR_NUMBER;
                delete env.GITHUB_TOKEN;
                return cp.spawnSync(process.execPath, [reportJsPath], {
                    cwd: repoRoot,
                    encoding: 'utf8',
                    env
                });
            };

            // Boundary checks
            const cases: Array<{
                name: string;
                payload: unknown;
                expectPass: boolean;
                expectStderr?: string;
                expectStdout?: string;
            }> = [
                {
                    name: 'lines 69.99 below 70 threshold',
                    payload: makeSummaryPayload({ linesPct: 69.99, branchesPct: 75 }),
                    expectPass: false,
                    expectStderr: 'Line coverage'
                },
                {
                    name: 'lines 70 exact equality with branches 75 exact equality',
                    payload: makeSummaryPayload({ linesPct: 70, branchesPct: 75 }),
                    expectPass: true,
                    expectStdout: 'Code Coverage Report'
                },
                {
                    name: 'branches 74.99 below 75 threshold',
                    payload: makeSummaryPayload({ linesPct: 70, branchesPct: 74.99 }),
                    expectPass: false,
                    expectStderr: 'Branch coverage'
                },
                {
                    name: 'both metrics low (5% lines and 5% branches)',
                    payload: makeSummaryPayload({ linesPct: 5, branchesPct: 5 }),
                    expectPass: false,
                    expectStderr: 'Line coverage'
                },
                {
                    name: 'valid 0/0 runtime branches (pct null) with passing lines',
                    payload: makeSummaryPayload({ linesPct: 95.1, branchesPct: null, branchesTotal: 0, branchesCovered: 0 }),
                    expectPass: true,
                    expectStdout: 'N/A (no measurable items)'
                },
                {
                    name: 'null lines pct rejected',
                    payload: makeSummaryPayload({ linesPct: null, branchesPct: 80 }),
                    expectPass: false,
                    expectStderr: 'lines'
                },
                {
                    name: 'null branches pct with non-zero branch denominator rejected',
                    payload: makeSummaryPayload({ linesPct: 80, branchesPct: null, branchesTotal: 50, branchesCovered: 40 }),
                    expectPass: false,
                    expectStderr: 'branches'
                },
                {
                    name: 'non-numeric pct string rejected',
                    payload: makeSummaryPayload({ linesPct: '85', branchesPct: 80 }),
                    expectPass: false,
                    expectStderr: 'lines'
                },
                {
                    name: 'negative percentage out of range rejected',
                    payload: makeSummaryPayload({ linesPct: -0.01, branchesPct: 80 }),
                    expectPass: false,
                    expectStderr: 'lines'
                },
                {
                    name: 'percentage above 100 out of range rejected',
                    payload: makeSummaryPayload({ linesPct: 100.01, branchesPct: 80 }),
                    expectPass: false,
                    expectStderr: 'lines'
                },
                {
                    name: 'missing required metric fields rejected',
                    payload: { total: { lines: { total: 10, covered: 10, pct: 100 } }, 'src/a.ts': {} },
                    expectPass: false,
                    expectStderr: 'statements'
                }
            ];

            for (const tc of cases) {
                const tmp = writeTempSummary(tc.payload);
                try {
                    const res = runNodeGate(tmp.filePath);
                    if (tc.expectPass) {
                        assert.strictEqual(res.status, 0, `${tc.name} must pass (stderr: ${res.stderr})`);
                        if (tc.expectStdout) {
                            assert.ok(res.stdout.includes(tc.expectStdout), `${tc.name} stdout must include "${tc.expectStdout}"`);
                        }
                    } else {
                        assert.notStrictEqual(res.status, 0, `${tc.name} must fail`);
                        assert.ok(!res.stdout.includes('meets minimum thresholds'), `${tc.name} must never claim thresholds were met`);
                        if (tc.expectStderr) {
                            assert.ok(res.stderr.includes(tc.expectStderr), `${tc.name} stderr must mention "${tc.expectStderr}", got: ${res.stderr}`);
                        }
                    }
                } finally {
                    tmp.cleanup();
                }
            }

            // Invalid threshold environment variables must fail
            const validTmp = writeTempSummary(makeSummaryPayload({ linesPct: 90, branchesPct: 90 }));
            try {
                const badMin = runNodeGate(validTmp.filePath, { MIN_COVERAGE: 'not-a-number' });
                assert.notStrictEqual(badMin.status, 0, 'Non-numeric MIN_COVERAGE must fail');
                const outOfRangeMin = runNodeGate(validTmp.filePath, { MIN_BRANCH_COVERAGE: '120' });
                assert.notStrictEqual(outOfRangeMin.status, 0, 'Out-of-range MIN_BRANCH_COVERAGE must fail');
            } finally {
                validTmp.cleanup();
            }
        });

        test('report-coverage.sh enforces thresholds without bc, fails when comparator tool is missing, and skips PR comments with IS_SAME_REPO_PR=false', () => {
            const shSource = fs.readFileSync(reportShPath, 'utf8');
            assert.ok(!/\bbc\b/.test(shSource), 'report-coverage.sh must not rely on external bc for numeric threshold comparison');
            assert.ok(shSource.includes('report-coverage.js'), 'report-coverage.sh must delegate threshold validation to scripts/report-coverage.js');

            const bashExe = findWorkingBash();
            if (!bashExe) {
                assert.strictEqual(
                    process.env.CI === 'true',
                    false,
                    'A working bash executable is required in CI to execute .github/scripts/report-coverage.sh'
                );
                return;
            }

            // 1. Exact reproduction: 5% lines & 5% branches without bc must FAIL (never exit 0)
            {
                const tmp = writeTempSummary(makeSummaryPayload({ linesPct: 5, branchesPct: 5 }));
                try {
                    const res = runReportSh(bashExe, tmp.filePath);
                    assert.notStrictEqual(res.status, 0, '5% coverage must fail even when bc is unavailable');
                    assert.ok(res.stdout.includes('Skipping PR coverage comment'), 'Must skip PR comments when IS_SAME_REPO_PR=false and PR_NUMBER is unset');
                    assert.ok(!res.stdout.includes('meets minimum thresholds'), 'Must never print success when below threshold');
                    assert.ok(res.stderr.includes('Line coverage') && res.stderr.includes('Branch coverage'), 'Must report both low metrics in diagnostics');
                } finally {
                    tmp.cleanup();
                }
            }

            // 2. Boundary checks: 69.99/70 (fail), 74.99/75 (fail), 70/75 exact equality (pass)
            {
                const lowLine = writeTempSummary(makeSummaryPayload({ linesPct: 69.99, branchesPct: 75 }));
                const lowBranch = writeTempSummary(makeSummaryPayload({ linesPct: 70, branchesPct: 74.99 }));
                const exactPass = writeTempSummary(makeSummaryPayload({ linesPct: 70, branchesPct: 75 }));
                try {
                    assert.notStrictEqual(runReportSh(bashExe, lowLine.filePath).status, 0, '69.99% lines vs 70% must fail');
                    assert.notStrictEqual(runReportSh(bashExe, lowBranch.filePath).status, 0, '74.99% branches vs 75% must fail');
                    const passRes = runReportSh(bashExe, exactPass.filePath);
                    assert.strictEqual(passRes.status, 0, `70% lines & 75% branches exact equality must pass (stderr: ${passRes.stderr})`);
                    assert.ok(passRes.stdout.includes('| **Lines** | 70% |'));
                    assert.ok(passRes.stdout.includes('| **Branches** | 75% |'));
                    assert.ok(passRes.stdout.includes('Skipping PR coverage comment'));
                } finally {
                    lowLine.cleanup();
                    lowBranch.cleanup();
                    exactPass.cleanup();
                }
            }

            // 3. Missing comparator tool must fail with non-zero exit code and diagnostic output
            {
                const tmp = writeTempSummary(makeSummaryPayload({ linesPct: 95, branchesPct: 95 }));
                try {
                    const missingToolRes = runReportSh(bashExe, tmp.filePath, {
                        NODE_BIN: 'nonexistent-coverage-comparator-binary-xyz'
                    });
                    assert.notStrictEqual(missingToolRes.status, 0, 'Missing comparator binary must fail instead of returning success');
                    assert.ok(
                        missingToolRes.stderr.includes('not available') || missingToolRes.stderr.includes('not found'),
                        `Missing comparator tool must write diagnostic error to stderr, got: ${missingToolRes.stderr}`
                    );
                    assert.ok(!missingToolRes.stdout.includes('meets minimum'), 'Must never claim success when comparator is missing');
                } finally {
                    tmp.cleanup();
                }
            }
        });
    });
});
