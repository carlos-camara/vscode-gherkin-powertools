import * as assert from 'assert';
import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { activate } from '../../extension';

suite('Architecture Validation Test Suite', () => {
    let mockContext: vscode.ExtensionContext;
    let disposables: { dispose: () => any }[] = [];
    let registeredCommands: string[] = [];
    let originalCreateTestController: any;
    let originalCreateDiagnosticCollection: any;
    let originalCreateFileSystemWatcher: any;
    let originalRegisterCommand: any;
    let packageJson: any;

    setup(() => {
        disposables = [];
        registeredCommands = [];
        
        // Read package.json to get declared commands
        const packageJsonPath = path.resolve(__dirname, '../../../package.json');
        packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));

        mockContext = {
            subscriptions: disposables,
            workspaceState: {
                get: () => undefined,
                update: () => Promise.resolve(),
                keys: () => []
            },
            globalState: {
                get: () => undefined,
                update: () => Promise.resolve(),
                keys: () => [],
                setKeysForSync: () => {}
            },
            extensionPath: path.resolve(__dirname, '../../..'),
            globalStorageUri: vscode.Uri.file(path.resolve(__dirname, '../../../globalStorage')),
            logUri: vscode.Uri.file(path.resolve(__dirname, '../../../log')),
            extensionUri: vscode.Uri.file(path.resolve(__dirname, '../../..')),
            environmentVariableCollection: {} as any,
            extension: {
                id: 'carloscamara.vscode-gherkin-powertools',
                extensionUri: vscode.Uri.file(path.resolve(__dirname, '../../..')),
                extensionPath: path.resolve(__dirname, '../../..'),
                isActive: true,
                packageJSON: packageJson,
                extensionKind: vscode.ExtensionKind.Workspace,
                exports: undefined,
                activate: () => Promise.resolve()
            },
            asAbsolutePath: (relativePath: string) => path.join(path.resolve(__dirname, '../../..'), relativePath),
            storageUri: vscode.Uri.file(path.resolve(__dirname, '../../../storage')),
            globalStoragePath: path.resolve(__dirname, '../../../globalStorage'),
            logPath: path.resolve(__dirname, '../../../log'),
            storagePath: path.resolve(__dirname, '../../../storage'),
            secrets: {} as any,
            extensionMode: vscode.ExtensionMode.Test
        } as unknown as vscode.ExtensionContext;

        originalRegisterCommand = vscode.commands.registerCommand;
        (vscode.commands as any).registerCommand = (command: string, _callback: (...args: any[]) => any, _thisArg?: any) => {
            registeredCommands.push(command);
            const disposable = { dispose: () => {} };
            disposables.push(disposable);
            return disposable;
        };

        originalCreateTestController = vscode.tests.createTestController;
        (vscode.tests as any).createTestController = (id: string, label: string) => {
            return {
                id,
                label,
                items: {
                    get: () => undefined,
                    add: () => {},
                    replace: () => {}
                },
                createRunProfile: () => ({ dispose: () => {} }),
                createTestItem: () => ({ children: { replace: () => {} }, canResolveChildren: false }),
                dispose: () => {}
            };
        };

        originalCreateDiagnosticCollection = vscode.languages.createDiagnosticCollection;
        (vscode.languages as any).createDiagnosticCollection = (name?: string) => {
            return {
                name,
                set: () => {},
                delete: () => {},
                clear: () => {},
                dispose: () => {}
            };
        };

        originalCreateFileSystemWatcher = vscode.workspace.createFileSystemWatcher;
        (vscode.workspace as any).createFileSystemWatcher = (_pattern: string) => {
            return {
                ignoreCreateEvents: false,
                ignoreChangeEvents: false,
                ignoreDeleteEvents: false,
                onDidCreate: () => ({ dispose: () => {} }),
                onDidChange: () => ({ dispose: () => {} }),
                onDidDelete: () => ({ dispose: () => {} }),
                dispose: () => {}
            };
        };
    });

    teardown(() => {
        (vscode.commands as any).registerCommand = originalRegisterCommand;
        (vscode.tests as any).createTestController = originalCreateTestController;
        (vscode.languages as any).createDiagnosticCollection = originalCreateDiagnosticCollection;
        (vscode.workspace as any).createFileSystemWatcher = originalCreateFileSystemWatcher;
        
        for (const disposable of disposables) {
            if (disposable && typeof disposable.dispose === 'function') {
                try {
                    disposable.dispose();
                } catch (e) {
                    // Ignore errors during teardown
                }
            }
        }
    });

    test('Bootstrap completes without exceptions', async () => {
        await assert.doesNotReject(async () => {
            await activate(mockContext);
        }, 'activate() should not throw any exceptions');
    });

    test('Every command declared in package.json is registered', async () => {
        await activate(mockContext);

        const declaredCommands = packageJson.contributes.commands.map((c: any) => c.command);
        
        for (const declaredCommand of declaredCommands) {
            assert.ok(
                registeredCommands.includes(declaredCommand), 
                `Command '${declaredCommand}' is declared in package.json but was not registered during activation.`
            );
        }
    });

    test('Every public command registered at runtime is declared in package.json', async () => {
        await activate(mockContext);

        const declaredCommands = packageJson.contributes.commands.map((c: any) => c.command);
        
        for (const registeredCommand of registeredCommands) {
            // Ignore aliases, internal commands, and test commands
            if (registeredCommand === 'gherkin-powertools.showImpactDetails' ||
                registeredCommand.includes('.internal.') ||
                registeredCommand === 'gherkinPowerTools.createStepDefinition' ||
                registeredCommand === 'gherkinPowerTools.suppressFinding') {
                continue;
            }

            assert.ok(
                declaredCommands.includes(registeredCommand), 
                `Command '${registeredCommand}' is registered at runtime but not declared in package.json.`
            );
        }
    });

    test('No duplicate command registrations exist', async () => {
        await activate(mockContext);

        const duplicateCommands = registeredCommands.filter((item, index) => registeredCommands.indexOf(item) !== index);
        assert.strictEqual(
            duplicateCommands.length, 
            0, 
            `Duplicate command registrations found: ${duplicateCommands.join(', ')}`
        );
    });

    test('Every registered provider/watcher is pushed to context.subscriptions and is disposable', async () => {
        await activate(mockContext);

        // Ensure subscriptions is not empty
        assert.ok(mockContext.subscriptions.length > 0, 'No subscriptions were created during activation');

        // Check if everything in subscriptions has a dispose method
        for (let i = 0; i < mockContext.subscriptions.length; i++) {
            const disposable = mockContext.subscriptions[i];
            assert.ok(
                disposable && typeof (disposable as any).dispose === 'function',
                `Item at index ${i} in context.subscriptions is missing a dispose() method or is null.`
            );
        }
    });

    test('Extension manifest does not pollute global VS Code settings', () => {
        assert.ok(
            !packageJson.configurationDefaults,
            `package.json should not contain a top-level 'configurationDefaults' object.`
        );

        const contributedDefaults = packageJson.contributes?.configurationDefaults;
        if (contributedDefaults) {
            const keys = Object.keys(contributedDefaults);
            for (const key of keys) {
                assert.strictEqual(
                    key,
                    '[feature]',
                    `contributes.configurationDefaults must only contain language-scoped '[feature]' entries, found '${key}'. ` +
                    `Global overrides like 'testing.showCoverageInExplorer' affect all extensions in the workspace and must not be enforced.`
                );
            }
            assert.strictEqual(
                contributedDefaults['[feature]']?.['editor.formatOnType'],
                true,
                `contributes.configurationDefaults['[feature]'] should enable 'editor.formatOnType' by default for live table alignment.`
            );
        }
    });

    test('Extension manifest correctly configures the editor context menu and submenus', () => {
        // Validate submenus
        const submenus = packageJson.contributes.submenus;
        assert.ok(submenus, 'package.json should define submenus');
        assert.ok(submenus.find((s: any) => s.id === 'gherkinPowerTools.submenu'), 'Should have a submenu with id gherkinPowerTools.submenu');

        // Validate editor/context
        const editorContext = packageJson.contributes.menus['editor/context'];
        assert.ok(editorContext, 'package.json should define editor/context menus');
        
        const gptSubmenu = editorContext.find((m: any) => m.submenu === 'gherkinPowerTools.submenu');
        assert.ok(gptSubmenu, 'Gherkin PowerTools submenu should be linked in editor/context');

        // Validate submenu contents
        const submenuContents = packageJson.contributes.menus['gherkinPowerTools.submenu'];
        assert.ok(submenuContents, 'package.json should define contents for gherkinPowerTools.submenu');
        
        const renameCommand = submenuContents.find((m: any) => m.command === 'gherkinPowerTools.refactor.renameStep');
        assert.ok(renameCommand, 'Rename Step should be in gherkinPowerTools.submenu');
        assert.ok(renameCommand.when.includes('gherkinPowerTools.isCursorOnStep'), 'Rename Step should only be visible when cursor is on a step');

        assert.ok(submenuContents.find((m: any) => m.command === 'gherkinPowerTools.format'), 'Format Document should be in the submenu');
        assert.ok(submenuContents.find((m: any) => m.command === 'gherkinPowerTools.diagnoseWorkspace'), 'Diagnose Workspace should be in the submenu');
        assert.ok(submenuContents.find((m: any) => m.command === 'gherkinPowerTools.showGherkinHealth'), 'Show Gherkin Health should be in the submenu');
    });

    test('Extension declares the correct Remote Development execution model', () => {
        assert.ok(packageJson.extensionKind, 'package.json should define extensionKind');
        assert.ok(
            Array.isArray(packageJson.extensionKind) && packageJson.extensionKind[0] === 'workspace',
            'extensionKind must be set to ["workspace"] to ensure Behave/Python execution happens on the remote machine.'
        );
    });

    test('Activation composition root initializes modular capabilities rapidly', async () => {
        const startTime = Date.now();
        await activate(mockContext);
        const duration = Date.now() - startTime;
        
        // Assert that a significant number of subscriptions were registered
        // indicating that capability modules successfully bound their resources.
        assert.ok(mockContext.subscriptions.length > 20, `Expected > 20 subscriptions, got ${mockContext.subscriptions.length}`);

        // Activation should be very fast, generally under 300ms since heavy IO is deferred.
        assert.ok(duration < 300, `Activation took too long: ${duration}ms`);
    });

    test('Extension manifest declares a valid language-configuration.json for feature language', () => {
        const featureLang = packageJson.contributes?.languages?.find((l: any) => l.id === 'feature');
        assert.ok(featureLang, 'package.json must contribute the feature language');
        assert.strictEqual(
            featureLang.configuration,
            './language-configuration.json',
            'feature language must point to ./language-configuration.json'
        );

        const configPath = path.resolve(__dirname, '../../../language-configuration.json');
        assert.ok(fs.existsSync(configPath), 'language-configuration.json must exist on disk');
        assert.doesNotThrow(() => JSON.parse(fs.readFileSync(configPath, 'utf8')));
    });

    test('Extension manifest declares a valid TextMate grammar for feature language', () => {
        const featureGrammar = packageJson.contributes?.grammars?.find((g: any) => g.language === 'feature');
        assert.ok(featureGrammar, 'package.json must contribute a TextMate grammar for feature');
        assert.strictEqual(featureGrammar.scopeName, 'text.gherkin.feature');
        assert.strictEqual(featureGrammar.path, './syntaxes/gherkin.tmLanguage.json');

        const grammarPath = path.resolve(__dirname, '../../../syntaxes/gherkin.tmLanguage.json');
        assert.ok(fs.existsSync(grammarPath), 'syntaxes/gherkin.tmLanguage.json must exist on disk');
        assert.doesNotThrow(() => JSON.parse(fs.readFileSync(grammarPath, 'utf8')));
    });
});
