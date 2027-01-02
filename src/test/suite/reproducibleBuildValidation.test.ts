import * as assert from 'assert';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const reproModule = require('../../../scripts/verify-reproducible-build.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const REPRO_SCRIPT = path.join(REPO_ROOT, 'scripts', 'verify-reproducible-build.js');
const ESBUILD_SCRIPT = path.join(REPO_ROOT, 'esbuild.js');

function sha256File(filePath: string): string {
    return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function crc32Buffer(buf: Buffer): number {
    let crc = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        crc ^= buf[i];
        for (let j = 0; j < 8; j++) {
            crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
        }
    }
    return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Builds a minimal valid PKZIP archive in pure Node.js so tests can construct
 * controlled VSIX fixtures with identical payloads and varying ZIP timestamps or drift.
 */
function createSyntheticZip(
    zipPath: string,
    entries: Array<{ name: string; content: string | Buffer; dosTime?: number; dosDate?: number; versionMadeBy?: number }>
): void {
    const localParts: Buffer[] = [];
    const centralParts: Buffer[] = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8');
        const rawBuf = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
        const compressedBuf = zlib.deflateRawSync(rawBuf);
        const crc = crc32Buffer(rawBuf);
        const dosTime = entry.dosTime ?? 0x4820;
        const dosDate = entry.dosDate ?? 0x5d95;
        const versionMadeBy = entry.versionMadeBy ?? 0x0314;

        const localHeader = Buffer.alloc(30);
        localHeader.writeUInt32LE(0x04034b50, 0);
        localHeader.writeUInt16LE(20, 4);
        localHeader.writeUInt16LE(0, 6);
        localHeader.writeUInt16LE(8, 8);
        localHeader.writeUInt16LE(dosTime, 10);
        localHeader.writeUInt16LE(dosDate, 12);
        localHeader.writeUInt32LE(crc, 14);
        localHeader.writeUInt32LE(compressedBuf.length, 18);
        localHeader.writeUInt32LE(rawBuf.length, 22);
        localHeader.writeUInt16LE(nameBuf.length, 26);
        localHeader.writeUInt16LE(0, 28);

        localParts.push(localHeader, nameBuf, compressedBuf);

        const cdHeader = Buffer.alloc(46);
        cdHeader.writeUInt32LE(0x02014b50, 0);
        cdHeader.writeUInt16LE(versionMadeBy, 4);
        cdHeader.writeUInt16LE(20, 6);
        cdHeader.writeUInt16LE(0, 8);
        cdHeader.writeUInt16LE(8, 10);
        cdHeader.writeUInt16LE(dosTime, 12);
        cdHeader.writeUInt16LE(dosDate, 14);
        cdHeader.writeUInt32LE(crc, 16);
        cdHeader.writeUInt32LE(compressedBuf.length, 20);
        cdHeader.writeUInt32LE(rawBuf.length, 24);
        cdHeader.writeUInt16LE(nameBuf.length, 28);
        cdHeader.writeUInt16LE(0, 30);
        cdHeader.writeUInt16LE(0, 32);
        cdHeader.writeUInt16LE(0, 34);
        cdHeader.writeUInt16LE(0, 36);
        cdHeader.writeUInt32LE(0, 38);
        cdHeader.writeUInt32LE(offset, 42);

        centralParts.push(cdHeader, nameBuf);
        offset += localHeader.length + nameBuf.length + compressedBuf.length;
    }

    const centralBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    fs.writeFileSync(zipPath, Buffer.concat([...localParts, centralBuf, eocd]));
}

function runReproCli(args: string[], envOverrides?: NodeJS.ProcessEnv): cp.SpawnSyncReturns<string> {
    const nodeExec = reproModule.resolveNodeExecutable();
    return cp.spawnSync(nodeExec, [REPRO_SCRIPT, ...args], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', ...envOverrides }
    });
}

suite('Clean & Reproducible Build Validation Suite', () => {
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

    test('Normal success case: lockfile, toolchain versions, bundle dependencies, and two consecutive clean VSIX builds match entry-for-entry', function () {
        this.timeout(60000);

        const policy = reproModule.evaluateReproducibleBuildPolicy(REPO_ROOT);
        assert.strictEqual(
            policy.passed,
            true,
            `Expected repository reproducible build policy to pass, got: ${JSON.stringify(policy.violations)}`
        );
        assert.ok(policy.toolchain.node.startsWith('v'), `Expected Node version, got ${policy.toolchain.node}`);
        assert.ok(
            typeof policy.toolchain.npm === 'string' && /^\d+\.\d+\.\d+/.test(policy.toolchain.npm),
            `Expected resolved npm semver without shell:true EINVAL, got ${policy.toolchain.npm}`
        );
        assert.ok(policy.toolchain.esbuild, 'Expected locked esbuild version to be recorded');
        assert.ok(policy.toolchain.typescript, 'Expected locked TypeScript version to be recorded');
        assert.ok(policy.toolchain.vsce, 'Expected locked @vscode/vsce version to be recorded');
        assert.ok(policy.lockfile.lockedPackageCount > 100, 'Expected locked package graph count');
        assert.ok(!policy.cliRequires.includes('vscode'), 'CLI bundle must not require external vscode');

        // Verify policy CLI exits 0
        const policyCli = runReproCli(['--mode', 'policy']);
        assert.strictEqual(policyCli.status, 0, `Policy CLI failed: ${policyCli.stderr}`);
        assert.match(policyCli.stdout, /\[Reproducible Build\] Toolchain: node=v/);
        assert.match(policyCli.stdout, /\[Reproducible Build\] POLICY PASS/);

        // Run two consecutive clean production VSIX builds in isolated temp directories and compare every entry
        const comparison = reproModule.runCleanReproducibleVsixComparison(REPO_ROOT);
        assert.strictEqual(
            comparison.contentIdentical,
            true,
            `Expected byte-identical packaged file payloads across clean builds, got: ${JSON.stringify(comparison)}`
        );
        assert.strictEqual(comparison.entryCountA, comparison.entryCountB);
        assert.ok(comparison.entryCountA >= 30, `Expected packaged VSIX entries, got ${comparison.entryCountA}`);
        assert.strictEqual(comparison.canonicalDigestA, comparison.canonicalDigestB);
        assert.deepStrictEqual(comparison.missingInB, []);
        assert.deepStrictEqual(comparison.extraInB, []);
        assert.deepStrictEqual(comparison.modifiedEntries, []);
        assert.ok(comparison.metadataExplanation.length > 0, 'Expected clear metadata explanation');
    });

    test('Fresh environment & no local cache: sanitized minimal env and empty npm cache produce byte-identical production bundles', function () {
        this.timeout(30000);

        const extPath = path.join(REPO_ROOT, 'dist', 'extension.js');
        const cliPath = path.join(REPO_ROOT, 'dist', 'cli.js');

        const nodeExec = reproModule.resolveNodeExecutable();

        // Build 1: standard environment
        const buildStandard = cp.spawnSync(nodeExec, [ESBUILD_SCRIPT, '--production'], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
        });
        assert.strictEqual(buildStandard.status, 0, `Standard esbuild failed: ${buildStandard.stderr}`);
        const extHash1 = sha256File(extPath);
        const cliHash1 = sha256File(cliPath);

        // Build 2: fresh minimal environment with empty isolated npm cache and hostile ambient variables stripped
        const emptyCacheDir = makeTempDir('gpt-empty-npm-cache-');
        const freshEnv = reproModule.buildFreshEnvironment({
            npm_config_cache: emptyCacheDir,
            npm_config_offline: 'true'
        });
        assert.strictEqual(freshEnv.NODE_OPTIONS, undefined, 'Fresh env must strip ambient NODE_OPTIONS');
        assert.strictEqual(freshEnv.GITHUB_TOKEN, undefined, 'Fresh env must strip ambient secrets');

        const buildFresh = cp.spawnSync(nodeExec, [ESBUILD_SCRIPT, '--production'], {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            env: freshEnv
        });
        assert.strictEqual(buildFresh.status, 0, `Fresh-env esbuild failed: ${buildFresh.stderr}`);
        const extHash2 = sha256File(extPath);
        const cliHash2 = sha256File(cliPath);

        assert.strictEqual(extHash2, extHash1, 'dist/extension.js must be byte-identical across standard and fresh no-cache envs');
        assert.strictEqual(cliHash2, cliHash1, 'dist/cli.js must be byte-identical across standard and fresh no-cache envs');
    });

    test('Lockfile mismatch: detects version drift, missing/extra dependencies, range drift, missing integrity, and missing lockfile without mutating files', () => {
        const basePkg = {
            name: 'sample-ext',
            version: '1.8.9',
            dependencies: { 'fast-glob': '^3.3.3' },
            devDependencies: { esbuild: '^0.28.2' }
        };
        const baseLock = {
            name: 'sample-ext',
            version: '1.8.9',
            lockfileVersion: 3,
            requires: true,
            packages: {
                '': {
                    name: 'sample-ext',
                    version: '1.8.9',
                    dependencies: { 'fast-glob': '^3.3.3' },
                    devDependencies: { esbuild: '^0.28.2' }
                },
                'node_modules/fast-glob': {
                    version: '3.3.3',
                    integrity: 'sha512-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=='
                }
            }
        };

        // 1. Version mismatch + range mismatch + missing integrity
        const driftDir = makeTempDir('gpt-lock-drift-');
        const driftedLock = JSON.parse(JSON.stringify(baseLock));
        driftedLock.version = '1.8.8';
        driftedLock.packages[''].dependencies['fast-glob'] = '^3.3.2';
        driftedLock.packages[''].devDependencies['stale-dev-pkg'] = '^1.0.0';
        delete driftedLock.packages['node_modules/fast-glob'].integrity;

        const pkgRaw = JSON.stringify(basePkg, null, 2);
        const lockRaw = JSON.stringify(driftedLock, null, 2);
        fs.writeFileSync(path.join(driftDir, 'package.json'), pkgRaw, 'utf8');
        fs.writeFileSync(path.join(driftDir, 'package-lock.json'), lockRaw, 'utf8');

        const driftRes = reproModule.verifyLockfileIntegrity(driftDir);
        assert.strictEqual(driftRes.passed, false);
        assert.ok(driftRes.violations.some((v: { code: string }) => v.code === 'LOCKFILE_VERSION_MISMATCH'));
        assert.ok(driftRes.violations.some((v: { code: string }) => v.code === 'LOCKFILE_RANGE_MISMATCH'));
        assert.ok(driftRes.violations.some((v: { code: string }) => v.code === 'LOCKFILE_EXTRA_DEP'));
        assert.ok(driftRes.violations.some((v: { code: string }) => v.code === 'LOCKFILE_MISSING_INTEGRITY'));

        // CLI fails non-zero and leaves fixture files untouched
        const cliDrift = runReproCli(['--mode', 'policy', '--root', driftDir]);
        assert.strictEqual(cliDrift.status, 1);
        assert.match(cliDrift.stderr, /\[LOCKFILE_VERSION_MISMATCH\]/);
        assert.strictEqual(fs.readFileSync(path.join(driftDir, 'package.json'), 'utf8'), pkgRaw);
        assert.strictEqual(fs.readFileSync(path.join(driftDir, 'package-lock.json'), 'utf8'), lockRaw);

        // 2. Missing package-lock.json
        const missingLockDir = makeTempDir('gpt-lock-missing-');
        fs.writeFileSync(path.join(missingLockDir, 'package.json'), pkgRaw, 'utf8');
        const missingRes = reproModule.verifyLockfileIntegrity(missingLockDir);
        assert.strictEqual(missingRes.passed, false);
        assert.ok(missingRes.violations.some((v: { code: string }) => v.code === 'MISSING_LOCKFILE'));
        assert.strictEqual(fs.existsSync(path.join(missingLockDir, 'package-lock.json')), false);
    });

    test('Archive comparison & nondeterministic metadata: accepts timestamp-only ZIP metadata diffs while rejecting real content drift', () => {
        const dir = makeTempDir('gpt-vsix-compare-');
        const vsixA = path.join(dir, 'a.vsix');
        const vsixB = path.join(dir, 'b.vsix');
        const vsixDrifted = path.join(dir, 'drifted.vsix');

        // Same file content, different DOS mtime and OS versionMadeBy
        createSyntheticZip(vsixA, [
            { name: 'extension/package.json', content: '{"version":"1.8.9"}', dosTime: 0x4820, dosDate: 0x5d95, versionMadeBy: 0x0314 },
            { name: 'extension/dist/extension.js', content: 'module.exports={};', dosTime: 0x4820, dosDate: 0x5d95, versionMadeBy: 0x0314 }
        ]);
        createSyntheticZip(vsixB, [
            { name: 'extension/package.json', content: '{"version":"1.8.9"}', dosTime: 0x4825, dosDate: 0x5d95, versionMadeBy: 0x0014 },
            { name: 'extension/dist/extension.js', content: 'module.exports={};', dosTime: 0x4825, dosDate: 0x5d95, versionMadeBy: 0x0014 }
        ]);
        createSyntheticZip(vsixDrifted, [
            { name: 'extension/package.json', content: '{"version":"1.8.9"}' },
            { name: 'extension/dist/extension.js', content: 'module.exports={tampered:true};' }
        ]);

        const metaOnlyCmp = reproModule.compareVsixArchives(vsixA, vsixB);
        assert.strictEqual(metaOnlyCmp.containerIdentical, false, 'Outer ZIP hashes should differ when timestamps/OS headers differ');
        assert.strictEqual(metaOnlyCmp.contentIdentical, true, 'Decompressed file payloads must be recognized as identical');
        assert.strictEqual(metaOnlyCmp.canonicalDigestA, metaOnlyCmp.canonicalDigestB);
        assert.ok(metaOnlyCmp.nondeterministicMetadataDiffs.length === 2);
        assert.match(metaOnlyCmp.metadataExplanation, /zip-dos-mtime/);
        assert.match(metaOnlyCmp.metadataExplanation, /zip-version-made-by/);

        const cliMetaPass = runReproCli(['--mode', 'compare', '--vsix-a', vsixA, '--vsix-b', vsixB]);
        assert.strictEqual(cliMetaPass.status, 0, `Metadata-only diff should pass compare mode: ${cliMetaPass.stderr}`);

        const driftedCmp = reproModule.compareVsixArchives(vsixA, vsixDrifted);
        assert.strictEqual(driftedCmp.contentIdentical, false, 'Modified payload must fail reproducibility check');
        assert.strictEqual(driftedCmp.modifiedEntries.length, 1);
        assert.strictEqual(driftedCmp.modifiedEntries[0].name, 'extension/dist/extension.js');

        const cliDriftFail = runReproCli(['--mode', 'compare', '--vsix-a', vsixA, '--vsix-b', vsixDrifted]);
        assert.strictEqual(cliDriftFail.status, 1, 'Drifted VSIX payload must exit 1');
        assert.match(cliDriftFail.stderr, /Functional package contents diverged/);
    });

    test('Failure paths: undeclared bundle dependency, corrupted archive, and invalid CLI args fail cleanly without side effects', () => {
        const dir = makeTempDir('gpt-repro-failures-');

        // 1. Undeclared external dependency inside bundle
        const badBundle = path.join(dir, 'extension.js');
        fs.writeFileSync(badBundle, 'const fs = require("fs"); const ext = require("undeclared-local-pkg");', 'utf8');
        const bundleCheck = reproModule.verifyBundleHasNoUndeclaredDependencies(badBundle, ['vscode']);
        assert.strictEqual(bundleCheck.passed, false);
        assert.ok(
            bundleCheck.violations.some(
                (v: { code: string; specifier?: string }) =>
                    v.code === 'UNDECLARED_BUNDLE_DEPENDENCY' && v.specifier === 'undeclared-local-pkg'
            )
        );

        // 2. Corrupted ZIP archive fails cleanly without writing files
        const badZip = path.join(dir, 'corrupted.vsix');
        fs.writeFileSync(badZip, 'not-a-valid-zip-file', 'utf8');
        assert.throws(() => reproModule.readZipEntries(badZip), /Invalid ZIP archive/);

        const cliCorrupt = runReproCli(['--mode', 'compare', '--vsix-a', badZip, '--vsix-b', badZip]);
        assert.strictEqual(cliCorrupt.status, 1);
        assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['corrupted.vsix', 'extension.js']);

        // 3. Invalid CLI mode exits 2
        const cliBadMode = runReproCli(['--mode', 'invalid-mode']);
        assert.strictEqual(cliBadMode.status, 2);
        assert.match(cliBadMode.stderr, /Invalid --mode/);
    });
});
