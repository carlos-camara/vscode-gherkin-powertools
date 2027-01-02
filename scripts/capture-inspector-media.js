#!/usr/bin/env node
'use strict';

/**
 * Deterministic candidate UI media generator for Gherkin Execution Inspector.
 *
 * Renders the ACTUAL compiled candidate webview (`out/executionInspector/webview/htmlTemplate.js`)
 * driven by a real `ExecutionResultStore` and `buildInspectorSnapshot()` populated strictly with
 * synthetic non-sensitive checkout/billing BDD data (`/workspace/checkout-demo/...`).
 *
 * Captures crisp real screenshots (Dark, Light, Timeline + Scenario Outline Examples/Parameter
 * Breakdown, Failure Analysis, Narrow Split Editor) and a palette-optimized multi-frame demo GIF
 * using local Chromium and ffmpeg, stripping all ancillary metadata chunks.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const Module = require('module');
const { execFileSync } = require('child_process');

const REPO_ROOT = path.resolve(__dirname, '..');
const OUT_ROOT = path.join(REPO_ROOT, 'out');

function loadCandidateModules() {
    if (!fs.existsSync(path.join(OUT_ROOT, 'executionInspector', 'store.js'))) {
        throw new Error('Compiled output not found in out/. Run `npm run compile` first.');
    }

    const originalResolve = Module._resolveFilename;
    const shimId = '__gherkin_media_vscode_shim__';
    if (!require.cache[shimId]) {
        class MediaEventEmitter {
            constructor() {
                this._listeners = [];
                this.event = (listener) => {
                    this._listeners.push(listener);
                    return {
                        dispose: () => {
                            const idx = this._listeners.indexOf(listener);
                            if (idx >= 0) {
                                this._listeners.splice(idx, 1);
                            }
                        }
                    };
                };
            }
            fire(data) {
                for (const l of this._listeners) {
                    l(data);
                }
            }
            dispose() {
                this._listeners.length = 0;
            }
        }

        class MediaUri {
            constructor(scheme, fsPath, raw) {
                this.scheme = scheme;
                this.fsPath = fsPath;
                this.path = fsPath.replace(/\\/g, '/');
                this._raw = raw || `${scheme}://${this.path.startsWith('/') ? '' : '/'}${this.path}`;
            }
            toString() {
                return this._raw;
            }
            static file(p) {
                return new MediaUri('file', p, `file://${p.startsWith('/') ? '' : '/'}${p.replace(/\\/g, '/')}`);
            }
            static parse(raw) {
                const str = String(raw);
                const idx = str.indexOf('://');
                const scheme = idx > 0 ? str.slice(0, idx) : 'file';
                const rest = idx > 0 ? str.slice(idx + 3) : str;
                return new MediaUri(scheme, rest, str);
            }
        }

        const vscodeShim = {
            EventEmitter: MediaEventEmitter,
            Uri: MediaUri,
            Diagnostic: class MediaDiagnostic {},
            Range: class MediaRange {},
            Position: class MediaPosition {},
            Location: class MediaLocation {},
            CodeActionKind: { QuickFix: 'quickfix', SourceFixAll: 'source.fixAll' },
            DiagnosticSeverity: { Error: 0, Warning: 1, Information: 2, Hint: 3 },
            workspace: {
                isTrusted: true,
                workspaceFolders: [{ uri: MediaUri.parse('file:///workspace/checkout-demo'), name: 'checkout-demo' }],
                getWorkspaceFolder: () => ({ uri: MediaUri.parse('file:///workspace/checkout-demo'), name: 'checkout-demo' }),
                getConfiguration: () => ({ get: (_k, def) => def })
            },
            window: {
                createOutputChannel: () => ({ appendLine() {}, show() {}, dispose() {} })
            }
        };

        Module._resolveFilename = function patchedResolve(request, parent, isMain, options) {
            if (request === 'vscode') {
                return shimId;
            }
            return originalResolve.call(this, request, parent, isMain, options);
        };
        require.cache[shimId] = {
            id: shimId,
            filename: shimId,
            loaded: true,
            exports: vscodeShim
        };
    }

    return {
        ...require(path.join(OUT_ROOT, 'executionInspector', 'store.js')),
        ...require(path.join(OUT_ROOT, 'executionInspector', 'behaveAdapter.js')),
        ...require(path.join(OUT_ROOT, 'executionInspector', 'pytestOutcomes.js')),
        ...require(path.join(OUT_ROOT, 'executionInspector', 'webview', 'viewModels.js')),
        ...require(path.join(OUT_ROOT, 'executionInspector', 'webview', 'htmlTemplate.js')),
        ...require(path.join(OUT_ROOT, 'statistics.js'))
    };
}

/**
 * Builds a synthetic non-sensitive ExecutionResultStore representing a realistic
 * Python pytest-bdd 9.0.1 project at `/workspace/checkout-pytest-bdd`, showcasing
 * Scenario Outline rows, xfail annotations, and setup fixture failure origins.
 */
function buildSyntheticPytestBddShowcaseStore(mods = loadCandidateModules()) {
    const { ExecutionResultStore, PYTEST_BDD_CAPABILITIES } = mods;
    const store = new ExecutionResultStore();
    const wsId = 'file:///workspace/checkout-pytest-bdd';
    const wsName = 'checkout-pytest-bdd';
    const runId = 'run-pytest-bdd-001';
    const featUri = `${wsId}/features/checkout.feature`;
    const authFeatUri = `${wsId}/features/auth_session.feature`;

    store.applyEvent({
        type: 'run_started',
        runId,
        timestamp: 1735100000000,
        framework: 'pytest-bdd',
        frameworkVersion: '9.0.1',
        mode: 'run',
        name: 'pytest-bdd Checkout & Auth Suite',
        workspaceId: wsId,
        workspaceName: wsName,
        totalSelected: 5,
        capabilities: PYTEST_BDD_CAPABILITIES
    });

    const cases = [
        {
            id: 'tests/test_checkout.py::test_apply_promotional_discount[100-90]',
            featureName: 'Checkout',
            featureUri: featUri,
            scenarioName: 'Apply promotional discount',
            line: 10,
            isOutlineExample: true,
            exampleId: 'ex:0:0',
            exampleGroup: 'Examples',
            exampleGroupIndex: 0,
            exampleGroupLine: 8,
            exampleRowIndex: 0,
            exampleLabel: '100 / 90',
            exampleColumns: ['total', 'expected'],
            exampleValues: ['100', '90'],
            status: 'passed',
            ms: 28,
            tags: ['@checkout', '@smoke']
        },
        {
            id: 'tests/test_checkout.py::test_apply_promotional_discount[50-45]',
            featureName: 'Checkout',
            featureUri: featUri,
            scenarioName: 'Apply promotional discount',
            line: 11,
            isOutlineExample: true,
            exampleId: 'ex:0:1',
            exampleGroup: 'Examples',
            exampleGroupIndex: 0,
            exampleGroupLine: 8,
            exampleRowIndex: 1,
            exampleLabel: '50 / 45',
            exampleColumns: ['total', 'expected'],
            exampleValues: ['50', '45'],
            status: 'passed',
            ms: 22,
            tags: ['@checkout', '@smoke']
        },
        {
            id: 'tests/test_checkout.py::test_free_shipping_threshold',
            featureName: 'Checkout',
            featureUri: featUri,
            scenarioName: 'Apply free shipping over threshold',
            line: 14,
            isOutlineExample: false,
            status: 'passed',
            ms: 35,
            tags: ['@checkout']
        },
        {
            id: 'tests/test_auth.py::test_legacy_token_xfail',
            featureName: 'Auth Session',
            featureUri: authFeatUri,
            scenarioName: 'Reject legacy token format',
            line: 6,
            isOutlineExample: false,
            status: 'skipped',
            pytestOutcome: 'xfail',
            skipReason: 'Expected failure until v2 token rotation completes',
            ms: 14,
            tags: ['@auth', '@xfail']
        },
        {
            id: 'tests/test_auth.py::test_redis_fixture_setup_error',
            featureName: 'Auth Session',
            featureUri: authFeatUri,
            scenarioName: 'Refresh active user session',
            line: 12,
            isOutlineExample: false,
            status: 'errored',
            failureOrigin: 'setup',
            error: {
                message: 'Fixture setup error in tests/conftest.py:18: session store fixture failed to connect',
                type: 'RuntimeError',
                stackTrace: 'tests/conftest.py:18: in session_store\n    raise RuntimeError("session store fixture failed to connect")\nE   RuntimeError: session store fixture failed to connect'
            },
            ms: 42,
            tags: ['@auth']
        }
    ];

    let ts = 1735100000100;
    for (const c of cases) {
        store.applyEvent({
            type: 'scenario_started',
            runId,
            scenarioId: c.id,
            timestamp: ts,
            featureName: c.featureName,
            featureUri: c.featureUri,
            scenarioName: c.scenarioName,
            line: c.line,
            tags: c.tags,
            isOutlineExample: c.isOutlineExample,
            exampleId: c.exampleId,
            exampleGroup: c.exampleGroup,
            exampleGroupIndex: c.exampleGroupIndex,
            exampleGroupLine: c.exampleGroupLine,
            exampleRowIndex: c.exampleRowIndex,
            exampleLabel: c.exampleLabel,
            exampleColumns: c.exampleColumns,
            exampleValues: c.exampleValues
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId,
            scenarioId: c.id,
            endTime: ts + c.ms,
            durationMs: c.ms,
            status: c.status,
            pytestOutcome: c.pytestOutcome,
            failureOrigin: c.failureOrigin,
            skipReason: c.skipReason,
            error: c.error
        });
        ts += c.ms + 15;
    }

    store.applyEvent({
        type: 'run_finished',
        runId,
        timestamp: ts + 20,
        status: 'errored',
        exitCode: 1
    });
    store.selectRun(runId);
    store.selectTab('overview');
    return {
        store,
        runId,
        outlineScenarioId: cases[0].id,
        failureScenarioId: cases[4].id
    };
}

/**
 * Builds a rich, 100% synthetic non-sensitive ExecutionResultStore representing
 * a realistic Python Behave project at `/workspace/checkout-demo`.
 */
function buildSyntheticShowcaseStore(mods = loadCandidateModules()) {
    const { ExecutionResultStore, BEHAVE_CAPABILITIES } = mods;
    const store = new ExecutionResultStore();
    const wsId = 'file:///workspace/checkout-demo';
    const wsName = 'checkout-demo';

    // Run 1 (baseline run for comparison deltas in Overview)
    const baseRunId = 'run-checkout-001';
    store.applyEvent({
        type: 'run_started',
        runId: baseRunId,
        timestamp: 1735000000000,
        framework: 'behave',
        frameworkVersion: '1.2.6',
        mode: 'run',
        name: 'Checkout & Billing Suite',
        workspaceId: wsId,
        workspaceName: wsName,
        totalSelected: 4,
        capabilities: BEHAVE_CAPABILITIES
    });
    const baselineSpecs = [
        { id: 'b-1', feature: 'Checkout Pricing', uri: `${wsId}/features/checkout_pricing.feature`, name: 'Apply standard shipping to an order', line: 8, status: 'passed', ms: 185 },
        { id: 'b-2', feature: 'Checkout Pricing', uri: `${wsId}/features/checkout_pricing.feature`, name: 'Apply loyalty discount [gold / USD]', line: 24, status: 'failed', ms: 410 },
        { id: 'b-3', feature: 'Payment Gateway', uri: `${wsId}/features/payment_gateway.feature`, name: 'Authorize valid card payment', line: 6, status: 'failed', ms: 520 },
        { id: 'b-4', feature: 'Account Security', uri: `${wsId}/features/account_security.feature`, name: 'Enforce session timeout after inactivity', line: 10, status: 'passed', ms: 260 }
    ];
    let t = 1735000000100;
    for (const sc of baselineSpecs) {
        store.applyEvent({
            type: 'scenario_started',
            runId: baseRunId,
            scenarioId: sc.id,
            timestamp: t,
            featureName: sc.feature,
            featureUri: sc.uri,
            scenarioName: sc.name,
            line: sc.line
        });
        store.applyEvent({
            type: 'scenario_finished',
            runId: baseRunId,
            scenarioId: sc.id,
            status: sc.status,
            durationMs: sc.ms,
            endTime: t + sc.ms,
            error: sc.status === 'failed'
                ? { message: 'AssertionError: Expected 90 USD but got 95 USD', exceptionType: 'AssertionError' }
                : undefined
        });
        t += sc.ms + 25;
    }
    store.applyEvent({
        type: 'run_finished',
        runId: baseRunId,
        status: 'failed',
        timestamp: t + 80
    });

    // Run 2 (featured latest run showcasing Overview, Timeline, Outline Examples + Parameter Breakdown, and Failure Clustering)
    const runId = 'run-checkout-002';
    const baseTs = 1735000100000;
    const pricingUri = `${wsId}/features/checkout_pricing.feature`;
    const paymentUri = `${wsId}/features/payment_gateway.feature`;
    const securityUri = `${wsId}/features/account_security.feature`;
    const pricingStepsUri = `${wsId}/features/steps/pricing_steps.py`;
    const paymentStepsUri = `${wsId}/features/steps/payment_steps.py`;
    const securityStepsUri = `${wsId}/features/steps/security_steps.py`;

    store.applyEvent({
        type: 'run_started',
        runId,
        timestamp: baseTs,
        framework: 'behave',
        frameworkVersion: '1.2.6',
        mode: 'run',
        name: 'Checkout & Billing Suite',
        workspaceId: wsId,
        workspaceName: wsName,
        totalSelected: 12,
        capabilities: BEHAVE_CAPABILITIES,
        arguments: ['--tags=~@manual', '--no-skipped']
    });

    let cursor = baseTs + 45;

    function addScenario(cfg) {
        const scenarioId = cfg.id;
        store.applyEvent({
            type: 'scenario_enqueued',
            runId,
            scenario: {
                id: scenarioId,
                featureId: cfg.featureUri,
                featureName: cfg.featureName,
                featureUri: cfg.featureUri,
                scenarioId: `${cfg.featureUri}::${cfg.scenarioName}`,
                scenarioName: cfg.scenarioName,
                line: cfg.line,
                tags: cfg.tags || [],
                isOutlineExample: Boolean(cfg.outline),
                exampleGroupIndex: cfg.outline?.groupIndex,
                exampleGroupName: cfg.outline?.groupName,
                exampleGroupLine: cfg.outline?.groupLine,
                exampleRowIndex: cfg.outline?.rowIndex,
                exampleLabel: cfg.outline?.label,
                exampleColumns: cfg.outline?.columns,
                exampleValues: cfg.outline?.values
            }
        });

        if (cfg.status === 'skipped') {
            store.applyEvent({
                type: 'scenario_finished',
                runId,
                scenarioId,
                status: 'skipped',
                skipReason: cfg.skipReason || 'Skipped by @manual tag filter',
                endTime: cursor + 2
            });
            cursor += 5;
            return;
        }

        const startTime = cursor;
        store.applyEvent({
            type: 'scenario_started',
            runId,
            scenarioId,
            timestamp: startTime,
            featureName: cfg.featureName,
            featureUri: cfg.featureUri,
            scenarioName: cfg.scenarioName,
            line: cfg.line,
            tags: cfg.tags || []
        });

        let stepCursor = startTime;
        for (let i = 0; i < cfg.steps.length; i++) {
            const st = cfg.steps[i];
            const stepId = `${scenarioId}::step-${i}`;
            store.applyEvent({
                type: 'step_started',
                runId,
                scenarioId,
                stepId,
                keyword: st.keyword,
                text: st.text,
                line: st.line,
                timestamp: stepCursor,
                implementationLocation: st.implFile
                    ? { uri: st.implFile, line: st.implLine || 12, displayPath: path.posix.basename(st.implFile) }
                    : undefined
            });
            stepCursor += st.ms;
            store.applyEvent({
                type: 'step_finished',
                runId,
                scenarioId,
                stepId,
                status: st.status,
                durationMs: st.ms,
                endTime: stepCursor,
                error: st.error
            });
        }

        const totalMs = Math.max(1, stepCursor - startTime);
        store.applyEvent({
            type: 'scenario_finished',
            runId,
            scenarioId,
            status: cfg.status,
            durationMs: totalMs,
            endTime: stepCursor,
            error: cfg.error
        });
        cursor = stepCursor + 18;
    }

    // 1. Standard scenario in checkout_pricing.feature
    addScenario({
        id: 'sc-shipping-1',
        featureName: 'Checkout Pricing',
        featureUri: pricingUri,
        scenarioName: 'Apply standard shipping to an order',
        line: 8,
        tags: ['@smoke', '@checkout'],
        status: 'passed',
        steps: [
            { keyword: 'Given', text: 'a cart with subtotal 50 EUR', line: 9, ms: 24, status: 'passed', implFile: pricingStepsUri, implLine: 11 },
            { keyword: 'When', text: 'standard shipping is calculated', line: 10, ms: 68, status: 'passed', implFile: pricingStepsUri, implLine: 19 },
            { keyword: 'Then', text: 'the order total should be 55 EUR', line: 11, ms: 16, status: 'passed', implFile: pricingStepsUri, implLine: 27 }
        ]
    });

    // 2. Scenario Outline: 6 rows across 2 Examples blocks (showcases Examples table + Parameter Breakdown!)
    const outlineColumns = ['tier', 'currency', 'region', 'expected'];
    const outlineRows = [
        { id: 'sc-outline-1', groupIndex: 0, groupName: 'Standard currencies', groupLine: 20, rowIndex: 0, line: 22, values: ['standard', 'EUR', 'EU', '100'], status: 'passed', ms: [32, 88, 19] },
        { id: 'sc-outline-2', groupIndex: 0, groupName: 'Standard currencies', groupLine: 20, rowIndex: 1, line: 23, values: ['silver', 'EUR', 'EU', '95'], status: 'passed', ms: [28, 114, 21] },
        {
            id: 'sc-outline-3',
            groupIndex: 0,
            groupName: 'Standard currencies',
            groupLine: 20,
            rowIndex: 2,
            line: 24,
            values: ['gold', 'USD', 'US', '90'],
            status: 'failed',
            ms: [35, 196, 29],
            error: {
                exceptionType: 'AssertionError',
                message: 'AssertionError: Expected order total 90 USD for tier "gold", actual 95 USD',
                expected: '90 USD',
                actual: '95 USD',
                location: { uri: pricingStepsUri, line: 54, displayPath: 'pricing_steps.py' },
                stackTrace: [
                    'Traceback (most recent call last):',
                    '  File "/workspace/checkout-demo/features/steps/pricing_steps.py", line 54, in step_assert_discounted_total',
                    '    assert context.total == expected_total, f"Expected order total {expected_total} for tier \\"{context.tier}\\", actual {context.total}"',
                    '  File "/workspace/checkout-demo/src/pricing/discount_engine.py", line 41, in apply_loyalty_tier',
                    '    return round(subtotal * rate, 2)',
                    'AssertionError: Expected order total 90 USD for tier "gold", actual 95 USD'
                ].join('\n')
            }
        },
        { id: 'sc-outline-4', groupIndex: 1, groupName: 'Promotional tiers', groupLine: 27, rowIndex: 0, line: 29, values: ['gold', 'EUR', 'EU', '90'], status: 'passed', ms: [31, 142, 18] },
        { id: 'sc-outline-5', groupIndex: 1, groupName: 'Promotional tiers', groupLine: 27, rowIndex: 1, line: 30, values: ['silver', 'USD', 'US', '95'], status: 'passed', ms: [29, 108, 17] },
        { id: 'sc-outline-6', groupIndex: 1, groupName: 'Promotional tiers', groupLine: 27, rowIndex: 2, line: 31, values: ['enterprise', 'GBP', 'UK', '85'], status: 'skipped', skipReason: 'Excluded by @manual tag filter' }
    ];

    for (const row of outlineRows) {
        const [tier, currency, region, expected] = row.values;
        addScenario({
            id: row.id,
            featureName: 'Checkout Pricing',
            featureUri: pricingUri,
            scenarioName: 'Apply loyalty discount by customer tier',
            line: row.line,
            tags: ['@regression', '@pricing'],
            status: row.status,
            skipReason: row.skipReason,
            outline: {
                groupIndex: row.groupIndex,
                groupName: row.groupName,
                groupLine: row.groupLine,
                rowIndex: row.rowIndex,
                label: `${tier} / ${currency} / ${region}`,
                columns: outlineColumns,
                values: row.values
            },
            error: row.error,
            steps: row.status === 'skipped'
                ? []
                : [
                    { keyword: 'Given', text: `a "${tier}" customer in "${region}" with subtotal 100 ${currency}`, line: 16, ms: row.ms[0], status: 'passed', implFile: pricingStepsUri, implLine: 34 },
                    { keyword: 'When', text: 'checkout pricing is evaluated', line: 17, ms: row.ms[1], status: 'passed', implFile: pricingStepsUri, implLine: 43 },
                    { keyword: 'Then', text: `the final total should be ${expected} ${currency}`, line: 18, ms: row.ms[2], status: row.status === 'failed' ? 'failed' : 'passed', implFile: pricingStepsUri, implLine: 54, error: row.error }
                ]
        });
    }

    // 3. Payment Gateway scenarios (including a slow scenario and a second grouped assertion failure)
    addScenario({
        id: 'sc-pay-1',
        featureName: 'Payment Gateway',
        featureUri: paymentUri,
        scenarioName: 'Authorize valid card payment',
        line: 6,
        tags: ['@smoke', '@payments'],
        status: 'passed',
        steps: [
            { keyword: 'Given', text: 'a verified test card token in sandbox mode', line: 7, ms: 42, status: 'passed', implFile: paymentStepsUri, implLine: 14 },
            { keyword: 'When', text: 'a charge of 55 EUR is submitted', line: 8, ms: 215, status: 'passed', implFile: paymentStepsUri, implLine: 23 },
            { keyword: 'Then', text: 'the authorization status should be "captured"', line: 9, ms: 18, status: 'passed', implFile: paymentStepsUri, implLine: 36 }
        ]
    });

    addScenario({
        id: 'sc-pay-2',
        featureName: 'Payment Gateway',
        featureUri: paymentUri,
        scenarioName: 'Reconcile multi-currency settlement batch',
        line: 14,
        tags: ['@regression', '@payments'],
        status: 'passed',
        steps: [
            { keyword: 'Given', text: 'a settlement batch with 25 synthetic orders', line: 15, ms: 120, status: 'passed', implFile: paymentStepsUri, implLine: 44 },
            { keyword: 'When', text: 'currency conversion rates are reconciled', line: 16, ms: 1180, status: 'passed', implFile: paymentStepsUri, implLine: 58 },
            { keyword: 'Then', text: 'all batch ledger totals should balance to zero', line: 17, ms: 64, status: 'passed', implFile: paymentStepsUri, implLine: 72 }
        ]
    });

    const tokenErr = {
        exceptionType: 'AssertionError',
        message: 'AssertionError: Expected error code "CARD_EXPIRED", actual "GATEWAY_TIMEOUT"',
        expected: 'CARD_EXPIRED',
        actual: 'GATEWAY_TIMEOUT',
        location: { uri: paymentStepsUri, line: 92, displayPath: 'payment_steps.py' },
        stackTrace: [
            'Traceback (most recent call last):',
            '  File "/workspace/checkout-demo/features/steps/payment_steps.py", line 92, in step_assert_declined_code',
            '    assert context.response.code == expected_code',
            '  File "/workspace/checkout-demo/src/payments/gateway_client.py", line 78, in parse_decline',
            '    return GatewayError(code="GATEWAY_TIMEOUT")',
            'AssertionError: Expected error code "CARD_EXPIRED", actual "GATEWAY_TIMEOUT"'
        ].join('\n')
    };

    addScenario({
        id: 'sc-pay-3',
        featureName: 'Payment Gateway',
        featureUri: paymentUri,
        scenarioName: 'Reject expired payment token cleanly',
        line: 22,
        tags: ['@regression', '@payments'],
        status: 'failed',
        error: tokenErr,
        steps: [
            { keyword: 'Given', text: 'an expired synthetic card token', line: 23, ms: 34, status: 'passed', implFile: paymentStepsUri, implLine: 80 },
            { keyword: 'When', text: 'a charge of 120 USD is submitted', line: 24, ms: 340, status: 'passed', implFile: paymentStepsUri, implLine: 23 },
            { keyword: 'Then', text: 'the gateway should decline with code "CARD_EXPIRED"', line: 25, ms: 22, status: 'failed', implFile: paymentStepsUri, implLine: 92, error: tokenErr }
        ]
    });

    // 4. Account Security scenarios
    addScenario({
        id: 'sc-sec-1',
        featureName: 'Account Security',
        featureUri: securityUri,
        scenarioName: 'Enforce session timeout after inactivity',
        line: 10,
        tags: ['@smoke', '@security'],
        status: 'passed',
        steps: [
            { keyword: 'Given', text: 'an authenticated demo shopper session', line: 11, ms: 38, status: 'passed', implFile: securityStepsUri, implLine: 10 },
            { keyword: 'When', text: '30 minutes elapse without activity', line: 12, ms: 84, status: 'passed', implFile: securityStepsUri, implLine: 21 },
            { keyword: 'Then', text: 'protected checkout routes should require re-authentication', line: 13, ms: 29, status: 'passed', implFile: securityStepsUri, implLine: 33 }
        ]
    });

    addScenario({
        id: 'sc-sec-2',
        featureName: 'Account Security',
        featureUri: securityUri,
        scenarioName: 'Block repeated failed login attempts',
        line: 18,
        tags: ['@security'],
        status: 'passed',
        steps: [
            { keyword: 'Given', text: 'a demo shopper account with rate limiting enabled', line: 19, ms: 31, status: 'passed', implFile: securityStepsUri, implLine: 45 },
            { keyword: 'When', text: '5 invalid passcodes are submitted sequentially', line: 20, ms: 162, status: 'passed', implFile: securityStepsUri, implLine: 56 },
            { keyword: 'Then', text: 'subsequent attempts should return HTTP 429', line: 21, ms: 19, status: 'passed', implFile: securityStepsUri, implLine: 68 }
        ]
    });

    store.applyEvent({
        type: 'output_appended',
        runId,
        text: [
            'Feature: Checkout Pricing # features/checkout_pricing.feature:1',
            '  Scenario: Apply standard shipping to an order ... passed in 0.108s',
            '  Scenario Outline: Apply loyalty discount by customer tier (gold / USD) ... failed in 0.260s',
            'Feature: Payment Gateway # features/payment_gateway.feature:1',
            '  Scenario: Reject expired payment token cleanly ... failed in 0.396s',
            '3 features passed/failed, 9 passed, 2 failed, 1 skipped'
        ].join('\n')
    });

    store.applyEvent({
        type: 'run_finished',
        runId,
        status: 'failed',
        timestamp: cursor + 60
    });

    store.selectRun(runId);
    return { store, runId, outlineScenarioId: 'sc-outline-3', failureScenarioId: 'sc-outline-3' };
}

const VSCODE_DARK_THEME_CSS = `
:root {
  --vscode-editor-background: #1e1e1e;
  --vscode-sideBar-background: #252526;
  --vscode-editorWidget-background: #252526;
  --vscode-foreground: #cccccc;
  --vscode-descriptionForeground: #9d9d9d;
  --vscode-focusBorder: #007fd4;
  --vscode-textLink-foreground: #3794ff;
  --vscode-button-background: #0e639c;
  --vscode-button-foreground: #ffffff;
  --vscode-button-hoverBackground: #1177bb;
  --vscode-input-background: #3c3c3c;
  --vscode-input-foreground: #cccccc;
  --vscode-input-border: #3c3c3c;
  --vscode-disabledForeground: rgba(204, 204, 204, 0.5);
  --vscode-list-activeSelectionBackground: #04395e;
  --vscode-widget-shadow: rgba(0, 0, 0, 0.36);
  --vscode-testing-iconPassed: #73c991;
  --vscode-testing-iconFailed: #f14c4c;
  --vscode-testing-iconErrored: #cca700;
  --vscode-testing-iconSkipped: #848484;
  --vscode-charts-green: #89d185;
  --vscode-charts-red: #f14c4c;
  --vscode-charts-orange: #d18616;
  --vscode-charts-yellow: #cca700;
  --vscode-charts-blue: #3794ff;
  --vscode-charts-purple: #b180d7;
  --vscode-errorForeground: #f48771;
  --vscode-editorWarning-foreground: #cca700;
  --vscode-editorInfo-foreground: #3794ff;
  --vscode-font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, sans-serif;
  --vscode-editor-font-family: "Cascadia Code", Consolas, "Courier New", monospace;
  --vscode-font-size: 13px;
}
`;

const VSCODE_LIGHT_THEME_CSS = `
:root {
  --vscode-editor-background: #ffffff;
  --vscode-sideBar-background: #f3f3f3;
  --vscode-editorWidget-background: #f3f3f3;
  --vscode-foreground: #3b3b3b;
  --vscode-descriptionForeground: #717171;
  --vscode-focusBorder: #0090f1;
  --vscode-textLink-foreground: #006ab1;
  --vscode-button-background: #007acc;
  --vscode-button-foreground: #ffffff;
  --vscode-button-hoverBackground: #0062a3;
  --vscode-input-background: #ffffff;
  --vscode-input-foreground: #3b3b3b;
  --vscode-input-border: #cecece;
  --vscode-disabledForeground: rgba(97, 97, 97, 0.55);
  --vscode-list-activeSelectionBackground: #0060c0;
  --vscode-widget-shadow: rgba(0, 0, 0, 0.16);
  --vscode-testing-iconPassed: #388a34;
  --vscode-testing-iconFailed: #e51400;
  --vscode-testing-iconErrored: #bf8803;
  --vscode-testing-iconSkipped: #717171;
  --vscode-charts-green: #388a34;
  --vscode-charts-red: #e51400;
  --vscode-charts-orange: #d18616;
  --vscode-charts-yellow: #bf8803;
  --vscode-charts-blue: #1a85ff;
  --vscode-charts-purple: #652d90;
  --vscode-errorForeground: #a1260d;
  --vscode-editorWarning-foreground: #bf8803;
  --vscode-editorInfo-foreground: #1a85ff;
  --vscode-font-family: "Segoe UI", -apple-system, BlinkMacSystemFont, Roboto, sans-serif;
  --vscode-editor-font-family: "Cascadia Code", Consolas, "Courier New", monospace;
  --vscode-font-size: 13px;
}
`;

/**
 * Generates an executable standalone HTML document wrapping the REAL candidate
 * `getExecutionInspectorHtml()` output with VS Code Dark+ or Light+ CSS variables
 * and a minimal `acquireVsCodeApi` mock so the real webview scripts render live.
 */
function buildCandidateShowcaseHtml(options) {
    const mods = options.mods || loadCandidateModules();
    const { buildInspectorSnapshot, getExecutionInspectorHtml } = mods;
    const { store, tab = 'overview', theme = 'dark', selectedScenarioId, uiOverrides = {} } = options;

    if (selectedScenarioId) {
        store.selectScenario(selectedScenarioId);
    }
    store.selectTab(tab);

    const snapshot = {
        ...buildInspectorSnapshot(store, undefined, true),
        hasWorkspaceFolders: true,
        isWorkspaceTrusted: true,
        uiState: {
            ...buildInspectorSnapshot(store, undefined, true).uiState,
            ...uiOverrides
        }
    };

    const nonce = 'mediaShowcaseNonce1234567890abcd';
    let html = getExecutionInspectorHtml({
        nonce,
        cspSource: 'self',
        initialSnapshot: snapshot
    });

    const themeCss = theme === 'light' ? VSCODE_LIGHT_THEME_CSS : VSCODE_DARK_THEME_CSS;
    const bodyClass = theme === 'light' ? 'vscode-light' : 'vscode-dark';

    // Inject theme tokens + acquireVsCodeApi stub right before the real candidate stylesheet/script
    html = html.replace(
        `<style nonce="${nonce}">`,
        `<style nonce="${nonce}">\n${themeCss}\n</style>\n<style nonce="${nonce}">`
    );
    html = html.replace('<body>', `<body class="${bodyClass}">`);
    html = html.replace(
        `<script nonce="${nonce}">`,
        `<script nonce="${nonce}">\nwindow.acquireVsCodeApi = function() { return { postMessage: function() {}, getState: function() { return undefined; }, setState: function() {} }; };\n</script>\n<script nonce="${nonce}">`
    );

    return { html, snapshot };
}

function findPlaywrightBinary(pattern) {
    const base = path.join(os.homedir(), 'AppData', 'Local', 'ms-playwright');
    if (!fs.existsSync(base)) {
        return undefined;
    }
    const entries = fs.readdirSync(base);
    for (const dir of entries) {
        if (!dir.startsWith(pattern.dirPrefix)) {
            continue;
        }
        const candidate = path.join(base, dir, ...pattern.subPath);
        if (fs.existsSync(candidate)) {
            return candidate;
        }
    }
    return undefined;
}

function capturePngWithChromium(chromePath, htmlPath, outPngPath, width, height) {
    const fileUrl = `file:///${htmlPath.replace(/\\/g, '/')}`;
    execFileSync(chromePath, [
        '--headless=new',
        '--disable-gpu',
        '--no-sandbox',
        '--hide-scrollbars',
        '--force-device-scale-factor=1',
        '--virtual-time-budget=2500',
        `--window-size=${width},${height}`,
        `--screenshot=${outPngPath}`,
        fileUrl
    ], { stdio: 'pipe', timeout: 30000 });
}

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
        }
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(buf) {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function paethPredictor(a, b, c) {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    if (pa <= pb && pa <= pc) {
        return a;
    }
    return pb <= pc ? b : c;
}

function decodePngToRgb(pngBuffer) {
    if (!pngBuffer.subarray(0, 8).equals(PNG_SIG)) {
        throw new Error('Not a PNG buffer');
    }
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    const idats = [];
    while (offset + 12 <= pngBuffer.length) {
        const len = pngBuffer.readUInt32BE(offset);
        const type = pngBuffer.toString('ascii', offset + 4, offset + 8);
        const data = pngBuffer.subarray(offset + 8, offset + 8 + len);
        if (type === 'IHDR') {
            width = data.readUInt32BE(0);
            height = data.readUInt32BE(4);
            bitDepth = data[8];
            colorType = data[9];
        } else if (type === 'IDAT') {
            idats.push(data);
        } else if (type === 'IEND') {
            break;
        }
        offset += 12 + len;
    }
    if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6)) {
        throw new Error(`Unsupported PNG format: depth=${bitDepth}, colorType=${colorType}`);
    }
    const bpp = colorType === 6 ? 4 : 3;
    const stride = width * bpp;
    const raw = zlib.inflateSync(Buffer.concat(idats));
    const prev = Buffer.alloc(stride);
    const curr = Buffer.alloc(stride);
    const rgb = Buffer.alloc(width * height * 3);

    for (let y = 0; y < height; y++) {
        const rowStart = y * (stride + 1);
        const filter = raw[rowStart];
        for (let x = 0; x < stride; x++) {
            const f = raw[rowStart + 1 + x];
            const a = x >= bpp ? curr[x - bpp] : 0;
            const b = prev[x];
            const c = x >= bpp ? prev[x - bpp] : 0;
            let v = f;
            if (filter === 1) v = (f + a) & 0xff;
            else if (filter === 2) v = (f + b) & 0xff;
            else if (filter === 3) v = (f + ((a + b) >> 1)) & 0xff;
            else if (filter === 4) v = (f + paethPredictor(a, b, c)) & 0xff;
            curr[x] = v;
        }
        curr.copy(prev);
        const dstRow = y * width * 3;
        if (bpp === 3) {
            curr.copy(rgb, dstRow);
        } else {
            for (let x = 0; x < width; x++) {
                rgb[dstRow + x * 3] = curr[x * 4];
                rgb[dstRow + x * 3 + 1] = curr[x * 4 + 1];
                rgb[dstRow + x * 3 + 2] = curr[x * 4 + 2];
            }
        }
    }
    return { width, height, rgb };
}

/**
 * Re-encodes RGB image as lossless, metadata-stripped PNG with adaptive per-row filtering
 * and maximum zlib compression (level 9). Zero ancillary metadata chunks retained.
 */
function encodeOptimizedRgbPng(width, height, rgb) {
    const bpp = 3;
    const stride = width * bpp;
    const filtered = Buffer.alloc(height * (stride + 1));
    const candidates = [Buffer.alloc(stride), Buffer.alloc(stride), Buffer.alloc(stride), Buffer.alloc(stride), Buffer.alloc(stride)];
    const zeroRow = Buffer.alloc(stride);

    for (let y = 0; y < height; y++) {
        const row = rgb.subarray(y * stride, (y + 1) * stride);
        const prev = y > 0 ? rgb.subarray((y - 1) * stride, y * stride) : zeroRow;
        const scores = [0, 0, 0, 0, 0];

        for (let x = 0; x < stride; x++) {
            const val = row[x];
            const a = x >= bpp ? row[x - bpp] : 0;
            const b = prev[x];
            const c = x >= bpp ? prev[x - bpp] : 0;

            const f0 = val;
            const f1 = (val - a) & 0xff;
            const f2 = (val - b) & 0xff;
            const f3 = (val - ((a + b) >> 1)) & 0xff;
            const f4 = (val - paethPredictor(a, b, c)) & 0xff;

            candidates[0][x] = f0;
            candidates[1][x] = f1;
            candidates[2][x] = f2;
            candidates[3][x] = f3;
            candidates[4][x] = f4;

            scores[0] += f0 < 128 ? f0 : 256 - f0;
            scores[1] += f1 < 128 ? f1 : 256 - f1;
            scores[2] += f2 < 128 ? f2 : 256 - f2;
            scores[3] += f3 < 128 ? f3 : 256 - f3;
            scores[4] += f4 < 128 ? f4 : 256 - f4;
        }

        let bestFilter = 0;
        let bestScore = scores[0];
        for (let f = 1; f < 5; f++) {
            if (scores[f] < bestScore) {
                bestScore = scores[f];
                bestFilter = f;
            }
        }
        const outRowStart = y * (stride + 1);
        filtered[outRowStart] = bestFilter;
        candidates[bestFilter].copy(filtered, outRowStart + 1);
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(width, 0);
    ihdr.writeUInt32BE(height, 4);
    ihdr[8] = 8; // 8-bit depth
    ihdr[9] = 2; // RGB
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;

    const idat = zlib.deflateSync(filtered, { level: 9 });
    return Buffer.concat([
        PNG_SIG,
        makePngChunk('IHDR', ihdr),
        makePngChunk('IDAT', idat),
        makePngChunk('IEND', Buffer.alloc(0))
    ]);
}

function optimizePngLossless(inputPng, outputPng) {
    const decoded = decodePngToRgb(fs.readFileSync(inputPng));
    const optimized = encodeOptimizedRgbPng(decoded.width, decoded.height, decoded.rgb);
    fs.writeFileSync(outputPng, optimized);
    return decoded;
}

/**
 * Downscales RGB image cleanly via area-averaged box filter for compact crisp GIF frames.
 */
function downscaleRgb(src, dstWidth) {
    if (src.width <= dstWidth) {
        return src;
    }
    const scale = dstWidth / src.width;
    const dstHeight = Math.round(src.height * scale);
    const dst = Buffer.alloc(dstWidth * dstHeight * 3);
    const xRatio = src.width / dstWidth;
    const yRatio = src.height / dstHeight;

    for (let dy = 0; dy < dstHeight; dy++) {
        const sy0 = Math.floor(dy * yRatio);
        const sy1 = Math.min(src.height, Math.max(sy0 + 1, Math.ceil((dy + 1) * yRatio)));
        for (let dx = 0; dx < dstWidth; dx++) {
            const sx0 = Math.floor(dx * xRatio);
            const sx1 = Math.min(src.width, Math.max(sx0 + 1, Math.ceil((dx + 1) * xRatio)));
            let r = 0;
            let g = 0;
            let b = 0;
            let count = 0;
            for (let sy = sy0; sy < sy1; sy++) {
                const rowOff = sy * src.width * 3;
                for (let sx = sx0; sx < sx1; sx++) {
                    const p = rowOff + sx * 3;
                    r += src.rgb[p];
                    g += src.rgb[p + 1];
                    b += src.rgb[p + 2];
                    count++;
                }
            }
            const out = (dy * dstWidth + dx) * 3;
            dst[out] = Math.round(r / count);
            dst[out + 1] = Math.round(g / count);
            dst[out + 2] = Math.round(b / count);
        }
    }
    return { width: dstWidth, height: dstHeight, rgb: dst };
}

/**
 * Builds a deterministic 256-color median-cut palette from an RGB frame and maps pixels
 * via a 6-bit/channel lookup table (64 levels per channel) so crisp 1:1 UI typography,
 * anti-aliased edges, and light-theme borders remain sharp without color banding.
 */
function quantizeFrameTo256(rgb) {
    const hist = new Map();
    const pixelCount = rgb.length / 3;
    for (let i = 0; i < pixelCount; i++) {
        const r = rgb[i * 3];
        const g = rgb[i * 3 + 1];
        const b = rgb[i * 3 + 2];
        const key = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
        let entry = hist.get(key);
        if (!entry) {
            entry = { rSum: 0, gSum: 0, bSum: 0, count: 0 };
            hist.set(key, entry);
        }
        entry.rSum += r;
        entry.gSum += g;
        entry.bSum += b;
        entry.count++;
    }
    const buckets = [Array.from(hist.values()).map(e => ({
        r: Math.round(e.rSum / e.count),
        g: Math.round(e.gSum / e.count),
        b: Math.round(e.bSum / e.count),
        count: e.count
    }))];

    while (buckets.length < 256) {
        let bestIdx = -1;
        let bestScore = -1;
        let bestChan = 'r';
        for (let i = 0; i < buckets.length; i++) {
            const box = buckets[i];
            if (box.length <= 1) continue;
            let minR = 255, maxR = 0, minG = 255, maxG = 0, minB = 255, maxB = 0;
            for (const c of box) {
                if (c.r < minR) minR = c.r;
                if (c.r > maxR) maxR = c.r;
                if (c.g < minG) minG = c.g;
                if (c.g > maxG) maxG = c.g;
                if (c.b < minB) minB = c.b;
                if (c.b > maxB) maxB = c.b;
            }
            const rSpan = maxR - minR;
            const gSpan = maxG - minG;
            const bSpan = maxB - minB;
            const span = Math.max(rSpan, gSpan, bSpan);
            if (span > bestScore) {
                bestScore = span;
                bestIdx = i;
                bestChan = rSpan >= gSpan && rSpan >= bSpan ? 'r' : (gSpan >= bSpan ? 'g' : 'b');
            }
        }
        if (bestIdx < 0 || bestScore === 0) break;
        const box = buckets.splice(bestIdx, 1)[0];
        box.sort((a, b) => a[bestChan] - b[bestChan]);
        const mid = Math.max(1, box.length >> 1);
        buckets.push(box.slice(0, mid), box.slice(mid));
    }

    const palette = Buffer.alloc(256 * 3);
    const palColors = [];
    for (let i = 0; i < buckets.length; i++) {
        let rS = 0, gS = 0, bS = 0, tot = 0;
        for (const c of buckets[i]) {
            rS += c.r * c.count;
            gS += c.g * c.count;
            bS += c.b * c.count;
            tot += c.count;
        }
        const r = Math.round(rS / Math.max(1, tot));
        const g = Math.round(gS / Math.max(1, tot));
        const b = Math.round(bS / Math.max(1, tot));
        palette[i * 3] = r;
        palette[i * 3 + 1] = g;
        palette[i * 3 + 2] = b;
        palColors.push([r, g, b]);
    }

    const lut = new Int16Array(262144).fill(-1);
    const indices = new Uint8Array(pixelCount);
    for (let i = 0; i < pixelCount; i++) {
        const r = rgb[i * 3];
        const g = rgb[i * 3 + 1];
        const b = rgb[i * 3 + 2];
        const key = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
        let idx = lut[key];
        if (idx < 0) {
            let bestDist = Infinity;
            let best = 0;
            for (let p = 0; p < palColors.length; p++) {
                const dr = r - palColors[p][0];
                const dg = g - palColors[p][1];
                const db = b - palColors[p][2];
                const d = dr * dr + dg * dg + db * db;
                if (d < bestDist) {
                    bestDist = d;
                    best = p;
                    if (d === 0) break;
                }
            }
            lut[key] = best;
            idx = best;
        }
        indices[i] = idx;
    }

    return { palette, indices };
}

/**
 * Pure-Node GIF LZW compressor (minCodeSize = 8, variable 9..12-bit codes with clear codes).
 */
function lzwEncodeGif(indices, minCodeSize = 8) {
    const clearCode = 1 << minCodeSize;
    const eoiCode = clearCode + 1;
    let codeSize = minCodeSize + 1;
    let nextCode = eoiCode + 1;
    const MAX_CODE = 4096;

    // Flat dictionary keyed by (prefix << 8) | suffix using parallel arrays for speed
    const dict = new Map();
    const outBytes = [];
    let bitBuf = 0;
    let bitCount = 0;

    function emit(code) {
        bitBuf |= (code << bitCount);
        bitCount += codeSize;
        while (bitCount >= 8) {
            outBytes.push(bitBuf & 0xff);
            bitBuf >>>= 8;
            bitCount -= 8;
        }
    }

    emit(clearCode);
    let prefix = indices[0];
    for (let i = 1; i < indices.length; i++) {
        const k = indices[i];
        const key = (prefix << 8) | k;
        const hit = dict.get(key);
        if (hit !== undefined) {
            prefix = hit;
        } else {
            emit(prefix);
            if (nextCode < MAX_CODE) {
                dict.set(key, nextCode++);
                if (nextCode > (1 << codeSize) && codeSize < 12) {
                    codeSize++;
                }
            } else {
                emit(clearCode);
                dict.clear();
                codeSize = minCodeSize + 1;
                nextCode = eoiCode + 1;
            }
            prefix = k;
        }
    }
    emit(prefix);
    emit(eoiCode);
    if (bitCount > 0) {
        outBytes.push(bitBuf & 0xff);
    }

    // Wrap into GIF sub-blocks (max 255 bytes each) + terminator 0x00
    const chunks = [Buffer.from([minCodeSize])];
    let pos = 0;
    while (pos < outBytes.length) {
        const len = Math.min(255, outBytes.length - pos);
        const block = Buffer.alloc(len + 1);
        block[0] = len;
        for (let i = 0; i < len; i++) {
            block[i + 1] = outBytes[pos + i];
        }
        chunks.push(block);
        pos += len;
    }
    chunks.push(Buffer.from([0x00]));
    return Buffer.concat(chunks);
}

/**
 * Encodes an array of uniform RGB frames (with per-frame delay in centiseconds)
 * into a crisp, 1:1 native-resolution looping GIF89a with local 256-color palettes.
 */
function buildOptimizedDemoGif(frames, outputGifPath, defaultDelayCs = 220) {
    const { width, height } = frames[0];
    const parts = [];

    // Header + Logical Screen Descriptor (no global color table; each frame carries an optimal local 256-color table)
    const header = Buffer.alloc(13);
    header.write('GIF89a', 0, 'ascii');
    header.writeUInt16LE(width, 6);
    header.writeUInt16LE(height, 8);
    header[10] = 0x70; // 8-bit color resolution, no GCT
    header[11] = 0;
    header[12] = 0;
    parts.push(header);

    // NETSCAPE2.0 Application Extension for infinite looping
    parts.push(Buffer.from([
        0x21, 0xff, 0x0b,
        0x4e, 0x45, 0x54, 0x53, 0x43, 0x41, 0x50, 0x45, 0x32, 0x2e, 0x30,
        0x03, 0x01, 0x00, 0x00, 0x00
    ]));

    for (const frame of frames) {
        const { palette, indices } = quantizeFrameTo256(frame.rgb);
        const delayCs = typeof frame.delayCs === 'number' ? frame.delayCs : defaultDelayCs;
        // Graphic Control Extension (per-frame delay)
        const gce = Buffer.alloc(8);
        gce[0] = 0x21;
        gce[1] = 0xf9;
        gce[2] = 0x04;
        gce[3] = 0x04; // disposal: do not dispose
        gce.writeUInt16LE(delayCs, 4);
        gce[6] = 0x00;
        gce[7] = 0x00;
        parts.push(gce);

        // Image Descriptor (with 256-color Local Color Table: 0x87)
        const imgDesc = Buffer.alloc(10);
        imgDesc[0] = 0x2c;
        imgDesc.writeUInt16LE(0, 1);
        imgDesc.writeUInt16LE(0, 3);
        imgDesc.writeUInt16LE(width, 5);
        imgDesc.writeUInt16LE(height, 7);
        imgDesc[9] = 0x87; // LCT flag=1, size=2^(7+1)=256
        parts.push(imgDesc);
        parts.push(palette);
        parts.push(lzwEncodeGif(indices, 8));
    }

    // GIF Trailer
    parts.push(Buffer.from([0x3b]));
    fs.writeFileSync(outputGifPath, Buffer.concat(parts));
}

/**
 * Builds a realistic, 100% synthetic ProjectHealthMetrics + AntiPattern[] + VersionedSnapshot[]
 * showcase for the v1.8.9 Gherkin Health Dashboard webview (`/workspace/checkout-demo/...`).
 */
function buildSyntheticDashboardShowcaseHtml(options) {
    const mods = options.mods || loadCandidateModules();
    const { getDashboardHtml } = mods;
    const theme = options.theme || 'light';
    const scrollY = options.scrollY || 0;
    const ws = 'file:///workspace/checkout-demo';

    const metrics = {
        totalFiles: 14,
        totalFeatures: 14,
        totalScenarios: 68,
        totalBackgrounds: 7,
        totalSteps: 284,
        totalTags: 112,
        averageScenarioLength: 4.2,
        averageBackgroundLength: 2.1,
        largestFeatures: [
            { uri: `${ws}/features/checkout_pricing.feature`, name: 'Checkout Pricing', size: 14, line: 1 },
            { uri: `${ws}/features/payment_gateway.feature`, name: 'Payment Gateway', size: 11, line: 1 },
            { uri: `${ws}/features/account_security.feature`, name: 'Account Security', size: 9, line: 1 },
            { uri: `${ws}/features/order_fulfillment.feature`, name: 'Order Fulfillment', size: 8, line: 1 }
        ],
        largestScenarios: [
            { uri: `${ws}/features/payment_gateway.feature`, line: 14, name: 'Reconcile multi-currency settlement batch', size: 9 },
            { uri: `${ws}/features/checkout_pricing.feature`, line: 15, name: 'Apply loyalty discount by customer tier', size: 7 },
            { uri: `${ws}/features/order_fulfillment.feature`, line: 28, name: 'Split backordered shipment across warehouses', size: 7 }
        ],
        undefinedSteps: [
            {
                id: 'undef-1',
                uri: `${ws}/features/checkout_pricing.feature`,
                line: 42,
                keyword: 'Then',
                text: 'an invoice PDF summary should be archived'
            }
        ],
        tagFrequencies: [
            { name: '@regression', count: 38, files: [`${ws}/features/checkout_pricing.feature`, `${ws}/features/payment_gateway.feature`] },
            { name: '@smoke', count: 24, files: [`${ws}/features/checkout_pricing.feature`, `${ws}/features/account_security.feature`] },
            { name: '@pricing', count: 18, files: [`${ws}/features/checkout_pricing.feature`] },
            { name: '@payments', count: 16, files: [`${ws}/features/payment_gateway.feature`] },
            { name: '@security', count: 12, files: [`${ws}/features/account_security.feature`] },
            { name: '@shipping', count: 4, files: [`${ws}/features/order_fulfillment.feature`] }
        ],
        stepAnalysis: {
            totalStepDefs: 52,
            unusedSteps: [
                {
                    stepDef: {
                        id: 'unused-1',
                        uri: `${ws}/features/steps/legacy_promo_steps.py`,
                        line: 18,
                        keyword: 'Given',
                        pattern: 'a legacy coupon code "{code}" is active',
                        matcherType: 'parse',
                        usages: []
                    }
                }
            ],
            duplicatedSteps: [],
            ambiguousSteps: []
        },
        parseErrors: [],
        scores: {
            complexity: 16,
            maintainability: 92,
            health: 90,
            maintainabilityPenalties: { unused: 3, duplicate: 0, undefined: 5 },
            complexityPenalties: {
                scenarioLength: 4,
                largestScenario: 3,
                backgroundLength: 2,
                largestFeature: 3
            }
        }
    };

    const recommendations = [
        {
            id: 'undefined-steps',
            title: 'Undefined Gherkin Steps Detected',
            category: 'Correctness',
            explanation: '1 Gherkin step has no matching Python Behave implementation yet.',
            rationale: 'Undefined steps fail at runtime when Behave executes the scenario.',
            severity: 'warning',
            affectedFiles: [`${ws}/features/checkout_pricing.feature`],
            affectedItems: [
                {
                    label: 'Then an invoice PDF summary should be archived',
                    uri: `${ws}/features/checkout_pricing.feature`,
                    line: 42,
                    description: 'checkout_pricing.feature:42'
                }
            ],
            suggestedFix: 'Generate a Python step stub via Quick Fix (Ctrl+.) or batch-create missing steps.'
        },
        {
            id: 'unused-step-definitions',
            title: 'Unused Python Step Definitions',
            category: 'Maintainability',
            explanation: '1 Python step definition is not referenced by any workspace .feature file.',
            rationale: 'Dead step definitions increase maintenance overhead and confuse IntelliSense.',
            severity: 'info',
            affectedFiles: [`${ws}/features/steps/legacy_promo_steps.py`],
            affectedItems: [
                {
                    label: '@given("a legacy coupon code \\"{code}\\" is active")',
                    uri: `${ws}/features/steps/legacy_promo_steps.py`,
                    line: 18,
                    description: 'legacy_promo_steps.py:18'
                }
            ],
            suggestedFix: 'Remove obsolete step definitions or wire them into an active scenario.'
        }
    ];

    const snapshots = [
        { timestamp: '2026-11-10T10:00:00.000Z', health: 74, maintainability: 76, complexity: 34, techDebtTotal: 14, metricsAlgorithmVersion: '1.1.0' },
        { timestamp: '2026-11-22T10:00:00.000Z', health: 79, maintainability: 81, complexity: 29, techDebtTotal: 10, metricsAlgorithmVersion: '1.1.0' },
        { timestamp: '2026-12-01T10:00:00.000Z', health: 83, maintainability: 85, complexity: 24, techDebtTotal: 7, metricsAlgorithmVersion: '1.1.0' },
        { timestamp: '2026-12-09T10:00:00.000Z', health: 86, maintainability: 89, complexity: 20, techDebtTotal: 4, metricsAlgorithmVersion: '1.1.0' },
        { timestamp: '2026-12-18T10:00:00.000Z', health: 90, maintainability: 92, complexity: 16, techDebtTotal: 2, metricsAlgorithmVersion: '1.1.0' }
    ];

    const nonce = 'dashboardShowcaseNonce1234567890';
    const chartJsPath = path.join(REPO_ROOT, 'assets', 'vendor', 'chart.umd.min.js');
    const chartJsSource = fs.readFileSync(chartJsPath, 'utf8');

    const pkgVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version || '1.9.0';
    let html = getDashboardHtml(metrics, recommendations, pkgVersion, snapshots, 1, {
        nonce,
        cspSource: 'self',
        workspaceSignature: 'ws-checkout-demo'
    });

    const themeCss = theme === 'light' ? VSCODE_LIGHT_THEME_CSS : VSCODE_DARK_THEME_CSS;
    const bodyClass = theme === 'light' ? 'vscode-light' : 'vscode-dark';

    // Inject Chart.js inline under the strict nonce + VS Code theme variables + instant capture rendering
    // Use function replacers so minified '$' sequences inside Chart.js are never interpreted as String.replace tokens.
    const scrollCss = scrollY > 0 ? `body { transform: translateY(-${scrollY}px) !important; }` : '';
    const staticCaptureCss = `
* { animation: none !important; transition: none !important; }
body, p, div, section, details, h2 { opacity: 1 !important; }
${scrollCss}
`;
    html = html.replace(
        `<style nonce="${nonce}">`,
        () => `<style nonce="${nonce}">\n${themeCss}\n${staticCaptureCss}\n</style>\n<style nonce="${nonce}">`
    );
    html = html.replace('<body>', () => `<body class="${bodyClass}">`);
    html = html.replace(
        `<script nonce="${nonce}">`,
        () => `<script nonce="${nonce}">\nwindow.acquireVsCodeApi = function() { return { postMessage: function() {}, getState: function() { return undefined; }, setState: function() {} }; };\n</script>\n<script nonce="${nonce}">\n${chartJsSource}\nif (typeof Chart !== 'undefined') { Chart.defaults.animation = false; }\n</script>\n<script nonce="${nonce}">`
    );

    return html;
}

function captureDashboardGif(chromePath, mods, tempDir, assetsDir) {
    const gifWidth = 1120;
    const gifHeight = 780;
    const dashboardPlan = [
        { name: 'dash-light-top', theme: 'light', scrollY: 0, delayCs: 240 },
        { name: 'dash-light-charts', theme: 'light', scrollY: 460, delayCs: 260 },
        { name: 'dash-light-recs', theme: 'light', scrollY: 980, delayCs: 240 },
        { name: 'dash-dark-top', theme: 'dark', scrollY: 0, delayCs: 150 }
    ];

    const frames = [];
    for (const step of dashboardPlan) {
        const html = buildSyntheticDashboardShowcaseHtml({ mods, theme: step.theme, scrollY: step.scrollY });
        const htmlPath = path.join(tempDir, `${step.name}.html`);
        const pngPath = path.join(tempDir, `${step.name}.png`);
        fs.writeFileSync(htmlPath, html, 'utf8');
        capturePngWithChromium(chromePath, htmlPath, pngPath, gifWidth, gifHeight);
        const decoded = decodePngToRgb(fs.readFileSync(pngPath));
        frames.push({ ...decoded, delayCs: step.delayCs });
    }

    const outGif = path.join(assetsDir, 'dashboard.gif');
    buildOptimizedDemoGif(frames, outGif);
    console.log(`Generated dashboard.gif (${gifWidth}x${gifHeight}, ${(fs.statSync(outGif).size / 1024).toFixed(1)} KB)`);
}

function main() {
    const chromePath = findPlaywrightBinary({ dirPrefix: 'chromium-', subPath: ['chrome-win64', 'chrome.exe'] });

    if (!chromePath) {
        throw new Error('Local Chromium binary not found under ms-playwright.');
    }

    const mods = loadCandidateModules();
    const { store, outlineScenarioId, failureScenarioId } = buildSyntheticShowcaseStore(mods);
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-media-capture-'));
    const assetsDir = path.join(REPO_ROOT, 'assets');

    try {
        // Light-first screenshot suite (clear readability on GitHub/docs light pages)
        // while keeping Overview Dark to prove authentic dark-theme contrast and parity.
        const shots = [
            {
                name: 'overview-light',
                outFile: 'execution-inspector-overview-light.png',
                tab: 'overview',
                theme: 'light',
                width: 1200,
                height: 820,
                selectedScenarioId: outlineScenarioId
            },
            {
                name: 'overview-dark',
                outFile: 'execution-inspector-overview-dark.png',
                tab: 'overview',
                theme: 'dark',
                width: 1200,
                height: 820,
                selectedScenarioId: outlineScenarioId
            },
            {
                name: 'timeline-examples',
                outFile: 'execution-inspector-timeline-examples.png',
                tab: 'timeline',
                theme: 'light',
                width: 1200,
                height: 1040,
                selectedScenarioId: outlineScenarioId
            },
            {
                name: 'failures',
                outFile: 'execution-inspector-failures.png',
                tab: 'failures',
                theme: 'light',
                width: 1200,
                height: 780,
                selectedScenarioId: failureScenarioId
            },
            {
                name: 'narrow',
                outFile: 'execution-inspector-narrow.png',
                tab: 'overview',
                theme: 'light',
                width: 540,
                height: 820,
                selectedScenarioId: outlineScenarioId
            }
        ];

        const htmlPathByName = {};
        for (const shot of shots) {
            const { html } = buildCandidateShowcaseHtml({
                mods,
                store,
                tab: shot.tab,
                theme: shot.theme,
                selectedScenarioId: shot.selectedScenarioId
            });
            const htmlPath = path.join(tempDir, `${shot.name}.html`);
            const rawPng = path.join(tempDir, `${shot.name}-raw.png`);
            const finalPng = path.join(assetsDir, shot.outFile);
            fs.writeFileSync(htmlPath, html, 'utf8');
            htmlPathByName[shot.name] = htmlPath;
            capturePngWithChromium(chromePath, htmlPath, rawPng, shot.width, shot.height);
            optimizePngLossless(rawPng, finalPng);
            console.log(`Captured ${shot.outFile} (${shot.width}x${shot.height}, ${(fs.statSync(finalPng).size / 1024).toFixed(1)} KB)`);
        }

        // Capture native 1:1 1120x780 frames (zero blurry downscaling) for a razor-sharp Light-first demo GIF:
        // ~86% Light theme (Overview, Timeline/Examples, Filtered Parameter Breakdown, Failures) + brief Dark showcase.
        const gifWidth = 1120;
        const gifHeight = 780;

        const { html: filteredHtml } = buildCandidateShowcaseHtml({
            mods,
            store,
            tab: 'timeline',
            theme: 'light',
            selectedScenarioId: outlineScenarioId,
            uiOverrides: { outlineSearch: 'gold' }
        });
        const filteredHtmlPath = path.join(tempDir, 'gif-timeline-filtered.html');
        fs.writeFileSync(filteredHtmlPath, filteredHtml, 'utf8');
        htmlPathByName['timeline-filtered'] = filteredHtmlPath;

        const gifPlan = [
            { key: 'overview-light', delayCs: 240 },
            { key: 'timeline-examples', delayCs: 260 },
            { key: 'timeline-filtered', delayCs: 220 },
            { key: 'failures', delayCs: 240 },
            { key: 'overview-dark', delayCs: 150 }
        ];

        const orderedGifFrames = [];
        for (const step of gifPlan) {
            const framePng = path.join(tempDir, `gif-${step.key}.png`);
            capturePngWithChromium(chromePath, htmlPathByName[step.key], framePng, gifWidth, gifHeight);
            const decoded = decodePngToRgb(fs.readFileSync(framePng));
            orderedGifFrames.push({ ...decoded, delayCs: step.delayCs });
        }

        const demoGifPath = path.join(assetsDir, 'execution-inspector-demo.gif');
        buildOptimizedDemoGif(orderedGifFrames, demoGifPath);
        console.log(`Generated execution-inspector-demo.gif (${gifWidth}x${gifHeight}, ${(fs.statSync(demoGifPath).size / 1024).toFixed(1)} KB)`);

        captureDashboardGif(chromePath, mods, tempDir, assetsDir);

        // Capture authentic pytest-bdd Overview screenshots (Light & Dark themes) from compiled candidate
        const pytestBundle = buildSyntheticPytestBddShowcaseStore(mods);
        try {
            for (const theme of ['light', 'dark']) {
                const outFile = `execution-inspector-pytest-bdd-${theme}.png`;
                const { html } = buildCandidateShowcaseHtml({
                    mods,
                    store: pytestBundle.store,
                    tab: 'overview',
                    theme,
                    selectedScenarioId: pytestBundle.outlineScenarioId
                });
                const htmlPath = path.join(tempDir, `pytest-bdd-${theme}.html`);
                const rawPng = path.join(tempDir, `pytest-bdd-${theme}-raw.png`);
                const finalPng = path.join(assetsDir, outFile);
                fs.writeFileSync(htmlPath, html, 'utf8');
                capturePngWithChromium(chromePath, htmlPath, rawPng, 1200, 820);
                optimizePngLossless(rawPng, finalPng);
                console.log(`Captured ${outFile} (1200x820, ${(fs.statSync(finalPng).size / 1024).toFixed(1)} KB)`);
            }
        } finally {
            pytestBundle.store.dispose();
        }
    } finally {
        store.dispose();
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
}

if (require.main === module) {
    main();
}

module.exports = {
    loadCandidateModules,
    buildSyntheticShowcaseStore,
    buildSyntheticPytestBddShowcaseStore,
    buildCandidateShowcaseHtml,
    buildSyntheticDashboardShowcaseHtml,
    findPlaywrightBinary,
    capturePngWithChromium,
    decodePngToRgb,
    buildOptimizedDemoGif
};
