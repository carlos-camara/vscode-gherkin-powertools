import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { parseGherkin } from '../../parser';
import { parsePythonDecoratorsWithContext } from '../../tokenizer';
import { compileBehavePatternDetails } from '../../stepMatcher';
import { evaluateBehaveToolchain, evaluatePytestBddToolchain } from '../../utils/toolchainMatrix';
import { ExecutionResultStore } from '../../executionInspector/store';
import { buildDeduplicatedScenarioOutlineResults, computeExecutionCounts } from '../../executionInspector/models';
import { BEHAVE_CAPABILITIES, BehaveEventNormalizer, BehaveScenarioDescriptor } from '../../executionInspector/behaveAdapter';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const FIXTURES_BASE = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd');
const BEHAVE_PROJECT_DIR = path.join(FIXTURES_BASE, 'behave_project');
const PYTEST_BDD_PROJECT_DIR = path.join(FIXTURES_BASE, 'pytest_bdd_project');

interface PythonRuntimeProbe {
    readonly behavePython: string;
    readonly pytestPython: string;
    readonly hasPython: boolean;
    readonly behavePythonVersion?: string;
    readonly pytestPythonVersion?: string;
    readonly pythonVersion?: string;
    readonly behaveVersion?: string;
    readonly pytestVersion?: string;
    readonly pytestBddVersion?: string;
}

function resolveCandidatePython(envVarName: string): string {
    const fromEnv = process.env[envVarName]?.trim();
    if (fromEnv && fs.existsSync(fromEnv)) {
        return fromEnv;
    }
    for (const candidate of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
        const probe = cp.spawnSync(candidate, ['--version'], {
            encoding: 'utf8',
            shell: false,
            windowsHide: true,
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
        });
        if (probe.status === 0) {
            return candidate;
        }
    }
    return 'python';
}

function inspectInterpreterPackages(pythonExe: string): {
    readonly ok: boolean;
    readonly pythonVersion?: string;
    readonly behaveVersion?: string;
    readonly pytestVersion?: string;
    readonly pytestBddVersion?: string;
} {
    const pyCheck = cp.spawnSync(
        pythonExe,
        [
            '-c',
            [
                'import json, platform, importlib.metadata as md',
                'def ver(pkg):',
                '    try: return md.version(pkg)',
                '    except Exception: return None',
                'print(json.dumps({"python": platform.python_version(), "behave": ver("behave"), "pytest": ver("pytest"), "pytest_bdd": ver("pytest-bdd")}))'
            ].join('\n')
        ],
        {
            encoding: 'utf8',
            shell: false,
            windowsHide: true,
            env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
        }
    );

    if (pyCheck.status !== 0) {
        return { ok: false };
    }

    try {
        const parsed = JSON.parse((pyCheck.stdout || '').trim()) as {
            python?: string | null;
            behave?: string | null;
            pytest?: string | null;
            pytest_bdd?: string | null;
        };
        return {
            ok: true,
            pythonVersion: parsed.python || undefined,
            behaveVersion: parsed.behave || undefined,
            pytestVersion: parsed.pytest || undefined,
            pytestBddVersion: parsed.pytest_bdd || undefined
        };
    } catch {
        return { ok: false };
    }
}

function probePythonBddRuntime(): PythonRuntimeProbe {
    const behavePython = resolveCandidatePython('GHERKIN_PT_BEHAVE_PYTHON');
    const pytestPython = resolveCandidatePython('GHERKIN_PT_PYTEST_BDD_PYTHON');
    const behaveInfo = inspectInterpreterPackages(behavePython);
    const pytestInfo =
        pytestPython === behavePython ? behaveInfo : inspectInterpreterPackages(pytestPython);

    return {
        behavePython,
        pytestPython,
        hasPython: behaveInfo.ok || pytestInfo.ok,
        behavePythonVersion: behaveInfo.pythonVersion,
        pytestPythonVersion: pytestInfo.pythonVersion,
        pythonVersion: pytestInfo.pythonVersion ?? behaveInfo.pythonVersion,
        behaveVersion: behaveInfo.behaveVersion,
        pytestVersion: pytestInfo.pytestVersion,
        pytestBddVersion: pytestInfo.pytestBddVersion
    };
}

interface BehaveFormatterEvent {
    readonly event: string;
    readonly data: Record<string, unknown>;
}

function runBehaveWithFormatter(args: readonly string[], pythonExe: string = resolveCandidatePython('GHERKIN_PT_BEHAVE_PYTHON')): {
    readonly status: number | null;
    readonly stdout: string;
    readonly stderr: string;
    readonly events: readonly BehaveFormatterEvent[];
} {
    const env = {
        ...process.env,
        PYTHONDONTWRITEBYTECODE: '1',
        PYTHONPATH: REPO_ROOT + (process.env.PYTHONPATH ? `${path.delimiter}${process.env.PYTHONPATH}` : '')
    };
    const res = cp.spawnSync(
        pythonExe,
        ['-m', 'behave', '--format', 'assets.vscode_behave_formatter:VSCodeFormatter', ...args],
        {
            cwd: BEHAVE_PROJECT_DIR,
            encoding: 'utf8',
            shell: false,
            windowsHide: true,
            env
        }
    );
    const events: BehaveFormatterEvent[] = [];
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
    for (const line of combined.split(/\r?\n/)) {
        const marker = '##VSCODE_BEHAVE_EVENT:';
        const idx = line.indexOf(marker);
        if (idx !== -1) {
            try {
                events.push(JSON.parse(line.slice(idx + marker.length)) as BehaveFormatterEvent);
            } catch {
                // Ignore malformed partial line
            }
        }
    }
    return {
        status: res.status,
        stdout: res.stdout || '',
        stderr: res.stderr || '',
        events
    };
}

function listFilesByExtension(dir: string, ext: string): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === '__pycache__' || entry.name === '.pytest_cache') {
            continue;
        }
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            out.push(...listFilesByExtension(full, ext));
        } else if (entry.isFile() && entry.name.endsWith(ext)) {
            out.push(full);
        }
    }
    return out.sort();
}

suite('Real Python BDD Fixture & Contract Parity Suite', () => {
    const tempDirs: string[] = [];

    function makeTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    teardown(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('both committed Behave and pytest-bdd fixtures have valid Gherkin ASTs, duplicate names, multi-block outlines, and valid Python syntax', async () => {
        const behaveFeatures = listFilesByExtension(BEHAVE_PROJECT_DIR, '.feature');
        const pytestBddFeatures = listFilesByExtension(PYTEST_BDD_PROJECT_DIR, '.feature');
        assert.strictEqual(behaveFeatures.length, 2, 'Expected 2 Behave parity feature files');
        assert.strictEqual(pytestBddFeatures.length, 3, 'Expected 3 pytest-bdd parity feature files');

        for (const featurePath of [...behaveFeatures, ...pytestBddFeatures]) {
            const content = fs.readFileSync(featurePath, 'utf8');
            const parsed = await parseGherkin(content);
            assert.strictEqual(
                parsed.errors.length,
                0,
                `Fixture ${path.relative(REPO_ROOT, featurePath)} must parse with zero Gherkin errors`
            );
            assert.ok(parsed.document?.feature, `Expected Feature AST in ${featurePath}`);
        }

        // Verify duplicate scenario name ("Shared name") and multi-block duplicate-row outline exist in both ecosystems
        for (const projectDir of [BEHAVE_PROJECT_DIR, PYTEST_BDD_PROJECT_DIR]) {
            const coreParsed = await parseGherkin(fs.readFileSync(path.join(projectDir, 'features', 'core_parity.feature'), 'utf8'));
            const outlineParsed = await parseGherkin(fs.readFileSync(path.join(projectDir, 'features', 'outlines_and_duplicates.feature'), 'utf8'));

            const coreNames = (coreParsed.document?.feature?.children || [])
                .map(c => c.scenario?.name)
                .filter((n): n is string => Boolean(n));
            const outlineChildren = (outlineParsed.document?.feature?.children || [])
                .map(c => c.scenario)
                .filter((s): s is NonNullable<typeof s> => Boolean(s));

            assert.ok(coreNames.includes('Shared name'), `Expected duplicate 'Shared name' in ${projectDir} core_parity.feature`);
            assert.ok(outlineChildren.some(s => s.name === 'Shared name'), `Expected duplicate 'Shared name' in ${projectDir} outlines_and_duplicates.feature`);

            const multiBlockOutline = outlineChildren.find(s => (s.examples?.length || 0) >= 2);
            assert.ok(multiBlockOutline, `Expected multi-block Scenario Outline in ${projectDir}`);
            assert.strictEqual(multiBlockOutline.examples.length, 2);
            assert.strictEqual(multiBlockOutline.examples[0].tableBody.length, 3);
            assert.strictEqual(multiBlockOutline.examples[1].tableBody.length, 2);
            // Verify duplicate row values exist inside both Examples blocks
            assert.strictEqual(
                multiBlockOutline.examples[0].tableBody[0].cells[0].value,
                multiBlockOutline.examples[0].tableBody[1].cells[0].value
            );
            assert.strictEqual(
                multiBlockOutline.examples[1].tableBody[0].cells[0].value,
                multiBlockOutline.examples[1].tableBody[1].cells[0].value
            );
        }

        // Verify Behave step decorators parse cleanly through our static tokenizer and matcher compiler
        const coreStepsSrc = fs.readFileSync(
            path.join(BEHAVE_PROJECT_DIR, 'features', 'steps', 'core_steps.py'),
            'utf8'
        );
        const tokenized = parsePythonDecoratorsWithContext(coreStepsSrc);
        assert.strictEqual(tokenized.decorators.length, 4);
        assert.strictEqual(tokenized.decorators[0].matcherHint, 'parse');
        assert.strictEqual(tokenized.decorators[1].matcherHint, 'parse');
        assert.strictEqual(tokenized.decorators[2].matcherHint, 'cfparse');
        assert.strictEqual(tokenized.decorators[3].matcherHint, 're');

        const compiledRe = compileBehavePatternDetails(tokenized.decorators[3].argumentText, 're');
        assert.strictEqual(compiledRe.ok, true);
        assert.ok(compiledRe.regexSource && new RegExp(compiledRe.regexSource, compiledRe.flags).test('the regex summary matches "alice:42:3"'));

        // Verify every Python fixture file compiles cleanly with zero syntax errors (without writing .pyc files)
        const allPyFiles = [
            ...listFilesByExtension(BEHAVE_PROJECT_DIR, '.py'),
            ...listFilesByExtension(PYTEST_BDD_PROJECT_DIR, '.py')
        ];
        assert.strictEqual(allPyFiles.length, 8, 'Expected 8 committed Python fixture modules');

        const runtime = probePythonBddRuntime();
        if (runtime.hasPython) {
            const syntaxCheck = cp.spawnSync(
                'python',
                [
                    '-c',
                    'import sys\nfor p in sys.argv[1:]:\n    compile(open(p, encoding="utf-8").read(), p, "exec")',
                    ...allPyFiles
                ],
                { encoding: 'utf8', shell: false, env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } }
            );
            assert.strictEqual(syntaxCheck.status, 0, `Python fixture syntax error: ${syntaxCheck.stderr}`);
        }
    });

    test('real Behave fixture executes parsers, duplicate names, failures, skips, hook failures, and multi-block outlines into ExecutionResultStore', async () => {
        const runtime = probePythonBddRuntime();
        if (!runtime.hasPython || !runtime.behaveVersion) {
            const evalResult = evaluateBehaveToolchain({
                pythonVersion: runtime.pythonVersion,
                behaveVersion: runtime.behaveVersion,
                offline: true
            });
            assert.strictEqual(evalResult.status, 'missing_tool');
            assert.strictEqual(evalResult.supported, false);
            return;
        }

        // 1. Positive: parse + cfparse (with register_type) + re + duplicate scenario names across 2 features
        const passRun = runBehaveWithFormatter(['--tags=@passing']);
        assert.strictEqual(passRun.status, 0, `Expected @passing Behave run to exit 0:\n${passRun.stdout}\n${passRun.stderr}`);
        const runnerMeta = passRun.events.find(e => e.event === 'runner_meta');
        assert.ok(runnerMeta && typeof runnerMeta.data.framework_version === 'string');
        const passScenarioResults = passRun.events.filter(e => e.event === 'scenario_result');
        assert.strictEqual(passScenarioResults.filter(e => e.data.status === 'passed').length, 3, 'Expected 3 passing scenarios across both features');
        assert.strictEqual(passScenarioResults.filter(e => e.data.status === 'failed').length, 0);
        assert.strictEqual(passScenarioResults.filter(e => e.data.status === 'skipped').length, 9, 'Non-matching tagged scenarios should be reported as skipped');

        // 2. Negative: deliberate assertion failure exits non-zero and emits failed status
        const failRun = runBehaveWithFormatter(['--tags=@failing']);
        assert.strictEqual(failRun.status, 1, 'Expected @failing Behave run to exit 1');
        const failResults = failRun.events.filter(e => e.event === 'scenario_result' && e.data.status === 'failed');
        assert.strictEqual(failResults.length, 1, 'Expected exactly 1 failed scenario_result event');

        // 3. Explicit skip via before_scenario hook
        const skipRun = runBehaveWithFormatter(['--tags=@skip']);
        assert.strictEqual(skipRun.status, 0, 'Expected @skip Behave run to exit 0');
        const skipScenarioResults = skipRun.events.filter(e => e.event === 'scenario_result');
        assert.strictEqual(skipScenarioResults.filter(e => e.data.status === 'passed').length, 0);
        assert.strictEqual(skipScenarioResults.filter(e => e.data.status === 'failed').length, 0);
        assert.ok(skipScenarioResults.some(e => e.data.status === 'skipped'));

        // 4. Negative: setup and teardown hook failures exit non-zero
        const setupFailRun = runBehaveWithFormatter(['--tags=@setup_fail']);
        assert.strictEqual(setupFailRun.status, 1, 'Expected @setup_fail Behave run to exit 1');
        const teardownFailRun = runBehaveWithFormatter(['--tags=@teardown_fail']);
        assert.strictEqual(teardownFailRun.status, 1, 'Expected @teardown_fail Behave run to exit 1');

        // 5. Real multi-block Scenario Outline with duplicate rows + escaped pipe fed into ExecutionResultStore
        const outlineRun = runBehaveWithFormatter(['features/outlines_and_duplicates.feature', '--tags=@outline']);
        assert.strictEqual(outlineRun.status, 1, 'Expected @outline Behave run to exit 1 due to row 3 quota failure');
        const outlineScenarioResults = outlineRun.events.filter(e => e.event === 'scenario_result');
        assert.strictEqual(outlineScenarioResults.filter(e => e.data.status === 'passed').length, 4, 'Expected 4 passing outline rows across 2 Examples blocks');
        assert.strictEqual(outlineScenarioResults.filter(e => e.data.status === 'failed').length, 1, 'Expected 1 failing outline row');

        // Reconcile real outline execution outcomes inside ExecutionResultStore & buildAllScenarioOutlineResults
        const outlineFeaturePath = path.join(BEHAVE_PROJECT_DIR, 'features', 'outlines_and_duplicates.feature');
        const outlineFeatureUri = vscode.Uri.file(outlineFeaturePath).toString();
        const outlineAst = await parseGherkin(fs.readFileSync(outlineFeaturePath, 'utf8'));
        const outlineNode = (outlineAst.document?.feature?.children || [])
            .map(c => c.scenario)
            .find(s => s && (s.examples?.length || 0) === 2);
        assert.ok(outlineNode);

        const store = new ExecutionResultStore();
        try {
            const runId = 'real-behave-outline-parity';
            const now = Date.now();
            const rowsMeta: Array<{
                readonly id: string;
                readonly blockIdx: number;
                readonly blockName: string;
                readonly rowIdx: number;
                readonly line: number;
                readonly vals: string[];
            }> = [
                { id: `${outlineFeatureUri}#example:16`, blockIdx: 0, blockName: 'Standard tier', rowIdx: 0, line: 16, vals: ['alice', '10', '20'] },
                { id: `${outlineFeatureUri}#example:17`, blockIdx: 0, blockName: 'Standard tier', rowIdx: 1, line: 17, vals: ['alice', '10', '20'] },
                { id: `${outlineFeatureUri}#example:18`, blockIdx: 0, blockName: 'Standard tier', rowIdx: 2, line: 18, vals: ['pro | partner', '25', '20'] },
                { id: `${outlineFeatureUri}#example:23`, blockIdx: 1, blockName: 'Enterprise tier', rowIdx: 0, line: 23, vals: ['corp', '50', '100'] },
                { id: `${outlineFeatureUri}#example:24`, blockIdx: 1, blockName: 'Enterprise tier', rowIdx: 1, line: 24, vals: ['corp', '50', '100'] }
            ];

            const descriptorsByLine = new Map<number, BehaveScenarioDescriptor>();
            for (const rm of rowsMeta) {
                descriptorsByLine.set(rm.line, {
                    id: rm.id,
                    featureId: outlineFeatureUri,
                    featureName: 'Behave Outlines and Duplicate Names',
                    featureUri: outlineFeatureUri,
                    scenarioId: `${outlineFeatureUri}#scenario:9`,
                    scenarioName: outlineNode.name,
                    exampleId: rm.id,
                    exampleGroup: rm.blockName,
                    exampleGroupIndex: rm.blockIdx,
                    exampleGroupLine: rm.blockIdx === 0 ? 14 : 21,
                    exampleRowIndex: rm.rowIdx,
                    exampleLabel: `${rm.blockName} #${rm.rowIdx + 1}`,
                    exampleColumns: ['label', 'quota', 'limit'],
                    exampleValues: rm.vals,
                    isOutlineExample: true,
                    line: rm.line
                });
            }

            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Behave Outline Parity',
                framework: 'Behave',
                mode: 'run',
                workspaceId: vscode.Uri.file(BEHAVE_PROJECT_DIR).toString(),
                workspaceName: 'behave_project',
                capabilities: BEHAVE_CAPABILITIES,
                selection: { kind: 'full' },
                totalSelected: rowsMeta.length,
                timestamp: now
            });

            const normalizer = new BehaveEventNormalizer(runId);
            const resolveScenario = (line: number | undefined): BehaveScenarioDescriptor | undefined =>
                line !== undefined ? descriptorsByLine.get(line) : undefined;

            let seqTs = now + 1;
            for (const rawEv of outlineRun.events) {
                const normalized = normalizer.normalize(
                    rawEv as unknown as Parameters<BehaveEventNormalizer['normalize']>[0],
                    resolveScenario,
                    seqTs++
                );
                for (const ev of normalized) {
                    store.applyEvent(ev);
                }
            }
            store.applyEvent({ type: 'run_finished', runId, timestamp: seqTs + 1 });

            const finished = store.getRun(runId);
            assert.ok(finished);
            const counts = computeExecutionCounts(finished);
            assert.strictEqual(counts.passed, 4);
            assert.strictEqual(counts.failedTotal, 1);

            const dedup = buildDeduplicatedScenarioOutlineResults(finished, { isWorkspaceTrusted: true });
            const views = Object.values(dedup.byKey);
            assert.strictEqual(views.length, 1);
            assert.strictEqual(views[0].blocks.length, 2, 'Both Examples blocks must remain distinct');
            assert.strictEqual(views[0].blocks[0].rows.length, 3, 'Duplicate alice rows and failing row must all be preserved');
            assert.strictEqual(views[0].blocks[1].rows.length, 2, 'Duplicate corp rows must both be preserved');
            assert.strictEqual(views[0].totalRows, 5);
        } finally {
            store.dispose();
        }
    });

    test('real pytest ordinary sentinel runs cleanly in isolation and pytest-bdd parity checks assert real runtime outcomes or honest missing-package failure', () => {
        const runtime = probePythonBddRuntime();
        if (!runtime.hasPython || !runtime.pytestVersion) {
            const evalResult = evaluatePytestBddToolchain({
                pythonVersion: runtime.pythonVersion,
                pytestVersion: runtime.pytestVersion,
                pytestBddVersion: runtime.pytestBddVersion,
                offline: true
            });
            assert.strictEqual(evalResult.status, 'missing_tool');
            assert.strictEqual(evalResult.supported, false);
            return;
        }

        const sentinelDir = makeTempDir('gpt-pytest-sentinel-');
        const sentinelFile = path.join(sentinelDir, 'sentinel.log');

        // 1. Verify the ordinary non-BDD pytest sentinel genuinely executes when targeted directly
        const sentinelRun = cp.spawnSync(
            runtime.pytestPython,
            ['-m', 'pytest', '-p', 'no:cacheprovider', 'tests/test_ordinary_sentinel.py', '-q'],
            {
                cwd: PYTEST_BDD_PROJECT_DIR,
                encoding: 'utf8',
                shell: false,
                env: {
                    ...process.env,
                    PYTHONDONTWRITEBYTECODE: '1',
                    GPT_ORDINARY_SENTINEL_FILE: sentinelFile
                }
            }
        );
        assert.strictEqual(sentinelRun.status, 0, `Ordinary pytest sentinel must pass:\n${sentinelRun.stdout}\n${sentinelRun.stderr}`);
        assert.ok(fs.existsSync(sentinelFile) && fs.readFileSync(sentinelFile, 'utf8').includes('ORDINARY_SENTINEL_EXECUTED'));
        fs.unlinkSync(sentinelFile);

        // 2. If pytest-bdd is NOT installed in this offline/unprovisioned Python environment,
        //    assert explicit negative outcomes (missing_pytest_bdd + real ModuleNotFoundError exit 2)
        if (!runtime.pytestBddVersion) {
            const readiness = evaluatePytestBddToolchain({
                pythonVersion: runtime.pythonVersion,
                pytestVersion: runtime.pytestVersion,
                pytestBddVersion: undefined,
                offline: true
            });
            assert.strictEqual(readiness.status, 'missing_tool');
            assert.strictEqual(readiness.reasonCode, 'missing_pytest_bdd');
            assert.strictEqual(readiness.supported, false);

            const collectWithoutBdd = cp.spawnSync(
                runtime.pytestPython,
                ['-m', 'pytest', '-p', 'no:cacheprovider', '--collect-only', 'tests/test_core_parity.py'],
                {
                    cwd: PYTEST_BDD_PROJECT_DIR,
                    encoding: 'utf8',
                    shell: false,
                    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
                }
            );
            assert.notStrictEqual(collectWithoutBdd.status, 0, 'Collecting pytest-bdd tests without pytest-bdd installed must fail non-zero');
            const combined = `${collectWithoutBdd.stdout || ''}\n${collectWithoutBdd.stderr || ''}`;
            assert.ok(
                combined.includes('pytest_bdd') && combined.includes('ModuleNotFoundError'),
                `Expected ModuleNotFoundError for pytest_bdd, got:\n${combined}`
            );
            return;
        }

        // 3. When pytest-bdd IS installed: run real collection, parsers, nested conftest, parametrization, xfail/xpass, setup/teardown, and outlines
        const bddPassRun = cp.spawnSync(
            runtime.pytestPython,
            ['-m', 'pytest', '-p', 'no:cacheprovider', 'tests/test_core_parity.py', 'tests/nested/test_nested_scope.py', '-m', 'passing', '-q'],
            {
                cwd: PYTEST_BDD_PROJECT_DIR,
                encoding: 'utf8',
                shell: false,
                env: {
                    ...process.env,
                    PYTHONDONTWRITEBYTECODE: '1',
                    GPT_ORDINARY_SENTINEL_FILE: sentinelFile
                }
            }
        );
        assert.strictEqual(bddPassRun.status, 0, `Expected pytest-bdd @passing run to exit 0:\n${bddPassRun.stdout}\n${bddPassRun.stderr}`);
        assert.strictEqual(fs.existsSync(sentinelFile), false, 'Ordinary pytest sentinel must NEVER execute during targeted BDD runs');

        const bddFailRun = cp.spawnSync(
            runtime.pytestPython,
            ['-m', 'pytest', '-p', 'no:cacheprovider', 'tests/test_core_parity.py', '-m', 'failing or setup_fail or teardown_fail or xpass_strict', '-q'],
            {
                cwd: PYTEST_BDD_PROJECT_DIR,
                encoding: 'utf8',
                shell: false,
                env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
            }
        );
        assert.strictEqual(bddFailRun.status, 1, 'Expected failing/setup_fail/teardown_fail/xpass_strict pytest-bdd run to exit 1');

        const bddXfailRun = cp.spawnSync(
            runtime.pytestPython,
            ['-m', 'pytest', '-p', 'no:cacheprovider', 'tests/test_core_parity.py', '-m', 'xfail_expected or xpass_nonstrict or skip_case', '-q'],
            {
                cwd: PYTEST_BDD_PROJECT_DIR,
                encoding: 'utf8',
                shell: false,
                env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
            }
        );
        assert.strictEqual(bddXfailRun.status, 0, `Expected xfail/nonstrict-xpass/skip run to exit 0:\n${bddXfailRun.stdout}`);

        const bddOutlineRun = cp.spawnSync(
            runtime.pytestPython,
            ['-m', 'pytest', '-p', 'no:cacheprovider', 'tests/test_core_parity.py', '-m', 'outline', '-q'],
            {
                cwd: PYTEST_BDD_PROJECT_DIR,
                encoding: 'utf8',
                shell: false,
                env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
            }
        );
        assert.strictEqual(bddOutlineRun.status, 1, 'Expected pytest-bdd @outline run to exit 1 on row 3 quota failure');
        assert.ok((bddOutlineRun.stdout || '').includes('4 passed') && (bddOutlineRun.stdout || '').includes('1 failed'));
    });
});
