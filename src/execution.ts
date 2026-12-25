import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as os from 'os';
import * as path from 'path';
import * as fs from 'fs';
import { ConfigurationService } from './configuration';
import { ResourceIdentity } from './utils/resourceIdentity';
import { resolveWorkspaceRootForUri } from './utils/workspaceScope';
import { BoundedAsyncProbeCache, probeFileStat } from './utils/asyncFs';
import {
    getRemoteEnvironmentLabel,
    isCrossPlatformPathMismatch,
    resolveRelativeExecutionTargetPath,
    validateExecutionWorkspaceHost
} from './utils/remoteEnvironment';
import { getUriBaseName } from './utils/sourceNavigation';
import { getWorkspaceTrustMessage, isWorkspaceTrusted, requireWorkspaceTrust } from './utils/workspaceTrust';
import { stripAnsi } from './executionInspector/core';
import { logger } from './logger';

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

const SENSITIVE_ARG_PATTERN = /(?:^|[\s:'",])(?:x-api-key|x-auth-token|x-access-token|password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|auth[_-]?token|bearer|private[_-]?key|client[_-]?secret|credential|proxy-authorization|authorization|set-cookie|cookie)\s*[:=]\s*\S+/i;
const SENSITIVE_KV_REPLACE_PATTERN = /((?:^|[\s:'",])(?:x-api-key|x-auth-token|x-access-token|password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|auth[_-]?token|bearer|private[_-]?key|client[_-]?secret|credential)["']?\s*[:=]\s*)([^\s'"]+|'[^']*'|"[^"]*")/gi;
const SENSITIVE_AUTH_HEADER_REPLACE_PATTERN = /(\b(?:Proxy-)?Authorization["']?\s*[:=]\s*['"]?)(?:(Bearer|Basic|Digest|Token|ApiKey)\s+([^'"\s\r\n,;}\]]+)|([^'"\s\r\n,;}\]]+))(['"]?)/gi;
const SENSITIVE_COOKIE_HEADER_REPLACE_PATTERN = /(\b(?:Set-)?Cookie["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\r\n}\]]+)/gi;
const SENSITIVE_BEARER_PATTERN = /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi;
const SENSITIVE_JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const SENSITIVE_PEM_START_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/;
const SENSITIVE_PEM_BLOCK_PATTERN = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const SENSITIVE_URL_CRED_PATTERN = /\b([a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/g;
const KNOWN_SECRET_TOKEN_PATTERN = /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9_-]{16,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/g;
const SENSITIVE_FLAG_NAMES = new Set([
    '--password',
    '--passwd',
    '--secret',
    '--token',
    '--api-key',
    '--apikey',
    '--access-key',
    '--auth-token',
    '--bearer',
    '--credential',
    '--client-secret',
    '--private-key'
]);
const SENSITIVE_FLAG_TEXT_PATTERN = /(--(?:password|passwd|secret|token|api-key|apikey|access-key|auth-token|bearer|credential|client-secret|private-key)(?:\s+|=))([^\s'"]+|'[^']*'|"[^"]*")/gi;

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
 * Returns `true` when an argument vector appears to contain secret/credential
 * values (e.g., `-D api_key=...`, `--token ...`, `password=...`, PEM private
 * keys, JWTs, or HTTP auth/cookie headers) so callers can refuse to persist
 * them to Workspace Settings or logs.
 */
export function containsSensitiveExecutionArg(args: readonly string[]): boolean {
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        const isSensitive =
            SENSITIVE_ARG_PATTERN.test(arg) ||
            SENSITIVE_PEM_START_PATTERN.test(arg) ||
            SENSITIVE_BEARER_PATTERN.test(arg) ||
            SENSITIVE_JWT_PATTERN.test(arg) ||
            SENSITIVE_URL_CRED_PATTERN.test(arg) ||
            KNOWN_SECRET_TOKEN_PATTERN.test(arg);
        SENSITIVE_BEARER_PATTERN.lastIndex = 0;
        SENSITIVE_JWT_PATTERN.lastIndex = 0;
        SENSITIVE_URL_CRED_PATTERN.lastIndex = 0;
        KNOWN_SECRET_TOKEN_PATTERN.lastIndex = 0;
        if (isSensitive) {
            return true;
        }
        const normalizedFlag = arg.trim().toLowerCase();
        if (SENSITIVE_FLAG_NAMES.has(normalizedFlag) && i + 1 < args.length && args[i + 1].trim().length > 0) {
            return true;
        }
        const eqIdx = normalizedFlag.indexOf('=');
        if (eqIdx > 0 && SENSITIVE_FLAG_NAMES.has(normalizedFlag.slice(0, eqIdx)) && normalizedFlag.slice(eqIdx + 1).length > 0) {
            return true;
        }
    }
    return false;
}

/**
 * Redacts potential secrets, PEM private keys, HTTP auth/session headers,
 * tokens, bearer headers, and embedded URL credentials from arbitrary command
 * log lines or spawn diagnostic text.
 */
export function redactCommandLogText(text: string): string {
    if (!text) {
        return text;
    }
    let result = text;
    if (result.includes('PRIVATE KEY-----')) {
        result = result.replace(SENSITIVE_PEM_BLOCK_PATTERN, '<redacted-private-key>');
    }
    return result
        .replace(SENSITIVE_URL_CRED_PATTERN, '$1<redacted>$3')
        .replace(
            SENSITIVE_AUTH_HEADER_REPLACE_PATTERN,
            (
                _match,
                prefix: string,
                scheme: string | undefined,
                _schemeVal: string | undefined,
                _rawVal: string | undefined,
                suffix: string
            ) => (scheme ? `${prefix}${scheme} <redacted>${suffix}` : `${prefix}<redacted>${suffix}`)
        )
        .replace(SENSITIVE_COOKIE_HEADER_REPLACE_PATTERN, '$1<redacted>')
        .replace(SENSITIVE_BEARER_PATTERN, '$1 <redacted>')
        .replace(SENSITIVE_JWT_PATTERN, '<redacted>')
        .replace(SENSITIVE_FLAG_TEXT_PATTERN, '$1<redacted>')
        .replace(SENSITIVE_KV_REPLACE_PATTERN, '$1<redacted>')
        .replace(KNOWN_SECRET_TOKEN_PATTERN, '<redacted>');
}

/**
 * Returns a redacted copy of an argument vector safe for diagnostic output and
 * debug logging without modifying the live argument vector passed to the runner.
 */
export function redactExecutionArgs(args: readonly string[]): string[] {
    const redacted: string[] = [];
    for (let i = 0; i < args.length; i++) {
        const arg = String(args[i] ?? '');
        const normalizedFlag = arg.trim().toLowerCase();
        if (SENSITIVE_FLAG_NAMES.has(normalizedFlag)) {
            redacted.push(arg);
            if (i + 1 < args.length) {
                redacted.push('<redacted>');
                i++;
            }
            continue;
        }
        const eqIdx = normalizedFlag.indexOf('=');
        if (eqIdx > 0 && SENSITIVE_FLAG_NAMES.has(normalizedFlag.slice(0, eqIdx))) {
            redacted.push(`${arg.slice(0, eqIdx + 1)}<redacted>`);
            continue;
        }
        redacted.push(redactCommandLogText(arg));
    }
    return redacted;
}

/**
 * Formats an executable and argument vector into a redacted, human-readable
 * display string strictly for logging and diagnostics (never for shell execution).
 */
export function formatRedactedCommandForLog(executable: string, args: readonly string[]): string {
    const safeExe = redactCommandLogText(executable);
    const safeArgs = redactExecutionArgs(args);
    return formatArgsVectorForPrompt([safeExe, ...safeArgs]);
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
 * launch using strict precedence:
 * 1. Scoped in-memory session override for `(project, framework)` (if present)
 * 2. Resource-scoped workspace/project configuration (`configService.getConfiguration(uri)`)
 *
 * Callers capture this snapshot synchronously before any asynchronous setup so
 * mid-run setting or session edits never mutate an in-flight execution.
 */
export function snapshotExecutionAdditionalArgs(
    uri: vscode.Uri,
    configService: ConfigurationService,
    framework: ExecutionFrameworkId = 'behave',
    workspaceFolder?: vscode.WorkspaceFolder
): readonly string[] {
    const sessionArgs = getSessionExecutionArgs(uri, framework, workspaceFolder);
    if (sessionArgs !== undefined) {
        return Object.freeze(sessionArgs.filter(a => a.trim().length > 0));
    }
    const config = configService.getConfiguration(uri);
    const configured = config?.behave?.additionalArguments ?? [];
    return Object.freeze(configured.filter(a => a.trim().length > 0));
}

export function formatArgsVectorForPrompt(args: readonly string[]): string {
    return args.map(arg => {
        if (arg.length === 0) {
            return '""';
        }
        return /[\s"']/.test(arg)
            ? `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
            : arg;
    }).join(' ');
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
    const folder = workspaceFolder ?? vscode.workspace.getWorkspaceFolder(uri);
    const rootScope = folder ? ResourceIdentity.getCanonicalUriString(folder.uri) : 'no-workspace';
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

export interface TerminateProcessOptions {
    platform?: NodeJS.Platform;
    spawnFn?: typeof cp.spawn;
    killPidFn?: (pid: number, signal?: NodeJS.Signals | number) => void;
}

/**
 * Stops an owned child process and its descendant process tree using a
 * platform-appropriate mechanism (Windows `taskkill /T /F`, POSIX process-group
 * kill `-pid` for detached children, with safe fallback to `child.kill`).
 *
 * Safe to invoke repeatedly and safe no-op if the process has already exited.
 */
export function terminateOwnedProcessTree(
    child: Pick<cp.ChildProcess, 'pid' | 'killed' | 'exitCode' | 'signalCode' | 'kill'>,
    options?: TerminateProcessOptions
): boolean {
    if (
        (child.exitCode !== null && child.exitCode !== undefined) ||
        (child.signalCode !== null && child.signalCode !== undefined)
    ) {
        return false;
    }

    const platform = options?.platform ?? process.platform;
    const spawnFn = options?.spawnFn ?? cp.spawn;
    const killPidFn = options?.killPidFn ?? ((pid: number, sig?: NodeJS.Signals | number) => process.kill(pid, sig));
    const pid = child.pid;

    if (platform === 'win32') {
        if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
            try {
                const killer = spawnFn('taskkill', ['/pid', String(pid), '/T', '/F'], {
                    shell: false,
                    windowsHide: true,
                    stdio: 'ignore'
                });
                killer.on?.('error', () => {
                    // Best-effort fallback handled by child.kill() below
                });
            } catch {
                // Fall back to direct kill below
            }
        }
        try {
            child.kill();
        } catch {
            // Process may already have exited
        }
        return true;
    }

    // POSIX (Linux / macOS): kill the entire process group (-pid) when detached, falling back to child.kill
    let groupKilled = false;
    if (typeof pid === 'number' && Number.isInteger(pid) && pid > 0) {
        try {
            killPidFn(-pid, 'SIGKILL');
            groupKilled = true;
        } catch {
            groupKilled = false;
        }
    }
    if (!groupKilled) {
        try {
            child.kill('SIGKILL');
        } catch {
            // Process may already have exited
        }
    }
    return true;
}

interface LocalVenvProbeOutcome {
    executable: string | undefined;
    hadTransientError: boolean;
}

const localVenvProbeCache = new BoundedAsyncProbeCache<LocalVenvProbeOutcome>(5_000, 32);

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
        localVenvProbeCacheSize: localVenvProbeCache.getStats().size
    });
}

export function clearExecutionProbeCaches(): void {
    localVenvProbeCache.clear();
}

export function clearAllExecutionReservations(): void {
    activeExecutions.clear();
    reservationTokens.clear();
    reservationMeta.clear();
    localVenvProbeCache.clear();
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
    localVenvProbeCache.clear();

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
                localVenvProbeCache.invalidate(ResourceIdentity.getCanonicalUriString(removed.uri));
            }
        })
    ];
    if (context) {
        context.subscriptions.push(...disposables);
    }
    return disposables;
}

export type ExecutionResolutionSource =
    | 'localExecutable'
    | 'behaveExecution'
    | 'pythonExtension'
    | 'localVenv'
    | 'pathFallback';

export interface ExecutionDetails {
    executable: string;
    args: string[];
    source: ExecutionResolutionSource;
}

export type ProcessFailureKind =
    | 'missing_executable'
    | 'permission_denied'
    | 'formatter_import_failure'
    | 'missing_behave'
    | 'malformed_event'
    | 'truncated_stream'
    | 'unexpected_exit'
    | 'spawn_error'
    | 'timeout';

export interface ProcessFailureDiagnostic {
    kind: ProcessFailureKind;
    code?: string;
    message: string;
    rawDetail?: string;
}

export function classifySpawnError(
    err: unknown,
    executable: string,
    remoteName: string | undefined = vscode.env.remoteName
): ProcessFailureDiagnostic {
    const errObj = err as (Error & { code?: string }) | undefined;
    const rawMsg = redactCommandLogText(errObj instanceof Error ? errObj.message : String(err ?? 'Unknown spawn error'));
    const safeExe = redactCommandLogText(executable);
    const code = typeof errObj?.code === 'string' ? errObj.code : undefined;
    const remoteHint = remoteName && remoteName.trim().length > 0
        ? ` In remote "${remoteName.trim()}" workspaces, ensure the interpreter is installed on the remote host rather than your local machine.`
        : '';

    if (code === 'ENOENT' || /\bENOENT\b/i.test(rawMsg)) {
        return {
            kind: 'missing_executable',
            code: 'ENOENT',
            message: `Executable "${safeExe}" was not found (ENOENT). Select a valid Python interpreter or configure "gherkinPowerTools.behave.execution" / "gherkinPowerTools.behave.localExecutable".${remoteHint}`,
            rawDetail: rawMsg
        };
    }

    if (code === 'EACCES' || code === 'EPERM' || /\b(EACCES|EPERM)\b/i.test(rawMsg)) {
        const permCode = code === 'EPERM' || /\bEPERM\b/i.test(rawMsg) ? 'EPERM' : 'EACCES';
        return {
            kind: 'permission_denied',
            code: permCode,
            message: `Permission denied when launching "${safeExe}" (${permCode}). Verify execute permissions or OS security policy for this executable.${remoteHint}`,
            rawDetail: rawMsg
        };
    }

    if (code === 'EINVAL' || code === 'ERR_INVALID_ARG_VALUE' || /\bEINVAL\b/i.test(rawMsg)) {
        return {
            kind: 'spawn_error',
            code: code || 'EINVAL',
            message: `Invalid executable or argument vector when launching "${safeExe}" (${code || 'EINVAL'}). Ensure the executable points directly to a binary (not a shell command string or .bat/.cmd script) and arguments contain no NUL bytes.${remoteHint}`,
            rawDetail: rawMsg
        };
    }

    return {
        kind: 'spawn_error',
        code,
        message: `Failed to start Behave with "${safeExe}": ${rawMsg}${remoteHint}`,
        rawDetail: rawMsg
    };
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

export class InvalidExecutionExecutableError extends Error {
    constructor(
        public readonly source: ExecutionResolutionSource,
        public readonly configuredExecutable: string,
        message: string
    ) {
        super(message);
        this.name = 'InvalidExecutionExecutableError';
    }
}

function isExplicitFilesystemPath(executable: string): boolean {
    return path.isAbsolute(executable) || /^[A-Za-z]:[\\/]/.test(executable) || executable.includes('/') || executable.includes('\\');
}

function isPythonExecutableName(executable: string): boolean {
    const base = executable.split(/[\\/]/).pop() || executable;
    return /^(?:python(?:\d+(?:\.\d+)*)?|pypy\d*|py)(?:\.exe)?$/i.test(base);
}

function describeResolutionSource(source: ExecutionResolutionSource): string {
    switch (source) {
        case 'localExecutable':
            return 'gherkinPowerTools.behave.localExecutable';
        case 'behaveExecution':
            return 'gherkinPowerTools.behave.execution.executable';
        case 'pythonExtension':
            return 'Selected Python interpreter (ms-python.python)';
        case 'localVenv':
            return 'Local virtual environment';
        case 'pathFallback':
            return 'PATH';
    }
}

const UNSAFE_EXECUTABLE_METACHAR_RE = /[;&|<>`$]/;
const UNSAFE_BARE_COMMAND_RE = /[\s"'()]/;
const WINDOWS_BATCH_SCRIPT_RE = /\.(?:bat|cmd)$/i;

/**
 * Validates that every argument in an execution argv array is a valid string
 * free of embedded NUL bytes (which cause synchronous Node.js spawn throws).
 * Preserves spaces, quotes, shell metacharacters, and Unicode untouched because
 * processes are always launched directly without a shell (`shell: false`).
 */
export function validateExecutionArgv(
    args: readonly string[],
    source: ExecutionResolutionSource = 'behaveExecution'
): void {
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (typeof arg !== 'string' || arg.includes('\0')) {
            throw new InvalidExecutionExecutableError(
                source,
                String(arg ?? ''),
                `Execution argument at index ${i} contains an invalid NUL byte or non-string value.`
            );
        }
    }
}

export async function validateExplicitExecutable(
    executable: string,
    source: ExecutionResolutionSource,
    uri: vscode.Uri,
    platform: NodeJS.Platform = process.platform
): Promise<void> {
    const label = describeResolutionSource(source);
    if (!executable || executable.trim().length === 0) {
        throw new InvalidExecutionExecutableError(
            source,
            executable,
            `${label} is empty. Configure a valid Behave or Python executable.`
        );
    }
    if (/[\x00-\x1F\x7F]/.test(executable)) {
        throw new InvalidExecutionExecutableError(
            source,
            executable,
            `${label} contains invalid control characters.`
        );
    }

    if (UNSAFE_EXECUTABLE_METACHAR_RE.test(executable)) {
        throw new InvalidExecutionExecutableError(
            source,
            executable,
            `${label} contains disallowed shell metacharacters ("${redactCommandLogText(executable)}"). Configure a single executable binary or path and pass flags in "gherkinPowerTools.behave.execution.arguments".`
        );
    }

    const explicitPath = isExplicitFilesystemPath(executable);
    if (!explicitPath && UNSAFE_BARE_COMMAND_RE.test(executable)) {
        throw new InvalidExecutionExecutableError(
            source,
            executable,
            `${label} must be a single executable name or path without spaces or quotes ("${redactCommandLogText(executable)}"). Pass flags and subcommands in "gherkinPowerTools.behave.execution.arguments".`
        );
    }

    if (platform === 'win32' && uri.scheme === 'file' && WINDOWS_BATCH_SCRIPT_RE.test(executable)) {
        throw new InvalidExecutionExecutableError(
            source,
            executable,
            `${label} points to a Windows batch script ("${redactCommandLogText(executable)}"), which cannot be executed directly without a shell (shell: false). Point directly to python.exe or behave.exe instead.`
        );
    }

    if (isCrossPlatformPathMismatch(executable, uri, platform)) {
        const envLabel = getRemoteEnvironmentLabel(uri);
        throw new InvalidExecutionExecutableError(
            source,
            executable,
            `${label} uses a Windows drive path ("${executable}") that is unavailable on the remote ${envLabel} host. Configure an interpreter path that exists inside the remote environment.`
        );
    }

    // Validate explicit local filesystem paths on file:// URIs instead of silently falling back.
    // Remote/virtual schemes skip local fs probes cleanly so remote paths are preserved.
    if (uri.scheme === 'file' && explicitPath) {
        let resolvedPath = executable;
        if (!path.isAbsolute(resolvedPath) && !/^[A-Za-z]:[\\/]/.test(resolvedPath)) {
            const folder = vscode.workspace.getWorkspaceFolder(uri);
            if (folder && folder.uri.scheme === 'file') {
                resolvedPath = path.resolve(folder.uri.fsPath, resolvedPath);
            }
        }
        const remoteSuffix = vscode.env.remoteName
            ? ` in the remote "${vscode.env.remoteName}" environment. Verify that the interpreter is installed on the remote host.`
            : '.';
        const probe = await probeFileStat(resolvedPath);
        if (probe.kind === 'missing') {
            throw new InvalidExecutionExecutableError(
                source,
                executable,
                `${label} points to a path that does not exist: "${executable}"${remoteSuffix}`
            );
        }
        if (probe.kind === 'directory') {
            throw new InvalidExecutionExecutableError(
                source,
                executable,
                `${label} points to a directory instead of an executable file: "${executable}".`
            );
        }
        if (probe.kind === 'permission_denied') {
            throw new InvalidExecutionExecutableError(
                source,
                executable,
                `${label} cannot be accessed due to insufficient permissions (${probe.code}): "${executable}".`
            );
        }
        if (probe.kind === 'error') {
            throw new InvalidExecutionExecutableError(
                source,
                executable,
                `${label} could not be verified on disk (${probe.code}): "${executable}".`
            );
        }
    }
}

async function resolveSelectedPythonFromExtension(resource: vscode.Uri): Promise<string[] | undefined> {
    const pythonExt = vscode.extensions.getExtension('ms-python.python');
    if (!pythonExt) {
        return undefined;
    }
    if (!pythonExt.isActive) {
        await pythonExt.activate();
    }
    const api = pythonExt.exports;
    if (!api) {
        return undefined;
    }

    // 1. Prefer settings.getExecutionDetails(resource) when available because it preserves
    //    multi-element command arrays (e.g., `conda run ...`, `poetry run ...`, or paths with spaces).
    if (api.settings && typeof api.settings.getExecutionDetails === 'function') {
        try {
            const details = api.settings.getExecutionDetails(resource);
            if (details && Array.isArray(details.execCommand) && details.execCommand.length > 0) {
                const parts = details.execCommand.filter((p: unknown): p is string => typeof p === 'string' && p.length > 0);
                if (parts.length > 0) {
                    return parts;
                }
            }
        } catch {
            // Fall through to modern environments API if legacy settings API throws
        }
    }

    // 2. Modern VS Code Python extension Environments API (`environments.getActiveEnvironmentPath`).
    if (api.environments && typeof api.environments.getActiveEnvironmentPath === 'function') {
        try {
            const envRef = api.environments.getActiveEnvironmentPath(resource);
            if (envRef) {
                if (typeof api.environments.resolveEnvironment === 'function') {
                    const resolved = await api.environments.resolveEnvironment(envRef);
                    const resolvedFsPath = resolved?.executable?.uri?.fsPath || resolved?.path;
                    if (typeof resolvedFsPath === 'string' && resolvedFsPath.trim().length > 0) {
                        return [resolvedFsPath];
                    }
                }
                if (typeof envRef.path === 'string' && envRef.path.trim().length > 0) {
                    return [envRef.path];
                }
            }
        } catch {
            // Ignore environments API errors and allow fallback to local detection
        }
    }

    return undefined;
}

async function detectLocalWorkspaceVenvPython(workspaceFolder: vscode.WorkspaceFolder): Promise<string | undefined> {
    // Never probe local filesystem paths for remote/virtual workspace folders
    if (workspaceFolder.uri.scheme !== 'file') {
        return undefined;
    }

    const cacheKey = ResourceIdentity.getCanonicalUriString(workspaceFolder.uri);
    const outcome = await localVenvProbeCache.getOrProbe(
        cacheKey,
        async () => {
            const commonVenvs = ['.venv', 'venv', 'env'];
            const candidatesPerVenv = process.platform === 'win32'
                ? [
                      (root: string, venv: string) => path.join(root, venv, 'Scripts', 'python.exe'),
                      (root: string, venv: string) => path.join(root, venv, 'bin', 'python')
                  ]
                : [
                      (root: string, venv: string) => path.join(root, venv, 'bin', 'python'),
                      (root: string, venv: string) => path.join(root, venv, 'Scripts', 'python.exe')
                  ];

            let hadTransientError = false;
            for (const venv of commonVenvs) {
                for (const buildPath of candidatesPerVenv) {
                    const candidate = buildPath(workspaceFolder.uri.fsPath, venv);
                    const probe = await probeFileStat(candidate);
                    if (probe.kind === 'file') {
                        return { executable: candidate, hadTransientError: false };
                    }
                    if (probe.kind === 'error') {
                        hadTransientError = true;
                    }
                }
            }
            return { executable: undefined, hadTransientError };
        },
        { shouldCache: result => !result.hadTransientError }
    );

    return outcome.executable;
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

        const execution = new vscode.ProcessExecution(details.executable, details.args, {
            cwd: workspaceFolder.uri.scheme === 'file' ? workspaceFolder.uri.fsPath : undefined,
            env: {
                ...process.env,
                FORCE_COLOR: '1',
                BEHAVE_COLOR: 'always',
                PYTHONIOENCODING: process.env.PYTHONIOENCODING || 'utf-8',
                PYTHONUTF8: process.env.PYTHONUTF8 || '1'
            }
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

export async function runBehaveWithPrompt(uri: vscode.Uri, _line: number | undefined, configService: ConfigurationService) {
    if (!requireWorkspaceTrust('execution')) {
        return;
    }
    const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
    const existingSessionArgs = getSessionExecutionArgs(uri, 'behave', workspaceFolder);
    const config = configService.getConfiguration(uri);

    const defaultArgsStr = existingSessionArgs !== undefined
        ? formatArgsVectorForPrompt(existingSessionArgs)
        : formatArgsVectorForPrompt(config.behave.additionalArguments);

    const scopeLabel = workspaceFolder ? ` for "${workspaceFolder.name}"` : '';
    const newArgsStr = await vscode.window.showInputBox({
        prompt: `Edit Behave additional arguments${scopeLabel} (e.g., --tags=@wip --no-capture)`,
        value: defaultArgsStr,
        placeHolder: "Enter additional arguments..."
    });

    if (newArgsStr !== undefined) {
        const actions = existingSessionArgs !== undefined
            ? ['Save to Workspace', 'Just for this session', 'Reset to Workspace Settings']
            : ['Save to Workspace', 'Just for this session'];
        const action = await vscode.window.showInformationMessage(
            `Execution arguments updated${scopeLabel}. Do you want to save them permanently to your Workspace Settings?`,
            ...actions
        );

        if (action === 'Save to Workspace') {
            const argsArray = parseArgsStringToVector(newArgsStr);
            if (containsSensitiveExecutionArg(argsArray)) {
                // Never persist secret-like arguments into Workspace Settings on disk
                setSessionExecutionArgs(uri, argsArray, 'behave', workspaceFolder);
                vscode.window.showWarningMessage(
                    'Detected potential secret values in execution arguments. Kept in memory for this session only and not saved to Workspace Settings.'
                );
                return;
            }
            const target = workspaceFolder ? vscode.ConfigurationTarget.WorkspaceFolder : vscode.ConfigurationTarget.Workspace;
            await vscode.workspace.getConfiguration('gherkinPowerTools.behave', uri).update('additionalArguments', argsArray, target);
            clearSessionExecutionArgs(uri, 'behave', workspaceFolder);
            vscode.window.showInformationMessage('Execution arguments saved.');
        } else if (action === 'Just for this session') {
            setSessionExecutionArgs(uri, newArgsStr, 'behave', workspaceFolder);
            vscode.window.showInformationMessage('Execution arguments updated for this session.');
        } else if (action === 'Reset to Workspace Settings') {
            clearSessionExecutionArgs(uri, 'behave', workspaceFolder);
            vscode.window.showInformationMessage('Session execution arguments reset to Workspace Settings.');
        }
    }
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
            PYTHONUTF8: process.env.PYTHONUTF8 || '1'
        };
        let eventsFilePath: string | undefined;

        if (onEvent) {
            const bundledFormatter = await resolveBundledBehaveFormatter();
            if (!bundledFormatter.available) {
                logger.warn(bundledFormatter.errorMessage || 'Bundled Behave formatter missing; skipping live debug event stream.');
            } else {
                const assetsPath = bundledFormatter.assetsDir;
                eventsFilePath = path.join(
                    os.tmpdir(),
                    `gherkin-pt-debug-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}.ndjson`
                );
                try {
                    await fs.promises.writeFile(eventsFilePath, '', { mode: 0o600 });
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
        }
        debugArgs.push(pathArg);
        try {
            validateExecutionArgv(debugArgs, 'behaveExecution');
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            vscode.window.showErrorMessage(msg);
            if (eventsFilePath) {
                await fs.promises.rm(eventsFilePath, { force: true }).catch(() => {});
            }
            return false;
        }

        logger.debug(`Starting Behave debug session: ${formatRedactedCommandForLog('python', ['-m', 'behave', ...debugArgs])}`);

        const debugSessionId = crypto.randomBytes(6).toString('hex');
        const expectedWorkspaceScope = ResourceIdentity.getCanonicalUriString(workspaceFolder.uri);
        debugEnv.GHERKIN_PT_DEBUG_SESSION_ID = debugSessionId;

        const debugConfig: vscode.DebugConfiguration = {
            name: "Debug Behave (PowerTools)",
            type: "python",
            request: "launch",
            module: "behave",
            args: debugArgs,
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
            let lastByteOffset = 0;
            let lineBuffer = '';
            let cancelDisposable: vscode.Disposable | undefined;

            let inFlightDrain: Promise<void> | undefined;

            const drainEvents = async (): Promise<void> => {
                if (!eventsFilePath || !onEvent || cleanedUp) { return; }
                if (inFlightDrain) {
                    return inFlightDrain;
                }
                const targetPath = eventsFilePath;
                const task = (async () => {
                    try {
                        const stat = await fs.promises.stat(targetPath);
                        if (stat.size <= lastByteOffset) { return; }
                        const bytesToRead = stat.size - lastByteOffset;
                        const buf = Buffer.alloc(bytesToRead);
                        const handle = await fs.promises.open(targetPath, 'r');
                        try {
                            const { bytesRead } = await handle.read(buf, 0, bytesToRead, lastByteOffset);
                            lastByteOffset += bytesRead;
                            lineBuffer += buf.toString('utf8', 0, bytesRead);
                        } finally {
                            await handle.close();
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
                })();
                inFlightDrain = task;
                try {
                    await task;
                } finally {
                    if (inFlightDrain === task) {
                        inFlightDrain = undefined;
                    }
                }
            };

            let cleanupPromise: Promise<void> | undefined;

            const cleanup = (flushEvents: boolean = true): Promise<void> => {
                if (cleanupPromise) {
                    return cleanupPromise;
                }
                cleanupPromise = (async () => {
                    if (pollInterval) { clearInterval(pollInterval); pollInterval = undefined; }
                    if (flushEvents) {
                        await drainEvents();
                    } else if (inFlightDrain) {
                        await inFlightDrain.catch(() => {});
                    }
                    cleanedUp = true;
                    const fileToRemove = eventsFilePath;
                    eventsFilePath = undefined;
                    if (fileToRemove) {
                        await fs.promises.rm(fileToRemove, { force: true }).catch(() => {
                            // Best-effort temp file cleanup
                        });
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

            if (eventsFilePath && onEvent) {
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
            onDiagnostic?.({
                kind: err instanceof InvalidExecutionExecutableError ? 'missing_executable' : 'spawn_error',
                code: err instanceof InvalidExecutionExecutableError ? 'ENOENT' : undefined,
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

        return await new Promise<number | null>((resolve) => {
            const env: NodeJS.ProcessEnv = {
                ...process.env,
                FORCE_COLOR: '1',
                BEHAVE_COLOR: 'always',
                PYTHONIOENCODING: process.env.PYTHONIOENCODING || 'utf-8',
                PYTHONUTF8: process.env.PYTHONUTF8 || '1'
            };
            if (env.PYTHONPATH) {
                env.PYTHONPATH = `${assetsPath}${path.delimiter}${env.PYTHONPATH}`;
            } else {
                env.PYTHONPATH = assetsPath;
            }

            logger.debug(`Spawning Behave test run: ${formatRedactedCommandForLog(details!.executable, details!.args)}`);

            let child: cp.ChildProcess;
            try {
                child = cp.spawn(details!.executable, details!.args, {
                    cwd,
                    shell: false, // Security constraint: Never use shell execution
                    detached: process.platform !== 'win32', // Isolate POSIX process group for clean tree termination
                    env
                });
            } catch (spawnErr) {
                const diag = classifySpawnError(spawnErr, details!.executable);
                onDiagnostic?.(diag);
                onOutput(`[Gherkin PowerTools] Failed to start Behave: ${diag.message}\r\n`);
                resolve(null);
                return;
            }
            reservation.bind(child);

            // Isolate stdout and stderr buffers so stderr output can never interleave mid-line
            // with chunked `##VSCODE_BEHAVE_EVENT:` JSON events emitted on stdout.
            let stdoutBuffer = '';
            let stderrBuffer = '';
            let settled = false;
            let exited = false;
            let terminationRequested = false;

            const processLine = (rawLine: string, parseEvents: boolean, isTrailingAtClose: boolean = false) => {
                if (settled) {
                    return;
                }
                if (parseEvents && rawLine.startsWith('##VSCODE_BEHAVE_EVENT:')) {
                    const eventJson = rawLine.substring('##VSCODE_BEHAVE_EVENT:'.length).trim();
                    const snippet = eventJson.length > 160 ? `${eventJson.slice(0, 160)}...` : eventJson;
                    try {
                        const event = JSON.parse(eventJson);
                        if (!event || typeof event !== 'object' || typeof event.event !== 'string' || !event.event.trim()) {
                            const diag: ProcessFailureDiagnostic = {
                                kind: isTrailingAtClose ? 'truncated_stream' : 'malformed_event',
                                message: `Received malformed Behave event payload from runner: ${snippet || '<empty>'}`,
                                rawDetail: eventJson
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
                            rawDetail: eventJson
                        };
                        onDiagnostic?.(diag);
                        onOutput(`[Gherkin PowerTools] ${diag.message}\r\n`);
                    }
                } else {
                    // Send to VS Code terminal replacing newlines with \r\n
                    onOutput(rawLine.replace(/(?<!\r)\n/g, '\r\n'));
                }
            };

            const handleStdout = (data: Buffer) => {
                if (settled) {
                    return;
                }
                stdoutBuffer += data.toString('utf8');
                let newlineIndex: number;
                while (!settled && (newlineIndex = stdoutBuffer.indexOf('\n')) !== -1) {
                    const outLine = stdoutBuffer.substring(0, newlineIndex + 1);
                    stdoutBuffer = stdoutBuffer.substring(newlineIndex + 1);
                    processLine(outLine, true);
                }
            };

            const handleStderr = (data: Buffer) => {
                if (settled) {
                    return;
                }
                stderrBuffer += data.toString('utf8');
                let newlineIndex: number;
                while (!settled && (newlineIndex = stderrBuffer.indexOf('\n')) !== -1) {
                    const outLine = stderrBuffer.substring(0, newlineIndex + 1);
                    stderrBuffer = stderrBuffer.substring(newlineIndex + 1);
                    processLine(outLine, false);
                }
            };

            const terminateOnce = () => {
                if (exited || terminationRequested) {
                    return;
                }
                terminationRequested = true;
                terminateOwnedProcessTree(child);
            };

            const handleClose = (code: number | null, signal?: NodeJS.Signals | null) => {
                exited = true;
                if (settled) {
                    return;
                }
                if (!token.isCancellationRequested) {
                    if (stdoutBuffer.length > 0) {
                        processLine(stdoutBuffer, true, true);
                        stdoutBuffer = '';
                    }
                    if (stderrBuffer.length > 0) {
                        processLine(stderrBuffer, false, true);
                        stderrBuffer = '';
                    }
                    if (code === null) {
                        const diag: ProcessFailureDiagnostic = {
                            kind: 'unexpected_exit',
                            message: signal
                                ? `Behave process terminated unexpectedly by signal ${signal}.`
                                : 'Behave process terminated unexpectedly without an exit code.'
                        };
                        onDiagnostic?.(diag);
                    }
                }
                settle(token.isCancellationRequested ? null : (code ?? null));
            };

            const handleError = (err: Error) => {
                exited = true;
                if (settled) {
                    return;
                }
                const diag = classifySpawnError(err, details!.executable);
                onDiagnostic?.(diag);
                onOutput(`[Gherkin PowerTools] Failed to start Behave: ${diag.message}\r\n`);
                settle(null);
            };

            child.stdout?.on('data', handleStdout);
            child.stderr?.on('data', handleStderr);
            child.on('close', handleClose);
            child.on('error', handleError);

            const settle = (code: number | null) => {
                if (settled) {
                    return;
                }
                settled = true;
                clearTimeout(timeout);
                cancelDisposable.dispose();
                child.stdout?.removeListener?.('data', handleStdout);
                child.stderr?.removeListener?.('data', handleStderr);
                child.removeListener?.('close', handleClose);
                child.removeListener?.('error', handleError);
                resolve(code);
            };

            // Respect cancellation idempotently: terminate owned process tree and detach immediately
            const cancelDisposable = token.onCancellationRequested(() => {
                terminateOnce();
                settle(null);
            });

            // Safety timeout: 5 minutes
            const timeout = setTimeout(() => {
                if (!settled && !exited) {
                    const diag: ProcessFailureDiagnostic = {
                        kind: 'timeout',
                        message: 'Behave execution timed out after 5 minutes and was terminated.'
                    };
                    onDiagnostic?.(diag);
                    onOutput(`[Gherkin PowerTools] ${diag.message}\r\n`);
                }
                terminateOnce();
                settle(null);
            }, 5 * 60 * 1000);

            if (token.isCancellationRequested) {
                terminateOnce();
                settle(null);
            }
        });
    } finally {
        if (ownsReservation) {
            reservation.release();
        }
    }
}
