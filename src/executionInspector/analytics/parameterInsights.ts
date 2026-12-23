import {
    OUTLINE_SMALL_SAMPLE_THRESHOLD,
    OutlineParameterInsights,
    OutlineParameterInsightsOptions,
    OutlineParameterValueBucket,
    OutlineRowFilterOptions,
    ScenarioOutlineExamplesBlockResult,
    ScenarioOutlineResultsView,
    ScenarioOutlineRowResult,
    isFailureStatus
} from '../core';
import { classifyExecutionStatus, computePassRatePercent } from './statistics';

export interface FilteredOutlineRowEntry {
    block: ScenarioOutlineExamplesBlockResult;
    row: ScenarioOutlineRowResult;
    blockIndex: number;
    rowIndexInBlock: number;
}

export interface FilteredOutlineRowsResult {
    entries: FilteredOutlineRowEntry[];
    totalRows: number;
    unfilteredTotalRows: number;
    isFiltered: boolean;
}

function isSyntheticFallbackBlock(block: ScenarioOutlineExamplesBlockResult): boolean {
    const cols = Array.isArray(block.columns) ? block.columns : [];
    const rows = Array.isArray(block.rows) ? block.rows : [];
    return (
        cols.length === 1 &&
        cols[0] === 'Example' &&
        rows.length > 0 &&
        rows.every(r => Boolean(r && r.hasMissingMetadata))
    );
}

/**
 * Collects distinct structured parameter column names across all `Examples` blocks
 * in source order, skipping synthetic fallback-only `'Example'` headers when no
 * structured column metadata was recorded.
 */
export function extractOutlineParameterColumns(
    view: ScenarioOutlineResultsView | undefined | null
): string[] {
    if (!view || !Array.isArray(view.blocks)) {
        return [];
    }
    const seen = new Set<string>();
    const params: string[] = [];
    for (const block of view.blocks) {
        if (!block || isSyntheticFallbackBlock(block)) {
            continue;
        }
        const cols = Array.isArray(block.columns) ? block.columns : [];
        for (const rawCol of cols) {
            if (typeof rawCol !== 'string') {
                continue;
            }
            const trimmed = rawCol.trim();
            if (!trimmed || seen.has(trimmed)) {
                continue;
            }
            seen.add(trimmed);
            params.push(trimmed);
        }
    }
    return params;
}

/**
 * Applies the exact same `search` and `statusFilter` semantics used by the
 * Execution Inspector `Scenario Outline Results` table so parameter insights
 * reconcile strictly with the currently filtered rows.
 */
export function filterScenarioOutlineRows(
    view: ScenarioOutlineResultsView | undefined | null,
    filter?: OutlineRowFilterOptions
): FilteredOutlineRowsResult {
    if (!view || !Array.isArray(view.blocks)) {
        return {
            entries: [],
            totalRows: 0,
            unfilteredTotalRows: 0,
            isFiltered: false
        };
    }

    const q = typeof filter?.search === 'string' ? filter.search.trim().toLowerCase() : '';
    const stFilter = typeof filter?.statusFilter === 'string' && filter.statusFilter.trim().length > 0
        ? filter.statusFilter.trim().toLowerCase()
        : 'all';
    const hasFilter = Boolean(q || stFilter !== 'all');

    const entries: FilteredOutlineRowEntry[] = [];
    let unfilteredTotalRows = 0;

    for (let bIdx = 0; bIdx < view.blocks.length; bIdx++) {
        const block = view.blocks[bIdx];
        if (!block || !Array.isArray(block.rows)) {
            continue;
        }
        for (let rIdx = 0; rIdx < block.rows.length; rIdx++) {
            const row = block.rows[rIdx];
            if (!row) {
                continue;
            }
            unfilteredTotalRows++;
            if (stFilter !== 'all') {
                if (stFilter === 'failed') {
                    if (!isFailureStatus(row.status)) {
                        continue;
                    }
                } else if (row.status !== stFilter) {
                    continue;
                }
            }
            if (q) {
                const rowVals = Array.isArray(row.values) ? row.values.join(' ') : '';
                const groupName = typeof block.groupName === 'string' ? block.groupName : '';
                const lineTag = typeof row.line === 'number' && Number.isFinite(row.line) ? `L${row.line}` : '';
                const hay = `${groupName} ${row.status} ${lineTag} ${rowVals}`.toLowerCase();
                if (!hay.includes(q)) {
                    continue;
                }
            }
            entries.push({
                block,
                row,
                blockIndex: bIdx,
                rowIndexInBlock: rIdx
            });
        }
    }

    return {
        entries,
        totalRows: entries.length,
        unfilteredTotalRows,
        isFiltered: hasFilter && entries.length !== unfilteredTotalRows
    };
}

function readRowParameterValue(
    entry: FilteredOutlineRowEntry,
    parameterName: string,
    syntheticBlocks?: ReadonlySet<ScenarioOutlineExamplesBlockResult>,
    blockColIdxMap?: ReadonlyMap<ScenarioOutlineExamplesBlockResult, number>
): { state: 'present'; value: string } | { state: 'empty' } | { state: 'missing' } {
    if (syntheticBlocks ? syntheticBlocks.has(entry.block) : isSyntheticFallbackBlock(entry.block)) {
        return { state: 'missing' };
    }
    let colIdx = -1;
    const blockCols = Array.isArray(entry.block.columns) ? entry.block.columns : [];
    const rowCols = Array.isArray(entry.row.columns) && entry.row.columns.length > 0
        ? entry.row.columns
        : undefined;
    if (blockColIdxMap && blockColIdxMap.has(entry.block) && (!rowCols || rowCols.length === blockCols.length)) {
        colIdx = blockColIdxMap.get(entry.block)!;
    } else if (rowCols) {
        colIdx = rowCols.findIndex(col => typeof col === 'string' && col.trim() === parameterName);
    } else {
        colIdx = blockCols.findIndex(col => typeof col === 'string' && col.trim() === parameterName);
    }
    if (colIdx < 0) {
        return { state: 'missing' };
    }
    if (Array.isArray(entry.row.missingColumnIndices) && entry.row.missingColumnIndices.includes(colIdx)) {
        return { state: 'missing' };
    }
    const values = Array.isArray(entry.row.values) ? entry.row.values : [];
    if (colIdx >= values.length) {
        return { state: 'missing' };
    }
    const raw = values[colIdx];
    if (raw === undefined || raw === null) {
        return { state: 'missing' };
    }
    const strVal = String(raw);
    if (strVal.trim().length === 0) {
        return { state: 'empty' };
    }
    return { state: 'present', value: strVal };
}

function chooseDefaultParameter(
    availableParameters: string[],
    entries: FilteredOutlineRowEntry[],
    syntheticBlocks: ReadonlySet<ScenarioOutlineExamplesBlockResult>
): string | undefined {
    if (availableParameters.length === 0) {
        return undefined;
    }
    if (availableParameters.length === 1 || entries.length === 0) {
        return availableParameters[0];
    }
    for (const param of availableParameters) {
        const distinct = new Set<string>();
        for (const entry of entries) {
            const read = readRowParameterValue(entry, param, syntheticBlocks);
            if (read.state === 'present') {
                distinct.add(read.value);
                if (distinct.size > 1) {
                    return param;
                }
            }
        }
    }
    return availableParameters[0];
}

/**
 * Computes strictly descriptive, non-causal outcome counts grouped by a selected
 * `Scenario Outline` parameter across the active (filtered or full) row slice.
 *
 * Guarantees exact reconciliation:
 * `sum(buckets.map(b => b.total)) + missingRowCount === totalRows`.
 */
export function computeOutlineParameterInsights(
    view: ScenarioOutlineResultsView | undefined | null,
    options: OutlineParameterInsightsOptions = {}
): OutlineParameterInsights {
    const filtered = filterScenarioOutlineRows(view, options.filter);
    const availableParameters = extractOutlineParameterColumns(view);
    const syntheticBlocks = new Set<ScenarioOutlineExamplesBlockResult>();
    if (view && Array.isArray(view.blocks)) {
        for (const blk of view.blocks) {
            if (blk && isSyntheticFallbackBlock(blk)) {
                syntheticBlocks.add(blk);
            }
        }
    }

    if (availableParameters.length === 0) {
        const requested = typeof options.parameterName === 'string' && options.parameterName.trim().length > 0
            ? options.parameterName.trim()
            : undefined;
        return {
            availableParameters: [],
            selectedParameter: requested,
            parameterFound: false,
            totalRows: filtered.totalRows,
            unfilteredTotalRows: filtered.unfilteredTotalRows,
            isFiltered: filtered.isFiltered,
            coveredRowCount: 0,
            missingRowCount: filtered.totalRows,
            emptyValueRowCount: 0,
            distinctValueCount: 0,
            hasSmallSample: filtered.totalRows < OUTLINE_SMALL_SAMPLE_THRESHOLD,
            buckets: [],
            descriptiveNotice: filtered.totalRows === 0
                ? 'No Examples rows match the active filter.'
                : 'Structured parameter metadata was not recorded for these Examples rows.'
        };
    }

    const explicitParam = typeof options.parameterName === 'string' && options.parameterName.trim().length > 0
        ? options.parameterName.trim()
        : undefined;
    const selectedParameter = explicitParam ?? chooseDefaultParameter(availableParameters, filtered.entries, syntheticBlocks);
    const parameterFound = Boolean(selectedParameter && availableParameters.includes(selectedParameter));

    if (!selectedParameter || !parameterFound) {
        return {
            availableParameters,
            selectedParameter,
            parameterFound: false,
            totalRows: filtered.totalRows,
            unfilteredTotalRows: filtered.unfilteredTotalRows,
            isFiltered: filtered.isFiltered,
            coveredRowCount: 0,
            missingRowCount: filtered.totalRows,
            emptyValueRowCount: 0,
            distinctValueCount: 0,
            hasSmallSample: filtered.totalRows < OUTLINE_SMALL_SAMPLE_THRESHOLD,
            buckets: [],
            descriptiveNotice: `Parameter "${selectedParameter ?? ''}" is not present in this Scenario Outline. Observed counts require a matching Examples column.`
        };
    }

    const blockColIdxMap = new Map<ScenarioOutlineExamplesBlockResult, number>();
    if (view && Array.isArray(view.blocks)) {
        for (const blk of view.blocks) {
            if (!blk) {
                continue;
            }
            const cols = Array.isArray(blk.columns) ? blk.columns : [];
            blockColIdxMap.set(blk, cols.findIndex(col => typeof col === 'string' && col.trim() === selectedParameter));
        }
    }

    const bucketMap = new Map<string, OutlineParameterValueBucket>();
    let coveredRowCount = 0;
    let missingRowCount = 0;
    let emptyValueRowCount = 0;

    for (const entry of filtered.entries) {
        const read = readRowParameterValue(entry, selectedParameter, syntheticBlocks, blockColIdxMap);
        if (read.state !== 'present') {
            missingRowCount++;
            if (read.state === 'empty') {
                emptyValueRowCount++;
            }
            continue;
        }
        coveredRowCount++;
        let bucket = bucketMap.get(read.value);
        if (!bucket) {
            bucket = {
                value: read.value,
                total: 0,
                executed: 0,
                passed: 0,
                failed: 0,
                errored: 0,
                failedTotal: 0,
                skipped: 0,
                notExecuted: 0,
                unknown: 0,
                cancelled: 0,
                running: 0,
                pending: 0,
                isSmallSample: true,
                hasDuplicateValues: false,
                scenarioIds: []
            };
            bucketMap.set(read.value, bucket);
        }
        bucket.total++;
        bucket.scenarioIds.push(entry.row.scenarioId);
        switch (classifyExecutionStatus(entry.row.status)) {
            case 'passed':
                bucket.passed++;
                break;
            case 'failed':
                bucket.failed++;
                break;
            case 'errored':
                bucket.errored++;
                break;
            case 'skipped':
                bucket.skipped++;
                break;
            case 'not_executed':
                bucket.notExecuted++;
                break;
            case 'unknown':
                bucket.unknown++;
                break;
            case 'cancelled':
                bucket.cancelled++;
                break;
            case 'running':
                bucket.running++;
                break;
            case 'pending':
                bucket.pending++;
                break;
        }
    }

    const buckets: OutlineParameterValueBucket[] = Array.from(bucketMap.values())
        .map(b => {
            const failedTotal = b.failed + b.errored;
            const executed = b.passed + failedTotal;
            const passRatePercent = computePassRatePercent(b.passed, executed);
            const failRatePercent = computePassRatePercent(failedTotal, executed);
            return {
                ...b,
                failedTotal,
                executed,
                passRatePercent,
                failRatePercent,
                isSmallSample: b.total < OUTLINE_SMALL_SAMPLE_THRESHOLD,
                hasDuplicateValues: b.total > 1
            };
        })
        .sort((a, b) =>
            b.failedTotal - a.failedTotal ||
            b.total - a.total ||
            a.value.localeCompare(b.value)
        );

    const hasSmallSample =
        filtered.totalRows < OUTLINE_SMALL_SAMPLE_THRESHOLD ||
        buckets.some(b => b.isSmallSample);

    const noticeParts: string[] = [
        filtered.isFiltered
            ? `Descriptive outcome counts by "${selectedParameter}" across ${filtered.totalRows} of ${filtered.unfilteredTotalRows} filtered rows (observed counts only, not causal).`
            : `Descriptive outcome counts by "${selectedParameter}" across ${filtered.totalRows} row${filtered.totalRows === 1 ? '' : 's'} (observed counts only, not causal).`
    ];
    if (missingRowCount > 0) {
        noticeParts.push(
            `${missingRowCount} row${missingRowCount === 1 ? '' : 's'} missing "${selectedParameter}"${emptyValueRowCount > 0 ? ` (${emptyValueRowCount} blank)` : ''}.`
        );
    }
    if (filtered.totalRows > 0 && hasSmallSample) {
        noticeParts.push(`Small sample size (n < ${OUTLINE_SMALL_SAMPLE_THRESHOLD}) observed.`);
    }

    return {
        availableParameters,
        selectedParameter,
        parameterFound: true,
        totalRows: filtered.totalRows,
        unfilteredTotalRows: filtered.unfilteredTotalRows,
        isFiltered: filtered.isFiltered,
        coveredRowCount,
        missingRowCount,
        emptyValueRowCount,
        distinctValueCount: buckets.length,
        hasSmallSample,
        buckets,
        descriptiveNotice: noticeParts.join(' ')
    };
}
