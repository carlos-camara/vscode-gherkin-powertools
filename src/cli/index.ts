#!/usr/bin/env node
import { Command } from 'commander';
import * as vscode from 'vscode';
import * as fs from 'fs';

// Core engines shared with the VS Code extension
import { SymbolCache, FeatureCache } from '../cache';
import { discoveryService } from '../discovery';
import { featureDiscoveryService } from '../featureDiscovery';
import { WorkspaceGraph } from '../graph';
import { AntiPatternEngine } from '../antiPatternEngine';
import { calculateHealthMetrics } from '../statistics';
import type { ProjectHealthMetrics } from '../healthMetricsTypes';
import { GherkinFormattingEditProvider } from '../formatter';
import { ConfigurationService, ConfigurationLoader, ProjectConfiguration } from '../configuration';
import { createStaticPytestBddRoutingProvider } from '../frameworks/pytestBddWorkspaceAnalytics';
import { resolveNodeProjectConfig } from '../projectConfigResolution';
import { SuppressionEngine } from '../suppressions';
import {
    applySuppressionsToAntiPatterns,
    formatAntiPatternsAsMarkdown,
    formatAntiPatternsAsSarif,
    shouldFailForSeverity,
    toPositiveSarifLine
} from './sarif';
import {
    CliValidationError,
    formatCliError,
    sanitizeAntiPatternsForReport,
    sanitizeCliText,
    toSafeReportArtifactPath,
    validateAnalyzeFormat,
    validateFailOnLevel,
    validateFormatTargetPath,
    validateOutputFilePath,
    writeFileAtomically
} from './security';
import { writeAllToStream, writeAllToStreamBestEffort } from './io';
import pkg from '../../package.json';

class NodeConfigurationLoader implements ConfigurationLoader {
    async load(workspaceFolder: vscode.WorkspaceFolder | undefined): Promise<ProjectConfiguration | null> {
        if (!workspaceFolder) return null;
        return resolveNodeProjectConfig(workspaceFolder.uri.fsPath);
    }
}

const CLI_VERSION: string = (pkg as { version?: string }).version || '1.9.0';

let pendingCommanderOut = '';
let pendingCommanderErr = '';
let desiredExitCode = 0;
let stdoutStreamError: Error | undefined;

const program = new Command();

program
    .name('gherkin-pt')
    .description('Gherkin PowerTools CLI — AST Formatter, BDD Anti-pattern Analyzer & SARIF Reporter')
    .version(CLI_VERSION)
    .configureOutput({
        writeOut: (str: string) => {
            pendingCommanderOut += str;
        },
        writeErr: (str: string) => {
            pendingCommanderErr += sanitizeCliText(str, true);
        }
    })
    .exitOverride();

async function writeStdoutLine(text: string): Promise<void> {
    await writeAllToStream(process.stdout, `${text}\n`);
}

async function writeStderrLine(text: string): Promise<void> {
    await writeAllToStreamBestEffort(process.stderr, `${text}\n`);
}

async function warnCliConfigStatus(configService: ConfigurationService, workspaceRoot: string): Promise<void> {
    const status = configService.getLoadStatus(vscode.Uri.file(workspaceRoot));
    if (status.category !== 'ok' && status.category !== 'not_found') {
        await writeStderrLine(`[Warning] Project configuration (${status.category}): ${sanitizeCliText(status.message || status.code || 'using defaults')}`);
    }
}

function sanitizeStepNodeForReport(node: ProjectHealthMetrics['undefinedSteps'][number], workspaceRoot: string) {
    return {
        ...node,
        id: sanitizeCliText(node.id),
        uri: toSafeReportArtifactPath(node.uri, workspaceRoot),
        text: sanitizeCliText(node.text)
    };
}

function sanitizeStepDefNodeForReport(def: ProjectHealthMetrics['stepAnalysis']['unusedSteps'][number]['stepDef'], workspaceRoot: string) {
    return {
        ...def,
        id: sanitizeCliText(def.id),
        uri: toSafeReportArtifactPath(def.uri, workspaceRoot),
        pattern: sanitizeCliText(def.pattern)
    };
}

function sanitizeMetricsForReport(metrics: ProjectHealthMetrics, workspaceRoot: string): ProjectHealthMetrics {
    return {
        ...metrics,
        largestFeatures: metrics.largestFeatures.map(f => ({
            ...f,
            name: sanitizeCliText(f.name),
            uri: toSafeReportArtifactPath(f.uri, workspaceRoot)
        })),
        largestScenarios: metrics.largestScenarios.map(s => ({
            ...s,
            name: sanitizeCliText(s.name),
            uri: toSafeReportArtifactPath(s.uri, workspaceRoot)
        })),
        undefinedSteps: metrics.undefinedSteps.map(u => sanitizeStepNodeForReport(u, workspaceRoot)),
        tagFrequencies: metrics.tagFrequencies.map(t => ({
            ...t,
            name: sanitizeCliText(t.name),
            files: t.files.map(f => toSafeReportArtifactPath(f, workspaceRoot))
        })),
        parseErrors: metrics.parseErrors.map(p => ({
            ...p,
            uri: toSafeReportArtifactPath(p.uri, workspaceRoot),
            errors: Array.isArray(p.errors)
                ? p.errors.map(e => (typeof e === 'string' ? sanitizeCliText(e) : e && typeof e === 'object' && typeof e.message === 'string' ? { ...e, message: sanitizeCliText(e.message) } : e))
                : p.errors
        })),
        stepAnalysis: {
            ...metrics.stepAnalysis,
            unusedSteps: metrics.stepAnalysis.unusedSteps.map(u => ({
                ...u,
                stepDef: sanitizeStepDefNodeForReport(u.stepDef, workspaceRoot)
            })),
            duplicatedSteps: metrics.stepAnalysis.duplicatedSteps.map(d => ({
                ...d,
                pattern: sanitizeCliText(d.pattern),
                stepDefs: d.stepDefs.map(def => sanitizeStepDefNodeForReport(def, workspaceRoot))
            })),
            ambiguousSteps: metrics.stepAnalysis.ambiguousSteps.map(a => ({
                ...a,
                step: sanitizeStepNodeForReport(a.step, workspaceRoot),
                matchingDefs: a.matchingDefs.map(def => sanitizeStepDefNodeForReport(def, workspaceRoot))
            }))
        },
        ...(metrics.frameworkSummary
            ? {
                  frameworkSummary: {
                      ...metrics.frameworkSummary,
                      uncertainties: metrics.frameworkSummary.uncertainties.map(u => ({
                          ...u,
                          uri: toSafeReportArtifactPath(u.uri, workspaceRoot),
                          message: sanitizeCliText(u.message)
                      }))
                  }
              }
            : {})
    };
}

async function initializeEngines(silent: boolean = false) {
    if (!silent) {
        await writeStderrLine('[Info] Initializing Workspace Engine...');
    }
    const diagCollection = vscode.languages.createDiagnosticCollection('gherkin-pt');
    const configLoader = new NodeConfigurationLoader();
    const configService = new ConfigurationService(diagCollection, configLoader);
    await configService.initialize();
    await warnCliConfigStatus(configService, process.cwd());

    discoveryService.configService = configService;
    featureDiscoveryService.configService = configService;

    const symbolCache = new SymbolCache();
    const tagCache = new FeatureCache();
    const graph = new WorkspaceGraph(symbolCache);
    // Pure static, zero-execution pytest-bdd ownership/binding/visibility analyzer
    const pytestBddEditor = createStaticPytestBddRoutingProvider({
        workspaceRootFsPath: process.cwd(),
        getConfiguredFramework: fsPath => configService.getEffectivePytestConfig(vscode.Uri.file(fsPath)).configuredFramework
    });

    await graph.initialize();
    return { graph, symbolCache, tagCache, configService, pytestBddEditor };
}

async function handleCliError(prefix: string, err: unknown): Promise<void> {
    await writeStderrLine(formatCliError(prefix, err));
    desiredExitCode = err instanceof CliValidationError ? err.exitCode : 1;
}

program.command('analyze')
    .alias('health')
    .description('Analyze the workspace and report actionable BDD anti-patterns')
    .option('--json', 'Shortcut for --format json')
    .option('-f, --format <format>', 'Output format: text, json, sarif, markdown')
    .option('--fail-on <severity>', 'Minimum severity that causes exit code 1: error, warning, info, hint, none', 'error')
    .option('-o, --output <file>', 'Write report safely to a file inside the workspace (atomic write)')
    .option('--force', 'Allow overwriting an existing --output file (never overwrites symlinks or directories)')
    .option('--no-suppressions', 'Ignore .gherkin-pt-suppressions.json and report all findings')
    .action(async (options) => {
        try {
            const workspaceRoot = process.cwd();
            const format = validateAnalyzeFormat(options.format, Boolean(options.json));
            const failOn = validateFailOnLevel(options.failOn);
            const outputPath = options.output !== undefined
                ? validateOutputFilePath(options.output, workspaceRoot, { force: Boolean(options.force) })
                : undefined;

            const silent = format === 'json' || format === 'sarif' || Boolean(outputPath);

            const { graph, symbolCache, configService, pytestBddEditor } = await initializeEngines(silent);
            const config = configService.getConfiguration(vscode.Uri.file(workspaceRoot));

            const metrics = await calculateHealthMetrics(graph, symbolCache, { pytestBddEditor });
            const engine = new AntiPatternEngine();
            let antiPatterns = engine.generateAntiPatterns(graph, metrics, { rules: config.rules });

            if (options.suppressions !== false) {
                const suppressionEngine = new SuppressionEngine(workspaceRoot);
                antiPatterns = applySuppressionsToAntiPatterns(antiPatterns, suppressionEngine);
            }

            const shouldFail = shouldFailForSeverity(antiPatterns, failOn);
            const safeAntiPatterns = sanitizeAntiPatternsForReport(antiPatterns, workspaceRoot);

            let renderedOutput: string;
            if (format === 'json') {
                renderedOutput = JSON.stringify(safeAntiPatterns, null, 2);
            } else if (format === 'sarif') {
                const sarif = formatAntiPatternsAsSarif(antiPatterns, CLI_VERSION, workspaceRoot);
                renderedOutput = JSON.stringify(sarif, null, 2);
            } else if (format === 'markdown') {
                renderedOutput = formatAntiPatternsAsMarkdown(antiPatterns, metrics, workspaceRoot);
            } else {
                const lines: string[] = [];
                lines.push(`\nFound ${safeAntiPatterns.length} anti-pattern(s):\n`);
                safeAntiPatterns.forEach(r => {
                    lines.push(`[${r.severity.toUpperCase()}] ${r.title} (${r.category})`);
                    lines.push(`  Rule: ${r.id}`);
                    lines.push(`  What: ${r.explanation}`);
                    lines.push(`  Why:  ${r.rationale}`);
                    lines.push(`  Fix:  ${r.suggestedFix}`);
                    if (r.affectedItems && r.affectedItems.length > 0) {
                        lines.push(`  Where:`);
                        r.affectedItems.forEach(i => lines.push(`   - ${i.label} (${i.uri}:${toPositiveSarifLine(i.line)})`));
                    } else if (r.affectedFiles && r.affectedFiles.length > 0) {
                        lines.push(`  Where:`);
                        r.affectedFiles.forEach(f => lines.push(`   - ${f}`));
                    }
                    lines.push('');
                });
                renderedOutput = lines.join('\n');
            }

            if (outputPath) {
                writeFileAtomically(outputPath, `${renderedOutput}\n`);
            } else {
                await writeStdoutLine(renderedOutput);
            }
            desiredExitCode = shouldFail ? 1 : 0;
        } catch (e: unknown) {
            await handleCliError('Analysis failed', e);
        }
    });

program.command('stats')
    .alias('report')
    .description('Calculate workspace statistics and project health metrics')
    .option('--json', 'Output results in JSON format')
    .option('-o, --output <file>', 'Write report safely to a file inside the workspace (atomic write)')
    .option('--force', 'Allow overwriting an existing --output file (never overwrites symlinks or directories)')
    .action(async (options) => {
        try {
            const workspaceRoot = process.cwd();
            const outputPath = options.output !== undefined
                ? validateOutputFilePath(options.output, workspaceRoot, { force: Boolean(options.force) })
                : undefined;

            const { graph, symbolCache, pytestBddEditor } = await initializeEngines(Boolean(options.json) || Boolean(outputPath));
            const rawMetrics = await calculateHealthMetrics(graph, symbolCache, { pytestBddEditor });
            const metrics = sanitizeMetricsForReport(rawMetrics, workspaceRoot);

            let renderedOutput: string;
            if (options.json) {
                renderedOutput = JSON.stringify(metrics, null, 2);
            } else {
                const fwLines: string[] = [];
                if (metrics.frameworkSummary) {
                    const fwLabel =
                        metrics.frameworkSummary.frameworksDetected.length > 0
                            ? metrics.frameworkSummary.frameworksDetected.join(', ')
                            : 'none';
                    fwLines.push(`Frameworks:     ${fwLabel}`);
                    fwLines.push(
                        `Completeness:   ${metrics.frameworkSummary.staticCompleteness}` +
                            (metrics.frameworkSummary.uncertainties.length > 0
                                ? ` (${metrics.frameworkSummary.uncertainties.length} uncertainty notice(s))`
                                : '')
                    );
                }
                renderedOutput = [
                    '\n--- Gherkin Project Stats ---',
                    `Files:          ${metrics.totalFiles}`,
                    `Features:       ${metrics.totalFeatures}`,
                    `Scenarios:      ${metrics.totalScenarios}`,
                    `Steps:          ${metrics.totalSteps}`,
                    `Tags:           ${metrics.totalTags}`,
                    `Avg Scenario:   ${metrics.averageScenarioLength.toFixed(1)} steps`,
                    ...fwLines,
                    '',
                    '--- Health Scores ---',
                    `Overall Health: ${metrics.scores.health}/100`,
                    `Maintainability:${metrics.scores.maintainability}/100`,
                    `Complexity:     ${metrics.scores.complexity}/100`
                ].join('\n');
            }

            if (outputPath) {
                writeFileAtomically(outputPath, `${renderedOutput}\n`);
            } else {
                await writeStdoutLine(renderedOutput);
            }
            desiredExitCode = 0;
        } catch (e: unknown) {
            await handleCliError('Stats generation failed', e);
        }
    });

program.command('format')
    .description('Format feature files')
    .argument('[files...]', 'Specific files to format. If empty, formats all features in workspace.')
    .option('--check', 'Only check if files are formatted, do not write changes (returns exit code 1 if any file needs formatting or cannot be verified)')
    .action(async (files: string[], options) => {
        try {
            const workspaceRoot = process.cwd();
            const checkOnly = Boolean(options.check);

            // Validate ALL explicit file paths before initializing engines or modifying any file
            let targetFiles: vscode.Uri[] = [];
            if (files.length > 0) {
                const validatedPaths = files.map(f => validateFormatTargetPath(f, workspaceRoot, checkOnly));
                targetFiles = Array.from(new Set(validatedPaths)).map(p => vscode.Uri.file(p));
            }

            const diagCollection = vscode.languages.createDiagnosticCollection('gherkin-pt');
            const configLoader = new NodeConfigurationLoader();
            const configService = new ConfigurationService(diagCollection, configLoader);
            await configService.initialize();
            await warnCliConfigStatus(configService, workspaceRoot);
            const formatter = new GherkinFormattingEditProvider(configService);

            if (files.length === 0) {
                await writeStdoutLine('[Info] Searching for feature files...');
                featureDiscoveryService.configService = configService;
                const discovered = await featureDiscoveryService.getFeatureFiles();
                targetFiles = discovered.filter(uri => {
                    try {
                        const stat = fs.lstatSync(uri.fsPath);
                        return stat.isFile() && !stat.isSymbolicLink();
                    } catch {
                        return false;
                    }
                });
            }

            await writeStdoutLine(`[Info] Formatting ${targetFiles.length} file(s)...`);

            let verifiedCount = 0;
            let unformattedCount = 0;
            let formattedCount = 0;
            let skippedCount = 0;
            let failedCount = 0;
            const tokenSource = new vscode.CancellationTokenSource();

            for (const uri of targetFiles) {
                const relPath = toSafeReportArtifactPath(uri.fsPath, workspaceRoot);
                const doc = await vscode.workspace.openTextDocument(uri);
                const result = await formatter.formatDocumentWithResult(doc as any, {} as any, tokenSource.token);

                switch (result.status) {
                    case 'unchanged':
                        verifiedCount++;
                        break;
                    case 'changed':
                        if (checkOnly) {
                            await writeStdoutLine(`[Check] ${relPath} needs formatting.`);
                            unformattedCount++;
                        } else if (result.edits.length > 0) {
                            const newText = result.edits[0].newText;
                            let preservedMode = 0o644;
                            try {
                                const existingStat = fs.lstatSync(uri.fsPath);
                                if (typeof existingStat.mode === 'number' && (existingStat.mode & 0o777) !== 0) {
                                    preservedMode = existingStat.mode & 0o777;
                                }
                            } catch {
                                preservedMode = 0o644;
                            }
                            writeFileAtomically(uri.fsPath, newText, fs, preservedMode);
                            await writeStdoutLine(`[Formatted] ${relPath}`);
                            formattedCount++;
                        }
                        break;
                    case 'disabled':
                        skippedCount++;
                        await writeStderrLine(`[Skipped] ${relPath}: ${sanitizeCliText(result.reason || 'Formatter is disabled by configuration.')}`);
                        break;
                    case 'parse_error':
                    case 'semantic_rejected':
                    case 'cancelled': {
                        failedCount++;
                        const fallbackReason =
                            result.status === 'parse_error'
                                ? 'Failed to parse Gherkin syntax.'
                                : result.status === 'semantic_rejected'
                                    ? 'Semantic verification rejected formatting changes.'
                                    : 'Formatting was cancelled.';
                        await writeStderrLine(`[Error] ${relPath}: ${sanitizeCliText(result.reason || fallbackReason)}`);
                        break;
                    }
                }
            }

            if (checkOnly) {
                if (unformattedCount > 0 || failedCount > 0) {
                    await writeStderrLine(
                        `\n[Error] Format check failed: ${verifiedCount} verified, ${unformattedCount} unformatted, ${skippedCount} skipped, ${failedCount} failed.`
                    );
                    desiredExitCode = 1;
                } else if (skippedCount > 0) {
                    await writeStderrLine(
                        `\n[Warning] Format check completed with skipped files: ${verifiedCount} verified, 0 unformatted, ${skippedCount} skipped, 0 failed (skipped files were not verified).`
                    );
                    desiredExitCode = 0;
                } else {
                    await writeStdoutLine(
                        `\n[Ok] All files are properly formatted. (${verifiedCount} verified, 0 skipped, 0 failed)`
                    );
                    desiredExitCode = 0;
                }
            } else if (failedCount > 0) {
                await writeStderrLine(
                    `\n[Error] Formatting finished with errors: ${formattedCount} formatted, ${verifiedCount} unchanged, ${skippedCount} skipped, ${failedCount} failed.`
                );
                desiredExitCode = 1;
            } else if (skippedCount > 0) {
                await writeStderrLine(
                    `\n[Warning] Formatting completed with skipped files: ${formattedCount} formatted, ${verifiedCount} unchanged, ${skippedCount} skipped, 0 failed.`
                );
                desiredExitCode = 0;
            } else {
                await writeStdoutLine(
                    `\n[Ok] Formatting complete. (${formattedCount} formatted, ${verifiedCount} unchanged, 0 skipped, 0 failed)`
                );
                desiredExitCode = 0;
            }
        } catch (e: unknown) {
            await handleCliError('Format failed', e);
        }
    });

async function flushCommanderOutput(): Promise<void> {
    const outText = pendingCommanderOut;
    const errText = pendingCommanderErr;
    pendingCommanderOut = '';
    pendingCommanderErr = '';
    if (errText) {
        await writeAllToStreamBestEffort(process.stderr, errText);
    }
    if (outText) {
        await writeAllToStream(process.stdout, outText);
    }
}

async function main(): Promise<void> {
    const onStdoutError = (err: Error) => {
        if (!stdoutStreamError) {
            stdoutStreamError = err;
        }
    };
    const onStderrError = () => {
        // Ignore broken stderr pipe so primary exit status is preserved
    };
    process.stdout.on('error', onStdoutError);
    process.stderr.on('error', onStderrError);

    try {
        await program.parseAsync(process.argv);
        await flushCommanderOutput();
    } catch (err: unknown) {
        const cmdErr = err as { code?: string; exitCode?: number };
        if (
            cmdErr?.exitCode === 0 ||
            cmdErr?.code === 'commander.helpDisplayed' ||
            cmdErr?.code === 'commander.version'
        ) {
            try {
                await flushCommanderOutput();
                desiredExitCode = 0;
            } catch (flushErr: unknown) {
                await handleCliError('CLI output failed', flushErr);
            }
        } else if (typeof cmdErr?.code === 'string' && cmdErr.code.startsWith('commander.')) {
            if (pendingCommanderErr) {
                await writeAllToStreamBestEffort(process.stderr, pendingCommanderErr);
                pendingCommanderErr = '';
            }
            desiredExitCode = 2;
        } else {
            await handleCliError('CLI execution failed', err);
        }
    } finally {
        if (stdoutStreamError && desiredExitCode === 0) {
            await writeStderrLine(formatCliError('Output stream failed', stdoutStreamError));
            desiredExitCode = 1;
        }
        process.exitCode = desiredExitCode;
    }
}

void main();
