import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import {
    ConfigurationService,
    DEFAULT_CONFIG,
    ProjectConfiguration,
    buildFeatureGlobsFromRoots,
    findConfigKeyRange,
    resolveEffectivePytestProjectConfig,
    validateAndMergeConfig
} from '../../configuration';
import { resolveVsCodeProjectConfig } from '../../projectConfigResolution';
import { WorkspaceEventBus, WorkspaceEventType } from '../../eventBus';
import { FeatureDiscoveryService } from '../../featureDiscovery';
import {
    clearMemoryArgs,
    setSessionExecutionArgs,
    snapshotExecutionAdditionalArgs
} from '../../execution';
import { createMultiFrameworkRegistry } from '../../executionInspector/defaultAdapters';
import { ResourceIdentity } from '../../utils/resourceIdentity';

function createRecordingDiagnosticCollection(): {
    collection: vscode.DiagnosticCollection;
    entries: Map<string, vscode.Diagnostic[]>;
} {
    const entries = new Map<string, vscode.Diagnostic[]>();
    const collection = {
        name: 'pytest-cfg-test',
        set: (uri: vscode.Uri, diags?: readonly vscode.Diagnostic[]) => {
            const key = ResourceIdentity.getCanonicalUriString(uri);
            if (!diags || diags.length === 0) {
                entries.delete(key);
            } else {
                entries.set(key, [...diags]);
            }
        },
        delete: (uri: vscode.Uri) => {
            entries.delete(ResourceIdentity.getCanonicalUriString(uri));
        },
        clear: () => entries.clear(),
        forEach: () => undefined,
        get: (uri: vscode.Uri) => entries.get(ResourceIdentity.getCanonicalUriString(uri)) ?? [],
        has: (uri: vscode.Uri) => entries.has(ResourceIdentity.getCanonicalUriString(uri)),
        dispose: () => entries.clear()
    } as unknown as vscode.DiagnosticCollection;
    return { collection, entries };
}

function resolveFixturePath(...segments: string[]): string {
    return path.resolve(__dirname, '../../../src/test/fixtures/python-bdd', ...segments);
}

suite('Project-Scoped pytest-bdd Configuration Test Suite', () => {
    let sandbox: sinon.SinonSandbox;
    let tempRoot: string;

    setup(() => {
        sandbox = sinon.createSandbox();
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-pytest-cfg-'));
        clearMemoryArgs();
    });

    teardown(() => {
        clearMemoryArgs();
        sandbox.restore();
        fs.rmSync(tempRoot, { recursive: true, force: true });
    });

    test('Validates and merges project-scoped pytest config through precedence pipeline while preserving legacy defaults', async () => {
        const rootDir = path.join(tempRoot, 'service-a');
        fs.mkdirSync(rootDir, { recursive: true });
        const rootUri = vscode.Uri.file(rootDir);
        const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'service-a', index: 0 };

        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').callsFake(u =>
            ResourceIdentity.isUriUnderRoot(u, rootUri) ? folder : undefined
        );
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: () => undefined,
            inspect: (key: string) => {
                if (key === 'framework') return { workspaceFolderValue: 'behave' };
                if (key === 'pytest.rootDir') return { workspaceFolderValue: 'from-vscode' };
                if (key === 'pytest.pythonInterpreter') return { globalValue: '/user/global/python3' };
                if (key === 'pytest.additionalArguments') return { workspaceFolderValue: ['-q'] };
                return undefined;
            }
        } as unknown as vscode.WorkspaceConfiguration);

        const { collection, entries } = createRecordingDiagnosticCollection();
        const eventBus = new WorkspaceEventBus();
        const events: WorkspaceEventType[] = [];
        const sub = eventBus.onEvent(e => events.push(e.type));

        const configService = new ConfigurationService(collection, {
            load: async wf => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
        });
        configService.setEventBus(eventBus);
        const featureDiscovery = new FeatureDiscoveryService();
        featureDiscovery.configService = configService;

        try {
            // 1. Without project config file: VS Code resource-scoped settings apply and legacy defaults hold
            await configService.loadConfiguration(rootUri);
            const vscodeOnly = configService.getConfiguration(rootUri);
            assert.strictEqual(vscodeOnly.framework, 'behave');
            assert.deepStrictEqual(vscodeOnly.featureRoots, []);
            assert.deepStrictEqual(featureDiscovery.getFeatureGlobs(rootUri), ['**/*.feature']);
            assert.strictEqual(vscodeOnly.pytest.rootDir, 'from-vscode');
            assert.strictEqual(vscodeOnly.pytest.configFile, '');
            assert.strictEqual(vscodeOnly.pytest.pythonInterpreter, '/user/global/python3');
            assert.deepStrictEqual(vscodeOnly.pytest.additionalArguments, ['-q']);
            assert.deepStrictEqual(vscodeOnly.behave, DEFAULT_CONFIG.behave);

            // 2. Project .gherkin-powertoolsrc.json overrides workspace settings cleanly
            events.length = 0;
            const rcPath = path.join(rootDir, '.gherkin-powertoolsrc.json');
            fs.writeFileSync(
                rcPath,
                JSON.stringify({
                    framework: 'pytest-bdd',
                    featureRoots: ['./features/', 'tests\\bdd'],
                    pytest: {
                        rootDir: 'backend',
                        configFile: 'backend/pyproject.toml',
                        additionalArguments: ['-v', '--tb=short']
                    }
                }, null, 2),
                'utf8'
            );

            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getLoadStatus(rootUri).category, 'ok');
            assert.strictEqual(entries.size, 0);

            const resolved = configService.getConfiguration(rootUri);
            assert.strictEqual(resolved.framework, 'pytest-bdd');
            assert.deepStrictEqual(resolved.featureRoots, ['features', 'tests/bdd']);
            assert.deepStrictEqual(
                featureDiscovery.getFeatureGlobs(rootUri),
                ['features/**/*.feature', 'tests/bdd/**/*.feature']
            );
            assert.strictEqual(resolved.pytest.rootDir, 'backend');
            assert.strictEqual(resolved.pytest.configFile, 'backend/pyproject.toml');
            // Unspecified in project file -> preserves User setting from precedence pipeline
            assert.strictEqual(resolved.pytest.pythonInterpreter, '/user/global/python3');
            assert.deepStrictEqual(resolved.pytest.additionalArguments, ['-v', '--tb=short']);

            // Effective pytest projection resolves deterministic absolute paths
            const effective = configService.getEffectivePytestConfig(rootUri);
            assert.strictEqual(effective.configuredFramework, 'pytest-bdd');
            assert.strictEqual(effective.frameworkOverride, 'pytest-bdd');
            assert.strictEqual(effective.resolvedRootDir, path.resolve(rootUri.fsPath, 'backend'));
            assert.strictEqual(effective.resolvedConfigFile, path.resolve(rootUri.fsPath, 'backend/pyproject.toml'));
            assert.strictEqual(effective.pythonInterpreter, '/user/global/python3');
            assert.deepStrictEqual(effective.additionalArguments, ['-v', '--tb=short']);

            assert.ok(events.includes('featureDiscoveryConfigChanged'));
            assert.ok(events.includes('executionConfigChanged'));
            assert.ok(events.includes('stepDiscoveryConfigChanged'));
            assert.ok(events.includes('diagnosticsConfigChanged'));

            // Legacy default featureGlobs helper keeps fallback unchanged when featureRoots is empty
            assert.deepStrictEqual(buildFeatureGlobsFromRoots([], ['custom/**/*.feature']), ['custom/**/*.feature']);
            assert.deepStrictEqual(buildFeatureGlobsFromRoots(['.']), ['**/*.feature']);
        } finally {
            sub.dispose();
            eventBus.dispose();
            featureDiscovery.dispose();
        }
    });

    test('Rejects invalid settings with actionable secret-safe errors, section-accurate ranges, and preserves last valid snapshot', async () => {
        const rootDir = path.join(tempRoot, 'validation-root');
        fs.mkdirSync(rootDir, { recursive: true });
        const rootUri = vscode.Uri.file(rootDir);
        const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'billing-api', index: 0 };
        const rcPath = path.join(rootDir, '.gherkin-powertoolsrc.json');
        const rcUri = vscode.Uri.file(rcPath);

        // 1. Direct schema validation errors for invalid values, path traversal, shell injection, and unknown keys
        const secretToken = 'Bearer super-secret-jwt-payload-999';
        const { errors, config } = validateAndMergeConfig(
            {
                framework: 'cypress',
                featureRoots: ['../outside', '/etc/passwd'],
                pytest: {
                    rootDir: '../escape',
                    configFile: '/abs/pytest.ini',
                    pythonInterpreter: `python3; echo ${secretToken}`,
                    additionalArguments: ['--ok', 'bad\u0000arg'],
                    unknownOption: true
                }
            },
            undefined,
            { resource: 'billing-api/.gherkin-powertoolsrc.json' }
        );

        assert.strictEqual(errors.length, 7);
        assert.strictEqual(config.framework, 'auto');
        assert.deepStrictEqual(config.featureRoots, []);
        assert.deepStrictEqual(config.pytest, DEFAULT_CONFIG.pytest);

        const byPath = new Map(errors.map(e => [e.path, e]));
        assert.match(byPath.get('framework')!.message, /\[billing-api\/\.gherkin-powertoolsrc\.json\] Invalid "framework": expected one of: 'auto', 'behave', 'pytest-bdd'/);
        assert.match(byPath.get('featureRoots')!.message, /Invalid "featureRoots": expected an array of non-empty workspace-relative directory paths/);
        assert.match(byPath.get('pytest.rootDir')!.message, /Invalid "pytest\.rootDir"/);
        assert.match(byPath.get('pytest.configFile')!.message, /Invalid "pytest\.configFile"/);
        assert.match(byPath.get('pytest.pythonInterpreter')!.message, /Invalid "pytest\.pythonInterpreter"/);
        assert.match(byPath.get('pytest.additionalArguments')!.message, /Invalid "pytest\.additionalArguments"/);
        assert.match(byPath.get('pytest.unknownOption')!.message, /Unknown key "pytest\.unknownOption": expected one of: rootDir, configFile, pythonInterpreter, additionalArguments\./);

        for (const err of errors) {
            assert.strictEqual(err.message.includes('super-secret-jwt-payload-999'), false, 'Error message must never echo secret values');
        }

        // 2. Section-accurate key lookup distinguishes pytest.additionalArguments from behave.additionalArguments
        const multiSectionJson = [
            '{',
            '  "behave": {',
            '    "additionalArguments": ["--no-capture"]',
            '  },',
            '  "pytest": {',
            '    "additionalArguments": "not-an-array"',
            '  }',
            '}'
        ].join('\n');
        const pytestArgsRange = findConfigKeyRange(multiSectionJson, 'pytest.additionalArguments', 'additionalArguments');
        assert.strictEqual(pytestArgsRange.start.line, 5, 'Must highlight pytest.additionalArguments line, not behave.additionalArguments');

        // 3. Last-valid snapshot preservation across invalid edit & recovery (CFG-003)
        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').callsFake(u =>
            ResourceIdentity.isUriUnderRoot(u, rootUri) ? folder : undefined
        );
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: () => undefined,
            inspect: () => undefined
        } as unknown as vscode.WorkspaceConfiguration);

        const { collection, entries } = createRecordingDiagnosticCollection();
        const configService = new ConfigurationService(collection, {
            load: async wf => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
        });

        // Initial valid snapshot
        fs.writeFileSync(
            rcPath,
            JSON.stringify({
                framework: 'pytest-bdd',
                featureRoots: ['tests/features'],
                pytest: {
                    rootDir: 'tests',
                    configFile: 'pyproject.toml',
                    additionalArguments: ['-m', 'smoke']
                }
            }, null, 2),
            'utf8'
        );
        await configService.loadConfiguration(rootUri);
        assert.strictEqual(configService.getLoadStatus(rootUri).category, 'ok');
        assert.strictEqual(configService.getConfiguration(rootUri).framework, 'pytest-bdd');
        assert.deepStrictEqual(configService.getConfiguration(rootUri).pytest.additionalArguments, ['-m', 'smoke']);

        // Transient invalid edit -> retains last valid pytest configuration and reports section-scoped diagnostic
        fs.writeFileSync(rcPath, multiSectionJson, 'utf8');
        await configService.loadConfiguration(rootUri);
        const failedStatus = configService.getLoadStatus(rootUri);
        assert.strictEqual(failedStatus.category, 'schema_error');
        assert.strictEqual(failedStatus.usingLastValidSnapshot, true);
        assert.strictEqual(configService.getConfiguration(rootUri).framework, 'pytest-bdd');
        assert.strictEqual(configService.getConfiguration(rootUri).pytest.rootDir, 'tests');
        assert.deepStrictEqual(configService.getConfiguration(rootUri).pytest.additionalArguments, ['-m', 'smoke']);
        const diags = entries.get(ResourceIdentity.getCanonicalUriString(rcUri)) ?? [];
        assert.strictEqual(diags.length, 1);
        assert.strictEqual(diags[0].range.start.line, 5);

        // Fix file -> recovers cleanly and clears diagnostics
        fs.writeFileSync(
            rcPath,
            JSON.stringify({
                framework: 'pytest-bdd',
                pytest: { additionalArguments: ['-k', 'checkout'] }
            }, null, 2),
            'utf8'
        );
        await configService.loadConfiguration(rootUri);
        assert.strictEqual(configService.getLoadStatus(rootUri).category, 'ok');
        assert.strictEqual(configService.getLoadStatus(rootUri).usingLastValidSnapshot, false);
        assert.deepStrictEqual(configService.getConfiguration(rootUri).pytest.additionalArguments, ['-k', 'checkout']);
        assert.strictEqual(entries.size, 0);
    });

    test('Multi-root isolation: framework override and pytest arguments in one root leave sibling root and Behave args untouched', async () => {
        const rootADir = path.join(tempRoot, 'root-pytest');
        const rootBDir = path.join(tempRoot, 'root-behave-legacy');
        fs.mkdirSync(rootADir, { recursive: true });
        fs.mkdirSync(rootBDir, { recursive: true });

        const rootAUri = vscode.Uri.file(rootADir);
        const rootBUri = vscode.Uri.file(rootBDir);
        const folderA: vscode.WorkspaceFolder = { uri: rootAUri, name: 'root-pytest', index: 0 };
        const folderB: vscode.WorkspaceFolder = { uri: rootBUri, name: 'root-behave-legacy', index: 1 };
        const featA = vscode.Uri.file(path.join(rootADir, 'tests', 'features', 'cart.feature'));
        const featB = vscode.Uri.file(path.join(rootBDir, 'features', 'login.feature'));

        // Root A configures pytest-bdd override + Behave args + pytest args
        fs.writeFileSync(
            path.join(rootADir, '.gherkin-powertoolsrc.json'),
            JSON.stringify({
                framework: 'pytest-bdd',
                featureRoots: ['tests/features'],
                behave: {
                    additionalArguments: ['--tags=@behave-only', '--no-capture']
                },
                pytest: {
                    rootDir: 'tests',
                    configFile: 'pyproject.toml',
                    additionalArguments: ['-v', '--tb=short']
                }
            }, null, 2),
            'utf8'
        );

        // Root B uses a legacy Behave-only .gherkin-powertoolsrc.json with no framework or pytest section
        fs.writeFileSync(
            path.join(rootBDir, '.gherkin-powertoolsrc.json'),
            JSON.stringify({
                profile: 'legacy',
                behave: {
                    stepGlobs: ['features/steps/**/*.py'],
                    additionalArguments: ['--tags=@legacy-behave']
                }
            }, null, 2),
            'utf8'
        );

        sandbox.stub(vscode.workspace, 'workspaceFolders').value([folderA, folderB]);
        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').callsFake(u => {
            if (ResourceIdentity.isUriUnderRoot(u, rootAUri)) return folderA;
            if (ResourceIdentity.isUriUnderRoot(u, rootBUri)) return folderB;
            return undefined;
        });
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: () => undefined,
            inspect: () => undefined
        } as unknown as vscode.WorkspaceConfiguration);

        const { collection } = createRecordingDiagnosticCollection();
        const configService = new ConfigurationService(collection, {
            load: async wf => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
        });
        await configService.initialize();

        const cfgA = configService.getConfiguration(featA);
        const cfgB = configService.getConfiguration(featB);

        // Root A is pytest-bdd; Root B stays completely unchanged ('auto' + legacy Behave defaults)
        assert.strictEqual(cfgA.framework, 'pytest-bdd');
        assert.deepStrictEqual(cfgA.featureRoots, ['tests/features']);
        assert.strictEqual(cfgA.pytest.rootDir, 'tests');
        assert.deepStrictEqual(cfgA.pytest.additionalArguments, ['-v', '--tb=short']);

        assert.strictEqual(cfgB.framework, 'auto');
        assert.deepStrictEqual(cfgB.featureRoots, []);
        assert.strictEqual(cfgB.indentation.steps, 2, 'Legacy profile in Root B must remain intact');
        assert.deepStrictEqual(cfgB.behave.additionalArguments, ['--tags=@legacy-behave']);
        assert.deepStrictEqual(cfgB.pytest, DEFAULT_CONFIG.pytest);

        // Strict argument separation: Behave arguments NEVER leak into pytest-bdd, and pytest args NEVER leak into Behave
        assert.deepStrictEqual(
            snapshotExecutionAdditionalArgs(featA, configService, 'pytest-bdd', folderA),
            ['-v', '--tb=short']
        );
        assert.deepStrictEqual(
            snapshotExecutionAdditionalArgs(featA, configService, 'behave', folderA),
            ['--tags=@behave-only', '--no-capture']
        );
        assert.deepStrictEqual(
            snapshotExecutionAdditionalArgs(featB, configService, 'behave', folderB),
            ['--tags=@legacy-behave']
        );
        assert.deepStrictEqual(
            snapshotExecutionAdditionalArgs(featB, configService, 'pytest-bdd', folderB),
            [],
            'Root B Behave additionalArguments must never be copied into pytest-bdd'
        );

        // Scoped session overrides stay strictly isolated by (root, framework) with no global leakage
        setSessionExecutionArgs(featA, ['-k', 'rootA_only'], 'pytest-bdd', folderA);
        assert.deepStrictEqual(
            snapshotExecutionAdditionalArgs(featA, configService, 'pytest-bdd', folderA),
            ['-k', 'rootA_only']
        );
        assert.deepStrictEqual(
            snapshotExecutionAdditionalArgs(featA, configService, 'behave', folderA),
            ['--tags=@behave-only', '--no-capture']
        );
        assert.deepStrictEqual(
            snapshotExecutionAdditionalArgs(featB, configService, 'pytest-bdd', folderB),
            []
        );
    });

    test('Workspace Trust withholds execution-sensitive pytest settings in Restricted Mode and unlocks when trusted', async () => {
        // 1. Manifest declares all execution-sensitive pytest keys in restrictedConfigurations
        const pkgPath = path.resolve(__dirname, '../../../package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const restricted: string[] = pkg.capabilities?.untrustedWorkspaces?.restrictedConfigurations ?? [];
        for (const key of [
            'gherkinPowerTools.pytest.rootDir',
            'gherkinPowerTools.pytest.configFile',
            'gherkinPowerTools.pytest.pythonInterpreter',
            'gherkinPowerTools.pytest.additionalArguments'
        ]) {
            assert.ok(restricted.includes(key), `Expected ${key} in restrictedConfigurations`);
        }

        // 2. Untrusted project config keeps safe framework & featureRoots but withholds execution-sensitive pytest settings
        let trusted = false;
        sandbox.stub(vscode.workspace, 'isTrusted').get(() => trusted);

        const rootDir = path.join(tempRoot, 'untrusted-pytest');
        fs.mkdirSync(rootDir, { recursive: true });
        const rootUri = vscode.Uri.file(rootDir);
        const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'untrusted-pytest', index: 0 };

        const rawProject = {
            framework: 'pytest-bdd',
            featureRoots: ['features'],
            pytest: {
                rootDir: 'evil-root',
                configFile: 'evil.ini',
                pythonInterpreter: '/untrusted/python',
                additionalArguments: ['-p', 'evil_plugin']
            }
        };
        const projectCfg: ProjectConfiguration = {
            uri: vscode.Uri.file(path.join(rootDir, '.gherkin-powertoolsrc.json')),
            fileName: '.gherkin-powertoolsrc.json',
            content: JSON.stringify(rawProject),
            parsed: rawProject
        };

        sandbox.stub(vscode.workspace, 'workspaceFolders').value([folder]);
        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').returns(folder);
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: () => undefined,
            inspect: (key: string) => {
                if (key === 'pytest.additionalArguments') return { workspaceFolderValue: ['--untrusted-ws'] };
                return undefined;
            }
        } as unknown as vscode.WorkspaceConfiguration);

        const { collection } = createRecordingDiagnosticCollection();
        const configService = new ConfigurationService(collection, { load: async () => projectCfg });
        await configService.initialize();

        const untrustedCfg = configService.getConfiguration(rootUri);
        assert.strictEqual(untrustedCfg.framework, 'pytest-bdd', 'Safe framework metadata remains active in Restricted Mode');
        assert.deepStrictEqual(untrustedCfg.featureRoots, ['features'], 'Safe featureRoots remain active in Restricted Mode');
        assert.strictEqual(untrustedCfg.pytest.rootDir, '');
        assert.strictEqual(untrustedCfg.pytest.configFile, '');
        assert.strictEqual(untrustedCfg.pytest.pythonInterpreter, '');
        assert.deepStrictEqual(untrustedCfg.pytest.additionalArguments, []);

        const untrustedEffective = configService.getEffectivePytestConfig(rootUri);
        assert.strictEqual(untrustedEffective.executionOverridesAllowed, false);
        assert.strictEqual(untrustedEffective.pythonInterpreter, undefined);
        assert.deepStrictEqual(untrustedEffective.additionalArguments, []);

        // 3. Granting Workspace Trust unlocks the restricted settings cleanly
        trusted = true;
        configService.invalidateCache();
        const trustedCfg = configService.getConfiguration(rootUri);
        assert.strictEqual(trustedCfg.pytest.rootDir, 'evil-root');
        assert.strictEqual(trustedCfg.pytest.configFile, 'evil.ini');
        assert.strictEqual(trustedCfg.pytest.pythonInterpreter, '/untrusted/python');
        assert.deepStrictEqual(trustedCfg.pytest.additionalArguments, ['-p', 'evil_plugin']);

        const trustedEffective = resolveEffectivePytestProjectConfig(trustedCfg, rootDir, {
            executionOverridesAllowed: true
        });
        assert.strictEqual(trustedEffective.resolvedRootDir, path.resolve(rootDir, 'evil-root'));
        assert.strictEqual(trustedEffective.resolvedConfigFile, path.resolve(rootDir, 'evil.ini'));
    });

    test('Integrates project-scoped framework override with real committed Behave and pytest-bdd fixtures', async () => {
        const behaveFixtureDir = resolveFixturePath('behave_project');
        const pytestFixtureDir = resolveFixturePath('pytest_bdd_project');
        assert.ok(fs.existsSync(behaveFixtureDir), 'Committed Behave fixture must exist');
        assert.ok(fs.existsSync(pytestFixtureDir), 'Committed pytest-bdd fixture must exist');

        // Copy pytest_bdd_project into a temp sibling root and attach an explicit .gherkin-powertoolsrc.json
        const pytestCopyDir = path.join(tempRoot, 'pytest_fixture_copy');
        fs.cpSync(pytestFixtureDir, pytestCopyDir, { recursive: true });
        fs.writeFileSync(
            path.join(pytestCopyDir, '.gherkin-powertoolsrc.json'),
            JSON.stringify({
                framework: 'pytest-bdd',
                featureRoots: ['features'],
                pytest: {
                    rootDir: '.',
                    configFile: 'pyproject.toml',
                    additionalArguments: ['-q']
                }
            }, null, 2),
            'utf8'
        );

        const behaveRootUri = vscode.Uri.file(behaveFixtureDir);
        const pytestRootUri = vscode.Uri.file(pytestCopyDir);
        const behaveFolder: vscode.WorkspaceFolder = { uri: behaveRootUri, name: 'behave_project', index: 0 };
        const pytestFolder: vscode.WorkspaceFolder = { uri: pytestRootUri, name: 'pytest_bdd_project', index: 1 };

        sandbox.stub(vscode.workspace, 'workspaceFolders').value([behaveFolder, pytestFolder]);
        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').callsFake(u => {
            if (ResourceIdentity.isUriUnderRoot(u, behaveRootUri)) return behaveFolder;
            if (ResourceIdentity.isUriUnderRoot(u, pytestRootUri)) return pytestFolder;
            return undefined;
        });
        sandbox.stub(vscode.workspace, 'getConfiguration').returns({
            get: () => undefined,
            inspect: () => undefined
        } as unknown as vscode.WorkspaceConfiguration);

        const { collection } = createRecordingDiagnosticCollection();
        const configService = new ConfigurationService(collection, {
            load: async wf => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
        });
        await configService.initialize();

        const effectiveBehave = configService.getEffectivePytestConfig(behaveRootUri);
        const effectivePytest = configService.getEffectivePytestConfig(pytestRootUri);

        assert.strictEqual(effectiveBehave.configuredFramework, 'auto');
        assert.strictEqual(effectiveBehave.frameworkOverride, undefined);
        assert.strictEqual(effectivePytest.configuredFramework, 'pytest-bdd');
        assert.strictEqual(effectivePytest.frameworkOverride, 'pytest-bdd');
        assert.strictEqual(effectivePytest.resolvedConfigFile, path.resolve(pytestRootUri.fsPath, 'pyproject.toml'));
        assert.ok(fs.existsSync(effectivePytest.resolvedConfigFile!), 'Resolved pytest configFile must exist in fixture');

        const registry = createMultiFrameworkRegistry();
        const behaveCanonicalUri = ResourceIdentity.getCanonicalUriString(behaveRootUri);
        const pytestCanonicalUri = ResourceIdentity.getCanonicalUriString(pytestRootUri);

        const behaveOwnership = await registry.resolveProjectOwnership(
            {
                projectRootCanonicalUri: behaveCanonicalUri,
                label: 'behave_project',
                explicitFramework: effectiveBehave.frameworkOverride
            },
            {
                workspaceRootCanonicalUri: behaveCanonicalUri,
                workspaceRootPath: behaveFixtureDir,
                fileScheme: 'file',
                candidateRelativePaths: ['behave.ini', 'features/core_parity.feature', 'features/steps/core_steps.py']
            }
        );
        const pytestOwnership = await registry.resolveProjectOwnership(
            {
                projectRootCanonicalUri: pytestCanonicalUri,
                label: 'pytest_bdd_project',
                explicitFramework: effectivePytest.frameworkOverride
            },
            {
                workspaceRootCanonicalUri: pytestCanonicalUri,
                workspaceRootPath: pytestCopyDir,
                fileScheme: 'file',
                candidateRelativePaths: ['pyproject.toml', 'requirements.txt', 'conftest.py', 'features/core_parity.feature', 'tests/test_core_parity.py']
            }
        );

        assert.strictEqual(behaveOwnership.status, 'resolved');
        assert.strictEqual(behaveOwnership.frameworkId, 'behave');
        assert.strictEqual(behaveOwnership.source, 'static_evidence');

        assert.strictEqual(pytestOwnership.status, 'resolved');
        assert.strictEqual(pytestOwnership.frameworkId, 'pytest-bdd');
        assert.strictEqual(pytestOwnership.source, 'explicit_project_override');
    });
});
