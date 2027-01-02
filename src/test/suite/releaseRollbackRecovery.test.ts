import * as assert from 'assert';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const recoveryModule = require('../../../scripts/verify-release-recovery.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const rcSmokeModule = require('../../../scripts/smoke-test-release-candidate.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const reproModule = require('../../../scripts/verify-reproducible-build.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const RECOVERY_SCRIPT = path.join(REPO_ROOT, 'scripts', 'verify-release-recovery.js');
const RUNBOOK_PATH = path.join(REPO_ROOT, 'docs', 'release_recovery.md');

interface RecoveryViolation {
    code: string;
    message: string;
    section?: string;
}

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) !== 0 ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[i] = c >>> 0;
    }
    return table;
})();

function crc32(buf: Buffer): number {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
}

function writeStoredZip(entries: Array<{ name: string; payload: Buffer }>, outPath: string): void {
    const localChunks: Buffer[] = [];
    const centralChunks: Buffer[] = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8');
        const data = entry.payload;
        const checksum = crc32(data);

        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0);
        localHeader.writeUInt16LE(20, 4);
        localHeader.writeUInt16LE(0, 6);
        localHeader.writeUInt16LE(0, 8); // STORE
        localHeader.writeUInt16LE(0, 10);
        localHeader.writeUInt16LE(0, 12);
        localHeader.writeUInt32LE(checksum, 14);
        localHeader.writeUInt32LE(data.length, 18);
        localHeader.writeUInt32LE(data.length, 22);
        localHeader.writeUInt16LE(nameBuf.length, 26);
        localHeader.writeUInt16LE(0, 28);

        localChunks.push(localHeader, nameBuf, data);

        const centralHeader = Buffer.alloc(46);
        centralHeader.writeUInt32LE(0x02014b50, 0);
        centralHeader.writeUInt16LE(20, 4);
        centralHeader.writeUInt16LE(20, 6);
        centralHeader.writeUInt16LE(0, 8);
        centralHeader.writeUInt16LE(0, 10);
        centralHeader.writeUInt16LE(0, 12);
        centralHeader.writeUInt16LE(0, 14);
        centralHeader.writeUInt32LE(checksum, 16);
        centralHeader.writeUInt32LE(data.length, 20);
        centralHeader.writeUInt32LE(data.length, 24);
        centralHeader.writeUInt16LE(nameBuf.length, 28);
        centralHeader.writeUInt16LE(0, 30);
        centralHeader.writeUInt16LE(0, 32);
        centralHeader.writeUInt16LE(0, 34);
        centralHeader.writeUInt16LE(0, 36);
        centralHeader.writeUInt32LE(0, 38);
        centralHeader.writeUInt32LE(offset, 42);

        centralChunks.push(centralHeader, nameBuf);
        offset += localHeader.length + nameBuf.length + data.length;
    }

    const centralDir = Buffer.concat(centralChunks);
    const endRecord = Buffer.alloc(22);
    endRecord.writeUInt32LE(0x06054b50, 0);
    endRecord.writeUInt16LE(0, 4);
    endRecord.writeUInt16LE(0, 6);
    endRecord.writeUInt16LE(entries.length, 8);
    endRecord.writeUInt16LE(entries.length, 10);
    endRecord.writeUInt32LE(centralDir.length, 12);
    endRecord.writeUInt32LE(offset, 16);
    endRecord.writeUInt16LE(0, 20);

    fs.writeFileSync(outPath, Buffer.concat([...localChunks, centralDir, endRecord]));
}

function createRepackagedVersionVsix(sourceVsixPath: string, targetVersion: string, outVsixPath: string): void {
    const entries = reproModule.readZipEntries(sourceVsixPath) as Array<{ name: string; payload: Buffer }>;
    const updated = entries.map((entry) => {
        if (entry.name === 'extension/package.json') {
            const pkg = JSON.parse(entry.payload.toString('utf8'));
            pkg.version = targetVersion;
            return { name: entry.name, payload: Buffer.from(JSON.stringify(pkg, null, 2), 'utf8') };
        }
        if (entry.name === 'extension.vsixmanifest') {
            const xml = entry.payload
                .toString('utf8')
                .replace(/(<Identity\b[^>]*\bVersion=")[^"]+(")/, `$1${targetVersion}$2`);
            return { name: entry.name, payload: Buffer.from(xml, 'utf8') };
        }
        return entry;
    });
    writeStoredZip(updated, outVsixPath);
}

function sha256Buffer(content: Buffer | string): string {
    return crypto.createHash('sha256').update(content).digest('hex');
}

function snapshotDir(dirPath: string): Map<string, string> {
    const snap = new Map<string, string>();
    if (!fs.existsSync(dirPath)) {
        return snap;
    }
    for (const entry of fs.readdirSync(dirPath).sort()) {
        const full = path.join(dirPath, entry);
        if (fs.statSync(full).isFile()) {
            snap.set(entry, sha256Buffer(fs.readFileSync(full)));
        }
    }
    return snap;
}

function runRecoveryCli(args: string[]): cp.SpawnSyncReturns<string> {
    return cp.spawnSync(process.execPath, [RECOVERY_SCRIPT, ...args], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: { ...process.env }
    });
}

function createCandidateFixture(
    dirPath: string,
    overrides?: {
        version?: string;
        commit?: string;
        smokeStatus?: 'passed' | 'failed' | 'omit';
    }
): { version: string; commit: string; vsixName: string; sha256: string } {
    const version = overrides?.version ?? '1.9.0';
    const commit = overrides?.commit ?? '0123456789abcdef0123456789abcdef01234567';
    const vsixName = `gherkin-powertools-${version}.vsix`;
    const vsixBytes = Buffer.from(`PK\x03\x04fixture-${version}`);
    const sha256 = sha256Buffer(vsixBytes);

    const releaseNotes = `### Fixed\n- Candidate ${version}\n`;
    const releaseNotesSha256 = sha256Buffer(releaseNotes);
    fs.writeFileSync(path.join(dirPath, vsixName), vsixBytes);
    fs.writeFileSync(path.join(dirPath, 'release_notes.md'), releaseNotes, 'utf8');
    fs.writeFileSync(path.join(dirPath, 'checksums.txt'), `${sha256}  ${vsixName}\n`, 'utf8');
    fs.writeFileSync(
        path.join(dirPath, 'provenance.json'),
        JSON.stringify({ provenanceSchemaVersion: 2, version, tag: `v${version}`, vsixName, sha256, releaseNotesSha256, commit }, null, 2),
        'utf8'
    );

    if (overrides?.smokeStatus && overrides.smokeStatus !== 'omit') {
        fs.writeFileSync(
            path.join(dirPath, 'smoke-test-report.json'),
            JSON.stringify(
                {
                    schemaVersion: 1,
                    status: overrides.smokeStatus,
                    version,
                    tag: `v${version}`,
                    commit,
                    vsixName,
                    sha256,
                    checks: [
                        {
                            id: 'isolated-vsix-install',
                            passed: overrides.smokeStatus === 'passed',
                            detail: overrides.smokeStatus === 'passed' ? 'OK' : 'Smoke failure'
                        }
                    ]
                },
                null,
                2
            ),
            'utf8'
        );
    }

    return { version, commit, vsixName, sha256 };
}

suite('Release Rollback & Recovery Procedure Suite', function () {
    this.timeout(120000);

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

    test('Normal success case: runbook policy passes, v1.8.9 tag fallback exists, corrective patch plans cleanly, and isolated profile rollback drill downgrades while preserving settings', function () {
        this.timeout(120000);

        // 1. Live recovery runbook and CLI policy mode pass without mutating anything
        const runbookText = fs.readFileSync(RUNBOOK_PATH, 'utf8');
        const runbookAudit = recoveryModule.auditRecoveryRunbook(runbookText);
        assert.strictEqual(
            runbookAudit.passed,
            true,
            `Recovery runbook audit failed: ${JSON.stringify(runbookAudit.violations)}`
        );

        const policyCli = runRecoveryCli(['--mode', 'policy']);
        assert.strictEqual(policyCli.status, 0, `policy CLI failed: ${policyCli.stderr || policyCli.stdout}`);
        assert.match(policyCli.stdout, /\[release-recovery\] PASS/);

        // 2. Immutable Git tag fallback resolves cleanly to a 40-hex commit (verified in an isolated repo so shallow CI clones also pass)
        const tagRepoDir = makeTempDir('gpt-tag-fallback-repo-');
        const gitEnv = {
            ...process.env,
            GIT_AUTHOR_NAME: 'Release Test',
            GIT_AUTHOR_EMAIL: 'release-test@example.com',
            GIT_COMMITTER_NAME: 'Release Test',
            GIT_COMMITTER_EMAIL: 'release-test@example.com'
        };
        assert.strictEqual(cp.spawnSync('git', ['init'], { cwd: tagRepoDir, encoding: 'utf8' }).status, 0);
        fs.writeFileSync(path.join(tagRepoDir, 'package.json'), '{"version":"1.8.9"}\n', 'utf8');
        assert.strictEqual(cp.spawnSync('git', ['add', 'package.json'], { cwd: tagRepoDir, encoding: 'utf8' }).status, 0);
        assert.strictEqual(
            cp.spawnSync('git', ['commit', '-m', 'release v1.8.9'], { cwd: tagRepoDir, encoding: 'utf8', env: gitEnv }).status,
            0
        );
        assert.strictEqual(cp.spawnSync('git', ['tag', 'v1.8.9'], { cwd: tagRepoDir, encoding: 'utf8' }).status, 0);

        const tagFallback = recoveryModule.verifyGitTagFallback(tagRepoDir, 'v1.8.9');
        assert.strictEqual(tagFallback.passed, true, `Expected v1.8.9 fallback tag: ${JSON.stringify(tagFallback.violations)}`);
        assert.match(tagFallback.commit, /^[a-f0-9]{40}$/i);
        assert.ok(tagFallback.rebuildCommands.some((cmd: string) => cmd.includes('git worktree add')));

        // 3. Forward corrective patch planning succeeds (1.9.0 -> 1.9.1)
        const correctivePlan = recoveryModule.planCorrectiveRelease({
            brokenVersion: '1.9.0',
            proposedVersion: '1.9.1',
            repoRoot: REPO_ROOT
        });
        assert.strictEqual(correctivePlan.passed, true, `Corrective plan failed: ${JSON.stringify(correctivePlan.violations)}`);
        assert.strictEqual(correctivePlan.proposedTag, 'v1.9.1');

        // 4. Isolated VS Code profile rollback drill: install 1.9.0 -> seed settings.json -> rollback to verified 1.8.9 -> confirm @1.8.9 active & settings intact
        const drillDir = makeTempDir('gpt-recovery-drill-');
        const buildRes = rcSmokeModule.buildReleaseCandidate({
            repoRoot: REPO_ROOT,
            outDir: drillDir,
            allowDirty: true,
            skipBuild: true
        });
        assert.strictEqual(buildRes.passed, true, `Failed to build candidate VSIX for drill: ${JSON.stringify(buildRes.violations)}`);

        const prevVsixPath = path.join(drillDir, 'gherkin-powertools-1.8.9.vsix');
        createRepackagedVersionVsix(buildRes.vsixPath, '1.8.9', prevVsixPath);
        const prevSha256 = recoveryModule.computeFileSha256(prevVsixPath);

        const rollbackCheck = recoveryModule.verifyRollbackArtifact(prevVsixPath, {
            expectedVersion: '1.8.9',
            expectedSha256: prevSha256,
            brokenVersion: '1.9.0'
        });
        assert.strictEqual(rollbackCheck.passed, true, `Rollback artifact verification failed: ${JSON.stringify(rollbackCheck.violations)}`);

        const drillRes = recoveryModule.executeIsolatedRollbackDrill(buildRes.vsixPath, prevVsixPath, {
            repoRoot: REPO_ROOT,
            brokenVersion: buildRes.provenance.version,
            expectedRollbackVersion: '1.8.9',
            expectedRollbackSha256: prevSha256
        });
        assert.strictEqual(drillRes.passed, true, `Isolated rollback drill failed: ${JSON.stringify(drillRes.violations)}`);
        assert.strictEqual(drillRes.installedVersion, '1.8.9');
        assert.strictEqual(drillRes.settingsPreserved, true);

        // 5. Full isolated upgrade-and-rollback round-trip (1.8.9 -> current candidate -> 1.8.9) preserves Behave + pytest-bdd settings
        const roundTripRes = recoveryModule.executeIsolatedUpgradeAndRollbackDrill(prevVsixPath, buildRes.vsixPath, {
            repoRoot: REPO_ROOT,
            expectedPreviousVersion: '1.8.9',
            expectedPreviousSha256: prevSha256,
            expectedCandidateVersion: buildRes.provenance.version,
            expectedCandidateSha256: buildRes.provenance.sha256,
            seedSettings: {
                'gherkinPowerTools.profile': 'team',
                'gherkinPowerTools.indentation.steps': 2,
                'gherkinPowerTools.behave.stepGlobs': ['features/steps/**/*.py'],
                'gherkinPowerTools.framework': 'auto',
                'gherkinPowerTools.pytest.additionalArguments': ['-v']
            }
        });
        assert.strictEqual(roundTripRes.passed, true, `Isolated upgrade/rollback round-trip failed: ${JSON.stringify(roundTripRes.violations)}`);
        assert.strictEqual(roundTripRes.previousInstalledVersion, '1.8.9');
        assert.strictEqual(roundTripRes.upgradedVersion, buildRes.provenance.version);
        assert.strictEqual(roundTripRes.rolledBackVersion, '1.8.9');
        assert.strictEqual(roundTripRes.settingsPreservedAfterUpgrade, true);
        assert.strictEqual(roundTripRes.settingsPreservedAfterRollback, true);
    });

    test('Bad candidate: blocks publish on failed smoke test, stale commit, or failed upstream job without mutating candidate artifacts', () => {
        // 1. Failed smoke test
        const badSmokeDir = makeTempDir('gpt-bad-candidate-smoke-');
        const f1 = createCandidateFixture(badSmokeDir, { smokeStatus: 'failed' });
        const snap1Before = snapshotDir(badSmokeDir);

        const stop1 = recoveryModule.evaluateBadCandidateStopPublish(badSmokeDir, {
            expectedVersion: f1.version,
            expectedCommit: f1.commit,
            jobResults: { 'build-and-validate': 'success' }
        });
        assert.strictEqual(stop1.publishBlocked, true);
        assert.strictEqual(stop1.stopPublishRequired, true);
        assert.ok(stop1.violations.some((v: RecoveryViolation) => v.code === 'SMOKE_TEST_FAILED'));
        assert.ok(stop1.actions.some((a: string) => a.includes('gh run cancel')));
        assert.deepStrictEqual([...snapshotDir(badSmokeDir).entries()], [...snap1Before.entries()]);

        // 2. Failed upstream build job even with passing smoke report
        const failedJobDir = makeTempDir('gpt-bad-candidate-job-');
        const f2 = createCandidateFixture(failedJobDir, { smokeStatus: 'passed' });
        const snap2Before = snapshotDir(failedJobDir);

        const stop2 = recoveryModule.evaluateBadCandidateStopPublish(failedJobDir, {
            expectedVersion: f2.version,
            expectedCommit: f2.commit,
            jobResults: { 'build-and-validate': 'failure' }
        });
        assert.strictEqual(stop2.publishBlocked, true);
        assert.ok(stop2.violations.some((v: RecoveryViolation) => v.code === 'FAILED_JOB'));
        assert.deepStrictEqual([...snapshotDir(failedJobDir).entries()], [...snap2Before.entries()]);

        // 3. Stale commit SHA
        const staleDir = makeTempDir('gpt-bad-candidate-stale-');
        const f3 = createCandidateFixture(staleDir, { smokeStatus: 'passed' });
        const stop3 = recoveryModule.evaluateBadCandidateStopPublish(staleDir, {
            expectedVersion: f3.version,
            expectedCommit: 'ffffffffffffffffffffffffffffffffffffffff',
            jobResults: { 'build-and-validate': 'success' }
        });
        assert.strictEqual(stop3.publishBlocked, true);
        assert.ok(stop3.violations.some((v: RecoveryViolation) => v.code === 'STALE_COMMIT' || v.code === 'COMMIT_MISMATCH'));

        // 4. Skipped mandatory python-bdd-matrix job blocks publish cleanly
        const stop4 = recoveryModule.evaluateBadCandidateStopPublish(failedJobDir, {
            expectedVersion: f2.version,
            expectedCommit: f2.commit,
            requiredJobs: ['build-and-validate', 'python-bdd-matrix'],
            jobResults: { 'build-and-validate': 'success', 'python-bdd-matrix': 'skipped' }
        });
        assert.strictEqual(stop4.publishBlocked, true);
        assert.strictEqual(stop4.stopPublishRequired, true);
        assert.ok(stop4.violations.length > 0);

        // 5. Matrix report enforcement: missing matrix reports block publish, while complete SHA-bound matrix attestations pass
        const matrixDir = makeTempDir('gpt-matrix-reports-');
        const stopMissingMatrix = recoveryModule.evaluateBadCandidateStopPublish(failedJobDir, {
            expectedVersion: f2.version,
            expectedCommit: f2.commit,
            requiredJobs: ['build-and-validate', 'python-bdd-matrix'],
            jobResults: { 'build-and-validate': 'success', 'python-bdd-matrix': 'success' },
            requireMatrixReports: true,
            matrixReportsDir: matrixDir
        });
        assert.strictEqual(stopMissingMatrix.publishBlocked, true);
        assert.ok(
            stopMissingMatrix.violations.some((v: RecoveryViolation) => v.code === 'MISSING_MATRIX_REPORT'),
            `Expected MISSING_MATRIX_REPORT, got: ${JSON.stringify(stopMissingMatrix.violations)}`
        );

        const releaseGateModule = require(path.join(REPO_ROOT, 'scripts', 'release-quality-gate.js'));
        for (const leg of releaseGateModule.REQUIRED_PYTHON_BDD_MATRIX_LEGS) {
            releaseGateModule.recordMatrixAttestation({
                outPath: path.join(matrixDir, releaseGateModule.getMatrixReportFilename(leg.os, leg.tier)),
                commit: f2.commit,
                matrixOs: leg.os,
                matrixTier: leg.tier,
                pythonVersion: leg.python
            });
        }
        const passWithMatrix = recoveryModule.evaluateBadCandidateStopPublish(failedJobDir, {
            expectedVersion: f2.version,
            expectedCommit: f2.commit,
            requiredJobs: ['build-and-validate', 'python-bdd-matrix'],
            jobResults: { 'build-and-validate': 'success', 'python-bdd-matrix': 'success' },
            requireMatrixReports: true,
            matrixReportsDir: matrixDir
        });
        assert.strictEqual(
            passWithMatrix.publishBlocked,
            false,
            `Expected valid SHA-bound matrix reports to unblock publish, got violations: ${JSON.stringify(passWithMatrix.violations)}`
        );
        assert.strictEqual(passWithMatrix.gateReady, true);
        assert.strictEqual(passWithMatrix.smokePassed, true);
    });

    test('Post-release regression: rejects non-older rollback targets and blocks tag reuse or non-forward corrective releases', () => {
        const dir = makeTempDir('gpt-post-release-reg-');
        const sameVersionVsix = path.join(dir, 'gherkin-powertools-1.9.0.vsix');
        writeStoredZip(
            [
                {
                    name: 'extension/package.json',
                    payload: Buffer.from(
                        JSON.stringify({ name: 'vscode-gherkin-powertools', publisher: 'carloscamara', version: '1.9.0' }),
                        'utf8'
                    )
                }
            ],
            sameVersionVsix
        );

        // 1. Attempting to "rollback" to the same broken version (1.9.0) is rejected
        const sameVerCheck = recoveryModule.verifyRollbackArtifact(sameVersionVsix, {
            brokenVersion: '1.9.0'
        });
        assert.strictEqual(sameVerCheck.passed, false);
        assert.ok(
            sameVerCheck.violations.some((v: RecoveryViolation) => v.code === 'INVALID_ROLLBACK_VERSION'),
            `Expected INVALID_ROLLBACK_VERSION, got: ${JSON.stringify(sameVerCheck.violations)}`
        );

        // 2. Attempting to reuse broken version 1.9.0 as corrective release is rejected
        const reusePlan = recoveryModule.planCorrectiveRelease({
            brokenVersion: '1.9.0',
            proposedVersion: '1.9.0',
            existingTags: ['v1.8.9', 'v1.9.0']
        });
        assert.strictEqual(reusePlan.passed, false);
        assert.ok(reusePlan.violations.some((v: RecoveryViolation) => v.code === 'INVALID_CORRECTIVE_VERSION'));
        assert.ok(reusePlan.violations.some((v: RecoveryViolation) => v.code === 'TAG_ALREADY_EXISTS'));

        // 3. CLI rejects reusing version tag cleanly with exit 1
        const badPlanCli = runRecoveryCli([
            '--mode', 'plan-corrective',
            '--broken-version', '1.9.0',
            '--proposed-version', '1.9.0'
        ]);
        assert.strictEqual(badPlanCli.status, 1);
        assert.match(badPlanCli.stderr, /\[INVALID_CORRECTIVE_VERSION\]/);
    });

    test('Unavailable old artifact & failure paths: rejects missing, zero-byte, corrupted, or hash-mismatched VSIX, missing tag, and incomplete runbook cleanly', () => {
        const dir = makeTempDir('gpt-unavailable-old-');

        // 1. Missing rollback VSIX
        const missingVsix = path.join(dir, 'missing-1.8.9.vsix');
        const missingRes = recoveryModule.verifyRollbackArtifact(missingVsix, {
            expectedVersion: '1.8.9',
            brokenVersion: '1.9.0'
        });
        assert.strictEqual(missingRes.passed, false);
        assert.ok(missingRes.violations.some((v: RecoveryViolation) => v.code === 'UNAVAILABLE_ROLLBACK_ARTIFACT'));
        assert.strictEqual(fs.existsSync(missingVsix), false);

        // 2. Zero-byte rollback VSIX
        const emptyVsix = path.join(dir, 'empty-1.8.9.vsix');
        fs.writeFileSync(emptyVsix, Buffer.alloc(0));
        const emptyRes = recoveryModule.verifyRollbackArtifact(emptyVsix, { expectedVersion: '1.8.9' });
        assert.strictEqual(emptyRes.passed, false);
        assert.ok(emptyRes.violations.some((v: RecoveryViolation) => v.code === 'UNAVAILABLE_ROLLBACK_ARTIFACT'));

        // 3. Corrupted non-ZIP rollback VSIX
        const corruptVsix = path.join(dir, 'corrupt-1.8.9.vsix');
        fs.writeFileSync(corruptVsix, 'NOT_A_VALID_ZIP_FILE', 'utf8');
        const corruptRes = recoveryModule.verifyRollbackArtifact(corruptVsix, { expectedVersion: '1.8.9' });
        assert.strictEqual(corruptRes.passed, false);
        assert.ok(corruptRes.violations.some((v: RecoveryViolation) => v.code === 'CORRUPT_ROLLBACK_ARTIFACT'));

        const corruptRoundTrip = recoveryModule.executeIsolatedUpgradeAndRollbackDrill(corruptVsix, corruptVsix, {
            repoRoot: REPO_ROOT,
            expectedPreviousVersion: '1.8.9',
            expectedCandidateVersion: '1.9.0'
        });
        assert.strictEqual(corruptRoundTrip.passed, false);
        assert.ok(corruptRoundTrip.violations.some((v: RecoveryViolation) => v.code === 'CORRUPT_ROLLBACK_ARTIFACT'));

        // 4. SHA-256 hash mismatch blocks isolated drill before touching any VS Code profile
        const validZip = path.join(dir, 'hash-mismatch-1.8.9.vsix');
        writeStoredZip(
            [
                {
                    name: 'extension/package.json',
                    payload: Buffer.from(
                        JSON.stringify({ name: 'vscode-gherkin-powertools', publisher: 'carloscamara', version: '1.8.9' }),
                        'utf8'
                    )
                }
            ],
            validZip
        );
        const drillBlocked = recoveryModule.executeIsolatedRollbackDrill(null, validZip, {
            repoRoot: REPO_ROOT,
            brokenVersion: '1.9.0',
            expectedRollbackVersion: '1.8.9',
            expectedRollbackSha256: '0'.repeat(64)
        });
        assert.strictEqual(drillBlocked.passed, false);
        assert.ok(drillBlocked.violations.some((v: RecoveryViolation) => v.code === 'ROLLBACK_HASH_MISMATCH'));

        // 5. Unavailable Git fallback tag fails cleanly without mutating repo
        const missingTagRes = recoveryModule.verifyGitTagFallback(REPO_ROOT, 'v9.9.9');
        assert.strictEqual(missingTagRes.passed, false);
        assert.ok(missingTagRes.violations.some((v: RecoveryViolation) => v.code === 'TAG_NOT_FOUND'));

        // 6. Incomplete runbook fails policy audit
        const badRunbook = recoveryModule.auditRecoveryRunbook('# Recovery\nNo owners or commands here.\n');
        assert.strictEqual(badRunbook.passed, false);
        assert.ok(badRunbook.violations.some((v: RecoveryViolation) => v.code === 'MISSING_RUNBOOK_SECTION'));

        // 7. Malformed CLI invocation exits 2 cleanly
        const badCli = runRecoveryCli(['--mode', 'unsupported-mode']);
        assert.strictEqual(badCli.status, 2);
    });
});
