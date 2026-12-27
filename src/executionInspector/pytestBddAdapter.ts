import * as cp from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
    InvalidExecutionExecutableError,
    ProcessFailureDiagnostic,
    PythonInterpreterResolution,
    buildPythonModuleInvocation,
    createManagedTempFile,
    redactCommandLogText,
    resolvePythonInterpreter,
    runManagedPythonProcess,
    validateExecutionArgv
} from '../pythonRuntime';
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

/**
 * `pytest-bdd` execution adapter implementing `ExecutionAdapter`.
 *
 * Security & reliability invariants:
 * - Strictly executes ONLY explicit, validated, previously collected BDD pytest
 *   `nodeid`s passed via `context.targetNodeIds` after `--`; NEVER falls back to
 *   a broad `pytest` run or executes ordinary non-BDD pytest tests.
 * - Enforces Workspace Trust (`SEC-001`) and local/remote filesystem host checks
 *   with zero process spawns when blocked.
 * - Reuses `src/pythonRuntime.ts` (`resolvePythonInterpreter`, `buildPythonModuleInvocation`,
 *   `createManagedTempFile`, `runManagedPythonProcess`) with `shell: false`,
 *   cooperative cancellation, process-tree termination, mode-`0o600` temp NDJSON
 *   channel, and guaranteed cleanup on every path (`REL-001`, `REL-004`, `REL-008`, `SEC-005`).
 * - Never mutates user `pyproject.toml`, `pytest.ini`, `setup.cfg`, or workspace settings.
 * - Streams structured NDJSON events incrementally from the dedicated channel
 *   through `PytestBddEventNormalizer` and reconciles final exit status with
 *   `pytestOutcomes.ts` (never fabricating a pass on missing events or errors).
 */

const DEFAULT_EXECUTION_TIMEOUT_MS = 5 * 60 * 1000;
const EVENT_CHANNEL_POLL_MS = 100;

export interface PytestBddExecutionAdapterOptions {
    readonly extensionPath?: string;
    readonly explicitInterpreter?: string;
    readonly explicitPrefixArgs?: readonly string[];
    readonly allowPathFallback?: boolean;
    readonly timeoutMs?: number;
    readonly isWorkspaceTrustedOverride?: boolean;
    readonly spawnFn?: typeof cp.spawn;
    readonly platform?: NodeJS.Platform;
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
        if (/[\0\r\n]/.test(trimmed)) {
            return {
                ok: false,
                error: 'Invalid pytest nodeid containing control characters.'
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
    public readonly capabilities: ExecutionCapabilities = PYTEST_BDD_EXECUTION_CAPABILITIES;
    public readonly errorCodeFenceLanguage = 'python';

    constructor(private readonly options: PytestBddExecutionAdapterOptions = {}) {}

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

        // 3. Strictly validate exact collected nodeids and pytest argv (zero broad fallback)
        const effectiveExtraArgs = context.additionalArgs ?? effectiveConfig?.additionalArguments;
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

        // 4. Resolve Python interpreter (`REL-003` — never auto-installs)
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
        const tempEvents = await createManagedTempFile('gpt-pytest-events-', '.ndjson');
        const invocation = buildPythonModuleInvocation({
            interpreter,
            framework: PYTEST_BDD_FRAMEWORK_ID,
            moduleName: 'pytest',
            projectCwd: cwd,
            moduleArgs: argvResult.args
        });

        const existingPyPath = process.env.PYTHONPATH || '';
        const pythonPath = existingPyPath
            ? `${reporterAssetsDir}${path.delimiter}${existingPyPath}`
            : reporterAssetsDir;

        const normalizer = new PytestBddEventNormalizer({
            runId: context.runId,
            expectedCaseCount: context.targetNodeIds?.length ?? 0,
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
            for (const ev of events) {
                if (ev.type !== 'run_metadata_updated' && ev.type !== 'output_appended') {
                    emittedMeaningfulEvents++;
                }
                context.onEvent(ev);
            }
        };

        // Incremental serialized reader for dedicated NDJSON channel so final drain
        // always waits for any in-flight poll tick and reads completely to EOF.
        let readOffset = 0;
        let drainQueue: Promise<void> = Promise.resolve();
        const drainEventsChannel = (): Promise<void> => {
            drainQueue = drainQueue.then(async () => {
                try {
                    const stat = await fs.promises.stat(tempEvents.filePath).catch(() => undefined);
                    if (!stat || stat.size <= readOffset) {
                        return;
                    }
                    const bytesToRead = stat.size - readOffset;
                    const fh = await fs.promises.open(tempEvents.filePath, 'r');
                    try {
                        const buf = Buffer.alloc(bytesToRead);
                        const { bytesRead } = await fh.read(buf, 0, bytesToRead, readOffset);
                        if (bytesRead > 0) {
                            readOffset += bytesRead;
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
            void drainEventsChannel();
        }, EVENT_CHANNEL_POLL_MS);

        let stderrBuf = '';
        let lastProcessDiagnostic: ProcessFailureDiagnostic | undefined;

        try {
            const proc = await runManagedPythonProcess({
                executable: invocation.executable,
                args: invocation.args,
                cwd,
                env: {
                    PYTHONDONTWRITEBYTECODE: '1',
                    PYTHONPATH: pythonPath,
                    [PYTEST_EVENTS_CHANNEL_ENV]: tempEvents.filePath
                },
                frameworkLabel: PYTEST_BDD_DISPLAY_NAME,
                source: interpreter.source,
                token: context.token,
                reservation: context.reservation,
                ownsReservation: false,
                timeoutMs: this.options.timeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS,
                onStdoutLine: line => {
                    context.onOutput(redactCommandLogText(line).replace(/(?<!\r)\n/g, '\r\n'));
                },
                onStderrLine: line => {
                    if (stderrBuf.length < 8000) {
                        stderrBuf += line;
                    }
                    context.onOutput(redactCommandLogText(line).replace(/(?<!\r)\n/g, '\r\n'));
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
            // Final full drain of dedicated NDJSON channel before cleanup
            await drainEventsChannel();

            const finalized = normalizer.finalizeSession({
                exitCode: proc.exitCode,
                wasCancelled: proc.cancelled,
                wasInterrupted: proc.timedOut,
                ...(lastProcessDiagnostic
                    ? { processError: { message: lastProcessDiagnostic.message, isHookOrProcessError: true } }
                    : {})
            });
            forwardEvents(finalized.events);

            if (finalized.summary.malformedEventCount > 0) {
                context.onDiagnostic?.({
                    kind: 'malformed_event',
                    message: `${finalized.summary.malformedEventCount} malformed/truncated event line(s) encountered on pytest-bdd channel.`,
                    priority: 'stream'
                });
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
                return {
                    exitCode: proc.exitCode,
                    executionEventsEmitted: emittedMeaningfulEvents,
                    missingEventsMessage: runOutcome.summaryMessage
                };
            }

            if (
                proc.exitCode !== PYTEST_EXIT_CODE.OK &&
                proc.exitCode !== PYTEST_EXIT_CODE.TESTS_FAILED
            ) {
                return {
                    exitCode: proc.exitCode,
                    executionEventsEmitted: emittedMeaningfulEvents,
                    classifiedFailureMessage:
                        runOutcome.summaryMessage ||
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
            await tempEvents.cleanup().catch(() => {
                // Best-effort cleanup of temp events channel
            });
        }
    }
}

export function createPytestBddExecutionAdapter(
    options?: PytestBddExecutionAdapterOptions
): PytestBddExecutionAdapter {
    return new PytestBddExecutionAdapter(options);
}
