import * as path from 'path';
import * as vscode from 'vscode';
import { WorkspaceEventBus } from './eventBus';
import { ResourceIdentity } from './utils/resourceIdentity';
import { isWorkspaceTrusted } from './utils/workspaceTrust';
import { isAllowedOpenFileUri } from './webview/security';
import { logger } from './logger';
import {
    ConfigLoadErrorCategory,
    ConfigLoadStatus,
    ConfigValidationError,
    PRIMARY_PROJECT_CONFIG_FILENAME,
    ProjectConfiguration,
    classifyConfigFsError,
    extractJsonParseLocation,
    joinConfigChildUri
} from './projectConfigResolution';

export type { ConfigLoadErrorCategory, ConfigLoadStatus, ConfigValidationError, ProjectConfiguration };

export type ConfiguredFrameworkId = 'auto' | 'behave' | 'pytest-bdd';

export interface PytestProjectConfiguration {
    rootDir: string;
    configFile: string;
    pythonInterpreter: string;
    additionalArguments: string[];
}

export interface Configuration {
    framework: ConfiguredFrameworkId;
    featureRoots: string[];
    indentation: { steps: number; };
    tables: { alignToKeyword: boolean; };
    docStrings: { alignToKeyword: boolean; formatJson: 'tagged' | 'auto' | 'off'; };
    tags: { format: 'wrap' | 'singleLine'; sort: 'preserve' | 'alphabetical'; };
    emptyLines: { betweenScenarios: number; };
    formatter: { enabled: boolean; };
    linter: { enabled: boolean; enabledRules: string[]; };
    rules: Record<string, RuleConfigValue>;
    behave: { stepGlobs: string[]; ignoreGlobs: string[]; additionalArguments: string[]; execution: { executable: string; arguments: string[] }; localExecutable?: string; };
    pytest: PytestProjectConfiguration;
    featureGlobs: string[];
}

export interface EffectivePytestProjectConfig {
    readonly configuredFramework: ConfiguredFrameworkId;
    readonly frameworkOverride: 'behave' | 'pytest-bdd' | undefined;
    readonly featureRoots: readonly string[];
    readonly effectiveFeatureGlobs: readonly string[];
    readonly rootDir: string;
    readonly resolvedRootDir: string | undefined;
    readonly configFile: string;
    readonly resolvedConfigFile: string | undefined;
    readonly pythonInterpreter: string | undefined;
    readonly invalidPythonInterpreterReason?: string;
    readonly additionalArguments: readonly string[];
    readonly executionOverridesAllowed: boolean;
}

import { DEFAULT_CONFIG, DEFAULT_RULE_CONFIG } from './defaults';
import { RULES_REGISTRY, RuleConfigValue, validateRuleConfigValue } from './rules';

export { DEFAULT_CONFIG, DEFAULT_RULE_CONFIG };

const PROFILES: Record<string, Partial<Configuration>> = {
    custom: JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
    strict: {
        ...JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
        tags: { format: 'wrap', sort: 'alphabetical' }
    },
    team: JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
    minimal: {
        ...JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
        indentation: { steps: 2 },
        tables: { alignToKeyword: false },
        docStrings: { alignToKeyword: false, formatJson: 'auto' },
        tags: { format: 'singleLine', sort: 'preserve' },
        emptyLines: { betweenScenarios: 0 }
    },
    legacy: {
        ...JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
        indentation: { steps: 2 },
        tables: { alignToKeyword: false },
        docStrings: { alignToKeyword: true, formatJson: 'auto' }
    }
};
export type ConfigError = ConfigValidationError;

const VALID_ROOT_SECTIONS = [
    'profile',
    'framework',
    'featureRoots',
    'indentation',
    'tables',
    'docStrings',
    'tags',
    'emptyLines',
    'formatter',
    'linter',
    'rules',
    'behave',
    'pytest'
] as const;

export const VALID_FRAMEWORK_IDS = ['auto', 'behave', 'pytest-bdd'] as const;

const CONFIG_CONTROL_CHAR_RE = /[\x00-\x1F\x7F]/;
const CONFIG_EXEC_METACHAR_RE = /[;&|<>`$]/;

function isConfiguredFrameworkId(value: unknown): value is ConfiguredFrameworkId {
    return typeof value === 'string' && (VALID_FRAMEWORK_IDS as readonly string[]).includes(value);
}

function isSafeRelativeWorkspacePath(raw: unknown, allowEmpty: boolean): raw is string {
    if (typeof raw !== 'string') {
        return false;
    }
    if (CONFIG_CONTROL_CHAR_RE.test(raw)) {
        return false;
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
        return allowEmpty;
    }
    if (
        trimmed.startsWith('/') ||
        trimmed.startsWith('\\') ||
        /^[A-Za-z]:[\\/]/.test(trimmed)
    ) {
        return false;
    }
    const segments = trimmed.replace(/\\/g, '/').split('/');
    let depth = 0;
    for (const seg of segments) {
        if (!seg || seg === '.') {
            continue;
        }
        if (seg === '..') {
            depth--;
            if (depth < 0) {
                return false;
            }
        } else {
            depth++;
        }
    }
    return true;
}

function isSafeConfiguredInterpreter(raw: unknown): raw is string {
    if (typeof raw !== 'string') {
        return false;
    }
    if (CONFIG_CONTROL_CHAR_RE.test(raw)) {
        return false;
    }
    const trimmed = raw.trim();
    if (trimmed.length === 0) {
        return true;
    }
    return !CONFIG_EXEC_METACHAR_RE.test(trimmed);
}

function isSafeArgumentsArray(raw: unknown): raw is string[] {
    return Array.isArray(raw) && raw.every(item => typeof item === 'string' && !CONFIG_CONTROL_CHAR_RE.test(item));
}

/**
 * Normalizes a workspace-relative feature root directory into forward-slash
 * canonical form (`"features"`, `"tests/bdd"`, or `"."`).
 */
export function normalizeFeatureRootPath(raw: string): string {
    const posix = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    return posix.length === 0 ? '.' : posix;
}

/**
 * Derives effective feature discovery globs from configured `featureRoots`.
 * When `featureRoots` is empty, preserves `fallbackFeatureGlobs` (legacy
 * default `["**\/*.feature"]`) unchanged.
 */
export function buildFeatureGlobsFromRoots(
    featureRoots: readonly string[] | undefined,
    fallbackFeatureGlobs?: readonly string[]
): string[] {
    if (featureRoots && featureRoots.length > 0) {
        const globs: string[] = [];
        for (const root of featureRoots) {
            if (!isSafeRelativeWorkspacePath(root, false)) {
                continue;
            }
            const normalized = normalizeFeatureRootPath(root);
            const pattern = normalized === '.' ? '**/*.feature' : `${normalized}/**/*.feature`;
            if (!globs.includes(pattern)) {
                globs.push(pattern);
            }
        }
        if (globs.length > 0) {
            return globs;
        }
    }
    if (fallbackFeatureGlobs && fallbackFeatureGlobs.length > 0) {
        return [...fallbackFeatureGlobs];
    }
    return ['**/*.feature'];
}

/**
 * Projects a resolved `Configuration` into a deterministic, immutable
 * project-scoped `pytest-bdd` configuration view. Never copies Behave
 * arguments into pytest and respects Workspace Trust (`executionOverridesAllowed`).
 */
export function resolveEffectivePytestProjectConfig(
    config: Pick<Configuration, 'framework' | 'featureRoots' | 'featureGlobs' | 'pytest'>,
    workspaceRootPath?: string,
    options?: { executionOverridesAllowed?: boolean }
): EffectivePytestProjectConfig {
    const executionOverridesAllowed = options?.executionOverridesAllowed !== false;
    const configuredFramework: ConfiguredFrameworkId = isConfiguredFrameworkId(config.framework)
        ? config.framework
        : 'auto';
    const frameworkOverride = configuredFramework === 'auto' ? undefined : configuredFramework;

    const normalizedFeatureRoots = Array.from(
        new Set(
            (config.featureRoots ?? [])
                .filter(root => isSafeRelativeWorkspacePath(root, false))
                .map(normalizeFeatureRootPath)
        )
    );
    const effectiveFeatureGlobs = buildFeatureGlobsFromRoots(normalizedFeatureRoots, config.featureGlobs);

    const rawRootDir = executionOverridesAllowed && isSafeRelativeWorkspacePath(config.pytest?.rootDir, true)
        ? config.pytest.rootDir.trim()
        : '';
    const rawConfigFile = executionOverridesAllowed && isSafeRelativeWorkspacePath(config.pytest?.configFile, true)
        ? config.pytest.configFile.trim()
        : '';
    const trimmedConfiguredInterpreter =
        typeof config.pytest?.pythonInterpreter === 'string'
            ? config.pytest.pythonInterpreter.trim()
            : '';
    const isConfiguredInterpreterSafe = isSafeConfiguredInterpreter(config.pytest?.pythonInterpreter);
    const rawInterpreter = executionOverridesAllowed && isConfiguredInterpreterSafe
        ? trimmedConfiguredInterpreter
        : '';
    const invalidPythonInterpreterReason =
        executionOverridesAllowed && trimmedConfiguredInterpreter.length > 0 && !isConfiguredInterpreterSafe
            ? 'Configured "gherkinPowerTools.pytest.pythonInterpreter" contains disallowed shell metacharacters or control characters. Point directly to a single Python executable binary.'
            : undefined;
    const rawArgs = executionOverridesAllowed && isSafeArgumentsArray(config.pytest?.additionalArguments)
        ? config.pytest.additionalArguments.filter(arg => arg.trim().length > 0)
        : [];

    const normalizedRoot = workspaceRootPath?.trim() || undefined;
    const resolvedRootDir = normalizedRoot
        ? (rawRootDir ? path.resolve(normalizedRoot, rawRootDir) : path.resolve(normalizedRoot))
        : undefined;
    const resolvedConfigFile = normalizedRoot && rawConfigFile
        ? path.resolve(normalizedRoot, rawConfigFile)
        : undefined;

    return Object.freeze({
        configuredFramework,
        frameworkOverride,
        featureRoots: Object.freeze(normalizedFeatureRoots),
        effectiveFeatureGlobs: Object.freeze(effectiveFeatureGlobs),
        rootDir: rawRootDir,
        resolvedRootDir,
        configFile: rawConfigFile,
        resolvedConfigFile,
        pythonInterpreter: rawInterpreter || undefined,
        ...(invalidPythonInterpreterReason ? { invalidPythonInterpreterReason } : {}),
        additionalArguments: Object.freeze(rawArgs),
        executionOverridesAllowed
    });
}

const VALID_PROFILE_NAMES = ['custom', 'strict', 'team', 'minimal', 'legacy'] as const;
const VALID_LINTER_ENABLED_RULES = [
    'MISSING_COLON',
    'INVALID_KEYWORD',
    'SEMANTIC_ERROR',
    'TABLE_INCONSISTENCY',
    'UNDEFINED_STEP',
    'AMBIGUOUS_STEP'
] as const;

/**
 * Returns a safe, non-sensitive type label for any JSON value without ever
 * echoing the raw value itself (preventing accidental exposure of secrets).
 */
export function describeConfigValueType(value: unknown): string {
    if (value === null) {
        return 'null';
    }
    if (Array.isArray(value)) {
        return 'array';
    }
    if (typeof value === 'number') {
        if (!Number.isFinite(value)) {
            return 'non-finite number';
        }
        return Number.isInteger(value) ? 'integer' : 'number';
    }
    return typeof value;
}

/**
 * Redacts secret-like tokens, credentials, and private-key snippets that could
 * appear in raw JSON parse errors or filesystem messages before surfacing them
 * to users or logs.
 */
export function redactConfigErrorText(text: string): string {
    if (!text) {
        return text;
    }
    return text
        .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, '<redacted-private-key>')
        .replace(/\b([a-z][a-z0-9+.-]*:\/\/)([^/\s:@]+):([^/\s@]+)@/gi, '$1<redacted>:<redacted>@')
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}/gi, '$1 <redacted>')
        .replace(/\b(?:sk|pk)_(?:live|test)_[A-Za-z0-9]{8,}\b/g, '<redacted-key>')
        .replace(/\bsk-[A-Za-z0-9_-]{16,}\b/g, '<redacted-key>')
        .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{12,}\b/g, '<redacted-token>')
        .replace(/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, '<redacted-token>')
        .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '<redacted-key>')
        .replace(/\bglpat-[A-Za-z0-9_-]{16,}\b/g, '<redacted-token>')
        .replace(/\bnpm_[A-Za-z0-9]{16,}\b/g, '<redacted-token>')
        .replace(/\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g, '<redacted-token>')
        .replace(
            /("(?:[^"]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|auth[_-]?token|private[_-]?key|client[_-]?secret|credential)[^"]*)"\s*:\s*)"[^"]*"/gi,
            '$1"<redacted>"'
        )
        .replace(
            /(\b(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|auth[_-]?token|private[_-]?key|client[_-]?secret|credential)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;}\]]+)/gi,
            '$1<redacted>'
        )
        .replace(/(?:[A-Za-z]:)?(?:\\Users\\|\/Users\/|\/home\/)[^\\/\s'",;:}\]]+/g, '<home>');
}

/**
 * Formats a safe, workspace-relative resource label (e.g. `my-app/.gherkin-powertoolsrc.json`)
 * without exposing local user home directories or full filesystem paths.
 */
export function formatConfigResourceLabel(
    workspaceFolder?: vscode.WorkspaceFolder,
    fileName: string = PRIMARY_PROJECT_CONFIG_FILENAME
): string {
    const cleanFile = (fileName || PRIMARY_PROJECT_CONFIG_FILENAME).trim();
    const folderName = workspaceFolder?.name?.trim();
    return folderName ? `${folderName}/${cleanFile}` : cleanFile;
}

/**
 * Safely opens a configuration URI in VS Code after validating its scheme via
 * `isAllowedOpenFileUri` (`file:`, `vscode-remote:`, `vscode-vfs:`, `untitled:`).
 * Never throws or opens disallowed schemes (such as `http:`, `javascript:`, or `command:`).
 */
export async function openConfigurationSafely(
    uri: vscode.Uri | undefined,
    range?: vscode.Range
): Promise<boolean> {
    if (!uri) {
        return false;
    }
    const allowedUri = isAllowedOpenFileUri(uri.toString());
    if (!allowedUri) {
        logger.warn(`ConfigurationService: Blocked navigation to disallowed configuration URI scheme "${uri.scheme}".`);
        return false;
    }
    try {
        const doc = await vscode.workspace.openTextDocument(allowedUri);
        const maxLine = Math.max(0, doc.lineCount - 1);
        let selection: vscode.Range | undefined;
        if (range) {
            const startLine = Math.min(Math.max(0, range.start.line), maxLine);
            const endLine = Math.min(Math.max(startLine, range.end.line), maxLine);
            const startLineLen = doc.lineAt(startLine).text.length;
            const endLineLen = doc.lineAt(endLine).text.length;
            selection = new vscode.Range(
                startLine,
                Math.min(Math.max(0, range.start.character), startLineLen),
                endLine,
                Math.min(Math.max(0, range.end.character), endLineLen)
            );
        }
        await vscode.window.showTextDocument(doc, {
            preview: false,
            ...(selection ? { selection } : {})
        });
        return true;
    } catch (err) {
        logger.warn(`ConfigurationService: Unable to open configuration file safely: ${err instanceof Error ? err.message : String(err)}`);
        return false;
    }
}

/**
 * Locates the line and character span of a dotted configuration key path (e.g. `linter.enabled`
 * or `behave.execution.executable`) inside raw JSON text by matching parent section context
 * before falling back to the leaf key or line 0.
 */
export function findConfigKeyRange(
    fileContent: string,
    dottedPath: string,
    fallbackKey?: string
): vscode.Range {
    const lines = fileContent.split(/\r?\n/);
    const segments = dottedPath.split('.').filter(s => s.length > 0 && s !== 'root');

    const findQuotedKeyInRange = (
        keyName: string,
        startLine: number,
        startCol: number,
        endLine: number,
        endCol: number
    ): { line: number; col: number; endCol: number } | undefined => {
        const token = `"${keyName}"`;
        for (let i = startLine; i <= endLine && i < lines.length; i++) {
            const lineStr = lines[i];
            const fromCol = i === startLine ? Math.max(0, startCol) : 0;
            const toCol = i === endLine ? Math.min(lineStr.length, endCol) : lineStr.length;
            let searchFrom = fromCol;
            while (searchFrom < toCol) {
                const idx = lineStr.indexOf(token, searchFrom);
                if (idx < 0 || idx >= toCol) {
                    break;
                }
                const after = lineStr.slice(idx + token.length);
                if (/^\s*:/.test(after)) {
                    return { line: i, col: idx, endCol: idx + token.length };
                }
                searchFrom = idx + token.length;
            }
        }
        return undefined;
    };

    let searchStartLine = 0;
    let searchStartCol = 0;
    let searchEndLine = Math.max(0, lines.length - 1);
    let searchEndCol = (lines[searchEndLine] ?? '').length;

    // Narrow down through parent object sections (`linter` -> `enabled`, `behave` -> `execution` -> `executable`)
    for (let s = 0; s < segments.length - 1; s++) {
        const parentHit = findQuotedKeyInRange(segments[s], searchStartLine, searchStartCol, searchEndLine, searchEndCol);
        if (!parentHit) {
            break;
        }
        // Estimate enclosing block end via brace depth starting after parentHit.endCol
        let depth = 0;
        let sawOpenBrace = false;
        let blockStartLine = parentHit.line;
        let blockStartCol = parentHit.endCol;
        let blockEndLine = searchEndLine;
        let blockEndCol = searchEndCol;
        for (let i = parentHit.line; i <= searchEndLine && i < lines.length; i++) {
            const lineText = lines[i];
            const cStart = i === parentHit.line ? parentHit.endCol : 0;
            const cEnd = i === searchEndLine ? Math.min(lineText.length, searchEndCol) : lineText.length;
            let inString = false;
            let escaped = false;
            for (let c = cStart; c < cEnd; c++) {
                const ch = lineText[c];
                if (escaped) {
                    escaped = false;
                    continue;
                }
                if (ch === '\\' && inString) {
                    escaped = true;
                    continue;
                }
                if (ch === '"') {
                    inString = !inString;
                    continue;
                }
                if (inString) {
                    continue;
                }
                if (ch === '{') {
                    if (!sawOpenBrace) {
                        blockStartLine = i;
                        blockStartCol = c + 1;
                    }
                    depth++;
                    sawOpenBrace = true;
                } else if (ch === '}') {
                    depth--;
                    if (sawOpenBrace && depth <= 0) {
                        blockEndLine = i;
                        blockEndCol = c;
                        break;
                    }
                }
            }
            if (sawOpenBrace && depth <= 0) {
                break;
            }
        }
        searchStartLine = blockStartLine;
        searchStartCol = blockStartCol;
        searchEndLine = blockEndLine;
        searchEndCol = blockEndCol;
    }

    const leafKey = segments.length > 0 ? segments[segments.length - 1] : fallbackKey;
    if (leafKey) {
        const scopedHit = findQuotedKeyInRange(leafKey, searchStartLine, searchStartCol, searchEndLine, searchEndCol);
        if (scopedHit) {
            return new vscode.Range(scopedHit.line, scopedHit.col, scopedHit.line, scopedHit.endCol);
        }
        const lastLine = Math.max(0, lines.length - 1);
        const globalHit = findQuotedKeyInRange(leafKey, 0, 0, lastLine, (lines[lastLine] ?? '').length);
        if (globalHit) {
            return new vscode.Range(globalHit.line, globalHit.col, globalHit.line, globalHit.endCol);
        }
    }

    const firstLineLen = Math.min((lines[0] ?? '').length || 100, 100);
    return new vscode.Range(0, 0, 0, firstLineLen);
}

function buildConfigError(params: {
    key: string;
    path: string;
    expected: string;
    receivedType?: string;
    resource?: string;
    customMessage?: string;
}): ConfigValidationError {
    const safeKey = redactConfigErrorText(params.key);
    const safePath = redactConfigErrorText(params.path);
    const prefix = params.resource ? `[${params.resource}] ` : '';
    const safeCustom = params.customMessage ? redactConfigErrorText(params.customMessage) : undefined;
    const baseMessage = safeCustom
        ? params.receivedType && !/\breceived\b/i.test(safeCustom)
            ? `${safeCustom.replace(/\.$/, '')} (received ${params.receivedType}).`
            : safeCustom
        : params.receivedType
            ? `Invalid "${safePath}": expected ${params.expected} (received ${params.receivedType}).`
            : `Invalid "${safePath}": expected ${params.expected}.`;

    return {
        key: safeKey,
        path: safePath,
        expected: params.expected,
        ...(params.receivedType ? { receivedType: params.receivedType } : {}),
        ...(params.resource ? { resource: params.resource } : {}),
        message: `${prefix}${baseMessage}`
    };
}

function formatMultiValidationSummary(
    resourceLabel: string,
    errors: readonly ConfigValidationError[],
    usingLastValidSnapshot: boolean
): string {
    const suffix = usingLastValidSnapshot
        ? ' Keeping last valid project configuration active.'
        : '';
    if (errors.length === 1) {
        return `${errors[0].message}${suffix}`;
    }
    const maxListed = 3;
    const keysPreview = errors
        .slice(0, maxListed)
        .map(e => e.path)
        .join(', ');
    const extraKeys = errors.length > maxListed ? `, +${errors.length - maxListed} more` : '';
    const detailsPreview = errors
        .slice(0, maxListed)
        .map(e => {
            const stripped = e.resource && e.message.startsWith(`[${e.resource}] `)
                ? e.message.slice(e.resource.length + 3)
                : e.message;
            return stripped;
        })
        .join(' ');
    const moreDetails = errors.length > maxListed ? ` (+${errors.length - maxListed} more error${errors.length - maxListed === 1 ? '' : 's'})` : '';
    return `[${resourceLabel}] ${errors.length} validation errors (${keysPreview}${extraKeys}): ${detailsPreview}${moreDetails}${suffix}`;
}

/**
 * Pure function to validate and merge parsed JSON against the base configuration.
 * Respects precedence when baseConfig is provided (Project > Workspace > User > Default).
 * Extracted to allow CLI/testing usage without depending on VS Code API.
 */
export function validateAndMergeConfig(
    parsed: any,
    baseConfig?: Configuration,
    options?: { resource?: string; allowExecutionOverrides?: boolean }
): { errors: ConfigError[], config: Configuration } {
    const errors: ConfigError[] = [];
    const config: Configuration = JSON.parse(JSON.stringify(baseConfig || DEFAULT_CONFIG));
    const resource = options?.resource;
    const allowExecutionOverrides = options?.allowExecutionOverrides !== false;

    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        errors.push(buildConfigError({
            key: 'root',
            path: 'root',
            expected: 'a JSON object',
            receivedType: describeConfigValueType(parsed),
            resource
        }));
        return { errors, config };
    }

    const validSections: readonly string[] = VALID_ROOT_SECTIONS;

    for (const key of Object.keys(parsed)) {
        if (!validSections.includes(key)) {
            const expected = `one of: ${validSections.join(', ')}`;
            errors.push(buildConfigError({
                key,
                path: key,
                expected,
                resource,
                customMessage: `Unknown configuration section "${key}": expected ${expected}.`
            }));
            continue;
        }

        if (key === 'profile') {
            if (typeof parsed[key] !== 'string' || !PROFILES[parsed[key]]) {
                errors.push(buildConfigError({
                    key,
                    path: 'profile',
                    expected: `one of: ${VALID_PROFILE_NAMES.join(', ')}`,
                    receivedType: describeConfigValueType(parsed[key]),
                    resource
                }));
            }
            continue; // Applied before validation
        }

        if (key === 'framework') {
            if (!isConfiguredFrameworkId(parsed[key])) {
                errors.push(buildConfigError({
                    key: 'framework',
                    path: 'framework',
                    expected: "one of: 'auto', 'behave', 'pytest-bdd'",
                    receivedType: describeConfigValueType(parsed[key]),
                    resource
                }));
            } else {
                config.framework = parsed[key];
            }
            continue;
        }

        if (key === 'featureRoots') {
            if (!Array.isArray(parsed[key]) || !parsed[key].every((item: unknown) => isSafeRelativeWorkspacePath(item, false))) {
                errors.push(buildConfigError({
                    key: 'featureRoots',
                    path: 'featureRoots',
                    expected: 'an array of non-empty workspace-relative directory paths (e.g. ["features", "tests/features"]) without control characters or parent ("..") traversal',
                    receivedType: describeConfigValueType(parsed[key]),
                    resource
                }));
            } else {
                config.featureRoots = Array.from(new Set(parsed[key].map((item: string) => normalizeFeatureRootPath(item))));
            }
            continue;
        }

        if (typeof parsed[key] !== 'object' || parsed[key] === null || Array.isArray(parsed[key])) {
            errors.push(buildConfigError({
                key,
                path: key,
                expected: 'a JSON object',
                receivedType: describeConfigValueType(parsed[key]),
                resource
            }));
            continue;
        }

        const section = parsed[key];

        if (key === 'indentation') {
            for (const subKey of Object.keys(section)) {
                const fullPath = `indentation.${subKey}`;
                if (subKey === 'steps') {
                    const val = section[subKey];
                    if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 8) {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: 'an integer between 0 and 8',
                            receivedType: describeConfigValueType(val),
                            resource
                        }));
                    } else {
                        config.indentation.steps = val;
                    }
                } else {
                    const expected = 'steps';
                    errors.push(buildConfigError({
                        key: subKey,
                        path: fullPath,
                        expected,
                        resource,
                        customMessage: `Unknown key "${fullPath}": expected ${expected}.`
                    }));
                }
            }
        } else if (key === 'tables') {
            for (const subKey of Object.keys(section)) {
                const fullPath = `tables.${subKey}`;
                if (subKey === 'alignToKeyword') {
                    if (typeof section[subKey] !== 'boolean') {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: 'a boolean (true or false)',
                            receivedType: describeConfigValueType(section[subKey]),
                            resource
                        }));
                    } else {
                        config.tables.alignToKeyword = section[subKey];
                    }
                } else {
                    const expected = 'alignToKeyword';
                    errors.push(buildConfigError({
                        key: subKey,
                        path: fullPath,
                        expected,
                        resource,
                        customMessage: `Unknown key "${fullPath}": expected ${expected}.`
                    }));
                }
            }
        } else if (key === 'docStrings') {
            for (const subKey of Object.keys(section)) {
                const fullPath = `docStrings.${subKey}`;
                if (subKey === 'alignToKeyword') {
                    if (typeof section[subKey] !== 'boolean') {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: 'a boolean (true or false)',
                            receivedType: describeConfigValueType(section[subKey]),
                            resource
                        }));
                    } else {
                        config.docStrings.alignToKeyword = section[subKey];
                    }
                } else if (subKey === 'formatJson') {
                    if (section[subKey] !== 'tagged' && section[subKey] !== 'auto' && section[subKey] !== 'off') {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: "one of: 'tagged', 'auto', 'off'",
                            receivedType: describeConfigValueType(section[subKey]),
                            resource
                        }));
                    } else {
                        config.docStrings.formatJson = section[subKey];
                    }
                } else {
                    const expected = 'one of: alignToKeyword, formatJson';
                    errors.push(buildConfigError({
                        key: subKey,
                        path: fullPath,
                        expected,
                        resource,
                        customMessage: `Unknown key "${fullPath}": expected ${expected}.`
                    }));
                }
            }
        } else if (key === 'tags') {
            for (const subKey of Object.keys(section)) {
                const fullPath = `tags.${subKey}`;
                if (subKey === 'format') {
                    if (section[subKey] !== 'wrap' && section[subKey] !== 'singleLine') {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: "one of: 'wrap', 'singleLine'",
                            receivedType: describeConfigValueType(section[subKey]),
                            resource
                        }));
                    } else {
                        config.tags.format = section[subKey];
                    }
                } else if (subKey === 'sort') {
                    if (section[subKey] !== 'preserve' && section[subKey] !== 'alphabetical') {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: "one of: 'preserve', 'alphabetical'",
                            receivedType: describeConfigValueType(section[subKey]),
                            resource
                        }));
                    } else {
                        config.tags.sort = section[subKey];
                    }
                } else {
                    const expected = 'one of: format, sort';
                    errors.push(buildConfigError({
                        key: subKey,
                        path: fullPath,
                        expected,
                        resource,
                        customMessage: `Unknown key "${fullPath}": expected ${expected}.`
                    }));
                }
            }
        } else if (key === 'emptyLines') {
            for (const subKey of Object.keys(section)) {
                const fullPath = `emptyLines.${subKey}`;
                if (subKey === 'betweenScenarios') {
                    const val = section[subKey];
                    if (typeof val !== 'number' || !Number.isInteger(val) || val < 0 || val > 3) {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: 'an integer between 0 and 3',
                            receivedType: describeConfigValueType(val),
                            resource
                        }));
                    } else {
                        config.emptyLines.betweenScenarios = val;
                    }
                } else {
                    const expected = 'betweenScenarios';
                    errors.push(buildConfigError({
                        key: subKey,
                        path: fullPath,
                        expected,
                        resource,
                        customMessage: `Unknown key "${fullPath}": expected ${expected}.`
                    }));
                }
            }
        } else if (key === 'formatter') {
            for (const subKey of Object.keys(section)) {
                const fullPath = `formatter.${subKey}`;
                if (subKey === 'enabled') {
                    if (typeof section[subKey] !== 'boolean') {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: 'a boolean (true or false)',
                            receivedType: describeConfigValueType(section[subKey]),
                            resource
                        }));
                    } else {
                        config.formatter.enabled = section[subKey];
                    }
                } else {
                    const expected = 'enabled';
                    errors.push(buildConfigError({
                        key: subKey,
                        path: fullPath,
                        expected,
                        resource,
                        customMessage: `Unknown key "${fullPath}": expected ${expected}.`
                    }));
                }
            }
        } else if (key === 'linter') {
            for (const subKey of Object.keys(section)) {
                const fullPath = `linter.${subKey}`;
                if (subKey === 'enabled') {
                    if (typeof section[subKey] !== 'boolean') {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: 'a boolean (true or false)',
                            receivedType: describeConfigValueType(section[subKey]),
                            resource
                        }));
                    } else {
                        config.linter.enabled = section[subKey];
                    }
                } else if (subKey === 'enabledRules') {
                    const validRules: readonly string[] = VALID_LINTER_ENABLED_RULES;
                    if (!Array.isArray(section[subKey]) || !section[subKey].every((r: any) => typeof r === 'string' && validRules.includes(r))) {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: `an array of rule IDs (${validRules.join(', ')})`,
                            receivedType: describeConfigValueType(section[subKey]),
                            resource
                        }));
                    } else {
                        config.linter.enabledRules = section[subKey];
                    }
                } else {
                    const expected = 'one of: enabled, enabledRules';
                    errors.push(buildConfigError({
                        key: subKey,
                        path: fullPath,
                        expected,
                        resource,
                        customMessage: `Unknown key "${fullPath}": expected ${expected}.`
                    }));
                }
            }
        } else if (key === 'rules') {
            for (const subKey of Object.keys(section)) {
                const fullPath = `rules.${subKey}`;
                if (RULES_REGISTRY[subKey]) {
                    const validation = validateRuleConfigValue(subKey, section[subKey]);
                    if (validation.valid && validation.normalized !== undefined) {
                        config.rules[subKey] = validation.normalized;
                    } else {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: 'a severity string (error, warning, info, hint, off) or rule configuration object',
                            receivedType: describeConfigValueType(section[subKey]),
                            resource,
                            customMessage: validation.error || `Invalid "${fullPath}": expected a valid severity string or rule configuration object.`
                        }));
                    }
                } else {
                    const sampleRules = Object.keys(RULES_REGISTRY).slice(0, 5).join(', ');
                    errors.push(buildConfigError({
                        key: subKey,
                        path: fullPath,
                        expected: `a registered rule ID (e.g., ${sampleRules})`,
                        resource,
                        customMessage: `Unknown rule "${fullPath}": expected a registered rule ID (e.g., ${sampleRules}).`
                    }));
                }
            }
        } else if (key === 'behave') {
            for (const subKey of Object.keys(section)) {
                const fullPath = `behave.${subKey}`;
                if (subKey === 'stepGlobs' || subKey === 'ignoreGlobs' || subKey === 'additionalArguments') {
                    if (!Array.isArray(section[subKey]) || !section[subKey].every((i: any) => typeof i === 'string')) {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: 'an array of strings',
                            receivedType: describeConfigValueType(section[subKey]),
                            resource
                        }));
                    } else {
                        if (subKey === 'stepGlobs') { config.behave.stepGlobs = section[subKey]; }
                        if (subKey === 'ignoreGlobs') { config.behave.ignoreGlobs = section[subKey]; }
                        if (subKey === 'additionalArguments' && allowExecutionOverrides) { config.behave.additionalArguments = section[subKey]; }
                    }
                } else if (subKey === 'execution') {
                    const execObj = section[subKey];
                    if (typeof execObj !== 'object' || execObj === null || Array.isArray(execObj)) {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: 'a JSON object with "executable" and/or "arguments"',
                            receivedType: describeConfigValueType(execObj),
                            resource
                        }));
                    } else {
                        for (const execKey of Object.keys(execObj)) {
                            const execPath = `behave.execution.${execKey}`;
                            if (execKey === 'executable') {
                                if (typeof execObj.executable === 'string') {
                                    if (allowExecutionOverrides) {
                                        config.behave.execution.executable = execObj.executable;
                                    }
                                } else {
                                    errors.push(buildConfigError({
                                        key: 'execution.executable',
                                        path: execPath,
                                        expected: 'a string',
                                        receivedType: describeConfigValueType(execObj.executable),
                                        resource
                                    }));
                                }
                            } else if (execKey === 'arguments') {
                                if (Array.isArray(execObj.arguments) && execObj.arguments.every((i: any) => typeof i === 'string')) {
                                    if (allowExecutionOverrides) {
                                        config.behave.execution.arguments = execObj.arguments;
                                    }
                                } else {
                                    errors.push(buildConfigError({
                                        key: 'execution.arguments',
                                        path: execPath,
                                        expected: 'an array of strings',
                                        receivedType: describeConfigValueType(execObj.arguments),
                                        resource
                                    }));
                                }
                            } else {
                                const expected = 'one of: executable, arguments';
                                errors.push(buildConfigError({
                                    key: `execution.${execKey}`,
                                    path: execPath,
                                    expected,
                                    resource,
                                    customMessage: `Unknown key "${execPath}": expected ${expected}.`
                                }));
                            }
                        }
                    }
                } else if (subKey === 'localExecutable') {
                    errors.push(buildConfigError({
                        key: subKey,
                        path: fullPath,
                        expected: 'configured only in VS Code User Settings ("gherkinPowerTools.behave.localExecutable")',
                        resource,
                        customMessage: `"behave.localExecutable" is a machine-specific override and cannot be defined in the portable project configuration; set "gherkinPowerTools.behave.localExecutable" in VS Code User Settings instead.`
                    }));
                } else {
                    const expected = 'one of: stepGlobs, ignoreGlobs, additionalArguments, execution';
                    errors.push(buildConfigError({
                        key: subKey,
                        path: fullPath,
                        expected,
                        resource,
                        customMessage: `Unknown key "${fullPath}": expected ${expected}.`
                    }));
                }
            }
        } else if (key === 'pytest') {
            for (const subKey of Object.keys(section)) {
                const fullPath = `pytest.${subKey}`;
                if (subKey === 'rootDir') {
                    if (!isSafeRelativeWorkspacePath(section[subKey], true)) {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: 'a workspace-relative directory path (or empty string) without control characters or parent ("..") traversal',
                            receivedType: describeConfigValueType(section[subKey]),
                            resource
                        }));
                    } else if (allowExecutionOverrides) {
                        config.pytest.rootDir = section[subKey].trim();
                    }
                } else if (subKey === 'configFile') {
                    if (!isSafeRelativeWorkspacePath(section[subKey], true)) {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: 'a workspace-relative pytest config file path (e.g. "pyproject.toml" or "pytest.ini", or empty string) without control characters or parent ("..") traversal',
                            receivedType: describeConfigValueType(section[subKey]),
                            resource
                        }));
                    } else if (allowExecutionOverrides) {
                        config.pytest.configFile = section[subKey].trim();
                    }
                } else if (subKey === 'pythonInterpreter') {
                    if (!isSafeConfiguredInterpreter(section[subKey])) {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: 'a Python interpreter path or executable name (or empty string) without control characters or shell metacharacters',
                            receivedType: describeConfigValueType(section[subKey]),
                            resource
                        }));
                    } else if (allowExecutionOverrides) {
                        config.pytest.pythonInterpreter = section[subKey].trim();
                    }
                } else if (subKey === 'additionalArguments') {
                    if (!isSafeArgumentsArray(section[subKey])) {
                        errors.push(buildConfigError({
                            key: subKey,
                            path: fullPath,
                            expected: 'an array of strings without control characters',
                            receivedType: describeConfigValueType(section[subKey]),
                            resource
                        }));
                    } else if (allowExecutionOverrides) {
                        config.pytest.additionalArguments = [...section[subKey]];
                    }
                } else {
                    const expected = 'one of: rootDir, configFile, pythonInterpreter, additionalArguments';
                    errors.push(buildConfigError({
                        key: subKey,
                        path: fullPath,
                        expected,
                        resource,
                        customMessage: `Unknown key "${fullPath}": expected ${expected}.`
                    }));
                }
            }
        }
    }

    return { errors, config };
}

export interface LastValidProjectConfigSnapshot {
    readonly uri?: vscode.Uri;
    readonly fileName?: string;
    readonly parsed: Record<string, unknown>;
    readonly profile?: string;
    readonly capturedAt: number;
}

export interface ConfigurationLoader {
    load(workspaceFolder: vscode.WorkspaceFolder | undefined): Promise<ProjectConfiguration | null>;
}

export class ConfigurationService {
    private cache = new Map<string, Configuration>();
    private projectConfigs = new Map<string, ProjectConfiguration>();
    private lastValidProjectConfigs = new Map<string, LastValidProjectConfigSnapshot>();
    private loadStatuses = new Map<string, ConfigLoadStatus>();
    private lastNotifiedAccessError = new Map<string, string>();
    private trackedDiagnosticUris = new Map<string, vscode.Uri[]>();
    private loadGenerations = new Map<string, number>();
    private diagnosticCollection: vscode.DiagnosticCollection;
    private loader: ConfigurationLoader;
    private eventBus?: WorkspaceEventBus;

    constructor(diagnosticCollection: vscode.DiagnosticCollection, loader: ConfigurationLoader) {
        this.diagnosticCollection = diagnosticCollection;
        this.loader = loader;
    }

    private getFolderKey(workspaceFolder: vscode.WorkspaceFolder | undefined): string {
        return workspaceFolder ? ResourceIdentity.getCanonicalUriString(workspaceFolder.uri) : 'global';
    }

    private clearFolderDiagnostics(folderKey: string): void {
        const previousUris = this.trackedDiagnosticUris.get(folderKey);
        if (previousUris) {
            for (const uri of previousUris) {
                this.diagnosticCollection.delete(uri);
            }
            this.trackedDiagnosticUris.delete(folderKey);
        }
    }

    private notifyAccessFailureOnce(folderKey: string, status: ConfigLoadStatus): void {
        if (status.category !== 'permission' && status.category !== 'io_error') {
            return;
        }
        const uriKey = status.uri ? ResourceIdentity.getCanonicalUriString(status.uri) : folderKey;
        const signature = `${status.category}:${status.code ?? 'UNKNOWN'}:${uriKey}`;
        if (this.lastNotifiedAccessError.get(folderKey) === signature) {
            return;
        }
        this.lastNotifiedAccessError.set(folderKey, signature);

        const message = redactConfigErrorText(status.message || 'Unable to load project configuration file.');
        logger.warn(`ConfigurationService: ${message}`);
        try {
            const showWarn = vscode.window?.showWarningMessage;
            if (typeof showWarn === 'function') {
                const canOpen = Boolean(status.uri && isAllowedOpenFileUri(status.uri.toString()));
                const prompt = canOpen
                    ? showWarn(message, 'Open Config')
                    : showWarn(message);
                void Promise.resolve(prompt)
                    .then(selection => {
                        if (selection === 'Open Config' && status.uri) {
                            return openConfigurationSafely(status.uri);
                        }
                        return undefined;
                    })
                    .catch(() => {
                        // Ignore UI notification failures in headless/test hosts
                    });
            }
        } catch {
            // Ignore UI notification failures in headless/CLI hosts
        }
    }

    /**
     * Safely opens the active project configuration file for `uri`, optionally
     * jumping directly to the specified dotted `keyPath` (or the first reported
     * schema validation error if `keyPath` is omitted).
     */
    public async openProjectConfig(uri?: vscode.Uri, keyPath?: string): Promise<boolean> {
        const workspaceFolder = uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
        const folderKey = this.getFolderKey(workspaceFolder);
        const projectConfig = this.projectConfigs.get(folderKey);
        const status = this.loadStatuses.get(folderKey);
        const targetUri = projectConfig?.uri ?? status?.uri;
        if (!targetUri) {
            return false;
        }
        let range: vscode.Range | undefined;
        const content = projectConfig?.content;
        if (content) {
            const targetKey = keyPath ?? status?.validationErrors?.[0]?.path;
            if (targetKey) {
                range = findConfigKeyRange(content, targetKey, status?.validationErrors?.[0]?.key);
            } else if (status?.category === 'invalid_json' && projectConfig?.parseError) {
                const loc = extractJsonParseLocation(content, projectConfig.parseError);
                range = new vscode.Range(loc.line, loc.col, loc.line, loc.col);
            }
        }
        return openConfigurationSafely(targetUri, range);
    }

    public setEventBus(eventBus: WorkspaceEventBus) {
        this.eventBus = eventBus;
    }

    public async initialize(): Promise<void> {
        if (vscode.workspace.workspaceFolders) {
            for (const folder of vscode.workspace.workspaceFolders) {
                await this.loadConfiguration(folder.uri);
            }
        } else {
            await this.loadConfiguration(undefined);
        }
    }

    public async loadConfiguration(uri?: vscode.Uri): Promise<void> {
        const workspaceFolder = uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
        const folderKey = this.getFolderKey(workspaceFolder);
        const gen = (this.loadGenerations.get(folderKey) ?? 0) + 1;
        this.loadGenerations.set(folderKey, gen);

        try {
            const projectConfig = await this.loader.load(workspaceFolder);
            if (this.loadGenerations.get(folderKey) !== gen) {
                return;
            }
            if (projectConfig) {
                this.projectConfigs.set(folderKey, projectConfig);
            } else {
                this.projectConfigs.delete(folderKey);
            }
        } catch (err: unknown) {
            if (this.loadGenerations.get(folderKey) !== gen) {
                return;
            }
            const isRemote = Boolean(
                (workspaceFolder && workspaceFolder.uri.scheme !== 'file') ||
                (uri && uri.scheme !== 'file')
            );
            const classified = classifyConfigFsError(err, isRemote);
            if (classified.kind === 'missing' || classified.kind === 'directory') {
                this.projectConfigs.delete(folderKey);
            } else if (classified.kind === 'permission' || classified.kind === 'io_error') {
                const targetUri = workspaceFolder
                    ? joinConfigChildUri(workspaceFolder.uri, PRIMARY_PROJECT_CONFIG_FILENAME)
                    : uri;
                this.projectConfigs.set(folderKey, {
                    content: '',
                    parsed: null,
                    uri: targetUri,
                    fileName: PRIMARY_PROJECT_CONFIG_FILENAME,
                    errorCategory: classified.kind,
                    readError: classified.message,
                    readErrorCode: classified.code,
                    isRemoteError: classified.isRemote ?? isRemote
                });
            } else {
                this.projectConfigs.delete(folderKey);
            }
        }

        this.recalculateAndEmit(workspaceFolder, uri);
    }

    public getActiveProjectConfig(uri?: vscode.Uri): ProjectConfiguration | undefined {
        const workspaceFolder = uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
        return this.projectConfigs.get(this.getFolderKey(workspaceFolder));
    }

    public getLastValidProjectConfig(uri?: vscode.Uri): LastValidProjectConfigSnapshot | undefined {
        const workspaceFolder = uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
        const snapshot = this.lastValidProjectConfigs.get(this.getFolderKey(workspaceFolder));
        if (!snapshot) {
            return undefined;
        }
        return {
            ...snapshot,
            parsed: JSON.parse(JSON.stringify(snapshot.parsed))
        };
    }

    public getLoadStatus(uri?: vscode.Uri): ConfigLoadStatus {
        const workspaceFolder = uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
        const folderKey = this.getFolderKey(workspaceFolder);
        return this.loadStatuses.get(folderKey) ?? { category: 'not_found', usingLastValidSnapshot: false };
    }

    public removeWorkspaceFolder(folderUri: vscode.Uri): void {
        const folderKey = ResourceIdentity.getCanonicalUriString(folderUri);
        const gen = (this.loadGenerations.get(folderKey) ?? 0) + 1;
        this.loadGenerations.set(folderKey, gen);
        this.cache.delete(folderKey);
        this.projectConfigs.delete(folderKey);
        this.lastValidProjectConfigs.delete(folderKey);
        this.loadStatuses.delete(folderKey);
        this.lastNotifiedAccessError.delete(folderKey);
        this.clearFolderDiagnostics(folderKey);
    }

    private applyLastValidSnapshotOrFallback(
        folderKey: string,
        uri: vscode.Uri | undefined,
        fallbackVsCodeConfig: Configuration,
        activeProjectConfigUri?: vscode.Uri
    ): { config: Configuration; usingLastValidSnapshot: boolean; lastValidUri?: vscode.Uri } {
        const snapshot = this.lastValidProjectConfigs.get(folderKey);
        if (!snapshot) {
            return { config: fallbackVsCodeConfig, usingLastValidSnapshot: false };
        }
        if (
            snapshot.uri &&
            activeProjectConfigUri &&
            !ResourceIdentity.areEqual(snapshot.uri, activeProjectConfigUri)
        ) {
            // The previously active higher-precedence alias was deleted or replaced by a different
            // config file; do not retain overrides from the superseded/deleted file.
            this.lastValidProjectConfigs.delete(folderKey);
            return { config: fallbackVsCodeConfig, usingLastValidSnapshot: false };
        }
        const baseWithProfile = this.getVsCodeSettings(uri, snapshot.profile);
        const { config } = validateAndMergeConfig(snapshot.parsed, baseWithProfile, {
            allowExecutionOverrides: isWorkspaceTrusted()
        });
        return {
            config,
            usingLastValidSnapshot: true,
            lastValidUri: snapshot.uri
        };
    }

    public getConfiguration(uri: vscode.Uri | undefined): Configuration {
        const workspaceFolder = uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
        const folderKey = this.getFolderKey(workspaceFolder);

        if (this.cache.has(folderKey)) {
            return this.cache.get(folderKey)!;
        }

        const config = this.resolveConfiguration(workspaceFolder, uri);
        this.cache.set(folderKey, config);
        return config;
    }

    /**
     * Returns the deterministic effective project-scoped `pytest-bdd` configuration
     * for the workspace folder owning `uri`, enforcing Workspace Trust boundaries.
     */
    public getEffectivePytestConfig(uri: vscode.Uri | undefined): EffectivePytestProjectConfig {
        const workspaceFolder = uri ? vscode.workspace.getWorkspaceFolder(uri) : undefined;
        const config = this.getConfiguration(uri);
        const rootPath =
            workspaceFolder &&
            (workspaceFolder.uri.scheme === 'file' || workspaceFolder.uri.scheme === 'vscode-remote')
                ? workspaceFolder.uri.scheme === 'file'
                    ? workspaceFolder.uri.fsPath
                    : workspaceFolder.uri.path
                : undefined;
        return resolveEffectivePytestProjectConfig(config, rootPath, {
            executionOverridesAllowed: isWorkspaceTrusted()
        });
    }

    public invalidateCache(uri?: vscode.Uri) {
        if (uri) {
            const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
            if (workspaceFolder) {
                this.recalculateAndEmit(workspaceFolder, uri);
            }
        } else {
            if (vscode.workspace.workspaceFolders) {
                for (const folder of vscode.workspace.workspaceFolders) {
                    this.recalculateAndEmit(folder, folder.uri);
                }
            }
            this.recalculateAndEmit(undefined, undefined);
        }
    }

    private recalculateAndEmit(workspaceFolder: vscode.WorkspaceFolder | undefined, uri: vscode.Uri | undefined) {
        const folderKey = this.getFolderKey(workspaceFolder);
        const oldConfig = this.cache.get(folderKey);

        // Re-resolve
        const newConfig = this.resolveConfiguration(workspaceFolder, uri);
        this.cache.set(folderKey, newConfig);

        if (!oldConfig || !this.eventBus) return;

        const frameworkChanged = oldConfig.framework !== newConfig.framework;

        if (frameworkChanged ||
            JSON.stringify(oldConfig.behave.stepGlobs) !== JSON.stringify(newConfig.behave.stepGlobs) ||
            JSON.stringify(oldConfig.behave.ignoreGlobs) !== JSON.stringify(newConfig.behave.ignoreGlobs)) {
            this.eventBus.publish({ type: 'stepDiscoveryConfigChanged', folder: workspaceFolder });
        }

        if (frameworkChanged ||
            JSON.stringify(oldConfig.featureGlobs) !== JSON.stringify(newConfig.featureGlobs) ||
            JSON.stringify(oldConfig.featureRoots) !== JSON.stringify(newConfig.featureRoots)) {
            this.eventBus.publish({ type: 'featureDiscoveryConfigChanged', folder: workspaceFolder });
        }

        if (frameworkChanged ||
            JSON.stringify(oldConfig.linter) !== JSON.stringify(newConfig.linter) ||
            JSON.stringify(oldConfig.rules) !== JSON.stringify(newConfig.rules)) {
            this.eventBus.publish({ type: 'diagnosticsConfigChanged', folder: workspaceFolder });
        }

        if (JSON.stringify(oldConfig.indentation) !== JSON.stringify(newConfig.indentation) ||
            JSON.stringify(oldConfig.tables) !== JSON.stringify(newConfig.tables) ||
            JSON.stringify(oldConfig.docStrings) !== JSON.stringify(newConfig.docStrings) ||
            JSON.stringify(oldConfig.emptyLines) !== JSON.stringify(newConfig.emptyLines) ||
            JSON.stringify(oldConfig.tags) !== JSON.stringify(newConfig.tags) ||
            oldConfig.formatter.enabled !== newConfig.formatter.enabled) {
            this.eventBus.publish({ type: 'formattingConfigChanged', folder: workspaceFolder });
        }

        if (frameworkChanged ||
            JSON.stringify(oldConfig.behave.execution) !== JSON.stringify(newConfig.behave.execution) ||
            JSON.stringify(oldConfig.behave.additionalArguments) !== JSON.stringify(newConfig.behave.additionalArguments) ||
            oldConfig.behave.localExecutable !== newConfig.behave.localExecutable ||
            JSON.stringify(oldConfig.pytest) !== JSON.stringify(newConfig.pytest)) {
            this.eventBus.publish({ type: 'executionConfigChanged', folder: workspaceFolder });
        }
    }

    private resolveConfiguration(workspaceFolder: vscode.WorkspaceFolder | undefined, uri: vscode.Uri | undefined): Configuration {
        const folderKey = this.getFolderKey(workspaceFolder);
        const projectConfig = this.projectConfigs.get(folderKey);

        // Always clear previously tracked diagnostics for this folder so deleted or
        // superseded config files never retain stale Problems entries.
        this.clearFolderDiagnostics(folderKey);

        let parsedProjectConfig: any = null;
        let projectProfile: string | undefined = undefined;
        let fileContent = '';

        if (projectConfig) {
            fileContent = projectConfig.content;
            parsedProjectConfig = projectConfig.parsed;
            if (
                parsedProjectConfig &&
                typeof parsedProjectConfig.profile === 'string' &&
                Object.prototype.hasOwnProperty.call(PROFILES, parsedProjectConfig.profile)
            ) {
                projectProfile = parsedProjectConfig.profile;
            }
        }

        const vsCodeConfig = this.getVsCodeSettings(uri, projectProfile);
        const nextTrackedUris: vscode.Uri[] = [];
        const activeLabel = projectConfig?.fileName || PRIMARY_PROJECT_CONFIG_FILENAME;
        const resourceLabel = formatConfigResourceLabel(workspaceFolder, activeLabel);

        if (projectConfig?.shadowedUris && projectConfig.shadowedUris.length > 0) {
            for (const shadowedUri of projectConfig.shadowedUris) {
                const warnDiag = new vscode.Diagnostic(
                    new vscode.Range(0, 0, 0, 100),
                    `Ignored project configuration alias: "${activeLabel}" takes higher precedence in this workspace root.`,
                    vscode.DiagnosticSeverity.Warning
                );
                warnDiag.source = 'Gherkin PowerTools';
                warnDiag.code = 'config-shadowed-alias';
                this.diagnosticCollection.set(shadowedUri, [warnDiag]);
                nextTrackedUris.push(shadowedUri);
            }
        }

        if (!projectConfig) {
            // Explicit deletion / missing file: clear retained snapshot so workspace cleanly
            // reverts to VS Code settings and defaults instead of retaining a deleted file.
            this.lastValidProjectConfigs.delete(folderKey);
            this.lastNotifiedAccessError.delete(folderKey);
            this.loadStatuses.set(folderKey, { category: 'not_found', usingLastValidSnapshot: false });
            return vsCodeConfig;
        }

        if (projectConfig.readError || projectConfig.errorCategory === 'permission' || projectConfig.errorCategory === 'io_error') {
            const category: 'permission' | 'io_error' = projectConfig.errorCategory === 'permission'
                || (projectConfig.readErrorCode !== undefined && /EACCES|EPERM|NoPermissions/i.test(projectConfig.readErrorCode))
                ? 'permission'
                : 'io_error';
            const code = projectConfig.readErrorCode || (category === 'permission' ? 'EACCES' : 'EIO');
            const detail = redactConfigErrorText(projectConfig.readError || code);
            const isRemote = Boolean(projectConfig.isRemoteError || (projectConfig.uri && projectConfig.uri.scheme !== 'file'));
            const resolved = this.applyLastValidSnapshotOrFallback(folderKey, uri, vsCodeConfig, projectConfig.uri);
            const fallbackSuffix = resolved.usingLastValidSnapshot
                ? 'keeping the last valid project configuration active.'
                : 'falling back to VS Code settings and defaults.';
            const diagMessage = category === 'permission'
                ? `[${resourceLabel}] Unable to read project configuration (${code}): ${detail}. Check file permissions; ${fallbackSuffix}`
                : `[${resourceLabel}] Unable to read ${isRemote ? 'remote ' : ''}project configuration (${code}): ${detail}. Verify ${isRemote ? 'remote workspace connection' : 'filesystem availability'}; ${fallbackSuffix}`;

            if (projectConfig.uri) {
                const range = new vscode.Range(0, 0, 0, 100);
                const diag = new vscode.Diagnostic(range, diagMessage, vscode.DiagnosticSeverity.Error);
                diag.source = 'Gherkin PowerTools';
                diag.code = category === 'permission' ? 'config-permission-error' : 'config-io-error';
                this.diagnosticCollection.set(projectConfig.uri, [diag]);
                nextTrackedUris.push(projectConfig.uri);
            }
            if (nextTrackedUris.length > 0) {
                this.trackedDiagnosticUris.set(folderKey, nextTrackedUris);
            }
            const status: ConfigLoadStatus = {
                category,
                uri: projectConfig.uri,
                fileName: activeLabel,
                resource: resourceLabel,
                code,
                message: diagMessage,
                isRemote,
                usingLastValidSnapshot: resolved.usingLastValidSnapshot,
                ...(resolved.lastValidUri ? { lastValidUri: resolved.lastValidUri } : {}),
                shadowedUris: projectConfig.shadowedUris
            };
            this.loadStatuses.set(folderKey, status);
            this.notifyAccessFailureOnce(folderKey, status);
            return resolved.config;
        }

        const trimmedContent = fileContent.trim();
        const isInvalidJson = projectConfig.errorCategory === 'invalid_json'
            || projectConfig.parseError !== undefined
            || (parsedProjectConfig === null && trimmedContent !== '' && trimmedContent !== 'null');

        if (isInvalidJson) {
            this.lastNotifiedAccessError.delete(folderKey);
            const resolved = this.applyLastValidSnapshotOrFallback(folderKey, uri, vsCodeConfig, projectConfig.uri);
            const safeParseError = projectConfig.parseError ? redactConfigErrorText(projectConfig.parseError) : undefined;
            const baseDetail = safeParseError
                ? `[${resourceLabel}] Invalid JSON syntax: ${safeParseError}`
                : `[${resourceLabel}] Invalid JSON syntax. Fix JSON syntax to enable team configuration overrides.`;
            const detail = resolved.usingLastValidSnapshot
                ? `${baseDetail} Keeping last valid project configuration active until fixed.`
                : baseDetail;
            if (projectConfig.uri) {
                const loc = extractJsonParseLocation(fileContent, projectConfig.parseError);
                const lineText = fileContent.split(/\r?\n/)[loc.line] ?? '';
                const startCol = Math.min(loc.col, lineText.length);
                const endCol = Math.max(startCol, Math.min(lineText.length, startCol + 100));
                const range = new vscode.Range(loc.line, startCol, loc.line, endCol);
                const diag = new vscode.Diagnostic(range, detail, vscode.DiagnosticSeverity.Error);
                diag.source = 'Gherkin PowerTools';
                diag.code = 'config-invalid-json';
                this.diagnosticCollection.set(projectConfig.uri, [diag]);
                nextTrackedUris.push(projectConfig.uri);
            }
            if (nextTrackedUris.length > 0) {
                this.trackedDiagnosticUris.set(folderKey, nextTrackedUris);
            }
            this.loadStatuses.set(folderKey, {
                category: 'invalid_json',
                uri: projectConfig.uri,
                fileName: activeLabel,
                resource: resourceLabel,
                message: detail,
                usingLastValidSnapshot: resolved.usingLastValidSnapshot,
                ...(resolved.lastValidUri ? { lastValidUri: resolved.lastValidUri } : {}),
                shadowedUris: projectConfig.shadowedUris
            });
            return resolved.config;
        }

        if (parsedProjectConfig === null && trimmedContent === '') {
            this.lastNotifiedAccessError.delete(folderKey);
            const resolved = this.applyLastValidSnapshotOrFallback(folderKey, uri, vsCodeConfig, projectConfig.uri);
            if (resolved.usingLastValidSnapshot) {
                // Empty/0-byte file after a previously valid snapshot indicates a partial/truncated save
                const detail = `[${resourceLabel}] Project configuration "${activeLabel}" is temporarily empty (partial save); keeping last valid project configuration active until valid JSON is saved.`;
                if (projectConfig.uri) {
                    const diag = new vscode.Diagnostic(
                        new vscode.Range(0, 0, 0, 100),
                        detail,
                        vscode.DiagnosticSeverity.Warning
                    );
                    diag.source = 'Gherkin PowerTools';
                    diag.code = 'config-invalid-json';
                    this.diagnosticCollection.set(projectConfig.uri, [diag]);
                    nextTrackedUris.push(projectConfig.uri);
                }
                if (nextTrackedUris.length > 0) {
                    this.trackedDiagnosticUris.set(folderKey, nextTrackedUris);
                }
                this.loadStatuses.set(folderKey, {
                    category: 'invalid_json',
                    uri: projectConfig.uri,
                    fileName: activeLabel,
                    resource: resourceLabel,
                    message: detail,
                    usingLastValidSnapshot: true,
                    ...(resolved.lastValidUri ? { lastValidUri: resolved.lastValidUri } : {}),
                    shadowedUris: projectConfig.shadowedUris
                });
                return resolved.config;
            }
            if (projectConfig.uri) {
                this.diagnosticCollection.delete(projectConfig.uri);
            }
            if (nextTrackedUris.length > 0) {
                this.trackedDiagnosticUris.set(folderKey, nextTrackedUris);
            }
            this.loadStatuses.set(folderKey, {
                category: 'ok',
                uri: projectConfig.uri,
                fileName: activeLabel,
                usingLastValidSnapshot: false,
                shadowedUris: projectConfig.shadowedUris
            });
            return vsCodeConfig;
        }

        const { errors, config } = validateAndMergeConfig(parsedProjectConfig, vsCodeConfig, {
            resource: resourceLabel,
            allowExecutionOverrides: isWorkspaceTrusted()
        });
        this.lastNotifiedAccessError.delete(folderKey);

        if (errors.length > 0) {
            const resolved = this.applyLastValidSnapshotOrFallback(folderKey, uri, config, projectConfig.uri);
            if (projectConfig.uri) {
                const diagnostics = errors.map(err => {
                    const range = findConfigKeyRange(fileContent, err.path, err.key);
                    const diag = new vscode.Diagnostic(range, err.message, vscode.DiagnosticSeverity.Error);
                    diag.source = 'Gherkin PowerTools';
                    diag.code = 'config-schema-error';
                    return diag;
                });
                this.diagnosticCollection.set(projectConfig.uri, diagnostics);
                nextTrackedUris.push(projectConfig.uri);
            }
            if (nextTrackedUris.length > 0) {
                this.trackedDiagnosticUris.set(folderKey, nextTrackedUris);
            }
            this.loadStatuses.set(folderKey, {
                category: 'schema_error',
                uri: projectConfig.uri,
                fileName: activeLabel,
                resource: resourceLabel,
                schemaErrorCount: errors.length,
                validationErrors: errors,
                message: formatMultiValidationSummary(resourceLabel, errors, resolved.usingLastValidSnapshot),
                usingLastValidSnapshot: resolved.usingLastValidSnapshot,
                ...(resolved.lastValidUri ? { lastValidUri: resolved.lastValidUri } : {}),
                shadowedUris: projectConfig.shadowedUris
            });
            return resolved.config;
        }

        // Valid configuration: capture immutable last-valid snapshot for this workspace root
        this.lastValidProjectConfigs.set(folderKey, {
            uri: projectConfig.uri,
            fileName: activeLabel,
            parsed: JSON.parse(JSON.stringify(parsedProjectConfig)),
            profile: projectProfile,
            capturedAt: Date.now()
        });

        if (projectConfig.uri) {
            this.diagnosticCollection.delete(projectConfig.uri);
            this.loadStatuses.set(folderKey, {
                category: 'ok',
                uri: projectConfig.uri,
                fileName: activeLabel,
                usingLastValidSnapshot: false,
                shadowedUris: projectConfig.shadowedUris
            });
        } else {
            this.loadStatuses.set(folderKey, {
                category: 'ok',
                fileName: activeLabel,
                usingLastValidSnapshot: false
            });
        }

        if (nextTrackedUris.length > 0) {
            this.trackedDiagnosticUris.set(folderKey, nextTrackedUris);
        }

        return config;
    }

    private getVsCodeSettings(uri: vscode.Uri | undefined, projectProfile?: string): Configuration {
        const workspaceConfig = vscode.workspace.getConfiguration('gherkinPowerTools', uri);
        const profileName = projectProfile || workspaceConfig.get<string>('profile') || 'custom';
        const baseConfig = PROFILES[profileName] || PROFILES['custom'];
        const config: Configuration = JSON.parse(JSON.stringify(baseConfig));

        const trusted = isWorkspaceTrusted();
        const getOverride = <T>(key: string, restrictedInUntrusted = false): T | undefined => {
            const inspect = workspaceConfig.inspect<T>(key);
            if (inspect) {
                if (!restrictedInUntrusted || trusted) {
                    if (inspect.workspaceFolderValue !== undefined) return inspect.workspaceFolderValue;
                    if (inspect.workspaceValue !== undefined) return inspect.workspaceValue;
                }
                if (inspect.globalValue !== undefined) return inspect.globalValue;
            }
            return undefined;
        };

        const framework = getOverride<string>('framework');
        if (isConfiguredFrameworkId(framework)) {
            config.framework = framework;
        }

        const featureRoots = getOverride<string[]>('featureRoots');
        if (Array.isArray(featureRoots) && featureRoots.every(item => isSafeRelativeWorkspacePath(item, false))) {
            config.featureRoots = Array.from(new Set(featureRoots.map(normalizeFeatureRootPath)));
        }

        const indentationSteps = getOverride<number>('indentation.steps');
        if (indentationSteps !== undefined && typeof indentationSteps === 'number') {
            config.indentation.steps = indentationSteps;
        }

        const alignToKeyword = getOverride<boolean>('tables.alignToKeyword');
        if (alignToKeyword !== undefined && typeof alignToKeyword === 'boolean') {
            config.tables.alignToKeyword = alignToKeyword;
        }

        const docStringsAlignToKeyword = getOverride<boolean>('docStrings.alignToKeyword');
        if (docStringsAlignToKeyword !== undefined && typeof docStringsAlignToKeyword === 'boolean') {
            config.docStrings.alignToKeyword = docStringsAlignToKeyword;
        }

        const docStringsFormatJson = getOverride<'tagged' | 'auto' | 'off'>('docStrings.formatJson');
        if (docStringsFormatJson !== undefined && (docStringsFormatJson === 'tagged' || docStringsFormatJson === 'auto' || docStringsFormatJson === 'off')) {
            config.docStrings.formatJson = docStringsFormatJson;
        }

        const tagsFormat = getOverride<'wrap' | 'singleLine'>('tags.format');
        if (tagsFormat !== undefined && (tagsFormat === 'wrap' || tagsFormat === 'singleLine')) {
            config.tags.format = tagsFormat;
        }

        const tagsSort = getOverride<'preserve' | 'alphabetical'>('tags.sort');
        if (tagsSort !== undefined && (tagsSort === 'preserve' || tagsSort === 'alphabetical')) {
            config.tags.sort = tagsSort;
        }

        const emptyLinesBetween = getOverride<number>('emptyLines.betweenScenarios');
        if (emptyLinesBetween !== undefined && typeof emptyLinesBetween === 'number') {
            config.emptyLines.betweenScenarios = emptyLinesBetween;
        }

        const formatterEnabled = getOverride<boolean>('formatter.enabled');
        if (formatterEnabled !== undefined && typeof formatterEnabled === 'boolean') {
            config.formatter.enabled = formatterEnabled;
        }

        const linterEnabled = getOverride<boolean>('linter.enabled');
        if (linterEnabled !== undefined && typeof linterEnabled === 'boolean') {
            config.linter.enabled = linterEnabled;
        }

        const linterEnabledRules = getOverride<string[]>('linter.enabledRules');
        const validRules = ['MISSING_COLON', 'INVALID_KEYWORD', 'SEMANTIC_ERROR', 'TABLE_INCONSISTENCY', 'UNDEFINED_STEP', 'AMBIGUOUS_STEP'];
        if (linterEnabledRules !== undefined && Array.isArray(linterEnabledRules) && linterEnabledRules.every(r => validRules.includes(r))) {
            config.linter.enabledRules = linterEnabledRules;
            // Migration: legacy array implies 'error' severity for those enabled
            // We disable all linter rules first if enabledRules is present but empty, but wait, the default was "empty = all".
            // In the new model, rules are configured individually.
            // If they provided a list, we disable the old AST ones not in the list.
            if (linterEnabledRules.length > 0) {
                const oldASTRules = ["missing-colon", "invalid-keyword", "semantic-error", "table-inconsistency", "undefined-step", "ambiguous-step"];
                for (const oldRule of oldASTRules) {
                    config.rules[oldRule] = 'off';
                }
                for (const rule of linterEnabledRules) {
                    const kebabRule = rule.toLowerCase().replace(/_/g, '-');
                    if (RULES_REGISTRY[kebabRule]) {
                        config.rules[kebabRule] = RULES_REGISTRY[kebabRule].defaultSeverity;
                    }
                }
            }
        }

        // Migrate legacy antiPatterns.rules (supports inspect override or direct get)
        const antiPatternsConfig = vscode.workspace.getConfiguration('gherkinPowerTools.antiPatterns', uri);
        const oldAntiPatternRules = getOverride<Record<string, unknown>>('antiPatterns.rules')
            ?? antiPatternsConfig.get<Record<string, unknown>>('rules');
        if (oldAntiPatternRules && typeof oldAntiPatternRules === 'object' && !Array.isArray(oldAntiPatternRules)) {
            for (const [key, value] of Object.entries(oldAntiPatternRules)) {
                if (RULES_REGISTRY[key]) {
                    const validation = validateRuleConfigValue(key, value);
                    if (validation.valid && validation.normalized !== undefined) {
                        config.rules[key] = validation.normalized;
                    }
                }
            }
        }

        // Apply unified rules (takes precedence over legacy antiPatterns.rules)
        const vscodeRules = getOverride<Record<string, unknown>>('rules');
        if (vscodeRules !== undefined && typeof vscodeRules === 'object' && vscodeRules !== null && !Array.isArray(vscodeRules)) {
            for (const [key, value] of Object.entries(vscodeRules)) {
                if (RULES_REGISTRY[key]) {
                    const validation = validateRuleConfigValue(key, value);
                    if (validation.valid && validation.normalized !== undefined) {
                        config.rules[key] = validation.normalized;
                    }
                }
            }
        }

        const stepGlobs = getOverride<string[]>('behave.stepGlobs');
        if (stepGlobs !== undefined && Array.isArray(stepGlobs) && stepGlobs.every(i => typeof i === 'string')) {
            config.behave.stepGlobs = stepGlobs;
        }

        const ignoreGlobs = getOverride<string[]>('behave.ignoreGlobs');
        if (ignoreGlobs !== undefined && Array.isArray(ignoreGlobs) && ignoreGlobs.every(i => typeof i === 'string')) {
            config.behave.ignoreGlobs = ignoreGlobs;
        }

        const additionalArguments = getOverride<string[]>('behave.additionalArguments', true);
        if (additionalArguments !== undefined && Array.isArray(additionalArguments) && additionalArguments.every(i => typeof i === 'string')) {
            config.behave.additionalArguments = additionalArguments;
        }

        const execution = getOverride<{ executable: string; arguments: string[] }>('behave.execution', true);
        if (execution !== undefined && typeof execution === 'object' && execution !== null) {
            if (typeof execution.executable === 'string') {
                config.behave.execution.executable = execution.executable;
            }
            if (Array.isArray(execution.arguments) && execution.arguments.every(i => typeof i === 'string')) {
                config.behave.execution.arguments = execution.arguments;
            }
        }

        const localExecutable = getOverride<string>('behave.localExecutable', true);
        if (localExecutable !== undefined && typeof localExecutable === 'string') {
            config.behave.localExecutable = localExecutable;
        }

        const pytestRootDir = getOverride<string>('pytest.rootDir', true);
        if (pytestRootDir !== undefined && isSafeRelativeWorkspacePath(pytestRootDir, true)) {
            config.pytest.rootDir = pytestRootDir.trim();
        }

        const pytestConfigFile = getOverride<string>('pytest.configFile', true);
        if (pytestConfigFile !== undefined && isSafeRelativeWorkspacePath(pytestConfigFile, true)) {
            config.pytest.configFile = pytestConfigFile.trim();
        }

        const pytestPythonInterpreter = getOverride<string>('pytest.pythonInterpreter', true);
        if (pytestPythonInterpreter !== undefined && typeof pytestPythonInterpreter === 'string') {
            config.pytest.pythonInterpreter = pytestPythonInterpreter.trim();
        }

        const pytestAdditionalArguments = getOverride<string[]>('pytest.additionalArguments', true);
        if (pytestAdditionalArguments !== undefined && isSafeArgumentsArray(pytestAdditionalArguments)) {
            config.pytest.additionalArguments = [...pytestAdditionalArguments];
        }

        return config;
    }
}

