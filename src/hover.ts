import * as vscode from 'vscode';
import {
    SymbolCache,
    FeatureCache,
    StepDefinition,
    compareStepDefinitions
} from './cache';
import { SourceLocationPresenter } from './utils/sourceLocationPresenter';
import { EnvironmentIndexService, EnvironmentSymbol } from './environmentIndex';
import { astRepository } from './ast';
import {
    BackgroundInterpolationMode,
    EffectiveOutlineRowExpansion,
    OutlinePreviewFramework,
    OutlineRowExpansionOptions,
    expandOutlineRowEffectiveSteps
} from './scenarioExpansion';
import { describeUnsupportedMatcher } from './unsupportedMatcherDiagnostics';
import { ResourceIdentity } from './utils/resourceIdentity';
import { isLineInsideDocString, isPythonResourceUri } from './utils/sourceNavigation';
import {
    resolveFeatureStepAtPosition,
    formatDecoratorPreview
} from './utils/providerStepResolution';
import { PytestBddEditorIntelligenceService } from './frameworks/pytestBddEditorService';
import {
    buildSafeFencedCodeBlock,
    buildSafeInlineCodeSpan,
    createUntrustedMarkdownString,
    escapeMarkdownText
} from './webview/security';

export interface ScenarioOutlineRowPreviewResult {
    readonly title: string;
    readonly rendered: string;
    readonly framework: OutlinePreviewFramework;
    readonly backgroundInterpolationMode: BackgroundInterpolationMode;
    readonly note?: string;
    readonly expansion: EffectiveOutlineRowExpansion;
}

/**
 * Given a parsed Gherkin AST document and a 0-based line number inside a Scenario Outline's
 * `Examples` data row, returns a rendered Gherkin preview with inherited Feature/Rule
 * `Background` steps and authored Scenario steps in exact execution order, respecting the
 * resolved framework's interpolation rules without invoking any Python interpreter.
 */
export function buildScenarioOutlineRowPreview(
    docAST: any,
    zeroBasedLine: number,
    options?: OutlineRowExpansionOptions
): ScenarioOutlineRowPreviewResult | null {
    const expanded = expandOutlineRowEffectiveSteps(docAST, zeroBasedLine, options);
    if (!expanded) {
        return null;
    }

    const bgIsDeclaredOnly =
        expanded.backgroundInterpolationMode === 'uncertain_behave_version' ||
        expanded.backgroundInterpolationMode === 'ambiguous_framework';
    const bgSuffix = bgIsDeclaredOnly ? ' (declared source)' : '';
    const ownSuffix = expanded.framework === 'ambiguous' ? ' (declared source)' : '';

    const lines: string[] = [];
    if (expanded.ruleName) {
        lines.push(`# Rule: ${expanded.ruleName}`);
    }
    lines.push(`Scenario: ${expanded.renderedScenarioName}`);

    if (expanded.featureBackgroundSteps.length > 0) {
        lines.push(`    # Inherited from Feature Background${bgSuffix}`);
        for (const step of expanded.featureBackgroundSteps) {
            lines.push(`    ${step.keyword}${step.text}`);
        }
    }
    if (expanded.ruleBackgroundSteps.length > 0) {
        lines.push(
            `    # Inherited from Rule Background${expanded.ruleName ? ` (${expanded.ruleName})` : ''}${bgSuffix}`
        );
        for (const step of expanded.ruleBackgroundSteps) {
            lines.push(`    ${step.keyword}${step.text}`);
        }
    }
    if (
        expanded.authoredSteps.length > 0 &&
        (expanded.featureBackgroundSteps.length > 0 ||
            expanded.ruleBackgroundSteps.length > 0 ||
            expanded.framework === 'ambiguous')
    ) {
        lines.push(`    # Scenario Steps${ownSuffix}`);
    }
    for (const step of expanded.authoredSteps) {
        lines.push(`    ${step.keyword}${step.text}`);
    }

    const noteParts: string[] = [];
    if (expanded.interpolationWarning) {
        noteParts.push(expanded.interpolationWarning);
    }
    if (expanded.missingPlaceholders.length > 0) {
        noteParts.push(
            `Missing Examples column(s) for placeholder(s): ${expanded.missingPlaceholders.map(p => `<${p}>`).join(', ')}.`
        );
    }

    return {
        title: `Scenario Outline Preview — Row ${expanded.rowIndex + 1}`,
        rendered: lines.join('\n'),
        framework: expanded.framework,
        backgroundInterpolationMode: expanded.backgroundInterpolationMode,
        ...(noteParts.length > 0 ? { note: noteParts.join(' ') } : {}),
        expansion: expanded
    };
}

export class GherkinHoverProvider implements vscode.HoverProvider {
    private symbolCache: SymbolCache;
    private featureCache: FeatureCache;
    private environmentIndex?: EnvironmentIndexService;
    private pytestBddEditor?: PytestBddEditorIntelligenceService;

    constructor(
        symbolCache: SymbolCache,
        featureCache: FeatureCache,
        environmentIndex?: EnvironmentIndexService,
        pytestBddEditor?: PytestBddEditorIntelligenceService
    ) {
        this.symbolCache = symbolCache;
        this.featureCache = featureCache;
        this.environmentIndex = environmentIndex;
        this.pytestBddEditor = pytestBddEditor;
    }

    public async provideHover(
        document: vscode.TextDocument,
        position: vscode.Position,
        token: vscode.CancellationToken
    ): Promise<vscode.Hover | undefined> {
        if (token?.isCancellationRequested) {
            return undefined;
        }

        const isPython = document.languageId === 'python' || isPythonResourceUri(document.uri);
        if (isPython) {
            if (!this.pytestBddEditor) {
                return undefined;
            }
            const routing = await this.pytestBddEditor.resolveRoutingForUri(document.uri, token);
            if (token?.isCancellationRequested || routing.decision !== 'pytest-bdd') {
                return undefined;
            }
            return this.pytestBddEditor.providePythonHover(document, position, routing.snapshot, token);
        }

        if (isLineInsideDocString(document, position.line)) {
            return undefined;
        }

        const routing = this.pytestBddEditor
            ? await this.pytestBddEditor.resolveRoutingForUri(document.uri, token)
            : undefined;
        if (token?.isCancellationRequested) {
            return undefined;
        }

        // First, check if the user is hovering over a tag
        const tagRange = document.getWordRangeAtPosition(position, /@[^\s@]+/);
        if (tagRange) {
            const tagName = document.getText(tagRange);
            let blastRadius = 0;
            let hasStaleOrPartial = false;
            try {
                blastRadius = await this.featureCache.getTagBlastRadius(tagName, document.uri);
                if (token?.isCancellationRequested) {
                    return undefined;
                }
                if (typeof this.featureCache.hasStaleOrPartialFilesForTag === 'function') {
                    hasStaleOrPartial = await this.featureCache.hasStaleOrPartialFilesForTag(tagName, document.uri);
                }
            } catch {
                hasStaleOrPartial = true;
            }
            if (token?.isCancellationRequested) {
                return undefined;
            }
            
            const hoverContent = createUntrustedMarkdownString();
            hoverContent.appendMarkdown(`🏷️ **${buildSafeInlineCodeSpan(tagName)}**\n\nApplies to **${blastRadius}** scenarios across the workspace.`);
            
            if (hasStaleOrPartial) {
                hoverContent.appendMarkdown(`\n\n> ⚠️ **Warning:** Some files containing this tag have unsaved syntax errors or are currently unreachable. The scenario count might be inaccurate.`);
            }

            // Only attach Behave environment.py hooks/fixtures when feature is not pytest-bdd or ambiguous
            if (this.environmentIndex && routing?.decision !== 'pytest-bdd' && routing?.decision !== 'ambiguous') {
                let envSymbols: EnvironmentSymbol[] = [];
                try {
                    envSymbols = await this.environmentIndex.getSymbolsForTag(tagName, document.uri);
                } catch {
                    envSymbols = [];
                }
                if (token?.isCancellationRequested) {
                    return undefined;
                }
                if (envSymbols.length > 0) {
                    const sortedEnv = [...envSymbols].sort((a, b) => {
                        const uriA = ResourceIdentity.getCanonicalUriString(a.uri);
                        const uriB = ResourceIdentity.getCanonicalUriString(b.uri);
                        if (uriA !== uriB) return uriA < uriB ? -1 : 1;
                        if (a.line !== b.line) return a.line - b.line;
                        return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
                    });
                    hoverContent.supportThemeIcons = true;
                    hoverContent.appendMarkdown(`\n\n---\n\n**Behave Hooks & Fixtures (\`environment.py\`)**\n\n`);
                    for (const sym of sortedEnv) {
                        const link = SourceLocationPresenter.formatMarkdownLink(sym.uri, sym.line + 1);
                        const badge = sym.kind === 'fixture' ? '$(plug) `@fixture`' : '$(zap) hook';
                        hoverContent.appendMarkdown(`- ${badge} **${buildSafeInlineCodeSpan(sym.name)}** — ${link}\n`);
                        if (sym.documentation) {
                            hoverContent.appendMarkdown(`\n${buildSafeFencedCodeBlock(sym.documentation.split('\n')[0], 'text')}\n`);
                        }
                    }
                }
            }

            return new vscode.Hover(hoverContent, tagRange);
        }

        // Next, check if hovering over a Scenario Outline Examples data table row
        const lineText = document.lineAt(position.line).text;
        if (lineText.trim().startsWith('|')) {
            try {
                const { document: docAST } = await astRepository.getAST(document);
                if (token?.isCancellationRequested) {
                    return undefined;
                }
                const previewOptions: OutlineRowExpansionOptions =
                    routing?.decision === 'pytest-bdd'
                        ? { framework: 'pytest-bdd' }
                        : routing?.decision === 'ambiguous'
                          ? { framework: 'ambiguous' }
                          : { framework: 'behave' };
                const preview = buildScenarioOutlineRowPreview(docAST, position.line, previewOptions);
                if (preview) {
                    const md = createUntrustedMarkdownString();
                    md.appendMarkdown(`**${escapeMarkdownText(preview.title)}**\n\n`);
                    md.appendCodeblock(preview.rendered, 'gherkin');
                    if (preview.note) {
                        md.appendMarkdown(`\n> ℹ️ ${escapeMarkdownText(preview.note)}\n`);
                    }
                    return new vscode.Hover(md, document.lineAt(position.line).range);
                }
            } catch {
                // Fall through if AST cannot be parsed
            }
        }

        if (routing) {
            if (routing.decision === 'pytest-bdd' && this.pytestBddEditor) {
                return this.pytestBddEditor.provideHover(document, position, routing.snapshot, token);
            }
            if (routing.decision === 'ambiguous') {
                const md = createUntrustedMarkdownString(true);
                md.appendMarkdown(
                    `$(info) **Ambiguous BDD Framework Ownership** (${escapeMarkdownText(routing.candidateFrameworkIds.join(' vs '))}): ${escapeMarkdownText(routing.remediation)}`
                );
                return new vscode.Hover(md, document.lineAt(position.line).range);
            }
        }

        // Otherwise, resolve the Gherkin step using the shared dialect-aware resolver
        const resolved = await resolveFeatureStepAtPosition(document, position, this.symbolCache, token);
        if (!resolved || token?.isCancellationRequested) {
            return undefined;
        }

        const { stepText, semanticType, stepRange, resolution } = resolved;
        const stepDefs: StepDefinition[] = [...resolved.uniqueDefinitions];

        const hasOutlineSummary =
            resolution.rowOutcomes.length > 0 &&
            (resolution.unresolvedRowCount > 0 ||
                resolution.ambiguousRowCount > 0 ||
                resolution.missingPlaceholderRowCount > 0 ||
                resolution.expansion.isIncomplete ||
                stepDefs.length > 1);

        let unsupportedInScope: StepDefinition[] = [];
        if (stepDefs.length === 0 && typeof this.symbolCache.getUnsupportedStepDefinitions === 'function') {
            try {
                unsupportedInScope = [...await this.symbolCache.getUnsupportedStepDefinitions(semanticType, document.uri)]
                    .sort(compareStepDefinitions);
            } catch {
                unsupportedInScope = [];
            }
        }

        if (token?.isCancellationRequested || (stepDefs.length === 0 && !hasOutlineSummary && unsupportedInScope.length === 0)) {
            return undefined; // No underlying implementation found
        }

        // Construct Hover Markdown
        const hoverContent = createUntrustedMarkdownString(true);

        if (stepDefs.length === 0 && !hasOutlineSummary && unsupportedInScope.length > 0) {
            hoverContent.appendMarkdown(
                `ℹ️ **Step Match Uncertain (Unsupported Matcher):** No statically evaluable definition matched ${buildSafeInlineCodeSpan(stepText)}, and **${unsupportedInScope.length}** definition(s) in scope cannot be statically evaluated:\n\n`
            );
            for (const uDef of unsupportedInScope.slice(0, 5)) {
                const uLine = uDef.decoratorRange ? uDef.decoratorRange.start.line + 1 : 1;
                const uLink = SourceLocationPresenter.formatMarkdownLink(uDef.uri, uLine);
                const diagnosis = describeUnsupportedMatcher(uDef);
                const safeExplanation = diagnosis.explanation
                    .replace(/\\/g, '\\\\')
                    .replace(/\[/g, '\\[')
                    .replace(/\]/g, '\\]')
                    .replace(/</g, '&lt;')
                    .replace(/>/g, '&gt;');
                hoverContent.appendMarkdown(
                    `- ${buildSafeInlineCodeSpan(`@${uDef.type}`)} (**${escapeMarkdownText(diagnosis.shortLabel)}**) — ${uLink}: ${safeExplanation}\n`
                );
            }
            if (unsupportedInScope.length > 5) {
                hoverContent.appendMarkdown(`- _...and ${unsupportedInScope.length - 5} more_\n`);
            }
            return new vscode.Hover(hoverContent, stepRange);
        }

        if (hasOutlineSummary) {
            const evaluated = resolution.expansion.evaluatedRowCount;
            const summaryParts: string[] = [];
            if (resolution.resolvedRowCount > 0) {
                summaryParts.push(`${resolution.resolvedRowCount}/${evaluated} rows resolved`);
            }
            if (resolution.unresolvedRowCount > 0) {
                const sample = resolution.rowOutcomes.find(o => o.status === 'unresolved');
                const sampleHint = sample ? ` (e.g. "${escapeMarkdownText(sample.renderedText)}")` : '';
                summaryParts.push(`⚠️ ${resolution.unresolvedRowCount} unresolved${sampleHint}`);
            }
            if (resolution.ambiguousRowCount > 0) {
                summaryParts.push(`⚠️ ${resolution.ambiguousRowCount} ambiguous`);
            }
            if (resolution.missingPlaceholderRowCount > 0) {
                summaryParts.push(`⚠️ ${resolution.missingPlaceholderRowCount} missing placeholder`);
            }
            if (resolution.expansion.isIncomplete) {
                summaryParts.push(
                    `ℹ️ analysis bounded (${evaluated}/${resolution.expansion.totalRowCount} rows evaluated)`
                );
            }
            hoverContent.appendMarkdown(`**Scenario Outline Resolution:** ${summaryParts.join(' · ')}\n\n`);
            if (stepDefs.length > 0) {
                hoverContent.appendMarkdown(`---\n\n`);
            }
        } else if (stepDefs.length > 1) {
            hoverContent.appendMarkdown(
                `> ⚠️ **Ambiguous Step:** Matches **${stepDefs.length}** overlapping definitions (no single deterministic winner).\n\n`
            );
        }
        

        for (let i = 0; i < stepDefs.length; i++) {
            const stepDef = stepDefs[i];
            
            if (i > 0) {
                hoverContent.appendMarkdown(`\n\n---\n\n`);
            }

            const startLine = stepDef.decoratorRange ? stepDef.decoratorRange.start.line + 1 : 1;
            const endLine = stepDef.decoratorRange ? stepDef.decoratorRange.end.line + 1 : startLine;
            const displayLink = SourceLocationPresenter.formatMarkdownLink(stepDef.uri, startLine);
            const spanNote = endLine > startLine ? ` (lines ${startLine}-${endLine})` : '';
            
            let icon = 'symbol-function';
            if (stepDef.type === 'given') icon = 'symbol-event';
            else if (stepDef.type === 'when') icon = 'symbol-method';
            else if (stepDef.type === 'then') icon = 'symbol-constant';

            hoverContent.appendMarkdown(`$(${icon}) **${buildSafeInlineCodeSpan(stepDef.functionName || 'step_impl')}** &nbsp;•&nbsp; $(file) ${displayLink}${spanNote} &nbsp;•&nbsp; $(gear) ${buildSafeInlineCodeSpan(stepDef.matcherType)}\n\n`);
            
            if (!stepDef.evaluable) {
                hoverContent.appendMarkdown(`> ⚠️ **Unsupported Matcher:** ${escapeMarkdownText(stepDef.compilationError || 'Dynamic expression is not supported')}\n\n`);
            } else if (stepDef.opaqueCustomTypes && stepDef.opaqueCustomTypes.length > 0) {
                const typeNames = stepDef.opaqueCustomTypes.map(t => buildSafeInlineCodeSpan(t)).join(', ');
                hoverContent.appendMarkdown(`> ℹ️ **Unverified Custom Type(s):** ${typeNames} has no static regex pattern and was matched permissively.\n\n`);
            }
            
            if (stepDef.rawPattern) {
                hoverContent.appendCodeblock(formatDecoratorPreview(stepDef), 'python');
            }

            // Add the docstring safely
            if (stepDef.documentation) {
                hoverContent.appendMarkdown(`\n\n`);
                hoverContent.appendCodeblock(stepDef.documentation, 'text');
            }
        }

        return new vscode.Hover(hoverContent, stepRange);
    }
}
