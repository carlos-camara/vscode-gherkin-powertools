'use strict';

const fs = require('fs');
const path = require('path');
const cp = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_BASELINE_DOC = path.join(REPO_ROOT, 'docs', 'baseline_1_8_9.md');
const DEFAULT_PACKAGE_JSON = path.join(REPO_ROOT, 'package.json');

const REQUIRED_HEADINGS = [
    '## 1. Git Reference Snapshot',
    '## 2. Installed Toolchain & Supported Runtime Matrix',
    '## 3. Package Manifest & Script Inventory',
    '## 4. Baseline Prerequisite Gates & Measured Command Results',
    '## 5. Behave-Specific Subsystem Coupling Inventory',
    '## 6. Known Limitations & Next Step'
];

const SHA40_RE = /`[0-9a-f]{40}`/g;

/**
 * Parses `git status --porcelain` lines and classifies working tree cleanliness.
 */
function parseGitStatusPorcelain(porcelainOutput, options = {}) {
    const ignorePrefixes = Array.isArray(options.ignorePrefixes) ? options.ignorePrefixes : [];
    const dirtyTracked = [];
    const untracked = [];

    const lines = String(porcelainOutput || '').split(/\r?\n/).filter(l => l.trim().length > 0);
    for (const line of lines) {
        const statusCode = line.slice(0, 2);
        const filePath = line.slice(3).trim();
        if (ignorePrefixes.some(prefix => filePath.startsWith(prefix))) {
            continue;
        }
        if (statusCode === '??') {
            untracked.push(filePath);
        } else {
            dirtyTracked.push(filePath);
        }
    }

    return {
        clean: dirtyTracked.length === 0 && untracked.length === 0,
        trackedClean: dirtyTracked.length === 0,
        dirtyTracked,
        untracked
    };
}

/**
 * Probes whether a command/runtime executable is available without invoking a shell.
 */
function probeRuntime(executable, args = ['--version'], options = {}) {
    const spawnFn = options.spawnSyncImpl || cp.spawnSync;
    const result = spawnFn(executable, args, {
        encoding: 'utf8',
        shell: false,
        timeout: options.timeoutMs ?? 5000
    });

    if (result.error) {
        return {
            available: false,
            executable,
            exitCode: null,
            output: '',
            reason: result.error.code || result.error.message
        };
    }

    const combined = `${result.stdout || ''}${result.stderr || ''}`.trim();
    const ok = result.status === 0;
    return {
        available: ok,
        executable,
        exitCode: result.status,
        output: combined,
        reason: ok ? undefined : `Exited with code ${result.status}`
    };
}

/**
 * Evaluates recorded baseline command execution outcomes and fails if any mandatory check failed.
 */
function evaluateBaselineChecks(results) {
    const failed = [];
    for (const entry of results || []) {
        if (!entry || typeof entry.name !== 'string' || entry.exitCode !== 0) {
            failed.push({
                name: entry?.name || 'unknown',
                exitCode: entry?.exitCode ?? null,
                detail: entry?.stderr || entry?.reason || 'Non-zero exit code'
            });
        }
    }
    return {
        ok: failed.length === 0,
        total: Array.isArray(results) ? results.length : 0,
        failed
    };
}

/**
 * Audits a baseline snapshot document, manifest alignment, working tree status,
 * command results, and runtime availability.
 */
function auditBaselineSnapshot(options = {}) {
    const baselineDocPath = options.baselineDocPath || DEFAULT_BASELINE_DOC;
    const packageJsonPath = options.packageJsonPath || DEFAULT_PACKAGE_JSON;
    const errors = [];

    if (!fs.existsSync(baselineDocPath)) {
        return {
            ok: false,
            errors: [`missing_baseline_doc: Baseline snapshot not found at ${baselineDocPath}`]
        };
    }

    const docContent = fs.readFileSync(baselineDocPath, 'utf8');
    for (const heading of REQUIRED_HEADINGS) {
        if (!docContent.includes(heading)) {
            errors.push(`missing_section: Expected heading "${heading}" in baseline document.`);
        }
    }

    const shaMatches = docContent.match(SHA40_RE) || [];
    if (shaMatches.length < 4) {
        errors.push(`incomplete_git_shas: Expected at least 4 full 40-char commit SHAs, found ${shaMatches.length}.`);
    }

    if (fs.existsSync(packageJsonPath)) {
        const pkg = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
        const scriptCount = Object.keys(pkg.scripts || {}).length;
        if (!docContent.includes(`\`${scriptCount}\` total`)) {
            errors.push(`script_inventory_drift: package.json has ${scriptCount} scripts which does not match baseline doc.`);
        }
        for (const depName of Object.keys(pkg.dependencies || {})) {
            if (!docContent.includes(`\`${depName}\``)) {
                errors.push(`missing_dependency_record: Runtime dependency "${depName}" not recorded in baseline doc.`);
            }
        }
    } else {
        errors.push(`missing_package_json: package.json not found at ${packageJsonPath}`);
    }

    if (options.gitPorcelain !== undefined) {
        const treeState = parseGitStatusPorcelain(options.gitPorcelain, {
            ignorePrefixes: options.ignoreUntrackedPrefixes
        });
        if (!treeState.clean) {
            const dirtyList = [...treeState.dirtyTracked, ...treeState.untracked].join(', ');
            errors.push(`dirty_working_tree: Working tree is not clean (${dirtyList}).`);
        }
    }

    if (Array.isArray(options.checkResults)) {
        const evalResult = evaluateBaselineChecks(options.checkResults);
        if (!evalResult.ok) {
            for (const f of evalResult.failed) {
                errors.push(`failing_baseline_check: "${f.name}" failed with exitCode=${f.exitCode} (${f.detail}).`);
            }
        }
    }

    if (Array.isArray(options.requiredRuntimes)) {
        for (const rt of options.requiredRuntimes) {
            const probe = probeRuntime(rt.executable, rt.args, { spawnSyncImpl: options.spawnSyncImpl });
            if (!probe.available) {
                errors.push(`unavailable_runtime: Required runtime "${rt.name || rt.executable}" is unavailable (${probe.reason}).`);
            }
        }
    }

    return {
        ok: errors.length === 0,
        errors
    };
}

if (require.main === module) {
    const result = auditBaselineSnapshot({
        requiredRuntimes: [
            { name: 'node', executable: process.execPath, args: ['-v'] }
        ]
    });
    if (!result.ok) {
        console.error('[verify-baseline] FAIL:');
        for (const err of result.errors) {
            console.error(`  - ${err}`);
        }
        process.exit(1);
    }
    console.log('[verify-baseline] PASS: docs/baseline_1_8_9.md verified against package.json and runtime probes.');
}

module.exports = {
    REQUIRED_HEADINGS,
    auditBaselineSnapshot,
    evaluateBaselineChecks,
    parseGitStatusPorcelain,
    probeRuntime
};
