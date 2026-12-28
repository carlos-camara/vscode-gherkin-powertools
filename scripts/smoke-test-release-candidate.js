#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');
const cp = require('child_process');

const {
    verifyVsix,
    getDeclaredManifestResourceFiles
} = require('./verify-vsix');
const {
    collectToolchainVersions,
    computeCanonicalContentDigest,
    readZipEntries,
    resolveNodeExecutable,
    buildFreshEnvironment,
    verifyBundleHasNoUndeclaredDependencies
} = require('./verify-reproducible-build');

const REPO_ROOT = path.resolve(__dirname, '..');
const SMOKE_REPORT_FILENAME = 'smoke-test-report.json';
const MAX_RELEASE_NOTES_CHARS = 120000;

function computeFileSha256(filePath) {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex');
}

function writeFileAtomic(targetPath, content) {
    const dir = path.dirname(targetPath);
    fs.mkdirSync(dir, { recursive: true });
    const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
    try {
        fs.writeFileSync(tmpPath, content, 'utf8');
        fs.renameSync(tmpPath, targetPath);
    } catch (err) {
        if (fs.existsSync(tmpPath)) {
            try {
                fs.unlinkSync(tmpPath);
            } catch {
                // Best-effort cleanup
            }
        }
        throw err;
    }
}

function getGitState(repoRoot = REPO_ROOT) {
    const revRes = cp.spawnSync('git', ['rev-parse', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
        shell: false
    });
    if (revRes.status !== 0 || !/^[a-f0-9]{40}$/i.test(String(revRes.stdout || '').trim())) {
        throw new Error(`Unable to resolve git HEAD commit in ${repoRoot}: ${revRes.stderr || revRes.stdout}`);
    }
    const commit = revRes.stdout.trim();

    const branchRes = cp.spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
        cwd: repoRoot,
        encoding: 'utf8',
        shell: false
    });
    const branch = branchRes.status === 0 ? branchRes.stdout.trim() : 'HEAD';

    const statusRes = cp.spawnSync('git', ['status', '--porcelain', '--untracked-files=no'], {
        cwd: repoRoot,
        encoding: 'utf8',
        shell: false
    });
    const dirtyFiles = statusRes.status === 0
        ? statusRes.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
        : [];

    return {
        commit,
        branch,
        dirty: dirtyFiles.length > 0,
        dirtyFiles
    };
}

function findLocalVsCodeCli(repoRoot = REPO_ROOT) {
    const testRoot = path.join(repoRoot, '.vscode-test');
    if (fs.existsSync(testRoot)) {
        const entries = fs.readdirSync(testRoot).sort().reverse();
        for (const entry of entries) {
            if (!entry.startsWith('vscode-')) {
                continue;
            }
            const root = path.join(testRoot, entry);
            if (process.platform === 'win32') {
                const exe = path.join(root, 'Code.exe');
                const cliJs = path.join(root, 'resources', 'app', 'out', 'cli.js');
                if (fs.existsSync(exe) && fs.existsSync(cliJs)) {
                    return {
                        executable: exe,
                        baseArgs: [cliJs],
                        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', VSCODE_DEV: '' },
                        source: root
                    };
                }
            } else if (process.platform === 'darwin') {
                const bin = path.join(root, 'Visual Studio Code.app', 'Contents', 'Resources', 'app', 'bin', 'code');
                if (fs.existsSync(bin)) {
                    return { executable: bin, baseArgs: [], env: { ...process.env }, source: root };
                }
            } else {
                const bin = path.join(root, 'bin', 'code');
                if (fs.existsSync(bin)) {
                    return { executable: bin, baseArgs: [], env: { ...process.env }, source: root };
                }
            }
        }
    }

    const candidates = process.platform === 'win32' ? ['code.cmd', 'code'] : ['code'];
    for (const cmd of candidates) {
        const probe = cp.spawnSync(cmd, ['--version'], {
            encoding: 'utf8',
            shell: false,
            timeout: 5000
        });
        if (probe.status === 0) {
            return { executable: cmd, baseArgs: [], env: { ...process.env }, source: 'PATH' };
        }
    }

    return null;
}

function findPythonExecutable() {
    const candidates = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python'];
    for (const cmd of candidates) {
        const probe = cp.spawnSync(cmd, ['--version'], {
            encoding: 'utf8',
            shell: false,
            timeout: 5000
        });
        if (probe.status === 0) {
            return cmd;
        }
    }
    return null;
}

function extractReleaseNotesForVersion(changelogPath, version) {
    if (!fs.existsSync(changelogPath)) {
        throw new Error(`CHANGELOG.md not found at ${changelogPath}`);
    }
    const changelog = fs.readFileSync(changelogPath, 'utf8');
    const lines = changelog.split(/\r?\n/);
    let capturing = false;
    let matchCount = 0;
    const notes = [];

    for (const line of lines) {
        if (line.startsWith(`## [${version}]`)) {
            matchCount++;
            if (matchCount === 1) {
                capturing = true;
                continue;
            }
            capturing = false;
            continue;
        }
        if (capturing && line.startsWith('## [')) {
            capturing = false;
            continue;
        }
        if (capturing) {
            notes.push(line);
        }
    }

    if (matchCount === 0 || notes.join('\n').trim().length === 0) {
        throw new Error(`No changelog entry found for [${version}] in ${changelogPath}`);
    }
    if (matchCount > 1) {
        throw new Error(`Duplicate changelog version header found for [${version}] in ${changelogPath}`);
    }

    const extracted = notes.join('\n').trim();
    if (extracted.length > MAX_RELEASE_NOTES_CHARS) {
        throw new Error(
            `Release notes for [${version}] are ${extracted.length} characters, exceeding safe limit ${MAX_RELEASE_NOTES_CHARS}`
        );
    }
    return extracted;
}

/**
 * Strictly validates that a release candidate directory contains a fresh, consistent,
 * untampered VSIX artifact matching provenance.json, checksums.txt, release_notes.md,
 * and optional expected commit/version constraints. Read-only.
 */
function verifyCandidateFreshness(artifactDir, options = {}) {
    const violations = [];
    if (!artifactDir || !fs.existsSync(artifactDir) || !fs.statSync(artifactDir).isDirectory()) {
        violations.push({
            code: 'MISSING_ARTIFACT_DIR',
            message: `Candidate artifact directory does not exist: ${artifactDir || '(empty)'}.`
        });
        return { passed: false, violations, provenance: null, vsixPath: null };
    }

    const provenancePath = path.join(artifactDir, 'provenance.json');
    const checksumsPath = path.join(artifactDir, 'checksums.txt');
    const releaseNotesPath = path.join(artifactDir, 'release_notes.md');

    for (const [name, filePath] of [
        ['provenance.json', provenancePath],
        ['checksums.txt', checksumsPath],
        ['release_notes.md', releaseNotesPath]
    ]) {
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
            violations.push({
                code: 'MISSING_ARTIFACT',
                artifact: name,
                message: `Required release candidate file '${name}' is missing.`
            });
        }
    }

    if (violations.length > 0) {
        return { passed: false, violations, provenance: null, vsixPath: null };
    }

    if (fs.readFileSync(releaseNotesPath, 'utf8').trim().length === 0) {
        violations.push({
            code: 'EMPTY_ARTIFACT',
            artifact: 'release_notes.md',
            message: 'release_notes.md is empty.'
        });
    }

    let provenance;
    try {
        provenance = JSON.parse(fs.readFileSync(provenancePath, 'utf8'));
    } catch (err) {
        violations.push({
            code: 'INVALID_PROVENANCE',
            message: `Failed to parse provenance.json: ${err.message}`
        });
        return { passed: false, violations, provenance: null, vsixPath: null };
    }

    if (
        !provenance ||
        typeof provenance !== 'object' ||
        typeof provenance.version !== 'string' ||
        typeof provenance.tag !== 'string' ||
        typeof provenance.vsixName !== 'string' ||
        !/^[a-f0-9]{64}$/i.test(String(provenance.sha256 || '')) ||
        !/^[a-f0-9]{40}$/i.test(String(provenance.commit || ''))
    ) {
        violations.push({
            code: 'INVALID_PROVENANCE',
            message: 'provenance.json is missing required fields (version, tag, vsixName, 64-hex sha256, 40-hex commit).'
        });
        return { passed: false, violations, provenance: null, vsixPath: null };
    }

    if (options.expectedVersion && provenance.version !== options.expectedVersion) {
        violations.push({
            code: 'STALE_VERSION',
            message: `Candidate version '${provenance.version}' does not match expected version '${options.expectedVersion}'.`
        });
    }

    if (provenance.tag !== `v${provenance.version}`) {
        violations.push({
            code: 'TAG_MISMATCH',
            message: `Provenance tag '${provenance.tag}' does not match 'v${provenance.version}'.`
        });
    }

    if (options.expectedCommit && provenance.commit.toLowerCase() !== String(options.expectedCommit).toLowerCase()) {
        violations.push({
            code: 'STALE_COMMIT',
            message: `Candidate artifact commit '${provenance.commit}' is stale (expected '${options.expectedCommit}'). Rebuild and re-smoke-test from the target commit.`
        });
    }

    if (path.basename(provenance.vsixName) !== provenance.vsixName || !provenance.vsixName.endsWith('.vsix')) {
        violations.push({
            code: 'INVALID_VSIX_NAME',
            message: `Unsafe or invalid vsixName in provenance.json: '${provenance.vsixName}'.`
        });
        return { passed: false, violations, provenance, vsixPath: null };
    }

    const vsixPath = path.join(artifactDir, provenance.vsixName);
    if (!fs.existsSync(vsixPath) || !fs.statSync(vsixPath).isFile() || fs.statSync(vsixPath).size === 0) {
        violations.push({
            code: 'MISSING_ARTIFACT',
            artifact: provenance.vsixName,
            message: `Candidate VSIX '${provenance.vsixName}' is missing or empty.`
        });
        return { passed: false, violations, provenance, vsixPath };
    }

    const actualSha256 = computeFileSha256(vsixPath);
    if (actualSha256.toLowerCase() !== provenance.sha256.toLowerCase()) {
        violations.push({
            code: 'STALE_ARTIFACT_HASH',
            artifact: provenance.vsixName,
            message: `VSIX SHA-256 mismatch (provenance=${provenance.sha256}, actual=${actualSha256}). Artifact is stale or modified.`
        });
    }

    const checksumText = fs.readFileSync(checksumsPath, 'utf8').trim();
    const expectedChecksumLine = `${provenance.sha256.toLowerCase()}  ${provenance.vsixName}`;
    if (!checksumText.toLowerCase().includes(expectedChecksumLine.toLowerCase())) {
        violations.push({
            code: 'CHECKSUM_MISMATCH',
            artifact: 'checksums.txt',
            message: `checksums.txt does not match recorded SHA-256 for '${provenance.vsixName}'.`
        });
    }

    if (provenance.contentDigest) {
        try {
            const entries = readZipEntries(vsixPath);
            const actualDigest = computeCanonicalContentDigest(entries);
            if (actualDigest.toLowerCase() !== String(provenance.contentDigest).toLowerCase()) {
                violations.push({
                    code: 'STALE_CONTENT_DIGEST',
                    artifact: provenance.vsixName,
                    message: `VSIX canonical contentDigest mismatch (provenance=${provenance.contentDigest}, actual=${actualDigest}).`
                });
            }
        } catch (err) {
            violations.push({
                code: 'CORRUPT_VSIX',
                artifact: provenance.vsixName,
                message: `Failed to read candidate VSIX ZIP archive: ${err.message}`
            });
        }
    }

    return {
        passed: violations.length === 0,
        violations,
        provenance: {
            ...provenance,
            actualSha256
        },
        vsixPath
    };
}

/**
 * Verifies that a candidate directory has both a fresh, untampered VSIX candidate
 * AND a passing smoke-test-report.json cryptographically bound to that exact VSIX.
 * Strictly read-only.
 */
function verifySmokeReport(artifactDir, options = {}) {
    const freshness = verifyCandidateFreshness(artifactDir, options);
    const violations = [...freshness.violations];

    if (!freshness.provenance) {
        return { passed: false, violations, provenance: null, report: null };
    }

    const reportPath = path.join(artifactDir, SMOKE_REPORT_FILENAME);
    if (!fs.existsSync(reportPath) || !fs.statSync(reportPath).isFile()) {
        violations.push({
            code: 'MISSING_SMOKE_REPORT',
            artifact: SMOKE_REPORT_FILENAME,
            message: `Required '${SMOKE_REPORT_FILENAME}' is missing. Run smoke tests against the exact candidate VSIX before release.`
        });
        return { passed: false, violations, provenance: freshness.provenance, report: null };
    }

    let report;
    try {
        report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    } catch (err) {
        violations.push({
            code: 'INVALID_SMOKE_REPORT',
            artifact: SMOKE_REPORT_FILENAME,
            message: `Failed to parse ${SMOKE_REPORT_FILENAME}: ${err.message}`
        });
        return { passed: false, violations, provenance: freshness.provenance, report: null };
    }

    const prov = freshness.provenance;
    if (report.vsixName !== prov.vsixName) {
        violations.push({
            code: 'STALE_SMOKE_REPORT',
            artifact: SMOKE_REPORT_FILENAME,
            message: `Smoke report VSIX name '${report.vsixName}' does not match candidate '${prov.vsixName}'.`
        });
    }
    if (String(report.version || '') !== prov.version) {
        violations.push({
            code: 'STALE_SMOKE_REPORT',
            artifact: SMOKE_REPORT_FILENAME,
            message: `Smoke report version '${report.version}' does not match candidate '${prov.version}'.`
        });
    }
    if (String(report.commit || '').toLowerCase() !== prov.commit.toLowerCase()) {
        violations.push({
            code: 'STALE_SMOKE_REPORT',
            artifact: SMOKE_REPORT_FILENAME,
            message: `Smoke report commit '${report.commit}' does not match candidate commit '${prov.commit}'. Re-run smoke tests on the rebuilt candidate.`
        });
    }
    if (String(report.sha256 || '').toLowerCase() !== prov.sha256.toLowerCase()) {
        violations.push({
            code: 'STALE_SMOKE_REPORT',
            artifact: SMOKE_REPORT_FILENAME,
            message: `Smoke report SHA-256 '${report.sha256}' does not match candidate VSIX SHA-256 '${prov.sha256}'. Candidate was rebuilt and must be re-tested.`
        });
    }
    if (
        prov.contentDigest &&
        report.contentDigest &&
        String(report.contentDigest).toLowerCase() !== String(prov.contentDigest).toLowerCase()
    ) {
        violations.push({
            code: 'STALE_SMOKE_REPORT',
            artifact: SMOKE_REPORT_FILENAME,
            message: `Smoke report contentDigest '${report.contentDigest}' does not match candidate '${prov.contentDigest}'.`
        });
    }
    if (report.status !== 'passed') {
        violations.push({
            code: 'SMOKE_TEST_FAILED',
            artifact: SMOKE_REPORT_FILENAME,
            message: `Candidate smoke test status is '${report.status || 'unknown'}' (must be 'passed').`
        });
    }
    if (!Array.isArray(report.checks) || report.checks.length === 0) {
        violations.push({
            code: 'INVALID_SMOKE_REPORT',
            artifact: SMOKE_REPORT_FILENAME,
            message: 'Smoke test report must contain at least one executed check.'
        });
    } else {
        for (const check of report.checks) {
            if (!check || check.passed !== true) {
                violations.push({
                    code: 'SMOKE_TEST_FAILED',
                    artifact: SMOKE_REPORT_FILENAME,
                    check: check && check.id ? check.id : 'unknown',
                    message: `Smoke check '${check && check.id ? check.id : 'unknown'}' did not pass: ${check && check.detail ? check.detail : 'failed'}`
                });
            }
        }
    }

    return {
        passed: violations.length === 0,
        violations,
        provenance: prov,
        report
    };
}

function extractZipToDir(vsixPath, targetDir) {
    const entries = readZipEntries(vsixPath);
    for (const entry of entries) {
        const outPath = path.join(targetDir, ...entry.name.split('/'));
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, entry.payload);
    }
}

/**
 * Builds a Release Candidate VSIX from the current recorded git commit into `outDir`,
 * records provenance.json, checksums.txt, and release_notes.md, and invalidates any
 * prior smoke-test-report.json so a rebuilt candidate must always be re-tested.
 */
function buildReleaseCandidate(options = {}) {
    const repoRoot = options.repoRoot || REPO_ROOT;
    const outDir = path.resolve(options.outDir || repoRoot);
    const allowDirty = Boolean(options.allowDirty);
    const skipBuild = Boolean(options.skipBuild);

    const gitState = getGitState(repoRoot);
    if (gitState.dirty && !allowDirty) {
        return {
            passed: false,
            violations: [
                {
                    code: 'DIRTY_WORKING_TREE',
                    message: `Refusing to build release candidate from unfrozen working tree (${gitState.dirtyFiles.length} modified tracked file(s)). Commit or stash changes first, or pass --allow-dirty for local dry-runs.`
                }
            ],
            provenance: null,
            vsixPath: null
        };
    }

    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    const version = String(options.expectedVersion || pkg.version);
    const tag = `v${version}`;
    const vsixName = `gherkin-powertools-${version}.vsix`;
    const vsixPath = path.join(outDir, vsixName);

    fs.mkdirSync(outDir, { recursive: true });

    // Record and invalidate any prior smoke-test report before rebuilding
    const priorSmokePath = path.join(outDir, SMOKE_REPORT_FILENAME);
    let invalidatedPriorSmokeReport = false;
    let priorSmokeSha256 = null;
    if (fs.existsSync(priorSmokePath)) {
        try {
            const priorReport = JSON.parse(fs.readFileSync(priorSmokePath, 'utf8'));
            priorSmokeSha256 = priorReport && priorReport.sha256 ? String(priorReport.sha256) : null;
        } catch {
            // Ignore unreadable prior report; remove it regardless
        }
        fs.unlinkSync(priorSmokePath);
        invalidatedPriorSmokeReport = true;
    }

    const nodeExec = resolveNodeExecutable();
    const env = buildFreshEnvironment();

    if (!skipBuild) {
        const buildRes = cp.spawnSync(nodeExec, [path.join(repoRoot, 'esbuild.js'), '--production'], {
            cwd: repoRoot,
            encoding: 'utf8',
            env
        });
        if (buildRes.status !== 0) {
            return {
                passed: false,
                violations: [
                    {
                        code: 'BUILD_FAILED',
                        message: `Production esbuild failed: ${(buildRes.stderr || buildRes.stdout || '').trim()}`
                    }
                ],
                provenance: null,
                vsixPath: null
            };
        }
    }

    const vsceBin = path.join(repoRoot, 'node_modules', '@vscode', 'vsce', 'vsce');
    const pkgRes = cp.spawnSync(
        nodeExec,
        [vsceBin, 'package', '--no-dependencies', '--skip-license', '--out', vsixPath],
        {
            cwd: repoRoot,
            encoding: 'utf8',
            env
        }
    );
    if (pkgRes.status !== 0 || !fs.existsSync(vsixPath)) {
        return {
            passed: false,
            violations: [
                {
                    code: 'PACKAGE_FAILED',
                    message: `vsce package failed: ${(pkgRes.stderr || pkgRes.stdout || '').trim()}`
                }
            ],
            provenance: null,
            vsixPath: null
        };
    }

    const releaseNotes = extractReleaseNotesForVersion(path.join(repoRoot, 'CHANGELOG.md'), version);
    const entries = readZipEntries(vsixPath);
    const sha256 = computeFileSha256(vsixPath);
    const contentDigest = computeCanonicalContentDigest(entries);
    const toolchain = collectToolchainVersions(repoRoot);

    const provenance = {
        version,
        tag,
        vsixName,
        sha256,
        contentDigest,
        commit: gitState.commit,
        branch: gitState.branch,
        dirty: gitState.dirty,
        builtAt: new Date().toISOString(),
        toolchain
    };

    writeFileAtomic(path.join(outDir, 'release_notes.md'), releaseNotes);
    writeFileAtomic(path.join(outDir, 'checksums.txt'), `${sha256}  ${vsixName}\n`);
    writeFileAtomic(path.join(outDir, 'provenance.json'), JSON.stringify(provenance, null, 2));

    return {
        passed: true,
        violations: [],
        provenance,
        vsixPath,
        artifactDir: outDir,
        invalidatedPriorSmokeReport,
        priorSmokeSha256
    };
}

/**
 * Installs the exact verified Release Candidate VSIX into an isolated clean VS Code
 * profile, runs end-to-end packaging/runtime smoke tests against that installed copy,
 * cleans up all temporary directories in `finally`, and optionally writes a hash-bound
 * `smoke-test-report.json`.
 */
function runReleaseCandidateSmokeTests(options = {}) {
    const repoRoot = options.repoRoot || REPO_ROOT;
    const artifactDir = path.resolve(options.artifactDir || repoRoot);
    const writeReport = Boolean(options.writeReport);
    const requireVsCodeCli = Boolean(options.requireVsCodeCli);
    const smokeRunner = typeof options.smokeRunner === 'function' ? options.smokeRunner : null;

    const freshness = verifyCandidateFreshness(artifactDir, {
        expectedCommit: options.expectedCommit,
        expectedVersion: options.expectedVersion
    });

    if (!freshness.passed) {
        return {
            passed: false,
            violations: freshness.violations,
            provenance: freshness.provenance,
            report: null
        };
    }

    const prov = freshness.provenance;
    const vsixPath = freshness.vsixPath;
    const checks = [];
    const violations = [];
    let installMethod = 'none';
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-rc-smoke-'));

    const recordCheck = (id, passed, detail) => {
        checks.push({ id, passed: Boolean(passed), detail: String(detail || '') });
        if (!passed) {
            violations.push({
                code: 'SMOKE_CHECK_FAILED',
                check: id,
                message: `Smoke check '${id}' failed: ${detail}`
            });
        }
    };

    try {
        if (smokeRunner) {
            const customResult = smokeRunner({
                repoRoot,
                artifactDir,
                vsixPath,
                provenance: prov,
                tempRoot
            });
            installMethod = customResult.installMethod || 'custom';
            for (const c of customResult.checks || []) {
                recordCheck(c.id, c.passed, c.detail);
            }
        } else {
            // 1. VSIX archive integrity, manifest asset allowlist, and secret scan
            const auditReportPath = path.join(tempRoot, 'vsix-audit.md');
            const auditRes = verifyVsix(vsixPath, auditReportPath);
            recordCheck(
                'vsix-integrity',
                auditRes.checksPassed,
                auditRes.checksPassed
                    ? `${auditRes.totalFileCount} files, ${auditRes.compressedSizeBytes} bytes compressed`
                    : JSON.stringify(auditRes.violations)
            );

            // 2. Install exact VSIX into an isolated clean VS Code profile
            const userDataDir = path.join(tempRoot, 'User Data');
            const extensionsDir = path.join(tempRoot, 'My Extensions');
            let installedExtDir = null;
            const codeCli = findLocalVsCodeCli(repoRoot);

            if (codeCli) {
                installMethod = 'vscode-cli';
                const spawnOpts = {
                    cwd: tempRoot,
                    encoding: 'utf8',
                    shell: false,
                    env: codeCli.env,
                    timeout: 60000
                };
                const installRes = cp.spawnSync(
                    codeCli.executable,
                    [
                        ...codeCli.baseArgs,
                        '--user-data-dir', userDataDir,
                        '--extensions-dir', extensionsDir,
                        '--install-extension', vsixPath,
                        '--force'
                    ],
                    spawnOpts
                );
                if (installRes.status !== 0) {
                    recordCheck(
                        'isolated-vsix-install',
                        false,
                        `VS Code CLI install exited ${installRes.status}: ${(installRes.stderr || installRes.stdout || '').trim()}`
                    );
                } else {
                    const listRes = cp.spawnSync(
                        codeCli.executable,
                        [
                            ...codeCli.baseArgs,
                            '--user-data-dir', userDataDir,
                            '--extensions-dir', extensionsDir,
                            '--list-extensions',
                            '--show-versions'
                        ],
                        spawnOpts
                    );
                    const expectedExtToken = `carloscamara.vscode-gherkin-powertools@${prov.version}`;
                    const listedOk =
                        listRes.status === 0 &&
                        String(listRes.stdout || '').toLowerCase().includes(expectedExtToken.toLowerCase());
                    const unpackedName = fs.existsSync(extensionsDir)
                        ? fs.readdirSync(extensionsDir).find((n) => n.toLowerCase().startsWith('carloscamara.vscode-gherkin-powertools-'))
                        : null;
                    if (unpackedName) {
                        installedExtDir = path.join(extensionsDir, unpackedName);
                    }
                    recordCheck(
                        'isolated-vsix-install',
                        listedOk && Boolean(installedExtDir),
                        listedOk && installedExtDir
                            ? `Installed ${expectedExtToken} cleanly in isolated profile (${codeCli.source})`
                            : `Extension '${expectedExtToken}' not found after install (stdout: ${(listRes.stdout || '').trim()})`
                    );
                }
            } else if (requireVsCodeCli) {
                installMethod = 'vscode-cli-missing';
                recordCheck(
                    'isolated-vsix-install',
                    false,
                    'VS Code CLI not found in .vscode-test/ or PATH (required by --require-vscode-cli).'
                );
            } else {
                installMethod = 'extracted-archive';
                const extractedRoot = path.join(tempRoot, 'extracted');
                extractZipToDir(vsixPath, extractedRoot);
                installedExtDir = path.join(extractedRoot, 'extension');
                recordCheck(
                    'isolated-vsix-install',
                    fs.existsSync(path.join(installedExtDir, 'package.json')),
                    'VS Code CLI unavailable; extracted exact VSIX archive into isolated directory outside source tree'
                );
            }

            // 3. Verify all manifest-declared assets inside the installed extension directory
            if (installedExtDir && fs.existsSync(path.join(installedExtDir, 'package.json'))) {
                const installedPkg = JSON.parse(fs.readFileSync(path.join(installedExtDir, 'package.json'), 'utf8'));
                const declaredResources = getDeclaredManifestResourceFiles(installedPkg);
                const missingResources = [];
                for (const archiveRelPath of declaredResources) {
                    const rel = archiveRelPath.replace(/^extension\//, '');
                    const full = path.join(installedExtDir, ...rel.split('/'));
                    if (!fs.existsSync(full) || fs.statSync(full).size === 0) {
                        missingResources.push(rel);
                    }
                }
                const versionMatch = installedPkg.version === prov.version;
                recordCheck(
                    'installed-manifest-and-assets',
                    versionMatch && missingResources.length === 0,
                    versionMatch && missingResources.length === 0
                        ? `Verified ${declaredResources.length} declared manifest assets for v${installedPkg.version}`
                        : `Version match=${versionMatch}; missing assets: ${missingResources.join(', ')}`
                );

                // 4. Verify installed dist/extension.js parses in V8 and has zero undeclared external deps
                const bundlePath = path.join(installedExtDir, 'dist', 'extension.js');
                try {
                    const bundleCode = fs.readFileSync(bundlePath, 'utf8');
                    new vm.Script(bundleCode, { filename: bundlePath });
                    const depAudit = verifyBundleHasNoUndeclaredDependencies(bundlePath, ['vscode']);
                    recordCheck(
                        'bundle-syntax-and-isolation',
                        depAudit.passed,
                        depAudit.passed
                            ? `dist/extension.js (${bundleCode.length} chars) parsed cleanly with only ['vscode'] external`
                            : `Unexpected external requires: ${JSON.stringify(depAudit.violations)}`
                    );
                } catch (err) {
                    recordCheck('bundle-syntax-and-isolation', false, `Bundle verification error: ${err.message}`);
                }

                // 5. Verify installed bundled Python Behave formatter compiles & imports cleanly
                const formatterPath = path.join(installedExtDir, 'assets', 'vscode_behave_formatter.py');
                const pythonBin = findPythonExecutable();
                if (!fs.existsSync(formatterPath)) {
                    recordCheck('bundled-python-formatter', false, 'Installed assets/vscode_behave_formatter.py missing');
                } else if (pythonBin) {
                    const pyScript = [
                        'import importlib.util, py_compile, sys, types',
                        'if importlib.util.find_spec("behave") is None:',
                        '    b = types.ModuleType("behave")',
                        '    bf = types.ModuleType("behave.formatter")',
                        '    bfb = types.ModuleType("behave.formatter.base")',
                        '    bfb.Formatter = type("Formatter", (), {})',
                        '    sys.modules.update({"behave": b, "behave.formatter": bf, "behave.formatter.base": bfb})',
                        'import vscode_behave_formatter',
                        'py_compile.compile(vscode_behave_formatter.__file__, doraise=True)',
                        'print(hasattr(vscode_behave_formatter, "VSCodeFormatter"))'
                    ].join('\n');
                    const pyRes = cp.spawnSync(pythonBin, ['-c', pyScript], {
                        cwd: tempRoot,
                        encoding: 'utf8',
                        shell: false,
                        env: {
                            ...process.env,
                            PYTHONPATH: path.join(installedExtDir, 'assets'),
                            PYTHONDONTWRITEBYTECODE: '1'
                        },
                        timeout: 15000
                    });
                    const pyOk = pyRes.status === 0 && pyRes.stdout.trim() === 'True';
                    recordCheck(
                        'bundled-python-formatter',
                        pyOk,
                        pyOk
                            ? `Compiled and imported VSCodeFormatter via ${pythonBin}`
                            : `Python check failed (exit=${pyRes.status}): ${(pyRes.stderr || pyRes.stdout || '').trim()}`
                    );
                } else {
                    recordCheck(
                        'bundled-python-formatter',
                        true,
                        'Python binary not present in environment; verified formatter file exists in installed package'
                    );
                }

                // 5b. Verify installed bundled pytest-bdd collector & reporter plugins compile, import, and expose versioned protocol
                const collectorPath = path.join(installedExtDir, 'assets', 'vscode_pytest_bdd_collector.py');
                const reporterPath = path.join(installedExtDir, 'assets', 'vscode_pytest_bdd_reporter.py');
                if (!fs.existsSync(collectorPath) || !fs.existsSync(reporterPath)) {
                    recordCheck(
                        'bundled-python-pytest-bdd-plugins',
                        false,
                        'Installed assets/vscode_pytest_bdd_collector.py or vscode_pytest_bdd_reporter.py missing'
                    );
                } else if (pythonBin) {
                    const pytestPluginsScript = [
                        'import py_compile',
                        'import vscode_pytest_bdd_collector as c',
                        'import vscode_pytest_bdd_reporter as r',
                        'py_compile.compile(c.__file__, doraise=True)',
                        'py_compile.compile(r.__file__, doraise=True)',
                        'ok = (c.SCHEMA_VERSION == 1 and r.SCHEMA_VERSION == 1 and callable(c.pytest_configure) and callable(r.pytest_configure))',
                        'print(ok)'
                    ].join('\n');
                    const pyPluginsRes = cp.spawnSync(pythonBin, ['-c', pytestPluginsScript], {
                        cwd: tempRoot,
                        encoding: 'utf8',
                        shell: false,
                        env: {
                            ...process.env,
                            PYTHONPATH: path.join(installedExtDir, 'assets'),
                            PYTHONDONTWRITEBYTECODE: '1'
                        },
                        timeout: 15000
                    });
                    const pluginsOk = pyPluginsRes.status === 0 && pyPluginsRes.stdout.trim() === 'True';
                    recordCheck(
                        'bundled-python-pytest-bdd-plugins',
                        pluginsOk,
                        pluginsOk
                            ? `Compiled and imported pytest-bdd collector & reporter (SCHEMA_VERSION=1) via ${pythonBin}`
                            : `pytest-bdd plugin check failed (exit=${pyPluginsRes.status}): ${(pyPluginsRes.stderr || pyPluginsRes.stdout || '').trim()}`
                    );
                } else {
                    recordCheck(
                        'bundled-python-pytest-bdd-plugins',
                        true,
                        'Python binary not present in environment; verified pytest-bdd plugin files exist in installed package'
                    );
                }
            } else {
                recordCheck(
                    'installed-manifest-and-assets',
                    false,
                    'Installed extension directory or package.json missing after VSIX install'
                );
            }

            // 6. Standalone CLI SARIF smoke test (when CLI bundle exists in repo)
            const cliCandidates = [
                path.join(repoRoot, 'dist-cli', 'cli.js'),
                path.join(repoRoot, 'dist', 'cli.js')
            ];
            const cliBundle = cliCandidates.find((p) => fs.existsSync(p));
            if (cliBundle) {
                const sampleDir = path.join(tempRoot, 'cli-smoke-workspace');
                fs.mkdirSync(sampleDir, { recursive: true });
                fs.writeFileSync(
                    path.join(sampleDir, 'smoke.feature'),
                    'Feature: RC Smoke\n  Scenario: Basic check\n    Given a release candidate\n    Then smoke tests pass\n',
                    'utf8'
                );
                const nodeExec = resolveNodeExecutable();
                const sarifRes = cp.spawnSync(
                    nodeExec,
                    [cliBundle, 'analyze', '--format', 'sarif', '--fail-on', 'none'],
                    {
                        cwd: sampleDir,
                        encoding: 'utf8',
                        shell: false,
                        timeout: 15000
                    }
                );
                let sarifValid = false;
                let sarifDetail = '';
                if (sarifRes.status === 0) {
                    try {
                        const parsed = JSON.parse(sarifRes.stdout);
                        sarifValid = parsed && parsed.version === '2.1.0' && Array.isArray(parsed.runs);
                        sarifDetail = sarifValid
                            ? `CLI (${path.relative(repoRoot, cliBundle)}) emitted valid SARIF 2.1.0`
                            : 'CLI output was not valid SARIF 2.1.0 JSON';
                    } catch (err) {
                        sarifDetail = `Failed to parse CLI SARIF JSON: ${err.message}`;
                    }
                } else {
                    sarifDetail = `CLI exited ${sarifRes.status}: ${(sarifRes.stderr || sarifRes.stdout || '').trim()}`;
                }
                recordCheck('standalone-cli-sarif', sarifValid, sarifDetail);
            }
        }
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }

    const allPassed = violations.length === 0 && checks.length > 0 && checks.every((c) => c.passed);
    const report = {
        schemaVersion: 1,
        status: allPassed ? 'passed' : 'failed',
        testedAt: new Date().toISOString(),
        version: prov.version,
        tag: prov.tag,
        commit: prov.commit,
        vsixName: prov.vsixName,
        sha256: prov.sha256,
        contentDigest: prov.contentDigest || null,
        installMethod,
        checks,
        violations
    };

    if (writeReport) {
        const reportPath = path.join(artifactDir, SMOKE_REPORT_FILENAME);
        writeFileAtomic(reportPath, JSON.stringify(report, null, 2));
    }

    return {
        passed: allPassed,
        violations,
        provenance: prov,
        report
    };
}

function parseCliArgs(argv) {
    const args = {
        mode: 'verify',
        artifactDir: REPO_ROOT,
        outDir: null,
        expectedCommit: null,
        expectedVersion: null,
        writeReport: false,
        allowDirty: false,
        skipBuild: false,
        requireVsCodeCli: false,
        json: false
    };

    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (token === '--mode' && argv[i + 1]) {
            args.mode = argv[++i];
        } else if (token === '--artifact-dir' && argv[i + 1]) {
            args.artifactDir = path.resolve(argv[++i]);
        } else if (token === '--out-dir' && argv[i + 1]) {
            args.outDir = path.resolve(argv[++i]);
        } else if (token === '--expected-commit' && argv[i + 1]) {
            args.expectedCommit = argv[++i];
        } else if (token === '--expected-version' && argv[i + 1]) {
            args.expectedVersion = argv[++i];
        } else if (token === '--write-report') {
            args.writeReport = true;
        } else if (token === '--allow-dirty') {
            args.allowDirty = true;
        } else if (token === '--skip-build') {
            args.skipBuild = true;
        } else if (token === '--require-vscode-cli') {
            args.requireVsCodeCli = true;
        } else if (token === '--json') {
            args.json = true;
        } else {
            throw new Error(`Unknown CLI argument: ${token}`);
        }
    }

    if (!['build', 'smoke', 'verify'].includes(args.mode)) {
        throw new Error(`Unsupported --mode '${args.mode}'. Expected 'build', 'smoke', or 'verify'.`);
    }

    return args;
}

function main() {
    let args;
    try {
        args = parseCliArgs(process.argv.slice(2));
    } catch (err) {
        console.error(`[rc-smoke] ERROR: ${err.message}`);
        process.exit(2);
    }

    let result;
    if (args.mode === 'build') {
        result = buildReleaseCandidate({
            repoRoot: REPO_ROOT,
            outDir: args.outDir || args.artifactDir,
            expectedVersion: args.expectedVersion,
            allowDirty: args.allowDirty,
            skipBuild: args.skipBuild
        });
    } else if (args.mode === 'smoke') {
        result = runReleaseCandidateSmokeTests({
            repoRoot: REPO_ROOT,
            artifactDir: args.artifactDir,
            expectedCommit: args.expectedCommit,
            expectedVersion: args.expectedVersion,
            writeReport: args.writeReport,
            requireVsCodeCli: args.requireVsCodeCli
        });
    } else {
        result = verifySmokeReport(args.artifactDir, {
            expectedCommit: args.expectedCommit,
            expectedVersion: args.expectedVersion
        });
    }

    if (args.json) {
        console.log(JSON.stringify(result, null, 2));
    } else if (result.passed) {
        const prov = result.provenance;
        if (args.mode === 'build') {
            console.log(
                `[rc-smoke] BUILT ${prov.vsixName} (commit=${prov.commit.slice(0, 12)}, sha256=${prov.sha256}, contentDigest=${prov.contentDigest})`
            );
        } else {
            const checkCount = result.report && Array.isArray(result.report.checks) ? result.report.checks.length : 0;
            console.log(
                `[rc-smoke] PASS (${args.mode}: ${prov.vsixName}, commit=${prov.commit.slice(0, 12)}, sha256=${prov.sha256}, checks=${checkCount})`
            );
        }
    } else {
        console.error(`[rc-smoke] FAIL (${args.mode}):`);
        for (const v of result.violations || []) {
            console.error(`  - [${v.code}] ${v.message}`);
        }
    }

    process.exit(result.passed ? 0 : 1);
}

if (require.main === module) {
    main();
}

module.exports = {
    SMOKE_REPORT_FILENAME,
    computeFileSha256,
    getGitState,
    findLocalVsCodeCli,
    findPythonExecutable,
    extractReleaseNotesForVersion,
    verifyCandidateFreshness,
    verifySmokeReport,
    buildReleaseCandidate,
    runReleaseCandidateSmokeTests,
    parseCliArgs
};
