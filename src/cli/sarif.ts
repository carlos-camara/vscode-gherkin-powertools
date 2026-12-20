import type { AntiPattern } from '../antiPatternEngine';
import type { ProjectHealthMetrics } from '../healthMetricsTypes';
import type { SuppressionEngine } from '../suppressions';
import { CliFailLevel, sanitizeCliText, toSafeReportArtifactPath } from './security';

export type { CliFailLevel };

const SEVERITY_RANK: Record<string, number> = {
    error: 4,
    warning: 3,
    info: 2,
    hint: 1,
    off: 0
};

/**
 * Filters anti-pattern findings against a SuppressionEngine ledger, matching VS Code behavior.
 */
export function applySuppressionsToAntiPatterns(
    antiPatterns: AntiPattern[],
    suppressionEngine: SuppressionEngine
): AntiPattern[] {
    const filtered: AntiPattern[] = [];

    for (const pattern of antiPatterns) {
        if (pattern.affectedItems && pattern.affectedItems.length > 0) {
            const remainingItems = pattern.affectedItems.filter(
                item => !suppressionEngine.isSuppressed(pattern.id, item.uri, item.scopeType, item.scopeValue)
            );
            if (remainingItems.length > 0) {
                filtered.push({
                    ...pattern,
                    affectedItems: remainingItems,
                    affectedFiles: Array.from(new Set(remainingItems.map(i => i.uri)))
                });
            }
        } else if (pattern.affectedFiles && pattern.affectedFiles.length > 0) {
            const remainingFiles = pattern.affectedFiles.filter(
                uri => !suppressionEngine.isSuppressed(pattern.id, uri)
            );
            if (remainingFiles.length > 0) {
                filtered.push({
                    ...pattern,
                    affectedFiles: remainingFiles
                });
            }
        } else {
            if (!suppressionEngine.isSuppressed(pattern.id, '*')) {
                filtered.push(pattern);
            }
        }
    }

    return filtered;
}

/**
 * Determines whether the CLI should exit with a non-zero code given a `--fail-on` severity threshold.
 */
export function shouldFailForSeverity(antiPatterns: AntiPattern[], failOn: CliFailLevel): boolean {
    if (failOn === 'none') {
        return false;
    }
    const threshold = SEVERITY_RANK[failOn] ?? SEVERITY_RANK.error;
    return antiPatterns.some(ap => (SEVERITY_RANK[ap.severity] ?? 0) >= threshold);
}

function toSarifLevel(severity: string): 'error' | 'warning' | 'note' {
    if (severity === 'error') return 'error';
    if (severity === 'warning') return 'warning';
    return 'note';
}

function toRelativeArtifactUri(rawUri: string, workspaceRoot: string): string {
    return toSafeReportArtifactPath(rawUri, workspaceRoot);
}

/**
 * Formats anti-pattern findings as a valid SARIF 2.1.0 document suitable for
 * GitHub Code Scanning (`github/codeql-action/upload-sarif`) and enterprise CI systems.
 */
export function formatAntiPatternsAsSarif(
    antiPatterns: AntiPattern[],
    toolVersion: string,
    workspaceRoot: string
): object {
    const ruleMap = new Map<string, any>();
    const results: any[] = [];

    for (const ap of antiPatterns) {
        const safeId = sanitizeCliText(ap.id);
        const safeTitle = sanitizeCliText(ap.title);
        const safeCategory = sanitizeCliText(ap.category);
        const safeRationale = sanitizeCliText(ap.rationale, true);
        const safeExplanation = sanitizeCliText(ap.explanation, true);
        const safeFix = sanitizeCliText(ap.suggestedFix, true);

        if (!ruleMap.has(safeId)) {
            ruleMap.set(safeId, {
                id: safeId,
                name: safeTitle,
                shortDescription: { text: safeTitle },
                fullDescription: { text: safeRationale },
                help: {
                    text: `${safeRationale}\n\nSuggested fix: ${safeFix}`
                },
                defaultConfiguration: {
                    level: toSarifLevel(ap.severity)
                },
                properties: {
                    category: safeCategory,
                    tags: ['bdd', 'gherkin', safeCategory.toLowerCase()]
                }
            });
        }

        const level = toSarifLevel(ap.severity);

        if (ap.affectedItems && ap.affectedItems.length > 0) {
            for (const item of ap.affectedItems) {
                const startLine = Math.max(1, (item.line ?? 0) + 1);
                const safeDetail = sanitizeCliText(item.description || item.label);
                results.push({
                    ruleId: safeId,
                    level,
                    message: {
                        text: `${safeTitle}: ${safeDetail}`
                    },
                    locations: [
                        {
                            physicalLocation: {
                                artifactLocation: {
                                    uri: toRelativeArtifactUri(item.uri, workspaceRoot)
                                },
                                region: {
                                    startLine
                                }
                            }
                        }
                    ]
                });
            }
        } else if (ap.affectedFiles && ap.affectedFiles.length > 0) {
            for (const fileUri of ap.affectedFiles) {
                results.push({
                    ruleId: safeId,
                    level,
                    message: {
                        text: `${safeTitle}: ${safeExplanation}`
                    },
                    locations: [
                        {
                            physicalLocation: {
                                artifactLocation: {
                                    uri: toRelativeArtifactUri(fileUri, workspaceRoot)
                                },
                                region: {
                                    startLine: 1
                                }
                            }
                        }
                    ]
                });
            }
        } else {
            results.push({
                ruleId: safeId,
                level,
                message: {
                    text: `${safeTitle}: ${safeExplanation}`
                }
            });
        }
    }

    return {
        $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
        version: '2.1.0',
        runs: [
            {
                tool: {
                    driver: {
                        name: 'Gherkin PowerTools',
                        informationUri: 'https://carlos-camara.github.io/vscode-gherkin-powertools/',
                        version: sanitizeCliText(toolVersion),
                        rules: Array.from(ruleMap.values())
                    }
                },
                results
            }
        ]
    };
}

/**
 * Escapes backslashes, pipe separators, backticks, HTML angle brackets, and newlines,
 * and redacts sensitive tokens so arbitrary text safely renders inside a single Markdown table cell.
 */
export function escapeMarkdownTableCell(value: string): string {
    return sanitizeCliText(value, false)
        .replace(/\\/g, '\\\\')
        .replace(/\|/g, '\\|')
        .replace(/`/g, '\\`')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

/**
 * Formats workspace metrics and anti-pattern findings as a clean Markdown report
 * ready for GitHub Actions `$GITHUB_STEP_SUMMARY` or PR comments.
 */
export function formatAntiPatternsAsMarkdown(
    antiPatterns: AntiPattern[],
    metrics: ProjectHealthMetrics,
    workspaceRoot: string
): string {
    const lines: string[] = [];
    lines.push('## Gherkin PowerTools — BDD Health Report');
    lines.push('');
    lines.push('| Metric | Value |');
    lines.push('| :--- | ---: |');
    lines.push(`| Overall Health Score | **${metrics.scores.health}/100** |`);
    lines.push(`| Maintainability Score | ${metrics.scores.maintainability}/100 |`);
    lines.push(`| Complexity Score | ${metrics.scores.complexity}/100 |`);
    lines.push(`| Feature Files / Scenarios / Steps | ${metrics.totalFiles} / ${metrics.totalScenarios} / ${metrics.totalSteps} |`);
    lines.push(`| Active Findings | **${antiPatterns.length}** |`);
    lines.push('');

    if (antiPatterns.length === 0) {
        lines.push('No BDD anti-patterns or structural issues detected.');
        return lines.join('\n');
    }

    lines.push('### Findings');
    lines.push('');
    lines.push('| Severity | Rule | Category | Details | Location |');
    lines.push('| :--- | :--- | :--- | :--- | :--- |');

    for (const ap of antiPatterns) {
        const sev = escapeMarkdownTableCell(ap.severity.toUpperCase());
        const ruleId = escapeMarkdownTableCell(ap.id);
        const category = escapeMarkdownTableCell(ap.category);
        if (ap.affectedItems && ap.affectedItems.length > 0) {
            for (const item of ap.affectedItems.slice(0, 20)) {
                const loc = escapeMarkdownTableCell(`${toRelativeArtifactUri(item.uri, workspaceRoot)}:${(item.line ?? 0) + 1}`);
                const detail = escapeMarkdownTableCell(item.description || item.label || ap.explanation);
                lines.push(`| \`${sev}\` | \`${ruleId}\` | ${category} | ${detail} | \`${loc}\` |`);
            }
        } else {
            const detail = escapeMarkdownTableCell(ap.explanation);
            lines.push(`| \`${sev}\` | \`${ruleId}\` | ${category} | ${detail} | Workspace |`);
        }
    }

    return lines.join('\n');
}
