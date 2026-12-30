import type { PytestBddCollectedItem } from './pytestBddCollection';
import { canonicalizeResourceUri } from '../utils/uriCanonicalizer';

/**
 * Pure `pytest-bdd` exact selection, duplicate-row mapping, include/exclude
 * reconciliation, and user `-k`/`-m` filter conflict analysis.
 *
 * Design invariants:
 * - Zero `vscode` imports (pure, deterministic, and directly unit-testable).
 * - Never broadens unresolved, stale, unbound, or ambiguous selections to a
 *   parent feature, outline, module, or directory.
 * - Preserves duplicate bindings (multiple Python functions binding one
 *   scenario/outline) and parametrized fixture multiplication explicitly.
 * - Preserves user `-k`/`-m` filters verbatim while rejecting stray positional
 *   path arguments in `additionalArguments` that could execute unrelated tests.
 */

export interface PytestBddOutlineRowSelectionInput {
    readonly columns: readonly string[];
    readonly values: readonly string[];
    /** 0-based index of this row across all Examples blocks of the Scenario Outline. */
    readonly rowIndexInOutline: number;
    /** Total number of Examples rows across all Examples blocks of the Scenario Outline. */
    readonly totalOutlineRows?: number;
    /** 0-based occurrence index among rows with identical cell values in the same outline. */
    readonly duplicateOccurrenceIndex?: number;
    /** Total count of rows sharing these exact cell values in the same outline. */
    readonly totalDuplicateOccurrences?: number;
}

export interface PytestBddRowResolutionResult {
    readonly status: 'resolved' | 'ambiguous' | 'unmatched';
    readonly items: readonly PytestBddCollectedItem[];
    /** Number of distinct Python test functions binding this outline row. */
    readonly bindingCount: number;
    /** Maximum invocations per binding caused by parametrized non-example fixtures (`>= 1`). */
    readonly fixtureMultiplicationFactor: number;
    /** True when parametrized fixtures multiply a single Gherkin row into multiple pytest invocations. */
    readonly multipliedByFixtures: boolean;
    readonly reason?: string;
}

export interface PytestBddSelectionTargetInput {
    readonly id: string;
    readonly label: string;
    readonly frameworkId: 'behave' | 'pytest-bdd' | 'ambiguous';
    readonly projectRootCanonicalUri?: string;
    readonly state?: 'collected' | 'static_uncollected' | 'unbound' | 'collection_error';
    readonly runnable: boolean;
    readonly nonRunnableReason?: string;
    readonly collectedNodeIds: readonly string[];
    readonly stale?: boolean;
    readonly fixtureMultiplicationFactor?: number;
}

export type PytestBddSelectionBlockReasonCode =
    | 'empty_selection'
    | 'ambiguous'
    | 'unbound'
    | 'uncollected'
    | 'collection_error'
    | 'stale'
    | 'exclude_conflict'
    | 'unresolved';

export type PytestBddSelectionPlanResult =
    | {
          readonly ok: true;
          readonly nodeIds: readonly string[];
          readonly excludedNodeIds: readonly string[];
          readonly fixtureMultipliedTargetIds: readonly string[];
      }
    | {
          readonly ok: false;
          readonly reasonCode: PytestBddSelectionBlockReasonCode;
          readonly reason: string;
          readonly blockedTargetIds: readonly string[];
          readonly staleRootCanonicalUris: readonly string[];
      };

export interface PytestActiveUserFilter {
    readonly flag: '-k' | '-m';
    readonly expression: string;
}

export interface PytestUserFilterInspection {
    readonly activeFilters: readonly PytestActiveUserFilter[];
    readonly strayPositionalArgs: readonly string[];
    readonly staticConflicts: readonly string[];
}

/**
 * Validates that a Gherkin `Examples:` row has a non-empty, unique, complete
 * header list whose length matches its cell values.
 */
function validateOutlineRowSchema(
    columns: readonly string[],
    values: readonly string[]
): { readonly valid: true } | { readonly valid: false; readonly reason: string } {
    if (columns.length === 0) {
        return {
            valid: false,
            reason: 'Examples row has no header columns; refusing to match or broaden execution scope.'
        };
    }
    if (columns.length !== values.length) {
        return {
            valid: false,
            reason:
                `Examples row has mismatched column/value counts (${columns.length} column(s) vs ${values.length} value(s)); ` +
                'refusing to match or broaden execution scope.'
        };
    }
    const seen = new Set<string>();
    for (const col of columns) {
        if (typeof col !== 'string' || col.trim().length === 0) {
            return {
                valid: false,
                reason: 'Examples row has an empty or incomplete header column; refusing to match or broaden execution scope.'
            };
        }
        if (seen.has(col)) {
            return {
                valid: false,
                reason: `Examples row has duplicate header column "${col}"; refusing to match or broaden execution scope.`
            };
        }
        seen.add(col);
    }
    return { valid: true };
}

/**
 * Normalizes a Gherkin Examples row into a stable value key for counting
 * duplicate occurrences across one or more `Examples:` blocks.
 * Valid rows are sorted canonically by column name so identical semantic
 * `column -> value` maps with reordered columns share the same duplicate key.
 */
export function buildOutlineRowValueKey(
    columns: readonly string[],
    values: readonly string[]
): string {
    if (validateOutlineRowSchema(columns, values).valid) {
        const canonicalPairs: Array<[string, string]> = columns.map((col, idx) => [col, values[idx]]);
        canonicalPairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
        return JSON.stringify(canonicalPairs.map(([col, val]) => `${col}=${val}`));
    }
    const pairs: string[] = [];
    const len = Math.max(columns.length, values.length);
    for (let i = 0; i < len; i++) {
        const col = columns[i] ?? `col${i + 1}`;
        const val = values[i] ?? '';
        pairs.push(`${col}=${val}`);
    }
    return JSON.stringify(pairs);
}

/**
 * Checks whether a collected pytest item's `_pytest_bdd_example` parameter map
 * matches a specific Gherkin `Examples:` row's full schema and exact values.
 * Requires complete own-property key equality (no missing/extra columns),
 * valid matching lengths, unique non-empty headers, and exact string values
 * independent of column position.
 */
export function exampleParamsMatchOutlineRow(
    exampleParams: Readonly<Record<string, string>> | undefined,
    columns: readonly string[],
    values: readonly string[]
): boolean {
    if (!exampleParams || typeof exampleParams !== 'object') {
        return false;
    }
    if (!validateOutlineRowSchema(columns, values).valid) {
        return false;
    }
    const keys = Object.keys(exampleParams);
    if (keys.length !== columns.length) {
        return false;
    }
    for (let i = 0; i < columns.length; i++) {
        const col = columns[i];
        if (!Object.prototype.hasOwnProperty.call(exampleParams, col)) {
            return false;
        }
        if (typeof exampleParams[col] !== 'string' || exampleParams[col] !== values[i]) {
            return false;
        }
    }
    return true;
}

/**
 * Resolves the exact collected pytest items for a single Scenario Outline
 * `Examples:` row, handling:
 * - Duplicate bindings (multiple Python test functions binding the same outline)
 * - Duplicate Examples rows (identical cell values distinguished by occurrence index)
 * - Parametrized fixtures multiplying a single Gherkin row into N pytest invocations
 * - Ambiguity refusal (when collected multiplicity does not align cleanly with
 *   duplicate occurrences or positional fallback cannot be proven exact)
 */
export function resolvePytestBddRowItems(
    scenarioCollectedItems: readonly PytestBddCollectedItem[],
    exampleRow: PytestBddOutlineRowSelectionInput
): PytestBddRowResolutionResult {
    if (scenarioCollectedItems.length === 0) {
        return Object.freeze({
            status: 'unmatched',
            items: Object.freeze([]),
            bindingCount: 0,
            fixtureMultiplicationFactor: 0,
            multipliedByFixtures: false,
            reason: 'No collected pytest-bdd nodeids match this Scenario Outline.'
        });
    }

    // Group collected items by distinct Python binding `(module, functionName)` so
    // duplicate bindings never corrupt duplicate-row slicing or fixture multiplicity.
    const bindingGroups = new Map<string, PytestBddCollectedItem[]>();
    for (const item of scenarioCollectedItems) {
        const moduleKey = item.moduleCanonicalUri || item.modulePath || item.moduleRelPath || '';
        const fnKey = item.functionName || '';
        const key = `${moduleKey}::${fnKey}`;
        let list = bindingGroups.get(key);
        if (!list) {
            list = [];
            bindingGroups.set(key, list);
        }
        list.push(item);
    }

    // Refuse malformed, truncated, empty-header, or duplicate-header Examples rows
    // up front so they never match partially or fall through to positional slicing.
    const schemaCheck = validateOutlineRowSchema(exampleRow.columns, exampleRow.values);
    if (!schemaCheck.valid) {
        return Object.freeze({
            status: 'ambiguous',
            items: Object.freeze([]),
            bindingCount: bindingGroups.size,
            fixtureMultiplicationFactor: 0,
            multipliedByFixtures: false,
            reason: schemaCheck.reason
        });
    }

    const totalDupes = Math.max(1, exampleRow.totalDuplicateOccurrences ?? 1);
    const dupeIndex = Math.max(0, exampleRow.duplicateOccurrenceIndex ?? 0);
    const resolvedItems: PytestBddCollectedItem[] = [];
    let matchedBindings = 0;
    let maxFixtureFactor = 1;
    let hasParametrizedFixture = false;

    for (const groupItems of bindingGroups.values()) {
        const itemsWithParams = groupItems.filter(i => i.exampleParams !== undefined);
        const itemsWithoutParams = groupItems.filter(i => i.exampleParams === undefined);
        const hasEmptyParamsObject = itemsWithParams.some(i => Object.keys(i.exampleParams!).length === 0);
        if ((itemsWithParams.length > 0 && itemsWithoutParams.length > 0) || hasEmptyParamsObject) {
            return Object.freeze({
                status: 'ambiguous',
                items: Object.freeze([]),
                bindingCount: bindingGroups.size,
                fixtureMultiplicationFactor: 0,
                multipliedByFixtures: false,
                reason:
                    `Examples row #${exampleRow.rowIndexInOutline + 1} cannot be mapped because collected pytest-bdd items have partial or empty parameter metadata. ` +
                    'Refusing to broaden execution scope.'
            });
        }

        const valueMatches = groupItems.filter(item =>
            exampleParamsMatchOutlineRow(item.exampleParams, exampleRow.columns, exampleRow.values)
        );

        if (valueMatches.length > 0) {
            const withExampleIndex = valueMatches.filter(i => i.exampleIndex !== undefined);
            if (withExampleIndex.length > 0) {
                if (withExampleIndex.length !== valueMatches.length) {
                    return Object.freeze({
                        status: 'ambiguous',
                        items: Object.freeze([]),
                        bindingCount: bindingGroups.size,
                        fixtureMultiplicationFactor: 0,
                        multipliedByFixtures: false,
                        reason:
                            `Examples row #${exampleRow.rowIndexInOutline + 1} has partial exampleIndex metadata across collected items. ` +
                            'Refresh Testing Explorer to recollect exact pytest-bdd metadata.'
                    });
                }
                if (!Number.isInteger(exampleRow.rowIndexInOutline) || exampleRow.rowIndexInOutline < 0) {
                    return Object.freeze({
                        status: 'ambiguous',
                        items: Object.freeze([]),
                        bindingCount: bindingGroups.size,
                        fixtureMultiplicationFactor: 0,
                        multipliedByFixtures: false,
                        reason:
                            `Examples row index #${exampleRow.rowIndexInOutline + 1} is invalid for exampleIndex resolution. ` +
                            'Refresh Testing Explorer to recollect.'
                    });
                }
                const exactByIndex = valueMatches.filter(
                    i => i.exampleIndex === exampleRow.rowIndexInOutline
                );
                if (exactByIndex.length === 0) {
                    continue;
                }
                if (
                    exactByIndex.length > 1 &&
                    exactByIndex.every(i => i.nonExampleParamNames.length === 0)
                ) {
                    return Object.freeze({
                        status: 'ambiguous',
                        items: Object.freeze([]),
                        bindingCount: bindingGroups.size,
                        fixtureMultiplicationFactor: 0,
                        multipliedByFixtures: false,
                        reason:
                            `Examples row #${exampleRow.rowIndexInOutline + 1} matched ${exactByIndex.length} collected pytest nodeids with identical exampleIndex and no parametrized fixtures. ` +
                            'Refresh Testing Explorer to recollect before running.'
                    });
                }
                matchedBindings++;
                if (exactByIndex.length > maxFixtureFactor) {
                    maxFixtureFactor = exactByIndex.length;
                }
                if (
                    exactByIndex.length > 1 ||
                    exactByIndex.some(i => i.nonExampleParamNames.length > 0)
                ) {
                    hasParametrizedFixture = true;
                }
                resolvedItems.push(...exactByIndex);
                continue;
            }

            if (totalDupes > 1) {
                const hasParametrizedFixtures =
                    valueMatches.length > totalDupes ||
                    valueMatches.some(i => i.nonExampleParamNames.length > 0);
                if (hasParametrizedFixtures) {
                    return Object.freeze({
                        status: 'ambiguous',
                        items: Object.freeze([]),
                        bindingCount: bindingGroups.size,
                        fixtureMultiplicationFactor: 0,
                        multipliedByFixtures: false,
                        reason:
                            `Cannot unambiguously map duplicate Examples row #${dupeIndex + 1} of ${totalDupes} across parametrized fixtures without a verifiable exampleIndex. ` +
                            'Refresh Testing Explorer to recollect pytest-bdd scenarios before running.'
                    });
                }
                if (valueMatches.length !== totalDupes) {
                    return Object.freeze({
                        status: 'ambiguous',
                        items: Object.freeze([]),
                        bindingCount: bindingGroups.size,
                        fixtureMultiplicationFactor: 0,
                        multipliedByFixtures: false,
                        reason:
                            `Cannot unambiguously map duplicate Examples row #${dupeIndex + 1} of ${totalDupes} ` +
                            `(${valueMatches.length} collected pytest nodeid(s) for ${totalDupes} duplicate rows). ` +
                            'Refresh Testing Explorer or adjust active pytest filters before running.'
                    });
                }
                const singleMatch = valueMatches[dupeIndex];
                if (!singleMatch) {
                    return Object.freeze({
                        status: 'ambiguous',
                        items: Object.freeze([]),
                        bindingCount: bindingGroups.size,
                        fixtureMultiplicationFactor: 0,
                        multipliedByFixtures: false,
                        reason: `Duplicate Examples row #${dupeIndex + 1} could not be mapped cleanly; refusing to broaden scope.`
                    });
                }
                matchedBindings++;
                resolvedItems.push(singleMatch);
                continue;
            }

            // Unique row values in the outline: if duplicateOccurrenceIndex was NOT supplied
            // by a legacy caller that still had duplicate rows in the outline, detect when
            // valueMatches > 1 WITHOUT nonExampleParamNames (meaning duplicate rows without
            // fixture parametrization!) and use deterministic rowIndexInOutline slicing.
            if (
                exampleRow.totalDuplicateOccurrences === undefined &&
                valueMatches.length > 1 &&
                valueMatches.every(i => i.nonExampleParamNames.length === 0)
            ) {
                const sameBefore = groupItems.filter(
                    (item, idx) =>
                        idx < exampleRow.rowIndexInOutline &&
                        exampleParamsMatchOutlineRow(item.exampleParams, exampleRow.columns, exampleRow.values)
                ).length;
                if (sameBefore < valueMatches.length) {
                    matchedBindings++;
                    resolvedItems.push(valueMatches[sameBefore]);
                    continue;
                }
                return Object.freeze({
                    status: 'ambiguous',
                    items: Object.freeze([]),
                    bindingCount: bindingGroups.size,
                    fixtureMultiplicationFactor: 0,
                    multipliedByFixtures: false,
                    reason: 'Duplicate Examples row index exceeded collected matches; refusing to broaden scope.'
                });
            }

            matchedBindings++;
            if (valueMatches.length > maxFixtureFactor) {
                maxFixtureFactor = valueMatches.length;
            }
            if (valueMatches.length > 1 || valueMatches.some(i => i.nonExampleParamNames.length > 0)) {
                hasParametrizedFixture = true;
            }
            resolvedItems.push(...valueMatches);
            continue;
        }

        // Positional fallback ONLY when every collected item in this binding group is an
        // outline item lacking `exampleParams` AND `totalOutlineRows` + `rowIndexInOutline`
        // prove an exact alignment without fixture-ordering ambiguity.
        const allOutlineNoParams = groupItems.every(i => i.isOutline && i.exampleParams === undefined);
        if (!allOutlineNoParams) {
            continue;
        }

        const posWithIndex = groupItems.filter(i => i.exampleIndex !== undefined);
        if (posWithIndex.length > 0) {
            if (posWithIndex.length !== groupItems.length) {
                return Object.freeze({
                    status: 'ambiguous',
                    items: Object.freeze([]),
                    bindingCount: bindingGroups.size,
                    fixtureMultiplicationFactor: 0,
                    multipliedByFixtures: false,
                    reason:
                        `Examples row #${exampleRow.rowIndexInOutline + 1} has partial exampleIndex metadata. ` +
                        'Refresh Testing Explorer to recollect.'
                });
            }
            const exactPos = groupItems.filter(i => i.exampleIndex === exampleRow.rowIndexInOutline);
            if (exactPos.length > 0) {
                matchedBindings++;
                if (exactPos.length > maxFixtureFactor) {
                    maxFixtureFactor = exactPos.length;
                }
                if (exactPos.length > 1 || exactPos.some(i => i.nonExampleParamNames.length > 0)) {
                    hasParametrizedFixture = true;
                }
                resolvedItems.push(...exactPos);
            }
            continue;
        }

        const totalRows = exampleRow.totalOutlineRows;
        if (
            totalRows === undefined ||
            !Number.isInteger(totalRows) ||
            totalRows <= 0 ||
            !Number.isInteger(exampleRow.rowIndexInOutline) ||
            exampleRow.rowIndexInOutline < 0 ||
            exampleRow.rowIndexInOutline >= totalRows ||
            groupItems.length < totalRows ||
            groupItems.length % totalRows !== 0
        ) {
            return Object.freeze({
                status: 'ambiguous',
                items: Object.freeze([]),
                bindingCount: bindingGroups.size,
                fixtureMultiplicationFactor: 0,
                multipliedByFixtures: false,
                reason:
                    `Cannot map Examples row #${exampleRow.rowIndexInOutline + 1} positionally ` +
                    `(${groupItems.length} collected item(s) for ${totalRows ?? 'unknown'} outline rows without parameter metadata). ` +
                    'Refusing to broaden execution scope.'
            });
        }
        const perRow = groupItems.length / totalRows;
        if (
            totalRows > 1 &&
            (perRow > 1 || groupItems.some(i => i.nonExampleParamNames.length > 0))
        ) {
            return Object.freeze({
                status: 'ambiguous',
                items: Object.freeze([]),
                bindingCount: bindingGroups.size,
                fixtureMultiplicationFactor: 0,
                multipliedByFixtures: false,
                reason:
                    `Cannot safely map Examples row #${exampleRow.rowIndexInOutline + 1} positionally across parametrized fixtures without exampleIndex metadata. ` +
                    'Refresh Testing Explorer to recollect.'
            });
        }
        const start = exampleRow.rowIndexInOutline * perRow;
        const slice = groupItems.slice(start, start + perRow);
        if (slice.length !== perRow) {
            return Object.freeze({
                status: 'ambiguous',
                items: Object.freeze([]),
                bindingCount: bindingGroups.size,
                fixtureMultiplicationFactor: 0,
                multipliedByFixtures: false,
                reason: `Examples row #${exampleRow.rowIndexInOutline + 1} positional slice was incomplete; refusing to broaden scope.`
            });
        }
        matchedBindings++;
        if (perRow > maxFixtureFactor) {
            maxFixtureFactor = perRow;
        }
        if (perRow > 1) {
            hasParametrizedFixture = true;
        }
        resolvedItems.push(...slice);
    }

    if (resolvedItems.length === 0) {
        return Object.freeze({
            status: 'unmatched',
            items: Object.freeze([]),
            bindingCount: 0,
            fixtureMultiplicationFactor: 0,
            multipliedByFixtures: false,
            reason: `Examples row #${exampleRow.rowIndexInOutline + 1} did not match any collected pytest-bdd nodeid.`
        });
    }

    return Object.freeze({
        status: 'resolved',
        items: Object.freeze(resolvedItems),
        bindingCount: matchedBindings,
        fixtureMultiplicationFactor: maxFixtureFactor,
        multipliedByFixtures: hasParametrizedFixture || maxFixtureFactor > 1
    });
}

/**
 * Builds a deterministic project-scoped key for a pytest `nodeid` so identical
 * relative nodeids across independent roots (e.g. `file:///A` vs `file:///B`)
 * never collide during exclusion matching, deduplication, or result lookup.
 *
 * The raw pytest `nodeid` passed to the pytest CLI must remain untouched.
 */
export function buildScopedPytestNodeKey(
    projectRootCanonicalUri: string | undefined,
    nodeid: string
): string {
    const trimmedNodeId = nodeid.trim();
    const rawRoot = projectRootCanonicalUri?.trim() ?? '';
    const canonicalRoot = rawRoot ? canonicalizeResourceUri(rawRoot) : '';
    return `${canonicalRoot}\0${trimmedNodeId}`;
}

/**
 * Resolves an exact, verified set of pytest `nodeid`s for an included/excluded
 * selection of `pytest-bdd` TestItems. Refuses stale, unbound, uncollected,
 * ambiguous, or include/exclude-colliding selections instead of broadening scope.
 */
export function resolvePytestBddSelectionPlan(options: {
    readonly includedTargets: readonly PytestBddSelectionTargetInput[];
    readonly excludedTargets?: readonly PytestBddSelectionTargetInput[];
    readonly staleRootCanonicalUris?: ReadonlySet<string>;
}): PytestBddSelectionPlanResult {
    const { includedTargets, excludedTargets = [], staleRootCanonicalUris } = options;

    if (includedTargets.length === 0) {
        return Object.freeze({
            ok: false,
            reasonCode: 'empty_selection',
            reason: 'No pytest-bdd test items were selected for execution.',
            blockedTargetIds: Object.freeze([]),
            staleRootCanonicalUris: Object.freeze([])
        });
    }

    const staleRoots = new Set<string>();
    const blockedIds: string[] = [];
    let firstReasonCode: PytestBddSelectionBlockReasonCode | undefined;
    let firstReason: string | undefined;

    for (const target of includedTargets) {
        const isRootStale = Boolean(
            target.stale ||
                (target.projectRootCanonicalUri &&
                    staleRootCanonicalUris?.has(target.projectRootCanonicalUri))
        );
        if (isRootStale) {
            if (target.projectRootCanonicalUri) {
                staleRoots.add(target.projectRootCanonicalUri);
            }
            blockedIds.push(target.id);
            if (!firstReasonCode) {
                firstReasonCode = 'stale';
                firstReason = `Collected pytest-bdd nodeids for "${target.label}" are stale after workspace edits. Recollection is required before running.`;
            }
            continue;
        }

        if (target.frameworkId === 'ambiguous') {
            blockedIds.push(target.id);
            if (!firstReasonCode) {
                firstReasonCode = 'ambiguous';
                firstReason =
                    target.nonRunnableReason ||
                    `Cannot run "${target.label}" while BDD framework ownership is ambiguous.`;
            }
            continue;
        }

        if (!target.runnable || target.collectedNodeIds.length === 0) {
            blockedIds.push(target.id);
            if (!firstReasonCode) {
                if (target.state === 'unbound') {
                    firstReasonCode = 'unbound';
                } else if (target.state === 'collection_error') {
                    firstReasonCode = 'collection_error';
                } else if (target.state === 'static_uncollected') {
                    firstReasonCode = 'uncollected';
                } else {
                    firstReasonCode = 'unresolved';
                }
                firstReason =
                    target.nonRunnableReason ||
                    `Cannot resolve exact pytest-bdd nodeids for "${target.label}". Refusing to broaden execution scope.`;
            }
        }
    }

    if (blockedIds.length > 0 && firstReasonCode && firstReason) {
        return Object.freeze({
            ok: false,
            reasonCode: firstReasonCode,
            reason: firstReason,
            blockedTargetIds: Object.freeze(blockedIds),
            staleRootCanonicalUris: Object.freeze(Array.from(staleRoots))
        });
    }

    const excludedSet = new Set<string>();
    for (const ex of excludedTargets) {
        for (const nid of ex.collectedNodeIds) {
            if (nid.trim()) {
                excludedSet.add(buildScopedPytestNodeKey(ex.projectRootCanonicalUri, nid));
            }
        }
    }

    const finalNodeIds: string[] = [];
    const seen = new Set<string>();
    const excludedApplied: string[] = [];
    const excludedAppliedKeys = new Set<string>();
    const fixtureMultipliedIds: string[] = [];

    for (const target of includedTargets) {
        if ((target.fixtureMultiplicationFactor ?? 1) > 1) {
            fixtureMultipliedIds.push(target.id);
        }
        for (const raw of target.collectedNodeIds) {
            const nid = raw.trim();
            if (!nid) {
                continue;
            }
            const scopedKey = buildScopedPytestNodeKey(target.projectRootCanonicalUri, nid);
            if (excludedSet.has(scopedKey)) {
                if (!excludedAppliedKeys.has(scopedKey)) {
                    excludedAppliedKeys.add(scopedKey);
                    excludedApplied.push(nid);
                }
                continue;
            }
            if (!seen.has(scopedKey)) {
                seen.add(scopedKey);
                finalNodeIds.push(nid);
            }
        }
    }

    if (finalNodeIds.length === 0) {
        return Object.freeze({
            ok: false,
            reasonCode: 'exclude_conflict',
            reason:
                excludedApplied.length > 0
                    ? 'All selected pytest-bdd nodeids were excluded by the test run exclusions; nothing remains to run.'
                    : 'No verified pytest-bdd nodeids remained after resolving selection.',
            blockedTargetIds: Object.freeze(includedTargets.map(t => t.id)),
            staleRootCanonicalUris: Object.freeze([])
        });
    }

    return Object.freeze({
        ok: true,
        nodeIds: Object.freeze(finalNodeIds),
        excludedNodeIds: Object.freeze(excludedApplied),
        fixtureMultipliedTargetIds: Object.freeze(fixtureMultipliedIds)
    });
}

/**
 * Known pytest CLI flags that consume the immediately following argv token as
 * their option value (so that value is not misclassified as a stray positional path).
 */
const PYTEST_VALUE_FLAGS = new Set<string>([
    '-k',
    '-m',
    '-c',
    '--config-file',
    '-o',
    '--override-ini',
    '-p',
    '-n',
    '--numprocesses',
    '--dist',
    '-W',
    '--pythonwarnings',
    '--rootdir',
    '--basetemp',
    '--confcutdir',
    '--ignore',
    '--ignore-glob',
    '--deselect',
    '--tb',
    '--capture',
    '--show-capture',
    '--color',
    '--code-highlight',
    '--maxfail',
    '--durations',
    '--durations-min',
    '--junitxml',
    '--junit-prefix',
    '--log-level',
    '--log-format',
    '--log-date-format',
    '--log-cli-level',
    '--log-cli-format',
    '--log-cli-date-format',
    '--log-file',
    '--log-file-level',
    '--log-file-format',
    '--log-file-date-format',
    '--lfnf',
    '--last-failed-no-failures',
    '--verbosity',
    '--assert',
    '--import-mode',
    '--doctest-glob',
    '--doctest-report',
    '--timeout',
    '--timeout-method',
    '--cov',
    '--cov-report',
    '--cov-config',
    '--cov-fail-under',
    '--html',
    '--reruns',
    '--reruns-delay',
    '-r',
    '--pastebin',
    '--result-log'
]);

/**
 * Inspects user-supplied pytest `additionalArguments`:
 * - Extracts active `-k` and `-m` filters (preserving them untouched).
 * - Flags stray positional arguments that would broaden pytest execution beyond
 *   the exact collected BDD `nodeid`s passed after `--`.
 * - Optionally checks simple single-token `-k` / `-m` filters against targeted
 *   collected items to warn about obvious pre-run filter conflicts.
 */
export function inspectPytestUserFilters(
    additionalArguments: readonly string[] | undefined,
    collectedItems?: readonly PytestBddCollectedItem[],
    targetNodeIds?: readonly string[]
): PytestUserFilterInspection {
    const args = additionalArguments ?? [];
    const activeFilters: PytestActiveUserFilter[] = [];
    const strayPositionalArgs: string[] = [];

    for (let i = 0; i < args.length; i++) {
        const token = String(args[i] ?? '').trim();
        if (!token) {
            continue;
        }
        if (token === '--') {
            // Everything after `--` in additionalArguments would be positional targets!
            for (let j = i + 1; j < args.length; j++) {
                const rest = String(args[j] ?? '').trim();
                if (rest) {
                    strayPositionalArgs.push(rest);
                }
            }
            break;
        }
        if (token === '-k' || token === '-m') {
            const next = i + 1 < args.length ? String(args[i + 1] ?? '').trim() : '';
            if (next) {
                activeFilters.push({ flag: token, expression: next });
                i++;
            }
            continue;
        }
        if (token.startsWith('-k=')) {
            const expr = token.slice(3).trim();
            if (expr) {
                activeFilters.push({ flag: '-k', expression: expr });
            }
            continue;
        }
        if (token.startsWith('-m=')) {
            const expr = token.slice(3).trim();
            if (expr) {
                activeFilters.push({ flag: '-m', expression: expr });
            }
            continue;
        }
        if (token.startsWith('-')) {
            // Skip value for known two-token option flags when not using `=`
            if (!token.includes('=') && PYTEST_VALUE_FLAGS.has(token) && i + 1 < args.length) {
                i++;
            }
            continue;
        }
        strayPositionalArgs.push(token);
    }

    const staticConflicts: string[] = [];
    if (activeFilters.length > 0 && collectedItems && collectedItems.length > 0) {
        const targetSet = targetNodeIds && targetNodeIds.length > 0 ? new Set(targetNodeIds) : undefined;
        const scopedItems = targetSet
            ? collectedItems.filter(item => targetSet.has(item.nodeid))
            : collectedItems;

        if (scopedItems.length > 0) {
            for (const filter of activeFilters) {
                const expr = filter.expression.trim();
                // Only evaluate simple single-identifier expressions statically; let pytest evaluate boolean expressions.
                if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(expr)) {
                    continue;
                }
                if (filter.flag === '-m') {
                    const anyHasMarker = scopedItems.some(item =>
                        item.markers.some(m => m === expr) || item.tags.some(t => t.replace(/^@/, '') === expr)
                    );
                    if (!anyHasMarker) {
                        staticConflicts.push(
                            `User filter "-m ${expr}" does not match markers on any of the ${scopedItems.length} selected pytest-bdd nodeid(s).`
                        );
                    }
                } else if (filter.flag === '-k') {
                    const needle = expr.toLowerCase();
                    const anyMatchesKeyword = scopedItems.some(
                        item =>
                            item.nodeid.toLowerCase().includes(needle) ||
                            (item.callspecId?.toLowerCase().includes(needle) ?? false) ||
                            item.markers.some(m => m.toLowerCase().includes(needle))
                    );
                    if (!anyMatchesKeyword) {
                        staticConflicts.push(
                            `User filter "-k ${expr}" does not match any of the ${scopedItems.length} selected pytest-bdd nodeid(s).`
                        );
                    }
                }
            }
        }
    }

    return Object.freeze({
        activeFilters: Object.freeze(activeFilters),
        strayPositionalArgs: Object.freeze(strayPositionalArgs),
        staticConflicts: Object.freeze(staticConflicts)
    });
}

/**
 * Formats an actionable conflict message when user `-k` / `-m` filters deselect
 * targeted pytest-bdd nodeids during execution (e.g. exit code 5 or partial deselection).
 */
export function buildPytestFilterConflictMessage(options: {
    readonly activeFilters: readonly PytestActiveUserFilter[];
    readonly requestedNodeCount: number;
    readonly deselectedBddCount: number;
    readonly executedBddCount: number;
}): string {
    const filterList = options.activeFilters.map(f => `${f.flag} ${JSON.stringify(f.expression)}`).join(', ');
    if (options.executedBddCount === 0) {
        return (
            `User pytest filter (${filterList}) deselected all ${options.requestedNodeCount} selected pytest-bdd target(s)` +
            (options.deselectedBddCount > 0 ? ` (${options.deselectedBddCount} deselected)` : '') +
            '. Adjust or remove the conflicting -k/-m filter in gherkinPowerTools.pytest.additionalArguments.'
        );
    }
    return (
        `User pytest filter (${filterList}) deselected ${options.deselectedBddCount} of ${options.requestedNodeCount} ` +
        `selected pytest-bdd target(s) (${options.executedBddCount} executed).`
    );
}
