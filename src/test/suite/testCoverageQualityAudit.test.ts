import * as assert from 'assert';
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
});
