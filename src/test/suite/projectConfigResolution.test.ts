import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    PRIMARY_PROJECT_CONFIG_FILENAME,
    PROJECT_CONFIG_FILENAMES,
    PROJECT_CONFIG_SCHEMA_FILE_MATCH,
    PROJECT_CONFIG_WATCHER_GLOB,
    isProjectConfigFileName,
    isProjectConfigUriForRoot,
    resolveNodeProjectConfig,
    resolveProjectConfigInRoot,
    resolveVsCodeProjectConfig
} from '../../projectConfigResolution';
import { ConfigurationService, DEFAULT_CONFIG } from '../../configuration';
import { DiagnosticEngine } from '../../diagnostics';
import { setAsyncFsAdapterForTesting } from '../../utils/asyncFs';
import { ResourceIdentity } from '../../utils/resourceIdentity';
import { RULES_REGISTRY } from '../../rules';
import { resolveConfiguredFeaturesBaseDir } from '../../frameworks/pytestBddBindings';

function createRecordingDiagnosticCollection(): {
    collection: vscode.DiagnosticCollection;
    entries: Map<string, vscode.Diagnostic[]>;
} {
    const entries = new Map<string, vscode.Diagnostic[]>();
    const collection = {
        name: 'cfg-res-test',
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

suite('Project Configuration File Resolution Test Suite', () => {
    teardown(() => {
        setAsyncFsAdapterForTesting(undefined);
    });

    test('Manifest jsonValidation, watcher glob, and canonical filenames agree in exact precedence order', () => {
        const pkgPath = path.resolve(__dirname, '../../../package.json');
        const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
        const validationEntries = pkg.contributes?.jsonValidation as Array<{ fileMatch: string[]; url: string }>;
        const projectEntry = validationEntries.find(e => e.url === './gherkin-powertools.schema.json');

        assert.ok(projectEntry, 'package.json must declare jsonValidation for ./gherkin-powertools.schema.json');
        assert.deepStrictEqual(
            projectEntry!.fileMatch,
            [...PROJECT_CONFIG_SCHEMA_FILE_MATCH],
            'Manifest fileMatch must match canonical root-scoped PROJECT_CONFIG_SCHEMA_FILE_MATCH'
        );
        assert.strictEqual(PRIMARY_PROJECT_CONFIG_FILENAME, '.gherkin-powertoolsrc.json');
        assert.deepStrictEqual([...PROJECT_CONFIG_FILENAMES], [
            '.gherkin-powertoolsrc.json',
            '.gherkin-powertoolsrc',
            '.gherkin.json',
            '.gherkin'
        ]);
        for (const name of PROJECT_CONFIG_FILENAMES) {
            assert.strictEqual(isProjectConfigFileName(name), true);
            assert.ok(PROJECT_CONFIG_WATCHER_GLOB.includes(name), `Watcher glob must include ${name}`);
        }
        assert.strictEqual(isProjectConfigFileName('other.json'), false);
    });

    test('Normal success case and missing file handling across Node and VS Code loaders', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-res-normal-'));
        try {
            const rootUri = vscode.Uri.file(tmpRoot);

            // Missing file -> null cleanly
            assert.strictEqual(await resolveNodeProjectConfig(tmpRoot), null);
            assert.strictEqual(await resolveVsCodeProjectConfig(rootUri), null);

            // Normal success with primary filename
            const primaryPath = path.join(tmpRoot, PRIMARY_PROJECT_CONFIG_FILENAME);
            fs.writeFileSync(primaryPath, JSON.stringify({ indentation: { steps: 6 } }), 'utf8');

            const nodeCfg = await resolveNodeProjectConfig(tmpRoot);
            const vscodeCfg = await resolveVsCodeProjectConfig(rootUri);

            assert.ok(nodeCfg && vscodeCfg);
            assert.strictEqual(nodeCfg!.fileName, '.gherkin-powertoolsrc.json');
            assert.strictEqual(vscodeCfg!.fileName, '.gherkin-powertoolsrc.json');
            assert.deepStrictEqual(nodeCfg!.parsed, { indentation: { steps: 6 } });
            assert.deepStrictEqual(vscodeCfg!.parsed, { indentation: { steps: 6 } });
            assert.strictEqual(nodeCfg!.shadowedUris, undefined);
        } finally {
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('Multiple aliases follow strict deterministic precedence, promote on deletion, and skip matching directories', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-res-aliases-'));
        const { collection, entries } = createRecordingDiagnosticCollection();
        const origGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        const origGetConfig = vscode.workspace.getConfiguration;

        try {
            const rootUri = vscode.Uri.file(tmpRoot);
            const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'aliases-root', index: 0 };

            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
                ResourceIdentity.isUriUnderRoot(u, rootUri) ? folder : undefined;
            (vscode.workspace as any).getConfiguration = () => ({
                get: () => undefined,
                inspect: () => undefined
            });

            const configService = new ConfigurationService(collection, {
                load: async (wf) => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
            });

            // 1. All 4 aliases present simultaneously -> .gherkin-powertoolsrc.json wins
            fs.writeFileSync(path.join(tmpRoot, '.gherkin-powertoolsrc.json'), JSON.stringify({ indentation: { steps: 1 } }), 'utf8');
            fs.writeFileSync(path.join(tmpRoot, '.gherkin-powertoolsrc'), JSON.stringify({ indentation: { steps: 2 } }), 'utf8');
            fs.writeFileSync(path.join(tmpRoot, '.gherkin.json'), JSON.stringify({ indentation: { steps: 3 } }), 'utf8');
            fs.writeFileSync(path.join(tmpRoot, '.gherkin'), JSON.stringify({ indentation: { steps: 4 } }), 'utf8');

            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 1);
            assert.strictEqual(configService.getActiveProjectConfig(rootUri)?.fileName, '.gherkin-powertoolsrc.json');
            assert.strictEqual(configService.getActiveProjectConfig(rootUri)?.shadowedUris?.length, 3);
            assert.strictEqual(entries.size, 3, 'All 3 shadowed aliases must receive warning diagnostics');

            // 2. Delete .gherkin-powertoolsrc.json -> .gherkin-powertoolsrc takes over cleanly
            fs.unlinkSync(path.join(tmpRoot, '.gherkin-powertoolsrc.json'));
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 2);
            assert.strictEqual(configService.getActiveProjectConfig(rootUri)?.fileName, '.gherkin-powertoolsrc');
            assert.strictEqual(entries.size, 2, 'Promoted alias must clear its old shadow warning');

            // 3. Delete .gherkin-powertoolsrc -> .gherkin.json takes over
            fs.unlinkSync(path.join(tmpRoot, '.gherkin-powertoolsrc'));
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 3);
            assert.strictEqual(configService.getActiveProjectConfig(rootUri)?.fileName, '.gherkin.json');
            assert.strictEqual(entries.size, 1);

            // 4. Delete .gherkin.json -> .gherkin takes over with zero warnings
            fs.unlinkSync(path.join(tmpRoot, '.gherkin.json'));
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, 4);
            assert.strictEqual(configService.getActiveProjectConfig(rootUri)?.fileName, '.gherkin');
            assert.strictEqual(entries.size, 0);

            // 5. Replace .gherkin file with a .gherkin/ directory -> skipped safely, falls back to defaults
            fs.unlinkSync(path.join(tmpRoot, '.gherkin'));
            fs.mkdirSync(path.join(tmpRoot, '.gherkin'));
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(configService.getActiveProjectConfig(rootUri), undefined);
            assert.strictEqual(configService.getConfiguration(rootUri).indentation.steps, DEFAULT_CONFIG.indentation.steps);
            assert.strictEqual(entries.size, 0);
        } finally {
            (vscode.workspace as any).getWorkspaceFolder = origGetWorkspaceFolder;
            (vscode.workspace as any).getConfiguration = origGetConfig;
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('Nested roots isolate project configs cleanly and ignore non-root subdirectory config files', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-res-nested-'));
        const outerDir = path.join(tmpRoot, 'monorepo');
        const nestedRootDir = path.join(outerDir, 'services', 'billing');
        const nonRootSubDir = path.join(outerDir, 'sub');
        fs.mkdirSync(nestedRootDir, { recursive: true });
        fs.mkdirSync(nonRootSubDir, { recursive: true });

        const outerUri = vscode.Uri.file(outerDir);
        const nestedRootUri = vscode.Uri.file(nestedRootDir);
        const outerConfigUri = vscode.Uri.joinPath(outerUri, '.gherkin-powertoolsrc.json');
        const nestedConfigUri = vscode.Uri.joinPath(nestedRootUri, '.gherkin-powertoolsrc');
        const nonRootSubConfigUri = vscode.Uri.file(path.join(nonRootSubDir, '.gherkin-powertoolsrc.json'));

        // Root matching checks (local + remote)
        assert.strictEqual(isProjectConfigUriForRoot(outerConfigUri, outerUri), true);
        assert.strictEqual(isProjectConfigUriForRoot(nestedConfigUri, nestedRootUri), true);
        assert.strictEqual(isProjectConfigUriForRoot(nestedConfigUri, outerUri), false, 'Nested root file must not match outer root');
        assert.strictEqual(isProjectConfigUriForRoot(nonRootSubConfigUri, outerUri), false, 'Subdirectory config must not match workspace root');

        const remoteRoot = vscode.Uri.parse('vscode-remote://ssh-remote+prod/srv/app');
        const remoteConfig = vscode.Uri.parse('vscode-remote://ssh-remote+prod/srv/app/.gherkin.json');
        const remoteNested = vscode.Uri.parse('vscode-remote://ssh-remote+prod/srv/app/nested/.gherkin.json');
        assert.strictEqual(isProjectConfigUriForRoot(remoteConfig, remoteRoot), true);
        assert.strictEqual(isProjectConfigUriForRoot(remoteNested, remoteRoot), false);

        const { collection, entries } = createRecordingDiagnosticCollection();
        const origGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        const origGetConfig = vscode.workspace.getConfiguration;

        try {
            const outerFolder: vscode.WorkspaceFolder = { uri: outerUri, name: 'monorepo', index: 0 };
            const nestedFolder: vscode.WorkspaceFolder = { uri: nestedRootUri, name: 'billing', index: 1 };

            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) => {
                // Deepest root wins (same semantics as VS Code multi-root workspaces)
                if (ResourceIdentity.isUriUnderRoot(u, nestedRootUri)) {
                    return nestedFolder;
                }
                if (ResourceIdentity.isUriUnderRoot(u, outerUri)) {
                    return outerFolder;
                }
                return undefined;
            };
            (vscode.workspace as any).getConfiguration = () => ({
                get: () => undefined,
                inspect: () => undefined
            });

            fs.writeFileSync(outerConfigUri.fsPath, JSON.stringify({ indentation: { steps: 2 } }), 'utf8');
            fs.writeFileSync(nestedConfigUri.fsPath, JSON.stringify({ indentation: { steps: 8 } }), 'utf8');
            fs.writeFileSync(nonRootSubConfigUri.fsPath, JSON.stringify({ indentation: { steps: 99 } }), 'utf8');

            const configService = new ConfigurationService(collection, {
                load: async (wf) => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
            });

            await configService.loadConfiguration(outerUri);
            await configService.loadConfiguration(nestedRootUri);

            const outerFeature = vscode.Uri.file(path.join(outerDir, 'sub', 'a.feature'));
            const nestedFeature = vscode.Uri.file(path.join(nestedRootDir, 'features', 'b.feature'));

            assert.strictEqual(configService.getConfiguration(outerFeature).indentation.steps, 2, 'Subdirectory non-root config must not override outer root');
            assert.strictEqual(configService.getConfiguration(nestedFeature).indentation.steps, 8, 'Nested multi-root folder must resolve its own alias');

            // Removing nested root clears only nested state and leaves outer root intact
            configService.removeWorkspaceFolder(nestedRootUri);
            assert.strictEqual(configService.getActiveProjectConfig(nestedRootUri), undefined);
            assert.strictEqual(configService.getConfiguration(outerFeature).indentation.steps, 2);
            assert.strictEqual(entries.size, 0);
        } finally {
            (vscode.workspace as any).getWorkspaceFolder = origGetWorkspaceFolder;
            (vscode.workspace as any).getConfiguration = origGetConfig;
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('Failure paths: broken or unreadable higher-precedence config does not fall through and clears stale diagnostics on deletion', async () => {
        const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-res-failure-'));
        const { collection, entries } = createRecordingDiagnosticCollection();
        const origGetWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        const origGetConfig = vscode.workspace.getConfiguration;

        try {
            const rootUri = vscode.Uri.file(tmpRoot);
            const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'failure-root', index: 0 };

            (vscode.workspace as any).getWorkspaceFolder = (u: vscode.Uri) =>
                ResourceIdentity.isUriUnderRoot(u, rootUri) ? folder : undefined;
            (vscode.workspace as any).getConfiguration = () => ({
                get: () => undefined,
                inspect: () => undefined
            });

            const configService = new ConfigurationService(collection, {
                load: async (wf) => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
            });

            // 1. Invalid JSON in primary file + valid lower alias -> MUST NOT silently load lower alias!
            const primaryPath = path.join(tmpRoot, '.gherkin-powertoolsrc.json');
            const aliasPath = path.join(tmpRoot, '.gherkin-powertoolsrc');
            fs.writeFileSync(primaryPath, '{ broken json', 'utf8');
            fs.writeFileSync(aliasPath, JSON.stringify({ indentation: { steps: 9 } }), 'utf8');

            await configService.loadConfiguration(rootUri);
            assert.strictEqual(
                configService.getConfiguration(rootUri).indentation.steps,
                DEFAULT_CONFIG.indentation.steps,
                'Invalid higher-precedence file must fall back to VS Code/default settings, not silently load lower alias'
            );
            const primaryDiags = entries.get(ResourceIdentity.getCanonicalUriString(vscode.Uri.file(primaryPath))) ?? [];
            const aliasDiags = entries.get(ResourceIdentity.getCanonicalUriString(vscode.Uri.file(aliasPath))) ?? [];
            assert.strictEqual(primaryDiags.length, 1);
            assert.strictEqual(primaryDiags[0].severity, vscode.DiagnosticSeverity.Error);
            assert.strictEqual(aliasDiags.length, 1);
            assert.strictEqual(aliasDiags[0].severity, vscode.DiagnosticSeverity.Warning);

            // 2. Delete both files -> all stale diagnostics cleared cleanly
            fs.unlinkSync(primaryPath);
            fs.unlinkSync(aliasPath);
            await configService.loadConfiguration(rootUri);
            assert.strictEqual(entries.size, 0, 'Deleting broken and shadowed files must clear all diagnostics');

            // 3. Permission denied (EACCES) on primary file -> reports unreadable error cleanly and never falls through
            setAsyncFsAdapterForTesting({
                stat: async (p: string) => fs.promises.stat(p),
                readFileBuffer: async (p: string) => fs.promises.readFile(p),
                readFileUtf8: async (p: string) => {
                    if (p.endsWith('.gherkin-powertoolsrc.json')) {
                        const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
                        err.code = 'EACCES';
                        throw err;
                    }
                    if (p.endsWith('.gherkin-powertoolsrc')) {
                        return JSON.stringify({ indentation: { steps: 7 } });
                    }
                    const err = new Error('ENOENT') as NodeJS.ErrnoException;
                    err.code = 'ENOENT';
                    throw err;
                }
            });

            await configService.loadConfiguration(rootUri);
            assert.strictEqual(
                configService.getConfiguration(rootUri).indentation.steps,
                DEFAULT_CONFIG.indentation.steps,
                'Unreadable higher-precedence file must not fall through to lower alias'
            );
            const unreadableDiags = entries.get(ResourceIdentity.getCanonicalUriString(vscode.Uri.file(primaryPath))) ?? [];
            assert.strictEqual(unreadableDiags.length, 1);
            assert.ok(unreadableDiags[0].message.includes('Unable to read project configuration'));

            // DiagnosticEngine surfaces both unreadable primary and shadowed alias cleanly
            const origFolders = vscode.workspace.workspaceFolders;
            Object.defineProperty(vscode.workspace, 'workspaceFolders', { value: [folder], configurable: true });
            try {
                const report = await new DiagnosticEngine().collectDiagnostics();
                assert.ok(report.projectConfigStatus.includes('Present & Unreadable (EACCES)'));
                assert.ok(report.projectConfigStatus.includes('shadowed: .gherkin-powertoolsrc'));
                assert.ok(report.warnings.some(w => w.includes('Multiple project configuration aliases')));
            } finally {
                Object.defineProperty(vscode.workspace, 'workspaceFolders', { value: origFolders, configurable: true });
            }
        } finally {
            setAsyncFsAdapterForTesting(undefined);
            (vscode.workspace as any).getWorkspaceFolder = origGetWorkspaceFolder;
            (vscode.workspace as any).getConfiguration = origGetConfig;
            fs.rmSync(tmpRoot, { recursive: true, force: true });
        }
    });

    test('Pure resolver supports remote URIs and classifies directories, missing, and unreadable entries cleanly', async () => {
        const remoteRoot = vscode.Uri.parse('vscode-remote://ssh-remote+box/srv/project');
        const resolved = await resolveProjectConfigInRoot(remoteRoot, async (_uri, fileName) => {
            if (fileName === '.gherkin-powertoolsrc.json') {
                return { kind: 'directory' };
            }
            if (fileName === '.gherkin-powertoolsrc') {
                return { kind: 'missing' };
            }
            if (fileName === '.gherkin.json') {
                return { kind: 'ok', content: JSON.stringify({ profile: 'strict' }) };
            }
            return { kind: 'ok', content: JSON.stringify({ profile: 'minimal' }) };
        });

        assert.ok(resolved);
        assert.strictEqual(resolved!.fileName, '.gherkin.json');
        assert.deepStrictEqual(resolved!.parsed, { profile: 'strict' });
        assert.strictEqual(resolved!.uri?.toString(true), 'vscode-remote://ssh-remote+box/srv/project/.gherkin.json');
        assert.strictEqual(resolved!.shadowedUris?.length, 1);
        assert.strictEqual(resolved!.shadowedUris?.[0].toString(true), 'vscode-remote://ssh-remote+box/srv/project/.gherkin');
    });

    test('Remote disconnect or root EACCES never fabricates shadowedUris for non-existent aliases, schema aligns with RULES_REGISTRY, and .pytest.ini is recognized', async () => {
        const remoteRoot = vscode.Uri.parse('vscode-remote://ssh-remote+box/srv/project');
        const resolved = await resolveProjectConfigInRoot(remoteRoot, async () => ({
            kind: 'io_error',
            code: 'Unavailable',
            message: 'Remote host disconnected',
            isRemote: true
        }));

        assert.ok(resolved);
        assert.strictEqual(resolved!.errorCategory, 'io_error');
        assert.strictEqual(
            resolved!.shadowedUris,
            undefined,
            'Access/IO errors on lower-precedence aliases must never emit bogus shadowed-alias warnings'
        );

        // Verify gherkin-powertools.schema.json has no duplicate rule keys and matches RULES_REGISTRY
        const schemaPath = path.resolve(__dirname, '../../../gherkin-powertools.schema.json');
        const rawSchemaText = fs.readFileSync(schemaPath, 'utf8');
        const lastPropsIdx = rawSchemaText.lastIndexOf('"properties"');
        assert.ok(lastPropsIdx > 0, 'Expected rules.properties block in gherkin-powertools.schema.json');
        const rulesBlock = rawSchemaText.slice(lastPropsIdx);
        const rawRuleKeys = Array.from(rulesBlock.matchAll(/^\s*"([a-z0-9-]+)"\s*:/gm))
            .map(m => m[1])
            .filter(k => k !== 'properties');
        assert.strictEqual(
            rawRuleKeys.length,
            new Set(rawRuleKeys).size,
            'gherkin-powertools.schema.json must not contain duplicate rule property keys'
        );
        const parsedSchema = JSON.parse(rawSchemaText);
        const schemaRuleKeys = new Set(Object.keys(parsedSchema.properties.rules.properties));
        for (const ruleId of Object.keys(RULES_REGISTRY)) {
            assert.ok(schemaRuleKeys.has(ruleId), `Schema rules.properties must include RULES_REGISTRY key "${ruleId}"`);
        }
        for (const schemaRule of schemaRuleKeys) {
            assert.ok(
                Object.prototype.hasOwnProperty.call(RULES_REGISTRY, schemaRule),
                `Schema rules.properties key "${schemaRule}" must exist in RULES_REGISTRY`
            );
        }

        // Verify .pytest.ini is recognized in static pytest-bdd config precedence
        const baseDir = resolveConfiguredFeaturesBaseDir([
            { fileName: '.pytest.ini', content: '[pytest]\nbdd_features_base_dir = specs/features\n' }
        ]);
        assert.strictEqual(baseDir?.value, 'specs/features');
        assert.strictEqual(baseDir?.sourceFile, '.pytest.ini');
    });
});
