import * as vscode from 'vscode';
import * as os from 'os';
import * as path from 'path';
import { SymbolCache, FeatureCache } from './cache';
import { discoveryService } from './discovery';
import { featureDiscoveryService } from './featureDiscovery';
import {
    ConfigurationService,
    formatConfigResourceLabel,
    openConfigurationSafely,
    redactConfigErrorText,
    validateAndMergeConfig
} from './configuration';
import { DeferredBootstrap, CapabilityStatus } from './bootstrap';
import { loadBehaveProjectConfigWithStatusAsync } from './behaveConfig';
import { PRIMARY_PROJECT_CONFIG_FILENAME, resolveVsCodeProjectConfig } from './projectConfigResolution';
import { getUriBaseName } from './utils/sourceNavigation';
import { getRemoteEnvironmentLabel, isCrossPlatformPathMismatch, isVirtualWorkspaceUri } from './utils/remoteEnvironment';
import { redactCommandLogText, redactExecutionArgs } from './execution';
import {
    PytestBddReadinessReport,
    formatPytestBddReadinessSummary,
    probePytestBddRuntimeReadiness
} from './frameworks/pytestBddReadiness';
import { detectPytestBddStatically } from './frameworks/pytestBddDetection';
import type { WorkspaceGraphRebuildStatus } from './graph';
import { ResourceIdentity } from './utils/resourceIdentity';
import { logger } from './logger';
import pkg from '../package.json';

interface DiagnosticReport {
    extensionVersion: string;
    vscodeVersion: string;
    operatingSystem: string;
    remoteEnvironment: string;
    workspaceSchemes: string[];
    workspaceFolderCount: number;
    stepGlobs: string[];
    ignoreGlobs: string[];
    featureFilesCount: number;
    stepFilesCount: number;
    indexedDefinitionsCount: number;
    unsupportedDefinitionsCount: number;
    unsafeRegexDefinitionsCount: number;
    pythonExtensionInstalled: boolean;
    pythonInterpreterPath?: string;
    behaveExecution: string;
    behaveExecutableStatus: string;
    projectConfigStatus: string;
    projectConfigUri?: vscode.Uri;
    projectConfigHasError?: boolean;
    nativeBehaveConfigStatus?: string;
    pytestBddReadiness?: PytestBddReadinessReport;
    workspaceGraphStatus?: WorkspaceGraphRebuildStatus;
    bootstrapCapabilities: CapabilityStatus[];
    warnings: string[];
    recommendations: string[];
    rawTimestamp: string;
}

export function redactPath(input: string, customHome?: string, customUser?: string): string {
    if (!input) return input;
    let result = input;

    const home = customHome || process.env.HOME || process.env.USERPROFILE || os.homedir();
    const user = customUser || process.env.USER || process.env.USERNAME || (home ? path.basename(home) : '');

    if (home && home.length > 2) {
        const normHome = home.replace(/\\/g, '/');
        const reg = new RegExp(normHome.replace(/[-[\]{}()+^$.,\\#\s]/g, '\\$&'), 'gi');
        result = result.replace(/\\/g, '/').replace(reg, '/Users/<redacted>');
    }

    if (user && user.length > 2) {
        const regUser = new RegExp(`(/Users/|/home/|C:/Users/)${user.replace(/[-[\]{}()+^$.,\\#\s]/g, '\\$&')}`, 'gi');
        result = result.replace(regUser, '$1<redacted>');
    }

    return result;
}

export function redactReportText(text: string): string {
    return redactCommandLogText(redactPath(text));
}

export class DiagnosticEngine {
    public async collectDiagnostics(
        symbolCache?: SymbolCache,
        _featureCache?: FeatureCache,
        configService?: ConfigurationService,
        bootstrap?: DeferredBootstrap,
        workspaceGraph?: { getRebuildStatus(): WorkspaceGraphRebuildStatus }
    ): Promise<DiagnosticReport> {
        const ext = vscode.extensions.getExtension('carloscamara.vscode-gherkin-powertools');
        const extensionVersion = ext?.packageJSON?.version || (pkg as { version?: string }).version || 'unknown';
        const vscodeVersion = vscode.version;
        const operatingSystem = `${process.platform} (${process.arch}) ${os.release()}`;

        const workspaceFolders = vscode.workspace.workspaceFolders || [];
        const workspaceFolderCount = workspaceFolders.length;

        const mainFolder = workspaceFolders[0]?.uri;
        const remoteEnvironment = getRemoteEnvironmentLabel(mainFolder);
        const workspaceSchemes = Array.from(new Set(workspaceFolders.map(f => f.uri.scheme))).sort();
        const config = configService ? configService.getConfiguration(mainFolder) : {
            behave: {
                stepGlobs: ['**/steps/**/*.py', '**/features/steps/**/*.py'],
                ignoreGlobs: ['**/node_modules/**', '**/.venv/**', '**/venv/**', '**/env/**', '**/.git/**'],
                execution: {
                    executable: 'behave',
                    arguments: []
                }
            }
        };

        const stepGlobs = config.behave.stepGlobs;
        const ignoreGlobs = config.behave.ignoreGlobs;
        const rawExecution = config.behave.execution || { executable: 'behave', arguments: [] };
        const sanitizedExecution = {
            executable: redactCommandLogText(rawExecution.executable || 'behave'),
            arguments: redactExecutionArgs(Array.isArray(rawExecution.arguments) ? rawExecution.arguments : [])
        };
        const behaveExecution = JSON.stringify(sanitizedExecution);

        // Discovered files
        let featureFilesCount = 0;
        try {
            const features = await featureDiscoveryService.getFeatureFiles();
            featureFilesCount = features.length;
        } catch {
            featureFilesCount = 0;
        }

        let stepFilesCount = 0;
        try {
            const stepFiles = await discoveryService.getStepFiles();
            stepFilesCount = stepFiles.length;
        } catch {
            stepFilesCount = 0;
        }

        let indexedDefinitionsCount = 0;
        let unsupportedDefinitionsCount = 0;
        let unsafeRegexDefinitionsCount = 0;
        if (symbolCache) {
            try {
                const allDefs = await symbolCache.getAllStepDefinitions();
                indexedDefinitionsCount = allDefs.length;
                for (const def of allDefs) {
                    if (!def.evaluable) {
                        unsupportedDefinitionsCount++;
                        if (def.regexSafetyIssue && def.regexSafetyIssue.code !== 'syntax_error') {
                            unsafeRegexDefinitionsCount++;
                        }
                    }
                }
            } catch {
                indexedDefinitionsCount = 0;
                unsupportedDefinitionsCount = 0;
                unsafeRegexDefinitionsCount = 0;
            }
        }

        // Python extension check
        const pythonExt = vscode.extensions.getExtension('ms-python.python');
        const pythonExtensionInstalled = !!pythonExt;

        // Python interpreter status
        let pythonInterpreterPath: string | undefined = undefined;
        try {
            const pyConfig = vscode.workspace.getConfiguration('python', mainFolder);
            pythonInterpreterPath = pyConfig.get<string>('defaultInterpreterPath') || pyConfig.get<string>('pythonPath');
        } catch {
            pythonInterpreterPath = undefined;
        }

        // Behave executable check
        let behaveExecutableStatus = 'Configured';
        if (config.behave.execution && config.behave.execution.executable) {
            behaveExecutableStatus = `Configured as "${redactCommandLogText(config.behave.execution.executable)}" (with ${config.behave.execution.arguments.length} args)`;
        } else {
            behaveExecutableStatus = 'Not configured';
        }

        // Project config file status (all canonical filenames across local & remote workspaces)
        let projectConfigStatus = 'Not present';
        let activeProjectConfigName: string = PRIMARY_PROJECT_CONFIG_FILENAME;
        let activeProjectConfigUri: vscode.Uri | undefined;
        let projectConfigErrorCategory: 'ok' | 'not_found' | 'permission' | 'io_error' | 'invalid_json' | 'schema_error' = 'not_found';
        let projectConfigSchemaErrors: string[] = [];
        let projectConfigIsRemote = false;
        let shadowedConfigNames: string[] = [];
        if (mainFolder) {
            const resolvedProjectConfig = await resolveVsCodeProjectConfig(mainFolder);
            if (resolvedProjectConfig) {
                activeProjectConfigUri = resolvedProjectConfig.uri;
                activeProjectConfigName = resolvedProjectConfig.fileName
                    || (resolvedProjectConfig.uri ? getUriBaseName(resolvedProjectConfig.uri) : activeProjectConfigName);
                const projectConfigResource = formatConfigResourceLabel(workspaceFolders[0], activeProjectConfigName);
                projectConfigIsRemote = Boolean(resolvedProjectConfig.isRemoteError || mainFolder.scheme !== 'file');
                if (resolvedProjectConfig.shadowedUris && resolvedProjectConfig.shadowedUris.length > 0) {
                    shadowedConfigNames = resolvedProjectConfig.shadowedUris.map(u => getUriBaseName(u));
                }
                const aliasSuffix = activeProjectConfigName !== PRIMARY_PROJECT_CONFIG_FILENAME
                    ? ` [${activeProjectConfigName}]`
                    : '';
                const shadowedSuffix = shadowedConfigNames.length > 0
                    ? ` (shadowed: ${shadowedConfigNames.join(', ')})`
                    : '';
                if (resolvedProjectConfig.readError || resolvedProjectConfig.errorCategory === 'permission' || resolvedProjectConfig.errorCategory === 'io_error') {
                    projectConfigErrorCategory = resolvedProjectConfig.errorCategory === 'permission' ? 'permission' : 'io_error';
                    const code = resolvedProjectConfig.readErrorCode || 'UNKNOWN';
                    projectConfigStatus = `Present & Unreadable (${code})${aliasSuffix}${shadowedSuffix}`;
                } else if (resolvedProjectConfig.errorCategory === 'invalid_json' || resolvedProjectConfig.parseError !== undefined || (resolvedProjectConfig.parsed === null && resolvedProjectConfig.content.trim() !== '' && resolvedProjectConfig.content.trim() !== 'null')) {
                    projectConfigErrorCategory = 'invalid_json';
                    projectConfigStatus = `Present & Invalid JSON (Syntax Error)${aliasSuffix}${shadowedSuffix}`;
                } else if (resolvedProjectConfig.parsed !== null || resolvedProjectConfig.content.trim() === 'null') {
                    const validation = validateAndMergeConfig(resolvedProjectConfig.parsed, undefined, { resource: projectConfigResource });
                    if (validation.errors.length > 0) {
                        projectConfigErrorCategory = 'schema_error';
                        projectConfigSchemaErrors = validation.errors.map(e => redactConfigErrorText(e.message));
                        projectConfigStatus = `Present & Schema Errors (${validation.errors.length} issue${validation.errors.length === 1 ? '' : 's'})${aliasSuffix}${shadowedSuffix}`;
                    } else {
                        projectConfigErrorCategory = 'ok';
                        projectConfigStatus = `Present & Valid JSON${aliasSuffix}${shadowedSuffix}`;
                    }
                } else {
                    projectConfigErrorCategory = 'ok';
                    projectConfigStatus = `Present & Valid JSON${aliasSuffix}${shadowedSuffix}`;
                }
            }
        }

        // Warnings & Recommendations
        const warnings: string[] = [];
        const recommendations: string[] = [];

        if (workspaceFolderCount === 0) {
            warnings.push('No workspace folder is currently open in VS Code.');
            recommendations.push('Open a project folder containing .feature and Python step files.');
        }

        if (workspaceFolders.some(f => isVirtualWorkspaceUri(f.uri))) {
            warnings.push(`Virtual workspace detected (${workspaceSchemes.join(', ')}): Behave and pytest-bdd collection, test execution, and debugging are unavailable without a local or remote OS host.`);
            recommendations.push('Open this repository locally or in WSL, Remote-SSH, Dev Containers, or GitHub Codespaces to collect, run, or debug Behave or pytest-bdd scenarios.');
        }

        const configuredLocalExe = (config.behave as { localExecutable?: string }).localExecutable;
        if (configuredLocalExe && isCrossPlatformPathMismatch(configuredLocalExe, mainFolder)) {
            warnings.push(`Configured localExecutable uses a Windows drive path inside a remote (${remoteEnvironment}) workspace.`);
            recommendations.push('Update gherkinPowerTools.behave.localExecutable to a path that exists inside the remote host environment.');
        }

        if (featureFilesCount === 0 && workspaceFolderCount > 0) {
            warnings.push('No .feature files were found in the workspace.');
            recommendations.push('Ensure your Gherkin feature files end with .feature extension.');
        }

        const effectiveFramework = (config as { framework?: string }).framework;
        let pytestBddStaticallyDetected = effectiveFramework === 'pytest-bdd';
        if (!pytestBddStaticallyDetected && (!effectiveFramework || effectiveFramework === 'auto') && mainFolder && mainFolder.scheme === 'file') {
            try {
                const candidateUris = await vscode.workspace.findFiles(
                    new vscode.RelativePattern(mainFolder, '{pyproject.toml,pytest.ini,setup.cfg,tox.ini,requirements*.txt,**/*.py,**/*.feature}'),
                    '{**/node_modules/**,**/.venv/**,**/venv/**,**/env/**,**/.git/**}',
                    220
                );
                const relCandidates = candidateUris
                    .map(u => path.relative(mainFolder.fsPath, u.fsPath).replace(/\\/g, '/'))
                    .filter(rel => rel.length > 0 && !rel.startsWith('..'));
                const staticDetection = await detectPytestBddStatically({
                    workspaceRootCanonicalUri: ResourceIdentity.getCanonicalUriString(mainFolder),
                    workspaceRootPath: mainFolder.fsPath,
                    fileScheme: mainFolder.scheme,
                    candidateRelativePaths: relCandidates
                });
                if (staticDetection?.detected) {
                    pytestBddStaticallyDetected = true;
                }
            } catch {
                // Static detection is best-effort for diagnostics
            }
        }

        let nativeBehaveConfigStatus = 'None detected';
        let hasNativeBehaveConfig = false;
        if (workspaceFolders.length > 0 && workspaceFolders[0].uri.scheme === 'file') {
            const nativeOutcome = await loadBehaveProjectConfigWithStatusAsync(workspaceFolders[0].uri.fsPath);
            if (nativeOutcome.status === 'ok') {
                hasNativeBehaveConfig = true;
                const nativeCfg = nativeOutcome.config;
                const baseName = path.basename(nativeCfg.sourceFile);
                const pathsSummary = nativeCfg.paths.length > 0 ? ` (paths: ${nativeCfg.paths.join(', ')})` : '';
                nativeBehaveConfigStatus = `${baseName}${pathsSummary}`;
            } else if (nativeOutcome.status === 'error') {
                hasNativeBehaveConfig = true;
                const baseName = path.basename(nativeOutcome.error.filePath);
                nativeBehaveConfigStatus = `${baseName} (Unreadable: ${nativeOutcome.error.code})`;
                warnings.push(`Native Behave config ${baseName} could not be read (${nativeOutcome.error.code}).`);
                recommendations.push(`Check ${nativeOutcome.error.category === 'permission' ? 'file permissions' : 'filesystem availability'} for ${baseName}.`);
            }
        }

        const suppressBehaveStepGlobWarning = effectiveFramework === 'pytest-bdd'
            || (pytestBddStaticallyDetected && !hasNativeBehaveConfig);
        if (stepFilesCount === 0 && workspaceFolderCount > 0 && !suppressBehaveStepGlobWarning) {
            warnings.push('No Python step definition files (.py) were discovered using current stepGlobs.');
            recommendations.push('Check if your step files live in custom directories and update "gherkinPowerTools.behave.stepGlobs".');
        }

        if (!pythonExtensionInstalled) {
            warnings.push('The official Python extension (ms-python.python) is not installed.');
            recommendations.push('Install ms-python.python from VS Code Marketplace to enable interactive Python scenario debugging.');
        }

        if (projectConfigErrorCategory === 'invalid_json') {
            warnings.push(`Your project ${activeProjectConfigName} file contains syntax errors.`);
            recommendations.push(`Fix JSON syntax errors in ${activeProjectConfigName} to enable team configuration overrides.`);
        } else if (projectConfigErrorCategory === 'schema_error') {
            const listedErrors = projectConfigSchemaErrors.slice(0, 3).join(' ');
            const extraCount = projectConfigSchemaErrors.length > 3 ? ` (+${projectConfigSchemaErrors.length - 3} more)` : '';
            warnings.push(`Your project ${activeProjectConfigName} file has ${projectConfigSchemaErrors.length} schema validation error(s): ${listedErrors}${extraCount}`);
            recommendations.push(`Fix invalid keys or value types in ${activeProjectConfigName} (use "Open Config" or the Problems panel to jump directly to each key).`);
        } else if (projectConfigErrorCategory === 'permission') {
            warnings.push(`Permission denied reading project configuration ${activeProjectConfigName}.`);
            recommendations.push(`Verify file permissions for ${activeProjectConfigName} to enable team configuration overrides.`);
        } else if (projectConfigErrorCategory === 'io_error') {
            warnings.push(`Failed to read ${projectConfigIsRemote ? 'remote ' : ''}project configuration ${activeProjectConfigName}.`);
            recommendations.push(`Verify ${projectConfigIsRemote ? 'remote workspace connectivity' : 'filesystem availability'} for ${activeProjectConfigName} to enable team configuration overrides.`);
        }
        if (shadowedConfigNames.length > 0) {
            warnings.push(`Multiple project configuration aliases detected in workspace root (${activeProjectConfigName} shadows ${shadowedConfigNames.join(', ')}).`);
            recommendations.push(`Consolidate settings into ${activeProjectConfigName} and remove shadowed alias file(s): ${shadowedConfigNames.join(', ')}.`);
        }

        if (indexedDefinitionsCount === 0 && stepFilesCount > 0) {
            warnings.push('Step files were discovered but 0 step definitions were indexed in SymbolCache.');
            recommendations.push('Ensure your Python functions are decorated with @given, @when, @then, or @step decorators using string literals.');
        }

        if (unsafeRegexDefinitionsCount > 0) {
            warnings.push(`${unsafeRegexDefinitionsCount} step definition(s) were rejected by the ReDoS regex safety guard to protect Extension Host responsiveness.`);
            recommendations.push('Simplify nested quantifiers, overlapping alternations inside repetitions, or excessive wildcards in your @given/@when/@then regex decorators.');
        } else if (unsupportedDefinitionsCount > 0) {
            warnings.push(`${unsupportedDefinitionsCount} step definition(s) use unsupported custom matchers, dynamic expressions, or invalid syntax and cannot be statically matched.`);
            recommendations.push('Prefer literal parse, cfparse, or valid regular expression strings in Behave step decorators.');
        }

        const bootstrapCapabilities = bootstrap ? bootstrap.getDiagnostics() : [];

        let workspaceGraphStatus: WorkspaceGraphRebuildStatus | undefined;
        if (workspaceGraph) {
            try {
                workspaceGraphStatus = workspaceGraph.getRebuildStatus();
                if (workspaceGraphStatus.isStale) {
                    warnings.push(`Workspace graph is stale (preserving generation ${workspaceGraphStatus.currentVersion}): ${workspaceGraphStatus.lastError || 'most recent rebuild failed'}.`);
                    recommendations.push('Open "Gherkin PowerTools: Show Indexing Status" to retry rebuilding the workspace graph or inspect Extension Output Logs.');
                }
            } catch {
                workspaceGraphStatus = undefined;
            }
        }

        let pytestBddReadiness: PytestBddReadinessReport | undefined;
        if (mainFolder && (effectiveFramework === 'pytest-bdd' || pytestBddStaticallyDetected)) {
            pytestBddReadiness = await probePytestBddRuntimeReadiness(mainFolder, {
                workspaceFolder: workspaceFolders[0],
                configService,
                notifyOnUntrusted: false
            });
            if (!pytestBddReadiness.ready) {
                warnings.push(`pytest-bdd runtime readiness (${pytestBddReadiness.status}): ${pytestBddReadiness.message}`);
                recommendations.push(pytestBddReadiness.guidance);
            }
        }

        return {
            extensionVersion,
            vscodeVersion,
            operatingSystem,
            remoteEnvironment,
            workspaceSchemes,
            workspaceFolderCount,
            stepGlobs,
            ignoreGlobs,
            featureFilesCount,
            stepFilesCount,
            indexedDefinitionsCount,
            unsupportedDefinitionsCount,
            unsafeRegexDefinitionsCount,
            pythonExtensionInstalled,
            pythonInterpreterPath: pythonInterpreterPath ? redactPath(pythonInterpreterPath) : undefined,
            behaveExecution,
            behaveExecutableStatus,
            projectConfigStatus,
            ...(activeProjectConfigUri ? { projectConfigUri: activeProjectConfigUri } : {}),
            projectConfigHasError: projectConfigErrorCategory !== 'ok' && projectConfigErrorCategory !== 'not_found',
            nativeBehaveConfigStatus,
            ...(pytestBddReadiness ? { pytestBddReadiness } : {}),
            ...(workspaceGraphStatus ? { workspaceGraphStatus } : {}),
            bootstrapCapabilities,
            warnings,
            recommendations,
            rawTimestamp: new Date().toISOString()
        };
    }

    public generateReportMarkdown(report: DiagnosticReport): string {
        const lines: string[] = [];

        lines.push('=== GHERKIN POWERTOOLS DIAGNOSTIC REPORT ===');
        lines.push(`Generated: ${report.rawTimestamp}`);
        lines.push('');
        lines.push('--- ENVIRONMENT ---');
        lines.push(`Extension Version : ${report.extensionVersion}`);
        lines.push(`VS Code Version   : ${report.vscodeVersion}`);
        lines.push(`OS & Architecture : ${report.operatingSystem}`);
        lines.push(`Remote Context    : ${report.remoteEnvironment}${report.workspaceSchemes.length > 0 ? ` [${report.workspaceSchemes.join(', ')}]` : ''}`);
        lines.push(`Workspace Folders : ${report.workspaceFolderCount}`);
        lines.push('');
        lines.push('--- DISCOVERY & INDEXING ---');
        lines.push(`Feature Files Found     : ${report.featureFilesCount}`);
        lines.push(`Step Files Discovered   : ${report.stepFilesCount}`);
        lines.push(`Indexed Definitions     : ${report.indexedDefinitionsCount}`);
        if (report.unsupportedDefinitionsCount > 0) {
            lines.push(`Unsupported Matchers    : ${report.unsupportedDefinitionsCount} (${report.unsafeRegexDefinitionsCount} rejected for regex safety)`);
        }
        if (report.workspaceGraphStatus) {
            const gState = report.workspaceGraphStatus.isRebuilding
                ? 'Rebuilding'
                : report.workspaceGraphStatus.isStale
                    ? `Stale (preserving generation ${report.workspaceGraphStatus.currentVersion})`
                    : `Healthy (generation ${report.workspaceGraphStatus.currentVersion})`;
            lines.push(`Workspace Graph Status  : ${gState}`);
        }
        lines.push(`Configured stepGlobs    : ${JSON.stringify(report.stepGlobs)}`);
        lines.push(`Configured ignoreGlobs  : ${JSON.stringify(report.ignoreGlobs)}`);
        lines.push('');
        lines.push('--- PYTHON & BEHAVE ENVIRONMENT ---');
        lines.push(`Python Extension        : ${report.pythonExtensionInstalled ? 'Installed ✅' : 'Not Installed ⚠️'}`);
        if (report.pythonInterpreterPath) {
            lines.push(`Interpreter Path        : ${report.pythonInterpreterPath}`);
        }
        lines.push(`Behave Execution        : ${report.behaveExecution}`);
        lines.push(`Behave Executable       : ${report.behaveExecutableStatus}`);
        lines.push(`Project Config (.json)  : ${report.projectConfigStatus}`);
        if (report.nativeBehaveConfigStatus) {
            lines.push(`Native Behave Config    : ${report.nativeBehaveConfigStatus}`);
        }
        lines.push('');

        if (report.pytestBddReadiness) {
            lines.push('--- PYTEST-BDD RUNTIME READINESS ---');
            lines.push(formatPytestBddReadinessSummary(report.pytestBddReadiness));
            lines.push('');
        }

        if (report.bootstrapCapabilities.length > 0) {
            lines.push('--- BOOTSTRAP CAPABILITIES ---');
            report.bootstrapCapabilities.forEach(c => {
                const retryStr = c.retryCount > 0 ? ` (retries: ${c.retryCount})` : '';
                const errorStr = c.error ? ` - Error: ${c.error}` : '';
                lines.push(`[${c.criticality.toUpperCase()}] ${c.id}: ${c.state}${retryStr}${errorStr}`);
            });
            lines.push('');
        }

        if (report.warnings.length > 0) {
            lines.push('--- WARNINGS ---');
            report.warnings.forEach(w => lines.push(`⚠️ ${w}`));
            lines.push('');
        }

        if (report.recommendations.length > 0) {
            lines.push('--- ACTIONABLE RECOMMENDATIONS ---');
            report.recommendations.forEach(r => lines.push(`💡 ${r}`));
            lines.push('');
        }

        lines.push('=== END OF REPORT ===');
        return lines.join('\n');
    }
}

let diagnosticOutputChannel: vscode.OutputChannel | undefined;

/**
 * Idempotently disposes and clears the cached Diagnostics OutputChannel so
 * deactivation never leaves a dangling channel reference across reactivations.
 */
export function disposeDiagnosticsChannel(): void {
    const ch = diagnosticOutputChannel;
    diagnosticOutputChannel = undefined;
    try {
        ch?.dispose();
    } catch {
        // Ignore
    }
}

export interface ShowDiagnosticsReportOptions {
    /**
     * When true, awaits the notification prompt and any triggered Copy / Open Config
     * action before resolving. Defaults to false so interactive VS Code commands do
     * not block while a toast stays open.
     */
    readonly waitForNotificationAction?: boolean;
    /** Optional clipboard writer override for deterministic error-path testing. */
    readonly writeClipboard?: (text: string) => Thenable<void> | Promise<void>;
}

export async function showDiagnosticsReport(
    context: vscode.ExtensionContext,
    symbolCache?: SymbolCache,
    featureCache?: FeatureCache,
    configService?: ConfigurationService,
    bootstrap?: DeferredBootstrap,
    options?: ShowDiagnosticsReportOptions,
    workspaceGraph?: { getRebuildStatus(): WorkspaceGraphRebuildStatus }
): Promise<string> {
    const engine = new DiagnosticEngine();
    const report = await engine.collectDiagnostics(symbolCache, featureCache, configService, bootstrap, workspaceGraph);
    const rawMarkdown = engine.generateReportMarkdown(report);
    const sanitizedMarkdown = redactReportText(rawMarkdown);

    if (!diagnosticOutputChannel) {
        diagnosticOutputChannel = vscode.window.createOutputChannel('Gherkin Diagnostics');
        context.subscriptions.push(diagnosticOutputChannel);
    }

    diagnosticOutputChannel.clear();
    diagnosticOutputChannel.appendLine(sanitizedMarkdown);
    diagnosticOutputChannel.show(true);

    const actions = report.projectConfigHasError && report.projectConfigUri
        ? ['📋 Copy Sanitized Report', 'Open Config']
        : ['📋 Copy Sanitized Report'];

    const writeClipboard = options?.writeClipboard ?? ((text: string) => vscode.env.clipboard.writeText(text));

    const notificationActionPromise = Promise.resolve(
        vscode.window.showInformationMessage(
            'Gherkin: Diagnostic report generated in Output Channel.',
            ...actions
        )
    ).then(async selection => {
        if (selection === '📋 Copy Sanitized Report') {
            await writeClipboard(sanitizedMarkdown);
            void vscode.window.showInformationMessage('Sanitized report copied to clipboard.');
        } else if (selection === 'Open Config' && report.projectConfigUri) {
            if (configService && typeof configService.openProjectConfig === 'function') {
                await configService.openProjectConfig(report.projectConfigUri);
            } else {
                await openConfigurationSafely(report.projectConfigUri);
            }
        }
    }).catch(err => {
        logger.warn(`Failed to complete diagnostics report action: ${err instanceof Error ? err.message : String(err)}`);
    });

    if (options?.waitForNotificationAction) {
        await notificationActionPromise;
    }

    return sanitizedMarkdown;
}
