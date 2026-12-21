import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import {
    ExecutionRun,
    ScenarioExecution,
    StepExecution,
    createDefaultCapabilities
} from '../../executionInspector/core';
import {
    buildAllScenarioOutlineResults,
    buildFailureSignature,
    computeCumulativeStepCosts,
    computeExecutionAvailability,
    computeExecutionCounts,
    computeFailureClusters,
    computeFeatureBreakdown,
    computePerformanceSummary,
    computeRunAnalytics,
    computeRunComparisonDelta,
    computeRunDurationMs,
    computeTagBreakdown,
    findPreviousCompletedRun,
    formatExecutionSummaryMarkdown,
    getComparableRuns,
    getExecutableLeafScenarios,
    getScenarioComparisonKey,
    resolveBaselineRun
} from '../../executionInspector/analytics';
import * as modelsBarrel from '../../executionInspector/models';

function deepFreeze<T>(value: T): T {
    if (value && typeof value === 'object') {
        Object.freeze(value);
        for (const key of Object.keys(value as Record<string, unknown>)) {
            deepFreeze((value as Record<string, unknown>)[key]);
        }
    }
    return value;
}

function makeStep(overrides: Partial<StepExecution> = {}): StepExecution {
    return {
        id: 'step-1',
        index: 0,
        keyword: 'Given',
        text: 'a user exists',
        status: 'passed',
        durationMs: 20,
        timingSource: 'framework',
        startTime: 1000,
        endTime: 1020,
        location: { uri: 'file:///ws/login.feature', line: 5, displayPath: 'login.feature' },
        implementationLocation: { uri: 'file:///ws/steps/auth.py', line: 12, displayPath: 'auth.py' },
        implementationName: 'step_user_exists',
        implementationPattern: 'a user exists',
        ...overrides
    };
}

function makeScenario(overrides: Partial<ScenarioExecution> = {}): ScenarioExecution {
    return {
        id: 'file:///ws/login.feature#scenario:4',
        workspaceId: 'file:///ws',
        framework: 'Behave',
        featureId: 'file:///ws/login.feature',
        featureName: 'Login',
        featureUri: 'file:///ws/login.feature',
        scenarioId: 'file:///ws/login.feature#scenario:4',
        scenarioName: 'Valid login',
        isOutlineExample: false,
        line: 4,
        status: 'passed',
        startTime: 1000,
        endTime: 1050,
        durationMs: 50,
        timingSource: 'framework',
        timingComplete: true,
        tags: ['@smoke', '@auth'],
        steps: [makeStep()],
        output: '',
        ...overrides
    };
}

function makeRun(overrides: Partial<ExecutionRun> = {}): ExecutionRun {
    return {
        id: 'run-1',
        sequenceNumber: 1,
        name: 'Auth Suite',
        framework: 'Behave',
        mode: 'run',
        workspaceId: 'file:///ws',
        workspaceName: 'ws',
        status: 'passed',
        startTime: 1000,
        endTime: 1200,
        durationMs: 200,
        wallClockTimingSource: 'observed',
        totalSelected: 1,
        capabilities: createDefaultCapabilities({
            stepStatus: true,
            stepDurations: true,
            stepTimestamps: true,
            hookDurations: true,
            executionLogs: true,
            stepOutput: true,
            sourceNavigation: true,
            debugging: true,
            outlineExampleGranularity: true,
            structuredAssertionDiff: true
        }),
        scenarios: [makeScenario()],
        output: '',
        outputTruncated: false,
        ...overrides
    };
}

suite('Pure Execution Analytics Services (No VS Code Host) Test Suite', () => {
    test('Pure analytics modules have zero vscode imports and models.ts barrel re-exports the single canonical implementation', () => {
        const repoRoot = path.resolve(__dirname, '..', '..', '..');
        const pureFiles = [
            path.join(repoRoot, 'src', 'executionInspector', 'core.ts'),
            path.join(repoRoot, 'src', 'executionInspector', 'vocabulary.ts'),
            path.join(repoRoot, 'src', 'executionInspector', 'models.ts'),
            path.join(repoRoot, 'src', 'executionInspector', 'analytics', 'index.ts'),
            path.join(repoRoot, 'src', 'executionInspector', 'analytics', 'statistics.ts'),
            path.join(repoRoot, 'src', 'executionInspector', 'analytics', 'grouping.ts'),
            path.join(repoRoot, 'src', 'executionInspector', 'analytics', 'comparison.ts'),
            path.join(repoRoot, 'src', 'executionInspector', 'analytics', 'parameterInsights.ts')
        ];
        for (const filePath of pureFiles) {
            const source = fs.readFileSync(filePath, 'utf8');
            assert.ok(
                !/from\s+['"]vscode['"]|require\(['"]vscode['"]\)/.test(source),
                `Pure module ${path.basename(filePath)} must not import vscode`
            );
        }

        // Single canonical implementation: barrel references must be strictly identical
        assert.strictEqual(modelsBarrel.computeExecutionCounts, computeExecutionCounts);
        assert.strictEqual(modelsBarrel.computePerformanceSummary, computePerformanceSummary);
        assert.strictEqual(modelsBarrel.computeCumulativeStepCosts, computeCumulativeStepCosts);
        assert.strictEqual(modelsBarrel.computeFeatureBreakdown, computeFeatureBreakdown);
        assert.strictEqual(modelsBarrel.computeTagBreakdown, computeTagBreakdown);
        assert.strictEqual(modelsBarrel.computeFailureClusters, computeFailureClusters);
        assert.strictEqual(modelsBarrel.buildFailureSignature, buildFailureSignature);
        assert.strictEqual(modelsBarrel.computeRunComparisonDelta, computeRunComparisonDelta);
        assert.strictEqual(modelsBarrel.computeRunAnalytics, computeRunAnalytics);
        assert.strictEqual(modelsBarrel.computeRunDurationMs, computeRunDurationMs);
        assert.strictEqual(modelsBarrel.getComparableRuns, getComparableRuns);
        assert.strictEqual(modelsBarrel.findPreviousCompletedRun, findPreviousCompletedRun);
        assert.strictEqual(modelsBarrel.resolveBaselineRun, resolveBaselineRun);
        assert.strictEqual(modelsBarrel.formatExecutionSummaryMarkdown, formatExecutionSummaryMarkdown);
    });

    test('Normal success case: computeRunAnalytics and Markdown summary are deterministic and reconcile identically', () => {
        const baselineRun = makeRun({
            id: 'run-base',
            sequenceNumber: 1,
            status: 'passed',
            durationMs: 300,
            totalSelected: 2,
            scenarios: [
                makeScenario({
                    id: 'sc-1',
                    scenarioId: 'sc-1',
                    scenarioName: 'Login ok',
                    status: 'passed',
                    durationMs: 120
                }),
                makeScenario({
                    id: 'sc-2',
                    scenarioId: 'sc-2',
                    scenarioName: 'Checkout ok',
                    featureId: 'file:///ws/checkout.feature',
                    featureName: 'Checkout',
                    featureUri: 'file:///ws/checkout.feature',
                    line: 10,
                    status: 'passed',
                    durationMs: 180,
                    tags: ['@checkout']
                })
            ]
        });

        const currentRun = makeRun({
            id: 'run-cur',
            sequenceNumber: 2,
            status: 'failed',
            durationMs: 250,
            totalSelected: 2,
            scenarios: [
                makeScenario({
                    id: 'sc-1',
                    scenarioId: 'sc-1',
                    scenarioName: 'Login ok',
                    status: 'passed',
                    durationMs: 100,
                    steps: [
                        makeStep({ id: 's1', durationMs: 40 }),
                        makeStep({ id: 's2', keyword: 'Then', text: 'dashboard loads', durationMs: 60, implementationLocation: { uri: 'file:///ws/steps/ui.py', line: 8 } })
                    ]
                }),
                makeScenario({
                    id: 'sc-2',
                    scenarioId: 'sc-2',
                    scenarioName: 'Checkout ok',
                    featureId: 'file:///ws/checkout.feature',
                    featureName: 'Checkout',
                    featureUri: 'file:///ws/checkout.feature',
                    line: 10,
                    status: 'failed',
                    durationMs: 150,
                    tags: ['@checkout', '@smoke'],
                    steps: [
                        makeStep({
                            id: 's3',
                            keyword: 'When',
                            text: 'payment submits',
                            status: 'failed',
                            durationMs: 150,
                            error: {
                                message: 'AssertionError: expected 200 but got 500',
                                exceptionType: 'AssertionError'
                            }
                        })
                    ],
                    error: {
                        message: 'AssertionError: expected 200 but got 500',
                        exceptionType: 'AssertionError'
                    }
                })
            ]
        });

        const allRuns = [currentRun, baselineRun];
        const first = computeRunAnalytics(currentRun, { allRuns, nowMs: 5000, topN: 5 });
        const second = computeRunAnalytics(currentRun, { allRuns, nowMs: 5000, topN: 5 });

        assert.deepStrictEqual(first, second, 'Pure analytics must be 100% deterministic across repeated calls');
        assert.strictEqual(first.durationMs, 250);
        assert.strictEqual(first.counts.passed, 1);
        assert.strictEqual(first.counts.failedTotal, 1);
        assert.strictEqual(first.counts.executed, 2);
        assert.strictEqual(first.counts.passRatePercent, 50);
        assert.strictEqual(first.featureBreakdown.length, 2);
        assert.strictEqual(first.tagBreakdown.find(t => t.tag === '@smoke')?.total, 2);
        assert.strictEqual(first.failureClusters.length, 1);
        assert.strictEqual(first.failureClusters[0].count, 1);
        assert.strictEqual(first.comparableRuns.length, 1);
        assert.strictEqual(first.baselineRun?.id, 'run-base');
        assert.strictEqual(first.comparisonDelta?.regressionScenarioIds.length, 1);
        assert.strictEqual(first.comparisonDelta?.passRateDelta, -50);

        const md = formatExecutionSummaryMarkdown(currentRun, first.comparisonDelta);
        assert.ok(md.includes('50.0%'));
        assert.ok(md.includes('1 passed, 1 failed, 0 skipped'));
        assert.ok(md.includes('1 new regression(s)'));
        assert.ok(md.includes('vs Run #1'));
    });

    test('Empty inputs return safe zero-crash defaults without fabricating metrics', () => {
        const emptyRun = makeRun({
            id: 'run-empty',
            status: 'passed',
            totalSelected: 0,
            durationMs: undefined,
            scenarios: []
        });

        const analytics = computeRunAnalytics(emptyRun, {
            allRuns: [],
            compareRunId: 'does-not-exist',
            nowMs: 9000
        });

        assert.strictEqual(analytics.durationMs, undefined);
        assert.strictEqual(analytics.counts.total, 0);
        assert.strictEqual(analytics.counts.executed, 0);
        assert.strictEqual(analytics.counts.passRatePercent, undefined);
        assert.strictEqual(analytics.performance.hasTimingData, false);
        assert.deepStrictEqual(analytics.cumulativeStepCosts, []);
        assert.deepStrictEqual(analytics.featureBreakdown, []);
        assert.deepStrictEqual(analytics.tagBreakdown, []);
        assert.deepStrictEqual(analytics.failureClusters, []);
        assert.deepStrictEqual(analytics.comparableRuns, []);
        assert.strictEqual(analytics.baselineRun, undefined);
        assert.strictEqual(analytics.comparisonDelta, undefined);
        assert.deepStrictEqual(analytics.outlineResultsByScenarioId, {});

        assert.deepStrictEqual(getComparableRuns([], undefined), []);
        assert.strictEqual(findPreviousCompletedRun([], 'missing'), undefined);
        assert.strictEqual(resolveBaselineRun([], emptyRun, 'missing'), undefined);
        assert.strictEqual(computeRunDurationMs(undefined, 9000), undefined);

        const md = formatExecutionSummaryMarkdown(emptyRun, analytics.comparisonDelta);
        assert.ok(md.includes('no test cases selected'));
    });

    test('Missing and malformed fields are handled defensively without throwing or fabricating values', () => {
        const malformedRun = {
            id: 'run-malformed',
            sequenceNumber: 3,
            name: '',
            framework: undefined,
            mode: 'run',
            workspaceId: 'file:///ws',
            status: 'running',
            startTime: Number.NaN,
            durationMs: -42,
            totalSelected: Number.NaN,
            capabilities: undefined,
            scenarios: [
                null,
                {
                    id: 'sc-missing',
                    featureId: '',
                    featureName: '',
                    scenarioId: 'sc-missing',
                    scenarioName: 'Sparse scenario',
                    isOutlineExample: false,
                    status: 'failed',
                    durationMs: Number.POSITIVE_INFINITY,
                    steps: undefined,
                    tags: [null, '  ', '@valid'],
                    output: ''
                }
            ],
            output: '',
            outputTruncated: false
        } as unknown as ExecutionRun;

        const analytics = computeRunAnalytics(malformedRun, {
            allRuns: [malformedRun],
            nowMs: 5000,
            topN: -3
        });

        assert.strictEqual(analytics.durationMs, undefined);
        assert.strictEqual(analytics.counts.discovered, 1);
        assert.strictEqual(analytics.counts.failedTotal, 1);
        assert.strictEqual(analytics.performance.measuredScenarios, 0);
        assert.strictEqual(analytics.performance.wallClockDurationMs, undefined);
        assert.strictEqual(analytics.tagBreakdown.length, 1);
        assert.strictEqual(analytics.tagBreakdown[0].tag, '@valid');
        assert.strictEqual(analytics.failureClusters.length, 1);
        assert.strictEqual(analytics.failureClusters[0].isAmbiguous, true);
        assert.strictEqual(analytics.availability.allSourcesMissing, true);

        // Active run with valid startTime uses explicit nowMs deterministically
        const activeRun = makeRun({ status: 'running', startTime: 2000, durationMs: undefined });
        assert.strictEqual(computeRunDurationMs(activeRun, 3750), 1750);
        assert.strictEqual(computeRunDurationMs(activeRun, 1500), 0); // clock skew clamped to 0
    });

    test('Duplicates across scenarios, outline containers, steps, tags, and run lists are deduplicated cleanly', () => {
        const outlineRow1 = makeScenario({
            id: 'file:///ws/o.feature#row:10',
            scenarioId: 'file:///ws/o.feature#outline:4',
            scenarioName: 'Outline login',
            isOutlineExample: true,
            exampleGroup: 'Valid',
            exampleColumns: ['user'],
            exampleValues: ['alice'],
            exampleLabel: 'alice',
            line: 10,
            durationMs: 30,
            tags: ['@auth', '@auth', ' @auth '],
            steps: [
                makeStep({ id: 'dup-step', durationMs: 30 }),
                makeStep({ id: 'dup-step', durationMs: 30 }) // duplicate step ID within same scenario
            ]
        });
        const outlineParentContainer = makeScenario({
            id: 'file:///ws/o.feature#outline:4',
            scenarioId: 'file:///ws/o.feature#outline:4',
            scenarioName: 'Outline login',
            isOutlineExample: false,
            line: 4,
            durationMs: 30
        });
        const dupScenarioSameId = makeScenario({
            id: 'file:///ws/o.feature#row:10',
            scenarioId: 'file:///ws/o.feature#outline:4',
            scenarioName: 'Outline login',
            isOutlineExample: true,
            line: 10,
            durationMs: 999
        });
        const regularWithTestItem = makeScenario({
            id: 'sc-a',
            scenarioId: 'sc-a',
            testItemId: 'ti-1',
            durationMs: 40
        });
        const dupByTestItem = makeScenario({
            id: 'sc-a-dup',
            scenarioId: 'sc-a-dup',
            testItemId: 'ti-1',
            durationMs: 400
        });

        const run = makeRun({
            id: 'run-dup',
            sequenceNumber: 2,
            totalSelected: 2,
            scenarios: [outlineParentContainer, outlineRow1, dupScenarioSameId, regularWithTestItem, dupByTestItem]
        });
        const base = makeRun({ id: 'run-base', sequenceNumber: 1, status: 'passed' });

        assert.strictEqual(getExecutableLeafScenarios(run).length, 2);
        const analytics = computeRunAnalytics(run, { allRuns: [run, base, base] });
        assert.strictEqual(analytics.counts.discovered, 2);
        assert.strictEqual(analytics.counts.passed, 2);
        assert.strictEqual(analytics.performance.totalSteps, 2); // 1 deduplicated step in outlineRow1 + 1 in regularWithTestItem
        assert.strictEqual(analytics.cumulativeStepCosts[0].callCount, 2);
        assert.strictEqual(analytics.tagBreakdown.find(t => t.tag === '@auth')?.total, 2);
        assert.strictEqual(analytics.comparableRuns.length, 1); // duplicate base run deduplicated
    });

    test('Immutability: deep-frozen inputs are never mutated and mutating returned analytics never corrupts inputs', () => {
        const outlineRow = makeScenario({
            id: 'file:///ws/o.feature#row:9',
            scenarioId: 'file:///ws/o.feature#outline:3',
            scenarioName: 'Matrix',
            isOutlineExample: true,
            exampleGroup: 'Cases',
            exampleGroupIndex: 0,
            exampleRowIndex: 0,
            exampleColumns: ['a', 'b'],
            exampleValues: ['1', '2'],
            exampleLabel: '1 | 2',
            status: 'failed',
            durationMs: 45,
            tags: ['@matrix'],
            steps: [
                makeStep({
                    id: 'st-fail',
                    status: 'failed',
                    durationMs: 45,
                    error: { message: 'AssertionError: boom', exceptionType: 'AssertionError' }
                })
            ],
            error: { message: 'AssertionError: boom', exceptionType: 'AssertionError' }
        });

        const baseRun = deepFreeze(makeRun({
            id: 'frozen-base',
            sequenceNumber: 1,
            status: 'passed',
            scenarios: [makeScenario({ id: 'file:///ws/o.feature#row:9', scenarioId: 'file:///ws/o.feature#outline:3', scenarioName: 'Matrix', isOutlineExample: true, exampleGroup: 'Cases', exampleColumns: ['a', 'b'], exampleValues: ['1', '2'], exampleLabel: '1 | 2', status: 'passed', durationMs: 25 })]
        }));
        const curRun = deepFreeze(makeRun({
            id: 'frozen-cur',
            sequenceNumber: 2,
            status: 'failed',
            scenarios: [outlineRow]
        }));
        const frozenRuns = deepFreeze([curRun, baseRun]);

        // Every pure function must succeed without throwing TypeError on deep-frozen inputs
        const bundle = computeRunAnalytics(curRun, { allRuns: frozenRuns, nowMs: 4000 });
        const md = formatExecutionSummaryMarkdown(curRun, bundle.comparisonDelta);
        assert.ok(md.length > 0);
        assert.strictEqual(computeExecutionAvailability(curRun).steps, 'available');
        assert.ok(getScenarioComparisonKey(outlineRow, curRun).length > 0);
        assert.ok(buildAllScenarioOutlineResults(curRun)['file:///ws/o.feature#row:9']);

        // Mutate returned analytics objects and verify original frozen inputs remain untouched
        bundle.performance.slowestSteps[0].location!.line = 9999;
        bundle.cumulativeStepCosts[0].implementationLocation!.line = 8888;
        bundle.failureClusters[0].scenarioIds.push('injected');
        bundle.outlineResultsByScenarioId['file:///ws/o.feature#row:9'].blocks[0].rows[0].values.push('corrupted');

        assert.strictEqual(curRun.scenarios[0].steps[0].location?.line, 5);
        assert.strictEqual(curRun.scenarios[0].steps[0].implementationLocation?.line, 12);
        assert.deepStrictEqual(curRun.scenarios[0].exampleValues, ['1', '2']);
    });

    test('Failure paths: incompatible baselines, active baselines, and ambiguous duplicates do not corrupt state', () => {
        const otherWorkspaceRun = makeRun({
            id: 'run-other-ws',
            sequenceNumber: 1,
            workspaceId: 'file:///other-ws',
            status: 'passed'
        });
        const otherFrameworkRun = makeRun({
            id: 'run-other-fw',
            sequenceNumber: 2,
            framework: 'CucumberJS',
            status: 'passed'
        });
        const activeRun = makeRun({
            id: 'run-active',
            sequenceNumber: 3,
            status: 'running'
        });
        const validBase = makeRun({
            id: 'run-valid-base',
            sequenceNumber: 4,
            mode: 'debug',
            status: 'passed',
            scenarios: [
                makeScenario({ id: 'dup-1', scenarioName: 'Same Name', status: 'passed' }),
                makeScenario({ id: 'dup-2', scenarioName: 'Same Name', status: 'passed' })
            ]
        });
        const erroredCurrent = makeRun({
            id: 'run-err',
            sequenceNumber: 5,
            mode: 'run',
            status: 'errored',
            totalSelected: 3,
            scenarios: [
                makeScenario({ id: 'dup-1', scenarioName: 'Same Name', status: 'failed' })
            ]
        });

        const allRuns = [erroredCurrent, validBase, activeRun, otherFrameworkRun, otherWorkspaceRun];

        // Requesting an incompatible or non-terminal compareRunId must safely fall back to validBase
        assert.strictEqual(resolveBaselineRun(allRuns, erroredCurrent, 'run-other-ws')?.id, 'run-valid-base');
        assert.strictEqual(resolveBaselineRun(allRuns, erroredCurrent, 'run-other-fw')?.id, 'run-valid-base');
        assert.strictEqual(resolveBaselineRun(allRuns, erroredCurrent, 'run-active')?.id, 'run-valid-base');

        // Direct cross-workspace comparison must return undefined rather than throwing
        assert.strictEqual(computeRunComparisonDelta(erroredCurrent, otherWorkspaceRun), undefined);

        const analytics = computeRunAnalytics(erroredCurrent, { allRuns, compareRunId: 'run-other-ws' });
        assert.strictEqual(analytics.comparableRuns.length, 1);
        assert.strictEqual(analytics.comparableRuns[0].id, 'run-valid-base');
        assert.strictEqual(analytics.comparisonDelta?.comparability, 'non_comparable');
        assert.ok(analytics.comparisonDelta?.comparabilityReasons.includes('different_mode'));
        assert.strictEqual(analytics.comparisonDelta?.ambiguousScenarioIds.length, 1);
        assert.strictEqual(analytics.availability.isIncompleteRun, true);
        assert.strictEqual(analytics.counts.unreportedSelected, 2);
    });
});
