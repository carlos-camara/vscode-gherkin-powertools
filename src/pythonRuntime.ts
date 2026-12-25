import * as vscode from 'vscode';
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ResourceIdentity } from './utils/resourceIdentity';
import { resolveWorkspaceRootForUri } from './utils/workspaceScope';
import { BoundedAsyncProbeCache, probeFileStat } from './utils/asyncFs';
import {
    getRemoteEnvironmentLabel,
    isCrossPlatformPathMismatch
} from './utils/remoteEnvironment';
import { logger } from './logger';

/**
 * Shared Python runtime resolution, argument security validation, temporary
 * resource lifecycle, and managed child-process orchestration layer.
 *
 * Designed to be reused across Python BDD framework adapters (Behave,
 * pytest-bdd collection/readiness/execution) without duplicating interpreter
 * discovery, cancellation, process-tree cleanup, or argv security checks.
 *
 * Security invariants:
 * - Always invokes executables directly via argv arrays with `shell: false`.
 * - Never auto-installs packages globally or silently substitutes invalid explicit paths.
 * - Never leaks Behave arguments into pytest or vice versa.
 */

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

const UNSAFE_EXECUTABLE_METACHAR_RE = /[;&|<>`$]/;
const UNSAFE_BARE_COMMAND_RE = /[\s"'()]/;
const WINDOWS_BATCH_SCRIPT_RE = /\.(?:bat|cmd)$/i;

export type ExecutionResolutionSource =
    | 'localExecutable'
    | 'behaveExecution'
    | 'explicitInterpreter'
    | 'pythonExtension'
    | 'localVenv'
    | 'pathFallback';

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

/**
 * Formats an executable and argument vector into a redacted, human-readable
 * display string strictly for logging and diagnostics (never for shell execution).
 */
export function formatRedactedCommandForLog(executable: string, args: readonly string[]): string {
    const safeExe = redactCommandLogText(executable);
    const safeArgs = redactExecutionArgs(args);
    return formatArgsVectorForPrompt([safeExe, ...safeArgs]);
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

export function classifySpawnError(
    err: unknown,
    executable: string,
    remoteName: string | undefined = vscode.env.remoteName,
    frameworkLabel: string = 'Behave'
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
        message: `Failed to start ${frameworkLabel} with "${safeExe}": ${rawMsg}${remoteHint}`,
        rawDetail: rawMsg
    };
}

function isExplicitFilesystemPath(executable: string): boolean {
    return path.isAbsolute(executable) || /^[A-Za-z]:[\\/]/.test(executable) || executable.includes('/') || executable.includes('\\');
}

export function isPythonExecutableName(executable: string): boolean {
    const base = executable.split(/[\\/]/).pop() || executable;
    return /^(?:python(?:\d+(?:\.\d+)*)?|pypy\d*|py)(?:\.exe)?$/i.test(base);
}

function describeResolutionSource(source: ExecutionResolutionSource): string {
    switch (source) {
        case 'localExecutable':
            return 'gherkinPowerTools.behave.localExecutable';
        case 'behaveExecution':
            return 'gherkinPowerTools.behave.execution.executable';
        case 'explicitInterpreter':
            return 'Configured Python interpreter';
        case 'pythonExtension':
            return 'Selected Python interpreter (ms-python.python)';
        case 'localVenv':
            return 'Local virtual environment';
        case 'pathFallback':
            return 'PATH';
    }
}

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
            const rootUri = resolveWorkspaceRootForUri(uri);
            if (rootUri && rootUri.scheme === 'file') {
                resolvedPath = path.resolve(rootUri.fsPath, resolvedPath);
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

interface LocalVenvProbeOutcome {
    executable: string | undefined;
    hadTransientError: boolean;
}

const localVenvProbeCache = new BoundedAsyncProbeCache<LocalVenvProbeOutcome>(5_000, 32);

export function getLocalVenvProbeCacheSize(): number {
    return localVenvProbeCache.getStats().size;
}

export function invalidateLocalVenvProbeCache(canonicalRootUri: string): void {
    localVenvProbeCache.invalidate(canonicalRootUri);
}

export function clearLocalVenvProbeCache(): void {
    localVenvProbeCache.clear();
}

export async function resolveSelectedPythonFromExtension(resource: vscode.Uri): Promise<string[] | undefined> {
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

export async function detectLocalWorkspaceVenvPython(
    workspaceFolder: vscode.WorkspaceFolder | { uri: vscode.Uri }
): Promise<string | undefined> {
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

export interface PythonInterpreterResolution {
    readonly executable: string;
    readonly prefixArgs: readonly string[];
    readonly source: 'explicitInterpreter' | 'pythonExtension' | 'localVenv' | 'pathFallback';
}

export interface ResolvePythonInterpreterOptions {
    /** Optional explicit Python interpreter override (validated strictly, never silently substituted). */
    readonly explicitExecutable?: string;
    readonly explicitPrefixArgs?: readonly string[];
    readonly workspaceFolder?: vscode.WorkspaceFolder;
    /** When `true` (default), falls back to `python` (Windows) / `python3` (POSIX) if no environment is detected. */
    readonly allowPathFallback?: boolean;
    readonly platform?: NodeJS.Platform;
}

/**
 * Shared Python interpreter resolver used by Python BDD frameworks (e.g., pytest-bdd
 * readiness checks, trusted collection, and test execution).
 *
 * Precedence:
 * 1. Explicit interpreter configuration (validated on disk; throws on invalid path)
 * 2. Selected interpreter from `ms-python.python` (preserving wrapper prefix args)
 * 3. Local workspace virtual environment (`.venv`, `venv`, `env`)
 * 4. Optional PATH fallback (`python` on win32, `python3` on POSIX) — never installs packages
 */
export async function resolvePythonInterpreter(
    uri: vscode.Uri,
    options: ResolvePythonInterpreterOptions = {}
): Promise<PythonInterpreterResolution | undefined> {
    const platform = options.platform ?? process.platform;
    const rootUri = options.workspaceFolder?.uri ?? resolveWorkspaceRootForUri(uri);
    const resourceUri = rootUri ?? uri;

    const explicitRaw = options.explicitExecutable?.trim();
    if (explicitRaw) {
        await validateExplicitExecutable(explicitRaw, 'explicitInterpreter', uri, platform);
        const prefixArgs = Object.freeze([...(options.explicitPrefixArgs ?? [])]);
        validateExecutionArgv(prefixArgs, 'explicitInterpreter');
        return Object.freeze({
            executable: explicitRaw,
            prefixArgs,
            source: 'explicitInterpreter'
        });
    }

    const pythonExecParts = await resolveSelectedPythonFromExtension(resourceUri);
    if (pythonExecParts && pythonExecParts.length > 0) {
        await validateExplicitExecutable(pythonExecParts[0], 'pythonExtension', uri, platform);
        const prefixArgs = Object.freeze(pythonExecParts.slice(1));
        validateExecutionArgv(prefixArgs, 'pythonExtension');
        return Object.freeze({
            executable: pythonExecParts[0],
            prefixArgs,
            source: 'pythonExtension'
        });
    }

    if (rootUri) {
        const localVenvPython = await detectLocalWorkspaceVenvPython({ uri: rootUri });
        if (localVenvPython) {
            return Object.freeze({
                executable: localVenvPython,
                prefixArgs: Object.freeze([]),
                source: 'localVenv'
            });
        }
    }

    if (options.allowPathFallback === false) {
        return undefined;
    }

    return Object.freeze({
        executable: platform === 'win32' ? 'python' : 'python3',
        prefixArgs: Object.freeze([]),
        source: 'pathFallback'
    });
}

export interface PythonModuleInvocationInput {
    readonly interpreter: PythonInterpreterResolution;
    readonly framework: string;
    readonly moduleName: string;
    readonly projectCwd: string;
    readonly moduleArgs?: readonly string[];
    readonly additionalArgs?: readonly string[];
}

export interface PythonModuleInvocation {
    readonly framework: string;
    readonly moduleName: string;
    readonly executable: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly source: ExecutionResolutionSource;
}

/**
 * Builds a validated `python -m <module>` argument-array invocation scoped to
 * `projectCwd` with zero shell interpolation and strict framework argument separation.
 */
export function buildPythonModuleInvocation(
    input: PythonModuleInvocationInput
): PythonModuleInvocation {
    const moduleName = input.moduleName.trim();
    if (!moduleName || !/^[A-Za-z_][A-Za-z0-9_.]*$/.test(moduleName)) {
        throw new InvalidExecutionExecutableError(
            input.interpreter.source,
            moduleName,
            `Invalid Python module name "${redactCommandLogText(moduleName)}".`
        );
    }
    const cwd = input.projectCwd.trim();
    if (!cwd) {
        throw new InvalidExecutionExecutableError(
            input.interpreter.source,
            cwd,
            'Project working directory (cwd) must be a non-empty path.'
        );
    }

    const args = Object.freeze([
        ...input.interpreter.prefixArgs,
        '-m',
        moduleName,
        ...(input.moduleArgs ?? []),
        ...(input.additionalArgs ?? [])
    ]);
    validateExecutionArgv(args, input.interpreter.source);

    return Object.freeze({
        framework: input.framework.trim().toLowerCase(),
        moduleName,
        executable: input.interpreter.executable,
        args,
        cwd,
        source: input.interpreter.source
    });
}

export interface ManagedTempResource {
    readonly filePath: string;
    cleanup(): Promise<void>;
}

/**
 * Creates a private (`0o600`) temporary file inside `os.tmpdir()` with an
 * idempotent `cleanup()` handle that removes the file cleanly across normal
 * exits, cancellations, timeouts, and spawn failures.
 */
export async function createManagedTempFile(
    prefix: string,
    extension: string,
    initialContent: string = ''
): Promise<ManagedTempResource> {
    const safePrefix = prefix.replace(/[^A-Za-z0-9_-]/g, '-') || 'gherkin-pt';
    const safeExt = extension.startsWith('.') ? extension : `.${extension}`;
    const filePath = path.join(
        os.tmpdir(),
        `${safePrefix}-${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}${safeExt}`
    );
    await fs.promises.writeFile(filePath, initialContent, { mode: 0o600 });

    let cleaned = false;
    return {
        filePath,
        async cleanup(): Promise<void> {
            if (cleaned) {
                return;
            }
            cleaned = true;
            await fs.promises.rm(filePath, { force: true }).catch(() => {
                // Best-effort temp file cleanup
            });
        }
    };
}

export interface ManagedProcessReservation {
    bind(handle: cp.ChildProcess): void;
    release(): void;
}

export interface ManagedPythonProcessOptions {
    readonly executable: string;
    readonly args: readonly string[];
    readonly cwd: string;
    readonly env?: NodeJS.ProcessEnv;
    readonly frameworkLabel?: string;
    readonly source?: ExecutionResolutionSource;
    readonly token: vscode.CancellationToken;
    readonly reservation?: ManagedProcessReservation;
    readonly ownsReservation?: boolean;
    readonly tempResources?: readonly Pick<ManagedTempResource, 'cleanup'>[];
    readonly timeoutMs?: number;
    readonly onStdoutLine?: (line: string, isTrailingAtClose: boolean) => void;
    readonly onStderrLine?: (line: string, isTrailingAtClose: boolean) => void;
    readonly onOutput?: (text: string) => void;
    readonly onDiagnostic?: (diagnostic: ProcessFailureDiagnostic) => void;
    readonly spawnFn?: typeof cp.spawn;
    readonly platform?: NodeJS.Platform;
}

export interface ManagedPythonProcessResult {
    readonly exitCode: number | null;
    readonly cancelled: boolean;
    readonly timedOut: boolean;
    readonly spawned: boolean;
}

/**
 * Shared managed child-process runner used across Python BDD frameworks.
 *
 * Guarantees:
 * - Validates argv strictly and ALWAYS spawns with `shell: false` (no shell injection).
 * - Checks cancellation before spawn (cancellation during startup spawns zero processes).
 * - Binds the spawned child to the caller's synchronous `ExecutionReservation`.
 * - Separates stdout and stderr line buffers so stderr never corrupts structured stdout frames.
 * - Terminates the full owned child process tree on cancellation or timeout.
 * - Cleans up every registered temporary resource, listener, timer, and owned reservation on every path.
 */
export async function runManagedPythonProcess(
    options: ManagedPythonProcessOptions
): Promise<ManagedPythonProcessResult> {
    const frameworkLabel = options.frameworkLabel || 'Python';
    const timeoutMs = options.timeoutMs ?? (5 * 60 * 1000);
    const spawnFn = options.spawnFn ?? cp.spawn;
    const platform = options.platform ?? process.platform;
    const tempResources = options.tempResources ?? [];

    const cleanupResources = async (): Promise<void> => {
        for (const res of tempResources) {
            await res.cleanup().catch(() => {
                // Best-effort temp resource cleanup
            });
        }
        if (options.ownsReservation && options.reservation) {
            options.reservation.release();
        }
    };

    if (options.token.isCancellationRequested) {
        await cleanupResources();
        return { exitCode: null, cancelled: true, timedOut: false, spawned: false };
    }

    try {
        validateExecutionArgv(options.args, options.source ?? 'behaveExecution');
    } catch (validationErr) {
        const diag = classifySpawnError(validationErr, options.executable, vscode.env.remoteName, frameworkLabel);
        options.onDiagnostic?.(diag);
        options.onOutput?.(`[Gherkin PowerTools] Failed to start ${frameworkLabel}: ${diag.message}\r\n`);
        await cleanupResources();
        return { exitCode: null, cancelled: false, timedOut: false, spawned: false };
    }

    const env: NodeJS.ProcessEnv = {
        ...process.env,
        PYTHONIOENCODING: process.env.PYTHONIOENCODING || 'utf-8',
        PYTHONUTF8: process.env.PYTHONUTF8 || '1',
        ...(options.env ?? {})
    };

    logger.debug(
        `Spawning ${frameworkLabel} process: ${formatRedactedCommandForLog(options.executable, options.args)}`
    );

    let child: cp.ChildProcess;
    try {
        child = spawnFn(options.executable, [...options.args], {
            cwd: options.cwd,
            shell: false, // Security constraint: Never use shell execution
            detached: platform !== 'win32', // Isolate POSIX process group for clean tree termination
            env
        });
    } catch (spawnErr) {
        const diag = classifySpawnError(spawnErr, options.executable, vscode.env.remoteName, frameworkLabel);
        options.onDiagnostic?.(diag);
        options.onOutput?.(`[Gherkin PowerTools] Failed to start ${frameworkLabel}: ${diag.message}\r\n`);
        await cleanupResources();
        return { exitCode: null, cancelled: false, timedOut: false, spawned: false };
    }

    options.reservation?.bind(child);

    return await new Promise<ManagedPythonProcessResult>((resolve) => {
        let stdoutBuffer = '';
        let stderrBuffer = '';
        let settled = false;
        let exited = false;
        let terminationRequested = false;

        const emitStdoutLine = (line: string, isTrailingAtClose: boolean) => {
            if (settled) {
                return;
            }
            if (options.onStdoutLine) {
                options.onStdoutLine(line, isTrailingAtClose);
            } else if (options.onOutput) {
                options.onOutput(line.replace(/(?<!\r)\n/g, '\r\n'));
            }
        };

        const emitStderrLine = (line: string, isTrailingAtClose: boolean) => {
            if (settled) {
                return;
            }
            if (options.onStderrLine) {
                options.onStderrLine(line, isTrailingAtClose);
            } else if (options.onOutput) {
                options.onOutput(line.replace(/(?<!\r)\n/g, '\r\n'));
            }
        };

        const handleStdout = (data: Buffer | string) => {
            if (settled) {
                return;
            }
            stdoutBuffer += typeof data === 'string' ? data : data.toString('utf8');
            let newlineIndex: number;
            while (!settled && (newlineIndex = stdoutBuffer.indexOf('\n')) !== -1) {
                const outLine = stdoutBuffer.substring(0, newlineIndex + 1);
                stdoutBuffer = stdoutBuffer.substring(newlineIndex + 1);
                emitStdoutLine(outLine, false);
            }
        };

        const handleStderr = (data: Buffer | string) => {
            if (settled) {
                return;
            }
            stderrBuffer += typeof data === 'string' ? data : data.toString('utf8');
            let newlineIndex: number;
            while (!settled && (newlineIndex = stderrBuffer.indexOf('\n')) !== -1) {
                const errLine = stderrBuffer.substring(0, newlineIndex + 1);
                stderrBuffer = stderrBuffer.substring(newlineIndex + 1);
                emitStderrLine(errLine, false);
            }
        };

        const terminateOnce = () => {
            if (exited || terminationRequested) {
                return;
            }
            terminationRequested = true;
            terminateOwnedProcessTree(child, { platform });
        };

        const settle = (result: ManagedPythonProcessResult) => {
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
            void cleanupResources().finally(() => {
                resolve(result);
            });
        };

        const handleClose = (code: number | null, signal?: NodeJS.Signals | null) => {
            exited = true;
            if (settled) {
                return;
            }
            if (!options.token.isCancellationRequested) {
                if (stdoutBuffer.length > 0) {
                    emitStdoutLine(stdoutBuffer, true);
                    stdoutBuffer = '';
                }
                if (stderrBuffer.length > 0) {
                    emitStderrLine(stderrBuffer, true);
                    stderrBuffer = '';
                }
                if (code === null) {
                    const diag: ProcessFailureDiagnostic = {
                        kind: 'unexpected_exit',
                        message: signal
                            ? `${frameworkLabel} process terminated unexpectedly by signal ${signal}.`
                            : `${frameworkLabel} process terminated unexpectedly without an exit code.`
                    };
                    options.onDiagnostic?.(diag);
                }
            }
            const cancelled = options.token.isCancellationRequested;
            settle({
                exitCode: cancelled ? null : (code ?? null),
                cancelled,
                timedOut: false,
                spawned: true
            });
        };

        const handleError = (err: Error) => {
            exited = true;
            if (settled) {
                return;
            }
            const diag = classifySpawnError(err, options.executable, vscode.env.remoteName, frameworkLabel);
            options.onDiagnostic?.(diag);
            options.onOutput?.(`[Gherkin PowerTools] Failed to start ${frameworkLabel}: ${diag.message}\r\n`);
            settle({ exitCode: null, cancelled: false, timedOut: false, spawned: true });
        };

        child.stdout?.on('data', handleStdout);
        child.stderr?.on('data', handleStderr);
        child.on('close', handleClose);
        child.on('error', handleError);

        const cancelDisposable = options.token.onCancellationRequested(() => {
            terminateOnce();
            settle({ exitCode: null, cancelled: true, timedOut: false, spawned: true });
        });

        const timeout = setTimeout(() => {
            if (!settled && !exited) {
                const minutes = Math.round((timeoutMs / 60_000) * 10) / 10;
                const timeoutLabel = timeoutMs === 5 * 60 * 1000 ? '5 minutes' : `${minutes} minutes`;
                const diag: ProcessFailureDiagnostic = {
                    kind: 'timeout',
                    message: `${frameworkLabel} execution timed out after ${timeoutLabel} and was terminated.`
                };
                options.onDiagnostic?.(diag);
                options.onOutput?.(`[Gherkin PowerTools] ${diag.message}\r\n`);
            }
            terminateOnce();
            settle({ exitCode: null, cancelled: false, timedOut: true, spawned: true });
        }, timeoutMs);

        if (options.token.isCancellationRequested) {
            terminateOnce();
            settle({ exitCode: null, cancelled: true, timedOut: false, spawned: true });
        }
    });
}
