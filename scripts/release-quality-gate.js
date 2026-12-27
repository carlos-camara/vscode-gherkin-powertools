#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

let yaml = null;
try {
    yaml = require('js-yaml');
} catch {
    // Pure Node.js fallback allows running inside unprivileged CI jobs without npm ci
}

const DEFAULT_REQUIRED_JOBS = ['build-and-validate'];

const REQUIRED_RELEASE_CHECKS = [
    { id: 'compile-and-bundle', label: 'Compile & bundle (setup-build)', pattern: /\.\/\.github\/actions\/setup-build|npm run compile/ },
    { id: 'typecheck', label: 'TypeScript typecheck', pattern: /\bnpm run typecheck\b/ },
    { id: 'lint', label: 'TypeScript static lint', pattern: /\bnpm run lint\b/ },
    { id: 'config-sync', label: 'Configuration schema sync', pattern: /\bnpm run check:config\b/ },
    { id: 'test-quality', label: 'Test quality audit', pattern: /\bnpm run check:test-quality\b/ },
    { id: 'release-gate-policy', label: 'Release quality gate policy', pattern: /\bnpm run check:release-gate\b/ },
    { id: 'reproducible-build-policy', label: 'Clean & reproducible build policy', pattern: /\bnpm run check:reproducible-build\b/ },
    { id: 'ci-reliability-policy', label: 'GitHub Actions reliability policy', pattern: /\bnpm run check:ci-reliability\b/ },
    { id: 'release-notes-policy', label: 'Release notes & changelog validation', pattern: /\bnpm run check:release-notes\b/ },
    { id: 'media-assets-policy', label: 'Inspector media assets verification', pattern: /\bnpm run check:media\b/ },
    { id: 'marketplace-listing-policy', label: 'Marketplace listing presentation check', pattern: /\bnpm run check:marketplace\b/ },
    { id: 'release-recovery-policy', label: 'Release recovery runbook verification', pattern: /\bnpm run check:recovery\b/ },
    { id: 'workflow-policy', label: 'Workflow supply-chain policy', pattern: /\bnpm run check:workflows\b/ },
    { id: 'security-version', label: 'Security policy version check', pattern: /\bnpm run check:security\b/ },
    { id: 'npm-audit', label: 'Production dependency audit', pattern: /\bnpm audit\b[^\n]*--omit=dev/ },
    { id: 'deps-policy', label: 'Dependency vulnerability & asset audit', pattern: /\bnpm run check:deps\b/ },
    { id: 'unit-tests', label: 'Extension Host unit test suite', pattern: /\bnpm run test\b/ },
    { id: 'stable-compat-tests', label: 'Current stable VS Code compatibility suite', pattern: /\bnpm run test:stable\b/ },
    { id: 'analytics-tests', label: 'Pure execution analytics tests', pattern: /\bnpm run test:analytics\b/ },
    { id: 'e2e-tests', label: 'End-to-end UI tests', pattern: /\bnpm run test:e2e\b/ },
    { id: 'cli-build', label: 'Standalone CLI bundle build', pattern: /\bnpm run build:cli\b/ },
    { id: 'vsix-package', label: 'VSIX packaging', pattern: /\bvsce package\b/ },
    { id: 'vsix-integrity', label: 'VSIX integrity verification', pattern: /\bnpm run verify:vsix\b/ },
    { id: 'release-provenance', label: 'Release provenance & changelog extraction', pattern: /\bscripts\/verify-release-candidate\.js\b/ },
    { id: 'rc-smoke-test', label: 'Release candidate VSIX smoke testing (strict VS Code CLI)', pattern: /\bscripts\/smoke-test-release-candidate\.js\b[\s\S]*--require-vscode-cli\b/ }
];

const IGNORED_FAILURE_PATTERNS = [
    { regex: /\|\|\s*true\b/i, label: '|| true' },
    { regex: /\|\|\s*:\s*($|\n)/m, label: '|| :' },
    { regex: /;\s*true\s*($|\n)/im, label: '; true' },
    { regex: /\bset\s+\+e\b/i, label: 'set +e' }
];

function computeSha256(filePath) {
    const hash = crypto.createHash('sha256');
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex');
}

function normalizeNeeds(needsValue) {
    if (Array.isArray(needsValue)) {
        return needsValue.map(String);
    }
    if (typeof needsValue === 'string' && needsValue.trim().length > 0) {
        return [needsValue.trim()];
    }
    return [];
}

/**
 * Evaluates upstream GitHub Actions job results against the required release job list.
 * Any missing, failed, skipped, cancelled, or non-success result fails the gate.
 */
function evaluateReleaseJobResults(requiredJobs, observedResults) {
    const violations = [];
    const reqList = Array.isArray(requiredJobs) ? requiredJobs : [];
    const observed = observedResults && typeof observedResults === 'object' ? observedResults : {};

    if (reqList.length === 0) {
        violations.push({
            code: 'NO_REQUIRED_JOBS',
            message: 'Release quality gate must declare at least one required upstream job.'
        });
        return { passed: false, violations };
    }

    for (const jobId of reqList) {
        if (!Object.prototype.hasOwnProperty.call(observed, jobId) || observed[jobId] === undefined || observed[jobId] === null || String(observed[jobId]).trim() === '') {
            violations.push({
                code: 'MISSING_REQUIRED_JOB',
                job: jobId,
                message: `Required release job '${jobId}' has no recorded outcome.`
            });
            continue;
        }
        const status = String(observed[jobId]).trim().toLowerCase();
        if (status === 'success') {
            continue;
        }
        if (status === 'skipped') {
            violations.push({
                code: 'SKIPPED_REQUIRED_JOB',
                job: jobId,
                status,
                message: `Required release job '${jobId}' was skipped. Skipped mandatory jobs cannot pass the release gate.`
            });
        } else if (status === 'cancelled') {
            violations.push({
                code: 'CANCELLED_JOB',
                job: jobId,
                status,
                message: `Required release job '${jobId}' was cancelled.`
            });
        } else {
            violations.push({
                code: 'FAILED_JOB',
                job: jobId,
                status,
                message: `Required release job '${jobId}' did not succeed (result: '${status}').`
            });
        }
    }

    return { passed: violations.length === 0, violations };
}

/**
 * Verifies all required release candidate artifacts exist, are non-empty, and pass
 * SHA-256, checksum, version, and commit provenance checks.
 */
function verifyReleaseArtifacts(artifactDir, options = {}) {
    const violations = [];
    if (!artifactDir || !fs.existsSync(artifactDir)) {
        violations.push({
            code: 'MISSING_ARTIFACT_DIR',
            message: `Release artifact directory does not exist: ${artifactDir || '(empty)'}.`
        });
        return { passed: false, violations };
    }

    const provenancePath = path.join(artifactDir, 'provenance.json');
    const releaseNotesPath = path.join(artifactDir, 'release_notes.md');
    const checksumsPath = path.join(artifactDir, 'checksums.txt');

    if (!fs.existsSync(provenancePath) || !fs.statSync(provenancePath).isFile()) {
        violations.push({
            code: 'MISSING_ARTIFACT',
            artifact: 'provenance.json',
            message: 'Required artifact provenance.json is missing.'
        });
    }
    if (!fs.existsSync(releaseNotesPath) || !fs.statSync(releaseNotesPath).isFile()) {
        violations.push({
            code: 'MISSING_ARTIFACT',
            artifact: 'release_notes.md',
            message: 'Required artifact release_notes.md is missing.'
        });
    } else if (fs.readFileSync(releaseNotesPath, 'utf8').trim().length === 0) {
        violations.push({
            code: 'EMPTY_ARTIFACT',
            artifact: 'release_notes.md',
            message: 'Required artifact release_notes.md is empty.'
        });
    }
    if (!fs.existsSync(checksumsPath) || !fs.statSync(checksumsPath).isFile()) {
        violations.push({
            code: 'MISSING_ARTIFACT',
            artifact: 'checksums.txt',
            message: 'Required artifact checksums.txt is missing.'
        });
    }

    if (violations.length > 0) {
        return { passed: false, violations };
    }

    let provenance;
    try {
        provenance = JSON.parse(fs.readFileSync(provenancePath, 'utf8'));
    } catch (err) {
        violations.push({
            code: 'INVALID_PROVENANCE',
            message: `Failed to parse provenance.json: ${err.message}`
        });
        return { passed: false, violations };
    }

    if (
        !provenance ||
        typeof provenance !== 'object' ||
        typeof provenance.version !== 'string' ||
        typeof provenance.tag !== 'string' ||
        typeof provenance.vsixName !== 'string' ||
        !/^[a-f0-9]{64}$/i.test(String(provenance.sha256 || '')) ||
        !/^[a-f0-9]{40}$/i.test(String(provenance.commit || ''))
    ) {
        violations.push({
            code: 'INVALID_PROVENANCE',
            message: 'provenance.json is missing required fields (version, tag, vsixName, 64-hex sha256, 40-hex commit).'
        });
        return { passed: false, violations };
    }

    if (options.expectedVersion && provenance.version !== options.expectedVersion) {
        violations.push({
            code: 'VERSION_MISMATCH',
            message: `Artifact version '${provenance.version}' does not match expected version '${options.expectedVersion}'.`
        });
    }
    if (provenance.tag !== `v${provenance.version}`) {
        violations.push({
            code: 'TAG_MISMATCH',
            message: `Provenance tag '${provenance.tag}' does not match 'v${provenance.version}'.`
        });
    }
    if (options.expectedCommit && provenance.commit !== options.expectedCommit) {
        violations.push({
            code: 'COMMIT_MISMATCH',
            message: `Artifact commit '${provenance.commit}' does not match expected commit '${options.expectedCommit}'.`
        });
    }

    const vsixPath = path.join(artifactDir, path.basename(provenance.vsixName));
    if (path.basename(provenance.vsixName) !== provenance.vsixName || !provenance.vsixName.endsWith('.vsix')) {
        violations.push({
            code: 'INVALID_VSIX_NAME',
            message: `Unsafe or invalid vsixName in provenance.json: '${provenance.vsixName}'.`
        });
        return { passed: false, violations };
    }

    if (!fs.existsSync(vsixPath) || !fs.statSync(vsixPath).isFile() || fs.statSync(vsixPath).size === 0) {
        violations.push({
            code: 'MISSING_ARTIFACT',
            artifact: provenance.vsixName,
            message: `Required VSIX artifact '${provenance.vsixName}' is missing or empty.`
        });
        return { passed: false, violations };
    }

    const actualSha256 = computeSha256(vsixPath);
    if (actualSha256.toLowerCase() !== provenance.sha256.toLowerCase()) {
        violations.push({
            code: 'ARTIFACT_HASH_MISMATCH',
            artifact: provenance.vsixName,
            message: `SHA-256 mismatch for '${provenance.vsixName}' (expected ${provenance.sha256}, actual ${actualSha256}).`
        });
    }

    const checksumText = fs.readFileSync(checksumsPath, 'utf8').trim();
    const expectedLine = `${provenance.sha256.toLowerCase()}  ${provenance.vsixName}`;
    if (!checksumText.toLowerCase().includes(expectedLine.toLowerCase())) {
        violations.push({
            code: 'CHECKSUM_MISMATCH',
            artifact: 'checksums.txt',
            message: `checksums.txt does not contain expected SHA-256 entry for '${provenance.vsixName}'.`
        });
    }

    const smokeReportPath = path.join(artifactDir, 'smoke-test-report.json');
    const hasSmokeReport = fs.existsSync(smokeReportPath) && fs.statSync(smokeReportPath).isFile();
    if (options.requireSmokeReport && !hasSmokeReport) {
        violations.push({
            code: 'MISSING_SMOKE_REPORT',
            artifact: 'smoke-test-report.json',
            message: 'Required artifact smoke-test-report.json is missing.'
        });
    } else if (hasSmokeReport) {
        try {
            const smokeReport = JSON.parse(fs.readFileSync(smokeReportPath, 'utf8'));
            if (smokeReport.status !== 'passed') {
                violations.push({
                    code: 'SMOKE_TEST_FAILED',
                    artifact: 'smoke-test-report.json',
                    message: `Release candidate smoke test status is '${smokeReport.status || 'unknown'}' (must be 'passed').`
                });
            }
            if (
                String(smokeReport.sha256 || '').toLowerCase() !== actualSha256.toLowerCase() ||
                String(smokeReport.commit || '').toLowerCase() !== provenance.commit.toLowerCase() ||
                smokeReport.vsixName !== provenance.vsixName ||
                smokeReport.version !== provenance.version
            ) {
                violations.push({
                    code: 'STALE_SMOKE_REPORT',
                    artifact: 'smoke-test-report.json',
                    message: `smoke-test-report.json does not match candidate VSIX (${provenance.vsixName}, commit=${provenance.commit}, sha256=${actualSha256}). Rebuild requires re-testing.`
                });
            }
        } catch (err) {
            violations.push({
                code: 'INVALID_SMOKE_REPORT',
                artifact: 'smoke-test-report.json',
                message: `Failed to parse smoke-test-report.json: ${err.message}`
            });
        }
    }

    return {
        passed: violations.length === 0,
        violations,
        provenance: {
            version: provenance.version,
            tag: provenance.tag,
            vsixName: provenance.vsixName,
            sha256: actualSha256,
            commit: provenance.commit
        }
    };
}

function checkTextForBypassPatterns(text, scopeLabel, violations) {
    if (typeof text !== 'string' || !text.trim()) {
        return;
    }
    for (const rule of IGNORED_FAILURE_PATTERNS) {
        if (rule.regex.test(text)) {
            violations.push({
                code: 'BYPASS_IGNORED_FAILURE',
                scope: scopeLabel,
                message: `${scopeLabel} contains failure-ignoring shell construct '${rule.label}'. Mandatory checks must fail fast.`
            });
        }
    }
}

/**
 * Audits `.github/workflows/release.yml` to guarantee all mandatory checks exist,
 * cannot be bypassed via `continue-on-error: true` or ignored shell failures, and
 * gate `publish` strictly behind `release-quality-gate`.
 */
function auditReleaseWorkflowGate(workflowContent) {
    const violations = [];
    if (typeof workflowContent !== 'string' || workflowContent.trim().length === 0) {
        return {
            passed: false,
            violations: [{ code: 'INVALID_WORKFLOW', message: 'Release workflow content is empty.' }]
        };
    }

    if (yaml) {
        let doc;
        try {
            doc = yaml.load(workflowContent);
        } catch (err) {
            return {
                passed: false,
                violations: [{ code: 'YAML_PARSE_ERROR', message: `Failed to parse release workflow YAML: ${err.message}` }]
            };
        }

        if (!doc || typeof doc !== 'object' || !doc.jobs || typeof doc.jobs !== 'object') {
            return {
                passed: false,
                violations: [{ code: 'INVALID_WORKFLOW', message: 'Release workflow must declare a valid jobs map.' }]
            };
        }

        const jobs = doc.jobs;
        const buildJob = jobs['build-and-validate'];
        const gateJob = jobs['release-quality-gate'];
        const publishJob = jobs.publish;

        if (!buildJob) {
            violations.push({ code: 'MISSING_JOB', message: "Release workflow must define 'build-and-validate'." });
        } else {
            if (buildJob['continue-on-error'] === true || buildJob['continue-on-error'] === 'true') {
                violations.push({
                    code: 'BYPASS_CONTINUE_ON_ERROR',
                    message: "Job 'build-and-validate' must not set 'continue-on-error: true'."
                });
            }
            const steps = Array.isArray(buildJob.steps) ? buildJob.steps : [];
            const combinedBuild = steps
                .map(s => [s && s.uses ? String(s.uses) : '', s && s.run ? String(s.run) : ''].join('\n'))
                .join('\n');

            for (const step of steps) {
                if (!step || typeof step !== 'object') continue;
                const stepName = step.name || step.uses || 'unnamed-step';
                if (step['continue-on-error'] === true || step['continue-on-error'] === 'true') {
                    violations.push({
                        code: 'BYPASS_CONTINUE_ON_ERROR',
                        message: `Step '${stepName}' in 'build-and-validate' must not set 'continue-on-error: true'.`
                    });
                }
                checkTextForBypassPatterns(step.run, `build-and-validate step '${stepName}'`, violations);
            }

            for (const check of REQUIRED_RELEASE_CHECKS) {
                if (!check.pattern.test(combinedBuild)) {
                    violations.push({
                        code: 'MISSING_REQUIRED_CHECK',
                        checkId: check.id,
                        message: `Release 'build-and-validate' job is missing mandatory check: ${check.label}.`
                    });
                }
            }

            const uploadStep = steps.find(s => s && typeof s.uses === 'string' && /actions\/upload-artifact@/i.test(s.uses));
            if (!uploadStep) {
                violations.push({
                    code: 'MISSING_UPLOAD_STEP',
                    message: "Release 'build-and-validate' job must upload the 'release-candidate' artifact."
                });
            } else {
                const uploadWith = uploadStep.with || {};
                if (uploadWith['if-no-files-found'] !== 'error') {
                    violations.push({
                        code: 'UNSAFE_ARTIFACT_UPLOAD',
                        message: "Release artifact upload must set 'if-no-files-found: error'."
                    });
                }
                const uploadPath = String(uploadWith.path || '');
                for (const requiredFile of ['*.vsix', 'provenance.json', 'checksums.txt', 'release_notes.md', 'smoke-test-report.json']) {
                    if (!uploadPath.includes(requiredFile)) {
                        violations.push({
                            code: 'MISSING_UPLOAD_ARTIFACT_ENTRY',
                            message: `Release artifact upload path must include '${requiredFile}'.`
                        });
                    }
                }
            }
        }

        if (!gateJob) {
            violations.push({
                code: 'MISSING_GATE_JOB',
                message: "Release workflow must define a dedicated 'release-quality-gate' job."
            });
        } else {
            if (gateJob['continue-on-error'] === true || gateJob['continue-on-error'] === 'true') {
                violations.push({
                    code: 'BYPASS_CONTINUE_ON_ERROR',
                    message: "Job 'release-quality-gate' must not set 'continue-on-error: true'."
                });
            }
            const gatePerms = gateJob.permissions || {};
            if (gatePerms.contents !== 'read' || Object.values(gatePerms).includes('write')) {
                violations.push({
                    code: 'GATE_JOB_PRIVILEGES',
                    message: "Job 'release-quality-gate' must remain strictly read-only (contents: read)."
                });
            }
            const gateNeeds = normalizeNeeds(gateJob.needs);
            if (!gateNeeds.includes('build-and-validate')) {
                violations.push({
                    code: 'GATE_MISSING_DEPENDENCY',
                    message: "Job 'release-quality-gate' must depend on 'build-and-validate' via 'needs'."
                });
            }
            const gateIf = String(gateJob.if || '');
            if (!/\balways\(\)/.test(gateIf)) {
                violations.push({
                    code: 'GATE_MUST_ALWAYS_EVALUATE',
                    message: "Job 'release-quality-gate' must declare 'if: always()' so failed or skipped upstream jobs are explicitly rejected."
                });
            }
            const gateSteps = Array.isArray(gateJob.steps) ? gateJob.steps : [];
            for (const step of gateSteps) {
                if (!step || typeof step !== 'object') continue;
                const stepName = step.name || step.uses || 'unnamed-step';
                if (step['continue-on-error'] === true || step['continue-on-error'] === 'true') {
                    violations.push({
                        code: 'BYPASS_CONTINUE_ON_ERROR',
                        message: `Step '${stepName}' in 'release-quality-gate' must not set 'continue-on-error: true'.`
                    });
                }
                checkTextForBypassPatterns(step.run, `release-quality-gate step '${stepName}'`, violations);
            }
            const gateRuns = gateSteps.map(s => (s && typeof s.run === 'string' ? s.run : '')).join('\n');
            if (!/scripts\/release-quality-gate\.js/.test(gateRuns)) {
                violations.push({
                    code: 'MISSING_GATE_SCRIPT',
                    message: "Job 'release-quality-gate' must invoke 'scripts/release-quality-gate.js'."
                });
            }
            if (!/needs\.build-and-validate\.result/.test(gateRuns)) {
                violations.push({
                    code: 'MISSING_JOB_RESULT_CHECK',
                    message: "Job 'release-quality-gate' must pass 'needs.build-and-validate.result' into the gate evaluator."
                });
            }
        }

        if (!publishJob) {
            violations.push({ code: 'MISSING_JOB', message: "Release workflow must define 'publish'." });
        } else {
            if (publishJob['continue-on-error'] === true || publishJob['continue-on-error'] === 'true') {
                violations.push({
                    code: 'BYPASS_CONTINUE_ON_ERROR',
                    message: "Job 'publish' must not set 'continue-on-error: true'."
                });
            }
            const publishIf = String(publishJob.if || '');
            if (/\balways\(\)|\bfailure\(\)/.test(publishIf)) {
                violations.push({
                    code: 'BYPASS_PUBLISH_CONDITION',
                    message: "Job 'publish' must never use 'always()' or 'failure()' conditions."
                });
            }
            const publishNeeds = normalizeNeeds(publishJob.needs);
            if (!publishNeeds.includes('release-quality-gate')) {
                violations.push({
                    code: 'PUBLISH_MISSING_GATE_DEPENDENCY',
                    message: "Job 'publish' must depend on 'release-quality-gate' via 'needs'."
                });
            }
            if (!publishNeeds.includes('build-and-validate')) {
                violations.push({
                    code: 'PUBLISH_MISSING_BUILD_DEPENDENCY',
                    message: "Job 'publish' must depend on 'build-and-validate' via 'needs'."
                });
            }
            const publishSteps = Array.isArray(publishJob.steps) ? publishJob.steps : [];
            for (const step of publishSteps) {
                if (!step || typeof step !== 'object') continue;
                const stepName = step.name || step.uses || 'unnamed-step';
                if (step['continue-on-error'] === true || step['continue-on-error'] === 'true') {
                    violations.push({
                        code: 'BYPASS_CONTINUE_ON_ERROR',
                        message: `Step '${stepName}' in 'publish' must not set 'continue-on-error: true'.`
                    });
                }
                checkTextForBypassPatterns(step.run, `publish step '${stepName}'`, violations);
            }
        }

        return { passed: violations.length === 0, violations };
    }

    // Zero-dependency fallback used inside unprivileged CI jobs without node_modules
    if (/continue-on-error\s*:\s*true\b/i.test(workflowContent)) {
        violations.push({
            code: 'BYPASS_CONTINUE_ON_ERROR',
            message: "Release workflow must not contain 'continue-on-error: true'."
        });
    }
    checkTextForBypassPatterns(workflowContent, 'release workflow', violations);
    for (const check of REQUIRED_RELEASE_CHECKS) {
        if (!check.pattern.test(workflowContent)) {
            violations.push({
                code: 'MISSING_REQUIRED_CHECK',
                checkId: check.id,
                message: `Release workflow is missing mandatory check: ${check.label}.`
            });
        }
    }
    if (!/^\s{2}release-quality-gate:/m.test(workflowContent)) {
        violations.push({
            code: 'MISSING_GATE_JOB',
            message: "Release workflow must define a dedicated 'release-quality-gate' job."
        });
    }
    if (!/^\s{2}publish:[\s\S]*?release-quality-gate/m.test(workflowContent)) {
        violations.push({
            code: 'PUBLISH_MISSING_GATE_DEPENDENCY',
            message: "Job 'publish' must depend on 'release-quality-gate' via 'needs'."
        });
    }

    return { passed: violations.length === 0, violations };
}

/**
 * Runs the complete mandatory release quality gate evaluation:
 * 1. Workflow anti-bypass & required-check policy audit (when workflowPath is provided)
 * 2. Required upstream job result evaluation (when mode === 'gate')
 * 3. Candidate artifact & SHA-256 provenance verification (when mode === 'gate')
 */
function evaluateReleaseQualityGate(input) {
    const mode = input.mode || 'policy';
    const violations = [];

    if (input.workflowContent !== undefined) {
        const wfAudit = auditReleaseWorkflowGate(input.workflowContent);
        violations.push(...wfAudit.violations);
    } else if (input.workflowPath) {
        if (!fs.existsSync(input.workflowPath)) {
            violations.push({
                code: 'MISSING_WORKFLOW',
                message: `Release workflow file not found: ${input.workflowPath}`
            });
        } else {
            const wfAudit = auditReleaseWorkflowGate(fs.readFileSync(input.workflowPath, 'utf8'));
            violations.push(...wfAudit.violations);
        }
    }

    if (mode === 'gate') {
        const jobEval = evaluateReleaseJobResults(
            input.requiredJobs || DEFAULT_REQUIRED_JOBS,
            input.jobResults || {}
        );
        violations.push(...jobEval.violations);

        const artifactEval = verifyReleaseArtifacts(input.artifactDir, {
            expectedVersion: input.expectedVersion,
            expectedCommit: input.expectedCommit,
            requireSmokeReport: Boolean(input.requireSmokeReport)
        });
        violations.push(...artifactEval.violations);
    }

    return {
        ready: violations.length === 0,
        mode,
        violations
    };
}

function parseCliArgs(argv) {
    const parsed = {
        mode: 'policy',
        workflowPath: path.resolve(__dirname, '..', '.github', 'workflows', 'release.yml'),
        artifactDir: undefined,
        expectedVersion: undefined,
        expectedCommit: undefined,
        requireSmokeReport: false,
        requiredJobs: [],
        jobResults: {}
    };

    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--mode' && argv[i + 1]) {
            parsed.mode = argv[++i];
        } else if (arg === '--workflow' && argv[i + 1]) {
            parsed.workflowPath = path.resolve(argv[++i]);
        } else if (arg === '--artifact-dir' && argv[i + 1]) {
            parsed.artifactDir = path.resolve(argv[++i]);
        } else if (arg === '--expected-version' && argv[i + 1]) {
            parsed.expectedVersion = argv[++i];
        } else if (arg === '--expected-commit' && argv[i + 1]) {
            parsed.expectedCommit = argv[++i];
        } else if (arg === '--require-smoke-report') {
            parsed.requireSmokeReport = true;
        } else if (arg === '--job' && argv[i + 1]) {
            const pair = argv[++i];
            const eq = pair.indexOf('=');
            if (eq > 0) {
                const jobName = pair.slice(0, eq).trim();
                const status = pair.slice(eq + 1).trim();
                if (!parsed.requiredJobs.includes(jobName)) {
                    parsed.requiredJobs.push(jobName);
                }
                parsed.jobResults[jobName] = status;
            } else if (pair.trim().length > 0) {
                const jobName = pair.trim();
                if (!parsed.requiredJobs.includes(jobName)) {
                    parsed.requiredJobs.push(jobName);
                }
                parsed.jobResults[jobName] = '';
            }
        }
    }

    if (parsed.requiredJobs.length === 0) {
        parsed.requiredJobs = [...DEFAULT_REQUIRED_JOBS];
    }

    return parsed;
}

function main() {
    const args = parseCliArgs(process.argv.slice(2));
    if (args.mode !== 'policy' && args.mode !== 'gate') {
        console.error(`[Release Gate] Invalid --mode '${args.mode}'. Expected 'policy' or 'gate'.`);
        process.exit(2);
    }

    if (args.mode === 'gate' && !args.expectedVersion) {
        const pkgPath = path.resolve(__dirname, '..', 'package.json');
        if (fs.existsSync(pkgPath)) {
            try {
                args.expectedVersion = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
            } catch {
                // Handled by artifact verification
            }
        }
    }
    if (args.mode === 'gate' && !args.expectedCommit && process.env.GITHUB_SHA) {
        args.expectedCommit = process.env.GITHUB_SHA.trim();
    }

    const result = evaluateReleaseQualityGate(args);
    if (!result.ready) {
        console.error(`[Release Gate] BLOCKED (${result.violations.length} violation(s)):`);
        for (const v of result.violations) {
            console.error(`  - [${v.code}] ${v.message}`);
        }
        process.exit(1);
    }

    console.log(`[Release Gate] READY (${args.mode} mode): all mandatory release checks and artifact invariants passed.`);
}

if (require.main === module) {
    main();
}

module.exports = {
    DEFAULT_REQUIRED_JOBS,
    REQUIRED_RELEASE_CHECKS,
    IGNORED_FAILURE_PATTERNS,
    auditReleaseWorkflowGate,
    evaluateReleaseJobResults,
    verifyReleaseArtifacts,
    evaluateReleaseQualityGate,
    parseCliArgs,
    main
};
