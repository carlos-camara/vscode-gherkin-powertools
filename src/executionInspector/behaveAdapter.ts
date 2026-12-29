import * as vscode from 'vscode';
import * as path from 'path';
import { ConfigurationService } from '../configuration';
import { resolvePathUnderWorkspaceUri } from '../utils/remoteEnvironment';
import { getUriBaseName } from '../utils/sourceNavigation';
import { getWorkspaceTrustMessage, isWorkspaceTrusted } from '../utils/workspaceTrust';
import { redactCommandLogText } from '../utils/secretRedaction';
import {
    classifyRunnerOutputFailure,
    runBehaveForTestRun
} from '../execution';
import {
    ExecutionAdapter,
    ExecutionRunContext,
    ExecutionScenarioDescriptor,
    ExecutionTargetResult
} from './adapter';
import {
    FrameworkCapabilities,
    ProjectDetectionEvidence,
    ProjectDetectionRequest,
    createDefaultFrameworkCapabilities,
    okResult,
    unknownResult
} from '../frameworks/contracts';
import type { FrameworkAdapter } from '../frameworks/registry';
import {
    ExecutionCapabilities,
    ExecutionError,
    NormalizedExecutionEvent,
    SourceLocationRef,
    TimingProvenance,
    computeObservedElapsedMs,
    createDefaultCapabilities,
    extractExceptionType,
    extractStructuredAssertionDiff,
    isFailureStatus,
    normalizeStatus,
    sanitizeDurationMs
} from './models';

export const BEHAVE_FRAMEWORK_ID = 'Behave';

export const BEHAVE_CAPABILITIES: ExecutionCapabilities = createDefaultCapabilities({
    scenarioStatus: true,
    stepStatus: true,
    stepDurations: true,
    stepTimestamps: true,
    hookDurations: false,
    structuredAssertionDiff: false,
    executionLogs: true,
    stepOutput: false,
    sourceNavigation: true,
    debugging: true,
    outlineExampleGranularity: true
});

export const BEHAVE_FRAMEWORK_CAPABILITIES: FrameworkCapabilities = createDefaultFrameworkCapabilities({
    staticDetection: true,
    staticStepAnalysis: true,
    trustedCollection: false,
    fixtureIntelligence: true,
    stepGeneration: true,
    stepRename: true,
    execution: BEHAVE_CAPABILITIES
});

export interface BehaveRawEvent {
    event: string;
    data?: Record<string, any>;
}

export type BehaveScenarioDescriptor = ExecutionScenarioDescriptor;

/**
 * Stateful, per-run translator that converts raw `VSCodeFormatter` (Behave) NDJSON events
 * into framework-independent `NormalizedExecutionEvent` instances.
 */
export class BehaveEventNormalizer {
    private currentScenarioId: string | undefined;
    private currentFeatureUri: string | undefined;
    private currentFeatureName: string | undefined;
    private stepCounter = 0;
    private activeStepId: string | undefined;
    private activeStepStartTime: number | undefined;
    private activeStepText: string | undefined;
    private activeStepKeyword: string | undefined;
    private activeStepLine: number | undefined;
    private lastCompletedStepId: string | undefined;
    private lastCompletedStepLine: number | undefined;
    private lastCompletedStepText: string | undefined;
    private scenarioStartTime: number | undefined;

    constructor(
        private readonly runId: string,
        private readonly workspaceRoot?: string | vscode.Uri
    ) {}

    public getActiveScenarioId(): string | undefined {
        return this.currentScenarioId;
    }

    /**
     * Clears active scenario and step tracking pointers without emitting events
     * (used after process-level finalization to prevent cross-feature leakage).
     */
    public resetActiveScenario(): void {
        this.currentScenarioId = undefined;
        this.scenarioStartTime = undefined;
        this.stepCounter = 0;
        this.activeStepId = undefined;
        this.activeStepStartTime = undefined;
        this.activeStepText = undefined;
        this.activeStepKeyword = undefined;
        this.activeStepLine = undefined;
        this.lastCompletedStepId = undefined;
        this.lastCompletedStepLine = undefined;
        this.lastCompletedStepText = undefined;
    }

    public normalize(
        raw: BehaveRawEvent,
        resolveScenario: (line: number | undefined, name: string | undefined) => BehaveScenarioDescriptor | undefined,
        now: number = Date.now()
    ): NormalizedExecutionEvent[] {
        if (!raw || typeof raw.event !== 'string') {
            return [];
        }
        const data = raw.data || {};
        const events: NormalizedExecutionEvent[] = [];

        if (raw.event === 'runner_meta') {
            if (typeof data.framework_version === 'string' && data.framework_version.trim().length > 0) {
                events.push({
                    type: 'run_metadata_updated',
                    runId: this.runId,
                    frameworkVersion: data.framework_version.trim()
                });
            }
            return events;
        }

        if (raw.event === 'feature') {
            this.currentFeatureName = typeof data.name === 'string' ? data.name : this.currentFeatureName;
            if (typeof data.filename === 'string' && data.filename.trim()) {
                const resolvedUri = this.toFileUriString(data.filename);
                if (resolvedUri) {
                    this.currentFeatureUri = resolvedUri;
                }
            }
            return events;
        }

        if (raw.event === 'scenario') {
            // If a previous scenario never emitted scenario_result, close it as unknown before starting the next
            if (this.currentScenarioId) {
                const observedElapsed = computeObservedElapsedMs(this.scenarioStartTime, now);
                events.push({
                    type: 'scenario_finished',
                    runId: this.runId,
                    scenarioId: this.currentScenarioId,
                    status: 'unknown',
                    durationMs: observedElapsed,
                    timingSource: observedElapsed !== undefined ? 'observed' : 'unavailable',
                    endTime: now
                });
            }

            const line = typeof data.line === 'number' ? data.line : undefined;
            const name = typeof data.name === 'string' ? data.name : undefined;
            const resolved = resolveScenario(line, name);

            this.stepCounter = 0;
            this.activeStepId = undefined;
            this.activeStepStartTime = undefined;
            this.activeStepText = undefined;
            this.activeStepKeyword = undefined;
            this.activeStepLine = undefined;
            this.lastCompletedStepId = undefined;
            this.lastCompletedStepLine = undefined;
            this.lastCompletedStepText = undefined;
            this.scenarioStartTime = now;

            const featureUri = resolved?.featureUri
                || (typeof data.filename === 'string' ? this.toFileUriString(data.filename) : undefined)
                || this.currentFeatureUri;
            if (featureUri) {
                this.currentFeatureUri = featureUri;
            }
            const scenarioId = resolved?.id || `${featureUri || 'feature'}#scenario:${line ?? name ?? 'unknown'}`;
            this.currentScenarioId = scenarioId;

            events.push({
                type: 'scenario_started',
                runId: this.runId,
                scenarioId,
                outlineScenarioId: resolved?.scenarioId,
                testItemId: resolved?.testItemId,
                featureId: resolved?.featureId || featureUri || 'unknown-feature',
                featureName: (resolved?.featureName || this.currentFeatureName || '').trim() || 'Unknown Feature',
                featureUri,
                ruleName: resolved?.ruleName,
                scenarioName: (resolved?.scenarioName || name || '').trim() || 'Unknown Scenario',
                exampleId: resolved?.exampleId,
                exampleGroup: resolved?.exampleGroup,
                exampleGroupIndex: resolved?.exampleGroupIndex,
                exampleGroupLine: resolved?.exampleGroupLine,
                exampleRowIndex: resolved?.exampleRowIndex,
                exampleLabel: resolved?.exampleLabel,
                exampleRowValues: resolved?.exampleRowValues,
                exampleColumns: resolved?.exampleColumns,
                exampleValues: resolved?.exampleValues,
                isOutlineExample: Boolean(resolved?.isOutlineExample),
                tags: resolved?.tags,
                line: resolved?.line ?? line,
                executionIdentity: resolved?.executionIdentity,
                timestamp: now
            });
            return events;
        }

        if (raw.event === 'step_start') {
            if (!this.currentScenarioId) {
                return events;
            }
            const stepIndex = this.stepCounter;
            const stepLine = typeof data.line === 'number' ? data.line : undefined;
            const stepText = typeof data.name === 'string' ? data.name : '';
            const keyword = typeof data.keyword === 'string' && data.keyword.trim() ? data.keyword.trim() : undefined;
            const stepId = `${this.currentScenarioId}#step:${stepIndex}:${stepLine ?? 'na'}`;

            this.activeStepId = stepId;
            this.activeStepStartTime = now;
            this.activeStepText = stepText;
            this.activeStepKeyword = keyword;
            this.activeStepLine = stepLine;

            const rawOrigin = data.origin;
            const origin = rawOrigin === 'feature_background' || rawOrigin === 'rule_background' || rawOrigin === 'scenario'
                ? rawOrigin
                : undefined;
            const isBackground = typeof data.is_background === 'boolean'
                ? data.is_background
                : (origin !== undefined ? origin !== 'scenario' : undefined);

            events.push({
                type: 'step_started',
                runId: this.runId,
                scenarioId: this.currentScenarioId,
                stepId,
                index: stepIndex,
                keyword,
                text: stepText,
                location: this.buildStepLocation(this.currentFeatureUri, stepLine),
                timestamp: now,
                origin,
                isBackground
            });
            return events;
        }

        if (raw.event === 'step') {
            if (!this.currentScenarioId) {
                return events;
            }
            const stepLine = typeof data.line === 'number' ? data.line : this.activeStepLine;
            const stepText = typeof data.name === 'string' ? data.name : (this.activeStepText || '');
            const keyword = typeof data.keyword === 'string' && data.keyword.trim()
                ? data.keyword.trim()
                : this.activeStepKeyword;
            const status = normalizeStatus(data.status);
            const rawDurationSec = sanitizeDurationMs(data.duration);

            const matchesActive = this.activeStepId !== undefined &&
                (stepLine === undefined || this.activeStepLine === undefined || stepLine === this.activeStepLine);
            const isDuplicateOfLastStep = !matchesActive &&
                this.lastCompletedStepId !== undefined &&
                stepLine !== undefined &&
                stepLine === this.lastCompletedStepLine &&
                stepText === this.lastCompletedStepText;

            const stepIndex = isDuplicateOfLastStep ? Math.max(0, this.stepCounter - 1) : this.stepCounter;
            const stepId = matchesActive && this.activeStepId
                ? this.activeStepId
                : (isDuplicateOfLastStep && this.lastCompletedStepId
                    ? this.lastCompletedStepId
                    : `${this.currentScenarioId}#step:${stepIndex}:${stepLine ?? 'na'}`);
            const startTime = matchesActive ? this.activeStepStartTime : undefined;
            const endTime = startTime !== undefined ? now : undefined;
            const isSkippedZero = (status === 'skipped' || status === 'not_executed') && rawDurationSec === 0;
            let durationMs: number | undefined;
            let timingSource: TimingProvenance = 'unavailable';
            if (rawDurationSec !== undefined && !isSkippedZero) {
                durationMs = Math.round(rawDurationSec * 1000);
                timingSource = 'framework';
            } else if (!isSkippedZero && status !== 'skipped' && status !== 'not_executed') {
                const observedElapsed = computeObservedElapsedMs(startTime, endTime);
                if (observedElapsed !== undefined) {
                    durationMs = Math.round(observedElapsed);
                    timingSource = 'observed';
                }
            }

            const error = isFailureStatus(status)
                ? this.buildExecutionError(
                      typeof data.error_message === 'string' ? data.error_message : undefined,
                      typeof data.error_file === 'string' ? data.error_file : undefined,
                      typeof data.error_line === 'number' ? data.error_line : undefined,
                      typeof data.exception_type === 'string' ? data.exception_type : undefined,
                      typeof data.stack_trace === 'string' ? data.stack_trace : undefined,
                      status === 'errored'
                  )
                : undefined;

            let implementationLocation: SourceLocationRef | undefined;
            if (typeof data.impl_file === 'string' && data.impl_file.trim()) {
                const implUri = this.toFileUriString(data.impl_file);
                if (implUri) {
                    const implLine = typeof data.impl_line === 'number' && data.impl_line > 0 ? data.impl_line : 1;
                    implementationLocation = {
                        uri: implUri,
                        line: implLine,
                        displayPath: path.basename(data.impl_file)
                    };
                }
            }
            const implementationName = typeof data.impl_name === 'string' && data.impl_name.trim()
                ? data.impl_name.trim()
                : undefined;
            const implementationPattern = typeof data.impl_pattern === 'string' && data.impl_pattern.trim()
                ? data.impl_pattern.trim()
                : undefined;

            const rawOrigin = data.origin;
            const origin = rawOrigin === 'feature_background' || rawOrigin === 'rule_background' || rawOrigin === 'scenario'
                ? rawOrigin
                : undefined;
            const isBackground = typeof data.is_background === 'boolean'
                ? data.is_background
                : (origin !== undefined ? origin !== 'scenario' : undefined);

            events.push({
                type: 'step_finished',
                runId: this.runId,
                scenarioId: this.currentScenarioId,
                stepId,
                index: stepIndex,
                keyword,
                text: stepText,
                status,
                durationMs,
                timingSource,
                startTime,
                endTime,
                location: this.buildStepLocation(this.currentFeatureUri, stepLine),
                implementationLocation,
                implementationName,
                implementationPattern,
                error,
                origin,
                isBackground
            });

            if (!isDuplicateOfLastStep) {
                this.stepCounter++;
                this.lastCompletedStepId = stepId;
                this.lastCompletedStepLine = stepLine;
                this.lastCompletedStepText = stepText;
            }
            this.activeStepId = undefined;
            this.activeStepStartTime = undefined;
            this.activeStepText = undefined;
            this.activeStepKeyword = undefined;
            this.activeStepLine = undefined;
            return events;
        }

        if (raw.event === 'scenario_result') {
            if (!this.currentScenarioId) {
                return events;
            }
            const status = normalizeStatus(data.status);
            const error = isFailureStatus(status) && typeof data.error_message === 'string' && data.error_message.trim()
                ? this.buildExecutionError(
                      data.error_message,
                      typeof data.error_file === 'string' ? data.error_file : undefined,
                      typeof data.error_line === 'number' ? data.error_line : undefined,
                      typeof data.exception_type === 'string' ? data.exception_type : undefined,
                      typeof data.stack_trace === 'string' ? data.stack_trace : undefined,
                      data.status === 'hook_error' || data.status === 'error'
                  )
                : undefined;

            const isSkippedWithoutSteps = (status === 'skipped' || status === 'not_executed') && this.stepCounter === 0;
            const frameworkScenarioSec = sanitizeDurationMs(data.duration);
            let durationMs: number | undefined;
            let timingSource: TimingProvenance = 'unavailable';
            if (frameworkScenarioSec !== undefined && !(isSkippedWithoutSteps && frameworkScenarioSec === 0)) {
                durationMs = Math.round(frameworkScenarioSec * 1000);
                timingSource = 'framework';
            } else if (!isSkippedWithoutSteps) {
                const observedElapsed = computeObservedElapsedMs(this.scenarioStartTime, now);
                if (observedElapsed !== undefined) {
                    durationMs = Math.round(observedElapsed);
                    timingSource = 'observed';
                }
            }

            const skipReason = typeof data.skip_reason === 'string' && data.skip_reason.trim()
                ? data.skip_reason.trim()
                : undefined;

            events.push({
                type: 'scenario_finished',
                runId: this.runId,
                scenarioId: this.currentScenarioId,
                status,
                durationMs,
                timingSource,
                endTime: now,
                error,
                skipReason
            });

            this.currentScenarioId = undefined;
            this.scenarioStartTime = undefined;
            this.lastCompletedStepId = undefined;
            this.lastCompletedStepLine = undefined;
            this.lastCompletedStepText = undefined;
            return events;
        }

        if (raw.event === 'eof') {
            if (this.currentScenarioId) {
                const observedElapsed = computeObservedElapsedMs(this.scenarioStartTime, now);
                events.push({
                    type: 'scenario_finished',
                    runId: this.runId,
                    scenarioId: this.currentScenarioId,
                    status: 'unknown',
                    durationMs: observedElapsed,
                    timingSource: observedElapsed !== undefined ? 'observed' : 'unavailable',
                    endTime: now
                });
                this.resetActiveScenario();
            }
            return events;
        }

        return events;
    }

    private buildStepLocation(featureUri: string | undefined, line: number | undefined): SourceLocationRef | undefined {
        if (!featureUri || line === undefined || line <= 0) {
            return undefined;
        }
        return {
            uri: featureUri,
            line,
            displayPath: getUriBaseName(vscode.Uri.parse(featureUri))
        };
    }

    private buildExecutionError(
        rawMessage: string | undefined,
        errorFile: string | undefined,
        errorLine: number | undefined,
        rawExceptionType: string | undefined,
        rawStackTrace: string | undefined,
        isHookOrProcessError: boolean
    ): ExecutionError | undefined {
        const trimmedMsg = rawMessage?.trim() || '';
        const trimmedStack = rawStackTrace?.trim();
        if (!trimmedMsg && !trimmedStack) {
            return undefined;
        }

        // Strip embedded "Traceback (most recent call last):" from error_message even when
        // rawStackTrace is already provided separately, so the error callout never duplicates the stack trace.
        let message = trimmedMsg;
        let stackTrace = trimmedStack;
        const tbIdx = trimmedMsg.indexOf('Traceback (most recent call last):');
        if (tbIdx !== -1) {
            const embeddedStack = trimmedMsg.slice(tbIdx).trim();
            if (!stackTrace) {
                stackTrace = embeddedStack;
            }
            const prefix = trimmedMsg.slice(0, tbIdx).trim();
            const tbLines = embeddedStack.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
            const summaryLine = tbLines.length > 0 ? tbLines[tbLines.length - 1] : '';
            message = prefix && summaryLine
                ? `${prefix}\n${summaryLine}`
                : (summaryLine || prefix || trimmedMsg);
        }

        const exceptionType = rawExceptionType || extractExceptionType(trimmedMsg) || (stackTrace ? extractExceptionType(stackTrace) : undefined);
        const diff = extractStructuredAssertionDiff(trimmedMsg) || (stackTrace ? extractStructuredAssertionDiff(stackTrace) : undefined);

        let location: SourceLocationRef | undefined;
        if (errorFile && errorLine !== undefined && errorLine > 0) {
            const resolvedErrUri = this.toFileUriString(errorFile);
            if (resolvedErrUri) {
                location = {
                    uri: resolvedErrUri,
                    line: errorLine,
                    displayPath: path.basename(errorFile)
                };
            }
        }

        const safeMessage = redactCommandLogText(message || 'Execution failed');
        const safeStack = stackTrace ? redactCommandLogText(stackTrace) : undefined;
        const safeExpected = diff?.expected !== undefined ? redactCommandLogText(diff.expected) : undefined;
        const safeActual = diff?.actual !== undefined ? redactCommandLogText(diff.actual) : undefined;

        return {
            message: safeMessage,
            exceptionType,
            stackTrace: safeStack,
            expected: safeExpected,
            actual: safeActual,
            location,
            isHookOrProcessError
        };
    }

    private toFileUriString(filePath: string): string | undefined {
        return resolvePathUnderWorkspaceUri(filePath, this.workspaceRoot);
    }
}

/**
 * Built-in `ExecutionAdapter` wrapping the existing Behave process runner
 * (`runBehaveForTestRun`), Behave debug commands, and `BehaveEventNormalizer`.
 * Preserves the single native execution engine with zero duplicate runner code.
 */
export class BehaveExecutionAdapter implements ExecutionAdapter {
    public readonly id = BEHAVE_FRAMEWORK_ID;
    public readonly displayName = 'Behave';
    public readonly frameworkKey = 'behave';
    public readonly capabilities: ExecutionCapabilities = BEHAVE_CAPABILITIES;
    public readonly errorCodeFenceLanguage = 'python';

    public resolveEnvironmentId(
        uri: vscode.Uri,
        configService: ConfigurationService
    ): string | undefined {
        const cfg = configService.getConfiguration(uri);
        return (cfg?.behave?.localExecutable || cfg?.behave?.execution?.executable || '').trim() || undefined;
    }

    public async runTarget(context: ExecutionRunContext): Promise<ExecutionTargetResult> {
        if (!isWorkspaceTrusted()) {
            const msg = getWorkspaceTrustMessage('execution');
            context.onDiagnostic?.({
                kind: 'spawn_error',
                code: 'ERR_WORKSPACE_UNTRUSTED',
                message: msg,
                priority: 'startup'
            });
            context.onOutput(`\r\n\x1b[31m[Gherkin PowerTools] ${msg}\x1b[0m\r\n`);
            return {
                exitCode: null,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                missingEventsMessage: msg
            };
        }
        const normalizer = new BehaveEventNormalizer(context.runId, context.workspaceFolder?.uri);
        const MAX_CAPTURED_OUTPUT_CHARS = 32 * 1024;
        let capturedOutput = '';
        let executionEventsEmitted = 0;

        try {
            const exitCode = await runBehaveForTestRun(
                context.targetUri,
                context.targetLine,
                context.configService,
                (text) => {
                    if (text) {
                        capturedOutput += text;
                        if (capturedOutput.length > MAX_CAPTURED_OUTPUT_CHARS) {
                            capturedOutput = capturedOutput.slice(-MAX_CAPTURED_OUTPUT_CHARS);
                        }
                    }
                    context.onOutput(text);
                },
                context.token,
                (rawEvent) => {
                    if (rawEvent?.event !== 'runner_meta') {
                        executionEventsEmitted++;
                    }
                    const activeScenarioIdBefore = normalizer.getActiveScenarioId();
                    if (
                        rawEvent?.event === 'scenario_result' &&
                        rawEvent.data?.context_snapshot &&
                        typeof rawEvent.data.context_snapshot === 'object'
                    ) {
                        context.onContextSnapshot?.(
                            activeScenarioIdBefore,
                            rawEvent.data.context_snapshot as Record<string, unknown>
                        );
                    }
                    const normalized = normalizer.normalize(rawEvent, context.resolveScenario);
                    for (const nEvent of normalized) {
                        context.onEvent(nEvent);
                    }
                },
                context.reservation,
                (diag) => {
                    const priority =
                        diag.kind === 'missing_executable' ||
                        diag.kind === 'permission_denied' ||
                        diag.kind === 'spawn_error' ||
                        diag.kind === 'timeout'
                            ? 'startup'
                            : diag.kind === 'truncated_stream' || diag.kind === 'malformed_event'
                                ? 'stream'
                                : 'output';
                    context.onDiagnostic?.({
                        kind: diag.kind,
                        message: diag.message,
                        code: diag.code,
                        priority
                    });
                },
                context.additionalArgs
            );

            const outputDiag = classifyRunnerOutputFailure(capturedOutput, exitCode);
            if (outputDiag) {
                const isRunnerEnv =
                    outputDiag.kind === 'formatter_import_failure' ||
                    outputDiag.kind === 'missing_behave';
                context.onDiagnostic?.({
                    kind: outputDiag.kind,
                    message: outputDiag.message,
                    code: outputDiag.code,
                    priority: isRunnerEnv ? 'runner_environment' : 'output'
                });
            }

            return {
                exitCode,
                executionEventsEmitted,
                missingEventsMessage:
                    outputDiag?.message ||
                    'Behave exited with code 0 without emitting any execution events. Verify that the selected interpreter runs Behave and does not suppress the VS Code formatter ("vscode_behave_formatter").'
            };
        } finally {
            normalizer.resetActiveScenario();
        }
    }

    public async debugTarget(context: ExecutionRunContext): Promise<ExecutionTargetResult> {
        if (!isWorkspaceTrusted()) {
            const msg = getWorkspaceTrustMessage('debug');
            context.onDiagnostic?.({
                kind: 'spawn_error',
                code: 'ERR_WORKSPACE_UNTRUSTED',
                message: msg,
                priority: 'startup'
            });
            return {
                exitCode: 1,
                executionEventsEmitted: 0,
                abortedBeforeStart: true,
                missingEventsMessage: msg
            };
        }
        const normalizer = new BehaveEventNormalizer(context.runId, context.workspaceFolder?.uri);
        let executionEventsEmitted = 0;

        const onDebugEvent = (rawEvent: BehaveRawEvent) => {
            if (rawEvent?.event !== 'runner_meta') {
                executionEventsEmitted++;
            }
            const normalized = normalizer.normalize(rawEvent, context.resolveScenario);
            for (const nEvent of normalized) {
                context.onEvent(nEvent);
            }
        };

        try {
            const debugOutcome = await vscode.commands.executeCommand<boolean | undefined>(
                context.targetLine !== undefined ? 'gherkinPowerTools.debugScenario' : 'gherkinPowerTools.debugFeature',
                context.targetUri,
                context.targetLine,
                onDebugEvent,
                context.token,
                context.additionalArgs
            );
            const abortedBeforeStart = debugOutcome === false;
            return {
                exitCode: abortedBeforeStart ? 1 : 0,
                executionEventsEmitted,
                abortedBeforeStart
            };
        } finally {
            normalizer.resetActiveScenario();
        }
    }
}

export function createBehaveExecutionAdapter(): ExecutionAdapter {
    return new BehaveExecutionAdapter();
}

const BEHAVE_CONFIG_MARKERS = new Set(['behave.ini', '.behaverc', 'tox.ini']);

function detectBehaveStaticEvidence(
    request: ProjectDetectionRequest
): ProjectDetectionEvidence | undefined {
    const override = request.explicitFrameworkOverride?.trim().toLowerCase();
    if (override === 'behave') {
        return {
            frameworkId: 'behave',
            detected: true,
            confidence: 'explicit',
            reasons: ['Explicit framework override set to behave']
        };
    }

    const candidates = request.candidateRelativePaths;
    if (!candidates) {
        return undefined;
    }

    const reasons: string[] = [];
    for (const rawPath of candidates) {
        const normalized = rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
        const lower = normalized.toLowerCase();
        const base = path.posix.basename(lower);
        if (BEHAVE_CONFIG_MARKERS.has(base)) {
            reasons.push(`Found Behave configuration file: ${normalized}`);
        } else if (base === 'environment.py' && (lower === 'environment.py' || lower.endsWith('/environment.py'))) {
            reasons.push(`Found Behave lifecycle hooks file: ${normalized}`);
        } else if (/(?:^|\/)features\/steps\/[^/]+\.py$/.test(lower)) {
            reasons.push(`Found Behave steps directory module: ${normalized}`);
        }
    }

    if (reasons.length === 0) {
        return {
            frameworkId: 'behave',
            detected: false,
            confidence: 'none',
            reasons: []
        };
    }

    const hasStrongMarker = reasons.some(
        r => r.includes('configuration file') || r.includes('lifecycle hooks') || r.includes('steps directory')
    );
    return {
        frameworkId: 'behave',
        detected: true,
        confidence: hasStrongMarker ? 'high' : 'medium',
        reasons
    };
}

/**
 * Wraps the existing `BehaveExecutionAdapter` into the unified `FrameworkAdapter`
 * contract without rewriting Behave execution, formatting, or normalization logic.
 */
export function createBehaveFrameworkAdapter(
    executionAdapter: ExecutionAdapter = createBehaveExecutionAdapter()
): FrameworkAdapter {
    return {
        id: 'behave',
        displayName: BEHAVE_FRAMEWORK_ID,
        capabilities: BEHAVE_FRAMEWORK_CAPABILITIES,
        detection: {
            async detectProject(request) {
                const evidence = detectBehaveStaticEvidence(request);
                if (!evidence) {
                    return unknownResult(
                        'behave',
                        'No workspace candidate file inventory was supplied for static Behave detection.'
                    );
                }
                return okResult('behave', evidence);
            }
        },
        staticAnalysis: {
            async analyzeWorkspace(request) {
                if (!request.featureCanonicalUris || request.featureCanonicalUris.length === 0) {
                    return unknownResult(
                        'behave',
                        'No feature URIs were supplied for static Behave workspace analysis.'
                    );
                }
                return okResult('behave', {
                    frameworkId: 'behave',
                    indexedDefinitionCount: 0,
                    resolvedBindingCount: request.featureCanonicalUris.length,
                    completeness: 'unknown',
                    unknownReasons: ['Static step matching is served by the shared SymbolCache and WorkspaceGraph services.']
                });
            }
        },
        execution: executionAdapter
    };
}
