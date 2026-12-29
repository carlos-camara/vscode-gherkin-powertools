import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

interface WorkflowViolation {
    file: string;
    rule: string;
    message: string;
}

interface WorkflowAuditResult {
    passed: boolean;
    filesChecked: number;
    violations: WorkflowViolation[];
}

interface WorkflowPolicyModule {
    auditWorkflowContent: (relativePath: string, content: string) => WorkflowViolation[];
    auditWorkflowDirectory: (rootDir: string) => Promise<WorkflowAuditResult>;
    collectWorkflowFiles: (rootDir: string) => Promise<string[]>;
}

const repoRoot = path.resolve(__dirname, '..', '..', '..');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const workflowPolicy = require(path.join(repoRoot, 'scripts', 'test-workflow-policy.js')) as WorkflowPolicyModule;

const PINNED_CHECKOUT = 'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1';
const PINNED_NODE = 'actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce';
const PINNED_CACHE = 'actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9';
const PINNED_UPLOAD = 'actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9';
const PINNED_DOWNLOAD = 'actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333';
const PINNED_LABELER = 'actions/labeler@bf12e9b00b37c5c0ca2b87b79b2daf7891dbda13';
const PINNED_TEST_REPORTER = 'EnricoMi/publish-unit-test-result-action@da5b7be67623cd59bbbd1a0ce4f022050a55605f';

suite('GitHub Actions Permissions & Supply-Chain Hardening Test Suite', () => {
    const tempDirs: string[] = [];

    function createTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    teardown(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop();
            if (dir && fs.existsSync(dir)) {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        }
    });

    test('Normal success case: all repository workflows and composite actions pass supply-chain audit', async () => {
        const files = await workflowPolicy.collectWorkflowFiles(repoRoot);
        assert.ok(files.includes('.github/workflows/release.yml'), 'release.yml must be audited');
        assert.ok(files.includes('.github/workflows/pages.yml'), 'pages.yml must be audited');
        assert.ok(files.includes('.github/workflows/test.yml'), 'test.yml must be audited');
        assert.ok(files.includes('.github/workflows/e2e.yml'), 'e2e.yml must be audited');
        assert.ok(files.includes('.github/workflows/lint.yml'), 'lint.yml must be audited');
        assert.ok(files.includes('.github/workflows/labeler.yml'), 'labeler.yml must be audited');
        assert.ok(files.includes('.github/workflows/docs.yml'), 'docs.yml must be audited');
        assert.ok(files.includes('.github/workflows/badges.yml'), 'badges.yml must be audited');
        assert.ok(files.includes('.github/actions/setup-build/action.yml'), 'setup-build composite action must be audited');

        const result = await workflowPolicy.auditWorkflowDirectory(repoRoot);
        assert.strictEqual(
            result.passed,
            true,
            `Repository workflows failed policy audit: ${result.violations.map((v) => `[${v.file}:${v.rule}] ${v.message}`).join('; ')}`
        );
        assert.strictEqual(result.filesChecked, 9);
        assert.strictEqual(result.violations.length, 0);
    });

    test('Fork PR security: rejects pull_request_target checkout, PR secrets, script injection, and unguarded fork writes', () => {
        const unsafeForkPrWorkflow = `---
name: Unsafe Fork PR
on:
  pull_request_target:
permissions:
  contents: read
jobs:
  pr-job:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
    steps:
      - name: Checkout Untrusted Fork
        uses: ${PINNED_CHECKOUT}
        with:
          ref: \${{ github.event.pull_request.head.sha }}
      - name: Unsafe Shell Echo
        run: echo "\${{ github.event.pull_request.title }}"
      - name: Leak Secret
        env:
          VSCE_PAT: \${{ secrets.VSCE_PAT }}
        run: echo "running"
`;
        const violations = workflowPolicy.auditWorkflowContent('.github/workflows/unsafe-fork.yml', unsafeForkPrWorkflow);
        const rules = new Set(violations.map((v) => v.rule));

        assert.ok(rules.has('pull-request-target-safety'), 'must reject pull_request_target and untrusted head checkout');
        assert.ok(rules.has('checkout-persist-credentials'), 'must reject actions/checkout without persist-credentials: false');
        assert.ok(rules.has('script-injection'), 'must reject direct untrusted expression interpolation in run:');
        assert.ok(rules.has('secret-protection'), 'must reject publishing secrets in PR workflows');

        const unguardedPullRequestWorkflow = `---
name: Unguarded PR Checks
on:
  pull_request:
permissions:
  contents: read
jobs:
  label:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pull-requests: write
      checks: write
    steps:
      - name: Checkout Head
        uses: ${PINNED_CHECKOUT}
        with:
          ref: \${{ github.event.pull_request.head.sha }}
          persist-credentials: false
      - name: Label
        uses: ${PINNED_LABELER}
        with:
          repo-token: \${{ secrets.GITHUB_TOKEN }}
      - name: Publish Check Without Fork Guard
        uses: ${PINNED_TEST_REPORTER}
        with:
          files: "test-results/**/*.xml"
      - name: Report Coverage Without Fork Guard
        run: ./.github/scripts/report-coverage.sh
`;
        const prViolations = workflowPolicy.auditWorkflowContent('.github/workflows/unguarded-pr.yml', unguardedPullRequestWorkflow);
        const forkFindings = prViolations.filter((v) => v.rule === 'fork-pr-safety');
        assert.ok(forkFindings.length >= 4, `Expected >=4 fork-pr-safety findings, got ${forkFindings.length}`);
    });

    test('Release trigger & publishing isolation: rejects unsafe triggers, unguarded non-main publish, npm in publish, and unguarded workflow_run', () => {
        const unsafeReleaseWorkflow = `---
name: Unsafe Release
on:
  push:
    branches: [main]
  workflow_dispatch:
    inputs:
      dry_run:
        type: boolean
        default: true
permissions:
  contents: read
jobs:
  build-and-validate:
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - name: Checkout
        uses: ${PINNED_CHECKOUT}
        with:
          persist-credentials: false
      - name: Build
        env:
          VSCE_PAT: \${{ secrets.VSCE_PAT }}
        run: npm run compile
      - name: Upload
        uses: ${PINNED_UPLOAD}
        with:
          name: release-candidate
          path: "*.vsix"
  publish:
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - name: Download
        uses: ${PINNED_DOWNLOAD}
        with:
          name: release-candidate
      - name: Unsafe Install In Publish
        run: npm ci
      - name: Verify Provenance Without Token
        run: node scripts/verify-publish-artifact.js
      - name: Publish Without Main Guard
        run: gh release create "v1.8.9" --notes-file release_notes.md
`;
        const violations = workflowPolicy.auditWorkflowContent('.github/workflows/release.yml', unsafeReleaseWorkflow);
        const rules = new Set(violations.map((v) => v.rule));

        assert.ok(rules.has('release-trigger-safety'), 'must reject automatic push trigger and unguarded live publish step');
        assert.ok(rules.has('release-isolation'), 'must reject write perms in build job, missing needs, and npm ci in publish job');
        assert.ok(rules.has('release-validation'), 'must reject missing verify:vsix, verify-release-candidate.js, and missing GH_TOKEN on verify-publish-artifact.js');

        const unsafePagesWorkflow = `---
name: Unsafe Pages Deploy
on:
  workflow_run:
    workflows: ["Create Release"]
    types: [completed]
  workflow_dispatch:
permissions:
  contents: read
jobs:
  deploy:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      pages: write
      id-token: write
    steps:
      - name: Checkout
        uses: ${PINNED_CHECKOUT}
        with:
          persist-credentials: false
`;
        const pagesViolations = workflowPolicy.auditWorkflowContent('.github/workflows/pages.yml', unsafePagesWorkflow);
        const trustBoundaryFindings = pagesViolations.filter((v) => v.rule === 'workflow-run-trust-boundary');
        assert.strictEqual(trustBoundaryFindings.length, 2, 'must enforce both workflow_run provenance and workflow_dispatch main guard');
    });

    test('Cache poisoning risk: rejects caches in release builds, broad restore-keys, unhashed cache keys, and ungated composite cache', () => {
        const cachedReleaseWorkflow = `---
name: Cached Release
on:
  workflow_dispatch:
    inputs:
      dry_run:
        type: boolean
        default: true
permissions:
  contents: read
jobs:
  build-and-validate:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - name: Checkout
        uses: ${PINNED_CHECKOUT}
        with:
          persist-credentials: false
      - name: Setup Build With Default Cache
        uses: ./.github/actions/setup-build
      - name: Setup Node With Cache
        uses: ${PINNED_NODE}
        with:
          node-version: '22'
          cache: 'npm'
      - name: Mutable Cache Restore
        uses: ${PINNED_CACHE}
        with:
          path: .vscode-test
          key: release-cache
      - name: Validate
        run: |
          npm run verify:vsix -- pkg.vsix
          node scripts/verify-release-candidate.js
  publish:
    needs: build-and-validate
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - name: Verify
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: node scripts/verify-publish-artifact.js
      - name: Release
        if: \${{ !inputs.dry_run && github.ref == 'refs/heads/main' }}
        run: gh release upload v1.8.9 pkg.vsix
`;
        const releaseCacheViolations = workflowPolicy
            .auditWorkflowContent('.github/workflows/release.yml', cachedReleaseWorkflow)
            .filter((v) => v.rule === 'cache-poisoning');
        assert.strictEqual(releaseCacheViolations.length, 3, 'must flag setup-build without use-cache: false, setup-node cache, and actions/cache in release');

        const unsafeCiCacheWorkflow = `---
name: Unsafe CI Cache
on:
  pull_request:
permissions:
  contents: read
jobs:
  e2e:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: ${PINNED_CHECKOUT}
        with:
          persist-credentials: false
      - name: Broad Restore Keys Cache
        uses: ${PINNED_CACHE}
        with:
          path: .vscode-test
          key: ubuntu-vscode-test
          restore-keys: |
            ubuntu-
`;
        const ciCacheViolations = workflowPolicy
            .auditWorkflowContent('.github/workflows/e2e.yml', unsafeCiCacheWorkflow)
            .filter((v) => v.rule === 'cache-poisoning');
        assert.strictEqual(ciCacheViolations.length, 2, 'must reject broad restore-keys and unhashed cache keys');

        const ungatedComposite = `---
name: Setup and Build
runs:
  using: composite
  steps:
    - name: Setup Node
      uses: ${PINNED_NODE}
      with:
        node-version: '22'
        cache: 'npm'
    - name: Setup Node Clean Without Explicit Disable
      if: inputs.use-cache != 'true'
      uses: ${PINNED_NODE}
      with:
        node-version: '22'
`;
        const compositeViolations = workflowPolicy
            .auditWorkflowContent('.github/actions/setup-build/action.yml', ungatedComposite)
            .filter((v) => v.rule === 'cache-poisoning');
        assert.strictEqual(compositeViolations.length, 3, 'must require use-cache input, conditional cache gating, and package-manager-cache: false in setup-build');
    });

    test('Action pinning & least-privilege permissions: rejects mutable tags, unpinned docker refs, missing/write top-level perms, and write-all', () => {
        const unpinnedAndOverprivileged = `---
name: Overprivileged Unpinned
on:
  pull_request:
permissions:
  contents: read
  pull-requests: write
jobs:
  check:
    runs-on: ubuntu-latest
    permissions:
      packages: write
    steps:
      - name: Tag Ref
        uses: actions/checkout@v4
        with:
          persist-credentials: false
      - name: Branch Ref
        uses: actions/setup-node@main
      - name: Docker Tag
        uses: docker://alpine:3.19
`;
        const violations = workflowPolicy.auditWorkflowContent('.github/workflows/bad.yml', unpinnedAndOverprivileged);
        const pinningViolations = violations.filter((v) => v.rule === 'action-pinning');
        const permViolations = violations.filter((v) => v.rule === 'least-privilege-permissions');

        assert.strictEqual(pinningViolations.length, 3, 'must reject tag, branch, and unpinned docker image refs');
        assert.strictEqual(permViolations.length, 2, 'must reject top-level write scope and disallowed packages: write');

        const missingPermsAndWriteAll = `---
name: Missing Top Perms
on:
  workflow_dispatch:
jobs:
  build:
    runs-on: ubuntu-latest
    permissions: write-all
    steps:
      - name: Echo
        run: echo ok
`;
        const permOnlyViolations = workflowPolicy
            .auditWorkflowContent('.github/workflows/missing-perms.yml', missingPermsAndWriteAll)
            .filter((v) => v.rule === 'least-privilege-permissions');
        assert.strictEqual(permOnlyViolations.length, 2, 'must reject missing top-level permissions and job permissions: write-all');
    });

    test('Failure paths: malformed YAML, missing root, and empty workflow directories fail cleanly without inconsistent state', async () => {
        const missingDir = path.join(os.tmpdir(), `nonexistent-workflows-${Date.now()}`);
        const missingResult = await workflowPolicy.auditWorkflowDirectory(missingDir);
        assert.strictEqual(missingResult.passed, false);
        assert.strictEqual(missingResult.filesChecked, 0);
        assert.strictEqual(missingResult.violations[0].rule, 'missing-directory');

        const emptyDir = createTempDir('gh-actions-empty-');
        const emptyResult = await workflowPolicy.auditWorkflowDirectory(emptyDir);
        assert.strictEqual(emptyResult.passed, false);
        assert.strictEqual(emptyResult.filesChecked, 0);
        assert.strictEqual(emptyResult.violations[0].rule, 'no-workflows-found');

        const malformedDir = createTempDir('gh-actions-malformed-');
        const wfDir = path.join(malformedDir, '.github', 'workflows');
        fs.mkdirSync(wfDir, { recursive: true });
        fs.writeFileSync(path.join(wfDir, 'broken.yml'), 'name: [unterminated\njobs:\n  bad: : :', 'utf8');
        const malformedResult = await workflowPolicy.auditWorkflowDirectory(malformedDir);
        assert.strictEqual(malformedResult.passed, false);
        assert.strictEqual(malformedResult.filesChecked, 1);
        assert.strictEqual(malformedResult.violations[0].rule, 'yaml-parse');

        // Confirm subsequent valid audit still passes cleanly with zero shared-state corruption
        const healthyResult = await workflowPolicy.auditWorkflowDirectory(repoRoot);
        assert.strictEqual(healthyResult.passed, true);
        assert.strictEqual(healthyResult.violations.length, 0);
    });

    test('Release Python BDD matrix hardening: rejects setup-python cache, privileged matrix job, and pip install in publish', () => {
        const PINNED_PYTHON = 'actions/setup-python@6d4fd22b20465ccc0f7354476588e8df7c9ca0e0';
        const unsafePythonRelease = `---
name: Unsafe Python Release
on:
  workflow_dispatch:
    inputs:
      dry_run:
        type: boolean
        default: true
permissions:
  contents: read
jobs:
  build-and-validate:
    runs-on: ubuntu-latest
    permissions:
      contents: read
    steps:
      - name: Checkout
        uses: ${PINNED_CHECKOUT}
        with:
          persist-credentials: false
      - name: Validate
        run: |
          npm run verify:vsix -- pkg.vsix
          node scripts/verify-release-candidate.js
  python-bdd-matrix:
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - name: Checkout
        uses: ${PINNED_CHECKOUT}
        with:
          persist-credentials: false
      - name: Cached Python
        uses: ${PINNED_PYTHON}
        with:
          python-version: '3.13'
          cache: 'pip'
  publish:
    needs:
      - build-and-validate
      - python-bdd-matrix
    runs-on: ubuntu-latest
    permissions:
      contents: write
    steps:
      - name: Unsafe Pip In Publish
        run: python -m pip install behave==1.3.3
      - name: Verify
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: node scripts/verify-publish-artifact.js
      - name: Release
        if: \${{ !inputs.dry_run && github.ref == 'refs/heads/main' }}
        run: gh release upload v1.9.0 pkg.vsix
`;
        const violations = workflowPolicy.auditWorkflowContent('.github/workflows/release.yml', unsafePythonRelease);
        assert.ok(
            violations.some((v) => v.rule === 'cache-poisoning' && v.message.includes('setup-python')),
            `Expected setup-python cache-poisoning violation, got: ${JSON.stringify(violations)}`
        );
        assert.ok(
            violations.some((v) => v.rule === 'release-isolation' && v.message.includes("Non-publish release job 'python-bdd-matrix'")),
            `Expected non-publish release job isolation violation, got: ${JSON.stringify(violations)}`
        );
        assert.ok(
            violations.some((v) => v.rule === 'release-isolation' && v.message.includes('pip install')),
            `Expected pip install in publish violation, got: ${JSON.stringify(violations)}`
        );
    });

    test('verify-publish-artifact.js validates provenance against shell/traversal injection and fails closed on transient download errors', () => {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const publishVerifier = require('../../../scripts/verify-publish-artifact.js');
        const crypto = require('crypto');
        const os = require('os');

        // 1. Reject shell metacharacters and path traversal in provenance.tag / vsixName
        assert.throws(
            () =>
                publishVerifier.validateProvenancePayload({
                    tag: 'v1.9.0"; curl evil.example #',
                    vsixName: 'gherkin-powertools-1.9.0.vsix',
                    commit: 'a'.repeat(40),
                    sha256: 'b'.repeat(64)
                }),
            /Invalid provenance\.tag/
        );
        assert.throws(
            () =>
                publishVerifier.validateProvenancePayload({
                    tag: 'v1.9.0',
                    vsixName: '../escape.vsix',
                    commit: 'a'.repeat(40),
                    sha256: 'b'.repeat(64)
                }),
            /Invalid provenance\.vsixName/
        );

        // 2. Fail closed when gh release download throws a transient error instead of bypassing clobber protection
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-publish-sec-'));
        try {
            const vsixName = 'gherkin-powertools-1.9.0.vsix';
            const content = Buffer.from('vsix-bytes-for-test');
            const sha256 = crypto.createHash('sha256').update(content).digest('hex');
            const commit = '1'.repeat(40);
            fs.writeFileSync(path.join(tmpDir, vsixName), content);
            fs.writeFileSync(
                path.join(tmpDir, 'provenance.json'),
                JSON.stringify({ tag: 'v1.9.0', vsixName, commit, sha256 }),
                'utf8'
            );

            assert.throws(
                () =>
                    publishVerifier.verifyPublishArtifact({
                        workspaceRoot: tmpDir,
                        env: { GITHUB_SHA: commit, GH_TOKEN: 'dummy-token' },
                        execFileSyncFn: (_cmd: string, args: string[]) => {
                            if (args[1] === 'view') {
                                return JSON.stringify({ assets: [{ name: vsixName }] });
                            }
                            throw Object.assign(new Error('HTTP 502 Bad Gateway'), { stderr: 'HTTP 502 Bad Gateway' });
                        }
                    }),
                /502 Bad Gateway/
            );
            assert.strictEqual(
                fs.existsSync(path.join(tmpDir, 'skip_upload.marker')),
                false,
                'Transient download failure must never write skip_upload.marker'
            );
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }

        // 3. Workflow policy detects direct ${{ inputs.* }} interpolation inside run: scripts
        const unsafeInputWorkflow = `
name: Unsafe Inputs
on:
  workflow_dispatch:
    inputs:
      note:
        type: string
permissions:
  contents: read
jobs:
  build:
    runs-on: ubuntu-latest
    steps:
      - name: Run
        run: echo "\${{ inputs.note }}"
`;
        const inputViolations = workflowPolicy.auditWorkflowContent('.github/workflows/ci.yml', unsafeInputWorkflow);
        assert.ok(
            inputViolations.some((v) => v.rule === 'script-injection'),
            `Expected script-injection violation for direct inputs.* interpolation, got: ${JSON.stringify(inputViolations)}`
        );
    });
});
