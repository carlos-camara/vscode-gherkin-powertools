import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const badgeScript = require('../../../scripts/update-download-badge.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const reliabilityModule = require('../../../scripts/audit-ci-reliability.js');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const workflowPolicy = require('../../../scripts/test-workflow-policy.js');

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

suite('Combined Downloads Badge & Workflow Test Suite', () => {
    test('formatCompactCount formats counts cleanly and rejects invalid inputs', () => {
        assert.strictEqual(badgeScript.formatCompactCount(0), '0');
        assert.strictEqual(badgeScript.formatCompactCount(213), '213');
        assert.strictEqual(badgeScript.formatCompactCount(999), '999');
        assert.strictEqual(badgeScript.formatCompactCount(1000), '1k');
        assert.strictEqual(badgeScript.formatCompactCount(1250), '1.3k');
        assert.strictEqual(badgeScript.formatCompactCount(12400), '12.4k');
        assert.strictEqual(badgeScript.formatCompactCount(1_000_000), '1M');
        assert.strictEqual(badgeScript.formatCompactCount(1_250_000), '1.3M');

        assert.throws(() => badgeScript.formatCompactCount(-1), /Invalid download count/);
        assert.throws(() => badgeScript.formatCompactCount(Number.NaN), /Invalid download count/);
    });

    test('extracts VS Code Marketplace (install + updateCount) and Open VSX downloadCount strictly', () => {
        const vsCodePayload = {
            results: [{
                extensions: [{
                    statistics: [
                        { statisticName: 'install', value: 104 },
                        { statisticName: 'updateCount', value: 108 },
                        { statisticName: 'downloadCount', value: 640 }
                    ]
                }]
            }]
        };
        assert.strictEqual(badgeScript.extractVsCodeMarketplaceDownloads(vsCodePayload), 212);

        const installsOnlyPayload = {
            results: [{ extensions: [{ statistics: [{ statisticName: 'install', value: 42 }] }] }]
        };
        assert.strictEqual(badgeScript.extractVsCodeMarketplaceDownloads(installsOnlyPayload), 42);
        assert.throws(() => badgeScript.extractVsCodeMarketplaceDownloads({ results: [] }), /missing extension statistics/i);
        assert.throws(
            () => badgeScript.extractVsCodeMarketplaceDownloads({ results: [{ extensions: [{ statistics: [] }] }] }),
            /missing required "install"/i
        );

        assert.strictEqual(badgeScript.extractOpenVsxDownloads({ version: '1.8.8', downloadCount: 15 }), 15);
        assert.throws(() => badgeScript.extractOpenVsxDownloads({ version: '1.8.8' }), /downloadCount/i);
        assert.throws(() => badgeScript.extractOpenVsxDownloads({ downloadCount: -5 }), /downloadCount/i);
    });

    test('fetchCombinedDownloadStats sums both registries and fails loudly when either API errors', async () => {
        const okFetch = async (url: string) => {
            const { hostname } = new URL(url);
            if (hostname === 'marketplace.visualstudio.com') {
                return {
                    ok: true,
                    status: 200,
                    statusText: 'OK',
                    json: async () => ({
                        results: [{
                            extensions: [{
                                statistics: [
                                    { statisticName: 'install', value: 120 },
                                    { statisticName: 'updateCount', value: 130 }
                                ]
                            }]
                        }]
                    })
                };
            }
            if (hostname === 'open-vsx.org') {
                return {
                    ok: true,
                    status: 200,
                    statusText: 'OK',
                    json: async () => ({ version: '1.8.9', downloadCount: 75 })
                };
            }
            throw new Error(`Unexpected URL: ${url}`);
        };

        const stats = await badgeScript.fetchCombinedDownloadStats({ fetchImpl: okFetch });
        assert.strictEqual(stats.vsCodeDownloads, 250);
        assert.strictEqual(stats.openVsxDownloads, 75);
        assert.strictEqual(stats.totalDownloads, 325);
        assert.deepStrictEqual(stats.badge, {
            schemaVersion: 1,
            label: 'Downloads',
            message: '325',
            color: '007ACC',
            cacheSeconds: 3600
        });

        // Outage on Open VSX must throw instead of silently overwriting total with partial data
        const failingOpenVsxFetch = async (url: string) => {
            const { hostname } = new URL(url);
            if (hostname === 'open-vsx.org') {
                return { ok: false, status: 503, statusText: 'Service Unavailable', json: async () => ({}) };
            }
            return okFetch(url);
        };
        await assert.rejects(
            () => badgeScript.fetchCombinedDownloadStats({ fetchImpl: failingOpenVsxFetch }),
            /HTTP 503/
        );
    });

    test('badges.yml passes supply-chain & reliability audits and only pushes to orphan badges branch from main', () => {
        const badgesPath = path.join(REPO_ROOT, '.github', 'workflows', 'badges.yml');
        const content = fs.readFileSync(badgesPath, 'utf8');

        const reliability = reliabilityModule.auditWorkflowReliability(content, 'badges.yml');
        assert.strictEqual(reliability.passed, true, `badges.yml reliability violations: ${JSON.stringify(reliability.violations)}`);

        const policyViolations = workflowPolicy.auditWorkflowContent('.github/workflows/badges.yml', content);
        assert.deepStrictEqual(policyViolations, [], `badges.yml policy violations: ${JSON.stringify(policyViolations)}`);

        assert.ok(content.includes("if: github.ref == 'refs/heads/main'"), 'badges.yml must restrict execution to main');
        assert.ok(content.includes('HEAD:refs/heads/badges'), 'badges.yml must push exclusively to refs/heads/badges');
        assert.ok(!content.includes('refs/heads/main"'), 'badges.yml must never push to refs/heads/main');
    });
});
