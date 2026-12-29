#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const cp = require('child_process');

const VALID_SEVERITIES = new Set(['info', 'low', 'moderate', 'high', 'critical']);
const SEVERITY_RANK = { info: 0, low: 1, moderate: 2, high: 3, critical: 4 };
const DEFAULT_ALLOWED_RUNTIME_LICENSES = ['MIT', 'ISC', 'BSD-2-Clause', 'BSD-3-Clause', 'Apache-2.0', '0BSD'];

/**
 * Verifies that every direct and transitive runtime package in `graph.runtimePackages`
 * declares a license permitted by `policy.allowedRuntimeLicenses`.
 */
function verifyRuntimeLicenses(packageLock, graph, policy) {
    const allowedList = Array.isArray(policy && policy.allowedRuntimeLicenses) && policy.allowedRuntimeLicenses.length > 0
        ? policy.allowedRuntimeLicenses
        : DEFAULT_ALLOWED_RUNTIME_LICENSES;
    const allowedSet = new Set(allowedList.map(l => String(l).trim()));
    const packages = (packageLock && packageLock.packages) || {};
    const issues = [];

    for (const [pkgName, record] of graph.runtimePackages.entries()) {
        const lockKeys = Array.isArray(record.lockKeys) ? record.lockKeys : [];
        if (lockKeys.length === 0) {
            issues.push({
                package: pkgName,
                license: 'UNKNOWN',
                issue: `Runtime package "${pkgName}" is missing from package-lock.json packages map.`
            });
            continue;
        }
        for (const lk of lockKeys) {
            const entry = packages[lk];
            const rawLicense = entry && typeof entry.license === 'string' ? entry.license.trim() : '';
            const license = rawLicense || 'UNKNOWN';
            if (!allowedSet.has(license)) {
                issues.push({
                    package: pkgName,
                    version: entry && entry.version ? entry.version : null,
                    license,
                    issue: `Runtime package "${pkgName}" declares disallowed or unknown license "${license}".`
                });
            }
        }
    }

    return issues;
}

/**
 * Extracts package name from a lockfile v2/v3 `packages` entry key
 * (for example `node_modules/@cucumber/gherkin` or `node_modules/a/node_modules/b`).
 */
function extractPackageNameFromLockKey(lockKey) {
    if (!lockKey || typeof lockKey !== 'string') {
        return null;
    }
    const marker = 'node_modules/';
    const idx = lockKey.lastIndexOf(marker);
    if (idx === -1) {
        return null;
    }
    const name = lockKey.slice(idx + marker.length);
    return name.length > 0 ? name : null;
}

/**
 * Resolves a dependency `depName` from `parentKey` following Node resolution rules
 * inside `packageLock.packages`.
 */
function resolveLockPackageKey(packages, parentKey, depName) {
    if (!packages || typeof packages !== 'object' || !depName) {
        return null;
    }
    let current = parentKey || '';
    while (true) {
        const candidate = current ? `${current}/node_modules/${depName}` : `node_modules/${depName}`;
        if (Object.prototype.hasOwnProperty.call(packages, candidate)) {
            return candidate;
        }
        if (!current) {
            return null;
        }
        const lastIdx = current.lastIndexOf('/node_modules/');
        if (lastIdx === -1) {
            current = '';
        } else {
            current = current.slice(0, lastIdx);
        }
    }
}

/**
 * Traverses `packageJson.dependencies` across `packageLock.packages` to build
 * the exact runtime (production) dependency graph vs dev-only packages.
 */
function buildRuntimeDependencyGraph(packageJson, packageLock, vendoredPackageNames = []) {
    if (!packageJson || typeof packageJson !== 'object') {
        throw new Error('Invalid package.json object.');
    }
    if (!packageLock || typeof packageLock !== 'object' || !packageLock.packages || typeof packageLock.packages !== 'object') {
        throw new Error('Invalid package-lock.json: missing lockfile v2/v3 "packages" map.');
    }

    const packages = packageLock.packages;
    const directDeps = Object.keys(packageJson.dependencies || {});
    const extraVendoredRoots = Array.isArray(vendoredPackageNames)
        ? vendoredPackageNames.filter(
              name =>
                  typeof name === 'string' &&
                  name.trim().length > 0 &&
                  !directDeps.includes(name) &&
                  resolveLockPackageKey(packages, '', name) !== null
          )
        : [];
    const runtimeRootDeps = [...directDeps, ...extraVendoredRoots];
    const runtimePackages = new Map();
    const visitedKeys = new Set();

    const queue = [];
    for (const dep of runtimeRootDeps) {
        const key = resolveLockPackageKey(packages, '', dep);
        if (key) {
            queue.push({ key, chain: [dep] });
        } else {
            runtimePackages.set(dep, { versions: [], chains: [[dep]], lockKeys: [] });
        }
    }

    while (queue.length > 0) {
        const { key, chain } = queue.shift();
        const entry = packages[key];
        const pkgName = extractPackageNameFromLockKey(key);
        if (!pkgName || !entry) {
            continue;
        }

        let record = runtimePackages.get(pkgName);
        if (!record) {
            record = { versions: [], chains: [], lockKeys: [] };
            runtimePackages.set(pkgName, record);
        }
        if (typeof entry.version === 'string' && !record.versions.includes(entry.version)) {
            record.versions.push(entry.version);
        }
        if (!record.lockKeys.includes(key)) {
            record.lockKeys.push(key);
        }
        const chainStr = chain.join(' -> ');
        if (!record.chains.some(c => c.join(' -> ') === chainStr) && record.chains.length < 5) {
            record.chains.push(chain);
        }

        if (visitedKeys.has(key)) {
            continue;
        }
        visitedKeys.add(key);

        const nextDeps = {
            ...(entry.dependencies || {}),
            ...(entry.optionalDependencies || {})
        };
        for (const childDep of Object.keys(nextDeps)) {
            const childKey = resolveLockPackageKey(packages, key, childDep);
            if (childKey) {
                queue.push({ key: childKey, chain: [...chain, childDep] });
            }
        }
    }

    const devOnlyPackages = new Map();
    for (const [lockKey, entry] of Object.entries(packages)) {
        if (!lockKey || !entry || typeof entry !== 'object') {
            continue;
        }
        const pkgName = extractPackageNameFromLockKey(lockKey);
        if (!pkgName || runtimePackages.has(pkgName)) {
            continue;
        }
        let devRecord = devOnlyPackages.get(pkgName);
        if (!devRecord) {
            devRecord = { versions: [], lockKeys: [] };
            devOnlyPackages.set(pkgName, devRecord);
        }
        if (typeof entry.version === 'string' && !devRecord.versions.includes(entry.version)) {
            devRecord.versions.push(entry.version);
        }
        devRecord.lockKeys.push(lockKey);
    }

    return {
        directRuntimeDependencies: directDeps,
        runtimePackages,
        devOnlyPackages
    };
}

/**
 * Validates the dependency audit policy file and reports malformed or expired exceptions.
 */
function validatePolicy(policy, now = new Date()) {
    const errors = [];
    const expiredExceptions = [];
    const activeExceptions = [];

    if (!policy || typeof policy !== 'object') {
        return {
            valid: false,
            errors: ['Policy must be a JSON object.'],
            activeExceptions,
            expiredExceptions
        };
    }

    const runtimeSevs = Array.isArray(policy.failOnRuntimeSeverities) ? policy.failOnRuntimeSeverities : ['critical', 'high'];
    const devSevs = Array.isArray(policy.failOnDevSeverities) ? policy.failOnDevSeverities : ['critical', 'high'];
    for (const sev of [...runtimeSevs, ...devSevs]) {
        if (!VALID_SEVERITIES.has(sev)) {
            errors.push(`Invalid severity in policy: "${sev}".`);
        }
    }

    const exceptions = Array.isArray(policy.exceptions) ? policy.exceptions : [];
    const nowMs = now instanceof Date ? now.getTime() : Date.parse(String(now));

    for (let i = 0; i < exceptions.length; i++) {
        const ex = exceptions[i];
        if (!ex || typeof ex !== 'object') {
            errors.push(`Policy exception at index ${i} must be an object.`);
            continue;
        }
        if (typeof ex.package !== 'string' || !ex.package.trim()) {
            errors.push(`Policy exception at index ${i} is missing a valid "package".`);
            continue;
        }
        if (typeof ex.advisoryId !== 'string' || !/^(?:GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}|CVE-\d{4}-\d{4,}|\d+)$/i.test(ex.advisoryId.trim())) {
            errors.push(`Policy exception for "${ex.package}" must specify a valid "advisoryId" (e.g. GHSA-xxxx-xxxx-xxxx, CVE-YYYY-NNNN, or numeric ID).`);
            continue;
        }
        if (ex.scope !== 'runtime' && ex.scope !== 'dev') {
            errors.push(`Policy exception for "${ex.package}" must specify explicit scope "runtime" or "dev" (got "${ex.scope}").`);
            continue;
        }
        if (typeof ex.reason !== 'string' || !ex.reason.trim() || typeof ex.mitigation !== 'string' || !ex.mitigation.trim()) {
            errors.push(`Policy exception for "${ex.package}" must document both "reason" and "mitigation".`);
            continue;
        }
        if (typeof ex.expiresOn !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(ex.expiresOn)) {
            errors.push(`Policy exception for "${ex.package}" must define "expiresOn" in YYYY-MM-DD format.`);
            continue;
        }
        const expMs = Date.parse(`${ex.expiresOn}T23:59:59.999Z`);
        if (!Number.isFinite(expMs)) {
            errors.push(`Policy exception for "${ex.package}" has unparseable expiresOn "${ex.expiresOn}".`);
            continue;
        }
        if (expMs < nowMs) {
            expiredExceptions.push(ex);
        } else {
            activeExceptions.push(ex);
        }
    }

    return {
        valid: errors.length === 0,
        errors,
        activeExceptions,
        expiredExceptions,
        failOnRuntimeSeverities: new Set(runtimeSevs),
        failOnDevSeverities: new Set(devSevs)
    };
}

/**
 * Parses `npm audit --json` output strictly and distinguishes real audit reports
 * from network, registry, or scanner availability errors.
 */
function parseNpmAuditOutput(stdout, stderr = '', spawnError = null) {
    if (spawnError) {
        return {
            available: false,
            code: spawnError.code || 'SPAWN_ERROR',
            reason: `Failed to invoke npm audit scanner: ${spawnError.message || String(spawnError)}`
        };
    }

    const rawOut = String(stdout || '').trim();
    const rawErr = String(stderr || '').trim();
    const combinedErr = `${rawErr}\n${rawOut}`;

    if (!rawOut) {
        return {
            available: false,
            code: 'EMPTY_OUTPUT',
            reason: rawErr || 'npm audit produced no JSON output.'
        };
    }

    let parsed;
    try {
        parsed = JSON.parse(rawOut);
    } catch (err) {
        return {
            available: false,
            code: 'INVALID_JSON',
            reason: `npm audit returned invalid JSON (${err.message}).`
        };
    }

    if (
        !parsed ||
        typeof parsed !== 'object' ||
        parsed.error ||
        typeof parsed.message === 'string' ||
        !parsed.vulnerabilities ||
        typeof parsed.vulnerabilities !== 'object'
    ) {
        const msg =
            (parsed && parsed.error && (parsed.error.summary || parsed.error.detail || parsed.error.code)) ||
            (parsed && parsed.message) ||
            rawErr ||
            'npm audit endpoint returned an error or incomplete report.';
        const netCodeMatch = combinedErr.match(/\b(ENOTFOUND|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ECONNRESET|E503|E502|E403)\b/i);
        return {
            available: false,
            code: netCodeMatch ? netCodeMatch[1].toUpperCase() : 'SCANNER_ERROR',
            reason: String(msg)
        };
    }

    return {
        available: true,
        report: parsed
    };
}

/**
 * Computes SHA-256 hex digest of a text asset with normalized LF line endings so
 * Git `core.autocrlf` on Windows never causes spurious parity mismatches.
 */
function sha256File(filePath) {
    const hash = crypto.createHash('sha256');
    const normalized = fs.readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
    hash.update(normalized, 'utf8');
    return hash.digest('hex');
}

/**
 * Verifies vendored assets declared in policy match the locked package version
 * and (when node_modules is installed) match the exact SHA-256 of the upstream file.
 */
function verifyVendoredAssets(rootDir, packageLock, policy) {
    const assets = Array.isArray(policy && policy.vendoredAssets) ? policy.vendoredAssets : [];
    const results = [];
    const packages = (packageLock && packageLock.packages) || {};

    for (const asset of assets) {
        const relPath = asset.path;
        const absPath = path.resolve(rootDir, relPath);
        const lockEntry = packages[`node_modules/${asset.packageName}`];
        const expectedVersion = lockEntry && typeof lockEntry.version === 'string' ? lockEntry.version : null;

        if (!fs.existsSync(absPath)) {
            results.push({
                path: relPath,
                packageName: asset.packageName,
                ok: false,
                expectedVersion,
                actualVersion: null,
                issue: `Vendored asset is missing on disk: ${relPath}`
            });
            continue;
        }

        const contentHead = fs.readFileSync(absPath, 'utf8').slice(0, 512);
        let actualVersion = null;
        if (asset.versionHeaderPattern) {
            const m = contentHead.match(new RegExp(asset.versionHeaderPattern));
            actualVersion = m ? m[1] : null;
            if (!actualVersion) {
                results.push({
                    path: relPath,
                    packageName: asset.packageName,
                    ok: false,
                    expectedVersion,
                    actualVersion: null,
                    issue: `Vendored asset ${relPath} is missing expected version header matching /${asset.versionHeaderPattern}/.`
                });
                continue;
            }
        }

        if (expectedVersion && actualVersion && expectedVersion !== actualVersion) {
            results.push({
                path: relPath,
                packageName: asset.packageName,
                ok: false,
                expectedVersion,
                actualVersion,
                issue: `Vendored asset ${relPath} is v${actualVersion}, but package-lock.json pins ${asset.packageName}@${expectedVersion}.`
            });
            continue;
        }

        if (asset.sourceInNodeModules) {
            const upstreamPath = path.resolve(rootDir, asset.sourceInNodeModules);
            const nodeModulesRoot = path.resolve(rootDir, 'node_modules');
            if (fs.existsSync(upstreamPath)) {
                const vendoredHash = sha256File(absPath);
                const upstreamHash = sha256File(upstreamPath);
                if (vendoredHash !== upstreamHash) {
                    results.push({
                        path: relPath,
                        packageName: asset.packageName,
                        ok: false,
                        expectedVersion,
                        actualVersion,
                        issue: `Vendored asset ${relPath} SHA-256 differs from ${asset.sourceInNodeModules}.`
                    });
                    continue;
                }
            } else if (fs.existsSync(nodeModulesRoot)) {
                results.push({
                    path: relPath,
                    packageName: asset.packageName,
                    ok: false,
                    expectedVersion,
                    actualVersion,
                    issue: `Configured upstream source for vendored asset ${relPath} is missing at ${asset.sourceInNodeModules}.`
                });
                continue;
            }
        }

        results.push({
            path: relPath,
            packageName: asset.packageName,
            ok: true,
            expectedVersion,
            actualVersion,
            issue: null
        });
    }

    return results;
}

function extractAdvisoryIds(vulnEntry) {
    const ids = new Set();
    const viaList = Array.isArray(vulnEntry.via) ? vulnEntry.via : [];
    for (const via of viaList) {
        if (via && typeof via === 'object') {
            if (typeof via.url === 'string') {
                const ghsa = via.url.match(/GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/i);
                if (ghsa) {
                    ids.add(ghsa[0].toUpperCase());
                }
            }
            if (via.source !== undefined && via.source !== null) {
                ids.add(String(via.source));
            }
        }
    }
    return Array.from(ids);
}

function extractAdvisoryTitles(vulnEntry) {
    const titles = [];
    const viaList = Array.isArray(vulnEntry.via) ? vulnEntry.via : [];
    for (const via of viaList) {
        if (via && typeof via === 'object' && typeof via.title === 'string') {
            titles.push(via.title);
        }
    }
    return titles;
}

function findMatchingException(finding, activeExceptions) {
    for (const ex of activeExceptions) {
        if (ex.package !== finding.package) {
            continue;
        }
        const exScope = ex.scope || 'any';
        if (exScope !== 'any' && exScope !== finding.scope) {
            continue;
        }
        if (ex.advisoryId) {
            const targetId = String(ex.advisoryId).toUpperCase();
            if (!finding.advisoryIds.includes(targetId)) {
                continue;
            }
        }
        return ex;
    }
    return null;
}

/**
 * Evaluates a parsed npm audit report against the runtime dependency graph,
 * vendored asset checks, and documented exception policy.
 */
function evaluateDependencyAudit(params) {
    const {
        packageJson,
        packageLock,
        auditResult,
        policy,
        vendoredAssetChecks = [],
        offlineMode = false,
        now = new Date()
    } = params;

    const vendoredPackageNames = Array.isArray(policy && policy.vendoredAssets)
        ? policy.vendoredAssets.map(a => a && a.packageName).filter(Boolean)
        : [];
    const graph = buildRuntimeDependencyGraph(packageJson, packageLock, vendoredPackageNames);
    const policyCheck = validatePolicy(policy, now);
    const vendoredAssetIssues = vendoredAssetChecks.filter(c => !c.ok);
    const runtimeLicenseIssues = verifyRuntimeLicenses(packageLock, graph, policy);

    if (!policyCheck.valid) {
        return {
            status: 'fail',
            scannerAvailable: Boolean(auditResult && auditResult.available),
            scannerSkipped: offlineMode,
            runtimePackageCount: graph.runtimePackages.size,
            devOnlyPackageCount: graph.devOnlyPackages.size,
            findings: [],
            blockingFindings: [],
            mitigatedFindings: [],
            policyErrors: policyCheck.errors,
            expiredExceptions: policyCheck.expiredExceptions,
            vendoredAssetIssues,
            runtimeLicenseIssues,
            scannerError: null
        };
    }

    if (!offlineMode && (!auditResult || !auditResult.available)) {
        return {
            status: 'scanner_unavailable',
            scannerAvailable: false,
            scannerSkipped: false,
            runtimePackageCount: graph.runtimePackages.size,
            devOnlyPackageCount: graph.devOnlyPackages.size,
            findings: [],
            blockingFindings: [],
            mitigatedFindings: [],
            policyErrors: [],
            expiredExceptions: policyCheck.expiredExceptions,
            vendoredAssetIssues,
            runtimeLicenseIssues,
            scannerError: auditResult || { available: false, code: 'UNAVAILABLE', reason: 'Scanner not invoked.' }
        };
    }

    const findings = [];
    const blockingFindings = [];
    const mitigatedFindings = [];

    const vulns = (auditResult && auditResult.available && auditResult.report && auditResult.report.vulnerabilities) || {};
    for (const [pkgName, entry] of Object.entries(vulns)) {
        if (!entry || typeof entry !== 'object') {
            continue;
        }
        const severity = VALID_SEVERITIES.has(entry.severity) ? entry.severity : 'moderate';
        const runtimeRecord = graph.runtimePackages.get(pkgName);
        const isRuntime = Boolean(runtimeRecord);
        const scope = isRuntime ? 'runtime' : 'dev';
        const advisoryIds = extractAdvisoryIds(entry);
        const titles = extractAdvisoryTitles(entry);

        const finding = {
            package: pkgName,
            severity,
            severityRank: SEVERITY_RANK[severity] ?? 2,
            scope,
            packagedInRuntime: isRuntime,
            isDirect: Boolean(entry.isDirect),
            range: typeof entry.range === 'string' ? entry.range : '',
            fixAvailable: entry.fixAvailable ?? false,
            dependencyChains: isRuntime ? runtimeRecord.chains : [],
            advisoryIds,
            titles,
            mitigated: false,
            exception: null
        };

        const matchedException = findMatchingException(finding, policyCheck.activeExceptions);
        if (matchedException) {
            finding.mitigated = true;
            finding.exception = matchedException;
            mitigatedFindings.push(finding);
        } else {
            const failSet = isRuntime ? policyCheck.failOnRuntimeSeverities : policyCheck.failOnDevSeverities;
            if (failSet.has(severity)) {
                blockingFindings.push(finding);
            }
        }
        findings.push(finding);
    }

    findings.sort((a, b) => {
        if (a.packagedInRuntime !== b.packagedInRuntime) {
            return a.packagedInRuntime ? -1 : 1;
        }
        if (b.severityRank !== a.severityRank) {
            return b.severityRank - a.severityRank;
        }
        return a.package.localeCompare(b.package);
    });

    const hasFailure =
        blockingFindings.length > 0 ||
        policyCheck.expiredExceptions.length > 0 ||
        vendoredAssetIssues.length > 0 ||
        runtimeLicenseIssues.length > 0;

    return {
        status: hasFailure ? 'fail' : 'pass',
        scannerAvailable: Boolean(auditResult && auditResult.available),
        scannerSkipped: offlineMode,
        runtimePackageCount: graph.runtimePackages.size,
        devOnlyPackageCount: graph.devOnlyPackages.size,
        findings,
        blockingFindings,
        mitigatedFindings,
        policyErrors: [],
        expiredExceptions: policyCheck.expiredExceptions,
        vendoredAssetIssues,
        runtimeLicenseIssues,
        scannerError: null
    };
}

/**
 * Invokes `npm audit --json` directly via Node + npm-cli.js (no shell execution)
 * so spaces and cross-platform Windows invocation never require `shell: true`.
 */
function runNpmAuditScanner(rootDir, spawnSyncFn = cp.spawnSync) {
    const npmExecPath = process.env.npm_execpath;
    const candidateCli = npmExecPath && fs.existsSync(npmExecPath)
        ? npmExecPath
        : path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');

    let executable = process.execPath;
    let args = [candidateCli, 'audit', '--json'];
    if (!fs.existsSync(candidateCli)) {
        executable = 'npm';
        args = ['audit', '--json'];
    }

    const res = spawnSyncFn(executable, args, {
        cwd: rootDir,
        encoding: 'utf8',
        shell: false,
        timeout: 45_000,
        maxBuffer: 10 * 1024 * 1024
    });

    return parseNpmAuditOutput(res.stdout, res.stderr, res.error || null);
}

function runDependencyAuditCli(options = {}) {
    const rootDir = options.rootDir || path.resolve(__dirname, '..');
    const offlineMode = Boolean(options.offlineMode);
    const allowUnavailableScanner = Boolean(options.allowUnavailableScanner);
    const policyPath = options.policyPath || path.join(rootDir, 'security', 'dependency-audit-policy.json');

    const packageJson = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));
    const packageLock = JSON.parse(fs.readFileSync(path.join(rootDir, 'package-lock.json'), 'utf8'));
    const policy = fs.existsSync(policyPath)
        ? JSON.parse(fs.readFileSync(policyPath, 'utf8'))
        : { failOnRuntimeSeverities: ['critical', 'high'], failOnDevSeverities: ['critical', 'high'], vendoredAssets: [], exceptions: [] };

    const vendoredAssetChecks = verifyVendoredAssets(rootDir, packageLock, policy);
    const auditResult = offlineMode
        ? { available: false, code: 'OFFLINE_MODE', reason: 'Scanner skipped by --offline flag.' }
        : (typeof options.runScanner === 'function' ? options.runScanner(rootDir) : runNpmAuditScanner(rootDir));

    const evaluation = evaluateDependencyAudit({
        packageJson,
        packageLock,
        auditResult,
        policy,
        vendoredAssetChecks,
        offlineMode,
        now: options.now || new Date()
    });

    let exitCode = 0;
    if (evaluation.status === 'fail') {
        exitCode = 1;
    } else if (evaluation.status === 'scanner_unavailable') {
        exitCode = allowUnavailableScanner ? 0 : 2;
    }

    return { evaluation, exitCode };
}

if (require.main === module) {
    const cliArgs = process.argv.slice(2);
    const offlineMode = cliArgs.includes('--offline');
    const allowUnavailableScanner = cliArgs.includes('--allow-unavailable-scanner');
    const jsonOutput = cliArgs.includes('--json');

    try {
        const { evaluation, exitCode } = runDependencyAuditCli({
            offlineMode,
            allowUnavailableScanner
        });

        if (jsonOutput) {
            console.log(JSON.stringify(evaluation, null, 2));
            process.exit(exitCode);
        }

        console.log(`Dependency Audit Status: ${evaluation.status.toUpperCase()}`);
        console.log(`Runtime packages: ${evaluation.runtimePackageCount} | Dev-only packages: ${evaluation.devOnlyPackageCount}`);
        if (evaluation.scannerSkipped) {
            console.log('Notice: Online advisory scanner skipped (--offline). Lockfile graph, policy, and vendored assets were verified.');
        }
        if (evaluation.scannerError) {
            console.error(`Scanner unavailable (${evaluation.scannerError.code}): ${evaluation.scannerError.reason}`);
        }
        if (evaluation.policyErrors.length > 0) {
            console.error('Policy validation errors:');
            for (const err of evaluation.policyErrors) {
                console.error(`  - ${err}`);
            }
        }
        if (evaluation.expiredExceptions.length > 0) {
            console.error('Expired policy exceptions:');
            for (const ex of evaluation.expiredExceptions) {
                console.error(`  - ${ex.package} (expired ${ex.expiresOn})`);
            }
        }
        if (evaluation.vendoredAssetIssues.length > 0) {
            console.error('Vendored asset verification failures:');
            for (const item of evaluation.vendoredAssetIssues) {
                console.error(`  - ${item.issue}`);
            }
        }
        if (evaluation.runtimeLicenseIssues && evaluation.runtimeLicenseIssues.length > 0) {
            console.error('Runtime license policy violations:');
            for (const item of evaluation.runtimeLicenseIssues) {
                console.error(`  - ${item.issue}`);
            }
        }
        if (evaluation.findings.length > 0) {
            console.log(`Advisories evaluated: ${evaluation.findings.length} (${evaluation.blockingFindings.length} blocking, ${evaluation.mitigatedFindings.length} mitigated)`);
            for (const f of evaluation.findings) {
                const chainText = f.dependencyChains.length > 0 ? ` [${f.dependencyChains[0].join(' -> ')}]` : '';
                const state = f.mitigated ? 'MITIGATED' : (evaluation.blockingFindings.includes(f) ? 'BLOCKING' : 'ADVISORY');
                console.log(`  - [${state}] ${f.package} (${f.severity}, ${f.scope})${chainText}`);
            }
        } else if (evaluation.status === 'pass' && !evaluation.scannerSkipped) {
            console.log('No unresolved dependency vulnerabilities found.');
        }
        process.exit(exitCode);
    } catch (err) {
        console.error(`[Error] Dependency audit failed: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    }
}

module.exports = {
    extractPackageNameFromLockKey,
    resolveLockPackageKey,
    buildRuntimeDependencyGraph,
    validatePolicy,
    parseNpmAuditOutput,
    verifyVendoredAssets,
    verifyRuntimeLicenses,
    evaluateDependencyAudit,
    runNpmAuditScanner,
    runDependencyAuditCli
};
