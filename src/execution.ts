import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as path from 'path';
import * as fs from 'fs';
import { StringDecoder } from 'string_decoder';
import { ConfigurationService } from './configuration';
import { ResourceIdentity } from './utils/resourceIdentity';
import { resolveWorkspaceRootForUri } from './utils/workspaceScope';
import { probeFileStat } from './utils/asyncFs';
import {
    resolveRelativeExecutionTargetPath,
    validateExecutionWorkspaceHost
} from './utils/remoteEnvironment';
import { getUriBaseName } from './utils/sourceNavigation';
import { getWorkspaceTrustMessage, isWorkspaceTrusted, requireWorkspaceTrust } from './utils/workspaceTrust';
import { stripAnsi } from './executionInspector/core';
import { logger } from './logger';
import {
    ExecutionResolutionSource,
    InvalidExecutionExecutableError,
    ManagedTempResource,
    ProcessFailureDiagnostic,
    classifySpawnError,
    clearLocalVenvProbeCache,
    containsSensitiveExecutionArg,
    createManagedTempFile,
    detectLocalWorkspaceVenvPython,
    detectWorkspacePluginShadowing,
    formatArgsVectorForPrompt,
    formatRedactedCommandForLog,
    getLocalVenvProbeCacheSize,
    invalidateLocalVenvProbeCache,
    isPythonExecutableName,
    redactCommandLogText,
    resolveSelectedPythonFromExtension,
    runManagedPythonProcess,
    sanitizePythonChildEnv,
    terminateOwnedProcessTree,
    validateExecutionArgv,
    validateExplicitExecutable
} from './pythonRuntime';
import { createLineStreamSecretRedactor } from './utils/secretRedaction';

export {
    ExecutionResolutionSource,
    InvalidExecutionExecutableError,
    ProcessFailureDiagnostic,
    ProcessFailureKind,
    TerminateProcessOptions,
    classifySpawnError,
    containsSensitiveExecutionArg,
    formatArgsVectorForPrompt,
    formatRedactedCommandForLog,
    redactCommandLogText,
    redactExecutionArgs,
    terminateOwnedProcessTree,
    validateExecutionArgv,
    validateExplicitExecutable
} from './pythonRuntime';

export type ExecutionFrameworkId = 'behave' | string;

interface SessionExecutionArgsEntry {
    readonly projectKey: string;
    readonly framework: string;
    readonly args: readonly string[];
}

/**
 * Volatile, strictly in-memory temporary execution arguments isolated by
 * `(workspaceRoot/projectKey, framework)`. Never persisted to disk, settings,
 * or VS Code state so sensitive runtime tokens cannot leak across sessions.
 */
const sessionAdditionalArgs = new Map<string, SessionExecutionArgsEntry>();

function normalizeFrameworkKey(framework: ExecutionFrameworkId = 'behave'): string {
    const trimmed = String(framework || 'behave').trim().toLowerCase();
    return trimmed.length > 0 ? trimmed : 'behave';
}

function getProjectScopeKey(uri: vscode.Uri, workspaceFolder?: vscode.WorkspaceFolder): string {
    if (workspaceFolder) {
        return ResourceIdentity.getCanonicalUriString(workspaceFolder.uri);
    }
    const resolvedRoot = resolveWorkspaceRootForUri(uri);
    if (resolvedRoot) {
        return ResourceIdentity.getCanonicalUriString(resolvedRoot);
    }
    return `no-workspace::${ResourceIdentity.getCanonicalUriString(uri)}`;
}

export function getSessionExecutionArgsKey(
    uri: vscode.Uri,
    framework: ExecutionFrameworkId = 'behave',
    workspaceFolder?: vscode.WorkspaceFolder
): string {
    return `${getProjectScopeKey(uri, workspaceFolder)}::${normalizeFrameworkKey(framework)}`;
}

/**
 * Stores volatile session-only execution arguments strictly for a single
 * `(project, framework)` scope in memory. Never persists to disk or state.
 */
export function setSessionExecutionArgs(
    uri: vscode.Uri,
    args: string | readonly string[],
    framework: ExecutionFrameworkId = 'behave',
    workspaceFolder?: vscode.WorkspaceFolder
): readonly string[] {
    const parsed = typeof args === 'string' ? parseArgsStringToVector(args) : [...args];
    const normalized = Object.freeze(parsed.filter(a => a.trim().length > 0));
    const projectKey = getProjectScopeKey(uri, workspaceFolder);
    const frameworkKey = normalizeFrameworkKey(framework);
    const key = `${projectKey}::${frameworkKey}`;
    sessionAdditionalArgs.set(key, {
        projectKey,
        framework: frameworkKey,
        args: normalized
    });
    return [...normalized];
}

/**
 * Returns a defensive copy of active in-memory session arguments for
 * `(project, framework)`, or `undefined` when falling back to Workspace Settings.
 */
export function getSessionExecutionArgs(
    uri: vscode.Uri,
    framework: ExecutionFrameworkId = 'behave',
    workspaceFolder?: vscode.WorkspaceFolder
): readonly string[] | undefined {
    const entry = sessionAdditionalArgs.get(getSessionExecutionArgsKey(uri, framework, workspaceFolder));
    return entry ? [...entry.args] : undefined;
}

/**
 * Clears in-memory session arguments for a single `(project, framework)` scope.
 */
export function clearSessionExecutionArgs(
    uri: vscode.Uri,
    framework: ExecutionFrameworkId = 'behave',
    workspaceFolder?: vscode.WorkspaceFolder
): boolean {
    return sessionAdditionalArgs.delete(getSessionExecutionArgsKey(uri, framework, workspaceFolder));
}

/**
 * Evicts all temporary session arguments associated with a removed workspace folder
 * across every framework.
 */
export function clearWorkspaceSessionArgs(folderUri: vscode.Uri): number {
    const targetProjectKey = ResourceIdentity.getCanonicalUriString(folderUri);
    let removed = 0;
    for (const [key, entry] of sessionAdditionalArgs.entries()) {
        if (entry.projectKey === targetProjectKey) {
            sessionAdditionalArgs.delete(key);
            removed++;
        }
    }
    return removed;
}

/**
 * Returns the number of active scoped session argument overrides without
 * exposing raw argument strings or potential secret values.
 */
export function getActiveSessionArgsCount(): number {
    return sessionAdditionalArgs.size;
}

/**
 * Clears temporary in-memory execution arguments.
 * When `uri` is provided, clears only that `(project, framework)` scope;
 * when omitted, clears every scope across the extension.
 */
export function clearMemoryArgs(
    uri?: vscode.Uri,
    framework: ExecutionFrameworkId = 'behave',
    workspaceFolder?: vscode.WorkspaceFolder
): void {
    if (uri) {
        clearSessionExecutionArgs(uri, framework, workspaceFolder);
        return;
    }
    sessionAdditionalArgs.clear();
}

/**
 * Synchronously resolves and freezes the effective additional arguments for a
 * launch using strict precedence and strict framework separation:
 * 1. Scoped in-memory session override for `(project, framework)` (if present)
 * 2. Explicit framework-scoped configured arguments when supplied by caller
 * 3. Framework-specific resource-scoped configured arguments:
 *    - `behave` reads ONLY `behave.additionalArguments`
 *    - `pytest-bdd` reads ONLY `pytest.additionalArguments`
 *    - Behave arguments are NEVER copied into pytest (and vice versa)
 *
 * Callers capture this snapshot synchronously before any asynchronous setup so
 * mid-run setting or session edits never mutate an in-flight execution.
 */
export function snapshotExecutionAdditionalArgs(
    uri: vscode.Uri,
    configService: ConfigurationService,
    framework: ExecutionFrameworkId = 'behave',
    workspaceFolder?: vscode.WorkspaceFolder,
    frameworkConfiguredArgs?: readonly string[]
): readonly string[] {
    const normalizedFw = normalizeFrameworkKey(framework);
    const sessionArgs = getSessionExecutionArgs(uri, normalizedFw, workspaceFolder);
    if (sessionArgs !== undefined) {
        return Object.freeze(sessionArgs.filter(a => a.trim().length > 0));
    }
    if (frameworkConfiguredArgs !== undefined) {
        return Object.freeze(frameworkConfiguredArgs.filter(a => a.trim().length > 0));
    }
    if (normalizedFw === 'behave') {
        const config = configService.getConfiguration(uri);
        const configured = config?.behave?.additionalArguments ?? [];
        return Object.freeze(configured.filter(a => a.trim().length > 0));
    }
    if (normalizedFw === 'pytest-bdd') {
        const config = configService.getConfiguration(uri);
        const configured = config?.pytest?.additionalArguments ?? [];
        return Object.freeze(configured.filter(a => a.trim().length > 0));
    }
    return Object.freeze([]);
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
interface ExecutionReservationMeta {
    readonly rootScope: string;
    readonly targetUri: string;
    readonly line: number | undefined;
    readonly mode: ExecutionModeKind;
}
const reservationMeta = new Map<string, ExecutionReservationMeta>();

function resolveExecutionScope(
    uri: vscode.Uri,
    workspaceFolder?: vscode.WorkspaceFolder
): { rootScope: string; targetUri: string } {
    const rootUri = workspaceFolder?.uri ?? resolveWorkspaceRootForUri(uri);
    const rootScope = rootUri ? ResourceIdentity.getCanonicalUriString(rootUri) : 'no-workspace';
    const targetUri = ResourceIdentity.getCanonicalUriString(uri);
    return { rootScope, targetUri };
}

export function getExecutionSignature(
    uri: vscode.Uri,
    line: number | undefined,
    workspaceFolder?: vscode.WorkspaceFolder
): string {
    const { rootScope, targetUri } = resolveExecutionScope(uri, workspaceFolder);
    return `${rootScope}::${targetUri}#${line ?? 'all'}`;
}

/**
 * Returns `true` when an active execution in the same workspace root already covers
 * the requested target — either via an exact `(rootScope, targetUri, line)` match
 * or via an overlapping file-level (`line === undefined`) vs scenario-level
 * (`line !== undefined`) execution on the exact same `.feature` file.
 *
 * Independent targets remain concurrent:
 * - Separate workspace roots are always isolated, even with identical file/scenario names.
 * - Different `.feature` files in the same workspace root run concurrently.
 * - Disjoint scenario lines within the same `.feature` file run concurrently.
 */
export function hasOverlappingExecution(
    uri: vscode.Uri,
    line: number | undefined,
    workspaceFolder?: vscode.WorkspaceFolder
): boolean {
    const { rootScope, targetUri } = resolveExecutionScope(uri, workspaceFolder);
    const key = `${rootScope}::${targetUri}#${line ?? 'all'}`;
    if (activeExecutions.has(key)) {
        return true;
    }
    for (const [existingKey, meta] of reservationMeta.entries()) {
        if (!activeExecutions.has(existingKey)) {
            continue;
        }
        if (meta.rootScope === rootScope && meta.targetUri === targetUri) {
            if (meta.line === line || meta.line === undefined || line === undefined) {
                return true;
            }
        }
    }
    return false;
}

/**
 * Synchronously reserves a scoped execution slot before any asynchronous setup
 * (such as interpreter lookup, extension activation, or process spawn) begins.
 *
 * Concurrency policy:
 * - Separate workspace roots: always allowed concurrently.
 * - Same workspace root, disjoint `.feature` files or disjoint scenario lines: allowed concurrently.
 * - Same workspace root, exact duplicate target OR overlapping file-level (`#all`)
 *   vs scenario-level (`#line`) execution on the same `.feature` file: rejected (`undefined`).
 */
export function tryReserveExecution(
    uri: vscode.Uri,
    line: number | undefined,
    mode: ExecutionModeKind,
    workspaceFolder?: vscode.WorkspaceFolder
): ExecutionReservation | undefined {
    const { rootScope, targetUri } = resolveExecutionScope(uri, workspaceFolder);
    const key = `${rootScope}::${targetUri}#${line ?? 'all'}`;
    if (hasOverlappingExecution(uri, line, workspaceFolder)) {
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
    reservationMeta.set(key, { rootScope, targetUri, line, mode });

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
                reservationMeta.delete(key);
                activeExecutions.delete(key);
            }
        }
    };
}

export function getExecutionResourceCounts(): Readonly<{
    activeExecutions: number;
    reservationTokens: number;
    reservationMeta: number;
    sessionAdditionalArgs: number;
    localVenvProbeCacheSize: number;
}> {
    return Object.freeze({
        activeExecutions: activeExecutions.size,
        reservationTokens: reservationTokens.size,
        reservationMeta: reservationMeta.size,
        sessionAdditionalArgs: sessionAdditionalArgs.size,
        localVenvProbeCacheSize: getLocalVenvProbeCacheSize()
    });
}

export function clearExecutionProbeCaches(): void {
    clearLocalVenvProbeCache();
}

export function clearAllExecutionReservations(): void {
    activeExecutions.clear();
    reservationTokens.clear();
    reservationMeta.clear();
    clearLocalVenvProbeCache();
}

function terminateActiveExecutionHandle(handle: ActiveExecutionHandle): void {
    try {
        if (handle && typeof handle === 'object' && 'kind' in handle) {
            if (handle.kind === 'process') {
                terminateOwnedProcessTree(handle.child);
            }
        } else if (handle && typeof (handle as vscode.TaskExecution).terminate === 'function') {
            (handle as vscode.TaskExecution).terminate();
        } else if (handle && 'configuration' in handle) {
            void vscode.debug.stopDebugging(handle as vscode.DebugSession);
        }
    } catch {
        // Best-effort teardown
    }
}

/**
 * Cancels and cleans up only the active executions (child processes, tasks, debug
 * sessions, and reservations) belonging to `folderUri`, leaving executions in
 * other workspace roots completely untouched.
 */
export function cancelExecutionsUnderRoot(folderUri: vscode.Uri): number {
    const canonicalRoot = ResourceIdentity.getCanonicalUriString(folderUri);
    const matchingKeys: string[] = [];

    for (const [key, meta] of reservationMeta.entries()) {
        if (
            ResourceIdentity.areEqual(meta.rootScope, canonicalRoot) ||
            ResourceIdentity.isUriUnderRoot(meta.rootScope, canonicalRoot) ||
            ResourceIdentity.isUriUnderRoot(meta.targetUri, canonicalRoot)
        ) {
            matchingKeys.push(key);
        }
    }

    let cancelled = 0;
    for (const key of matchingKeys) {
        const handle = activeExecutions.get(key);
        activeExecutions.delete(key);
        reservationTokens.delete(key);
        reservationMeta.delete(key);
        if (handle) {
            terminateActiveExecutionHandle(handle);
        }
        cancelled++;
    }
    return cancelled;
}

/**
 * Stops all currently owned active child processes, VS Code tasks, and debug
 * sessions tracked by this extension (invoked during extension deactivation).
 */
export function disposeAllActiveExecutions(): void {
    const entries = Array.from(activeExecutions.values());
    activeExecutions.clear();
    reservationTokens.clear();
    reservationMeta.clear();
    sessionAdditionalArgs.clear();
    clearLocalVenvProbeCache();

    for (const handle of entries) {
        terminateActiveExecutionHandle(handle);
    }
}

export function registerExecutionListeners(context?: vscode.ExtensionContext): vscode.Disposable[] {
    const disposables: vscode.Disposable[] = [
        vscode.tasks.onDidEndTask(e => {
            for (const [key, execution] of activeExecutions.entries()) {
                if (execution === e.execution) {
                    activeExecutions.delete(key);
                    reservationTokens.delete(key);
                    reservationMeta.delete(key);
                    break;
                }
            }
        }),
        vscode.debug.onDidTerminateDebugSession(session => {
            for (const [key, execution] of activeExecutions.entries()) {
                if (execution === session) {
                    activeExecutions.delete(key);
                    reservationTokens.delete(key);
                    reservationMeta.delete(key);
                    break;
                }
            }
        }),
        vscode.workspace.onDidChangeWorkspaceFolders(e => {
            for (const removed of e.removed) {
                cancelExecutionsUnderRoot(removed.uri);
                clearWorkspaceSessionArgs(removed.uri);
                invalidateLocalVenvProbeCache(ResourceIdentity.getCanonicalUriString(removed.uri));
            }
        })
    ];
    if (context) {
        context.subscriptions.push(...disposables);
    }
    return disposables;
}

export interface ExecutionDetails {
    executable: string;
    args: string[];
    source: ExecutionResolutionSource;
}

/**
 * Inspects captured runner output and exit code to produce actionable diagnostics
 * for formatter import errors, missing Behave installations, or unexpected exits.
 */
export function classifyRunnerOutputFailure(
    output: string,
    exitCode: number | null,
    executable?: string
): ProcessFailureDiagnostic | undefined {
    const clean = stripAnsi(output).trim();

    if (
        /vscode_behave_formatter/i.test(clean) &&
        /(ModuleNotFoundError|ImportError|No module named|Could not load formatter|Invalid format|FormatError|ConfigError|Traceback)/i.test(clean)
    ) {
        return {
            kind: 'formatter_import_failure',
            message: `Behave failed to load the Gherkin PowerTools formatter ("vscode_behave_formatter"). Ensure your interpreter wrapper preserves PYTHONPATH and uses a supported Behave version.\n${clean}`,
            rawDetail: clean
        };
    }

    if (
        /No module named ['"]?behave['"]?/i.test(clean) ||
        /\bbehave:\s*command not found\b/i.test(clean) ||
        /'behave' is not recognized/i.test(clean)
    ) {
        const envHint = executable ? ` ("${executable}")` : '';
        return {
            kind: 'missing_behave',
            message: `Behave is not installed in the selected Python environment${envHint}. Install it with "pip install behave" or select another interpreter.\n${clean}`,
            rawDetail: clean
        };
    }

    if (exitCode === null || exitCode !== 0) {
        const exitDesc = exitCode !== null ? `code ${exitCode}` : 'unexpected termination';
        return {
            kind: 'unexpected_exit',
            message: clean
                ? `Behave exited unexpectedly (${exitDesc}):\n${clean}`
                : `Behave exited unexpectedly (${exitDesc}) without reporting scenario results.`,
            rawDetail: clean || undefined
        };
    }

    return undefined;
}

/**
 * Resolves the Behave executable and argument vector following strict documented precedence:
 * 1. Explicit extension setting (`behave.localExecutable`, then explicit `behave.execution`)
 * 2. Selected Python interpreter from `ms-python.python` (resource-scoped; never overridden by local `.venv`)
 * 3. Local workspace virtual environment auto-detection (`.venv`, `venv`, `env`)
 * 4. `PATH` fallback (`behave`)
 *
 * Preserves executable and argument entries strictly separately (no shell string joining)
 * and throws `InvalidExecutionExecutableError` if an explicit selection is invalid instead
 * of silently substituting another interpreter.
 */
export async function resolveBehaveExecutionDetails(
    uri: vscode.Uri,
    line: number | undefined,
    configService: ConfigurationService,
    preSnapshottedAdditionalArgs?: readonly string[]
): Promise<ExecutionDetails | undefined> {
    const config = configService.getConfiguration(uri);
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    const resourceUri = workspaceFolder?.uri ?? uri;
    // Snapshot additional arguments synchronously at entry BEFORE any async interpreter lookup
    const additionalArgsSnapshot = preSnapshottedAdditionalArgs !== undefined
        ? preSnapshottedAdditionalArgs.filter(a => a.trim().length > 0)
        : [...snapshotExecutionAdditionalArgs(uri, configService, 'behave', workspaceFolder)];

    let executable: string;
    let baseArgs: string[] = [];
    let source: ExecutionResolutionSource;

    const configuredExecution = config.behave.execution;
    const rawLocalExecutable = config.behave.localExecutable;
    const hasLocalExecutable = rawLocalExecutable !== undefined && rawLocalExecutable.length > 0;
    const hasExplicitStructuredExecution =
        configuredExecution.executable !== 'behave' || configuredExecution.arguments.length > 0;

    if (hasLocalExecutable) {
        // Precedence 1A: Machine-specific explicit override (`gherkinPowerTools.behave.localExecutable`)
        const localExe = rawLocalExecutable!.trim();
        await validateExplicitExecutable(localExe, 'localExecutable', uri);
        executable = localExe;
        if (configuredExecution.arguments.length > 0) {
            baseArgs = [...configuredExecution.arguments];
        } else if (isPythonExecutableName(localExe)) {
            baseArgs = ['-m', 'behave'];
        } else {
            baseArgs = [];
        }
        source = 'localExecutable';
    } else if (hasExplicitStructuredExecution) {
        // Precedence 1B: Explicit portable setting (`gherkinPowerTools.behave.execution`)
        const configuredExe = configuredExecution.executable.trim();
        await validateExplicitExecutable(configuredExe, 'behaveExecution', uri);
        executable = configuredExe;
        baseArgs = [...configuredExecution.arguments];
        source = 'behaveExecution';
    } else {
        // Precedence 2: Selected Python interpreter from `ms-python.python`
        const pythonExecParts = await resolveSelectedPythonFromExtension(resourceUri);

        if (pythonExecParts && pythonExecParts.length > 0) {
            await validateExplicitExecutable(pythonExecParts[0], 'pythonExtension', uri);
            executable = pythonExecParts[0];
            baseArgs = [...pythonExecParts.slice(1), '-m', 'behave'];
            source = 'pythonExtension';
        } else {
            // Precedence 3: Local virtual environment detection (fallback ONLY when no interpreter is selected)
            const localVenvPython = workspaceFolder ? await detectLocalWorkspaceVenvPython(workspaceFolder) : undefined;
            if (localVenvPython) {
                executable = localVenvPython;
                baseArgs = ['-m', 'behave'];
                source = 'localVenv';
            } else {
                // Precedence 4: PATH fallback
                executable = 'behave';
                baseArgs = [];
                source = 'pathFallback';
            }
        }
    }

    const additionalArgs = [...additionalArgsSnapshot];

    let pathArg = resolveRelativeExecutionTargetPath(uri, workspaceFolder);

    if (line !== undefined) {
        pathArg = `${pathArg}:${line}`;
    }

    const args = [...baseArgs, ...additionalArgs, pathArg];
    validateExecutionArgv(args, source);

    return { executable, args, source };
}

/**
 * Returns `true` when `uri` is a local `file:` URI located inside an existing
 * workspace folder on disk, yet the `.feature` file itself no longer exists (`ENOENT`).
 * Skips remote/virtual schemes, synthetic paths outside the workspace root, and
 * unreadable files (`EACCES`/`EPERM`) so permission errors are never misclassified as deleted.
 */
export async function isDeletedWorkspaceFeatureFile(
    uri: vscode.Uri,
    workspaceFolder?: vscode.WorkspaceFolder
): Promise<boolean> {
    if (uri.scheme !== 'file') {
        return false;
    }
    const folder = workspaceFolder ?? vscode.workspace.getWorkspaceFolder(uri);
    if (!folder || folder.uri.scheme !== 'file') {
        return false;
    }
    if (!ResourceIdentity.isUriUnderRoot(uri, folder.uri) || ResourceIdentity.areEqual(uri, folder.uri)) {
        return false;
    }
    const [folderProbe, fileProbe] = await Promise.all([
        probeFileStat(folder.uri.fsPath),
        probeFileStat(uri.fsPath)
    ]);
    if (folderProbe.kind !== 'directory') {
        return false;
    }
    return fileProbe.kind === 'missing';
}

export async function runBehave(uri: vscode.Uri, line: number | undefined, configService: ConfigurationService) {
    if (!requireWorkspaceTrust('execution')) {
        return;
    }
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    if (!workspaceFolder) {
        vscode.window.showErrorMessage('Open a workspace to execute tests.');
        return;
    }
    const hostCheck = validateExecutionWorkspaceHost(workspaceFolder, uri);
    if (!hostCheck.supported) {
        vscode.window.showErrorMessage(hostCheck.reason);
        return;
    }

    const reservation = tryReserveExecution(uri, line, 'task', workspaceFolder);
    if (!reservation) {
        vscode.window.showWarningMessage('This test is already running.');
        return;
    }

    // Capture immutable argument snapshot synchronously at launch before async interpreter lookup
    const launchAdditionalArgs = snapshotExecutionAdditionalArgs(uri, configService, 'behave', workspaceFolder);

    let boundToTask = false;
    try {
        let details: ExecutionDetails | undefined;
        try {
            details = await resolveBehaveExecutionDetails(uri, line, configService, launchAdditionalArgs);
        } catch (err) {
            if (err instanceof InvalidExecutionExecutableError) {
                vscode.window.showErrorMessage(err.message);
                return;
            }
            throw err;
        }
        if (!details) {
            return;
        }
        if (await isDeletedWorkspaceFeatureFile(uri, workspaceFolder)) {
            vscode.window.showWarningMessage(`Source feature file no longer exists on disk: ${getUriBaseName(uri)}.`);
            return;
        }

        const taskName = line !== undefined ? `Behave Scenario (Line ${line})` : `Behave Feature`;

        const sanitizedEnv = sanitizePythonChildEnv(process.env, {
            FORCE_COLOR: '1',
            BEHAVE_COLOR: 'always',
            PYTHONIOENCODING: process.env.PYTHONIOENCODING || 'utf-8',
            PYTHONUTF8: process.env.PYTHONUTF8 || '1'
        });
        const taskEnv: Record<string, string> = {};
        for (const [k, v] of Object.entries(sanitizedEnv)) {
            if (typeof v === 'string') {
                taskEnv[k] = v;
            }
        }

        const execution = new vscode.ProcessExecution(details.executable, details.args, {
            cwd: workspaceFolder.uri.scheme === 'file' ? workspaceFolder.uri.fsPath : undefined,
            env: taskEnv
        });

        const task = new vscode.Task(
            { type: 'gherkinPowerTools', command: 'run' },
            workspaceFolder,
            taskName,
            'Gherkin PowerTools',
            execution
        );

        const hasSensitiveArgs = containsSensitiveExecutionArg(details.args);
        task.presentationOptions = {
            echo: !hasSensitiveArgs,
            focus: true,
            panel: vscode.TaskPanelKind.Dedicated,
            showReuseMessage: false,
            clear: true
        };

        logger.debug(`Executing Behave task: ${formatRedactedCommandForLog(details.executable, details.args)}`);

        try {
            const taskExecution = await vscode.tasks.executeTask(task);
            reservation.bind(taskExecution);
            boundToTask = true;
        } catch (err) {
            const diag = classifySpawnError(err, details.executable);
            vscode.window.showErrorMessage(diag.message);
            return;
        }
    } finally {
        if (!boundToTask) {
            reservation.release();
        }
    }
}

export async function promptExecutionArgs(
    uri: vscode.Uri,
    configService: ConfigurationService,
    framework: 'behave' | 'pytest-bdd' = 'behave',
    workspaceFolderOverride?: vscode.WorkspaceFolder
): Promise<void> {
    if (!requireWorkspaceTrust('execution')) {
        return;
    }
    const workspaceFolder =
        workspaceFolderOverride ??
        vscode.workspace.getWorkspaceFolder(uri) ??
        vscode.workspace.workspaceFolders?.find(folder => {
            const folderStr = folder.uri.toString();
            const prefix = folderStr.endsWith('/') ? folderStr : `${folderStr}/`;
            const targetStr = uri.toString();
            return targetStr === folderStr || targetStr.startsWith(prefix);
        });
    const existingSessionArgs = getSessionExecutionArgs(uri, framework, workspaceFolder);
    const config = configService.getConfiguration(uri);

    const configuredArgs =
        framework === 'pytest-bdd'
            ? (config.pytest?.additionalArguments ?? [])
            : (config.behave?.additionalArguments ?? []);
    const defaultArgsStr = existingSessionArgs !== undefined
        ? formatArgsVectorForPrompt(existingSessionArgs)
        : formatArgsVectorForPrompt(configuredArgs);

    const displayFramework = framework === 'pytest-bdd' ? 'pytest-bdd' : 'Behave';
    const exampleHint = framework === 'pytest-bdd' ? '-m smoke -v' : '--tags=@wip --no-capture';
    const settingsSection = framework === 'pytest-bdd' ? 'gherkinPowerTools.pytest' : 'gherkinPowerTools.behave';

    const title = workspaceFolder
        ? `Edit ${displayFramework} Test Arguments (${workspaceFolder.name})`
        : `Edit ${displayFramework} Test Arguments`;
    const scopeLabel = workspaceFolder ? ` for "${workspaceFolder.name}"` : '';
    const newArgsStr = await vscode.window.showInputBox({
        title,
        prompt: `Edit ${displayFramework} additional arguments${scopeLabel} (e.g., ${exampleHint}). Does not start a test run.`,
        value: defaultArgsStr,
        placeHolder: 'Enter additional arguments...'
    });

    if (newArgsStr !== undefined) {
        const actions = existingSessionArgs !== undefined
            ? ['Save to Workspace', 'Just for this session', 'Reset to Workspace Settings']
            : ['Save to Workspace', 'Just for this session'];
        const action = await vscode.window.showInformationMessage(
            `Update ${displayFramework} execution arguments${scopeLabel}? Changes apply to future runs without launching tests now.`,
            ...actions
        );

        if (action === 'Save to Workspace') {
            const argsArray = parseArgsStringToVector(newArgsStr);
            if (containsSensitiveExecutionArg(argsArray)) {
                // Never persist secret-like arguments into Workspace Settings on disk
                setSessionExecutionArgs(uri, argsArray, framework, workspaceFolder);
                vscode.window.showWarningMessage(
                    'Detected potential secret values in execution arguments. Kept in memory for this session only and not saved to Workspace Settings.'
                );
                return;
            }
            const target = workspaceFolder ? vscode.ConfigurationTarget.WorkspaceFolder : vscode.ConfigurationTarget.Workspace;
            await vscode.workspace.getConfiguration(settingsSection, uri).update('additionalArguments', argsArray, target);
            clearSessionExecutionArgs(uri, framework, workspaceFolder);
            vscode.window.showInformationMessage(`${displayFramework} execution arguments saved${scopeLabel}.`);
        } else if (action === 'Just for this session') {
            setSessionExecutionArgs(uri, newArgsStr, framework, workspaceFolder);
            vscode.window.showInformationMessage(`${displayFramework} execution arguments updated for this session${scopeLabel}.`);
        } else if (action === 'Reset to Workspace Settings') {
            clearSessionExecutionArgs(uri, framework, workspaceFolder);
            vscode.window.showInformationMessage(`${displayFramework} session execution arguments reset to Workspace Settings${scopeLabel}.`);
        }
    }
}

export async function runBehaveWithPrompt(
    uri: vscode.Uri,
    _line: number | undefined,
    configService: ConfigurationService,
    workspaceFolder?: vscode.WorkspaceFolder
) {
    return promptExecutionArgs(uri, configService, 'behave', workspaceFolder);
}

export function parseArgsStringToVector(argsString: string): string[] {
    const args: string[] = [];
    let currentArg = '';
    let hasToken = false;
    let inQuotes = false;
    let quoteChar = '';

    for (let i = 0; i < argsString.length; i++) {
        const char = argsString[i];
        if (char === '\\' && inQuotes && quoteChar === '"' && i + 1 < argsString.length) {
            const next = argsString[i + 1];
            if (next === '"' || next === '\\') {
                currentArg += next;
                hasToken = true;
                i++;
                continue;
            }
        }
        if (/\s/.test(char) && !inQuotes) {
            if (hasToken) {
                args.push(currentArg);
                currentArg = '';
                hasToken = false;
            }
        } else if ((char === '"' || char === "'") && !inQuotes) {
            inQuotes = true;
            quoteChar = char;
            hasToken = true;
        } else if (char === quoteChar && inQuotes) {
            inQuotes = false;
            quoteChar = '';
        } else {
            currentArg += char;
            hasToken = true;
        }
    }
    if (hasToken) {
        args.push(currentArg);
    }
    return args;
}

export interface BundledFormatterResolution {
    readonly available: boolean;
    readonly assetsDir: string;
    readonly formatterPath: string;
    readonly errorMessage?: string;
}

/**
 * Verifies that the bundled `assets/vscode_behave_formatter.py` helper exists and is readable
 * using non-blocking filesystem access. Supports extension install directories containing spaces.
 */
export async function resolveBundledBehaveFormatter(
    assetsDir: string = path.join(__dirname, '..', 'assets')
): Promise<BundledFormatterResolution> {
    const resolvedAssetsDir = path.resolve(assetsDir);
    const formatterPath = path.join(resolvedAssetsDir, 'vscode_behave_formatter.py');
    try {
        await fs.promises.access(formatterPath, fs.constants.R_OK);
        return {
            available: true,
            assetsDir: resolvedAssetsDir,
            formatterPath
        };
    } catch {
        return {
            available: false,
            assetsDir: resolvedAssetsDir,
            formatterPath,
            errorMessage:
                'Bundled Behave formatter asset ("assets/vscode_behave_formatter.py") is missing or unreadable. Reinstall the Gherkin PowerTools extension.'
        };
    }
}

/**
 * Creates a per-execution incremental UTF-8 JSON-lines file reader that tracks
 * exact byte offsets and preserves multi-byte UTF-8 decoder state across reads.
 * Flushes the decoder before final parsing so split characters reconstruct
 * identically and genuinely incomplete trailing sequences are treated as partial data.
 */
export function createIncrementalJsonLineChannelReader(options: {
    readonly filePath: string;
    readonly onEvent: (event: any) => void;
    readonly onPartialTrailingLine?: (rawTrailing: string) => void;
}): {
    readonly drain: (isFinalDrain?: boolean) => Promise<void>;
    readonly waitForPending: () => Promise<void>;
    readonly getByteOffset: () => number;
} {
    let lastByteOffset = 0;
    let lineBuffer = '';
    const decoder = new StringDecoder('utf8');
    let drainQueue: Promise<void> = Promise.resolve();

    const processCompleteLines = () => {
        const lines = lineBuffer.split(/\r?\n/);
        lineBuffer = lines.pop() ?? '';
        for (const rawLine of lines) {
            const trimmed = rawLine.trim();
            if (!trimmed) {
                continue;
            }
            try {
                options.onEvent(JSON.parse(trimmed));
            } catch {
                // Ignore malformed lines without breaking subsequent valid records
            }
        }
    };

    const drain = (isFinalDrain: boolean = false): Promise<void> => {
        drainQueue = drainQueue.then(async () => {
            try {
                const stat = await fs.promises.lstat(options.filePath).catch(() => undefined);
                if (stat && !stat.isSymbolicLink() && stat.isFile() && stat.size > lastByteOffset) {
                    const bytesToRead = stat.size - lastByteOffset;
                    const buf = Buffer.allocUnsafe(bytesToRead);
                    const handle = await fs.promises.open(options.filePath, 'r');
                    try {
                        const { bytesRead } = await handle.read(buf, 0, bytesToRead, lastByteOffset);
                        if (bytesRead > 0) {
                            lastByteOffset += bytesRead;
                            lineBuffer += decoder.write(buf.subarray(0, bytesRead));
                        }
                    } finally {
                        await handle.close();
                    }
                    processCompleteLines();
                }

                if (isFinalDrain) {
                    const tail = decoder.end();
                    if (tail) {
                        lineBuffer += tail;
                    }
                    processCompleteLines();
                    const trailing = lineBuffer.trim();
                    lineBuffer = '';
                    if (trailing) {
                        if (trailing.includes('\uFFFD')) {
                            options.onPartialTrailingLine?.(trailing);
                        } else {
                            try {
                                options.onEvent(JSON.parse(trailing));
                            } catch {
                                options.onPartialTrailingLine?.(trailing);
                            }
                        }
                    }
                }
            } catch {
                // Temp file may not exist yet or was cleaned up
            }
        }, () => undefined);
        return drainQueue;
    };

    return {
        drain,
        waitForPending: () => drainQueue.catch(() => undefined),
        getByteOffset: () => lastByteOffset
    };
}

export async function debugBehave(
    uri: vscode.Uri,
    line: number | undefined,
    configService: ConfigurationService,
    onEvent?: (event: any) => void,
    token?: vscode.CancellationToken,
    preSnapshottedAdditionalArgs?: readonly string[]
): Promise<boolean> {
    if (token?.isCancellationRequested) {
        return false;
    }
    if (!requireWorkspaceTrust('debug')) {
        return false;
    }
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    const hostCheck = validateExecutionWorkspaceHost(workspaceFolder, uri);
    if (!hostCheck.supported) {
        vscode.window.showErrorMessage(hostCheck.reason);
        return false;
    }
    // Synchronously reserve the debug target BEFORE any async filesystem check so two
    // concurrent debug requests for the same target cannot race past the reservation check.
    const reservation = tryReserveExecution(uri, line, 'debug', workspaceFolder);
    if (!reservation) {
        vscode.window.showWarningMessage('This test is already running.');
        return false;
    }

    // Capture immutable argument snapshot synchronously at launch before any async prompt/setup
    const launchAdditionalArgs = preSnapshottedAdditionalArgs !== undefined
        ? preSnapshottedAdditionalArgs.filter(a => a.trim().length > 0)
        : [...snapshotExecutionAdditionalArgs(uri, configService, 'behave', workspaceFolder)];

    let delegatedToPromise = false;
    try {
        if (await isDeletedWorkspaceFeatureFile(uri, workspaceFolder)) {
            vscode.window.showWarningMessage(`Source feature file no longer exists on disk: ${getUriBaseName(uri)}.`);
            return false;
        }
        if (token?.isCancellationRequested) {
            return false;
        }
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
            return false;
        }

        if (!workspaceFolder) {
            vscode.window.showErrorMessage('Open a workspace to start debugging.');
            return false;
        }

        // Validate explicitly configured Behave executable if set instead of silently ignoring invalid values
        const behaveCfg = configService.getConfiguration(uri).behave;
        const explicitDebugExe = (behaveCfg.localExecutable || behaveCfg.execution?.executable || '').trim();
        let resolvedDebugPython: string | undefined;
        if (explicitDebugExe) {
            try {
                await validateExplicitExecutable(
                    explicitDebugExe,
                    behaveCfg.localExecutable ? 'localExecutable' : 'behaveExecution',
                    uri
                );
                if (isPythonExecutableName(explicitDebugExe)) {
                    resolvedDebugPython = explicitDebugExe;
                }
            } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                vscode.window.showErrorMessage(msg);
                return false;
            }
        }

        const additionalArgs = [...launchAdditionalArgs];

        let pathArg = resolveRelativeExecutionTargetPath(uri, workspaceFolder);
        if (line !== undefined) {
            pathArg = `${pathArg}:${line}`;
        }

        const debugArgs: string[] = [...additionalArgs];
        const debugEnv: Record<string, string> = {
            FORCE_COLOR: '1',
            BEHAVE_COLOR: 'always',
            PYTHONIOENCODING: process.env.PYTHONIOENCODING || 'utf-8',
            PYTHONUTF8: process.env.PYTHONUTF8 || '1',
            PYTHONSTARTUP: '',
            PYTHONINSPECT: '',
            VSCODE_BEHAVE_EVENTS_FILE: ''
        };
        let eventsTempFile: ManagedTempResource | undefined;

        if (onEvent) {
            const bundledFormatter = await resolveBundledBehaveFormatter();
            if (!bundledFormatter.available) {
                logger.warn(bundledFormatter.errorMessage || 'Bundled Behave formatter missing; skipping live debug event stream.');
            } else {
                const shadowCheck = detectWorkspacePluginShadowing(
                    workspaceFolder.uri.fsPath,
                    'vscode_behave_formatter'
                );
                if (shadowCheck.shadowed) {
                    vscode.window.showErrorMessage(shadowCheck.message);
                    return false;
                }
                const assetsPath = bundledFormatter.assetsDir;
                try {
                    eventsTempFile = await createManagedTempFile('gherkin-pt-debug', '.ndjson', '');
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
                    debugEnv.VSCODE_BEHAVE_EVENTS_FILE = eventsTempFile.filePath;
                } catch {
                    eventsTempFile = undefined;
                }
            }
        }
        debugArgs.push(pathArg);
        try {
            validateExecutionArgv(debugArgs, 'behaveExecution');
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(msg);
            if (eventsTempFile) {
                await eventsTempFile.cleanup();
            }
            return false;
        }

        logger.debug(`Starting Behave debug session: ${formatRedactedCommandForLog('python', ['-m', 'behave', ...debugArgs])}`);

        const debugSessionId = crypto.randomBytes(6).toString('hex');
        const expectedWorkspaceScope = ResourceIdentity.getCanonicalUriString(workspaceFolder.uri);
        debugEnv.GHERKIN_PT_DEBUG_SESSION_ID = debugSessionId;

        const debugConfig: vscode.DebugConfiguration = {
            name: "Debug Behave (PowerTools)",
            type: pythonExtension ? "python" : "debugpy",
            request: "launch",
            module: "behave",
            args: debugArgs,
            cwd: workspaceFolder.uri.fsPath,
            ...(resolvedDebugPython ? { python: resolvedDebugPython } : {}),
            console: "internalConsole",
            justMyCode: true,
            env: debugEnv,
            __gherkinPowerToolsSessionId: debugSessionId
        };

        const matchesDebugSession = (session: vscode.DebugSession): boolean => {
            const sessionToken =
                session.configuration?.__gherkinPowerToolsSessionId ??
                session.configuration?.env?.GHERKIN_PT_DEBUG_SESSION_ID;
            if (typeof sessionToken === 'string' && sessionToken.length > 0) {
                return sessionToken === debugSessionId;
            }
            if (session.workspaceFolder?.uri) {
                const sessionScope = ResourceIdentity.getCanonicalUriString(session.workspaceFolder.uri);
                if (sessionScope !== expectedWorkspaceScope) {
                    return false;
                }
            }
            return (
                session.name === debugConfig.name ||
                (
                    session.configuration?.type === 'python' &&
                    session.configuration?.module === 'behave' &&
                    Boolean(session.configuration?.args?.includes(pathArg))
                )
            );
        };

        delegatedToPromise = true;
        return await new Promise<boolean>(async (resolve, reject) => {
            let activeSession: vscode.DebugSession | undefined;
            let isResolved = false;
            let cleanedUp = false;
            let didLaunchSession = false;
            let startTimeout: ReturnType<typeof setTimeout> | undefined;
            let fallbackTimeout: ReturnType<typeof setTimeout> | undefined;
            let pollInterval: ReturnType<typeof setInterval> | undefined;
            let cancelDisposable: vscode.Disposable | undefined;

            const debugChannelReader =
                eventsTempFile && onEvent
                    ? createIncrementalJsonLineChannelReader({
                          filePath: eventsTempFile.filePath,
                          onEvent
                      })
                    : undefined;

            const drainEvents = async (isFinalDrain: boolean = false): Promise<void> => {
                if (!debugChannelReader || cleanedUp) { return; }
                await debugChannelReader.drain(isFinalDrain);
            };

            let cleanupPromise: Promise<void> | undefined;

            const cleanup = (flushEvents: boolean = true): Promise<void> => {
                if (cleanupPromise) {
                    return cleanupPromise;
                }
                cleanupPromise = (async () => {
                    if (pollInterval) { clearInterval(pollInterval); pollInterval = undefined; }
                    if (flushEvents) {
                        await drainEvents(true);
                    } else if (debugChannelReader) {
                        await debugChannelReader.waitForPending();
                    }
                    cleanedUp = true;
                    const tempToRemove = eventsTempFile;
                    eventsTempFile = undefined;
                    if (tempToRemove) {
                        await tempToRemove.cleanup();
                    }
                    if (startTimeout) { clearTimeout(startTimeout); startTimeout = undefined; }
                    if (fallbackTimeout) { clearTimeout(fallbackTimeout); fallbackTimeout = undefined; }
                    startDisposable.dispose();
                    terminateDisposable.dispose();
                    cancelDisposable?.dispose();
                    cancelDisposable = undefined;
                    reservation.release();
                })();
                return cleanupPromise;
            };

            const cleanupAndResolve = (flushEvents: boolean = true, launched: boolean = didLaunchSession) => {
                void cleanup(flushEvents).finally(() => {
                    if (!isResolved) {
                        isResolved = true;
                        resolve(launched);
                    }
                });
            };

            if (eventsTempFile && onEvent) {
                pollInterval = setInterval(() => { void drainEvents(); }, 100);
            }

            const startDisposable = vscode.debug.onDidStartDebugSession(session => {
                if (matchesDebugSession(session)) {
                    activeSession = session;
                    reservation.bind(session);
                    if (startTimeout) { clearTimeout(startTimeout); startTimeout = undefined; }
                    startDisposable.dispose();
                    if (token?.isCancellationRequested) {
                        void vscode.debug.stopDebugging(session);
                        cleanupAndResolve(false);
                    }
                }
            });

            startTimeout = setTimeout(() => {
                startTimeout = undefined;
                startDisposable.dispose();
            }, 5000);

            const terminateDisposable = vscode.debug.onDidTerminateDebugSession(session => {
                if (activeSession && session === activeSession) {
                    cleanupAndResolve();
                } else if (!activeSession && matchesDebugSession(session)) {
                    cleanupAndResolve();
                }
            });

            if (token) {
                cancelDisposable = token.onCancellationRequested(() => {
                    if (activeSession) {
                        void vscode.debug.stopDebugging(activeSession);
                    } else {
                        let lateStartTimer: ReturnType<typeof setTimeout> | undefined;
                        const lateStartSub = vscode.debug.onDidStartDebugSession(session => {
                            if (matchesDebugSession(session)) {
                                if (lateStartTimer) { clearTimeout(lateStartTimer); }
                                lateStartSub.dispose();
                                void vscode.debug.stopDebugging(session);
                            }
                        });
                        lateStartTimer = setTimeout(() => {
                            lateStartSub.dispose();
                        }, 5000);
                    }
                    cleanupAndResolve(false);
                });
            }

            if (token?.isCancellationRequested) {
                cleanupAndResolve(false);
                return;
            }

            try {
                const started = await vscode.debug.startDebugging(workspaceFolder, debugConfig);
                if (started) {
                    didLaunchSession = true;
                }
                if (!started || token?.isCancellationRequested) {
                    if (activeSession && token?.isCancellationRequested) {
                        void vscode.debug.stopDebugging(activeSession);
                    }
                    cleanupAndResolve(!token?.isCancellationRequested, Boolean(started));
                    return;
                }
            } catch (err) {
                await cleanup(false);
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
    existingReservation?: ExecutionReservation,
    onDiagnostic?: (diagnostic: ProcessFailureDiagnostic) => void,
    preSnapshottedAdditionalArgs?: readonly string[]
): Promise<number | null> {
    if (token.isCancellationRequested) {
        return null;
    }
    if (!isWorkspaceTrusted()) {
        const trustMsg = getWorkspaceTrustMessage('execution');
        onDiagnostic?.({
            kind: 'spawn_error',
            code: 'ERR_WORKSPACE_UNTRUSTED',
            message: trustMsg
        });
        onOutput(`\r\n\x1b[31m[Gherkin PowerTools] ${trustMsg}\x1b[0m\r\n`);
        return null;
    }

    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    if (!workspaceFolder) {
        onOutput('\r\n\x1b[31mError: Cannot run Behave against a file outside of a workspace folder.\x1b[0m\r\n');
        return null;
    }
    const hostCheck = validateExecutionWorkspaceHost(workspaceFolder, uri);
    if (!hostCheck.supported) {
        onDiagnostic?.({
            kind: 'spawn_error',
            code: 'ERR_UNSUPPORTED_WORKSPACE_HOST',
            message: hostCheck.reason
        });
        onOutput(`\r\n\x1b[31m[Gherkin PowerTools] ${hostCheck.reason}\x1b[0m\r\n`);
        return null;
    }

    // Reserve scoped execution slot synchronously before any async setup (interpreter lookup / activation)
    const ownsReservation = !existingReservation;
    const reservation = existingReservation ?? tryReserveExecution(uri, line, 'testrun', workspaceFolder);
    if (!reservation) {
        onOutput('\r\n\x1b[33m[Gherkin PowerTools] Skipping duplicate execution: this test target is already running.\x1b[0m\r\n');
        return null;
    }

    // Snapshot additional arguments synchronously at launch before async interpreter lookup
    const launchAdditionalArgs = preSnapshottedAdditionalArgs !== undefined
        ? preSnapshottedAdditionalArgs.filter(a => a.trim().length > 0)
        : [...snapshotExecutionAdditionalArgs(uri, configService, 'behave', workspaceFolder)];

    try {
        let details: ExecutionDetails | undefined;
        try {
            details = await resolveBehaveExecutionDetails(uri, line, configService, launchAdditionalArgs);
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            const isPermErr = /\b(EACCES|EPERM|permission denied|not executable)\b/i.test(msg);
            const diagKind = isPermErr
                ? 'permission_denied'
                : err instanceof InvalidExecutionExecutableError
                    ? 'missing_executable'
                    : 'spawn_error';
            onDiagnostic?.({
                kind: diagKind,
                code: isPermErr ? 'EACCES' : err instanceof InvalidExecutionExecutableError ? 'ENOENT' : undefined,
                message: msg
            });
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

        // Inject custom formatter for real-time updates after verifying bundled asset exists
        const bundledFormatter = await resolveBundledBehaveFormatter();
        if (!bundledFormatter.available) {
            const message = bundledFormatter.errorMessage || 'Bundled Behave formatter asset is missing.';
            onDiagnostic?.({
                kind: 'formatter_import_failure',
                message,
                rawDetail: bundledFormatter.formatterPath
            });
            onOutput(`[Gherkin PowerTools] ${message}\r\n`);
            return null;
        }
        const shadowCheck = detectWorkspacePluginShadowing(cwd, 'vscode_behave_formatter');
        if (shadowCheck.shadowed) {
            onDiagnostic?.({
                kind: 'formatter_import_failure',
                message: shadowCheck.message,
                rawDetail: shadowCheck.conflictingPath
            });
            onOutput(`[Gherkin PowerTools] ${shadowCheck.message}\r\n`);
            return null;
        }
        const assetsPath = bundledFormatter.assetsDir;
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

        const env: NodeJS.ProcessEnv = {
            FORCE_COLOR: '1',
            BEHAVE_COLOR: 'always',
            PYTHONPATH: process.env.PYTHONPATH
                ? `${assetsPath}${path.delimiter}${process.env.PYTHONPATH}`
                : assetsPath
        };

        const stdoutRedactor = createLineStreamSecretRedactor();
        const stderrRedactor = createLineStreamSecretRedactor();

        const processLine = (rawLine: string, parseEvents: boolean, isTrailingAtClose: boolean = false) => {
            if (parseEvents && rawLine.startsWith('##VSCODE_BEHAVE_EVENT:')) {
                const eventJson = rawLine.substring('##VSCODE_BEHAVE_EVENT:'.length).trim();
                const safeEventJson = redactCommandLogText(eventJson);
                const snippet = safeEventJson.length > 160 ? `${safeEventJson.slice(0, 160)}...` : safeEventJson;
                try {
                    const event = JSON.parse(eventJson);
                    if (!event || typeof event !== 'object' || typeof event.event !== 'string' || !event.event.trim()) {
                        const diag: ProcessFailureDiagnostic = {
                            kind: isTrailingAtClose ? 'truncated_stream' : 'malformed_event',
                            message: `Received malformed Behave event payload from runner: ${snippet || '<empty>'}`,
                            rawDetail: safeEventJson
                        };
                        onDiagnostic?.(diag);
                        onOutput(`[Gherkin PowerTools] ${diag.message}\r\n`);
                        return;
                    }
                    if (onEvent) {
                        onEvent(event);
                    }
                } catch (parseErr) {
                    const parseMsg = parseErr instanceof Error ? parseErr.message : String(parseErr);
                    const diag: ProcessFailureDiagnostic = {
                        kind: isTrailingAtClose ? 'truncated_stream' : 'malformed_event',
                        message: isTrailingAtClose
                            ? `Behave event stream was truncated before completing a JSON event frame (${parseMsg}): ${snippet || '<empty>'}`
                            : `Received malformed Behave JSON event frame (${parseMsg}): ${snippet || '<empty>'}`,
                        rawDetail: safeEventJson
                    };
                    onDiagnostic?.(diag);
                    onOutput(`[Gherkin PowerTools] ${diag.message}\r\n`);
                }
            } else {
                const redactor = parseEvents ? stdoutRedactor : stderrRedactor;
                const safeLine = redactor.redactLine(rawLine);
                if (safeLine) {
                    // Send to VS Code terminal replacing newlines with \r\n
                    onOutput(safeLine.replace(/(?<!\r)\n/g, '\r\n'));
                }
            }
        };

        const procResult = await runManagedPythonProcess({
            executable: details.executable,
            args: details.args,
            cwd,
            env,
            frameworkLabel: 'Behave',
            source: details.source,
            token,
            reservation,
            ownsReservation: false,
            onStdoutLine: (lineText, isTrailing) => processLine(lineText, true, isTrailing),
            onStderrLine: (lineText, isTrailing) => processLine(lineText, false, isTrailing),
            onOutput,
            onDiagnostic
        });
        return procResult.exitCode;
    } finally {
        if (ownsReservation) {
            reservation.release();
        }
    }
}
