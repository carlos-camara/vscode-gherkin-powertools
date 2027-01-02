#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const REPO_ROOT = path.resolve(__dirname, '..');

const DEPLOYMENT_WORKFLOWS = new Set(['release.yml', 'pages.yml']);

const FAILURE_SWALLOWING_PATTERNS = [
    { regex: /\|\|\s*true\b/i, label: '|| true' },
    { regex: /\|\|\s*:\s*($|\n)/m, label: '|| :' },
    { regex: /;\s*true\s*($|\n)/im, label: '; true' },
    { regex: /\bset\s+\+e\b/i, label: 'set +e' }
];

function getWorkflowTriggers(doc) {
    const rawOn = doc && (doc.on !== undefined ? doc.on : doc.true);
    if (!rawOn) {
        return [];
    }
    if (typeof rawOn === 'string') {
        return [rawOn];
    }
    if (Array.isArray(rawOn)) {
        return rawOn.map(String);
    }
    if (typeof rawOn === 'object') {
        return Object.keys(rawOn);
    }
    return [];
}

/**
 * Evaluates a workflow's concurrency expression against simulated GitHub event contexts
 * to verify concurrent PR isolation and main/release non-cancellation guarantees.
 */
function simulateConcurrencyEvaluation(workflowContent, events) {
    const doc = yaml.load(workflowContent);
    const concurrency = doc && typeof doc === 'object' ? doc.concurrency : null;
    if (!concurrency || typeof concurrency !== 'object') {
        return events.map((ev) => ({ event: ev, group: null, cancelInProgress: false }));
    }

    const groupTemplate = String(concurrency.group || '');
    const cancelTemplate = concurrency['cancel-in-progress'];

    return events.map((ev) => {
        const group = groupTemplate
            .replace(/\$\{\{\s*github\.workflow\s*\}\}/g, ev.workflow || doc.name || 'workflow')
            .replace(
                /\$\{\{\s*github\.event\.pull_request\.number\s*\|\|\s*github\.ref\s*\}\}/g,
                ev.prNumber !== undefined && ev.prNumber !== null ? String(ev.prNumber) : String(ev.ref || '')
            )
            .replace(/\$\{\{\s*github\.ref\s*\}\}/g, String(ev.ref || ''));

        let cancelInProgress = false;
        if (typeof cancelTemplate === 'boolean') {
            cancelInProgress = cancelTemplate;
        } else if (typeof cancelTemplate === 'string') {
            if (/github\.event_name\s*==\s*['"]pull_request['"]/.test(cancelTemplate)) {
                cancelInProgress = ev.eventName === 'pull_request';
            } else {
                cancelInProgress = cancelTemplate.trim().toLowerCase() === 'true';
            }
        }

        return { event: ev, group, cancelInProgress };
    });
}

/**
 * Audits a single GitHub Actions workflow YAML file for CI reliability invariants:
 * concurrency isolation, deployment non-cancellation, job timeouts, matrix fail-fast: false,
 * deterministic installs, cache freshness/miss safety, canceled-job truthfulness,
 * failure propagation, and traceable release artifacts.
 */
function auditWorkflowReliability(workflowContent, filename = 'workflow.yml') {
    const violations = [];
    if (typeof workflowContent !== 'string' || workflowContent.trim().length === 0) {
        return {
            passed: false,
            violations: [{ file: filename, code: 'EMPTY_WORKFLOW', message: 'Workflow content is empty.' }]
        };
    }

    let doc;
    try {
        doc = yaml.load(workflowContent);
    } catch (err) {
        return {
            passed: false,
            violations: [
                {
                    file: filename,
                    code: 'YAML_PARSE_ERROR',
                    message: `Failed to parse workflow YAML: ${err.message}`
                }
            ]
        };
    }

    if (!doc || typeof doc !== 'object' || !doc.jobs || typeof doc.jobs !== 'object') {
        return {
            passed: false,
            violations: [{ file: filename, code: 'INVALID_WORKFLOW', message: 'Workflow must declare a valid jobs map.' }]
        };
    }

    const triggers = getWorkflowTriggers(doc);
    const hasPullRequest = triggers.includes('pull_request');
    const hasPush = triggers.includes('push');
    const isDeployment = DEPLOYMENT_WORKFLOWS.has(path.basename(filename));

    // 1. Concurrency policy
    const concurrency = doc.concurrency;
    if (!concurrency || typeof concurrency !== 'object' || !concurrency.group) {
        violations.push({
            file: filename,
            code: 'MISSING_CONCURRENCY',
            message: 'Workflow must declare a concurrency group to prevent overlapping stale runs.'
        });
    } else {
        const groupStr = String(concurrency.group);
        const cancelVal = concurrency['cancel-in-progress'];

        if (isDeployment) {
            if (cancelVal !== false) {
                violations.push({
                    file: filename,
                    code: 'UNSAFE_DEPLOY_CANCEL',
                    message: `Deployment/release workflow '${filename}' must set 'cancel-in-progress: false'.`
                });
            }
        } else {
            if (hasPullRequest && !/github\.event\.pull_request\.number|github\.ref/.test(groupStr)) {
                violations.push({
                    file: filename,
                    code: 'CONCURRENT_PR_COLLISION',
                    message:
                        "Workflow concurrency.group must scope per PR or ref ('github.event.pull_request.number' / 'github.ref') so concurrent PRs do not cancel each other."
                });
            }
            if (hasPullRequest && hasPush && cancelVal === true) {
                violations.push({
                    file: filename,
                    code: 'UNSAFE_PUSH_CANCEL',
                    message:
                        "Multi-trigger workflow (push + pull_request) must scope 'cancel-in-progress' to pull_request events so main push validations are not cancelled."
                });
            }
        }
    }

    // 2. Job-level checks
    const releaseUploadNames = [];
    const releaseDownloadNames = [];

    for (const [jobId, job] of Object.entries(doc.jobs)) {
        if (!job || typeof job !== 'object') {
            continue;
        }

        if (typeof job['timeout-minutes'] !== 'number' || job['timeout-minutes'] <= 0) {
            violations.push({
                file: filename,
                job: jobId,
                code: 'MISSING_TIMEOUT',
                message: `Job '${jobId}' must declare a positive 'timeout-minutes' to prevent hung runners.`
            });
        }

        if (job['continue-on-error'] === true || job['continue-on-error'] === 'true') {
            violations.push({
                file: filename,
                job: jobId,
                code: 'SUPPRESSED_JOB_FAILURE',
                message: `Job '${jobId}' must not set 'continue-on-error: true'.`
            });
        }

        // Matrix fail-fast: false on multi-OS matrices (supports both matrix.os and matrix.include)
        const matrix = job.strategy && job.strategy.matrix;
        const distinctMatrixOses = new Set();
        if (matrix && Array.isArray(matrix.os)) {
            for (const osVal of matrix.os) {
                distinctMatrixOses.add(String(osVal));
            }
        }
        if (matrix && Array.isArray(matrix.include)) {
            for (const entry of matrix.include) {
                if (entry && entry.os) {
                    distinctMatrixOses.add(String(entry.os));
                }
            }
        }
        if (distinctMatrixOses.size > 1) {
            if (job.strategy['fail-fast'] !== false) {
                violations.push({
                    file: filename,
                    job: jobId,
                    code: 'MATRIX_FAIL_FAST_ENABLED',
                    message: `Multi-OS matrix job '${jobId}' must set 'strategy.fail-fast: false' so sibling OS failures remain visible.`
                });
            }
        }

        const steps = Array.isArray(job.steps) ? job.steps : [];
        for (const step of steps) {
            if (!step || typeof step !== 'object') {
                continue;
            }
            const stepName = step.name || step.uses || 'unnamed-step';
            const uses = typeof step.uses === 'string' ? step.uses : '';
            const run = typeof step.run === 'string' ? step.run : '';
            const stepIf = typeof step.if === 'string' ? step.if : '';

            if (step['continue-on-error'] === true || step['continue-on-error'] === 'true') {
                violations.push({
                    file: filename,
                    job: jobId,
                    step: stepName,
                    code: 'SUPPRESSED_STEP_FAILURE',
                    message: `Step '${stepName}' in job '${jobId}' must not set 'continue-on-error: true'.`
                });
            }

            // Deterministic install enforcement
            if (/\bnpm\s+install\b/i.test(run) && !/\bnpm\s+ci\b/i.test(run)) {
                violations.push({
                    file: filename,
                    job: jobId,
                    step: stepName,
                    code: 'NONDETERMINISTIC_NPM_INSTALL',
                    message: `Step '${stepName}' in job '${jobId}' uses 'npm install' instead of deterministic 'npm ci'.`
                });
            }
            if (/\bpip\s+install\b/i.test(run)) {
                const pkgs = run
                    .replace(/\\\r?\n/g, ' ')
                    .split(/\r?\n/)
                    .filter((l) => /\bpip\s+install\b/i.test(l));
                for (const line of pkgs) {
                    const tokens = line
                        .replace(/^.*?\bpip\s+install\b/i, '')
                        .trim()
                        .split(/\s+/)
                        .filter((t) => t && !t.startsWith('-'));
                    for (const pkgSpec of tokens) {
                        if (!/==/.test(pkgSpec) && !/requirements/.test(pkgSpec)) {
                            violations.push({
                                file: filename,
                                job: jobId,
                                step: stepName,
                                code: 'UNPINNED_PIP_INSTALL',
                                message: `Step '${stepName}' installs unpinned Python package '${pkgSpec}'. Pin exact versions with '=='.`
                            });
                        }
                    }
                }
            }

            // Failure-swallowing shell patterns
            for (const rule of FAILURE_SWALLOWING_PATTERNS) {
                if (rule.regex.test(run)) {
                    violations.push({
                        file: filename,
                        job: jobId,
                        step: stepName,
                        code: 'IGNORED_STEP_FAILURE',
                        message: `Step '${stepName}' in job '${jobId}' contains '${rule.label}' which suppresses failures.`
                    });
                }
            }

            // Canceled-job truthfulness on test result publishing steps
            if (/publish-unit-test-result-action/i.test(uses)) {
                if (/\balways\(\)/.test(stepIf) && !/!\s*cancelled\(\)/.test(stepIf)) {
                    violations.push({
                        file: filename,
                        job: jobId,
                        step: stepName,
                        code: 'CANCELED_JOB_RESULT_POLLUTION',
                        message: `Step '${stepName}' in job '${jobId}' uses bare 'always()' without '!cancelled()', which publishes misleading results on canceled jobs.`
                    });
                }
            }

            // Cache freshness & cache-miss safety
            if (/^actions\/cache@/i.test(uses)) {
                const cacheWith = step.with || {};
                const cachePath = String(cacheWith.path || '');
                const cacheKey = String(cacheWith.key || '');
                const restoreKeys = cacheWith['restore-keys'];

                if (!/hashFiles\(/.test(cacheKey)) {
                    violations.push({
                        file: filename,
                        job: jobId,
                        step: stepName,
                        code: 'UNHASHED_CACHE_KEY',
                        message: `Cache step '${stepName}' must include 'hashFiles(...)' in its cache key.`
                    });
                }
                if (/\.vscode-test/.test(cachePath) && !/\.vscode-test\.js/.test(cacheKey)) {
                    violations.push({
                        file: filename,
                        job: jobId,
                        step: stepName,
                        code: 'STALE_VSCODE_TEST_CACHE',
                        message: `Cache step '${stepName}' caches '.vscode-test' without hashing '.vscode-test.js' in its key.`
                    });
                }
                if (restoreKeys !== undefined && String(restoreKeys).trim().length > 0) {
                    violations.push({
                        file: filename,
                        job: jobId,
                        step: stepName,
                        code: 'STALE_CACHE_RESTORE_KEYS',
                        message: `Cache step '${stepName}' declares fallback 'restore-keys', risking stale cache restoration on cache miss.`
                    });
                }
            }

            // Traceable release artifacts
            if (path.basename(filename) === 'release.yml') {
                if (/^actions\/upload-artifact@/i.test(uses)) {
                    const artName = String((step.with && step.with.name) || '');
                    releaseUploadNames.push(artName);
                    if (/\$\{\{\s*matrix\./.test(artName) && matrix && Array.isArray(matrix.include)) {
                        for (const entry of matrix.include) {
                            if (!entry || typeof entry !== 'object') {
                                continue;
                            }
                            const expanded = artName.replace(
                                /\$\{\{\s*matrix\.([A-Za-z0-9_-]+)\s*\}\}/g,
                                (match, key) => (Object.prototype.hasOwnProperty.call(entry, key) ? String(entry[key]) : match)
                            );
                            releaseUploadNames.push(expanded);
                        }
                    }
                    if (!/github\.sha|github\.run_id/.test(artName)) {
                        violations.push({
                            file: filename,
                            job: jobId,
                            step: stepName,
                            code: 'NON_TRACEABLE_RELEASE_ARTIFACT',
                            message: `Release artifact name '${artName}' must include 'github.sha' or 'github.run_id' for traceability.`
                        });
                    }
                    if (!step.with || step.with['if-no-files-found'] !== 'error') {
                        violations.push({
                            file: filename,
                            job: jobId,
                            step: stepName,
                            code: 'UNSAFE_ARTIFACT_UPLOAD',
                            message: "Release artifact upload must set 'if-no-files-found: error'."
                        });
                    }
                    if (!step.with || typeof step.with['retention-days'] !== 'number' || step.with['retention-days'] > 7) {
                        violations.push({
                            file: filename,
                            job: jobId,
                            step: stepName,
                            code: 'EXCESSIVE_ARTIFACT_RETENTION',
                            message: 'Release candidate artifact retention-days should be bounded (<= 7 days).'
                        });
                    }
                }
                if (/^actions\/download-artifact@/i.test(uses)) {
                    const artName = String((step.with && step.with.name) || '');
                    releaseDownloadNames.push(artName);
                }
            }
        }
    }

    if (path.basename(filename) === 'release.yml') {
        for (const dlName of releaseDownloadNames) {
            if (!releaseUploadNames.includes(dlName)) {
                violations.push({
                    file: filename,
                    code: 'MISMATCHED_RELEASE_ARTIFACT_NAME',
                    message: `Downloaded release artifact name '${dlName}' does not match uploaded artifact (${releaseUploadNames.join(', ') || 'none'}).`
                });
            }
        }
    }

    return { passed: violations.length === 0, violations };
}

/**
 * Audits a composite GitHub Action YAML file (`.github/actions/<name>/action.yml`)
 * for deterministic installs (`npm ci`), failure propagation (no `|| true` / `set +e`),
 * and pinned SHA references.
 */
function auditCompositeActionReliability(actionContent, filename = 'action.yml') {
    const violations = [];
    if (typeof actionContent !== 'string' || actionContent.trim().length === 0) {
        return {
            passed: false,
            violations: [{ file: filename, code: 'EMPTY_ACTION', message: 'Composite action file is empty.' }]
        };
    }

    let doc;
    try {
        doc = yaml.load(actionContent);
    } catch (err) {
        return {
            passed: false,
            violations: [
                {
                    file: filename,
                    code: 'YAML_PARSE_ERROR',
                    message: `Failed to parse composite action YAML: ${err.message}`
                }
            ]
        };
    }

    const steps = doc && doc.runs && Array.isArray(doc.runs.steps) ? doc.runs.steps : [];
    for (const step of steps) {
        if (!step || typeof step !== 'object') {
            continue;
        }
        const stepName = step.name || step.uses || 'unnamed step';
        if (typeof step.run === 'string') {
            if (/\bnpm\s+install\b(?!\s+--no-save\b)/i.test(step.run) && !/\bnpm\s+ci\b/i.test(step.run)) {
                violations.push({
                    file: filename,
                    step: stepName,
                    code: 'NONDETERMINISTIC_NPM_INSTALL',
                    message: `Composite action step '${stepName}' uses 'npm install' instead of deterministic 'npm ci'.`
                });
            }
            for (const p of FAILURE_SWALLOWING_PATTERNS) {
                if (p.regex.test(step.run)) {
                    violations.push({
                        file: filename,
                        step: stepName,
                        code: 'SWALLOWED_STEP_FAILURE',
                        message: `Composite action step '${stepName}' suppresses command failure via '${p.label}'.`
                    });
                }
            }
        }
        if (typeof step.uses === 'string' && !step.uses.startsWith('./')) {
            if (!/@[0-9a-f]{40}$/i.test(step.uses)) {
                violations.push({
                    file: filename,
                    step: stepName,
                    code: 'UNPINNED_ACTION_REF',
                    message: `Composite action step '${stepName}' uses unpinned action reference '${step.uses}'.`
                });
            }
        }
    }

    return { passed: violations.length === 0, violations };
}

function auditAllWorkflowsReliability(repoRoot = REPO_ROOT) {
    const workflowsDir = path.join(repoRoot, '.github', 'workflows');
    if (!fs.existsSync(workflowsDir)) {
        return {
            passed: false,
            scannedCount: 0,
            violations: [{ file: '.github/workflows', code: 'MISSING_WORKFLOWS_DIR', message: `Directory not found: ${workflowsDir}` }]
        };
    }

    const files = fs
        .readdirSync(workflowsDir)
        .filter((f) => /\.ya?ml$/i.test(f))
        .sort();

    if (files.length === 0) {
        return {
            passed: false,
            scannedCount: 0,
            violations: [{ file: '.github/workflows', code: 'NO_WORKFLOWS_FOUND', message: 'No workflow YAML files found.' }]
        };
    }

    const violations = [];
    for (const file of files) {
        const content = fs.readFileSync(path.join(workflowsDir, file), 'utf8');
        const res = auditWorkflowReliability(content, file);
        violations.push(...res.violations);
    }

    let compositeActionsScanned = 0;
    const actionsDir = path.join(repoRoot, '.github', 'actions');
    if (fs.existsSync(actionsDir)) {
        for (const entry of fs.readdirSync(actionsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
            if (!entry.isDirectory()) {
                continue;
            }
            const actionFile = ['action.yml', 'action.yaml']
                .map((name) => path.join(actionsDir, entry.name, name))
                .find((p) => fs.existsSync(p));
            if (actionFile) {
                compositeActionsScanned++;
                const rel = path.relative(repoRoot, actionFile).replace(/\\/g, '/');
                const content = fs.readFileSync(actionFile, 'utf8');
                const res = auditCompositeActionReliability(content, rel);
                violations.push(...res.violations);
            }
        }
    }

    return {
        passed: violations.length === 0,
        scannedCount: files.length,
        compositeActionsScanned,
        violations
    };
}

function main() {
    const rootIdx = process.argv.indexOf('--root');
    const repoRoot = rootIdx !== -1 && process.argv[rootIdx + 1] ? path.resolve(process.argv[rootIdx + 1]) : REPO_ROOT;

    const result = auditAllWorkflowsReliability(repoRoot);
    if (!result.passed) {
        console.error(`[CI Reliability] FAILED (${result.violations.length} violation(s)):`);
        for (const v of result.violations) {
            console.error(`  - [${v.code}] ${v.file}${v.job ? ` (${v.job})` : ''}: ${v.message}`);
        }
        process.exit(1);
    }

    console.log(
        `[CI Reliability] PASS: all ${result.scannedCount} GitHub Actions workflow(s) and ${result.compositeActionsScanned || 0} composite action(s) passed concurrency, matrix, cache, cancellation, failure-propagation, and artifact-traceability checks.`
    );
}

if (require.main === module) {
    main();
}

module.exports = {
    DEPLOYMENT_WORKFLOWS,
    simulateConcurrencyEvaluation,
    auditWorkflowReliability,
    auditCompositeActionReliability,
    auditAllWorkflowsReliability,
    main
};
