import * as vscode from 'vscode';
import type { Background, Rule, Scenario, Step } from '@cucumber/messages';
import { astRepository } from './ast';

/**
 * Provides AST-backed semantic folding ranges for Gherkin `.feature` files:
 * Feature, Rule, Background, Scenario / Scenario Outline, Examples, Data Tables,
 * DocStrings (even with blank lines), and multi-line `#` comment blocks across
 * all 70+ Gherkin dialects.
 */
export class GherkinFoldingRangeProvider implements vscode.FoldingRangeProvider {
    public async provideFoldingRanges(
        document: vscode.TextDocument,
        _context: vscode.FoldingContext,
        token: vscode.CancellationToken
    ): Promise<vscode.FoldingRange[]> {
        if (token.isCancellationRequested || document.lineCount < 2) {
            return [];
        }

        const ranges: vscode.FoldingRange[] = [];
        const seen = new Set<string>();
        const addRange = (start: number, end: number, kind?: vscode.FoldingRangeKind) => {
            const clampedStart = Math.max(0, start);
            const clampedEnd = Math.min(document.lineCount - 1, end);
            if (clampedEnd <= clampedStart) {
                return;
            }
            const key = `${clampedStart}:${clampedEnd}`;
            if (seen.has(key)) {
                return;
            }
            seen.add(key);
            ranges.push(new vscode.FoldingRange(clampedStart, clampedEnd, kind));
        };

        // 1. Consecutive `#` comment blocks (works even when the AST has temporary syntax errors)
        let commentStart = -1;
        let commentEnd = -1;
        for (let i = 0; i < document.lineCount; i++) {
            const trimmed = document.lineAt(i).text.trim();
            if (trimmed.startsWith('#')) {
                if (commentStart === -1) {
                    commentStart = i;
                }
                commentEnd = i;
            } else {
                if (commentStart !== -1 && commentEnd > commentStart) {
                    addRange(commentStart, commentEnd, vscode.FoldingRangeKind.Comment);
                }
                commentStart = -1;
                commentEnd = -1;
            }
        }
        if (commentStart !== -1 && commentEnd > commentStart) {
            addRange(commentStart, commentEnd, vscode.FoldingRangeKind.Comment);
        }

        if (token.isCancellationRequested) {
            return ranges;
        }

        // 2. Semantic Gherkin AST regions
        const { document: gherkinDoc } = await astRepository.getAST(document);
        if (!gherkinDoc?.feature || token.isCancellationRequested) {
            return ranges;
        }

        const feature = gherkinDoc.feature;
        const featureStart = feature.location.line - 1;
        const lastNonBlank = this.findLastNonEmptyLine(document, document.lineCount - 1);
        addRange(featureStart, lastNonBlank, vscode.FoldingRangeKind.Region);

        const featureChildren = feature.children || [];
        for (let idx = 0; idx < featureChildren.length; idx++) {
            const child = featureChildren[idx];
            if (child.background) {
                this.collectBackgroundOrScenarioRanges(document, child.background, addRange);
            } else if (child.scenario) {
                this.collectScenarioRanges(document, child.scenario, addRange);
            } else if (child.rule) {
                this.collectRuleRanges(document, child.rule, addRange);
            }
        }

        return ranges;
    }

    private collectRuleRanges(
        document: vscode.TextDocument,
        rule: Rule,
        addRange: (start: number, end: number, kind?: vscode.FoldingRangeKind) => void
    ): void {
        const ruleStart = rule.location.line - 1;
        let ruleEnd = ruleStart;

        for (const ruleChild of rule.children || []) {
            if (ruleChild.background) {
                const end = this.collectBackgroundOrScenarioRanges(document, ruleChild.background, addRange);
                ruleEnd = Math.max(ruleEnd, end);
            } else if (ruleChild.scenario) {
                const end = this.collectScenarioRanges(document, ruleChild.scenario, addRange);
                ruleEnd = Math.max(ruleEnd, end);
            }
        }

        addRange(ruleStart, ruleEnd, vscode.FoldingRangeKind.Region);
    }

    private collectBackgroundOrScenarioRanges(
        document: vscode.TextDocument,
        block: Background | Scenario,
        addRange: (start: number, end: number, kind?: vscode.FoldingRangeKind) => void
    ): number {
        const start = block.location.line - 1;
        let end = start;
        for (const step of block.steps || []) {
            end = Math.max(end, this.collectStepRanges(document, step, addRange));
        }
        addRange(start, end, vscode.FoldingRangeKind.Region);
        return end;
    }

    private collectScenarioRanges(
        document: vscode.TextDocument,
        scenario: Scenario,
        addRange: (start: number, end: number, kind?: vscode.FoldingRangeKind) => void
    ): number {
        const start = scenario.location.line - 1;
        let end = start;

        for (const step of scenario.steps || []) {
            end = Math.max(end, this.collectStepRanges(document, step, addRange));
        }

        for (const ex of scenario.examples || []) {
            const exStart = ex.location.line - 1;
            let exEnd = exStart;
            if (ex.tableHeader) {
                exEnd = Math.max(exEnd, ex.tableHeader.location.line - 1);
            }
            if (ex.tableBody && ex.tableBody.length > 0) {
                exEnd = Math.max(exEnd, ex.tableBody[ex.tableBody.length - 1].location.line - 1);
            }
            addRange(exStart, exEnd, vscode.FoldingRangeKind.Region);
            end = Math.max(end, exEnd);
        }

        addRange(start, end, vscode.FoldingRangeKind.Region);
        return end;
    }

    private collectStepRanges(
        document: vscode.TextDocument,
        step: Step,
        addRange: (start: number, end: number, kind?: vscode.FoldingRangeKind) => void
    ): number {
        let end = step.location.line - 1;

        if (step.dataTable && step.dataTable.rows.length > 0) {
            const firstRow = step.dataTable.rows[0].location.line - 1;
            const lastRow = step.dataTable.rows[step.dataTable.rows.length - 1].location.line - 1;
            addRange(firstRow, lastRow, vscode.FoldingRangeKind.Region);
            end = Math.max(end, lastRow);
        }

        if (step.docString) {
            const docStart = step.docString.location.line - 1;
            const delimiter = step.docString.delimiter || '"""';
            const docEnd = this.findClosingDelimiterLine(document, docStart, delimiter);
            addRange(docStart, docEnd, vscode.FoldingRangeKind.Region);
            end = Math.max(end, docEnd);
        }

        return end;
    }

    private findClosingDelimiterLine(document: vscode.TextDocument, openLine: number, delimiter: string): number {
        for (let i = openLine + 1; i < document.lineCount; i++) {
            if (document.lineAt(i).text.trim().startsWith(delimiter)) {
                return i;
            }
        }
        return openLine;
    }

    private findLastNonEmptyLine(document: vscode.TextDocument, fromLine: number): number {
        for (let i = Math.min(fromLine, document.lineCount - 1); i >= 0; i--) {
            if (document.lineAt(i).text.trim().length > 0) {
                return i;
            }
        }
        return 0;
    }
}
