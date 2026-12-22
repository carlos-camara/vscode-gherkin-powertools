#!/usr/bin/env node
'use strict';

/**
 * Zero-dependency Release Notes & CHANGELOG validator (DEV-005).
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

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');
const GITHUB_RELEASE_BODY_HARD_LIMIT = 125000;
const DEFAULT_MAX_RELEASE_NOTES_CHARS = 120000;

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
    extractVersionSections,
    extractSubsections,
    extractBulletTitles,
    extractReferencedRepoPaths,
    hasBreakingSignal,
    validateReleaseNotesAndChangelog
};
