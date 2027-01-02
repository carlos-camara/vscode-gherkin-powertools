'use strict';

const fs = require('fs');
const path = require('path');

const MAX_DISCARDED_SAMPLES = 20;
const MAX_MISSING_MAP_SAMPLES = 10;
const METRIC_NAMES = ['lines', 'statements', 'functions', 'branches'];

/**
 * Classifies a coverage source path into either a retained production source
 * under `src/` (with canonical repo-relative key `src/...`) or a discarded
 * category so callers retain actionable diagnostics.
 */
function classifySourceFile(filePath) {
    if (typeof filePath !== 'string' || !filePath.trim()) {
        return { kept: false, reason: 'invalid-path', normalizedPath: '' };
    }
    const normalized = filePath.trim().replace(/\\/g, '/');

    if (/(?:^|\/)node_modules\//.test(normalized)) {
        return { kept: false, reason: 'dependency', normalizedPath: normalized };
    }
    if (/(?:^|\/)src\/test\//.test(normalized)) {
        return { kept: false, reason: 'test-file', normalizedPath: normalized };
    }
    if (/(?:^|\/)(?:dist|out)\//.test(normalized)) {
        return { kept: false, reason: 'build-output', normalizedPath: normalized };
    }
    if (/(?:^|\/)scripts\//.test(normalized)) {
        return { kept: false, reason: 'script-file', normalizedPath: normalized };
    }

    const srcMatch = normalized.match(/(?:^|\/)(src\/.+)$/);
    if (!srcMatch) {
        return { kept: false, reason: 'outside-src', normalizedPath: normalized };
    }

    const canonicalKey = srcMatch[1];
    if (canonicalKey.startsWith('src/test/')) {
        return { kept: false, reason: 'test-file', normalizedPath: normalized };
    }

    return {
        kept: true,
        canonicalKey,
        normalizedPath: normalized
    };
}

function isProductionSourceFile(filePath) {
    return classifySourceFile(filePath).kept;
}

function isNonNegativeInteger(value) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

function parseStrictNonNegativeInt(raw, label, recordLabel) {
    if (!/^\d+$/.test(raw)) {
        throw new Error(`Malformed lcov.info (${recordLabel}): expected non-negative integer for ${label}, got "${raw}".`);
    }
    const parsed = Number(raw);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new Error(`Malformed lcov.info (${recordLabel}): out-of-range integer for ${label}.`);
    }
    return parsed;
}

/**
 * Parses and validates an LCOV file into complete records delimited by
 * `end_of_record`. Rejects truncated records, missing `SF:` headers, invalid
 * counters, and `LF`/`LH` discrepancies against `DA:` lines.
 */
function parseLcov(content) {
    if (typeof content !== 'string') {
        throw new Error('lcov.info content must be a string.');
    }

    const lines = content.replace(/\r\n/g, '\n').split('\n');
    const records = [];
    let currentLines = [];

    for (const line of lines) {
        const trimmed = line.trim();
        if (currentLines.length === 0 && trimmed === '') {
            continue;
        }
        currentLines.push(line);
        if (trimmed === 'end_of_record') {
            records.push(validateLcovRecord(currentLines));
            currentLines = [];
        }
    }

    // Check trailing lines after the final end_of_record
    const trailingNonEmpty = currentLines.map(l => l.trim()).filter(Boolean);
    if (trailingNonEmpty.length > 0) {
        const onlyTestNameHeaders = trailingNonEmpty.every(l => l.startsWith('TN:'));
        if (!onlyTestNameHeaders) {
            throw new Error(
                `Malformed lcov.info: unterminated record without end_of_record (${trailingNonEmpty[0].slice(0, 80)}).`
            );
        }
    }

    return records;
}

function validateLcovRecord(rawLines) {
    let sourceFile = null;
    let daTotal = 0;
    let daCovered = 0;
    let lf = null;
    let lh = null;
    let fnf = null;
    let fnh = null;
    let brf = null;
    let brh = null;

    for (const rawLine of rawLines) {
        const line = rawLine.trim();
        if (!line || line === 'end_of_record' || line.startsWith('TN:')) {
            continue;
        }
        if (line.startsWith('SF:')) {
            if (sourceFile !== null) {
                throw new Error(`Malformed lcov.info: multiple SF: headers in a single record ("${sourceFile}" and "${line.slice(3)}").`);
            }
            sourceFile = line.slice(3).trim();
            continue;
        }
        const recordLabel = sourceFile || '<unknown-record>';
        if (line.startsWith('DA:')) {
            const parts = line.slice(3).split(',');
            if (parts.length < 2) {
                throw new Error(`Malformed lcov.info (${recordLabel}): invalid DA entry "${line}".`);
            }
            parseStrictNonNegativeInt(parts[0].trim(), 'DA line number', recordLabel);
            const hits = parseStrictNonNegativeInt(parts[1].trim(), 'DA hit count', recordLabel);
            daTotal += 1;
            if (hits > 0) {
                daCovered += 1;
            }
        } else if (line.startsWith('LF:')) {
            lf = parseStrictNonNegativeInt(line.slice(3).trim(), 'LF', recordLabel);
        } else if (line.startsWith('LH:')) {
            lh = parseStrictNonNegativeInt(line.slice(3).trim(), 'LH', recordLabel);
        } else if (line.startsWith('FNF:')) {
            fnf = parseStrictNonNegativeInt(line.slice(4).trim(), 'FNF', recordLabel);
        } else if (line.startsWith('FNH:')) {
            fnh = parseStrictNonNegativeInt(line.slice(4).trim(), 'FNH', recordLabel);
        } else if (line.startsWith('BRF:')) {
            brf = parseStrictNonNegativeInt(line.slice(4).trim(), 'BRF', recordLabel);
        } else if (line.startsWith('BRH:')) {
            brh = parseStrictNonNegativeInt(line.slice(4).trim(), 'BRH', recordLabel);
        }
    }

    if (!sourceFile) {
        throw new Error('Malformed lcov.info: encountered end_of_record without an SF: source file header.');
    }

    const linesTotal = lf !== null ? lf : daTotal;
    const linesCovered = lh !== null ? lh : daCovered;
    if (linesCovered > linesTotal) {
        throw new Error(`Inconsistent lcov.info (${sourceFile}): LH (${linesCovered}) exceeds LF (${linesTotal}).`);
    }
    if (lf !== null && daTotal > 0 && lf !== daTotal) {
        throw new Error(`Inconsistent lcov.info (${sourceFile}): LF (${lf}) does not match DA line count (${daTotal}).`);
    }
    if (lh !== null && daTotal > 0 && lh !== daCovered) {
        throw new Error(`Inconsistent lcov.info (${sourceFile}): LH (${lh}) does not match covered DA line count (${daCovered}).`);
    }

    const functionsTotal = fnf !== null ? fnf : 0;
    const functionsCovered = fnh !== null ? fnh : 0;
    if (functionsCovered > functionsTotal) {
        throw new Error(`Inconsistent lcov.info (${sourceFile}): FNH (${functionsCovered}) exceeds FNF (${functionsTotal}).`);
    }

    const branchesTotal = brf !== null ? brf : 0;
    const branchesCovered = brh !== null ? brh : 0;
    if (branchesCovered > branchesTotal) {
        throw new Error(`Inconsistent lcov.info (${sourceFile}): BRH (${branchesCovered}) exceeds BRF (${branchesTotal}).`);
    }

    return {
        sourceFile,
        rawLines,
        linesTotal,
        linesCovered,
        functionsTotal,
        functionsCovered,
        branchesTotal,
        branchesCovered
    };
}

/**
 * Computes a truthful metric summary.
 * When `total === 0`, percentage is explicitly `null` with `status: 'no_data'`
 * and `reason: 'zero_denominator'` rather than an invented `100`.
 */
function computeMetricSummary(covered, total, skipped) {
    if (total === 0) {
        return {
            total: 0,
            covered: 0,
            skipped,
            pct: null,
            status: 'no_data',
            reason: 'zero_denominator'
        };
    }
    return {
        total,
        covered,
        skipped,
        pct: Number(((covered / total) * 100).toFixed(2)),
        status: 'measured'
    };
}

function validateSummaryFileEntry(key, entry) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
        throw new Error(`Invalid coverage-summary.json schema: entry "${key}" must be an object.`);
    }
    const normalizedEntry = {};
    for (const metricName of METRIC_NAMES) {
        const metric = entry[metricName];
        if (!metric || typeof metric !== 'object' || Array.isArray(metric)) {
            throw new Error(`Invalid coverage-summary.json schema: entry "${key}" is missing "${metricName}".`);
        }
        if (!isNonNegativeInteger(metric.total) || !isNonNegativeInteger(metric.covered)) {
            throw new Error(
                `Invalid coverage-summary.json schema: "${key}.${metricName}" must have non-negative integer total and covered counts.`
            );
        }
        if (metric.covered > metric.total) {
            throw new Error(
                `Invalid coverage-summary.json schema: "${key}.${metricName}" covered (${metric.covered}) exceeds total (${metric.total}).`
            );
        }
        const skipped = metric.skipped === undefined ? 0 : metric.skipped;
        if (!isNonNegativeInteger(skipped)) {
            throw new Error(
                `Invalid coverage-summary.json schema: "${key}.${metricName}.skipped" must be a non-negative integer.`
            );
        }
        normalizedEntry[metricName] = computeMetricSummary(metric.covered, metric.total, skipped);
    }
    return normalizedEntry;
}

function stripJsonComments(raw) {
    let out = '';
    let inString = false;
    let escaped = false;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        const next = i + 1 < raw.length ? raw[i + 1] : '';
        if (inString) {
            out += ch;
            if (escaped) {
                escaped = false;
            } else if (ch === '\\') {
                escaped = true;
            } else if (ch === '"') {
                inString = false;
            }
            continue;
        }
        if (ch === '"') {
            inString = true;
            out += ch;
            continue;
        }
        if (ch === '/' && next === '/') {
            while (i < raw.length && raw[i] !== '\n') {
                i++;
            }
            if (i < raw.length) {
                out += '\n';
            }
            continue;
        }
        if (ch === '/' && next === '*') {
            i += 2;
            while (i + 1 < raw.length && !(raw[i] === '*' && raw[i + 1] === '/')) {
                i++;
            }
            i++;
            continue;
        }
        out += ch;
    }
    return out;
}

/**
 * Verifies source-map configuration and compiled `.js.map` coverage mapping
 * when `tsconfig.json` and/or compiled `out/` output exist in `cwd`.
 */
function checkSourceMaps(cwd) {
    const tsconfigPath = path.join(cwd, 'tsconfig.json');
    let tsconfigSourceMapEnabled = null;
    let outDirRel = 'out';

    if (fs.existsSync(tsconfigPath)) {
        let tsconfig;
        try {
            const raw = fs.readFileSync(tsconfigPath, 'utf8');
            tsconfig = JSON.parse(stripJsonComments(raw));
        } catch (err) {
            return {
                status: 'invalid_tsconfig',
                tsconfigSourceMapEnabled: false,
                compiledJsCount: 0,
                missingSourceMapCount: 0,
                missingSourceMapSamples: [],
                error: `Failed to parse tsconfig.json while verifying source maps: ${err.message}`
            };
        }
        const compilerOptions = (tsconfig && typeof tsconfig.compilerOptions === 'object' && tsconfig.compilerOptions) || {};
        tsconfigSourceMapEnabled = compilerOptions.sourceMap === true || compilerOptions.inlineSourceMap === true;
        if (typeof compilerOptions.outDir === 'string' && compilerOptions.outDir.trim()) {
            outDirRel = compilerOptions.outDir.trim();
        }
        if (!tsconfigSourceMapEnabled) {
            return {
                status: 'disabled_in_tsconfig',
                tsconfigSourceMapEnabled: false,
                compiledJsCount: 0,
                missingSourceMapCount: 0,
                missingSourceMapSamples: [],
                error: 'Source maps are disabled in tsconfig.json (compilerOptions.sourceMap or inlineSourceMap must be true so coverage maps compiled JS back to src/*.ts).'
            };
        }
    }

    const outDirAbs = path.resolve(cwd, outDirRel);
    if (!fs.existsSync(outDirAbs) || !fs.statSync(outDirAbs).isDirectory()) {
        return {
            status: tsconfigSourceMapEnabled === true ? 'ok' : 'not_applicable',
            tsconfigSourceMapEnabled,
            compiledJsCount: 0,
            missingSourceMapCount: 0,
            missingSourceMapSamples: []
        };
    }

    let compiledJsCount = 0;
    let missingSourceMapCount = 0;
    const missingSourceMapSamples = [];

    function walk(dir) {
        const entries = fs.readdirSync(dir, { withFileTypes: true });
        for (const entry of entries) {
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
                if (entry.name === 'test' && path.resolve(dir) === outDirAbs) {
                    continue;
                }
                walk(fullPath);
            } else if (entry.isFile() && entry.name.endsWith('.js')) {
                compiledJsCount += 1;
                const hasExternalMap = fs.existsSync(`${fullPath}.map`);
                let hasInlineMap = false;
                if (!hasExternalMap) {
                    try {
                        const jsText = fs.readFileSync(fullPath, 'utf8');
                        hasInlineMap = /\/\/[#@]\s*sourceMappingURL=data:/i.test(jsText);
                    } catch (_) {
                        hasInlineMap = false;
                    }
                }
                if (!hasExternalMap && !hasInlineMap) {
                    missingSourceMapCount += 1;
                    if (missingSourceMapSamples.length < MAX_MISSING_MAP_SAMPLES) {
                        missingSourceMapSamples.push(path.relative(cwd, fullPath).replace(/\\/g, '/'));
                    }
                }
            }
        }
    }

    walk(outDirAbs);

    if (missingSourceMapCount > 0) {
        return {
            status: 'missing_maps',
            tsconfigSourceMapEnabled,
            compiledJsCount,
            missingSourceMapCount,
            missingSourceMapSamples,
            error: `Found ${missingSourceMapCount} of ${compiledJsCount} compiled production JS file(s) without source maps (e.g. ${missingSourceMapSamples.join(', ')}).`
        };
    }

    return {
        status: compiledJsCount > 0 || tsconfigSourceMapEnabled === true ? 'ok' : 'not_applicable',
        tsconfigSourceMapEnabled,
        compiledJsCount,
        missingSourceMapCount: 0,
        missingSourceMapSamples: []
    };
}

function recordDiscarded(discardedByReason, discardedSamples, reason, normalizedPath) {
    discardedByReason[reason] = (discardedByReason[reason] || 0) + 1;
    if (normalizedPath && discardedSamples.length < MAX_DISCARDED_SAMPLES && !discardedSamples.includes(normalizedPath)) {
        discardedSamples.push(normalizedPath);
    }
}

function formatDiscardedDiagnostics(discardedCount, discardedByReason, discardedSamples) {
    if (discardedCount === 0) {
        return 'discarded=0';
    }
    const reasons = Object.entries(discardedByReason)
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map(([reason, count]) => `${reason}=${count}`)
        .join(', ');
    const sampleText = discardedSamples.length > 0 ? `; samples=[${discardedSamples.slice(0, 5).join(', ')}]` : '';
    return `discarded=${discardedCount} (${reasons})${sampleText}`;
}

/**
 * Validates and filters `coverage/lcov.info` and `coverage/coverage-summary.json`
 * inside `cwd`, keeping only production `src/` files. Never overwrites either
 * file if any validation fails.
 */
function filterCoverageReports(options = {}) {
    const cwd = options.cwd ? path.resolve(options.cwd) : process.cwd();
    const lcovPath = path.resolve(cwd, options.lcovPath || path.join('coverage', 'lcov.info'));
    const summaryPath = path.resolve(cwd, options.summaryPath || path.join('coverage', 'coverage-summary.json'));

    if (!fs.existsSync(lcovPath)) {
        throw new Error(`Coverage file not found: ${lcovPath}`);
    }
    if (!fs.existsSync(summaryPath)) {
        throw new Error(`Coverage summary file not found: ${summaryPath}`);
    }

    const sourceMaps = checkSourceMaps(cwd);
    if (sourceMaps.error) {
        throw new Error(sourceMaps.error);
    }

    // 1. Parse and validate LCOV
    const lcovRaw = fs.readFileSync(lcovPath, 'utf8');
    const lcovRecords = parseLcov(lcovRaw);

    const retainedLcovRecords = [];
    const lcovByCanonicalKey = new Map();
    const lcovDiscardedByReason = {};
    const lcovDiscardedSamples = [];
    let lcovDiscardedCount = 0;

    for (const record of lcovRecords) {
        const classification = classifySourceFile(record.sourceFile);
        if (!classification.kept) {
            lcovDiscardedCount += 1;
            recordDiscarded(lcovDiscardedByReason, lcovDiscardedSamples, classification.reason, classification.normalizedPath);
            continue;
        }
        if (lcovByCanonicalKey.has(classification.canonicalKey)) {
            throw new Error(`Duplicate production source record in lcov.info for "${classification.canonicalKey}".`);
        }
        lcovByCanonicalKey.set(classification.canonicalKey, record);
        retainedLcovRecords.push(record);
    }

    // 2. Parse and validate coverage-summary.json
    let summaryRaw;
    try {
        summaryRaw = JSON.parse(fs.readFileSync(summaryPath, 'utf8'));
    } catch (err) {
        throw new Error(`Invalid JSON in coverage-summary.json: ${err.message}`);
    }
    if (!summaryRaw || typeof summaryRaw !== 'object' || Array.isArray(summaryRaw)) {
        throw new Error('Invalid coverage-summary.json schema: root must be a JSON object.');
    }

    const retainedSummaryEntries = new Map();
    const retainedSummaryByKey = {};
    const discardedByReason = {};
    const discardedSamples = [];
    let discardedSourceCount = 0;

    const totals = {
        lines: { total: 0, covered: 0, skipped: 0 },
        statements: { total: 0, covered: 0, skipped: 0 },
        functions: { total: 0, covered: 0, skipped: 0 },
        branches: { total: 0, covered: 0, skipped: 0 }
    };

    for (const key of Object.keys(summaryRaw)) {
        if (key === 'total') {
            continue;
        }
        const classification = classifySourceFile(key);
        if (!classification.kept) {
            discardedSourceCount += 1;
            recordDiscarded(discardedByReason, discardedSamples, classification.reason, classification.normalizedPath);
            continue;
        }
        if (retainedSummaryEntries.has(classification.canonicalKey)) {
            throw new Error(`Duplicate production source entry in coverage-summary.json for "${classification.canonicalKey}".`);
        }
        const validated = validateSummaryFileEntry(key, summaryRaw[key]);
        retainedSummaryEntries.set(classification.canonicalKey, validated);
        retainedSummaryByKey[key] = validated;

        for (const metricName of METRIC_NAMES) {
            totals[metricName].total += validated[metricName].total;
            totals[metricName].covered += validated[metricName].covered;
            totals[metricName].skipped += validated[metricName].skipped;
        }
    }

    // 3. Reject empty production sets before writing anything
    if (retainedLcovRecords.length === 0 || retainedSummaryEntries.size === 0) {
        const diag = formatDiscardedDiagnostics(
            Math.max(discardedSourceCount, lcovDiscardedCount),
            discardedSourceCount > 0 ? discardedByReason : lcovDiscardedByReason,
            discardedSamples.length > 0 ? discardedSamples : lcovDiscardedSamples
        );
        throw new Error(
            `No production src/ sources remained after filtering coverage reports (lcovRetained=${retainedLcovRecords.length}, summaryRetained=${retainedSummaryEntries.size}, ${diag}).`
        );
    }

    // 4. Verify LCOV and JSON retained source sets and line denominators reconcile
    const missingInSummary = [];
    const missingInLcov = [];
    for (const canonicalKey of lcovByCanonicalKey.keys()) {
        if (!retainedSummaryEntries.has(canonicalKey)) {
            missingInSummary.push(canonicalKey);
        }
    }
    for (const canonicalKey of retainedSummaryEntries.keys()) {
        if (!lcovByCanonicalKey.has(canonicalKey)) {
            missingInLcov.push(canonicalKey);
        }
    }
    if (missingInSummary.length > 0 || missingInLcov.length > 0) {
        throw new Error(
            `Inconsistent coverage inputs: retained production source sets differ between lcov.info and coverage-summary.json (missingInSummary=[${missingInSummary.join(', ')}], missingInLcov=[${missingInLcov.join(', ')}]).`
        );
    }

    const lcovDenominators = {
        lines: { covered: 0, total: 0 },
        functions: { covered: 0, total: 0 },
        branches: { covered: 0, total: 0 }
    };
    for (const [canonicalKey, lcovRec] of lcovByCanonicalKey.entries()) {
        const sumEntry = retainedSummaryEntries.get(canonicalKey);
        if (lcovRec.linesTotal !== sumEntry.lines.total || lcovRec.linesCovered !== sumEntry.lines.covered) {
            throw new Error(
                `Inconsistent coverage denominators for "${canonicalKey}": lcov.info has lines ${lcovRec.linesCovered}/${lcovRec.linesTotal}, but coverage-summary.json has ${sumEntry.lines.covered}/${sumEntry.lines.total}.`
            );
        }
        lcovDenominators.lines.total += lcovRec.linesTotal;
        lcovDenominators.lines.covered += lcovRec.linesCovered;
        lcovDenominators.functions.total += lcovRec.functionsTotal;
        lcovDenominators.functions.covered += lcovRec.functionsCovered;
        lcovDenominators.branches.total += lcovRec.branchesTotal;
        lcovDenominators.branches.covered += lcovRec.branchesCovered;
    }

    // 5. Reject reports with zero measurable production lines
    if (totals.lines.total === 0 || lcovDenominators.lines.total === 0) {
        throw new Error(
            `Coverage report contains 0 measurable production lines across ${retainedSummaryEntries.size} retained src/ file(s); refusing to fabricate percentages.`
        );
    }

    const totalLines = computeMetricSummary(totals.lines.covered, totals.lines.total, totals.lines.skipped);
    const totalStatements = computeMetricSummary(totals.statements.covered, totals.statements.total, totals.statements.skipped);
    const totalFunctions = computeMetricSummary(totals.functions.covered, totals.functions.total, totals.functions.skipped);
    const totalBranches = computeMetricSummary(totals.branches.covered, totals.branches.total, totals.branches.skipped);

    const metadata = {
        retainedSourceCount: retainedSummaryEntries.size,
        discardedSourceCount,
        lcovRetainedSourceCount: retainedLcovRecords.length,
        lcovDiscardedSourceCount: lcovDiscardedCount,
        denominators: {
            lines: { covered: totalLines.covered, total: totalLines.total },
            statements: { covered: totalStatements.covered, total: totalStatements.total },
            functions: { covered: totalFunctions.covered, total: totalFunctions.total },
            branches: { covered: totalBranches.covered, total: totalBranches.total }
        },
        lcovDenominators,
        discardedByReason,
        discardedSamples,
        sourceMaps,
        zeroDenominatorPolicy: 'null_no_data'
    };

    const outputSummary = {
        total: {
            lines: totalLines,
            statements: totalStatements,
            functions: totalFunctions,
            branches: totalBranches,
            metadata
        },
        ...retainedSummaryByKey
    };

    const filteredLcovContent = retainedLcovRecords
        .map(rec => rec.rawLines.join('\n'))
        .join('\n') + '\n';

    // Write only after all validations pass
    fs.writeFileSync(lcovPath, filteredLcovContent, 'utf8');
    fs.writeFileSync(summaryPath, JSON.stringify(outputSummary, null, 2), 'utf8');

    return {
        lcovPath,
        summaryPath,
        retainedSources: Array.from(retainedSummaryEntries.keys()).sort(),
        total: outputSummary.total,
        metadata
    };
}

if (require.main === module) {
    try {
        const result = filterCoverageReports({ cwd: process.cwd() });
        const meta = result.metadata;
        const linesLabel = `${result.total.lines.pct}% (${result.total.lines.covered}/${result.total.lines.total})`;
        const branchesLabel = result.total.branches.pct === null
            ? `N/A (0/0, no_data)`
            : `${result.total.branches.pct}% (${result.total.branches.covered}/${result.total.branches.total})`;
        console.log(
            `Filtered lcov.info and coverage-summary.json: retained ${meta.retainedSourceCount} src/ file(s), ` +
            `${formatDiscardedDiagnostics(meta.discardedSourceCount, meta.discardedByReason, meta.discardedSamples)}; ` +
            `lines=${linesLabel}, branches=${branchesLabel}, sourceMaps=${meta.sourceMaps.status}.`
        );
    } catch (err) {
        console.error(`[filter-lcov] ERROR: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    }
}

module.exports = {
    classifySourceFile,
    isProductionSourceFile,
    parseLcov,
    computeMetricSummary,
    checkSourceMaps,
    filterCoverageReports
};
