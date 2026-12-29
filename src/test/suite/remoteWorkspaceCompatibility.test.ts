import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as sinon from 'sinon';
import {
    InvalidExecutionExecutableError,
    activeExecutions,
    classifySpawnError,
    clearAllExecutionReservations,
    debugBehave,
    resolveBehaveExecutionDetails,
    runBehave,
    runBehaveForTestRun
} from '../../execution';
import { ConfigurationService } from '../../configuration';
import { BEHAVE_CAPABILITIES, BehaveEventNormalizer } from '../../executionInspector/behaveAdapter';
import { ExecutionResultStore } from '../../executionInspector/store';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { DiagnosticEngine } from '../../diagnostics';
import {
    getRemoteEnvironmentLabel,
    isCrossPlatformPathMismatch,
    isRemoteAuthorityUri,
    isVirtualWorkspaceUri,
    resolvePathUnderWorkspaceUri,
    resolveRelativeExecutionTargetPath,
    validateExecutionWorkspaceHost
} from '../../utils/remoteEnvironment';
import { getUriBaseName, isFeatureResourceUri } from '../../utils/sourceNavigation';
import { ResourceIdentity } from '../../utils/resourceIdentity';
import { normalizePytestBddCollectionPayload } from '../../frameworks/pytestBddCollection';
import { PytestBddEventNormalizer } from '../../executionInspector/pytestBddReporter';
import { probePytestBddRuntimeReadiness } from '../../frameworks/pytestBddReadiness';
import { SuppressionEngine } from '../../suppressions';

suite('Remote Workspace Compatibility Test Suite', () => {
    let sandbox: sinon.SinonSandbox;

    setup(() => {
        sandbox = sinon.createSandbox();
        clearAllExecutionReservations();
    });

    teardown(() => {
        sandbox.restore();
        clearAllExecutionReservations();
    });

    test('Manifest declares workspace extensionKind and explicit virtual/untrusted workspace capabilities', () => {
        const pkgPath = path.resolve(__dirname, '../../../package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

        assert.deepStrictEqual(
            pkg.extensionKind,
            ['workspace'],
            'extensionKind must be ["workspace"] so execution runs on the remote host (WSL/SSH/Dev Containers/Codespaces)'
        );
        assert.strictEqual(
            pkg.capabilities?.virtualWorkspaces?.supported,
            'limited',
            'package.json must explicitly declare limited virtualWorkspaces support'
        );
        assert.ok(
            typeof pkg.capabilities?.virtualWorkspaces?.description === 'string' &&
            pkg.capabilities.virtualWorkspaces.description.length > 20,
            'virtualWorkspaces capability should include a clear user-facing description'
        );
        assert.strictEqual(
            pkg.capabilities?.untrustedWorkspaces?.supported,
            'limited',
            'package.json must explicitly declare limited untrustedWorkspaces support'
        );
        assert.strictEqual(
            pkg.browser,
            undefined,
            'Extension must not claim a browser entry point while Node process execution is required'
        );
    });

    test('Normal success case: remote authority and spaces are preserved across execution resolution, BehaveEventNormalizer, and Inspector stack links', async () => {
        const remoteRootA = vscode.Uri.parse('vscode-remote://ssh-remote+prod-box/srv/my%20bdd%20project');
        const remoteRootB = vscode.Uri.parse('vscode-remote://ssh-remote+staging-box/srv/my%20bdd%20project');
        const remoteFeatureA = vscode.Uri.parse(
            'vscode-remote://ssh-remote+prod-box/srv/my%20bdd%20project/features/user%20auth/login%20flow.feature'
        );
        const remoteFeatureB = vscode.Uri.parse(
            'vscode-remote://ssh-remote+staging-box/srv/my%20bdd%20project/features/user%20auth/login%20flow.feature'
        );

        assert.strictEqual(isRemoteAuthorityUri(remoteFeatureA), true);
        assert.strictEqual(isVirtualWorkspaceUri(remoteFeatureA), false);
        assert.strictEqual(getRemoteEnvironmentLabel(remoteFeatureA, undefined), 'ssh-remote');
        assert.strictEqual(isFeatureResourceUri(remoteFeatureA), true);
        assert.strictEqual(getUriBaseName(remoteFeatureA), 'login flow.feature');

        // Distinct remote authorities with identical POSIX paths must never collide
        assert.strictEqual(
            ResourceIdentity.areEqual(remoteFeatureA, remoteFeatureB),
            false,
            'Same POSIX path on different SSH authorities must remain distinct'
        );
        assert.strictEqual(ResourceIdentity.isUriUnderRoot(remoteFeatureA, remoteRootA), true);
        assert.strictEqual(ResourceIdentity.isUriUnderRoot(remoteFeatureA, remoteRootB), false);

        const folderA: vscode.WorkspaceFolder = { uri: remoteRootA, name: 'prod-box', index: 0 };
        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').callsFake((uri: vscode.Uri) =>
            ResourceIdentity.isUriUnderRoot(uri, remoteRootA) ? folderA : undefined
        );

        // Relative execution target path preserves spaces cleanly without %20 or Windows backslashes
        assert.strictEqual(
            resolveRelativeExecutionTargetPath(remoteFeatureA, folderA),
            './features/user auth/login flow.feature'
        );

        const configService = {
            getConfiguration: () => ({
                behave: {
                    localExecutable: '/opt/my venv/bin/python',
                    execution: { executable: 'behave', arguments: [] },
                    additionalArguments: ['--tags=@smoke']
                }
            })
        } as unknown as ConfigurationService;

        const details = await resolveBehaveExecutionDetails(remoteFeatureA, 14, configService);
        assert.ok(details, 'Remote execution details should resolve without false local fs ENOENT probes');
        assert.strictEqual(details!.executable, '/opt/my venv/bin/python');
        assert.strictEqual(details!.source, 'localExecutable');
        assert.deepStrictEqual(details!.args, [
            '-m',
            'behave',
            '--tags=@smoke',
            './features/user auth/login flow.feature:14'
        ]);

        // BehaveEventNormalizer preserves remote authority & spaces on feature + error locations
        const normalizer = new BehaveEventNormalizer('run-remote-1', remoteRootA);
        const scenarioKey = `${ResourceIdentity.getCanonicalUriString(remoteFeatureA)}:14`;
        const resolveScenario = () => ({
            id: scenarioKey,
            scenarioId: scenarioKey,
            scenarioName: 'User logs in remotely',
            featureId: ResourceIdentity.getCanonicalUriString(remoteFeatureA),
            featureName: 'Login Flow',
            featureUri: remoteFeatureA.toString(),
            line: 14,
            isOutlineExample: false
        });

        normalizer.normalize({
            event: 'feature',
            data: { name: 'Login Flow', filename: 'features/user auth/login flow.feature' }
        }, resolveScenario);
        const startEvents = normalizer.normalize({
            event: 'scenario',
            data: { name: 'User logs in remotely', line: 14 }
        }, resolveScenario);
        const stepEvents = normalizer.normalize({
            event: 'step',
            data: {
                name: 'the user signs in',
                keyword: 'When',
                line: 15,
                status: 'failed',
                duration: 0.25,
                impl_file: 'features/steps/auth steps.py',
                impl_line: 42,
                error_message: 'Traceback (most recent call last):\n  File "features/steps/auth steps.py", line 42, in step_impl\nAssertionError: remote boom'
            }
        }, resolveScenario);

        const store = new ExecutionResultStore();
        store.applyEvent({
            type: 'run_started',
            runId: 'run-remote-1',
            name: 'Remote Run',
            framework: 'Behave',
            mode: 'run',
            workspaceId: remoteRootA.toString(),
            workspaceName: 'prod-box',
            capabilities: BEHAVE_CAPABILITIES,
            timestamp: Date.now(),
            totalSelected: 1
        });
        for (const ev of [...startEvents, ...stepEvents]) {
            store.applyEvent(ev);
        }
        store.applyEvent({
            type: 'run_finished',
            runId: 'run-remote-1',
            status: 'failed',
            timestamp: Date.now()
        });

        const snapshot = buildInspectorSnapshot(store);
        const step = snapshot.selectedRun?.scenarios[0]?.steps[0];
        assert.ok(step, 'Normalized remote step should be present in Inspector snapshot');
        assert.strictEqual(
            step!.location?.uri,
            remoteFeatureA.toString(),
            'Step location URI must preserve vscode-remote:// authority and spaces'
        );
        const expectedStepPyUri = vscode.Uri.parse(
            'vscode-remote://ssh-remote+prod-box/srv/my%20bdd%20project/features/steps/auth%20steps.py'
        );
        assert.strictEqual(step!.location?.displayPath, 'login flow.feature');
        assert.strictEqual(
            step!.implementationLocation?.uri,
            expectedStepPyUri.toString(),
            'Step implementationLocation URI must preserve remote scheme, authority, and spaces'
        );

        const stackLink = step!.error?.stackLinks?.[0];
        assert.ok(stackLink, 'Stack link should be extracted for remote Python step file with spaces');
        assert.strictEqual(
            stackLink!.uri,
            expectedStepPyUri.toString(),
            'Stack link URI must preserve remote scheme, authority, and percent-encoded spaces'
        );
        const parsedStackUri = vscode.Uri.parse(stackLink!.uri);
        assert.strictEqual(parsedStackUri.scheme, 'vscode-remote');
        assert.strictEqual(parsedStackUri.authority, 'ssh-remote+prod-box');
        assert.strictEqual(parsedStackUri.path, '/srv/my bdd project/features/steps/auth steps.py');
        assert.strictEqual(stackLink!.line, 42);

        // Also verify absolute POSIX path resolution under remote authority
        const expectedSharedLibUri = vscode.Uri.parse(
            'vscode-remote://ssh-remote+prod-box/srv/shared%20lib/helpers.py'
        );
        assert.strictEqual(
            resolvePathUnderWorkspaceUri('/srv/shared lib/helpers.py', remoteRootA),
            expectedSharedLibUri.toString()
        );
    });

    test('Failure path: unavailable remote interpreter and cross-OS path mismatch fail cleanly with actionable diagnostics and zero stranded reservations', async () => {
        const wslRoot = vscode.Uri.parse('vscode-remote://wsl+Ubuntu-24.04/home/dev/my%20project');
        const wslFeature = vscode.Uri.parse('vscode-remote://wsl+Ubuntu-24.04/home/dev/my%20project/features/login.feature');
        const wslFolder: vscode.WorkspaceFolder = { uri: wslRoot, name: 'wsl-project', index: 0 };

        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').callsFake((uri: vscode.Uri) =>
            ResourceIdentity.isUriUnderRoot(uri, wslRoot) ? wslFolder : undefined
        );

        assert.strictEqual(
            isCrossPlatformPathMismatch('C:\\Users\\dev\\.venv\\Scripts\\python.exe', wslFeature, 'win32', undefined),
            true,
            'Windows drive path targeting POSIX vscode-remote URI must be flagged as a cross-OS mismatch'
        );
        assert.strictEqual(
            isCrossPlatformPathMismatch('/home/dev/.venv/bin/python', wslFeature, 'linux', 'wsl'),
            false,
            'Valid POSIX path inside WSL must not be flagged'
        );

        const badConfigService = {
            getConfiguration: () => ({
                behave: {
                    localExecutable: 'C:\\Users\\dev\\.venv\\Scripts\\python.exe',
                    execution: { executable: 'behave', arguments: [] },
                    additionalArguments: []
                }
            })
        } as unknown as ConfigurationService;

        await assert.rejects(
            () => resolveBehaveExecutionDetails(wslFeature, 5, badConfigService),
            (err: unknown) =>
                err instanceof InvalidExecutionExecutableError &&
                /Windows drive path/i.test(err.message) &&
                /wsl/i.test(err.message),
            'Mismatched Windows interpreter on remote WSL URI must throw InvalidExecutionExecutableError with remote guidance'
        );

        const diagnostics: Array<{ kind: string; code?: string; message: string }> = [];
        const outputChunks: string[] = [];
        const cts = new vscode.CancellationTokenSource();
        try {
            const exitCode = await runBehaveForTestRun(
                wslFeature,
                5,
                badConfigService,
                (chunk) => outputChunks.push(chunk),
                cts.token,
                undefined,
                undefined,
                (diag) => diagnostics.push(diag)
            );
            assert.strictEqual(exitCode, null, 'Unavailable remote interpreter must abort before spawning');
            assert.strictEqual(diagnostics.length, 1, 'Structured missing_executable diagnostic must be emitted');
            assert.strictEqual(diagnostics[0].kind, 'missing_executable');
            assert.strictEqual(diagnostics[0].code, 'ENOENT');
            assert.match(diagnostics[0].message, /remote wsl host/i);
            assert.match(outputChunks.join(''), /Failed to resolve Python\/Behave execution details/i);
            assert.strictEqual(activeExecutions.size, 0, 'No execution reservation may remain stranded after interpreter failure');
        } finally {
            cts.dispose();
        }

        // Verify ENOENT spawn error inside a remote Extension Host appends remote guidance
        const enoent = Object.assign(new Error('spawn /opt/missing/bin/python ENOENT'), { code: 'ENOENT' });
        const spawnDiag = classifySpawnError(enoent, '/opt/missing/bin/python', 'ssh-remote');
        assert.strictEqual(spawnDiag.kind, 'missing_executable');
        assert.match(spawnDiag.message, /remote "ssh-remote" workspaces/i);
    });

    test('Failure path: virtual workspaces (vscode-vfs://) block execution cleanly without spawning and surface clear diagnostics', async () => {
        const vfsRoot = vscode.Uri.parse('vscode-vfs://github/carlos-camara/sample-repo');
        const vfsFeature = vscode.Uri.parse('vscode-vfs://github/carlos-camara/sample-repo/features/checkout.feature');
        const vfsFolder: vscode.WorkspaceFolder = { uri: vfsRoot, name: 'sample-repo', index: 0 };

        assert.strictEqual(isVirtualWorkspaceUri(vfsRoot), true);
        assert.strictEqual(isVirtualWorkspaceUri(vfsFeature), true);
        assert.strictEqual(getRemoteEnvironmentLabel(vfsRoot, undefined), 'virtual (vscode-vfs)');
        const hostCheck = validateExecutionWorkspaceHost(vfsFolder, vfsFeature);
        assert.strictEqual(hostCheck.supported, false);

        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').returns(vfsFolder);
        sandbox.stub(vscode.workspace, 'workspaceFolders').value([vfsFolder]);
        const showErrorStub = sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);

        const configService = {
            getConfiguration: () => ({
                behave: {
                    stepGlobs: ['**/steps/**/*.py'],
                    ignoreGlobs: ['**/.venv/**'],
                    localExecutable: 'C:\\Python311\\python.exe',
                    execution: { executable: 'behave', arguments: [] },
                    additionalArguments: []
                }
            })
        } as unknown as ConfigurationService;

        await runBehave(vfsFeature, undefined, configService);
        assert.strictEqual(showErrorStub.callCount, 1, 'runBehave must show an actionable error on virtual workspaces');
        assert.match(String(showErrorStub.firstCall.args[0]), /virtual workspaces \(vscode-vfs:\/\/\)/i);
        assert.strictEqual(activeExecutions.size, 0, 'runBehave must not leave any active reservation');

        const debugStarted = await debugBehave(vfsFeature, 3, configService);
        assert.strictEqual(debugStarted, false, 'debugBehave must decline virtual workspaces cleanly');
        assert.strictEqual(activeExecutions.size, 0, 'debugBehave must not leave any active reservation');

        const diagnostics: Array<{ kind: string; code?: string; message: string }> = [];
        const outputChunks: string[] = [];
        const cts = new vscode.CancellationTokenSource();
        try {
            const exitCode = await runBehaveForTestRun(
                vfsFeature,
                3,
                configService,
                (chunk) => outputChunks.push(chunk),
                cts.token,
                undefined,
                undefined,
                (diag) => diagnostics.push(diag)
            );
            assert.strictEqual(exitCode, null);
            assert.strictEqual(diagnostics.length, 1);
            assert.strictEqual(diagnostics[0].code, 'ERR_UNSUPPORTED_WORKSPACE_HOST');
            assert.match(outputChunks.join(''), /virtual workspaces/i);
            assert.strictEqual(activeExecutions.size, 0, 'runBehaveForTestRun must not leave any active reservation');
        } finally {
            cts.dispose();
        }

        // DiagnosticEngine reports remote/virtual context and emits actionable warnings
        const engine = new DiagnosticEngine();
        const report = await engine.collectDiagnostics(undefined, undefined, configService);
        assert.strictEqual(report.remoteEnvironment, 'virtual (vscode-vfs)');
        assert.deepStrictEqual(report.workspaceSchemes, ['vscode-vfs']);
        assert.ok(
            report.warnings.some(w => /Virtual workspace detected/i.test(w)),
            'DiagnosticReport should warn when workspace is virtual'
        );
        const markdown = engine.generateReportMarkdown(report);
        assert.match(markdown, /Remote Context\s*:\s*virtual \(vscode-vfs\) \[vscode-vfs\]/);
    });

    test('resolveRelativeExecutionTargetPath computes relative POSIX path for unregistered local file folders without prepending ./ to absolute paths', () => {
        const tempRoot = path.join(path.resolve('/'), 'tmp-unregistered-ws', 'behave_project');
        const tempFeature = path.join(tempRoot, 'features', 'core_parity.feature');
        const folder: vscode.WorkspaceFolder = {
            uri: vscode.Uri.file(tempRoot),
            name: 'behave_project',
            index: 0
        };
        const featureUri = vscode.Uri.file(tempFeature);

        // Even if vscode.workspace.asRelativePath returns an absolute path for an unregistered folder,
        // resolveRelativeExecutionTargetPath must compute the exact relative path under workspaceFolder.
        sandbox.stub(vscode.workspace, 'asRelativePath').returns(featureUri.fsPath);
        assert.strictEqual(
            resolveRelativeExecutionTargetPath(featureUri, folder),
            './features/core_parity.feature'
        );

        // For a file outside workspaceFolder, never prepend './' to an absolute path
        const outsideUri = vscode.Uri.file(path.join(path.resolve('/'), 'other-place', 'other.feature'));
        assert.strictEqual(
            resolveRelativeExecutionTargetPath(outsideUri, folder),
            outsideUri.fsPath
        );
    });

    test('pytest-bdd collection, reporter, readiness, config rootDir, and SuppressionEngine preserve remote authorities and non-file workspace boundaries', async () => {
        const remoteRootUri = vscode.Uri.parse('vscode-remote://ssh-remote+prod-box/srv/my%20app');
        const remoteRootCanonical = ResourceIdentity.getCanonicalUriString(remoteRootUri);

        // 1. normalizePytestBddCollectionPayload preserves vscode-remote:// authority & spaces
        const norm = normalizePytestBddCollectionPayload(
            {
                schemaVersion: 1,
                bddItems: [
                    {
                        nodeid: 'tests/test_auth.py::test_login',
                        modulePath: '/srv/my app/tests/test_auth.py',
                        moduleRelPath: 'tests/test_auth.py',
                        functionName: 'test_login',
                        functionLine: 5,
                        featurePath: '/srv/my app/features/login flow.feature',
                        featureRelPath: 'features/login flow.feature',
                        featureName: 'Auth',
                        scenarioName: 'Login',
                        scenarioLine: 2,
                        tags: ['smoke']
                    }
                ],
                ordinaryItems: [],
                collectionErrors: []
            },
            {
                projectRootPath: '/srv/my app',
                projectRootCanonicalUri: remoteRootCanonical
            }
        );
        assert.strictEqual(norm.ok, true);
        if (norm.ok) {
            assert.strictEqual(norm.report.items.length, 1);
            const parsedFeatureUri = vscode.Uri.parse(norm.report.items[0].featureCanonicalUri ?? '');
            assert.strictEqual(parsedFeatureUri.scheme, 'vscode-remote', 'Collection feature URI must preserve vscode-remote scheme');
            assert.strictEqual(parsedFeatureUri.authority, 'ssh-remote+prod-box', 'Collection feature URI must preserve remote authority');
            assert.strictEqual(parsedFeatureUri.path, '/srv/my app/features/login flow.feature');

            const parsedModuleUri = vscode.Uri.parse(norm.report.items[0].moduleCanonicalUri ?? '');
            assert.strictEqual(parsedModuleUri.scheme, 'vscode-remote', 'Collection module URI must preserve vscode-remote scheme');
            assert.strictEqual(parsedModuleUri.authority, 'ssh-remote+prod-box', 'Collection module URI must preserve remote authority');
            assert.strictEqual(parsedModuleUri.path, '/srv/my app/tests/test_auth.py');
        }

        // 2. PytestBddEventNormalizer preserves vscode-remote:// authority on feature & step implementation URIs
        const normalizer = new PytestBddEventNormalizer({
            runId: 'remote-pytest-run',
            workspaceRootUri: remoteRootUri.toString()
        });
        const events = normalizer.feedChunk(
            JSON.stringify({
                schemaVersion: 1,
                seq: 1,
                ts: 1000,
                event: 'bdd_scenario_start',
                data: {
                    nodeid: 'tests/test_auth.py::test_login',
                    featurePath: '/srv/my app/features/login flow.feature',
                    featureName: 'Auth',
                    scenarioName: 'Login',
                    scenarioLine: 2
                }
            }) + '\n'
        );
        const stepEndEvents = normalizer.feedChunk(
            JSON.stringify({
                schemaVersion: 1,
                seq: 2,
                ts: 1010,
                event: 'bdd_step_end',
                data: {
                    nodeid: 'tests/test_auth.py::test_login',
                    stepIndex: 0,
                    keyword: 'Given',
                    stepText: 'a user',
                    stepLine: 3,
                    status: 'passed',
                    durationSec: 0.01,
                    implFile: '/srv/my app/tests/test_auth.py',
                    implLine: 10,
                    implName: 'step_user'
                }
            }) + '\n'
        );
        const scStarted = events.find(e => e.type === 'scenario_started');
        assert.ok(scStarted && scStarted.type === 'scenario_started');
        const parsedScFeatureUri = vscode.Uri.parse(scStarted.featureUri ?? '');
        assert.strictEqual(parsedScFeatureUri.scheme, 'vscode-remote', 'Reporter scenario featureUri must preserve vscode-remote scheme');
        assert.strictEqual(parsedScFeatureUri.authority, 'ssh-remote+prod-box', 'Reporter scenario featureUri must preserve remote authority');
        assert.strictEqual(parsedScFeatureUri.path, '/srv/my app/features/login flow.feature');

        const stepEnded = stepEndEvents.find(e => e.type === 'step_finished');
        assert.ok(stepEnded && stepEnded.type === 'step_finished');
        const parsedImplUri = vscode.Uri.parse(stepEnded.implementationLocation?.uri ?? '');
        assert.strictEqual(parsedImplUri.scheme, 'vscode-remote', 'Reporter step implementationLocation must preserve vscode-remote scheme');
        assert.strictEqual(parsedImplUri.authority, 'ssh-remote+prod-box', 'Reporter step implementationLocation must preserve remote authority');
        assert.strictEqual(parsedImplUri.path, '/srv/my app/tests/test_auth.py');

        // 3. ConfigurationService.getEffectivePytestConfig preserves remote rootPath on vscode-remote://
        const remoteFolder: vscode.WorkspaceFolder = { uri: remoteRootUri, name: 'my app', index: 0 };
        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').returns(remoteFolder);
        const noopDiag = {
            name: 'remote-cfg-test',
            set: () => undefined,
            delete: () => undefined,
            clear: () => undefined,
            forEach: () => undefined,
            get: () => [],
            has: () => false,
            dispose: () => undefined
        } as unknown as vscode.DiagnosticCollection;
        const cfgSvc = new ConfigurationService(noopDiag, { async load() { return null; } });
        const effPytest = cfgSvc.getEffectivePytestConfig(remoteRootUri);
        assert.ok(effPytest.resolvedRootDir, 'getEffectivePytestConfig must resolve rootDir on vscode-remote:// workspaces');

        // 4. probePytestBddRuntimeReadiness blocks virtual workspaceFolder even when targetUri is local-like
        const vfsFolder: vscode.WorkspaceFolder = {
            uri: vscode.Uri.parse('vscode-vfs://github/org/repo'),
            name: 'repo',
            index: 0
        };
        const readiness = await probePytestBddRuntimeReadiness(vscode.Uri.file('/tmp/x.feature'), {
            workspaceFolder: vfsFolder
        });
        assert.strictEqual(readiness.status, 'unavailable_host');
        assert.strictEqual(readiness.reasonCode, 'virtual_workspace');
        assert.strictEqual(readiness.spawnedProcess, false);

        // 5. SuppressionEngine on non-file URI uses vscode.workspace.fs cleanly without throwing on local fs.*
        const vfsSuppressionEngine = new SuppressionEngine(vfsFolder.uri, { deferLoad: true });
        await vfsSuppressionEngine.loadAsync();
        assert.strictEqual(vfsSuppressionEngine.getSuppressedCount(), 0);
    });
});
