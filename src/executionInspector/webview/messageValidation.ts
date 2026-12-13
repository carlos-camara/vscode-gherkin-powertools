import { InspectorTab, InspectorUiState } from '../models';
import { isAllowedOpenFileUri } from '../../statistics';
import { InspectorWebviewMessage } from './types';

const VALID_TABS = new Set<InspectorTab>(['overview', 'timeline', 'failures']);
const VALID_MAP_VIEWS = new Set(['auto', 'list', 'grid', 'features']);
const VALID_MAP_SORTS = new Set(['default', 'slowest', 'failures', 'name']);
const VALID_FEATURE_SORTS = new Set(['default', 'failures', 'slowest', 'passRate', 'name']);
const VALID_FAILED_VIEWS = new Set(['auto', 'grouped', 'scenarios']);
const VALID_PERF_VIEWS = new Set(['cumulative', 'scenarios', 'steps']);
const VALID_TIMELINE_SORTS = new Set(['order', 'slowest', 'failures', 'name']);
const VALID_OUTPUT_SCOPES = new Set(['run', 'scenario']);
const VALID_STATUS_FILTERS = new Set(['all', 'passed', 'failed', 'running', 'pending', 'skipped', 'not_executed', 'unknown', 'cancelled']);
const MAX_COPY_TEXT_LENGTH = 200_000;
const MAX_FILTER_STRING_LENGTH = 256;

/**
 * Strictly validates untrusted messages posted from the webview before executing
 * any extension host action.
 */
export function validateInspectorMessage(raw: unknown): InspectorWebviewMessage | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return undefined;
    }
    const msg = raw as Record<string, unknown>;
    if (typeof msg.type !== 'string') {
        return undefined;
    }

    switch (msg.type) {
        case 'ready':
        case 'openTestingView':
        case 'openExecutionSidebar':
        case 'openNativeOutput':
            return { type: msg.type };

        case 'selectRun':
        case 'rerunFailed':
        case 'rerunRun':
        case 'exportMarkdown':
            if (typeof msg.runId !== 'string' || msg.runId.trim().length === 0 || msg.runId.length > 256) {
                return undefined;
            }
            return { type: msg.type, runId: msg.runId };

        case 'selectCompareRun':
            if (typeof msg.compareRunId !== 'string' || msg.compareRunId.length > 256) {
                return undefined;
            }
            return { type: 'selectCompareRun', compareRunId: msg.compareRunId };

        case 'selectTab': {
            if (typeof msg.tab !== 'string' || !VALID_TABS.has(msg.tab as InspectorTab)) {
                return undefined;
            }
            const scenarioId = typeof msg.scenarioId === 'string' && msg.scenarioId.length <= 512
                ? msg.scenarioId
                : undefined;
            const stepId = typeof msg.stepId === 'string' && msg.stepId.length <= 512
                ? msg.stepId
                : undefined;
            return stepId !== undefined
                ? { type: 'selectTab', tab: msg.tab as InspectorTab, scenarioId, stepId }
                : { type: 'selectTab', tab: msg.tab as InspectorTab, scenarioId };
        }

        case 'selectScenario': {
            if (typeof msg.scenarioId !== 'string' || msg.scenarioId.trim().length === 0 || msg.scenarioId.length > 512) {
                return undefined;
            }
            const tab = typeof msg.tab === 'string' && VALID_TABS.has(msg.tab as InspectorTab)
                ? (msg.tab as InspectorTab)
                : undefined;
            const stepId = typeof msg.stepId === 'string' && msg.stepId.length <= 512
                ? msg.stepId
                : undefined;
            return { type: 'selectScenario', scenarioId: msg.scenarioId, tab, stepId };
        }

        case 'syncUiState': {
            if (!msg.uiState || typeof msg.uiState !== 'object' || Array.isArray(msg.uiState)) {
                return undefined;
            }
            const rawUi = msg.uiState as Record<string, unknown>;
            const sanitized: Partial<InspectorUiState> = {};
            if (typeof rawUi.mapFilter === 'string' && VALID_STATUS_FILTERS.has(rawUi.mapFilter)) {
                sanitized.mapFilter = rawUi.mapFilter;
            }
            if (typeof rawUi.mapSearch === 'string' && rawUi.mapSearch.length <= MAX_FILTER_STRING_LENGTH) {
                sanitized.mapSearch = rawUi.mapSearch;
            }
            if (typeof rawUi.mapTagFilter === 'string' && rawUi.mapTagFilter.length <= MAX_FILTER_STRING_LENGTH) {
                sanitized.mapTagFilter = rawUi.mapTagFilter;
            }
            if (typeof rawUi.mapViewMode === 'string' && VALID_MAP_VIEWS.has(rawUi.mapViewMode)) {
                sanitized.mapViewMode = rawUi.mapViewMode as InspectorUiState['mapViewMode'];
            }
            if (typeof rawUi.mapSort === 'string' && VALID_MAP_SORTS.has(rawUi.mapSort)) {
                sanitized.mapSort = rawUi.mapSort as InspectorUiState['mapSort'];
            }
            if (typeof rawUi.featureSort === 'string' && VALID_FEATURE_SORTS.has(rawUi.featureSort)) {
                sanitized.featureSort = rawUi.featureSort as InspectorUiState['featureSort'];
            }
            if (typeof rawUi.failedSummaryView === 'string' && VALID_FAILED_VIEWS.has(rawUi.failedSummaryView)) {
                sanitized.failedSummaryView = rawUi.failedSummaryView as InspectorUiState['failedSummaryView'];
            }
            if (typeof rawUi.perfView === 'string' && VALID_PERF_VIEWS.has(rawUi.perfView)) {
                sanitized.perfView = rawUi.perfView as InspectorUiState['perfView'];
            }
            if (typeof rawUi.timelineSearch === 'string' && rawUi.timelineSearch.length <= MAX_FILTER_STRING_LENGTH) {
                sanitized.timelineSearch = rawUi.timelineSearch;
            }
            if (typeof rawUi.timelineStatusFilter === 'string' && VALID_STATUS_FILTERS.has(rawUi.timelineStatusFilter)) {
                sanitized.timelineStatusFilter = rawUi.timelineStatusFilter;
            }
            if (typeof rawUi.timelineSort === 'string' && VALID_TIMELINE_SORTS.has(rawUi.timelineSort)) {
                sanitized.timelineSort = rawUi.timelineSort as InspectorUiState['timelineSort'];
            }
            if (rawUi.selectedStepId === null || rawUi.selectedStepId === '') {
                sanitized.selectedStepId = undefined;
            } else if (typeof rawUi.selectedStepId === 'string' && rawUi.selectedStepId.length <= 512) {
                sanitized.selectedStepId = rawUi.selectedStepId;
            }
            if (typeof rawUi.failureSearch === 'string' && rawUi.failureSearch.length <= MAX_FILTER_STRING_LENGTH) {
                sanitized.failureSearch = rawUi.failureSearch;
            }
            if (typeof rawUi.failureClusterId === 'string' && rawUi.failureClusterId.length <= MAX_FILTER_STRING_LENGTH) {
                sanitized.failureClusterId = rawUi.failureClusterId;
            }
            if (typeof rawUi.regressionsOnly === 'boolean') {
                sanitized.regressionsOnly = rawUi.regressionsOnly;
            }
            if (typeof rawUi.outputScope === 'string' && VALID_OUTPUT_SCOPES.has(rawUi.outputScope)) {
                sanitized.outputScope = rawUi.outputScope as InspectorUiState['outputScope'];
            }
            if (typeof rawUi.outputSearch === 'string' && rawUi.outputSearch.length <= MAX_FILTER_STRING_LENGTH) {
                sanitized.outputSearch = rawUi.outputSearch;
            }
            return { type: 'syncUiState', uiState: sanitized };
        }

        case 'toggleOutput':
            if (typeof msg.showOutput !== 'boolean') {
                return undefined;
            }
            return { type: 'toggleOutput', showOutput: msg.showOutput };

        case 'openSource': {
            if (typeof msg.uri !== 'string' || msg.uri.trim().length === 0 || msg.uri.length > 2048) {
                return undefined;
            }
            const uri = isAllowedOpenFileUri(msg.uri);
            if (!uri) {
                return undefined;
            }
            let line: number | undefined;
            if (msg.line !== undefined) {
                if (typeof msg.line !== 'number' || !Number.isFinite(msg.line) || msg.line < 1 || msg.line > 1_000_000) {
                    return undefined;
                }
                line = Math.floor(msg.line);
            }
            return { type: 'openSource', uri: uri.toString(), line };
        }

        case 'resolveStepImpl':
        case 'openStepImplementation':
            if (
                typeof msg.runId !== 'string' || msg.runId.length === 0 || msg.runId.length > 256 ||
                typeof msg.scenarioId !== 'string' || msg.scenarioId.length === 0 || msg.scenarioId.length > 512 ||
                typeof msg.stepId !== 'string' || msg.stepId.length === 0 || msg.stepId.length > 512
            ) {
                return undefined;
            }
            return {
                type: msg.type,
                runId: msg.runId,
                scenarioId: msg.scenarioId,
                stepId: msg.stepId
            };

        case 'copyText':
            if (typeof msg.text !== 'string' || msg.text.length > MAX_COPY_TEXT_LENGTH) {
                return undefined;
            }
            return {
                type: 'copyText',
                text: msg.text,
                label: typeof msg.label === 'string' && msg.label.length <= 64 ? msg.label : undefined
            };

        case 'rerunScenario':
        case 'debugScenario':
            if (
                typeof msg.runId !== 'string' || msg.runId.length === 0 || msg.runId.length > 256 ||
                typeof msg.scenarioId !== 'string' || msg.scenarioId.length === 0 || msg.scenarioId.length > 512
            ) {
                return undefined;
            }
            return {
                type: msg.type,
                runId: msg.runId,
                scenarioId: msg.scenarioId
            };

        default:
            return undefined;
    }
}
