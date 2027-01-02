import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { ConfigurationService } from './configuration';
import { discoveryService } from './discovery';
import { formatVsCodeGlobPattern, matchesAnyGlob } from './utils/globMatcher';
import { featureDiscoveryService } from './featureDiscovery';
import { probeFileStat, readTextFileAsync } from './utils/asyncFs';
import { ResourceIdentity } from './utils/resourceIdentity';
import { isWorkspaceTrusted, requireWorkspaceTrust } from './utils/workspaceTrust';
import { PRIMARY_PROJECT_CONFIG_FILENAME, resolveNodeProjectConfig, resolveVsCodeProjectConfig } from './projectConfigResolution';

export interface OnboardingAnalysis {
    isBehaveProject: boolean;
    uncoveredStepFiles: string[];
    suggestedStepGlobs: string[];
    hasManifest: boolean;
    hasEnvironmentPy: boolean;
}

async function findPythonFilesAsync(dir: string, ignoreGlobs: string[], maxFiles: number = 200): Promise<string[]> {
    const results: string[] = [];
    const rootUri = vscode.Uri.file(dir);

    async function traverse(currentDir: string): Promise<void> {
        if (results.length >= maxFiles) return;
        let entries: fs.Dirent[];
        try {
            entries = await fs.promises.readdir(currentDir, { withFileTypes: true });
        } catch {
            return;
        }

        for (const entry of entries) {
            if (results.length >= maxFiles) return;
            const fullPath = path.join(currentDir, entry.name);
            const uri = vscode.Uri.file(fullPath);
            if (discoveryService.isIgnored(uri, ignoreGlobs, rootUri)) {
                continue;
            }

            if (entry.isDirectory()) {
                if (['node_modules', '.venv', 'venv', 'env', '.git'].includes(entry.name)) {
                    continue;
                }
                await traverse(fullPath);
            } else if (entry.isFile() && entry.name.endsWith('.py')) {
                results.push(fullPath);
            }
        }
    }

    await traverse(dir);
    return results;
}

function isPytestBddFileContent(content: string): boolean {
    return /\b(?:from\s+pytest_bdd\b|import\s+pytest_bdd\b)/.test(content);
}

export class BehaveDetector {
    public static async detectBehaveUsage(folderUri: vscode.Uri): Promise<{
        isBehaveProject: boolean;
        isPytestBddProject?: boolean;
        hasManifest: boolean;
        hasEnvironmentPy: boolean;
        discoveredPyPaths?: string[];
    }> {
        let isBehaveProject = false;
        let isPytestBddProject = false;
        let hasManifest = false;
        let hasEnvironmentPy = false;
        let discoveredPyPaths: string[] | undefined;
        const isLocalFile = folderUri.scheme === 'file';

        // 1. Check manifests (non-blocking)
        if (isLocalFile) {
            const manifestNames = ['requirements.txt', 'Pipfile', 'pyproject.toml', 'setup.py', 'setup.cfg'];
            for (const name of manifestNames) {
                const filePath = path.join(folderUri.fsPath, name);
                const readRes = await readTextFileAsync(filePath);
                if (!readRes.ok) {
                    continue;
                }
                if (/\bpytest[-_]bdd\b/i.test(readRes.value)) {
                    isPytestBddProject = true;
                }
                if (/\bbehave\b/i.test(readRes.value)) {
                    hasManifest = true;
                    isBehaveProject = true;
                    break;
                }
            }
        }

        // 2. Check environment.py
        const rootEnvProbe = isLocalFile
            ? await probeFileStat(path.join(folderUri.fsPath, 'environment.py'))
            : { kind: 'missing' as const };
        if (rootEnvProbe.kind === 'file') {
            hasEnvironmentPy = true;
            isBehaveProject = true;
        } else {
            try {
                const envFiles = await vscode.workspace.findFiles(
                    new vscode.RelativePattern(folderUri, '**/environment.py'),
                    '{**/node_modules/**,**/.venv/**,**/venv/**,**/env/**,**/.git/**}',
                    1
                );
                const filtered = envFiles.filter(f => ResourceIdentity.isUriUnderRoot(f, folderUri));
                if (filtered.length > 0) {
                    hasEnvironmentPy = true;
                    isBehaveProject = true;
                }
            } catch {
                // Ignore find errors
            }
        }

        // 3. Check for Python step decorators (@given, @when, @then, @step)
        if (!isBehaveProject) {
            let pyFilePaths: string[] = [];
            try {
                const pyFiles = await vscode.workspace.findFiles(
                    new vscode.RelativePattern(folderUri, '**/*.py'),
                    '{**/node_modules/**,**/.venv/**,**/venv/**,**/env/**,**/.git/**}',
                    200
                );
                pyFilePaths = pyFiles.filter(f => ResourceIdentity.isUriUnderRoot(f, folderUri)).map(f => f.fsPath);
            } catch {
                pyFilePaths = [];
            }

            if (pyFilePaths.length === 0 && isLocalFile) {
                const dirProbe = await probeFileStat(folderUri.fsPath);
                if (dirProbe.kind === 'directory') {
                    pyFilePaths = await findPythonFilesAsync(folderUri.fsPath, ['**/node_modules/**', '**/.venv/**', '**/venv/**', '**/env/**', '**/.git/**'], 200);
                }
            }

            if (pyFilePaths.length < 200) {
                // Full set of workspace Python files already retrieved — reusable by coverage check
                discoveredPyPaths = pyFilePaths;
            }

            for (const pyPath of pyFilePaths) {
                const readRes = await readTextFileAsync(pyPath);
                if (!readRes.ok) {
                    continue;
                }
                if (isPytestBddFileContent(readRes.value)) {
                    isPytestBddProject = true;
                    continue;
                }
                if (/@(?:given|when|then|step)\b/i.test(readRes.value)) {
                    isBehaveProject = true;
                    break;
                }
            }
        }

        return { isBehaveProject, isPytestBddProject, hasManifest, hasEnvironmentPy, discoveredPyPaths };
    }

    public static async checkStepGlobsCoverage(
        folderUri: vscode.Uri,
        currentStepGlobs: string[],
        ignoreGlobs: string[],
        preScannedPyPaths?: string[]
    ): Promise<{ uncoveredStepFiles: string[]; suggestedStepGlobs: string[] }> {
        const uncoveredStepFiles: string[] = [];
        const suggestedDirs = new Set<string>();
        const isLocalFile = folderUri.scheme === 'file';

        let candidatePyPaths: string[] = [];
        if (preScannedPyPaths !== undefined) {
            candidatePyPaths = preScannedPyPaths;
        } else {
            try {
                const excludePattern = formatVsCodeGlobPattern(discoveryService.normalizeGlobs(ignoreGlobs, []));
                const pyFiles = await vscode.workspace.findFiles(
                    new vscode.RelativePattern(folderUri, '**/*.py'),
                    excludePattern
                );
                candidatePyPaths = pyFiles.filter(f => ResourceIdentity.isUriUnderRoot(f, folderUri)).map(f => f.fsPath);
            } catch {
                candidatePyPaths = [];
            }

            if (candidatePyPaths.length === 0 && isLocalFile) {
                const dirProbe = await probeFileStat(folderUri.fsPath);
                if (dirProbe.kind === 'directory') {
                    candidatePyPaths = await findPythonFilesAsync(folderUri.fsPath, ignoreGlobs, 200);
                }
            }
        }

        for (const pyPath of candidatePyPaths) {
            const readRes = await readTextFileAsync(pyPath);
            if (!readRes.ok) {
                continue;
            }
            try {
                const content = readRes.value;
                if (isPytestBddFileContent(content)) {
                    continue;
                }
                const pyUri = vscode.Uri.file(pyPath);
                if (/@(?:given|when|then|step)\b/i.test(content) || path.basename(pyPath) === 'environment.py') {
                    const relativePath = path.relative(folderUri.fsPath, pyPath).replace(/\\/g, '/');

                    if (!discoveryService.isIgnored(pyUri, ignoreGlobs, folderUri)) {
                        // Check if current stepGlobs match this file using unified root-relative glob semantics
                        const matchesCurrentGlobs = matchesAnyGlob(pyUri, currentStepGlobs, { rootUri: folderUri });

                        if (!matchesCurrentGlobs) {
                            uncoveredStepFiles.push(relativePath);

                            // Calculate suggested glob
                            const dirName = path.dirname(relativePath);
                            if (dirName && dirName !== '.') {
                                suggestedDirs.add(`**/${dirName}/**/*.py`);
                            } else {
                                suggestedDirs.add('**/*.py');
                            }
                        }
                    }
                }
            } catch {
                // Ignore read errors
            }
        }

        const suggestedStepGlobs = Array.from(new Set([...currentStepGlobs, ...Array.from(suggestedDirs)]));

        return { uncoveredStepFiles, suggestedStepGlobs };
    }
}

/**
 * Lightweight manifest-only probe (no `findFiles` workspace scan) used to determine
 * whether a folder with zero `.feature` files still declares Behave in a manifest.
 */
async function hasBehaveManifest(folderUri: vscode.Uri): Promise<boolean> {
    if (folderUri.scheme !== 'file') {
        return false;
    }
    const manifestNames = ['requirements.txt', 'Pipfile', 'pyproject.toml', 'setup.py', 'setup.cfg'];
    for (const name of manifestNames) {
        const readRes = await readTextFileAsync(path.join(folderUri.fsPath, name));
        if (readRes.ok && /\bbehave\b/i.test(readRes.value)) {
            return true;
        }
    }
    return false;
}

/**
 * Unified deferred onboarding runner executed after bootstrap settles.
 * Avoids duplicate `BehaveDetector` scans across uncovered-step notifications and
 * first-run welcome prompts, and skips expensive Python workspace scans in
 * workspaces that have neither `.feature` files nor a Behave manifest.
 */
export async function runDeferredOnboarding(
    context: vscode.ExtensionContext,
    configService: ConfigurationService,
    token?: vscode.CancellationToken
): Promise<void> {
    if (token?.isCancellationRequested) {
        return;
    }
    const workspaceFolders = vscode.workspace.workspaceFolders || [];
    if (workspaceFolders.length === 0) {
        return;
    }

    const firstRunKey = 'gherkinPowerTools.hasRunOnboarding';
    const firstRunDone = context.globalState.get<boolean>(firstRunKey, false);
    const foldersNeedingUncoveredCheck = workspaceFolders.filter(f => {
        const canonicalKey = `gherkinPowerTools.dismissOnboarding.${ResourceIdentity.getCanonicalUriString(f.uri)}`;
        const legacyKey = `gherkinPowerTools.dismissOnboarding.${f.uri.fsPath}`;
        return !context.globalState.get<boolean>(canonicalKey, false)
            && !(f.uri.scheme === 'file' && context.globalState.get<boolean>(legacyKey, false));
    });

    if (firstRunDone && foldersNeedingUncoveredCheck.length === 0) {
        return;
    }

    // Reuse the cached feature scan from bootstrap instead of starting fresh `**/*.py` scans
    // in workspaces that contain zero Gherkin files and no Behave manifest.
    let allFeatureFiles: vscode.Uri[] = [];
    try {
        allFeatureFiles = await featureDiscoveryService.getFeatureFiles();
    } catch {
        allFeatureFiles = [];
    }
    if (token?.isCancellationRequested) {
        return;
    }

    let hasAnyGherkinOrBehave = allFeatureFiles.length > 0;
    if (!hasAnyGherkinOrBehave) {
        for (const folder of workspaceFolders) {
            if (token?.isCancellationRequested) {
                return;
            }
            if (await hasBehaveManifest(folder.uri)) {
                hasAnyGherkinOrBehave = true;
                break;
            }
        }
    }
    if (!hasAnyGherkinOrBehave || token?.isCancellationRequested) {
        return;
    }

    if (foldersNeedingUncoveredCheck.length > 0) {
        await showOnboardingNotificationIfNeeded(context, configService);
    }
    if (!firstRunDone && !token?.isCancellationRequested) {
        await FirstRunExperience.checkAndRun(context);
    }
}

export class OnboardingEngine {
    public async analyzeWorkspaceFolder(
        folderUri: vscode.Uri,
        currentStepGlobs: string[],
        ignoreGlobs: string[]
    ): Promise<OnboardingAnalysis> {
        const detection = await BehaveDetector.detectBehaveUsage(folderUri);
        if (!detection.isBehaveProject) {
            return {
                isBehaveProject: false,
                uncoveredStepFiles: [],
                suggestedStepGlobs: currentStepGlobs,
                hasManifest: false,
                hasEnvironmentPy: false
            };
        }

        const coverage = await BehaveDetector.checkStepGlobsCoverage(
            folderUri,
            currentStepGlobs,
            ignoreGlobs,
            detection.discoveredPyPaths
        );

        return {
            isBehaveProject: true,
            uncoveredStepFiles: coverage.uncoveredStepFiles,
            suggestedStepGlobs: coverage.suggestedStepGlobs,
            hasManifest: detection.hasManifest,
            hasEnvironmentPy: detection.hasEnvironmentPy
        };
    }
}

export function mergeSettingsJson(existingText: string, newStepGlobs: string[]): string {
    let obj: any = {};
    if (existingText && existingText.trim().length > 0) {
        try {
            obj = JSON.parse(existingText);
        } catch {
            obj = {};
        }
    }
    obj['gherkinPowerTools.behave.stepGlobs'] = newStepGlobs;
    return JSON.stringify(obj, null, 4);
}

export function mergeProjectConfigFile(existingText: string, newStepGlobs: string[]): string {
    let obj: any = {};
    if (existingText && existingText.trim().length > 0) {
        try {
            obj = JSON.parse(existingText);
        } catch {
            obj = { profile: 'strict' };
        }
    } else {
        obj.profile = 'strict';
    }
    if (!obj.behave || typeof obj.behave !== 'object') {
        obj.behave = {};
    }
    obj.behave.stepGlobs = newStepGlobs;
    return JSON.stringify(obj, null, 4);
}

export async function showOnboardingNotificationIfNeeded(
    context: vscode.ExtensionContext,
    configService: ConfigurationService
): Promise<boolean> {
    const workspaceFolders = vscode.workspace.workspaceFolders || [];
    if (workspaceFolders.length === 0) {
        return false;
    }

    const engine = new OnboardingEngine();
    let notificationShown = false;

    for (const folder of workspaceFolders) {
        const dismissalKey = `gherkinPowerTools.dismissOnboarding.${ResourceIdentity.getCanonicalUriString(folder.uri)}`;
        const legacyDismissalKey = `gherkinPowerTools.dismissOnboarding.${folder.uri.fsPath}`;
        if (
            context.globalState.get<boolean>(dismissalKey, false) ||
            (folder.uri.scheme === 'file' && context.globalState.get<boolean>(legacyDismissalKey, false))
        ) {
            continue;
        }

        const config = configService.getConfiguration(folder.uri);
        if ((config as { framework?: string }).framework === 'pytest-bdd') {
            continue;
        }
        const analysis = await engine.analyzeWorkspaceFolder(
            folder.uri,
            config.behave.stepGlobs,
            config.behave.ignoreGlobs
        );

        if (analysis.isBehaveProject) {
            const hasUncovered = analysis.uncoveredStepFiles.length > 0;
            vscode.commands.executeCommand('setContext', 'gherkinPowerTools.uncoveredSteps', hasUncovered);

            if (hasUncovered) {
                notificationShown = true;
                const stepCount = analysis.uncoveredStepFiles.length;
                const actions = isWorkspaceTrusted()
                    ? ['⚙️ Settings', '📄 Config', '🩺 Diagnostics']
                    : ['🩺 Diagnostics'];
                const promptMsg = isWorkspaceTrusted()
                    ? `Discovered ${stepCount} Python step file(s) outside stepGlobs. Update configuration?`
                    : `Discovered ${stepCount} Python step file(s) outside stepGlobs. Trust this workspace to update configuration automatically.`;

            vscode.window.showInformationMessage(
                promptMsg,
                ...actions
            ).then(async selection => {
                if (selection === '⚙️ Settings') {
                    if (!requireWorkspaceTrust('workspace_config')) {
                        return;
                    }
                    if (folder.uri.scheme === 'file') {
                        const vscodeDir = path.join(folder.uri.fsPath, '.vscode');
                        const settingsPath = path.join(vscodeDir, 'settings.json');
                        const existingRead = await readTextFileAsync(settingsPath);
                        const existing = existingRead.ok ? existingRead.value : '';
                        await fs.promises.mkdir(vscodeDir, { recursive: true });
                        const merged = mergeSettingsJson(existing, analysis.suggestedStepGlobs);
                        await fs.promises.writeFile(settingsPath, merged, 'utf8');
                    } else {
                        const vscodeDirUri = vscode.Uri.joinPath(folder.uri, '.vscode');
                        const settingsUri = vscode.Uri.joinPath(vscodeDirUri, 'settings.json');
                        let existing = '';
                        try {
                            existing = new TextDecoder('utf8').decode(await vscode.workspace.fs.readFile(settingsUri));
                        } catch {
                            existing = '';
                        }
                        await vscode.workspace.fs.createDirectory(vscodeDirUri);
                        const merged = mergeSettingsJson(existing, analysis.suggestedStepGlobs);
                        await vscode.workspace.fs.writeFile(settingsUri, Buffer.from(merged, 'utf8'));
                    }
                    vscode.window.showInformationMessage('Workspace settings updated with suggested step definitions pattern.');
                } else if (selection === '📄 Config') {
                    if (!requireWorkspaceTrust('workspace_config')) {
                        return;
                    }
                    if (folder.uri.scheme === 'file') {
                        const existingProjectConfig = await resolveNodeProjectConfig(folder.uri.fsPath);
                        const targetFileName = existingProjectConfig?.fileName || PRIMARY_PROJECT_CONFIG_FILENAME;
                        const configPath = existingProjectConfig?.uri
                            ? existingProjectConfig.uri.fsPath
                            : path.join(folder.uri.fsPath, targetFileName);
                        const existingRead = await readTextFileAsync(configPath);
                        const existing = existingRead.ok ? existingRead.value : '';
                        const merged = mergeProjectConfigFile(existing, analysis.suggestedStepGlobs);
                        await fs.promises.writeFile(configPath, merged, 'utf8');
                        vscode.window.showInformationMessage(`${targetFileName} updated with suggested step definitions pattern.`);
                    } else {
                        const existingProjectConfig = await resolveVsCodeProjectConfig(folder.uri);
                        const targetFileName = existingProjectConfig?.fileName || PRIMARY_PROJECT_CONFIG_FILENAME;
                        const configUri = existingProjectConfig?.uri
                            ? existingProjectConfig.uri
                            : vscode.Uri.joinPath(folder.uri, targetFileName);
                        const existing = existingProjectConfig?.content || '';
                        const merged = mergeProjectConfigFile(existing, analysis.suggestedStepGlobs);
                        await vscode.workspace.fs.writeFile(configUri, Buffer.from(merged, 'utf8'));
                        vscode.window.showInformationMessage(`${targetFileName} updated with suggested step definitions pattern.`);
                    }
                } else if (selection === '🩺 Diagnostics') {
                    vscode.commands.executeCommand('gherkinPowerTools.diagnoseWorkspace');
                }
            });
            }
            break;
        }
    }

    return notificationShown;
}

export class FirstRunExperience {
    public static async checkAndRun(context: vscode.ExtensionContext): Promise<void> {
        const stateKey = 'gherkinPowerTools.hasRunOnboarding';
        const hasRun = context.globalState.get<boolean>(stateKey, false);

        if (hasRun) {
            return;
        }

        const workspaceFolders = vscode.workspace.workspaceFolders || [];
        if (workspaceFolders.length === 0) {
            return;
        }

        for (const folder of workspaceFolders) {
            const detection = await BehaveDetector.detectBehaveUsage(folder.uri);
            if (detection.isBehaveProject || detection.isPytestBddProject) {
                let featureCount = 0;
                try {
                    const allFeatureFiles = await featureDiscoveryService.getFeatureFiles();
                    const featureFiles = allFeatureFiles.filter(f => ResourceIdentity.isUriUnderRoot(f, folder.uri));
                    featureCount = featureFiles.length;
                } catch {
                    featureCount = 0;
                }

                const featureText = featureCount >= 100 ? '100+ features' : `${featureCount} feature(s)`;
                const frameworkLabel = detection.isBehaveProject ? 'Python Behave' : 'Python pytest-bdd';
                const walkthroughId = detection.isBehaveProject
                    ? 'carloscamara.vscode-gherkin-powertools#gherkinPowerTools.walkthrough.behave'
                    : 'carloscamara.vscode-gherkin-powertools#gherkinPowerTools.walkthrough.executionInspector';

                const choice = await vscode.window.showInformationMessage(
                    `🚀 Welcome to Gherkin PowerTools! Detected a ${frameworkLabel} project with ${featureText}. Let's get started.`,
                    'Start Walkthrough',
                    'Show Project Health',
                    'Dismiss'
                );

                if (choice === 'Start Walkthrough') {
                    vscode.commands.executeCommand('workbench.action.openWalkthrough', walkthroughId);
                } else if (choice === 'Show Project Health') {
                    vscode.commands.executeCommand('gherkinPowerTools.showGherkinHealth');
                }

                await context.globalState.update(stateKey, true);
                break; // Only show for the first detected project
            }
        }
    }

    public static async replayOnboarding(context: vscode.ExtensionContext): Promise<void> {
        const stateKey = 'gherkinPowerTools.hasRunOnboarding';
        await context.globalState.update(stateKey, false);
        await this.checkAndRun(context);
    }
}
