#!/usr/bin/env node
'use strict';

/**
 * Fetches cumulative download counts from both the VS Code Marketplace
 * (`install + updateCount`, matching standard Marketplace download badges)
 * and the Open VSX Registry (`downloadCount`), sums them, and writes a
 * Shields.io endpoint JSON file (`downloads.json`).
 *
 * Fails loudly if either registry is unreachable or returns an unexpected
 * payload so an outage never silently overwrites a valid badge count with 0.
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_EXTENSION_ID = 'carloscamara.vscode-gherkin-powertools';
const DEFAULT_OPENVSX_NAMESPACE = 'carloscamara';
const DEFAULT_OPENVSX_NAME = 'vscode-gherkin-powertools';
const DEFAULT_TIMEOUT_MS = 15000;

const VSCODE_MARKETPLACE_QUERY_URL =
    'https://marketplace.visualstudio.com/_apis/public/gallery/extensionquery';
const VSCODE_MARKETPLACE_ACCEPT_HEADER =
    'application/json;api-version=3.0-preview.1';

/**
 * Formats a non-negative integer download count into compact badge text
 * (e.g. 213 -> "213", 1000 -> "1k", 1250 -> "1.3k", 12400 -> "12.4k", 1250000 -> "1.3M").
 */
function formatCompactCount(count) {
    if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) {
        throw new Error(`Invalid download count: ${String(count)}`);
    }
    const rounded = Math.floor(count);
    if (rounded < 1000) {
        return String(rounded);
    }
    if (rounded < 1_000_000) {
        const value = (rounded / 1000).toFixed(1).replace(/\.0$/, '');
        return `${value}k`;
    }
    const value = (rounded / 1_000_000).toFixed(1).replace(/\.0$/, '');
    return `${value}M`;
}

/**
 * Extracts VS Code Marketplace total downloads (`install + updateCount`)
 * from a gallery `extensionquery` JSON payload.
 */
function extractVsCodeMarketplaceDownloads(payload) {
    const ext = payload &&
        Array.isArray(payload.results) &&
        payload.results[0] &&
        Array.isArray(payload.results[0].extensions)
        ? payload.results[0].extensions[0]
        : null;

    if (!ext || !Array.isArray(ext.statistics)) {
        throw new Error('VS Code Marketplace response is missing extension statistics.');
    }

    const statMap = new Map();
    for (const entry of ext.statistics) {
        if (entry && typeof entry.statisticName === 'string' && typeof entry.value === 'number' && Number.isFinite(entry.value)) {
            statMap.set(entry.statisticName, entry.value);
        }
    }

    if (!statMap.has('install')) {
        throw new Error('VS Code Marketplace statistics missing required "install" metric.');
    }

    const installs = statMap.get('install');
    const updates = statMap.get('updateCount') || 0;
    if (installs < 0 || updates < 0) {
        throw new Error(`Invalid negative VS Code Marketplace statistics (install=${installs}, updateCount=${updates}).`);
    }

    return Math.floor(installs + updates);
}

/**
 * Extracts Open VSX cumulative `downloadCount` from the extension API payload.
 */
function extractOpenVsxDownloads(payload) {
    if (!payload || typeof payload !== 'object' || typeof payload.downloadCount !== 'number' || !Number.isFinite(payload.downloadCount) || payload.downloadCount < 0) {
        throw new Error('Open VSX response is missing a valid non-negative numeric "downloadCount".');
    }
    return Math.floor(payload.downloadCount);
}

/**
 * Builds a Shields.io endpoint JSON payload from combined registry counts.
 * See https://shields.io/badges/endpoint-badge
 */
function buildShieldsBadgePayload({
    vsCodeDownloads,
    openVsxDownloads,
    label = 'total downloads',
    color = '007ACC',
    cacheSeconds = 3600
}) {
    if (
        typeof vsCodeDownloads !== 'number' || !Number.isFinite(vsCodeDownloads) || vsCodeDownloads < 0 ||
        typeof openVsxDownloads !== 'number' || !Number.isFinite(openVsxDownloads) || openVsxDownloads < 0
    ) {
        throw new Error('Both vsCodeDownloads and openVsxDownloads must be finite non-negative numbers.');
    }

    const totalDownloads = Math.floor(vsCodeDownloads) + Math.floor(openVsxDownloads);
    return {
        schemaVersion: 1,
        label,
        message: formatCompactCount(totalDownloads),
        color,
        cacheSeconds
    };
}

async function fetchJsonWithTimeout(url, init, fetchImpl, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        const response = await fetchImpl(url, { ...init, signal: controller.signal });
        if (!response.ok) {
            throw new Error(`HTTP ${response.status} ${response.statusText || ''} from ${url}`.trim());
        }
        return await response.json();
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Queries both VS Code Marketplace and Open VSX Registry and returns individual
 * plus combined download counts along with the Shields.io endpoint payload.
 */
async function fetchCombinedDownloadStats(options = {}) {
    const extensionId = options.extensionId || DEFAULT_EXTENSION_ID;
    const openVsxNamespace = options.openVsxNamespace || DEFAULT_OPENVSX_NAMESPACE;
    const openVsxName = options.openVsxName || DEFAULT_OPENVSX_NAME;
    const timeoutMs = typeof options.timeoutMs === 'number' ? options.timeoutMs : DEFAULT_TIMEOUT_MS;
    const fetchImpl = options.fetchImpl || globalThis.fetch;

    if (typeof fetchImpl !== 'function') {
        throw new Error('Global fetch() is unavailable; Node.js >= 18 is required.');
    }

    const marketplaceBody = JSON.stringify({
        filters: [{ criteria: [{ filterType: 7, value: extensionId }] }],
        flags: 256
    });

    const openVsxUrl = `https://open-vsx.org/api/${encodeURIComponent(openVsxNamespace)}/${encodeURIComponent(openVsxName)}`;

    const [marketplacePayload, openVsxPayload] = await Promise.all([
        fetchJsonWithTimeout(
            VSCODE_MARKETPLACE_QUERY_URL,
            {
                method: 'POST',
                headers: {
                    'Content-Type': 'application/json',
                    Accept: VSCODE_MARKETPLACE_ACCEPT_HEADER
                },
                body: marketplaceBody
            },
            fetchImpl,
            timeoutMs
        ),
        fetchJsonWithTimeout(
            openVsxUrl,
            {
                method: 'GET',
                headers: { Accept: 'application/json' }
            },
            fetchImpl,
            timeoutMs
        )
    ]);

    const vsCodeDownloads = extractVsCodeMarketplaceDownloads(marketplacePayload);
    const openVsxDownloads = extractOpenVsxDownloads(openVsxPayload);
    const totalDownloads = vsCodeDownloads + openVsxDownloads;
    const badge = buildShieldsBadgePayload({
        vsCodeDownloads,
        openVsxDownloads,
        label: options.label,
        color: options.color,
        cacheSeconds: options.cacheSeconds
    });

    return {
        vsCodeDownloads,
        openVsxDownloads,
        totalDownloads,
        badge
    };
}

function writeJsonAtomic(outPath, payload) {
    const resolved = path.resolve(outPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    const tmpPath = `${resolved}.${process.pid}.${Date.now()}.tmp`;
    try {
        fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
        fs.renameSync(tmpPath, resolved);
    } catch (err) {
        if (fs.existsSync(tmpPath)) {
            try {
                fs.unlinkSync(tmpPath);
            } catch {
                // Best-effort cleanup
            }
        }
        throw err;
    }
}

function parseArgs(argv) {
    const args = {
        out: null,
        extensionId: DEFAULT_EXTENSION_ID,
        openVsxNamespace: DEFAULT_OPENVSX_NAMESPACE,
        openVsxName: DEFAULT_OPENVSX_NAME
    };
    for (let i = 0; i < argv.length; i++) {
        const token = argv[i];
        if (token === '--out' && argv[i + 1]) {
            args.out = argv[++i];
        } else if (token === '--extension-id' && argv[i + 1]) {
            args.extensionId = argv[++i];
        } else if (token === '--openvsx-namespace' && argv[i + 1]) {
            args.openVsxNamespace = argv[++i];
        } else if (token === '--openvsx-name' && argv[i + 1]) {
            args.openVsxName = argv[++i];
        } else {
            throw new Error(`Unknown CLI argument: ${token}`);
        }
    }
    return args;
}

async function main() {
    const args = parseArgs(process.argv.slice(2));
    const stats = await fetchCombinedDownloadStats(args);

    if (args.out) {
        writeJsonAtomic(args.out, stats.badge);
    }

    console.log(
        `[download-badge] VS Code Marketplace: ${stats.vsCodeDownloads} + Open VSX: ${stats.openVsxDownloads} = ${stats.totalDownloads} (badge: "${stats.badge.message}")`
    );
}

if (require.main === module) {
    main().catch((err) => {
        console.error(`[download-badge] ERROR: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    });
}

module.exports = {
    DEFAULT_EXTENSION_ID,
    DEFAULT_OPENVSX_NAMESPACE,
    DEFAULT_OPENVSX_NAME,
    formatCompactCount,
    extractVsCodeMarketplaceDownloads,
    extractOpenVsxDownloads,
    buildShieldsBadgePayload,
    fetchCombinedDownloadStats,
    parseArgs
};
