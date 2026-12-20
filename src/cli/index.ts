#!/usr/bin/env node
import { Command } from 'commander';
import * as vscode from 'vscode';
import * as path from 'path';

// Core engines shared with the VS Code extension
import { SymbolCache, FeatureCache } from '../cache';
import { discoveryService } from '../discovery';
import { featureDiscoveryService } from '../featureDiscovery';
import { WorkspaceGraph } from '../graph';
import { AntiPatternEngine } from '../antiPatternEngine';
import { calculateHealthMetrics } from '../statistics';
import { GherkinFormattingEditProvider } from '../formatter';
import { ConfigurationService, ConfigurationLoader, ProjectConfiguration } from '../configuration';
import { resolveNodeProjectConfig } from '../projectConfigResolution';
import { SuppressionEngine } from '../suppressions';
import {
    applySuppressionsToAntiPatterns,
    formatAntiPatternsAsMarkdown,
    formatAntiPatternsAsSarif,
    shouldFailForSeverity,
    CliFailLevel
} from './sarif';
import pkg from '../../package.json';

class NodeConfigurationLoader implements ConfigurationLoader {
    async load(workspaceFolder: vscode.WorkspaceFolder | undefined): Promise<ProjectConfiguration | null> {
        if (!workspaceFolder) return null;
        return resolveNodeProjectConfig(workspaceFolder.uri.fsPath);
    }
}

const CLI_VERSION: string = (pkg as { version?: string }).version || '1.8.7';

const program = new Command();

program
    .name('gherkin-pt')
    .description('Gherkin PowerTools CLI — AST Formatter, BDD Anti-pattern Analyzer & SARIF Reporter')
    .version(CLI_VERSION);

function warnCliConfigStatus(configService: ConfigurationService, workspaceRoot: string): void {
    const status = configService.getLoadStatus(vscode.Uri.file(workspaceRoot));
    if (status.category !== 'ok' && status.category !== 'not_found') {
        console.error(`[Warning] Project configuration (${status.category}): ${status.message || status.code || 'using defaults'}`);
    }
}

async function initializeEngines(silent: boolean = false) {
    if (!silent) {
        console.error('[Info] Initializing Workspace Engine...');
    }
    const diagCollection = vscode.languages.createDiagnosticCollection('gherkin-pt');
    const configLoader = new NodeConfigurationLoader();
    const configService = new ConfigurationService(diagCollection, configLoader);
    await configService.initialize();
    warnCliConfigStatus(configService, process.cwd());

    discoveryService.configService = configService;
    featureDiscoveryService.configService = configService;

    const symbolCache = new SymbolCache();
    const tagCache = new FeatureCache();
    const graph = new WorkspaceGraph(symbolCache);

    await graph.initialize();
    return { graph, symbolCache, tagCache, configService };
}

program.command('analyze')
    .alias('health')
    .description('Analyze the workspace and report actionable BDD anti-patterns')
    .option('--json', 'Shortcut for --format json')
    .option('-f, --format <format>', 'Output format: text, json, sarif, markdown', 'text')
    .option('--fail-on <severity>', 'Minimum severity that causes exit code 1: error, warning, info, hint, none', 'error')
    .option('--no-suppressions', 'Ignore .gherkin-pt-suppressions.json and report all findings')
    .action(async (options) => {
        try {
            const format = options.json ? 'json' : String(options.format || 'text').toLowerCase();
            const failOn = String(options.failOn || 'error').toLowerCase() as CliFailLevel;

            const validFormats = ['text', 'json', 'sarif', 'markdown'];
            if (!validFormats.includes(format)) {
                console.error(`[Error] Invalid --format "${format}". Allowed values: ${validFormats.join(', ')}.`);
                process.exit(2);
            }

            const validFailLevels: CliFailLevel[] = ['error', 'warning', 'info', 'hint', 'none'];
            if (!validFailLevels.includes(failOn)) {
                console.error(`[Error] Invalid --fail-on "${failOn}". Allowed values: ${validFailLevels.join(', ')}.`);
                process.exit(2);
            }

            const silent = format === 'json' || format === 'sarif';

            const { graph, symbolCache, configService } = await initializeEngines(silent);
            const workspaceRoot = process.cwd();
            const config = configService.getConfiguration(vscode.Uri.file(workspaceRoot));

            const metrics = await calculateHealthMetrics(graph, symbolCache);
            const engine = new AntiPatternEngine();
            let antiPatterns = engine.generateAntiPatterns(graph, metrics, { rules: config.rules });

            if (options.suppressions !== false) {
                const suppressionEngine = new SuppressionEngine(workspaceRoot);
                antiPatterns = applySuppressionsToAntiPatterns(antiPatterns, suppressionEngine);
            }

            const shouldFail = shouldFailForSeverity(antiPatterns, failOn);

            if (format === 'json') {
                console.log(JSON.stringify(antiPatterns, null, 2));
                process.exit(shouldFail ? 1 : 0);
            } else if (format === 'sarif') {
                const sarif = formatAntiPatternsAsSarif(antiPatterns, CLI_VERSION, workspaceRoot);
                console.log(JSON.stringify(sarif, null, 2));
                process.exit(shouldFail ? 1 : 0);
            } else if (format === 'markdown') {
                console.log(formatAntiPatternsAsMarkdown(antiPatterns, metrics, workspaceRoot));
                process.exit(shouldFail ? 1 : 0);
            } else {
                console.log(`\nFound ${antiPatterns.length} anti-pattern(s):\n`);
                antiPatterns.forEach(r => {
                    console.log(`[${r.severity.toUpperCase()}] ${r.title} (${r.category})`);
                    console.log(`  Rule: ${r.id}`);
                    console.log(`  What: ${r.explanation}`);
                    console.log(`  Why:  ${r.rationale}`);
                    console.log(`  Fix:  ${r.suggestedFix}`);
                    if (r.affectedItems && r.affectedItems.length > 0) {
                        console.log(`  Where:`);
                        r.affectedItems.forEach(i => console.log(`   - ${i.label} (${i.uri}:${(i.line || 0) + 1})`));
                    } else if (r.affectedFiles && r.affectedFiles.length > 0) {
                        console.log(`  Where:`);
                        r.affectedFiles.forEach(f => console.log(`   - ${f}`));
                    }
                    console.log('');
                });
                process.exit(shouldFail ? 1 : 0);
            }
        } catch (e: any) {
            console.error('[Error] Analysis failed:', e.message || e);
            process.exit(1);
        }
    });

program.command('stats')
    .alias('report')
    .description('Calculate workspace statistics and project health metrics')
    .option('--json', 'Output results in JSON format')
    .action(async (options) => {
        try {
            const { graph, symbolCache } = await initializeEngines(Boolean(options.json));
            const metrics = await calculateHealthMetrics(graph, symbolCache);

            if (options.json) {
                console.log(JSON.stringify(metrics, null, 2));
            } else {
                console.log('\n--- Gherkin Project Stats ---');
                console.log(`Files:          ${metrics.totalFiles}`);
                console.log(`Features:       ${metrics.totalFeatures}`);
                console.log(`Scenarios:      ${metrics.totalScenarios}`);
                console.log(`Steps:          ${metrics.totalSteps}`);
                console.log(`Tags:           ${metrics.totalTags}`);
                console.log(`Avg Scenario:   ${metrics.averageScenarioLength.toFixed(1)} steps`);
                console.log('');
                console.log('--- Health Scores ---');
                console.log(`Overall Health: ${metrics.scores.health}/100`);
                console.log(`Maintainability:${metrics.scores.maintainability}/100`);
                console.log(`Complexity:     ${metrics.scores.complexity}/100`);
            }
        } catch (e: any) {
            console.error('[Error] Stats generation failed:', e.message || e);
            process.exit(1);
        }
    });

program.command('format')
    .description('Format feature files')
    .argument('[files...]', 'Specific files to format. If empty, formats all features in workspace.')
    .option('--check', 'Only check if files are formatted, do not write changes (returns exit code 1 if unformatted)')
    .action(async (files: string[], options) => {
        try {
            const diagCollection = vscode.languages.createDiagnosticCollection('gherkin-pt');
            const configLoader = new NodeConfigurationLoader();
            const configService = new ConfigurationService(diagCollection, configLoader);
            await configService.initialize();
            warnCliConfigStatus(configService, process.cwd());
            const formatter = new GherkinFormattingEditProvider(configService);

            let targetFiles: vscode.Uri[] = [];

            if (files.length > 0) {
                for (const f of files) {
                    if (typeof f !== 'string' || f.length === 0 || f.includes('\0')) {
                        console.error('[Error] Invalid file path argument (empty or contains NUL byte).');
                        process.exit(2);
                    }
                }
                targetFiles = files.map(f => vscode.Uri.file(path.resolve(f)));
            } else {
                console.log('[Info] Searching for feature files...');
                featureDiscoveryService.configService = configService;
                targetFiles = await featureDiscoveryService.getFeatureFiles();
            }

            console.log(`[Info] Formatting ${targetFiles.length} file(s)...`);

            let unformattedCount = 0;
            const tokenSource = new vscode.CancellationTokenSource();

            for (const uri of targetFiles) {
                const doc = await vscode.workspace.openTextDocument(uri);
                const edits = await formatter.provideDocumentFormattingEdits(doc as any, {} as any, tokenSource.token);

                if (edits && edits.length > 0) {
                    if (options.check) {
                        console.log(`[Check] ${uri.fsPath} needs formatting.`);
                        unformattedCount++;
                    } else {
                        const newText = edits[0].newText;
                        await vscode.workspace.fs.writeFile(uri, Buffer.from(newText, 'utf8'));
                        console.log(`[Formatted] ${uri.fsPath}`);
                    }
                }
            }

            if (options.check) {
                if (unformattedCount > 0) {
                    console.error(`\n[Error] ${unformattedCount} file(s) are not formatted properly.`);
                    process.exit(1);
                } else {
                    console.log('\n[Ok] All files are properly formatted.');
                }
            } else {
                console.log('\n[Ok] Formatting complete.');
            }
        } catch (e: any) {
            console.error('[Error] Format failed:', e.message || e);
            process.exit(1);
        }
    });

program.parse(process.argv);
