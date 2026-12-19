import * as assert from 'assert';
import { AntiPatternEngine } from '../../antiPatternEngine';
import { WorkspaceGraph } from '../../graph';
import { ProjectHealthMetrics } from '../../statistics';
import { SymbolCache } from '../../cache';

suite('Anti-Pattern Engine Test Suite', () => {
    let engine: AntiPatternEngine;
    let mockGraph: WorkspaceGraph;
    let symbolCache: SymbolCache;
    let baseMetrics: ProjectHealthMetrics;
    const ruleConfig = {
        "oversized-scenario": "warning",
        "oversized-feature": "info",
        "duplicated-steps": "error",
        "unused-steps": "info",
        "ambiguous-steps": "error",
        "undefined-steps": "error",
        "excessive-tags": "info",
        "inconsistent-formatting": "info"
    };

    setup(() => {
        engine = new AntiPatternEngine();
        symbolCache = new SymbolCache();
        mockGraph = new WorkspaceGraph(symbolCache);
        baseMetrics = {
            totalFiles: 1,
            totalFeatures: 1,
            totalScenarios: 1,
            totalBackgrounds: 0,
            totalSteps: 1,
            totalTags: 0,
            averageScenarioLength: 1,
            averageBackgroundLength: 0,
            undefinedSteps: [],
            tagFrequencies: [],
            stepAnalysis: {
                totalStepDefs: 1,
                unusedSteps: [],
                duplicatedSteps: [],
                ambiguousSteps: []
            },
            parseErrors: [],
            scores: { 
                complexity: 0, 
                maintainability: 100, 
                health: 100,
                maintainabilityPenalties: { unused: 0, duplicate: 0, undefined: 0 },
                complexityPenalties: { scenarioLength: 0, largestScenario: 0, backgroundLength: 0, largestFeature: 0 }
            },
            largestFeatures: [],
            largestScenarios: []
        };
    });

    test('Returns no anti-patterns for perfect health', () => {
        const ap = engine.generateAntiPatterns(mockGraph, baseMetrics, { rules: ruleConfig as any });
        assert.strictEqual(ap.length, 0);
    });

    test('UndefinedStepsRule triggers on undefined steps', () => {
        const metrics = { ...baseMetrics, undefinedSteps: [
            { keyword: 'Given', text: 'I am undefined', uri: 'file:///test.feature', line: 1 } as any
        ]};
        const ap = engine.generateAntiPatterns(mockGraph, metrics, { rules: ruleConfig as any });
        assert.strictEqual(ap.length, 1);
        assert.strictEqual(ap[0].title, 'Undefined Steps');
        assert.strictEqual(ap[0].severity, 'error');
        assert.strictEqual(ap[0].affectedItems?.length, 1);
        assert.strictEqual(ap[0].affectedItems![0].label, 'Step: Given I am undefined');
    });

    test('OversizedScenarioRule does not crash if graph is empty', () => {
        const ap = engine.generateAntiPatterns(mockGraph, baseMetrics, { rules: ruleConfig as any });
        assert.strictEqual(ap.length, 0);
    });
    
    test('AmbiguousStepsRule triggers on ambiguous steps', () => {
        const metrics = { ...baseMetrics, stepAnalysis: {
            ...baseMetrics.stepAnalysis,
            ambiguousSteps: [
                {
                    step: { keyword: 'Given', text: 'conflict', uri: 'file.feature', line: 1 },
                    matchingDefs: [
                        { uri: 'def1.py', line: 1, text: '.*' },
                        { uri: 'def2.py', line: 1, text: 'conflict.*' }
                    ]
                }
            ]
        } as any};
        
        const customConfig = { ...ruleConfig, "ambiguous-step-definition": "off" };
        const ap = engine.generateAntiPatterns(mockGraph, metrics, { rules: customConfig as any });
        assert.strictEqual(ap.length, 1);
        assert.strictEqual(ap[0].title, 'Ambiguous Steps in Feature Files');
        assert.strictEqual(ap[0].severity, 'error');
        assert.ok(ap[0].affectedItems![0].label.includes('Matches 2 defs'));
    });

    test('AmbiguousStepDefinitionsRule triggers on colliding step definitions', () => {
        const metrics = { ...baseMetrics, stepAnalysis: {
            ...baseMetrics.stepAnalysis,
            ambiguousSteps: [
                {
                    step: { keyword: 'Given', text: 'conflict', uri: 'file.feature', line: 1 },
                    matchingDefs: [
                        { uri: 'def1.py', line: 1, text: '.*', pattern: '.*' },
                        { uri: 'def2.py', line: 1, text: 'conflict.*', pattern: 'conflict.*' }
                    ]
                }
            ]
        } as any};
        
        const customConfig = { ...ruleConfig, "ambiguous-step": "off" };
        const ap = engine.generateAntiPatterns(mockGraph, metrics, { rules: customConfig as any });
        assert.strictEqual(ap.length, 2);
        assert.strictEqual(ap[0].title, 'Ambiguous Step Definition');
        assert.strictEqual(ap[0].severity, 'error'); // default severity
        assert.strictEqual(ap[0].affectedFiles[0], 'def1.py');
        assert.strictEqual(ap[1].title, 'Ambiguous Step Definition');
        assert.strictEqual(ap[1].affectedFiles[0], 'def2.py');
    });

    test('OversizedFeatureRule triggers when feature size > 20', () => {
        const metrics = { ...baseMetrics, largestFeatures: [
            { uri: 'file:///huge.feature', name: 'Huge Feature', size: 55 }
        ]};
        const ap = engine.generateAntiPatterns(mockGraph, metrics, { rules: ruleConfig as any });
        const oversizedFeat = ap.find(r => r.title.startsWith('Oversized Feature'));
        assert.ok(oversizedFeat);
        assert.strictEqual(oversizedFeat.severity, 'info');
        assert.ok(oversizedFeat.affectedFiles.includes('file:///huge.feature'));
    });

    test('OversizedScenarioRule triggers when scenario size > 10', () => {
        const metrics = { ...baseMetrics, largestScenarios: [
            { uri: 'file:///huge.feature', line: 1, name: 'Huge Scenario', size: 25 }
        ]};
        const ap = engine.generateAntiPatterns(mockGraph, metrics, { rules: ruleConfig as any });
        const oversizedScen = ap.find(r => r.title.startsWith('Oversized Scenario'));
        assert.ok(oversizedScen);
        assert.strictEqual(oversizedScen.severity, 'warning');
        assert.ok(oversizedScen.affectedFiles.includes('file:///huge.feature'));
    });

    test('DuplicatedStepsRule triggers when there are duplicated steps', () => {
        const metrics = { ...baseMetrics, stepAnalysis: {
            ...baseMetrics.stepAnalysis,
            duplicatedSteps: [
                {
                    pattern: 'duplicated',
                    stepDefs: [
                        { uri: 'file:///def1.py', line: 1 },
                        { uri: 'file:///def2.py', line: 5 }
                    ]
                }
            ]
        } as any};
        const ap = engine.generateAntiPatterns(mockGraph, metrics, { rules: ruleConfig as any });
        const dupRec = ap.find(r => r.title.startsWith('Duplicate Step Definition'));
        assert.ok(dupRec);
        assert.strictEqual(dupRec.severity, 'error');
        assert.strictEqual(dupRec.affectedItems?.length, 2);
    });

    test('UnusedStepsRule triggers when there are unused steps', () => {
        const metrics = { ...baseMetrics, stepAnalysis: {
            ...baseMetrics.stepAnalysis,
            unusedSteps: [
                { stepDef: { uri: 'file:///unused.py', line: 1, pattern: 'unused pattern' } }
            ]
        } as any};
        const ap = engine.generateAntiPatterns(mockGraph, metrics, { rules: ruleConfig as any });
        const unusedRec = ap.find(r => r.title === 'Unused Step Definitions');
        assert.ok(unusedRec);
        assert.strictEqual(unusedRec.severity, 'info');
        assert.strictEqual(unusedRec.affectedItems?.length, 1);
    });

    test('ExcessiveTagsRule triggers for scenario with > 5 tags', () => {
        mockGraph.setNodeForTest({
            id: 'scen1', type: 'Scenario', uri: 'file:///tags.feature', tags: ['@t1', '@t2', '@t3', '@t4', '@t5', '@t6'], name: 'Tagged Scenario'
        } as any as any);
        const ap = engine.generateAntiPatterns(mockGraph, baseMetrics, { rules: ruleConfig as any });
        const tagRec = ap.find(r => r.title.startsWith('Excessive Tags on Scenario'));
        assert.ok(tagRec);
        assert.strictEqual(tagRec.severity, 'info');
        
        mockGraph.deleteNodeForTest('scen1');
    });


    test('InconsistentFormattingRule triggers for steps with trailing spaces', () => {
        mockGraph.setNodeForTest({
            id: 'step1', type: 'Step', uri: 'file:///format.feature', text: 'Step with space '
        } as any as any);
        const ap = engine.generateAntiPatterns(mockGraph, baseMetrics, { rules: ruleConfig as any });
        const formatRec = ap.find(r => r.title === 'Inconsistent Formatting: Trailing Spaces');
        assert.ok(formatRec);
        assert.strictEqual(formatRec.severity, 'info');
        
        mockGraph.deleteNodeForTest('step1');
    });
    
    test('Severity Configuration Overrides work', () => {
        const metrics = { ...baseMetrics, largestScenarios: [
            { uri: 'file:///huge.feature', line: 1, name: 'Huge Scenario', size: 25 }
        ]};
        const customConfig = { ...ruleConfig, "oversized-scenario": "off" };
        const apOff = engine.generateAntiPatterns(mockGraph, metrics, { rules: customConfig as any });
        assert.strictEqual(apOff.length, 0, 'Should be 0 because rule is turned off');
        
        const customConfigError = { ...ruleConfig, "oversized-scenario": "error" };
        const apError = engine.generateAntiPatterns(mockGraph, metrics, { rules: customConfigError as any });
        assert.strictEqual(apError.length, 1);
        assert.strictEqual(apError[0].severity, 'error');
    });

    test('Flat object thresholds (maxSteps) apply cleanly to oversized-scenario and oversized-feature', () => {
        const metrics = {
            ...baseMetrics,
            largestScenarios: [{ uri: 'file:///scen.feature', line: 3, name: 'Medium Scenario', size: 18 }],
            largestFeatures: [{ uri: 'file:///feat.feature', name: 'Large Feature', size: 65 }]
        };

        // Raising thresholds above current sizes suppresses both findings
        const relaxed = engine.generateAntiPatterns(mockGraph, metrics, {
            rules: {
                'oversized-scenario': { severity: 'warning', maxSteps: 20 },
                'oversized-feature': { severity: 'info', maxSteps: 80 }
            }
        });
        assert.strictEqual(relaxed.length, 0);

        // Lowering thresholds flags both with custom severities and threshold text
        const strict = engine.generateAntiPatterns(mockGraph, metrics, {
            rules: {
                'oversized-scenario': { severity: 'error', maxSteps: 10 },
                'oversized-feature': { maxSteps: 60 }
            }
        });
        const scenFinding = strict.find(r => r.id === 'oversized-scenario');
        const featFinding = strict.find(r => r.id === 'oversized-feature');
        assert.ok(scenFinding);
        assert.strictEqual(scenFinding.severity, 'error');
        assert.ok(scenFinding.explanation.includes('more than 10 steps'));
        assert.ok(featFinding);
        assert.strictEqual(featFinding.severity, 'info'); // preserves default severity when omitted
        assert.ok(featFinding.explanation.includes('more than 60 steps'));
    });

    test('Legacy nested params thresholds remain backwards-compatible and flat keys take precedence', () => {
        const metrics = {
            ...baseMetrics,
            largestScenarios: [{ uri: 'file:///scen.feature', line: 3, name: 'Medium Scenario', size: 18 }]
        };

        const legacyNested = engine.generateAntiPatterns(mockGraph, metrics, {
            rules: {
                'oversized-scenario': { severity: 'error', params: { maxSteps: 20 } }
            }
        });
        assert.strictEqual(legacyNested.length, 0);

        const flatOverridesNested = engine.generateAntiPatterns(mockGraph, metrics, {
            rules: {
                'oversized-scenario': { severity: 'error', maxSteps: 12, params: { maxSteps: 25 } }
            }
        });
        assert.strictEqual(flatOverridesNested.length, 1);
        assert.ok(flatOverridesNested[0].explanation.includes('more than 12 steps'));
    });

    test('ExcessiveTagsRule supports maxTags shorthand and specific maxFeatureTags/maxScenarioTags overrides', () => {
        mockGraph.setNodeForTest({
            id: 'feat1', type: 'Feature', uri: 'file:///tags.feature', line: 1,
            tags: ['@f1', '@f2', '@f3', '@f4', '@f5', '@f6'], name: 'Tagged Feature'
        } as any);
        mockGraph.setNodeForTest({
            id: 'scen1', type: 'Scenario', uri: 'file:///tags.feature', line: 5,
            tags: ['@s1', '@s2', '@s3', '@s4', '@s5', '@s6'], name: 'Tagged Scenario'
        } as any);

        try {
            // maxTags: 7 silences both (6 <= 7)
            const raised = engine.generateAntiPatterns(mockGraph, baseMetrics, {
                rules: { 'excessive-tags': { severity: 'warning', maxTags: 7 } }
            });
            assert.strictEqual(raised.filter(r => r.id === 'excessive-tags').length, 0);

            // maxTags: 7 with maxFeatureTags: 4 flags only the feature
            const split = engine.generateAntiPatterns(mockGraph, baseMetrics, {
                rules: { 'excessive-tags': { severity: 'warning', maxTags: 7, maxFeatureTags: 4 } }
            });
            const tagFindings = split.filter(r => r.id === 'excessive-tags');
            assert.strictEqual(tagFindings.length, 1);
            assert.strictEqual(tagFindings[0].title, 'Excessive Tags on Feature');
            assert.strictEqual(tagFindings[0].severity, 'warning');
        } finally {
            mockGraph.deleteNodeForTest('feat1');
            mockGraph.deleteNodeForTest('scen1');
        }
    });

    test('Canonical rule ID undefined-step maps to UndefinedStepsRule', () => {
        const metrics = {
            ...baseMetrics,
            undefinedSteps: [{ keyword: 'Given', text: 'unmapped', uri: 'file:///test.feature', line: 1 } as any]
        };
        const apOff = engine.generateAntiPatterns(mockGraph, metrics, {
            rules: { 'undefined-step': 'off' }
        });
        assert.strictEqual(apOff.length, 0);
    });
});
