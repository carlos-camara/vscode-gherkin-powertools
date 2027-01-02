const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');
const { readZipEntries } = require('./verify-reproducible-build');

const CONFIG = {
    maxCompressedSizeBytes: 5 * 1024 * 1024,   // 5 MB
    maxUncompressedSizeBytes: 15 * 1024 * 1024, // 15 MB
    requiredFiles: [
        'extension/package.json',
        'extension/language-configuration.json',
        'extension/syntaxes/gherkin.tmLanguage.json',
        'extension/dist/extension.js',
        'extension/readme.md',
        'extension/THIRD_PARTY_NOTICES.txt',
        'extension/assets/logo-transparent.png',
        'extension/assets/execution-inspector.svg',
        'extension/assets/vscode_behave_formatter.py',
        'extension/assets/vscode_pytest_bdd_collector.py',
        'extension/assets/vscode_pytest_bdd_reporter.py',
        'extension/assets/vendor/chart.umd.min.js',
        'extension/gherkin-powertools.schema.json',
        'extension/schemas/suppressions.schema.json'
    ],
    allowedPythonFiles: [
        'extension/assets/vscode_behave_formatter.py',
        'extension/assets/vscode_pytest_bdd_collector.py',
        'extension/assets/vscode_pytest_bdd_reporter.py'
    ],
    allowedWebviewAssets: [
        'extension/assets/vendor/chart.umd.min.js'
    ],
    staticAllowedFiles: [
        '[Content_Types].xml',
        'extension.vsixmanifest',
        'extension/package.json',
        'extension/readme.md',
        'extension/changelog.md',
        'extension/SECURITY.md',
        'extension/LICENSE',
        'extension/LICENSE.txt',
        'extension/LICENSE.md',
        'extension/THIRD_PARTY_NOTICES.txt',
        'extension/language-configuration.json',
        'extension/snippets.json',
        'extension/gherkin-powertools.schema.json',
        'extension/schemas/suppressions.schema.json',
        'extension/syntaxes/gherkin.tmLanguage.json',
        'extension/dist/extension.js',
        'extension/assets/logo-transparent.png',
        'extension/assets/execution-inspector.svg',
        'extension/assets/vscode_behave_formatter.py',
        'extension/assets/vscode_pytest_bdd_collector.py',
        'extension/assets/vscode_pytest_bdd_reporter.py',
        'extension/assets/vendor/chart.umd.min.js'
    ],
    forbiddenPatterns: [
        { pattern: /\.ts$/i, description: 'TypeScript source files' },
        { pattern: /\.map$/i, description: 'Source map files' },
        { pattern: /^extension\/src\//i, description: 'Source directory (src/)' },
        { pattern: /^extension\/out\//i, description: 'Compiled test/build directory (out/)' },
        { pattern: /^extension\/node_modules\//i, description: 'Unbundled node_modules directory (runtime is bundled into dist/extension.js)' },
        { pattern: /^extension\/docs\//i, description: 'Documentation source folder (docs/)' },
        { pattern: /^extension\/scripts\//i, description: 'Repository build/CI scripts folder (scripts/)' },
        { pattern: /^extension\/security\//i, description: 'Internal policy folder (security/)' },
        { pattern: /^extension\/coverage\//i, description: 'Test coverage output (coverage/)' },
        { pattern: /^extension\/test-results\//i, description: 'Test results folder (test-results/)' },
        { pattern: /^extension\/(tmp|temp|venv|skills|private|test-fixtures|features)\//i, description: 'Internal, private fixture, or temporary directory' },
        { pattern: /\.feature$/i, description: 'Private or sample Gherkin .feature fixture' },
        { pattern: /\.(gif|mp4|webm|webp)$/i, description: 'Heavy media asset' },
        { pattern: /\.(pem|key|p12|pfx|jks)$/i, description: 'Private key or certificate material' },
        { pattern: /(?:^|\/)\.env(?:\..+)?$/i, description: 'Environment secret file (.env)' },
        { pattern: /(?:^|\/)__pycache__(?:\/|$)|\.(?:pyc|pyo)$/i, description: 'Python bytecode cache' },
        { pattern: /^extension\/(?!node_modules\/)(?!(readme|changelog|security|license|assets\/walkthrough\/)).*\.md$/i, description: 'Unapproved markdown document' },
        { pattern: /tsconfig\.json$/i, description: 'TypeScript configuration file' },
        { pattern: /esbuild\.js$/i, description: 'Build script file' },
        { pattern: /package-lock\.json$/i, description: 'NPM package lock file' },
        { pattern: /^extension\/dist\/cli\.js$/i, description: 'Standalone CLI bundle (distributed via npm, not VSIX)' },
        { pattern: /^extension\/(checksums\.txt|provenance\.json|release_notes\.md|smoke-test-report\.json|skip_upload\.marker)$/i, description: 'Release pipeline provenance/metadata artifact' }
    ],
    secretContentPatterns: [
        { name: 'Private Key Block', pattern: /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP )?PRIVATE KEY-----/ },
        { name: 'GitHub Personal Access Token', pattern: /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
        { name: 'GitLab Personal Access Token', pattern: /\bglpat-[A-Za-z0-9_-]{16,}\b/ },
        { name: 'npm Access Token', pattern: /\bnpm_[A-Za-z0-9]{20,}\b/ },
        { name: 'AWS Access Key ID', pattern: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
        { name: 'Slack API Token', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
        { name: 'Live API Secret Key', pattern: /\bsk-live-[A-Za-z0-9_-]{16,}\b/ },
        { name: 'Embedded Database Credentials', pattern: /\b(?:postgres|postgresql|mysql|mongodb|redis):\/\/[^/\s:@]+:[^/\s@]+@[^\s/]+/i }
    ],
    textFileExtensions: new Set([
        '.js', '.cjs', '.mjs', '.json', '.md', '.txt', '.py', '.xml', '.svg',
        '.yml', '.yaml', '.css', '.html', '.htm', '.env', '.ini', '.cfg', '.vsixmanifest', ''
    ])
};

function getManifestWalkthroughFiles(pkg) {
    const files = new Set();
    const walkthroughs = pkg?.contributes?.walkthroughs;
    if (!Array.isArray(walkthroughs)) {
        return [];
    }
    for (const walkthrough of walkthroughs) {
        if (!Array.isArray(walkthrough.steps)) {
            continue;
        }
        for (const step of walkthrough.steps) {
            const media = step.media;
            if (!media || typeof media !== 'object') {
                continue;
            }
            for (const field of ['markdown', 'image', 'svg']) {
                const value = media[field];
                if (typeof value === 'string' && value.trim()) {
                    files.add(`extension/${value.replace(/\\/g, '/').replace(/^\.\//, '')}`);
                } else if (value && typeof value === 'object') {
                    for (const variant of Object.values(value)) {
                        if (typeof variant === 'string' && variant.trim()) {
                            files.add(`extension/${variant.replace(/\\/g, '/').replace(/^\.\//, '')}`);
                        }
                    }
                }
            }
        }
    }
    return Array.from(files).sort();
}

function getDeclaredManifestResourceFiles(pkg) {
    const files = new Set();
    const addPath = (raw) => {
        if (typeof raw === 'string' && raw.trim()) {
            files.add(`extension/${raw.trim().replace(/\\/g, '/').replace(/^\.\//, '')}`);
        }
    };
    addPath(pkg?.main);
    addPath(pkg?.icon);
    for (const lang of pkg?.contributes?.languages || []) {
        addPath(lang?.configuration);
    }
    for (const grammar of pkg?.contributes?.grammars || []) {
        addPath(grammar?.path);
    }
    for (const snippet of pkg?.contributes?.snippets || []) {
        addPath(snippet?.path);
    }
    for (const containers of Object.values(pkg?.contributes?.viewsContainers || {})) {
        if (Array.isArray(containers)) {
            for (const container of containers) {
                addPath(container?.icon);
            }
        }
    }
    for (const validation of pkg?.contributes?.jsonValidation || []) {
        addPath(validation?.url);
    }
    for (const wtFile of getManifestWalkthroughFiles(pkg)) {
        files.add(wtFile);
    }
    return Array.from(files).sort();
}

function getAllFiles(dirPath, arrayOfFiles = []) {
    const files = fs.readdirSync(dirPath);
    files.forEach((file) => {
        const fullPath = path.join(dirPath, file);
        if (fs.statSync(fullPath).isDirectory()) {
            arrayOfFiles = getAllFiles(fullPath, arrayOfFiles);
        } else {
            arrayOfFiles.push(fullPath);
        }
    });
    return arrayOfFiles;
}

function formatBytes(bytes) {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function isHiddenArchivePath(relPath) {
    return relPath.split('/').some(seg => seg.startsWith('.') && seg !== '.' && seg !== '..');
}

function isTextScannableFile(relPath, sizeBytes) {
    if (sizeBytes === 0 || sizeBytes > 5 * 1024 * 1024) {
        return false;
    }
    const base = path.posix.basename(relPath);
    if (base.startsWith('.')) {
        return true;
    }
    const ext = path.posix.extname(relPath).toLowerCase();
    return CONFIG.textFileExtensions.has(ext);
}

/**
 * Scans text content for high-confidence credential/secret patterns.
 * Returns matched rule names only (never echoing raw secret material).
 */
function scanContentForSecrets(content) {
    if (!content || typeof content !== 'string') {
        return [];
    }
    const matches = [];
    for (const rule of CONFIG.secretContentPatterns) {
        if (rule.pattern.test(content)) {
            matches.push(rule.name);
        }
    }
    return matches;
}

function findExistingCaseInsensitive(extractedDir, relPath) {
    const direct = path.join(extractedDir, relPath);
    if (fs.existsSync(direct)) {
        return direct;
    }
    const parts = relPath.split('/');
    let cur = extractedDir;
    for (const part of parts) {
        if (!fs.existsSync(cur) || !fs.statSync(cur).isDirectory()) {
            return null;
        }
        const entries = fs.readdirSync(cur);
        const match = entries.find(e => e.toLowerCase() === part.toLowerCase());
        if (!match) {
            return null;
        }
        cur = path.join(cur, match);
    }
    return cur;
}

function extractZip(zipPath, targetDir) {
    const resolvedTargetDir = path.resolve(targetDir);
    const entries = readZipEntries(zipPath);
    for (const entry of entries) {
        const safeRel = entry.name.replace(/\\/g, '/');
        if (safeRel.startsWith('/') || safeRel.split('/').includes('..')) {
            throw new Error(`Unsafe ZIP entry path (path traversal): ${entry.name}`);
        }
        const outPath = path.resolve(resolvedTargetDir, ...safeRel.split('/'));
        if (!outPath.startsWith(resolvedTargetDir + path.sep) && outPath !== resolvedTargetDir) {
            throw new Error(`Unsafe ZIP entry resolves outside target directory: ${entry.name}`);
        }
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, entry.payload);
    }
}

/**
 * Validates bundled runtime Python plugins inside an extracted VSIX directory
 * for versioned protocol constants, dedicated channel env vars, and absence of
 * global plugin registration or package auto-installation.
 */
function validateBundledPythonPlugins(extractedDir) {
    const violations = [];
    const forbiddenGlobalPatterns = [
        { name: 'pytest11 entry-point registration', pattern: /\bpytest11\b/i },
        { name: 'setuptools entry_points registration', pattern: /\bentry_points\s*=/i },
        { name: 'pip install invocation', pattern: /\bpip\s+install\b/i },
        { name: 'sitecustomize/usercustomize hook', pattern: /\b(?:site|user)customize\b/i }
    ];

    const pytestPluginSpecs = [
        {
            relPath: 'extension/assets/vscode_pytest_bdd_collector.py',
            expectedEnvVar: 'GHERKIN_POWERTOOLS_COLLECTION_REPORT',
            expectedSchemaVersion: 1
        },
        {
            relPath: 'extension/assets/vscode_pytest_bdd_reporter.py',
            expectedEnvVar: 'GHERKIN_POWERTOOLS_PYTEST_EVENTS',
            expectedSchemaVersion: 1
        }
    ];

    for (const spec of pytestPluginSpecs) {
        const pluginPath = findExistingCaseInsensitive(extractedDir, spec.relPath);
        if (!pluginPath) {
            continue;
        }
        const source = fs.readFileSync(pluginPath, 'utf8');
        const schemaMatch = source.match(/^\s*SCHEMA_VERSION\s*=\s*(\d+)\s*$/m);
        if (!schemaMatch || Number(schemaMatch[1]) !== spec.expectedSchemaVersion) {
            violations.push({
                type: 'Invalid Bundled Python Plugin Protocol',
                file: spec.relPath,
                description: `Bundled plugin must declare SCHEMA_VERSION = ${spec.expectedSchemaVersion}`
            });
        }
        if (!source.includes(spec.expectedEnvVar)) {
            violations.push({
                type: 'Invalid Bundled Python Plugin Protocol',
                file: spec.relPath,
                description: `Bundled plugin is missing dedicated channel env var "${spec.expectedEnvVar}"`
            });
        }
        if (!source.includes('GHERKIN_POWERTOOLS_CHANNEL_NONCE')) {
            violations.push({
                type: 'Invalid Bundled Python Plugin Protocol',
                file: spec.relPath,
                description: 'Bundled plugin is missing per-invocation channel nonce support ("GHERKIN_POWERTOOLS_CHANNEL_NONCE")'
            });
        }
        for (const rule of forbiddenGlobalPatterns) {
            if (rule.pattern.test(source)) {
                violations.push({
                    type: 'Forbidden Global Plugin Registration',
                    file: spec.relPath,
                    description: `Bundled plugin must not contain ${rule.name}`
                });
            }
        }
    }

    const behavePath = findExistingCaseInsensitive(extractedDir, 'extension/assets/vscode_behave_formatter.py');
    if (behavePath) {
        const source = fs.readFileSync(behavePath, 'utf8');
        for (const rule of forbiddenGlobalPatterns) {
            if (rule.pattern.test(source)) {
                violations.push({
                    type: 'Forbidden Global Plugin Registration',
                    file: 'extension/assets/vscode_behave_formatter.py',
                    description: `Bundled formatter must not contain ${rule.name}`
                });
            }
        }
    }

    return violations;
}

/**
 * Audits an extracted VSIX directory against the strict asset allowlist,
 * hidden-file rules, Python-script and webview-asset rules, secret content
 * scanner, license verification, manifest integrity, and size thresholds.
 */
function auditExtractedDirectory(extractedDir, options = {}) {
    const vsixLabel = options.vsixPath || extractedDir;
    const compressedSizeBytes = typeof options.compressedSizeBytes === 'number' ? options.compressedSizeBytes : 0;

    const validation = {
        vsixPath: vsixLabel,
        compressedSizeBytes,
        uncompressedSizeBytes: 0,
        totalFileCount: 0,
        checksPassed: true,
        summary: [],
        violations: [],
        requiredAssetsCheck: [],
        fileList: []
    };

    const addViolation = (type, file, description) => {
        validation.violations.push({ type, file, description });
        validation.checksPassed = false;
    };

    const allExtractedFiles = getAllFiles(extractedDir);
    validation.totalFileCount = allExtractedFiles.length;

    // Parse package.json first so dynamic walkthrough allowlist entries are known
    let manifestWalkthroughFiles = [];
    const packageJsonPath = path.join(extractedDir, 'extension', 'package.json');
    if (fs.existsSync(packageJsonPath)) {
        try {
            const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
            if (!pkg.name || !pkg.version || !pkg.publisher) {
                addViolation('Invalid Extension Manifest', 'extension/package.json', 'Manifest missing name, version, or publisher fields');
            }
            if (!pkg.license || typeof pkg.license !== 'string' || !pkg.license.trim()) {
                addViolation('Missing Manifest License', 'extension/package.json', 'Manifest is missing a non-empty "license" field');
            }
            const mainFile = path.join(extractedDir, 'extension', pkg.main || '');
            if (!pkg.main || !fs.existsSync(mainFile)) {
                addViolation('Missing Main Entry Point', pkg.main || 'undefined', 'Main entry point declared in package.json does not exist in VSIX');
            }

            manifestWalkthroughFiles = getManifestWalkthroughFiles(pkg);
            manifestWalkthroughFiles.forEach((wtFile) => {
                const exists = Boolean(findExistingCaseInsensitive(extractedDir, wtFile));
                validation.requiredAssetsCheck.push({ file: wtFile, exists });
                if (!exists) {
                    addViolation('Missing Walkthrough Asset', wtFile, 'Walkthrough media file declared in package.json contributes.walkthroughs is missing from VSIX');
                }
            });

            const declaredResources = getDeclaredManifestResourceFiles(pkg);
            const wtLower = new Set(manifestWalkthroughFiles.map(f => f.toLowerCase()));
            declaredResources.forEach((resFile) => {
                if (wtLower.has(resFile.toLowerCase())) {
                    return;
                }
                const exists = Boolean(findExistingCaseInsensitive(extractedDir, resFile));
                if (!exists) {
                    addViolation('Missing Manifest Resource', resFile, 'Resource path declared in package.json is missing from VSIX');
                }
            });
        } catch (err) {
            addViolation('Corrupt Extension Manifest', 'extension/package.json', `Failed to parse package.json: ${err.message}`);
        }
    }

    const allowedLowerSet = new Set([
        ...CONFIG.staticAllowedFiles.map(f => f.toLowerCase()),
        ...manifestWalkthroughFiles.map(f => f.toLowerCase())
    ]);
    const allowedPythonLowerSet = new Set(CONFIG.allowedPythonFiles.map(f => f.toLowerCase()));
    const allowedWebviewLowerSet = new Set(CONFIG.allowedWebviewAssets.map(f => f.toLowerCase()));
    const manifestWalkthroughLowerSet = new Set(manifestWalkthroughFiles.map(f => f.toLowerCase()));

    let totalUncompressed = 0;
    allExtractedFiles.forEach((filePath) => {
        const relPath = path.relative(extractedDir, filePath).replace(/\\/g, '/');
        const relLower = relPath.toLowerCase();
        const size = fs.statSync(filePath).size;
        totalUncompressed += size;
        validation.fileList.push({ path: relPath, size });

        let flaggedSpecifically = false;

        // 1. Hidden files or directories anywhere in the archive
        if (isHiddenArchivePath(relPath)) {
            addViolation('Hidden File or Directory Detected', relPath, 'Hidden dotfiles and dot-directories must not be packaged in the VSIX');
            flaggedSpecifically = true;
        }

        // 2. Strict Python script allowlist
        if (/\.py$/i.test(relPath) && !allowedPythonLowerSet.has(relLower)) {
            addViolation('Unapproved Python Script', relPath, 'Only allowlisted runtime Python helper scripts may be packaged in the VSIX');
            flaggedSpecifically = true;
        }

        // 3. Strict webview vendor asset allowlist
        if (/^extension\/assets\/vendor\//i.test(relPath) && !allowedWebviewLowerSet.has(relLower)) {
            addViolation('Unapproved Webview Asset', relPath, 'Only explicitly allowlisted offline webview assets may exist under assets/vendor/');
            flaggedSpecifically = true;
        }

        // 4. Orphaned walkthrough markdown files
        if (/^extension\/assets\/walkthrough\/.*\.md$/i.test(relPath) && !manifestWalkthroughLowerSet.has(relLower)) {
            addViolation('Orphaned Walkthrough Asset', relPath, 'Walkthrough markdown file is packaged in VSIX but not referenced in package.json contributes.walkthroughs');
            flaggedSpecifically = true;
        }

        // 5. Explicit forbidden patterns
        CONFIG.forbiddenPatterns.forEach(({ pattern, description }) => {
            if (pattern.test(relPath)) {
                addViolation('Forbidden File Detected', relPath, `${description} matching pattern ${pattern}`);
                flaggedSpecifically = true;
            }
        });

        // 6. Strict allowlist enforcement (catches any unexpected root/asset/fixture file)
        if (!allowedLowerSet.has(relLower) && !flaggedSpecifically) {
            addViolation('Unapproved File (Outside Allowlist)', relPath, 'File is not in the VSIX packaging allowlist; exclude it in .vscodeignore or explicitly allowlist it');
        }

        // 7. Secret content scan across packaged text files
        if (isTextScannableFile(relPath, size)) {
            try {
                const content = fs.readFileSync(filePath, 'utf8');
                const secretHits = scanContentForSecrets(content);
                if (secretHits.length > 0) {
                    addViolation('Potential Secret Detected', relPath, `Detected secret pattern(s): ${secretHits.join(', ')}`);
                }
            } catch {
                // Skip unreadable binary-like files
            }
        }
    });

    validation.uncompressedSizeBytes = totalUncompressed;

    // Check required files (case-insensitive to match VSIX archive conventions such as readme.md vs README.md)
    CONFIG.requiredFiles.forEach((reqFile) => {
        const foundPath = findExistingCaseInsensitive(extractedDir, reqFile);
        const exists = Boolean(foundPath);
        validation.requiredAssetsCheck.push({ file: reqFile, exists });
        if (!exists) {
            addViolation('Missing Required Asset', reqFile, 'Required file is missing from VSIX package');
        }
    });

    // Validate vendored Chart.js webview asset integrity
    const chartVendorPath = findExistingCaseInsensitive(extractedDir, 'extension/assets/vendor/chart.umd.min.js');
    if (chartVendorPath) {
        const chartHead = fs.readFileSync(chartVendorPath, 'utf8').slice(0, 512);
        if (!/Chart\.js v\d+\.\d+\.\d+/i.test(chartHead)) {
            addViolation('Corrupt Webview Asset', 'extension/assets/vendor/chart.umd.min.js', 'Vendored Chart.js bundle is missing a valid Chart.js version header');
        }
    }

    // Validate bundled Python runtime plugins (versioned protocol + no global registration)
    for (const pyViolation of validateBundledPythonPlugins(extractedDir)) {
        addViolation(pyViolation.type, pyViolation.file, pyViolation.description);
    }

    // Check primary license file (LICENSE / LICENSE.txt / LICENSE.md) exists and has real license text
    const licenseCandidate =
        findExistingCaseInsensitive(extractedDir, 'extension/LICENSE') ||
        findExistingCaseInsensitive(extractedDir, 'extension/LICENSE.txt') ||
        findExistingCaseInsensitive(extractedDir, 'extension/LICENSE.md');
    const hasLicense = Boolean(licenseCandidate);
    validation.requiredAssetsCheck.push({ file: 'extension/LICENSE[.txt]', exists: hasLicense });
    if (!hasLicense) {
        addViolation('Missing Required License', 'extension/LICENSE', 'Required license file is missing from VSIX package');
    } else {
        const licenseText = fs.readFileSync(licenseCandidate, 'utf8').trim();
        if (licenseText.length < 40 || !/(license|permission is hereby granted|copyright)/i.test(licenseText)) {
            addViolation('Invalid License File', 'extension/LICENSE', 'License file appears empty or missing standard license text');
        }
    }

    // Check bundled third-party notices file content
    const noticesPath = findExistingCaseInsensitive(extractedDir, 'extension/THIRD_PARTY_NOTICES.txt');
    if (noticesPath) {
        const noticesText = fs.readFileSync(noticesPath, 'utf8');
        for (const requiredNotice of ['@cucumber/gherkin', '@cucumber/messages', 'fast-glob', 'Chart.js']) {
            if (!noticesText.includes(requiredNotice)) {
                addViolation('Incomplete Third-Party Notices', 'extension/THIRD_PARTY_NOTICES.txt', `Missing third-party license notice for bundled component "${requiredNotice}"`);
            }
        }
    }

    // Check size thresholds
    if (compressedSizeBytes > CONFIG.maxCompressedSizeBytes) {
        addViolation('Package Size Threshold Exceeded', vsixLabel, `Compressed size ${formatBytes(compressedSizeBytes)} exceeds limit of ${formatBytes(CONFIG.maxCompressedSizeBytes)}`);
    }

    if (totalUncompressed > CONFIG.maxUncompressedSizeBytes) {
        addViolation('Package Uncompressed Size Exceeded', vsixLabel, `Uncompressed size ${formatBytes(totalUncompressed)} exceeds limit of ${formatBytes(CONFIG.maxUncompressedSizeBytes)}`);
    }

    return validation;
}

function buildReportMarkdown(validation, vsixPath) {
    const reportLines = [
        `# VSIX Package Validation Report`,
        ``,
        `**Target Package**: \`${path.basename(vsixPath)}\``,
        `**Validation Status**: ${validation.checksPassed ? '✅ PASSED' : '❌ FAILED'}`,
        `**Compressed Size**: ${formatBytes(validation.compressedSizeBytes)} (Limit: ${formatBytes(CONFIG.maxCompressedSizeBytes)})`,
        `**Uncompressed Size**: ${formatBytes(validation.uncompressedSizeBytes)} (Limit: ${formatBytes(CONFIG.maxUncompressedSizeBytes)})`,
        `**Total Extracted Files**: ${validation.totalFileCount}`,
        ``,
        `## Required Assets Audit`,
        ``,
        `| Required File | Status |`,
        `| :--- | :--- |`
    ];

    validation.requiredAssetsCheck.forEach(({ file, exists }) => {
        reportLines.push(`| \`${file}\` | ${exists ? '✅ PASS' : '❌ MISSING'} |`);
    });

    reportLines.push(``);
    reportLines.push(`## Violations & Anomalies`);
    reportLines.push(``);

    if (validation.violations.length === 0) {
        reportLines.push(`*No violations detected. VSIX package is clean and ready for release.*`);
    } else {
        reportLines.push(`| Violation Type | File / Target | Description |`);
        reportLines.push(`| :--- | :--- | :--- |`);
        validation.violations.forEach((v) => {
            reportLines.push(`| **${v.type}** | \`${v.file}\` | ${v.description} |`);
        });
    }

    return reportLines.join('\n');
}

function verifyVsix(vsixPath, reportOutputPath = null) {
    if (!fs.existsSync(vsixPath)) {
        throw new Error(`VSIX file not found at: ${vsixPath}`);
    }

    const compressedSizeBytes = fs.statSync(vsixPath).size;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'vsix-verify-'));
    let validation;

    try {
        extractZip(vsixPath, tempDir);
        validation = auditExtractedDirectory(tempDir, {
            vsixPath,
            compressedSizeBytes
        });
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }

    const reportMarkdown = buildReportMarkdown(validation, vsixPath);

    if (reportOutputPath) {
        fs.writeFileSync(reportOutputPath, reportMarkdown, 'utf8');
    }

    return {
        ...validation,
        reportMarkdown
    };
}

// CLI Execution Support
if (require.main === module) {
    let vsixFile = process.argv[2];
    let createdTempPackage = false;

    try {
        if (!vsixFile) {
            const rootPkgPath = path.resolve(process.cwd(), 'package.json');
            const expectedVersion = fs.existsSync(rootPkgPath)
                ? JSON.parse(fs.readFileSync(rootPkgPath, 'utf8')).version
                : null;
            const vsixFiles = fs.readdirSync(process.cwd()).filter(f => f.endsWith('.vsix'));
            const matchingVersionVsix = expectedVersion
                ? vsixFiles.find(f => f.includes(`-${expectedVersion}.vsix`))
                : undefined;
            if (matchingVersionVsix) {
                vsixFile = path.resolve(process.cwd(), matchingVersionVsix);
            } else {
                console.log('📦 No matching VSIX file provided. Packaging a temporary VSIX for verification...');
                vsixFile = path.resolve(process.cwd(), 'temp-verification-package.vsix');
                const localVsce = path.resolve(process.cwd(), 'node_modules', '@vscode', 'vsce', 'vsce');
                if (fs.existsSync(localVsce)) {
                    execFileSync(process.execPath, [localVsce, 'package', '--no-dependencies', '--out', vsixFile], {
                        stdio: 'inherit',
                        shell: false
                    });
                } else {
                    const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';
                    execFileSync(npxBin, ['vsce', 'package', '--no-dependencies', '--out', vsixFile], {
                        stdio: 'inherit',
                        shell: false
                    });
                }
                createdTempPackage = true;
            }
        } else {
            vsixFile = path.resolve(process.cwd(), vsixFile);
        }

        console.log(`\n🔍 Verifying VSIX Package: ${vsixFile}\n`);
        const reportPath = path.resolve(process.cwd(), 'vsix-validation-report.md');
        const result = verifyVsix(vsixFile, reportPath);

        console.log(`=======================================================`);
        console.log(`VSIX VALIDATION RESULT: ${result.checksPassed ? '✅ PASSED' : '❌ FAILED'}`);
        console.log(`Compressed Size:   ${formatBytes(result.compressedSizeBytes)}`);
        console.log(`Uncompressed Size: ${formatBytes(result.uncompressedSizeBytes)}`);
        console.log(`Total Files:       ${result.totalFileCount}`);
        console.log(`=======================================================\n`);

        if (result.violations.length > 0) {
            console.error(`🚨 DETECTED VIOLATIONS (${result.violations.length}):`);
            result.violations.forEach((v, index) => {
                console.error(`  ${index + 1}. [${v.type}] ${v.file}: ${v.description}`);
            });
            console.error(`\n❌ Publication blocked! Validation report written to ${reportPath}\n`);
            process.exitCode = 1;
        } else {
            console.log(`✨ All verification checks passed! Report written to ${reportPath}\n`);
        }
    } catch (err) {
        console.error(`💥 Verification error: ${err.message}`);
        process.exitCode = 1;
    } finally {
        if (createdTempPackage && vsixFile && fs.existsSync(vsixFile)) {
            try {
                fs.unlinkSync(vsixFile);
            } catch {
                // Best-effort temp package cleanup
            }
        }
    }
}

module.exports = {
    verifyVsix,
    auditExtractedDirectory,
    validateBundledPythonPlugins,
    scanContentForSecrets,
    isHiddenArchivePath,
    getManifestWalkthroughFiles,
    getDeclaredManifestResourceFiles,
    CONFIG,
    formatBytes
};
