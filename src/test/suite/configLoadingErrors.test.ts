import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationService, DEFAULT_CONFIG } from '../../configuration';
import {
    classifyConfigFsError,
    extractJsonParseLocation,
    resolveVsCodeProjectConfig
} from '../../projectConfigResolution';
import {
    clearBehaveProjectConfigCache,
    loadBehaveProjectConfigWithStatusAsync
} from '../../behaveConfig';
import { DiagnosticEngine } from '../../diagnostics';
import { setAsyncFsAdapterForTesting } from '../../utils/asyncFs';
import { ResourceIdentity } from '../../utils/resourceIdentity';

function createRecordingDiagnosticCollection(): {
    collection: vscode.DiagnosticCollection;
    entries: Map<string, vscode.Diagnostic[]>;
} {
    const entries = new Map<string, vscode.Diagnostic[]>();
    const collection = {
        name: 'cfg002-test',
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

suite('CFG-002: Configuration Loading Error Handling Test Suite', () => {
    teardown(() => {
        setAsyncFsAdapterForTesting(undefined);
        clearBehaveProjectConfigCache();
    });

    test('Error classifier distinguishes missing, directory, permission, and remote/IO failures accurately', () => {
        const enoent = Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' });
        const eisdir = Object.assign(new Error('EISDIR: illegal operation on a directory'), { code: 'EISDIR' });
        const eacces = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        const remotePerm = vscode.FileSystemError.NoPermissions('cannot access remote file');
        const remoteUnavail = vscode.FileSystemError.Unavailable('SSH host disconnected');
        const eio = Object.assign(new Error('EIO: input/output error'), { code: 'EIO' });

        assert.deepStrictEqual(classifyConfigFsError(enoent), { kind: 'missing' });
        assert.deepStrictEqual(classifyConfigFsError(eisdir), { kind: 'directory' });

        const permLocal = classifyConfigFsError(eacces, false);
        assert.strictEqual(permLocal.kind, 'permission');
        assert.strictEqual(permLocal.kind === 'permission' && permLocal.code, 'EACCES');

        const permRemote = classifyConfigFsError(remotePerm, true);
        assert.strictEqual(permRemote.kind, 'permission');
        assert.strictEqual(permRemote.kind === 'permission' && permRemote.isRemote, true);

        const ioRemote = classifyConfigFsError(remoteUnavail, true);
        assert.strictEqual(ioRemote.kind, 'io_error');
        assert.strictEqual(ioRemote.kind === 'io_error' && ioRemote.isRemote, true);

        const ioLocal = classifyConfigFsError(eio, false);
        assert.strictEqual(ioLocal.kind, 'io_error');
        assert.strictEqual(ioLocal.kind === 'io_error' && ioLocal.code, 'EIO');

        // JSON syntax error line/column extraction
        const sample = '{\n  "indentation": {\n    "steps": }\n}';
        const locLineCol = extractJsonParseLocation(sample, 'Unexpected token } in JSON at line 3 column 14');
        assert.deepStrictEqual(locLineCol, { line: 2, col: 13 });
        const locPos = extractJsonParseLocation(sample, 'Unexpected token } in JSON at position 34');
        assert.strictEqual(locPos.line, 2);
    });

    test('Normal success, malformed JSON, schema error, and deleted file transitions keep diagnostics and status consistent', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg002-lifecycle-'));
        const { collection, entries } = createRecordingDiagnosticCollection();
        const warns: string[] = [];

        const origGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        const origGetConfig = vscode.workspace.getConfiguration;
        const origWarn = vscode.window.showWarningMessage;

        try {
            const rootUri = vscode.Uri.file(tmpRoot);
            const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'cfg002-root', index: 0 };
            const configPath = path.join(tmpRoot, '.gherkin-powertoolsrc.json');
            const configUri = vscode.Uri.file(configPath);
            const canonicalConfigKey = ResourceIdentity.getCanonicalUriString(configUri);

            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
                ResourceIdentity.isUriUnderRoot(u, rootUri) ? folder : undefined;
            (vscode.workspace as any).getConfiguration = () => ({
                get: () => undefined,
                inspect: (key: string) => (key === 'tags.format' ? { workspaceValue: 'singleLine' } : undefined)
            });
            (vscode.window as any).showWarningMessage = (msg: string) => {
                warns.push(msg);
                return Promise.resolve(undefined);
            };

            const configService = new ConfigurationService(collection, {
                load: async (wf) => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
            });

            // 1. Missing file -> not_found, zero diagnostics, zero warning toasts, workspace settings intact
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getLoadStatus(rootUri).category, 'not_found');
            assert.strictEqual(configService.getConfiguration(rootUri).tags.format, 'singleLine');
            assert.strictEqual(entries.size, 0);
            assert.strictEqual(warns.length, 0);

            // 2. Normal success -> ok, project override applies, zero diagnostics
            fs.writeFileSync(configPath, JSON.stringify({ indentation: { steps: 6 } }, null, 2), 'utf8');
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getLoadStatus(rootUri).category, 'ok');
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 6);
            assert.strictEqual(configService.getConfiguration(rootUri).tags.format, 'singleLine');
            assert.strictEqual(entries.size, 0);
            assert.strictEqual(warns.length, 0);

            // 3. Malformed JSON after valid load -> invalid_json, actionable diagnostic, retains last valid snapshot (CFG-003)
            fs.writeFileSync(configPath, '{\n  "indentation": {\n    "steps": }\n}', 'utf8');
            await configService.loadConfiguration(rootUri);
            const jsonStatus = configService.getLoadStatus(rootUri);
            assert.strictEqual(jsonStatus.category, 'invalid_json');
            assert.strictEqual(jsonStatus.usingLastValidSnapshot, true);
            assert.ok(jsonStatus.message?.includes('Invalid JSON'));
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 6);
            assert.strictEqual(configService.getConfiguration(rootUri).tags.format, 'singleLine');
            const jsonDiags = entries.get(canonicalConfigKey) ?? [];
            assert.strictEqual(jsonDiags.length, 1);
            assert.strictEqual(jsonDiags[0].code, 'config-invalid-json');
            assert.strictEqual(jsonDiags[0].source, 'Gherkin PowerTools');
            assert.strictEqual(warns.length, 0, 'Syntax errors use inline diagnostics without spamming access-error toasts');

            // 4. Non-object JSON literal (e.g. JSON array) -> schema_error (not misclassified as invalid_json)
            fs.writeFileSync(configPath, '[]', 'utf8');
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getLoadStatus(rootUri).category, 'schema_error');
            assert.strictEqual(configService.getLoadStatus(rootUri).usingLastValidSnapshot, true);
            const arrDiags = entries.get(canonicalConfigKey) ?? [];
            assert.strictEqual(arrDiags.length, 1);
            assert.strictEqual(arrDiags[0].code, 'config-schema-error');

            // 5. Schema validation error after valid load -> schema_error, retains last valid snapshot atomically
            fs.writeFileSync(
                configPath,
                JSON.stringify({ indentation: { steps: 'bad' }, tables: { alignToKeyword: false } }, null, 2),
                'utf8'
            );
            await configService.loadConfiguration(rootUri);
            const schemaStatus = configService.getLoadStatus(rootUri);
            assert.strictEqual(schemaStatus.category, 'schema_error');
            assert.strictEqual(schemaStatus.schemaErrorCount, 1);
            assert.strictEqual(schemaStatus.usingLastValidSnapshot, true);
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 6);
            assert.strictEqual(configService.getConfiguration(rootUri).tables.alignToKeyword, DEFAULT_CONFIG.tables.alignToKeyword);

            // DiagnosticEngine surfaces schema errors cleanly
            const origFolders = vscode.workspace.workspaceFolders;
            Object.defineProperty(vscode.workspace, 'workspaceFolders', { value: [folder], configurable: true });
            try {
                const report = await new DiagnosticEngine().collectDiagnostics();
                assert.ok(report.projectConfigStatus.includes('Present & Schema Errors (1 issue)'));
                assert.ok(report.warnings.some(w => w.includes('schema validation error')));
            } finally {
                Object.defineProperty(vscode.workspace, 'workspaceFolders', { value: origFolders, configurable: true });
            }

            // 6. Deleted file -> transitions cleanly to not_found with zero stale diagnostics
            fs.unlinkSync(configPath);
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getLoadStatus(rootUri).category, 'not_found');
            assert.strictEqual(entries.size, 0);
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, DEFAULT_CONFIG.indentation.steps);
            assert.strictEqual(configService.getConfiguration(rootUri).tables.alignToKeyword, DEFAULT_CONFIG.tables.alignToKeyword);
        } finally {
            (vscode.workspace as any).getWorkspaceFolder = origGetWorkspaceFolder;
            (vscode.workspace as any).getConfiguration = origGetConfig;
            (vscode.window as any).showWarningMessage = origWarn;
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('EACCES permission failure avoids silent fallback, deduplicates notification, and recovers when permissions return', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg002-eacces-'));
        const { collection, entries } = createRecordingDiagnosticCollection();
        const warns: string[] = [];

        const origGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        const origGetConfig = vscode.workspace.getConfiguration;
        const origWarn = vscode.window.showWarningMessage;

        try {
            const rootUri = vscode.Uri.file(tmpRoot);
            const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'eacces-root', index: 0 };
            const configPath = path.join(tmpRoot, '.gherkin-powertoolsrc.json');
            const configUri = vscode.Uri.file(configPath);
            const canonicalConfigKey = ResourceIdentity.getCanonicalUriString(configUri);

            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
                ResourceIdentity.isUriUnderRoot(u, rootUri) ? folder : undefined;
            (vscode.workspace as any).getConfiguration = () => ({
                get: () => undefined,
                inspect: (key: string) => (key === 'indentation.steps' ? { workspaceValue: 2 } : undefined)
            });
            (vscode.window as any).showWarningMessage = (msg: string) => {
                warns.push(msg);
                return Promise.resolve(undefined);
            };

            let allowRead = false;
            setAsyncFsAdapterForTesting({
                stat: async (p: string) => fs.promises.stat(p),
                readFileBuffer: async (p: string) => fs.promises.readFile(p),
                readFileUtf8: async (p: string) => {
                    if (p.endsWith('.gherkin-powertoolsrc.json')) {
                        if (!allowRead) {
                            throw Object.assign(new Error(`EACCES: permission denied, open '${p}'`), { code: 'EACCES' });
                        }
                        return JSON.stringify({ indentation: { steps: 8 } });
                    }
                    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
                }
            });

            const configService = new ConfigurationService(collection, {
                load: async (wf) => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
            });

            // 1. EACCES -> permission category, error diagnostic, 1 actionable warning toast, safe effective workspace config
            await configService.loadConfiguration(rootUri);
            const status = configService.getLoadStatus(rootUri);
            assert.strictEqual(status.category, 'permission');
            assert.strictEqual(status.code, 'EACCES');
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 2, 'Safe effective config preserves VS Code setting');
            const diags = entries.get(canonicalConfigKey) ?? [];
            assert.strictEqual(diags.length, 1);
            assert.strictEqual(diags[0].code, 'config-permission-error');
            assert.strictEqual(warns.length, 1, 'Access failure must notify user instead of falling back silently');

            // 2. Repeated reload under same EACCES does not spam duplicate notifications
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(warns.length, 1, 'Repeated identical access failure must be deduplicated');

            // 3. Permissions restored -> recovers to ok, clears diagnostics, loads project value
            allowRead = true;
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getLoadStatus(rootUri).category, 'ok');
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 8);
            assert.strictEqual(entries.size, 0);
        } finally {
            setAsyncFsAdapterForTesting(undefined);
            (vscode.workspace as any).getWorkspaceFolder = origGetWorkspaceFolder;
            (vscode.workspace as any).getConfiguration = origGetConfig;
            (vscode.window as any).showWarningMessage = origWarn;
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('Remote filesystem errors and unexpected loader throws are classified and reported instead of silently swallowed', async () => {
        const { collection, entries } = createRecordingDiagnosticCollection();
        const warns: string[] = [];

        const origGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        const origGetConfig = vscode.workspace.getConfiguration;
        const origWarn = vscode.window.showWarningMessage;

        const remoteRoot = vscode.Uri.parse('vscode-remote://ssh-remote+prod/srv/app');
        const remoteFolder: vscode.WorkspaceFolder = { uri: remoteRoot, name: 'remote-app', index: 0 };

        try {
            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
                ResourceIdentity.isUriUnderRoot(u, remoteRoot) ? remoteFolder : undefined;
            (vscode.workspace as any).getConfiguration = () => ({
                get: () => undefined,
                inspect: () => undefined
            });
            (vscode.window as any).showWarningMessage = (msg: string) => {
                warns.push(msg);
                return Promise.resolve(undefined);
            };

            // 1. Loader throws a remote Unavailable error -> ConfigurationService classifies as io_error (not not_found!)
            const throwingRemoteService = new ConfigurationService(collection, {
                load: async () => {
                    throw vscode.FileSystemError.Unavailable('Remote SSH connection dropped');
                }
            });

            await throwingRemoteService.loadConfiguration(remoteRoot);
            const remoteIoStatus = throwingRemoteService.getLoadStatus(remoteRoot);
            assert.strictEqual(remoteIoStatus.category, 'io_error');
            assert.strictEqual(remoteIoStatus.isRemote, true);
            assert.ok(remoteIoStatus.message?.includes('remote project configuration'));
            assert.strictEqual(throwingRemoteService.getConfiguration(remoteRoot).indentation.steps, DEFAULT_CONFIG.indentation.steps);
            assert.strictEqual(entries.size, 1);
            const ioDiag = Array.from(entries.values())[0][0];
            assert.strictEqual(ioDiag.code, 'config-io-error');
            assert.strictEqual(warns.length, 1);

            // 2. Loader throws remote NoPermissions error -> classified as permission
            entries.clear();
            warns.length = 0;
            const throwingPermService = new ConfigurationService(collection, {
                load: async () => {
                    throw vscode.FileSystemError.NoPermissions('Remote permission denied');
                }
            });
            await throwingPermService.loadConfiguration(remoteRoot);
            const remotePermStatus = throwingPermService.getLoadStatus(remoteRoot);
            assert.strictEqual(remotePermStatus.category, 'permission');
            assert.strictEqual(remotePermStatus.isRemote, true);
            assert.strictEqual(entries.size, 1);
            const permDiag = Array.from(entries.values())[0][0];
            assert.strictEqual(permDiag.code, 'config-permission-error');
            assert.strictEqual(warns.length, 1);
        } finally {
            (vscode.workspace as any).getWorkspaceFolder = origGetWorkspaceFolder;
            (vscode.workspace as any).getConfiguration = origGetConfig;
            (vscode.window as any).showWarningMessage = origWarn;
        }
    });

    test('Native Behave config loader distinguishes EACCES from missing and does not cache access failures', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg002-behave-'));
        try {
            clearBehaveProjectConfigCache();
            let blockIni = true;
            setAsyncFsAdapterForTesting({
                stat: async (p: string) => fs.promises.stat(p),
                readFileBuffer: async (p: string) => fs.promises.readFile(p),
                readFileUtf8: async (p: string) => {
                    if (p.endsWith('behave.ini')) {
                        if (blockIni) {
                            throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
                        }
                        return '[behave]\npaths = custom_features\n';
                    }
                    if (p.endsWith('setup.cfg')) {
                        return '[behave]\npaths = fallback_features\n';
                    }
                    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
                }
            });

            // 1. EACCES on behave.ini must return error status (NOT fall through to setup.cfg!)
            const errOutcome = await loadBehaveProjectConfigWithStatusAsync(tmpRoot);
            assert.strictEqual(errOutcome.status, 'error');
            if (errOutcome.status === 'error') {
                assert.strictEqual(errOutcome.error.category, 'permission');
                assert.strictEqual(errOutcome.error.code, 'EACCES');
            }

            // 2. Access failure must not poison cache: once readable, loads behave.ini immediately
            blockIni = false;
            const okOutcome = await loadBehaveProjectConfigWithStatusAsync(tmpRoot);
            assert.strictEqual(okOutcome.status, 'ok');
            if (okOutcome.status === 'ok') {
                assert.deepStrictEqual(okOutcome.config.paths, ['custom_features']);
            }
        } finally {
            setAsyncFsAdapterForTesting(undefined);
            clearBehaveProjectConfigCache();
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });
});
