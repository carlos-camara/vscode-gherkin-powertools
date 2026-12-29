import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as sinon from 'sinon';
import {
    ConfigurationLoader,
    ConfigurationService,
    ProjectConfiguration,
    findConfigKeyRange,
    openConfigurationSafely,
    redactConfigErrorText,
    validateAndMergeConfig
} from '../../configuration';
import { resolveVsCodeProjectConfig } from '../../projectConfigResolution';

function createMemoryDiagnostics() {
    const entries = new Map<string, readonly vscode.Diagnostic[]>();
    const collection = {
        name: 'cfg-msg-test',
        set: (uri: vscode.Uri, diags: readonly vscode.Diagnostic[] | undefined) => {
            if (!diags || diags.length === 0) {
                entries.delete(uri.toString());
            } else {
                entries.set(uri.toString(), [...diags]);
            }
        },
        delete: (uri: vscode.Uri) => entries.delete(uri.toString()),
        clear: () => entries.clear(),
        forEach: () => undefined,
        get: (uri: vscode.Uri) => entries.get(uri.toString()) ?? [],
        has: (uri: vscode.Uri) => entries.has(uri.toString()),
        dispose: () => entries.clear()
    } as unknown as vscode.DiagnosticCollection;
    return { collection, entries };
}

suite('Configuration Validation Messages & Safe Navigation Test Suite', () => {
    let sandbox: sinon.SinonSandbox;
    let tmpDir: string;

    setup(() => {
        sandbox = sinon.createSandbox();
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfg-msg-'));
    });

    teardown(() => {
        sandbox.restore();
        fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    test('Normal success case: valid project configuration produces zero errors and applies all overrides cleanly', async () => {
        const configPath = path.join(tmpDir, '.gherkin-powertoolsrc.json');
        const validConfig = {
            profile: 'team',
            indentation: { steps: 2 },
            emptyLines: { betweenScenarios: 2 },
            formatter: { enabled: true },
            linter: { enabled: true },
            rules: {
                'unsupported-step-matcher': 'warning',
                'oversized-feature': 'info'
            },
            behave: {
                stepGlobs: ['**/steps/**/*.py'],
                execution: { executable: 'poetry', arguments: ['run', 'behave'] }
            }
        };
        fs.writeFileSync(configPath, JSON.stringify(validConfig, null, 2), 'utf8');

        const rootUri = vscode.Uri.file(tmpDir);
        const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'billing-service', index: 0 };
        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').returns(folder);

        const { collection, entries } = createMemoryDiagnostics();
        const loader: ConfigurationLoader = {
            load: async (wf) => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
        };
        const service = new ConfigurationService(collection, loader);

        await service.loadConfiguration(rootUri);
        const cfg = service.getConfiguration(rootUri);
        const status = service.getLoadStatus(rootUri);

        assert.strictEqual(status.category, 'ok');
        assert.strictEqual(status.validationErrors, undefined);
        assert.strictEqual(entries.size, 0);
        assert.strictEqual(cfg.indentation.steps, 2);
        assert.strictEqual(cfg.emptyLines.betweenScenarios, 2);
        assert.strictEqual(cfg.rules['unsupported-step-matcher'], 'warning');
        assert.strictEqual(cfg.rules['oversized-feature'], 'info');
        assert.strictEqual(cfg.behave.execution.executable, 'poetry');
        assert.deepStrictEqual(cfg.behave.execution.arguments, ['run', 'behave']);
    });

    test('Unknown keys include resource, full dotted path, and expected keys without leaking secret values', () => {
        const secretValue = ['sk', 'live', 'SyntheticFixture987654'].join('_');
        const { errors, config } = validateAndMergeConfig(
            {
                unknownTop: { apiKey: secretValue },
                indentation: { steps: 2, tabSize: secretValue },
                behave: {
                    execution: {
                        executable: 'behave',
                        apiToken: secretValue
                    }
                },
                rules: {
                    'made-up-rule': secretValue
                }
            },
            undefined,
            { resource: 'checkout/.gherkin-powertoolsrc.json' }
        );

        assert.strictEqual(errors.length, 4);
        assert.strictEqual(config.indentation.steps, 2, 'Valid sibling properties must still apply');

        const byPath = new Map(errors.map(e => [e.path, e]));
        assert.ok(byPath.has('unknownTop'));
        assert.match(byPath.get('unknownTop')!.message, /\[checkout\/\.gherkin-powertoolsrc\.json\]/);
        assert.match(byPath.get('unknownTop')!.message, /expected one of:/i);

        assert.ok(byPath.has('indentation.tabSize'));
        assert.match(byPath.get('indentation.tabSize')!.message, /Unknown key "indentation\.tabSize": expected steps\./);

        assert.ok(byPath.has('behave.execution.apiToken'));
        assert.match(byPath.get('behave.execution.apiToken')!.message, /Unknown key "behave\.execution\.apiToken": expected one of: executable, arguments\./);

        assert.ok(byPath.has('rules.made-up-rule'));
        assert.match(byPath.get('rules.made-up-rule')!.message, /Unknown rule "rules\.made-up-rule": expected a registered rule ID/i);

        for (const err of errors) {
            assert.strictEqual(err.message.includes(secretValue), false, 'Validation error must never expose raw secret values');
            assert.strictEqual(err.expected.includes(secretValue), false);
        }
    });

    test('Wrong types and out-of-range integers report resource, dotted key, expected value, and safe type without exposing secrets', () => {
        const secretToken = 'Bearer eyJhbGciOiJIUzI1NiJ9.supersecretpayload';
        const { errors, config } = validateAndMergeConfig(
            {
                profile: 'token=my-prod-secret',
                indentation: { steps: 99 },
                emptyLines: { betweenScenarios: -1 },
                formatter: { enabled: secretToken },
                behave: { stepGlobs: 'password=hunter2' }
            },
            undefined,
            { resource: 'payments/.gherkin-powertoolsrc.json' }
        );

        assert.strictEqual(errors.length, 5);
        // Invalid fields fall back safely to defaults
        assert.strictEqual(config.indentation.steps, 4);
        assert.strictEqual(config.emptyLines.betweenScenarios, 1);
        assert.strictEqual(config.formatter.enabled, true);

        const byPath = new Map(errors.map(e => [e.path, e]));
        assert.match(byPath.get('profile')!.message, /\[payments\/\.gherkin-powertoolsrc\.json\] Invalid "profile": expected one of: custom, strict, team, minimal, legacy \(received string\)\./);
        assert.match(byPath.get('indentation.steps')!.message, /Invalid "indentation\.steps": expected an integer between 0 and 8 \(received integer\)\./);
        assert.match(byPath.get('emptyLines.betweenScenarios')!.message, /Invalid "emptyLines\.betweenScenarios": expected an integer between 0 and 3 \(received integer\)\./);
        assert.match(byPath.get('formatter.enabled')!.message, /Invalid "formatter\.enabled": expected a boolean \(true or false\) \(received string\)\./);
        assert.match(byPath.get('behave.stepGlobs')!.message, /Invalid "behave\.stepGlobs": expected an array of strings \(received string\)\./);

        for (const err of errors) {
            assert.strictEqual(err.message.includes('my-prod-secret'), false);
            assert.strictEqual(err.message.includes('supersecretpayload'), false);
            assert.strictEqual(err.message.includes('hunter2'), false);
        }

        // Also verify parseError/readError redaction strips credentials cleanly
        const syntheticKey = ['sk', 'live', 'SyntheticKey123456'].join('_');
        const rawErr = `Unexpected token at "api_key": "${syntheticKey}" password=hunter2 Bearer abcdef123456`;
        const redacted = redactConfigErrorText(rawErr);
        assert.strictEqual(redacted.includes(syntheticKey), false);
        assert.strictEqual(redacted.includes('hunter2'), false);
        assert.strictEqual(redacted.includes('abcdef123456'), false);
        assert.match(redacted, /<redacted/);
    });

    test('Multiple errors highlight exact section-scoped lines, summarize concisely, and keep state consistent', async () => {
        const configPath = path.join(tmpDir, '.gherkin-powertoolsrc.json');
        const configUri = vscode.Uri.file(configPath);
        const content = [
            '{',
            '  "formatter": {',
            '    "enabled": true',
            '  },',
            '  "linter": {',
            '    "enabled": "not-a-bool"',
            '  },',
            '  "indentation": {',
            '    "steps": 12',
            '  },',
            '  "tags": {',
            '    "format": "invalid",',
            '    "extraKey": true',
            '  },',
            '  "behave": {',
            '    "unknownBehave": 1',
            '  }',
            '}'
        ].join('\n');
        fs.writeFileSync(configPath, content, 'utf8');

        // Section-scoped lookup must locate linter.enabled on line 5 (0-based), NOT formatter.enabled on line 2
        const linterEnabledRange = findConfigKeyRange(content, 'linter.enabled', 'enabled');
        assert.strictEqual(linterEnabledRange.start.line, 5, 'findConfigKeyRange must resolve linter.enabled inside the linter block');

        const rootUri = vscode.Uri.file(tmpDir);
        const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'orders-app', index: 0 };
        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').returns(folder);

        const { collection, entries } = createMemoryDiagnostics();
        const loader: ConfigurationLoader = {
            load: async (wf) => (wf ? resolveVsCodeProjectConfig(wf.uri) : null)
        };
        const service = new ConfigurationService(collection, loader);

        await service.loadConfiguration(rootUri);
        const status = service.getLoadStatus(rootUri);
        const diags = entries.get(configUri.toString()) ?? [];

        assert.strictEqual(status.category, 'schema_error');
        assert.strictEqual(status.resource, 'orders-app/.gherkin-powertoolsrc.json');
        assert.strictEqual(status.schemaErrorCount, 5);
        assert.strictEqual(status.validationErrors?.length, 5);
        assert.strictEqual(diags.length, 5);

        const linterDiag = diags.find(d => d.message.includes('"linter.enabled"'));
        assert.ok(linterDiag, 'Diagnostic for linter.enabled must exist');
        assert.strictEqual(linterDiag!.range.start.line, 5, 'Diagnostic must point to linter.enabled line, not formatter.enabled');
        assert.match(status.message || '', /\[orders-app\/\.gherkin-powertoolsrc\.json\] 5 validation errors/);
        assert.match(status.message || '', /\+2 more/);

        // Safe navigation opens the file directly at the first failing key
        const openDocStub = sandbox.stub(vscode.workspace, 'openTextDocument').resolves({
            uri: configUri,
            lineCount: content.split('\n').length,
            lineAt: (line: number) => ({ text: content.split('\n')[line] ?? '' })
        } as unknown as vscode.TextDocument);
        const showDocStub = sandbox.stub(vscode.window, 'showTextDocument').resolves(undefined as unknown as vscode.TextEditor);

        const opened = await service.openProjectConfig(rootUri);
        assert.strictEqual(opened, true);
        assert.strictEqual(openDocStub.callCount, 1);
        assert.strictEqual(showDocStub.callCount, 1);
        const showOpts = showDocStub.firstCall.args[1] as vscode.TextDocumentShowOptions;
        assert.strictEqual(showOpts.selection?.start.line, 5, 'openProjectConfig should jump directly to the first invalid key');
    });

    test('Failure paths: safe config navigation blocks disallowed URI schemes and access failure toasts offer Open Config', async () => {
        const openDocStub = sandbox.stub(vscode.workspace, 'openTextDocument');
        const showDocStub = sandbox.stub(vscode.window, 'showTextDocument');

        assert.strictEqual(await openConfigurationSafely(undefined), false);
        assert.strictEqual(await openConfigurationSafely(vscode.Uri.parse('https://evil.example/config.json')), false);
        assert.strictEqual(await openConfigurationSafely(vscode.Uri.parse('javascript:alert(1)')), false);
        assert.strictEqual(await openConfigurationSafely(vscode.Uri.parse('command:workbench.action.terminal.new')), false);
        assert.strictEqual(openDocStub.callCount, 0, 'Disallowed schemes must never invoke openTextDocument');
        assert.strictEqual(showDocStub.callCount, 0, 'Disallowed schemes must never invoke showTextDocument');

        // Access failure notification offers "Open Config" and navigates safely when chosen
        const rootUri = vscode.Uri.file(tmpDir);
        const configUri = vscode.Uri.file(path.join(tmpDir, '.gherkin-powertoolsrc.json'));
        const folder: vscode.WorkspaceFolder = { uri: rootUri, name: 'secure-app', index: 0 };
        sandbox.stub(vscode.workspace, 'getWorkspaceFolder').returns(folder);

        const showWarnStub = sandbox.stub(vscode.window, 'showWarningMessage').resolves('Open Config' as unknown as vscode.MessageItem);
        openDocStub.resolves({
            uri: configUri,
            lineCount: 1,
            lineAt: () => ({ text: '{}' })
        } as unknown as vscode.TextDocument);
        showDocStub.resolves(undefined as unknown as vscode.TextEditor);

        const { collection } = createMemoryDiagnostics();
        const failingLoader: ConfigurationLoader = {
            load: async (): Promise<ProjectConfiguration> => ({
                content: '',
                parsed: null,
                uri: configUri,
                fileName: '.gherkin-powertoolsrc.json',
                errorCategory: 'permission',
                readErrorCode: 'EACCES',
                readError: 'EACCES permission denied password=leakme'
            })
        };
        const service = new ConfigurationService(collection, failingLoader);
        await service.loadConfiguration(rootUri);
        // Allow toast promise microtask to resolve
        await new Promise(resolve => setTimeout(resolve, 20));

        assert.strictEqual(showWarnStub.callCount, 1);
        assert.strictEqual(showWarnStub.firstCall.args[1], 'Open Config', 'Access failure warning should offer Open Config action');
        assert.strictEqual(String(showWarnStub.firstCall.args[0]).includes('leakme'), false, 'Toast message must redact secret-like tokens');
        assert.match(String(showWarnStub.firstCall.args[0]), /\[secure-app\/\.gherkin-powertoolsrc\.json\]/);
        assert.strictEqual(showDocStub.callCount, 1, 'Selecting Open Config should navigate to the config file safely');
    });

    test('redactConfigErrorText redacts credentialed URLs, token prefixes, and local home paths; findConfigKeyRange handles minified JSON', () => {
        const raw =
            'EACCES: open C:\\Users\\alice\\repo\\.gherkin-powertoolsrc.json https://dev:superpass@git.example.com ' +
            'AKIAIOSFODNN7EXAMPLE glpat-AbCdEfGhIjKlMnOpQrSt npm_1234567890abcdef1234 sk-secretkey1234567890 /home/bob/proj';
        const redacted = redactConfigErrorText(raw);
        assert.strictEqual(redacted.includes('alice'), false, 'Windows user home must be redacted');
        assert.strictEqual(redacted.includes('bob'), false, 'POSIX user home must be redacted');
        assert.strictEqual(redacted.includes('superpass'), false, 'URL credentials must be redacted');
        assert.strictEqual(redacted.includes('AKIAIOSFODNN7EXAMPLE'), false, 'AWS key must be redacted');
        assert.strictEqual(redacted.includes('glpat-'), false, 'GitLab token must be redacted');
        assert.strictEqual(redacted.includes('npm_123456'), false, 'npm token must be redacted');
        assert.strictEqual(redacted.includes('sk-secretkey'), false, 'sk- key must be redacted');

        const minified = '{"formatter":{"enabled":true},"linter":{"enabled":"bad"}}';
        const linterEnabledRange = findConfigKeyRange(minified, 'linter.enabled');
        const expectedCol = minified.indexOf('"enabled"', minified.indexOf('"linter"'));
        assert.strictEqual(linterEnabledRange.start.line, 0);
        assert.strictEqual(
            linterEnabledRange.start.character,
            expectedCol,
            'findConfigKeyRange must target linter.enabled rather than formatter.enabled on single-line JSON'
        );
    });
});
