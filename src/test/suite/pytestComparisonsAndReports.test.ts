import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigurationService } from '../../configuration';
import { clearAllExecutionReservations } from '../../execution';
import {
    buildPytestExecutionArgv,
    createPytestBddExecutionAdapter
} from '../../executionInspector/pytestBddAdapter';
import {
    buildPytestFilterConflictMessage,
    inspectPytestUserFilters
} from '../../frameworks/pytestBddSelection';
import { PYTEST_BDD_EXECUTION_CAPABILITIES } from '../../executionInspector/pytestOutcomes';
import { BEHAVE_CAPABILITIES } from '../../executionInspector/behaveAdapter';
import {
    ExecutionRun,
    OMITTED_SELECTION_FILTER_SUMMARY,
    ScenarioExecution,
    buildExecutionFingerprint,
    buildSafeSelectionFilterSummary,
    buildSanitizedExecutionReport,
    computeCumulativeStepCosts,
    computeExecutionCounts,
    computePytestOutcomeSummary,
    computeRunAnalytics,
    computeRunComparisonDelta,
    escapeCsvField,
    extractSafeSelectionFilters,
    formatExecutionFingerprintSummary,
    formatExecutionReportCsv,
    formatExecutionReportJson,
    formatExecutionSummaryMarkdown,
    getComparableRuns,
    getScenarioComparisonKey,
    neutralizeSpreadsheetFormula,
    resolveBaselineRun
} from '../../executionInspector/models';
import { ExecutionResultStore } from '../../executionInspector/store';
import { ExecutionInspectorController } from '../../executionInspector/webview/controller';

import { ensureLocalPytestAvailable, probeLocalPytest } from './helpers/pytestProbe';

const REPO_ROOT = path.resolve(__dirname, '../../../');

function deepFreeze<T>(obj: T): T {
    if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
        Object.freeze(obj);
        for (const key of Object.keys(obj as Record<string, unknown>)) {
            deepFreeze((obj as Record<string, unknown>)[key]);
        }
    }
    return obj;
}

type PartialScenarioInput = Partial<ScenarioExecution> & {
    id: string;
    scenarioName: string;
    status: ScenarioExecution['status'];
};

function makeBaseRun(
    overrides: Omit<Partial<ExecutionRun>, 'scenarios'> & {
        id: string;
        sequenceNumber: number;
        scenarios?: PartialScenarioInput[];
    }
): ExecutionRun {
    const workspaceId = overrides.workspaceId ?? 'file:///ws/project-a';
    const framework = overrides.framework ?? 'pytest-bdd';
    const scenarios: ScenarioExecution[] = (overrides.scenarios ?? []).map(sc => ({
        workspaceId,
        framework,
        featureId: sc.featureId ?? 'f1',
        featureName: sc.featureName ?? 'Feature',
        scenarioId: sc.scenarioId ?? sc.id,
        isOutlineExample: sc.isOutlineExample ?? false,
        timingComplete: sc.timingComplete ?? true,
        output: sc.output ?? '',
        steps: sc.steps ?? [],
        ...sc
    }));
    return {
        id: overrides.id,
        sequenceNumber: overrides.sequenceNumber,
        name: overrides.name ?? `Run ${overrides.sequenceNumber}`,
        framework,
        mode: overrides.mode ?? 'run',
        workspaceId,
        workspaceName: overrides.workspaceName ?? 'project-a',
        status: overrides.status ?? 'passed',
        capabilities: overrides.capabilities ?? PYTEST_BDD_EXECUTION_CAPABILITIES,
        selection: overrides.selection ?? { kind: 'full' },
        startTime: overrides.startTime ?? 1000,
        endTime: overrides.endTime ?? 2000,
        durationMs: overrides.durationMs ?? 1000,
        wallClockTimingSource: overrides.wallClockTimingSource ?? 'observed',
        totalSelected: overrides.totalSelected ?? scenarios.length,
        scenarios,
        output: overrides.output ?? '',
        ...(overrides.fingerprint ? { fingerprint: overrides.fingerprint } : {}),
        ...(overrides.sourceSnapshots ? { sourceSnapshots: overrides.sourceSnapshots } : {})
    };
}

suite('Extended Comparisons, Step Costs & Sanitized Reports', () => {
    const tempDirs: string[] = [];
    const disposables: vscode.Disposable[] = [];
    const localProbe = probeLocalPytest();

    function makeTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
        tempDirs.push(dir);
        return dir;
    }

    function writeFile(root: string, rel: string, content: string): string {
        const full = path.join(root, rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        fs.writeFileSync(full, content, 'utf8');
        return full;
    }

    function createConfigService(): ConfigurationService {
        const diag = vscode.languages.createDiagnosticCollection('pytest-compare-report-test');
        disposables.push(diag);
        return new ConfigurationService(diag, { async load() { return null; } });
    }

    teardown(() => {
        clearAllExecutionReservations();
        while (disposables.length > 0) {
            disposables.pop()?.dispose();
        }
        while (tempDirs.length > 0) {
            const dir = tempDirs.pop()!;
            try {
                fs.rmSync(dir, { recursive: true, force: true });
            } catch {
                // Ignore transient Windows cleanup locks
            }
        }
    });

    test('enforces same-project/same-framework cohort by default and supports explicit cross-framework parity without false regressions', () => {
        const behaveRun = makeBaseRun({
            id: 'behave-1',
            sequenceNumber: 1,
            framework: 'behave',
            capabilities: BEHAVE_CAPABILITIES,
            durationMs: 1200,
            scenarios: [
                {
                    id: 'b-1',
                    featureId: 'f1',
                    featureName: 'Checkout',
                    featureUri: 'file:///ws/project-a/features/checkout.feature',
                    scenarioName: 'Apply coupon',
                    status: 'passed',
                    durationMs: 400,
                    timingSource: 'framework',
                    timingComplete: true,
                    steps: []
                },
                {
                    id: 'b-2',
                    featureId: 'f1',
                    featureName: 'Checkout',
                    featureUri: 'file:///ws/project-a/features/checkout.feature',
                    scenarioName: 'Reject expired card',
                    status: 'passed',
                    durationMs: 500,
                    timingSource: 'framework',
                    timingComplete: true,
                    steps: []
                }
            ]
        });

        const pytestRun = makeBaseRun({
            id: 'pytest-2',
            sequenceNumber: 2,
            framework: 'pytest-bdd',
            durationMs: 800,
            scenarios: [
                {
                    id: 'p-1',
                    featureId: 'f1',
                    featureName: 'Checkout',
                    featureUri: 'file:///ws/project-a/features/checkout.feature',
                    scenarioName: 'Apply coupon',
                    status: 'passed',
                    durationMs: 300,
                    timingSource: 'framework',
                    timingComplete: true,
                    steps: []
                },
                {
                    id: 'p-2',
                    featureId: 'f1',
                    featureName: 'Checkout',
                    featureUri: 'file:///ws/project-a/features/checkout.feature',
                    scenarioName: 'Reject expired card',
                    status: 'skipped',
                    outcomeAnnotation: 'xfail',
                    durationMs: 250,
                    timingSource: 'framework',
                    timingComplete: true,
                    steps: []
                }
            ]
        });

        const otherProjectRun = makeBaseRun({
            id: 'pytest-other-ws',
            sequenceNumber: 3,
            framework: 'pytest-bdd',
            workspaceId: 'file:///ws/project-b',
            workspaceName: 'project-b',
            scenarios: pytestRun.scenarios
        });

        // 1. Default baseline discovery & comparison strictly isolate framework and workspace
        assert.deepStrictEqual(getComparableRuns([pytestRun, behaveRun, otherProjectRun], pytestRun), []);
        assert.strictEqual(resolveBaselineRun([pytestRun, behaveRun], pytestRun), undefined);
        assert.strictEqual(computeRunComparisonDelta(pytestRun, behaveRun), undefined);
        assert.strictEqual(computeRunComparisonDelta(pytestRun, otherProjectRun), undefined);

        // 2. reportIncompatible surfaces explicit non_comparable reasons without regressions
        const incompatibleWs = computeRunComparisonDelta(pytestRun, otherProjectRun, {
            allowCrossFramework: true,
            reportIncompatible: true
        })!;
        assert.strictEqual(incompatibleWs.comparability, 'non_comparable');
        assert.deepStrictEqual(incompatibleWs.comparabilityReasons, ['different_workspace']);
        assert.strictEqual(incompatibleWs.matchedCount, 0);
        assert.strictEqual(incompatibleWs.regressionScenarioIds.length, 0);

        const incompatibleFw = computeRunComparisonDelta(pytestRun, behaveRun, {
            reportIncompatible: true
        })!;
        assert.strictEqual(incompatibleFw.comparability, 'non_comparable');
        assert.deepStrictEqual(incompatibleFw.comparabilityReasons, ['different_framework']);
        assert.strictEqual(incompatibleFw.matchedCount, 0);

        // 3. Explicit cross-framework comparison in the SAME workspace matches common Gherkin cases
        //    with ZERO false regression/pass-rate/wall-clock claims and explicit outcomeTransitions
        const crossDelta = computeRunComparisonDelta(pytestRun, behaveRun, {
            allowCrossFramework: true
        })!;
        assert.strictEqual(crossDelta.comparability, 'non_comparable');
        assert.strictEqual(crossDelta.isCrossFramework, true);
        assert.ok(crossDelta.comparabilityReasons.includes('different_framework'));
        assert.strictEqual(crossDelta.matchedCount, 2);
        assert.strictEqual(crossDelta.passRateDelta, undefined);
        assert.strictEqual(crossDelta.wallClockDeltaMs, undefined);
        assert.strictEqual(crossDelta.regressionScenarioIds.length, 0);
        assert.strictEqual(crossDelta.fixedScenarioIds.length, 0);
        assert.strictEqual(crossDelta.outcomeTransitions?.length, 1);
        assert.strictEqual(crossDelta.outcomeTransitions![0].previousStatus, 'passed');
        assert.strictEqual(crossDelta.outcomeTransitions![0].currentStatus, 'skipped');
        assert.strictEqual(crossDelta.outcomeTransitions![0].currentAnnotation, 'xfail');

        const crossMd = formatExecutionSummaryMarkdown(pytestRun, crossDelta);
        assert.ok(crossMd.includes('explicit cross-framework parity'));
        assert.ok(!crossMd.includes('new regression'));
    });

    test('represents xfail/xpass/strict_xpass, failure origins, partial selection, multi-binding identity, and measured step costs faithfully', () => {
        const prevRun = makeBaseRun({
            id: 'pt-1',
            sequenceNumber: 1,
            selection: { kind: 'full' },
            durationMs: 2000,
            scenarios: [
                {
                    id: 'sc-xfail-stable',
                    featureId: 'f1',
                    featureName: 'Payments',
                    featureUri: 'file:///ws/project-a/features/pay.feature',
                    scenarioName: 'Known bug stays xfail',
                    status: 'skipped',
                    outcomeAnnotation: 'xfail',
                    durationMs: 100,
                    timingSource: 'framework',
                    timingComplete: true,
                    steps: []
                },
                {
                    id: 'sc-xfail-to-strict',
                    featureId: 'f1',
                    featureName: 'Payments',
                    featureUri: 'file:///ws/project-a/features/pay.feature',
                    scenarioName: 'Bug unexpectedly passes strict',
                    status: 'skipped',
                    outcomeAnnotation: 'xfail',
                    durationMs: 120,
                    timingSource: 'framework',
                    timingComplete: true,
                    steps: []
                },
                {
                    id: 'sc-pass-to-setup-err',
                    featureId: 'f1',
                    featureName: 'Payments',
                    featureUri: 'file:///ws/project-a/features/pay.feature',
                    scenarioName: 'DB fixture breaks',
                    status: 'passed',
                    durationMs: 150,
                    timingSource: 'framework',
                    timingComplete: true,
                    steps: []
                },
                {
                    id: 'sc-bind-v1',
                    featureId: 'f1',
                    featureName: 'Payments',
                    featureUri: 'file:///ws/project-a/features/pay.feature',
                    scenarioName: 'Shared scenario',
                    bindingName: 'test_pay_v1',
                    status: 'passed',
                    durationMs: 80,
                    timingSource: 'framework',
                    timingComplete: true,
                    steps: []
                },
                {
                    id: 'sc-bind-v2',
                    featureId: 'f1',
                    featureName: 'Payments',
                    featureUri: 'file:///ws/project-a/features/pay.feature',
                    scenarioName: 'Shared scenario',
                    bindingName: 'test_pay_v2',
                    status: 'failed',
                    failureOrigin: 'step',
                    durationMs: 90,
                    timingSource: 'framework',
                    timingComplete: true,
                    steps: []
                },
                {
                    id: 'sc-unselected',
                    featureId: 'f1',
                    featureName: 'Payments',
                    featureUri: 'file:///ws/project-a/features/pay.feature',
                    scenarioName: 'Not selected in smoke run',
                    status: 'passed',
                    durationMs: 500,
                    timingSource: 'framework',
                    timingComplete: true,
                    steps: []
                }
            ]
        });

        const curRun = makeBaseRun({
            id: 'pt-2',
            sequenceNumber: 2,
            status: 'failed',
            selection: { kind: 'partial', filterSummary: '-m smoke' },
            durationMs: 900,
            scenarios: [
                {
                    id: 'sc-xfail-stable-2',
                    featureId: 'f1',
                    featureName: 'Payments',
                    featureUri: 'file:///ws/project-a/features/pay.feature',
                    scenarioName: 'Known bug stays xfail',
                    status: 'skipped',
                    outcomeAnnotation: 'xfail',
                    durationMs: 0,
                    timingSource: 'unavailable',
                    timingComplete: false,
                    steps: []
                },
                {
                    id: 'sc-xfail-to-strict-2',
                    featureId: 'f1',
                    featureName: 'Payments',
                    featureUri: 'file:///ws/project-a/features/pay.feature',
                    scenarioName: 'Bug unexpectedly passes strict',
                    status: 'failed',
                    outcomeAnnotation: 'strict_xpass',
                    failureOrigin: 'scenario_body',
                    durationMs: 110,
                    timingSource: 'framework',
                    timingComplete: true,
                    steps: []
                },
                {
                    id: 'sc-pass-to-setup-err-2',
                    featureId: 'f1',
                    featureName: 'Payments',
                    featureUri: 'file:///ws/project-a/features/pay.feature',
                    scenarioName: 'DB fixture breaks',
                    status: 'errored',
                    failureOrigin: 'setup',
                    durationMs: 170,
                    timingSource: 'framework',
                    timingComplete: true,
                    error: { message: 'Fixture ConnectionError', failureOrigin: 'setup', phase: 'setup' },
                    steps: []
                },
                {
                    id: 'sc-bind-v1-2',
                    featureId: 'f1',
                    featureName: 'Payments',
                    featureUri: 'file:///ws/project-a/features/pay.feature',
                    scenarioName: 'Shared scenario',
                    bindingName: 'test_pay_v1',
                    status: 'passed',
                    durationMs: 100,
                    timingSource: 'framework',
                    timingComplete: true,
                    steps: [
                        {
                            id: 'st-1',
                            index: 0,
                            keyword: 'Given',
                            text: 'user pays 10 USD',
                            status: 'passed',
                            durationMs: 100,
                            timingSource: 'framework',
                            implementationName: 'pay_amount',
                            implementationLocation: { uri: 'file:///ws/project-a/tests/steps.py', line: 20 }
                        },
                        {
                            id: 'st-2',
                            index: 1,
                            keyword: 'Then',
                            text: 'unmeasured step',
                            status: 'passed',
                            durationMs: 0,
                            timingSource: 'unavailable',
                            implementationName: 'pay_amount',
                            implementationLocation: { uri: 'file:///ws/project-a/tests/steps.py', line: 20 }
                        }
                    ]
                },
                {
                    id: 'sc-bind-v2-2',
                    featureId: 'f1',
                    featureName: 'Payments',
                    featureUri: 'file:///ws/project-a/features/pay.feature',
                    scenarioName: 'Shared scenario',
                    bindingName: 'test_pay_v2',
                    status: 'passed',
                    outcomeAnnotation: 'xpass',
                    durationMs: 200,
                    timingSource: 'framework',
                    timingComplete: true,
                    steps: [
                        {
                            id: 'st-3',
                            index: 0,
                            keyword: 'Given',
                            text: 'user pays 50 EUR',
                            status: 'passed',
                            durationMs: 200,
                            timingSource: 'framework',
                            implementationName: 'pay_amount',
                            implementationLocation: { uri: 'file:///ws/project-a/tests/steps.py', line: 20 }
                        }
                    ]
                }
            ]
        });

        const delta = computeRunComparisonDelta(curRun, prevRun)!;
        assert.strictEqual(delta.comparability, 'partial');
        assert.ok(delta.comparabilityReasons.includes('partial_selection'));
        // Wall-clock delta MUST be suppressed on partial selection (900ms vs 2000ms is NOT a speedup!)
        assert.strictEqual(delta.wallClockDeltaMs, undefined);
        // Multi-binding scenarios matched cleanly with zero ambiguity
        assert.strictEqual(delta.ambiguousScenarioIds.length, 0);
        assert.strictEqual(delta.matchedCount, 5);
        // Stable xfail is recorded in xfailScenarioIds and NOT misclassified as unknown
        assert.deepStrictEqual(delta.xfailScenarioIds, ['sc-xfail-stable-2']);
        assert.strictEqual(delta.unknownScenarioIds.length, 0);
        // Only true `passed -> failed/errored` (`sc-pass-to-setup-err-2`) is a regression;
        // `xfail -> strict_xpass` is an explicit outcomeTransition, NOT a false `passed -> failed` regression!
        assert.deepStrictEqual(delta.regressionScenarioIds, ['sc-pass-to-setup-err-2']);
        assert.deepStrictEqual(delta.fixedScenarioIds, ['sc-bind-v2-2']);
        assert.ok(delta.outcomeTransitions?.some(t => t.scenarioId === 'sc-xfail-to-strict-2' && t.previousAnnotation === 'xfail' && t.currentAnnotation === 'strict_xpass'));
        assert.ok(delta.outcomeTransitions?.some(t => t.scenarioId === 'sc-pass-to-setup-err-2' && t.currentFailureOrigin === 'setup'));
        // Unavailable timing on `sc-xfail-stable-2` is excluded from measured common duration count
        assert.strictEqual(delta.commonMeasuredDurationCount, 4);
        assert.strictEqual(delta.notSelectedScenarioIds.length, 1);

        // Pytest outcomes summary reconciles accurately
        const outcomes = computePytestOutcomeSummary(curRun);
        assert.strictEqual(outcomes.xfail, 1);
        assert.strictEqual(outcomes.xpass, 1);
        assert.strictEqual(outcomes.strictXpass, 1);
        assert.strictEqual(outcomes.setupFailures, 1);
        assert.strictEqual(outcomes.scenarioBodyFailures, 1);

        // Measured step implementation costs aggregate parameterized calls by impl location
        // and NEVER treat `timingSource: 'unavailable'` as measured `0ms`!
        const costs = computeCumulativeStepCosts(curRun, 5);
        assert.strictEqual(costs.length, 1);
        assert.strictEqual(costs[0].callCount, 3);
        assert.strictEqual(costs[0].measuredCount, 2);
        assert.strictEqual(costs[0].missingDurationCount, 1);
        assert.strictEqual(costs[0].totalDurationMs, 300);
        assert.strictEqual(costs[0].averageDurationMs, 150);
        assert.strictEqual(costs[0].distinctVariantCount, 3);
    });

    test('sanitizes Markdown, JSON, and CSV exports against secrets, formula injection, preserves historical metadata, and keeps totals reconciled', () => {
        // 1. Direct formula-injection unit checks (CWE-1236)
        assert.strictEqual(neutralizeSpreadsheetFormula('=CMD|\'/C calc\'!A0'), '\'=CMD|\'/C calc\'!A0');
        assert.strictEqual(neutralizeSpreadsheetFormula('+1+1'), '\'+1+1');
        assert.strictEqual(neutralizeSpreadsheetFormula('-2+3'), '\'-2+3');
        assert.strictEqual(neutralizeSpreadsheetFormula('@SUM(A1:A2)'), '\'@SUM(A1:A2)');
        assert.strictEqual(neutralizeSpreadsheetFormula('\t=HYPERLINK("http://evil")'), '\'\t=HYPERLINK("http://evil")');
        assert.strictEqual(neutralizeSpreadsheetFormula('  =1+1'), '\'  =1+1');
        assert.strictEqual(neutralizeSpreadsheetFormula('Normal scenario'), 'Normal scenario');
        assert.strictEqual(escapeCsvField(-42, { isNumeric: true }), '-42');
        assert.strictEqual(escapeCsvField('=1+1'), '"\'=1+1"');

        const fp = buildExecutionFingerprint({
            framework: 'pytest-bdd',
            frameworkVersion: '9.0.1',
            project: 'payments-service',
            mode: 'run',
            selectionKind: 'full',
            selectedCount: 2
        });

        const pem = '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEAsecretPemBody999\n-----END RSA PRIVATE KEY-----';
        const run = deepFreeze(
            makeBaseRun({
                id: 'export-run-1',
                sequenceNumber: 7,
                name: '=HYPERLINK("https://evil.test") Authorization: Bearer runSecret111',
                framework: 'pytest-bdd',
                workspaceName: 'C:\\Users\\alice\\payments',
                status: 'failed',
                fingerprint: fp,
                sourceSnapshots: {
                    'file:///c:/users/alice/payments/features/pay.feature': {
                        uri: 'file:///c:/users/alice/payments/features/pay.feature',
                        canonicalUri: 'file:///c:/users/alice/payments/features/pay.feature',
                        contentHash: 'abc123def456',
                        byteLength: 512,
                        capturedAt: 1000
                    }
                },
                scenarios: [
                    {
                        id: 'exp-1',
                        featureId: 'f1',
                        featureName: '+Malicious Feature',
                        scenarioName: '=CMD|\'/C calc\'!A0 X-API-Key: apiSecret222',
                        status: 'failed',
                        failureOrigin: 'teardown',
                        exampleGroup: '@SUM(1,2)',
                        exampleRowValues: 'token=ghp_1234567890abcdefghij1234567890',
                        bindingName: '-test_evil_binding',
                        durationMs: 250,
                        timingSource: 'framework',
                        timingComplete: true,
                        error: {
                            message: `Teardown failed Cookie: sid=cookieSecret333 ${pem}`,
                            failureOrigin: 'teardown',
                            phase: 'teardown'
                        },
                        steps: [
                            {
                                id: 's-1',
                                index: 0,
                                keyword: 'Given',
                                text: 'step with Authorization: Bearer stepSecret444',
                                status: 'passed',
                                durationMs: 120,
                                timingSource: 'framework',
                                implementationName: 'given_secret_step',
                                implementationLocation: { uri: 'file:///C:/Users/alice/tests/steps.py', line: 8 }
                            }
                        ]
                    },
                    {
                        id: 'exp-2',
                        featureId: 'f1',
                        featureName: '+Malicious Feature',
                        scenarioName: 'Expected failure case',
                        status: 'skipped',
                        outcomeAnnotation: 'xfail',
                        durationMs: 50,
                        timingSource: 'framework',
                        timingComplete: true,
                        steps: []
                    }
                ]
            })
        );

        const md = formatExecutionSummaryMarkdown(run);
        const jsonStr = formatExecutionReportJson(run);
        const csvStr = formatExecutionReportCsv(run);
        const parsedJson = JSON.parse(jsonStr);
        const expectedCounts = computeExecutionCounts(run);

        // Zero secrets or local username leaks across ALL THREE export formats
        for (const [fmt, payload] of [
            ['Markdown', md],
            ['JSON', jsonStr],
            ['CSV', csvStr]
        ] as const) {
            for (const leaked of [
                'runSecret111',
                'apiSecret222',
                'cookieSecret333',
                'stepSecret444',
                'ghp_1234567890abcdefghij1234567890',
                'secretPemBody999',
                'alice'
            ]) {
                assert.ok(!payload.includes(leaked), `${fmt} export leaked "${leaked}"`);
            }
        }

        // Markdown reflects pytest outcomes, failure origins, and measured step costs
        assert.ok(md.includes('1 xfail (in skipped)'));
        assert.ok(md.includes('1 teardown'));
        assert.ok(md.includes('### Measured Step Implementation Costs'));

        // JSON reconciles exact counts, pytest outcomes, historical metadata, and step costs
        assert.strictEqual(parsedJson.schemaVersion, 1);
        assert.deepStrictEqual(parsedJson.counts, expectedCounts);
        assert.strictEqual(parsedJson.scenarios.length, expectedCounts.discovered);
        assert.strictEqual(parsedJson.pytestOutcomes.xfail, 1);
        assert.strictEqual(parsedJson.pytestOutcomes.teardownFailures, 1);
        assert.strictEqual(parsedJson.run.fingerprint.id, fp.id);
        assert.strictEqual(parsedJson.run.historicalSourceSnapshotCount, 1);
        assert.deepStrictEqual(parsedJson.run.historicalSourceHashes, ['abc123def456']);
        assert.strictEqual(parsedJson.stepImplementationCosts.length, 1);
        assert.strictEqual(parsedJson.stepImplementationCosts[0].totalDurationMs, 120);

        // CSV reconciles row count and neutralizes every formula-injection cell
        const csvLines = csvStr.split('\n');
        assert.strictEqual(csvLines.length, 1 + expectedCounts.discovered);
        assert.ok(csvLines[1].includes('"\'+Malicious Feature"'));
        assert.ok(csvLines[1].includes('"\'=CMD|\'/C calc\'!A0'));
        assert.ok(csvLines[1].includes('"\'@SUM(1,2)"'));
        assert.ok(csvLines[1].includes('"\'-test_evil_binding"'));

        // Controller export wrappers match pure formatters identically
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        disposables.push(store);
        store.applyEvent({
            type: 'run_started',
            runId: 'ctrl-export-1',
            name: run.name,
            framework: run.framework,
            mode: run.mode,
            workspaceId: run.workspaceId,
            workspaceName: run.workspaceName,
            capabilities: run.capabilities,
            fingerprint: run.fingerprint,
            sourceSnapshots: run.sourceSnapshots,
            totalSelected: 2,
            timestamp: 1000
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'ctrl-export-1',
            scenarioId: 'ctrl-sc-1',
            featureName: '+Malicious Feature',
            scenarioName: '=CMD|\'/C calc\'!A0 X-API-Key: apiSecret222',
            timestamp: 1010
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'ctrl-export-1',
            scenarioId: 'ctrl-sc-1',
            status: 'failed',
            failureOrigin: 'teardown',
            durationMs: 250,
            timingSource: 'framework',
            endTime: 1250
        });
        store.applyEvent({
            type: 'scenario_started',
            runId: 'ctrl-export-1',
            scenarioId: 'ctrl-sc-2',
            featureName: '+Malicious Feature',
            scenarioName: 'Expected failure case',
            timestamp: 1260
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: 'ctrl-export-1',
            scenarioId: 'ctrl-sc-2',
            status: 'skipped',
            outcomeAnnotation: 'xfail',
            durationMs: 50,
            timingSource: 'framework',
            endTime: 1300
        });
        store.applyEvent({
            type: 'run_finished',
            runId: 'ctrl-export-1',
            status: 'failed',
            timestamp: 1400
        });
        const storedRun = store.getRun('ctrl-export-1')!;
        const controller = new ExecutionInspectorController(
            store,
            { async getStepDefinitions() { return []; } } as any,
            {
                rerunTarget: async () => ({ executed: true }),
                debugTarget: async () => ({ executed: true })
            },
            0
        );
        disposables.push(controller);
        assert.strictEqual(controller.buildMarkdownExport(storedRun.id), formatExecutionSummaryMarkdown(storedRun));
        assert.strictEqual(controller.buildJsonExport(storedRun.id), formatExecutionReportJson(storedRun));
        assert.strictEqual(controller.buildCsvExport(storedRun.id), formatExecutionReportCsv(storedRun));
        assert.strictEqual(buildSanitizedExecutionReport(run).counts.total, expectedCounts.total);
    });

    test('live pytest two-run comparison and sanitized report exports reconcile real pass, fail, and xfail outcomes', async function () {
        this.timeout(30000);
        if (!ensureLocalPytestAvailable(localProbe, { context: 'pytestComparisonsAndReports' })) {
            return;
        }

        const root = makeTempDir('gherkin-pytest-cmp-live-');
        const rootUri = vscode.Uri.file(root);
        const featPath = writeFile(
            root,
            'features/cmp.feature',
            [
                'Feature: Live Comparison',
                '  Scenario: =SUM(1,2) regression candidate',
                '    Given ready',
                '  Scenario: Expected xfail stays xfail',
                '    Given known issue'
            ].join('\n')
        );
        const featUri = vscode.Uri.file(featPath);
        const flagFile = path.join(root, 'break_scenario.flag');

        writeFile(
            root,
            'tests/test_cmp.py',
            [
                'from pathlib import Path',
                'from types import SimpleNamespace',
                'import pytest',
                '',
                `FEATURE = SimpleNamespace(filename=r"${featPath}", name="Live Comparison")`,
                `BREAK_FLAG = Path(r"${flagFile}")`,
                '',
                'def test_reg_candidate():',
                '    if BREAK_FLAG.exists():',
                '        raise AssertionError("Failed with Authorization: Bearer liveSecretToken999")',
                '    assert True',
                'test_reg_candidate.__scenario__ = SimpleNamespace(feature=FEATURE, name="=SUM(1,2) regression candidate", line_number=2)',
                '',
                '@pytest.mark.xfail(reason="tracked upstream bug")',
                'def test_expected_xfail():',
                '    assert False',
                'test_expected_xfail.__scenario__ = SimpleNamespace(feature=FEATURE, name="Expected xfail stays xfail", line_number=4)',
                ''
            ].join('\n')
        );

        const adapter = createPytestBddExecutionAdapter({
            extensionPath: REPO_ROOT,
            explicitInterpreter: localProbe.pythonExe,
            isWorkspaceTrustedOverride: true
        });
        const configService = createConfigService();
        const store = new ExecutionResultStore({ maxCompletedRuns: 5 });
        disposables.push(store);
        const cts = new vscode.CancellationTokenSource();
        disposables.push(cts);

        const nodeIds = [
            'tests/test_cmp.py::test_reg_candidate',
            'tests/test_cmp.py::test_expected_xfail'
        ];

        const runOnce = async (runId: string) => {
            store.applyEvent({
                type: 'run_started',
                runId,
                name: 'Live Comparison',
                framework: 'pytest-bdd',
                mode: 'run',
                workspaceId: rootUri.toString(),
                capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
                selection: { kind: 'full' },
                totalSelected: 2,
                timestamp: Date.now()
            });
            const res = await adapter.runTarget({
                runId,
                targetUri: featUri,
                projectRootUri: rootUri,
                targetNodeIds: nodeIds,
                configService,
                token: cts.token,
                resolveScenario: () => undefined,
                resolveNodeId: nid => {
                    if (nid.endsWith('::test_reg_candidate')) {
                        return {
                            id: `${featUri.toString()}#scenario:2`,
                            scenarioId: `${featUri.toString()}#scenario:2`,
                            featureId: featUri.toString(),
                            featureName: 'Live Comparison',
                            featureUri: featUri.toString(),
                            scenarioName: '=SUM(1,2) regression candidate',
                            isOutlineExample: false,
                            line: 2,
                            runtimeNodeId: nid
                        };
                    }
                    if (nid.endsWith('::test_expected_xfail')) {
                        return {
                            id: `${featUri.toString()}#scenario:4`,
                            scenarioId: `${featUri.toString()}#scenario:4`,
                            featureId: featUri.toString(),
                            featureName: 'Live Comparison',
                            featureUri: featUri.toString(),
                            scenarioName: 'Expected xfail stays xfail',
                            isOutlineExample: false,
                            line: 4,
                            runtimeNodeId: nid
                        };
                    }
                    return undefined;
                },
                onEvent: e => store.applyEvent(e),
                onOutput: () => {}
            });
            store.applyEvent({
                type: 'run_finished',
                runId,
                status: res.exitCode === 0 ? 'passed' : 'failed',
                timestamp: Date.now()
            });
            return store.getRun(runId)!;
        };

        const run1 = await runOnce('live-cmp-1');
        fs.writeFileSync(flagFile, '1', 'utf8');
        const run2 = await runOnce('live-cmp-2');

        const delta = computeRunComparisonDelta(run2, run1)!;
        assert.strictEqual(delta.comparability, 'full');
        assert.strictEqual(delta.matchedCount, 2);
        assert.strictEqual(delta.regressionScenarioIds.length, 1);
        assert.strictEqual(delta.xfailScenarioIds?.length, 1);
        assert.strictEqual(delta.unknownScenarioIds.length, 0);

        const md = formatExecutionSummaryMarkdown(run2, delta);
        const jsonReport = JSON.parse(formatExecutionReportJson(run2, delta));
        const csv = formatExecutionReportCsv(run2, delta);

        assert.ok(!md.includes('liveSecretToken999'));
        assert.ok(!JSON.stringify(jsonReport).includes('liveSecretToken999'));
        assert.ok(!csv.includes('liveSecretToken999'));
        assert.ok(csv.includes('"\'=SUM(1,2) regression candidate"'));
        assert.strictEqual(jsonReport.counts.total, 2);
        assert.strictEqual(jsonReport.counts.failedTotal, 1);
        assert.strictEqual(jsonReport.counts.skipped, 1);
        assert.strictEqual(jsonReport.pytestOutcomes.xfail, 1);
        assert.strictEqual(jsonReport.comparison.regressionCount, 1);
        assert.strictEqual(jsonReport.comparison.xfailCount, 1);
    });

    test('distinguishes multi-directory pytest-bdd bindings without collision, exposes environmentId, and ignores unavailable durations across analytics', () => {
        // 1. Two bindings in different directories with identical basename::function produce distinct comparison keys
        const keyApi = getScenarioComparisonKey(
            {
                id: 'f#scenario:4::node:tests/api/test_login.py::test_valid',
                workspaceId: 'file:///ws',
                framework: 'pytest-bdd',
                scenarioId: 'f#scenario:4',
                isOutlineExample: false,
                timingComplete: true,
                featureId: 'file:///ws/features/login.feature',
                featureName: 'Login',
                featureUri: 'file:///ws/features/login.feature',
                scenarioName: 'Valid login',
                line: 4,
                status: 'passed',
                steps: [],
                output: '',
                runtimeNodeId: 'tests/api/test_login.py::test_valid',
                bindingName: 'test_login.py::test_valid'
            },
            { workspaceId: 'file:///ws', framework: 'pytest-bdd' }
        );
        const keyUi = getScenarioComparisonKey(
            {
                id: 'f#scenario:4::node:tests/ui/test_login.py::test_valid',
                workspaceId: 'file:///ws',
                framework: 'pytest-bdd',
                scenarioId: 'f#scenario:4',
                isOutlineExample: false,
                timingComplete: true,
                featureId: 'file:///ws/features/login.feature',
                featureName: 'Login',
                featureUri: 'file:///ws/features/login.feature',
                scenarioName: 'Valid login',
                line: 4,
                status: 'failed',
                steps: [],
                output: '',
                runtimeNodeId: 'tests/ui/test_login.py::test_valid',
                bindingName: 'test_login.py::test_valid'
            },
            { workspaceId: 'file:///ws', framework: 'pytest-bdd' }
        );
        assert.notStrictEqual(keyApi, keyUi, 'Distinct directory bindings sharing a basename must not collide');

        // 2. PytestBddExecutionAdapter.resolveEnvironmentId tracks interpreter/configFile changes
        const adapterA = createPytestBddExecutionAdapter({ explicitInterpreter: '/venvs/py310/bin/python' });
        const adapterB = createPytestBddExecutionAdapter({ explicitInterpreter: '/venvs/py313/bin/python' });
        const envA = adapterA.resolveEnvironmentId(vscode.Uri.file('/ws/features/login.feature'), {} as any);
        const envB = adapterB.resolveEnvironmentId(vscode.Uri.file('/ws/features/login.feature'), {} as any);
        assert.ok(envA && envB && envA !== envB, 'Different pytest interpreters must produce distinct environmentIds');

        // 3. Unavailable timingSource durations are discarded across feature breakdown, tag breakdown, and availability
        const store = new ExecutionResultStore();
        try {
            store.applyEvent({
                type: 'run_started',
                runId: 'run-unavail-dur',
                name: 'Unavailable Timing',
                framework: 'pytest-bdd',
                mode: 'run',
                workspaceId: 'file:///ws',
                capabilities: PYTEST_BDD_EXECUTION_CAPABILITIES,
                totalSelected: 1,
                timestamp: 1000
            });
            store.applyEvent({
                type: 'scenario_started',
                runId: 'run-unavail-dur',
                scenarioId: 'sc-u',
                featureName: 'F',
                featureUri: 'file:///ws/f.feature',
                scenarioName: 'S',
                tags: ['@smoke'],
                line: 2,
                timestamp: 1010
            });
            store.applyEvent({
                type: 'step_finished',
                runId: 'run-unavail-dur',
                scenarioId: 'sc-u',
                stepId: 'st-u',
                keyword: 'Given',
                text: 'step',
                status: 'passed',
                durationMs: 99,
                timingSource: 'unavailable',
                endTime: 1020
            });
            store.applyEvent({
                type: 'scenario_finished',
                runId: 'run-unavail-dur',
                scenarioId: 'sc-u',
                status: 'passed',
                durationMs: 99,
                timingSource: 'unavailable',
                endTime: 1030
            });
            store.applyEvent({ type: 'run_finished', runId: 'run-unavail-dur', timestamp: 1040 });

            const run = store.getRun('run-unavail-dur')!;
            const analytics = computeRunAnalytics(run, { allRuns: [run] });
            assert.strictEqual(analytics.featureBreakdown[0].totalDurationMs, undefined);
            assert.strictEqual(analytics.tagBreakdown[0].totalDurationMs, undefined);
            assert.strictEqual(analytics.availability.stepDurations, 'unavailable');
        } finally {
            store.dispose();
        }
    });

    test('normalizes separated, equals, and attached pytest -m/-k filters consistently across argv, fingerprints, comparisons, and sanitized reports without leaking private values', () => {
        const baselineNodeIds = Array.from({ length: 19 }, (_, idx) =>
            idx < 6
                ? `tests/test_passing.py::test_passing_${idx + 1}`
                : idx < 11
                    ? `tests/test_pricing.py::test_pricing_${idx - 5}`
                    : `tests/test_other.py::test_other_${idx - 10}`
        );
        const baselineScenarios: PartialScenarioInput[] = baselineNodeIds.map((nodeid, idx) => ({
            id: `sc-${idx + 1}`,
            scenarioId: `sc-${idx + 1}`,
            scenarioName: idx < 6 ? `Passing case ${idx + 1}` : idx < 11 ? `Pricing case ${idx - 5}` : `Other case ${idx - 10}`,
            featureId: 'file:///ws/features/suite.feature',
            featureName: 'Suite',
            featureUri: 'file:///ws/features/suite.feature',
            line: idx + 3,
            status: 'passed',
            runtimeNodeId: nodeid,
            bindingName: nodeid
        }));
        const baselineRun = makeBaseRun({
            id: 'pytest-baseline-19',
            sequenceNumber: 1,
            name: 'Full 19-case suite',
            framework: 'pytest-bdd',
            selection: { kind: 'full' },
            totalSelected: 19,
            scenarios: baselineScenarios,
            fingerprint: buildExecutionFingerprint({
                framework: 'pytest-bdd',
                frameworkVersion: '8.1.0',
                project: 'pricing-suite',
                mode: 'run',
                selectionKind: 'full',
                selectedCount: 19
            })
        });

        const equivalentGroups: Array<{
            label: string;
            flag: '-m' | '-k';
            expression: string;
            expectedSafeFilter: string;
            selectedSubset: PartialScenarioInput[];
            variants: string[][];
        }> = [
            {
                label: 'simple -m filter',
                flag: '-m',
                expression: 'passing',
                expectedSafeFilter: '-m=passing',
                selectedSubset: baselineScenarios.slice(0, 6),
                variants: [['-m', 'passing'], ['-m=passing'], ['-mpassing']]
            },
            {
                label: 'simple -k filter',
                flag: '-k',
                expression: 'pricing',
                expectedSafeFilter: '-k=pricing',
                selectedSubset: baselineScenarios.slice(6, 11),
                variants: [['-k', 'pricing'], ['-k=pricing'], ['-kpricing']]
            },
            {
                label: 'compound -m filter',
                flag: '-m',
                expression: 'passing and not slow',
                expectedSafeFilter: '-m=passing and not slow',
                selectedSubset: baselineScenarios.slice(0, 6),
                variants: [
                    ['-m', 'passing and not slow'],
                    ['-m=passing and not slow'],
                    ['-mpassing and not slow']
                ]
            },
            {
                label: 'compound -k filter',
                flag: '-k',
                expression: '(pricing or checkout) and not legacy',
                expectedSafeFilter: '-k=(pricing or checkout) and not legacy',
                selectedSubset: baselineScenarios.slice(6, 11),
                variants: [
                    ['-k', '(pricing or checkout) and not legacy'],
                    ['-k=(pricing or checkout) and not legacy'],
                    ['-k(pricing or checkout) and not legacy']
                ]
            }
        ];

        for (const group of equivalentGroups) {
            const observedArgvs: string[][] = [];
            const observedPublicSummaries: string[] = [];
            const observedFingerprintIds: string[] = [];

            for (const [variantIndex, variantArgs] of group.variants.entries()) {
                // 1. Preserve the exact user argument vector passed to pytest
                const built = buildPytestExecutionArgv({
                    nodeIds: baselineNodeIds,
                    additionalArguments: variantArgs
                });
                assert.strictEqual(built.ok, true, `${group.label} variant ${variantArgs.join(' ')} must build valid argv`);
                if (!built.ok) {
                    continue;
                }
                const separatorIdx = built.args.indexOf('--');
                assert.ok(separatorIdx > 0, 'built argv must include -- separator before nodeids');
                const userSlice = built.args.slice(separatorIdx - variantArgs.length, separatorIdx);
                assert.deepStrictEqual(
                    userSlice,
                    variantArgs,
                    `${group.label} must preserve exact user argv tokens without rewriting them`
                );
                observedArgvs.push([...built.args]);

                // 2. Active user filter inspection matches identically across forms
                const inspection = inspectPytestUserFilters(variantArgs);
                assert.deepStrictEqual(
                    inspection.activeFilters,
                    [{ flag: group.flag, expression: group.expression }],
                    `${group.label} (${variantArgs.join(' ')}) must normalize to active filter ${group.flag} ${group.expression}`
                );
                assert.deepStrictEqual(inspection.strayPositionalArgs, []);

                // 3. Safe filter extraction and execution fingerprint match identically
                const extracted = extractSafeSelectionFilters(variantArgs);
                assert.deepStrictEqual(
                    extracted.safeFilters,
                    [group.expectedSafeFilter],
                    `${group.label} (${variantArgs.join(' ')}) must emit canonical safe filter ${group.expectedSafeFilter}`
                );
                assert.strictEqual(
                    extracted.omittedUnsafeArgs,
                    false,
                    `${group.label} (${variantArgs.join(' ')}) should not mark allowlisted filter as omitted`
                );

                const fp = buildExecutionFingerprint({
                    framework: 'pytest-bdd',
                    frameworkVersion: '8.1.0',
                    project: 'pricing-suite',
                    mode: 'run',
                    // Even if caller passes 'full', an active selection filter forces partial scope
                    selectionKind: 'full',
                    selectedCount: group.selectedSubset.length,
                    additionalArgs: variantArgs
                });
                assert.strictEqual(fp.selection.kind, 'partial', `${group.label} must be classified as partial selection`);
                assert.deepStrictEqual(fp.selection.safeFilters, [group.expectedSafeFilter]);
                observedFingerprintIds.push(fp.id);

                // 4. Comparison and public Inspector report stay consistent and explain narrowed subset
                const filteredRun = makeBaseRun({
                    id: `pytest-filtered-${group.flag}-${variantIndex}`,
                    sequenceNumber: 2,
                    name: `Filtered (${group.label})`,
                    framework: 'pytest-bdd',
                    selection: {
                        kind: fp.selection.kind,
                        filterSummary: fp.selection.safeFilters.join(' ')
                    },
                    totalSelected: group.selectedSubset.length,
                    scenarios: group.selectedSubset,
                    fingerprint: fp
                });
                const delta = computeRunComparisonDelta(filteredRun, baselineRun);
                assert.ok(delta, 'Comparison delta must be produced against full baseline');
                assert.strictEqual(delta.comparability, 'partial');
                assert.ok(delta.comparabilityReasons.includes('partial_selection'));
                assert.strictEqual(delta.removedScenarioIds.length, 0, 'Filtered run must not label unselected baseline scenarios as removed');
                assert.strictEqual(
                    delta.notSelectedScenarioIds.length,
                    baselineScenarios.length - group.selectedSubset.length
                );

                const report = buildSanitizedExecutionReport(filteredRun, delta);
                assert.strictEqual(report.run.selectionFilterSummary, group.expectedSafeFilter);
                assert.strictEqual(report.comparison?.comparability, 'partial');
                assert.strictEqual(report.comparison?.removedCount, 0);
                assert.strictEqual(
                    report.comparison?.notSelectedCount,
                    baselineScenarios.length - group.selectedSubset.length
                );
                observedPublicSummaries.push(
                    `${formatExecutionFingerprintSummary(fp)} | ${report.run.selectionFilterSummary} | ${formatExecutionSummaryMarkdown(filteredRun, delta)}`
                );
            }

            assert.strictEqual(observedArgvs.length, group.variants.length);
            assert.strictEqual(
                new Set(observedFingerprintIds).size,
                1,
                `${group.label} equivalent forms must yield identical ExecutionFingerprint IDs`
            );
            assert.strictEqual(
                new Set(observedPublicSummaries).size,
                1,
                `${group.label} equivalent forms must yield identical public Inspector summaries`
            );
        }

        // 5. Combined attached filters (-mpassing -kpricing)
        const combinedInspect = inspectPytestUserFilters(['-mpassing', '-kpricing']);
        assert.deepStrictEqual(combinedInspect.activeFilters, [
            { flag: '-m', expression: 'passing' },
            { flag: '-k', expression: 'pricing' }
        ]);
        const combinedSafe = extractSafeSelectionFilters(['-mpassing', '-kpricing']);
        assert.deepStrictEqual(combinedSafe.safeFilters, ['-k=pricing', '-m=passing']);
        assert.strictEqual(combinedSafe.omittedUnsafeArgs, false);

        // 6. No-match conflict detection works identically for attached -mmissing / -kmissing
        const mockCollected = [
            {
                nodeid: 'tests/test_passing.py::test_passing_1',
                featurePath: '/ws/features/suite.feature',
                featureUri: 'file:///ws/features/suite.feature',
                scenarioName: 'Passing case 1',
                scenarioLine: 3,
                markers: ['passing'],
                tags: ['@passing'],
                isOutline: false
            }
        ] as any;
        const missingMarkerInspect = inspectPytestUserFilters(['-mmissing'], mockCollected);
        assert.deepStrictEqual(missingMarkerInspect.activeFilters, [{ flag: '-m', expression: 'missing' }]);
        assert.strictEqual(missingMarkerInspect.staticConflicts.length, 1);
        const missingKeywordInspect = inspectPytestUserFilters(['-kmissing'], mockCollected);
        assert.deepStrictEqual(missingKeywordInspect.activeFilters, [{ flag: '-k', expression: 'missing' }]);
        assert.strictEqual(missingKeywordInspect.staticConflicts.length, 1);

        // 7. Unpublishable / private filter values mark selection as partial without revealing excluded values
        const privateCases: Array<{ args: string[]; forbiddenSubstring: string }> = [
            { args: ['-ktoken=secret123'], forbiddenSubstring: 'secret123' },
            { args: ['-k/Users/alice/private'], forbiddenSubstring: '/Users/alice/private' },
            { args: ['-mapi_key_prod'], forbiddenSubstring: 'api_key_prod' },
            { args: ['--deselect', 'tests/private/test_auth.py::test_secret'], forbiddenSubstring: 'test_secret' }
        ];
        for (const privateCase of privateCases) {
            const built = buildPytestExecutionArgv({
                nodeIds: baselineNodeIds.slice(0, 2),
                additionalArguments: privateCase.args
            });
            assert.strictEqual(built.ok, true, `Private filter ${privateCase.args.join(' ')} must still pass through argv intact`);
            const extracted = extractSafeSelectionFilters(privateCase.args, { framework: 'pytest-bdd' });
            assert.deepStrictEqual(extracted.safeFilters, [], `Private filter ${privateCase.args.join(' ')} must not enter safeFilters`);
            assert.strictEqual(extracted.omittedUnsafeArgs, true);
            assert.strictEqual(extracted.hasSelectionFilter, true);
            assert.strictEqual(extracted.omittedFilterCount, 1);

            const publicSummary = buildSafeSelectionFilterSummary(extracted);
            assert.strictEqual(publicSummary, OMITTED_SELECTION_FILTER_SUMMARY);
            assert.ok(!publicSummary.includes(privateCase.forbiddenSubstring), 'Public filter summary must never fall back to raw omitted args');

            const fp = buildExecutionFingerprint({
                framework: 'pytest-bdd',
                project: 'pricing-suite',
                mode: 'run',
                selectionKind: 'full',
                selectedCount: 2,
                additionalArgs: privateCase.args
            });
            assert.strictEqual(
                fp.selection.kind,
                'partial',
                `Private filter ${privateCase.args.join(' ')} must still mark selection as partial`
            );
            const fpSummary = formatExecutionFingerprintSummary(fp);
            assert.ok(!fpSummary.includes(privateCase.forbiddenSubstring), 'Fingerprint summary must never reveal omitted filter value');

            const privateRun = makeBaseRun({
                id: `pytest-private-${privateCase.forbiddenSubstring.replace(/[^a-z0-9]/gi, '_')}`,
                sequenceNumber: 3,
                name: 'Private filtered run',
                framework: 'pytest-bdd',
                selection: {
                    kind: fp.selection.kind,
                    filterSummary: publicSummary
                },
                totalSelected: 2,
                scenarios: baselineScenarios.slice(0, 2),
                fingerprint: fp
            });
            const privateDelta = computeRunComparisonDelta(privateRun, baselineRun);
            assert.ok(privateDelta);
            assert.strictEqual(privateDelta.comparability, 'partial');
            assert.ok(privateDelta.comparabilityReasons.includes('partial_selection'));
            assert.strictEqual(privateDelta.removedScenarioIds.length, 0);
            assert.strictEqual(privateDelta.notSelectedScenarioIds.length, 17);

            const privateReport = buildSanitizedExecutionReport(privateRun, privateDelta);
            assert.strictEqual(privateReport.run.selectionFilterSummary, OMITTED_SELECTION_FILTER_SUMMARY);
            const privateJson = JSON.stringify(privateReport);
            const privateMd = formatExecutionSummaryMarkdown(privateRun, privateDelta);
            assert.ok(!privateJson.includes(privateCase.forbiddenSubstring), 'Sanitized JSON report must never leak omitted filter value');
            assert.ok(!privateMd.includes(privateCase.forbiddenSubstring), 'Markdown summary must never leak omitted filter value');
            assert.ok(
                privateMd.includes('Selection Filter:') && privateMd.includes('filter details omitted'),
                'Markdown summary must explain that filter details were omitted'
            );

            // ExecutionInspectorController exports also surface the redacted filter notice without leaking excluded values
            const overviewStore = new ExecutionResultStore();
            try {
                const controller = new ExecutionInspectorController(
                    overviewStore,
                    { async getStepDefinitions() { return []; } } as any,
                    {
                        rerunTarget: async () => ({ executed: true }),
                        debugTarget: async () => ({ executed: true })
                    },
                    0
                );
                overviewStore.applyEvent({
                    type: 'run_started',
                    runId: privateRun.id,
                    name: privateRun.name,
                    framework: privateRun.framework,
                    mode: privateRun.mode,
                    workspaceId: privateRun.workspaceId,
                    workspaceName: privateRun.workspaceName,
                    capabilities: privateRun.capabilities,
                    selection: privateRun.selection,
                    fingerprint: privateRun.fingerprint,
                    totalSelected: privateRun.totalSelected,
                    timestamp: privateRun.startTime
                });
                overviewStore.applyEvent({
                    type: 'run_finished',
                    runId: privateRun.id,
                    timestamp: privateRun.endTime ?? privateRun.startTime + 100
                });
                const storedPrivate = overviewStore.getRun(privateRun.id);
                assert.ok(storedPrivate, 'Inspector store must retain the filtered run');
                assert.strictEqual(storedPrivate.selection?.kind, 'partial');
                assert.strictEqual(storedPrivate.selection?.filterSummary, OMITTED_SELECTION_FILTER_SUMMARY);
                const ctrlJson = controller.buildJsonExport(privateRun.id);
                const ctrlMd = controller.buildMarkdownExport(privateRun.id);
                assert.ok(ctrlJson && ctrlJson.includes(OMITTED_SELECTION_FILTER_SUMMARY));
                assert.ok(ctrlMd && ctrlMd.includes('Selection Filter:') && ctrlMd.includes('filter details omitted'));
                assert.ok(
                    !ctrlJson.includes(privateCase.forbiddenSubstring) && !ctrlMd.includes(privateCase.forbiddenSubstring),
                    'Inspector exports must never reveal omitted filter value'
                );
                controller.dispose();
            } finally {
                overviewStore.dispose();
            }

            const inspected = inspectPytestUserFilters(privateCase.args);
            if (inspected.activeFilters.length > 0) {
                const conflictMsg = buildPytestFilterConflictMessage({
                    activeFilters: inspected.activeFilters,
                    requestedNodeCount: 2,
                    deselectedBddCount: 2,
                    executedBddCount: 0
                });
                assert.ok(
                    !conflictMsg.includes(privateCase.forbiddenSubstring),
                    'Filter conflict message must never reveal private/unpublishable filter value'
                );
            }
        }

        // Mixed safe + private filter retains safe text and counts the omitted filter without leaking it
        const mixedExtracted = extractSafeSelectionFilters(['-mpassing', '-ktoken=secret123'], { framework: 'pytest-bdd' });
        assert.deepStrictEqual(mixedExtracted.safeFilters, ['-m=passing']);
        assert.strictEqual(mixedExtracted.hasSelectionFilter, true);
        assert.strictEqual(mixedExtracted.omittedFilterCount, 1);
        assert.strictEqual(buildSafeSelectionFilterSummary(mixedExtracted), '-m=passing (+1 omitted filter)');

        // Tokens after `--` are positional targets, not filter options
        const afterDashExtracted = extractSafeSelectionFilters(['--', '-mpassing'], { framework: 'pytest-bdd' });
        assert.strictEqual(afterDashExtracted.hasSelectionFilter, false);
        assert.deepStrictEqual(afterDashExtracted.safeFilters, []);
        assert.strictEqual(afterDashExtracted.omittedUnsafeArgs, true);
        assert.deepStrictEqual(inspectPytestUserFilters(['--', '-mpassing']).activeFilters, []);
        assert.deepStrictEqual(inspectPytestUserFilters(['--', '-mpassing']).strayPositionalArgs, ['-mpassing']);

        // 8. Unrelated options must NOT trigger active filters or falsely downgrade full runs to partial
        const unrelatedCases: string[][] = [
            ['-v', '--tb=short', '--maxfail=1', '--markers'],
            ['-o', 'markers=passing', '-rA'],
            ['-x'],
            ['-n', 'auto'],
            ['-M', 'passing'],
            ['-K', 'pricing']
        ];
        for (const unrelated of unrelatedCases) {
            const extractedUnrelated = extractSafeSelectionFilters(unrelated, { framework: 'pytest-bdd' });
            assert.strictEqual(
                extractedUnrelated.hasSelectionFilter,
                false,
                `Unrelated options (${unrelated.join(' ')}) must not set hasSelectionFilter`
            );
            const fp = buildExecutionFingerprint({
                framework: 'pytest-bdd',
                project: 'pricing-suite',
                mode: 'run',
                selectionKind: 'full',
                selectedCount: 19,
                additionalArgs: unrelated
            });
            assert.strictEqual(
                fp.selection.kind,
                'full',
                `Unrelated options (${unrelated.join(' ')}) must not mark a full suite as partial`
            );
        }
        assert.deepStrictEqual(inspectPytestUserFilters(['-v', '--tb=short', '--maxfail=1', '--markers']).activeFilters, []);
        assert.deepStrictEqual(inspectPytestUserFilters(['-o', 'markers=passing', '-rA']).activeFilters, []);
        assert.deepStrictEqual(inspectPytestUserFilters(['-M', 'passing']).activeFilters, []);
        assert.deepStrictEqual(inspectPytestUserFilters(['-K', 'pricing']).activeFilters, []);
    });
});
