import {
    MAX_WEBVIEW_URI_LENGTH,
    WEBVIEW_PROTOCOL_VERSION,
    WebviewProtocolVersion,
    hasControlChars,
    hasOnlyAllowedKeys,
    isPlainRecord,
    isValidProtocolVersion,
    isWithinPayloadSizeLimit,
    validateBoundedId,
    validateBoundedLine
} from './messagingPrimitives';

export const HEALTH_DASHBOARD_PROTOCOL_VERSION = WEBVIEW_PROTOCOL_VERSION;
export const MAX_HEALTH_DASHBOARD_PAYLOAD_BYTES = 16 * 1024;

export type HealthDashboardCommand = 'refresh' | 'openFile' | 'autoFix' | 'saveViewState';
export type HealthDashboardAutoFixRuleId = 'undefined-steps';

export const ALLOWED_HEALTH_DASHBOARD_COMMANDS: ReadonlySet<HealthDashboardCommand> = new Set([
    'refresh',
    'openFile',
    'autoFix',
    'saveViewState'
]);

export const ALLOWED_AUTO_FIX_RULES: ReadonlySet<HealthDashboardAutoFixRuleId> = new Set([
    'undefined-steps'
]);

export type HealthDashboardWebviewMessage =
    | { protocolVersion?: WebviewProtocolVersion; command: 'refresh' }
    | { protocolVersion?: WebviewProtocolVersion; command: 'openFile'; uri: string; line?: number }
    | { protocolVersion?: WebviewProtocolVersion; command: 'autoFix'; ruleId: HealthDashboardAutoFixRuleId; uri?: string; line?: number }
    | { protocolVersion?: WebviewProtocolVersion; command: 'saveViewState'; expandedPanels: string[]; activeFilterType: string };

export interface ValidateHealthDashboardMessageOptions {
    /** When true, rejects messages that omit `protocolVersion`. */
    requireProtocolVersion?: boolean;
    /** URI allowlist validator (defaults to `isAllowedOpenFileUri` at host boundary). */
    validateUri: (rawUri: string) => string | undefined;
}

const REFRESH_KEYS = new Set(['protocolVersion', 'command']);
const OPEN_FILE_KEYS = new Set(['protocolVersion', 'command', 'uri', 'line']);
const AUTO_FIX_KEYS = new Set(['protocolVersion', 'command', 'ruleId', 'uri', 'line']);
const SAVE_VIEW_STATE_KEYS = new Set(['protocolVersion', 'command', 'expandedPanels', 'activeFilterType']);
const SAFE_DASHBOARD_STATE_TOKEN_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SAFE_DASHBOARD_FILTER_TYPE_RE = /^[a-zA-Z0-9_-](?:[a-zA-Z0-9 _-]{0,62}[a-zA-Z0-9_-])?$/;
const MAX_DASHBOARD_STATE_PANELS = 20;

/**
 * Strictly validates untrusted messages posted from the Project Health Dashboard
 * webview before executing any extension host action.
 */
export function validateHealthDashboardMessage(
    raw: unknown,
    options: ValidateHealthDashboardMessageOptions
): HealthDashboardWebviewMessage | undefined {
    if (!isPlainRecord(raw)) {
        return undefined;
    }
    if (!isWithinPayloadSizeLimit(raw, MAX_HEALTH_DASHBOARD_PAYLOAD_BYTES)) {
        return undefined;
    }
    if (!isValidProtocolVersion(raw.protocolVersion, options.requireProtocolVersion)) {
        return undefined;
    }
    if (typeof raw.command !== 'string' || !ALLOWED_HEALTH_DASHBOARD_COMMANDS.has(raw.command as HealthDashboardCommand)) {
        return undefined;
    }

    const protocolVersion = raw.protocolVersion === HEALTH_DASHBOARD_PROTOCOL_VERSION
        ? HEALTH_DASHBOARD_PROTOCOL_VERSION
        : undefined;

    switch (raw.command) {
        case 'refresh': {
            if (!hasOnlyAllowedKeys(raw, REFRESH_KEYS)) {
                return undefined;
            }
            return protocolVersion ? { protocolVersion, command: 'refresh' } : { command: 'refresh' };
        }

        case 'openFile': {
            if (!hasOnlyAllowedKeys(raw, OPEN_FILE_KEYS)) {
                return undefined;
            }
            if (typeof raw.uri !== 'string' || raw.uri.trim().length === 0 || raw.uri.length > MAX_WEBVIEW_URI_LENGTH || hasControlChars(raw.uri)) {
                return undefined;
            }
            const normalizedUri = options.validateUri(raw.uri);
            if (!normalizedUri) {
                return undefined;
            }
            let line: number | undefined;
            if (raw.line !== undefined) {
                // Dashboard links pass 0 when line is omitted or >= 1 for 1-based line jumps
                const validLine = validateBoundedLine(raw.line, 0);
                if (validLine === undefined) {
                    return undefined;
                }
                line = validLine;
            }
            return protocolVersion
                ? { protocolVersion, command: 'openFile', uri: normalizedUri, line }
                : { command: 'openFile', uri: normalizedUri, line };
        }

        case 'autoFix': {
            if (!hasOnlyAllowedKeys(raw, AUTO_FIX_KEYS)) {
                return undefined;
            }
            const ruleId = validateBoundedId(raw.ruleId, 64);
            if (!ruleId || !ALLOWED_AUTO_FIX_RULES.has(ruleId as HealthDashboardAutoFixRuleId)) {
                return undefined;
            }
            let normalizedUri: string | undefined;
            if (raw.uri !== undefined && raw.uri !== '') {
                if (typeof raw.uri !== 'string' || raw.uri.length > MAX_WEBVIEW_URI_LENGTH || hasControlChars(raw.uri)) {
                    return undefined;
                }
                normalizedUri = options.validateUri(raw.uri);
                if (!normalizedUri) {
                    return undefined;
                }
            }
            let line: number | undefined;
            if (raw.line !== undefined) {
                const validLine = validateBoundedLine(raw.line, 0);
                if (validLine === undefined) {
                    return undefined;
                }
                line = validLine;
            }
            return protocolVersion
                ? { protocolVersion, command: 'autoFix', ruleId: ruleId as HealthDashboardAutoFixRuleId, uri: normalizedUri, line }
                : { command: 'autoFix', ruleId: ruleId as HealthDashboardAutoFixRuleId, uri: normalizedUri, line };
        }

        case 'saveViewState': {
            if (!hasOnlyAllowedKeys(raw, SAVE_VIEW_STATE_KEYS)) {
                return undefined;
            }
            if (!Array.isArray(raw.expandedPanels) || raw.expandedPanels.length > MAX_DASHBOARD_STATE_PANELS) {
                return undefined;
            }
            const expandedPanels: string[] = [];
            for (const entry of raw.expandedPanels) {
                if (typeof entry !== 'string' || !SAFE_DASHBOARD_STATE_TOKEN_RE.test(entry)) {
                    return undefined;
                }
                if (!expandedPanels.includes(entry)) {
                    expandedPanels.push(entry);
                }
            }
            if (typeof raw.activeFilterType !== 'string') {
                return undefined;
            }
            const activeFilterType = raw.activeFilterType.trim();
            if (activeFilterType.length > 0 && !SAFE_DASHBOARD_FILTER_TYPE_RE.test(activeFilterType)) {
                return undefined;
            }
            return protocolVersion
                ? { protocolVersion, command: 'saveViewState', expandedPanels, activeFilterType }
                : { command: 'saveViewState', expandedPanels, activeFilterType };
        }

        default:
            return undefined;
    }
}
