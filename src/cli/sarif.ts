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

/**
 * Normalizes a 1-based AntiPattern line number into a valid SARIF 2.1.0 positive integer (`>= 1`).
 */
export function toPositiveSarifLine(line?: number): number {
    if (typeof line !== 'number' || !Number.isFinite(line)) {
        return 1;
    }
    return Math.max(1, Math.floor(line));
}

/**
 * Converts a workspace path or file URI into a valid RFC 3986 URI reference for SARIF 2.1.0
 * `artifactLocation.uri` (POSIX forward slashes with each segment percent-encoded for spaces
 * and Unicode characters, never leaking raw local home directories).
 */
export function toSarifArtifactUri(rawUri: string, workspaceRoot: string): string {
    const safePath = toSafeReportArtifactPath(rawUri, workspaceRoot);
    return safePath
        .split('/')
        .map(segment => encodeURIComponent(segment))
        .join('/');
}

function toRelativeArtifactUri(rawUri: string, workspaceRoot: string): string {
    return toSafeReportArtifactPath(rawUri, workspaceRoot);
}

export interface SarifValidationResult {
    readonly valid: boolean;
    readonly errors: readonly string[];
}

const VALID_SARIF_LEVELS = new Set(['error', 'warning', 'note', 'none']);
const RFC3986_URI_REF_PATTERN = /^[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]+$/;
const INVALID_PERCENT_ESCAPE_PATTERN = /%(?![0-9A-Fa-f]{2})/;

/**
 * Validates that an unknown JSON value conforms to the core SARIF 2.1.0 contract required by
 * GitHub Code Scanning and enterprise CI consumers (schema metadata, tool driver, rule catalog,
 * `ruleId`/`ruleIndex` referential integrity, valid levels, RFC 3986 artifact URIs, and
 * positive integer `startLine >= 1`).
 */
export function validateSarif210Document(doc: unknown): SarifValidationResult {
    const errors: string[] = [];
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
        return { valid: false, errors: ['SARIF document must be a JSON object.'] };
    }

    const root = doc as Record<string, unknown>;
    if (root.version !== '2.1.0') {
        errors.push(`Expected SARIF version "2.1.0", received ${JSON.stringify(root.version)}.`);
    }
    if (typeof root.$schema !== 'string' || !root.$schema.includes('sarif-2.1.0')) {
        errors.push(`Expected SARIF 2.1.0 $schema URI, received ${JSON.stringify(root.$schema)}.`);
    }
    if (!Array.isArray(root.runs) || root.runs.length === 0) {
        errors.push('SARIF document must contain a non-empty "runs" array.');
        return { valid: false, errors };
    }

    root.runs.forEach((rawRun, runIdx) => {
        if (!rawRun || typeof rawRun !== 'object' || Array.isArray(rawRun)) {
            errors.push(`runs[${runIdx}] must be an object.`);
            return;
        }
        const run = rawRun as Record<string, unknown>;
        const tool = run.tool as Record<string, unknown> | undefined;
        const driver = tool?.driver as Record<string, unknown> | undefined;
        if (!driver || typeof driver !== 'object') {
            errors.push(`runs[${runIdx}].tool.driver must be an object.`);
            return;
        }
        if (typeof driver.name !== 'string' || driver.name.trim().length === 0) {
            errors.push(`runs[${runIdx}].tool.driver.name must be a non-empty string.`);
        }
        if (typeof driver.version !== 'string' || driver.version.trim().length === 0) {
            errors.push(`runs[${runIdx}].tool.driver.version must be a non-empty string.`);
        }
        if (!Array.isArray(driver.rules)) {
            errors.push(`runs[${runIdx}].tool.driver.rules must be an array.`);
            return;
        }

        const ruleIdsByIndex: string[] = [];
        const seenRuleIds = new Set<string>();
        driver.rules.forEach((rawRule, ruleIdx) => {
            if (!rawRule || typeof rawRule !== 'object' || Array.isArray(rawRule)) {
                errors.push(`runs[${runIdx}].tool.driver.rules[${ruleIdx}] must be an object.`);
                return;
            }
            const rule = rawRule as Record<string, unknown>;
            if (typeof rule.id !== 'string' || rule.id.trim().length === 0) {
                errors.push(`runs[${runIdx}].tool.driver.rules[${ruleIdx}].id must be a non-empty string.`);
            } else {
                if (seenRuleIds.has(rule.id)) {
                    errors.push(`Duplicate SARIF rule id "${rule.id}" in runs[${runIdx}].tool.driver.rules.`);
                }
                seenRuleIds.add(rule.id);
                ruleIdsByIndex[ruleIdx] = rule.id;
            }
            const shortDesc = rule.shortDescription as Record<string, unknown> | undefined;
            if (!shortDesc || typeof shortDesc.text !== 'string' || shortDesc.text.trim().length === 0) {
                errors.push(`runs[${runIdx}].tool.driver.rules[${ruleIdx}].shortDescription.text must be a non-empty string.`);
            }
            const defaultCfg = rule.defaultConfiguration as Record<string, unknown> | undefined;
            if (defaultCfg && (typeof defaultCfg.level !== 'string' || !VALID_SARIF_LEVELS.has(defaultCfg.level))) {
                errors.push(`Invalid defaultConfiguration.level on rule[${ruleIdx}]: ${JSON.stringify(defaultCfg.level)}.`);
            }
        });

        if (!Array.isArray(run.results)) {
            errors.push(`runs[${runIdx}].results must be an array.`);
            return;
        }

        run.results.forEach((rawResult, resIdx) => {
            if (!rawResult || typeof rawResult !== 'object' || Array.isArray(rawResult)) {
                errors.push(`runs[${runIdx}].results[${resIdx}] must be an object.`);
                return;
            }
            const result = rawResult as Record<string, unknown>;
            if (typeof result.ruleId !== 'string' || !seenRuleIds.has(result.ruleId)) {
                errors.push(`runs[${runIdx}].results[${resIdx}].ruleId (${JSON.stringify(result.ruleId)}) does not match any driver rule.`);
            }
            if (typeof result.ruleIndex !== 'number' || !Number.isInteger(result.ruleIndex) || result.ruleIndex < 0 || result.ruleIndex >= ruleIdsByIndex.length) {
                errors.push(`runs[${runIdx}].results[${resIdx}].ruleIndex (${JSON.stringify(result.ruleIndex)}) is out of range.`);
            } else if (ruleIdsByIndex[result.ruleIndex] !== result.ruleId) {
                errors.push(`runs[${runIdx}].results[${resIdx}].ruleIndex (${result.ruleIndex}) does not match ruleId "${String(result.ruleId)}".`);
            }
            if (typeof result.level !== 'string' || !VALID_SARIF_LEVELS.has(result.level)) {
                errors.push(`runs[${runIdx}].results[${resIdx}].level (${JSON.stringify(result.level)}) is not a valid SARIF level.`);
            }
            const message = result.message as Record<string, unknown> | undefined;
            if (!message || typeof message.text !== 'string' || message.text.trim().length === 0) {
                errors.push(`runs[${runIdx}].results[${resIdx}].message.text must be a non-empty string.`);
            }
            if (result.locations !== undefined) {
                if (!Array.isArray(result.locations)) {
                    errors.push(`runs[${runIdx}].results[${resIdx}].locations must be an array when present.`);
                } else {
                    result.locations.forEach((rawLoc, locIdx) => {
                        const loc = rawLoc as Record<string, unknown> | undefined;
                        const phys = loc?.physicalLocation as Record<string, unknown> | undefined;
                        const artifact = phys?.artifactLocation as Record<string, unknown> | undefined;
                        const uri = artifact?.uri;
                        if (typeof uri !== 'string' || uri.length === 0) {
                            errors.push(`runs[${runIdx}].results[${resIdx}].locations[${locIdx}] must have a non-empty artifactLocation.uri.`);
                        } else {
                            if (uri.includes('\\') || /^[A-Za-z]:/.test(uri)) {
                                errors.push(`runs[${runIdx}].results[${resIdx}].locations[${locIdx}] artifactLocation.uri must not contain backslashes or drive letters: "${uri}".`);
                            }
                            if (!RFC3986_URI_REF_PATTERN.test(uri) || INVALID_PERCENT_ESCAPE_PATTERN.test(uri)) {
                                errors.push(`runs[${runIdx}].results[${resIdx}].locations[${locIdx}] artifactLocation.uri is not a valid RFC 3986 URI reference: "${uri}".`);
                            }
                        }
                        const region = phys?.region as Record<string, unknown> | undefined;
                        if (region !== undefined) {
                            const startLine = region.startLine;
                            if (typeof startLine !== 'number' || !Number.isInteger(startLine) || startLine < 1) {
                                errors.push(`runs[${runIdx}].results[${resIdx}].locations[${locIdx}].region.startLine must be an integer >= 1, received ${JSON.stringify(startLine)}.`);
                            }
                        }
                    });
                }
            }
        });
    });

    return { valid: errors.length === 0, errors };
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
    const ruleIndexMap = new Map<string, number>();
    const results: any[] = [];

    for (const ap of antiPatterns) {
        const safeId = sanitizeCliText(ap.id);
        const safeTitle = sanitizeCliText(ap.title);
        const safeCategory = sanitizeCliText(ap.category);
        const safeRationale = sanitizeCliText(ap.rationale, true);
        const safeExplanation = sanitizeCliText(ap.explanation, true);
        const safeFix = sanitizeCliText(ap.suggestedFix, true);

        if (!ruleMap.has(safeId)) {
            ruleIndexMap.set(safeId, ruleMap.size);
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

        const ruleIndex = ruleIndexMap.get(safeId)!;
        const level = toSarifLevel(ap.severity);

        if (ap.affectedItems && ap.affectedItems.length > 0) {
            for (const item of ap.affectedItems) {
                const startLine = toPositiveSarifLine(item.line);
                const safeDetail = sanitizeCliText(item.description || item.label);
                results.push({
                    ruleId: safeId,
                    ruleIndex,
                    level,
                    message: {
                        text: `${safeTitle}: ${safeDetail}`
                    },
                    locations: [
                        {
                            physicalLocation: {
                                artifactLocation: {
                                    uri: toSarifArtifactUri(item.uri, workspaceRoot)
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
                    ruleIndex,
                    level,
                    message: {
                        text: `${safeTitle}: ${safeExplanation}`
                    },
                    locations: [
                        {
                            physicalLocation: {
                                artifactLocation: {
                                    uri: toSarifArtifactUri(fileUri, workspaceRoot)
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
                ruleIndex,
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
    const sanitized = sanitizeCliText(value, false);
    const PH_REDACTED = '\u0001REDACTED\u0002';
    const PH_PRIVKEY = '\u0001REDACTED_PRIVATE_KEY\u0002';
    const PH_HOME = '\u0001HOME\u0002';

    return sanitized
        .replace(/\[REDACTED_PRIVATE_KEY\](?![(\[])/g, PH_PRIVKEY)
        .replace(/\[REDACTED\](?![(\[])/g, PH_REDACTED)
        .replace(/\[HOME\](?![(\[])/g, PH_HOME)
        .replace(/\\/g, '\\\\')
        .replace(/\|/g, '\\|')
        .replace(/`/g, '\\`')
        .replace(/\[/g, '\\[')
        .replace(/\]/g, '\\]')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(new RegExp(PH_PRIVKEY, 'g'), '[REDACTED_PRIVATE_KEY]')
        .replace(new RegExp(PH_REDACTED, 'g'), '[REDACTED]')
        .replace(new RegExp(PH_HOME, 'g'), '[HOME]');
}

/**
 * Wraps sanitized text in a CommonMark inline code span with a backtick fence
 * strictly longer than any internal backtick run, preventing code-span breakout
 * inside Markdown table cells (also escaping pipes and angle brackets).
 */
export function formatSafeMarkdownTableCodeCell(value: string): string {
    const clean = sanitizeCliText(value, false)
        .replace(/\\/g, '\\\\')
        .replace(/\|/g, '\\|')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
    const runs = clean.match(/`+/g);
    let maxRun = 0;
    if (runs) {
        for (const run of runs) {
            if (run.length > maxRun) {
                maxRun = run.length;
            }
        }
    }
    const fence = '`'.repeat(maxRun + 1);
    const needsPad =
        clean.length === 0 ||
        clean.startsWith('`') ||
        clean.endsWith('`') ||
        (clean.startsWith(' ') && clean.endsWith(' ') && clean.trim().length > 0);
    return needsPad ? `${fence} ${clean} ${fence}` : `${fence}${clean}${fence}`;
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
    if (metrics.frameworkSummary) {
        const fwLabel =
            metrics.frameworkSummary.frameworksDetected.length > 0
                ? metrics.frameworkSummary.frameworksDetected.join(', ')
                : 'ambiguous';
        lines.push(
            `| Frameworks / Static Completeness | ${escapeMarkdownTableCell(fwLabel)} · **${escapeMarkdownTableCell(metrics.frameworkSummary.staticCompleteness)}** |`
        );
    }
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
        const sev = formatSafeMarkdownTableCodeCell(ap.severity.toUpperCase());
        const ruleId = formatSafeMarkdownTableCodeCell(ap.id);
        const category = escapeMarkdownTableCell(ap.category);
        if (ap.affectedItems && ap.affectedItems.length > 0) {
            for (const item of ap.affectedItems.slice(0, 20)) {
                const loc = formatSafeMarkdownTableCodeCell(`${toRelativeArtifactUri(item.uri, workspaceRoot)}:${toPositiveSarifLine(item.line)}`);
                const detail = escapeMarkdownTableCell(item.description || item.label || ap.explanation);
                lines.push(`| ${sev} | ${ruleId} | ${category} | ${detail} | ${loc} |`);
            }
        } else {
            const detail = escapeMarkdownTableCell(ap.explanation);
            lines.push(`| ${sev} | ${ruleId} | ${category} | ${detail} | Workspace |`);
        }
    }

    return lines.join('\n');
}
