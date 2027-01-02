import * as assert from 'assert';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const gateModule = require('../../../scripts/release-quality-gate.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const GATE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'release-quality-gate.js');
const RELEASE_WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');

interface GateViolation {
    code: string;
    message: string;
    job?: string;
    artifact?: string;
    checkId?: string;
    scope?: string;
}

interface GateEvaluationResult {
    ready: boolean;
    mode: string;
    violations: GateViolation[];
}

function sha256Buffer(content: Buffer | string): string {
    return crypto.createHash('sha256').update(content).digest('hex');
}

function createValidArtifactFixture(
    baseDir: string,
    overrides?: {
        version?: string;
        commit?: string;
        vsixName?: string;
        vsixBytes?: Buffer;
        releaseNotes?: string;
        omitFiles?: Array<'vsix' | 'provenance.json' | 'checksums.txt' | 'release_notes.md'>;
        tamperSha256?: string;
        tamperChecksums?: string;
    }
): {
    version: string;
    commit: string;
    vsixName: string;
    sha256: string;
} {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));
    const version = overrides?.version ?? String(pkg.version);
    const commit = overrides?.commit ?? '0123456789abcdef0123456789abcdef01234567';
    const vsixName = overrides?.vsixName ?? `gherkin-powertools-${version}.vsix`;
    const vsixBytes = overrides?.vsixBytes ?? Buffer.from(`PK\x03\x04mock-vsix-content-${version}`);
    const actualSha = sha256Buffer(vsixBytes);
    const recordedSha = overrides?.tamperSha256 ?? actualSha;
    const omit = new Set(overrides?.omitFiles ?? []);

    const notes = overrides?.releaseNotes ?? `### Added\n- Verified release candidate ${version}\n`;
    const releaseNotesSha256 = sha256Buffer(notes);

    if (!omit.has('vsix')) {
        fs.writeFileSync(path.join(baseDir, vsixName), vsixBytes);
    }
    if (!omit.has('provenance.json')) {
        const provenance = {
            provenanceSchemaVersion: 2,
            version,
            tag: `v${version}`,
            vsixName,
            sha256: recordedSha,
            releaseNotesSha256,
            commit,
            timestamp: '2026-12-21T18:00:00.000Z'
        };
        fs.writeFileSync(path.join(baseDir, 'provenance.json'), JSON.stringify(provenance, null, 2), 'utf8');
    }
    if (!omit.has('checksums.txt')) {
        const checksumLine = overrides?.tamperChecksums ?? `${recordedSha}  ${vsixName}\n`;
        fs.writeFileSync(path.join(baseDir, 'checksums.txt'), checksumLine, 'utf8');
    }
    if (!omit.has('release_notes.md')) {
        fs.writeFileSync(path.join(baseDir, 'release_notes.md'), notes, 'utf8');
    }

    return { version, commit, vsixName, sha256: actualSha };
}

function runGateCli(args: string[], envOverrides?: NodeJS.ProcessEnv): cp.SpawnSyncReturns<string> {
    return cp.spawnSync(process.execPath, [GATE_SCRIPT, ...args], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: {
            ...process.env,
            GITHUB_SHA: '',
            ...envOverrides
        }
    });
}

function snapshotDirFiles(dirPath: string): Map<string, string> {
    const snap = new Map<string, string>();
    for (const entry of fs.readdirSync(dirPath).sort()) {
        const fullPath = path.join(dirPath, entry);
        if (fs.statSync(fullPath).isFile()) {
            snap.set(entry, sha256Buffer(fs.readFileSync(fullPath)));
        }
    }
    return snap;
}

suite('Mandatory Release Quality Gate Test Suite', () => {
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

    test('Normal success case: live release workflow passes policy audit and valid artifacts + succeeded jobs pass gate mode', () => {
        const releaseWorkflow = fs.readFileSync(RELEASE_WORKFLOW_PATH, 'utf8');
        const policyAudit = gateModule.auditReleaseWorkflowGate(releaseWorkflow);
        assert.strictEqual(
            policyAudit.passed,
            true,
            `Expected live release.yml to pass gate policy audit, got: ${JSON.stringify(policyAudit.violations)}`
        );

        const artifactDir = makeTempDir('gpt-release-gate-ok-');
        const fixture = createValidArtifactFixture(artifactDir);
        const beforeSnap = snapshotDirFiles(artifactDir);

        const evalResult: GateEvaluationResult = gateModule.evaluateReleaseQualityGate({
            mode: 'gate',
            workflowPath: RELEASE_WORKFLOW_PATH,
            artifactDir,
            expectedVersion: fixture.version,
            expectedCommit: fixture.commit,
            requiredJobs: ['build-and-validate'],
            jobResults: { 'build-and-validate': 'success' }
        });

        assert.strictEqual(evalResult.ready, true, `Expected gate ready=true, got: ${JSON.stringify(evalResult.violations)}`);
        assert.strictEqual(evalResult.violations.length, 0);

        // Verify real CLI subprocess execution in both policy and gate modes
        const policyCli = runGateCli(['--mode', 'policy', '--workflow', RELEASE_WORKFLOW_PATH]);
        assert.strictEqual(policyCli.status, 0, `Policy CLI failed: ${policyCli.stderr}`);
        assert.match(policyCli.stdout, /\[Release Gate\] READY \(policy mode\)/);

        const gateCli = runGateCli([
            '--mode', 'gate',
            '--workflow', RELEASE_WORKFLOW_PATH,
            '--artifact-dir', artifactDir,
            '--expected-version', fixture.version,
            '--expected-commit', fixture.commit,
            '--job', 'build-and-validate=success'
        ]);
        assert.strictEqual(gateCli.status, 0, `Gate CLI failed: ${gateCli.stderr}`);
        assert.match(gateCli.stdout, /\[Release Gate\] READY \(gate mode\)/);

        // Gate evaluation must never mutate candidate artifacts
        const afterSnap = snapshotDirFiles(artifactDir);
        assert.deepStrictEqual([...afterSnap.entries()], [...beforeSnap.entries()]);
    });

    test('Failed job: blocks release readiness and exits non-zero without mutating artifacts', () => {
        const artifactDir = makeTempDir('gpt-release-gate-failed-job-');
        const fixture = createValidArtifactFixture(artifactDir);
        const beforeSnap = snapshotDirFiles(artifactDir);

        const evalResult: GateEvaluationResult = gateModule.evaluateReleaseQualityGate({
            mode: 'gate',
            workflowPath: RELEASE_WORKFLOW_PATH,
            artifactDir,
            expectedVersion: fixture.version,
            expectedCommit: fixture.commit,
            requiredJobs: ['build-and-validate'],
            jobResults: { 'build-and-validate': 'failure' }
        });

        assert.strictEqual(evalResult.ready, false);
        assert.ok(
            evalResult.violations.some((v) => v.code === 'FAILED_JOB' && v.job === 'build-and-validate'),
            `Expected FAILED_JOB violation, got: ${JSON.stringify(evalResult.violations)}`
        );

        const cli = runGateCli([
            '--mode', 'gate',
            '--workflow', RELEASE_WORKFLOW_PATH,
            '--artifact-dir', artifactDir,
            '--expected-version', fixture.version,
            '--expected-commit', fixture.commit,
            '--job', 'build-and-validate=failure'
        ]);
        assert.strictEqual(cli.status, 1, 'CLI must exit 1 on failed upstream job');
        assert.match(cli.stderr, /\[FAILED_JOB\]/);

        const afterSnap = snapshotDirFiles(artifactDir);
        assert.deepStrictEqual([...afterSnap.entries()], [...beforeSnap.entries()]);
    });

    test('Skipped, cancelled, or missing required job: blocks release readiness', () => {
        const artifactDir = makeTempDir('gpt-release-gate-skipped-job-');
        const fixture = createValidArtifactFixture(artifactDir);

        const skippedResult: GateEvaluationResult = gateModule.evaluateReleaseQualityGate({
            mode: 'gate',
            workflowPath: RELEASE_WORKFLOW_PATH,
            artifactDir,
            expectedVersion: fixture.version,
            expectedCommit: fixture.commit,
            requiredJobs: ['build-and-validate'],
            jobResults: { 'build-and-validate': 'skipped' }
        });
        assert.strictEqual(skippedResult.ready, false);
        assert.ok(
            skippedResult.violations.some((v) => v.code === 'SKIPPED_REQUIRED_JOB' && v.job === 'build-and-validate'),
            `Expected SKIPPED_REQUIRED_JOB violation, got: ${JSON.stringify(skippedResult.violations)}`
        );

        const cancelledResult: GateEvaluationResult = gateModule.evaluateReleaseQualityGate({
            mode: 'gate',
            workflowPath: RELEASE_WORKFLOW_PATH,
            artifactDir,
            expectedVersion: fixture.version,
            expectedCommit: fixture.commit,
            requiredJobs: ['build-and-validate'],
            jobResults: { 'build-and-validate': 'cancelled' }
        });
        assert.strictEqual(cancelledResult.ready, false);
        assert.ok(
            cancelledResult.violations.some((v) => v.code === 'CANCELLED_JOB' && v.job === 'build-and-validate'),
            `Expected CANCELLED_JOB violation, got: ${JSON.stringify(cancelledResult.violations)}`
        );

        const missingJobResult: GateEvaluationResult = gateModule.evaluateReleaseQualityGate({
            mode: 'gate',
            workflowPath: RELEASE_WORKFLOW_PATH,
            artifactDir,
            expectedVersion: fixture.version,
            expectedCommit: fixture.commit,
            requiredJobs: ['build-and-validate'],
            jobResults: {}
        });
        assert.strictEqual(missingJobResult.ready, false);
        assert.ok(
            missingJobResult.violations.some((v) => v.code === 'MISSING_REQUIRED_JOB' && v.job === 'build-and-validate'),
            `Expected MISSING_REQUIRED_JOB violation, got: ${JSON.stringify(missingJobResult.violations)}`
        );

        const skippedCli = runGateCli([
            '--mode', 'gate',
            '--workflow', RELEASE_WORKFLOW_PATH,
            '--artifact-dir', artifactDir,
            '--expected-version', fixture.version,
            '--expected-commit', fixture.commit,
            '--job', 'build-and-validate=skipped'
        ]);
        assert.strictEqual(skippedCli.status, 1, 'CLI must exit 1 on skipped required job');
        assert.match(skippedCli.stderr, /\[SKIPPED_REQUIRED_JOB\]/);
    });

    test('Missing, empty, or tampered artifacts: blocks release readiness across every required file', () => {
        // 1. Missing VSIX file
        const missingVsixDir = makeTempDir('gpt-release-gate-no-vsix-');
        const f1 = createValidArtifactFixture(missingVsixDir, { omitFiles: ['vsix'] });
        const r1 = gateModule.verifyReleaseArtifacts(missingVsixDir, {
            expectedVersion: f1.version,
            expectedCommit: f1.commit
        });
        assert.strictEqual(r1.passed, false);
        assert.ok(r1.violations.some((v: GateViolation) => v.code === 'MISSING_ARTIFACT' && v.artifact === f1.vsixName));

        // 2. Missing provenance.json and checksums.txt
        const missingMetaDir = makeTempDir('gpt-release-gate-no-meta-');
        createValidArtifactFixture(missingMetaDir, { omitFiles: ['provenance.json', 'checksums.txt'] });
        const r2 = gateModule.verifyReleaseArtifacts(missingMetaDir);
        assert.strictEqual(r2.passed, false);
        assert.ok(r2.violations.some((v: GateViolation) => v.code === 'MISSING_ARTIFACT' && v.artifact === 'provenance.json'));
        assert.ok(r2.violations.some((v: GateViolation) => v.code === 'MISSING_ARTIFACT' && v.artifact === 'checksums.txt'));

        // 3. Empty release_notes.md
        const emptyNotesDir = makeTempDir('gpt-release-gate-empty-notes-');
        createValidArtifactFixture(emptyNotesDir, { releaseNotes: '   \n\t  ' });
        const r3 = gateModule.verifyReleaseArtifacts(emptyNotesDir);
        assert.strictEqual(r3.passed, false);
        assert.ok(r3.violations.some((v: GateViolation) => v.code === 'EMPTY_ARTIFACT' && v.artifact === 'release_notes.md'));

        // 4. Tampered SHA-256 mismatch between VSIX and provenance
        const tamperedDir = makeTempDir('gpt-release-gate-tampered-');
        const f4 = createValidArtifactFixture(tamperedDir, {
            tamperSha256: 'f'.repeat(64)
        });
        const r4 = gateModule.verifyReleaseArtifacts(tamperedDir, {
            expectedVersion: f4.version,
            expectedCommit: f4.commit
        });
        assert.strictEqual(r4.passed, false);
        assert.ok(r4.violations.some((v: GateViolation) => v.code === 'ARTIFACT_HASH_MISMATCH'));

        // 5. CLI subprocess fails on missing artifact directory and does not create it
        const nonExistentDir = path.join(os.tmpdir(), `gpt-release-gate-missing-${Date.now()}`);
        const missingDirCli = runGateCli([
            '--mode', 'gate',
            '--workflow', RELEASE_WORKFLOW_PATH,
            '--artifact-dir', nonExistentDir,
            '--job', 'build-and-validate=success'
        ]);
        assert.strictEqual(missingDirCli.status, 1);
        assert.match(missingDirCli.stderr, /\[MISSING_ARTIFACT_DIR\]/);
        assert.strictEqual(fs.existsSync(nonExistentDir), false, 'Failed gate must not create missing artifact dir');
    });

    test('Anti-bypass policy: rejects continue-on-error, ignored shell failures, unguarded publish, and missing required checks', () => {
        const liveWorkflow = fs.readFileSync(RELEASE_WORKFLOW_PATH, 'utf8');

        // 1. continue-on-error: true on a build step
        const withContinueOnError = liveWorkflow.replace(
            '      - name: 🧪 Run Tests',
            '      - name: 🧪 Run Tests\n        continue-on-error: true'
        );
        const rContinue = gateModule.auditReleaseWorkflowGate(withContinueOnError);
        assert.strictEqual(rContinue.passed, false);
        assert.ok(
            rContinue.violations.some((v: GateViolation) => v.code === 'BYPASS_CONTINUE_ON_ERROR'),
            `Expected BYPASS_CONTINUE_ON_ERROR, got: ${JSON.stringify(rContinue.violations)}`
        );

        // 2. Shell failure swallowing (`|| true`)
        const withIgnoredFailure = liveWorkflow.replace(
            '          npm run lint',
            '          npm run lint || true'
        );
        const rIgnored = gateModule.auditReleaseWorkflowGate(withIgnoredFailure);
        assert.strictEqual(rIgnored.passed, false);
        assert.ok(
            rIgnored.violations.some((v: GateViolation) => v.code === 'BYPASS_IGNORED_FAILURE'),
            `Expected BYPASS_IGNORED_FAILURE, got: ${JSON.stringify(rIgnored.violations)}`
        );

        // 3. `publish` bypassing `release-quality-gate` via removed needs + `if: always()`
        const withBypassedPublish = liveWorkflow
            .replace(/      - release-quality-gate\r?\n/, '')
            .replace(
                '    name: 🚀 Publish Release',
                '    name: 🚀 Publish Release\n    if: always()'
            );
        const rPublish = gateModule.auditReleaseWorkflowGate(withBypassedPublish);
        assert.strictEqual(rPublish.passed, false);
        assert.ok(
            rPublish.violations.some((v: GateViolation) => v.code === 'PUBLISH_MISSING_GATE_DEPENDENCY'),
            `Expected PUBLISH_MISSING_GATE_DEPENDENCY, got: ${JSON.stringify(rPublish.violations)}`
        );
        assert.ok(
            rPublish.violations.some((v: GateViolation) => v.code === 'BYPASS_PUBLISH_CONDITION'),
            `Expected BYPASS_PUBLISH_CONDITION, got: ${JSON.stringify(rPublish.violations)}`
        );

        // 4. Missing mandatory security check (`npm audit`)
        const missingAudit = liveWorkflow.replace(/          npm audit --omit=dev --audit-level=high\r?\n/, '');
        const rMissingCheck = gateModule.auditReleaseWorkflowGate(missingAudit);
        assert.strictEqual(rMissingCheck.passed, false);
        assert.ok(
            rMissingCheck.violations.some((v: GateViolation) => v.code === 'MISSING_REQUIRED_CHECK' && v.checkId === 'npm-audit'),
            `Expected MISSING_REQUIRED_CHECK for npm-audit, got: ${JSON.stringify(rMissingCheck.violations)}`
        );
    });

    test('Failure paths: malformed YAML, invalid CLI mode, and malformed --job exit cleanly with no leftover state', () => {
        const badYaml = gateModule.auditReleaseWorkflowGate('jobs:\n  build-and-validate:\n    steps: [unclosed');
        assert.strictEqual(badYaml.passed, false);
        assert.ok(
            badYaml.violations.some((v: GateViolation) => v.code === 'YAML_PARSE_ERROR'),
            `Expected YAML_PARSE_ERROR, got: ${JSON.stringify(badYaml.violations)}`
        );

        const invalidModeCli = runGateCli(['--mode', 'bypass']);
        assert.strictEqual(invalidModeCli.status, 2, 'Invalid --mode must exit with code 2');
        assert.match(invalidModeCli.stderr, /Invalid --mode/);

        const artifactDir = makeTempDir('gpt-release-gate-malformed-job-');
        const fixture = createValidArtifactFixture(artifactDir);
        const malformedJobCli = runGateCli([
            '--mode', 'gate',
            '--workflow', RELEASE_WORKFLOW_PATH,
            '--artifact-dir', artifactDir,
            '--expected-version', fixture.version,
            '--expected-commit', fixture.commit,
            '--job', 'build-and-validate'
        ]);
        assert.strictEqual(malformedJobCli.status, 1, 'Malformed --job without status must fail the gate');
        assert.match(malformedJobCli.stderr, /\[MISSING_REQUIRED_JOB\]/);
    });

    test('Zero-dependency CI execution: gate script succeeds without node_modules using built-in fallback parser', () => {
        const isolatedRoot = makeTempDir('gpt-release-gate-no-deps-');
        const isolatedScripts = path.join(isolatedRoot, 'scripts');
        const isolatedWorkflows = path.join(isolatedRoot, '.github', 'workflows');
        fs.mkdirSync(isolatedScripts, { recursive: true });
        fs.mkdirSync(isolatedWorkflows, { recursive: true });

        const isolatedScriptPath = path.join(isolatedScripts, 'release-quality-gate.js');
        const isolatedWorkflowPath = path.join(isolatedWorkflows, 'release.yml');
        fs.copyFileSync(GATE_SCRIPT, isolatedScriptPath);
        fs.copyFileSync(RELEASE_WORKFLOW_PATH, isolatedWorkflowPath);
        fs.copyFileSync(PACKAGE_JSON_PATH, path.join(isolatedRoot, 'package.json'));

        const fixture = createValidArtifactFixture(isolatedRoot);

        const isolatedOk = cp.spawnSync(
            process.execPath,
            [
                isolatedScriptPath,
                '--mode', 'gate',
                '--workflow', isolatedWorkflowPath,
                '--artifact-dir', isolatedRoot,
                '--expected-commit', fixture.commit,
                '--job', 'build-and-validate=success'
            ],
            {
                cwd: isolatedRoot,
                encoding: 'utf8',
                env: { ...process.env, GITHUB_SHA: '' }
            }
        );
        assert.strictEqual(isolatedOk.status, 0, `Isolated gate failed: ${isolatedOk.stderr}`);
        assert.match(isolatedOk.stdout, /\[Release Gate\] READY \(gate mode\)/);

        const isolatedSkipped = cp.spawnSync(
            process.execPath,
            [
                isolatedScriptPath,
                '--mode', 'gate',
                '--workflow', isolatedWorkflowPath,
                '--artifact-dir', isolatedRoot,
                '--expected-commit', fixture.commit,
                '--job', 'build-and-validate=skipped'
            ],
            {
                cwd: isolatedRoot,
                encoding: 'utf8',
                env: { ...process.env, GITHUB_SHA: '' }
            }
        );
        assert.strictEqual(isolatedSkipped.status, 1, 'Isolated gate must still reject skipped required jobs');
        assert.match(isolatedSkipped.stderr, /\[SKIPPED_REQUIRED_JOB\]/);
    });

    test('Python BDD matrix release gate: enforces SHA-bound matrix attestations, rejects failed/skipped matrix, SHA drift, missing legs, and workflow bypasses', () => {
        const artifactDir = makeTempDir('gpt-release-gate-matrix-art-');
        const matrixDir = makeTempDir('gpt-release-gate-matrix-reports-');
        const fixture = createValidArtifactFixture(artifactDir);

        // Add matching smoke-test-report.json bound to the exact candidate VSIX + commit
        const smokeReport = {
            status: 'passed',
            version: fixture.version,
            vsixName: fixture.vsixName,
            sha256: fixture.sha256,
            commit: fixture.commit
        };
        fs.writeFileSync(path.join(artifactDir, 'smoke-test-report.json'), JSON.stringify(smokeReport, null, 2), 'utf8');

        // Record all 4 required Behave + pytest-bdd matrix legs using CLI --mode record-matrix
        for (const leg of gateModule.REQUIRED_PYTHON_BDD_MATRIX_LEGS) {
            const outPath = path.join(matrixDir, gateModule.getMatrixReportFilename(leg.os, leg.tier));
            const recCli = runGateCli([
                '--mode', 'record-matrix',
                '--out', outPath,
                '--expected-commit', fixture.commit,
                '--matrix-os', leg.os,
                '--matrix-tier', leg.tier,
                '--python-version', leg.python
            ]);
            assert.strictEqual(recCli.status, 0, `record-matrix CLI failed for ${leg.os}/${leg.tier}: ${recCli.stderr}`);
        }

        // 1. Positive case: both build-and-validate + python-bdd-matrix succeed with matching SHA attestations and smoke report
        const fullGateCli = runGateCli([
            '--mode', 'gate',
            '--workflow', RELEASE_WORKFLOW_PATH,
            '--artifact-dir', artifactDir,
            '--matrix-reports-dir', matrixDir,
            '--require-matrix-reports',
            '--require-smoke-report',
            '--expected-version', fixture.version,
            '--expected-commit', fixture.commit,
            '--job', 'build-and-validate=success',
            '--job', 'python-bdd-matrix=success'
        ]);
        assert.strictEqual(fullGateCli.status, 0, `Expected full Python BDD release gate to pass: ${fullGateCli.stderr}`);
        assert.match(fullGateCli.stdout, /\[Release Gate\] READY \(gate mode\)/);

        // 2. Negative: failed or skipped python-bdd-matrix job blocks publication
        const skippedMatrix = gateModule.evaluateReleaseQualityGate({
            mode: 'gate',
            workflowPath: RELEASE_WORKFLOW_PATH,
            artifactDir,
            matrixReportsDir: matrixDir,
            requireMatrixReports: true,
            requireSmokeReport: true,
            expectedVersion: fixture.version,
            expectedCommit: fixture.commit,
            requiredJobs: ['build-and-validate', 'python-bdd-matrix'],
            jobResults: { 'build-and-validate': 'success', 'python-bdd-matrix': 'skipped' }
        });
        assert.strictEqual(skippedMatrix.ready, false);
        assert.ok(
            skippedMatrix.violations.some((v: GateViolation) => v.code === 'SKIPPED_REQUIRED_JOB' && v.job === 'python-bdd-matrix')
        );

        const failedMatrix = gateModule.evaluateReleaseQualityGate({
            mode: 'gate',
            workflowPath: RELEASE_WORKFLOW_PATH,
            artifactDir,
            matrixReportsDir: matrixDir,
            requireMatrixReports: true,
            requireSmokeReport: true,
            expectedVersion: fixture.version,
            expectedCommit: fixture.commit,
            requiredJobs: ['build-and-validate', 'python-bdd-matrix'],
            jobResults: { 'build-and-validate': 'success', 'python-bdd-matrix': 'failure' }
        });
        assert.strictEqual(failedMatrix.ready, false);
        assert.ok(
            failedMatrix.violations.some((v: GateViolation) => v.code === 'FAILED_JOB' && v.job === 'python-bdd-matrix')
        );

        // 3. Negative: mismatched commit SHA in provenance, smoke report, or matrix attestation blocks gate
        const differentSha = 'fedcba9876543210fedcba9876543210fedcba98';
        const shaDrift = gateModule.evaluateReleaseQualityGate({
            mode: 'gate',
            workflowPath: RELEASE_WORKFLOW_PATH,
            artifactDir,
            matrixReportsDir: matrixDir,
            requireMatrixReports: true,
            requireSmokeReport: true,
            expectedVersion: fixture.version,
            expectedCommit: differentSha,
            requiredJobs: ['build-and-validate', 'python-bdd-matrix'],
            jobResults: { 'build-and-validate': 'success', 'python-bdd-matrix': 'success' }
        });
        assert.strictEqual(shaDrift.ready, false);
        assert.ok(shaDrift.violations.some((v: GateViolation) => v.code === 'COMMIT_MISMATCH'));
        assert.ok(shaDrift.violations.some((v: GateViolation) => v.code === 'MATRIX_COMMIT_MISMATCH'));

        // 4. Negative: tampering one matrix leg (wrong commit + missing pytest-bdd framework) and omitting another leg
        const tamperedMatrixDir = makeTempDir('gpt-release-gate-matrix-tampered-');
        for (const leg of gateModule.REQUIRED_PYTHON_BDD_MATRIX_LEGS) {
            if (leg.os === 'windows-latest' && leg.tier === 'minimum') {
                continue; // Missing mandatory Windows minimum leg
            }
            const outPath = path.join(tamperedMatrixDir, gateModule.getMatrixReportFilename(leg.os, leg.tier));
            const payload = gateModule.recordMatrixAttestation({
                outPath,
                commit: leg.os === 'ubuntu-latest' && leg.tier === 'minimum' ? differentSha : fixture.commit,
                matrixOs: leg.os,
                matrixTier: leg.tier,
                pythonVersion: leg.python,
                frameworks: leg.os === 'ubuntu-latest' && leg.tier === 'current' ? ['behave'] : ['behave', 'pytest-bdd']
            });
            assert.strictEqual(payload.status, 'passed');
        }
        const tamperedRes = gateModule.verifyMatrixReports(tamperedMatrixDir, { expectedCommit: fixture.commit });
        assert.strictEqual(tamperedRes.passed, false);
        assert.ok(tamperedRes.violations.some((v: GateViolation) => v.code === 'MISSING_MATRIX_REPORT' && v.artifact === 'matrix-report-windows-latest-minimum.json'));
        assert.ok(tamperedRes.violations.some((v: GateViolation) => v.code === 'MATRIX_COMMIT_MISMATCH' && v.artifact === 'matrix-report-ubuntu-latest-minimum.json'));
        assert.ok(tamperedRes.violations.some((v: GateViolation) => v.code === 'MATRIX_MISSING_FRAMEWORK' && v.artifact === 'matrix-report-ubuntu-latest-current.json'));

        // 5. Anti-bypass workflow policy: dropping python-bdd-matrix dependency or --require-matrix-reports fails policy audit
        const liveWorkflow = fs.readFileSync(RELEASE_WORKFLOW_PATH, 'utf8');
        const missingMatrixNeeds = liveWorkflow
            .replace(/      - python-bdd-matrix\r?\n/g, '')
            .replace(/            --require-matrix-reports \\\r?\n/, '');
        const bypassAudit = gateModule.auditReleaseWorkflowGate(missingMatrixNeeds);
        assert.strictEqual(bypassAudit.passed, false);
        assert.ok(bypassAudit.violations.some((v: GateViolation) => v.code === 'GATE_MISSING_MATRIX_DEPENDENCY'));
        assert.ok(bypassAudit.violations.some((v: GateViolation) => v.code === 'PUBLISH_MISSING_MATRIX_DEPENDENCY'));
        assert.ok(bypassAudit.violations.some((v: GateViolation) => v.code === 'MISSING_MATRIX_REPORTS_REQUIREMENT'));
    });

    test('Release tag provenance distinguishes confirmed absence from failed Git/gh lookups, dereferences annotated tags, blocks TOCTOU drift, and preserves dry-run safety', () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const publishVerifier = require('../../../scripts/verify-publish-artifact.js');
        const candidateScriptPath = path.join(REPO_ROOT, 'scripts', 'verify-release-candidate.js');
        const candidateSrc = fs.readFileSync(candidateScriptPath, 'utf8');

        // 1. Candidate script must NOT swallow git ls-remote lookup failures as tag absence
        assert.strictEqual(
            candidateSrc.includes('Assuming it does not exist'),
            false,
            'verify-release-candidate.js must never assume tag absence when git ls-remote fails'
        );

        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const candidateVerifier = require('../../../scripts/verify-release-candidate.js');
        assert.strictEqual(
            typeof candidateVerifier.verifyRemoteTagProvenance,
            'function',
            'verify-release-candidate.js must export verifyRemoteTagProvenance'
        );

        const expectedCommit = '1111111111111111111111111111111111111111';
        const otherCommit = '9999999999999999999999999999999999999999';
        const tagObjSha = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
        const tag = 'v9.9.9-test';

        // 2. Build-time Git double tests (verifyRemoteTagProvenance)
        // 2a. Confirmed absence (git ls-remote --exit-code returns exit 2 with empty stderr/stdout)
        const gitAbsent = candidateVerifier.verifyRemoteTagProvenance({
            tag,
            commitSha: expectedCommit,
            execFileSyncFn: () => {
                throw Object.assign(new Error('Command failed with exit code 2'), {
                    status: 2,
                    stdout: '',
                    stderr: ''
                });
            }
        });
        assert.strictEqual(gitAbsent.status, 'absent');

        // 2b. Transient network / auth error (exit 128) must FAIL CLOSED, never assume absence
        assert.throws(
            () =>
                candidateVerifier.verifyRemoteTagProvenance({
                    tag,
                    commitSha: expectedCommit,
                    execFileSyncFn: () => {
                        throw Object.assign(new Error('fatal: unable to access'), {
                            status: 128,
                            stdout: '',
                            stderr: 'fatal: unable to access https://github.example/repo.git: Could not resolve host'
                        });
                    }
                }),
            /Refusing to assume the tag is absent|Failed to query remote tag/i
        );

        // 2c. Lightweight tag matching expected commit
        const gitLightweightOk = candidateVerifier.verifyRemoteTagProvenance({
            tag,
            commitSha: expectedCommit,
            execFileSyncFn: () => `${expectedCommit}\trefs/tags/${tag}\n`
        });
        assert.strictEqual(gitLightweightOk.status, 'matches');
        assert.strictEqual(gitLightweightOk.isAnnotated, false);

        // 2d. Annotated tag dereferenced via ^{} matching expected commit
        const gitAnnotatedOk = candidateVerifier.verifyRemoteTagProvenance({
            tag,
            commitSha: expectedCommit,
            execFileSyncFn: () =>
                `${tagObjSha}\trefs/tags/${tag}\n${expectedCommit}\trefs/tags/${tag}^{}\n`
        });
        assert.strictEqual(gitAnnotatedOk.status, 'matches');
        assert.strictEqual(gitAnnotatedOk.isAnnotated, true);

        // 2e. Mismatched commit (both lightweight and annotated) must fail closed with retry guidance
        assert.throws(
            () =>
                candidateVerifier.verifyRemoteTagProvenance({
                    tag,
                    commitSha: expectedCommit,
                    execFileSyncFn: () =>
                        `${tagObjSha}\trefs/tags/${tag}\n${otherCommit}\trefs/tags/${tag}^{}\n`
                }),
            /Tag Provenance Mismatch/i
        );

        // 3. Publish-time gh double tests (verifyPublishArtifact, ensureReleaseTag, ensureGitHubRelease, uploadReleaseAsset)
        assert.strictEqual(typeof publishVerifier.verifyRemoteTagTarget, 'function');
        assert.strictEqual(typeof publishVerifier.ensureReleaseTag, 'function');
        assert.strictEqual(typeof publishVerifier.ensureGitHubRelease, 'function');
        assert.strictEqual(typeof publishVerifier.uploadReleaseAsset, 'function');

        const artifactDir = makeTempDir('gpt-rel01-publish-');
        const fixture = createValidArtifactFixture(artifactDir, {
            version: '9.9.9-test',
            commit: expectedCommit
        });
        const baseEnv: NodeJS.ProcessEnv = {
            GITHUB_SHA: expectedCommit,
            GITHUB_REPOSITORY: 'fake-owner/fake-repo',
            GH_TOKEN: 'fake-token-never-sent'
        };

        // 3a. Failed gh tag lookup (HTTP 503) blocks verifyPublishArtifact AND blocks publish operations
        {
            const mutatingCalls: string[] = [];
            const fakeGh503 = (_cmd: string, args: string[]) => {
                if (args.includes('--method') || (args[0] === 'release' && (args[1] === 'create' || args[1] === 'upload'))) {
                    mutatingCalls.push(args.join(' '));
                }
                throw Object.assign(new Error('HTTP 503 Service Unavailable'), {
                    stderr: 'gh: Service Unavailable (HTTP 503)'
                });
            };
            assert.throws(
                () =>
                    publishVerifier.verifyPublishArtifact({
                        workspaceRoot: artifactDir,
                        env: baseEnv,
                        execFileSyncFn: fakeGh503
                    }),
                /503|Failed to query remote tag/i
            );
            assert.throws(
                () =>
                    publishVerifier.ensureReleaseTag({
                        workspaceRoot: artifactDir,
                        env: baseEnv,
                        execFileSyncFn: fakeGh503
                    }),
                /503|Failed to query remote tag/i
            );
            assert.strictEqual(mutatingCalls.length, 0, 'Transient tag lookup error must never perform mutating gh calls');
        }

        // 3b. Annotated tag dereference succeeds when underlying commit matches, fails when different
        {
            const resolvedOk = publishVerifier.verifyRemoteTagTarget({
                repository: 'fake-owner/fake-repo',
                tag: `v${fixture.version}`,
                expectedCommit,
                execFileSyncFn: (_cmd: string, args: string[]) => {
                    const endpoint = args[1];
                    if (endpoint.endsWith(`/git/ref/tags/v${fixture.version}`)) {
                        return JSON.stringify({ object: { type: 'tag', sha: tagObjSha } });
                    }
                    if (endpoint.endsWith(`/git/tags/${tagObjSha}`)) {
                        return JSON.stringify({ object: { type: 'commit', sha: expectedCommit } });
                    }
                    throw new Error(`Unexpected gh call: ${args.join(' ')}`);
                }
            });
            assert.strictEqual(resolvedOk.status, 'matches');
            assert.strictEqual(resolvedOk.isAnnotated, true);
            assert.strictEqual(resolvedOk.resolvedCommitSha, expectedCommit);

            assert.throws(
                () =>
                    publishVerifier.verifyRemoteTagTarget({
                        repository: 'fake-owner/fake-repo',
                        tag: `v${fixture.version}`,
                        expectedCommit,
                        execFileSyncFn: (_cmd: string, args: string[]) => {
                            const endpoint = args[1];
                            if (endpoint.endsWith(`/git/ref/tags/v${fixture.version}`)) {
                                return JSON.stringify({ object: { type: 'tag', sha: tagObjSha } });
                            }
                            if (endpoint.endsWith(`/git/tags/${tagObjSha}`)) {
                                return JSON.stringify({ object: { type: 'commit', sha: otherCommit } });
                            }
                            throw new Error(`Unexpected gh call: ${args.join(' ')}`);
                        }
                    }),
                /Tag Provenance Mismatch/i
            );
        }

        // 3c. TOCTOU: tag absent during build, then mutated to a different commit before publish -> blocks release & upload
        {
            let remoteTagSha: string | null = null;
            const mutatingCalls: string[] = [];

            // Build-time check sees confirmed absence
            const buildRes = candidateVerifier.verifyRemoteTagProvenance({
                tag: `v${fixture.version}`,
                commitSha: expectedCommit,
                execFileSyncFn: () => {
                    if (!remoteTagSha) {
                        throw Object.assign(new Error('exit 2'), { status: 2, stdout: '', stderr: '' });
                    }
                    return `${remoteTagSha}\trefs/tags/v${fixture.version}\n`;
                }
            });
            assert.strictEqual(buildRes.status, 'absent');

            // Tag changes on remote before publish runs
            remoteTagSha = otherCommit;

            const ghToctou = (_cmd: string, args: string[]) => {
                if (args[0] === 'api' && args[1].includes('/git/ref/tags/')) {
                    return JSON.stringify({ object: { type: 'commit', sha: remoteTagSha } });
                }
                if (args.includes('--method') || (args[0] === 'release' && (args[1] === 'create' || args[1] === 'upload'))) {
                    mutatingCalls.push(args.join(' '));
                }
                throw Object.assign(new Error('HTTP 404 Not Found'), { stderr: 'HTTP 404 Not Found' });
            };

            assert.throws(
                () => publishVerifier.ensureReleaseTag({ workspaceRoot: artifactDir, env: baseEnv, execFileSyncFn: ghToctou }),
                /Tag Provenance Mismatch/i
            );
            assert.throws(
                () => publishVerifier.ensureGitHubRelease({ workspaceRoot: artifactDir, env: baseEnv, execFileSyncFn: ghToctou }),
                /Tag Provenance Mismatch/i
            );
            assert.throws(
                () => publishVerifier.uploadReleaseAsset({ workspaceRoot: artifactDir, env: baseEnv, execFileSyncFn: ghToctou }),
                /Tag Provenance Mismatch/i
            );
            assert.strictEqual(mutatingCalls.length, 0, 'TOCTOU tag mismatch must never create a tag, create a release, or upload VSIX');
        }

        // 3d. Dry-run executes validation with zero external mutating calls even when tag/release are absent
        {
            const mutatingCalls: string[] = [];
            const ghAbsentAll = (_cmd: string, args: string[]) => {
                if (args.includes('--method') || (args[0] === 'release' && (args[1] === 'create' || args[1] === 'upload'))) {
                    mutatingCalls.push(args.join(' '));
                    return '';
                }
                throw Object.assign(new Error('HTTP 404 Not Found'), { stderr: 'HTTP 404 Not Found' });
            };

            const dryTag = publishVerifier.ensureReleaseTag({
                workspaceRoot: artifactDir,
                env: baseEnv,
                dryRun: true,
                execFileSyncFn: ghAbsentAll
            });
            assert.strictEqual(dryTag.dryRun, true);
            assert.strictEqual(dryTag.created, false);
            assert.strictEqual(mutatingCalls.length, 0, 'Dry-run must produce zero external mutating calls');
        }

        // 3e. Live flow with confirmed 404 creates tag once, then verifies tag match before creating release and uploading VSIX
        {
            let remoteTagSha: string | null = null;
            let releaseExists = false;
            const uploadedAssets: string[] = [];
            const fakeGhStateful = (_cmd: string, args: string[]) => {
                if (args[0] === 'api' && args[1] === '--method' && args[2] === 'POST') {
                    const shaArg = args.find(a => a.startsWith('sha='));
                    remoteTagSha = shaArg ? shaArg.slice(4) : null;
                    return JSON.stringify({ ref: `refs/tags/v${fixture.version}`, object: { type: 'commit', sha: remoteTagSha } });
                }
                if (args[0] === 'api' && args[1].includes('/git/ref/tags/')) {
                    if (!remoteTagSha) {
                        throw Object.assign(new Error('HTTP 404 Not Found'), { stderr: 'HTTP 404 Not Found' });
                    }
                    return JSON.stringify({ object: { type: 'commit', sha: remoteTagSha } });
                }
                if (args[0] === 'release' && args[1] === 'view') {
                    if (!releaseExists) {
                        throw Object.assign(new Error('release not found'), { stderr: 'release not found' });
                    }
                    return JSON.stringify({ tagName: `v${fixture.version}`, assets: [] });
                }
                if (args[0] === 'release' && args[1] === 'create') {
                    releaseExists = true;
                    return 'https://github.example/releases/v9.9.9-test';
                }
                if (args[0] === 'release' && args[1] === 'upload') {
                    uploadedAssets.push(args[3]);
                    return '';
                }
                throw new Error(`Unexpected gh invocation: ${args.join(' ')}`);
            };

            const tagRes = publishVerifier.ensureReleaseTag({
                workspaceRoot: artifactDir,
                env: baseEnv,
                execFileSyncFn: fakeGhStateful
            });
            assert.strictEqual(tagRes.created, true);
            assert.strictEqual(remoteTagSha, expectedCommit);

            const relRes = publishVerifier.ensureGitHubRelease({
                workspaceRoot: artifactDir,
                env: baseEnv,
                execFileSyncFn: fakeGhStateful
            });
            assert.strictEqual(relRes.created, true);

            const upRes = publishVerifier.uploadReleaseAsset({
                workspaceRoot: artifactDir,
                env: baseEnv,
                execFileSyncFn: fakeGhStateful
            });
            assert.strictEqual(upRes.uploaded, true);
            assert.strictEqual(uploadedAssets.length, 1);
        }

        // 4. release.yml must invoke tag-verified publish modes instead of blindly accepting any existing tag
        const releaseWorkflow = fs.readFileSync(RELEASE_WORKFLOW_PATH, 'utf8');
        assert.strictEqual(
            releaseWorkflow.includes('echo "Tag $TAG already exists."'),
            false,
            'release.yml must not blindly accept an existing tag without commit SHA comparison'
        );
        assert.ok(releaseWorkflow.includes('--mode ensure-tag'));
        assert.ok(releaseWorkflow.includes('--mode ensure-release'));
    });
});
