import { InspectorTab, InspectorUiState } from '../models';
import { isAllowedOpenFileUri } from '../../webview/security';
import {
    DEFAULT_MAX_WEBVIEW_PAYLOAD_BYTES,
    MAX_WEBVIEW_URI_LENGTH,
    WEBVIEW_PROTOCOL_VERSION,
    hasControlChars,
    hasOnlyAllowedKeys,
    isPlainRecord,
    isValidProtocolVersion,
    isWithinPayloadSizeLimit,
    validateBoundedId,
    validateBoundedLine
} from '../../webview/messagingPrimitives';
import { InspectorHostMessage, InspectorScenarioView, InspectorSnapshot, InspectorWebviewMessage } from './types';

export const INSPECTOR_PROTOCOL_VERSION = WEBVIEW_PROTOCOL_VERSION;
export const MAX_INSPECTOR_PAYLOAD_BYTES = DEFAULT_MAX_WEBVIEW_PAYLOAD_BYTES;

export type InspectorWebviewMessageType = InspectorWebviewMessage['type'];

export const ALLOWED_INSPECTOR_MESSAGE_TYPES: ReadonlySet<InspectorWebviewMessageType> = new Set([
    'ready',
    'selectRun',
    'selectCompareRun',
    'selectTab',
    'selectScenario',
    'syncUiState',
    'toggleOutput',
    'openSource',
    'openStepImplementation',
    'resolveStepImpl',
    'requestScenarioDetail',
    'requestRunOutput',
    'copyText',
    'rerunScenario',
    'rerunFailed',
    'rerunRun',
    'debugScenario',
    'exportMarkdown',
    'openTestingView',
    'openExecutionSidebar',
    'openNativeOutput',
    'openManageTrust',
    'openDiagnostics',
    'openExecutionSettings'
]);

/**
 * Explicit allowlist mapping host-navigation webview message types to exact
 * VS Code command identifiers so untrusted webviews can never invoke arbitrary
 * workbench commands.
 */
export const ALLOWED_INSPECTOR_HOST_COMMANDS: Readonly<Record<
    'openTestingView' | 'openExecutionSidebar' | 'openNativeOutput' | 'openManageTrust' | 'openDiagnostics' | 'openExecutionSettings',
    string
>> = Object.freeze({
    openTestingView: 'workbench.view.testing.focus',
    openExecutionSidebar: 'workbench.view.extension.gherkinExecution',
    openNativeOutput: 'testing.showMostRecentOutput',
    openManageTrust: 'workbench.trust.manage',
    openDiagnostics: 'gherkinPowerTools.diagnoseWorkspace',
    openExecutionSettings: 'workbench.action.openSettings'
});

const VALID_TABS = new Set<InspectorTab>(['overview', 'timeline', 'failures']);
const VALID_MAP_VIEWS = new Set(['auto', 'list', 'grid', 'features']);
const VALID_MAP_SORTS = new Set(['default', 'slowest', 'failures', 'name']);
const VALID_FEATURE_SORTS = new Set(['default', 'failures', 'slowest', 'passRate', 'name']);
const VALID_FAILED_VIEWS = new Set(['auto', 'grouped', 'scenarios']);
const VALID_PERF_VIEWS = new Set(['cumulative', 'scenarios', 'steps']);
const VALID_TIMELINE_SORTS = new Set(['order', 'slowest', 'failures', 'name']);
const VALID_OUTPUT_SCOPES = new Set(['run', 'scenario']);
const VALID_STATUS_FILTERS = new Set(['all', 'passed', 'failed', 'running', 'pending', 'skipped', 'not_executed', 'unknown', 'cancelled']);

const MAX_RUN_ID_LENGTH = 256;
const MAX_ENTITY_ID_LENGTH = 512;
const MAX_COPY_TEXT_LENGTH = 200_000;
const MAX_COPY_LABEL_LENGTH = 64;
const MAX_FILTER_STRING_LENGTH = 256;

const NO_ARG_KEYS = new Set(['protocolVersion', 'type']);
const RUN_ID_KEYS = new Set(['protocolVersion', 'type', 'runId']);
const COMPARE_RUN_KEYS = new Set(['protocolVersion', 'type', 'compareRunId']);
const SELECT_TAB_KEYS = new Set(['protocolVersion', 'type', 'tab', 'scenarioId', 'stepId']);
const SELECT_SCENARIO_KEYS = new Set(['protocolVersion', 'type', 'scenarioId', 'tab', 'stepId']);
const SYNC_UI_KEYS = new Set(['protocolVersion', 'type', 'uiState']);
const TOGGLE_OUTPUT_KEYS = new Set(['protocolVersion', 'type', 'showOutput']);
const OPEN_SOURCE_KEYS = new Set(['protocolVersion', 'type', 'uri', 'line']);
const STEP_TARGET_KEYS = new Set(['protocolVersion', 'type', 'runId', 'scenarioId', 'stepId']);
const REQUEST_SCENARIO_DETAIL_KEYS = new Set(['protocolVersion', 'type', 'runId', 'revision', 'scenarioId']);
const REQUEST_RUN_OUTPUT_KEYS = new Set(['protocolVersion', 'type', 'runId', 'revision']);
const COPY_TEXT_KEYS = new Set(['protocolVersion', 'type', 'text', 'label']);
const SCENARIO_TARGET_KEYS = new Set(['protocolVersion', 'type', 'runId', 'scenarioId']);

export interface ValidateInspectorMessageOptions {
    /** When true, rejects messages that omit `protocolVersion`. */
    requireProtocolVersion?: boolean;
}

/**
 * Strictly validates untrusted messages posted from the Execution Inspector
 * webview before executing any extension host action. Enforces protocol version,
 * total payload size, message type allowlist, strict allowed keys, bounded IDs
 * without control characters, and allowlisted URI schemes.
 */
export function validateInspectorMessage(
    raw: unknown,
    options: ValidateInspectorMessageOptions = {}
): InspectorWebviewMessage | undefined {
    if (!isPlainRecord(raw)) {
        return undefined;
    }
    if (!isWithinPayloadSizeLimit(raw, MAX_INSPECTOR_PAYLOAD_BYTES)) {
        return undefined;
    }
    if (!isValidProtocolVersion(raw.protocolVersion, options.requireProtocolVersion)) {
        return undefined;
    }
    if (typeof raw.type !== 'string' || !ALLOWED_INSPECTOR_MESSAGE_TYPES.has(raw.type as InspectorWebviewMessageType)) {
        return undefined;
    }

    const protocolVersion = raw.protocolVersion === INSPECTOR_PROTOCOL_VERSION
        ? INSPECTOR_PROTOCOL_VERSION
        : undefined;
    const withVersion = <T extends InspectorWebviewMessage>(message: T): T =>
        protocolVersion ? { protocolVersion, ...message } : message;

    switch (raw.type) {
        case 'ready':
        case 'openTestingView':
        case 'openExecutionSidebar':
        case 'openNativeOutput':
        case 'openManageTrust':
        case 'openDiagnostics':
        case 'openExecutionSettings':
            if (!hasOnlyAllowedKeys(raw, NO_ARG_KEYS)) {
                return undefined;
            }
            return withVersion({ type: raw.type });

        case 'selectRun':
        case 'rerunFailed':
        case 'rerunRun':
        case 'exportMarkdown': {
            if (!hasOnlyAllowedKeys(raw, RUN_ID_KEYS)) {
                return undefined;
            }
            const runId = validateBoundedId(raw.runId, MAX_RUN_ID_LENGTH);
            if (!runId) {
                return undefined;
            }
            return withVersion({ type: raw.type, runId });
        }

        case 'selectCompareRun': {
            if (!hasOnlyAllowedKeys(raw, COMPARE_RUN_KEYS)) {
                return undefined;
            }
            const compareRunId = validateBoundedId(raw.compareRunId, MAX_RUN_ID_LENGTH, true);
            if (compareRunId === undefined) {
                return undefined;
            }
            return withVersion({ type: 'selectCompareRun', compareRunId });
        }

        case 'selectTab': {
            if (!hasOnlyAllowedKeys(raw, SELECT_TAB_KEYS)) {
                return undefined;
            }
            if (typeof raw.tab !== 'string' || !VALID_TABS.has(raw.tab as InspectorTab)) {
                return undefined;
            }
            let scenarioId: string | undefined;
            if (raw.scenarioId !== undefined) {
                const validId = validateBoundedId(raw.scenarioId, MAX_ENTITY_ID_LENGTH);
                if (!validId) {
                    return undefined;
                }
                scenarioId = validId;
            }
            let stepId: string | undefined;
            if (raw.stepId !== undefined) {
                const validId = validateBoundedId(raw.stepId, MAX_ENTITY_ID_LENGTH);
                if (!validId) {
                    return undefined;
                }
                stepId = validId;
            }
            return stepId !== undefined
                ? withVersion({ type: 'selectTab', tab: raw.tab as InspectorTab, scenarioId, stepId })
                : withVersion({ type: 'selectTab', tab: raw.tab as InspectorTab, scenarioId });
        }

        case 'selectScenario': {
            if (!hasOnlyAllowedKeys(raw, SELECT_SCENARIO_KEYS)) {
                return undefined;
            }
            const scenarioId = validateBoundedId(raw.scenarioId, MAX_ENTITY_ID_LENGTH);
            if (!scenarioId) {
                return undefined;
            }
            let tab: InspectorTab | undefined;
            if (raw.tab !== undefined) {
                if (typeof raw.tab !== 'string' || !VALID_TABS.has(raw.tab as InspectorTab)) {
                    return undefined;
                }
                tab = raw.tab as InspectorTab;
            }
            let stepId: string | undefined;
            if (raw.stepId !== undefined) {
                const validId = validateBoundedId(raw.stepId, MAX_ENTITY_ID_LENGTH);
                if (!validId) {
                    return undefined;
                }
                stepId = validId;
            }
            return withVersion({ type: 'selectScenario', scenarioId, tab, stepId });
        }

        case 'syncUiState': {
            if (!hasOnlyAllowedKeys(raw, SYNC_UI_KEYS)) {
                return undefined;
            }
            if (!isPlainRecord(raw.uiState)) {
                return undefined;
            }
            const rawUi = raw.uiState;
            const sanitized: Partial<InspectorUiState> = {};
            let acceptedCount = 0;

            if (typeof rawUi.mapFilter === 'string' && VALID_STATUS_FILTERS.has(rawUi.mapFilter)) {
                sanitized.mapFilter = rawUi.mapFilter;
                acceptedCount++;
            }
            if (typeof rawUi.mapSearch === 'string' && rawUi.mapSearch.length <= MAX_FILTER_STRING_LENGTH && !hasControlChars(rawUi.mapSearch)) {
                sanitized.mapSearch = rawUi.mapSearch;
                acceptedCount++;
            }
            if (typeof rawUi.mapTagFilter === 'string' && rawUi.mapTagFilter.length <= MAX_FILTER_STRING_LENGTH && !hasControlChars(rawUi.mapTagFilter)) {
                sanitized.mapTagFilter = rawUi.mapTagFilter;
                acceptedCount++;
            }
            if (typeof rawUi.mapViewMode === 'string' && VALID_MAP_VIEWS.has(rawUi.mapViewMode)) {
                sanitized.mapViewMode = rawUi.mapViewMode as InspectorUiState['mapViewMode'];
                acceptedCount++;
            }
            if (typeof rawUi.mapSort === 'string' && VALID_MAP_SORTS.has(rawUi.mapSort)) {
                sanitized.mapSort = rawUi.mapSort as InspectorUiState['mapSort'];
                acceptedCount++;
            }
            if (typeof rawUi.featureSort === 'string' && VALID_FEATURE_SORTS.has(rawUi.featureSort)) {
                sanitized.featureSort = rawUi.featureSort as InspectorUiState['featureSort'];
                acceptedCount++;
            }
            if (typeof rawUi.failedSummaryView === 'string' && VALID_FAILED_VIEWS.has(rawUi.failedSummaryView)) {
                sanitized.failedSummaryView = rawUi.failedSummaryView as InspectorUiState['failedSummaryView'];
                acceptedCount++;
            }
            if (typeof rawUi.perfView === 'string' && VALID_PERF_VIEWS.has(rawUi.perfView)) {
                sanitized.perfView = rawUi.perfView as InspectorUiState['perfView'];
                acceptedCount++;
            }
            if (typeof rawUi.timelineSearch === 'string' && rawUi.timelineSearch.length <= MAX_FILTER_STRING_LENGTH && !hasControlChars(rawUi.timelineSearch)) {
                sanitized.timelineSearch = rawUi.timelineSearch;
                acceptedCount++;
            }
            if (typeof rawUi.timelineStatusFilter === 'string' && VALID_STATUS_FILTERS.has(rawUi.timelineStatusFilter)) {
                sanitized.timelineStatusFilter = rawUi.timelineStatusFilter;
                acceptedCount++;
            }
            if (typeof rawUi.timelineSort === 'string' && VALID_TIMELINE_SORTS.has(rawUi.timelineSort)) {
                sanitized.timelineSort = rawUi.timelineSort as InspectorUiState['timelineSort'];
                acceptedCount++;
            }
            if (typeof rawUi.outlineSearch === 'string' && rawUi.outlineSearch.length <= MAX_FILTER_STRING_LENGTH && !hasControlChars(rawUi.outlineSearch)) {
                sanitized.outlineSearch = rawUi.outlineSearch;
                acceptedCount++;
            }
            if (typeof rawUi.outlineStatusFilter === 'string' && VALID_STATUS_FILTERS.has(rawUi.outlineStatusFilter)) {
                sanitized.outlineStatusFilter = rawUi.outlineStatusFilter;
                acceptedCount++;
            }
            if (rawUi.selectedStepId === null || rawUi.selectedStepId === '') {
                sanitized.selectedStepId = undefined;
                acceptedCount++;
            } else if (rawUi.selectedStepId !== undefined) {
                const validStepId = validateBoundedId(rawUi.selectedStepId, MAX_ENTITY_ID_LENGTH);
                if (validStepId) {
                    sanitized.selectedStepId = validStepId;
                    acceptedCount++;
                }
            }
            if (typeof rawUi.failureSearch === 'string' && rawUi.failureSearch.length <= MAX_FILTER_STRING_LENGTH && !hasControlChars(rawUi.failureSearch)) {
                sanitized.failureSearch = rawUi.failureSearch;
                acceptedCount++;
            }
            if (typeof rawUi.failureClusterId === 'string' && rawUi.failureClusterId.length <= MAX_FILTER_STRING_LENGTH && !hasControlChars(rawUi.failureClusterId)) {
                sanitized.failureClusterId = rawUi.failureClusterId;
                acceptedCount++;
            }
            if (typeof rawUi.regressionsOnly === 'boolean') {
                sanitized.regressionsOnly = rawUi.regressionsOnly;
                acceptedCount++;
            }
            if (typeof rawUi.outputScope === 'string' && VALID_OUTPUT_SCOPES.has(rawUi.outputScope)) {
                sanitized.outputScope = rawUi.outputScope as InspectorUiState['outputScope'];
                acceptedCount++;
            }
            if (isPlainRecord(rawUi.collapsedSections)) {
                const rawCol = rawUi.collapsedSections;
                const cleanCol: NonNullable<InspectorUiState['collapsedSections']> = {};
                let colCount = 0;
                for (const key of ['map', 'failed', 'features', 'perf'] as const) {
                    if (typeof rawCol[key] === 'boolean') {
                        cleanCol[key] = rawCol[key] as boolean;
                        colCount++;
                    }
                }
                if (colCount > 0) {
                    sanitized.collapsedSections = cleanCol;
                    acceptedCount++;
                }
            }
            if (typeof rawUi.outputSearch === 'string' && rawUi.outputSearch.length <= MAX_FILTER_STRING_LENGTH && !hasControlChars(rawUi.outputSearch)) {
                sanitized.outputSearch = rawUi.outputSearch;
                acceptedCount++;
            }

            if (acceptedCount === 0) {
                return undefined;
            }
            return withVersion({ type: 'syncUiState', uiState: sanitized });
        }

        case 'toggleOutput':
            if (!hasOnlyAllowedKeys(raw, TOGGLE_OUTPUT_KEYS) || typeof raw.showOutput !== 'boolean') {
                return undefined;
            }
            return withVersion({ type: 'toggleOutput', showOutput: raw.showOutput });

        case 'openSource': {
            if (!hasOnlyAllowedKeys(raw, OPEN_SOURCE_KEYS)) {
                return undefined;
            }
            if (
                typeof raw.uri !== 'string' ||
                raw.uri.trim().length === 0 ||
                raw.uri.length > MAX_WEBVIEW_URI_LENGTH ||
                hasControlChars(raw.uri)
            ) {
                return undefined;
            }
            const uri = isAllowedOpenFileUri(raw.uri);
            if (!uri) {
                return undefined;
            }
            let line: number | undefined;
            if (raw.line !== undefined) {
                const validLine = validateBoundedLine(raw.line, 1);
                if (validLine === undefined) {
                    return undefined;
                }
                line = validLine;
            }
            return withVersion({ type: 'openSource', uri: uri.toString(), line });
        }

        case 'resolveStepImpl':
        case 'openStepImplementation': {
            if (!hasOnlyAllowedKeys(raw, STEP_TARGET_KEYS)) {
                return undefined;
            }
            const runId = validateBoundedId(raw.runId, MAX_RUN_ID_LENGTH);
            const scenarioId = validateBoundedId(raw.scenarioId, MAX_ENTITY_ID_LENGTH);
            const stepId = validateBoundedId(raw.stepId, MAX_ENTITY_ID_LENGTH);
            if (!runId || !scenarioId || !stepId) {
                return undefined;
            }
            return withVersion({
                type: raw.type,
                runId,
                scenarioId,
                stepId
            });
        }

        case 'requestScenarioDetail': {
            if (!hasOnlyAllowedKeys(raw, REQUEST_SCENARIO_DETAIL_KEYS)) {
                return undefined;
            }
            const runId = validateBoundedId(raw.runId, MAX_RUN_ID_LENGTH);
            const scenarioId = validateBoundedId(raw.scenarioId, MAX_ENTITY_ID_LENGTH);
            if (!runId || !scenarioId || !isValidHostVersion(raw.revision) || raw.revision > 1_000_000_000) {
                return undefined;
            }
            return withVersion({
                type: 'requestScenarioDetail',
                runId,
                revision: raw.revision,
                scenarioId
            });
        }

        case 'requestRunOutput': {
            if (!hasOnlyAllowedKeys(raw, REQUEST_RUN_OUTPUT_KEYS)) {
                return undefined;
            }
            const runId = validateBoundedId(raw.runId, MAX_RUN_ID_LENGTH);
            if (!runId || !isValidHostVersion(raw.revision) || raw.revision > 1_000_000_000) {
                return undefined;
            }
            return withVersion({
                type: 'requestRunOutput',
                runId,
                revision: raw.revision
            });
        }

        case 'copyText': {
            if (!hasOnlyAllowedKeys(raw, COPY_TEXT_KEYS)) {
                return undefined;
            }
            if (typeof raw.text !== 'string' || raw.text.length > MAX_COPY_TEXT_LENGTH) {
                return undefined;
            }
            let label: string | undefined;
            if (raw.label !== undefined) {
                if (
                    typeof raw.label !== 'string' ||
                    raw.label.length > MAX_COPY_LABEL_LENGTH ||
                    hasControlChars(raw.label)
                ) {
                    return undefined;
                }
                label = raw.label;
            }
            return withVersion({
                type: 'copyText',
                text: raw.text,
                label
            });
        }

        case 'rerunScenario':
        case 'debugScenario': {
            if (!hasOnlyAllowedKeys(raw, SCENARIO_TARGET_KEYS)) {
                return undefined;
            }
            const runId = validateBoundedId(raw.runId, MAX_RUN_ID_LENGTH);
            const scenarioId = validateBoundedId(raw.scenarioId, MAX_ENTITY_ID_LENGTH);
            if (!runId || !scenarioId) {
                return undefined;
            }
            return withVersion({
                type: raw.type,
                runId,
                scenarioId
            });
        }

        default:
            return undefined;
    }
}

const HOST_SNAPSHOT_KEYS = new Set(['protocolVersion', 'type', 'version', 'payload']);
const HOST_SELECTION_PATCH_KEYS = new Set(['protocolVersion', 'type', 'version', 'selection', 'isExecutionSidebarVisible']);
const HOST_OUTPUT_PATCH_KEYS = new Set(['protocolVersion', 'type', 'version', 'runId', 'outputDelta', 'scenarioId', 'scenarioOutputDelta']);
const HOST_SCENARIO_DETAIL_PATCH_KEYS = new Set(['protocolVersion', 'type', 'version', 'runId', 'revision', 'scenario']);
const HOST_RUN_OUTPUT_PATCH_KEYS = new Set(['protocolVersion', 'type', 'version', 'runId', 'revision', 'output', 'outputTruncated', 'outputOmittedChars']);
const MAX_OUTPUT_PATCH_CHARS = 128 * 1024;
const MAX_RUN_OUTPUT_PATCH_CHARS = 4 * 1024 * 1024;

function isValidHostVersion(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1;
}

/**
 * Validates outgoing/incoming Host -> Webview protocol envelopes for the
 * Execution Inspector (`snapshot`, `selection_patch`, `output_patch`).
 */
export function validateInspectorHostMessage(raw: unknown): InspectorHostMessage | undefined {
    if (!isPlainRecord(raw) || raw.protocolVersion !== INSPECTOR_PROTOCOL_VERSION || typeof raw.type !== 'string') {
        return undefined;
    }

    if (raw.type === 'snapshot') {
        if (!hasOnlyAllowedKeys(raw, HOST_SNAPSHOT_KEYS)) {
            return undefined;
        }
        if (raw.version !== undefined && !isValidHostVersion(raw.version)) {
            return undefined;
        }
        if (!isPlainRecord(raw.payload) || !Array.isArray(raw.payload.runs) || !isPlainRecord(raw.payload.selection)) {
            return undefined;
        }
        return raw.version !== undefined
            ? {
                protocolVersion: INSPECTOR_PROTOCOL_VERSION,
                type: 'snapshot',
                version: raw.version,
                payload: raw.payload as unknown as InspectorSnapshot
            }
            : {
                protocolVersion: INSPECTOR_PROTOCOL_VERSION,
                type: 'snapshot',
                payload: raw.payload as unknown as InspectorSnapshot
            };
    }

    if (raw.type === 'selection_patch') {
        if (!hasOnlyAllowedKeys(raw, HOST_SELECTION_PATCH_KEYS) || !isValidHostVersion(raw.version)) {
            return undefined;
        }
        if (!isPlainRecord(raw.selection) || typeof raw.selection.tab !== 'string' || !VALID_TABS.has(raw.selection.tab as InspectorTab) || typeof raw.selection.showOutput !== 'boolean') {
            return undefined;
        }
        if (raw.isExecutionSidebarVisible !== undefined && typeof raw.isExecutionSidebarVisible !== 'boolean') {
            return undefined;
        }
        return {
            protocolVersion: INSPECTOR_PROTOCOL_VERSION,
            type: 'selection_patch',
            version: raw.version,
            selection: raw.selection as unknown as InspectorSnapshot['selection'],
            ...(raw.isExecutionSidebarVisible !== undefined ? { isExecutionSidebarVisible: raw.isExecutionSidebarVisible } : {})
        };
    }

    if (raw.type === 'output_patch') {
        if (!hasOnlyAllowedKeys(raw, HOST_OUTPUT_PATCH_KEYS) || !isValidHostVersion(raw.version)) {
            return undefined;
        }
        const runId = validateBoundedId(raw.runId, MAX_RUN_ID_LENGTH);
        if (!runId || typeof raw.outputDelta !== 'string' || raw.outputDelta.length > MAX_OUTPUT_PATCH_CHARS) {
            return undefined;
        }
        let scenarioId: string | undefined;
        if (raw.scenarioId !== undefined) {
            scenarioId = validateBoundedId(raw.scenarioId, MAX_ENTITY_ID_LENGTH);
            if (!scenarioId) {
                return undefined;
            }
        }
        if (raw.scenarioOutputDelta !== undefined && (typeof raw.scenarioOutputDelta !== 'string' || raw.scenarioOutputDelta.length > MAX_OUTPUT_PATCH_CHARS)) {
            return undefined;
        }
        return {
            protocolVersion: INSPECTOR_PROTOCOL_VERSION,
            type: 'output_patch',
            version: raw.version,
            runId,
            outputDelta: raw.outputDelta,
            ...(scenarioId !== undefined ? { scenarioId } : {}),
            ...(raw.scenarioOutputDelta !== undefined ? { scenarioOutputDelta: raw.scenarioOutputDelta } : {})
        };
    }

    if (raw.type === 'scenario_detail_patch') {
        if (!hasOnlyAllowedKeys(raw, HOST_SCENARIO_DETAIL_PATCH_KEYS) || !isValidHostVersion(raw.version) || !isValidHostVersion(raw.revision)) {
            return undefined;
        }
        const runId = validateBoundedId(raw.runId, MAX_RUN_ID_LENGTH);
        if (!runId || !isPlainRecord(raw.scenario) || !validateBoundedId(raw.scenario.id, MAX_ENTITY_ID_LENGTH) || !Array.isArray(raw.scenario.steps)) {
            return undefined;
        }
        return {
            protocolVersion: INSPECTOR_PROTOCOL_VERSION,
            type: 'scenario_detail_patch',
            version: raw.version,
            runId,
            revision: raw.revision,
            scenario: raw.scenario as unknown as InspectorScenarioView
        };
    }

    if (raw.type === 'run_output_patch') {
        if (!hasOnlyAllowedKeys(raw, HOST_RUN_OUTPUT_PATCH_KEYS) || !isValidHostVersion(raw.version) || !isValidHostVersion(raw.revision)) {
            return undefined;
        }
        const runId = validateBoundedId(raw.runId, MAX_RUN_ID_LENGTH);
        if (!runId || typeof raw.output !== 'string' || raw.output.length > MAX_RUN_OUTPUT_PATCH_CHARS) {
            return undefined;
        }
        if (raw.outputTruncated !== undefined && typeof raw.outputTruncated !== 'boolean') {
            return undefined;
        }
        if (raw.outputOmittedChars !== undefined && (typeof raw.outputOmittedChars !== 'number' || !Number.isFinite(raw.outputOmittedChars) || raw.outputOmittedChars < 0)) {
            return undefined;
        }
        return {
            protocolVersion: INSPECTOR_PROTOCOL_VERSION,
            type: 'run_output_patch',
            version: raw.version,
            runId,
            revision: raw.revision,
            output: raw.output,
            ...(raw.outputTruncated !== undefined ? { outputTruncated: raw.outputTruncated } : {}),
            ...(raw.outputOmittedChars !== undefined ? { outputOmittedChars: raw.outputOmittedChars } : {})
        };
    }

    return undefined;
}
