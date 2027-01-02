#!/usr/bin/env node
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const cp = require('child_process');
const { builtinModules } = require('module');

const REPO_ROOT = path.resolve(__dirname, '..');

const NODE_BUILTINS = new Set(
    builtinModules.flatMap((mod) => [mod, mod.startsWith('node:') ? mod.slice(5) : `node:${mod}`])
);

function sha256Buffer(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function sha256File(filePath) {
    return sha256Buffer(fs.readFileSync(filePath));
}

function readPackageVersion(repoRoot, packageName) {
    const pkgPath = path.join(repoRoot, 'node_modules', ...packageName.split('/'), 'package.json');
    if (!fs.existsSync(pkgPath)) {
        return null;
    }
    try {
        return JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || null;
    } catch {
        return null;
    }
}

function probeCommandVersion(command, args) {
    try {
        const res = cp.spawnSync(command, args, {
            encoding: 'utf8',
            shell: false,
            timeout: 10000
        });
        if (res.status === 0) {
            const output = `${res.stdout || ''}${res.stderr || ''}`.trim();
            return output.split(/\r?\n/)[0].trim() || null;
        }
    } catch {
        // Optional binary unavailable
    }
    return null;
}

function resolveNpmVersion() {
    if (process.platform === 'win32') {
        // Node.js >= 20.12.2 rejects spawning `.cmd` wrappers with `shell: false` (EINVAL).
        // Invoke `npm-cli.js` directly through Node or read its sibling package.json safely without a shell.
        const candidateNodePaths = [
            resolveNodeExecutable(),
            process.execPath
        ].filter(Boolean);
        const npmCliCandidates = [];
        if (process.env.npm_execpath && process.env.npm_execpath.endsWith('.js')) {
            npmCliCandidates.push(process.env.npm_execpath);
        }
        for (const nodePath of candidateNodePaths) {
            const nodeDir = path.dirname(nodePath);
            npmCliCandidates.push(path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
        }
        for (const cliPath of npmCliCandidates) {
            if (!fs.existsSync(cliPath)) {
                continue;
            }
            const pkgPath = path.resolve(path.dirname(cliPath), '..', 'package.json');
            if (fs.existsSync(pkgPath)) {
                try {
                    const ver = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version;
                    if (typeof ver === 'string' && ver.trim().length > 0) {
                        return ver.trim();
                    }
                } catch {
                    // Fall through to node invocation
                }
            }
            const verFromNode = probeCommandVersion(resolveNodeExecutable(), [cliPath, '--version']);
            if (verFromNode) {
                return verFromNode;
            }
        }
    } else {
        const direct = probeCommandVersion('npm', ['--version']);
        if (direct) {
            return direct;
        }
    }

    if (process.env.npm_config_user_agent) {
        const match = process.env.npm_config_user_agent.match(/npm\/([^\s]+)/);
        if (match && match[1]) {
            return match[1];
        }
    }
    return null;
}

/**
 * Records exact toolchain versions (Node, npm, Python, esbuild, TypeScript, vsce) and host OS/arch.
 */
function collectToolchainVersions(repoRoot = REPO_ROOT) {
    const npmVersion = resolveNpmVersion();

    const pythonVersion =
        probeCommandVersion('python3', ['--version']) ||
        probeCommandVersion('python', ['--version']) ||
        null;

    return {
        node: process.version,
        npm: npmVersion,
        python: pythonVersion,
        esbuild: readPackageVersion(repoRoot, 'esbuild'),
        typescript: readPackageVersion(repoRoot, 'typescript'),
        vsce: readPackageVersion(repoRoot, '@vscode/vsce'),
        platform: process.platform,
        arch: process.arch
    };
}

/**
 * Validates that `package-lock.json` exists, is lockfileVersion >= 3, matches `package.json`
 * root metadata and dependency ranges, and carries cryptographic `integrity` hashes on locked entries.
 */
function verifyLockfileIntegrity(repoRoot = REPO_ROOT) {
    const violations = [];
    const pkgPath = path.join(repoRoot, 'package.json');
    const lockPath = path.join(repoRoot, 'package-lock.json');

    if (!fs.existsSync(pkgPath)) {
        return {
            passed: false,
            violations: [{ code: 'MISSING_PACKAGE_JSON', message: `package.json not found at ${pkgPath}` }]
        };
    }
    if (!fs.existsSync(lockPath)) {
        return {
            passed: false,
            violations: [{ code: 'MISSING_LOCKFILE', message: `package-lock.json not found at ${lockPath}` }]
        };
    }

    let pkg;
    let lock;
    try {
        pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    } catch (err) {
        return {
            passed: false,
            violations: [{ code: 'INVALID_PACKAGE_JSON', message: `Failed to parse package.json: ${err.message}` }]
        };
    }
    try {
        lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    } catch (err) {
        return {
            passed: false,
            violations: [{ code: 'INVALID_LOCKFILE_JSON', message: `Failed to parse package-lock.json: ${err.message}` }]
        };
    }

    if (typeof lock.lockfileVersion !== 'number' || lock.lockfileVersion < 3) {
        violations.push({
            code: 'LOCKFILE_VERSION_UNSUPPORTED',
            message: `Expected lockfileVersion >= 3, got ${JSON.stringify(lock.lockfileVersion)}.`
        });
    }

    if (lock.name !== pkg.name) {
        violations.push({
            code: 'LOCKFILE_NAME_MISMATCH',
            message: `Lockfile name '${lock.name}' does not match package.json name '${pkg.name}'.`
        });
    }

    if (lock.version !== pkg.version) {
        violations.push({
            code: 'LOCKFILE_VERSION_MISMATCH',
            message: `Lockfile version '${lock.version}' does not match package.json version '${pkg.version}'.`
        });
    }

    const packages = lock.packages && typeof lock.packages === 'object' ? lock.packages : null;
    if (!packages || !packages[''] || typeof packages[''] !== 'object') {
        violations.push({
            code: 'MISSING_LOCKFILE_ROOT_PACKAGE',
            message: 'package-lock.json is missing packages[""] root entry.'
        });
        return { passed: false, violations };
    }

    const lockRoot = packages[''];
    if (lockRoot.version !== pkg.version) {
        violations.push({
            code: 'LOCKFILE_ROOT_VERSION_MISMATCH',
            message: `packages[""].version '${lockRoot.version}' does not match package.json version '${pkg.version}'.`
        });
    }

    for (const section of ['dependencies', 'devDependencies']) {
        const pkgDeps = pkg[section] && typeof pkg[section] === 'object' ? pkg[section] : {};
        const lockDeps = lockRoot[section] && typeof lockRoot[section] === 'object' ? lockRoot[section] : {};

        for (const [depName, expectedRange] of Object.entries(pkgDeps)) {
            if (!Object.prototype.hasOwnProperty.call(lockDeps, depName)) {
                violations.push({
                    code: 'LOCKFILE_MISSING_DEP',
                    dependency: depName,
                    message: `package.json ${section}['${depName}'] is missing from package-lock.json.`
                });
            } else if (lockDeps[depName] !== expectedRange) {
                violations.push({
                    code: 'LOCKFILE_RANGE_MISMATCH',
                    dependency: depName,
                    message: `Range mismatch for ${section}['${depName}']: package.json has '${expectedRange}', lockfile has '${lockDeps[depName]}'.`
                });
            }
        }

        for (const depName of Object.keys(lockDeps)) {
            if (!Object.prototype.hasOwnProperty.call(pkgDeps, depName)) {
                violations.push({
                    code: 'LOCKFILE_EXTRA_DEP',
                    dependency: depName,
                    message: `package-lock.json declares stale ${section}['${depName}'] not present in package.json.`
                });
            }
        }
    }

    let lockedPackageCount = 0;
    for (const [pkgKey, entry] of Object.entries(packages)) {
        if (pkgKey === '' || !entry || typeof entry !== 'object') {
            continue;
        }
        lockedPackageCount++;
        if (entry.link === true || entry.inBundle === true) {
            continue;
        }
        if (typeof entry.version !== 'string' || entry.version.trim().length === 0) {
            violations.push({
                code: 'LOCKFILE_MISSING_ENTRY_VERSION',
                entry: pkgKey,
                message: `Locked entry '${pkgKey}' is missing a version string.`
            });
        }
        if (typeof entry.integrity !== 'string' || !/^sha(?:256|384|512)-[A-Za-z0-9+/=]+$/.test(entry.integrity)) {
            violations.push({
                code: 'LOCKFILE_MISSING_INTEGRITY',
                entry: pkgKey,
                message: `Locked entry '${pkgKey}' is missing a valid subresource integrity hash.`
            });
        }
    }

    return {
        passed: violations.length === 0,
        violations,
        summary: {
            version: pkg.version,
            lockfileVersion: lock.lockfileVersion,
            lockedPackageCount
        }
    };
}

/**
 * Verifies a compiled esbuild CommonJS bundle has zero undeclared external `require(...)`
 * dependencies beyond Node.js built-ins and the explicit allowlist.
 */
function verifyBundleHasNoUndeclaredDependencies(bundlePath, allowedExternals = []) {
    const violations = [];
    if (!fs.existsSync(bundlePath)) {
        return {
            passed: false,
            violations: [{ code: 'MISSING_BUNDLE', message: `Compiled bundle not found: ${bundlePath}` }],
            requires: []
        };
    }

    const allowed = new Set(allowedExternals);
    const code = fs.readFileSync(bundlePath, 'utf8');
    const requirePattern = /\brequire\(\s*["']([^"']+)["']\s*\)/g;
    const seen = new Set();
    let match;

    while ((match = requirePattern.exec(code)) !== null) {
        const spec = match[1];
        if (!spec || spec.startsWith('.') || spec.startsWith('/')) {
            continue;
        }
        seen.add(spec);
        if (!NODE_BUILTINS.has(spec) && !allowed.has(spec)) {
            violations.push({
                code: 'UNDECLARED_BUNDLE_DEPENDENCY',
                specifier: spec,
                message: `Bundle '${path.basename(bundlePath)}' contains undeclared external require('${spec}').`
            });
        }
    }

    return {
        passed: violations.length === 0,
        violations,
        requires: Array.from(seen).sort()
    };
}

/**
 * Pure Node.js PKZIP reader for `.vsix` archives.
 * Extracts every entry's decompressed SHA-256 alongside raw ZIP container metadata
 * so builds can be compared cross-platform with zero external `unzip` binaries.
 */
function readZipEntries(zipPath) {
    if (!fs.existsSync(zipPath)) {
        throw new Error(`Archive not found: ${zipPath}`);
    }
    const buf = fs.readFileSync(zipPath);
    if (buf.length < 22) {
        throw new Error(`Invalid ZIP archive (too small): ${zipPath}`);
    }

    // Locate End of Central Directory (EOCD) signature 0x06054b50
    const minOffset = Math.max(0, buf.length - 65557);
    let eocdOffset = -1;
    for (let i = buf.length - 22; i >= minOffset; i--) {
        if (buf.readUInt32LE(i) === 0x06054b50) {
            const commentLen = buf.readUInt16LE(i + 20);
            if (i + 22 + commentLen === buf.length) {
                eocdOffset = i;
                break;
            }
        }
    }
    if (eocdOffset === -1) {
        throw new Error(`Invalid ZIP archive (EOCD signature not found): ${zipPath}`);
    }

    const totalEntries = buf.readUInt16LE(eocdOffset + 10);
    const cdSize = buf.readUInt32LE(eocdOffset + 12);
    const cdOffset = buf.readUInt32LE(eocdOffset + 16);

    if (cdOffset + cdSize > buf.length) {
        throw new Error(`Corrupted ZIP Central Directory bounds in ${zipPath}`);
    }

    const entries = [];
    let cursor = cdOffset;
    for (let idx = 0; idx < totalEntries; idx++) {
        if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
            throw new Error(`Corrupted ZIP Central Directory header at entry ${idx} in ${zipPath}`);
        }

        const versionMadeBy = buf.readUInt16LE(cursor + 4);
        const compressionMethod = buf.readUInt16LE(cursor + 10);
        const dosTime = buf.readUInt16LE(cursor + 12);
        const dosDate = buf.readUInt16LE(cursor + 14);
        const crc32 = buf.readUInt32LE(cursor + 16);
        const compressedSize = buf.readUInt32LE(cursor + 20);
        const uncompressedSize = buf.readUInt32LE(cursor + 24);
        const fileNameLen = buf.readUInt16LE(cursor + 28);
        const extraLen = buf.readUInt16LE(cursor + 30);
        const commentLen = buf.readUInt16LE(cursor + 32);
        const externalFileAttributes = buf.readUInt32LE(cursor + 38);
        const localHeaderOffset = buf.readUInt32LE(cursor + 42);

        const nameStart = cursor + 46;
        const nameEnd = nameStart + fileNameLen;
        const extraEnd = nameEnd + extraLen;
        const name = buf.toString('utf8', nameStart, nameEnd);
        const extraFieldHex = buf.subarray(nameEnd, extraEnd).toString('hex');

        cursor = extraEnd + commentLen;

        if (name.endsWith('/')) {
            continue;
        }

        if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
            throw new Error(`Corrupted ZIP Local File Header for '${name}' in ${zipPath}`);
        }
        const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
        const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
        const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
        const dataEnd = dataStart + compressedSize;
        if (dataEnd > buf.length) {
            throw new Error(`Truncated ZIP entry payload for '${name}' in ${zipPath}`);
        }

        const compressedSlice = buf.subarray(dataStart, dataEnd);
        let payload;
        if (compressionMethod === 0) {
            payload = compressedSlice;
        } else if (compressionMethod === 8) {
            payload = zlib.inflateRawSync(compressedSlice);
        } else {
            throw new Error(`Unsupported ZIP compression method ${compressionMethod} for '${name}'`);
        }

        if (payload.length !== uncompressedSize) {
            throw new Error(`Uncompressed size mismatch for '${name}' (expected ${uncompressedSize}, got ${payload.length})`);
        }

        entries.push({
            index: idx,
            name,
            sha256: sha256Buffer(payload),
            payload,
            uncompressedSize,
            compressedSize,
            crc32,
            compressionMethod,
            dosTime,
            dosDate,
            versionMadeBy,
            externalFileAttributes,
            extraFieldHex
        });
    }

    return entries;
}

/**
 * Extracts a single UTF-8 file from a `.vsix` archive using the pure Node.js ZIP reader.
 */
function readZipEntryText(zipPath, entryName) {
    const entries = readZipEntries(zipPath);
    const target = entries.find((e) => e.name === entryName);
    if (!target) {
        throw new Error(`Entry '${entryName}' not found inside ${zipPath}`);
    }
    return target.payload.toString('utf8');
}

/**
 * Computes a deterministic, timestamp-independent SHA-256 digest over all sorted VSIX entries.
 */
function computeCanonicalContentDigest(entries) {
    const lines = entries
        .slice()
        .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
        .map((e) => `${e.name}\0${e.sha256}\n`)
        .join('');
    return sha256Buffer(Buffer.from(lines, 'utf8'));
}

/**
 * Compares two `.vsix` archives at both the outer container layer and per-entry decompressed
 * payload layer, classifying and explaining nondeterministic ZIP container metadata differences.
 */
function compareVsixArchives(vsixPathA, vsixPathB) {
    const containerShaA = sha256File(vsixPathA);
    const containerShaB = sha256File(vsixPathB);
    const entriesA = readZipEntries(vsixPathA);
    const entriesB = readZipEntries(vsixPathB);

    const mapA = new Map(entriesA.map((e) => [e.name, e]));
    const mapB = new Map(entriesB.map((e) => [e.name, e]));

    const missingInB = [];
    const extraInB = [];
    const modifiedEntries = [];
    const nondeterministicMetadataDiffs = [];

    for (const [name, entryA] of mapA.entries()) {
        const entryB = mapB.get(name);
        if (!entryB) {
            missingInB.push(name);
            continue;
        }
        if (entryA.sha256 !== entryB.sha256) {
            modifiedEntries.push({
                name,
                sha256A: entryA.sha256,
                sha256B: entryB.sha256
            });
            continue;
        }
        const metaReasons = [];
        if (entryA.dosTime !== entryB.dosTime || entryA.dosDate !== entryB.dosDate) {
            metaReasons.push('zip-dos-mtime');
        }
        if (entryA.versionMadeBy !== entryB.versionMadeBy) {
            metaReasons.push('zip-version-made-by');
        }
        if (entryA.externalFileAttributes !== entryB.externalFileAttributes) {
            metaReasons.push('zip-file-attributes');
        }
        if (entryA.extraFieldHex !== entryB.extraFieldHex) {
            metaReasons.push('zip-extra-field');
        }
        if (entryA.index !== entryB.index) {
            metaReasons.push('zip-entry-order');
        }
        if (metaReasons.length > 0) {
            nondeterministicMetadataDiffs.push({ name, reasons: metaReasons });
        }
    }

    for (const name of mapB.keys()) {
        if (!mapA.has(name)) {
            extraInB.push(name);
        }
    }

    const canonicalDigestA = computeCanonicalContentDigest(entriesA);
    const canonicalDigestB = computeCanonicalContentDigest(entriesB);
    const contentIdentical =
        missingInB.length === 0 &&
        extraInB.length === 0 &&
        modifiedEntries.length === 0 &&
        canonicalDigestA === canonicalDigestB;
    const containerIdentical = containerShaA === containerShaB;

    let metadataExplanation = 'Outer ZIP containers and all internal entry payloads are byte-for-byte identical.';
    if (contentIdentical && !containerIdentical) {
        const reasonSet = new Set(nondeterministicMetadataDiffs.flatMap((d) => d.reasons));
        const reasonsLabel = reasonSet.size > 0 ? Array.from(reasonSet).sort().join(', ') : 'zip-container-header';
        metadataExplanation =
            `All ${entriesA.length} packaged files are byte-for-byte identical (canonical digest ${canonicalDigestA}). ` +
            `Outer .vsix hashes differ solely due to nondeterministic ZIP container metadata (${reasonsLabel}) stamped by vsce/yazl.`;
    } else if (!contentIdentical) {
        metadataExplanation =
            `Functional package contents diverged (missing=${missingInB.length}, extra=${extraInB.length}, modified=${modifiedEntries.length}).`;
    }

    return {
        containerIdentical,
        contentIdentical,
        entryCountA: entriesA.length,
        entryCountB: entriesB.length,
        containerShaA,
        containerShaB,
        canonicalDigestA,
        canonicalDigestB,
        missingInB: missingInB.sort(),
        extraInB: extraInB.sort(),
        modifiedEntries,
        nondeterministicMetadataDiffs,
        metadataExplanation
    };
}

function resolveNodeExecutable() {
    if (
        process.versions &&
        process.versions.electron &&
        process.env.npm_node_execpath &&
        fs.existsSync(process.env.npm_node_execpath)
    ) {
        return process.env.npm_node_execpath;
    }
    return process.execPath;
}

/**
 * Builds a minimal sanitized environment for fresh-environment build checks so ambient user
 * environment variables cannot silently influence compilation or packaging.
 */
function buildFreshEnvironment(overrides = {}) {
    const keepKeys =
        process.platform === 'win32'
            ? ['PATH', 'Path', 'PATHEXT', 'SystemRoot', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA']
            : ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'];
    const fresh = {};
    for (const key of keepKeys) {
        if (process.env[key] !== undefined) {
            fresh[key] = process.env[key];
        }
    }
    if (process.versions && process.versions.electron) {
        fresh.ELECTRON_RUN_AS_NODE = '1';
    }
    return { ...fresh, ...overrides };
}

/**
 * Audits build configuration files (`esbuild.js`, `.github/actions/setup-build/action.yml`)
 * for deterministic locked install (`npm ci`) and clean no-cache release build support.
 */
function auditBuildToolchainPolicy(repoRoot = REPO_ROOT) {
    const violations = [];
    const setupBuildPath = path.join(repoRoot, '.github', 'actions', 'setup-build', 'action.yml');
    const esbuildPath = path.join(repoRoot, 'esbuild.js');

    if (fs.existsSync(setupBuildPath)) {
        const content = fs.readFileSync(setupBuildPath, 'utf8');
        if (!/\bnpm ci\b/.test(content)) {
            violations.push({
                code: 'SETUP_BUILD_NO_NPM_CI',
                message: 'Composite action setup-build must install locked dependencies via `npm ci`.'
            });
        }
        if (!/use-cache/.test(content)) {
            violations.push({
                code: 'SETUP_BUILD_NO_CACHE_OPT',
                message: 'Composite action setup-build must support disabling npm cache for clean release builds.'
            });
        }
    } else {
        violations.push({
            code: 'MISSING_SETUP_BUILD',
            message: `Composite build action not found at ${setupBuildPath}`
        });
    }

    if (fs.existsSync(esbuildPath)) {
        const esbuildContent = fs.readFileSync(esbuildPath, 'utf8');
        if (!/target:\s*['"]node20['"]/.test(esbuildContent) || !/target:\s*['"]node18['"]/.test(esbuildContent)) {
            violations.push({
                code: 'MISSING_EXPLICIT_BUILD_TARGETS',
                message: 'esbuild.js must declare explicit Node runtime targets (node20 for extension, node18 for CLI).'
            });
        }
    } else {
        violations.push({
            code: 'MISSING_ESBUILD_CONFIG',
            message: `esbuild.js not found at ${esbuildPath}`
        });
    }

    return { passed: violations.length === 0, violations };
}

/**
 * Runs two consecutive isolated clean production VSIX builds (no shared npm cache, fresh environment)
 * and compares their contents entry-by-entry, cleaning up all temp files on both success and failure.
 */
function runCleanReproducibleVsixComparison(repoRoot = REPO_ROOT) {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gpt-repro-build-'));
    try {
        const vsceBin = path.join(repoRoot, 'node_modules', '@vscode', 'vsce', 'vsce');
        if (!fs.existsSync(vsceBin)) {
            throw new Error(`Local @vscode/vsce binary not found at ${vsceBin}`);
        }

        const vsixA = path.join(tempDir, 'candidate-a.vsix');
        const vsixB = path.join(tempDir, 'candidate-b.vsix');
        const cacheA = path.join(tempDir, 'npm-cache-a');
        const cacheB = path.join(tempDir, 'npm-cache-b');
        fs.mkdirSync(cacheA, { recursive: true });
        fs.mkdirSync(cacheB, { recursive: true });

        const nodeExec = resolveNodeExecutable();

        for (const [outFile, cacheDir] of [
            [vsixA, cacheA],
            [vsixB, cacheB]
        ]) {
            const env = buildFreshEnvironment({ npm_config_cache: cacheDir });
            const esbuildRes = cp.spawnSync(nodeExec, [path.join(repoRoot, 'esbuild.js'), '--production'], {
                cwd: repoRoot,
                encoding: 'utf8',
                env
            });
            if (esbuildRes.status !== 0) {
                throw new Error(`Production esbuild failed: ${esbuildRes.stderr || esbuildRes.stdout}`);
            }

            const pkgRes = cp.spawnSync(
                nodeExec,
                [vsceBin, 'package', '--no-dependencies', '--skip-license', '--out', outFile],
                {
                    cwd: repoRoot,
                    encoding: 'utf8',
                    env
                }
            );
            if (pkgRes.status !== 0) {
                throw new Error(`vsce package failed: ${pkgRes.stderr || pkgRes.stdout}`);
            }
        }

        return compareVsixArchives(vsixA, vsixB);
    } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
    }
}

function evaluateReproducibleBuildPolicy(repoRoot = REPO_ROOT) {
    const violations = [];
    const toolchain = collectToolchainVersions(repoRoot);
    const lockCheck = verifyLockfileIntegrity(repoRoot);
    violations.push(...lockCheck.violations);

    const buildPolicy = auditBuildToolchainPolicy(repoRoot);
    violations.push(...buildPolicy.violations);

    const extBundleCheck = verifyBundleHasNoUndeclaredDependencies(
        path.join(repoRoot, 'dist', 'extension.js'),
        ['vscode']
    );
    violations.push(...extBundleCheck.violations);

    const cliBundleCheck = verifyBundleHasNoUndeclaredDependencies(
        path.join(repoRoot, 'dist', 'cli.js'),
        []
    );
    violations.push(...cliBundleCheck.violations);

    return {
        passed: violations.length === 0,
        toolchain,
        lockfile: lockCheck.summary || null,
        extensionRequires: extBundleCheck.requires,
        cliRequires: cliBundleCheck.requires,
        violations
    };
}

function parseCliArgs(argv) {
    const parsed = {
        mode: 'policy',
        repoRoot: REPO_ROOT,
        vsixA: undefined,
        vsixB: undefined
    };
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i];
        if (arg === '--mode' && argv[i + 1]) {
            parsed.mode = argv[++i];
        } else if (arg === '--root' && argv[i + 1]) {
            parsed.repoRoot = path.resolve(argv[++i]);
        } else if (arg === '--vsix-a' && argv[i + 1]) {
            parsed.vsixA = path.resolve(argv[++i]);
        } else if (arg === '--vsix-b' && argv[i + 1]) {
            parsed.vsixB = path.resolve(argv[++i]);
        }
    }
    return parsed;
}

function main() {
    const args = parseCliArgs(process.argv.slice(2));
    if (!['policy', 'compare', 'full'].includes(args.mode)) {
        console.error(`[Reproducible Build] Invalid --mode '${args.mode}'. Expected 'policy', 'compare', or 'full'.`);
        process.exit(2);
    }

    if (args.mode === 'compare') {
        if (!args.vsixA || !args.vsixB) {
            console.error('[Reproducible Build] --mode compare requires both --vsix-a and --vsix-b.');
            process.exit(2);
        }
        try {
            const cmp = compareVsixArchives(args.vsixA, args.vsixB);
            if (!cmp.contentIdentical) {
                console.error(`[Reproducible Build] FAILED: ${cmp.metadataExplanation}`);
                process.exit(1);
            }
            console.log(`[Reproducible Build] PASS: ${cmp.metadataExplanation}`);
            return;
        } catch (err) {
            console.error(`[Reproducible Build] ERROR: ${err.message}`);
            process.exit(1);
        }
    }

    const policy = evaluateReproducibleBuildPolicy(args.repoRoot);
    if (!policy.passed) {
        console.error(`[Reproducible Build] FAILED (${policy.violations.length} violation(s)):`);
        for (const v of policy.violations) {
            console.error(`  - [${v.code}] ${v.message}`);
        }
        process.exit(1);
    }

    const tc = policy.toolchain;
    console.log(
        `[Reproducible Build] Toolchain: node=${tc.node} npm=${tc.npm || 'unknown'} python=${tc.python || 'not-found'} ` +
        `esbuild=${tc.esbuild || 'unknown'} ts=${tc.typescript || 'unknown'} vsce=${tc.vsce || 'unknown'} (${tc.platform}/${tc.arch})`
    );

    if (args.mode === 'full') {
        try {
            const cmp = runCleanReproducibleVsixComparison(args.repoRoot);
            if (!cmp.contentIdentical) {
                console.error(`[Reproducible Build] FAILED: ${cmp.metadataExplanation}`);
                process.exit(1);
            }
            console.log(`[Reproducible Build] FULL PASS: ${cmp.metadataExplanation}`);
            return;
        } catch (err) {
            console.error(`[Reproducible Build] ERROR: ${err.message}`);
            process.exit(1);
        }
    }

    console.log(
        `[Reproducible Build] POLICY PASS: lockfile v${policy.lockfile.lockfileVersion} ` +
        `(${policy.lockfile.lockedPackageCount} locked entries) and compiled bundles verified.`
    );
}

if (require.main === module) {
    main();
}

module.exports = {
    resolveNodeExecutable,
    collectToolchainVersions,
    verifyLockfileIntegrity,
    verifyBundleHasNoUndeclaredDependencies,
    readZipEntries,
    readZipEntryText,
    computeCanonicalContentDigest,
    compareVsixArchives,
    buildFreshEnvironment,
    auditBuildToolchainPolicy,
    runCleanReproducibleVsixComparison,
    evaluateReproducibleBuildPolicy,
    parseCliArgs,
    main
};
