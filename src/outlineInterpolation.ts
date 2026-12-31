import type * as vscode from 'vscode';
import { astRepository } from './ast';

export const DEFAULT_MAX_OUTLINE_ROWS = 500;
export const DEFAULT_MAX_UNIQUE_RENDERED_TEXTS = 100;

export interface OutlineCellLike {
    readonly value: string;
}

export interface OutlineRowLike {
    readonly cells?: readonly OutlineCellLike[];
    readonly location?: { readonly line: number };
}

export interface OutlineExamplesBlockLike {
    readonly name?: string;
    readonly location?: { readonly line: number };
    readonly tableHeader?: OutlineRowLike;
    readonly tableBody?: readonly OutlineRowLike[];
}

export interface OutlineScenarioLike {
    readonly name?: string;
    readonly location?: { readonly line: number };
    readonly steps?: readonly { readonly text?: string; readonly location?: { readonly line: number } }[];
    readonly examples?: readonly OutlineExamplesBlockLike[];
}

export interface OutlineRowReference {
    readonly exampleBlockIndex: number;
    readonly exampleBlockName?: string;
    readonly rowIndex: number;
    readonly line?: number;
}

export interface OutlineRenderedCombination {
    readonly renderedText: string;
    readonly missingPlaceholders: readonly string[];
    readonly rows: readonly OutlineRowReference[];
}

export type OutlineIncompleteReason = 'max_rows_exceeded' | 'max_unique_combinations_exceeded';

export interface OutlineExpansionOptions {
    /** Maximum number of Examples rows inspected per step before bounding (default: 500). */
    readonly maxRows?: number;
    /** Maximum number of distinct rendered step texts evaluated per step (default: 100). */
    readonly maxUniqueTexts?: number;
}

export interface OutlineExpansionResult {
    readonly isOutlineStep: boolean;
    readonly placeholders: readonly string[];
    readonly totalRowCount: number;
    readonly evaluatedRowCount: number;
    readonly skippedRowCount: number;
    readonly uniqueCombinations: readonly OutlineRenderedCombination[];
    readonly isIncomplete: boolean;
    readonly incompleteReason?: OutlineIncompleteReason;
    readonly hasEmptyExamples: boolean;
}

export interface OutlineDefinitionLike {
    readonly uri?: { toString(): string };
    readonly decoratorRange?: { readonly start?: { readonly line: number } };
    readonly rawPattern?: string;
    readonly type?: 'given' | 'when' | 'then' | 'step';
}

export type OutlineRowMatchStatus = 'resolved' | 'unresolved' | 'ambiguous' | 'missing_placeholder';

export interface OutlineRowMatchOutcome<TDef extends OutlineDefinitionLike> {
    readonly row: OutlineRowReference;
    readonly renderedText: string;
    readonly status: OutlineRowMatchStatus;
    readonly missingPlaceholders: readonly string[];
    readonly definitions: readonly TDef[];
}

export type OutlineStepResolutionStatus = 'resolved' | 'partial' | 'unresolved' | 'ambiguous' | 'incomplete';

export interface OutlineStepResolution<TDef extends OutlineDefinitionLike> {
    readonly stepText: string;
    readonly expansion: OutlineExpansionResult;
    readonly rowOutcomes: readonly OutlineRowMatchOutcome<TDef>[];
    readonly uniqueDefinitions: readonly TDef[];
    readonly resolvedRowCount: number;
    readonly unresolvedRowCount: number;
    readonly ambiguousRowCount: number;
    readonly missingPlaceholderRowCount: number;
    readonly status: OutlineStepResolutionStatus;
}

/**
 * Extracts distinct Scenario Outline `<placeholder>` names from a step text
 * in O(N) time without regex backtracking.
 */
export function extractOutlinePlaceholders(stepText: string): string[] {
    if (!stepText || !stepText.includes('<')) {
        return [];
    }
    const seen = new Set<string>();
    const results: string[] = [];
    for (let i = 0; i < stepText.length; i++) {
        if (stepText[i] !== '<') {
            continue;
        }
        let j = i + 1;
        while (j < stepText.length && stepText[j] !== '<' && stepText[j] !== '>') {
            j++;
        }
        if (j >= stepText.length) {
            break;
        }
        if (stepText[j] === '<') {
            i = j - 1;
            continue;
        }
        const inner = stepText.slice(i + 1, j);
        if (inner.length > 0 && !/\s/.test(inner[0]) && !/\s/.test(inner[inner.length - 1])) {
            if (!seen.has(inner)) {
                seen.add(inner);
                results.push(inner);
            }
        }
        i = j;
    }
    return results;
}

const fallbackDefIds = new WeakMap<object, number>();
let nextFallbackDefId = 1;

function getDefinitionDedupKey(def: OutlineDefinitionLike): string {
    const uriStr = def.uri ? def.uri.toString() : '';
    const line = def.decoratorRange?.start?.line;
    if (uriStr || line !== undefined) {
        return `${uriStr}::${line ?? ''}::${def.rawPattern ?? ''}::${def.type ?? ''}`;
    }
    let id = fallbackDefIds.get(def);
    if (id === undefined) {
        id = nextFallbackDefId++;
        fallbackDefIds.set(def, id);
    }
    return `obj:${id}::${def.rawPattern ?? ''}::${def.type ?? ''}`;
}

/**
 * Performs Behave's exact column-order sequential placeholder substitution
 * (`for col, val in zip(columns, values): text = text.replace('<col>', val)`).
 * Matches both Behave 1.2.x and 1.3.x, including when a cell value itself contains
 * another column's `<placeholder>` token.
 */
export function interpolateBehaveOutlineText(
    text: string,
    columns: readonly string[],
    values: readonly string[]
): string {
    if (!text || !text.includes('<') || columns.length === 0) {
        return text;
    }
    let rendered = text;
    const seen = new Set<string>();
    for (let i = 0; i < columns.length; i++) {
        const col = columns[i];
        if (!col || seen.has(col)) {
            continue;
        }
        seen.add(col);
        const val = values[i];
        if (val !== undefined) {
            rendered = rendered.split(`<${col}>`).join(val);
        }
    }
    return rendered;
}

/**
 * Performs `pytest-bdd`'s exact single-pass placeholder substitution: each
 * `<placeholder>` in the template is replaced once from `columns`/`values`, so a
 * `<placeholder>` inside a substituted cell value is NOT re-expanded.
 */
export function interpolateSinglePassOutlineText(
    text: string,
    columns: readonly string[],
    values: readonly string[]
): string {
    if (!text || !text.includes('<') || columns.length === 0) {
        return text;
    }
    const colMap = new Map<string, string>();
    for (let i = 0; i < columns.length; i++) {
        const col = columns[i];
        if (col && !colMap.has(col) && values[i] !== undefined) {
            colMap.set(col, values[i]);
        }
    }
    return text.replace(/<([^<>\r\n]+)>/g, (raw, name: string) =>
        colMap.has(name) ? colMap.get(name)! : raw
    );
}

/**
 * Expands a Scenario Outline step across all `Examples` blocks and rows, deduplicating
 * identical rendered texts while preserving every row reference, detecting missing
 * placeholders per block/row, and enforcing deterministic work bounds with explicit
 * incomplete-analysis metadata.
 */
export function expandOutlineStepCombinations(
    stepText: string,
    scenario?: OutlineScenarioLike,
    options?: OutlineExpansionOptions
): OutlineExpansionResult {
    const placeholders = extractOutlinePlaceholders(stepText);
    const examples = scenario?.examples;
    const isOutlineStep = placeholders.length > 0 && Boolean(examples && examples.length > 0);

    if (!isOutlineStep || !examples) {
        return {
            isOutlineStep: false,
            placeholders,
            totalRowCount: 0,
            evaluatedRowCount: 0,
            skippedRowCount: 0,
            uniqueCombinations: [],
            isIncomplete: false,
            hasEmptyExamples: false
        };
    }

    const maxRows = Math.max(1, Math.floor(options?.maxRows ?? DEFAULT_MAX_OUTLINE_ROWS));
    const maxUniqueTexts = Math.max(1, Math.floor(options?.maxUniqueTexts ?? DEFAULT_MAX_UNIQUE_RENDERED_TEXTS));

    let totalRowCount = 0;
    for (const block of examples) {
        totalRowCount += block.tableBody?.length ?? 0;
    }

    if (totalRowCount === 0) {
        return {
            isOutlineStep: true,
            placeholders,
            totalRowCount: 0,
            evaluatedRowCount: 0,
            skippedRowCount: 0,
            uniqueCombinations: [],
            isIncomplete: false,
            hasEmptyExamples: true
        };
    }

    const comboMap = new Map<string, {
        renderedText: string;
        missingPlaceholders: readonly string[];
        rows: OutlineRowReference[];
    }>();

    let evaluatedRowCount = 0;
    let isIncomplete = false;
    let incompleteReason: OutlineIncompleteReason | undefined;

    outer: for (let blockIndex = 0; blockIndex < examples.length; blockIndex++) {
        const block = examples[blockIndex];
        const rows = block.tableBody || [];
        if (rows.length === 0) {
            continue;
        }

        const headerCells = block.tableHeader?.cells || [];
        const headerNames: string[] = [];
        const headerIndexByName = new Map<string, number>();
        for (let c = 0; c < headerCells.length; c++) {
            const rawHeader = headerCells[c]?.value;
            headerNames.push(typeof rawHeader === 'string' ? rawHeader : '');
            if (typeof rawHeader === 'string' && rawHeader.length > 0 && !headerIndexByName.has(rawHeader)) {
                headerIndexByName.set(rawHeader, c);
            }
        }

        for (let rowIndex = 0; rowIndex < rows.length; rowIndex++) {
            if (evaluatedRowCount >= maxRows) {
                isIncomplete = true;
                incompleteReason = 'max_rows_exceeded';
                break outer;
            }

            const row = rows[rowIndex];
            const cells = row?.cells || [];
            const cellValues: string[] = [];
            for (let c = 0; c < headerNames.length; c++) {
                const v = cells[c]?.value;
                cellValues.push(typeof v === 'string' ? v : '');
            }

            const missingPlaceholders: string[] = [];
            for (const placeholder of placeholders) {
                const colIdx = headerIndexByName.get(placeholder);
                const cellVal = colIdx !== undefined ? cells[colIdx]?.value : undefined;
                if (colIdx === undefined || cellVal === undefined) {
                    missingPlaceholders.push(placeholder);
                }
            }
            // Use Behave's exact column-order sequential substitution so static resolution
            // agrees with Behave runtime even when a cell value contains another `<placeholder>`.
            const renderedText = interpolateBehaveOutlineText(stepText, headerNames, cellValues);

            const comboKey = `${renderedText}\u0000${missingPlaceholders.join('\u0001')}`;
            const rowRef: OutlineRowReference = {
                exampleBlockIndex: blockIndex,
                exampleBlockName: block.name?.trim() || undefined,
                rowIndex,
                line: row?.location?.line
            };

            const existing = comboMap.get(comboKey);
            if (existing) {
                existing.rows.push(rowRef);
                evaluatedRowCount++;
            } else {
                if (comboMap.size >= maxUniqueTexts) {
                    isIncomplete = true;
                    incompleteReason = 'max_unique_combinations_exceeded';
                    break outer;
                }
                comboMap.set(comboKey, {
                    renderedText,
                    missingPlaceholders,
                    rows: [rowRef]
                });
                evaluatedRowCount++;
            }
        }
    }

    const uniqueCombinations: OutlineRenderedCombination[] = Array.from(comboMap.values()).map(entry => ({
        renderedText: entry.renderedText,
        missingPlaceholders: entry.missingPlaceholders,
        rows: entry.rows
    }));

    return {
        isOutlineStep: true,
        placeholders,
        totalRowCount,
        evaluatedRowCount,
        skippedRowCount: Math.max(0, totalRowCount - evaluatedRowCount),
        uniqueCombinations,
        isIncomplete,
        incompleteReason,
        hasEmptyExamples: false
    };
}

/**
 * Backwards-compatible helper returning the first interpolated step text from
 * Examples rows when available (preferring a row with no missing placeholders).
 * Consumers requiring full multi-row accuracy should use
 * `expandOutlineStepCombinations` / `resolveOutlineStepWithMatcher`.
 */
export function interpolateOutlineStepText(
    stepText: string,
    scenario?: OutlineScenarioLike
): string {
    const expansion = expandOutlineStepCombinations(stepText, scenario, { maxRows: 25, maxUniqueTexts: 10 });
    if (!expansion.isOutlineStep || expansion.uniqueCombinations.length === 0) {
        return stepText;
    }
    const complete = expansion.uniqueCombinations.find(c => c.missingPlaceholders.length === 0);
    return (complete ?? expansion.uniqueCombinations[0]).renderedText;
}

/**
 * Resolves a Gherkin step across all deduplicated Scenario Outline combinations
 * using the supplied matcher function (`SymbolCache.getStepDefinitions` or stub).
 *
 * Guarantees:
 * - Each unique rendered text is matched at most once even across duplicate rows.
 * - Rows with missing placeholders are explicitly marked `missing_placeholder`
 *   without allowing typed regex fallback to silently match raw `<placeholder>` text.
 * - Row-level outcomes are preserved across all Examples blocks.
 * - Bounded analyses explicitly report `expansion.isIncomplete = true`.
 */
export async function resolveOutlineStepWithMatcher<TDef extends OutlineDefinitionLike>(
    stepText: string,
    semanticType: 'given' | 'when' | 'then' | 'step' | undefined,
    matchFn: (renderedText: string, semanticType?: 'given' | 'when' | 'then' | 'step') => Promise<TDef[]>,
    scenario?: OutlineScenarioLike,
    options?: OutlineExpansionOptions
): Promise<OutlineStepResolution<TDef>> {
    const expansion = expandOutlineStepCombinations(stepText, scenario, options);

    // Non-outline steps or outlines with zero Examples rows fall back to matching raw stepText once
    if (!expansion.isOutlineStep || expansion.totalRowCount === 0) {
        const defs = await matchFn(stepText, semanticType);
        const uniqueDefs: TDef[] = [];
        const seen = new Set<string>();
        for (const def of defs) {
            const key = getDefinitionDedupKey(def);
            if (!seen.has(key)) {
                seen.add(key);
                uniqueDefs.push(def);
            }
        }
        const status: OutlineStepResolutionStatus =
            uniqueDefs.length === 1
                ? 'resolved'
                : uniqueDefs.length > 1
                    ? 'ambiguous'
                    : 'unresolved';

        return {
            stepText,
            expansion,
            rowOutcomes: [],
            uniqueDefinitions: uniqueDefs,
            resolvedRowCount: 0,
            unresolvedRowCount: 0,
            ambiguousRowCount: 0,
            missingPlaceholderRowCount: 0,
            status
        };
    }

    const rowOutcomes: OutlineRowMatchOutcome<TDef>[] = [];
    const uniqueDefs: TDef[] = [];
    const seenDefKeys = new Set<string>();
    let resolvedRowCount = 0;
    let unresolvedRowCount = 0;
    let ambiguousRowCount = 0;
    let missingPlaceholderRowCount = 0;

    for (const combo of expansion.uniqueCombinations) {
        if (combo.missingPlaceholders.length > 0) {
            for (const row of combo.rows) {
                missingPlaceholderRowCount++;
                rowOutcomes.push({
                    row,
                    renderedText: combo.renderedText,
                    status: 'missing_placeholder',
                    missingPlaceholders: combo.missingPlaceholders,
                    definitions: []
                });
            }
            continue;
        }

        const matched = await matchFn(combo.renderedText, semanticType);
        const dedupedForCombo: TDef[] = [];
        const seenComboKeys = new Set<string>();
        for (const def of matched) {
            const key = getDefinitionDedupKey(def);
            if (!seenComboKeys.has(key)) {
                seenComboKeys.add(key);
                dedupedForCombo.push(def);
            }
            if (!seenDefKeys.has(key)) {
                seenDefKeys.add(key);
                uniqueDefs.push(def);
            }
        }

        let rowStatus: OutlineRowMatchStatus;
        if (dedupedForCombo.length === 1) {
            rowStatus = 'resolved';
            resolvedRowCount += combo.rows.length;
        } else if (dedupedForCombo.length > 1) {
            rowStatus = 'ambiguous';
            ambiguousRowCount += combo.rows.length;
        } else {
            rowStatus = 'unresolved';
            unresolvedRowCount += combo.rows.length;
        }

        for (const row of combo.rows) {
            rowOutcomes.push({
                row,
                renderedText: combo.renderedText,
                status: rowStatus,
                missingPlaceholders: [],
                definitions: dedupedForCombo
            });
        }
    }

    let status: OutlineStepResolutionStatus;
    if (ambiguousRowCount > 0 && unresolvedRowCount === 0 && missingPlaceholderRowCount === 0) {
        status = 'ambiguous';
    } else if (unresolvedRowCount > 0 || missingPlaceholderRowCount > 0) {
        status = resolvedRowCount > 0 || ambiguousRowCount > 0 ? 'partial' : 'unresolved';
    } else if (expansion.isIncomplete) {
        status = 'incomplete';
    } else if (resolvedRowCount > 0) {
        status = 'resolved';
    } else {
        status = 'unresolved';
    }

    return {
        stepText,
        expansion,
        rowOutcomes,
        uniqueDefinitions: uniqueDefs,
        resolvedRowCount,
        unresolvedRowCount,
        ambiguousRowCount,
        missingPlaceholderRowCount,
        status
    };
}

/**
 * Finds the containing Gherkin `Scenario` (including `Scenario Outline` with all
 * `Examples` blocks) for a 0-based document line using the cached AST repository.
 * Returns `undefined` safely for backgrounds, non-step lines, or unparseable documents.
 */
export async function findScenarioForLine(
    document: vscode.TextDocument,
    zeroBasedLine: number
): Promise<OutlineScenarioLike | undefined> {
    if (!document || typeof document.getText !== 'function') {
        return undefined;
    }
    const oneBasedLine = zeroBasedLine + 1;
    try {
        const parseResult = await astRepository.getAST(document);
        const feature = parseResult.document?.feature;
        if (!feature?.children) {
            return undefined;
        }

        const checkScenario = (scenario: OutlineScenarioLike | undefined): OutlineScenarioLike | undefined => {
            if (!scenario?.steps) {
                return undefined;
            }
            for (const step of scenario.steps) {
                if (step.location?.line === oneBasedLine) {
                    return scenario;
                }
            }
            return undefined;
        };

        for (const child of feature.children) {
            if (child.scenario) {
                const found = checkScenario(child.scenario);
                if (found) {
                    return found;
                }
            } else if (child.rule?.children) {
                for (const ruleChild of child.rule.children) {
                    if (ruleChild.scenario) {
                        const found = checkScenario(ruleChild.scenario);
                        if (found) {
                            return found;
                        }
                    }
                }
            }
        }
    } catch {
        return undefined;
    }
    return undefined;
}
