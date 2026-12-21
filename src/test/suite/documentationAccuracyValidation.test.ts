import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { classifyRunnerOutputFailure, classifySpawnError, resolveBundledBehaveFormatter } from '../../execution';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import { ExecutionResultStore } from '../../executionInspector/store';
import { buildAllScenarioOutlineResults, computeOutlineParameterInsights } from '../../executionInspector/analytics';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { classifyOverviewState } from '../../executionInspector/webview/emptyErrorStates';
import { buildIndexingFeedbackViewModel } from '../../indexingFeedback';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function findBrokenRelativeMarkdownLinks(markdownPath: string): string[] {
    const content = fs.readFileSync(markdownPath, 'utf8');
    // Strip fenced code blocks before scanning links
    const withoutCode = content.replace(/```[\s\S]*?```/g, '');
    const broken: string[] = [];
    const linkPattern = /\[[^\]]+\]\(([^)]+)\)/g;
    let match: RegExpExecArray | null;

    while ((match = linkPattern.exec(withoutCode)) !== null) {
        const rawTarget = match[1].trim();
        if (
            !rawTarget ||
            rawTarget.startsWith('http://') ||
            rawTarget.startsWith('https://') ||
            rawTarget.startsWith('mailto:') ||
            rawTarget.startsWith('command:') ||
            rawTarget.startsWith('#')
        ) {
            continue;
        }
        const targetFile = rawTarget.split('#')[0].split('?')[0];
        if (!targetFile) {
            continue;
        }
        const resolved = path.resolve(path.dirname(markdownPath), targetFile);
        if (!fs.existsSync(resolved)) {
            broken.push(`${path.relative(REPO_ROOT, markdownPath)} -> ${rawTarget}`);
        }
    }
    return broken;
}

suite('README & Feature Documentation Accuracy Validation Suite (TST-015)', () => {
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

    test('Normal success case: README, docs/, commands.md, configuration.md, and mkdocs.yml match package.json with zero broken links', () => {
        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
        const readme = fs.readFileSync(path.join(REPO_ROOT, 'README.md'), 'utf8');
        const commandsDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'commands.md'), 'utf8');
        const configDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'configuration.md'), 'utf8');
        const mkdocsYml = fs.readFileSync(path.join(REPO_ROOT, 'mkdocs.yml'), 'utf8');

        // 1. Every contributed command in package.json must be documented in docs/commands.md
        const commands: Array<{ command: string }> = pkg.contributes?.commands || [];
        assert.ok(commands.length >= 30, `Expected >=30 contributed commands, got ${commands.length}`);
        const missingCommands = commands
            .map((c) => c.command)
            .filter((cmdId) => !commandsDoc.includes(cmdId));
        assert.deepStrictEqual(missingCommands, [], `Undocumented commands in docs/commands.md: ${missingCommands.join(', ')}`);

        // 2. Every configuration property in package.json must be documented in docs/configuration.md
        const settings = Object.keys(pkg.contributes?.configuration?.properties || {});
        assert.ok(settings.length >= 25, `Expected >=25 settings, got ${settings.length}`);
        const missingSettings = settings.filter((key) => !configDoc.includes(key));
        assert.deepStrictEqual(missingSettings, [], `Undocumented settings in docs/configuration.md: ${missingSettings.join(', ')}`);

        // 3. README covers usage, configuration, supported frameworks, known limitations, and troubleshooting
        assert.ok(readme.includes('## ⚡ Quick Start'), 'README must document Quick Start usage');
        assert.ok(readme.includes('## 🛠 Supported Frameworks & Capabilities'), 'README must document Supported Frameworks');
        assert.ok(readme.includes('## ⚙️ Essential Configuration'), 'README must document Essential Configuration');
        assert.ok(readme.includes('## ⚠️ Known Limitations & Troubleshooting'), 'README must document Limitations & Troubleshooting');
        assert.ok(!readme.includes('O(1) in-memory indexing'), 'README must not retain overstated O(1) indexing claim');

        // 4. Every doc listed in mkdocs.yml nav exists in docs/
        const navMatches = Array.from(mkdocsYml.matchAll(/:\s+([a-zA-Z0-9_-]+\.md)\s*$/gm));
        assert.ok(navMatches.length >= 15, 'Expected mkdocs.yml nav entries');
        for (const m of navMatches) {
            const docFile = path.join(REPO_ROOT, 'docs', m[1]);
            assert.ok(fs.existsSync(docFile), `mkdocs.yml nav target missing: docs/${m[1]}`);
        }

        // 5. All relative Markdown links across README.md and docs/*.md resolve cleanly
        const docFiles = [
            path.join(REPO_ROOT, 'README.md'),
            ...fs
                .readdirSync(path.join(REPO_ROOT, 'docs'))
                .filter((f) => f.endsWith('.md'))
                .map((f) => path.join(REPO_ROOT, 'docs', f))
        ];
        const allBroken: string[] = [];
        for (const file of docFiles) {
            allBroken.push(...findBrokenRelativeMarkdownLinks(file));
        }
        assert.deepStrictEqual(allBroken, [], `Broken relative links found: ${allBroken.join('; ')}`);
    });

    test('First run: fresh store and indexing feedback match documented empty-state and readiness behavior', () => {
        const store = new ExecutionResultStore();
        try {
            const snap = { ...buildInspectorSnapshot(store, undefined, true), hasWorkspaceFolders: true, isWorkspaceTrusted: true };
            assert.strictEqual(snap.runs.length, 0);
            assert.strictEqual(snap.selectedRun, undefined);

            const emptyVm = classifyOverviewState(snap);
            assert.strictEqual(emptyVm.kind, 'no-run', 'Fresh first run must classify as explicit no-run state');
            assert.ok(
                emptyVm.actions.some((a) => a.action === 'open-testing-view'),
                'First-run empty state must offer Open Native Testing View action as documented'
            );

            // Indexing feedback on ready startup never fabricates percentages and disables retry when healthy
            const readyCaps = [
                { id: 'symbolCache', criticality: 'essential' as const, state: 'ready' as const, retryCount: 0 },
                { id: 'featureCache', criticality: 'essential' as const, state: 'ready' as const, retryCount: 0 },
                { id: 'workspaceGraph', criticality: 'dependent' as const, state: 'ready' as const, retryCount: 0 }
            ];
            const readyVm = buildIndexingFeedbackViewModel(
                {
                    state: 'finished',
                    health: 'healthy',
                    isDegraded: false,
                    failedEssential: [],
                    failedOptional: [],
                    failedDependent: [],
                    cancelled: []
                },
                readyCaps
            );
            assert.strictEqual(readyVm.canRetry, false);
            assert.strictEqual(readyVm.kind, 'ready');

            // Degraded startup exposes retry only when a service actually failed
            const failedCap = {
                id: 'workspaceGraph',
                criticality: 'dependent' as const,
                state: 'failed' as const,
                error: 'Simulated I/O failure',
                retryCount: 1
            };
            const degradedVm = buildIndexingFeedbackViewModel(
                {
                    state: 'finished',
                    health: 'degraded',
                    isDegraded: true,
                    failedEssential: [],
                    failedOptional: [],
                    failedDependent: [failedCap],
                    cancelled: []
                },
                [
                    { id: 'symbolCache', criticality: 'essential', state: 'ready', retryCount: 0 },
                    failedCap
                ]
            );
            assert.strictEqual(degradedVm.canRetry, true);
            assert.strictEqual(degradedVm.kind, 'degraded');
            assert.ok(!/%/.test(degradedVm.statusBarText), 'Indexing feedback must never fabricate percentages');
        } finally {
            store.dispose();
        }
    });

    test('Missing Python: spawn ENOENT, missing behave module, and missing bundled formatter produce documented diagnostics cleanly', async () => {
        const enoentErr = Object.assign(new Error('spawn python ENOENT'), { code: 'ENOENT' });
        const spawnDiag = classifySpawnError(enoentErr, 'behave');
        assert.strictEqual(spawnDiag.kind, 'missing_executable');
        assert.match(spawnDiag.message, /behave/i);

        const missingBehaveDiag = classifyRunnerOutputFailure("ModuleNotFoundError: No module named 'behave'", 1, 'python');
        assert.ok(missingBehaveDiag, 'Expected missing_behave diagnostic');
        assert.strictEqual(missingBehaveDiag!.kind, 'missing_behave');
        assert.match(missingBehaveDiag!.message, /pip install behave/i);

        const emptyDir = makeTempDir('gpt-doc-missing-py-');
        const missingFormatter = await resolveBundledBehaveFormatter(path.join(emptyDir, 'assets'));
        assert.strictEqual(missingFormatter.available, false);
        assert.match(missingFormatter.errorMessage || '', /vscode_behave_formatter\.py/);
        assert.deepStrictEqual(fs.readdirSync(emptyDir), [], 'Missing Python/formatter diagnostics must not create files');
    });

    test('Outline partial results: preserves executed, skipped, and not_executed rows distinctly and reconciles parameter insights', () => {
        const store = new ExecutionResultStore();
        try {
            const runId = 'run-outline-partial-1';
            const featureUri = 'file:///workspace/features/pricing.feature';
            const columns = ['tier', 'currency'];

            store.applyEvent({
                type: 'run_started',
                runId,
                timestamp: 1000,
                framework: 'behave',
                mode: 'run',
                workspaceId: 'ws-1',
                workspaceName: 'shop',
                name: 'Partial Outline Run',
                totalSelected: 3,
                capabilities: BEHAVE_CAPABILITIES
            });

            // 3 outline rows enqueued: row 0 executes & passes, row 1 is explicitly skipped, row 2 never executes
            const rows = [
                { id: 'sc-row-0', rowIndex: 0, line: 10, values: ['pro', 'EUR'] },
                { id: 'sc-row-1', rowIndex: 1, line: 11, values: ['free', 'USD'] },
                { id: 'sc-row-2', rowIndex: 2, line: 12, values: ['enterprise', 'EUR'] }
            ];
            for (const row of rows) {
                store.applyEvent({
                    type: 'scenario_enqueued',
                    runId,
                    scenario: {
                        id: row.id,
                        featureId: featureUri,
                        featureName: 'Pricing',
                        featureUri,
                        scenarioId: `${featureUri}::Calculate total`,
                        scenarioName: 'Calculate total',
                        isOutlineExample: true,
                        line: row.line,
                        exampleGroupIndex: 0,
                        exampleGroupLine: 8,
                        exampleRowIndex: row.rowIndex,
                        exampleLabel: `Row ${row.rowIndex + 1}`,
                        exampleColumns: columns,
                        exampleValues: row.values
                    }
                });
            }

            // Row 0 passes in 25ms
            store.applyEvent({ type: 'scenario_started', runId, timestamp: 1010, scenarioId: 'sc-row-0' });
            store.applyEvent({
                type: 'scenario_finished',
                runId,
                endTime: 1035,
                scenarioId: 'sc-row-0',
                status: 'passed',
                durationMs: 25
            });

            // Row 1 explicitly skipped (e.g., tag filter)
            store.applyEvent({
                type: 'scenario_finished',
                runId,
                endTime: 1036,
                scenarioId: 'sc-row-1',
                status: 'skipped',
                skipReason: 'Excluded by tag filter'
            });

            // Run finishes without reaching row 2 -> finalized deterministically as not_executed
            store.applyEvent({
                type: 'run_finished',
                runId,
                timestamp: 1050,
                status: 'passed'
            });

            const run = store.getRun(runId)!;
            const outlinesByRow = buildAllScenarioOutlineResults(run);
            const outlineView = outlinesByRow['sc-row-0'];
            assert.ok(outlineView, 'Expected Scenario Outline results view keyed by row scenario id');
            const blockRows = outlineView.blocks[0].rows;
            assert.strictEqual(blockRows.length, 3);

            assert.strictEqual(blockRows[0].status, 'passed');
            assert.strictEqual(blockRows[0].durationMs, 25);
            assert.strictEqual(blockRows[1].status, 'skipped');
            assert.strictEqual(blockRows[1].durationMs, undefined, 'Skipped row must not fabricate 0ms duration');
            assert.strictEqual(blockRows[2].status, 'not_executed', 'Unreached row must finalize as not_executed, distinct from skipped');
            assert.strictEqual(blockRows[2].durationMs, undefined, 'Not-executed row must not fabricate 0ms duration');

            const insights = computeOutlineParameterInsights(outlineView, { parameterName: 'currency' });
            assert.ok(insights, 'Expected descriptive parameter insights');
            assert.strictEqual(insights!.totalRows, 3);
            const eurBucket = insights!.buckets.find((b) => b.value === 'EUR');
            assert.ok(eurBucket, 'Expected EUR bucket');
            assert.strictEqual(eurBucket!.total, 2);
            assert.strictEqual(eurBucket!.passed, 1);
            assert.strictEqual(eurBucket!.isSmallSample, true, 'n=2 must be flagged as small sample (n < 3)');
        } finally {
            store.dispose();
        }
    });

    test('Failure paths: broken relative links in synthetic Markdown fixtures are caught cleanly without modifying files', () => {
        const dir = makeTempDir('gpt-doc-broken-links-');
        const brokenDocPath = path.join(dir, 'sample.md');
        const raw = '# Sample\nSee [Missing Guide](does_not_exist.md#section) and [OK](https://example.com).\n';
        fs.writeFileSync(brokenDocPath, raw, 'utf8');

        const broken = findBrokenRelativeMarkdownLinks(brokenDocPath);
        assert.strictEqual(broken.length, 1);
        assert.ok(broken[0].includes('does_not_exist.md#section'));
        assert.strictEqual(fs.readFileSync(brokenDocPath, 'utf8'), raw, 'Link validator must never mutate docs');
    });
});
