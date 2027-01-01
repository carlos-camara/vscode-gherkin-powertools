import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as sinon from 'sinon';
import * as vscode from 'vscode';
import { registerProductionCommands } from '../../activation/commands';
import { GherkinPowerToolsCommands } from '../../commands';
import { showCommandCenter } from '../../commandCenter';
import {
    clearMemoryArgs,
    getSessionExecutionArgs,
    setSessionExecutionArgs
} from '../../execution';

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

suite('Production Commands Tests', () => {
    let sandbox: sinon.SinonSandbox;
    const callbacks: { [cmd: string]: Function } = {};

    setup(() => {
        sandbox = sinon.createSandbox();
        
        sandbox.stub(vscode.commands, 'registerCommand').callsFake((cmd: string, callback: Function) => {
            callbacks[cmd] = callback;
            return { dispose: () => {} } as vscode.Disposable;
        });

        // Mock workspace trust to bypass warnings
        sandbox.stub(vscode.workspace, 'isTrusted').value(true);

        const mockServices = {
            configService: {
                getConfiguration: () => ({
                    behave: {
                        executable: 'behave',
                        arguments: [],
                        additionalArguments: []
                    }
                })
            } as any,
            refactoringService: {} as any,
            symbolCache: {} as any,
            eventBus: {} as any
        };

        registerProductionCommands(mockServices);
    });

    teardown(() => {
        sandbox.restore();
    });

    suite('gherkinPowerTools.testExplorerEditAndRun', () => {
        setup(() => {
            sandbox.stub(vscode.tasks, 'executeTask').resolves({} as any);
        });

        test('executes with active feature file', async () => {
            const featureUri = vscode.Uri.file('/test.feature');
            sandbox.stub(vscode.window, 'activeTextEditor').value({
                document: { languageId: 'feature', uri: featureUri }
            });
            const inputStub = sandbox.stub(vscode.window, 'showInputBox').resolves(undefined);
            const warnSpy = sandbox.stub(vscode.window, 'showWarningMessage').resolves();

            await callbacks['gherkinPowerTools.testExplorerEditAndRun']();

            assert.strictEqual(inputStub.calledOnce, true, 'Expected testExplorerEditAndRun to prompt for Behave arguments');
            assert.strictEqual(warnSpy.called, false, 'Active feature file should not show missing-file warning');
        });

        test('executes with workspace folder when no active feature file', async () => {
            sandbox.stub(vscode.window, 'activeTextEditor').value(undefined);
            sandbox.stub(vscode.workspace, 'workspaceFolders').value([{ uri: vscode.Uri.file('/workspace') }]);
            const inputStub = sandbox.stub(vscode.window, 'showInputBox').resolves(undefined);
            const warnSpy = sandbox.stub(vscode.window, 'showWarningMessage').resolves();

            await callbacks['gherkinPowerTools.testExplorerEditAndRun']();

            assert.strictEqual(inputStub.calledOnce, true, 'Expected workspace fallback to prompt for Behave arguments');
            assert.strictEqual(warnSpy.called, false, 'Workspace folder fallback should not show missing-file warning');
        });

        test('blocks execution prompt when workspace is untrusted', async () => {
            sandbox.stub(vscode.workspace, 'isTrusted').value(false);
            sandbox.stub(vscode.window, 'activeTextEditor').value({
                document: { languageId: 'feature', uri: vscode.Uri.file('/test.feature') }
            });
            const inputStub = sandbox.stub(vscode.window, 'showInputBox').resolves('--tags=@smoke');
            const warnSpy = sandbox.stub(vscode.window, 'showWarningMessage').resolves();

            await callbacks['gherkinPowerTools.testExplorerEditAndRun']();

            assert.strictEqual(inputStub.called, false, 'Untrusted workspace must never prompt for execution args');
            assert.strictEqual(warnSpy.calledOnce, true, 'Untrusted workspace must surface trust warning');
        });

        test('shows warning when no feature file and no workspace folders', async () => {
            sandbox.stub(vscode.window, 'activeTextEditor').value(undefined);
            sandbox.stub(vscode.workspace, 'workspaceFolders').value(undefined);
            const warnSpy = sandbox.stub(vscode.window, 'showWarningMessage').resolves();

            await callbacks['gherkinPowerTools.testExplorerEditAndRun']();
            assert.strictEqual(warnSpy.calledOnce, true, 'Missing feature and workspace folders should show warning');
            assert.ok(
                String(warnSpy.firstCall.args[0]).toLowerCase().includes('edit') &&
                String(warnSpy.firstCall.args[0]).toLowerCase().includes('arguments'),
                `Expected actionable edit-arguments warning, got: ${warnSpy.firstCall.args[0]}`
            );
        });
    });

    suite('Argument editing labels, multi-root selection, and zero-launch guarantees', () => {
        const folderA: vscode.WorkspaceFolder = {
            uri: vscode.Uri.file('/workspaces/behave-app'),
            name: 'behave-app',
            index: 0
        };
        const folderB: vscode.WorkspaceFolder = {
            uri: vscode.Uri.file('/workspaces/pytest-app'),
            name: 'pytest-app',
            index: 1
        };

        let multiCallbacks: { [cmd: string]: Function } = {};
        let executeTaskSpy: sinon.SinonStub;
        let startDebuggingSpy: sinon.SinonStub;
        let rerunTargetSpy: sinon.SinonStub;
        let debugTargetSpy: sinon.SinonStub;
        let settingsUpdates: Array<{ section: string; uri: string; key: string; value: unknown; target: unknown }> = [];

        setup(() => {
            clearMemoryArgs();
            multiCallbacks = {};
            settingsUpdates = [];

            sandbox.restore();
            sandbox = sinon.createSandbox();
            sandbox.stub(vscode.workspace, 'isTrusted').value(true);
            sandbox.stub(vscode.commands, 'registerCommand').callsFake((cmd: string, callback: Function) => {
                multiCallbacks[cmd] = callback;
                return { dispose: () => {} } as vscode.Disposable;
            });

            executeTaskSpy = sandbox.stub(vscode.tasks, 'executeTask').resolves({} as any);
            startDebuggingSpy = sandbox.stub(vscode.debug, 'startDebugging').resolves(true);
            rerunTargetSpy = sandbox.stub().resolves({ executed: true });
            debugTargetSpy = sandbox.stub().resolves({ executed: true });

            sandbox.stub(vscode.workspace, 'workspaceFolders').value([folderA, folderB]);
            sandbox.stub(vscode.workspace, 'getWorkspaceFolder').callsFake((uri: vscode.Uri) => {
                const raw = uri.toString();
                if (raw === folderA.uri.toString() || raw.startsWith(folderA.uri.toString() + '/')) {
                    return folderA;
                }
                if (raw === folderB.uri.toString() || raw.startsWith(folderB.uri.toString() + '/')) {
                    return folderB;
                }
                return undefined;
            });
            sandbox.stub(vscode.workspace, 'getConfiguration').callsFake((section?: string, scope?: vscode.ConfigurationScope | null) => {
                const scopeUri = scope instanceof vscode.Uri
                    ? scope.toString()
                    : (scope && typeof scope === 'object' && 'uri' in scope && (scope as vscode.WorkspaceFolder).uri
                        ? (scope as vscode.WorkspaceFolder).uri.toString()
                        : '');
                return {
                    get: () => undefined,
                    has: () => false,
                    inspect: () => undefined,
                    update: async (key: string, value: unknown, target?: vscode.ConfigurationTarget) => {
                        settingsUpdates.push({ section: section || '', uri: scopeUri, key, value, target });
                    }
                } as any;
            });

            const mockMultiServices = {
                configService: {
                    getConfiguration: (uri?: vscode.Uri) => {
                        const isPytest = Boolean(uri && uri.toString().includes('pytest-app'));
                        return {
                            framework: isPytest ? 'pytest-bdd' : 'behave',
                            behave: {
                                executable: 'behave',
                                arguments: [],
                                additionalArguments: ['--no-capture']
                            },
                            pytest: {
                                additionalArguments: ['-q']
                            }
                        };
                    }
                } as any,
                refactoringService: {} as any,
                symbolCache: {} as any,
                eventBus: {} as any,
                testController: {
                    rerunTarget: rerunTargetSpy,
                    debugTarget: debugTargetSpy
                } as any
            };

            registerProductionCommands(mockMultiServices);
        });

        teardown(() => {
            clearMemoryArgs();
        });

        test('aligns package.json, command registry, Command Center, and docs around edit-only labels while keeping public IDs and keybindings', async () => {
            const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
            const commandsDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'commands.md'), 'utf8');
            const runDebugDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'run_and_debug.md'), 'utf8');

            const declared: Array<{ command: string; title: string }> = pkg.contributes?.commands || [];
            const byId = new Map(declared.map(c => [c.command, c.title]));

            assert.strictEqual(byId.get('gherkinPowerTools.testExplorerEditAndRun'), 'Edit Test Arguments…');
            assert.strictEqual(byId.get('gherkinPowerTools.runFeatureWithArgs'), 'Edit Feature Test Arguments…');
            assert.strictEqual(byId.get('gherkinPowerTools.runScenarioWithArgs'), 'Edit Scenario Test Arguments…');

            assert.strictEqual(GherkinPowerToolsCommands.testExplorerEditAndRun.id, 'gherkinPowerTools.testExplorerEditAndRun');
            assert.strictEqual(GherkinPowerToolsCommands.testExplorerEditAndRun.title, 'Edit Test Arguments…');
            assert.strictEqual(GherkinPowerToolsCommands.runFeatureWithArgs.id, 'gherkinPowerTools.runFeatureWithArgs');
            assert.strictEqual(GherkinPowerToolsCommands.runFeatureWithArgs.title, 'Edit Feature Test Arguments…');
            assert.strictEqual(GherkinPowerToolsCommands.runScenarioWithArgs.id, 'gherkinPowerTools.runScenarioWithArgs');
            assert.strictEqual(GherkinPowerToolsCommands.runScenarioWithArgs.title, 'Edit Scenario Test Arguments…');

            // Existing keybindings remain intact
            const keybindings: Array<{ command: string; key: string }> = pkg.contributes?.keybindings || [];
            assert.ok(keybindings.some(k => k.command === 'gherkinPowerTools.commandCenter' && k.key === 'alt+shift+g'));
            assert.ok(keybindings.some(k => k.command === 'gherkinPowerTools.showGherkinHealth' && k.key === 'alt+shift+h'));
            assert.ok(keybindings.some(k => k.command === 'gherkinPowerTools.diagnoseWorkspace' && k.key === 'alt+shift+d'));

            // Command Center copy reflects edit-only behavior without promising a run
            let capturedItems: vscode.QuickPickItem[] = [];
            sandbox.stub(vscode.window, 'showQuickPick').callsFake(async (items: any) => {
                capturedItems = items;
                return undefined;
            });
            await showCommandCenter();
            const featureEditItem = capturedItems.find((i: any) => i.commandId === 'gherkinPowerTools.runFeatureWithArgs');
            const scenarioEditItem = capturedItems.find((i: any) => i.commandId === 'gherkinPowerTools.runScenarioWithArgs');
            assert.ok(featureEditItem && featureEditItem.label.includes('Edit Feature Test Arguments…'));
            assert.ok(scenarioEditItem && scenarioEditItem.label.includes('Edit Scenario Test Arguments…'));
            assert.strictEqual(/run feature with custom/i.test(featureEditItem!.description || ''), false);
            assert.strictEqual(/run scenario with custom/i.test(scenarioEditItem!.description || ''), false);

            // Documentation matches edit-only multi-framework behavior
            assert.strictEqual(commandsDoc.includes('Edit Behave args & Run'), false, 'docs/commands.md must not retain misleading Edit Behave args & Run title');
            assert.strictEqual(commandsDoc.includes('before running or debugging'), false, 'docs/commands.md must not imply runFeatureWithArgs/runScenarioWithArgs trigger execution');
            assert.ok(commandsDoc.includes('Edit Test Arguments…'), 'docs/commands.md must document Edit Test Arguments…');
            assert.ok(commandsDoc.includes('gherkinPowerTools.testExplorerEditAndRun'));
            assert.ok(commandsDoc.includes('gherkinPowerTools.runFeatureWithArgs'));
            assert.ok(commandsDoc.includes('gherkinPowerTools.runScenarioWithArgs'));
            assert.strictEqual(runDebugDoc.includes('Edit Behave Args'), false, 'docs/run_and_debug.md must not retain Behave-only toolbar label');
            assert.ok(runDebugDoc.includes('Edit Test Arguments'), 'docs/run_and_debug.md must reference Edit Test Arguments');
        });

        test('offers workspace folder selector in multi-root workspace without active editor and never mutates the other root', async () => {
            sandbox.stub(vscode.window, 'activeTextEditor').value(undefined);
            setSessionExecutionArgs(folderA.uri, ['--tags=@keep-a'], 'behave', folderA);

            let pickedFoldersPrompted: any[] = [];
            const quickPickStub = sandbox.stub(vscode.window, 'showQuickPick').callsFake(async (items: any) => {
                pickedFoldersPrompted = items;
                return items.find((i: any) => i.label === 'pytest-app');
            });
            let capturedInputOpts: vscode.InputBoxOptions | undefined;
            const inputStub = sandbox.stub(vscode.window, 'showInputBox').callsFake(async (opts?: vscode.InputBoxOptions) => {
                capturedInputOpts = opts;
                return '-m smoke -v';
            });
            sandbox.stub(vscode.window, 'showInformationMessage').resolves('Just for this session' as any);

            await multiCallbacks['gherkinPowerTools.testExplorerEditAndRun']();

            assert.strictEqual(quickPickStub.calledOnce, true, 'Multi-root edit without active editor must prompt folder selector');
            assert.strictEqual(pickedFoldersPrompted.length, 2, 'Selector must list both workspace folders');
            assert.ok(pickedFoldersPrompted.some(i => i.label === 'behave-app' && String(i.description || '').includes('Behave')));
            assert.ok(pickedFoldersPrompted.some(i => i.label === 'pytest-app' && String(i.description || '').includes('pytest-bdd')));

            assert.strictEqual(inputStub.calledOnce, true);
            const promptText = `${capturedInputOpts?.title || ''} ${capturedInputOpts?.prompt || ''}`;
            assert.ok(promptText.includes('pytest-bdd'), `Expected framework name in prompt, got: ${promptText}`);
            assert.ok(promptText.includes('pytest-app'), `Expected folder name in prompt, got: ${promptText}`);

            assert.deepStrictEqual(getSessionExecutionArgs(folderB.uri, 'pytest-bdd', folderB), ['-m', 'smoke', '-v']);
            assert.deepStrictEqual(getSessionExecutionArgs(folderA.uri, 'behave', folderA), ['--tags=@keep-a']);
            assert.strictEqual(executeTaskSpy.callCount, 0, 'Editing arguments must launch zero tasks');
            assert.strictEqual(startDebuggingSpy.callCount, 0, 'Editing arguments must launch zero debug sessions');
            assert.strictEqual(rerunTargetSpy.callCount, 0, 'Editing arguments must launch zero pytest-bdd runs');
            assert.strictEqual(debugTargetSpy.callCount, 0, 'Editing arguments must launch zero pytest-bdd debug runs');
        });

        test('cancelling multi-root selector or input box leaves all roots untouched with zero launches', async () => {
            sandbox.stub(vscode.window, 'activeTextEditor').value(undefined);
            setSessionExecutionArgs(folderA.uri, ['--tags=@stay-a'], 'behave', folderA);
            setSessionExecutionArgs(folderB.uri, ['-m', 'stay_b'], 'pytest-bdd', folderB);

            const quickPickStub = sandbox.stub(vscode.window, 'showQuickPick').resolves(undefined);
            const inputStub = sandbox.stub(vscode.window, 'showInputBox').resolves('--tags=@unexpected');
            sandbox.stub(vscode.window, 'showInformationMessage').resolves(undefined);

            await multiCallbacks['gherkinPowerTools.testExplorerEditAndRun']();
            await multiCallbacks['gherkinPowerTools.runFeatureWithArgs']();
            await multiCallbacks['gherkinPowerTools.runScenarioWithArgs']();

            assert.strictEqual(quickPickStub.callCount, 3, 'All three edit commands must prompt folder picker when target is ambiguous');
            assert.strictEqual(inputStub.callCount, 0, 'Cancelling folder picker must not open argument input');
            assert.deepStrictEqual(getSessionExecutionArgs(folderA.uri, 'behave', folderA), ['--tags=@stay-a']);
            assert.deepStrictEqual(getSessionExecutionArgs(folderB.uri, 'pytest-bdd', folderB), ['-m', 'stay_b']);
            assert.strictEqual(executeTaskSpy.callCount, 0);
            assert.strictEqual(startDebuggingSpy.callCount, 0);
            assert.strictEqual(rerunTargetSpy.callCount, 0);
            assert.strictEqual(debugTargetSpy.callCount, 0);
        });

        test('targets active non-feature editor folder directly instead of defaulting to workspaceFolders[0]', async () => {
            const pythonStepUri = vscode.Uri.file('/workspaces/pytest-app/tests/test_checkout.py');
            sandbox.stub(vscode.window, 'activeTextEditor').value({
                document: { languageId: 'python', uri: pythonStepUri }
            });
            setSessionExecutionArgs(folderA.uri, ['--tags=@behave-a'], 'behave', folderA);

            const quickPickStub = sandbox.stub(vscode.window, 'showQuickPick').resolves(undefined);
            let capturedInputOpts: vscode.InputBoxOptions | undefined;
            sandbox.stub(vscode.window, 'showInputBox').callsFake(async (opts?: vscode.InputBoxOptions) => {
                capturedInputOpts = opts;
                return '-k checkout';
            });
            sandbox.stub(vscode.window, 'showInformationMessage').resolves('Just for this session' as any);

            await multiCallbacks['gherkinPowerTools.testExplorerEditAndRun']();

            assert.strictEqual(quickPickStub.callCount, 0, 'Active editor inside folder B is unambiguous and should not prompt picker');
            const promptText = `${capturedInputOpts?.title || ''} ${capturedInputOpts?.prompt || ''}`;
            assert.ok(promptText.includes('pytest-bdd') && promptText.includes('pytest-app'));
            assert.deepStrictEqual(getSessionExecutionArgs(folderB.uri, 'pytest-bdd', folderB), ['-k', 'checkout']);
            assert.deepStrictEqual(getSessionExecutionArgs(folderA.uri, 'behave', folderA), ['--tags=@behave-a']);
            assert.strictEqual(executeTaskSpy.callCount, 0);
            assert.strictEqual(rerunTargetSpy.callCount, 0);
        });

        test('covers session, save, reset, and cancel across both frameworks and two folders with zero process launches', async () => {
            const featureA = vscode.Uri.file('/workspaces/behave-app/features/a.feature');
            const featureB = vscode.Uri.file('/workspaces/pytest-app/features/b.feature');
            let nextActionChoice: string | undefined;
            sandbox.stub(vscode.window, 'showInformationMessage').callsFake(async (msg: string, ...items: any[]) => {
                if (items.length > 0 && msg.includes('?')) {
                    return nextActionChoice as any;
                }
                return undefined;
            });
            const inputStub = sandbox.stub(vscode.window, 'showInputBox');

            // 1. Behave in Folder A: Just for this session
            inputStub.onCall(0).resolves('--tags=@wip');
            nextActionChoice = 'Just for this session';
            await multiCallbacks['gherkinPowerTools.runFeatureWithArgs'](featureA);
            assert.deepStrictEqual(getSessionExecutionArgs(featureA, 'behave', folderA), ['--tags=@wip']);
            assert.strictEqual(getSessionExecutionArgs(featureB, 'pytest-bdd', folderB), undefined);

            // 2. pytest-bdd in Folder B: Save to Workspace
            inputStub.onCall(1).resolves('-m regression -v');
            nextActionChoice = 'Save to Workspace';
            await multiCallbacks['gherkinPowerTools.runScenarioWithArgs'](featureB, 5);
            assert.strictEqual(settingsUpdates.length, 1);
            assert.strictEqual(settingsUpdates[0].section, 'gherkinPowerTools.pytest');
            assert.strictEqual(settingsUpdates[0].key, 'additionalArguments');
            assert.deepStrictEqual(settingsUpdates[0].value, ['-m', 'regression', '-v']);
            assert.strictEqual(settingsUpdates[0].target, vscode.ConfigurationTarget.WorkspaceFolder);
            assert.deepStrictEqual(getSessionExecutionArgs(featureA, 'behave', folderA), ['--tags=@wip'], 'Saving Folder B must preserve Folder A session args');

            // 3. Behave in Folder A: Save to Workspace clears Folder A session override
            inputStub.onCall(2).resolves('--tags=@smoke');
            nextActionChoice = 'Save to Workspace';
            await multiCallbacks['gherkinPowerTools.runFeatureWithArgs'](featureA);
            assert.strictEqual(settingsUpdates.length, 2);
            assert.strictEqual(settingsUpdates[1].section, 'gherkinPowerTools.behave');
            assert.deepStrictEqual(settingsUpdates[1].value, ['--tags=@smoke']);
            assert.strictEqual(getSessionExecutionArgs(featureA, 'behave', folderA), undefined);

            // 4. pytest-bdd in Folder B: Session override -> Reset to Workspace Settings
            inputStub.onCall(3).resolves('-k temp');
            nextActionChoice = 'Just for this session';
            await multiCallbacks['gherkinPowerTools.runScenarioWithArgs'](featureB, 5);
            assert.deepStrictEqual(getSessionExecutionArgs(featureB, 'pytest-bdd', folderB), ['-k', 'temp']);

            inputStub.onCall(4).resolves('-k ignored');
            nextActionChoice = 'Reset to Workspace Settings';
            await multiCallbacks['gherkinPowerTools.runScenarioWithArgs'](featureB, 5);
            assert.strictEqual(getSessionExecutionArgs(featureB, 'pytest-bdd', folderB), undefined);

            // 5. Cancel input box on Folder A -> no changes
            setSessionExecutionArgs(featureA, ['--tags=@keep'], 'behave', folderA);
            inputStub.onCall(5).resolves(undefined);
            nextActionChoice = 'Save to Workspace';
            await multiCallbacks['gherkinPowerTools.runFeatureWithArgs'](featureA);
            assert.deepStrictEqual(getSessionExecutionArgs(featureA, 'behave', folderA), ['--tags=@keep']);

            // Zero process or debug launches across every edit operation
            assert.strictEqual(executeTaskSpy.callCount, 0);
            assert.strictEqual(startDebuggingSpy.callCount, 0);
            assert.strictEqual(rerunTargetSpy.callCount, 0);
            assert.strictEqual(debugTargetSpy.callCount, 0);
        });
    });

    suite('gherkinPowerTools.refactor.extractStep', () => {
        test('shows error message if no python step definition files found', async () => {
            sandbox.stub(vscode.window, 'activeTextEditor').value({
                document: { languageId: 'feature', uri: vscode.Uri.file('/test.feature') }
            });
            sandbox.stub(vscode.window, 'showInputBox').resolves('new step name');
            sandbox.stub(vscode.workspace, 'findFiles').resolves([]);
            
            const errorSpy = sandbox.stub(vscode.window, 'showErrorMessage').resolves();

            await callbacks['gherkinPowerTools.refactor.extractStep']();
            
            assert.ok(errorSpy.calledWith('No Python step definition files found.'));
        });
    });
});
