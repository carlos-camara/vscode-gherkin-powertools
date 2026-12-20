import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { BehaveFileDiscoveryService } from '../../discovery';
import { FeatureDiscoveryService } from '../../featureDiscovery';
import { WorkspaceEventBus } from '../../eventBus';
import { ResourceIdentity } from '../../utils/resourceIdentity';
import {
    MAX_GLOB_BRACE_EXPANSIONS,
    clearGlobMatcherCache,
    compileGlobPattern,
    expandGlobBraces,
    formatVsCodeGlobPattern,
    matchGlobPath,
    matchesAnyGlob
} from '../../utils/globMatcher';
import { SAFE_REGEX_LIMITS } from '../../utils/safeRegex';

async function waitUntil(
    predicate: () => boolean | Promise<boolean>,
    timeoutMs = 2000,
    intervalMs = 15
): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (await predicate()) {
            return true;
        }
        await new Promise(resolve => setTimeout(resolve, intervalMs));
    }
    return Boolean(await predicate());
}

suite('Unified Discovery Glob Semantics Suite (COR-005)', () => {
    let tmpDir: string;

    setup(() => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-cor005-'));
        clearGlobMatcherCache();
    });

    teardown(() => {
        clearGlobMatcherCache();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('Braces: expands flat and nested brace groups, keeps single-item braces literal, and flattens VS Code exclude patterns', () => {
        const flat = expandGlobBraces('**/*.{feature,gherkin}');
        assert.strictEqual(flat.ok, true);
        if (flat.ok) {
            assert.deepStrictEqual(flat.patterns, ['**/*.feature', '**/*.gherkin']);
        }

        const nested = expandGlobBraces('**/{build,{dist,tmp}}/**');
        assert.strictEqual(nested.ok, true);
        if (nested.ok) {
            assert.deepStrictEqual(nested.patterns, ['**/build/**', '**/dist/**', '**/tmp/**']);
        }

        // Single-item `{literal}` without comma is preserved as literal, not collapsed
        const single = expandGlobBraces('features/{id}.feature');
        assert.strictEqual(single.ok, true);
        if (single.ok) {
            assert.deepStrictEqual(single.patterns, ['features/{id}.feature']);
        }

        assert.strictEqual(matchGlobPath('features/auth/login.gherkin', '**/*.{feature,gherkin}'), true);
        assert.strictEqual(matchGlobPath('features/auth/login.feature', '**/*.{feature,gherkin}'), true);
        assert.strictEqual(matchGlobPath('features/auth/login.txt', '**/*.{feature,gherkin}'), false);

        assert.strictEqual(matchGlobPath('services/step_defs/auth.py', '**/{steps,step_defs}/*.py'), true);
        assert.strictEqual(matchGlobPath('services/steps/auth.py', '**/{steps,step_defs}/*.py'), true);
        assert.strictEqual(matchGlobPath('services/helpers/auth.py', '**/{steps,step_defs}/*.py'), false);

        // Nested brace exclude globs flatten cleanly for VS Code findFiles
        assert.strictEqual(
            formatVsCodeGlobPattern(['**/{build,dist}/**', '**/venv/**', '**/build/**']),
            '{**/build/**,**/dist/**,**/venv/**}'
        );
    });

    test('Character classes: supports ranges, negated classes without crossing path segments, and literal leading brackets', () => {
        assert.strictEqual(matchGlobPath('steps/step_0.py', '**/step_[0-9].py'), true);
        assert.strictEqual(matchGlobPath('steps/step_9.py', '**/step_[0-9].py'), true);
        assert.strictEqual(matchGlobPath('steps/step_a.py', '**/step_[0-9].py'), false);
        assert.strictEqual(matchGlobPath('steps/step_10.py', '**/step_[0-9].py'), false);

        // Negated class `[!_]` excludes leading underscore and never crosses `/`
        assert.strictEqual(matchGlobPath('features/login.feature', 'features/[!_]*.feature'), true);
        assert.strictEqual(matchGlobPath('features/_draft.feature', 'features/[!_]*.feature'), false);
        assert.strictEqual(matchGlobPath('features/sub/login.feature', 'features/[!_]*.feature'), false);

        // `[^0-9]` also supported
        assert.strictEqual(matchGlobPath('features/a.feature', 'features/[^0-9].feature'), true);
        assert.strictEqual(matchGlobPath('features/5.feature', 'features/[^0-9].feature'), false);

        // Escaped metacharacters match literally
        assert.strictEqual(matchGlobPath('features/a[1].feature', 'features/a\\[1\\].feature'), true);
        assert.strictEqual(matchGlobPath('features/a1.feature', 'features/a\\[1\\].feature'), false);
    });

    test('Globstar & root-relative exclusions: handles nested folders accurately without sibling-prefix bugs or ancestor-dir false ignores', () => {
        // `steps/**/*.py` matches 0 and N intermediate dirs, NEVER matches `stepsfoo.py` or `nested/steps/a.py`
        assert.strictEqual(matchGlobPath('steps/login.py', 'steps/**/*.py'), true);
        assert.strictEqual(matchGlobPath('steps/auth/oauth/login.py', 'steps/**/*.py'), true);
        assert.strictEqual(matchGlobPath('stepsfoo.py', 'steps/**/*.py'), false);
        assert.strictEqual(matchGlobPath('nested/steps/login.py', 'steps/**/*.py'), false);

        // `**/steps/**/*.py` matches root and deeply nested `steps/` directories, NEVER `stepsfoo.py`
        assert.strictEqual(matchGlobPath('steps/login.py', '**/steps/**/*.py'), true);
        assert.strictEqual(matchGlobPath('features/steps/login.py', '**/steps/**/*.py'), true);
        assert.strictEqual(matchGlobPath('apps/api/features/steps/v2/login.py', '**/steps/**/*.py'), true);
        assert.strictEqual(matchGlobPath('features/stepsfoo.py', '**/steps/**/*.py'), false);

        // Root-relative exclusion `build/**` ignores `<root>/build/...` but NOT `<root>/src/build/...`
        const projectRoot = vscode.Uri.file(path.join(tmpDir, 'env', 'my-project'));
        const rootBuildFile = vscode.Uri.file(path.join(tmpDir, 'env', 'my-project', 'build', 'gen.feature'));
        const nestedSrcBuildFile = vscode.Uri.file(path.join(tmpDir, 'env', 'my-project', 'src', 'build', 'valid.feature'));
        const normalFeature = vscode.Uri.file(path.join(tmpDir, 'env', 'my-project', 'features', 'login.feature'));
        const insideVenv = vscode.Uri.file(path.join(tmpDir, 'env', 'my-project', 'env', 'lib', 'steps.py'));

        const featDiscovery = new FeatureDiscoveryService();
        const stepDiscovery = new BehaveFileDiscoveryService();
        try {
            assert.strictEqual(featDiscovery.isIgnored(rootBuildFile, ['build/**'], projectRoot), true);
            assert.strictEqual(featDiscovery.isIgnored(nestedSrcBuildFile, ['build/**'], projectRoot), false);

            // Workspace located under an ancestor directory named `env` must NOT be falsely ignored by default `**/env/**`!
            assert.strictEqual(featDiscovery.isIgnored(normalFeature, undefined, projectRoot), false);
            assert.strictEqual(stepDiscovery.isIgnored(insideVenv, undefined, projectRoot), true);
        } finally {
            featDiscovery.dispose();
            stepDiscovery.dispose();
        }
    });

    test('Case-sensitive paths: respects Linux and remote URI case sensitivity while preserving Windows case-insensitivity (ARC-004)', () => {
        const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
        try {
            // 1. Linux case-sensitive filesystem
            Object.defineProperty(process, 'platform', { value: 'linux' });
            const linuxRoot = vscode.Uri.parse('file:///home/dev/repo');
            const lowerSteps = vscode.Uri.parse('file:///home/dev/repo/features/steps/auth.py');
            const upperSteps = vscode.Uri.parse('file:///home/dev/repo/features/Steps/auth.py');
            const lowerBuild = vscode.Uri.parse('file:///home/dev/repo/build/a.feature');
            const upperBuild = vscode.Uri.parse('file:///home/dev/repo/Build/a.feature');

            assert.strictEqual(matchesAnyGlob(lowerSteps, ['**/steps/**/*.py'], { rootUri: linuxRoot }), true);
            assert.strictEqual(matchesAnyGlob(upperSteps, ['**/steps/**/*.py'], { rootUri: linuxRoot }), false);
            assert.strictEqual(matchesAnyGlob(upperSteps, ['**/Steps/**/*.py'], { rootUri: linuxRoot }), true);

            assert.strictEqual(matchesAnyGlob(upperBuild, ['Build/**'], { rootUri: linuxRoot }), true);
            assert.strictEqual(matchesAnyGlob(lowerBuild, ['Build/**'], { rootUri: linuxRoot }), false);

            // 2. Windows local filesystem (case-insensitive) vs remote URI (case-sensitive even on Windows!)
            Object.defineProperty(process, 'platform', { value: 'win32' });
            const winRoot = vscode.Uri.file('C:\\repo');
            const winUpperSteps = vscode.Uri.file('C:\\repo\\features\\Steps\\auth.py');
            assert.strictEqual(matchesAnyGlob(winUpperSteps, ['**/steps/**/*.py'], { rootUri: winRoot }), true);

            const remoteRoot = vscode.Uri.parse('vscode-remote://ssh-remote+prod/srv/repo');
            const remoteLower = vscode.Uri.parse('vscode-remote://ssh-remote+prod/srv/repo/features/steps/auth.py');
            const remoteUpper = vscode.Uri.parse('vscode-remote://ssh-remote+prod/srv/repo/features/Steps/auth.py');
            assert.strictEqual(matchesAnyGlob(remoteLower, ['**/steps/**/*.py'], { rootUri: remoteRoot }), true);
            assert.strictEqual(matchesAnyGlob(remoteUpper, ['**/steps/**/*.py'], { rootUri: remoteRoot }), false);
        } finally {
            if (originalPlatform) {
                Object.defineProperty(process, 'platform', originalPlatform);
            }
        }
    });

    test('Normal success case & initial vs incremental discovery parity: findFiles and watchers agree on identical eligible files', async () => {
        const wsRootPath = path.join(tmpDir, 'workspace');
        const wsRootUri = vscode.Uri.file(wsRootPath);

        const filesToCreate = [
            'features/auth/login.feature',
            'features/auth/signup.gherkin',
            'features/_ignored_draft.feature',
            'build/generated.feature',
            'src/build/valid_nested.feature',
            'features/steps/step_1.py',
            'features/step_defs/step_2.py',
            'features/steps/step_bad.py',
            'dist/steps/step_3.py'
        ];
        for (const rel of filesToCreate) {
            const full = path.join(wsRootPath, rel);
            fs.mkdirSync(path.dirname(full), { recursive: true });
            fs.writeFileSync(full, '# fixture\n', 'utf8');
        }

        const allUris = filesToCreate.map(rel => vscode.Uri.file(path.join(wsRootPath, rel)));
        const featureGlobs = ['features/[!_]*.{feature,gherkin}', 'features/**/[!_]*.{feature,gherkin}', 'src/**/*.feature'];
        const stepGlobs = ['**/{steps,step_defs}/step_[0-9].py'];
        const ignoreGlobs = ['{build,dist}/**', '**/node_modules/**'];

        const stubFolder: vscode.WorkspaceFolder = { uri: wsRootUri, name: 'workspace', index: 0 };
        const origWorkspaceFolders = Object.getOwnPropertyDescriptor(vscode.workspace, 'workspaceFolders');
        const origGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        const origFindFiles = vscode.workspace.findFiles;
        const origCreateWatcher = vscode.workspace.createFileSystemWatcher;

        const featDiscovery = new FeatureDiscoveryService();
        const stepDiscovery = new BehaveFileDiscoveryService();
        const bus = new WorkspaceEventBus();
        featDiscovery.eventBus = bus;
        stepDiscovery.eventBus = bus;

        const stubConfig = {
            getConfiguration: () => ({
                featureGlobs,
                behave: { stepGlobs, ignoreGlobs }
            })
        } as any;
        featDiscovery.configService = stubConfig;
        stepDiscovery.configService = stubConfig;

        try {
            Object.defineProperty(vscode.workspace, 'workspaceFolders', { configurable: true, get: () => [stubFolder] });
            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
                ResourceIdentity.isUriUnderRoot(u, wsRootUri) ? stubFolder : undefined;

            // Simulate a permissive findFiles returning all workspace files so unified eligibility filtering must decide
            (vscode.workspace as any).findFiles = async () => allUris;

            const initialFeatures = (await featDiscovery.getFeatureFiles())
                .map(u => ResourceIdentity.getRelativePath(u, wsRootUri))
                .sort();
            const initialSteps = (await stepDiscovery.getStepFiles())
                .map(u => ResourceIdentity.getRelativePath(u, wsRootUri))
                .sort();

            assert.deepStrictEqual(initialFeatures, [
                'features/auth/login.feature',
                'features/auth/signup.gherkin',
                'src/build/valid_nested.feature'
            ]);
            assert.deepStrictEqual(initialSteps, [
                'features/step_defs/step_2.py',
                'features/steps/step_1.py'
            ]);

            // Incremental watcher path: simulate VS Code matching each glob pattern and firing onDidCreate
            const featCallbacks: Array<{ pattern: string; onCreate: (u: vscode.Uri) => void }> = [];
            const stepCallbacks: Array<{ pattern: string; onCreate: (u: vscode.Uri) => void }> = [];

            (vscode.workspace as any).createFileSystemWatcher = (globPattern: any) => {
                const pat = typeof globPattern === 'string' ? globPattern : globPattern.pattern;
                return {
                    onDidCreate: (cb: (u: vscode.Uri) => void) => {
                        if (featureGlobs.includes(pat)) {
                            featCallbacks.push({ pattern: pat, onCreate: cb });
                        } else {
                            stepCallbacks.push({ pattern: pat, onCreate: cb });
                        }
                        return { dispose: () => {} };
                    },
                    onDidChange: () => ({ dispose: () => {} }),
                    onDidDelete: () => ({ dispose: () => {} }),
                    dispose: () => {}
                };
            };

            const emittedFeatures: string[] = [];
            const emittedSteps: string[] = [];
            const sub = bus.onEvent(e => {
                if (e.type === 'featureFileCreated') {
                    emittedFeatures.push(ResourceIdentity.getRelativePath(e.uri, wsRootUri)!);
                } else if (e.type === 'stepFileCreated') {
                    emittedSteps.push(ResourceIdentity.getRelativePath(e.uri, wsRootUri)!);
                }
            });

            featDiscovery.setupWatchers();
            stepDiscovery.setupWatchers();

            // Feed every workspace file whose relative path matches a watcher's include glob into that watcher
            for (const uri of allUris) {
                for (const w of featCallbacks) {
                    if (matchesAnyGlob(uri, [w.pattern], { rootUri: wsRootUri })) {
                        w.onCreate(uri);
                    }
                }
                for (const w of stepCallbacks) {
                    if (matchesAnyGlob(uri, [w.pattern], { rootUri: wsRootUri })) {
                        w.onCreate(uri);
                    }
                }
            }

            await waitUntil(
                () => emittedFeatures.length === initialFeatures.length && emittedSteps.length === initialSteps.length
            );

            assert.deepStrictEqual(emittedFeatures.sort(), initialFeatures, 'Initial and incremental feature discovery must match identically');
            assert.deepStrictEqual(emittedSteps.sort(), initialSteps, 'Initial and incremental step discovery must match identically');
            sub.dispose();
        } finally {
            featDiscovery.dispose();
            stepDiscovery.dispose();
            bus.dispose();
            if (origWorkspaceFolders) {
                Object.defineProperty(vscode.workspace, 'workspaceFolders', origWorkspaceFolders);
            }
            (vscode.workspace as any).getWorkspaceFolder = origGetWorkspaceFolder;
            (vscode.workspace as any).findFiles = origFindFiles;
            (vscode.workspace as any).createFileSystemWatcher = origCreateWatcher;
        }
    });

    test('Failure paths: malformed, oversized, empty, and brace-bomb globs fail safely without throwing or corrupting valid globs', () => {
        // Empty / whitespace
        assert.strictEqual(compileGlobPattern('').valid, false);
        assert.strictEqual(compileGlobPattern('   ').valid, false);

        // Oversized glob
        const oversized = 'a/'.repeat(SAFE_REGEX_LIMITS.maxGlobLength);
        assert.strictEqual(compileGlobPattern(oversized).valid, false);
        assert.strictEqual(matchGlobPath('a/b.feature', oversized), false);

        // Brace bomb (> MAX_GLOB_BRACE_EXPANSIONS = 64 -> 2^8 = 256)
        const braceBomb = '{a,b}'.repeat(8) + '.feature';
        const bombExp = expandGlobBraces(braceBomb, MAX_GLOB_BRACE_EXPANSIONS);
        assert.strictEqual(bombExp.ok, false);
        assert.strictEqual(compileGlobPattern(braceBomb).valid, false);
        assert.strictEqual(matchGlobPath('aaaaaaaa.feature', braceBomb), false);

        // Unclosed `[` and `{` degrade safely as literals without throwing
        assert.strictEqual(compileGlobPattern('features/[unclosed.feature').valid, true);
        assert.strictEqual(matchGlobPath('features/[unclosed.feature', 'features/[unclosed.feature'), true);
        assert.strictEqual(compileGlobPattern('features/{unclosed.feature').valid, true);
        assert.strictEqual(matchGlobPath('features/{unclosed.feature', 'features/{unclosed.feature'), true);

        // Valid sibling glob in the same array still matches cleanly alongside malformed entries
        const root = vscode.Uri.file(tmpDir);
        const validUri = vscode.Uri.file(path.join(tmpDir, 'features', 'ok.feature'));
        assert.strictEqual(
            matchesAnyGlob(validUri, ['', oversized, braceBomb, '**/*.feature'], { rootUri: root }),
            true
        );
    });
});
