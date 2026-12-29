import * as assert from 'assert';
import * as cp from 'child_process';
import * as path from 'path';
import * as vscode from 'vscode';
import { parseEnvironmentFile, matchEnvironmentSymbolsForTag, EnvironmentIndexService } from '../../environmentIndex';
import { computeStepInlayHints, GherkinInlayHintsProvider } from '../../inlayHints';
import { WorkspaceEventBus } from '../../eventBus';
import { buildScenarioOutlineRowPreview } from '../../hover';
import { formatStepDurationBadge } from '../../testController';
import type { StepDefinition } from '../../cache';

suite('IDE Enhancements (environment.py, Inlay Hints, Outline Preview & Step Durations)', () => {
    test('parseEnvironmentFile extracts fixtures and before_tag/after_tag rules', () => {
        const uri = vscode.Uri.file('/workspace/features/environment.py');
        const py = [
            'from behave import fixture, use_fixture',
            '',
            '@fixture',
            'def browser_chrome(context):',
            '    """Starts a headless Chrome browser for UI tests."""',
            '    yield context',
            '',
            'def before_tag(context, tag):',
            '    """Handles custom tag setup."""',
            '    if tag == "db_reset":',
            '        pass',
            '    elif tag in ("seed_data", "clean_cache"):',
            '        pass',
            '    elif tag.startswith("fixture.browser"):',
            '        use_fixture(browser_chrome, context)',
            '',
            'def after_scenario(context, scenario):',
            '    pass'
        ].join('\n');

        const symbols = parseEnvironmentFile(py, uri);
        assert.strictEqual(symbols.length, 3);

        const fixtureMatches = matchEnvironmentSymbolsForTag(symbols, '@fixture.browser_chrome');
        assert.strictEqual(fixtureMatches.length, 2); // fixture + before_tag startswith("fixture.browser")
        assert.ok(fixtureMatches.some(s => s.kind === 'fixture' && s.name === 'browser_chrome'));
        assert.ok(fixtureMatches.some(s => s.kind === 'hook' && s.name === 'before_tag'));

        const dbMatches = matchEnvironmentSymbolsForTag(symbols, '@db_reset');
        assert.strictEqual(dbMatches.length, 1);
        assert.strictEqual(dbMatches[0].name, 'before_tag');

        const tupleMatches = matchEnvironmentSymbolsForTag(symbols, '@seed_data');
        assert.strictEqual(tupleMatches.length, 1);
        assert.strictEqual(tupleMatches[0].name, 'before_tag');
    });

    test('computeStepInlayHints computes exact parameter offsets and skips outline placeholders', () => {
        const def: StepDefinition = {
            id: 'step-1',
            type: 'when',
            rawPattern: 'I transfer {amount:d} {currency:w}',
            matcherType: 'parse',
            evaluable: true,
            decoratorRange: new vscode.Range(0, 0, 0, 10),
            functionName: 'step_transfer',
            uri: vscode.Uri.file('/workspace/steps/bank.py')
        };

        const line = '    When I transfer 250 EUR';
        const stepText = 'I transfer 250 EUR';
        const hints = computeStepInlayHints(line, 5, line.indexOf(stepText), stepText, def);

        assert.strictEqual(hints.length, 2);
        assert.strictEqual(hints[0].label, 'amount (d):');
        assert.strictEqual(hints[0].character, line.indexOf('250'));
        assert.strictEqual(hints[1].label, 'currency (w):');
        assert.strictEqual(hints[1].character, line.indexOf('EUR'));

        // Placeholders like <amount> should be skipped
        const outlineLine = '    When I transfer <amount> <currency>';
        const outlineStep = 'I transfer <amount> <currency>';
        const outlineDef: StepDefinition = { ...def, rawPattern: 'I transfer {amount} {currency}' };
        const outlineHints = computeStepInlayHints(outlineLine, 6, outlineLine.indexOf(outlineStep), outlineStep, outlineDef);
        assert.strictEqual(outlineHints.length, 0);

        // Regex matcher with preceding unnamed capturing group must still align named group offsets accurately
        const reDef: StepDefinition = {
            ...def,
            matcherType: 're',
            rawPattern: '(the )?user (?P<username>\\w+) buys (?P<qty>\\d+) items'
        };
        const reLine = '    When the user alice buys 3 items';
        const reStep = 'the user alice buys 3 items';
        const reHints = computeStepInlayHints(reLine, 7, reLine.indexOf(reStep), reStep, reDef);
        assert.strictEqual(reHints.length, 2);
        assert.strictEqual(reHints[0].label, 'username:');
        assert.strictEqual(reHints[0].character, reLine.indexOf('alice'));
        assert.strictEqual(reHints[1].label, 'qty:');
        assert.strictEqual(reHints[1].character, reLine.indexOf('3'));
    });

    test('buildScenarioOutlineRowPreview interpolates Example row values into scenario steps', () => {
        const mockAst = {
            feature: {
                children: [
                    {
                        scenario: {
                            name: 'Withdraw <amount> EUR',
                            steps: [
                                { keyword: 'Given ', text: 'balance is <start> EUR' },
                                { keyword: 'When ', text: 'I withdraw <amount> EUR' },
                                { keyword: 'Then ', text: 'remaining balance is <end> EUR' }
                            ],
                            examples: [
                                {
                                    tableHeader: {
                                        cells: [{ value: 'start' }, { value: 'amount' }, { value: 'end' }]
                                    },
                                    tableBody: [
                                        {
                                            location: { line: 12 },
                                            cells: [{ value: '100' }, { value: '40' }, { value: '60' }]
                                        }
                                    ]
                                }
                            ]
                        }
                    }
                ]
            }
        };

        // 0-based line 11 corresponds to 1-based AST line 12
        const preview = buildScenarioOutlineRowPreview(mockAst, 11);
        assert.ok(preview);
        assert.strictEqual(preview!.title, 'Scenario Outline Preview — Row 1');
        assert.ok(preview!.rendered.includes('Scenario: Withdraw 40 EUR'));
        assert.ok(preview!.rendered.includes('Given balance is 100 EUR'));
        assert.ok(preview!.rendered.includes('Then remaining balance is 60 EUR'));

        assert.strictEqual(buildScenarioOutlineRowPreview(mockAst, 5), null);
    });

    test('formatStepDurationBadge formats fast, slow, failed, and skipped steps cleanly', () => {
        const fast = formatStepDurationBadge(0.014, 'passed', 1000);
        assert.strictEqual(fast.text, '  ✓ 14ms');
        assert.strictEqual(fast.isSlow, false);
        assert.strictEqual(fast.isFailed, false);

        const slow = formatStepDurationBadge(1.85, 'passed', 1000);
        assert.strictEqual(slow.text, '  ✓ 1.85s 🐢');
        assert.strictEqual(slow.isSlow, true);

        const failed = formatStepDurationBadge(0.31, 'failed', 1000);
        assert.strictEqual(failed.text, '  ✗ 310ms');
        assert.strictEqual(failed.isFailed, true);

        const skipped = formatStepDurationBadge(0, 'skipped', 1000);
        assert.strictEqual(skipped.text, '  – skipped');
        assert.strictEqual(skipped.isFailed, false);

        const errored = formatStepDurationBadge(0.12, 'errored', 1000);
        assert.strictEqual(errored.text, '  ! 120ms');
        assert.strictEqual(errored.isFailed, true);

        const notExecuted = formatStepDurationBadge(undefined, 'not_executed', 1000);
        assert.strictEqual(notExecuted.text, '  ◦ not executed');
        assert.strictEqual(notExecuted.isFailed, false);

        const cancelled = formatStepDurationBadge(undefined, 'cancelled', 1000);
        assert.strictEqual(cancelled.text, '  ⊘ cancelled');
        assert.strictEqual(cancelled.isFailed, false);

        const ambiguous = formatStepDurationBadge(undefined, 'ambiguous', 1000);
        assert.strictEqual(ambiguous.text, '  ≈ ambiguous');
        assert.strictEqual(ambiguous.isFailed, true);

        const passedNoDuration = formatStepDurationBadge(undefined, 'passed', 1000);
        assert.strictEqual(passedNoDuration.text, '  ✓ passed');
        assert.strictEqual(passedNoDuration.isSlow, false);
    });

    test('VSCodeFormatter resets step queue across skipped scenarios and emits trailing skipped steps', () => {
        const assetsDir = path.resolve(__dirname, '../../../assets');
        const pyScript = [
            'import json, sys, types',
            'sys.path.insert(0, sys.argv[1])',
            'behave_mod = types.ModuleType("behave")',
            'formatter_mod = types.ModuleType("behave.formatter")',
            'base_mod = types.ModuleType("behave.formatter.base")',
            'class BaseFormatter:',
            '    def __init__(self, stream_opener, config): pass',
            'base_mod.Formatter = BaseFormatter',
            'sys.modules["behave"] = behave_mod',
            'sys.modules["behave.formatter"] = formatter_mod',
            'sys.modules["behave.formatter.base"] = base_mod',
            'from vscode_behave_formatter import VSCodeFormatter',
            'class Obj:',
            '    def __init__(self, **kw): self.__dict__.update(kw)',
            'fmt = VSCodeFormatter(None, None)',
            'fmt.feature(Obj(name="F", filename="f.feature", line=1))',
            '# Scenario 1 is skipped after queuing its steps',
            's1 = Obj(name="Fast", filename="f.feature", line=11, status=Obj(name="skipped"), error_message=None)',
            'fmt.scenario(s1)',
            'fmt.step(Obj(name="fast step 1", line=12, status=Obj(name="skipped")))',
            'fmt.step(Obj(name="fast step 2", line=13, status=Obj(name="skipped")))',
            '# Scenario 2 actually runs; step_start must point to lines 19 and 20, NOT 12 and 13',
            's2 = Obj(name="Slow", filename="f.feature", line=18, status=Obj(name="passed"), error_message=None)',
            'fmt.scenario(s2)',
            'st2_1 = Obj(name="slow step 1", line=19, status=Obj(name="passed"), duration=0.01)',
            'st2_2 = Obj(name="slow step 2", line=20, status=Obj(name="passed"), duration=1.2)',
            'fmt.step(st2_1)',
            'fmt.step(st2_2)',
            'fmt.match(object())',
            'fmt.result(st2_1)',
            'fmt.match(object())',
            'fmt.result(st2_2)',
            '# Scenario 3 fails on step 1; trailing step 2 must emit skipped badge and not leak into Scenario 4',
            's3 = Obj(name="Failing", filename="f.feature", line=25, status=Obj(name="failed"), error_message=None)',
            'fmt.scenario(s3)',
            'st3_1 = Obj(name="fail step", line=26, status=Obj(name="failed"), duration=0.02, error_message="boom")',
            'st3_2 = Obj(name="trailing step", line=27, status=Obj(name="skipped"), duration=0)',
            'fmt.step(st3_1)',
            'fmt.step(st3_2)',
            'fmt.match(object())',
            'fmt.result(st3_1)',
            'fmt.eof()'
        ].join('\n');

        const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
        let rawOutput = '';
        let ran = false;
        for (const cmd of candidates) {
            try {
                rawOutput = cp.execFileSync(cmd, ['-c', pyScript, assetsDir], { encoding: 'utf8' });
                ran = true;
                break;
            } catch {
                // try next python binary
            }
        }
        assert.ok(ran, 'Expected python or python3 to be available to test VSCodeFormatter');

        const events = rawOutput
            .split(/\r?\n/)
            .filter(line => line.startsWith('##VSCODE_BEHAVE_EVENT:'))
            .map(line => JSON.parse(line.slice('##VSCODE_BEHAVE_EVENT:'.length)));

        const stepStarts = events.filter(e => e.event === 'step_start').map(e => e.data.line);
        assert.deepStrictEqual(stepStarts, [19, 20, 26], 'step_start lines must never leak from skipped scenarios');

        const skippedSteps = events.filter(e => e.event === 'step' && e.data.status === 'skipped');
        assert.strictEqual(skippedSteps.length, 1, 'Only trailing skipped steps of executed scenarios should emit skipped step events');
        assert.strictEqual(skippedSteps[0].data.line, 27);
    });

    test('VSCodeFormatter writes events to VSCODE_BEHAVE_EVENTS_FILE without polluting stdout', () => {
        const fs = require('fs');
        const os = require('os');
        const assetsDir = path.resolve(__dirname, '../../../assets');
        const tmpFile = path.join(os.tmpdir(), `gherkin-pt-fmt-test-${process.pid}-${Date.now()}.ndjson`);
        const pyScript = [
            'import sys, types',
            'sys.path.insert(0, sys.argv[1])',
            'behave_mod = types.ModuleType("behave")',
            'formatter_mod = types.ModuleType("behave.formatter")',
            'base_mod = types.ModuleType("behave.formatter.base")',
            'class BaseFormatter:',
            '    def __init__(self, stream_opener, config): pass',
            '    def close(self): pass',
            'base_mod.Formatter = BaseFormatter',
            'sys.modules["behave"] = behave_mod',
            'sys.modules["behave.formatter"] = formatter_mod',
            'sys.modules["behave.formatter.base"] = base_mod',
            'from vscode_behave_formatter import VSCodeFormatter',
            'class Obj:',
            '    def __init__(self, **kw): self.__dict__.update(kw)',
            'fmt = VSCodeFormatter(None, None)',
            'fmt.scenario(Obj(name="S", filename="f.feature", line=11, status=Obj(name="passed"), error_message=None))',
            'st = Obj(name="step 1", line=13, status=Obj(name="passed"), duration=0.01)',
            'fmt.step(st)',
            'fmt.match(object())',
            'fmt.result(st)',
            'fmt.eof()',
            'fmt.close()'
        ].join('\n');

        try {
            const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
            let stdout = '';
            let ran = false;
            for (const cmd of candidates) {
                try {
                    stdout = cp.execFileSync(cmd, ['-c', pyScript, assetsDir], {
                        encoding: 'utf8',
                        env: { ...process.env, VSCODE_BEHAVE_EVENTS_FILE: tmpFile }
                    });
                    ran = true;
                    break;
                } catch {
                    // try next binary
                }
            }
            assert.ok(ran, 'Expected python or python3 to be available');
            assert.strictEqual(stdout.includes('##VSCODE_BEHAVE_EVENT:'), false, 'stdout must remain clean when VSCODE_BEHAVE_EVENTS_FILE is set');

            const lines = fs.readFileSync(tmpFile, 'utf8').trim().split(/\r?\n/).map((l: string) => JSON.parse(l));
            const stepStarts = lines.filter((e: any) => e.event === 'step_start').map((e: any) => e.data.line);
            assert.deepStrictEqual(stepStarts, [13]);
        } finally {
            try { fs.rmSync(tmpFile, { force: true }); } catch { /* ignore */ }
        }
    });

    test('EnvironmentIndexService reacts to EventBus updates, watcher, file reads, and dispose', async () => {
        const fs = require('fs');
        const os = require('os');
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-pt-env-'));
        const envPath = path.join(tmpDir, 'environment.py');
        const envUri = vscode.Uri.file(envPath);
        const pyContent = [
            'from behave import fixture',
            '',
            '@fixture',
            'def seed_db(context):',
            '    """',
            '    Multi-line docstring',
            '    for seed_db fixture.',
            '    """',
            '    yield',
            '',
            'def after_tag(context, tag):',
            '    if tag == "cleanup":',
            '        pass'
        ].join('\n');
        fs.writeFileSync(envPath, pyContent, 'utf8');

        const svc = new EnvironmentIndexService();
        const bus = new WorkspaceEventBus();
        svc.setEventBus(bus);
        svc.startWatcher();

        try {
            await svc.updateFile(envUri);
            const seedMatches = await svc.getSymbolsForTag('@fixture.seed_db');
            assert.strictEqual(seedMatches.length, 1);
            assert.strictEqual(seedMatches[0].name, 'seed_db');
            assert.ok(seedMatches[0].documentation?.includes('Multi-line docstring'));

            const cleanupMatches = await svc.getSymbolsForTag('cleanup');
            assert.strictEqual(cleanupMatches.length, 1);
            assert.strictEqual(cleanupMatches[0].kind, 'hook');

            // Empty tag returns []
            assert.deepStrictEqual(matchEnvironmentSymbolsForTag(seedMatches, '  @  '), []);

            // Reactive update via EventBus textDocumentChanged
            bus.publish({
                type: 'textDocumentChanged',
                event: {
                    document: {
                        uri: envUri,
                        getText: () => '@fixture\ndef live_fixture(context):\n    yield\n'
                    }
                } as any
            });
            const liveMatches = await svc.getSymbolsForTag('@fixture.live_fixture');
            assert.strictEqual(liveMatches.length, 1);

            // Missing file removes cached entry cleanly
            await svc.updateFile(vscode.Uri.file(path.join(tmpDir, 'nonexistent_environment.py')));
        } finally {
            svc.dispose();
            bus.dispose();
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('GherkinInlayHintsProvider provides hints for matched steps and respects disabled setting', async () => {
        const def: StepDefinition = {
            id: 'def-inlay-1',
            type: 'when',
            rawPattern: 'the user buys {qty:d} items',
            matcherType: 'parse',
            regex: /^the user buys (?:<[^<>]+>|[+-]?\d+) items$/i,
            evaluable: true,
            decoratorRange: new vscode.Range(0, 0, 0, 35),
            uri: vscode.Uri.file('/workspace/features/steps/shop.py')
        };

        const mockCache = {
            state: 'ready',
            getStepDefinitions: async (text: string) => (text.includes('buys 3 items') ? [def] : [])
        } as any;

        const provider = new GherkinInlayHintsProvider(mockCache);
        const lines = [
            'Feature: Shop',
            '  # comment line',
            '  Scenario: Buy',
            '    When the user buys 3 items'
        ];
        const mockDoc = {
            uri: vscode.Uri.file('/workspace/features/shop.feature'),
            version: 1,
            languageId: 'feature',
            lineCount: lines.length,
            getText: () => lines.join('\n'),
            lineAt: (i: number) => ({ text: lines[i] || '', lineNumber: i })
        } as unknown as vscode.TextDocument;

        const hints = await provider.provideInlayHints(
            mockDoc,
            new vscode.Range(0, 0, 3, 30),
            { isCancellationRequested: false } as vscode.CancellationToken
        );
        assert.strictEqual(hints.length, 1);
        assert.strictEqual(hints[0].label, 'qty (d):');

        // Disabled setting returns empty array
        const origGetConfig = vscode.workspace.getConfiguration;
        (vscode.workspace as any).getConfiguration = () => ({
            get: (key: string, fallback: any) => (key === 'inlayHints.enabled' ? false : fallback)
        });
        try {
            const disabledHints = await provider.provideInlayHints(
                mockDoc,
                new vscode.Range(0, 0, 3, 30),
                { isCancellationRequested: false } as vscode.CancellationToken
            );
            assert.deepStrictEqual(disabledHints, []);
        } finally {
            (vscode.workspace as any).getConfiguration = origGetConfig;
        }
    });
});
