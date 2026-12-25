import * as path from 'path';
import {
    DetectionConfidence,
    ProjectDetectionContract,
    ProjectDetectionEvidence,
    ProjectDetectionRequest,
    okResult,
    unknownResult
} from './contracts';
import type { FrameworkAdapter } from './registry';
import { readTextFileAsync } from '../utils/asyncFs';
import {
    PYTEST_BDD_DISPLAY_NAME,
    PYTEST_BDD_FRAMEWORK_CAPABILITIES,
    PYTEST_BDD_FRAMEWORK_ID
} from '../executionInspector/pytestOutcomes';

/**
 * Pure, zero-execution static detector for `pytest-bdd` projects.
 *
 * Security & Workspace Trust guarantees:
 * - Never executes Python, never imports workspace modules, and never spawns processes.
 * - Safe to run on activation and inside Restricted / Untrusted Workspaces (`SEC-001`).
 * - Strictly distinguishes plain `pytest` projects from `pytest-bdd` projects.
 * - Surfaces malformed `pyproject.toml`, `pytest.ini`, and `setup.cfg` files as
 *   structured non-fatal diagnostics instead of throwing or guessing.
 * - Keeps dynamic/indirect evidence (such as dynamic `pytest_plugins` or
 *   `importlib.import_module`) explicitly uncertain (`confidence: 'low'`).
 */

const MAX_CONFIG_FILE_CHARS = 256 * 1024;
const MAX_PYTHON_FILE_CHARS = 256 * 1024;
const MAX_PYTHON_FILES_TO_SCAN = 200;

const IGNORED_DIRECTORY_SEGMENTS = new Set([
    '.git',
    '.hg',
    '.svn',
    '.venv',
    'venv',
    'env',
    '.tox',
    '.nox',
    '.mypy_cache',
    '.pytest_cache',
    '.ruff_cache',
    '__pycache__',
    'node_modules',
    'dist',
    'dist-cli',
    'out',
    'build',
    'site-packages',
    'dist-packages',
    '.eggs'
]);

export type PytestBddSignalKind =
    | 'explicit_override'
    | 'config'
    | 'dependency'
    | 'python_import'
    | 'hook_marker'
    | 'dynamic_plugin'
    | 'plain_pytest';

export type PytestBddSignalStrength = 'explicit' | 'strong' | 'medium' | 'uncertain' | 'plain_pytest';

export interface PytestBddDetectionSignal {
    readonly kind: PytestBddSignalKind;
    readonly strength: PytestBddSignalStrength;
    readonly file: string;
    readonly detail: string;
}

export interface PytestBddConfigDiagnostic {
    readonly file: string;
    readonly code: 'MALFORMED_CONFIG' | 'UNREADABLE_FILE' | 'FILE_TOO_LARGE';
    readonly severity: 'warning';
    readonly message: string;
    readonly line?: number;
}

export interface PytestBddStaticDetectionReport {
    readonly frameworkId: typeof PYTEST_BDD_FRAMEWORK_ID;
    readonly detected: boolean;
    readonly confidence: DetectionConfidence;
    readonly isPlainPytestOnly: boolean;
    readonly hasDynamicOrUncertainEvidence: boolean;
    readonly strongSignals: readonly PytestBddDetectionSignal[];
    readonly mediumSignals: readonly PytestBddDetectionSignal[];
    readonly uncertainSignals: readonly PytestBddDetectionSignal[];
    readonly plainPytestSignals: readonly PytestBddDetectionSignal[];
    readonly configDiagnostics: readonly PytestBddConfigDiagnostic[];
    readonly reasons: readonly string[];
    readonly scannedFileCount: number;
}

export type StaticFileReader = (relativePath: string) => Promise<
    | { ok: true; content: string }
    | { ok: false; kind: 'missing' | 'permission_denied' | 'error'; message?: string }
>;

export interface PytestBddStaticDetectionOptions {
    /** Optional virtual/in-memory file reader (defaults to non-blocking `readTextFileAsync` under `workspaceRootPath`). */
    readonly readFile?: StaticFileReader;
    readonly maxPythonFiles?: number;
}

const PYTEST_BDD_PKG_NAME_RE = /^pytest[-_]bdd$/i;
const PLAIN_PYTEST_PKG_NAME_RE = /^pytest$/i;

function normalizeRelPath(raw: string): string {
    return raw.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Returns `true` when any path segment belongs to an ignored cache, virtualenv,
 * build output, or third-party vendor directory (aligned with discovery ignore semantics).
 */
export function isIgnoredStaticDetectionPath(relativePath: string): boolean {
    const normalized = normalizeRelPath(relativePath);
    const segments = normalized.split('/').filter(Boolean);
    for (let i = 0; i < segments.length - 1; i++) {
        if (IGNORED_DIRECTORY_SEGMENTS.has(segments[i].toLowerCase())) {
            return true;
        }
    }
    return false;
}

function isSupportedRequirementsFile(relativePath: string): boolean {
    const normalized = normalizeRelPath(relativePath).toLowerCase();
    const base = path.posix.basename(normalized);
    if (base === 'pipfile') {
        return true;
    }
    if (/^(?:dev-|test-|ci-)?requirements(?:[-_.a-z0-9]*)?\.txt$/.test(base)) {
        return true;
    }
    if (/^constraints(?:[-_.a-z0-9]*)?\.txt$/.test(base)) {
        return true;
    }
    if (/(?:^|\/)requirements\/[^/]+\.txt$/.test(normalized)) {
        return true;
    }
    return false;
}

function isPytestConfigFile(relativePath: string): 'pyproject' | 'pytest_ini' | 'setup_cfg' | 'tox_ini' | undefined {
    const normalized = normalizeRelPath(relativePath).toLowerCase();
    // Config files are evaluated at the project root (never arbitrary nested sub-projects)
    if (normalized.includes('/')) {
        return undefined;
    }
    if (normalized === 'pyproject.toml') {
        return 'pyproject';
    }
    if (normalized === 'pytest.ini' || normalized === '.pytest.ini') {
        return 'pytest_ini';
    }
    if (normalized === 'setup.cfg') {
        return 'setup_cfg';
    }
    if (normalized === 'tox.ini') {
        return 'tox_ini';
    }
    return undefined;
}

function stripInlineCommentOutsideQuotes(line: string): string {
    let inSingle = false;
    let inDouble = false;
    let escaped = false;
    for (let i = 0; i < line.length; i++) {
        const ch = line[i];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (ch === '\\' && inDouble) {
            escaped = true;
            continue;
        }
        if (ch === '\'' && !inDouble) {
            inSingle = !inSingle;
            continue;
        }
        if (ch === '"' && !inSingle) {
            inDouble = !inDouble;
            continue;
        }
        if (ch === '#' && !inSingle && !inDouble) {
            return line.slice(0, i);
        }
    }
    return line;
}

function extractPep508PackageName(rawSpec: string): string | undefined {
    const cleaned = rawSpec.trim().replace(/^["']|["']$/g, '').trim();
    if (!cleaned || cleaned.startsWith('#') || cleaned.startsWith('-')) {
        return undefined;
    }
    const match = /^([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(cleaned);
    return match ? match[1] : undefined;
}

const TOML_HEADER_SEGMENT_RE = /^[A-Za-z0-9_'"-]+$/;

/**
 * Parses a TOML table or array-of-tables header (`[section.sub]` or
 * `[[section.sub]]`) in strict linear time without backtracking regexes.
 */
function parseTomlSectionHeader(line: string): string | undefined {
    let inner: string;
    if (line.startsWith('[[')) {
        if (!line.endsWith(']]')) {
            return undefined;
        }
        inner = line.slice(2, -2).trim();
    } else if (line.startsWith('[')) {
        if (!line.endsWith(']')) {
            return undefined;
        }
        inner = line.slice(1, -1).trim();
    } else {
        return undefined;
    }

    if (!inner) {
        return undefined;
    }

    const rawSegments = inner.split('.');
    const normalizedSegments: string[] = [];
    for (const rawSeg of rawSegments) {
        const seg = rawSeg.trim();
        if (!seg || !TOML_HEADER_SEGMENT_RE.test(seg)) {
            return undefined;
        }
        normalizedSegments.push(seg.replace(/["']/g, '').toLowerCase());
    }
    return normalizedSegments.join('.');
}

function isQuotedPythonStringLiteral(token: string): boolean {
    if (token.length < 2) {
        return false;
    }
    const quote = token[0];
    if ((quote !== '"' && quote !== "'") || token[token.length - 1] !== quote) {
        return false;
    }
    for (let i = 1; i < token.length - 1; i++) {
        const ch = token[i];
        if (ch === quote || ch === '\\' || ch === '\r' || ch === '\n') {
            return false;
        }
    }
    return true;
}

/**
 * Returns `true` when the right-hand side of `pytest_plugins = ...` is a
 * static string literal or a static list/tuple of quoted string literals.
 * Runs in strict linear time without backtracking quantifiers.
 */
function isStaticPytestPluginsRhs(rhs: string): boolean {
    const trimmed = rhs.trim();
    if (!trimmed) {
        return false;
    }
    if (isQuotedPythonStringLiteral(trimmed)) {
        return true;
    }
    const isList = trimmed.startsWith('[') && trimmed.endsWith(']');
    const isTuple = trimmed.startsWith('(') && trimmed.endsWith(')');
    if (!isList && !isTuple) {
        return false;
    }
    const inner = trimmed.slice(1, -1).trim();
    if (!inner) {
        return true;
    }
    const parts = inner.split(',');
    for (let i = 0; i < parts.length; i++) {
        const part = parts[i].trim();
        if (part.length === 0) {
            if (i === parts.length - 1) {
                continue;
            }
            return false;
        }
        if (!isQuotedPythonStringLiteral(part)) {
            return false;
        }
    }
    return true;
}

function hasStaticPythonImport(
    strippedSource: string,
    targetModule: string
): 'from' | 'import' | undefined {
    const lines = strippedSource.split(/\r?\n/);
    let sawBareImport = false;
    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
            continue;
        }
        if (line.startsWith('from ') || line.startsWith('from\t')) {
            const afterFrom = line.slice(5).trimStart();
            const importIdx = afterFrom.search(/[ \t]+import\b/);
            if (importIdx > 0) {
                const mod = afterFrom.slice(0, importIdx).trim();
                if (mod === targetModule || mod.startsWith(`${targetModule}.`)) {
                    return 'from';
                }
            }
        } else if (line.startsWith('import ') || line.startsWith('import\t')) {
            const items = line.slice(7).split(',');
            for (const item of items) {
                const modToken = item.trim().split(/[ \t]+/)[0];
                if (modToken === targetModule || modToken.startsWith(`${targetModule}.`)) {
                    sawBareImport = true;
                }
            }
        }
    }
    return sawBareImport ? 'import' : undefined;
}

/**
 * Inspects a `pyproject.toml` file purely statically, reporting malformed TOML
 * syntax without throwing while extracting `pytest-bdd` vs plain `pytest` evidence.
 */
export function inspectPyprojectTomlText(
    file: string,
    content: string
): {
    signals: PytestBddDetectionSignal[];
    diagnostics: PytestBddConfigDiagnostic[];
} {
    const signals: PytestBddDetectionSignal[] = [];
    const diagnostics: PytestBddConfigDiagnostic[] = [];
    const lines = content.split(/\r?\n/);

    let currentSection = '';
    let inTripleQuote: '"""' | '\'\'\'' | null = null;
    let bracketDepth = 0;
    let currentArrayKey = '';
    let recordedPytestSection = false;
    let recordedMalformed = false;

    const recordMalformed = (lineNumber: number, message: string) => {
        if (!recordedMalformed) {
            recordedMalformed = true;
            diagnostics.push({
                file,
                code: 'MALFORMED_CONFIG',
                severity: 'warning',
                line: lineNumber,
                message
            });
        }
    };

    const inspectDependencyToken = (spec: string, contextLabel: string) => {
        const pkg = extractPep508PackageName(spec);
        if (!pkg) {
            return;
        }
        if (PYTEST_BDD_PKG_NAME_RE.test(pkg)) {
            signals.push({
                kind: 'dependency',
                strength: 'strong',
                file,
                detail: `Declared '${pkg}' dependency in ${file} (${contextLabel})`
            });
        } else if (PLAIN_PYTEST_PKG_NAME_RE.test(pkg)) {
            signals.push({
                kind: 'plain_pytest',
                strength: 'plain_pytest',
                file,
                detail: `Declared plain 'pytest' dependency in ${file} (${contextLabel})`
            });
        }
    };

    for (let idx = 0; idx < lines.length; idx++) {
        const lineNum = idx + 1;
        const rawLine = lines[idx];

        if (inTripleQuote) {
            const closeIdx = rawLine.indexOf(inTripleQuote);
            if (closeIdx !== -1) {
                inTripleQuote = null;
            }
            continue;
        }

        const noComment = stripInlineCommentOutsideQuotes(rawLine).trim();
        if (!noComment) {
            continue;
        }

        // Track opening multiline strings
        if (noComment.includes('"""')) {
            const count = noComment.split('"""').length - 1;
            if (count % 2 === 1) {
                inTripleQuote = '"""';
            }
        } else if (noComment.includes('\'\'\'')) {
            const count = noComment.split('\'\'\'').length - 1;
            if (count % 2 === 1) {
                inTripleQuote = '\'\'\'';
            }
        }

        // Table / section header
        if (bracketDepth === 0 && noComment.startsWith('[')) {
            const parsedSection = parseTomlSectionHeader(noComment);
            if (!parsedSection) {
                recordMalformed(lineNum, `Malformed TOML section header at ${file}:${lineNum}.`);
                continue;
            }
            currentSection = parsedSection;
            currentArrayKey = '';

            if (currentSection === 'tool.pytest.ini_options' || currentSection === 'tool.pytest') {
                if (!recordedPytestSection) {
                    recordedPytestSection = true;
                    signals.push({
                        kind: 'plain_pytest',
                        strength: 'plain_pytest',
                        file,
                        detail: `Found [${currentSection}] section in ${file}`
                    });
                }
            }
            continue;
        }

        const inPytestSection =
            currentSection === 'tool.pytest.ini_options' || currentSection === 'tool.pytest';
        const inDependencySection =
            currentSection === 'project' ||
            currentSection === 'project.optional-dependencies' ||
            currentSection === 'dependency-groups' ||
            currentSection === 'tool.poetry.dependencies' ||
            currentSection === 'tool.poetry.dev-dependencies' ||
            /^tool\.poetry\.group\.[^.]+\.dependencies$/.test(currentSection);

        if (bracketDepth === 0) {
            const kvMatch = /^([A-Za-z0-9_."'-]+)\s*=\s*(.*)$/.exec(noComment);
            if (!kvMatch) {
                recordMalformed(lineNum, `Malformed TOML key/value entry at ${file}:${lineNum}.`);
                continue;
            }
            const rawKey = kvMatch[1].replace(/^["']|["']$/g, '').trim();
            const keyLower = rawKey.toLowerCase();
            const valPart = kvMatch[2].trim();

            if (inPytestSection) {
                if (keyLower === 'bdd_features_base_dir' || keyLower === 'bdd_features_base_url') {
                    signals.push({
                        kind: 'config',
                        strength: 'strong',
                        file,
                        detail: `Configured '${rawKey}' under [${currentSection}] in ${file}`
                    });
                } else if (keyLower === 'addopts' && /(?:^|[\s"'])-p\s+pytest_bdd\b/i.test(valPart)) {
                    signals.push({
                        kind: 'config',
                        strength: 'strong',
                        file,
                        detail: `Enabled pytest_bdd plugin in addopts under [${currentSection}] in ${file}`
                    });
                }
            }

            if (inDependencySection) {
                // Poetry table style: `pytest-bdd = "^8.1"`
                if (currentSection.startsWith('tool.poetry.')) {
                    inspectDependencyToken(rawKey, `[${currentSection}]`);
                } else if (
                    (currentSection === 'project' && keyLower === 'dependencies') ||
                    currentSection === 'project.optional-dependencies' ||
                    currentSection === 'dependency-groups'
                ) {
                    const quoted = valPart.match(/"([^"]+)"|'([^']+)'/g) ?? [];
                    for (const token of quoted) {
                        inspectDependencyToken(token, `[${currentSection}].${rawKey}`);
                    }
                    if (valPart.includes('[')) {
                        currentArrayKey = `[${currentSection}].${rawKey}`;
                    }
                }
            }

            // Track bracket balance across multiline arrays
            const opens = (valPart.match(/\[/g) ?? []).length;
            const closes = (valPart.match(/\]/g) ?? []).length;
            bracketDepth = Math.max(0, bracketDepth + opens - closes);
            if (bracketDepth === 0) {
                currentArrayKey = '';
            }
            continue;
        }

        // Inside a multiline array
        if (currentArrayKey) {
            const quoted = noComment.match(/"([^"]+)"|'([^']+)'/g) ?? [];
            for (const token of quoted) {
                inspectDependencyToken(token, currentArrayKey);
            }
        }
        const opens = (noComment.match(/\[/g) ?? []).length;
        const closes = (noComment.match(/\]/g) ?? []).length;
        bracketDepth = Math.max(0, bracketDepth + opens - closes);
        if (bracketDepth === 0) {
            currentArrayKey = '';
        }
    }

    if (inTripleQuote !== null) {
        recordMalformed(lines.length, `Unclosed multiline string (${inTripleQuote}) in ${file}.`);
    } else if (bracketDepth > 0) {
        recordMalformed(lines.length, `Unclosed array bracket '[' in ${file}.`);
    }

    return { signals, diagnostics };
}

/**
 * Inspects INI-style Python configs (`pytest.ini`, `setup.cfg`, `tox.ini`) purely statically.
 */
export function inspectIniConfigText(
    file: string,
    kind: 'pytest_ini' | 'setup_cfg' | 'tox_ini',
    content: string
): {
    signals: PytestBddDetectionSignal[];
    diagnostics: PytestBddConfigDiagnostic[];
} {
    const signals: PytestBddDetectionSignal[] = [];
    const diagnostics: PytestBddConfigDiagnostic[] = [];
    const lines = content.split(/\r?\n/);

    let currentSection = '';
    let currentKey = '';
    let recordedPytestSection = false;
    let recordedMalformed = false;

    const recordMalformed = (lineNumber: number, message: string) => {
        if (!recordedMalformed) {
            recordedMalformed = true;
            diagnostics.push({
                file,
                code: 'MALFORMED_CONFIG',
                severity: 'warning',
                line: lineNumber,
                message
            });
        }
    };

    const inspectRequirementValue = (lineVal: string, ctx: string) => {
        const pkg = extractPep508PackageName(lineVal);
        if (!pkg) {
            return;
        }
        if (PYTEST_BDD_PKG_NAME_RE.test(pkg)) {
            signals.push({
                kind: 'dependency',
                strength: 'strong',
                file,
                detail: `Declared '${pkg}' requirement in ${file} (${ctx})`
            });
        } else if (PLAIN_PYTEST_PKG_NAME_RE.test(pkg)) {
            signals.push({
                kind: 'plain_pytest',
                strength: 'plain_pytest',
                file,
                detail: `Declared plain 'pytest' requirement in ${file} (${ctx})`
            });
        }
    };

    for (let idx = 0; idx < lines.length; idx++) {
        const lineNum = idx + 1;
        const rawLine = lines[idx];
        const trimmed = rawLine.trim();
        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
            continue;
        }

        if (trimmed.startsWith('[')) {
            const match = /^\[([^\[\]]+)\]\s*(?:[#;].*)?$/.exec(trimmed);
            if (!match) {
                recordMalformed(lineNum, `Malformed INI section header at ${file}:${lineNum}.`);
                continue;
            }
            currentSection = match[1].trim().toLowerCase();
            currentKey = '';

            const isPytestTarget =
                (kind === 'pytest_ini' && currentSection === 'pytest') ||
                ((kind === 'setup_cfg' || kind === 'tox_ini') &&
                    (currentSection === 'tool:pytest' || currentSection === 'pytest'));
            if (isPytestTarget && !recordedPytestSection) {
                recordedPytestSection = true;
                signals.push({
                    kind: 'plain_pytest',
                    strength: 'plain_pytest',
                    file,
                    detail: `Found [${currentSection}] section in ${file}`
                });
            }
            continue;
        }

        // Indented continuation value line
        if (/^[ \t]+/.test(rawLine) && currentKey) {
            if (
                kind === 'setup_cfg' &&
                (currentSection === 'options' || currentSection === 'options.extras_require') &&
                (currentKey === 'install_requires' || currentSection === 'options.extras_require')
            ) {
                inspectRequirementValue(trimmed, `[${currentSection}].${currentKey}`);
            }
            continue;
        }

        const kvMatch = /^([^=:]+?)\s*[=:]\s*(.*)$/.exec(trimmed);
        if (!kvMatch) {
            recordMalformed(lineNum, `Malformed INI entry at ${file}:${lineNum}.`);
            continue;
        }

        const keyRaw = kvMatch[1].trim();
        const keyLower = keyRaw.toLowerCase();
        const valueRaw = kvMatch[2].trim();
        currentKey = keyLower;

        const inPytestSection =
            (kind === 'pytest_ini' && currentSection === 'pytest') ||
            ((kind === 'setup_cfg' || kind === 'tox_ini') &&
                (currentSection === 'tool:pytest' || currentSection === 'pytest'));

        if (inPytestSection) {
            if (keyLower === 'bdd_features_base_dir' || keyLower === 'bdd_features_base_url') {
                signals.push({
                    kind: 'config',
                    strength: 'strong',
                    file,
                    detail: `Configured '${keyRaw}' under [${currentSection}] in ${file}`
                });
            } else if (keyLower === 'addopts' && /(?:^|\s)-p\s+pytest_bdd\b/i.test(valueRaw)) {
                signals.push({
                    kind: 'config',
                    strength: 'strong',
                    file,
                    detail: `Enabled pytest_bdd plugin in addopts under [${currentSection}] in ${file}`
                });
            }
        }

        if (
            kind === 'setup_cfg' &&
            (currentSection === 'options' || currentSection === 'options.extras_require') &&
            valueRaw.length > 0
        ) {
            inspectRequirementValue(valueRaw, `[${currentSection}].${keyRaw}`);
        }
    }

    return { signals, diagnostics };
}

/**
 * Inspects a requirements or Pipfile text purely statically without fetching or
 * resolving remote/editable links.
 */
export function inspectRequirementsText(
    file: string,
    content: string
): PytestBddDetectionSignal[] {
    const signals: PytestBddDetectionSignal[] = [];
    const isPipfile = path.posix.basename(file.toLowerCase()) === 'pipfile';
    const lines = content.split(/\r?\n/);

    for (const rawLine of lines) {
        const cleaned = stripInlineCommentOutsideQuotes(rawLine).trim();
        if (!cleaned) {
            continue;
        }
        if (isPipfile) {
            const kv = /^([A-Za-z0-9_.-]+)\s*=/.exec(cleaned);
            if (!kv) {
                continue;
            }
            const pkg = kv[1];
            if (PYTEST_BDD_PKG_NAME_RE.test(pkg)) {
                signals.push({
                    kind: 'dependency',
                    strength: 'strong',
                    file,
                    detail: `Declared '${pkg}' dependency in ${file}`
                });
            } else if (PLAIN_PYTEST_PKG_NAME_RE.test(pkg)) {
                signals.push({
                    kind: 'plain_pytest',
                    strength: 'plain_pytest',
                    file,
                    detail: `Declared plain 'pytest' dependency in ${file}`
                });
            }
            continue;
        }

        if (/^(?:-r|--requirement|-e|--editable)\s+/.test(cleaned)) {
            signals.push({
                kind: 'dynamic_plugin',
                strength: 'uncertain',
                file,
                detail: `Indirect requirement reference in ${file} (${cleaned.split(/\s+/)[0]}) cannot be fully resolved without following external paths`
            });
            continue;
        }

        const pkg = extractPep508PackageName(cleaned);
        if (!pkg) {
            continue;
        }
        if (PYTEST_BDD_PKG_NAME_RE.test(pkg)) {
            signals.push({
                kind: 'dependency',
                strength: 'strong',
                file,
                detail: `Declared '${pkg}' requirement in ${file}`
            });
        } else if (PLAIN_PYTEST_PKG_NAME_RE.test(pkg)) {
            signals.push({
                kind: 'plain_pytest',
                strength: 'plain_pytest',
                file,
                detail: `Declared plain 'pytest' requirement in ${file}`
            });
        }
    }

    return signals;
}

/**
 * Strips Python comments and string literals (including triple-quoted docstrings)
 * while preserving line boundaries so static import scanning never triggers false
 * positives on commented-out code or docstrings.
 */
function stripPythonCommentsAndStrings(source: string): string {
    const out: string[] = [];
    let i = 0;
    const n = source.length;

    while (i < n) {
        const ch = source[i];

        // Comment until newline
        if (ch === '#') {
            while (i < n && source[i] !== '\n') {
                i++;
            }
            continue;
        }

        // String literal (single, double, or triple-quoted, with optional string prefix)
        if (ch === '\'' || ch === '"') {
            const triple = source.slice(i, i + 3);
            if (triple === '"""' || triple === '\'\'\'') {
                i += 3;
                out.push('""');
                while (i < n) {
                    if (source[i] === '\\') {
                        i += 2;
                        continue;
                    }
                    if (source.slice(i, i + 3) === triple) {
                        i += 3;
                        break;
                    }
                    if (source[i] === '\n') {
                        out.push('\n');
                    }
                    i++;
                }
                continue;
            }
            const quote = ch;
            i++;
            out.push('""');
            while (i < n && source[i] !== '\n') {
                if (source[i] === '\\') {
                    i += 2;
                    continue;
                }
                if (source[i] === quote) {
                    i++;
                    break;
                }
                i++;
            }
            continue;
        }

        out.push(ch);
        i++;
    }

    return out.join('');
}

/**
 * Inspects Python source code statically (zero execution, zero module import)
 * for `pytest_bdd` imports, `pytest-bdd` hooks, plain `pytest` imports, and
 * dynamic plugin/import expressions that remain uncertain.
 */
export function inspectPythonSourceForPytestBdd(
    file: string,
    source: string
): PytestBddDetectionSignal[] {
    const signals: PytestBddDetectionSignal[] = [];
    const stripped = stripPythonCommentsAndStrings(source);

    // 1. Direct static imports (`from pytest_bdd ...` or `import pytest_bdd`)
    const bddImportKind = hasStaticPythonImport(stripped, 'pytest_bdd');
    if (bddImportKind === 'from') {
        signals.push({
            kind: 'python_import',
            strength: 'strong',
            file,
            detail: `Found static 'from pytest_bdd import ...' in ${file}`
        });
    } else if (bddImportKind === 'import') {
        signals.push({
            kind: 'python_import',
            strength: 'strong',
            file,
            detail: `Found static 'import pytest_bdd' in ${file}`
        });
    }

    // 2. Indirect pytest-bdd lifecycle hook definition (e.g. `def pytest_bdd_apply_tag(...)`)
    if (/^[ \t]*def[ \t]+pytest_bdd_[A-Za-z0-9_]+\s*\(/m.test(stripped)) {
        signals.push({
            kind: 'hook_marker',
            strength: 'medium',
            file,
            detail: `Found pytest-bdd hook definition in ${file}`
        });
    }

    // 3. Literal vs dynamic `pytest_plugins` registration (inspect raw source for literal string vs dynamic expression)
    const rawNoComments = source.replace(/#[^\r\n]*/g, '');
    const pluginsMatch = /^[ \t]*pytest_plugins[ \t]*=[ \t]*([^\r\n]+)/m.exec(rawNoComments);
    if (pluginsMatch) {
        const rhs = pluginsMatch[1].trim();
        if (/["']pytest_bdd(?:\.[^"']+)?["']/.test(rhs)) {
            signals.push({
                kind: 'hook_marker',
                strength: 'medium',
                file,
                detail: `Found literal 'pytest_bdd' entry in pytest_plugins in ${file}`
            });
        } else if (!isStaticPytestPluginsRhs(rhs)) {
            signals.push({
                kind: 'dynamic_plugin',
                strength: 'uncertain',
                file,
                detail: `Dynamic pytest_plugins assignment in ${file} cannot be resolved statically`
            });
        }
    }

    // 4. Dynamic `importlib.import_module(...)` or `__import__(...)` mentioning pytest/bdd dynamically
    if (
        /\b(?:importlib\.import_module|__import__)\s*\(/.test(stripped) &&
        /\b(?:pytest_bdd|bdd|plugin)\b/i.test(rawNoComments)
    ) {
        signals.push({
            kind: 'dynamic_plugin',
            strength: 'uncertain',
            file,
            detail: `Dynamic Python import expression in ${file} remains uncertain without executing code`
        });
    }

    // 5. Plain pytest import (for distinguishing plain pytest projects)
    if (hasStaticPythonImport(stripped, 'pytest')) {
        signals.push({
            kind: 'plain_pytest',
            strength: 'plain_pytest',
            file,
            detail: `Found plain 'pytest' import in ${file}`
        });
    }

    return signals;
}

function createDiskFileReader(workspaceRootPath: string): StaticFileReader {
    return async (relativePath: string) => {
        const fullPath = path.join(workspaceRootPath, relativePath);
        const res = await readTextFileAsync(fullPath);
        if (res.ok) {
            return { ok: true, content: res.value };
        }
        return {
            ok: false,
            kind: res.kind,
            message: res.kind === 'missing' ? undefined : res.message
        };
    };
}

function prioritizePythonFiles(paths: readonly string[]): string[] {
    return [...paths].sort((a, b) => {
        const rank = (p: string): number => {
            const lower = p.toLowerCase();
            const base = path.posix.basename(lower);
            if (base === 'conftest.py') {
                return 0;
            }
            if (base.startsWith('test_') || base.endsWith('_test.py')) {
                return 1;
            }
            if (lower.includes('/tests/') || lower.startsWith('tests/')) {
                return 2;
            }
            return 3;
        };
        const ra = rank(a);
        const rb = rank(b);
        return ra !== rb ? ra - rb : a.localeCompare(b);
    });
}

/**
 * Performs non-blocking, zero-execution static detection of `pytest-bdd` over a
 * workspace's candidate relative paths.
 */
export async function detectPytestBddStatically(
    request: ProjectDetectionRequest,
    options: PytestBddStaticDetectionOptions = {}
): Promise<PytestBddStaticDetectionReport | undefined> {
    const override = request.explicitFrameworkOverride?.trim().toLowerCase();
    if (override === PYTEST_BDD_FRAMEWORK_ID) {
        const sig: PytestBddDetectionSignal = {
            kind: 'explicit_override',
            strength: 'explicit',
            file: '<configuration>',
            detail: 'Explicit framework override set to pytest-bdd'
        };
        return Object.freeze({
            frameworkId: PYTEST_BDD_FRAMEWORK_ID,
            detected: true,
            confidence: 'explicit',
            isPlainPytestOnly: false,
            hasDynamicOrUncertainEvidence: false,
            strongSignals: Object.freeze([sig]),
            mediumSignals: Object.freeze([]),
            uncertainSignals: Object.freeze([]),
            plainPytestSignals: Object.freeze([]),
            configDiagnostics: Object.freeze([]),
            reasons: Object.freeze([sig.detail]),
            scannedFileCount: 0
        });
    }

    const rawCandidates = request.candidateRelativePaths;
    if (!rawCandidates) {
        return undefined;
    }

    const readFile = options.readFile ?? (request.workspaceRootPath ? createDiskFileReader(request.workspaceRootPath) : undefined);
    if (!readFile) {
        return undefined;
    }

    const filteredCandidates = rawCandidates
        .map(normalizeRelPath)
        .filter(p => p.length > 0 && !isIgnoredStaticDetectionPath(p));

    const configFiles: Array<{ relPath: string; kind: 'pyproject' | 'pytest_ini' | 'setup_cfg' | 'tox_ini' }> = [];
    const requirementFiles: string[] = [];
    const pythonFiles: string[] = [];
    let hasFeatureFiles = false;

    for (const relPath of filteredCandidates) {
        if (relPath.toLowerCase().endsWith('.feature')) {
            hasFeatureFiles = true;
            continue;
        }
        const cfgKind = isPytestConfigFile(relPath);
        if (cfgKind) {
            configFiles.push({ relPath, kind: cfgKind });
            continue;
        }
        if (isSupportedRequirementsFile(relPath)) {
            requirementFiles.push(relPath);
            continue;
        }
        if (relPath.toLowerCase().endsWith('.py')) {
            pythonFiles.push(relPath);
        }
    }

    const strongSignals: PytestBddDetectionSignal[] = [];
    const mediumSignals: PytestBddDetectionSignal[] = [];
    const uncertainSignals: PytestBddDetectionSignal[] = [];
    const plainPytestSignals: PytestBddDetectionSignal[] = [];
    const configDiagnostics: PytestBddConfigDiagnostic[] = [];
    let scannedFileCount = 0;

    const pushSignal = (sig: PytestBddDetectionSignal) => {
        if (sig.strength === 'strong' || sig.strength === 'explicit') {
            strongSignals.push(sig);
        } else if (sig.strength === 'medium') {
            mediumSignals.push(sig);
        } else if (sig.strength === 'uncertain') {
            uncertainSignals.push(sig);
        } else {
            plainPytestSignals.push(sig);
        }
    };

    // 1. Inspect root pytest/Python config files (`pyproject.toml`, `pytest.ini`, `setup.cfg`, `tox.ini`)
    for (const cfg of configFiles) {
        const readRes = await readFile(cfg.relPath);
        if (!readRes.ok) {
            if (readRes.kind !== 'missing') {
                configDiagnostics.push({
                    file: cfg.relPath,
                    code: 'UNREADABLE_FILE',
                    severity: 'warning',
                    message: readRes.message || `Could not read ${cfg.relPath} (${readRes.kind}).`
                });
            }
            continue;
        }
        scannedFileCount++;
        if (readRes.content.length > MAX_CONFIG_FILE_CHARS) {
            configDiagnostics.push({
                file: cfg.relPath,
                code: 'FILE_TOO_LARGE',
                severity: 'warning',
                message: `Skipped static scan of ${cfg.relPath} because it exceeds ${MAX_CONFIG_FILE_CHARS} characters.`
            });
            continue;
        }
        const parsed = cfg.kind === 'pyproject'
            ? inspectPyprojectTomlText(cfg.relPath, readRes.content)
            : inspectIniConfigText(cfg.relPath, cfg.kind, readRes.content);
        for (const sig of parsed.signals) {
            pushSignal(sig);
        }
        configDiagnostics.push(...parsed.diagnostics);
    }

    // 2. Inspect supported requirement files
    for (const reqFile of requirementFiles.sort()) {
        const readRes = await readFile(reqFile);
        if (!readRes.ok) {
            if (readRes.kind !== 'missing') {
                configDiagnostics.push({
                    file: reqFile,
                    code: 'UNREADABLE_FILE',
                    severity: 'warning',
                    message: readRes.message || `Could not read ${reqFile} (${readRes.kind}).`
                });
            }
            continue;
        }
        scannedFileCount++;
        if (readRes.content.length > MAX_CONFIG_FILE_CHARS) {
            continue;
        }
        for (const sig of inspectRequirementsText(reqFile, readRes.content)) {
            pushSignal(sig);
        }
    }

    // 3. Inspect Python files statically (prioritizing conftest.py and test_*.py, bounded by cap)
    const maxPy = Math.max(1, options.maxPythonFiles ?? MAX_PYTHON_FILES_TO_SCAN);
    const prioritizedPy = prioritizePythonFiles(pythonFiles).slice(0, maxPy);
    for (const pyFile of prioritizedPy) {
        const readRes = await readFile(pyFile);
        if (!readRes.ok) {
            continue;
        }
        scannedFileCount++;
        if (readRes.content.length > MAX_PYTHON_FILE_CHARS) {
            continue;
        }
        for (const sig of inspectPythonSourceForPytestBdd(pyFile, readRes.content)) {
            pushSignal(sig);
        }
    }

    const hasStrong = strongSignals.length > 0;
    const hasMedium = mediumSignals.length > 0;
    const hasUncertain = uncertainSignals.length > 0;
    const hasPlainPytest = plainPytestSignals.length > 0;
    const hasConfigMalformed = configDiagnostics.some(d => d.code === 'MALFORMED_CONFIG');

    let detected = false;
    let confidence: DetectionConfidence = 'none';
    const reasons: string[] = [];

    if (hasStrong) {
        detected = true;
        confidence = 'high';
        for (const s of strongSignals) {
            reasons.push(s.detail);
        }
        for (const m of mediumSignals) {
            reasons.push(m.detail);
        }
    } else if (hasMedium) {
        detected = true;
        confidence = 'medium';
        for (const m of mediumSignals) {
            reasons.push(m.detail);
        }
    } else if (hasUncertain && (hasPlainPytest || hasFeatureFiles)) {
        // Dynamic plugins / indirect requirements remain explicitly uncertain ('low'),
        // so ownership resolution refuses to guess and prompts explicit selection.
        detected = true;
        confidence = 'low';
        for (const u of uncertainSignals) {
            reasons.push(u.detail);
        }
    } else if (hasConfigMalformed && hasFeatureFiles && hasPlainPytest) {
        detected = true;
        confidence = 'low';
        reasons.push('Malformed pytest configuration alongside .feature files leaves pytest-bdd detection uncertain.');
    }

    const isPlainPytestOnly = !hasStrong && !hasMedium && !hasUncertain && hasPlainPytest;

    return Object.freeze({
        frameworkId: PYTEST_BDD_FRAMEWORK_ID,
        detected,
        confidence,
        isPlainPytestOnly,
        hasDynamicOrUncertainEvidence: hasUncertain || hasConfigMalformed,
        strongSignals: Object.freeze(strongSignals),
        mediumSignals: Object.freeze(mediumSignals),
        uncertainSignals: Object.freeze(uncertainSignals),
        plainPytestSignals: Object.freeze(plainPytestSignals),
        configDiagnostics: Object.freeze(configDiagnostics),
        reasons: Object.freeze(reasons),
        scannedFileCount
    });
}

export function toProjectDetectionEvidence(
    report: PytestBddStaticDetectionReport
): ProjectDetectionEvidence {
    return Object.freeze({
        frameworkId: report.frameworkId,
        detected: report.detected,
        confidence: report.confidence,
        reasons: report.reasons
    });
}

/**
 * Creates a `ProjectDetectionContract` implementation backed by the pure,
 * zero-execution `detectPytestBddStatically` engine.
 */
export function createPytestBddStaticDetectionContract(
    options?: PytestBddStaticDetectionOptions
): ProjectDetectionContract {
    return {
        async detectProject(request) {
            const report = await detectPytestBddStatically(request, options);
            if (!report) {
                return unknownResult(
                    PYTEST_BDD_FRAMEWORK_ID,
                    'No workspace file inventory or root reader was supplied for static pytest-bdd detection.'
                );
            }
            return okResult(PYTEST_BDD_FRAMEWORK_ID, toProjectDetectionEvidence(report));
        }
    };
}

/**
 * Creates the static-detection-ready `FrameworkAdapter` for `pytest-bdd`.
 * Additional capabilities (static step analysis, trusted collection, runtime execution)
 * plug into this adapter in subsequent milestones without modifying UI or ownership layers.
 */
export function createPytestBddFrameworkAdapter(
    options?: PytestBddStaticDetectionOptions
): FrameworkAdapter {
    return {
        id: PYTEST_BDD_FRAMEWORK_ID,
        displayName: PYTEST_BDD_DISPLAY_NAME,
        capabilities: PYTEST_BDD_FRAMEWORK_CAPABILITIES,
        detection: createPytestBddStaticDetectionContract(options)
    };
}
