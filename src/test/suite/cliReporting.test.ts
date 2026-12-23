import * as assert from 'assert';
import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import {
    applySuppressionsToAntiPatterns,
    escapeMarkdownTableCell,
    formatAntiPatternsAsMarkdown,
    formatAntiPatternsAsSarif,
    shouldFailForSeverity
} from '../../cli/sarif';
import type { AntiPattern } from '../../antiPatternEngine';
import type { ProjectHealthMetrics } from '../../statistics';
import { SuppressionEngine } from '../../suppressions';

suite('CLI SARIF, Markdown, Suppressions & Severity Gates Suite', () => {
    const sampleMetrics: ProjectHealthMetrics = {
        totalFiles: 3,
        totalFeatures: 3,
        totalScenarios: 10,
        totalBackgrounds: 1,
        totalSteps: 45,
        totalTags: 4,
        averageScenarioLength: 4.5,
        averageBackgroundLength: 2,
        largestFeatures: [],
        largestScenarios: [],
        undefinedSteps: [],
        tagFrequencies: [{ name: '@smoke', count: 4, files: ['/workspace/features/login.feature'] }],
        stepAnalysis: {
            totalStepDefs: 10,
            unusedSteps: [],
            duplicatedSteps: [],
            ambiguousSteps: []
        },
        parseErrors: [],
        scores: {
            health: 88,
            maintainability: 90,
            complexity: 85,
            maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 10 },
            complexityPenalties: { scenarioLength: 5, largestScenario: 5, backgroundLength: 0, largestFeature: 5 }
        }
    };

    const sampleAntiPatterns: AntiPattern[] = [
        {
            id: 'undefined-step',
            title: 'Undefined Step',
            category: 'Correctness',
            explanation: 'Found 1 undefined step.',
            rationale: 'Undefined steps fail execution.',
            severity: 'error',
            affectedFiles: ['/workspace/features/login.feature'],
            affectedItems: [
                {
                    label: 'Given missing step',
                    description: 'Step has no matching Python definition.',
                    uri: '/workspace/features/login.feature',
                    line: 9,
                    scopeType: 'step',
                    scopeValue: 'missing step'
                }
            ],
            suggestedFix: 'Implement the step definition in Python.'
        },
        {
            id: 'oversized-feature',
            title: 'Oversized Feature',
            category: 'Maintainability',
            explanation: 'Feature exceeds 50 steps.',
            rationale: 'Large features are harder to maintain.',
            severity: 'info',
            affectedFiles: ['/workspace/features/big.feature'],
            affectedItems: [
                {
                    label: 'Big Feature (60 steps)',
                    uri: '/workspace/features/big.feature',
                    line: 0,
                    scopeType: 'feature',
                    scopeValue: 'Big Feature'
                }
            ],
            suggestedFix: 'Split the feature file.'
        }
    ];

    test('shouldFailForSeverity respects fail-on thresholds', () => {
        const infoOnly = [sampleAntiPatterns[1]];
        assert.strictEqual(shouldFailForSeverity(infoOnly, 'error'), false);
        assert.strictEqual(shouldFailForSeverity(infoOnly, 'warning'), false);
        assert.strictEqual(shouldFailForSeverity(infoOnly, 'info'), true);
        assert.strictEqual(shouldFailForSeverity(sampleAntiPatterns, 'error'), true);
        assert.strictEqual(shouldFailForSeverity(sampleAntiPatterns, 'none'), false);
    });

    test('formatAntiPatternsAsSarif generates valid SARIF 2.1.0 payload', () => {
        const sarif = formatAntiPatternsAsSarif(sampleAntiPatterns, '1.8.7', '/workspace') as any;
        assert.strictEqual(sarif.version, '2.1.0');
        assert.strictEqual(sarif.runs.length, 1);
        assert.strictEqual(sarif.runs[0].tool.driver.name, 'Gherkin PowerTools');
        assert.strictEqual(sarif.runs[0].tool.driver.version, '1.8.7');
        assert.strictEqual(sarif.runs[0].tool.driver.rules.length, 2);
        assert.strictEqual(sarif.runs[0].results.length, 2);

        const first = sarif.runs[0].results[0];
        assert.strictEqual(first.ruleId, 'undefined-step');
        assert.strictEqual(first.ruleIndex, 0);
        assert.strictEqual(first.level, 'error');
        assert.strictEqual(first.locations[0].physicalLocation.region.startLine, 9);
        assert.strictEqual(sarif.runs[0].results[1].ruleIndex, 1);
        assert.strictEqual(sarif.runs[0].results[1].locations[0].physicalLocation.region.startLine, 1);
    });

    test('formatAntiPatternsAsMarkdown outputs summary metrics and findings table', () => {
        const md = formatAntiPatternsAsMarkdown(sampleAntiPatterns, sampleMetrics, '/workspace');
        assert.ok(md.includes('Overall Health Score | **88/100**'));
        assert.ok(md.includes('`undefined-step`'));
        assert.ok(md.includes('`oversized-feature`'));
    });

    test('escapeMarkdownTableCell escapes backslashes before pipes and collapses newlines', () => {
        assert.strictEqual(escapeMarkdownTableCell('a\\|b|c\nd\r\ne'), 'a\\\\\\|b\\|c d e');
        const withSpecialChars: AntiPattern[] = [
            {
                ...sampleAntiPatterns[0],
                affectedItems: [
                    {
                        ...sampleAntiPatterns[0].affectedItems![0],
                        description: 'Regex C:\\path\\|pipe\nline2'
                    }
                ]
            }
        ];
        const md = formatAntiPatternsAsMarkdown(withSpecialChars, sampleMetrics, '/workspace');
        assert.ok(md.includes('Regex C:\\\\path\\\\\\|pipe line2'));
    });

    test('applySuppressionsToAntiPatterns filters findings present in suppression ledger', () => {
        const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gherkin-pt-supp-'));
        try {
            const engine = new SuppressionEngine(tmpDir);
            const featurePath = path.join(tmpDir, 'features', 'big.feature');
            engine.addSuppression({
                ruleId: 'oversized-feature',
                uri: featurePath,
                scopeType: 'feature',
                scopeValue: 'Big Feature',
                reason: 'Accepted legacy feature'
            });

            const patterns: AntiPattern[] = [
                {
                    ...sampleAntiPatterns[1],
                    affectedFiles: [featurePath],
                    affectedItems: [
                        {
                            label: 'Big Feature (60 steps)',
                            uri: featurePath,
                            line: 0,
                            scopeType: 'feature',
                            scopeValue: 'Big Feature'
                        }
                    ]
                }
            ];

            const remaining = applySuppressionsToAntiPatterns(patterns, engine);
            assert.strictEqual(remaining.length, 0);
        } finally {
            fs.rmSync(tmpDir, { recursive: true, force: true });
        }
    });

    test('formatAntiPatternsAsSarif covers affectedFiles-only, workspace-level findings, and all severities', () => {
        const workspaceRoot = path.resolve(os.tmpdir(), 'gherkin-pt-sarif-ws');
        const stylePath = path.join(workspaceRoot, 'features', 'style.feature');
        const patterns: AntiPattern[] = [
            {
                id: 'file-only-info',
                title: 'File Only Info',
                category: 'Style',
                severity: 'info',
                explanation: 'File-level informational finding',
                rationale: 'Keeps features tidy',
                suggestedFix: 'Clean up file',
                affectedFiles: [stylePath]
            },
            {
                id: 'workspace-hint',
                title: 'Workspace Hint',
                category: 'Maintainability',
                severity: 'hint',
                explanation: 'Global workspace advisory',
                rationale: 'General health',
                suggestedFix: 'Review suite',
                affectedFiles: []
            }
        ];

        const sarif = formatAntiPatternsAsSarif(patterns, '1.8.8', workspaceRoot) as any;
        assert.strictEqual(sarif.runs[0].results.length, 2);
        assert.strictEqual(sarif.runs[0].results[0].level, 'note');
        assert.strictEqual(
            sarif.runs[0].results[0].locations?.[0].physicalLocation.artifactLocation.uri,
            'features/style.feature'
        );
        assert.strictEqual(sarif.runs[0].results[1].level, 'note');
        assert.strictEqual(sarif.runs[0].results[1].locations, undefined);

        const mdWithWorkspace = formatAntiPatternsAsMarkdown(patterns, sampleMetrics, workspaceRoot);
        assert.ok(mdWithWorkspace.includes('| `INFO` | `file-only-info` |'));
        assert.ok(mdWithWorkspace.includes('| Workspace |'));

        const mdClean = formatAntiPatternsAsMarkdown([], sampleMetrics, '/workspace');
        assert.ok(mdClean.includes('No BDD anti-patterns or structural issues detected.'));
    });
});
