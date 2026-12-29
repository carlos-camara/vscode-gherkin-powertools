const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

const SAFE_TAG_RE = /^v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SAFE_VSIX_NAME_RE = /^[A-Za-z0-9._-]+\.vsix$/;
const SAFE_SHA1_RE = /^[a-f0-9]{40}$/i;
const SAFE_SHA256_RE = /^[a-f0-9]{64}$/i;

function validateProvenancePayload(provenance) {
    if (!provenance || typeof provenance !== 'object' || Array.isArray(provenance)) {
        throw new Error('provenance.json must contain a JSON object.');
    }
    if (typeof provenance.tag !== 'string' || !SAFE_TAG_RE.test(provenance.tag)) {
        throw new Error(`Invalid provenance.tag: "${String(provenance.tag)}"`);
    }
    if (
        typeof provenance.vsixName !== 'string' ||
        !SAFE_VSIX_NAME_RE.test(provenance.vsixName) ||
        provenance.vsixName.includes('..') ||
        path.basename(provenance.vsixName) !== provenance.vsixName
    ) {
        throw new Error(`Invalid provenance.vsixName: "${String(provenance.vsixName)}"`);
    }
    if (typeof provenance.commit !== 'string' || !SAFE_SHA1_RE.test(provenance.commit)) {
        throw new Error(`Invalid provenance.commit: "${String(provenance.commit)}"`);
    }
    if (typeof provenance.sha256 !== 'string' || !SAFE_SHA256_RE.test(provenance.sha256)) {
        throw new Error(`Invalid provenance.sha256: "${String(provenance.sha256)}"`);
    }
    return provenance;
}

function isReleaseNotFoundError(err) {
    const stderr = String(err && err.stderr ? err.stderr : '');
    const stdout = String(err && err.stdout ? err.stdout : '');
    const message = String(err && err.message ? err.message : '');
    const combined = `${stderr}\n${stdout}\n${message}`;
    return /release not found|HTTP 404|\b404 Not Found\b/i.test(combined);
}

function hashFile(filePath) {
    const fileBuffer = fs.readFileSync(filePath);
    const hashSum = crypto.createHash('sha256');
    hashSum.update(fileBuffer);
    return hashSum.digest('hex');
}

function verifyPublishArtifact(options = {}) {
    const workspaceRoot = options.workspaceRoot || path.join(__dirname, '..');
    const execFileSyncFn = options.execFileSyncFn || execFileSync;
    const env = options.env || process.env;
    const provenancePath = path.join(workspaceRoot, 'provenance.json');

    console.log(`🔍 Verifying Downloaded Publish Artifact...`);

    if (!fs.existsSync(provenancePath)) {
        throw new Error('provenance.json not found! The artifact download step may have failed, or the unprivileged job did not generate it.');
    }

    const provenance = validateProvenancePayload(JSON.parse(fs.readFileSync(provenancePath, 'utf8')));
    const resolvedRoot = path.resolve(workspaceRoot);
    const vsixPath = path.resolve(resolvedRoot, provenance.vsixName);
    if (path.dirname(vsixPath) !== resolvedRoot) {
        throw new Error(`VSIX path escapes workspace root: ${provenance.vsixName}`);
    }

    if (!fs.existsSync(vsixPath)) {
        throw new Error(`VSIX file (${provenance.vsixName}) not found!`);
    }

    // 1. Verify Source Commit (Wrong Source Commit protection)
    const currentSha = env.GITHUB_SHA;
    if (currentSha && currentSha !== provenance.commit) {
        throw new Error(
            `Source Commit Mismatch! The artifact was built from commit ${provenance.commit}, but the publish job is running on commit ${currentSha}.`
        );
    }
    console.log(`✅ Commit SHA matches (${provenance.commit}).`);

    // 2. Verify Local Artifact Hash (Artifact Hash Mismatch protection)
    const actualSha256 = hashFile(vsixPath);
    if (actualSha256 !== provenance.sha256) {
        throw new Error(
            `Artifact Hash Mismatch! Expected ${provenance.sha256}, actual ${actualSha256}. The VSIX artifact may have been tampered with or corrupted.`
        );
    }
    console.log(`✅ Artifact Hash matches (${actualSha256}).`);

    // 3. Verify Existing Asset (Prevent silent clobbering)
    let skipUpload = false;
    if (env.GH_TOKEN) {
        let releaseInfo = null;
        try {
            const releaseInfoStr = execFileSyncFn(
                'gh',
                ['release', 'view', provenance.tag, '--json', 'assets'],
                { encoding: 'utf8', shell: false, stdio: ['pipe', 'pipe', 'pipe'] }
            );
            releaseInfo = JSON.parse(releaseInfoStr);
        } catch (err) {
            if (isReleaseNotFoundError(err)) {
                console.log(`✅ Release ${provenance.tag} does not exist yet. Safe to upload.`);
            } else {
                const detail = String(err && err.stderr ? err.stderr : (err && err.message ? err.message : err)).trim();
                throw new Error(`Failed to query existing GitHub Release "${provenance.tag}": ${detail}`);
            }
        }

        if (releaseInfo) {
            const assets = Array.isArray(releaseInfo.assets) ? releaseInfo.assets : [];
            const assetExists = assets.find(a => a && a.name === provenance.vsixName);
            if (assetExists) {
                console.log(`⚠️ Asset ${provenance.vsixName} already exists on release ${provenance.tag}.`);
                console.log(`   Downloading existing asset to verify cryptographic identity...`);

                const tempExistingPath = path.resolve(resolvedRoot, `remote_${provenance.vsixName}`);
                try {
                    execFileSyncFn(
                        'gh',
                        ['release', 'download', provenance.tag, '-p', provenance.vsixName, '-O', tempExistingPath],
                        { encoding: 'utf8', shell: false, stdio: ['pipe', 'pipe', 'pipe'] }
                    );
                    const remoteSha256 = hashFile(tempExistingPath);
                    if (remoteSha256 !== provenance.sha256) {
                        throw new Error(
                            `Remote Asset Hash Mismatch! Local: ${provenance.sha256}, Remote: ${remoteSha256}. Cannot silently replace a different asset.`
                        );
                    }
                    console.log(`✅ Remote asset is cryptographically identical. No upload needed.`);
                    fs.writeFileSync(path.join(resolvedRoot, 'skip_upload.marker'), 'true');
                    skipUpload = true;
                } finally {
                    if (fs.existsSync(tempExistingPath)) {
                        try {
                            fs.unlinkSync(tempExistingPath);
                        } catch {
                            // Best-effort cleanup
                        }
                    }
                }
            } else {
                console.log(`✅ Release exists without asset ${provenance.vsixName}. Safe to upload.`);
            }
        }
    } else {
        console.warn(`⚠️ No GH_TOKEN provided. Skipping remote asset provenance check.`);
    }

    console.log(`🚀 Artifact is trustworthy and ready for publication.`);
    return { provenance, actualSha256, skipUpload };
}

if (require.main === module) {
    try {
        verifyPublishArtifact();
    } catch (err) {
        console.error(`❌ ${err && err.message ? err.message : String(err)}`);
        process.exit(1);
    }
}

module.exports = {
    validateProvenancePayload,
    isReleaseNotFoundError,
    verifyPublishArtifact
};
