const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execSync } = require('child_process');
const {
    collectToolchainVersions,
    computeCanonicalContentDigest,
    readZipEntries,
    readZipEntryText
} = require('./verify-reproducible-build');

const workspaceRoot = path.join(__dirname, '..');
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
    console.error(`❌ VSIX file not found at ${vsixPath}. Build step must have failed.`);
    process.exit(1);
}

// 3. Verify VSIX Manifest Version (pure Node.js ZIP reader, cross-platform without external unzip binary)
let vsixEntries = [];
try {
    vsixEntries = readZipEntries(vsixPath);
    const vsixManifestStr = readZipEntryText(vsixPath, 'extension/package.json');
    const vsixManifest = JSON.parse(vsixManifestStr);
    if (vsixManifest.version !== version) {
        console.error(`❌ VSIX Manifest version mismatch! Expected ${version}, found ${vsixManifest.version}.`);
        process.exit(1);
    }
    console.log(`✅ VSIX Manifest version matches package.json (${version}).`);
} catch (err) {
    console.error(`❌ Failed to extract and verify VSIX manifest: ${err.message}`);
    process.exit(1);
}

// 4. Extract Changelog Entry (and enforce single heading + GitHub Releases 125k char limit)
const changelog = fs.readFileSync(changelogPath, 'utf8');
const lines = changelog.split(/\r?\n/);
let capturing = false;
let matchCount = 0;
let notes = [];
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
    if (capturing) notes.push(line);
}

if (matchCount === 0 || notes.join('\n').trim().length === 0) {
    console.error(`❌ Changelog mismatch: No entry found in CHANGELOG.md for version [${version}].`);
    process.exit(1);
}
if (matchCount > 1) {
    console.error(`❌ Changelog error: Duplicate version header found in CHANGELOG.md for [${version}].`);
    process.exit(1);
}

const extractedReleaseNotes = notes.join('\n').trim();
if (extractedReleaseNotes.length > 120000) {
    console.error(
        `❌ Release notes for [${version}] are ${extractedReleaseNotes.length} characters, exceeding GitHub Releases' safe 120,000-character limit.`
    );
    process.exit(1);
}

fs.writeFileSync(path.join(workspaceRoot, 'release_notes.md'), extractedReleaseNotes);
console.log(`✅ Changelog entry extracted (${extractedReleaseNotes.length} chars).`);

// 5. Get source commit
const commitSha = (process.env.GITHUB_SHA || execSync('git rev-parse HEAD', { encoding: 'utf8' })).trim();

// 6. Check Tag Provenance (Mismatched existing tag protection)
try {
    // Get the object SHA the tag points to. This handles both lightweight and annotated tags.
    // ^{} unwraps the annotated tag to get the underlying commit.
    const remoteTagOutput = execSync(`git ls-remote --tags origin "refs/tags/${tag}" "refs/tags/${tag}^{}"`, { encoding: 'utf8' }).trim();
    
    if (remoteTagOutput) {
        // Parse the output. If it's an annotated tag, we want the ^{} SHA. Otherwise the regular SHA.
        const lines = remoteTagOutput.split('\n');
        let tagSha = '';
        for (const line of lines) {
            if (line.endsWith('^{}')) {
                tagSha = line.split('\t')[0];
                break;
            }
        }
        if (!tagSha) {
            tagSha = lines[0].split('\t')[0];
        }

        if (tagSha !== commitSha) {
            console.error(`❌ Tag Provenance Mismatch!`);
            console.error(`   The tag ${tag} already exists on the remote and points to commit ${tagSha}.`);
            console.error(`   The current workflow is building from commit ${commitSha}.`);
            console.error(`   You cannot build a VSIX from a different commit and attach it to an existing tag.`);
            process.exit(1);
        } else {
            console.log(`✅ Tag ${tag} already exists and its SHA matches the current commit (${tagSha}). Safe to proceed.`);
        }
    } else {
        console.log(`✅ Tag ${tag} does not exist yet. Safe to create.`);
    }
} catch (err) {
    console.warn(`⚠️ Could not reach remote to check for existing tag provenance. Assuming it does not exist.`);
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
