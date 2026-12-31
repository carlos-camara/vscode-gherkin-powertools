import * as assert from 'assert';
import * as cp from 'child_process';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import { Writable } from 'stream';
import {
    applySuppressionsToAntiPatterns,
    escapeMarkdownTableCell,
    formatAntiPatternsAsMarkdown,
    formatAntiPatternsAsSarif,
    shouldFailForSeverity,
    validateSarif210Document
} from '../../cli/sarif';
import { writeAllToStream, writeAllToStreamBestEffort } from '../../cli/io';
import type { AntiPattern } from '../../antiPatternEngine';
import type { ProjectHealthMetrics } from '../../statistics';
import { SuppressionEngine } from '../../suppressions';

suite('CLI SARIF, Markdown, Suppressions & Severity Gates Suite', () => {
    const sampleMetrics: ProjectHealthMetrics = {
        totalFiles: 3,
        totalFeatures: 3,
        totalScenarios: 10,
        totalBackgrounds: 1,
        totalSteps: 45,
        totalTags: 4,
        averageScenarioLength: 4.5,
        averageBackgroundLength: 2,
        largestFeatures: [],
        largestScenarios: [],
        undefinedSteps: [],
        tagFrequencies: [{ name: '@smoke', count: 4, files: ['/workspace/features/login.feature'] }],
        stepAnalysis: {
            totalStepDefs: 10,
            unusedSteps: [],
            duplicatedSteps: [],
            ambiguousSteps: []
        },
        parseErrors: [],
        scores: {
            health: 88,
            maintainability: 90,
            complexity: 85,
            maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 10 },
            complexityPenalties: { scenarioLength: 5, largestScenario: 5, backgroundLength: 0, largestFeature: 5 }
        }
    };

    const sampleAntiPatterns: AntiPattern[] = [
        {
            id: 'undefined-step',
            title: 'Undefined Step',
            category: 'Correctness',
            explanation: 'Found 1 undefined step.',
            rationale: 'Undefined steps fail execution.',
            severity: 'error',
            affectedFiles: ['/workspace/features/login.feature'],
            affectedItems: [
                {
                    label: 'Given missing step',
                    description: 'Step has no matching Python definition.',
                    uri: '/workspace/features/login.feature',
                    line: 9,
                    scopeType: 'step',
                    scopeValue: 'missing step'
                }
            ],
            suggestedFix: 'Implement the step definition in Python.'
        },
        {
            id: 'oversized-feature',
            title: 'Oversized Feature',
            category: 'Maintainability',
            explanation: 'Feature exceeds 50 steps.',
            rationale: 'Large features are harder to maintain.',
            severity: 'info',
            affectedFiles: ['/workspace/features/big.feature'],
            affectedItems: [
                {
                    label: 'Big Feature (60 steps)',
                    uri: '/workspace/features/big.feature',
                    line: 0,
                    scopeType: 'feature',
                    scopeValue: 'Big Feature'
                }
            ],
            suggestedFix: 'Split the feature file.'
        }
    ];

    test('shouldFailForSeverity respects fail-on thresholds', () => {
        const infoOnly = [sampleAntiPatterns[1]];
        assert.strictEqual(shouldFailForSeverity(infoOnly, 'error'), false);
        assert.strictEqual(shouldFailForSeverity(infoOnly, 'warning'), false);
        assert.strictEqual(shouldFailForSeverity(infoOnly, 'info'), true);
        assert.strictEqual(shouldFailForSeverity(sampleAntiPatterns, 'error'), true);
        assert.strictEqual(shouldFailForSeverity(sampleAntiPatterns, 'none'), false);
    });

    test('formatAntiPatternsAsSarif generates valid SARIF 2.1.0 payload', () => {
        const sarif = formatAntiPatternsAsSarif(sampleAntiPatterns, '1.8.7', '/workspace') as any;
        assert.strictEqual(sarif.version, '2.1.0');
        assert.strictEqual(sarif.runs.length, 1);
        assert.strictEqual(sarif.runs[0].tool.driver.name, 'Gherkin PowerTools');
        assert.strictEqual(sarif.runs[0].tool.driver.version, '1.8.7');
        assert.strictEqual(sarif.runs[0].tool.driver.rules.length, 2);
        assert.strictEqual(sarif.runs[0].results.length, 2);

        const first = sarif.runs[0].results[0];
        assert.strictEqual(first.ruleId, 'undefined-step');
        assert.strictEqual(first.ruleIndex, 0);
        assert.strictEqual(first.level, 'error');
        assert.strictEqual(first.locations[0].physicalLocation.region.startLine, 9);
        assert.strictEqual(sarif.runs[0].results[1].ruleIndex, 1);
        assert.strictEqual(sarif.runs[0].results[1].locations[0].physicalLocation.region.startLine, 1);
    });

    test('formatAntiPatternsAsMarkdown outputs summary metrics and findings table', () => {
        const md = formatAntiPatternsAsMarkdown(sampleAntiPatterns, sampleMetrics, '/workspace');
        assert.ok(md.includes('Overall Health Score | **88/100**'));
        assert.ok(md.includes('`undefined-step`'));
        assert.ok(md.includes('`oversized-feature`'));
    });

    test('escapeMarkdownTableCell escapes backslashes before pipes and collapses newlines', () => {
        assert.strictEqual(escapeMarkdownTableCell('a\\|b|c\nd\r\ne'), 'a\\\\\\|b\\|c d e');
        const withSpecialChars: AntiPattern[] = [
            {
                ...sampleAntiPatterns[0],
                affectedItems: [
                    {
                        ...sampleAntiPatterns[0].affectedItems![0],
                        description: 'Regex C:\\path\\|pipe\nline2'
                    }
                ]
            }
        ];
        const md = formatAntiPatternsAsMarkdown(withSpecialChars, sampleMetrics, '/workspace');
        assert.ok(md.includes('Regex C:\\\\path\\\\\\|pipe line2'));
    });

    test('applySuppressionsToAntiPatterns filters findings present in suppression ledger', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-pt-supp-'));
        try {
            const engine = new SuppressionEngine(tmpDir);
            const featurePath = path.join(tmpDir, 'features', 'big.feature');
            engine.addSuppression({
                ruleId: 'oversized-feature',
                uri: featurePath,
                scopeType: 'feature',
                scopeValue: 'Big Feature',
                reason: 'Accepted legacy feature'
            });

            const patterns: AntiPattern[] = [
                {
                    ...sampleAntiPatterns[1],
                    affectedFiles: [featurePath],
                    affectedItems: [
                        {
                            label: 'Big Feature (60 steps)',
                            uri: featurePath,
                            line: 0,
                            scopeType: 'feature',
                            scopeValue: 'Big Feature'
                        }
                    ]
                }
            ];

            const remaining = applySuppressionsToAntiPatterns(patterns, engine);
            assert.strictEqual(remaining.length, 0);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('formatAntiPatternsAsSarif covers affectedFiles-only, workspace-level findings, and all severities', () => {
        const workspaceRoot = path.resolve(os.tmpdir(), 'gherkin-pt-sarif-ws');
        const stylePath = path.join(workspaceRoot, 'features', 'style.feature');
        const patterns: AntiPattern[] = [
            {
                id: 'file-only-info',
                title: 'File Only Info',
                category: 'Style',
                severity: 'info',
                explanation: 'File-level informational finding',
                rationale: 'Keeps features tidy',
                suggestedFix: 'Clean up file',
                affectedFiles: [stylePath]
            },
            {
                id: 'workspace-hint',
                title: 'Workspace Hint',
                category: 'Maintainability',
                severity: 'hint',
                explanation: 'Global workspace advisory',
                rationale: 'General health',
                suggestedFix: 'Review suite',
                affectedFiles: []
            }
        ];

        const sarif = formatAntiPatternsAsSarif(patterns, '1.8.8', workspaceRoot) as any;
        assert.strictEqual(sarif.runs[0].results.length, 2);
        assert.strictEqual(sarif.runs[0].results[0].level, 'note');
        assert.strictEqual(
            sarif.runs[0].results[0].locations?.[0].physicalLocation.artifactLocation.uri,
            'features/style.feature'
        );
        assert.strictEqual(sarif.runs[0].results[1].level, 'note');
        assert.strictEqual(sarif.runs[0].results[1].locations, undefined);

        const mdWithWorkspace = formatAntiPatternsAsMarkdown(patterns, sampleMetrics, workspaceRoot);
        assert.ok(mdWithWorkspace.includes('| `INFO` | `file-only-info` |'));
        assert.ok(mdWithWorkspace.includes('| Workspace |'));

        const mdClean = formatAntiPatternsAsMarkdown([], sampleMetrics, '/workspace');
        assert.ok(mdClean.includes('No BDD anti-patterns or structural issues detected.'));
    });

    test('Standalone CLI flushes large SARIF and JSON reports across slow pipes, preserves exit codes (0, 1, 2) and --output/--force, and rejects premature consumer close', async function () {
        this.timeout(30000);
        const repoRoot = path.resolve(__dirname, '../../..');
        const nodeExecutable = process.env.npm_node_execpath || 'node';
        const buildScript = path.join(repoRoot, 'scripts', 'build-npm-cli.js');
        cp.execFileSync(nodeExecutable, [buildScript], {
            cwd: repoRoot,
            encoding: 'utf8',
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
        });
        const distCliPath = path.join(repoRoot, 'dist-cli', 'cli.js');
        assert.ok(fs.existsSync(distCliPath), 'dist-cli/cli.js must exist after build:cli');

        // Build a 120-feature project (120 * 6 scenarios * 2 undefined steps = 1,440 undefined steps, >750 KiB SARIF / >400 KiB JSON)
        // Resolve realpath so macOS /var -> /private/var symlink matches child process.cwd()
        const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-pt-cli-pipe-')));
        try {
            const featDir = path.join(tmpRoot, 'features');
            fs.mkdirSync(featDir, { recursive: true });
            for (let f = 0; f < 120; f++) {
                const lines = [`Feature: Pipe Flush Suite ${f}`];
                for (let s = 0; s < 6; s++) {
                    lines.push(`  Scenario: Case ${f}_${s}`);
                    lines.push(`    Given missing pipe step alpha ${f}_${s}`);
                    lines.push(`    Then missing pipe step beta ${f}_${s}`);
                }
                fs.writeFileSync(
                    path.join(featDir, `suite_${String(f).padStart(3, '0')}.feature`),
                    lines.join('\n') + '\n',
                    'utf8'
                );
            }

            const spawnSlowPipe = (
                args: string[],
                options: { initialDelayMs?: number; chunkPauseMs?: number } = {}
            ): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> => {
                return new Promise((resolve, reject) => {
                    const child = cp.spawn(nodeExecutable, [distCliPath, ...args], {
                        cwd: tmpRoot,
                        stdio: ['ignore', 'pipe', 'pipe'],
                        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
                    });
                    const outChunks: Buffer[] = [];
                    const errChunks: Buffer[] = [];
                    const initialDelayMs = options.initialDelayMs ?? 300;
                    const chunkPauseMs = options.chunkPauseMs ?? 5;

                    child.stderr.on('data', (c: Buffer) => errChunks.push(c));
                    child.stdout.pause();

                    const startReading = () => {
                        child.stdout.on('data', (c: Buffer) => {
                            outChunks.push(c);
                            if (chunkPauseMs > 0) {
                                child.stdout.pause();
                                setTimeout(() => {
                                    if (!child.stdout.destroyed) {
                                        child.stdout.resume();
                                    }
                                }, chunkPauseMs);
                            }
                        });
                        child.stdout.resume();
                    };

                    const initTimer = setTimeout(startReading, initialDelayMs);
                    child.on('error', err => {
                        clearTimeout(initTimer);
                        reject(err);
                    });
                    child.on('close', (code, signal) => {
                        clearTimeout(initTimer);
                        resolve({
                            code,
                            signal,
                            stdout: Buffer.concat(outChunks).toString('utf8'),
                            stderr: Buffer.concat(errChunks).toString('utf8')
                        });
                    });
                });
            };

            // 1. Reference --output SARIF and JSON files + --force overwrite guard
            const sarifFile = path.join(tmpRoot, 'report.sarif');
            const jsonFile = path.join(tmpRoot, 'report.json');
            const fileSarifRun = await spawnSlowPipe(['analyze', '--format', 'sarif', '--fail-on', 'none', '--output', sarifFile], { initialDelayMs: 0, chunkPauseMs: 0 });
            assert.strictEqual(fileSarifRun.code, 0, `File SARIF exit must be 0, stderr=${fileSarifRun.stderr}`);
            assert.strictEqual(fileSarifRun.stdout.trim(), '', '--output must keep stdout empty');

            // Overwriting without --force must exit 2
            const noForceRun = await spawnSlowPipe(['analyze', '--format', 'sarif', '--fail-on', 'none', '--output', sarifFile], { initialDelayMs: 0, chunkPauseMs: 0 });
            assert.strictEqual(noForceRun.code, 2, 'Overwriting existing --output without --force must exit 2');
            assert.ok(noForceRun.stderr.length > 0, 'Overwrite refusal must report diagnostic on stderr');

            // Overwriting with --force must succeed (exit 0)
            const forceRun = await spawnSlowPipe(['analyze', '--format', 'sarif', '--fail-on', 'none', '--output', sarifFile, '--force'], { initialDelayMs: 0, chunkPauseMs: 0 });
            assert.strictEqual(forceRun.code, 0, 'Overwriting existing --output with --force must exit 0');

            const fileJsonRun = await spawnSlowPipe(['analyze', '--format', 'json', '--fail-on', 'none', '--output', jsonFile], { initialDelayMs: 0, chunkPauseMs: 0 });
            assert.strictEqual(fileJsonRun.code, 0);

            const expectedSarifText = fs.readFileSync(sarifFile, 'utf8');
            const expectedJsonText = fs.readFileSync(jsonFile, 'utf8');
            const expectedSarif = JSON.parse(expectedSarifText);
            const expectedJson = JSON.parse(expectedJsonText);
            assert.ok(Buffer.byteLength(expectedSarifText, 'utf8') > 256 * 1024, 'Fixture SARIF must exceed pipe buffer size (>256 KiB)');
            assert.ok(Buffer.byteLength(expectedJsonText, 'utf8') > 256 * 1024, 'Fixture JSON must exceed pipe buffer size (>256 KiB)');

            // 2. Slow pipe SARIF (--fail-on none -> exit 0): full parseable SARIF 2.1.0 matching --output byte/result parity
            const slowSarif = await spawnSlowPipe(['analyze', '--format', 'sarif', '--fail-on', 'none']);
            assert.strictEqual(slowSarif.code, 0, `Slow SARIF pipe must exit 0, stderr=${slowSarif.stderr}`);
            const parsedSarif = JSON.parse(slowSarif.stdout);
            const sarifCheck = validateSarif210Document(parsedSarif);
            assert.strictEqual(sarifCheck.valid, true, `Piped SARIF must pass SARIF 2.1.0 validation: ${sarifCheck.errors.join('; ')}`);
            assert.strictEqual(parsedSarif.runs[0].results.length, expectedSarif.runs[0].results.length, 'Piped SARIF result count must match --output file');
            assert.deepStrictEqual(parsedSarif.runs[0].results, expectedSarif.runs[0].results, 'Piped SARIF results must match --output file exactly');

            // 3. Slow pipe JSON (--fail-on none -> exit 0): full parseable JSON matching --output
            const slowJson = await spawnSlowPipe(['analyze', '--format', 'json', '--fail-on', 'none']);
            assert.strictEqual(slowJson.code, 0, `Slow JSON pipe must exit 0, stderr=${slowJson.stderr}`);
            const parsedJson = JSON.parse(slowJson.stdout);
            assert.deepStrictEqual(parsedJson, expectedJson, 'Piped JSON findings must match --output file exactly');

            // 4. Severity threshold exit 1 (--fail-on error) still flushes full SARIF over slow pipe
            const slowFailThreshold = await spawnSlowPipe(['analyze', '--format', 'sarif', '--fail-on', 'error']);
            assert.strictEqual(slowFailThreshold.code, 1, 'Findings meeting --fail-on error must exit 1');
            const parsedThresholdSarif = JSON.parse(slowFailThreshold.stdout);
            assert.strictEqual(parsedThresholdSarif.runs[0].results.length, expectedSarif.runs[0].results.length);

            // 5. Invalid CLI usage exits 2 with diagnostic on stderr and clean stdout
            const invalidOpt = await spawnSlowPipe(['analyze', '--unknown-flag-xyz'], { initialDelayMs: 0, chunkPauseMs: 0 });
            assert.strictEqual(invalidOpt.code, 2, 'Unknown option must exit 2');
            assert.strictEqual(invalidOpt.stdout.trim(), '', 'Invalid usage must not pollute stdout');
            assert.ok(invalidOpt.stderr.length > 0, 'Invalid usage must write error to stderr');

            const invalidFmt = await spawnSlowPipe(['analyze', '--format', 'xml'], { initialDelayMs: 0, chunkPauseMs: 0 });
            assert.strictEqual(invalidFmt.code, 2, 'Invalid --format value must exit 2');
            assert.strictEqual(invalidFmt.stdout.trim(), '');
            assert.ok(invalidFmt.stderr.length > 0);

            // 6. Premature consumer close (EPIPE) must NEVER exit 0 (no false success on truncated stdout)
            const premature = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; bytesRead: number }>((resolve, reject) => {
                const child = cp.spawn(nodeExecutable, [distCliPath, 'analyze', '--format', 'sarif', '--fail-on', 'none'], {
                    cwd: tmpRoot,
                    stdio: ['ignore', 'pipe', 'pipe'],
                    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
                });
                let bytesRead = 0;
                child.stderr.resume();
                child.stdout.once('data', (chunk: Buffer) => {
                    bytesRead += chunk.length;
                    child.stdout.destroy();
                });
                child.on('error', reject);
                child.on('close', (code, signal) => resolve({ code, signal, bytesRead }));
            });
            assert.ok(premature.bytesRead > 0, 'Consumer must have received initial bytes before closing pipe');
            assert.notStrictEqual(premature.code, 0, `Premature consumer close must never report exit code 0 (false success); got code=${premature.code}, signal=${premature.signal}`);
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('writeAllToStream drains backpressure completely and propagates stream errors without hanging', async () => {
        // 1. Slow backpressured Writable with small highWaterMark receives exact UTF-8 payload including multibyte chars
        const received: Buffer[] = [];
        let drainCount = 0;
        const slowStream = new Writable({
            highWaterMark: 16,
            write(chunk, _enc, cb) {
                received.push(Buffer.from(chunk));
                setImmediate(cb);
            }
        });
        slowStream.on('drain', () => {
            drainCount++;
        });
        const samplePayload = `${'{"status":"ok","label":"mañana-東京-🚀"}\n'.repeat(25)}`;
        await writeAllToStream(slowStream, samplePayload, 32);
        assert.strictEqual(Buffer.concat(received).toString('utf8'), samplePayload, 'Backpressured stream must receive exact full UTF-8 bytes');
        assert.ok(drainCount > 0, 'Slow small-buffer stream must exercise real drain backpressure');

        // 2. Broken stream rejects with EPIPE
        let writtenChunks = 0;
        const brokenStream = new Writable({
            highWaterMark: 16,
            write(_chunk, _enc, cb) {
                writtenChunks++;
                if (writtenChunks >= 2) {
                    const err = new Error('broken pipe') as NodeJS.ErrnoException;
                    err.code = 'EPIPE';
                    cb(err);
                    return;
                }
                setImmediate(cb);
            }
        });
        let rejectedCode: string | undefined;
        try {
            await writeAllToStream(brokenStream, 'x'.repeat(200), 32);
            assert.fail('Expected writeAllToStream to reject on broken pipe');
        } catch (err) {
            rejectedCode = (err as NodeJS.ErrnoException).code;
        }
        assert.strictEqual(rejectedCode, 'EPIPE');

        // 3. Already-destroyed stream rejects on writeAllToStream and is safely ignored by writeAllToStreamBestEffort
        const closedStream = new Writable({ write(_c, _e, cb) { cb(); } });
        closedStream.destroy();
        await assert.rejects(() => writeAllToStream(closedStream, 'payload'), /EPIPE|closed/i);
        await writeAllToStreamBestEffort(closedStream, 'diagnostic');
    });
});
