import * as vscode from 'vscode';
import { WorkspaceGraph, StepDefNode } from './graph';
import {
    SymbolCache,
    StepMatcherType,
    CustomTypeDefinition,
    extractStepParameters,
    tokenizeParsePattern,
    compileParsePlaceholderToken
} from './cache';
import { escapeRegexLiteral } from './stepMatcher';
import { ResourceIdentity } from './utils/resourceIdentity';
import { compileSafeRegex, safeRegexExec } from './utils/safeRegex';
import { dialectService } from './dialect';
import { isPythonResourceUri, toZeroBasedUsageLine } from './utils/sourceNavigation';
import { createWorkspaceScopePredicate } from './utils/workspaceScope';

/**
 * Formats a string as a syntactically valid Python single- or double-quoted string literal.
 */
export function formatPythonStringLiteral(value: string, isRaw: boolean = false): string {
    const prefix = isRaw ? 'r' : '';
    if (!value.includes("'")) {
        return `${prefix}'${value}'`;
    }
    if (!value.includes('"')) {
        return `${prefix}"${value}"`;
    }
    const escaped = value.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
    return `${prefix}'${escaped}'`;
}

/**
 * Rewrites a concrete `.feature` step text when renaming a Behave step pattern,
 * preserving concrete argument values for parameterized `parse`/`cfparse` patterns.
 * Returns `null` when parameters cannot be mapped safely.
 */
export function rewriteStepUsageForRename(
    oldPattern: string,
    newPattern: string,
    matcherType: StepMatcherType,
    oldStepText: string,
    customTypes?: ReadonlyMap<string, CustomTypeDefinition>
): string | null {
    if (matcherType === 'custom') {
        return null;
    }

    const oldParams = extractStepParameters(oldPattern, matcherType);
    const newParams = extractStepParameters(newPattern, matcherType);

    // Static (non-parameterized) step: direct replacement
    if (oldParams.length === 0 && newParams.length === 0) {
        if (matcherType === 're' && /[\\^$*+?.()|[\]{}]/.test(oldPattern)) {
            return null;
        }
        if (matcherType === 'parse' || matcherType === 'cfparse') {
            const tokenizedNew = tokenizeParsePattern(newPattern, matcherType);
            if (!tokenizedNew.ok) {
                return null;
            }
            return tokenizedNew.tokens.map(t => (t.kind === 'literal' ? t.text : t.raw)).join('');
        }
        return newPattern;
    }

    // Regex patterns with capture groups cannot be safely reconstructed into concrete step text
    if (matcherType === 're') {
        return null;
    }

    // Ensure every placeholder in newPattern exists in oldPattern
    const oldNames = new Set(oldParams.map(p => p.name));
    for (const np of newParams) {
        if (!oldNames.has(np.name)) {
            return null;
        }
    }

    const tokenizedOld = tokenizeParsePattern(oldPattern, matcherType);
    const tokenizedNew = tokenizeParsePattern(newPattern, matcherType);
    if (!tokenizedOld.ok || !tokenizedNew.ok) {
        return null;
    }

    // Build capturing regex for oldPattern to extract concrete argument values
    const parts: string[] = [];
    const paramOrder: string[] = [];

    for (const token of tokenizedOld.tokens) {
        if (token.kind === 'literal') {
            parts.push(escapeRegexLiteral(token.text));
            continue;
        }
        const compiledAtom = compileParsePlaceholderToken(token, customTypes);
        if (!compiledAtom.ok || !compiledAtom.atom) {
            return null;
        }
        if (token.name) {
            paramOrder.push(token.name);
            parts.push(`(${compiledAtom.atom})`);
        } else {
            parts.push(`(?:${compiledAtom.atom})`);
        }
    }

    const compiled = compileSafeRegex(parts.join(''), {
        flags: 'i',
        anchorFullMatch: true,
        strictWildcards: false
    });
    if (!compiled.ok || !compiled.regex) {
        return null;
    }

    const execResult = safeRegexExec(compiled.regex, oldStepText, {
        requiredLiterals: compiled.requiredLiterals,
        unboundedWildcardCount: compiled.unboundedWildcardCount,
        caseInsensitive: true
    });
    if (!execResult.matched || !execResult.value) {
        return null;
    }
    const match = execResult.value;

    const capturedByName = new Map<string, string>();
    for (let idx = 0; idx < paramOrder.length; idx++) {
        capturedByName.set(paramOrder[idx], match[idx + 1] ?? '');
    }

    return tokenizedNew.tokens
        .map(token => {
            if (token.kind === 'literal') {
                return token.text;
            }
            return capturedByName.has(token.name) ? capturedByName.get(token.name)! : token.raw;
        })
        .join('');
}

export class StepRefactoringService {
    private graph: WorkspaceGraph;
    private symbolCache: SymbolCache;

    constructor(graph: WorkspaceGraph, symbolCache: SymbolCache) {
        this.graph = graph;
        this.symbolCache = symbolCache;
    }

    /**
     * Rename a step and all its usages.
     * @param document The document where the rename was initiated
     * @param position The position of the cursor
     * @param newName The new name for the step
     * @returns A WorkspaceEdit containing the changes
     */
    public async renameStep(document: vscode.TextDocument, position: vscode.Position, newName: string): Promise<vscode.WorkspaceEdit | undefined> {
        await this.graph.initialize(); // Ensure graph is ready

        const edit = new vscode.WorkspaceEdit();
        const uriStr = ResourceIdentity.getCanonicalUriString(document.uri);
        let targetDefNode: StepDefNode | undefined;

        if (uriStr.endsWith('.feature')) {
            const stepId = `${uriStr}:${position.line + 1}`;
            const stepNode = this.graph.currentGeneration.getAllStepNodes().find(n => n.id === stepId);
            if (stepNode && stepNode.definitionId) {
                targetDefNode = this.graph.currentGeneration.getAllStepDefNodes().find(n => n.id === stepNode.definitionId);
            }
        } else if (isPythonResourceUri(document.uri)) {
            const cachedDefs = await this.symbolCache.getAllStepDefinitions();
            const sameFileDefs = cachedDefs.filter(d => ResourceIdentity.getCanonicalUriString(d.uri) === uriStr);
            const matched = sameFileDefs.find(d => d.decoratorRange.contains(position))
                ?? sameFileDefs.find(d => d.functionRange && d.functionRange.contains(position));
            if (matched) {
                targetDefNode = this.graph.currentGeneration.getAllStepDefNodes().find(
                    n => n.id === `${uriStr}:${matched.decoratorRange.start.line}`
                );
            }
            if (!targetDefNode) {
                const allDefs = this.graph.currentGeneration.getAllStepDefNodes().filter(n => n.uri === uriStr);
                targetDefNode = allDefs.find(n => position.line === n.line)
                    ?? allDefs.find(n => position.line === n.line + 1);
            }
        }

        if (!targetDefNode) {
            return undefined;
        }

        // 1. Update Python Definition
        const cachedDefs = await this.symbolCache.getAllStepDefinitions();
        const defDetails = cachedDefs.find(d => `${ResourceIdentity.getCanonicalUriString(d.uri)}:${d.decoratorRange.start.line}` === targetDefNode!.id);
        
        if (defDetails) {
            // Find the full decorator span (supports multiline decorators)
            const doc = await vscode.workspace.openTextDocument(defDetails.uri);
            const startLine = defDetails.decoratorRange.start.line;
            const endLine = defDetails.decoratorRange.end.line;
            const decoratorFirstLineText = doc.lineAt(startLine).text;

            const leadingWhitespaceMatch = decoratorFirstLineText.match(/^([ \t]*)/);
            const leadingWhitespace = leadingWhitespaceMatch ? leadingWhitespaceMatch[1] : '';

            // Reconstruct decorator safely with escaped quotes
            let newDecorator: string;
            if (defDetails.matcherType === 're') {
                newDecorator = `${leadingWhitespace}@${defDetails.type}(re.compile(${formatPythonStringLiteral(newName, true)}))`;
            } else {
                newDecorator = `${leadingWhitespace}@${defDetails.type}(${formatPythonStringLiteral(newName, false)})`;
            }

            const endCol = doc.lineAt(endLine).text.length;
            edit.replace(defDetails.uri, new vscode.Range(startLine, 0, endLine, endCol), newDecorator);
        }

        // 2. Update Feature Usages (strictly scoped to the same workspace root)
        const isAllowed = createWorkspaceScopePredicate(document.uri);
        const rawUsages = this.graph.currentGeneration.getUsages(targetDefNode.id);
        const usages = isAllowed
            ? rawUsages.filter(u => isAllowed(vscode.Uri.parse(u.uri)))
            : rawUsages;
        const uniqueScenarios = new Set<string>();
        const uniqueFeatures = new Set<string>();

        const oldPattern = defDetails?.rawPattern ?? targetDefNode.pattern;
        const matcherType = (defDetails?.matcherType ?? targetDefNode.matcherType ?? 'parse') as StepMatcherType;
        const customTypes = typeof this.symbolCache.getCustomTypes === 'function'
            ? this.symbolCache.getCustomTypes()
            : undefined;

        for (const usage of usages) {
            uniqueFeatures.add(usage.uri);
            if (usage.parent) {
                uniqueScenarios.add(usage.parent);
            }

            const usageUri = vscode.Uri.parse(usage.uri);
            const usageDoc = await vscode.workspace.openTextDocument(usageUri);
            const lineIdx = toZeroBasedUsageLine(usage);
            if (lineIdx < 0 || (typeof usageDoc.lineCount === 'number' && lineIdx >= usageDoc.lineCount)) {
                continue;
            }
            const lineText = usageDoc.lineAt(lineIdx).text;

            // Replace the text after the keyword, preserving concrete parameter values when parameterized
            const stepText = usage.text;
            const rewrittenStepText = rewriteStepUsageForRename(oldPattern, newName, matcherType, stepText, customTypes);
            if (rewrittenStepText === null) {
                vscode.window.showWarningMessage(
                    'Safe step rename aborted: parameterized or regex placeholders could not be preserved without overwriting concrete step arguments.'
                );
                return undefined;
            }

            const keyword = usage.keyword.trim();

            // Find the keyword in the line, and start searching for stepText after it
            const keywordIdx = lineText.indexOf(keyword);
            const searchStartIdx = keywordIdx !== -1 ? keywordIdx + keyword.length : 0;
            const textStartIdx = lineText.indexOf(stepText, searchStartIdx);

            if (textStartIdx !== -1) {
                edit.replace(usageUri, new vscode.Range(lineIdx, textStartIdx, lineIdx, textStartIdx + stepText.length), rewrittenStepText);
            }
        }

        // 3. Progressive Disclosure / Impact Analysis Warning
        // If graph is still initializing or out of sync, unique counts might be 0, so we just do a simple replacement.
        // If impact is high (many scenarios or across features), force VS Code Refactor Preview.
        const isHighImpact = uniqueScenarios.size > 3 || uniqueFeatures.size > 1;

        if (isHighImpact && usages.length > 0) {
            const metadata: vscode.WorkspaceEditEntryMetadata = {
                needsConfirmation: true,
                label: `High Impact Rename: ${uniqueScenarios.size} scenarios across ${uniqueFeatures.size} features`
            };

            const finalEdit = new vscode.WorkspaceEdit();
            for (const [uri, textEdits] of edit.entries()) {
                for (const textEdit of textEdits) {
                    finalEdit.replace(uri, textEdit.range, textEdit.newText, metadata);
                }
            }
            return finalEdit;
        }

        return edit;
    }

    /**
     * Extract a selected block of steps into a single step definition.
     */
    public async extractStep(document: vscode.TextDocument, range: vscode.Range, newName: string, targetPythonUri?: vscode.Uri): Promise<vscode.WorkspaceEdit | undefined> {
        const edit = new vscode.WorkspaceEdit();
        
        // 1. Get original text
        const originalText = document.getText(range);
        
        // Infer semantic type and localized Gherkin keyword using the document's active dialect
        const dialect = dialectService.getDialect(document);
        const stepRegex = dialectService.getStepRegex(dialect);
        let keyword: 'given' | 'when' | 'then' | 'step' = 'step';
        let featureKeyword = '*';

        const firstLine = originalText.split(/\r?\n/).find(l => l.trim().length > 0) || '';
        const stepMatch = firstLine.match(stepRegex);
        if (stepMatch) {
            const matchedKw = stepMatch[1];
            const directType = dialectService.resolveKeywordSemanticType(matchedKw, dialect, 'step');
            const resolvedType = directType !== 'step'
                ? directType
                : dialectService.resolveDocumentLineSemanticType(document, range.start.line);
            if (resolvedType === 'given' || resolvedType === 'when' || resolvedType === 'then') {
                keyword = resolvedType;
                featureKeyword = dialectService.getPrimaryKeyword(dialect, resolvedType);
            }
        }

        // 2. Replace feature file lines with new step
        const leadingWhitespaceMatch = originalText.match(/^([ \t]*)/);
        const leadingWhitespace = leadingWhitespaceMatch ? leadingWhitespaceMatch[1] : '';
        const separator = featureKeyword.endsWith("'") ? '' : ' ';
        const newStepLine = `${leadingWhitespace}${featureKeyword}${separator}${newName}`;
        edit.replace(document.uri, range, newStepLine);

        // 3. Create Python stub
        if (targetPythonUri) {
            const pyDoc = await vscode.workspace.openTextDocument(targetPythonUri);
            let newPyCode = `\n\n@${keyword}('${newName}')\ndef step_impl(context):\n    context.execute_steps(u'''\n`;
            
            // Indent the original text for the triple-quoted string
            const indentedOriginal = originalText.split('\n').map(line => `        ${line.trim()}`).join('\n');
            newPyCode += indentedOriginal + `\n    ''')\n`;
            
            const eof = new vscode.Position(pyDoc.lineCount, 0);
            edit.insert(targetPythonUri, eof, newPyCode);
        }
        
        return edit;
    }



}
