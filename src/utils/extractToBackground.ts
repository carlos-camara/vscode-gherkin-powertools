import * as vscode from 'vscode';
import type { Dialect } from '@cucumber/gherkin';
import { dialectService } from '../dialect';

export interface ExtractToBackgroundResult {
    readonly edit: vscode.WorkspaceEdit;
    readonly backgroundKeyword: string;
    readonly extractedStepCount: number;
    readonly scenarioCount: number;
    readonly appendedToExisting: boolean;
    readonly scopeKind: 'feature' | 'rule';
}

type BlockKind = 'feature' | 'rule' | 'background' | 'scenario' | 'scenarioOutline' | 'examples';

interface ParsedStep {
    readonly startLine: number;
    endLine: number;
    readonly indent: string;
    readonly rawKeyword: string;
    readonly trimmedKeyword: string;
    readonly keywordStartCol: number;
    readonly keywordEndCol: number;
    readonly stepText: string;
    readonly semanticType: 'given' | 'when' | 'then' | 'step';
    readonly isAndKeyword: boolean;
    readonly attachmentLines: string[];
    hasOutlinePlaceholder: boolean;
    canonicalKey: string;
}

interface BackgroundBlock {
    readonly headerLine: number;
    readonly indent: string;
    readonly steps: ParsedStep[];
    lastContentLine: number;
}

interface ScenarioBlock {
    readonly kind: 'scenario' | 'scenarioOutline';
    readonly headerLine: number;
    readonly blockStartLine: number;
    readonly indent: string;
    readonly steps: ParsedStep[];
    lastContentLine: number;
}

interface ExtractScope {
    readonly kind: 'feature' | 'rule';
    readonly headerLine: number;
    readonly blockStartLine: number;
    readonly indent: string;
    background?: BackgroundBlock;
    readonly scenarios: ScenarioBlock[];
    hasRules: boolean;
    readonly childRules: ExtractScope[];
}

const OUTLINE_PLACEHOLDER_RE = /<[^<>\s][^<>]*>/;
const DOCSTRING_FENCE_RE = /^(\s*)(`{3,}|"{3,})/;

function getDocStringFence(lineText: string): { readonly char: string; readonly length: number } | undefined {
    const match = lineText.match(DOCSTRING_FENCE_RE);
    if (!match || !match[2]) {
        return undefined;
    }
    return { char: match[2][0], length: match[2].length };
}

function classifyBlockHeader(
    lineText: string,
    dialect: Dialect
): { readonly kind: BlockKind; readonly keyword: string; readonly indent: string } | undefined {
    const entries: Array<{ kind: BlockKind; keyword: string }> = [];
    const addKeywords = (kind: BlockKind, list: readonly string[] | undefined): void => {
        for (const raw of list || []) {
            const kw = raw.trim();
            if (kw.length > 0) {
                entries.push({ kind, keyword: kw });
            }
        }
    };

    addKeywords('scenarioOutline', dialect.scenarioOutline);
    addKeywords('scenario', dialect.scenario);
    addKeywords('background', dialect.background);
    addKeywords('examples', dialect.examples);
    addKeywords('feature', dialect.feature);
    addKeywords('rule', dialect.rule);

    entries.sort((a, b) => b.keyword.length - a.keyword.length);

    const indentMatch = lineText.match(/^(\s*)/);
    const indent = indentMatch ? indentMatch[1] : '';
    const trimmed = lineText.slice(indent.length);
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('@') || trimmed.startsWith('|')) {
        return undefined;
    }

    for (const entry of entries) {
        if (!trimmed.startsWith(entry.keyword)) {
            continue;
        }
        const rest = trimmed.slice(entry.keyword.length);
        if (/^\s*:/.test(rest)) {
            return {
                kind: entry.kind,
                keyword: entry.keyword,
                indent
            };
        }
    }

    return undefined;
}

function isDialectAndKeyword(trimmedKeyword: string, dialect: Dialect): boolean {
    const lower = trimmedKeyword.toLowerCase();
    return (dialect.and || []).some(k => k.trim().toLowerCase() === lower && k.trim() !== '*');
}

function getRawPrimaryKeyword(list: readonly string[] | undefined, fallback: string): string {
    const match = (list || []).find(k => k.trim() !== '*' && k.trim().length > 0);
    return match ?? fallback;
}

function computeCanonicalStepKey(step: ParsedStep): string {
    const normalizedAttachments = step.attachmentLines.map(l => l.trim()).join('\n');
    return `${step.semanticType}\0${step.stepText}\0${normalizedAttachments}`;
}

function detectDocumentEol(document: vscode.TextDocument): string {
    if (document.eol === vscode.EndOfLine.CRLF) {
        return '\r\n';
    }
    if (document.eol === vscode.EndOfLine.LF) {
        return '\n';
    }
    return document.getText().includes('\r\n') ? '\r\n' : '\n';
}

function parseFeatureScopes(document: vscode.TextDocument, dialect: Dialect): ExtractScope | undefined {
    const lineCount = document.lineCount;
    const stepRegex = dialectService.getStepRegex(dialect);

    let activeFence: { readonly char: string; readonly length: number } | undefined;
    let featureScope: ExtractScope | undefined;
    let activeScope: ExtractScope | undefined;
    let activeTarget:
        | { readonly type: 'background'; readonly block: BackgroundBlock; semanticType: 'given' | 'when' | 'then' | 'step' }
        | { readonly type: 'scenario'; readonly block: ScenarioBlock; semanticType: 'given' | 'when' | 'then' | 'step'; inExamples: boolean }
        | undefined;
    let pendingTagStartLine: number | undefined;

    for (let lineIdx = 0; lineIdx < lineCount; lineIdx++) {
        const lineText = document.lineAt(lineIdx).text;
        const trimmed = lineText.trim();

        const fence = getDocStringFence(lineText);
        if (activeFence) {
            if (activeTarget) {
                const steps = activeTarget.block.steps;
                const currentStep = steps[steps.length - 1];
                if (currentStep && (activeTarget.type === 'background' || !activeTarget.inExamples)) {
                    currentStep.endLine = lineIdx;
                    currentStep.attachmentLines.push(lineText);
                    if (OUTLINE_PLACEHOLDER_RE.test(lineText)) {
                        currentStep.hasOutlinePlaceholder = true;
                    }
                    currentStep.canonicalKey = computeCanonicalStepKey(currentStep);
                }
                activeTarget.block.lastContentLine = lineIdx;
            }
            if (
                fence &&
                fence.char === activeFence.char &&
                fence.length >= activeFence.length &&
                trimmed === fence.char.repeat(fence.length)
            ) {
                activeFence = undefined;
            }
            continue;
        }

        if (fence) {
            activeFence = fence;
            if (activeTarget) {
                const steps = activeTarget.block.steps;
                const currentStep = steps[steps.length - 1];
                if (currentStep && (activeTarget.type === 'background' || !activeTarget.inExamples)) {
                    currentStep.endLine = lineIdx;
                    currentStep.attachmentLines.push(lineText);
                    currentStep.canonicalKey = computeCanonicalStepKey(currentStep);
                }
                activeTarget.block.lastContentLine = lineIdx;
            }
            continue;
        }

        if (trimmed.startsWith('@')) {
            if (pendingTagStartLine === undefined) {
                pendingTagStartLine = lineIdx;
            }
            continue;
        }

        if (trimmed.length === 0 || trimmed.startsWith('#')) {
            continue;
        }

        const header = classifyBlockHeader(lineText, dialect);
        if (header) {
            const blockStartLine = pendingTagStartLine ?? lineIdx;
            pendingTagStartLine = undefined;

            if (header.kind === 'feature') {
                featureScope = {
                    kind: 'feature',
                    headerLine: lineIdx,
                    blockStartLine,
                    indent: header.indent,
                    scenarios: [],
                    hasRules: false,
                    childRules: []
                };
                activeScope = featureScope;
                activeTarget = undefined;
                continue;
            }

            if (header.kind === 'rule' && featureScope) {
                const ruleScope: ExtractScope = {
                    kind: 'rule',
                    headerLine: lineIdx,
                    blockStartLine,
                    indent: header.indent,
                    scenarios: [],
                    hasRules: false,
                    childRules: []
                };
                featureScope.hasRules = true;
                featureScope.childRules.push(ruleScope);
                activeScope = ruleScope;
                activeTarget = undefined;
                continue;
            }

            if (header.kind === 'background' && activeScope) {
                const bg: BackgroundBlock = {
                    headerLine: lineIdx,
                    indent: header.indent,
                    steps: [],
                    lastContentLine: lineIdx
                };
                activeScope.background = bg;
                activeTarget = { type: 'background', block: bg, semanticType: 'step' };
                continue;
            }

            if ((header.kind === 'scenario' || header.kind === 'scenarioOutline') && activeScope) {
                const sc: ScenarioBlock = {
                    kind: header.kind,
                    headerLine: lineIdx,
                    blockStartLine,
                    indent: header.indent,
                    steps: [],
                    lastContentLine: lineIdx
                };
                activeScope.scenarios.push(sc);
                activeTarget = { type: 'scenario', block: sc, semanticType: 'step', inExamples: false };
                continue;
            }

            if (header.kind === 'examples' && activeTarget?.type === 'scenario') {
                activeTarget.inExamples = true;
                activeTarget.block.lastContentLine = lineIdx;
                continue;
            }

            continue;
        }

        // Non-tag, non-header line clears any stray pendingTagStartLine
        pendingTagStartLine = undefined;

        if (!activeTarget) {
            continue;
        }

        if (trimmed.startsWith('|')) {
            if (activeTarget.type === 'background' || !activeTarget.inExamples) {
                const currentStep = activeTarget.block.steps[activeTarget.block.steps.length - 1];
                if (currentStep) {
                    currentStep.endLine = lineIdx;
                    currentStep.attachmentLines.push(lineText);
                    if (OUTLINE_PLACEHOLDER_RE.test(lineText)) {
                        currentStep.hasOutlinePlaceholder = true;
                    }
                    currentStep.canonicalKey = computeCanonicalStepKey(currentStep);
                }
            }
            activeTarget.block.lastContentLine = lineIdx;
            continue;
        }

        if (activeTarget.type === 'scenario' && activeTarget.inExamples) {
            continue;
        }

        const stepMatch = lineText.match(stepRegex);
        if (stepMatch && stepMatch[1] !== undefined) {
            const rawKeyword = stepMatch[1];
            const trimmedKeyword = rawKeyword.trim();
            const indentMatch = lineText.match(/^(\s*)/);
            const indent = indentMatch ? indentMatch[1] : '';
            const keywordStartCol = indent.length;
            const keywordEndCol = keywordStartCol + trimmedKeyword.length;
            const stepText = (stepMatch[2] ?? '').trim();

            activeTarget.semanticType = dialectService.resolveKeywordSemanticType(
                rawKeyword,
                dialect,
                activeTarget.semanticType
            );

            const parsedStep: ParsedStep = {
                startLine: lineIdx,
                endLine: lineIdx,
                indent,
                rawKeyword,
                trimmedKeyword,
                keywordStartCol,
                keywordEndCol,
                stepText,
                semanticType: activeTarget.semanticType,
                isAndKeyword: isDialectAndKeyword(trimmedKeyword, dialect),
                attachmentLines: [],
                hasOutlinePlaceholder: OUTLINE_PLACEHOLDER_RE.test(stepText),
                canonicalKey: ''
            };
            parsedStep.canonicalKey = computeCanonicalStepKey(parsedStep);
            activeTarget.block.steps.push(parsedStep);
            activeTarget.block.lastContentLine = lineIdx;
        }
    }

    return featureScope;
}

function computeCommonGivenPrefixLength(scenarios: readonly ScenarioBlock[]): number {
    if (scenarios.length < 2) {
        return 0;
    }
    const minSteps = Math.min(...scenarios.map(s => s.steps.length));
    if (minSteps === 0) {
        return 0;
    }

    let prefixLen = 0;
    for (let idx = 0; idx < minSteps; idx++) {
        const ref = scenarios[0].steps[idx];
        if (ref.semanticType !== 'given' || ref.hasOutlinePlaceholder) {
            break;
        }
        let allMatch = true;
        for (let s = 1; s < scenarios.length; s++) {
            const candidate = scenarios[s].steps[idx];
            if (
                !candidate ||
                candidate.semanticType !== 'given' ||
                candidate.hasOutlinePlaceholder ||
                candidate.canonicalKey !== ref.canonicalKey
            ) {
                allMatch = false;
                break;
            }
        }
        if (!allMatch) {
            break;
        }
        prefixLen = idx + 1;
    }

    return prefixLen;
}

function isRangeTargetingScope(
    range: vscode.Range,
    scopeHeaderLine: number,
    scenarios: readonly ScenarioBlock[],
    commonPrefixLength: number
): boolean {
    if (range.start.line === scopeHeaderLine && range.end.line === scopeHeaderLine) {
        return true;
    }

    for (const sc of scenarios) {
        const prefixEndLine = sc.steps[commonPrefixLength - 1].endLine;
        const hitsHeader = range.start.line >= sc.blockStartLine && range.end.line <= sc.headerLine;
        const hitsPrefix =
            range.start.line >= sc.steps[0].startLine &&
            range.end.line <= prefixEndLine;
        const hitsHeaderThroughPrefix =
            range.start.line >= sc.blockStartLine &&
            range.end.line <= prefixEndLine;

        if (hitsHeader || hitsPrefix || hitsHeaderThroughPrefix) {
            return true;
        }
    }

    return false;
}

function reindentStepBlock(
    document: vscode.TextDocument,
    step: ParsedStep,
    targetStepIndent: string,
    overrideFirstKeyword?: string
): string[] {
    const out: string[] = [];
    const firstLine = document.lineAt(step.startLine).text;

    if (overrideFirstKeyword) {
        const restAfterKeyword = firstLine.slice(step.keywordStartCol + step.rawKeyword.length);
        out.push(`${targetStepIndent}${overrideFirstKeyword}${restAfterKeyword}`);
    } else {
        const withoutIndent = firstLine.slice(step.indent.length);
        out.push(`${targetStepIndent}${withoutIndent}`);
    }

    for (let l = step.startLine + 1; l <= step.endLine; l++) {
        const rawAttach = document.lineAt(l).text;
        if (rawAttach.startsWith(step.indent)) {
            out.push(`${targetStepIndent}${rawAttach.slice(step.indent.length)}`);
        } else {
            const attachTrimmed = rawAttach.trimStart();
            out.push(`${targetStepIndent}  ${attachTrimmed}`);
        }
    }

    return out;
}

function createLineDeletionRange(
    document: vscode.TextDocument,
    startLine: number,
    endLine: number
): vscode.Range {
    if (endLine + 1 < document.lineCount) {
        return new vscode.Range(startLine, 0, endLine + 1, 0);
    }
    if (startLine > 0) {
        const prevLineLen = document.lineAt(startLine - 1).text.length;
        const endLineLen = document.lineAt(endLine).text.length;
        return new vscode.Range(startLine - 1, prevLineLen, endLine, endLineLen);
    }
    return new vscode.Range(startLine, 0, endLine, document.lineAt(endLine).text.length);
}

/**
 * Builds an in-memory `WorkspaceEdit` that extracts a shared leading `Given` step prefix
 * across all scenarios in the enclosing `Rule` or `Feature` scope into a dialect-aware
 * `Background:` block (or appends to an existing `Background:` in that scope).
 *
 * Returns `undefined` if fewer than 2 scenarios exist in the target scope, no common
 * `Given` prefix without `<placeholders>` is shared by every scenario in scope, or the
 * cursor does not target the scope header or one of the shared prefix steps.
 */
export function buildExtractCommonStepsToBackgroundEdit(
    document: vscode.TextDocument,
    range: vscode.Range
): ExtractToBackgroundResult | undefined {
    if (document.lineCount <= 0 || range.start.line < 0 || range.end.line >= document.lineCount) {
        return undefined;
    }

    const dialect = dialectService.getDialect(document);
    const featureScope = parseFeatureScopes(document, dialect);
    if (!featureScope) {
        return undefined;
    }

    // 1. Check enclosing Rule scope first (Rule Background only impacts scenarios inside that Rule)
    let targetScope: ExtractScope | undefined;
    let targetScenarios: readonly ScenarioBlock[] = [];
    let commonPrefixLength = 0;

    for (const ruleScope of featureScope.childRules) {
        const prefixLen = computeCommonGivenPrefixLength(ruleScope.scenarios);
        if (prefixLen > 0 && isRangeTargetingScope(range, ruleScope.headerLine, ruleScope.scenarios, prefixLen)) {
            targetScope = ruleScope;
            targetScenarios = ruleScope.scenarios;
            commonPrefixLength = prefixLen;
            break;
        }
    }

    // 2. Otherwise check Feature scope. Because a Feature Background runs before ALL scenarios
    //    in the Feature (including inside Rules), only extract at Feature level when every scenario
    //    in the Feature shares the prefix and no child Rule defines a conflicting Rule Background.
    if (!targetScope) {
        const allFeatureScenarios: ScenarioBlock[] = [
            ...featureScope.scenarios,
            ...featureScope.childRules.flatMap(r => r.scenarios)
        ];
        const hasRuleBackground = featureScope.childRules.some(r => r.background && r.background.steps.length > 0);
        if (!hasRuleBackground) {
            const prefixLen = computeCommonGivenPrefixLength(allFeatureScenarios);
            if (prefixLen > 0 && isRangeTargetingScope(range, featureScope.headerLine, allFeatureScenarios, prefixLen)) {
                targetScope = featureScope;
                targetScenarios = allFeatureScenarios;
                commonPrefixLength = prefixLen;
            }
        }
    }

    if (!targetScope || commonPrefixLength === 0 || targetScenarios.length < 2) {
        return undefined;
    }

    const eol = detectDocumentEol(document);
    const backgroundKeyword = dialectService.getPrimaryBlockKeyword(dialect, 'background');
    const rawPrimaryGiven = getRawPrimaryKeyword(dialect.given, 'Given ');
    const primaryGivenTrimmed = dialectService.getPrimaryKeyword(dialect, 'given');
    const rawPrimaryAnd = getRawPrimaryKeyword(dialect.and, rawPrimaryGiven);

    const existingBg = targetScope.background;
    const firstScenario = targetScenarios[0];
    const insertingBeforeFirstRule =
        !existingBg &&
        targetScope.kind === 'feature' &&
        targetScope.scenarios.length === 0 &&
        targetScope.childRules.length > 0;
    const blockIndent = existingBg
        ? existingBg.indent
        : insertingBeforeFirstRule
            ? targetScope.childRules[0].indent
            : firstScenario.indent;
    const stepIndentUnit = firstScenario.steps[0].indent.startsWith('\t') ? '\t' : '  ';
    const targetStepIndent =
        existingBg && existingBg.steps.length > 0
            ? existingBg.steps[0].indent
            : insertingBeforeFirstRule
                ? `${blockIndent}${stepIndentUnit}`
                : firstScenario.steps[0].indent;

    const existingBgEndsInGiven = Boolean(
        existingBg &&
            existingBg.steps.length > 0 &&
            existingBg.steps[existingBg.steps.length - 1].semanticType === 'given'
    );

    const extractedLines: string[] = [];
    for (let i = 0; i < commonPrefixLength; i++) {
        const step = firstScenario.steps[i];
        let overrideKeyword: string | undefined;
        if (i === 0) {
            if (existingBgEndsInGiven) {
                overrideKeyword = rawPrimaryAnd;
            } else if (step.isAndKeyword || step.trimmedKeyword === '*') {
                overrideKeyword = rawPrimaryGiven;
            }
        }
        extractedLines.push(...reindentStepBlock(document, step, targetStepIndent, overrideKeyword));
    }

    const edit = new vscode.WorkspaceEdit();

    // 1. Insert new Background block or append to the existing Background block in this scope
    if (existingBg) {
        const insertLine = existingBg.lastContentLine;
        const insertCol = document.lineAt(insertLine).text.length;
        edit.insert(
            document.uri,
            new vscode.Position(insertLine, insertCol),
            `${eol}${extractedLines.join(eol)}`
        );
    } else {
        const insertLine = insertingBeforeFirstRule
            ? targetScope.childRules[0].blockStartLine
            : firstScenario.blockStartLine;
        const bgBlockText = `${blockIndent}${backgroundKeyword}:${eol}${extractedLines.join(eol)}${eol}${eol}`;
        edit.insert(document.uri, new vscode.Position(insertLine, 0), bgBlockText);
    }

    // 2. Remove the extracted prefix from every scenario in scope and promote any newly-first `And` to `Given`
    for (const sc of targetScenarios) {
        const deleteRange = createLineDeletionRange(
            document,
            sc.steps[0].startLine,
            sc.steps[commonPrefixLength - 1].endLine
        );
        edit.delete(document.uri, deleteRange);

        const nextStep = sc.steps[commonPrefixLength];
        if (nextStep && nextStep.semanticType === 'given' && nextStep.isAndKeyword) {
            const kwRange = new vscode.Range(
                nextStep.startLine,
                nextStep.keywordStartCol,
                nextStep.startLine,
                nextStep.keywordEndCol
            );
            edit.replace(document.uri, kwRange, primaryGivenTrimmed);
        }
    }

    return {
        edit,
        backgroundKeyword,
        extractedStepCount: commonPrefixLength,
        scenarioCount: targetScenarios.length,
        appendedToExisting: Boolean(existingBg),
        scopeKind: targetScope.kind
    };
}
