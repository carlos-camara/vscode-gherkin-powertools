import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { ConfigurationService } from './configuration';
import { ResourceIdentity } from './utils/resourceIdentity';

let memoryAdditionalArgs: string | undefined = undefined;

export function clearMemoryArgs() {
    memoryAdditionalArgs = undefined;
}

export type ExecutionModeKind = 'task' | 'debug' | 'testrun';

export interface PendingExecutionReservationHandle {
    readonly kind: 'pending';
    readonly token: symbol;
    readonly mode: ExecutionModeKind;
    readonly startedAt: number;
}

export interface ProcessExecutionHandle {
    readonly kind: 'process';
    readonly token: symbol;
    readonly child: cp.ChildProcess;
}

export type ActiveExecutionHandle =
    | PendingExecutionReservationHandle
    | ProcessExecutionHandle
    | vscode.TaskExecution
    | vscode.DebugSession;

export interface ExecutionReservation {
    readonly key: string;
    readonly token: symbol;
    bind(handle: vscode.TaskExecution | vscode.DebugSession | cp.ChildProcess): void;
    release(): void;
}

export const activeExecutions = new Map<string, ActiveExecutionHandle>();
const reservationTokens = new Map<string, symbol>();

export function getExecutionSignature(
    uri: vscode.Uri,
    line: number | undefined,
    workspaceFolder?: vscode.WorkspaceFolder
): string {
    const folder = workspaceFolder ?? vscode.workspace.getWorkspaceFolder(uri);
    const rootScope = folder ? ResourceIdentity.getCanonicalUriString(folder.uri) : 'no-workspace';
    const targetUri = ResourceIdentity.getCanonicalUriString(uri);
    return `${rootScope}::${targetUri}#${line ?? 'all'}`;
}

/**
 * Synchronously reserves a scoped execution slot before any asynchronous setup
 * (such as interpreter lookup, extension activation, or process spawn) begins.
 * Returns `undefined` if an execution for the exact same `(workspaceRoot, uri, line)`
 * is already reserved or running.
 */
export function tryReserveExecution(
    uri: vscode.Uri,
    line: number | undefined,
    mode: ExecutionModeKind,
    workspaceFolder?: vscode.WorkspaceFolder
): ExecutionReservation | undefined {
    const key = getExecutionSignature(uri, line, workspaceFolder);
    if (activeExecutions.has(key)) {
        return undefined;
    }

    const token = Symbol(key);
    const pendingHandle: PendingExecutionReservationHandle = {
        kind: 'pending',
        token,
        mode,
        startedAt: Date.now()
    };
    activeExecutions.set(key, pendingHandle);
    reservationTokens.set(key, token);

    let released = false;
    return {
        key,
        token,
        bind(handle: vscode.TaskExecution | vscode.DebugSession | cp.ChildProcess) {
            if (released || reservationTokens.get(key) !== token) {
                return;
            }
            if ('pid' in handle || 'kill' in handle) {
                activeExecutions.set(key, { kind: 'process', token, child: handle as cp.ChildProcess });
            } else {
                activeExecutions.set(key, handle as vscode.TaskExecution | vscode.DebugSession);
            }
        },
        release() {
            if (released) {
                return;
            }
            released = true;
            if (reservationTokens.get(key) === token) {
                reservationTokens.delete(key);
                activeExecutions.delete(key);
            }
        }
    };
}

export function clearAllExecutionReservations(): void {
    activeExecutions.clear();
    reservationTokens.clear();
}

export function registerExecutionListeners(context: vscode.ExtensionContext) {
    context.subscriptions.push(
        vscode.tasks.onDidEndTask(e => {
            for (const [key, execution] of activeExecutions.entries()) {
                if (execution === e.execution) {
                    activeExecutions.delete(key);
                    reservationTokens.delete(key);
                    break;
                }
            }
        })
    );
    context.subscriptions.push(
        vscode.debug.onDidTerminateDebugSession(session => {
            for (const [key, execution] of activeExecutions.entries()) {
                if (execution === session) {
                    activeExecutions.delete(key);
                    reservationTokens.delete(key);
                    break;
                }
            }
        })
    );
}

interface ExecutionDetails {
    executable: string;
    args: string[];
}

export async function resolveBehaveExecutionDetails(
    uri: vscode.Uri,
    line: number | undefined,
    configService: ConfigurationService
): Promise<ExecutionDetails | undefined> {
    const config = configService.getConfiguration(uri);
    
    let executable: string;
    let baseArgs: string[] = [];
    
    const configuredExecution = config.behave.execution;
    
    if (configuredExecution.executable !== 'behave' || configuredExecution.arguments.length > 0) {
        // Use the new structured config
        executable = configuredExecution.executable;
        baseArgs = [...configuredExecution.arguments];
    } else {
        const pythonExt = vscode.extensions.getExtension('ms-python.python');
        let pythonExecParts: string[] | undefined;
        
        if (pythonExt) {
            if (!pythonExt.isActive) {
                await pythonExt.activate();
            }
            try {
                const api = pythonExt.exports;
                const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
                if (api.settings && api.settings.getExecutionDetails) {
                    const details = api.settings.getExecutionDetails(workspaceFolder?.uri);
                    if (details && details.execCommand && details.execCommand.length > 0) {
                        pythonExecParts = details.execCommand;
                    }
                }
            } catch (e) {
                // Ignore python ext API errors
            }
        }
        
        const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
        if (workspaceFolder) {
            const execPath = pythonExecParts && pythonExecParts.length > 0 ? pythonExecParts[0] : '';
            if (!execPath || !path.isAbsolute(execPath) || !execPath.startsWith(workspaceFolder.uri.fsPath)) {
                const commonVenvs = ['.venv', 'venv', 'env'];
                for (const venv of commonVenvs) {
                    const binPath = path.join(workspaceFolder.uri.fsPath, venv, 'bin', 'python');
                    const scriptsPath = path.join(workspaceFolder.uri.fsPath, venv, 'Scripts', 'python.exe');
                    if (fs.existsSync(binPath)) {
                        pythonExecParts = [binPath];
                        break;
                    } else if (fs.existsSync(scriptsPath)) {
                        pythonExecParts = [scriptsPath];
                        break;
                    }
                }
            }
        }
        
        if (pythonExecParts && pythonExecParts.length > 0) {
            executable = pythonExecParts[0];
            baseArgs = [...pythonExecParts.slice(1), '-m', 'behave'];
        } else {
            executable = 'behave';
            baseArgs = [];
        }
    }

    if (config.behave.localExecutable && config.behave.localExecutable.trim().length > 0) {
        executable = config.behave.localExecutable.trim();
    }

    let additionalArgs: string[];
    if (memoryAdditionalArgs !== undefined) {
        additionalArgs = parseArgsStringToVector(memoryAdditionalArgs);
    } else {
        additionalArgs = [...config.behave.additionalArguments];
    }
    
    additionalArgs = additionalArgs.filter(a => a.trim().length > 0);
    
    let pathArg = uri.fsPath;
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    if (workspaceFolder) {
        pathArg = './' + vscode.workspace.asRelativePath(uri, false);
    }
    
    if (line !== undefined) {
        pathArg = `${pathArg}:${line}`;
    }
    
    const args = [...baseArgs, ...additionalArgs, pathArg];
    
    return { executable, args };
}

export async function runBehave(uri: vscode.Uri, line: number | undefined, configService: ConfigurationService) {
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    if (!workspaceFolder) {
        vscode.window.showErrorMessage('Open a workspace to execute tests.');
        return;
    }

    const reservation = tryReserveExecution(uri, line, 'task', workspaceFolder);
    if (!reservation) {
        vscode.window.showWarningMessage('This test is already running.');
        return;
    }

    let boundToTask = false;
    try {
        const details = await resolveBehaveExecutionDetails(uri, line, configService);
        if (!details) {
            return;
        }

        const taskName = line !== undefined ? `Behave Scenario (Line ${line})` : `Behave Feature`;

        const execution = new vscode.ProcessExecution(details.executable, details.args, {
            env: { ...process.env, FORCE_COLOR: '1', BEHAVE_COLOR: 'always' }
        });

        const task = new vscode.Task(
            { type: 'gherkinPowerTools', command: 'run' },
            workspaceFolder,
            taskName,
            'Gherkin PowerTools',
            execution
        );

        task.presentationOptions = {
            echo: true,
            focus: true,
            panel: vscode.TaskPanelKind.Dedicated,
            showReuseMessage: false,
            clear: true
        };

        const taskExecution = await vscode.tasks.executeTask(task);
        reservation.bind(taskExecution);
        boundToTask = true;
    } finally {
        if (!boundToTask) {
            reservation.release();
        }
    }
}

export async function runBehaveWithPrompt(uri: vscode.Uri, _line: number | undefined, configService: ConfigurationService) {
    const config = configService.getConfiguration(uri);
    
    let defaultArgsStr = config.behave.additionalArguments.join(' ');
    if (memoryAdditionalArgs !== undefined) {
        defaultArgsStr = memoryAdditionalArgs;
    }
    
    const newArgsStr = await vscode.window.showInputBox({
        prompt: "Edit Behave additional arguments (e.g., --tags=@wip --no-capture)",
        value: defaultArgsStr,
        placeHolder: "Enter additional arguments..."
    });
    
    if (newArgsStr !== undefined) {
        const action = await vscode.window.showInformationMessage(
            'Execution arguments updated. Do you want to save them permanently to your Workspace Settings?',
            'Save to Workspace',
            'Just for this session'
        );

        if (action === 'Save to Workspace') {
            const argsArray = parseArgsStringToVector(newArgsStr);
            const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
            const target = workspaceFolder ? vscode.ConfigurationTarget.WorkspaceFolder : vscode.ConfigurationTarget.Workspace;
            await vscode.workspace.getConfiguration('gherkinPowerTools.behave', uri).update('additionalArguments', argsArray, target);
            memoryAdditionalArgs = undefined;
            vscode.window.showInformationMessage('Execution arguments saved.');
        } else if (action === 'Just for this session') {
            memoryAdditionalArgs = newArgsStr;
            vscode.window.showInformationMessage('Execution arguments updated for this session.');
        }
    }
}

export function parseArgsStringToVector(argsString: string): string[] {
    const args: string[] = [];
    let currentArg = '';
    let inQuotes = false;
    let quoteChar = '';

    for (let i = 0; i < argsString.length; i++) {
        const char = argsString[i];
        if (char === ' ' && !inQuotes) {
            if (currentArg.length > 0) {
                args.push(currentArg);
                currentArg = '';
            }
        } else if ((char === '"' || char === "'") && !inQuotes) {
            inQuotes = true;
            quoteChar = char;
        } else if (char === quoteChar && inQuotes) {
            inQuotes = false;
            quoteChar = '';
        } else {
            currentArg += char;
        }
    }
    if (currentArg.length > 0) {
        args.push(currentArg);
    }
    return args;
}

export async function debugBehave(
    uri: vscode.Uri,
    line: number | undefined,
    configService: ConfigurationService,
    onEvent?: (event: any) => void
) {
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    const reservation = tryReserveExecution(uri, line, 'debug', workspaceFolder);
    if (!reservation) {
        vscode.window.showWarningMessage('This test is already running.');
        return;
    }

    let delegatedToPromise = false;
    try {
        const pythonExtension = vscode.extensions.getExtension('ms-python.python');
        const debugpyExtension = vscode.extensions.getExtension('ms-python.debugpy');

        if (!pythonExtension && !debugpyExtension) {
            const action = await vscode.window.showErrorMessage(
                'The Python extension is required to debug Behave scenarios. Please install it to use this feature.',
                'Install Python Extension'
            );
            if (action === 'Install Python Extension') {
                vscode.commands.executeCommand('extension.open', 'ms-python.python');
            }
            return;
        }

        if (!workspaceFolder) {
            vscode.window.showErrorMessage('Open a workspace to start debugging.');
            return;
        }

        const config = configService.getConfiguration(uri);

        let additionalArgs: string[];
        if (memoryAdditionalArgs !== undefined) {
            additionalArgs = parseArgsStringToVector(memoryAdditionalArgs);
        } else {
            additionalArgs = [...config.behave.additionalArguments];
        }
        additionalArgs = additionalArgs.filter(a => a.trim().length > 0);

        let pathArg = './' + vscode.workspace.asRelativePath(uri, false);
        if (line !== undefined) {
            pathArg = `${pathArg}:${line}`;
        }

        const debugArgs: string[] = [...additionalArgs];
        const debugEnv: Record<string, string> = { FORCE_COLOR: '1', BEHAVE_COLOR: 'always' };
        let eventsFilePath: string | undefined;

        if (onEvent) {
            const assetsPath = path.join(__dirname, '..', 'assets');
            eventsFilePath = path.join(
                os.tmpdir(),
                `gherkin-pt-debug-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.ndjson`
            );
            try {
                fs.writeFileSync(eventsFilePath, '', { mode: 0o600 });
                if (!debugArgs.includes('-f') && !debugArgs.includes('--format')) {
                    debugArgs.push('-f', 'pretty');
                }
                if (
                    line !== undefined &&
                    !debugArgs.includes('--no-skipped') &&
                    !debugArgs.includes('--show-skipped') &&
                    !debugArgs.includes('-k')
                ) {
                    debugArgs.push('--no-skipped');
                }
                debugArgs.push('-f', 'vscode_behave_formatter:VSCodeFormatter');
                debugEnv.PYTHONPATH = process.env.PYTHONPATH
                    ? `${assetsPath}${path.delimiter}${process.env.PYTHONPATH}`
                    : assetsPath;
                debugEnv.VSCODE_BEHAVE_EVENTS_FILE = eventsFilePath;
            } catch {
                eventsFilePath = undefined;
            }
        }
        debugArgs.push(pathArg);

        const debugConfig: vscode.DebugConfiguration = {
            name: "Debug Behave (PowerTools)",
            type: "python",
            request: "launch",
            module: "behave",
            args: debugArgs,
            console: "internalConsole",
            justMyCode: true,
            env: debugEnv
        };

        delegatedToPromise = true;
        return await new Promise<void>(async (resolve, reject) => {
            let activeSession: vscode.DebugSession | undefined;
            let isResolved = false;
            let startTimeout: ReturnType<typeof setTimeout> | undefined;
            let fallbackTimeout: ReturnType<typeof setTimeout> | undefined;
            let pollInterval: ReturnType<typeof setInterval> | undefined;
            let lastByteOffset = 0;
            let lineBuffer = '';

            const drainEvents = () => {
                if (!eventsFilePath || !onEvent) { return; }
                try {
                    const stat = fs.statSync(eventsFilePath);
                    if (stat.size <= lastByteOffset) { return; }
                    const bytesToRead = stat.size - lastByteOffset;
                    const buf = Buffer.alloc(bytesToRead);
                    const fd = fs.openSync(eventsFilePath, 'r');
                    try {
                        const bytesRead = fs.readSync(fd, buf, 0, bytesToRead, lastByteOffset);
                        lastByteOffset += bytesRead;
                        lineBuffer += buf.toString('utf8', 0, bytesRead);
                    } finally {
                        fs.closeSync(fd);
                    }

                    const lines = lineBuffer.split(/\r?\n/);
                    lineBuffer = lines.pop() ?? '';
                    for (const rawLine of lines) {
                        const trimmed = rawLine.trim();
                        if (!trimmed) { continue; }
                        try {
                            onEvent(JSON.parse(trimmed));
                        } catch {
                            // Ignore partial or malformed lines
                        }
                    }
                } catch {
                    // Temp file may not exist yet or was cleaned up
                }
            };

            const cleanup = () => {
                if (pollInterval) { clearInterval(pollInterval); pollInterval = undefined; }
                drainEvents();
                if (eventsFilePath) {
                    try {
                        fs.rmSync(eventsFilePath, { force: true });
                    } catch {
                        // Best-effort temp file cleanup
                    }
                    eventsFilePath = undefined;
                }
                if (startTimeout) { clearTimeout(startTimeout); startTimeout = undefined; }
                if (fallbackTimeout) { clearTimeout(fallbackTimeout); fallbackTimeout = undefined; }
                startDisposable.dispose();
                terminateDisposable.dispose();
                reservation.release();
            };

            const cleanupAndResolve = () => {
                cleanup();
                if (!isResolved) {
                    isResolved = true;
                    resolve();
                }
            };

            if (eventsFilePath && onEvent) {
                pollInterval = setInterval(drainEvents, 100);
            }

            const startDisposable = vscode.debug.onDidStartDebugSession(session => {
                if (
                    session.name === debugConfig.name ||
                    (session.configuration.type === 'python' && session.configuration.module === 'behave' && session.configuration.args?.includes(pathArg))
                ) {
                    activeSession = session;
                    reservation.bind(session);
                    if (startTimeout) { clearTimeout(startTimeout); startTimeout = undefined; }
                    startDisposable.dispose();
                }
            });

            startTimeout = setTimeout(() => {
                startTimeout = undefined;
                startDisposable.dispose();
            }, 5000);

            const terminateDisposable = vscode.debug.onDidTerminateDebugSession(session => {
                if (activeSession && session === activeSession) {
                    cleanupAndResolve();
                } else if (
                    !activeSession &&
                    (session.name === debugConfig.name || (session.configuration.type === 'python' && session.configuration.module === 'behave' && session.configuration.args?.includes(pathArg)))
                ) {
                    cleanupAndResolve();
                }
            });

            try {
                const started = await vscode.debug.startDebugging(workspaceFolder, debugConfig);
                if (!started) {
                    cleanupAndResolve();
                    return;
                }
            } catch (err) {
                cleanup();
                if (!isResolved) {
                    isResolved = true;
                    reject(err);
                }
                return;
            }

            // Force focus to the Debug Console
            vscode.commands.executeCommand('workbench.panel.repl.view.focus');

            // 10 minute absolute fallback timeout to prevent infinite hanging
            fallbackTimeout = setTimeout(() => {
                cleanupAndResolve();
            }, 10 * 60 * 1000);
        });
    } finally {
        if (!delegatedToPromise) {
            reservation.release();
        }
    }
}

/**
 * Spawns Behave as a child process for the Test Explorer run handler.
 * Unlike runBehave() (which uses a VS Code Task), this function captures
 * stdout and stderr and delivers them line-by-line via `onOutput`, allowing
 * the TestController to pipe output into `run.appendOutput()` so that the
 * TEST RESULTS panel shows the full Behave output instead of
 * "The test case did not report any output."
 *
 * @returns A promise that resolves with the process exit code (or null on timeout/cancel).
 */
export async function runBehaveForTestRun(
    uri: vscode.Uri,
    line: number | undefined,
    configService: ConfigurationService,
    onOutput: (text: string) => void,
    token: vscode.CancellationToken,
    onEvent?: (event: any) => void,
    existingReservation?: ExecutionReservation
): Promise<number | null> {
    if (token.isCancellationRequested) {
        return null;
    }

    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    if (!workspaceFolder) {
        onOutput('\r\n\x1b[31mError: Cannot run Behave against a file outside of a workspace folder.\x1b[0m\r\n');
        return null;
    }

    // Reserve scoped execution slot synchronously before any async setup (interpreter lookup / activation)
    const ownsReservation = !existingReservation;
    const reservation = existingReservation ?? tryReserveExecution(uri, line, 'testrun', workspaceFolder);
    if (!reservation) {
        onOutput('\r\n\x1b[33m[Gherkin PowerTools] Skipping duplicate execution: this test target is already running.\x1b[0m\r\n');
        return null;
    }

    try {
        let details: ExecutionDetails | undefined;
        try {
            details = await resolveBehaveExecutionDetails(uri, line, configService);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            onOutput(`\r\n\x1b[31m[Gherkin PowerTools] Failed to resolve Python/Behave execution details: ${msg}\x1b[0m\r\n`);
            return null;
        }

        if (token.isCancellationRequested) {
            return null;
        }
        if (!details) {
            return null;
        }

        const cwd = workspaceFolder.uri.fsPath;

        // Inject custom formatter for real-time updates
        const assetsPath = path.join(__dirname, '..', 'assets');
        const pathArg = details.args.pop();

        // Ensure pretty formatter is still used for stdout if no formatter is specified
        if (!details.args.includes('-f') && !details.args.includes('--format')) {
            details.args.push('-f', 'pretty');
        }

        // Disable behave's internal capture so VS Code Test Results panel gets all stdout/stderr natively
        if (!details.args.includes('--no-capture')) {
            details.args.push('--no-capture');
        }
        if (!details.args.includes('--no-capture-stderr')) {
            details.args.push('--no-capture-stderr');
        }

        // When targeting a single scenario or example row, hide unrelated skipped scenarios from
        // Test Results output unless the user explicitly requested --show-skipped / -k.
        if (
            line !== undefined &&
            !details.args.includes('--no-skipped') &&
            !details.args.includes('--show-skipped') &&
            !details.args.includes('-k')
        ) {
            details.args.push('--no-skipped');
        }

        details.args.push('-f', 'vscode_behave_formatter:VSCodeFormatter');
        if (pathArg) {
            details.args.push(pathArg);
        }

        return await new Promise<number | null>((resolve) => {
            const env: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '1', BEHAVE_COLOR: 'always' };
            if (env.PYTHONPATH) {
                env.PYTHONPATH = `${assetsPath}${path.delimiter}${env.PYTHONPATH}`;
            } else {
                env.PYTHONPATH = assetsPath;
            }

            const child = cp.spawn(details!.executable, details!.args, {
                cwd,
                shell: false, // Security constraint: Never use shell execution
                env
            });
            reservation.bind(child);

            // Isolate stdout and stderr buffers so stderr output can never interleave mid-line
            // with chunked `##VSCODE_BEHAVE_EVENT:` JSON events emitted on stdout.
            let stdoutBuffer = '';
            let stderrBuffer = '';
            let settled = false;

            const processLine = (rawLine: string, parseEvents: boolean) => {
                if (parseEvents && rawLine.startsWith('##VSCODE_BEHAVE_EVENT:')) {
                    if (onEvent) {
                        try {
                            const eventJson = rawLine.substring('##VSCODE_BEHAVE_EVENT:'.length).trim();
                            const event = JSON.parse(eventJson);
                            onEvent(event);
                        } catch {
                            // ignore malformed event frames
                        }
                    }
                } else {
                    // Send to VS Code terminal replacing newlines with \r\n
                    onOutput(rawLine.replace(/(?<!\r)\n/g, '\r\n'));
                }
            };

            const handleStdout = (data: Buffer) => {
                stdoutBuffer += data.toString('utf8');
                let newlineIndex: number;
                while ((newlineIndex = stdoutBuffer.indexOf('\n')) !== -1) {
                    const outLine = stdoutBuffer.substring(0, newlineIndex + 1);
                    stdoutBuffer = stdoutBuffer.substring(newlineIndex + 1);
                    processLine(outLine, true);
                }
            };

            const handleStderr = (data: Buffer) => {
                stderrBuffer += data.toString('utf8');
                let newlineIndex: number;
                while ((newlineIndex = stderrBuffer.indexOf('\n')) !== -1) {
                    const outLine = stderrBuffer.substring(0, newlineIndex + 1);
                    stderrBuffer = stderrBuffer.substring(newlineIndex + 1);
                    processLine(outLine, false);
                }
            };

            child.stdout?.on('data', handleStdout);
            child.stderr?.on('data', handleStderr);

            const settle = (code: number | null) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                cancelDisposable.dispose();
                resolve(code);
            };

            // Respect cancellation: kill the child process and clear pending timeout
            const cancelDisposable = token.onCancellationRequested(() => {
                child.kill('SIGKILL');
                settle(null);
            });

            // Safety timeout: 5 minutes
            const timeout = setTimeout(() => {
                child.kill('SIGKILL');
                settle(null);
            }, 5 * 60 * 1000);

            child.on('close', (code) => {
                if (stdoutBuffer.length > 0) {
                    processLine(stdoutBuffer, true);
                    stdoutBuffer = '';
                }
                if (stderrBuffer.length > 0) {
                    processLine(stderrBuffer, false);
                    stderrBuffer = '';
                }
                settle(code ?? null);
            });

            child.on('error', (err) => {
                onOutput(`[Gherkin PowerTools] Failed to start Behave: ${err.message}\r\n`);
                settle(null);
            });
        });
    } finally {
        if (ownsReservation) {
            reservation.release();
        }
    }
}
