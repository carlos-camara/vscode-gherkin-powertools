'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const {
    collectToolchainVersions,
    computeCanonicalContentDigest,
    readZipEntries,
    readZipEntryText
} = require('./verify-reproducible-build');

const SAFE_TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SAFE_SHA1_RE = /^[a-f0-9]{40}$/i;

/**
 * Verifies remote tag provenance via `git ls-remote --exit-code --tags`.
 *
 * Explicitly distinguishes:
 * - Confirmed absence (`exit code 2` with empty stdout/stderr) -> `{ status: 'absent' }`
 * - Existing lightweight or annotated tag (dereferenced via `^{}`) matching `commitSha` -> `{ status: 'matches', ... }`
 * - Existing tag pointing to a different commit -> throws Tag Provenance Mismatch
 * - Any network, auth, DNS, or git error -> throws fail-closed lookup error (never assumes absence)
 */
function verifyRemoteTagProvenance(options) {
    const tag = options && options.tag;
    const commitSha = options && options.commitSha;
    const remote = (options && options.remote) || 'origin';
    const cwd = (options && options.cwd) || path.join(__dirname, '..');
    const execFileSyncFn = (options && options.execFileSyncFn) || execFileSync;

    if (typeof tag !== 'string' || !SAFE_TAG_RE.test(tag)) {
        throw new Error(`Invalid release tag "${String(tag)}".`);
    }
    if (typeof commitSha !== 'string' || !SAFE_SHA1_RE.test(commitSha)) {
        throw new Error(`Invalid candidate commit SHA "${String(commitSha)}".`);
    }

    let remoteTagOutput = '';
    try {
        remoteTagOutput = String(
            execFileSyncFn(
                'git',
                ['ls-remote', '--exit-code', '--tags', remote, `refs/tags/${tag}`, `refs/tags/${tag}^{}`],
                { cwd, encoding: 'utf8', shell: false, stdio: ['pipe', 'pipe', 'pipe'] }
            ) || ''
        ).trim();
    } catch (err) {
        const stderr = String(err && err.stderr ? err.stderr : '').trim();
        const stdout = String(err && err.stdout ? err.stdout : '').trim();
        const status = err && typeof err.status === 'number' ? err.status : null;

        // `git ls-remote --exit-code` exits with status 2 and empty stderr/stdout strictly when
        // the remote responded cleanly and confirmed no matching refs exist.
        if (status === 2 && !stderr && !stdout) {
            return {
                status: 'absent',
                tag,
                remote
            };
        }

        const detail = stderr || (err && err.message ? err.message : String(err));
        throw new Error(
            `Failed to query remote tag "${tag}" from "${remote}" (exit=${status ?? 'unknown'}): ${detail}. ` +
            'Refusing to assume the tag is absent. Retry once Git remote access is restored without moving or force-pushing existing release tags.'
        );
    }

    if (!remoteTagOutput) {
        return {
            status: 'absent',
            tag,
            remote
        };
    }

    const refLines = remoteTagOutput.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    let directSha = '';
    let peeledSha = '';
    for (const line of refLines) {
        const parts = line.split(/\s+/);
        if (parts.length < 2) {
            continue;
        }
        const [sha, refName] = parts;
        if (refName === `refs/tags/${tag}^{}`) {
            peeledSha = sha;
        } else if (refName === `refs/tags/${tag}`) {
            directSha = sha;
        }
    }

    const isAnnotated = Boolean(peeledSha);
    const resolvedCommitSha = peeledSha || directSha;
    if (!SAFE_SHA1_RE.test(resolvedCommitSha)) {
        throw new Error(
            `Failed to parse valid commit SHA from remote tag lookup for "${tag}": "${remoteTagOutput}". ` +
            'Refusing to proceed under ambiguous tag provenance.'
        );
    }

    if (resolvedCommitSha.toLowerCase() !== commitSha.toLowerCase()) {
        throw new Error(
            `Tag Provenance Mismatch! Remote tag "${tag}" on "${remote}" resolves to commit ${resolvedCommitSha}, ` +
            `but the current workflow is building from commit ${commitSha}. ` +
            `Do not move or force-push existing release tags; either bump the release version or re-run from commit ${resolvedCommitSha}.`
        );
    }

    return {
        status: 'matches',
        tag,
        remote,
        resolvedCommitSha,
        isAnnotated,
        ...(isAnnotated && SAFE_SHA1_RE.test(directSha) ? { tagObjectSha: directSha } : {})
    };
}

function verifyReleaseCandidate(options = {}) {
    const workspaceRoot = options.workspaceRoot || path.join(__dirname, '..');
    const execFileSyncFn = options.execFileSyncFn || execFileSync;
    const env = options.env || process.env;
    const remote = options.remote || 'origin';
    const packageJsonPath = path.join(workspaceRoot, 'package.json');
    const changelogPath = path.join(workspaceRoot, 'CHANGELOG.md');

    // 1. Read package.json version
    const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    const version = pkg.version;
    const tag = `v${version}`;
    const vsixFilename = `gherkin-powertools-${version}.vsix`;
    const vsixPath = path.join(workspaceRoot, vsixFilename);

    console.log(`🔍 Verifying Release Candidate for version ${version}...`);

    // 2. Verify VSIX exists
    if (!fs.existsSync(vsixPath)) {
        throw new Error(`VSIX file not found at ${vsixPath}. Build step must have failed.`);
    }

    // 3. Verify VSIX Manifest Version (pure Node.js ZIP reader, cross-platform without external unzip binary)
    let vsixEntries = [];
    try {
        vsixEntries = readZipEntries(vsixPath);
        const vsixManifestStr = readZipEntryText(vsixPath, 'extension/package.json');
        const vsixManifest = JSON.parse(vsixManifestStr);
        if (vsixManifest.version !== version) {
            throw new Error(`VSIX Manifest version mismatch! Expected ${version}, found ${vsixManifest.version}.`);
        }
        console.log(`✅ VSIX Manifest version matches package.json (${version}).`);
    } catch (err) {
        throw new Error(`Failed to extract and verify VSIX manifest: ${err.message}`);
    }

    // 4. Extract Changelog Entry (and enforce single heading + GitHub Releases 125k char limit)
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
        throw new Error(`Changelog mismatch: No entry found in CHANGELOG.md for version [${version}].`);
    }
    if (matchCount > 1) {
        throw new Error(`Changelog error: Duplicate version header found in CHANGELOG.md for [${version}].`);
    }

    const extractedReleaseNotes = notes.join('\n').trim();
    if (extractedReleaseNotes.length > 120000) {
        throw new Error(
            `Release notes for [${version}] are ${extractedReleaseNotes.length} characters, exceeding GitHub Releases' safe 120,000-character limit.`
        );
    }

    fs.writeFileSync(path.join(workspaceRoot, 'release_notes.md'), extractedReleaseNotes);
    console.log(`✅ Changelog entry extracted (${extractedReleaseNotes.length} chars).`);

    // 5. Get source commit
    const commitSha = (
        env.GITHUB_SHA ||
        execFileSyncFn('git', ['rev-parse', 'HEAD'], {
            cwd: workspaceRoot,
            encoding: 'utf8',
            shell: false,
            stdio: ['pipe', 'pipe', 'pipe']
        })
    ).trim();

    // 6. Check Tag Provenance (fail closed on lookup error or mismatched existing tag)
    const tagCheck = verifyRemoteTagProvenance({
        tag,
        commitSha,
        remote,
        cwd: workspaceRoot,
        execFileSyncFn
    });
    if (tagCheck.status === 'matches') {
        console.log(
            `✅ Tag ${tag} already exists (${tagCheck.isAnnotated ? 'annotated' : 'lightweight'}) and resolves to commit ${tagCheck.resolvedCommitSha}. Safe to proceed.`
        );
    } else {
        console.log(`✅ Confirmed tag ${tag} does not exist yet on ${remote}. Safe to create.`);
    }

    // 7. Generate SHA-256 Hash of VSIX
    const fileBuffer = fs.readFileSync(vsixPath);
    const hashSum = crypto.createHash('sha256');
    hashSum.update(fileBuffer);
    const sha256 = hashSum.digest('hex');
    console.log(`✅ VSIX SHA-256: ${sha256}`);

    // 8. Generate Checksums file
    const checksumContent = `${sha256}  ${vsixFilename}\n`;
    fs.writeFileSync(path.join(workspaceRoot, 'checksums.txt'), checksumContent);
    console.log(`✅ checksums.txt written successfully.`);

    // 9. Write Provenance Data (including canonical payload digest & toolchain versions)
    const contentDigest = computeCanonicalContentDigest(vsixEntries);
    const toolchain = collectToolchainVersions(workspaceRoot);
    const provenance = {
        version: version,
        tag: tag,
        vsixName: vsixFilename,
        sha256: sha256,
        contentDigest: contentDigest,
        commit: commitSha,
        toolchain: toolchain
    };

    fs.writeFileSync(path.join(workspaceRoot, 'provenance.json'), JSON.stringify(provenance, null, 2));
    console.log(`✅ provenance.json written successfully (contentDigest=${contentDigest}).`);

    return { provenance, tagCheck };
}

if (require.main === module) {
    try {
        verifyReleaseCandidate();
    } catch (err) {
        console.error(`❌ ${err && err.message ? err.message : String(err)}`);
        process.exit(1);
    }
}

module.exports = {
    verifyRemoteTagProvenance,
    verifyReleaseCandidate
};
