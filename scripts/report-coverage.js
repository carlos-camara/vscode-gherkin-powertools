'use strict';

const fs = require('fs');
const path = require('path');

const REQUIRED_METRICS = ['lines', 'statements', 'functions', 'branches'];

function isNonNegativeInteger(value) {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0;
}

/**
 * Parses and validates a percentage threshold strictly within [0, 100].
 */
function parseThreshold(raw, label) {
    if (raw === undefined || raw === null) {
        throw new Error(`Missing required threshold ${label}.`);
    }
    const text = String(raw).trim();
    if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(text)) {
        throw new Error(`Invalid numeric threshold ${label}: "${raw}".`);
    }
    const value = Number(text);
    if (!Number.isFinite(value) || value < 0 || value > 100) {
        throw new Error(`Out-of-range threshold ${label}: ${value} (expected 0..100).`);
    }
    return value;
}

function validateMetric(totalObj, metricName, requirePositiveTotal) {
    const metric = totalObj[metricName];
    if (!metric || typeof metric !== 'object' || Array.isArray(metric)) {
        throw new Error(`Invalid coverage summary: missing required metric "${metricName}" in total.`);
    }
    if (!isNonNegativeInteger(metric.total) || !isNonNegativeInteger(metric.covered)) {
        throw new Error(
            `Invalid coverage summary: "${metricName}" must include non-negative integer total and covered counts.`
        );
    }
    if (metric.covered > metric.total) {
        throw new Error(
            `Invalid coverage summary: "${metricName}" covered (${metric.covered}) exceeds total (${metric.total}).`
        );
    }
    if (requirePositiveTotal && metric.total <= 0) {
        throw new Error(
            `Invalid coverage summary: "${metricName}" has 0 measurable items; refusing to fabricate percentages.`
        );
    }

    if (metric.total === 0) {
        if (metric.pct !== null) {
            throw new Error(
                `Invalid coverage summary: "${metricName}" has total=0 but non-null pct (${JSON.stringify(metric.pct)}).`
            );
        }
        return {
            total: 0,
            covered: 0,
            pct: null,
            display: 'N/A (no measurable items)'
        };
    }

    if (typeof metric.pct !== 'number' || !Number.isFinite(metric.pct)) {
        throw new Error(
            `Invalid coverage summary: "${metricName}.pct" must be a finite number when total > 0, got ${JSON.stringify(metric.pct)}.`
        );
    }
    if (metric.pct < 0 || metric.pct > 100) {
        throw new Error(
            `Invalid coverage summary: "${metricName}.pct" (${metric.pct}) is outside the valid range 0..100.`
        );
    }

    return {
        total: metric.total,
        covered: metric.covered,
        pct: metric.pct,
        display: `${metric.pct}%`
    };
}

/**
 * Validates a coverage-summary.json report and evaluates deterministic numeric
 * thresholds without relying on external shell tools like `bc` or `jq`.
 */
function evaluateCoverageReport(options = {}) {
    const coverageFile = options.coverageFile || process.env.COVERAGE_FILE || 'coverage/coverage-summary.json';
    const minLines = parseThreshold(
        options.minLines !== undefined ? options.minLines : (process.env.MIN_COVERAGE || '70.0'),
        'MIN_COVERAGE'
    );
    const minBranches = parseThreshold(
        options.minBranches !== undefined ? options.minBranches : (process.env.MIN_BRANCH_COVERAGE || '75.0'),
        'MIN_BRANCH_COVERAGE'
    );

    const resolvedFile = path.resolve(options.cwd || process.cwd(), coverageFile);
    if (!fs.existsSync(resolvedFile)) {
        throw new Error(`Coverage file not found: ${coverageFile}`);
    }

    let summary;
    try {
        summary = JSON.parse(fs.readFileSync(resolvedFile, 'utf8'));
    } catch (err) {
        throw new Error(`Invalid JSON in coverage summary (${coverageFile}): ${err.message}`);
    }

    if (!summary || typeof summary !== 'object' || Array.isArray(summary)) {
        throw new Error('Invalid coverage summary: root value must be a JSON object.');
    }
    if (!summary.total || typeof summary.total !== 'object' || Array.isArray(summary.total)) {
        throw new Error('Invalid coverage summary: missing "total" object.');
    }

    const metrics = {};
    for (const metricName of REQUIRED_METRICS) {
        metrics[metricName] = validateMetric(summary.total, metricName, metricName === 'lines');
    }

    const metadata = summary.total.metadata && typeof summary.total.metadata === 'object'
        ? summary.total.metadata
        : undefined;
    const fileKeyCount = Object.keys(summary).filter(key => key !== 'total').length;
    let retainedSources;
    if (metadata && metadata.retainedSourceCount !== undefined) {
        if (!isNonNegativeInteger(metadata.retainedSourceCount)) {
            throw new Error(
                `Invalid coverage summary: total.metadata.retainedSourceCount must be a non-negative integer.`
            );
        }
        retainedSources = metadata.retainedSourceCount;
    } else {
        retainedSources = fileKeyCount;
    }

    if (retainedSources <= 0) {
        throw new Error(
            `Invalid coverage report: retainedSources=${retainedSources}, measurableLines=${metrics.lines.total}. Refusing to publish fabricated percentages.`
        );
    }

    const discardedSources = metadata && isNonNegativeInteger(metadata.discardedSourceCount)
        ? metadata.discardedSourceCount
        : 0;

    const markdown = [
        '## 📊 Code Coverage Report',
        '',
        `**Production sources:** ${retainedSources} retained (${discardedSources} discarded)`,
        '',
        '| Metric | Coverage | Covered / Total |',
        '|---|---|---|',
        `| **Lines** | ${metrics.lines.display} | ${metrics.lines.covered} / ${metrics.lines.total} |`,
        `| **Statements** | ${metrics.statements.display} | ${metrics.statements.covered} / ${metrics.statements.total} |`,
        `| **Functions** | ${metrics.functions.display} | ${metrics.functions.covered} / ${metrics.functions.total} |`,
        `| **Branches** | ${metrics.branches.display} | ${metrics.branches.covered} / ${metrics.branches.total} |`
    ].join('\n');

    const failures = [];
    const notices = [];

    if (metrics.lines.pct < minLines) {
        failures.push(
            `❌ Line coverage (${metrics.lines.pct}%, ${metrics.lines.covered}/${metrics.lines.total}) is below the minimum threshold (${minLines}%).`
        );
    }

    if (metrics.branches.total === 0 || metrics.branches.pct === null) {
        notices.push(
            `ℹ️ Branch coverage unavailable (0/0 measurable branches reported by runtime; skipping MIN_BRANCH_COVERAGE=${minBranches}% threshold instead of fabricating 100%).`
        );
    } else if (metrics.branches.pct < minBranches) {
        failures.push(
            `❌ Branch coverage (${metrics.branches.pct}%, ${metrics.branches.covered}/${metrics.branches.total}) is below the minimum threshold (${minBranches}%).`
        );
    }

    const passed = failures.length === 0;
    const summaryLine = passed
        ? (metrics.branches.pct === null
            ? `✅ Code coverage (Sources: ${retainedSources}, Lines: ${metrics.lines.pct}% [${metrics.lines.covered}/${metrics.lines.total}] >= ${minLines}%, Branches: N/A [0/0]) meets minimum line threshold.`
            : `✅ Code coverage (Sources: ${retainedSources}, Lines: ${metrics.lines.pct}% [${metrics.lines.covered}/${metrics.lines.total}] >= ${minLines}%, Branches: ${metrics.branches.pct}% [${metrics.branches.covered}/${metrics.branches.total}] >= ${minBranches}%) meets minimum thresholds.`)
        : undefined;

    return {
        passed,
        retainedSources,
        discardedSources,
        minLines,
        minBranches,
        metrics,
        markdown,
        notices,
        failures,
        summaryLine
    };
}

function parseCliArgs(argv) {
    const parsed = {};
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--file' && i + 1 < argv.length) {
            parsed.coverageFile = argv[++i];
        } else if (arg === '--min-lines' && i + 1 < argv.length) {
            parsed.minLines = argv[++i];
        } else if (arg === '--min-branches' && i + 1 < argv.length) {
            parsed.minBranches = argv[++i];
        } else if (arg === '--write-markdown' && i + 1 < argv.length) {
            parsed.writeMarkdown = argv[++i];
        } else {
            throw new Error(`Unknown CLI argument: "${arg}".`);
        }
    }
    return parsed;
}

if (require.main === module) {
    try {
        const cli = parseCliArgs(process.argv.slice(2));
        const result = evaluateCoverageReport(cli);

        if (cli.writeMarkdown) {
            fs.writeFileSync(cli.writeMarkdown, result.markdown + '\n', 'utf8');
        }

        console.log(result.markdown);
        for (const notice of result.notices) {
            console.log(notice);
        }

        if (!result.passed) {
            for (const failure of result.failures) {
                console.error(failure);
            }
            process.exit(1);
        }

        console.log(result.summaryLine);
    } catch (err) {
        console.error(`[report-coverage] ERROR: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    }
}

module.exports = {
    parseThreshold,
    evaluateCoverageReport
};
