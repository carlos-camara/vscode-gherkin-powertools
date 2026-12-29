import * as vscode from 'vscode';
import { WorkspaceEventBus } from './eventBus';
import { WorkspaceGraph } from './graph';
import { SymbolCache } from './cache';
import { calculateHealthMetrics, resolveDashboardRules } from './statistics';
import { AntiPatternEngine, AntiPattern } from './antiPatternEngine';
import { ConfigurationService } from './configuration';
import { SuppressionEngine } from './suppressions';
import { RuleDiagnostic, RuleId, antiPatternRegistry } from './rules';
import { logger } from './logger';
import { ResourceIdentity } from './utils/resourceIdentity';
import { resolveWorkspaceRootForUri } from './utils/workspaceScope';

export class AntiPatternDiagnosticsManager {
    private diagnosticCollection: vscode.DiagnosticCollection;
    private engine: AntiPatternEngine;
    private suppressionEngine: SuppressionEngine;
    private timeout: NodeJS.Timeout | undefined;
    private eventBusDisposable: vscode.Disposable;
    private disposed = false;
    private analysisGeneration = 0;

    constructor(
        private graph: WorkspaceGraph,
        private symbolCache: SymbolCache,
        private eventBus: WorkspaceEventBus,
        private configService?: ConfigurationService
    ) {
        this.diagnosticCollection = vscode.languages.createDiagnosticCollection('gherkin-antipatterns');
        this.engine = new AntiPatternEngine();

        const workspaceFolders = vscode.workspace.workspaceFolders;
        const workspaceRoot = workspaceFolders && workspaceFolders.length > 0 ? workspaceFolders[0].uri.fsPath : undefined;
        this.suppressionEngine = new SuppressionEngine(workspaceRoot, { deferLoad: true });

        this.eventBusDisposable = this.eventBus.onEvent(event => {
            if (this.disposed) {
                return;
            }
            if (
                event.type === 'featureFileCreated' ||
                event.type === 'featureFileChanged' ||
                event.type === 'featureFileDeleted' ||
                event.type === 'stepFileCreated' ||
                event.type === 'stepFileChanged' ||
                event.type === 'stepFileDeleted' ||
                event.type === 'filesCreated' ||
                event.type === 'filesRenamed' ||
                event.type === 'filesDeleted' ||
                event.type === 'stepDefinitionsUpdated' ||
                event.type === 'diagnosticsConfigChanged' ||
                event.type === 'suppressionsChanged' ||
                event.type === 'textDocumentOpened' // To show diagnostics when opening a file
            ) {
                if (event.type === 'featureFileDeleted' || event.type === 'stepFileDeleted') {
                    this.clearUri(event.uri);
                } else if (event.type === 'filesDeleted') {
                    for (const uri of event.files) {
                        this.clearUnderRoot(uri);
                    }
                } else if (event.type === 'filesRenamed') {
                    for (const { oldUri, newUri } of event.files) {
                        this.clearUnderRoot(oldUri);
                        this.clearUnderRoot(newUri);
                    }
                }
                const immediate = (event.type === 'textDocumentOpened' || event.type === 'diagnosticsConfigChanged' || event.type === 'suppressionsChanged');
                this.triggerAnalysis(immediate);
            }
        });
    }

    public clearUri(uri: vscode.Uri): void {
        if (this.disposed) {
            return;
        }
        // Invalidate any slower in-flight analysis so it cannot resurrect cleared diagnostics
        this.analysisGeneration++;
        const canonical = ResourceIdentity.getCanonicalUriString(uri);
        const urisToDelete: vscode.Uri[] = [];
        if (typeof this.diagnosticCollection.forEach === 'function') {
            try {
                this.diagnosticCollection.forEach(existingUri => {
                    if (ResourceIdentity.areEqual(existingUri, canonical)) {
                        urisToDelete.push(existingUri);
                    }
                });
            } catch {
                // Fallback for minimal test mocks whose forEach is unimplemented
            }
        }
        for (const existingUri of urisToDelete) {
            this.diagnosticCollection.delete(existingUri);
        }
        this.diagnosticCollection.delete(uri);
        for (const key of Array.from(antiPatternRegistry.keys())) {
            if (ResourceIdentity.areEqual(key, canonical)) {
                antiPatternRegistry.delete(key);
            }
        }
    }

    public clearUnderRoot(rootUri: vscode.Uri): void {
        if (this.disposed) {
            return;
        }
        // Invalidate any slower in-flight analysis so it cannot resurrect cleared diagnostics
        this.analysisGeneration++;
        const canonicalRoot = ResourceIdentity.getCanonicalUriString(rootUri);
        const urisToDelete: vscode.Uri[] = [];
        if (typeof this.diagnosticCollection.forEach === 'function') {
            try {
                this.diagnosticCollection.forEach(uri => {
                    if (ResourceIdentity.isUriUnderRoot(uri, canonicalRoot)) {
                        urisToDelete.push(uri);
                    }
                });
            } catch {
                // Fallback for minimal test mocks whose forEach is unimplemented
            }
        }
        for (const uri of urisToDelete) {
            this.diagnosticCollection.delete(uri);
        }
        this.diagnosticCollection.delete(rootUri);
        for (const key of Array.from(antiPatternRegistry.keys())) {
            if (ResourceIdentity.isUriUnderRoot(key, canonicalRoot)) {
                antiPatternRegistry.delete(key);
            }
        }
    }

    private triggerAnalysis(immediate: boolean = false) {
        if (this.disposed) {
            return;
        }
        // Supersede any in-flight analysis immediately instead of waiting for the debounce timer
        this.analysisGeneration++;
        if (this.timeout) {
            clearTimeout(this.timeout);
            this.timeout = undefined;
        }

        if (immediate) {
            void this.runAnalysis();
        } else {
            // Debounce the analysis by 500ms to avoid locking up on every keystroke/save
            this.timeout = setTimeout(() => {
                this.timeout = undefined;
                void this.runAnalysis();
            }, 500);
        }
    }

    private filterAntiPatternsByOwner(
        patterns: AntiPattern[],
        matchesOwner: (uriString: string) => boolean
    ): AntiPattern[] {
        const scoped: AntiPattern[] = [];
        for (const pattern of patterns) {
            if (pattern.affectedItems && pattern.affectedItems.length > 0) {
                const items = pattern.affectedItems.filter(item => item.uri && matchesOwner(item.uri));
                if (items.length === 0) {
                    continue;
                }
                const files = Array.from(new Set(items.map(i => i.uri)));
                scoped.push({
                    ...pattern,
                    affectedFiles: files,
                    affectedItems: items
                });
            } else if (pattern.affectedFiles && pattern.affectedFiles.length > 0) {
                const files = pattern.affectedFiles.filter(uri => matchesOwner(uri));
                if (files.length === 0) {
                    continue;
                }
                scoped.push({
                    ...pattern,
                    affectedFiles: files
                });
            }
        }
        return scoped;
    }

    private async runAnalysis(cancellationToken?: vscode.CancellationToken) {
        if (this.disposed || cancellationToken?.isCancellationRequested) {
            return;
        }
        const gen = ++this.analysisGeneration;
        const startSymbolGen = typeof this.symbolCache?.getGeneration === 'function'
            ? this.symbolCache.getGeneration()
            : undefined;
        const startGraphGen = (this.graph as { currentGeneration?: unknown })?.currentGeneration;
        try {
            const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
            const metrics = await calculateHealthMetrics(this.graph, this.symbolCache);
            if (this.disposed || cancellationToken?.isCancellationRequested || gen !== this.analysisGeneration) {
                return; // Reject stale analysis superseded by newer workspace edits/deletions
            }
            const currentSymbolGen = typeof this.symbolCache?.getGeneration === 'function'
                ? this.symbolCache.getGeneration()
                : undefined;
            const currentGraphGen = (this.graph as { currentGeneration?: unknown })?.currentGeneration;
            if (currentSymbolGen !== startSymbolGen || currentGraphGen !== startGraphGen) {
                // Underlying index/graph changed mid-analysis; discard stale snapshot and converge
                this.triggerAnalysis(false);
                return;
            }

            const excludeRealTimeLinterPatterns = (list: AntiPattern[]) => list.filter(ap =>
                ap.title !== 'Undefined Steps' &&
                ap.title !== 'Ambiguous Steps in Feature Files' &&
                ap.title !== 'Syntax Error'
            );

            let antiPatterns: AntiPattern[] = [];

            if (workspaceFolders.length <= 1) {
                const scopeUri = workspaceFolders[0]?.uri;
                const config = vscode.workspace.getConfiguration('gherkinPowerTools', scopeUri);
                const antiPatternsConfig = vscode.workspace.getConfiguration('gherkinPowerTools.antiPatterns', scopeUri);
                if (!antiPatternsConfig.get<boolean>('enabled', true)) {
                    this.diagnosticCollection.clear();
                    antiPatternRegistry.clear();
                    return;
                }
                const ruleConfig = resolveDashboardRules(this.configService, scopeUri);
                const profile = config.get<string>('profile', 'default');
                antiPatterns = excludeRealTimeLinterPatterns(
                    this.engine.generateAntiPatterns(this.graph, metrics, { profile: profile as any, rules: ruleConfig })
                );
            } else {
                // Multi-root workspace: evaluate each folder with its own effective profile and rules
                // so project-scoped configuration in Root A never leaks into Root B.
                for (const folder of workspaceFolders) {
                    const folderAntiPatternsCfg = vscode.workspace.getConfiguration('gherkinPowerTools.antiPatterns', folder.uri);
                    if (!folderAntiPatternsCfg.get<boolean>('enabled', true)) {
                        continue;
                    }
                    const folderConfig = vscode.workspace.getConfiguration('gherkinPowerTools', folder.uri);
                    const folderRules = resolveDashboardRules(this.configService, folder.uri);
                    const folderProfile = folderConfig.get<string>('profile', 'default');
                    const generated = excludeRealTimeLinterPatterns(
                        this.engine.generateAntiPatterns(this.graph, metrics, {
                            profile: folderProfile as any,
                            rules: folderRules
                        })
                    );
                    antiPatterns.push(
                        ...this.filterAntiPatternsByOwner(generated, uriStr => {
                            try {
                                const owner = resolveWorkspaceRootForUri(vscode.Uri.parse(uriStr));
                                return owner !== undefined && ResourceIdentity.areEqual(owner, folder.uri);
                            } catch {
                                return false;
                            }
                        })
                    );
                }

                // Preserve diagnostics for standalone/untitled documents outside any workspace folder
                const globalAntiPatternsCfg = vscode.workspace.getConfiguration('gherkinPowerTools.antiPatterns');
                if (globalAntiPatternsCfg.get<boolean>('enabled', true)) {
                    const globalConfig = vscode.workspace.getConfiguration('gherkinPowerTools');
                    const globalRules = resolveDashboardRules(this.configService, undefined);
                    const globalProfile = globalConfig.get<string>('profile', 'default');
                    const generated = excludeRealTimeLinterPatterns(
                        this.engine.generateAntiPatterns(this.graph, metrics, {
                            profile: globalProfile as any,
                            rules: globalRules
                        })
                    );
                    antiPatterns.push(
                        ...this.filterAntiPatternsByOwner(generated, uriStr => {
                            try {
                                return resolveWorkspaceRootForUri(vscode.Uri.parse(uriStr)) === undefined;
                            } catch {
                                return false;
                            }
                        })
                    );
                }
            }

            if (this.disposed || cancellationToken?.isCancellationRequested || gen !== this.analysisGeneration) {
                return;
            }
            // Preload suppression engines asynchronously before updating diagnostics
            // so the Extension Host never blocks on synchronous filesystem reads.
            await this.suppressionEngine.loadAsync();
            const preloadedEngines = await this.preloadSuppressionEnginesAsync(workspaceFolders);
            if (this.disposed || cancellationToken?.isCancellationRequested || gen !== this.analysisGeneration) {
                return;
            }
            this.updateDiagnostics(antiPatterns, preloadedEngines);
        } catch (error) {
            if (!this.disposed && !cancellationToken?.isCancellationRequested && gen === this.analysisGeneration) {
                logger.error(`Error running anti-pattern analysis: ${error}`);
            }
        }
    }

    private async preloadSuppressionEnginesAsync(
        workspaceFolders: readonly vscode.WorkspaceFolder[]
    ): Promise<Map<string, SuppressionEngine>> {
        const engines = new Map<string, SuppressionEngine>();
        await Promise.all(
            workspaceFolders
                .filter(folder => folder.uri.scheme === 'file')
                .map(async folder => {
                    const key = ResourceIdentity.getCanonicalUriString(folder.uri);
                    const engine = new SuppressionEngine(folder.uri.fsPath, { deferLoad: true });
                    await engine.loadAsync();
                    engines.set(key, engine);
                })
        );
        return engines;
    }

    private updateDiagnostics(
        antiPatterns: AntiPattern[],
        preloadedEngines: Map<string, SuppressionEngine> = new Map()
    ) {
        this.diagnosticCollection.clear();
        antiPatternRegistry.clear();

        const diagnosticsMap = new Map<string, vscode.Diagnostic[]>();

        for (const pattern of antiPatterns) {
            const vscodeSeverity = this.mapSeverity(pattern.severity);
            if (vscodeSeverity === undefined) continue;

            // Handle specific affected items
            if (pattern.affectedItems && pattern.affectedItems.length > 0) {
                // Reuse preloaded async suppression engines for all affected URIs
                const dynamicEngines = preloadedEngines;
                for (const item of pattern.affectedItems) {
                    if (item.uri) {
                        const uriString = item.uri;
                        if (!diagnosticsMap.has(uriString)) {
                            diagnosticsMap.set(uriString, []);
                        }
                        
                        const engine = this.getEngineForUri(uriString, dynamicEngines);
                        // Check if this specific item is suppressed
                        if (engine.isSuppressed(pattern.id, uriString, item.scopeType, item.scopeValue)) {
                            continue;
                        }

                        // item.lines from antiPatternEngine are 1-indexed
                        const line = item.line !== undefined && item.line > 0 ? item.line - 1 : 0;

                        const range = new vscode.Range(line, 0, line, 200); // Highlight the whole line roughly

                        const categoryIcon = pattern.category === 'Style' ? '🎨' : (pattern.category === 'Correctness' ? '🛑' : '📊');
                        const inlineMessage = item.description || pattern.explanation;
                        
                        const message = `\u00A0\n${categoryIcon} ${pattern.title} (${pattern.category})\n\n${inlineMessage}\n\n📖 Rationale:\n${pattern.rationale}\n\n💡 Fix:\n${pattern.suggestedFix}\n\u00A0`;

                        const diag = new RuleDiagnostic(
                            range, 
                            message, 
                            vscodeSeverity, 
                            pattern.id as RuleId, 
                            0, 
                            { scopeType: item.scopeType, scopeValue: item.scopeValue }
                        );
                        
                        if (item.subItems && item.subItems.length > 0) {
                            diag.relatedInformation = item.subItems.map(s => {
                                const uri = s.uri ? vscode.Uri.parse(s.uri) : vscode.Uri.parse(uriString);
                                const l = s.line !== undefined && s.line > 0 ? s.line - 1 : 0;
                                return new vscode.DiagnosticRelatedInformation(
                                    new vscode.Location(uri, new vscode.Position(l, 0)),
                                    s.label
                                );
                            });
                        }
                        
                        diag.source = 'Gherkin PowerTools';

                        diagnosticsMap.get(uriString)!.push(diag);
                    }
                }
            } else if (pattern.affectedFiles && pattern.affectedFiles.length > 0) {
                // Reuse preloaded async suppression engines for all affected file URIs
                const dynamicEngines = preloadedEngines;
                // Fallback to affected files (highlighting the top of the file)
                for (const fileUri of pattern.affectedFiles) {
                    if (!diagnosticsMap.has(fileUri)) {
                        diagnosticsMap.set(fileUri, []);
                    }
                    const engine = this.getEngineForUri(fileUri, dynamicEngines);
                    if (engine.isSuppressed(pattern.id, fileUri)) {
                        continue;
                    }

                    const range = new vscode.Range(0, 0, 0, 100);

                    const categoryIcon = pattern.category === 'Style' ? '🎨' : (pattern.category === 'Correctness' ? '🛑' : '📊');
                    const message = `\u00A0\n${categoryIcon} ${pattern.title} (${pattern.category})\n\n${pattern.explanation}\n\n📖 Rationale:\n${pattern.rationale}\n\n💡 Fix:\n${pattern.suggestedFix}\n\u00A0`;

                    const diag = new RuleDiagnostic(
                        range, 
                        message, 
                        vscodeSeverity, 
                        pattern.id as RuleId, 
                        0, 
                        undefined
                    );
                    diag.source = 'Gherkin PowerTools';

                    diagnosticsMap.get(fileUri)!.push(diag);
                }
            } else {
                // Project-wide issue (e.g. test suite bloat), maybe attach to active editor or don't show as inline diagnostic
                // Alternatively, could attach it to workspace config file
            }
        }

        // Apply to collection
        for (const [uriString, diagnostics] of diagnosticsMap.entries()) {
            this.diagnosticCollection.set(vscode.Uri.parse(uriString), diagnostics);
            antiPatternRegistry.set(uriString, diagnostics as RuleDiagnostic[]);
        }
    }

    private getEngineForUri(uriString: string, dynamicEngines: Map<string, SuppressionEngine>): SuppressionEngine {
        const parsedUri = vscode.Uri.parse(uriString);
        let workspaceFolder = vscode.workspace.getWorkspaceFolder(parsedUri);

        // Fallback via unified ResourceIdentity (respecting scheme, authority, segment boundaries, and volume case sensitivity)
        if (!workspaceFolder && vscode.workspace.workspaceFolders) {
            for (const folder of vscode.workspace.workspaceFolders) {
                if (ResourceIdentity.isUriUnderRoot(parsedUri, folder.uri)) {
                    workspaceFolder = folder;
                    break;
                }
            }
        }

        if (!workspaceFolder || workspaceFolder.uri.scheme !== 'file') {
            return new SuppressionEngine(undefined, { deferLoad: true });
        }
        const root = workspaceFolder.uri.fsPath;
        if (!root) {
            return new SuppressionEngine(undefined, { deferLoad: true });
        }
        const engineKey = ResourceIdentity.getCanonicalUriString(workspaceFolder.uri);
        if (!dynamicEngines.has(engineKey)) {
            dynamicEngines.set(engineKey, new SuppressionEngine(root));
        }
        return dynamicEngines.get(engineKey)!;
    }

    private mapSeverity(severity: string): vscode.DiagnosticSeverity | undefined {
        switch (severity) {
            case 'error': return vscode.DiagnosticSeverity.Error;
            case 'warning': return vscode.DiagnosticSeverity.Warning;
            case 'info': return vscode.DiagnosticSeverity.Information;
            case 'hint': return vscode.DiagnosticSeverity.Hint;
            case 'off': return undefined;
            default: return vscode.DiagnosticSeverity.Warning;
        }
    }

    public dispose() {
        if (this.disposed) {
            return;
        }
        this.disposed = true;
        this.analysisGeneration++;
        this.eventBusDisposable.dispose();
        if (this.timeout) {
            clearTimeout(this.timeout);
            this.timeout = undefined;
        }
        antiPatternRegistry.clear();
        this.diagnosticCollection.clear();
        this.diagnosticCollection.dispose();
    }
}
