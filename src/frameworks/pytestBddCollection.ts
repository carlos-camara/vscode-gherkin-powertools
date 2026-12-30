import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { ConfigurationService, EffectivePytestProjectConfig } from '../configuration';
import { PYTEST_EXIT_CODE } from '../executionInspector/pytestOutcomes';
import {
    ExecutionResolutionSource,
    InvalidExecutionExecutableError,
    PYTEST_CHANNEL_NONCE_ENV,
    ProcessFailureDiagnostic,
    PythonInterpreterResolution,
    buildPythonModuleInvocation,
    createManagedTempFile,
    detectWorkspacePluginShadowing,
    redactCommandLogText,
    resolvePythonInterpreter,
    runManagedPythonProcess,
    validateExecutionArgv,
    validateExecutionDirectory,
    validateWorkspaceScopedFilePath
} from '../pythonRuntime';
import { stripAnsi } from '../executionInspector/core';
import { isVirtualWorkspaceUri, resolvePathUnderWorkspaceUri } from '../utils/remoteEnvironment';
import { canonicalizeResourceUri } from '../utils/uriCanonicalizer';
import { requireWorkspaceTrust } from '../utils/workspaceTrust';
import { evaluatePytestExecutionMode } from './pytestExecutionModeGuard';
import {
    CollectedTestCase,
    CollectedTestInventory,
    FrameworkOperationResult,
    TestCollectionContract,
    TestCollectionRequest,
    errorResult,
    okResult,
    unsupportedResult
} from './contracts';
import {
    formatUnrepresentablePytestNodeIdReason,
    validatePytestNodeId
} from './pytestNodeIdContract';
import {
    CollectionIdentityMap,
    CollectionNodeIdentity,
    FeatureScenarioIdentity,
    FrameworkBindingIdentity,
    LogicalCaseIdentity,
    createCollectionNodeIdentity,
    createFeatureScenarioIdentity,
    createFrameworkBindingIdentity,
    createLogicalCaseIdentity
} from './identities';

/**
 * Trusted `pytest` / `pytest-bdd` collection bridge.
 *
 * Security & correctness invariants:
 * - Explicit trusted invocation ONLY: `pytest --collect-only` imports workspace
 *   Python modules and `conftest.py` files, so Restricted Mode / untrusted
 *   workspaces and virtual hosts are strictly refused with zero process spawns.
 * - Always invokes the selected Python interpreter via argv arrays (`shell: false`),
 *   loads the bundled `assets/vscode_pytest_bdd_collector.py` reporting plugin via
 *   `PYTHONPATH` + `-p vscode_pytest_bdd_collector`, writes structured JSON to a
 *   mode-`0o600` temp file (cleaned up on every exit/cancel/timeout path), and
 *   never leaks Behave arguments into pytest.
 * - Separates ordinary `pytest` tests from `pytest-bdd` scenarios so plain unit
 *   tests are counted as `ordinaryPytestItemCount` and never listed as BDD cases.
 * - Preserves exact pytest `nodeid`s, custom parameter IDs (`callspecId`),
 *   deselection counts, collection errors (e.g. broken `conftest.py`), and
 *   explicit `dynamicMetadataUnresolved` markers without display-name guessing.
 */

export const PYTEST_COLLECTION_REPORT_ENV = 'GHERKIN_POWERTOOLS_COLLECTION_REPORT';
export const PYTEST_COLLECTOR_PLUGIN_MODULE = 'vscode_pytest_bdd_collector';
export const PYTEST_COLLECTION_SCHEMA_VERSION = 1;
export const PYTEST_MAX_EXAMPLE_COLUMNS = 50;
export const PYTEST_MAX_EXAMPLE_CELL_CHARS = 500;
export const PYTEST_TRUNCATED_CELL_SUFFIX = '... [truncated]';

const DEFAULT_COLLECTION_TIMEOUT_MS = 30_000;
const MAX_OUTPUT_SNIPPET_CHARS = 4000;
const MAX_COLLECTION_REPORT_BYTES = 16 * 1024 * 1024;
const UNTRUSTED_CONTROL_CHARS_RE = /[\x00-\x1F\x7F]/g;

function sanitizeUntrustedSingleLineText(raw: unknown): string {
    return redactCommandLogText(stripAnsi(String(raw ?? '')).replace(UNTRUSTED_CONTROL_CHARS_RE, ' ')).trim();
}

function hasParentTraversalSegment(rawPath: string): boolean {
    const normalized = rawPath.replace(/\\/g, '/');
    return normalized.split('/').some(seg => seg === '..');
}

export type PytestBddCollectionTrigger =
    | 'user_action'
    | 'explicit_command'
    | 'test_refresh';

export type PytestBddCollectionStatus =
    | 'ok'
    | 'partial_with_errors'
    | 'collection_failed'
    | 'untrusted'
    | 'unavailable_host'
    | 'cancelled'
    | 'timeout'
    | 'startup_error'
    | 'protocol_error';

export type PytestBddCollectionReasonCode =
    | 'ok'
    | 'no_tests_collected'
    | 'collection_errors'
    | 'partial_collection_errors'
    | 'workspace_untrusted'
    | 'virtual_workspace'
    | 'collector_plugin_missing'
    | 'plugin_shadowed'
    | 'invalid_cwd'
    | 'invalid_interpreter'
    | 'interpreter_not_found'
    | 'permission_denied'
    | 'missing_pytest'
    | 'invalid_arguments'
    | 'unsupported_execution_mode'
    | 'collection_cancelled'
    | 'collection_timeout'
    | 'pytest_usage_error'
    | 'pytest_internal_error'
    | 'unexpected_exit'
    | 'report_missing'
    | 'report_malformed';

export interface PytestBddRawExampleParamsTruncation {
    readonly truncated?: boolean;
    readonly columnsTruncated?: boolean;
    readonly totalColumnCount?: number;
    readonly retainedColumnCount?: number;
    readonly maxColumns?: number;
    readonly keysTruncated?: boolean;
    readonly valuesTruncated?: boolean;
    readonly truncatedValueColumns?: readonly string[];
    readonly maxCellChars?: number;
}

export interface PytestBddExampleParamsTruncation {
    readonly truncated: boolean;
    readonly columnsTruncated: boolean;
    readonly totalColumnCount?: number;
    readonly retainedColumnCount: number;
    readonly maxColumns: number;
    readonly keysTruncated: boolean;
    readonly valuesTruncated: boolean;
    readonly truncatedValueColumns: readonly string[];
    readonly maxCellChars: number;
    readonly inferredFromLegacyPayload?: boolean;
}

export type PytestBddBindingLocationKind =
    | 'user_function'
    | 'scenarios_call'
    | 'module_only';

export interface PytestBddRawCollectedItem {
    readonly nodeid: string;
    readonly nodeidUnrepresentable?: boolean | null;
    readonly nodeidCharLength?: number | null;
    readonly nodeidUtf8ByteLength?: number | null;
    readonly modulePath?: string | null;
    readonly moduleRelPath?: string | null;
    readonly functionName?: string | null;
    readonly functionLine?: number | null;
    readonly bindingLocationKind?: string | null;
    readonly wrapperPath?: string | null;
    readonly wrapperLine?: number | null;
    readonly featurePath?: string | null;
    readonly featureRelPath?: string | null;
    readonly featureName?: string | null;
    readonly scenarioName?: string | null;
    readonly scenarioLine?: number | null;
    readonly isOutline?: boolean;
    readonly tags?: readonly string[];
    readonly markers?: readonly string[];
    readonly skipReason?: string | null;
    readonly xfailReason?: string | null;
    readonly xfailStrict?: boolean | null;
    readonly callspecId?: string | null;
    readonly exampleIndex?: number | null;
    readonly exampleParams?: Readonly<Record<string, string>> | null;
    readonly exampleParamsTruncated?: boolean | null;
    readonly exampleParamsTruncation?: PytestBddRawExampleParamsTruncation | null;
    readonly nonExampleParamNames?: readonly string[];
    readonly dynamicMetadataUnresolved?: boolean;
    readonly unresolvedReasons?: readonly string[];
}

export interface PytestBddRawCollectionError {
    readonly nodeid: string;
    readonly location?: {
        readonly path?: string | null;
        readonly line?: number | null;
    } | null;
    readonly message: string;
    readonly longrepr?: string | null;
}

export interface PytestBddRawCollectionPayload {
    readonly schemaVersion: number;
    readonly exitStatus: number;
    readonly rootPath?: string | null;
    readonly iniPath?: string | null;
    readonly pytestVersion?: string | null;
    readonly pytestBddVersion?: string | null;
    readonly bddItems: readonly PytestBddRawCollectedItem[];
    readonly ordinaryPytestItemCount: number;
    readonly deselectedBddCount: number;
    readonly deselectedOrdinaryCount: number;
    readonly deselectedBddNodeIds?: readonly string[];
    readonly collectionErrors?: readonly PytestBddRawCollectionError[];
    readonly warnings?: readonly string[];
}

export interface PytestBddCollectionError {
    readonly nodeid: string;
    readonly locationPath?: string;
    readonly locationLine?: number;
    readonly message: string;
    readonly longrepr?: string;
}

export interface PytestBddCollectedItem {
    readonly nodeid: string;
    /** True when the collected pytest nodeid exceeds the unified transport contract and cannot be executed safely. */
    readonly nodeidUnrepresentable?: boolean;
    readonly nodeidCharLength?: number;
    readonly nodeidUtf8ByteLength?: number;
    readonly unrepresentableNodeIdReason?: string;
    readonly modulePath?: string;
    readonly moduleCanonicalUri?: string;
    readonly moduleRelPath?: string;
    readonly functionName: string;
    readonly functionLine?: number;
    /**
     * Origin of `functionLine` inside `modulePath`:
     * - `'user_function'`: verified user test function line inside `modulePath`
     * - `'scenarios_call'`: verified `scenarios(...)` binding call line inside `modulePath`
     * - `'module_only'`: user module is known, but no specific binding line could be verified
     */
    readonly bindingLocationKind?: PytestBddBindingLocationKind;
    /**
     * Diagnostic-only runtime wrapper file path (e.g. `site-packages/pytest_bdd/scenario.py`)
     * when pytest `item.location` originated outside the user test module.
     */
    readonly wrapperPath?: string;
    /** Diagnostic-only 1-based line inside `wrapperPath`. Never paired with `modulePath`. */
    readonly wrapperLine?: number;
    readonly featurePath?: string;
    readonly featureCanonicalUri?: string;
    readonly featureRelPath?: string;
    readonly featureName?: string;
    readonly scenarioName?: string;
    readonly scenarioLine?: number;
    readonly isOutline: boolean;
    readonly tags: readonly string[];
    readonly markers: readonly string[];
    readonly skipReason?: string;
    readonly xfailReason?: string;
    readonly xfailStrict?: boolean;
    readonly callspecId?: string;
    /**
     * Verifiable 0-based example occurrence index within the Scenario Outline's
     * `_pytest_bdd_example` parametrization (independent of fixture reordering,
     * custom IDs, or `-k`/`-m` filtering).
     */
    readonly exampleIndex?: number;
    readonly exampleParams?: Readonly<Record<string, string>>;
    /**
     * Explicit indicator that `exampleParams` was bounded for display/report size
     * (`true`), confirmed complete (`false`), or absent in a legacy report (`undefined`).
     */
    readonly exampleParamsTruncated?: boolean;
    /** Structured truncation details when `exampleParamsTruncated` is `true`. */
    readonly exampleParamsTruncation?: PytestBddExampleParamsTruncation;
    readonly nonExampleParamNames: readonly string[];
    readonly dynamicMetadataUnresolved: boolean;
    readonly unresolvedReasons: readonly string[];
    readonly collectionNode?: CollectionNodeIdentity;
    readonly scenarioIdentity?: FeatureScenarioIdentity;
    readonly bindingIdentity?: FrameworkBindingIdentity;
    readonly logicalCase?: LogicalCaseIdentity;
}

export interface PytestBddCollectionReport {
    readonly collectionId: string;
    readonly projectRootCanonicalUri: string;
    readonly rootPath: string;
    readonly iniPath?: string;
    readonly exitCode: number;
    readonly pytestVersion?: string;
    readonly pytestBddVersion?: string;
    readonly items: readonly PytestBddCollectedItem[];
    readonly identityMap: CollectionIdentityMap;
    readonly ordinaryPytestItemCount: number;
    readonly deselectedBddCount: number;
    readonly deselectedOrdinaryCount: number;
    readonly deselectedBddNodeIds: readonly string[];
    readonly collectionErrors: readonly PytestBddCollectionError[];
    readonly unresolvedItemCount: number;
    readonly truncatedExampleItemCount?: number;
    readonly warnings: readonly string[];
    readonly inventory: CollectedTestInventory;
    readonly stdout: string;
    readonly stderr: string;
}

export interface PytestBddCollectionResult {
    readonly framework: 'pytest-bdd';
    readonly status: PytestBddCollectionStatus;
    readonly ok: boolean;
    readonly reasonCode: PytestBddCollectionReasonCode;
    readonly spawnedProcess: boolean;
    readonly interpreterExecutable?: string;
    readonly interpreterSource?: ExecutionResolutionSource;
    readonly exitCode?: number | null;
    readonly report?: PytestBddCollectionReport;
    readonly message: string;
    readonly stderr?: string;
}

export interface PytestBddCollectionOptions {
    /** Mandatory explicit Workspace Trust flag confirming caller intends to import workspace code. */
    readonly trusted: boolean;
    /** Explicit user/command trigger; prevents accidental collection on passive activation. */
    readonly trigger?: PytestBddCollectionTrigger;
    readonly workspaceFolder?: vscode.WorkspaceFolder;
    readonly projectRootPath?: string;
    readonly projectRootUri?: vscode.Uri;
    readonly configService?: Pick<ConfigurationService, 'getEffectivePytestConfig'>;
    readonly effectiveConfig?: EffectivePytestProjectConfig;
    readonly explicitInterpreter?: string;
    readonly explicitPrefixArgs?: readonly string[];
    readonly allowPathFallback?: boolean;
    readonly configFile?: string;
    readonly additionalArguments?: readonly string[];
    /** Optional specific test files/directories/nodeids to narrow collection. */
    readonly targetPaths?: readonly string[];
    readonly extensionPath?: string;
    readonly timeoutMs?: number;
    readonly token?: vscode.CancellationToken;
    readonly notifyOnUntrusted?: boolean;
    /** Deterministic override for unit tests checking untrusted refusal without mutating VS Code globals. */
    readonly isWorkspaceTrustedOverride?: boolean;
    readonly spawnFn?: typeof cp.spawn;
    readonly platform?: NodeJS.Platform;
}

/**
 * Resolves the bundled `assets/vscode_pytest_bdd_collector.py` path from either
 * an explicit `extensionPath`, compiled `out/` layout, or bundled `dist/` layout.
 */
export function resolveBundledPytestCollectorPath(extensionPath?: string): string | undefined {
    const candidates: string[] = [];
    if (extensionPath !== undefined) {
        const trimmed = extensionPath.trim();
        if (!trimmed) {
            return undefined;
        }
        candidates.push(path.join(trimmed, 'assets', `${PYTEST_COLLECTOR_PLUGIN_MODULE}.py`));
    } else {
        // `out/frameworks/pytestBddCollection.js` -> `../../assets/...`
        candidates.push(path.resolve(__dirname, '..', '..', 'assets', `${PYTEST_COLLECTOR_PLUGIN_MODULE}.py`));
        // `dist/extension.js` -> `../assets/...`
        candidates.push(path.resolve(__dirname, '..', 'assets', `${PYTEST_COLLECTOR_PLUGIN_MODULE}.py`));
    }

    for (const candidate of candidates) {
        try {
            if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
                return candidate;
            }
        } catch {
            // Try next candidate
        }
    }
    return undefined;
}

/**
 * Builds the validated argv vector passed after `python -m pytest` for trusted
 * collection. Never copies Behave arguments and rejects malformed/control-char args.
 */
export function buildPytestCollectionArgv(options: {
    readonly configFile?: string;
    readonly additionalArguments?: readonly string[];
    readonly targetPaths?: readonly string[];
}): { readonly ok: true; readonly args: readonly string[] } | { readonly ok: false; readonly error: string } {
    const rawExtra = options.additionalArguments ?? [];
    const filteredExtra: string[] = [];

    for (let i = 0; i < rawExtra.length; i++) {
        const arg = String(rawExtra[i] ?? '');
        if (!arg.trim()) {
            continue;
        }
        // Reject explicit plugin unloading of our own collector plugin
        if (
            arg === `-p` &&
            i + 1 < rawExtra.length &&
            rawExtra[i + 1] === `no:${PYTEST_COLLECTOR_PLUGIN_MODULE}`
        ) {
            return {
                ok: false,
                error: `pytest.additionalArguments cannot disable the required '${PYTEST_COLLECTOR_PLUGIN_MODULE}' collector plugin.`
            };
        }
        if (arg === `-pno:${PYTEST_COLLECTOR_PLUGIN_MODULE}`) {
            return {
                ok: false,
                error: `pytest.additionalArguments cannot disable the required '${PYTEST_COLLECTOR_PLUGIN_MODULE}' collector plugin.`
            };
        }
        // Avoid duplicating --collect-only / --co (we always pass --collect-only explicitly)
        if (arg === '--collect-only' || arg === '--co') {
            continue;
        }
        filteredExtra.push(arg);
    }

    const args: string[] = [
        '--collect-only',
        '--no-header',
        '-p',
        PYTEST_COLLECTOR_PLUGIN_MODULE
    ];

    const hasExplicitConfigFlag = filteredExtra.some(
        a => a === '-c' || a.startsWith('-c=') || a === '--config-file' || a.startsWith('--config-file=')
    );
    if (options.configFile && options.configFile.trim() && !hasExplicitConfigFlag) {
        args.push('-c', options.configFile.trim());
    }

    args.push(...filteredExtra);

    if (options.targetPaths && options.targetPaths.length > 0) {
        const validatedTargets: string[] = [];
        for (const target of options.targetPaths) {
            const trimmed = String(target ?? '').trim();
            if (!trimmed) {
                continue;
            }
            if (trimmed.startsWith('-')) {
                return {
                    ok: false,
                    error: `Invalid pytest collection target "${redactCommandLogText(trimmed)}": target path cannot start with '-'.`
                };
            }
            if (/[\x00-\x1F\x7F]/.test(trimmed)) {
                return {
                    ok: false,
                    error: 'Invalid pytest collection target containing control characters or NUL bytes.'
                };
            }
            if (hasParentTraversalSegment(trimmed)) {
                return {
                    ok: false,
                    error: `Refusing pytest collection target containing parent traversal ('..'): "${redactCommandLogText(trimmed)}".`
                };
            }
            validatedTargets.push(trimmed);
        }
        if (validatedTargets.length > 0) {
            args.push('--', ...validatedTargets);
        }
    }

    try {
        validateExecutionArgv(args, 'explicitInterpreter');
    } catch (err) {
        return {
            ok: false,
            error: err instanceof Error ? err.message : String(err)
        };
    }

    return { ok: true, args: Object.freeze(args) };
}

function toCanonicalFileUri(
    fsPath: string | undefined | null,
    projectRootCanonicalUri?: string
): string | undefined {
    if (!fsPath || !fsPath.trim()) {
        return undefined;
    }
    if (projectRootCanonicalUri && !projectRootCanonicalUri.toLowerCase().startsWith('file:')) {
        const resolved = resolvePathUnderWorkspaceUri(fsPath, projectRootCanonicalUri);
        if (resolved) {
            return canonicalizeResourceUri(resolved);
        }
    }
    return canonicalizeResourceUri(vscode.Uri.file(path.resolve(fsPath)).toString());
}

function deriveProjectRelativePosixPath(
    targetPath: string,
    rootPath: string
): string | undefined {
    if (!targetPath.trim() || !rootPath.trim()) {
        return undefined;
    }
    const resolvedTarget = path.resolve(targetPath);
    const resolvedRoot = path.resolve(rootPath);
    let rel = path.relative(resolvedRoot, resolvedTarget);
    if (process.platform === 'win32' && rel && (path.isAbsolute(rel) || rel.startsWith('..'))) {
        const lowerRoot = resolvedRoot.toLowerCase().replace(/[\\/]+$/, '') + path.sep;
        const lowerTarget = resolvedTarget.toLowerCase();
        if (lowerTarget.startsWith(lowerRoot)) {
            rel = resolvedTarget.slice(lowerRoot.length);
        }
    }
    const posix = rel.replace(/\\/g, '/').replace(/^\.\//, '');
    if (!posix || posix === '.' || posix.startsWith('..') || path.isAbsolute(rel) || hasParentTraversalSegment(posix)) {
        return undefined;
    }
    return posix;
}

function parseBindingLocationKind(raw: unknown): PytestBddBindingLocationKind | undefined {
    if (raw === 'user_function' || raw === 'scenarios_call' || raw === 'module_only') {
        return raw;
    }
    return undefined;
}

function resolveMaybeRelativePath(rawPath: string, baseDir: string): string {
    return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(baseDir, rawPath);
}

/**
 * Pure, deterministic parser and identity normalizer transforming the raw JSON
 * payload produced by `assets/vscode_pytest_bdd_collector.py` into a validated
 * `PytestBddCollectionReport` with `CollectionIdentityMap` and `CollectedTestInventory`.
 */
export function normalizePytestBddCollectionPayload(
    raw: unknown,
    options: {
        readonly projectRootPath: string;
        readonly projectRootCanonicalUri: string;
        readonly collectionId?: string;
        readonly exitCodeOverride?: number;
        readonly stdout?: string;
        readonly stderr?: string;
    }
): { readonly ok: true; readonly report: PytestBddCollectionReport } | { readonly ok: false; readonly error: string } {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return { ok: false, error: 'Collection report JSON must be an object.' };
    }
    const obj = raw as Record<string, unknown>;
    if (typeof obj.schemaVersion !== 'number' || obj.schemaVersion !== PYTEST_COLLECTION_SCHEMA_VERSION) {
        return {
            ok: false,
            error: `Unsupported collection report schemaVersion: ${String(obj.schemaVersion)}.`
        };
    }
    if (!Array.isArray(obj.bddItems)) {
        return { ok: false, error: 'Collection report is missing the bddItems array.' };
    }

    const collectionId =
        options.collectionId ||
        `pytest-collect:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`;
    const projectRootCanonicalUri = canonicalizeResourceUri(options.projectRootCanonicalUri);
    const identityMap = new CollectionIdentityMap(collectionId, projectRootCanonicalUri, 'pytest-bdd');

    const normalizedItems: PytestBddCollectedItem[] = [];
    const collectedCases: CollectedTestCase[] = [];
    const unresolvedFeatureUris = new Set<string>();
    const warnings: string[] = Array.isArray(obj.warnings)
        ? obj.warnings.map(w => sanitizeUntrustedSingleLineText(w)).filter(Boolean)
        : [];

    // Disambiguate duplicate scenario names (by distinct sourceLine) and duplicate binding/parameter variants
    const scenarioLinesByFeatureAndName = new Map<string, number[]>();
    const variantCounterByCaseBase = new Map<string, number>();

    const rawItems = obj.bddItems as PytestBddRawCollectedItem[];

    // Pre-scan distinct scenario lines per (featureCanonicalUri, scenarioName) for stable ordinals
    for (const item of rawItems) {
        const featCanonical = toCanonicalFileUri(item.featurePath, projectRootCanonicalUri);
        const scName = typeof item.scenarioName === 'string' ? item.scenarioName.trim() : '';
        const scLine = typeof item.scenarioLine === 'number' && item.scenarioLine > 0 ? item.scenarioLine : -1;
        if (featCanonical && scName && scLine > 0) {
            const key = `${featCanonical}\0${scName}`;
            const list = scenarioLinesByFeatureAndName.get(key) ?? [];
            if (!list.includes(scLine)) {
                list.push(scLine);
                list.sort((a, b) => a - b);
                scenarioLinesByFeatureAndName.set(key, list);
            }
        }
    }

    const effectiveRootPath =
        typeof obj.rootPath === 'string' && obj.rootPath.trim()
            ? obj.rootPath.trim()
            : options.projectRootPath;

    let unresolvedItemCount = 0;
    let truncatedExampleItemCount = 0;

    for (const rawItem of rawItems) {
        const rawNodeId = typeof rawItem?.nodeid === 'string' ? rawItem.nodeid : '';
        let nodeid = '';
        let nodeidUnrepresentable = rawItem?.nodeidUnrepresentable === true;
        let nodeidCharLength =
            typeof rawItem?.nodeidCharLength === 'number' && Number.isInteger(rawItem.nodeidCharLength) && rawItem.nodeidCharLength >= 0
                ? rawItem.nodeidCharLength
                : rawNodeId.trim().length;
        let nodeidUtf8ByteLength =
            typeof rawItem?.nodeidUtf8ByteLength === 'number' && Number.isInteger(rawItem.nodeidUtf8ByteLength) && rawItem.nodeidUtf8ByteLength >= 0
                ? rawItem.nodeidUtf8ByteLength
                : Buffer.byteLength(rawNodeId.trim(), 'utf8');
        let unrepresentableNodeIdReason: string | undefined;

        if (nodeidUnrepresentable) {
            unrepresentableNodeIdReason = formatUnrepresentablePytestNodeIdReason(
                nodeidCharLength,
                nodeidUtf8ByteLength
            );
        } else {
            const nodeValidation = validatePytestNodeId(rawNodeId);
            if (!nodeValidation.ok) {
                if (nodeValidation.reasonCode === 'exceeds_limit') {
                    nodeidUnrepresentable = true;
                    nodeidCharLength = nodeValidation.charLength;
                    nodeidUtf8ByteLength = nodeValidation.utf8ByteLength;
                    unrepresentableNodeIdReason = nodeValidation.message;
                } else {
                    continue;
                }
            } else {
                nodeid = nodeValidation.nodeid;
                nodeidCharLength = nodeValidation.charLength;
                nodeidUtf8ByteLength = nodeValidation.utf8ByteLength;
            }
        }

        const modulePath = typeof rawItem.modulePath === 'string' && rawItem.modulePath.trim()
            ? rawItem.modulePath
            : undefined;
        const moduleCanonicalUri = toCanonicalFileUri(modulePath, projectRootCanonicalUri);
        const rawModuleRelPath = typeof rawItem.moduleRelPath === 'string' && rawItem.moduleRelPath.trim()
            ? rawItem.moduleRelPath.trim()
            : undefined;
        const functionName = typeof rawItem.functionName === 'string' && rawItem.functionName.trim()
            ? rawItem.functionName.trim()
            : nodeid.split('::').pop() || nodeid;
        const rawFunctionLine =
            typeof rawItem.functionLine === 'number' && Number.isInteger(rawItem.functionLine) && rawItem.functionLine > 0
                ? rawItem.functionLine
                : undefined;

        let wrapperPath =
            typeof rawItem.wrapperPath === 'string' && rawItem.wrapperPath.trim()
                ? rawItem.wrapperPath.trim()
                : undefined;
        let wrapperLine =
            typeof rawItem.wrapperLine === 'number' && Number.isInteger(rawItem.wrapperLine) && rawItem.wrapperLine > 0
                ? rawItem.wrapperLine
                : undefined;
        let bindingLocationKind = parseBindingLocationKind(rawItem.bindingLocationKind);
        let moduleRelPath: string | undefined;
        let functionLine: number | undefined = rawFunctionLine;

        if (modulePath) {
            // Always derive moduleRelPath from the same user module that originated modulePath.
            moduleRelPath =
                deriveProjectRelativePosixPath(modulePath, effectiveRootPath) ??
                deriveProjectRelativePosixPath(modulePath, options.projectRootPath);

            // Detect legacy or third-party reports where moduleRelPath/functionLine originated
            // from a different file (such as site-packages/pytest_bdd/scenario.py).
            if (rawModuleRelPath) {
                const resolvedRawRel = resolveMaybeRelativePath(rawModuleRelPath, effectiveRootPath);
                const rawRelCanonicalUri = toCanonicalFileUri(resolvedRawRel, projectRootCanonicalUri);
                const rawRelMatchesModule = Boolean(
                    rawRelCanonicalUri && moduleCanonicalUri && rawRelCanonicalUri === moduleCanonicalUri
                );
                if (!rawRelMatchesModule) {
                    if (!wrapperPath) {
                        wrapperPath = resolvedRawRel;
                    }
                    if (wrapperLine === undefined && rawFunctionLine !== undefined) {
                        wrapperLine = rawFunctionLine;
                    }
                    functionLine = undefined;
                    bindingLocationKind = 'module_only';
                }
            }

            if (bindingLocationKind === 'module_only') {
                functionLine = undefined;
            } else if (functionLine === undefined) {
                bindingLocationKind = 'module_only';
            } else if (!bindingLocationKind) {
                bindingLocationKind = 'user_function';
            }
        } else if (rawModuleRelPath) {
            const normalizedRawRel = rawModuleRelPath.replace(/\\/g, '/').replace(/^\.\//, '');
            if (hasParentTraversalSegment(normalizedRawRel) || path.isAbsolute(rawModuleRelPath)) {
                if (!wrapperPath) {
                    wrapperPath = resolveMaybeRelativePath(rawModuleRelPath, effectiveRootPath);
                }
                if (wrapperLine === undefined && rawFunctionLine !== undefined) {
                    wrapperLine = rawFunctionLine;
                }
                moduleRelPath = undefined;
                functionLine = undefined;
                bindingLocationKind = 'module_only';
            } else {
                moduleRelPath = normalizedRawRel;
                if (bindingLocationKind === 'module_only') {
                    functionLine = undefined;
                } else if (functionLine === undefined) {
                    bindingLocationKind = 'module_only';
                } else if (!bindingLocationKind) {
                    bindingLocationKind = 'user_function';
                }
            }
        } else {
            if (bindingLocationKind === 'module_only') {
                functionLine = undefined;
            } else if (functionLine === undefined) {
                bindingLocationKind = 'module_only';
            }
        }

        const featurePath = typeof rawItem.featurePath === 'string' && rawItem.featurePath.trim()
            ? rawItem.featurePath
            : undefined;
        const featureCanonicalUri = toCanonicalFileUri(featurePath, projectRootCanonicalUri);
        const featureRelPath = typeof rawItem.featureRelPath === 'string' ? rawItem.featureRelPath : undefined;
        const featureName = typeof rawItem.featureName === 'string' ? rawItem.featureName : undefined;
        const scenarioName = typeof rawItem.scenarioName === 'string' && rawItem.scenarioName.trim()
            ? rawItem.scenarioName.trim()
            : undefined;
        const scenarioLine =
            typeof rawItem.scenarioLine === 'number' && rawItem.scenarioLine > 0
                ? rawItem.scenarioLine
                : undefined;

        const unresolvedReasons: string[] = Array.isArray(rawItem.unresolvedReasons)
            ? rawItem.unresolvedReasons.map(r => String(r))
            : [];
        if (!featureCanonicalUri && !unresolvedReasons.includes('feature_path_unavailable')) {
            unresolvedReasons.push('feature_path_unavailable');
        }
        if (!scenarioName && !unresolvedReasons.includes('scenario_name_unavailable')) {
            unresolvedReasons.push('scenario_name_unavailable');
        }
        if (nodeidUnrepresentable && !unresolvedReasons.includes('nodeid_exceeds_transport_limit')) {
            unresolvedReasons.push('nodeid_exceeds_transport_limit');
        }
        const dynamicMetadataUnresolved =
            Boolean(rawItem.dynamicMetadataUnresolved) || unresolvedReasons.length > 0;
        if (dynamicMetadataUnresolved) {
            unresolvedItemCount++;
            if (featureCanonicalUri) {
                unresolvedFeatureUris.add(featureCanonicalUri);
            }
        }

        const callspecId =
            typeof rawItem.callspecId === 'string' && rawItem.callspecId.trim().length > 0
                ? rawItem.callspecId
                : undefined;

        const exampleIndex =
            typeof rawItem.exampleIndex === 'number' &&
            Number.isInteger(rawItem.exampleIndex) &&
            rawItem.exampleIndex >= 0
                ? rawItem.exampleIndex
                : undefined;

        let exampleParams: Readonly<Record<string, string>> | undefined;
        if (rawItem.exampleParams && typeof rawItem.exampleParams === 'object' && !Array.isArray(rawItem.exampleParams)) {
            const cleaned: Record<string, string> = {};
            for (const [k, v] of Object.entries(rawItem.exampleParams)) {
                cleaned[String(k)] = String(v);
            }
            exampleParams = Object.freeze(cleaned);
        }

        let exampleParamsTruncated: boolean | undefined;
        let exampleParamsTruncation: PytestBddExampleParamsTruncation | undefined;
        const rawTrunc =
            rawItem.exampleParamsTruncation &&
            typeof rawItem.exampleParamsTruncation === 'object' &&
            !Array.isArray(rawItem.exampleParamsTruncation)
                ? rawItem.exampleParamsTruncation
                : undefined;
        const retainedCount = exampleParams ? Object.keys(exampleParams).length : 0;

        if (rawItem.exampleParamsTruncated === true || rawTrunc?.truncated === true) {
            const truncCols = Array.isArray(rawTrunc?.truncatedValueColumns)
                ? Object.freeze(rawTrunc.truncatedValueColumns.slice(0, PYTEST_MAX_EXAMPLE_COLUMNS).map(c => String(c)))
                : Object.freeze([]);
            exampleParamsTruncated = true;
            exampleParamsTruncation = Object.freeze({
                truncated: true,
                columnsTruncated: Boolean(rawTrunc?.columnsTruncated),
                ...(typeof rawTrunc?.totalColumnCount === 'number' &&
                Number.isInteger(rawTrunc.totalColumnCount) &&
                rawTrunc.totalColumnCount >= 0
                    ? { totalColumnCount: rawTrunc.totalColumnCount }
                    : {}),
                retainedColumnCount:
                    typeof rawTrunc?.retainedColumnCount === 'number' &&
                    Number.isInteger(rawTrunc.retainedColumnCount) &&
                    rawTrunc.retainedColumnCount >= 0
                        ? rawTrunc.retainedColumnCount
                        : retainedCount,
                maxColumns:
                    typeof rawTrunc?.maxColumns === 'number' &&
                    Number.isInteger(rawTrunc.maxColumns) &&
                    rawTrunc.maxColumns > 0
                        ? rawTrunc.maxColumns
                        : PYTEST_MAX_EXAMPLE_COLUMNS,
                keysTruncated: Boolean(rawTrunc?.keysTruncated),
                valuesTruncated: Boolean(rawTrunc?.valuesTruncated || truncCols.length > 0),
                truncatedValueColumns: truncCols,
                maxCellChars:
                    typeof rawTrunc?.maxCellChars === 'number' &&
                    Number.isInteger(rawTrunc.maxCellChars) &&
                    rawTrunc.maxCellChars > 0
                        ? rawTrunc.maxCellChars
                        : PYTEST_MAX_EXAMPLE_CELL_CHARS
            });
        } else if (rawItem.exampleParamsTruncated === false) {
            exampleParamsTruncated = false;
        } else if (exampleParams) {
            // Backward compatibility for legacy collection reports without explicit truncation fields:
            // infer value truncation from the collector's "... [truncated]" marker.
            const legacyTruncCols = Object.entries(exampleParams)
                .filter(([, val]) => val.endsWith(PYTEST_TRUNCATED_CELL_SUFFIX))
                .map(([col]) => col);
            if (legacyTruncCols.length > 0) {
                exampleParamsTruncated = true;
                exampleParamsTruncation = Object.freeze({
                    truncated: true,
                    columnsTruncated: false,
                    retainedColumnCount: retainedCount,
                    maxColumns: PYTEST_MAX_EXAMPLE_COLUMNS,
                    keysTruncated: false,
                    valuesTruncated: true,
                    truncatedValueColumns: Object.freeze(legacyTruncCols),
                    maxCellChars: PYTEST_MAX_EXAMPLE_CELL_CHARS,
                    inferredFromLegacyPayload: true
                });
            }
        }
        if (exampleParamsTruncated === true) {
            truncatedExampleItemCount++;
        }

        const nonExampleParamNames = Array.isArray(rawItem.nonExampleParamNames)
            ? Object.freeze(rawItem.nonExampleParamNames.map(p => String(p)))
            : Object.freeze([]);
        const tags = Array.isArray(rawItem.tags)
            ? Object.freeze(rawItem.tags.map(t => String(t)))
            : Object.freeze([]);
        const markers = Array.isArray(rawItem.markers)
            ? Object.freeze(rawItem.markers.map(m => String(m)))
            : Object.freeze([]);
        const isOutline = Boolean(rawItem.isOutline || exampleParams);

        let collectionNode: CollectionNodeIdentity | undefined;
        let scenarioIdentity: FeatureScenarioIdentity | undefined;
        let bindingIdentity: FrameworkBindingIdentity | undefined;
        let logicalCase: LogicalCaseIdentity | undefined;

        if (featureCanonicalUri && scenarioName && !nodeidUnrepresentable && nodeid) {
            const lineList = scenarioLinesByFeatureAndName.get(`${featureCanonicalUri}\0${scenarioName}`) ?? [];
            const scenarioOrdinal = scenarioLine !== undefined ? Math.max(0, lineList.indexOf(scenarioLine)) : 0;

            scenarioIdentity = createFeatureScenarioIdentity({
                featureUri: featureCanonicalUri,
                scenarioName,
                scenarioOrdinal,
                isOutline,
                ...(scenarioLine !== undefined ? { sourceLine: scenarioLine } : {})
            });

            bindingIdentity = createFrameworkBindingIdentity({
                frameworkId: 'pytest-bdd',
                bindingKind: bindingLocationKind === 'scenarios_call' ? 'scenarios_bulk' : 'scenario_decorator',
                ...(moduleCanonicalUri ? { bindingSourceUri: moduleCanonicalUri } : {}),
                symbolName: functionName,
                ...(functionLine !== undefined ? { sourceLine: functionLine } : {})
            });

            const caseBaseKey = `${scenarioIdentity.id}\0${bindingIdentity.id}\0${callspecId ?? ''}`;
            const variantIdx = variantCounterByCaseBase.get(caseBaseKey) ?? 0;
            variantCounterByCaseBase.set(caseBaseKey, variantIdx + 1);

            const effectiveVariantIndex = variantIdx > 0 || isOutline || callspecId !== undefined ? variantIdx : undefined;

            collectionNode = createCollectionNodeIdentity({
                collectionId,
                projectRootUri: projectRootCanonicalUri,
                frameworkId: 'pytest-bdd',
                runtimeNodeId: nodeid,
                ...(callspecId !== undefined ? { customParameterId: callspecId } : {}),
                ...(effectiveVariantIndex !== undefined ? { parameterVariantIndex: effectiveVariantIndex } : {})
            });

            logicalCase = createLogicalCaseIdentity({
                projectRootUri: projectRootCanonicalUri,
                frameworkId: 'pytest-bdd',
                scenario: scenarioIdentity,
                binding: bindingIdentity,
                ...(callspecId !== undefined ? { customParameterId: callspecId } : {}),
                ...(effectiveVariantIndex !== undefined ? { parameterVariantIndex: effectiveVariantIndex } : {})
            });

            identityMap.register(collectionNode, logicalCase);

            collectedCases.push(
                Object.freeze({
                    id: nodeid,
                    featureCanonicalUri,
                    scenarioName,
                    ...(scenarioLine !== undefined ? { line: scenarioLine } : {}),
                    bindingId: bindingIdentity.id,
                    ...(moduleCanonicalUri ? { bindingSourceCanonicalUri: moduleCanonicalUri } : {}),
                    symbolName: functionName,
                    logicalCaseId: logicalCase.id,
                    scenarioIdentityId: scenarioIdentity.id,
                    collectionId,
                    ...(callspecId !== undefined ? { customParameterId: callspecId } : {})
                })
            );
        }

        normalizedItems.push(
            Object.freeze({
                nodeid,
                ...(nodeidUnrepresentable
                    ? {
                          nodeidUnrepresentable: true,
                          nodeidCharLength,
                          nodeidUtf8ByteLength,
                          unrepresentableNodeIdReason
                      }
                    : {}),
                ...(modulePath ? { modulePath } : {}),
                ...(moduleCanonicalUri ? { moduleCanonicalUri } : {}),
                ...(moduleRelPath ? { moduleRelPath } : {}),
                functionName,
                ...(functionLine !== undefined ? { functionLine } : {}),
                ...(bindingLocationKind ? { bindingLocationKind } : {}),
                ...(wrapperPath ? { wrapperPath } : {}),
                ...(wrapperLine !== undefined ? { wrapperLine } : {}),
                ...(featurePath ? { featurePath } : {}),
                ...(featureCanonicalUri ? { featureCanonicalUri } : {}),
                ...(featureRelPath ? { featureRelPath } : {}),
                ...(featureName ? { featureName } : {}),
                ...(scenarioName ? { scenarioName } : {}),
                ...(scenarioLine !== undefined ? { scenarioLine } : {}),
                isOutline,
                tags,
                markers,
                ...(typeof rawItem.skipReason === 'string'
                    ? { skipReason: sanitizeUntrustedSingleLineText(rawItem.skipReason) }
                    : {}),
                ...(typeof rawItem.xfailReason === 'string'
                    ? { xfailReason: sanitizeUntrustedSingleLineText(rawItem.xfailReason) }
                    : {}),
                ...(typeof rawItem.xfailStrict === 'boolean' ? { xfailStrict: rawItem.xfailStrict } : {}),
                ...(callspecId !== undefined && !nodeidUnrepresentable ? { callspecId } : {}),
                ...(exampleIndex !== undefined ? { exampleIndex } : {}),
                ...(exampleParams ? { exampleParams } : {}),
                ...(exampleParamsTruncated !== undefined ? { exampleParamsTruncated } : {}),
                ...(exampleParamsTruncation ? { exampleParamsTruncation } : {}),
                nonExampleParamNames,
                dynamicMetadataUnresolved,
                unresolvedReasons: Object.freeze(unresolvedReasons),
                ...(collectionNode ? { collectionNode } : {}),
                ...(scenarioIdentity ? { scenarioIdentity } : {}),
                ...(bindingIdentity ? { bindingIdentity } : {}),
                ...(logicalCase ? { logicalCase } : {})
            })
        );
    }

    const collectionErrors: PytestBddCollectionError[] = Array.isArray(obj.collectionErrors)
        ? (obj.collectionErrors as PytestBddRawCollectionError[]).map(e =>
              Object.freeze({
                  nodeid: sanitizeUntrustedSingleLineText(e?.nodeid ?? ''),
                  ...(e?.location?.path ? { locationPath: sanitizeUntrustedSingleLineText(e.location.path) } : {}),
                  ...(typeof e?.location?.line === 'number' ? { locationLine: e.location.line } : {}),
                  message: sanitizeUntrustedSingleLineText(e?.message ?? 'Collection error'),
                  ...(typeof e?.longrepr === 'string' && e.longrepr.trim()
                      ? { longrepr: redactCommandLogText(stripAnsi(e.longrepr)) }
                      : {})
              })
          )
        : [];

    const ordinaryPytestItemCount =
        typeof obj.ordinaryPytestItemCount === 'number' && obj.ordinaryPytestItemCount >= 0
            ? Math.floor(obj.ordinaryPytestItemCount)
            : 0;
    const deselectedBddCount =
        typeof obj.deselectedBddCount === 'number' && obj.deselectedBddCount >= 0
            ? Math.floor(obj.deselectedBddCount)
            : 0;
    const deselectedOrdinaryCount =
        typeof obj.deselectedOrdinaryCount === 'number' && obj.deselectedOrdinaryCount >= 0
            ? Math.floor(obj.deselectedOrdinaryCount)
            : 0;
    const deselectedBddNodeIds = Array.isArray(obj.deselectedBddNodeIds)
        ? Object.freeze(obj.deselectedBddNodeIds.map(id => String(id)))
        : Object.freeze([]);

    if (unresolvedItemCount > 0) {
        warnings.push(
            `${unresolvedItemCount} collected pytest-bdd item(s) had incomplete dynamic feature/scenario metadata and were marked unresolved.`
        );
    }
    if (truncatedExampleItemCount > 0) {
        warnings.push(
            `${truncatedExampleItemCount} collected pytest-bdd outline item(s) had truncated Examples display metadata (exceeding ${PYTEST_MAX_EXAMPLE_COLUMNS} columns or ${PYTEST_MAX_EXAMPLE_CELL_CHARS} characters per cell).`
        );
    }
    if (deselectedBddCount > 0) {
        warnings.push(`${deselectedBddCount} pytest-bdd item(s) were deselected by pytest filters or hooks.`);
    }

    const exitCode =
        options.exitCodeOverride !== undefined
            ? options.exitCodeOverride
            : typeof obj.exitStatus === 'number'
              ? obj.exitStatus
              : 0;

    const inventory: CollectedTestInventory = Object.freeze({
        frameworkId: 'pytest-bdd',
        cases: Object.freeze(collectedCases),
        excludedNonBddCount: ordinaryPytestItemCount,
        ...(unresolvedFeatureUris.size > 0
            ? { unresolvedFeatureUris: Object.freeze(Array.from(unresolvedFeatureUris)) }
            : {}),
        ...(warnings.length > 0 ? { warnings: Object.freeze(warnings) } : {})
    });

    return {
        ok: true,
        report: Object.freeze({
            collectionId,
            projectRootCanonicalUri,
            rootPath: typeof obj.rootPath === 'string' && obj.rootPath ? obj.rootPath : options.projectRootPath,
            ...(typeof obj.iniPath === 'string' && obj.iniPath ? { iniPath: obj.iniPath } : {}),
            exitCode,
            ...(typeof obj.pytestVersion === 'string' ? { pytestVersion: obj.pytestVersion } : {}),
            ...(typeof obj.pytestBddVersion === 'string' ? { pytestBddVersion: obj.pytestBddVersion } : {}),
            items: Object.freeze(normalizedItems),
            identityMap,
            ordinaryPytestItemCount,
            deselectedBddCount,
            deselectedOrdinaryCount,
            deselectedBddNodeIds,
            collectionErrors: Object.freeze(collectionErrors),
            unresolvedItemCount,
            truncatedExampleItemCount,
            warnings: Object.freeze(warnings),
            inventory,
            stdout: redactCommandLogText((options.stdout ?? '').slice(0, MAX_OUTPUT_SNIPPET_CHARS)),
            stderr: redactCommandLogText((options.stderr ?? '').slice(0, MAX_OUTPUT_SNIPPET_CHARS))
        })
    };
}

/**
 * Executes an explicit, trusted `python -m pytest --collect-only` collection pass
 * with the bundled `vscode_pytest_bdd_collector` plugin and returns normalized
 * runnable `pytest-bdd` scenarios separated from ordinary pytest tests.
 */
export async function collectPytestBddScenarios(
    options: PytestBddCollectionOptions
): Promise<PytestBddCollectionResult> {
    // 1. Strict Workspace Trust gate — zero process spawn if untrusted
    const workspaceTrusted =
        options.isWorkspaceTrustedOverride !== undefined
            ? options.isWorkspaceTrustedOverride
            : requireWorkspaceTrust('execution', {
                  notify: options.notifyOnUntrusted ?? false
              });

    if (!options.trusted || !workspaceTrusted) {
        return {
            framework: 'pytest-bdd',
            status: 'untrusted',
            ok: false,
            reasonCode: 'workspace_untrusted',
            spawnedProcess: false,
            message:
                'pytest-bdd collection is disabled in Restricted Mode because pytest --collect-only imports project Python code. Trust this workspace to run collection.'
        };
    }

    const effectiveUri = options.projectRootUri ?? options.workspaceFolder?.uri;
    if (effectiveUri && isVirtualWorkspaceUri(effectiveUri)) {
        return {
            framework: 'pytest-bdd',
            status: 'unavailable_host',
            ok: false,
            reasonCode: 'virtual_workspace',
            spawnedProcess: false,
            message:
                'pytest-bdd collection requires a local or remote filesystem workspace and cannot run in a virtual workspace.'
        };
    }

    const effectiveConfig =
        options.effectiveConfig ??
        (effectiveUri ? options.configService?.getEffectivePytestConfig(effectiveUri) : undefined);

    const cwd =
        options.projectRootPath ||
        effectiveConfig?.resolvedRootDir ||
        options.projectRootUri?.fsPath ||
        options.workspaceFolder?.uri.fsPath;
    if (!cwd) {
        return {
            framework: 'pytest-bdd',
            status: 'startup_error',
            ok: false,
            reasonCode: 'invalid_cwd',
            spawnedProcess: false,
            message: 'Unable to determine a project root directory for pytest-bdd collection.'
        };
    }

    const isLocalHost = !effectiveUri || effectiveUri.scheme === 'file';
    const boundaryRootPath =
        options.workspaceFolder?.uri.scheme === 'file'
            ? options.workspaceFolder.uri.fsPath
            : undefined;
    const cwdCheck = validateExecutionDirectory(cwd, {
        workspaceRootPath: boundaryRootPath,
        skipFsChecks: !isLocalHost
    });
    if (!cwdCheck.ok) {
        return {
            framework: 'pytest-bdd',
            status: 'startup_error',
            ok: false,
            reasonCode: 'invalid_cwd',
            spawnedProcess: false,
            message: cwdCheck.message
        };
    }

    const projectRootCanonicalUri = canonicalizeResourceUri(
        (options.projectRootUri ?? vscode.Uri.file(path.resolve(cwdCheck.resolvedCwd))).toString()
    );

    // 2. Locate bundled Python collector plugin & verify project cwd does not shadow it
    const collectorPath = resolveBundledPytestCollectorPath(options.extensionPath);
    if (!collectorPath) {
        return {
            framework: 'pytest-bdd',
            status: 'startup_error',
            ok: false,
            reasonCode: 'collector_plugin_missing',
            spawnedProcess: false,
            message: `Bundled pytest-bdd collector plugin '${PYTEST_COLLECTOR_PLUGIN_MODULE}.py' could not be found.`
        };
    }
    const collectorAssetsDir = path.dirname(collectorPath);

    if (isLocalHost) {
        const shadowCheck = detectWorkspacePluginShadowing(
            cwdCheck.resolvedCwd,
            PYTEST_COLLECTOR_PLUGIN_MODULE
        );
        if (shadowCheck.shadowed) {
            return {
                framework: 'pytest-bdd',
                status: 'startup_error',
                ok: false,
                reasonCode: 'plugin_shadowed',
                spawnedProcess: false,
                message: shadowCheck.message
            };
        }
    }

    // 3. Validate configFile containment, collection mode (guard selection-changing flags before spawning),
    //    and build validated pytest argv (strictly isolated from Behave settings)
    const effectiveConfigFile = options.configFile ?? effectiveConfig?.resolvedConfigFile;
    if (effectiveConfigFile && effectiveConfigFile.trim() && isLocalHost) {
        const cfgBoundary = boundaryRootPath ?? cwdCheck.resolvedCwd;
        const cfgCheck = validateWorkspaceScopedFilePath(
            effectiveConfigFile,
            cfgBoundary,
            'pytest configuration file'
        );
        if (!cfgCheck.ok) {
            return {
                framework: 'pytest-bdd',
                status: 'startup_error',
                ok: false,
                reasonCode: 'invalid_arguments',
                spawnedProcess: false,
                message: cfgCheck.message
            };
        }
    }
    const effectiveAdditionalArgs = options.additionalArguments ?? effectiveConfig?.additionalArguments;
    const collectModeEval = evaluatePytestExecutionMode({
        operation: 'collect',
        cwd: cwdCheck.resolvedCwd,
        configFile: effectiveConfigFile,
        additionalArguments: effectiveAdditionalArgs,
        env: process.env
    });
    if (!collectModeEval.supported) {
        return {
            framework: 'pytest-bdd',
            status: 'collection_failed',
            ok: false,
            reasonCode: 'unsupported_execution_mode',
            spawnedProcess: false,
            message: `${collectModeEval.summaryMessage} ${collectModeEval.guidance ?? ''}`.trim()
        };
    }

    const argvResult = buildPytestCollectionArgv({
        configFile: effectiveConfigFile,
        additionalArguments: effectiveAdditionalArgs,
        targetPaths: options.targetPaths
    });
    if (!argvResult.ok) {
        return {
            framework: 'pytest-bdd',
            status: 'startup_error',
            ok: false,
            reasonCode: 'invalid_arguments',
            spawnedProcess: false,
            message: argvResult.error
        };
    }

    // 4. Resolve Python interpreter (never auto-installs)
    if (!options.explicitInterpreter && effectiveConfig?.invalidPythonInterpreterReason) {
        return {
            framework: 'pytest-bdd',
            status: 'startup_error',
            ok: false,
            reasonCode: 'invalid_interpreter',
            spawnedProcess: false,
            message: effectiveConfig.invalidPythonInterpreterReason
        };
    }
    const explicitInterpreter =
        options.explicitInterpreter ?? effectiveConfig?.pythonInterpreter;
    const resolveTargetUri = effectiveUri ?? vscode.Uri.file(path.resolve(cwd));
    let interpreter: PythonInterpreterResolution | undefined;
    try {
        interpreter = await resolvePythonInterpreter(resolveTargetUri, {
            workspaceFolder: options.workspaceFolder,
            explicitExecutable: explicitInterpreter,
            explicitPrefixArgs: options.explicitPrefixArgs,
            allowPathFallback: options.allowPathFallback ?? true,
            platform: options.platform
        });
    } catch (err) {
        const isInvalid = err instanceof InvalidExecutionExecutableError;
        return {
            framework: 'pytest-bdd',
            status: 'startup_error',
            ok: false,
            reasonCode: isInvalid ? 'invalid_interpreter' : 'interpreter_not_found',
            spawnedProcess: false,
            message: redactCommandLogText(err instanceof Error ? err.message : String(err))
        };
    }

    if (!interpreter) {
        return {
            framework: 'pytest-bdd',
            status: 'startup_error',
            ok: false,
            reasonCode: 'interpreter_not_found',
            spawnedProcess: false,
            message: 'No Python interpreter could be resolved for pytest-bdd collection.'
        };
    }

    const tokenSource = options.token ? undefined : new vscode.CancellationTokenSource();
    const activeToken = options.token ?? tokenSource!.token;
    let tempReport: Awaited<ReturnType<typeof createManagedTempFile>> | undefined;

    try {
        if (activeToken.isCancellationRequested) {
            return {
                framework: 'pytest-bdd',
                status: 'cancelled',
                ok: false,
                reasonCode: 'collection_cancelled',
                spawnedProcess: false,
                interpreterExecutable: interpreter.executable,
                interpreterSource: interpreter.source,
                message: 'pytest-bdd collection was cancelled before startup.'
            };
        }

        // 5. Create mode-0600 temp report file and invoke pytest via managed runner
        tempReport = await createManagedTempFile('gpt-pytest-collect-', '.json');
        const channelNonce = crypto.randomBytes(12).toString('hex');
        const invocation = buildPythonModuleInvocation({
            interpreter,
            framework: 'pytest-bdd',
            moduleName: 'pytest',
            projectCwd: cwdCheck.resolvedCwd,
            moduleArgs: argvResult.args
        });

        const existingPyPath = process.env.PYTHONPATH || '';
        const pythonPath = existingPyPath
            ? `${collectorAssetsDir}${path.delimiter}${existingPyPath}`
            : collectorAssetsDir;

        let stdoutBuf = '';
        let stderrBuf = '';
        let lastDiagnostic: ProcessFailureDiagnostic | undefined;

        const proc = await runManagedPythonProcess({
            executable: invocation.executable,
            args: invocation.args,
            cwd: cwdCheck.resolvedCwd,
            env: {
                PYTHONDONTWRITEBYTECODE: '1',
                PYTHONPATH: pythonPath,
                [PYTEST_COLLECTION_REPORT_ENV]: tempReport.filePath,
                [PYTEST_CHANNEL_NONCE_ENV]: channelNonce
            },
            envPolicy: { disableBreakpoint: true },
            frameworkLabel: 'pytest-bdd collection',
            source: interpreter.source,
            token: activeToken,
            timeoutMs: options.timeoutMs ?? DEFAULT_COLLECTION_TIMEOUT_MS,
            onStdoutLine: line => {
                if (stdoutBuf.length < MAX_OUTPUT_SNIPPET_CHARS * 2) {
                    stdoutBuf += line;
                }
            },
            onStderrLine: line => {
                if (stderrBuf.length < MAX_OUTPUT_SNIPPET_CHARS * 2) {
                    stderrBuf += line;
                }
            },
            onDiagnostic: diag => {
                lastDiagnostic = diag;
            },
            spawnFn: options.spawnFn,
            platform: options.platform
        });

        const redactedStderr = redactCommandLogText(stderrBuf.trim().slice(0, MAX_OUTPUT_SNIPPET_CHARS));

        if (proc.cancelled) {
            return {
                framework: 'pytest-bdd',
                status: 'cancelled',
                ok: false,
                reasonCode: 'collection_cancelled',
                spawnedProcess: proc.spawned,
                interpreterExecutable: interpreter.executable,
                interpreterSource: interpreter.source,
                message: 'pytest-bdd collection was cancelled.',
                ...(redactedStderr ? { stderr: redactedStderr } : {})
            };
        }

        if (proc.timedOut) {
            return {
                framework: 'pytest-bdd',
                status: 'timeout',
                ok: false,
                reasonCode: 'collection_timeout',
                spawnedProcess: proc.spawned,
                interpreterExecutable: interpreter.executable,
                interpreterSource: interpreter.source,
                message:
                    lastDiagnostic?.message ||
                    `pytest-bdd collection timed out after ${Math.round((options.timeoutMs ?? DEFAULT_COLLECTION_TIMEOUT_MS) / 1000)}s and was terminated.`,
                ...(redactedStderr ? { stderr: redactedStderr } : {})
            };
        }

        if (!proc.spawned || proc.exitCode === null) {
            const reasonCode: PytestBddCollectionReasonCode =
                lastDiagnostic?.kind === 'missing_executable'
                    ? 'interpreter_not_found'
                    : lastDiagnostic?.kind === 'permission_denied'
                      ? 'permission_denied'
                      : 'unexpected_exit';
            return {
                framework: 'pytest-bdd',
                status: 'startup_error',
                ok: false,
                reasonCode,
                spawnedProcess: proc.spawned,
                interpreterExecutable: interpreter.executable,
                interpreterSource: interpreter.source,
                exitCode: proc.exitCode,
                message:
                    lastDiagnostic?.message ||
                    'Failed to start Python for pytest-bdd collection.',
                ...(redactedStderr ? { stderr: redactedStderr } : {})
            };
        }

        // Detect missing `pytest` package explicitly
        if (/No module named ['"]?pytest['"]?/i.test(stderrBuf)) {
            return {
                framework: 'pytest-bdd',
                status: 'startup_error',
                ok: false,
                reasonCode: 'missing_pytest',
                spawnedProcess: true,
                interpreterExecutable: interpreter.executable,
                interpreterSource: interpreter.source,
                exitCode: proc.exitCode,
                message: `Selected Python interpreter (${interpreter.executable}) does not have 'pytest' installed.`,
                ...(redactedStderr ? { stderr: redactedStderr } : {})
            };
        }

        // Read structured report written by our collector plugin (bounded size, even on exitCode 2 or 5!)
        let rawReportText = '';
        try {
            const reportStat = await fs.promises.lstat(tempReport.filePath);
            if (reportStat.isSymbolicLink() || !reportStat.isFile()) {
                return {
                    framework: 'pytest-bdd',
                    status: 'protocol_error',
                    ok: false,
                    reasonCode: 'report_malformed',
                    spawnedProcess: true,
                    interpreterExecutable: interpreter.executable,
                    interpreterSource: interpreter.source,
                    exitCode: proc.exitCode,
                    message: 'Refusing to read pytest-bdd collection report from a non-regular or symlinked file.',
                    ...(redactedStderr ? { stderr: redactedStderr } : {})
                };
            }
            if (reportStat.size > MAX_COLLECTION_REPORT_BYTES) {
                return {
                    framework: 'pytest-bdd',
                    status: 'protocol_error',
                    ok: false,
                    reasonCode: 'report_malformed',
                    spawnedProcess: true,
                    interpreterExecutable: interpreter.executable,
                    interpreterSource: interpreter.source,
                    exitCode: proc.exitCode,
                    message: `pytest-bdd collection report exceeded the ${MAX_COLLECTION_REPORT_BYTES}-byte safety limit (${reportStat.size} bytes) and was rejected.`,
                    ...(redactedStderr ? { stderr: redactedStderr } : {})
                };
            }
            rawReportText = await fs.promises.readFile(tempReport.filePath, 'utf8');
        } catch {
            rawReportText = '';
        }

        if (!rawReportText.trim()) {
            if (proc.exitCode === PYTEST_EXIT_CODE.USAGE_ERROR) {
                const runModeEval = evaluatePytestExecutionMode({
                    operation: 'run',
                    cwd,
                    configFile: effectiveConfigFile,
                    additionalArguments: effectiveAdditionalArgs,
                    env: process.env
                });
                if (!runModeEval.supported) {
                    return {
                        framework: 'pytest-bdd',
                        status: 'collection_failed',
                        ok: false,
                        reasonCode: 'unsupported_execution_mode',
                        spawnedProcess: true,
                        interpreterExecutable: interpreter.executable,
                        interpreterSource: interpreter.source,
                        exitCode: proc.exitCode,
                        message: `${runModeEval.summaryMessage} ${runModeEval.guidance ?? ''}`.trim(),
                        ...(redactedStderr ? { stderr: redactedStderr } : {})
                    };
                }
                return {
                    framework: 'pytest-bdd',
                    status: 'collection_failed',
                    ok: false,
                    reasonCode: 'pytest_usage_error',
                    spawnedProcess: true,
                    interpreterExecutable: interpreter.executable,
                    interpreterSource: interpreter.source,
                    exitCode: proc.exitCode,
                    message: `pytest rejected collection arguments (exit code 4): ${redactedStderr || 'check pytest configuration and arguments.'}`,
                    ...(redactedStderr ? { stderr: redactedStderr } : {})
                };
            }
            if (proc.exitCode === PYTEST_EXIT_CODE.INTERNAL_ERROR) {
                return {
                    framework: 'pytest-bdd',
                    status: 'collection_failed',
                    ok: false,
                    reasonCode: 'pytest_internal_error',
                    spawnedProcess: true,
                    interpreterExecutable: interpreter.executable,
                    interpreterSource: interpreter.source,
                    exitCode: proc.exitCode,
                    message: `pytest exited with an internal error (exit code 3) before producing a collection report.`,
                    ...(redactedStderr ? { stderr: redactedStderr } : {})
                };
            }
            return {
                framework: 'pytest-bdd',
                status: 'protocol_error',
                ok: false,
                reasonCode: 'report_missing',
                spawnedProcess: true,
                interpreterExecutable: interpreter.executable,
                interpreterSource: interpreter.source,
                exitCode: proc.exitCode,
                message: `pytest collection exited with code ${proc.exitCode} without writing a structured collection report.`,
                ...(redactedStderr ? { stderr: redactedStderr } : {})
            };
        }

        let parsedJson: unknown;
        try {
            parsedJson = JSON.parse(rawReportText);
        } catch (parseErr) {
            return {
                framework: 'pytest-bdd',
                status: 'protocol_error',
                ok: false,
                reasonCode: 'report_malformed',
                spawnedProcess: true,
                interpreterExecutable: interpreter.executable,
                interpreterSource: interpreter.source,
                exitCode: proc.exitCode,
                message: `Malformed JSON in pytest-bdd collection report: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
                ...(redactedStderr ? { stderr: redactedStderr } : {})
            };
        }

        // Verify per-invocation channel nonce when present (and strictly for real spawns)
        if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
            const returnedNonce = (parsedJson as Record<string, unknown>).channelNonce;
            const mustVerifyNonce = !options.spawnFn || returnedNonce !== undefined;
            if (mustVerifyNonce && returnedNonce !== channelNonce) {
                return {
                    framework: 'pytest-bdd',
                    status: 'protocol_error',
                    ok: false,
                    reasonCode: 'report_malformed',
                    spawnedProcess: true,
                    interpreterExecutable: interpreter.executable,
                    interpreterSource: interpreter.source,
                    exitCode: proc.exitCode,
                    message:
                        'pytest-bdd collection report failed channel nonce verification; refusing untrusted report payload.',
                    ...(redactedStderr ? { stderr: redactedStderr } : {})
                };
            }
        }

        const normalized = normalizePytestBddCollectionPayload(parsedJson, {
            projectRootPath: cwd,
            projectRootCanonicalUri,
            exitCodeOverride: proc.exitCode,
            stdout: stdoutBuf,
            stderr: stderrBuf
        });
        if (!normalized.ok) {
            return {
                framework: 'pytest-bdd',
                status: 'protocol_error',
                ok: false,
                reasonCode: 'report_malformed',
                spawnedProcess: true,
                interpreterExecutable: interpreter.executable,
                interpreterSource: interpreter.source,
                exitCode: proc.exitCode,
                message: normalized.error,
                ...(redactedStderr ? { stderr: redactedStderr } : {})
            };
        }

        const report = normalized.report;
        const hasErrors =
            report.collectionErrors.length > 0 ||
            (proc.exitCode !== PYTEST_EXIT_CODE.OK && proc.exitCode !== PYTEST_EXIT_CODE.NO_TESTS_COLLECTED);

        if (hasErrors) {
            const firstErrMsg = report.collectionErrors[0]?.message || redactedStderr || `pytest exited with code ${proc.exitCode}`;
            if (report.items.length > 0) {
                return {
                    framework: 'pytest-bdd',
                    status: 'partial_with_errors',
                    ok: false,
                    reasonCode: 'partial_collection_errors',
                    spawnedProcess: true,
                    interpreterExecutable: interpreter.executable,
                    interpreterSource: interpreter.source,
                    exitCode: proc.exitCode,
                    report,
                    message: `Collected ${report.items.length} pytest-bdd item(s) with ${Math.max(1, report.collectionErrors.length)} collection error(s): ${firstErrMsg}`,
                    ...(redactedStderr ? { stderr: redactedStderr } : {})
                };
            }
            return {
                framework: 'pytest-bdd',
                status: 'collection_failed',
                ok: false,
                reasonCode: 'collection_errors',
                spawnedProcess: true,
                interpreterExecutable: interpreter.executable,
                interpreterSource: interpreter.source,
                exitCode: proc.exitCode,
                report,
                message: `pytest-bdd collection failed (${Math.max(1, report.collectionErrors.length)} error(s)): ${firstErrMsg}`,
                ...(redactedStderr ? { stderr: redactedStderr } : {})
            };
        }

        if (proc.exitCode === PYTEST_EXIT_CODE.NO_TESTS_COLLECTED && report.items.length === 0) {
            return {
                framework: 'pytest-bdd',
                status: 'ok',
                ok: true,
                reasonCode: 'no_tests_collected',
                spawnedProcess: true,
                interpreterExecutable: interpreter.executable,
                interpreterSource: interpreter.source,
                exitCode: proc.exitCode,
                report,
                message: 'pytest-bdd collection completed with no matching BDD scenarios collected.'
            };
        }

        return {
            framework: 'pytest-bdd',
            status: 'ok',
            ok: true,
            reasonCode: 'ok',
            spawnedProcess: true,
            interpreterExecutable: interpreter.executable,
            interpreterSource: interpreter.source,
            exitCode: proc.exitCode,
            report,
            message: `Collected ${report.items.length} runnable pytest-bdd scenario item(s) (excluded ${report.ordinaryPytestItemCount} ordinary pytest test(s)).`
        };
    } finally {
        if (tempReport) {
            await tempReport.cleanup().catch(() => {
                // Best-effort cleanup of temp report
            });
        }
        tokenSource?.dispose();
    }
}

/**
 * Adapts `collectPytestBddScenarios` to the generic framework-independent
 * `TestCollectionContract` without leaking Python/pytest internals into contracts.
 */
export class PytestBddTestCollectionAdapter implements TestCollectionContract {
    constructor(
        private readonly defaults: Omit<
            PytestBddCollectionOptions,
            'trusted' | 'projectRootUri' | 'projectRootPath'
        > = {}
    ) {}

    public async collectRunnableCases(
        request: TestCollectionRequest
    ): Promise<FrameworkOperationResult<CollectedTestInventory>> {
        if (!request.trusted) {
            return unsupportedResult(
                'pytest-bdd',
                'trustedCollection',
                'pytest-bdd collection requires a trusted workspace because pytest --collect-only imports project code.'
            );
        }

        const rootUri = vscode.Uri.parse(request.workspaceRootCanonicalUri);
        const result = await collectPytestBddScenarios({
            ...this.defaults,
            trusted: request.trusted,
            trigger: this.defaults.trigger ?? 'explicit_command',
            projectRootUri: rootUri,
            projectRootPath: rootUri.scheme === 'file' ? rootUri.fsPath : undefined
        });

        if (result.status === 'untrusted' || result.status === 'unavailable_host') {
            return unsupportedResult('pytest-bdd', 'trustedCollection', result.message);
        }

        if (result.ok && result.report) {
            return okResult('pytest-bdd', result.report.inventory);
        }

        return errorResult('pytest-bdd', result.reasonCode, result.message);
    }
}
