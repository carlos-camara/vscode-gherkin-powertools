import * as crypto from 'crypto';
import * as vscode from 'vscode';
import {
    ExecutionRun,
    ExecutionSelectionState,
    InspectorTab,
    InspectorUiState,
    createDefaultInspectorUiState
} from '../executionInspector/models';

export const INSPECTOR_PERSISTED_STATE_KEY = 'gherkinPowerTools.executionInspector.viewState.v1';
export const INSPECTOR_PERSISTED_STATE_VERSION = 1 as const;

const VALID_TABS = new Set<InspectorTab>(['overview', 'timeline', 'failures']);
const VALID_MAP_FILTERS = new Set<InspectorUiState['mapFilter']>([
    'all',
    'passed',
    'failed',
    'running',
    'pending',
    'skipped',
    'not_executed',
    'unknown',
    'cancelled'
]);
const VALID_MAP_VIEWS = new Set<InspectorUiState['mapViewMode']>(['auto', 'list', 'grid', 'features']);
const VALID_MAP_SORTS = new Set<InspectorUiState['mapSort']>(['default', 'slowest', 'failures', 'name']);
const VALID_FEATURE_SORTS = new Set<InspectorUiState['featureSort']>(['default', 'failures', 'slowest', 'passRate', 'name']);
const VALID_FAILED_VIEWS = new Set<InspectorUiState['failedSummaryView']>(['auto', 'grouped', 'scenarios']);
const VALID_PERF_VIEWS = new Set<InspectorUiState['perfView']>(['cumulative', 'scenarios', 'steps']);
const VALID_TIMELINE_SORTS = new Set<InspectorUiState['timelineSort']>(['order', 'slowest', 'failures', 'name']);
const VALID_OUTPUT_SCOPES = new Set<InspectorUiState['outputScope']>(['run', 'scenario']);

export interface PersistedInspectorUiPreferences {
    readonly mapFilter: InspectorUiState['mapFilter'];
    readonly mapViewMode: InspectorUiState['mapViewMode'];
    readonly mapSort: InspectorUiState['mapSort'];
    readonly featureSort: InspectorUiState['featureSort'];
    readonly failedSummaryView: InspectorUiState['failedSummaryView'];
    readonly perfView: InspectorUiState['perfView'];
    readonly timelineStatusFilter: InspectorUiState['timelineStatusFilter'];
    readonly timelineSort: InspectorUiState['timelineSort'];
    readonly outlineStatusFilter: InspectorUiState['outlineStatusFilter'];
    readonly regressionsOnly: boolean;
    readonly outputScope: InspectorUiState['outputScope'];
    readonly collapsedSections: Readonly<{
        map: boolean;
        failed: boolean;
        features: boolean;
        perf: boolean;
    }>;
}

/**
 * Strictly allowlisted, privacy-safe Execution Inspector view state persisted in
 * `workspaceState`. Contains only workspace-scoped view/filter enums and booleans:
 * never persists execution logs, error text, free-text search strings, or ephemeral run IDs.
 */
export interface PersistedInspectorViewState {
    readonly version: typeof INSPECTOR_PERSISTED_STATE_VERSION;
    readonly workspaceSignature: string;
    readonly tab: InspectorTab;
    readonly showOutput: boolean;
    readonly uiPreferences: PersistedInspectorUiPreferences;
}

/**
 * Produces a short, deterministic, path-free SHA-256 signature for the open
 * workspace roots so persisted state never leaks raw local paths or carries
 * over across different workspaces.
 */
export function computeWorkspaceStateSignature(folderUris: ReadonlyArray<string> | undefined): string {
    if (!Array.isArray(folderUris) || folderUris.length === 0) {
        return 'no-workspace';
    }
    const normalized = Array.from(
        new Set(
            folderUris
                .filter((u): u is string => typeof u === 'string' && u.trim().length > 0)
                .map(u => u.trim())
        )
    ).sort();
    if (normalized.length === 0) {
        return 'no-workspace';
    }
    return crypto.createHash('sha256').update(normalized.join('\n')).digest('hex').slice(0, 16);
}

/**
 * Reads the current VS Code workspace folder URIs into a deterministic state signature.
 */
export function getCurrentWorkspaceStateSignature(): string {
    const folders = vscode.workspace.workspaceFolders;
    if (!Array.isArray(folders) || folders.length === 0) {
        return 'no-workspace';
    }
    return computeWorkspaceStateSignature(folders.map(f => f.uri.toString()));
}

/**
 * Builds a strictly allowlisted persistence payload from live selection and UI state.
 * Deliberately strips free-text search filters (which could contain log fragments or
 * secrets), execution output, stack traces, and ephemeral in-memory run/scenario/step IDs.
 */
export function buildPersistedInspectorViewState(
    workspaceSignature: string,
    selection: Pick<ExecutionSelectionState, 'tab' | 'showOutput'>,
    uiState: InspectorUiState
): PersistedInspectorViewState {
    const defaults = createDefaultInspectorUiState();
    return Object.freeze({
        version: INSPECTOR_PERSISTED_STATE_VERSION,
        workspaceSignature: workspaceSignature || 'no-workspace',
        tab: VALID_TABS.has(selection.tab) ? selection.tab : 'overview',
        showOutput: Boolean(selection.showOutput),
        uiPreferences: Object.freeze({
            mapFilter: VALID_MAP_FILTERS.has(uiState.mapFilter) ? uiState.mapFilter : defaults.mapFilter,
            mapViewMode: VALID_MAP_VIEWS.has(uiState.mapViewMode) ? uiState.mapViewMode : defaults.mapViewMode,
            mapSort: VALID_MAP_SORTS.has(uiState.mapSort) ? uiState.mapSort : defaults.mapSort,
            featureSort: VALID_FEATURE_SORTS.has(uiState.featureSort) ? uiState.featureSort : defaults.featureSort,
            failedSummaryView: VALID_FAILED_VIEWS.has(uiState.failedSummaryView) ? uiState.failedSummaryView : defaults.failedSummaryView,
            perfView: VALID_PERF_VIEWS.has(uiState.perfView) ? uiState.perfView : defaults.perfView,
            timelineStatusFilter: VALID_MAP_FILTERS.has(uiState.timelineStatusFilter) ? uiState.timelineStatusFilter : defaults.timelineStatusFilter,
            timelineSort: VALID_TIMELINE_SORTS.has(uiState.timelineSort) ? uiState.timelineSort : defaults.timelineSort,
            outlineStatusFilter: VALID_MAP_FILTERS.has(uiState.outlineStatusFilter) ? uiState.outlineStatusFilter : defaults.outlineStatusFilter,
            regressionsOnly: Boolean(uiState.regressionsOnly),
            outputScope: VALID_OUTPUT_SCOPES.has(uiState.outputScope) ? uiState.outputScope : defaults.outputScope,
            collapsedSections: Object.freeze({
                map: Boolean(uiState.collapsedSections?.map),
                failed: Boolean(uiState.collapsedSections?.failed),
                features: Boolean(uiState.collapsedSections?.features),
                perf: Boolean(uiState.collapsedSections?.perf)
            })
        })
    });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
    }
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

/**
 * Validates and restores a persisted Execution Inspector state object only when
 * its schema version and workspace signature match `expectedWorkspaceSignature`.
 * Returns `undefined` on version mismatch, workspace change, or corrupted payloads.
 */
export function parsePersistedInspectorViewState(
    raw: unknown,
    expectedWorkspaceSignature: string
): PersistedInspectorViewState | undefined {
    if (!isPlainObject(raw)) {
        return undefined;
    }
    if (raw.version !== INSPECTOR_PERSISTED_STATE_VERSION) {
        return undefined;
    }
    if (typeof raw.workspaceSignature !== 'string' || raw.workspaceSignature !== expectedWorkspaceSignature) {
        return undefined;
    }
    const defaults = createDefaultInspectorUiState();
    const rawPrefs = isPlainObject(raw.uiPreferences) ? raw.uiPreferences : {};

    const tab: InspectorTab = typeof raw.tab === 'string' && VALID_TABS.has(raw.tab as InspectorTab)
        ? (raw.tab as InspectorTab)
        : 'overview';
    const showOutput = typeof raw.showOutput === 'boolean' ? raw.showOutput : false;

    const pickEnum = <T extends string>(candidate: unknown, allowed: ReadonlySet<T>, fallback: T): T =>
        typeof candidate === 'string' && allowed.has(candidate as T) ? (candidate as T) : fallback;

    const rawCollapsed = isPlainObject(rawPrefs.collapsedSections) ? rawPrefs.collapsedSections : {};

    return Object.freeze({
        version: INSPECTOR_PERSISTED_STATE_VERSION,
        workspaceSignature: expectedWorkspaceSignature,
        tab,
        showOutput,
        uiPreferences: Object.freeze({
            mapFilter: pickEnum(rawPrefs.mapFilter, VALID_MAP_FILTERS, defaults.mapFilter),
            mapViewMode: pickEnum(rawPrefs.mapViewMode, VALID_MAP_VIEWS, defaults.mapViewMode),
            mapSort: pickEnum(rawPrefs.mapSort, VALID_MAP_SORTS, defaults.mapSort),
            featureSort: pickEnum(rawPrefs.featureSort, VALID_FEATURE_SORTS, defaults.featureSort),
            failedSummaryView: pickEnum(rawPrefs.failedSummaryView, VALID_FAILED_VIEWS, defaults.failedSummaryView),
            perfView: pickEnum(rawPrefs.perfView, VALID_PERF_VIEWS, defaults.perfView),
            timelineStatusFilter: pickEnum(rawPrefs.timelineStatusFilter, VALID_MAP_FILTERS, defaults.timelineStatusFilter),
            timelineSort: pickEnum(rawPrefs.timelineSort, VALID_TIMELINE_SORTS, defaults.timelineSort),
            outlineStatusFilter: pickEnum(rawPrefs.outlineStatusFilter, VALID_MAP_FILTERS, defaults.outlineStatusFilter),
            regressionsOnly: typeof rawPrefs.regressionsOnly === 'boolean' ? rawPrefs.regressionsOnly : defaults.regressionsOnly,
            outputScope: pickEnum(rawPrefs.outputScope, VALID_OUTPUT_SCOPES, defaults.outputScope),
            collapsedSections: Object.freeze({
                map: typeof rawCollapsed.map === 'boolean' ? rawCollapsed.map : false,
                failed: typeof rawCollapsed.failed === 'boolean' ? rawCollapsed.failed : false,
                features: typeof rawCollapsed.features === 'boolean' ? rawCollapsed.features : false,
                perf: typeof rawCollapsed.perf === 'boolean' ? rawCollapsed.perf : false
            })
        })
    });
}

/**
 * Reconciles ephemeral run-bound UI fields (`selectedStepId`, `failureClusterId`,
 * `outputSearch`) whenever the active run changes, is evicted, or no longer contains
 * the referenced step/cluster. Preserves stable user view preferences.
 */
export function reconcileInspectorUiStateForRun(
    current: InspectorUiState,
    previousRunId: string | undefined,
    activeRun: ExecutionRun | undefined
): InspectorUiState {
    if (!activeRun) {
        return {
            ...current,
            selectedStepId: undefined,
            failureClusterId: 'all',
            outputSearch: ''
        };
    }

    const runChanged = previousRunId !== undefined && previousRunId !== activeRun.id;
    let nextSelectedStepId = runChanged ? undefined : current.selectedStepId;
    if (nextSelectedStepId) {
        const stepStillExists = activeRun.scenarios.some(sc => sc.steps.some(st => st.id === nextSelectedStepId));
        if (!stepStillExists) {
            nextSelectedStepId = undefined;
        }
    }

    const nextFailureClusterId = runChanged ? 'all' : current.failureClusterId;
    const nextOutputSearch = runChanged ? '' : current.outputSearch;

    return {
        ...current,
        selectedStepId: nextSelectedStepId,
        failureClusterId: nextFailureClusterId,
        outputSearch: nextOutputSearch
    };
}

/**
 * Safely reads persisted Inspector view state from `workspaceState`, returning
 * `undefined` if storage is unavailable, corrupted, or belongs to another workspace.
 */
export function loadPersistedInspectorState(
    storage: vscode.Memento | undefined,
    expectedWorkspaceSignature: string
): PersistedInspectorViewState | undefined {
    if (!storage || typeof storage.get !== 'function') {
        return undefined;
    }
    try {
        const raw = storage.get<unknown>(INSPECTOR_PERSISTED_STATE_KEY);
        return parsePersistedInspectorViewState(raw, expectedWorkspaceSignature);
    } catch {
        return undefined;
    }
}

/**
 * Safely writes sanitized Inspector view state to `workspaceState`, suppressing
 * transient storage errors so panel navigation never fails or leaves inconsistent state.
 */
export async function savePersistedInspectorState(
    storage: vscode.Memento | undefined,
    state: PersistedInspectorViewState | undefined
): Promise<boolean> {
    if (!storage || typeof storage.update !== 'function') {
        return false;
    }
    try {
        await storage.update(INSPECTOR_PERSISTED_STATE_KEY, state);
        return true;
    } catch {
        return false;
    }
}

export const HEALTH_DASHBOARD_PERSISTED_STATE_KEY = 'gherkinPowerTools.healthDashboard.viewState.v1';
export const HEALTH_DASHBOARD_PERSISTED_STATE_VERSION = 1 as const;
const MAX_DASHBOARD_EXPANDED_PANELS = 20;
const SAFE_DASHBOARD_VIEW_TOKEN_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_DASHBOARD_FILTER_TYPE_RE = /^[a-zA-Z0-9_-](?:[a-zA-Z0-9 _-]{0,62}[a-zA-Z0-9_-])?$/;

/**
 * Strictly allowlisted, privacy-safe Project Health Dashboard view state
 * persisted in `workspaceState`. Stores only panel expansion IDs and anti-pattern
 * filter category tokens keyed by workspace signature — never source code, file
 * paths, or free-text queries.
 */
export interface PersistedHealthDashboardViewState {
    readonly version: typeof HEALTH_DASHBOARD_PERSISTED_STATE_VERSION;
    readonly workspaceSignature: string;
    readonly expandedPanels: readonly string[];
    readonly activeFilterType: string;
}

function sanitizeDashboardPanelIds(raw: unknown): string[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const unique: string[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (typeof item !== 'string' || !SAFE_DASHBOARD_VIEW_TOKEN_RE.test(item)) {
            continue;
        }
        if (!seen.has(item)) {
            seen.add(item);
            unique.push(item);
            if (unique.length >= MAX_DASHBOARD_EXPANDED_PANELS) {
                break;
            }
        }
    }
    return unique;
}

function sanitizeDashboardFilterType(raw: unknown): string {
    if (typeof raw !== 'string') {
        return '';
    }
    const trimmed = raw.trim();
    return trimmed.length > 0 && SAFE_DASHBOARD_FILTER_TYPE_RE.test(trimmed) ? trimmed : '';
}

export function buildPersistedHealthDashboardViewState(
    workspaceSignature: string,
    expandedPanels: readonly string[],
    activeFilterType: string
): PersistedHealthDashboardViewState {
    return Object.freeze({
        version: HEALTH_DASHBOARD_PERSISTED_STATE_VERSION,
        workspaceSignature: typeof workspaceSignature === 'string' && workspaceSignature.length > 0
            ? workspaceSignature
            : 'ws:none',
        expandedPanels: Object.freeze(sanitizeDashboardPanelIds(expandedPanels)),
        activeFilterType: sanitizeDashboardFilterType(activeFilterType)
    });
}

export function parsePersistedHealthDashboardViewState(
    raw: unknown,
    expectedWorkspaceSignature: string
): PersistedHealthDashboardViewState | undefined {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return undefined;
    }
    const rec = raw as Record<string, unknown>;
    if (rec.version !== HEALTH_DASHBOARD_PERSISTED_STATE_VERSION) {
        return undefined;
    }
    if (typeof rec.workspaceSignature !== 'string' || rec.workspaceSignature !== expectedWorkspaceSignature) {
        return undefined;
    }
    if (!Array.isArray(rec.expandedPanels)) {
        return undefined;
    }
    const activeFilterType = rec.activeFilterType === undefined ? '' : rec.activeFilterType;
    if (typeof activeFilterType !== 'string') {
        return undefined;
    }
    return buildPersistedHealthDashboardViewState(
        expectedWorkspaceSignature,
        sanitizeDashboardPanelIds(rec.expandedPanels),
        sanitizeDashboardFilterType(activeFilterType)
    );
}

export function loadPersistedHealthDashboardState(
    storage: vscode.Memento | undefined,
    expectedWorkspaceSignature: string
): PersistedHealthDashboardViewState | undefined {
    if (!storage || typeof storage.get !== 'function') {
        return undefined;
    }
    try {
        const raw = storage.get<unknown>(HEALTH_DASHBOARD_PERSISTED_STATE_KEY);
        return parsePersistedHealthDashboardViewState(raw, expectedWorkspaceSignature);
    } catch {
        return undefined;
    }
}

export async function savePersistedHealthDashboardState(
    storage: vscode.Memento | undefined,
    state: PersistedHealthDashboardViewState | undefined
): Promise<boolean> {
    if (!storage || typeof storage.update !== 'function') {
        return false;
    }
    try {
        await storage.update(HEALTH_DASHBOARD_PERSISTED_STATE_KEY, state);
        return true;
    } catch {
        return false;
    }
}
