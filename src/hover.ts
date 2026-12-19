import * as vscode from 'vscode';
import {
    SymbolCache,
    FeatureCache,
    StepDefinition,
    findScenarioForLine,
    resolveOutlineStepWithMatcher
} from './cache';
import { dialectService } from './dialect';
import { SourceLocationPresenter } from './utils/sourceLocationPresenter';
import { EnvironmentIndexService } from './environmentIndex';
import { astRepository } from './ast';

/**
 * Given a parsed Gherkin AST document and a 0-based line number inside a Scenario Outline's
 * `Examples` data row, returns a rendered Gherkin preview with `<placeholder>` values interpolated.
 */
export function buildScenarioOutlineRowPreview(docAST: any, zeroBasedLine: number): { title: string; rendered: string } | null {
    if (!docAST?.feature?.children) return null;
    const targetOneBasedLine = zeroBasedLine + 1;

    const scenarios: any[] = [];
    for (const child of docAST.feature.children) {
        if (child.scenario) scenarios.push(child.scenario);
        if (child.rule?.children) {
            for (const rc of child.rule.children) {
                if (rc.scenario) scenarios.push(rc.scenario);
            }
        }
    }

    for (const scenario of scenarios) {
        if (!scenario.examples || scenario.examples.length === 0) continue;
        for (const ex of scenario.examples) {
            const headers: string[] = (ex.tableHeader?.cells || []).map((c: any) => c.value);
            const rows: any[] = ex.tableBody || [];
            for (let rIdx = 0; rIdx < rows.length; rIdx++) {
                const row = rows[rIdx];
                if (row.location?.line === targetOneBasedLine) {
                    const values: string[] = (row.cells || []).map((c: any) => c.value);
                    const substitutions = new Map<string, string>();
                    for (let c = 0; c < headers.length; c++) {
                        substitutions.set(headers[c], values[c] ?? '');
                    }

                    const replacePlaceholders = (text: string): string => {
                        return text.replace(/<([^<>]+)>/g, (full, key: string) =>
                            substitutions.has(key) ? substitutions.get(key)! : full
                        );
                    };

                    const renderedName = replacePlaceholders(scenario.name || 'Unnamed Scenario');
                    const lines: string[] = [`Scenario: ${renderedName}`];
                    for (const step of scenario.steps || []) {
                        const kw = step.keyword || '';
                        const txt = replacePlaceholders(step.text || '');
                        lines.push(`    ${kw}${txt}`);
                    }
                    return {
                        title: `Scenario Outline Preview — Row ${rIdx + 1}`,
                        rendered: lines.join('\n')
                    };
                }
            }
        }
    }

    return null;
}

export class GherkinHoverProvider implements vscode.HoverProvider {
    private symbolCache: SymbolCache;
    private featureCache: FeatureCache;
    private environmentIndex?: EnvironmentIndexService;

    constructor(symbolCache: SymbolCache, featureCache: FeatureCache, environmentIndex?: EnvironmentIndexService) {
        this.symbolCache = symbolCache;
        this.featureCache = featureCache;
        this.environmentIndex = environmentIndex;
    }

    public async provideHover(
        document: vscode.TextDocument,
        position: vscode.Position,
        _token: vscode.CancellationToken
    ): Promise<vscode.Hover | undefined> {

        // First, check if the user is hovering over a tag
        const tagRange = document.getWordRangeAtPosition(position, /@[^\s@]+/);
        if (tagRange) {
            const tagName = document.getText(tagRange);
            const blastRadius = await this.featureCache.getTagBlastRadius(tagName);
            
            const hoverContent = new vscode.MarkdownString();
            hoverContent.appendMarkdown(`🏷️ **${tagName}**\n\nApplies to **${blastRadius}** scenarios across the workspace.`);
            
            if (await this.featureCache.hasStaleOrPartialFilesForTag(tagName)) {
                hoverContent.appendMarkdown(`\n\n> ⚠️ **Warning:** Some files containing this tag have unsaved syntax errors or are currently unreachable. The scenario count might be inaccurate.`);
            }

            if (this.environmentIndex) {
                const envSymbols = await this.environmentIndex.getSymbolsForTag(tagName);
                if (envSymbols.length > 0) {
                    hoverContent.supportThemeIcons = true;
                    hoverContent.appendMarkdown(`\n\n---\n\n**Behave Hooks & Fixtures (\`environment.py\`)**\n\n`);
                    for (const sym of envSymbols) {
                        const link = SourceLocationPresenter.formatMarkdownLink(sym.uri, sym.line + 1);
                        const badge = sym.kind === 'fixture' ? '$(plug) `@fixture`' : '$(zap) hook';
                        hoverContent.appendMarkdown(`- ${badge} **\`${sym.name}\`** — ${link}\n`);
                        if (sym.documentation) {
                            hoverContent.appendMarkdown(`  > ${sym.documentation.split('\n')[0]}\n`);
                        }
                    }
                }
            }

            return new vscode.Hover(hoverContent);
        }

        // Next, check if hovering over a Scenario Outline Examples data table row
        const lineText = document.lineAt(position.line).text;
        if (lineText.trim().startsWith('|')) {
            try {
                const { document: docAST } = await astRepository.getAST(document);
                const preview = buildScenarioOutlineRowPreview(docAST, position.line);
                if (preview) {
                    const md = new vscode.MarkdownString();
                    md.appendMarkdown(`**${preview.title}**\n\n`);
                    md.appendCodeblock(preview.rendered, 'gherkin');
                    return new vscode.Hover(md);
                }
            } catch {
                // Fall through if AST cannot be parsed
            }
        }

        // Otherwise, check if hovering over a step
        const dialect = dialectService.getDialect(document);
        const match = lineText.match(dialectService.getStepRegex(dialect));

        if (!match) {
            return undefined;
        }


        if (_token.isCancellationRequested) {
            return undefined;
        }

        const stepText = match[2].trim();
        const semanticType = dialectService.resolveDocumentLineSemanticType(document, position.line);
        const scenario = stepText.includes('<') ? await findScenarioForLine(document, position.line) : undefined;
        if (_token.isCancellationRequested) {
            return undefined;
        }

        const resolution = await resolveOutlineStepWithMatcher(
            stepText,
            semanticType,
            (rendered, sem) => this.symbolCache.getStepDefinitions(rendered, sem),
            scenario
        );
        const stepDefs: StepDefinition[] = [...resolution.uniqueDefinitions];

        const hasOutlineSummary =
            resolution.rowOutcomes.length > 0 &&
            (resolution.unresolvedRowCount > 0 ||
                resolution.ambiguousRowCount > 0 ||
                resolution.missingPlaceholderRowCount > 0 ||
                resolution.expansion.isIncomplete ||
                stepDefs.length > 1);

        const unsupportedInScope =
            stepDefs.length === 0 && typeof this.symbolCache.getUnsupportedStepDefinitions === 'function'
                ? await this.symbolCache.getUnsupportedStepDefinitions(semanticType)
                : [];

        if (_token.isCancellationRequested || (stepDefs.length === 0 && !hasOutlineSummary && unsupportedInScope.length === 0)) {
            return undefined; // No underlying implementation found
        }

        // Construct Hover Markdown
        const hoverContent = new vscode.MarkdownString();
        hoverContent.supportThemeIcons = true;

        if (stepDefs.length === 0 && !hasOutlineSummary && unsupportedInScope.length > 0) {
            hoverContent.appendMarkdown(
                `ℹ️ **Step Match Uncertain (Unsupported Matcher):** No statically evaluable definition matched \`${stepText}\`, and **${unsupportedInScope.length}** definition(s) in scope cannot be statically evaluated:\n\n`
            );
            for (const uDef of unsupportedInScope.slice(0, 5)) {
                const uLine = uDef.decoratorRange ? uDef.decoratorRange.start.line + 1 : 1;
                const uLink = SourceLocationPresenter.formatMarkdownLink(uDef.uri, uLine);
                const matcherLabel = uDef.matcherType === 'custom'
                    ? `custom:${uDef.customMatcherName || 'unknown'}`
                    : uDef.matcherType;
                hoverContent.appendMarkdown(
                    `- \`@${uDef.type}\` (\`${matcherLabel}\`) — ${uLink}: ${uDef.compilationError || 'Unsupported pattern'}\n`
                );
            }
            if (unsupportedInScope.length > 5) {
                hoverContent.appendMarkdown(`- _...and ${unsupportedInScope.length - 5} more_\n`);
            }
            return new vscode.Hover(hoverContent);
        }

        if (hasOutlineSummary) {
            const evaluated = resolution.expansion.evaluatedRowCount;
            const summaryParts: string[] = [];
            if (resolution.resolvedRowCount > 0) {
                summaryParts.push(`${resolution.resolvedRowCount}/${evaluated} rows resolved`);
            }
            if (resolution.unresolvedRowCount > 0) {
                const sample = resolution.rowOutcomes.find(o => o.status === 'unresolved');
                const sampleHint = sample ? ` (e.g. "${sample.renderedText}")` : '';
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

            const line = stepDef.decoratorRange ? stepDef.decoratorRange.start.line + 1 : 1;
            const displayLink = SourceLocationPresenter.formatMarkdownLink(stepDef.uri, line);
            
            let icon = 'symbol-function';
            if (stepDef.type === 'given') icon = 'symbol-event';
            else if (stepDef.type === 'when') icon = 'symbol-method';
            else if (stepDef.type === 'then') icon = 'symbol-constant';

            hoverContent.appendMarkdown(`$(${icon}) **${stepDef.functionName || 'step_impl'}** &nbsp;•&nbsp; $(file) ${displayLink} &nbsp;•&nbsp; $(gear) \`${stepDef.matcherType}\`\n\n`);
            
            if (!stepDef.evaluable) {
                hoverContent.appendMarkdown(`> ⚠️ **Unsupported Matcher:** ${stepDef.compilationError || 'Dynamic expression is not supported'}\n\n`);
            } else if (stepDef.opaqueCustomTypes && stepDef.opaqueCustomTypes.length > 0) {
                const typeNames = stepDef.opaqueCustomTypes.map(t => `\`${t}\``).join(', ');
                hoverContent.appendMarkdown(`> ℹ️ **Unverified Custom Type(s):** ${typeNames} has no static regex pattern and was matched permissively.\n\n`);
            }
            
            if (stepDef.rawPattern) {
                const quote = stepDef.rawPattern.includes('\n') ? '"""' : "'";
                hoverContent.appendCodeblock(`@${stepDef.type}(${quote}${stepDef.rawPattern}${quote})\ndef ${stepDef.functionName || 'step_impl'}(context, ...):`, 'python');
            }

            // Add the docstring safely
            if (stepDef.documentation) {
                hoverContent.appendMarkdown(`\n\n`);
                hoverContent.appendCodeblock(stepDef.documentation, 'text');
            }
        }

        return new vscode.Hover(hoverContent);
    }
}
