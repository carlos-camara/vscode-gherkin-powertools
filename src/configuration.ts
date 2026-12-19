import * as vscode from 'vscode';
import { WorkspaceEventBus } from './eventBus';
import { ResourceIdentity } from './utils/resourceIdentity';
import { logger } from './logger';
import {
    ConfigLoadErrorCategory,
    ConfigLoadStatus,
    PRIMARY_PROJECT_CONFIG_FILENAME,
    ProjectConfiguration,
    classifyConfigFsError,
    extractJsonParseLocation,
    joinConfigChildUri
} from './projectConfigResolution';

export type { ConfigLoadErrorCategory, ConfigLoadStatus, ProjectConfiguration };

interface Configuration {
    indentation: { steps: number; };
    tables: { alignToKeyword: boolean; };
    docStrings: { alignToKeyword: boolean; formatJson: 'tagged' | 'auto' | 'off'; };
    tags: { format: 'wrap' | 'singleLine'; sort: 'preserve' | 'alphabetical'; };
    emptyLines: { betweenScenarios: number; };
    formatter: { enabled: boolean; };
    linter: { enabled: boolean; enabledRules: string[]; };
    rules: Record<string, RuleConfigValue>;
    behave: { stepGlobs: string[]; ignoreGlobs: string[]; additionalArguments: string[]; execution: { executable: string; arguments: string[] }; localExecutable?: string; };
    featureGlobs: string[];
}

import { DEFAULT_CONFIG, DEFAULT_RULE_CONFIG } from './defaults';
import { RULES_REGISTRY, RuleConfigValue, validateRuleConfigValue } from './rules';

export { DEFAULT_CONFIG, DEFAULT_RULE_CONFIG };

const PROFILES: Record<string, Partial<Configuration>> = {
    custom: JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
    strict: {
        ...JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
        tags: { format: 'wrap', sort: 'alphabetical' }
    },
    team: JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
    minimal: {
        ...JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
        indentation: { steps: 2 },
        tables: { alignToKeyword: false },
        docStrings: { alignToKeyword: false, formatJson: 'auto' },
        tags: { format: 'singleLine', sort: 'preserve' },
        emptyLines: { betweenScenarios: 0 }
    },
    legacy: {
        ...JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
        indentation: { steps: 2 },
        tables: { alignToKeyword: false },
        docStrings: { alignToKeyword: true, formatJson: 'auto' }
    }
};
interface ConfigError {
    key: string;
    message: string;
}

/**
 * Pure function to validate and merge parsed JSON against the base configuration.
 * Respects precedence when baseConfig is provided (Project > Workspace > User > Default).
 * Extracted to allow CLI/testing usage without depending on VS Code API.
 */
export function validateAndMergeConfig(parsed: any, baseConfig?: Configuration): { errors: ConfigError[], config: Configuration } {
    const errors: ConfigError[] = [];
    const config: Configuration = JSON.parse(JSON.stringify(baseConfig || DEFAULT_CONFIG));

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        errors.push({ key: 'root', message: 'Configuration must be a JSON object.' });
        return { errors, config };
    }

    const validSections = ['profile', 'indentation', 'tables', 'docStrings', 'tags', 'emptyLines', 'formatter', 'linter', 'rules', 'behave'];

    for (const key of Object.keys(parsed)) {
        if (!validSections.includes(key)) {
            errors.push({ key, message: `Unknown configuration section: "${key}".` });
            continue;
        }

        if (key === 'profile') {
            if (typeof parsed[key] !== 'string' || !PROFILES[parsed[key]]) {
                errors.push({ key, message: `"profile" must be one of: custom, strict, team, minimal, legacy.` });
            }
            continue; // Applied before validation
        }

        if (typeof parsed[key] !== 'object' || parsed[key] === null || Array.isArray(parsed[key])) {
            errors.push({ key, message: `Section "${key}" must be an object.` });
            continue;
        }

        const section = parsed[key];

        if (key === 'indentation') {
            for (const subKey of Object.keys(section)) {
                if (subKey === 'steps') {
                    if (typeof section[subKey] !== 'number') {
                        errors.push({ key: subKey, message: `"indentation.steps" must be a number.` });
                    } else {
                        config.indentation.steps = section[subKey];
                    }
                } else {
                    errors.push({ key: subKey, message: `Unknown property in indentation: "${subKey}".` });
                }
            }
        } else if (key === 'tables') {
            for (const subKey of Object.keys(section)) {
                if (subKey === 'alignToKeyword') {
                    if (typeof section[subKey] !== 'boolean') {
                        errors.push({ key: subKey, message: `"tables.alignToKeyword" must be a boolean.` });
                    } else {
                        config.tables.alignToKeyword = section[subKey];
                    }
                } else {
                    errors.push({ key: subKey, message: `Unknown property in tables: "${subKey}".` });
                }
            }
        } else if (key === 'docStrings') {
            for (const subKey of Object.keys(section)) {
                if (subKey === 'alignToKeyword') {
                    if (typeof section[subKey] !== 'boolean') {
                        errors.push({ key: subKey, message: `"docStrings.alignToKeyword" must be a boolean.` });
                    } else {
                        config.docStrings.alignToKeyword = section[subKey];
                    }
                } else if (subKey === 'formatJson') {
                    if (section[subKey] !== 'tagged' && section[subKey] !== 'auto' && section[subKey] !== 'off') {
                        errors.push({ key: subKey, message: `"docStrings.formatJson" must be 'tagged', 'auto', or 'off'.` });
                    } else {
                        config.docStrings.formatJson = section[subKey];
                    }
                } else {
                    errors.push({ key: subKey, message: `Unknown property in docStrings: "${subKey}".` });
                }
            }
        } else if (key === 'tags') {
            for (const subKey of Object.keys(section)) {
                if (subKey === 'format') {
                    if (section[subKey] !== 'wrap' && section[subKey] !== 'singleLine') {
                        errors.push({ key: subKey, message: `"tags.format" must be 'wrap' or 'singleLine'.` });
                    } else {
                        config.tags.format = section[subKey];
                    }
                } else if (subKey === 'sort') {
                    if (section[subKey] !== 'preserve' && section[subKey] !== 'alphabetical') {
                        errors.push({ key: subKey, message: `"tags.sort" must be 'preserve' or 'alphabetical'.` });
                    } else {
                        config.tags.sort = section[subKey];
                    }
                } else {
                    errors.push({ key: subKey, message: `Unknown property in tags: "${subKey}".` });
                }
            }
        } else if (key === 'emptyLines') {
            for (const subKey of Object.keys(section)) {
                if (subKey === 'betweenScenarios') {
                    if (typeof section[subKey] !== 'number') {
                        errors.push({ key: subKey, message: `"emptyLines.betweenScenarios" must be a number.` });
                    } else {
                        config.emptyLines.betweenScenarios = section[subKey];
                    }
                } else {
                    errors.push({ key: subKey, message: `Unknown property in emptyLines: "${subKey}".` });
                }
            }
        } else if (key === 'formatter') {
            for (const subKey of Object.keys(section)) {
                if (subKey === 'enabled') {
                    if (typeof section[subKey] !== 'boolean') {
                        errors.push({ key: subKey, message: `"formatter.enabled" must be a boolean.` });
                    } else {
                        config.formatter.enabled = section[subKey];
                    }
                } else {
                    errors.push({ key: subKey, message: `Unknown property in formatter: "${subKey}".` });
                }
            }
        } else if (key === 'linter') {
            for (const subKey of Object.keys(section)) {
                if (subKey === 'enabled') {
                    if (typeof section[subKey] !== 'boolean') {
                        errors.push({ key: subKey, message: `"linter.enabled" must be a boolean.` });
                    } else {
                        config.linter.enabled = section[subKey];
                    }
                } else if (subKey === 'enabledRules') {
                    const validRules = ['MISSING_COLON', 'INVALID_KEYWORD', 'SEMANTIC_ERROR', 'TABLE_INCONSISTENCY', 'UNDEFINED_STEP', 'AMBIGUOUS_STEP'];
                    if (!Array.isArray(section[subKey]) || !section[subKey].every((r: any) => typeof r === 'string' && validRules.includes(r))) {
                        errors.push({ key: subKey, message: `"linter.enabledRules" must be an array of valid rule IDs: ${validRules.join(', ')}.` });
                    } else {
                        config.linter.enabledRules = section[subKey];
                    }
                } else {
                    errors.push({ key: subKey, message: `Unknown property in linter: "${subKey}".` });
                }
            }
        } else if (key === 'rules') {
            for (const subKey of Object.keys(section)) {
                if (RULES_REGISTRY[subKey]) {
                    const validation = validateRuleConfigValue(subKey, section[subKey]);
                    if (validation.valid && validation.normalized !== undefined) {
                        config.rules[subKey] = validation.normalized;
                    } else {
                        errors.push({
                            key: subKey,
                            message: validation.error || `"rules.${subKey}" must be a valid severity string or rule configuration object.`
                        });
                    }
                } else {
                    errors.push({ key: subKey, message: `Unknown rule ID in rules: "${subKey}".` });
                }
            }
        } else if (key === 'behave') {
            for (const subKey of Object.keys(section)) {
                if (subKey === 'stepGlobs' || subKey === 'ignoreGlobs' || subKey === 'additionalArguments') {
                    if (!Array.isArray(section[subKey]) || !section[subKey].every((i: any) => typeof i === 'string')) {
                        errors.push({ key: subKey, message: `"behave.${subKey}" must be an array of strings.` });
                    } else {
                        if (subKey === 'stepGlobs') { config.behave.stepGlobs = section[subKey]; }
                        if (subKey === 'ignoreGlobs') { config.behave.ignoreGlobs = section[subKey]; }
                        if (subKey === 'additionalArguments') { config.behave.additionalArguments = section[subKey]; }
                    }
                } else if (subKey === 'execution') {
                    const execObj = section[subKey];
                    if (typeof execObj !== 'object' || execObj === null || Array.isArray(execObj)) {
                        errors.push({ key: subKey, message: `"behave.execution" must be an object.` });
                    } else {
                        if (typeof execObj.executable === 'string') {
                            config.behave.execution.executable = execObj.executable;
                        } else if (execObj.executable !== undefined) {
                            errors.push({ key: 'execution.executable', message: `"behave.execution.executable" must be a string.` });
                        }

                        if (Array.isArray(execObj.arguments) && execObj.arguments.every((i: any) => typeof i === 'string')) {
                            config.behave.execution.arguments = execObj.arguments;
                        } else if (execObj.arguments !== undefined) {
                            errors.push({ key: 'execution.arguments', message: `"behave.execution.arguments" must be an array of strings.` });
                        }
                    }
                } else if (subKey === 'localExecutable') {
                    errors.push({ key: subKey, message: `"behave.localExecutable" is a machine-specific override and cannot be defined in the portable project configuration.` });
                } else {
                    errors.push({ key: subKey, message: `Unknown property in behave: "${subKey}".` });
                }
            }
        }
    }

    return { errors, config };
}

export interface LastValidProjectConfigSnapshot {
    readonly uri?: vscode.Uri;
    readonly fileName?: string;
    readonly parsed: Record<string, unknown>;
    readonly profile?: string;
    readonly capturedAt: number;
}

export interface ConfigurationLoader {
    load(workspaceFolder: vscode.WorkspaceFolder | undefined): Promise<ProjectConfiguration | null>;
}

export class ConfigurationService {
    private cache = new Map<string, Configuration>();
    private projectConfigs = new Map<string, ProjectConfiguration>();
    private lastValidProjectConfigs = new Map<string, LastValidProjectConfigSnapshot>();
    private loadStatuses = new Map<string, ConfigLoadStatus>();
    private lastNotifiedAccessError = new Map<string, string>();
    private trackedDiagnosticUris = new Map<string, vscode.Uri[]>();
    private loadGenerations = new Map<string, number>();
    private diagnosticCollection: vscode.DiagnosticCollection;
    private loader: ConfigurationLoader;
    private eventBus?: WorkspaceEventBus;

    constructor(diagnosticCollection: vscode.DiagnosticCollection, loader: ConfigurationLoader) {
        this.diagnosticCollection = diagnosticCollection;
        this.loader = loader;
    }

    private getFolderKey(workspaceFolder: vscode.WorkspaceFolder | undefined): string {
        return workspaceFolder ? ResourceIdentity.getCanonicalUriString(workspaceFolder.uri) : 'global';
    }

    private clearFolderDiagnostics(folderKey: string): void {
        const previousUris = this.trackedDiagnosticUris.get(folderKey);
        if (previousUris) {
            for (const uri of previousUris) {
                this.diagnosticCollection.delete(uri);
            }
            this.trackedDiagnosticUris.delete(folderKey);
        }
    }

    private notifyAccessFailureOnce(folderKey: string, status: ConfigLoadStatus): void {
        if (status.category !== 'permission' && status.category !== 'io_error') {
            return;
        }
        const uriKey = status.uri ? ResourceIdentity.getCanonicalUriString(status.uri) : folderKey;
        const signature = `${status.category}:${status.code ?? 'UNKNOWN'}:${uriKey}`;
        if (this.lastNotifiedAccessError.get(folderKey) === signature) {
            return;
        }
        this.lastNotifiedAccessError.set(folderKey, signature);

        const message = status.message || 'Unable to load project configuration file.';
        logger.warn(`ConfigurationService: ${message}`);
        try {
            const showWarn = vscode.window?.showWarningMessage;
            if (typeof showWarn === 'function') {
                void Promise.resolve(showWarn(message)).catch(() => {
                    // Ignore UI notification failures in headless/test hosts
                });
            }
        } catch {
            // Ignore UI notification failures in headless/CLI hosts
        }
    }

    public setEventBus(eventBus: WorkspaceEventBus) {
        this.eventBus = eventBus;
    }

    public async initialize(): Promise<void> {
        if (vscode.workspace.workspaceFolders) {
            for (const folder of vscode.workspace.workspaceFolders) {
                await this.loadConfiguration(folder.uri);
            }
        } else {
            await this.loadConfiguration(undefined);
        }
    }

    public async loadConfiguration(uri?: vscode.Uri): Promise<void> {
        const workspaceFolder = uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
        const folderKey = this.getFolderKey(workspaceFolder);
        const gen = (this.loadGenerations.get(folderKey) ?? 0) + 1;
        this.loadGenerations.set(folderKey, gen);

        try {
            const projectConfig = await this.loader.load(workspaceFolder);
            if (this.loadGenerations.get(folderKey) !== gen) {
                return;
            }
            if (projectConfig) {
                this.projectConfigs.set(folderKey, projectConfig);
            } else {
                this.projectConfigs.delete(folderKey);
            }
        } catch (err: unknown) {
            if (this.loadGenerations.get(folderKey) !== gen) {
                return;
            }
            const isRemote = Boolean(
                (workspaceFolder && workspaceFolder.uri.scheme !== 'file') ||
                (uri && uri.scheme !== 'file')
            );
            const classified = classifyConfigFsError(err, isRemote);
            if (classified.kind === 'missing' || classified.kind === 'directory') {
                this.projectConfigs.delete(folderKey);
            } else if (classified.kind === 'permission' || classified.kind === 'io_error') {
                const targetUri = workspaceFolder
                    ? joinConfigChildUri(workspaceFolder.uri, PRIMARY_PROJECT_CONFIG_FILENAME)
                    : uri;
                this.projectConfigs.set(folderKey, {
                    content: '',
                    parsed: null,
                    uri: targetUri,
                    fileName: PRIMARY_PROJECT_CONFIG_FILENAME,
                    errorCategory: classified.kind,
                    readError: classified.message,
                    readErrorCode: classified.code,
                    isRemoteError: classified.isRemote ?? isRemote
                });
            } else {
                this.projectConfigs.delete(folderKey);
            }
        }

        this.recalculateAndEmit(workspaceFolder, uri);
    }

    public getActiveProjectConfig(uri?: vscode.Uri): ProjectConfiguration | undefined {
        const workspaceFolder = uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
        return this.projectConfigs.get(this.getFolderKey(workspaceFolder));
    }

    public getLastValidProjectConfig(uri?: vscode.Uri): LastValidProjectConfigSnapshot | undefined {
        const workspaceFolder = uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
        const snapshot = this.lastValidProjectConfigs.get(this.getFolderKey(workspaceFolder));
        if (!snapshot) {
            return undefined;
        }
        return {
            ...snapshot,
            parsed: JSON.parse(JSON.stringify(snapshot.parsed))
        };
    }

    public getLoadStatus(uri?: vscode.Uri): ConfigLoadStatus {
        const workspaceFolder = uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
        const folderKey = this.getFolderKey(workspaceFolder);
        return this.loadStatuses.get(folderKey) ?? { category: 'not_found', usingLastValidSnapshot: false };
    }

    public removeWorkspaceFolder(folderUri: vscode.Uri): void {
        const folderKey = ResourceIdentity.getCanonicalUriString(folderUri);
        const gen = (this.loadGenerations.get(folderKey) ?? 0) + 1;
        this.loadGenerations.set(folderKey, gen);
        this.cache.delete(folderKey);
        this.projectConfigs.delete(folderKey);
        this.lastValidProjectConfigs.delete(folderKey);
        this.loadStatuses.delete(folderKey);
        this.lastNotifiedAccessError.delete(folderKey);
        this.clearFolderDiagnostics(folderKey);
    }

    private applyLastValidSnapshotOrFallback(
        folderKey: string,
        uri: vscode.Uri | undefined,
        fallbackVsCodeConfig: Configuration
    ): { config: Configuration; usingLastValidSnapshot: boolean; lastValidUri?: vscode.Uri } {
        const snapshot = this.lastValidProjectConfigs.get(folderKey);
        if (!snapshot) {
            return { config: fallbackVsCodeConfig, usingLastValidSnapshot: false };
        }
        const baseWithProfile = this.getVsCodeSettings(uri, snapshot.profile);
        const { config } = validateAndMergeConfig(snapshot.parsed, baseWithProfile);
        return {
            config,
            usingLastValidSnapshot: true,
            lastValidUri: snapshot.uri
        };
    }

    public getConfiguration(uri: vscode.Uri | undefined): Configuration {
        const workspaceFolder = uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
        const folderKey = this.getFolderKey(workspaceFolder);

        if (this.cache.has(folderKey)) {
            return this.cache.get(folderKey)!;
        }

        const config = this.resolveConfiguration(workspaceFolder, uri);
        this.cache.set(folderKey, config);
        return config;
    }

    public invalidateCache(uri?: vscode.Uri) {
        if (uri) {
            const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
            if (workspaceFolder) {
                this.recalculateAndEmit(workspaceFolder, uri);
            }
        } else {
            if (vscode.workspace.workspaceFolders) {
                for (const folder of vscode.workspace.workspaceFolders) {
                    this.recalculateAndEmit(folder, folder.uri);
                }
            }
            this.recalculateAndEmit(undefined, undefined);
        }
    }

    private recalculateAndEmit(workspaceFolder: vscode.WorkspaceFolder | undefined, uri: vscode.Uri | undefined) {
        const folderKey = this.getFolderKey(workspaceFolder);
        const oldConfig = this.cache.get(folderKey);

        // Re-resolve
        const newConfig = this.resolveConfiguration(workspaceFolder, uri);
        this.cache.set(folderKey, newConfig);

        if (!oldConfig || !this.eventBus) return;

        if (JSON.stringify(oldConfig.behave.stepGlobs) !== JSON.stringify(newConfig.behave.stepGlobs) ||
            JSON.stringify(oldConfig.behave.ignoreGlobs) !== JSON.stringify(newConfig.behave.ignoreGlobs)) {
            this.eventBus.publish({ type: 'stepDiscoveryConfigChanged', folder: workspaceFolder });
        }

        if (JSON.stringify(oldConfig.featureGlobs) !== JSON.stringify(newConfig.featureGlobs)) {
            this.eventBus.publish({ type: 'featureDiscoveryConfigChanged', folder: workspaceFolder });
        }

        if (JSON.stringify(oldConfig.linter) !== JSON.stringify(newConfig.linter) ||
            JSON.stringify(oldConfig.rules) !== JSON.stringify(newConfig.rules)) {
            this.eventBus.publish({ type: 'diagnosticsConfigChanged', folder: workspaceFolder });
        }

        if (JSON.stringify(oldConfig.indentation) !== JSON.stringify(newConfig.indentation) ||
            JSON.stringify(oldConfig.tables) !== JSON.stringify(newConfig.tables) ||
            JSON.stringify(oldConfig.docStrings) !== JSON.stringify(newConfig.docStrings) ||
            JSON.stringify(oldConfig.emptyLines) !== JSON.stringify(newConfig.emptyLines) ||
            JSON.stringify(oldConfig.tags) !== JSON.stringify(newConfig.tags) ||
            oldConfig.formatter.enabled !== newConfig.formatter.enabled) {
            this.eventBus.publish({ type: 'formattingConfigChanged', folder: workspaceFolder });
        }

        if (JSON.stringify(oldConfig.behave.execution) !== JSON.stringify(newConfig.behave.execution) ||
            JSON.stringify(oldConfig.behave.additionalArguments) !== JSON.stringify(newConfig.behave.additionalArguments) ||
            oldConfig.behave.localExecutable !== newConfig.behave.localExecutable) {
            this.eventBus.publish({ type: 'executionConfigChanged', folder: workspaceFolder });
        }
    }

    private resolveConfiguration(workspaceFolder: vscode.WorkspaceFolder | undefined, uri: vscode.Uri | undefined): Configuration {
        const folderKey = this.getFolderKey(workspaceFolder);
        const projectConfig = this.projectConfigs.get(folderKey);

        // Always clear previously tracked diagnostics for this folder so deleted or
        // superseded config files never retain stale Problems entries.
        this.clearFolderDiagnostics(folderKey);

        let parsedProjectConfig: any = null;
        let projectProfile: string | undefined = undefined;
        let fileContent = '';

        if (projectConfig) {
            fileContent = projectConfig.content;
            parsedProjectConfig = projectConfig.parsed;
            if (parsedProjectConfig && typeof parsedProjectConfig.profile === 'string') {
                projectProfile = parsedProjectConfig.profile;
            }
        }

        const vsCodeConfig = this.getVsCodeSettings(uri, projectProfile);
        const nextTrackedUris: vscode.Uri[] = [];
        const activeLabel = projectConfig?.fileName || PRIMARY_PROJECT_CONFIG_FILENAME;

        if (projectConfig?.shadowedUris && projectConfig.shadowedUris.length > 0) {
            for (const shadowedUri of projectConfig.shadowedUris) {
                const warnDiag = new vscode.Diagnostic(
                    new vscode.Range(0, 0, 0, 100),
                    `Ignored project configuration alias: "${activeLabel}" takes higher precedence in this workspace root.`,
                    vscode.DiagnosticSeverity.Warning
                );
                warnDiag.source = 'Gherkin PowerTools';
                warnDiag.code = 'config-shadowed-alias';
                this.diagnosticCollection.set(shadowedUri, [warnDiag]);
                nextTrackedUris.push(shadowedUri);
            }
        }

        if (!projectConfig) {
            // Explicit deletion / missing file: clear retained snapshot so workspace cleanly
            // reverts to VS Code settings and defaults instead of retaining a deleted file.
            this.lastValidProjectConfigs.delete(folderKey);
            this.lastNotifiedAccessError.delete(folderKey);
            this.loadStatuses.set(folderKey, { category: 'not_found', usingLastValidSnapshot: false });
            return vsCodeConfig;
        }

        if (projectConfig.readError || projectConfig.errorCategory === 'permission' || projectConfig.errorCategory === 'io_error') {
            const category: 'permission' | 'io_error' = projectConfig.errorCategory === 'permission'
                || (projectConfig.readErrorCode !== undefined && /EACCES|EPERM|NoPermissions/i.test(projectConfig.readErrorCode))
                ? 'permission'
                : 'io_error';
            const code = projectConfig.readErrorCode || (category === 'permission' ? 'EACCES' : 'EIO');
            const detail = projectConfig.readError || code;
            const isRemote = Boolean(projectConfig.isRemoteError || (projectConfig.uri && projectConfig.uri.scheme !== 'file'));
            const resolved = this.applyLastValidSnapshotOrFallback(folderKey, uri, vsCodeConfig);
            const fallbackSuffix = resolved.usingLastValidSnapshot
                ? 'keeping the last valid project configuration active.'
                : 'falling back to VS Code settings and defaults.';
            const diagMessage = category === 'permission'
                ? `Unable to read project configuration "${activeLabel}" (${code}): ${detail}. Check file permissions; ${fallbackSuffix}`
                : `Unable to read ${isRemote ? 'remote ' : ''}project configuration "${activeLabel}" (${code}): ${detail}. Verify ${isRemote ? 'remote workspace connection' : 'filesystem availability'}; ${fallbackSuffix}`;

            if (projectConfig.uri) {
                const range = new vscode.Range(0, 0, 0, 100);
                const diag = new vscode.Diagnostic(range, diagMessage, vscode.DiagnosticSeverity.Error);
                diag.source = 'Gherkin PowerTools';
                diag.code = category === 'permission' ? 'config-permission-error' : 'config-io-error';
                this.diagnosticCollection.set(projectConfig.uri, [diag]);
                nextTrackedUris.push(projectConfig.uri);
            }
            if (nextTrackedUris.length > 0) {
                this.trackedDiagnosticUris.set(folderKey, nextTrackedUris);
            }
            const status: ConfigLoadStatus = {
                category,
                uri: projectConfig.uri,
                fileName: activeLabel,
                code,
                message: diagMessage,
                isRemote,
                usingLastValidSnapshot: resolved.usingLastValidSnapshot,
                ...(resolved.lastValidUri ? { lastValidUri: resolved.lastValidUri } : {}),
                shadowedUris: projectConfig.shadowedUris
            };
            this.loadStatuses.set(folderKey, status);
            this.notifyAccessFailureOnce(folderKey, status);
            return resolved.config;
        }

        const trimmedContent = fileContent.trim();
        const isInvalidJson = projectConfig.errorCategory === 'invalid_json'
            || projectConfig.parseError !== undefined
            || (parsedProjectConfig === null && trimmedContent !== '' && trimmedContent !== 'null');

        if (isInvalidJson) {
            this.lastNotifiedAccessError.delete(folderKey);
            const resolved = this.applyLastValidSnapshotOrFallback(folderKey, uri, vsCodeConfig);
            const baseDetail = projectConfig.parseError
                ? `Invalid JSON in ${activeLabel}: ${projectConfig.parseError}`
                : `Invalid JSON in ${activeLabel}. Fix JSON syntax to enable team configuration overrides.`;
            const detail = resolved.usingLastValidSnapshot
                ? `${baseDetail} Keeping last valid project configuration active until fixed.`
                : baseDetail;
            if (projectConfig.uri) {
                const loc = extractJsonParseLocation(fileContent, projectConfig.parseError);
                const lineText = fileContent.split(/\r?\n/)[loc.line] ?? '';
                const startCol = Math.min(loc.col, lineText.length);
                const endCol = Math.max(startCol, Math.min(lineText.length, startCol + 100));
                const range = new vscode.Range(loc.line, startCol, loc.line, endCol);
                const diag = new vscode.Diagnostic(range, detail, vscode.DiagnosticSeverity.Error);
                diag.source = 'Gherkin PowerTools';
                diag.code = 'config-invalid-json';
                this.diagnosticCollection.set(projectConfig.uri, [diag]);
                nextTrackedUris.push(projectConfig.uri);
            }
            if (nextTrackedUris.length > 0) {
                this.trackedDiagnosticUris.set(folderKey, nextTrackedUris);
            }
            this.loadStatuses.set(folderKey, {
                category: 'invalid_json',
                uri: projectConfig.uri,
                fileName: activeLabel,
                message: detail,
                usingLastValidSnapshot: resolved.usingLastValidSnapshot,
                ...(resolved.lastValidUri ? { lastValidUri: resolved.lastValidUri } : {}),
                shadowedUris: projectConfig.shadowedUris
            });
            return resolved.config;
        }

        if (parsedProjectConfig === null && trimmedContent === '') {
            this.lastNotifiedAccessError.delete(folderKey);
            const resolved = this.applyLastValidSnapshotOrFallback(folderKey, uri, vsCodeConfig);
            if (resolved.usingLastValidSnapshot) {
                // Empty/0-byte file after a previously valid snapshot indicates a partial/truncated save
                const detail = `Project configuration "${activeLabel}" is temporarily empty (partial save); keeping last valid project configuration active until valid JSON is saved.`;
                if (projectConfig.uri) {
                    const diag = new vscode.Diagnostic(
                        new vscode.Range(0, 0, 0, 100),
                        detail,
                        vscode.DiagnosticSeverity.Warning
                    );
                    diag.source = 'Gherkin PowerTools';
                    diag.code = 'config-invalid-json';
                    this.diagnosticCollection.set(projectConfig.uri, [diag]);
                    nextTrackedUris.push(projectConfig.uri);
                }
                if (nextTrackedUris.length > 0) {
                    this.trackedDiagnosticUris.set(folderKey, nextTrackedUris);
                }
                this.loadStatuses.set(folderKey, {
                    category: 'invalid_json',
                    uri: projectConfig.uri,
                    fileName: activeLabel,
                    message: detail,
                    usingLastValidSnapshot: true,
                    ...(resolved.lastValidUri ? { lastValidUri: resolved.lastValidUri } : {}),
                    shadowedUris: projectConfig.shadowedUris
                });
                return resolved.config;
            }
            if (projectConfig.uri) {
                this.diagnosticCollection.delete(projectConfig.uri);
            }
            if (nextTrackedUris.length > 0) {
                this.trackedDiagnosticUris.set(folderKey, nextTrackedUris);
            }
            this.loadStatuses.set(folderKey, {
                category: 'ok',
                uri: projectConfig.uri,
                fileName: activeLabel,
                usingLastValidSnapshot: false,
                shadowedUris: projectConfig.shadowedUris
            });
            return vsCodeConfig;
        }

        const { errors, config } = validateAndMergeConfig(parsedProjectConfig, vsCodeConfig);
        this.lastNotifiedAccessError.delete(folderKey);

        if (errors.length > 0) {
            const resolved = this.applyLastValidSnapshotOrFallback(folderKey, uri, config);
            if (projectConfig.uri) {
                const diagnostics = errors.map(err => {
                    let line = 0;
                    const lines = fileContent.split('\n');
                    const idx = lines.findIndex(l => l.includes(`"${err.key}"`));
                    if (idx >= 0) { line = idx; }
                    const range = new vscode.Range(line, 0, line, 100);
                    const diag = new vscode.Diagnostic(range, err.message, vscode.DiagnosticSeverity.Error);
                    diag.source = 'Gherkin PowerTools';
                    diag.code = 'config-schema-error';
                    return diag;
                });
                this.diagnosticCollection.set(projectConfig.uri, diagnostics);
                nextTrackedUris.push(projectConfig.uri);
            }
            if (nextTrackedUris.length > 0) {
                this.trackedDiagnosticUris.set(folderKey, nextTrackedUris);
            }
            this.loadStatuses.set(folderKey, {
                category: 'schema_error',
                uri: projectConfig.uri,
                fileName: activeLabel,
                schemaErrorCount: errors.length,
                message: resolved.usingLastValidSnapshot
                    ? `${activeLabel} has ${errors.length} schema validation error${errors.length === 1 ? '' : 's'} (${errors[0].message}); keeping last valid project configuration active.`
                    : `${activeLabel} has ${errors.length} schema validation error${errors.length === 1 ? '' : 's'}: ${errors[0].message}`,
                usingLastValidSnapshot: resolved.usingLastValidSnapshot,
                ...(resolved.lastValidUri ? { lastValidUri: resolved.lastValidUri } : {}),
                shadowedUris: projectConfig.shadowedUris
            });
            return resolved.config;
        }

        // Valid configuration: capture immutable last-valid snapshot for this workspace root
        this.lastValidProjectConfigs.set(folderKey, {
            uri: projectConfig.uri,
            fileName: activeLabel,
            parsed: JSON.parse(JSON.stringify(parsedProjectConfig)),
            profile: projectProfile,
            capturedAt: Date.now()
        });

        if (projectConfig.uri) {
            this.diagnosticCollection.delete(projectConfig.uri);
            this.loadStatuses.set(folderKey, {
                category: 'ok',
                uri: projectConfig.uri,
                fileName: activeLabel,
                usingLastValidSnapshot: false,
                shadowedUris: projectConfig.shadowedUris
            });
        } else {
            this.loadStatuses.set(folderKey, {
                category: 'ok',
                fileName: activeLabel,
                usingLastValidSnapshot: false
            });
        }

        if (nextTrackedUris.length > 0) {
            this.trackedDiagnosticUris.set(folderKey, nextTrackedUris);
        }

        return config;
    }

    private getVsCodeSettings(uri: vscode.Uri | undefined, projectProfile?: string): Configuration {
        const workspaceConfig = vscode.workspace.getConfiguration('gherkinPowerTools', uri);
        const profileName = projectProfile || workspaceConfig.get<string>('profile') || 'custom';
        const baseConfig = PROFILES[profileName] || PROFILES['custom'];
        const config: Configuration = JSON.parse(JSON.stringify(baseConfig));

        const getOverride = <T>(key: string): T | undefined => {
            const inspect = workspaceConfig.inspect<T>(key);
            if (inspect) {
                if (inspect.workspaceFolderValue !== undefined) return inspect.workspaceFolderValue;
                if (inspect.workspaceValue !== undefined) return inspect.workspaceValue;
                if (inspect.globalValue !== undefined) return inspect.globalValue;
            }
            return undefined;
        };

        const indentationSteps = getOverride<number>('indentation.steps');
        if (indentationSteps !== undefined && typeof indentationSteps === 'number') {
            config.indentation.steps = indentationSteps;
        }

        const alignToKeyword = getOverride<boolean>('tables.alignToKeyword');
        if (alignToKeyword !== undefined && typeof alignToKeyword === 'boolean') {
            config.tables.alignToKeyword = alignToKeyword;
        }

        const docStringsAlignToKeyword = getOverride<boolean>('docStrings.alignToKeyword');
        if (docStringsAlignToKeyword !== undefined && typeof docStringsAlignToKeyword === 'boolean') {
            config.docStrings.alignToKeyword = docStringsAlignToKeyword;
        }

        const docStringsFormatJson = getOverride<'tagged' | 'auto' | 'off'>('docStrings.formatJson');
        if (docStringsFormatJson !== undefined && (docStringsFormatJson === 'tagged' || docStringsFormatJson === 'auto' || docStringsFormatJson === 'off')) {
            config.docStrings.formatJson = docStringsFormatJson;
        }

        const tagsFormat = getOverride<'wrap' | 'singleLine'>('tags.format');
        if (tagsFormat !== undefined && (tagsFormat === 'wrap' || tagsFormat === 'singleLine')) {
            config.tags.format = tagsFormat;
        }

        const tagsSort = getOverride<'preserve' | 'alphabetical'>('tags.sort');
        if (tagsSort !== undefined && (tagsSort === 'preserve' || tagsSort === 'alphabetical')) {
            config.tags.sort = tagsSort;
        }

        const emptyLinesBetween = getOverride<number>('emptyLines.betweenScenarios');
        if (emptyLinesBetween !== undefined && typeof emptyLinesBetween === 'number') {
            config.emptyLines.betweenScenarios = emptyLinesBetween;
        }

        const formatterEnabled = getOverride<boolean>('formatter.enabled');
        if (formatterEnabled !== undefined && typeof formatterEnabled === 'boolean') {
            config.formatter.enabled = formatterEnabled;
        }

        const linterEnabled = getOverride<boolean>('linter.enabled');
        if (linterEnabled !== undefined && typeof linterEnabled === 'boolean') {
            config.linter.enabled = linterEnabled;
        }

        const linterEnabledRules = getOverride<string[]>('linter.enabledRules');
        const validRules = ['MISSING_COLON', 'INVALID_KEYWORD', 'SEMANTIC_ERROR', 'TABLE_INCONSISTENCY', 'UNDEFINED_STEP', 'AMBIGUOUS_STEP'];
        if (linterEnabledRules !== undefined && Array.isArray(linterEnabledRules) && linterEnabledRules.every(r => validRules.includes(r))) {
            config.linter.enabledRules = linterEnabledRules;
            // Migration: legacy array implies 'error' severity for those enabled
            // We disable all linter rules first if enabledRules is present but empty, but wait, the default was "empty = all".
            // In the new model, rules are configured individually.
            // If they provided a list, we disable the old AST ones not in the list.
            if (linterEnabledRules.length > 0) {
                const oldASTRules = ["missing-colon", "invalid-keyword", "semantic-error", "table-inconsistency", "undefined-step", "ambiguous-step"];
                for (const oldRule of oldASTRules) {
                    config.rules[oldRule] = 'off';
                }
                for (const rule of linterEnabledRules) {
                    const kebabRule = rule.toLowerCase().replace(/_/g, '-');
                    if (RULES_REGISTRY[kebabRule]) {
                        config.rules[kebabRule] = RULES_REGISTRY[kebabRule].defaultSeverity;
                    }
                }
            }
        }

        // Migrate legacy antiPatterns.rules (supports inspect override or direct get)
        const antiPatternsConfig = vscode.workspace.getConfiguration('gherkinPowerTools.antiPatterns', uri);
        const oldAntiPatternRules = getOverride<Record<string, unknown>>('antiPatterns.rules')
            ?? antiPatternsConfig.get<Record<string, unknown>>('rules');
        if (oldAntiPatternRules && typeof oldAntiPatternRules === 'object' && !Array.isArray(oldAntiPatternRules)) {
            for (const [key, value] of Object.entries(oldAntiPatternRules)) {
                if (RULES_REGISTRY[key]) {
                    const validation = validateRuleConfigValue(key, value);
                    if (validation.valid && validation.normalized !== undefined) {
                        config.rules[key] = validation.normalized;
                    }
                }
            }
        }

        // Apply unified rules (takes precedence over legacy antiPatterns.rules)
        const vscodeRules = getOverride<Record<string, unknown>>('rules');
        if (vscodeRules !== undefined && typeof vscodeRules === 'object' && vscodeRules !== null && !Array.isArray(vscodeRules)) {
            for (const [key, value] of Object.entries(vscodeRules)) {
                if (RULES_REGISTRY[key]) {
                    const validation = validateRuleConfigValue(key, value);
                    if (validation.valid && validation.normalized !== undefined) {
                        config.rules[key] = validation.normalized;
                    }
                }
            }
        }

        const stepGlobs = getOverride<string[]>('behave.stepGlobs');
        if (stepGlobs !== undefined && Array.isArray(stepGlobs) && stepGlobs.every(i => typeof i === 'string')) {
            config.behave.stepGlobs = stepGlobs;
        }

        const ignoreGlobs = getOverride<string[]>('behave.ignoreGlobs');
        if (ignoreGlobs !== undefined && Array.isArray(ignoreGlobs) && ignoreGlobs.every(i => typeof i === 'string')) {
            config.behave.ignoreGlobs = ignoreGlobs;
        }

        const additionalArguments = getOverride<string[]>('behave.additionalArguments');
        if (additionalArguments !== undefined && Array.isArray(additionalArguments) && additionalArguments.every(i => typeof i === 'string')) {
            config.behave.additionalArguments = additionalArguments;
        }

        const execution = getOverride<{ executable: string; arguments: string[] }>('behave.execution');
        if (execution !== undefined && typeof execution === 'object' && execution !== null) {
            if (typeof execution.executable === 'string') {
                config.behave.execution.executable = execution.executable;
            }
            if (Array.isArray(execution.arguments) && execution.arguments.every(i => typeof i === 'string')) {
                config.behave.execution.arguments = execution.arguments;
            }
        }

        const localExecutable = getOverride<string>('behave.localExecutable');
        if (localExecutable !== undefined && typeof localExecutable === 'string') {
            config.behave.localExecutable = localExecutable;
        }

        return config;
    }
}

