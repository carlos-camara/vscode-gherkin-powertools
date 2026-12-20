import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import {
    InvalidExecutionExecutableError,
    ProcessFailureDiagnostic,
    activeExecutions,
    classifySpawnError,
    clearAllExecutionReservations,
    clearMemoryArgs,
    containsSensitiveExecutionArg,
    debugBehave,
    formatArgsVectorForPrompt,
    formatRedactedCommandForLog,
    parseArgsStringToVector,
    redactCommandLogText,
    redactExecutionArgs,
    resolveBehaveExecutionDetails,
    runBehave,
    runBehaveForTestRun,
    validateExecutionArgv,
    validateExplicitExecutable
} from '../../execution';
import { ConfigurationService } from '../../configuration';
import { DiagnosticEngine, redactReportText } from '../../diagnostics';
import { logger } from '../../logger';

suite('SEC-005 Process Execution & Argument Handling Security Audit Suite', () => {
    let tempRoot: string;
    let echoArgvScript: string;
    let unicodeFeaturePath: string;
    let originalWorkspaceFolder: typeof vscode.workspace.getWorkspaceFolder;
    let originalAsRelativePath: typeof vscode.workspace.asRelativePath;
    let originalExecuteTask: typeof vscode.tasks.executeTask;
    let originalStartDebugging: typeof vscode.debug.startDebugging;
    let originalGetExtension: typeof vscode.extensions.getExtension;
    let originalShowErrorMessage: typeof vscode.window.showErrorMessage;

    setup(() => {
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-sec005-'));
        const featuresDir = path.join(tempRoot, 'features', 'sub dir');
        fs.mkdirSync(featuresDir, { recursive: true });

        unicodeFeaturePath = path.join(featuresDir, 'login café 日本語.feature');
        fs.writeFileSync(unicodeFeaturePath, 'Feature: Login\n  Scenario: Ok\n    Given ok\n', 'utf8');

        echoArgvScript = path.join(tempRoot, 'echo_argv.js');
        fs.writeFileSync(
            echoArgvScript,
            'process.stdout.write("ARGV_JSON:" + JSON.stringify(process.argv.slice(2)) + "\\n");\n',
            'utf8'
        );

        originalWorkspaceFolder = vscode.workspace.getWorkspaceFolder;
        originalAsRelativePath = vscode.workspace.asRelativePath;
        originalExecuteTask = vscode.tasks.executeTask;
        originalStartDebugging = vscode.debug.startDebugging;
        originalGetExtension = vscode.extensions.getExtension;
        originalShowErrorMessage = vscode.window.showErrorMessage;

        (vscode.workspace as any).getWorkspaceFolder = () => ({
            uri: vscode.Uri.file(tempRoot),
            name: 'sec005-workspace',
            index: 0
        });
        (vscode.workspace as any).asRelativePath = (uri: vscode.Uri) =>
            path.relative(tempRoot, uri.fsPath).replace(/\\/g, '/');
        (vscode.window as any).showErrorMessage = async () => undefined;

        clearAllExecutionReservations();
        clearMemoryArgs();
    });

    teardown(() => {
        (vscode.workspace as any).getWorkspaceFolder = originalWorkspaceFolder;
        (vscode.workspace as any).asRelativePath = originalAsRelativePath;
        (vscode.tasks as any).executeTask = originalExecuteTask;
        (vscode.debug as any).startDebugging = originalStartDebugging;
        (vscode.extensions as any).getExtension = originalGetExtension;
        (vscode.window as any).showErrorMessage = originalShowErrorMessage;
        clearAllExecutionReservations();
        clearMemoryArgs();
        try {
            fs.rmSync(tempRoot, { recursive: true, force: true });
        } catch {
            // Best-effort temp cleanup
        }
    });

    test('Normal success case & shell metacharacters: real cp.spawn delivers spaces, quotes, metacharacters, and Unicode unchanged', async () => {
        const hostileArgs = [
            '--tags=@smoke with spaces',
            '-D',
            'quote_val=say "hello" and \'world\'',
            '-D',
            'meta=; echo PWNED && calc | sh $(whoami) `id` %PATH% $HOME > /tmp/pwn',
            '--name=Inicio de sesión 日本語 🚀 café naïve'
        ];

        const configService = {
            getConfiguration: () => ({
                behave: {
                    execution: {
                        executable: process.execPath,
                        arguments: [echoArgvScript]
                    },
                    additionalArguments: hostileArgs
                }
            })
        } as unknown as ConfigurationService;

        const uri = vscode.Uri.file(unicodeFeaturePath);
        const tokenSource = new vscode.CancellationTokenSource();
        const diagnostics: ProcessFailureDiagnostic[] = [];
        let capturedOutput = '';

        try {
            const exitCode = await runBehaveForTestRun(
                uri,
                3,
                configService,
                text => { capturedOutput += text; },
                tokenSource.token,
                undefined,
                undefined,
                diag => diagnostics.push(diag)
            );

            assert.strictEqual(exitCode, 0, `Expected clean exit code 0, got ${exitCode}. Output: ${capturedOutput}`);
            assert.strictEqual(diagnostics.length, 0, 'Normal spawn must not emit failure diagnostics');
            assert.strictEqual(activeExecutions.size, 0, 'Reservation must be released after process exit');

            const markerLine = capturedOutput
                .split(/\r?\n/)
                .find(line => line.startsWith('ARGV_JSON:'));
            assert.ok(markerLine, `Expected child process ARGV_JSON marker in output: ${capturedOutput}`);

            const receivedArgv = JSON.parse(markerLine.slice('ARGV_JSON:'.length)) as string[];
            for (const expectedArg of hostileArgs) {
                assert.ok(
                    receivedArgv.includes(expectedArg),
                    `Argument must arrive unchanged without shell interpretation: ${expectedArg}`
                );
            }
            assert.ok(
                receivedArgv.includes('./features/sub dir/login café 日本語.feature:3'),
                'Target path with spaces and Unicode must arrive unchanged'
            );
            assert.ok(
                !capturedOutput.includes('\nPWNED'),
                'Shell command separator must never be executed by a shell'
            );
        } finally {
            tokenSource.dispose();
        }
    });

    test('Executable and argv policy rejects concatenated commands, shell metacharacters, control chars, .bat/.cmd on Windows, and NUL bytes', async () => {
        const uri = vscode.Uri.file(unicodeFeaturePath);

        const invalidExecutables: Array<{ exe: string; platform?: NodeJS.Platform; expectPattern: RegExp }> = [
            { exe: '', expectPattern: /empty/i },
            { exe: 'python -m behave', expectPattern: /single executable|arguments/i },
            { exe: 'behave; rm -rf /', expectPattern: /shell metacharacters|single executable/i },
            { exe: 'behave && calc', expectPattern: /shell metacharacters|single executable/i },
            { exe: 'behave | sh', expectPattern: /shell metacharacters|single executable/i },
            { exe: '$(whoami)', expectPattern: /shell metacharacters|single executable/i },
            { exe: 'python\n-m', expectPattern: /control characters/i },
            { exe: 'python\x00evil', expectPattern: /control characters/i },
            { exe: 'behave.bat', platform: 'win32', expectPattern: /batch script|shell: false/i },
            { exe: 'C:\\tools\\behave.cmd', platform: 'win32', expectPattern: /batch script|shell: false/i },
            { exe: path.join(tempRoot, 'does-not-exist-python'), expectPattern: /does not exist/i },
            { exe: tempRoot, expectPattern: /directory/i }
        ];

        for (const tc of invalidExecutables) {
            await assert.rejects(
                () => validateExplicitExecutable(tc.exe, 'behaveExecution', uri, tc.platform ?? process.platform),
                (err: unknown) =>
                    err instanceof InvalidExecutionExecutableError &&
                    tc.expectPattern.test(err.message),
                `Expected InvalidExecutionExecutableError for "${tc.exe}"`
            );
        }

        // Valid bare executable name and valid absolute path with spaces & parentheses (e.g. Program Files (x86)) must pass
        await validateExplicitExecutable('behave', 'behaveExecution', uri);
        const dirWithSpaces = path.join(tempRoot, 'Program Files (x86)', 'Python 3.12 Env');
        fs.mkdirSync(dirWithSpaces, { recursive: true });
        const exeWithSpaces = path.join(dirWithSpaces, process.platform === 'win32' ? 'python.exe' : 'python');
        fs.writeFileSync(exeWithSpaces, '');
        await validateExplicitExecutable(exeWithSpaces, 'localExecutable', uri);

        // Argv with NUL byte must be rejected while metacharacters/Unicode pass
        assert.doesNotThrow(() => validateExecutionArgv(['--tags=@a;b|c', 'café 🚀', 'say "hi"']));
        assert.throws(
            () => validateExecutionArgv(['--tags=@ok', 'bad\0arg']),
            (err: unknown) => err instanceof InvalidExecutionExecutableError && /NUL byte/i.test(err.message)
        );
    });

    test('Failure paths: invalid executable or NUL argument leaves zero stranded reservations across runBehave, runBehaveForTestRun, and debugBehave', async () => {
        const uri = vscode.Uri.file(unicodeFeaturePath);
        const errorMessages: string[] = [];
        (vscode.window as any).showErrorMessage = async (msg: string) => {
            errorMessages.push(msg);
            return undefined;
        };

        let taskExecuted = false;
        (vscode.tasks as any).executeTask = async () => {
            taskExecuted = true;
            return {} as vscode.TaskExecution;
        };

        // 1. runBehave rejects concatenated command executable cleanly
        const badExecConfig = {
            getConfiguration: () => ({
                behave: {
                    execution: { executable: 'python -m behave', arguments: [] },
                    additionalArguments: []
                }
            })
        } as unknown as ConfigurationService;

        await runBehave(uri, undefined, badExecConfig);
        assert.strictEqual(taskExecuted, false, 'runBehave must not launch task for invalid executable');
        assert.strictEqual(activeExecutions.size, 0, 'runBehave failure must release reservation');
        assert.ok(errorMessages.some(m => /single executable/i.test(m)));

        // 2. runBehaveForTestRun emits diagnostic and leaves zero stranded reservations
        const tokenSource = new vscode.CancellationTokenSource();
        const diags: ProcessFailureDiagnostic[] = [];
        try {
            const code = await runBehaveForTestRun(
                uri,
                undefined,
                badExecConfig,
                () => {},
                tokenSource.token,
                undefined,
                undefined,
                d => diags.push(d)
            );
            assert.strictEqual(code, null);
            assert.strictEqual(activeExecutions.size, 0);
            assert.ok(diags.length > 0 && /single executable/i.test(diags[0].message));
        } finally {
            tokenSource.dispose();
        }

        // 3. debugBehave rejects NUL byte in additionalArguments without starting debugger
        let debugStarted = false;
        (vscode.extensions as any).getExtension = (name: string) =>
            name === 'ms-python.python' ? { id: name, isActive: true, exports: {} } : undefined;
        (vscode.debug as any).startDebugging = async () => {
            debugStarted = true;
            return true;
        };

        const nulArgConfig = {
            getConfiguration: () => ({
                behave: {
                    execution: { executable: 'behave', arguments: [] },
                    additionalArguments: ['--tags=@bad\0tag']
                }
            })
        } as unknown as ConfigurationService;

        const debugResult = await debugBehave(uri, 2, nulArgConfig);
        assert.strictEqual(debugResult, false);
        assert.strictEqual(debugStarted, false, 'debugBehave must not call startDebugging with NUL byte arg');
        assert.strictEqual(activeExecutions.size, 0, 'debugBehave failure must release reservation');
    });

    test('Cross-OS quoting round-trip preserves spaces, tabs, quotes, empty args, backslashes, metacharacters, and Unicode', () => {
        const vectors: string[][] = [
            ['--tags=@smoke', '--no-capture'],
            ['-D', 'dir=C:\\Program Files\\My App\\', '-D', 'msg=say "hello" & \'bye\''],
            ['--name', '', '--tags', '@a;b|c $(echo x) `id`'],
            ['-D', 'locale=español 日本語 🚀', '--define', 'tab=col1\tcol2']
        ];

        for (const vec of vectors) {
            const serialized = formatArgsVectorForPrompt(vec);
            const reparsed = parseArgsStringToVector(serialized);
            assert.deepStrictEqual(reparsed, vec, `Round-trip mismatch for ${JSON.stringify(vec)}`);
        }

        // Tabs outside quotes separate tokens cleanly
        assert.deepStrictEqual(parseArgsStringToVector('--tags\t"@wip"\t-D\t"k=v 1"'), ['--tags', '@wip', '-D', 'k=v 1']);
    });

    test('Command log redaction, Task echo suppression, spawn error redaction, and DiagnosticEngine redaction protect secrets', async () => {
        const secretArgs = [
            '--tags=@smoke',
            '--token',
            'ghp_1234567890abcdefghijklmnop',
            '--password=superSecretPass123',
            '-D',
            'api_key=sk-live-secret9876543210',
            '-D',
            'endpoint=https://svcuser:topSecretPwd@api.example.com/v1',
            '-D',
            'auth=Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig'
        ];

        assert.strictEqual(containsSensitiveExecutionArg(secretArgs), true);

        const redactedArgs = redactExecutionArgs(secretArgs);
        const joined = redactedArgs.join(' ');
        assert.ok(joined.includes('--tags=@smoke'), 'Non-sensitive args must remain visible');
        assert.ok(!joined.includes('ghp_1234567890abcdefghijklmnop'), 'Token flag value must be redacted');
        assert.ok(!joined.includes('superSecretPass123'), 'Password flag value must be redacted');
        assert.ok(!joined.includes('sk-live-secret9876543210'), 'API key define value must be redacted');
        assert.ok(!joined.includes('topSecretPwd'), 'URL embedded password must be redacted');
        assert.ok(!joined.includes('eyJhbGciOiJIUzI1NiJ9'), 'Bearer token must be redacted');

        const formattedLog = formatRedactedCommandForLog(process.execPath, secretArgs);
        assert.ok(!formattedLog.includes('ghp_1234567890abcdefghijklmnop'));
        assert.ok(!formattedLog.includes('superSecretPass123'));
        assert.ok(!formattedLog.includes('topSecretPwd'));
        assert.ok(formattedLog.includes('<redacted>'));

        // Task launch suppresses terminal echo when args contain sensitive values and logs only redacted text
        let launchedTask: vscode.Task | undefined;
        (vscode.tasks as any).executeTask = async (task: vscode.Task) => {
            launchedTask = task;
            return { task } as vscode.TaskExecution;
        };
        const debugLogs: string[] = [];
        const originalDebug = logger.debug.bind(logger);
        logger.debug = (msg: string) => { debugLogs.push(msg); };

        const secretConfigService = {
            getConfiguration: () => ({
                behave: {
                    stepGlobs: ['**/steps/**/*.py'],
                    ignoreGlobs: ['**/node_modules/**'],
                    execution: {
                        executable: process.execPath,
                        arguments: [echoArgvScript, '--token', 'ghp_1234567890abcdefghijklmnop']
                    },
                    additionalArguments: secretArgs
                }
            })
        } as unknown as ConfigurationService;

        try {
            const uri = vscode.Uri.file(unicodeFeaturePath);
            await runBehave(uri, undefined, secretConfigService);
            assert.ok(launchedTask);
            assert.ok(launchedTask.execution instanceof vscode.ProcessExecution, 'runBehave must use ProcessExecution (no ShellExecution)');
            assert.strictEqual(
                launchedTask.presentationOptions.echo,
                false,
                'Task terminal echo must be disabled when arguments contain secrets'
            );
            assert.ok(
                debugLogs.every(l => !l.includes('ghp_1234567890abcdefghijklmnop') && !l.includes('superSecretPass123')),
                'Debug logs must never contain unredacted secrets'
            );
        } finally {
            logger.debug = originalDebug;
        }

        // Spawn error classification redacts secrets and handles EINVAL
        const einvalDiag = classifySpawnError(
            Object.assign(new Error('spawn EINVAL --token ghp_1234567890abcdefghijklmnop'), { code: 'EINVAL' }),
            'behave.bat'
        );
        assert.strictEqual(einvalDiag.kind, 'spawn_error');
        assert.strictEqual(einvalDiag.code, 'EINVAL');
        assert.ok(!einvalDiag.message.includes('ghp_1234567890abcdefghijklmnop'));
        assert.ok(!String(einvalDiag.rawDetail).includes('ghp_1234567890abcdefghijklmnop'));

        // DiagnosticEngine redacts behave.execution arguments and report text
        const diagEngine = new DiagnosticEngine();
        const report = await diagEngine.collectDiagnostics(undefined, undefined, secretConfigService);
        assert.ok(!report.behaveExecution.includes('ghp_1234567890abcdefghijklmnop'), 'Diagnostic report must redact behave.execution arguments');
        assert.ok(report.behaveExecution.includes('<redacted>'));

        const sanitizedText = redactReportText('cmd --password=mySecret123 https://u:p4ss@host/x');
        assert.ok(!sanitizedText.includes('mySecret123'));
        assert.ok(!sanitizedText.includes('p4ss'));
        assert.strictEqual(redactCommandLogText('safe --tags=@smoke'), 'safe --tags=@smoke');
    });

    test('Static audit: production source never invokes ShellExecution, cp.exec, cp.execSync, or shell: true', () => {
        const srcRoot = path.resolve(__dirname, '../../../src');
        const tsFiles: string[] = [];
        const walk = (dir: string) => {
            for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
                const full = path.join(dir, entry.name);
                if (entry.isDirectory()) {
                    if (entry.name !== 'test') {
                        walk(full);
                    }
                } else if (entry.name.endsWith('.ts')) {
                    tsFiles.push(full);
                }
            }
        };
        walk(srcRoot);

        assert.ok(tsFiles.length > 0, 'Expected production TypeScript files under src/');
        for (const file of tsFiles) {
            const content = fs.readFileSync(file, 'utf8');
            const rel = path.relative(srcRoot, file);
            assert.ok(!/\bnew\s+vscode\.ShellExecution\b/.test(content), `${rel}: must not use vscode.ShellExecution`);
            assert.ok(!/\b(?:cp|child_process)\.exec(?:Sync)?\s*\(/.test(content), `${rel}: must not call child_process.exec/execSync`);
            assert.ok(!/\bshell\s*:\s*true\b/.test(content), `${rel}: must never pass shell: true to child_process`);
        }
    });

    test('resolveBehaveExecutionDetails preserves spaces, quotes, metacharacters, and Unicode in argv without shell concatenation', async () => {
        const uri = vscode.Uri.file(unicodeFeaturePath);
        const cfg = {
            getConfiguration: () => ({
                behave: {
                    execution: { executable: process.execPath, arguments: [echoArgvScript] },
                    additionalArguments: ['--tags=@a & @b', '-D', 'greeting="¡Hola 日本語!"']
                }
            })
        } as unknown as ConfigurationService;

        const details = await resolveBehaveExecutionDetails(uri, 7, cfg);
        assert.ok(details);
        assert.strictEqual(details.executable, process.execPath);
        assert.deepStrictEqual(details.args, [
            echoArgvScript,
            '--tags=@a & @b',
            '-D',
            'greeting="¡Hola 日本語!"',
            './features/sub dir/login café 日本語.feature:7'
        ]);
    });
});
