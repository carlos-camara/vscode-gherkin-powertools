import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const reliabilityModule = require('../../../scripts/audit-ci-reliability.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const reproModule = require('../../../scripts/verify-reproducible-build.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const AUDIT_SCRIPT = path.join(REPO_ROOT, 'scripts', 'audit-ci-reliability.js');
const WORKFLOWS_DIR = path.join(REPO_ROOT, '.github', 'workflows');

interface ReliabilityViolation {
    file: string;
    code: string;
    job?: string;
    step?: string;
    message: string;
}

function runReliabilityCli(args: string[] = []): cp.SpawnSyncReturns<string> {
    const nodeExec = reproModule.resolveNodeExecutable();
    return cp.spawnSync(nodeExec, [AUDIT_SCRIPT, ...args], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    });
}

suite('GitHub Actions Reliability Audit Suite', () => {
    const tempDirs: string[] = [];

    function makeTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    teardown(() => {
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    test('Normal success case: all live repository workflows pass reliability audit and CLI exits 0', () => {
        const result = reliabilityModule.auditAllWorkflowsReliability(REPO_ROOT);
        assert.strictEqual(
            result.passed,
            true,
            `Expected all repository workflows to pass CI reliability audit, got: ${JSON.stringify(result.violations)}`
        );
        assert.ok(result.scannedCount >= 7, `Expected >=7 workflow files scanned, got ${result.scannedCount}`);

        const cli = runReliabilityCli();
        assert.strictEqual(cli.status, 0, `CI reliability CLI failed: ${cli.stderr}`);
        assert.match(cli.stdout, /\[CI Reliability\] PASS:/);
    });

    test('Concurrent PRs: isolates distinct PRs, cancels stale runs on same PR, and preserves main/release/pages runs', () => {
        const testWorkflow = fs.readFileSync(path.join(WORKFLOWS_DIR, 'test.yml'), 'utf8');
        const sim = reliabilityModule.simulateConcurrencyEvaluation(testWorkflow, [
            { eventName: 'pull_request', prNumber: 101, ref: 'refs/pull/101/merge', workflow: 'Run Tests' },
            { eventName: 'pull_request', prNumber: 102, ref: 'refs/pull/102/merge', workflow: 'Run Tests' },
            { eventName: 'pull_request', prNumber: 101, ref: 'refs/pull/101/merge', workflow: 'Run Tests' },
            { eventName: 'push', ref: 'refs/heads/main', workflow: 'Run Tests' }
        ]);

        // PR #101 and PR #102 must never collide
        assert.notStrictEqual(sim[0].group, sim[1].group, 'Distinct concurrent PRs must have isolated concurrency groups');
        // Second push to PR #101 shares group with first push and cancels stale run
        assert.strictEqual(sim[0].group, sim[2].group, 'Repeated pushes to same PR must share concurrency group');
        assert.strictEqual(sim[0].cancelInProgress, true);
        assert.strictEqual(sim[2].cancelInProgress, true);
        // Main push must never cancel in-progress main validation
        assert.strictEqual(sim[3].cancelInProgress, false, 'Main push runs must not cancel in-progress runs');

        // Deployment workflows must never cancel in progress
        for (const deployFile of ['release.yml', 'pages.yml']) {
            const deployContent = fs.readFileSync(path.join(WORKFLOWS_DIR, deployFile), 'utf8');
            const deploySim = reliabilityModule.simulateConcurrencyEvaluation(deployContent, [
                { eventName: 'workflow_dispatch', ref: 'refs/heads/main', workflow: deployFile }
            ]);
            assert.strictEqual(deploySim[0].cancelInProgress, false, `${deployFile} must keep cancel-in-progress: false`);
        }

        // Static PR concurrency group and unsafe main cancellation must be rejected
        const collidingPrYaml = testWorkflow.replace(
            'group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.ref }}',
            'group: global-ci-lock'
        );
        const collisionRes = reliabilityModule.auditWorkflowReliability(collidingPrYaml, 'test.yml');
        assert.strictEqual(collisionRes.passed, false);
        assert.ok(collisionRes.violations.some((v: ReliabilityViolation) => v.code === 'CONCURRENT_PR_COLLISION'));

        const unsafeMainCancel = testWorkflow.replace(
            "cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
            'cancel-in-progress: true'
        );
        const pushCancelRes = reliabilityModule.auditWorkflowReliability(unsafeMainCancel, 'test.yml');
        assert.strictEqual(pushCancelRes.passed, false);
        assert.ok(pushCancelRes.violations.some((v: ReliabilityViolation) => v.code === 'UNSAFE_PUSH_CANCEL'));

        const pagesYaml = fs.readFileSync(path.join(WORKFLOWS_DIR, 'pages.yml'), 'utf8');
        const unsafePagesCancel = pagesYaml.replace('cancel-in-progress: false', 'cancel-in-progress: true');
        const pagesRes = reliabilityModule.auditWorkflowReliability(unsafePagesCancel, 'pages.yml');
        assert.strictEqual(pagesRes.passed, false);
        assert.ok(pagesRes.violations.some((v: ReliabilityViolation) => v.code === 'UNSAFE_DEPLOY_CANCEL'));
    });

    test('Canceled job: rejects bare always() on result publishers while allowing !cancelled() && (success() || failure())', () => {
        const testWorkflow = fs.readFileSync(path.join(WORKFLOWS_DIR, 'test.yml'), 'utf8');
        const pollutedOnCancel = testWorkflow.replace(
            /!cancelled\(\) &&\r?\n\s*\(success\(\) \|\| failure\(\)\) &&/,
            'always() &&'
        );

        const res = reliabilityModule.auditWorkflowReliability(pollutedOnCancel, 'test.yml');
        assert.strictEqual(res.passed, false);
        assert.ok(
            res.violations.some((v: ReliabilityViolation) => v.code === 'CANCELED_JOB_RESULT_POLLUTION'),
            `Expected CANCELED_JOB_RESULT_POLLUTION, got: ${JSON.stringify(res.violations)}`
        );
    });

    test('Cache miss & stale cache: enforces .vscode-test.js in cache key and rejects fallback restore-keys', () => {
        const e2eWorkflow = fs.readFileSync(path.join(WORKFLOWS_DIR, 'e2e.yml'), 'utf8');

        // Missing .vscode-test.js in cache key
        const staleKeyYaml = e2eWorkflow.replace(
            "hashFiles('package-lock.json', '.vscode-test.js')",
            "hashFiles('package-lock.json')"
        );
        const staleKeyRes = reliabilityModule.auditWorkflowReliability(staleKeyYaml, 'e2e.yml');
        assert.strictEqual(staleKeyRes.passed, false);
        assert.ok(staleKeyRes.violations.some((v: ReliabilityViolation) => v.code === 'STALE_VSCODE_TEST_CACHE'));

        // Adding fallback restore-keys risks stale cache restoration on cache miss
        const withRestoreKeys = e2eWorkflow.replace(
            "              hashFiles('package-lock.json', '.vscode-test.js')\n            }}",
            "              hashFiles('package-lock.json', '.vscode-test.js')\n            }}\n          restore-keys: |\n            ${{ runner.os }}-${{ runner.arch }}-vscode-test-"
        ).replace(
            "              hashFiles('package-lock.json', '.vscode-test.js')\r\n            }}",
            "              hashFiles('package-lock.json', '.vscode-test.js')\r\n            }}\r\n          restore-keys: |\r\n            ${{ runner.os }}-${{ runner.arch }}-vscode-test-"
        );
        const restoreKeysRes = reliabilityModule.auditWorkflowReliability(withRestoreKeys, 'e2e.yml');
        assert.strictEqual(restoreKeysRes.passed, false);
        assert.ok(restoreKeysRes.violations.some((v: ReliabilityViolation) => v.code === 'STALE_CACHE_RESTORE_KEYS'));
    });

    test('Stale artifacts, failure propagation & failure paths: rejects untraceable artifacts, suppressed failures, and malformed YAML cleanly', () => {
        const releaseWorkflow = fs.readFileSync(path.join(WORKFLOWS_DIR, 'release.yml'), 'utf8');

        // 1. Static non-traceable artifact name and mismatched download name
        const untraceableRelease = releaseWorkflow.replace(
            'name: release-candidate-${{ github.sha }}',
            'name: release-candidate'
        );
        const artRes = reliabilityModule.auditWorkflowReliability(untraceableRelease, 'release.yml');
        assert.strictEqual(artRes.passed, false);
        assert.ok(artRes.violations.some((v: ReliabilityViolation) => v.code === 'NON_TRACEABLE_RELEASE_ARTIFACT'));
        assert.ok(artRes.violations.some((v: ReliabilityViolation) => v.code === 'MISMATCHED_RELEASE_ARTIFACT_NAME'));

        // 2. Matrix fail-fast: true and continue-on-error: true
        const testWorkflow = fs.readFileSync(path.join(WORKFLOWS_DIR, 'test.yml'), 'utf8');
        const brokenMatrix = testWorkflow
            .replace('fail-fast: false', 'fail-fast: true')
            .replace('run: npm test', 'continue-on-error: true\n        run: npm test || true');
        const matrixRes = reliabilityModule.auditWorkflowReliability(brokenMatrix, 'test.yml');
        assert.strictEqual(matrixRes.passed, false);
        assert.ok(matrixRes.violations.some((v: ReliabilityViolation) => v.code === 'MATRIX_FAIL_FAST_ENABLED'));
        assert.ok(matrixRes.violations.some((v: ReliabilityViolation) => v.code === 'SUPPRESSED_STEP_FAILURE'));
        assert.ok(matrixRes.violations.some((v: ReliabilityViolation) => v.code === 'IGNORED_STEP_FAILURE'));

        // 3. Nondeterministic npm install & unpinned pip install
        const docsWorkflow = fs.readFileSync(path.join(WORKFLOWS_DIR, 'docs.yml'), 'utf8');
        const unpinnedDocs = docsWorkflow.replace('pip install mkdocs-material==9.5.17', 'pip install mkdocs-material');
        const docsRes = reliabilityModule.auditWorkflowReliability(unpinnedDocs, 'docs.yml');
        assert.strictEqual(docsRes.passed, false);
        assert.ok(docsRes.violations.some((v: ReliabilityViolation) => v.code === 'UNPINNED_PIP_INSTALL'));

        // 4. Failure paths: malformed YAML and missing workflow directory leave zero side effects
        const badYamlRes = reliabilityModule.auditWorkflowReliability('jobs:\n  test: [unclosed', 'broken.yml');
        assert.strictEqual(badYamlRes.passed, false);
        assert.ok(badYamlRes.violations.some((v: ReliabilityViolation) => v.code === 'YAML_PARSE_ERROR'));

        const emptyRepoDir = makeTempDir('gpt-ci-reliability-empty-');
        const cliMissing = runReliabilityCli(['--root', emptyRepoDir]);
        assert.strictEqual(cliMissing.status, 1);
        assert.match(cliMissing.stderr, /\[MISSING_WORKFLOWS_DIR\]/);
        assert.deepStrictEqual(fs.readdirSync(emptyRepoDir), [], 'Failed audit must not create files');
    });

    test('Pages deployment: splits unprivileged build and privileged deploy jobs to avoid artifact propagation races', () => {
        const pagesYaml = fs.readFileSync(path.join(WORKFLOWS_DIR, 'pages.yml'), 'utf8');
        const parsed = reliabilityModule.auditWorkflowReliability(pagesYaml, 'pages.yml');
        assert.strictEqual(parsed.passed, true, `pages.yml reliability violations: ${JSON.stringify(parsed.violations)}`);

        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const yaml = require('js-yaml');
        const doc = yaml.load(pagesYaml) as {
            jobs?: Record<string, {
                needs?: string | string[];
                permissions?: Record<string, string>;
                steps?: Array<{ uses?: string; run?: string }>;
            }>;
        };

        assert.ok(doc.jobs?.build, 'pages.yml must define a dedicated build job');
        assert.ok(doc.jobs?.deploy, 'pages.yml must define a dedicated deploy job');

        const deployNeeds = Array.isArray(doc.jobs.deploy.needs)
            ? doc.jobs.deploy.needs
            : [doc.jobs.deploy.needs];
        assert.ok(deployNeeds.includes('build'), 'pages.yml deploy job must declare needs: build');

        // Build job must remain strictly read-only and perform upload-pages-artifact
        assert.strictEqual(doc.jobs.build.permissions?.contents, 'read');
        assert.strictEqual(doc.jobs.build.permissions?.pages, undefined, 'build job must not request pages: write');
        assert.strictEqual(doc.jobs.build.permissions?.['id-token'], undefined, 'build job must not request id-token: write');
        assert.ok(
            (doc.jobs.build.steps || []).some((s) => typeof s.uses === 'string' && s.uses.startsWith('actions/upload-pages-artifact@')),
            'build job must upload the Pages artifact'
        );
        assert.ok(
            !(doc.jobs.build.steps || []).some((s) => typeof s.uses === 'string' && s.uses.startsWith('actions/deploy-pages@')),
            'build job must not run actions/deploy-pages in the same job as upload-pages-artifact'
        );

        // Deploy job isolates pages: write + id-token: write and runs deploy-pages without pip/build commands
        assert.strictEqual(doc.jobs.deploy.permissions?.pages, 'write');
        assert.strictEqual(doc.jobs.deploy.permissions?.['id-token'], 'write');
        assert.ok(
            (doc.jobs.deploy.steps || []).some((s) => typeof s.uses === 'string' && s.uses.startsWith('actions/deploy-pages@')),
            'deploy job must execute actions/deploy-pages'
        );
        assert.ok(
            !(doc.jobs.deploy.steps || []).some((s) => typeof s.run === 'string' && /\bpip\s+install\b/i.test(s.run)),
            'privileged deploy job must not execute pip install'
        );
    });

    test('Pages deployment: skips dry-run Create Release executions via read-only check-trigger gate synced with release.yml', () => {
        const pagesYaml = fs.readFileSync(path.join(WORKFLOWS_DIR, 'pages.yml'), 'utf8');
        const releaseYaml = fs.readFileSync(path.join(WORKFLOWS_DIR, 'release.yml'), 'utf8');

        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const yaml = require('js-yaml');
        const pagesDoc = yaml.load(pagesYaml) as {
            jobs?: Record<string, {
                needs?: string | string[];
                if?: string;
                permissions?: Record<string, string>;
                outputs?: Record<string, string>;
                steps?: Array<{ name?: string; run?: string; env?: Record<string, string> }>;
            }>;
        };
        const releaseDoc = yaml.load(releaseYaml) as {
            jobs?: Record<string, { steps?: Array<{ name?: string }> }>;
        };

        const gateJob = pagesDoc.jobs?.['check-trigger'];
        const buildJob = pagesDoc.jobs?.build;
        const deployJob = pagesDoc.jobs?.deploy;
        assert.ok(gateJob, 'pages.yml must define a check-trigger gate job');
        assert.ok(buildJob, 'pages.yml must define a build job');
        assert.ok(deployJob, 'pages.yml must define a deploy job');

        // Gate job stays strictly read-only and exports should_deploy
        assert.strictEqual(gateJob.permissions?.contents, 'read');
        assert.strictEqual(gateJob.permissions?.actions, 'read');
        assert.strictEqual(gateJob.permissions?.pages, undefined, 'check-trigger must not hold pages: write');
        assert.strictEqual(gateJob.permissions?.['id-token'], undefined, 'check-trigger must not hold id-token: write');
        assert.ok(gateJob.outputs?.should_deploy, 'check-trigger must expose should_deploy output');

        // Gate checks the exact live release step name that exists in release.yml
        const expectedStepName = '🚀 Ensure GitHub Release';
        const releaseHasStep = Object.values(releaseDoc.jobs || {}).some((j) =>
            (j.steps || []).some((s) => s.name === expectedStepName)
        );
        assert.strictEqual(releaseHasStep, true, `release.yml must retain step '${expectedStepName}'`);
        assert.ok(
            (gateJob.steps || []).some((s) => typeof s.run === 'string' && s.run.includes(expectedStepName)),
            `check-trigger must inspect '${expectedStepName}' conclusion to distinguish live vs dry_run runs`
        );

        // Downstream build and deploy jobs both depend on check-trigger and check should_deploy == 'true'
        const buildNeeds = Array.isArray(buildJob.needs) ? buildJob.needs : [buildJob.needs];
        assert.ok(buildNeeds.includes('check-trigger'), 'build job must declare needs: check-trigger');
        assert.ok(
            typeof buildJob.if === 'string' && buildJob.if.includes("needs.check-trigger.outputs.should_deploy == 'true'"),
            'build job must gate execution on check-trigger should_deploy output'
        );

        const deployNeeds = Array.isArray(deployJob.needs) ? deployJob.needs : [deployJob.needs];
        assert.ok(deployNeeds.includes('check-trigger'), 'deploy job must declare needs: check-trigger');
        assert.ok(deployNeeds.includes('build'), 'deploy job must declare needs: build');
        assert.ok(
            typeof deployJob.if === 'string' && deployJob.if.includes("needs.check-trigger.outputs.should_deploy == 'true'"),
            'deploy job must gate execution on check-trigger should_deploy output'
        );
    });

    test('Composite actions audit & workflow hardening: scans setup-build, rejects unsafe composite steps, and verifies CLI/lint/release gates', () => {
        const fullAudit = reliabilityModule.auditAllWorkflowsReliability(REPO_ROOT);
        assert.strictEqual(fullAudit.passed, true);
        assert.ok(fullAudit.compositeActionsScanned >= 1, 'Expected .github/actions/setup-build/action.yml to be audited');

        // Composite action negative checks: npm install, || true, and unpinned action ref
        const badAction = [
            'name: Bad Composite',
            'runs:',
            '  using: composite',
            '  steps:',
            '    - uses: actions/setup-node@v7',
            '    - shell: bash',
            '      run: npm install || true'
        ].join('\n');
        const badRes = reliabilityModule.auditCompositeActionReliability(badAction, '.github/actions/bad/action.yml');
        assert.strictEqual(badRes.passed, false);
        assert.ok(badRes.violations.some((v: ReliabilityViolation) => v.code === 'UNPINNED_ACTION_REF'));
        assert.ok(badRes.violations.some((v: ReliabilityViolation) => v.code === 'NONDETERMINISTIC_NPM_INSTALL'));
        assert.ok(badRes.violations.some((v: ReliabilityViolation) => v.code === 'SWALLOWED_STEP_FAILURE'));

        // Verify test.yml smoke-tests the publishable dist-cli/cli.js package
        const testYaml = fs.readFileSync(path.join(WORKFLOWS_DIR, 'test.yml'), 'utf8');
        assert.ok(testYaml.includes('node dist-cli/cli.js --version'), 'test.yml must smoke-test dist-cli/cli.js');
        assert.ok(testYaml.includes('node dist-cli/cli.js analyze --format sarif'), 'test.yml must run SARIF smoke check on dist-cli/cli.js');

        // Verify lint.yml enforces release-notes, media, marketplace, and recovery gates on PRs
        const lintYaml = fs.readFileSync(path.join(WORKFLOWS_DIR, 'lint.yml'), 'utf8');
        for (const cmd of ['npm run check:release-notes', 'npm run check:media', 'npm run check:marketplace', 'npm run check:recovery']) {
            assert.ok(lintYaml.includes(cmd), `lint.yml must run '${cmd}'`);
        }

        // Verify release.yml multi-OS matrix.include enforces fail-fast: false and exact matrix artifact matching
        const releaseYaml = fs.readFileSync(path.join(WORKFLOWS_DIR, 'release.yml'), 'utf8');
        const badReleaseMatrix = releaseYaml
            .replace('fail-fast: false', 'fail-fast: true')
            .replace(
                'name: python-bdd-matrix-windows-latest-current-${{ github.sha }}',
                'name: python-bdd-matrix-macos-latest-current-${{ github.sha }}'
            );
        const badMatrixRes = reliabilityModule.auditWorkflowReliability(badReleaseMatrix, 'release.yml');
        assert.strictEqual(badMatrixRes.passed, false);
        assert.ok(
            badMatrixRes.violations.some((v: ReliabilityViolation) => v.code === 'MATRIX_FAIL_FAST_ENABLED' && v.job === 'python-bdd-matrix'),
            `Expected MATRIX_FAIL_FAST_ENABLED on python-bdd-matrix, got: ${JSON.stringify(badMatrixRes.violations)}`
        );
        assert.ok(
            badMatrixRes.violations.some((v: ReliabilityViolation) => v.code === 'MISMATCHED_RELEASE_ARTIFACT_NAME'),
            `Expected MISMATCHED_RELEASE_ARTIFACT_NAME, got: ${JSON.stringify(badMatrixRes.violations)}`
        );
    });
});
