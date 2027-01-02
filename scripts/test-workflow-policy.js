const fs = require('fs');
const path = require('path');
const glob = require('fast-glob');
const yaml = require('js-yaml');

const WORKFLOW_PATHS = ['.github/workflows/**/*.yml', '.github/workflows/**/*.yaml', '.github/actions/**/*.yml', '.github/actions/**/*.yaml'];

const FORBIDDEN_WRITE_SCOPES = new Set([
  'actions',
  'deployments',
  'packages',
  'repository-projects',
  'security-events',
  'statuses-all',
]);

const UNTRUSTED_EXPR_PATTERNS = [
  /\$\{\{\s*github\.event\.issue\.(title|body)\b/i,
  /\$\{\{\s*github\.event\.pull_request\.(title|body|head\.label|head\.ref)\b/i,
  /\$\{\{\s*github\.event\.comment\.body\b/i,
  /\$\{\{\s*github\.event\.review\.body\b/i,
  /\$\{\{\s*github\.event\.discussion\.(title|body)\b/i,
  /\$\{\{\s*github\.event\.release\.body\b/i,
  /\$\{\{\s*github\.event\.commits\b/i,
  /\$\{\{\s*github\.event\.head_commit\.message\b/i,
  /\$\{\{\s*github\.head_ref\b/i,
  /\$\{\{\s*github\.event\.workflow_run\.head_branch\b/i,
  /\$\{\{\s*(?:github\.event\.)?inputs\./i,
];

function normalizePath(p) {
  return p.replace(/\\/g, '/');
}

function getTriggers(doc) {
  if (!doc || typeof doc !== 'object') {
    return [];
  }
  const onBlock = doc.on !== undefined ? doc.on : doc.true;
  if (typeof onBlock === 'string') {
    return [onBlock];
  }
  if (Array.isArray(onBlock)) {
    return onBlock.map(String);
  }
  if (onBlock && typeof onBlock === 'object') {
    return Object.keys(onBlock);
  }
  return [];
}

function isReleaseWorkflow(relPath, doc) {
  const normalized = normalizePath(relPath).toLowerCase();
  if (normalized.endsWith('/release.yml') || normalized.endsWith('/release.yaml')) {
    return true;
  }
  if (doc && doc.jobs && typeof doc.jobs === 'object') {
    return Object.keys(doc.jobs).some((jobId) => /(^|[-_])publish($|[-_])|(^|[-_])release($|[-_])/i.test(jobId));
  }
  return false;
}

function findCustomSecrets(text) {
  if (typeof text !== 'string') {
    return [];
  }
  const matches = [];
  const regex = /\bsecrets\.([A-Za-z0-9_]+)\b/g;
  let match;
  while ((match = regex.exec(text)) !== null) {
    if (match[1] !== 'GITHUB_TOKEN') {
      matches.push(match[1]);
    }
  }
  return matches;
}

function checkUsesReference(file, usesRef, violations) {
  if (typeof usesRef !== 'string') {
    return;
  }
  const actionRef = usesRef.trim();
  if (!actionRef || actionRef.startsWith('./')) {
    return;
  }

  if (actionRef.startsWith('docker://')) {
    const digestMatch = actionRef.match(/@sha256:([a-f0-9]{64})$/);
    if (!digestMatch) {
      violations.push({
        file,
        rule: 'action-pinning',
        message: `Docker action '${actionRef}' MUST be pinned to an immutable '@sha256:<64-hex>' digest.`,
      });
    }
    return;
  }

  if (!actionRef.includes('@')) {
    violations.push({
      file,
      rule: 'action-pinning',
      message: `Missing version reference (no '@' found): '${actionRef}'.`,
    });
    return;
  }

  const atIndex = actionRef.lastIndexOf('@');
  const cleanVersion = actionRef.slice(atIndex + 1).split(/\s+/)[0].trim();
  if (!/^[a-f0-9]{40}$/.test(cleanVersion)) {
    violations.push({
      file,
      rule: 'action-pinning',
      message: `Invalid reference '@${cleanVersion}' in '${actionRef}'. Actions MUST be pinned to a full 40-character lowercase commit SHA.`,
    });
  }
}

function hasForkPrGuard(conditionText) {
  if (typeof conditionText !== 'string') {
    return false;
  }
  return /github\.event\.pull_request\.head\.repo\.full_name\s*==\s*github\.repository/.test(conditionText);
}

function checkPermissionsObject(file, scopeLabel, perms, allowWrite, violations) {
  if (perms === 'write-all') {
    violations.push({
      file,
      rule: 'least-privilege-permissions',
      message: `${scopeLabel} uses 'permissions: write-all', which is forbidden.`,
    });
    return;
  }

  if (perms === 'read-all') {
    return;
  }

  if (perms && typeof perms === 'object') {
    for (const [scope, level] of Object.entries(perms)) {
      if (level === 'write') {
        if (!allowWrite) {
          violations.push({
            file,
            rule: 'least-privilege-permissions',
            message: `${scopeLabel} grants '${scope}: write'. Top-level workflow permissions must be read-only or empty; scope write permissions to the minimal job.`,
          });
        } else if (FORBIDDEN_WRITE_SCOPES.has(scope)) {
          violations.push({
            file,
            rule: 'least-privilege-permissions',
            message: `${scopeLabel} grants disallowed elevated scope '${scope}: write'.`,
          });
        }
      }
    }
  }
}

function checkStepSecurity(file, context, step, violations) {
  if (!step || typeof step !== 'object') {
    return;
  }

  const stepName = step.name || step.id || step.uses || 'unnamed-step';
  const stepWith = step.with && typeof step.with === 'object' ? step.with : {};
  const stepEnv = step.env && typeof step.env === 'object' ? step.env : {};
  const stepIf = typeof step.if === 'string' ? step.if : '';
  const usesRef = typeof step.uses === 'string' ? step.uses.trim() : '';

  if (usesRef) {
    checkUsesReference(file, usesRef, violations);
  }

  // Enforce persist-credentials: false on all actions/checkout steps
  if (/^actions\/checkout@/i.test(usesRef)) {
    if (stepWith['persist-credentials'] !== false && stepWith['persist-credentials'] !== 'false') {
      violations.push({
        file,
        rule: 'checkout-persist-credentials',
        message: `Step '${stepName}' uses actions/checkout without 'persist-credentials: false'.`,
      });
    }

    // Never check out untrusted PR head in pull_request_target
    const checkoutRef = typeof stepWith.ref === 'string' ? stepWith.ref : '';
    if (context.triggers.includes('pull_request_target') && /pull_request\.head|refs\/pull\//i.test(checkoutRef)) {
      violations.push({
        file,
        rule: 'pull-request-target-safety',
        message: `Step '${stepName}' checks out untrusted PR head ('${checkoutRef}') inside a 'pull_request_target' workflow.`,
      });
    }

    // Do not check out PR head SHA inside a pull-requests: write labeler job
    if (
      context.jobPermissions &&
      context.jobPermissions['pull-requests'] === 'write' &&
      /label/i.test(context.jobId) &&
      /pull_request\.head/i.test(checkoutRef)
    ) {
      violations.push({
        file,
        rule: 'fork-pr-safety',
        message: `Privileged labeler job '${context.jobId}' checks out untrusted PR head ref '${checkoutRef}'.`,
      });
    }
  }

  // Script injection checks on run: blocks
  if (typeof step.run === 'string') {
    for (const pattern of UNTRUSTED_EXPR_PATTERNS) {
      if (pattern.test(step.run)) {
        violations.push({
          file,
          rule: 'script-injection',
          message: `Step '${stepName}' interpolates untrusted GitHub context directly inside 'run:'. Pass values via 'env:' instead.`,
        });
      }
    }
  }

  // Secret leakage protection in PR workflows and unprivileged release build jobs
  const serializedStep = JSON.stringify({ with: stepWith, env: stepEnv, run: step.run || '' });
  const customSecrets = findCustomSecrets(serializedStep);
  if (customSecrets.length > 0) {
    if (context.triggers.includes('pull_request') || context.triggers.includes('pull_request_target')) {
      violations.push({
        file,
        rule: 'secret-protection',
        message: `Step '${stepName}' references publishing/custom secret(s) (${customSecrets.join(', ')}) inside a pull request workflow.`,
      });
    }
    if (context.isRelease && context.jobPermissions && context.jobPermissions.contents !== 'write') {
      violations.push({
        file,
        rule: 'secret-protection',
        message: `Unprivileged release build job '${context.jobId}' step '${stepName}' must not access custom secret(s): ${customSecrets.join(', ')}.`,
      });
    }
  }

  // Cache poisoning checks
  if (/^actions\/cache(@|\/)/i.test(usesRef)) {
    if (context.isRelease) {
      violations.push({
        file,
        rule: 'cache-poisoning',
        message: `Release workflow job '${context.jobId}' step '${stepName}' must not restore or save mutable actions/cache entries.`,
      });
    } else {
      if (stepWith['restore-keys']) {
        violations.push({
          file,
          rule: 'cache-poisoning',
          message: `Step '${stepName}' uses broad 'restore-keys' with actions/cache; pin to an exact lockfile-hashed key to reduce cache poisoning risk.`,
        });
      }
      const key = typeof stepWith.key === 'string' ? stepWith.key : '';
      if (!/hashFiles\(/i.test(key)) {
        violations.push({
          file,
          rule: 'cache-poisoning',
          message: `Step '${stepName}' actions/cache key ('${key}') must be anchored to an immutable hashFiles(...) lockfile digest.`,
        });
      }
    }
  }

  if (context.isRelease) {
    if (/^actions\/setup-node@/i.test(usesRef) && stepWith.cache) {
      violations.push({
        file,
        rule: 'cache-poisoning',
        message: `Release workflow job '${context.jobId}' step '${stepName}' must not enable setup-node 'cache: ${stepWith.cache}'.`,
      });
    }
    if (/^actions\/setup-python@/i.test(usesRef) && stepWith.cache) {
      violations.push({
        file,
        rule: 'cache-poisoning',
        message: `Release workflow job '${context.jobId}' step '${stepName}' must not enable setup-python 'cache: ${stepWith.cache}'.`,
      });
    }
    if (usesRef === './.github/actions/setup-build') {
      const useCache = stepWith['use-cache'];
      if (useCache !== false && useCache !== 'false') {
        violations.push({
          file,
          rule: 'cache-poisoning',
          message: `Release workflow job '${context.jobId}' uses ./.github/actions/setup-build without 'use-cache: false'.`,
        });
      }
    }
  }

  // Fork PR safety for check-run / PR-comment publishing steps
  if (context.triggers.includes('pull_request') && !hasForkPrGuard(context.jobIf)) {
    if (/publish-unit-test-result-action/i.test(usesRef) && !hasForkPrGuard(stepIf)) {
      violations.push({
        file,
        rule: 'fork-pr-safety',
        message: `Step '${stepName}' publishes check runs on pull_request without guarding against fork PRs (github.event.pull_request.head.repo.full_name == github.repository).`,
      });
    }
    if (typeof step.run === 'string' && /report-coverage\.sh/.test(step.run)) {
      const sameRepoEnv = typeof stepEnv.IS_SAME_REPO_PR === 'string' ? stepEnv.IS_SAME_REPO_PR : '';
      if (!hasForkPrGuard(stepIf) && !hasForkPrGuard(sameRepoEnv)) {
        violations.push({
          file,
          rule: 'fork-pr-safety',
          message: `Step '${stepName}' invokes report-coverage.sh on pull_request without passing a same-repository fork PR guard.`,
        });
      }
    }
  }
}

function auditCompositeAction(file, doc, violations) {
  const steps = doc && doc.runs && Array.isArray(doc.runs.steps) ? doc.runs.steps : [];
  for (const step of steps) {
    if (step && typeof step.uses === 'string') {
      checkUsesReference(file, step.uses, violations);
    }
    if (step && typeof step.run === 'string') {
      for (const pattern of UNTRUSTED_EXPR_PATTERNS) {
        if (pattern.test(step.run)) {
          violations.push({
            file,
            rule: 'script-injection',
            message: `Composite action step '${step.name || 'unnamed'}' interpolates untrusted GitHub context directly in 'run:'.`,
          });
        }
      }
    }
  }

  // Ensure setup-build supports disabling npm cache for release isolation
  if (normalizePath(file).endsWith('.github/actions/setup-build/action.yml')) {
    const inputs = doc && doc.inputs && typeof doc.inputs === 'object' ? doc.inputs : {};
    if (!inputs['use-cache']) {
      violations.push({
        file,
        rule: 'cache-poisoning',
        message: `Composite action '${file}' must expose a 'use-cache' input so release workflows can disable mutable npm caches.`,
      });
    }
    const cachedNodeStep = steps.find(
      (s) => s && typeof s.uses === 'string' && /^actions\/setup-node@/i.test(s.uses) && s.with && s.with.cache
    );
    if (cachedNodeStep && (!cachedNodeStep.if || !/inputs\.use-cache\s*==\s*'true'/.test(String(cachedNodeStep.if)))) {
      violations.push({
        file,
        rule: 'cache-poisoning',
        message: `Composite action '${file}' must gate actions/setup-node 'cache' behind "inputs.use-cache == 'true'".`,
      });
    }
    const cleanNodeStep = steps.find(
      (s) =>
        s &&
        typeof s.uses === 'string' &&
        /^actions\/setup-node@/i.test(s.uses) &&
        typeof s.if === 'string' &&
        /inputs\.use-cache\s*!=\s*'true'/.test(s.if)
    );
    if (cleanNodeStep) {
      const pmCache = cleanNodeStep.with && cleanNodeStep.with['package-manager-cache'];
      if (pmCache !== false && pmCache !== 'false') {
        violations.push({
          file,
          rule: 'cache-poisoning',
          message: `Composite action '${file}' uncached actions/setup-node step must set 'package-manager-cache: false' to prevent automatic v6+/v7 caching in release builds.`,
        });
      }
    }
  }
}

function auditReleaseWorkflow(file, doc, triggers, violations) {
  const unsafeTriggers = triggers.filter((t) =>
    ['pull_request', 'pull_request_target', 'issue_comment', 'push'].includes(t)
  );
  if (unsafeTriggers.length > 0) {
    violations.push({
      file,
      rule: 'release-trigger-safety',
      message: `Release workflow must not trigger on untrusted or automatic events (${unsafeTriggers.join(', ')}). Use explicit workflow_dispatch.`,
    });
  }

  const jobs = doc.jobs && typeof doc.jobs === 'object' ? doc.jobs : {};
  const buildJob = jobs['build-and-validate'];
  const publishJob = jobs.publish;

  for (const [jobId, job] of Object.entries(jobs)) {
    if (!job || typeof job !== 'object' || jobId === 'publish' || jobId === 'build-and-validate') {
      continue;
    }
    const jobPerms = job.permissions || {};
    if (jobPerms.contents !== 'read' || Object.values(jobPerms).includes('write')) {
      violations.push({
        file,
        rule: 'release-isolation',
        message: `Non-publish release job '${jobId}' must remain strictly read-only (contents: read).`,
      });
    }
  }

  if (!buildJob) {
    violations.push({
      file,
      rule: 'release-isolation',
      message: `Release workflow must define an unprivileged 'build-and-validate' job.`,
    });
  } else {
    const buildPerms = buildJob.permissions || {};
    if (buildPerms.contents !== 'read' || Object.values(buildPerms).includes('write')) {
      violations.push({
        file,
        rule: 'release-isolation',
        message: `Release 'build-and-validate' job must remain strictly read-only (contents: read).`,
      });
    }
    const buildRuns = (Array.isArray(buildJob.steps) ? buildJob.steps : [])
      .map((s) => (s && typeof s.run === 'string' ? s.run : ''))
      .join('\n');
    if (!/verify:vsix/.test(buildRuns)) {
      violations.push({
        file,
        rule: 'release-validation',
        message: `Release 'build-and-validate' job must run 'npm run verify:vsix'.`,
      });
    }
    if (!/verify-release-candidate\.js/.test(buildRuns)) {
      violations.push({
        file,
        rule: 'release-validation',
        message: `Release 'build-and-validate' job must run 'scripts/verify-release-candidate.js'.`,
      });
    }
  }

  if (!publishJob) {
    violations.push({
      file,
      rule: 'release-isolation',
      message: `Release workflow must define a separate 'publish' job.`,
    });
  } else {
    const needsList = Array.isArray(publishJob.needs)
      ? publishJob.needs
      : typeof publishJob.needs === 'string'
        ? [publishJob.needs]
        : [];
    if (!needsList.includes('build-and-validate')) {
      violations.push({
        file,
        rule: 'release-isolation',
        message: `Release 'publish' job must depend on 'build-and-validate' via 'needs'.`,
      });
    }

    const publishSteps = Array.isArray(publishJob.steps) ? publishJob.steps : [];
    const publishRuns = publishSteps.map((s) => (s && typeof s.run === 'string' ? s.run : '')).join('\n');
    if (/\bnpm\s+(ci|install)\b|\bnpx\b|\bpip\s+install\b/i.test(publishRuns)) {
      violations.push({
        file,
        rule: 'release-isolation',
        message: `Privileged 'publish' job must never execute 'npm install', 'npm ci', 'npx', or 'pip install'.`,
      });
    }

    const verifyStep = publishSteps.find((s) => s && typeof s.run === 'string' && /verify-publish-artifact\.js/.test(s.run));
    if (!verifyStep) {
      violations.push({
        file,
        rule: 'release-validation',
        message: `Release 'publish' job must run 'scripts/verify-publish-artifact.js'.`,
      });
    } else if (!verifyStep.env || !verifyStep.env.GH_TOKEN) {
      violations.push({
        file,
        rule: 'release-validation',
        message: `Release 'Verify Artifact Provenance' step must pass GH_TOKEN so remote asset clobbering protection executes.`,
      });
    }

    // Verify live publish steps enforce refs/heads/main
    const mutatingSteps = publishSteps.filter(
      (s) =>
        s &&
        typeof s.run === 'string' &&
        /(gh\s+release\s+(create|upload)|git\s+push|git\/refs|verify-publish-artifact\.js\s+--mode\s+(ensure-tag|ensure-release|upload-asset))/i.test(
          s.run
        )
    );
    if (mutatingSteps.length === 0) {
      violations.push({
        file,
        rule: 'release-validation',
        message: `Release 'publish' job contains no recognized release publication steps.`,
      });
    }
    for (const step of mutatingSteps) {
      const cond = typeof step.if === 'string' ? step.if : '';
      const jobCond = typeof publishJob.if === 'string' ? publishJob.if : '';
      const combined = `${jobCond} ${cond}`;
      if (!/github\.ref\s*==\s*'refs\/heads\/main'/.test(combined)) {
        violations.push({
          file,
          rule: 'release-trigger-safety',
          message: `Release mutating step '${step.name || 'unnamed'}' must be guarded by "github.ref == 'refs/heads/main'".`,
        });
      }
      if (!/!inputs\.dry_run/.test(combined)) {
        violations.push({
          file,
          rule: 'release-trigger-safety',
          message: `Release mutating step '${step.name || 'unnamed'}' must honor '!inputs.dry_run'.`,
        });
      }
    }
  }
}

function auditWorkflowContent(relativePath, content) {
  const file = normalizePath(relativePath);
  const violations = [];

  let doc;
  try {
    doc = yaml.load(content);
  } catch (err) {
    violations.push({
      file,
      rule: 'yaml-parse',
      message: `Failed to parse YAML: ${err.message}`,
    });
    return violations;
  }

  if (!doc || typeof doc !== 'object') {
    violations.push({
      file,
      rule: 'yaml-parse',
      message: `YAML document is empty or not an object.`,
    });
    return violations;
  }

  // Composite action under .github/actions/
  if (file.includes('.github/actions/')) {
    auditCompositeAction(file, doc, violations);
    return violations;
  }

  const triggers = getTriggers(doc);
  const isRelease = isReleaseWorkflow(file, doc);

  // Top-level permissions must be explicitly present and strictly least-privilege (no write at workflow root)
  if (doc.permissions === undefined) {
    violations.push({
      file,
      rule: 'least-privilege-permissions',
      message: `Workflow is missing an explicit top-level 'permissions:' declaration.`,
    });
  } else {
    checkPermissionsObject(file, 'Top-level workflow', doc.permissions, false, violations);
  }

  // Disallow pull_request_target without explicit safe-only constraints
  if (triggers.includes('pull_request_target')) {
    violations.push({
      file,
      rule: 'pull-request-target-safety',
      message: `Workflow uses 'pull_request_target', which grants privileged token access to fork PR events. Use 'pull_request' instead.`,
    });
  }

  const jobs = doc.jobs && typeof doc.jobs === 'object' ? doc.jobs : {};

  // workflow_run trust boundary enforcement
  if (triggers.includes('workflow_run')) {
    for (const [jobId, job] of Object.entries(jobs)) {
      const jobIf = typeof job.if === 'string' ? job.if : '';
      const hasSuccessCheck = /github\.event\.workflow_run\.conclusion\s*==\s*'success'/.test(jobIf);
      const hasBranchCheck = /github\.event\.workflow_run\.head_branch\s*==\s*'main'/.test(jobIf);
      const hasRepoCheck = /github\.event\.workflow_run\.head_repository\.full_name\s*==\s*github\.repository/.test(jobIf);
      if (!hasSuccessCheck || !hasBranchCheck || !hasRepoCheck) {
        violations.push({
          file,
          rule: 'workflow-run-trust-boundary',
          message: `Job '${jobId}' in workflow_run workflow must verify conclusion == 'success', head_branch == 'main', and head_repository.full_name == github.repository.`,
        });
      }
      if (triggers.includes('workflow_dispatch') && !/github\.ref\s*==\s*'refs\/heads\/main'/.test(jobIf)) {
        violations.push({
          file,
          rule: 'workflow-run-trust-boundary',
          message: `Job '${jobId}' allowing workflow_dispatch deployment must guard manual dispatch with "github.ref == 'refs/heads/main'".`,
        });
      }
    }
  }

  for (const [jobId, job] of Object.entries(jobs)) {
    if (!job || typeof job !== 'object') {
      continue;
    }

    if (job.permissions !== undefined) {
      checkPermissionsObject(file, `Job '${jobId}'`, job.permissions, true, violations);
    }

    const effectivePerms = job.permissions !== undefined ? job.permissions : doc.permissions;
    const jobIf = typeof job.if === 'string' ? job.if : '';

    // Labeler job using pull-requests: write on pull_request should skip fork PRs cleanly
    if (
      triggers.includes('pull_request') &&
      effectivePerms &&
      effectivePerms['pull-requests'] === 'write' &&
      /label/i.test(jobId) &&
      !hasForkPrGuard(jobIf)
    ) {
      violations.push({
        file,
        rule: 'fork-pr-safety',
        message: `Labeler job '${jobId}' with 'pull-requests: write' must guard against fork PRs via "github.event.pull_request.head.repo.full_name == github.repository".`,
      });
    }

    const steps = Array.isArray(job.steps) ? job.steps : [];
    for (const step of steps) {
      checkStepSecurity(
        file,
        {
          jobId,
          jobIf,
          jobPermissions: effectivePerms,
          triggers,
          isRelease,
        },
        step,
        violations
      );
    }
  }

  if (isRelease) {
    auditReleaseWorkflow(file, doc, triggers, violations);
  }

  return violations;
}

async function collectWorkflowFiles(rootDir) {
  const files = await glob(WORKFLOW_PATHS, { cwd: rootDir });
  return files.map(normalizePath).sort();
}

async function auditWorkflowDirectory(rootDir) {
  if (!fs.existsSync(rootDir)) {
    return {
      passed: false,
      filesChecked: 0,
      violations: [
        {
          file: normalizePath(rootDir),
          rule: 'missing-directory',
          message: `Workflow root directory does not exist: ${rootDir}`,
        },
      ],
    };
  }

  const files = await collectWorkflowFiles(rootDir);
  if (files.length === 0) {
    return {
      passed: false,
      filesChecked: 0,
      violations: [
        {
          file: '.github',
          rule: 'no-workflows-found',
          message: `No workflow or composite action YAML files found under ${rootDir}.`,
        },
      ],
    };
  }

  const violations = [];
  for (const relFile of files) {
    const absPath = path.resolve(rootDir, relFile);
    const content = fs.readFileSync(absPath, 'utf8');
    violations.push(...auditWorkflowContent(relFile, content));
  }

  return {
    passed: violations.length === 0,
    filesChecked: files.length,
    violations,
  };
}

async function main() {
  const repoRoot = path.resolve(__dirname, '..');
  const result = await auditWorkflowDirectory(repoRoot);

  if (!result.passed) {
    for (const v of result.violations) {
      console.error(`❌ [${v.file}] (${v.rule}) ${v.message}`);
    }
    console.error(
      `\n🚨 Supply-chain & GitHub Actions policy violation(s) detected (${result.violations.length} finding(s) across ${result.filesChecked} file(s)).`
    );
    process.exit(1);
  }

  console.log(
    `✅ All ${result.filesChecked} GitHub Actions workflows and composite actions passed permissions, SHA pinning, fork PR, cache, and release supply-chain checks.`
  );
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = {
  WORKFLOW_PATHS,
  auditWorkflowContent,
  auditWorkflowDirectory,
  collectWorkflowFiles,
  checkUsesReference,
  findCustomSecrets,
  main,
};
