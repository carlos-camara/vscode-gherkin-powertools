import * as assert from 'assert';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const rcSmokeModule = require('../../../scripts/smoke-test-release-candidate.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const recoveryModule = require('../../../scripts/verify-release-recovery.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const reproModule = require('../../../scripts/verify-reproducible-build.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const releaseNotesModule = require('../../../scripts/verify-release-notes.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const BEHAVE_FIXTURE_ROOT = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'behave_project');
const PYTEST_FIXTURE_ROOT = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'pytest_bdd_project');
const CLI_PATH = path.join(REPO_ROOT, 'dist', 'cli.js');
const RELEASE_WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');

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
        localHeader.writeUInt16LE(0, 8);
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
        centralHeader.writeUInt16LE(0, 38);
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

function repackageVsixWithVersion(sourceVsixPath: string, targetVersion: string, outVsixPath: string): void {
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

suite('Release Candidate Validation, Upgrade & Rollback Readiness Suite', function () {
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

    test('Clean install & dual-framework candidate verification: builds exact 1.9.0 VSIX, passes all bundled Behave/pytest-bdd smoke checks, validates fixture CLI SARIF, and verifies release notes', function () {
        this.timeout(120000);

        const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
        assert.strictEqual(pkg.version, '1.9.0', 'Candidate version must remain 1.9.0 without unapproved bump');

        const rcDir = makeTempDir('gpt-rc-final-clean-');
        const gitState = rcSmokeModule.getGitState(REPO_ROOT);

        // 1. Build exact candidate VSIX and verify clean isolated install + Behave & pytest-bdd bundled plugins
        const buildRes = rcSmokeModule.buildReleaseCandidate({
            repoRoot: REPO_ROOT,
            outDir: rcDir,
            allowDirty: true,
            skipBuild: false
        });
        assert.strictEqual(buildRes.passed, true, `Candidate build failed: ${JSON.stringify(buildRes.violations)}`);
        assert.strictEqual(buildRes.provenance.version, '1.9.0');
        assert.strictEqual(buildRes.provenance.commit, gitState.commit);

        const smokeRes = rcSmokeModule.runReleaseCandidateSmokeTests({
            repoRoot: REPO_ROOT,
            artifactDir: rcDir,
            expectedCommit: gitState.commit,
            expectedVersion: '1.9.0',
            writeReport: true
        });
        assert.strictEqual(smokeRes.passed, true, `Candidate smoke failed: ${JSON.stringify(smokeRes.violations)}`);

        const checkMap = new Map<string, { id: string; passed: boolean; detail: string }>(
            smokeRes.report.checks.map((c: { id: string; passed: boolean; detail: string }) => [c.id, c])
        );
        assert.strictEqual(checkMap.get('vsix-integrity')?.passed, true);
        assert.strictEqual(checkMap.get('isolated-vsix-install')?.passed, true);
        assert.strictEqual(checkMap.get('bundled-python-formatter')?.passed, true);
        assert.strictEqual(checkMap.get('bundled-python-pytest-bdd-plugins')?.passed, true);
        assert.strictEqual(checkMap.get('standalone-cli-sarif')?.passed, true);

        // 2. Real committed Behave and pytest-bdd fixtures emit valid SARIF 2.1.0 statically via CLI
        const nodeExec = process.env.npm_node_execpath || process.execPath;
        for (const fixtureRoot of [BEHAVE_FIXTURE_ROOT, PYTEST_FIXTURE_ROOT]) {
            const cliRes = cp.spawnSync(nodeExec, [CLI_PATH, 'analyze', '--format', 'sarif', '--fail-on', 'none'], {
                cwd: fixtureRoot,
                encoding: 'utf8',
                env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
            });
            assert.strictEqual(cliRes.status, 0, `CLI SARIF failed for ${fixtureRoot}: ${cliRes.stderr}`);
            const sarif = JSON.parse(cliRes.stdout);
            assert.strictEqual(sarif.version, '2.1.0');
            assert.ok(Array.isArray(sarif.runs) && sarif.runs.length > 0);
        }

        // 3. Release notes extracted for 1.9.0 pass traceability and non-empty checks
        const notesCheck = releaseNotesModule.validateReleaseNotesAndChangelog({ rootDir: REPO_ROOT });
        assert.strictEqual(notesCheck.ok, true, `Release notes check failed: ${JSON.stringify(notesCheck.errors)}`);
        const extractedNotes = fs.readFileSync(path.join(rcDir, 'release_notes.md'), 'utf8');
        assert.ok(extractedNotes.includes('pytest-bdd'), 'Extracted 1.9.0 release notes must document pytest-bdd support');
        assert.ok(extractedNotes.includes('Behave'), 'Extracted 1.9.0 release notes must document Behave parity');
    });

    test('Upgrade & rollback round-trip drill (1.8.9 -> 1.9.0 -> 1.8.9): preserves Behave + pytest-bdd settings across upgrade and rollback in an isolated VS Code profile', function () {
        this.timeout(120000);

        const drillDir = makeTempDir('gpt-rc-upgrade-rollback-');
        const buildRes = rcSmokeModule.buildReleaseCandidate({
            repoRoot: REPO_ROOT,
            outDir: drillDir,
            allowDirty: true,
            skipBuild: true
        });
        assert.strictEqual(buildRes.passed, true, `Candidate build failed: ${JSON.stringify(buildRes.violations)}`);

        const previousVsixPath = path.join(drillDir, 'gherkin-powertools-1.8.9.vsix');
        repackageVsixWithVersion(buildRes.vsixPath, '1.8.9', previousVsixPath);
        const previousSha256 = crypto.createHash('sha256').update(fs.readFileSync(previousVsixPath)).digest('hex');

        const drillRes = recoveryModule.executeIsolatedUpgradeAndRollbackDrill(previousVsixPath, buildRes.vsixPath, {
            repoRoot: REPO_ROOT,
            expectedPreviousVersion: '1.8.9',
            expectedPreviousSha256: previousSha256,
            expectedCandidateVersion: '1.9.0',
            expectedCandidateSha256: buildRes.provenance.sha256,
            seedSettings: {
                'gherkinPowerTools.profile': 'team',
                'gherkinPowerTools.indentation.steps': 2,
                'gherkinPowerTools.behave.stepGlobs': ['features/steps/**/*.py'],
                'gherkinPowerTools.framework': 'auto',
                'gherkinPowerTools.pytest.additionalArguments': ['-v']
            }
        });

        assert.strictEqual(
            drillRes.passed,
            true,
            `Isolated 1.8.9 -> 1.9.0 -> 1.8.9 drill failed: ${JSON.stringify(drillRes.violations)}`
        );
        assert.strictEqual(drillRes.previousInstalledVersion, '1.8.9');
        assert.strictEqual(drillRes.upgradedVersion, '1.9.0');
        assert.strictEqual(drillRes.rolledBackVersion, '1.8.9');
        assert.strictEqual(drillRes.settingsPreservedAfterUpgrade, true);
        assert.strictEqual(drillRes.settingsPreservedAfterRollback, true);
    });

    test('Blocked checks, stale SHA, corrupted rollback VSIX, and tag reuse: negative and regression guards prevent unsafe publication or downgrade', () => {
        const badDir = makeTempDir('gpt-rc-blocked-check-');
        const commit = '0123456789abcdef0123456789abcdef01234567';
        const vsixName = 'gherkin-powertools-1.9.0.vsix';
        const vsixBytes = Buffer.from('PK\x03\x04synthetic-blocked-candidate');
        const sha256 = crypto.createHash('sha256').update(vsixBytes).digest('hex');

        fs.writeFileSync(path.join(badDir, vsixName), vsixBytes);
        fs.writeFileSync(path.join(badDir, 'release_notes.md'), '### Added\n- Candidate\n', 'utf8');
        fs.writeFileSync(path.join(badDir, 'checksums.txt'), `${sha256}  ${vsixName}\n`, 'utf8');
        fs.writeFileSync(
            path.join(badDir, 'provenance.json'),
            JSON.stringify({ version: '1.9.0', tag: 'v1.9.0', vsixName, sha256, commit }, null, 2),
            'utf8'
        );
        fs.writeFileSync(
            path.join(badDir, 'smoke-test-report.json'),
            JSON.stringify(
                {
                    schemaVersion: 1,
                    status: 'passed',
                    version: '1.9.0',
                    tag: 'v1.9.0',
                    commit,
                    vsixName,
                    sha256,
                    checks: [{ id: 'isolated-vsix-install', passed: true, detail: 'OK' }]
                },
                null,
                2
            ),
            'utf8'
        );

        // 1. Blocked mandatory python-bdd-matrix job blocks publish cleanly
        const blockedMatrix = recoveryModule.evaluateBadCandidateStopPublish(badDir, {
            workflowPath: RELEASE_WORKFLOW_PATH,
            expectedVersion: '1.9.0',
            expectedCommit: commit,
            requiredJobs: ['build-and-validate', 'python-bdd-matrix'],
            jobResults: { 'build-and-validate': 'success', 'python-bdd-matrix': 'skipped' }
        });
        assert.strictEqual(blockedMatrix.publishBlocked, true);
        assert.strictEqual(blockedMatrix.stopPublishRequired, true);
        assert.ok(blockedMatrix.violations.length > 0);

        // 2. Stale commit SHA blocks publish even when jobs report success
        const staleCommit = recoveryModule.evaluateBadCandidateStopPublish(badDir, {
            workflowPath: RELEASE_WORKFLOW_PATH,
            expectedVersion: '1.9.0',
            expectedCommit: 'fedcba9876543210fedcba9876543210fedcba98',
            requiredJobs: ['build-and-validate'],
            jobResults: { 'build-and-validate': 'success' }
        });
        assert.strictEqual(staleCommit.publishBlocked, true);
        assert.ok(staleCommit.violations.some((v: { code: string }) => v.code === 'STALE_COMMIT'));

        // 3. Corrupted / non-ZIP rollback VSIX is refused before touching any VS Code profile
        const corruptVsix = path.join(badDir, 'corrupt-1.8.9.vsix');
        fs.writeFileSync(corruptVsix, 'not-a-valid-zip', 'utf8');
        const corruptDrill = recoveryModule.executeIsolatedUpgradeAndRollbackDrill(corruptVsix, path.join(badDir, vsixName), {
            repoRoot: REPO_ROOT,
            expectedPreviousVersion: '1.8.9',
            expectedCandidateVersion: '1.9.0'
        });
        assert.strictEqual(corruptDrill.passed, false);
        assert.ok(corruptDrill.violations.some((v: { code: string }) => v.code === 'CORRUPT_ROLLBACK_ARTIFACT'));

        // 4. Tag reuse (1.9.0 -> 1.9.0) is rejected while forward corrective patch (1.9.1) passes
        const tagReuse = recoveryModule.planCorrectiveRelease({
            brokenVersion: '1.9.0',
            proposedVersion: '1.9.0',
            existingTags: ['v1.8.9', 'v1.9.0']
        });
        assert.strictEqual(tagReuse.passed, false);

        const forwardPatch = recoveryModule.planCorrectiveRelease({
            brokenVersion: '1.9.0',
            proposedVersion: '1.9.1',
            existingTags: ['v1.8.9', 'v1.9.0']
        });
        assert.strictEqual(forwardPatch.passed, true);
        assert.strictEqual(forwardPatch.proposedTag, 'v1.9.1');
    });
});
