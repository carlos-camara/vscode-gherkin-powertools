import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import {
    PYTEST_NODEID_MAX_CHARS,
    PYTEST_NODE_REF_RE,
    formatUnrepresentablePytestNodeIdReason,
    validatePytestNodeId
} from '../frameworks/pytestNodeIdContract';
import {
    ExecutionError,
    ExecutionFailureOrigin,
    ExecutionOutcomeAnnotation,
    NormalizedExecutionEvent,
    SourceLocationRef,
    StepOrigin,
    TimingProvenance,
    extractPytestNodeIdDisplayMeta,
    sanitizeExecutionError,
    stripAnsi
} from './core';
import {
    extractSensitiveExampleValues,
    redactSensitiveExampleValuesInText,
    redactSensitiveFailureText
} from './analytics/grouping';
import {
    NormalizedPytestCaseOutcome,
    NormalizedPytestRunOutcome,
    PytestCollectionReport,
    PytestExecutionPhase,
    PytestPhaseReport,
    PytestRawOutcome,
    normalizePytestCaseOutcome,
    normalizePytestRunOutcome
} from './pytestOutcomes';

/**
 * Pure, bounded structured event parser and authoritative normalizer for
 * `assets/vscode_pytest_bdd_reporter.py`.
 *
 * Guarantees:
 * - Reads strictly from the dedicated NDJSON event channel (`GHERKIN_POWERTOOLS_PYTEST_EVENTS`),
 *   never treating console stdout/stderr text as authoritative execution state.
 * - Bounds line length and handles malformed JSON, unsupported schema versions,
 *   truncated trailing frames, and missing events explicitly without crashing or
 *   fabricating false passes.
 * - Sanitizes and redacts every incoming error message/stack frame
 *   and never expects or stores fixture values or environment dumps.
 * - Reconciles `pytest-bdd` scenario/step lifecycle hooks with pytest's authoritative
 *   `setup` / `call` / `teardown` phase reports via `pytestOutcomes.ts`, finalizing
 *   each scenario ONLY once `teardown` arrives (or at session end) so teardown failures
 *   after a passing call never emit a false `passed` scenario.
 */

export const PYTEST_EVENTS_CHANNEL_ENV = 'GHERKIN_POWERTOOLS_PYTEST_EVENTS';
export const PYTEST_REPORTER_PLUGIN_MODULE = 'vscode_pytest_bdd_reporter';
export const PYTEST_REPORTER_SCHEMA_VERSION = 1;
export const MAX_PYTEST_EVENT_LINE_BYTES = 65_536;
export const MAX_PYTEST_STREAM_DIAGNOSTICS = 100;
const MAX_NODEID_CHARS = PYTEST_NODEID_MAX_CHARS;
const MAX_REGISTERED_NODE_REFS = 20_000;
const MAX_STEP_TEXT_CHARS = 2000;
const MAX_LABEL_CHARS = 500;
const MAX_TAGS_PER_SCENARIO = 100;
const MAX_COLLECTION_ERRORS = 200;
const MAX_DESELECTED_TRACKED = 5000;
export const DEFAULT_MAX_STEP_EVENTS_PER_SCENARIO = 256;
export const DEFAULT_MAX_ORDINARY_NODEIDS_TRACKED = 5000;
const MAX_SOURCE_URI_CHARS = 2048;
const ALLOWED_SOURCE_URI_SCHEMES = new Set(['file:', 'untitled:', 'vscode-remote:', 'vscode-vfs:']);
const CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;
const CONTROL_CHAR_GLOBAL_RE = /[\x00-\x1F\x7F]/g;
const PATH_TRAVERSAL_RE = /(?:^|[\\/])\.\.(?:[\\/]|$)/;
const ENCODED_TRAVERSAL_RE = /(?:^|[\\/]|%2f|%5c)(?:\.%2e|%2e\.|%2e%2e)(?:[\\/]|%2f|%5c|$)/i;

export type PytestBddReporterEventType =
    | 'session_start'
    | 'node_register'
    | 'channel_compacted'
    | 'channel_rotate'
    | 'unsupported_mode'
    | 'collection_error'
    | 'deselected'
    | 'bdd_scenario_start'
    | 'bdd_step_start'
    | 'bdd_step_end'
    | 'bdd_step_missing'
    | 'bdd_scenario_end'
    | 'phase_report'
    | 'session_finish';

export interface PytestRuntimeUnsupportedMode {
    readonly plugin: string;
    readonly option: string;
    readonly reason: string;
}

export interface PytestBddRawEventEnvelope {
    readonly schemaVersion: number;
    readonly seq: number;
    readonly ts: number;
    readonly event: PytestBddReporterEventType;
    readonly data: Readonly<Record<string, unknown>>;
}

export type PytestBddStreamDiagnosticCode =
    | 'malformed_json'
    | 'unsupported_schema'
    | 'invalid_envelope'
    | 'oversized_event'
    | 'truncated_trailing_line'
    | 'channel_nonce_mismatch'
    | 'invalid_nodeid'
    | 'backpressure_applied'
    | 'channel_truncated';

export interface PytestBddStreamDiagnostic {
    readonly code: PytestBddStreamDiagnosticCode;
    readonly lineNumber: number;
    readonly message: string;
}

export interface PytestBddResolvedScenarioTarget {
    readonly scenarioId: string;
    readonly testItemId?: string;
    readonly featureId?: string;
    readonly featureName?: string;
    readonly featureUri?: string;
    readonly ruleName?: string;
    readonly outlineScenarioId?: string;
    readonly scenarioName?: string;
    readonly line?: number;
    readonly isOutlineExample?: boolean;
    readonly exampleId?: string;
    readonly exampleGroup?: string;
    readonly exampleGroupIndex?: number;
    readonly exampleGroupLine?: number;
    readonly exampleRowIndex?: number;
    readonly exampleLabel?: string;
    readonly exampleRowValues?: string;
    readonly exampleColumns?: string[];
    readonly exampleValues?: string[];
    readonly tags?: string[];
    readonly runtimeNodeId?: string;
    readonly customParameterId?: string;
    readonly bindingName?: string;
}

export interface PytestBddNormalizerOptions {
    readonly runId: string;
    /** Optional workspace root URI (e.g. `vscode-remote://ssh-remote+host/srv/app`) to preserve remote scheme/authority when normalizing runner paths. */
    readonly workspaceRootUri?: string;
    /**
     * Resolves an exact pytest `nodeid` to a known scenario target (e.g., via
     * `CollectionIdentityMap`). Never guesses from display names.
     */
    readonly resolveNodeId?: (nodeid: string) => PytestBddResolvedScenarioTarget | undefined;
    /**
     * When `false` (default), `phase_report` items marked `isOrdinary: true` (and
     * not recognized as BDD) are excluded from emitted scenario events and tracked
     * strictly under `ordinaryItemCount`.
     */
    readonly includeOrdinaryPytestItems?: boolean;
    readonly expectedCaseCount?: number;
    /** Optional per-invocation nonce; when supplied, `session_start.data.channelNonce` must match. */
    readonly expectedChannelNonce?: string;
    /** Maximum non-failing step lifecycle events emitted per scenario before shedding intermediate noise (default: 256). */
    readonly maxStepEventsPerScenario?: number;
    /** Maximum distinct ordinary pytest nodeids kept in the dedup set while still counting exact totals (default: 5,000). */
    readonly maxOrdinaryTrackedIds?: number;
}

export interface PytestBddNormalizerRetentionMetrics {
    readonly activeTrackers: number;
    readonly finalizedTrackers: number;
    readonly ordinaryTrackedIds: number;
    readonly ordinaryItemCount: number;
    readonly backpressureDroppedEvents: number;
    readonly detailSheddingActive: boolean;
    readonly estimatedActiveBytes: number;
    readonly disposed: boolean;
}

export interface PytestBddNormalizedSessionSummary {
    readonly pytestVersion?: string;
    readonly pytestBddVersion?: string;
    readonly sessionExitStatus?: number;
    readonly sessionFinishedSeen: boolean;
    readonly channelNonceValid: boolean;
    readonly detailSheddingActive: boolean;
    readonly totalRawEvents: number;
    readonly malformedEventCount: number;
    readonly backpressureDroppedEvents: number;
    readonly streamDiagnostics: readonly PytestBddStreamDiagnostic[];
    readonly bddCaseCount: number;
    readonly ordinaryItemCount: number;
    readonly ordinaryCollectedCount?: number;
    readonly ordinaryItemCountPartial: boolean;
    readonly deselectedBddCount: number;
    readonly deselectedBddSampleTruncated: boolean;
    readonly deselectedOrdinaryCount: number;
    readonly collectionErrors: readonly PytestCollectionReport[];
    readonly runtimeUnsupportedModes: readonly PytestRuntimeUnsupportedMode[];
    readonly caseOutcomesByNodeId: Readonly<Record<string, NormalizedPytestCaseOutcome>>;
    readonly runOutcome: NormalizedPytestRunOutcome;
}

const KNOWN_EVENT_TYPES = new Set<string>([
    'session_start',
    'node_register',
    'channel_compacted',
    'channel_rotate',
    'unsupported_mode',
    'collection_error',
    'deselected',
    'bdd_scenario_start',
    'bdd_step_start',
    'bdd_step_end',
    'bdd_step_missing',
    'bdd_scenario_end',
    'phase_report',
    'session_finish'
]);

/**
 * Resolves the bundled `assets/vscode_pytest_bdd_reporter.py` path from either
 * an explicit `extensionPath`, compiled `out/` layout, or bundled `dist/` layout.
 */
export function resolveBundledPytestReporterPath(extensionPath?: string): string | undefined {
    const candidates: string[] = [];
    if (extensionPath !== undefined) {
        const trimmed = extensionPath.trim();
        if (!trimmed) {
            return undefined;
        }
        candidates.push(path.join(trimmed, 'assets', `${PYTEST_REPORTER_PLUGIN_MODULE}.py`));
    } else {
        candidates.push(path.resolve(__dirname, '..', '..', 'assets', `${PYTEST_REPORTER_PLUGIN_MODULE}.py`));
        candidates.push(path.resolve(__dirname, '..', 'assets', `${PYTEST_REPORTER_PLUGIN_MODULE}.py`));
    }

    for (const candidate of candidates) {
        try {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                return candidate;
            }
        } catch {
            // Try next candidate
        }
    }
    return undefined;
}

/**
 * Incremental, bounded NDJSON parser for the dedicated pytest-bdd event channel.
 * Rejects oversized, non-JSON, invalid-envelope, or wrong-schema lines cleanly
 * without throwing or allowing corrupt frames to halt subsequent valid events.
 */
export class PytestBddEventStreamParser {
    private buffer = '';
    private lineCounter = 0;
    private diagnosticCount = 0;
    private readonly diagnostics: PytestBddStreamDiagnostic[] = [];
    private readonly maxLineBytes: number;

    constructor(maxLineBytes: number = MAX_PYTEST_EVENT_LINE_BYTES) {
        this.maxLineBytes = Math.max(1024, maxLineBytes);
    }

    public getDiagnostics(): readonly PytestBddStreamDiagnostic[] {
        return Object.freeze([...this.diagnostics]);
    }

    public getDiagnosticCount(): number {
        return this.diagnosticCount;
    }

    private pushDiagnostic(diag: PytestBddStreamDiagnostic): void {
        this.diagnosticCount++;
        if (this.diagnostics.length < MAX_PYTEST_STREAM_DIAGNOSTICS) {
            this.diagnostics.push(Object.freeze(diag));
        }
    }

    public feedChunk(chunk: string): PytestBddRawEventEnvelope[] {
        if (!chunk) {
            return [];
        }
        this.buffer += chunk;
        const events: PytestBddRawEventEnvelope[] = [];
        let nlIdx: number;
        while ((nlIdx = this.buffer.indexOf('\n')) !== -1) {
            const rawLine = this.buffer.slice(0, nlIdx).replace(/\r$/, '');
            this.buffer = this.buffer.slice(nlIdx + 1);
            const parsed = this.parseLine(rawLine);
            if (parsed) {
                events.push(parsed);
            }
        }
        // Guard against unbounded memory growth if a malformed line has no newline
        if (Buffer.byteLength(this.buffer, 'utf8') > this.maxLineBytes * 2) {
            this.lineCounter++;
            this.pushDiagnostic({
                code: 'oversized_event',
                lineNumber: this.lineCounter,
                message: `Dropped unterminated event stream buffer exceeding ${this.maxLineBytes * 2} bytes.`
            });
            this.buffer = '';
        }
        return events;
    }

    public flush(): PytestBddRawEventEnvelope[] {
        const trailing = this.buffer.trim();
        this.buffer = '';
        if (!trailing) {
            return [];
        }
        const parsed = this.parseLine(trailing);
        if (parsed) {
            return [parsed];
        }
        // If parseLine already logged malformed_json, replace or augment with truncated_trailing_line
        const last = this.diagnostics[this.diagnostics.length - 1];
        if (last && last.code === 'malformed_json') {
            this.diagnostics[this.diagnostics.length - 1] = Object.freeze({
                code: 'truncated_trailing_line',
                lineNumber: last.lineNumber,
                message: 'Trailing event line was truncated or incomplete at stream end.'
            });
        }
        return [];
    }

    public parseLine(rawLine: string): PytestBddRawEventEnvelope | undefined {
        const trimmed = rawLine.trim();
        if (!trimmed) {
            return undefined;
        }
        this.lineCounter++;

        const byteLen = Buffer.byteLength(trimmed, 'utf8');
        if (byteLen > this.maxLineBytes) {
            this.pushDiagnostic({
                code: 'oversized_event',
                lineNumber: this.lineCounter,
                message: `Event line ${this.lineCounter} exceeded ${this.maxLineBytes} bytes (${byteLen} bytes) and was dropped.`
            });
            return undefined;
        }

        let parsed: unknown;
        try {
            parsed = JSON.parse(trimmed);
        } catch (err) {
            this.pushDiagnostic({
                code: 'malformed_json',
                lineNumber: this.lineCounter,
                message: `Malformed JSON on event line ${this.lineCounter}: ${err instanceof Error ? err.message : String(err)}`
            });
            return undefined;
        }

        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            this.pushDiagnostic({
                code: 'invalid_envelope',
                lineNumber: this.lineCounter,
                message: `Event line ${this.lineCounter} is not a JSON object.`
            });
            return undefined;
        }

        const obj = parsed as Record<string, unknown>;
        if (obj.schemaVersion !== PYTEST_REPORTER_SCHEMA_VERSION) {
            this.pushDiagnostic({
                code: 'unsupported_schema',
                lineNumber: this.lineCounter,
                message: `Unsupported schemaVersion '${String(obj.schemaVersion)}' on event line ${this.lineCounter}.`
            });
            return undefined;
        }

        if (
            typeof obj.event !== 'string' ||
            !KNOWN_EVENT_TYPES.has(obj.event) ||
            !obj.data ||
            typeof obj.data !== 'object' ||
            Array.isArray(obj.data)
        ) {
            this.pushDiagnostic({
                code: 'invalid_envelope',
                lineNumber: this.lineCounter,
                message: `Invalid event envelope or unknown event type '${String(obj.event)}' on line ${this.lineCounter}.`
            });
            return undefined;
        }

        const seq = typeof obj.seq === 'number' && Number.isFinite(obj.seq) ? obj.seq : this.lineCounter;
        const ts = typeof obj.ts === 'number' && Number.isFinite(obj.ts) ? obj.ts : Date.now();

        return Object.freeze({
            schemaVersion: PYTEST_REPORTER_SCHEMA_VERSION,
            seq,
            ts,
            event: obj.event as PytestBddReporterEventType,
            data: Object.freeze(obj.data as Record<string, unknown>)
        });
    }
}

const VISUAL_DIFF_GUIDE_LINE_RE = /^(?:\?\s*[\^~+\-\s]+|[\^~+\-=?|]+(?:\s+[\^~+\-=?|]+)*)$/;
const PYTEST_E_LINE_RE = /^E(?:\s+(.*))?$/;

function isVisualDiffGuideLine(line: string): boolean {
    const trimmed = line.trim();
    return !trimmed || VISUAL_DIFF_GUIDE_LINE_RE.test(trimmed);
}

function isVisualDiffGuideOnlyText(text: string | undefined): boolean {
    if (!text) {
        return true;
    }
    const lines = stripAnsi(text).split(/\r?\n/);
    return lines.every(l => isVisualDiffGuideLine(l));
}

function pickFirstUsefulSummaryLine(text: string | undefined): string | undefined {
    if (!text) {
        return undefined;
    }
    for (const raw of stripAnsi(text).split(/\r?\n/)) {
        const trimmed = raw.trim();
        if (!isVisualDiffGuideLine(trimmed)) {
            return trimmed;
        }
    }
    return undefined;
}

function extractUsefulSummaryFromTraceback(traceback: string | undefined): string | undefined {
    if (!traceback) {
        return undefined;
    }
    const lines = stripAnsi(traceback).split(/\r?\n/);
    const eBlocks: string[][] = [];
    let currentBlock: string[] = [];
    for (const raw of lines) {
        const trimmed = raw.trim();
        const match = PYTEST_E_LINE_RE.exec(trimmed);
        if (match) {
            const content = (match[1] ?? '').trim();
            if (content) {
                currentBlock.push(content);
            }
        } else if (currentBlock.length > 0) {
            eBlocks.push(currentBlock);
            currentBlock = [];
        }
    }
    if (currentBlock.length > 0) {
        eBlocks.push(currentBlock);
    }
    for (let i = eBlocks.length - 1; i >= 0; i--) {
        for (const candidate of eBlocks[i]) {
            if (!isVisualDiffGuideLine(candidate)) {
                return candidate;
            }
        }
    }
    for (let i = lines.length - 1; i >= 0; i--) {
        const trimmed = lines[i].trim();
        if (!isVisualDiffGuideLine(trimmed) && !/^File\s+"/.test(trimmed) && !/^Traceback\b/i.test(trimmed)) {
            return trimmed;
        }
    }
    return undefined;
}

function inferExceptionTypeFromSummary(summary: string): string | undefined {
    const colonIdx = summary.indexOf(':');
    if (colonIdx > 0) {
        const head = summary.slice(0, colonIdx).trim();
        if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(head)) {
            return head;
        }
    }
    if (/^assert\s+/.test(summary)) {
        return 'AssertionError';
    }
    return undefined;
}

function sanitizeIncomingError(raw: unknown): ExecutionError | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return undefined;
    }
    const obj = raw as Record<string, unknown>;
    const rawMessage = typeof obj.message === 'string' ? obj.message : '';
    const rawExceptionType = typeof obj.exceptionType === 'string' ? obj.exceptionType : undefined;
    const rawTraceback = typeof obj.traceback === 'string' ? obj.traceback : undefined;
    const selectedRawMessage = !isVisualDiffGuideOnlyText(rawMessage)
        ? rawMessage
        : (extractUsefulSummaryFromTraceback(rawTraceback) ?? rawExceptionType ?? 'pytest failure');
    const message = redactSensitiveFailureText(selectedRawMessage || rawExceptionType || 'pytest failure');
    const exceptionType = rawExceptionType || inferExceptionTypeFromSummary(message);
    const traceback = rawTraceback ? redactSensitiveFailureText(rawTraceback) : undefined;
    const frames = Array.isArray(obj.frames)
        ? obj.frames
              .filter((f): f is Record<string, unknown> => Boolean(f && typeof f === 'object'))
              .map(f => ({
                  file: typeof f.file === 'string' ? f.file : undefined,
                  line: typeof f.line === 'number' ? f.line : undefined,
                  functionName: typeof f.function === 'string' ? f.function : undefined
              }))
        : undefined;

    return sanitizeExecutionError({
        message,
        ...(exceptionType ? { exceptionType } : {}),
        ...(traceback ? { stackTrace: traceback } : {}),
        ...(frames && frames.length > 0
            ? {
                  stackFrames: frames.map(fr => ({
                      uri: fr.file,
                      line: fr.line,
                      functionName: fr.functionName,
                      raw: redactSensitiveFailureText(
                          `${fr.file ?? '<unknown>'}:${fr.line ?? 0} in ${fr.functionName ?? '<module>'}`
                      )
                  }))
              }
            : {})
    });
}

function resolveIncomingStepOrigin(data: Record<string, unknown>): {
    readonly origin?: StepOrigin;
    readonly isBackground?: boolean;
} {
    const rawOrigin = typeof data.origin === 'string' ? data.origin.trim() : '';
    if (rawOrigin === 'feature_background' || rawOrigin === 'rule_background') {
        return { origin: rawOrigin, isBackground: true };
    }
    if (rawOrigin === 'scenario') {
        return { origin: 'scenario', isBackground: false };
    }
    if (rawOrigin === 'unknown') {
        return typeof data.isBackground === 'boolean'
            ? { origin: 'unknown', isBackground: data.isBackground }
            : { origin: 'unknown' };
    }
    if (typeof data.isBackground === 'boolean') {
        return { isBackground: data.isBackground };
    }
    return { origin: 'unknown' };
}

function sanitizeDurationSec(raw: unknown): number | undefined {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) {
        return undefined;
    }
    return raw;
}

function sanitizeUntrustedTextField(raw: unknown, maxChars: number): string {
    if (typeof raw !== 'string') {
        return '';
    }
    const clean = redactSensitiveFailureText(stripAnsi(raw)).replace(CONTROL_CHAR_GLOBAL_RE, ' ').trim();
    return clean.length > maxChars ? clean.slice(0, maxChars) : clean;
}

function validateSafeEventNodeId(raw: unknown): string | undefined {
    const res = validatePytestNodeId(raw);
    return res.ok ? res.nodeid : undefined;
}

function resolveRemotePosixSourceUri(rawPath: string, workspaceRootUri: string): string | undefined {
    try {
        const parsedRoot = new URL(workspaceRootUri);
        const lowerScheme = parsedRoot.protocol.toLowerCase();
        if (lowerScheme === 'file:' || !ALLOWED_SOURCE_URI_SCHEMES.has(lowerScheme)) {
            return undefined;
        }
        const normalizedInput = rawPath.replace(/\\/g, '/');
        const decodedRootPath = decodeURIComponent(parsedRoot.pathname || '/');
        const resolvedPosix = normalizedInput.startsWith('/')
            ? path.posix.normalize(normalizedInput)
            : path.posix.resolve(decodedRootPath, normalizedInput);
        if (PATH_TRAVERSAL_RE.test(resolvedPosix)) {
            return undefined;
        }
        const encodedPath = resolvedPosix
            .split('/')
            .map(seg => encodeURIComponent(seg))
            .join('/');
        return `${parsedRoot.protocol}//${parsedRoot.host}${encodedPath}`;
    } catch {
        return undefined;
    }
}

function toSafeSourceUri(rawPathOrUri: string | undefined, workspaceRootUri?: string): string | undefined {
    if (!rawPathOrUri || typeof rawPathOrUri !== 'string') {
        return undefined;
    }
    const trimmed = rawPathOrUri.trim();
    if (
        !trimmed ||
        trimmed.length > MAX_SOURCE_URI_CHARS ||
        CONTROL_CHAR_RE.test(trimmed) ||
        PATH_TRAVERSAL_RE.test(trimmed) ||
        ENCODED_TRAVERSAL_RE.test(trimmed)
    ) {
        return undefined;
    }
    const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*:)/.exec(trimmed);
    if (schemeMatch) {
        const lowerScheme = schemeMatch[1].toLowerCase();
        // Windows drive path (e.g. C:\foo\bar.py)
        if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
            try {
                return pathToFileURL(trimmed).toString();
            } catch {
                return undefined;
            }
        }
        if (!ALLOWED_SOURCE_URI_SCHEMES.has(lowerScheme)) {
            return undefined;
        }
        return trimmed;
    }
    if (workspaceRootUri) {
        const remoteUri = resolveRemotePosixSourceUri(trimmed, workspaceRootUri);
        if (remoteUri) {
            return remoteUri;
        }
    }
    if (trimmed.startsWith('/')) {
        try {
            return pathToFileURL(trimmed).toString();
        } catch {
            return undefined;
        }
    }
    return undefined;
}

interface NodeCaseTracker {
    readonly nodeid: string;
    readonly scenarioId: string;
    resolved?: PytestBddResolvedScenarioTarget;
    started: boolean;
    finalized: boolean;
    featurePath?: string;
    featureName?: string;
    scenarioName?: string;
    scenarioLine?: number;
    tags?: string[];
    startTs?: number;
    reports: PytestPhaseReport[];
    hasBddHookActivity: boolean;
    hadStepFailure: boolean;
    lastStepFailureError?: ExecutionError;
    stepEventsEmitted: number;
    stepBackpressureWarned: boolean;
}

/**
 * Stateful per-run translator converting versioned `vscode_pytest_bdd_reporter`
 * NDJSON events into framework-independent `NormalizedExecutionEvent`s reconciled
 * against pytest's authoritative `setup`/`call`/`teardown` phase reports.
 */
export class PytestBddEventNormalizer {
    private readonly runId: string;
    private readonly workspaceRootUri?: string;
    private readonly resolveNodeId?: (nodeid: string) => PytestBddResolvedScenarioTarget | undefined;
    private readonly includeOrdinaryPytestItems: boolean;
    private readonly expectedCaseCount: number;
    private readonly expectedChannelNonce?: string;
    private readonly maxStepEventsPerScenario: number;
    private readonly maxOrdinaryTrackedIds: number;

    private readonly parser = new PytestBddEventStreamParser();
    private readonly normalizerDiagnostics: PytestBddStreamDiagnostic[] = [];
    private readonly trackers = new Map<string, NodeCaseTracker>();
    private readonly finalizedOutcomes = new Map<string, NormalizedPytestCaseOutcome>();
    private readonly collectionErrors: PytestCollectionReport[] = [];
    private readonly runtimeUnsupportedModes: PytestRuntimeUnsupportedMode[] = [];
    private readonly ordinaryNodeIds = new Set<string>();
    private readonly deselectedBddNodeIds = new Set<string>();
    private readonly nodeIdByRef = new Map<string, string>();

    private pytestVersion?: string;
    private pytestBddVersion?: string;
    private sessionExitStatus?: number;
    private sessionFinishedSeen = false;
    private sessionStartSeen = false;
    private uncleanShutdown = false;
    private channelNonceValid = true;
    private detailSheddingActive = false;
    private channelTruncated = false;
    private channelTruncatedReason?: string;
    private pendingSegmentRotation?: number;
    private totalRawEvents = 0;
    private deselectedBddTotalCount = 0;
    private deselectedBddSampleTruncated = false;
    private deselectedOrdinaryCount = 0;
    private ordinaryOverflowCount = 0;
    private lastOverflowOrdinaryNodeId?: string;
    private sessionReportedOrdinaryExecutedCount?: number;
    private sessionReportedOrdinaryCollectedCount?: number;
    private backpressureDroppedEvents = 0;
    private disposed = false;

    constructor(options: PytestBddNormalizerOptions) {
        this.runId = options.runId;
        this.workspaceRootUri = options.workspaceRootUri;
        this.resolveNodeId = options.resolveNodeId;
        this.includeOrdinaryPytestItems = Boolean(options.includeOrdinaryPytestItems);
        this.expectedCaseCount = options.expectedCaseCount ?? 0;
        this.expectedChannelNonce = options.expectedChannelNonce;
        this.maxStepEventsPerScenario = Math.max(
            4,
            options.maxStepEventsPerScenario ?? DEFAULT_MAX_STEP_EVENTS_PER_SCENARIO
        );
        this.maxOrdinaryTrackedIds = Math.max(
            16,
            options.maxOrdinaryTrackedIds ?? DEFAULT_MAX_ORDINARY_NODEIDS_TRACKED
        );
    }

    public getRetentionMetrics(): PytestBddNormalizerRetentionMetrics {
        let activeTrackers = 0;
        let finalizedTrackers = 0;
        let estimatedActiveBytes = this.normalizerDiagnostics.length * 160 + this.collectionErrors.length * 384;
        for (const tracker of this.trackers.values()) {
            if (tracker.finalized) {
                finalizedTrackers++;
                estimatedActiveBytes += 96 + tracker.nodeid.length * 2;
            } else {
                activeTrackers++;
                estimatedActiveBytes += 384 + tracker.nodeid.length * 2 + tracker.reports.length * 256;
            }
        }
        estimatedActiveBytes += this.ordinaryNodeIds.size * 96 + this.deselectedBddNodeIds.size * 96;
        estimatedActiveBytes += this.parser.getDiagnostics().length * 160;
        for (const outcome of this.finalizedOutcomes.values()) {
            estimatedActiveBytes += 192;
            if (outcome.error) {
                estimatedActiveBytes +=
                    (outcome.error.message?.length ?? 0) * 2 +
                    (outcome.error.stackTrace?.length ?? 0) * 2;
            }
        }
        return Object.freeze({
            activeTrackers,
            finalizedTrackers,
            ordinaryTrackedIds: this.ordinaryNodeIds.size,
            ordinaryItemCount: this.ordinaryNodeIds.size + this.ordinaryOverflowCount,
            backpressureDroppedEvents: this.backpressureDroppedEvents,
            detailSheddingActive: this.detailSheddingActive,
            estimatedActiveBytes,
            disposed: this.disposed
        });
    }

    /**
     * Switches the normalizer into detail-shedding mode when event channel volume
     * exceeds the configured detail budget. Drops high-frequency passing step
     * progress events while ALWAYS preserving failing/missing steps, phase reports,
     * scenario outcomes, and `session_finish`.
     */
    public enterDetailSheddingMode(reason: string): void {
        if (this.detailSheddingActive) {
            return;
        }
        this.detailSheddingActive = true;
        this.recordNormalizerDiagnostic('backpressure_applied', this.totalRawEvents, reason);
    }

    public isDetailSheddingActive(): boolean {
        return this.detailSheddingActive;
    }

    /**
     * Marks the underlying event channel as hard-truncated (for example, when a
     * runaway safety cap is exceeded or a rotated segment is missing) so session
     * finalization NEVER produces a false `passed` outcome from `exitCode === 0`.
     */
    public markChannelTruncated(reason: string): void {
        if (!this.channelTruncated) {
            this.channelTruncated = true;
            this.channelTruncatedReason = reason;
            this.recordNormalizerDiagnostic('channel_truncated', this.totalRawEvents, reason);
        }
    }

    /**
     * Consumes the next rotated segment number announced via `channel_rotate`, if any.
     */
    public consumePendingSegmentRotation(): number | undefined {
        const next = this.pendingSegmentRotation;
        this.pendingSegmentRotation = undefined;
        return next;
    }

    public dispose(): void {
        this.disposed = true;
        this.trackers.clear();
        this.finalizedOutcomes.clear();
        this.collectionErrors.length = 0;
        this.runtimeUnsupportedModes.length = 0;
        this.ordinaryNodeIds.clear();
        this.ordinaryOverflowCount = 0;
        this.lastOverflowOrdinaryNodeId = undefined;
        this.sessionReportedOrdinaryExecutedCount = undefined;
        this.sessionReportedOrdinaryCollectedCount = undefined;
        this.deselectedBddNodeIds.clear();
        this.deselectedBddTotalCount = 0;
        this.deselectedBddSampleTruncated = false;
        this.deselectedOrdinaryCount = 0;
        this.nodeIdByRef.clear();
        this.normalizerDiagnostics.length = 0;
        this.pendingSegmentRotation = undefined;
        this.parser.flush();
    }

    private recordNormalizerDiagnostic(code: PytestBddStreamDiagnosticCode, seq: number, message: string): void {
        if (this.normalizerDiagnostics.length < MAX_PYTEST_STREAM_DIAGNOSTICS) {
            this.normalizerDiagnostics.push(Object.freeze({ code, lineNumber: seq, message }));
        }
    }

    private resolveEventNodeId(
        data: Readonly<Record<string, unknown>>,
        seq: number,
        eventName: PytestBddReporterEventType,
        reportInvalid: boolean = false
    ): string | undefined {
        if (data.nodeidUnrepresentable === true) {
            if (reportInvalid) {
                const chars = typeof data.nodeidCharLength === 'number' ? data.nodeidCharLength : 0;
                const bytes = typeof data.nodeidUtf8ByteLength === 'number' ? data.nodeidUtf8ByteLength : 0;
                this.recordNormalizerDiagnostic(
                    'invalid_nodeid',
                    seq,
                    `Dropped ${eventName}: ${formatUnrepresentablePytestNodeIdReason(chars, bytes)}`
                );
            }
            return undefined;
        }
        if (typeof data.nodeRef === 'string') {
            const ref = data.nodeRef.trim();
            if (PYTEST_NODE_REF_RE.test(ref)) {
                const mapped = this.nodeIdByRef.get(ref);
                if (mapped) {
                    return mapped;
                }
            }
            if (reportInvalid) {
                this.recordNormalizerDiagnostic(
                    'invalid_nodeid',
                    seq,
                    `Dropped ${eventName} with unregistered nodeRef.`
                );
            }
            return undefined;
        }
        const validation = validatePytestNodeId(data.nodeid);
        if (!validation.ok) {
            if (reportInvalid && typeof data.nodeid === 'string' && data.nodeid.trim()) {
                this.recordNormalizerDiagnostic(
                    'invalid_nodeid',
                    seq,
                    `Dropped ${eventName}: ${validation.message}`
                );
            }
            return undefined;
        }
        return validation.nodeid;
    }

    /**
     * Feeds a raw NDJSON chunk from the dedicated events channel and returns all
     * emitted `NormalizedExecutionEvent`s.
     */
    public feedChunk(chunk: string): NormalizedExecutionEvent[] {
        const envelopes = this.parser.feedChunk(chunk);
        const emitted: NormalizedExecutionEvent[] = [];
        for (const env of envelopes) {
            emitted.push(...this.processEnvelope(env));
        }
        return emitted;
    }

    /**
     * Processes a single parsed `PytestBddRawEventEnvelope` and returns zero or
     * more `NormalizedExecutionEvent`s.
     */
    public processEnvelope(envelope: PytestBddRawEventEnvelope): NormalizedExecutionEvent[] {
        this.totalRawEvents++;
        const { event, data, ts } = envelope;
        const out: NormalizedExecutionEvent[] = [];

        if (event === 'session_start') {
            this.sessionStartSeen = true;
            if (this.expectedChannelNonce !== undefined) {
                const receivedNonce = typeof data.channelNonce === 'string' ? data.channelNonce.trim() : '';
                if (receivedNonce !== this.expectedChannelNonce) {
                    this.channelNonceValid = false;
                    this.recordNormalizerDiagnostic(
                        'channel_nonce_mismatch',
                        envelope.seq,
                        'pytest-bdd event channel failed per-invocation nonce verification.'
                    );
                }
            }
            if (typeof data.pytestVersion === 'string') {
                this.pytestVersion = sanitizeUntrustedTextField(data.pytestVersion, 64) || undefined;
            }
            if (typeof data.pytestBddVersion === 'string') {
                this.pytestBddVersion = sanitizeUntrustedTextField(data.pytestBddVersion, 64) || undefined;
            }
            const verSummary = this.pytestBddVersion
                ? `pytest-bdd ${this.pytestBddVersion}${this.pytestVersion ? ` / pytest ${this.pytestVersion}` : ''}`
                : this.pytestVersion
                  ? `pytest ${this.pytestVersion}`
                  : undefined;
            if (verSummary) {
                out.push({
                    type: 'run_metadata_updated',
                    runId: this.runId,
                    frameworkVersion: verSummary
                });
            }
            return out;
        }

        if (event === 'node_register') {
            const ref = typeof data.nodeRef === 'string' ? data.nodeRef.trim() : '';
            const validation = validatePytestNodeId(data.nodeid);
            if (!PYTEST_NODE_REF_RE.test(ref) || !validation.ok) {
                this.recordNormalizerDiagnostic(
                    'invalid_nodeid',
                    envelope.seq,
                    validation.ok
                        ? 'Dropped node_register with invalid nodeRef.'
                        : `Dropped node_register: ${validation.message}`
                );
                return out;
            }
            if (this.nodeIdByRef.size < MAX_REGISTERED_NODE_REFS || this.nodeIdByRef.has(ref)) {
                this.nodeIdByRef.set(ref, validation.nodeid);
            }
            return out;
        }

        if (event === 'channel_compacted') {
            const rawReason = typeof data.reason === 'string'
                ? sanitizeUntrustedTextField(data.reason, 200)
                : '';
            const msg = rawReason
                ? `pytest-bdd reporter compacted passing step details (${rawReason}); preserving all failures, phase outcomes, and session_finish.`
                : 'pytest-bdd reporter compacted passing step details after exceeding detail budget; preserving all failures, phase outcomes, and session_finish.';
            this.enterDetailSheddingMode(msg);
            return out;
        }

        if (event === 'channel_rotate') {
            const nextSeg = data.nextSegment;
            if (typeof nextSeg === 'number' && Number.isInteger(nextSeg) && nextSeg >= 1 && nextSeg <= 64) {
                this.pendingSegmentRotation = nextSeg;
            }
            return out;
        }

        if (event === 'unsupported_mode') {
            if (Array.isArray(data.modes)) {
                for (const entry of data.modes) {
                    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
                        continue;
                    }
                    const rec = entry as Record<string, unknown>;
                    const plugin = typeof rec.plugin === 'string' ? rec.plugin.trim() : '';
                    const option = typeof rec.option === 'string' ? rec.option.trim() : '';
                    const reason = typeof rec.reason === 'string' ? rec.reason.trim() : '';
                    if (!plugin && !option) {
                        continue;
                    }
                    const dup = this.runtimeUnsupportedModes.some(
                        m => m.plugin === plugin && m.option === option
                    );
                    if (!dup) {
                        this.runtimeUnsupportedModes.push(
                            Object.freeze({
                                plugin: plugin || 'pytest-plugin',
                                option: option || 'runtime',
                                reason: reason || `Unsupported runtime mode active (${plugin || option}).`
                            })
                        );
                    }
                }
            }
            return out;
        }

        if (event === 'collection_error') {
            const nodeid = sanitizeUntrustedTextField(data.nodeid, MAX_NODEID_CHARS);
            const err = sanitizeIncomingError(data.error) ?? {
                message: `Collection failed for ${nodeid || '<unknown>'}`,
                isHookOrProcessError: true
            };
            if (this.collectionErrors.length < MAX_COLLECTION_ERRORS) {
                this.collectionErrors.push(
                    Object.freeze({
                        nodeid,
                        outcome: 'failed',
                        durationSec: sanitizeDurationSec(data.durationSec) ?? null,
                        error: { ...err, isHookOrProcessError: true }
                    })
                );
            }
            return out;
        }

        if (event === 'deselected') {
            const seenInEvent = new Set<string>();
            let newUniqueInEvent = 0;
            let dupFromPriorEvents = 0;
            if (Array.isArray(data.bddNodeIds)) {
                for (const id of data.bddNodeIds) {
                    const safeId = validateSafeEventNodeId(id);
                    if (!safeId || seenInEvent.has(safeId)) {
                        continue;
                    }
                    seenInEvent.add(safeId);
                    if (this.deselectedBddNodeIds.has(safeId)) {
                        dupFromPriorEvents++;
                    } else {
                        newUniqueInEvent++;
                        if (this.deselectedBddNodeIds.size < MAX_DESELECTED_TRACKED) {
                            this.deselectedBddNodeIds.add(safeId);
                        }
                    }
                }
            }
            const reportedBddCount =
                typeof data.bddCount === 'number' && Number.isFinite(data.bddCount) && data.bddCount >= 0
                    ? Math.floor(data.bddCount)
                    : undefined;
            const bddDelta =
                reportedBddCount !== undefined
                    ? Math.max(newUniqueInEvent, Math.max(0, reportedBddCount - dupFromPriorEvents))
                    : newUniqueInEvent;
            this.deselectedBddTotalCount += bddDelta;
            if (
                data.bddSampleTruncated === true ||
                (reportedBddCount !== undefined && reportedBddCount > seenInEvent.size) ||
                this.deselectedBddTotalCount > this.deselectedBddNodeIds.size
            ) {
                this.deselectedBddSampleTruncated = true;
            }
            if (typeof data.ordinaryCount === 'number' && Number.isFinite(data.ordinaryCount) && data.ordinaryCount > 0) {
                this.deselectedOrdinaryCount += Math.floor(data.ordinaryCount);
            }
            return out;
        }

        if (event === 'bdd_scenario_start') {
            const nodeid = this.resolveEventNodeId(data, envelope.seq, event, true);
            if (!nodeid) {
                return out;
            }
            const tracker = this.getOrCreateTracker(nodeid);
            tracker.hasBddHookActivity = true;
            if (typeof data.featurePath === 'string') {
                tracker.featurePath = data.featurePath;
            }
            if (typeof data.featureName === 'string') {
                tracker.featureName = sanitizeUntrustedTextField(data.featureName, MAX_LABEL_CHARS);
            }
            if (typeof data.scenarioName === 'string') {
                tracker.scenarioName = sanitizeUntrustedTextField(data.scenarioName, MAX_LABEL_CHARS);
            }
            if (typeof data.scenarioLine === 'number' && data.scenarioLine > 0) {
                tracker.scenarioLine = data.scenarioLine;
            }
            if (Array.isArray(data.tags)) {
                tracker.tags = data.tags
                    .slice(0, MAX_TAGS_PER_SCENARIO)
                    .map(t => sanitizeUntrustedTextField(t, 120))
                    .filter(Boolean);
            }
            out.push(...this.ensureScenarioStarted(tracker, ts));
            return out;
        }

        if (event === 'bdd_step_start') {
            const nodeid = this.resolveEventNodeId(data, envelope.seq, event);
            if (!nodeid) {
                return out;
            }
            const tracker = this.getOrCreateTracker(nodeid);
            tracker.hasBddHookActivity = true;
            out.push(...this.ensureScenarioStarted(tracker, ts));
            if (this.detailSheddingActive) {
                this.backpressureDroppedEvents++;
                return out;
            }
            if (tracker.stepEventsEmitted >= this.maxStepEventsPerScenario) {
                this.backpressureDroppedEvents++;
                if (!tracker.stepBackpressureWarned) {
                    tracker.stepBackpressureWarned = true;
                    this.recordNormalizerDiagnostic(
                        'backpressure_applied',
                        envelope.seq,
                        `Step event cap (${this.maxStepEventsPerScenario}) reached for '${nodeid}'; shedding intermediate non-failing step progress while preserving failures and terminal outcomes.`
                    );
                }
                return out;
            }
            tracker.stepEventsEmitted++;
            const stepIndex = typeof data.stepIndex === 'number' && Number.isFinite(data.stepIndex) && data.stepIndex >= 0 ? Math.floor(data.stepIndex) : 0;
            const scSensitiveValues = extractSensitiveExampleValues(
                tracker.resolved?.exampleColumns,
                tracker.resolved?.exampleValues
            );
            const stepText = redactSensitiveExampleValuesInText(
                sanitizeUntrustedTextField(data.stepText, MAX_STEP_TEXT_CHARS),
                scSensitiveValues
            );
            const keyword = typeof data.keyword === 'string' ? sanitizeUntrustedTextField(data.keyword, 64) || undefined : undefined;
            const stepLine = typeof data.stepLine === 'number' && data.stepLine > 0 ? Math.floor(data.stepLine) : undefined;
            const locUri = tracker.resolved?.featureUri ?? toSafeSourceUri(tracker.featurePath, this.workspaceRootUri);
            const location: SourceLocationRef | undefined =
                locUri && stepLine !== undefined
                    ? { uri: locUri, line: stepLine }
                    : undefined;
            const stepOrigin = resolveIncomingStepOrigin(data);
            out.push({
                type: 'step_started',
                runId: this.runId,
                scenarioId: tracker.scenarioId,
                stepId: `${tracker.scenarioId}#step:${stepIndex}`,
                index: stepIndex,
                ...(keyword ? { keyword } : {}),
                text: stepText,
                ...(location ? { location } : {}),
                timestamp: ts,
                ...(stepOrigin.origin ? { origin: stepOrigin.origin } : {}),
                ...(stepOrigin.isBackground !== undefined ? { isBackground: stepOrigin.isBackground } : {})
            });
            return out;
        }

        if (event === 'bdd_step_end' || event === 'bdd_step_missing') {
            const nodeid = this.resolveEventNodeId(data, envelope.seq, event);
            if (!nodeid) {
                return out;
            }
            const tracker = this.getOrCreateTracker(nodeid);
            tracker.hasBddHookActivity = true;
            out.push(...this.ensureScenarioStarted(tracker, ts));
            const stepIndex = typeof data.stepIndex === 'number' && Number.isFinite(data.stepIndex) && data.stepIndex >= 0 ? Math.floor(data.stepIndex) : 0;
            const scSensitiveValues = extractSensitiveExampleValues(
                tracker.resolved?.exampleColumns,
                tracker.resolved?.exampleValues
            );
            const stepText = redactSensitiveExampleValuesInText(
                sanitizeUntrustedTextField(data.stepText, MAX_STEP_TEXT_CHARS),
                scSensitiveValues
            );
            const keyword = typeof data.keyword === 'string' ? sanitizeUntrustedTextField(data.keyword, 64) || undefined : undefined;
            const stepLine = typeof data.stepLine === 'number' && data.stepLine > 0 ? Math.floor(data.stepLine) : undefined;
            const durationSec = sanitizeDurationSec(data.durationSec);
            const durationMs = durationSec !== undefined ? Math.round(durationSec * 1000) : undefined;
            const timingSource: TimingProvenance =
                durationMs !== undefined ? 'framework' : 'unavailable';

            const implUri = typeof data.implFile === 'string' ? toSafeSourceUri(data.implFile, this.workspaceRootUri) : undefined;
            const implLocation: SourceLocationRef | undefined =
                implUri && typeof data.implLine === 'number' && Number.isFinite(data.implLine) && data.implLine > 0
                    ? {
                          uri: implUri,
                          line: Math.floor(data.implLine),
                          displayPath: path.basename(data.implFile as string)
                      }
                    : undefined;
            const safeImplName = typeof data.implName === 'string' ? sanitizeUntrustedTextField(data.implName, 200) || undefined : undefined;
            const locUri = tracker.resolved?.featureUri ?? toSafeSourceUri(tracker.featurePath, this.workspaceRootUri);
            const location: SourceLocationRef | undefined =
                locUri && stepLine !== undefined
                    ? { uri: locUri, line: stepLine }
                    : undefined;
            const rawErr = sanitizeIncomingError(data.error);
            const isMissing = event === 'bdd_step_missing';
            const rawStatus = typeof data.status === 'string' ? data.status.trim().toLowerCase() : '';
            const status = isMissing
                ? 'errored'
                : rawStatus === 'passed'
                  ? 'passed'
                  : rawStatus === 'skipped'
                    ? 'skipped'
                    : 'failed';
            const isFailingStep = status === 'failed' || status === 'errored';
            if (isFailingStep) {
                tracker.hadStepFailure = true;
            } else if (this.detailSheddingActive) {
                // Shed non-failing step details when channel-wide detail compaction is active; never drop failures
                this.backpressureDroppedEvents++;
                return out;
            } else if (tracker.stepEventsEmitted >= this.maxStepEventsPerScenario) {
                // Shed passing/skipped step progress beyond per-scenario cap; never drop failing or missing steps
                this.backpressureDroppedEvents++;
                if (!tracker.stepBackpressureWarned) {
                    tracker.stepBackpressureWarned = true;
                    this.recordNormalizerDiagnostic(
                        'backpressure_applied',
                        envelope.seq,
                        `Step event cap (${this.maxStepEventsPerScenario}) reached for '${nodeid}'; shedding intermediate non-failing step events while preserving failures and terminal outcomes.`
                    );
                }
                return out;
            } else {
                tracker.stepEventsEmitted++;
            }
            const err: ExecutionError | undefined = rawErr
                ? {
                      ...rawErr,
                      phase: 'call',
                      failureOrigin: 'step',
                      ...(implLocation && !rawErr.location ? { location: implLocation } : {})
                  }
                : undefined;
            if (isFailingStep && err) {
                tracker.lastStepFailureError = err;
            }

            const stepOrigin = resolveIncomingStepOrigin(data);
            out.push({
                type: 'step_finished',
                runId: this.runId,
                scenarioId: tracker.scenarioId,
                stepId: `${tracker.scenarioId}#step:${stepIndex}`,
                index: stepIndex,
                ...(keyword ? { keyword } : {}),
                text: stepText,
                status,
                ...(durationMs !== undefined ? { durationMs } : {}),
                timingSource,
                endTime: ts,
                ...(location ? { location } : {}),
                ...(implLocation ? { implementationLocation: implLocation } : {}),
                ...(safeImplName ? { implementationName: safeImplName } : {}),
                ...(err ? { error: err } : {}),
                ...(stepOrigin.origin ? { origin: stepOrigin.origin } : {}),
                ...(stepOrigin.isBackground !== undefined ? { isBackground: stepOrigin.isBackground } : {})
            });
            return out;
        }

        if (event === 'bdd_scenario_end') {
            // Do NOT prematurely finalize `scenario_finished` here: pytest's authoritative
            // `call` + `teardown` phase reports determine the final scenario outcome!
            return out;
        }

        if (event === 'phase_report') {
            const nodeid = this.resolveEventNodeId(data, envelope.seq, event, true);
            const when = data.when as PytestExecutionPhase;
            const outcome = data.outcome as PytestRawOutcome;
            if (!nodeid || (when !== 'setup' && when !== 'call' && when !== 'teardown')) {
                return out;
            }
            if (outcome !== 'passed' && outcome !== 'failed' && outcome !== 'skipped') {
                return out;
            }

            const isOrdinary = Boolean(data.isOrdinary) && !Boolean(data.isBdd);
            const existingTracker = this.trackers.get(nodeid);
            const resolved = existingTracker?.resolved ?? this.resolveNodeId?.(nodeid);
            const isTrackedBdd = Boolean(
                existingTracker?.hasBddHookActivity || Boolean(data.isBdd) || resolved
            );

            if (!isTrackedBdd && (isOrdinary || !this.includeOrdinaryPytestItems)) {
                if (this.ordinaryNodeIds.has(nodeid)) {
                    return out;
                }
                if (this.ordinaryNodeIds.size < this.maxOrdinaryTrackedIds) {
                    this.ordinaryNodeIds.add(nodeid);
                    return out;
                }
                // Bounded overflow path: keep ordinaryNodeIds capped and count each distinct
                // ordinary test once rather than incrementing across setup/call/teardown phases.
                if (data.isFirstOrdinaryReport === true) {
                    if (nodeid !== this.lastOverflowOrdinaryNodeId) {
                        this.ordinaryOverflowCount++;
                        this.lastOverflowOrdinaryNodeId = nodeid;
                    }
                } else if (data.isFirstOrdinaryReport === false) {
                    // Subsequent phase of an already-counted ordinary item; do not increment
                } else if (nodeid !== this.lastOverflowOrdinaryNodeId) {
                    this.ordinaryOverflowCount++;
                    this.lastOverflowOrdinaryNodeId = nodeid;
                }
                return out;
            }

            const tracker = this.getOrCreateTracker(nodeid);
            out.push(...this.ensureScenarioStarted(tracker, ts));

            const error = outcome === 'failed' ? sanitizeIncomingError(data.error) : undefined;
            const phaseReport: PytestPhaseReport = {
                when,
                outcome,
                durationSec: sanitizeDurationSec(data.durationSec) ?? null,
                ...(typeof data.wasxfail === 'string'
                    ? { wasxfail: redactSensitiveFailureText(data.wasxfail) }
                    : {}),
                ...(data.strictXpass === true ? { strictXpass: true } : {}),
                ...(typeof data.skipReason === 'string'
                    ? { skipReason: redactSensitiveFailureText(data.skipReason) }
                    : {}),
                ...(error ? { error } : {})
            };
            tracker.reports.push(phaseReport);

            // Emit hook step event for failed setup/teardown phases so Inspector & Timeline surface them clearly
            if ((when === 'setup' || when === 'teardown') && outcome === 'failed') {
                const durMs =
                    phaseReport.durationSec !== null && phaseReport.durationSec !== undefined
                        ? Math.round(phaseReport.durationSec * 1000)
                        : undefined;
                const hookStepId = `${tracker.scenarioId}#hook:${when}`;
                const hookText = when === 'setup' ? 'Fixture setup' : 'Fixture teardown';
                out.push({
                    type: 'step_started',
                    runId: this.runId,
                    scenarioId: tracker.scenarioId,
                    stepId: hookStepId,
                    text: hookText,
                    timestamp: ts,
                    isHook: true,
                    hookKind: when
                });
                out.push({
                    type: 'step_finished',
                    runId: this.runId,
                    scenarioId: tracker.scenarioId,
                    stepId: hookStepId,
                    text: hookText,
                    status: 'errored',
                    ...(durMs !== undefined ? { durationMs: durMs } : {}),
                    timingSource: durMs !== undefined ? 'framework' : 'unavailable',
                    endTime: ts,
                    error: {
                        ...(error ?? { message: `${hookText} failed.` }),
                        isHookOrProcessError: true
                    },
                    isHook: true,
                    hookKind: when
                });
            }

            // Finalize the scenario ONLY once `teardown` report arrives so teardown errors
            // after a passing `call` ALWAYS produce an authoritative `'errored'` scenario outcome.
            if (when === 'teardown' && !tracker.finalized) {
                out.push(...this.finalizeTracker(tracker, ts));
            }
            return out;
        }

        if (event === 'session_finish') {
            this.sessionFinishedSeen = true;
            if (typeof data.exitStatus === 'number') {
                this.sessionExitStatus = data.exitStatus;
            }
            if (data.uncleanShutdown === true) {
                this.uncleanShutdown = true;
            }
            if (
                typeof data.ordinaryExecutedCount === 'number' &&
                Number.isFinite(data.ordinaryExecutedCount) &&
                data.ordinaryExecutedCount >= 0
            ) {
                this.sessionReportedOrdinaryExecutedCount = Math.floor(data.ordinaryExecutedCount);
            }
            const rawCollectedOrd =
                typeof data.ordinaryCollectedCount === 'number'
                    ? data.ordinaryCollectedCount
                    : data.ordinaryItemCount;
            if (
                typeof rawCollectedOrd === 'number' &&
                Number.isFinite(rawCollectedOrd) &&
                rawCollectedOrd >= 0
            ) {
                this.sessionReportedOrdinaryCollectedCount = Math.floor(rawCollectedOrd);
            }
            return out;
        }

        return out;
    }

    /**
     * Flushes any trailing buffered frame, finalizes any unclosed scenarios (marking
     * missing phases truthfully as `unknown` / `cancelled`, NEVER false `passed`),
     * and returns the reconciled session summary + final emitted events.
     */
    public finalizeSession(options: {
        readonly exitCode: number | null;
        readonly wasCancelled?: boolean;
        readonly wasInterrupted?: boolean;
        readonly processError?: ExecutionError;
    }): {
        readonly events: readonly NormalizedExecutionEvent[];
        readonly summary: PytestBddNormalizedSessionSummary;
    } {
        const events: NormalizedExecutionEvent[] = [];
        for (const trailing of this.parser.flush()) {
            events.push(...this.processEnvelope(trailing));
        }

        const now = Date.now();
        for (const tracker of this.trackers.values()) {
            if (!tracker.finalized) {
                events.push(
                    ...this.finalizeTracker(tracker, now, {
                        cancelled: options.wasCancelled,
                        interrupted: options.wasInterrupted
                    })
                );
            }
        }

        const parserDiagnostics = this.parser.getDiagnostics();
        const hasTruncatedTrailingLine = parserDiagnostics.some(d => d.code === 'truncated_trailing_line');
        const missingSessionFinish = this.sessionStartSeen && !this.sessionFinishedSeen;
        const streamIncomplete =
            this.channelTruncated ||
            missingSessionFinish ||
            this.uncleanShutdown ||
            hasTruncatedTrailingLine;
        const streamIncompleteReason = this.channelTruncated
            ? (this.channelTruncatedReason || 'pytest-bdd event channel was truncated after exceeding hard transport limits.')
            : this.uncleanShutdown
              ? 'pytest-bdd reporter detected an unclean session shutdown before completion.'
              : hasTruncatedTrailingLine
                ? 'pytest-bdd event channel ended with a truncated trailing event frame.'
                : missingSessionFinish
                  ? 'pytest-bdd event channel ended without a session_finish event; terminal outcomes may be incomplete.'
                  : undefined;

        const caseOutcomesList = Array.from(this.finalizedOutcomes.values());
        const effectiveExitCode = options.exitCode ?? this.sessionExitStatus ?? null;
        const runOutcome = normalizePytestRunOutcome({
            exitCode: effectiveExitCode,
            expectedCaseCount: this.expectedCaseCount,
            cases: caseOutcomesList,
            collectionErrors: this.collectionErrors,
            deselectedCount: this.deselectedBddTotalCount,
            wasCancelled: options.wasCancelled,
            wasInterrupted: options.wasInterrupted,
            processError: options.processError,
            streamIncomplete,
            ...(streamIncompleteReason ? { streamIncompleteReason } : {})
        });

        const combinedDiagnostics = Object.freeze([
            ...this.normalizerDiagnostics,
            ...parserDiagnostics
        ].slice(0, MAX_PYTEST_STREAM_DIAGNOSTICS));
        const malformedNormalizerDiagnostics = this.normalizerDiagnostics.filter(
            d => d.code !== 'backpressure_applied'
        ).length;
        const totalMalformed = this.parser.getDiagnosticCount() + malformedNormalizerDiagnostics;
        const effectiveNonceValid =
            this.expectedChannelNonce === undefined
                ? true
                : (this.sessionStartSeen ? this.channelNonceValid : this.totalRawEvents === 0);
        const outcomesRecord: Record<string, NormalizedPytestCaseOutcome> = {};
        for (const [k, v] of this.finalizedOutcomes.entries()) {
            outcomesRecord[k] = v;
        }

        const liveOrdinaryCount = this.ordinaryNodeIds.size + this.ordinaryOverflowCount;
        const authoritativeOrdinaryCount =
            this.sessionFinishedSeen && this.sessionReportedOrdinaryExecutedCount !== undefined
                ? this.sessionReportedOrdinaryExecutedCount
                : liveOrdinaryCount;
        const ordinaryItemCountPartial = this.ordinaryOverflowCount > 0 && !this.sessionFinishedSeen;

        const summary: PytestBddNormalizedSessionSummary = Object.freeze({
            ...(this.pytestVersion ? { pytestVersion: this.pytestVersion } : {}),
            ...(this.pytestBddVersion ? { pytestBddVersion: this.pytestBddVersion } : {}),
            ...(this.sessionExitStatus !== undefined ? { sessionExitStatus: this.sessionExitStatus } : {}),
            sessionFinishedSeen: this.sessionFinishedSeen,
            channelNonceValid: effectiveNonceValid,
            detailSheddingActive: this.detailSheddingActive,
            totalRawEvents: this.totalRawEvents,
            malformedEventCount: totalMalformed,
            backpressureDroppedEvents: this.backpressureDroppedEvents,
            streamDiagnostics: combinedDiagnostics,
            bddCaseCount: this.finalizedOutcomes.size,
            ordinaryItemCount: authoritativeOrdinaryCount,
            ...(this.sessionReportedOrdinaryCollectedCount !== undefined
                ? { ordinaryCollectedCount: this.sessionReportedOrdinaryCollectedCount }
                : {}),
            ordinaryItemCountPartial,
            deselectedBddCount: this.deselectedBddTotalCount,
            deselectedBddSampleTruncated: this.deselectedBddSampleTruncated,
            deselectedOrdinaryCount: this.deselectedOrdinaryCount,
            collectionErrors: Object.freeze([...this.collectionErrors]),
            runtimeUnsupportedModes: Object.freeze([...this.runtimeUnsupportedModes]),
            caseOutcomesByNodeId: Object.freeze(outcomesRecord),
            runOutcome
        });

        return { events: Object.freeze(events), summary };
    }

    private getOrCreateTracker(nodeid: string): NodeCaseTracker {
        let tracker = this.trackers.get(nodeid);
        if (!tracker) {
            const resolved = this.resolveNodeId?.(nodeid);
            tracker = {
                nodeid,
                scenarioId: resolved?.scenarioId ?? nodeid,
                resolved,
                started: false,
                finalized: false,
                reports: [],
                hasBddHookActivity: false,
                hadStepFailure: false,
                stepEventsEmitted: 0,
                stepBackpressureWarned: false
            };
            this.trackers.set(nodeid, tracker);
        }
        return tracker;
    }

    private ensureScenarioStarted(
        tracker: NodeCaseTracker,
        ts: number
    ): NormalizedExecutionEvent[] {
        if (tracker.started) {
            return [];
        }
        tracker.started = true;
        tracker.startTs = ts;
        const nodeMeta = extractPytestNodeIdDisplayMeta(tracker.nodeid);
        const runtimeNodeId = tracker.resolved?.runtimeNodeId ?? tracker.nodeid;
        const customParameterId = tracker.resolved?.customParameterId ?? nodeMeta.customParameterId;
        const bindingName = tracker.resolved?.bindingName ?? nodeMeta.bindingName;
        return [
            {
                type: 'scenario_started',
                runId: this.runId,
                scenarioId: tracker.scenarioId,
                ...(tracker.resolved?.testItemId ? { testItemId: tracker.resolved.testItemId } : {}),
                ...(tracker.resolved?.featureId ? { featureId: tracker.resolved.featureId } : {}),
                ...(tracker.resolved?.featureName ?? tracker.featureName
                    ? { featureName: tracker.resolved?.featureName ?? tracker.featureName }
                    : {}),
                ...(tracker.resolved?.featureUri ?? toSafeSourceUri(tracker.featurePath, this.workspaceRootUri)
                    ? { featureUri: tracker.resolved?.featureUri ?? toSafeSourceUri(tracker.featurePath, this.workspaceRootUri) }
                    : {}),
                ...(tracker.resolved?.ruleName ? { ruleName: tracker.resolved.ruleName } : {}),
                ...(tracker.resolved?.outlineScenarioId ? { outlineScenarioId: tracker.resolved.outlineScenarioId } : {}),
                ...(tracker.resolved?.scenarioName ?? tracker.scenarioName
                    ? { scenarioName: tracker.resolved?.scenarioName ?? tracker.scenarioName }
                    : {}),
                ...(tracker.resolved?.line ?? tracker.scenarioLine
                    ? { line: tracker.resolved?.line ?? tracker.scenarioLine }
                    : {}),
                ...(tracker.resolved?.isOutlineExample !== undefined
                    ? { isOutlineExample: tracker.resolved.isOutlineExample }
                    : {}),
                ...(tracker.resolved?.exampleId ? { exampleId: tracker.resolved.exampleId } : {}),
                ...(tracker.resolved?.exampleGroup ? { exampleGroup: tracker.resolved.exampleGroup } : {}),
                ...(tracker.resolved?.exampleGroupIndex !== undefined
                    ? { exampleGroupIndex: tracker.resolved.exampleGroupIndex }
                    : {}),
                ...(tracker.resolved?.exampleGroupLine !== undefined
                    ? { exampleGroupLine: tracker.resolved.exampleGroupLine }
                    : {}),
                ...(tracker.resolved?.exampleRowIndex !== undefined
                    ? { exampleRowIndex: tracker.resolved.exampleRowIndex }
                    : {}),
                ...(tracker.resolved?.exampleLabel ? { exampleLabel: tracker.resolved.exampleLabel } : {}),
                ...(tracker.resolved?.exampleRowValues ? { exampleRowValues: tracker.resolved.exampleRowValues } : {}),
                ...(tracker.resolved?.exampleColumns ? { exampleColumns: [...tracker.resolved.exampleColumns] } : {}),
                ...(tracker.resolved?.exampleValues ? { exampleValues: [...tracker.resolved.exampleValues] } : {}),
                ...(tracker.resolved?.tags ?? tracker.tags
                    ? { tags: tracker.resolved?.tags ?? tracker.tags }
                    : {}),
                runtimeNodeId,
                ...(customParameterId ? { customParameterId } : {}),
                ...(bindingName ? { bindingName } : {}),
                timestamp: ts
            }
        ];
    }

    private finalizeTracker(
        tracker: NodeCaseTracker,
        ts: number,
        flags?: { readonly cancelled?: boolean; readonly interrupted?: boolean }
    ): NormalizedExecutionEvent[] {
        if (tracker.finalized) {
            return [];
        }
        tracker.finalized = true;

        const outcome = normalizePytestCaseOutcome({
            reports: tracker.reports,
            cancelled: flags?.cancelled,
            interrupted: flags?.interrupted
        });
        this.finalizedOutcomes.set(tracker.nodeid, outcome);

        const timingSource: TimingProvenance =
            outcome.timingSource === 'framework'
                ? 'framework'
                : outcome.timingSource === 'observed'
                  ? 'observed'
                  : outcome.timingSource === 'mixed'
                    ? 'estimated'
                    : 'unavailable';

        const outcomeAnnotation: ExecutionOutcomeAnnotation | undefined =
            outcome.detail === 'xfail'
                ? 'xfail'
                : outcome.detail === 'xpass'
                  ? 'xpass'
                  : outcome.detail === 'xpass_strict'
                    ? 'strict_xpass'
                    : outcome.detail === 'deselected'
                      ? 'deselected'
                      : outcome.detail === 'interrupted'
                        ? 'interrupted'
                        : undefined;

        const failurePhase =
            outcome.detail === 'setup_error'
                ? 'setup'
                : outcome.detail === 'teardown_error'
                  ? 'teardown'
                  : outcome.detail === 'collection_error'
                    ? 'collection'
                    : outcome.detail === 'failed' || outcome.detail === 'xpass_strict'
                      ? 'call'
                      : undefined;
        let failureOrigin: ExecutionFailureOrigin | undefined;
        if (failurePhase === 'setup') {
            failureOrigin = 'setup';
        } else if (failurePhase === 'teardown') {
            failureOrigin = 'teardown';
        } else if (failurePhase === 'collection') {
            failureOrigin = 'collection';
        } else if (failurePhase === 'call') {
            failureOrigin = tracker.hadStepFailure ? 'step' : 'scenario_body';
        }

        const baseError = outcome.error;
        const stepFailureError =
            failurePhase === 'call' && tracker.hadStepFailure ? tracker.lastStepFailureError : undefined;
        let resolvedError: ExecutionError | undefined = baseError;
        if (
            stepFailureError &&
            (!baseError || isVisualDiffGuideOnlyText(baseError.message) || baseError.message === 'pytest failure')
        ) {
            const stepSummary = pickFirstUsefulSummaryLine(stepFailureError.message);
            if (stepSummary) {
                const effType = baseError?.exceptionType ?? stepFailureError.exceptionType;
                const formattedMsg =
                    effType && !stepSummary.startsWith(effType)
                        ? `${effType}: ${stepSummary}`
                        : stepSummary;
                resolvedError = {
                    ...(baseError ?? stepFailureError),
                    message: formattedMsg,
                    ...(effType ? { exceptionType: effType } : {}),
                    ...(baseError?.stackTrace ?? stepFailureError.stackTrace
                        ? { stackTrace: baseError?.stackTrace ?? stepFailureError.stackTrace }
                        : {}),
                    ...(baseError?.location ?? stepFailureError.location
                        ? { location: baseError?.location ?? stepFailureError.location }
                        : {})
                };
            }
        }

        const annotatedError: ExecutionError | undefined = resolvedError
            ? {
                  ...resolvedError,
                  ...(failurePhase ? { phase: failurePhase } : {}),
                  ...(failureOrigin ? { failureOrigin } : {})
              }
            : undefined;

        // Compact finalized tracker immediately so completed scenarios in large runs
        // do not retain duplicate phase reports, resolved descriptors, or tag arrays.
        tracker.reports.length = 0;
        tracker.lastStepFailureError = undefined;
        tracker.resolved = undefined;
        tracker.tags = undefined;
        tracker.featurePath = undefined;
        tracker.featureName = undefined;
        tracker.scenarioName = undefined;

        return [
            {
                type: 'scenario_finished',
                runId: this.runId,
                scenarioId: tracker.scenarioId,
                status: outcome.status,
                ...(outcome.durationMs !== undefined ? { durationMs: outcome.durationMs } : {}),
                timingSource,
                timingComplete: outcome.timingComplete,
                endTime: ts,
                ...(annotatedError ? { error: annotatedError } : {}),
                ...(outcome.skipReason ? { skipReason: outcome.skipReason } : {}),
                ...(outcomeAnnotation ? { outcomeAnnotation } : {}),
                ...(failurePhase ? { failurePhase } : {}),
                ...(failureOrigin ? { failureOrigin } : {})
            }
        ];
    }
}
