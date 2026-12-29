import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ConfigurationService } from '../configuration';
import { tryReserveExecution } from '../execution';
import {
    InvalidExecutionExecutableError,
    ManagedTempResource,
    PYTEST_CHANNEL_NONCE_ENV,
    ProcessFailureDiagnostic,
    PythonInterpreterResolution,
    buildPythonModuleInvocation,
    createManagedTempFile,
    detectWorkspacePluginShadowing,
    redactCommandLogText,
    resolvePythonInterpreter,
    runManagedPythonProcess,
    validateExecutionArgv,
    validateExecutionDirectory,
    validateWorkspaceScopedFilePath
} from '../pythonRuntime';
import { ResourceIdentity } from '../utils/resourceIdentity';
import { isVirtualWorkspaceUri } from '../utils/remoteEnvironment';
import { isWorkspaceTrusted } from '../utils/workspaceTrust';
import {
    ExecutionAdapter,
    ExecutionRunContext,
    ExecutionTargetResult
} from './adapter';
import { ExecutionCapabilities, NormalizedExecutionEvent } from './core';
import {
    PYTEST_BDD_DISPLAY_NAME,
    PYTEST_BDD_EXECUTION_CAPABILITIES,
    PYTEST_BDD_FRAMEWORK_ID,
    PYTEST_EXIT_CODE
} from './pytestOutcomes';
import {
    PYTEST_EVENTS_CHANNEL_ENV,
    PYTEST_REPORTER_PLUGIN_MODULE,
    PytestBddEventNormalizer,
    resolveBundledPytestReporterPath
} from './pytestBddReporter';
import {
    buildPytestFilterConflictMessage,
    inspectPytestUserFilters
} from '../frameworks/pytestBddSelection';
import { evaluatePytestExecutionMode } from '../frameworks/pytestExecutionModeGuard';

/**
 * `pytest-bdd` execution adapter implementing `ExecutionAdapter`.
 *
 * Security & reliability invariants:
 * - Strictly executes ONLY explicit, validated, previously collected BDD pytest
 *   `nodeid`s passed via `context.targetNodeIds` after `--`; NEVER falls back to
 *   a broad `pytest` run or executes ordinary non-BDD pytest tests.
 * - Enforces Workspace Trust and local/remote filesystem host checks
 *   with zero process spawns when blocked.
 * - Reuses `src/pythonRuntime.ts` (`resolvePythonInterpreter`, `buildPythonModuleInvocation`,
 *   `createManagedTempFile`, `runManagedPythonProcess`) with `shell: false`,
 *   cooperative cancellation, process-tree termination, mode-`0o600` temp NDJSON
 *   channel, and guaranteed cleanup on every path.
 * - Never mutates user `pyproject.toml`, `pytest.ini`, `setup.cfg`, or workspace settings.
 * - Streams structured NDJSON events incrementally from the dedicated channel
 *   through `PytestBddEventNormalizer` and reconciles final exit status with
 *   `pytestOutcomes.ts` (never fabricating a pass on missing events or errors).
 */

const DEFAULT_EXECUTION_TIMEOUT_MS = 5 * 60 * 1000;
const DEFAULT_DEBUG_FALLBACK_TIMEOUT_MS = 10 * 60 * 1000;
const EVENT_CHANNEL_POLL_MS = 100;
const MAX_POLL_BYTES_PER_TICK = 256 * 1024;
const MAX_CHANNEL_READ_CHUNK_BYTES = 256 * 1024;
const MAX_TOTAL_CHANNEL_BYTES = 16 * 1024 * 1024;
const MAX_OUTPUT_BATCH_CHARS = 16 * 1024;
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;

function hasNodeIdPathTraversal(nodeid: string): boolean {
    const filePart = nodeid.split('::', 1)[0];
    if (!filePart) {
        return false;
    }
    const normalized = filePart.replace(/\\/g, '/');
    if (normalized.startsWith('/') || /^[A-Za-z]:\//.test(normalized)) {
        return true;
    }
    return normalized.split('/').some(seg => seg === '..');
}

export interface PytestDebugPrerequisitesResult {
    readonly available: boolean;
    readonly debuggerType?: 'debugpy' | 'python';
    readonly reason?: string;
}

/**
 * Injectable debug harness allowing deterministic unit/integration tests of
 * `PytestBddExecutionAdapter.debugTarget` without requiring `ms-python.debugpy`
 * to be installed inside the headless Extension Host.
 */
export interface PytestDebugSessionHarness {
    readonly debuggerType?: 'debugpy' | 'python';
    startDebugging(
        folder: vscode.WorkspaceFolder | undefined,
        configuration: vscode.DebugConfiguration
    ): Thenable<boolean>;
    stopDebugging(session?: vscode.DebugSession): Thenable<void>;
    onDidStartDebugSession(listener: (session: vscode.DebugSession) => void): vscode.Disposable;
    onDidTerminateDebugSession(listener: (session: vscode.DebugSession) => void): vscode.Disposable;
}

export interface PytestBddExecutionAdapterOptions {
    readonly extensionPath?: string;
    readonly explicitInterpreter?: string;
    readonly explicitPrefixArgs?: readonly string[];
    readonly allowPathFallback?: boolean;
    readonly timeoutMs?: number;
    readonly debugFallbackTimeoutMs?: number;
    readonly isWorkspaceTrustedOverride?: boolean;
    readonly isPythonDebuggerAvailableOverride?: boolean;
    readonly debugHarness?: PytestDebugSessionHarness;
    readonly spawnFn?: typeof cp.spawn;
    readonly platform?: NodeJS.Platform;
}

/**
 * Checks whether a supported Python debugger extension (`ms-python.debugpy` or
 * legacy `ms-python.python`) is available in the active VS Code host.
 */
export function checkPythonDebugPrerequisites(
    options?: Pick<PytestBddExecutionAdapterOptions, 'isPythonDebuggerAvailableOverride' | 'debugHarness'>
): PytestDebugPrerequisitesResult {
    if (options?.debugHarness) {
        return {
            available: true,
            debuggerType: options.debugHarness.debuggerType ?? 'debugpy'
        };
    }
    if (options?.isPythonDebuggerAvailableOverride !== undefined) {
        return options.isPythonDebuggerAvailableOverride
            ? { available: true, debuggerType: 'debugpy' }
            : {
                  available: false,
                  reason:
                      'Debugging pytest-bdd requires the Python Debugger extension (ms-python.debugpy) or Python extension (ms-python.python).'
              };
    }
    const debugpyExt = vscode.extensions?.getExtension?.('ms-python.debugpy');
    if (debugpyExt) {
        return { available: true, debuggerType: 'debugpy' };
    }
    const pythonExt = vscode.extensions?.getExtension?.('ms-python.python');
    if (pythonExt) {
        return { available: true, debuggerType: 'python' };
    }
    return {
        available: false,
        reason:
            'Debugging pytest-bdd requires the Python Debugger extension (ms-python.debugpy) or Python extension (ms-python.python). Install it to debug scenarios and breakpoints.'
    };
}

/**
 * Builds a validated VS Code Python debug configuration launching
 * `python -m pytest` strictly against exact collected BDD `nodeid`s with the
 * selected interpreter, project working directory, and mode-`0o600` structured
 * event channel. Never broadens scope or mutates user config files.
 */
export function buildPytestDebugConfiguration(options: {
    readonly nodeIds: readonly string[];
    readonly cwd: string;
    readonly pythonExecutable: string;
    readonly reporterAssetsDir: string;
    readonly eventsFilePath: string;
    readonly debugSessionId: string;
    readonly channelNonce?: string;
    readonly configFile?: string;
    readonly additionalArguments?: readonly string[];
    readonly debuggerType?: 'debugpy' | 'python';
    readonly targetLabel?: string;
}): { readonly ok: true; readonly config: vscode.DebugConfiguration } | { readonly ok: false; readonly error: string } {
    if (!options.cwd || !options.cwd.trim() || CONTROL_CHAR_RE.test(options.cwd)) {
        return { ok: false, error: 'Unable to determine a valid project working directory for pytest-bdd debugging.' };
    }
    if (!options.pythonExecutable || !options.pythonExecutable.trim() || CONTROL_CHAR_RE.test(options.pythonExecutable)) {
        return { ok: false, error: 'No valid Python interpreter resolved for pytest-bdd debugging.' };
    }
    if (!options.eventsFilePath || CONTROL_CHAR_RE.test(options.eventsFilePath)) {
        return { ok: false, error: 'Invalid structured event channel path for pytest-bdd debugging.' };
    }

    const argvResult = buildPytestExecutionArgv({
        nodeIds: options.nodeIds,
        configFile: options.configFile,
        additionalArguments: options.additionalArguments
    });
    if (!argvResult.ok) {
        return argvResult;
    }

    const existingPyPath = process.env.PYTHONPATH || '';
    const pythonPath = existingPyPath
        ? `${options.reporterAssetsDir}${path.delimiter}${existingPyPath}`
        : options.reporterAssetsDir;

    const config: vscode.DebugConfiguration = {
        name: options.targetLabel
            ? `Debug pytest-bdd: ${options.targetLabel}`
            : 'Debug pytest-bdd (PowerTools)',
        type: options.debuggerType ?? 'debugpy',
        request: 'launch',
        module: 'pytest',
        args: [...argvResult.args],
        cwd: options.cwd,
        python: options.pythonExecutable,
        console: 'internalConsole',
        justMyCode: true,
        env: {
            PYTHONDONTWRITEBYTECODE: '1',
            PYTHONIOENCODING: process.env.PYTHONIOENCODING || 'utf-8',
            PYTHONUTF8: process.env.PYTHONUTF8 || '1',
            PYTHONSTARTUP: '',
            PYTHONINSPECT: '',
            PYTHONPATH: pythonPath,
            GHERKIN_POWERTOOLS_COLLECTION_REPORT: '',
            [PYTEST_EVENTS_CHANNEL_ENV]: options.eventsFilePath,
            ...(options.channelNonce ? { [PYTEST_CHANNEL_NONCE_ENV]: options.channelNonce } : {}),
            GHERKIN_PT_DEBUG_SESSION_ID: options.debugSessionId
        },
        __gherkinPowerToolsSessionId: options.debugSessionId
    };

    return { ok: true, config };
}

/**
 * Validates exact collected pytest `nodeid`s and builds the argument vector
 * passed to `python -m pytest` without mutating user configuration files.
 */
export function buildPytestExecutionArgv(options: {
    readonly nodeIds: readonly string[];
    readonly configFile?: string;
    readonly additionalArguments?: readonly string[];
}): { readonly ok: true; readonly args: readonly string[] } | { readonly ok: false; readonly error: string } {
    if (!options.nodeIds || options.nodeIds.length === 0) {
        return {
            ok: false,
            error: 'Refusing to run pytest without exact collected pytest-bdd nodeids. Refresh Testing Explorer to collect scenarios first.'
        };
    }

    const validatedNodeIds: string[] = [];
    const seen = new Set<string>();
    for (const rawId of options.nodeIds) {
        const trimmed = String(rawId ?? '').trim();
        if (!trimmed) {
            return { ok: false, error: 'Collected pytest nodeid cannot be empty.' };
        }
        if (trimmed.startsWith('-')) {
            return {
                ok: false,
                error: `Invalid pytest nodeid "${redactCommandLogText(trimmed)}": nodeid cannot start with '-'.`
            };
        }
        if (CONTROL_CHAR_RE.test(trimmed)) {
            return {
                ok: false,
                error: 'Invalid pytest nodeid containing control characters.'
            };
        }
        if (hasNodeIdPathTraversal(trimmed)) {
            return {
                ok: false,
                error: `Refusing pytest nodeid with unsafe path traversal or absolute path outside project root: "${redactCommandLogText(trimmed)}".`
            };
        }
        if (!seen.has(trimmed)) {
            seen.add(trimmed);
            validatedNodeIds.push(trimmed);
        }
    }

    const rawExtra = options.additionalArguments ?? [];
    const filteredExtra: string[] = [];
    for (let i = 0; i < rawExtra.length; i++) {
        const arg = String(rawExtra[i] ?? '');
        if (!arg.trim()) {
            continue;
        }
        if (
            (arg === '-p' && i + 1 < rawExtra.length && rawExtra[i + 1] === `no:${PYTEST_REPORTER_PLUGIN_MODULE}`) ||
            arg === `-pno:${PYTEST_REPORTER_PLUGIN_MODULE}`
        ) {
            return {
                ok: false,
                error: `pytest.additionalArguments cannot disable the required '${PYTEST_REPORTER_PLUGIN_MODULE}' reporting plugin.`
            };
        }
        if (arg === '--collect-only' || arg === '--co') {
            return {
                ok: false,
                error: 'pytest.additionalArguments cannot include --collect-only/--co during test execution.'
            };
        }
        filteredExtra.push(arg);
    }

    const filterInspection = inspectPytestUserFilters(filteredExtra);
    if (filterInspection.strayPositionalArgs.length > 0) {
        return {
            ok: false,
            error:
                `pytest.additionalArguments cannot contain positional test path(s) (${filterInspection.strayPositionalArgs.map(redactCommandLogText).join(', ')}): ` +
                'only exact collected pytest-bdd nodeids may be targeted.'
        };
    }

    const args: string[] = [
        '-p',
        PYTEST_REPORTER_PLUGIN_MODULE,
        '--no-header'
    ];

    const hasExplicitConfigFlag = filteredExtra.some(
        a => a === '-c' || a.startsWith('-c=') || a === '--config-file' || a.startsWith('--config-file=')
    );
    if (options.configFile && options.configFile.trim() && !hasExplicitConfigFlag) {
        args.push('-c', options.configFile.trim());
    }

    args.push(...filteredExtra, '--', ...validatedNodeIds);

    try {
        validateExecutionArgv(args, 'explicitInterpreter');
    } catch (err) {
        return {
            ok: false,
            error: err instanceof Error ? err.message : String(err)
        };
    }

    return { ok: true, args: Object.freeze(args) };
}

export class PytestBddExecutionAdapter implements ExecutionAdapter {
    public readonly id = PYTEST_BDD_FRAMEWORK_ID;
    public readonly frameworkKey = PYTEST_BDD_FRAMEWORK_ID;
    public readonly displayName = PYTEST_BDD_DISPLAY_NAME;
    public readonly errorCodeFenceLanguage = 'python';

    constructor(private readonly options: PytestBddExecutionAdapterOptions = {}) {}

    public get capabilities(): ExecutionCapabilities {
        const prereq = checkPythonDebugPrerequisites(this.options);
        if (prereq.available) {
            return PYTEST_BDD_EXECUTION_CAPABILITIES;
        }
        return Object.freeze({
            ...PYTEST_BDD_EXECUTION_CAPABILITIES,
            debugging: false
        });
    }

    public getDebugUnavailableReason(): string | undefined {
        const prereq = checkPythonDebugPrerequisites(this.options);
        return prereq.available ? undefined : prereq.reason;
    }

    public resolveEnvironmentId(
        uri: vscode.Uri,
        configService: ConfigurationService
    ): string | undefined {
        const effective =
            typeof configService?.getEffectivePytestConfig === 'function'
                ? configService.getEffectivePytestConfig(uri)
                : undefined;
        const interp = (this.options.explicitInterpreter || effective?.pythonInterpreter || '').trim();
        const cfgFile = (effective?.configFile || '').trim();
        const rootDir = (effective?.rootDir || '').trim();
        const parts = [interp, cfgFile, rootDir].filter(Boolean);
        return parts.length > 0 ? parts.join('|') : undefined;
    }

    public async runTarget(context: ExecutionRunContext): Promise<ExecutionTargetResult> {
        const trusted =
            this.options.isWorkspaceTrustedOverride !== undefined
                ? this.options.isWorkspaceTrustedOverride
                : isWorkspaceTrusted();
        if (!trusted) {
            const msg = 'pytest-bdd execution is disabled in untrusted workspaces.';
            context.onDiagnostic?.({ kind: 'untrusted', message: msg, priority: 'startup' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }

        if (context.token.isCancellationRequested) {
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true
            };
        }

        const effectiveRootUri = context.projectRootUri ?? context.workspaceFolder?.uri ?? context.targetUri;
        if (isVirtualWorkspaceUri(effectiveRootUri)) {
            const msg = 'pytest-bdd execution requires a local or remote filesystem workspace.';
            context.onDiagnostic?.({ kind: 'virtual_workspace', message: msg, priority: 'startup' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }

        // 1. Locate bundled reporting plugin (`assets/vscode_pytest_bdd_reporter.py`)
        const reporterPath = resolveBundledPytestReporterPath(this.options.extensionPath);
        if (!reporterPath) {
            const msg = `Bundled pytest-bdd reporting plugin '${PYTEST_REPORTER_PLUGIN_MODULE}.py' could not be found.`;
            context.onDiagnostic?.({ kind: 'missing_plugin', message: msg, priority: 'startup' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }
        const reporterAssetsDir = path.dirname(reporterPath);

        // 2. Resolve effective project-scoped pytest config (never mutating user files)
        const effectiveConfig =
            typeof context.configService?.getEffectivePytestConfig === 'function'
                ? context.configService.getEffectivePytestConfig(context.targetUri)
                : undefined;

        const cwd =
            (context.projectRootUri?.scheme === 'file' ? context.projectRootUri.fsPath : undefined) ||
            effectiveConfig?.resolvedRootDir ||
            context.workspaceFolder?.uri.fsPath ||
            (context.targetUri.scheme === 'file' ? path.dirname(context.targetUri.fsPath) : undefined);

        if (!cwd) {
            const msg = 'Unable to determine a project working directory for pytest-bdd execution.';
            context.onDiagnostic?.({ kind: 'invalid_cwd', message: msg, priority: 'startup' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }

        const isLocalHost = effectiveRootUri.scheme === 'file';
        const boundaryRootPath =
            context.workspaceFolder?.uri.scheme === 'file'
                ? context.workspaceFolder.uri.fsPath
                : undefined;
        const cwdCheck = validateExecutionDirectory(cwd, {
            workspaceRootPath: boundaryRootPath,
            skipFsChecks: !isLocalHost
        });
        if (!cwdCheck.ok) {
            context.onDiagnostic?.({ kind: 'invalid_cwd', message: cwdCheck.message, priority: 'startup' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: cwdCheck.message
            };
        }
        const safeCwd = cwdCheck.resolvedCwd;

        if (isLocalHost) {
            const shadowCheck = detectWorkspacePluginShadowing(safeCwd, PYTEST_REPORTER_PLUGIN_MODULE);
            if (shadowCheck.shadowed) {
                context.onDiagnostic?.({ kind: 'plugin_shadowed', message: shadowCheck.message, priority: 'startup' });
                return {
                    exitCode: null,
                    executionEventsEmitted: 0,
                    abortedBeforeStart: true,
                    classifiedFailureMessage: shadowCheck.message
                };
            }
            if (effectiveConfig?.resolvedConfigFile) {
                const cfgCheck = validateWorkspaceScopedFilePath(
                    effectiveConfig.resolvedConfigFile,
                    boundaryRootPath ?? safeCwd,
                    'pytest configuration file'
                );
                if (!cfgCheck.ok) {
                    context.onDiagnostic?.({ kind: 'invalid_arguments', message: cfgCheck.message, priority: 'startup' });
                    return {
                        exitCode: null,
                        executionEventsEmitted: 0,
                        abortedBeforeStart: true,
                        classifiedFailureMessage: cfgCheck.message
                    };
                }
            }
        }

        // 3. Strictly validate serial execution mode (config addopts, PYTEST_ADDOPTS, CLI args)
        //    and exact collected nodeids (zero broad fallback, never mutating project config)
        const effectiveExtraArgs = context.additionalArgs ?? effectiveConfig?.additionalArguments;
        const modeEval = evaluatePytestExecutionMode({
            operation: 'run',
            cwd: safeCwd,
            configFile: effectiveConfig?.resolvedConfigFile,
            additionalArguments: effectiveExtraArgs,
            env: process.env
        });
        if (!modeEval.supported) {
            const msg = `${modeEval.summaryMessage} ${modeEval.guidance ?? ''}`.trim();
            context.onDiagnostic?.({
                kind: 'unsupported_execution_mode',
                message: msg,
                priority: 'startup'
            });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }

        const userFilterInspection = inspectPytestUserFilters(effectiveExtraArgs);
        const argvResult = buildPytestExecutionArgv({
            nodeIds: context.targetNodeIds ?? [],
            configFile: effectiveConfig?.resolvedConfigFile,
            additionalArguments: effectiveExtraArgs
        });
        if (!argvResult.ok) {
            context.onDiagnostic?.({ kind: 'invalid_arguments', message: argvResult.error, priority: 'startup' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: argvResult.error
            };
        }

        // 4. Synchronously acquire a fallback execution reservation when called directly without
        //    an orchestrator-managed reservation, then resolve Python interpreter (never auto-installs)
        const ownedReservation = context.reservation
            ? undefined
            : tryReserveExecution(context.targetUri, context.targetLine, 'testrun', context.workspaceFolder);
        if (!context.reservation && !ownedReservation) {
            const msg = 'This test is already running.';
            context.onDiagnostic?.({ kind: 'already_running', message: msg, priority: 'startup' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }
        const activeReservation = context.reservation ?? ownedReservation;

        let tempEvents: ManagedTempResource | undefined;
        try {
        if (!this.options.explicitInterpreter && effectiveConfig?.invalidPythonInterpreterReason) {
            const msg = effectiveConfig.invalidPythonInterpreterReason;
            context.onDiagnostic?.({
                kind: 'invalid_interpreter',
                message: msg,
                priority: 'startup'
            });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }
        const explicitExe = this.options.explicitInterpreter ?? effectiveConfig?.pythonInterpreter;
        let interpreter: PythonInterpreterResolution | undefined;
        try {
            interpreter = await resolvePythonInterpreter(context.targetUri, {
                workspaceFolder: context.workspaceFolder,
                explicitExecutable: explicitExe,
                explicitPrefixArgs: this.options.explicitPrefixArgs,
                allowPathFallback: this.options.allowPathFallback ?? true,
                platform: this.options.platform
            });
        } catch (err) {
            const msg = redactCommandLogText(err instanceof Error ? err.message : String(err));
            context.onDiagnostic?.({
                kind: err instanceof InvalidExecutionExecutableError ? 'invalid_interpreter' : 'interpreter_not_found',
                message: msg,
                priority: 'startup'
            });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }

        if (!interpreter) {
            const msg = 'No Python interpreter could be resolved for pytest-bdd execution.';
            context.onDiagnostic?.({ kind: 'interpreter_not_found', message: msg, priority: 'startup' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }

        if (context.token.isCancellationRequested) {
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true
            };
        }

        // 5. Provision dedicated mode-0600 NDJSON channel and build python -m pytest invocation
        tempEvents = await createManagedTempFile('gpt-pytest-events-', '.ndjson');
        const runTempEvents = tempEvents;
        const channelNonce = crypto.randomBytes(12).toString('hex');
        const invocation = buildPythonModuleInvocation({
            interpreter,
            framework: PYTEST_BDD_FRAMEWORK_ID,
            moduleName: 'pytest',
            projectCwd: safeCwd,
            moduleArgs: argvResult.args
        });

        const existingPyPath = process.env.PYTHONPATH || '';
        const pythonPath = existingPyPath
            ? `${reporterAssetsDir}${path.delimiter}${existingPyPath}`
            : reporterAssetsDir;

        const normalizer = new PytestBddEventNormalizer({
            runId: context.runId,
            expectedCaseCount: context.targetNodeIds?.length ?? 0,
            ...(this.options.spawnFn ? {} : { expectedChannelNonce: channelNonce }),
            resolveNodeId: nodeid => {
                const exact = context.resolveNodeId?.(nodeid);
                if (!exact) {
                    return undefined;
                }
                return {
                    scenarioId: exact.id,
                    testItemId: exact.testItemId,
                    featureId: exact.featureId,
                    featureName: exact.featureName,
                    featureUri: exact.featureUri,
                    ruleName: exact.ruleName,
                    outlineScenarioId: exact.scenarioId,
                    scenarioName: exact.scenarioName,
                    line: exact.line,
                    isOutlineExample: exact.isOutlineExample,
                    exampleId: exact.exampleId,
                    exampleGroup: exact.exampleGroup,
                    exampleGroupIndex: exact.exampleGroupIndex,
                    exampleGroupLine: exact.exampleGroupLine,
                    exampleRowIndex: exact.exampleRowIndex,
                    exampleLabel: exact.exampleLabel,
                    exampleRowValues: exact.exampleRowValues,
                    exampleColumns: exact.exampleColumns,
                    exampleValues: exact.exampleValues,
                    tags: exact.tags,
                    runtimeNodeId: exact.runtimeNodeId ?? nodeid,
                    customParameterId: exact.customParameterId,
                    bindingName: exact.bindingName
                };
            }
        });

        let emittedMeaningfulEvents = 0;
        let pendingOutputBatch = '';
        const reportActiveOverhead = () => {
            context.onActiveOverheadBytes?.(
                normalizer.getRetentionMetrics().estimatedActiveBytes + pendingOutputBatch.length * 2
            );
        };
        const flushOutputBatch = () => {
            if (!pendingOutputBatch) {
                return;
            }
            const chunk = pendingOutputBatch;
            pendingOutputBatch = '';
            context.onOutput(chunk);
            reportActiveOverhead();
        };
        const enqueueOutputLine = (rawLine: string) => {
            const safeLine = redactCommandLogText(rawLine).replace(/(?<!\r)\n/g, '\r\n');
            if (!safeLine) {
                return;
            }
            pendingOutputBatch += safeLine;
            if (pendingOutputBatch.length >= MAX_OUTPUT_BATCH_CHARS) {
                flushOutputBatch();
            }
        };
        const forwardEvents = (events: readonly NormalizedExecutionEvent[]) => {
            if (events.length === 0) {
                return;
            }
            for (const ev of events) {
                if (ev.type !== 'run_metadata_updated' && ev.type !== 'output_appended') {
                    emittedMeaningfulEvents++;
                }
            }
            if (context.onEventBatch) {
                context.onEventBatch(events);
            } else {
                for (const ev of events) {
                    context.onEvent(ev);
                }
            }
            reportActiveOverhead();
        };

        // Incremental serialized, bounded reader for dedicated NDJSON channel so final drain
        // always waits for any in-flight poll tick and untrusted oversized output cannot OOM.
        let readOffset = 0;
        let channelOverflowed = false;
        let drainQueue: Promise<void> = Promise.resolve();
        const drainEventsChannel = (isFinalDrain: boolean = false): Promise<void> => {
            drainQueue = drainQueue.then(async () => {
                if (channelOverflowed) {
                    return;
                }
                try {
                    const stat = await fs.promises.lstat(runTempEvents.filePath).catch(() => undefined);
                    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size <= readOffset) {
                        return;
                    }
                    const fh = await fs.promises.open(runTempEvents.filePath, 'r');
                    try {
                        let bytesReadThisCall = 0;
                        while (readOffset < stat.size) {
                            const remainingBudget = MAX_TOTAL_CHANNEL_BYTES - readOffset;
                            if (remainingBudget <= 0) {
                                channelOverflowed = true;
                                context.onDiagnostic?.({
                                    kind: 'truncated_stream',
                                    message: `pytest-bdd event channel exceeded ${MAX_TOTAL_CHANNEL_BYTES}-byte safety limit and was truncated.`,
                                    priority: 'stream'
                                });
                                break;
                            }
                            if (!isFinalDrain && bytesReadThisCall >= MAX_POLL_BYTES_PER_TICK) {
                                break;
                            }
                            const tickCap = isFinalDrain
                                ? MAX_CHANNEL_READ_CHUNK_BYTES
                                : Math.min(MAX_CHANNEL_READ_CHUNK_BYTES, MAX_POLL_BYTES_PER_TICK - bytesReadThisCall);
                            const bytesToRead = Math.min(
                                stat.size - readOffset,
                                tickCap,
                                remainingBudget
                            );
                            if (bytesToRead <= 0) {
                                break;
                            }
                            const buf = Buffer.alloc(bytesToRead);
                            const { bytesRead } = await fh.read(buf, 0, bytesToRead, readOffset);
                            if (bytesRead <= 0) {
                                break;
                            }
                            readOffset += bytesRead;
                            bytesReadThisCall += bytesRead;
                            const chunk = buf.subarray(0, bytesRead).toString('utf8');
                            forwardEvents(normalizer.feedChunk(chunk));
                        }
                    } finally {
                        await fh.close();
                    }
                } catch {
                    // Ignore transient read errors while channel file is being created/flushed
                }
            }, () => undefined);
            return drainQueue;
        };

        const pollTimer = setInterval(() => {
            flushOutputBatch();
            void drainEventsChannel(false);
        }, EVENT_CHANNEL_POLL_MS);

        let stderrBuf = '';
        let lastProcessDiagnostic: ProcessFailureDiagnostic | undefined;

        try {
            const proc = await runManagedPythonProcess({
                executable: invocation.executable,
                args: invocation.args,
                cwd: safeCwd,
                env: {
                    PYTHONDONTWRITEBYTECODE: '1',
                    PYTHONPATH: pythonPath,
                    [PYTEST_EVENTS_CHANNEL_ENV]: runTempEvents.filePath,
                    [PYTEST_CHANNEL_NONCE_ENV]: channelNonce
                },
                envPolicy: { disableBreakpoint: true },
                frameworkLabel: PYTEST_BDD_DISPLAY_NAME,
                source: interpreter.source,
                token: context.token,
                reservation: activeReservation,
                ownsReservation: false,
                timeoutMs: this.options.timeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS,
                onStdoutLine: line => {
                    enqueueOutputLine(line);
                },
                onStderrLine: line => {
                    if (stderrBuf.length < 8000) {
                        stderrBuf += line;
                    }
                    enqueueOutputLine(line);
                },
                onDiagnostic: diag => {
                    lastProcessDiagnostic = diag;
                    context.onDiagnostic?.({
                        kind: diag.kind,
                        code: diag.code,
                        message: diag.message,
                        priority: 'startup'
                    });
                },
                spawnFn: this.options.spawnFn,
                platform: this.options.platform
            });

            clearInterval(pollTimer);
            flushOutputBatch();
            // Final full drain of dedicated NDJSON channel before cleanup
            await drainEventsChannel(true);

            const finalized = normalizer.finalizeSession({
                exitCode: proc.exitCode,
                wasCancelled: proc.cancelled,
                wasInterrupted: proc.timedOut,
                ...(lastProcessDiagnostic
                    ? { processError: { message: lastProcessDiagnostic.message, isHookOrProcessError: true } }
                    : {})
            });
            forwardEvents(finalized.events);

            if (!finalized.summary.channelNonceValid) {
                context.onDiagnostic?.({
                    kind: 'malformed_event',
                    message: 'pytest-bdd event channel nonce verification failed; untrusted session metadata may have been tampered with.',
                    priority: 'stream'
                });
            }

            const unsupportedSchemaDiag = finalized.summary.streamDiagnostics.find(
                d => d.code === 'unsupported_schema'
            );
            if (unsupportedSchemaDiag) {
                context.onDiagnostic?.({
                    kind: 'malformed_event',
                    message: `Incompatible pytest-bdd event protocol version: ${unsupportedSchemaDiag.message}`,
                    priority: 'stream'
                });
            }

            if (finalized.summary.malformedEventCount > 0) {
                context.onDiagnostic?.({
                    kind: 'malformed_event',
                    message: `${finalized.summary.malformedEventCount} malformed/truncated event line(s) encountered on pytest-bdd channel.`,
                    priority: 'stream'
                });
            }

            if (finalized.summary.runtimeUnsupportedModes.length > 0) {
                const modesList = finalized.summary.runtimeUnsupportedModes
                    .map(m => `${m.plugin} (${m.option})`)
                    .join('; ');
                const msg =
                    `Unsupported runtime pytest execution mode detected during session (${modesList}). ` +
                    'Serial execution is required for reliable pytest-bdd results; remove parallel/retry plugin activation from conftest.py or project configuration.';
                context.onDiagnostic?.({
                    kind: 'unsupported_execution_mode',
                    message: msg,
                    priority: 'runner_environment'
                });
                return {
                    exitCode: proc.exitCode,
                    executionEventsEmitted: emittedMeaningfulEvents,
                    classifiedFailureMessage: msg
                };
            }

            if (proc.cancelled) {
                return {
                    exitCode: null,
                    executionEventsEmitted: emittedMeaningfulEvents
                };
            }

            if (proc.timedOut) {
                return {
                    exitCode: null,
                    executionEventsEmitted: emittedMeaningfulEvents,
                    classifiedFailureMessage:
                        lastProcessDiagnostic?.message || 'pytest-bdd execution timed out and was terminated.'
                };
            }

            if (!proc.spawned || proc.exitCode === null) {
                return {
                    exitCode: null,
                    executionEventsEmitted: emittedMeaningfulEvents,
                    classifiedFailureMessage:
                        lastProcessDiagnostic?.message || 'Failed to launch Python for pytest-bdd execution.'
                };
            }

            if (/No module named ['"]?pytest['"]?/i.test(stderrBuf)) {
                const msg = `Selected Python interpreter (${interpreter.executable}) does not have 'pytest' installed.`;
                context.onDiagnostic?.({ kind: 'missing_pytest', message: msg, priority: 'runner_environment' });
                return {
                    exitCode: proc.exitCode,
                    executionEventsEmitted: emittedMeaningfulEvents,
                    classifiedFailureMessage: msg
                };
            }

            if (/No module named ['"]?vscode_pytest_bdd_reporter['"]?/i.test(stderrBuf)) {
                const msg = `pytest could not import bundled '${PYTEST_REPORTER_PLUGIN_MODULE}' reporting plugin.`;
                context.onDiagnostic?.({ kind: 'missing_plugin', message: msg, priority: 'runner_environment' });
                return {
                    exitCode: proc.exitCode,
                    executionEventsEmitted: emittedMeaningfulEvents,
                    classifiedFailureMessage: msg
                };
            }

            const runOutcome = finalized.summary.runOutcome;
            const requestedCount = context.targetNodeIds?.length ?? 0;

            if (
                proc.exitCode === PYTEST_EXIT_CODE.USAGE_ERROR &&
                /ERROR:\s*(?:not found|file or directory not found):/i.test(stderrBuf)
            ) {
                const msg =
                    'One or more selected pytest-bdd nodeids no longer exist (stale collection). ' +
                    'Refresh Testing Explorer to recollect exact nodeids; refusing to broaden scope.';
                context.onDiagnostic?.({ kind: 'stale_nodeid', message: msg, priority: 'runner_environment' });
                return {
                    exitCode: proc.exitCode,
                    executionEventsEmitted: emittedMeaningfulEvents,
                    classifiedFailureMessage: msg
                };
            }

            if (proc.exitCode === PYTEST_EXIT_CODE.NO_TESTS_COLLECTED) {
                if (userFilterInspection.activeFilters.length > 0) {
                    const msg = buildPytestFilterConflictMessage({
                        activeFilters: userFilterInspection.activeFilters,
                        requestedNodeCount: requestedCount,
                        deselectedBddCount: finalized.summary.deselectedBddCount,
                        executedBddCount: finalized.summary.bddCaseCount
                    });
                    context.onDiagnostic?.({ kind: 'filter_conflict', message: msg, priority: 'runner_environment' });
                    return {
                        exitCode: proc.exitCode,
                        executionEventsEmitted: emittedMeaningfulEvents,
                        classifiedFailureMessage: msg
                    };
                }
                return {
                    exitCode: proc.exitCode,
                    executionEventsEmitted: emittedMeaningfulEvents,
                    classifiedFailureMessage: runOutcome.summaryMessage
                };
            }

            if (
                userFilterInspection.activeFilters.length > 0 &&
                finalized.summary.deselectedBddCount > 0
            ) {
                const msg = buildPytestFilterConflictMessage({
                    activeFilters: userFilterInspection.activeFilters,
                    requestedNodeCount: requestedCount,
                    deselectedBddCount: finalized.summary.deselectedBddCount,
                    executedBddCount: finalized.summary.bddCaseCount
                });
                context.onDiagnostic?.({ kind: 'filter_conflict', message: msg, priority: 'runner_environment' });
            }

            if (runOutcome.missingEvents && proc.exitCode === PYTEST_EXIT_CODE.OK) {
                const msg =
                    runOutcome.summaryMessage ||
                    'pytest exited with code 0 without completing all expected scenario events.';
                context.onDiagnostic?.({
                    kind: 'missing_events',
                    message: msg,
                    priority: 'stream'
                });
                return {
                    exitCode: proc.exitCode,
                    executionEventsEmitted: emittedMeaningfulEvents,
                    missingEventsMessage: msg
                };
            }

            if (
                proc.exitCode !== PYTEST_EXIT_CODE.OK &&
                proc.exitCode !== PYTEST_EXIT_CODE.TESTS_FAILED
            ) {
                const detailMessage = runOutcome.processError?.message
                    ? `${runOutcome.summaryMessage}: ${runOutcome.processError.message}`
                    : runOutcome.summaryMessage;
                return {
                    exitCode: proc.exitCode,
                    executionEventsEmitted: emittedMeaningfulEvents,
                    classifiedFailureMessage:
                        detailMessage ||
                        redactCommandLogText(stderrBuf.trim().slice(0, 600)) ||
                        `pytest exited abnormally with code ${proc.exitCode}.`
                };
            }

            return {
                exitCode: proc.exitCode,
                executionEventsEmitted: emittedMeaningfulEvents
            };
        } finally {
            clearInterval(pollTimer);
            flushOutputBatch();
            normalizer.dispose();
            context.onActiveOverheadBytes?.(0);
            await runTempEvents.cleanup().catch(() => {
                // Best-effort cleanup of temp events channel
            });
        }
        } finally {
            ownedReservation?.release();
            if (tempEvents) {
                await tempEvents.cleanup().catch(() => {
                    // Best-effort cleanup if setup failed before inner try
                });
            }
        }
    }

    /**
     * Launches a VS Code Python debug session (`debugpy` / `python`) running
     * `python -m pytest` strictly against exact collected BDD `nodeid`s.
     *
     * Keeps the debug lifecycle strictly distinct from `runTarget` (uses a
     * `'debug'` reservation slot, VS Code debug session lifecycle events, and
     * `stopDebugging` on cancellation) while preserving historical runs cleanly
     * whenever prerequisites or target mappings are unavailable.
     */
    public async debugTarget(context: ExecutionRunContext): Promise<ExecutionTargetResult> {
        const trusted =
            this.options.isWorkspaceTrustedOverride !== undefined
                ? this.options.isWorkspaceTrustedOverride
                : isWorkspaceTrusted();
        if (!trusted) {
            const msg = 'pytest-bdd debugging is disabled in untrusted workspaces.';
            context.onDiagnostic?.({ kind: 'untrusted', message: msg, priority: 'startup' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }

        if (context.token.isCancellationRequested) {
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true
            };
        }

        const effectiveRootUri = context.projectRootUri ?? context.workspaceFolder?.uri ?? context.targetUri;
        if (isVirtualWorkspaceUri(effectiveRootUri)) {
            const msg = 'pytest-bdd debugging requires a local or remote filesystem workspace.';
            context.onDiagnostic?.({ kind: 'virtual_workspace', message: msg, priority: 'startup' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }

        const debugPrereq = checkPythonDebugPrerequisites(this.options);
        if (!debugPrereq.available) {
            const msg =
                debugPrereq.reason ||
                'Debugging pytest-bdd requires the Python Debugger extension (ms-python.debugpy or ms-python.python).';
            context.onDiagnostic?.({ kind: 'missing_debugger', message: msg, priority: 'runner_environment' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }

        const reporterPath = resolveBundledPytestReporterPath(this.options.extensionPath);
        if (!reporterPath) {
            const msg = `Bundled pytest-bdd reporting plugin '${PYTEST_REPORTER_PLUGIN_MODULE}.py' could not be found.`;
            context.onDiagnostic?.({ kind: 'missing_plugin', message: msg, priority: 'startup' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }
        const reporterAssetsDir = path.dirname(reporterPath);

        const effectiveConfig =
            typeof context.configService?.getEffectivePytestConfig === 'function'
                ? context.configService.getEffectivePytestConfig(context.targetUri)
                : undefined;

        const cwd =
            (context.projectRootUri?.scheme === 'file' ? context.projectRootUri.fsPath : undefined) ||
            effectiveConfig?.resolvedRootDir ||
            context.workspaceFolder?.uri.fsPath ||
            (context.targetUri.scheme === 'file' ? path.dirname(context.targetUri.fsPath) : undefined);

        if (!cwd) {
            const msg = 'Unable to determine a project working directory for pytest-bdd debugging.';
            context.onDiagnostic?.({ kind: 'invalid_cwd', message: msg, priority: 'startup' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }

        const isLocalHost = effectiveRootUri.scheme === 'file';
        const boundaryRootPath =
            context.workspaceFolder?.uri.scheme === 'file'
                ? context.workspaceFolder.uri.fsPath
                : undefined;
        const cwdCheck = validateExecutionDirectory(cwd, {
            workspaceRootPath: boundaryRootPath,
            skipFsChecks: !isLocalHost
        });
        if (!cwdCheck.ok) {
            context.onDiagnostic?.({ kind: 'invalid_cwd', message: cwdCheck.message, priority: 'startup' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: cwdCheck.message
            };
        }
        const safeCwd = cwdCheck.resolvedCwd;

        if (isLocalHost) {
            const shadowCheck = detectWorkspacePluginShadowing(safeCwd, PYTEST_REPORTER_PLUGIN_MODULE);
            if (shadowCheck.shadowed) {
                context.onDiagnostic?.({ kind: 'plugin_shadowed', message: shadowCheck.message, priority: 'startup' });
                return {
                    exitCode: null,
                    executionEventsEmitted: 0,
                    abortedBeforeStart: true,
                    classifiedFailureMessage: shadowCheck.message
                };
            }
            if (effectiveConfig?.resolvedConfigFile) {
                const cfgCheck = validateWorkspaceScopedFilePath(
                    effectiveConfig.resolvedConfigFile,
                    boundaryRootPath ?? safeCwd,
                    'pytest configuration file'
                );
                if (!cfgCheck.ok) {
                    context.onDiagnostic?.({ kind: 'invalid_arguments', message: cfgCheck.message, priority: 'startup' });
                    return {
                        exitCode: null,
                        executionEventsEmitted: 0,
                        abortedBeforeStart: true,
                        classifiedFailureMessage: cfgCheck.message
                    };
                }
            }
        }

        const effectiveExtraArgs = context.additionalArgs ?? effectiveConfig?.additionalArguments;
        const debugModeEval = evaluatePytestExecutionMode({
            operation: 'debug',
            cwd: safeCwd,
            configFile: effectiveConfig?.resolvedConfigFile,
            additionalArguments: effectiveExtraArgs,
            env: process.env
        });
        if (!debugModeEval.supported) {
            const msg = `${debugModeEval.summaryMessage} ${debugModeEval.guidance ?? ''}`.trim();
            context.onDiagnostic?.({
                kind: 'unsupported_execution_mode',
                message: msg,
                priority: 'startup'
            });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }

        // Synchronously reserve a distinct 'debug' execution slot BEFORE any async interpreter
        // lookup or temp-file creation so concurrent debug requests cannot race past reservation.
        const debugReservation = tryReserveExecution(
            context.targetUri,
            context.targetLine,
            'debug',
            context.workspaceFolder
        );
        if (!debugReservation) {
            const msg = 'This test is already running or being debugged.';
            context.onDiagnostic?.({ kind: 'already_running', message: msg, priority: 'startup' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }

        let delegatedToPromise = false;
        let tempEvents: ManagedTempResource | undefined;
        try {
        if (!this.options.explicitInterpreter && effectiveConfig?.invalidPythonInterpreterReason) {
            const msg = effectiveConfig.invalidPythonInterpreterReason;
            context.onDiagnostic?.({
                kind: 'invalid_interpreter',
                message: msg,
                priority: 'startup'
            });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }
        const explicitExe = this.options.explicitInterpreter ?? effectiveConfig?.pythonInterpreter;
        let interpreter: PythonInterpreterResolution | undefined;
        try {
            interpreter = await resolvePythonInterpreter(context.targetUri, {
                workspaceFolder: context.workspaceFolder,
                explicitExecutable: explicitExe,
                explicitPrefixArgs: this.options.explicitPrefixArgs,
                allowPathFallback: this.options.allowPathFallback ?? true,
                platform: this.options.platform
            });
        } catch (err) {
            const msg = redactCommandLogText(err instanceof Error ? err.message : String(err));
            context.onDiagnostic?.({
                kind: err instanceof InvalidExecutionExecutableError ? 'invalid_interpreter' : 'interpreter_not_found',
                message: msg,
                priority: 'startup'
            });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }

        if (!interpreter) {
            const msg = 'No Python interpreter could be resolved for pytest-bdd debugging.';
            context.onDiagnostic?.({ kind: 'interpreter_not_found', message: msg, priority: 'startup' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }

        if (interpreter.prefixArgs.length > 0) {
            const msg =
                `Debugging pytest-bdd requires a direct Python interpreter executable path, but "${interpreter.executable} ${interpreter.prefixArgs.join(' ')}" is a wrapper command. ` +
                'Configure "gherkinPowerTools.pytest.pythonInterpreter" to the virtual environment Python binary.';
            context.onDiagnostic?.({ kind: 'invalid_interpreter', message: msg, priority: 'startup' });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: msg
            };
        }

        if (context.token.isCancellationRequested) {
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true
            };
        }

        tempEvents = await createManagedTempFile('gpt-pytest-debug-events-', '.ndjson');
        const activeTempEvents = tempEvents;
        const debugSessionId = crypto.randomBytes(6).toString('hex');
        const debugChannelNonce = crypto.randomBytes(12).toString('hex');
        const debugTargetLabel =
            context.targetLine !== undefined
                ? `${path.basename(context.targetUri.path || context.targetUri.fsPath)}:${context.targetLine}`
                : path.basename(context.targetUri.path || context.targetUri.fsPath) || undefined;
        const debugConfigRes = buildPytestDebugConfiguration({
            nodeIds: context.targetNodeIds ?? [],
            cwd: safeCwd,
            pythonExecutable: interpreter.executable,
            reporterAssetsDir,
            eventsFilePath: activeTempEvents.filePath,
            debugSessionId,
            channelNonce: debugChannelNonce,
            configFile: effectiveConfig?.resolvedConfigFile,
            additionalArguments: effectiveExtraArgs,
            debuggerType: debugPrereq.debuggerType,
            targetLabel: debugTargetLabel
        });

        if (!debugConfigRes.ok) {
            context.onDiagnostic?.({
                kind: 'invalid_arguments',
                message: debugConfigRes.error,
                priority: 'startup'
            });
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                classifiedFailureMessage: debugConfigRes.error
            };
        }

        const debugConfig = debugConfigRes.config;
        const expectedScope = context.workspaceFolder?.uri
            ? ResourceIdentity.getCanonicalUriString(context.workspaceFolder.uri)
            : undefined;
        const matchesSession = (session: vscode.DebugSession): boolean => {
            const sessionToken =
                session.configuration?.__gherkinPowerToolsSessionId ??
                session.configuration?.env?.GHERKIN_PT_DEBUG_SESSION_ID;
            if (typeof sessionToken === 'string' && sessionToken.length > 0) {
                return sessionToken === debugSessionId;
            }
            if (expectedScope && session.workspaceFolder?.uri) {
                if (ResourceIdentity.getCanonicalUriString(session.workspaceFolder.uri) !== expectedScope) {
                    return false;
                }
            }
            return (
                session.name === debugConfig.name &&
                session.configuration?.module === 'pytest'
            );
        };

        const normalizer = new PytestBddEventNormalizer({
            runId: context.runId,
            expectedCaseCount: context.targetNodeIds?.length ?? 0,
            ...(this.options.debugHarness ? {} : { expectedChannelNonce: debugChannelNonce }),
            resolveNodeId: nodeid => {
                const exact = context.resolveNodeId?.(nodeid);
                if (!exact) {
                    return undefined;
                }
                return {
                    scenarioId: exact.id,
                    testItemId: exact.testItemId,
                    featureId: exact.featureId,
                    featureName: exact.featureName,
                    featureUri: exact.featureUri,
                    ruleName: exact.ruleName,
                    outlineScenarioId: exact.scenarioId,
                    scenarioName: exact.scenarioName,
                    line: exact.line,
                    isOutlineExample: exact.isOutlineExample,
                    exampleId: exact.exampleId,
                    exampleGroup: exact.exampleGroup,
                    exampleGroupIndex: exact.exampleGroupIndex,
                    exampleGroupLine: exact.exampleGroupLine,
                    exampleRowIndex: exact.exampleRowIndex,
                    exampleLabel: exact.exampleLabel,
                    exampleRowValues: exact.exampleRowValues,
                    exampleColumns: exact.exampleColumns,
                    exampleValues: exact.exampleValues,
                    tags: exact.tags,
                    runtimeNodeId: exact.runtimeNodeId ?? nodeid,
                    customParameterId: exact.customParameterId,
                    bindingName: exact.bindingName
                };
            }
        });

        let emittedMeaningfulEvents = 0;
        const forwardEvents = (events: readonly NormalizedExecutionEvent[]) => {
            if (events.length === 0) {
                return;
            }
            for (const ev of events) {
                if (ev.type !== 'run_metadata_updated' && ev.type !== 'output_appended') {
                    emittedMeaningfulEvents++;
                }
            }
            if (context.onEventBatch) {
                context.onEventBatch(events);
            } else {
                for (const ev of events) {
                    context.onEvent(ev);
                }
            }
            context.onActiveOverheadBytes?.(normalizer.getRetentionMetrics().estimatedActiveBytes);
        };

        let readOffset = 0;
        let debugChannelOverflowed = false;
        let drainQueue: Promise<void> = Promise.resolve();
        const drainEventsChannel = (isFinalDrain: boolean = false): Promise<void> => {
            drainQueue = drainQueue.then(async () => {
                if (debugChannelOverflowed) {
                    return;
                }
                try {
                    const stat = await fs.promises.lstat(activeTempEvents.filePath).catch(() => undefined);
                    if (!stat || stat.isSymbolicLink() || !stat.isFile() || stat.size <= readOffset) {
                        return;
                    }
                    const fh = await fs.promises.open(activeTempEvents.filePath, 'r');
                    try {
                        let bytesReadThisCall = 0;
                        while (readOffset < stat.size) {
                            const remainingBudget = MAX_TOTAL_CHANNEL_BYTES - readOffset;
                            if (remainingBudget <= 0) {
                                debugChannelOverflowed = true;
                                context.onDiagnostic?.({
                                    kind: 'truncated_stream',
                                    message: `pytest-bdd debug event channel exceeded ${MAX_TOTAL_CHANNEL_BYTES}-byte safety limit and was truncated.`,
                                    priority: 'stream'
                                });
                                break;
                            }
                            if (!isFinalDrain && bytesReadThisCall >= MAX_POLL_BYTES_PER_TICK) {
                                break;
                            }
                            const tickCap = isFinalDrain
                                ? MAX_CHANNEL_READ_CHUNK_BYTES
                                : Math.min(MAX_CHANNEL_READ_CHUNK_BYTES, MAX_POLL_BYTES_PER_TICK - bytesReadThisCall);
                            const bytesToRead = Math.min(
                                stat.size - readOffset,
                                tickCap,
                                remainingBudget
                            );
                            if (bytesToRead <= 0) {
                                break;
                            }
                            const buf = Buffer.alloc(bytesToRead);
                            const { bytesRead } = await fh.read(buf, 0, bytesToRead, readOffset);
                            if (bytesRead <= 0) {
                                break;
                            }
                            readOffset += bytesRead;
                            bytesReadThisCall += bytesRead;
                            const chunk = buf.subarray(0, bytesRead).toString('utf8');
                            forwardEvents(normalizer.feedChunk(chunk));
                        }
                    } finally {
                        await fh.close();
                    }
                } catch {
                    // Ignore transient read errors while debugpy starts pytest
                }
            }, () => undefined);
            return drainQueue;
        };

        const harness: PytestDebugSessionHarness = this.options.debugHarness ?? {
            startDebugging: (folder, cfg) => vscode.debug.startDebugging(folder, cfg),
            stopDebugging: session => vscode.debug.stopDebugging(session),
            onDidStartDebugSession: listener => vscode.debug.onDidStartDebugSession(listener),
            onDidTerminateDebugSession: listener => vscode.debug.onDidTerminateDebugSession(listener)
        };

        delegatedToPromise = true;
        return await new Promise<ExecutionTargetResult>(async resolve => {
            let activeSession: vscode.DebugSession | undefined;
            let didStart = false;
            let wasCancelled = false;
            let settled = false;
            let cleanupPromise: Promise<void> | undefined;
            let pollTimer: ReturnType<typeof setInterval> | undefined;
            let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
            let startDisposable: vscode.Disposable | undefined;
            let terminateDisposable: vscode.Disposable | undefined;
            let cancelDisposable: vscode.Disposable | undefined;

            const finalizeAndResolve = (
                flushEvents: boolean,
                abortedBeforeStart: boolean,
                classifiedFailureMessage?: string
            ) => {
                if (cleanupPromise) {
                    return;
                }
                cleanupPromise = (async () => {
                    if (pollTimer) {
                        clearInterval(pollTimer);
                        pollTimer = undefined;
                    }
                    if (fallbackTimer) {
                        clearTimeout(fallbackTimer);
                        fallbackTimer = undefined;
                    }
                    startDisposable?.dispose();
                    terminateDisposable?.dispose();
                    cancelDisposable?.dispose();

                    // If cancelled while startDebugging was still in-flight before onDidStartDebugSession
                    // fired, keep a short late-start listener so the just-started session is stopped cleanly.
                    if (wasCancelled && !activeSession && !abortedBeforeStart) {
                        let lateStartTimer: ReturnType<typeof setTimeout> | undefined;
                        const lateStartSub = harness.onDidStartDebugSession(session => {
                            if (matchesSession(session)) {
                                if (lateStartTimer) {
                                    clearTimeout(lateStartTimer);
                                }
                                lateStartSub.dispose();
                                void harness.stopDebugging(session);
                            }
                        });
                        lateStartTimer = setTimeout(() => {
                            lateStartSub.dispose();
                        }, 5000);
                    }

                    let resolvedExitCode: number | null = abortedBeforeStart || wasCancelled ? null : 0;
                    let resolvedFailureMessage = classifiedFailureMessage;

                    if (flushEvents) {
                        await drainEventsChannel(true);
                        const finalized = normalizer.finalizeSession({
                            exitCode: null,
                            wasCancelled
                        });
                        forwardEvents(finalized.events);

                        if (!finalized.summary.channelNonceValid) {
                            context.onDiagnostic?.({
                                kind: 'malformed_event',
                                message: 'pytest-bdd debug event channel nonce verification failed.',
                                priority: 'stream'
                            });
                        }

                        if (finalized.summary.malformedEventCount > 0) {
                            context.onDiagnostic?.({
                                kind: 'malformed_event',
                                message: `${finalized.summary.malformedEventCount} malformed/truncated event line(s) encountered on pytest-bdd debug channel.`,
                                priority: 'stream'
                            });
                        }

                        if (finalized.summary.runtimeUnsupportedModes.length > 0) {
                            const modesList = finalized.summary.runtimeUnsupportedModes
                                .map(m => `${m.plugin} (${m.option})`)
                                .join('; ');
                            const msg =
                                `Unsupported runtime pytest execution mode detected during debug session (${modesList}). ` +
                                'Serial execution is required for deterministic pytest-bdd debugging.';
                            context.onDiagnostic?.({
                                kind: 'unsupported_execution_mode',
                                message: msg,
                                priority: 'runner_environment'
                            });
                            resolvedFailureMessage = msg;
                            resolvedExitCode = finalized.summary.sessionExitStatus ?? 2;
                        } else if (
                            !abortedBeforeStart &&
                            !wasCancelled &&
                            finalized.summary.sessionExitStatus !== undefined &&
                            finalized.summary.sessionExitStatus !== PYTEST_EXIT_CODE.OK &&
                            finalized.summary.sessionExitStatus !== PYTEST_EXIT_CODE.TESTS_FAILED
                        ) {
                            resolvedExitCode = finalized.summary.sessionExitStatus;
                            resolvedFailureMessage =
                                resolvedFailureMessage || finalized.summary.runOutcome.summaryMessage;
                        } else if (
                            !abortedBeforeStart &&
                            !wasCancelled &&
                            finalized.summary.sessionExitStatus === undefined &&
                            (finalized.summary.runOutcome.missingEvents || emittedMeaningfulEvents === 0)
                        ) {
                            resolvedExitCode = 1;
                            resolvedFailureMessage =
                                resolvedFailureMessage ||
                                finalized.summary.runOutcome.summaryMessage ||
                                'pytest-bdd debug session terminated before reporting execution completion.';
                            context.onDiagnostic?.({
                                kind: 'missing_events',
                                message: resolvedFailureMessage,
                                priority: 'stream'
                            });
                        }
                    } else {
                        // Await any in-flight poll tick before disposing normalizer or deleting temp channel
                        await drainQueue.catch(() => undefined);
                    }

                    normalizer.dispose();
                    context.onActiveOverheadBytes?.(0);
                    debugReservation.release();
                    await activeTempEvents.cleanup().catch(() => {});

                    if (!settled) {
                        settled = true;
                        resolve({
                            exitCode: resolvedExitCode,
                            executionEventsEmitted: emittedMeaningfulEvents,
                            ...(abortedBeforeStart ? { abortedBeforeStart: true } : {}),
                            ...(resolvedFailureMessage ? { classifiedFailureMessage: resolvedFailureMessage } : {})
                        });
                    }
                })();
            };

            pollTimer = setInterval(() => {
                void drainEventsChannel(false);
            }, EVENT_CHANNEL_POLL_MS);

            startDisposable = harness.onDidStartDebugSession(session => {
                if (!matchesSession(session)) {
                    return;
                }
                activeSession = session;
                debugReservation.bind(session);
                if (context.token.isCancellationRequested) {
                    wasCancelled = true;
                    void harness.stopDebugging(session);
                    finalizeAndResolve(false, false);
                }
            });

            terminateDisposable = harness.onDidTerminateDebugSession(session => {
                if (activeSession ? session === activeSession : matchesSession(session)) {
                    finalizeAndResolve(!wasCancelled, false);
                }
            });

            cancelDisposable = context.token.onCancellationRequested(() => {
                wasCancelled = true;
                if (activeSession) {
                    void harness.stopDebugging(activeSession);
                }
                finalizeAndResolve(false, !didStart);
            });

            if (context.token.isCancellationRequested) {
                wasCancelled = true;
                finalizeAndResolve(false, true);
                return;
            }

            try {
                const started = await harness.startDebugging(context.workspaceFolder, debugConfig);
                didStart = Boolean(started);
                if (!started) {
                    finalizeAndResolve(false, true, 'Python debug session could not be started for pytest-bdd.');
                    return;
                }
                if (context.token.isCancellationRequested) {
                    wasCancelled = true;
                    if (activeSession) {
                        void harness.stopDebugging(activeSession);
                    }
                    finalizeAndResolve(false, false);
                    return;
                }
            } catch (err) {
                const msg = redactCommandLogText(err instanceof Error ? err.message : String(err));
                context.onDiagnostic?.({ kind: 'debug_launch_error', message: msg, priority: 'startup' });
                finalizeAndResolve(false, true, `Failed to start pytest-bdd debug session: ${msg}`);
                return;
            }

            fallbackTimer = setTimeout(() => {
                finalizeAndResolve(true, false);
            }, this.options.debugFallbackTimeoutMs ?? DEFAULT_DEBUG_FALLBACK_TIMEOUT_MS);
        });
        } finally {
            if (!delegatedToPromise) {
                debugReservation.release();
                if (tempEvents) {
                    await tempEvents.cleanup().catch(() => {});
                }
            }
        }
    }
}

export function createPytestBddExecutionAdapter(
    options?: PytestBddExecutionAdapterOptions
): PytestBddExecutionAdapter {
    return new PytestBddExecutionAdapter(options);
}
