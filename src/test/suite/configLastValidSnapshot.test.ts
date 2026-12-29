import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationService, DEFAULT_CONFIG } from '../../configuration';
import { resolveVsCodeProjectConfig } from '../../projectConfigResolution';
import { WorkspaceEventBus, WorkspaceEventType } from '../../eventBus';
import { setAsyncFsAdapterForTesting } from '../../utils/asyncFs';
import { ResourceIdentity } from '../../utils/resourceIdentity';

function createRecordingDiagnosticCollection(): {
    collection: vscode.DiagnosticCollection;
    entries: Map<string, vscode.Diagnostic[]>;
} {
    const entries = new Map<string, vscode.Diagnostic[]>();
    const collection = {
        name: 'cfg-snap-test',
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

suite('Preserve Last Valid Project Configuration Test Suite', () => {
    teardown(() => {
        setAsyncFsAdapterForTesting(undefined);
    });

    test('Partial save (truncated JSON & 0-byte empty save) retains last valid snapshot with zero spurious reset events, then recovers automatically', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-snap-partial-'));
        const { collection, entries } = createRecordingDiagnosticCollection();
        const eventBus = new WorkspaceEventBus();
        const publishedEvents: WorkspaceEventType[] = [];
        const sub = eventBus.onEvent(e => publishedEvents.push(e.type));

        const origGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        const origGetConfig = vscode.workspace.getConfiguration;

        try {
            const rootUri = vscode.Uri.file(tmpRoot);
            const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'partial-root', index: 0 };
            const configPath = path.join(tmpRoot, '.gherkin-powertoolsrc.json');
            const configUri = vscode.Uri.file(configPath);
            const canonicalConfigKey = ResourceIdentity.getCanonicalUriString(configUri);

            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
                ResourceIdentity.isUriUnderRoot(u, rootUri) ? folder : undefined;
            (vscode.workspace as any).getConfiguration = () => ({
                get: () => undefined,
                inspect: () => undefined
            });

            const configService = new ConfigurationService(collection, {
                load: async (wf) => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
            });
            configService.setEventBus(eventBus);

            // 1. Normal success: load valid project config and capture immutable snapshot
            fs.writeFileSync(
                configPath,
                JSON.stringify({
                    profile: 'strict',
                    indentation: { steps: 6 },
                    behave: { stepGlobs: ['custom_steps/**/*.py'] }
                }, null, 2),
                'utf8'
            );
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getLoadStatus(rootUri).category, 'ok');
            assert.strictEqual(configService.getLoadStatus(rootUri).usingLastValidSnapshot, false);
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 6);
            assert.strictEqual(configService.getConfiguration(rootUri).tags.sort, 'alphabetical');
            assert.deepStrictEqual(configService.getConfiguration(rootUri).behave.stepGlobs, ['custom_steps/**/*.py']);

            // Snapshot getter must return a defensive copy (mutation cannot corrupt retained snapshot)
            const snap = configService.getLastValidProjectConfig(rootUri);
            assert.ok(snap);
            (snap!.parsed as any).indentation.steps = 999;
            assert.strictEqual((configService.getLastValidProjectConfig(rootUri)!.parsed as any).indentation.steps, 6);

            publishedEvents.length = 0;

            // 2. Partial save (truncated mid-edit JSON) -> preserves last valid snapshot, emits diagnostic, zero spurious bus events
            fs.writeFileSync(configPath, '{\n  "indentation": {\n    "steps": 6,', 'utf8');
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getLoadStatus(rootUri).category, 'invalid_json');
            assert.strictEqual(configService.getLoadStatus(rootUri).usingLastValidSnapshot, true);
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 6);
            assert.strictEqual(configService.getConfiguration(rootUri).tags.sort, 'alphabetical');
            assert.deepStrictEqual(configService.getConfiguration(rootUri).behave.stepGlobs, ['custom_steps/**/*.py']);
            assert.strictEqual(publishedEvents.length, 0, 'Transient partial save must not emit spurious config reset events');
            assert.strictEqual((entries.get(canonicalConfigKey) ?? []).length, 1);

            // 3. 0-byte empty partial save (atomic truncate race) -> still preserves last valid snapshot
            fs.writeFileSync(configPath, '', 'utf8');
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getLoadStatus(rootUri).category, 'invalid_json');
            assert.strictEqual(configService.getLoadStatus(rootUri).usingLastValidSnapshot, true);
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 6);
            assert.strictEqual(publishedEvents.length, 0, 'Empty partial save must not reset active configuration');
            assert.strictEqual((entries.get(canonicalConfigKey) ?? []).length, 1);

            // 4. Invalid then valid -> automatic deterministic recovery, diagnostics cleared, only changed sections emit events
            fs.writeFileSync(
                configPath,
                JSON.stringify({
                    profile: 'strict',
                    indentation: { steps: 8 },
                    behave: { stepGlobs: ['next_steps/**/*.py'] }
                }, null, 2),
                'utf8'
            );
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getLoadStatus(rootUri).category, 'ok');
            assert.strictEqual(configService.getLoadStatus(rootUri).usingLastValidSnapshot, false);
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 8);
            assert.deepStrictEqual(configService.getConfiguration(rootUri).behave.stepGlobs, ['next_steps/**/*.py']);
            assert.strictEqual(entries.size, 0, 'Recovery must clear all error diagnostics');
            assert.ok(publishedEvents.includes('formattingConfigChanged'));
            assert.ok(publishedEvents.includes('stepDiscoveryConfigChanged'));
            assert.strictEqual(publishedEvents.includes('executionConfigChanged'), false);
        } finally {
            sub.dispose();
            eventBus.dispose();
            (vscode.workspace as any).getWorkspaceFolder = origGetWorkspaceFolder;
            (vscode.workspace as any).getConfiguration = origGetConfig;
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('First load invalid falls back safely to VS Code settings/defaults, then captures snapshot once fixed', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-snap-first-invalid-'));
        const { collection, entries } = createRecordingDiagnosticCollection();
        const origGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        const origGetConfig = vscode.workspace.getConfiguration;

        try {
            const rootUri = vscode.Uri.file(tmpRoot);
            const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'first-invalid', index: 0 };
            const configPath = path.join(tmpRoot, '.gherkin-powertoolsrc.json');

            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
                ResourceIdentity.isUriUnderRoot(u, rootUri) ? folder : undefined;
            (vscode.workspace as any).getConfiguration = () => ({
                get: () => undefined,
                inspect: (key: string) => (key === 'indentation.steps' ? { workspaceValue: 2 } : undefined)
            });

            const configService = new ConfigurationService(collection, {
                load: async (wf) => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
            });

            // 1. First load is malformed JSON -> no prior snapshot, falls back safely to VS Code setting (2)
            fs.writeFileSync(configPath, '{ broken on startup', 'utf8');
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getLoadStatus(rootUri).category, 'invalid_json');
            assert.strictEqual(configService.getLoadStatus(rootUri).usingLastValidSnapshot, false);
            assert.strictEqual(configService.getLastValidProjectConfig(rootUri), undefined);
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 2);
            assert.strictEqual(entries.size, 1);

            // 2. First load schema error (still no valid snapshot) -> valid property applies, invalid falls back
            fs.writeFileSync(configPath, JSON.stringify({ indentation: { steps: 'bad' }, tables: { alignToKeyword: false } }), 'utf8');
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getLoadStatus(rootUri).category, 'schema_error');
            assert.strictEqual(configService.getLoadStatus(rootUri).usingLastValidSnapshot, false);
            assert.strictEqual(configService.getLastValidProjectConfig(rootUri), undefined);
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 2);
            assert.strictEqual(configService.getConfiguration(rootUri).tables.alignToKeyword, false);

            // 3. Fix file -> becomes valid and captures snapshot cleanly
            fs.writeFileSync(configPath, JSON.stringify({ indentation: { steps: 6 } }), 'utf8');
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getLoadStatus(rootUri).category, 'ok');
            assert.strictEqual(configService.getLoadStatus(rootUri).usingLastValidSnapshot, false);
            assert.ok(configService.getLastValidProjectConfig(rootUri));
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 6);
            assert.strictEqual(entries.size, 0);
        } finally {
            (vscode.workspace as any).getWorkspaceFolder = origGetWorkspaceFolder;
            (vscode.workspace as any).getConfiguration = origGetConfig;
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('Explicit deletion clears retained snapshot and reverts cleanly to VS Code settings/defaults', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-snap-delete-'));
        const { collection, entries } = createRecordingDiagnosticCollection();
        const eventBus = new WorkspaceEventBus();
        const publishedEvents: WorkspaceEventType[] = [];
        const sub = eventBus.onEvent(e => publishedEvents.push(e.type));

        const origGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        const origGetConfig = vscode.workspace.getConfiguration;

        try {
            const rootUri = vscode.Uri.file(tmpRoot);
            const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'delete-root', index: 0 };
            const configPath = path.join(tmpRoot, '.gherkin-powertoolsrc.json');

            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
                ResourceIdentity.isUriUnderRoot(u, rootUri) ? folder : undefined;
            (vscode.workspace as any).getConfiguration = () => ({
                get: () => undefined,
                inspect: () => undefined
            });

            const configService = new ConfigurationService(collection, {
                load: async (wf) => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
            });
            configService.setEventBus(eventBus);

            // Valid -> transiently invalid (retaining steps: 6) -> explicitly deleted (reverts to default 4)
            fs.writeFileSync(configPath, JSON.stringify({ indentation: { steps: 6 } }), 'utf8');
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 6);

            fs.writeFileSync(configPath, '{ broken', 'utf8');
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 6);
            assert.strictEqual(configService.getLoadStatus(rootUri).usingLastValidSnapshot, true);

            publishedEvents.length = 0;
            fs.unlinkSync(configPath);
            await configService.loadConfiguration(rootUri);

            assert.strictEqual(configService.getLoadStatus(rootUri).category, 'not_found');
            assert.strictEqual(configService.getLoadStatus(rootUri).usingLastValidSnapshot, false);
            assert.strictEqual(configService.getLastValidProjectConfig(rootUri), undefined);
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, DEFAULT_CONFIG.indentation.steps);
            assert.strictEqual(entries.size, 0);
            assert.ok(publishedEvents.includes('formattingConfigChanged'), 'Explicit deletion must emit config change event');
        } finally {
            sub.dispose();
            eventBus.dispose();
            (vscode.workspace as any).getWorkspaceFolder = origGetWorkspaceFolder;
            (vscode.workspace as any).getConfiguration = origGetConfig;
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('Multi-root isolation: transient invalid edit or access error in root A preserves root A snapshot, layers live VS Code settings, and never affects root B', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-snap-multiroot-'));
        const dirA = path.join(tmpRoot, 'root-a');
        const dirB = path.join(tmpRoot, 'root-b');
        fs.mkdirSync(dirA, { recursive: true });
        fs.mkdirSync(dirB, { recursive: true });

        const { collection } = createRecordingDiagnosticCollection();
        const origGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        const origGetConfig = vscode.workspace.getConfiguration;
        const origWarn = vscode.window.showWarningMessage;

        try {
            const uriA = vscode.Uri.file(dirA);
            const uriB = vscode.Uri.file(dirB);
            const folderA: vscode.WorkspaceFolder = { uri: uriA, name: 'root-a', index: 0 };
            const folderB: vscode.WorkspaceFolder = { uri: uriB, name: 'root-b', index: 1 };

            let liveLocalExecutable = '/usr/bin/python3';
            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) => {
                if (ResourceIdentity.isUriUnderRoot(u, uriA)) { return folderA; }
                if (ResourceIdentity.isUriUnderRoot(u, uriB)) { return folderB; }
                return undefined;
            };
            (vscode.workspace as any).getConfiguration = () => ({
                get: () => undefined,
                inspect: (key: string) =>
                    key === 'behave.localExecutable' ? { globalValue: liveLocalExecutable } : undefined
            });
            (vscode.window as any).showWarningMessage = () => Promise.resolve(undefined);

            const cfgA = path.join(dirA, '.gherkin-powertoolsrc.json');
            const cfgB = path.join(dirB, '.gherkin-powertoolsrc.json');
            fs.writeFileSync(cfgA, JSON.stringify({ indentation: { steps: 6 } }), 'utf8');
            fs.writeFileSync(cfgB, JSON.stringify({ indentation: { steps: 2 } }), 'utf8');

            const configService = new ConfigurationService(collection, {
                load: async (wf) => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
            });

            await configService.loadConfiguration(uriA);
            await configService.loadConfiguration(uriB);
            assert.strictEqual(configService.getConfiguration(uriA).indentation.steps, 6);
            assert.strictEqual(configService.getConfiguration(uriB).indentation.steps, 2);

            // Simulate transient EACCES on root A while updating live VS Code User Setting
            liveLocalExecutable = '/opt/venv/bin/python';
            setAsyncFsAdapterForTesting({
                stat: async (p: string) => fs.promises.stat(p),
                readFileBuffer: async (p: string) => fs.promises.readFile(p),
                readFileUtf8: async (p: string) => {
                    if (ResourceIdentity.areEqual(vscode.Uri.file(p), vscode.Uri.file(cfgA))) {
                        throw Object.assign(new Error('EACCES: transient lock'), { code: 'EACCES' });
                    }
                    return fs.promises.readFile(p, 'utf8');
                }
            });

            await configService.loadConfiguration(uriA);
            assert.strictEqual(configService.getLoadStatus(uriA).category, 'permission');
            assert.strictEqual(configService.getLoadStatus(uriA).usingLastValidSnapshot, true);
            assert.strictEqual(configService.getConfiguration(uriA).indentation.steps, 6, 'Root A retains last valid project setting');
            assert.strictEqual(
                configService.getConfiguration(uriA).behave.localExecutable,
                '/opt/venv/bin/python',
                'Live VS Code User setting still layers beneath retained project snapshot'
            );
            assert.strictEqual(configService.getLoadStatus(uriB).category, 'ok');
            assert.strictEqual(configService.getConfiguration(uriB).indentation.steps, 2);

            // Removing root A purges root A's retained snapshot without touching root B
            configService.removeWorkspaceFolder(uriA);
            assert.strictEqual(configService.getLastValidProjectConfig(uriA), undefined);
            assert.ok(configService.getLastValidProjectConfig(uriB));
            assert.strictEqual(configService.getConfiguration(uriB).indentation.steps, 2);
        } finally {
            setAsyncFsAdapterForTesting(undefined);
            (vscode.workspace as any).getWorkspaceFolder = origGetWorkspaceFolder;
            (vscode.workspace as any).getConfiguration = origGetConfig;
            (vscode.window as any).showWarningMessage = origWarn;
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('Deleting higher-precedence alias drops its snapshot when lower-precedence alias is broken, invalid profile never shadows VS Code profile, and empty partial save includes resource label', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-snap-edge-'));
        const folder: vscode.WorkspaceFolder = { uri: vscode.Uri.file(tmpRoot), name: 'edge-app', index: 0 };
        const primaryPath = path.join(tmpRoot, '.gherkin-powertoolsrc.json');
        const aliasPath = path.join(tmpRoot, '.gherkin-powertoolsrc');

        const origGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        const origGetConfig = vscode.workspace.getConfiguration;
        const { collection, entries } = createRecordingDiagnosticCollection();

        try {
            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
                ResourceIdentity.isUriUnderRoot(u, folder.uri) ? folder : undefined;
            (vscode.workspace as any).getConfiguration = () => ({
                get: (key: string, defaultValue?: unknown) => (key === 'profile' ? 'strict' : defaultValue),
                inspect: () => undefined
            });

            const configService = new ConfigurationService(collection, {
                load: async wf => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
            });

            // 1. Invalid `profile` on first load must NOT shadow VS Code's valid `strict` profile
            fs.writeFileSync(primaryPath, JSON.stringify({ profile: 'nonexistent-profile' }), 'utf8');
            await configService.loadConfiguration(folder.uri);
            const firstCfg = configService.getConfiguration(folder.uri);
            assert.strictEqual(
                firstCfg.rules['undefined-step'],
                'error',
                'Invalid project profile must not shadow valid VS Code strict profile'
            );

            // 2. Save valid primary config, then trigger 0-byte partial save -> includes [resource] label and preserves snapshot
            fs.writeFileSync(primaryPath, JSON.stringify({ indentation: { steps: 6 } }), 'utf8');
            await configService.loadConfiguration(folder.uri);
            assert.strictEqual(configService.getConfiguration(folder.uri).indentation.steps, 6);

            fs.writeFileSync(primaryPath, '', 'utf8');
            await configService.loadConfiguration(folder.uri);
            const emptyStatus = configService.getLoadStatus(folder.uri);
            assert.strictEqual(emptyStatus?.usingLastValidSnapshot, true);
            assert.strictEqual(emptyStatus?.resource, 'edge-app/.gherkin-powertoolsrc.json');
            assert.ok(emptyStatus?.message?.includes('[edge-app/.gherkin-powertoolsrc.json]'));
            assert.strictEqual(configService.getConfiguration(folder.uri).indentation.steps, 6);

            // 3. Restore valid primary config, add broken lower-precedence alias, then delete primary -> must NOT retain deleted file snapshot
            fs.writeFileSync(primaryPath, JSON.stringify({ indentation: { steps: 6 } }), 'utf8');
            fs.writeFileSync(aliasPath, '{ broken json', 'utf8');
            await configService.loadConfiguration(folder.uri);
            assert.strictEqual(configService.getConfiguration(folder.uri).indentation.steps, 6);

            fs.unlinkSync(primaryPath);
            await configService.loadConfiguration(folder.uri);
            const afterDeleteStatus = configService.getLoadStatus(folder.uri);
            assert.strictEqual(afterDeleteStatus?.category, 'invalid_json');
            assert.strictEqual(afterDeleteStatus?.fileName, '.gherkin-powertoolsrc');
            assert.strictEqual(
                afterDeleteStatus?.usingLastValidSnapshot,
                false,
                'Deleting higher-precedence alias must clear its snapshot instead of keeping deleted overrides'
            );
            assert.strictEqual(
                configService.getConfiguration(folder.uri).indentation.steps,
                DEFAULT_CONFIG.indentation.steps
            );
            assert.ok(entries.size > 0);
        } finally {
            (vscode.workspace as any).getWorkspaceFolder = origGetWorkspaceFolder;
            (vscode.workspace as any).getConfiguration = origGetConfig;
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
