import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import { WorkspaceEventBus } from '../../eventBus';
import {
    PytestBddDiscoveryService,
    PytestBddScopeInvalidationEvent,
    checkSymlinkContainment
} from '../../frameworks/pytestBddDiscovery';
import { resolveVsCodeProjectConfig } from '../../projectConfigResolution';
import { ResourceIdentity } from '../../utils/resourceIdentity';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const PYTEST_BDD_FIXTURE_DIR = path.join(REPO_ROOT, 'src', 'test', 'fixtures', 'python-bdd', 'pytest_bdd_project');

function createNoopDiagnostics(): vscode.DiagnosticCollection {
    return {
        name: 'pytest-discovery-test',
        set: () => undefined,
        delete: () => undefined,
        clear: () => undefined,
        forEach: () => undefined,
        get: () => [],
        has: () => false,
        dispose: () => undefined
    } as unknown as vscode.DiagnosticCollection;
}

function tryCreateDirLink(targetDir: string, linkPath: string): boolean {
    try {
        fs.symlinkSync(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
        return true;
    } catch {
        return false;
    }
}

function tryCreateFileLink(targetFile: string, linkPath: string): boolean {
    try {
        fs.symlinkSync(targetFile, linkPath, 'file');
        return true;
    } catch {
        return false;
    }
}

suite('Scoped pytest-bdd Discovery & Incremental Invalidation Test Suite', () => {
    let sandbox: sinon.SinonSandbox;
    let tempRoot: string;

    setup(() => {
        sandbox = sinon.createSandbox();
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-pytest-disc-'));
    });

    teardown(() => {
        sandbox.restore();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('discovers real pytest_bdd_project tests/conftest outside steps/, skips venvs/caches, and reuses index without repeated full scans', async () => {
        const projDir = path.join(tempRoot, 'pytest_bdd_copy');
        fs.cpSync(PYTEST_BDD_FIXTURE_DIR, projDir, { recursive: true });

        // Plant files inside virtual environments and Python cache dirs that must NEVER be discovered
        fs.mkdirSync(path.join(projDir, '.venv', 'lib', 'site-packages', 'pkg'), { recursive: true });
        fs.writeFileSync(path.join(projDir, '.venv', 'lib', 'site-packages', 'pkg', 'conftest.py'), 'import pytest\n', 'utf8');
        fs.mkdirSync(path.join(projDir, 'venv', 'tests'), { recursive: true });
        fs.writeFileSync(path.join(projDir, 'venv', 'tests', 'test_ignored.py'), 'def test_x(): pass\n', 'utf8');
        fs.mkdirSync(path.join(projDir, '__pycache__'), { recursive: true });
        fs.writeFileSync(path.join(projDir, '__pycache__', 'stale.py'), '# cache\n', 'utf8');

        const rootUri = vscode.Uri.file(projDir);
        const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'pytest_bdd_copy', index: 0 };

        sandbox.stub(vscode.workspace, 'workspaceFolders').value([folder]);
        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').callsFake(u =>
            ResourceIdentity.isUriUnderRoot(u, rootUri) ? folder : undefined
        );
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: () => undefined,
            inspect: () => undefined
        } as unknown as vscode.WorkspaceConfiguration);

        const configService = new ConfigurationService(createNoopDiagnostics(), {
            load: async wf => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
        });
        await configService.initialize();

        const discovery = new PytestBddDiscoveryService();
        discovery.configService = configService;

        try {
            const snap1 = await discovery.ensureIndexed(folder, undefined, [folder]);
            assert.strictEqual(snap1.initialized, true);
            assert.strictEqual(snap1.scanCount, 1);

            const featureRel = snap1.features.map(u => path.relative(projDir, u.fsPath).replace(/\\/g, '/'));
            const conftestRel = snap1.conftests.map(u => path.relative(projDir, u.fsPath).replace(/\\/g, '/'));
            const moduleRel = snap1.pythonModules.map(u => path.relative(projDir, u.fsPath).replace(/\\/g, '/'));
            const configRel = snap1.configFiles.map(u => path.relative(projDir, u.fsPath).replace(/\\/g, '/'));

            assert.ok(featureRel.includes('features/core_parity.feature'));
            assert.ok(featureRel.includes('features/nested_scope.feature'));
            assert.ok(conftestRel.includes('conftest.py'));
            assert.ok(conftestRel.includes('tests/nested/conftest.py'));
            assert.ok(moduleRel.includes('tests/test_core_parity.py'), 'Must discover tests outside Behave steps/ folder');
            assert.ok(moduleRel.includes('tests/nested/test_nested_scope.py'));
            assert.ok(configRel.includes('pyproject.toml'));

            // Zero files from .venv / venv / __pycache__
            const allDiscovered = [...featureRel, ...conftestRel, ...moduleRel, ...configRel];
            assert.strictEqual(
                allDiscovered.some(p => p.startsWith('.venv/') || p.startsWith('venv/') || p.startsWith('__pycache__/')),
                false,
                `Ignored venv/cache paths must never be indexed: ${JSON.stringify(allDiscovered)}`
            );

            // Second call reuses the index without repeating a full scan
            const snap2 = await discovery.ensureIndexed(folder, undefined, [folder]);
            assert.strictEqual(snap2.scanCount, 1, 'Subsequent ensureIndexed must reuse cached index');
            assert.strictEqual(snap2.features.length, snap1.features.length);

            // Ancestor conftest chain ordered root -> leaf
            const nestedTestUri = vscode.Uri.file(path.join(projDir, 'tests', 'nested', 'test_nested_scope.py'));
            const visibleNested = discovery
                .getVisibleConftestsForUri(nestedTestUri, [folder])
                .map(u => path.relative(projDir, u.fsPath).replace(/\\/g, '/'));
            assert.deepStrictEqual(visibleNested, ['conftest.py', 'tests/nested/conftest.py']);

            const topTestUri = vscode.Uri.file(path.join(projDir, 'tests', 'test_core_parity.py'));
            const visibleTop = discovery
                .getVisibleConftestsForUri(topTestUri, [folder])
                .map(u => path.relative(projDir, u.fsPath).replace(/\\/g, '/'));
            assert.deepStrictEqual(visibleTop, ['conftest.py']);
        } finally {
            discovery.dispose();
        }
    });

    test('incrementally invalidates dependent bindings and fixture subtrees on conftest rename/delete without full rescan', async () => {
        const projDir = path.join(tempRoot, 'conftest-lifecycle');
        fs.mkdirSync(path.join(projDir, 'features'), { recursive: true });
        fs.mkdirSync(path.join(projDir, 'tests', 'auth'), { recursive: true });
        fs.mkdirSync(path.join(projDir, 'tests', 'billing'), { recursive: true });

        const rootConftest = path.join(projDir, 'conftest.py');
        const authConftest = path.join(projDir, 'tests', 'auth', 'conftest.py');
        const billingConftest = path.join(projDir, 'tests', 'billing', 'conftest.py');
        const authTest = path.join(projDir, 'tests', 'auth', 'test_auth.py');
        const billingTest = path.join(projDir, 'tests', 'billing', 'test_billing.py');
        const authFeature = path.join(projDir, 'features', 'auth.feature');
        const billingFeature = path.join(projDir, 'features', 'billing.feature');

        fs.writeFileSync(rootConftest, 'import pytest\n', 'utf8');
        fs.writeFileSync(authConftest, 'import pytest\n', 'utf8');
        fs.writeFileSync(authTest, 'from pytest_bdd import scenarios\n', 'utf8');
        fs.writeFileSync(billingTest, 'from pytest_bdd import scenarios\n', 'utf8');
        fs.writeFileSync(authFeature, 'Feature: Auth\n', 'utf8');
        fs.writeFileSync(billingFeature, 'Feature: Billing\n', 'utf8');

        const rootUri = vscode.Uri.file(projDir);
        const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'conftest-lifecycle', index: 0 };

        const eventBus = new WorkspaceEventBus();
        const busEvents: string[] = [];
        const busSub = eventBus.onEventType('pytestBddScopeInvalidated', evt => {
            busEvents.push(`${evt.reason}:${evt.scope}`);
        });

        const discovery = new PytestBddDiscoveryService();
        discovery.eventBus = eventBus;
        const invalidations: PytestBddScopeInvalidationEvent[] = [];
        const invSub = discovery.onDidInvalidate(e => invalidations.push(e));

        try {
            const initial = await discovery.ensureIndexed(folder, undefined, [folder]);
            assert.strictEqual(initial.scanCount, 1);

            const authTestUri = vscode.Uri.file(authTest);
            const billingTestUri = vscode.Uri.file(billingTest);
            const authFeatureUri = vscode.Uri.file(authFeature);
            const billingFeatureUri = vscode.Uri.file(billingFeature);
            const authConftestUri = vscode.Uri.file(authConftest);
            const billingConftestUri = vscode.Uri.file(billingConftest);

            // Register binding dependencies: auth.feature <-> test_auth.py, billing.feature <-> test_billing.py
            assert.strictEqual(discovery.registerBindingDependency(authFeatureUri, authTestUri, [folder]), true);
            assert.strictEqual(discovery.registerBindingDependency(billingFeatureUri, billingTestUri, [folder]), true);

            // 1. Rename tests/auth/conftest.py -> tests/billing/conftest.py (no full rescan!)
            fs.renameSync(authConftest, billingConftest);
            const renameEvents = await discovery.handleFilesRenamed(
                [{ oldUri: authConftestUri, newUri: billingConftestUri }],
                [folder]
            );
            assert.strictEqual(renameEvents.length, 1);
            assert.strictEqual(renameEvents[0].reason, 'conftest_renamed');
            assert.strictEqual(renameEvents[0].scope, 'fixture_subtree');
            assert.strictEqual(renameEvents[0].requiresFullRescan, false);
            assert.strictEqual(discovery.getProjectSnapshot(rootUri)!.scanCount, 1, 'Conftest rename must stay incremental');

            // Both source (auth) and destination (billing) fixture subtrees and their bound features are invalidated
            assert.ok(renameEvents[0].invalidatedModuleUris.includes(ResourceIdentity.getCanonicalUriString(authTestUri)));
            assert.ok(renameEvents[0].invalidatedModuleUris.includes(ResourceIdentity.getCanonicalUriString(billingTestUri)));
            assert.ok(renameEvents[0].invalidatedFeatureUris.includes(ResourceIdentity.getCanonicalUriString(authFeatureUri)));
            assert.ok(renameEvents[0].invalidatedFeatureUris.includes(ResourceIdentity.getCanonicalUriString(billingFeatureUri)));

            // Visible conftest chains updated immediately with zero stale entries
            assert.deepStrictEqual(
                discovery.getVisibleConftestsForUri(authTestUri, [folder]).map(u => path.relative(projDir, u.fsPath).replace(/\\/g, '/')),
                ['conftest.py']
            );
            assert.deepStrictEqual(
                discovery.getVisibleConftestsForUri(billingTestUri, [folder]).map(u => path.relative(projDir, u.fsPath).replace(/\\/g, '/')),
                ['conftest.py', 'tests/billing/conftest.py']
            );

            // 2. Delete tests/billing/conftest.py -> invalidates ONLY billing subtree (NOT auth!)
            fs.unlinkSync(billingConftest);
            const deleteEvents = await discovery.handleFilesDeleted([billingConftestUri], [folder]);
            assert.strictEqual(deleteEvents.length, 1);
            assert.strictEqual(deleteEvents[0].reason, 'conftest_deleted');
            assert.strictEqual(deleteEvents[0].scope, 'fixture_subtree');
            assert.strictEqual(deleteEvents[0].requiresFullRescan, false);
            assert.ok(deleteEvents[0].invalidatedModuleUris.includes(ResourceIdentity.getCanonicalUriString(billingTestUri)));
            assert.ok(deleteEvents[0].invalidatedFeatureUris.includes(ResourceIdentity.getCanonicalUriString(billingFeatureUri)));
            assert.strictEqual(
                deleteEvents[0].invalidatedModuleUris.includes(ResourceIdentity.getCanonicalUriString(authTestUri)),
                false,
                'Deleting billing/conftest.py must not invalidate unrelated sibling auth/test_auth.py'
            );
            assert.deepStrictEqual(
                discovery.getVisibleConftestsForUri(billingTestUri, [folder]).map(u => path.relative(projDir, u.fsPath).replace(/\\/g, '/')),
                ['conftest.py']
            );

            assert.deepStrictEqual(busEvents, ['conftest_renamed:fixture_subtree', 'conftest_deleted:fixture_subtree']);
            assert.strictEqual(invalidations.length, 2);
        } finally {
            invSub.dispose();
            busSub.dispose();
            discovery.dispose();
            eventBus.dispose();
        }
    });

    test('refreshes on project config change without reload and cancels stale overlapping scans', async () => {
        const projDir = path.join(tempRoot, 'config-refresh');
        fs.mkdirSync(path.join(projDir, 'features', 'active'), { recursive: true });
        fs.mkdirSync(path.join(projDir, 'features', 'archived'), { recursive: true });
        fs.writeFileSync(path.join(projDir, 'features', 'active', 'login.feature'), 'Feature: Login\n', 'utf8');
        fs.writeFileSync(path.join(projDir, 'features', 'archived', 'old.feature'), 'Feature: Old\n', 'utf8');
        const rcPath = path.join(projDir, '.gherkin-powertoolsrc.json');
        fs.writeFileSync(rcPath, JSON.stringify({ framework: 'pytest-bdd' }), 'utf8');

        const rootUri = vscode.Uri.file(projDir);
        const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'config-refresh', index: 0 };

        sandbox.stub(vscode.workspace, 'workspaceFolders').value([folder]);
        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').callsFake(u =>
            ResourceIdentity.isUriUnderRoot(u, rootUri) ? folder : undefined
        );
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: () => undefined,
            inspect: () => undefined
        } as unknown as vscode.WorkspaceConfiguration);

        const eventBus = new WorkspaceEventBus();
        const configService = new ConfigurationService(createNoopDiagnostics(), {
            load: async wf => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
        });
        configService.setEventBus(eventBus);
        await configService.initialize();

        const discovery = new PytestBddDiscoveryService();
        discovery.configService = configService;
        discovery.eventBus = eventBus;

        try {
            const snapBefore = await discovery.ensureIndexed(folder, undefined, [folder]);
            assert.strictEqual(snapBefore.features.length, 2, 'Default discovery includes both feature files');

            // Update project config to narrow featureRoots -> triggers automatic refresh without reload
            const invalidatedPromise = new Promise<PytestBddScopeInvalidationEvent>(resolve => {
                const sub = discovery.onDidInvalidate(evt => {
                    if (evt.reason === 'config_changed') {
                        sub.dispose();
                        resolve(evt);
                    }
                });
            });

            fs.writeFileSync(
                rcPath,
                JSON.stringify({ framework: 'pytest-bdd', featureRoots: ['features/active'] }),
                'utf8'
            );
            await configService.loadConfiguration(rootUri);
            const cfgEvt = await invalidatedPromise;

            assert.strictEqual(cfgEvt.reason, 'config_changed');
            assert.strictEqual(cfgEvt.scope, 'project');
            const snapAfter = discovery.getProjectSnapshot(rootUri)!;
            assert.strictEqual(snapAfter.features.length, 1, 'Updated featureRoots must drop archived feature immediately');
            assert.ok(snapAfter.features[0].fsPath.endsWith('login.feature'));

            // Overlapping refreshProject cancels stale scan so older scan never overwrites newer generation
            const staleScan = discovery.refreshProject(folder, undefined, [folder]);
            const newerScan = discovery.refreshProject(folder, undefined, [folder]);
            await Promise.all([staleScan, newerScan]);
            const latestSnap = discovery.getProjectSnapshot(rootUri)!;
            assert.ok(latestSnap.cancelledScanCount >= 1, 'Overlapping refresh must cancel stale in-flight scan');
            assert.strictEqual(latestSnap.features.length, 1);
        } finally {
            discovery.dispose();
            eventBus.dispose();
        }
    });

    test('isolates nested roots and sibling roots with zero cross-project contamination and cleans up removed folders', async () => {
        const monorepoDir = path.join(tempRoot, 'monorepo');
        const nestedBillingDir = path.join(monorepoDir, 'services', 'billing');
        const siblingOtherDir = path.join(tempRoot, 'other-service');

        fs.mkdirSync(path.join(monorepoDir, 'tests'), { recursive: true });
        fs.mkdirSync(path.join(nestedBillingDir, 'tests'), { recursive: true });
        fs.mkdirSync(path.join(siblingOtherDir, 'tests'), { recursive: true });

        fs.writeFileSync(path.join(monorepoDir, 'conftest.py'), '# parent\n', 'utf8');
        fs.writeFileSync(path.join(monorepoDir, 'tests', 'test_parent.py'), '# parent test\n', 'utf8');
        fs.writeFileSync(path.join(nestedBillingDir, 'conftest.py'), '# nested billing\n', 'utf8');
        fs.writeFileSync(path.join(nestedBillingDir, 'tests', 'test_billing.py'), '# nested test\n', 'utf8');
        fs.writeFileSync(path.join(siblingOtherDir, 'conftest.py'), '# sibling\n', 'utf8');
        fs.writeFileSync(path.join(siblingOtherDir, 'tests', 'test_other.py'), '# sibling test\n', 'utf8');

        const parentFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(monorepoDir), name: 'monorepo', index: 0 };
        const nestedFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(nestedBillingDir), name: 'billing', index: 1 };
        const siblingFolder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(siblingOtherDir), name: 'other', index: 2 };
        const allFolders = [parentFolder, nestedFolder, siblingFolder];

        const discovery = new PytestBddDiscoveryService();
        try {
            const parentSnap = await discovery.ensureIndexed(parentFolder, undefined, allFolders);
            const nestedSnap = await discovery.ensureIndexed(nestedFolder, undefined, allFolders);
            const siblingSnap = await discovery.ensureIndexed(siblingFolder, undefined, allFolders);

            // Parent root MUST NOT contain files owned by nested billing root
            assert.deepStrictEqual(
                parentSnap.conftests.map(u => path.relative(monorepoDir, u.fsPath).replace(/\\/g, '/')),
                ['conftest.py']
            );
            assert.deepStrictEqual(
                parentSnap.pythonModules.map(u => path.relative(monorepoDir, u.fsPath).replace(/\\/g, '/')),
                ['tests/test_parent.py']
            );

            // Nested root owns ONLY its own files and NEVER inherits parent root's conftest.py
            assert.deepStrictEqual(
                nestedSnap.conftests.map(u => path.relative(nestedBillingDir, u.fsPath).replace(/\\/g, '/')),
                ['conftest.py']
            );
            const nestedTestUri = vscode.Uri.file(path.join(nestedBillingDir, 'tests', 'test_billing.py'));
            assert.deepStrictEqual(
                discovery.getVisibleConftestsForUri(nestedTestUri, allFolders).map(u => ResourceIdentity.getCanonicalUriString(u)),
                [ResourceIdentity.getCanonicalUriString(vscode.Uri.file(path.join(nestedBillingDir, 'conftest.py')))]
            );

            // Cross-root binding registration must be rejected
            const parentFeatUri = vscode.Uri.file(path.join(monorepoDir, 'root.feature'));
            assert.strictEqual(
                discovery.registerBindingDependency(parentFeatUri, nestedTestUri, allFolders),
                false,
                'Cross-root binding edge must be rejected'
            );

            // Removing nested folder purges ONLY nested folder without affecting parent or sibling
            discovery.removeWorkspaceFolder(nestedFolder.uri);
            assert.strictEqual(discovery.getProjectSnapshot(nestedFolder.uri), undefined);
            assert.strictEqual(discovery.getProjectSnapshot(parentFolder.uri)!.pythonModules.length, 1);
            assert.strictEqual(discovery.getProjectSnapshot(siblingFolder.uri)!.pythonModules.length, 1);
            assert.strictEqual(siblingSnap.pythonModules.length, 1);
        } finally {
            discovery.dispose();
        }
    });

    test('blocks escaping symlinks and survives cyclic directory links and watcher disposal cleanly', async () => {
        const rootADir = path.join(tempRoot, 'sym-root-a');
        const rootBDir = path.join(tempRoot, 'sym-root-b');
        fs.mkdirSync(path.join(rootADir, 'tests'), { recursive: true });
        fs.mkdirSync(path.join(rootBDir, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(rootADir, 'tests', 'test_local.py'), 'def test_a(): pass\n', 'utf8');
        fs.writeFileSync(path.join(rootBDir, 'tests', 'test_secret.py'), 'def test_secret(): pass\n', 'utf8');

        // 1. Directory link escaping into sibling root B and cyclic link back to tests/
        const escapeDirLink = path.join(rootADir, 'tests', 'escaped_dir');
        const cycleDirLink = path.join(rootADir, 'tests', 'loop_dir');
        const escapeFileLink = path.join(rootADir, 'tests', 'escaped_file.py');

        const createdEscapeDir = tryCreateDirLink(path.join(rootBDir, 'tests'), escapeDirLink);
        const createdCycleDir = tryCreateDirLink(path.join(rootADir, 'tests'), cycleDirLink);
        const createdEscapeFile = tryCreateFileLink(path.join(rootBDir, 'tests', 'test_secret.py'), escapeFileLink);

        const folderA: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootADir), name: 'sym-root-a', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: vscode.Uri.file(rootBDir), name: 'sym-root-b', index: 1 };
        const folders = [folderA, folderB];

        if (createdEscapeDir) {
            const check = await checkSymlinkContainment(vscode.Uri.file(escapeDirLink), folderA.uri, folders);
            assert.strictEqual(check.allowed, false);
            assert.strictEqual(check.reason, 'escapes_project_root');
        }
        if (createdEscapeFile) {
            const check = await checkSymlinkContainment(vscode.Uri.file(escapeFileLink), folderA.uri, folders);
            assert.strictEqual(check.allowed, false);
            assert.strictEqual(check.reason, 'escapes_project_root');
        }

        // Missing/broken path returns allowed=false cleanly
        const brokenCheck = await checkSymlinkContainment(
            vscode.Uri.file(path.join(rootADir, 'tests', 'nonexistent_link.py')),
            folderA.uri,
            folders
        );
        assert.strictEqual(brokenCheck.allowed, false);

        const discovery = new PytestBddDiscoveryService();
        try {
            const snapA = await discovery.ensureIndexed(folderA, undefined, folders);
            const moduleNames = snapA.pythonModules.map(u => path.basename(u.fsPath));
            assert.deepStrictEqual(
                moduleNames,
                ['test_local.py'],
                `Escaping/cyclic links must never leak sibling files or loop (escapeDir=${createdEscapeDir}, cycle=${createdCycleDir}, escapeFile=${createdEscapeFile})`
            );

            // 2. Watchers respect ignoreGlobs and dispose cleanly with zero leaks
            const createCallbacks: Array<(uri: vscode.Uri) => void> = [];
            sandbox.stub(vscode.workspace, 'createFileSystemWatcher').callsFake(() => {
                return {
                    ignoreCreateEvents: false,
                    ignoreChangeEvents: false,
                    ignoreDeleteEvents: false,
                    onDidCreate: (cb: (u: vscode.Uri) => void) => {
                        createCallbacks.push(cb);
                        return { dispose: () => undefined };
                    },
                    onDidChange: () => ({ dispose: () => undefined }),
                    onDidDelete: () => ({ dispose: () => undefined }),
                    dispose: () => undefined
                } as unknown as vscode.FileSystemWatcher;
            });

            const watchers = discovery.setupWatchers([folderA]);
            assert.ok(watchers.length >= 4);
            assert.ok(discovery.getResourceCounts().watchers >= 4);

            // Firing watcher callback for ignored .venv file schedules zero pending timers
            for (const cb of createCallbacks) {
                cb(vscode.Uri.file(path.join(rootADir, '.venv', 'conftest.py')));
            }
            assert.strictEqual(discovery.getResourceCounts().pendingTimers, 0, 'Ignored .venv watcher events must be dropped immediately');

            discovery.dispose();
            assert.deepStrictEqual(discovery.getResourceCounts(), {
                projects: 0,
                watchers: 0,
                subscriptions: 0,
                pendingTimers: 0
            });
        } finally {
            discovery.dispose();
        }
    });

    test('Directory rename expands descendants against owning project root and honors ignoreGlobs', async () => {
        const rootDir = path.join(tempRoot, 'rename-root');
        const writeLocal = (rel: string, content: string) => {
            const full = path.join(rootDir, rel);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, content, 'utf8');
        };
        writeLocal('pyproject.toml', '[tool.pytest.ini_options]\ntestpaths = ["tests"]\n');
        writeLocal('tests/old_suite/test_alpha.py', 'def test_a(): pass\n');
        writeLocal('tests/old_suite/ignored_dir/test_skip.py', 'def test_skip(): pass\n');

        const folder: vscode.WorkspaceFolder = {
            uri: vscode.Uri.file(rootDir),
            name: 'rename-root',
            index: 0
        };
        const fakeConfig = {
            getConfiguration: () => ({
                behave: { ignoreGlobs: ['**/ignored_dir/**'] }
            })
        } as unknown as ConfigurationService;

        const discovery = new PytestBddDiscoveryService();
        discovery.configService = fakeConfig;
        try {
            const initial = await discovery.ensureIndexed(folder, undefined, [folder]);
            assert.deepStrictEqual(
                initial.pythonModules.map(u => path.basename(u.fsPath)),
                ['test_alpha.py']
            );

            const oldDir = path.join(rootDir, 'tests', 'old_suite');
            const newDir = path.join(rootDir, 'tests', 'new_suite');
            fs.renameSync(oldDir, newDir);

            await discovery.handleFilesRenamed(
                [{ oldUri: vscode.Uri.file(oldDir), newUri: vscode.Uri.file(newDir) }],
                [folder]
            );

            const updated = discovery.getProjectSnapshot(folder.uri);
            assert.ok(updated);
            const relPaths = updated!.pythonModules.map(u =>
                path.relative(rootDir, u.fsPath).replace(/\\/g, '/')
            );
            assert.deepStrictEqual(
                relPaths,
                ['tests/new_suite/test_alpha.py'],
                'Renamed directory files must stay indexed under owningRoot while respecting root-relative ignoreGlobs'
            );
        } finally {
            discovery.dispose();
        }
    });
});
