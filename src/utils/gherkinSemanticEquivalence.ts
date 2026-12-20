import type {
    Background,
    DocString,
    Examples,
    GherkinDocument,
    Rule,
    Scenario,
    Step,
    TableRow,
    Tag
} from '@cucumber/messages';

export interface SemanticComparisonOptions {
    /**
     * When `'alphabetical'`, tag order is treated as an intentional documented
     * transformation rather than a semantic regression. Defaults to `'preserve'`.
     */
    tagsSort?: 'preserve' | 'alphabetical';
    /**
     * When `'auto'` or `'tagged'`, lossless JSON pretty-printing inside eligible
     * DocStrings is treated as an intentional documented layout transformation.
     */
    formatJson?: 'tagged' | 'auto' | 'off';
}

export interface SemanticStepProjection {
    readonly keyword: string;
    readonly keywordType?: string;
    readonly text: string;
    readonly dataTable?: readonly (readonly string[])[];
    readonly docString?: {
        readonly delimiter: string;
        readonly mediaType?: string;
        readonly content: string;
    };
}

export interface SemanticExamplesProjection {
    readonly keyword: string;
    readonly name: string;
    readonly description: string;
    readonly tags: readonly string[];
    readonly header?: readonly string[];
    readonly body: readonly (readonly string[])[];
}

export interface SemanticScenarioProjection {
    readonly keyword: string;
    readonly name: string;
    readonly description: string;
    readonly tags: readonly string[];
    readonly steps: readonly SemanticStepProjection[];
    readonly examples: readonly SemanticExamplesProjection[];
}

export interface SemanticBackgroundProjection {
    readonly keyword: string;
    readonly name: string;
    readonly description: string;
    readonly steps: readonly SemanticStepProjection[];
}

export interface SemanticRuleProjection {
    readonly keyword: string;
    readonly name: string;
    readonly description: string;
    readonly tags: readonly string[];
    readonly children: readonly {
        readonly background?: SemanticBackgroundProjection;
        readonly scenario?: SemanticScenarioProjection;
    }[];
}

export interface SemanticAstProjection {
    readonly comments: readonly string[];
    readonly feature?: {
        readonly language: string;
        readonly keyword: string;
        readonly name: string;
        readonly description: string;
        readonly tags: readonly string[];
        readonly children: readonly {
            readonly background?: SemanticBackgroundProjection;
            readonly scenario?: SemanticScenarioProjection;
            readonly rule?: SemanticRuleProjection;
        }[];
    };
}

export interface SemanticComparisonResult {
    readonly equivalent: boolean;
    readonly reason?: string;
}

/**
 * Checks whether a valid JSON string can be round-tripped through `JSON.parse` +
 * `JSON.stringify` without losing semantic fidelity:
 * - Rejects integers outside IEEE-754 safe bounds (`> Number.MAX_SAFE_INTEGER` or
 *   `< Number.MIN_SAFE_INTEGER`, e.g. 64-bit IDs like `9007199254740993`).
 * - Rejects JSON objects containing duplicate keys at the same nesting level.
 * - Rejects fractional/exponent numeric literals whose textual representation
 *   would change precision (e.g. `10.00` turning into `10`).
 */
export function isLosslessJsonForFormatting(rawJson: string): boolean {
    const src = rawJson;
    const len = src.length;
    let i = 0;

    const skipWs = () => {
        while (i < len && (src[i] === ' ' || src[i] === '\t' || src[i] === '\r' || src[i] === '\n')) {
            i++;
        }
    };

    const readString = (): string | null => {
        if (src[i] !== '"') {
            return null;
        }
        const start = i;
        i++;
        while (i < len) {
            const ch = src[i];
            if (ch === '\\') {
                i += 2;
                continue;
            }
            if (ch === '"') {
                i++;
                try {
                    return JSON.parse(src.slice(start, i)) as string;
                } catch {
                    return null;
                }
            }
            i++;
        }
        return null;
    };

    const parseValue = (): boolean => {
        skipWs();
        if (i >= len) {
            return false;
        }
        const ch = src[i];
        if (ch === '{') {
            i++;
            skipWs();
            const keys = new Set<string>();
            if (src[i] === '}') {
                i++;
                return true;
            }
            while (i < len) {
                skipWs();
                const key = readString();
                if (key === null) {
                    return false;
                }
                if (keys.has(key)) {
                    return false; // Duplicate object key would be silently dropped by JSON.parse
                }
                keys.add(key);
                skipWs();
                if (src[i] !== ':') {
                    return false;
                }
                i++;
                if (!parseValue()) {
                    return false;
                }
                skipWs();
                if (src[i] === ',') {
                    i++;
                    continue;
                }
                if (src[i] === '}') {
                    i++;
                    return true;
                }
                return false;
            }
            return false;
        }
        if (ch === '[') {
            i++;
            skipWs();
            if (src[i] === ']') {
                i++;
                return true;
            }
            while (i < len) {
                if (!parseValue()) {
                    return false;
                }
                skipWs();
                if (src[i] === ',') {
                    i++;
                    continue;
                }
                if (src[i] === ']') {
                    i++;
                    return true;
                }
                return false;
            }
            return false;
        }
        if (ch === '"') {
            return readString() !== null;
        }
        if (src.startsWith('true', i)) {
            i += 4;
            return true;
        }
        if (src.startsWith('false', i)) {
            i += 5;
            return true;
        }
        if (src.startsWith('null', i)) {
            i += 4;
            return true;
        }
        // Number token
        const numMatch = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(src.slice(i));
        if (!numMatch) {
            return false;
        }
        const token = numMatch[0];
        i += token.length;
        const parsedNum = Number(token);
        if (!Number.isFinite(parsedNum)) {
            return false;
        }
        // Reject unsafe integers (precision loss in IEEE-754 float64)
        if (/^-?\d+$/.test(token)) {
            if (!Number.isSafeInteger(parsedNum) || String(parsedNum) !== token) {
                return false;
            }
        } else if (String(parsedNum) !== token) {
            // Preserve exact decimal/scientific formatting (e.g. "10.00" or "1e-6")
            return false;
        }
        return true;
    };

    if (!parseValue()) {
        return false;
    }
    skipWs();
    return i === len;
}

function normalizeDescription(description: string | undefined): string {
    if (!description) {
        return '';
    }
    return description
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter((line, idx, arr) => {
            if (line !== '') {
                return true;
            }
            // Collapse consecutive blank lines inside descriptions to match layout normalization
            return idx > 0 && arr[idx - 1] !== '';
        })
        .join('\n')
        .trim();
}

function normalizeTags(tags: readonly Tag[] | undefined, sort: 'preserve' | 'alphabetical'): string[] {
    const names = (tags ?? []).map(t => t.name);
    return sort === 'alphabetical' ? [...names].sort() : names;
}

function normalizeTableRows(rows: readonly TableRow[] | undefined): string[][] {
    return (rows ?? []).map(row => (row.cells ?? []).map(cell => cell.value));
}

function normalizeDocString(
    docString: DocString | undefined,
    formatJson: 'tagged' | 'auto' | 'off'
): SemanticStepProjection['docString'] {
    if (!docString) {
        return undefined;
    }
    let content = docString.content;
    if (formatJson !== 'off' && content.trim().length > 0) {
        const isTagged = docString.mediaType?.trim().toLowerCase() === 'json';
        const isAuto = formatJson === 'auto';
        const looksJson = content.trim().startsWith('{') || content.trim().startsWith('[');
        if ((isTagged || (isAuto && !docString.mediaType && looksJson)) && isLosslessJsonForFormatting(content)) {
            try {
                content = JSON.stringify(JSON.parse(content), null, 2);
            } catch {
                // Keep original content
            }
        }
    }
    return {
        delimiter: docString.delimiter,
        mediaType: docString.mediaType,
        content
    };
}

function normalizeSteps(
    steps: readonly Step[] | undefined,
    formatJson: 'tagged' | 'auto' | 'off'
): SemanticStepProjection[] {
    return (steps ?? []).map(step => ({
        keyword: step.keyword,
        keywordType: step.keywordType,
        text: step.text,
        dataTable: step.dataTable ? normalizeTableRows(step.dataTable.rows) : undefined,
        docString: normalizeDocString(step.docString, formatJson)
    }));
}

function normalizeExamples(
    examples: readonly Examples[] | undefined,
    tagsSort: 'preserve' | 'alphabetical'
): SemanticExamplesProjection[] {
    return (examples ?? []).map(ex => ({
        keyword: ex.keyword,
        name: ex.name,
        description: normalizeDescription(ex.description),
        tags: normalizeTags(ex.tags, tagsSort),
        header: ex.tableHeader ? (ex.tableHeader.cells ?? []).map(c => c.value) : undefined,
        body: normalizeTableRows(ex.tableBody)
    }));
}

function normalizeBackground(
    bg: Background | undefined,
    formatJson: 'tagged' | 'auto' | 'off'
): SemanticBackgroundProjection | undefined {
    if (!bg) {
        return undefined;
    }
    return {
        keyword: bg.keyword,
        name: bg.name,
        description: normalizeDescription(bg.description),
        steps: normalizeSteps(bg.steps, formatJson)
    };
}

function normalizeScenario(
    sc: Scenario | undefined,
    tagsSort: 'preserve' | 'alphabetical',
    formatJson: 'tagged' | 'auto' | 'off'
): SemanticScenarioProjection | undefined {
    if (!sc) {
        return undefined;
    }
    return {
        keyword: sc.keyword,
        name: sc.name,
        description: normalizeDescription(sc.description),
        tags: normalizeTags(sc.tags, tagsSort),
        steps: normalizeSteps(sc.steps, formatJson),
        examples: normalizeExamples(sc.examples, tagsSort)
    };
}

function normalizeRule(
    rule: Rule | undefined,
    tagsSort: 'preserve' | 'alphabetical',
    formatJson: 'tagged' | 'auto' | 'off'
): SemanticRuleProjection | undefined {
    if (!rule) {
        return undefined;
    }
    return {
        keyword: rule.keyword,
        name: rule.name,
        description: normalizeDescription(rule.description),
        tags: normalizeTags(rule.tags, tagsSort),
        children: (rule.children ?? []).map(child => ({
            background: normalizeBackground(child.background, formatJson),
            scenario: normalizeScenario(child.scenario, tagsSort, formatJson)
        }))
    };
}

/**
 * Extracts a layout-independent semantic projection of a parsed Gherkin AST
 * covering feature metadata, comments, tags, Rules, Backgrounds, Scenarios,
 * Examples, step texts, unescaped DataTable cells, and DocString payloads.
 */
export function projectSemanticGherkinAst(
    doc: GherkinDocument,
    options?: SemanticComparisonOptions
): SemanticAstProjection {
    const tagsSort = options?.tagsSort ?? 'preserve';
    const formatJson = options?.formatJson ?? 'off';

    return {
        comments: (doc.comments ?? []).map(c => c.text.trim()),
        feature: doc.feature
            ? {
                  language: doc.feature.language,
                  keyword: doc.feature.keyword,
                  name: doc.feature.name,
                  description: normalizeDescription(doc.feature.description),
                  tags: normalizeTags(doc.feature.tags, tagsSort),
                  children: (doc.feature.children ?? []).map(child => ({
                      background: normalizeBackground(child.background, formatJson),
                      scenario: normalizeScenario(child.scenario, tagsSort, formatJson),
                      rule: normalizeRule(child.rule, tagsSort, formatJson)
                  }))
              }
            : undefined
    };
}

/**
 * Compares two Gherkin ASTs semantically to verify that formatting only altered
 * layout (whitespace, alignment, blank lines, and explicitly configured tag sorting
 * or lossless JSON pretty-printing).
 */
export function compareSemanticGherkinAst(
    beforeDoc: GherkinDocument,
    afterDoc: GherkinDocument,
    options?: SemanticComparisonOptions
): SemanticComparisonResult {
    const before = projectSemanticGherkinAst(beforeDoc, options);
    const after = projectSemanticGherkinAst(afterDoc, options);

    if (JSON.stringify(before.comments) !== JSON.stringify(after.comments)) {
        return {
            equivalent: false,
            reason: `Comments changed during formatting (before=${before.comments.length}, after=${after.comments.length}).`
        };
    }

    if (Boolean(before.feature) !== Boolean(after.feature)) {
        return {
            equivalent: false,
            reason: 'Feature presence changed during formatting.'
        };
    }

    if (!before.feature || !after.feature) {
        return { equivalent: true };
    }

    if (
        before.feature.language !== after.feature.language ||
        before.feature.keyword !== after.feature.keyword ||
        before.feature.name !== after.feature.name ||
        before.feature.description !== after.feature.description
    ) {
        return {
            equivalent: false,
            reason: 'Feature header, language, or description changed during formatting.'
        };
    }

    if (JSON.stringify(before.feature.tags) !== JSON.stringify(after.feature.tags)) {
        return {
            equivalent: false,
            reason: 'Feature tags changed during formatting.'
        };
    }

    if (before.feature.children.length !== after.feature.children.length) {
        return {
            equivalent: false,
            reason: `Feature child count changed (before=${before.feature.children.length}, after=${after.feature.children.length}).`
        };
    }

    if (JSON.stringify(before.feature.children) !== JSON.stringify(after.feature.children)) {
        return {
            equivalent: false,
            reason: 'Scenario, Rule, Background, Step, DataTable, Examples, or DocString semantic content changed during formatting.'
        };
    }

    return { equivalent: true };
}
