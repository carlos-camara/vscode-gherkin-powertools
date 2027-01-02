#!/usr/bin/env node
/**
 * Zero-dependency Test Coverage & Test Quality Auditor.
 *
 * Inspects test suites under `src/test/**`, coverage configuration (`package.json`,
 * `scripts/filter-lcov.js`, `.github/scripts/report-coverage.sh`) to detect:
 *  - Unallowlisted skipped tests (`test.skip`, `suite.skip`, `xit`, `xdescribe`, `this.skip()`)
 *  - Vacuous assertions (`assert.ok(true)`) and zero-assertion `test(...)` blocks
 *  - Swallowed empty `catch` blocks masking failures alongside vacuous assertions
 *  - Flaky multi-second wall-clock sleeps (`setTimeout(..., >= 1500)`) and unseeded `Math.random()`
 *  - Mock-only tests with heavy stubbing and weak/vacuous assertions
 */

const fs = require('fs');
const path = require('path');

const ALLOWLISTED_SKIP_FILES = new Set([
    // Opt-in performance benchmark gated explicitly on RUN_BENCHMARKS=true
    'src/test/suite/benchmark.perf.test.ts'
]);

const ALLOWLISTED_LONG_SLEEP_FILES = new Set([
    // Reserved for explicit timeout/debounce tests when wall-clock sleeps >= 1500ms are unavoidable
]);

/**
 * Replaces single-line and block comments with spaces while keeping line breaks intact
 * so regex checks do not fire on documentation comments inside test files.
 * @param {string} source
 * @returns {string}
 */
function stripCommentsAndStringsPreserveLines(source) {
    let out = '';
    let i = 0;
    const len = source.length;
    let inSingle = false;
    let inDouble = false;
    let inTemplate = false;

    while (i < len) {
        const ch = source[i];
        const next = i + 1 < len ? source[i + 1] : '';

        if (inSingle) {
            if (ch === '\\' && i + 1 < len) {
                out += (next === '\n' || next === '\r') ? next : '  ';
                i += 2;
                continue;
            }
            if (ch === '\'') {
                inSingle = false;
                out += ch;
            } else {
                out += (ch === '\n' || ch === '\r') ? ch : ' ';
            }
            i++;
            continue;
        }
        if (inDouble) {
            if (ch === '\\' && i + 1 < len) {
                out += (next === '\n' || next === '\r') ? next : '  ';
                i += 2;
                continue;
            }
            if (ch === '"') {
                inDouble = false;
                out += ch;
            } else {
                out += (ch === '\n' || ch === '\r') ? ch : ' ';
            }
            i++;
            continue;
        }
        if (inTemplate) {
            if (ch === '\\' && i + 1 < len) {
                out += (next === '\n' || next === '\r') ? next : '  ';
                i += 2;
                continue;
            }
            if (ch === '`') {
                inTemplate = false;
                out += ch;
            } else {
                out += (ch === '\n' || ch === '\r') ? ch : ' ';
            }
            i++;
            continue;
        }

        if (ch === '/' && next === '/') {
            while (i < len && source[i] !== '\n') {
                out += source[i] === '\r' ? '\r' : ' ';
                i++;
            }
            continue;
        }
        if (ch === '/' && next === '*') {
            out += '  ';
            i += 2;
            while (i < len) {
                if (source[i] === '*' && i + 1 < len && source[i + 1] === '/') {
                    out += '  ';
                    i += 2;
                    break;
                }
                out += (source[i] === '\n' || source[i] === '\r') ? source[i] : ' ';
                i++;
            }
            continue;
        }

        if (ch === '\'') {
            inSingle = true;
        } else if (ch === '"') {
            inDouble = true;
        } else if (ch === '`') {
            inTemplate = true;
        }
        out += ch;
        i++;
    }
    return out;
}

/**
 * Audits a single TypeScript test file source for quality anti-patterns.
 * @param {string} source
 * @param {string} relPath Normalized forward-slash path relative to repo root
 * @returns {{
 *   file: string,
 *   testCount: number,
 *   assertCount: number,
 *   stubCount: number,
 *   realInteractionCount: number,
 *   allowlistedSkips: number,
 *   findings: Array<{ kind: string, severity: 'error' | 'warning', message: string, line?: number }>
 * }}
 */
function auditTestSource(source, relPath) {
    const normalizedPath = String(relPath || '').replace(/\\/g, '/');
    const findings = [];
    if (typeof source !== 'string') {
        findings.push({
            kind: 'invalid-source',
            severity: 'error',
            message: 'Test file source must be a string.'
        });
        return {
            file: normalizedPath,
            testCount: 0,
            assertCount: 0,
            stubCount: 0,
            realInteractionCount: 0,
            allowlistedSkips: 0,
            findings
        };
    }

    const stripped = stripCommentsAndStringsPreserveLines(source);
    const lines = stripped.split(/\r?\n/);

    const testCount = (stripped.match(/\b(?:test|it)\s*\(/g) || []).length;
    const assertCount = (stripped.match(/\bassert\.[A-Za-z0-9_]+\s*\(|\bexpect\s*\(/g) || []).length;
    const stubCount = (stripped.match(/\bsinon\.(?:stub|spy|mock)\s*\(/g) || []).length;
    const realInteractionCount = (stripped.match(/fs\.mkdtempSync|openTextDocument|executeCommand|spawnSync|execFileSync|vm\.runInNewContext/g) || []).length;

    let allowlistedSkips = 0;

    lines.forEach((line, idx) => {
        const lineNum = idx + 1;

        if (/\b(?:test|suite|it|describe)\.skip\b|\bx(?:it|describe)\s*\(|\bthis\.skip\s*\(/.test(line)) {
            if (ALLOWLISTED_SKIP_FILES.has(normalizedPath)) {
                allowlistedSkips++;
            } else {
                findings.push({
                    kind: 'skipped-test',
                    severity: 'error',
                    line: lineNum,
                    message: 'Unallowlisted skipped test detected.'
                });
            }
        }

        if (/\bassert\.ok\s*\(\s*true\s*(?:,|\))/.test(line)) {
            findings.push({
                kind: 'vacuous-assertion',
                severity: 'error',
                line: lineNum,
                message: 'Vacuous assertion assert.ok(true) provides no behavioral verification.'
            });
        }

        const sleepMatch = line.match(/setTimeout\s*\([^,]+,\s*(\d+)\s*\)/);
        if (sleepMatch) {
            const ms = Number(sleepMatch[1]);
            if (Number.isFinite(ms) && ms >= 1500 && !ALLOWLISTED_LONG_SLEEP_FILES.has(normalizedPath)) {
                findings.push({
                    kind: 'flaky-long-sleep',
                    severity: 'error',
                    line: lineNum,
                    message: `Hardcoded ${ms}ms wall-clock sleep risks flakiness; prefer deterministic condition polling.`
                });
            }
        }

        if (/\bMath\.random\s*\(\s*\)(?!\.toString\s*\(\s*36\s*\))/.test(line)) {
            findings.push({
                kind: 'flaky-randomness',
                severity: 'error',
                line: lineNum,
                message: 'Unseeded Math.random() in test logic can cause non-deterministic flakiness.'
            });
        }
    });

    if (testCount > 0 && assertCount === 0) {
        findings.push({
            kind: 'zero-assertion-suite',
            severity: 'error',
            message: `Suite declares ${testCount} test(s) with 0 assertions.`
        });
    }

    const hasSwallowedCatch = /catch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(stripped);
    if (hasSwallowedCatch && findings.some(f => f.kind === 'vacuous-assertion')) {
        findings.push({
            kind: 'swallowed-failure-assertion',
            severity: 'error',
            message: 'Empty catch block paired with vacuous assert.ok(true) masks runtime failures.'
        });
    }

    if (stubCount >= 6 && realInteractionCount === 0 && (assertCount < testCount || findings.some(f => f.kind === 'vacuous-assertion'))) {
        findings.push({
            kind: 'mock-only-weak-suite',
            severity: 'error',
            message: `Mock-heavy suite (${stubCount} stubs, 0 real interactions) has weak or vacuous assertions (${assertCount} assertions across ${testCount} tests).`
        });
    }

    return {
        file: normalizedPath,
        testCount,
        assertCount,
        stubCount,
        realInteractionCount,
        allowlistedSkips,
        findings
    };
}

/**
 * Recursively walks a directory collecting `.test.ts` files.
 * @param {string} dir
 * @returns {string[]}
 */
function collectTestFiles(dir) {
    if (!fs.existsSync(dir)) {
        return [];
    }
    let out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            out = out.concat(collectTestFiles(full));
        } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
            out.push(full);
        }
    }
    return out.sort();
}

/**
 * Audits all `.test.ts` files and coverage configuration in `repoRoot`.
 * Never throws on missing paths; returns structured failure diagnostics instead.
 * @param {string} repoRoot
 */
function auditRepositoryTestQuality(repoRoot) {
    const violations = [];
    const warnings = [];
    const fileReports = [];

    if (typeof repoRoot !== 'string' || !repoRoot.trim() || !fs.existsSync(repoRoot)) {
        return {
            passed: false,
            filesScanned: 0,
            totalTests: 0,
            totalAssertions: 0,
            allowlistedSkips: 0,
            violations: [{ file: String(repoRoot || ''), kind: 'missing-root', severity: 'error', message: 'Repository root does not exist.' }],
            warnings: [],
            fileReports: []
        };
    }

    // 1. Verify coverage configuration integrity
    const pkgPath = path.join(repoRoot, 'package.json');
    const filterLcovPath = path.join(repoRoot, 'scripts', 'filter-lcov.js');
    const reportCovJsPath = path.join(repoRoot, 'scripts', 'report-coverage.js');
    const reportCovPath = path.join(repoRoot, '.github', 'scripts', 'report-coverage.sh');

    if (!fs.existsSync(pkgPath)) {
        violations.push({ file: 'package.json', kind: 'missing-config', severity: 'error', message: 'package.json not found.' });
    } else {
        try {
            const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
            const c8 = pkg.c8 || {};
            const include = Array.isArray(c8.include) ? c8.include : [];
            const exclude = Array.isArray(c8.exclude) ? c8.exclude : [];
            if (!include.includes('src/**/*.ts')) {
                violations.push({ file: 'package.json', kind: 'coverage-config', severity: 'error', message: 'c8.include must cover src/**/*.ts.' });
            }
            if (!exclude.includes('src/test/**')) {
                violations.push({ file: 'package.json', kind: 'coverage-config', severity: 'error', message: 'c8.exclude must exclude src/test/**.' });
            }
        } catch (err) {
            violations.push({ file: 'package.json', kind: 'invalid-config', severity: 'error', message: `Could not parse package.json: ${err.message}` });
        }
    }

    if (!fs.existsSync(filterLcovPath)) {
        violations.push({ file: 'scripts/filter-lcov.js', kind: 'missing-config', severity: 'error', message: 'scripts/filter-lcov.js not found.' });
    }
    if (!fs.existsSync(reportCovJsPath)) {
        violations.push({ file: 'scripts/report-coverage.js', kind: 'missing-config', severity: 'error', message: 'scripts/report-coverage.js not found.' });
    }
    if (fs.existsSync(reportCovPath)) {
        const sh = fs.readFileSync(reportCovPath, 'utf8');
        if (!sh.includes('MIN_COVERAGE') || !sh.includes('MIN_BRANCH_COVERAGE')) {
            violations.push({
                file: '.github/scripts/report-coverage.sh',
                kind: 'coverage-gate',
                severity: 'error',
                message: 'report-coverage.sh must enforce both MIN_COVERAGE (lines) and MIN_BRANCH_COVERAGE (branches).'
            });
        }
        if (/\bbc\b/.test(sh) || !sh.includes('report-coverage.js')) {
            violations.push({
                file: '.github/scripts/report-coverage.sh',
                kind: 'coverage-gate',
                severity: 'error',
                message: 'report-coverage.sh must validate thresholds deterministically via scripts/report-coverage.js without relying on external bc.'
            });
        }
    }

    // 2. Scan all unit and E2E test suite files under src/test/
    const testRootDir = path.join(repoRoot, 'src', 'test');
    const testFiles = collectTestFiles(testRootDir);
    let totalTests = 0;
    let totalAssertions = 0;
    let allowlistedSkips = 0;

    for (const absPath of testFiles) {
        const relPath = path.relative(repoRoot, absPath).replace(/\\/g, '/');
        let content;
        try {
            content = fs.readFileSync(absPath, 'utf8');
        } catch (err) {
            violations.push({ file: relPath, kind: 'read-error', severity: 'error', message: `Failed to read test file: ${err.message}` });
            continue;
        }
        const report = auditTestSource(content, relPath);
        fileReports.push(report);
        totalTests += report.testCount;
        totalAssertions += report.assertCount;
        allowlistedSkips += report.allowlistedSkips;
        for (const f of report.findings) {
            const entry = { file: relPath, ...f };
            if (f.severity === 'error') {
                violations.push(entry);
            } else {
                warnings.push(entry);
            }
        }
    }

    return {
        passed: violations.length === 0,
        filesScanned: testFiles.length,
        totalTests,
        totalAssertions,
        allowlistedSkips,
        violations,
        warnings,
        fileReports
    };
}

if (require.main === module) {
    const repoRoot = path.resolve(__dirname, '..');
    const result = auditRepositoryTestQuality(repoRoot);
    console.log(
        `[test-quality] Scanned ${result.filesScanned} suite file(s), ${result.totalTests} test(s), ` +
        `${result.totalAssertions} assertion(s), ${result.allowlistedSkips} allowlisted opt-in skip(s).`
    );
    if (!result.passed) {
        for (const v of result.violations) {
            const loc = v.line ? `${v.file}:${v.line}` : v.file;
            console.error(`  FAIL [${v.kind}] ${loc}: ${v.message}`);
        }
        process.exit(1);
    }
    console.log('[test-quality] OK: All unit test suites and coverage policies passed quality checks.');
}

module.exports = {
    ALLOWLISTED_SKIP_FILES,
    ALLOWLISTED_LONG_SLEEP_FILES,
    stripCommentsPreserveLines: stripCommentsAndStringsPreserveLines,
    auditTestSource,
    auditRepositoryTestQuality
};
