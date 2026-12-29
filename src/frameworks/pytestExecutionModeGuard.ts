import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { isResourceUriCaseSensitive } from '../utils/uriCanonicalizer';

/**
 * Pure, zero-execution guard detecting unsupported pytest plugins and
 * execution modes across CLI arguments, project configuration `addopts`
 * (`pytest.ini`, `.pytest.ini`, `pyproject.toml`, `tox.ini`, `setup.cfg`,
 * explicit `-c`/`--config-file`), `-o`/`--override-ini` overrides, and
 * `PYTEST_ADDOPTS`.
 *
 * Design & security invariants:
 * - Zero `vscode` imports (pure, linear-time, deterministic, directly unit-testable).
 * - Mandatory serial mode for `pytest-bdd`: rejects active parallel/xdist,
 *   forked, retry/rerun/repeat, and stateful selection-changing flags rather
 *   than producing misleading Test Explorer / Execution Inspector results.
 * - Never mutates user configuration files and never silently injects
 *   `-o addopts=` or `-n 0` to bypass project options.
 * - Honors explicit user serial opt-outs in CLI `additionalArguments`
 *   (such as `-n 0`, `--numprocesses=0`, `--dist=no`, `--reruns=0`,
 *   `-p no:xdist`, or explicit `-o addopts=...`) when overriding `addopts`.
 * - Preserves unrelated plugins and standard options (`pytest-cov`,
 *   `pytest-mock`, `pytest-timeout`, `pytest-html`, `pytest-asyncio`,
 *   `-v`, `-s`, `-k`, `-m`, `--tb`, `--maxfail`, etc.) with zero false positives.
 */

export type PytestUnsupportedModeCategory =
    | 'parallel_xdist'
    | 'retry_rerun'
    | 'selection_changing';

export type PytestOptionSource =
    | 'config_addopts'
    | 'env_pytest_addopts'
    | 'cli_override_ini'
    | 'cli_additional_arguments'
    | 'runtime_plugin';

export type PytestConfigFormat =
    | 'pytest_ini'
    | 'pyproject_toml'
    | 'tox_ini'
    | 'setup_cfg'
    | 'explicit';

export interface PytestUnsupportedModeFinding {
    readonly category: PytestUnsupportedModeCategory;
    readonly pluginOrFeature: string;
    readonly option: string;
    readonly source: PytestOptionSource;
    readonly sourceFile?: string;
    readonly reason: string;
    readonly guidance: string;
}

export interface PytestConfigAddoptsResult {
    readonly foundConfig: boolean;
    readonly configFile?: string;
    readonly configFormat?: PytestConfigFormat;
    readonly rawAddopts?: string;
    readonly tokens: readonly string[];
    readonly parseWarning?: string;
}

export interface PytestExecutionModeEvaluation {
    readonly supported: boolean;
    readonly mode: 'serial';
    readonly operation: 'run' | 'debug' | 'collect';
    readonly effectiveConfigFile?: string;
    readonly configAddoptsTokens: readonly string[];
    readonly envAddoptsTokens: readonly string[];
    readonly cliTokens: readonly string[];
    readonly findings: readonly PytestUnsupportedModeFinding[];
    readonly explicitUserOverrides: readonly string[];
    readonly configParseWarning?: string;
    readonly summaryMessage?: string;
    readonly guidance?: string;
}

export interface EvaluatePytestExecutionModeOptions {
    readonly operation: 'run' | 'debug' | 'collect';
    readonly cwd?: string;
    readonly configFile?: string;
    readonly additionalArguments?: readonly string[];
    readonly env?: Readonly<Record<string, string | undefined>>;
    /** Optional in-memory config override for deterministic unit tests. */
    readonly configContentOverride?: {
        readonly fileName: string;
        readonly content: string;
    };
    readonly readFileSync?: (filePath: string) => string | undefined;
    readonly existsSync?: (filePath: string) => boolean;
}

/**
 * Known pytest CLI flags that consume the immediately following argv token as
 * their option value (excluding the unsupported flags handled explicitly below).
 */
const HARMLESS_VALUE_FLAGS = new Set<string>([
    '-k',
    '-m',
    '-c',
    '--config-file',
    '-W',
    '--pythonwarnings',
    '--rootdir',
    '--basetemp',
    '--confcutdir',
    '--ignore',
    '--ignore-glob',
    '--deselect',
    '--tb',
    '--capture',
    '--show-capture',
    '--color',
    '--code-highlight',
    '--maxfail',
    '--durations',
    '--durations-min',
    '--junitxml',
    '--junit-prefix',
    '--log-level',
    '--log-format',
    '--log-date-format',
    '--log-cli-level',
    '--log-cli-format',
    '--log-cli-date-format',
    '--log-file',
    '--log-file-level',
    '--log-file-format',
    '--log-file-date-format',
    '--lfnf',
    '--last-failed-no-failures',
    '--verbosity',
    '--assert',
    '--import-mode',
    '--doctest-glob',
    '--doctest-report',
    '--timeout',
    '--timeout-method',
    '--cov',
    '--cov-report',
    '--cov-config',
    '--cov-fail-under',
    '--html',
    '-r',
    '--pastebin',
    '--result-log',
    '--gherkin-terminal-reporter',
    '--cucumberjson',
    '--cucumberjson-expanded',
    '--generate-missing',
    '--feature'
]);

/**
 * Known pytest execution-mode plugins whose mere installation is advisory
 * (compatible when running serially), surfaced in readiness summaries without
 * blocking serial runs.
 */
export const ADVISORY_EXECUTION_MODE_PLUGINS: readonly string[] = Object.freeze([
    'pytest-xdist',
    'pytest-forked',
    'pytest-rerunfailures',
    'flaky',
    'pytest-retry',
    'pytest-repeat',
    'pytest-split',
    'pytest-shard',
    'pytest-testmon',
    'pytest-picked'
]);

/**
 * Linear-time shlex-style tokenizer for pytest `addopts` / `PYTEST_ADDOPTS`
 * strings. Supports single quotes, double quotes, and backslash escapes.
 */
export function tokenizePytestOptionString(raw: string): readonly string[] {
    if (!raw || !raw.trim()) {
        return Object.freeze([]);
    }
    const tokens: string[] = [];
    let current = '';
    let hasToken = false;
    let inSingle = false;
    let inDouble = false;
    let escaped = false;

    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (escaped) {
            current += ch;
            hasToken = true;
            escaped = false;
            continue;
        }
        if (inSingle) {
            if (ch === '\'') {
                inSingle = false;
            } else {
                current += ch;
            }
            hasToken = true;
            continue;
        }
        if (inDouble) {
            if (ch === '\\' && i + 1 < raw.length && (raw[i + 1] === '"' || raw[i + 1] === '\\')) {
                escaped = true;
            } else if (ch === '"') {
                inDouble = false;
            } else {
                current += ch;
            }
            hasToken = true;
            continue;
        }
        if (ch === '\\' && i + 1 < raw.length && /[\s'"\\]/.test(raw[i + 1])) {
            escaped = true;
            hasToken = true;
            continue;
        }
        if (ch === '\'') {
            inSingle = true;
            hasToken = true;
            continue;
        }
        if (ch === '"') {
            inDouble = true;
            hasToken = true;
            continue;
        }
        if (/\s/.test(ch)) {
            if (hasToken) {
                tokens.push(current);
                current = '';
                hasToken = false;
            }
            continue;
        }
        current += ch;
        hasToken = true;
    }

    if (hasToken) {
        tokens.push(current);
    }
    return Object.freeze(tokens);
}

function stripTomlCommentOutsideQuotes(line: string): string {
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

function parseTomlSectionHeader(trimmedLine: string): string | undefined {
    if (!trimmedLine.startsWith('[') || !trimmedLine.endsWith(']')) {
        return undefined;
    }
    const isArrayTable = trimmedLine.startsWith('[[') && trimmedLine.endsWith(']]');
    const inner = (isArrayTable ? trimmedLine.slice(2, -2) : trimmedLine.slice(1, -1)).trim();
    if (!inner) {
        return undefined;
    }
    return inner
        .split('.')
        .map(seg => seg.trim().replace(/^["']|["']$/g, '').toLowerCase())
        .join('.');
}

function unescapeTomlBasicString(raw: string): string {
    let out = '';
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (ch === '\\' && i + 1 < raw.length) {
            const next = raw[i + 1];
            i++;
            if (next === 'n') {
                out += '\n';
            } else if (next === 'r') {
                out += '\r';
            } else if (next === 't') {
                out += '\t';
            } else if (next === '"') {
                out += '"';
            } else if (next === '\\') {
                out += '\\';
            } else {
                out += next;
            }
        } else {
            out += ch;
        }
    }
    return out;
}

function parseTomlStringArray(rawArray: string): { readonly ok: true; readonly items: readonly string[] } | { readonly ok: false } {
    const trimmed = rawArray.trim();
    if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) {
        return { ok: false };
    }
    const inner = trimmed.slice(1, -1);
    const items: string[] = [];
    let i = 0;
    while (i < inner.length) {
        while (i < inner.length && /[\s,]/.test(inner[i])) {
            i++;
        }
        if (i >= inner.length) {
            break;
        }
        if (inner[i] === '#') {
            while (i < inner.length && inner[i] !== '\n') {
                i++;
            }
            continue;
        }
        const quote = inner[i];
        if (quote !== '"' && quote !== '\'') {
            return { ok: false };
        }
        i++;
        const start = i;
        let escaped = false;
        let closed = false;
        while (i < inner.length) {
            const ch = inner[i];
            if (quote === '"' && escaped) {
                escaped = false;
                i++;
                continue;
            }
            if (quote === '"' && ch === '\\') {
                escaped = true;
                i++;
                continue;
            }
            if (ch === quote) {
                const rawVal = inner.slice(start, i);
                items.push(quote === '"' ? unescapeTomlBasicString(rawVal) : rawVal);
                i++;
                closed = true;
                break;
            }
            i++;
        }
        if (!closed) {
            return { ok: false };
        }
    }
    return { ok: true, items: Object.freeze(items) };
}

function extractAddoptsFromToml(
    fileName: string,
    content: string,
    configFormat: PytestConfigFormat
): PytestConfigAddoptsResult {
    const lines = content.split(/\r?\n/);
    let currentSection = '';
    let foundPytestSection = false;

    for (let i = 0; i < lines.length; i++) {
        const rawLine = lines[i];
        const trimmed = stripTomlCommentOutsideQuotes(rawLine).trim();
        if (!trimmed) {
            continue;
        }
        const sec = parseTomlSectionHeader(trimmed);
        if (sec !== undefined) {
            currentSection = sec;
            if (sec === 'tool.pytest.ini_options' || sec === 'tool.pytest') {
                foundPytestSection = true;
            }
            continue;
        }
        if (currentSection !== 'tool.pytest.ini_options' && currentSection !== 'tool.pytest') {
            continue;
        }

        const eqIdx = trimmed.indexOf('=');
        if (eqIdx === -1) {
            continue;
        }
        const key = trimmed.slice(0, eqIdx).trim().replace(/^["']|["']$/g, '').toLowerCase();
        if (key !== 'addopts') {
            continue;
        }

        const rawAfterEq = rawLine.slice(rawLine.indexOf('=') + 1).trim();

        // Triple-quoted multiline string (`"""..."""` or `'''...'''`)
        if (rawAfterEq.startsWith('"""') || rawAfterEq.startsWith('\'\'\'')) {
            const delim = rawAfterEq.slice(0, 3);
            let rest = rawAfterEq.slice(3);
            const closeIdx = rest.indexOf(delim);
            if (closeIdx !== -1) {
                const body = rest.slice(0, closeIdx);
                const val = delim === '"""' ? unescapeTomlBasicString(body) : body;
                return {
                    foundConfig: true,
                    configFile: fileName,
                    configFormat,
                    rawAddopts: val,
                    tokens: tokenizePytestOptionString(val)
                };
            }
            const parts = [rest];
            let closed = false;
            for (let j = i + 1; j < lines.length; j++) {
                const idx = lines[j].indexOf(delim);
                if (idx !== -1) {
                    parts.push(lines[j].slice(0, idx));
                    closed = true;
                    break;
                }
                parts.push(lines[j]);
            }
            if (!closed) {
                return {
                    foundConfig: true,
                    configFile: fileName,
                    configFormat,
                    tokens: Object.freeze([]),
                    parseWarning: `Unclosed multiline addopts string in ${fileName}.`
                };
            }
            const combined = parts.join('\n');
            const val = delim === '"""' ? unescapeTomlBasicString(combined) : combined;
            return {
                foundConfig: true,
                configFile: fileName,
                configFormat,
                rawAddopts: val,
                tokens: tokenizePytestOptionString(val)
            };
        }

        // Single-line string (`"..."` or `'...'`)
        const cleanedVal = stripTomlCommentOutsideQuotes(rawAfterEq).trim();
        if (
            (cleanedVal.startsWith('"') && cleanedVal.endsWith('"') && cleanedVal.length >= 2) ||
            (cleanedVal.startsWith('\'') && cleanedVal.endsWith('\'') && cleanedVal.length >= 2)
        ) {
            const inner = cleanedVal.slice(1, -1);
            const val = cleanedVal.startsWith('"') ? unescapeTomlBasicString(inner) : inner;
            return {
                foundConfig: true,
                configFile: fileName,
                configFormat,
                rawAddopts: val,
                tokens: tokenizePytestOptionString(val)
            };
        }

        // Array (`["-n", "auto"]`, possibly spanning multiple lines)
        if (rawAfterEq.startsWith('[')) {
            const acc = [stripTomlCommentOutsideQuotes(rawAfterEq)];
            let joined = acc.join('\n').trim();
            let j = i;
            while (!joined.endsWith(']') && j + 1 < lines.length) {
                j++;
                acc.push(stripTomlCommentOutsideQuotes(lines[j]));
                joined = acc.join('\n').trim();
            }
            const parsed = parseTomlStringArray(joined);
            if (!parsed.ok) {
                return {
                    foundConfig: true,
                    configFile: fileName,
                    configFormat,
                    tokens: Object.freeze([]),
                    parseWarning: `Could not parse TOML addopts array in ${fileName}.`
                };
            }
            return {
                foundConfig: true,
                configFile: fileName,
                configFormat,
                rawAddopts: parsed.items.join(' '),
                tokens: parsed.items
            };
        }

        return {
            foundConfig: true,
            configFile: fileName,
            configFormat,
            tokens: Object.freeze([]),
            parseWarning: `Unrecognized addopts syntax in ${fileName}.`
        };
    }

    return {
        foundConfig: foundPytestSection,
        ...(foundPytestSection ? { configFile: fileName, configFormat } : {}),
        tokens: Object.freeze([])
    };
}

function extractAddoptsFromIni(
    fileName: string,
    content: string,
    allowedSections: readonly string[],
    configFormat: PytestConfigFormat,
    alwaysMatchFile: boolean
): PytestConfigAddoptsResult {
    const lines = content.split(/\r?\n/);
    const allowedSet = new Set(allowedSections.map(s => s.toLowerCase()));
    let currentSection = '';
    let foundPytestSection = alwaysMatchFile;
    let collectingAddopts = false;
    const addoptsLines: string[] = [];

    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const trimmed = line.trim();

        // Indented continuation line of an active `addopts =` value
        if (collectingAddopts) {
            if (!trimmed) {
                continue;
            }
            if (/^[ \t]/.test(line)) {
                if (!trimmed.startsWith('#') && !trimmed.startsWith(';')) {
                    addoptsLines.push(trimmed);
                }
                continue;
            }
            collectingAddopts = false;
        }

        if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith(';')) {
            continue;
        }

        if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
            currentSection = trimmed.slice(1, -1).trim().toLowerCase();
            if (allowedSet.has(currentSection)) {
                foundPytestSection = true;
            }
            continue;
        }

        if (!allowedSet.has(currentSection)) {
            continue;
        }

        const sepMatch = /^([A-Za-z0-9_.-]+)\s*[:=]\s*(.*)$/.exec(trimmed);
        if (!sepMatch) {
            continue;
        }
        const key = sepMatch[1].toLowerCase();
        if (key === 'addopts') {
            collectingAddopts = true;
            const firstVal = sepMatch[2].trim();
            if (firstVal && !firstVal.startsWith('#') && !firstVal.startsWith(';')) {
                addoptsLines.push(firstVal);
            }
        }
    }

    const rawAddopts = addoptsLines.join(' ').trim();
    return {
        foundConfig: foundPytestSection,
        ...(foundPytestSection ? { configFile: fileName, configFormat } : {}),
        ...(rawAddopts ? { rawAddopts } : {}),
        tokens: rawAddopts ? tokenizePytestOptionString(rawAddopts) : Object.freeze([])
    };
}

/**
 * Pure extractor reading `addopts` from raw `pytest.ini`, `.pytest.ini`,
 * `pyproject.toml`, `tox.ini`, `setup.cfg`, or explicit `-c` config content.
 */
export function extractPytestAddoptsFromContent(
    fileName: string,
    content: string,
    isExplicitConfig: boolean = false
): PytestConfigAddoptsResult {
    const base = path.basename(fileName).toLowerCase();
    if (base === 'pyproject.toml' || base.endsWith('.toml')) {
        return extractAddoptsFromToml(
            fileName,
            content,
            isExplicitConfig ? 'explicit' : 'pyproject_toml'
        );
    }
    if (base === 'pytest.ini' || base === '.pytest.ini') {
        return extractAddoptsFromIni(
            fileName,
            content,
            ['pytest'],
            isExplicitConfig ? 'explicit' : 'pytest_ini',
            true
        );
    }
    if (base === 'tox.ini') {
        return extractAddoptsFromIni(
            fileName,
            content,
            ['pytest'],
            isExplicitConfig ? 'explicit' : 'tox_ini',
            isExplicitConfig
        );
    }
    if (base === 'setup.cfg') {
        return extractAddoptsFromIni(
            fileName,
            content,
            ['tool:pytest'],
            isExplicitConfig ? 'explicit' : 'setup_cfg',
            isExplicitConfig
        );
    }
    return extractAddoptsFromIni(
        fileName,
        content,
        ['pytest', 'tool:pytest'],
        'explicit',
        true
    );
}

/**
 * Discovers the active pytest configuration file in `cwd` using official pytest
 * precedence (`-c` > `pytest.ini` > `.pytest.ini` > `pyproject.toml` [with pytest table]
 * > `tox.ini` [with `[pytest]`] > `setup.cfg` [with `[tool:pytest]`]) and extracts
 * its `addopts` tokens without mutating any file.
 */
const MAX_PYTEST_CONFIG_FILE_BYTES = 512 * 1024;
const PYTEST_CONFIG_CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;

function isPathContainedInCwd(candidate: string, cwd: string): boolean {
    const resolvedCwd = path.resolve(cwd);
    const resolvedCand = path.resolve(candidate);
    const caseSensitive = isResourceUriCaseSensitive(pathToFileURL(resolvedCwd).toString());
    const normCwd = caseSensitive ? resolvedCwd : resolvedCwd.toLowerCase();
    const normCand = caseSensitive ? resolvedCand : resolvedCand.toLowerCase();
    const rel = path.relative(normCwd, normCand);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function readBoundedConfigFileSync(filePath: string, cwdBoundary?: string): { readonly ok: true; readonly content: string } | { readonly ok: false; readonly warning?: string } {
    try {
        const lstat = fs.lstatSync(filePath);
        if (lstat.isDirectory()) {
            return { ok: false, warning: `Ignored pytest config path pointing to a directory: ${path.basename(filePath)}` };
        }
        if (cwdBoundary) {
            const realRoot = fs.realpathSync(path.resolve(cwdBoundary));
            const realTarget = fs.realpathSync(filePath);
            if (!isPathContainedInCwd(realTarget, realRoot)) {
                return { ok: false, warning: `Refused to read pytest config outside project boundary: ${path.basename(filePath)}` };
            }
        }
        const stat = fs.statSync(filePath);
        if (!stat.isFile()) {
            return { ok: false };
        }
        if (stat.size > MAX_PYTEST_CONFIG_FILE_BYTES) {
            return {
                ok: false,
                warning: `Pytest config file ${path.basename(filePath)} exceeded the ${MAX_PYTEST_CONFIG_FILE_BYTES}-byte safety limit and was skipped.`
            };
        }
        return { ok: true, content: fs.readFileSync(filePath, 'utf8') };
    } catch (err: unknown) {
        const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code ?? '') : '';
        if (code === 'ENOENT' || code === 'ENOTDIR') {
            return { ok: false };
        }
        return {
            ok: false,
            warning: `Unable to read pytest config file ${path.basename(filePath)} (${code || 'IO_ERROR'}). Check file permissions.`
        };
    }
}

export function discoverAndReadPytestConfigAddopts(options: {
    readonly cwd?: string;
    readonly explicitConfigFile?: string;
    readonly readFileSync?: (filePath: string) => string | undefined;
    readonly existsSync?: (filePath: string) => boolean;
}): PytestConfigAddoptsResult {
    const existsFn =
        options.existsSync ??
        ((p: string) => {
            try {
                return fs.existsSync(p) && fs.statSync(p).isFile();
            } catch {
                return false;
            }
        });
    const customRead = options.readFileSync;

    if (options.explicitConfigFile && options.explicitConfigFile.trim()) {
        const rawPath = options.explicitConfigFile.trim();
        if (PYTEST_CONFIG_CONTROL_CHAR_RE.test(rawPath)) {
            return {
                foundConfig: false,
                configFormat: 'explicit',
                tokens: Object.freeze([]),
                parseWarning: 'Rejected explicit pytest config path containing control characters.'
            };
        }
        const resolved =
            path.isAbsolute(rawPath) || !options.cwd
                ? rawPath
                : path.resolve(options.cwd, rawPath);
        if (!existsFn(resolved)) {
            return {
                foundConfig: false,
                configFile: resolved,
                configFormat: 'explicit',
                tokens: Object.freeze([])
            };
        }
        if (customRead) {
            const content = customRead(resolved);
            if (content === undefined) {
                return {
                    foundConfig: true,
                    configFile: resolved,
                    configFormat: 'explicit',
                    tokens: Object.freeze([]),
                    parseWarning: `Could not read explicit pytest config file: ${resolved}`
                };
            }
            return extractPytestAddoptsFromContent(resolved, content, true);
        }
        const readRes = readBoundedConfigFileSync(resolved, options.cwd);
        if (!readRes.ok) {
            return {
                foundConfig: true,
                configFile: resolved,
                configFormat: 'explicit',
                tokens: Object.freeze([]),
                parseWarning: readRes.warning ?? `Could not read explicit pytest config file: ${path.basename(resolved)}`
            };
        }
        return extractPytestAddoptsFromContent(resolved, readRes.content, true);
    }

    if (!options.cwd || !options.cwd.trim()) {
        return { foundConfig: false, tokens: Object.freeze([]) };
    }

    const candidates: ReadonlyArray<string> = [
        'pytest.ini',
        '.pytest.ini',
        'pyproject.toml',
        'tox.ini',
        'setup.cfg'
    ];

    for (const rel of candidates) {
        const full = path.join(options.cwd, rel);
        if (!existsFn(full)) {
            continue;
        }
        let content: string | undefined;
        if (customRead) {
            content = customRead(full);
        } else {
            const readRes = readBoundedConfigFileSync(full, options.cwd);
            if (!readRes.ok) {
                if (readRes.warning) {
                    return {
                        foundConfig: true,
                        configFile: rel,
                        tokens: Object.freeze([]),
                        parseWarning: readRes.warning
                    };
                }
                continue;
            }
            content = readRes.content;
        }
        if (content === undefined) {
            continue;
        }
        const extracted = extractPytestAddoptsFromContent(rel, content, false);
        if (extracted.foundConfig) {
            return {
                ...extracted,
                configFile: rel
            };
        }
    }

    return { foundConfig: false, tokens: Object.freeze([]) };
}

interface CliPreScanResult {
    readonly explicitConfigFile?: string;
    readonly addoptsOverrideValue?: string;
    readonly hasAddoptsOverride: boolean;
}

function preScanCliOverrides(cliArgs: readonly string[]): CliPreScanResult {
    let explicitConfigFile: string | undefined;
    let addoptsOverrideValue: string | undefined;
    let hasAddoptsOverride = false;

    for (let i = 0; i < cliArgs.length; i++) {
        const token = String(cliArgs[i] ?? '').trim();
        if (!token) {
            continue;
        }
        if (token === '--') {
            break;
        }
        if ((token === '-c' || token === '--config-file') && i + 1 < cliArgs.length) {
            const val = String(cliArgs[i + 1] ?? '').trim();
            if (val) {
                explicitConfigFile = val;
            }
            i++;
            continue;
        }
        if (token.startsWith('-c=')) {
            const val = token.slice(3).trim();
            if (val) {
                explicitConfigFile = val;
            }
            continue;
        }
        if (token.startsWith('--config-file=')) {
            const val = token.slice('--config-file='.length).trim();
            if (val) {
                explicitConfigFile = val;
            }
            continue;
        }
        if ((token === '-o' || token === '--override-ini') && i + 1 < cliArgs.length) {
            const expr = String(cliArgs[i + 1] ?? '').trim();
            const match = /^addopts\s*=(.*)$/i.exec(expr);
            if (match) {
                hasAddoptsOverride = true;
                addoptsOverrideValue = match[1].trim();
            }
            i++;
            continue;
        }
        if (token.startsWith('-o=') || token.startsWith('--override-ini=')) {
            const expr = token.slice(token.indexOf('=') + 1).trim();
            const match = /^addopts\s*=(.*)$/i.exec(expr);
            if (match) {
                hasAddoptsOverride = true;
                addoptsOverrideValue = match[1].trim();
            }
            continue;
        }
    }

    return {
        ...(explicitConfigFile ? { explicitConfigFile } : {}),
        ...(hasAddoptsOverride ? { addoptsOverrideValue } : {}),
        hasAddoptsOverride
    };
}

function isZeroIntegerString(val: string | undefined): boolean {
    if (!val) {
        return false;
    }
    return /^0+$/.test(val.trim());
}

function isOneOrZeroIntegerString(val: string | undefined): boolean {
    if (!val) {
        return false;
    }
    const trimmed = val.trim();
    return /^0+$/.test(trimmed) || /^0*1$/.test(trimmed);
}

interface MutableFindingEntry {
    readonly key: string;
    readonly pluginGroup:
        | 'xdist'
        | 'forked'
        | 'rerunfailures'
        | 'pytest_retry'
        | 'flaky'
        | 'repeat'
        | 'cache_selection'
        | 'picked'
        | 'testmon'
        | 'shard'
        | 'split';
    readonly finding: PytestUnsupportedModeFinding;
}

function describeSource(source: PytestOptionSource, sourceFile?: string): string {
    switch (source) {
        case 'config_addopts':
            return sourceFile ? `${sourceFile} (addopts)` : 'project config (addopts)';
        case 'env_pytest_addopts':
            return 'PYTEST_ADDOPTS environment variable';
        case 'cli_override_ini':
            return 'CLI -o addopts override';
        case 'cli_additional_arguments':
            return 'gherkinPowerTools.pytest.additionalArguments';
        case 'runtime_plugin':
            return 'active runtime pytest plugin';
    }
}

function scanTokenStream(
    tokens: readonly string[],
    source: PytestOptionSource,
    sourceFile: string | undefined,
    activeFindings: MutableFindingEntry[],
    explicitUserOverrides: string[]
): void {
    const removeByGroup = (group: MutableFindingEntry['pluginGroup'], overrideLabel: string) => {
        const before = activeFindings.length;
        for (let idx = activeFindings.length - 1; idx >= 0; idx--) {
            if (activeFindings[idx].pluginGroup === group) {
                activeFindings.splice(idx, 1);
            }
        }
        if (source === 'cli_additional_arguments' || before > activeFindings.length) {
            if (!explicitUserOverrides.includes(overrideLabel)) {
                explicitUserOverrides.push(overrideLabel);
            }
        }
    };

    const addFinding = (
        key: string,
        pluginGroup: MutableFindingEntry['pluginGroup'],
        finding: PytestUnsupportedModeFinding
    ) => {
        const existingIdx = activeFindings.findIndex(e => e.key === key);
        if (existingIdx !== -1) {
            activeFindings[existingIdx] = { key, pluginGroup, finding };
        } else {
            activeFindings.push({ key, pluginGroup, finding });
        }
    };

    const srcLabel = describeSource(source, sourceFile);

    for (let i = 0; i < tokens.length; i++) {
        const raw = String(tokens[i] ?? '').trim();
        if (!raw) {
            continue;
        }
        if (raw === '--') {
            break;
        }

        // Handle `-o` / `--override-ini` value consumption so `addopts=...` isn't re-parsed raw
        if (raw === '-o' || raw === '--override-ini') {
            i++;
            continue;
        }
        if (raw.startsWith('-o=') || raw.startsWith('--override-ini=')) {
            continue;
        }

        // Handle `-p <plugin>` / `-p<plugin>`
        if (raw === '-p' || (raw.startsWith('-p') && raw.length > 2 && !raw.startsWith('--'))) {
            let pluginSpec = '';
            let optDisplay = raw;
            if (raw === '-p') {
                if (i + 1 < tokens.length) {
                    pluginSpec = String(tokens[i + 1] ?? '').trim();
                    optDisplay = `-p ${pluginSpec}`;
                    i++;
                }
            } else {
                pluginSpec = raw.slice(2).trim();
            }
            const lowerSpec = pluginSpec.toLowerCase();
            if (lowerSpec === 'no:xdist') {
                removeByGroup('xdist', optDisplay);
                continue;
            }
            if (lowerSpec === 'no:forked') {
                removeByGroup('forked', optDisplay);
                continue;
            }
            if (lowerSpec === 'no:rerunfailures' || lowerSpec === 'no:pytest_rerunfailures') {
                removeByGroup('rerunfailures', optDisplay);
                continue;
            }
            if (lowerSpec === 'no:flaky') {
                removeByGroup('flaky', optDisplay);
                continue;
            }
            if (lowerSpec === 'no:pytest_retry' || lowerSpec === 'no:retry') {
                removeByGroup('pytest_retry', optDisplay);
                continue;
            }
            if (lowerSpec === 'no:repeat' || lowerSpec === 'no:pytest_repeat') {
                removeByGroup('repeat', optDisplay);
                continue;
            }
            if (lowerSpec === 'no:testmon') {
                removeByGroup('testmon', optDisplay);
                continue;
            }
            if (lowerSpec === 'no:picked') {
                removeByGroup('picked', optDisplay);
                continue;
            }
            if (lowerSpec === 'no:shard' || lowerSpec === 'no:pytest_shard') {
                removeByGroup('shard', optDisplay);
                continue;
            }
            if (lowerSpec === 'no:split' || lowerSpec === 'no:pytest_split') {
                removeByGroup('split', optDisplay);
                continue;
            }
            if (lowerSpec === 'xdist' || lowerSpec.startsWith('xdist.')) {
                addFinding('xdist:plugin', 'xdist', {
                    category: 'parallel_xdist',
                    pluginOrFeature: 'pytest-xdist',
                    option: optDisplay,
                    source,
                    ...(sourceFile ? { sourceFile } : {}),
                    reason: `Explicit pytest-xdist plugin loading (${optDisplay}) detected in ${srcLabel}.`,
                    guidance: 'Remove `-p xdist` or pass `-p no:xdist` for serial execution.'
                });
                continue;
            }
            if (lowerSpec === 'rerunfailures' || lowerSpec === 'pytest_rerunfailures') {
                addFinding('rerunfailures:plugin', 'rerunfailures', {
                    category: 'retry_rerun',
                    pluginOrFeature: 'pytest-rerunfailures',
                    option: optDisplay,
                    source,
                    ...(sourceFile ? { sourceFile } : {}),
                    reason: `Explicit retry plugin (${optDisplay}) detected in ${srcLabel}.`,
                    guidance: 'Remove retry plugin options or disable retries explicitly for serial BDD execution.'
                });
                continue;
            }
            if (lowerSpec === 'flaky') {
                addFinding('flaky:plugin', 'flaky', {
                    category: 'retry_rerun',
                    pluginOrFeature: 'flaky',
                    option: optDisplay,
                    source,
                    ...(sourceFile ? { sourceFile } : {}),
                    reason: `Explicit flaky retry plugin (${optDisplay}) detected in ${srcLabel}.`,
                    guidance: 'Remove `-p flaky` or pass `-p no:flaky` for deterministic serial execution.'
                });
                continue;
            }
            if (lowerSpec === 'pytest_retry' || lowerSpec === 'retry') {
                addFinding('pytest_retry:plugin', 'pytest_retry', {
                    category: 'retry_rerun',
                    pluginOrFeature: 'pytest-retry',
                    option: optDisplay,
                    source,
                    ...(sourceFile ? { sourceFile } : {}),
                    reason: `Explicit retry plugin (${optDisplay}) detected in ${srcLabel}.`,
                    guidance: 'Remove `-p pytest_retry` or disable retries (`--retries=0`) for serial execution.'
                });
                continue;
            }
            if (lowerSpec === 'repeat' || lowerSpec === 'pytest_repeat') {
                addFinding('repeat:plugin', 'repeat', {
                    category: 'retry_rerun',
                    pluginOrFeature: 'pytest-repeat',
                    option: optDisplay,
                    source,
                    ...(sourceFile ? { sourceFile } : {}),
                    reason: `Explicit repeat plugin (${optDisplay}) detected in ${srcLabel}.`,
                    guidance: 'Remove `-p repeat` or pass `--count=1` for single-pass serial execution.'
                });
                continue;
            }
            if (lowerSpec === 'testmon') {
                addFinding('testmon:plugin', 'testmon', {
                    category: 'selection_changing',
                    pluginOrFeature: 'pytest-testmon',
                    option: optDisplay,
                    source,
                    ...(sourceFile ? { sourceFile } : {}),
                    reason: `Selection-changing plugin (${optDisplay}) detected in ${srcLabel}.`,
                    guidance: 'Disable testmon (`-p no:testmon`) so exact collected pytest-bdd nodeids are not silently dropped.'
                });
                continue;
            }
            if (lowerSpec === 'picked') {
                addFinding('picked:plugin', 'picked', {
                    category: 'selection_changing',
                    pluginOrFeature: 'pytest-picked',
                    option: optDisplay,
                    source,
                    ...(sourceFile ? { sourceFile } : {}),
                    reason: `Selection-changing plugin (${optDisplay}) detected in ${srcLabel}.`,
                    guidance: 'Disable pytest-picked (`-p no:picked`) so exact selected pytest-bdd nodeids run reliably.'
                });
                continue;
            }
            if (lowerSpec === 'shard' || lowerSpec === 'pytest_shard') {
                addFinding('shard:plugin', 'shard', {
                    category: 'selection_changing',
                    pluginOrFeature: 'pytest-shard',
                    option: optDisplay,
                    source,
                    ...(sourceFile ? { sourceFile } : {}),
                    reason: `Sharding plugin (${optDisplay}) detected in ${srcLabel}.`,
                    guidance: 'Remove pytest-shard options so selected BDD scenarios are not dropped.'
                });
                continue;
            }
            if (lowerSpec === 'split' || lowerSpec === 'pytest_split') {
                addFinding('split:plugin', 'split', {
                    category: 'selection_changing',
                    pluginOrFeature: 'pytest-split',
                    option: optDisplay,
                    source,
                    ...(sourceFile ? { sourceFile } : {}),
                    reason: `Splitting plugin (${optDisplay}) detected in ${srcLabel}.`,
                    guidance: 'Remove pytest-split options so selected BDD scenarios are not dropped.'
                });
                continue;
            }
            // Unrelated plugins (e.g. `-p asyncio`, `-p pytest_cov`, `-p no:cacheprovider`) are allowed.
            continue;
        }

        // --- Parallel / xdist options ---
        if (
            raw === '-n' ||
            raw.startsWith('-n=') ||
            (raw.startsWith('-n') && !raw.startsWith('--') && raw.length > 2) ||
            raw === '--numprocesses' ||
            raw.startsWith('--numprocesses=')
        ) {
            let val: string | undefined;
            let optDisplay = raw;
            if (raw === '-n' || raw === '--numprocesses') {
                if (i + 1 < tokens.length) {
                    val = String(tokens[i + 1] ?? '').trim();
                    optDisplay = `${raw} ${val}`;
                    i++;
                }
            } else if (raw.includes('=')) {
                val = raw.slice(raw.indexOf('=') + 1).trim();
            } else {
                val = raw.slice(2).trim();
            }

            if (isZeroIntegerString(val)) {
                removeByGroup('xdist', optDisplay);
            } else {
                addFinding('xdist:numprocesses', 'xdist', {
                    category: 'parallel_xdist',
                    pluginOrFeature: 'pytest-xdist',
                    option: optDisplay,
                    source,
                    ...(sourceFile ? { sourceFile } : {}),
                    reason: `Parallel pytest-xdist worker option (${optDisplay}) detected in ${srcLabel}.`,
                    guidance:
                        'Serial execution is required for deterministic pytest-bdd event streaming and debugging. ' +
                        'Remove `-n` / `--numprocesses`, configure a serial `gherkinPowerTools.pytest.configFile`, or explicitly override with `-n 0` or `-p no:xdist` in `gherkinPowerTools.pytest.additionalArguments`.'
                });
            }
            continue;
        }

        if (raw === '--dist' || raw.startsWith('--dist=')) {
            let val: string | undefined;
            let optDisplay = raw;
            if (raw === '--dist' && i + 1 < tokens.length) {
                val = String(tokens[i + 1] ?? '').trim();
                optDisplay = `--dist ${val}`;
                i++;
            } else if (raw.includes('=')) {
                val = raw.slice('--dist='.length).trim();
            }
            if (val?.toLowerCase() === 'no') {
                removeByGroup('xdist', optDisplay);
            } else {
                addFinding('xdist:dist', 'xdist', {
                    category: 'parallel_xdist',
                    pluginOrFeature: 'pytest-xdist',
                    option: optDisplay,
                    source,
                    ...(sourceFile ? { sourceFile } : {}),
                    reason: `Distributed pytest-xdist scheduling option (${optDisplay}) detected in ${srcLabel}.`,
                    guidance: 'Remove `--dist` or explicitly set `--dist=no` / `-n 0` for serial execution.'
                });
            }
            continue;
        }

        if (
            raw === '--tx' ||
            raw.startsWith('--tx=') ||
            raw === '--maxprocesses' ||
            raw.startsWith('--maxprocesses=')
        ) {
            let optDisplay = raw;
            if (!raw.includes('=') && i + 1 < tokens.length) {
                optDisplay = `${raw} ${String(tokens[i + 1] ?? '').trim()}`;
                i++;
            }
            addFinding(`xdist:${raw.split('=')[0]}`, 'xdist', {
                category: 'parallel_xdist',
                pluginOrFeature: 'pytest-xdist',
                option: optDisplay,
                source,
                ...(sourceFile ? { sourceFile } : {}),
                reason: `Parallel pytest-xdist execution option (${optDisplay}) detected in ${srcLabel}.`,
                guidance: 'Remove pytest-xdist options or explicitly disable xdist (`-p no:xdist`) for serial runs.'
            });
            continue;
        }

        if (raw === '--boxed' || raw === '--forked') {
            addFinding('forked:flag', 'forked', {
                category: 'parallel_xdist',
                pluginOrFeature: 'pytest-forked',
                option: raw,
                source,
                ...(sourceFile ? { sourceFile } : {}),
                reason: `Per-test subprocess forking (${raw}) detected in ${srcLabel}, which breaks single-channel event ordering and debugger attachment.`,
                guidance: 'Remove `--forked` / `--boxed` or use a serial pytest configuration file.'
            });
            continue;
        }

        if (raw === '-f' || raw === '--looponfail') {
            addFinding('xdist:looponfail', 'xdist', {
                category: 'parallel_xdist',
                pluginOrFeature: 'pytest-xdist',
                option: raw,
                source,
                ...(sourceFile ? { sourceFile } : {}),
                reason: `Continuous loop-on-fail mode (${raw}) detected in ${srcLabel}, which never terminates normally in Test Explorer.`,
                guidance: 'Remove `-f` / `--looponfail` from pytest options.'
            });
            continue;
        }

        // --- Retry / rerun / repeat options ---
        if (raw === '--reruns' || raw.startsWith('--reruns=')) {
            let val: string | undefined;
            let optDisplay = raw;
            if (raw === '--reruns' && i + 1 < tokens.length) {
                val = String(tokens[i + 1] ?? '').trim();
                optDisplay = `--reruns ${val}`;
                i++;
            } else if (raw.includes('=')) {
                val = raw.slice('--reruns='.length).trim();
            }
            if (isZeroIntegerString(val)) {
                removeByGroup('rerunfailures', optDisplay);
            } else {
                addFinding('rerunfailures:reruns', 'rerunfailures', {
                    category: 'retry_rerun',
                    pluginOrFeature: 'pytest-rerunfailures',
                    option: optDisplay,
                    source,
                    ...(sourceFile ? { sourceFile } : {}),
                    reason: `Automatic test retry option (${optDisplay}) detected in ${srcLabel}.`,
                    guidance:
                        'Serial pytest-bdd execution rejects implicit retry plugins to avoid duplicate attempt counts and misleading pass/fail outcomes. ' +
                        'Remove `--reruns` or explicitly pass `--reruns=0` / `-p no:rerunfailures` in `gherkinPowerTools.pytest.additionalArguments`.'
                });
            }
            continue;
        }

        if (
            raw === '--reruns-delay' ||
            raw.startsWith('--reruns-delay=') ||
            raw === '--only-rerun' ||
            raw.startsWith('--only-rerun=') ||
            raw === '--rerun-except' ||
            raw.startsWith('--rerun-except=')
        ) {
            let optDisplay = raw;
            if (!raw.includes('=') && i + 1 < tokens.length) {
                optDisplay = `${raw} ${String(tokens[i + 1] ?? '').trim()}`;
                i++;
            }
            addFinding(`rerunfailures:${raw.split('=')[0]}`, 'rerunfailures', {
                category: 'retry_rerun',
                pluginOrFeature: 'pytest-rerunfailures',
                option: optDisplay,
                source,
                ...(sourceFile ? { sourceFile } : {}),
                reason: `Retry plugin option (${optDisplay}) detected in ${srcLabel}.`,
                guidance: 'Remove `pytest-rerunfailures` options or pass `--reruns=0` / `-p no:rerunfailures` for serial runs.'
            });
            continue;
        }

        if (raw === '--retries' || raw.startsWith('--retries=')) {
            let val: string | undefined;
            let optDisplay = raw;
            if (raw === '--retries' && i + 1 < tokens.length) {
                val = String(tokens[i + 1] ?? '').trim();
                optDisplay = `--retries ${val}`;
                i++;
            } else if (raw.includes('=')) {
                val = raw.slice('--retries='.length).trim();
            }
            if (isZeroIntegerString(val)) {
                removeByGroup('pytest_retry', optDisplay);
            } else {
                addFinding('pytest_retry:retries', 'pytest_retry', {
                    category: 'retry_rerun',
                    pluginOrFeature: 'pytest-retry',
                    option: optDisplay,
                    source,
                    ...(sourceFile ? { sourceFile } : {}),
                    reason: `Automatic retry option (${optDisplay}) detected in ${srcLabel}.`,
                    guidance: 'Remove `--retries` or explicitly pass `--retries=0` / `-p no:pytest_retry` for serial runs.'
                });
            }
            continue;
        }

        if (
            raw === '--retry-delay' ||
            raw.startsWith('--retry-delay=') ||
            raw === '--cumulative-timing' ||
            raw.startsWith('--cumulative-timing=')
        ) {
            let optDisplay = raw;
            if (!raw.includes('=') && raw === '--retry-delay' && i + 1 < tokens.length) {
                optDisplay = `${raw} ${String(tokens[i + 1] ?? '').trim()}`;
                i++;
            }
            addFinding(`pytest_retry:${raw.split('=')[0]}`, 'pytest_retry', {
                category: 'retry_rerun',
                pluginOrFeature: 'pytest-retry',
                option: optDisplay,
                source,
                ...(sourceFile ? { sourceFile } : {}),
                reason: `Retry plugin option (${optDisplay}) detected in ${srcLabel}.`,
                guidance: 'Remove `pytest-retry` options or pass `--retries=0` / `-p no:pytest_retry`.'
            });
            continue;
        }

        if (
            raw === '--force-flaky' ||
            raw === '--max-runs' ||
            raw.startsWith('--max-runs=') ||
            raw === '--min-passes' ||
            raw.startsWith('--min-passes=')
        ) {
            let val: string | undefined;
            let optDisplay = raw;
            if ((raw === '--max-runs' || raw === '--min-passes') && i + 1 < tokens.length) {
                val = String(tokens[i + 1] ?? '').trim();
                optDisplay = `${raw} ${val}`;
                i++;
            } else if (raw.includes('=')) {
                val = raw.slice(raw.indexOf('=') + 1).trim();
            }
            if (raw.startsWith('--max-runs') && isOneOrZeroIntegerString(val)) {
                continue;
            }
            addFinding(`flaky:${raw.split('=')[0]}`, 'flaky', {
                category: 'retry_rerun',
                pluginOrFeature: 'flaky',
                option: optDisplay,
                source,
                ...(sourceFile ? { sourceFile } : {}),
                reason: `Flaky retry option (${optDisplay}) detected in ${srcLabel}.`,
                guidance: 'Remove `flaky` retry options or disable the plugin via `-p no:flaky` for serial runs.'
            });
            continue;
        }

        if (raw === '--count' || raw.startsWith('--count=') || raw === '--repeat-scope' || raw.startsWith('--repeat-scope=')) {
            let val: string | undefined;
            let optDisplay = raw;
            if ((raw === '--count' || raw === '--repeat-scope') && i + 1 < tokens.length) {
                val = String(tokens[i + 1] ?? '').trim();
                optDisplay = `${raw} ${val}`;
                i++;
            } else if (raw.includes('=')) {
                val = raw.slice(raw.indexOf('=') + 1).trim();
            }
            if (raw.startsWith('--count') && isOneOrZeroIntegerString(val)) {
                removeByGroup('repeat', optDisplay);
            } else {
                addFinding(`repeat:${raw.split('=')[0]}`, 'repeat', {
                    category: 'retry_rerun',
                    pluginOrFeature: 'pytest-repeat',
                    option: optDisplay,
                    source,
                    ...(sourceFile ? { sourceFile } : {}),
                    reason: `Repeat multiplier option (${optDisplay}) detected in ${srcLabel}, which multiplies scenario invocations unpredictably.`,
                    guidance: 'Remove `--count` / `--repeat-scope` or explicitly pass `--count=1` for single-pass execution.'
                });
            }
            continue;
        }

        // --- Selection-changing / stateful filtering options ---
        if (
            raw === '--lf' ||
            raw === '--last-failed' ||
            raw === '--ff' ||
            raw === '--failed-first' ||
            raw === '--nf' ||
            raw === '--new-first' ||
            raw === '--sw' ||
            raw === '--stepwise' ||
            raw === '--sw-skip' ||
            raw === '--stepwise-skip' ||
            raw === '--sw-reset' ||
            raw === '--stepwise-reset'
        ) {
            addFinding(`cache_selection:${raw}`, 'cache_selection', {
                category: 'selection_changing',
                pluginOrFeature: 'pytest-cache-selection',
                option: raw,
                source,
                ...(sourceFile ? { sourceFile } : {}),
                reason: `Stateful selection-changing flag (${raw}) detected in ${srcLabel}, which alters or drops explicitly selected pytest-bdd nodeids.`,
                guidance: 'Remove cache-based selection flags (`--lf`, `--ff`, `--nf`, `--sw`) and use Test Explorer / Execution Inspector rerun actions instead.'
            });
            continue;
        }

        if (raw === '--picked' || raw.startsWith('--picked=')) {
            addFinding('picked:flag', 'picked', {
                category: 'selection_changing',
                pluginOrFeature: 'pytest-picked',
                option: raw,
                source,
                ...(sourceFile ? { sourceFile } : {}),
                reason: `Git-state selection plugin option (${raw}) detected in ${srcLabel}, which overrides exact selected BDD scenarios.`,
                guidance: 'Remove `--picked` or pass `-p no:picked` for exact Test Explorer selection.'
            });
            continue;
        }

        if (raw === '--testmon' || raw === '--tm' || raw === '--testmon-noselect') {
            addFinding(`testmon:${raw}`, 'testmon', {
                category: 'selection_changing',
                pluginOrFeature: 'pytest-testmon',
                option: raw,
                source,
                ...(sourceFile ? { sourceFile } : {}),
                reason: `Coverage-based test deselection (${raw}) detected in ${srcLabel}, which silently skips targeted pytest-bdd nodeids.`,
                guidance: 'Remove `--testmon` or pass `-p no:testmon` for exact scenario execution.'
            });
            continue;
        }

        if (
            raw === '--shard-id' ||
            raw.startsWith('--shard-id=') ||
            raw === '--num-shards' ||
            raw.startsWith('--num-shards=')
        ) {
            let optDisplay = raw;
            if (!raw.includes('=') && i + 1 < tokens.length) {
                optDisplay = `${raw} ${String(tokens[i + 1] ?? '').trim()}`;
                i++;
            }
            addFinding(`shard:${raw.split('=')[0]}`, 'shard', {
                category: 'selection_changing',
                pluginOrFeature: 'pytest-shard',
                option: optDisplay,
                source,
                ...(sourceFile ? { sourceFile } : {}),
                reason: `Test sharding option (${optDisplay}) detected in ${srcLabel}, which drops targeted BDD nodeids outside the shard.`,
                guidance: 'Remove `--shard-id` / `--num-shards` for exact scenario execution.'
            });
            continue;
        }

        if (
            raw === '--splits' ||
            raw.startsWith('--splits=') ||
            raw === '--group' ||
            raw.startsWith('--group=')
        ) {
            let optDisplay = raw;
            if (!raw.includes('=') && i + 1 < tokens.length) {
                optDisplay = `${raw} ${String(tokens[i + 1] ?? '').trim()}`;
                i++;
            }
            addFinding(`split:${raw.split('=')[0]}`, 'split', {
                category: 'selection_changing',
                pluginOrFeature: 'pytest-split',
                option: optDisplay,
                source,
                ...(sourceFile ? { sourceFile } : {}),
                reason: `Test splitting option (${optDisplay}) detected in ${srcLabel}, which drops targeted BDD nodeids outside the split group.`,
                guidance: 'Remove `--splits` / `--group` for exact scenario execution.'
            });
            continue;
        }

        // Consume value token for harmless two-token flags (`-k`, `-m`, `--cov`, etc.)
        if (raw.startsWith('-') && !raw.includes('=') && HARMLESS_VALUE_FLAGS.has(raw) && i + 1 < tokens.length) {
            i++;
        }
    }
}

/**
 * Evaluates whether the effective pytest configuration and CLI options are safe
 * for mandatory serial `pytest-bdd` execution, debugging, or collection.
 */
export function evaluatePytestExecutionMode(
    options: EvaluatePytestExecutionModeOptions
): PytestExecutionModeEvaluation {
    const cliArgs = (options.additionalArguments ?? []).map(a => String(a ?? '').trim()).filter(Boolean);
    const preScan = preScanCliOverrides(cliArgs);
    const effectiveExplicitConfig = preScan.explicitConfigFile ?? options.configFile;

    let configRes: PytestConfigAddoptsResult;
    if (options.configContentOverride) {
        configRes = extractPytestAddoptsFromContent(
            options.configContentOverride.fileName,
            options.configContentOverride.content,
            Boolean(effectiveExplicitConfig)
        );
    } else {
        configRes = discoverAndReadPytestConfigAddopts({
            cwd: options.cwd,
            explicitConfigFile: effectiveExplicitConfig,
            readFileSync: options.readFileSync,
            existsSync: options.existsSync
        });
    }

    const envRaw = options.env?.PYTEST_ADDOPTS ?? '';
    const envTokens = tokenizePytestOptionString(envRaw);
    const explicitUserOverrides: string[] = [];
    const activeFindings: MutableFindingEntry[] = [];

    if (preScan.hasAddoptsOverride) {
        const overrideVal = preScan.addoptsOverrideValue ?? '';
        explicitUserOverrides.push(`-o addopts=${overrideVal}`);
        const overrideTokens = tokenizePytestOptionString(overrideVal);
        scanTokenStream(
            overrideTokens,
            'cli_override_ini',
            configRes.configFile,
            activeFindings,
            explicitUserOverrides
        );
    } else if (configRes.tokens.length > 0) {
        scanTokenStream(
            configRes.tokens,
            'config_addopts',
            configRes.configFile,
            activeFindings,
            explicitUserOverrides
        );
    }

    if (envTokens.length > 0) {
        scanTokenStream(
            envTokens,
            'env_pytest_addopts',
            undefined,
            activeFindings,
            explicitUserOverrides
        );
    }

    if (cliArgs.length > 0) {
        scanTokenStream(
            cliArgs,
            'cli_additional_arguments',
            undefined,
            activeFindings,
            explicitUserOverrides
        );
    }

    // For `--collect-only`, block selection-changing flags and continuous loop-on-fail,
    // while allowing read-only collection to inspect scenarios unless a flag corrupts inventory.
    const relevantFindings =
        options.operation === 'collect'
            ? activeFindings
                  .map(e => e.finding)
                  .filter(
                      f =>
                          f.category === 'selection_changing' ||
                          f.option === '-f' ||
                          f.option === '--looponfail'
                  )
            : activeFindings.map(e => e.finding);

    if (relevantFindings.length === 0) {
        return Object.freeze({
            supported: true,
            mode: 'serial',
            operation: options.operation,
            ...(configRes.configFile ? { effectiveConfigFile: configRes.configFile } : {}),
            configAddoptsTokens: configRes.tokens,
            envAddoptsTokens: envTokens,
            cliTokens: Object.freeze(cliArgs),
            findings: Object.freeze([]),
            explicitUserOverrides: Object.freeze(explicitUserOverrides),
            ...(configRes.parseWarning ? { configParseWarning: configRes.parseWarning } : {})
        });
    }

    const opLabel =
        options.operation === 'debug'
            ? 'debugging'
            : options.operation === 'collect'
              ? 'collection'
              : 'execution';
    const itemsDesc = relevantFindings
        .map(f => `${f.pluginOrFeature} (${f.option}) from ${describeSource(f.source, f.sourceFile)}`)
        .join('; ');

    const summaryMessage =
        `Unsupported pytest-bdd ${opLabel} mode: ${itemsDesc}. ` +
        'Gherkin PowerTools runs pytest-bdd strictly in serial mode without silently altering project configuration.';
    const guidance = relevantFindings[0].guidance;

    return Object.freeze({
        supported: false,
        mode: 'serial',
        operation: options.operation,
        ...(configRes.configFile ? { effectiveConfigFile: configRes.configFile } : {}),
        configAddoptsTokens: configRes.tokens,
        envAddoptsTokens: envTokens,
        cliTokens: Object.freeze(cliArgs),
        findings: Object.freeze(relevantFindings),
        explicitUserOverrides: Object.freeze(explicitUserOverrides),
        ...(configRes.parseWarning ? { configParseWarning: configRes.parseWarning } : {}),
        summaryMessage,
        guidance
    });
}
