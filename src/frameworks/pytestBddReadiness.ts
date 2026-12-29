import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ConfigurationService, EffectivePytestProjectConfig } from '../configuration';
import {
    ExecutionResolutionSource,
    InvalidExecutionExecutableError,
    ProcessFailureDiagnostic,
    PythonInterpreterResolution,
    redactCommandLogText,
    resolvePythonInterpreter,
    runManagedPythonProcess,
    validateExecutionDirectory
} from '../pythonRuntime';
import { isVirtualWorkspaceUri } from '../utils/remoteEnvironment';
import {
    PYTHON_BDD_TOOLCHAIN_MATRIX,
    ToolchainCompatibilityTier,
    ToolchainEvaluationResult,
    ToolchainReasonCode,
    evaluatePytestBddToolchain
} from '../utils/toolchainMatrix';
import { requireWorkspaceTrust } from '../utils/workspaceTrust';
import { ADVISORY_EXECUTION_MODE_PLUGINS } from './pytestExecutionModeGuard';

/**
 * Trusted, explicit runtime readiness validator for `pytest-bdd` projects.
 *
 * Security & correctness invariants:
 * - Never executes on extension activation or inside Restricted Mode.
 * - Respects the selected Python interpreter (`pytest.pythonInterpreter` ->
 *   `ms-python.python` -> local venv -> optional PATH fallback).
 * - Strips the current working directory from `sys.path` and reads only
 *   `importlib.metadata` distributions so workspace code is never imported.
 * - Strictly distinguishes missing `pytest`, missing `pytest-bdd`, unsupported
 *   versions, incompatible version pairs, and conflicting plugins.
 * - Never runs `pip` or auto-installs Python packages.
 */

export const PYTEST_BDD_READINESS_MARKER = '__GPT_PYTEST_READINESS__:';

const DEFAULT_READINESS_TIMEOUT_MS = 15_000;
const MAX_STDERR_SNIPPET_CHARS = 300;
const MAX_PROBE_STDOUT_CHARS = 128 * 1024;
const MAX_PROBE_MARKER_LINE_CHARS = 64 * 1024;

export type PytestBddReadinessStatus =
    | 'ready'
    | 'missing_tool'
    | 'unsupported_version'
    | 'incompatible_pair'
    | 'untrusted'
    | 'unavailable_host'
    | 'invalid_interpreter'
    | 'probe_error';

export type PytestBddReadinessReasonCode =
    | ToolchainReasonCode
    | 'workspace_untrusted'
    | 'virtual_workspace'
    | 'invalid_interpreter'
    | 'interpreter_not_found'
    | 'permission_denied'
    | 'probe_cancelled'
    | 'probe_timeout'
    | 'probe_failed'
    | 'unparseable_probe_output';

export interface PytestBddInstalledPlugin {
    readonly name: string;
    readonly version?: string | null;
}

export interface PytestBddProbePayload {
    readonly pythonVersion?: string | null;
    readonly pytestVersion?: string | null;
    readonly pytestBddVersion?: string | null;
    readonly installedPlugins?: readonly PytestBddInstalledPlugin[];
}

export interface PytestBddDetectedVersions {
    readonly python?: string;
    readonly pytest?: string;
    readonly pytestBdd?: string;
}

export interface PytestBddReadinessReport {
    readonly framework: 'pytest-bdd';
    readonly status: PytestBddReadinessStatus;
    readonly ready: boolean;
    readonly reasonCode: PytestBddReadinessReasonCode;
    readonly spawnedProcess: boolean;
    readonly offline: boolean;
    readonly interpreterExecutable?: string;
    readonly interpreterSource?: ExecutionResolutionSource;
    readonly detectedVersions: PytestBddDetectedVersions;
    readonly installedPlugins: readonly PytestBddInstalledPlugin[];
    readonly missingTools: readonly string[];
    readonly matchedPairId?: string;
    readonly tier?: ToolchainCompatibilityTier;
    readonly evaluation?: ToolchainEvaluationResult;
    readonly message: string;
    readonly guidance: string;
}

export interface PytestBddReadinessProbeOptions {
    readonly workspaceFolder?: vscode.WorkspaceFolder;
    readonly configService?: Pick<ConfigurationService, 'getEffectivePytestConfig'>;
    readonly effectiveConfig?: EffectivePytestProjectConfig;
    readonly explicitInterpreter?: string;
    readonly explicitPrefixArgs?: readonly string[];
    readonly allowPathFallback?: boolean;
    readonly offline?: boolean;
    readonly notifyOnUntrusted?: boolean;
    readonly timeoutMs?: number;
    readonly token?: vscode.CancellationToken;
    readonly spawnFn?: typeof cp.spawn;
    readonly platform?: NodeJS.Platform;
    /**
     * Optional deterministic override for unit testing evaluation branches
     * without spawning an external process.
     */
    readonly probeOverride?: (
        interpreter: PythonInterpreterResolution,
        cwd: string,
        token: vscode.CancellationToken
    ) => Promise<PytestBddProbePayload>;
}

/**
 * Returns a minimal, offline, side-effect-free Python metadata probe script
 * using only stdlib (`json`, `os`, `sys`, `importlib.metadata`).
 *
 * Strips `""` and `cwd` from `sys.path` before querying installed package
 * metadata so local workspace files (for example `pytest.py` or `conftest.py`)
 * are never imported or executed.
 */
export function buildPytestBddReadinessProbeScript(): string {
    const probedPluginNames = ['pytest-gherkin', 'pytest-bdd-ng', ...ADVISORY_EXECUTION_MODE_PLUGINS];
    const pluginTupleLiteral = probedPluginNames.map(n => JSON.stringify(n)).join(', ');
    return [
        'import json, os, sys',
        'from importlib import metadata',
        'cwd = os.path.normcase(os.path.abspath(os.getcwd()))',
        'sys.path = [p for p in sys.path if p and os.path.normcase(os.path.abspath(p)) != cwd]',
        'def pkg_ver(name):',
        '    try:',
        '        return metadata.version(name)',
        '    except metadata.PackageNotFoundError:',
        '        return None',
        'plugins = []',
        `for name in (${pluginTupleLiteral}):`,
        '    ver = pkg_ver(name)',
        '    if ver is not None:',
        '        plugins.append({"name": name, "version": ver})',
        'payload = {',
        '    "pythonVersion": f"{sys.version_info.major}.{sys.version_info.minor}.{sys.version_info.micro}",',
        '    "pytestVersion": pkg_ver("pytest"),',
        '    "pytestBddVersion": pkg_ver("pytest-bdd"),',
        '    "installedPlugins": plugins,',
        '}',
        `print(${JSON.stringify(PYTEST_BDD_READINESS_MARKER)} + json.dumps(payload))`
    ].join('\n');
}

function normalizeOptionalString(value: unknown): string | undefined {
    if (typeof value !== 'string') {
        return undefined;
    }
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

/**
 * Extracts and validates the JSON payload emitted by
 * `buildPytestBddReadinessProbeScript()` from raw stdout text.
 */
export function parsePytestBddProbeOutput(stdout: string): PytestBddProbePayload | undefined {
    if (!stdout || typeof stdout !== 'string') {
        return undefined;
    }
    const lines = stdout.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i].trim();
        const markerIdx = line.indexOf(PYTEST_BDD_READINESS_MARKER);
        if (markerIdx === -1) {
            continue;
        }
        const jsonText = line.slice(markerIdx + PYTEST_BDD_READINESS_MARKER.length).trim();
        if (!jsonText) {
            return undefined;
        }
        try {
            const parsed: unknown = JSON.parse(jsonText);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                return undefined;
            }
            const record = parsed as Record<string, unknown>;
            const rawPlugins = Array.isArray(record.installedPlugins) ? record.installedPlugins : [];
            const installedPlugins: PytestBddInstalledPlugin[] = [];
            for (const entry of rawPlugins) {
                if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
                    const name = normalizeOptionalString((entry as Record<string, unknown>).name);
                    if (name) {
                        installedPlugins.push({
                            name,
                            version: normalizeOptionalString((entry as Record<string, unknown>).version) ?? null
                        });
                    }
                }
            }
            return {
                pythonVersion: normalizeOptionalString(record.pythonVersion) ?? null,
                pytestVersion: normalizeOptionalString(record.pytestVersion) ?? null,
                pytestBddVersion: normalizeOptionalString(record.pytestBddVersion) ?? null,
                installedPlugins
            };
        } catch {
            return undefined;
        }
    }
    return undefined;
}

function mapToolchainStatusToReadinessStatus(
    status: ToolchainEvaluationResult['status']
): PytestBddReadinessStatus {
    switch (status) {
        case 'supported':
            return 'ready';
        case 'missing_tool':
            return 'missing_tool';
        case 'detected_unsupported':
            return 'unsupported_version';
        case 'incompatible_pair':
            return 'incompatible_pair';
        case 'unknown':
            return 'probe_error';
    }
}

/**
 * Purely maps a probed runtime payload through the authoritative
 * `PYTHON_BDD_TOOLCHAIN_MATRIX` into an actionable `PytestBddReadinessReport`.
 */
export function evaluatePytestBddReadinessFromPayload(
    payload: PytestBddProbePayload,
    context: {
        readonly interpreter?: PythonInterpreterResolution;
        readonly offline?: boolean;
        readonly spawnedProcess: boolean;
    }
): PytestBddReadinessReport {
    const offline = Boolean(context.offline);
    const installedPlugins = Object.freeze([...(payload.installedPlugins ?? [])]);
    const evaluation = evaluatePytestBddToolchain({
        pythonVersion: payload.pythonVersion,
        pytestVersion: payload.pytestVersion,
        pytestBddVersion: payload.pytestBddVersion,
        installedPlugins,
        offline
    });

    const detectedVersions: PytestBddDetectedVersions = Object.freeze({
        ...(normalizeOptionalString(payload.pythonVersion)
            ? { python: normalizeOptionalString(payload.pythonVersion) }
            : {}),
        ...(normalizeOptionalString(payload.pytestVersion)
            ? { pytest: normalizeOptionalString(payload.pytestVersion) }
            : {}),
        ...(normalizeOptionalString(payload.pytestBddVersion)
            ? { pytestBdd: normalizeOptionalString(payload.pytestBddVersion) }
            : {})
    });

    const status = mapToolchainStatusToReadinessStatus(evaluation.status);

    return Object.freeze({
        framework: 'pytest-bdd',
        status,
        ready: status === 'ready',
        reasonCode: evaluation.reasonCode,
        spawnedProcess: context.spawnedProcess,
        offline,
        ...(context.interpreter
            ? {
                  interpreterExecutable: redactCommandLogText(context.interpreter.executable),
                  interpreterSource: context.interpreter.source
              }
            : {}),
        detectedVersions,
        installedPlugins,
        missingTools: Object.freeze([...evaluation.missingTools]),
        ...(evaluation.matchedPairId ? { matchedPairId: evaluation.matchedPairId } : {}),
        tier: evaluation.tier,
        evaluation,
        message: evaluation.message,
        guidance: evaluation.guidance
    });
}

function describeInterpreterSourceLabel(source?: ExecutionResolutionSource): string {
    switch (source) {
        case 'explicitInterpreter':
            return 'project setting (gherkinPowerTools.pytest.pythonInterpreter)';
        case 'pythonExtension':
            return 'VS Code Python interpreter (ms-python.python)';
        case 'localVenv':
            return 'workspace virtual environment';
        case 'pathFallback':
            return 'PATH fallback';
        case 'localExecutable':
            return 'localExecutable';
        case 'behaveExecution':
            return 'behave.execution';
        default:
            return 'unknown';
    }
}

/**
 * Formats a concise, actionable, secret-safe summary of a
 * `PytestBddReadinessReport` suitable for Diagnostics reports and user messages.
 */
export function formatPytestBddReadinessSummary(report: PytestBddReadinessReport): string {
    const versions: string[] = [];
    if (report.detectedVersions.python) {
        versions.push(`Python ${report.detectedVersions.python}`);
    }
    if (report.detectedVersions.pytest) {
        versions.push(`pytest ${report.detectedVersions.pytest}`);
    }
    if (report.detectedVersions.pytestBdd) {
        versions.push(`pytest-bdd ${report.detectedVersions.pytestBdd}`);
    }

    const advisorySet = new Set(ADVISORY_EXECUTION_MODE_PLUGINS);
    const advisoryInstalled = report.installedPlugins.filter(p =>
        advisorySet.has(p.name.trim().toLowerCase().replace(/_/g, '-'))
    );
    const lines: string[] = [
        `Status      : ${report.ready ? 'Ready' : report.status} (${report.reasonCode})`,
        ...(report.interpreterExecutable
            ? [`Interpreter : ${report.interpreterExecutable} [${describeInterpreterSourceLabel(report.interpreterSource)}]`]
            : []),
        ...(versions.length > 0 ? [`Detected    : ${versions.join(', ')}`] : []),
        ...(report.missingTools.length > 0 ? [`Missing     : ${report.missingTools.join(', ')}`] : []),
        ...(report.matchedPairId ? [`Matrix Pair : ${report.matchedPairId} (${report.tier ?? 'unknown'})`] : []),
        ...(advisoryInstalled.length > 0
            ? [
                  `Mode Plugins: ${advisoryInstalled
                      .map(p => (p.version ? `${p.name} ${p.version}` : p.name))
                      .join(', ')} (serial mode is enforced; parallel/retry flags are rejected)`
              ]
            : []),
        `Message     : ${report.message}`,
        `Guidance    : ${report.guidance}`
    ];

    const pairs = PYTHON_BDD_TOOLCHAIN_MATRIX.pytestBdd.pairs
        .map(p => `${p.tier}: Python ${p.python} + pytest ${p.pytest} + pytest-bdd ${p.pytestBdd}`)
        .join(' | ');
    lines.push(`Tested Pairs: ${pairs}`);
    return lines.join('\n');
}

function buildPinnedMatrixHint(offline: boolean): string {
    const offlineNote = offline
        ? ' Offline environment: use a local wheelhouse (`python -m pip install --no-index --find-links <dir> ...`) or select a pre-provisioned virtual environment.'
        : '';
    return `Supported pinned pairs: pytest==9.2.0 + pytest-bdd==9.0.1 (current) or pytest==8.3.5 + pytest-bdd==8.1.0 (minimum) on Python 3.10–3.13.${offlineNote} Gherkin PowerTools never auto-installs Python packages.`;
}

function resolveProbeCwd(
    targetUri: vscode.Uri,
    workspaceFolder: vscode.WorkspaceFolder | undefined,
    effectiveConfig: EffectivePytestProjectConfig | undefined
): { cwd?: string; error?: string } {
    if (effectiveConfig?.resolvedRootDir) {
        if (targetUri.scheme === 'file') {
            const check = validateExecutionDirectory(effectiveConfig.resolvedRootDir, {
                workspaceRootPath: workspaceFolder?.uri.scheme === 'file' ? workspaceFolder.uri.fsPath : undefined
            });
            if (!check.ok) {
                return {
                    error:
                        check.code === 'cwd_not_found'
                            ? `Configured gherkinPowerTools.pytest.rootDir ("${effectiveConfig.rootDir}") does not exist on disk.`
                            : check.message
                };
            }
            return { cwd: check.resolvedCwd };
        }
        return { cwd: effectiveConfig.resolvedRootDir };
    }
    if (workspaceFolder?.uri.scheme === 'file') {
        const check = validateExecutionDirectory(workspaceFolder.uri.fsPath);
        if (!check.ok) {
            return { error: check.message };
        }
        return { cwd: check.resolvedCwd };
    }
    if (workspaceFolder?.uri.scheme === 'vscode-remote') {
        return { cwd: workspaceFolder.uri.path || workspaceFolder.uri.fsPath };
    }
    if (targetUri.scheme === 'file') {
        const targetPath = targetUri.fsPath;
        try {
            if (fs.existsSync(targetPath) && fs.statSync(targetPath).isDirectory()) {
                return { cwd: targetPath };
            }
        } catch {
            // Fall through to parent directory
        }
        return { cwd: path.dirname(targetPath) };
    }
    if (targetUri.scheme === 'vscode-remote') {
        return { cwd: path.posix.dirname(targetUri.path || '/') };
    }
    return { cwd: process.cwd() };
}

/**
 * Runs a trusted, explicit runtime readiness probe for `pytest-bdd` inside the
 * selected Python interpreter without executing workspace code or installing
 * packages.
 *
 * Must only be invoked from an explicit runtime operation (never on activation).
 */
export async function probePytestBddRuntimeReadiness(
    targetUri: vscode.Uri,
    options: PytestBddReadinessProbeOptions = {}
): Promise<PytestBddReadinessReport> {
    const offline = Boolean(options.offline);

    // 1. Strict Workspace Trust gate: never spawn Python in Restricted Mode
    const trusted = requireWorkspaceTrust('execution', {
        notify: options.notifyOnUntrusted === true,
        customMessage: 'Runtime readiness probe for pytest-bdd is disabled in an untrusted workspace.'
    });
    if (!trusted) {
        return Object.freeze({
            framework: 'pytest-bdd',
            status: 'untrusted',
            ready: false,
            reasonCode: 'workspace_untrusted',
            spawnedProcess: false,
            offline,
            detectedVersions: Object.freeze({}),
            installedPlugins: Object.freeze([]),
            missingTools: Object.freeze([]),
            message: 'Runtime readiness probe is disabled in an untrusted workspace.',
            guidance: 'Trust this workspace in VS Code before validating Python, pytest, and pytest-bdd in the selected interpreter. Gherkin PowerTools never executes Python or installs packages in Restricted Mode.'
        });
    }

    // 2. Virtual workspace host gate (no local/remote OS process host)
    const virtualHostUri = isVirtualWorkspaceUri(targetUri)
        ? targetUri
        : options.workspaceFolder && isVirtualWorkspaceUri(options.workspaceFolder.uri)
          ? options.workspaceFolder.uri
          : undefined;
    if (virtualHostUri) {
        return Object.freeze({
            framework: 'pytest-bdd',
            status: 'unavailable_host',
            ready: false,
            reasonCode: 'virtual_workspace',
            spawnedProcess: false,
            offline,
            detectedVersions: Object.freeze({}),
            installedPlugins: Object.freeze([]),
            missingTools: Object.freeze([]),
            message: `Runtime readiness probing is unavailable in virtual workspace scheme "${virtualHostUri.scheme}".`,
            guidance: 'Open this workspace locally or in WSL, Remote-SSH, Dev Containers, or GitHub Codespaces to probe a Python interpreter.'
        });
    }

    // 3. Cancellation check before any interpreter I/O or process spawn
    if (options.token?.isCancellationRequested) {
        return Object.freeze({
            framework: 'pytest-bdd',
            status: 'probe_error',
            ready: false,
            reasonCode: 'probe_cancelled',
            spawnedProcess: false,
            offline,
            detectedVersions: Object.freeze({}),
            installedPlugins: Object.freeze([]),
            missingTools: Object.freeze([]),
            message: 'pytest-bdd runtime readiness probe was cancelled before starting.',
            guidance: 'Retry the readiness check when ready.'
        });
    }

    // 4. Resolve project-scoped config & selected Python interpreter
    const workspaceFolder = options.workspaceFolder ?? vscode.workspace.getWorkspaceFolder(targetUri);
    const effectiveConfig = options.effectiveConfig
        ?? (typeof options.configService?.getEffectivePytestConfig === 'function'
            ? options.configService.getEffectivePytestConfig(targetUri)
            : undefined);
    if (!options.explicitInterpreter && effectiveConfig?.invalidPythonInterpreterReason) {
        return Object.freeze({
            framework: 'pytest-bdd',
            status: 'invalid_interpreter',
            ready: false,
            reasonCode: 'invalid_interpreter',
            spawnedProcess: false,
            offline,
            detectedVersions: Object.freeze({}),
            installedPlugins: Object.freeze([]),
            missingTools: Object.freeze(['python']),
            message: redactCommandLogText(effectiveConfig.invalidPythonInterpreterReason),
            guidance: `Select a valid Python 3.10–3.13 interpreter in VS Code or update "gherkinPowerTools.pytest.pythonInterpreter". ${buildPinnedMatrixHint(offline)}`
        });
    }
    const explicitExecutable = options.explicitInterpreter ?? effectiveConfig?.pythonInterpreter;

    let interpreter: PythonInterpreterResolution | undefined;
    try {
        interpreter = await resolvePythonInterpreter(targetUri, {
            explicitExecutable,
            explicitPrefixArgs: options.explicitPrefixArgs,
            workspaceFolder,
            allowPathFallback: options.allowPathFallback,
            platform: options.platform
        });
    } catch (err) {
        if (err instanceof InvalidExecutionExecutableError) {
            const safeMsg = redactCommandLogText(err.message);
            return Object.freeze({
                framework: 'pytest-bdd',
                status: 'invalid_interpreter',
                ready: false,
                reasonCode: 'invalid_interpreter',
                spawnedProcess: false,
                offline,
                interpreterExecutable: redactCommandLogText(err.configuredExecutable),
                interpreterSource: err.source,
                detectedVersions: Object.freeze({}),
                installedPlugins: Object.freeze([]),
                missingTools: Object.freeze(['python']),
                message: safeMsg,
                guidance: `Select a valid Python 3.10–3.13 interpreter in VS Code or update "gherkinPowerTools.pytest.pythonInterpreter". ${buildPinnedMatrixHint(offline)}`
            });
        }
        const safeErr = redactCommandLogText(err instanceof Error ? err.message : String(err));
        return Object.freeze({
            framework: 'pytest-bdd',
            status: 'probe_error',
            ready: false,
            reasonCode: 'probe_failed',
            spawnedProcess: false,
            offline,
            detectedVersions: Object.freeze({}),
            installedPlugins: Object.freeze([]),
            missingTools: Object.freeze([]),
            message: `Unable to resolve Python interpreter: ${safeErr}`,
            guidance: `Select a Python 3.10–3.13 interpreter in VS Code or configure "gherkinPowerTools.pytest.pythonInterpreter". ${buildPinnedMatrixHint(offline)}`
        });
    }

    if (!interpreter) {
        return evaluatePytestBddReadinessFromPayload(
            { pythonVersion: null, pytestVersion: null, pytestBddVersion: null, installedPlugins: [] },
            { offline, spawnedProcess: false }
        );
    }

    const cwdResult = resolveProbeCwd(targetUri, workspaceFolder, effectiveConfig);
    if (cwdResult.error || !cwdResult.cwd) {
        return Object.freeze({
            framework: 'pytest-bdd',
            status: 'probe_error',
            ready: false,
            reasonCode: 'probe_failed',
            spawnedProcess: false,
            offline,
            interpreterExecutable: redactCommandLogText(interpreter.executable),
            interpreterSource: interpreter.source,
            detectedVersions: Object.freeze({}),
            installedPlugins: Object.freeze([]),
            missingTools: Object.freeze([]),
            message: cwdResult.error || 'Unable to determine project working directory for readiness probe.',
            guidance: 'Update "gherkinPowerTools.pytest.rootDir" to an existing workspace-relative directory or leave it empty to use the workspace root.'
        });
    }

    const ownCts = options.token ? undefined : new vscode.CancellationTokenSource();
    const token = options.token ?? ownCts!.token;

    try {
        if (options.probeOverride) {
            const payload = await options.probeOverride(interpreter, cwdResult.cwd, token);
            return evaluatePytestBddReadinessFromPayload(payload, {
                interpreter,
                offline,
                spawnedProcess: false
            });
        }

        let stdout = '';
        let markerLine = '';
        let stderr = '';
        const diagnostics: ProcessFailureDiagnostic[] = [];

        const procResult = await runManagedPythonProcess({
            executable: interpreter.executable,
            args: [...interpreter.prefixArgs, '-c', buildPytestBddReadinessProbeScript()],
            cwd: cwdResult.cwd,
            env: {
                PYTHONDONTWRITEBYTECODE: '1'
            },
            envPolicy: {
                scrubPythonPath: true,
                disableBreakpoint: true
            },
            frameworkLabel: 'pytest-bdd readiness probe',
            source: interpreter.source,
            token,
            timeoutMs: options.timeoutMs ?? DEFAULT_READINESS_TIMEOUT_MS,
            spawnFn: options.spawnFn,
            platform: options.platform,
            onStdoutLine: line => {
                if (line.includes(PYTEST_BDD_READINESS_MARKER) && line.length <= MAX_PROBE_MARKER_LINE_CHARS) {
                    markerLine = line;
                }
                if (stdout.length < MAX_PROBE_STDOUT_CHARS) {
                    stdout += line.slice(0, MAX_PROBE_STDOUT_CHARS - stdout.length);
                }
            },
            onStderrLine: line => {
                if (stderr.length < MAX_STDERR_SNIPPET_CHARS * 2) {
                    stderr += line;
                }
            },
            onDiagnostic: diag => {
                diagnostics.push(diag);
            }
        });

        if (procResult.cancelled) {
            return Object.freeze({
                framework: 'pytest-bdd',
                status: 'probe_error',
                ready: false,
                reasonCode: 'probe_cancelled',
                spawnedProcess: procResult.spawned,
                offline,
                interpreterExecutable: redactCommandLogText(interpreter.executable),
                interpreterSource: interpreter.source,
                detectedVersions: Object.freeze({}),
                installedPlugins: Object.freeze([]),
                missingTools: Object.freeze([]),
                message: 'pytest-bdd runtime readiness probe was cancelled.',
                guidance: 'Retry the readiness check when ready.'
            });
        }

        if (procResult.timedOut) {
            return Object.freeze({
                framework: 'pytest-bdd',
                status: 'probe_error',
                ready: false,
                reasonCode: 'probe_timeout',
                spawnedProcess: procResult.spawned,
                offline,
                interpreterExecutable: redactCommandLogText(interpreter.executable),
                interpreterSource: interpreter.source,
                detectedVersions: Object.freeze({}),
                installedPlugins: Object.freeze([]),
                missingTools: Object.freeze([]),
                message: 'pytest-bdd runtime readiness probe timed out.',
                guidance: 'Verify that the selected Python interpreter starts promptly without blocking prompts or broken shell hooks.'
            });
        }

        const missingDiag = diagnostics.find(d => d.kind === 'missing_executable');
        if (missingDiag) {
            return Object.freeze({
                framework: 'pytest-bdd',
                status: 'invalid_interpreter',
                ready: false,
                reasonCode: 'interpreter_not_found',
                spawnedProcess: procResult.spawned,
                offline,
                interpreterExecutable: redactCommandLogText(interpreter.executable),
                interpreterSource: interpreter.source,
                detectedVersions: Object.freeze({}),
                installedPlugins: Object.freeze([]),
                missingTools: Object.freeze(['python']),
                message: `Selected Python interpreter "${redactCommandLogText(interpreter.executable)}" was not found.`,
                guidance: `Select a valid Python 3.10–3.13 interpreter in VS Code or configure "gherkinPowerTools.pytest.pythonInterpreter". ${buildPinnedMatrixHint(offline)}`
            });
        }

        const permDiag = diagnostics.find(d => d.kind === 'permission_denied');
        if (permDiag) {
            return Object.freeze({
                framework: 'pytest-bdd',
                status: 'invalid_interpreter',
                ready: false,
                reasonCode: 'permission_denied',
                spawnedProcess: procResult.spawned,
                offline,
                interpreterExecutable: redactCommandLogText(interpreter.executable),
                interpreterSource: interpreter.source,
                detectedVersions: Object.freeze({}),
                installedPlugins: Object.freeze([]),
                missingTools: Object.freeze(['python']),
                message: redactCommandLogText(permDiag.message),
                guidance: 'Verify execute permissions or OS security policy for the selected Python interpreter.'
            });
        }

        if (procResult.exitCode !== 0) {
            const safeStderr = redactCommandLogText(stderr.trim()).slice(0, MAX_STDERR_SNIPPET_CHARS);
            const firstDiag = diagnostics[0]?.message ? redactCommandLogText(diagnostics[0].message) : undefined;
            const detail = safeStderr || firstDiag || `exit code ${String(procResult.exitCode)}`;
            return Object.freeze({
                framework: 'pytest-bdd',
                status: 'probe_error',
                ready: false,
                reasonCode: 'probe_failed',
                spawnedProcess: procResult.spawned,
                offline,
                interpreterExecutable: redactCommandLogText(interpreter.executable),
                interpreterSource: interpreter.source,
                detectedVersions: Object.freeze({}),
                installedPlugins: Object.freeze([]),
                missingTools: Object.freeze([]),
                message: `Python runtime readiness probe failed (${detail}).`,
                guidance: `Verify that the selected Python interpreter is healthy and supports Python 3.10–3.13. ${buildPinnedMatrixHint(offline)}`
            });
        }

        const payload = parsePytestBddProbeOutput(markerLine || stdout);
        if (!payload) {
            return Object.freeze({
                framework: 'pytest-bdd',
                status: 'probe_error',
                ready: false,
                reasonCode: 'unparseable_probe_output',
                spawnedProcess: procResult.spawned,
                offline,
                interpreterExecutable: redactCommandLogText(interpreter.executable),
                interpreterSource: interpreter.source,
                detectedVersions: Object.freeze({}),
                installedPlugins: Object.freeze([]),
                missingTools: Object.freeze([]),
                message: 'Python runtime readiness probe returned malformed or incomplete metadata.',
                guidance: 'Verify that the selected interpreter outputs standard stdout without corrupting JSON output, then re-run the readiness check.'
            });
        }

        return evaluatePytestBddReadinessFromPayload(payload, {
            interpreter,
            offline,
            spawnedProcess: true
        });
    } finally {
        ownCts?.dispose();
    }
}
