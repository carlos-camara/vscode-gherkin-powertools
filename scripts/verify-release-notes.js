#!/usr/bin/env node
'use strict';

/**
 * Zero-dependency Release Notes & CHANGELOG validator.
 *
 * Verifies:
 *   1. Active version in `package.json` has a single properly dated Keep-a-Changelog
 *      header (`## [X.Y.Z] - YYYY-MM-DD`) at the top of `CHANGELOG.md`.
 *   2. Extracted release notes fit safely within GitHub Releases' 125,000-character body limit.
 *   3. Grouped sections cover verified features/fixes, compatibility/behavioral notes,
 *      and explicitly separated known limitations / deferred items.
 *   4. No already-documented duplicate bullet titles or duplicate version sections exist.
 *   5. Breaking or behavioral-change signals require an explicit Compatibility / Breaking
 *      Change section with migration or upgrade guidance.
 *   6. Referenced repository source paths exist on disk so release notes stay traceable
 *      to actual changes.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const GITHUB_RELEASE_BODY_HARD_LIMIT = 125000;
const DEFAULT_MAX_RELEASE_NOTES_CHARS = 120000;
const PROVENANCE_SCHEMA_VERSION = 2;
const SAFE_SHA256_RE = /^[a-f0-9]{64}$/i;

/**
 * Extracts the exact user-facing release notes for `version` from a
 * Keep-a-Changelog `CHANGELOG.md`, enforcing a single matching version heading,
 * non-empty content, and GitHub Releases' safe character budget.
 */
function extractReleaseNotesForVersion(changelogPath, version, maxChars = DEFAULT_MAX_RELEASE_NOTES_CHARS) {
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
            matchCount += 1;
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

    const extracted = notes.join('\n').trim();
    if (extracted.length > maxChars) {
        throw new Error(
            `Release notes for [${version}] are ${extracted.length} characters, exceeding GitHub Releases' safe ${maxChars}-character limit.`
        );
    }
    return extracted;
}

/**
 * Computes the 64-hex SHA-256 digest of release notes content (UTF-8 string or Buffer).
 */
function computeReleaseNotesSha256(contentOrBuffer) {
    const hash = crypto.createHash('sha256');
    hash.update(Buffer.isBuffer(contentOrBuffer) ? contentOrBuffer : Buffer.from(String(contentOrBuffer), 'utf8'));
    return hash.digest('hex');
}

/**
 * Verifies that `release_notes.md` exists, is non-empty, and cryptographically
 * matches `provenance.releaseNotesSha256`.
 *
 * Explicitly distinguishes historical v1 provenance records (no
 * `provenanceSchemaVersion` / `< 2` and no `releaseNotesSha256`) from current
 * v2 records: legacy records fail closed by default with
 * `MISSING_RELEASE_NOTES_DIGEST` and are only accepted when
 * `options.allowLegacyProvenance === true`.
 */
function verifyReleaseNotesBinding(artifactDir, provenance, options = {}) {
    const violations = [];
    const allowLegacyProvenance = Boolean(options.allowLegacyProvenance);
    const releaseNotesPath = path.join(artifactDir, 'release_notes.md');

    if (!fs.existsSync(releaseNotesPath) || !fs.statSync(releaseNotesPath).isFile()) {
        violations.push({
            code: 'MISSING_ARTIFACT',
            artifact: 'release_notes.md',
            message: `Required release candidate file 'release_notes.md' is missing.`
        });
        return { passed: false, violations, actualReleaseNotesSha256: null, legacyProvenance: false };
    }

    const rawBytes = fs.readFileSync(releaseNotesPath);
    if (rawBytes.toString('utf8').trim().length === 0) {
        violations.push({
            code: 'EMPTY_ARTIFACT',
            artifact: 'release_notes.md',
            message: 'release_notes.md is empty.'
        });
        return { passed: false, violations, actualReleaseNotesSha256: null, legacyProvenance: false };
    }

    const actualReleaseNotesSha256 = computeReleaseNotesSha256(rawBytes);
    const schemaVersion = provenance && typeof provenance.provenanceSchemaVersion === 'number'
        ? provenance.provenanceSchemaVersion
        : 1;
    const expectedDigest = provenance ? provenance.releaseNotesSha256 : undefined;

    if (expectedDigest === undefined || expectedDigest === null || expectedDigest === '') {
        const isHistoricalV1 = schemaVersion < PROVENANCE_SCHEMA_VERSION;
        if (isHistoricalV1 && allowLegacyProvenance) {
            return {
                passed: true,
                violations: [],
                actualReleaseNotesSha256,
                legacyProvenance: true
            };
        }
        violations.push({
            code: 'MISSING_RELEASE_NOTES_DIGEST',
            artifact: 'release_notes.md',
            message: isHistoricalV1
                ? 'provenance.json uses legacy v1 schema without releaseNotesSha256; rebuild candidate with current tooling or pass --allow-legacy-provenance for historical inspection only.'
                : 'provenance.json (schema v2) is missing required 64-hex releaseNotesSha256.'
        });
        return { passed: false, violations, actualReleaseNotesSha256, legacyProvenance: isHistoricalV1 };
    }

    if (typeof expectedDigest !== 'string' || !SAFE_SHA256_RE.test(expectedDigest)) {
        violations.push({
            code: 'INVALID_RELEASE_NOTES_DIGEST',
            artifact: 'release_notes.md',
            message: `provenance.json has invalid releaseNotesSha256 '${String(expectedDigest)}' (expected 64-hex SHA-256).`
        });
        return { passed: false, violations, actualReleaseNotesSha256, legacyProvenance: false };
    }

    if (actualReleaseNotesSha256.toLowerCase() !== expectedDigest.toLowerCase()) {
        violations.push({
            code: 'RELEASE_NOTES_HASH_MISMATCH',
            artifact: 'release_notes.md',
            message: `SHA-256 mismatch for 'release_notes.md' (provenance=${expectedDigest}, actual=${actualReleaseNotesSha256}). Release notes were swapped or modified after candidate build.`
        });
        return { passed: false, violations, actualReleaseNotesSha256, legacyProvenance: false };
    }

    return {
        passed: true,
        violations: [],
        actualReleaseNotesSha256,
        legacyProvenance: false
    };
}

function extractVersionSections(changelogText) {
    const lines = changelogText.split(/\r?\n/);
    const sections = [];
    let current = null;

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const headerMatch = /^## \[([^\]]+)\](?:\s*-\s*(\d{4}-\d{2}-\d{2}))?\s*$/.exec(line);
        if (headerMatch) {
            if (current) {
                sections.push(current);
            }
            current = {
                version: headerMatch[1],
                date: headerMatch[2] || null,
                headerLine: i + 1,
                rawHeader: line,
                lines: []
            };
            continue;
        }
        if (current) {
            current.lines.push(line);
        }
    }
    if (current) {
        sections.push(current);
    }
    return sections;
}

function extractSubsections(sectionLines) {
    const subsections = [];
    let current = null;

    for (const line of sectionLines) {
        if (line.startsWith('### ')) {
            if (current) {
                subsections.push(current);
            }
            current = {
                heading: line.slice(4).trim(),
                lines: []
            };
            continue;
        }
        if (current) {
            current.lines.push(line);
        }
    }
    if (current) {
        subsections.push(current);
    }
    return subsections;
}

function normalizeBulletTitle(rawTitle) {
    return rawTitle
        .replace(/\([^)]*\)/g, '')
        .replace(/[`*_~]/g, '')
        .replace(/[^a-z0-9\s]/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

function extractBulletTitles(sectionLines) {
    const bullets = [];
    for (let i = 0; i < sectionLines.length; i++) {
        const match = /^- \*\*([^*]+)\*\*/.exec(sectionLines[i]);
        if (match) {
            bullets.push({
                raw: match[1].trim(),
                normalized: normalizeBulletTitle(match[1]),
                lineOffset: i + 1
            });
        }
    }
    return bullets;
}

function extractReferencedRepoPaths(sectionText) {
    const refs = new Set();
    const codeSpanPattern = /`([^`\r\n]+)`/g;
    let match;
    while ((match = codeSpanPattern.exec(sectionText)) !== null) {
        const token = match[1].trim();
        if (
            /^(?:src|scripts|docs|assets|security|\.github)\/[A-Za-z0-9_./*-]+$/.test(token) ||
            /^(?:package\.json|package-lock\.json|README\.md|CHANGELOG\.md|CONTRIBUTING\.md|SECURITY\.md|THIRD_PARTY_NOTICES\.txt|\.vscodeignore|\.vscode-test\.js|esbuild\.js)$/.test(token)
        ) {
            refs.add(token);
        }
    }
    return Array.from(refs);
}

function repoPathMatchesDisk(rootDir, relPath) {
    if (!relPath.includes('*')) {
        return fs.existsSync(path.join(rootDir, relPath));
    }
    // Wildcard reference (e.g. assets/execution-inspector-*.png or docs/*.md)
    const dirPart = path.dirname(relPath);
    const baseGlob = path.basename(relPath);
    const absDir = path.join(rootDir, dirPart);
    if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
        return false;
    }
    const regex = new RegExp('^' + baseGlob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    return fs.readdirSync(absDir).some(name => regex.test(name));
}

function hasBreakingSignal(commitMessages) {
    if (!Array.isArray(commitMessages)) {
        return false;
    }
    return commitMessages.some(msg => {
        const text = String(msg || '');
        return /\bBREAKING CHANGE\b/i.test(text) || /^[a-z]+(?:\([^)]*\))?!:/m.test(text);
    });
}

function validateReleaseNotesAndChangelog(options = {}) {
    const rootDir = options.rootDir || REPO_ROOT;
    const maxChars = typeof options.maxChars === 'number' ? options.maxChars : DEFAULT_MAX_RELEASE_NOTES_CHARS;
    const commitMessages = Array.isArray(options.commitMessages) ? options.commitMessages : [];
    const requireBreakingNotice = Boolean(options.requireBreakingNotice) || hasBreakingSignal(commitMessages);

    const errors = [];
    const warnings = [];
    const summary = {
        version: null,
        date: null,
        notesCharCount: 0,
        subsectionHeadings: [],
        bulletCount: 0,
        referencedPathCount: 0
    };

    const pkgPath = path.join(rootDir, 'package.json');
    const changelogPath = path.join(rootDir, 'CHANGELOG.md');

    if (!fs.existsSync(pkgPath)) {
        return { ok: false, errors: ['Missing package.json'], warnings, summary, extractedNotes: '' };
    }
    if (!fs.existsSync(changelogPath)) {
        return { ok: false, errors: ['Missing CHANGELOG.md'], warnings, summary, extractedNotes: '' };
    }

    let pkg;
    try {
        pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch (err) {
        return {
            ok: false,
            errors: [`Invalid JSON in package.json: ${err instanceof Error ? err.message : String(err)}`],
            warnings,
            summary,
            extractedNotes: ''
        };
    }

    const targetVersion = pkg.version;
    summary.version = targetVersion || null;
    if (typeof targetVersion !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(targetVersion)) {
        return {
            ok: false,
            errors: [`Invalid SemVer version in package.json: ${JSON.stringify(targetVersion)}`],
            warnings,
            summary,
            extractedNotes: ''
        };
    }

    const changelogText = fs.readFileSync(changelogPath, 'utf8');
    const sections = extractVersionSections(changelogText);
    const matchingSections = sections.filter(s => s.version === targetVersion);

    if (matchingSections.length === 0) {
        return {
            ok: false,
            errors: [`No CHANGELOG.md entry found for version [${targetVersion}]`],
            warnings,
            summary,
            extractedNotes: ''
        };
    }
    if (matchingSections.length > 1) {
        errors.push(`Duplicate CHANGELOG.md version header for [${targetVersion}] (${matchingSections.length} occurrences)`);
    }

    const active = matchingSections[0];
    if (sections[0].version !== targetVersion) {
        errors.push(`Active version [${targetVersion}] must be the topmost version section in CHANGELOG.md (found [${sections[0].version}] first)`);
    }

    summary.date = active.date;
    if (!active.date || Number.isNaN(Date.parse(`${active.date}T00:00:00Z`))) {
        errors.push(`Version [${targetVersion}] header must include a valid YYYY-MM-DD release date (got '${active.rawHeader}')`);
    }

    const extractedNotes = active.lines.join('\n').trim();
    summary.notesCharCount = extractedNotes.length;
    if (extractedNotes.length === 0) {
        errors.push(`Release notes section for [${targetVersion}] is empty`);
    }
    if (extractedNotes.length > maxChars) {
        errors.push(
            `Release notes for [${targetVersion}] are ${extractedNotes.length} characters, exceeding safe limit ${maxChars} (GitHub Releases hard limit is ${GITHUB_RELEASE_BODY_HARD_LIMIT})`
        );
    }

    // Check required grouped sections
    const subsections = extractSubsections(active.lines);
    summary.subsectionHeadings = subsections.map(s => s.heading);

    const hasAddedOrFixed = subsections.some(s => /\b(?:Added|Fixed)\b/i.test(s.heading));
    if (!hasAddedOrFixed) {
        errors.push('Active release section must include grouped Added and/or Fixed subsections');
    }

    const compatSub = subsections.find(s => /\b(?:Compatibility|Behavioral Changes|Breaking)\b/i.test(s.heading));
    if (!compatSub) {
        errors.push('Active release section must include a Compatibility / Behavioral Changes section');
    }

    const deferredSub = subsections.find(s => /\b(?:Known Limitations|Deferred)\b/i.test(s.heading));
    if (!deferredSub) {
        errors.push('Active release section must include a Known Limitations & Deferred Items section');
    } else {
        const deferredBody = deferredSub.lines.join('\n');
        if (!/\bdeferred\b/i.test(deferredBody)) {
            errors.push('Known Limitations & Deferred Items section must explicitly distinguish deferred items');
        }
    }

    // Check breaking / behavioral change coverage when signaled
    if (requireBreakingNotice) {
        const breakingSub = subsections.find(s => /\b(?:Breaking|Behavioral Changes|Upgrade Notes)\b/i.test(s.heading));
        const hasMigrationGuidance = breakingSub
            ? /\b(?:breaking|upgrade|migrat|rejected|require|configure)\b/i.test(breakingSub.lines.join('\n'))
            : false;
        if (!breakingSub || !hasMigrationGuidance) {
            errors.push(
                'Breaking or behavioral change detected without an explicit Breaking / Compatibility & Behavioral Changes section containing upgrade guidance'
            );
        }
    }

    // Check duplicate / already-documented changes inside the active release
    const bullets = extractBulletTitles(active.lines);
    summary.bulletCount = bullets.length;
    const seenBullets = new Map();
    for (const b of bullets) {
        if (!b.normalized) {
            continue;
        }
        if (seenBullets.has(b.normalized)) {
            errors.push(`Already documented duplicate change in [${targetVersion}]: '${b.raw}'`);
        } else {
            seenBullets.set(b.normalized, b.raw);
        }
    }

    // Verify every referenced repository file path exists on disk (traceability)
    const referencedPaths = extractReferencedRepoPaths(extractedNotes);
    summary.referencedPathCount = referencedPaths.length;
    if (referencedPaths.length === 0) {
        errors.push(`Release notes for [${targetVersion}] must reference actual changed repository paths for traceability`);
    }
    for (const relPath of referencedPaths) {
        if (!repoPathMatchesDisk(rootDir, relPath)) {
            errors.push(`Untraceable path referenced in [${targetVersion}] release notes (not found on disk): ${relPath}`);
        }
    }

    return {
        ok: errors.length === 0,
        errors,
        warnings,
        summary,
        extractedNotes
    };
}

if (require.main === module) {
    const result = validateReleaseNotesAndChangelog({ rootDir: REPO_ROOT });
    if (!result.ok) {
        console.error('[verify-release-notes] FAILED:');
        for (const err of result.errors) {
            console.error(`  - ${err}`);
        }
        process.exit(1);
    }
    console.log(
        `[verify-release-notes] PASS (v${result.summary.version} - ${result.summary.date}, ${result.summary.notesCharCount} chars, ${result.summary.subsectionHeadings.length} sections, ${result.summary.bulletCount} grouped entries, ${result.summary.referencedPathCount} traceable paths)`
    );
}

module.exports = {
    GITHUB_RELEASE_BODY_HARD_LIMIT,
    DEFAULT_MAX_RELEASE_NOTES_CHARS,
    PROVENANCE_SCHEMA_VERSION,
    extractReleaseNotesForVersion,
    computeReleaseNotesSha256,
    verifyReleaseNotesBinding,
    extractVersionSections,
    extractSubsections,
    extractBulletTitles,
    extractReferencedRepoPaths,
    hasBreakingSignal,
    validateReleaseNotesAndChangelog
};
