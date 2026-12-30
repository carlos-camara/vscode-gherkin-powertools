#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const { readZipEntryText } = require('./verify-reproducible-build');
const { evaluateReleaseQualityGate } = require('./release-quality-gate');
const { findLocalVsCodeCli, verifySmokeReport } = require('./smoke-test-release-candidate');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_RUNBOOK_PATH = path.join(REPO_ROOT, 'docs', 'release_recovery.md');
const DEFAULT_WORKFLOW_PATH = path.join(REPO_ROOT, '.github', 'workflows', 'release.yml');

const REQUIRED_RUNBOOK_CHECKS = [
    { id: 'owners', label: 'Roles and Owners section', pattern: /^##\s+Roles and Owners\b/m },
    { id: 'stop-publish', label: 'Stop-Publish procedure', pattern: /^##\s+1\.\s+Stop-Publish Procedure\b/m },
    { id: 'triage', label: 'Post-Release Regression Triage section', pattern: /^##\s+2\.\s+Post-Release Regression Triage\b/m },
    { id: 'previous-install', label: 'Previous-Version Rollback section', pattern: /^##\s+3\.\s+Previous-Version Rollback\b/m },
    { id: 'unavailable-artifact', label: 'Unavailable Previous Artifact fallback', pattern: /^##\s+4\.\s+Handling an Unavailable or Corrupted Previous Artifact\b/m },
    { id: 'corrective-release', label: 'Forward Corrective Patch Release section', pattern: /^##\s+5\.\s+Forward Corrective Patch Release\b/m },
    { id: 'cmd-cancel', label: 'Verified gh run cancel command', pattern: /\bgh run cancel\b/ },
    { id: 'cmd-download', label: 'Verified gh release download command', pattern: /\bgh release download\b/ },
    { id: 'cmd-install-ext', label: 'Verified VS Code --install-extension rollback command', pattern: /--install-extension\b/ },
    { id: 'cmd-worktree', label: 'Verified git worktree tag-rebuild fallback command', pattern: /\bgit worktree add\b/ }
];

function computeFileSha256(filePath) {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex');
}

function parseSemver(version) {
    const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(version || '').trim());
    if (!match) {
        return null;
    }
    return {
        major: Number(match[1]),
        minor: Number(match[2]),
        patch: Number(match[3])
    };
}

function compareSemver(a, b) {
    const pa = parseSemver(a);
    const pb = parseSemver(b);
    if (!pa || !pb) {
        return null;
    }
    if (pa.major !== pb.major) return pa.major - pb.major;
    if (pa.minor !== pb.minor) return pa.minor - pb.minor;
    return pa.patch - pb.patch;
}

function computeNextPatchVersion(version) {
    const parsed = parseSemver(version);
    if (!parsed) {
        return null;
    }
    return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`;
}

/**
 * Audits docs/release_recovery.md to ensure required owners, rollback scenarios,
 * and verified commands remain documented. Read-only.
 */
function auditRecoveryRunbook(docContent) {
    const violations = [];
    if (typeof docContent !== 'string' || docContent.trim().length === 0) {
        return {
            passed: false,
            violations: [{ code: 'EMPTY_RUNBOOK', message: 'Release recovery runbook is empty.' }]
        };
    }

    for (const req of REQUIRED_RUNBOOK_CHECKS) {
        if (!req.pattern.test(docContent)) {
            violations.push({
                code: 'MISSING_RUNBOOK_SECTION',
                section: req.id,
                message: `Release recovery runbook is missing required element: ${req.label}.`
            });
        }
    }

    return {
        passed: violations.length === 0,
        violations
    };
}

/**
 * Evaluates a candidate directory for stop-publish readiness.
 * Returns stopPublishRequired=true and publishBlocked=true when the candidate fails
 * quality gate or smoke checks, without mutating any candidate files.
 */
function evaluateBadCandidateStopPublish(artifactDir, options = {}) {
    const workflowPath = options.workflowPath || DEFAULT_WORKFLOW_PATH;
    const requiredJobs = Array.isArray(options.requiredJobs) && options.requiredJobs.length > 0
        ? options.requiredJobs
        : ['build-and-validate'];
    const jobResults = options.jobResults || { 'build-and-validate': 'success' };

    const matrixReportsDir = options.matrixReportsDir || options.matrixReportDir;
    const gateEval = evaluateReleaseQualityGate({
        mode: 'gate',
        workflowPath,
        artifactDir,
        expectedVersion: options.expectedVersion,
        expectedCommit: options.expectedCommit,
        requireSmokeReport: true,
        requireMatrixReports: Boolean(options.requireMatrixReports),
        matrixReportsDir,
        requiredJobs,
        jobResults
    });

    const smokeEval = verifySmokeReport(artifactDir, {
        expectedVersion: options.expectedVersion,
        expectedCommit: options.expectedCommit
    });

    const publishBlocked = !gateEval.ready || !smokeEval.passed;
    const violations = [];
    const seen = new Set();
    for (const v of [...gateEval.violations, ...smokeEval.violations]) {
        const key = `${v.code}:${v.message}`;
        if (!seen.has(key)) {
            seen.add(key);
            violations.push(v);
        }
    }

    const actions = publishBlocked
        ? [
            'gh run list --workflow release.yml --limit 5',
            'gh run cancel <run-id>',
            'Halt manual VS Code Marketplace and npm CLI publication',
            'Fix root cause on branch, rebuild candidate from new SHA, and re-run smoke tests'
        ]
        : ['Candidate passed release gate and smoke verification; safe to proceed with release checklist'];

    return {
        publishBlocked,
        stopPublishRequired: publishBlocked,
        gateReady: gateEval.ready,
        smokePassed: smokeEval.passed,
        violations,
        actions
    };
}

/**
 * Verifies a previous stable VSIX artifact before rollback installation.
 * Rejects unavailable, empty, corrupted, checksum-mismatched, or non-older versions
 * without mutating any files.
 */
function verifyRollbackArtifact(vsixPath, options = {}) {
    const violations = [];
    if (!vsixPath || !fs.existsSync(vsixPath)) {
        violations.push({
            code: 'UNAVAILABLE_ROLLBACK_ARTIFACT',
            message: `Previous stable VSIX artifact is unavailable at '${vsixPath || '(empty)'}'. Use the immutable Git tag rebuild fallback instead of installing an unverified package.`
        });
        return { passed: false, violations, artifact: null };
    }

    const stat = fs.statSync(vsixPath);
    if (!stat.isFile() || stat.size === 0) {
        violations.push({
            code: 'UNAVAILABLE_ROLLBACK_ARTIFACT',
            message: `Rollback VSIX '${vsixPath}' is empty or not a regular file.`
        });
        return { passed: false, violations, artifact: null };
    }

    const actualSha256 = computeFileSha256(vsixPath);
    if (options.expectedSha256) {
        if (actualSha256.toLowerCase() !== String(options.expectedSha256).trim().toLowerCase()) {
            violations.push({
                code: 'ROLLBACK_HASH_MISMATCH',
                message: `Rollback VSIX SHA-256 mismatch (expected=${options.expectedSha256}, actual=${actualSha256}). Refusing to install unverified artifact.`
            });
        }
    }

    let manifest = null;
    try {
        const pkgText = readZipEntryText(vsixPath, 'extension/package.json');
        manifest = JSON.parse(pkgText);
    } catch (err) {
        violations.push({
            code: 'CORRUPT_ROLLBACK_ARTIFACT',
            message: `Failed to read extension/package.json from rollback VSIX '${vsixPath}': ${err.message}`
        });
        return { passed: false, violations, artifact: null };
    }

    const version = String(manifest.version || '').trim();
    const publisher = String(manifest.publisher || '').trim();
    const name = String(manifest.name || '').trim();
    const extensionId = publisher && name ? `${publisher}.${name}` : '';

    if (!parseSemver(version) || !extensionId) {
        violations.push({
            code: 'CORRUPT_ROLLBACK_ARTIFACT',
            message: `Rollback VSIX manifest is missing valid semver version or extension identity (publisher='${publisher}', name='${name}', version='${version}').`
        });
    }

    if (options.expectedVersion && version !== String(options.expectedVersion).trim()) {
        violations.push({
            code: 'INVALID_ROLLBACK_VERSION',
            message: `Rollback VSIX version '${version}' does not match expected rollback version '${options.expectedVersion}'.`
        });
    }

    if (options.brokenVersion) {
        const cmp = compareSemver(version, options.brokenVersion);
        if (cmp === null || cmp >= 0) {
            violations.push({
                code: 'INVALID_ROLLBACK_VERSION',
                message: `Rollback VSIX version '${version}' must be strictly older than broken version '${options.brokenVersion}'.`
            });
        }
    }

    return {
        passed: violations.length === 0,
        violations,
        artifact: {
            vsixPath: path.resolve(vsixPath),
            sizeBytes: stat.size,
            sha256: actualSha256,
            extensionId,
            version
        }
    };
}

/**
 * Verifies that an immutable Git tag exists locally as a fallback rebuild source
 * when archived VSIX downloads are unavailable. Read-only.
 */
function verifyGitTagFallback(repoRoot = REPO_ROOT, tagName = 'v1.8.9') {
    const violations = [];
    const safeTag = String(tagName || '').trim();
    if (!/^v\d+\.\d+\.\d+$/.test(safeTag)) {
        violations.push({
            code: 'INVALID_TAG_NAME',
            message: `Invalid semantic release tag '${safeTag}'. Expected format vX.Y.Z.`
        });
        return { passed: false, violations, tag: safeTag, commit: null };
    }

    const res = cp.spawnSync('git', ['rev-list', '-n', '1', `refs/tags/${safeTag}`], {
        cwd: repoRoot,
        encoding: 'utf8',
        shell: false
    });
    const commit = res.status === 0 ? String(res.stdout || '').trim() : '';
    if (res.status !== 0 || !/^[a-f0-9]{40}$/i.test(commit)) {
        violations.push({
            code: 'TAG_NOT_FOUND',
            message: `Git tag '${safeTag}' is not available in ${repoRoot}. Fetch tags (git fetch --tags) before rebuilding rollback VSIX.`
        });
        return { passed: false, violations, tag: safeTag, commit: null };
    }

    return {
        passed: true,
        violations: [],
        tag: safeTag,
        commit,
        rebuildCommands: [
            `git worktree add --detach /tmp/gpt-${safeTag}-rebuild ${safeTag}`,
            'npm ci',
            `npx vsce package --out /tmp/gpt-rollback/gherkin-powertools-${safeTag.slice(1)}.vsix`,
            `git worktree remove /tmp/gpt-${safeTag}-rebuild`
        ]
    };
}

/**
 * Validates a forward corrective patch release plan, rejecting tag reuse or
 * non-forward versions. Read-only.
 */
function planCorrectiveRelease(options = {}) {
    const violations = [];
    const brokenVersion = String(options.brokenVersion || '').trim();
    const suggestedVersion = computeNextPatchVersion(brokenVersion);
    const proposedVersion = String(options.proposedVersion || suggestedVersion || '').trim();

    if (!parseSemver(brokenVersion)) {
        violations.push({
            code: 'INVALID_BROKEN_VERSION',
            message: `Broken version '${brokenVersion}' is not valid semver (X.Y.Z).`
        });
    }
    if (!parseSemver(proposedVersion)) {
        violations.push({
            code: 'INVALID_CORRECTIVE_VERSION',
            message: `Proposed corrective version '${proposedVersion}' is not valid semver (X.Y.Z).`
        });
    }

    if (violations.length === 0) {
        const cmp = compareSemver(proposedVersion, brokenVersion);
        if (cmp === null || cmp <= 0) {
            violations.push({
                code: 'INVALID_CORRECTIVE_VERSION',
                message: `Corrective release version '${proposedVersion}' must be strictly greater than broken version '${brokenVersion}'. Never reuse or overwrite an existing version tag.`
            });
        }
    }

    const proposedTag = proposedVersion ? `v${proposedVersion}` : '';
    let existingTags = Array.isArray(options.existingTags) ? options.existingTags.map(String) : null;
    if (existingTags === null && options.repoRoot) {
        const tagRes = cp.spawnSync('git', ['tag', '--list'], {
            cwd: options.repoRoot,
            encoding: 'utf8',
            shell: false
        });
        existingTags = tagRes.status === 0
            ? tagRes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
            : [];
    }
    if (proposedTag && Array.isArray(existingTags) && existingTags.includes(proposedTag)) {
        violations.push({
            code: 'TAG_ALREADY_EXISTS',
            message: `Corrective tag '${proposedTag}' already exists. Choose the next unused forward patch version.`
        });
    }

    return {
        passed: violations.length === 0,
        violations,
        brokenVersion,
        proposedVersion,
        proposedTag,
        suggestedNextPatch: suggestedVersion
    };
}

/**
 * Executes a non-publishing isolated VS Code profile rollback drill:
 * installs a broken version VSIX, seeds user settings.json, installs the verified
 * previous stable VSIX with --force, confirms installed version downgraded cleanly
 * and user settings remained intact, and removes all temp dirs in `finally`.
 */
function executeIsolatedRollbackDrill(brokenVsixPath, rollbackVsixPath, options = {}) {
    const repoRoot = options.repoRoot || REPO_ROOT;
    const rollbackCheck = verifyRollbackArtifact(rollbackVsixPath, {
        expectedVersion: options.expectedRollbackVersion,
        expectedSha256: options.expectedRollbackSha256,
        brokenVersion: options.brokenVersion
    });
    if (!rollbackCheck.passed) {
        return {
            passed: false,
            violations: rollbackCheck.violations,
            installedVersion: null,
            settingsPreserved: false
        };
    }

    const codeCli = findLocalVsCodeCli(repoRoot);
    if (!codeCli) {
        return {
            passed: false,
            violations: [
                {
                    code: 'VSCODE_CLI_UNAVAILABLE',
                    message: 'VS Code CLI not found under .vscode-test/ or PATH for isolated rollback drill.'
                }
            ],
            installedVersion: null,
            settingsPreserved: false
        };
    }

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-rollback-drill-'));
    const userDataDir = path.join(tempRoot, 'User Data');
    const extensionsDir = path.join(tempRoot, 'Extensions');
    const userSettingsDir = path.join(userDataDir, 'User');
    const settingsPath = path.join(userSettingsDir, 'settings.json');
    const initialSettings = JSON.stringify(
        {
            'gherkinPowerTools.indentation.steps': 2,
            'gherkinPowerTools.profile': 'team'
        },
        null,
        2
    );

    const violations = [];
    let installedVersion = null;
    let settingsPreserved = false;

    try {
        fs.mkdirSync(userSettingsDir, { recursive: true });
        fs.writeFileSync(settingsPath, initialSettings, 'utf8');

        const spawnOpts = {
            cwd: tempRoot,
            encoding: 'utf8',
            shell: false,
            env: codeCli.env,
            timeout: 60000
        };

        if (brokenVsixPath && fs.existsSync(brokenVsixPath)) {
            const installBroken = cp.spawnSync(
                codeCli.executable,
                [
                    ...codeCli.baseArgs,
                    '--user-data-dir', userDataDir,
                    '--extensions-dir', extensionsDir,
                    '--install-extension', brokenVsixPath,
                    '--force'
                ],
                spawnOpts
            );
            if (installBroken.status !== 0) {
                violations.push({
                    code: 'DRILL_SETUP_FAILED',
                    message: `Failed to install initial broken candidate VSIX in isolated profile: ${(installBroken.stderr || installBroken.stdout || '').trim()}`
                });
                return { passed: false, violations, installedVersion, settingsPreserved };
            }
        }

        const installRollback = cp.spawnSync(
            codeCli.executable,
            [
                ...codeCli.baseArgs,
                '--user-data-dir', userDataDir,
                '--extensions-dir', extensionsDir,
                '--install-extension', rollbackVsixPath,
                '--force'
            ],
            spawnOpts
        );
        if (installRollback.status !== 0) {
            violations.push({
                code: 'ROLLBACK_INSTALL_FAILED',
                message: `Rollback VSIX install exited ${installRollback.status}: ${(installRollback.stderr || installRollback.stdout || '').trim()}`
            });
            return { passed: false, violations, installedVersion, settingsPreserved };
        }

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
        const expectedToken = `${rollbackCheck.artifact.extensionId}@${rollbackCheck.artifact.version}`.toLowerCase();
        const lines = String(listRes.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
        const matchedLine = lines.find((l) => l.toLowerCase().startsWith(`${rollbackCheck.artifact.extensionId.toLowerCase()}@`));
        installedVersion = matchedLine ? matchedLine.split('@')[1] : null;

        if (listRes.status !== 0 || !lines.some((l) => l.toLowerCase() === expectedToken)) {
            violations.push({
                code: 'ROLLBACK_VERSION_NOT_ACTIVE',
                message: `Expected isolated profile to report '${expectedToken}', found: '${lines.join(', ')}'.`
            });
        }

        settingsPreserved = fs.existsSync(settingsPath) && fs.readFileSync(settingsPath, 'utf8') === initialSettings;
        if (!settingsPreserved) {
            violations.push({
                code: 'SETTINGS_NOT_PRESERVED',
                message: 'User settings.json was modified or lost during rollback installation.'
            });
        }
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }

    return {
        passed: violations.length === 0,
        violations,
        installedVersion,
        settingsPreserved,
        rollbackArtifact: rollbackCheck.artifact
    };
}

/**
 * Executes a non-publishing isolated VS Code profile upgrade-and-rollback drill:
 * 1. Seeds user `settings.json` with Behave + pytest-bdd + formatting settings.
 * 2. Installs the verified previous stable VSIX (e.g. `1.8.9`) cleanly.
 * 3. Upgrades in-place to the exact candidate VSIX (e.g. `1.9.0`), verifying the
 *    active version, unpacked manifest version, and preserved user settings.
 * 4. Rolls back in-place to the previous stable VSIX (`--force`), confirming the
 *    downgraded active version and preserved user settings.
 * 5. Removes all temporary profile directories in `finally`.
 */
function executeIsolatedUpgradeAndRollbackDrill(previousVsixPath, candidateVsixPath, options = {}) {
    const repoRoot = options.repoRoot || REPO_ROOT;

    const candidateCheck = verifyRollbackArtifact(candidateVsixPath, {
        expectedVersion: options.expectedCandidateVersion,
        expectedSha256: options.expectedCandidateSha256
    });
    if (!candidateCheck.passed) {
        return {
            passed: false,
            violations: candidateCheck.violations,
            previousInstalledVersion: null,
            upgradedVersion: null,
            rolledBackVersion: null,
            settingsPreservedAfterUpgrade: false,
            settingsPreservedAfterRollback: false
        };
    }

    const previousCheck = verifyRollbackArtifact(previousVsixPath, {
        expectedVersion: options.expectedPreviousVersion,
        expectedSha256: options.expectedPreviousSha256,
        brokenVersion: candidateCheck.artifact.version
    });
    if (!previousCheck.passed) {
        return {
            passed: false,
            violations: previousCheck.violations,
            previousInstalledVersion: null,
            upgradedVersion: null,
            rolledBackVersion: null,
            settingsPreservedAfterUpgrade: false,
            settingsPreservedAfterRollback: false
        };
    }

    const codeCli = findLocalVsCodeCli(repoRoot);
    if (!codeCli) {
        return {
            passed: false,
            violations: [
                {
                    code: 'VSCODE_CLI_UNAVAILABLE',
                    message: 'VS Code CLI not found under .vscode-test/ or PATH for isolated upgrade/rollback drill.'
                }
            ],
            previousInstalledVersion: null,
            upgradedVersion: null,
            rolledBackVersion: null,
            settingsPreservedAfterUpgrade: false,
            settingsPreservedAfterRollback: false
        };
    }

    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-upgrade-rollback-drill-'));
    const userDataDir = path.join(tempRoot, 'User Data');
    const extensionsDir = path.join(tempRoot, 'Extensions');
    const userSettingsDir = path.join(userDataDir, 'User');
    const settingsPath = path.join(userSettingsDir, 'settings.json');
    const seedSettingsObj = options.seedSettings || {
        'gherkinPowerTools.profile': 'team',
        'gherkinPowerTools.indentation.steps': 2,
        'gherkinPowerTools.behave.stepGlobs': ['features/steps/**/*.py'],
        'gherkinPowerTools.framework': 'auto',
        'gherkinPowerTools.pytest.additionalArguments': ['-v']
    };
    const initialSettings = JSON.stringify(seedSettingsObj, null, 2);

    const violations = [];
    let previousInstalledVersion = null;
    let upgradedVersion = null;
    let rolledBackVersion = null;
    let settingsPreservedAfterUpgrade = false;
    let settingsPreservedAfterRollback = false;

    const extIdLower = candidateCheck.artifact.extensionId.toLowerCase();

    try {
        fs.mkdirSync(userSettingsDir, { recursive: true });
        fs.writeFileSync(settingsPath, initialSettings, 'utf8');

        const spawnOpts = {
            cwd: tempRoot,
            encoding: 'utf8',
            shell: false,
            env: codeCli.env,
            timeout: 60000
        };

        const runInstall = (vsixPath, stageCode, stageLabel) => {
            const res = cp.spawnSync(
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
            if (res.status !== 0) {
                violations.push({
                    code: stageCode,
                    message: `${stageLabel} install exited ${res.status}: ${(res.stderr || res.stdout || '').trim()}`
                });
                return false;
            }
            return true;
        };

        const readActiveVersion = () => {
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
            if (listRes.status !== 0) {
                return null;
            }
            const lines = String(listRes.stdout || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
            const match = lines.find((l) => l.toLowerCase().startsWith(`${extIdLower}@`));
            return match ? match.split('@')[1] : null;
        };

        // Stage 1: Install previous stable version (e.g. 1.8.9)
        if (!runInstall(previousVsixPath, 'PREVIOUS_INSTALL_FAILED', 'Previous stable VSIX')) {
            return {
                passed: false,
                violations,
                previousInstalledVersion,
                upgradedVersion,
                rolledBackVersion,
                settingsPreservedAfterUpgrade,
                settingsPreservedAfterRollback
            };
        }
        previousInstalledVersion = readActiveVersion();
        if (previousInstalledVersion !== previousCheck.artifact.version) {
            violations.push({
                code: 'PREVIOUS_VERSION_NOT_ACTIVE',
                message: `Expected previous version '${previousCheck.artifact.version}' active, got '${previousInstalledVersion}'.`
            });
        }

        // Stage 2: Upgrade in-place to candidate version (e.g. 1.9.0)
        if (runInstall(candidateVsixPath, 'UPGRADE_INSTALL_FAILED', 'Candidate VSIX upgrade')) {
            upgradedVersion = readActiveVersion();
            if (upgradedVersion !== candidateCheck.artifact.version) {
                violations.push({
                    code: 'UPGRADE_VERSION_NOT_ACTIVE',
                    message: `Expected upgraded version '${candidateCheck.artifact.version}' active, got '${upgradedVersion}'.`
                });
            }
            settingsPreservedAfterUpgrade =
                fs.existsSync(settingsPath) && fs.readFileSync(settingsPath, 'utf8') === initialSettings;
            if (!settingsPreservedAfterUpgrade) {
                violations.push({
                    code: 'SETTINGS_LOST_ON_UPGRADE',
                    message: 'User settings.json was modified or lost during upgrade to candidate VSIX.'
                });
            }
        }

        // Stage 3: Roll back in-place to previous stable version (e.g. 1.8.9)
        if (runInstall(previousVsixPath, 'ROLLBACK_INSTALL_FAILED', 'Rollback VSIX')) {
            rolledBackVersion = readActiveVersion();
            if (rolledBackVersion !== previousCheck.artifact.version) {
                violations.push({
                    code: 'ROLLBACK_VERSION_NOT_ACTIVE',
                    message: `Expected rolled-back version '${previousCheck.artifact.version}' active, got '${rolledBackVersion}'.`
                });
            }
            settingsPreservedAfterRollback =
                fs.existsSync(settingsPath) && fs.readFileSync(settingsPath, 'utf8') === initialSettings;
            if (!settingsPreservedAfterRollback) {
                violations.push({
                    code: 'SETTINGS_NOT_PRESERVED',
                    message: 'User settings.json was modified or lost during rollback to previous VSIX.'
                });
            }
        }
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }

    return {
        passed: violations.length === 0,
        violations,
        previousInstalledVersion,
        upgradedVersion,
        rolledBackVersion,
        settingsPreservedAfterUpgrade,
        settingsPreservedAfterRollback,
        previousArtifact: previousCheck.artifact,
        candidateArtifact: candidateCheck.artifact
    };
}

function parseCliArgs(argv) {
    const args = {
        mode: 'policy',
        runbookPath: DEFAULT_RUNBOOK_PATH,
        vsixPath: null,
        expectedVersion: null,
        expectedSha256: null,
        brokenVersion: null,
        proposedVersion: null,
        tag: 'v1.8.9',
        requireTag: false,
        json: false
    };

    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (token === '--mode' && argv[i + 1]) {
            args.mode = argv[++i];
        } else if (token === '--runbook' && argv[i + 1]) {
            args.runbookPath = path.resolve(argv[++i]);
        } else if (token === '--vsix' && argv[i + 1]) {
            args.vsixPath = path.resolve(argv[++i]);
        } else if (token === '--expected-version' && argv[i + 1]) {
            args.expectedVersion = argv[++i];
        } else if (token === '--expected-sha256' && argv[i + 1]) {
            args.expectedSha256 = argv[++i];
        } else if (token === '--broken-version' && argv[i + 1]) {
            args.brokenVersion = argv[++i];
        } else if (token === '--proposed-version' && argv[i + 1]) {
            args.proposedVersion = argv[++i];
        } else if (token === '--tag' && argv[i + 1]) {
            args.tag = argv[++i];
        } else if (token === '--require-tag') {
            args.requireTag = true;
        } else if (token === '--json') {
            args.json = true;
        } else {
            throw new Error(`Unknown CLI argument: ${token}`);
        }
    }

    if (!['policy', 'verify-rollback', 'verify-tag-fallback', 'plan-corrective'].includes(args.mode)) {
        throw new Error(
            `Unsupported --mode '${args.mode}'. Expected 'policy', 'verify-rollback', 'verify-tag-fallback', or 'plan-corrective'.`
        );
    }

    return args;
}

function main() {
    let args;
    try {
        args = parseCliArgs(process.argv.slice(2));
    } catch (err) {
        console.error(`[release-recovery] ERROR: ${err.message}`);
        process.exit(2);
    }

    let result;
    if (args.mode === 'policy') {
        if (!fs.existsSync(args.runbookPath)) {
            result = {
                passed: false,
                violations: [{ code: 'MISSING_RUNBOOK', message: `Recovery runbook not found: ${args.runbookPath}` }]
            };
        } else {
            const runbookRes = auditRecoveryRunbook(fs.readFileSync(args.runbookPath, 'utf8'));
            const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
            const correctivePlan = planCorrectiveRelease({
                brokenVersion: pkg.version,
                repoRoot: REPO_ROOT
            });
            const tagRes = verifyGitTagFallback(REPO_ROOT, args.tag);
            const violations = [
                ...runbookRes.violations,
                ...correctivePlan.violations,
                ...(args.requireTag ? tagRes.violations : [])
            ];
            result = {
                passed: violations.length === 0,
                violations,
                runbookPath: args.runbookPath,
                fallbackTag: tagRes.tag,
                fallbackTagAvailable: tagRes.passed,
                fallbackCommit: tagRes.commit,
                nextCorrectiveVersion: correctivePlan.proposedVersion
            };
        }
    } else if (args.mode === 'verify-rollback') {
        result = verifyRollbackArtifact(args.vsixPath, {
            expectedVersion: args.expectedVersion,
            expectedSha256: args.expectedSha256,
            brokenVersion: args.brokenVersion
        });
    } else if (args.mode === 'verify-tag-fallback') {
        result = verifyGitTagFallback(REPO_ROOT, args.tag);
    } else {
        result = planCorrectiveRelease({
            brokenVersion: args.brokenVersion,
            proposedVersion: args.proposedVersion,
            repoRoot: REPO_ROOT
        });
    }

    if (args.json) {
        console.log(JSON.stringify(result, null, 2));
    } else if (result.passed) {
        if (args.mode === 'policy') {
            const tagSummary = result.fallbackTagAvailable
                ? `${result.fallbackTag}@${String(result.fallbackCommit || '').slice(0, 12)}`
                : `${result.fallbackTag}(not-fetched-in-shallow-clone)`;
            console.log(
                `[release-recovery] PASS (policy: runbook verified, fallbackTag=${tagSummary}, nextPatch=${result.nextCorrectiveVersion})`
            );
        } else if (args.mode === 'verify-rollback') {
            console.log(
                `[release-recovery] PASS (verify-rollback: ${result.artifact.extensionId}@${result.artifact.version}, sha256=${result.artifact.sha256})`
            );
        } else if (args.mode === 'verify-tag-fallback') {
            console.log(`[release-recovery] PASS (verify-tag-fallback: ${result.tag} -> ${result.commit})`);
        } else {
            console.log(
                `[release-recovery] PASS (plan-corrective: ${result.brokenVersion} -> ${result.proposedVersion}, tag=${result.proposedTag})`
            );
        }
    } else {
        console.error(`[release-recovery] FAIL (${args.mode}):`);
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
    REQUIRED_RUNBOOK_CHECKS,
    computeFileSha256,
    parseSemver,
    compareSemver,
    computeNextPatchVersion,
    auditRecoveryRunbook,
    evaluateBadCandidateStopPublish,
    verifyRollbackArtifact,
    verifyGitTagFallback,
    planCorrectiveRelease,
    executeIsolatedRollbackDrill,
    executeIsolatedUpgradeAndRollbackDrill,
    parseCliArgs
};
