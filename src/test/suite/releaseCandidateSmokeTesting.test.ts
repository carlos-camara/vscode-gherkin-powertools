import * as assert from 'assert';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const rcSmokeModule = require('../../../scripts/smoke-test-release-candidate.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const gateModule = require('../../../scripts/release-quality-gate.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const RC_SMOKE_SCRIPT = path.join(REPO_ROOT, 'scripts', 'smoke-test-release-candidate.js');
const RELEASE_WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');
const PACKAGE_JSON_PATH = path.join(REPO_ROOT, 'package.json');

interface RcViolation {
    code: string;
    message: string;
    artifact?: string;
    check?: string;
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

function runRcCli(args: string[]): cp.SpawnSyncReturns<string> {
    return cp.spawnSync(process.execPath, [RC_SMOKE_SCRIPT, ...args], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: { ...process.env }
    });
}

function createSyntheticCandidate(
    dirPath: string,
    overrides?: {
        version?: string;
        commit?: string;
        vsixBytes?: Buffer;
        contentDigest?: string;
        smokeStatus?: 'passed' | 'failed' | 'omit';
        smokeSha256?: string;
        smokeCommit?: string;
    }
): {
    version: string;
    commit: string;
    vsixName: string;
    vsixPath: string;
    sha256: string;
} {
    const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));
    const version = overrides?.version ?? String(pkg.version);
    const commit = overrides?.commit ?? 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
    const vsixName = `gherkin-powertools-${version}.vsix`;
    const vsixPath = path.join(dirPath, vsixName);
    const vsixBytes = overrides?.vsixBytes ?? Buffer.from(`PK\x03\x04synthetic-rc-${version}-${Date.now()}`);
    const sha256 = sha256Buffer(vsixBytes);
    const releaseNotes = `### Added\n- Verified RC ${version}\n`;
    const releaseNotesSha256 = sha256Buffer(releaseNotes);

    fs.writeFileSync(vsixPath, vsixBytes);
    fs.writeFileSync(path.join(dirPath, 'release_notes.md'), releaseNotes, 'utf8');
    fs.writeFileSync(path.join(dirPath, 'checksums.txt'), `${sha256}  ${vsixName}\n`, 'utf8');

    const provenance: Record<string, unknown> = {
        provenanceSchemaVersion: 2,
        version,
        tag: `v${version}`,
        vsixName,
        sha256,
        releaseNotesSha256,
        commit,
        builtAt: '2026-12-22T12:00:00.000Z'
    };
    if (overrides?.contentDigest) {
        provenance.contentDigest = overrides.contentDigest;
    }
    fs.writeFileSync(path.join(dirPath, 'provenance.json'), JSON.stringify(provenance, null, 2), 'utf8');

    if (overrides?.smokeStatus && overrides.smokeStatus !== 'omit') {
        const report = {
            schemaVersion: 1,
            status: overrides.smokeStatus,
            testedAt: '2026-12-22T12:01:00.000Z',
            version,
            tag: `v${version}`,
            commit: overrides.smokeCommit ?? commit,
            vsixName,
            sha256: overrides.smokeSha256 ?? sha256,
            releaseNotesSha256,
            contentDigest: overrides.contentDigest ?? null,
            installMethod: 'vscode-cli',
            checks: [
                {
                    id: 'isolated-vsix-install',
                    passed: overrides.smokeStatus === 'passed',
                    detail: overrides.smokeStatus === 'passed' ? 'Installed cleanly' : 'Install failed'
                }
            ],
            violations:
                overrides.smokeStatus === 'passed'
                    ? []
                    : [{ code: 'SMOKE_CHECK_FAILED', check: 'isolated-vsix-install', message: 'Install failed' }]
        };
        fs.writeFileSync(
            path.join(dirPath, rcSmokeModule.SMOKE_REPORT_FILENAME),
            JSON.stringify(report, null, 2),
            'utf8'
        );
    }

    return { version, commit, vsixName, vsixPath, sha256 };
}

suite('Release Candidate Build & Smoke Testing Suite', function () {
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

    test('Normal success case: builds candidate from recorded SHA, installs exact VSIX in isolated profile, runs smoke tests, and verifies unambiguous identity', function () {
        this.timeout(120000);

        const rcDir = makeTempDir('gpt-rc-success-');
        const gitState = rcSmokeModule.getGitState(REPO_ROOT);

        // 1. Build candidate VSIX from the current recorded SHA
        const buildRes = rcSmokeModule.buildReleaseCandidate({
            repoRoot: REPO_ROOT,
            outDir: rcDir,
            allowDirty: true,
            skipBuild: false
        });
        assert.strictEqual(
            buildRes.passed,
            true,
            `RC build failed: ${JSON.stringify(buildRes.violations)}`
        );
        assert.strictEqual(buildRes.provenance.commit, gitState.commit);
        assert.match(buildRes.provenance.sha256, /^[a-f0-9]{64}$/i);
        assert.match(buildRes.provenance.contentDigest, /^[a-f0-9]{64}$/i);
        assert.ok(fs.existsSync(buildRes.vsixPath), 'Expected candidate VSIX to be created');

        // 2. Before smoke testing, verify must reject because no smoke-test-report.json exists yet
        const preSmokeVerify = rcSmokeModule.verifySmokeReport(rcDir, {
            expectedCommit: gitState.commit,
            expectedVersion: buildRes.provenance.version
        });
        assert.strictEqual(preSmokeVerify.passed, false);
        assert.ok(
            preSmokeVerify.violations.some((v: RcViolation) => v.code === 'MISSING_SMOKE_REPORT'),
            `Expected MISSING_SMOKE_REPORT before smoke testing, got: ${JSON.stringify(preSmokeVerify.violations)}`
        );

        // 3. Install exact VSIX into an isolated clean VS Code profile and execute real smoke checks
        const smokeRes = rcSmokeModule.runReleaseCandidateSmokeTests({
            repoRoot: REPO_ROOT,
            artifactDir: rcDir,
            expectedCommit: gitState.commit,
            expectedVersion: buildRes.provenance.version,
            writeReport: true
        });
        assert.strictEqual(
            smokeRes.passed,
            true,
            `RC smoke test failed: ${JSON.stringify(smokeRes.violations)}`
        );
        assert.strictEqual(smokeRes.report.status, 'passed');
        assert.strictEqual(smokeRes.report.sha256, buildRes.provenance.sha256);
        assert.strictEqual(smokeRes.report.contentDigest, buildRes.provenance.contentDigest);
        assert.strictEqual(smokeRes.report.commit, gitState.commit);
        assert.ok(smokeRes.report.checks.length >= 5, `Expected >= 5 smoke checks, got ${smokeRes.report.checks.length}`);

        // 4. Read-only verify CLI and mandatory release quality gate must both pass without mutating candidate files
        const beforeSnap = snapshotDir(rcDir);
        const verifyCli = runRcCli([
            '--mode', 'verify',
            '--artifact-dir', rcDir,
            '--expected-commit', gitState.commit,
            '--expected-version', buildRes.provenance.version
        ]);
        assert.strictEqual(verifyCli.status, 0, `verify CLI failed: ${verifyCli.stderr || verifyCli.stdout}`);
        assert.match(verifyCli.stdout, /\[rc-smoke\] PASS/);

        const gateResult = gateModule.evaluateReleaseQualityGate({
            mode: 'gate',
            workflowPath: RELEASE_WORKFLOW_PATH,
            artifactDir: rcDir,
            expectedVersion: buildRes.provenance.version,
            expectedCommit: gitState.commit,
            requireSmokeReport: true,
            requiredJobs: ['build-and-validate'],
            jobResults: { 'build-and-validate': 'success' }
        });
        assert.strictEqual(
            gateResult.ready,
            true,
            `Expected release quality gate ready=true with smoke report, got: ${JSON.stringify(gateResult.violations)}`
        );

        const afterSnap = snapshotDir(rcDir);
        assert.deepStrictEqual([...afterSnap.entries()], [...beforeSnap.entries()]);
    });

    test('Failed smoke test: blocks verification, clears stale passing verdict, and cleans up temporary profile state', () => {
        const rcDir = makeTempDir('gpt-rc-failed-smoke-');
        const fixture = createSyntheticCandidate(rcDir, { smokeStatus: 'passed' });
        let capturedTempRoot = '';

        // Simulate a failed smoke check on an artifact that previously had a passing report
        const failedRun = rcSmokeModule.runReleaseCandidateSmokeTests({
            repoRoot: REPO_ROOT,
            artifactDir: rcDir,
            expectedCommit: fixture.commit,
            expectedVersion: fixture.version,
            writeReport: true,
            smokeRunner: ({ tempRoot }: { tempRoot: string }) => {
                capturedTempRoot = tempRoot;
                fs.writeFileSync(path.join(tempRoot, 'isolated-profile-marker.txt'), 'temp', 'utf8');
                return {
                    installMethod: 'vscode-cli',
                    checks: [
                        { id: 'vsix-integrity', passed: true, detail: 'OK' },
                        { id: 'isolated-vsix-install', passed: false, detail: 'Simulated install failure (exit 1)' }
                    ]
                };
            }
        });

        assert.strictEqual(failedRun.passed, false);
        assert.strictEqual(failedRun.report.status, 'failed');
        assert.ok(
            failedRun.violations.some((v: RcViolation) => v.code === 'SMOKE_CHECK_FAILED' && v.check === 'isolated-vsix-install'),
            `Expected SMOKE_CHECK_FAILED violation, got: ${JSON.stringify(failedRun.violations)}`
        );
        assert.ok(capturedTempRoot.length > 0, 'Expected smoke runner to receive isolated temp directory');
        assert.strictEqual(
            fs.existsSync(capturedTempRoot),
            false,
            'Failed smoke run must clean up temporary isolated profile directory in finally'
        );

        // Verify smoke report on disk is no longer 'passed' and both verify CLI and release gate block
        const verifyRes = rcSmokeModule.verifySmokeReport(rcDir, {
            expectedCommit: fixture.commit,
            expectedVersion: fixture.version
        });
        assert.strictEqual(verifyRes.passed, false);
        assert.ok(
            verifyRes.violations.some((v: RcViolation) => v.code === 'SMOKE_TEST_FAILED'),
            `Expected SMOKE_TEST_FAILED, got: ${JSON.stringify(verifyRes.violations)}`
        );

        const cliRes = runRcCli([
            '--mode', 'verify',
            '--artifact-dir', rcDir,
            '--expected-commit', fixture.commit
        ]);
        assert.strictEqual(cliRes.status, 1, 'verify CLI must exit 1 on failed smoke report');
        assert.match(cliRes.stderr, /\[SMOKE_TEST_FAILED\]/);

        const gateRes = gateModule.verifyReleaseArtifacts(rcDir, {
            expectedVersion: fixture.version,
            expectedCommit: fixture.commit,
            requireSmokeReport: true
        });
        assert.strictEqual(gateRes.passed, false);
        assert.ok(gateRes.violations.some((v: RcViolation) => v.code === 'SMOKE_TEST_FAILED'));
    });

    test('Candidate rebuilt: invalidates prior smoke report and requires re-testing newly built VSIX before passing', function () {
        this.timeout(90000);

        const rcDir = makeTempDir('gpt-rc-rebuild-');
        const gitState = rcSmokeModule.getGitState(REPO_ROOT);

        // 1. Build candidate #1 and mark it smoke-tested
        const build1 = rcSmokeModule.buildReleaseCandidate({
            repoRoot: REPO_ROOT,
            outDir: rcDir,
            allowDirty: true,
            skipBuild: true
        });
        assert.strictEqual(build1.passed, true, `Build 1 failed: ${JSON.stringify(build1.violations)}`);

        const smoke1 = rcSmokeModule.runReleaseCandidateSmokeTests({
            repoRoot: REPO_ROOT,
            artifactDir: rcDir,
            expectedCommit: gitState.commit,
            writeReport: true,
            smokeRunner: () => ({
                installMethod: 'vscode-cli',
                checks: [{ id: 'vsix-integrity', passed: true, detail: 'Build 1 OK' }]
            })
        });
        assert.strictEqual(smoke1.passed, true);
        const savedOldReport = fs.readFileSync(path.join(rcDir, rcSmokeModule.SMOKE_REPORT_FILENAME), 'utf8');

        // 2. Rebuild candidate #2 into the same directory -> prior smoke report must be automatically invalidated
        const build2 = rcSmokeModule.buildReleaseCandidate({
            repoRoot: REPO_ROOT,
            outDir: rcDir,
            allowDirty: true,
            skipBuild: true
        });
        assert.strictEqual(build2.passed, true, `Build 2 failed: ${JSON.stringify(build2.violations)}`);
        assert.strictEqual(build2.invalidatedPriorSmokeReport, true);
        assert.strictEqual(build2.priorSmokeSha256, build1.provenance.sha256);
        assert.strictEqual(
            fs.existsSync(path.join(rcDir, rcSmokeModule.SMOKE_REPORT_FILENAME)),
            false,
            'Rebuilding a candidate must remove the prior smoke-test-report.json'
        );

        const afterRebuildVerify = rcSmokeModule.verifySmokeReport(rcDir, { expectedCommit: gitState.commit });
        assert.strictEqual(afterRebuildVerify.passed, false);
        assert.ok(afterRebuildVerify.violations.some((v: RcViolation) => v.code === 'MISSING_SMOKE_REPORT'));

        // 3. Even if an older smoke-test-report.json from a different SHA is manually copied back, it is rejected as STALE_SMOKE_REPORT
        const staleReportObj = JSON.parse(savedOldReport);
        staleReportObj.sha256 = '0'.repeat(64);
        fs.writeFileSync(
            path.join(rcDir, rcSmokeModule.SMOKE_REPORT_FILENAME),
            JSON.stringify(staleReportObj, null, 2),
            'utf8'
        );

        const staleReportVerify = rcSmokeModule.verifySmokeReport(rcDir, { expectedCommit: gitState.commit });
        assert.strictEqual(staleReportVerify.passed, false);
        assert.ok(
            staleReportVerify.violations.some((v: RcViolation) => v.code === 'STALE_SMOKE_REPORT'),
            `Expected STALE_SMOKE_REPORT, got: ${JSON.stringify(staleReportVerify.violations)}`
        );

        const gateOnStale = gateModule.verifyReleaseArtifacts(rcDir, {
            expectedVersion: build2.provenance.version,
            expectedCommit: gitState.commit,
            requireSmokeReport: true
        });
        assert.strictEqual(gateOnStale.passed, false);
        assert.ok(gateOnStale.violations.some((v: RcViolation) => v.code === 'STALE_SMOKE_REPORT'));

        // 4. Re-running smoke tests on the rebuilt candidate restores a valid, unambiguous passing verdict
        const smoke2 = rcSmokeModule.runReleaseCandidateSmokeTests({
            repoRoot: REPO_ROOT,
            artifactDir: rcDir,
            expectedCommit: gitState.commit,
            writeReport: true,
            smokeRunner: () => ({
                installMethod: 'vscode-cli',
                checks: [{ id: 'vsix-integrity', passed: true, detail: 'Build 2 re-tested OK' }]
            })
        });
        assert.strictEqual(smoke2.passed, true);
        assert.strictEqual(smoke2.report.sha256, build2.provenance.sha256);

        const finalVerify = rcSmokeModule.verifySmokeReport(rcDir, { expectedCommit: gitState.commit });
        assert.strictEqual(finalVerify.passed, true);
    });

    test('Stale artifact & failure paths: rejects commit drift, tampered VSIX hash, checksum mismatch, and invalid CLI mode without mutating state', () => {
        // 1. Stale commit (candidate built from older SHA)
        const staleCommitDir = makeTempDir('gpt-rc-stale-commit-');
        const oldCommit = '1111111111111111111111111111111111111111';
        const newCommit = '2222222222222222222222222222222222222222';
        createSyntheticCandidate(staleCommitDir, { commit: oldCommit, smokeStatus: 'passed' });
        const beforeStaleCommit = snapshotDir(staleCommitDir);

        const staleCommitRes = rcSmokeModule.verifySmokeReport(staleCommitDir, { expectedCommit: newCommit });
        assert.strictEqual(staleCommitRes.passed, false);
        assert.ok(
            staleCommitRes.violations.some((v: RcViolation) => v.code === 'STALE_COMMIT'),
            `Expected STALE_COMMIT, got: ${JSON.stringify(staleCommitRes.violations)}`
        );
        assert.deepStrictEqual([...snapshotDir(staleCommitDir).entries()], [...beforeStaleCommit.entries()]);

        // 2. Tampered VSIX bytes after provenance was recorded
        const tamperedDir = makeTempDir('gpt-rc-tampered-');
        const f2 = createSyntheticCandidate(tamperedDir, { smokeStatus: 'passed' });
        fs.appendFileSync(f2.vsixPath, Buffer.from('TAMPERED'));
        const beforeTampered = snapshotDir(tamperedDir);

        const tamperedSmokeAttempt = rcSmokeModule.runReleaseCandidateSmokeTests({
            repoRoot: REPO_ROOT,
            artifactDir: tamperedDir,
            expectedCommit: f2.commit,
            writeReport: true
        });
        assert.strictEqual(tamperedSmokeAttempt.passed, false);
        assert.ok(
            tamperedSmokeAttempt.violations.some((v: RcViolation) => v.code === 'STALE_ARTIFACT_HASH'),
            `Expected STALE_ARTIFACT_HASH, got: ${JSON.stringify(tamperedSmokeAttempt.violations)}`
        );
        assert.deepStrictEqual([...snapshotDir(tamperedDir).entries()], [...beforeTampered.entries()]);

        // 3. Checksum file drift
        const badChecksumDir = makeTempDir('gpt-rc-bad-checksum-');
        const f3 = createSyntheticCandidate(badChecksumDir, { smokeStatus: 'passed' });
        fs.writeFileSync(path.join(badChecksumDir, 'checksums.txt'), `${'9'.repeat(64)}  ${f3.vsixName}\n`, 'utf8');
        const badChecksumRes = rcSmokeModule.verifyCandidateFreshness(badChecksumDir, { expectedCommit: f3.commit });
        assert.strictEqual(badChecksumRes.passed, false);
        assert.ok(badChecksumRes.violations.some((v: RcViolation) => v.code === 'CHECKSUM_MISMATCH'));

        // 4. Invalid CLI mode exits 2 cleanly without creating files
        const bogusDir = path.join(os.tmpdir(), `gpt-rc-never-created-${Date.now()}`);
        const badCli = runRcCli(['--mode', 'invalid-mode', '--artifact-dir', bogusDir]);
        assert.strictEqual(badCli.status, 2);
        assert.strictEqual(fs.existsSync(bogusDir), false, 'Invalid CLI invocation must not create directories');
    });

    test('Release notes digest binds release_notes.md to provenance across verify, gate, publish, and distinguishes legacy v1 candidates', () => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const publishVerifier = require('../../../scripts/verify-publish-artifact.js');
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const releaseNotesModule = require('../../../scripts/verify-release-notes.js');

        assert.strictEqual(typeof releaseNotesModule.extractReleaseNotesForVersion, 'function');
        assert.strictEqual(typeof releaseNotesModule.computeReleaseNotesSha256, 'function');

        // 1. Two identical temp RC directories differing ONLY in release_notes.md
        const origDir = makeTempDir('gpt-rc-notes-orig-');
        const swappedDir = makeTempDir('gpt-rc-notes-swapped-');
        const fixture = createSyntheticCandidate(origDir, { smokeStatus: 'passed' });
        for (const entry of fs.readdirSync(origDir)) {
            fs.copyFileSync(path.join(origDir, entry), path.join(swappedDir, entry));
        }

        // Swap ONLY release_notes.md; VSIX bytes and SHA-256 remain strictly identical
        fs.writeFileSync(path.join(swappedDir, 'release_notes.md'), 'Notes from different candidate\n', 'utf8');
        assert.strictEqual(
            sha256Buffer(fs.readFileSync(path.join(origDir, fixture.vsixName))),
            sha256Buffer(fs.readFileSync(path.join(swappedDir, fixture.vsixName))),
            'VSIX SHA-256 must remain identical between original and notes-swapped candidate directories'
        );

        const verifyOrig = runRcCli([
            '--mode', 'verify',
            '--artifact-dir', origDir,
            '--expected-commit', fixture.commit,
            '--expected-version', fixture.version
        ]);
        const verifySwapped = runRcCli([
            '--mode', 'verify',
            '--artifact-dir', swappedDir,
            '--expected-commit', fixture.commit,
            '--expected-version', fixture.version
        ]);
        assert.strictEqual(verifyOrig.status, 0, `Original candidate must pass --mode verify: ${verifyOrig.stderr}`);
        assert.notStrictEqual(
            verifySwapped.status,
            0,
            'Swapped release_notes.md must fail --mode verify even when VSIX SHA-256 is unchanged'
        );
        assert.match(verifySwapped.stderr, /RELEASE_NOTES_HASH_MISMATCH/);

        // 2. Post-modification (appending a single line), empty, and missing release_notes.md are rejected by verify, gate, and publish
        const modifiedDir = makeTempDir('gpt-rc-notes-modified-');
        const emptyDir = makeTempDir('gpt-rc-notes-empty-');
        const missingDir = makeTempDir('gpt-rc-notes-missing-');
        for (const dir of [modifiedDir, emptyDir, missingDir]) {
            for (const entry of fs.readdirSync(origDir)) {
                fs.copyFileSync(path.join(origDir, entry), path.join(dir, entry));
            }
        }
        fs.appendFileSync(path.join(modifiedDir, 'release_notes.md'), '\n- Post-hoc edit\n', 'utf8');
        fs.writeFileSync(path.join(emptyDir, 'release_notes.md'), '   \n', 'utf8');
        fs.unlinkSync(path.join(missingDir, 'release_notes.md'));

        for (const [label, dir, expectedCode] of [
            ['swapped', swappedDir, 'RELEASE_NOTES_HASH_MISMATCH'],
            ['modified', modifiedDir, 'RELEASE_NOTES_HASH_MISMATCH'],
            ['empty', emptyDir, 'EMPTY_ARTIFACT'],
            ['missing', missingDir, 'MISSING_ARTIFACT']
        ] as const) {
            const rcCheck = rcSmokeModule.verifyCandidateFreshness(dir, {
                expectedCommit: fixture.commit,
                expectedVersion: fixture.version
            });
            assert.strictEqual(rcCheck.passed, false, `verifyCandidateFreshness must reject ${label} release_notes.md`);
            assert.ok(
                rcCheck.violations.some((v: RcViolation) => v.code === expectedCode),
                `Expected ${expectedCode} for ${label}, got: ${JSON.stringify(rcCheck.violations)}`
            );

            const gateCheck = gateModule.verifyReleaseArtifacts(dir, {
                expectedCommit: fixture.commit,
                expectedVersion: fixture.version
            });
            assert.strictEqual(gateCheck.passed, false, `verifyReleaseArtifacts must reject ${label} release_notes.md`);
            assert.ok(
                gateCheck.violations.some((v: RcViolation) => v.code === expectedCode),
                `Gate expected ${expectedCode} for ${label}, got: ${JSON.stringify(gateCheck.violations)}`
            );

            assert.throws(
                () =>
                    publishVerifier.verifyPublishArtifact({
                        workspaceRoot: dir,
                        env: { GITHUB_SHA: fixture.commit },
                        requireReleaseNotes: true
                    }),
                /Release Notes|release_notes\.md/i,
                `verifyPublishArtifact must reject ${label} release_notes.md before publish`
            );
        }

        // Valid original passes gate and publish verifier cleanly
        const validGate = gateModule.verifyReleaseArtifacts(origDir, {
            expectedCommit: fixture.commit,
            expectedVersion: fixture.version,
            requireSmokeReport: true
        });
        assert.strictEqual(validGate.passed, true, `Valid original candidate must pass gate: ${JSON.stringify(validGate.violations)}`);
        const validPublish = publishVerifier.verifyPublishArtifact({
            workspaceRoot: origDir,
            env: { GITHUB_SHA: fixture.commit },
            requireReleaseNotes: true
        });
        assert.strictEqual(validPublish.provenance.releaseNotesSha256, sha256Buffer(fs.readFileSync(path.join(origDir, 'release_notes.md'))));

        // 3. Historical v1 candidate (no provenanceSchemaVersion / no releaseNotesSha256) is explicitly distinguished:
        //    rejected by default, allowed ONLY with explicit allowLegacyProvenance opt-in
        const legacyDir = makeTempDir('gpt-rc-notes-legacy-v1-');
        for (const entry of fs.readdirSync(origDir)) {
            fs.copyFileSync(path.join(origDir, entry), path.join(legacyDir, entry));
        }
        const legacyProv = JSON.parse(fs.readFileSync(path.join(legacyDir, 'provenance.json'), 'utf8'));
        delete legacyProv.provenanceSchemaVersion;
        delete legacyProv.releaseNotesSha256;
        fs.writeFileSync(path.join(legacyDir, 'provenance.json'), JSON.stringify(legacyProv, null, 2), 'utf8');

        const legacyDefault = rcSmokeModule.verifyCandidateFreshness(legacyDir, {
            expectedCommit: fixture.commit,
            expectedVersion: fixture.version
        });
        assert.strictEqual(legacyDefault.passed, false, 'Legacy v1 candidate without releaseNotesSha256 must fail by default');
        assert.ok(
            legacyDefault.violations.some((v: RcViolation) => v.code === 'MISSING_RELEASE_NOTES_DIGEST'),
            `Expected MISSING_RELEASE_NOTES_DIGEST, got: ${JSON.stringify(legacyDefault.violations)}`
        );

        const legacyOptIn = rcSmokeModule.verifyCandidateFreshness(legacyDir, {
            expectedCommit: fixture.commit,
            expectedVersion: fixture.version,
            allowLegacyProvenance: true
        });
        assert.strictEqual(legacyOptIn.passed, true, 'Legacy v1 candidate should be accepted only when allowLegacyProvenance is explicitly set');

        // 4. Centralized extraction matches between CHANGELOG.md and both CI/local provenance producers
        const pkg = JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, 'utf8'));
        const extracted = releaseNotesModule.extractReleaseNotesForVersion(path.join(REPO_ROOT, 'CHANGELOG.md'), pkg.version);
        assert.ok(extracted.length > 0);
        assert.strictEqual(releaseNotesModule.computeReleaseNotesSha256(extracted), sha256Buffer(extracted));
    });
});
