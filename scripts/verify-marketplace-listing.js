#!/usr/bin/env node
'use strict';

/**
 * Zero-dependency VS Code Marketplace listing validator (DEV-005 / DEV-008).
 *
 * Verifies that the Marketplace listing (`package.json` metadata + `README.md`
 * presentation + referenced `assets/*` media + `.vscodeignore` packaging rules)
 * matches the actual release candidate artifact without unsupported claims,
 * missing optional-feature disclosures, or outdated/broken screenshots.
 */

const fs = require('fs');
const path = require('path');

const REPO_ROOT = path.resolve(__dirname, '..');

const VALID_MARKETPLACE_CATEGORIES = new Set([
    'AI',
    'Azure',
    'Chat',
    'Data Science',
    'Debuggers',
    'Education',
    'Extension Packs',
    'Formatters',
    'Keymaps',
    'Language Packs',
    'Linters',
    'Machine Learning',
    'Notebooks',
    'Other',
    'Programming Languages',
    'SCM Providers',
    'Snippets',
    'Testing',
    'Themes',
    'Visualization'
]);

const UNSUPPORTED_CLAIM_PATTERNS = [
    { id: 'overstated-o1-indexing', label: 'O(1) in-memory indexing', regex: /\bO\(1\)\s+in-memory\s+indexing\b/i },
    { id: 'overstated-zero-latency', label: '0ms / zero-latency claim', regex: /\b(?:0\s*ms\s+lag|zero[\s-]+latency)\b/i },
    { id: 'overstated-universal-runner', label: 'unsupported universal runner claim', regex: /\bexecutes?\s+all\s+(?:gherkin|bdd)\s+frameworks\b/i },
    { id: 'unverifiable-hype-ultimate', label: 'unverifiable "ultimate" hype', regex: /\bthe\s+ultimate\s+gherkin\b/i },
    { id: 'unverifiable-hype-premium', label: 'unverifiable "premium" hype', regex: /\bpremium\s+(?:vs\s*code\s+)?(?:testing|interactive)\b/i }
];

const DEFAULT_OUTDATED_ASSETS = [
    'assets/debug-demo.gif'
];

const REQUIRED_OPTIONAL_FEATURE_DISCLOSURES = [
    {
        id: 'optional-no-python',
        description: 'Universal editing/formatting/linting without Python',
        regex: /without\s+python|no\s+python\s+required/i
    },
    {
        id: 'optional-debugging-prereq',
        description: 'Optional debugging requirement (ms-python.python or ms-python.debugpy)',
        regex: /ms-python\.python[\s\S]{0,80}ms-python\.debugpy/i
    },
    {
        id: 'optional-restricted-mode',
        description: 'Restricted Mode / untrusted workspace capability limits',
        regex: /Restricted\s+Mode/i
    },
    {
        id: 'optional-virtual-workspaces',
        description: 'Virtual workspaces capability limits',
        regex: /Virtual\s+workspaces/i
    },
    {
        id: 'optional-non-behave-scope',
        description: 'Non-Behave frameworks explicitly excluded from built-in execution',
        regex: /Not\s+executed\s+by\s+built-in\s+runner/i
    }
];

function extractReferencedRepoAssets(readmeText) {
    const refs = [];
    const seen = new Set();

    const addRef = (rawUrl, assetRelPath) => {
        const normalized = assetRelPath.replace(/\\/g, '/').replace(/^\.\//, '');
        const key = `${rawUrl}=>${normalized}`;
        if (seen.has(key)) {
            return;
        }
        seen.add(key);
        refs.push({ rawUrl, relativePath: normalized });
    };

    const rawGithubPattern = /https:\/\/raw\.githubusercontent\.com\/carlos-camara\/vscode-gherkin-powertools\/[^/\s"')>]+\/(assets\/[^\s"')>?#]+)/gi;
    let match;
    while ((match = rawGithubPattern.exec(readmeText)) !== null) {
        addRef(match[0], match[1]);
    }

    const localImgPattern = /(?:src=["']|!\[[^\]]*\]\()((?:\.\/)?assets\/[^\s"')>?#]+)/gi;
    while ((match = localImgPattern.exec(readmeText)) !== null) {
        addRef(match[1], match[1]);
    }

    return refs;
}

function inspectImageBinary(filePath) {
    const buf = fs.readFileSync(filePath);
    const ext = path.extname(filePath).toLowerCase();

    if (buf.length === 0) {
        return { valid: false, reason: 'file is empty (0 bytes)', bytes: 0 };
    }

    if (ext === '.png') {
        if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47 || buf.readUInt32BE(4) !== 0x0d0a1a0a) {
            return { valid: false, reason: 'invalid PNG signature', bytes: buf.length };
        }
        const width = buf.readUInt32BE(16);
        const height = buf.readUInt32BE(20);
        if (width <= 0 || height <= 0) {
            return { valid: false, reason: `invalid PNG dimensions (${width}x${height})`, bytes: buf.length };
        }
        return { valid: true, format: 'png', width, height, bytes: buf.length };
    }

    if (ext === '.gif') {
        const header = buf.subarray(0, 6).toString('ascii');
        if (buf.length < 13 || (header !== 'GIF89a' && header !== 'GIF87a')) {
            return { valid: false, reason: `invalid GIF header (${header})`, bytes: buf.length };
        }
        const width = buf.readUInt16LE(6);
        const height = buf.readUInt16LE(8);
        if (width <= 0 || height <= 0) {
            return { valid: false, reason: `invalid GIF dimensions (${width}x${height})`, bytes: buf.length };
        }
        return { valid: true, format: 'gif', header, width, height, bytes: buf.length };
    }

    if (ext === '.jpg' || ext === '.jpeg') {
        if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
            return { valid: false, reason: 'invalid JPEG header', bytes: buf.length };
        }
        return { valid: true, format: 'jpeg', bytes: buf.length };
    }

    if (ext === '.svg') {
        const text = buf.toString('utf8');
        if (!/<svg[\s>]/i.test(text)) {
            return { valid: false, reason: 'missing <svg> root element', bytes: buf.length };
        }
        return { valid: true, format: 'svg', bytes: buf.length };
    }

    return { valid: false, reason: `unsupported Marketplace image extension '${ext}'`, bytes: buf.length };
}

function isExcludedByVscodeIgnore(ignoreText, relPath) {
    const normalized = relPath.replace(/\\/g, '/').replace(/^\.\//, '');
    const lines = ignoreText
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line.length > 0 && !line.startsWith('#'));

    for (const rule of lines) {
        if (rule === normalized) {
            return true;
        }
        if (rule.endsWith('/**') && normalized.startsWith(rule.slice(0, -2))) {
            return true;
        }
        if (rule.startsWith('assets/*.') && normalized.startsWith('assets/')) {
            const ext = rule.slice('assets/*'.length);
            if (normalized.endsWith(ext) && !normalized.slice('assets/'.length).includes('/')) {
                return true;
            }
        }
    }
    return false;
}

function validateMarketplaceListing(options = {}) {
    const rootDir = options.rootDir || REPO_ROOT;
    const outdatedAssets = new Set(
        (options.outdatedAssets || DEFAULT_OUTDATED_ASSETS).map(p => p.replace(/\\/g, '/').replace(/^\.\//, ''))
    );
    const maxAssetAgeMs = typeof options.maxAssetAgeMs === 'number' ? options.maxAssetAgeMs : null;
    const referenceNowMs = typeof options.nowMs === 'number' ? options.nowMs : Date.now();

    const errors = [];
    const warnings = [];
    const summary = {
        displayName: null,
        version: null,
        enginesVscode: null,
        referencedAssets: []
    };

    const pkgPath = path.join(rootDir, 'package.json');
    const readmePath = path.join(rootDir, 'README.md');
    const ignorePath = path.join(rootDir, '.vscodeignore');

    if (!fs.existsSync(pkgPath)) {
        return { ok: false, errors: ['Missing package.json'], warnings, summary };
    }
    if (!fs.existsSync(readmePath)) {
        return { ok: false, errors: ['Missing README.md'], warnings, summary };
    }

    let pkg;
    try {
        pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch (err) {
        return {
            ok: false,
            errors: [`Invalid JSON in package.json: ${err instanceof Error ? err.message : String(err)}`],
            warnings,
            summary
        };
    }

    const readmeText = fs.readFileSync(readmePath, 'utf8');
    const ignoreText = fs.existsSync(ignorePath) ? fs.readFileSync(ignorePath, 'utf8') : '';

    // 1. Validate package.json Marketplace metadata
    summary.displayName = pkg.displayName || null;
    summary.version = pkg.version || null;
    summary.enginesVscode = pkg.engines?.vscode || null;

    if (typeof pkg.displayName !== 'string' || pkg.displayName.trim().length < 5 || pkg.displayName.length > 64) {
        errors.push(`package.json displayName must be 5..64 characters (got ${JSON.stringify(pkg.displayName)})`);
    }
    if (typeof pkg.description !== 'string' || pkg.description.trim().length < 20 || pkg.description.length > 200) {
        errors.push(`package.json description must be 20..200 characters (got length ${pkg.description ? pkg.description.length : 0})`);
    }
    if (typeof pkg.publisher !== 'string' || !/^[a-z0-9-]+$/i.test(pkg.publisher)) {
        errors.push(`package.json publisher is missing or invalid (${JSON.stringify(pkg.publisher)})`);
    }
    if (typeof pkg.version !== 'string' || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(pkg.version)) {
        errors.push(`package.json version is not valid SemVer (${JSON.stringify(pkg.version)})`);
    }
    if (typeof pkg.engines?.vscode !== 'string' || !/^\^\d+\.\d+\.\d+$/.test(pkg.engines.vscode)) {
        errors.push(`package.json engines.vscode must be a caret SemVer range (got ${JSON.stringify(pkg.engines?.vscode)})`);
    }

    if (!Array.isArray(pkg.categories) || pkg.categories.length === 0) {
        errors.push('package.json categories must be a non-empty array');
    } else {
        for (const cat of pkg.categories) {
            if (!VALID_MARKETPLACE_CATEGORIES.has(cat)) {
                errors.push(`Unsupported VS Code Marketplace category in package.json: '${cat}'`);
            }
        }
    }

    if (!Array.isArray(pkg.keywords) || pkg.keywords.length === 0 || pkg.keywords.length > 30) {
        errors.push('package.json keywords must contain 1..30 entries');
    } else {
        const dedup = new Set(pkg.keywords.map(k => String(k).toLowerCase()));
        if (dedup.size !== pkg.keywords.length) {
            errors.push('package.json keywords contain duplicate entries');
        }
    }

    if (!pkg.galleryBanner || typeof pkg.galleryBanner.color !== 'string' || !/^#[0-9a-fA-F]{6}$/.test(pkg.galleryBanner.color)) {
        errors.push('package.json galleryBanner.color must be a 6-digit hex color');
    }
    if (!pkg.galleryBanner || (pkg.galleryBanner.theme !== 'dark' && pkg.galleryBanner.theme !== 'light')) {
        errors.push('package.json galleryBanner.theme must be "dark" or "light"');
    }

    for (const [label, urlVal] of [
        ['repository.url', pkg.repository?.url],
        ['bugs.url', pkg.bugs?.url],
        ['homepage', pkg.homepage],
        ['qna', pkg.qna]
    ]) {
        if (typeof urlVal !== 'string' || !urlVal.startsWith('https://')) {
            errors.push(`package.json ${label} must be an https:// URL (got ${JSON.stringify(urlVal)})`);
        }
    }

    // Icon must exist, be valid PNG, and NOT excluded from VSIX
    if (typeof pkg.icon !== 'string' || !pkg.icon.trim()) {
        errors.push('package.json icon is missing');
    } else {
        const iconRel = pkg.icon.replace(/\\/g, '/').replace(/^\.\//, '');
        const iconAbs = path.join(rootDir, iconRel);
        if (!fs.existsSync(iconAbs)) {
            errors.push(`package.json icon does not exist on disk: ${iconRel}`);
        } else {
            const iconInfo = inspectImageBinary(iconAbs);
            if (!iconInfo.valid || iconInfo.format !== 'png') {
                errors.push(`package.json icon must be a valid PNG (${iconInfo.reason || iconInfo.format})`);
            }
        }
        if (ignoreText && isExcludedByVscodeIgnore(ignoreText, iconRel)) {
            errors.push(`package.json icon '${iconRel}' is accidentally excluded by .vscodeignore`);
        }
    }

    // 2. Unsupported compatibility / performance claims across description and README
    const combinedListing = `${pkg.description || ''}\n${readmeText}`;
    for (const rule of UNSUPPORTED_CLAIM_PATTERNS) {
        if (rule.regex.test(combinedListing)) {
            errors.push(`Unsupported Marketplace claim detected (${rule.id}): ${rule.label}`);
        }
    }

    // 3. Minimum VS Code engine parity in README
    if (typeof pkg.engines?.vscode === 'string') {
        const minVersion = pkg.engines.vscode.replace(/^\^/, '');
        if (!readmeText.includes(minVersion)) {
            errors.push(`README.md must disclose minimum supported VS Code version ${minVersion} matching package.json engines.vscode`);
        }
    }

    // 4. Optional-feature & capability disclosures must match declared manifest capabilities
    for (const disclosure of REQUIRED_OPTIONAL_FEATURE_DISCLOSURES) {
        if (!disclosure.regex.test(readmeText)) {
            errors.push(`Missing optional-feature disclosure (${disclosure.id}): ${disclosure.description}`);
        }
    }

    if (pkg.capabilities?.untrustedWorkspaces?.supported !== 'limited') {
        errors.push('package.json capabilities.untrustedWorkspaces.supported must be "limited" to match README disclosure');
    }
    if (pkg.capabilities?.virtualWorkspaces?.supported !== 'limited') {
        errors.push('package.json capabilities.virtualWorkspaces.supported must be "limited" to match README disclosure');
    }

    // 5. Verify every setting referenced in README Essential Configuration exists in package.json
    const configProps = new Set(Object.keys(pkg.contributes?.configuration?.properties || {}));
    const settingMatches = Array.from(readmeText.matchAll(/`(gherkinPowerTools\.[a-zA-Z0-9_.]+)`/g));
    const unknownSettings = new Set();
    for (const m of settingMatches) {
        if (!configProps.has(m[1])) {
            unknownSettings.add(m[1]);
        }
    }
    for (const key of unknownSettings) {
        errors.push(`README.md references unknown configuration setting not in package.json: ${key}`);
    }

    // 6. Validate all referenced Marketplace screenshots/GIFs (existence, binary validity, outdated check, optional freshness)
    const refs = extractReferencedRepoAssets(readmeText);
    if (refs.length < 4) {
        errors.push(`Expected at least 4 visual assets embedded in README.md, found ${refs.length}`);
    }

    for (const ref of refs) {
        const absPath = path.join(rootDir, ref.relativePath);
        if (outdatedAssets.has(ref.relativePath)) {
            errors.push(`Outdated screenshot/GIF referenced in README.md: ${ref.relativePath}`);
            continue;
        }
        if (!fs.existsSync(absPath)) {
            errors.push(`Missing Marketplace visual asset referenced in README.md: ${ref.relativePath}`);
            continue;
        }
        const info = inspectImageBinary(absPath);
        if (!info.valid) {
            errors.push(`Corrupted Marketplace visual asset '${ref.relativePath}': ${info.reason}`);
            continue;
        }
        if (maxAssetAgeMs !== null) {
            const stat = fs.statSync(absPath);
            const ageMs = referenceNowMs - stat.mtimeMs;
            if (ageMs > maxAssetAgeMs) {
                errors.push(
                    `Outdated Marketplace asset '${ref.relativePath}': last modified ${Math.round(ageMs / 86400000)}d ago exceeds max age`
                );
                continue;
            }
        }
        summary.referencedAssets.push({
            relativePath: ref.relativePath,
            format: info.format,
            width: info.width || null,
            height: info.height || null,
            bytes: info.bytes
        });
    }

    // 7. Verify README embeds the verified v1.8.9 showcase assets
    const referencedPaths = new Set(refs.map(r => r.relativePath));
    for (const requiredAsset of [
        'assets/logo-transparent.png',
        'assets/run-demo.gif',
        'assets/create-step.gif',
        'assets/dashboard.gif',
        'assets/impact-analysis.gif',
        'assets/execution-inspector-demo.gif'
    ]) {
        if (!referencedPaths.has(requiredAsset)) {
            errors.push(`README.md is missing required v1.8.9 Marketplace visual asset: ${requiredAsset}`);
        }
    }

    return {
        ok: errors.length === 0,
        errors,
        warnings,
        summary
    };
}

if (require.main === module) {
    const result = validateMarketplaceListing({ rootDir: REPO_ROOT });
    if (!result.ok) {
        console.error('[verify-marketplace-listing] FAILED:');
        for (const err of result.errors) {
            console.error(`  - ${err}`);
        }
        process.exit(1);
    }
    console.log(`[verify-marketplace-listing] PASS (${result.summary.displayName} v${result.summary.version}, engines.vscode=${result.summary.enginesVscode}):`);
    for (const asset of result.summary.referencedAssets) {
        const dims = asset.width && asset.height ? `${asset.width}x${asset.height}, ` : '';
        console.log(`  - ${asset.relativePath} (${dims}${(asset.bytes / 1024).toFixed(1)} KB)`);
    }
}

module.exports = {
    VALID_MARKETPLACE_CATEGORIES,
    UNSUPPORTED_CLAIM_PATTERNS,
    DEFAULT_OUTDATED_ASSETS,
    REQUIRED_OPTIONAL_FEATURE_DISCLOSURES,
    extractReferencedRepoAssets,
    inspectImageBinary,
    isExcludedByVscodeIgnore,
    validateMarketplaceListing
};
