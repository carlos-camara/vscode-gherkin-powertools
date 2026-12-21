import * as assert from 'assert';
import * as cp from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vm from 'vm';
import * as vscode from 'vscode';
import { resolveBundledBehaveFormatter } from '../../execution';
import { getDashboardHtml, resolveBundledChartJsUri } from '../../statistics';
import { getExecutionInspectorHtml } from '../../executionInspector/webview/htmlTemplate';
import { buildInspectorSnapshot } from '../../executionInspector/webview/viewModels';
import { ExecutionResultStore } from '../../executionInspector/store';
import { generateWebviewNonce } from '../../webview/security';
import type { ProjectHealthMetrics } from '../../healthMetricsTypes';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const verifyVsixModule = require('../../../scripts/verify-vsix.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const reproModule = require('../../../scripts/verify-reproducible-build.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function findLocalVsCodeCli(): { executable: string; baseArgs: string[]; env: NodeJS.ProcessEnv } | undefined {
    const testRoot = path.join(REPO_ROOT, '.vscode-test');
    if (!fs.existsSync(testRoot)) {
        return undefined;
    }
    const entries = fs.readdirSync(testRoot);
    for (const entry of entries) {
        if (!entry.startsWith('vscode-')) {
            continue;
        }
        const root = path.join(testRoot, entry);
        if (process.platform === 'win32') {
            const exe = path.join(root, 'Code.exe');
            const cliJs = path.join(root, 'resources', 'app', 'out', 'cli.js');
            if (fs.existsSync(exe) && fs.existsSync(cliJs)) {
                return {
                    executable: exe,
                    baseArgs: [cliJs],
                    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', VSCODE_DEV: '' }
                };
            }
        } else if (process.platform === 'darwin') {
            const bin = path.join(root, 'Visual Studio Code.app', 'Contents', 'Resources', 'app', 'bin', 'code');
            if (fs.existsSync(bin)) {
                return { executable: bin, baseArgs: [], env: { ...process.env } };
            }
        } else {
            const bin = path.join(root, 'bin', 'code');
            if (fs.existsSync(bin)) {
                return { executable: bin, baseArgs: [], env: { ...process.env } };
            }
        }
    }
    return undefined;
}

function findPythonExecutable(): string | undefined {
    for (const cmd of process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']) {
        const res = cp.spawnSync(cmd, ['--version'], { encoding: 'utf8', shell: false, timeout: 5000 });
        if (res.status === 0) {
            return cmd;
        }
    }
    return undefined;
}

function extractZipToDir(vsixPath: string, targetDir: string): void {
    const entries = reproModule.readZipEntries(vsixPath) as Array<{ name: string; payload: Buffer }>;
    for (const entry of entries) {
        const outPath = path.join(targetDir, ...entry.name.split('/'));
        fs.mkdirSync(path.dirname(outPath), { recursive: true });
        fs.writeFileSync(outPath, entry.payload);
    }
}

function packageRealVsix(outVsixPath: string): void {
    const nodeExec = reproModule.resolveNodeExecutable();
    const vsceBin = path.join(REPO_ROOT, 'node_modules', '@vscode', 'vsce', 'vsce');
    const env = reproModule.buildFreshEnvironment();

    const buildRes = cp.spawnSync(nodeExec, [path.join(REPO_ROOT, 'esbuild.js'), '--production'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        env
    });
    assert.strictEqual(buildRes.status, 0, `Production esbuild failed: ${buildRes.stderr || buildRes.stdout}`);

    const pkgRes = cp.spawnSync(
        nodeExec,
        [vsceBin, 'package', '--no-dependencies', '--skip-license', '--out', outVsixPath],
        {
            cwd: REPO_ROOT,
            encoding: 'utf8',
            env
        }
    );
    assert.strictEqual(pkgRes.status, 0, `vsce package failed: ${pkgRes.stderr || pkgRes.stdout}`);
}

function createSampleMetrics(): ProjectHealthMetrics {
    return {
        totalFiles: 1,
        totalFeatures: 1,
        totalScenarios: 1,
        totalBackgrounds: 0,
        totalSteps: 2,
        totalTags: 1,
        averageScenarioLength: 2,
        averageBackgroundLength: 0,
        largestFeatures: [],
        largestScenarios: [],
        undefinedSteps: [],
        tagFrequencies: [],
        stepAnalysis: {
            totalStepDefs: 2,
            unusedSteps: [],
            duplicatedSteps: [],
            ambiguousSteps: []
        },
        parseErrors: [],
        scores: {
            health: 95,
            maintainability: 95,
            complexity: 5,
            maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
            complexityPenalties: { scenarioLength: 0, largestScenario: 0, backgroundLength: 0, largestFeature: 0 }
        }
    };
}

suite('Packaged VSIX & Bundled Resources Validation Suite (SEC-008)', () => {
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

    test('Normal success case & path with spaces: built VSIX passes audit, works independently of source tree, and loads Python formatter, icons, CSS/JS, schemas, and commands', async function () {
        this.timeout(60000);

        const baseWithSpaces = makeTempDir('gpt packaged spaces ');
        const vsixPath = path.join(baseWithSpaces, 'gherkin powertools 1.8.9.vsix');
        const reportPath = path.join(baseWithSpaces, 'vsix-report.md');
        const isolatedExtDir = path.join(baseWithSpaces, 'My Extensions', 'carloscamara.vscode-gherkin-powertools-1.8.9');

        packageRealVsix(vsixPath);

        // 1. Archive passes full allowlist + declared manifest resource verification
        const auditResult = verifyVsixModule.verifyVsix(vsixPath, reportPath);
        assert.strictEqual(
            auditResult.checksPassed,
            true,
            `VSIX verification failed: ${JSON.stringify(auditResult.violations)}`
        );
        assert.ok(auditResult.totalFileCount >= 30, `Expected packaged files, got ${auditResult.totalFileCount}`);

        // 2. Extract into isolated directory outside source tree with spaces in path
        const extractedRoot = path.join(baseWithSpaces, 'extracted');
        extractZipToDir(vsixPath, extractedRoot);
        fs.cpSync(path.join(extractedRoot, 'extension'), isolatedExtDir, { recursive: true });

        // 3. Every resource declared in packaged extension/package.json must exist and be non-empty
        const installedPkg = JSON.parse(fs.readFileSync(path.join(isolatedExtDir, 'package.json'), 'utf8'));
        const declaredResources: string[] = verifyVsixModule.getDeclaredManifestResourceFiles(installedPkg);
        assert.ok(declaredResources.length >= 20, `Expected >=20 declared manifest resources, got ${declaredResources.length}`);
        for (const archiveRelPath of declaredResources) {
            const relFromExt = archiveRelPath.replace(/^extension\//, '');
            const absPath = path.join(isolatedExtDir, ...relFromExt.split('/'));
            assert.ok(fs.existsSync(absPath), `Declared manifest resource missing from installed VSIX: ${relFromExt}`);
            assert.ok(fs.statSync(absPath).size > 0, `Declared manifest resource is empty: ${relFromExt}`);
        }

        // Verify icons (PNG magic bytes & SVG tag) and vendored Chart.js
        const pngBytes = fs.readFileSync(path.join(isolatedExtDir, 'assets', 'logo-transparent.png'));
        assert.deepStrictEqual(
            Array.from(pngBytes.subarray(0, 8)),
            [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
            'Packaged icon logo-transparent.png must be a valid PNG'
        );
        const svgContent = fs.readFileSync(path.join(isolatedExtDir, 'assets', 'execution-inspector.svg'), 'utf8');
        assert.ok(svgContent.includes('<svg'), 'Packaged Activity Bar icon must be valid SVG');

        // 4. Bundled dist/extension.js parses cleanly in V8 and has zero undeclared external requires
        const bundledEntryPath = path.join(isolatedExtDir, 'dist', 'extension.js');
        const bundledCode = fs.readFileSync(bundledEntryPath, 'utf8');
        assert.doesNotThrow(() => new vm.Script(bundledCode, { filename: bundledEntryPath }));
        const depAudit = reproModule.verifyBundleHasNoUndeclaredDependencies(bundledEntryPath, ['vscode']);
        assert.strictEqual(depAudit.passed, true, `Unexpected bundle requires: ${JSON.stringify(depAudit.violations)}`);

        // 5. Bundled Python formatter resolves and imports cleanly from path with spaces
        const isolatedAssetsDir = path.join(isolatedExtDir, 'assets');
        const formatterResolution = await resolveBundledBehaveFormatter(isolatedAssetsDir);
        assert.strictEqual(formatterResolution.available, true);
        assert.strictEqual(formatterResolution.formatterPath, path.join(isolatedAssetsDir, 'vscode_behave_formatter.py'));

        const pythonBin = findPythonExecutable();
        if (pythonBin) {
            const pyCheckScript = [
                'import importlib.util, py_compile, sys, types',
                'if importlib.util.find_spec("behave") is None:',
                '    b = types.ModuleType("behave")',
                '    bf = types.ModuleType("behave.formatter")',
                '    bfb = types.ModuleType("behave.formatter.base")',
                '    bfb.Formatter = type("Formatter", (), {})',
                '    sys.modules.update({"behave": b, "behave.formatter": bf, "behave.formatter.base": bfb})',
                'import vscode_behave_formatter',
                'py_compile.compile(vscode_behave_formatter.__file__, doraise=True)',
                'print(hasattr(vscode_behave_formatter, "VSCodeFormatter"))'
            ].join('\n');
            const pyCheck = cp.spawnSync(
                pythonBin,
                ['-c', pyCheckScript],
                {
                    cwd: baseWithSpaces,
                    encoding: 'utf8',
                    shell: false,
                    env: { ...process.env, PYTHONPATH: isolatedAssetsDir, PYTHONDONTWRITEBYTECODE: '1' }
                }
            );
            assert.strictEqual(pyCheck.status, 0, `Bundled Python formatter failed under path with spaces: ${pyCheck.stderr}`);
            assert.strictEqual(pyCheck.stdout.trim(), 'True');
        }

        // 6. Bundled webview CSS/JS (Dashboard Chart.js + Execution Inspector HTML) resolve cleanly under path with spaces
        const isolatedExtUri = vscode.Uri.file(isolatedExtDir);
        const mockWebview = {
            asWebviewUri: (uri: vscode.Uri) =>
                vscode.Uri.parse(`https://file+.vscode-resource.vscode-cdn.net/${encodeURIComponent(uri.fsPath.replace(/\\/g, '/'))}`)
        };
        const chartJsSrc = await resolveBundledChartJsUri(isolatedExtUri, mockWebview);
        assert.ok(chartJsSrc, 'Expected Chart.js webview URI to resolve from isolated path with spaces');
        assert.ok(chartJsSrc!.includes('chart.umd.min.js'));
        assert.ok(!chartJsSrc!.includes(' '), 'Resolved webview URI must percent-encode spaces');

        const dashboardHtml = getDashboardHtml(createSampleMetrics(), [], installedPkg.version, [], 0, {
            chartJsSrc,
            cspSource: 'https://file+.vscode-resource.vscode-cdn.net'
        });
        assert.ok(dashboardHtml.includes(`<script nonce=`), 'Dashboard HTML must render nonce-guarded inline script');
        assert.ok(dashboardHtml.includes(`src="${chartJsSrc}"`), 'Dashboard HTML must include bundled Chart.js script URI');

        const store = new ExecutionResultStore();
        try {
            const snap = buildInspectorSnapshot(store, undefined, true);
            const inspectorHtml = getExecutionInspectorHtml({
                nonce: generateWebviewNonce(),
                cspSource: 'https://file+.vscode-resource.vscode-cdn.net',
                initialSnapshot: snap
            });
            assert.ok(inspectorHtml.includes('<style nonce='), 'Inspector HTML must embed theme-native CSS');
            assert.ok(inspectorHtml.includes('<script nonce='), 'Inspector HTML must embed client JS');
        } finally {
            store.dispose();
        }

        // 7. All contributed commands in packaged package.json are registered in VS Code Extension Host
        const ext = vscode.extensions.getExtension('carloscamara.vscode-gherkin-powertools');
        assert.ok(ext, 'Extension should be present in Extension Host');
        if (!ext!.isActive) {
            await ext!.activate();
        }
        const registered = new Set(await vscode.commands.getCommands(true));
        const contributedCommands: Array<{ command: string }> = installedPkg.contributes?.commands || [];
        assert.ok(contributedCommands.length > 0, 'Expected contributed commands in package.json');
        for (const cmd of contributedCommands) {
            assert.ok(registered.has(cmd.command), `Contributed command "${cmd.command}" is not registered`);
        }
    });

    test('Clean isolated VS Code profile: installs actual VSIX into clean profile with spaces outside source tree', function () {
        this.timeout(90000);

        const codeCli = findLocalVsCodeCli();
        assert.ok(codeCli, 'Expected downloaded VS Code CLI under .vscode-test/');

        const profileRoot = makeTempDir('gpt clean profile ');
        const userDataDir = path.join(profileRoot, 'User Data');
        const extensionsDir = path.join(profileRoot, 'My Extensions');
        const vsixPath = path.join(profileRoot, 'candidate 1.8.9.vsix');

        packageRealVsix(vsixPath);

        const spawnOpts: cp.SpawnSyncOptionsWithStringEncoding = {
            cwd: profileRoot,
            encoding: 'utf8',
            shell: false,
            env: codeCli!.env,
            timeout: 60000
        };

        const installRes = cp.spawnSync(
            codeCli!.executable,
            [
                ...codeCli!.baseArgs,
                '--user-data-dir', userDataDir,
                '--extensions-dir', extensionsDir,
                '--install-extension', vsixPath,
                '--force'
            ],
            spawnOpts
        );
        assert.strictEqual(
            installRes.status,
            0,
            `Clean profile VSIX install failed: ${installRes.stderr || installRes.stdout}`
        );

        const listRes = cp.spawnSync(
            codeCli!.executable,
            [
                ...codeCli!.baseArgs,
                '--user-data-dir', userDataDir,
                '--extensions-dir', extensionsDir,
                '--list-extensions',
                '--show-versions'
            ],
            spawnOpts
        );
        assert.strictEqual(listRes.status, 0, `Listing clean profile extensions failed: ${listRes.stderr}`);
        assert.ok(
            listRes.stdout.toLowerCase().includes('carloscamara.vscode-gherkin-powertools@'),
            `Expected installed extension in clean profile, got: ${listRes.stdout}`
        );

        const installedFolder = fs
            .readdirSync(extensionsDir)
            .find((name) => name.toLowerCase().startsWith('carloscamara.vscode-gherkin-powertools-'));
        assert.ok(installedFolder, 'Expected unpacked extension folder inside isolated extensions dir');
        const installedPath = path.join(extensionsDir, installedFolder!);

        for (const rel of [
            'dist/extension.js',
            'assets/vscode_behave_formatter.py',
            'assets/vendor/chart.umd.min.js',
            'assets/logo-transparent.png',
            'assets/execution-inspector.svg',
            'gherkin-powertools.schema.json',
            'schemas/suppressions.schema.json'
        ]) {
            assert.ok(
                fs.existsSync(path.join(installedPath, ...rel.split('/'))),
                `Bundled resource "${rel}" missing after clean-profile VSIX install`
            );
        }
    });

    test('Missing asset & failure paths: missing formatter, Chart.js, or manifest icon fail cleanly without inconsistent state', async () => {
        const emptyExtDir = makeTempDir('gpt-missing-assets-');

        // 1. Missing bundled Python formatter returns actionable error and does not create files
        const missingFormatter = await resolveBundledBehaveFormatter(path.join(emptyExtDir, 'assets'));
        assert.strictEqual(missingFormatter.available, false);
        assert.match(missingFormatter.errorMessage || '', /vscode_behave_formatter\.py/);
        assert.deepStrictEqual(fs.readdirSync(emptyExtDir), [], 'Failed formatter check must not create files');

        // 2. Missing bundled Chart.js returns undefined and Dashboard HTML renders cleanly without broken <script src>
        const missingChartUri = await resolveBundledChartJsUri(vscode.Uri.file(emptyExtDir), {
            asWebviewUri: (uri: vscode.Uri) => uri
        });
        assert.strictEqual(missingChartUri, undefined);
        const fallbackHtml = getDashboardHtml(createSampleMetrics(), [], '1.8.9', [], 0, {
            chartJsSrc: missingChartUri,
            cspSource: 'https://file+.vscode-resource.vscode-cdn.net'
        });
        assert.ok(!fallbackHtml.includes('chart.umd.min.js'), 'Fallback Dashboard HTML must not emit broken Chart.js script tag');
        assert.ok(fallbackHtml.includes('Gherkin Health'), 'Fallback Dashboard HTML must still render core dashboard UI');

        // 3. VSIX audit detects missing declared manifest icon & formatter cleanly
        const brokenTree = makeTempDir('gpt-broken-vsix-tree-');
        const extDir = path.join(brokenTree, 'extension');
        fs.mkdirSync(path.join(extDir, 'dist'), { recursive: true });
        fs.writeFileSync(path.join(brokenTree, '[Content_Types].xml'), '<Types/>', 'utf8');
        fs.writeFileSync(path.join(brokenTree, 'extension.vsixmanifest'), '<PackageManifest/>', 'utf8');
        fs.writeFileSync(
            path.join(extDir, 'package.json'),
            JSON.stringify({
                name: 'vscode-gherkin-powertools',
                version: '1.8.9',
                publisher: 'carloscamara',
                license: 'MIT',
                main: './dist/extension.js',
                icon: 'assets/logo-transparent.png',
                contributes: {
                    viewsContainers: {
                        activitybar: [{ id: 'gherkin-execution', title: 'Gherkin Execution', icon: 'assets/execution-inspector.svg' }]
                    }
                }
            }),
            'utf8'
        );
        fs.writeFileSync(path.join(extDir, 'dist', 'extension.js'), 'module.exports={};', 'utf8');

        const brokenAudit = verifyVsixModule.auditExtractedDirectory(brokenTree);
        assert.strictEqual(brokenAudit.checksPassed, false);
        assert.ok(
            brokenAudit.violations.some((v: { file: string }) => v.file.includes('execution-inspector.svg')),
            `Expected missing icon violation, got: ${JSON.stringify(brokenAudit.violations)}`
        );
        assert.ok(
            brokenAudit.violations.some((v: { file: string }) => v.file.includes('vscode_behave_formatter.py')),
            `Expected missing Python formatter violation, got: ${JSON.stringify(brokenAudit.violations)}`
        );
    });
});
